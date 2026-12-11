'use strict';

// Claude transcript parser for the usage ledger.
//
// Pure: it takes an already-parsed JSON object per line and returns facts. No fs, no DB,
// no network. The caller owns the read loop (lib/usage-ledger/line-scanner.js) and the
// JSON.parse; a malformed line is the caller's concern, so there is no try/catch here.
//
// One API response is written across several lines that share a message id; the response
// IDENTITY is `claude:<session>:<agent>:<message.id>` and nothing else. A requestId is
// NOT part of it: it is absent entirely in some Claude-format transcripts (historical sessions), so an identity that requires it loses every response
// (`requestId` is preserved on the row as `request_id` evidence instead). Calls are
// deduped per drain window on `call_key`, and both this merge and the DB upsert keep the
// LARGEST value of every count, so re-reading a file converges instead of double counting
// and no snapshot can pull a count back down.

const crypto = require('node:crypto');
const { classifyUserProvenance, claudeQueuedPromptEntry, parseCommandEcho } = require('@memda/shared/conversation-provenance');
const { providerMessageDigestFor } = require('../conversation-provider-message-identity');
const { DELEGATION_TOOLS, CLAUDE_PREFIX, parseDelegationResult } = require('./delegation-edge');

// The scanner prefilter for Claude files: any line that can carry a call, a prompt
// boundary, a spawn or the reported-cost row. `"queued_command"` is the attachment row a
// prompt sent mid-turn is written as -- without it that prompt is never seen.
const CLAUDE_MARKERS = ['"usage"', '"type":"user"', '"cost-state"', '"tool_use"', '"queued_command"'];

const SPAWN_TOOL_NAMES = new Set(['Agent', 'Task']);
const PREVIEW_CODE_POINTS = 400;
// Claude writes a tool call and its result on TWO records (assistant `tool_use`, then a later
// user `tool_result`), so a delegation is settled in the record that carries the result. The
// pending map is persisted state (it has to survive a slice boundary) and therefore bounded: a
// transcript that never delivers results for its calls must not grow the checkpoint without
// limit. Eviction is COUNTED (`delegations_evicted`), never silent.
const PENDING_DELEGATION_LIMIT = 256;
// The persisted prompt text is a prefix of at most 64 KiB of UTF-8, cut on a code-point
// boundary (`text_truncated` says whether it was cut). Shared by both parsers so the bound
// has exactly one owner; codex-parse.js imports it from here.
const PROMPT_TEXT_LIMIT_BYTES = 64 * 1024;

// `kind` of a persisted prompt row. 'human' is a real task the user typed; 'command' and
// 'compaction' are the two turn boundaries the user typed (`/clear`, `/compact`). Anything
// else the classifier types as non-human (task notifications, tool results, harness context,
// peer relays, skill bodies, interrupted markers) is NOT a prompt and is not persisted.
const PROMPT_KIND_HUMAN = 'human';
const PROMPT_KIND_COMMAND = 'command';
const PROMPT_KIND_COMPACTION = 'compaction';

// `…/<proj>/<sid>.jsonl`, `…/<proj>/<sid>.jsonl.bak`, or
// `…/<sid>/subagents/[workflows/<anything>/]agent-<id>.jsonl`. The session id is the
// directory directly above `subagents` for a subagent file; anything else is null.
function claudeFileIdentity(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/');
  const parts = clean.split('/').filter((p) => p.length > 0);
  if (!parts.length) return null;
  const base = parts[parts.length - 1];

  const subagent = /^agent-(.+)\.jsonl$/.exec(base);
  if (subagent) {
    const subagentsIndex = parts.indexOf('subagents');
    if (subagentsIndex >= 1) {
      return { provider: 'claude', sessionId: parts[subagentsIndex - 1], agentId: subagent[1] };
    }
    return null;
  }

  const main = /^(.+?)\.jsonl(?:\.bak)?$/.exec(base);
  if (main) return { provider: 'claude', sessionId: main[1], agentId: '' };

  return null;
}

function previewOf(text) {
  return Array.from(String(text).trim()).slice(0, PREVIEW_CODE_POINTS).join('');
}

// The ARGUMENT KEY of a delegation CALL: the argument that names WHAT was
// launched, read from the call's own arguments object. `delegate` names its brief FILE, the path
// this same call stores verbatim server-side (`worker_sessions.launch_json.originalBriefPath`);
// `resume` names the worker CTM session, spelled LOWERCASE, the one spelling every session id in
// the ledger uses. A value of another type is ABSENCE, never a coerced string: nothing here may
// make two different calls look like the same one, and there is no path to be matched for a value
// that is not a string. Both parsers read this through the one function, so a Codex
// `item.arguments` and a Claude `block.input` cannot drift apart.
function delegationArgKey(tool, args) {
  const input = args && typeof args === 'object' ? args : null;
  if (!input) return null;
  if (tool === 'delegate') return typeof input.brief_path === 'string' ? input.brief_path : null;
  return typeof input.ctm_session_id === 'string' ? input.ctm_session_id.toLowerCase() : null;
}

// Nonempty string evidence, or null. A whitespace-only or non-string value is absence,
// never a value -- nothing downstream may re-label a known model/request id with it.
function nonEmptyText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

// The persisted text of a prompt: the whole text when it fits the 64 KiB UTF-8 budget,
// else the longest code-point prefix that does (`text_truncated` = 1). Cutting by code
// points, never by bytes, is what keeps a surrogate pair from being split into half a
// character at the boundary.
function promptTextFields(text) {
  const full = typeof text === 'string' ? text : '';
  if (Buffer.byteLength(full, 'utf8') <= PROMPT_TEXT_LIMIT_BYTES) {
    return { text: full, text_truncated: 0 };
  }
  let out = '';
  let bytes = 0;
  for (const point of full) {
    const width = Buffer.byteLength(point, 'utf8');
    if (bytes + width > PROMPT_TEXT_LIMIT_BYTES) break;
    out += point;
    bytes += width;
  }
  return { text: out, text_truncated: 1 };
}

// The ONLY two commands that are turn BOUNDARIES: `/compact` rewrites the context, `/clear`
// starts a fresh one. Both break attribution -- the calls that follow belong to the boundary,
// not to the human task from before it. Everything else the classifier calls a local command
// (/model, /status, /config, ...) is chatter inside the current turn and is NOT persisted, so
// no slash-prefix rule exists here. A non-builtin slash command is a prompt the user typed:
// the classifier already types it `human`, and it stays `human`.
//
// `clear` and `compact` are typed by the user, so they appear in two shapes: the XML command
// echo Claude writes into the transcript (the shared command envelope) and a plain
// `/clear` / `/compact [instructions]` row. Both are recognized, and ONLY for these two names.
// A Map, not an object literal: a command literally named `constructor` or `toString` must
// resolve to "not a boundary", never to a prototype member.
const BOUNDARY_COMMAND_KINDS = new Map([
  ['compact', PROMPT_KIND_COMPACTION],
  ['clear', PROMPT_KIND_COMMAND],
]);

function promptKindFor(provenance, text) {
  const bucket = provenance && provenance.provenance;
  // ADMISSION FIRST: the classifier is the authority on whether this row is a prompt at all.
  // A task notification, tool result, harness block, peer relay or skill body that merely
  // CONTAINS the text of a clear/compact command is not a command, never becomes a boundary,
  // and never moves attribution.
  if (bucket !== 'human' && bucket !== 'local_command' && bucket !== 'compaction') return null;
  if (bucket === 'compaction') return PROMPT_KIND_COMPACTION; // the compaction summary row
  const name = plainBoundaryCommandName(text) || commandEchoName(text);
  const boundary = name === null ? undefined : BOUNDARY_COMMAND_KINDS.get(name);
  if (boundary) return boundary;
  if (bucket === 'local_command') return null; // harness chatter, not a turn
  return PROMPT_KIND_HUMAN;
}

// `/clear` or `/compact [instructions]` typed as a plain row: the command is the first
// whitespace-delimited token and must be exactly one of the two allowed names (a `/clearer`
// or `/compactness` prefix is not a command).
function plainBoundaryCommandName(text) {
  const match = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s|$)/.exec(String(text || '').trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  return BOUNDARY_COMMAND_KINDS.has(name) ? name : null;
}

// The name inside the shared command echo envelope, or null.
function commandEchoName(text) {
  const echo = parseCommandEcho(text);
  return echo ? echo.name.toLowerCase() : null;
}

// The prompt text of a Claude user record: a bare string content, or the joined text
// blocks of a content array. A user line with only tool_result blocks has no text and is
// not a prompt boundary.
function claudeUserText(record) {
  const content = record && record.message ? record.message.content : undefined;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  let sawText = false;
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      sawText = true;
      parts.push(block.text);
    }
  }
  return sawText ? parts.join('\n') : null;
}

// The response identity of a Claude call: session + agent + the provider's message id.
// The requestId is deliberately NOT in the key (see the header) -- it rides the row as
// `request_id` provenance.
function claudeCallKey({ sessionId, agentId, responseId }) {
  return `claude:${sessionId}:${agentId}:${responseId}`;
}

function callRowFor(record, lineOffset, { sessionId, agentId, promptId }) {
  const message = record.message;
  const u = message.usage;
  const cacheWrite1h = (u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens) || 0;
  const cacheWrite5m = u.cache_creation && u.cache_creation.ephemeral_5m_input_tokens != null
    ? u.cache_creation.ephemeral_5m_input_tokens
    : Math.max(0, (u.cache_creation_input_tokens || 0) - cacheWrite1h);
  return {
    call_key: claudeCallKey({ sessionId, agentId, responseId: message.id }),
    provider: 'claude',
    session_id: sessionId,
    agent_id: agentId,
    prompt_id: promptId,
    ts: Date.parse(record.timestamp) || 0,
    model: nonEmptyText(message.model),
    request_id: nonEmptyText(record.requestId),
    identity_conflict: 0,
    input: u.input_tokens || 0,
    output: u.output_tokens || 0,
    cache_read: u.cache_read_input_tokens || 0,
    cache_write_1h: cacheWrite1h,
    cache_write_5m: cacheWrite5m,
    reasoning: 0,
    output_final: message.stop_reason != null ? 1 : 0,
    basis: 'record',
    line_offset: lineOffset,
  };
}

// The provider's message id as identity, or '' when the row carries none. It is the ONLY
// admission requirement on the id: any nonempty id is accepted, whatever shape it has. (The
// measured failure was the missing requestId, not the id's shape -- what is asserted here is
// simply that no prefix is required, not any claim about how a given provider spells ids.)
function responseIdOf(message) {
  if (!message) return '';
  const id = message.id;
  if (typeof id === 'string') return id.trim();
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return '';
}

function createClaudeFileParser({ sessionId, agentId = '', state = null } = {}) {
  const persisted = state && typeof state === 'object' ? state : {};
  if (!Object.prototype.hasOwnProperty.call(persisted, 'current_prompt_id')) {
    // The pointer's name says what it now means: the prompt a call belongs to, which is a
    // human task OR the boundary that started the current turn. A checkpoint written before
    // the rename is carried over rather than silently reset to "no prompt".
    persisted.current_prompt_id = Object.prototype.hasOwnProperty.call(persisted, 'human_prompt_id')
      ? persisted.human_prompt_id
      : null;
    delete persisted.human_prompt_id;
  }
  // Delegation calls whose RESULT has not arrived yet, keyed by the tool_use id: the two halves
  // are on different records (and often in different slices), so this is part of the checkpoint.
  // Plain JSON object (the checkpoint round-trips through state_json), insertion-ordered.
  if (!persisted.pending_delegations || typeof persisted.pending_delegations !== 'object') {
    persisted.pending_delegations = {};
  }
  if (!Number.isInteger(persisted.delegations_evicted)) persisted.delegations_evicted = 0;

  let calls = [];
  let prompts = [];
  let aliases = [];
  let spawns = [];
  let delegations = [];
  // Every delegation CALL this file made, accepted or not: the half of the launch an
  // edge loses when the result is destroyed by a transport deadline.
  let attempts = [];
  let reported = null;
  // call_key -> index into `calls` for this drain window.
  const indexByKey = new Map();
  // prompt_id -> true, first-wins within this drain window.
  const seenPrompts = new Set();
  // `<prompt_id>\0<digest>\0<line_offset>` -> true, so one drain never repeats an alias row
  // it just emitted (the store's primary key dedups across passes as well).
  const seenAliases = new Set();

  // The vendor ids of the rows THIS slice saw. A re-read from 0 no
  // longer deletes the file's prior facts up front; instead the store sweeps, at EOF,
  // only the prior facts whose vendor id the new reading OBSERVED and no longer re-emits.
  // So this is the evidence half of that rule: every id that proves a source row is still
  // in the file, whether or not this reading turned it into a fact.
  //
  //   * responses -- the provider message id of every assistant record (with or without
  //     usage: a record the reading no longer admits is exactly one whose call must go);
  //   * prompts   -- the id of every row the parser ACCEPTS as a prompt row, and only
  //     those rows. Later rows of the same turn (a tool_result `user` row, for instance)
  //     carry the same promptId, so collecting the id off every record would "observe" a
  //     prompt whose OWN row the vendor cut -- and the sweep would then delete the prompt
  //     fact and its aliases. Observation happens in the prompt-recording path alone;
  //   * toolUses  -- every tool_use block id, which is the vendor id of a spawn, an edge
  //     and an attempt alike.
  //
  // De-duplicated within the slice (a Set), and NOT persisted in the checkpoint: it
  // describes one slice's reading, never a resume position.
  const observedResponses = new Set();
  const observedPrompts = new Set();
  const observedToolUses = new Set();

  function observeToolUses(content) {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_use') continue;
      if (typeof block.id !== 'string' || block.id === '') continue;
      observedToolUses.add(block.id);
    }
  }

  function recordCall(row) {
    const existing = indexByKey.get(row.call_key);
    if (existing === undefined) {
      indexByKey.set(row.call_key, calls.length);
      calls.push(row);
      return;
    }
    // Keep one call per key: the larger output wins, ties go to the later line.
    // output_final is the max seen across the lines of that key.
    const current = calls[existing];
    // Same response identity, two different nonempty pieces of identity evidence: the row
    // is NOT re-labelled and NOT silently accepted as a new response -- both values are
    // kept as-is and the row records that they disagreed.
    const conflict = (current.request_id != null && row.request_id != null && current.request_id !== row.request_id)
      || (current.model != null && row.model != null && current.model !== row.model);
    // Counts merge PER COLUMN and never regress: a later snapshot with a larger output but a
    // missing/lower input, cache or reasoning total must not overwrite what an earlier
    // snapshot already reported. Identity evidence is first-nonempty-wins; ts/line_offset
    // follow the largest-output snapshot, the line a reader should look at.
    const merged = { ...current };
    merged.request_id = current.request_id != null ? current.request_id : row.request_id;
    merged.model = current.model != null ? current.model : row.model;
    merged.prompt_id = current.prompt_id != null ? current.prompt_id : row.prompt_id;
    merged.input = Math.max(current.input, row.input);
    merged.output = Math.max(current.output, row.output);
    merged.cache_read = Math.max(current.cache_read, row.cache_read);
    merged.cache_write_5m = Math.max(current.cache_write_5m, row.cache_write_5m);
    merged.cache_write_1h = Math.max(current.cache_write_1h, row.cache_write_1h);
    merged.reasoning = Math.max(current.reasoning, row.reasoning);
    merged.output_final = Math.max(current.output_final, row.output_final);
    if (row.output >= current.output) {
      merged.ts = row.ts;
      merged.line_offset = row.line_offset;
      merged.basis = row.basis;
    }
    merged.identity_conflict = conflict
      ? 1
      : Math.max(current.identity_conflict || 0, row.identity_conflict || 0);
    calls[existing] = merged;
  }

  function line(record, lineOffset) {
    if (!record || typeof record !== 'object') return;
    const offset = Number(lineOffset) || 0;

    if (record.type === 'assistant') {
      const message = record.message;
      const usage = message && message.usage;
      const responseId = responseIdOf(message);
      if (responseId !== '') observedResponses.add(responseId);
      observeToolUses(message && message.content);
      // Admission: a usage object and a nonempty response id. A requestId is NOT required (it
      // is absent in the historical transcripts, which is what the
      // old rule discarded), and no prefix is required on the id.
      if (usage && typeof usage === 'object'
          && responseId !== ''
          && nonEmptyText(message.model) !== '<synthetic>') {
        const promptId = agentId === '' ? persisted.current_prompt_id : null;
        recordCall(callRowFor(record, offset, { sessionId, agentId, promptId }));
      }
      // Spawns are recorded for main and subagent files alike.
      const content = message && message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && block.type === 'tool_use' && SPAWN_TOOL_NAMES.has(block.name)) {
            spawns.push({
              session_id: sessionId,
              tool_use_id: block.id,
              prompt_id: agentId === '' ? persisted.current_prompt_id : null,
            });
          }
          // A delegation CALL is not an edge yet: the result lands on a later user record,
          // which is where acceptance is decided. The lead prompt is captured NOW, because
          // that is the prompt the call ran under (a later human turn must not re-point it).
          if (block && block.type === 'tool_use' && typeof block.name === 'string'
              && block.name.startsWith(CLAUDE_PREFIX)) {
            const tool = DELEGATION_TOOLS.get(block.name.slice(CLAUDE_PREFIX.length));
            if (tool) {
              const promptId = agentId === '' ? persisted.current_prompt_id : null;
              const ts = Date.parse(record.timestamp) || 0;
              const pending = persisted.pending_delegations;
              if (!Object.prototype.hasOwnProperty.call(pending, block.id)) {
                const keys = Object.keys(pending);
                if (keys.length >= PENDING_DELEGATION_LIMIT) {
                  delete pending[keys[0]];
                  persisted.delegations_evicted += 1;
                }
              }
              pending[block.id] = { tool, prompt_id: promptId, ts };
              // The ATTEMPT is emitted HERE, at the CALL, and says nothing about the result: a
              // transport deadline destroys the result text while the worker still
              // starts, so this row is the only durable record the launch happened. The lead
              // prompt is captured at call time for the same reason the pending entry captures it.
              attempts.push({
                session_id: sessionId,
                call_id: block.id,
                prompt_id: promptId,
                tool,
                arg_key: delegationArgKey(tool, block.input),
                ts,
                line_offset: offset,
              });
            }
          }
        }
      }
      return;
    }

    // The RESULT of a delegation call: this is where the edge is decided, for main and subagent
    // files alike (a subagent can delegate too, and its tool_use ids are its own). A pending entry
    // is consumed ONCE, whatever the result says -- a rejected or timed-out call is settled, not
    // retried by a later record.
    if (record.type === 'user') {
      const content = record.message && record.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || block.type !== 'tool_result') continue;
          const callId = block.tool_use_id;
          // Own-property lookup: a result whose id was never seen (or a prototype name) has no
          // pending call to settle.
          if (typeof callId !== 'string'
              || !Object.prototype.hasOwnProperty.call(persisted.pending_delegations, callId)) continue;
          const pending = persisted.pending_delegations[callId];
          delete persisted.pending_delegations[callId];
          const text = typeof block.content === 'string'
            ? block.content
            : (Array.isArray(block.content)
              ? block.content.filter((part) => part && part.type === 'text' && typeof part.text === 'string')
                .map((part) => part.text).join('')
              : null);
          const edge = parseDelegationResult(pending && pending.tool, text);
          if (!edge) continue;
          delegations.push({
            session_id: sessionId,
            call_id: callId,
            prompt_id: pending.prompt_id,
            ...edge,
            tool: pending.tool,
            ts: pending.ts,
            line_offset: offset,
          });
        }
      }
    }

    if (record.type === 'cost-state') {
      if (agentId === '') {
        reported = {
          session_id: sessionId,
          total_cost_usd: Number(record.totalCostUSD) || 0,
          model_usage_json: JSON.stringify(record.modelUsage || {}),
          observed_line_offset: offset,
        };
      }
      return;
    }

    // Prompt boundaries are a main-file concern only; subagent files carry no human turns.
    if (agentId !== '') return;
    // A prompt sent while a turn was running is written as an ATTACHMENT, not as a
    // `type:"user"` record. Normalize it into the user entry it stands for FIRST, then run
    // exactly the one classifier a plain user row runs -- the attachment is a transport
    // detail, never a second provenance rule.
    const entry = record.type === 'attachment' ? claudeQueuedPromptEntry(record) : record;
    if (!entry || entry.type !== 'user') return;
    const text = claudeUserText(entry);
    if (text === null) return;
    const provenance = classifyUserProvenance({ provider: 'claude', entry, text });
    const kind = promptKindFor(provenance, text);
    if (kind === null) return;
    // The stored id is the compatibility alias downstream attribution already uses; the
    // row's own uuid is preserved beside it as a digest, so neither can collapse into the
    // other silently.
    const promptId = nonEmptyText(entry.promptId) || nonEmptyText(entry.uuid);
    if (!promptId) return;
    // The row is accepted as a prompt, so its id proves THIS record's own row is present.
    // Recorded here, and nowhere else: an id carried by a later row of the same
    // turn would observe a prompt whose own row the vendor removed.
    observedPrompts.add(promptId);
    const digest = providerMessageDigestFor(nonEmptyText(entry.uuid)) || null;
    // Every persisted prompt row is where attribution goes next -- a human task, or the
    // `/clear` / `/compact` boundary that broke the previous turn. A boundary therefore gets
    // its OWN bucket: the calls that follow it are not silently charged to the human task from
    // before it. (Rows that are not prompts at all -- notifications, tool results, harness
    // chatter -- never move it.)
    persisted.current_prompt_id = promptId;
    // The ALIAS is per RECORD, not per row: two records can share a preferred prompt id and
    // still carry different source uuids (a re-delivered or rewritten row). Emitting it before
    // the dedup above is what keeps the second identity instead of dropping it -- the singular
    // digest on the row can only hold one of them.
    if (digest && !seenAliases.has(`${promptId}\u0000${digest}\u0000${offset}`)) {
      seenAliases.add(`${promptId}\u0000${digest}\u0000${offset}`);
      aliases.push({
        session_id: sessionId,
        prompt_id: promptId,
        provider_message_digest: digest,
        line_offset: offset,
      });
    }
    if (seenPrompts.has(promptId)) return;
    seenPrompts.add(promptId);
    const textFields = promptTextFields(text);
    prompts.push({
      session_id: sessionId,
      prompt_id: promptId,
      ts: Date.parse(entry.timestamp) || 0,
      preview: previewOf(text),
      provider_message_digest: digest,
      content_fingerprint: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
      kind,
      text: textFields.text,
      text_truncated: textFields.text_truncated,
      line_offset: offset,
    });
  }

  function drain() {
    const out = {
      calls, prompts, aliases, spawns, delegations, attempts, reported,
      // The ids this slice observed. Never persisted: they describe one slice's
      // reading, and the store clears its own copy of them at EOF.
      observed: {
        responses: [...observedResponses],
        prompts: [...observedPrompts],
        toolUses: [...observedToolUses],
      },
      state: persisted,
    };
    calls = [];
    prompts = [];
    aliases = [];
    spawns = [];
    delegations = [];
    attempts = [];
    reported = null;
    indexByKey.clear();
    seenAliases.clear();
    seenPrompts.clear();
    observedResponses.clear();
    observedPrompts.clear();
    observedToolUses.clear();
    return out;
  }

  return { line, drain };
}

function parseClaudeAgentMeta(meta, { sessionId, agentId } = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const description = typeof m.description === 'string' ? m.description.slice(0, 200) : '';
  return {
    session_id: sessionId,
    agent_id: agentId,
    parent_agent_id: null,
    parent_tool_use_id: m.toolUseId || null,
    agent_type: m.agentType || null,
    description: description || null,
  };
}

module.exports = {
  claudeFileIdentity,
  createClaudeFileParser,
  delegationArgKey,
  parseClaudeAgentMeta,
  promptTextFields,
  promptKindFor,
  PROMPT_TEXT_LIMIT_BYTES,
  PROMPT_KIND_HUMAN,
  PROMPT_KIND_COMMAND,
  PROMPT_KIND_COMPACTION,
  CLAUDE_MARKERS,
};

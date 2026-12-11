'use strict';

// Codex rollout parser for the usage ledger.
//
// Pure: it takes an already-parsed JSON object per line and returns facts. No fs, no DB.
// The caller owns the read loop and the JSON.parse, so there is no try/catch here.
//
// Two call bases: `token_usage_record` (the precise one, `basis='record'`) and, for the
// older rollouts that never write a record, the `event_msg/token_count` fallback
// (`basis='token_count'`). A file that starts with token_count lines and later produces a
// record switches to `record` permanently; the already-emitted token_count calls stay in
// the ledger, marked by their basis, because they cover turns the record may not restate.

const crypto = require('node:crypto');

const { codexMessageFromEntry, codexUserKey } = require('../session-history');
const { normalizeTranscriptMessage, boundParsedMessage } = require('../transcript-message-normalization');
const { resolveMaxInlineBytes } = require('../inline-row-bounds');
const { messageIdentity } = require('../conversation-provider-adapters');
const { providerMessageDigestFor } = require('../conversation-provider-message-identity');
// The prompt text bound (64 KiB UTF-8, cut on a code-point boundary) has exactly one owner;
// Claude's parser sits next to this one and owns it for both.
const { promptTextFields, PROMPT_KIND_HUMAN, delegationArgKey } = require('./claude-parse');
const { DELEGATION_TOOLS, parseDelegationResult } = require('./delegation-edge');

// The scanner prefilter for Codex rollouts. `response_item` is the ACTUAL human-message
// representation a current rollout writes (`{"type":"response_item","payload":{"type":
// "message","role":"user",...}}`): a file whose TUI never wrote `event_msg/user_message`
// carries every human turn there, so a prefilter without it drops the whole session's
// prompts. The parser (not the marker) is what decides which of those rows is a human
// prompt -- `codexMessageFromEntry` classifies every admitted line.
//
// `McpToolCall` is the delegation-edge carrier: a completed MCP tool item is the only
// record that names the worker session a lead launched, and it carries NO other marker, so
// without it that line is never even delivered to the parser. The marker is deliberately the
// ITEM TYPE, not the payload type: only MCP tool items can hold a delegation result, and every
// other `item_completed` (a shell command, a patch) is left unread.
const CODEX_MARKERS = ['"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"', '"task_started"', '"user_message"', '"response_item"', '"McpToolCall"'];

const MAX_INLINE_ROW_BYTES = resolveMaxInlineBytes();
const PREVIEW_CODE_POINTS = 400;
const CONTENT_HASH_CHARS = 16;

// Event-derived prompt identity: `codex-prompt:` + the canonical source-event
// digest. The NATIVE turn id rides beside it as `native_turn_id` and is never folded into
// the identity -- one native turn can carry several human messages, and keying a prompt on
// the turn id silently merges them.
const PROMPT_ID_PREFIX = 'codex-prompt:';

// The importer's own echo window (lib/session-history.js `CODEX_USER_ECHO_DEDUP_WINDOW_MS`,
// applied by `createCodexUserDeduper`). That module exports the KEY function
// (`codexUserKey`) but not the window constant, so the policy is mirrored here through the
// same key and the same 5000 ms. FIDELITY BOUNDARY: this constant is a copy -- if the
// importer's window changes, this one must move with it, or a rollout entry and its
// model-facing copy stop collapsing into one prompt.
const PROMPT_ECHO_WINDOW_MS = 5000;
// The checkpoint carries bounded HASH + timestamp evidence of the prompts admitted so far
// (never prompt text), so echo dedup survives a drain/resume boundary without persisting
// any transcript content.
const PROMPT_ECHO_STATE_LIMIT = 512;
// Bound the per-file checkpoint array of session_meta ids. A normal rollout
// writes one; a heavily forked one a handful. Past the cap the OLDEST ids are dropped (the
// newest are what `resolveTurnOwner` matches a current turn against) and counted in
// `meta_ids_dropped`, which round-trips through usage_files.state_json.
const META_IDS_STATE_LIMIT = 256;

// An MCP item's `arguments` is an OBJECT on a current rollout and a JSON STRING on some of them
// (the wire shape is a JSON-RPC params object that a rollout may store serialized). A string is
// parsed under the same 64 KiB ceiling every other persisted transcript text uses, and any other
// shape carries no argument evidence at all -- never a coerced one.
const MAX_ARGUMENTS_TEXT = 64 * 1024;

function parseMcpArguments(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value === '' || value.length > MAX_ARGUMENTS_TEXT) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null; /* expected: an arguments blob that is not JSON; the call then carries no argument evidence */
  }
}

// The instant a tool CALL began: Codex writes the call's own DURATION beside the completion, so
// the completion time minus that duration is when the call was made. The duration is used only
// when both halves are finite numbers -- the completion timestamp is the only instant the record
// itself proves, and a missing or malformed duration leaves it standing. Floored to whole ms,
// which is the unit the read side compares in.
function callStartMs(completedMs, duration) {
  const d = duration && typeof duration === 'object' ? duration : null;
  const secs = d ? d.secs : null;
  const nanos = d ? d.nanos : null;
  if (!Number.isFinite(secs) || !Number.isFinite(nanos)) return completedMs;
  return Math.floor(completedMs - (secs * 1000 + nanos / 1e6));
}

function previewOf(text) {
  return Array.from(String(text).trim()).slice(0, PREVIEW_CODE_POINTS).join('');
}

// A stable JSON serialization: object keys are sorted at every depth so two equal
// usage objects always produce the same string regardless of key order. Primitives
// defer to JSON.stringify (numbers, strings, booleans, null).
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// The content key of a token_count call: the sha1 of its stable cumulative total.
// The total is unique per call within a thread, so a copied call keys identically in
// every fork AND in the parent's own rollout — the re-count collapses to one row.
function contentHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, CONTENT_HASH_CHARS);
}

// input excludes the cached prefix; Codex reports them separately (openai/codex
// `TokenUsageRecord`, `non_cached_input = input - cached`).
function callRowFromUsage(usage, { callKey, basis, sessionId, agentId, promptId, ts, model, lineOffset }) {
  const u = usage && typeof usage === 'object' ? usage : {};
  return {
    call_key: callKey,
    provider: 'codex',
    session_id: sessionId,
    agent_id: agentId,
    prompt_id: promptId,
    ts,
    model: model || null,
    input: Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)),
    output: u.output_tokens || 0,
    cache_read: u.cached_input_tokens || 0,
    cache_write_5m: u.cache_write_input_tokens || 0,
    cache_write_1h: 0,
    reasoning: u.reasoning_output_tokens || 0,
    output_final: 1,
    basis,
    line_offset: lineOffset,
  };
}

function createCodexFileParser({ state = null, sourcePath = '' } = {}) {
  const persisted = state && typeof state === 'object' ? state : {};
  if (!Object.prototype.hasOwnProperty.call(persisted, 'mode')) persisted.mode = null;
  if (!Object.prototype.hasOwnProperty.call(persisted, 'agent_emitted')) persisted.agent_emitted = false;
  // The file owner: the id of the FIRST session_meta. A forked rollout copies the
  // parent's session_meta on its second line, so "last one wins" would attribute the
  // whole file to the parent; the first line is always the child that owns the file.
  if (!Object.prototype.hasOwnProperty.call(persisted, 'owner_thread_id')) persisted.owner_thread_id = null;
  // Every session_meta id seen, deduped, in file order (arrays + strings only, so the
  // state round-trips through usage_files.state_json unchanged). Bounded by
  // META_IDS_STATE_LIMIT; `meta_ids_dropped` counts the oldest ids evicted past it.
  if (!Array.isArray(persisted.meta_ids)) persisted.meta_ids = [];
  if (!Number.isFinite(persisted.meta_ids_dropped)) persisted.meta_ids_dropped = 0;
  // The thread a turn belongs to (UUIDv7-resolved); before the first task_started it
  // is the owner thread.
  if (!Object.prototype.hasOwnProperty.call(persisted, 'turn_owner')) persisted.turn_owner = null;
  // The CURRENT source turn: the local turn id of the last task_started, and its native
  // root turn (an explicit nested root, else the local turn). Both are native IDs; they are
  // correlation evidence, never prompt identity.
  if (!Object.prototype.hasOwnProperty.call(persisted, 'local_turn_id')) persisted.local_turn_id = null;
  if (!Object.prototype.hasOwnProperty.call(persisted, 'root_turn_id')) persisted.root_turn_id = null;
  // The most recent ADMITTED human event of the current source turn. Cleared by a new
  // task_started, so a call that arrives before this turn's first human is UNRESOLVED
  // instead of being charged to the previous turn's prompt.
  if (!Object.prototype.hasOwnProperty.call(persisted, 'current_prompt_id')) persisted.current_prompt_id = null;
  // Bounded [{k: key-hash, t: timestamp_ms|null}] echo evidence, newest last.
  if (!Array.isArray(persisted.prompt_echo)) persisted.prompt_echo = [];
  // Last total_token_usage JSON seen PER TURN OWNER: a copied parent block must not
  // suppress the child's first own call (different owner => independent last totals).
  if (!persisted.last_totals || typeof persisted.last_totals !== 'object') persisted.last_totals = {};

  let calls = [];
  let prompts = [];
  const delegations = [];
  // Every delegation CALL this rollout made, accepted or not: the half of the launch an
  // edge loses when the result is destroyed by a transport deadline.
  const attempts = [];
  const agents = [];
  const seenPrompts = new Set();

  // The ledger convention (Claude parser, read model, page): agent_id '' is the
  // SESSION's MAIN agent. Codex's root thread id equals its session_id, so a call whose
  // thread IS the session root belongs to the main agent and must be stored under ''.
  // Child threads keep their own id.
  function agentFor(threadId) {
    if (!threadId) return threadId || null;
    const sid = persisted.session_id;
    if (sid && String(threadId).toLowerCase() === String(sid).toLowerCase()) return '';
    return threadId;
  }

  // The agent row is emitted with the first call of the file (once per state), never on
  // its own, so a rollout that produced no call leaves no orphan agent. It describes the
  // OWNER thread — its parent, agent_type and description come from the first session_meta.
  // The session ROOT (main agent) has no usage_agents row, matching Claude's root; a
  // child whose parent IS the session root nests directly under '' (the main agent).
  function pushCall(row) {
    calls.push(row);
    if (persisted.agent_emitted) return;
    persisted.agent_emitted = true;
    const owner = persisted.owner_thread_id || persisted.thread_id || null;
    const sid = persisted.session_id || null;
    const isRoot = !!owner && !!sid && String(owner).toLowerCase() === String(sid).toLowerCase();
    if (isRoot) return; // the main agent has no usage_agents row
    const parent = persisted.parent_thread_id || null;
    const parentIsRoot = !!parent && !!sid && String(parent).toLowerCase() === String(sid).toLowerCase();
    agents.push({
      session_id: sid || owner,
      agent_id: owner,
      parent_agent_id: parentIsRoot ? '' : (parent || null),
      parent_tool_use_id: null,
      agent_type: persisted.agent_type || null,
      description: persisted.description || null,
    });
  }

  // Thread and turn ids are UUIDv7: their lowercase hex strings sort chronologically.
  // A copied grandparent turn (older id) resolves to the grandparent, a copied parent
  // turn to the parent, and the child's own turns to the child. The owner of a turn is
  // the LARGEST meta id <= the turn id; if none qualifies, the smallest meta id.
  function resolveTurnOwner(turnId) {
    const ids = persisted.meta_ids;
    if (!ids || ids.length === 0) return persisted.owner_thread_id || null;
    const t = String(turnId || '').toLowerCase();
    if (!t) return persisted.owner_thread_id || null;
    let best = null;
    let smallest = null;
    for (const id of ids) {
      const s = String(id).toLowerCase();
      if (smallest === null || s < smallest) smallest = s;
      if (s <= t && (best === null || s > best)) best = s;
    }
    return best === null ? smallest : best;
  }

  // --- human prompt facts ----------------------------------------
  // The importer's comparison unit, reduced to a fixed-width hash so the checkpoint never
  // carries prompt text. The hash is the FULL sha256 of the importer's `codexUserKey`:
  // a truncated digest only widens the chance that two different prompts share an echo
  // entry, and the state is bounded by entry COUNT (512), not by key width.
  function promptEchoKey(text) {
    const key = codexUserKey(text);
    return key ? crypto.createHash('sha256').update(key, 'utf8').digest('hex') : null;
  }

  // The importer's rule verbatim: the same key seen within ±PROMPT_ECHO_WINDOW_MS is the
  // SAME logical prompt, and an unknown time on either side never separates two copies.
  function promptEchoSeen(key, tsMs) {
    for (const entry of persisted.prompt_echo) {
      if (!entry || entry.k !== key) continue;
      const prior = Number.isFinite(entry.t) ? entry.t : null;
      if (tsMs === null || prior === null) return true;
      if (Math.abs(tsMs - prior) <= PROMPT_ECHO_WINDOW_MS) return true;
    }
    return false;
  }

  function rememberPromptEcho(key, tsMs) {
    persisted.prompt_echo.push({ k: key, t: tsMs === null ? null : tsMs });
    if (persisted.prompt_echo.length > PROMPT_ECHO_STATE_LIMIT) {
      persisted.prompt_echo.splice(0, persisted.prompt_echo.length - PROMPT_ECHO_STATE_LIMIT);
    }
  }

  // The turn evidence of ONE human event. The record's OWN explicit identity
  // (`internal_chat_message_metadata_passthrough.turn_id`, present on every response_item message
  // a current rollout writes) is the strongest evidence; the task_started-derived turn is used
  // only when the record carries none.
  //   'explicit'      -- the record names the turn (and agrees with the current source turn, if one
  //                      is known yet);
  //   'inherited'     -- the record carries none, so the current source turn applies;
  //   'contradiction' -- the two disagree. The native identity is then UNKNOWN (never resolved by
  //                      timestamp proximity) AND the event must not take local ownership of the
  //                      turn's calls: the fact stays visible, but the calls stay unresolved.
  function humanTurnEvidence(payload) {
    const passthrough = payload.internal_chat_message_metadata_passthrough;
    const explicit = passthrough && typeof passthrough === 'object' ? passthrough.turn_id : null;
    const current = persisted.local_turn_id;
    if (!explicit) return { kind: current ? 'inherited' : 'none', turnId: current ? String(current) : null };
    const id = String(explicit);
    if (current && id.toLowerCase() !== String(current).toLowerCase()) return { kind: 'contradiction', turnId: null };
    return { kind: 'explicit', turnId: id };
  }

  // The SESSION a prompt fact belongs to is the THREAD THAT OWNS its turn -- never the file's
  // billing aggregate (`persisted.session_id`). A child rollout copies its parent's history and
  // declares the TREE ROOT as its session_id, so scoping facts that way would (a) bill every
  // copied parent prompt to the root and (b) bill the child's OWN local brief to the parent,
  // where it would surface as a human task nobody wrote. `resolveTurnOwner` (UUIDv7 over every
  // session_meta id in the file) names the thread a turn belongs to: a ROOT session has
  // thread id === session id, so copied root prompts keep their canonical identity, and a child
  // turn names the child. The file owner is the fallback only when no turn is known.
  function promptSessionIdFor(turnId) {
    const owner = turnId ? resolveTurnOwner(turnId) : null;
    return owner || persisted.owner_thread_id || persisted.session_id || persisted.thread_id || null;
  }

  // Admit ONE human event: identity is the canonical source-event digest, computed in the
  // importer's exact order (normalize -> bound -> messageIdentity) so the ledger prompt_id
  // and the canonical conversation row describe the same event. It also becomes the current
  // prompt of the source turn, which is what the turn's own calls bind to.
  function admitHumanPrompt(payload, record, msg, offset, lineEndOffset, ts) {
    const normalized = normalizeTranscriptMessage(msg);
    if (!normalized) return;
    // Overflow previews require exact source coordinates; guessing them would mint a
    // semantic identity that cannot match the canonical imported message.
    const needsPosition = MAX_INLINE_ROW_BYTES > 0
      && Buffer.byteLength(normalized.text, 'utf8') > MAX_INLINE_ROW_BYTES;
    const hasPosition = !!sourcePath && Number.isFinite(offset)
      && offset >= 0 && Number.isFinite(lineEndOffset) && lineEndOffset > offset;
    const canonical = needsPosition && !hasPosition ? null : boundParsedMessage(
      normalized, sourcePath, { byteStart: offset, byteEnd: lineEndOffset },
    );
    const sourceEventDigest = canonical ? crypto.createHash('sha256')
      .update(messageIdentity(canonical, 0).semanticMessageKey).digest('hex') : null;
    // No digest means no event identity: the human event is NOT admitted (the same rule the
    // Claude parser applies to a prompt record with no id), and the calls of this turn stay
    // unresolved rather than being charged to a guessed prompt.
    if (!sourceEventDigest) {
      persisted.current_prompt_id = null;
      return;
    }
    const promptId = `${PROMPT_ID_PREFIX}${sourceEventDigest}`;
    const evidence = humanTurnEvidence(payload);
    // The SAME logical human message is written twice in some rollouts (the composer event
    // and the model-facing response_item copy). The importer collapses those copies with
    // `codexUserKey` + a 5 s window and keeps the FIRST one; mirroring it here keeps the
    // ledger prompt count identical to the canonical one. Distinct messages (different
    // text, or the same text outside the window) stay distinct events.
    const echoKeyValue = promptEchoKey(msg.text);
    const tsMs = ts > 0 ? ts : null;
    const isEcho = echoKeyValue !== null && promptEchoSeen(echoKeyValue, tsMs);
    // The FIRST copy of the event already owns the turn's current prompt; a later copy is
    // the same logical prompt and must not re-point ownership at an identity no row carries.
    if (isEcho) return;
    if (echoKeyValue !== null) rememberPromptEcho(echoKeyValue, tsMs);
    // A CONTRADICTORY event stays a visible prompt FACT but never becomes the turn's
    // owner -- the next local call must stay unresolved instead of being charged to a message the
    // human did not send in this turn.
    persisted.current_prompt_id = evidence.kind === 'contradiction' ? null : promptId;
    if (seenPrompts.has(promptId)) return;
    seenPrompts.add(promptId);
    const textFields = promptTextFields(msg.text);
    prompts.push({
      // The fact belongs to the message-owning THREAD, not the billing aggregate.
      session_id: promptSessionIdFor(evidence.turnId),
      prompt_id: promptId,
      ts,
      preview: previewOf(msg.text),
      // A rollout entry carries no provider message uuid of its own (measured against
      // tests/fixtures/usage-transcripts/codex-root-0160.jsonl and
      // tests/fixtures/usage-ledger/codex-record.jsonl), so the digest is ABSENT --
      // never a re-hash of prompt_id, which would silently collapse the source row
      // identity and the preferred prompt id into one value.
      provider_message_digest: providerMessageDigestFor(record.uuid) || null,
      source_event_digest: sourceEventDigest,
      content_fingerprint: crypto.createHash('sha256').update(msg.text, 'utf8').digest('hex'),
      // The NATIVE local turn, a separate nullable fact: several human messages can share
      // it, and the read side resolves a native child correlation through it only when it
      // identifies exactly one canonical human.
      native_turn_id: evidence.turnId,
      // The TUI writes `user_message` only for text the human actually typed
      // (codexMessageFromEntry), so a Codex prompt is always a human turn.
      kind: PROMPT_KIND_HUMAN,
      text: textFields.text,
      text_truncated: textFields.text_truncated,
      line_offset: offset,
    });
  }

  // Exact local ownership. An explicit `root_turn_id` that
  // DIFFERS from the call's own local turn is the call's PARENT-ROOT correlation and outranks
  // the source turn's current human: a native child rollout writes its calls as
  // `{thread_id: child, turn_id: childTurn, root_turn_id: parentHumanTurn}`, and the child's own
  // local brief is NOT the parent's human turn. Only a call that is on this source's own thread,
  // whose local turn IS the current source turn, AND whose root does not point elsewhere binds to
  // the most recent admitted human event of that turn (source order). Everything else keeps the
  // EXPLICIT native root turn id, which the read side resolves through
  // `usage_prompts.native_turn_id` (or counts as unresolved/ambiguous). It is never rewritten
  // into a different identity here.
  function promptIdForCall(payload) {
    const owner = persisted.owner_thread_id ? String(persisted.owner_thread_id).toLowerCase() : null;
    const thread = payload.thread_id ? String(payload.thread_id).toLowerCase() : null;
    const ownThread = !owner || !thread || thread === owner;
    const localTurn = payload.turn_id ? String(payload.turn_id).toLowerCase() : null;
    const rootTurn = payload.root_turn_id ? String(payload.root_turn_id) : null;
    const currentTurn = persisted.local_turn_id ? String(persisted.local_turn_id).toLowerCase() : null;
    const ownTurn = ownThread && localTurn !== null && currentTurn !== null && localTurn === currentTurn;
    const rootPointsElsewhere = !!rootTurn && (localTurn === null || rootTurn.toLowerCase() !== localTurn);
    if (ownTurn && !rootPointsElsewhere) {
      // A new turn clears the current prompt BEFORE a human arrives: a call that precedes
      // this turn's first human event is unresolved, never the previous turn's prompt.
      return persisted.current_prompt_id || null;
    }
    if (rootTurn) return rootTurn;
    // With no explicit root, the call's OWN local turn is the only native
    // evidence it carries. Falling back to the current source turn's root would charge a turn this
    // source is not on to whatever human happens to be current -- an explicit old native id can be
    // resolved only by its own evidence, and with none it stays unlinked.
    if (localTurn !== null) return String(payload.turn_id);
    return null;
  }

  function line(record, lineOffset, lineEndOffset) {
    if (!record || typeof record !== 'object') return;
    const offset = Number(lineOffset) || 0;
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
    if (!payload) return;
    const ts = Date.parse(record.timestamp) || 0;

    if (record.type === 'session_meta') {
      // The first session_meta is the file owner; a copied parent meta on line 1 must
      // never re-point session_id / thread_id / the agent row at the parent.
      // Ids are normalized to lowercase so an agent_id, a turn_owner and a call_key
      // owner are always the same spelling (UUIDv7 comparison is lowercase).
      const metaId = payload.id ? String(payload.id).toLowerCase() : null;
      if (metaId && !persisted.meta_ids.includes(metaId)) {
        persisted.meta_ids.push(metaId);
        if (persisted.meta_ids.length > META_IDS_STATE_LIMIT) {
          const overflow = persisted.meta_ids.length - META_IDS_STATE_LIMIT;
          persisted.meta_ids.splice(0, overflow);
          persisted.meta_ids_dropped += overflow;
        }
      }
      if (persisted.owner_thread_id === null) {
        persisted.owner_thread_id = metaId;
        persisted.thread_id = metaId;
        persisted.session_id = payload.session_id || payload.id || null;
        const spawn = payload.source && payload.source.subagent && payload.source.subagent.thread_spawn;
        persisted.parent_thread_id = payload.parent_thread_id
          || (spawn && spawn.parent_thread_id)
          || null;
        persisted.agent_type = payload.agent_nickname
          || (spawn && spawn.agent_nickname)
          || null;
        persisted.description = payload.agent_path || null;
      }
      if (persisted.turn_owner === null) persisted.turn_owner = persisted.owner_thread_id;
      return;
    }

    if (record.type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model) persisted.model = payload.model;
      return;
    }

    if (record.type === 'event_msg' && payload.type === 'task_started') {
      // `turn_attribution` is the nested form; a current rollout writes the plain
      // `payload.turn_id`, so both seed the turn. The nested root is preferred when it is
      // there, and NOTHING is carried over from the previous turn: legacy `root_turn_id`
      // retention made the next turn's early calls look like they belonged to the turn
      // before it.
      const attribution = payload.turn_attribution && typeof payload.turn_attribution === 'object'
        ? payload.turn_attribution : {};
      // The root id is the last fallback for the local turn: a rollout that states only its
      // root still names the turn this source is currently on.
      const localTurn = attribution.turn_id || payload.turn_id || attribution.root_turn_id || null;
      persisted.local_turn_id = localTurn === null ? null : String(localTurn);
      persisted.root_turn_id = attribution.root_turn_id
        ? String(attribution.root_turn_id)
        : (localTurn === null ? null : String(localTurn));
      // A new source turn starts with NO current human: a call that arrives before this
      // turn's first human event stays unresolved.
      persisted.current_prompt_id = null;
      // A forked rollout copies the parent's turn ids ahead of the child's own turns;
      // the UUIDv7 ordering picks which thread each turn belongs to.
      if (localTurn) persisted.turn_owner = resolveTurnOwner(localTurn);
      return;
    }

    // BOTH human-message representations go through the one classifier in session-history:
    // the composer event (`event_msg/user_message`) and the model-facing copy
    // (`response_item/message`, role=user), which is the only form a current rollout writes.
    // Only provenance='human' becomes a ledger prompt -- injected context
    // (<environment_context>, AGENTS.md instructions, skill loads) is classified non-human
    // there and is never re-classified here.
    if ((record.type === 'event_msg' && payload.type === 'user_message')
      || (record.type === 'response_item' && payload.type === 'message')) {
      const msg = codexMessageFromEntry(record);
      if (msg && msg.role === 'user' && msg.provenance === 'human') {
        admitHumanPrompt(payload, record, msg, offset, lineEndOffset, ts);
      }
      return;
    }

    if (record.type === 'token_usage_record') {
      persisted.mode = 'record';
      if (payload.thread_id) persisted.thread_id = payload.thread_id;
      if (payload.session_id) persisted.session_id = payload.session_id;
      pushCall(callRowFromUsage(payload.usage, {
        callKey: `codex:${payload.response_id}`,
        basis: 'record',
        sessionId: payload.session_id || persisted.session_id || persisted.thread_id || null,
        agentId: agentFor(payload.thread_id || persisted.owner_thread_id || persisted.thread_id || null),
        promptId: promptIdForCall(payload),
        ts,
        model: persisted.model,
        lineOffset: offset,
      }));
      return;
    }

    if (record.type === 'event_msg' && payload.type === 'token_count') {
      if (persisted.mode === 'record') return;
      const info = payload.info;
      if (!info || typeof info !== 'object') return;
      // The cumulative total is unique per call within a thread, so it is the call's
      // identity: a copied call keys the same in every fork and in the parent's own
      // rollout, and the ledger stores it once. The line offset is provenance only.
      const total = stableStringify(info.total_token_usage);
      const turnOwner = persisted.turn_owner || persisted.owner_thread_id || persisted.thread_id || null;
      const ownerKey = turnOwner === null ? '' : String(turnOwner);
      if (persisted.last_totals[ownerKey] === total) return;
      persisted.last_totals[ownerKey] = total;
      if (persisted.mode == null) persisted.mode = 'token_count';
      pushCall(callRowFromUsage(info.last_token_usage, {
        callKey: `codex-tc:${turnOwner}:${contentHash(total)}`,
        basis: 'token_count',
        sessionId: persisted.session_id || persisted.owner_thread_id || null,
        agentId: agentFor(turnOwner),
        // This legacy event carries no turn of its own: it belongs to the current admitted
        // human of the source turn, and to NOTHING when there is none.
        promptId: persisted.current_prompt_id || null,
        ts,
        model: persisted.model,
        lineOffset: offset,
      }));
      return;
    }

    // A DELEGATION EDGE and its ATTEMPT: the lead LAUNCHED a
    // worker. Codex writes the whole tool item on one line, so the call identity (`item.id`) and
    // its result text are both here.
    //
    // The ATTEMPT is written FIRST and unconditionally: it says the CALL was made, which is true
    // whatever the result says. Only a COMPLETED call that RESOLVED is an EDGE: a failed call, a
    // transport timeout whose result text is not JSON at all, a worker generation that
    // cannot be read back, and a resume the worker refused all leave no edge (the delegation is
    // not PROVEN to have happened) -- while the attempt keeps the launch visible, which is the
    // whole point: the deadline destroys the result, never the worker.
    if (record.type === 'event_msg' && payload.type === 'item_completed') {
      const item = payload.item;
      if (!item || typeof item !== 'object' || item.type !== 'McpToolCall') return;
      const tool = DELEGATION_TOOLS.get(item.tool);
      if (!tool || item.server !== 'memda') return;
      attempts.push({
        // The lead session this call belongs to: the SAME identity expression the edge and a call
        // row on this line carry, so an attempt can never end up under a second spelling.
        session_id: payload.session_id || persisted.session_id || persisted.thread_id || null,
        call_id: String(item.id),
        prompt_id: promptIdForCall(payload),
        tool,
        arg_key: delegationArgKey(tool, parseMcpArguments(item.arguments)),
        // The CALL START, not the completion: the read side compares this against the instant the
        // launch record (worker_sessions.created_at) was written.
        ts: callStartMs(ts, item.duration),
        line_offset: offset,
      });
      if (item.status !== 'completed') return;
      const content = item.result && item.result.content;
      const textBlock = Array.isArray(content) ? content.find((block) => block && block.type === 'text') : null;
      const edge = parseDelegationResult(tool, textBlock ? textBlock.text : null);
      if (!edge) return;
      delegations.push({
        // The lead session this edge belongs to: the SAME identity expression a call row on this
        // line carries, so an edge and the calls it explains can never end up under two spellings
        // of one session.
        session_id: payload.session_id || persisted.session_id || persisted.thread_id || null,
        call_id: String(item.id),
        prompt_id: promptIdForCall(payload),
        ...edge,
        tool,
        ts,
        line_offset: offset,
      });
    }
  }

  function drain() {
    const out = {
      calls,
      prompts,
      spawns: [],
      delegations: delegations.splice(0),
      attempts: attempts.splice(0),
      agents: agents.slice(),
      reported: null,
      state: persisted,
    };
    calls = [];
    prompts = [];
    agents.length = 0;
    seenPrompts.clear();
    return out;
  }

  return { line, drain };
}

module.exports = { createCodexFileParser, META_IDS_STATE_LIMIT, CODEX_MARKERS };

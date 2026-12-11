'use strict';

// Replay a recorded Claude Code worker
// transcript turn-by-turn against a /ctm-dev proxy route at a chosen effort/tool
// setting, so latency claims come from a repeatable bench ("bench before belief")
// rather than a single live trial. Also enforces the rule that the tool set sent must not
// change between consecutive turns under the same setting.
//
// Pure module -- no fs, no network. Parses transcript text into turns, builds one
// Anthropic Messages request body per (turn, setting), parses a full SSE response
// text into a result row, and renders the per-setting summary table.
// bin/worker-replay.js (the CLI) owns argv->exit-code wiring, file IO, and HTTP.

// bin/worker-trial-lib.js is a sibling module in this worktree -- read
// only its PRIMARY_PORTS export, never edit that file.
const { PRIMARY_PORTS } = require('../bin/worker-trial-lib');

const EFFORT_SETTINGS = new Set(['default', 'low', 'medium', 'xhigh']);

// Review fix: a real Claude Code worker
// sends max_tokens: 32000 on every turn (lib/create/resolve-launch-params.js), and the
// CTM proxy caps it at the route's maxOutputTokens (lib/model-proxy/chat-upstream.js)
// -- a lower replay cap truncates long thinking turns and understates wall time,
// so the bench must replay what the worker actually sends. Checked several real
// transcripts under ~/.claude/projects/: no assistant message or prompt_snapshot
// attachment records a max_tokens field anywhere, so buildRequestForTurn below still
// prefers a recorded value on the off chance a transcript format carries one, but in
// practice this constant is the sole source.
const WORKER_MAX_TOKENS = 32000;

// ---------------------------------------------------------------------------
// Setting spec parsing ("default" | "medium" | "low" | "xhigh" | "mintools" |
// "<effort>+mintools").
// ---------------------------------------------------------------------------

function parseSettingSpec(spec) {
  const parts = String(spec || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('worker-replay: empty --settings entry');
  let effort = 'default';
  let mintools = false;
  for (const part of parts) {
    if (part === 'mintools') { mintools = true; continue; }
    if (EFFORT_SETTINGS.has(part)) { effort = part; continue; }
    throw new Error(`worker-replay: unknown setting component "${part}" in "${spec}"`);
  }
  return { label: String(spec), effort, mintools };
}

function parseSettingsArg(argValue) {
  const spec = argValue || 'default';
  return String(spec).split(',').map((s) => s.trim()).filter(Boolean).map(parseSettingSpec);
}

// ---------------------------------------------------------------------------
// --turns 0-21 style range parsing.
// ---------------------------------------------------------------------------

function parseTurnsRange(spec) {
  if (!spec) return null;
  const trimmed = String(spec).trim();
  const range = /^(\d+)-(\d+)$/.exec(trimmed);
  if (range) return { start: Number(range[1]), end: Number(range[2]) };
  const single = /^(\d+)$/.exec(trimmed);
  if (single) return { start: Number(single[1]), end: Number(single[1]) };
  throw new Error(`worker-replay: invalid --turns range "${spec}"`);
}

function filterTurnsByRange(turns, range) {
  if (!range) return turns;
  return turns.filter((t) => t.n >= range.start && t.n <= range.end);
}

// ---------------------------------------------------------------------------
// Transcript parsing (per the brief's transcript facts): one JSON object per
// line; type:'attachment' with attachment.type==='prompt_snapshot' carries the
// systemPrompt/tools in force for every following turn until superseded;
// type:'user'/'assistant' lines carry {message:{role,content[],usage?}}.
//
// A turn is one real request the worker made, i.e. one assistant *reply group*
// (one or more consecutive assistant-role lines -- Claude Code logs a thinking
// block and a tool_use block as separate lines for a single reply). Turn N
// (1-indexed) = all messages accumulated up to (not including) the first line
// of the Nth assistant reply group -- this also merges multiple consecutive
// user-role lines (e.g. several tool_results answering several tool_use calls
// from one reply) into the SAME next turn, since they go out in one request.
// A trailing run of user-role lines with no assistant reply after them (a
// transcript captured mid-turn) produces no turn
// (turn count == number of assistant reply groups, not user-line count: a real
// worker transcript with 8 user lines had only 7 replies because two
// consecutive tool_results were answered by a single following request).
//
// `reference` is the first assistant message of the group that answered this
// turn (its usage, if present, is a comparison reference -- never resent).
// ---------------------------------------------------------------------------

function _joinSystemPrompt(systemPrompt) {
  if (Array.isArray(systemPrompt)) return systemPrompt.join('\n\n');
  return String(systemPrompt || '');
}

// NOTE: a prompt_snapshot tool entry's schema key is `schema`, not
// input_schema -- kept as-is here; the Anthropic-shaped `input_schema` rename
// happens later, in buildRequestForTurn, only for the tools actually sent.
//
// Observed shape: Claude Code writes a prompt_snapshot attachment with NO
// `tools` key right before the first reply, then the first snapshot that
// actually carries `tools` only after the first tool_result comes back --
// even though the proxy log shows the FIRST request already carried that tool
// list. So a snapshot missing the `tools` key is a partial record, not "zero
// tools": it must merge onto (not clear) whatever tools were already known.
function _mergeSnapshotFromAttachment(att, prev) {
  const hasTools = Object.prototype.hasOwnProperty.call(att, 'tools');
  return {
    systemPrompt: att.systemPrompt !== undefined ? _joinSystemPrompt(att.systemPrompt) : prev.systemPrompt,
    tools: hasTools
      ? (Array.isArray(att.tools)
        ? att.tools.map((t) => ({ name: t.name, description: t.description, schema: t.schema }))
        : [])
      : prev.tools,
    // Not observed in any real transcript checked so far -- kept in case a future
    // capture format starts recording the snapshot's outgoing max_tokens.
    maxTokens: att.max_tokens != null ? att.max_tokens : prev.maxTokens,
  };
}

function parseTranscript(text) {
  let snapshot = { systemPrompt: '', tools: [], maxTokens: null };
  const history = []; // {role, content}
  const turns = [];
  let prevRole = null;

  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue; // expected: a non-JSON line -- some transcript formats interleave markers
    }
    if (obj.type === 'attachment' && obj.attachment && obj.attachment.type === 'prompt_snapshot') {
      snapshot = _mergeSnapshotFromAttachment(obj.attachment, snapshot);
      continue;
    }
    if (obj.type !== 'user' && obj.type !== 'assistant') continue;
    const message = obj.message;
    if (!message) continue;
    const content = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content;
    if (!Array.isArray(content)) continue;
    const role = message.role;

    if (role === 'assistant' && prevRole !== 'assistant' && history.length > 0) {
      // First line of a new reply group -> this is the point the worker's
      // request for this turn actually went out, so use the snapshot as of
      // right now (any prompt_snapshot lines seen since the last turn, even
      // ones interleaved between the previous tool_result and this reply,
      // are in effect for this request).
      turns.push({
        n: turns.length + 1,
        messages: history.map((m) => ({ role: m.role, content: m.content })),
        systemPrompt: snapshot.systemPrompt,
        tools: snapshot.tools,
        snapshotMaxTokens: snapshot.maxTokens,
        reference: {
          usage: message.usage || null,
          // Not observed on any real assistant message checked so far -- see
          // WORKER_MAX_TOKENS above.
          maxTokens: message.max_tokens != null ? message.max_tokens : null,
        },
      });
    }

    history.push({ role, content });
    prevRole = role;
  }

  // Backfill: the toolless-snapshot-lag above can leave a
  // leading run of turns with no known tools before the first tools-bearing
  // snapshot is logged, even though the real first request already carried
  // that tool list. Only the leading zero-tools run is backfilled -- a later,
  // genuine churn (a real new snapshot changing the tool list mid-run) is left
  // alone so checkToolChurn still sees it.
  const firstWithTools = turns.findIndex((t) => t.tools.length > 0);
  if (firstWithTools > 0) {
    const tools = turns[firstWithTools].tools;
    for (let i = 0; i < firstWithTools; i += 1) turns[i].tools = tools;
  }

  return turns;
}

// Global set of tool names actually invoked (tool_use blocks) anywhere in the
// transcript -- the "mintools" filter target. Deliberately global rather than
// per-turn: a per-turn set could legitimately shrink/grow turn to turn and
// would then itself trip the churn check this replay is meant to police.
function collectToolUseNames(turns) {
  const names = new Set();
  const last = turns[turns.length - 1];
  const messages = last ? last.messages : [];
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block && block.type === 'tool_use' && block.name) names.add(block.name);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Request building.
// ---------------------------------------------------------------------------

function buildRequestForTurn(turn, setting, { model, mintoolsNames } = {}) {
  const filterToMintools = setting.mintools && mintoolsNames;
  const tools = (turn.tools || []).filter((t) => !filterToMintools || mintoolsNames.has(t.name));
  // Prefer a max_tokens recorded on the turn (the assistant reply's own value, then
  // the prompt_snapshot's); fall back to WORKER_MAX_TOKENS -- see the constant's
  // comment for why real transcripts never carry either today.
  const recordedMaxTokens = (turn.reference && turn.reference.maxTokens != null)
    ? turn.reference.maxTokens
    : (turn.snapshotMaxTokens != null ? turn.snapshotMaxTokens : null);
  const maxTokens = recordedMaxTokens != null ? recordedMaxTokens : WORKER_MAX_TOKENS;
  const body = {
    model,
    max_tokens: maxTokens,
    system: turn.systemPrompt,
    messages: turn.messages,
    stream: true,
  };
  if (tools.length) {
    body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema || {} }));
  }
  if (setting.effort !== 'default') {
    body.output_config = { effort: setting.effort };
  }
  return { body, nTools: tools.length, toolNames: tools.map((t) => t.name) };
}

function buildRequestUrl(port, route) {
  return `http://127.0.0.1:${port}/r/${route}/v1/messages`;
}

// ---------------------------------------------------------------------------
// SSE response parsing -> summary. Anthropic Messages streaming shape:
// message_start (initial usage) / content_block_start / content_block_delta /
// content_block_stop / message_delta (terminal usage + stop_reason) / message_stop.
// ---------------------------------------------------------------------------

function parseAnthropicSseEvents(text) {
  const events = [];
  for (const rawBlock of String(text || '').split(/\n\n+/)) {
    const block = rawBlock.trim();
    if (!block) continue;
    let eventName = null;
    let dataStr = null;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataStr = (dataStr === null ? '' : dataStr) + line.slice(5).trim();
    }
    if (dataStr === null || dataStr === '[DONE]') continue;
    let data;
    try {
      data = JSON.parse(dataStr);
    } catch {
      continue; // expected: partial/garbled frame at a capture boundary
    }
    events.push({ event: eventName || (data && data.type), data });
  }
  return events;
}

function summarizeAnthropicEvents(events) {
  let promptTok = 0;
  let cachedTok = 0;
  let completionTok = 0;
  let toolCalls = 0;
  let reasoningChars = 0;
  let finish = null;
  const toolNames = [];
  for (const { data } of events) {
    const type = data && data.type;
    if (type === 'message_start' && data.message && data.message.usage) {
      promptTok = data.message.usage.input_tokens || promptTok;
      cachedTok = data.message.usage.cache_read_input_tokens || cachedTok;
    } else if (type === 'content_block_start' && data.content_block) {
      if (data.content_block.type === 'tool_use') {
        toolCalls += 1;
        toolNames.push(data.content_block.name);
      }
    } else if (type === 'content_block_delta' && data.delta) {
      if (data.delta.type === 'thinking_delta' && typeof data.delta.thinking === 'string') {
        reasoningChars += data.delta.thinking.length;
      }
    } else if (type === 'message_delta') {
      if (data.usage) {
        if (data.usage.input_tokens != null) promptTok = data.usage.input_tokens;
        if (data.usage.cache_read_input_tokens != null) cachedTok = data.usage.cache_read_input_tokens;
        if (data.usage.output_tokens != null) completionTok = data.usage.output_tokens;
      }
      if (data.delta && data.delta.stop_reason) finish = data.delta.stop_reason;
    }
  }
  return { promptTok, cachedTok, completionTok, toolCalls, toolNames, reasoningChars, finish };
}

// ---------------------------------------------------------------------------
// Row / churn / table.
// ---------------------------------------------------------------------------

function buildRow({ turn, setting, nTools, timing, summary, error }) {
  const row = {
    turn: turn.n,
    cut: turn.messages.length,
    setting: setting.label,
    n_tools: nTools,
    prompt_tok: summary ? summary.promptTok : null,
    cached_tok: summary ? summary.cachedTok : null,
    completion_tok: summary ? summary.completionTok : null,
    reasoning_chars: summary ? summary.reasoningChars : null,
    tool_calls: summary ? summary.toolCalls : null,
    tool_names: summary ? summary.toolNames : [],
    finish: summary ? summary.finish : null,
    ttft_ms: timing ? timing.ttftMs : null,
    wall_ms: timing ? timing.wallMs : null,
  };
  if (error) row.error = error;
  return row;
}

// Within one setting, consecutive turns (sorted by turn number) must send
// the same n_tools -- returns the first violating pair, or null if none.
function checkToolChurn(rows) {
  const bySetting = new Map();
  for (const row of rows) {
    if (!bySetting.has(row.setting)) bySetting.set(row.setting, []);
    bySetting.get(row.setting).push(row);
  }
  for (const [setting, list] of bySetting) {
    const sorted = list.slice().sort((a, b) => a.turn - b.turn);
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i].n_tools !== sorted[i - 1].n_tools) {
        return {
          setting,
          turnA: sorted[i - 1].turn,
          turnB: sorted[i].turn,
          nToolsA: sorted[i - 1].n_tools,
          nToolsB: sorted[i].n_tools,
        };
      }
    }
  }
  return null;
}

function renderMarkdownTable(headers, rows) {
  const header = `| ${headers.join(' | ')} |`;
  const sep = `|${headers.map(() => '---').join('|')}|`;
  const body = rows.map((r) => `| ${r.join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}

function summarizeBySetting(rows) {
  const bySetting = new Map();
  for (const row of rows) {
    if (!bySetting.has(row.setting)) {
      bySetting.set(row.setting, {
        setting: row.setting, turns: 0, wallS: 0, promptTok: 0, cachedTok: 0, completionTok: 0, ttftSum: 0, ttftCount: 0,
      });
    }
    const agg = bySetting.get(row.setting);
    agg.turns += 1;
    if (Number.isFinite(row.wall_ms)) agg.wallS += row.wall_ms / 1000;
    if (Number.isFinite(row.prompt_tok)) agg.promptTok += row.prompt_tok;
    if (Number.isFinite(row.cached_tok)) agg.cachedTok += row.cached_tok;
    if (Number.isFinite(row.completion_tok)) agg.completionTok += row.completion_tok;
    if (Number.isFinite(row.ttft_ms)) { agg.ttftSum += row.ttft_ms; agg.ttftCount += 1; }
  }
  return Array.from(bySetting.values()).map((agg) => ({
    ...agg,
    meanTtftMs: agg.ttftCount ? Math.round(agg.ttftSum / agg.ttftCount) : null,
  }));
}

function renderReplayMarkdown(rows) {
  const sums = summarizeBySetting(rows);
  return renderMarkdownTable(
    ['Setting', 'Turns', 'Σwall_s', 'Σprompt_tok', 'Σcached_tok', 'Σcompletion_tok', 'Mean ttft_ms'],
    sums.map((s) => [
      s.setting, s.turns, s.wallS.toFixed(1), s.promptTok, s.cachedTok, s.completionTok,
      s.meanTtftMs == null ? 'n/a' : s.meanTtftMs,
    ]),
  );
}

// ---------------------------------------------------------------------------
// Argv parsing (pure -- bin/worker-replay.js's argv->exit-code shell wraps this).
// ---------------------------------------------------------------------------

function assertEffortVia(effortVia) {
  if (effortVia === 'body') {
    throw new Error('worker-replay: --effort-via body is not implemented -- only "proxy" (output_config.effort through the Anthropic face) is supported; pass --effort-via proxy or omit the flag');
  }
  if (effortVia && effortVia !== 'proxy') {
    throw new Error(`worker-replay: unknown --effort-via "${effortVia}" -- expected "proxy"`);
  }
}

function assertNotPrimaryPort(port) {
  if (PRIMARY_PORTS.has(Number(port))) {
    throw new Error(`worker-replay: refusing port ${port} -- primary/reserved ports (3456/3457/3459) are never a replay target`);
  }
}

function parseArgv(argv) {
  const opts = {
    transcript: null,
    port: null,
    route: null,
    model: null,
    settingsSpec: 'default',
    outDir: null,
    turnsSpec: null,
    samples: 1,
    effortVia: 'proxy',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--transcript': opts.transcript = argv[++i]; break;
      case '--port': opts.port = Number(argv[++i]); break;
      case '--route': opts.route = argv[++i]; break;
      case '--model': opts.model = argv[++i]; break;
      case '--settings': opts.settingsSpec = argv[++i]; break;
      case '--out': opts.outDir = argv[++i]; break;
      case '--turns': opts.turnsSpec = argv[++i]; break;
      case '--samples': opts.samples = Number(argv[++i]); break;
      case '--effort-via': opts.effortVia = argv[++i]; break;
      default: throw new Error(`worker-replay: unknown argument "${a}"`);
    }
  }
  if (!opts.transcript) throw new Error('worker-replay: --transcript <path.jsonl> is required');
  if (!opts.port || !Number.isInteger(opts.port) || opts.port <= 0) {
    throw new Error('worker-replay: --port <dev CTM proxy port> is required');
  }
  assertNotPrimaryPort(opts.port);
  if (!opts.route) throw new Error('worker-replay: --route <alias> is required');
  if (!opts.model) throw new Error('worker-replay: --model <served name> is required');
  if (!Number.isInteger(opts.samples) || opts.samples < 1) {
    throw new Error('worker-replay: --samples must be a positive integer');
  }
  assertEffortVia(opts.effortVia);
  opts.settings = parseSettingsArg(opts.settingsSpec);
  opts.turnsRange = opts.turnsSpec ? parseTurnsRange(opts.turnsSpec) : null;
  return opts;
}

module.exports = {
  EFFORT_SETTINGS,
  WORKER_MAX_TOKENS,
  parseSettingSpec,
  parseSettingsArg,
  parseTurnsRange,
  filterTurnsByRange,
  parseTranscript,
  collectToolUseNames,
  buildRequestForTurn,
  buildRequestUrl,
  parseAnthropicSseEvents,
  summarizeAnthropicEvents,
  buildRow,
  checkToolChurn,
  renderMarkdownTable,
  summarizeBySetting,
  renderReplayMarkdown,
  assertEffortVia,
  assertNotPrimaryPort,
  parseArgv,
};

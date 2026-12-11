#!/usr/bin/env node
'use strict';

/*
 * packages/ctm/bin/lead-work-census.js
 *
 * It answers "where does CTM LEAD money go?" by work class, and it produces the two
 * constants the notice and the contract read (`packages/shared/lead-work-constants.json`).
 *
 * CLASSIFICATION is the ONE shared classifier (`packages/shared/lead-work-class.js`) — this file
 * holds no class set and no class regex of its own. Every tool call becomes a
 * `{ tool_name, tool_input }` descriptor and a response's class is `classifyResponse(descriptors)`,
 * which keeps the agent-orchestration tools in `talk`.
 *
 * READ-ONLY. usage.db / core.db / telemetry.db are opened in place with `{ readOnly: true }`;
 * provider transcripts are opened by absolute path straight from `usage_files.source_path`. The only
 * files this tool may write are its `--json <file>` and, with `--write-constants`,
 * `packages/shared/lead-work-constants.json`.
 *
 * PRIVACY. Output is aggregates only — counts, dollars, class/family labels, box names. It never
 * prints a uuid, an absolute path, a prompt or a command string; the `--self-check` (part of every
 * run) greps the rendered stdout AND the JSON document for those shapes and reports the counts.
 *
 * Reused by require() from bin/lead-wait-census.js: readWorkerIndex, readLeadCalls,
 * sourcePathsByFileId, openReadOnlyDb, blankCall-free helpers, execToolNames, execCommandStrings,
 * parseJson, outputText, percentile. (`parseJson`/`outputText` were added to that module's
 * exports — an export-only change there.)
 *
 * usage:
 *   node packages/ctm/bin/lead-work-census.js --since <ISO> --until <ISO> --json <file>
 *        [--data-dir <dir>] [--box <name>] [--write-constants]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { WORK_CLASSES, classifyResponse } = require('@memda/shared/lead-work-class.js');
const census = require('./lead-wait-census.js');

const MAX_LINE = 5e6;
// The one file `--write-constants` writes (`packages/shared/lead-work-constants.json`).
const CONSTANTS_PATH = path.join(__dirname, '..', '..', 'shared', 'lead-work-constants.json');
// The harnesses `--write-constants` reports an N for. A harness with fewer than MIN_H_SAMPLES H
// samples keeps the other's N and says so.
const HARNESSES = Object.freeze(['claude', 'codex']);
const MIN_H_SAMPLES = 20;
// The deny table's window: the deny rules shipped, so the count starts then.
const DEFAULT_DENY_SINCE = '2026-11-02T00:00:00Z';

// The wait-form labels the report splits on. Report labels, not classes: the class of a wait call is
// `wait`; these name WHICH wait it was.
const WAIT_FORM = new Map([
  ['memda_worker_wait', 'claude: memda_worker_wait'],
  ['memda_worker_status', 'claude: memda_worker_status'],
  ['Monitor', 'claude: Monitor'],
  ['ScheduleWakeup', 'claude: ScheduleWakeup'],
  ['ListAgents', 'claude: list_agents / task-notification'],
  ['list_agents', 'codex: list_agents / wait_agent'],
  ['wait_agent', 'codex: list_agents / wait_agent'],
  ['TaskOutput', 'claude: TaskOutput'],
  ['AgentOutputTool', 'claude: TaskOutput'],
  ['write_stdin', 'codex: write_stdin self-poll'],
  ['BashOutput', 'claude: BashOutput'],
  ['KillShell', 'claude: KillShell'],
  ['sleep', 'sleep'],
  ['clock__curr_time', 'clock'],
]);

// The four T6 tools whose results enter the lead's context.
const F2_TOOLS = new Set(['memda_worker_wait', 'memda_worker_status', 'memda_delegate_implementation', 'memda_resume_worker']);

// T8's reason strings (lib/lead-work-policy.js), used only to cross-check the diagnostics source
// against the transcripts' own tool_result text.
const DENY_TEXT_RES = [
  ['lead_long_command', /Delegate this: write a brief and call memda_delegate_implementation/],
  ['lead_self_edit_budget', /Self-edit budget \(4 per prompt without a delegation\) reached/],
];

// The shapes forbidden in the output: a uuid, an absolute POSIX/Windows path.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ABS_PATH_RE = /(^|[\s("'])(\/Users\/|\/home\/|\/private\/|\/var\/folders\/|[A-Za-z]:\\\\)/;

class UsageError extends Error {}

function usage() {
  return [
    'usage: node packages/ctm/bin/lead-work-census.js --since <ISO> --until <ISO> --json <file>',
    '        [--data-dir <dir>] [--box <name>] [--write-constants]',
    '  --since <ISO>       window start, inclusive',
    '  --until <ISO>       window end, exclusive',
    '  --json <file>       write the same numbers as JSON (one of the two files this tool may write)',
    '  --data-dir <dir>    directory holding usage.db, core.db and telemetry.db (default: ~/.memda/data)',
    '  --box <name>        box label for the report and the constants (default: this host)',
    '  --write-constants   also write packages/shared/lead-work-constants.json (the other file)',
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = { since: null, until: null, json: null, dataDir: null, box: null, writeConstants: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--write-constants') { parsed.writeConstants = true; continue; }
    if (['--since', '--until', '--json', '--data-dir', '--box'].includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--since') parsed.since = value;
      else if (arg === '--until') parsed.until = value;
      else if (arg === '--json') parsed.json = value;
      else if (arg === '--data-dir') parsed.dataDir = value;
      else parsed.box = value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  // `--help` is answered before the required-argument checks: asking for the usage is never a
  // malformed invocation, so it must exit 0 even with nothing else on the command line.
  if (parsed.help) return parsed;
  for (const key of ['since', 'until']) {
    if (parsed[key] === null) throw new UsageError(`--${key} is required`);
    if (!Number.isFinite(Date.parse(parsed[key]))) throw new UsageError(`--${key} must be an ISO timestamp, got ${parsed[key]}`);
  }
  parsed.w0 = Date.parse(parsed.since);
  parsed.w1 = Date.parse(parsed.until);
  parsed.denyW0 = Date.parse(DEFAULT_DENY_SINCE);
  if (!(parsed.w0 < parsed.w1)) throw new UsageError('--since must be earlier than --until');
  return parsed;
}

/** The one data directory this tool reads: `--data-dir`, else `~/.memda/data`. */
function resolveDataDir(dataDir) {
  return dataDir ? path.resolve(dataDir) : path.join(os.homedir(), '.memda', 'data');
}

/** `~`-relative source paths resolve against `home` (default `os.homedir()`); absolute paths as-is. */
function resolveSourcePath(sourcePath, home) {
  const text = String(sourcePath || '');
  if (text === '~' || text.startsWith('~/')) return path.join(home || os.homedir(), text.replace(/^~\/?/, ''));
  return text;
}

/* ------------------------------------------------------------------ *
 * Classification — descriptors + the shared classifier
 * ------------------------------------------------------------------ */

/** One response's tool calls, as `{ tool_name, tool_input }` descriptors. */
function blankResponse() { return { tools: [] }; }

function descriptor(name, input) {
  return { tool_name: name === undefined || name === null ? '' : String(name), tool_input: input === undefined ? null : input };
}

function addToolCall(response, name, input) {
  response.tools.push(descriptor(name, input));
}

/**
 * The tool calls of a Codex code-mode `exec` script, in script order, as descriptors: the
 * `tools.<name>(…)` sites the script makes, with each `exec_command`/`shell` site carrying its own
 * `cmd:`/`command:` literal (the shared classifier's shell rule then decides the class).
 */
function addExecCalls(response, code) {
  const script = String(code || '');
  const names = census.execToolNames(script);
  if (!names.length) {
    if (script.includes('*** Begin Patch')) response.tools.push(descriptor('apply_patch', null));
    return;
  }
  const commands = census.execCommandStrings(script);
  let commandIndex = 0;
  for (const name of names) {
    if (name === 'exec_command' || name === 'shell') {
      response.tools.push(descriptor('Bash', { command: commands[commandIndex] }));
      commandIndex += 1;
      continue;
    }
    response.tools.push(descriptor(name, null));
  }
}

/** The tool calls one Codex rollout record carries (the module's `collectCodexTools` shape). */
function collectCodexTools(record, payload, response) {
  if (record.type !== 'response_item') return;
  if (payload.type === 'custom_tool_call') {
    if (payload.name === 'exec') addExecCalls(response, payload.input);
    else addToolCall(response, payload.name, payload.input);
  } else if (payload.type === 'function_call') {
    addToolCall(response, payload.name, census.parseJson(payload.arguments || '{}') || {});
  } else if (payload.type === 'local_shell_call') {
    const command = ((payload.action && payload.action.command) || []).join(' ');
    addToolCall(response, 'local_shell', { command });
  }
}

/* ------------------------------------------------------------------ *
 * Lead-call transcript scan
 * ------------------------------------------------------------------ */

/**
 * Byte-exact line reader. `readline` decodes each chunk as UTF-8 and re-encodes the line, so a
 * rollout containing an invalid byte sequence (or an astral character split across chunks) shifts
 * every later line start and the ledger's `line_offset` stops matching. A reader that decodes
 * and re-encodes each chunk loses that alignment; this reader keeps the raw bytes.
 * Yields `{ offset, buf }` with
 * `offset` the ABSOLUTE byte offset of the line start (the value usage_calls.line_offset holds).
 */
async function* byteLines(filePath, hwm = 1 << 22) {
  const stream = fs.createReadStream(filePath, { highWaterMark: hwm });
  let carry = null;
  let base = 0;
  try {
    for await (const chunk of stream) {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      let idx = buf.indexOf(0x0a, start);
      while (idx !== -1) {
        yield { offset: base + start, buf: buf.subarray(start, idx) };
        start = idx + 1;
        idx = buf.indexOf(0x0a, start);
      }
      base += start;
      carry = start === buf.length ? null : buf.subarray(start);
    }
    if (carry && carry.length) yield { offset: base, buf: carry };
  } finally {
    stream.destroy();
  }
}

/**
 * One pass over a lead session's provider transcript. For every ledger offset that is a lead call in
 * the window it records the class, the wait forms, and the bytes of the four worker-tool
 * results whose tool_use it saw. Also counts the deny reason strings in tool_result text
 * cross-checked against the denials table.
 */
async function scanTranscript(transcriptPath, offsets, msgCalls, sink, home) {
  let open = blankResponse();
  let openForms = [];
  let openTools = [];
  const claudeAcc = new Map(); // message id (or `off:<byte>`) -> { response, forms, targets }
  const f2Pending = new Map(); // tool_use_id -> tool base name, only for calls whose ledger row is in the window
  const codexOut = new Map(); // call_id -> output text seen BEFORE its batch's usage record (ordering guard)
  const recordF2 = (name, text) => {
    sink.f2.push({ tool: name, bytes: Buffer.byteLength(text, 'utf8'), text: text.slice(0, 65536) });
  };
  for await (const { offset: lineStart, buf } of byteLines(resolveSourcePath(transcriptPath, home))) {
    const wanted = offsets.get(lineStart);
    if (buf.length > MAX_LINE) { if (wanted && !wanted.class) wanted.class = 'unclassified'; continue; }
    let record = null;
    try { record = JSON.parse(buf.toString('utf8')); } catch { record = null; } /* expected: a rollout line the reader must skip */
    if (!record) { if (wanted && !wanted.class) wanted.class = 'unclassified'; continue; }
    const payload = record.payload || {};
    if (record.type === 'assistant') {
      // Claude: ONE API response is written as one JSONL line PER content block, all sharing
      // `message.id`; the tools of a call are the union of its message's tool_use blocks. The
      // ledger's byte offset matches only until the transcript is rewritten (compaction), so the
      // design's "request_id recovery" is applied through `message.id` — the id the ledger's
      // call_key carries (`claude:<session>::msg_<message.id>`), which survives the rewrite.
      const mid = record.message && record.message.id ? String(record.message.id) : '';
      const byMsg = mid ? msgCalls.get(mid) : null;
      if (wanted || byMsg) {
        const key = mid || `off:${lineStart}`;
        let entry = claudeAcc.get(key);
        if (!entry) { entry = { response: blankResponse(), forms: [], targets: new Set() }; claudeAcc.set(key, entry); }
        if (wanted) { entry.targets.add(wanted); wanted.matchedBy = wanted.matchedBy || 'offset'; }
        if (byMsg) { entry.targets.add(byMsg); if (!byMsg.matchedBy) byMsg.matchedBy = 'message_id'; }
        for (const block of (record.message && record.message.content) || []) {
          if (!block || block.type !== 'tool_use') continue;
          addToolCall(entry.response, block.name, block.input);
          const base = String(block.name || '').replace(/^mcp__[a-z_-]+__/i, '');
          if (WAIT_FORM.has(base)) entry.forms.push(WAIT_FORM.get(base));
          if (F2_TOOLS.has(base) && block.id) f2Pending.set(String(block.id), base);
        }
      }
      continue;
    }
    if (record.type === 'user') {
      // Claude tool_result blocks: the four worker tools' result bytes (T6) + the deny text (T8).
      const content = record.message && record.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || block.type !== 'tool_result') continue;
          const text = typeof block.content === 'string' ? block.content
            : Array.isArray(block.content) ? block.content.map((x) => (x && x.text) || '').join('\n')
              : JSON.stringify(block.content || '');
          const id = block.tool_use_id ? String(block.tool_use_id) : '';
          const name = f2Pending.get(id);
          if (name) { f2Pending.delete(id); recordF2(name, text); }
          for (const [reason, re] of DENY_TEXT_RES) if (re.test(text)) sink.denyText[reason] = (sink.denyText[reason] || 0) + 1;
        }
      }
      continue;
    }
    if (wanted) {
      // Codex: the reply's tool calls are the response items that preceded this usage record.
      wanted.class = classifyResponse(open.tools);
      wanted.forms = openForms;
      if (openForms.length) sink.waitCalls.push({ class: wanted.class, forms: openForms, provider: wanted.provider });
      for (const tool of openTools) if (tool.id) f2Pending.set(tool.id, tool.name);
      open = blankResponse();
      openForms = [];
      openTools = [];
      continue;
    }
    collectCodexTools(record, payload, open);
    if (record.type === 'response_item' && (payload.type === 'function_call' || payload.type === 'custom_tool_call')) {
      const base = String(payload.name || '').replace(/^mcp__[a-z_-]+__/i, '');
      if (WAIT_FORM.has(base)) openForms.push(WAIT_FORM.get(base));
      if (F2_TOOLS.has(base)) openTools.push({ id: payload.call_id ? String(payload.call_id) : '', name: base });
    }
    if (record.type === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')) {
      const out = census.outputText(payload.output);
      const id = payload.call_id ? String(payload.call_id) : '';
      const name = f2Pending.get(id);
      if (name) { f2Pending.delete(id); recordF2(name, out); } else if (id) codexOut.set(id, out);
      for (const [reason, re] of DENY_TEXT_RES) if (re.test(out)) sink.denyText[reason] = (sink.denyText[reason] || 0) + 1;
    }
  }
  // A Codex output that arrived before its batch's usage record is resolved here.
  for (const [id, name] of f2Pending) if (codexOut.has(id)) recordF2(name, codexOut.get(id));
  // Claude: the class needs the message's FULL tool set, so it is assigned once the file is read.
  for (const entry of claudeAcc.values()) {
    const cls = classifyResponse(entry.response.tools);
    for (const target of entry.targets) {
      target.class = cls;
      target.forms = entry.forms;
      if (entry.forms.length) sink.waitCalls.push({ class: cls, forms: entry.forms, provider: target.provider });
    }
  }
}

/** The `call_key` of every ledger row of the window, by `<source_file_id>:<line_offset>`. */
function callKeysByLocation(usageDb, args) {
  const keyByLocation = new Map();
  for (const row of usageDb.prepare('SELECT call_key, source_file_id, line_offset FROM usage_calls WHERE ts >= ? AND ts < ?').iterate(args.w0, args.w1)) {
    keyByLocation.set(`${row.source_file_id}:${row.line_offset}`, String(row.call_key));
  }
  return keyByLocation;
}

/**
 * Reads the class of every lead call of the window out of its own provider transcript. A call whose
 * transcript is missing (or whose line cannot be parsed) is 'unclassified' — never guessed.
 */
async function classifyLeadCalls(calls, sourcePaths, sink, home) {
  const byPath = new Map();
  for (const call of calls) {
    const sourcePath = sourcePaths.get(call.sourceFileId);
    if (!sourcePath) { call.class = 'unclassified'; continue; }
    if (!byPath.has(sourcePath)) byPath.set(sourcePath, new Map());
    byPath.get(sourcePath).set(call.lineOffset, call);
  }
  for (const [sourcePath, offsets] of byPath) {
    if (!fs.existsSync(resolveSourcePath(sourcePath, home))) {
      for (const call of offsets.values()) call.class = 'unclassified';
      continue;
    }
    // Message-id recovery map for this file: `claude:<session>::msg_<id>` -> the call.
    const msgCalls = new Map();
    for (const call of offsets.values()) {
      const key = call.callKey || '';
      const at = key.lastIndexOf('::');
      if (at < 0) continue;
      const mid = key.slice(at + 2);
      if (mid && !msgCalls.has(mid)) msgCalls.set(mid, call);
    }
    // eslint-disable-next-line no-await-in-loop
    await scanTranscript(sourcePath, offsets, msgCalls, sink, home);
  }
  for (const call of calls) if (!call.class) call.class = 'unclassified';
  sink.match = { offset: 0, message_id: 0, none: 0 };
  for (const call of calls) {
    if (call.class === 'unclassified') sink.match.none += 1;
    else if (call.matchedBy === 'message_id') sink.match.message_id += 1;
    else sink.match.offset += 1;
  }
  return calls;
}

/**
 * True when `table` carries every one of `names`. A ledger predating the transcript-location columns
 * (or a partial one) cannot be joined to a rollout at all, which the caller must read as "no
 * transcript answered" rather than as an error.
 */
function tableHasColumns(db, table, names) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) return false;
  try {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
    return names.every((name) => columns.has(name));
  } catch {
    return false; /* expected: a usage.db without that table */
  }
}

/**
 * The lead calls of the window with their class, keyed by `usage_calls.call_key` (the ledger's row
 * id). A call whose transcript is missing — or whose line the reader could not parse — is ABSENT
 * from the map rather than present as 'unclassified': a caller must be able to tell "the class is
 * not worker work" from "no transcript answered", and the scorecard prints n/a for the second.
 * `dataDir` holds usage.db/core.db; `home` only resolves a `~`-relative `usage_files.source_path`.
 *
 * An EMPTY map is returned when the ledger cannot answer at all (no `source_file_id`/`line_offset`
 * on `usage_calls`, no `usage_files`, no `worker_sessions`) — a partial database is a caller-visible
 * "unmeasured", never a thrown error.
 */
async function readLeadCallClasses({ dataDir, since, until, home } = {}) {
  if (!dataDir) throw new UsageError('readLeadCallClasses needs a dataDir');
  const args = parseArgs(['--since', since, '--until', until]);
  const usageDb = census.openReadOnlyDb(path.join(path.resolve(dataDir), 'usage.db'));
  const coreDb = census.openReadOnlyDb(path.join(path.resolve(dataDir), 'core.db'));
  try {
    if (!tableHasColumns(usageDb, 'usage_calls', ['call_key', 'provider', 'session_id', 'agent_id', 'ts', 'cost_micros', 'source_file_id', 'line_offset'])
      || !tableHasColumns(usageDb, 'usage_files', ['file_id', 'source_path'])
      || !tableHasColumns(coreDb, 'worker_sessions', ['ctm_session_id', 'runtime_json'])) {
      return new Map();
    }
    const index = census.readWorkerIndex(coreDb);
    const sourcePaths = census.sourcePathsByFileId(usageDb);
    const calls = census.readLeadCalls(usageDb, args, index);
    const keyByLocation = callKeysByLocation(usageDb, args);
    for (const call of calls) call.callKey = keyByLocation.get(`${call.sourceFileId}:${call.lineOffset}`) || '';
    await classifyLeadCalls(calls, sourcePaths, { waitCalls: [], f2: [], denyText: {} }, home);
    const classes = new Map();
    for (const call of calls) {
      if (!call.callKey || !call.class || call.class === 'unclassified') continue;
      classes.set(call.callKey, call.class);
    }
    return classes;
  } finally {
    usageDb.close();
    coreDb.close();
  }
}

/* ------------------------------------------------------------------ *
 * T8 — lead-work denials
 * ------------------------------------------------------------------ */

/**
 * The denials, read from telemetry.db `session_diagnostics` (event = 'approval-hook', the row
 * lib/api/permissions.js writes on every PreToolUse, carrying reasonCode + route). Returns counts
 * per rule and the per-event "was a delegate call made within 5 lead calls after it" flag. A
 * failure is reported as the fixed token 'unreadable' — never a driver message, which would carry
 * the database's absolute path into the output.
 */
function readDenies(telemetryDb, args) {
  const out = { source: 'telemetry.db session_diagnostics (event=approval-hook, details_json.reasonCode)', byRule: {}, events: [], unreadable: null };
  if (!telemetryDb) { out.unreadable = 'telemetry.db not found'; return out; }
  let db;
  try { db = new DatabaseSync(telemetryDb, { readOnly: true }); } catch { out.unreadable = 'unreadable'; return out; } /* expected: no/again-unreadable telemetry.db */
  try {
    const since = new Date(args.denyW0).toISOString().slice(0, 19).replace('T', ' ');
    const sql = "SELECT session_id, details_json, created_at FROM session_diagnostics WHERE event = 'approval-hook' AND created_at >= ? AND (details_json LIKE '%lead_long_command%' OR details_json LIKE '%lead_self_edit_budget%')";
    for (const row of db.prepare(sql).iterate(since)) {
      const details = census.parseJson(row.details_json || '{}') || {};
      const rule = details.reasonCode;
      if (rule !== 'lead_long_command' && rule !== 'lead_self_edit_budget') continue;
      out.byRule[rule] = (out.byRule[rule] || 0) + 1;
      out.events.push({
        rule,
        sessionId: String(row.session_id),
        ts: Date.parse(`${row.created_at}Z`) || 0,
        route: details.route || '',
        tool: details.tool || '',
      });
    }
  } catch {
    out.unreadable = 'unreadable'; /* expected: a telemetry.db predating session_diagnostics */
  } finally {
    db.close();
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

function readWorkerIntervals(coreDb) {
  const byLead = new Map();
  for (const row of coreDb.prepare('SELECT parent_ctm_session_id, ctm_session_id, created_at, terminal_at FROM worker_sessions').iterate()) {
    const parent = String(row.parent_ctm_session_id || '');
    if (!parent) continue;
    const start = Date.parse(row.created_at || '') || 0;
    if (!start) continue;
    if (!byLead.has(parent)) byLead.set(parent, []);
    byLead.get(parent).push({ worker: String(row.ctm_session_id), start, end: Date.parse(row.terminal_at || '') || 0 });
  }
  return byLead;
}

function costUsd(micros) { return micros / 1e6; }
function mapToSorted(map) { return [...map.entries()].sort((a, b) => b[1] - a[1]); }
function percentileSorted(sorted, p) { return census.percentile(sorted, p); }

/**
 * The constants: `breakEvenCalls` = the harness's H_narrow p50 + 1, `workerCallUsd` = the
 * routed worker $/call, `measuredWindow` = the window this run measured. A harness with fewer than
 * MIN_H_SAMPLES H samples keeps the other harness's N and is named in `fallback`.
 */
function buildConstants(report, args) {
  const byHarness = (report.tables.T7 && report.tables.T7.by_harness) || {};
  const samplesOf = (harness) => (byHarness[harness] && Number(byHarness[harness].n)) || 0;
  const donors = HARNESSES.filter((harness) => samplesOf(harness) >= MIN_H_SAMPLES && Number.isFinite(byHarness[harness].h_narrow_p50));
  const breakEvenCalls = {};
  const fallback = {};
  for (const harness of HARNESSES) {
    if (donors.includes(harness)) { breakEvenCalls[harness] = byHarness[harness].h_narrow_p50 + 1; continue; }
    if (donors.length) {
      breakEvenCalls[harness] = byHarness[donors[0]].h_narrow_p50 + 1;
      fallback[harness] = `n=${samplesOf(harness)} H samples < ${MIN_H_SAMPLES}; kept ${donors[0]}'s N`;
      continue;
    }
    breakEvenCalls[harness] = null;
    fallback[harness] = `n=${samplesOf(harness)} H samples < ${MIN_H_SAMPLES} and neither harness reached ${MIN_H_SAMPLES}`;
  }
  const impl = report.tables.T1 && report.tables.T1.buckets && report.tables.T1.buckets.impl;
  const workerCallUsd = impl && Number.isFinite(impl.usd_per_call) ? Number(impl.usd_per_call.toFixed(4)) : null;
  const constants = {
    breakEvenCalls,
    workerCallUsd,
    measuredWindow: { since: args.since, until: args.until, boxes: [args.box || 'hub'] },
  };
  if (Object.keys(fallback).length) constants.fallback = fallback;
  return constants;
}

function selfCheck(rendered, reportJson) {
  const count = (text, re) => (String(text).match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)) || []).length;
  return {
    uuid_matches: count(rendered, UUID_RE) + count(reportJson, UUID_RE),
    absolute_path_matches: count(rendered, ABS_PATH_RE) + count(reportJson, ABS_PATH_RE),
  };
}

/**
 * The one ctx every table helper shares. Each helper owns ONE table: it fills `ctx.report.tables`,
 * appends its own rendered lines to `ctx.out`, and leaves whatever the later tables also need on the
 * ctx (`leadCalls`, `sink`, `workerMicrosBySession`, `delegations`, `callsBySession`).
 */
function newContext({ usageDb, coreDb, args, dataDir, report, out }) {
  return {
    usageDb,
    coreDb,
    args,
    dataDir,
    report,
    out,
    home: os.homedir(),
    leadCalls: [],
    sink: { waitCalls: [], f2: [], denyText: {} },
    workerMicrosBySession: new Map(),
    delegations: [],
    callsBySession: new Map(),
    leadUsd: 0,
    byClass: new Map(),
  };
}

/**
 * The lead/worker lane index of one core.db: the waits census's index, plus the two lookups T1 needs
 * (a Codex worker thread has no ctm row, so its `runtime_json.providerThreadId` names the same lane).
 */
function readLaneIndex(coreDb) {
  const index = census.readWorkerIndex(coreDb);
  const { workerLaneById } = index;
  const laneByThread = new Map();
  for (const row of coreDb.prepare('SELECT ctm_session_id, route_alias, runtime_json, launch_json FROM worker_sessions').iterate()) {
    const runtime = census.parseJson(row.runtime_json || '{}') || {};
    const launch = census.parseJson(row.launch_json || '{}') || {};
    if (!runtime.providerThreadId) continue;
    if (!laneByThread.has(String(runtime.providerThreadId))) {
      laneByThread.set(String(runtime.providerThreadId), { routed: Boolean(row.route_alias), review: launch.workerProfile === 'review' });
    }
  }
  return {
    index,
    workerSessionOf: (sid) => workerLaneById.has(sid) || laneByThread.has(sid),
    laneOf: (sid) => workerLaneById.get(sid) || laneByThread.get(sid) || null,
  };
}

/**
 * The spend split over EVERY window row: each row lands in exactly one bucket, so the buckets
 * sum to the window and this compares that sum with the independent `SUM(cost_micros)` read in the
 * same pass. Also keeps the worker sessions' micros for the delegation share.
 */
function tableSpendSplit(ctx) {
  const { usageDb, args, report, out, index, workerSessionOf, laneOf } = ctx;
  const T1 = {
    lead: { calls: 0, sessions: new Set(), usd: 0 },
    impl: { calls: 0, sessions: new Set(), usd: 0 },
    review: { calls: 0, sessions: new Set(), usd: 0 },
    native_worker: { calls: 0, sessions: new Set(), usd: 0 },
    subagent: { calls: 0, sessions: new Set(), usd: 0 },
    unknown: { calls: 0, sessions: new Set(), usd: 0 },
  };
  let independentMicros = 0;
  let independentRows = 0;
  for (const row of usageDb.prepare('SELECT session_id, agent_id, cost_micros FROM usage_calls WHERE ts >= ? AND ts < ?').iterate(args.w0, args.w1)) {
    const sid = String(row.session_id);
    const agentId = String(row.agent_id || '');
    const micros = Number(row.cost_micros) || 0;
    independentMicros += micros;
    independentRows += 1;
    let bucket;
    if (agentId !== '') bucket = 'subagent';
    else if (workerSessionOf(sid)) bucket = laneOf(sid) && laneOf(sid).review ? 'review' : 'impl';
    else if (index.leadSessions && index.leadSessions.has(sid)) bucket = 'lead';
    else bucket = 'unknown';
    T1[bucket].calls += 1;
    T1[bucket].sessions.add(sid);
    T1[bucket].usd += micros;
    if (bucket === 'impl' || bucket === 'review') ctx.workerMicrosBySession.set(sid, (ctx.workerMicrosBySession.get(sid) || 0) + micros);
  }
  const bucketSum = Object.values(T1).reduce((a, b) => a + b.usd, 0);
  report.tables.T1 = {
    buckets: Object.fromEntries(Object.entries(T1).map(([k, v]) => [k, {
      calls: v.calls, sessions: v.sessions.size, usd: Number(costUsd(v.usd).toFixed(2)),
      usd_per_call: v.calls ? Number((v.usd / v.calls / 1e6).toFixed(4)) : null,
    }])),
    bucket_sum_usd: Number(costUsd(bucketSum).toFixed(2)),
    independent_sum_usd: Number(costUsd(independentMicros).toFixed(2)),
    independent_rows: independentRows,
    delta_usd: Number(costUsd(bucketSum - independentMicros).toFixed(2)),
  };
  out.push(`## T1 — spend split  (${report.box}, ${args.since} .. ${args.until})`);
  out.push('');
  out.push('| bucket | calls | sessions | $ | $/call |');
  out.push('| --- | ---: | ---: | ---: | ---: |');
  for (const [k, v] of Object.entries(T1)) {
    out.push(`| ${k} | ${v.calls} | ${v.sessions.size} | $${costUsd(v.usd).toFixed(2)} | ${v.calls ? `$${(v.usd / v.calls / 1e6).toFixed(4)}` : '—'} |`);
  }
  out.push(`| **bucket sum** | | | **$${costUsd(bucketSum).toFixed(2)}** | |`);
  out.push(`| independent SUM(cost_micros) | ${independentRows} | | $${costUsd(independentMicros).toFixed(2)} | |`);
  out.push('');
  out.push(`delta (bucket sum − independent) = $${costUsd(bucketSum - independentMicros).toFixed(2)}`);
}

/**
 * The lead calls of the window with their class, read from their own transcripts (T2, T5, T6 and T7
 * all need them). `readLeadCalls` does not carry `call_key`, and the message-id recovery does.
 */
async function readLeadCallClassesForRun(ctx) {
  const { usageDb, coreDb, args, home, sink } = ctx;
  const leadCalls = census.readLeadCalls(usageDb, args, ctx.index);
  const sourcePaths = census.sourcePathsByFileId(usageDb);
  const keyByLocation = callKeysByLocation(usageDb, args);
  for (const call of leadCalls) call.callKey = keyByLocation.get(`${call.sourceFileId}:${call.lineOffset}`) || '';
  await classifyLeadCalls(leadCalls, sourcePaths, sink, home);
  ctx.leadCalls = leadCalls;
  return leadCalls;
}

/** The lead $ each work class carries, overall and per harness, plus the bucket-sum match counts. */
function tableLeadClasses(ctx) {
  const { report, out, leadCalls, sink } = ctx;
  const byClass = new Map();
  const byClassHarness = new Map();
  for (const call of leadCalls) {
    const cls = call.class || 'unclassified';
    if (!byClass.has(cls)) byClass.set(cls, { calls: 0, usd: 0 });
    byClass.get(cls).calls += 1;
    byClass.get(cls).usd += call.costMicros;
    const harnessKey = `${call.provider}|${cls}`;
    if (!byClassHarness.has(harnessKey)) byClassHarness.set(harnessKey, { calls: 0, usd: 0 });
    byClassHarness.get(harnessKey).calls += 1;
    byClassHarness.get(harnessKey).usd += call.costMicros;
  }
  const leadUsd = [...byClass.values()].reduce((a, b) => a + b.usd, 0);
  const ordered = WORK_CLASSES.map((k) => [k, byClass.get(k) || { calls: 0, usd: 0 }]);
  if (byClass.get('unclassified')) ordered.push(['unclassified', byClass.get('unclassified')]);
  report.tables.T2 = {
    total: { calls: leadCalls.length, usd: Number(costUsd(leadUsd).toFixed(2)) },
    by_class: Object.fromEntries(ordered.map(([k, v]) => [k, { calls: v.calls, usd: Number(costUsd(v.usd).toFixed(2)), share_pct: leadUsd ? Number(((100 * v.usd) / leadUsd).toFixed(1)) : 0 }])),
    by_harness: Object.fromEntries([...byClassHarness.entries()].map(([k, v]) => [k, { calls: v.calls, usd: Number(costUsd(v.usd).toFixed(2)) }])),
    worker_class_share_pct: leadUsd ? Number(((100 * ['edit', 'test', 'read', 'shell-other'].reduce((a, k) => a + ((byClass.get(k) || {}).usd || 0), 0)) / leadUsd).toFixed(1)) : 0,
  };
  out.push('');
  out.push('## T2 — lead $ by work class');
  out.push('');
  out.push('| class | calls | $ | % of lead $ |');
  out.push('| --- | ---: | ---: | ---: |');
  for (const [k, v] of ordered) {
    const share = leadUsd ? ((100 * v.usd) / leadUsd).toFixed(1) : '0.0';
    out.push(`| ${k} | ${v.calls} | $${costUsd(v.usd).toFixed(2)} | ${share} % |`);
  }
  out.push(`| **lead total** | **${leadCalls.length}** | **$${costUsd(leadUsd).toFixed(2)}** | 100 % |`);
  out.push('');
  out.push(`worker-class share of lead $ (edit+test+read+shell-other) = ${report.tables.T2.worker_class_share_pct} %`);
  out.push(`unclassified (rotated transcripts) = ${((byClass.get('unclassified') || {}).calls) || 0} calls, $${costUsd((byClass.get('unclassified') || {}).usd || 0).toFixed(2)}`);
  out.push(`transcript match: by byte line_offset ${sink.match.offset}, by message id ${sink.match.message_id}, none ${sink.match.none}`);
  report.tables.T2.transcript_match = sink.match;
  out.push('');
  out.push('By harness:');
  out.push('');
  out.push('| harness | class | calls | $ |');
  out.push('| --- | --- | ---: | ---: |');
  for (const key of [...byClassHarness.keys()].sort((a, b) => byClassHarness.get(b).usd - byClassHarness.get(a).usd).slice(0, 16)) {
    const [harness, cls] = key.split('|');
    const v = byClassHarness.get(key);
    out.push(`| ${harness} | ${cls} | ${v.calls} | $${costUsd(v.usd).toFixed(2)} |`);
  }
  ctx.byClass = byClass;
  ctx.leadUsd = leadUsd;
}

/** T3 — the per-lead shape, and the window's delegation edges the later tables reuse. */
function tablePerLeadShape(ctx) {
  const { usageDb, args, report, out, leadCalls, workerMicrosBySession } = ctx;
  const leadBySession = new Map();
  for (const call of leadCalls) {
    if (!leadBySession.has(call.sessionId)) leadBySession.set(call.sessionId, { usd: 0, edits: 0, provider: call.provider });
    const session = leadBySession.get(call.sessionId);
    session.usd += call.costMicros;
    if (call.class === 'edit') session.edits += 1;
  }
  const delegations = [];
  for (const row of usageDb.prepare('SELECT session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts FROM usage_delegations WHERE ts >= ? AND ts < ?').iterate(args.w0, args.w1)) {
    delegations.push({ lead: String(row.session_id), callId: String(row.call_id), worker: String(row.worker_ctm_session_id), generation: Number(row.generation), tool: String(row.tool), ts: Number(row.ts) });
  }
  const workerCostOf = (workerCtm) => workerMicrosBySession.get(workerCtm) || 0;
  const attributed = new Map();
  for (const delegation of delegations) attributed.set(delegation.lead, (attributed.get(delegation.lead) || 0) + workerCostOf(delegation.worker));
  const leadUsds = [];
  const shares = [];
  let selfImplementers = 0;
  let selfImplementersDelegating = 0;
  for (const [sid, session] of leadBySession) {
    const workerUsd = attributed.get(sid) || 0;
    leadUsds.push(session.usd / 1e6);
    if (session.usd / 1e6 >= 1) shares.push(workerUsd / (session.usd + workerUsd || 1));
    if (session.edits >= 5) { selfImplementers += 1; if ((attributed.get(sid) || 0) > 0) selfImplementersDelegating += 1; }
  }
  leadUsds.sort((a, b) => a - b);
  const sharesSorted = shares.slice().sort((a, b) => a - b);
  report.tables.T3 = {
    lead_sessions: leadBySession.size,
    lead_usd_per_session: { p50: Number(percentileSorted(leadUsds, 0.5).toFixed(2)), p90: Number(percentileSorted(leadUsds, 0.9).toFixed(2)), max: Number((leadUsds[leadUsds.length - 1] || 0).toFixed(2)) },
    delegation_share: { n: shares.length, p50: Number(percentileSorted(sharesSorted, 0.5).toFixed(3)), p90: Number(percentileSorted(sharesSorted, 0.9).toFixed(3)) },
    sessions_ge5_own_edits: selfImplementers,
    of_those_also_delegated: selfImplementersDelegating,
    delegations_in_window: delegations.length,
  };
  out.push('');
  out.push('## T3 — per-lead shape');
  out.push('');
  out.push('| metric | value |');
  out.push('| --- | --- |');
  out.push(`| lead sessions in window | ${leadBySession.size} |`);
  out.push(`| lead $ per session p50 / p90 / max | $${report.tables.T3.lead_usd_per_session.p50} / $${report.tables.T3.lead_usd_per_session.p90} / $${report.tables.T3.lead_usd_per_session.max} |`);
  out.push(`| delegation share p50 / p90 (n=${shares.length} sessions with lead $ ≥ 1) | ${report.tables.T3.delegation_share.p50} / ${report.tables.T3.delegation_share.p90} |`);
  out.push(`| sessions with ≥ 5 own edits | ${selfImplementers} |`);
  out.push(`| … of those, also delegated in window | ${selfImplementersDelegating} |`);
  out.push(`| delegations in window | ${delegations.length} |`);
  ctx.delegations = delegations;
}

/** T4 — the lead calls that landed while one of the lead's OWN workers was live (overlapping spend). */
function tableConcurrentWork(ctx) {
  const { coreDb, report, out, leadCalls, leadUsd } = ctx;
  const intervals = readWorkerIntervals(coreDb);
  const T4 = new Map();
  let t4Calls = 0;
  let t4Usd = 0;
  for (const call of leadCalls) {
    const spans = intervals.get(call.sessionId);
    if (!spans) continue;
    if (!spans.some((span) => call.ts >= span.start && call.ts <= (span.end || Date.now()))) continue;
    const cls = call.class || 'unclassified';
    if (!T4.has(cls)) T4.set(cls, { calls: 0, usd: 0 });
    T4.get(cls).calls += 1;
    T4.get(cls).usd += call.costMicros;
    t4Calls += 1;
    t4Usd += call.costMicros;
  }
  report.tables.T4 = {
    calls: t4Calls,
    usd: Number(costUsd(t4Usd).toFixed(2)),
    by_class: Object.fromEntries([...T4].map(([k, v]) => [k, { calls: v.calls, usd: Number(costUsd(v.usd).toFixed(2)) }])),
  };
  out.push('');
  out.push('## T4 — work done while the lead\'s own worker was live');
  out.push('');
  out.push(`calls ${t4Calls}, $${costUsd(t4Usd).toFixed(2)} (${leadUsd ? ((100 * t4Usd) / leadUsd).toFixed(0) : 0} % of lead $)`);
  for (const [k, v] of [...T4].sort((a, b) => b[1].usd - a[1].usd)) out.push(`- ${k}: ${v.calls} calls, $${costUsd(v.usd).toFixed(2)}`);
}

/** T5 — which wait form the lead's `wait` calls used. */
function tableWaitForms(ctx) {
  const { report, out, sink } = ctx;
  const waitByForm = new Map();
  for (const wait of sink.waitCalls) {
    for (const form of new Set(wait.forms)) {
      if (!waitByForm.has(form)) waitByForm.set(form, { calls: 0, providers: new Set() });
      waitByForm.get(form).calls += 1;
      waitByForm.get(form).providers.add(wait.provider);
    }
  }
  report.tables.T5 = { forms: Object.fromEntries([...waitByForm].map(([k, v]) => [k, { calls: v.calls }])), wait_calls_total: sink.waitCalls.length };
  out.push('');
  out.push('## T5 — waits by form (calls whose class is `wait`)');
  out.push('');
  out.push('| wait form | calls |');
  out.push('| --- | ---: |');
  for (const [k, v] of mapToSorted(new Map([...waitByForm].map(([a, b]) => [a, b.calls])))) out.push(`| ${k} | ${v} |`);
}

/** T6 — the bytes the four worker tools put into the lead's context, and the repeated deliveries. */
function tableResultBytes(ctx) {
  const { report, out, sink } = ctx;
  const byTool = new Map();
  const deliveryKeys = new Map();
  for (const result of sink.f2) {
    if (!byTool.has(result.tool)) byTool.set(result.tool, []);
    byTool.get(result.tool).push(result.bytes);
    const parsed = census.parseJson(result.text);
    if (parsed && typeof parsed === 'object' && typeof parsed.report_text === 'string') {
      const key = `${String(parsed.ctm_session_id || '')}|${String(parsed.worker_session_id || parsed.worker_ctm_session_id || '')}|${String(parsed.generation ?? '')}`;
      deliveryKeys.set(key, (deliveryKeys.get(key) || 0) + 1);
    }
  }
  const f2 = {};
  let f2Total = 0;
  for (const [tool, bytes] of byTool) {
    const sorted = bytes.slice().sort((a, b) => a - b);
    const total = bytes.reduce((a, b) => a + b, 0);
    f2Total += total;
    f2[tool] = { n: bytes.length, mean: Math.round(total / bytes.length), p50: percentileSorted(sorted, 0.5), p90: percentileSorted(sorted, 0.9), max: sorted[sorted.length - 1] || 0, total };
  }
  const duplicateDeliveries = [...deliveryKeys.values()].filter((n) => n > 1).length;
  report.tables.T6 = { by_tool: f2, total_bytes: f2Total, duplicate_report_deliveries: duplicateDeliveries, delivery_keys: deliveryKeys.size };
  out.push('');
  out.push('## T6 — worker-tool result bytes entering lead context');
  out.push('');
  out.push('| tool | n | mean B | p50 B | p90 B | max B | total B |');
  out.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [tool, v] of Object.entries(f2)) out.push(`| ${tool} | ${v.n} | ${v.mean} | ${v.p50} | ${v.p90} | ${v.max} | ${v.total} |`);
  out.push('');
  out.push(`(lead, worker, generation) keys delivering report_text more than once: ${duplicateDeliveries} of ${deliveryKeys.size}`);
}

/**
 * T7 — H: the lead calls from a delegation to that worker's terminal, per harness. Also builds the
 * per-session call lists T8's ordering rule reads.
 */
function tableHandOffLengths(ctx) {
  const { coreDb, report, out, leadCalls, delegations } = ctx;
  const terminalByWorker = new Map();
  for (const row of coreDb.prepare('SELECT ctm_session_id, terminal_at FROM worker_sessions').iterate()) {
    terminalByWorker.set(String(row.ctm_session_id), Date.parse(row.terminal_at || '') || 0);
  }
  const callsBySession = new Map();
  for (const call of leadCalls) {
    if (!callsBySession.has(call.sessionId)) callsBySession.set(call.sessionId, []);
    callsBySession.get(call.sessionId).push(call);
  }
  for (const list of callsBySession.values()) list.sort((a, b) => a.ts - b.ts);
  const hByHarness = new Map();
  const hNarrowByHarness = new Map();
  for (const delegation of delegations) {
    const list = callsBySession.get(delegation.lead);
    if (!list) continue;
    const end = terminalByWorker.get(delegation.worker) || 0;
    if (!end) continue;
    const startIndex = list.findIndex((call) => call.ts >= delegation.ts);
    if (startIndex < 0) continue;
    let count = 0;
    let narrow = 0;
    for (let i = startIndex; i < list.length && list[i].ts <= end; i += 1) {
      count += 1;
      if (['delegate', 'wait', 'read'].includes(list[i].class)) narrow += 1;
    }
    const harness = list[startIndex].provider;
    if (!hByHarness.has(harness)) hByHarness.set(harness, []);
    hByHarness.get(harness).push(count);
    if (!hNarrowByHarness.has(harness)) hNarrowByHarness.set(harness, []);
    hNarrowByHarness.get(harness).push(narrow);
  }
  report.tables.T7 = { n: [...hByHarness.values()].reduce((a, b) => a + b.length, 0), by_harness: {} };
  out.push('');
  out.push('## T7 — H: lead calls from a delegate call to that worker\'s terminal');
  out.push('');
  out.push('| harness | n | H p50 (all calls) | H p50 (delegate+wait+read) |');
  out.push('| --- | ---: | ---: | ---: |');
  for (const [harness, counts] of hByHarness) {
    const sorted = counts.slice().sort((a, b) => a - b);
    const narrowSorted = (hNarrowByHarness.get(harness) || []).slice().sort((a, b) => a - b);
    report.tables.T7.by_harness[harness] = { n: counts.length, h_p50: percentileSorted(sorted, 0.5), h_narrow_p50: percentileSorted(narrowSorted, 0.5) };
    out.push(`| ${harness} | ${counts.length} | ${percentileSorted(sorted, 0.5)} | ${percentileSorted(narrowSorted, 0.5)} |`);
  }
  ctx.callsBySession = callsBySession;
}

/** The denials from telemetry.db, and whether a delegate call followed within 5 lead calls. */
function tableDenials(ctx) {
  const { dataDir, args, report, out, sink, callsBySession } = ctx;
  let telemetryDb = null;
  const telemetryCandidate = path.join(dataDir, 'telemetry.db');
  if (fs.existsSync(telemetryCandidate)) telemetryDb = telemetryCandidate;
  const denies = readDenies(telemetryDb, args);
  let followedByDelegate = 0;
  for (const event of denies.events) {
    const list = callsBySession.get(event.sessionId);
    if (!list) continue;
    const startIndex = list.findIndex((call) => call.ts >= event.ts);
    if (startIndex < 0) continue;
    if (list.slice(startIndex, startIndex + 6).some((call) => call.class === 'delegate')) followedByDelegate += 1;
  }
  report.tables.T8 = {
    source: denies.source,
    unreadable: denies.unreadable,
    since: DEFAULT_DENY_SINCE,
    by_rule: denies.byRule,
    total: denies.events.length,
    followed_by_delegate_within_5_lead_calls: followedByDelegate,
    share_pct: denies.events.length ? Number(((100 * followedByDelegate) / denies.events.length).toFixed(1)) : 0,
    transcript_cross_check: sink.denyText,
  };
  out.push('');
  out.push(`## T8 — lead-work DENIES since ${DEFAULT_DENY_SINCE}`);
  out.push('');
  out.push(`source: ${denies.source}${denies.unreadable ? ` (unreadable: ${denies.unreadable})` : ''}`);
  out.push('');
  out.push('| rule | count |');
  out.push('| --- | ---: |');
  for (const [rule, count] of Object.entries(denies.byRule)) out.push(`| ${rule} | ${count} |`);
  out.push(`| **total** | **${denies.events.length}** |`);
  out.push('');
  out.push(`share followed by a memda_delegate_implementation call within the next 5 lead calls: ${report.tables.T8.share_pct} % (${followedByDelegate}/${denies.events.length})`);
  out.push(`transcript tool_result cross-check: ${JSON.stringify(sink.denyText)}`);
}

/** The classification note and the constants (where the run's `--write-constants` gets them). */
function appendConstants(ctx) {
  const { report, out, args } = ctx;
  report.classification = {
    source: 'packages/shared/lead-work-class.js',
    note: 'One classifier for the census, the notice and the scorecard; the class sets and regexes live there.',
  };
  report.constants = buildConstants(report, args);
  out.push('');
  out.push('## constants (--write-constants)');
  out.push(`break-even calls: ${HARNESSES.map((h) => `${h} ${report.constants.breakEvenCalls[h]}`).join(' · ')} · worker call $${report.constants.workerCallUsd}`);
  if (report.constants.fallback) out.push(`fallback: ${JSON.stringify(report.constants.fallback)}`);
}

/** The self-check: the rendered text AND the JSON document, scanned for the forbidden shapes. */
function appendSelfCheck(ctx) {
  const { report, out } = ctx;
  report.self_check = selfCheck(out.join('\n'), JSON.stringify(report));
  out.push('');
  out.push(`self-check: uuid matches ${report.self_check.uuid_matches}, absolute-path matches ${report.self_check.absolute_path_matches}`);
}

/**
 * `io.stdout` is an internal seam for tests (the CLI passes nothing): the report text is written
 * through it instead of `process.stdout.write`, so a test can scan the RENDERED output without
 * replacing node's own stdout, which is also the test runner's TAP stream.
 *
 * The body is the orchestration only — one helper per table group, in report order, each owning its
 * own `report.tables` entry and its own rendered lines.
 */
async function run(args, io = {}) {
  const write = typeof io.stdout === 'function' ? io.stdout : (chunk) => process.stdout.write(chunk);
  const dataDir = resolveDataDir(args.dataDir);
  const usageDb = census.openReadOnlyDb(path.join(dataDir, 'usage.db'));
  const coreDb = census.openReadOnlyDb(path.join(dataDir, 'core.db'));
  const report = { box: args.box || os.hostname().split('.')[0], window: { since: args.since, until: args.until }, tables: {} };
  const out = [];
  try {
    const ctx = newContext({ usageDb, coreDb, args, dataDir, report, out });
    Object.assign(ctx, readLaneIndex(coreDb));
    tableSpendSplit(ctx);
    await readLeadCallClassesForRun(ctx);
    tableLeadClasses(ctx);
    tablePerLeadShape(ctx);
    tableConcurrentWork(ctx);
    tableWaitForms(ctx);
    tableResultBytes(ctx);
    tableHandOffLengths(ctx);
    tableDenials(ctx);
    appendConstants(ctx);
    appendSelfCheck(ctx);

    write(`${out.join('\n')}\n`);
    if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(report, null, 2)}\n`);
    // `args.constantsPath` is an internal seam for tests (parseArgs never sets it): the CLI writes
    // packages/shared/lead-work-constants.json and nothing else.
    if (args.writeConstants) fs.writeFileSync(args.constantsPath || CONSTANTS_PATH, `${JSON.stringify(report.constants, null, 2)}\n`);
    return report;
  } finally {
    usageDb.close();
    coreDb.close();
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2));
}

/** The CLI entry: usage errors exit 1 (with the usage), a `--help` exits 0, anything else exits 2. */
function runCli(argv) {
  let args = null;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`lead-work-census: ${error.message}\n${usage()}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  if (args.help) { process.stdout.write(`${usage()}\n`); process.exitCode = 0; return; }
  run(args)
    .then(() => { process.exitCode = 0; })
    .catch((error) => {
      process.stderr.write(`lead-work-census: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = 2;
    });
}

module.exports = {
  parseArgs,
  resolveDataDir,
  resolveSourcePath,
  blankResponse,
  addToolCall,
  addExecCalls,
  collectCodexTools,
  byteLines,
  scanTranscript,
  callKeysByLocation,
  classifyLeadCalls,
  readLeadCallClasses,
  readDenies,
  readWorkerIntervals,
  tableHasColumns,
  buildConstants,
  selfCheck,
  usage,
  UsageError,
  run,
  CONSTANTS_PATH,
  MIN_H_SAMPLES,
  HARNESSES,
  DEFAULT_DENY_SINCE,
};

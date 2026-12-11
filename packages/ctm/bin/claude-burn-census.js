#!/usr/bin/env node
'use strict';

//
// The checked-in, read-only burn census: it is the acceptance instrument for every
// later cost claim about Claude sessions. It is a faithful Node port of the lead's scratch reference
// script, and it must reproduce that script's numbers on the
// same data. The port carries the reference's edge cases verbatim:
//   * assistant records are de-duplicated by `message.id`;
//   * a message's tool_use blocks are collected across ALL content lines that share a message id;
//   * a segment (turn) trigger is the LAST non-tool-result user record seen;
//   * a user record that is only `<system-reminder>` and shorter than 3000 chars is skipped.
//
// Tables (the reference's own lettering):
//   A_daily   daily $ by role × model family, plus the count of TL sessions over $5 that day
//   B_roles   role / main-vs-sub / model split with call counts ($ >= 5)
//   B_tokens  per-model token-class split ($ >= 10)
//   C_top     top-20 sessions by $
//   files     transcript file count per role
//   G_<role>  per role (tl / em / lead): segment triggers, tool mix, context bands, first/peak
//             context, compactions, backgrounded-MCP acknowledgements, start-to-start gaps and the
//             5m-TTL net, and the compaction replay at 200k/300k/400k/600k/inf.
//   L         (`--arms-since YYYY-MM-DD`): the two lane compaction-window arms A (400k) and
//             B (CTM_PROGRAM_LANE_COMPACT_WINDOW_B), compared per arm — lanes, $ per lane-day,
//             $ per landed job, post-compaction re-read ratio, reopen count, verdict readiness.
//             Omitted entirely without the flag, so every earlier table stays byte-identical.
//             The A/B is judged on what RAN, not on the ticket hash — a lane whose
//             recorded `lead-policy-applied` window differs from its hash arm's window is
//             `contaminated` and is excluded from `verdict_ready` (its $ stays visible in
//             `contaminated_usd`). A lane with no record at all keeps the hash assignment and is
//             counted in `unrecorded`, so pre-split data reads exactly as it did before.
//             Table L's code lives in bin/claude-burn-census-arms.js; this file keeps the
//             `--arms-since` flag, the `L` render block and the dispatch.
//   P         (`--telemetry-db <path>`, default `<data-dir>/telemetry.db`): policy coverage.
//             Every main-thread Claude call in [--since, --until) is bucketed by the window of the
//             newest `lead-policy-applied` diagnostic row for its session at or before the call —
//             `<window>` (e.g. "400000"), `none` (a row whose window is null: the process carries
//             no policy), `unknown` (source 'adopted-unknown': the policy could not be read) or
//             `unrecorded` (no row that old: a process that predates this collector) — per role × bucket, with
//             totals per bucket and the `stale_sessions` list (a session whose LAST call in the
//             window is `none`/`unrecorded`; the refresh candidates). No usable telemetry db
//             → the coverage table is omitted and one `P_policy  omitted: <reason>` line is printed
//             (in `--json`, the same note is the `P: { omitted: '<reason>' }` key), exit code
//             unchanged.
//             `P.deferred` — the sessions the drift pass has left on a stale window:
//             a first deferral >= 30 min old with no successful relaunch after it, each with the
//             applied->expected pair, `last_protections`, and the usd/calls since that first deferral.
//             ADDED only when a row exists, so a telemetry db with no such row prints today's P
//             byte for byte.
//   M_mix     (`--mix [--hours N | --since <day|instant>] [--top N]`): what a lead's
//             model calls are FOR — the port of the earlier scratch script.
//             Table M's code, flags and help lines live in
//             bin/claude-burn-census-mix.js. It adds `--since` (the window START, a day or an
//             ISO-8601 instant) as the alternative to `--hours`; both given is a usage error.
//   M_lanes   (`--lanes [--since <day|instant>]`): the TL-lane router
//             readout — one row per lane_class x tier ($/landed job, escalation rate) plus a
//             verdict on the economy implementation row. Same file as table M. A row also
//             reports `never_launched` (lanes with no ctm_session_id — a launch that never produced a
//             session is not a $0 lane), $/lane and calls/lane divide by the lanes that LAUNCHED, and
//             the verdict reads only launched, ended lanes.
//   `--help` prints the usage block and exits 0.
//
// `--since` is parsed by ONE function (`parseSince`) for every mode — a bare day keeps its
// midnight-UTC meaning, an ISO-8601 instant is normalised to canonical UTC ISO-8601 — and `sinceMs`
// resolves either spelling to epoch ms for the modes that compare instants.
//
// Table P's rows come from telemetry.db's `session_diagnostics` (`session_id` is the CTM session id —
// server/init/04.js `addSessionDiagnostic`), so a usage row is matched through the same
// agent_session_id → ctm_session_id map (`maps.a2c`) tables B/C and L use. `created_at` is SQLite's
// `datetime('now')` — 'YYYY-MM-DD HH:MM:SS' in UTC, which Date.parse would read as LOCAL time — so it
// is normalised to ISO-with-Z first (parseDiagnosticTs).
//
// Table L reads the program lanes from core.db's `program_lanes` and the landing jobs from
// `<git common dir>/landing/jobs` (`--landing-dir` overrides it); both are read-only, and a
// missing table / missing jobs directory reads as "no lanes" / "no jobs", never as an error.
// Its REUSE NOTE (the re-read metric counts the Read tool's `file_path` only, never a Bash-extracted
// path) lives with the code in bin/claude-burn-census-arms.js.
//
// REUSE NOTE. `bin/wake-census.js` exports its classifier and
// record parser (`classifyWakeText`, `isWakeRecord`, `wakeTextOf`, `textOfMessage`, ...). Those are
// a DIFFERENT taxonomy from this census's segment triggers: they classify a WAKE into the
// message-volume CLASSES (owner / bg-task-notification / ctm-program-* / ...), while the reference
// classifies a segment trigger with its own slugs (`tn:mcp:*`, `tn:bash`, `stop-hook`,
// `pasted:*`, `native-cross-session`, `compact`, `meta`, `other-user`). Importing `classifyWakeText`
// here would change every trigger row and stop reproducing the reference's numbers, so the
// reference's own classifier/parser is ported below as equivalent local helpers (the brief's
// fallback branch). `bin/wake-census.js` is NOT touched.
//
// READ-ONLY. Both DBs are opened `readonly` + `fileMustExist` (SQLite "mode=ro"); transcripts are
// streamed line by line; nothing is written anywhere (no file, no DB write, no port).
//
// usage: the `--help` text below (USAGE) — one line per mode, with that mode's own flags; a mode's
// lines come from the module that owns it. exit 0 printed · 1 usage error · 2 a DB, the root,
// --projects-dir or a transcript is unreadable (the message names the path).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const Database = require('better-sqlite3');
const deferred = require('./claude-burn-census-deferred'); // Table P's `deferred`
// Tables M (`--mix`) and M-lanes (`--lanes`) live in their own file — this one is at its
// 1500-line file-size budget. Their APIs are built below with the census's own helpers injected.
const modes = require('./claude-burn-census-mix');
// Table L (`--arms-since`) lives in its own file for the same reason; its API is built below
// with the census's own helpers injected, exactly as table M's is.
const arms = require('./claude-burn-census-arms');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// An ISO-8601 instant: `2026-11-16T21:50:00Z`, with or without fractional seconds, and
// with `Z` or a `+HH:MM` / `-HH:MM` offset. Both spellings name a moment, not a day.
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DEFAULT_ROOT = path.join(os.homedir(), '.claude', 'projects');
const DEFAULT_DATA_DIR = path.join(os.homedir(), '.memda', 'data');

// The reference's table A carries a HARD-CODED lower bound (it deliberately shows the days before
// --since), so a port that used --since here would not reproduce its A_daily rows.
const A_SINCE = '2026-11-06';

// Replay / cost constants, verbatim from the reference (dollars per MTok unless noted).
const RATES = Object.freeze({ cr: 0.2, w1: 8.0, w5: 5.0, out: 20.0, inp: 4.0 });
const POST_COMPACT_TOKENS = 77000; // tokens re-read after a compaction
const SUMMARY_OUTPUT_TOKENS = 8000; // tokens the summary itself emits
const REPLAY_WINDOWS = Object.freeze([200e3, 300e3, 400e3, 600e3, null]);

// Context-band edges (Table G "ctx_bands_pct").
const EDGES = Object.freeze([0, 100e3, 200e3, 300e3, 400e3, 600e3, 1e12]);

// The diagnostic event every Claude lead spawn/restore/adoption writes.
const POLICY_EVENT = 'lead-policy-applied';


// Tools whose wake is "wait-only": a segment that made <= 3 calls and whose collected tool set is a
// subset of these is a poll-only wake. Verbatim from the reference.
const WAITY = new Set([
  'mcp__memda__memda_worker_wait',
  'mcp__memda__memda_worker_status',
  'mcp__memda__memda_landing_status',
  'mcp__memda__memda_landing_wait',
  'TaskOutput',
  'Monitor',
  'mcp__memda__memda_program_board',
  'mcp__memda__memda_session_ask_wait',
  'ScheduleWakeup',
  'TaskStop',
  'mcp__memda__memda_program_report',
  'SendMessage',
]);

class UsageError extends Error {}

// --- `--since`: one parser, shared by every mode --------------------------------------------------
//
// A readout has to be able to start at a CTM BOOT INSTANT, not a day: `--lanes`/`--mix` are read to
// answer "what did this round cost since the process came up", and a midnight boundary answers a
// different question. `YYYY-MM-DD` keeps its calendar-day meaning (midnight UTC) EXACTLY as before;
// an ISO-8601 instant is normalised to canonical UTC ISO-8601 (`2026-11-16T21:50:00.000Z`), so one
// shape reaches SQLite's `strftime`, the census's own timestamp comparisons and the printed document.

/**
 * `--since`'s value: `YYYY-MM-DD` (midnight UTC, returned verbatim) or an ISO-8601 instant
 * (returned as canonical UTC ISO-8601). Anything else is a usage error naming the value.
 */
function parseSince(value) {
  if (DATE_RE.test(value)) return value;
  if (INSTANT_RE.test(value)) {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  throw new UsageError(`--since needs YYYY-MM-DD or an ISO-8601 instant, got ${value}`);
}

/** A parsed `--since` as epoch ms: a bare day is its midnight UTC, an instant is itself. */
function sinceMs(value) {
  return DATE_RE.test(value) ? Date.parse(`${value}T00:00:00Z`) : Date.parse(value);
}

// The `--help` text: the usage above, verbatim, plus what each mode answers. The two modes'
// own lines come from their module, so the help cannot drift from the flags they parse.
const USAGE = [
  'usage:',
  '  node bin/claude-burn-census.js --since <YYYY-MM-DD|ISO-8601 instant> --until YYYY-MM-DD',
  '       [--data-dir ~/.memda/data] [--root ~/.claude/projects] [--json]',
  '       [--telemetry-db <path>] [--arms-since YYYY-MM-DD] [--landing-dir <dir>]',
  ...modes.MIX_USAGE_LINES,
  ...modes.LANES_USAGE_LINES,
  '  node bin/claude-burn-census.js --help',
  '',
  'Tables A/B/C/G and (with --arms-since) L, plus (with a telemetry db) P.',
  '--since takes a bare day (midnight UTC) or an ISO-8601 instant, so a readout can start at a CTM',
  'boot: 2026-11-16T21:50:00Z, with or without milliseconds and with Z or a +HH:MM offset; --until',
  'and --arms-since stay days.',
  ...modes.MIX_USAGE_NOTES,
  ...modes.LANES_USAGE_NOTES,
  '',
  'exit 0 printed · 1 usage error · 2 a DB or the root is unreadable (the message names it).',
].join('\n') + '\n';

// A DB that could not be opened read-only; the message names the file.
class UnreadableError extends Error {}

// --- numeric helpers (Python's round() is round-half-to-even; Math.round is half-up) -------------

function pyRound(value) {
  if (!Number.isFinite(value)) return value;
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function pyRoundDigits(value, digits) {
  const scale = 10 ** digits;
  return pyRound(value * scale) / scale;
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// --- role / family resolution --------------------------------------------------------------------

function modelFamily(model) {
  const m = model || '';
  if (m.includes('opus')) return 'opus';
  if (m.includes('fable')) return 'fable';
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('haiku')) return 'haiku';
  if (m.startsWith('gpt')) return 'gpt';
  if (m.includes('deepseek')) return 'deepseek';
  return 'other';
}

function loadRoleMaps(core) {
  const role = new Map();
  for (const row of core.prepare('select ctm_session_id, role from program_members').iterate()) {
    role.set(row.ctm_session_id, row.role);
  }
  const workers = new Set();
  for (const row of core.prepare('select ctm_session_id from worker_sessions').iterate()) {
    workers.add(row.ctm_session_id);
  }
  const title = new Map();
  for (const row of core.prepare('select id, title from ctm_sessions').iterate()) {
    title.set(row.id, row.title);
  }
  const a2c = new Map();
  for (const row of core.prepare('select agent_session_id, ctm_session_id, provider_resume_id from agent_sessions').iterate()) {
    if (row.ctm_session_id) a2c.set(row.agent_session_id, row.ctm_session_id);
    if (row.provider_resume_id && row.ctm_session_id) a2c.set(row.provider_resume_id, row.ctm_session_id);
  }
  return { role, workers, title, a2c };
}

function roleLookup(sessionId, maps) {
  const { role, workers, title, a2c } = maps;
  const ctm = (role.has(sessionId) || workers.has(sessionId) || title.has(sessionId))
    ? sessionId
    : (a2c.has(sessionId) ? a2c.get(sessionId) : sessionId);
  if (workers.has(ctm)) return 'worker';
  return role.has(ctm) ? role.get(ctm) : 'lead';
}

// --- per-call cost and text classification -------------------------------------------------------

function callCost(usage) {
  const cc = usage.cache_creation && typeof usage.cache_creation === 'object' ? usage.cache_creation : null;
  let w1 = cc ? cc.ephemeral_1h_input_tokens : undefined;
  let w5 = cc ? cc.ephemeral_5m_input_tokens : undefined;
  if (w1 === undefined && w5 === undefined) {
    w1 = usage.cache_creation_input_tokens || 0;
    w5 = 0;
  }
  return (
    numberOrZero(usage.cache_read_input_tokens) * RATES.cr
    + numberOrZero(w1) * RATES.w1
    + numberOrZero(w5) * RATES.w5
    + numberOrZero(usage.output_tokens) * RATES.out
    + numberOrZero(usage.input_tokens) * RATES.inp
  ) / 1e6;
}

// `tnk()`: a <task-notification> classified by its <summary> header.
function taskNotificationClass(text) {
  const summaryMatch = /<summary>([\s\S]{0,80})/.exec(text);
  const summary = summaryMatch ? summaryMatch[1] : '';
  if (summary.includes('MCP task') || text.slice(0, 600).includes('moved to background')) {
    const tool = /\((?:[\w-]+\/)?(\w+)\)/.exec(summary);
    return `tn:mcp:${tool ? tool[1] : '?'}`;
  }
  if (summary.startsWith('Background command')) return 'tn:bash';
  if (summary.includes('onitor')) return 'tn:monitor';
  if (summary.includes('Stop hook')) return 'tn:stop-hook';
  if (summary.slice(0, 30).includes('gent')) return 'tn:agent';
  return 'tn:other';
}

// `trig()`: the segment trigger for a user record whose text is `text`.
function segmentTrigger(record, text) {
  if (text.startsWith('<task-notification')) return taskNotificationClass(text);
  if (text.slice(0, 200).includes('Stop hook')) return 'stop-hook';
  if (text.startsWith('<pasted_content')) {
    const head = text.replace(/^<pasted_content[^>]*>\s*/, '').slice(0, 14);
    return `pasted:${head.replace(/\W+/g, ' ').trim()}`;
  }
  if (text.slice(0, 300).includes('Another Claude session sent a message') || text.startsWith('<cross-session-message')) {
    return 'native-cross-session';
  }
  if (record.isCompactSummary) return 'compact';
  if (record.isMeta) return 'meta';
  return 'other-user';
}

// `tname()`: a tool_use block's attribution bucket, with Bash split into the reference's 6 classes.
function toolName(block) {
  const name = block.name || '?';
  if (name !== 'Bash') return name;
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  const cmd = typeof input.command === 'string' ? input.command : '';
  if (/^\s*(cd [^&;]+&&\s*)?(pwd &&\s*)?git\b/.test(cmd)) return 'Bash:git';
  if (/\bsleep\b|until |while /.test(cmd)) return 'Bash:sleep-poll';
  if (/test-gate|run-hermetic|node --test|npm test|run-test-suite|deflake/.test(cmd)) return 'Bash:test-gate';
  if (/\bland\b|landing/.test(cmd)) return 'Bash:land';
  if (/^\s*(cd [^&;]+&&\s*)?(pwd &&\s*)?(grep|rg|find|cat|sed|head|tail|ls|wc)\b/.test(cmd)) return 'Bash:grep-read';
  return 'Bash:other';
}

// --- transcript scan -----------------------------------------------------------------------------

function userText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join(' ');
}

function contentHasToolResult(content) {
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && typeof block === 'object' && block.type === 'tool_result');
}

function assistantToolBlocks(message) {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  return content.filter((block) => block && typeof block === 'object' && block.type === 'tool_use');
}

function tsSeconds(text) {
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms / 1000;
}

function blankSegmentStats() {
  return { wakes: 0, calls: 0, usd: 0, first: 0, poll: 0, pollusd: 0 };
}

function replayForGroup(seqs, since, until) {
  const replay = {};
  for (const window of REPLAY_WINDOWS) {
    let total = 0;
    for (const seq of seqs) {
      let running = null;
      let prev = null;
      for (const [ts, ctx, cw, output, compactFlag] of seq) {
        if (running === null || compactFlag) {
          running = ctx;
          prev = ctx;
        } else {
          const delta = ctx - prev;
          prev = ctx;
          running = delta > 0 ? running + delta : Math.max(running + delta, Math.min(running, ctx));
        }
        if (window && running > window) {
          if (since <= ts && ts < until) {
            total += running * 0.2e-6 + SUMMARY_OUTPUT_TOKENS * 20e-6 + POST_COMPACT_TOKENS * 8e-6;
          }
          running = POST_COMPACT_TOKENS;
        }
        if (!(since <= ts && ts < until)) continue;
        const write = cw >= 100000 ? Math.min(cw, running) : cw;
        total += Math.max(running - write, 0) * 0.2e-6 + write * 8e-6 + output * 20e-6;
      }
    }
    replay[window ? `${Math.trunc(window / 1e3)}k` : 'inf'] = pyRound(total);
  }
  return replay;
}

async function readLines(file, onLine) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (line) onLine(line);
    }
  } finally {
    reader.close();
    stream.destroy();
  }
}

// Scan one role's transcript files and return the reference's G_<role> document.
async function scanGroup(files, options) {
  const { since, until } = options;
  const segment = new Map(); // trigger key -> blankSegmentStats()
  const tools = new Map(); // tool bucket -> $
  const bands = new Array(EDGES.length - 1).fill(0); // context band -> $
  const seqs = [];
  const first = [];
  const peaks = [];
  let compactions = 0;
  let ackCalls = 0;
  let ackUsd = 0;
  const gaps = [0, 0, 0];
  let extra5m = 0;
  let writes = 0;
  let totalUsd = 0;

  const segmentStats = (key) => {
    let stats = segment.get(key);
    if (!stats) {
      stats = blankSegmentStats();
      segment.set(key, stats);
    }
    return stats;
  };

  for (const file of files) {
    const permid = new Map(); // message.id -> [cost, [tool buckets]]
    const seen = new Set();
    const seq = [];
    let current = null; // running segment: { key, calls, usd, first, toolNames:Set }
    let prevTs = null;
    let peak = 0;
    let pendingAck = false;
    let compactFlag = false;
    let gotFirst = false;

    const closeSegment = () => {
      if (!current) return;
      const stats = segmentStats(current.key);
      stats.wakes += 1;
      stats.calls += current.calls;
      stats.usd += current.usd;
      stats.first += current.first;
      if (current.calls <= 3 && [...current.toolNames].every((n) => WAITY.has(n))) {
        stats.poll += 1;
        stats.pollusd += current.usd;
      }
    };

    const onLine = (line) => {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        /* expected: a malformed transcript line is skipped, exactly as the reference skips it */
        return;
      }
      if (!record || typeof record !== 'object') return;
      if (record.isCompactSummary) compactFlag = true;
      const ts = typeof record.timestamp === 'string' ? record.timestamp : '';

      const message = record.message && typeof record.message === 'object' ? record.message : {};

      if (record.type === 'user') {
        const content = message.content;
        if (contentHasToolResult(content)) {
          if (ts >= since) {
            for (const block of content) {
              if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
              let tt;
              try {
                tt = JSON.stringify(block.content).slice(0, 400);
              } catch {
                /* expected: a non-serialisable tool_result payload cannot be an MCP-background ack */
                tt = '';
              }
              if (tt.includes('moved to the background') && tt.includes('MCP tool')) pendingAck = true;
            }
          }
          return;
        }
        if (ts < since || ts >= until) return;
        const text = userText(content).replace(/^\s+/, '');
        if (text.startsWith('<system-reminder') && text.length < 3000) return;
        closeSegment();
        current = { key: segmentTrigger(record, text), calls: 0, usd: 0, first: 0, toolNames: new Set() };
        if (record.isCompactSummary) compactions += 1;
        return;
      }

      if (record.type !== 'assistant') return;
      const mid = message.id;
      const blockTools = assistantToolBlocks(message);

      if (current !== null && ts >= since) {
        for (const block of blockTools) current.toolNames.add(block.name);
      }
      if (permid.has(mid) && since <= ts && ts < until) {
        for (const block of blockTools) permid.get(mid)[1].push(toolName(block));
      }
      if (seen.has(mid)) return;
      seen.add(mid);

      const usage = message.usage && typeof message.usage === 'object' ? message.usage : {};
      const ctx = numberOrZero(usage.input_tokens)
        + numberOrZero(usage.cache_read_input_tokens)
        + numberOrZero(usage.cache_creation_input_tokens);
      const cw = numberOrZero(usage.cache_creation_input_tokens);
      if (!gotFirst) {
        first.push(ctx);
        gotFirst = true;
      }
      seq.push([ts, ctx, cw, numberOrZero(usage.output_tokens), compactFlag]);
      compactFlag = false;

      if (ts < since || ts >= until) {
        prevTs = ts ? tsSeconds(ts) : prevTs;
        return;
      }

      const cost = callCost(usage);
      totalUsd += cost;
      peak = Math.max(peak, ctx);
      writes += cw;
      if (pendingAck) {
        ackCalls += 1;
        ackUsd += cost;
        pendingAck = false;
      }
      permid.set(mid, [cost, blockTools.map((block) => toolName(block))]);
      for (let i = 0; i < EDGES.length - 1; i += 1) {
        if (EDGES[i] <= ctx && ctx < EDGES[i + 1]) {
          bands[i] += cost;
          break;
        }
      }
      if (prevTs !== null) {
        const gap = tsSeconds(ts) - prevTs;
        const bucket = gap < 300 ? 0 : gap < 3600 ? 1 : 2;
        gaps[bucket] += 1;
        if (bucket === 1) extra5m += (ctx - cw) * 4.8 / 1e6;
      }
      prevTs = tsSeconds(ts);
      if (current !== null) {
        if (current.calls === 0) current.first = cost;
        current.calls += 1;
        current.usd += cost;
      }
    };

    await readLines(file, onLine);
    closeSegment();
    peaks.push(peak);
    seqs.push(seq);
    for (const [, entry] of permid) {
      const cost = entry[0];
      const names = entry[1];
      if (names.length) {
        const share = cost / names.length;
        for (const name of names) tools.set(name, (tools.get(name) || 0) + share);
      } else {
        tools.set('(text)', (tools.get('(text)') || 0) + cost);
      }
    }
  }

  const segmentUsdSum = [...segment.values()].reduce((acc, stats) => acc + stats.usd, 0) || 1;
  first.sort((a, b) => a - b);
  peaks.sort((a, b) => a - b);

  const triggerRows = [...segment.entries()]
    .sort((a, b) => b[1].usd - a[1].usd)
    .slice(0, 14)
    .map(([key, stats]) => [
      key,
      stats.wakes,
      pyRound(stats.usd),
      pyRoundDigits(100 * stats.usd / segmentUsdSum, 1),
      pyRoundDigits(stats.calls / stats.wakes, 1),
      pyRoundDigits(stats.first / stats.wakes, 2),
      stats.poll,
      pyRound(stats.pollusd),
    ]);

  const toolRows = [...tools.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16)
    .map(([key, value]) => [key, pyRound(value), pyRoundDigits(100 * value / Math.max(totalUsd, 1), 1)]);

  return {
    transcripts: files.length,
    usd_est: pyRound(totalUsd),
    triggers: triggerRows,
    tools: toolRows,
    ctx_bands_pct: bands.map((value) => pyRoundDigits(100 * value / Math.max(totalUsd, 1), 1)),
    first_ctx_p50: first.length ? first[Math.floor(first.length / 2)] : null,
    peak_p50: peaks.length ? peaks[Math.floor(peaks.length / 2)] : null,
    peak_max: peaks.length ? peaks[peaks.length - 1] : null,
    compactions,
    mcp_bg_ack_calls: ackCalls,
    mcp_bg_ack_usd: pyRound(ackUsd),
    gaps_lt5_5to60_gt60: gaps,
    ttl5m_net_usd: pyRound(writes * 3 / 1e6 - extra5m),
    replay: replayForGroup(seqs, since, until),
  };
}

// --- tables A / B / C ----------------------------------------------------------------------------

function tableDaily(usage, maps, until) {
  const daily = new Map(); // date -> Map(role/family -> $)
  const overFive = new Map(); // date -> Set(session_id)
  const stmt = usage.prepare(
    "select date(ts/1000,'unixepoch') as d, session_id, model, sum(cost_micros)/1e6 as usd "
    + "from usage_calls where ts>=strftime('%s',?)*1000 and ts<strftime('%s',?)*1000 group by 1,2,3",
  );
  for (const row of stmt.iterate(A_SINCE, until)) {
    const role = roleLookup(row.session_id, maps);
    const key = `${role}/${modelFamily(row.model)}`;
    const usd = row.usd || 0;
    if (!daily.has(row.d)) daily.set(row.d, new Map());
    const bucket = daily.get(row.d);
    bucket.set(key, (bucket.get(key) || 0) + usd);
    if (usd > 5 && role === 'tl') {
      if (!overFive.has(row.d)) overFive.set(row.d, new Set());
      overFive.get(row.d).add(row.session_id);
    }
  }
  const out = {};
  for (const date of [...daily.keys()].sort()) {
    const bucket = daily.get(date);
    const total = pyRound([...bucket.values()].reduce((acc, value) => acc + value, 0));
    const row = { total, tl_sessions_gt5: overFive.has(date) ? overFive.get(date).size : 0 };
    for (const [key, value] of bucket) {
      if (value >= 10) row[key] = pyRound(value);
    }
    out[date] = row;
  }
  return out;
}

function tableRoles(usage, maps, since, until) {
  const byRole = new Map(); // "role|kind|model" -> { role, kind, model, usd, calls }
  const byModel = new Map(); // model -> token classes
  const stmt = usage.prepare(
    'select session_id, agent_id, model, cost_micros, cache_read, cache_write_1h, cache_write_5m, output, input '
    + "from usage_calls where ts>=strftime('%s',?)*1000 and ts<strftime('%s',?)*1000",
  );
  for (const row of stmt.iterate(since, until)) {
    const role = roleLookup(row.session_id, maps);
    const kind = row.agent_id ? 'sub' : 'main';
    const key = `${role}\u0000${kind}\u0000${row.model}`;
    let entry = byRole.get(key);
    if (!entry) {
      entry = { role, kind, model: row.model, usd: 0, calls: 0 };
      byRole.set(key, entry);
    }
    entry.usd += (row.cost_micros || 0) / 1e6;
    entry.calls += 1;

    const model = row.model;
    let tokens = byModel.get(model);
    if (!tokens) {
      tokens = { usd: 0, cr: 0, w1: 0, w5: 0, out: 0, inp: 0, calls: 0, ctx: 0 };
      byModel.set(model, tokens);
    }
    const cost = (row.cost_micros || 0) / 1e6;
    tokens.usd += cost;
    tokens.cr += row.cache_read || 0;
    tokens.w1 += row.cache_write_1h || 0;
    tokens.w5 += row.cache_write_5m || 0;
    tokens.out += row.output || 0;
    tokens.inp += row.input || 0;
    tokens.calls += 1;
    tokens.ctx += (row.cache_read || 0) + (row.cache_write_1h || 0) + (row.cache_write_5m || 0) + (row.input || 0);
  }

  const roles = [...byRole.values()]
    .sort((a, b) => b.usd - a.usd)
    .filter((entry) => entry.usd >= 5)
    .map((entry) => [entry.role, entry.kind, entry.model, entry.calls, pyRound(entry.usd)]);

  const tokens = {};
  for (const [model, t] of byModel) {
    if (t.usd < 10) continue;
    tokens[model] = {
      usd: pyRound(t.usd),
      calls: t.calls,
      crB: pyRoundDigits(t.cr / 1e9, 2),
      w1M: pyRound(t.w1 / 1e6),
      w5M: pyRound(t.w5 / 1e6),
      outM: pyRoundDigits(t.out / 1e6, 1),
      inM: pyRoundDigits(t.inp / 1e6, 1),
      meanctxk: pyRound(t.ctx / Math.max(t.calls, 1) / 1e3),
    };
  }
  return { roles, tokens };
}

function tableTop(usage, maps, since, until) {
  const stmt = usage.prepare(
    'select session_id, count(*) as calls, count(distinct prompt_id) as pr, sum(cost_micros)/1e6 as usd, '
    + 'avg(cache_read+cache_write_1h+cache_write_5m+input)/1e3 as ctx, (max(ts)-min(ts))/3.6e6 as hrs '
    + "from usage_calls where ts>=strftime('%s',?)*1000 and ts<strftime('%s',?)*1000 group by 1 order by 4 desc limit 20",
  );
  const rows = [];
  for (const row of stmt.iterate(since, until)) {
    const sid = row.session_id;
    const mapped = maps.a2c.has(sid) ? maps.a2c.get(sid) : '';
    const title = (maps.title.get(sid) || maps.title.get(mapped) || '').slice(0, 28);
    rows.push([
      pyRound(row.usd),
      roleLookup(sid, maps),
      row.calls,
      row.pr,
      pyRound(row.ctx),
      pyRoundDigits(row.hrs, 1),
      title,
    ]);
  }
  return rows;
}

function loadTranscriptGroups(usage, core, maps, since, until) {
  const paths = new Map();
  for (const row of core.prepare("select ctm_session_id, jsonl_path, provider from agent_sessions where provider='claude'").iterate()) {
    if (row.ctm_session_id && row.jsonl_path) paths.set(row.ctm_session_id, row.jsonl_path);
  }
  const groups = new Map();
  const stmt = usage.prepare(
    "select distinct session_id from usage_calls where ts>=strftime('%s',?)*1000 and ts<strftime('%s',?)*1000 and model like 'claude-%'",
  );
  for (const row of stmt.iterate(since, until)) {
    const sessionId = row.session_id;
    const file = paths.get(sessionId);
    if (!file || !fs.existsSync(file)) continue;
    const role = roleLookup(sessionId, maps);
    if (role === 'worker') continue;
    if (!groups.has(role)) groups.set(role, []);
    groups.get(role).push(file);
  }
  return groups;
}

// --- table P: the policy each session actually ran with -----------------------------------

/**
 * `2026-11-15 10:00:00` (SQLite `datetime('now')`, UTC) or an ISO stamp → epoch ms; null when
 * unparseable. A bare SQLite/ISO stamp with no zone is UTC — Node's Date.parse would read it as
 * LOCAL time, which would put a call on the wrong side of its own diagnostic row.
 */
function parseDiagnosticTs(text) {
  const value = String(text === null || text === undefined ? '' : text).trim();
  if (!value) return null;
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** `details_json.window`: a number (or a numeric string) → a finite number; anything else null. */
function policyWindow(details) {
  const raw = details && typeof details === 'object' ? details.window : null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * The `lead-policy-applied` rows, per CTM session id (the id the writer stamps: server/init/04.js's
 * `addSessionDiagnostic(ctmSessionId, ...)`), oldest first. A row whose `created_at` cannot be parsed
 * is dropped — it cannot be ordered against a call — and a `details_json` that is not an object reads
 * as `{ window: null, source: null }`, i.e. `none`. A window is never fabricated from a bad payload.
 */
function loadPolicyRows(telemetry) {
  const bySession = new Map();
  const stmt = telemetry.prepare('select session_id, details_json, created_at from session_diagnostics where event = ?');
  for (const row of stmt.iterate(POLICY_EVENT)) {
    const ms = parseDiagnosticTs(row.created_at);
    if (ms === null) continue;
    let details = null;
    try {
      details = JSON.parse(row.details_json);
    } catch {
      /* expected: a details_json mid-write or not JSON — unreadable, so the row reads as `none` */
      details = null;
    }
    const session = row.session_id === null || row.session_id === undefined ? '' : String(row.session_id);
    if (!bySession.has(session)) bySession.set(session, []);
    bySession.get(session).push({
      ms,
      window: policyWindow(details),
      source: details && typeof details === 'object' && typeof details.source === 'string' ? details.source : null,
    });
  }
  for (const rows of bySession.values()) rows.sort((a, b) => a.ms - b.ms);
  return bySession;
}

/**
 * The bucket of the newest row at or before `tsMs` (`rows` ascending): the recorded window as a
 * string, `unknown` (source 'adopted-unknown': the policy could not be read — NOT the same fact as
 * "no policy"), `none` (a row whose window is null), or `unrecorded` (no row that old).
 */
function policyBucketAt(rows, tsMs) {
  if (!rows || rows.length === 0) return 'unrecorded';
  let newest = null;
  for (const row of rows) {
    if (row.ms > tsMs) break;
    newest = row;
  }
  if (newest === null) return 'unrecorded';
  if (newest.window !== null) return String(newest.window);
  return newest.source === 'adopted-unknown' ? 'unknown' : 'none';
}

/** `{ [role]: { [bucket]: { usd, calls, sessions } } }`, totals per bucket, and the stale list. */
function tablePolicy(usage, maps, policyRows, since, until) {
  const groups = new Map(); // `${role}\u0000${bucket}` -> { role, bucket, usd, calls, sessions:Set }
  const perSession = new Map(); // ctm session id -> { role, usd, lastTs, bucket }
  // The main-thread Claude calls, by the same identity the rest of the census uses: agent_id is ''
  // (not NULL) for a main-thread row, and the model family says Claude. The session is resolved to
  // its CTM id through maps.a2c, because that is the id the diagnostics are keyed by.
  const stmt = usage.prepare(
    "select session_id, ts, cost_micros from usage_calls "
    + "where coalesce(agent_id,'')='' and model like 'claude-%' "
    + "and ts>=strftime('%s',?)*1000 and ts<strftime('%s',?)*1000",
  );
  for (const row of stmt.iterate(since, until)) {
    const sessionId = row.session_id;
    const ctm = maps.a2c.has(sessionId) ? maps.a2c.get(sessionId) : sessionId;
    const role = roleLookup(sessionId, maps);
    const ts = numberOrZero(row.ts);
    const usd = numberOrZero(row.cost_micros) / 1e6;
    const bucket = policyBucketAt(policyRows.get(ctm), ts);

    const key = `${role}\u0000${bucket}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = { role, bucket, usd: 0, calls: 0, sessions: new Set() };
      groups.set(key, entry);
    }
    entry.usd += usd;
    entry.calls += 1;
    entry.sessions.add(ctm);

    const seen = perSession.get(ctm);
    if (!seen) perSession.set(ctm, { role, usd, lastTs: ts, bucket });
    else {
      seen.usd += usd;
      if (ts >= seen.lastTs) {
        seen.lastTs = ts;
        seen.bucket = bucket;
      }
    }
  }

  const by_role = {};
  const rawTotals = new Map(); // bucket -> { usd, calls, sessions }
  for (const entry of groups.values()) {
    if (!by_role[entry.role]) by_role[entry.role] = {};
    by_role[entry.role][entry.bucket] = { usd: pyRound(entry.usd), calls: entry.calls, sessions: entry.sessions.size };
    const total = rawTotals.get(entry.bucket) || { usd: 0, calls: 0, sessions: 0 };
    total.usd += entry.usd;
    total.calls += entry.calls;
    total.sessions += entry.sessions.size;
    rawTotals.set(entry.bucket, total);
  }
  // Session totals are summed over role×bucket cells; a session has exactly one role, so it can never
  // be counted twice inside one bucket.
  const totals = {};
  for (const [bucket, total] of rawTotals) {
    totals[bucket] = { usd: pyRound(total.usd), calls: total.calls, sessions: total.sessions };
  }
  const stale_sessions = [...perSession.entries()]
    .filter(([, seen]) => seen.bucket === 'none' || seen.bucket === 'unrecorded')
    .map(([session, seen]) => ({ session, role: seen.role, usd: pyRound(seen.usd), bucket: seen.bucket }))
    .sort((a, b) => (b.usd - a.usd) || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0))
    .slice(0, 30);
  return { by_role, totals, stale_sessions };
}

/**
 * Table P plus its note, if any.
 *
 * A telemetry db that cannot be used never fails the run: P is omitted and the note explains it. When
 * the file is the DEFAULT path and simply is not there, the document is the earlier one (no `P`
 * key at all — the byte-identity guarantee, and the ordinary state of a box whose writer has not shipped
 * yet) and only the text output carries the note. `--telemetry-db` is the operator naming a file they
 * mean to read, so a db that is missing, unreadable or has no `session_diagnostics` table is reported
 * in `--json` as `P: { omitted: '<reason>' }` instead of being dropped without a word.
 */
function readPolicyCoverage(usage, maps, options, now) {
  if (!fs.existsSync(options.telemetryDb)) {
    const reason = `no telemetry db at ${options.telemetryDb}`;
    return { rows: null, P: options.telemetryDbExplicit ? { omitted: reason } : undefined, note: reason, db: null };
  }
  let db;
  try {
    db = openReadonly(options.telemetryDb);
    // better-sqlite3 opens lazily: a file that is not a database (or that cannot be read) only fails
    // on the first read, so one schema read is what turns "opened" into "usable".
    db.prepare('select 1 from sqlite_master limit 1').get();
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        /* expected: a handle that never opened — there is nothing to release */
      }
    }
    const reason = `telemetry db unreadable: ${(error && error.message) || error}`;
    return { rows: null, P: { omitted: reason }, note: reason, db: null };
  }
  if (!tableExists(db, 'session_diagnostics')) {
    db.close();
    const reason = `no session_diagnostics table in ${options.telemetryDb}`;
    return { rows: null, P: { omitted: reason }, note: reason, db: null };
  }
  const rows = loadPolicyRows(db);
  const P = tablePolicy(usage, maps, rows, options.since, options.until);
  // The deferral list rides table P, ADDED only when a session is actually stuck, so
  // a telemetry db with none of the drift events still prints today's P byte for byte.
  const stuck = deferred.tableDeferred({
    usage,
    maps,
    bySession: deferred.loadDeferredRows(db, { parseTs: parseDiagnosticTs }),
    now,
    pyRound,
    roleLookup,
    numberOrZero,
  });
  if (stuck.length > 0) P.deferred = stuck;
  return { rows, P, note: null, db };
}


// --- output --------------------------------------------------------------------------------------

// Recursively sort object keys so two runs are byte-identical (arrays keep their order).
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function padRight(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function renderText(doc, notes = [], context = {}) {
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const lines = [];
  lines.push('A_daily');
  for (const [date, row] of Object.entries(doc.A_daily)) {
    const parts = Object.entries(row).filter(([k]) => k !== 'total').map(([k, v]) => `${k}=${v}`);
    lines.push(`  ${date}  total=${row.total}  ${parts.join(' ')}`);
  }
  lines.push('B_roles');
  for (const row of doc.B_roles) lines.push(`  ${row.join('  ')}`);
  lines.push('B_tokens');
  for (const [model, t] of Object.entries(doc.B_tokens)) {
    lines.push(`  ${padRight(model, 28)} ${JSON.stringify(t)}`);
  }
  lines.push('C_top');
  for (const row of doc.C_top) lines.push(`  ${row.join('  ')}`);
  lines.push(`files  ${JSON.stringify(doc.files)}`);
  for (const role of Object.keys(doc).filter((k) => k.startsWith('G_'))) {
    const g = doc[role];
    lines.push(`${role}  transcripts=${g.transcripts}  usd_est=${g.usd_est}  compactions=${g.compactions}`);
    lines.push(`  replay  ${JSON.stringify(g.replay)}`);
    lines.push(`  triggers`);
    for (const row of g.triggers) lines.push(`    ${row.join('  ')}`);
    lines.push(`  tools  ${g.tools.map((row) => row.join('=')).join(' ')}`);
    lines.push(`  ctx_bands_pct=${JSON.stringify(g.ctx_bands_pct)} first_ctx_p50=${g.first_ctx_p50} `
      + `peak_p50=${g.peak_p50} peak_max=${g.peak_max} mcp_bg_ack_calls=${g.mcp_bg_ack_calls} `
      + `gaps=${JSON.stringify(g.gaps_lt5_5to60_gt60)} ttl5m_net_usd=${g.ttl5m_net_usd}`);
  }
  // Table P, or its one-line note when there is no usable telemetry db.
  if (doc.P && !doc.P.omitted) {
    lines.push('P_policy');
    lines.push('  by_role');
    for (const [role, buckets] of Object.entries(doc.P.by_role)) {
      for (const [bucket, value] of Object.entries(buckets)) {
        lines.push(`    ${padRight(role, 8)} ${padRight(bucket, 10)} usd=${value.usd} calls=${value.calls} sessions=${value.sessions}`);
      }
    }
    lines.push('  totals');
    for (const [bucket, value] of Object.entries(doc.P.totals)) {
      lines.push(`    ${padRight(bucket, 10)} usd=${value.usd} calls=${value.calls} sessions=${value.sessions}`);
    }
    lines.push('  stale_sessions');
    for (const row of doc.P.stale_sessions) {
      lines.push(`    ${row.session}  role=${row.role} usd=${row.usd} bucket=${row.bucket}`);
    }
    // One line per stuck session, under table P, per the section-6 text spec.
    if (Array.isArray(doc.P.deferred) && doc.P.deferred.length > 0) {
      for (const row of doc.P.deferred) {
        const hours = pyRoundDigits((now - Date.parse(row.first_deferred_at)) / 3600000, 1);
        lines.push(`  stale policy: ${row.session} ${row.title} window ${row.applied_window}→${row.expected_window}, `
          + `deferred ${hours}h by ${row.last_protections.join(', ')}, $${row.usd_since_first_deferral} since`);
      }
    }
  }
  for (const note of notes) lines.push(note);
  // Table L, when --arms-since was given. A verdict needs ARMS_VERDICT_MIN lanes in BOTH
  // arms, so the "no verdict" line reports the smaller arm's lane count (the constant comes from the
  // module that owns table L).
  if (doc.L) {
    lines.push(`L_arms  arms_since=${doc.L.arms_since}  rule=${doc.L.rule}`);
    for (const arm of ['A', 'B']) {
      const row = doc.L[arm];
      lines.push(`  ${arm}  lanes=${row.lanes} usd_per_lane_day=${row.usd_per_lane_day} `
        + `usd_per_landed_job=${row.usd_per_landed_job} reread_ratio=${row.reread_ratio} `
        + `reopen_count=${row.reopen_count} verdict_ready=${row.verdict_ready} `
        + `contaminated=${row.contaminated} contaminated_usd=${row.contaminated_usd} unrecorded=${row.unrecorded}`);
    }
    if (!(doc.L.A.verdict_ready && doc.L.B.verdict_ready)) {
      lines.push(`  insufficient lanes (${Math.min(doc.L.A.lanes, doc.L.B.lanes)} < ${armsApi.ARMS_VERDICT_MIN} per arm); no verdict`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const options = {
    since: null, until: null, dataDir: DEFAULT_DATA_DIR, root: DEFAULT_ROOT, json: false,
    armsSince: null, landingDir: null, telemetryDb: null, telemetryDbExplicit: false, nowMs: null,
    // Table M's two knobs keep their defaults here (its module owns the values): a `--mix` run that
    // passes neither flag uses them, and `mixApi.parseArg` overwrites them when a flag IS given.
    // `hoursGiven` records that `--hours` was passed EXPLICITLY, so `--since` + `--hours`
    // can be refused instead of silently preferring one.
    mix: false, lanes: false, projectsDir: DEFAULT_ROOT, help: false,
    hours: mixApi.MIX_DEFAULT_HOURS, top: mixApi.MIX_DEFAULT_TOP, hoursGiven: false,

  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    // `--help` prints the usage block and exits 0 (before, it was `unknown argument --help`).
    if (arg === '--help') {
      options.help = true;
      return options;
    }
    // A mode's own arguments are parsed by the mode's own module — `--mix`/`--hours`/`--top`
    // by table M, `--lanes` by table M-lanes. A null result means `arg` is not theirs, and the loop
    // below reads the census's own flags. Each returns the number of argv entries it consumed.
    const consumed = mixApi.parseArg(argv, index, options) ?? lanesApi.parseArg(argv, index, options);
    if (consumed !== null) {
      index += consumed;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    // The clock seam. INTERNAL: the tests must read a deferral age as a fixed
    // number instead of racing the wall clock; nothing else needs it.
    if (arg === '--now-ms') {
      const value = argv[index + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (!Number.isFinite(Number(value))) throw new UsageError(`${arg} needs epoch milliseconds, got ${value}`);
      options.nowMs = Number(value);
      continue;
    }
    if (arg === '--since' || arg === '--until' || arg === '--data-dir' || arg === '--root'
      || arg === '--arms-since' || arg === '--landing-dir' || arg === '--telemetry-db'
      || arg === '--projects-dir') {
      const value = argv[index + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--since') {
        // A day (midnight UTC) or an ISO-8601 instant — the same parser `--lanes` and
        // `--mix` read their own window start through.
        options.since = parseSince(value);
      } else if (arg === '--until' || arg === '--arms-since') {
        // Table L's split date and the window's upper bound stay calendar days.
        if (!DATE_RE.test(value)) throw new UsageError(`${arg} needs YYYY-MM-DD, got ${value}`);
        if (arg === '--until') options.until = value;
        else options.armsSince = value;
      } else if (arg === '--data-dir') {
        options.dataDir = value;
      } else if (arg === '--landing-dir') {
        options.landingDir = value;
      } else if (arg === '--telemetry-db') {
        options.telemetryDb = value;
        options.telemetryDbExplicit = true;
      } else if (arg === '--projects-dir') {
        options.projectsDir = value;
      } else {
        options.root = value;
      }
      continue;
    }
    throw new UsageError(`unknown argument ${arg}`);
  }
  // `--mix` (table M) and `--lanes` (table M-lanes) are modes of their own — neither
  // --since nor --until is needed; `--lanes` defaults its own `--since` to 7 days before now.
  if (options.mix || options.lanes) {
    // `--mix` starts its window at `--since` OR `--hours` before now — both would make the
    // window two different things at once, so the run is refused and BOTH flags are named.
    if (options.mix && options.since && options.hoursGiven) {
      throw new UsageError('--mix takes --since or --hours, not both');
    }
    return options;
  }
  if (!options.since) throw new UsageError('--since YYYY-MM-DD is required');
  if (!options.until) throw new UsageError('--until YYYY-MM-DD is required');
  // Resolved AFTER the loop, so the default follows whatever --data-dir ended up being.
  if (!options.telemetryDb) options.telemetryDb = path.join(options.dataDir, 'telemetry.db');
  return options;
}

// Open a DB read-only; on failure re-throw an error whose message NAMES the unreadable file, so the
// CLI's exit-2 diagnostic points at usage.db or core.db rather than a directory.
function openReadonly(file) {
  try {
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new UnreadableError(`cannot open ${file}: ${(error && error.message) || error}`);
  }
}

/** The run's clock: the internal `--now-ms` seam when given, else the wall clock. */
function resolveNow(options) {
  return Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
}

/** `select 1 from sqlite_master` — a core.db predating program_lanes reads as "no lanes". Shared with
 *  tables L (`laneRowsInScope`) and M-lanes, which take it through their injected deps. */
function tableExists(db, name) {
  try {
    return Boolean(db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name));
  } catch {
    /* expected: an unreadable handle — openReadonly() already reported the file itself */
    return false;
  }
}

// --- tables L / M / M-lanes: their own modules ------------------------------------
//
// Tables M (`--mix`) and M-lanes (`--lanes`) live in bin/claude-burn-census-mix.js and
// table L (`--arms-since`) in bin/claude-burn-census-arms.js (this file is at its 1500-line budget).
// Their factories are handed the census's OWN helpers, so each table keeps ONE rate table, ONE
// rounding rule, ONE line reader, ONE clock and ONE session-id map — nothing is re-implemented there,
// exactly as bin/claude-burn-census-deferred.js is handed table P's.

const censusDeps = {
  RATES, openReadonly, UnreadableError, UsageError, tableExists, readLines, numberOrZero, pyRound,
  pyRoundDigits, padRight, canonicalize, resolveNow, loadRoleMaps,
  // `--since` is parsed ONCE, by the census's own `parseSince` (above), whichever mode the
  // run is in; tables M and M-lanes only resolve that parsed value to an instant through `sinceMs`.
  sinceMs,
};
const mixApi = modes.createMixApi(censusDeps);
const lanesApi = modes.createLanesApi(censusDeps);
const armsApi = arms.createArmsApi({
  tableExists, assistantToolBlocks, readLines, numberOrZero, pyRound, pyRoundDigits,
});

async function buildDocument(options) {
  const now = resolveNow(options);
  const usage = openReadonly(path.join(options.dataDir, 'usage.db'));
  let core;
  try {
    core = openReadonly(path.join(options.dataDir, 'core.db'));
  } catch (error) {
    usage.close();
    throw error;
  }
  let policy = { rows: null, P: undefined, note: null, db: null };
  try {
    const maps = loadRoleMaps(core);
    policy = readPolicyCoverage(usage, maps, options, now);
    const doc = {};
    doc.A_daily = tableDaily(usage, maps, options.until);
    const { roles, tokens } = tableRoles(usage, maps, options.since, options.until);
    doc.B_roles = roles;
    doc.B_tokens = tokens;
    doc.C_top = tableTop(usage, maps, options.since, options.until);
    const groups = loadTranscriptGroups(usage, core, maps, options.since, options.until);
    const files = {};
    for (const [role, list] of groups) files[role] = list.length;
    doc.files = files;
    for (const [role, list] of groups) {
      doc[`G_${role}`] = await scanGroup(list, options);
    }
    // Table P: absent entirely when the default telemetry db is simply not there, so a box
    // whose writer has not shipped yet still prints the earlier document.
    if (policy.P !== undefined) doc.P = policy.P;
    // Table L exists only with --arms-since: the flag is the operator's statement that the split
    // is live, so without it the document is exactly the pre-split one.
    if (options.armsSince) doc.L = await armsApi.tableArms(usage, core, maps, options, policy.rows);
    return { doc, notes: policy.note ? [`P_policy  omitted: ${policy.note}`] : [], now };
  } finally {
    if (policy.db) policy.db.close();
    core.close();
    usage.close();
  }
}

async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`${error.message}\n`);
    return 1;
  }

  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }

  // Tables M and M-lanes are modes of their own (`--mix`, `--lanes`) — neither --since nor
  // --until is needed, and each mode lives with its own table's code in bin/claude-burn-census-mix.js.
  if (options.mix) return mixApi.runMode(options, { stdout, stderr });
  if (options.lanes) return lanesApi.runMode(options, { stdout, stderr });

  let rootStat;
  try {
    fs.accessSync(options.root, fs.constants.R_OK);
    rootStat = fs.statSync(options.root);
  } catch (error) {
    stderr.write(`--root is unreadable: ${options.root} (${error.code || error.message})\n`);
    return 2;
  }
  if (!rootStat.isDirectory()) {
    stderr.write(`--root is not a directory: ${options.root}\n`);
    return 2;
  }

  let built;
  try {
    built = await buildDocument(options);
  } catch (error) {
    if (error instanceof UnreadableError) {
      stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const { doc, notes, now } = built;
  stdout.write(options.json ? `${JSON.stringify(canonicalize(doc), null, 2)}\n` : renderText(doc, notes, { now }));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`${(error && error.stack) || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  parseArgs,
  // `--since`'s one parser and its epoch-ms resolution, for the tests and the sibling modules.
  parseSince,
  sinceMs,
  canonicalize,
  renderText,
  renderMixText: mixApi.renderMixText,
  buildMixDocument: mixApi.buildMixDocument,
  mixCategory: mixApi.mixCategory,
  mixTrigger: mixApi.mixTrigger,
  modelFamily,
  roleLookup,
  segmentTrigger,
  taskNotificationClass,
  toolName,
  callCost,
  replayForGroup,
  pyRound,
  // Table L's names, re-exported from the module that owns the table, so every name the
  // census exposed before the split is still here.
  armForTicket: armsApi.armForTicket,
  resolveLandingDir: armsApi.resolveLandingDir,
  parseDiagnosticTs,
  policyWindow,
  policyBucketAt,
  lanePolicyVerdict: armsApi.lanePolicyVerdict,
  ARM_WINDOWS: armsApi.ARM_WINDOWS,
  POLICY_EVENT,
  EDGES,
  RATES,
  POST_COMPACT_TOKENS,
  SUMMARY_OUTPUT_TOKENS,
  REREAD_CALLS: armsApi.REREAD_CALLS,
  ARMS_VERDICT_MIN: armsApi.ARMS_VERDICT_MIN,
  MIX_DEFAULT_HOURS: mixApi.MIX_DEFAULT_HOURS,
  MIX_DEFAULT_TOP: mixApi.MIX_DEFAULT_TOP,
};

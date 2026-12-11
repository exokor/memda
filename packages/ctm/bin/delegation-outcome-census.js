#!/usr/bin/env node
'use strict';

// The read-only DELEGATION OUTCOME census. It answers "which worker identity is worth
// delegating to, and did the launch pay off?" from the records that already exist today,
// and freezes the baseline this tool moves. It is the sibling of bin/lead-wait-census.js
// (the lead-side census) and deliberately reuses its two load-bearing reads rather than
// forking them:
//
//   * readWorkerIndex(coreDb)  -- the authoritative lead/worker split (a worker's provider
//     thread ids, its lane, and the set of LEAD provider sessions). Reused VERBATIM.
//   * readLeadCalls(usageDb, args, index) -- the lead calls of the window, with the same
//     "not a worker, not a sub-agent thread" membership rule. Reused VERBATIM; T5 asks
//     WHICH lead sessions are leads through it and adds only the prompt grouping.
//
// READ-ONLY. Every database is opened with `{ readOnly: true }` and never written; the
// landing jobs are read with fs.readFileSync and never mutated. The only file this tool may
// ever write is the optional `--json <file>`. Output is aggregates only -- counts, dollars,
// percentiles, route/model/profile labels -- never a session id, a uuid, an absolute path,
// a prompt preview or any other free text. (usage_prompts.preview is NEVER selected: it is
// the one column in the ledger that can hold prompt text.)
//
// CLASS PROXY. No task descriptor exists on disk yet, so `task_class` is
// `launch_json.task.class` when a task card has written it and the worker PROFILE otherwise:
// `implementation` -> `implement`, `review` -> `explore`. T4 prints its label table anyway
// so later work only has to fill it in.
//
// usage:
//   node bin/delegation-outcome-census.js --since <ISO> --until <ISO>
//        [--json [<file>]] [--data-dir <dir>] [--landing-dir <dir>] [--brain-db <file>]
//        [--candidates-since <ISO|sqlite-text>] [--fail-on-empty-candidates]
//
// T1 launches by (agent, route, model, profile, task_class)
// T2 worker $ per launch p50/p90/mean, calls, context, per (agent, model, profile)
// T3 terminal status + failure class + resume depth, per (agent, model, profile)
// T4 labels (accepted/reworked/redone/failed/unmeasured) per (route, model, class), plus
//    the window's lead landing jobs (the per-worker landing join needs session_edit_paths
//    and git; the census reports only what the jobs dir says)
// T5 lead $ per delegating prompt and workers per prompt, per lead agent
// T6 route decisions by `source` from `delegate_route_decisions` (brain DB), when it exists
// T7 identities seen in T1 that have no `usage_tariff_snapshots` row
//
// A second read-only group adds four more tables -- the numbers the grader/routing question is
// decided on:
// T8  grader $ by ledger feature (model_usage_ledger)
// T9  agreement: Opus grade vs label, and (schema >= v4) program verdict vs label / vs grade
// T10 report_chars p10/p50/p90 over measured rows and over every non-null delegate row -- the p10
//     is what copies into REPORT_MIN_CHARS
// T11 route decisions: total, by source, and how many carry `candidates: []`.
//     `--fail-on-empty-candidates` makes a daily run exit 2 while the inputs are still empty and
//     at least one measured row exists in the window; the flag is OFF by default so today's runs
//     are unchanged until the lead turns it on.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { getDataDir } = require('../lib/data-dir');
const { readWorkerIndex, readLeadCalls, percentile } = require('./lead-wait-census');

const MICROS_PER_USD = 1e6;
// Every column the census reads from core.db's worker_sessions. `generation`, `terminal_at`,
// `terminal_status`, `failure_json`, `launch_json` and `runtime_json` are all added by
// migrations, so a core.db predating one is read with NULL in its place rather than failing.
const WORKER_COLUMNS = [
  'ctm_session_id', 'parent_ctm_session_id', 'agent', 'route_alias', 'model', 'created_at',
  'terminal_at', 'terminal_status', 'failure_json', 'generation', 'launch_json', 'runtime_json',
];
// The profile -> class proxy ("class proxy = profile until task-class rows exist").
const PROFILE_CLASS = Object.freeze({ implementation: 'implement', review: 'explore' });
const LABELS = Object.freeze(['accepted', 'reworked', 'redone', 'failed', 'unmeasured']);

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/delegation-outcome-census.js --since <ISO> --until <ISO> [--json [<file>]] [--data-dir <dir>] [--landing-dir <dir>] [--brain-db <file>] [--candidates-since <ISO|sqlite-text>] [--fail-on-empty-candidates]',
    '  --since <ISO>       window start, inclusive (2026-10-03T00:00:00Z)',
    '  --until <ISO>       window end, exclusive',
    '  --json [<file>]     write the same numbers as JSON; with no <file> the JSON goes to stdout',
    '                      (the only file this tool may write)',
    '  --data-dir <dir>    directory holding core.db and usage.db (default: the CTM data dir)',
    '  --landing-dir <dir> directory of landing job JSON files (default: <git-common-dir>/landing/jobs)',
    '  --brain-db <file>   Memda brain.db, read only (T4 labels, T6-T11); alias: --brain <file>',
    '  --candidates-since <ISO|sqlite-text>  count T11 empty-candidate decisions at/after this moment',
    '  --fail-on-empty-candidates            exit 2 while T11 finds empty inputs and a measured row',
    '',
    'T1 launches by (agent, route, model, profile, task_class)   T2 worker $ per launch, calls, context',
    'T3 terminal status / failure class / resume depth           T4 labels per (route, model, class)',
    'T5 lead $ per delegating prompt, workers per prompt         T6 route decisions by source',
    'T7 identities without a tariff row                          T8 grader $ by ledger feature',
    "T9 grade/verdict vs label agreement                         T10 report_chars p10/p50/p90",
    'T11 route-decision empty candidates                         -- read-only; no uuid/path/prompt text',
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = {
    since: null, until: null, json: null, dataDir: null, landingDir: null, brainDb: null,
    candidatesSince: null, failOnEmptyCandidates: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--fail-on-empty-candidates') { parsed.failOnEmptyCandidates = true; continue; }
    if (arg === '--json') {
      // `--json <file>` writes the JSON to that file; a bare `--json` sends it to stdout instead,
      // so the document can be piped (`--json | head -c 4000`) without a temp file.
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) { parsed.json = true; continue; }
      parsed.json = value;
      i += 1;
      continue;
    }
    if (['--since', '--until', '--data-dir', '--landing-dir', '--brain-db', '--brain', '--candidates-since'].includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--since') parsed.since = value;
      else if (arg === '--until') parsed.until = value;
      else if (arg === '--data-dir') parsed.dataDir = value;
      else if (arg === '--landing-dir') parsed.landingDir = value;
      else if (arg === '--brain-db' || arg === '--brain') parsed.brainDb = value;
      else parsed.candidatesSince = value;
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
  if (!(parsed.w0 < parsed.w1)) throw new UsageError('--since must be earlier than --until');
  // `--candidates-since` accepts the same two spellings the ledger stores: an ISO instant, or the
  // sqlite TEXT form ('YYYY-MM-DD HH:MM:SS', UTC). parseTime() normalizes both.
  if (parsed.candidatesSince !== null) {
    const since = parseTime(parsed.candidatesSince);
    if (since === null) throw new UsageError(`--candidates-since must be an ISO timestamp or sqlite UTC text, got ${parsed.candidatesSince}`);
    parsed.candidatesSinceMs = since;
  }
  return parsed;
}

/** The one data directory this tool reads: `--data-dir`, else the CTM data dir. */
function resolveDataDir(dataDir) {
  return dataDir ? path.resolve(dataDir) : path.resolve(getDataDir());
}

function openReadOnlyDb(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
}

/** The landing jobs directory: `--landing-dir`, else `<git-common-dir>/landing/jobs`. */
function resolveLandingDir(landingDir, cwd) {
  if (landingDir) return path.resolve(landingDir);
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!common) return null;
    const abs = path.isAbsolute(common) ? common : path.resolve(cwd, common);
    return path.join(abs, 'landing', 'jobs');
  } catch {
    return null; /* expected: not a git checkout (or git absent) -> no landing jobs to read */
  }
}

/* ------------------------------------------------------------------ *
 * small reads / parsers
 * ------------------------------------------------------------------ */

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; } /* expected: a column the census must tolerate being empty/garbage */
}

/** Epoch ms from a sqlite TEXT timestamp ('YYYY-MM-DD HH:MM:SS' UTC, or an ISO string), or null. */
function parseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? (value < 1e12 ? value * 1000 : value) : null;
  const text = String(value).trim();
  if (!text) return null;
  const normalized = text.includes('T') ? text : `${text.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function str(value) { return value === null || value === undefined ? '' : String(value); }
function microsToUsd(micros) { return micros / MICROS_PER_USD; }
function mean(values) { return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null; }
function sortedNums(values) { return [...values].sort((a, b) => a - b); }
function round(value, digits) { return value === null || value === undefined ? null : Number(value.toFixed(digits)); }

function hasTable(db, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false; /* expected: an unreadable/absent database file in the fallback chain */
  }
}

function tableColumns(db, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return new Set();
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => String(row.name)));
  } catch {
    return new Set(); /* expected: an unreadable/absent database file in the fallback chain */
  }
}

/** The task class of one worker: `launch_json.task.class`, else the profile proxy. */
function classOf(launch, profile) {
  const task = launch && typeof launch === 'object' ? launch.task : null;
  const explicit = task && typeof task === 'object' ? task.class : null;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  return PROFILE_CLASS[profile] || profile || 'unknown';
}

/* ------------------------------------------------------------------ *
 * launches (T1..T4) — core worker_sessions x the usage ledger
 * ------------------------------------------------------------------ */

/**
 * The worker launches of the window.
 *
 * Identity comes from core.db's `worker_sessions`; the LAUNCH EDGE comes from the usage
 * ledger's `usage_delegations` (a Codex lead's provider session id is a Codex thread id with
 * no core row at all, so the ledger is the only place that join survives). A worker is in the
 * window when it has a delegation edge in the window or, with no edge at all, when its own
 * `created_at` falls inside it.
 *
 * The worker's PROVIDER SESSION ID — the ledger key its calls are stored under — is
 * `runtime_json.providerThreadId` when the row carries one (Codex workers), else the worker's
 * own ctm_session_id (Claude/dsh workers). This is exactly the pair bin/lead-wait-census.js
 * readWorkerIndex keys on.
 */
function readLaunches(coreDb, usageDb, args) {
  const cols = tableColumns(coreDb, 'worker_sessions');
  const workers = new Map();
  if (cols.size) {
    const select = WORKER_COLUMNS.map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
    for (const row of coreDb.prepare(`SELECT ${select} FROM worker_sessions`).iterate()) {
      const ctmSessionId = str(row.ctm_session_id);
      if (!ctmSessionId) continue;
      const runtime = parseJson(row.runtime_json) || {};
      const launch = parseJson(row.launch_json) || {};
      const profile = str(launch.workerProfile);
      const providerThreadId = runtime.providerThreadId === undefined || runtime.providerThreadId === null ? '' : String(runtime.providerThreadId);
      workers.set(ctmSessionId, {
        ctmSessionId,
        leadSessionId: str(row.parent_ctm_session_id) || null,
        agent: str(row.agent) || 'unknown',
        route: str(row.route_alias),
        model: str(row.model),
        profile,
        taskClass: classOf(launch, profile),
        generation: Number(row.generation) || 1,
        createdAt: parseTime(row.created_at),
        terminalAt: parseTime(row.terminal_at),
        terminalStatus: str(row.terminal_status),
        failure: parseJson(row.failure_json),
        providerSessionId: providerThreadId || ctmSessionId,
        edges: [],
      });
    }
  }

  const edges = new Map();
  if (hasTable(usageDb, 'usage_delegations')) {
    const statement = usageDb.prepare(`SELECT session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts
      FROM usage_delegations WHERE ts >= ? AND ts < ? ORDER BY ts`);
    for (const row of statement.iterate(args.w0, args.w1)) {
      const workerId = str(row.worker_ctm_session_id);
      if (!workerId) continue;
      if (!edges.has(workerId)) edges.set(workerId, []);
      edges.get(workerId).push({
        leadSessionId: str(row.session_id),
        promptId: row.prompt_id === null || row.prompt_id === undefined ? null : String(row.prompt_id),
        generation: Number(row.generation) || 1,
        tool: str(row.tool),
        ts: Number(row.ts),
      });
    }
  }

  const launches = [];
  for (const worker of workers.values()) {
    worker.edges = edges.get(worker.ctmSessionId) || [];
    const createdInWindow = worker.createdAt !== null && worker.createdAt >= args.w0 && worker.createdAt < args.w1;
    if (!worker.edges.length && !createdInWindow) continue;
    if (!worker.leadSessionId && worker.edges.length) worker.leadSessionId = worker.edges[0].leadSessionId || null;
    if (worker.edges.length) worker.generation = Math.max(worker.generation, ...worker.edges.map((edge) => edge.generation));
    launches.push(worker);
  }
  // A launch the ledger knows and core.db does not (an edge whose worker row is missing):
  // counted with an unknown identity rather than dropped, so the two sides can never silently
  // disagree about how many launches happened. No identity is invented for it.
  for (const [workerId, list] of edges) {
    if (workers.has(workerId)) continue;
    launches.push({
      ctmSessionId: workerId, leadSessionId: list[0].leadSessionId || null, agent: 'unknown', route: '', model: '',
      profile: '', taskClass: 'unknown', generation: Math.max(1, ...list.map((edge) => edge.generation)),
      createdAt: null, terminalAt: null, terminalStatus: '', failure: null, providerSessionId: workerId, edges: list,
    });
  }
  launches.sort((a, b) => String(a.ctmSessionId).localeCompare(String(b.ctmSessionId)));
  return launches;
}

/** The usage_calls rows of the given provider sessions, with the token columns T2 reads. */
function readWorkerCalls(usageDb, providerSessionIds) {
  const bySession = new Map();
  const ids = [...new Set(providerSessionIds.filter(Boolean))];
  if (!ids.length || !hasTable(usageDb, 'usage_calls')) return bySession;
  const statement = usageDb.prepare(`SELECT session_id, cost_micros, input, output, cache_read, cache_write_5m, cache_write_1h, reasoning
    FROM usage_calls WHERE session_id IN (SELECT value FROM json_each(?))`);
  for (const row of statement.iterate(JSON.stringify(ids))) {
    const sessionId = str(row.session_id);
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    // "context" is the whole prompt+completion footprint of one call, the same sum the
    // companion report calls "ctx / call": prompt, cache reads/writes, reasoning, output.
    const context = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning']
      .reduce((sum, key) => sum + (Number(row[key]) || 0), 0);
    bySession.get(sessionId).push({ costMicros: Number(row.cost_micros) || 0, context });
  }
  return bySession;
}

/* ------------------------------------------------------------------ *
 * T1..T4 aggregations
 * ------------------------------------------------------------------ */

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

/** T1: launches by (agent, route, model, profile, task_class). */
function table1(launches) {
  const rows = [];
  for (const [key, group] of groupBy(launches, (l) => [l.agent, l.route, l.model, l.profile, l.taskClass].join('\u0000'))) {
    const [agent, route, model, profile, taskClass] = key.split('\u0000');
    rows.push({ agent, route, model, profile, task_class: taskClass, launches: group.length });
  }
  rows.sort((a, b) => b.launches - a.launches || a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));
  return rows;
}

/** T2: worker $ per launch p50/p90/mean, calls p50, context p50, per (agent, model, profile). */
function table2(launches, callsBySession) {
  const rows = [];
  for (const [, group] of groupBy(launches, (l) => [l.agent, l.model, l.profile].join('\u0000'))) {
    const first = group[0];
    const perLaunchUsd = [];
    const perLaunchCalls = [];
    const contexts = [];
    let usdMicros = 0;
    for (const worker of group) {
      const calls = callsBySession.get(worker.providerSessionId) || [];
      const micros = calls.reduce((sum, call) => sum + call.costMicros, 0);
      usdMicros += micros;
      perLaunchUsd.push(microsToUsd(micros));
      perLaunchCalls.push(calls.length);
      for (const call of calls) contexts.push(call.context);
    }
    const sortedUsd = sortedNums(perLaunchUsd);
    const sortedCalls = sortedNums(perLaunchCalls);
    const sortedCtx = sortedNums(contexts);
    rows.push({
      agent: first.agent,
      model: first.model,
      profile: first.profile,
      n: group.length,
      usd_micros: usdMicros,
      usd_p50: round(percentile(sortedUsd, 0.5), 6),
      usd_p90: round(percentile(sortedUsd, 0.9), 6),
      usd_mean: round(mean(perLaunchUsd), 6),
      calls_p50: percentile(sortedCalls, 0.5),
      ctx_p50_per_call: percentile(sortedCtx, 0.5),
    });
  }
  rows.sort((a, b) => b.n - a.n || a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));
  return rows;
}

/** T3: terminal status + failure class + resume depth, per (agent, model, profile). */
function table3(launches) {
  const rows = [];
  for (const [, group] of groupBy(launches, (l) => [l.agent, l.model, l.profile].join('\u0000'))) {
    const first = group[0];
    const terminal = new Map();
    const failures = new Map();
    const depth = new Map();
    for (const worker of group) {
      const status = worker.terminalStatus || '(open)';
      terminal.set(status, (terminal.get(status) || 0) + 1);
      const failure = failureClassOf(worker.failure);
      if (failure) failures.set(failure, (failures.get(failure) || 0) + 1);
      const generation = `g${Math.max(1, worker.generation)}`;
      depth.set(generation, (depth.get(generation) || 0) + 1);
    }
    rows.push({
      agent: first.agent,
      model: first.model,
      profile: first.profile,
      n: group.length,
      terminal: Object.fromEntries([...terminal].sort()),
      failure_class: Object.fromEntries([...failures].sort()),
      resume_depth: Object.fromEntries([...depth].sort()),
    });
  }
  rows.sort((a, b) => b.n - a.n || a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));
  return rows;
}

/** The label key of one failure_json blob: its `class` or, failing that, its `code`. */
function failureClassOf(failure) {
  if (!failure || typeof failure !== 'object') return '';
  const value = failure.class !== undefined ? failure.class : failure.code;
  return value === undefined || value === null || value === '' ? '' : String(value);
}

/**
 * T4: the label table, per (route, model, class).
 *
 * Until the label writer lands every row is `unmeasured`, except the two rules the raw records already
 * decide: `failed` when the worker's terminal status IS failed, and `reworked` when it
 * reached generation >= 2 and did not fail. `accepted`/`redone` need the lead-edit overlap
 * the label writer computes, so they stay 0 here and the table is printed anyway.
 */
function labelOf(worker) {
  if (worker.terminalStatus === 'failed') return 'failed';
  if (Math.max(1, worker.generation) >= 2) return 'reworked';
  return 'unmeasured';
}

// When a Memda brain is reachable and its
// helper_outcomes table already carries kind='delegate' rows, those rows hold the REAL outcome label
// (and the `landed` bit) — a far better source than the profile proxy labelOf() below, which can
// only ever decide failed/reworked/unmeasured. Returns worker_id -> { label, landed }, or null so
// the caller falls back to the worker_sessions proxy.
function readDelegateLabels(brainDb) {
  if (!brainDb || !hasTable(brainDb, 'helper_outcomes')) return null;
  const columns = tableColumns(brainDb, 'helper_outcomes');
  if (!columns.has('worker_id') || !columns.has('label')) return null;
  const landedColumn = columns.has('landed') ? 'landed' : 'NULL AS landed';
  const labels = new Map();
  try {
    for (const row of brainDb.prepare(
      `SELECT worker_id, label, ${landedColumn} FROM helper_outcomes WHERE kind = 'delegate' AND worker_id IS NOT NULL AND worker_id <> ''`,
    ).iterate()) {
      const id = str(row.worker_id);
      if (!id) continue;
      labels.set(id, {
        label: row.label === null || row.label === undefined ? null : String(row.label),
        landed: row.landed === null || row.landed === undefined ? null : (Number(row.landed) ? 1 : 0),
      });
    }
  } catch {
    return null; /* expected: a legacy helper_outcomes without the v3 columns is not a label source */
  }
  return labels.size ? labels : null;
}

// A stored delegate label, coerced to the five T4 buckets (an unknown/`open` value is unmeasured).
function storedLabelOf(labels, worker) {
  const entry = labels && labels.get(worker.ctmSessionId);
  const label = entry && typeof entry.label === 'string' ? entry.label : '';
  return LABELS.includes(label) ? label : 'unmeasured';
}

function table4(launches, labels = null) {
  const rows = [];
  for (const [, group] of groupBy(launches, (l) => [l.route, l.model, l.taskClass].join('\u0000'))) {
    const first = group[0];
    const counts = Object.fromEntries(LABELS.map((label) => [label, 0]));
    let landed = 0;
    for (const worker of group) {
      counts[labels ? storedLabelOf(labels, worker) : labelOf(worker)] += 1;
      if (labels && labels.get(worker.ctmSessionId) && labels.get(worker.ctmSessionId).landed === 1) landed += 1;
    }
    rows.push({ route: first.route, model: first.model, task_class: first.taskClass, n: group.length, landed, ...counts });
  }
  rows.sort((a, b) => b.n - a.n || a.route.localeCompare(b.route) || a.model.localeCompare(b.model));
  return rows;
}

/* ------------------------------------------------------------------ *
 * T5 — the lead side of a delegation
 * ------------------------------------------------------------------ */

/**
 * T5: lead $ per delegating prompt, and workers per prompt, per lead agent.
 *
 * The lead/worker split is readLeadCalls()' (reused, never copied); this function adds only
 * the prompt grouping: lead calls are grouped by (session_id, prompt_id) and delegation edges
 * by the prompt they ran under. A prompt counts only when at least one worker was launched
 * from it ("lead prompts that delegated at least once"). `usage_prompts` is
 * joined for the prompt's own existence/timestamp — its `preview` column is never selected.
 */
function table5(usageDb, args, index) {
  const calls = readLeadCalls(usageDb, args, index);
  const providerBySession = new Map();
  for (const call of calls) if (!providerBySession.has(call.sessionId)) providerBySession.set(call.sessionId, call.provider);
  const leadSessionIds = new Set(calls.map((call) => call.sessionId));

  const promptKeys = new Set();
  if (hasTable(usageDb, 'usage_prompts')) {
    const statement = usageDb.prepare('SELECT session_id, prompt_id, ts FROM usage_prompts WHERE ts >= ? AND ts < ?');
    for (const row of statement.iterate(args.w0, args.w1)) {
      promptKeys.add(`${str(row.session_id)}\u0000${str(row.prompt_id)}`);
    }
  }

  const leadMicrosByPrompt = new Map();
  if (hasTable(usageDb, 'usage_calls')) {
    const statement = usageDb.prepare(`SELECT session_id, prompt_id, cost_micros FROM usage_calls WHERE ts >= ? AND ts < ? AND agent_id = ''`);
    for (const row of statement.iterate(args.w0, args.w1)) {
      const sessionId = str(row.session_id);
      if (!leadSessionIds.has(sessionId)) continue;
      const promptId = row.prompt_id === null || row.prompt_id === undefined ? '' : String(row.prompt_id);
      const key = `${sessionId}\u0000${promptId}`;
      leadMicrosByPrompt.set(key, (leadMicrosByPrompt.get(key) || 0) + (Number(row.cost_micros) || 0));
    }
  }

  const workersByPrompt = new Map();
  if (hasTable(usageDb, 'usage_delegations')) {
    const statement = usageDb.prepare('SELECT session_id, prompt_id, worker_ctm_session_id FROM usage_delegations WHERE ts >= ? AND ts < ?');
    for (const row of statement.iterate(args.w0, args.w1)) {
      const sessionId = str(row.session_id);
      if (!leadSessionIds.has(sessionId)) continue;
      const promptId = row.prompt_id === null || row.prompt_id === undefined ? '' : String(row.prompt_id);
      const key = `${sessionId}\u0000${promptId}`;
      if (!promptKeys.has(key)) continue;
      if (!workersByPrompt.has(key)) workersByPrompt.set(key, new Set());
      const workerId = str(row.worker_ctm_session_id);
      if (workerId) workersByPrompt.get(key).add(workerId);
    }
  }

  const perAgent = new Map();
  for (const [key, workers] of workersByPrompt) {
    const [sessionId] = key.split('\u0000');
    const agent = providerBySession.get(sessionId) || 'unknown';
    if (!perAgent.has(agent)) perAgent.set(agent, { prompts: 0, leadUsd: [], workersPerPrompt: [] });
    const entry = perAgent.get(agent);
    entry.prompts += 1;
    entry.leadUsd.push(microsToUsd(leadMicrosByPrompt.get(key) || 0));
    entry.workersPerPrompt.push(workers.size);
  }
  const rows = [];
  for (const [agent, entry] of perAgent) {
    const usd = sortedNums(entry.leadUsd);
    const perPrompt = sortedNums(entry.workersPerPrompt);
    rows.push({
      lead_agent: agent,
      delegating_prompts: entry.prompts,
      lead_usd_p50: round(percentile(usd, 0.5), 6),
      lead_usd_p90: round(percentile(usd, 0.9), 6),
      workers_per_prompt_p50: percentile(perPrompt, 0.5),
      workers_per_prompt_p90: percentile(perPrompt, 0.9),
    });
  }
  rows.sort((a, b) => b.delegating_prompts - a.delegating_prompts || a.lead_agent.localeCompare(b.lead_agent));
  return rows;
}

/* ------------------------------------------------------------------ *
 * T4b landing jobs / T6 decisions / T7 tariff
 * ------------------------------------------------------------------ */

function readLandingJobs(dir) {
  if (!dir) return [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; } /* expected: no landing jobs dir yet */
  const jobs = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let job = null;
    try { job = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; } /* expected: a job file being written / not JSON */
    if (job && typeof job === 'object') jobs.push(job);
  }
  return jobs;
}

/** The newest moment a job's own timestamps record, for the window test. */
function jobTime(job) {
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  for (const key of ['landed', 'completed', 'started', 'queued']) {
    const parsed = parseTime(timestamps[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function landingSummary(jobs, args) {
  let total = 0;
  let landed = 0;
  for (const job of jobs) {
    const ts = jobTime(job);
    if (ts !== null && (ts < args.w0 || ts >= args.w1)) continue;
    total += 1;
    if (str(job.state) === 'landed') landed += 1;
  }
  return { jobs: total, landed };
}

/** T6: `delegate_route_decisions` by `source` (null when the brain DB has no such table). */
function table6(brainDb, args) {
  if (!brainDb || !hasTable(brainDb, 'delegate_route_decisions')) return null;
  const counts = new Map();
  for (const row of brainDb.prepare('SELECT source, created_at FROM delegate_route_decisions').iterate()) {
    const ts = parseTime(row.created_at);
    if (ts !== null && (ts < args.w0 || ts >= args.w1)) continue;
    const source = str(row.source) || 'unknown';
    counts.set(source, (counts.get(source) || 0) + 1);
  }
  return Object.fromEntries([...counts].sort());
}

/* ------------------------------------------------------------------ *
 * T8..T11 — the grader-cost / agreement / report_chars / empty-candidates tables
 * (the grader-spend measurement).
 * Every one of these is a pure read of the brain DB. Aggregates only: feature and model names,
 * statuses, labels and counts -- never a row id, a session id, a path or any free text.
 * ------------------------------------------------------------------ */

// The two ledger features that record an LLM grade. The grader $ question is about these.
const GRADE_FEATURES = Object.freeze(['delegate-outcome-grade', 'explore-handoff-grade']);
// The four label buckets counted as MEASURED. `unmeasured` and a null (open) label are not.
const MEASURED_LABELS = Object.freeze(['accepted', 'reworked', 'redone', 'failed']);

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Nearest-rank percentile over an ASCENDING-sorted numeric array: the value at index
 * `ceil(p * n) - 1`, clamped into the array. For n = 10 that
 * is element 0 at p10, element 4 at p50 and element 8 at p90.
 */
function nearestRank(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function statsOf(values) {
  const sorted = sortedNums(values);
  return { n: sorted.length, p10: nearestRank(sorted, 0.1), p50: nearestRank(sorted, 0.5), p90: nearestRank(sorted, 0.9) };
}

/**
 * T8: grader spend by ledger feature.
 *
 * `model_usage_ledger` carries no `prompt_tokens`/`model` column: the cost columns are
 * `input_tokens`/`output_tokens`/`cost_usd`/`latency_ms`. The table is NOT windowed here -- the
 * query has no time filter, and the point is the whole lifetime spend of the two grade features.
 * `escalated` counts rows whose metadata says `{"escalated":1}` (0 today).
 * Null when the brain DB has no ledger table.
 */
function tableGraderCost(brainDb) {
  if (!brainDb || !hasTable(brainDb, 'model_usage_ledger')) return null;
  const cols = tableColumns(brainDb, 'model_usage_ledger');
  if (!cols.has('feature')) return null;
  const select = ['feature', 'model_id', 'input_tokens', 'output_tokens', 'latency_ms', 'status', 'cost_usd', 'metadata']
    .map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
  const groups = new Map();
  const statement = brainDb.prepare(`SELECT ${select} FROM model_usage_ledger WHERE feature IN (SELECT value FROM json_each(?))`);
  for (const row of statement.iterate(JSON.stringify(GRADE_FEATURES))) {
    const feature = str(row.feature);
    if (!groups.has(feature)) {
      groups.set(feature, { feature, models: new Set(), calls: 0, usd: 0, input: [], output: [], latency: [], status: new Map(), escalated: 0 });
    }
    const group = groups.get(feature);
    group.calls += 1;
    const model = str(row.model_id);
    if (model) group.models.add(model);
    group.usd += Number(row.cost_usd) || 0;
    group.input.push(numberOrNull(row.input_tokens));
    group.output.push(numberOrNull(row.output_tokens));
    group.latency.push(numberOrNull(row.latency_ms));
    const status = str(row.status) || 'unknown';
    group.status.set(status, (group.status.get(status) || 0) + 1);
    const metadata = parseJson(row.metadata);
    if (metadata && Number(metadata.escalated) === 1) group.escalated += 1;
  }
  const meanOf = (values) => mean(values.filter((value) => value !== null));
  const rows = [];
  for (const group of groups.values()) {
    rows.push({
      feature: group.feature,
      model_id: [...group.models].sort(),
      calls: group.calls,
      cost_usd_sum: round(group.usd, 4),
      cost_usd_avg: round(group.calls ? group.usd / group.calls : null, 4),
      input_tokens_avg: round(meanOf(group.input), 1),
      output_tokens_avg: round(meanOf(group.output), 1),
      latency_ms_avg: round(meanOf(group.latency), 1),
      status: Object.fromEntries([...group.status].sort()),
      escalated: group.escalated,
    });
  }
  rows.sort((a, b) => b.calls - a.calls || a.feature.localeCompare(b.feature));
  return rows;
}

/** `{ n, agree, ratio }`, or null when there is nothing to agree about. */
function agreementOf(counts) {
  return counts ? { n: counts.n, agree: counts.agree, ratio: counts.n ? round(counts.agree / counts.n, 4) : null } : null;
}

/**
 * T9: does the LLM judge agree with the label (and, under schema >= v4, with the program verdict)?
 *
 * The positive LABEL side is `label = 'accepted'` OR `facts_json.landing.landed = 1`; the positive
 * JUDGE side is `grade_json.sufficient = 1` (Opus) / `verdict_json.verdict = 'pass'` (program).
 * Only rows whose label is one of the four MEASURED buckets carry a decidable label, so they are
 * the denominator of grade_vs_label. Windowed like T6 (the census window).
 * `verdict_json` is a schema-v4 column: when the brain predates it the two verdict tables
 * are `null` and the caller prints `n/a (schema < v4)`.
 */
function tableAgreement(brainDb, args) {
  const empty = { grade_vs_label: null, verdict_vs_label: null, verdict_vs_grade: null, verdict_column: false };
  if (!brainDb || !hasTable(brainDb, 'helper_outcomes')) return empty;
  const cols = tableColumns(brainDb, 'helper_outcomes');
  if (!cols.has('label') || !cols.has('grade_json') || !cols.has('facts_json')) return empty;
  const verdictColumn = cols.has('verdict_json');
  // The three extracted fields come through SQLite's json_extract, as the query
  // spells them: a JSON `true`/`false` becomes the integer 1/0 (a JS JSON.parse would hand back a
  // boolean, and the grade files on disk store booleans), and an unknown path becomes NULL.
  const verdictExpr = verdictColumn ? "json_extract(verdict_json, '$.verdict')" : 'NULL';
  const createdExpr = cols.has('created_at') ? 'created_at' : 'NULL AS created_at';
  const gradeCounts = { n: 0, agree: 0 };
  const verdictVsLabel = verdictColumn ? { n: 0, agree: 0 } : null;
  const verdictVsGrade = verdictColumn ? { n: 0, agree: 0 } : null;
  const statement = brainDb.prepare(`SELECT label,
      json_extract(grade_json, '$.sufficient') AS sufficient,
      json_extract(facts_json, '$.landing.landed') AS landed,
      ${verdictExpr} AS verdict,
      ${createdExpr}
    FROM helper_outcomes WHERE kind = 'delegate'`);
  for (const row of statement.iterate()) {
    const ts = parseTime(row.created_at);
    if (ts !== null && (ts < args.w0 || ts >= args.w1)) continue;
    const label = str(row.label);
    const landed = row.landed === 1;
    const labelPositive = label === 'accepted' || landed;
    const sufficient = row.sufficient === 0 || row.sufficient === 1 ? row.sufficient : null;
    if (sufficient !== null && MEASURED_LABELS.includes(label)) {
      gradeCounts.n += 1;
      if ((sufficient === 1) === labelPositive) gradeCounts.agree += 1;
    }
    if (!verdictColumn) continue;
    const value = row.verdict === 'pass' || row.verdict === 'fail' ? row.verdict : null;
    if (value === null) continue;
    verdictVsLabel.n += 1;
    if ((value === 'pass') === labelPositive) verdictVsLabel.agree += 1;
    if (sufficient !== null) {
      verdictVsGrade.n += 1;
      if ((value === 'pass') === (sufficient === 1)) verdictVsGrade.agree += 1;
    }
  }
  return {
    grade_vs_label: agreementOf(gradeCounts),
    verdict_vs_label: agreementOf(verdictVsLabel),
    verdict_vs_grade: agreementOf(verdictVsGrade),
    verdict_column: verdictColumn,
  };
}

/**
 * T10: the report-length distribution that sets REPORT_MIN_CHARS.
 *
 * Two populations, both over `kind = 'delegate'` rows with a non-null `facts_json.report_chars`
 * (the column is written by the CTM facts refresh, so a row that never got facts is absent):
 * `measured` = the four MEASURED_LABELS, `all` = every non-null value. Percentiles are
 * nearest-rank (see nearestRank). `p10_measured` is printed on its own line for the label writer to copy.
 */
function tableReportChars(brainDb) {
  const result = { measured: null, all: null, p10_measured: null };
  if (!brainDb || !hasTable(brainDb, 'helper_outcomes')) return result;
  const cols = tableColumns(brainDb, 'helper_outcomes');
  if (!cols.has('label') || !cols.has('facts_json')) return result;
  const measured = [];
  const all = [];
  const statement = brainDb.prepare("SELECT label, json_extract(facts_json, '$.report_chars') AS report_chars FROM helper_outcomes WHERE kind = 'delegate'");
  for (const row of statement.iterate()) {
    const value = numberOrNull(row.report_chars);
    if (value === null) continue;
    all.push(value);
    if (MEASURED_LABELS.includes(str(row.label))) measured.push(value);
  }
  result.measured = statsOf(measured);
  result.all = statsOf(all);
  result.p10_measured = result.measured.p10;
  return result;
}

/** How many delegate rows in the window carry one of the four MEASURED labels (0 without a brain). */
function measuredRowsInWindow(brainDb, args) {
  if (!brainDb || !hasTable(brainDb, 'helper_outcomes')) return 0;
  const cols = tableColumns(brainDb, 'helper_outcomes');
  if (!cols.has('label')) return 0;
  const createdExpr = cols.has('created_at') ? 'created_at' : 'NULL AS created_at';
  let n = 0;
  for (const row of brainDb.prepare(`SELECT label, ${createdExpr} FROM helper_outcomes WHERE kind = 'delegate'`).iterate()) {
    if (!MEASURED_LABELS.includes(str(row.label))) continue;
    const ts = parseTime(row.created_at);
    if (ts !== null && (ts < args.w0 || ts >= args.w1)) continue;
    n += 1;
  }
  return n;
}

/**
 * T11: `delegate_route_decisions` — total, by source, and how many decisions carry `candidates: []`
 * (rows come out empty because the stats query filtered agent
 * 'claude-code' while the column holds 'claude').
 *
 * Whole-table (not windowed), so a stale brain is visible next to the window; the run prints the
 * window beside it. `with_empty_candidates_since` applies `--candidates-since` when given, and with
 * no such flag nothing is filtered out, so it equals `with_empty_candidates`.
 */
function tableRouteDecisions(brainDb, args) {
  if (!brainDb || !hasTable(brainDb, 'delegate_route_decisions')) return null;
  const cols = tableColumns(brainDb, 'delegate_route_decisions');
  const sourceExpr = cols.has('source') ? 'source' : 'NULL';
  const createdExpr = cols.has('created_at') ? 'created_at' : 'NULL';
  const candidatesExpr = cols.has('inputs_json') ? "json_array_length(inputs_json, '$.candidates')" : 'NULL';
  const since = Number.isFinite(args.candidatesSinceMs) ? args.candidatesSinceMs : null;
  const counts = new Map();
  let total = 0;
  let withEmpty = 0;
  let withEmptySince = 0;
  const statement = brainDb.prepare(`SELECT ${sourceExpr} AS source, ${createdExpr} AS created_at, ${candidatesExpr} AS candidates_n FROM delegate_route_decisions`);
  for (const row of statement.iterate()) {
    total += 1;
    const source = str(row.source) || 'unknown';
    counts.set(source, (counts.get(source) || 0) + 1);
    if (numberOrNull(row.candidates_n) !== 0) continue;
    withEmpty += 1;
    if (since === null) { withEmptySince += 1; continue; }
    const ts = parseTime(row.created_at);
    if (ts !== null && ts >= since) withEmptySince += 1;
  }
  return {
    total,
    by_source: Object.fromEntries([...counts].sort()),
    with_empty_candidates: withEmpty,
    with_empty_candidates_since: since === null ? withEmpty : withEmptySince,
    candidates_since: args.candidatesSince || null,
    measured_rows_in_window: measuredRowsInWindow(brainDb, args),
  };
}

/**
 * T7: the T1 model ids with no `usage_tariff_snapshots` row.
 *
 * The tariff snapshot table lives beside the ledger, not in it: CTM keeps it in
 * `<data-dir>/telemetry.db` (lib/usage-accounting-store.js maps it to the telemetry domain),
 * and Memda keeps the same reporting schema in its brain DB. The census looks in the brain
 * DB first when one was given, then telemetry.db, then usage.db; null means none of them has
 * the table at all.
 */
function readTariffModels(args, usageDb, brainDb) {
  const modelsFrom = (db) => {
    const models = new Set();
    for (const row of db.prepare('SELECT served_model FROM usage_tariff_snapshots').iterate()) {
      const served = str(row.served_model).trim();
      if (served) models.add(served);
    }
    return models;
  };
  // The caller's own handles first; every other candidate is opened and closed here, so a
  // probe of a database that turns out not to have the table never leaks a handle.
  const handleFor = (candidate) => {
    try {
      return fs.existsSync(candidate) ? openReadOnlyDb(candidate) : null;
    } catch {
      return null; /* expected: an unreadable telemetry.db in the fallback chain */
    }
  };
  const owned = [];
  try {
    const candidates = [];
    if (brainDb) candidates.push({ db: brainDb, owned: false });
    for (const candidate of [path.join(args.dataDir, 'telemetry.db'), path.join(args.dataDir, 'usage.db')]) {
      const db = handleFor(candidate);
      if (db) { owned.push(db); candidates.push({ db, owned: true }); }
    }
    for (const candidate of candidates) {
      if (!hasTable(candidate.db, 'usage_tariff_snapshots')) continue;
      return { covered: modelsFrom(candidate.db), table: true };
    }
    return { covered: new Set(), table: false };
  } finally {
    for (const db of owned) db.close();
  }
}

/* ------------------------------------------------------------------ *
 * output
 * ------------------------------------------------------------------ */

// A value wider than its column keeps one separating space instead of fusing with the next column.
function pad(text, width) { const s = String(text); return s.length >= width ? `${s} ` : s.padEnd(width); }
function padLeft(text, width) { return String(text).padStart(width); }
function usd(value) { return value === null || value === undefined ? 'n/a' : `$${value.toFixed(3)}`; }
function numText(value) { return value === null || value === undefined ? 'n/a' : String(value); }
function countsText(map) {
  const parts = Object.entries(map || {}).map(([name, count]) => `${name} ${count}`);
  return parts.length ? parts.join(' · ') : '(none)';
}
function agreementText(counts) {
  if (!counts) return 'n/a';
  return `n=${counts.n} agree=${counts.agree} ratio=${numText(counts.ratio)}`;
}

function renderText(result) {
  const lines = [];
  lines.push(`delegation outcome census  window ${result.window.since} .. ${result.window.until} (exclusive)`);
  lines.push('');
  lines.push('T1 launches by (agent, route, model, profile, task_class)');
  lines.push(`${pad('agent', 8)}${pad('route', 29)}${pad('model', 23)}${pad('profile', 17)}${pad('class', 12)}${padLeft('launches', 9)}`);
  for (const row of result.t1_launches) {
    lines.push(`${pad(row.agent, 8)}${pad(row.route, 29)}${pad(row.model, 23)}${pad(row.profile, 17)}${pad(row.task_class, 12)}${padLeft(row.launches, 9)}`);
  }
  lines.push('');
  lines.push('T2 worker $ per launch, calls, context, per (agent, model, profile)');
  lines.push(`${pad('agent', 8)}${pad('model', 23)}${pad('profile', 17)}${padLeft('n', 4)}${padLeft('$p50', 10)}${padLeft('$p90', 10)}${padLeft('$mean', 10)}${padLeft('calls p50', 11)}${padLeft('ctx p50/call', 14)}`);
  for (const row of result.t2_cost) {
    lines.push(`${pad(row.agent, 8)}${pad(row.model, 23)}${pad(row.profile, 17)}${padLeft(row.n, 4)}${padLeft(usd(row.usd_p50), 10)}${padLeft(usd(row.usd_p90), 10)}${padLeft(usd(row.usd_mean), 10)}${padLeft(row.calls_p50 === null ? 'n/a' : row.calls_p50, 11)}${padLeft(row.ctx_p50_per_call === null ? 'n/a' : row.ctx_p50_per_call, 14)}`);
  }
  lines.push('');
  lines.push('T3 terminal status, failure class, resume depth per (agent, model, profile)');
  lines.push(`${pad('agent', 8)}${pad('model', 23)}${pad('profile', 17)}${padLeft('n', 4)}  terminal / failure / depth`);
  for (const row of result.t3_terminal) {
    lines.push(`${pad(row.agent, 8)}${pad(row.model, 23)}${pad(row.profile, 17)}${padLeft(row.n, 4)}  ${countsText(row.terminal)} | ${countsText(row.failure_class)} | ${countsText(row.resume_depth)}`);
  }
  lines.push('');
  lines.push('T4 labels per (route, model, class)');
  lines.push(result.t4_source && result.t4_source.source === 'helper_outcomes'
    ? `T4 source: helper_outcomes (n=${result.t4_source.n})`
    : 'T4 source: worker_sessions proxy');
  lines.push(`${pad('route', 29)}${pad('model', 23)}${pad('class', 12)}${padLeft('n', 4)}${LABELS.map((label) => padLeft(label, 11)).join('')}`);
  for (const row of result.t4_labels) {
    lines.push(`${pad(row.route, 29)}${pad(row.model, 23)}${pad(row.task_class, 12)}${padLeft(row.n, 4)}${LABELS.map((label) => padLeft(row[label], 11)).join('')}`);
  }
  lines.push(`T4 landed jobs in window: ${result.t4_landing.landed} landed / ${result.t4_landing.jobs} submitted`);
  lines.push('');
  lines.push('T5 lead $ per delegating prompt and workers per prompt, per lead agent');
  lines.push(`${pad('lead', 8)}${padLeft('prompts', 9)}${padLeft('lead$ p50', 11)}${padLeft('lead$ p90', 11)}${padLeft('workers/prompt p50/p90', 24)}`);
  for (const row of result.t5_lead) {
    const perPrompt = row.workers_per_prompt_p50 === null ? 'n/a' : `${row.workers_per_prompt_p50} / ${row.workers_per_prompt_p90}`;
    lines.push(`${pad(row.lead_agent, 8)}${padLeft(row.delegating_prompts, 9)}${padLeft(usd(row.lead_usd_p50), 11)}${padLeft(usd(row.lead_usd_p90), 11)}${padLeft(perPrompt, 24)}`);
  }
  lines.push('');
  lines.push(result.t6_decisions === null ? 'T6: no decisions table' : `T6 route decisions by source: ${countsText(result.t6_decisions)}`);
  if (result.t7_tariff.table === false) lines.push('T7: no tariff table');
  else lines.push(`T7 identities without a tariff row: ${result.t7_tariff.identities.length ? result.t7_tariff.identities.join(' · ') : '(none)'}`);

  lines.push('');
  lines.push('T8 grader cost by feature (model_usage_ledger)');
  if (result.grader_cost === null) {
    lines.push('T8: no model_usage_ledger table');
  } else if (!result.grader_cost.length) {
    lines.push('T8: no grade rows');
  } else {
    for (const row of result.grader_cost) {
      lines.push(`grader_cost: feature=${row.feature} model_id=${row.model_id.length ? row.model_id.join(',') : '(none)'} calls=${numText(row.calls)} cost_usd_sum=${numText(row.cost_usd_sum)} cost_usd_avg=${numText(row.cost_usd_avg)} input_tokens_avg=${numText(row.input_tokens_avg)} output_tokens_avg=${numText(row.output_tokens_avg)} latency_ms_avg=${numText(row.latency_ms_avg)} escalated=${numText(row.escalated)} status=${countsText(row.status)}`);
    }
  }

  lines.push('');
  lines.push("T9 agreement (helper_outcomes kind='delegate', window)");
  lines.push(`grade_vs_label: ${agreementText(result.agreement.grade_vs_label)}`);
  if (!result.agreement.verdict_column) {
    lines.push('verdict_vs_label: n/a (schema < v4)');
    lines.push('verdict_vs_grade: n/a (schema < v4)');
  } else {
    lines.push(`verdict_vs_label: ${agreementText(result.agreement.verdict_vs_label)}`);
    lines.push(`verdict_vs_grade: ${agreementText(result.agreement.verdict_vs_grade)}`);
  }

  lines.push('');
  lines.push('T10 report_chars percentiles (nearest-rank; measured = accepted/reworked/redone/failed)');
  const chars = result.report_chars;
  if (!chars || !chars.measured || !chars.all) {
    lines.push('T10: no helper_outcomes table');
    lines.push('report_chars_p10_measured=n/a');
  } else {
    lines.push(`report_chars: measured n=${numText(chars.measured.n)} p10=${numText(chars.measured.p10)} p50=${numText(chars.measured.p50)} p90=${numText(chars.measured.p90)} | all n=${numText(chars.all.n)} p10=${numText(chars.all.p10)} p50=${numText(chars.all.p50)} p90=${numText(chars.all.p90)}`);
    lines.push(`report_chars_p10_measured=${numText(chars.p10_measured)}`);
  }

  lines.push('');
  lines.push('T11 route decisions (delegate_route_decisions, whole table)');
  const decisions = result.route_decisions;
  if (decisions === null) {
    lines.push('T11: no decisions table');
  } else {
    lines.push(`route_decisions: total=${numText(decisions.total)} by_source=${countsText(decisions.by_source)} with_empty_candidates=${numText(decisions.with_empty_candidates)} with_empty_candidates_since=${numText(decisions.with_empty_candidates_since)} measured_rows_in_window=${numText(decisions.measured_rows_in_window)} candidates_since=${decisions.candidates_since || '(none)'}`);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * run
 * ------------------------------------------------------------------ */

function runCensus(args) {
  const dataDir = resolveDataDir(args.dataDir);
  const usageDb = openReadOnlyDb(path.join(dataDir, 'usage.db'));
  const coreDb = openReadOnlyDb(path.join(dataDir, 'core.db'));
  let brainDb = null;
  try {
    if (args.brainDb) {
      const resolvedBrain = path.resolve(args.brainDb);
      if (fs.existsSync(resolvedBrain)) brainDb = openReadOnlyDb(resolvedBrain);
    }
    const index = readWorkerIndex(coreDb);
    const launches = readLaunches(coreDb, usageDb, args);
    // T4 prefers Memda's stored delegate labels when the brain DB carries them; otherwise
    // it falls back to the profile proxy the CTM records alone can decide.
    const delegateLabels = readDelegateLabels(brainDb);
    const callsBySession = readWorkerCalls(usageDb, launches.map((worker) => worker.providerSessionId));
    const modelIds = [...new Set(launches.map((worker) => worker.model).filter(Boolean))].sort();
    const tariff = readTariffModels({ ...args, dataDir }, usageDb, brainDb);
    const landingDir = resolveLandingDir(args.landingDir, process.cwd());
    return {
      dataDir,
      usageDb,
      coreDb,
      brainDb,
      result: {
        window: { since: args.since, until: args.until },
        t1_launches: table1(launches),
        t2_cost: table2(launches, callsBySession),
        t3_terminal: table3(launches),
        t4_labels: table4(launches, delegateLabels),
        t4_source: delegateLabels ? { source: 'helper_outcomes', n: delegateLabels.size } : { source: 'worker_sessions', n: 0 },
        t4_landing: landingSummary(readLandingJobs(landingDir), args),
        t5_lead: table5(usageDb, args, index),
        t6_decisions: table6(brainDb, args),
        t7_tariff: {
          table: tariff.table,
          identities: tariff.table ? modelIds.filter((model) => !tariff.covered.has(model)) : [],
        },
        // The four grader/routing measurement tables.
        grader_cost: tableGraderCost(brainDb),
        agreement: tableAgreement(brainDb, args),
        report_chars: tableReportChars(brainDb),
        route_decisions: tableRouteDecisions(brainDb, args),
        rollouts_scanned: 0,
      },
    };
  } catch (error) {
    try { usageDb.close(); } catch { /* expected: closing a handle that failed to open */ }
    try { coreDb.close(); } catch { /* expected: closing a handle that failed to open */ }
    if (brainDb) { try { brainDb.close(); } catch { /* expected: closing a handle that failed to open */ } }
    throw error;
  }
}

async function run(argv) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(`${usage()}\n`); return 0; }
  const census = runCensus(args);
  let exitCode = 0;
  try {
    if (args.json === true) {
      // A bare `--json`: the document itself goes to stdout, so it can be piped.
      process.stdout.write(`${JSON.stringify(census.result, null, 2)}\n`);
    } else {
      process.stdout.write(`${renderText(census.result)}\n`);
      if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(census.result, null, 2)}\n`);
    }
    const decisions = census.result.route_decisions;
    if (args.failOnEmptyCandidates && decisions && decisions.with_empty_candidates_since > 0 && decisions.measured_rows_in_window >= 1) {
      process.stderr.write(`delegation-outcome-census: FAIL - route-decision inputs are empty: with_empty_candidates_since=${decisions.with_empty_candidates_since} (> 0) while measured_rows_in_window=${decisions.measured_rows_in_window} (>= 1); the stats filter never matches, so the champion is chosen against no candidates\n`);
      exitCode = 2;
    }
  } finally {
    census.usageDb.close();
    census.coreDb.close();
    if (census.brainDb) census.brainDb.close();
  }
  return exitCode;
}

module.exports = {
  parseArgs,
  resolveDataDir,
  resolveLandingDir,
  openReadOnlyDb,
  parseTime,
  parseJson,
  classOf,
  readLaunches,
  readWorkerCalls,
  failureClassOf,
  labelOf,
  table1,
  table2,
  table3,
  table4,
  table5,
  table6,
  tableGraderCost,
  tableAgreement,
  tableReportChars,
  tableRouteDecisions,
  nearestRank,
  statsOf,
  readTariffModels,
  readLandingJobs,
  landingSummary,
  renderText,
  usage,
  UsageError,
  runCensus,
  run,
};

if (require.main === module) {
  run(process.argv.slice(2))
    .then((code) => { process.exitCode = code || 0; })
    .catch((error) => {
      if (error instanceof UsageError) process.stderr.write(`delegation-outcome-census: ${error.message}\n${usage()}\n`);
      else process.stderr.write(`delegation-outcome-census: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = error instanceof UsageError ? 2 : 1;
    });
}

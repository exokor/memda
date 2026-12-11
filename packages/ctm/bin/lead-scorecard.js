#!/usr/bin/env node
'use strict';

// The read-only LEAD SCORECARD. It answers "what did each delegated task cost, and did
// it pay off?" at TASK granularity, one row per task, and deliberately reports FOUR columns rather
// than one number ("reports $ per landed task beside outcome, never a single
// score"). There is no composite/score/rank field anywhere in the output, and a test scans for one.
//
//   * task        = one `usage_task_turns` group: the run of turns from a relation of
//                   'starts_new_task' to the next one, where the relation is
//                   COALESCE(user_relation, judge_relation, rule_relation) (schema.js createV4,
//                   exactly the rule lib/usage-ledger/task-read.js resolves relations with).
//   * outcome     = { landed, refixed, user_corrections } from the landing jobs dir.
//   * usd         = { lead, worker, total } from `usage_calls.cost_micros`.
//   * delegation  = { launches, first_try_accepted_share, override_share, refusals,
//                     worker_class_share } from `usage_delegations` / `usage_delegation_attempts`
//                     / `worker_sessions.launch_json` and (when given) brain `helper_outcomes`.
//   * overrides   = { owner_words, ruling, champion_unservable, unbased, same_as_champion,
//                     legacy_unknown } — this task's override edges counted by the basis
//                     recorded on `launch_json.routeDecision`. `same_as_champion` and
//                     `legacy_unknown` are the control
//                     buckets (an override that served the recorded pick; a row with no pick at all).
//   * time        = { wall_s, user_turns, questions } from the task's own turns.
//
// MEASURED HERE:
//   * `worker_class_share` = the task's lead $ whose calls the shared lead-work classifier
//     (`packages/shared/lead-work-class.js`, read through
//     `bin/lead-work-census.js` `readLeadCallClasses`) classes as worker work (WORKER_CLASSES:
//     edit / test / read / shell-other) divided by the task's whole lead $. It is `null` --
//     printed `n/a` -- when no transcript answered for any of the task's calls, so a task whose
//     transcripts have rotated reads as unmeasured, never as a fabricated 0.
//
// STILL NOT MEASURED (null here, printed `n/a`):
//   * `user_corrections` needs its own classifier; the shared lead-work classifier does
//     not answer it.
//
// READ-ONLY. Every database is opened with `{ readOnly: true }` and never written; the landing jobs
// are read with fs.readFileSync and never mutated. The only file this tool may ever write is the
// optional `--json <file>`. Output is aggregates only -- labels, counts, dollars, seconds and
// medians -- never a session id, a uuid, an absolute path, a prompt preview or any other free text.
// (`usage_task_turns.text` is READ to count '?' questions and `usage_prompts.preview` is never
// selected at all; neither is ever printed.)
//
// usage:
//   node bin/lead-scorecard.js --since <ISO> --until <ISO> [--by lead_model|harness|task_class]
//        [--json <file>] [--data-dir <dir>] [--landing-dir <dir>] [--brain-db <file>]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { getDataDir } = require('../lib/data-dir');
const { percentile } = require('./lead-wait-census');
const { WORKER_CLASSES } = require('@memda/shared/lead-work-class.js');
const { readLeadCallClasses } = require('./lead-work-census.js');

const MICROS_PER_USD = 1e6;
const DAY_MS = 24 * 3600e3;
// "refixed": "a later landed job within 7 days that touched >= 1 of the same paths".
const REFIX_WINDOW_MS = 7 * DAY_MS;
// `lane_class` is a PROGRAM-table
// aggregate, not a usage-db one — the lane class × model table of ENDED lanes (see readLaneClassTable).
const BY_KEYS = Object.freeze(['lead_model', 'harness', 'task_class', 'lane_class', 'tier']);
const START_RELATION = 'starts_new_task';
const USER_TURN_KINDS = new Set(['human', 'user_prompt']);
const ASSISTANT_TURN_KINDS = new Set(['assistant', 'agent']);
// The keys a job file may carry its changed-paths list under. `usage_delegations`' own `paths` never
// reaches a job file; the landing queue records the conflict paths, and the landing design names the
// list `changedPaths`. All four are accepted so a naming drift reads as "n/a", never as a wrong 0.
const PATH_KEYS = Object.freeze(['changedPaths', 'changed_paths', 'paths', 'files']);
// Every numeric column the `--by` aggregation reports a median for. Explicit, so adding a column is
// a deliberate edit rather than an accident.
const MEDIAN_COLUMNS = Object.freeze([
  'usd_lead', 'usd_worker', 'usd_total', 'launches', 'first_try_accepted_share',
  'override_share', 'refusals', 'wall_s', 'user_turns', 'questions', 'landed', 'refixed',
]);

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/lead-scorecard.js --since <ISO> --until <ISO> [--by lead_model|harness|task_class] [--json <file>] [--data-dir <dir>] [--landing-dir <dir>] [--brain-db <file>]',
    '  --since <ISO>       window start, inclusive (2026-10-01T00:00:00Z)',
    '  --until <ISO>       window end, exclusive',
    '  --by <key>          aggregate per lead_model | harness | task_class (median of each numeric column)',
    '                      lane_class prints the lane class x model table of ENDED program lanes',
    '                      tier prints the model-TIER table of ENDED program lanes (lanes, landed,',
    '                      land rate, $ total, $ per landed lane, escalations -- per tier and tier x class)',
    '  --json <file>       write the same numbers as JSON (the only file this tool may write)',
    '  --data-dir <dir>    directory holding core.db and usage.db (default: the CTM data dir)',
    '  --landing-dir <dir> directory of landing job JSON files (default: <git-common-dir>/landing/jobs)',
    '  --brain-db <file>   Memda brain.db, read only for helper_outcomes (kind=delegate)',
    '',
    'per task: outcome {landed, refixed, user_corrections} · usd {lead, worker, total}',
    '          delegation {launches, first_try_accepted_share, override_share, refusals, worker_class_share}',
    '          time {wall_s, user_turns, questions}',
    '          overrides {owner_words, ruling, champion_unservable, unbased, same_as_champion, legacy_unknown}',
    'worker_class_share: the task\'s lead $ whose calls the shared classifier',
    '(packages/shared/lead-work-class.js) classes as worker work (edit/test/read/shell-other); n/a when no',
    'transcript answered for the task\'s calls.',
    'NOT YET MEASURED (null / n/a in this tool): user_corrections.',
    'refixed is n/a when no job file carries a changed-paths list.',
    'Four columns, never a composite score -- read-only; no uuid/path/prompt text.',
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = { since: null, until: null, by: null, json: null, dataDir: null, landingDir: null, brainDb: null, help: false };
  const valued = ['--since', '--until', '--by', '--json', '--data-dir', '--landing-dir', '--brain-db'];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (valued.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--since') parsed.since = value;
      else if (arg === '--until') parsed.until = value;
      else if (arg === '--by') parsed.by = value;
      else if (arg === '--json') parsed.json = value;
      else if (arg === '--data-dir') parsed.dataDir = value;
      else if (arg === '--landing-dir') parsed.landingDir = value;
      else parsed.brainDb = value;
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
  if (parsed.by !== null && !BY_KEYS.includes(parsed.by)) throw new UsageError(`--by must be one of ${BY_KEYS.join(', ')}, got ${parsed.by}`);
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
  try { return JSON.parse(text); } catch { return null; } /* expected: a column the scorecard must tolerate being empty/garbage */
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
function round(value, digits) { return value === null || value === undefined ? null : Number(value.toFixed(digits)); }
function sortedNums(values) { return [...values].sort((a, b) => a - b); }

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

/** A tolerant SELECT list: a column a core.db predates is read as NULL rather than failing the read. */
function selectColumns(cols, names) {
  return names.map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
}

/* ------------------------------------------------------------------ *
 * the core/lead index (readWorkerIndex, extended with the lead's model)
 * ------------------------------------------------------------------ */

/**
 * The lead/worker split, read exactly the way bin/lead-wait-census.js readWorkerIndex reads it (a
 * worker's provider thread ids, its lane, and the set of LEAD provider sessions), plus the LEAD's
 * harness and model from `agent_sessions` / `sessions`. A worker is never a lead, and a session
 * with a parent (a nested agent) is not a lead either.
 */
function readLeadIndex(coreDb) {
  const workerCtmIds = new Set();
  const workerById = new Map();
  const workerCols = tableColumns(coreDb, 'worker_sessions');
  if (workerCols.size) {
    const select = selectColumns(workerCols, ['ctm_session_id', 'parent_ctm_session_id', 'agent', 'model', 'generation', 'terminal_status', 'launch_json', 'runtime_json']);
    for (const row of coreDb.prepare(`SELECT ${select} FROM worker_sessions`).iterate()) {
      const ctmSessionId = str(row.ctm_session_id);
      if (!ctmSessionId) continue;
      const runtime = parseJson(row.runtime_json) || {};
      const launch = parseJson(row.launch_json) || {};
      workerCtmIds.add(ctmSessionId);
      workerById.set(ctmSessionId, {
        ctmSessionId,
        // A Codex worker's ledger key is its provider thread id; a Claude worker's is its own id.
        providerSessionId: runtime.providerThreadId ? String(runtime.providerThreadId) : ctmSessionId,
        agent: str(row.agent) || 'unknown',
        model: str(row.model),
        taskClass: taskClassOf(launch),
        routeSource: routeSourceOf(launch),
        routeBasis: routeBasisOf(launch),
        championModel: championModelOf(launch),
        generation: Number(row.generation) || 1,
        terminalStatus: str(row.terminal_status),
        leadSessionId: str(row.parent_ctm_session_id) || null,
      });
    }
  }

  const leadsByCtm = new Map();
  const agentCols = tableColumns(coreDb, 'agent_sessions');
  if (agentCols.size) {
    const select = selectColumns(agentCols, ['agent_session_id', 'ctm_session_id', 'provider', 'parent_agent_session_id', 'model', 'model_selected']);
    for (const row of coreDb.prepare(`SELECT ${select} FROM agent_sessions`).iterate()) {
      const ctm = str(row.ctm_session_id);
      const agent = str(row.agent_session_id);
      if (!ctm && !agent) continue;
      if (str(row.parent_agent_session_id)) continue;
      const key = ctm || agent;
      if (workerCtmIds.has(key) || leadsByCtm.has(key)) continue;
      leadsByCtm.set(key, {
        providerSessionId: agent || ctm,
        harness: str(row.provider) || 'unknown',
        model: str(row.model_selected) || str(row.model) || 'unknown',
      });
    }
  }
  // `sessions` is the second lead-side record this scorecard reads; it is only consulted for a lead
  // `agent_sessions` never listed, and never overrides one it did.
  const sessionCols = tableColumns(coreDb, 'sessions');
  if (sessionCols.size) {
    const select = selectColumns(sessionCols, ['id', 'agent_session_id', 'provider', 'model']);
    for (const row of coreDb.prepare(`SELECT ${select} FROM sessions`).iterate()) {
      const key = str(row.id);
      if (!key || workerCtmIds.has(key) || leadsByCtm.has(key)) continue;
      leadsByCtm.set(key, {
        providerSessionId: str(row.agent_session_id) || key,
        harness: str(row.provider) || 'unknown',
        model: str(row.model) || 'unknown',
      });
    }
  }
  return { workerCtmIds, workerById, leadsByCtm };
}

/** A worker's task class: `launch_json.task.class`, else '' (no profile proxy). */
function taskClassOf(launch) {
  const task = launch && typeof launch === 'object' ? launch.task : null;
  const explicit = task && typeof task === 'object' ? task.class : null;
  return typeof explicit === 'string' && explicit.trim() ? explicit.trim() : '';
}

/** The route-decision source of a launch: `launch_json.routeDecision.source`. */
function routeSourceOf(launch) {
  const decision = launch && typeof launch === 'object' ? launch.routeDecision : null;
  const source = decision && typeof decision === 'object' ? decision.source : null;
  return typeof source === 'string' && source.trim() ? source.trim().toLowerCase() : '';
}

/** The gate's basis for an override: `launch_json.routeDecision.basis`, else ''. */
function routeBasisOf(launch) {
  const decision = launch && typeof launch === 'object' ? launch.routeDecision : null;
  const basis = decision && typeof decision === 'object' ? decision.basis : null;
  return typeof basis === 'string' ? basis.trim().toLowerCase() : '';
}

/**
 * The champion model recorded with the launch (`routeDecision.champion.model`), else ''.
 * '' means "no pick recorded" — an older row, never "the pick equals the served model",
 * which is a different, recorded fact.
 */
function championModelOf(launch) {
  const decision = launch && typeof launch === 'object' ? launch.routeDecision : null;
  const champion = decision && typeof decision === 'object' ? decision.champion : null;
  const model = champion && typeof champion === 'object' ? champion.model : null;
  return typeof model === 'string' ? model.trim() : '';
}

/** The three bases an override may carry. Anything else is counted as unbased. */
const OVERRIDE_BASES = Object.freeze(['owner_words', 'ruling', 'champion_unservable']);

/**
 * The lead's overrides, counted by WHY the worker ran off the pick, from the same
 * launch records the delegation edges come from. `same_as_champion` and `legacy_unknown` are the
 * control buckets: an override whose served model IS the recorded pick is not an override in effect,
 * and a row written before the pick was recorded carries no pick at all — reading that as "same as
 * pick" would hide exactly the silent overrides this counts (a non-zero `unbased` is the stale-gate signal).
 */
function overrideCountsOf(edges, workerById) {
  const counts = { owner_words: 0, ruling: 0, champion_unservable: 0, unbased: 0, same_as_champion: 0, legacy_unknown: 0 };
  for (const edge of edges) {
    const worker = workerById.get(edge.workerCtmSessionId);
    if (!worker || worker.routeSource !== 'override') continue;
    if (!worker.championModel) counts.legacy_unknown += 1;
    else if (worker.model && worker.championModel === worker.model) counts.same_as_champion += 1;
    else if (OVERRIDE_BASES.includes(worker.routeBasis)) counts[worker.routeBasis] += 1;
    else counts.unbased += 1;
  }
  return counts;
}

/* ------------------------------------------------------------------ *
 * tasks (usage_task_turns), calls, delegation edges and attempts
 * ------------------------------------------------------------------ */

/**
 * The tasks of the window: one per run of `usage_task_turns` rows between two 'starts_new_task'
 * relations, ordered by position_key. A task's span is [first turn ts, next task's first turn ts),
 * and the LAST task of a session is bounded by its own last turn -- there is no next divider to
 * hand it, and the window end would otherwise swallow unrelated jobs days later.
 */
function readTasks(usageDb, args) {
  const cols = tableColumns(usageDb, 'usage_task_turns');
  if (!cols.size) return [];
  const select = selectColumns(cols, ['ctm_session_id', 'turn_key', 'position_key', 'ts', 'kind', 'text', 'user_relation', 'judge_relation', 'rule_relation']);
  const bySession = new Map();
  const rows = usageDb.prepare(`SELECT ${select} FROM usage_task_turns ORDER BY ctm_session_id, position_key, turn_key`).all();
  for (const row of rows) {
    const ctmSessionId = str(row.ctm_session_id);
    if (!ctmSessionId) continue;
    const relation = str(row.user_relation) || str(row.judge_relation) || str(row.rule_relation);
    const turn = { ts: parseTime(row.ts), kind: str(row.kind), text: row.text === null || row.text === undefined ? '' : String(row.text) };
    if (!bySession.has(ctmSessionId)) bySession.set(ctmSessionId, []);
    const turns = bySession.get(ctmSessionId);
    if (!turns.length || relation === START_RELATION) turns.push({ turns: [], startTs: null, endTs: null });
    turns[turns.length - 1].turns.push(turn);
  }
  const tasks = [];
  for (const [ctmSessionId, groups] of bySession) {
    // Two passes: a task's end is its SUCCESSOR's start, so every start must be known first.
    for (const group of groups) {
      const stamps = group.turns.map((turn) => turn.ts).filter((ts) => ts !== null);
      group.startTs = stamps.length ? Math.min(...stamps) : null;
      group.lastTs = stamps.length ? Math.max(...stamps) : null;
    }
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      if (group.startTs === null) continue;
      const next = groups[index + 1];
      group.endTs = next && next.startTs !== null ? next.startTs : Math.max(group.lastTs + 1, group.startTs + 1);
      if (group.startTs < args.w0 || group.startTs >= args.w1) continue;
      tasks.push({ ctmSessionId, startTs: group.startTs, endTs: group.endTs, turns: group.turns });
    }
  }
  tasks.sort((a, b) => String(a.ctmSessionId).localeCompare(String(b.ctmSessionId)) || a.startTs - b.startTs);
  return tasks;
}

/**
 * `usage_calls` of the window, grouped by session id: [{ callKey, ts, costMicros }]. `callKey` is
 * the ledger row id the shared classifier's map is keyed by (the `worker_class_share` join).
 */
function readCalls(usageDb, args) {
  const bySession = new Map();
  if (!hasTable(usageDb, 'usage_calls') || !tableColumns(usageDb, 'usage_calls').has('cost_micros')) return bySession;
  const select = selectColumns(tableColumns(usageDb, 'usage_calls'), ['call_key', 'session_id', 'ts', 'cost_micros']);
  for (const row of usageDb.prepare(`SELECT ${select} FROM usage_calls WHERE ts >= ? AND ts < ?`).iterate(args.w0, args.w1)) {
    const sessionId = str(row.session_id);
    if (!sessionId) continue;
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push({ callKey: str(row.call_key), ts: Number(row.ts), costMicros: Number(row.cost_micros) || 0 });
  }
  return bySession;
}

/** `usage_delegations` of the window, grouped by the LEAD's provider session id. */
function readDelegations(usageDb, args) {
  const bySession = new Map();
  if (!hasTable(usageDb, 'usage_delegations')) return bySession;
  const select = selectColumns(tableColumns(usageDb, 'usage_delegations'), ['session_id', 'call_id', 'worker_ctm_session_id', 'generation', 'tool', 'ts']);
  for (const row of usageDb.prepare(`SELECT ${select} FROM usage_delegations WHERE ts >= ? AND ts < ?`).iterate(args.w0, args.w1)) {
    const sessionId = str(row.session_id);
    if (!sessionId) continue;
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push({
      callId: str(row.call_id),
      workerCtmSessionId: str(row.worker_ctm_session_id),
      generation: Number(row.generation) || 1,
      tool: str(row.tool),
      ts: Number(row.ts),
    });
  }
  return bySession;
}

/**
 * `usage_delegation_attempts` of the window, grouped by the LEAD's provider session id. An attempt
 * with NO `usage_delegations` row for the same (session_id, call_id) is a refusal/fallback: the
 * launch call was made and no accepted edge exists for it.
 */
function readAttempts(usageDb, args) {
  const bySession = new Map();
  if (!hasTable(usageDb, 'usage_delegation_attempts')) return bySession;
  const select = selectColumns(tableColumns(usageDb, 'usage_delegation_attempts'), ['session_id', 'call_id', 'tool', 'ts']);
  for (const row of usageDb.prepare(`SELECT ${select} FROM usage_delegation_attempts WHERE ts >= ? AND ts < ?`).iterate(args.w0, args.w1)) {
    const sessionId = str(row.session_id);
    if (!sessionId) continue;
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push({ callId: str(row.call_id), tool: str(row.tool), ts: Number(row.ts) });
  }
  return bySession;
}

/* ------------------------------------------------------------------ *
 * brain helper_outcomes (first-try-accepted labels) + landing jobs (refixed)
 * ------------------------------------------------------------------ */

/**
 * The worker ids the brain's `helper_outcomes` rows marked accepted for a delegation (kind
 * 'delegate'). `null` means the table is absent -- it is never called yet on this branch -- so the
 * label-derived column prints `n/a` rather than a fabricated zero.
 */
function readAcceptedWorkers(brainDb) {
  if (!brainDb || !hasTable(brainDb, 'helper_outcomes')) return null;
  const cols = tableColumns(brainDb, 'helper_outcomes');
  if (!cols.has('kind') || !cols.has('worker_id')) return null;
  const select = selectColumns(cols, ['worker_id', 'decision', 'label']);
  const accepted = new Set();
  for (const row of brainDb.prepare(`SELECT ${select} FROM helper_outcomes WHERE kind = 'delegate'`).iterate()) {
    const decision = str(row.decision).trim().toLowerCase();
    const label = str(row.label).trim().toLowerCase();
    if (decision === 'accepted' || label === 'accepted') accepted.add(str(row.worker_id));
  }
  return accepted;
}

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

/** The moment a job records its landing, for the task-window test. */
function jobTime(job) {
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  for (const key of ['landed', 'completed', 'started', 'queued', 'failed']) {
    const parsed = parseTime(timestamps[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** A job's changed-paths list, or null when the job carries none under any known key. */
function jobPaths(job) {
  for (const key of PATH_KEYS) {
    const value = job ? job[key] : null;
    if (Array.isArray(value)) return value.map((entry) => str(entry)).filter(Boolean);
  }
  return null;
}

/** Every landed job, flattened to { session, ts, paths } (paths null when the file carries none). */
function landedJobsOf(jobs) {
  const landed = [];
  for (const job of jobs) {
    if (str(job.state) !== 'landed') continue;
    landed.push({ session: str(job.submittedBy && job.submittedBy.session), ts: jobTime(job), paths: jobPaths(job) });
  }
  return landed;
}

/* ------------------------------------------------------------------ *
 * one task -> the four columns
 * ------------------------------------------------------------------ */

function countUserTurns(turns) {
  return turns.filter((turn) => USER_TURN_KINDS.has(turn.kind)).length;
}

/** Questions = assistant turns whose text ends with '?'. The text is read, never printed. */
function countQuestions(turns) {
  return turns.filter((turn) => ASSISTANT_TURN_KINDS.has(turn.kind) && turn.text.trim().endsWith('?')).length;
}

function taskClassOfTask(workerIds, workerById) {
  const counts = new Map();
  for (const workerId of workerIds) {
    const taskClass = workerById.get(workerId)?.taskClass || '';
    if (!taskClass) continue;
    counts.set(taskClass, (counts.get(taskClass) || 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [taskClass, count] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (count > bestCount) { best = taskClass; bestCount = count; }
  }
  return best || 'none';
}

/** `refixed`: a later landed job (within 7 days) that touched >= 1 of the task's landed paths. */
function refixedCount(taskJobs, landedJobs) {
  const paths = new Set();
  let latest = null;
  for (const job of taskJobs) {
    for (const entry of job.paths || []) paths.add(entry);
    if (job.ts !== null && (latest === null || job.ts > latest)) latest = job.ts;
  }
  if (!paths.size || latest === null) return 0;
  let count = 0;
  for (const job of landedJobs) {
    if (job.ts === null || job.ts <= latest || job.ts > latest + REFIX_WINDOW_MS) continue;
    if ((job.paths || []).some((entry) => paths.has(entry))) count += 1;
  }
  return count;
}

function scoreTask(task, ctx) {
  const lead = ctx.leadsByCtm.get(task.ctmSessionId) || { providerSessionId: task.ctmSessionId, harness: 'unknown', model: 'unknown' };
  const leadSession = lead.providerSessionId;
  const inTask = (ts) => ts !== null && ts >= task.startTs && ts < task.endTs;

  let leadMicros = 0;
  let classifiedCalls = 0;
  let workerClassMicros = 0;
  for (const call of ctx.calls.get(leadSession) || []) {
    if (!inTask(call.ts)) continue;
    leadMicros += call.costMicros;
    // The shared classifier answers per ledger row (`call_key`); a row it did not answer for is
    // simply absent (`readLeadCallClasses` omits it) and is counted in the denominator only
    // — the share stays a real number as long as ONE of the task's calls was classified.
    const workClass = ctx.leadClasses.get(call.callKey);
    if (workClass === undefined) continue;
    classifiedCalls += 1;
    if (WORKER_CLASSES.has(workClass)) workerClassMicros += call.costMicros;
  }

  const sessionEdges = ctx.delegations.get(leadSession) || [];
  const edges = sessionEdges.filter((edge) => inTask(edge.ts));
  const edgeKeys = new Set(sessionEdges.map((edge) => `${edge.callId}`));
  const refusals = (ctx.attempts.get(leadSession) || []).filter((attempt) => inTask(attempt.ts) && !edgeKeys.has(attempt.callId)).length;

  // One entry per launched worker, with the generations this task launched it at.
  const generations = new Map();
  for (const edge of edges) {
    if (!edge.workerCtmSessionId) continue;
    if (!generations.has(edge.workerCtmSessionId)) generations.set(edge.workerCtmSessionId, []);
    generations.get(edge.workerCtmSessionId).push(edge.generation);
  }

  let workerMicros = 0;
  for (const workerId of generations.keys()) {
    const worker = ctx.workerById.get(workerId);
    const providerSessionId = worker ? worker.providerSessionId : workerId;
    for (const call of ctx.calls.get(providerSessionId) || []) if (inTask(call.ts)) workerMicros += call.costMicros;
  }

  let overrideEdges = 0;
  for (const edge of edges) if (ctx.workerById.get(edge.workerCtmSessionId)?.routeSource === 'override') overrideEdges += 1;
  // The same overrides, split by the basis the gate recorded -- one row key, one
  // line of text, and (with the rest of the row) the JSON. Nothing here is a score: raw counts only.
  const overrides = overrideCountsOf(edges, ctx.workerById);

  let firstTry = null;
  if (ctx.accepted !== null && generations.size > 0) {
    let accepted = 0;
    for (const [workerId, gens] of generations) {
      if (gens.some((generation) => generation >= 2)) continue;
      if (ctx.accepted.has(workerId)) accepted += 1;
    }
    firstTry = round(accepted / generations.size, 6);
  }

  const taskJobs = ctx.landedJobs.filter((job) => job.session === leadSession && job.ts !== null && job.ts >= task.startTs && job.ts < task.endTs);
  const refixed = ctx.pathsAvailable ? refixedCount(taskJobs, ctx.landedJobs) : null;

  const stamps = task.turns.map((turn) => turn.ts).filter((ts) => ts !== null);
  const wallMs = stamps.length ? Math.max(...stamps) - Math.min(...stamps) : 0;

  return {
    lead_harness: lead.harness,
    lead_model: lead.model,
    task_class: taskClassOfTask([...generations.keys()], ctx.workerById),
    outcome: {
      landed: taskJobs.length,
      refixed,
      // `user_corrections` still needs its own classifier; the shared lead-work classifier does not
      // answer it.
      user_corrections: null,
    },
    usd: {
      lead: round(microsToUsd(leadMicros), 6),
      worker: round(microsToUsd(workerMicros), 6),
      total: round(microsToUsd(leadMicros + workerMicros), 6),
    },
    delegation: {
      launches: edges.length,
      first_try_accepted_share: firstTry,
      override_share: edges.length ? round(overrideEdges / edges.length, 6) : null,
      refusals,
      // The shared classifier's worker-class share of the task's lead $ —
      // lead $ whose calls class as edit / test / read / shell-other over the task's whole lead $.
      // `null` (printed `n/a`) only when no transcript answered for any of the task's calls.
      worker_class_share: classifiedCalls > 0 ? round(workerClassMicros / leadMicros, 6) : null,
    },
    overrides,
    time: {
      wall_s: round(wallMs / 1000, 6),
      user_turns: countUserTurns(task.turns),
      questions: countQuestions(task.turns),
    },
  };
}

/* ------------------------------------------------------------------ *
 * aggregation (--by) — medians and n, never a composite
 * ------------------------------------------------------------------ */

function numericColumnsOf(row) {
  return {
    usd_lead: row.usd.lead,
    usd_worker: row.usd.worker,
    usd_total: row.usd.total,
    launches: row.delegation.launches,
    first_try_accepted_share: row.delegation.first_try_accepted_share,
    override_share: row.delegation.override_share,
    refusals: row.delegation.refusals,
    wall_s: row.time.wall_s,
    user_turns: row.time.user_turns,
    questions: row.time.questions,
    landed: row.outcome.landed,
    refixed: row.outcome.refixed,
  };
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

/** Per `--by` key: n tasks and the median of every numeric column (null when all rows are null). */
function aggregate(tasks, by) {
  const rows = [];
  const keyOf = (row) => (by === 'harness' ? row.lead_harness : row[by]);
  for (const [key, group] of groupBy(tasks, keyOf)) {
    const medians = {};
    for (const column of MEDIAN_COLUMNS) {
      const values = group.map((row) => numericColumnsOf(row)[column]).filter((value) => typeof value === 'number' && Number.isFinite(value));
      medians[column] = values.length ? round(percentile(sortedNums(values), 0.5), 6) : null;
    }
    rows.push({ key, n_tasks: group.length, medians });
  }
  rows.sort((a, b) => b.n_tasks - a.n_tasks || String(a.key).localeCompare(String(b.key)));
  return { by, rows };
}

/* ------------------------------------------------------------------ *
 * lane class x model, read from the program tables (read-only)
 * ------------------------------------------------------------------ */

/**
 * The lane class x model table for ENDED lanes.
 *
 * The OUTCOME LEDGER is the better source when it is populated: `program_lane_outcomes` carries the
 * strict label per ended lane (`delivered` / `not_delivered` / `unmeasured`) computed by
 * `lib/program/lane-outcome.js`, so the scorecard reports the SAME number the rules read instead of
 * re-deriving it from `ended_json`. An un-backfilled store (no ledger table, or no rows yet) falls back
 * to `program_lanes` exactly as before — the fallback is what makes the scorecard usable before the
 * backfill lands. `source` names which of the two answered.
 *
 * READ-ONLY and tolerant: a database with no program tables (a CTM that never ran a program) answers
 * an empty table rather than failing the scorecard.
 */
function readLaneClassTable(coreDb) {
  const ledger = readLaneClassTableFromLedger(coreDb);
  if (ledger) return ledger;
  return readLaneClassTableFromLanes(coreDb);
}

/** The LEDGER's lane class x model table, or null when the ledger is absent/empty (→ fallback). */
function readLaneClassTableFromLedger(coreDb) {
  if (!hasTable(coreDb, 'program_lane_outcomes')) return null;
  const cols = tableColumns(coreDb, 'program_lane_outcomes');
  const select = selectColumns(cols, ['lane_class', 'model', 'label', 'failure_codes']);
  let rows = [];
  try {
    rows = coreDb.prepare(`SELECT ${select} FROM program_lane_outcomes`).all();
  } catch {
    return null; /* expected: a ledger table older than this read (a column is missing) */
  }
  if (!rows.length) return null; /* an un-backfilled store: program_lanes still answers */
  const groups = new Map();
  for (const row of rows) {
    const laneClass = str(row.lane_class) || 'unknown';
    const model = str(row.model) || 'unknown';
    const key = `${laneClass}\u0000${model}`;
    if (!groups.has(key)) {
      groups.set(key, {
        lane_class: laneClass, model, lanes: 0, delivered: 0, not_delivered: 0, unmeasured: 0, escalations: 0,
      });
    }
    const group = groups.get(key);
    group.lanes += 1;
    const label = str(row.label);
    if (label === 'delivered' || label === 'not_delivered' || label === 'unmeasured') group[label] += 1;
    const codes = parseJson(row.failure_codes);
    if (Array.isArray(codes) && codes.some((code) => str(code).split(':')[0] === 'escalated')) group.escalations += 1;
  }
  const out = [...groups.values()].sort((a, b) => a.lane_class.localeCompare(b.lane_class) || b.lanes - a.lanes || a.model.localeCompare(b.model));
  return { rows: out, available: true, source: 'ledger' };
}

/** The pre-ledger read: lanes, their `ended_json.outcome`, and escalations from `model_choice_json`. */
function readLaneClassTableFromLanes(coreDb) {
  if (!hasTable(coreDb, 'program_lanes')) return { rows: [], available: false, source: 'lanes' };
  const cols = tableColumns(coreDb, 'program_lanes');
  const select = selectColumns(cols, ['lane_class', 'model_choice_json', 'ended_json']);
  let rows = [];
  try {
    rows = coreDb.prepare(`SELECT ${select} FROM program_lanes WHERE ended_json IS NOT NULL`).all();
  } catch {
    return { rows: [], available: false, source: 'lanes' }; /* expected: an older core.db without the program tables */
  }
  const groups = new Map();
  for (const row of rows) {
    const laneClass = str(row.lane_class) || 'unknown';
    const choice = parseJson(row.model_choice_json) || {};
    const model = str(choice.model) || 'unknown';
    const ended = parseJson(row.ended_json) || {};
    const key = `${laneClass}\u0000${model}`;
    if (!groups.has(key)) {
      groups.set(key, {
        lane_class: laneClass, model, lanes: 0, completed: 0, dropped: 0, stopped: 0, escalations: 0,
      });
    }
    const group = groups.get(key);
    group.lanes += 1;
    const outcome = str(ended.outcome);
    if (outcome === 'completed' || outcome === 'dropped' || outcome === 'stopped') group[outcome] += 1;
    if (str(choice.source) === 'escalation') group.escalations += 1;
  }
  const out = [...groups.values()].sort((a, b) => a.lane_class.localeCompare(b.lane_class) || b.lanes - a.lanes || a.model.localeCompare(b.model));
  return { rows: out, available: true, source: 'lanes' };
}

function renderLaneClassTable(table) {
  if (!table || !table.available) return ['', 'lane class x model: n/a -- no program tables in this core.db'];
  const cols = table.source === 'ledger'
    ? [[16, 'lane_class'], [24, 'model'], [7, 'lanes'], [11, 'delivered'], [14, 'not_delivered'], [12, 'unmeasured'], [13, 'escalations']]
    : [[16, 'lane_class'], [24, 'model'], [7, 'lanes'], [11, 'completed'], [9, 'dropped'], [9, 'stopped'], [13, 'escalations']];
  const title = table.source === 'ledger'
    ? 'lane class x model (ENDED program lanes, strict labels from program_lane_outcomes)'
    : 'lane class x model (ENDED program lanes, from program_lanes)';
  const lines = ['', title, cols.map(([width, name]) => (name === 'lane_class' || name === 'model' ? pad(name, width) : padLeft(name, width))).join('')];
  for (const row of table.rows) {
    lines.push(cols.map(([width, name], index) => {
      const value = row[name] === undefined ? '' : row[name];
      if (index === 0 || index === 1) return pad(value, width);
      return padLeft(value, width);
    }).join(''));
  }
  return lines;
}

/* ------------------------------------------------------------------ *
 * the model-TIER table
 * ------------------------------------------------------------------ */

// "landed": the lane's end reason NAMES a landed commit or job ("landed", "land(", or a
// 7-40 character commit id). A reason that names none — "superseded: already on main", a resolved
// conflict — is NOT a land for this column: the table counts lands, not endings (an earlier census
// used exactly this reading: 1 of 10 lanes).
const LANDED_REASON_RE = /\blanded\b|\bland\(|\b[0-9a-f]{7,40}\b/i;

/** The tier token for a lane: its stored tier, or `unknown` for a row written before tiers were recorded. */
function laneTierOf(choice) {
  const tier = choice && typeof choice === 'object' ? str(choice.tier) : '';
  return tier === 'economy' || tier === 'default' ? tier : 'unknown';
}

/** Does this end reason name a land? (see LANDED_REASON_RE) */
function namesLand(reason) {
  return typeof reason === 'string' && LANDED_REASON_RE.test(reason);
}

/**
 * The two columns per tier, plus the counts they are read against:
 *
 *   lanes ended   `program_lanes` rows with a non-null `ended_json`
 *   landed        the lane's end reason names a landed commit/job, OR a SETTLED landing job (a
 *                 `landed` job file whose `submittedBy.session` is the lane's `ctm_session_id`)
 *   land rate     landed / lanes ended (null when nothing ended)
 *   $ total       `usage_calls.cost_micros` summed over the lane's `ctm_session_id` (READ-ONLY, the
 *                 same reader the task table uses — no second accounting)
 *   $ per landed  $ total / landed (null when nothing landed — never a fabricated 0)
 *   escalations   lanes whose `model_choice.source` is `escalation`
 *
 * Grouped per TIER and per (tier x lane_class). Tiers only: no model id and no vendor reaches this
 * table, which is what makes a tier comparable across a delegate pick that changes.
 *
 * @param {object} coreDb the read-only core handle
 * @param {Map<string, Array<{costMicros:number}>>} calls `readCalls`' own map, keyed by session id
 * @param {Array<{session:string}>} [landedJobs] `landedJobsOf`'s rows (settled landing jobs)
 * @returns {{rows:Array, by_class:Array, available:boolean}}
 */
function readTierTable(coreDb, calls, landedJobs = []) {
  if (!hasTable(coreDb, 'program_lanes')) return { rows: [], by_class: [], available: false };
  const cols = tableColumns(coreDb, 'program_lanes');
  const select = selectColumns(cols, ['ticket_id', 'lane_class', 'model_choice_json', 'ended_json', 'ctm_session_id']);
  let lanes = [];
  try {
    lanes = coreDb.prepare(`SELECT ${select} FROM program_lanes WHERE ended_json IS NOT NULL`).all();
  } catch {
    return { rows: [], by_class: [], available: false }; /* expected: an older core.db without the program tables */
  }
  const landedSessions = new Set(landedJobs.map((job) => str(job.session)).filter(Boolean));
  const grouped = new Map();
  const groupedByClass = new Map();
  for (const lane of lanes) {
    const choice = parseJson(lane.model_choice_json) || {};
    const ended = parseJson(lane.ended_json) || {};
    const tier = laneTierOf(choice);
    const laneClass = str(lane.lane_class) || 'unknown';
    const sessionId = str(lane.ctm_session_id);
    const landed = namesLand(ended.reason) || (sessionId !== '' && landedSessions.has(sessionId)) ? 1 : 0;
    const micros = sessionId === '' ? 0 : (calls.get(sessionId) || []).reduce((sum, call) => sum + (Number(call.costMicros) || 0), 0);
    for (const [key, bucket] of [[tier, grouped], [`${tier}\u0000${laneClass}`, groupedByClass]]) {
      if (!bucket.has(key)) {
        bucket.set(key, { tier, lane_class: laneClass, lanes_ended: 0, landed: 0, cost_micros: 0, escalations: 0 });
      }
      const row = bucket.get(key);
      row.lanes_ended += 1;
      row.landed += landed;
      row.cost_micros += micros;
      if (str(choice.source) === 'escalation') row.escalations += 1;
    }
  }
  const finish = (rows) => rows
    .map((row) => ({
      ...row,
      land_rate: row.lanes_ended ? round(row.landed / row.lanes_ended, 6) : null,
      cost_usd: round(microsToUsd(row.cost_micros), 6),
      cost_per_landed_usd: row.landed ? round(microsToUsd(row.cost_micros) / row.landed, 6) : null,
    }))
    .sort((a, b) => b.lanes_ended - a.lanes_ended || a.tier.localeCompare(b.tier) || a.lane_class.localeCompare(b.lane_class));
  return { rows: finish([...grouped.values()]), by_class: finish([...groupedByClass.values()]), available: true };
}

/** The tier table: one section for the tiers, one for tier x lane class. No model id, ever. */
function renderTierTable(table) {
  if (!table.available) return ['', 'tier: n/a -- no program tables in this core.db'];
  const header = `${pad('tier', 12)}${pad('lane_class', 16)}${padLeft('ended', 7)}${padLeft('landed', 8)}${padLeft('land_rate', 10)}${padLeft('$total', 10)}${padLeft('$/landed', 10)}${padLeft('escalations', 12)}`;
  const line = (row) => `${pad(row.tier, 12)}${pad(row.lane_class, 16)}${padLeft(row.lanes_ended, 7)}${padLeft(row.landed, 8)}${padLeft(num(row.land_rate), 10)}${padLeft(usd(row.cost_usd), 10)}${padLeft(usd(row.cost_per_landed_usd), 10)}${padLeft(row.escalations, 12)}`;
  const lines = ['', 'model tier (ENDED program lanes, from program_lanes)', header];
  for (const row of table.rows) lines.push(line(row));
  lines.push('', 'tier x lane_class', header);
  for (const row of table.by_class) lines.push(line(row));
  lines.push('landed: the end reason names a landed commit/job, or a settled landing job. Tiers only (no model id).');
  return lines;
}

/* ------------------------------------------------------------------ *
 * output
 * ------------------------------------------------------------------ */

// A value wider than its column keeps one separating space instead of fusing with the next column.
function pad(text, width) { const s = String(text); return s.length >= width ? `${s} ` : s.padEnd(width); }
function padLeft(text, width) { return String(text).padStart(width); }
function usd(value) { return value === null || value === undefined ? 'n/a' : `$${value.toFixed(3)}`; }
function num(value) { return value === null || value === undefined ? 'n/a' : String(value); }

function renderTaskTable(rows) {
  const lines = [];
  lines.push(`${pad('harness', 8)}${pad('lead_model', 20)}${pad('task_class', 12)}${padLeft('landed', 7)}${padLeft('refixed', 8)}${padLeft('user_corr', 10)}${padLeft('$lead', 10)}${padLeft('$worker', 10)}${padLeft('$total', 10)}${padLeft('launches', 9)}${padLeft('1st_try', 9)}${padLeft('override', 9)}${padLeft('refusals', 9)}${padLeft('worker_cls', 11)}${padLeft('wall_s', 8)}${padLeft('turns', 6)}${padLeft('questions', 10)}`);
  for (const row of rows) {
    lines.push(`${pad(row.lead_harness, 8)}${pad(row.lead_model, 20)}${pad(row.task_class, 12)}${padLeft(row.outcome.landed, 7)}${padLeft(num(row.outcome.refixed), 8)}${padLeft(num(row.outcome.user_corrections), 10)}${padLeft(usd(row.usd.lead), 10)}${padLeft(usd(row.usd.worker), 10)}${padLeft(usd(row.usd.total), 10)}${padLeft(row.delegation.launches, 9)}${padLeft(num(row.delegation.first_try_accepted_share), 9)}${padLeft(num(row.delegation.override_share), 9)}${padLeft(row.delegation.refusals, 9)}${padLeft(num(row.delegation.worker_class_share), 11)}${padLeft(row.time.wall_s, 8)}${padLeft(row.time.user_turns, 6)}${padLeft(row.time.questions, 10)}`);
  }
  return lines;
}

// One line per lead task, in the task table's own column order. Plain words only --
// the parenthesis is the four ways a worker ran off the pick, and "off-pick" is their sum. No jargon:
// the owner never reads "champion" or "basis" on this line. A count is a delegation edge, never a score.
function renderOverrides(rows) {
  const lines = ['', 'overrides (why a delegated worker ran off the delegate pick · one count per delegation edge)'];
  for (const row of rows) {
    const counts = row.overrides || {};
    const offPick = (counts.owner_words || 0) + (counts.ruling || 0) + (counts.champion_unservable || 0) + (counts.unbased || 0);
    lines.push(`${pad(row.lead_harness, 8)}${pad(row.lead_model, 20)}${pad(row.task_class, 12)}overrides: ${offPick} off-pick (${counts.owner_words || 0} you asked, ${counts.ruling || 0} your ruling, ${counts.champion_unservable || 0} the pick could not run, ${counts.unbased || 0} no reason recorded) · ${counts.same_as_champion || 0} same as pick · ${counts.legacy_unknown || 0} unknown (no pick recorded)`);
  }
  return lines;
}

function renderAggregate(aggregateResult) {
  const lines = ['', `aggregate by ${aggregateResult.by}: n tasks and the median of each numeric column`, `${pad(aggregateResult.by, 20)}${padLeft('n', 4)}${MEDIAN_COLUMNS.map((column) => padLeft(column, 24)).join('')}`];
  for (const row of aggregateResult.rows) {
    lines.push(`${pad(row.key, 20)}${padLeft(row.n_tasks, 4)}${MEDIAN_COLUMNS.map((column) => padLeft(num(row.medians[column]), 24)).join('')}`);
  }
  return lines;
}

function renderText(result) {
  const lines = [];
  lines.push(`lead scorecard  window ${result.window.since} .. ${result.window.until} (exclusive)`);
  lines.push(result.refixed_available
    ? 'refixed: from the landing jobs changed-paths lists (later landed job within 7 days, >= 1 shared path)'
    : 'refixed: n/a -- no landing job file carries a changed-paths list');
  lines.push('');
  lines.push(...renderTaskTable(result.tasks));
  if (result.tasks.length) lines.push(...renderOverrides(result.tasks));
  if (result.aggregate) lines.push(...renderAggregate(result.aggregate));
  if (result.lane_class_table) lines.push(...renderLaneClassTable(result.lane_class_table));
  if (result.tier_table) lines.push(...renderTierTable(result.tier_table));
  lines.push('');
  lines.push('user_corrections: n/a (needs its own classifier) · worker_class_share (worker-class lead $ / task lead $): per task above, n/a when no transcript answered');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * run
 * ------------------------------------------------------------------ */

async function runScorecard(args) {
  const dataDir = resolveDataDir(args.dataDir);
  const usageDb = openReadOnlyDb(path.join(dataDir, 'usage.db'));
  const coreDb = openReadOnlyDb(path.join(dataDir, 'core.db'));
  let brainDb = null;
  try {
    if (args.brainDb) {
      const resolvedBrain = path.resolve(args.brainDb);
      if (fs.existsSync(resolvedBrain)) brainDb = openReadOnlyDb(resolvedBrain);
    }
    const index = readLeadIndex(coreDb);
    const tasks = readTasks(usageDb, args);
    const jobs = readLandingJobs(resolveLandingDir(args.landingDir, process.cwd()));
    const ctx = {
      workerById: index.workerById,
      leadsByCtm: index.leadsByCtm,
      calls: readCalls(usageDb, args),
      delegations: readDelegations(usageDb, args),
      attempts: readAttempts(usageDb, args),
      accepted: readAcceptedWorkers(brainDb),
      landedJobs: landedJobsOf(jobs),
      pathsAvailable: jobs.some((job) => jobPaths(job) !== null),
      // The shared classifier's per-row class, keyed by `usage_calls.call_key`. It is its own
      // read-only pass over the same window's transcripts; an empty map (no transcript answered)
      // makes every `worker_class_share` null rather than 0.
      leadClasses: await readLeadCallClasses({ dataDir, since: args.since, until: args.until }),
    };
    const scored = tasks
      .filter((task) => !index.workerCtmIds.has(task.ctmSessionId))
      .map((task) => scoreTask(task, ctx))
      .sort((a, b) => a.lead_harness.localeCompare(b.lead_harness) || a.lead_model.localeCompare(b.lead_model) || a.task_class.localeCompare(b.task_class) || a.time.wall_s - b.time.wall_s);
    return {
      usageDb,
      coreDb,
      brainDb,
      result: {
        window: { since: args.since, until: args.until },
        refixed_available: ctx.pathsAvailable,
        tasks: scored,
        aggregate: args.by && args.by !== 'lane_class' && args.by !== 'tier' ? aggregate(scored, args.by) : null,
        lane_class_table: args.by === 'lane_class' ? readLaneClassTable(coreDb) : null,
        // The per-tier table, read from the SAME program rows + the SAME usage
        // reader — no new accounting, no judge, no model id in the output.
        tier_table: args.by === 'tier' ? readTierTable(coreDb, ctx.calls, ctx.landedJobs) : null,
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
  const scorecard = await runScorecard(args);
  try {
    process.stdout.write(`${renderText(scorecard.result)}\n`);
    if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(scorecard.result, null, 2)}\n`);
  } finally {
    scorecard.usageDb.close();
    scorecard.coreDb.close();
    if (scorecard.brainDb) scorecard.brainDb.close();
  }
  return 0;
}

module.exports = {
  parseArgs,
  resolveDataDir,
  resolveLandingDir,
  openReadOnlyDb,
  parseTime,
  parseJson,
  selectColumns,
  readLeadIndex,
  taskClassOf,
  routeSourceOf,
  routeBasisOf,
  championModelOf,
  OVERRIDE_BASES,
  overrideCountsOf,
  readTasks,
  readCalls,
  readDelegations,
  readAttempts,
  readAcceptedWorkers,
  readLandingJobs,
  jobTime,
  jobPaths,
  landedJobsOf,
  countUserTurns,
  countQuestions,
  taskClassOfTask,
  refixedCount,
  scoreTask,
  numericColumnsOf,
  aggregate,
  readLaneClassTable,
  renderLaneClassTable,
  readTierTable,
  renderTierTable,
  laneTierOf,
  namesLand,
  renderOverrides,
  renderText,
  usage,
  UsageError,
  runScorecard,
  run,
};

if (require.main === module) {
  run(process.argv.slice(2))
    .then(() => { process.exitCode = 0; })
    .catch((error) => {
      if (error instanceof UsageError) process.stderr.write(`lead-scorecard: ${error.message}\n${usage()}\n`);
      else process.stderr.write(`lead-scorecard: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = error instanceof UsageError ? 2 : 1;
    });
}

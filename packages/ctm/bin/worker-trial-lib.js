'use strict';

// The
// pure/testable half of bin/worker-trial.sh. The bash script owns git worktree
// lifecycle and running the brief's test commands (real subprocesses); this module
// owns everything that can be unit-tested without a live /ctm-dev instance: argument
// parsing, the brief's `Test:` convention, the delegate/poll HTTP legs, turn-count
// derivation, git diff --stat parsing, and results JSON/markdown rendering.
//
// Run directly (`node bin/worker-trial-lib.js <subcommand> ...`) it is a small CLI the
// shell script shells out to for JSON handling and the HTTP legs; required as a module
// (as tests/worker-trial-runner.test.js does) it exposes the functions below.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// The caller door: this CLI runs from inside a CTM-launched lead session (a /ctm-dev
// trial), whose env carries the runtime bearer token and the lead session id. The caller
// door refuses a delegate POST with neither -- so _cliDelegate now
// identifies itself the same way the Memda stdio proxy does: the bearer from
// resolveRuntimeGoalToken(process.env) (never printed), and the caller id from --parent,
// else CODEX_THREAD_ID, else CTM_SESSION_ID. The token is only READ, never echoed.
const { resolveRuntimeGoalToken } = require('../lib/runtime-goal-api');
const { createEnvFlags } = require('../lib/env-flags');
// The profile list is the create door's own export; `--worker-profile` never carries a
// private copy that could accept a profile the delegate API then refuses (or vice versa).
const { WORKER_PROFILES } = require('../lib/create/worker-role-profile');

// Pure half of the caller identity: token from the env (no token -> no header),
// caller id from --parent, else CODEX_THREAD_ID, else CTM_SESSION_ID. Exported for tests;
// env is a parameter so tests can pass a synthetic env without touching process.env.
// env-flag reads go through lib/env-flags.js (lint/flag-read.config.json ratchets raw
// process.env.CTM_*/MEMDA_* reads in bin/ out of new code), scoped to the passed env via
// createEnvFlags rather than the process-wide singleton.
function buildCallerIdentity({ parent = null, env = process.env } = {}) {
  const flags = createEnvFlags({ env });
  const explicit = typeof parent === 'string' ? parent.trim() : String(parent || '').trim();
  const callerId = explicit || flags.strFlag('CODEX_THREAD_ID') || flags.strFlag('CTM_SESSION_ID');
  const token = resolveRuntimeGoalToken(env);
  return { callerId, token };
}

const PRIMARY_PORTS = new Set([3456, 3457, 3459]);
const TERMINAL_STATUSES = new Set(['report_ready', 'failed', 'exited']);

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function _next(argv, i, flag) {
  if (i >= argv.length) throw new Error(`worker-trial: ${flag} requires a value`);
  return argv[i];
}

// "alias:model,alias2:model2" -> [{alias, model}, ...]. A model name may itself
// contain ':' (e.g. a tag), so only the FIRST ':' in each comma-separated entry
// splits alias from model.
function parseRoutes(spec) {
  if (!spec) return [];
  return String(spec)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf(':');
      if (idx === -1) throw new Error(`worker-trial: --routes entry missing ":model" -- got "${pair}"`);
      const alias = pair.slice(0, idx).trim();
      const model = pair.slice(idx + 1).trim();
      if (!alias || !model) throw new Error(`worker-trial: --routes entry malformed -- got "${pair}"`);
      return { alias, model };
    });
}

// Inputs per the brief: --brief <path> (repeatable),
// --routes <alias:model,...>, --worktree <dir>, --rounds <n> (default 2); --out
// (results dir), --timeout (seconds, default 900), --port|DEV_CTM_PORT (refuses
// 3456/3457/3459), --ctm-db (optional, read-only turn-count lookup, see deriveTurns).
function parseArgs(argv) {
  const raw = {
    briefs: [],
    routesSpec: '',
    worktreeSource: '',
    rounds: 2,
    outDir: '',
    timeoutSec: 900,
    port: null,
    ctmDbPath: null,
    parallel: 1,
    agent: 'claude',
    workerProfile: 'legacy',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--brief': raw.briefs.push(_next(argv, ++i, '--brief')); break;
      case '--routes': raw.routesSpec = _next(argv, ++i, '--routes'); break;
      case '--worktree': raw.worktreeSource = _next(argv, ++i, '--worktree'); break;
      case '--rounds': raw.rounds = Number(_next(argv, ++i, '--rounds')); break;
      case '--out': raw.outDir = _next(argv, ++i, '--out'); break;
      case '--timeout': raw.timeoutSec = Number(_next(argv, ++i, '--timeout')); break;
      case '--port': raw.port = Number(_next(argv, ++i, '--port')); break;
      case '--ctm-db': raw.ctmDbPath = _next(argv, ++i, '--ctm-db'); break;
      case '--parallel': raw.parallel = Number(_next(argv, ++i, '--parallel')); break;
      case '--agent': raw.agent = _next(argv, ++i, '--agent'); break;
      case '--worker-profile': raw.workerProfile = _next(argv, ++i, '--worker-profile'); break;
      default: throw new Error(`worker-trial: unknown argument "${a}"`);
    }
  }
  if (raw.briefs.length === 0) throw new Error('worker-trial: at least one --brief <path> is required');
  const routes = parseRoutes(raw.routesSpec);
  if (routes.length === 0) throw new Error('worker-trial: --routes alias:model[,alias:model...] is required');
  if (!raw.worktreeSource) throw new Error('worker-trial: --worktree <repo-dir> is required');
  if (!raw.outDir) throw new Error('worker-trial: --out <dir> is required (results go under the scratchpad, never the repo)');
  const port = raw.port != null && Number.isFinite(raw.port) ? raw.port : Number(process.env.DEV_CTM_PORT || 0);
  if (!port || !Number.isInteger(port) || port <= 0) {
    throw new Error('worker-trial: --port or DEV_CTM_PORT must name the /ctm-dev instance port');
  }
  if (PRIMARY_PORTS.has(port)) {
    throw new Error(`worker-trial: refusing port ${port} -- primary/reserved ports (3456/3457/3459) are never a trial target`);
  }
  if (!Number.isInteger(raw.rounds) || raw.rounds < 1) {
    throw new Error('worker-trial: --rounds must be a positive integer');
  }
  if (!Number.isFinite(raw.timeoutSec) || raw.timeoutSec <= 0) {
    throw new Error('worker-trial: --timeout must be a positive number of seconds');
  }
  if (!Number.isInteger(raw.parallel) || raw.parallel < 1) {
    throw new Error('worker-trial: --parallel must be a positive integer');
  }
  if (!['claude', 'codex'].includes(raw.agent)) {
    throw new Error('worker-trial: --agent must be claude or codex');
  }
  // ONE profile list, read
  // from its owner -- never a second literal that can drift from the create/resume door.
  if (!WORKER_PROFILES.includes(raw.workerProfile)) {
    throw new Error('worker-trial: --worker-profile must be legacy, implementation or review');
  }
  return {
    briefs: raw.briefs,
    routes,
    worktreeSource: raw.worktreeSource,
    rounds: raw.rounds,
    outDir: raw.outDir,
    timeoutMs: raw.timeoutSec * 1000,
    port,
    ctmDbPath: raw.ctmDbPath || null,
    parallel: raw.parallel,
    agent: raw.agent,
    workerProfile: raw.workerProfile,
  };
}

// The trial runner --parallel N:
// pure grouping of the brief x route combo space by route -- worker-trial.sh's
// `--parallel N` loop runs routes one after another but, within a route, up to N
// briefs concurrently, so it needs the combo list re-shaped as one group per route
// (in route order) rather than the flat brief-outer/route-inner nesting the serial
// loop uses. Every route gets the full brief list (a straight cross product today),
// but keeping this as its own pure/testable step means a future non-cross-product
// combo list only has to change here, not in the bash loop.
function groupByRoute(briefs, routes) {
  if (!Array.isArray(briefs)) throw new TypeError('groupByRoute: briefs must be an array');
  if (!Array.isArray(routes)) throw new TypeError('groupByRoute: routes must be an array');
  return routes.map((r) => ({ alias: r.alias, model: r.model, briefs: briefs.slice() }));
}

// ---------------------------------------------------------------------------
// Brief convention: a line starting with "Test:" names a test command the
// runner itself executes (never trusting the worker's own report of success).
// A brief may name more than one.
// ---------------------------------------------------------------------------

function parseBriefTestCommands(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*Test:\s*(.+?)\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Poll loop: fetchStatus() is injected (real HTTP GET in the CLI path, a stub
// in tests) so this is deterministically testable with no network and no real
// clock -- `sleep` is injected too, defaulting to a real setTimeout-based sleep.
// ---------------------------------------------------------------------------

function _defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function buildDelegatePayload({ briefPath, cwd, route, model, title, agent = 'claude', workerProfile = 'legacy' } = {}) {
  return {
    brief_path: briefPath,
    cwd,
    route,
    model,
    title,
    agent,
    worker_profile: workerProfile,
  };
}

function _safePathToken(value, fallback = 'item') {
  const raw = String(value || '');
  const readable = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || fallback;
  return `${readable}-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 10)}`;
}

function _assertContainedPath(root, child) {
  const relative = path.relative(root, child);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('worker-trial: scratch path escaped its requested root');
  }
}

function buildTrialScratchPaths({ outDir, briefSlug, route, stamp } = {}) {
  if (typeof outDir !== 'string' || !outDir.trim() || typeof route !== 'string' || !route || typeof briefSlug !== 'string' || !briefSlug || typeof stamp !== 'string' || !stamp) {
    throw new TypeError('buildTrialScratchPaths: outDir, briefSlug, route, and stamp are required');
  }
  const root = path.resolve(outDir);
  const briefToken = _safePathToken(briefSlug, 'brief');
  const routeToken = _safePathToken(route, 'route');
  const stampToken = _safePathToken(stamp, 'run');
  const stem = `${briefToken}-${routeToken}-${stampToken}`;
  const worktreeRoot = path.join(root, 'worktrees');
  const logRoot = path.join(root, 'logs');
  const worktreePath = path.resolve(worktreeRoot, stem);
  const logPrefix = path.resolve(logRoot, stem);
  _assertContainedPath(worktreeRoot, worktreePath);
  _assertContainedPath(logRoot, logPrefix);
  return { outDir: root, worktreePath, logPrefix };
}

function shouldRetainWorktreeAfterDelegate({ responseValid = false, httpStatus = null, delegateResult = null } = {}) {
  if (!responseValid || !Number.isInteger(Number(httpStatus))) return true;
  const status = Number(httpStatus);
  if (status >= 200 && status < 300) return true;
  const code = String(delegateResult && (delegateResult.error || delegateResult.code) || '');
  if (status >= 400 && status < 500 && code) return false;
  if (status === 503 && ['route_throttled', 'proxy_unready', 'upstream_unready'].includes(code)) return false;
  return true;
}

function _statusGeneration(status) {
  const raw = status && (status.generation ?? status.worker_generation ?? status.process_generation);
  if (raw == null || raw === '') return null;
  const generation = Number(raw);
  return Number.isFinite(generation) ? generation : null;
}

function buildWorkerReceipt({ delegateResult, pollResult, agent = 'claude', workerProfile = 'legacy', preservedWorktreePath = null, afterTestsStatus = 'ran' } = {}) {
  const delegated = delegateResult || {};
  const polled = pollResult || {};
  const status = polled.lastResult || {};
  const returnedHarness = delegated.harness || delegated.worker_harness || delegated.agent;
  const returnedProfile = delegated.worker_profile || delegated.workerProfile || status.worker_profile || status.workerProfile;
  const generation = _statusGeneration(status) ?? _statusGeneration(delegated);
  const expectedGeneration = polled.expectedGeneration ?? _statusGeneration(delegated);
  const receipt = {
    harness: typeof returnedHarness === 'string' && returnedHarness ? returnedHarness : agent,
    workerProfile: typeof returnedProfile === 'string' && returnedProfile ? returnedProfile : workerProfile,
    generation,
    expectedGeneration: expectedGeneration == null ? null : Number(expectedGeneration),
    reportSource: status.report_source ?? status.reportSource ?? null,
    reportProvisional: status.report_provisional ?? status.reportProvisional ?? null,
    exitCode: status.exitCode ?? null,
    exitSignal: status.exitSignal ?? null,
    afterTestsStatus,
  };
  if (preservedWorktreePath) receipt.preservedWorktreePath = preservedWorktreePath;
  return receipt;
}

function buildWorkerStatusUrl({ port, sessionId } = {}) {
  return `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}/worker-status?include_report=1`;
}

function shouldRetainWorktree(pollResult) {
  const result = pollResult || {};
  const status = result.lastResult || {};
  const expected = result.expectedGeneration == null ? null : Number(result.expectedGeneration);
  const actual = _statusGeneration(status);
  if (expected != null && (!Number.isFinite(actual) || actual < expected)) return true;
  // Every poll failure or terminal-looking status is still unsafe to clean up until
  // the worker's process exit is explicitly recorded; `exited`/`failed` alone may
  // describe only the current status projection, not the process lifetime.
  return !Number.isInteger(status.exitCode);
}

async function pollWorkerStatus({ fetchStatus, timeoutMs = 900000, intervalMs = 5000, sleep = _defaultSleep, now = Date.now, expectedGeneration = null }) {
  if (typeof fetchStatus !== 'function') throw new TypeError('pollWorkerStatus: fetchStatus function is required');
  const start = now();
  let lastResult = null;
  for (;;) {
    lastResult = await fetchStatus();
    if (lastResult && TERMINAL_STATUSES.has(lastResult.status)) {
      const generation = _statusGeneration(lastResult);
      const staleForExpectedGeneration = lastResult.status === 'report_ready' && expectedGeneration != null &&
        (generation == null || generation < Number(expectedGeneration));
      const reportReadyIsFinal = lastResult.status !== 'report_ready' ||
        (lastResult.report_provisional !== true && lastResult.exitCode != null);
      if (!staleForExpectedGeneration && reportReadyIsFinal) {
        return { status: lastResult.status, timedOut: false, elapsedMs: now() - start, lastResult, expectedGeneration };
      }
    }
    if (now() - start >= timeoutMs) {
      return { status: 'timeout', timedOut: true, elapsedMs: now() - start, lastResult, expectedGeneration };
    }
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// Turn-count derivation (worker-status's own `turns` field used to
// always read 0; now that the counter populates it, prefer it). Strategies,
// in order:
//   0. workerStatusTurns -- the `turns` field already polled from
//      GET /api/sessions/:id/worker-status, when it is a finite number > 0.
//   1. agent_sessions.jsonl_path for the worker's agent_session_id, read from
//      the dev CTM's own sqlite db (read-only, --ctm-db) -- count lines whose
//      parsed JSON is an assistant turn (type or role === 'assistant').
//   2. A "Turns: N" / "N turns" mention in the worker's own report text.
// Never throws: a missing/unreadable db, missing better-sqlite3, a missing or
// unparsable jsonl file, or a report with no turn mention all fall through to
// the next strategy, and finally to 'unmeasured'.
// ---------------------------------------------------------------------------

function lookupJsonlPathFromDb(dbPath, agentSessionId) {
  if (!dbPath || !agentSessionId) return null;
  let Database;
  try {
    // eslint-disable-next-line global-require -- optional, best-effort dependency
    Database = require('better-sqlite3');
  } catch {
    return null; // expected: better-sqlite3 not resolvable from this CLI's cwd -- caller falls back
  }
  let db = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare('SELECT jsonl_path FROM agent_sessions WHERE agent_session_id = ?').get(agentSessionId);
    return row && row.jsonl_path ? String(row.jsonl_path) : null;
  } catch {
    return null; // expected: locked db, missing table, or a schema this reader doesn't recognize
  } finally {
    try { if (db) db.close(); } catch { /* expected: already closed/broken */ }
  }
}

function countAssistantTurnsInJsonl(jsonlPath) {
  if (!jsonlPath) return null;
  let text;
  try {
    text = fs.readFileSync(jsonlPath, 'utf8');
  } catch {
    return null; // expected: file gone, permission denied, or path from an untrusted db read
  }
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue; // expected: a non-JSON line (some transcript formats interleave markers)
    }
    const kind = obj && (obj.type || obj.role);
    if (kind === 'assistant') count += 1;
  }
  return count > 0 ? count : null;
}

function deriveTurnsFromReportText(reportText) {
  if (!reportText) return null;
  const m = /\bturns?\s*[:=]\s*(\d+)\b/i.exec(reportText) || /\b(\d+)\s+turns?\b/i.exec(reportText);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function deriveTurns({ agentSessionId, ctmDbPath, reportText, workerStatusTurns } = {}) {
  if (typeof workerStatusTurns === 'number' && Number.isFinite(workerStatusTurns) && workerStatusTurns > 0) {
    return { turns: workerStatusTurns, source: 'worker-status' };
  }
  const jsonlPath = lookupJsonlPathFromDb(ctmDbPath, agentSessionId);
  const fromJsonl = countAssistantTurnsInJsonl(jsonlPath);
  if (fromJsonl != null) return { turns: fromJsonl, source: 'jsonl' };
  const fromReport = deriveTurnsFromReportText(reportText);
  if (fromReport != null) return { turns: fromReport, source: 'report' };
  return { turns: 'unmeasured', source: 'none' };
}

// ---------------------------------------------------------------------------
// node_modules linking: `git worktree add` checks out tracked files only, so a
// throwaway worktree has no node_modules anywhere -- every `Test:` command
// (and the worker's own test run) would fail on missing deps. planNodeModulesLinks
// is the pure planning half (given a source root and an `exists` predicate, which
// of the known dependency roots are actually present there) -- the CLI/shell side
// (worker-trial.sh) turns the plan into real symlinks, never copies (a copy would
// duplicate gigabytes and go stale immediately).
// ---------------------------------------------------------------------------

const NODE_MODULES_ROOTS = [
  'node_modules',
  'packages/ctm/node_modules',
  'packages/agent/node_modules',
  'packages/installer/node_modules',
  'packages/shared/node_modules',
];

function planNodeModulesLinks({ sourceRoot, exists = (p) => fs.existsSync(p) }) {
  if (!sourceRoot) throw new TypeError('planNodeModulesLinks: sourceRoot is required');
  return NODE_MODULES_ROOTS.filter((rel) => exists(path.join(sourceRoot, rel)));
}

// The throwaway worktree lives under the
// scratchpad, OUTSIDE the source repo tree, but the source repo checkout itself can be a
// nested `git worktree` with no root-level node_modules of its own (e.g. a worktree under
// `.claude/worktrees/`) -- Node's own CommonJS resolver then walks PAST the
// worktree root, through its ancestor directories, until it finds one, e.g. the primary
// checkout's root node_modules several levels up. planNodeModulesLinks only ever checks
// paths INSIDE sourceRoot, so it never sees that ancestor -- the throwaway worktree (whose
// ancestors are all under a temporary scratchpad directory and never resolve to anything) then
// fails a real `require()` (observed: "Cannot find module 'pg/lib/utils'" from
// packages/shared/storage/libpq-pipeline.js) even though the SAME command passes from the source
// worktree. findAncestorNodeModules mimics that resolver walk starting one level ABOVE
// sourceRoot (sourceRoot's own 'node_modules' is already covered by planNodeModulesLinks /
// NODE_MODULES_ROOTS) so the shell script can symlink whatever ancestor it finds to
// <throwaway>/node_modules and restore the same resolution outcome.
function findAncestorNodeModules({ sourceRoot, exists = (p) => fs.existsSync(p) } = {}) {
  if (!sourceRoot) throw new TypeError('findAncestorNodeModules: sourceRoot is required');
  let dir = path.dirname(path.resolve(sourceRoot));
  for (;;) {
    const candidate = path.join(dir, 'node_modules');
    if (exists(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null; // reached the filesystem root -- no ancestor node_modules
    dir = parent;
  }
}

// ---------------------------------------------------------------------------
// `git diff --stat` summary-line parsing ("3 files changed, 10 insertions(+),
// 2 deletions(-)" -> {files, insertions, deletions}). Missing clauses (e.g. no
// deletions) are 0, not a parse failure.
// ---------------------------------------------------------------------------

function parseGitDiffStat(statOutput) {
  const lines = String(statOutput || '').trim().split(/\r?\n/).filter(Boolean);
  const summary = lines.length ? lines[lines.length - 1] : '';
  const filesM = /(\d+) files? changed/.exec(summary);
  const insM = /(\d+) insertions?\(\+\)/.exec(summary);
  const delM = /(\d+) deletions?\(-\)/.exec(summary);
  return {
    files: filesM ? Number(filesM[1]) : 0,
    insertions: insM ? Number(insM[1]) : 0,
    deletions: delM ? Number(delM[1]) : 0,
  };
}

// ---------------------------------------------------------------------------
// Test-result TSV ("<rc>\t<cmd>" lines, one per executed brief test command) ->
// structured pass/fail, and the new-failure set vs a baseline run of the same
// commands (compares by command STRING, not count -- matches the repo-wide
// "failure sets, not counts" rule, AGENTS.md).
// ---------------------------------------------------------------------------

function parseTestResultTsv(tsv) {
  const out = [];
  for (const line of String(tsv || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const rc = Number(line.slice(0, tab));
    const cmd = line.slice(tab + 1);
    out.push({ cmd, rc, pass: rc === 0 });
  }
  return out;
}

function failingSet(testResults) {
  return new Set((testResults || []).filter((r) => !r.pass).map((r) => r.cmd));
}

// Commands that fail after the worker's change but did NOT fail on the
// pristine baseline -- the set a lead reviewer actually cares about (a
// pre-existing failure is not the worker's regression).
function newFailures(baselineResults, afterResults) {
  const before = failingSet(baselineResults);
  return (afterResults || []).filter((r) => !r.pass && !before.has(r.cmd)).map((r) => r.cmd);
}

// ---------------------------------------------------------------------------
// Results rendering: the JSON the reviewer hand-edits (review/fixRounds), and
// the markdown table for the evidence line.
// ---------------------------------------------------------------------------

function buildResultsJson(entries, meta) {
  return { meta: meta || {}, entries: entries || [] };
}

// "the runner printed nothing and wrote no
// results" after a delegate refusal -- every entry, success or failure, now prints
// exactly one line of outcome through this single function so the two code paths
// (delegate_failed early-exit and the normal completion) can never drift out of the
// same shape. Never throws on a partially-built entry (a `null`/missing field renders
// as 'n/a' rather than crashing the outcome print itself).
function formatEntryLine(e) {
  const entry = e || {};
  const wallS = Number.isFinite(entry.wallMs) ? (entry.wallMs / 1000).toFixed(1) : 'n/a';
  const testsAfterCount = Array.isArray(entry.testsAfter) ? entry.testsAfter.length : 0;
  const testsPassedCount = Array.isArray(entry.testsAfter) ? entry.testsAfter.filter((r) => r && r.pass).length : 0;
  const testsPart = testsAfterCount > 0 ? `${testsPassedCount}/${testsAfterCount}` : 'n/a';
  const newFailCount = Array.isArray(entry.testsNewFailures) ? entry.testsNewFailures.length : 0;
  const errorPart = entry.error ? ` error=${entry.error}` : '';
  const patchPart = entry.diffPatchPath ? ` patch=${entry.diffPatchPath}` : '';
  return `[entry] brief=${entry.brief || 'n/a'} route=${entry.route || 'n/a'} model=${entry.model || 'n/a'} status=${entry.status || 'unknown'} turns=${entry.turns != null ? entry.turns : 'unmeasured'} wall_s=${wallS} tests=${testsPart} new_failures=${newFailCount}${errorPart}${patchPart}`;
}

function renderMarkdownTable(entries) {
  const header = '| Brief | Route | Model | Status | Turns | Wall (s) | Diff (files/+/-) | New test failures vs baseline | Review verdict | Fix rounds |';
  const sep = '|---|---|---|---|---|---|---|---|---|---|';
  const rows = (entries || []).map((e) => {
    const diff = e.diffStat ? `${e.diffStat.files}/+${e.diffStat.insertions}/-${e.diffStat.deletions}` : 'n/a';
    const wallS = Number.isFinite(e.wallMs) ? (e.wallMs / 1000).toFixed(1) : 'n/a';
    const newFail = Array.isArray(e.testsNewFailures)
      ? (e.testsNewFailures.length === 0 ? 'none' : e.testsNewFailures.join('; '))
      : 'n/a';
    const review = e.review === null || e.review === undefined ? 'pending' : e.review;
    const fixRounds = e.fixRounds === null || e.fixRounds === undefined ? 'pending' : e.fixRounds;
    return `| ${e.brief} | ${e.route} | ${e.model} | ${e.status} | ${e.turns} | ${wallS} | ${diff} | ${newFail} | ${review} | ${fixRounds} |`;
  });
  return [header, sep, ...rows].join('\n');
}

// With `--parallel N` > 1, entries from the SAME route land in
// whatever order their concurrent jobs happen to finish -- sort by (brief, route)
// here, once, at write time, so the results JSON/markdown stay deterministic
// regardless of scheduling. A stable string compare on both fields is enough:
// neither is ever undefined for a real entry (both are always set, even on the
// early error-exit entries in worker-trial.sh).
function sortEntriesByBriefRoute(entries) {
  return (entries || []).slice().sort((a, b) => {
    const briefCmp = String(a && a.brief).localeCompare(String(b && b.brief));
    if (briefCmp !== 0) return briefCmp;
    return String(a && a.route).localeCompare(String(b && b.route));
  });
}

function writeResults({ outDir, entries, meta }) {
  fs.mkdirSync(outDir, { recursive: true });
  const date = (meta && meta.date) || new Date().toISOString().slice(0, 10);
  const jsonPath = path.join(outDir, `worker-trial-${date}.json`);
  const mdPath = path.join(outDir, `worker-trial-${date}.md`);
  const sorted = sortEntriesByBriefRoute(entries);
  fs.writeFileSync(jsonPath, `${JSON.stringify(buildResultsJson(sorted, meta), null, 2)}\n`);
  fs.writeFileSync(mdPath, `${renderMarkdownTable(sorted)}\n`);
  return { jsonPath, mdPath };
}

module.exports = {
  PRIMARY_PORTS,
  TERMINAL_STATUSES,
  NODE_MODULES_ROOTS,
  parseRoutes,
  parseArgs,
  buildDelegatePayload,
  buildCallerIdentity,
  buildTrialScratchPaths,
  shouldRetainWorktreeAfterDelegate,
  buildWorkerReceipt,
  buildWorkerStatusUrl,
  shouldRetainWorktree,
  groupByRoute,
  parseBriefTestCommands,
  pollWorkerStatus,
  lookupJsonlPathFromDb,
  countAssistantTurnsInJsonl,
  deriveTurnsFromReportText,
  deriveTurns,
  planNodeModulesLinks,
  findAncestorNodeModules,
  parseGitDiffStat,
  parseTestResultTsv,
  failingSet,
  newFailures,
  buildResultsJson,
  renderMarkdownTable,
  formatEntryLine,
  sortEntriesByBriefRoute,
  writeResults,
};

// ---------------------------------------------------------------------------
// CLI: the bash script shells out to these subcommands for JSON handling and
// the two HTTP legs (delegate, poll). Never called by the unit tests below --
// they call the exported functions directly.
// ---------------------------------------------------------------------------

async function _readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// The only
// boolean (no-value) flag this subcommand's argv parser has ever needed -- every other
// `--flag` here consumes the next argv slot as its value, so this one name is special-
// cased rather than growing a general boolean-flag syntax nobody else needs yet.
const _CLI_DELEGATE_BOOLEAN_FLAGS = new Set(['inherit-user-settings']);

async function _cliDelegate(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    if (_CLI_DELEGATE_BOOLEAN_FLAGS.has(key)) {
      opts[key] = true;
    } else {
      opts[key] = argv[++i];
    }
  }
  const url = `http://127.0.0.1:${opts.port}/api/sessions/delegate`;
  // Identify this delegate POST like the Memda stdio proxy
  // does -- the runtime bearer from the env (no token -> no Authorization header; the
  // token is never printed) and the lead session id (--parent, else CODEX_THREAD_ID, else
  // CTM_SESSION_ID). Without both, the caller door refuses with 401 caller_unauthenticated
  // (no bearer) or 403 caller_unresolved (no caller id).
  const { callerId, token } = buildCallerIdentity({ parent: opts.parent });
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const body = {
    ...buildDelegatePayload({
      briefPath: opts['brief-path'],
      cwd: opts.cwd,
      route: opts.route,
      model: opts.model,
      title: opts.title,
      agent: opts.agent || 'claude',
      workerProfile: opts['worker-profile'] || 'legacy',
    }),
    parent_agent_session_id: callerId || undefined,
    mcp_servers: opts['mcp-servers']
      ? opts['mcp-servers'].split(',').map((s) => s.trim()).filter(Boolean)
      : undefined,
    inherit_user_settings: opts['inherit-user-settings'] === true ? true : undefined,
    effort: opts.effort,
  };
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  // A non-2xx delegate response (e.g. 400 brief_missing) is an EXPECTED, informative
  // outcome the caller inspects via httpStatus in the printed JSON -- NOT a CLI failure.
  // This CLI must exit 0 either way: worker-trial.sh captures this call as
  // `DELEGATE_JSON="$(node ... delegate ...)"` (an assignment-form command substitution),
  // and under `set -e` a non-zero exit here would silently kill the ENTIRE trial run
  // (every remaining brief x route) the instant one delegate call is refused -- exactly
  // the bug a real /ctm-dev trial run hit (brief_path outside cwd -> 400 -> whole script
  // died with no results file and no per-entry log line).
  // Caller-door refusals (401 caller_unauthenticated / 403 caller_unresolved) arrive as
  // { error, next_step } -- spread into the printed JSON below, so the operator sees the
  // remediation text verbatim; the token never appears in this output.
  process.stdout.write(`${JSON.stringify({ httpStatus: res.status, ...json })}\n`);
}

async function _cliPoll(argv) {
  const opts = { intervalMs: 5000, timeoutMs: 900000 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) opts[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  opts.timeoutMs = Number(opts.timeoutMs);
  opts.intervalMs = Number(opts.intervalMs);
  if (opts.expectedGeneration !== undefined) opts.expectedGeneration = Number(opts.expectedGeneration);
  const statusUrl = buildWorkerStatusUrl({ port: opts.port, sessionId: opts.sessionId });
  const fetchStatus = async () => {
    const res = await fetch(statusUrl);
    return res.json();
  };
  const result = await pollWorkerStatus({
    fetchStatus,
    timeoutMs: opts.timeoutMs,
    intervalMs: opts.intervalMs,
    expectedGeneration: opts.expectedGeneration ?? null,
  });

  let reportText = (result.lastResult && (result.lastResult.report_text || result.lastResult.last_message)) || '';
  if (!result.timedOut && result.lastResult && result.lastResult.report_present && !reportText) {
    try {
      const res = await fetch(statusUrl);
      const withReport = await res.json();
      reportText = withReport.report_text || withReport.last_message || '';
      result.lastResult = withReport;
    } catch {
      // expected: report can disappear between the terminal poll and this follow-up read
    }
  }

  const turnInfo = deriveTurns({
    agentSessionId: opts.agentSessionId,
    ctmDbPath: opts.ctmDb || null,
    reportText,
    workerStatusTurns: result.lastResult && typeof result.lastResult.turns === 'number' ? result.lastResult.turns : null,
  });

  process.stdout.write(`${JSON.stringify({ ...result, turnInfo })}\n`);
}

async function _cliBuildReceipt(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  const [delegateText = '{}', pollText = '{}'] = (await _readStdin()).split(/\r?\n/).filter(Boolean);
  const receipt = buildWorkerReceipt({
    delegateResult: JSON.parse(delegateText),
    pollResult: JSON.parse(pollText),
    agent: opts.agent || 'claude',
    workerProfile: opts.workerProfile || 'legacy',
    preservedWorktreePath: opts.preservedWorktreePath || null,
    afterTestsStatus: opts.afterTestsStatus || 'ran',
  });
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}

async function _cliShouldRetainWorktree() {
  const pollResult = JSON.parse(await _readStdin());
  process.stdout.write(`${shouldRetainWorktree(pollResult)}\n`);
}

async function _cliTrialScratchPaths(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  process.stdout.write(`${JSON.stringify(buildTrialScratchPaths(opts))}\n`);
}

async function _cliShouldRetainWorktreeAfterDelegate(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  const result = JSON.parse(await _readStdin());
  const responseValid = opts.responseValid === '0' ? false : result.responseValid !== false;
  process.stdout.write(`${shouldRetainWorktreeAfterDelegate({ responseValid, httpStatus: result.httpStatus, delegateResult: result })}\n`);
}

async function _cliPlanNodeModules(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) opts[a.slice(2)] = argv[++i];
  }
  const plan = planNodeModulesLinks({ sourceRoot: opts.source });
  process.stdout.write(`${JSON.stringify(plan)}\n`);
}

async function _cliFindAncestorNodeModules(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) opts[a.slice(2)] = argv[++i];
  }
  const found = findAncestorNodeModules({ sourceRoot: opts.source });
  process.stdout.write(`${JSON.stringify({ path: found })}\n`);
}

async function _cliGroupByRoute(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) opts[a.slice(2)] = argv[++i];
  }
  const briefs = JSON.parse(opts.briefs);
  const routes = JSON.parse(opts.routes);
  process.stdout.write(`${JSON.stringify(groupByRoute(briefs, routes))}\n`);
}

async function _cliFormatEntryLine() {
  const text = await _readStdin();
  const entry = JSON.parse(text);
  process.stdout.write(`${formatEntryLine(entry)}\n`);
}

async function _cliParseBriefTests(argv) {
  const briefPath = argv[0];
  const text = fs.readFileSync(briefPath, 'utf8');
  process.stdout.write(`${JSON.stringify(parseBriefTestCommands(text))}\n`);
}

async function _cliParseDiffStat() {
  const text = await _readStdin();
  process.stdout.write(`${JSON.stringify(parseGitDiffStat(text))}\n`);
}

async function _cliParseTestTsv() {
  const text = await _readStdin();
  const results = parseTestResultTsv(text);
  process.stdout.write(`${JSON.stringify(results)}\n`);
}

async function _cliNewFailures(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) opts[a.slice(2)] = argv[++i];
  }
  const baseline = JSON.parse(fs.readFileSync(opts.baseline, 'utf8'));
  const after = JSON.parse(fs.readFileSync(opts.after, 'utf8'));
  process.stdout.write(`${JSON.stringify(newFailures(baseline, after))}\n`);
}

async function _cliWriteResults(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) opts[a.slice(2)] = argv[++i];
  }
  const entries = JSON.parse(fs.readFileSync(opts.entries, 'utf8'));
  const meta = opts.meta ? JSON.parse(fs.readFileSync(opts.meta, 'utf8')) : {};
  const { jsonPath, mdPath } = writeResults({ outDir: opts.out, entries, meta });
  process.stdout.write(`${JSON.stringify({ jsonPath, mdPath })}\n`);
}

async function _main() {
  const [sub, ...rest] = process.argv.slice(2);
  switch (sub) {
    case 'parse-args':
      process.stdout.write(`${JSON.stringify(parseArgs(rest))}\n`);
      return;
    case 'parse-brief-tests':
      await _cliParseBriefTests(rest);
      return;
    case 'group-by-route':
      await _cliGroupByRoute(rest);
      return;
    case 'plan-node-modules':
      await _cliPlanNodeModules(rest);
      return;
    case 'find-ancestor-node-modules':
      await _cliFindAncestorNodeModules(rest);
      return;
    case 'format-entry-line':
      await _cliFormatEntryLine();
      return;
    case 'delegate':
      await _cliDelegate(rest);
      return;
    case 'poll':
      await _cliPoll(rest);
      return;
    case 'build-receipt':
      await _cliBuildReceipt(rest);
      return;
    case 'should-retain-worktree':
      await _cliShouldRetainWorktree();
      return;
    case 'trial-scratch-paths':
      await _cliTrialScratchPaths(rest);
      return;
    case 'should-retain-after-delegate':
      await _cliShouldRetainWorktreeAfterDelegate(rest);
      return;
    case 'parse-diff-stat':
      await _cliParseDiffStat();
      return;
    case 'parse-test-tsv':
      await _cliParseTestTsv();
      return;
    case 'new-failures':
      await _cliNewFailures(rest);
      return;
    case 'write-results':
      await _cliWriteResults(rest);
      return;
    default:
      process.stderr.write(`worker-trial-lib: unknown subcommand "${sub || ''}"\n`);
      process.exitCode = 1;
  }
}

if (require.main === module) {
  _main().catch((err) => {
    process.stderr.write(`worker-trial-lib: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  });
}

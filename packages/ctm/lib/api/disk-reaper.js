'use strict';

// The
// DISK REAPER's ownership READ — the one question the daily reaper asks CTM before it removes
// anything, per worktree CTM knows on THIS machine: who owns it, and has that owner ended?
//
//   GET /api/disk-reaper/ownership        (auth: 'read' — lib/auth-rules/init/03.js (moved off the
// capped init/02.js with status/run/alarm rows)
//                                          loopback with no credential is the owner, so
//                                          `tools/disk-reaper.js --ctm-url http://127.0.0.1:<port>`
//                                          reads it)
//     200 { machine_id,
//           repos: [absRepoRoot, …],                              // distinct roots CTM manages here
//           worktrees: [{ path,
//                         owners: [{ kind: 'lane'|'session'|'oneoff', id, role: 'em'|null,
//                                    ended: true|false, last_activity_at: ISO|null }] }] }
//
// READ-ONLY BY CONSTRUCTION. This module opens no lock, takes no write transaction, spawns nothing
// and removes nothing; every statement it issues is a bare SELECT through the flip-aware core
// handle. The reaper's own decision is a conjunction of ended + clean + merged + unheld +
// idle, and it re-derives all of those itself — this route answers the FIRST conjunct and nothing
// else, so a stale or wrong answer here can only ever make the reaper MORE conservative (an
// unreadable ownership answer is `ownership: unavailable`).
//
// THE TWO DATA SOURCES ARE DIFFERENT SHAPES AND ARE TREATED DIFFERENTLY. Three of them are SQLite
// tables CTM already writes (program_lanes, startup_tasks, oneoff_attempts — the (1) source
// table of ownership records); the fourth is the LIVE in-memory session map, which exists
// only inside this process and is reachable through exactly one function. That function is
// `_findActiveSessionForWorktree` (server/parts/51-compute-worktree.js:29-37, whose closing test is
// `_isClosingSession` at:24-26) — referenced by name, never a copied body — so it is
// INJECTED here rather than re-implemented.
//
// WHY INJECTED RATHER THAN REQUIRED. lint/dependency-rules.json's ladder puts `lib/**` below
// `lib/kernel` and `lib`; `lib` may not import `server/**`. A module-scope
// `require('../../server/parts/51-compute-worktree')` therefore fails the dependency lint. The boot
// site that already holds that require (server/init/12.js, which configures S.worktreesApi from
// the same `computeWorktree`) calls `configure({ findActiveSessionForWorktree })` before
// `register()`, so production always runs the real matcher. When no matcher is configured the
// session owner still reports from its `startup_tasks` row alone (see `_sessionEnded`) — the route
// never throws and never invents a liveness verdict it has no source for.
//
// Adds the status/run/alarm-check routes to THIS module, so the surface is a
// single `register` over a ROUTES table (the lib/api/brand-window-routes.js shape) and
// `configure` is the injection seam. `register` alone is a COMPLETE wiring for the ownership
// read: it uses only its own fallbacks, which is exactly what tools/generate-route-golden.js
// exercises when it requires every lib/api/*.js and calls `register()`.

const fsp = require('node:fs/promises');

const { registerApiRoutes } = require('../api-router');

// A one-off is ended once it reaches any terminal state. The set is the `oneoff_attempts`
// CHECK constraint's terminal half (lib/migrations/v71-oneoff-attempts.js:64 — spawning, running
// and ending are the live ones), spelled here so a state added to that column has to be classified
// deliberately rather than silently read as "still live".
const ONEOFF_ENDED_STATES = new Set(['landed', 'superseded', 'dropped', 'escalated', 'reaped']);

// `startup_tasks.status`'s running value (db/parts/12-run-migrations.js — the column defaults to
// 'running'); session rule turns on it.
const SESSION_RUNNING_STATUS = 'running';

// The columns this route reads, one SELECT per table. A missing table (a bare harness, or a CTM
// that never ran a program or a one-off) is caught per query and reads as "no rows" — see `_rows`.
const LANE_SQL = 'SELECT ticket_id, ctm_session_id, machine_id, ended_json, placement_json, repo_root FROM program_lanes';
const SESSION_SQL = 'SELECT ctm_session_id, worktree_path, cwd, status, exited_at, last_heartbeat FROM startup_tasks';
// `programs.em_ctm_session_id` is how CTM records a program's EM session (lib/migrations/
// v64-program-store.js:38, written by lib/program/program-ops.js:383) — this is the ONLY source for
// `role: 'em'`.
const EM_SESSION_SQL = 'SELECT em_ctm_session_id FROM programs WHERE em_ctm_session_id IS NOT NULL';
const ONEOFF_SQL = 'SELECT id, worktree_path, state, ended_at, repo_root FROM oneoff_attempts WHERE worktree_path IS NOT NULL';

// -------------------------------------------------------------------------------------------
// Injection seams. Every one has a production fallback, so `register()` alone works.
// -------------------------------------------------------------------------------------------

const SEAM_KEYS = ['findActiveSessionForWorktree', 'dbModule', 'getInstanceIdentity', 'realpath', 'sendJsonResponse', 'job'];
let _deps = {};

/**
 * Optional seam. In production server/init/12.js passes `findActiveSessionForWorktree` (the
 * matcher) and `dbModule`; a test passes stubs.
 *
 * SPARSE, like the sibling modules: a key the caller does not name is left alone, so a second
 * `configure()` can add one seam without restating the others. The one addition is that an explicit
 * `null` CLEARS a seam (it is never a usable value), which is how a caller gets back to the
 * production fallback — the ownership test uses it to prove the real `require('../../db')` path.
 * @param {{ findActiveSessionForWorktree?: Function, dbModule?: object, getInstanceIdentity?: Function,
 *           realpath?: Function, sendJsonResponse?: Function }} deps
 */
function configure(deps = {}) {
  if (!deps || typeof deps !== 'object') return _deps;
  for (const key of SEAM_KEYS) {
    if (deps[key] === undefined) continue;
    if (deps[key] === null) { delete _deps[key]; continue; }
    _deps[key] = deps[key];
  }
  return _deps;
}

/** The core-domain db handle, resolved lazily (lib/api/fleet.js:115's `_coreHandle` idiom). */
function _coreHandle() {
  const dbModule = _deps.dbModule || require('../../db');
  if (!dbModule) return null;
  if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return typeof dbModule.getDb === 'function' ? dbModule.getDb() : null;
}

/** `fs.promises.realpath`, or the injected double; the raw path when the path does not exist. */
async function _realpathOr(p) {
  const raw = p === undefined || p === null ? '' : String(p);
  if (!raw) return '';
  try {
    if (typeof _deps.realpath === 'function') return String(await _deps.realpath(raw));
    return await fsp.realpath(raw);
  } catch {
    return raw; // expected: the path is already gone (the reaper's own case) or on another machine
  }
}

/**
 * One SELECT, read-only. HANDLE: a table this instance has never created reads as "no rows", never
 * as a failed request — the reaper's own rule is that an unknown owner is the SAFE direction
 * and a 500 here would turn every transient read failure into a
 * lost ownership answer for the whole run. A programming error in the SQL would show up as an
 * always-empty table in the route's own tests, which is why this is per-query and not per-route.
 */
function _rows(sql) {
  try {
    const db = _coreHandle();
    if (!db || typeof db.prepare !== 'function') return [];
    return db.prepare(sql).all() || [];
  } catch (error) {
    // HANDLE (not RETHROW): see the doc comment above — an unreadable table degrades to "unowned".
    void error;
    return [];
  }
}

/** "Paths are realpath'd": the real path when it exists, else the stored path unchanged. */

/** `''`/null/undefined -> ''; anything else stringified. `program_lanes.machine_id` is text. */
function _text(v) {
  return v === undefined || v === null ? '' : String(v);
}

/**
 * An ISO-8601 string for a stored timestamp, or null. Two storage shapes reach here and both must
 * read: `startup_tasks.last_heartbeat`/`exited_at` are TEXT datetimes, `oneoff_attempts.ended_at`
 * is INTEGER epoch-milliseconds.
 */
function _isoOrNull(value) {
  const text = _text(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const ms = Number(text);
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The later of several stored timestamps, as ISO-8601; null when none parses. */
function _maxIso(...values) {
  let best = null;
  for (const value of values) {
    const iso = _isoOrNull(value);
    if (iso === null) continue;
    const ms = Date.parse(iso);
    if (best === null || ms > best) best = ms;
  }
  return best === null ? null : new Date(best).toISOString();
}

/**
 * The live-session read for a worktree path — matcher, never a copy of it.
 *
 * `includeClosing` is the whole point: the helper's `includeClosing: false` drops
 * a session the owner already closed — "CLOSING, not a user of its worktree"
 * (server/parts/51-compute-worktree.js:24-37) — while the legacy `true` still returns it.
 * exclusion and "after close-accepted it reports `true`" are the two halves of that pair
 * which is why this takes the flag rather than hard-coding one call.
 *
 * @returns {object|null|undefined} the matching session; `null` when the matcher answered "none";
 *   `undefined` when no matcher is configured (or it threw) — the caller then falls back to the
 *   `startup_tasks` row alone rather than guessing at liveness.
 */
function _activeSession(rawPath, includeClosing) {
  const find = _deps.findActiveSessionForWorktree;
  if (typeof find !== 'function') return undefined;
  try {
    return find({ path: rawPath }, { includeClosing }) || null;
  } catch (error) {
    // HANDLE: the matcher is the process's own in-memory read; if it cannot answer we fall back to
    // the persisted row instead of failing the whole route.
    void error;
    return undefined;
  }
}

/** The persisted half of session rule: ended = `status!= 'running'` OR `exited_at` set. */
function _rowEnded(row) {
  const status = _text(row.status).trim();
  return (status && status !== SESSION_RUNNING_STATUS) || !!_text(row.exited_at).trim();
}

/**
 * session rule. Two questions to the same matcher, not a copy of the `_userCloseAccepted`
 * stamp test:
 *
 *   1. `includeClosing:false` — is a session using this worktree right now? Yes -> not ended.
 *   2. `includeClosing:true`  — is a session still in the map at all? If it is in the map ONLY when
 *      closing, the owner has already closed it (`_closing`, 39-handle-kill.js:360, or
 * `_userCloseAccepted`,:391) and says its worktree reports `ended:true` — the session
 *      object lingers in `S.sessions` until its exit teardown, so the map alone cannot say that.
 *
 * With no session in the map for the path (a record from a previous boot) the persisted row decides,
 * which is what the `startup_tasks` half is for.
 */
function _sessionEnded(rawPath, row) {
  const live = _activeSession(rawPath, false);
  if (live) return false; // a session using this worktree is the owner of it, full stop
  if (live === undefined) return _rowEnded(row); // no matcher configured -> the row alone
  const inMap = _activeSession(rawPath, true);
  return inMap ? true : _rowEnded(row);
}

/** `placement_json.workspace.path`, tolerating NULL / non-JSON / a missing nested key. */
function _placementPath(placementJson) {
  const text = _text(placementJson).trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    const workspace = parsed && typeof parsed === 'object' ? parsed.workspace : null;
    return workspace && typeof workspace === 'object' ? _text(workspace.path) : '';
  } catch {
    return ''; // expected: a NULL/empty/non-JSON placement_json reads as "no worktree recorded"
  }
}

/** The EM sessions of this machine's programs (a Set of ctm_session_id strings). */
function _emSessionIds() {
  const ids = new Set();
  for (const row of _rows(EM_SESSION_SQL)) {
    const id = _text(row.em_ctm_session_id).trim();
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * The payload. Reads the tables and the injected matcher; all failure modes degrade rather than
 * throw. ASYNC for one reason only: `fsp.realpath` is the async form (bin/main-thread-lint.js's
 * ratchet forbids a new `*Sync` fs call on the main thread, and a `lib/**` module may not add one).
 */
async function buildOwnership() {
  const identity = (() => {
    const get = _deps.getInstanceIdentity
      || require('../instance-identity-access').getInstanceIdentity;
    try {
      const got = get({ required: false });
      return got && got.instanceId ? _text(got.instanceId) : '';
    } catch (error) {
      // HANDLE: the identity is diagnostic here (the reaper's own header prints it). A boot-order
      // refusal must not cost the run its ownership answer.
      void error;
      return '';
    }
  })();

  const ownersByPath = new Map(); // realpath -> owner[]
  const repos = new Set();
  // One realpath per distinct raw path per request (a path is usually owned by several rows, and the
  // reaper's own worktree is usually read once); the map is per-call, so nothing is remembered
  // across requests — a deleted or newly created path must be re-resolved on the next run.
  const resolved = new Map();
  const real = async (raw) => {
    const key = _text(raw);
    if (resolved.has(key)) return resolved.get(key);
    const value = await _realpathOr(key);
    resolved.set(key, value);
    return value;
  };
  const add = async (rawPath, owner) => {
    const path = await real(rawPath);
    if (!path) return;
    if (!ownersByPath.has(path)) ownersByPath.set(path, []);
    ownersByPath.get(path).push(owner);
  };
  const addRepo = async (rawRoot) => {
    const root = await real(rawRoot);
    if (root) repos.add(root);
  };

  const emSessionIds = _emSessionIds();

  for (const row of _rows(LANE_SQL)) {
    // (lib/program/program-close.js:169-170, lib/program/board.js:66): `machine_id` is a
    // machine instance id and '' means THIS machine — a lane on another box has no worktree here.
    if (_text(row.machine_id).trim()) continue;
    await add(_placementPath(row.placement_json), {
      kind: 'lane',
      id: _text(row.ticket_id),
      role: null,
      ended: !!_text(row.ended_json).trim(),
      // `last_activity_at` is defined only for sessions (max(last_heartbeat, exited_at)); a
      // lane/one-off carries no such column in the source list, so it reads as unknown.
      last_activity_at: null,
    });
    await addRepo(row.repo_root);
  }

  for (const row of _rows(SESSION_SQL)) {
    const rawPath = _text(row.worktree_path).trim() || _text(row.cwd).trim();
    if (!rawPath) continue;
    const id = _text(row.ctm_session_id);
    await add(rawPath, {
      kind: 'session',
      id,
      role: id && emSessionIds.has(id) ? 'em' : null,
      ended: _sessionEnded(rawPath, row),
      last_activity_at: _maxIso(row.last_heartbeat, row.exited_at),
    });
  }

  for (const row of _rows(ONEOFF_SQL)) {
    await add(row.worktree_path, {
      kind: 'oneoff',
      id: _text(row.id),
      role: null,
      ended: ONEOFF_ENDED_STATES.has(_text(row.state).trim()),
      // The one timestamp a one-off carries; null while the
      // attempt is still live, which is exactly when it is not ended either.
      last_activity_at: _isoOrNull(row.ended_at),
    });
    await addRepo(row.repo_root);
  }

  const worktrees = [...ownersByPath.entries()]
    .map(([path, owners]) => ({ path, owners }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return { machine_id: identity, repos: [...repos].sort(), worktrees };
}

function _sendJson(res, status, payload) {
  const send = _deps.sendJsonResponse;
  if (typeof send === 'function') return send(res, status, payload);
  const body = JSON.stringify(payload === undefined ? {} : payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** `GET /api/disk-reaper/ownership` — the read the daily reaper makes once per run. */
async function apiOwnership(_req, res) {
  try {
    _sendJson(res, 200, await buildOwnership());
  } catch (error) {
    // REPORT: the route's only failure mode is a programming error above (every data source
    // degrades on its own). Answer 500 with a name the reaper recognises, and keep the run's
    // "ownership: unavailable" path the caller's decision.
    _sendJson(res, 500, {
      error: 'ownership_unavailable',
      detail: _text(error && error.message).slice(0, 500),
    });
  }
}

// -------------------------------------------------------------------------------------------
// The status/run/alarm-check routes. The JOB is injected through `configure`
// (server/parts/60-run-boot.js creates it and hands it over); `register()` still works without one and
// every handler answers 503 until the boot wires it, so `tools/generate-route-golden.js` can require and
// register this module alone.
// -------------------------------------------------------------------------------------------

/** 503 with a name the caller recognises when boot has not injected the job yet. */
function _jobOrNull(res) {
  const job = _deps.job;
  if (!job || typeof job !== 'object') {
    _sendJson(res, 503, { error: 'job_unavailable' });
    return null;
  }
  return job;
}

/** `?dry=1` on the run URL. A malformed URL is never dry-bypassed -> apply. */
function _isDryRequest(req) {
  try {
    return new URL(String((req && req.url) || ''), 'http://localhost').searchParams.get('dry') === '1';
  } catch {
    // expected: an unparsable URL cannot carry the dry flag, so the run is the apply form.
    return false;
  }
}

/** `GET /api/disk-reaper/status`. */
async function apiStatus(_req, res) {
  const job = _jobOrNull(res);
  if (!job) return;
  try {
    _sendJson(res, 200, await job.status());
  } catch (error) {
    // REPORT: the job's own reads degrade (`status()` never throws for a missing ledger), so a throw
    // here is a programming error — name it, keep the caller's 500 path.
    _sendJson(res, 500, { error: 'status_unavailable', detail: _text(error && error.message).slice(0, 500) });
  }
}

/** `POST /api/disk-reaper/run?dry=1` — run the CLI now (dry when dry=1), return the RunResult. */
async function apiRun(req, res) {
  const job = _jobOrNull(res);
  if (!job) return;
  const dry = _isDryRequest(req);
  try {
    const record = await job.runReaper({ dry });
    // `runReaper` records failures instead of throwing — surface the outcome, not a 500.
    _sendJson(res, 200, {
      ok: record.ok,
      exitCode: record.exitCode,
      killed: record.killed,
      dry,
      error: record.error,
      run: record.result,
    });
  } catch (error) {
    _sendJson(res, 500, { error: 'run_failed', detail: _text(error && error.message).slice(0, 500) });
  }
}

/** `POST /api/disk-reaper/alarm-check` — run checkAlarm() now, return the alarm block. */
async function apiAlarmCheck(_req, res) {
  const job = _jobOrNull(res);
  if (!job) return;
  try {
    _sendJson(res, 200, await job.checkAlarm());
  } catch (error) {
    _sendJson(res, 500, { error: 'alarm_check_failed', detail: _text(error && error.message).slice(0, 500) });
  }
}

// Exact paths only, so no row can shadow another (the router's prefix/regex scan order is
// irrelevant here). appends status/run/alarm-check rows to this table.
const ROUTES = [
  { method: 'GET', path: '/api/disk-reaper/ownership', handler: (req, res) => apiOwnership(req, res) },
  { method: 'GET', path: '/api/disk-reaper/status', handler: (req, res) => apiStatus(req, res) },
  { method: 'POST', path: '/api/disk-reaper/run', handler: (req, res) => apiRun(req, res) },
  { method: 'POST', path: '/api/disk-reaper/alarm-check', handler: (req, res) => apiAlarmCheck(req, res) },
];

function register() {
  registerApiRoutes('disk-reaper', ROUTES);
}

module.exports = { configure, register, buildOwnership, apiOwnership, apiStatus, apiRun, apiAlarmCheck };

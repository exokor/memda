'use strict';

// The PROBE DOOR HTTP
// surface — the loopback route the `ctm-probe-mcp` stdio shim (bin/ctm-probe-mcp.js) forwards to.
//
//   POST /api/lane-probe/run   body = the request (<= 128 KiB)
//                              -> 200 { ok:true, receipts:[…], budget:{calls_left, wall_ms_left} }
//                              -> 200 { ok:false, reason:'door_unavailable'|'budget_exhausted'|'bad_request'
//                                       |'file_not_at_rev'|'deps_unavailable'|'slot_busy', detail? }
//
// AUTH. Two facts, both required:
//
//   1. the SOCKET peer is loopback (127.0.0.1 /::1 /::ffff:127.0.0.1), and
//   2. `X-CTM-Probe-Token` resolves to a live session through lib/lane-probe/tokens.js.
//
// Either failure is `probe_token_invalid` with HTTP 401. The token IS the caller's identity: a
// `session` field in the body is IGNORED — that is what stops a caller from naming another session
// and probing its repo. `CTM_SESSION_ID` in the environment is never trusted.
//
// FLAG. `CTM_PROBE_DOOR`, read through lib/lane-probe/flags.js, default ON. `'0'` makes every
// route answer `door_unavailable` and nothing runs.
//
// Everything is injectable (`configure`), so the route test drives the handler directly with a stub
// ctx, a stub token store and a stub db module and never binds 3456/3457 or a real repo. The db
// handle is the FLIP-AWARE one (`dbFor('probe_receipts')`, see probeDb below), never the base
// `getDb()`: the base file does not hold a core-domain table after the domain split.
//
// NO MODULE-SCOPE `require('../api-router')` OR `require('../../db')`. Both are
// INJECTED seams now: `configure({ registerApiRoutes, dbModule })` supplies them, and a missing seam is
// a THROW rather than a fallback require. Why the module gives up those two requires: tools/test-impact-graph.js
// counts EVERY static `require()` call site in a file (nested or not), and this module is the only new
// reacher the probe door's test file adds — through `../api-router` -> lib/machine-access-status.js ->
// lib/reach-links.js -> lib/machine-pool.js and through `../../db` -> … -> lib/machine-pool.js. That one
// extra test file pushed five files sitting at 24.99 % of the landing tree's tests to 25.005 %, i.e.
// test-reach-lint `hubFilesOver25Pct 145 > ceiling 140` and the landing was ejected
// (the test-reach diagnosis). The composers that DO hold those requires
// (lib/api/hub-bridge.js's `register()`, tools/generate-route-golden.js's table scan) call
// `configure(...)` before `register()`.

const { isLoopbackAddress } = require('@memda/shared/request-provenance');
const door = require('../lane-probe/door');
const probeTokens = require('../lane-probe/tokens');
// The
// related-sites engine (the ONE implementation) and the brokered ASYNC child launcher it drives
// (Main-thread rule). The launcher is lib/lane-probe/related-git-runner.js, the LEAF that owns the
// brokered `execFile` — re-exported below as `relatedGitRunner` so this module keeps the same surface
// (and the `configure({execFileAsync})` seam) without a second runner, and a terminal-path caller can
// reuse the runner WITHOUT importing this file (see the leaf's header for the reach reason).
const fsp = require('node:fs/promises');
const { relatedGitRunner: runRelatedGit } = require('../lane-probe/related-git-runner');
const { computeRelatedSites } = require('@memda/shared/related-sites');
const { relatedSitesEnabled } = require('../lane-review/final-review-flag');

const TOKEN_HEADER = 'x-ctm-probe-token';
const MAX_BODY_BYTES = 128 * 1024;
// The related-sites route, registered beside `/run` through the same binding.
const RELATED_PATH = '/api/lane-probe/related';

// The one table this route's door reads and writes (lib/storage/probe-receipt-store.js, v91).
const PROBE_TABLE = 'probe_receipts';

let _deps = null;
let _registered = false;

/**
 * Configure the module. A SPARSE merge (the chrome door's own shape), so a later partial `configure`
 * with the seams a test wires never erases what an entrypoint already set: `undefined` leaves a seam
 * as it stands, while an explicit `null` clears it so the module's own default branch runs again.
 *
 * Two seams are REQUIRED by the production composers and have no fallback (see the header):
 * `registerApiRoutes` (the api-router binding `register()` calls) and `dbModule` (the module whose
 * `dbFor(table)` hands the door its receipt table).
 */
function configure(deps = {}) {
  _deps = { ...(_deps || {}) };
  for (const [key, value] of Object.entries(deps || {})) {
    if (value !== undefined) _deps[key] = value;
  }
  return _deps;
}

/** Reset every seam (tests only). */
function _resetForTests() {
  _deps = null;
}

/** The flag, at CALL time so a test can flip CTM_PROBE_DOOR per-process. */
function enabled() {
  if (_deps && typeof _deps.enabled === 'function') return _deps.enabled() !== false;
  return door.probeDoorEnabled();
}

/** The session token store; production is the one process-wide store. */
function tokenStore() {
  if (_deps && _deps.tokenStore) return _deps.tokenStore;
  return probeTokens.probeTokenStore();
}

/**
 * The FLIP-AWARE handle for the door's own table, resolved PER CALL (never cached at load).
 *
 * `probe_receipts` is classified `'core'` (lib/db-domain-tables.js), so after the domain split the
 * BASE handle `getDb()` returns no longer holds it — the base file carries only
 * `_retired_split__probe_receipts`, and every `probe_run` died with
 * `deps_unavailable: no such table: probe_receipts` on a flipped DB (dev-instance verification
 * `dbFor(table)` is the accessor the other core-table callers resolve through
 * (db/parts/05-migrate-to.js's v91 ensure resolves `program_lanes` with it;
 * lib/agent-memory-bootstrap.js resolves `memory_injections`), and it re-reads the split flag and the
 * per-domain flip state on every call — which is why this is a function, not a module-level const.
 */
function probeDb() {
  const dbModule = _deps && _deps.dbModule;
  if (!dbModule || typeof dbModule.dbFor !== 'function') {
    throw new Error('lane-probe: configure({ dbModule }) must be called before a probe run reads its receipts — this module holds no `db` require (see the module header)');
  }
  return dbModule.dbFor(PROBE_TABLE);
}

/**
 * The `requester_role` a receipt carries (store.js REQUESTER_ROLES).
 *
 * Derived from the session record's OWN markers, because `session.role` is never written by any
 * create/resume path (grep `\\.role = ` under lib/session-create: nothing sets it) — so a role read
 * only from `session.role` is always the `'worker'` fallback, and a REVIEW-profile worker's receipts
 * wrongly read `worker`. The create path stamps `agentRole = 'worker'` (delegate-worker/parts/
 * 01-read-worker.js, worker-continuation.js, worker-observability.js) and `_workerProfile`
 * ('implementation' | 'review' | 'legacy'), and a lead session carries `agentRole = 'lead'`
 * (worker-launch-sandbox.js). Precedence: the worker profile, then agentRole, then an explicitly set
 * `role` (back-compat for a caller that already threads one), then `'worker'`.
 */
function roleForSession(session) {
  if (!session || typeof session !== 'object') return 'worker';
  if (session._workerProfile === 'review') return 'reviewer';
  if (session.agentRole === 'worker') return 'worker';
  if (session.agentRole === 'lead') return 'lead';
  if (['lead', 'worker', 'reviewer'].includes(session.role)) return session.role;
  return 'worker';
}

/**
 * The door context for one resolved session id. Production looks the CTM session up and builds
 * `door.productionContext`; a test injects its own `ctxFor`.
 */
function ctxFor(sessionId) {
  if (_deps && typeof _deps.ctxFor === 'function') return _deps.ctxFor(sessionId);
  const session = require('../../server-state').getSession(String(sessionId)) || {};
  const role = roleForSession(session);
  return door.productionContext({
    id: String(sessionId),
    role,
    cwd: session.cwd || session.worktree_path || process.cwd(),
    laneTicketId: session.laneTicketId == null ? null : String(session.laneTicketId),
    generationStartedAt: Number.isFinite(session.createdAt) ? session.createdAt : 0,
  }, {
    db: probeDb(),
    // The receipt WRITE goes through the db-owner worker (5,000 ms lock wait); `db` above
    // stays the main-thread READ handle that `readBudget`/receipt lookups use. In production
    // `dbModule` is db-owner-client.js (lib/api/hub-bridge.js), whose Proxy forwards
    // `insertProbeReceipt` to the worker and every other member (`dbFor`) to the raw db module.
    insertReceipt: (row) => _deps.dbModule.insertProbeReceipt(row),
  });
}

function _send(res, statusCode, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, statusCode, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

/**
 * Read the request body (<= MAX_BODY_BYTES), or `{ failure }` for a body this route must refuse.
 * Never rejects.
 */
async function _readBody(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') {
    try {
      const parsed = await _deps.readJsonRequestBody(req);
      return parsed && typeof parsed === 'object' ? { body: parsed } : { body: {} };
    } catch (error) {
      // HANDLE: the injected reader names its own two refusals; anything else is "not a body this
      // route can parse" (REPORTed by the 400 the caller sends).
      return { failure: error && error.code === 'body_too_large' ? 'too_large' : 'invalid_json' };
    }
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return { failure: 'too_large' };
      chunks.push(chunk);
    }
  } catch (error) {
    // REPORT via invalid_json: a body stream that errors mid-read is not a body this route can parse.
    console.warn(`[lane-probe] request body read failed: ${error && error.message ? error.message : error}`);
    return { failure: 'invalid_json' };
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return { body: {} };
  try {
    const parsed = JSON.parse(raw);
    return { body: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch {
    // expected: the bytes are not JSON — the caller answers 400 `bad_request`
    return { failure: 'invalid_json' };
  }
}

/**
 * The two gates every probe route shares. Returns `{ sessionId }` when the caller is admitted, or null
 * after the refusal has been SENT (the handler then just returns).
 */
async function _admit(req, res) {
  if (!enabled()) {
    _send(res, 200, { ok: false, reason: 'door_unavailable', detail: 'CTM_PROBE_DOOR=0 on this machine' });
    return null;
  }
  const address = String((req && req.socket && req.socket.remoteAddress) || '');
  if (!isLoopbackAddress(address)) {
    _send(res, 401, { ok: false, reason: 'probe_token_invalid', detail: 'the probe door is loopback-only; the caller socket is not 127.0.0.1/::1' });
    return null;
  }
  const token = String((req && req.headers && req.headers[TOKEN_HEADER]) || '').trim();
  let sessionId = null;
  if (token) {
    try {
      sessionId = await tokenStore().resolve(token);
    } catch (error) {
      // REPORT via the 401 below: an unreadable token store proves nothing about the caller
      console.warn(`[lane-probe] token resolve failed: ${error && error.message ? error.message : error}`);
      sessionId = null;
    }
  }
  if (!sessionId) {
    _send(res, 401, { ok: false, reason: 'probe_token_invalid', detail: 'X-CTM-Probe-Token is missing or does not name a live session' });
    return null;
  }
  return { sessionId: String(sessionId) };
}

/** `POST /api/lane-probe/run`. */
async function handleRun(req, res) {
  const admitted = await _admit(req, res);
  if (!admitted) return true;
  const read = await _readBody(req);
  if (read.failure === 'too_large') {
    return _send(res, 413, { ok: false, reason: 'bad_request', detail: `request body exceeds ${MAX_BODY_BYTES} bytes` });
  }
  if (read.failure === 'invalid_json') {
    return _send(res, 400, { ok: false, reason: 'bad_request', detail: 'request body is not valid JSON' });
  }
  let outcome;
  try {
    outcome = await door.runProbe(read.body || {}, ctxFor(admitted.sessionId));
  } catch (error) {
    // REPORT via a named reason: a ctx/db fault must answer the caller rather than 500.
    console.warn(`[lane-probe] runProbe threw: ${error && error.message ? error.message : error}`);
    return _send(res, 200, { ok: false, reason: 'deps_unavailable', detail: String((error && error.message) || error) });
  }
  return _send(res, 200, outcome);
}

/**
 * The test seam's async execFile, or `undefined` (so the leaf's own brokered default runs). A seam is
 * PROMISE-shaped, exactly like the default: `(file, args, options) => Promise<{stdout, stderr}>`,
 * rejecting on a non-zero exit/kill — which lets the leaf's classification be driven with a stubbed
 * child error. `configure({ execFileAsync: null })` clears it (see configure's sparse merge).
 */
function _execFileAsync() {
  if (_deps && typeof _deps.execFileAsync === 'function') return _deps.execFileAsync;
  return undefined;
}

/**
 * The async git runner `computeRelatedSites` drives (the worker-progress.js#runGit pattern).
 * The runner ITSELF lives in the leaf lib/lane-probe/related-git-runner.js (one runner, and a
 * terminal-path caller reuses it without importing this file — see that module's header for the
 * test-reach reason). This wrapper is this module's surface for it: it keeps `relatedGitRunner(cwd)` and
 * threads `configure({execFileAsync})` into the leaf's seam; the leaf's own default is the brokered
 * promisified `execFile` from lib/process-launch.js (main-thread rule — no sync child,
 * no `node:child_process`).
 */
function relatedGitRunner(cwd) {
  return runRelatedGit(cwd, { execFileAsync: _execFileAsync() });
}

/**
 * The cwd the related route computes on: the session row's `cwd`, else the ctx's own, else
 * `null`. It deliberately does NOT fall back to `process.cwd()`: for a session with no cwd that would
 * compute the related list on CTM's OWN repository, which is never the caller's change.
 */
function relatedCwd(ctx) {
  if (ctx && ctx.session && typeof ctx.session.cwd === 'string' && ctx.session.cwd) return ctx.session.cwd;
  if (ctx && typeof ctx.cwd === 'string' && ctx.cwd) return ctx.cwd;
  return null;
}

/**
 * `POST /api/lane-probe/related`. Same admission as `/run` (`_admit`: loopback + token →
 * 401 `probe_token_invalid`), then the related-sites flag (`CTM_RELATED_SITES`): OFF answers 200
 * `related_sites_disabled` and computes nothing (a stale shim cannot bypass the door's own check).
 * A session with no cwd answers 200 `no_cwd` (never CTM's own tree). ON runs the ONE engine on the
 * session's cwd through the async git runner above. Read-only: it writes no receipt and settles nothing.
 */
async function handleRelated(req, res) {
  const admitted = await _admit(req, res);
  if (!admitted) return true;
  if (!relatedSitesEnabled()) {
    return _send(res, 200, { ok: false, reason: 'related_sites_disabled', detail: 'CTM_RELATED_SITES=0 on this machine' });
  }
  const cwd = relatedCwd(ctxFor(admitted.sessionId));
  if (!cwd) {
    return _send(res, 200, { ok: false, reason: 'no_cwd', detail: 'session has no cwd' });
  }
  let result;
  try {
    result = await computeRelatedSites({
      cwd,
      run: relatedGitRunner(cwd),
      readFile: (absPath) => fsp.readFile(absPath, 'utf8'),
    });
  } catch (error) {
    // REPORT via a named reason: the engine never rejects, but a ctx/runner fault must answer the caller
    // rather than 500.
    console.warn(`[lane-probe] computeRelatedSites threw: ${error && error.message ? error.message : error}`);
    return _send(res, 200, { ok: false, reason: 'git_failed', detail: String((error && error.message) || error) });
  }
  return _send(res, 200, { ok: result.ok === true, ...result });
}

/**
 * The api-router binding `register()` needs, or a throw naming the fix. It is INJECTED — this module
 * holds no `../api-router` require (see the header) — so an unconfigured `register()` is a loud
 * refusal, never a silent no-op that would leave the route missing from the table.
 */
function _registerApiRoutesFn() {
  const fn = _deps && _deps.registerApiRoutes;
  if (typeof fn !== 'function') {
    throw new Error('lane-probe: configure({ registerApiRoutes }) must be called before register() — this module holds no `api-router` require (see the module header)');
  }
  return fn;
}

// Idempotent, the same shape as lib/api/chrome-door.js#register: this module is reachable on its own
// (tools/generate-route-golden.js calls every lib/api/*.js register() in turn) AND from the server's
// composition entrypoint, so a second call must be a no-op rather than a duplicate-route throw.
function register() {
  if (_registered) return;
  const registerApiRoutes = _registerApiRoutesFn();
  _registered = true;
  registerApiRoutes('lane-probe', [
    { method: 'POST', path: '/api/lane-probe/run', handler: (req, res) => handleRun(req, res) },
    { method: 'POST', path: RELATED_PATH, handler: (req, res) => handleRelated(req, res) },
  ]);
}

function _resetRegistrationForTests() {
  _registered = false;
}

module.exports = {
  register,
  configure,
  _resetForTests,
  _resetRegistrationForTests,
  handleRun,
  handleRelated,
  relatedGitRunner,
  relatedCwd,
  ctxFor,
  roleForSession,
  enabled,
  TOKEN_HEADER,
  MAX_BODY_BYTES,
  RELATED_PATH,
  PROBE_TABLE,
};

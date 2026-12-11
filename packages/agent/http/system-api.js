'use strict';

// System API: the three routes the redesigned System
// view reads and runs.
//
//   GET  /api/memda/system                        daemon status + scheduler jobs
//   POST /api/memda/system/maintenance/:action    one of the four maintenance actions
//   GET  /api/memda/mcp/usage?days=30             the Memda MCP tool-usage table
//
// Shaped exactly like http/jobs-api.js: a `handleSystemApi(req, res, url, deps)` that
// returns `false` when the path is not its own, so api-memda.js dispatches to it with one
// line from the pre-dispatch wrapper (handleMemdaApi's body is frozen by
// lint/file-size.config.json).
//
// Shape rules, inherited from the other moved families:
//   - `/system` is COMPOSED from the readers that already exist — the process's own
//     pid/uptime/version, `lib/health.getCodeVersionStatus()` (a pure in-memory read:
//     boot/head sha, build hash, stale), the responder verdict from
//     `brain.getResponderMode()`, and `Scheduler.getInstance().getJobs()`. No new brain
//     SQL, no filesystem read on a request path.
//   - `/mcp/usage` goes through `readBrain` (the read pool) and the day window is clamped
//     to 1..90 by `brain/mcp-usage-store.js`, the one authority for that clamp.
//   - `/system/maintenance/:action` runs the SAME functions the four MCP tools run
//     (lib/maintenance-actions.js) and returns their result verbatim as `{ data }`.
//     `{ confirm: true }` is required — the HTTP gate — and it IS the write confirmation
//     those tools demand (`confirm_write`), so an operator's confirmed click performs the
//     write; `dry_run: true` still wins inside the action.
//
// Read-only apart from the four maintenance actions, which are the operator's own clicks.

const { jsonResponse, readBody } = require('./api-utils');
const { ACTION_NAMES, runMaintenanceAction } = require('../lib/maintenance-actions');

const MEMDA_VERSION = require('../package.json').version;

const MAINTENANCE_ROUTE = /^\/api\/memda\/system\/maintenance\/([a-z0-9-]+)$/;
const USAGE_DAYS_DEFAULT = 30;

function errorStatus(error) {
  if (!error) return 500;
  if (error.code === 'BODY_TOO_LARGE') return 413;
  if (['MEMDA_QUERY_QUEUE_FULL', 'MEMDA_QUERY_SERVICE_UNAVAILABLE'].includes(error.code)) return 503;
  return 500;
}

function errorBody(error) {
  return {
    error: (error && error.code) || 'internal_error',
    message: String((error && error.message) || error || 'unknown error'),
  };
}

// The daemon block: identity, liveness, the responder verdict and the code
// generation this process loaded vs. what is on disk now.
function daemonBlock(brain) {
  const responder = brain && typeof brain.getResponderMode === 'function' ? brain.getResponderMode() : null;
  const code = require('../lib/health').getCodeVersionStatus();
  return {
    pid: process.pid,
    uptime: process.uptime(),
    version: MEMDA_VERSION,
    responder_mode: responder ? responder.mode : null,
    responder_source: responder ? responder.source : null,
    code: {
      boot_sha: code.bootSha || null,
      head_sha: code.headSha || null,
      build_hash: code.buildHash || null,
      disk_build_hash: code.diskBuildHash || null,
      stale: !!code.stale,
      // The boot-frozen memory capability report, passed through VERBATIM (same object the
      // /healthz `code` carries) after the existing keys — append-only, so an older reader of this
      // projection keeps working and an unreported report stays null.
      memory: code.memory || null,
    },
  };
}

// The scheduler rows. `quiet` on purpose: with no scheduler in this process the surface
// shows an empty table rather than a 503, because the daemon block above is still true.
function schedulerRows() {
  const { Scheduler } = require('../lib/scheduler');
  const sched = Scheduler.getInstance ? Scheduler.getInstance() : null;
  if (!sched || typeof sched.getJobs !== 'function') return [];
  return sched.getJobs().map((job) => ({
    name: job.name,
    pool: job.pool || null,
    last_run_at: job.lastRunAt || null,
    // In-memory only: the scheduler does not persist a "last success" (see the
    // state comment in lib/scheduler.js) — null until the job completes once in
    // this process.
    last_ok_at: job.lastSuccessAt || null,
    next_eligible_at: job.nextEligibleAt || null,
    consecutive_failures: Number(job.consecutiveFailures) || 0,
    last_error: job.lastError || null,
  }));
}

function handleSystemApi(req, res, url, deps = {}) {
  const { brain, readBrain } = deps;
  const p = url.pathname;
  const m = req.method;

  // GET /api/memda/system — daemon + internal scheduler jobs.
  if (p === '/api/memda/system' && m === 'GET') {
    try {
      return jsonResponse(res, { daemon: daemonBlock(brain), scheduler: schedulerRows() }), true;
    } catch (error) {
      // REPORT: the daemon block or the scheduler reader threw (a torn-down scheduler,
      // an unavailable health module) — answer with the reason instead of a dead socket.
      return jsonResponse(res, errorBody(error), errorStatus(error)), true;
    }
  }

  // POST /api/memda/system/maintenance/:action — the four maintenance actions.
  if (p.startsWith('/api/memda/system/maintenance/') && m === 'POST') {
    const match = p.match(MAINTENANCE_ROUTE);
    const action = match ? match[1] : '';
    if (!ACTION_NAMES.includes(action)) {
      return jsonResponse(res, {
        error: 'unknown_action',
        message: `unknown maintenance action: ${action || '(none)'}`,
        actions: ACTION_NAMES,
      }, 404), true;
    }
    readBody(req).then((body) => {
      const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      if (payload.confirm !== true) {
        return jsonResponse(res, {
          error: 'confirmation_required',
          message: 'maintenance actions write Memda state: send { "confirm": true } in the body',
        }, 400);
      }
      const args = { ...payload };
      delete args.confirm;
      // The HTTP confirm gate IS the tools' write confirmation; `dry_run: true` still
      // short-circuits inside requireWriteConfirmation (lib/maintenance-actions.js).
      if (args.confirm_write === undefined) args.confirm_write = true;
      return Promise.resolve(runMaintenanceAction(action, args, { brain }))
        .then((result) => jsonResponse(res, { data: result === undefined ? null : result }))
        .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    }).catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // GET /api/memda/mcp/usage?days=30 — the Memda MCP tool-usage table.
  if (p === '/api/memda/mcp/usage' && m === 'GET') {
    const raw = url.searchParams.get('days');
    const days = raw === null || raw.trim() === '' ? USAGE_DAYS_DEFAULT : Number(raw);
    Promise.resolve(readBrain('getMcpToolUsage', [{ days }]))
      .then((result) => jsonResponse(res, {
        rows: (result && result.rows) || [],
        since_day: (result && result.since_day) || null,
        // The additive per-client/surface/outcome/reason breakdown beside the legacy
        // rows — the legacy rows/since_day above are unchanged, and an older store simply reports none.
        breakdown: (result && result.breakdown) || [],
      }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  return false;
}

module.exports = { handleSystemApi };

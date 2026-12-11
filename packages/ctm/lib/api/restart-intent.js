'use strict';

// The HTTP surface of the
// one-per-box "restart when idle" intent.
//
//   GET    /api/restart/intent           read the current intent (or null)
//   POST   /api/restart/intent           create/replace it and launch the detached helper
//   DELETE /api/restart/intent           cancel a pending intent (SIGTERM the helper, if alive)
//   POST   /api/restart/intent/expired   the helper's "still waiting" report → ONE owner notice
//
// The POST fence is the SAME requester fence `/api/restart/ctm` uses (lib/restart-ledger.js
// `guardApiRestart`): an unattributed caller is refused 409 and ledgered, exactly as a restart is.
// The only box guard re-applied here is `no_env` (the box must be CTM-managed) — a dev instance is
// NOT refused (design decision "Intent runs on dev instances"), and the `ctm.fleetSelfRestart` freeze
// is deliberately NOT read (an intent is the owner's own request, like POST /api/restart/ctm).
//
// The launcher reuses lib/fleet-update.js's exported `_spawnFleetApplyDetached` — the SAME detached
// spawn `scheduleFleetIdleRestart` uses, so no new process-launch site exists. That helper carries
// exactly one positional tail token and its `systemd-run` shape forwards no custom env, so the id rides
// the tail itself (`--idle-restart:<id>`, `:` being legal in a systemd unit name) AND the child env
// (`CTM_RESTART_INTENT_ID`); tools/fleet-apply.js accepts `--idle-restart --intent <id>` too, for a
// direct CLI run.

const path = require('node:path');
const fleetUpdate = require('../fleet-update');
const intentStore = require('../restart-intent');
const { guardApiRestart } = require('../restart-ledger');
const { restartRefusalReason } = require('../restart-guard');
// The ONE owner predicate — the SAME one
// lib/api/worktrees.js#apiRestartMemda uses. Owner status is never read from a label, a source or a
// header; it comes only from this predicate's `via`/`reason`.
const { ownerRestartPrincipal } = require('../restart-owner');
const mobileNotifications = require('../mobile-notification-dispatcher');
const { defaultRestartIntentExpiredNotice } = mobileNotifications;
const procInfo = require('@memda/shared/platform/proc-info');

const MAX_BODY_BYTES = 64 * 1024;

let _deps = {
  env: null,
  spawnHelper: null,
  isAlive: null,
  kill: null,
  notify: null,
  log: null,
  // The owner predicate's injectable deps, the same shape
  // lib/api/worktrees.js#apiRestartMemda (see its configure()) accepts. Production passes none (see
  // registerApiRoutes): `ownerAuthOf` is lazily required inside ownerRestartPrincipal, so an
  // authenticated owner request is still recognised.
  wss: undefined,
  ownerAuthOf: undefined,
  liveSocketByClientId: undefined,
};

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      bytes += buf.length;
      if (bytes > limit) {
        reject(new Error('body_too_large'));
        try { req.destroy(); } catch { /* expected: an already-destroyed request ignores a second destroy */ }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// The root the launcher resolves `tools/fleet-apply.js` against. Derived from lib/fleet-update.js's OWN
// module directory — three levels above it — rather than from this file's, because the two directories
// sit at different depths (`lib/api/` vs `lib/`) and a root one level off resolves to ANOTHER checkout:
// `binScript()` falls back to the core tree and would launch the wrong repo's helper (or, with no core
// tree, throw BIN_DIR_NOT_FOUND and refuse the intent as `no_helper`). Anchoring to the module that owns
// the launch makes the two impossible to disagree, whatever layout the payload ships in.
function repoRoot() {
  return path.resolve(path.dirname(require.resolve('../fleet-update')), '..', '..', '..');
}

// The production launcher: the SAME detached spawn lib/fleet-update.js already owns. The intent id
// rides the tail TOKEN (`--idle-restart:<id>`, read back by tools/fleet-apply.js#parseIntentId) and is
// ALSO exported into the child's env: `_spawnFleetApplyDetached` accepts one positional tail only, and
// its `systemd-run` shape (a systemd-managed box) forwards just CTM_PORT/CTM_DATA_DIR — so an
// env-only handoff would be silently dropped on the deployment target, and the helper would run the
// plain fleet wait instead of serving the intent.
async function defaultSpawnHelper(args, launch) {
  const intentId = intentIdFromArgs(args);
  const launched = await fleetUpdate._spawnFleetApplyDetached(`${fleetUpdate.IDLE_RESTART_FLAG}:${intentId}`, {
    repoRoot: launch.repoRoot,
    dataDir: launch.dataDir,
    port: launch.port,
    platform: launch.platform,
    env: { ...launch.env, CTM_RESTART_INTENT_ID: intentId },
  });
  return launched || {};
}

/** The argv this handler hands the launcher: `['--idle-restart', '--intent', <id>]`. */
function intentHelperArgv(intentId) {
  return ['--idle-restart', '--intent', intentId];
}

function intentIdFromArgs(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  const i = list.indexOf('--intent');
  return i >= 0 && list[i + 1] ? list[i + 1] : '';
}

// The production owner-notice transport: the process's EXISTING shared dispatcher, resolved LAZILY on
// every call -- the exact closure `server/parts/60-run-boot.js#bootInhibitorNotice` hands its own
// notice, so the notice rides the same owner-facing phone channel as the boot alerts. Lazy matters: a
// notice raised before boot finished building the dispatcher still delivers, and a process that never
// builds one (a CLI, a bare unit test) resolves to `undefined` and keeps the console line alone.
function defaultNotify(message) {
  const dispatcher = mobileNotifications.getSharedMobileNotificationDispatcher();
  return dispatcher && typeof dispatcher.dispatch === 'function' ? dispatcher.dispatch(message) : undefined;
}

function resolveDeps() {
  const env = _deps.env || process.env;
  return {
    env,
    spawnHelper: _deps.spawnHelper || defaultSpawnHelper,
    isAlive: _deps.isAlive || undefined,
    readStartToken: _deps.readStartToken || ((pid) => procInfo.readProcessStartTimeSync(pid)),
    kill: _deps.kill || ((pid) => { try { process.kill(pid, 'SIGTERM'); } catch { /* expected: the helper may already be gone */ } }),
    notify: _deps.notify || defaultNotify,
    log: _deps.log || console,
    // Forwarded so ownerRestartPrincipal can be driven in a unit test. Production
    // leaves them undefined and the predicate falls back to the shared owner-auth decision.
    wss: _deps.wss,
    ownerAuthOf: _deps.ownerAuthOf,
    liveSocketByClientId: _deps.liveSocketByClientId,
  };
}

/** Wire the handler's collaborators. Called at load (defaults) and by a test to inject fakes. */
function configure(deps = {}) {
  _deps = { ..._deps, ...deps };
}

/** Reset every injected collaborator (test-only). */
function resetForTest() {
  _deps = {
    env: null, spawnHelper: null, isAlive: null, kill: null, notify: null, log: null,
    wss: undefined, ownerAuthOf: undefined, liveSocketByClientId: undefined,
  };
}

async function handlePost(req, res, url) {
  const deps = resolveDeps();
  let accepted = null;
  const refused = guardApiRestart(req, res, url, {
    onAccept: (requester) => { accepted = requester; },
  });
  if (refused) return;

  // Owner status comes ONLY from the shared predicate lib/restart-owner.js --
  // the request's own labels (a hostile `X-CTM-Restart-Requester: owner pid=1`, `requester.source`,
  // any header text) are never proof. The verdict is stored on the intent's requester so the detached
  // helper's ledger row can never read a claimed label as verified ownership.
  const principal = ownerRestartPrincipal(req, {
    wss: deps.wss,
    ownerAuthOf: deps.ownerAuthOf,
    liveSocketByClientId: deps.liveSocketByClientId,
  });
  const requester = {
    ...accepted,
    owner: principal.owner === true,
    owner_via: principal.via || principal.reason,
  };

  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    /* expected: a body-less POST carries no scope/deadline and gets the defaults */
    body = {};
  }

  const refusal = restartRefusalReason(deps.env);
  if (refusal === 'no_env') {
    sendJson(res, 409, { ok: false, error: 'restart_refusal', reason: 'no_env' });
    return;
  }

  const scope = typeof body.scope === 'string' && body.scope ? body.scope : 'ctm';
  if (!intentStore.SCOPES.includes(scope)) {
    sendJson(res, 400, { ok: false, error: 'invalid_scope' });
    return;
  }
  const deadlineMs = body.deadline_ms == null ? intentStore.DEFAULT_DEADLINE_MS : Number(body.deadline_ms);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || deadlineMs > intentStore.MAX_DEADLINE_MS) {
    sendJson(res, 400, { ok: false, error: 'invalid_deadline' });
    return;
  }

  const prior = intentStore.readIntent({ env: deps.env, isAlive: deps.isAlive });
  let created;
  try {
    created = intentStore.createOrReplace({
      scope,
      deadlineMs,
      requester,
      env: deps.env,
      isAlive: deps.isAlive,
    });
  } catch (error) {
    // HANDLE: createOrReplace validates its own inputs; a throw here is a caller bug, reported 400
    // rather than crashing the request.
    deps.log.error?.(`[restart-intent] create failed: ${(error && error.message) || error}`);
    sendJson(res, 400, { ok: false, error: 'invalid_intent' });
    return;
  }

  intentStore.appendIntentLedger({
    stage: created.replaced ? 'replaced' : 'created',
    intentId: created.intent.id,
    scope: created.intent.scope,
    deadline_at: created.intent.deadline_at,
    requester: created.intent.requester,
  }, { env: deps.env, logger: deps.log });

  // Idempotence: a second POST REPLACES the pending intent but must NOT launch a second helper
  // while the first is still alive.
  const alreadyServing = created.replaced
    && prior && prior.id === created.intent.id
    && intentStore.helperAlive(prior, { isAlive: deps.isAlive });
  if (!alreadyServing) {
    const launch = {
      repoRoot: repoRoot(),
      dataDir: deps.env.CTM_DATA_DIR,
      port: deps.env.CTM_PORT,
      platform: process.platform,
      env: deps.env,
    };
    let launched;
    try {
      launched = await deps.spawnHelper(intentHelperArgv(created.intent.id), launch);
    } catch (error) {
      deps.log.error?.(`[restart-intent] helper launch failed: ${(error && error.message) || error}`);
      sendJson(res, 409, { ok: false, error: 'restart_refusal', reason: 'no_helper' });
      return;
    }
    const pid = launched && launched.pid ? Number(launched.pid) : null;
    const intent = {
      ...created.intent,
      helper: pid ? { pid, start_token: deps.readStartToken(pid) } : null,
    };
    intentStore.writeIntent(intent, { env: deps.env });
    sendJson(res, 200, { ok: true, intent, replaced: created.replaced });
    return;
  }

  sendJson(res, 200, { ok: true, intent: created.intent, replaced: created.replaced });
}

async function handleGet(req, res) {
  const deps = resolveDeps();
  const intent = intentStore.readIntent({ env: deps.env, isAlive: deps.isAlive });
  sendJson(res, 200, { ok: true, intent });
}

async function handleDelete(req, res) {
  const deps = resolveDeps();
  const prior = intentStore.readIntent({ env: deps.env, isAlive: deps.isAlive });
  if (!prior) {
    sendJson(res, 404, { ok: false, error: 'not_found' });
    return;
  }
  if (!intentStore.isPending(prior)) {
    sendJson(res, 409, { ok: false, error: 'not_pending' });
    return;
  }
  // The helper is SIGTERMed only when ITS pid still carries the recorded start token — a reused pid
  // (a different process lifetime) must never be signalled.
  const live = intentStore.helperAlive(prior, { isAlive: deps.isAlive });
  if (live) {
    try { deps.kill(prior.helper.pid); } catch { /* expected: the helper may exit between the check and the signal */ }
  }
  const intent = intentStore.cancel({ env: deps.env, isAlive: deps.isAlive });
  intentStore.appendIntentLedger({
    stage: 'cancelled',
    intentId: prior.id,
    scope: prior.scope,
    deadline_at: prior.deadline_at,
    requester: prior.requester,
    blockers: prior.last_blockers,
    verdict: 'cancelled',
  }, { env: deps.env, logger: deps.log });
  sendJson(res, 200, { ok: true, intent });
}

async function handleExpired(req, res, url) {
  const deps = resolveDeps();
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    /* expected: the intent id may also ride the query string */
    body = {};
  }
  const intentId = String(body.intentId || (url && url.searchParams.get('intent')) || '');
  const intent = intentStore.readIntent({ env: deps.env, isAlive: deps.isAlive });
  // ONE notice per call: the helper calls this exactly once on `busy_timeout`. The notice wording and
  // the `restart_intent_expired` category live in lib/mobile-notification-dispatcher.js.
  await defaultRestartIntentExpiredNotice({
    intentId: intentId || (intent && intent.id) || '',
    blockers: (intent && intent.last_blockers) || [],
    deadline_at: intent && intent.deadline_at,
    body: expiredBody(intent),
  }, { dispatch: deps.notify });
  sendJson(res, 200, { ok: true });
}

// The restart message: "Restart still waiting on <labels> after <duration>". Labels are the blocker
// labels (never a private reason); duration is derived from created_at → deadline_at, both ISO.
function expiredBody(intent) {
  const labels = ((intent && intent.last_blockers) || []).map((b) => b.label).filter(Boolean);
  const onWhat = labels.length ? labels.slice(0, 3).join(', ') : 'a busy box';
  return `Restart still waiting on ${onWhat} after ${formatDuration(intent)}`;
}

function formatDuration(intent) {
  const created = Date.parse((intent && intent.created_at) || '');
  const deadline = Date.parse((intent && intent.deadline_at) || '');
  const ms = Number.isFinite(created) && Number.isFinite(deadline) ? Math.max(0, deadline - created) : 0;
  const minutes = Math.round(ms / 60000);
  if (minutes <= 0) return 'the deadline window';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${hours} h`;
}

module.exports = {
  configure,
  resetForTest,
  handleGet,
  handlePost,
  handleDelete,
  handleExpired,
  expiredBody,
};

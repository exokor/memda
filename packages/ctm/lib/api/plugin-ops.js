'use strict';

// CTM's half of plugin remote-op routing — the ONE owner resolver in the fleet.
//
//   POST /api/plugins/ops   body { pluginId, op, args, owner, scope }
//     scope: 'local'    -> run the op through THIS machine's local Memda and return its answer.
//                          A local request is TERMINAL: it is never forwarded again (the
//                          no-recursion invariant; this module is the only owner resolver).
//     scope: 'forward'  -> resolve the owner. When this machine owns the op that is the same local
//                          call. Else, when THIS CTM is the hub, match the spec against a
//                          `machineRows()` row and forward ONE request to that machine's CTM with
//                          `scope: 'local'`. Else (this CTM is a box and the owner is elsewhere)
// answer `owner_unreachable` naming.
//
// The transport hops existing legs and invents no trust: Memda reaches this route over loopback
// (the auth wall's loopback shortcut grants every scope — lib/auth-context.js), a peer CTM over the
// peer bearer (lib/auth-rules.js row `{ peerControl: true }`), and this module reaches a peer CTM
// via lib/remote-machine-proxy.js's `forwardMachineHttp`.
//
// Pattern copied from lib/session-context-locator.js (`resolveDeps`, one forwarded request carrying
// `scope=local` as the no-recursion invariant) and lib/api/hub-bridge.js (module-level `_deps`
// set by `configure()`, `_send`/`_readJson` helpers, bridge failures are DATA with HTTP 200).
// Every external call goes through `deps`, so requiring this file from a unit test never wires the
// machine registry, the peer proxy, the Memda client or the identity store.

const { registerApiRoutes } = require('../api-router');

const ROUTE_PATH = '/api/plugins/ops';
/** The Memda side of the SAME shape (packages/agent/lib/plugin-remote.js), dialled over loopback. */
const MEMDA_OPS_PATH = '/api/memda/plugins/ops';
const DEFAULT_TIMEOUT_MS = 8000;

let _deps = null;

/** Boot seam (same shape as lib/api/machine-pool.js / lib/api/hub-bridge.js). */
function configure(deps = {}) {
  _deps = deps;
}

const TIMED_OUT = Symbol('plugin-ops:timed-out');

/**
 * owner-spec vocabulary, exactly the rule op registration uses
 *   'hub'          -> the machine whose role is 'hub'
 *   '<instanceId>' -> packages/shared/host-identity.js defaultInstanceId
 *   '<hostname>'   -> os.hostname(), or its FQDN form (`box-a.internal`)
 * Returns true/false, or null when this machine's identity cannot answer the question.
 */
function isOwnerSpec(machine, ownerSpec) {
  const asText = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const spec = asText(ownerSpec);
  if (!spec) return null;
  if (!machine || typeof machine !== 'object') return null;
  const specLc = spec.toLowerCase();
  const role = asText(machine.role);
  if (specLc === 'hub') {
    if (role === null || role.toLowerCase() === 'unknown') return null;
    return role.toLowerCase() === 'hub';
  }
  const instanceId = asText(machine.instanceId);
  const displayName = asText(machine.displayName);
  if (!instanceId && !displayName) return null;
  const idLc = instanceId ? instanceId.toLowerCase() : null;
  const nameLc = displayName ? displayName.toLowerCase() : null;
  if (idLc === specLc || nameLc === specLc) return true;
  if (nameLc && nameLc.startsWith(`${specLc}.`)) return true;
  return false;
}

/** The machine-registry row an owner spec names, or null (the literal 'hub' names no row). */
function findMachineRow(rows, ownerSpec) {
  const spec = String(ownerSpec == null ? '' : ownerSpec).trim().toLowerCase();
  if (!spec || spec === 'hub') return null;
  return (Array.isArray(rows) ? rows : []).find((row) => {
    if (!row || typeof row !== 'object') return false;
    const id = String(row.instanceId || '').toLowerCase();
    const name = String(row.displayName || '').toLowerCase();
    return id === spec || name === spec || (name !== '' && name.startsWith(`${spec}.`));
  }) || null;
}

/**
 * This machine's identity for owner resolution: `{ instanceId, displayName, role }`. `role` is 'box'
 * while a hub link is open (lib/hub-bridge-box.js `status()` answers only 'box' or 'none'), else
 * 'hub' — the same "not a box means the home/hub" rule packages/agent/lib/derivation-home.js `_classify`
 * applies. A missing identity is '' rather than a guess.
 */
async function productionLocalMachine() {
  let instanceId = '';
  try {
    const identity = require('../instance-identity-access').getInstanceIdentity({ required: false });
    instanceId = String((identity && identity.instanceId) || '');
  } catch { /* expected: no identity before the DB is open — an unknown local id is honest, not a guess */ }
  let role = 'hub';
  try {
    const status = await require('../hub-bridge-box').status({});
    if (status && status.role === 'box') role = 'box';
  } catch { /* expected: no hub link wired means not a box, which is what role 'hub' already says */ }
  // this machine's display name from the ONE policy (machine-self), never os.hostname.
  return { instanceId, displayName: require('../machine-owner-label').machineOwnerName(instanceId, { fallback: '' }), role };
}

/** The production local hop: ONE authenticated POST at this machine's own Memda (loopback). */
async function defaultCallLocalMemda({ pluginId, op, args, signal }) {
  const memdaClient = require('../memda-client');
  const answer = await memdaClient.requestJson(MEMDA_OPS_PATH, {
    method: 'POST',
    body: { pluginId, op, args },
    ...(signal ? { signal } : {}),
  });
  const payload = answer && answer.json;
  if (payload && typeof payload === 'object' && typeof payload.ok === 'boolean') {
    if (payload.ok === true) return { ok: true, result: payload.result };
    return { ok: false, code: String(payload.code || 'owner_unreachable'), detail: payload.detail };
  }
  return { ok: false, code: 'owner_unreachable', detail: `memda_http_${answer && answer.status}` };
}

/** Every external call, resolved once per request from the boot deps plus per-call overrides. */
function _resolveDeps(overrides = {}) {
  const deps = { ...(_deps || {}), ...overrides };
  return {
    readJsonRequestBody: deps.readJsonRequestBody,
    sendJsonResponse: deps.sendJsonResponse,
    localMachine: deps.localMachine || productionLocalMachine,
    machineRows: deps.machineRows || (() => require('../remote-machine-catalog').machineRows()),
    callLocalMemda: deps.callLocalMemda || defaultCallLocalMemda,
    forward: deps.forward || ((request) => require('../remote-machine-proxy').forwardMachineHttp(request)),
    setTimeoutFn: deps.setTimeoutFn || setTimeout,
    clearTimeoutFn: deps.clearTimeoutFn || clearTimeout,
    timeoutMs: Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : DEFAULT_TIMEOUT_MS,
  };
}

function _send(res, deps, status, payload) {
  if (typeof deps.sendJsonResponse === 'function') return deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  return res.end(body);
}

function _readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Race one promise-returning call against the deadline. Never rejects: answers
 * `{ timedOut: true }`, `{ error }` or `{ value }`. The abort is best-effort — a caller that
 * ignores the signal still cannot outlive the race.
 */
async function raceDeadline(run, deadlineMs, deps) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = deps.setTimeoutFn(() => {
      try { if (controller) controller.abort(); } catch { /* expected: abort on an already-settled call */ }
      resolve(TIMED_OUT);
    }, deadlineMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const call = Promise.resolve()
    .then(() => run(controller ? { signal: controller.signal } : {}))
    .then((value) => ({ value }), (error) => ({ error }));
  const outcome = await Promise.race([call, timeout]);
  if (timer) deps.clearTimeoutFn(timer);
  if (outcome === TIMED_OUT) return { timedOut: true };
  return outcome;
}

/**
 * CTM answers the envelope, but a stale/foreign CTM could answer anything; never trust the shape.
 * A non-envelope is `owner_unreachable` (the owner was not reached), with the witness kept in
 * `detail` so the failure is diagnosable without a log dive.
 */
function normalizeEnvelope(value) {
  if (value && typeof value === 'object' && typeof value.ok === 'boolean') {
    if (value.ok === true) return { ok: true, result: value.result };
    return { ok: false, code: String(value.code || 'owner_unreachable'), detail: value.detail };
  }
  return { ok: false, code: 'owner_unreachable', detail: 'memda_ops_bad_answer' };
}

/**
 * Run one op through this machine's local Memda. `scope: 'local'` lands here directly (terminal),
 * and so does a `scope: 'forward'` request whose owner is this machine.
 */
async function callLocal(pluginId, op, args, deps) {
  const outcome = await raceDeadline(
    ({ signal }) => deps.callLocalMemda({ pluginId, op, args, deadlineMs: deps.timeoutMs, signal }),
    deps.timeoutMs,
    deps,
  );
  if (outcome.timedOut) return { ok: false, code: 'owner_unreachable', detail: 'timeout' };
  if (outcome.error) {
    // REPORT: a local Memda that is down or refusing is an unreachable owner, named as such.
    return { ok: false, code: 'owner_unreachable', detail: String((outcome.error && outcome.error.message) || outcome.error) };
  }
  return normalizeEnvelope(outcome.value);
}

/**
 * Forward ONE request to a peer machine's CTM with `scope: 'local'`, so the receiver runs the op and
 * never forwards again (the no-recursion invariant).
 */
async function forwardTo(machine, body, deps) {
  const request = {
    machine,
    pathname: ROUTE_PATH,
    search: '',
    method: 'POST',
    body: JSON.stringify(body),
    deps: { timeoutMs: deps.timeoutMs },
  };
  const outcome = await raceDeadline(() => deps.forward(request), deps.timeoutMs, deps);
  if (outcome.timedOut) return { ok: false, code: 'owner_unreachable', detail: 'timeout' };
  if (outcome.error) {
    return { ok: false, code: 'owner_unreachable', detail: String((outcome.error && outcome.error.message) || outcome.error) };
  }
  const answer = outcome.value;
  if (!answer || answer.ok !== true) {
    return { ok: false, code: 'owner_unreachable', detail: String((answer && (answer.error || answer.code)) || 'machine_unreachable') };
  }
  try {
    return normalizeEnvelope(JSON.parse(answer.text));
  } catch {
    /* expected: a peer CTM that answered a non-JSON body did not answer this op */
    return { ok: false, code: 'owner_unreachable', detail: 'forward_bad_json' };
  }
}

/**
 * Resolve one request to an answer. `scope: 'local'` is answered locally, full stop; anything else
 * is a forward resolution, which can still land on the local call when this machine owns the op.
 */
async function runOp({ pluginId, op, args, owner, scope }, deps) {
  if (scope === 'local') return callLocal(pluginId, op, args, deps);
  const machine = await deps.localMachine();
  if (isOwnerSpec(machine, owner) === true) return callLocal(pluginId, op, args, deps);
  if (machine && machine.role === 'hub') {
    const row = findMachineRow(deps.machineRows(), owner);
    if (row) return forwardTo(row, { pluginId, op, args, owner, scope: 'local' }, deps);
  }
  // REPORT: a box that cannot see the owner does not guess — adds the box→hub lane.
  return { ok: false, code: 'owner_unreachable', detail: 'box→hub forwarding is WP-8b' };
}

/**
 * POST /api/plugins/ops. Always answers a JSON envelope; a malformed body is the only 400, and an
 * unexpected fault still answers 200 with a named `owner_unreachable` — never a bodyless 500.
 */
async function handlePluginOps(req, res, overrides = {}) {
  const deps = _resolveDeps(overrides);
  const read = deps.readJsonRequestBody || _readJson;
  let body = null;
  try {
    body = await read(req);
  } catch {
    return _send(res, deps, 400, { ok: false, code: 'invalid_json' });
  }
  const source = body && typeof body === 'object' ? body : {};
  const pluginId = String(source.pluginId || '').trim();
  const op = String(source.op || '').trim();
  if (!pluginId || !op) return _send(res, deps, 400, { ok: false, code: 'invalid_input' });
  let answer;
  try {
    answer = await runOp({
      pluginId, op, args: source.args, owner: source.owner, scope: source.scope,
    }, deps);
  } catch (error) {
    // REPORT: an unexpected fault is still an owner that could not be reached; name it, never 500.
    answer = { ok: false, code: 'owner_unreachable', detail: String((error && error.message) || error) };
  }
  return _send(res, deps, 200, answer);
}

/** Register the route-table entry (dispatched by lib/api-router.js at the top of handleApi). */
function register() {
  registerApiRoutes('plugin-ops', [
    { method: 'POST', path: ROUTE_PATH, handler: (req, res) => handlePluginOps(req, res) },
  ]);
}

module.exports = {
  ROUTE_PATH,
  MEMDA_OPS_PATH,
  DEFAULT_TIMEOUT_MS,
  configure,
  register,
  handlePluginOps,
  isOwnerSpec,
  findMachineRow,
  productionLocalMachine,
};

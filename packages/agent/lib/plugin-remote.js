'use strict';

// The Memda half of plugin remote-op routing.
//
// A plugin registers an op (`packages/shared/plugin-host` `api.remote.registerOp({ name, owner, handler })`)
// and its tool/provider calls `api.remote.call(name, args)`. This module is the host caller that
// seam delegates to, and it is deliberately plugin-agnostic: it knows an op NAME and an OWNER SPEC,
// never what the op means. Routing rules:
//
//   1. This machine owns the op        -> run `handler(args, { signal })` here, under the deadline.
//   2. This machine does not own it    -> POST ONE `/api/plugins/ops` at the LOCAL CTM with
//                                         `scope: 'forward'`; CTM resolves the owner (it knows the
//                                         machine registry) and is the only hop that may fan out.
//
// The single-hop invariant lives on the CTM side (packages/ctm/lib/api/plugin-ops.js): a
// request that arrives with `scope: 'local'` is executed there and never forwarded again. Forwarding
// through CTM — rather than dialling a peer directly — keeps exactly one owner-resolution rule in the
// fleet and reuses the existing peer-bearer leg instead of inventing a second trust path.
//
// The module also owns the RECEIVING half, `runLocalOp()`, which the loopback-only Memda route
// POST /api/memda/plugins/ops calls. It answers `not_owner` for an op this machine does not own,
// because a receiver must never forward (that is CTM's job).
//
// Every external call goes through the injectable `deps` object; production defaults are loaded
// lazily via require, so requiring this module from a unit test never wires the plugin host, the
// machine registry or the CTM client.
//
// This module is deliberately a LEAF in memda's require graph (tools/dependency-lint.js holds the
// fleet at zero cycles): it requires only `packages/shared/plugin-host`, `lib/ctm-endpoint`, `lib/env-flags`
// and `packages/shared/host-identity`, and NOT the rich hub lane (memory/hub-bridge-client.js reaches
// mcp-contract.js -> lib/plugin-search-fanout.js, which requires this module) nor plugin-jobs.js
// (which requires it too). Seams that would need those modules are instead PUSHED IN by install():
// plugin-jobs.js contributes its `defaultMachine`, and every process entry point may contribute
// whatever transport it owns.

const CTM_OPS_PATH = '/api/plugins/ops';
const MEMDA_OPS_PATH = '/api/memda/plugins/ops';
const DEFAULT_DEADLINE_MS = 8000;

/** A `Promise.race` marker distinct from any op result (a plugin result could legitimately be null). */
const TIMED_OUT = Symbol('plugin-remote:timed-out');

/**
 * owner-spec vocabulary, exactly the rule the op registration uses:
 *   'hub'          -> the machine whose role is 'hub'
 *   '<instanceId>' -> packages/shared/host-identity.js defaultInstanceId
 *   '<hostname>'   -> os.hostname(), or its FQDN form (`box-a.internal`)
 *
 * Implemented here (not imported from the plugin) because core must stay plugin-agnostic: it may
 * not require `plugins/*`. Returns true/false, or null when the machine identity cannot answer.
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

/** Normalize a deadline: a positive finite number of ms, else the default budget. */
function normalizeDeadline(value, fallback = DEFAULT_DEADLINE_MS) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Race one promise-returning call against a deadline. Never rejects: answers
 * `{ timedOut: true }`, `{ error }` or `{ value }`. The abort is best-effort — a caller that
 * ignores the signal still cannot outlive the race.
 */
async function raceDeadline(run, deadlineMs, deps = {}) {
  const setTimeoutFn = deps.setTimeoutFn || setTimeout;
  const clearTimeoutFn = deps.clearTimeoutFn || clearTimeout;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeoutFn(() => {
      try { if (controller) controller.abort(); } catch { /* expected: abort on an already-settled call */ }
      resolve(TIMED_OUT);
    }, deadlineMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const call = Promise.resolve()
    .then(() => run(controller ? { signal: controller.signal } : {}))
    .then((value) => ({ value }), (error) => ({ error }));
  const outcome = await Promise.race([call, timeout]);
  if (timer) clearTimeoutFn(timer);
  if (outcome === TIMED_OUT) return { timedOut: true };
  return outcome;
}

/** Run one op's handler in THIS process under the deadline. Never throws. */
async function runLocalOp(op, args, deadlineMs, deps = {}) {
  const outcome = await raceDeadline((ctx) => op.handler(args, ctx), deadlineMs, deps);
  if (outcome.timedOut) return { ok: false, code: 'timeout' };
  if (outcome.error) {
    // REPORT: a handler that throws is the plugin's bug; the caller gets a named gap, not a rejection.
    return { ok: false, code: 'handler_failed', detail: String((outcome.error && outcome.error.message) || outcome.error) };
  }
  return { ok: true, result: outcome.value };
}

/**
 * The production transport: ONE authenticated POST at the local CTM (loopback).
 *
 * "Where is CTM" comes from lib/ctm-endpoint.js — the single source of truth this package already
 * routes its `|| 3456` fallbacks through — and the token from lib/env-flags.js (the flag-read lint
 * admits no raw `process.env.CTM_*` outside that module). Both are leaves, which is the point: the
 * hub lane's client (memory/hub-bridge-client.js) would close a require cycle back into this module.
 */
async function defaultForwardToCtm(body, _deadlineMs, ctx = {}) {
  const { ctmBaseUrl } = require('./ctm-endpoint');
  const { strFlag } = require('./env-flags');
  const token = strFlag('CTM_TOKEN', '') || strFlag('MEMDA_CTM_TOKEN', '') || strFlag('CTM_API_TOKEN', '');
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${ctmBaseUrl()}${CTM_OPS_PATH}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {}),
    signal: ctx.signal,
  });
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

/**
 * The process-wide seams `install()` collects. ADDITIVE on purpose: several entry points in one
 * process may call install() (plugin-jobs.js and plugin-search-fanout.js both do), and each
 * contributes only what it owns — a later install() must not erase an earlier one's contribution.
 */
const _deps = {};

/**
 * The machine record used when nothing installed a resolver: the same identity source the real one
 * reads (packages/shared/host-identity.js `defaultInstanceId()` + os.hostname), with role 'unknown'. An
 * unknown role can still answer an instanceId/hostname owner spec but never claims to be the 'hub'
 * (see isOwnerSpec), so the degraded answer is a forward to the owner — never a wrong local run.
 */
function defaultLocalMachine() {
  const os = require('node:os');
  const { defaultInstanceId } = require('@memda/shared/host-identity');
  return { instanceId: defaultInstanceId(), displayName: os.hostname(), role: 'unknown' };
}

function hostOf(deps) {
  return (deps && deps.pluginHost) || _deps.pluginHost || require('@memda/shared/plugin-host');
}

async function machineOf(deps) {
  const resolve = (deps && deps.defaultMachine) || _deps.defaultMachine || defaultLocalMachine;
  return resolve();
}

/**
 * The host caller behind `api.remote.call()`. Resolves the op, runs it here when this
 * machine owns it, else forwards ONE request to the local CTM. Always resolves an envelope
 * `{ ok: true, result }` or `{ ok: false, code, detail? }` — never throws.
 *
 * @param {string} pluginId
 * @param {string} name      the op name from `api.remote.registerOp`
 * @param {unknown} args
 * @param {{deadlineMs?: number, deps?: object}} [opts]
 */
async function callPluginOp(pluginId, name, args, { deadlineMs, deps = {} } = {}) {
  const budget = normalizeDeadline(deadlineMs);
  const pluginHost = hostOf(deps);
  let op = null;
  try {
    op = pluginHost.getRemoteOp(pluginId, name);
  } catch {
    /* expected: a host that cannot answer the registry lookup has no such op */
    op = null;
  }
  if (!op) return { ok: false, code: 'unknown_op' };

  let ownerSpec;
  try {
    ownerSpec = await op.owner();
  } catch (error) {
    // REPORT: an owner resolver that throws cannot be routed on; name it instead of guessing local.
    return { ok: false, code: 'owner_unresolved', detail: String((error && error.message) || error) };
  }

  const machine = await machineOf(deps);
  if (isOwnerSpec(machine, ownerSpec) === true) return runLocalOp(op, args, budget, deps);

  return forwardToCtm({ pluginId, op: name, args, owner: ownerSpec, scope: 'forward' }, budget, deps);
}

/** ONE POST at the local CTM, bounded by the same deadline, mapped to the same envelope. */
async function forwardToCtm(body, deadlineMs, deps = {}) {
  const forward = deps.forwardToCtm || defaultForwardToCtm;
  // The race's abort signal reaches the transport, so a deadline exhaustion also cancels the socket.
  const outcome = await raceDeadline((ctx) => forward(body, deadlineMs, ctx), deadlineMs, deps);
  if (outcome.timedOut) return { ok: false, code: 'timeout' };
  if (outcome.error) {
    return { ok: false, code: 'owner_unreachable', detail: String((outcome.error && outcome.error.message) || outcome.error) };
  }
  return normalizeEnvelope(outcome.value);
}

/**
 * CTM answers the same envelope, but a stale/foreign CTM could answer anything; never trust the
 * shape. A non-envelope is `owner_unreachable` (the owner was not reached), with the witness kept
 * in `detail` so the failure is diagnosable without a log dive.
 */
function normalizeEnvelope(value) {
  if (value && typeof value === 'object' && typeof value.ok === 'boolean') {
    if (value.ok === true) return { ok: true, result: value.result };
    return { ok: false, code: String(value.code || 'owner_unreachable'), detail: value.detail };
  }
  return { ok: false, code: 'owner_unreachable', detail: 'ctm_ops_bad_answer' };
}

/**
 * Install the host caller on the shared plugin host. Idempotent — a second call replaces the
 * same function, and deps accumulate (see `_deps`). Production passes nothing; the one production
 * caller that owns a seam is plugin-jobs.js, which contributes `defaultMachine`.
 */
function install({ deps = {} } = {}) {
  Object.assign(_deps, deps);
  const pluginHost = hostOf(_deps);
  pluginHost.setRemoteCaller((pluginId, name, args, opts) => callPluginOp(pluginId, name, args, { ...opts, deps: _deps }));
  return true;
}

/**
 * The receiving half. Run one op LOCALLY, but only when this machine is its owner — a
 * receiver never forwards (that is CTM's job), so a foreign op answers `not_owner`.
 *
 * @returns {Promise<{ok: true, result: unknown} | {ok: false, code: string, detail?: string}>}
 */
async function runLocalOpRequest({ pluginId, op, args, deadlineMs } = {}, deps = {}) {
  const budget = normalizeDeadline(deadlineMs);
  const pluginHost = hostOf(deps);
  let registered = null;
  try {
    registered = pluginHost.getRemoteOp(pluginId, op);
  } catch {
    /* expected: a host that cannot answer the registry lookup has no such op */
    registered = null;
  }
  if (!registered) return { ok: false, code: 'unknown_op' };
  let ownerSpec;
  try {
    ownerSpec = await registered.owner();
  } catch (error) {
    return { ok: false, code: 'owner_unresolved', detail: String((error && error.message) || error) };
  }
  const machine = await machineOf(deps);
  // A machine that cannot answer the owner question is treated as NOT the owner (fail closed).
  if (isOwnerSpec(machine, ownerSpec) !== true) return { ok: false, code: 'not_owner' };
  return runLocalOp(registered, args, budget, deps);
}

/** Default JSON body reader (mirrors the http/*.js modules' local reader). */
function readJsonBody(req) {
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

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * The loopback-only route handler for `POST /api/memda/plugins/ops`. Kept here (not inside
 * api-memda.js) so the whole feature lives in one core module; api-memda.js only has to dispatch
 * to it and pass the host's loopback guard.
 *
 * LOOPBACK ONLY, fail closed: the caller is this host's own CTM, so the guard is an injected dep
 * (`ctmTransportSecurity?.isLoopbackRequest`, the same one every other leaf route in api-memda.js
 * takes) and a MISSING guard refuses — an un-guarded mount must not become an open relay. This is
 * the receiving half only; it never forwards (see runLocalOpRequest).
 *
 * @param {object} req
 * @param {object} res
 * @param {object} [deps] isLoopbackRequest, readJsonRequestBody/sendJsonResponse, plus runLocalOpRequest's deps
 */
async function handlePluginOpsRequest(req, res, deps = {}) {
  const read = deps.readJsonRequestBody || readJsonBody;
  const send = deps.sendJsonResponse || ((r, status, payload) => writeJson(r, status, payload));
  const guard = deps.isLoopbackRequest;
  if (typeof guard !== 'function' || guard(req) !== true) {
    return send(res, 403, { ok: false, code: 'loopback_only' });
  }
  let body = null;
  try {
    body = await read(req);
  } catch {
    return send(res, 400, { ok: false, code: 'invalid_json' });
  }
  const source = body && typeof body === 'object' ? body : {};
  const pluginId = String(source.pluginId || '').trim();
  const op = String(source.op || '').trim();
  if (!pluginId || !op) return send(res, 400, { ok: false, code: 'invalid_input' });
  const answer = await runLocalOpRequest({
    pluginId, op, args: source.args, deadlineMs: source.deadlineMs,
  }, deps);
  return send(res, 200, answer);
}

module.exports = {
  CTM_OPS_PATH,
  MEMDA_OPS_PATH,
  DEFAULT_DEADLINE_MS,
  isOwnerSpec,
  defaultLocalMachine,
  callPluginOp,
  runLocalOpRequest,
  handlePluginOpsRequest,
  install,
};

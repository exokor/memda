'use strict';

//
//   GET /api/access/status -> { schema, instanceId, checkedAt, revision, methods: [SafeAccessSnapshot] }
//
// The route is the thin shell: lib/machine-access-status.js owns the whitelist normalization and the
// 60 s coalescing cache, and this module only resolves the two facts a request cannot invent (this
// instance's id and the data dir) and writes JSON.
//
// The payload is deliberately the SAFE projection and nothing else: no action descriptors, no
// provider/device secrets, no setup fields, no raw producer message (see the whitelist in the lib
// module). Its auth row (lib/auth-rules.js) is a read: an owner/local read session OR the paired
// hub's peer bearer, never anonymous, and it can never mutate anything.

const { registerApiRoutes } = require('../api-router');
const machineAccessStatus = require('../machine-access-status');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

/** This instance's minted id, or '' before boot primed it (never a derived/fabricated id). */
function _instanceId() {
  const injected = _deps && typeof _deps.getInstanceId === 'function' ? _deps.getInstanceId() : '';
  if (injected) return String(injected);
  try {
    // Boot-primed only, never derived here: an id this call had to CREATE would be a fact about a
    // machine that cannot answer for itself. Pre-boot reads '' and the payload simply names nothing.
    return require('../instance-identity-access').getCachedInstanceId() || '';
  } catch {
    return '';
  }
}

function _dataDir() {
  if (_deps && typeof _deps.CONFIG_DIR === 'string' && _deps.CONFIG_DIR) return _deps.CONFIG_DIR;
  try {
    return require('../data-dir').getDataDir();
  } catch {
    return '';
  }
}

function _now() {
  return _deps && typeof _deps.now === 'function' ? Number(_deps.now()) || 0 : Date.now();
}

function _send(res, status, payload) {
  // The summary is per-machine state, so it is never cacheable — and that has to hold on BOTH writers.
  // An injected `sendJsonResponse` is the app's shared writer (content type and framing it owns), so
  // the header is set on the response BEFORE the call rather than replaced by it.
  if (res && typeof res.setHeader === 'function' && res.headersSent !== true) {
    try {
      res.setHeader('Cache-Control', 'no-store');
    } catch {
      /* expected: a non-Node response double has no header bag — the payload is unaffected */
    }
  }
  if (_deps && typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function handleAccessStatus(req, res) {
  void req;
  // `deps.machineAccessStatus` is the test/boot seam every sibling route module has (`_deps.registry`,
  // `_deps.machinePool`); production leaves it unset and reads the module directly.
  const status = (_deps && _deps.machineAccessStatus) || machineAccessStatus;
  const payload = await status.collectStatus({
    instanceId: _instanceId(),
    dataDir: _dataDir(),
    now: _now(),
    providerSuffix: (_deps && _deps.providerSuffix) || '',
  });
  _send(res, 200, payload);
}

/**
 * seam: after a LOCAL mutation that changes what an access method would report, drop the cached
 * producer window (`{ pluginId?, id? }` narrows it; `{}` drops every window). A plugin host that
 * wants to invalidate generically on its own write path calls this; core owns no relay-specific
 * invalidation.
 */
function invalidate(filter = {}) {
  return machineAccessStatus.invalidateAccessStatus(filter);
}

function register() {
  registerApiRoutes('access-status', [
    { method: 'GET', path: '/api/access/status', handler: handleAccessStatus },
  ]);
}

module.exports = { configure, handleAccessStatus, invalidate, register };

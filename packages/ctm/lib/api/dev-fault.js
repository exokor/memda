'use strict';

// Dev-only fault-injection route. Thin dispatch layer only, mirrored on lib/api/services.js's
// configure()/register() shape -- the injector's actual state machine AND its
// primary-safety gate live in ../dev-fault-injection.js so they stay unit-testable without any
// HTTP plumbing. server.js's two real send choke points (_sendTerminalGeometryClaimAckV2,
// _sendTerminalActivationMessage) call this module's shouldDropClaimAck/shouldWithholdInputReady
// re-exports directly -- that keeps every consumer of the injector, HTTP route included, behind
// ONE required module.
//
// POST /api/dev/fault/terminal { sessionId, mode, ttlMs } -> arm
// DELETE /api/dev/fault/terminal?sessionId=... -> clear
// (POST /api/dev/fault/force-client-fence was deleted by the delivery-path reset along
// with the client fence itself.)
// POST /api/dev/fault/force-launch-plan-timeout { count } -> arm
// DELETE /api/dev/fault/force-launch-plan-timeout               -> clear
// global
//   countdown (not session-keyed) -- the next `count` `_launchPlanCoordinator.prepare()` calls
//   reject with a LaunchPlanUnavailableError, without touching any real launch-plan-pool
//   worker. See lib/dev-fault-injection.js's armLaunchPlanTimeout/consumeLaunchPlanTimeoutFault.

const { registerApiRoutes } = require('../api-router');
const devFaultInjection = require('../dev-fault-injection');

let _deps = null;

function configure({
  getInstanceTag, readJsonRequestBody, sendJsonResponse, recordDiagnostic,
} = {}) {
  _deps = { getInstanceTag, readJsonRequestBody, sendJsonResponse, recordDiagnostic };
}

function _sendRefusal(res, sendJsonResponse, instanceTag) {
  console.warn(`[dev-fault-injection] REFUSED: instance tag "${String(instanceTag || '')}" is not a dev instance`);
  return sendJsonResponse(res, 403, { ok: false, error: 'primary_refused' });
}

async function _apiDevFaultArm(req, res) {
  const { getInstanceTag, readJsonRequestBody, sendJsonResponse, recordDiagnostic } = _deps;
  const instanceTag = getInstanceTag();
  if (!devFaultInjection.isDevInstanceTag(instanceTag)) return _sendRefusal(res, sendJsonResponse, instanceTag);
  try {
    const body = await readJsonRequestBody(req, { limitBytes: 4096 });
    const result = devFaultInjection.arm({
      instanceTag, sessionId: body.sessionId, mode: body.mode, ttlMs: body.ttlMs,
    });
    if (recordDiagnostic) {
      recordDiagnostic(result.sessionId, 'dev-fault-injection-armed', { mode: result.mode, ttlMs: result.ttlMs });
    }
    return sendJsonResponse(res, 200, { ok: true, ...result });
  } catch (e) {
    if (e instanceof devFaultInjection.PrimaryRefusalError) return _sendRefusal(res, sendJsonResponse, instanceTag);
    return sendJsonResponse(res, 400, { ok: false, error: e.message || 'dev_fault_arm_failed' });
  }
}

async function _apiDevFaultClear(req, res, url) {
  const { getInstanceTag, sendJsonResponse, recordDiagnostic } = _deps;
  const instanceTag = getInstanceTag();
  if (!devFaultInjection.isDevInstanceTag(instanceTag)) return _sendRefusal(res, sendJsonResponse, instanceTag);
  try {
    const sessionId = String(url.searchParams.get('sessionId') || '').trim();
    const cleared = devFaultInjection.clear({ instanceTag, sessionId });
    if (cleared && recordDiagnostic) recordDiagnostic(sessionId, 'dev-fault-injection-cleared', {});
    return sendJsonResponse(res, 200, { ok: true, cleared });
  } catch (e) {
    if (e instanceof devFaultInjection.PrimaryRefusalError) return _sendRefusal(res, sendJsonResponse, instanceTag);
    return sendJsonResponse(res, 400, { ok: false, error: e.message || 'dev_fault_clear_failed' });
  }
}

async function _apiDevFaultForceLaunchPlanTimeout(req, res) {
  const { getInstanceTag, readJsonRequestBody, sendJsonResponse } = _deps;
  const instanceTag = getInstanceTag();
  if (!devFaultInjection.isDevInstanceTag(instanceTag)) return _sendRefusal(res, sendJsonResponse, instanceTag);
  try {
    const body = await readJsonRequestBody(req, { limitBytes: 4096 });
    const result = devFaultInjection.armLaunchPlanTimeout({ instanceTag, count: body.count });
    console.log(`[dev-fault-injection] armed force-launch-plan-timeout count=${result.count}`);
    return sendJsonResponse(res, 200, { ok: true, ...result });
  } catch (e) {
    if (e instanceof devFaultInjection.PrimaryRefusalError) return _sendRefusal(res, sendJsonResponse, instanceTag);
    return sendJsonResponse(res, 400, { ok: false, error: e.message || 'dev_fault_force_launch_plan_timeout_failed' });
  }
}

async function _apiDevFaultClearLaunchPlanTimeout(req, res) {
  const { getInstanceTag, sendJsonResponse } = _deps;
  const instanceTag = getInstanceTag();
  if (!devFaultInjection.isDevInstanceTag(instanceTag)) return _sendRefusal(res, sendJsonResponse, instanceTag);
  try {
    const cleared = devFaultInjection.clearLaunchPlanTimeout({ instanceTag });
    return sendJsonResponse(res, 200, { ok: true, cleared });
  } catch (e) {
    if (e instanceof devFaultInjection.PrimaryRefusalError) return _sendRefusal(res, sendJsonResponse, instanceTag);
    return sendJsonResponse(res, 400, { ok: false, error: e.message || 'dev_fault_clear_launch_plan_timeout_failed' });
  }
}

function register() {
  registerApiRoutes('dev-fault', [
    { method: 'POST', path: '/api/dev/fault/terminal', handler: (req, res) => _apiDevFaultArm(req, res) },
    { method: 'DELETE', path: '/api/dev/fault/terminal', handler: (req, res, url) => _apiDevFaultClear(req, res, url) },
    { method: 'POST', path: '/api/dev/fault/force-launch-plan-timeout', handler: (req, res) => _apiDevFaultForceLaunchPlanTimeout(req, res) },
    { method: 'DELETE', path: '/api/dev/fault/force-launch-plan-timeout', handler: (req, res) => _apiDevFaultClearLaunchPlanTimeout(req, res) },
  ]);
}

module.exports = {
  configure,
  register,
  shouldDropClaimAck: devFaultInjection.shouldDropClaimAck,
  shouldWithholdInputReady: devFaultInjection.shouldWithholdInputReady,
  consumeLeaseBeliefDesync: devFaultInjection.consumeLeaseBeliefDesync,
  applyLeaseBeliefDesyncIfArmed: devFaultInjection.applyLeaseBeliefDesyncIfArmed,
  applyMeasurementSkewIfArmed: devFaultInjection.applyMeasurementSkewIfArmed,
  consumeLaunchPlanTimeoutFault: devFaultInjection.consumeLaunchPlanTimeoutFault,
};

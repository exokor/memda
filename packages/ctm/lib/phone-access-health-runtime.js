'use strict';

function createPhoneAccessHealthRuntime({
  getDb,
  publicAuthContext,
  remoteStatus,
  connectionHealth,
  readCredentials,
  pushStore,
  requestOrigin,
  buildHealth,
  now = Date.now,
}) {
  return async function phoneAccessHealthPayload(req) {
    const auth = publicAuthContext(req.ctmAuth);
    const remoteSnapshot = await remoteStatus(req);
    const remote = { ...(remoteSnapshot || {}) };
    remote.connection_health = await connectionHealth();
    const origin = requestOrigin(req);
    let push = { settings: null, subscriptions: [] };
    const deviceId = typeof auth.deviceId === 'string' ? auth.deviceId : '';
    const isDevicePrincipal = auth.authenticated === true
      && auth.isLoopback !== true
      && auth.source === 'device-token'
      && !!deviceId.trim()
      && auth.principal?.kind !== 'owner';

    if (isDevicePrincipal) {
      try {
        const credentials = await readCredentials(deviceId);
        const credentialOrigins = Array.from(new Set(
          (Array.isArray(credentials) ? credentials : [])
            .map((credential) => credential?.origin)
            .filter(Boolean),
        ));
        auth.credentialOrigins = credentialOrigins;
        auth.originRegistered = !!origin && credentialOrigins.includes(origin);
        const db = getDb();
        pushStore.ensureMobilePushSchema(db);
        push = {
          settings: pushStore.getPushSettings(db, deviceId),
          subscriptions: pushStore.listDeviceSubscriptions(db, deviceId),
        };
      } catch {
        push = {
          settings: null,
          subscriptions: [],
          error: 'push_status_unavailable',
        };
      }
    }

    return buildHealth({
      auth,
      remote,
      push,
      origin,
      nowMs: now(),
    });
  };
}

module.exports = { createPhoneAccessHealthRuntime };

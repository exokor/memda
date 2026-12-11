'use strict';

const { buildInstanceManifest } = require('./instance-manifest');
const { buildRemoteAccessDescriptor } = require('./remote-access-descriptor');

function _planStep(plan, id) {
  return Array.isArray(plan?.steps) ? plan.steps.find((step) => step?.id === id) || null : null;
}

function _cachedConnectionHealth(options, manifest) {
  const summary = options.goliveSummary;
  const plan = options.golivePlan;
  const identityLock = _planStep(plan, 'identity_lock');
  const originLock = _planStep(plan, 'origin_lock');
  const acceptance = _planStep(plan, 'acceptance');
  const checkedAt = summary?.updated_at;
  const checkedAtMs = typeof checkedAt === 'string' ? Date.parse(checkedAt) : NaN;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const ageMs = nowMs - checkedAtMs;
  if (identityLock?.status !== 'verified'
    || originLock?.status !== 'verified'
    || !['verified', 'pending', 'failed'].includes(acceptance?.status)
    || !Array.isArray(acceptance?.evidence)
    || !Number.isFinite(checkedAtMs)
    || ageMs < 0
    || ageMs > 30000) return null;

  const pinnedInstanceId = identityLock.evidence?.instance_id;
  const pinnedOrigin = originLock.evidence?.origin;
  if (typeof pinnedInstanceId !== 'string' || !pinnedInstanceId.trim()
    || typeof pinnedOrigin !== 'string'
    || pinnedOrigin !== manifest.remoteAccess.canonicalOrigin
    || !manifest.remoteAccess.canonicalOrigin) return null;

  return {
    instanceId: pinnedInstanceId,
    checked_at: checkedAt,
    checks: acceptance.evidence,
  };
}

function buildServerInstanceManifest(options = {}) {
  let identity = null;
  let identityState = null;
  let backupStatus = null;
  const db = options.db || {};
  try {
    if (typeof db.getOrCreateInstanceIdentity === 'function') {
      identity = db.getOrCreateInstanceIdentity({
        fallbackInstanceId: options.serverConfig?.CTM_INSTANCE_ID || '',
        hostname: options.hostname,
        port: options.port,
      });
    }
  } catch { /* expected: a failed identity read falls back to configured/runtime manifest identity; readiness cannot be minted */ }
  try { identityState = db.getHostedIdentityState?.() || null; } catch { /* expected: hosted identity enrichment is optional; the instance identity remains */ }
  try { backupStatus = db.getHostedBackupStatus?.() || null; } catch { /* expected: backup status enrichment is optional; configured backup settings remain */ }

  const manifest = buildInstanceManifest({
    env: { ...(options.env || process.env), ...(options.serverConfig || {}) },
    configDir: options.configDir,
    host: options.host,
    bindPolicy: options.bindPolicy,
    hostname: options.hostname,
    instanceId: identity?.instance_id || '',
    identity: identityState || identity,
    build: options.build,
    backupStatus,
    port: options.port,
    memdaPort: options.memdaPort,
    // The machine-owned settings cache (lib/machine-self.js) rides through to the pure
    // builder, which reads it and never the DB. `options.machineSelf` is `current()` from server.js.
    machineSelf: options.machineSelf,
    // The target-owned
    // hub role rides the same pure path — `options.hubRole` is lib/hub-role.js's cached `currentHubRole()`
    // (supplied by the server manifest seam), never a DB read on the manifest/ETag path.
    hubRole: options.hubRole,
    pid: options.pid,
    uptimeSeconds: options.uptimeSeconds,
    memdaStatus: options.memdaStatus,
    allowedOrigins: options.allowedOrigins,
    remoteAccessSnapshots: { managedTunnel: { origin: options.observedOrigin || '' } },
  });
  // The descriptor validates the observed origin and keeps it separate from configured canonical origin.
  const connectionHealth = _cachedConnectionHealth(options, manifest);
  manifest.remoteAccess = buildRemoteAccessDescriptor({
    manifest,
    managedTunnel: { origin: options.observedOrigin || '' },
    connectionHealth,
  });

  // This summary is already an in-memory, secret-free snapshot; avoid a live go-live read on the manifest path.
  manifest.golive = { ...(options.goliveSummary || {}) };
  manifest.promptPurgeSync = {
    generationAware: true,
    purgeAck: true,
    revocableEncryption: false,
  };
  return manifest;
}

// Dev Tunnel egress truth: the identity ETag is minted over the manifest WITHOUT the fields
// that change between reads while nothing on the phone reads them — `ctm.uptime` (every second), the
// MCP probe's `memda.mcpReady.elapsedMs` (2 vs 3 ms) and the backup's derived
// `deployment.backup.latest.ageMs` (re-derived from createdAt about once a minute). Each one alone
// turned storm revalidations into 200 bodies. The 200 body keeps every field.
// coord-access added `hub.phoneOriginReadiness.checkedAt`, stamped on every read: a publishing
// clock, not news (lib/machine-manifest-cache.js nulls it for the same reason) — ready/reason still move the tag.
const MANIFEST_ETAG_NOISE = Object.freeze([
  'ctm.uptime', 'memda.mcpReady.elapsedMs', 'deployment.backup.latest.ageMs', 'hub.phoneOriginReadiness.checkedAt',
]);

function manifestEtagBody(manifest) {
  const out = { ...(manifest && typeof manifest === 'object' ? manifest : {}) };
  for (const noisy of MANIFEST_ETAG_NOISE) {
    const keys = noisy.split('.');
    let parent = out;
    for (let i = 0; i < keys.length - 1 && parent; i += 1) {
      const next = parent[keys[i]];
      if (!next || typeof next !== 'object') { parent = null; break; }
      parent[keys[i]] = Array.isArray(next) ? [...next] : { ...next }; // copy along the path only: the manifest itself is untouched
      parent = parent[keys[i]];
    }
    if (parent) delete parent[keys[keys.length - 1]];
  }
  return out;
}

module.exports = { buildServerInstanceManifest, manifestEtagBody, MANIFEST_ETAG_NOISE };

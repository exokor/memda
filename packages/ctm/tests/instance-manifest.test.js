'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const {
  buildInstanceManifest,
  resolveInstanceId,
} = require('../lib/instance-manifest');
const { buildRemoteAccessDescriptor } = require('../lib/remote-access-descriptor');
const { buildInstanceSyncStatus } = require('../lib/instance-sync-status');
const { buildServerInstanceManifest } = require('../lib/instance-manifest-runtime');

function serverManifestOptions({ plan = null, summary = null, observedOrigin = '', instanceId = 'instance-a' } = {}) {
  const db = {
    getOrCreateInstanceIdentity: () => ({ instance_id: instanceId }),
    getHostedIdentityState: () => ({ instance_id: instanceId, host_fingerprint: 'host-fingerprint' }),
    getHostedBackupStatus: () => ({ configured: true, enabled: true, status: 'ready' }),
  };
  return {
    env: {},
    db,
    serverConfig: { CTM_INSTANCE_ID: 'fallback-instance', CTM_ALLOWED_ORIGINS: '' },
    configDir: '/tmp/ctm-data',
    host: '127.0.0.1',
    bindPolicy: { requested: '127.0.0.1', effective: '127.0.0.1' },
    hostname: 'dev-host',
    build: { version: '1.2.3', sha: 'build-sha' },
    port: 4567,
    memdaPort: 4568,
    pid: 123,
    uptimeSeconds: 42,
    memdaStatus: { running: true, pid: 456, mcpReady: 'ok' },
    allowedOrigins: [],
    goliveSummary: summary || { verified: 4, total: 9, active_step: 'acceptance', failed: [], updated_at: null },
    golivePlan: plan,
    observedOrigin,
    nowMs: 1_800_000_000_000,
  };
}

function verifiedPlan({ instanceId = 'instance-a', origin = 'https://ctm.example.test', acceptanceStatus = 'verified', checks = [{ id: 'public_unauth_api_rejected', status: 'pass' }] } = {}) {
  return { steps: [
    { id: 'identity_lock', status: 'verified', evidence: { instance_id: instanceId } },
    { id: 'origin_lock', status: 'verified', evidence: { origin } },
    { id: 'acceptance', status: acceptanceStatus, evidence: checks },
  ] };
}

function runtimeManifestOptions(overrides = {}) {
  const summary = { verified: 9, total: 9, active_step: null, failed: [], updated_at: '2027-01-15T08:00:00.000Z' };
  return serverManifestOptions({
    summary,
    plan: verifiedPlan(),
    observedOrigin: 'https://ctm.example.test',
    ...overrides,
  });
}

test('server manifest runtime preserves cached identity, build, go-live and prompt purge fields', () => {
  const manifest = buildServerInstanceManifest(serverManifestOptions());

  assert.equal(manifest.instanceId, 'instance-a');
  assert.equal(manifest.identity.instanceId, 'instance-a');
  assert.equal(manifest.build.version, '1.2.3');
  assert.equal(manifest.build.sha, 'build-sha');
  assert.deepEqual(manifest.golive, { verified: 4, total: 9, active_step: 'acceptance', failed: [], updated_at: null });
  assert.deepEqual(manifest.promptPurgeSync, { generationAware: true, purgeAck: true, revocableEncryption: false });
  assert.equal(manifest.deployment.backup.enabled, true);
});

test('server manifest runtime honors an explicitly supplied environment', () => {
  const options = serverManifestOptions();
  options.env = {
    CTM_CANONICAL_PUBLIC_ORIGIN: 'https://explicit.example.test',
    CTM_INSTANCE_ROLE: 'mirror',
  };
  const manifest = buildServerInstanceManifest(options);

  assert.equal(manifest.remoteAccess.canonicalOrigin, 'https://explicit.example.test');
  assert.equal(manifest.role, 'mirror');
});

test('server manifest runtime keeps canonical and observed origin surfaces distinct', () => {
  const options = runtimeManifestOptions();
  options.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  const manifest = buildServerInstanceManifest(options);

  assert.equal(manifest.remoteAccess.canonicalOrigin, 'https://ctm.example.test');
  assert.equal(manifest.remoteAccess.observedOrigin, 'https://ctm.example.test');
  assert.equal(manifest.remoteAccess.originState, 'stable');
});

test('server manifest runtime keeps checks pending without a fresh pinned cache', () => {
  const manifest = buildServerInstanceManifest(serverManifestOptions());
  assert.ok(manifest.remoteAccess.checks.every((check) => check.evidence === 'pending'));
});

test('server manifest runtime verifies fresh acceptance evidence pinned to identity and canonical origin', () => {
  const options = runtimeManifestOptions();
  options.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  options.goliveSummary.updated_at = new Date(options.nowMs - 30_000).toISOString();
  options.golivePlan.steps[2].evidence.push({ id: 'instance_identity_match', status: 'pass' });
  const manifest = buildServerInstanceManifest(options);

  assert.equal(manifest.remoteAccess.checks.find((check) => check.id === 'public_unauth_api_rejected').evidence, 'verified');
  assert.equal(manifest.remoteAccess.checks.find((check) => check.id === 'instance_identity_match').evidence, 'verified');
});

test('server manifest runtime leaves stale, future, skipped, or incompletely locked evidence pending', () => {
  const stale = runtimeManifestOptions();
  stale.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  stale.goliveSummary.updated_at = new Date(stale.nowMs - 30_001).toISOString();
  const future = runtimeManifestOptions();
  future.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  future.goliveSummary.updated_at = new Date(future.nowMs + 1).toISOString();
  const skipped = runtimeManifestOptions();
  skipped.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  skipped.golivePlan.steps[2].status = 'skipped';
  skipped.golivePlan.steps[2].evidence.push({ id: 'instance_identity_match', status: 'pass' });
  const noOriginLock = runtimeManifestOptions();
  noOriginLock.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  noOriginLock.golivePlan.steps[1].status = 'pending';
  noOriginLock.golivePlan.steps[2].evidence.push({ id: 'instance_identity_match', status: 'pass' });
  const missingOriginLock = runtimeManifestOptions();
  missingOriginLock.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  missingOriginLock.golivePlan.steps = missingOriginLock.golivePlan.steps.filter((step) => step.id !== 'origin_lock');
  missingOriginLock.golivePlan.steps[1].evidence.push({ id: 'instance_identity_match', status: 'pass' });

  for (const options of [stale, future, skipped, noOriginLock, missingOriginLock]) {
    const manifest = buildServerInstanceManifest(options);
    assert.ok(manifest.remoteAccess.checks.every((check) => check.evidence === 'pending'));
  }
});

test('server manifest runtime preserves descriptor identity failure and rejects mismatched origins', () => {
  const wrongInstance = runtimeManifestOptions();
  wrongInstance.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  wrongInstance.golivePlan.steps[0].evidence.instance_id = 'other-instance';
  wrongInstance.golivePlan.steps[2].evidence.push({ id: 'instance_identity_match', status: 'pass' });
  const wrongOrigin = runtimeManifestOptions();
  wrongOrigin.serverConfig.CTM_PUBLIC_ORIGIN = 'https://other.example.test';
  wrongOrigin.golivePlan.steps[2].evidence.push({ id: 'instance_identity_match', status: 'pass' });

  assert.equal(buildServerInstanceManifest(wrongInstance).remoteAccess.checks[3].evidence, 'failed');
  const mismatchedOriginManifest = buildServerInstanceManifest(wrongOrigin);
  assert.equal(mismatchedOriginManifest.remoteAccess.canonicalOrigin, 'https://other.example.test');
  assert.equal(mismatchedOriginManifest.remoteAccess.observedOrigin, 'https://ctm.example.test');
  assert.equal(mismatchedOriginManifest.remoteAccess.originState, 'migration-required');
  assert.equal(mismatchedOriginManifest.remoteAccess.surfaces.desktop, 'https://other.example.test/');
  assert.equal(mismatchedOriginManifest.remoteAccess.surfaces.mobile, 'https://other.example.test/m/');
  assert.ok(mismatchedOriginManifest.remoteAccess.checks.every((check) => check.evidence === 'pending'));
});

test('server manifest runtime never reflects arbitrary cache secrets or paths', () => {
  const options = runtimeManifestOptions();
  options.serverConfig.CTM_PUBLIC_ORIGIN = 'https://ctm.example.test';
  options.golivePlan.secret = 'secret-value';
  options.golivePlan.steps[2].evidence.push(
    { id: 'public_unauth_api_rejected', status: 'pass', detail: '/private/path?token=secret-value' },
    { id: 'private_path_alive', status: 'pass', path: '/private/path' },
  );
  const serialized = JSON.stringify(buildServerInstanceManifest(options).remoteAccess);
  assert.equal(serialized.includes('secret-value'), false);
  assert.equal(serialized.includes('/private/path'), false);
});

test('an unnamed local box reports its hostname, mDNS suffix dropped, never the relative "Local CTM"', () => {
  const name = (hostname, extra = {}) => buildInstanceManifest({ env: {}, hostname, port: 4567, ...extra }).executionHost.displayName;
  assert.equal(name('box-a.local'), 'box-a');
  assert.equal(name('worker-box-01'), 'worker-box-01');
  assert.equal(name(''), 'Local CTM', 'no hostname at all keeps the old label');
  assert.equal(name('worker-box-01', { machineSelf: { displayName: 'Build box' } }), 'Build box', 'a set name still wins');
});

test('instance manifest defaults to a local primary with backward-compatible capabilities', () => {
  const manifest = buildInstanceManifest({
    env: {},
    configDir: '/tmp/ctm-data',
    host: '127.0.0.1',
    hostname: 'dev-host',
    port: 4567,
    memdaPort: 4568,
    pid: 123,
    uptimeSeconds: 42,
    memdaStatus: { running: true, pid: 456, mcpReady: 'ok' },
  });

  assert.equal(manifest.ok, true);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.instanceId, 'ctm-dev-host-4567');
  assert.equal(manifest.role, 'primary');
  assert.equal(manifest.primary, true);
  assert.equal(manifest.executionHost.kind, 'local');
  assert.equal(manifest.executionHost.displayName, 'dev-host', 'an unnamed box is called by its hostname');
  assert.equal(manifest.executionHost.hostname, 'dev-host');
  assert.equal(manifest.executionHost.os, process.platform);
  assert.equal(manifest.deployment.mode, 'local');
  assert.equal(manifest.deployment.hostedPrimary, false);
  assert.equal(manifest.deployment.serviceManager, 'self');
  assert.equal(manifest.ctm.running, true);
  assert.equal(manifest.ctm.pid, 123);
  assert.equal(manifest.ctm.port, 4567);
  assert.equal(manifest.ctm.dataDir, '/tmp/ctm-data');
  assert.equal(manifest.ctm.dbBackend, 'sqlite');
  assert.equal(manifest.memda.running, true);
  assert.equal(manifest.memda.pid, 456);
  assert.equal(manifest.memda.port, 4568);
  assert.equal(manifest.memda.dbBackend, 'sqlite');
  assert.equal(manifest.capabilities.terminalPty, true);
  assert.equal(manifest.capabilities.sessionHostProcess, true);
  assert.equal(manifest.capabilities.memdaProxy, true);
  assert.deepEqual(manifest.capabilities.workspaceMounts, []);
  assert.equal(manifest.sync.mode, 'none');
  assert.equal(manifest.configuration.clientProfiles.owner, 'client');
  assert.equal(manifest.configuration.instance.owner, 'primary');
  assert.equal(manifest.compatibility.additive, true);
  assert.equal(manifest.compatibility.defaultRole, 'primary');
  assert.equal(manifest.compatibility.defaultExecutionHostKind, 'local');
  assert.equal(manifest.compatibility.legacyLocalhostDefault, true);
});

test('instance manifest honors hosted-primary environment overrides', () => {
  const env = {
    CTM_INSTANCE_ID: 'hosted-us-west-01',
    CTM_INSTANCE_ROLE: 'primary',
    CTM_EXECUTION_HOST_KIND: 'hosted',
    CTM_EXECUTION_HOST_DISPLAY_NAME: 'Hosted US West',
    CTM_PUBLIC_ORIGIN: 'https://ctm.example.test',
    CTM_HOST_OS: 'linux',
    CTM_DEPLOYMENT_MODE: 'hosted',
    CTM_SERVICE_MANAGER: 'systemd',
    CTM_SERVICE_NAME: 'ctm.service',
    MEMDA_SERVICE_NAME: 'memda.service',
    CTM_BACKUP_ENABLED: '1',
    CTM_BACKUP_TARGET: 's3://ctm-backups',
    CTM_DB_BACKEND: 'postgres',
    MEMDA_DB_BACKEND: 'postgres',
    MEMDA_DATA_DIR: '/srv/memda/brain',
    CTM_WORKSPACE_MOUNTS: 'github:repo,s3:artifacts',
    CTM_SESSION_HOST_POOL: '1',
    CTM_LOCAL_EDGE_ENABLED: 'true',
    CTM_STATE_SYNC_ENABLED: 'yes',
    CTM_SYNC_MODE: 'mirror',
    CTM_SYNC_PEER_INSTANCE_ID: 'local-mac',
  };

  const manifest = buildInstanceManifest({
    env,
    configDir: '/srv/memda/ctm',
    host: '0.0.0.0',
    hostname: 'ctm-usw-01',
    port: 3456,
    memdaPort: 3457,
    pid: 10,
    allowedOrigins: ['https://ctm.example.test', 'https://phone.example.test'],
    memdaStatus: { running: false, error: 'not running' },
  });

  assert.equal(manifest.instanceId, 'hosted-us-west-01');
  assert.equal(manifest.executionHost.kind, 'hosted');
  assert.equal(manifest.executionHost.displayName, 'Hosted US West');
  assert.equal(manifest.executionHost.os, 'linux');
  assert.equal(manifest.executionHost.publicOrigin, 'https://ctm.example.test');
  assert.equal(manifest.deployment.mode, 'hosted');
  assert.equal(manifest.deployment.hostedPrimary, true);
  assert.equal(manifest.deployment.serviceManager, 'systemd');
  assert.equal(manifest.deployment.ctmServiceName, 'ctm.service');
  assert.equal(manifest.deployment.memdaServiceName, 'memda.service');
  assert.equal(manifest.deployment.backup.configured, true);
  assert.equal(manifest.deployment.backup.target, 's3://ctm-backups');
  assert.deepEqual(manifest.executionHost.allowedOrigins, [
    'https://ctm.example.test',
    'https://phone.example.test',
  ]);
  assert.equal(manifest.ctm.dbBackend, 'postgres');
  assert.equal(manifest.memda.dbBackend, 'postgres');
  assert.equal(manifest.memda.dataDir, '/srv/memda/brain');
  assert.equal(manifest.capabilities.sessionHostPool, true);
  assert.equal(manifest.capabilities.localEdge, true);
  assert.equal(manifest.capabilities.localMacosBridge, true);
  assert.equal(manifest.capabilities.stateSync, true);
  assert.deepEqual(manifest.capabilities.workspaceMounts, ['github:repo', 's3:artifacts']);
  assert.equal(manifest.sync.mode, 'mirror');
  assert.equal(manifest.sync.peerInstanceId, 'local-mac');
});

test('instance manifest sanitizes ids and falls back from invalid enum values', () => {
  const env = {
    CTM_INSTANCE_ID: 'my hosted primary! ',
    CTM_INSTANCE_ROLE: 'writer',
    CTM_EXECUTION_HOST_KIND: 'cloud',
    CTM_TERMINAL_PTY: '0',
    CTM_MEMDA_PROXY: 'false',
  };

  const manifest = buildInstanceManifest({
    env,
    configDir: '/tmp/data',
    host: 'localhost',
    hostname: 'my host',
    port: 3456,
    pid: 1,
  });

  assert.equal(manifest.instanceId, 'my-hosted-primary');
  assert.equal(manifest.role, 'primary');
  assert.equal(manifest.executionHost.kind, 'local');
  assert.equal(manifest.capabilities.terminalPty, false);
  assert.equal(manifest.capabilities.memdaProxy, false);
});

test('instance manifest recognizes existing launchd-managed local installs', () => {
  const manifest = buildInstanceManifest({
    env: { CTM_MANAGED_BY_LAUNCHD: '1' },
    hostname: 'mac-host',
    port: 3456,
  });

  assert.equal(manifest.deployment.mode, 'local');
  assert.equal(manifest.deployment.serviceManager, 'launchd');
  assert.equal(manifest.deployment.hostedPrimary, false);
});

test('resolveInstanceId accepts CTM_INSTANCE_TAG as backward-compatible alias', () => {
  assert.equal(
    resolveInstanceId({
      env: { CTM_INSTANCE_TAG: 'dev-123' },
      hostname: 'ignored',
      port: 4567,
    }),
    'dev-123'
  );
});

test('instance sync status defaults to manifest-only readiness', () => {
  const manifest = buildInstanceManifest({
    env: {},
    hostname: 'dev-host',
    port: 4567,
  });
  const sync = buildInstanceSyncStatus({ env: {}, manifest });

  assert.equal(sync.ok, true);
  assert.equal(sync.schemaVersion, 1);
  assert.equal(sync.instanceId, 'ctm-dev-host-4567');
  assert.equal(sync.mode, 'none');
  assert.equal(sync.enabled, false);
  assert.equal(sync.invariant.oneActivePrimaryPerJob, true);
  assert.equal(sync.invariant.livePtyHandoff, 'unsupported');
  assert.equal(sync.invariant.activeActiveDbReplication, 'unsupported');
  assert.equal(sync.invariant.liveSqliteFileSync, 'unsupported');
  assert.equal(sync.phases[0].name, 'instance_manifest');
  assert.equal(sync.phases[0].status, 'available');
  assert.equal(sync.outbox.enabled, false);
  assert.equal(sync.exchange.workspaceBindingsReady, false);
  assert.equal(sync.exchange.localEdgeStatus, 'disabled');
  assert.deepEqual(sync.warnings, []);
});

test('instance sync status exposes enabled feature gates when durable sync schema is present', () => {
  const manifest = buildInstanceManifest({
    env: {
      CTM_INSTANCE_ID: 'hosted-primary',
      CTM_SYNC_MODE: 'mirror',
      CTM_SYNC_PEER_INSTANCE_ID: 'local-edge',
    },
  });
  const sync = buildInstanceSyncStatus({
    env: {
      // Sync is enabled by CONFIGURED PEERS, not by the retired hybrid-sync
      // enable flag (that flag is ignored — see tests/instance-sync-status.test.js).
      CTM_SYNC_PEERS: 'local-edge=http://127.0.0.1:9',
      CTM_SYNC_MODE: 'mirror',
      CTM_SYNC_PEER_INSTANCE_ID: 'local-edge',
      CTM_SYNC_PROMPTS_ENABLED: '1',
    },
    manifest,
    schema: {
      ownership: {
        implemented: true,
        tables: { ctm_sessions: true, prompts: true },
      },
      outbox: {
        implemented: true,
        pendingCount: 0,
      },
    },
  });

  assert.equal(sync.mode, 'mirror');
  assert.equal(sync.enabled, true);
  assert.equal(sync.peerInstanceId, 'local-edge');
  assert.equal(sync.outbox.enabled, true);
  assert.equal(sync.outbox.durable, true);
  assert.equal(sync.exchange.mutationGate, 'owner_instance_required');
  assert.equal(sync.phases.find((phase) => phase.name === 'prompts_preferences').status, 'enabled');
  assert.equal(sync.phases.find((phase) => phase.name === 'completed_session_metadata').status, 'enabled');
  assert.deepEqual(sync.warnings, []);
});

test('instance sync status warns when mode is configured without explicit enablement', () => {
  const sync = buildInstanceSyncStatus({
    env: {},
    manifest: {
      instanceId: 'hosted-primary',
      primary: true,
      sync: { mode: 'mirror', peerInstanceId: '' },
    },
  });

  assert.equal(sync.enabled, false);
  assert.deepEqual(sync.warnings, ['sync_mode_configured_but_hybrid_sync_disabled']);
});

test('instance manifest adds a secret-free pending remote access descriptor without changing legacy fields', () => {
  const manifest = buildInstanceManifest({
    env: {},
    hostname: 'dev-host',
    port: 4567,
    remoteAccessSnapshots: {
      instanceId: 'attacker-instance',
      schemaVersion: 999,
      ok: false,
      manifest: { instanceId: 'forged-manifest', executionHost: { publicOrigin: 'https://forged.example.test' } },
      managedTunnel: { origin: 'https://user:password@remote.example.test', mobile_url: 'https://evil.test/m/?token=password' },
    },
  });

  assert.equal(manifest.ok, true);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.instanceId, 'ctm-dev-host-4567');
  assert.equal(manifest.role, 'primary');
  assert.equal(manifest.remoteAccess.schemaVersion, 1);
  assert.equal(manifest.remoteAccess.instanceId, manifest.instanceId);
  assert.equal(manifest.remoteAccess.canonicalOrigin, null);
  assert.deepEqual(manifest.remoteAccess.checks.map((check) => check.id), [
    'public_unauth_api_rejected', 'public_static_bootstrap_ok', 'public_ws_ticket_required',
    'instance_identity_match', 'private_path_alive',
  ]);
  assert.ok(manifest.remoteAccess.checks.every((check) => check.evidence === 'pending' && check.checkedAt === null));
  assert.equal(manifest.remoteAccess.canonicalOrigin, null);
  assert.equal(manifest.remoteAccess.observedOrigin, null);
  assert.equal(manifest.remoteAccess.originState, 'unconfigured');
  assert.equal(manifest.remoteAccess.capabilities.desktopPush, 'unavailable');
  assert.equal(manifest.remoteAccess.capabilities.desktopOffline, 'unavailable');
  assert.equal(manifest.remoteAccess.capabilities.terminalPty, 'unknown');
  assert.equal(JSON.stringify(manifest.remoteAccess).includes('password'), false);
  assert.equal(JSON.stringify(manifest.remoteAccess).includes('evil.test'), false);
});

test('remote access descriptor normalizes trusted origins and surfaces but requires receipt evidence', () => {
  const descriptor = buildRemoteAccessDescriptor({
    manifest: {
      instanceId: 'instance-a',
      executionHost: { publicOrigin: 'https://remote.example.test' },
      capabilities: { terminalPty: true, remoteClientAuth: true },
    },
    managedTunnel: { origin: 'https://remote.example.test/' },
    connectionHealth: {
      instanceId: 'instance-a',
      checked_at: '2026-10-08T12:00:00Z',
      checks: [
        { id: 'public_unauth_api_rejected', status: 'pass' },
        { id: 'public_static_bootstrap_ok', status: 'skipped' },
        { id: 'public_ws_ticket_required', status: 'pass' },
        { id: 'instance_identity_match', status: 'pass' },
        { id: 'private_path_alive', status: 'unavailable' },
        { id: 'scoped_token_limits', status: 'pass', required: true },
        { id: 'made_up_check', status: 'pass' },
      ],
      secret: 'do-not-copy',
    },
    capabilities: { terminalPty: 'available', remoteClientAuth: 'unknown', inventedSecretCapability: 'available' },
  });

  assert.deepEqual(descriptor, {
    schemaVersion: 1,
    instanceId: 'instance-a',
    canonicalOrigin: 'https://remote.example.test',
    observedOrigin: 'https://remote.example.test',
    originState: 'stable',
    surfaces: { desktop: 'https://remote.example.test/', mobile: 'https://remote.example.test/m/' },
    checks: [
      { id: 'public_unauth_api_rejected', evidence: 'verified', checkedAt: '2026-10-08T12:00:00.000Z', reason: 'verified', required: true },
      { id: 'public_static_bootstrap_ok', evidence: 'pending', checkedAt: null, reason: 'missing_evidence', required: true },
      { id: 'public_ws_ticket_required', evidence: 'verified', checkedAt: '2026-10-08T12:00:00.000Z', reason: 'verified', required: true },
      { id: 'instance_identity_match', evidence: 'verified', checkedAt: '2026-10-08T12:00:00.000Z', reason: 'verified', required: true },
      { id: 'private_path_alive', evidence: 'unavailable', checkedAt: '2026-10-08T12:00:00.000Z', reason: 'unavailable', required: true },
      { id: 'scoped_token_limits', evidence: 'verified', checkedAt: '2026-10-08T12:00:00.000Z', reason: 'verified', required: true },
    ],
    capabilities: {
      terminalPty: 'available', sessionHostProcess: 'unknown', sessionHostPool: 'unknown', memdaProxy: 'unknown',
      remoteClientAuth: 'unknown', localEdge: 'unknown', localMacosBridge: 'unknown', stateSync: 'unknown',
      remoteSubmissionLedger: 'unknown', relayConnected: 'unknown', desktopPush: 'unavailable', desktopOffline: 'unavailable',
    },
  });
  assert.equal(JSON.stringify(descriptor).includes('do-not-copy'), false);
  assert.equal(JSON.stringify(descriptor).includes('inventedSecretCapability'), false);
  assert.equal(JSON.stringify(descriptor).includes('made_up_check'), false);
});

test('remote access descriptor rejects unsafe origins, detects migrations and duplicate or untrusted receipt evidence', () => {
  const baseManifest = { instanceId: 'instance-a', capabilities: { terminalPty: true } };
  for (const origin of [
    'https://user:password@example.test',
    'https://@example.test',
    'https://example.test/?token=secret',
    'https://example.test/?',
    'https://example.test/private',
    'https:/example.test',
    'https://example.test/private/..',
    'https://example.test/private/%2e%2e',
    'https://example.test\\private',
    'https://example.test/#fragment',
    'http://public.example.test',
  ]) {
    const descriptor = buildRemoteAccessDescriptor({ manifest: { ...baseManifest, executionHost: { publicOrigin: origin } } });
    assert.equal(descriptor.canonicalOrigin, null);
    assert.equal(descriptor.surfaces.desktop, null);
    assert.equal(descriptor.surfaces.mobile, null);
  }

  const mismatch = buildRemoteAccessDescriptor({
    manifest: { ...baseManifest, executionHost: { publicOrigin: 'https://new.example.test' } },
    managedTunnel: { origin: 'https://old.example.test' },
  });
  assert.equal(mismatch.originState, 'migration-required');
  const localhost = buildRemoteAccessDescriptor({
    manifest: { ...baseManifest, executionHost: { publicOrigin: 'http://localhost:3456' } },
  });
  assert.equal(localhost.canonicalOrigin, 'http://localhost:3456');
  const secureRoot = buildRemoteAccessDescriptor({
    manifest: { ...baseManifest, executionHost: { publicOrigin: 'https://example.test/' } },
  });
  assert.equal(secureRoot.canonicalOrigin, 'https://example.test');

  const duplicate = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      instanceId: 'instance-a', checked_at: '2026-10-08T12:00:00Z',
      checks: [
        { id: 'public_unauth_api_rejected', status: 'pass' },
        { id: 'public_unauth_api_rejected', status: 'fail' },
        { id: 'instance_identity_match', status: 'pass' },
      ],
    },
  });
  assert.equal(duplicate.checks[0].evidence, 'pending');
  assert.equal(duplicate.checks[0].reason, 'ambiguous_evidence');
  assert.equal(duplicate.checks[3].evidence, 'verified');

  const failedStatus = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      instanceId: 'instance-a', checked_at: '2026-10-08T12:00:00Z',
      checks: [{ id: 'public_unauth_api_rejected', status: 'fail' }],
    },
  });
  assert.equal(failedStatus.checks[0].evidence, 'failed');
  assert.equal(failedStatus.checks[0].reason, 'failed');
  const unknownStatus = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      instanceId: 'instance-a', checked_at: '2026-10-08T12:00:00Z',
      checks: [{ id: 'public_unauth_api_rejected', status: 'unknown' }],
    },
  });
  assert.equal(unknownStatus.checks[0].evidence, 'pending');
  const invalidTime = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      instanceId: 'instance-a', checked_at: 'not-a-time',
      checks: [{ id: 'public_unauth_api_rejected', status: 'pass' }],
    },
  });
  assert.equal(invalidTime.checks[0].evidence, 'pending');
  const absentReceiptInstance = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      checked_at: '2026-10-08T12:00:00Z',
      checks: [{ id: 'public_unauth_api_rejected', status: 'pass' }],
    },
  });
  assert.equal(absentReceiptInstance.checks[0].evidence, 'pending');
  for (const identity of [undefined, '', '   ']) {
    const emptyAuthoritativeIdentity = buildRemoteAccessDescriptor({
      manifest: { ...baseManifest, instanceId: identity },
      connectionHealth: {
        instanceId: identity, checked_at: '2026-10-08T12:00:00Z',
        checks: [
          { id: 'public_unauth_api_rejected', status: 'pass' },
          { id: 'instance_identity_match', status: 'pass' },
        ],
      },
    });
    assert.equal(emptyAuthoritativeIdentity.checks[0].evidence, 'pending');
    assert.equal(emptyAuthoritativeIdentity.checks[0].reason, 'missing_evidence');
  }
  for (const identity of ['', '   ']) {
    const emptyReceiptIdentity = buildRemoteAccessDescriptor({
      manifest: baseManifest,
      connectionHealth: {
        instanceId: identity, checked_at: '2026-10-08T12:00:00Z',
        checks: [
          { id: 'public_unauth_api_rejected', status: 'pass' },
          { id: 'instance_identity_match', status: 'pass' },
        ],
      },
    });
    assert.equal(emptyReceiptIdentity.checks[0].evidence, 'pending');
    assert.equal(emptyReceiptIdentity.checks[3].evidence, 'pending');
    assert.equal(emptyReceiptIdentity.checks[3].reason, 'missing_evidence');
  }

  const wrongInstance = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      ok: true, statusCode: 200, instanceId: 'other-instance', checked_at: '2026-10-08T12:00:00Z',
      checks: [{ id: 'instance_identity_match', status: 'pass' }],
    },
  });
  assert.equal(wrongInstance.checks[3].evidence, 'failed');
  assert.equal(wrongInstance.checks[3].reason, 'identity_mismatch');
  assert.equal(wrongInstance.checks[0].evidence, 'pending');
  const duplicateWrongIdentity = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      instanceId: 'other-instance', checked_at: '2026-10-08T12:00:00Z',
      checks: [
        { id: 'instance_identity_match', status: 'pass' },
        { id: 'instance_identity_match', status: 'fail' },
      ],
    },
  });
  assert.equal(duplicateWrongIdentity.checks[3].evidence, 'failed');
  assert.equal(duplicateWrongIdentity.checks[3].reason, 'identity_mismatch');

  const skipped = buildRemoteAccessDescriptor({
    manifest: baseManifest,
    connectionHealth: {
      instanceId: 'instance-a', ran_at: '2026-10-08T12:00:00Z',
      checks: [
        { id: 'public_unauth_api_rejected', status: 'skipped' },
        { id: 'public_static_bootstrap_ok', status: 'skipped' },
        { id: 'public_ws_ticket_required', status: 'skipped' },
        { id: 'instance_identity_match', status: 'skipped' },
        { id: 'private_path_alive', status: 'skipped' },
      ],
    },
  });
  assert.ok(skipped.checks.every((check) => check.evidence === 'pending'));
  const noReceipt = buildRemoteAccessDescriptor({ manifest: baseManifest, connectionHealth: null });
  assert.ok(noReceipt.checks.every((check) => check.evidence === 'pending'));

  const linux = buildRemoteAccessDescriptor({
    manifest: { ...baseManifest, executionHost: { os: 'linux' }, capabilities: { localMacosBridge: true } },
    capabilities: { localMacosBridge: 'available' },
  });
  assert.equal(linux.capabilities.localMacosBridge, 'unavailable');
  const disabledCapability = buildRemoteAccessDescriptor({
    manifest: { ...baseManifest, capabilities: { terminalPty: false } },
    capabilities: { terminalPty: 'available' },
  });
  assert.equal(disabledCapability.capabilities.terminalPty, 'unavailable');
});

// A saved client profile that expects instance X must not be rewritten by an
// identity source (manifest fetch / services status) that lands before the
// socket hello. updateInstanceBadge validates before upserting.

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const NAMES = [
  '_instanceKindLabel', '_normalizeClientProfileEndpoint', '_clientProfileId', '_profileEndpointVia',
  '_manifestFromInstanceEnvelope', '_normalizeInstanceManifest', '_instanceGrammarLabel',
  '_normalizeClientProfileEndpoints', '_primaryClientProfileEndpoint', '_loadClientProfiles',
  '_saveClientProfiles', '_profileFromManifest', '_activeSavedClientProfile',
  'validateLiveInstanceIdentity', 'showIdentityMismatchBanner', 'hideIdentityMismatchBanner',
  '_upsertClientProfile', '_applyServerOsText', 'updateInstanceBadge',
];

function makeCtx(store) {
  const classList = { toggle() {} };
  const el = { remove() {}, hidden: true, textContent: '', className: '', title: '' };
  const ctx = {
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    window: { location: { origin: 'http://127.0.0.1:4000', port: '4000' } },
    document: { getElementById: () => el, body: { classList, appendChild() {} }, createElement: () => ({}) },
    escHtml: (x) => String(x),
    _renderInstanceProfileMenu() {},
    URL, String, Array, Date, Number,
  };
  vm.createContext(ctx);
  const src = 'let _identityMismatch = null, _currentInstanceManifest = null, _instanceManifestLoaded = false;\n'
    + "const CLIENT_PROFILE_STORAGE_KEY = 'ctm.clientProfiles.v2', CLIENT_PROFILE_LEGACY_STORAGE_KEY = 'ctm.clientProfiles.v1';\n"
    + NAMES.map((n) => extractFunctionSource(html, n).text).join('\n');
  vm.runInContext(src, ctx);
  return ctx;
}

test('manifest landing before socket hello keeps the hosted profile and flags the mismatch', () => {
  const store = {
    'ctm.clientProfiles.v2': JSON.stringify({ version: 2, profiles: [{
      id: 'hosted-test-primary', name: 'Hosted', endpoint: 'http://127.0.0.1:4000',
      endpoints: [{ url: 'http://127.0.0.1:4000', via: 'hosted' }],
      kind: 'hosted', role: 'primary', expectedInstanceId: 'test-primary',
    }] }),
  };
  const ctx = makeCtx(store);
  vm.runInContext("updateInstanceBadge({ instanceId: 'render-test-1', kind: 'local', displayName: 'Local CTM', role: 'primary' })", ctx);
  const active = vm.runInContext('_activeSavedClientProfile()', ctx);
  assert.equal(active.kind, 'hosted');
  assert.equal(active.expectedInstanceId, 'test-primary');
  assert.equal(vm.runInContext('_identityMismatch && _identityMismatch.actualInstanceId', ctx), 'render-test-1');
});

test('matching identity still refreshes the profile', () => {
  const store = {
    'ctm.clientProfiles.v2': JSON.stringify({ version: 2, profiles: [{
      id: 'p', endpoint: 'http://127.0.0.1:4000', kind: 'hosted', expectedInstanceId: 'same',
    }] }),
  };
  const ctx = makeCtx(store);
  vm.runInContext("updateInstanceBadge({ instanceId: 'same', kind: 'local', displayName: 'Local CTM' })", ctx);
  assert.equal(vm.runInContext('_identityMismatch', ctx), null);
  assert.equal(vm.runInContext('_activeSavedClientProfile()', ctx).kind, 'local');
});

test('manifestEtagBody drops only the per-read noise, copies along those paths, and tolerates missing parents', () => {
  const { manifestEtagBody, MANIFEST_ETAG_NOISE } = require('../lib/instance-manifest-runtime');
  assert.deepEqual([...MANIFEST_ETAG_NOISE], [
    'ctm.uptime', 'memda.mcpReady.elapsedMs', 'deployment.backup.latest.ageMs', 'hub.phoneOriginReadiness.checkedAt',
  ]);
  const manifest = {
    instanceId: 'i-1',
    ctm: { running: true, pid: 42, uptime: 190 },
    memda: { running: true, pid: 7, mcpReady: { ok: true, elapsedMs: 3, toolCount: 46 } },
    deployment: { backup: { configured: true, latest: { name: 'b.tgz', createdAt: '2026-10-19T00:00:00Z', ageMs: 126115, stale: false } } },
    hub: { state: 'unconfigured', phoneOriginReadiness: { ready: false, reason: 'relay_not_enrolled', checkedAt: '2026-11-23T03:32:02.501Z' } },
  };
  const before = JSON.stringify(manifest);
  const body = manifestEtagBody(manifest);
  assert.deepEqual(body, {
    instanceId: 'i-1',
    ctm: { running: true, pid: 42 },
    memda: { running: true, pid: 7, mcpReady: { ok: true, toolCount: 46 } },
    deployment: { backup: { configured: true, latest: { name: 'b.tgz', createdAt: '2026-10-19T00:00:00Z', stale: false } } },
    hub: { state: 'unconfigured', phoneOriginReadiness: { ready: false, reason: 'relay_not_enrolled' } },
  });
  assert.equal(JSON.stringify(manifest), before, 'the manifest handed to the 200 body is untouched');
  assert.deepEqual(manifestEtagBody({ ctm: { uptime: 1 }, memda: { mcpReady: null }, deployment: { backup: { latest: null } } }),
    { ctm: {}, memda: { mcpReady: null }, deployment: { backup: { latest: null } } });
  assert.deepEqual(manifestEtagBody(null), {});
});

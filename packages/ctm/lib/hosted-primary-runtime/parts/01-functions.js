'use strict';
const S = require('../state');
const { createWorkspaceBindings } = require('../../hosted-workspace-bindings');
// The review-shell row
// reads the probe's LAST real-deps result. peekReviewShellCapability() never spawns and never reads
// /proc, so building readiness stays synchronous and free of forks.
const { peekReviewShellCapability } = require('../../session-create/worker-launch-sandbox');
const DEFAULT_SCHEMA_VERSION = 1;


function _string(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function _truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(_string(value).toLowerCase());
}

function _splitList(value) {
  const raw = _string(value);
  if (!raw) return [];
  return raw
    .split(/[,\n;]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function _token(value, fallback = '') {
  const raw = _string(value);
  if (!raw) return fallback;
  return raw.toLowerCase().replace(/[^a-z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || fallback;
}

function _limited(value, fallback = '', max = 240) {
  const raw = _string(value);
  return (raw || fallback).slice(0, max);
}

function _isHosted(manifest) {
  return !!(manifest && (
    manifest.deployment?.hostedPrimary ||
    manifest.deployment?.mode === 'hosted' ||
    manifest.executionHost?.kind === 'hosted'
  ));
}

function _isHttps(origin) {
  return /^https:\/\//i.test(_string(origin));
}

function _looksLocalOrigin(origin) {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(_string(origin));
}

function _normalizeCapabilities(value) {
  if (Array.isArray(value)) return value.map((item) => _token(item)).filter(Boolean).slice(0, 24);
  return _splitList(value).map((item) => _token(item)).filter(Boolean).slice(0, 24);
}

// The workspace-bindings parser and status builder live in their own module (see its header
// for why the responsibility moved). They are created HERE, with this file's own generic format
// helpers injected, so `buildWorkspaceBindingsStatus` keeps its public name, signature and DTO and
// there is exactly ONE definition of every format policy in the hosted runtime.
const { buildWorkspaceBindingsStatus } = createWorkspaceBindings({
  DEFAULT_SCHEMA_VERSION, _string, _token, _limited, _splitList, _truthy, _isHosted, _normalizeCapabilities,
});

function buildLocalEdgeStatus(options = {}) {
  const env = options.env || process.env;
  const manifest = options.manifest || {};
  const enabled = _truthy(env.CTM_LOCAL_EDGE_ENABLED || manifest.capabilities?.localEdge);
  const connected = enabled && _truthy(env.CTM_LOCAL_EDGE_ONLINE);
  const capabilities = _normalizeCapabilities(env.CTM_LOCAL_EDGE_CAPABILITIES || (
    manifest.capabilities?.localMacosBridge ? 'macos-bridge' : ''
  ));
  const warnings = [];
  if (_isHosted(manifest) && enabled && !connected) warnings.push('local_edge_enabled_but_offline');
  return {
    ok: true,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    enabled,
    status: !enabled ? 'disabled' : (connected ? 'online' : 'offline'),
    connected,
    instanceId: _limited(env.CTM_LOCAL_EDGE_INSTANCE_ID, '', 160),
    displayName: _limited(env.CTM_LOCAL_EDGE_DISPLAY_NAME, 'Local edge', 80),
    lastSeenAt: _limited(env.CTM_LOCAL_EDGE_LAST_SEEN_AT, '', 80),
    outboundOnly: true,
    mutationOwner: 'primary',
    capabilityLeaseRequired: true,
    auditRequired: true,
    capabilities,
    unsupported: [
      'active_active_ctm_writes',
      'live_pty_handoff',
      'sqlite_file_sync',
    ],
    warnings,
  };
}

function buildRemoteSecurityStatus(options = {}) {
  const env = options.env || process.env;
  const manifest = options.manifest || {};
  const auth = options.auth || {};
  const allowedOrigins = Array.isArray(options.allowedOrigins)
    ? options.allowedOrigins
    : (manifest.executionHost?.allowedOrigins || []);
  const publicOrigin = _string(manifest.executionHost?.publicOrigin);
  const hosted = _isHosted(manifest);
  const warnings = [];
  if (hosted && publicOrigin && !_isHttps(publicOrigin) && !_looksLocalOrigin(publicOrigin)) {
    warnings.push('hosted_public_origin_not_https');
  }
  if (hosted && !Number(auth.authorizedDeviceCount || 0)) warnings.push('hosted_primary_has_no_authorized_devices');
  if (hosted && !allowedOrigins.length && !publicOrigin) warnings.push('hosted_primary_has_no_allowed_origins');
  const httpRules = Array.isArray(options.httpRules) ? options.httpRules : S.listHttpAuthRules();
  const wsRules = Array.isArray(options.wsRules) ? options.wsRules : S.listWsAuthRules();
  // The passkey step-up was retired by design decision: nothing enforces it, so this status no
  // longer classifies rules by `rule.stepUp` (the field is retained positionally in the tables but is
  // inert). It reports the ADMIN-scope mutating surface instead — the rows a CTM user credential must
  // actually reach carrying the admin scope.
  const adminMutationRules = httpRules.filter((rule) => rule && rule.mutation && rule.scope === 'admin');
  const adminMutationWsRules = wsRules.filter((rule) => rule && rule.mutation && rule.scope === 'admin');
  const hostedMutatingRules = httpRules.filter((rule) => {
    const pathValue = String(rule?.path || '').replace(/\\\//g, '/');
    return rule?.mutation && (
      pathValue.includes('/api/providers/') ||
      pathValue.includes('/api/instance/update') ||
      pathValue.includes('/api/instance/migrate') ||
      pathValue.includes('/api/sync/apply') ||
      pathValue.includes('/api/sync/handoff') ||
      pathValue.includes('/api/sessions/repoint')
    );
  });
  const wsTicketPurgeOnRevoke = options.wsTicketPurgeOnRevoke !== false;
  const providerLogins = options.providerLogins || {};
  const audit = options.audit && typeof options.audit === 'object' ? options.audit : {};
  const auditEnabled = !!audit.enabled;
  return {
    ok: true,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    deviceIdentity: {
      enabled: true,
      authorizedDeviceCount: Number(auth.authorizedDeviceCount || 0),
      connectedDeviceCount: Number(auth.connectedDeviceCount || 0),
      revokedDeviceCount: Number(auth.revokedDeviceCount || 0),
      expiredDeviceCount: Number(auth.expiredDeviceCount || 0),
    },
    routeScopes: {
      enabled: httpRules.length > 0 && wsRules.length > 0,
      httpRegistry: httpRules.length > 0,
      wsRegistry: wsRules.length > 0,
      httpRuleCount: httpRules.length,
      wsRuleCount: wsRules.length,
      hostedMutationRuleCount: hostedMutatingRules.length,
    },
    adminAuth: {
      enabled: adminMutationRules.length > 0 || adminMutationWsRules.length > 0,
      adminMutationRuleCount: adminMutationRules.length + adminMutationWsRules.length,
      passkeyEnrolledDeviceCount: Number(auth.passkeyEnrolledDeviceCount || 0),
    },
    revocation: {
      httpTokenRevoked: auth.revocationStoreAvailable !== false,
      websocketCloseOnRevoke: auth.websocketCloseOnRevoke !== false,
      pendingTicketPurgeOnRevoke: wsTicketPurgeOnRevoke,
      closeCode: 4004,
    },
    audit: {
      enabled: auditEnabled,
      writer: audit.writer || 'none',
      authEvents: auditEnabled && audit.authEvents !== false,
      serviceControls: auditEnabled && audit.serviceControls !== false,
      syncHandoffs: auditEnabled && !!audit.syncHandoffs,
      localEdgeCapabilityUse: auditEnabled && !!audit.localEdgeCapabilityUse,
    },
    providerLogins,
    transport: {
      remoteHttpsRequired: true,
      publicOrigin,
      publicOriginSecure: !publicOrigin || _isHttps(publicOrigin) || _looksLocalOrigin(publicOrigin),
      allowedOrigins,
      cloudflareAccessEnabled: _truthy(env.CTM_CF_ACCESS_ENABLED),
    },
    warnings,
  };
}

function buildHostedDeploymentPlan(options = {}) {
  const manifest = options.manifest || {};
  const env = options.env || process.env;
  const ctmPort = Number(manifest.ctm?.port || env.CTM_PORT || 3456);
  const memdaPort = Number(manifest.memda?.port || env.MEMDA_PORT || 3457);
  const ctmDir = _limited(manifest.ctm?.dataDir || env.CTM_DATA_DIR || '/var/lib/memda/ctm', '/var/lib/memda/ctm', 300);
  const memdaDir = _limited(manifest.memda?.dataDir || env.MEMDA_DATA_DIR || '/var/lib/memda/brain', '/var/lib/memda/brain', 300);
  const publicOrigin = _limited(manifest.executionHost?.publicOrigin || env.CTM_PUBLIC_ORIGIN || 'https://ctm.example.com', 'https://ctm.example.com', 300);
  const currentServiceManager = _limited(manifest.deployment?.serviceManager || env.CTM_SERVICE_MANAGER || '', '', 40);
  const serviceManager = _limited(
    env.CTM_HOSTED_SERVICE_MANAGER || (manifest.deployment?.mode === 'hosted' ? currentServiceManager : 'systemd'),
    'systemd',
    40
  );
  const ctmServiceName = _limited(manifest.deployment?.ctmServiceName || env.CTM_SERVICE_NAME || 'ctm.service', 'ctm.service', 80);
  const memdaServiceName = _limited(manifest.deployment?.memdaServiceName || env.MEMDA_SERVICE_NAME || 'memda.service', 'memda.service', 80);
  const deadmanServiceName = _limited(env.CTM_DEADMAN_SERVICE_NAME || 'ctm-deadman.service', 'ctm-deadman.service', 80);
  const deadmanTimerName = _limited(env.CTM_DEADMAN_TIMER_NAME || 'ctm-deadman.timer', 'ctm-deadman.timer', 80);
  const instanceId = _limited(manifest.instanceId || env.CTM_INSTANCE_ID || 'ctm-hosted-primary', 'ctm-hosted-primary', 160);
  const releaseRoot = _limited(env.CTM_RELEASE_ROOT || '%h/.memda/releases', '%h/.memda/releases', 300);
  const envPath = _limited(env.CTM_HOSTED_ENV_PATH || '%h/.memda/hosted.env', '%h/.memda/hosted.env', 300);
  const nodePath = _limited(env.CTM_NODE_PATH || '/usr/bin/env node', '/usr/bin/env node', 300);
  const launchPath = _limited(env.CTM_HOSTED_LAUNCH_PATH || '%h/.memda/releases/current/bin/ctm-launch-hosted.sh', '%h/.memda/releases/current/bin/ctm-launch-hosted.sh', 300);
  const tailscaleServeCommand = `tailscale serve --bg https / http://127.0.0.1:${ctmPort}`;

  const envLines = [
    'CTM_HOST=127.0.0.1',
    `CTM_PORT=${ctmPort}`,
    `MEMDA_PORT=${memdaPort}`,
    `CTM_DATA_DIR=${ctmDir}`,
    `MEMDA_DATA_DIR=${memdaDir}`,
    `CTM_INSTANCE_ID=${instanceId}`,
    'CTM_INSTANCE_ROLE=primary',
    'CTM_EXECUTION_HOST_KIND=hosted',
    `CTM_PUBLIC_ORIGIN=${publicOrigin}`,
    'CTM_DEPLOYMENT_MODE=hosted',
    `CTM_SERVICE_MANAGER=${serviceManager}`,
    `CTM_SERVICE_NAME=${ctmServiceName}`,
    `MEMDA_SERVICE_NAME=${memdaServiceName}`,
    `CTM_RELEASE_ROOT=${releaseRoot}`,
    'CTM_BACKUP_ENABLED=1',
    'CTM_BACKUP_TARGET=<encrypted-backup-target>',
    'CTM_DEADMAN_ENABLED=1',
    `CTM_DEADMAN_URL=http://127.0.0.1:${ctmPort}`,
  ];

  return {
    ok: true,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    serviceManager,
    ctmServiceName,
    memdaServiceName,
    exposure: {
      mode: 'loopback-plus-tailscale-serve',
      bindHost: '127.0.0.1',
      tailscaleServeCommand,
    },
    files: {
      env: {
        path: envPath,
        content: envLines.join('\n'),
      },
      systemdCtm: {
        path: `%h/.config/systemd/user/${ctmServiceName}`,
        content: [
          '[Unit]',
          'Description=CTM + Memda hosted primary',
          'After=network-online.target',
          'Wants=network-online.target',
          '',
          '[Service]',
          'Type=notify',
          'NotifyAccess=all',
          `EnvironmentFile=${envPath}`,
          'WorkingDirectory=%h/.memda/releases/current',
          `ExecStart=${launchPath}`,
          'WatchdogSec=30',
          'Restart=on-failure',
          'RestartSec=5',
          'StartLimitIntervalSec=300',
          'StartLimitBurst=5',
          'NoNewPrivileges=yes',
          'MemoryMax=8G',
          'TasksMax=4096',
          'CPUWeight=1000', // CTM shares CPU with session scopes as a group (installer CTM_SERVICE_CPU_WEIGHT)
          '',
          '[Install]',
          'WantedBy=default.target',
        ].join('\n'),
      },
      launchScript: {
        path: launchPath,
        content: [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'cd "$(dirname "$0")/.."',
          `exec ${nodePath} packages/ctm/server.js`,
        ].join('\n'),
      },
      systemdMemda: {
        path: '',
        content: [
          '# Memda is supervised by the CTM hosted-primary process in v1.',
          `# Legacy split service name reserved: ${memdaServiceName}`,
        ].join('\n'),
      },
      systemdDeadman: {
        path: `%h/.config/systemd/user/${deadmanServiceName}`,
        content: [
          '[Unit]',
          'Description=CTM hosted primary dead-man check',
          `After=${ctmServiceName}`,
          '',
          '[Service]',
          'Type=oneshot',
          `EnvironmentFile=${envPath}`,
          'WorkingDirectory=%h/.memda/releases/current',
          'ExecStart=%h/.memda/releases/current/bin/ctm-deadman-check',
        ].join('\n'),
      },
      systemdDeadmanTimer: {
        path: `%h/.config/systemd/user/${deadmanTimerName}`,
        content: [
          '[Unit]',
          'Description=Run CTM hosted primary dead-man check',
          '',
          '[Timer]',
          'OnBootSec=2min',
          'OnUnitActiveSec=5min',
          'AccuracySec=30s',
          `Unit=${deadmanServiceName}`,
          '',
          '[Install]',
          'WantedBy=timers.target',
        ].join('\n'),
      },
      tailscaleServe: {
        path: '',
        content: [
          '# Recommended exposure keeps CTM on loopback and fronts it with Tailscale Serve:',
          tailscaleServeCommand,
          '',
        ].join('\n'),
      },
    },
    checks: [
      'Install repo and dependencies on server host',
      'Create CTM_DATA_DIR and MEMDA_DATA_DIR on local server disk',
      'Run update-gate before switching the current release symlink',
      'Configure provider credentials explicitly on the server',
      'Expose the loopback listener with tailscale serve or an equivalent authenticated tunnel',
      `Enable dead-man monitoring with systemctl --user enable --now ${deadmanTimerName}`,
      'Pair at least one client device and verify revocation closes WebSockets',
      'Run a restore drill for CTM and Memda data before relying on backups',
    ],
  };
}

function _check(id, label, status, detail, required = false, extra = {}) {
  return { id, label, status, detail, required, ...extra };
}

// The `claude_sandbox` doctor row. It reports the LAST real-deps probe result and never
// runs one itself: no probe yet reads 'unknown' (note is added only when the host is
// restricted AND kernel.apparmor_restrict_unprivileged_unconfined reads 0 -- the pre-existing
// aa-exec bypass, which this change does not fix).
function _claudeSandboxCheck() {
  const peek = peekReviewShellCapability();
  if (!peek) return _check('claude_sandbox', 'Claude sandbox for review workers', 'unknown', 'not probed yet', false);
  const d8 = (peek.restricted && peek.unconfinedOpen)
    ? ' (note: aa-exec into permissive stock profiles is open on this host)'
    : '';
  if (peek.available) {
    return _check('claude_sandbox', 'Claude sandbox for review workers', 'pass', `ok (${peek.hostFix ?? process.platform})${d8}`, false);
  }
  if (peek.reason === 'flag_off') {
    return _check('claude_sandbox', 'Claude sandbox for review workers', 'pass', `review shell disabled by CTM_REVIEW_WORKER_SHELL=0${d8}`, false);
  }
  return _check(
    'claude_sandbox',
    'Claude sandbox for review workers',
    'warn',
    `review workers get no shell: ${peek.reason}${d8}`,
    false,
    peek.fixit ? { fixit: peek.fixit } : {},
  );
}

function buildHostedPrimaryReadiness(options = {}) {
  const manifest = options.manifest || {};
  const sync = options.sync || {};
  const workspaceBindings = options.workspaceBindings || buildWorkspaceBindingsStatus({ env: options.env, manifest });
  const localEdge = options.localEdge || buildLocalEdgeStatus({ env: options.env, manifest });
  const security = options.security || buildRemoteSecurityStatus({ env: options.env, manifest });
  const terminalUx = options.terminalUx || {};
  const deadMan = options.deadMan || {};
  const storageRisk = options.storageRisk || null;
  const conversationProjection = options.conversationProjection || null;
  const permissionBridge = options.permissionBridge || null;
  const hosted = _isHosted(manifest);
  const serviceManager = _string(manifest.deployment?.serviceManager) || 'self';
  const backup = manifest.deployment?.backup || {};
  const backupReady = !hosted
    || backup.status === 'ready'
    || (backup.configured && backup.status !== 'stale' && (backup.latest || backup.litestream?.configured || backup.target));
  const backupDetail = backup.status
    ? `${backup.status}${backup.latest?.createdAt ? `, latest ${backup.latest.createdAt}` : ''}`
    : (backup.configured ? (backup.target || backup.backupDir || 'configured') : 'not configured');
  const publicOrigin = _string(manifest.executionHost?.publicOrigin);
  const bindPolicy = manifest.network?.bindPolicy || {};
  const providerLogins = security.providerLogins || {};
  const providerEntries = Object.entries(providerLogins);
  const providerDetail = providerEntries.length
    ? providerEntries.map(([id, state]) => `${id}:${state?.status || 'unknown'}`).join(', ')
    : 'provider probes not configured';
  const checks = [
    _check('instance_manifest', 'Instance manifest', manifest.instanceId ? 'ready' : 'warning', manifest.instanceId || 'missing instance id', true),
    _check('execution_owner', 'Execution owner', manifest.primary !== false ? 'ready' : 'warning', manifest.primary === false ? 'not primary owner' : 'one active primary per job', true),
    _check('memda', 'Memda daemon', manifest.memda?.running ? 'ready' : 'warning', manifest.memda?.running ? 'running' : 'not currently running', true),
    _check(
      'network.bind',
      'Bind policy',
      bindPolicy.rejectedReason ? 'error' : 'ready',
      bindPolicy.rejectedReason || bindPolicy.recommendedExposure || bindPolicy.effective || 'bind accepted',
      hosted,
      bindPolicy.rejectedReason ? {
        evidence: {
          requested: bindPolicy.requested || '',
          effective: bindPolicy.effective || '',
          rejectedMessage: bindPolicy.rejectedMessage || '',
        },
        fixit: 'Use CTM_HOST=127.0.0.1 and front it with tailscale serve, or bind directly to a specific Tailscale 100.x/fd7a address.',
      } : { evidence: { effective: bindPolicy.effective || manifest.executionHost?.bindHost || '' } }
    ),
    _check('service_manager', 'Service manager', (!hosted || serviceManager !== 'self') ? 'ready' : 'planned', serviceManager, hosted),
    _check('backup', 'Backups', backupReady ? 'ready' : 'warning', backupDetail, hosted, backupReady ? {} : {
      evidence: {
        enabled: !!backup.enabled,
        configured: !!backup.configured,
        backupDir: backup.backupDir || '',
        target: backup.target || '',
        latestStale: !!backup.latest?.stale,
      },
      fixit: backup.latest?.stale
        ? 'Create a fresh backup, then run bin/ctm-restore-drill to record restore verification.'
        : 'Run tools/ctm-doctor --fix, configure CTM_BACKUP_TARGET or CTM_BACKUP_DIR, then create a backup and run bin/ctm-restore-drill.',
    }),
    _check('transport', 'Remote transport', (!hosted || !publicOrigin || security.transport?.publicOriginSecure) ? 'ready' : 'warning', publicOrigin || 'no public origin configured', hosted),
    _check('remote_auth', 'Remote auth', (!hosted || security.deviceIdentity?.authorizedDeviceCount > 0) ? 'ready' : 'warning', `${security.deviceIdentity?.authorizedDeviceCount || 0} authorized device(s)`, hosted),
    _check('route_scopes', 'Route scopes', security.routeScopes?.enabled ? 'ready' : 'warning', `${security.routeScopes?.httpRuleCount || 0} HTTP / ${security.routeScopes?.wsRuleCount || 0} WS rule(s)`, true),
    _check('admin_auth', 'Admin auth', security.adminAuth?.enabled ? 'ready' : 'warning', `${security.adminAuth?.adminMutationRuleCount || 0} admin mutation rule(s)`, hosted),
    _check(
      'permission_bridge',
      'Memda permission bridge',
      permissionBridge?.ok ? 'ready' : (permissionBridge ? 'warning' : 'planned'),
      permissionBridge?.ok
        ? `schema v${permissionBridge.schemaVersion || 2}, ${permissionBridge.parserRevision || 'parser ready'}`
        : 'permission coverage doctor unavailable or failing',
      Boolean(permissionBridge),
      permissionBridge?.ok ? { evidence: { checks: permissionBridge.checks || [] } } : {
        fixit: 'Run GET /api/permissions/doctor and repair schema, parser, auth, or compound coverage failures before enabling auto-approval.',
      },
    ),
    _claudeSandboxCheck(),
    _check('provider_logins', 'Provider logins', providerEntries.length ? 'ready' : 'planned', providerDetail, false),
    _check('workspace_bindings', 'Workspace bindings', workspaceBindings.enabled ? 'ready' : (hosted ? 'planned' : 'ready'), `${workspaceBindings.bindings.length} binding(s)`, false),
    _check('sync_contract', 'Hybrid sync contract', sync.schemaVersion ? 'ready' : 'planned', sync.enabled ? `${sync.mode} enabled` : 'read-only readiness contract', false),
    _check(
      'conversation_projection',
      'Conversation projection',
      conversationProjection?.available && !conversationProjection?.degraded ? 'ready' : 'warning',
      conversationProjection?.available
        ? `${Number(conversationProjection.affectedSessions || 0)} affected session(s)`
        : 'projection doctor unavailable',
      false,
      conversationProjection?.degraded ? {
        evidence: { checks: conversationProjection.checks || {} },
        fixit: conversationProjection.fixAction || 'Run conversation projection diagnostics and bounded repair.',
      } : {},
    ),
    _check('terminal_protocol', 'Remote terminal protocol', manifest.capabilities?.sessionHostProcess ? 'ready' : 'warning', terminalUx.resumeCursor?.enabled ? 'server-owned PTY, screen state, resume cursor' : 'server-owned PTY and screen state', true),
    _check('dead_man_monitor', 'Dead-man monitor', deadMan.enabled ? deadMan.status : 'planned', deadMan.webhookConfigured ? 'webhook configured' : (deadMan.probeUrlConfigured ? 'probe configured' : 'not configured'), false),
    _check('storage_backend', 'Storage backend', storageRisk && storageRisk.risk ? 'warning' : 'ready', manifest.ctm?.dbBackend || 'sqlite', hosted),
    _check('local_edge', 'Local edge', localEdge.enabled ? localEdge.status : 'planned', localEdge.enabled ? `${localEdge.capabilities.length} capability(ies)` : 'disabled', false),
    _check('postgres_migration', 'Postgres migration path', manifest.ctm?.dbBackend === 'postgres' ? 'ready' : 'planned', manifest.ctm?.dbBackend || 'sqlite', false),
  ];
  const requiredWarnings = checks.filter((check) => check.required && (check.status === 'warning' || check.status === 'error'));
  const warnings = [
    ...(workspaceBindings.warnings || []),
    ...(localEdge.warnings || []),
    ...(security.warnings || []),
    ...(terminalUx.warnings || []),
  ];
  return {
    ok: requiredWarnings.length === 0,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    mode: hosted ? 'hosted-primary' : 'local-primary',
    status: requiredWarnings.length ? 'needs_config' : (hosted ? 'ready' : 'local'),
    checks,
    phases: [
      { phase: 2, name: 'hosted_sibling_services', status: serviceManager === 'self' && hosted ? 'planned' : 'ready' },
      { phase: 3, name: 'remote_auth_hardening', status: security.routeScopes?.enabled ? 'ready' : 'planned' },
      { phase: 4, name: 'terminal_latency_repair', status: manifest.capabilities?.sessionHostProcess ? 'ready' : 'planned' },
      { phase: 5, name: 'storage_migration', status: manifest.ctm?.dbBackend === 'postgres' ? 'ready' : 'planned' },
      { phase: 6, name: 'hybrid_sync', status: sync.enabled ? 'enabled' : 'planned' },
      { phase: 7, name: 'local_edge_bridge', status: localEdge.enabled ? localEdge.status : 'planned' },
    ],
    warnings,
  };
}
exports._string = _string;
exports._truthy = _truthy;
exports._splitList = _splitList;
exports._token = _token;
exports._limited = _limited;
exports._isHosted = _isHosted;
exports._isHttps = _isHttps;
exports._looksLocalOrigin = _looksLocalOrigin;
exports._normalizeCapabilities = _normalizeCapabilities;
exports.buildWorkspaceBindingsStatus = buildWorkspaceBindingsStatus;
exports.buildLocalEdgeStatus = buildLocalEdgeStatus;
exports.buildRemoteSecurityStatus = buildRemoteSecurityStatus;
exports.buildHostedDeploymentPlan = buildHostedDeploymentPlan;
exports._check = _check;
exports.buildHostedPrimaryReadiness = buildHostedPrimaryReadiness;

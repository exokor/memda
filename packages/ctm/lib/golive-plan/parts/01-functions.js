'use strict';
const S = require('../state');
const path = require('path');
const fsDefault = require('fs');
const MEMDA_TUNNEL_SIGNIN_TITLE = 'Enter relay enrollment code';
const MAX_EVIDENCE_HISTORY = 10;
const GOLIVE_SNAPSHOT_DIR_RE = /^golive-/;
const GOLIVE_SNAPSHOT_RETAIN = 3;



// ---------------------------------------------------------------------------
// State file (persisted confirmations/skips/remembered values only)
// ---------------------------------------------------------------------------

function stateFilePath(dataDir) {
  return path.join(dataDir, 'golive-state.json');
}

function defaultStepState() {
  return { skip_reason: null, skipped_at: null };
}

function defaultState() {
  const steps = {};
  for (const id of S.STEP_IDS) steps[id] = defaultStepState();
  steps.router_check.confirmed = false;
  steps.router_check.confirmed_at = null;
  steps.router_check.scan = null;
  steps.identity_lock.pinned_instance_id = null;
  steps.identity_lock.pinned_at = null;
  return { schemaVersion: 1, steps, evidence_history: {} };
}

function loadState(fs, dataDir) {
  try {
    // ctm-disable ctm/no-main-sync ledger:MT-GOLIVE-WIZARD-STATE
    const raw = fs.readFileSync(stateFilePath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    const base = defaultState();
    const steps = { ...base.steps };
    for (const id of S.STEP_IDS) {
      if (parsed && parsed.steps && parsed.steps[id] && typeof parsed.steps[id] === 'object') {
        steps[id] = { ...base.steps[id], ...parsed.steps[id] };
      }
    }
    return {
      schemaVersion: Number(parsed?.schemaVersion) || 1,
      steps,
      evidence_history: (parsed && typeof parsed.evidence_history === 'object' && parsed.evidence_history) || {},
    };
  } catch {
    return defaultState();
  }
}

function saveState(fs, dataDir, state) {
  // ctm-disable ctm/no-main-sync ledger:MT-GOLIVE-WIZARD-STATE
  fs.mkdirSync(dataDir, { recursive: true });
  S.atomicWriteFileSync(stateFilePath(dataDir), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

function recordEvidenceHistory(state, id, entry) {
  const history = Array.isArray(state.evidence_history[id]) ? state.evidence_history[id] : [];
  const next = [{ at: entry.at, status: entry.status, detail: entry.detail }, ...history].slice(0, MAX_EVIDENCE_HISTORY);
  state.evidence_history[id] = next;
}

// ---------------------------------------------------------------------------
// Small result helpers
// ---------------------------------------------------------------------------

function verified(detail, evidence) {
  return { status: 'verified', detail: detail || '', evidence: evidence ?? null };
}

function pendingResult(detail, evidence) {
  return { status: 'pending', detail: detail || '', evidence: evidence ?? null };
}

function failedResult(detail, evidence) {
  return { status: 'failed', detail: detail || '', evidence: evidence ?? null };
}

function userAction(detail, action, evidence) {
  return { status: 'user_action', detail: detail || '', user_action: action, evidence: evidence ?? null };
}

function errMessage(err) {
  return (err && err.message) ? err.message : String(err || 'unknown error');
}

async function safeCall(fn, fallback) {
  if (typeof fn !== 'function') return fallback;
  try {
    return await fn();
  } catch (err) {
    return { __error: errMessage(err) };
  }
}

// ---------------------------------------------------------------------------
// Step 1 — preflight & snapshot (backup retention)
// ---------------------------------------------------------------------------

function golivenBackupsDir(dataDir) {
  return path.join(dataDir, 'backups');
}

function listGoliveSnapshots(fs, backupsDir) {
  let entries = [];
  try {
    // ctm-disable ctm/no-main-sync ledger:MT-GOLIVE-WIZARD-STATE
    entries = fs.readdirSync(backupsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => (entry.isDirectory ? entry.isDirectory() : true) && GOLIVE_SNAPSHOT_DIR_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
}

function snapshotTimestampMs(name) {
  // Reconstruct a parseable ISO string: golive-<date>T<hh>-<mm>-<ss>-<ms>Z ->
  // <date>T<hh>:<mm>:<ss>.<ms>Z
  const match = name.match(/^golive-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/);
  if (!match) return NaN;
  const [, datePart, hh, mm, ss, ms] = match;
  return Date.parse(`${datePart}T${hh}:${mm}:${ss}.${ms}Z`);
}

function isoToSnapshotName(iso) {
  return `golive-${iso.replace(/[:.]/g, '-')}`;
}

// Copy the live db through SQLite, never fs -- a plain open()+close() of the db or its -wal/-shm drops every POSIX lock this process holds on it. Lazy: no live subsystem at require time.
function defaultCopyLiveDb(destPath) { return require('../../../db').copyLiveDatabaseTo(destPath); }

async function verifyPreflight(ctx) {
  const { deps, now } = ctx;
  const preflight = deps.preflight || {};
  const dataDir = deps.dataDir;
  const fs = preflight.fs || deps.fs;

  const health = await safeCall(preflight.checkHealth, { ok: false, detail: 'no health probe configured' });
  if (health.__error) return failedResult(`Health probe failed: ${health.__error}`);
  if (health.ok === false) return failedResult(health.detail || 'Health probe (/livez, /readyz) did not pass.', health);

  const listeners = await safeCall(preflight.auditListeners, { ok: true });
  if (listeners.__error) return failedResult(`Listener audit failed: ${listeners.__error}`);
  if (listeners.ok === false) {
    return failedResult(listeners.detail || 'Listener audit found a wildcard bind.', listeners);
  }

  const backupsDir = golivenBackupsDir(dataDir);
  const snapshots = listGoliveSnapshots(fs, backupsDir);
  const newest = snapshots[0];
  const newestMs = newest ? snapshotTimestampMs(newest) : NaN;
  const ageMs = Number.isFinite(newestMs) ? now() - newestMs : Infinity;

  if (newest && ageMs < S.GOLIVE_SNAPSHOT_FRESH_MS) {
    return verified(`Backup snapshot fresh (${Math.round(ageMs / 60000)}m old): ${newest}`, {
      backup_dir: path.join(backupsDir, newest),
      age_ms: ageMs,
      reused: true,
      snapshots,
    });
  }
  return pendingResult(newest ? `Newest snapshot ${newest} is stale (${Math.round(ageMs / 3600000)}h old).` : 'No go-live backup snapshot yet.', {
    snapshots,
  });
}

async function runPreflight(ctx) {
  const { deps, now } = ctx;
  const preflight = deps.preflight || {};
  const dataDir = deps.dataDir;
  const fs = preflight.fs || deps.fs;
  const backupsDir = golivenBackupsDir(dataDir);
  // ctm-disable ctm/no-main-sync ledger:MT-GOLIVE-WIZARD-STATE
  fs.mkdirSync(backupsDir, { recursive: true });

  const existing = listGoliveSnapshots(fs, backupsDir);
  const newest = existing[0];
  const newestMs = newest ? snapshotTimestampMs(newest) : NaN;
  const ageMs = Number.isFinite(newestMs) ? now() - newestMs : Infinity;

  if (newest && ageMs < S.GOLIVE_SNAPSHOT_FRESH_MS) {
    return { evidence: { reused_existing_snapshot: true, backup_dir: path.join(backupsDir, newest), age_ms: ageMs } };
  }

  const nowIso = new Date(now()).toISOString();
  const snapshotName = isoToSnapshotName(nowIso);
  const snapshotDir = path.join(backupsDir, snapshotName);
  // ctm-disable ctm/no-main-sync ledger:MT-GOLIVE-WIZARD-STATE
  fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });

  // One consistent single-file copy through SQLite, no -wal/-shm; dbCopied = the copy succeeded.
  let dbCopied = false;
  let dbCopyError = '';
  const copyLiveDb = preflight.copyLiveDb || deps.copyLiveDb || defaultCopyLiveDb;
  const dbPathValue = typeof preflight.dbPath === 'function' ? preflight.dbPath() : preflight.dbPath;
  if (dbPathValue) {
    try {
      await copyLiveDb(path.join(snapshotDir, path.basename(dbPathValue)));
      dbCopied = true;
    } catch (err) { dbCopyError = errMessage(err); } // REPORT: surfaced as evidence.db_copy_error
  }

  let configCopied = false;
  const configSnapshot = typeof preflight.configSnapshot === 'function' ? preflight.configSnapshot() : preflight.configSnapshot;
  if (configSnapshot && typeof configSnapshot === 'object') {
    try {
      // ctm-disable ctm/no-main-sync ledger:MT-GOLIVE-WIZARD-STATE
      fs.writeFileSync(path.join(snapshotDir, 'config.json'), JSON.stringify(configSnapshot, null, 2), { mode: 0o600 });
      configCopied = true;
    } catch { /* best-effort */ }
  }

  // Retention: keep the most recent GOLIVE_SNAPSHOT_RETAIN golive-* dirs;
  // delete only older golive-* dirs (never anything else in backups/).
  const all = listGoliveSnapshots(fs, backupsDir);
  const toDelete = all.slice(GOLIVE_SNAPSHOT_RETAIN);
  const deleted = [];
  for (const name of toDelete) {
    try {
      // ctm-disable ctm/no-main-sync ledger:MT-GOLIVE-WIZARD-STATE
      fs.rmSync(path.join(backupsDir, name), { recursive: true, force: true });
      deleted.push(name);
    } catch { /* best-effort cleanup */ }
  }

  return {
    evidence: {
      reused_existing_snapshot: false,
      backup_dir: snapshotDir,
      db_copied: dbCopied,
      db_copy_error: dbCopyError || null,
      config_copied: configCopied,
      retained: all.filter((n) => !deleted.includes(n)),
      deleted,
    },
  };
}

// ---------------------------------------------------------------------------
// Step 2 — router check (honor-system confirmation + future scan slot)
// ---------------------------------------------------------------------------

// The external port-scan assist is a re-verifying ASSIST,
// never a gate — the confirmation checkbox remains the only thing that can
// move this step out of user_action. A scan finding is surfaced in `detail`
// (so it's impossible to miss) and in evidence.scan, but never flips status.
function routerCheckScanNote(scan) {
  if (!scan) return '';
  if (scan.error) return ` (scan assist could not run: ${scan.error})`;
  const findings = Array.isArray(scan.findings) ? scan.findings : [];
  const openPorts = findings.filter((f) => f && f.state === 'open').map((f) => f.port);
  if (!openPorts.length) return ' Scan assist found no open ports from its vantage (see evidence for caveats).';
  return ` Scan assist found possible OPEN port(s): ${openPorts.join(', ')} — review before going live.`;
}

function verifyRouterCheck(ctx) {
  const { stepState } = ctx;
  const scan = stepState.scan || null;
  if (stepState.confirmed) {
    return verified(`Confirmed at ${stepState.confirmed_at}.${routerCheckScanNote(scan)}`, {
      confirmed_at: stepState.confirmed_at,
      scan,
    });
  }
  return userAction(
    `Confirm there are no port forwards for this host in your router.${routerCheckScanNote(scan)}`,
    { kind: 'confirm', label: 'I confirmed there are no port forwards for this host.' },
    { confirmed_at: null, scan },
  );
}

async function runRouterCheck(ctx) {
  const { deps, stepState, now } = ctx;
  stepState.confirmed = true;
  stepState.confirmed_at = new Date(now()).toISOString();

  // Best-effort scan assist: only runs when the caller wired
  // deps.wanScan (lib/wan-scan.js's createWanScan()). Never throws out of
  // run() — a scan failure is recorded as evidence, not a step failure.
  if (deps.wanScan && typeof deps.wanScan.scan === 'function') {
    try {
      const result = await deps.wanScan.scan();
      stepState.scan = {
        ran_at: result?.ran_at || new Date(now()).toISOString(),
        wan_ip: result?.wan_ip || null,
        method: result?.method || 'unknown',
        findings: Array.isArray(result?.findings) ? result.findings : [],
        caveats: Array.isArray(result?.caveats) ? result.caveats : [],
      };
    } catch (err) {
      stepState.scan = { error: errMessage(err) };
    }
  }

  return { evidence: { confirmed_at: stepState.confirmed_at, scan: stepState.scan || null } };
}

// ---------------------------------------------------------------------------
// Step 3 — instance identity lock
// ---------------------------------------------------------------------------

function verifyIdentityLock(ctx) {
  const { deps, stepState } = ctx;
  const identity = deps.identity || {};
  if (typeof identity.readIdentityFile !== 'function') {
    return failedResult('No identity-file reader configured.');
  }
  let info;
  try {
    info = identity.readIdentityFile(deps.dataDir);
  } catch (err) {
    return failedResult(`Identity file read failed: ${errMessage(err)}`);
  }
  if (!info || !info.instanceId) {
    return failedResult('Instance identity file does not exist or has no instance id yet.');
  }
  if (!stepState.pinned_instance_id) {
    return userAction(
      'Identity file found but not pinned yet.',
      { kind: 'confirm', label: 'Pin this instance identity.' },
      { instance_id: info.instanceId, host_fingerprint: info.hostFingerprint || '' },
    );
  }
  if (stepState.pinned_instance_id !== info.instanceId) {
    return failedResult(`Instance id changed: pinned=${stepState.pinned_instance_id} current=${info.instanceId}`, { /* machine-id-ok: an identity-lock diagnostic must quote the literal ids; a label cannot say which identity drifted */
      pinned_instance_id: stepState.pinned_instance_id,
      current_instance_id: info.instanceId,
    });
  }
  return verified(`Identity stable: ${info.instanceId}`, { /* machine-id-ok: the identity-lock step stamps the literal id it verified; the id IS the fact being confirmed */
    instance_id: info.instanceId,
    host_fingerprint: info.hostFingerprint || '',
  });
}

function runIdentityLock(ctx) {
  const { deps, stepState, now } = ctx;
  const identity = deps.identity || {};
  const info = typeof identity.readIdentityFile === 'function' ? identity.readIdentityFile(deps.dataDir) : null;
  if (!info || !info.instanceId) {
    throw Object.assign(new Error('No instance identity file to pin.'), { code: 'identity_file_missing' });
  }
  stepState.pinned_instance_id = info.instanceId;
  stepState.pinned_at = new Date(now()).toISOString();
  return { evidence: { instance_id: info.instanceId, host_fingerprint: info.hostFingerprint || '', pinned_at: stepState.pinned_at } };
}

// ---------------------------------------------------------------------------
// Step 4 — private admin path (Tailscale Serve, cert fallback)
// ---------------------------------------------------------------------------

async function verifyPrivatePath(ctx) {
  const { deps } = ctx;
  const tailscale = deps.tailscale || {};
  if (typeof tailscale.detectPrivatePath !== 'function') {
    return failedResult('No Tailscale private-path detector configured.');
  }
  let info;
  try {
    info = await tailscale.detectPrivatePath();
  } catch (err) {
    return failedResult(`Tailscale detection failed: ${errMessage(err)}`);
  }
  const serve = info?.serve || {};

  if (serve.configured && serve.serve_url) {
    if (typeof tailscale.probe !== 'function') {
      return pendingResult(
        `Tailscale Serve configured (${serve.serve_url}), but no /livez probe is configured to verify it.`,
        info,
      );
    }
    let probe;
    try {
      probe = await tailscale.probe(serve.serve_url);
    } catch (err) {
      return failedResult(`Serve /livez probe failed: ${errMessage(err)}`, info);
    }
    if (probe && probe.ok) {
      return verified(`Serve answers /livez at ${serve.serve_url}`, { ...info, probe });
    }
    return failedResult(`Serve is configured (${serve.serve_url}) but /livez did not answer.`, { ...info, probe });
  }

  if (serve.not_enabled) {
    return userAction(
      'Tailscale Serve is not enabled on your tailnet.',
      { kind: 'visit_url', url: serve.enable_url || '' },
      info,
    );
  }

  // Serve unavailable for some other reason (CLI missing, tailscale down, ...).
  if (info?.cert_fallback_available) {
    return {
      status: 'pending',
      detail: 'Tailscale Serve is unavailable; the direct-bind cert path has not been verified.',
      evidence: info,
    };
  }
  return failedResult('Tailscale private path is unavailable and no cert fallback exists.', info);
}

async function runPrivatePath(ctx) {
  const { deps } = ctx;
  const tailscale = deps.tailscale || {};
  if (typeof tailscale.applyServe !== 'function') {
    throw Object.assign(new Error('No Tailscale Serve apply function configured.'), { code: 'apply_serve_missing' });
  }
  const port = Number(tailscale.port) || 3456;
  const result = await tailscale.applyServe({ port });
  return { evidence: result };
}

// ---------------------------------------------------------------------------
// Steps 5-6 method dispatch (choosing Cloudflare
// swaps steps 5-6 for the Access equivalents; steps map 1:1).
//
// `deps.method` selects which collaborator object drives these two steps:
//   - 'devtunnel' (default): deps.tunnel — device-code sign-in, existing shape.
//   - 'cloudflare': deps.cloudflareTunnel — same 5-function shape
//     (checkLoginStatus/startLogin/detectSetup/applySetup/probePublicAccess),
//     but "signed in" means "has Cloudflare credentials" (API token /
//     cloudflared login cert / tunnel token on file) rather than a device
//     code, and `startLogin` is optional (credential entry happens through
//     the existing setup endpoints, so its absence just re-verifies).
//   - 'memda': the self-hosted relay. Its deps are TWO objects —
//     the relay enrollment (`deps.memdaRelay`: checkLoginStatus/startLogin = the
//     enrollment code the operator pastes, detectSetup/applySetup = the box client)
//     and the connection-health `memda` probe (`deps.memdaProbe`), which owns the
//     public-access check. `deps.memdaRelay.probePublicAccess` wins when it is set.
// Step ids are unchanged either way — only which deps object is consulted.
// origin_lock/acceptance stay method-agnostic (already true, unchanged).
// ---------------------------------------------------------------------------

function resolveTunnelDeps(deps) {
  // deps.method may be a function so the caller can reflect a live method
  // switch (e.g. Cloudflare Access enabled mid-wizard) — normalizeDeps
  // spreads deps, so a getter would freeze at createGolivePlan() time.
  const raw = typeof deps.method === 'function' ? deps.method() : deps.method;
  const method = raw === 'cloudflare' ? 'cloudflare' : (raw === 'memda' ? 'memda' : 'devtunnel');
  if (method === 'cloudflare') return { method, tunnel: deps.cloudflareTunnel || {} };
  if (method === 'memda') {
    const relay = deps.memdaRelay || {};
    // The probe above (lib/connection-health.js probeMemdaHealth) is the relay's public-access
    // truth; a caller that already put probePublicAccess on the relay object keeps it.
    return { method, tunnel: relay.probePublicAccess ? relay : { ...relay, probePublicAccess: deps.memdaProbe } };
  }
  return { method, tunnel: deps.tunnel || {} };
}

// ---------------------------------------------------------------------------
// Step 5 — tunnel sign-in (existing device-code flow, embedded; Cloudflare's
// equivalent is credentials/token presence)
// ---------------------------------------------------------------------------

async function verifyTunnelSignin(ctx) {
  const { deps } = ctx;
  const { method, tunnel } = resolveTunnelDeps(deps);
  if (typeof tunnel.checkLoginStatus !== 'function') {
    return failedResult(`No ${method} tunnel login-status checker configured.`);
  }
  let status;
  try {
    status = await tunnel.checkLoginStatus();
  } catch (err) {
    return failedResult(`Login status check failed: ${errMessage(err)}`);
  }
  if (status?.signed_in) {
    return verified(`Signed in as ${status.account?.display || status.account?.raw?.email || 'unknown account'}`, status);
  }
  if (method === 'cloudflare') {
    return userAction(
      status?.error || 'Provide Cloudflare credentials (API token, or run cloudflared tunnel login) to continue.',
      { kind: 'cloudflare_credentials', login_command: status?.login?.login_command || null },
      status,
    );
  }
  const login = status?.login || status?.progress?.login || {};
  return userAction(
    status?.error || 'Sign in to the tunnel provider to continue.',
    {
      kind: 'device_code',
      code: login.device_code || '',
      login_url: login.login_url || '',
      expires_hint: '~15 minutes',
    },
    status,
  );
}

async function runTunnelSignin(ctx, input) {
  const { deps } = ctx;
  const { method, tunnel } = resolveTunnelDeps(deps);
  if (typeof tunnel.startLogin !== 'function') {
    // Cloudflare credential entry has no device-code "start" ceremony of its
    // own — the token/cert is supplied through the existing setup endpoints,
    // so run() here is just a re-verify rather than a hard failure.
    if (method === 'cloudflare') return { evidence: null, __reverify: true };
    throw Object.assign(new Error('No tunnel login starter configured.'), { code: 'start_login_missing' });
  }
  const result = await tunnel.startLogin(input || {});
  return { evidence: result };
}

// ---------------------------------------------------------------------------
// Step 6 — create tunnel & supervise (Cloudflare's equivalent is cloudflared
// supervision status + the new probeCloudflarePublicAccess self-probe)
// ---------------------------------------------------------------------------

async function verifyTunnelCreate(ctx) {
  const { deps } = ctx;
  const { method, tunnel } = resolveTunnelDeps(deps);
  if (typeof tunnel.detectSetup !== 'function') {
    return failedResult(`No ${method} tunnel setup detector configured.`);
  }
  let setup;
  try {
    setup = await tunnel.detectSetup();
  } catch (err) {
    return failedResult(`Tunnel setup detection failed: ${errMessage(err)}`);
  }
  if (!setup?.signed_in) {
    return pendingResult('Waiting for tunnel sign-in (step 5).', setup);
  }
  const managed = setup.managed_tunnel || {};
  if (!managed.running || !managed.origin) {
    return pendingResult('Tunnel not created yet.', setup);
  }
  if (typeof tunnel.probePublicAccess !== 'function') {
    return verified(`Tunnel running at ${managed.origin} (unverified — no probe configured)`, setup);
  }
  let probe;
  try {
    probe = await tunnel.probePublicAccess(setup);
  } catch (err) {
    return failedResult(`Public-access self-probe failed: ${errMessage(err)}`, setup);
  }
  if (probe?.ok || (probe?.checked === true && probe?.diagnosis === 'ok')) {
    return verified(`Public URL healthy: ${managed.origin}`, { setup, probe });
  }
  return failedResult(`Tunnel created (${managed.origin}) but the public self-probe did not pass.`, { setup, probe });
}

async function runTunnelCreate(ctx, input) {
  const { deps } = ctx;
  const { method, tunnel } = resolveTunnelDeps(deps);
  if (typeof tunnel.applySetup !== 'function') {
    throw Object.assign(new Error(`No ${method} tunnel apply function configured.`), { code: 'apply_setup_missing' });
  }
  const result = await tunnel.applySetup(input || {});
  return { evidence: result };
}

// ---------------------------------------------------------------------------
// Step 7 — lock the origin
// ---------------------------------------------------------------------------

async function verifyOriginLock(ctx) {
  const { deps, fullState } = ctx;
  const origin = deps.origin || {};
  if (typeof origin.getStatus !== 'function') {
    return failedResult('No canonical-origin status function configured.');
  }
  let status;
  try {
    status = await origin.getStatus();
  } catch (err) {
    return failedResult(`Canonical-origin status failed: ${errMessage(err)}`);
  }
  const warnings = Array.isArray(status?.warnings) ? status.warnings : [];
  if (warnings.length) {
    return failedResult(`Canonical origin has warnings: ${warnings.join(', ')}`, status);
  }
  const identity = deps.identity || {};
  const pinnedId = fullState.steps.identity_lock?.pinned_instance_id;
  if (pinnedId && typeof identity.readIdentityFile === 'function') {
    let info;
    try {
      info = identity.readIdentityFile(deps.dataDir);
    } catch {
      info = null;
    }
    if (info?.instanceId && info.instanceId !== pinnedId) {
      return failedResult(`Instance id changed since identity was pinned: pinned=${pinnedId} current=${info.instanceId}`, status); /* machine-id-ok: an identity-lock diagnostic must quote the literal ids; a label cannot say which identity drifted */
    }
  }
  return verified(`Canonical origin locked: ${status.origin}`, status);
}

async function runOriginLock(ctx) {
  const { deps } = ctx;
  const origin = deps.origin || {};
  if (typeof origin.getStatus !== 'function' || typeof origin.writeLock !== 'function') {
    throw Object.assign(new Error('No canonical-origin lock function configured.'), { code: 'origin_lock_missing' });
  }
  const status = await origin.getStatus();
  const result = await origin.writeLock(status);
  return {
    status: 'running',
    detail: 'Applying canonical origin and scheduling a restart.',
    evidence: { status, result },
  };
}

// ---------------------------------------------------------------------------
// Step 8 — pair device & passkey
// ---------------------------------------------------------------------------

async function verifyPairPasskey(ctx) {
  const { deps } = ctx;
  const pairing = deps.pairing || {};
  if (typeof pairing.countAuthorizedDevices !== 'function' || typeof pairing.countCredentials !== 'function') {
    return failedResult('No pairing/credential counters configured.');
  }
  let devices;
  let credentials;
  try {
    devices = Number(await pairing.countAuthorizedDevices()) || 0;
    credentials = Number(await pairing.countCredentials()) || 0;
  } catch (err) {
    return failedResult(`Pairing/credential lookup failed: ${errMessage(err)}`);
  }
  if (devices >= 1 && credentials >= 1) {
    return verified(`${devices} paired device(s), ${credentials} passkey credential(s).`, { devices, credentials });
  }
  return userAction(
    'Pair a device and register a passkey from this page.',
    { kind: 'confirm', label: 'Pair your device and register a passkey.' },
    { devices, credentials },
  );
}

async function runPairPasskey(ctx) {
  // Pairing/passkey registration happens through the existing device-claim and
  // register-passkey routes (composes existing endpoints) — this
  // step has no direct automation of its own, so run() is just a re-verify.
  return { evidence: null, __reverify: true };
}

// ---------------------------------------------------------------------------
// Step 9 — acceptance run
// ---------------------------------------------------------------------------

function priorStepsSettled(results) {
  return results.every((r) => r.status === 'verified' || r.status === 'skipped');
}

async function verifyAcceptance(ctx) {
  const { deps, fullState, priorResults } = ctx;
  let acceptanceLib;
  try {
    // Lazily required (built in parallel) so this module never hard-fails
    // to load — and its own tests never depend on that lib existing.
    acceptanceLib = require('../../golive-acceptance');
  } catch {
    return pendingResult('Acceptance runner not installed.');
  }
  if (!priorStepsSettled(priorResults)) {
    return pendingResult('Waiting for steps 1-8 to complete.');
  }

  const acceptance = deps.acceptance || {};
  const identity = deps.identity || {};
  let identityInfo = null;
  try {
    identityInfo = typeof identity.readIdentityFile === 'function' ? identity.readIdentityFile(deps.dataDir) : null;
  } catch { /* best-effort */ }

  let originStatus = null;
  try {
    originStatus = typeof deps.origin?.getStatus === 'function' ? await deps.origin.getStatus() : null;
  } catch { /* best-effort */ }

  let privateStatus = null;
  try {
    privateStatus = typeof deps.tailscale?.detectPrivatePath === 'function' ? await deps.tailscale.detectPrivatePath() : null;
  } catch { /* best-effort */ }

  const ctxForAcceptance = {
    publicOrigin: originStatus?.origin || '',
    privateUrl: privateStatus?.serve?.serve_url || '',
    expectedInstanceId: fullState.steps.identity_lock?.pinned_instance_id || identityInfo?.instanceId || '',
    getManifest: acceptance.getManifest || (identityInfo ? async () => ({ instanceId: identityInfo.instanceId }) : undefined),
    deviceToken: acceptance.deviceToken,
    revokeProbe: acceptance.revokeProbe,
    fetchImpl: acceptance.fetchImpl,
    httpRequestImpl: acceptance.httpRequestImpl,
    timeoutMs: acceptance.timeoutMs,
    // The same wanScan collaborator used by router_check's run() assist
    // (deps.wanScan, lib/wan-scan.js's createWanScan()) also drives step 9's
    // wan_exposure_scan check — "runs in step 9 and periodically after
    // go-live" per the acceptance criterion.
    wanScan: deps.wanScan,
  };

  let result;
  try {
    result = await acceptanceLib.runGoliveAcceptance(ctxForAcceptance);
  } catch (err) {
    return failedResult(`Acceptance runner threw: ${errMessage(err)}`);
  }
  return acceptanceLib.acceptanceStepResult(result);
}

async function runAcceptance(ctx) {
  // Fully automated — run() executes the same checks verify() does.
  const result = await verifyAcceptance(ctx);
  return { status: result.status, detail: result.detail, evidence: result.evidence, __skipReverify: true };
}

// ---------------------------------------------------------------------------
// Redaction (pure helper — route layer decides whether secrets may be shown)
// ---------------------------------------------------------------------------

// user_action.code (the device-code login secret) is the only field that must
// never leave the box unless the request is local/tailnet or freshly stepped
// up. login_url and expires_hint are not secrets (generic provider URLs).
function redactGolivePlanSteps(steps, options = {}) {
  const revealSecrets = !!options.revealSecrets;
  return steps.map((step) => {
    if (revealSecrets || !step.user_action || step.user_action.kind !== 'device_code' || !step.user_action.code) {
      return step;
    }
    return {
      ...step,
      user_action: { ...step.user_action, code: '', redacted: true },
    };
  });
}

// ---------------------------------------------------------------------------
// Plan orchestration
// ---------------------------------------------------------------------------

function normalizeDeps(deps) {
  const out = { ...deps };
  if (!out.dataDir) throw new Error('golive-plan: deps.dataDir is required');
  out.fs = out.fs || fsDefault;
  out.now = out.now || (() => Date.now());
  return out;
}

function stepTitle(id, method) {
  // The relay method's sign-in step is where the operator enters the
  // enrollment code (nothing else about the step graph changes).
  if (id === 'tunnel_signin' && method === 'memda') return MEMDA_TUNNEL_SIGNIN_TITLE;
  return S.STEP_TITLES[id] || id;
}

function createGolivePlan(deps) {
  const normalizedDeps = normalizeDeps(deps);
  const running = new Set();
  // The state file is read-modify-written across `await` boundaries inside
  // runStep() (verify() probes are async), so two calls for DIFFERENT step
  // ids could otherwise interleave and lose one side's write. `running` only
  // rejects a duplicate call for the SAME id; this chain serializes every
  // read-modify-write across the whole plan (runStep/skipStep/reset) so no
  // two mutations race on golive-state.json.
  let _writeChain = Promise.resolve();
  function serialized(fn) {
    const result = _writeChain.then(fn, fn);
    _writeChain = result.then(() => {}, () => {});
    return result;
  }

  function readState() {
    return loadState(normalizedDeps.fs, normalizedDeps.dataDir);
  }

  function writeState(state) {
    saveState(normalizedDeps.fs, normalizedDeps.dataDir, state);
  }

  async function computeStep(id, state, priorResults) {
    const stepState = state.steps[id];
    if (stepState.skip_reason) {
      return { status: 'skipped', detail: `Skipped: ${stepState.skip_reason}`, evidence: { skipped_at: stepState.skipped_at } };
    }
    const handler = S.STEP_HANDLERS[id];
    const ctx = { deps: normalizedDeps, stepState, fullState: state, priorResults, now: normalizedDeps.now };
    let result;
    try {
      result = await handler.verify(ctx);
    } catch (err) {
      result = failedResult(`verify() threw: ${errMessage(err)}`);
    }
    if (!result || !S.STATUSES.has(result.status)) {
      result = failedResult('verify() returned an invalid result.');
    }
    return result;
  }

  async function getPlan() {
    const state = readState();
    const results = [];
    for (const id of S.STEP_IDS) {
      // eslint-disable-next-line no-await-in-loop
      const result = await computeStep(id, state, results);
      results.push(result);
    }
    // The method can change live (deps.method may be a function), so the
    // title is resolved per getPlan() call, not frozen at createGolivePlan() time.
    const { method } = resolveTunnelDeps(normalizedDeps);
    const steps = S.STEP_IDS.map((id, i) => ({
      id,
      title: stepTitle(id, method),
      status: results[i].status,
      detail: results[i].detail || '',
      ...(results[i].user_action ? { user_action: results[i].user_action } : {}),
      ...(results[i].evidence !== undefined ? { evidence: results[i].evidence } : {}),
    }));
    const activeStep = steps.find((s) => s.status !== 'verified' && s.status !== 'skipped');
    return { steps, active_step: activeStep ? activeStep.id : null };
  }

  async function runStep(id, input) {
    if (!S.STEP_HANDLERS[id]) {
      throw Object.assign(new Error(`Unknown go-live step: ${id}`), { code: 'unknown_step' });
    }
    if (running.has(id)) {
      throw Object.assign(new Error(`Step "${id}" is already running.`), { code: 'step_already_running' });
    }
    running.add(id);
    try {
      return await serialized(async () => {
        const state = readState();
        const stepState = state.steps[id];
        const handler = S.STEP_HANDLERS[id];
        const runResult = await handler.run(
          { deps: normalizedDeps, stepState, fullState: state, now: normalizedDeps.now },
          input,
        );
        writeState(state);

        // Steps whose run() is inherently async/out-of-band (tunnel_create,
        // tunnel_signin, private_path apply) or that explicitly schedule a
        // restart (origin_lock) re-derive their displayed status from a fresh
        // verify() pass rather than trusting run()'s return value.
        const plan = await getPlan();
        const step = plan.steps.find((s) => s.id === id);
        const at = new Date(normalizedDeps.now()).toISOString();
        const nextState = readState();
        recordEvidenceHistory(nextState, id, { at, status: step.status, detail: step.detail });
        writeState(nextState);

        if (runResult && runResult.status === 'running' && step.status !== 'failed') {
          return { ...step, status: 'running', detail: runResult.detail || step.detail, evidence: runResult.evidence ?? step.evidence };
        }
        // Status/detail always come from the fresh verify() pass (never
        // trust run()'s own claim of success). Evidence is preferred from
        // run() when it explicitly returned one (e.g. preflight's backup
        // evidence, which is more specific than a generic re-verify) — but a
        // step whose run() has nothing new to say (evidence: null, e.g.
        // pair_passkey's re-verify-only run) keeps the freshly verified one.
        if (runResult && runResult.evidence != null) {
          return { ...step, evidence: runResult.evidence };
        }
        return step;
      });
    } finally {
      running.delete(id);
    }
  }

  function skipStep(id, reason) {
    if (!S.STEP_HANDLERS[id]) {
      throw Object.assign(new Error(`Unknown go-live step: ${id}`), { code: 'unknown_step' });
    }
    return serialized(async () => {
      const state = readState();
      const stepState = state.steps[id];
      stepState.skip_reason = String(reason || 'skipped by user').slice(0, 500);
      stepState.skipped_at = new Date(normalizedDeps.now()).toISOString();
      writeState(state);
      return getPlan();
    });
  }

  function reset() {
    return serialized(async () => {
      writeState(defaultState());
      return getPlan();
    });
  }

  return { getPlan, runStep, skipStep, reset };
}
exports.stateFilePath = stateFilePath;
exports.defaultStepState = defaultStepState;
exports.defaultState = defaultState;
exports.loadState = loadState;
exports.saveState = saveState;
exports.recordEvidenceHistory = recordEvidenceHistory;
exports.verified = verified;
exports.pendingResult = pendingResult;
exports.failedResult = failedResult;
exports.userAction = userAction;
exports.errMessage = errMessage;
exports.safeCall = safeCall;
exports.golivenBackupsDir = golivenBackupsDir;
exports.listGoliveSnapshots = listGoliveSnapshots;
exports.snapshotTimestampMs = snapshotTimestampMs;
exports.isoToSnapshotName = isoToSnapshotName;
exports.defaultCopyLiveDb = defaultCopyLiveDb;
exports.verifyPreflight = verifyPreflight;
exports.runPreflight = runPreflight;
exports.routerCheckScanNote = routerCheckScanNote;
exports.verifyRouterCheck = verifyRouterCheck;
exports.runRouterCheck = runRouterCheck;
exports.verifyIdentityLock = verifyIdentityLock;
exports.runIdentityLock = runIdentityLock;
exports.verifyPrivatePath = verifyPrivatePath;
exports.runPrivatePath = runPrivatePath;
exports.resolveTunnelDeps = resolveTunnelDeps;
exports.verifyTunnelSignin = verifyTunnelSignin;
exports.runTunnelSignin = runTunnelSignin;
exports.verifyTunnelCreate = verifyTunnelCreate;
exports.runTunnelCreate = runTunnelCreate;
exports.verifyOriginLock = verifyOriginLock;
exports.runOriginLock = runOriginLock;
exports.verifyPairPasskey = verifyPairPasskey;
exports.runPairPasskey = runPairPasskey;
exports.priorStepsSettled = priorStepsSettled;
exports.verifyAcceptance = verifyAcceptance;
exports.runAcceptance = runAcceptance;
exports.redactGolivePlanSteps = redactGolivePlanSteps;
exports.normalizeDeps = normalizeDeps;
exports.stepTitle = stepTitle;
exports.createGolivePlan = createGolivePlan;

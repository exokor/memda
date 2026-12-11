// @a4-section microsoft-dev-tunnel-setup/part-03 -- moved verbatim from ../microsoft-dev-tunnel-setup.js (V lines 2074-3054) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let ACCOUNT_LIMITS_CHECK_INTERVAL_MS, CREDENTIAL_CHECK_INTERVAL_MS, HOST_HEADER_MODE_DEFAULT,
  HOST_HEADER_MODE_PASSTHROUGH, LOGIN_REUSE_MS, PUBLIC_PROBE_INTERVAL_MS, PUBLIC_PROBE_RETRIES,
  PUBLIC_PROBE_RETRY_DELAY_MS, PUBLIC_PROBE_TIMEOUT_MS, accountQuotaExhausted, annotateWatchdogState,
  appendManagedTunnelHostEvent, attachedGroupOptions, checkMicrosoftDevTunnelLoginStatus, clusterPinFallback,
  command, createTunnelId, defaultExecFile, defaultSpawn, detectLoginStatus, detectManagedMicrosoftDevTunnel,
  detectMicrosoftDevTunnelSetup, devTunnelLoginError, disableMicrosoftDevTunnelKeepAwake,
  edgeBlockSuppressesProbe, ensurePersistentTunnel, fs, getMicrosoftDevTunnelKeepAwakeStatus,
  getMicrosoftDevTunnelProgress, getTrafficInspection, hostStartFailureText, inspectManagedTunnelProcess,
  inspectMicrosoftTunnelAccessUnderLease, isHeaderPassthroughHostFailure, isTunnelOwnershipError, isoAfter,
  killProcessTree, loadLoginProcessState, loadManagedTunnelState, loginProviderArgs, loginProviderLabel,
  loginStatePath, logsDir, managedStatePath, managedTunnelAccessSummary, managedTunnelDesiredRunning,
  managedTunnelProcessUsable, managementBackoffActive, microsoftTunnelRenewalDue, nextManagementBackoff,
  normalizeLoginProvider, normalizeTunnelId, openLoginUrl, openProcessLogStream, ownerTunnelPolicy,
  parseDevTunnelBrowserAuthUrl, parseDevTunnelLoginHints, path, pidIsRunning, preflightDevTunnelHostCensus,
  probeMicrosoftDevTunnelPublicAccessWithRetries, processProgressFromState, readMicrosoftAccountLimits,
  readMicrosoftTunnelMeter, reconcileMicrosoftDevTunnelKeepAwake,
  resetMicrosoftDevTunnelPrivateAccessUnderLease, resetProcessLogFiles, setupDir,
  startMicrosoftDevTunnelHostAttempt, withManagedTunnelLease, writeLoginProcessState, writeManagedTunnelState;
srv.$mirrors({
  ACCOUNT_LIMITS_CHECK_INTERVAL_MS: (v) => { ACCOUNT_LIMITS_CHECK_INTERVAL_MS = v; },
  CREDENTIAL_CHECK_INTERVAL_MS: (v) => { CREDENTIAL_CHECK_INTERVAL_MS = v; },
  HOST_HEADER_MODE_DEFAULT: (v) => { HOST_HEADER_MODE_DEFAULT = v; },
  HOST_HEADER_MODE_PASSTHROUGH: (v) => { HOST_HEADER_MODE_PASSTHROUGH = v; },
  LOGIN_REUSE_MS: (v) => { LOGIN_REUSE_MS = v; },
  PUBLIC_PROBE_INTERVAL_MS: (v) => { PUBLIC_PROBE_INTERVAL_MS = v; },
  PUBLIC_PROBE_RETRIES: (v) => { PUBLIC_PROBE_RETRIES = v; },
  PUBLIC_PROBE_RETRY_DELAY_MS: (v) => { PUBLIC_PROBE_RETRY_DELAY_MS = v; },
  PUBLIC_PROBE_TIMEOUT_MS: (v) => { PUBLIC_PROBE_TIMEOUT_MS = v; },
  accountQuotaExhausted: (v) => { accountQuotaExhausted = v; },
  annotateWatchdogState: (v) => { annotateWatchdogState = v; },
  appendManagedTunnelHostEvent: (v) => { appendManagedTunnelHostEvent = v; },
  attachedGroupOptions: (v) => { attachedGroupOptions = v; },
  checkMicrosoftDevTunnelLoginStatus: (v) => { checkMicrosoftDevTunnelLoginStatus = v; },
  clusterPinFallback: (v) => { clusterPinFallback = v; }, command: (v) => { command = v; },
  createTunnelId: (v) => { createTunnelId = v; }, defaultExecFile: (v) => { defaultExecFile = v; },
  defaultSpawn: (v) => { defaultSpawn = v; }, detectLoginStatus: (v) => { detectLoginStatus = v; },
  detectManagedMicrosoftDevTunnel: (v) => { detectManagedMicrosoftDevTunnel = v; },
  detectMicrosoftDevTunnelSetup: (v) => { detectMicrosoftDevTunnelSetup = v; },
  devTunnelLoginError: (v) => { devTunnelLoginError = v; },
  disableMicrosoftDevTunnelKeepAwake: (v) => { disableMicrosoftDevTunnelKeepAwake = v; },
  edgeBlockSuppressesProbe: (v) => { edgeBlockSuppressesProbe = v; },
  ensurePersistentTunnel: (v) => { ensurePersistentTunnel = v; }, fs: (v) => { fs = v; },
  getMicrosoftDevTunnelKeepAwakeStatus: (v) => { getMicrosoftDevTunnelKeepAwakeStatus = v; },
  getMicrosoftDevTunnelProgress: (v) => { getMicrosoftDevTunnelProgress = v; },
  getTrafficInspection: (v) => { getTrafficInspection = v; },
  hostStartFailureText: (v) => { hostStartFailureText = v; },
  inspectManagedTunnelProcess: (v) => { inspectManagedTunnelProcess = v; },
  inspectMicrosoftTunnelAccessUnderLease: (v) => { inspectMicrosoftTunnelAccessUnderLease = v; },
  isHeaderPassthroughHostFailure: (v) => { isHeaderPassthroughHostFailure = v; },
  isTunnelOwnershipError: (v) => { isTunnelOwnershipError = v; }, isoAfter: (v) => { isoAfter = v; },
  killProcessTree: (v) => { killProcessTree = v; },
  loadLoginProcessState: (v) => { loadLoginProcessState = v; },
  loadManagedTunnelState: (v) => { loadManagedTunnelState = v; },
  loginProviderArgs: (v) => { loginProviderArgs = v; }, loginProviderLabel: (v) => { loginProviderLabel = v; },
  loginStatePath: (v) => { loginStatePath = v; }, logsDir: (v) => { logsDir = v; },
  managedStatePath: (v) => { managedStatePath = v; },
  managedTunnelAccessSummary: (v) => { managedTunnelAccessSummary = v; },
  managedTunnelDesiredRunning: (v) => { managedTunnelDesiredRunning = v; },
  managedTunnelProcessUsable: (v) => { managedTunnelProcessUsable = v; },
  managementBackoffActive: (v) => { managementBackoffActive = v; },
  microsoftTunnelRenewalDue: (v) => { microsoftTunnelRenewalDue = v; },
  nextManagementBackoff: (v) => { nextManagementBackoff = v; },
  normalizeLoginProvider: (v) => { normalizeLoginProvider = v; },
  normalizeTunnelId: (v) => { normalizeTunnelId = v; }, openLoginUrl: (v) => { openLoginUrl = v; },
  openProcessLogStream: (v) => { openProcessLogStream = v; },
  ownerTunnelPolicy: (v) => { ownerTunnelPolicy = v; },
  parseDevTunnelBrowserAuthUrl: (v) => { parseDevTunnelBrowserAuthUrl = v; },
  parseDevTunnelLoginHints: (v) => { parseDevTunnelLoginHints = v; }, path: (v) => { path = v; },
  pidIsRunning: (v) => { pidIsRunning = v; },
  preflightDevTunnelHostCensus: (v) => { preflightDevTunnelHostCensus = v; },
  probeMicrosoftDevTunnelPublicAccessWithRetries: (v) => { probeMicrosoftDevTunnelPublicAccessWithRetries = v; },
  processProgressFromState: (v) => { processProgressFromState = v; },
  readMicrosoftAccountLimits: (v) => { readMicrosoftAccountLimits = v; },
  readMicrosoftTunnelMeter: (v) => { readMicrosoftTunnelMeter = v; },
  reconcileMicrosoftDevTunnelKeepAwake: (v) => { reconcileMicrosoftDevTunnelKeepAwake = v; },
  resetMicrosoftDevTunnelPrivateAccessUnderLease: (v) => { resetMicrosoftDevTunnelPrivateAccessUnderLease = v; },
  resetProcessLogFiles: (v) => { resetProcessLogFiles = v; }, setupDir: (v) => { setupDir = v; },
  startMicrosoftDevTunnelHostAttempt: (v) => { startMicrosoftDevTunnelHostAttempt = v; },
  withManagedTunnelLease: (v) => { withManagedTunnelLease = v; },
  writeLoginProcessState: (v) => { writeLoginProcessState = v; },
  writeManagedTunnelState: (v) => { writeManagedTunnelState = v; },
});
// @a4-prelude-end

async function startMicrosoftDevTunnelHost(tunnelId, options = {}) {
  try {
    return await startMicrosoftDevTunnelHostAttempt(tunnelId, {
      ...options,
      hostHeaderMode: HOST_HEADER_MODE_PASSTHROUGH,
    });
  } catch (err) {
    if (err?.originPublicationMismatch === true || ownerTunnelPolicy.isConnectorUnknown(err)) throw err;
    const bare = await clusterPinFallback(err, tunnelId, options, { loadManagedTunnelState, appendManagedTunnelHostEvent, isHeaderPassthroughHostFailure });
    if (bare) return startMicrosoftDevTunnelHost(tunnelId, bare);
    ownerTunnelPolicy.requireHeaderFallbackAllowed(options, err, isHeaderPassthroughHostFailure(err));
    return startMicrosoftDevTunnelHostAttempt(tunnelId, {
      ...options,
      hostHeaderMode: HOST_HEADER_MODE_DEFAULT, headerPassthroughFallback: true,
      headerPassthroughFallbackReason: hostStartFailureText(err).trim().slice(0, 800),
    });
  }
}

async function applyMicrosoftDevTunnelSetupUnderLease(input = {}, options = {}) {
  const previous = loadManagedTunnelState(options) || {};
  const previousProcess = previous.pid ? await inspectManagedTunnelProcess(previous, options) : null;
  const { response, reusableHost, tunnelId, preflightDone } = await ownerTunnelPolicy.prepareReplacementCensus({ savedState: previous, processInfo: previousProcess, input, processUsable: managedTunnelProcessUsable, normalizeTunnelId, createTunnelId, preflight: preflightDevTunnelHostCensus, options });
  if (response) return response;

  const detected = await detectMicrosoftDevTunnelSetup(options);
  if (!detected.installed) {
    return { ok: false, error_code: 'devtunnel_cli_missing', error: detected.error || 'Microsoft devtunnel CLI is not installed.', setup: detected };
  }
  if (!detected.signed_in) {
    return { ok: false, error_code: 'devtunnel_login_required', error: 'Sign in to Microsoft Dev Tunnels before starting the tunnel.', setup: detected };
  }

  if (reusableHost) {
    let persistent = null;
    try {
      persistent = await ensurePersistentTunnel(previous.tunnel_id, { ...options, input });
    } catch (err) {
      const recoveryError = await ownerTunnelPolicy.ownershipRecoveryError(
        err, previous, options, appendManagedTunnelHostEvent, isTunnelOwnershipError,
      );
      return {
        ok: false,
        error_code: ownerTunnelPolicy.hostStartErrorCode(recoveryError, 'devtunnel_access_failed', isTunnelOwnershipError),
        error: String(recoveryError?.stderr || recoveryError?.message || recoveryError || 'Microsoft dev tunnel access setup failed').slice(0, 800),
        setup: detected,
      };
    }
    const access = persistent && persistent.access;
    const managed = await detectManagedMicrosoftDevTunnel(options);
    return {
      ok: true,
      reused: true,
      tunnel_id: managed.tunnel_id,
      origin: managed.origin,
      mobile_url: managed.mobile_url,
      inspect_url: managed.inspect_url,
      managed_tunnel: {
        ...managed,
        access,
        access_mode: access.mode,
        last_access_check_at: access.checked_at,
        access_error: access.error || '',
        tunnel_renewal: persistent.tunnel_renewal,
      },
      traffic: getTrafficInspection(),
    };
  }
  const unknown = await ownerTunnelPolicy.connectorCensusPreflightIfNeeded(preflightDone, preflightDevTunnelHostCensus, tunnelId, previous, previousProcess, options);
  if (unknown) return unknown;
  if (previousProcess && previousProcess.running && !managedTunnelProcessUsable(previousProcess, previous, options)) {
    killProcessTree(previous.pid, options);
  }

  try {
    const persistent = await ensurePersistentTunnel(tunnelId, { ...options, input });
    const managed = await startMicrosoftDevTunnelHost(tunnelId, {
      ...options,
      access: persistent.access,
      tunnelRenewal: persistent.tunnel_renewal,
    });
    return {
      ok: true,
      reused: false,
      recreated: false,
      tunnel_id: tunnelId,
      origin: managed.origin,
      mobile_url: managed.mobile_url,
      inspect_url: managed.inspect_url,
      managed_tunnel: managed,
      traffic: getTrafficInspection(),
    };
  } catch (err) {
    if (ownerTunnelPolicy.isConnectorUnknown(err)) return ownerTunnelPolicy.connectorUnknownResponse(await detectManagedMicrosoftDevTunnel(options));
    const recoveryError = await ownerTunnelPolicy.ownershipRecoveryError(
      err, previous, options, appendManagedTunnelHostEvent, isTunnelOwnershipError,
    );
    return {
      ok: false,
      error_code: ownerTunnelPolicy.hostStartErrorCode(recoveryError, 'devtunnel_start_failed', isTunnelOwnershipError),
      error: String(recoveryError?.stderr || recoveryError?.message || recoveryError || 'Microsoft dev tunnel setup failed').slice(0, 800),
      setup: detected,
    };
  }
}

async function restoreMicrosoftDevTunnelHostUnderLease(options = {}) {
  const state = loadManagedTunnelState(options);
  if (!state) {
    return { ok: true, restored: false, reason: 'not_configured', managed_tunnel: { configured: false, running: false } };
  }

  const managed = await detectManagedMicrosoftDevTunnel(options);
  if (managed.process_state === 'unknown') return { ...ownerTunnelPolicy.connectorUnknownResponse(managed), restored: false };
  if (!managedTunnelDesiredRunning(state)) {
    return { ok: true, restored: false, reason: 'not_desired', managed_tunnel: managed };
  }
  const replacementNeeded = (managed.running && !managedTunnelProcessUsable(managed, state, options)) || options.forceRestart === true || !managed.running;
  const censusUnknown = replacementNeeded && await ownerTunnelPolicy.connectorCensusPreflight(preflightDevTunnelHostCensus, state.tunnel_id, state, null, options);
  if (censusUnknown) return { ...censusUnknown, restored: false };
  if (ownerTunnelPolicy.preflightOriginContinuity(state, options)) return { ...ownerTunnelPolicy.originMigrationRequiredResponse(), restored: false, managed_tunnel: managed };
  if (managed.running && options.forceRestart === true) {
    killProcessTree(state.pid, options);
  } else if (managedTunnelProcessUsable(managed, state, options)) {
    const due = microsoftTunnelRenewalDue(state, options);
    let persistent = null;
    if (options.repairAccess === true || options.renewTunnel === true || options.renew_tunnel === true || options.renewAccess === true || options.renew_access === true || due.tunnel || due.access) {
      try {
        persistent = await ensurePersistentTunnel(state.tunnel_id, {
          ...options,
          accessMode: state.access_mode || state.access?.mode || options.accessMode || options.access_mode,
          renewTunnel: options.renewTunnel === true || options.renew_tunnel === true || due.tunnel,
          renewAccess: options.renewAccess === true || options.renew_access === true || due.access,
        });
      } catch (err) {
        const recoveryError = await ownerTunnelPolicy.ownershipRecoveryError(
          err, state, options, appendManagedTunnelHostEvent, isTunnelOwnershipError,
        );
        const latest = await detectManagedMicrosoftDevTunnel(options);
        return {
          ok: false,
          restored: false,
          error_code: ownerTunnelPolicy.hostStartErrorCode(recoveryError, 'devtunnel_restore_failed', isTunnelOwnershipError),
          error: String(recoveryError?.stderr || recoveryError?.message || recoveryError || 'Microsoft dev tunnel restore failed').slice(0, 800),
          managed_tunnel: latest,
        };
      }
    }
    const latest = await detectManagedMicrosoftDevTunnel(options);
    return {
      ok: true,
      restored: false,
      already_running: true,
      managed_tunnel: persistent && persistent.access
        ? {
          ...latest,
          access: persistent.access,
          access_mode: persistent.access.mode,
          last_access_check_at: persistent.access.checked_at,
          access_error: persistent.access.error || '',
          tunnel_renewal: persistent.tunnel_renewal,
        }
        : latest,
    };
  }
  if (managed.running && !managedTunnelProcessUsable(managed, state, options)) {
    killProcessTree(state.pid, options);
  }
  const tunnelId = normalizeTunnelId(state.tunnel_id || '');
  if (!tunnelId) {
    return { ok: false, restored: false, error_code: 'missing_tunnel_id', error: 'Saved Microsoft dev tunnel state is missing a valid tunnel id.', managed_tunnel: managed };
  }

  const login = await detectLoginStatus(options);
  if (login.installed === false) {
    const nextState = {
      ...state,
      desired_running: true,
      last_restore_failed_at: new Date().toISOString(),
      restore_error: login.error || 'Microsoft devtunnel CLI is not installed or not on PATH.',
    };
    writeManagedTunnelState(nextState, options);
    return { ok: false, restored: false, error_code: 'devtunnel_cli_missing', error: nextState.restore_error, managed_tunnel: await detectManagedMicrosoftDevTunnel(options) };
  }
  if (!login.signed_in) {
    const nextState = {
      ...state,
      desired_running: true,
      last_restore_failed_at: new Date().toISOString(),
      restore_error: 'Dev Tunnels sign-in is required before CTM can restore the tunnel host.',
    };
    writeManagedTunnelState(nextState, options);
    return { ok: false, restored: false, error_code: 'devtunnel_login_required', error: nextState.restore_error, managed_tunnel: await detectManagedMicrosoftDevTunnel(options) };
  }

  try {
    const persistent = await ensurePersistentTunnel(tunnelId, {
      ...options,
      accessMode: state.access_mode || state.access?.mode || options.accessMode || options.access_mode,
    });
    const restored = await startMicrosoftDevTunnelHost(tunnelId, {
      ...options,
      access: persistent.access,
      tunnelRenewal: persistent.tunnel_renewal,
    });
    return { ok: true, restored: true, recreated: false, managed_tunnel: restored };
  } catch (err) {
    if (ownerTunnelPolicy.isConnectorUnknown(err)) {
      const latest = loadManagedTunnelState(options) || state;
      const diagnostic = await detectManagedMicrosoftDevTunnel(options);
      return {
        ...ownerTunnelPolicy.connectorUnknownResponse(diagnostic),
        restored: false,
        managed_tunnel: diagnostic,
        saved_tunnel_id: latest.tunnel_id || '',
      };
    }
    if (err?.originPublicationMismatch === true) {
      const nextState = ownerTunnelPolicy.originMigrationRestoreState(loadManagedTunnelState(options) || state, err.message, new Date().toISOString());
      writeManagedTunnelState(nextState, options);
      return ownerTunnelPolicy.originMigrationRestoreResponse(nextState, await detectManagedMicrosoftDevTunnel(options));
    }
    const recoveryError = await ownerTunnelPolicy.ownershipRecoveryError(
      err, state, options, appendManagedTunnelHostEvent, isTunnelOwnershipError,
    );
    const nextState = {
      ...(loadManagedTunnelState(options) || state),
      pid: null,
      desired_running: true,
      last_restore_failed_at: new Date().toISOString(),
      restore_error: String(recoveryError?.stderr || recoveryError?.message || recoveryError || 'Microsoft dev tunnel restore failed').slice(0, 800),
    };
    writeManagedTunnelState(nextState, options);
    return { ok: false, restored: false, error_code: ownerTunnelPolicy.hostStartErrorCode(recoveryError, 'devtunnel_restore_failed', isTunnelOwnershipError), error: nextState.restore_error, managed_tunnel: await detectManagedMicrosoftDevTunnel(options) };
  }
}

async function checkMicrosoftDevTunnelAvailabilityUnderLease(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const checkedAt = new Date(nowFn()).toISOString();
  const state = loadManagedTunnelState(options);
  if (state?.pid) {
    const processInfo = await inspectManagedTunnelProcess(state, options);
    if (processInfo.process_state === 'unknown') {
      return {
        ...ownerTunnelPolicy.connectorUnknownResponse(await detectManagedMicrosoftDevTunnel(options)),
        checked: true,
        recovered: false,
        reason: 'connector_unknown',
        keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      };
    }
  }
  const keepAwake = await reconcileMicrosoftDevTunnelKeepAwake(options);
  if (!state) {
    return {
      ok: true,
      checked: true,
      recovered: false,
      reason: 'not_configured',
      keep_awake: keepAwake,
      managed_tunnel: { configured: false, running: false },
    };
  }
  if (!managedTunnelDesiredRunning(state)) {
    await annotateWatchdogState({ last_watchdog_check_at: checkedAt, watchdog_error: '' }, options);
    return {
      ok: true,
      checked: true,
      recovered: false,
      reason: 'not_desired',
      keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
    };
  }

  const previousLogin = loadLoginProcessState(options) || {};
  const credentialIntervalMs = Number(options.credentialCheckIntervalMs || CREDENTIAL_CHECK_INTERVAL_MS);
  const lastCredentialCheckMs = Date.parse(previousLogin.login_checked_at || '');
  const credentialDue = !Number.isFinite(lastCredentialCheckMs)
    || Date.now() - lastCredentialCheckMs >= credentialIntervalMs;
  const shouldCheckCredential = options.checkCredential === true
    && (options.checkCredentialIfDue !== true || credentialDue);
  const credential = shouldCheckCredential
    ? await checkMicrosoftDevTunnelLoginStatus({ ...options, includeSetup: false })
    : (options.checkCredential === true ? {
      signed_in: previousLogin.signed_in === true,
      provider: previousLogin.provider || normalizeLoginProvider(options),
      provider_label: previousLogin.provider_label || loginProviderLabel(previousLogin.provider),
      account: previousLogin.account || null,
      transition: '',
      management_state: previousLogin.signed_in === true ? 'healthy' : 'login_required',
    } : null);
  if (shouldCheckCredential) {
    await annotateWatchdogState({
      last_credential_check_at: checkedAt,
      next_credential_check_at: isoAfter(checkedAt, credentialIntervalMs),
    }, options);
  }
  // Read Microsoft's own account bandwidth meter (`devtunnel limits -j`) at most once
  // per 30 min while signed in. This is the one quota truth still available while the HOST is down
  // (the edge block only appears once a probe reaches the Dev Tunnels edge). The fresh value is
  // persisted and drives the restore gates below for the rest of this tick.
  let accountLimits = state.account_limits || null;
  if (previousLogin.signed_in === true
    && !(nowFn() - Date.parse(state.account_limits?.checked_at) < ACCOUNT_LIMITS_CHECK_INTERVAL_MS)) {
    const limits = await readMicrosoftAccountLimits({ ...options, now: nowFn });
    if (limits) {
      await annotateWatchdogState({ account_limits: limits }, options);
      accountLimits = limits;
    }
  }
  // The SAME tick and ≥30 min gate also reads Microsoft's per-tunnel byte meter; a
  // failed read leaves the persisted `vendor_meter` untouched and the next tick retries.
  if (previousLogin.signed_in === true && state.tunnel_id
    && !(nowFn() - Date.parse(state.vendor_meter?.checked_at) < ACCOUNT_LIMITS_CHECK_INTERVAL_MS)) {
    const meter = await readMicrosoftTunnelMeter(state.tunnel_id, { ...options, now: nowFn });
    if (meter) await annotateWatchdogState({ vendor_meter: meter }, options);
  }
  const quotaState = { ...state, account_limits: accountLimits };
  const attachCredential = (managed) => {
    if (!credential || !managed) return managed;
    const managementState = credential.signed_in
      ? 'healthy'
      : (credential.management_state === 'unknown' ? 'unknown' : (managed.running ? 'at_risk' : 'login_required'));
    return {
      ...managed,
      management_state: managementState,
      management_at_risk: managementState === 'at_risk',
      login: {
        signed_in: credential.signed_in,
        provider: credential.provider,
        provider_label: credential.provider_label,
        account: credential.account,
        transition: credential.transition,
      },
    };
  };
  const before = attachCredential(await detectManagedMicrosoftDevTunnel(options));
  await annotateWatchdogState({
    last_watchdog_check_at: checkedAt,
    watchdog_error: '',
    ...(credential && credential.signed_in === true ? { renewal_blocked_by_login: false } : {}),
  }, options);
  if (managedTunnelProcessUsable(before, state)) {
    let managed = before;
    const due = microsoftTunnelRenewalDue(state, options);
    const mutationRequested = options.repairAccess === true || options.renewTunnel === true || options.renew_tunnel === true || options.renewAccess === true || options.renew_access === true || due.tunnel || due.access;
    if (mutationRequested && credential && credential.signed_in !== true && credential.management_state !== 'unknown') {
      managed = {
        ...managed,
        renewal_blocked_by_login: true,
        tunnel_renewal_due: !!due.tunnel,
        access_renewal_due: !!due.access,
      };
      await annotateWatchdogState({
        last_watchdog_check_at: checkedAt,
        renewal_blocked_by_login: true,
        tunnel_renewal_due: !!due.tunnel,
        access_renewal_due: !!due.access,
        watchdog_error: `${credential.provider_label || 'Dev Tunnels'} sign-in is required before tunnel management can resume.`,
      }, options);
      return {
        ok: true,
        checked: true,
        recovered: false,
        reason: 'running_management_at_risk',
        keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
        managed_tunnel: managed,
      };
    }
    if (mutationRequested) {
      try {
        const persistent = await ensurePersistentTunnel(state.tunnel_id, {
          ...options,
          accessMode: state.access_mode || state.access?.mode || options.accessMode || options.access_mode,
          renewTunnel: options.renewTunnel === true || options.renew_tunnel === true || due.tunnel,
          renewAccess: options.renewAccess === true || options.renew_access === true || due.access,
        });
        const latest = attachCredential(await detectManagedMicrosoftDevTunnel(options));
        const access = persistent.access;
        managed = {
          ...latest,
          access,
          access_mode: access.mode,
          last_access_check_at: access.checked_at,
          access_error: access.error || '',
          tunnel_renewal: persistent.tunnel_renewal,
        };
      } catch (err) {
        const error = String(err?.stderr || err?.message || err || 'Microsoft tunnel access repair failed.').slice(0, 800);
        await annotateWatchdogState({ last_watchdog_check_at: checkedAt, watchdog_error: error, access_error: error }, options);
        return {
          ok: false,
          checked: true,
          recovered: false,
          reason: 'access_repair_failed',
          error,
          keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
          managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
        };
      }
    }
    // While the Dev Tunnels EDGE has this tunnel blocked (HTTP 429 account quota), do not
    // probe at all — every request burns the same quota again and none can succeed. The host
    // stays untouched; the block expires on its own and the first probe after it clears state.
    // The probe gate is bounded by the recheck hour (edgeBlockSuppressesProbe), so the
    // watchdog re-probes the edge at most once per hour during a block — a stale or forged
    // block cannot silence probing (and thus recovery) for an arbitrary future time.
    const activeEdgeBlock = edgeBlockSuppressesProbe(state.edge_block, nowFn());
    if (activeEdgeBlock) {
      return {
        ok: false,
        checked: true,
        recovered: false,
        reason: 'tunnel_quota_blocked',
        edge_block: state.edge_block,
        keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
        managed_tunnel: managed,
      };
    }
    const lastPublicProbeMs = Date.parse(state.public_probe?.checked_at || '');
    const publicProbeDue = !Number.isFinite(lastPublicProbeMs)
      || nowFn() - lastPublicProbeMs >= Number(options.publicProbeIntervalMs || PUBLIC_PROBE_INTERVAL_MS);
    if (options.verifyPublicAccess === true
      && (options.verifyPublicAccessIfDue !== true || publicProbeDue)) {
      // Host process is alive here (managedTunnelProcessUsable above). Retry the public probe with
      // backoff so a transient wake/relay blip doesn't trigger a force-restart that would flip the
      // relay cluster and change the phone URL — devtunnel reconnects in-process on the SAME url.
      const probe = await probeMicrosoftDevTunnelPublicAccessWithRetries({ managed_tunnel: managed }, {
        ...options,
        timeoutMs: options.publicProbeTimeoutMs
          || options.timeoutMs
          || Number(process.env.CTM_MS_TUNNEL_PROBE_TIMEOUT_MS)
          || PUBLIC_PROBE_TIMEOUT_MS,
        probeRetries: options.probeRetries
          || Number(process.env.CTM_MS_TUNNEL_PROBE_RETRIES)
          || PUBLIC_PROBE_RETRIES,
        probeRetryDelayMs: options.probeRetryDelayMs
          ?? (Number.isFinite(Number(process.env.CTM_MS_TUNNEL_PROBE_RETRY_DELAY_MS))
            ? Number(process.env.CTM_MS_TUNNEL_PROBE_RETRY_DELAY_MS)
            : PUBLIC_PROBE_RETRY_DELAY_MS),
      });
      await annotateWatchdogState({
        public_probe: {
          checked: !!probe.checked,
          checked_at: probe.checked_at || new Date().toISOString(),
          status: Number(probe.status) || 0,
          diagnosis: probe.diagnosis || '',
          ctm_reachable: !!probe.ctm_reachable,
          blocked_by_tunnel_auth: !!probe.blocked_by_tunnel_auth,
          message: String(probe.message || '').slice(0, 300),
        },
      }, options);
      managed = { ...managed, public_probe: probe };
      if (probe.diagnosis === 'tunnel_quota_blocked') {
        // The EDGE (not the host) refuses every request to this tunnel until blocked_until.
        // A force-restart would SIGTERM a perfectly healthy host and then fail its own
        // management calls against the same block. Persist the block and keep the host alive.
        const edgeBlock = { ...probe.edge_block, observed_at: new Date(nowFn()).toISOString() };
        await annotateWatchdogState({
          last_watchdog_check_at: checkedAt,
          edge_block: edgeBlock,
        }, options);
        return {
          ok: false,
          checked: true,
          recovered: false,
          reason: 'tunnel_quota_blocked',
          edge_block: edgeBlock,
          public_probe: probe,
          keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
          managed_tunnel: managed,
        };
      }
      // First probe after the block expired that is not 429 clears it.
      if (state.edge_block) {
        await annotateWatchdogState({ edge_block: null }, options);
      }
      if (probe.ctm_reachable) {
        if (state.management_backoff) await annotateWatchdogState({ management_backoff: null }, options);
        return {
          ok: true,
          checked: true,
          recovered: false,
          reason: 'running',
          keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
          managed_tunnel: managed,
        };
      }
      if (probe.blocked_by_tunnel_auth) {
        if (managed.access?.mode === 'ctm_authenticated') {
          const error = probe.message || 'Microsoft Dev Tunnels is still requiring provider sign-in even though CTM-authenticated tunnel access is configured.';
          await annotateWatchdogState({ last_watchdog_check_at: checkedAt, watchdog_error: error }, options);
          return {
            ok: false,
            checked: true,
            recovered: false,
            reason: 'unexpected_tunnel_auth_gate',
            error,
            public_probe: probe,
            keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
            managed_tunnel: managed,
          };
        }
        await annotateWatchdogState({ last_watchdog_check_at: checkedAt, watchdog_error: '' }, options);
        return {
          ok: true,
          checked: true,
          recovered: false,
          reason: 'private_tunnel_auth_required',
          public_probe: probe,
          keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
          managed_tunnel: managed,
        };
      }
      // Microsoft's own account meter can say the 5 GB monthly quota is spent even
      // while the edge block is not observed (e.g. the host is down). A forced restart makes the
      // same management calls that fail with "Rate limit exceeded", so hold off until the meter
      // resets. Same shape as the management-backoff gate, tagged with its own reason/source.
      const aliveQuota = accountQuotaExhausted(quotaState, nowFn());
      if (aliveQuota) {
        return {
          ok: false,
          checked: true,
          recovered: false,
          skipped: true,
          reason: 'tunnel_quota_blocked',
          quota_source: 'account_limits',
          retry_at: aliveQuota.resets_at,
          public_probe: probe,
          keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
          managed_tunnel: managed,
        };
      }
      // The force-restart itself makes management API calls; when the management API is
      // rate-limiting us, hold off instead of SIGTERM-ing a healthy host into a restore that
      // cannot succeed.
      const aliveBackoffActive = managementBackoffActive(state, nowFn());
      if (aliveBackoffActive) {
        return {
          ok: false,
          checked: true,
          recovered: false,
          skipped: true,
          reason: 'management_backoff',
          retry_at: aliveBackoffActive.until,
          public_probe: probe,
          keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
          managed_tunnel: managed,
        };
      }
      const restarted = await restoreMicrosoftDevTunnelHost({ ...options, repairAccess: true, forceRestart: true });
      if (restarted.ok && restarted.managed_tunnel?.running) {
        await annotateWatchdogState({
          last_watchdog_check_at: checkedAt,
          last_watchdog_recovered_at: new Date(nowFn()).toISOString(),
          watchdog_error: '',
          management_backoff: null,
        }, options);
        return {
          ok: true,
          checked: true,
          recovered: true,
          reason: 'public_probe_restarted',
          public_probe: probe,
          keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
          managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
        };
      }
      const error = restarted.error || probe.message || 'Microsoft tunnel public URL did not reach CTM.';
      // Lineage uses the RAW backoff (even an expired one keeps its failures count for the
      // next window); only the gate above is the active-window helper.
      const aliveNext = nextManagementBackoff(state.management_backoff, restarted.error || error, nowFn(), options.random);
      await annotateWatchdogState({
        last_watchdog_check_at: checkedAt,
        watchdog_error: error,
        ...(aliveNext ? { management_backoff: aliveNext } : {}),
      }, options);
      return {
        ok: false,
        checked: true,
        recovered: false,
        reason: restarted.reason || restarted.error_code || probe.diagnosis || 'public_probe_failed',
        error,
        public_probe: probe,
        keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
        managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
      };
    }
    if (state.management_backoff) await annotateWatchdogState({ management_backoff: null }, options);
    return {
      ok: true,
      checked: true,
      recovered: false,
      reason: 'running',
      keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      managed_tunnel: managed,
    };
  }

  // The dead-host restore path is where "Rate limit exceeded" is observed today —
  // Microsoft's own meter is the account-wide truth. If it says the monthly quota is spent, wait
  // for its reset instead of issuing management calls that cannot succeed.
  const quotaBlocked = accountQuotaExhausted(quotaState, nowFn());
  if (quotaBlocked) {
    return {
      ok: false,
      checked: true,
      recovered: false,
      skipped: true,
      reason: 'tunnel_quota_blocked',
      quota_source: 'account_limits',
      retry_at: quotaBlocked.resets_at,
      keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
    };
  }
  // The Dev Tunnels MANAGEMENT API is rate-limited — calling the CLI again right now cannot
  // succeed, it just burns the limit. Wait for the backoff window before any restore attempt.
  const backoffActive = managementBackoffActive(state, nowFn());
  if (backoffActive) {
    return {
      ok: false,
      checked: true,
      recovered: false,
      skipped: true,
      reason: 'management_backoff',
      retry_at: backoffActive.until,
      keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
    };
  }
  const result = await restoreMicrosoftDevTunnelHost(options);
  if (result.ok && result.managed_tunnel?.running) {
    await annotateWatchdogState({
      last_watchdog_check_at: checkedAt,
      last_watchdog_recovered_at: new Date(nowFn()).toISOString(),
      watchdog_error: '',
      management_backoff: null,
    }, options);
    return {
      ok: true,
      checked: true,
      recovered: !!result.restored,
      reason: result.restored ? 'restored' : (result.reason || 'already_running'),
      keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
    };
  }

  const error = result.error || 'Microsoft tunnel recovery failed.';
  // Lineage uses the RAW backoff (even an expired one keeps its failures count for the next
  // window); only the gate above is the active-window helper.
  const next = nextManagementBackoff(state.management_backoff, result.error, nowFn(), options.random);
  await annotateWatchdogState({
    last_watchdog_check_at: checkedAt,
    watchdog_error: error,
    ...(next ? { management_backoff: next } : {}),
  }, options);
  return {
    ok: false,
    checked: true,
    recovered: false,
    reason: result.reason || result.error_code || 'restore_failed',
    error,
    keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
    managed_tunnel: await detectManagedMicrosoftDevTunnel(options),
  };
}

async function stopMicrosoftDevTunnelUnderLease(options = {}) {
  const state = loadManagedTunnelState(options);
  let inspected = null;
  if (state?.pid) {
    inspected = await inspectManagedTunnelProcess(state, options);
    if (inspected.process_state === 'unknown') {
      return {
        ...ownerTunnelPolicy.connectorUnknownResponse({ ...state, configured: true, ...inspected }),
        stopped: false,
        keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      };
    }
  }
  await disableMicrosoftDevTunnelKeepAwake(options);
  if (!state) return { ok: true, stopped: false, keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options), managed_tunnel: { configured: false, running: false } };
  if (!state.pid) {
    const nextState = { ...state, desired_running: false, stopped_at: new Date().toISOString() };
    writeManagedTunnelState(nextState, options);
    return {
      ok: true,
      stopped: false,
      keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
      managed_tunnel: { ...nextState, configured: true, running: false, state_path: managedStatePath(options) },
    };
  }
  const stopped = inspected.running ? killProcessTree(state.pid, options) : false;
  const nextState = {
    ...state,
    pid: null,
    desired_running: false,
    stopped_at: new Date().toISOString(),
    stale_pid: inspected.stale_pid || undefined,
  };
  writeManagedTunnelState(nextState, options);
  return {
    ok: true,
    stopped,
    keep_awake: await getMicrosoftDevTunnelKeepAwakeStatus(options),
    managed_tunnel: {
      ...nextState,
      configured: true,
      running: false,
      pid_running: !!inspected.pid_running,
      process_verified: false,
      state_path: managedStatePath(options),
    },
  };
}

function stopLoginProcessState(state, options = {}) {
  if (!state || !state.pid) return false;
  const stopped = killProcessTree(state.pid, options);
  try {
    writeLoginProcessState({ ...state, running: false, stopped_at: new Date().toISOString() }, options);
  } catch {}
  return stopped;
}

let bindManagedTunnelApis; srv.$step(() => { ({ bindManagedTunnelApis } = require('./managed-tunnel-lease')); }, 'const');
let applyMicrosoftDevTunnelSetup, restoreMicrosoftDevTunnelHost, checkMicrosoftDevTunnelAvailability, stopMicrosoftDevTunnel, resetMicrosoftDevTunnelPrivateAccess; srv.$step(() => { ({
  applyMicrosoftDevTunnelSetup,
  restoreMicrosoftDevTunnelHost,
  checkMicrosoftDevTunnelAvailability,
  stopMicrosoftDevTunnel,
  resetMicrosoftDevTunnelPrivateAccess,
} = bindManagedTunnelApis(withManagedTunnelLease, {
  apply: applyMicrosoftDevTunnelSetupUnderLease,
  restore: restoreMicrosoftDevTunnelHostUnderLease,
  check: checkMicrosoftDevTunnelAvailabilityUnderLease,
  stop: stopMicrosoftDevTunnelUnderLease,
  reset: resetMicrosoftDevTunnelPrivateAccessUnderLease,
})); }, 'const');

async function inspectMicrosoftTunnelAccess(tunnelId, options = {}) {
  try {
    return await withManagedTunnelLease(options, (leased) => inspectMicrosoftTunnelAccessUnderLease(tunnelId, leased));
  } catch (err) {
    if (err?.code !== 'CTM_TUNNEL_LOCK_TIMEOUT') throw err;
    const message = 'Another Microsoft Dev Tunnel operation is in progress. Retry shortly.';
    return managedTunnelAccessSummary({
      checked_at: new Date().toISOString(),
      list_error: message,
      error: message,
    }, options);
  }
}

function loginStateProvider(state = {}) {
  if (state.provider) return normalizeLoginProvider({ provider: state.provider });
  return /\s-g(?:\s|$)/.test(String(state.command || '')) ? 'github' : 'microsoft';
}

function loginStateIsReusable(state, provider, options = {}) {
  if (!state || state.error_code || state.error) return false;
  if (loginStateProvider(state) !== provider) return false;
  if (!state.running || !pidIsRunning(state.pid)) return false;
  const started = Date.parse(state.started_at || '');
  if (!Number.isFinite(started)) return false;
  const now = Number(options.nowMs || Date.now());
  return now - started < Number(options.loginReuseMs || LOGIN_REUSE_MS);
}

async function logoutMicrosoftDevTunnelUser(options = {}) {
  const previous = loadLoginProcessState(options);
  if (previous && previous.running && pidIsRunning(previous.pid)) {
    stopLoginProcessState(previous, options);
  }

  const execFile = options.execFile || defaultExecFile;
  const args = ['user', 'logout'];
  // Keep the provider the user last signed in with so the next sign-in (and the
  // one-click Reconnect action) defaults to the same account type.
  const previousProvider = loginStateProvider(previous || {});
  const baseState = {
    ...(previous || {}),
    running: false,
    pid: null,
    provider: previousProvider,
    provider_label: loginProviderLabel(previousProvider),
    command: command('devtunnel', args).display,
    login_url: '',
    device_code: '',
    error: '',
    error_code: '',
    signed_out_at: new Date().toISOString(),
  };
  try {
    const result = await execFile('devtunnel', args, {
      encoding: 'utf8',
      timeout: options.commandTimeoutMs || 15000,
      maxBuffer: 512 * 1024,
    });
    const stoppedTunnel = options.stopTunnel === false ? null : await stopMicrosoftDevTunnel(options).catch((err) => ({
      ok: false,
      error: String(err?.message || err || 'Could not stop existing Microsoft tunnel').slice(0, 800),
    }));
    const nextState = {
      ...baseState,
      stdout: String(result?.stdout || '').trim().slice(0, 800),
      stderr: String(result?.stderr || '').trim().slice(0, 800),
    };
    writeLoginProcessState(nextState, options);
    return {
      ok: true,
      already_signed_out: false,
      stopped_tunnel: stoppedTunnel,
      logout: { ...nextState, state_path: loginStatePath(options) },
      setup: await detectMicrosoftDevTunnelSetup(options),
      progress: getMicrosoftDevTunnelProgress(options),
    };
  } catch (err) {
    const text = String(`${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`);
    const alreadySignedOut = /not\s+(?:logged|signed)\s+in|no\s+user|login\s+required/i.test(text);
    const nextState = {
      ...baseState,
      already_signed_out: alreadySignedOut,
      error_code: alreadySignedOut ? '' : (err?.code === 'ENOENT' ? 'devtunnel_cli_missing' : 'devtunnel_logout_failed'),
      error: alreadySignedOut ? '' : text.trim().slice(0, 800),
    };
    writeLoginProcessState(nextState, options);
    if (alreadySignedOut) {
      const stoppedTunnel = options.stopTunnel === false ? null : await stopMicrosoftDevTunnel(options).catch((stopErr) => ({
        ok: false,
        error: String(stopErr?.message || stopErr || 'Could not stop existing Microsoft tunnel').slice(0, 800),
      }));
      return {
        ok: true,
        already_signed_out: true,
        stopped_tunnel: stoppedTunnel,
        logout: { ...nextState, state_path: loginStatePath(options) },
        setup: await detectMicrosoftDevTunnelSetup(options),
        progress: getMicrosoftDevTunnelProgress(options),
      };
    }
    return {
      ok: false,
      already_signed_out: false,
      error_code: nextState.error_code,
      error: nextState.error || 'Microsoft Dev Tunnels sign-out failed.',
      logout: { ...nextState, state_path: loginStatePath(options) },
      setup: await detectMicrosoftDevTunnelSetup(options).catch(() => null),
      progress: getMicrosoftDevTunnelProgress(options),
    };
  }
}

function startMicrosoftDevTunnelLogin(input = {}, options = {}) {
  const fsImpl = options.fs || fs;
  fsImpl.mkdirSync(setupDir(options), { recursive: true, mode: 0o700 });
  const logDir = logsDir(options);
  fsImpl.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logDir, 'devtunnel-login.log');
  const errorLogPath = path.join(logDir, 'devtunnel-login.err');
  // No explicit provider (e.g. the one-click Reconnect health action) → stick to
  // the last-used provider instead of silently switching account types.
  const requestedProvider = String(input.provider || '').trim() || (input.github === true ? 'github' : '');
  const provider = requestedProvider
    ? normalizeLoginProvider({ provider: requestedProvider })
    : loginStateProvider(loadLoginProcessState(options) || {});
  const forceNew = input.force_new === true || input.forceNew === true || input.regenerate === true;
  const previous = loadLoginProcessState(options);
  if (!forceNew && loginStateIsReusable(previous, provider, options)) {
    const login = processProgressFromState(previous, options);
    return {
      ok: true,
      reused: true,
      login,
      progress: getMicrosoftDevTunnelProgress(options),
    };
  }
  if (previous && previous.running && pidIsRunning(previous.pid)) {
    stopLoginProcessState(previous, options);
  }
  resetProcessLogFiles([logPath, errorLogPath], options);
  const args = ['user', 'login'];
  args.push(...loginProviderArgs(provider));
  // Microsoft: prefer browser-auth. devtunnel >= 1.0.1886 (MSAL 4.84.1) opens the
  // system browser and completes the sign-in via a localhost listener, which is
  // reliable where the device-code flow derails (it bounces some Microsoft
  // accounts to a localhost reply URL nothing is listening on). `-v` lets us
  // capture the authorization URL to surface a fallback "Open sign-in" link.
  // GitHub keeps the simple device-code flow. Callers can force device-code with
  // device_code:true (e.g. a future headless-server escape hatch).
  const forceDeviceCode = input.device_code === true || input.deviceCode === true || options.forceDeviceCode === true;
  const useBrowserAuth = provider === 'microsoft' && !forceDeviceCode;
  if (useBrowserAuth) {
    args.push('-v');
  } else {
    const useDeviceCode = input.device_code !== false && input.deviceCode !== false;
    if (useDeviceCode) args.push('-d');
  }
  const spawn = options.spawn || defaultSpawn;
  const child = spawn('devtunnel', args, {
    cwd: setupDir(options),
    ...attachedGroupOptions({ platform: options.platform }),
    // PATH pass-through — see detectLoginStatus/execDevTunnel above.
    env: { ...process.env, ...(options.env || {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = openProcessLogStream(fsImpl, logPath);
  const err = openProcessLogStream(fsImpl, errorLogPath);
  const state = {
    pid: child && child.pid ? child.pid : null,
    running: !!(child && child.pid),
    provider,
    provider_label: loginProviderLabel(provider),
    auth_mode: useBrowserAuth ? 'browser' : 'device_code',
    command: command('devtunnel', args).display,
    log_path: logPath,
    error_log_path: errorLogPath,
    started_at: new Date().toISOString(),
  };
  writeLoginProcessState(state, options);
  let current = state;
  let combined = '';
  let browserStatusWritten = false;
  function update(partial) {
    current = { ...current, ...partial };
    writeLoginProcessState(current, options);
  }
  function onData(chunk, stream) {
    const text = String(chunk || '');
    combined += text;
    if (useBrowserAuth) {
      // Browser-auth emits very noisy MSAL verbose output. Keep the raw stream
      // out of the UI-facing log; surface only the sign-in URL + a clean status.
      // devtunnel itself opens the system browser, so we do NOT re-open it here.
      const url = parseDevTunnelBrowserAuthUrl(combined);
      let next = {};
      if (url && url !== current.login_url) next.login_url = url;
      if (url && !browserStatusWritten && out && !out.destroyed) {
        browserStatusWritten = true;
        out.write('Opening Microsoft sign-in in your browser…\nFinish every prompt; CTM completes sign-in automatically.\n');
      }
      const failure = devTunnelLoginError(combined);
      next = { ...next, ...failure };
      if (Object.keys(next).length) update(next);
      return;
    }
    if (stream && !stream.destroyed) stream.write(text);
    const hints = parseDevTunnelLoginHints(combined);
    const failure = devTunnelLoginError(combined);
    let next = { ...hints, ...failure };
    if (hints.login_url) next = openLoginUrl(hints.login_url, { ...current, ...next }, options);
    update(next);
  }
  if (child.stdout) child.stdout.on('data', (chunk) => onData(chunk, out));
  if (child.stderr) child.stderr.on('data', (chunk) => onData(chunk, err));
  child.once('error', (spawnErr) => {
    update({ running: false, error: String(spawnErr?.message || spawnErr || 'Login failed').slice(0, 800), finished_at: new Date().toISOString() });
    try { if (out) out.end(); } catch {}
    try { if (err) err.end(); } catch {}
  });
  child.once('exit', (code, signal) => {
    update({ running: false, exit_code: code, signal: signal || '', finished_at: new Date().toISOString() });
    try { if (out) out.end(); } catch {}
    try { if (err) err.end(); } catch {}
    if (code === 0) {
      checkMicrosoftDevTunnelLoginStatus({ ...options, includeSetup: false }).catch((loginErr) => {
        update({ login_check_error: String(loginErr?.message || loginErr || 'Could not verify Dev Tunnels sign-in').slice(0, 800) });
      });
    }
  });
  return {
    ok: true,
    login: { ...current, state_path: loginStatePath(options) },
    progress: getMicrosoftDevTunnelProgress(options),
  };
}
// @a4-epilogue-begin
srv.$provide({
  get applyMicrosoftDevTunnelSetup() { return applyMicrosoftDevTunnelSetup; },
  get restoreMicrosoftDevTunnelHost() { return restoreMicrosoftDevTunnelHost; },
  get checkMicrosoftDevTunnelAvailability() { return checkMicrosoftDevTunnelAvailability; },
  get stopMicrosoftDevTunnel() { return stopMicrosoftDevTunnel; },
  get resetMicrosoftDevTunnelPrivateAccess() { return resetMicrosoftDevTunnelPrivateAccess; },
  get inspectMicrosoftTunnelAccess() { return inspectMicrosoftTunnelAccess; },
  get loginStateProvider() { return loginStateProvider; },
  get logoutMicrosoftDevTunnelUser() { return logoutMicrosoftDevTunnelUser; },
  get startMicrosoftDevTunnelLogin() { return startMicrosoftDevTunnelLogin; },
}, 'cccccffff');
}; // @a4-epilogue-end

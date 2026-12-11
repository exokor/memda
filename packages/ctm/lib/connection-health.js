'use strict';

/**
 * Unified phone/remote-access connection health.
 *
 * Produces ONE normalized health record per method (Microsoft Dev Tunnel, Memda Remote
 * relay, Tailscale) so the Access page can show a single status truth, detect
 * expiry/offline, fire an action-required notification on the TRANSITION to broken, and
 * auto-recover when the user fixes it.
 *
 * Probes are READ-ONLY (no recovery side-effects) — the existing Microsoft watchdog owns
 * actually fixing the tunnel; this module reports state and offers `action` endpoints the
 * client triggers. Cheap enough to poll (~20s): the only network cost is a cached,
 * bounded reachability GET of each PUBLIC tunnel origin (tailnet MagicDNS is skipped),
 * so the recommended phone URL is one a phone can actually reach — not a dead tunnel or
 * a tailnet-only URL. See _probeOriginReachable / _pickRecommended.
 *
 * Record shape:
 *   { method, state, detail, origin, action, since, checked_at }
 *   state: 'ok' | 'warning' | 'degraded' | 'expired' | 'offline' | 'error' | 'not_configured'
 *   action: null | { kind, endpoint, method }   // a one-click fix the client can POST/GET
 */

const fs = require('fs');
const { createHash, X509Certificate } = require('crypto');

const microsoft = require('./microsoft-dev-tunnel-setup');
// The persisted-probe freshness window is the SAME constant the watchdog uses to
// decide when to re-probe, so health can reuse a probe that is still current instead of issuing
// its own on every recompute.
const { PUBLIC_PROBE_INTERVAL_MS } = microsoft;
const { edgeBlockActive, accountQuotaExhausted, ACCOUNT_QUOTA_WARN_PERCENT, quotaWindow, quotaPace } = require('./devtunnel-edge-limit');
const { TUNNEL_BANDWIDTH_QUOTA_BYTES } = require('./tunnel-egress-ledger');
// The two surface-identical note strings are built here so server.js builds
// nothing itself. No cycle: phone-access-health requires only tunnel-egress-ledger.
const { tunnelPaceNote, tunnelUnaccountedNote } = require('./phone-access-health');
const tailscale = require('./tailscale-setup');
const tailscaleCertificates = require('./tailscale-cert-lifecycle');
const { hostIdentityAccessAllowed } = require('./host-identity-access');
// The sharp-rise + pre-cap alert section the Access page renders. Read-only here:
// the runner (server/init/03.js) owns the tick, the episode state and the log line; this module only
// surfaces the last verdict with each card's `dismissed` flag resolved.
const relayTrafficAlert = require('./relay-traffic-alert');

const CERT_SOON_MS = 24 * 60 * 60 * 1000;

// States that count as "broken" (drive the Reconnect badge + action-required notification).
const BROKEN = new Set(['expired', 'offline', 'error']);

// method -> { state, since } — transition cache (also keeps `since` accurate between polls).
//
// ONE cache PER CONSUMER. A transition is an EDGE — it belongs to
// the caller that observed the state change — and a single module-level map hands the edge to
// whichever caller ran first: the 60 s connection-alerts watcher (server/init/05.js) and the
// Access page's poll (public/js/setup.js keys its reconnect toast on `health.transitions`) call the
// same function, so the first of the two consumed the edge and the other saw `transitions: []`.
// A separate map per named consumer means each consumer sees every edge exactly once, and the
// default consumer's cache — the one this module has always exported as `_stateCache` — keeps its
// exact previous behaviour, because the default caller's name never changes.
//
// The key space is the small, fixed set of names this codebase passes ('default',
// 'connection-alerts'); nothing derives a consumer name from user input.
const DEFAULT_TRANSITION_CONSUMER = 'default';
const _transitionCaches = new Map();

function _transitionCacheFor(consumer) {
  const key = String(consumer || DEFAULT_TRANSITION_CONSUMER) || DEFAULT_TRANSITION_CONSUMER;
  let cache = _transitionCaches.get(key);
  if (!cache) {
    cache = new Map();
    _transitionCaches.set(key, cache);
  }
  return cache;
}

// The default consumer's map — byte-for-byte the module-level `_stateCache` of old.
const _stateCache = _transitionCacheFor(DEFAULT_TRANSITION_CONSUMER);

function _rec(method, { state, detail, origin = '', action = null, ...extra }) {
  return { method, state, detail, origin, action, ...extra };
}

// Microsoft records always carry the Dev Tunnels edge block, null when not blocked, so
// /api/setup/connection-health and /api/phone/health can render one truth about a 429 quota.
function _microsoftRec(tunnelBlock, fields) {
  return _rec('microsoft', { ...fields, tunnel_block: tunnelBlock === undefined ? null : tunnelBlock });
}

/**
 * Is the outbound-only
 * policy in force on this machine? Never throws — an unreadable policy is "not in force", so a
 * broken module can only ever restore today's records, never suppress a tunnel action silently.
 */
function _outboundOnlyInForce() {
  try {
    return require('./outbound-only').outboundOnlyInForce() === true;
  } catch {
    // expected: no policy module in this tree (a bare fixture) — nothing is suppressed then
    return false;
  }
}

// How far past its scheduled renewal the managed tunnel is (ms; 0 = on track).
// Considers both the tunnel renewal and the anonymous-access renewal.
function _renewalOverdueMs(managed, now = Date.now()) {
  let worst = 0;
  for (const key of ['next_tunnel_renewal_at', 'next_access_renewal_at']) {
    const at = Date.parse(managed && managed[key] || '');
    if (Number.isFinite(at) && now > at) worst = Math.max(worst, now - at);
  }
  return worst;
}

function _microsoftPairability(setup) {
  const managed = setup && setup.managed_tunnel || {};
  const accessMode = managed.access_mode || managed.access?.mode || '';
  const probe = managed.public_probe || setup?.public_probe || {};
  const managementAtRisk = setup?.signed_in === false || managed.management_at_risk === true;
  if (!setup?.mobile_url && !managed.origin) {
    return { pairable: false, pairing_block_reason: 'origin_missing', management_at_risk: managementAtRisk };
  }
  if (!managed.running) {
    return { pairable: false, pairing_block_reason: 'tunnel_offline', management_at_risk: managementAtRisk };
  }
  if (accessMode !== 'ctm_authenticated') {
    return { pairable: false, pairing_block_reason: 'provider_auth_gate', management_at_risk: managementAtRisk };
  }
  if (managed.renewal_blocked_by_login === true) {
    return { pairable: false, pairing_block_reason: 'login_required_for_renewal', management_at_risk: true };
  }
  if (_tunnelBlockFor(managed)) {
    return { pairable: false, pairing_block_reason: 'tunnel_quota_blocked', management_at_risk: managementAtRisk };
  }
  if (!probe.checked || probe.ctm_reachable !== true) {
    return { pairable: false, pairing_block_reason: 'public_probe_failed', management_at_risk: managementAtRisk };
  }
  return { pairable: true, pairing_block_reason: '', management_at_risk: managementAtRisk };
}

// The Dev Tunnels EDGE refusing every request
// to this tunnel (HTTP 429, account quota) is a state of ITS OWN — not a dead host and not a
// probe failure. Health reads the persisted block instead of probing (each probe burns quota).
// The active-window check itself is the shared edgeBlockActive helper (devtunnel-edge-limit.js).
function _tunnelEdgeBlockActive(managed, now = Date.now()) {
  return edgeBlockActive(managed && managed.edge_block, now);
}

// Microsoft's own account meter is a second, host-independent block source — the edge
// block is only observed while a probe is possible, the meter exists even while the host is down.
// One helper so the block record, the 'blocked' branch, and pairability agree on one shape.
function _tunnelBlockFor(managed, now = Date.now()) {
  const edgeBlock = _tunnelEdgeBlockActive(managed, now);
  if (edgeBlock) return { kind: edgeBlock.kind || 'unknown', blocked_until: edgeBlock.blocked_until };
  const exhausted = accountQuotaExhausted(managed, now);
  if (exhausted) return { kind: 'account_quota', blocked_until: exhausted.resets_at };
  return null;
}

function _managedAccountExhausted(managed, now = Date.now()) {
  return accountQuotaExhausted(managed, now);
}

// The display payload for Microsoft's account bandwidth meter (null when unread).
// `warn` flags the 80% design threshold; the same shape feeds the phone footer and desktop line.
function _managedAccountUsage(managed) {
  const limits = managed && managed.account_limits;
  if (!limits || !limits.checked_at) return null;
  const percent = Number(limits.percent);
  if (!Number.isFinite(percent)) return null;
  return {
    percent,
    used_text: String(limits.used_text || ''),
    limit_text: String(limits.limit_text || ''),
    resets_at: String(limits.resets_at || ''),
    checked_at: String(limits.checked_at || ''),
    warn: percent >= ACCOUNT_QUOTA_WARN_PERCENT,
  };
}

// Microsoft's OWN per-tunnel byte meter
// (`devtunnel show -j`), persisted by the watchdog beside account_limits. Null until the first
// successful read; the shape is exactly { download_bytes, upload_bytes, checked_at }.
function _managedVendorMeter(managed) {
  const meter = managed && managed.vendor_meter;
  if (!meter || !meter.checked_at) return null;
  const download = Number(meter.download_bytes);
  const upload = Number(meter.upload_bytes);
  if (!Number.isFinite(download) || !Number.isFinite(upload)) return null;
  return {
    download_bytes: download,
    upload_bytes: upload,
    checked_at: String(meter.checked_at || ''),
  };
}

// The vendor-reconciliation section data — Microsoft's meter moved more than CTM's ledger
// counted over the trailing window. Built here (the health payload is the one place both the
// ledger snapshot and the account/vendor meters meet) and rendered identically by the phone
// (lib/phone-access-health.js) and the desktop card (public/js/setup.js). null when not flagged.
// The severity word here is `warn`; the phone section scale spells it `warning`.
function tunnelEgressUnaccounted(reconcileResult) {
  if (!reconcileResult || reconcileResult.flagged !== true) return null;
  return {
    id: 'tunnel_egress_unaccounted',
    level: 'warning',
    status: 'unaccounted',
    vendor_delta_bytes: Number(reconcileResult.vendor_delta_bytes) || 0,
    ledger_bytes: Number(reconcileResult.ledger_bytes) || 0,
    unaccounted_bytes: Number(reconcileResult.unaccounted_bytes) || 0,
    ratio: Number.isFinite(reconcileResult.ratio) ? reconcileResult.ratio : null,
    samples: Number(reconcileResult.samples) || 0,
    span_ms: Number(reconcileResult.span_ms) || 0,
    window_ms: Number(reconcileResult.window_ms) || 0,
  };
}

// The pace projection for the CURRENT quota window. usedBytes prefers Microsoft's own
// account meter (percent × quota, the number the Dev Tunnels limits page shows) and falls back to
// the ledger's own period bytes; the window comes from the meter's resets_at via quotaWindow().
function tunnelEgressPace({ accountLimits, egress, nowMs = Date.now() } = {}) {
  const quotaBytes = Number(egress && egress.quota_bytes) > 0
    ? Number(egress.quota_bytes)
    : TUNNEL_BANDWIDTH_QUOTA_BYTES;
  const window = quotaWindow(accountLimits, nowMs);
  // `Number(null)` is 0 — finite — so an unread meter would otherwise project zero usage.
  const percent = accountLimits ? Number(accountLimits.percent) : NaN;
  const usedBytes = Number.isFinite(percent)
    ? (percent / 100) * quotaBytes
    : (Number(egress && egress.period_bytes) || 0);
  return quotaPace({
    usedBytes,
    windowStartMs: window.start_ms,
    windowEndMs: window.end_ms,
    nowMs,
    quotaBytes,
    last24hBytes: Number(egress && egress.last_24h_bytes) || 0,
  });
}

// The ONE place the egress truth is composed onto a health payload — the vendor
// sample, the vendor quota window, the reconciliation, the pace projection and both server-built
// note strings. Mutates and returns `payload`; a null `ledger` resets every field so a caller that
// catches a ledger failure still renders health without the egress truth.
function attachTunnelEgressTruth(payload, ledger, nowMs = Date.now()) {
  if (!ledger) {
    payload.tunnel_egress = null;
    payload.tunnel_egress_unaccounted = null;
    payload.tunnel_egress_unaccounted_note = '';
    payload.tunnel_egress_pace = null;
    payload.tunnel_egress_pace_note = '';
    return payload;
  }
  const accountLimits = payload.tunnel_account_usage || null;
  // The vendor sample is appended FIRST so this read takes part in the reconciliation below;
  // recordVendorSample dedupes by the read's own `at`, so a repeated call records it once.
  const meter = payload.tunnel_vendor_meter || null;
  const meterAtMs = meter ? Date.parse(meter.checked_at) : NaN;
  if (Number.isFinite(meterAtMs)) {
    ledger.recordVendorSample({
      atMs: meterAtMs,
      downloadBytes: meter.download_bytes,
      uploadBytes: meter.upload_bytes,
    });
  }
  const window = quotaWindow(accountLimits, nowMs);
  payload.tunnel_egress = ledger.snapshot({ sinceMs: window.start_ms, nowMs });
  const unaccounted = tunnelEgressUnaccounted(payload.tunnel_egress && payload.tunnel_egress.reconcile);
  payload.tunnel_egress_unaccounted = unaccounted;
  payload.tunnel_egress_unaccounted_note = tunnelUnaccountedNote(unaccounted);
  const pace = tunnelEgressPace({ accountLimits, egress: payload.tunnel_egress, nowMs });
  payload.tunnel_egress_pace = pace;
  payload.tunnel_egress_pace_note = tunnelPaceNote(pace);
  return payload;
}

function _tailscalePairability(setup, certificate, recoveryState) {
  const origin = setup && setup.mobile_url || '';
  if (!origin) return { pairable: false, pairing_block_reason: 'origin_missing' };
  if (String(setup && setup.backend_state || '') !== 'Running' || setup && setup.available === false) {
    return { pairable: false, pairing_block_reason: 'tailscale_offline' };
  }
  if (!certificate || certificate.managed !== true) {
    return { pairable: false, pairing_block_reason: 'certificate_unmanaged' };
  }
  if (['invalid', 'expired', 'not_yet_valid'].includes(certificate.state)) {
    return { pairable: false, pairing_block_reason: `certificate_${certificate.state}` };
  }
  const probe = recoveryState && recoveryState.last_probe || {};
  if (probe.ok !== true || !probe.fingerprint) {
    return { pairable: false, pairing_block_reason: 'served_path_unverified' };
  }
  if (certificate.fingerprint
    && String(certificate.fingerprint).toUpperCase() !== String(probe.fingerprint).toUpperCase()) {
    return { pairable: false, pairing_block_reason: 'served_certificate_mismatch' };
  }
  return { pairable: true, pairing_block_reason: '' };
}

async function probeMicrosoftHealth(opts) {
  try {
    const d = await microsoft.detectMicrosoftDevTunnelSetup(opts);
    const managed = d.managed_tunnel || {};
    const configured = !!(managed.configured || managed.desired_running || managed.tunnel_id);
    // While the Dev Tunnels edge has this tunnel blocked (HTTP 429, account quota),
    // probing is actively harmful — every request burns the same exhausted quota and none
    // can reach CTM. Report the persisted block instead; the watchdog owns clearing it.
    const edgeBlock = _tunnelEdgeBlockActive(managed);
    const accountExhausted = _managedAccountExhausted(managed);
    const tunnelBlock = _tunnelBlockFor(managed);
    const tunnelBlocked = !!tunnelBlock;
    // Every Microsoft record carries the account meter display (null when unread) so
    // the desktop line and phone footer render one truth. `mrec` folds it into each record.
    const tunnel_account_usage = _managedAccountUsage(managed);
    // The managed host's header mode, already
    // in the detect record, rides on every Microsoft record so server.js can pair it with the
    // ledger witness WITHOUT re-detecting (that detect is sync fs + process inspection).
    const tunnel_header_passthrough = managed.header_passthrough === true;
    // Microsoft's OWN per-tunnel byte meter (`devtunnel show -j`), persisted by the
    // watchdog. Rides the record beside the account meter so server.js can append the ledger
    // sample from the main process (the watchdog runs in a worker thread).
    const tunnel_vendor_meter = _managedVendorMeter(managed);
    const mrec = (block, fields) => _microsoftRec(block, { tunnel_account_usage, tunnel_vendor_meter, tunnel_header_passthrough, ...fields });
    // An outbound-only
    // machine accepts no inbound connection, so it has no dev tunnel to install, start, renew or
    // PROBE — every tunnel action is suppressed and the record names the reason. Checked BEFORE the
    // public probe: probing a tunnel this machine must never serve would only spend its quota.
    if (_outboundOnlyInForce()) {
      return mrec(null, {
        state: 'not_configured',
        detail: 'This machine is outbound-only — it accepts no inbound dev tunnel.',
        origin: d.mobile_url,
        reason: 'outbound_only_machine',
        pairable: false,
        pairing_block_reason: 'outbound_only_machine',
      });
    }
    if (!tunnelBlocked && configured && managed.running) {
      // Setup detection reports process/access state, but does not run the public
      // probe required by pairing. Check the current URL rather than stale evidence.
      // The watchdog already probes the public URL on PUBLIC_PROBE_INTERVAL_MS and
      // persists the result as public_probe — probing again on every health recompute (the Access
      // page polls) is CTM spending tunnel quota on itself. Reuse a persisted probe that is still
      // fresh; probe only when it is stale or absent (a probe without `checked_at` is never fresh).
      const now = Number.isFinite(opts?.now) ? opts.now : Date.now();
      const lastProbeMs = Date.parse(managed.public_probe?.checked_at || '');
      const probeFresh = Number.isFinite(lastProbeMs) && (now - lastProbeMs) < PUBLIC_PROBE_INTERVAL_MS;
      if (probeFresh) {
        d.managed_tunnel = { ...managed };
      } else {
        const publicProbe = await microsoft.probeMicrosoftDevTunnelPublicAccess(d, opts);
        d.managed_tunnel = { ...managed, public_probe: publicProbe };
      }
    }
    const eligibility = _microsoftPairability(d);
    if (!d.installed) {
      return mrec(tunnelBlock, { state: 'not_configured', detail: 'devtunnel CLI is not installed.',
        action: { kind: 'install', endpoint: '/api/setup/network/microsoft-dev-tunnel/install', method: 'POST' } });
    }
    if (edgeBlock) {
      return mrec(tunnelBlock, {
        state: 'blocked',
        detail: `Microsoft Dev Tunnels is refusing this tunnel until ${edgeBlock.blocked_until} (HTTP 429).`,
        origin: d.mobile_url,
        ...eligibility,
      });
    }
    if (accountExhausted) {
      return mrec(tunnelBlock, {
        state: 'blocked',
        detail: `Microsoft Dev Tunnels monthly bandwidth is spent until ${accountExhausted.resets_at}.`,
        origin: d.mobile_url,
        ...eligibility,
      });
    }
    if (!d.signed_in && !(configured && managed.running)) {
      // Signed out: if a tunnel was previously configured this is almost always an EXPIRED login.
      return mrec(tunnelBlock, configured
        ? { state: 'expired', detail: 'Microsoft sign-in expired — reconnect.',
            action: { kind: 'login', endpoint: '/api/setup/network/microsoft-dev-tunnel/login', method: 'POST' } }
        : { state: 'not_configured', detail: 'Not signed in.',
            action: { kind: 'login', endpoint: '/api/setup/network/microsoft-dev-tunnel/login', method: 'POST' } });
    }
    if (managed.desired_running && !managed.running) {
      return mrec(tunnelBlock, { state: 'offline', detail: 'Tunnel should be running but is not — reconnect.', origin: d.mobile_url,
        action: { kind: 'recover', endpoint: '/api/setup/network/microsoft-dev-tunnel/recover', method: 'POST' } });
    }
    if (!configured || !managed.running) {
      return mrec(tunnelBlock, { state: 'not_configured', detail: 'Tunnel not started yet.', origin: d.mobile_url,
        action: { kind: 'start', endpoint: '/api/setup/network/microsoft-dev-tunnel/start', method: 'POST' } });
    }
    if (managed.access && managed.access.status === 'error') {
      return mrec(tunnelBlock, { state: 'warning', detail: managed.access_error || 'Tunnel access needs attention.', origin: d.mobile_url,
        action: { kind: 'recover', endpoint: '/api/setup/network/microsoft-dev-tunnel/recover', method: 'POST' } });
    }
    // Renewal runs at day 25 of the 30-day Dev Tunnels expiration. If it is
    // overdue the tunnel is burning its ~5-day runway toward expiry — and an
    // expired tunnel gets RECREATED with a NEW URL, which invalidates every
    // paired phone (cookies + passkeys are hostname-bound). Escalate before that:
    // >24h overdue = warning, >3 days = broken (fires the action-required alert).
    const overdue = _renewalOverdueMs(managed);
    if (!d.signed_in && managed.running) {
      return mrec(tunnelBlock, {
        state: eligibility.pairable ? 'warning' : 'expired',
        detail: eligibility.pairable
          ? 'Phone access is working, but future repair needs the Mac to reconnect its Dev Tunnels account.'
          : 'Dev Tunnels sign-in is required before this phone origin can be renewed safely.',
        origin: d.mobile_url,
        ...eligibility,
        action: { kind: 'login', endpoint: '/api/setup/network/microsoft-dev-tunnel/login', method: 'POST' },
      });
    }
    if (overdue > 3 * 24 * 60 * 60 * 1000) {
      return mrec(tunnelBlock, { state: 'error', detail: 'Tunnel renewal has been failing for days — the URL will expire and rotate. Reconnect.', origin: d.mobile_url,
        action: { kind: 'recover', endpoint: '/api/setup/network/microsoft-dev-tunnel/recover', method: 'POST' } });
    }
    if (overdue > 24 * 60 * 60 * 1000) {
      return mrec(tunnelBlock, { state: 'warning', detail: 'Tunnel renewal is overdue — reconnect before the URL expires and rotates.', origin: d.mobile_url,
        action: { kind: 'recover', endpoint: '/api/setup/network/microsoft-dev-tunnel/recover', method: 'POST' } });
    }
    if (!eligibility.pairable) {
      return mrec(tunnelBlock, {
        state: 'error', detail: d.managed_tunnel.public_probe?.message || 'Phone access failed its tunnel check.',
        origin: d.mobile_url, ...eligibility,
        action: { kind: 'recover', endpoint: '/api/setup/network/microsoft-dev-tunnel/recover', method: 'POST' },
      });
    }
    return mrec(tunnelBlock, { state: 'ok', detail: 'Connected.', origin: d.mobile_url, ...eligibility });
  } catch (err) {
    // HANDLE: health is polled ~20 s; a detection failure must degrade to an error record, never
    // reject — the caller renders whatever it gets. No probe ran, so there is no block to report.
    return _microsoftRec(undefined, { state: 'error', detail: String(err?.message || err).slice(0, 200) });
  }
}


// Returns { expired, soon, notAfter } or null if cert can't be read/parsed.
function _certStatus(certPath) {
  try {
    if (!certPath || !fs.existsSync(certPath)) return null;
    const x = new X509Certificate(fs.readFileSync(certPath));
    const notAfter = new Date(x.validTo).getTime();
    if (!Number.isFinite(notAfter)) return null;
    const now = Date.now();
    return { expired: now > notAfter, soon: notAfter - now < CERT_SOON_MS, notAfter };
  } catch {
    return null;
  }
}

function activeTlsCertificateStatus(tlsConfig, dnsName) {
  if (!tlsConfig || tlsConfig.enabled !== true) return null;
  try {
    const certificate = new X509Certificate(tlsConfig.options?.cert);
    if (!dnsName || !certificate.checkHost(dnsName)) return { state: 'invalid' };
    return tailscaleCertificates.evaluateCertificateLifecycle({
      valid_from: certificate.validFrom,
      valid_to: certificate.validTo,
    });
  } catch {
    // HANDLE: malformed active TLS material is a broken phone path, not absent setup.
    return { state: 'invalid' };
  }
}

async function probeTailscaleHealth(opts) {
  try {
    const t = await tailscale.detectTailscaleSetup(opts);
    // On a shared/organization tailnet the phone can't join, so the MagicDNS URL is a dead
    // end for the phone even when the node is healthy. Carry that fact on every record
    // (mk) so _pickRecommended never hands out a tailnet-only URL as the phone URL.
    const sharedTailnet = !!t.shared_tailnet;
    const mk = (fields) => {
      const r = _rec('tailscale', fields);
      r.tailnet_shared = sharedTailnet;
      return r;
    };
    const tailscaleAuto = { kind: 'recover', endpoint: '/api/setup/network/tailscale-certificate/recover', method: 'POST' };
    if (!t.installed) return mk({ state: 'not_configured', detail: 'Tailscale is not installed.' });
    // Inspect the certificate loaded by the HTTPS listener first. Its path may
    // predate a data-directory migration and differ from setup's expected files.
    const activeCertificate = activeTlsCertificateStatus(opts.tlsConfig, t.dns_name);
    if (activeCertificate && ['expired', 'not_yet_valid', 'invalid'].includes(activeCertificate.state)) {
      return mk({
        state: 'expired', pairable: false,
        pairing_block_reason: `certificate_${activeCertificate.state}`,
        detail: `The active HTTPS certificate is ${activeCertificate.state.replaceAll('_', ' ')}. Set up Tailscale HTTPS again to repair it.`,
        origin: t.mobile_url,
        action: { kind: 'recover', endpoint: '/api/setup/network/tailscale-auto', method: 'POST' },
      });
    }

    // "Set up for CTM phone access" = an HTTPS cert was generated. Without it, Tailscale
    // may be installed/used for other things but isn't a CTM phone path — so a stopped/
    // logged-out node must NOT raise a false "offline — reconnect" alert.
    if (!t.cert_exists) {
      return mk({
        state: 'not_configured',
        detail: t.available ? 'Run auto setup to enable HTTPS for phones.' : 'Tailscale is not set up for phone access.',
        origin: t.mobile_url, action: tailscaleAuto,
      });
    }
    const certificate = await tailscaleCertificates.inspectTailscaleCertificate({ ...opts, setup: t });
    const recoveryState = await tailscaleCertificates.loadTailscaleCertificateState(opts);
    const certificateEligibility = _tailscalePairability(t, certificate, recoveryState);
    const eligibility = sharedTailnet
      ? { ...certificateEligibility, pairable: false, pairing_block_reason: 'shared_tailnet' }
      : certificateEligibility;
    if (certificate.state === 'expired' || certificate.state === 'not_yet_valid' || certificate.state === 'invalid') {
      return mk({ state: 'expired', detail: 'HTTPS certificate is not valid — automatic repair is required.', origin: t.mobile_url, ...eligibility, action: tailscaleAuto });
    }
    const backend = String(t.backend_state || '');
    if (backend === 'NeedsLogin') {
      return mk({ state: 'expired', detail: 'Tailscale needs sign-in — run “tailscale up”.', origin: t.mobile_url, action: tailscaleAuto });
    }
    if (!t.available || (backend && backend !== 'Running')) {
      const detail = backend === 'Stopped' ? 'Tailscale is stopped — run “tailscale up”.'
        : backend === 'Starting' ? 'Tailscale is starting…'
        : 'Tailscale is not connected — run “tailscale up”.';
      return mk({ state: backend === 'Starting' ? 'warning' : 'offline', detail, origin: t.mobile_url, action: tailscaleAuto });
    }
    if (!eligibility.pairable) {
      const detail = sharedTailnet
        ? 'Reachable on your tailnet, but this is a shared/organization tailnet your phone can’t join — use the Microsoft tunnel for phone access.'
        : 'The phone HTTPS path has not passed its strict certificate check yet.';
      return mk({ state: 'warning', detail, origin: t.mobile_url, ...eligibility, action: tailscaleAuto });
    }
    if (certificate.renewal_due) {
      return mk({ state: 'warning', detail: 'Reachable on your tailnet; certificate renewal is scheduled.', origin: t.mobile_url, ...eligibility, action: tailscaleAuto });
    }
    return mk({ state: 'ok', detail: 'Reachable on your tailnet with a verified HTTPS certificate.', origin: t.mobile_url, ...eligibility });
  } catch (err) {
    return _rec('tailscale', { state: 'error', detail: String(err?.message || err).slice(0, 200) });
  }
}

// Update each record's `since`/`checked_at` from the CONSUMER's cache and return broken-edge
// transitions. `consumer` names the reader: each name owns its own map, so two different
// readers each see every edge once, and a caller that passes nothing behaves exactly as before.
function _applyTransitions(records, nowIso, consumer = DEFAULT_TRANSITION_CONSUMER) {
  const cache = _transitionCacheFor(consumer);
  const transitions = [];
  for (const r of records) {
    const prev = cache.get(r.method);
    if (!prev || prev.state !== r.state) {
      r.since = nowIso;
      if (prev && !BROKEN.has(prev.state) && BROKEN.has(r.state)) {
        transitions.push({ method: r.method, from: prev.state, to: r.state });
      }
      cache.set(r.method, { state: r.state, since: nowIso });
    } else {
      r.since = prev.since;
    }
    r.checked_at = nowIso;
  }
  return transitions;
}

const _ORDER = { microsoft: 0, memda: 1, tailscale: 2 };
function _rank(method) {
  return Object.prototype.hasOwnProperty.call(_ORDER, method) ? _ORDER[method] : 99;
}

// A phone URL is only useful if the PHONE can reach it. A public tunnel
// (Microsoft Dev Tunnel / Cloudflare) exposes a public HTTPS origin we can
// actually GET from here — so `origin_reachable === true` proves it serves the
// phone. A Tailscale MagicDNS URL (`*.ts.net`) is reachable only from inside the
// tailnet; on a shared/corp tailnet the user's phone isn't a member, so its
// off-tailnet reachability is UNVERIFIABLE (`origin_reachable === null`) and it
// must never be handed out as the recommended phone URL ahead of a tunnel we
// verified. See _probeOriginReachable / getConnectionHealth.
const _reachCache = new Map(); // origin -> { at, reachable }
// CTM probing its own tunnel is
// itself tunnel egress. The probe used to fetch the ORIGIN ROOT (the 28 KB /m/ shell) every 60 s
// while the Access page polled — ≈1.7 MB/h of the 5 GB quota spent on CTM watching itself. It now
// fetches the ~1 KB /m/manifest.json and re-checks at most every 5 min (env override kept).
const _REACH_TTL_MS = Number(process.env.CTM_PHONE_REACH_TTL_MS) || 5 * 60 * 1000;

function _originIsUnverifiable(origin) {
  let host;
  try { host = new URL(origin).hostname; } catch { return true; }
  if (/\.ts\.net$/i.test(host)) return true;                 // Tailscale MagicDNS: tailnet-only
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  return false;
}

// Cached, bounded public-reachability check. Returns a TRISTATE — and the
// negative is deliberately narrow so a merely-slow tunnel is never called dead:
//   true  — 2xx/3xx: a live public tunnel actually serving CTM (→ prefer it)
//   false — a clean 404/410 from the tunnel relay: no host connected, i.e. the
//           tunnel rotated/disconnected and the URL is dead (→ never recommend)
//   null  — unverifiable or inconclusive: tailnet MagicDNS / loopback / no origin,
//           or a timeout / network error / 5xx (transient — let coarse state decide)
async function _probeOriginReachable(origin, opts = {}) {
  const url = String(origin || '').trim();
  if (!url || _originIsUnverifiable(url)) return null;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const cached = _reachCache.get(url);
  if (cached && (now - cached.at) < _REACH_TTL_MS) return cached.reachable;
  if (!opts.fetch && !hostIdentityAccessAllowed({ configDir: opts.configDir })) return null;
  const fetchImpl = opts.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  let reachable = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 2500);
  // Probe the 1 KB manifest, not the 28 KB /m/ shell, and mark the request
  // `X-CTM-Self-Probe: 1` so the egress ledger files it under the `self-probe` class.
  // (_originIsUnverifiable already rejected anything `new URL` cannot parse.)
  const probeUrl = new URL('/m/manifest.json', url).toString();
  try {
    const res = await fetchImpl(probeUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'X-CTM-Self-Probe': '1' },
    });
    if (res.status >= 200 && res.status < 400) reachable = true;
    else if (res.status === 404 || res.status === 410) reachable = false;
    else reachable = null; // 401/403/5xx etc — inconclusive, don't exclude
  } catch {
    reachable = null; // timeout / network error — inconclusive, never "dead"
  } finally {
    clearTimeout(timer);
  }
  _reachCache.set(url, { at: now, reachable });
  return reachable;
}

async function _annotateReachability(records, opts = {}) {
  await Promise.all(records.map(async (r) => {
    // A record carrying a live edge block MUST NOT be fetched — its origin-root GET
    // hits the same blocked Dev Tunnels edge and burns the exhausted quota. The origin is
    // unreachable by definition until the block expires.
    if (r.tunnel_block) {
      r.origin_reachable = false;
      return;
    }
    try { r.origin_reachable = await _probeOriginReachable(r.origin, opts); }
    catch { r.origin_reachable = null; }
  }));
  return records;
}

function _pickRecommended(records) {
  // 1) A public tunnel we actually reached wins outright — it's proven to serve
  //    the phone, unlike a tailnet-only MagicDNS URL we can't verify off-tailnet.
  const candidates = records.filter((r) => r.pairable === true
    && r.origin
    && r.origin_reachable !== false
    && r.tailnet_shared !== true);
  const reachable = candidates.filter((r) => r.origin_reachable === true);
  if (reachable.length >= 1) {
    return reachable.sort((a, b) => _rank(a.method) - _rank(b.method))[0].method;
  }
  // 2) Otherwise fall back to any server-proven pairable candidate, but never an origin we PROVED dead
  //    (reachable === false, e.g. a rotated tunnel whose relay now 404s) even if
  //    its coarse state still says 'ok'; and never a Tailscale URL on a SHARED /
  //    organization tailnet (tailnet_shared) — the phone can't join that tailnet,
  //    so its MagicDNS URL is a dead end even though the node reports 'ok'. (Personal
  //    tailnets keep working: tailnet_shared is false when the phone can be a peer.)
  //    _ORDER ranks the public tunnel above tailscale, so a healthy tunnel still wins;
  //    tailscale is recommended only when it is the sole surviving reachable 'ok' path.
  if (candidates.length >= 1) {
    return candidates.sort((a, b) => _rank(a.method) - _rank(b.method))[0].method;
  }
  return null;
}

// A registered plugin's health probe is DATA core merges into the same record
// union as the built-in probes; core still makes every decision (ordering, recommendation,
// pairability). `run` is called with `{ dataDir, now, deps }`. A probe that throws or returns a
// non-object degrades to an error record — it must never reject the allSettled slot. A result
// that already carries its own string `method` (the relay plugin's `memda`) is used as the record as is;
// any other object is named after the probe id with `_rec(p.id, result)`.
async function runRegisteredProbe(p, deps) {
  let result;
  try {
    result = await p.run({ dataDir: deps.configDir, now: deps.now, deps });
  } catch (error) {
    return _rec(p.id, { state: 'error', detail: String((error && error.message) || error).slice(0, 200) });
  }
  if (result && typeof result === 'object') {
    return typeof result.method === 'string' ? result : _rec(p.id, result);
  }
  return _rec(p.id, { state: 'error', detail: String(result).slice(0, 200) });
}

// Zero-config phone access: does any registered plugin probe (the relay, when installed) offer a
// pairable origin right now? Core names no probe: it runs every registered one through the same
// runner getConnectionHealth uses and reads only the record's `pairable`.
async function registeredProbePairable(deps = {}) {
  const probes = require('@memda/shared/plugin-host').listHealthProbes();
  const records = await Promise.all(probes.map((p) => runRegisteredProbe(p, deps)));
  return records.some((record) => record && record.pairable === true);
}

// The
// connection watcher asks for health every 60 s (server/init/05.js:249) and the Access page polls
// the same payload on top of it, so before this both native detections ran several times a minute
// — `devtunnel --version` / `devtunnel user show` / `ps` / `pgrep` and `tailscale status --json`,
// each of which forks the whole 3-4 GB CTM process on the calling thread. Both built-in probe
// RESULTS are now memoized for 60 s. ONLY the probe is cached: getConnectionHealth still builds a
// fresh payload per call, so `transitions` stays once-only (server/init/05.js:246-249 forbids
// replaying them) and a rejected probe is never cached. Concurrent callers share one in-flight
// promise. The 30 s go-live watchdog keeps calling detect directly — it is the freshness source.
//
// The memo is keyed by the DETECTOR FUNCTION that produced the record rather than by method name:
// a record is reused only while the same detector implementation is still installed, so a
// replaced/reloaded detector can never read another implementation's result (every case in
// tests/connection-health.*.test.js stubs `detectMicrosoftDevTunnelSetup` / `detectTailscaleSetup`
// per case).
const PROBE_TTL_MS = 60_000;
const _probeMemo = new WeakMap(); // detector fn -> { at, promise }

function memoProbe(detector, ttlMs, run, now = Date.now()) {
  const hit = _probeMemo.get(detector);
  if (hit && (now - hit.at) < ttlMs) return hit.promise;
  // Cache the PROMISE, not the value: a tick racing a page poll runs the probe once.
  const promise = Promise.resolve().then(run);
  _probeMemo.set(detector, { at: now, promise });
  // HANDLE: evict a rejected probe so the next caller retries instead of caching the failure for
  // the whole TTL (the caller still sees the rejection — this chain only observes it).
  promise.then(undefined, () => {
    if (_probeMemo.get(detector)?.promise === promise) _probeMemo.delete(detector);
  });
  return promise;
}

// `deps.consumer` names the reader, so each reader owns its own transition cache and
// sees every broken edge exactly once. Omitted/empty is the `default` consumer — the payload the
// Access page and `/api/setup/connection-health` have always read.
async function getConnectionHealth(deps = {}) {
  const opts = { configDir: deps.configDir, port: deps.port, tlsConfig: deps.tlsConfig };
  // `deps.now` is the file's existing clock seam (`_probeOriginReachable`/probeMicrosoftHealth
  // already read `opts.now`); it makes the probe TTL deterministic for tests and callers.
  const nowMs = Number.isFinite(deps.now) ? deps.now : Date.now();
  if (Number.isFinite(deps.now)) opts.now = deps.now;
  const nowIso = new Date().toISOString();
  // `order` names each settled slot (the fallback label when a probe rejects); the registered
  // probes sit between the two built-ins, exactly where the hard-wired relay probe used to be.
  const probes = require('@memda/shared/plugin-host').listHealthProbes();
  const order = ['microsoft', ...probes.map((p) => p.id), 'tailscale'];
  const settled = await Promise.allSettled([
    memoProbe(microsoft.detectMicrosoftDevTunnelSetup, PROBE_TTL_MS, () => probeMicrosoftHealth(opts), nowMs),
    ...probes.map((p) => runRegisteredProbe(p, deps)),
    memoProbe(tailscale.detectTailscaleSetup, PROBE_TTL_MS, () => probeTailscaleHealth(opts), nowMs),
  ]);
  const records = settled.map((s, i) => {
    if (s.status !== 'fulfilled') {
      return _rec(order[i], { state: 'error', detail: String(s.reason && s.reason.message || s.reason).slice(0, 200) });
    }
    // A memoized record is shared between calls: hand every caller its own top-level copy so the
    // per-call `since` / `checked_at` / `origin_reachable` writes below never accumulate in the memo.
    return s.value && typeof s.value === 'object' ? { ...s.value } : s.value;
  });
  // Verify which candidate phone URLs a phone can actually reach (public tunnels
  // only; tailnet MagicDNS stays null = unverifiable) before recommending one.
  await _annotateReachability(records);
  // Origins a test harness declared through the test-diagnostics guard (server.js). Declared
  // records join the same union below, so a hermetic server (no tunnel probes) can still pair.
  for (const declared of (deps.declaredPairableOrigins || [])) {
    let parsed;
    try { parsed = new URL(String(declared)); } catch { continue; }
    if (parsed.protocol !== 'https:') continue;
    records.push(_rec('declared', {
      state: 'ok',
      detail: 'Declared by the test harness.',
      origin: parsed.origin,
      pairable: true,
      pairing_block_reason: '',
      origin_reachable: null,
    }));
  }
  const transitions = _applyTransitions(records, nowIso, deps.consumer);
  const recommended = _pickRecommended(records);
  const recommendedRecord = records.find((record) => record.method === recommended) || null;
  // A record's OWN origin and
  // the other names it holds (`alias_origins`, e.g. the relay's coordinator alias) serve the phone
  // over the same client and the same tunnel, so an eligible record contributes both. One record
  // per probe is unchanged: the aliases ride the record, core never invents a second one.
  const pairableOrigins = [...new Set(records
    .filter((record) => record.pairable === true
      && record.origin
      && record.origin_reachable !== false
      && record.tailnet_shared !== true)
    .flatMap((record) => [record.origin, ...(Array.isArray(record.alias_origins) ? record.alias_origins : [])]))];
  const eligibilityRevision = createHash('sha256').update(JSON.stringify(records.map((record) => ({
    method: record.method,
    state: record.state,
    origin: record.origin,
    pairable: record.pairable === true,
    reason: record.pairing_block_reason || '',
    // The alias list is part of what a phone can reach, so a change in it is a new revision.
    aliases: Array.isArray(record.alias_origins) ? record.alias_origins : [],
  })))).digest('hex').slice(0, 16);
  // Surface the Dev Tunnels edge block at the top level too (null when not blocked) so
  // /api/setup/connection-health and /api/phone/health can show one quota truth without
  // digging through methods[].
  const microsoftRecord = records.find((record) => record.method === 'microsoft') || null;
  // A probe over its data quota shares the same account-quota card
  // (limiter `x-ctm-relay`), unless the Dev Tunnels edge block already owns it. Which probe that
  // is comes from the records themselves — the first registered-probe slot (in `probes` order)
  // that carries a `tunnel_block` — never from a method name core would have to know.
  const registeredWithBlock = records
    .slice(1, 1 + probes.length)
    .find((record) => record.tunnel_block) || null;
  return {
    ok: true,
    checked_at: nowIso,
    recommended,
    recommended_origin: recommendedRecord ? recommendedRecord.origin : '',
    pairable_origins: pairableOrigins,
    eligibility_revision: eligibilityRevision,
    tunnel_block: (microsoftRecord && microsoftRecord.tunnel_block)
      || (registeredWithBlock && registeredWithBlock.tunnel_block)
      || null,
    // Microsoft's own account bandwidth meter, surfaced beside the block so the phone
    // footer and the desktop line render the SAME numbers (null when never read).
    tunnel_account_usage: microsoftRecord ? (microsoftRecord.tunnel_account_usage || null) : null,
    // The per-tunnel vendor byte meter (null until the watchdog's first successful
    // `devtunnel show -j`). server.js pairs it with the ledger to reconcile the two meters.
    tunnel_vendor_meter: microsoftRecord ? (microsoftRecord.tunnel_vendor_meter || null) : null,
    // True when the managed devtunnel host runs with --host-header unchanged (passthrough).
    tunnel_header_passthrough: !!(microsoftRecord && microsoftRecord.tunnel_header_passthrough),
    // The sharp-rise and pre-cap pace alerts over the peer-traffic ledger, each
    // null or the verdict record with `dismissed` resolved against the server-side dismissal store.
    // Read from the runner's LAST tick (never recomputed on the request path), so a page poll cannot
    // re-run the median walk; a dismissal made since the tick is reflected at once.
    relay_traffic: relayTrafficAlert.getRelayTrafficSection(),
    methods: records,
    transitions,
  };
}

module.exports = {
  getConnectionHealth,
  probeMicrosoftHealth,
  probeTailscaleHealth,
  registeredProbePairable,
  // The vendor-reconciliation section, the pace projection, and the ONE composer
  // server.js calls to put both onto the health payload.
  tunnelEgressUnaccounted,
  tunnelEgressPace,
  attachTunnelEgressTruth,
  BROKEN,
  // The `default` consumer's transition cache — the module-level map this file has always
  // exported. `_transitionCacheFor(name)` is how a test reaches a NAMED consumer's map (the registry
  // itself stays private, so clearing it can never orphan the `_stateCache` reference above).
  _stateCache,
  _transitionCacheFor,
  DEFAULT_TRANSITION_CONSUMER,
  // The probe TTL, exported so tests/connection-health-probe-ttl.test.js can prove the
  // rejected-probe eviction (both built-in probes swallow their own errors, so the policy is a
  // property of the memo, not of a probe).
  PROBE_TTL_MS,
  memoProbe,
  _internal: {
    _certStatus, _applyTransitions, _pickRecommended, _renewalOverdueMs,
    _probeOriginReachable, _originIsUnverifiable, _annotateReachability, _reachCache,
    _microsoftPairability, _tailscalePairability, _tunnelEdgeBlockActive,
    _managedVendorMeter,
  },
};

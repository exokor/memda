'use strict';

const { isMicrosoftDevTunnelOrigin, isStableRemoteOrigin, normalizeOrigin } = require('./canonical-origin');
const { isVerifiedOwner } = require('./owner-policy');
const { formatTunnelBytes, TUNNEL_BANDWIDTH_QUOTA_BYTES } = require('./tunnel-egress-ledger');

function statusWeight(level) {
  if (level === 'error') return 3;
  if (level === 'warning') return 2;
  return 1;
}

function maxLevel(levels) {
  return levels.reduce((best, level) => statusWeight(level) > statusWeight(best) ? level : best, 'ok');
}

// The phone's status strip is ONE 44 px line with
// `white-space:nowrap; overflow:hidden; text-overflow:ellipsis` (public/m/app.css, `.home-access-text`),
// so a title longer than ~32 characters is cut off mid-sentence on a 390 px phone. The strip renders
// ONLY `health.title` (`renderHomeAccessStrip` -> `phoneHealthTitle`, public/m/app.js:3380); the
// longer "what to do" text belongs on the section `message`, which the details card the strip opens
// (`data-phone-health-action="open-more"`) renders in full. So an error-level blocker names itself in
// a SHORT label here, never "Phone access blocked: <whole message>".
const BLOCK_STRIP_TITLES = {
  auth: 'Phone not paired',
  direct_browser: 'Phone URL not verified',
  tunnel_quota: 'Tunnel data blocked',
};
const MAX_STRIP_TITLE = 32;

function accessReadyTitle(blockingSections) {
  const blockers = Array.isArray(blockingSections) ? blockingSections : [];
  const error = blockers.find((section) => section && section.level === 'error');
  if (error) {
    const mapped = BLOCK_STRIP_TITLES[error.id];
    if (mapped) return mapped;
    // An unmapped blocker still has to fit the line: use its own title only while it stays short.
    const own = String(error.title || '').trim();
    return (own && own.length <= MAX_STRIP_TITLE) ? own : 'Phone access blocked';
  }
  if (blockers.length) return 'Phone access needs attention';
  return 'Phone ready';
}

function accessReadyMessage(blockingSections, enhancementSections) {
  if (blockingSections.length) return blockingSections[0].message;
  const degraded = enhancementSections.filter((section) => section.level === 'warning' || section.level === 'error');
  if (degraded.length) {
    return 'This phone can use direct browser access. Optional relay or notification setup can be finished later.';
  }
  return 'This phone can open CTM, verify identity, and receive attention alerts.';
}

function taskProfiles(scopes = []) {
  const set = new Set(Array.isArray(scopes) ? scopes : []);
  const out = [];
  if (set.has('read') || set.has('admin')) out.push('Monitor');
  if (set.has('respond') || set.has('admin')) out.push('Reply');
  if (set.has('create') || set.has('admin')) out.push('Resume sessions');
  if (set.has('respond') || set.has('admin')) out.push('Approve prompts');
  if (set.has('admin')) out.push('Admin');
  return out;
}

function authSection(auth = {}) {
  const scopes = Array.isArray(auth.scopes) ? auth.scopes : [];
  if (!auth.authenticated) {
    return {
      id: 'auth',
      level: 'error',
      status: 'missing',
      title: 'Phone token missing',
      message: 'Pair this origin from the Mac before controlling CTM.',
      action: { label: 'Pair phone', href: '/m/claim' },
      meta: { source: auth.source || 'missing-token', scopes, task_profiles: [] },
    };
  }
  if (auth.isLoopback) {
    return {
      id: 'auth',
      level: 'ok',
      status: 'loopback',
      title: 'Local browser verified',
      message: 'Local access is trusted. Pair a phone token for remote identity and push.',
      meta: { source: auth.source || 'loopback', scopes, task_profiles: taskProfiles(scopes) },
    };
  }
  if (isVerifiedOwner(auth)) {
    return {
      id: 'auth',
      level: 'ok',
      status: 'owner_verified',
      title: 'Microsoft owner verified',
      message: 'Microsoft owner access is verified for this session.',
      meta: {
        source: auth.source,
        scopes,
        task_profiles: taskProfiles(scopes),
        principal: { kind: 'owner' },
        owner_generation: auth.ownerGeneration,
      },
    };
  }
  if (auth.repairSoon) {
    return {
      id: 'auth',
      level: 'warning',
      status: 'repair_soon',
      title: 'Pairing expires soon',
      message: 'This phone still works, but should be re-paired before the absolute token deadline.',
      action: { label: 'Repair pairing', href: '/m/claim' },
      meta: {
        source: auth.source || 'device-token',
        hard_expires_at: auth.hardExpiresAt || auth.hard_expires_at || null,
        scopes,
        task_profiles: taskProfiles(scopes),
      },
    };
  }
  return {
    id: 'auth',
    level: 'ok',
    status: 'paired',
    title: 'Phone paired',
    // Step-up removed by design decision: there is no passkey-freshness state to report — a
    // paired device token is the whole story.
    message: 'Read and reply access is ready.',
    meta: { source: auth.source || 'device-token', scopes, task_profiles: taskProfiles(scopes) },
  };
}

function canonicalOriginInfo(remote = {}, fallbackOrigin = '') {
  const raw = remote.canonicalOrigin || remote.canonical_origin || null;
  const rawObject = raw && typeof raw === 'object' ? raw : null;
  const originStability = remote.origin_stability || remote.originStability || {};
  const origin = String(
    rawObject?.origin
      || (typeof raw === 'string' ? raw : '')
      || (typeof remote.canonical_origin === 'string' ? remote.canonical_origin : '')
      || (typeof originStability.canonical === 'string' ? originStability.canonical : '')
      || ''
  ).trim();
  const stable = rawObject && rawObject.origin
    ? !!rawObject.stable
    : typeof originStability.stable === 'boolean'
      ? originStability.stable
      : isStableRemoteOrigin(origin || fallbackOrigin);
  return {
    origin,
    stable,
    source: rawObject?.source || originStability.source || '',
    warnings: Array.isArray(rawObject?.warnings)
      ? rawObject.warnings
      : Array.isArray(originStability.warnings)
        ? originStability.warnings
        : [],
  };
}

function directSection(origin = '', remote = {}) {
  const canonical = canonicalOriginInfo(remote, origin);
  const canonicalOrigin = canonical.origin;
  const currentOrigin = String(origin || remote.current_origin || '').trim();
  const stable = canonicalOrigin ? canonical.stable : isStableRemoteOrigin(currentOrigin);
  const displayOrigin = canonicalOrigin || currentOrigin;
  const differs = !!(canonicalOrigin && currentOrigin && canonicalOrigin !== currentOrigin);
  const connection = remote.connection_health;
  if (connection) {
    const methods = Array.isArray(connection.methods) ? connection.methods : [];
    const findOrigin = (value) => methods.find((record) => normalizeOrigin(record.origin) === normalizeOrigin(value) && normalizeOrigin(value));
    const selected = findOrigin(currentOrigin)
      || findOrigin(connection.recommended_origin)
      || findOrigin(canonicalOrigin);
    const verified = selected?.pairable === true && selected.origin_reachable !== false;
    const selectedOrigin = normalizeOrigin(selected?.origin) || displayOrigin;
    // Unverified is not the same as unavailable: no connection method for THIS origin passed the
    // (Mac-side) reachability + certificate checks. The strip shows the short label
    // (`BLOCK_STRIP_TITLES.direct_browser`); this message is what the details card spells out, so it
    // names the ONE real control that runs the check — Setup -> Access -> "Phone URL check"
    // (public/index.html:1164-1167, button `setup-ms-probe` -> SETUP.probeMicrosoftTunnel,
    // public/js/setup.js:4509). No phone-side action fits (the fix is on the computer), so this
    // section defines none; the details card is reached from the strip itself.
    const nextStep = 'Open Setup → Access on your computer and run the Phone URL check.';
    const unverifiedDetail = String(selected?.detail || '').trim();
    return {
      id: 'direct_browser',
      level: verified ? 'ok' : 'error',
      status: verified ? 'available' : 'unavailable',
      title: verified ? 'Direct browser access ready' : 'Phone URL not verified',
      message: verified
        ? 'This CTM phone URL has passed its connection checks.'
        : `${nextStep} ${unverifiedDetail || 'No phone URL has passed its connection and certificate checks yet.'}`,
      meta: {
        origin: selectedOrigin, current_origin: currentOrigin, canonical_origin: canonicalOrigin,
        origin_source: selected?.method || canonical.source,
        origin_stable: isStableRemoteOrigin(selectedOrigin), origin_warnings: canonical.warnings,
        pairing_block_reason: selected?.pairing_block_reason || (verified ? '' : 'origin_unverified'),
      },
    };
  }

  return {
    id: 'direct_browser',
    level: displayOrigin ? 'ok' : 'warning',
    status: displayOrigin ? 'available' : 'unknown',
    title: displayOrigin ? 'Direct browser access ready' : 'Direct browser origin unknown',
    message: displayOrigin
      ? differs
        ? 'A stable CTM phone URL is available. The current browser URL is different and may require a separate passkey.'
        : stable
          ? 'This stable CTM URL can load the mobile browser app directly.'
          : 'This CTM URL can load the mobile browser app directly.'
      : 'CTM could not resolve the current browser origin.',
    meta: {
      origin: displayOrigin,
      current_origin: currentOrigin,
      canonical_origin: canonicalOrigin,
      origin_source: canonical.source,
      origin_stable: stable,
      origin_warnings: canonical.warnings,
    },
  };
}

function originSection(auth = {}, origin = '') {
  if (isVerifiedOwner(auth)) return null;
  if (!auth.authenticated || auth.isLoopback || !auth.deviceId) return null;
  const origins = Array.from(new Set((Array.isArray(auth.credentialOrigins) ? auth.credentialOrigins : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean)));
  if (!origins.length) {
    return {
      id: 'passkey_origin',
      level: 'warning',
      status: 'unknown',
      title: 'Passkey origin not recorded',
      message: 'Pair this phone again if passkey prompts fail on this URL.',
      action: { label: 'Add passkey', id: 'register-passkey' },
      meta: { origin, credential_origins: [] },
    };
  }
  const registered = !!origin && origins.includes(origin);
  if (!registered) {
    return {
      id: 'passkey_origin',
      level: 'warning',
      status: 'origin_mismatch',
      title: 'Passkey missing for this URL',
      message: 'This phone is paired, but its passkey is registered to a different CTM URL.',
      action: { label: 'Add passkey', id: 'register-passkey' },
      meta: { origin, credential_origins: origins },
    };
  }
  return {
    id: 'passkey_origin',
    level: 'ok',
    status: 'registered',
    title: 'Passkey registered for this URL',
    message: 'Passkey sign-in can run from this CTM URL.',
    meta: { origin, credential_origins: origins },
  };
}

// The ONE wording for the Host-mode advisory
// ("Dev Tunnels is rewriting Host to localhost, CTM trusts the forwarded headers"). server.js
// re-exports it into the connection-health payload so public/js/setup.js renders this exact
// string verbatim — no client-side copy to drift (parity test: tests/phone-access-health.test.js).
const TUNNEL_HOST_HEADER_NOTE = 'Dev Tunnels delivers Host as localhost; CTM trusts the forwarded headers';

// The server-built pace line, rendered
// verbatim so the desktop card (public/js/setup.js `_renderTunnelPaceLine`) and this section are
// byte-identical. Server-built because the projection needs the account meter + the ledger window,
// neither of which the browser has.
function tunnelPaceNote(pace) {
  if (!pace || !Number.isFinite(pace.exhaust_at_ms)) return '';
  const day = new Date(pace.exhaust_at_ms).toISOString().slice(0, 10);
  return `On pace to exhaust on ${day}; budget ${formatTunnelBytes(pace.budget_bytes_per_day)}/day, last 24 h ${formatTunnelBytes(pace.last24h_bytes)}.`;
}

// The reconciliation line — Microsoft's own meter moved more than CTM's ledger counted
// over the trailing window. Both numbers are named so a silent-zero ledger is impossible to miss.
function tunnelUnaccountedNote(unaccounted) {
  if (!unaccounted) return '';
  const vendor = formatTunnelBytes(unaccounted.vendor_delta_bytes);
  const ledger = formatTunnelBytes(unaccounted.ledger_bytes);
  return `Microsoft reports ${vendor} of tunnel data CTM's ledger did not count (${ledger} recorded).`;
}

// The reconciliation section itself — non-blocking (the tunnel still works; it is a
// truthfulness signal about CTM's own accounting).
function tunnelUnaccountedSection(remote = {}, origin = '') {
  const connection = remote.connection_health || {};
  const unaccounted = connection.tunnel_egress_unaccounted || null;
  if (!unaccounted) return null;
  const note = tunnelUnaccountedNote(unaccounted);
  return {
    id: 'tunnel_egress_unaccounted',
    level: 'warning',
    status: unaccounted.status || 'unaccounted',
    label: 'Tunnel accounting',
    title: 'Tunnel accounting',
    detail: note,
    message: note,
    meta: {
      vendor_delta_bytes: Number(unaccounted.vendor_delta_bytes) || 0,
      ledger_bytes: Number(unaccounted.ledger_bytes) || 0,
      unaccounted_bytes: Number(unaccounted.unaccounted_bytes) || 0,
      ratio: Number.isFinite(unaccounted.ratio) ? unaccounted.ratio : null,
      samples: Number(unaccounted.samples) || 0,
      span_ms: Number(unaccounted.span_ms) || 0,
      window_ms: Number(unaccounted.window_ms) || 0,
      origin,
    },
  };
}

// The Dev Tunnels bandwidth/429 truth, rendered
// with the SAME wording on the phone and the desktop Access card. Inputs come from the shared
// connection-health payload: `tunnel_block` (null when not blocked) and `tunnel_egress`
// (absent when the ledger has nothing for the period). A block only BLOCKS this phone
// when its origin is the Dev Tunnel; on any other transport (Tailscale, Memda relay, direct
// LAN origin) the same block is a non-blocking warning — this phone still works.
function tunnelSection(remote = {}, origin = '') {
  const connection = remote.connection_health || {};
  const block = connection.tunnel_block || null;
  const egress = connection.tunnel_egress || null;
  // Microsoft's own account bandwidth meter, surfaced by connection-health.
  const account = connection.tunnel_account_usage || null;
  const quotaBytes = Number(egress && egress.quota_bytes) || TUNNEL_BANDWIDTH_QUOTA_BYTES;
  const periodBytes = Number(egress && egress.period_bytes) || 0;
  // Wording is the fixed literal "…of 5 GB": the usage value is formatted,
  // the quota is the fixed "5 GB" — byte-identical on desktop and phone.
  const usageText = `Tunnel data this month: ${formatTunnelBytes(periodBytes)} of 5 GB.`;
  // Byte-identical to the line setup.js builds ("Microsoft account: <used> of <limit> used
  // (<n>%)."). Space-joined after the usage text so the generic phone renderer shows both.
  const accountText = account
    ? `Microsoft account: ${account.used_text} of ${account.limit_text} used (${account.percent}%).`
    : '';
  const joinDetail = (...parts) => parts.filter(Boolean).join(' ');
  // The two server-built truth lines, appended verbatim so public/js/setup.js
  // can render the SAME bytes (`tunnel_egress_pace_note` / `tunnel_egress_unaccounted_note`).
  const paceNote = connection.tunnel_egress_pace_note ? String(connection.tunnel_egress_pace_note) : '';
  const unaccountedNote = connection.tunnel_egress_unaccounted_note
    ? String(connection.tunnel_egress_unaccounted_note) : '';
  // The tunnel rewrites Host to localhost and
  // CTM trusts the forwarded headers instead. The line is ADVISORY (never blocks); setup.js
  // renders this exact string on the desktop card, so the wording lives here once.
  const hostHeaderMismatch = connection.tunnel_host_header_mismatch === true;
  const hostHeaderText = hostHeaderMismatch ? TUNNEL_HOST_HEADER_NOTE : '';
  const section = (level, status, detail) => {
    const fullDetail = joinDetail(detail, hostHeaderText);
    return {
      id: 'tunnel_quota',
      level,
      status,
      // `label`/`detail` are the brief's field names; `title`/`message` mirror the existing
      // section shape so the generic phone renderer (public/m/app.js) shows them unchanged.
      label: 'Tunnel data',
      title: 'Tunnel data',
      detail: fullDetail,
      message: fullDetail,
      meta: {
        period_start: egress && egress.period_start || '',
        period_bytes: periodBytes,
        period_requests: Number(egress && egress.period_requests) || 0,
        quota_bytes: quotaBytes,
        blocked_until: block && block.blocked_until || '',
        blocked_kind: block && block.kind || '',
        account_percent: account ? Number(account.percent) : null,
        account_resets_at: account ? String(account.resets_at || '') : '',
        account_checked_at: account ? String(account.checked_at || '') : '',
        account_warn: !!(account && account.warn),
        host_header_observed: egress && egress.host_header_observed || 'none',
        tunnel_host_header_mismatch: hostHeaderMismatch,
        origin,
      },
    };
  };
  if (block && block.blocked_until) {
    const detail = joinDetail(`Microsoft Dev Tunnels is refusing this tunnel until ${block.blocked_until} (HTTP 429).`, usageText, accountText, paceNote, unaccountedNote);
    // Only this phone's own transport matters: the block is Microsoft's tunnel, so a phone
    // arriving over the tunnel is cut off (error, blocking) while a phone on any other
    // origin still has service (warning, non-blocking).
    if (isMicrosoftDevTunnelOrigin(origin)) return section('error', 'blocked', detail);
    return section('warning', 'blocked_other_transport', detail);
  }
  // A ledger that reads zero while Microsoft's meter moves is itself a finding — the
  // section exists even when the local ledger has nothing for the period.
  if (!egress && !account && !paceNote && !unaccountedNote) return null; // nothing measured, not blocked
  // Show the local-ledger usage only when it was actually measured; the account line (Microsoft's
  // own meter) stands on its own when the ledger has nothing for the period.
  const detail = joinDetail(egress ? usageText : '', accountText, paceNote, unaccountedNote);
  // The pace projection past the quota is the more specific warning, so it owns the
  // status; the 80% warning is unchanged and still fires when the projection is on track.
  if (paceNote) return section('warning', 'over_pace', detail);
  // Microsoft's own meter crossing the 80% warn threshold is a non-blocking warning, next
  // to the existing local-ledger near-quota warning. It never blocks (the tunnel still works).
  if (periodBytes >= quotaBytes * 0.8 || (account && account.warn)) {
    return section('warning', 'near_quota', detail);
  }
  return section('ok', 'ok', detail);
}

function relaySection(remote = {}) {
  const relay = remote.relay || {};
  const caps = remote.capabilities || {};
  if (remote.connected || relay.connected) {
    return {
      id: 'memda_relay',
      level: 'ok',
      status: 'connected',
      title: 'Advanced relay connected',
      message: 'Typed relay messages can route through Memda Remote.',
      meta: { mobile_url: relay.mobile_url || remote.instance?.mobile_url || '', hosted_pairing: !!caps.hosted_pairing },
    };
  }
  if (remote.ok || remote.configured) {
    return {
      id: 'memda_relay',
      level: 'warning',
      status: 'local_ready',
      title: 'Direct browser access primary',
      message: 'Optional hosted relay pairing is deferred. This phone can use the direct CTM URL instead.',
      meta: { mobile_url: '', hosted_pairing: !!caps.hosted_pairing },
    };
  }
  return {
    id: 'memda_relay',
    level: 'warning',
    status: 'unavailable',
    title: 'Advanced relay unavailable',
    message: 'Direct browser access is separate and may still be ready.',
    meta: {},
  };
}

function pushSection(push = {}, auth = {}) {
  if (isVerifiedOwner(auth)) {
    return {
      id: 'push',
      level: 'ok',
      status: 'owner_unsupported',
      title: 'Push unsupported for owner sessions',
      message: 'Phone push is not supported for Microsoft owner access.',
      meta: {
        supported: false,
        reason: 'owner_push_unsupported',
        subscription_count: 0,
        active_subscription_count: 0,
      },
    };
  }
  if (!auth.authenticated || auth.isLoopback || !auth.deviceId) {
    return {
      id: 'push',
      level: 'warning',
      status: 'not_configured',
      title: 'Push not tied to a phone token',
      message: auth.authenticated && auth.isLoopback
        ? 'Push is only available after pairing a phone token.'
        : 'Pair this phone before enabling notifications.',
      meta: { subscription_count: 0, active_subscription_count: 0 },
    };
  }
  const settings = push.settings || {};
  const subscriptions = Array.isArray(push.subscriptions) ? push.subscriptions : [];
  const active = subscriptions.filter((sub) => !sub.disabled_at);
  const disabled = subscriptions.filter((sub) => sub.disabled_at);
  const failing = active.filter((sub) => Number(sub.failure_count || 0) > 0);
  const lastDelivery = active.reduce((max, sub) => Math.max(max, Number(sub.last_delivery || 0) || 0), 0) || null;
  const lastFailureSub = active
    .filter((sub) => Number(sub.last_failure || 0) > 0)
    .sort((a, b) => Number(b.last_failure || 0) - Number(a.last_failure || 0))[0] || null;
  const lastFailure = lastFailureSub ? Number(lastFailureSub.last_failure || 0) || null : null;
  const lastFailureReason = lastFailureSub ? String(lastFailureSub.last_failure_reason || '').slice(0, 180) : '';
  if (!settings.enabled) {
    return {
      id: 'push',
      level: 'warning',
      status: 'disabled',
      title: 'Notifications off',
      message: 'This phone is paired, but CTM push alerts are disabled.',
      action: { label: 'Enable', id: 'enable-push' },
      meta: {
        subscription_count: subscriptions.length,
        active_subscription_count: active.length,
        last_delivery: lastDelivery,
        last_failure: lastFailure,
        last_failure_reason: lastFailureReason,
      },
    };
  }
  if (!active.length) {
    return {
      id: 'push',
      level: 'warning',
      status: 'no_subscription',
      title: 'Notifications not enabled',
      message: 'Enable push alerts to be notified when agents need attention.',
      action: { label: 'Enable', id: 'enable-push' },
      meta: {
        subscription_count: subscriptions.length,
        active_subscription_count: 0,
        disabled_subscription_count: disabled.length,
        last_failure: lastFailure,
        last_failure_reason: lastFailureReason,
      },
    };
  }
  return {
    id: 'push',
    level: failing.length ? 'warning' : 'ok',
    status: failing.length ? 'failing' : 'enabled',
    title: failing.length ? 'Notifications need a test' : 'Notifications enabled',
    message: failing.length
      ? `${failing.length} push subscription${failing.length === 1 ? '' : 's'} recently failed.${lastFailureReason ? ` ${lastFailureReason}` : ''}`
      : 'This phone can receive CTM attention alerts.',
    action: { label: 'Test', id: 'test-push' },
    meta: {
      subscription_count: subscriptions.length,
      active_subscription_count: active.length,
      disabled_subscription_count: disabled.length,
      failing_subscription_count: failing.length,
      last_delivery: lastDelivery,
      last_failure: lastFailure,
      last_failure_reason: lastFailureReason,
      quiet_start: settings.quiet_start || '',
      quiet_end: settings.quiet_end || '',
    },
  };
}

function buildPhoneAccessHealth(input = {}) {
  const auth = input.auth || {};
  const remote = input.remote || {};
  const canonical = canonicalOriginInfo(remote, input.origin || remote.current_origin || '');
  const canonicalOrigin = canonical.origin;
  const origin = String(input.origin || remote.current_origin || canonicalOrigin || '').trim();
  const sections = [
    authSection(auth),
    directSection(origin, remote),
    originSection(auth, origin),
    tunnelSection(remote, origin),
    // The vendor-reconciliation finding (non-blocking) sits beside the tunnel section.
    tunnelUnaccountedSection(remote, origin),
    relaySection(remote),
    pushSection(input.push || {}, auth),
  ].filter(Boolean);
  const blockingSectionIds = new Set(['auth', 'direct_browser', 'passkey_origin', 'tunnel_quota']);
  const isBlockingSection = (section) => {
    if (!section || !blockingSectionIds.has(section.id)) return false;
    if (section.id === 'auth') return section.status === 'missing';
    if (section.id === 'direct_browser') return section.level !== 'ok';
    if (section.id === 'passkey_origin') return section.status === 'origin_mismatch';
    // A Microsoft-side 429 quota block makes the tunnel unusable for this phone — the
    // section is blocking. A near-quota warning is NOT blocking (the tunnel still works).
    if (section.id === 'tunnel_quota') return section.level === 'error';
    return section.level === 'error';
  };
  const blockingSections = sections.filter(isBlockingSection);
  const enhancementSections = sections.filter((section) => !isBlockingSection(section));
  const diagnosticLevel = maxLevel(sections.map((section) => section.level));
  const level = maxLevel(blockingSections.map((section) => section.level));
  const message = accessReadyMessage(blockingSections, enhancementSections);
  const degradedEnhancements = enhancementSections
    .filter((section) => section.level === 'warning' || section.level === 'error');
  const push = sections.find((section) => section.id === 'push') || null;
  const tunnel = sections.find((section) => section.id === 'tunnel_quota') || null;
  return {
    ok: true,
    // The advisory Host-mode flag, hoisted so a client can read it without walking sections.
    tunnel_host_header_mismatch: !!(tunnel && tunnel.meta && tunnel.meta.tunnel_host_header_mismatch),
    level,
    state: level === 'error' ? 'blocked' : level === 'warning' ? 'degraded' : 'ready',
    title: accessReadyTitle(blockingSections),
    message,
    diagnostic_level: diagnosticLevel,
    can_act_now: !blockingSections.length,
    canActNow: !blockingSections.length,
    blocking_sections: blockingSections,
    blockingReasons: blockingSections,
    degraded_enhancements: degradedEnhancements,
    degradedEnhancements,
    pushEligibility: push ? {
      state: push.status,
      level: push.level,
      title: push.title,
      message: push.message,
      action: push.action || null,
      meta: push.meta || {},
    } : null,
    current_origin: origin,
    canonical_origin: canonicalOrigin,
    origin_stability: {
      stable: !!canonical.stable,
      source: canonical.source,
      warnings: canonical.warnings,
    },
    updated_at: Number(input.nowMs || Date.now()),
    auth: {
      authenticated: !!auth.authenticated,
      is_loopback: !!auth.isLoopback,
      device_id: isVerifiedOwner(auth) ? null : auth.deviceId || null,
      token_label: auth.tokenLabel || null,
      source: auth.source || null,
      scopes: Array.isArray(auth.scopes) ? auth.scopes : [],
      task_profiles: taskProfiles(auth.scopes || []),
      step_up_fresh: !!auth.stepUpFresh,
      repair_soon: !!auth.repairSoon,
      hard_expires_at: auth.hardExpiresAt || auth.hard_expires_at || null,
      credential_origins: Array.isArray(auth.credentialOrigins) ? auth.credentialOrigins : [],
      origin_registered: !!auth.originRegistered,
      ...(isVerifiedOwner(auth) ? {
        principal: { kind: 'owner' },
        owner_generation: auth.ownerGeneration,
      } : {}),
    },
    direct_browser: sections.find((section) => section.id === 'direct_browser'),
    passkey_origin: sections.find((section) => section.id === 'passkey_origin') || null,
    relay: sections.find((section) => section.id === 'memda_relay'),
    push,
    sections,
    remote,
    actions: sections
      .filter((section) => section.action)
      .map((section) => ({ section: section.id, ...section.action })),
  };
}

module.exports = {
  buildPhoneAccessHealth,
  TUNNEL_HOST_HEADER_NOTE,
  // The server-built truth lines. setup.js renders the SAME bytes on the desktop
  // card, so the wording lives here once (parity: tests/phone-access-health.test.js).
  tunnelPaceNote,
  tunnelUnaccountedNote,
  taskProfiles,
};

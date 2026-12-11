'use strict';

(function attachMobilePrincipalUiPolicy(root, factory) {
  const policy = factory();
  if (typeof module === 'object' && module.exports) module.exports = policy;
  if (root) root.CTMMobilePrincipalUiPolicy = policy;
})(typeof window !== 'undefined' ? window : globalThis, function createMobilePrincipalUiPolicy() {
  // ONE table
  // and ONE predicate decide BOTH what the phone offers and what its click guard allows. The scope
  // each act really needs is read from the server rule it mirrors (lib/remote-relay-protocol.js): a
  // wake (activate) takes only the session id + carried text, so it is a reply-level act (respond);
  // resume and newSession hand the caller the launch parameters (cwd/title/prompt), so they stay
  // create; pin and restart CTM are owner-administration acts. admin always implies every scope.
  const PHONE_ACTION_SCOPE = Object.freeze({
    activate: 'respond',
    resume: 'create',
    newSession: 'create',
    pin: 'admin',
    restart: 'admin',
  });

  const SCOPE_LABELS = Object.freeze({ read: 'Read', respond: 'Respond', create: 'Create', admin: 'Admin' });

  // True when this token may perform `action`: no requirement, `admin`, or the exact scope needed.
  // The `admin` shorthand (GitHub's public PAT scope hierarchy: admin ⊇ create ⊇ respond) is preserved
  // exactly as the deleted `hasCreateScope` had it -- no other exception was ever applied.
  function phoneCan(auth, action) {
    const needed = PHONE_ACTION_SCOPE[action];
    if (!needed) return true;
    const scopes = Array.isArray(auth?.scopes) ? auth.scopes : [];
    return scopes.includes('admin') || scopes.includes(needed);
  }

  function scopeLabel(scope) {
    const key = String(scope ?? '').trim().toLowerCase();
    if (!key) return '';
    return SCOPE_LABELS[key] || `${key[0].toUpperCase()}${key.slice(1)}`;
  }

  // The one sentence a phone shows when it lacks a scope -- it names the access AND where the
  // owner grants it (Setup → Access on the Mac), so a refusal is never a dead end.
  function phoneScopeHint(scope, phoneLabel) {
    const label = scopeLabel(scope);
    const who = typeof phoneLabel === 'string' && phoneLabel.trim() ? phoneLabel.trim() : 'this phone';
    return `This phone needs ${label} access. On your computer: Setup → Access → ${who} → tick ${label}.`;
  }

  function isOwnerPresentation(auth, ownerActive) {
    const sessionId = typeof auth?.ownerSessionId === 'string' ? auth.ownerSessionId.trim() : '';
    return auth?.authenticated === true
      && auth.source === 'microsoft-owner-session'
      && auth.principal?.kind === 'owner'
      && sessionId.length > 0 && sessionId.length <= 128 && auth.ownerSessionId === sessionId
      && Number.isSafeInteger(auth.ownerGeneration) && auth.ownerGeneration >= 0
      && auth.isLoopback === false
      && ownerActive === true;
  }

  function isOwnerIntent(auth, shimOwnerActive, sharedOwnerActive) {
    return auth?.source === 'microsoft-owner-session'
      || auth?.principal?.kind === 'owner'
      || shimOwnerActive === true
      || sharedOwnerActive === true;
  }

  function capturePrincipalIdentity(auth) {
    return {
      source: auth?.source ?? null,
      ownerSessionId: auth?.ownerSessionId ?? null,
      ownerGeneration: auth?.ownerGeneration ?? null,
      deviceId: auth?.deviceId ?? null,
      principalKind: auth?.principal?.kind ?? null,
    };
  }

  function samePrincipalIdentity(left, right) {
    return !!left && !!right
      && left.source === right.source
      && left.ownerSessionId === right.ownerSessionId
      && left.ownerGeneration === right.ownerGeneration
      && left.deviceId === right.deviceId
      && left.principalKind === right.principalKind;
  }

  function isOwnerMutationBlocked(shimBlocked, sharedBlocked) {
    return shimBlocked === true || sharedBlocked === true;
  }

  function selectOwnerHealth(auth, health, shimOwnerActive, mutationBlocked, sharedOwnerActive) {
    if (!isOwnerIntent(auth, shimOwnerActive, sharedOwnerActive)) return health || null;
    const ownerHealthAuth = health?.auth || {};
    if (!isOwnerPresentation(auth, shimOwnerActive) || mutationBlocked === true
        || ownerHealthAuth.source !== 'microsoft-owner-session'
        || ownerHealthAuth.principal?.kind !== 'owner'
        || ownerHealthAuth.owner_generation !== auth.ownerGeneration) return null;
    return health;
  }

  function ownerHealthTitle(health) {
    return health?.can_act_now === true ? 'Microsoft owner access ready' : 'Microsoft owner access needs attention';
  }

  function ownerHealthMessage(health, unavailableMessage = '') {
    const blocker = Array.isArray(health?.blocking_sections) && health.blocking_sections.find((section) => section?.message);
    if (blocker) return blocker.message;
    if (unavailableMessage) return `Microsoft owner access health is unavailable: ${unavailableMessage}`;
    return 'Microsoft owner sign-in uses server session authorization. Push notifications are unavailable for this sign-in.';
  }

  function phoneHealthTitle(health, ownerIntent = false) {
    if (ownerIntent) return ownerHealthTitle(health);
    if (!health) return 'Phone access';
    if (health.title && health.can_act_now === false) return health.title;
    if (health.can_act_now) return 'Phone ready';
    if (health.level === 'error') return 'Phone access needs setup';
    if (health.level === 'warning') return 'Phone access needs attention';
    return 'Phone access ready';
  }

  function phoneHealthMessage(health, error = '', ownerIntent = false) {
    if (ownerIntent) return ownerHealthMessage(health, error);
    if (!health) return error || 'Phone access health could not be loaded.';
    if (health.can_act_now && Array.isArray(health.degraded_enhancements) && health.degraded_enhancements.length) {
      return 'Direct browser access is ready. Optional relay or notification setup can be finished later.';
    }
    if (health.can_act_now) return health.message || 'This phone can open CTM and reply through the direct browser URL.';
    return health.message || error || 'Phone access health could not be loaded.';
  }

  function phoneHealthChipModels(health, ownerIntent, ownerReady, queue) {
    const direct = health?.direct_browser || health?.sections?.find((section) => section.id === 'direct_browser');
    const relay = health?.relay || health?.sections?.find((section) => section.id === 'memda_relay');
    const push = health?.push || health?.sections?.find((section) => section.id === 'push');
    const queueSection = health?.queue || health?.sections?.find((section) => section.id === 'phone_queue') || queue;
    return [
      direct?.status === 'available' ? ['Direct URL', 'fresh'] : ['Direct URL check', 'waiting'],
      // The phone passkey step-up was retired: a paired phone is never "Passkey on
      // demand" any more, so a non-owner phone simply shows no passkey chip (an owner phone keeps its own
      // owner-session chip).
      ownerIntent ? [ownerReady ? 'Owner session' : 'Owner access pending', ownerReady ? 'fresh' : 'waiting'] : null,
      relay?.status === 'connected' ? ['Relay', 'fresh'] : ['Direct primary', 'fresh'],
      ownerIntent ? ['Push unavailable', ''] : push?.status === 'enabled' ? ['Push on', 'fresh'] : ['Push off', ''],
      queueSection?.status === 'clear' ? ['Queue clear', 'fresh'] : ['Queue active', 'waiting'],
    ].filter(Boolean);
  }

  function pushEligibilitySummary({
    ownerIntent = false, isDevice, pushActive, pushError = '', displayMode = 'browser',
    browserSupported = false, permission = 'default', unsupportedHelp = '',
  } = {}) {
    if (ownerIntent) {
      return {
        state: 'owner_unsupported',
        badge: 'Unavailable',
        canConfigure: false,
        message: 'Push notifications are unavailable for Microsoft owner sign-in.',
      };
    }
    if (!isDevice) {
      return {
        state: 'needs_pairing', badge: 'Pair phone', canConfigure: false,
        message: 'Pair this phone from your computer before enabling notifications.',
      };
    }
    if (!browserSupported) {
      return {
        state: 'unsupported', badge: displayMode === 'standalone' ? 'Unavailable' : 'Open app',
        canConfigure: false, message: unsupportedHelp,
      };
    }
    if (permission === 'denied') {
      return {
        state: 'denied', badge: 'Blocked', canConfigure: false,
        message: 'Notifications are blocked for CTM. Re-enable them in iOS Settings, then return here.',
      };
    }
    if (pushError) return { state: 'subscription_stale', badge: 'Check', canConfigure: true, message: pushError };
    if (pushActive) {
      return {
        state: 'subscribed', badge: 'Enabled', canConfigure: true,
        message: 'This phone can receive CTM lock-screen alerts when agents need attention.',
      };
    }
    if (displayMode === 'standalone') {
      return {
        state: permission === 'default' ? 'permission_available' : 'subscription_stale',
        badge: 'Available', canConfigure: true,
        message: 'Notifications can be enabled from this installed Home Screen app.',
      };
    }
    return {
      state: 'needs_install', badge: 'Install app', canConfigure: false,
      message: 'Add CTM to your Home Screen, then open that app to enable lock-screen alerts.',
    };
  }

  return {
    PHONE_ACTION_SCOPE,
    phoneCan,
    scopeLabel,
    phoneScopeHint,
    isOwnerPresentation,
    isOwnerIntent,
    capturePrincipalIdentity,
    samePrincipalIdentity,
    isOwnerMutationBlocked,
    selectOwnerHealth,
    ownerHealthTitle,
    ownerHealthMessage,
    phoneHealthTitle,
    phoneHealthMessage,
    phoneHealthChipModels,
    pushEligibilitySummary,
  };
});

'use strict';

// The live-session COUNT limit is gone: `lifecycleConfigFromEnv` no longer
// carries `maxLiveSessions` at all, nothing refuses a wake for count, and no session is parked for
// count. An install that still exports CTM_MAX_LIVE_SESSIONS -- a launchd plist, a shell profile,
// an old .env -- is told so ONCE at boot: silently ignoring a knob a person deliberately set is
// how a stale limit gets re-diagnosed as a bug months later. Memory-pressure parking (the
// CTM_PARK_* tiers, the swap/free-memory sweeps) is what protects the machine now, and this flag
// has no effect on it.
const IGNORED_CAP_VALUE_MAX_CHARS = 32;
function ignoredLiveSessionCapNotice(env = process.env) {
  const raw = env ? env.CTM_MAX_LIVE_SESSIONS : undefined;
  if (raw === undefined || raw === null) return null;
  const value = String(raw);
  if (value === '') return null;
  return `[lifecycle] CTM_MAX_LIVE_SESSIONS=${value.slice(0, IGNORED_CAP_VALUE_MAX_CHARS)} is ignored:`
    + ' CTM has no live-session count limit (memory-pressure parking still applies)';
}

module.exports = { ignoredLiveSessionCapNotice, IGNORED_CAP_VALUE_MAX_CHARS };

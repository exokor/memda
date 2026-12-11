'use strict';

// The restart rate limit and the
// back-off ladder it feeds. Moved VERBATIM out of lib/oauth-proxy-supervisor.js (that file is at its
// frozen 1576-line ceiling; the move is the repo's sanctioned precedent -- see lib/cloudflare-setup/local.js,
// that move). Nothing here reads module state: the supervisor requires these back under the same
// names and re-exports them, so no caller or test changes.

// Minimum spacing between auto-restarts of a crashed proxy that has live lead
// tokens. A tight crash loop must not become a spawn storm.
const LEAD_RESTART_MIN_INTERVAL_MS = 10_000;

// The back-off ladder a
// DEFERRED restart climbs. The previous shape DROPPED the restart once the fixed interval had not
// elapsed, so a crash loop that outlived it left the proxy gone for good: the proxy stayed dead for
// hours while leads launched without their delegate pick. A k8s-shaped ladder
// keeps trying, and a proxy that had been up for a full reset window is treated as healthy again
// rather than as one more failure in the same storm.
const PROXY_RESTART_MAX_DELAY_MS = 300_000;    // the cap: 5 min between attempts, forever
const PROXY_RESTART_RESET_AFTER_MS = 600_000;  // 10 min of up time forgives the ladder

/** The restart delay after `failures` consecutive unrequested deaths. PURE; exported for tests. */
function _restartDelayMs(failures) {
  return Math.min(PROXY_RESTART_MAX_DELAY_MS, LEAD_RESTART_MIN_INTERVAL_MS * 2 ** Math.max(0, failures));
}

module.exports = {
  LEAD_RESTART_MIN_INTERVAL_MS,
  PROXY_RESTART_MAX_DELAY_MS,
  PROXY_RESTART_RESET_AFTER_MS,
  _restartDelayMs,
};

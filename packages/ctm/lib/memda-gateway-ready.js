'use strict';

// Tiny helper for the CTM-side "gateway_ready"
// lifecycle row — extracted out of memda-supervisor.js purely to stay under
// its file-size ratchet baseline (see packages/agent/lib/mcp-gateway-survivor.js's
// analogous extraction for the Memda-side log lines of this same boot
// story). Logging/journal-only: no
// ordering/timing/heartbeat change.

// True exactly once per Memda spawn — the first ledger tick whose gateway
// probe reports healthy, gated by the caller's own once-per-spawn flag.
function shouldLogGatewayReady(alreadyLogged, gatewayRunning) {
  return !alreadyLogged && !!gatewayRunning;
}

// appendLifecycleEvent('gateway_ready', ...) fields — ms_since_spawn is null
// when childStartedAtMs is unknown (e.g. an adopted, not spawned, child).
function gatewayReadyFields(childPid, childStartedAtMs) {
  return { pid: childPid, ms_since_spawn: childStartedAtMs != null ? Date.now() - childStartedAtMs : null };
}

module.exports = { shouldLogGatewayReady, gatewayReadyFields };

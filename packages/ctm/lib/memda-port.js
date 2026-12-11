'use strict';

// The port CTM reaches its agent (Memda) on, over loopback. It may NEVER be CTM's own listen port:
// every CTM -> agent request would then land on CTM itself, whose agent-facing routes (status,
// model pricing, ...) call the agent port again — an unbounded self-request loop that would open
// loopback sockets until the host's ephemeral port range is exhausted.
//
// PURE: callers read the env (through lib/env-flags.js where the flag family requires it) and pass
// the numbers in. An equal value is refused, reported once per process, and replaced with the
// installer's own derivation (packages/installer/lib/service.js writes the agent port as CTM's port + 1).

let reported = false;

/**
 * @param {number} configured  the agent port the environment named (or the caller's default)
 * @param {number} ctmPort     this CTM's own listen port
 * @param {{ warn?: (msg: string) => void }} [options]
 * @returns {number} `configured`, or `ctmPort + 1` when `configured` is CTM's own port
 */
function agentPortFor(configured, ctmPort, { warn = console.warn } = {}) {
  if (!Number.isInteger(configured) || !Number.isInteger(ctmPort) || configured !== ctmPort) return configured;
  const derived = ctmPort + 1;
  if (!reported) {
    reported = true;
    warn(`[memda-port] the agent port ${configured} is this CTM's own port; refusing it (every agent request would call CTM itself) and using ${derived}. Fix the environment: the agent port must differ from CTM_PORT.`);
  }
  return derived;
}

module.exports = { agentPortFor };

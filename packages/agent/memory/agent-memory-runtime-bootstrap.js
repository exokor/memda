'use strict';

// The HIGHER-LAYER bootstrap for this process's memory capability
// report.
//
// WHY IT LIVES HERE AND NOT IN lib/
//   `lib/agent-memory-runtime.js` is pure by contract: it owns the report's SHAPE, the boot-identity
//   capture and the freeze-once rule, and imports nothing but Node built-ins. The ACTUAL versions,
//   however, can only be read from the components themselves — and reaching `brain/` from `lib/` is
//   both a layering violation ("packages/agent/lib may not import memda") and a require-cycle route
//   (recall -> brain.js -> live-data-role-guard -> runtime-health -> health -> the lib helper), which
//   the staged gate caught as a 6-node SCC. The dependency therefore points DOWN from here, never up
//   from `lib/`: this module imports the real writer/recall exports at MODULE LOAD and hands their
//   versions to the pure runtime. `packages/agent/memory/*` importing `brain/*` is the ordinary direction.
//
// LOAD-ONLY FACTS
//   Both requires are side-effect-free (the writer obtains its storage handle lazily), so this is safe
//   on the boot path — and because the values are read at MODULE LOAD, a module that later appears on
//   disk (or a `git pull` under a running process) can never upgrade what that process reports.
//   Nothing here is ever required lazily from a status request.
//
// WHO CALLS IT
//   `server.js`, once, immediately after its existing top-level `lib/health` require and before the
//   server listens. `lib/health.js` may load earlier (via agent/brain), which is exactly why the
//   pure runtime captures the boot sha in `configureForHealth()` and this module freezes the report
//   with `configure()` — no load-order assumption is made in either direction.
//
// WIRE THEIR EXPORTS HERE
//   `context_state_policy` and `usage_schema` are both wired below from their real
//   loaded exports. Extend THIS module, never the pure lib helper.

const runtime = require('../lib/agent-memory-runtime');
const { CAPTURE_POLICY_VERSION } = require('../brain/agent-memory');
const { RECALL_POLICY_VERSION } = require('../brain/agent-memory-recall');
// The context/current-state selection policy this process actually loaded. Read at MODULE
// LOAD (never lazily from a status request), so a `git pull` under a running process cannot
// upgrade what that process reports — an old helper keeps reporting `null` for the future field.
const { CURRENT_STATE_POLICY_VERSION } = require('../brain/current-state-memory');
// The semantic usage/outcome schema this process actually loaded. Read at MODULE LOAD, for
// the same reason as `context_state_policy` above: a later disk change can never upgrade a running
// process's report, and an unwired export stays null.
const { USAGE_SCHEMA_VERSION } = require('../lib/mcp-usage');
// The shared automatic-memory QUERY policy this process actually loaded. Read at MODULE LOAD
// like the versions above, so a later `git pull` cannot upgrade a running process's report.
const { QUERY_CONTEXT_POLICY_VERSION } = require('@memda/shared/agent-memory-query');

/**
 * Freezes this process's memory capability report once, from the exports actually loaded above.
 * Idempotent: a second call returns the same frozen snapshot (see the pure runtime's own contract).
 */
function configure() {
  return runtime.configure({
    capabilities: {
      capture_policy: CAPTURE_POLICY_VERSION,
      recall_policy: RECALL_POLICY_VERSION,
      usage_schema: USAGE_SCHEMA_VERSION, // The loaded usage/outcome schema export.
      context_state_policy: CURRENT_STATE_POLICY_VERSION,
      query_context_policy: QUERY_CONTEXT_POLICY_VERSION, // The loaded shared query policy export.
    },
  });
}

module.exports = { configure };

'use strict';
const S = require('../state');
const selfHub = require('../parts/01-self-hub');
const handleMachine = require('../parts/02-handle-machine');



// The hub machine-registry routes.
//
//   GET  /api/machines              -> { machines:[{instanceId, displayName, url, urls, health,
//                                        lastSeenAt, favorite, hidden, stats, lastUsedAt, os, arch,
//                                        hostname, peerCredential, agents, …}], hubNetworkSuspect }
//                                        `peerCredential` is
//                                        'pool' | 'env' | 'missing' — a hub-local fact repeated on
//                                        every row, never the token.
//                                        `agents` is the box's last-read coding-CLI sign-in
//                                        verdict: { claude, codex, checkedAt } with each agent
//                                        'signed_in' | 'signed_out' | 'unknown'. The all-'unknown'
//                                        default means "never fetched" — a hub that has not probed
//                                        this box yet must not imply either answer.
//   POST /api/machines              -> register { url, displayName?, memdaUrl? } (one manifest
//                                        probe IS the identity pin)
//   POST /api/machines/pair         -> join a pool by redeeming the box's pairing code
//   POST /api/machines/:id/remove   -> unregister; also removes a pool member
//   GET /api/machines/:id/health-history?limit=50 -> { ok, rows } (newest LAST)
//
// Unlike the lib/api/*.js extraction slices, this module is NEW surface, so the handler
// bodies live here rather than in server.js's legacy handleApi chain — there is no legacy branch
// to delete, and tests-integration/api-router-parity.test.js's no-dual-dispatch rule is satisfied
// by construction. Handlers are thin: the policy (pin/mismatch/probe) is lib/machine-registry.js,
// the SQL is db.js's owner zone, and the pairing codec/verifier is lib/machine-pairing.js.
//
// Auth is NOT evaluated here: lib/auth-rules.js carries the rows (loopbackOnly + admin, modeled on
// the /api/setup/* rules), and a route with no rule is 403 auth_rule_missing by design — so the
// rule rows and these registrations must land together.


{ const __split_t = require('../../../api-router'); S.registerApiRoutes = __split_t.registerApiRoutes; }
S.machinePairing = require('../../../machine-pairing');
// The hub end of the
// one-skill exchange — import a box skill into this hub, retire the box copy, and per-machine plugin
// exclusions. Policy is in the lib; this module owns the dial and the request body.
S.skillTransfer = require('../../../agent-bundle/skill-transfer');
// The box's own
// reachability answer — "which of the routes configured on THIS machine can this machine reach".
// A leaf module (http/https only), so it adds no cycle to this one.
S.modelAvailability = require('../../../model-availability');
// The MEMBER side of pairing
// and machine removal. It was ~200 lines of dial/verify/credential policy in THIS file; it now lives
// in its own module behind an explicit DI wrapper, and its join/remove send sites are bounded.
// The routes below still belong to this cluster — only the handler bodies moved.
S.machineDirectoryPairing = require('../../machine-directory-pairing');
// The DEMAND-ONLY directory group. Registering it from this cluster (and from
// lib/api/machine-pool.js) keeps the group's registration exactly once — see its `register()`.
S.populationDirectoryApi = require('../../population-directory');

// Roster pushes and rotation calls are best-effort against a possibly-dead member. Ten seconds
// matches lib/remote-machine-proxy.js's DEFAULT_TIMEOUT_MS, the proxy's own box budget.


S._deps = null;

/* ------------------------------------------------------------------------------------------------
 * The SELF hub read.
 *
 * The Machines page shows the box you are talking to the same way it shows every peer: the
 * target-owned role, the RUNTIME observation beside it, the data mode and the traffic this process
 * actually accounts for. It is one block per LIST response, never a per-card request: every source
 * below is an already-CACHED facade snapshot (the role cache, the population-configuration cache, the
 * lifecycle controller's last observation, the bulk scheduler's own counters) — no RPC, no SQL, no
 * network, no `git`, and not one read per machine row.
 *
 * Labels are not secrets. A pool id and an authority id are configuration LABELS (the owner types
 * them into the picker), never grants or tokens; the shared pool credential itself is never read
 * here. Nothing from the peer credential, no origin vector and no full roster is included.
 * ---------------------------------------------------------------------------------------------- */

/** The two closed coordinator responsibility rows — the names and nothing else are fixed. */
S.SELF_HUB_RESPONSIBILITIES = Object.freeze(['memory-home', 'fleet-updates']);

// The counter's own peer bound (lib/peer-traffic-accounting.js DEFAULT_MAX_PEERS). Restated here as
// the documented SHAPE of the block: the counter evicts its oldest peer into ONE overflow row, so the
// list copied below can never exceed this and the totals are conserved rather than truncated.

// What the numbers in the block ARE. `applicationBytes` is what THIS process actually submitted and
// read at a real transport boundary — never framed transport bytes, never an inferred total, and
// never an unmeasured domain reported as 0 ("Unknown values say Unknown").


S.__module.exports = {
  configure: selfHub.configure,
  register: handleMachine.register,
  ready: selfHub.ready,
  handleMachinesList: selfHub.handleMachinesList,
  handleMachinesCreate: handleMachine.handleMachinesCreate,
  handleMachinesPair: handleMachine.handleMachinesPair,
  handleMachineRemove: handleMachine.handleMachineRemove,
  // The owner "Re-verify" action for a machine whose LAN key changed.
  handleMachineLanRepin: handleMachine.handleMachineLanRepin,
  // The per-box health-transition history read.
  handleMachineHealthHistory: handleMachine.handleMachineHealthHistory,
  handleMachineSkillsImport: handleMachine.handleMachineSkillsImport,
  handleMachineSkillsRetire: handleMachine.handleMachineSkillsRetire,
  handleMachineSkillsPreview: handleMachine.handleMachineSkillsPreview,
  handleMachineSkillsExcludePlugins: handleMachine.handleMachineSkillsExcludePlugins,
  handleModelsAvailability: handleMachine.handleModelsAvailability,
  handleModelsRemove: handleMachine.handleModelsRemove,
  handleMachineModelsRemove: handleMachine.handleMachineModelsRemove,
  handleModelsImport: handleMachine.handleModelsImport,
  handleMachineModelsCopyable: handleMachine.handleMachineModelsCopyable,
  handleMachineModelsCopy: handleMachine.handleMachineModelsCopy,
  // The two bounded row projections, exported so the whitelist itself is unit-tested
  // (the /api/machines row is the only place a peer's access summary can reach a browser).
  _accessBlockFor: selfHub._accessBlockFor,
  _probePathFor: selfHub._probePathFor,
};
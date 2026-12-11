'use strict';
const S = require('../state');
const probeAgent = require('../parts/01-probe-agent');
const UNREACHABLE_AFTER_MS = 60_000;
const UNKNOWN_AFTER_MISSES = 2;
const AGENT_AUTH_REFRESH_MS = 60_000;
const HOST_STATS_REFRESH_MS = 60_000;



// The hub-side machine
// registry — the durable list of boxes this CTM can drive sessions on, plus the probe loop
// that keeps their liveness honest.
//
// Three rules drive every decision in this file:
//   Identity is the box's MINTED instance id, pinned on first contact. The transport URL
//        is replaceable config (it will be a 127.0.0.1 forward at home and a relay URL away),
//        so a URL whose manifest instance id disagrees with the pinned row for that URL is
//        refused (`machine_identity_mismatch`) rather than silently re-pointed.
//   Liveness is HUB-probed and persisted with the HUB clock. The box never dials us
//        (NAT/corp networks); the hub already both pulls and pushes on its own tick, so the
//        probe rides that tick.
//   Unknown != Dead. A machine keeps its previous health until 2 consecutive missed
//        probes (`unknown`), and only reads `unreachable` after 60 s without a success. If
//        EVERY enabled machine misses in one sweep, the sweep ALSO reports hubNetworkSuspect —
//        advisory for the UI, never a write-suppressor: suppressing the walk would freeze `reachable`.
//   The sweep is AMBIENT work scoped to `deps.ambientTargetIds` (admitted targets only), re-checked immediately before EVERY remote dispatch; an omitted selector keeps the diagnostic contract.
//
// All durable writes go through the db owner (db.js's DB_OWNER_MUTATION_ACTIONS map) exactly
// like every other lib-side mutation; this module never opens a handle and never runs raw SQL.
// The consecutive-miss counters are deliberately MODULE state, not columns: they are probe
// bookkeeping, they die with the process, and they must never look like fact to a reader.
{ const __split_t = require('../../owner-mutation-disposition'); S.dispatchOwnerMutation = __split_t.dispatchOwnerMutation; }
{ const __split_t = require('../../error-sink'); S.createErrorSink = __split_t.createErrorSink; }
S.registryChangeListeners = require('../../registry-change-listeners');
// The ONE shared selector resolution every ambient sender uses. Pure, no I/O.
{ const __split_t = require('../../population-runtime'); S.resolveAmbientTargetIds = __split_t.resolveAmbientTargetIds; S.isAmbientTargetAllowed = __split_t.isAmbientTargetAllowed; }
{ const __split_t = require('../../machine-health-transitions'); S.healthTransitions = __split_t.healthTransitions; S.recordHealthTransition = __split_t.recordHealthTransition; }
// The planned-restart hold, its walk branch and the state-list
// histograms. A leaf module (no registry import — that would be a cycle the dependency lint refuses);
// this file keeps the one-line call sites below.
S.plannedRestart = require('../../machine-planned-restart');
// The pure "this probe saw a different instance id" reader. Bound
// on `S` (the same pattern as `peerProbe`/`verifyLanKeyProof`) because parts/01-probe-agent.js is at its
// 1500-line cap and must not gain a require line; it is a leaf, so this edge adds no cycle.
S.identityChangeOf = require('../../machine-identity-change').identityChangeOf;
// The hub-side `proxy.sh` the installer writes. Node builtins only.



// The pure classification of
// a box's own skills against the hub's copy and the base the box reported. Required at the top
// level on purpose — it is a leaf (build/store/codex-install only), so it introduces no cycle, and a
// probe-time require would hide the edge from the dependency lint.
S.bundleInventory = require('../../agent-bundle/inventory');
// The box's OWN model
// availability, read on the same probe tick as everything else. Only the TTL constant is needed from
// the module (the block is derived here, on the hub, from the box's own body) — the module is a
// leaf (http/https only), so the edge introduces no cycle.
{ const __split_t = require('../../model-availability'); S.ORIGIN_TTL_MS = __split_t.ORIGIN_TTL_MS; }
// SIZE-CAP OFFSET: the manifest-block readers live in lib/machine-manifest-blocks.js and
// the host/build/hub caches in lib/machine-manifest-cache.js (the freeze rule: an over-cap file offsets
// in place by moving a self-contained helper out, never by raising a ceiling). Same names, same
// shapes — only the definition sites moved. The readers are required here because the cache instance
// below is created at module scope.
{ const __split_t = require('../../machine-manifest-blocks'); S.manifestInstanceId = __split_t.manifestInstanceId; S.manifestHostBlock = __split_t.manifestHostBlock; S.manifestBuildBlock = __split_t.manifestBuildBlock; S.manifestHubBlock = __split_t.manifestHubBlock; }
{ const __split_t = require('../../machine-manifest-cache'); S.createMachineManifestCache = __split_t.createMachineManifestCache; }
S.accessStatus = require('../../machine-access-status'); // Safe snapshots + probe-path projection (a leaf: cache and peer read live there)
// The resume grace (silence
// origin + sweep discard) and this file's size-cap offset — the pure row coercers below now live
// there, required back under the same names (see that module's header). No new timer here.
S.grace = require('../../machine-health-grace');
{ const __split_t = S.grace; S._string = __split_t._string; S._trimUrl = __split_t._trimUrl; S._hostLabel = __split_t._hostLabel; S._isPinned = __split_t._isPinned; }
// The reach view/probe/rows, bound to this file's helpers —
// every call site below is a one-liner and the rationale for each lives in that module.
S.reach = require('../../machine-registry-reach')({
  dialUrls: probeAgent._dialUrls,
  getJsonBox: probeAgent._getJsonBox,
  // A reach route change is registry news —
  // the overlay is part of what `listMachines()` returns, so a snapshot must be invalidated the moment
  // a route goes live or dead (the same notifier the manifest cache above uses).
  noteRegistryChanged: probeAgent.noteRegistryChanged,
});
// The rotation catch-up half of the sweep, bound to this file's helpers exactly
// like `reach` (this module requires THAT one, so a require back would be a dependency-lint cycle).
S.rotation = require('../../machine-registry-rotation')({
  getJsonBox: probeAgent._getJsonBox,
  machinePoolOf: probeAgent._machinePool,
  selfInstanceId: probeAgent._selfInstanceId,
  string: S._string,
  trimUrl: S._trimUrl,
  dispatchOwnerMutation: S.dispatchOwnerMutation,
  noteRegistryChanged: probeAgent.noteRegistryChanged,
});

/** REPORT sink for a probe-sweep fault that must not fail the sweep (the hub-side build). */
S.errorSink = S.createErrorSink({ name: 'machine-registry' });


// Grace: a machine with no successful probe for this long reads `unreachable`.

// `unknown` starts at the SECOND consecutive miss, so one dropped probe is not news.


// The ONE list every health histogram is built from, so a verdict can never be silently
// uncounted. 'restarting' is a box that announced a planned restart and is inside its
// 120 s hold — not a failure, and not yet a success.
S.HEALTH_STATES = Object.freeze(['reachable', 'unknown', 'unreachable', 'unhealthy', 'restarting']);

// How long a box's CLI sign-in verdict is trusted before the
// next probe re-reads it. Sign-in changes only when a human acts, so a minute is plenty; the sweep
// rides the same tick as the health probe and adds no timer of its own.

// The three states a box's coding agent can be in, as the hub reads them: 'signed_in' |
// 'signed_out' | 'unknown'. 'unknown' is the honest answer for "never fetched", "the box did not
// answer", and "the box answered something we do not recognize" alike ("Unknown != Dead"): only
// an explicit `signedIn:false` refuses a forward.

// How long a box's
// own host sample (load, memory, disk, GPU, tasks, lastUsedAt) is trusted before the next probe
// re-reads it. The SAME 60 s cadence as the sign-in read, on the SAME tick, in the SAME loop — this
// module still owns exactly ONE timer site (`_getJsonBox`), so no new stabilization-lint surface.


// instance_id -> consecutive missed probes. Module state by design (see the header).
S._missStreak = new Map();
// A host resume clears every streak — the misses the hub slept through were never
// observed, so the first miss after a wake must keep the previous health (unknown != dead applies to
// the OBSERVER too). Subscribed once, here: the streaks live as long as the process, so nothing ever
// unsubscribes. This starts the process-wide suspend watch (its only interval, unref'd).
S.grace.onResumeClearMisses(() => S._missStreak.clear());
// instance_id -> { claude, codex, checkedAt } — the box's coding-CLI sign-in verdict as the hub
// last read it. Module state for the same reason as _missStreak: it is probe bookkeeping
// with a freshness stamp, it dies with the process, and a stale copy must never look like fact to a
// reader (a restart reads `unknown`, which never refuses a forward).
S._agentAuth = new Map();
// instance_id -> { presence: { dsh: boolean }, checkedAt }. The box's OWN
// available-agents answer as this hub last read it from ITS /api/models/available-agents, reduced to
// the compact presence the new-session card and the machine row need: whether the box has the
// DeepSeek Harness. Nothing else from the body is kept — not paths, not versions, not the other
// agents. Same module-state contract as _agentAuth: a stale copy must never look like fact to a
// reader (a restart reads "never read", which refuses nothing), and a failed/404/unparseable read
// KEEPS the previous value ("Unknown != Dead").
S._agentPresence = new Map();
// instance_id -> { sample, checkedAt }. The box's own host sample as the hub last read
// it from ITS /api/host/stats?latest=1, plus the hub-clock stamp that gates the next re-read. Same
// module-state contract as _agentAuth: a stale number must never look fresh, and a box that stops
// answering keeps its last entry with a FROZEN checkedAt (never advanced without an answer).
S._hostStats = new Map();
// SIZE-CAP OFFSET: the three per-instance manifest caches — `executionHost`,
// `build` and the `hub` role + its observed readiness — live in
// lib/machine-manifest-cache.js: same single write site (the probe that already fetched the manifest,
// keyed by the identity-verified instance id), same lifetime, same bounded reset seam. A display-name
// change is still registry news; a hub role/observation change is news too (a snapshot reader must
// re-read a moved role), a build stamp deliberately is not.
S.manifestCache = S.createMachineManifestCache({ onChanged: () => probeAgent.noteRegistryChanged() });
// instance_id -> the agent-skill push result.
// Module state for the same reason as _agentAuth: it describes the LAST push this process
// made, it is not durable truth about the box, and a restart must read "never pushed" rather than a
// stale tree. `pushError` is cleared by the next success and kept otherwise; `sentTreeHash`/
// `sentAt`/`sentCount`/`heldBack` always describe the last SUCCESSFUL push (a failure never
// erases what the box is actually running).
S._agentBundlePush = new Map();
// instance_id -> { onBox, checkedAt }. The box's OWN skill inventory as this hub
// last read it from ITS /api/agent-skills/inventory, classified against the hub's copy and the base
// the BOX reported. Module state for the same reason as _agentAuth: it is the last read this process
// made, and a box that stops answering keeps its entry with a FROZEN onBox — never blanked to "no
// skills", which would read as "the box lost everything". `checkedAt` is the hub clock stamp that
// gates the next read (SAME 60 s constant, SAME tick — this module still owns ONE timer site).
S._skillInventory = new Map();
// instance_id -> { block, checkedAt }. The box's OWN model availability as this
// hub last read it from ITS /api/models/availability, plus the hub-clock stamp that gates the next
// read. The read rides the EXISTING 60 s probe tick and is refreshed at most once per
// ORIGIN_TTL_MS (10 min) per machine — no second timer, no poll. Module state for the same reason as
// _agentAuth. `block === null` is a REAL answer ("this box predates the feature"), not "never read" —
// `checkedAt` is what tells the two apart, and a failed read keeps the previous block untouched.
S._machineModels = new Map();
// How long a box's availability answer is trusted. Same value as the box's own per-origin
// cache, on purpose: the hub must not re-ask more often than the box would re-probe.
S.MODELS_REFRESH_MS = S.ORIGIN_TTL_MS;
// platform -> { items, at }: the hub's own item list (`{agent, kind, name, itemHash}`) as the
// builder produced it for that platform. Memoized for AGENT_AUTH_REFRESH_MS so N boxes of one
// platform cost ONE build per minute. Only `items` is kept — `blobsByHash` is hub-local absolute
// paths and would pin the whole hub tree in memory for a classification that never reads it.
S._hubItemCache = new Map();
// The last sweep's self-suspicion verdict, surfaced by GET /api/machines. Not persisted per
// machine ("not persisted per machine") — it is a hub-wide observation about one sweep.
S._lastSweep = { hubNetworkSuspect: false, at: 0 };
// Does THIS hub have an away path? The installer writes its hub half to
// `~/.config/ctm-away-path/proxy.sh` (tools/away-path.sh cmd_install_hub). Read once per sweep, off
// the request path (see machineAwayReason); `null` = this process has not swept yet.
S._awayPathProxyExists = null;
// Bumped by every registry write this process makes (register, remove, seed, a probe that changed
// a row). Readers that keep a snapshot (lib/remote-machine-catalog.js) compare it instead of
// trusting a TTL alone: a snapshot taken a moment before a registration must not hide the new
// machine from the relay and the merged list.
S._revision = 0;

S.__module.exports = {
  UNREACHABLE_AFTER_MS,
  UNKNOWN_AFTER_MISSES,
  HEALTH_STATES: S.HEALTH_STATES,
  // The planned-restart entry the machine link calls, and its bounded grace.
  PLANNED_RESTART_GRACE_MS: S.plannedRestart.PLANNED_RESTART_GRACE_MS,
  notePlannedRestart: probeAgent.notePlannedRestart,
  notePlannedRestartEnded: probeAgent.notePlannedRestartEnded,
  // The control link's `hello` observation, and the health-transition subscription
  // the catalog reads. Same shape as the two above — the entry table is the only export surface.
  noteLinkHello: probeAgent.noteLinkHello,
  onHealthTransition: probeAgent.onHealthTransition,
  AGENT_AUTH_REFRESH_MS,
  HOST_STATS_REFRESH_MS,
  agentAuthFor: probeAgent.agentAuthFor,
  recordAgentAuthObservation: probeAgent.recordAgentAuthObservation, // (multi-hub) the observation write an already-authenticated one-target read performs.
  // The box's own available-agents presence as this hub last read it
  // (`{ dsh: { available } }`), or null when it was never read — the gate in
  // lib/remote-machine-create.js and the machine row both read it through here.
  agentAvailabilityFor: probeAgent.agentAvailabilityFor,
  hostStatsFor: probeAgent.hostStatsFor,
  listMachines: probeAgent.listMachines,
  // Why an unreachable box cannot be dialled from here (`no_away_path` /
  // `away_path_down`), or null when that is not this hub's to say. Read straight off the machine view.
  machineAwayReason: probeAgent.machineAwayReason,
  registryRevision: probeAgent.registryRevision,
  noteRegistryChanged: probeAgent.noteRegistryChanged,
  registerMachine: probeAgent.registerMachine,
  probeMachinesOnce: probeAgent.probeMachinesOnce,
  // The health-transition ledger the /api/machines/:id/health-history route reads.
  healthTransitions: S.healthTransitions,
  seedMachinesFromSyncPeers: probeAgent.seedMachinesFromSyncPeers,
  summarizeMachines: probeAgent.summarizeMachines,
  // The box's os (from the cached
  // manifest host block) and the agent-skill push state the machine row surfaces.
  manifestHostFor: probeAgent.manifestHostFor,
  recordAgentBundlePush: probeAgent.recordAgentBundlePush,
  agentBundlePushFor: probeAgent.agentBundlePushFor,
  // After an import/retire/exclude-plugins write the hub's own item list and this
  // box's inventory read are both stale — these two make the next read see the change.
  invalidateHubItemCache: probeAgent.invalidateHubItemCache,
  markSkillInventoryStale: probeAgent.markSkillInventoryStale,
  // After a copy the box has one more row — zero the stamp so the next tick re-reads
  // it, without dropping the block (the removal path's `forgetMachineModelRoutes` drops ids, which
  // is the wrong move for an ADDITION: the hub cannot say what the new row's verdict is).
  markMachineModelsStale: probeAgent.markMachineModelsStale,
  forgetMachineModelRoutes: probeAgent.forgetMachineModelRoutes,
  // The models block as this hub last read it — the hub's "Use on <box>" list reads it
  // to drop the routes the box already has and the origins the box already said it cannot reach.
  modelsFor: probeAgent.modelsFor,
  _resetMachineRegistryStateForTests: probeAgent._resetMachineRegistryStateForTests,
};
const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const getMemda = require('../parts/02-get-memda');
const completeRestore = require('../parts/03-complete-restore');
const handleMemda = require('../parts/04-handle-memda');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const dispatchMobile = require('../parts/07-dispatch-mobile');
const getHeadless = require('../parts/08-get-headless');
const notifyConversation = require('../parts/09-notify-conversation');
const checkpointWal = require('../parts/10-checkpoint-wal');
const authorizeWs = require('../parts/11-authorize-ws');
const golivePreflight = require('../parts/12-golive-preflight');
const remoteTerminal = require('../parts/13-remote-terminal');
const recordRuntime = require('../parts/14-record-runtime');
const runtimeDev = require('../parts/15-runtime-dev');
const recentSession = require('../parts/16-recent-session');
const scheduleRecent = require('../parts/17-schedule-recent');
const markServer = require('../parts/19-mark-server');
const apiSession = require('../parts/20-api-session');
const apiSession2 = require('../parts/21-api-session-2');
const broadcastAnalysis = require('../parts/25-broadcast-analysis');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const terminalTail = require('../parts/28-terminal-tail');
const waitState = require('../parts/30-wait-state');
const apiResume = require('../parts/34-api-resume');
const cachedSnapshot = require('../parts/35-cached-snapshot');
const imageDelivery = require('../parts/36-image-delivery');
const smartRouting2 = require('../parts/40-smart-routing-2');
const readStored = require('../parts/41-read-stored');
const pactiveSession = require('../parts/42-active-session');
const sessionPayload = require('../parts/44-session-payload');
const heartbeatToken = require('../parts/46-heartbeat-token');
const refreshSession = require('../parts/47-refresh-session');
const apiInstance = require('../parts/48-api-instance');
const pmcpGateway = require('../parts/49-mcp-gateway');
const papiCapabilities = require('../parts/50-api-capabilities');
const restartGuard = require('../parts/52-restart-guard');
const restartGuardLib = require('../../lib/restart-guard'); // self-restart agent: restartSupervisorOf (top-level per the restart-* load rule)
// The hub-bridge `selfIdentity` memo (lib/self-identity-memo.js, unit-tested there).
const { createSelfIdentityMemo } = require('../../lib/self-identity-memo');
const startDeferred = require('../parts/54-start-deferred');
const apiDiagnostics = require('../parts/58-api-diagnostics');
const apiDiagnostics2 = require('../parts/59-api-diagnostics-2');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const REMOTE_TERMINAL_SUBMIT_DELAY_MS = 100;
const REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS = 600;
const REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS = 80;
const REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS = 1000;
const SELECT_CHOICE_FRAME_GAP_MS = 45;
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;


S.servicesApi.configure({
  apiServicesStatus: pmcpGateway.apiServicesStatus,
  apiInstanceManifest: apiInstance.apiInstanceManifest,
  apiInstanceSyncStatus: apiInstance.apiInstanceSyncStatus,
  apiInstanceSourceLedger: apiInstance.apiInstanceSourceLedger,
  apiInstanceHostedReadiness: apiInstance.apiInstanceHostedReadiness,
  apiInstanceWorkspaceBindings: apiInstance.apiInstanceWorkspaceBindings,
  apiInstanceLocalEdgeStatus: apiInstance.apiInstanceLocalEdgeStatus,
  apiInstanceSecurityStatus: apiInstance.apiInstanceSecurityStatus,
  apiInstanceDeploymentPlan: apiInstance.apiInstanceDeploymentPlan,
  apiTerminalRemoteUx: apiInstance.apiTerminalRemoteUx,
  apiInstanceUpdateGate: restartGuard.apiInstanceUpdateGate,
  apiInstanceMigrateExport: apiInstance.apiInstanceMigrateExport,
  apiInstanceMigrateImport: apiInstance.apiInstanceMigrateImport,
  apiInstanceSessionExportPack: apiInstance.apiInstanceSessionExportPack,
  apiInstanceSessionImportPack: apiInstance.apiInstanceSessionImportPack,
  apiSyncOutbox: apiInstance.apiSyncOutbox,
  apiSyncOutboxAck: apiInstance.apiSyncOutboxAck,
  apiSyncApply: apiInstance.apiSyncApply,
  apiSyncPurge: apiInstance.apiSyncPurge,
  apiSyncResync: apiInstance.apiSyncResync,
  apiSyncHandoff: apiInstance.apiSyncHandoff,
  apiCapabilities: papiCapabilities.apiCapabilities,
  apiCapabilitiesOpenFda: papiCapabilities.apiCapabilitiesOpenFda,
  // The permission snapshot / pane-open / helper-request routes (lib/api/services.js).
  apiPermissions: papiCapabilities.apiPermissions,
  apiPermissionsOpen: papiCapabilities.apiPermissionsOpen,
  apiPermissionsReveal: papiCapabilities.apiPermissionsReveal,
  apiPermissionsRequest: papiCapabilities.apiPermissionsRequest,
  apiAppVersion: apiDiagnostics.apiAppVersion,
  memdaSupervisor: S.memdaSupervisor,
});
S.servicesApi.register();

// Machines route cluster. Unlike the
// extraction slices above there is no legacy handleApi branch to delete — this is NEW surface, so
// the handlers live in lib/api/machines.js (its header states the convention) and the policy is
// lib/machine-registry.js. Auth comes from lib/auth-rules.js's three /api/machines rows
// (loopbackOnly + admin), which is also why nothing here evaluates a token.
S.machinesApi.configure({
  db: S.dbModule,
  registry: S.machineRegistry,
  // The pair/remove handlers join a pool, so they need the pool store and the boot read's
  // promise — both declared further down this file (the pool cluster below owns them), so they are
  // passed as LAZY accessors; the cluster is configured here to keep the `machines` route-group
  // registration order the route golden pins. This machine's own dial list is no longer injected
  // here — the roster shape (members + self) is lib/api/machine-pool.js's `rosterMembers()` now.
  pool: () => require('../../lib/machine-pool').getMachinePool(),
  ready: () => S._machinePoolReady,
  // The machine rows publish the COMBINED readiness (native
  // producer AND linear history), read lazily through the pure cached getter below — so a card's
  // `ready` can never disagree with the manifest's, and neither half alone can claim the fleet's data.
  // The closure is resolved per call because this cluster is configured before the population
  // cluster exists.
  populationData: { snapshot: () => (typeof S.populationDataReadiness === 'function' ? S.populationDataReadiness() : null) },
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
});
S.machinesApi.register();

// The host-stats route
// cluster. Same shape as the machines cluster above — NEW surface, so no legacy handleApi branch
// exists to delete, and the auth row (read + peerControl, NOT loopbackOnly) lives in
// lib/auth-rules.js.
S.hostStatsApi.configure({
  hostStats: S._hostStats, fseventsMonitor: S._fsevMonitor, // Null on dev/Linux ⇒ the route answers 404 fsevents_monitor_off
  sendJsonResponse: handleMemda.sendJsonResponse,
});
S.hostStatsApi.register();
// The
// two owner-presence-and-provenance READ surfaces. NEW surfaces, so no legacy handleApi branch exists
// to delete, and both auth rows live in lib/auth-rules/init/02.js (owner-presence: scope `read` +
// peerControl, NOT loopbackOnly; prompt-provenance: scope `read`). A module under lib/api/ is NOT
// registered by lib/api-router.js on its own — the router only DISPATCHES what this boot pass
// registered, and tools/generate-route-golden.js#buildTable() requires every lib/api/*.js ITSELF, so the
// route-golden/parity tests stay green with no boot line at all. This site is therefore pinned by
// tests/owner-presence-route.test.js ("boot: server/init/13.js …") so the half the router cannot see
// cannot go missing again. Both `register()`s are safe UNCONFIGURED (no deps are resolved at
// registration time: the runtime, the model, the registry reader and the core db are all lazy).
S.ownerPresenceApi = require('../../lib/api/owner-presence');
S.ownerPresenceApi.register();
S.promptProvenanceApi = require('../../lib/api/prompt-provenance');
S.promptProvenanceApi.register(); S.poolReplicasApi = require('../../lib/api/pool-replicas'); S.poolReplicasApi.register(); // Box DB copy: GET /api/pool/replicas — the coordinator's per-box replica freshness list (folded: this file is at its 1500-line cap)
require('../../lib/api/session-images').install({ saveImage: S._imageSaveRunner, readRawBody: S.readRawBody, hasLocalSession: (id) => S.sessions.has(id), sessionIdRe: SESSION_ID_RE, imagesDir: S.dbModule.DEFAULT_IMAGES_DIR, sessionImagesDir: S.dbModule.SESSION_IMAGES_DIR }); // The session image store + serve routes (configure + register)
require('../../lib/api/session-queue-send').install({ readRawBody: S.readRawBody, hasLocalSession: (id) => S.sessions.has(id), getSession: (id) => S.sessions.get(id) || null, sessionIdRe: SESSION_ID_RE, imagesDir: S.dbModule.DEFAULT_IMAGES_DIR, sendQueueItemToTerminal: terminalTail.sendQueueItemToTerminal }); // The one-trip remote Queue send, answered by the session's owner

// The box-side MEMBER front
// routes. Same shape as the clusters above — NEW surface, no legacy handleApi branch to delete, and
// the four auth rows (scope `sync` + peerControl, NOT loopbackOnly) live in lib/auth-rules.js. Each
// handler forwards verbatim to THIS host's loopback Memda (lib/memda-client.js).
//
// The shared population-data RECEIVER front is handed to both feeds here, but it is only
// CONFIGURED further down (after the hub-role/population caches and the runtime exist). That order is
// deliberate and safe: `require()` returns the one process-wide singleton object, and both feeds are
// only ever invoked by a REQUEST — which cannot happen before this boot pass finishes.
S.populationDataReceiver = require('../../lib/population-data-receiver');
S.memorySyncApi.configure({ readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse, storageBrand: S._controlSnapshot, populationReceiver: S.populationDataReceiver });
S.memorySyncApi.register();
// The conversation feed's seed page,
// store DDL and reads/writes run in the DB-owner worker — the same low-priority seam
// ackConversationChanges already uses — because the request zone forbids them on the main handle.
S.conversationSyncApi.configure({ dbModule: S.dbModule, readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse, runMutation: (action, args) => runCtm._runCtmDbWorkerOp('runDbMutation', { action, args }, { priority: 'low' }), storageBrand: S._controlSnapshot, populationReceiver: S.populationDataReceiver });
S.conversationSyncApi.register();

// Landing routes: probeLanding is the tracking runtime's single-flight cache, shared with the sweep.
// The options (and the publication-hold guard) are built in lib/landing/landing-api-boot.js.
S.landingApi.configure(require('../../lib/landing/landing-api-boot').landingApiConfigureOptions({ S, handleMemda, pactiveSession }));
S.landingApi.register();
// The program publication-hold routes (their own module), registered HERE beside the landing
// routes — the same boot position, and idempotent with tools/generate-route-golden.js's own register().
require('../../lib/program/publication-hold-init').registerRoutes({ S, handleMemda });
// The box-side bundle ingress
// cluster (missing / blobs / manifests). Same shape as the two clusters above — NEW surface, so no
// legacy handleApi branch exists to delete, and the three auth rows (admin + peerControl, NOT
// loopbackOnly) live in lib/auth-rules.js. The store itself is pure filesystem work under the data
// dir (lib/agent-bundle/store.js); the handlers only carry bytes and map its codes.
S.agentBundlesApi.configure({
  dataDir: require('../../lib/data-dir').getDataDir(),
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  errorSink: S.errorSink,
  // The GC's two injected seams — the box's own session table (a read) and the default sweep.
  sessionExists: (ctmSessionId) => !!S.dbModule.getSessionIdentity(ctmSessionId),
  // A manifest PUT materializes a NEW tree and moves the pointer, so it is also
  // the moment a session's previously-applied tree becomes alias-free — the live-set is merged into
  // the deps the route handler built (sessionExists + report) rather than replacing them.
  scheduleGc: (dataDir, deps) => S._mainDbCensus.runOutsideRequestZone(() => S.agentBundleGc.scheduleCollectGarbage(dataDir, { ...deps, liveTreeHexes: stateSync._liveAgentBundleTreeHexes })), // a request STARTS the sweep but never waits on it: its session-table reads must not run in the request zone
  // The Codex install-mode trigger. isPrimary is read per call (lib/ctm-boot-lifecycle.js), and a fault reaches the same error sink the GC uses.
  scheduleCodexInstall: (dataDir, deps) => S.agentBundleCodexInstall.scheduleBundleCodexInstall(dataDir, { ...deps, ...S._codexInstallDeps() }),
  // A 2xx manifest PUT is the moment the hub pointer moves, i.e. the moment a live
  // session that outlived its tree becomes drifted. Fire-and-forget, like the two schedulers above.
  onBundlePointerMoved: (peerInstanceId) => void stateSync._reconcileAgentBundleDrift({ trigger: 'manifest-put', peerInstanceId }),
});
S.agentBundlesApi.register();

// The pool
// + machine-self route cluster. Same shape as the two clusters above — NEW surface, no legacy
// handleApi branch to delete. lib/machine-pool.js's process singleton is the POOL STORE (its
// load() ran at boot, above); lib/machine-self.js is the machine-owned settings CACHE (loaded at
// boot too, so the manifest build below never reads the DB).
S.machinePoolApi = require('../../lib/api/machine-pool');
S.machineSelfStore = require('../../lib/machine-self');
S.machineSelfStore.configure({ db: S.dbModule });
// The
// target-owned hub role. lib/hub-role.js is the process-wide CACHE over the one-row hub_role table —
// loaded once at boot by apiDiagnostics2 (with the pool/machine-self loads) so the manifest build
// below never reads the DB. `selfInstanceId` is the same minted identity the manifest publishes, so
// the owner dashboard's "is this the local target?" decision and the registry rows agree.
S.hubRoleStore = require('../../lib/hub-role');
// The ACTUAL effect sample the
// preflight/commit and the lifecycle observe. It is a CLOSURE over caches this process already holds
// — no SQL, no network, no per-card read — and every dependency is read defensively: an unreadable
// one makes the whole answer `effectsUnknown: true`, never a known-safe alternative.
//
//   * activeViewers    — live viewer references the link module currently holds (listLinks());
//   * pendingRequests  — in-flight catalog requests plus BRIDGE purpose holds on those links. The
//                        mesh's own `ambient` hold is deliberately NOT counted: it is this machine
//                        talking to itself, and counting it would make a demotion drain forever;
//   * alternateHubs    — cached machine rows whose canonical hub block is configured, enabled and
//                        whose OWN observation says ready, read within the freshness bound (an
//                        absent/unknown/stale/desired-only block is never assumed good). Bounded to
//                        32 by the facade — never a full roster in a control payload;
//   * coordinatorBlockers — this box's OWN responsibilities (memory home / update writer) and its
//                        membership in the owner-pinned population assignment. lib/hub-role.js gates
//                        these on `!intent.enabled`: they block DEMOTION only, never promotion;
//   * populationAssignment — the copied assignment, accepted ONLY when this box holds a NON-EMPTY
//                        pool and the assignment names it EXACTLY. No pool means nothing can be
//                        verified: the assignment stays null and the sample is `effectsUnknown`.
//                        A malformed link record or counter is `effectsUnknown` too — a zero-filled
//                        default is never proof that nobody is watching.
function _hubRoleEffectsSnapshot() {
  let unknown = false;
  const self = (() => { try { return String(S.hubRoleStore.selfInstanceId() || ''); } catch { return ''; } })();

  let assignment = null;
  try {
    const population = S.populationConfiguration.currentPopulationConfiguration();
    const activePool = String(S.populationConfiguration.activePoolId() || '');
    if (!activePool) {
      unknown = true; // no pool to verify against: the assignment is NOT verified
    } else if (population && population.configured === true && population.assignment
      && String(population.assignment.poolId) === activePool) {
      assignment = population.assignment;
    } else if (population && population.configured === true && population.assignment) {
      unknown = true; // an assignment for a pool this box does not hold is not this box's population
    }
  } catch { unknown = true; }

  let activeViewers = 0;
  let pendingRequests = 0;
  try {
    const remoteLink = require('../../lib/remote-machine-link');
    if (typeof remoteLink.listLinks !== 'function' || typeof remoteLink.heldPurposes !== 'function') {
      throw new Error('link usage reader unavailable');
    }
    const links = remoteLink.listLinks();
    if (!Array.isArray(links)) throw new Error('link list is not an array');
    for (const link of links) {
      if (!link || typeof link !== 'object' || Array.isArray(link)) throw new Error('malformed link record');
      if (link.closed === true) continue;
      if (!link.viewers || typeof link.viewers.values !== 'function') throw new Error('link has no viewer map');
      for (const set of link.viewers.values()) {
        if (!set || typeof set.size !== 'number' || !Number.isFinite(set.size)) throw new Error('viewer set is not countable');
        activeViewers += set.size;
      }
      if (typeof link.catalogUsers !== 'number' || !Number.isFinite(link.catalogUsers) || link.catalogUsers < 0) {
        throw new Error('link has no catalog refcount');
      }
      pendingRequests += Math.trunc(link.catalogUsers);
      const purposes = remoteLink.heldPurposes(link);
      if (!Array.isArray(purposes) || purposes.some((name) => typeof name !== 'string')) throw new Error('held purposes are not a name list');
      if (purposes.includes('bridge')) pendingRequests += 1;
    }
  } catch { unknown = true; }

  // An "alternate hub" is a machine whose CANONICAL,
  // identity-verified hub block says it is a configured, enabled hub that OBSERVED itself ready — and
  // whose block this process read recently. The DESIRED `state: 'ready'` is what was ASKED for;
  // it is not evidence the box is currently serving, so it was the WRONG field to sample. The rows come
  // from the registry's own cached view (`listMachines({db})`, the same projection the Machines API
  // serves), never from a raw metadata table that may omit a newly published hub proof, and the
  // freshness bound is the hub-clock `ageMs` of that cached read. No per-card HTTP, no probe.
  let alternateHubs = [];
  try {
    const listed = S.machineRegistry && typeof S.machineRegistry.listMachines === 'function'
      ? S.machineRegistry.listMachines({ db: S.dbModule })
      : null;
    const rows = listed && Array.isArray(listed.machines) ? listed.machines : null;
    if (!rows) throw new Error('machine registry is unavailable');
    alternateHubs = rows.filter((row) => {
      const hub = row && row.hub;
      if (!hub || typeof hub !== 'object' || Array.isArray(hub)) return false;
      if (hub.configured !== true || hub.enabled !== true) return false;
      const observed = hub.observed;
      if (!observed || typeof observed !== 'object' || Array.isArray(observed)) return false;
      if (observed.ready !== true) return false; // the box's own OBSERVED readiness — never the desired state
      // A missing, non-integer, negative or future age (a clock the reader cannot trust) is STALE.
      const ageMs = hub.ageMs;
      if (typeof ageMs !== 'number' || !Number.isSafeInteger(ageMs) || ageMs < 0 || ageMs > 60000) return false;
      const id = String(row.instanceId || '');
      return !!id && id !== self;
    }).slice(0, 32).map((row) => ({ instanceId: String(row.instanceId || ''), label: String(row.displayName || '') }));
  } catch { unknown = true; }

  const coordinatorBlockers = [];
  try {
    const rows = S.hubRoleStore.currentMachineResponsibilities() || {};
    for (const name of ['memory-home', 'fleet-updates']) {
      const row = rows[name];
      if (row && self && row.assigneeInstanceId === self) {
        coordinatorBlockers.push({ name, assigneeInstanceId: self, revision: Number(row.revision) || 0 });
      }
    }
    if (assignment && Array.isArray(assignment.coordinatorIds) && assignment.coordinatorIds.includes(self)) {
      coordinatorBlockers.push({ name: 'population-root', assigneeInstanceId: self, revision: Number(assignment.revision) || 0 });
    }
  } catch { unknown = true; }

  return { activeViewers, pendingRequests, alternateHubs, coordinatorBlockers, effectsUnknown: unknown, populationAssignment: assignment };
}
S.hubRoleStore.configure({
  db: S.dbModule,
  selfInstanceId: () => {
    try { return String(require('../../lib/instance-identity-access').getCachedInstanceId() || ''); } catch { return ''; }
  },
  effects: _hubRoleEffectsSnapshot,
  // A role write is the ONLY event that can move the
  // durable operation, so it is what asks the lifecycle controller for a pass — and publishes the
  // SAFE, cached role view to connected clients. The controller is SINGLE-FLIGHT (one in-flight pass,
  // at most one coalesced follow-up), so `advance -> onChanged -> reconcileOnce` cannot spin a
  // provider-request loop.
  onChanged: () => {
    try {
      const lifecycle = S.hubRoleLifecycle;
      if (lifecycle && typeof lifecycle.reconcileOnce === 'function') {
        Promise.resolve(lifecycle.reconcileOnce()).catch(() => { /* reported by the next cadence tick */ });
      }
    } catch (error) {
      console.error('[hub-role] lifecycle reconcile not started:', (error && error.message) || error);
    }
    // An owner write
    // that moves this hub's role can move the coordinator roster, which is a SESSION-scope source — so
    // it asks for the catalog leg now instead of waiting up to one 15 s tick. Fire-and-forget.
    if (S.bootReach) S.bootReach.kick('role-changed');
    try {
      if (S.heartbeatToken && typeof S.heartbeatToken.broadcastSessionList === 'function') {
        S.heartbeatToken.broadcastSessionList(false, { reason: 'hub-role-changed' });
      }
    } catch { /* expected: a broadcast fault never fails the owner write */ }
  },
});
// The
// owner-pinned POPULATION ASSIGNMENT cache, beside the hub-role cache and behind the SAME closed owner
// action (`hubRoleStoreMutate` — no new db.js action). Loaded once at boot by apiDiagnostics2, below,
// so nothing on the request path awaits a read. `selfInstanceId` is the same minted identity the
// manifest publishes; `poolId` is read lazily from the pool file the boot kick above loads, and the
// known-root closure reads this box's own registered ENABLED ids (the facade adds self itself). That
// closure is an O(N) list.filter/map evaluated ONLY while an owner writes a configuration — it is a
// demand cost on the owner's write, not a background roster fanout, and nothing here polls the fleet.
// No root/control selection happens here: the assignment is a stored owner constant, and this wires
// no runtime consumer.
S.populationConfiguration = require('../../lib/population-configuration');
S.populationConfiguration.configure({
  db: S.dbModule,
  selfInstanceId: () => {
    try { return String(require('../../lib/instance-identity-access').getCachedInstanceId() || ''); } catch { return ''; }
  },
  poolId: () => {
    try { return String(require('../../lib/machine-pool').getMachinePool().poolId() || ''); } catch { return ''; }
  },
  knownMachineIds: () => {
    try {
      const rows = typeof S.dbModule.listMachineRows === 'function' ? (S.dbModule.listMachineRows() || []) : [];
      return rows
        .filter((row) => row && row.enabled !== false && Number(row.enabled) !== 0)
        .map((row) => String(row.instanceId || ''))
        .filter(Boolean);
    } catch {
      return []; // expected: a pre-boot registry resolves no roots — self is still allowed
    }
  },
  // A POPULATION configuration edit changes the
  // assignment a role's readiness is judged against, so it asks the SAME lifecycle controller for a
  // pass — the existing cadence, never a second timer. Nothing here touches the runtime's round
  // budget and nothing bootstraps a role: only an owner commit mints an operation.
  onChanged: () => {
    try {
      const lifecycle = S.hubRoleLifecycle;
      if (lifecycle && typeof lifecycle.reconcileOnce === 'function') {
        Promise.resolve(lifecycle.reconcileOnce()).catch(() => { /* the next cadence tick retries */ });
      }
    } catch (error) {
      console.error('[population] lifecycle reconcile not started:', (error && error.message) || error);
    }
    // A population/assignment write is the other readiness fact that
    // can widen the session scope, so it asks for the catalog leg now too. Fire-and-forget.
    if (S.bootReach) S.bootReach.kick('population-changed');
  },
});
// `_machinePoolReady` is that same promise, named: this kick is fire-and-forget (nothing on the
// request path may await a boot read), so a handler that MUTATES the pool — pair/remove —
// awaits it first and never races a load that is still in flight. A read-only handler does not.
S._machinePoolReady = apiDiagnostics2._loadMachinePoolState();
S.machinePoolApi.configure({
  db: S.dbModule,
  pool: require('../../lib/machine-pool').getMachinePool(),
  machineSelf: require('../../lib/machine-self'),
  // The boot load's promise, so a pool-MUTATING handler (pair/remove) can await it.
  ready: S._machinePoolReady,
  registry: S.machineRegistry,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  listenPort: S.PORT,
  openedMachineIds: () => S.hubBridgeMesh.openedMachineIds(), // pool: who opened each link (read at request time)
  // "then executionHost.publicOrigin if set": EXACTLY the origin lib/instance-manifest.js
  // publishes on executionHost.publicOrigin — read back from the builder rather than off
  // `serverConfig`.
  //
  // Why the builder and not the four names: server-config's seam (RAW_ENV_NAMES) does not carry
  // CTM_CANONICAL_PUBLIC_ORIGIN / CTM_STABLE_PUBLIC_ORIGIN / CTM_PUBLIC_ORIGIN / CTM_EXTERNAL_ORIGIN,
  // so every `serverConfig.<name>` read here was `undefined` and this fallback could NEVER fire —
  // a loopback- or tailnet-bound instance advertised only its LAN addresses, and selfUrls()
  // had nothing dialable to append. A roster push to a peer whose only dial URL was an
  // unbound LAN address would never arrive.
  // lib/instance-manifest-runtime.js spreads `process.env` first, so this reads the same values the
  // manifest publishes, through the sanctioned seam, with no new raw env member read here.
  publicOrigin: () => {
    try {
      const manifest = refreshSession._buildInstanceManifest(null, Math.floor((Date.now() - S._ctmStartTime) / 1000));
      return String((manifest && manifest.executionHost && manifest.executionHost.publicOrigin) || '');
    } catch {
      return ''; // expected: a failed manifest build just leaves self URLs LAN-only
    }
  },
  // The EFFECTIVE BOUND listeners — a candidate exists only where this
  // process really bound a TCP address. `S._listenerServers` rows ARE the table machine-pool reads
  // (`{ host, port, scheme, secure, path?, ingress? }`, spread from the listener config in
  // server/init/06.js — there is no nested `listener` field), so nothing is remapped: a row that is
  // not listening contributes nothing, and the port is the BOUND one (a configured-but-unbound
  // address is not a candidate, and a requested port-0 bind reports its real one).
  listeners: () => S._listenerServers
    .filter((row) => row && row.server && row.server.listening === true)
    .map((row) => {
      let boundPort = 0;
      try {
        const address = row.server.address();
        boundPort = address && typeof address === 'object' ? Number(address.port) || 0 : 0;
      } catch {
        boundPort = 0; // expected: a server closed between the check and the read binds nothing
      }
      return { ...row, port: boundPort };
    })
    .filter((row) => row.port > 0),
});
S.machinePoolApi.register();
// The hub-role route surface, beside the machine-self/pool cluster. Owner writes and the
// operation/responsibility reads are admin + loopbackOnly and NEVER peerControl (lib/auth-rules.js);
// the owner dashboard orchestrators resolve this box's own safe owner channel for a remote target.
S.hubRoleApi = require('../../lib/api/hub-role');
S.hubRoleApi.configure({
  dbModule: S.dbModule,
  hubRole: S.hubRoleStore,
  // The same cached facade the boot load populates, so the owner routes read the cache the
  // later population runtime will read — one source of truth, no second store read on the path.
  population: S.populationConfiguration,
  reconciler: require('../../lib/coordinator-switch-reconciler').tickOnce.snapshot, // coordinator switch status view (live progress)
  runOwnerAction: (action, args) => runCtm._runCtmDbWorkerOp('runDbMutation', { action, args }, { priority: 'low' }), // The facts route's conversation vector read (db-owner-client's proxy has no conversationSyncVector)
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  selfInstanceId: () => {
    try { return String(require('../../lib/instance-identity-access').getCachedInstanceId() || ''); } catch { return ''; }
  },
});
S.hubRoleApi.register();

// The AUTOMATIC MAIN MACHINE. Composition only — called by
// the four owner handlers (machine-pool ×2, hub-role ×2), never a timer, boot, sweep or peer call. Every
// view is a function read at call time; both writes re-check the owner principal themselves.
S.autoMainMachine = require('../../lib/auto-main-machine');
S.autoMainMachine.configure({
  population: S.populationConfiguration,
  hubRole: S.hubRoleStore,
  // Other known machines that are enabled hubs, via the control-safe registry view the Machines API renders.
  enabledHubIds: () => S.autoMainMachine.enabledHubIdsFromRuntime(S),
  // This machine's OWN hub role, from the same cached store the hub routes write — the "self
  // counts when selfHub.hub.enabled" half of the rule.
  selfHubEnabled: () => {
    try { return S.hubRoleStore.currentHubRole().enabled === true; } catch { return false; }
  },
  // The pool this box ACTUALLY holds (lazily, from the pool file) — the same accessor the population
  // runtime reads, never a membership list an assignment merely claims.
  poolMemberIds: () => {
    try { return require('../../lib/machine-pool').getMachinePool().members() || []; } catch { return []; }
  },
  // The one non-HTTP owner-channel orchestration (lib/api/hub-role.js#forwardOwnerRoute), shared with
  // the HTTP orchestrator so the forward rule is never re-derived here.
  forwardOwnerRoute: (...args) => S.hubRoleApi.forwardOwnerRoute(...args),
});

// The bounded population RUNTIME — the leaf-initiated interest/admission protocol —
// plus its production transport and its two wire routes. COMPOSITION ONLY: every dependency is
// injected here, because lib/population-runtime.js imports no DB, no role cache and no manifest (so
// no lib dependency cycle opens), and the runtime itself owns the bounds (≤2 roots, one round per
// 30 s of MONOTONIC time, a fixed 90 s lease).
//
// `allowAmbient` is the EXACT deployment signal the rest of the process already gates on
// (`S.INSTANCE_TAG === 'primary'`), never `serverConfig.role`: the deployment role says what this
// PROCESS is for, while the access-hub role is the target-owned hub_role row read through
// lib/hub-role.js. A dev instance — or a copied DB whose pool file belongs to somebody else — stays
// ambient-silent unless lib/population-ambient.js proves a dev opt-in whose IDs are all dev IDs.
S.populationRuntime = require('../../lib/population-runtime');
// The traffic counters are the process-wide STABLE singleton
// (`getProcessAccounting()`), never a per-boot instance: the interest transport, the status route and
// the c9 API metrics all read the SAME object, so a reader can never see two divergent versions of the
// same usage. It is never reset on a boot read or a reconfigure — only the test seam empties it.
S._populationTrafficAccounting = S._populationTrafficAccounting
  || require('../../lib/peer-traffic-accounting').getProcessAccounting();
// The registry lookup: the SAME control-safe cached list lib/api/hub-role.js reads (`listMachineRows`
// through the db module) — never a bare SQL read, and never the roster of a pool this box does not
// hold. A pre-boot/unknown id resolves no row, so the runtime does no work for it.
S.populationMachineRow = (machineInstanceId) => {
  try {
    const rows = typeof S.dbModule.listMachineRows === 'function' ? (S.dbModule.listMachineRows() || []) : [];
    const id = String(machineInstanceId || '');
    return rows.find((row) => String(row && row.instanceId) === id) || null;
  } catch {
    return null; // expected: an unreadable registry resolves no row (fail closed)
  }
};
S.populationSelfInstanceId = () => {
  try { return String(require('../../lib/instance-identity-access').getCachedInstanceId() || ''); } catch { return ''; }
};
S.populationTransport = S.populationRuntime.createInterestTransport({
  machineRow: (id) => S.populationMachineRow(id),
  // The SAME per-target credential builder every other peer call uses — the shared pool
  // secret for a pool member, the legacy env bearer for a box that never joined. Injected from here
  // because lib/remote-machine-create.js is required by modules this one already loads.
  peerHeadersFor: (id) => require('../../lib/remote-machine-create').buildPeerControlHeaders(process.env, { instanceId: id, plane: 'sync' }) || {},
  selfInstanceId: () => S.populationSelfInstanceId(),
  fetch: (url, init) => S.peerRowFetch(url, init), // The row-PINNED fetch — a row's LAN https url is self-signed, so plain global.fetch failed DEPTH_ZERO_SELF_SIGNED_CERT.
  accounting: S._populationTrafficAccounting,
});
S.populationRuntime.configure({
  // The SAME cached facade the owner routes read and the boot load populates (one source of truth).
  configuration: () => S.populationConfiguration.currentPopulationConfiguration(),
  selfInstanceId: () => S.populationSelfInstanceId(),
  // The pool this box ACTUALLY holds (lazily, from the pool file the `_machinePoolReady` kick above
  // loads) — never a pool id the assignment merely claims.
  poolId: () => { try { return String(require('../../lib/machine-pool').getMachinePool().poolId() || ''); } catch { return ''; } },
  role: () => S.hubRoleStore.currentHubRole(),
  machineRow: (id) => S.populationMachineRow(id),
  allowAmbient: (ctx) => require('../../lib/population-ambient').allowAmbient(S.INSTANCE_TAG, ctx, process.env),
  sendInterest: (targetId, body, options) => S.populationTransport.sendInterest(targetId, body, options),
  now: () => performance.now(),
  wallNow: () => Date.now(),
  // The admission seam
  // that fires on every admission change (lib/population-runtime.js `_notify`) must be wired here —
  // otherwise a box admitted by its own interest round widens the session scope and nothing
  // acts on it until the next tick. bootReach diffs the id set and kicks only on a genuinely NEW id
  // (a lease renewal or a shrink never kicks).
  onAdmissionsChanged: (ids) => { if (S.bootReach) S.bootReach.admissionsChanged(ids); },
  // The
  // member's ROSTER SYNC rides the existing 30 s interest round — the runtime calls this hook once
  // AFTER each round, so no new timer is started and an interest never waits on a directory read. The
  // sync itself decides whether anything is due (and does nothing at all on the primary).
  rosterTick: () => S.populationRosterSync.tick(),
});
// The roster sync singleton — a member re-announces
// its OWN record (with its `rev`) to the LIVE `assignment.coordinatorIds[0]` and reads that machine's
// directory back, conditional on the ETag it last saw, at most once every 5 minutes. COMPOSITION
// ONLY: the self record comes from lib/api/machine-pool.js (`selfRecordNow`, the one owner of the
// self facts), the per-target credential from the SAME builder every peer call uses, the row writer
// from the owner db proxy + the pool store, and the authority is the live configuration facade the
// interest round already reads — never a machine name and never "the hub that dialled me".
S.populationRosterSync = require('../../lib/population-roster-sync');
S.populationRosterSync.configure({
  selfRecord: () => S.machinePoolApi.selfRecordNow(),
  peerHeaders: (id) => require('../../lib/remote-machine-create').buildPeerControlHeaders(process.env, { instanceId: id, plane: 'sync' }) || {},
  db: S.dbModule,
  pool: () => require('../../lib/machine-pool').getMachinePool(),
  noteRegistryChanged: () => {
    const registry = S.machineRegistry;
    if (registry && typeof registry.noteRegistryChanged === 'function') registry.noteRegistryChanged();
  },
  now: () => performance.now(),
});
S.populationApi = require('../../lib/api/population');
S.populationApi.configure({
  runtime: S.populationRuntime,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  traffic: () => S._populationTrafficAccounting.snapshot(),
});
S.populationApi.register();
// The read-through authenticates a peer against
// the registry rows (`knownEnabledPoolSource`) and dials from them (`dialCandidates`), and the registry
// answers rows only when it is handed the db. Without this facade every peer read — link or HTTP — is
// refused `population_read_source_unknown`.
require('../../lib/population-readthrough').configure({
  machineRegistry: { listMachines: () => S.machineRegistry.listMachines({ db: S.dbModule }) },
});
// The shared population-data
// RECEIVER front, configured LAST among the population cluster so every source it resolves is the
// SAME cached facade the owner routes and the runtime read — one source of truth per call, no store
// read on a request thread, no new action/route/auth row/census entry, no timer and no election.
//
// This is a COMPOSITION step only: it starts no work and changes no readiness. `db` is the owner
// proxy (`hubRoleStoreMutate`, the same closed action lib/population-origin-binding.js uses);
// `runtime` is the module handle, so `snapshot()`/`isAdmittedPeer()` are read fresh at each call.
S.populationDataReceiver.configure({
  db: S.dbModule,
  configuration: () => S.populationConfiguration.currentPopulationConfiguration(),
  poolId: () => S.populationConfiguration.activePoolId(),
  selfInstanceId: () => S.populationSelfInstanceId(),
  role: () => S.hubRoleStore.currentHubRole(),
  responsibilities: () => S.hubRoleStore.currentMachineResponsibilities(),
  runtime: () => S.populationRuntime,
});
// The ACTUAL population-data PRODUCER — lib/population-data.js — which the
// role lifecycle's `readDataReadiness` below and the hosted sync worker's cadence both read. It holds
// its OWN lazy defaults for the configuration/runtime/hubRole/originBinding facades, so only the
// environment it cannot require for itself is injected here: the owner db proxy, the local Memda
// client, this box's storage brand, the EXISTING per-target peer credential builder and `fetch`.
// COMPOSITION ONLY: no timer starts here (`start()` is the hosted worker's call) and no readiness is
// asserted — a configured-but-not-caught-up producer still answers `ready:false`.
S.populationData = require('../../lib/population-data');
S.populationData.configure({
  db: S.dbModule,
  runOwnerAction: (action, args) => runCtm._runCtmDbWorkerOp('runDbMutation', { action, args }, { priority: 'low' }), // The conversation ops live only in db.js's DB_OWNER_MUTATION_ACTIONS, so the owner proxy cannot serve them
  memda: () => require('../../lib/memda-client'),
  storageBrand: S._controlSnapshot,
  peerHeadersFor: (instanceId) => require('../../lib/remote-machine-create').buildPeerControlHeaders(process.env, { instanceId, plane: 'sync' }) || {},
  fetchImpl: (url, init) => S.peerRowFetch(url, init), // row-PINNED: a LAN https row is self-signed
});
// The ACTUAL linear-HISTORY driver — lib/population-history.js
// — the other half of "this box holds the fleet's data". COMPOSITION ONLY: no timer starts here (the
// hosted sync worker's EXISTING cadence is its only tick) and no readiness is asserted. Every facade it
// cannot require for itself is injected from here (the same cached/injected dependencies the native
// producer receives), including the EXISTING per-target peer credential builder and `fetch`.
//
// No strict transcript seeder
// is injected any more — the raw-file job the driver used to run beside its seed page is REMOVED, so
// there is no strict-seeder seam to fill.
S.populationHistory = require('../../lib/population-history');
S.populationHistory.configure({
  db: S.dbModule,
  runtime: S.populationRuntime,
  configuration: S.populationConfiguration,
  hubRole: S.hubRoleStore,
  selfInstanceId: () => S.populationSelfInstanceId(),
  machineRegistry: S.machineRegistry,
  storageBrand: S._controlSnapshot,
  fetchImpl: (url, init) => S.peerRowFetch(url, init), // row-PINNED: a LAN https row is self-signed
  peerHeadersFor: (instanceId) => require('../../lib/remote-machine-create').buildPeerControlHeaders(process.env, { instanceId, plane: 'sync' }) || {},
});
// The ONE pure readiness getter over BOTH producer
// snapshots. It is PURE CACHED state — no DB, no network, no timer, no clock of its own — and it is
// the single source the lifecycle's readiness proof, the manifest's `hub.data` block and the machine
// rows all read, so the three can never disagree.
S.populationDataReadiness = () => require('../../lib/population-data-health').combineNativeAndHistory(
  S.populationData && typeof S.populationData.snapshot === 'function' ? S.populationData.snapshot() : null,
  S.populationHistory && typeof S.populationHistory.snapshot === 'function' ? S.populationHistory.snapshot() : null,
);
// The linear-history WIRE surface — ONE closed endpoint
// (`POST /api/population/history`, auth row in lib/auth-rules.js). COMPOSITION ONLY: the handler
// proves the caller independently (authenticated peer id + this box's CURRENT pool secret + a known,
// enabled, registered source) and every POPULATION decision is the receiver's, taken before a body
// byte. Nothing here can receive before the boot ladder has configured the real facades above.
S.populationHistoryApi = require('../../lib/api/population-history');
S.populationHistoryApi.configure({
  db: S.dbModule,
  populationReceiver: S.populationDataReceiver,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  storageBrand: S._controlSnapshot,
  historyProducer: S.populationHistory,
  selfInstanceId: () => S.populationSelfInstanceId(),
  pool: () => require('../../lib/machine-pool').getMachinePool(),
  machineRegistry: S.machineRegistry,
});
S.populationHistoryApi.register();
// The hub-role LIFECYCLE controller —
// the ONE runtime that moves a durable promoting/degraded/draining operation forward and publishes
// the narrow readiness snapshot. COMPOSITION ONLY: every dependency is an injected lazy closure, so
// lib/hub-role-lifecycle.js imports no DB, no role cache and no manifest, and nothing here starts a
// timer (the hosted sync worker's EXISTING cadence drives it — server/parts/47-refresh-session.js).
S.hubRoleLifecycle = require('../../lib/hub-role-lifecycle');
S.hubRoleLifecycle.configure({
  // The same cached facades the owner routes and the population runtime read: one source of truth.
  hubRole: () => S.hubRoleStore,
  population: () => S.populationConfiguration,
  runtime: () => S.populationRuntime,
  remoteLink: () => require('../../lib/remote-machine-link'),
  // Demotion releases ONLY this box's ambient mesh holds (a disabled role admits nobody, so the mesh's
  // desired set is naturally empty). It never closes a link and never touches a viewer/catalog hold.
  releaseAmbient: () => require('../../lib/hub-bridge-mesh').reconcile(),
  sampleEffects: () => S.hubRoleStore.effectsSnapshot(),
  // The ACTUAL data readiness — the COMBINED
  // answer over BOTH producers (lib/population-data.js AND lib/population-history.js), read through
  // `S.populationDataReadiness()` above. It is PURE cached state: no DB, no network, no clock of its
  // own, and nothing here starts work. The `ready`/`reason` are taken VERBATIM — never a generic `true`,
  // never "the runtime ACKed, so data is ready", and never one producer standing in for the other. An
  // unreadable/malformed getter fails closed to the same not-ready state.
  //
  // The lifecycle's own closed readiness vocabulary has ONE catch-up token (`data_catching_up`), so the
  // combiner's two half-specific catch-up reasons are mapped onto it rather than flattened to
  // `data_setup_required`: a configured-but-caught-up-half is a CATCH-UP, and reporting it as "setup
  // required" would send the owner to the wrong remedy.
  readDataReadiness: () => {
    try {
      const combined = typeof S.populationDataReadiness === 'function'
        ? S.populationDataReadiness()
        : null;
      if (!combined || typeof combined !== 'object' || combined.ready !== true) {
        const raw = String((combined && combined.reason) || '');
        const catchingUp = raw === 'native_catching_up' || raw === 'history_catching_up' || raw === 'catching_up';
        return { ready: false, reason: catchingUp ? 'data_catching_up' : 'data_setup_required' };
      }
      return { ready: true, reason: 'ready' };
    } catch {
      return { ready: false, reason: 'data_setup_required' };
    }
  },
  wallNow: () => Date.now(),
});
// Start ONLY after the boot ladder's machine-pool read SETTLES, so no ambient round can begin before
// the pool file and the identity caches are loaded. A rejected ready-promise is SURFACED here rather
// than becoming an unhandled rejection; either way a dev/copied DB stays ambient-silent above.
Promise.resolve(S._machinePoolReady).then(
  () => {
    try { S.populationRuntime.start(); } catch (error) {
      console.error('[population] runtime start failed:', (error && error.message) || error);
    }
    // The pool-uplink readers + dialer — lib/pool-uplink-boot.js.
    try { require('../../lib/pool-uplink-boot').startPoolUplinkAtBoot(S, { refreshSession, reachApi }); } catch (error) { console.error('[pool-uplink] start failed:', (error && error.message) || error); } try { require('../../lib/box-replica-client').startBoxReplicaFromBoot(S); } catch (error) { console.error('[box-replica] start failed:', (error && error.message) || error); } // Start the box-side replica pass scheduler — lib/box-replica-client.js spawns a worker_threads Worker (off the main thread), gated on MEMDA_BOX_DB_REPLICA !== '0' AND this box being a pool member whose coordinator is not itself. Started here, after `_machinePoolReady` settles, so the population assignment and machine pool are loaded; folded onto the pool-uplink line rather than its own because server/init/13.js sits at the 1500-line file-size cap.
  },
  (error) => { console.error('[population] machine-pool boot read failed:', (error && error.message) || error); },
);

// The reach identity's
// display name is the SAME canonical manifest build the machine pool, the hub bridge and /api/instance
// publish — not lib/api/reach.js's own bare `buildInstanceManifest({ machineSelf })`, which has no
// `HOSTNAME` to fall back on (a systemd/launchd box's raw env carries none) and would advertise the
// literal "Local CTM" to every peer. Only the NAME is taken from here.
// The owner channel's `direct` dial presents the ONE peer-credential
// builder. It is injected here, at boot, because a require inside lib/owner-machine-channel.js would
// close a module cycle (remote-machine-create -> ... -> lib/api/hub-role.js -> owner-machine-channel).
require('../../lib/owner-machine-channel').configure({
  buildPeerControlHeaders: require('../../lib/remote-machine-create').buildPeerControlHeaders,
});
// The off-LAN PATH LAYER — ONE
// install per process, no flag. It races a signed byte tunnel through a relay-reachable member against
// the pinned direct LAN connect (lib/peer-transport.js `setTunnelDialer`); with no PROVEN via — the
// normal home-LAN case — every dial stays exactly today's single pinned connect. Install only: the
// layer is built lazily inside lib/peer-path-boot.js, and nothing runs until a dial asks it.
try { require('../../lib/peer-path-boot').installPeerPath(S); } catch (error) { console.error('[peer-path] install failed:', (error && error.message) || error); }
// A pool-uplink attach is verified by the SAME pool-token check the sync wall uses,
// injected here so lib/reach-links.js (inside the DB module's import closure) never requires auth-context.
require('../../lib/reach-links').configurePoolTokenVerifier(require('../../lib/auth-context').resolveSyncPeerToken);
const reachApi = require('../../lib/api/reach');
reachApi.boot({
  getHttpServer: () => S._listenerServers.map((listener) => listener.server), getAppServer: () => S._reachAppServer || null,
  // boot() forwards options.deps into configure() (lib/api/reach.js boot()'s `options.deps` line);
  // every other dep stays null and keeps its existing lazy default.
  deps: {
    fetchImpl: (url, init) => S.peerRowFetch(url, init), // The handover legs dial a row url; a LAN https row is self-signed, so the row-PINNED fetch (not meshFetch)
    selfIdentity: () => {
      const fallback = reachApi._defaultSelfIdentity(); // The reach instance id is unchanged
      let name = '';
      try {
        const m = refreshSession._buildInstanceManifest(null, Math.floor((Date.now() - S._ctmStartTime) / 1000));
        name = String((m && m.executionHost && m.executionHost.displayName) || '');
      } catch { /* expected: a failed canonical build keeps the fallback name, never a 500 */ }
      return { instanceId: fallback.instanceId, displayName: name || fallback.displayName };
    },
  },
}); try { require('../../lib/api/box-replica').boot({}); } catch (error) { console.error('[box-replica-receiver] boot failed:', (error && error.message) || error); } // Register the coordinator's four `/api/pool/replica/v1/*` receive routes (lib/api/box-replica.js) — the box half of the replica pass, peer-authenticated like the reach links table just above. boot() registers nothing (a 404, like an absent route) unless MEMDA_BOX_DB_REPLICA !== '0'; the worker thread that runs the receiver core spawns on the first dial, not here. FOLDED onto the reach boot's closing line rather than its own because server/init/13.js sits on the 1500-line file-size cap (tools/file-size-lint.js).
// The
// box <-> hub request lane over the hub-dialed CONTROL WebSocket. Wiring only — no logic.
//
//   lib/hub-bridge.js      HUB side: the request dispatcher the CONTROL link routes into, the op
//                          registry, the ownership check and the bounds.
//   lib/hub-bridge-box.js  BOX side: the registry of hub sockets (from `hub-bridge-hello`) and the
//                          pending-rid table `call()` resolves against.
//   lib/hub-bridge-ops.js  HUB ops: `session.read`; `fs.read`/`fs.list`/`exec`.
//   lib/hub-bridge-access.js  the grants, the trust file, pending asks and the audit log.
//   lib/ws/hub-bridge.js   the two WS frame types the box receives ('hub-bridge-hello'/'response').
//   lib/api/hub-bridge.js  the box's loopback HTTP surface (status/call).
//
// `selfIdentity` reads EXACTLY the id/display name the instance manifest publishes (same builder the
// machine-pool self URLs read), so the hello names the machine a hub browser already shows.
S.hubBridge = require('../../lib/hub-bridge'); try { require('../../lib/api/pool-replica-sessions').register({ getDb: () => (!S.dbModule ? null : typeof S.dbModule.getDomainDb === 'function' ? S.dbModule.getDomainDb('core') : S.dbModule.getDb()) }); } catch (error) { console.error('[pool-replica-sessions] register failed:', (error && error.message) || error); } // GET /api/pool/replica-sessions/:box_uuid/:session_id reads a box session page from the coordinator's replica (404 while MEMDA_BOX_DB_REPLICA is '0'); folded here because this file sits on the 1500-line cap.
S.hubBridgeBox = require('../../lib/hub-bridge-box');
S.hubBridgeOps = require('../../lib/hub-bridge-ops');
S.hubBridgeAccess = require('../../lib/hub-bridge-access');
// The trusted-pool MESH links — the
// CONTROL links this machine keeps open to every pool member it trusts ('always'), so any trusted
// member can serve any other with no new listener. Reconciled at boot, every 30 s, and right after a
// trust write (lib/api/hub-bridge.js's `reconcile` dep).
S.hubBridgeMesh = require('../../lib/hub-bridge-mesh');
// The hub-side MCP clients the `mcp.*` ops drive — one per allowlisted server,
// created lazily and closed on idle or at shutdown (closeAll() below).
S.hubBridgeMcp = require('../../lib/hub-bridge-mcp');
S.wsHubBridgeApi = require('../../lib/ws/hub-bridge');
S.apiHubBridgeApi = require('../../lib/api/hub-bridge');
// The mirror's
// own loopback caller-verify route (`POST /api/landing/caller-verify`).
S.apiLandingCallerApi = require('../../lib/api/landing-caller');
// The BOX-side
// driver behind POST /api/hub-bridge/put — CTM reads the source file, chunks it through the SAME
// call() lane and confines the source to the caller session's own cwd/worktree.
S.hubBridgePut = require('../../lib/hub-bridge-put');
// The SAME ownership resolver the relay uses (lib/remote-machine-catalog.js's union read),
// already wired by `remoteMachineCatalog.configureProduction(...)` above. Shared by the dispatcher's
// caller check and by the `session.read` target check.
S.getMirrorSessionMachine = (ctmSessionId) => S.remoteMachineCatalog.getMirrorSessionMachine(ctmSessionId);
// The
// access decision (grants + the per-machine trust file), the pending ask fan-out and the audit sink.
// ALL of it lives on THIS machine's data dir (`getDataDir()/hub-bridge-trust.json` /
// `hub-bridge-audit.jsonl`), because the trust policy is set on the machine that does the work.
S.hubBridgeAccess.configure({
  now: () => Date.now(),
  dataDir: require('../../lib/data-dir').getDataDir(),
  broadcast: (frame) => waitState.broadcastToAll(frame),
  // This machine counts as a member of its own pool
  // under the `pool` value; read lazily per decision, so the `S.hubBridge.configure(...)` below is fine.
  selfInstanceId: () => S.hubBridge.selfIdentity().instanceId,
});
S.hubBridge.configure({
  // Memoized for 30 s — the same contract/interval as `selfName` (03.js:418-432).
  selfIdentity: createSelfIdentityMemo({
    build: () => {
      if (!require('../../lib/machine-self').isLoaded()) throw new Error('machine-self not loaded yet'); // self-name-fix: an uncached throw -> empty identity, never a hostname id
      const manifest = refreshSession._buildInstanceManifest(null, Math.floor((Date.now() - S._ctmStartTime) / 1000));
      return {
        instanceId: String((manifest && manifest.instanceId) || ''),
        displayName: String((manifest && manifest.executionHost && manifest.executionHost.displayName) || ''),
      };
    },
  }),
  getMirrorSessionMachine: S.getMirrorSessionMachine,
  now: () => Date.now(),
  // The two access seams handleRequest consults — `decide` before a gated op (tier !== 'none'),
  // `audit` after every executed op (tier-'none' ones included). No `decide` dep would fail CLOSED,
  // so wiring it here is what makes the read/exec ops reachable at all.
  decide: (request) => S.hubBridgeAccess.decide(request),
  audit: (entry) => S.hubBridgeAccess.audit(entry),
  // The ONE bounded catalog refresh a missed caller-session check may do
  // before refusing — the caller session may simply be newer than this hub's copy of that machine's
  // session list (the catalog's own live read; it never throws, it returns `{ok:false}`).
  refreshMachineCatalog: (machineInstanceId) => S.remoteMachineCatalog.fetchCatalog(machineInstanceId, undefined, { trigger: 'bridge' }),
});
// The hub-side READ ops a box asks for over the lane. `readSessionContext` IS the
// same off-thread runner `/api/ctm/session-memory/context` uses, so a REMOTE caller never makes the
// hub's main loop run the multi-scan + JSON.parse context read. No `computeSync` is passed on
// purpose: the read-pool-disabled last resort would run that read on the main loop, so a pool
// outage degrades to the named `session_read_unavailable` instead.
S.hubBridgeOps.registerSessionOps(S.hubBridge, {
  getMirrorSessionMachine: S.getMirrorSessionMachine,
  readSessionContext: (args) => scheduleRecent._runCtmSessionMemoryOffThread('ctmSessionMemoryContext', args),
});
// The six program ops, only with CTM_PROGRAM_POOL on. Flag off = unregistered, so
// a peer gets op_unknown.
// `program.join` / `program.release` are OURS — the member half.
// `program.deliver` / `program.notice` (member: the home's carry for one of its lanes
// here, and a plain notice) and `program.call` (home: a TL on another machine forwarding one of its
// program routes).
// `program.claims_digest` is the last op to gain a handler — the HOME's half of the
// reconciler (the member digests its claims; this machine answers per ticket). All six are now handled.
// `getSession` is this process's own reader (server-state) and IS the liveness verdict asked for;
// `mutate` is the same owner surface the report door writes through (lib/api/programs.js#programMutate)
// — one writer, never a second store; `dispatchInternal` is the home-side route runner (never a route).
if (require('../../lib/program/pool-flag').programPoolEnabled()) {
  require('../../lib/program/peer-transport').registerProgramOps(S.hubBridge, {
    handlers: require('../../lib/program/peer-handlers').createProgramPeerHandlers({
      dbModule: S.dbModule,
      mutate: (op, args) => (typeof S.dbModule.programStoreMutate === 'function'
        ? S.dbModule.programStoreMutate(op, args)
        : S.dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args])),
      getSession: (id) => S.getSession(id),
      dispatchInternal: (args) => require('../../lib/api/programs').dispatchInternal(args),
      closeSession: (ws, msg, opts) => require('../parts/39-handle-kill').handleKillAsync(ws, msg, opts), // Forward the caller's static source label (lib/session-group-peer.js: peer-session-group-close)
      // The box's own readers and launch seams, composed in ONE server-scope module (`server/lane-peer-deps.js`) — the only place allowed to reach lib/api/** and lib/program/** at once. This split entry is at its 1,500-line cap, so the composition lives there.
      ...require('../lane-peer-deps').buildLanePeerDeps({ S, path, runCtm, recentSession }),
      now: () => Date.now(),
    }),
  });
}
S.sessionGroupSync = require('../../lib/session-group-sync').configureFromServerState(S);
// The HOST ops — `fs.read` / `fs.list` (tier read) and `exec` (tier exec). Kept separate
// from the session ops so a machine that serves reads only never advertises exec-capable ops.
//
// The IN-PROCESS
// reader table behind `machine.diagnostics`. Every reader reads `S` AT CALL TIME and is null-safe, so a
// source that is not composed yet reads as null rather than throwing; anything that DOES throw (or
// hangs past the op's 2 s per-section deadline) is that section's own `{ok:false, code}` and never
// blinds the others. NO reader shells out, takes a path/URL/command, or is reachable with an argument.
// The host-suspend-watch records and reports
// the box-keep-awake state through an injected reader, so the watch module needs no static edge to it.
require('../../lib/host-suspend-watch').setKeepAwakeReader(() => require('../../lib/box-keep-awake').state());
S.hubBridgeOps.registerHostOps(S.hubBridge, {
  diagnostics: {
    // This process. `bootSha` is the SAME value /api/services/status reports as `boot_sha` (`S._bootBuildSha`), omitted when unknown — never a fabricated 'unknown' to compare against a commit.
    process: () => {
      const bootSha = String(S._bootBuildSha || '');
      const startedAt = Number(S._ctmStartTime) || Date.now();
      // The SAME incarnation + host boot the hellos carry, so a machine read over the machine plane can tell a reboot from an unannounced restart too.
      const { INCARNATION, hostBootAt } = require('../../lib/process-incarnation');
      return {
        pid: process.pid,
        uptimeS: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
        node: process.version,
        ...(bootSha ? { bootSha } : {}),
        rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)), incarnation: INCARNATION, hostBootAt: hostBootAt(),
      };
    },
    population: () => (S.populationRuntime && typeof S.populationRuntime.snapshot === 'function'
      ? S.populationRuntime.snapshot()
      : null),
    // The SAME two snapshots the /api/population/status `upload` block publishes, so the
    // last own-origin upload tick can be read from another machine without an HTTP hop.
    upload: () => ({
      history: S.populationHistory && typeof S.populationHistory.snapshot === 'function' ? S.populationHistory.snapshot() : null,
      native: S.populationData && typeof S.populationData.snapshot === 'function' ? S.populationData.snapshot() : null,
    }),
    hubBridge: () => (S.hubBridgeBox && typeof S.hubBridgeBox.status === 'function' ? S.hubBridgeBox.status() : null),
    // The registry rows, read through the SAME cached facade lib/population-readthrough.js uses
    // (`listMachines({ db })`), projected to the four named fields.
    machines: () => {
      const listed = S.machineRegistry.listMachines({ db: S.dbModule });
      const rows = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.machines) ? listed.machines : []);
      return rows.map((row) => ({
        instanceId: String((row && row.instanceId) || ''),
        displayName: String((row && row.displayName) || ''),
        health: String((row && row.health) || ''),
        lastSeenAt: Number((row && row.lastSeenAt) || 0) || 0,
      }));
    },
    // The local Memda's own status, over the EXISTING authenticated client, with the same 2 s
    // budget the op enforces — so a hung Memda is one failed section, never a hung diagnostics read.
    memda: async () => {
      const response = await require('../../lib/memda-client').requestJson('/api/memda/status', {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      });
      return { status: Number((response && response.status) || 0) || 0, data: (response && response.json) || null };
    },
    // The small owner-presence block — `enabled`, the model's own counters,
    // the number of surfaces this machine currently holds, and the model's one-line summary. NO
    // surface ids of other machines and no prompt text: a caller that needs the full rows
    // uses the `presence.read` op / the route, which carries the same advisory data. Pure in-memory
    // (the tracker is the singleton), so this reader opens no socket and no file.
    ownerPresence: () => {
      const runtime = require('../../lib/owner-presence-runtime');
      const view = runtime.view();
      return {
        enabled: runtime.enabled(),
        stats: runtime.getOwnerPresence().stats(),
        surfaces: Array.isArray(view && view.surfaces) ? view.surfaces.length : 0,
        activeSummary: view ? view.summary : null,
      };
    },
    // The self-restart
    // watchdog's own snapshot() — read AT CALL TIME from S (server/init/06.js installs it once the
    // first non-ingress listener is listening). A machine with the watchdog off answers the fixed
    // `{enabled:false, mode:'off'}` shape rather than null, so a peer always reads a well-formed block.
    // The block also carries the agent escalation's snapshot (launch rows with
    // model/routeId/pickSource and the `agent_suppressed` reasons, lib/self-restart-agent.js).
    selfRestart: () => (S._selfRestartWatchdog
      ? { ...S._selfRestartWatchdog.snapshot(), agent: S._selfRestartAgent ? S._selfRestartAgent.snapshot() : null }
      : { enabled: false, mode: 'off' }),
    // The 24 h host-sleep
    // census — suspends/asleepMs/longestMs plus the box-keep-awake state, folded from
    // lib/host-suspend-watch.js's events file (its own 2 s section budget covers the bounded read).
    hostSleep24h: () => require('../../lib/host-suspend-watch').hostSleep24h(),
  },
});
S.hubBridgeOps.registerRelayOps(S.hubBridge, {});
// `phone_access.pending` /
// `phone_access.decide`, tier none + machineScoped (signed caller + owner veto; lib/phone-access.js).
require('../../lib/phone-access').registerBridgeOps(S.hubBridge, {});
// The MCP passthrough ops — `mcp.list` / `mcp.call` (tier browser).
// lib/hub-bridge-mcp.js owns the frozen allowlist (the Memda gateway's Playwright server over
// Streamable HTTP, and chrome-devtools-mcp --autoConnect over stdio) and the one-connected-client-
// per-server lifecycle; it is closed by hubBridgeMcp.closeAll() at shutdown.
S.hubBridgeOps.registerMcpOps(S.hubBridge, {});
S.hubBridgeBox.configure({
  // How many OTHER machines share this pool — `rosterMembers()` includes self, so self is
  // subtracted. Still REPORTED on status(); Memda no longer gates the `hub_*` tools on it (the
  // per-session creator-hub record or `role` decides), so nothing reads it to hide anything.
  poolMemberCount: () => {
    try {
      const self = S.hubBridge.selfIdentity().instanceId;
      const members = S.machinePoolApi.rosterMembers() || [];
      return members.filter((row) => String(row.instanceId || '') && String(row.instanceId) !== self).length;
    } catch {
      return 0; // expected: an unready roster reports "no other members" (still a valid count)
    }
  },
  // The box's own identity, for status().self — the same values the hello names.
  selfIdentity: () => S.hubBridge.selfIdentity(),
  // The authenticated creator hub of a session, written before it spawned
  // (lib/ws/terminal-attach.js) — the default target for a `machine`-less call.
  sessionHubRecord: (id) => require('../../lib/agent-bundle/store').sessionHubRecord(require('../../lib/data-dir').getDataDir(), id),
  // The LOCAL-ORIGIN lane. On
  // a machine that DIALS pool members (a hub), a `machine` naming one of its own enabled registry
  // rows runs the relay op locally instead of refusing with `no hub control link`.
  //   localMembers — this machine's registry rows (lib/remote-machine-catalog.js `machineRows`).
  localMembers: () => S.remoteMachineCatalog.machineRows(),
  //   localSession — proof the caller lives on this machine (its own core-db session row
  //   a brand-new live tab's in-flight row write is awaited, never polled).
  localSession: S.hubBridgeBox.createLocalSessionProof({
    getStartupTask: (id) => S.dbModule.getStartupTask(id),
    liveSession: (id) => S.getSession(id),
  }),
  //   runLocalOp — the SAME owner-run primitive the relay route uses on a target (lib/hub-bridge.js).
  runLocalOp: (...a) => S.hubBridge.runLocalOp(...a),
  // The verifier the box's ext-caller gate re-runs at send time
  // (lib/hub-bridge-ext-gate.js `gateBoxExtCaller`). Read LAZILY, like the /api/landing/caller-verify
  // verifier above: the sessions dep bag is assigned later in boot (lib/api/sessions/init/01.js
  // `S._deps = null`), so the thunk reads it on every call and no bag fails closed (`unreadable`).
  extCallerVerify: (input) => require('../../lib/landing/ext-caller')
    .verifyExtCaller(require('../../lib/api/sessions/state')._deps || {}, input),
});
S.wsHubBridgeApi.configure({ noteHello: S.hubBridgeBox.noteHello, noteResponse: S.hubBridgeBox.noteResponse, noteHubRestarting: S.hubBridgeBox.noteHubRestarting });
S.wsHubBridgeApi.register();
// The box-side `put` driver, built ONCE here and shared by every request. `call`
// is the box lane itself; `getStartupTask` is the session's own core-db row, whose cwd/worktree_path
// ARE the source roots (bad/unresolvable values are simply skipped by the driver).
S.hubBridgePutDriver = S.hubBridgePut.createPutFileDriver({
  call: (options) => S.hubBridgeBox.call(options),
  getStartupTask: (id) => S.dbModule.getStartupTask(id),
});
// The ONE caller-side lane hub-ask registry the /call observer below feeds and the pending-grants route + board lane row read. resolveLane reads the program store per call (a caller that is not a program TL records nothing); the pending-grant summary is maintained by the committed grant writes themselves (lib/program/pending-grant-summary.js#track), so there is nothing to invalidate here — the route and board lane row read this registry live and the summary never needs a rebuild. Inline requires, the file's own style, because it is at its line cap.
S.laneHubAsks = require('../../lib/program/lane-hub-asks');
S.laneHubAsks.configureLaneHubAsks({
  resolveLane: (id) => S.laneHubAsks.resolveLaneForSession({ dbModule: S.dbModule }, id),
});
S.apiHubBridgeApi.configure({
  // The route reads `?session=` and passes it through; the box resolves the record.
  status: (options) => S.hubBridgeBox.status(options),
  call: (options) => S.hubBridgeBox.call(options),
  put: (options) => S.hubBridgePutDriver.putFile(options),
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  // The hub-side admin routes (grants/pending/trust/audit) are thin readers of this singleton.
  access: S.hubBridgeAccess,
  // A successful PUT /api/hub-bridge/trust re-reconciles the mesh immediately — the
  // desired set is exactly "the members whose trust is 'always'", so a trust write is its trigger.
  reconcile: () => S.hubBridgeMesh.reconcile(),
  // The on-demand lane's own owner proxy — the SAME db module the rest of the
  // bridge cluster uses, so its cached machine rows come from one source of truth.
  db: S.dbModule,
  // Record every /call outcome on the registry above; its `true` answer (a program lane's ask was recorded) makes handleCall stamp `error.programLane`, which Memda's refusal hint reads.
  onCallResult: (a) => { const r = S.laneHubAsks.getLaneHubAsks(); return !!(r && S.laneHubAsks.laneHubAsksEnabled() && r.noteCallResult(a)); },
});
S.apiHubBridgeApi.register();
// The ext-caller verdict route. Its verifier is the sessions API dep bag
// (`getSession` ∩ `dbModule.listLiveWorkerSessions`), resolved LAZILY at call time — the bag is
// assigned later in boot, after this wiring line — so the thunk reads it on every request.
S.apiLandingCallerApi.configure({
  verify: (input) => require('../../lib/landing/ext-caller')
    .verifyExtCaller(require('../../lib/api/sessions/state')._deps, input),
});
S.apiLandingCallerApi.register();
S.pluginOpsApi.register(); // The plugin remote-op route

// The trusted-pool mesh. Wired AFTER the pool store, the registry-backed
// catalog and the link module are all reachable (all of them are lazily required by the mesh's own
// deps), and started here so the boot pass opens the links a restart owes its trusted peers.
S.hubBridgeMesh.configure({
  selfInstanceId: () => S.hubBridge.selfIdentity().instanceId,
  // The mesh's desired set is the ACTUAL runtime's ADMITTED peers — never the
  // pool roster. Promotion to access hub therefore cannot enlarge the ambient link count, and an
  // unconfigured/fail-closed runtime admits nobody, so the mesh opens nothing.
  admittedPeerIds: () => S.populationRuntime.admittedPeerIds(),
  trustFor: (machineInstanceId) => S.hubBridgeAccess.trustFor(machineInstanceId),
  machineRow: (machineInstanceId) => {
    const rows = S.remoteMachineCatalog.machineRows() || [];
    const id = String(machineInstanceId || '');
    return rows.find((row) => String(row && row.instanceId) === id) || null;
  },
  openLink: (row) => require('../../lib/remote-machine-link').openLink(row),
  linkFor: (machineInstanceId) => require('../../lib/remote-machine-link').linkFor(machineInstanceId),
  // The mesh holds an `ambient` purpose on the link; it never force-closes one (a live
  // viewer or an in-flight catalog request may still hold it). The release API is the link module's.
  holdPurpose: (link, purpose) => require('../../lib/remote-machine-link').holdPurpose(link, purpose),
  fetchCatalog: (machineOrId) => S.remoteMachineCatalog.refreshIfStale(machineOrId, { trigger: 'mesh' }),
});
S.hubBridgeMesh.start();
// A trust value of 'pool' makes the mesh's desired set MEMBERSHIP-RELATIVE,
// so a member added or removed must reach reconcile() at once instead of on the next 30 s tick.
// lib/machine-pool.js is a LEAF (its lib/** cycle ceiling is 0), so it cannot call the mesh itself —
// it exposes ONE listener seam and this is the boot that fills it (addMember, removeMember, the roster
// push's receive side and the sweep's pull all funnel through the store's setMembers, which notifies).
require('../../lib/machine-pool').setMembershipChangedListener(() => S.hubBridgeMesh.reconcile());

// Fleet status + bundle: runningSha
// = the code SERVING; guardSnapshot = the update-gate/restart verdict, via the shared restart gate.
S.fleetApi = require('../../lib/api/fleet');
// The resolver effects the origin follower drives. Every
// name below is already in scope here — getSession is a module import, mobileNotifications
// and dispatchMobileNotification are defined above, the rest are hoisted function declarations.
S.fleetApi.configure({ runningSha: S.resolveBootBuildSha(path.resolve(S.__dirname, '../..'), undefined, { full: true }), guardSnapshot: () => restartGuard.readRestartGate().then((gate) => require('../../lib/fleet-update').fleetGuardFromRestartGate(gate)), sendJsonResponse: handleMemda.sendJsonResponse, dataDir: require('../../lib/data-dir').getDataDir(), port: S.serverConfig.PORT, getMemdaStatus: () => S.memdaSupervisor.getStatusSnapshot(),
  resolverEffects: require('../../lib/fleet-resolver-effects').createResolverEffects({ prepareCreatedSessionWorkspace: papiCapabilities._prepareCreatedSessionWorkspace, handleCreatePrepared: apiResume.handleCreatePrepared, getSession: S.getSession, resolveSubagentPick: (input) => require('../../lib/session-create/subagent-pick').resolveSubagentPick(input, { mirror: S.dbModule.delegatePrefMirror }), mobileNotifications: S.mobileNotifications, dispatchMobileNotification: dispatchMobile.dispatchMobileNotification, randomUUID: crypto.randomUUID, statusLedgerVerdict: (session, now) => S._statusLedgerVerdict(session, now), readSessionSpend: require('../../lib/program/program-spend').createProgramSpendReader({ runReadPoolOp: (op, payload, opts) => require('../../lib/read-pool-client').requestOnActiveReadPool(op, payload, opts), getDbPath: () => (S.dbModule && typeof S.dbModule.getDbPath === 'function' ? String(S.dbModule.getDbPath() || '') : '') }), closeSessionByOwner: (id, opts) => require('../parts/39-handle-kill').closeSessionByOwner(id, opts) }),
  /* one-off reaper close gate = the lane-close gate; a gone session has no blockers. */ closeBlockers: (id) => { const session = S.getSession(id); return session ? require('../../lib/program/lane-close').laneCloseBlockers(recordLifecycle._sessionLifecycleView(session, { now: Date.now() }), Date.now()) : []; }, oneOffLadder: { submitPrompt: ({ sessionId, text, clientMessageId }) => S.remoteSessionsApi._sendRemoteTerminalSubmission({ ctmAuth: {} }, sessionId, text, { messageId: clientMessageId, source: 'oneoff-ladder', action: 'submit-prompt' }) } });
S.fleetApi.register();

// --- self-restart agent escalation ---
// An incident the watchdog opens becomes at most ONE top-level one-off session on the owner's
// stored default pick, capped per key and pool-wide and switchable off on its own:
// detection, restarts and incident recording all keep working flag-off — only the launch stops).
//
// WHY HERE AND NOT IN THE WATCHDOG'S OWN INIT BLOCK. The launcher needs three things this file already
// has and server/init/06.js deliberately does not: the prepared-create entry point and the delegate
// mirror (`resolveSubagentPick`), the one-off door's ledger, and the machine identity the agent brief and the
// `${machineId}:${cause}` incident key are built from. The watchdog is therefore constructed first (06)
// and the sink installed afterwards — which is exactly why the watchdog API carries `setIncidentSink`.
//
// Everything is GUARDED: a build whose watchdog is off (WATCH=0, or a dev/test box without
// CTM_SELF_RESTART_DEV) is byte-for-byte unchanged, and a hub-less box simply never passes
// `askAgentLease`/`reportIncident` (unreachability alone never launches anything).
if (typeof S._selfRestartWatchdog === 'object' && S._selfRestartWatchdog !== null
  && typeof S._selfRestartWatchdog.setIncidentSink === 'function') {
  const _selfRestartAgentEnv = require('../../lib/env-flags');
  const _selfRestartDataDir = require('../../lib/data-dir').getDataDir();
  const _selfRestartSelfIdentity = (() => {
    try { return S.hubBridge.selfIdentity(); } catch { return null; /* expected: an identity that cannot be read is an unknown machine id, never a boot failure */ }
  })();
  const _selfRestartLedger = (() => {
    try {
      return require('../../lib/oneoff/ledger').createOneOffLedger({
        getDb: () => (S.dbModule && typeof S.dbModule.getDomainDb === 'function'
          ? S.dbModule.getDomainDb('core') : S.dbModule.getDb()),
      });
    } catch (err) {
      // REPORT: the ledger is optional bookkeeping for this launcher; the launch itself is not, so a
      // process that cannot build one still escalates (the door then writes no row).
      console.warn(`[self-restart-agent] one-off ledger unavailable: ${(err && err.message) || err}`);
      return null;
    }
  })();
  /** Two raw reads, off the watchdog's own state dir (lib/self-restart-watchdog.js). */
  const _selfRestartReadJson = async (file) => {
    try { return JSON.parse(await require('fs').promises.readFile(file, 'utf8')); }
    catch { return null; /* expected: a missing or corrupt file reads as "unknown", never a throw */ }
  };
  S._selfRestartAgent = require('../../lib/self-restart-agent').createSelfRestartAgent({
    spawnOneOff: require('../../lib/oneoff/spawn').spawnOneOff,
    briefFor: require('../../lib/self-restart-agent-brief').briefFor,
    effects: require('../../lib/self-restart-agent-effects').createSelfRestartAgentEffects({
      prepareCreatedSessionWorkspace: papiCapabilities._prepareCreatedSessionWorkspace,
      handleCreatePrepared: apiResume.handleCreatePrepared,
      getSession: S.getSession,
      randomUUID: crypto.randomUUID,
      mirror: S.dbModule.delegatePrefMirror,
      // The in-memory diagnostics ring, recorded synchronously ahead of the batched durable
      // write (server/parts/01-ws-outbound.js), so a swallowed create's refusal code is readable at
      // once. The durable reader is NOT wired: diagnostics reads go through the read pool, never a
      // synchronous main-thread db call (server/parts/15-runtime-dev.js:591). Guarded: absent → today's message.
      ...(S.sessionDiagnostics && typeof S.sessionDiagnostics.get === 'function'
        ? { sessionDiagnostics: S.sessionDiagnostics } : {}),
    }),
    ledger: _selfRestartLedger,
    flags: { agentEnabled: () => _selfRestartAgentEnv.selfRestartAgentEnabled() },
    machine: {
      id: _selfRestartSelfIdentity ? String(_selfRestartSelfIdentity.instanceId || '') : '',
      name: _selfRestartSelfIdentity ? String(_selfRestartSelfIdentity.displayName || '') : '',
      role: S._selfRestartRole || '',
      roleClass: (() => { try { return S._selfRestartWatchdog.snapshot().roleClass; } catch { return ''; /* expected: a snapshot that cannot be read leaves the role class unknown */ } })(),
      build: S.resolveBootBuildSha(path.resolve(S.__dirname, '../..'), undefined, { full: true }),
      platform: process.platform,
      node: process.version,
      supervisor: String(restartGuardLib.restartSupervisorOf({ env: process.env }) || ''),
    },
    repoRoot: path.resolve(S.__dirname, '../..'),
    dataDir: _selfRestartDataDir,
    readEvidence: (evidenceId) => (evidenceId
      ? _selfRestartReadJson(path.join(_selfRestartDataDir, 'self-restart', `${evidenceId}.json`)) : null),
    readState: async () => {
      const parsed = await _selfRestartReadJson(path.join(_selfRestartDataDir, 'self-restart', 'state.json'));
      return {
        outcomes: parsed && Array.isArray(parsed.outcomes) ? parsed.outcomes : [],
        restarts: parsed && Array.isArray(parsed.restarts) ? parsed.restarts : [],
      };
    },
    // The landing job for an attempt's branch — the one-off ledger's own row
    // is the store that carries it (`land_job_id`, written by lib/oneoff/ledger.js#end).
    landingJobFor: _selfRestartLedger ? async (branch) => {
      const want = String(branch || '');
      if (!want) return null;
      const row = _selfRestartLedger.open().find((r) => r && String(r.branch || '') === want);
      return row && row.landJobId ? { id: row.landJobId } : null;
    } : null,
    // The hub half (server/init/06.js). ABSENT = no hub, which is a supported machine shape:
    // the local cap then decides and an unhealthy machine launches nothing.
    askAgentLease: S._selfRestartPeer && typeof S._selfRestartPeer.askAgentLease === 'function'
      ? (args) => S._selfRestartPeer.askAgentLease(args) : null,
    reportIncident: S._selfRestartPeer && typeof S._selfRestartPeer.reportIncident === 'function'
      ? (incident) => S._selfRestartPeer.reportIncident(incident) : null,
    // The SHARED pool ledger THIS process holds (the singleton, server/init/06.js).
    // A hub has no upstream peer, so `askAgentLease` answers `local_fallback` and the agent would
    // otherwise count its own launches in a 1/24 h file while members' launches are counted in the pool
    // — 3 + 1 a day. Handing the launcher the singleton's own `localAgentLease` makes the pool cap
    // POOL-wide: every launch (hand-off or the hub's own) books one row in the one ledger.
    // Guarded: on a box with no watchdog block above, or a build without the ops singleton, this is
    // null and the launcher's behaviour is byte-for-byte today's.
    poolLease: S._selfRestartOps && typeof S._selfRestartOps.localAgentLease === 'function'
      ? (args) => S._selfRestartOps.localAgentLease(args) : null,
    notifyDesktop: require('../../lib/desktop-notify').notifyDesktop,
    // The code-red seam ("the code-red notifier pattern, category self_restart_agent"). It rides
    // the dispatcher's existing high-severity landing_code_red push, with its OWN id so a debugger
    // notice can never overwrite — or be deduped against — a real landing code red.
    notifyCodeRed: ({ id = '', privatePreview = '' } = {}) => {
      if (!S.mobileNotifications || typeof dispatchMobile.dispatchMobileNotification !== 'function') return false;
      return dispatchMobile.dispatchMobileNotification(
        S.mobileNotifications.notifyLandingCodeRed({ id: `self_restart_agent:${id}`, privatePreview }),
      );
    },
    now: Date.now,
    log: (event, meta = {}) => {
      const rest = { ...(meta || {}) };
      const level = typeof rest.level === 'string' ? rest.level : 'info';
      delete rest.level;
      const line = `[${event}] ${JSON.stringify(rest)}`;
      if (level === 'error' || level === 'warn') console.error(line);
      else console.log(line);
    },
  });
  S._selfRestartWatchdog.setIncidentSink(
    (incident) => S._selfRestartAgent.onIncident(incident),
    {
      machineId: _selfRestartSelfIdentity ? String(_selfRestartSelfIdentity.instanceId || '') : '',
      // A fault-seam incident gets the DRY-RUN brief — diagnose and report, change nothing.
      synthetic: !!(S._selfRestartFault && S._selfRestartFault.armed),
    },
  );

  // --- The HUB side of the incident hand-off ---
  // The hub launches a debugger session for a POOL MEMBER only because that member SENT it an
  // incident over the authenticated control link (`selfRestart.incident` → this hook): never
  // because a member is merely unreachable ("the hub never launches because a machine is
  // unreachable alone"). The incident is re-labelled `local: true` with its `sourceMachineId` — the
  // hub spawns from its OWN checkout — so the agent brief names the machine the fault is on and tells the
  // session to read that machine with hub_machine_state / hub_exec, never to ssh to it.
  //
  // Guarded on purpose: on a build with no watchdog (the block above) or no shared ops instance
  // (server/init/06.js builds it), this is a no-op, and a hub with no onIncident hook keeps the
  // store-and-log default.
  if (typeof S._selfRestartOps === 'object' && S._selfRestartOps !== null
    && typeof S._selfRestartOps.setOnIncident === 'function') {
    S._selfRestartOps.setOnIncident((incident, { machineId } = {}) => S._selfRestartAgent.onIncident({
      ...incident, local: true, sourceMachineId: machineId, where: 'hub',
    }));
  }
}

// The pairing route cluster — the routes a JOINING member talks to. Same shape as the three
// clusters above: NEW surface, no legacy handleApi branch to delete.
//
// POST /api/machine-pairing/offers is an ordinary authorised route (admin, row in
// lib/auth-rules.js; step-up retired). POST /api/machine-pairing/join AND GET /api/machine-pairing/identity are
// registered with phase 'api-cloudflare' — the dispatcher server.js already runs BEFORE
// `_authorizeHttpRequest` (line ~12278, the seam lib/api/microsoft-owner.js's public rows use),
// because the caller does not hold this box's credential yet; the pool secret in the body IS the
// thing being proven, and the identity probe exists exactly so a member can ask "is there a code
// here" without one (/api/sync/manifest is `sync`-scoped and would 401 on a real LAN before the
// pair began). The defence on both is the `machine_pair` bucket below plus the single-use code
// (lib/api/machine-pairing.js states this in full). The limiter and the remote-IP reader are injected
// rather than re-derived, so both routes are charged to the SAME AuthRateLimiter instance every
// authorised route uses.
S.machinePairingApi = require('../../lib/api/machine-pairing');
S.machinePairingStore = require('../../lib/machine-pairing').createMachinePairing({ db: S.dbModule });
S.machinePairingApi.configure({
  db: S.dbModule,
  pool: require('../../lib/machine-pool').getMachinePool(),
  pairing: S.machinePairingStore,
  machineSelf: require('../../lib/machine-self'),
  registry: S.machineRegistry,
  selfUrls: S.machinePoolApi.selfUrls, lanPairingWindow: S._lanPairingWindow, // handleOffers RECONCILES this window BEFORE it reads selfUrls(), so an unpooled box advertises its LAN address together with that listener's pin (lib/api/machine-pairing.js); kept on this line because server/init/13.js sits exactly at the 1500-line file-size cap
  // The offer's `reach` truth comes from the module that owns the listener
  // read, so `state`/`reason` (loopback_only vs no_bound_listener) are never re-derived here.
  reach: S.machinePoolApi.reachCandidates,
  readJsonRequestBody: handleMemda.readJsonRequestBody,
  sendJsonResponse: handleMemda.sendJsonResponse,
  // The PRE-AUTH rate limit: `_rateLimitDecision`'s own limiter and KDF, keyed by remote address
  // because there is no principal yet. Same `AuthRateLimiter` instance (`authRateLimiter`).
  rateLimit: (kind, key) => S.authRateLimiter.check(kind, key),
  remoteIp: (req) => authorizeWs._remoteIpFromReq(req),
  // The offer/identity failure path logs here and echoes nothing to the caller.
  logError: (...args) => console.error(...args),
  ready: S._machinePoolReady,
});
S.machinePairingApi.register(); { const __mpq = require('../../lib/api/machine-pairing-requests'); S.machinePairingRequestsApi = __mpq; __mpq.configure({ db: S.dbModule, pool: require('../../lib/machine-pool').getMachinePool(), registry: S.machineRegistry, machineSelf: require('../../lib/machine-self'), sendJsonResponse: handleMemda.sendJsonResponse, readJsonRequestBody: handleMemda.readJsonRequestBody, remoteIp: (req) => authorizeWs._remoteIpFromReq(req), logError: (...args) => console.error(...args), ready: S._machinePoolReady }); __mpq.register(); } // The REVERSE-join cluster — POST /api/machine-pairing/requests and its /:id/poll register phase 'api-cloudflare' (dispatched BEFORE `_authorizeHttpRequest`, the seam the join cluster above uses), because an outbound-only M holds no credential yet; the single-use 32-byte poll secret is what it later proves and the store rate limits requests to 5 per 10 minutes per source. approve/deny/dismiss + the owner read are ordinary authorised routes (rows in lib/auth-rules/init/02.js; the handler re-checks the owner principal); join-outbound is M's own dial-out driver, loopback owner only. Folded onto this block's line rather than its own because server/init/13.js sits at the 1500-line file-size cap.

// The safe access-status route, registered after the machines cluster; the
// block is one statement, mirroring this file's own `{ const __x = require(...); S.y = ...; }` idiom.
{ const __acc = require('../../lib/api/access-status'); S.accessStatusApi = __acc; __acc.configure({ CONFIG_DIR: require('../../lib/data-dir').getDataDir(), getInstanceId: () => require('../../lib/instance-identity-access').getCachedInstanceId() || '', sendJsonResponse: handleMemda.sendJsonResponse }); __acc.register(); }

// The admin write surface
// for the executable / trust-bearing settings keys that PUT /api/settings now refuses
// (lib/settings-key-policy.js ADMIN_SETTING_KEYS). Same one-statement `{ const __x = require(...) }`
// idiom as the access-status block above; its auth rule is the /api/admin/settings row in
// lib/auth-rules/init/02.js (admin; step-up retired).
{ const __adm = require('../../lib/api/admin-settings'); S.adminSettingsApi = __adm; __adm.configure({ dbModule: S.dbModule, readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse }); __adm.register(); }

// The read-only candidate
// list behind the one-time repo-trust card — same `{ const __x = require(...) }` idiom, its auth rule
// is the /api/admin/repo-trust/candidates row in lib/auth-rules/init/02.js (admin + read).
//   * getSetting — the published control snapshot, the SAME main-thread reader every other setting
//     read uses (init/03.js forbids a direct `dbModule.getSetting` on the main thread), which is also
//     the reader lib/trusted-repos.js itself is configured with at server/init/14.js.
//   * listProjectRoots — the registered projects, read through the worktree worker op that decodes the
//     project directory names, i.e. the SAME rows GET /api/projects returns (lib/api/misc-ops.js);
//     never a second definition of "a project". A read that fails (no such directory, worker down)
//     leaves the card the seed and the stored list — lib/api/repo-trust-card.js reports and continues.
{ const __rtc = require('../../lib/api/repo-trust-card'); S.repoTrustCardApi = __rtc; __rtc.configure({
  getSetting: (key, defaultValue) => S._controlSnapshot.getSetting(key, defaultValue),
  listProjectRoots: async () => {
    const dir = path.join(S.serverConfig.HOME, '.claude', 'projects');
    return await recentSession.projectPathsForDir(dir);
  },
  sendJsonResponse: handleMemda.sendJsonResponse,
}); __rtc.register(); }

// The FIRST-RUN repo-trust seed, run ONCE at boot. It closes the gap for a NEW
// install (enforcement ON, the install's own checkout trusted) and is a NO-OP for an existing one.
//
// WHY THIS FILE / THIS SPOT. The settings DB must already be usable here, and this is the later of the
// two server init files: the DB is opened by init/04 (`S.dbModule.initDb()`), and init/13 runs after it,
// so the settings store is readable and writable here. It is placed BESIDE the repo-trust route cluster
// above — the admin write surface (`PUT /api/admin/settings/:key`, lib/api/admin-settings.js) and the
// read-only candidates route for these SAME keys — so "who may seed repo trust" lives in one place.
//
// The READ is `S.dbModule.getSetting` (the persisted row), NOT the published control snapshot: at this
// boot point the snapshot is still EMPTY (it is refreshed asynchronously — init/05 schedules the
// startup refresh, init/14's `_prepareDbOwnerAndArm` publishes `db-owner-ready`), so it cannot answer
// Conditions 2-4 ("is this key already set"?), which is exactly what makes a SECOND boot a no-op.
// The WRITE is the admin route's own store (`dbModule.setSetting`). At boot the DB-owner worker is not
// armed yet, so both resolve synchronously against the local connection; the module never throws and
// writes the FLAG last, so any failure leaves enforcement OFF.
{ const __rtf = require('../../lib/repo-trust-first-run'); S.repoTrustFirstRun = __rtf;
  try {
    __rtf.seedOnFirstRun({
      getSetting: (key, defaultValue) => S.dbModule.getSetting(key, defaultValue),
      setSetting: (key, value) => S.dbModule.setSetting(key, value),
      env: process.env,
      proposedSeed: require('../../lib/trusted-repos').proposedSeed,
      log: (line) => console.log(line),
    });
  } catch (error) {
    // REPORT: a seed failure must never abort the boot (exactly as init/12's first-run setup call).
    console.error('[repo-trust] first-run seed failed:', error && error.message);
  }
}

// Setup/diagnostics/misc-ops route clusters.
// The 17 setup-wizard
// HTTP handlers moved VERBATIM into lib/api/setup-wizard-handlers.js (lib/api/setup.js is the
// precedent) -- this call injects what their bodies closed over. lib/api/setup.js keeps the route
// table below and receives the 17 functions through this binding, so the require must be in scope
// at that line. The require is side-effect free (the module only defines functions and
// configure()), and the moved handlers are only CALLED after boot.
// _ctmDbClosingForProcessExit is a mutable server.js binding that the moved apiSetupSaveDirs
// WRITES, so it is injected as a get/set PAIR, never copied.
// `__dirname` is this module wrapper's own directory, which resolveEnvFilePath({ repoRoot:
// path.resolve(__dirname, '..') }) needs, so it is injected rather than left bare in lib/api/.
S.setupWizardHandlers = require('../../lib/api/setup-wizard-handlers');
S.setupWizardHandlers.configure({
  CONFIG_DIR: S.CONFIG_DIR, HOSTNAME: S.HOSTNAME, SETUP_PROVIDER_ENV_KEYS: S.SETUP_PROVIDER_ENV_KEYS, SETUP_PROVIDER_NAMES: S.SETUP_PROVIDER_NAMES, SETUP_PROVIDER_TYPES: S.SETUP_PROVIDER_TYPES,
  __dirname: S.__dirname, _buildHostedRuntimeContext: apiInstance._buildHostedRuntimeContext, _closeDbForProcessExit: checkpointWal._closeDbForProcessExit, _controlSnapshot: S._controlSnapshot, _dbCloseOutcome: S._dbCloseOutcome,
  _drainCtmDbWorkers: getHeadless._drainCtmDbWorkers, _effectiveStorageBackends: S._effectiveStorageBackends, _exitForLaunchdRestart: golivePreflight._exitForLaunchdRestart, _runCtmDbWorkerOp: runCtm._runCtmDbWorkerOp,
  atomicWriteFileSync: S.atomicWriteFileSync, claudeCliAccountError: golivePreflight.claudeCliAccountError, codingAgentAuth: S.codingAgentAuth, collapseSetupProviderInstances: S.collapseSetupProviderInstances,
  createMemdaBrainBackupForCopy: getMemda.createMemdaBrainBackupForCopy, dbModule: S.dbModule, firstModelLabel: getMemda.firstModelLabel, fs, getActiveMemdaProviderState: getMemda.getActiveMemdaProviderState,
  getProviderRuntimeStateFromMemda: getMemda.getProviderRuntimeStateFromMemda, getMemdaDefaultModelSelection: getMemda.getMemdaDefaultModelSelection, getMemdaModelProviders: getMemda.getMemdaModelProviders,
  getMemdaStatusData: getMemda.getMemdaStatusData, get _ctmDbClosingForProcessExit() { return S._ctmDbClosingForProcessExit; },
  set _ctmDbClosingForProcessExit(v) { S._ctmDbClosingForProcessExit = v; },
  hostIdentityAccessAllowed: S.hostIdentityAccessAllowed, isSetupProviderType: S.isSetupProviderType, listMemdaModelsViaOwner: getMemda.listMemdaModelsViaOwner,
  loggedSetupProviderDuplicateSignatures: S.loggedSetupProviderDuplicateSignatures, normalizeModelOverviewProviderCredentialState: getMemda.normalizeModelOverviewProviderCredentialState,
  oauthProxySupervisor: S.oauthProxySupervisor, os, path, probeAnthropicOauthProxy: golivePreflight.probeAnthropicOauthProxy, providerRuntimeStateFromRow: getMemda.providerRuntimeStateFromRow, readBody: S.readBody,
  readUserShellEnv: completeRestore.readUserShellEnv, resolveAgentCliCommand: handleMemda.resolveAgentCliCommand, resolveEnvFilePath: S.resolveEnvFilePath, resolveRepoRoot: S.resolveRepoRoot, resolveSetupDefaultSelection: S.resolveSetupDefaultSelection,
  sanitizeSetupProviderType: S.sanitizeSetupProviderType, serverConfig: S.serverConfig, setup: S.setup, setupProviderAnswers: S.setupProviderAnswers, setupProviderTypeList: S.setupProviderTypeList,
  shouldRouteOllamaTestViaOwner: S.shouldRouteOllamaTestViaOwner, telemetry: S.telemetry, memdaClient: S.memdaClient, memdaOwnerWrite: getMemda.memdaOwnerWrite, memdaSupervisor: S.memdaSupervisor,
});
S.setupApi = require('../../lib/api/setup');
S.setupApi.configure({
  apiSetupStatus: S.setupWizardHandlers.apiSetupStatus,
  apiSetupDetectCodexCli: S.setupWizardHandlers.apiSetupDetectCodexCli,
  apiSetupDetectGeminiCli: S.setupWizardHandlers.apiSetupDetectGeminiCli,
  apiSetupDetectClaudeCli: S.setupWizardHandlers.apiSetupDetectClaudeCli,
  apiSetupOauthProxyStart: S.setupWizardHandlers.apiSetupOauthProxyStart,
  apiSetupOauthProxyStop: S.setupWizardHandlers.apiSetupOauthProxyStop,
  apiSetupOauthProxyStatus: S.setupWizardHandlers.apiSetupOauthProxyStatus,
  apiSetupProviders: S.setupWizardHandlers.apiSetupProviders,
  apiSetupSaveProvider: S.setupWizardHandlers.apiSetupSaveProvider,
  apiSetupTestProvider: S.setupWizardHandlers.apiSetupTestProvider,
  apiSetupSetDefault: S.setupWizardHandlers.apiSetupSetDefault,
  apiSetupCheckDir: S.setupWizardHandlers.apiSetupCheckDir,
  apiSetupEmbeddings: S.setupWizardHandlers.apiSetupEmbeddings,
  apiSetupEmbeddingsSwitch: S.setupWizardHandlers.apiSetupEmbeddingsSwitch,
  apiSetupEmbeddingsPolicy: S.setupWizardHandlers.apiSetupEmbeddingsPolicy,
  apiSetupEmbeddingsDelete: S.setupWizardHandlers.apiSetupEmbeddingsDelete,
  apiSetupSaveDirs: S.setupWizardHandlers.apiSetupSaveDirs,
  sanitizeSetupProviderType: S.sanitizeSetupProviderType,
  SETUP_PROVIDER_TYPES: S.SETUP_PROVIDER_TYPES,
  listMemdaModelsViaOwner: getMemda.listMemdaModelsViaOwner,
  memdaOwnerWrite: getMemda.memdaOwnerWrite,
  serverConfig: S.serverConfig,
  // apiSetupTestKey/apiSetupDetectKey/apiSetupSave moved VERBATIM into
  // lib/api/setup.js -- this call injects what their bodies closed over. `__dirname`
  // is this module wrapper's own directory, which apiSetupSave's resolveEnvFilePath({ repoRoot:
  // path.resolve(__dirname, '..') }) needs, so it is injected rather than left bare in lib/api/.
  CONFIG_DIR: S.CONFIG_DIR, MODEL_PROBE_ORDER: S.MODEL_PROBE_ORDER, codexPaths: S.codexPaths, execFileSync: S.execFileSync, fs, path,
  getMemdaStatusData: getMemda.getMemdaStatusData, hostIdentityAccessAllowed: S.hostIdentityAccessAllowed, missingBinaryChild: S.missingBinaryChild, oauthProxySupervisor: S.oauthProxySupervisor, probeModel: golivePreflight.probeModel,
  readUserShellEnv: completeRestore.readUserShellEnv, resolveAgentCliCommand: handleMemda.resolveAgentCliCommand, atomicWriteFileSync: S.atomicWriteFileSync, resolveEnvFilePath: S.resolveEnvFilePath, setup: S.setup,
  setupProviderTypeList: S.setupProviderTypeList, telemetry: S.telemetry, memdaClient: S.memdaClient, memdaSupervisor: S.memdaSupervisor, __dirname: S.__dirname,
});
S.setupApi.register();
S.diagnosticsApi = require('../../lib/api/diagnostics');
S.diagnosticsApi.configure({
  // apiDiagnosticsSelfRestart
  // reads the watchdog's snapshot() and resolves evidence files under the data dir. The watchdog is
  // created LATER in boot (server/init/06.js), so it is injected as a GETTER (never a copied value);
  // `getDataDir` mirrors the data-dir seam lib/api/diagnostics.js already requires lazily.
  getSelfRestartWatchdog: () => S._selfRestartWatchdog || null,
  // apiDiagnosticsSelfRestart hands back the agent escalation's snapshot too.
  // Built LATER in boot (below in this file), so it is a GETTER like the watchdog.
  getSelfRestartAgent: () => S._selfRestartAgent || null,
  getDataDir: () => require('../../lib/data-dir').getDataDir(),
  pairableOrigins: {
    serverConfig: S.serverConfig,
    declared: S._declaredPairableOrigins,
    healthCache: S._pairingHealthCache,
    readJsonBody: S.readMobileJsonBody,
    sendJson: handleMemda.sendJsonResponse,
  },
  // The apiDiagnosticsClientHealth and apiDiagnosticsPerfSummary handlers moved VERBATIM
  // into lib/api/diagnostics.js. This call now injects the server.js top-level bindings their
  // bodies closed over instead of the two handlers. Mutable module state is
  // passed as a GETTER, never copied (rule 2) -- the three worker clients are null until boot
  // installs them and the catalog/transcript subscriptions are reassigned; every other binding
  // is a function or a const object that is never reassigned, so it goes by value.
  get _ctmDbWorker() { return S._ctmDbWorker; },
  get _ctmReadPool() { return S._ctmReadPool; },
  get _ctmWorktreeWorker() { return S._ctmWorktreeWorker; },
  get _recentCatalogBuildInFlight() { return S._recentCatalogBuildInFlight; },
  get _recentCatalogGeneration() { return S._recentCatalogGeneration; },
  get _recentCatalogPublished() { return S._recentCatalogPublished; },
  get _stateSyncUnknownSubscriptionRejected() { return S._stateSyncUnknownSubscriptionRejected; },
  get _transcriptRoots() { return S._transcriptRoots; },
  CTM_BROWSER_QOS_V2_ENABLED: S.CTM_BROWSER_QOS_V2_ENABLED, CTM_STREAM_STATUS_PATCH_V2_ENABLED: S.CTM_STREAM_STATUS_PATCH_V2_ENABLED, RESUME_CLIENT_BEACON_METRICS: S.RESUME_CLIENT_BEACON_METRICS, _clientHealthReports: S._clientHealthReports,
  _controlSnapshot: S._controlSnapshot, _conversationUpdateOutboxBackoff: S._conversationUpdateOutboxBackoff, _degradedOperations: S._degradedOperations, _desktopIndex: S._desktopIndex, _eventLoopIncidents: S._eventLoopIncidents,
  _exitedSnapshotBudget: S._exitedSnapshotBudget, _heartbeatDirtyQueue: S._heartbeatDirtyQueue, _historyBreakerSnapshot: apiSession2._historyBreakerSnapshot, _historyWindowBudget: S._historyWindowBudget, _loadPressure: S._loadPressure,
  _mainDbCensus: S._mainDbCensus, _mainloopDiagLogger: S._mainloopDiagLogger, _msgResponseCache: S._msgResponseCache, _perfTracker: S._perfTracker, _providerIdFromCmd: completeRestore._providerIdFromCmd, getBroadcastReasonStats: () => S._broadcastReasonStats.getBroadcastReasonStats(), getSpawnAttribution: () => ({ main: require('../../lib/spawn-attribution').snapshot(), worktreeWorker: S._ctmWorktreeWorker ? (S._ctmWorktreeWorker.getStatus?.()?.spawns || null) : null, workspaceProbe: S._workspaceTrackingRuntime.probeStats(), workTreeSweep: S._workTreeSweepPolicy.stats() }), // main-thread census + the worktree worker's own (its status() rides existing messages, lib/worktree-worker-client.js:134); the client variable is read, never created here
  _readPerfCertificationLedger: wsOutbound._readPerfCertificationLedger, _recentCatalogMetrics: S._recentCatalogMetrics, _recentClientHealthIncidents: S._recentClientHealthIncidents,
  _recentClientHealthLifecycleEvents: S._recentClientHealthLifecycleEvents, _reclaimRecorder: S._reclaimRecorder, _resumeClientMetricRollup: S._resumeClientMetricRollup, _runtimeEventBuffer: S._runtimeEventBuffer,
  _sessionResourceSampler: S._sessionResourceSampler, _stateSyncClientLedger: S._stateSyncClientLedger, _syncIoCensus: S._syncIoCensus, _terminalSnapshotBudget: S._terminalSnapshotBudget, _terminalTailState: S._terminalTailState,
  _trimCadence: S._trimCadence, _typingInteractionTelemetryEnabled: S._typingInteractionTelemetryEnabled, _typingInteractionTraces: S._typingInteractionTraces, _visibleRevisionWatchdogEnabled: S._visibleRevisionWatchdogEnabled,
  _walCheckpointMetrics: S._walCheckpointMetrics, buildMemoryLedger: S.buildMemoryLedger, buildPerfSummary: S.buildPerfSummary, correlateClientHealthIncident: S.correlateClientHealthIncident, dbModule: S.dbModule, errorSink: S.errorSink,
  fetchMcpGatewayLedgerStatus: pmcpGateway.fetchMcpGatewayLedgerStatus, firstMissingStateSyncBoundary: S.firstMissingStateSyncBoundary, formatInputPerformanceHeadline: S.formatInputPerformanceHeadline,
  getBackgroundLlmRouteStats: S.getBackgroundLlmRouteStats, getMainThreadWriteEscapeStats: S.getMainThreadWriteEscapeStats, getWorkerLoopLag: S.getWorkerLoopLag, headlessWorker: S.headlessWorker, readJsonRequestBody: handleMemda.readJsonRequestBody,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, routeKeyboardIncidentToMainloopDiag: S.routeKeyboardIncidentToMainloopDiag, sanitizeClientHealthEnvelope: S.sanitizeClientHealthEnvelope,
  sanitizeClientHealthLifecycleEnvelope: S.sanitizeClientHealthLifecycleEnvelope, sanitizeClientHealthMemorySample: S.sanitizeClientHealthMemorySample, sanitizeProcessLanes: S.sanitizeProcessLanes,
  sanitizeResumeClientMetric: S.sanitizeResumeClientMetric, sendJsonResponse: handleMemda.sendJsonResponse, sessionDiagnostics: S.sessionDiagnostics, sessionHostManager: S.sessionHostManager, sessions: S.sessions,
  getSession: S.getSession,
  summarizePerformanceEvidence: S.summarizePerformanceEvidence, telemetry: S.telemetry,
  apiDiagnosticsClientFreeze: apiDiagnostics.apiDiagnosticsClientFreeze,
  apiDiagnosticsClientHealthPing: apiDiagnostics.apiDiagnosticsClientHealthPing,
  apiDiagnosticsLifecycle: apiDiagnostics.apiDiagnosticsLifecycle,
  apiDiagnosticsSessionResources: apiDiagnostics.apiDiagnosticsSessionResources,
  apiDiagnosticsSessionDiagnostics: apiDiagnostics2.apiDiagnosticsSessionDiagnostics,
  apiDiagnosticsClientHealthRecent: apiDiagnostics2.apiDiagnosticsClientHealthRecent,
  apiDiagnosticsResumeMetrics: apiDiagnostics2.apiDiagnosticsResumeMetrics, apiDiagnosticsRestartOutcomes: S._restartOutcomeTruth.createRestartOutcomesHandler({ sendJsonResponse: handleMemda.sendJsonResponse, summary: S._hostAdoptionMetricsSummary, readRecentRestoreOutcomes: (o) => S._restartLedger.readRecentRestoreOutcomes(o) }),
  apiDiagnosticsTestBlockMain: apiDiagnostics2.apiDiagnosticsTestBlockMain,
  apiDiagnosticsTestCodexBurst: apiDiagnostics2.apiDiagnosticsTestCodexBurst,
  apiDiagnosticsWriteLock: apiDiagnostics2.apiDiagnosticsWriteLock,
  apiDiagnosticsVersion: apiDiagnostics2.apiDiagnosticsVersion,
  apiDiagnosticsDbOwner: apiDiagnostics2.apiDiagnosticsDbOwner,
  apiDiagnosticsConversationFreshness: apiDiagnostics2.apiDiagnosticsConversationFreshness,
  apiDiagnosticsConversationImport: apiDiagnostics2.apiDiagnosticsConversationImport,
  apiDiagnosticsDbCensus: apiDiagnostics2.apiDiagnosticsDbCensus,
  apiDiagnosticsMainDbTop: apiDiagnostics2.apiDiagnosticsMainDbTop,
  apiDiagnosticsUploads: apiDiagnostics2.apiDiagnosticsUploads,
  apiDiagnosticsTestDbOwnerWedge: apiDiagnostics2.apiDiagnosticsTestDbOwnerWedge,
  apiDiagnosticsMainDbBudget: apiDiagnostics2.apiDiagnosticsMainDbBudget,
  apiDiagnosticsFsCensus: apiDiagnostics2.apiDiagnosticsFsCensus,
  apiDiagnosticsEventLoop: apiDiagnostics2.apiDiagnosticsEventLoop,
  apiDiagnosticsRestoreAdmission: apiDiagnostics2.apiDiagnosticsRestoreAdmission,
  apiDiagnosticsMainWatchdog: apiDiagnostics2.apiDiagnosticsMainWatchdog,
  apiDiagnosticsWatcher: apiDiagnostics2.apiDiagnosticsWatcher,
  apiDiagnosticsRenderChurn: apiDiagnostics2.apiDiagnosticsRenderChurn,
  apiDiagnosticsSessionViewers: apiDiagnostics2.apiDiagnosticsSessionViewers,
  apiDiagnosticsSubmissions: S.apiDiagnosticsSubmissions,
});
S.diagnosticsApi.register();
// The route clusters from misc-ops to the session-stream API continue at the top of
// server/init/14.js (moved verbatim, order kept).

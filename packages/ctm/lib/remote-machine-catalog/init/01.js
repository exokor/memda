'use strict';
const S = require('../state');
const pconfigure = require('../parts/01-configure');
const lastGood = require('../parts/02-last-good');
const onLink = require('../parts/03-on-link');
const SYNC_MIRROR_PARK_REASON = 'remote-mirror';
const DEFAULT_CATALOG_TIMEOUT_MS = 5000;
const LAST_GOOD_FILE = 'remote-catalog-last-good.json';
const LAST_GOOD_WRITE_COALESCE_MS = 5000;
const LAST_GOOD_MAX_ROWS = 500;



// The hub-side REMOTE CATALOG — the one place that knows which ctm
// session ids belong to a box, and the one place that builds the remote rows the hub's session list
// carries.
//
// Three sources, one catalog:
//   LIVE the box's own session list, fetched over the machine link (WS `list`, answered by
//            the box's `sessions` frame — server.js handleList). Refreshed on every registry probe
//            sweep (lib/hosted-sync-worker.js), on every link (re)connect, right after a forwarded
//            create and right after a relayed kill. A catalog-initiated link open counts as ONE link
//            user and is released as soon as the reply lands, so the link's existing 60 s idle close
//            still applies — the catalog never keeps a machine link open.
//   SYNC     the at-rest mirror rows the sync layer already materializes on the hub
//            (`startup_tasks.park_reason='remote-mirror'`, db.js's ctm_session applier). These lag
//            (a ~15 s tick) and never carry an IN-MEMORY lifecycle park: a box session parked
//            by a lifecycle action still looks `running` to a DB reader until the next sync push. The
//            live list is the truth while the box is reachable; this source is the DEGRADED look.
//   CREATE   lib/remote-machine-create.js's in-memory `_mirrorSessions` — ids this hub forwarded a
//            create for in THIS process (never persisted).
//
// machine labeling is the MINTED instance id plus the user-set display name. A hostname is
// never used to label a machine (lib/recent-session-catalog-response.js overwrites every row's
// hostname with the LOCAL hostname, so a hostname label would silently claim a box session is local).
//
// Everything is injectable for tests; nothing here opens a DB handle of its own.
//
// DEPENDENCY DIRECTION (lint ceiling: 0 cycles in lib/**): this module is a SINK. Every peer it
// drives — the machine link, the create/mirror registry, the HTTP proxy, the origin facts, the db
// owner client — transitively REQUIRES this module (the link's relay hook, the create post-hook and
// the sync worker's sweep hook all call in here), so a lexical `require` of any of them would close
// a dependency cycle and make load order load-bearing. They arrive instead through
// `configureProduction()`, called ONCE by server.js — the composition root, which is outside lib —
// with lazy getters, so nothing is loaded earlier than it is used. Tests inject the same names
// through each function's `deps` argument. lib/machine-registry.js is the only direct require: it is
// a leaf (nothing it requires reaches back here).

{ const __split_t = require('../../env-flags'); S.boolFlag = __split_t.boolFlag; S.registerFlag = __split_t.registerFlag; S.strFlag = __split_t.strFlag; }
{ const __split_t = require('@memda/shared/log-dedupe'); S.makeDedupeLogger = __split_t.makeDedupeLogger; }
// The last-good store is a FILE, never a DB table — the base writer is held
// 49.9–75.7 s every boot, so a DB write would queue behind it. `atomic-write.js` is a leaf
// (fs/path/crypto only), so this adds no lib/** dependency edge.
{ const __split_t = require('../../../atomic-write'); S.atomicWriteFile = __split_t.atomicWriteFile; }
// The ASYNC read half (the store's load): `fs/promises` keeps the boot read off the main thread
// (bin/main-thread-lint.js gates the `*Sync` forms in lib/**). A leaf module, no dependency edge.

// The shared ambient-selector resolution (pure). See `refreshAll`.
{ const __split_t = require('../../population-runtime'); S.resolveAmbientTargetIds = __split_t.resolveAmbientTargetIds; S.isAmbientTargetAllowed = __split_t.isAmbientTargetAllowed; }
// The watch policy AND the ambient sweep orchestration. It requires
// NOTHING — the link API, this module's readers and the scope helpers all arrive as injected per-call
// deps (`_watchDeps`) — so this adds no lib/** edge back into this module (no require cycle).
S.catalogWatch = require('../../remote-machine-catalog-watch');
// The in-memory planned-restart hold, read by the watch policy. `holdFor(id)` answers null
// when THIS process holds no announcement for the machine — the hub restarted mid-grace — which is what
// lets the watch dial a persisted `restarting` row and let its box's `hello` end the row. A leaf
// module (lib/machine-planned-restart.js requires neither this module nor the registry), so this adds
// no lib/** edge back here (no require cycle).
S.plannedRestart = require('../../machine-planned-restart');
// Hand-split (1500-line cap, tools/file-size-lint.js): the hub -> box HTTP forwarders moved VERBATIM
// into lib/remote-machine-catalog-forward.js. A factory taking this module's private helpers, so
// that module never requires this one back (lib/** stays acyclic — see the DEPENDENCY DIRECTION note
// at the top). Every identifier keeps its name, so every call site here is byte-identical.
{ const __split_t = require('../../remote-machine-catalog-forward'); S.createMachineForwarders = __split_t.createMachineForwarders; }
{ const __split_t = S.createMachineForwarders({ _d: lastGood._d, _string: lastGood._string, _peer: lastGood._peer, _findMachine: lastGood._findMachine, _enabledMachines: lastGood._enabledMachines, getMirrorSessionMachine: onLink.getMirrorSessionMachine }); S._machineRowForMirror = __split_t._machineRowForMirror; S.resolveForwardTarget = __split_t.resolveForwardTarget; S.forwardLifecycleRequest = __split_t.forwardLifecycleRequest; S.forwardLeadModelRequest = __split_t.forwardLeadModelRequest; S.forwardDelegatePrefsRequest = __split_t.forwardDelegatePrefsRequest; S.forwardWorkersRetireRequest = __split_t.forwardWorkersRetireRequest; S.forwardSessionTitleWrite = __split_t.forwardSessionTitleWrite; S.resumeMachineFor = __split_t.resumeMachineFor; S.forwardResumeOnMachine = __split_t.forwardResumeOnMachine; }

// db.js's own spelling of an at-rest box mirror (db.js `_applySyncCtmSessionOnHandle`).


// The three routing fields add to EVERY session row the hub sends. Local rows carry them
// EMPTY (the client never has to guess); remote rows carry the registry's values.
S.MACHINE_FIELDS = Object.freeze(['machine', 'machineName', 'machineHealth']);


// The registry read is a small indexed SELECT through the db owner; a couple of seconds of staleness
// is harmless (the probe sweep is the only writer and it runs ~15 s apart) and it keeps the relay's
// hot path — one lookup per relayable frame — off the database.

// The at-rest mirror scan is only paid for when the live catalog cannot answer (a hub restart, or an
// unreachable box), and then at most once per TTL.


// ---------------------------------------------------------------------------------------------
// LAST-GOOD STORE. A hub restart left EVERY box's sessions absent for 23.5–45.2 s because the
// in-process catalog (`_catalogs`) is never persisted and the fetch only rides the polled sweep/mesh
// ticks. So each box's last NON-provisional ok list is mirrored to one JSON file (`lastGoodPath()`)
// and, at boot, stands in through the EXISTING parked-look stand-in loop in `remoteRows` until the
// live list replaces it
//
//
// The file is written WHOLE on every flush, so an entry restored at boot and not yet confirmed is
// carried forward, never dropped by the first post-restart write; its `fetchedAt` is the ORIGINAL
// one, so a restart never extends its age.
// ---------------------------------------------------------------------------------------------

// At most one write per window: a box re-broadcasting its list on every change coalesces into one
// atomic write.

// Per machine, at write: a box with more sessions than this keeps its first N (the client only ever
// renders the list; the cap bounds the file).


// machineInstanceId -> { rows: Array, fetchedAt: number }. NEVER the same object as `_catalogs`: a
// last-good entry never creates a `_catalogs` entry, never counts as delivered for
// `catalogPendingCount` and never satisfies the watch policy's `_isStreamCurrent`.
S._lastGood = new Map();
// The one pending coalesced write. Module state so `_resetForTests` can cancel it.
S._lastGoodWriteTimer = null;

S._injected = null;
// The production peers, as lazy getters (see the dependency-direction note above). null until
// server.js wires them; a missing peer degrades ONE feature (see `_peer` call sites), never boot.
S._wired = null;

// machineInstanceId -> { rows, byId: Map<ctmSessionId, row>, fetchedAt, ok, provisional }
S._catalogs = new Map();
// the machines that have delivered at least one NON-provisional list since this hub booted. A
// provisional re-list must not un-settle a machine that already answered — its ids were classified —
// so `catalogPendingCount` counts an entry as pending only while it is provisional AND never had one.
S._nonProvisionalSeen = new Set();
// The machines whose FIRST
// non-provisional ok list has already been reported through the wired `onFirstList` peer. It is the
// `catalog:<id>` boot milestone's one-shot latch, so a box re-listed on every sweep reports once.
S._firstListReported = new Set();
S._registryCache = { machines: [], at: 0, revision: null };
// The remote half of the last merged list (machine health + the appended rows). `_finishBroadcast`
// folds it into its no-op elision key, so a box-side change is never elided as "nothing changed"
// just because the LOCAL rows did not move.
S._lastMergeSignature = '';
S._syncMirrorCache = { byId: new Map(), at: 0 };

// the registry's health-transition
// subscription. A probe sweep that flips a machine to `unreachable` (or a link hello that flips it
// back) previously only bumped the snapshot revision, so the browser kept the box's sessions exactly
// as they were until some other trigger re-broadcast. The listener re-broadcasts the merged list —
// the SAME debounced `onChange` every other catalog change uses, so an unchanged merge is elided.
S._healthUnsubscribe = null;

// ---------------------------------------------------------------------------------------------
// Ingest fence
//
// ---------------------------------------------------------------------------------------------

// The five rejection reasons, IN CLAUSE ORDER. `fenceFault` is not a clause: it counts a clause
// that could not be evaluated (a throwing or unwired peer) — the fail-open path.
S.FENCE_REASONS = Object.freeze(['thirdPartyTag', 'ownEcho', 'localLive', 'localLedger', 'fenceFault']);
// clause (b): first NON-EMPTY wins, in this order. Origin fields (`originInstanceId`,
// `origin_instance_id`) are deliberately absent: origin is write-once provenance, not a live
// ownership pointer (db.js:1438), so a session genuinely transferred TO the box keeps hub origin
// and must keep working.
S.OWNER_FIELDS = Object.freeze([
  'currentOwnerInstanceId', 'current_owner_instance_id', 'ownerInstanceId', 'owner_instance_id',
]);

// Cumulative, process-lifetime: machineInstanceId -> { thirdPartyTag, ownEcho, localLive, localLedger, fenceFault }.
S._fenceCounters = new Map();
S._fenceTotals = { thirdPartyTag: 0, ownEcho: 0, localLive: 0, localLedger: 0, fenceFault: 0 };

// One warn per (machine, clause) window; the window's repeats collapse into a single summary line
// (packages/shared/log-dedupe.js, 600 s default — the state-sync-ack-stall precedent). The sink is the
// CURRENT caller's `d.log` through the module's own `_report`, so this stays the same
// "[remote-machine-catalog] …" channel as every other report here and never throws.
// NOTE: the composite key separator must be the ESCAPED \u0000 form, never a raw control byte.
S._fenceLogDeps = null;
S._fenceLog = S.makeDedupeLogger({
  logFn: (line) => lastGood._report(S._fenceLogDeps, line),
  formatSummary: (key, count, windowMs) => {
    const [machine, reason] = String(key).split('\u0000');
    return `ingest-fence: ${count} rows rejected by ${reason} from ${machine || '(unknown machine)'} in ${windowMs} ms (further repeats collapsed)`;
  },
});

// The program-EM diagnostic's state. `_emAbsentPrograms` remembers, per (machine, program),
// the EM session id a recorded list carried lanes for but not the EM row — that is what decides the ONE
// `program-em-present` line when a later list brings the EM back (clearing the mark). `_emAbsentLog` is
// the keyed 60 s rate limiter for the `program-em-absent` line, the same `makeDedupeLogger` shape the
// fence logger above uses; its sink is the module's OWN `[remote-catalog] …` channel (`_lastGoodLog`,
// not `_report`), because the built line already carries that prefix.
S._emAbsentPrograms = new Map();
S._emAbsentDeps = null;
S.EM_ABSENT_WINDOW_MS = 60_000;
S._emAbsentLog = S.makeDedupeLogger({
  windowMs: S.EM_ABSENT_WINDOW_MS,
  logFn: (line) => lastGood._lastGoodLog(S._emAbsentDeps, 'warn', line),
  formatSummary: (key, count, windowMs) => {
    const [machine, , program] = String(key).split('\u0000');
    return `[remote-catalog] program-em-absent machine=${machine} program=${program} repeats=${count} in ${windowMs} ms (further repeats collapsed)`;
  },
});

// The ONE kill switch, registered at its owner so the flag inventory sees it (read-pool-client
// precedent). '0' restores the earlier verbatim ingest; READ through lib/env-flags.js, never a raw
// process.env read (the flag-read lint's rule).
S.registerFlag('CTM_HUB_INGEST_FENCE', {
  kind: 'bool',
  default: true,
  desc: 'Hub ingest fence: drop box rows this hub does not own (third-party-tagged, echoing this hub\'s instance id or a lineage-linked id, naming a live local session, or held in this hub\'s own session ledger — ended sessions included). 0 restores verbatim ingest.',
  expires: null,
});

// The seed gates that stayed SILENT during the incident now
// say why. At most one line per (machine, reason) per 60 s, on the injected `d.now`, so a machine that
// reconnects on a loop cannot flood the log it is supposed to explain.

S._seedSkippedAt = new Map();

S.__module.exports = {
  SYNC_MIRROR_PARK_REASON,
  MACHINE_FIELDS: S.MACHINE_FIELDS,
  DEFAULT_CATALOG_TIMEOUT_MS,
  // The last-good store's file
  // name, its write-coalesce / row caps, and the boot load + read seam. An entry lives as long as its
  // machine is registered — there is no age cap (pruned by registry membership at write time).
  LAST_GOOD_FILE,
  LAST_GOOD_WRITE_COALESCE_MS,
  LAST_GOOD_MAX_ROWS,
  loadLastGood: lastGood.loadLastGood,
  lastGoodFor: lastGood.lastGoodFor,
  configure: pconfigure.configure,
  configureProduction: pconfigure.configureProduction,
  machineRows: lastGood.machineRows,
  machineTagInputs: lastGood.machineTagInputs,
  isLocalOwnerId: lastGood.isLocalOwnerId,
  recordSessionList: lastGood.recordSessionList,
  // The program-EM diagnostic's test seam (mirrors the fence/seed reset helpers).
  _resetProgramEmDiagnostics: lastGood._resetProgramEmDiagnostics,
  ingestFenceCounters: lastGood.ingestFenceCounters,
  catalogFor: lastGood.catalogFor,
  catalogSessionIds: lastGood.catalogSessionIds,
  // Lookup a LISTED session by id prefix — this hub's own sessions plus every
  // box's live catalog rows — so a mistyped uuid resolves, or a miss names its near-misses.
  findListedSessionsByIdPrefix: lastGood.findListedSessionsByIdPrefix,
  // The hub's own truth for "a box tab may still be on its way" + the multi-machine gate.
  catalogPendingCount: lastGood.catalogPendingCount,
  hasEnabledMachines: lastGood.hasEnabledMachines,
  fetchCatalog: lastGood.fetchCatalog,
  refreshAll: lastGood.refreshAll,
  // The periodic callers' entry point — skip the list while the box's stream is current.
  // `server/init/13.js` wires the hub-bridge mesh reconcile to it; `refreshAll` uses it per sweep.
  refreshIfStale: lastGood.refreshIfStale,
  onLinkReady: onLink.onLinkReady,
  getMirrorSessionMachine: onLink.getMirrorSessionMachine,
  // The registry row behind a mirror lookup, for lib/remote-session-forward.js.
  machineRowForMirror: S._machineRowForMirror,
  // The value-returning twin of
  // `_forwardTarget` — the SAME row/health decision, for a forwarder that owns its own HTTP answer
  // (lib/phone-owner-route.js) instead of writing the hub's refusal shape itself.
  resolveForwardTarget: S.resolveForwardTarget,
  // The registry row for a
  // NAMED instance id (`?machine=`), the same lookup `_findMachine` performs internally. Exported so
  // lib/review-owner-route.js routes by the registry's own row rather than re-reading the table.
  findMachine: lastGood._findMachine,
  remoteRows: onLink.remoteRows,
  mirrorRowsForMachine: onLink.mirrorRowsForMachine,
  mergeSessionRows: onLink.mergeSessionRows,
  lastMergeSignature: lastGood.lastMergeSignature,
  forwardLifecycleRequest: S.forwardLifecycleRequest,
  // The picker's four lead-model calls for a MIRROR session go to the box that owns it.
  forwardLeadModelRequest: S.forwardLeadModelRequest,
  // The Delegate pane's ladder read for a BOX-owned session is answered by the box.
  forwardDelegatePrefsRequest: S.forwardDelegatePrefsRequest,
  // The
  // body-keyed sibling — "Clear N finished" for a BOX-owned lead retires on the box that owns it.
  forwardWorkersRetireRequest: S.forwardWorkersRetireRequest,
  // A
  // rename or star of a BOX-owned session is the box's write — the body-keyed sibling that forwards it
  // to the owning machine's same route instead of writing the hub's ledger for an id it does not own.
  forwardSessionTitleWrite: S.forwardSessionTitleWrite,
  resumeMachineFor: S.resumeMachineFor,
  forwardResumeOnMachine: S.forwardResumeOnMachine,
  _resetForTests: onLink._resetForTests,
};
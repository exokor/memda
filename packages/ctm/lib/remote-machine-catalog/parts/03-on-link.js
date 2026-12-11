'use strict';
const S = require('../state');
const lastGood = require('./02-last-good');
// Resolve a session's
// recorded machine through the durable old->new id graph, so a mirror row written under a retired id is
// still found on the box now pinned under the new id. A leaf module — no cycle.
const { canonicalMachineId } = require('../../machine-identity-continuity');
// The ONE reach rule — the
// link seed and the row merge both treat a connected hub control link as live, whatever the row health.
const { isReachableMember } = require('../../live-member-reach');
const SYNC_MIRROR_PARK_REASON = 'remote-mirror';
const SYNC_MIRROR_TTL_MS = 15000;
const lqWiring = require('../../link-quality-wiring'); // link-quality: an 'unknown' box whose link tier is not down keeps its LIVE rows


/** Link (re)connect hook: the box just said hello, so ask it for its list on this very link. */
function onLinkReady(link, deps = {}) {
  const d = lastGood._d(deps);
  const machineId = lastGood._string(link && link.machineInstanceId, 160);
  if (!machineId) return Promise.resolve({ ok: false, code: 'machine_unknown' });
  const row = lastGood._findMachine(machineId, d);
  // A connected hub control link reaches the box, so seed it over that link even when the
  // registry row still says `unreachable` (the socket that just said hello IS the proof of the link).
  if (!row || row.enabled === false || !isReachableMember(row)) {
    // This early return used to be silent, and the incident's seedless reconnects left
    // nothing to grep. It names the machine, the link kind and the verdict it read.
    lastGood._logSeedSkipped(d, { id: machineId, reason: 'machine_unreachable', kind: lastGood._string(link && link.kind, 40), health: lastGood._string(row && row.health, 40) });
    return Promise.resolve({ ok: false, code: 'machine_unreachable' });
  }
  // FORCED — a new socket's box cursor is empty, so this seed is what the stream then maintains.
  return lastGood.fetchCatalog(row, d, { trigger: 'linkReady' });
}

//
// Sync mirrors (at-rest)
//

function _readSyncMirrorRows(d) {
  const byId = new Map();
  try {
    const handle = d.db || lastGood._peer('db', d);
    if (!handle || typeof handle.listStartupTasks !== 'function') return byId;
    // includeParked/includeRemoteOwned: an at-rest box mirror IS a parked row owned by the box —
    // the restore-path defaults filter exactly these out, which is why they are named here.
    const tasks = handle.listStartupTasks({ includeParked: true, includeRemoteOwned: true }) || [];
    for (const task of tasks) {
      if (lastGood._string(task.park_reason, 60) !== SYNC_MIRROR_PARK_REASON) continue;
      const id = lastGood._string(task.ctm_session_id || task.session_id, 200);
      const machineInstanceId = lastGood._string(task.current_owner_instance_id || task.origin_instance_id, 160);
      if (!id || !machineInstanceId) continue;
      byId.set(id, { machineInstanceId, task });
    }
  } catch {
    // expected: pre-boot / a database without startup_tasks -> no sync mirrors, which under-claims
  }
  return byId;
}

function _syncMirrorIndex(d) {
  const now = d.now();
  const ttl = Number(d.syncMirrorTtlMs || SYNC_MIRROR_TTL_MS) || SYNC_MIRROR_TTL_MS;
  if (!S._syncMirrorCache.at || now - S._syncMirrorCache.at >= ttl) {
    S._syncMirrorCache.byId = _readSyncMirrorRows(d);
    S._syncMirrorCache.at = now;
  }
  return S._syncMirrorCache.byId;
}

/**
 * One machine's
 * `id -> program` map, read from the hub's OWN last-good view of that box (`S._lastGood`). The
 * mirrored task row is a box `startup_tasks` row and that table has no `program` column on the wire
 * (see the / note in `_mirrorSessionRow`), so the stamp can never come from `task`; but the
 * last-good store holds the box's last non-provisional live list — the very rows `recordSessionList`
 * ingested, each keeping the `program` object its owner machine stamped  — so a parked mirror
 * row can carry it without inventing a wire field. Only an OBJECT stamp is kept (the exact test
 * `keptRemoteStamp` applies, lib/program/payload-program.js); an id whose last-good row had none maps
 * to nothing, so `_mirrorSessionRow` leaves that row's key set byte-identical to today's.
 */
function _lastGoodProgramBySession(machineId) {
  const map = new Map();
  const entry = S._lastGood.get(machineId);
  if (!entry || !Array.isArray(entry.rows)) return map;
  for (const row of entry.rows) {
    if (!row || typeof row !== 'object') continue;
    const id = lastGood._string(row.id || row.sessionId, 200);
    if (!id || map.has(id)) continue; // dedupe: the first last-good row for an id wins
    const program = row.program;
    if (program && typeof program === 'object') map.set(id, program);
  }
  return map;
}

/**
 * The degraded (parked-look) row a box session gets while its machine is not serving live state.
 *
 * `programBySession` is the machine's last-good `id -> program` map (see
 * `_lastGoodProgramBySession`). When it holds an object stamp for this id, the mirror row carries the
 * SAME object (never a copy — exactly what `keptRemoteStamp` would pass through). No stamp ⇒ the
 * `program` key is not added, so the row is byte-for-byte today's row; `annotateProgramRows` then
 * stamps `program: null` on it at the payload seam, as before.
 */
function _mirrorSessionRow(sessionId, task, machine, health, programBySession) {
  const row = task || {};
  const id = lastGood._string(sessionId || row.ctm_session_id || row.session_id, 200);
  const type = lastGood._string(row.type, 40) || 'pty';
  const lastGoodProgram = (programBySession && programBySession.get(id)) || null;
  return {
    id,
    type,
    session_type: type,
    runtime_type: type,
    label: lastGood._string(row.label, 400),
    // `row.title` was a dead read — the mirrored row IS a startup_tasks row, and that table
    // has no `title` column (db.js ~6749-6756), so every parked hub row carried title:'' and a client
    // that prefers `title` over `label` showed nothing. The sync payload's task object is built from
    // `_startupTaskRow` (startup_tasks columns only, db.js ~3150) and the applier persists only
    // startup_tasks columns (db.js ~2728), so there is no box-side title field on the wire: the row's
    // own label is the box's name for it, and that is what `title` must carry.
    title: lastGood._string(row.label, 400),
    cwd: lastGood._string(row.cwd, 4000),
    cmd: lastGood._string(row.cmd, 4000),
    // The at-rest mirror's status IS 'parked' (db.js's applier writes exactly that for a row whose
    // owner is another instance), and the lifecycle fields below are the client's parked card.
    status: 'parked',
    lifecycleState: 'parked',
    parkedAt: lastGood._string(row.parked_at, 60),
    parkReason: SYNC_MIRROR_PARK_REASON,
    executionHostInstanceId: lastGood._string(row.current_owner_instance_id || row.origin_instance_id, 160),
    createdAt: lastGood._string(row.created_at, 60),
    // The
    // mirrored task IS the hub's own `startup_tasks` row, and the sync applier persists `model_id`
    // on it (db/parts/07-apply-sync.js:81), so the degraded row can carry the session's model the
    // hub already stores — without it the chip fell back to "Model unavailable" for every parked box
    // session. ONLY `model_id`: no `model_state`/`model_owner` is stored, and inventing authority
    // here would attribute a model the box never claimed.
    model_id: (task && task.model_id) || '',
    // The box's own `program` stamp, carried from the hub's last-good view of
    // this id. Present ONLY when that view had an object stamp (so a mirror row with no stamp keeps
    // today's exact key set); the annotation seam then leaves it untouched (a remote row keeps its
    // received stamp — `keptRemoteStamp`) or stamps null when absent, as before.
    ...(lastGoodProgram ? { program: lastGoodProgram } : {}),
    // the machine tag. `machineName` is the registry DISPLAY NAME — never a hostname.
    machine: lastGood._string(machine.instanceId, 160),
    machineName: lastGood._string(machine.displayName, 200),
    machineHealth: lastGood._string(health || machine.health, 40) || 'unknown',
  };
}

//
// The read seam (the intercept calls this for every relayable frame)
//

/**
 * which machine owns this ctm session id — the UNION of the three sources above, and
 * the single read seam lib/remote-machine-link.js's pre-dispatch hook consults (through
 * lib/remote-machine-create.js's `getMirrorSessionMachine`).
 *
 * Precedence: this process's forwarded creates (newest knowledge) > the live catalog > the at-rest
 * sync mirror. A machine that is not registered can never claim an id, so an unregistered owner
 * keeps today's observe-only behaviour.
 *
 * @returns {{machineInstanceId: string, machineName: string, health: string, source: string, at: number}|null}
 */
function getMirrorSessionMachine(ctmSessionId, deps = {}) {
  const id = lastGood._string(ctmSessionId, 200);
  if (!id) return null;
  const d = lastGood._d(deps);
  // A LOCAL session id always wins (see _localSessionLookup — the relay-hijack incident):
  // whatever a box lists or a mirror row says, a session this instance holds in its own sessions Map
  // is never a mirror, so its WS plane (acks, bootstraps, input, wakes) stays on the local handlers.
  const localSession = lastGood._localSessionLookup(d);
  if (localSession) {
    try {
      if (localSession(id)) return null;
    } catch { /* expected: a local-lookup fault must fail OPEN — a genuine box session keeps its relay */ }
  }
  const localMirrorFn = lastGood._localMirrorLookup(d);
  const local = localMirrorFn ? localMirrorFn(id) : null;
  if (local && local.machineInstanceId) {
    const machine = lastGood._findMachine(local.machineInstanceId, d);
    // A registration removed while the process still holds the map entry no longer claims relaying:
    // an unregistered owner keeps today's behaviour.
    if (!machine || machine.enabled === false) return null;
    return {
      machineInstanceId: lastGood._string(machine.instanceId, 160),
      machineName: lastGood._string(machine.displayName, 200),
      health: lastGood._string(machine.health, 40) || 'unknown',
      source: 'create',
      at: Number(local.at) || 0,
    };
  }
  // Zero registered machines ⇒ no catalog and no mirror scan at all: the relay path is exactly
  // today's (one map miss) for every frame of every local session.
  const machines = lastGood._enabledMachines(d);
  if (!machines.length) return null;
  for (const machine of machines) {
    const entry = lastGood.catalogFor(machine.instanceId);
    if (entry && entry.byId.has(id)) {
      return {
        machineInstanceId: lastGood._string(machine.instanceId, 160),
        machineName: lastGood._string(machine.displayName, 200),
        health: lastGood._string(machine.health, 40) || 'unknown',
        source: 'catalog',
        at: entry.fetchedAt,
      };
    }
  }
  const mirror = _syncMirrorIndex(d).get(id);
  if (mirror) {
    // The mirror row names the machine the session was written on; a genuine re-key
    // leaves that id retired, so canonicalise it onto the box's current row before the match.
    const mirrorMachineId = canonicalMachineId(lastGood._string(mirror.machineInstanceId, 160));
    const machine = machines.find((row) => row.instanceId === mirrorMachineId);
    if (machine) {
      return {
        machineInstanceId: lastGood._string(machine.instanceId, 160),
        machineName: lastGood._string(machine.displayName, 200),
        health: lastGood._string(machine.health, 40) || 'unknown',
        source: 'sync-mirror',
        at: 0,
      };
    }
  }
  return null;
}

//
// merge
//

/**
 * The remote rows this hub adds to its session list, one per box session, deduped by ctm session id.
 * A REACHABLE machine contributes its LIVE rows (its own state); anything else contributes the
 * at-rest sync mirror rows for that machine — the parked look plus `machineHealth` — and, for a session with no mirror row, its last good live row in that look.
 *
 * A RESTARTING machine is the third case. A box that announced a planned restart
 * is coming back on its own, so its catalog is still the truth: it contributes its LIVE rows with
 * their ORIGINAL status (a running session is still running) and `machineHealth: 'restarting'` — no
 * `parkReason`, and no parked row at all. Parking is reserved for a box that did not announce.
 */
function remoteRows(deps = {}) {
  const d = lastGood._d(deps);
  const out = [];
  const seen = new Set();
  for (const machine of lastGood._enabledMachines(d)) {
    const entry = lastGood.catalogFor(machine.instanceId);
    const health = lastGood._string(machine.health, 40);
    // link-quality: 'unknown' (two missed HTTP probes) is not 'down' — while the box's link
    // estimator is not at tier down its rows stay LIVE; flag OFF (or tier down) parks them as before.
    // A connected hub control link is a fourth live case — a row stuck at `unreachable`
    // (or whose id changed) still contributes its LIVE rows while the link reaches it. `machineHealth`
    // stays the row's OWN value (the keepsLiveRows precedent), so the chip can still show the registry's
    // verdict beside rows that a link, not a probe, keeps alive.
    const live = ((health === 'reachable' || health === 'restarting' || isReachableMember(machine) || lqWiring.keepsLiveRows(machine.instanceId, health)) && entry && entry.ok) ? entry.rows : null;
    if (live) {
      for (const row of live) {
        const id = lastGood._string(row.id || row.sessionId, 200);
        if (!id || seen.has(id)) continue; // Never two rows for one session
        seen.add(id);
        out.push({
          ...row,
          machine: lastGood._string(machine.instanceId, 160),
          machineName: lastGood._string(machine.displayName, 200),
          machineHealth: health,
        });
      }
      continue;
    }
    for (const row of mirrorRowsForMachine(machine, d)) {
      const id = lastGood._string(row.id, 200);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(row);
    }
    // No at-rest mirror for a session (a hub with no sync peer has none at all): its last good
    // live row stands in, in the same parked look, so a box going down never makes its sessions
    // vanish from the hub — the unreachable chip promises "its last known state".
    // When the PROCESS has no ok entry for the machine (a fresh hub
    // boot after a restart), the persisted last-good rows stand in instead — deduped against the
    // mirror rows already emitted above, so an at-rest mirror row still wins for its own id.
    const machineId = lastGood._string(machine.instanceId, 160);
    const inProcess = !!(entry && entry.ok && Array.isArray(entry.rows));
    const standIn = inProcess
      ? entry.rows
      : (lastGood._lastGoodEnabled() ? ((S._lastGood.get(machineId) || {}).rows || []) : []);
    // A stand-in row is VISIBLY stale — it carries the age of the list it came from
    // (the in-process entry's own `fetchedAt`, else the restored last-good entry's), so the chip can
    // say "last known state from N d ago". A row is stamped ONLY with a positive stamp; a live row
    // (the branch above) never carries the field at all.
    const lastKnownAt = inProcess
      ? Number(entry && entry.fetchedAt)
      : Number((S._lastGood.get(machineId) || {}).fetchedAt);
    for (const row of standIn) {
      const id = lastGood._string(row && (row.id || row.sessionId), 200);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        ...row,
        status: 'parked',
        lifecycleState: 'parked',
        parkReason: SYNC_MIRROR_PARK_REASON,
        machine: lastGood._string(machine.instanceId, 160),
        machineName: lastGood._string(machine.displayName, 200),
        machineHealth: lastGood._string(machine.health, 40) || 'unknown',
        ...(lastKnownAt > 0 ? { lastKnownAt } : {}),
      });
    }
  }
  return out;
}

function mirrorRowsForMachine(machine, deps = {}) {
  const d = lastGood._d(deps);
  const machineId = lastGood._string(machine && machine.instanceId, 160);
  if (!machineId) return [];
  const out = [];
  // Built ONCE per machine (never per row) from the hub's last-good view, so a box's
  // EM/lane stamps survive onto its parked mirror rows without a second read per row.
  const programBySession = _lastGoodProgramBySession(machineId);
  for (const [id, entry] of _syncMirrorIndex(d)) {
    if (entry.machineInstanceId !== machineId) continue;
    out.push(_mirrorSessionRow(id, entry.task, machine, machine.health, programBySession));
  }
  return out;
}

/**
 * The merge seam for the hub's session-list projection (server.js `handleList` * `_finishBroadcast`).
 *
 * BYTE-IDENTITY (the lead's rule): with ZERO registered machines this returns the caller's own array
 * — same reference, no fields added, the payload is indistinguishable from today's. With machines
 * registered, local rows gain the routing fields — `machine`/`machineHealth` EMPTY, the box's OWN name
 * with `machineSelf:true` ('' + false with no peer) — and the remote rows are appended. A
 * LOCAL session id always wins: it is pre-seeded into the dedupe set, so a box row can never shadow one.
 */
function mergeSessionRows(localRows, deps = {}) {
  const rows = Array.isArray(localRows) ? localRows : [];
  const d = lastGood._d(deps);
  const machines = lastGood._enabledMachines(d);
  if (!machines.length) { S._lastMergeSignature = ''; return rows; }
  const seen = new Set();
  for (const row of rows) {
    const id = lastGood._string(row && (row.id || row.sessionId), 200);
    if (id) seen.add(id);
  }
  const selfName = lastGood._string(lastGood._peer('selfName', d), 200); // The anchor's OWN rows name it too
  const out = rows.map((row) => ({
    ...(row && typeof row === 'object' ? row : {}),
    machine: '',
    machineName: selfName,
    machineHealth: '',
    machineSelf: !!selfName,
  }));
  for (const remote of remoteRows(d)) {
    const id = lastGood._string(remote.id || remote.sessionId, 200);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(remote);
  }
  // The pending count joins the signature so a pending->settled flip (a machine that finally
  // delivered its first list) is never elided as a no-op broadcast with identical remote rows.
  S._lastMergeSignature = JSON.stringify([
    machines.map((m) => `${m.instanceId}:${m.health}`),
    lastGood.catalogPendingCount(d),
    out.slice(rows.length),
  ]);
  return out;
}

/** Test seam: every cache and the injection slot are module state. */
function _resetForTests() {
  S._catalogs.clear();
  S._nonProvisionalSeen.clear();
  S._firstListReported.clear(); // The one-shot `catalog:<id>` latch is module state too
  // The last-good map and its one pending coalesced write are module state too.
  S._lastGood.clear();
  lastGood._cancelLastGoodWrite();
  S._registryCache.machines = [];
  S._registryCache.at = 0;
  S._registryCache.revision = null;
  S._syncMirrorCache.byId = new Map();
  S._syncMirrorCache.at = 0;
  S._injected = null;
  S._lastMergeSignature = '';
  lastGood._dropHealthSubscription(); // a reset harness must not leave the next test subscribed to the last one's registry
  // The fence counters are process-cumulative, so a test that resets the module must reset
  // them too or a later assertion reads an earlier test's tallies. (The log-dedupe WINDOW state is
  // deliberately left alone: it only ever suppresses duplicate lines, never changes a verdict, and
  // flushing it here would emit summaries into a resetting test's output.)
  S._fenceCounters.clear();
  for (const reason of S.FENCE_REASONS) S._fenceTotals[reason] = 0;
  // the seed-skip window is module state too. (Unlike the fence dedupe above it has no summary
  // flush, so clearing it emits nothing and a test that drives two seeds is never silently throttled.)
  S._seedSkippedAt.clear();
}
exports.onLinkReady = onLinkReady;
exports._readSyncMirrorRows = _readSyncMirrorRows;
exports._syncMirrorIndex = _syncMirrorIndex;
exports._lastGoodProgramBySession = _lastGoodProgramBySession;
exports._mirrorSessionRow = _mirrorSessionRow;
exports.getMirrorSessionMachine = getMirrorSessionMachine;
exports.remoteRows = remoteRows;
exports.mirrorRowsForMachine = mirrorRowsForMachine;
exports.mergeSessionRows = mergeSessionRows;
exports._resetForTests = _resetForTests;

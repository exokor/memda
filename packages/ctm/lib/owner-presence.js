'use strict';

// The
// owner-PRESENCE primitive — "where is the owner?" answered from per-surface activity, merged across
// machines without ever comparing two clocks.
//
// THE PROBLEM. An owner can be typing on one machine while an agent on another machine
// debugs a different hub, because nothing in CTM records where the human actually is.
//
// THE SHAPE. A SURFACE is one owner-authenticated client socket — a desktop tab, a phone page, an
// iPad page. The machine where that socket ends is the only machine that writes facts about
// it. Each surface's state (active / idle / away / gone) is a pure function of its last trusted
// input and its visibility, decaying on the windows borrowed from Teams (5 min), Slack (10 min),
// Phoenix (30 s down, 20 min permdown) and etcd (3x keepalive TTL).
//
// PURE, BY CONSTRUCTION. No timers, no I/O, and no LOAD-TIME require outside node core (the one label
// helper below is required lazily, on the path that renders a name, so requiring this module still
// wires nothing). All time comes from the injected `now()` or an explicit `nowMs` argument, so a test
// drives every boundary without waiting and the flood meta-test can run a fake clock. This
// module never loads db.js, the session map or the hub-bridge — the same DI rule lib/owner-asks.js
// follows.
//
// CLOCK-FREE. The wire carries AGES measured on the origin clock (inputAgeMs, sentAgeMs) plus
// heldMs, never timestamps. A receiver stores its own receivedAtMs and computes an effective age as
// wireAge + heldMs + (now - receivedAtMs), so two machines whose clocks disagree by an hour still
// agree about the state. Per-origin order is (bootId, seq): same bootId -> higher seq wins; a
// different bootId (a restart) -> the frame with the smaller sentAgeMs + heldMs at receipt wins.
//
// FLOODING, WITH DEDUP. noteRemoteFrame() validates, dedups and returns the frame a caller may
// re-send on its other CONTROL sockets with its own id appended to hops. The caller adds its holding
// time to heldMs at send time ((sendAt - receivedAtMs)); this module adds nothing at receive.
//
// ADVISORY. Nothing here blocks, refuses or drops a delivery, an approval or a question.
// Presence may only reorder. A stale origin is labelled, kept, and never deleted by a link drop.

const ACTIVE_MS = 5 * 60 * 1000; // Teams Available -> AvailableInactive (Graph presence)
const AWAY_MS = 10 * 60 * 1000; // Slack auto-away
const GRACE_MS = 30 * 1000; // Phoenix down_period; matches MESH_INTERVAL_MS / pool-uplink tick
const RETAIN_MS = 20 * 60 * 1000; // Phoenix permdown_period
const KEEPALIVE_MS = 30 * 1000;
const STALE_MS = 3 * KEEPALIVE_MS; // etcd-style TTL = 3 x renew interval
const PERSIST_MS = 60 * 1000; // = owner-auth-store ACTIVITY_WRITE_INTERVAL_MS
const INPUT_BUCKET_MS = 15 * 1000;  // = the client presence-beat throttle
const MAX_HOPS = 3;
const MAX_SURFACES = 16; // per origin; frame truncates and sets truncated:true

// Validation clamp: an age larger than this is treated as "very old", not as a rejection.
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_INSTANCE_ID_LEN = 200;

const STATES = Object.freeze(['active', 'idle', 'away', 'gone']);
const SURFACE_KINDS = Object.freeze(['web', 'phone', 'tablet']); // tablet = public/ipad.html
const DOORS = Object.freeze(['loopback', 'owner-session', 'device-token']);
const CONFIDENCE = Object.freeze(['local', 'fresh', 'stale']);

const STATE_RANK = Object.freeze({ active: 3, idle: 2, away: 1, gone: 0 });
const CONF_RANK = Object.freeze({ local: 2, fresh: 1, stale: 0 });
const FRAME_TYPE = 'owner-presence';

/** @typedef {{ surfaceId:string, kind:'web'|'phone'|'tablet', door:'loopback'|'owner-session'|'device-token',
 *   viewMachine:string|null, connected:boolean, visible:boolean|null,
 *   lastInputAtMs:number|null, connectedAtMs:number, disconnectedAtMs:number|null }} LocalSurface */

function finiteAgeOrInfinity(ms) {
  return ms == null || !Number.isFinite(ms) ? Infinity : Math.max(0, ms);
}

/**
 * State for one surface at nowMs; pure. Ages, not timestamps, for remote rows (inputAgeMs etc.).
 * `inputAgeMs === null` (no input ever) is treated as +Infinity, so the state is away unless gone.
 * A phone surface's visibility is taken as equal to connected.
 * @returns {'active'|'idle'|'away'|'gone'}
 */
function surfaceState({ connected, visible, inputAgeMs, disconnectedAgeMs, kind }) {
  const vis = kind === 'phone' ? !!connected : visible;
  if (!connected) {
    const d = Number.isFinite(disconnectedAgeMs) ? disconnectedAgeMs : 0;
    if (d > GRACE_MS) return 'gone';
  }
  if (vis === false) return 'away';
  const input = finiteAgeOrInfinity(inputAgeMs);
  if (input <= ACTIVE_MS) return 'active';
  if (input <= AWAY_MS) return 'idle';
  return 'away';
}

/**
 * Rank comparator over rows that carry { state, inputAgeMs, confidence, surfaceId }. A
 * view() row nests the id under `surface`, so both shapes are accepted.
 * Returns a negative number when `a` outranks `b`, so it is a total order and sorts ascending by
 * rank: state active 3 > idle 2 > away 1 > gone 0, then smaller input age, then confidence
 * local 2 > fresh 1 > stale 0, then surfaceId lexicographic ascending as a deterministic tiebreak.
 */
function compareSurfaces(a, b) {
  const ra = STATE_RANK[a.state] || 0;
  const rb = STATE_RANK[b.state] || 0;
  if (ra !== rb) return rb - ra;
  const aa = finiteAgeOrInfinity(a.inputAgeMs);
  const ab = finiteAgeOrInfinity(b.inputAgeMs);
  if (aa !== ab) return aa - ab;
  const ca = CONF_RANK[a.confidence] || 0;
  const cb = CONF_RANK[b.confidence] || 0;
  if (ca !== cb) return cb - ca;
  const ida = surfaceIdOf(a);
  const idb = surfaceIdOf(b);
  if (ida === idb) return 0;
  return ida < idb ? -1 : 1;
}

function surfaceIdOf(row) {
  if (typeof row.surfaceId === 'string') return row.surfaceId;
  if (row.surface && typeof row.surface.surfaceId === 'string') return row.surface.surfaceId;
  return '';
}

function clampAge(ms) {
  if (ms == null) return null;
  if (!Number.isFinite(ms)) return null;
  if (ms < 0) return 0;
  return ms > MAX_AGE_MS ? MAX_AGE_MS : ms;
}

/**
 * Frame validation. Returns true when `frame` is malformed. `viaInstanceId` is the delivering link's
 * peer id: the last element of hops must equal it (link identity, the rule applied to presence).
 */
function isMalformedFrame(frame, viaInstanceId) {
  if (!frame || typeof frame !== 'object') return true;
  if (frame.type !== FRAME_TYPE) return true;
  if (frame.v !== 1) return true;
  if (typeof viaInstanceId !== 'string' || !viaInstanceId) return true;
  const origin = frame.origin;
  if (!origin || typeof origin !== 'object') return true;
  if (typeof origin.instanceId !== 'string' || !origin.instanceId) return true;
  if (origin.instanceId.length > MAX_INSTANCE_ID_LEN) return true;
  const displayName = origin.displayName;
  if (displayName != null && typeof displayName !== 'string') return true;
  if (typeof frame.bootId !== 'string' || !frame.bootId) return true;
  if (!Number.isInteger(frame.seq) || frame.seq < 0) return true;
  if (!Number.isFinite(frame.sentAgeMs) || frame.sentAgeMs < 0) return true;
  if (!Number.isFinite(frame.heldMs) || frame.heldMs < 0) return true;
  if (frame.lastOwnerInputAgeMs != null) {
    if (!Number.isFinite(frame.lastOwnerInputAgeMs) || frame.lastOwnerInputAgeMs < 0) return true;
  }
  if (typeof frame.truncated !== 'boolean') return true;
  const hops = frame.hops;
  if (!Array.isArray(hops) || hops.length === 0) return true;
  if (hops[0] !== origin.instanceId) return true;
  for (const h of hops) {
    if (typeof h !== 'string' || !h) return true;
  }
  if (hops[hops.length - 1] !== viaInstanceId) return true;
  if (!Array.isArray(frame.surfaces) || frame.surfaces.length > MAX_SURFACES) return true;
  for (const s of frame.surfaces) {
    if (!s || typeof s !== 'object') return true;
    if (typeof s.surfaceId !== 'string' || !s.surfaceId) return true;
    if (!SURFACE_KINDS.includes(s.kind)) return true;
    if (!DOORS.includes(s.door)) return true;
    if (s.viewMachine != null && (typeof s.viewMachine !== 'string' || !s.viewMachine)) return true;
    if (typeof s.connected !== 'boolean') return true;
    if (s.visible != null && typeof s.visible !== 'boolean') return true;
    if (!isAgeOrNull(s.inputAgeMs)) return true;
    if (!isAgeOrNull(s.disconnectedAgeMs)) return true;
  }
  return false;
}

function isAgeOrNull(v) {
  if (v == null) return true;
  return Number.isFinite(v) && v >= 0;
}

/** Ages above MAX_AGE_MS are clamped to it, never rejected. */
function clampFrameAges(frame) {
  return {
    type: FRAME_TYPE,
    v: 1,
    origin: { instanceId: frame.origin.instanceId, displayName: frame.origin.displayName ?? null },
    bootId: frame.bootId,
    seq: frame.seq,
    sentAgeMs: clampAge(frame.sentAgeMs) || 0,
    heldMs: clampAge(frame.heldMs) || 0,
    hops: frame.hops.slice(),
    lastOwnerInputAgeMs: clampAge(frame.lastOwnerInputAgeMs),
    surfaces: frame.surfaces.map((s) => ({
      surfaceId: s.surfaceId,
      kind: s.kind,
      door: s.door,
      viewMachine: s.viewMachine ?? null,
      connected: s.connected,
      visible: s.visible ?? null,
      inputAgeMs: clampAge(s.inputAgeMs),
      disconnectedAgeMs: clampAge(s.disconnectedAgeMs),
    })),
    truncated: frame.truncated,
  };
}

function humanAge(ms) {
  if (ms == null) return null;
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h`;
}

/**
 * The LABEL of a machine in owner-facing prose (`summarize`) —
 * the ONE policy, never an instance id. Required lazily so this module keeps its "node core only"
 * LOAD shape.
 */
function ownerLabelOf(machine) {
  try {
    return require('./machine-owner-label').ownerNameOf(machine);
  } catch {
    return 'another machine'; // expected: an unwired label helper names no machine
  }
}

/**
 * Local tracker. All time from deps.now(); no timers inside (the caller ticks).
 * @param {{ selfIdentity: () => {instanceId:string, displayName:string}, now?: () => number, bootId: string }} deps
 */
function createOwnerPresence({ selfIdentity, now = Date.now, bootId } = {}) {
  if (typeof selfIdentity !== 'function') throw new TypeError('selfIdentity must be a function');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (typeof bootId !== 'string' || !bootId) throw new TypeError('bootId must be a non-empty string');

  /** @type {Map<string, LocalSurface & {lastPersistedAtMs:number|null, gonePersisted:boolean}>} */
  const local = new Map();
  /** @type {Map<string, object>} */
  const origins = new Map();
  /** @type {Map<string, object>} */
  const nameByInstance = new Map();
  /** @type {Map<string, number>} */
  const linkDownAt = new Map();
  // RESTORED rows: what a previous process persisted for THIS machine's surfaces (keyed by
  // surfaceId) and for the remote origins it had heard (keyed by `origin\u0000surface`). They render
  // as away/gone with their true age and NEVER as active/idle — the persisted state is a fact from
  // before the restart, and the model must not let an old row claim the owner is here now. A live
  // surface/origin with the same key always supersedes its restored row.
  /** @type {Map<string, object>} */
  const restoredSurfaces = new Map();
  /** @type {Map<string, object>} */
  const restoredOrigins = new Map();
  let seq = 0;
  // The per-machine last owner input survives its surface being swept — it is a tracker-level
  // fact, not a property of the live surface map.
  let localLastInputAtMs = null;
  const counters = {
    framesIn: 0,
    framesOut: 0,
    forwarded: 0,
    droppedOlder: 0,
    droppedLoop: 0,
    droppedHops: 0,
    malformed: 0,
  };

  function selfIdentityOf() {
    const s = selfIdentity() || {};
    return { instanceId: s.instanceId, displayName: s.displayName == null ? null : String(s.displayName) };
  }

  function localAges(surface, atMs) {
    const inputAgeMs = surface.lastInputAtMs == null ? null : Math.max(0, atMs - surface.lastInputAtMs);
    const disconnectedAgeMs = surface.connected
      ? null
      : surface.disconnectedAtMs == null
        ? null
        : Math.max(0, atMs - surface.disconnectedAtMs);
    return { inputAgeMs, disconnectedAgeMs };
  }

  function localStateOf(surface, atMs) {
    const { inputAgeMs, disconnectedAgeMs } = localAges(surface, atMs);
    return surfaceState({
      connected: surface.connected,
      visible: surface.visible,
      inputAgeMs,
      disconnectedAgeMs,
      kind: surface.kind,
    });
  }

  function lastOwnerInputAge(atMs) {
    if (localLastInputAtMs == null) return null;
    return Math.max(0, atMs - localLastInputAtMs);
  }

  function noteConnect(surfaceId, opts = {}) {
    if (typeof surfaceId !== 'string' || !surfaceId) throw new TypeError('surfaceId required');
    const { kind, door } = opts;
    if (!SURFACE_KINDS.includes(kind)) throw new RangeError(`unknown surface kind: ${kind}`);
    if (!DOORS.includes(door)) throw new RangeError(`unknown door: ${door}`);
    const viewMachine = opts.viewMachine === undefined ? null : opts.viewMachine;
    const t = now();
    const cur = local.get(surfaceId);
    if (cur) {
      cur.kind = kind;
      cur.door = door;
      cur.viewMachine = viewMachine;
      if (!cur.connected) {
        cur.connected = true;
        cur.connectedAtMs = t;
        cur.disconnectedAtMs = null;
        cur.gonePersisted = false;
        // A reconnect makes visibility UNKNOWN again: noteDisconnect forced it false, and keeping
        // that would pin a reconnected surface to 'away' — and, because `vis === false` wins over
        // the input age, would even hide the owner's next keystrokes until a visibility beat arrived.
        cur.visible = null;
      }
      return;
    }
    local.set(surfaceId, {
      surfaceId,
      kind,
      door,
      viewMachine,
      connected: true,
      visible: null,
      lastInputAtMs: null,
      connectedAtMs: t,
      disconnectedAtMs: null,
      lastPersistedAtMs: null,
      gonePersisted: false,
    });
  }

  function noteInput(surfaceId, opts = {}) {
    if (typeof surfaceId !== 'string' || !surfaceId) throw new TypeError('surfaceId required');
    const atMs = opts.atMs === undefined ? now() : opts.atMs;
    if (!Number.isFinite(atMs)) throw new TypeError('atMs must be finite');
    if (!local.has(surfaceId)) noteConnect(surfaceId, { kind: 'web', door: 'loopback' });
    const s = local.get(surfaceId);
    if (s.lastInputAtMs == null || atMs >= s.lastInputAtMs) s.lastInputAtMs = atMs;
    if (localLastInputAtMs == null || atMs > localLastInputAtMs) localLastInputAtMs = atMs;
  }

  function noteVisibility(surfaceId, visible) {
    const s = local.get(surfaceId);
    if (!s) return;
    s.visible = !!visible;
  }

  function noteDisconnect(surfaceId) {
    const s = local.get(surfaceId);
    if (!s || !s.connected) return;
    s.connected = false;
    s.disconnectedAtMs = now();
    s.visible = false;
  }

  function wireSurfaceRow(surface, atMs) {
    const { inputAgeMs, disconnectedAgeMs } = localAges(surface, atMs);
    return {
      surfaceId: surface.surfaceId,
      kind: surface.kind,
      door: surface.door,
      viewMachine: surface.viewMachine,
      connected: surface.connected,
      visible: surface.visible,
      inputAgeMs,
      disconnectedAgeMs,
    };
  }

  function rankedLocalRows(atMs) {
    const rows = [];
    for (const s of local.values()) {
      const row = wireSurfaceRow(s, atMs);
      rows.push({
        row,
        state: surfaceState({ ...row, kind: s.kind }),
        inputAgeMs: row.inputAgeMs,
        confidence: 'local',
        surfaceId: s.surfaceId,
      });
    }
    rows.sort(compareSurfaces);
    return rows;
  }

  /**
   * Change key: what the link module compares to decide "send now" (debounced 1 s) versus waiting
   * for the KEEPALIVE_MS tick. It covers surface identity/connection/visibility, the coarse state and
   * the last input coarsened to INPUT_BUCKET_MS, so a typing owner refreshes remote ages at most every
   * 15 s instead of on every keystroke.
   */
  function localChangeKey() {
    const t = now();
    const ranked = rankedLocalRows(t);
    return JSON.stringify([
      ranked.slice(0, MAX_SURFACES).map((r) => [r.row.surfaceId, r.row.kind, r.row.door, r.row.viewMachine,
        r.row.connected, r.row.visible,
        r.row.inputAgeMs == null ? null : Math.floor((t - r.row.inputAgeMs) / INPUT_BUCKET_MS)]),
      ranked.map((r) => r.state),
      ranked.length > MAX_SURFACES,
    ]);
  }

  /**
   * Frame builder. Every built frame is a new version (seq += 1): a receiver must accept a
   * keepalive whose ages are fresher even when nothing else changed, otherwise a still-active owner's
   * remote age would only grow (review finding). Frame volume is bounded by the caller, which
   * builds a frame only on a localChangeKey() change or on the keepalive tick.
   */
  function localFrame() {
    const t = now();
    const self = selfIdentityOf();
    const ranked = rankedLocalRows(t);
    const truncated = ranked.length > MAX_SURFACES;
    const kept = ranked.slice(0, MAX_SURFACES);
    seq += 1;
    counters.framesOut += 1;
    return {
      type: FRAME_TYPE,
      v: 1,
      origin: { instanceId: self.instanceId, displayName: self.displayName },
      bootId,
      seq,
      sentAgeMs: 0,
      heldMs: 0,
      hops: [self.instanceId],
      lastOwnerInputAgeMs: lastOwnerInputAge(t),
      surfaces: kept.map((r) => r.row),
      truncated,
    };
  }

  function effectiveSentAge(stored, atMs) {
    return stored.sentAgeMs + stored.heldMs + Math.max(0, atMs - stored.receivedAtMs);
  }

  function noteRemoteFrame(frame, { viaInstanceId, receivedAtMs = now() } = {}) {
    counters.framesIn += 1;
    if (isMalformedFrame(frame, viaInstanceId)) {
      counters.malformed += 1;
      return { accepted: false, reason: 'malformed', forward: null };
    }
    const self = selfIdentityOf();
    if (frame.origin.instanceId === self.instanceId) {
      return { accepted: false, reason: 'self', forward: null };
    }
    if (frame.hops.includes(self.instanceId)) {
      counters.droppedLoop += 1;
      return { accepted: false, reason: 'loop', forward: null };
    }
    if (frame.hops.length >= MAX_HOPS) {
      counters.droppedHops += 1;
      return { accepted: false, reason: 'hops', forward: null };
    }
    const originId = frame.origin.instanceId;
    const stored = origins.get(originId);
    if (stored) {
      const older =
        stored.bootId === frame.bootId
          ? frame.seq <= stored.seq
          : frame.sentAgeMs + frame.heldMs >= effectiveSentAge(stored, receivedAtMs);
      if (older) {
        counters.droppedOlder += 1;
        return { accepted: false, reason: 'older', forward: null };
      }
    }
    const clamped = clampFrameAges(frame);
    origins.set(originId, {
      instanceId: originId,
      displayName: clamped.origin.displayName,
      bootId: clamped.bootId,
      seq: clamped.seq,
      sentAgeMs: clamped.sentAgeMs,
      heldMs: clamped.heldMs,
      hops: clamped.hops.slice(),
      lastOwnerInputAgeMs: clamped.lastOwnerInputAgeMs,
      surfaces: clamped.surfaces.map((s) => ({ ...s })),
      receivedAtMs,
      frame: clamped,
      lastPersistedAtMs: null,
    });
    nameByInstance.set(originId, clamped.origin.displayName);
    counters.forwarded += 1;
    // The caller adds its own holding time to heldMs at send time: (sendAt - receivedAtMs).
    const forward = clampFrameAges({ ...clamped, hops: [...clamped.hops, self.instanceId] });
    return { accepted: true, reason: 'newer', forward };
  }

  function noteLinkDown(peerInstanceId) {
    // A link drop deletes nothing. The origin's row stays; only its confidence ages to 'stale'.
    linkDownAt.set(peerInstanceId, now());
  }

  function originRows(atMs) {
    const rows = [];
    for (const o of origins.values()) {
      const heardAgeMs = Math.max(0, atMs - o.receivedAtMs);
      const confidence = heardAgeMs <= STALE_MS ? 'fresh' : 'stale';
      const held = o.heldMs + heardAgeMs;
      for (const sr of o.surfaces) {
        const inputAgeMs = sr.inputAgeMs == null ? null : sr.inputAgeMs + held;
        const disconnectedAgeMs = sr.disconnectedAgeMs == null ? null : sr.disconnectedAgeMs + held;
        rows.push({
          machine: { instanceId: o.instanceId, displayName: o.displayName },
          surface: { surfaceId: sr.surfaceId, kind: sr.kind, door: sr.door, viewMachine: sr.viewMachine },
          state: surfaceState({ ...sr, inputAgeMs, disconnectedAgeMs }),
          inputAgeMs,
          confidence,
          heardAgeMs,
          viaInstanceId: o.hops.length > 1 ? o.hops[o.hops.length - 1] : o.instanceId,
          hopCount: o.hops.length,
          local: false,
        });
      }
    }
    return rows;
  }

  /**
   * Read-back. Load persisted rows (lib/owner-presence-store.js#loadOwnerPresenceRows, which is
   * exactly the `persistRows()` shape) into the model as RESTORED entries. PURE and CLOCK-FREE: the
   * rows carry absolute wall-clock ms (this machine's own clock stamped them), and `view({ nowMs })`
   * derives the age from them, so nothing here consults `now()`.
   *
   * A restored row is never active/idle — its persisted state is collapsed to `gone` (it was gone
   * when written) or `away` — and its confidence is always `stale`, so it can never outrank a live
   * surface and can never claim freshness. Idempotent per key: a re-restore overwrites the row.
   *
   * @returns {{ restored:number }}
   */
  function restore(rows = {}) {
    let restored = 0;
    for (const row of Array.isArray(rows.surfaces) ? rows.surfaces : []) {
      if (!row || typeof row.surfaceId !== 'string' || !row.surfaceId) continue;
      restoredSurfaces.set(row.surfaceId, {
        surfaceId: row.surfaceId,
        kind: SURFACE_KINDS.includes(row.kind) ? row.kind : 'web',
        door: DOORS.includes(row.door) ? row.door : 'owner-session',
        machineInstanceId: row.machineInstanceId == null ? null : String(row.machineInstanceId),
        machineDisplayName: row.machineDisplayName == null ? null : String(row.machineDisplayName),
        lastInputAtMs: Number.isFinite(row.lastInputAtMs) ? row.lastInputAtMs : null,
        gone: row.state === 'gone',
      });
      restored += 1;
    }
    for (const row of Array.isArray(rows.origins) ? rows.origins : []) {
      if (!row || typeof row.originInstanceId !== 'string' || !row.originInstanceId) continue;
      if (typeof row.surfaceId !== 'string' || !row.surfaceId) continue;
      restoredOrigins.set(`${row.originInstanceId}\u0000${row.surfaceId}`, {
        originInstanceId: row.originInstanceId,
        surfaceId: row.surfaceId,
        machineDisplayName: row.machineDisplayName == null ? null : String(row.machineDisplayName),
        kind: SURFACE_KINDS.includes(row.kind) ? row.kind : 'web',
        door: DOORS.includes(row.door) ? row.door : 'owner-session',
        lastInputAtMs: Number.isFinite(row.lastInputAtMs) ? row.lastInputAtMs : null,
        lastHeardAtMs: Number.isFinite(row.lastHeardAtMs) ? row.lastHeardAtMs : null,
        gone: row.state === 'gone',
      });
      restored += 1;
    }
    return { restored };
  }

  /** The view() rows for the restored entries, with their TRUE age at `t` and never active. */
  function restoredRows(atMs) {
    const rows = [];
    for (const r of restoredSurfaces.values()) {
      if (local.has(r.surfaceId)) continue; // a live surface supersedes its restored row
      rows.push({
        machine: { instanceId: r.machineInstanceId, displayName: r.machineDisplayName },
        surface: { surfaceId: r.surfaceId, kind: r.kind, door: r.door, viewMachine: null },
        state: r.gone ? 'gone' : 'away',
        inputAgeMs: r.lastInputAtMs == null ? null : Math.max(0, atMs - r.lastInputAtMs),
        confidence: 'stale',
        heardAgeMs: 0,
        viaInstanceId: r.machineInstanceId,
        hopCount: 1,
        local: true,
      });
    }
    for (const r of restoredOrigins.values()) {
      if (origins.has(r.originInstanceId)) continue; // a live origin frame supersedes its restored row
      rows.push({
        machine: { instanceId: r.originInstanceId, displayName: r.machineDisplayName },
        surface: { surfaceId: r.surfaceId, kind: r.kind, door: r.door, viewMachine: null },
        state: r.gone ? 'gone' : 'away',
        inputAgeMs: r.lastInputAtMs == null ? null : Math.max(0, atMs - r.lastInputAtMs),
        confidence: 'stale',
        heardAgeMs: r.lastHeardAtMs == null ? null : Math.max(0, atMs - r.lastHeardAtMs),
        viaInstanceId: r.originInstanceId,
        hopCount: 1,
        local: false,
      });
    }
    return rows;
  }

  function view({ nowMs = now() } = {}) {
    const t = nowMs;
    const self = selfIdentityOf();
    const rows = [];
    for (const r of rankedLocalRows(t)) {
      rows.push({
        machine: { instanceId: self.instanceId, displayName: self.displayName },
        surface: {
          surfaceId: r.row.surfaceId,
          kind: r.row.kind,
          door: r.row.door,
          viewMachine: r.row.viewMachine,
        },
        state: r.state,
        inputAgeMs: r.row.inputAgeMs,
        confidence: 'local',
        heardAgeMs: 0,
        viaInstanceId: self.instanceId,
        hopCount: 1,
        local: true,
      });
    }
    for (const r of originRows(t)) rows.push(r);
    for (const r of restoredRows(t)) rows.push(r);
    rows.sort((a, b) =>
      compareSurfaces({
        state: a.state,
        inputAgeMs: a.inputAgeMs,
        confidence: a.confidence,
        surfaceId: a.surface.surfaceId,
      }, {
        state: b.state,
        inputAgeMs: b.inputAgeMs,
        confidence: b.confidence,
        surfaceId: b.surface.surfaceId,
      }),
    );
    const clean = rows.map((r) => ({
      machine: r.machine,
      surface: r.surface,
      state: r.state,
      inputAgeMs: r.inputAgeMs,
      confidence: r.confidence,
      heardAgeMs: r.heardAgeMs,
    }));
    const top = rows.length ? rows[0] : null;
    const machines = [
      {
        instanceId: self.instanceId,
        displayName: self.displayName,
        lastOwnerInputAgeMs: lastOwnerInputAge(t),
        confidence: 'local',
        heardAgeMs: 0,
        hops: 1,
      },
    ];
    for (const o of origins.values()) {
      const heardAgeMs = Math.max(0, t - o.receivedAtMs);
      machines.push({
        instanceId: o.instanceId,
        displayName: o.displayName,
        lastOwnerInputAgeMs:
          o.lastOwnerInputAgeMs == null ? null : o.lastOwnerInputAgeMs + o.heldMs + heardAgeMs,
        confidence: heardAgeMs <= STALE_MS ? 'fresh' : 'stale',
        heardAgeMs,
        hops: o.hops.length,
      });
    }
    return {
      at: t,
      self,
      active: clean.length ? clean[0] : null,
      surfaces: clean,
      machines,
      summary: summarize(top),
    };
  }

  function summarize(top) {
    if (!top) return 'No owner surface known.';
    const name = ownerLabelOf(top.machine);
    const inputPart = top.inputAgeMs == null ? 'no input recorded' : `${humanAge(top.inputAgeMs)} ago`;
    let str = `Owner ${top.state} on ${name} (${top.surface.kind}, ${top.surface.door}) ${inputPart}`;
    if (!top.local) {
      const via = nameByInstance.get(top.viaInstanceId) || ownerLabelOf({ instanceId: top.viaInstanceId });
      str += `; heard ${humanAge(top.heardAgeMs)} ago via ${via}`;
      if (top.confidence === 'stale') str += ' (stale)';
    }
    str += '.';
    return str.length > 200 ? str.slice(0, 200) : str;
  }

  function sweep({ nowMs = now() } = {}) {
    const t = nowMs;
    let dropped = 0;
    for (const s of [...local.keys()]) {
      const surface = local.get(s);
      if (localStateOf(surface, t) !== 'gone') continue;
      const age = surface.disconnectedAtMs == null ? Infinity : Math.max(0, t - surface.disconnectedAtMs);
      if (age > RETAIN_MS) {
        local.delete(s);
        dropped += 1;
      }
    }
    for (const o of origins.values()) {
      const held = o.heldMs + Math.max(0, t - o.receivedAtMs);
      const kept = o.surfaces.filter((sr) => {
        if (sr.connected) return true;
        const age = sr.disconnectedAgeMs == null ? Infinity : sr.disconnectedAgeMs + held;
        return !(age > RETAIN_MS);
      });
      dropped += o.surfaces.length - kept.length;
      o.surfaces = kept;
    }
    return { dropped };
  }

  function persistRows({ nowMs = now() } = {}) {
    const t = nowMs;
    const surfaces = [];
    const originRowsOut = [];
    for (const s of local.values()) {
      const gone = localStateOf(s, t) === 'gone';
      const elapsed = s.lastPersistedAtMs == null ? Infinity : t - s.lastPersistedAtMs;
      const due = elapsed >= PERSIST_MS || (gone && !s.gonePersisted);
      if (!due) continue;
      s.lastPersistedAtMs = t;
      if (gone) s.gonePersisted = true;
      surfaces.push({
        surfaceId: s.surfaceId,
        kind: s.kind,
        door: s.door,
        viewMachine: s.viewMachine,
        connected: s.connected,
        visible: s.visible,
        lastInputAtMs: s.lastInputAtMs,
        connectedAtMs: s.connectedAtMs,
        disconnectedAtMs: s.disconnectedAtMs,
        updatedAtMs: t,
      });
    }
    for (const o of origins.values()) {
      const elapsed = o.lastPersistedAtMs == null ? Infinity : t - o.lastPersistedAtMs;
      if (elapsed < PERSIST_MS) continue;
      o.lastPersistedAtMs = t;
      originRowsOut.push({
        instanceId: o.instanceId,
        displayName: o.displayName,
        bootId: o.bootId,
        seq: o.seq,
        receivedAtMs: o.receivedAtMs,
        frameJson: JSON.stringify(o.frame),
      });
    }
    return { surfaces, origins: originRowsOut };
  }

  function stats() {
    return { ...counters };
  }

  return {
    noteConnect,
    noteInput,
    noteVisibility,
    noteDisconnect,
    localFrame,
    localChangeKey,
    noteRemoteFrame,
    noteLinkDown,
    view,
    sweep,
    persistRows,
    restore,
    stats,
  };
}

module.exports = {
  createOwnerPresence,
  surfaceState,
  compareSurfaces,
  ACTIVE_MS,
  AWAY_MS,
  GRACE_MS,
  RETAIN_MS,
  KEEPALIVE_MS,
  STALE_MS,
  PERSIST_MS,
  MAX_HOPS,
  INPUT_BUCKET_MS,
  MAX_SURFACES,
  STATES,
  SURFACE_KINDS,
  DOORS,
  CONFIDENCE,
};

'use strict';

// The PENDING
// access-ask STORE and its durable mirror, `<dataDir>/hub-bridge-pending.json`.
//
// Why this file exists: `lib/hub-bridge-access.js` owns the access DECISION and used to hold the
// pending-ask maps too. Give an ask a 24 h life measured from its LAST ask (a re-ask keeps it
// alive; there is no 600 s idle prune any more), make it survive a CTM restart, and name a decision on
// an ask that is no longer open for what actually happened (`allow`/`deny`/`expired` tombstones). The
// maps, the prune, the tombstones and the file do not fit inside that file's 1500-line ceiling
// (tools/file-size-lint.js), so they live here — the same cure `lib/hub-bridge-ttl-grants.js` (the
// TTL-grant mirror) and `lib/hub-bridge-browser-access.js` (the browser half of this same store)
// already are. `lib/hub-bridge-access.js` requires this module and delegates to it, so no caller of
// that module changes.
//
// What it owns: the non-browser ask rows (`id -> row`), their dedupe index
// (`${machineId}\u0000${callerSessionId}\u0000${tier} -> id`), the ms of each row's last ask, the
// decision/expiry TOMBSTONES, the expiry prune, and the `{v:1, rows, tombstones}` file — mode 0600,
// written tmp -> fsync -> rename on a chained async write, hydrated ONCE per process before the first
// synchronous ask/read.
//
// What it deliberately does NOT own: the BROWSER asks (`kind:'browser'`, owned by
// lib/hub-bridge-browser-access.js — they share the same Map so the toolbar and the inbox render one
// list, but this store never creates, indexes, prunes or persists one), the deny LATCH (still
// in-memory in lib/hub-bridge-access.js), and the decision itself, which stays there.
//
// The store is a factory over that explicit interface, so a test can drive it with an injected clock,
// an injected data dir and an injected synchronous reader and never touch a real one.

const fs = require('node:fs');
const path = require('node:path');

const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');
const { createCoalescingWriter } = require('./hub-bridge-pending-writer');

// The asks' own file. SEPARATE from the trust file and from the TTL-grant file — a corrupt
// ephemeral ask list must never break a trust read, and a trust PUT must never carry asks through.
const PENDING_FILE = 'hub-bridge-pending.json';
// How long an ask lives, measured from its LAST ask. The 30 s chrome-door poll is a dedupe hit,
// so a session that is still asking keeps its row indefinitely; only the 24 h of silence ends it.
const PENDING_TTL_SEC = 86400;
// The IDLE
// rule. A session that ENDS (or simply stops waiting) issues no re-ask and no status read, so before
// this its card stayed open for up to 24 h inviting taps from an owner with nobody on the other end.
// An ask now also closes 30 min after its last ACTIVITY — a raise, a dedupe hit, or a
// `memda_owner_ask_status` read (which is the proof someone still waits). 1800000 = 3 × the longest
// status long-poll (`waitMs <= 600000`), so a caller that keeps checking never loses its row.
const ASK_IDLE_TTL_MS = 1800000;
// How long a decided (or expired) id is remembered, so a decision on a vanished ask is answered
// with what happened to it rather than with a guess.
const TOMBSTONE_TTL_SEC = 86400;
// A row whose `askedAt` is further ahead than this is a clock artefact, not an ask — it is dropped
// at hydrate rather than trusted for 24 h (the same slack the TTL-grant store's future guard uses).
const FUTURE_SLACK_MS = 60_000;
// The one-line human summary an ask carries: the first 120 chars of the command or path.
const SUMMARY_MAX = 120;
// The two DIAGNOSTIC markers a pending
// access row carries — WHO framed the request (`source`) and over WHICH lane it arrived (`lane`). Both
// are SENDER-SUPPLIED, so a closed vocabulary is all they may ever be: a value outside it is stored as
// the catch-all ('other' for `source`, '' for `lane`), never echoed back. NEITHER is ever read by a
// decision — they are recorded on the row and nowhere else.
const PENDING_SOURCE_VALUES = Object.freeze(['chrome-door', 'memda-tool', 'other']);
const PENDING_LANE_VALUES = Object.freeze(['control', 'peer', 'demand', 'relay']);
// The bound on either marker. The vocabulary above already caps a stored value at 11 chars; this is the
// bound on what a sender may hand in before it is treated as unrecognised.
const PENDING_MARKER_MAX = 32;
// The only three things that can happen to an ask.
const TOMBSTONE_OUTCOMES = Object.freeze(['allow', 'deny', 'expired']);

/**
 * The bounded `source` a pending row records — one of PENDING_SOURCE_VALUES, or ''
 * when the sender named none. A value outside the vocabulary (an over-long string included) is the
 * catch-all 'other': "something framed this ask and we do not recognise it" is the honest record, and
 * echoing an unbounded sender string back into the row (and every rendered card) is not.
 */
function boundPendingSource(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (raw.length > PENDING_MARKER_MAX) return 'other';
  return PENDING_SOURCE_VALUES.includes(raw) ? raw : 'other';
}

/**
 * The bounded `lane` a pending row records — one of PENDING_LANE_VALUES, or '' when
 * the lane could not be determined (an unknown link kind, or a caller that is not the dispatcher).
 * Never a free-form string, for the same reason as `boundPendingSource`.
 */
function boundPendingLane(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || raw.length > PENDING_MARKER_MAX) return '';
  return PENDING_LANE_VALUES.includes(raw) ? raw : '';
}

/**
 * The absolute instant an ask closes — the EARLIER of the idle rule
 * (`lastActivityAt + ASK_IDLE_TTL_MS`) and the hard 24 h cap (`askedAt + PENDING_TTL_SEC * 1000`).
 * A row that never carried a `lastActivityAt` (an older file) reads its ask stamp instead, which is
 * the most conservative reading of "last activity". Pure: the frame's `expiresAt` rider and the
 * refusal's `askExpiresAt` are both this number, so the card and the refusal can never disagree.
 *
 * @param {{askedAt?: number, lastActivityAt?: number}} row
 * @returns {number} the ms instant the ask closes
 */
function expiresAtOf(row) {
  // `askedAt` first, then the ask's creation stamp: a file written before the stamp existed carries
  // only `at`, and an older row is never given a longer life than the one it was asked with.
  const raw = row == null ? undefined : (row.askedAt == null ? row.at : row.askedAt);
  const asked = Number(raw) || 0;
  const activity = Number(row && row.lastActivityAt);
  const base = Number.isFinite(activity) && activity >= 0 ? activity : asked;
  return Math.min(base + ASK_IDLE_TTL_MS, asked + PENDING_TTL_SEC * 1000);
}

/**
 * The ask IDLE CLOCK — one
 * monotonic "last activity" stamp per open ask, plus the two reads the store serves from it. The stamps
 * live BESIDE the rows in its own Map, never ON them, so a row's wire shape (which the suite pins key
 * by key) is byte-for-byte what it was; `expiresAtOf` is the only reader that cares.
 *
 * A module-level factory on purpose: the store factory's own-line budget is measured by the code it
 * holds itself, and the bookkeeping added is exactly the part that deserves a seam of its own —
 * the store composes this clock instead of growing a second stamp map inside its own body.
 *
 * @param {object} deps
 * @param {Map<string, object>} deps.pending  the store's row map (read only for the browser-row guard)
 * @param {Map<string, number>} deps.askedAt  the store's ask-stamp map — the conservative fallback
 * @param {() => number} deps.now             the store's clock, read only when a caller sends no `at`
 * @param {() => void} deps.persist           the store's coalesced mirror write
 * @param {() => void} deps.hydrate           the store's one-shot hydrate (both public reads need it)
 * @returns {{get: Function, stamp: Function, delete: Function, clear: Function, expiresAtOfId: Function,
 *   noteActivity: Function}}
 */
function createActivityClock({ pending, askedAt, now, persist, hydrate }) {
  // id -> ms. Its own map: the stamps are never a field of the row.
  const stamps = new Map();

  /** The raw stamp for `id`, or null when it has none (0 is a real instant, so null is the absence). */
  function rawOf(id) {
    const act = Number(stamps.get(id));
    return Number.isFinite(act) && act >= 0 ? act : null;
  }

  /** One row's last-activity stamp, falling back to its ask stamp (an earlier row carries none). */
  function get(id, asked) {
    const act = rawOf(id);
    return act === null ? asked : act;
  }

  /** Record activity at `at`. Never moves BACKWARDS: a stale caller cannot shorten a row's life. */
  function stamp(id, at) {
    const act = rawOf(id);
    stamps.set(id, act === null ? at : Math.max(act, at));
  }

  return {
    get,
    stamp,
    delete: (id) => stamps.delete(id),
    clear: () => { stamps.clear(); },

    /**
     * The absolute instant this open ask closes — `expiresAtOf` over the row's own
     * two stamps — or null when the id names no open row. The frame's `expiresAt` rider is this number,
     * so the hub's stale-set drop and the holder's own prune agree to the millisecond.
     * @returns {number|null}
     */
    expiresAtOfId(id) {
      hydrate();
      const key = String(id || '');
      if (!pending.has(key)) return null;
      const asked = Number(askedAt.get(key));
      if (!Number.isFinite(asked)) return null;
      return expiresAtOf({ askedAt: asked, lastActivityAt: get(key, asked) });
    },

    /**
     * The proof someone still waits on this ask — a `memda_owner_ask_status` read
     * that named it. Re-stamps the row's idle clock (and persists, so a restart keeps the reprieve).
     * A no-op for an unknown id or a browser row (the browser store owns its own TTL). A non-finite `at`
     * reads the store's own clock.
     * @returns {boolean} whether a stamp was recorded
     */
    noteActivity(id, at) {
      hydrate();
      const key = String(id || '');
      const row = pending.get(key);
      if (!row || row.kind === 'browser') return false;
      const ms = Number(at);
      stamp(key, Number.isFinite(ms) && ms >= 0 ? ms : now());
      void persist();
      return true;
    },
  };
}

/**
 * The open READ row an `exec` row merges with —
 * the SAME machine AND the SAME non-empty caller session, never a browser row — or null. Requires a
 * caller session on the exec row: two unrelated rows that both lack one must never be merged into a
 * single card. Module-level (not a closure of the store factory) so the factory keeps its own-line
 * budget; `rows` is any iterable of rows, the same one the factory's `pending` map yields.
 */
function mergedReadPartner(row, rows) {
  if (!row || row.kind === 'browser' || row.tier !== 'exec' || !String(row.callerSessionId || '')) return null;
  for (const other of rows) {
    if (other.kind === 'browser' || other.tier !== 'read') continue;
    if (other.machineId !== row.machineId || other.callerSessionId !== row.callerSessionId) continue;
    return other;
  }
  return null;
}

/**
 * One persisted ask row, or null when it is not one. `kind:'browser'` rows are never stored here, and a
 * row missing its identity or its ask stamp is dropped rather than restored half-read. Module-level for
 * the same reason as the helpers above: it reads nothing but its argument and this module's constants —
 * the store factory's own-line budget is measured by the code it holds itself.
 * @returns {{row: object, askedAt: number, lastActivityAt: number}|null}
 */
function sanitizeRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.kind === 'browser') return null;
  const id = String(raw.id || '');
  const machineId = String(raw.machineId || '');
  const callerSessionId = String(raw.callerSessionId || '');
  const tier = String(raw.tier || '');
  if (!id || !machineId || !callerSessionId || !tier) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at < 0) return null;
  // The file's `askedAt` is the TTL's origin. A row written by a version that had none falls
  // back to `at` (the ask's creation), which is the most conservative reading of "last asked".
  const stamp = Number(raw.askedAt);
  const asked = Number.isFinite(stamp) && stamp >= 0 ? stamp : at;
  // The idle clock's origin. A file written by an older build has no `lastActivityAt`, so
  // it falls back to the ask stamp — an older row is never given a longer life than it had.
  const seen = Number(raw.lastActivityAt);
  const activity = Number.isFinite(seen) && seen >= 0 ? seen : asked;
  const row = {
    id,
    machineId,
    machineName: String(raw.machineName || ''),
    callerSessionId,
    tier,
    op: String(raw.op || ''),
    summary: String(raw.summary || '').slice(0, SUMMARY_MAX),
    at,
    // The two diagnostic markers, bounded on the way IN as well as on the way out.
    source: boundPendingSource(raw.source),
    lane: boundPendingLane(raw.lane),
  };
  if (typeof raw.callerSessionTitle === 'string' && raw.callerSessionTitle) {
    row.callerSessionTitle = String(raw.callerSessionTitle).slice(0, SUMMARY_MAX);
  }
  return { row, askedAt: asked, lastActivityAt: activity };
}

/** One persisted tombstone, or null when it is not one. Pure, and module-level for the same reason. */
function sanitizeTombstone(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  const outcome = String(raw.outcome || '');
  const at = Number(raw.at);
  if (!id || !TOMBSTONE_OUTCOMES.includes(outcome) || !Number.isFinite(at) || at < 0) return null;
  return { id, outcome, at };
}

/**
 * The pending-ask store.
 *
 * @param {object} deps
 * @param {() => number} deps.now               the injected clock (ms)
 * @param {() => string} deps.dataDir           the resolved data dir the file lives in
 * @param {() => boolean} deps.configured       whether the caller is configured at all (an unconfigured
 *                                              store has no data dir of its own: nothing to hydrate)
 * @param {() => string} deps.randomUUID        the row id generator
 * @param {(file: string) => (string|null)} deps.readTextFile  the ONE synchronous read of the pending
 *                                              file (null when it does not exist). Injected so the
 *                                              store publishes no synchronous filesystem call itself.
 * @param {number} deps.fileMode                the owner-only mode (0600)
 * @param {(frame: object) => void} deps.broadcast          a NEW ask's fan-out
 * @param {(ids: string[]) => void} deps.broadcastCleared   one cleared frame per removal batch
 * @param {(reason: string) => void} deps.noteOwnerAskChange  a NEW ask dirtying the owner-ask outbox
 * @param {(row: object) => void} deps.forgetBrowserRow     drops a browser row's own index entry
 * @param {(row: object) => void} deps.audit                the caller's audit writer
 * @returns {object} the store
 */
function createPendingStore(deps) {
  // id -> row. SHARED with lib/hub-bridge-browser-access.js (its `kind:'browser'` rows live in this
  // same Map, because the toolbar and the need-you inbox render one list); this store creates, indexes,
  // prunes and persists only the non-browser rows.
  const pending = new Map();
  // `${machineId}\u0000${callerSessionId}\u0000${tier}` -> id. One row per ask, without a scan.
  const index = new Map();
  // id -> the ms of the last time that row was ASKED for (its creation, or a dedupe hit). Kept BESIDE
  // the row, never ON it, so the row's wire shape (which the existing suite pins key by key) is
  // byte-for-byte what it was. It is the file's `askedAt`.
  const askedAt = new Map();
  // Id -> {outcome, at}. What a decision on an id that is no longer open is answered from.
  const tombstones = new Map();
  // The file is hydrated ONCE per process, lazily, before the first synchronous ask/read.
  let hydrated = false;
  // The test seam's flag: the DEFAULT `reset()` starts from a clean data dir, so the next hydrate must
  // ignore whatever a previous test left in the file. A flag rather than a delete on purpose — this
  // module publishes no synchronous filesystem call of its own for a teardown to race.
  let diskStale = false;
  // The mirror's COALESCING write machinery — at most ONE snapshot waits behind the write in
  // flight, and it is always the NEWEST, so a burst that dedupes to ONE row costs O(1) writes. See
  // lib/hub-bridge-pending-writer.js for the bound and why; this store only snapshots, enqueues and
  // awaits it. `writer.settled()` is what `settled()` (the tests' `flushPending`) returns, and
  // `writer.reset()` voids any snapshot taken before a reset.
  const writer = createCoalescingWriter({ writeFile, audit: deps.audit });

  const nowMs = () => Number(deps.now()) || 0;

  // The idle clock above — the stamp map the idle prune, `request`'s re-ask and the
  // two public reads (`noteActivity`, `expiresAtOf`) all go through. Constructed after `nowMs` so the
  // reads that need a clock of their own can borrow this store's; `persist`/`hydrate` are hoisted
  // declarations, so the lazy references below are safe at construction time.
  const idleClock = createActivityClock({ pending, askedAt, now: nowMs, persist: () => persist(), hydrate });

  /** The asks' absolute path — `<dataDir>/hub-bridge-pending.json`. */
  function filePath() {
    return path.join(deps.dataDir(), PENDING_FILE);
  }

  /** The dedupe key of one ask: one open row per (machineId, callerSessionId, tier). */
  function pendingKey(machineId, callerSessionId, tier) {
    return `${machineId}\u0000${callerSessionId}\u0000${tier}`;
  }

  /** The triples of one row — what the index and the deny latch are keyed by. */
  function keyOfRow(row) {
    return pendingKey(row.machineId, row.callerSessionId, row.tier);
  }

  /**
   * Remember what happened to an id for TOMBSTONE_TTL_SEC. The outcome vocabulary is closed — an
   * unknown outcome records nothing (never a fabricated "Decided").
   * @returns {boolean} whether a tombstone was recorded
   */
  function recordTombstone(id, outcome) {
    const key = String(id || '');
    if (!key || !TOMBSTONE_OUTCOMES.includes(outcome)) return false;
    tombstones.set(key, { outcome, at: nowMs() });
    return true;
  }

  /**
   * Every LIVE ask row this store owns, each with the two stamps its life is measured from —
   * expired rows skipped (a write PRUNES them from the file too).
   */
  function snapshotRows(now) {
    const rows = [];
    for (const [id, row] of pending.entries()) {
      if (row.kind === 'browser') continue; // never stored here (lib/hub-bridge-browser-access.js owns them)
      const stamp = Number(askedAt.get(id));
      if (!Number.isFinite(stamp)) continue;
      const activity = idleClock.get(id, stamp);
      if (expiresAtOf({ askedAt: stamp, lastActivityAt: activity }) <= now) continue;
      rows.push({ ...row, askedAt: stamp, lastActivityAt: activity });
    }
    return rows;
  }

  /** Every LIVE tombstone, lapsed ones skipped. */
  function snapshotTombstones(now) {
    const rows = [];
    for (const [id, tomb] of tombstones.entries()) {
      if (tomb.at + TOMBSTONE_TTL_SEC * 1000 <= now) continue;
      rows.push({ id, outcome: tomb.outcome, at: tomb.at });
    }
    return rows;
  }

  /** Write `{v:1, rows, tombstones}` atomically — sibling tmp, fsync, rename — mode 0600. */
  async function writeFile(payload) {
    const file = filePath();
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: deps.fileMode });
    return payload;
  }

  /**
   * Mirror the current ask state to disk, coalesced (see lib/hub-bridge-pending-writer.js). The
   * snapshot is taken at ENQUEUE time — the row set this write is about is the set at the moment of the
   * call. NEVER rejects — an ask stays live through a disk error and the failure is REPORTed as an audit
   * row — so the synchronous callers below can fire it and move on.
   * @returns {Promise<{ok:true}|{ok:false, error:Error}>}
   */
  function persist() {
    return writer.persist({ v: 1, rows: snapshotRows(nowMs()), tombstones: snapshotTombstones(nowMs()) });
  }

  /**
   * Hydrate the store from its file ONCE, before the first ask/read. A row is dropped when it is
   * malformed, already past its TTL, or asked for more than 60 s in the future (a clock artefact); a
   * lapsed tombstone is dropped too. One audit row records the outcome.
   */
  function hydrate() {
    if (hydrated) return;
    // An unconfigured store (a bare unit test) has no data dir of its own: nothing to hydrate, and the
    // flag stays clear so a later configure() still gets its one hydrate.
    if (!deps.configured()) return;
    hydrated = true;
    // The test seam: a default reset() starts from a clean data dir, so this process's first hydrate
    // reads nothing. The flag is consumed here, so a later `{keepDisk:true}` reset still restarts.
    if (diskStale) {
      diskStale = false;
      return;
    }
    let text = null;
    try {
      text = deps.readTextFile(filePath());
    } catch (error) {
      deps.audit({ kind: 'pending_restore', ok: false, reason: 'unreadable' });
      return;
    }
    if (text === null || text === undefined) return; // nothing was ever persisted — a normal first boot
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null; // REPORT via the ok:false row below: a half-written or hand-broken file restores nothing
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.rows)) {
      deps.audit({ kind: 'pending_restore', ok: false, reason: 'invalid' });
      return;
    }
    const now = nowMs();
    const dropped = { expired: 0, futureDated: 0, invalid: 0 };
    let kept = 0;
    for (const raw of parsed.rows) {
      const entry = sanitizeRow(raw);
      if (!entry) {
        dropped.invalid += 1;
        continue;
      }
      // A row is past its life when EITHER clock has run out — the 30 min idle rule or
      // the 24 h hard cap (`expiresAtOf` is the earlier of the two).
      if (expiresAtOf(entry) <= now) {
        dropped.expired += 1;
        continue;
      }
      if (entry.askedAt > now + FUTURE_SLACK_MS) {
        dropped.futureDated += 1;
        continue;
      }
      pending.set(entry.row.id, entry.row);
      index.set(keyOfRow(entry.row), entry.row.id);
      askedAt.set(entry.row.id, entry.askedAt);
      idleClock.stamp(entry.row.id, entry.lastActivityAt);
      kept += 1;
    }
    for (const raw of Array.isArray(parsed.tombstones) ? parsed.tombstones : []) {
      const tomb = sanitizeTombstone(raw);
      if (!tomb) continue;
      if (tomb.at + TOMBSTONE_TTL_SEC * 1000 <= now) continue;
      tombstones.set(tomb.id, { outcome: tomb.outcome, at: tomb.at });
    }
    deps.audit({ kind: 'pending_restore', ok: true, kept, dropped });
  }

  /**
   * Create or REUSE the single open ask for (machineId, callerSessionId, tier) and broadcast it
   * ONLY when it is new (an agent polling in a loop must not spam the toolbar). A DEDUPE HIT is a fresh
   * ask: it re-stamps the row's last-ask clock (which is what keeps a `askedAt + TTL` row alive) and
   * persists, but keeps the row it found — the row records which sender OPENED the ask.
   * @returns {object} the open row
   */
  function request(input = {}) {
    hydrate();
    const machineId = String(input.machineId || '');
    const callerSessionId = String(input.callerSessionId || '');
    const tier = String(input.tier || '');
    const key = pendingKey(machineId, callerSessionId, tier);
    const now = nowMs();
    const existingId = index.get(key);
    if (existingId && pending.has(existingId)) {
      askedAt.set(existingId, now);
      idleClock.stamp(existingId, now); // A re-ask IS activity — the idle clock restarts
      void persist(); // The refreshed stamp is what a restart must keep
      return pending.get(existingId);
    }
    const title = typeof input.callerSessionTitle === 'string' ? input.callerSessionTitle : '';
    const row = {
      id: deps.randomUUID(),
      machineId,
      machineName: String(input.machineName || ''),
      callerSessionId,
      tier,
      op: String(input.op || ''),
      summary: String(input.summary || '').slice(0, SUMMARY_MAX),
      at: now,
      // Additive, diagnostic-only markers (the earlier keys above keep their order).
      source: boundPendingSource(input.source),
      lane: boundPendingLane(input.lane),
      ...(title ? { callerSessionTitle: title } : {}), // Recorded when a frame carried one, never a decision input
    };
    pending.set(row.id, row);
    index.set(key, row.id);
    askedAt.set(row.id, now);
    idleClock.stamp(row.id, now); // A mint is the first activity
    deps.broadcast({ type: 'hub-bridge-pending', pending: row });
    deps.noteOwnerAskChange('access'); // A NEW ask is an owner ask (the reuse path returned above)
    void persist();
    return row;
  }

  /** The open row with this id, or null. */
  function get(id) {
    hydrate();
    return pending.get(String(id || '')) || null;
  }

  /**
   * Every OPEN ask of the SHARED pending list, in insertion order — this store's own rows AND the
   * browser asks (`kind:'browser'`) that lib/hub-bridge-browser-access.js keeps in the SAME map, because
   * the toolbar and the need-you inbox render one list. This store never creates, indexes, prunes or
   * persists a browser row; it only reports it here.
   * @returns {Array<object>} a copy of each row
   */
  function list({ machineId } = {}) {
    hydrate();
    const rows = [...pending.values()];
    const id = String(machineId || '');
    return (id ? rows.filter((row) => row.machineId === id) : rows).map((row) => ({ ...row }));
  }

  /**
   * Drop every open row the predicate accepts, in ONE cleared frame per batch (the rule), and
   * remember each one it removed (a grant/trust that answers an ask writes `allow`). A
   * `kind:'browser'` row is removed from the shared map and handed to the browser half to forget its own
   * index entry, but it gets no tombstone here — its decision belongs to the browser store.
   * @param {(row: object) => boolean} predicate which rows this clear answers
   * @returns {string[]} the ids that were removed
   */
  function clear(predicate) {
    hydrate();
    const cleared = [];
    for (const [id, row] of [...pending.entries()]) {
      if (!predicate(row)) continue;
      pending.delete(id);
      if (row.kind === 'browser') {
        deps.forgetBrowserRow(row);
      } else {
        askedAt.delete(id);
        idleClock.delete(id);
        index.delete(keyOfRow(row));
        recordTombstone(id, 'allow');
      }
      cleared.push(id);
    }
    if (cleared.length) {
      // One frame per removal batch, and none at all when nothing was removed.
      deps.broadcastCleared(cleared);
      void persist();
    }
    return cleared;
  }

  /**
   * Clear ONE open ask (the toolbar's Deny) and remember it as `deny`. Returns the removed row, or
   * null when there was none — the caller records its own deny latch from it.
   * @returns {object|null} the row that was removed
   */
  function deny(id) {
    hydrate();
    const key = String(id || '');
    const row = pending.get(key);
    if (!row) return null;
    pending.delete(key);
    if (row.kind === 'browser') {
      deps.forgetBrowserRow(row);
    } else {
      askedAt.delete(key);
      idleClock.delete(key);
      index.delete(keyOfRow(row));
      recordTombstone(key, 'deny');
    }
    // The toolbar hides this row's banner on the frame, not on a re-read.
    deps.broadcastCleared([key]);
    void persist();
    return row;
  }

  /**
   * Deny a MERGED card's row AND the `read` row it merged with (the module-level
   * `mergedReadPartner` scan owns the scoping rule), tombstoning each `deny` in one cleared frame.
   * @returns {object[]} the rows that were removed (empty when the id was already gone)
   */
  function denyMerged(id) {
    hydrate();
    const first = pending.get(String(id || ''));
    if (!first) return [];
    // The merge partner is the module-level scan above; `first` alone when there is none.
    const partner = mergedReadPartner(first, pending.values());
    const rows = partner ? [first, partner] : [first];
    for (const row of rows) {
      pending.delete(row.id);
      if (row.kind === 'browser') {
        deps.forgetBrowserRow(row);
      } else {
        askedAt.delete(row.id);
        idleClock.delete(row.id);
        index.delete(keyOfRow(row));
        recordTombstone(row.id, 'deny');
      }
    }
    deps.broadcastCleared(rows.map((row) => row.id));
    void persist();
    return rows;
  }

  /**
   * Drop every ask whose life has run out — 30 min of silence since its last
   * activity, OR the 24 h hard cap — its index entry included, in ONE cleared frame, and remember each as
   * `expired`. Browser rows are NOT touched — the browser store owns their TTL.
   * @returns {string[]} the ids that were pruned
   */
  function pruneExpired() {
    hydrate();
    const now = nowMs();
    const cleared = [];
    for (const [id, row] of [...pending.entries()]) {
      if (row.kind === 'browser') continue;
      const stamp = Number(askedAt.get(id));
      // A row with no stamp at all is not aged out: it ages out rows it can see being asked about,
      // never a row that some future path put in the map without going through `request`.
      if (!Number.isFinite(stamp)) continue;
      if (expiresAtOf({ askedAt: stamp, lastActivityAt: idleClock.get(id, stamp) }) > now) continue;
      pending.delete(id);
      askedAt.delete(id);
      idleClock.delete(id);
      index.delete(keyOfRow(row));
      recordTombstone(id, 'expired');
      cleared.push(id);
    }
    if (cleared.length) {
      deps.broadcastCleared(cleared);
      void persist();
    }
    return cleared;
  }

  /** Record a tombstone for one id. @returns {boolean} whether it was recorded */
  function tombstone(id, outcome) {
    if (!recordTombstone(id, outcome)) return false;
    void persist();
    return true;
  }

  /**
   * What happened to this id, or null while it is still open (or was never seen). A lapsed
   * tombstone is dropped as it is seen.
   * @returns {{outcome: string, at: number}|null}
   */
  function tombstoneOf(id) {
    hydrate();
    const key = String(id || '');
    const tomb = tombstones.get(key);
    if (!tomb) return null;
    if (tomb.at + TOMBSTONE_TTL_SEC * 1000 <= nowMs()) {
      tombstones.delete(key);
      return null;
    }
    return { outcome: tomb.outcome, at: tomb.at };
  }

  /** The promise every queued write resolves through (the tests' `flushPending`). */
  function settled() {
    return writer.settled();
  }

  /**
   * Tests only. Clears the rows, the index, the stamps, the tombstones and the hydrate flag.
   *
   * The test seam: `{keepDisk: true}` is a PROCESS RESTART — everything in memory goes, the file on
   * disk stays, exactly as `restart-ctm.sh` would leave it. The default leaves the file alone too and
   * marks it STALE, so the next hydrate ignores it: a test that does not opt in starts from a clean dir
   * without this module ever calling the filesystem.
   */
  function reset({ keepDisk = false } = {}) {
    pending.clear();
    index.clear();
    askedAt.clear();
    idleClock.clear();
    tombstones.clear();
    hydrated = false;
    diskStale = !keepDisk;
    // A snapshot taken BEFORE this reset is void, and `settled()` keeps covering a write already in
    // flight — see lib/hub-bridge-pending-writer.js's reset() for both halves and why.
    writer.reset();
  }

  return {
    pending,
    filePath,
    pendingKey,
    hydrate,
    persist,
    settled,
    request,
    get,
    list,
    clear,
    deny,
    denyMerged,
    pruneExpired,
    // The two reads the idle clock owns — `noteActivity` (a status read is the proof
    // someone still waits) and `expiresAtOf` (the instant the row closes).
    noteActivity: idleClock.noteActivity,
    expiresAtOf: idleClock.expiresAtOfId,
    tombstone,
    tombstoneOf,
    reset,
  };
}

module.exports = {
  PENDING_FILE,
  PENDING_TTL_SEC,
  ASK_IDLE_TTL_MS,
  expiresAtOf,
  TOMBSTONE_TTL_SEC,
  FUTURE_SLACK_MS,
  SUMMARY_MAX,
  PENDING_SOURCE_VALUES,
  PENDING_LANE_VALUES,
  PENDING_MARKER_MAX,
  TOMBSTONE_OUTCOMES,
  boundPendingSource,
  boundPendingLane,
  createPendingStore,
};

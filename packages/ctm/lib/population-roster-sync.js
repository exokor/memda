'use strict';

// The roster sync:
// the MEMBER half of the role-owned roster.
//
// THE DEFECT THIS CLOSES. A member's address facts reached the rest of the fleet exactly ONCE — at
// join (`announceMembership`, lib/api/machine-directory-pairing.js) — and no member ever read the
// directory back. When the primary moved to another box nothing re-announced to it, the
// new primary kept the DEAD forward rows it held for its members, and every member kept its own stale
// copy: the access hub listed no box but itself.
//
// WHAT THIS MODULE IS. On the EXISTING population interest tick (the 30 s round in
// lib/population-runtime.js — no new timer) a member
//   Resolves its authority LIVE as `assignment.coordinatorIds[0]` on every call — never a
//        machine name, never "the hub that dialled me", never a cached id across an assignment change.
//        A machine that IS the primary does nothing at all: it already holds the roster.
//   re-announces `selfRecordNow()` (with its `rev`) through lib/population-directory.js
//        `announceToPrimary` (which already rides the link → direct → relay ladder) when ANY
//        relevant fact moved: the record digest, the assignment digest, the primary id, nothing was
//        acknowledged since boot, or the last read showed the primary holding no row / an older rev
//        for us.
//   Reads the primary's directory back, ETag-conditional, AT MOST every DIRECTORY_SYNC_MS (300 s)
//        and IMMEDIATELY after an assignment change. On a 200 it applies every row that is not ours
//        through the SAME rev merge rule the receiver uses (`applyMemberUpsert`): a new id
//        is added, a newer rev replaces, an older rev is ignored, nothing is ever deleted, and our own
//        row is never touched. Learned ids are added to the pool member set additively. A 304 changes
//        nothing.
//   A synced row never takes a `<name>.localhost` / loopback url as its address — the url list is
//        passed through `dialableUrls` and a row with nothing left is skipped, never stored with a
//        dead forward as its address.
//
// LEAF DISCIPLINE. This module requires the directory core and two pure leaf helpers only; every
// environment it cannot require for itself (the self record, the owner db, the pool, the per-target
// peer credential) arrives as an injected dependency, exactly as lib/population-runtime.js does it —
// which is also what lets the whole policy be driven here with fakes and no socket.
//
// ERRORS ARE REPORTED, NEVER SWALLOWED AND NEVER RETHROWN: a directory failure must not fail the
// interest round that called it, and a per-row refusal must not abandon the rest of the page. Every
// such path reports through console.error (the disposition the silent-catch rules require).

const { validateAssignment, storedAssignmentDigest } = require('./population-contract');
const { recordDigest, normalizeRecordRev, dialableUrls } = require('./population-self-record');
const directory = require('./population-directory');

// The steady-state read cadence — one conditional read per member per 5 minutes.
const DIRECTORY_SYNC_MS = 300000;
// A defensive ceiling on one page set: readDirectory already bounds its walk (DIRECTORY_READ_MAX_PAGES
// x DIRECTORY_PAGE_MAX); this only stops a caller-injected reader from feeding an unbounded array.
const MAX_READ_ROWS = 4096;

/** The monotonic clock the read cadence is measured on (a wall-clock jump never buys a read). */
function _monotonicNow() {
  return (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

/** Call an injected reader: a missing one, or one that throws, is "no value" — never fatal. */
function _call(fn, fallback = null) {
  if (typeof fn !== 'function') return fallback;
  try {
    return fn();
  } catch {
    // expected: an unreadable injected reader is "no value", never an invented one (the same
    // disposition every other injected facade in this codebase takes).
    return fallback;
  }
}

/** Resolve a dependency that may be injected as a value or as a thunk (both spellings are in-tree). */
function _resolve(source, fallback = null) {
  if (typeof source === 'function') return _call(source, fallback);
  return source === undefined ? fallback : source;
}

/**
 * The label a refusal log line prints. The verdict's own `code` is what the
 * round reports; when the verdict also carries a `cause` (the underlying transport code the directory
 * ladder collapsed into `directory_transport_failed`), it is named too — so a log reads
 * `directory_transport_failed (cause machine_tls_pin_mismatch)` instead of hiding the real fault.
 */
function _refusalLabel(verdict, fallback = 'directory_transport_failed') {
  const code = String((verdict && verdict.code) || fallback);
  const cause = String((verdict && verdict.cause) || '');
  return cause ? `${code} (cause ${cause})` : code;
}

function _defaultDeps() {
  return {
    // The ONE live configuration reader — the same facade the interest round and the owner
    // routes read, so a coordinator switch is honoured by the very next tick.
    configuration: () => directory.currentConfiguration(),
    selfInstanceId: () => directory.selfInstanceId(),
    // The record this machine authors. Injected: lib/api/machine-pool.js owns the self facts.
    selfRecord: null,
    // The per-target peer credential — never a caller-supplied URL or token.
    peerHeaders: () => ({}),
    // The carriers, injected so a test can drive the ladder without a socket.
    announceToPrimary: (args) => directory.announceToPrimary(args),
    readDirectory: (args) => directory.readDirectory(args),
    // The row writer. When absent the receiver merge rule is used verbatim (see `_applyOne`).
    applyRow: null,
    db: null,
    pool: null,
    noteRegistryChanged: null,
    transport: null,
    now: _monotonicNow,
  };
}

/** Keep only own, defined keys — a `null` dep is a missing dep, never an override. */
function _normalizeDeps(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  return out;
}

/**
 * The self record to announce, normalized — or `null` when this machine has none (an unwired or
 * not-yet-ready member). A record whose `instanceId` is not a strict id names no member and is
 * refused by NAME rather than announced as a nameless row.
 */
function _selfRecordOrNull(deps) {
  const raw = _call(deps.selfRecord, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!directory.isStrictId(raw.instanceId)) return null;
  return raw;
}

/**
 * Does ANY relevant fact say "announce"? Every clause is a fact about the LAST acknowledged
 * announce or the LAST read — never about a machine name, never about `hub.enabled`.
 */
function _announceReason({ lastAck, lastRead, primary, assignmentDigestNow, record, recordDigestNow }) {
  if (!record) return 'no_self_record';
  if (!lastAck) return 'never_acknowledged'; // nothing acknowledged since boot
  if (lastAck.primaryId !== primary) return 'primary_changed';
  if (lastAck.assignmentDigest !== assignmentDigestNow) return 'assignment_changed';
  if (lastAck.digest !== recordDigestNow) return 'record_changed';
  // The primary's OWN row for us, as the last read saw it: a missing row or an older rev is
  // exactly the case a stale coordinator holds, so it is re-announced.
  if (lastRead && lastRead.primaryId === primary && lastRead.assignmentDigest === assignmentDigestNow) {
    if (lastRead.selfSeen !== true) return 'primary_row_missing';
    if (normalizeRecordRev(lastRead.selfRev) < normalizeRecordRev(record.rev)) return 'primary_row_stale';
  }
  return '';
}

/**
 * The one row writer. By default this is the RECEIVER's own merge rule (`applyMemberUpsert`)
 * so a synced row can never disagree with an announced one: newest revision wins, a rev-less row keeps
 * today's rule, the pin proof is unchanged, and the member's own row is never a target (the
 * caller skips it before calling).
 */
async function _applyOne(deps, member) {
  if (typeof deps.applyRow === 'function') return deps.applyRow(member);
  return directory.applyMemberUpsert({
    member,
    db: _resolve(deps.db, null),
    pool: _resolve(deps.pool, null),
    // NOTE: a CALLBACK, never a thunk — it is handed to the merge rule as-is (resolving it here would
    // notify the registry on every read instead of on a real write).
    noteRegistryChanged: typeof deps.noteRegistryChanged === 'function' ? deps.noteRegistryChanged : null,
  });
}

/**
 * Apply every row of a 200 page that is NOT this machine. Never deletes, never
 * touches our own row, and a row whose address is only a loopback/`.localhost` forward is SKIPPED
 * (a forward is transport, not identity).
 */
async function _applyLearnedRows(deps, rows, self) {
  const out = { applied: 0, skipped: 0, failed: 0 };
  const pool = _resolve(deps.pool, null);
  for (const raw of rows.slice(0, MAX_READ_ROWS)) {
    const id = String((raw && raw.instanceId) || '');
    if (!id || id === self || !directory.isStrictId(id)) continue; // our own row is never a target
    // The address is filtered, and a row with nothing dialable left is not applied at all —
    // storing it would install a forward that resolves to whoever reads it.
    const source = Array.isArray(raw.urls) && raw.urls.length ? raw.urls : [raw.url];
    const urls = dialableUrls(source).slice(0, directory.MAX_MEMBER_URLS);
    if (!urls.length) {
      out.skipped += 1;
      continue;
    }
    // The row's identity/reach facts — its pin (with `spki`) and its `peer`
    // block (memberKey + relay origins) — ride the read-back into the store, normalized through the
    // SAME wire gates the page/announce lanes use. A malformed spki or memberKey is dropped here
    // (never stored), and a row carrying neither is written exactly as before.
    const lanTls = directory.normalizeLanTlsBlock(raw.lanTls);
    const peer = directory.normalizePeerBlock(raw.peer);
    const member = {
      instanceId: id,
      ...(raw.displayName ? { displayName: String(raw.displayName) } : {}),
      urls,
      ...(lanTls ? { lanTls } : {}),
      ...(peer ? { peer } : {}),
    };
    const rev = normalizeRecordRev(raw.rev);
    if (rev) member.rev = rev;
    try {
      const result = await _applyOne(deps, member);
      if (result && result.applied === false && result.stale === true) {
        // An older revision than the copy we hold: ignored, and it is not a failure.
        out.skipped += 1;
        continue;
      }
      out.applied += 1;
    } catch (error) {
      // REPORT and keep walking: one refused row (a phone-ingress url, an absent store) never abandons
      // the rest of the page, and never fails the round that called this.
      out.failed += 1;
      console.error('[population] roster row refused:', id, (error && error.code) || (error && error.message) || error);
      continue;
    }
    // "Only ADD": the learned id joins the pool membership set additively (the same set the roster
    // push maintains), and a member we already hold is left exactly as it is.
    try {
      if (pool && typeof pool.isMember === 'function' && typeof pool.addMember === 'function' && !pool.isMember(id)) {
        await pool.addMember(id);
      }
    } catch (error) {
      console.error('[population] roster member add failed:', id, (error && error.message) || error);
    }
  }
  return out;
}

/**
 * The member's roster sync. `deps` is injected (see `_defaultDeps`); `tick()` is SINGLE-FLIGHT — a
 * concurrent caller joins the in-flight tick rather than starting a second announce/read pair.
 *
 * @returns {{configure: Function, tick: Function, state: Function}}
 */
function createRosterSync(initialDeps = {}) {
  let deps = { ..._defaultDeps(), ..._normalizeDeps(initialDeps) };
  let lastAck = null; // { primaryId, assignmentDigest, rev, digest, at }
  let lastRead = null; // { primaryId, assignmentDigest, etag, at, selfSeen, selfRev }
  let lastTick = null;
  let inFlight = null;
  // The poke-driven read's own single-flight. At most ONE read runs
  // for any number of pokes, and at most ONE follow-up read is scheduled if a poke arrives while a read
  // is running — the flag below holds the highest rev seen mid-read.
  let readInFlight = null;
  let pendingPokeRev = null;

  function state() {
    return {
      lastAck: lastAck ? { ...lastAck } : null,
      lastRead: lastRead ? { ...lastRead } : null,
      lastTick: lastTick ? { ...lastTick } : null,
      directorySyncMs: DIRECTORY_SYNC_MS,
    };
  }

  function configure(next = {}) {
    // Merge — never replace — so the in-memory acknowledgement/read state survives a re-wire.
    deps = { ...deps, ..._normalizeDeps(next) };
  }

  async function run(overrides = {}) {
    const configuration = _call(typeof overrides.configuration === 'function' ? overrides.configuration : deps.configuration, null);
    const now = Number.isFinite(overrides.now) ? overrides.now : _call(deps.now, null);
    const result = {
      ok: true, role: '', code: '', cause: '', announced: false, acknowledged: false,
      announceReason: '', readStatus: 0, applied: 0, skipped: 0, failed: 0,
    };
    if (!configuration || configuration.configured !== true || !configuration.assignment) {
      result.ok = false; result.code = 'population_setup_required';
      lastTick = { ...result, at: Number.isFinite(now) ? now : null };
      return result;
    }
    let assignment = null;
    try {
      assignment = validateAssignment(configuration.assignment);
    } catch {
      assignment = null; // expected: a malformed assignment is setup-required, never a partial read
    }
    const primary = assignment ? String((assignment.coordinatorIds || [])[0] || '') : '';
    if (!assignment || !primary) {
      result.ok = false; result.code = 'population_setup_required';
      lastTick = { ...result, at: Number.isFinite(now) ? now : null };
      return result;
    }
    // The identity is read ONLY for a configured population: an unconfigured process never touches the
    // owner identity store on this path (a boot-order fact this module must not create).
    const self = String(_call(deps.selfInstanceId, '') || '');
    if (!self) {
      result.ok = false; result.code = 'population_identity_unavailable';
      lastTick = { ...result, at: Number.isFinite(now) ? now : null };
      return result;
    }
    // THIS machine IS the primary — the roster is already here. No announce, no read.
    if (self === primary) {
      result.role = 'primary';
      lastTick = { ...result, at: Number.isFinite(now) ? now : null };
      return result;
    }
    if (!Number.isFinite(now)) {
      result.ok = false; result.code = 'population_clock_unavailable';
      lastTick = { ...result, at: null };
      return result;
    }
    result.role = 'member';
    const digestNow = storedAssignmentDigest(configuration);
    const headers = _call(() => deps.peerHeaders(primary), {}) || {};
    const record = _selfRecordOrNull(deps);
    const recordDigestNow = record ? recordDigest(record) : '';
    const reason = _announceReason({
      lastAck, lastRead, primary, assignmentDigestNow: digestNow, record, recordDigestNow,
    });
    result.announceReason = reason || 'up_to_date';

    // ---- The conditional re-announce ------------------------------------------------
    if (record && reason) {
      result.announced = true;
      try {
        const answer = await deps.announceToPrimary({ assignment, member: record, headers, transport: deps.transport, authorityDigest: digestNow });
        if (answer && answer.state === 'ok') {
          result.acknowledged = true;
          result.code = String(answer.code || '');
          lastAck = {
            primaryId: primary,
            assignmentDigest: digestNow,
            rev: normalizeRecordRev(record.rev),
            digest: recordDigestNow,
            at: now,
          };
        } else {
          result.code = String((answer && answer.code) || 'directory_transport_failed');
          // The transport `cause` the ladder now carries rides on the result too.
          result.cause = String((answer && answer.cause) || '');
          console.error('[population] directory announce refused:', _refusalLabel(answer));
        }
      } catch (error) {
        // REPORT: a throwing carrier is a transport failure, never a failure of the round that called.
        result.code = 'directory_transport_failed';
        console.error('[population] directory announce failed:', (error && error.message) || error);
      }
    }

    // ---- The conditional read-back --------------------------------------------------
    const assignmentMoved = !lastRead || lastRead.primaryId !== primary || lastRead.assignmentDigest !== digestNow;
    const readDue = assignmentMoved || (now - lastRead.at) >= DIRECTORY_SYNC_MS;
    if (readDue) await readOnce({ now, primary, digestNow, self, headers, result });
    lastTick = { ...result, at: now };
    return result;
  }

  /**
   * ETag: ONE conditional read of the primary's directory, applied
   * through the same merge rule `run` uses, writing `lastRead.at` (which is what RESETS the 300 s
   * cadence — a poke therefore pushes the next pull a full window out). Shared by the scheduled tick
   * and `readNow`, so the poke lane can never drift from the pull lane. Never throws; a refusal is
   * reported on `result` and in one console line.
   */
  async function readOnce({ now, primary, digestNow, self, headers, result }) {
    const assignmentMoved = !lastRead || lastRead.primaryId !== primary || lastRead.assignmentDigest !== digestNow;
    try {
      const read = await deps.readDirectory({
        targetId: primary,
        ifNoneMatch: assignmentMoved ? '' : String((lastRead && lastRead.etag) || ''),
        headers,
        transport: deps.transport,
      });
      result.readStatus = Number((read && read.status) || 0) || 0;
      if (result.readStatus === 304) {
        // Nothing changed on the primary's page (our own entry and the roster revision included):
        // what the last read learned about OUR row is still what the primary holds.
        lastRead = { ...lastRead, at: now, etag: String((read && read.etag) || '') || String((lastRead && lastRead.etag) || '') };
      } else if (result.readStatus === 200) {
        const rows = Array.isArray(read && read.rows) ? read.rows : [];
        const mine = rows.find((row) => String((row && row.instanceId) || '') === self) || null;
        const applied = await _applyLearnedRows(deps, rows, self);
        result.applied = applied.applied;
        result.skipped = applied.skipped;
        result.failed = applied.failed;
        lastRead = {
          primaryId: primary,
          assignmentDigest: digestNow,
          etag: String((read && read.etag) || ''),
          at: now,
          selfSeen: !!mine,
          selfRev: mine ? normalizeRecordRev(mine.rev) : 0,
        };
      } else {
        result.code = String((read && read.code) || 'directory_transport_failed');
        // The read's own transport `cause` (a pin mismatch, an ECONNREFUSED)
        // is named on the result and in the one-line refusal, instead of a bare transport fault.
        result.cause = String((read && read.cause) || '');
        console.error('[population] directory read refused:', _refusalLabel(read));
      }
    } catch (error) {
      result.code = 'directory_transport_failed';
      console.error('[population] directory read failed:', (error && error.message) || error);
    }
  }

  /**
   * Run the directory read NOW, on the coordinator's poke,
   * instead of waiting out the 300 s window — still ETag-conditional, so an unchanged page is a `304`
   * and applies nothing. Single-flight: a read already running absorbs any number of pokes,
   * and at most ONE follow-up read is scheduled if a poke arrives while a read is in flight. A no-op on
   * the root itself (it already holds the directory it issues).
   *
   * @returns {Promise<{ok: boolean, reason: string, rev: number, role: string, code: string, cause: string,
   *   readStatus: number, applied: number, skipped: number, failed: number, coalesced?: boolean}>}
   */
  function readNow(args = {}) {
    const rev = Number(args && args.rev) || 0;
    if (readInFlight) {
      // Absorb — remember the highest rev, and exactly one follow-up read is scheduled below.
      if (pendingPokeRev === null || rev > pendingPokeRev) pendingPokeRev = rev;
      return readInFlight;
    }
    const promise = _readNowOnce(args).then((result) => {
      readInFlight = null;
      if (pendingPokeRev !== null) {
        const nextRev = pendingPokeRev;
        pendingPokeRev = null;
        // Exactly ONE follow-up, however many pokes arrived mid-read.
        return readNow({ reason: (args && args.reason) || 'poke', rev: nextRev })
          .then((follow) => ({ ...result, followUp: follow }));
      }
      return result;
    }, (error) => {
      // REPORT: `_readNowOnce` already reports its own refusals; this tail is the never-throw guarantee.
      readInFlight = null;
      return { ok: false, reason: String((args && args.reason) || 'poke'), rev, code: 'directory_transport_failed', error: String((error && error.message) || error) };
    });
    readInFlight = promise;
    return promise;
  }

  async function _readNowOnce(args = {}) {
    const result = {
      ok: true, reason: String((args && args.reason) || 'poke'), rev: Number(args && args.rev) || 0,
      role: '', code: '', cause: '', readStatus: 0, applied: 0, skipped: 0, failed: 0,
    };
    const configuration = _call(deps.configuration, null);
    if (!configuration || configuration.configured !== true || !configuration.assignment) {
      return { ...result, ok: false, code: 'population_setup_required' };
    }
    let assignment = null;
    try {
      assignment = validateAssignment(configuration.assignment);
    } catch {
      assignment = null; // expected: a malformed assignment is setup-required, never a partial read
    }
    const primary = assignment ? String((assignment.coordinatorIds || [])[0] || '') : '';
    if (!assignment || !primary) return { ...result, ok: false, code: 'population_setup_required' };
    const self = String(_call(deps.selfInstanceId, '') || '');
    if (!self) return { ...result, ok: false, code: 'population_identity_unavailable' };
    // The primary already holds the directory it issues — a poke is a no-op there.
    if (self === primary) return { ...result, role: 'primary' };
    const now = _call(deps.now, null);
    if (!Number.isFinite(now)) return { ...result, ok: false, code: 'population_clock_unavailable' };
    result.role = 'member';
    const digestNow = storedAssignmentDigest(configuration);
    const headers = _call(() => deps.peerHeaders(primary), {}) || {};
    await readOnce({ now, primary, digestNow, self, headers, result });
    return result;
  }

  function tick(overrides = {}) {
    if (inFlight) return inFlight;
    const run0 = run(overrides).finally(() => { inFlight = null; });
    inFlight = run0;
    return run0;
  }

  return { configure, tick, state, readNow };
}

// The PRODUCTION singleton: the same module-level handle shape lib/population-runtime.js uses, so
// server/init/13.js wires one object and the interest round calls it through one injected hook.
const _singleton = createRosterSync();

module.exports = {
  createRosterSync,
  DIRECTORY_SYNC_MS,
  MAX_READ_ROWS,
  // The production singleton's own surface.
  tick: (overrides) => _singleton.tick(overrides),
  // The poke-driven read, answered 202 by the `POST
  // /api/pool/directory/changed` route, which reaches this singleton through the api module.
  readNow: (args) => _singleton.readNow(args),
  state: () => _singleton.state(),
  configure: (deps) => _singleton.configure(deps),
  _resetForTests: () => _singleton.configure(_defaultDeps()),
};

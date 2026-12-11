'use strict';

// the merge authority for
// session groups — a hybrid logical clock plus a per-register last-writer-wins merge over the two
// storage rows. PURE: no I/O, no db handle, no require of anything in db/ or server/.
//
// WHY A SEPARATE PURE MODULE. Peer transport is added elsewhere; the moment two replicas exchange group rows the
// merge has to be commutative, idempotent and associative, because rows arrive in whatever order the
// transport delivers them (and re-deliver them). Keeping that whole decision in one file with no
// dependency on the database makes it testable by replaying seeded random permutations of the same op
// set (tests/session-group-merge.test.js) rather than by reasoning about SQL — and it lets the LOCAL
// write path share the exact code a remote write will use, so a local write can never produce a row a
// later remote merge would consider a conflict.
//
// `"<13-digit ms>.<4-digit counter>.<instanceId>"`, compared as a STRING. Zero-padded
// fields mean string order IS the causal order (a 13-digit millisecond field is the same width as
// `Date.now()` until the year 2286), so no parse is needed on the comparison path and a stamp is a
// stable, sortable SQLite TEXT. `now()` is strictly monotonic: a non-increasing wall clock (NTP step, a
// coarser timer, two calls in the same millisecond) advances the counter instead of repeating a stamp,
// and `observe(stamp)` folds a peer's stamp into the local clock so the next local write sorts ABOVE
// anything already seen — a replica can never answer a peer with an older stamp.
//
// A group row carries one HLC per independently-writable fact — `name_hlc`
// `pinned_hlc`, `deleted_hlc` — and a member row carries ONE HLC for its `(group_id, position)` pair,
// because those two fields move together (a position is only meaningful inside the group it was assigned
// in). Higher stamp wins; an equal stamp is the same write, so a value mismatch at an equal stamp is
// impossible from a correct writer and is resolved by a deterministic value tiebreak only so that a
// corrupt or hand-edited row cannot make the merge order-dependent.

const crypto = require('crypto');

const HLC_RE = /^(\d+)\.(\d+)\.(.*)$/;
const MAX_COUNTER = 9999;

function _pad(value, width) {
  return String(value).padStart(width, '0');
}

/**
 * Format one stamp. `ms` is left-padded to 13 digits so lexicographic order matches numeric order.
 * @param {number} ms
 * @param {number} counter
 * @param {string} instanceId
 * @returns {string}
 */
function formatHlc(ms, counter, instanceId) {
  return `${_pad(ms, 13)}.${_pad(counter, 4)}.${instanceId}`;
}

/**
 * Parse a stamp. Returns null for anything that is not a stamp (a '' column value, a legacy ISO time).
 * @param {string} hlc
 * @returns {{ms: number, counter: number, instanceId: string}|null}
 */
function parseHlc(hlc) {
  const m = typeof hlc === 'string' ? HLC_RE.exec(hlc) : null;
  if (!m) return null;
  return { ms: Number(m[1]), counter: Number(m[2]), instanceId: m[3] };
}

/**
 * Compare two stamps by their TEXT form ("compared as strings"). Missing/invalid stamps sort
 * below every real stamp, so a row written before this feature (or with a NULL clock) loses to one
 * written after it.
 * @param {string} a
 * @param {string} b
 * @returns {number} <0, 0 or >0
 */
function compareHlc(a, b) {
  const sa = typeof a === 'string' ? a : '';
  const sb = typeof b === 'string' ? b : '';
  if (sa === sb) return 0;
  if (sa === '') return -1;
  if (sb === '') return 1;
  return sa < sb ? -1 : 1;
}

/**
 * A hybrid logical clock for one instance.
 * @param {{instanceId?: string, nowMs?: (() => number)|number}} [opts]
 * @returns {{now: => string, observe: (hlc: string) => void, instanceId: string, peek: => string}}
 */
function createHlc({ instanceId = '', nowMs = Date.now } = {}) {
  const self = String(instanceId || '');
  const readMs = typeof nowMs === 'function' ? nowMs : () => Number(nowMs) || 0;
  let lastMs = 0;
  let lastCounter = 0;
  let lastStamp = '';

  function now() {
    let ms = Number(readMs());
    if (!Number.isFinite(ms) || ms < 0) ms = lastMs;
    ms = Math.max(Math.floor(ms), lastMs);
    let counter;
    if (ms === lastMs) {
      counter = lastCounter + 1;
    } else {
      counter = 0;
    }
    if (counter > MAX_COUNTER) {
      // 10k writes inside one millisecond: borrow from the next millisecond rather than wrap.
      ms += 1;
      counter = 0;
    }
    lastMs = ms;
    lastCounter = counter;
    lastStamp = formatHlc(ms, counter, self);
    return lastStamp;
  }

  function observe(hlc) {
    const parsed = parseHlc(hlc);
    if (!parsed) return;
    if (parsed.ms > lastMs || (parsed.ms === lastMs && parsed.counter >= lastCounter)) {
      lastMs = parsed.ms;
      lastCounter = parsed.counter;
      lastStamp = typeof hlc === 'string' ? hlc : lastStamp;
    }
  }

  return { now, observe, instanceId: self, peek: () => lastStamp };
}

// --- per-register last-writer-wins -----------------------------------------

/**
 * The winning side of one register. Never returns undefined (a missing value normalizes to null).
 * @param {{hlc?: string, value: *}} a
 * @param {{hlc?: string, value: *}} b
 */
function _pick(a, b) {
  const cmp = compareHlc(a.hlc, b.hlc);
  if (cmp > 0) return { hlc: a.hlc, value: a.value === undefined ? null : a.value };
  if (cmp < 0) return { hlc: b.hlc, value: b.value === undefined ? null : b.value };
  // Equal stamps: the same write. A mismatch can only come from corruption, so pick by value
  // (deterministically, and independently of argument order) instead of by "local wins".
  const av = JSON.stringify(a.value === undefined ? null : a.value);
  const bv = JSON.stringify(b.value === undefined ? null : b.value);
  return av >= bv
    ? { hlc: a.hlc, value: a.value === undefined ? null : a.value }
    : { hlc: b.hlc, value: b.value === undefined ? null : b.value };
}

/**
 * Merge two group rows (storage shape: snake_case columns) per register. Commutative, idempotent and
 * associative: a merge is a per-register max over a totally ordered clock, with `created_at`/`created_by`
 * carried from whichever side has them (they are informational, not a register).
 * @param {object|null} local
 * @param {object|null} incoming
 * @returns {object|null}
 */
function mergeGroupRow(local, incoming) {
  if (!local) return incoming ? { ...incoming } : null;
  if (!incoming) return { ...local };
  const name = _pick({ hlc: local.name_hlc, value: local.name }, { hlc: incoming.name_hlc, value: incoming.name });
  const pinned = _pick({ hlc: local.pinned_hlc, value: local.pinned }, { hlc: incoming.pinned_hlc, value: incoming.pinned });
  const deleted = _pick({ hlc: local.deleted_hlc, value: local.deleted }, { hlc: incoming.deleted_hlc, value: incoming.deleted });
  return {
    id: local.id || incoming.id,
    name: name.value === null ? local.name : name.value,
    name_hlc: name.hlc || '',
    pinned: _flag(pinned.value),
    pinned_hlc: pinned.hlc || '',
    deleted: _flag(deleted.value),
    deleted_hlc: deleted.hlc || '',
    created_at: local.created_at || incoming.created_at || '',
    created_by: local.created_by || incoming.created_by || '',
  };
}

/**
 * Merge two member rows (storage shape). One register: `(group_id, position)` — see the header.
 * @param {object|null} local
 * @param {object|null} incoming
 * @returns {object|null}
 */
function mergeMemberRow(local, incoming) {
  if (!local) return incoming ? { ...incoming } : null;
  if (!incoming) return { ...local };
  const picked = _pick(
    { hlc: local.hlc, value: [local.group_id === undefined ? null : local.group_id, _int(local.position)] },
    { hlc: incoming.hlc, value: [incoming.group_id === undefined ? null : incoming.group_id, _int(incoming.position)] },
  );
  const value = Array.isArray(picked.value) ? picked.value : [null, 0];
  return {
    machine: local.machine || incoming.machine,
    ctm_session_id: local.ctm_session_id || incoming.ctm_session_id,
    group_id: value[0],
    position: value[1],
    hlc: picked.hlc || '',
  };
}

function _flag(value) {
  return value ? 1 : 0;
}

function _int(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/**
 * The member index key: one membership per `(machine, ctm_session_id)`. '\0' cannot appear in
 * either half, so the join is unambiguous.
 * @param {string} machine
 * @param {string} ctmSessionId
 */
function memberKey(machine, ctmSessionId) {
  return `${machine}\0${ctmSessionId}`;
}

/**
 * Liveness: a group is live when it is not tombstoned, OR when a member row still points at it with a
 * stamp ABOVE the tombstone ("add wins" — a replayed/racing add resurrects the group).
 * @param {object} group
 * @param {Array<object>} memberRows rows for THIS group only (group_id = group.id)
 */
function isGroupLive(group, memberRows = []) {
  if (!group) return false;
  if (!_flag(group.deleted)) return true;
  return memberRows.some((m) => compareHlc(m && m.hlc, group.deleted_hlc) > 0);
}

/**
 * A stable content digest of a replica's group state — the anti-entropy comparison unit (its
 * consumers read it; this module only exports it). sha256 hex over the sorted `(key, hlc, payload)` lines of both row
 * sets: two replicas that converged to the same state produce the same string, and any register that
 * diverges changes it.
 * @param {Array<object>} groupRows
 * @param {Array<object>} memberRows
 * @returns {string} hex
 */
function digestOf(groupRows = [], memberRows = []) {
  const lines = [];
  for (const g of groupRows || []) {
    if (!g) continue;
    lines.push([
      'g', g.id || '',
      g.name_hlc || '', JSON.stringify(g.name === undefined ? null : g.name),
      g.pinned_hlc || '', _flag(g.pinned),
      g.deleted_hlc || '', _flag(g.deleted),
    ].join('\u0001'));
  }
  for (const m of memberRows || []) {
    if (!m) continue;
    lines.push([
      'm', m.machine || '', m.ctm_session_id || '',
      m.hlc || '', m.group_id === undefined ? '' : (m.group_id === null ? '\u0002' : m.group_id), _int(m.position),
    ].join('\u0001'));
  }
  lines.sort();
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

module.exports = {
  createHlc,
  compareHlc,
  parseHlc,
  formatHlc,
  mergeGroupRow,
  mergeMemberRow,
  memberKey,
  isGroupLive,
  digestOf,
};

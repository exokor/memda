'use strict';

// The ONE
// owner-facing label policy for a pool machine. The owner sees the name they gave on the Machines
// page — never an instance id, a member key, a hostname-as-id or a URL.
//
// WHY A PURE MODULE. The bug has two halves: one producer (lib/machine-labels.js
// `uniqueMachineLabels`) injected `(<instanceId>)` into the label itself, and ~150 readers
// re-derived `name || id` locally. One policy fixes the producer for every reader at once, so the
// policy must be readable, testable and identical in every runtime. It is therefore a LEAF: no
// requires, no clock, no I/O, no process state — CommonJS only, and the browser copy
// (public/js/core/machine-owner-label.js) is pinned to this file by a parity test.
//
// One label, never an id. The name ladder (owner name → hostname → id host → UNNAMED).
// Duplicates and stale rows get a qualifier WORD ("(old)", "(old 2)", "(2)"), never an id, so
// that guarantee holds: every label a caller can print is still unique, and the relay resolver's
// step-2 `displayName` match keeps working.
//
// Companion shapes (the CTM binding supplies the registry; this file never reads one):
//   row → { baseDisplayName?, displayName?, hostname?, instanceId?, health?, lastSeenAt?, createdAt? }

/** The fixed word for a row whose name ladder yields nothing at all. */
const UNNAMED = 'Unnamed machine';
/** The fixed word for a peer this machine holds no row for. */
const ANOTHER = 'another machine';
/** The fixed word for this machine itself. */
const THIS = 'this machine';

/**
 * The Ed25519 SPKI DER prefix every CTM member key is base64-encoded with — the Ed25519 SPKI DER
 * prefix, base64 (the wording lib/storage/hub-role-store.js uses). Copied, not required, because
 * this module is require-free (lib/instance-id-shape.js is the canonical definition and the shape
 * predicate; keep the two in step).
 */
const ED25519_SPKI_PREFIX = 'MCowBQYDK2VwAyEA';

/**
 * Rank key (2): `reachable > unhealthy > restarting > unknown > unreachable`. An unrecognised or
 * absent health string reads as `unknown` — never as `reachable`, or a row we know nothing about
 * would win the bare name.
 */
const HEALTH_RANK = { reachable: 0, unhealthy: 1, restarting: 2, unknown: 3, unreachable: 4 };

function _text(value) {
  return value == null ? '' : String(value);
}

function _trim(value) {
  return _text(value).trim();
}

/** A manifest hostname names a machine without its mDNS suffix, so the bare host is the name. */
function _withoutLocal(host) {
  return _text(host).replace(/\.local$/i, '').trim();
}

/**
 * Is this string a machine identifier rather than a name? TRUE for a member key (raw base64, or the
 * `-`/`_`-normalised form `db/parts/01-sync-outbox.js` writes) and for a CTM instance id
 * (`ctm-<host>-<port>` with an optional `-<6hex>` clone tag). Used by the tests, the lint fixture
 * and every assertion that a helper never returned an id. PURE.
 */
function looksLikeMachineId(text) {
  const value = _trim(text);
  if (!value) return false;
  if (value.startsWith(ED25519_SPKI_PREFIX)) return true;
  if (value.replace(/-/g, '+').replace(/_/g, '/').startsWith(ED25519_SPKI_PREFIX)) return true;
  if (value.includes('+') || value.includes('/') || value.includes('=')) return true;
  return /^ctm-.+-\d+(?:-[0-9a-f]{6})?$/.test(value);
}

/**
 * helper: the `<host>` part of a well-formed `ctm-<host>-<port>[-<6hex>]` id, without its
 * `.local` suffix — the same string the box itself publishes as its unnamed default
 * (lib/instance-manifest.js:261), so it is a name and not an id. `''` for anything else, INCLUDING
 * a member-key-shaped id (a key never yields a host). PURE.
 */
function hostFromInstanceId(id) {
  const value = _trim(id);
  if (!value || !/^ctm-/.test(value)) return ''; // a member key never starts `ctm-`, so it never yields a host
  const match = /^ctm-(.+)-(\d+)(?:-[0-9a-f]{6})?$/.exec(value);
  if (!match) return '';
  return _withoutLocal(match[1]);
}

/**
 * The bare owner-facing name of ONE row, never an id/key/url. The ladder is the Machines-page
 * name (`baseDisplayName || displayName`, trimmed) → the manifest hostname minus `.local` → the host
 * parsed from a well-formed instance id → the fixed word `Unnamed machine`. PURE.
 */
function baseOwnerName(row) {
  const source = row && typeof row === 'object' ? row : {};
  const named = _trim(source.baseDisplayName) || _trim(source.displayName);
  if (named) return named;
  const host = _withoutLocal(source.hostname);
  if (host) return host;
  const fromId = hostFromInstanceId(source.instanceId);
  if (fromId) return fromId;
  return UNNAMED;
}

/** A clock-ish field read as a comparable number: an epoch number, a numeric string, or a parseable
 * date string. Anything else (and `''`/null) is 0, so a missing stamp never outranks a real one. */
function _timeKey(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = _trim(value);
  if (!text) return 0;
  if (/^\d+$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function _healthName(row) {
  const health = _trim(row.health);
  return Object.prototype.hasOwnProperty.call(HEALTH_RANK, health) ? health : 'unknown';
}

function _healthRank(row) {
  return HEALTH_RANK[_healthName(row)];
}

function _compare(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function _id(row) {
  return _trim(row.instanceId);
}

/**
 * `isProvenOld` default: nothing is proven old unless the caller says so (the CTM caller passes
 * the alias/malformed-id predicate, because only it can read the alias store).
 */
function _neverProvenOld() {
  return false;
}

/**
 * Rank order within one group: (1) not proven old first; (2) health rank; (3) `lastSeenAt`
 * descending; (4) `createdAt` ascending; (5) `instanceId` ascending — the last is for determinism
 * only, so two rows identical on every real key still order the same way under any input
 * permutation.
 */
function compareOwnerRank(a, b, { provenOld }) {
  const oldA = provenOld(a) ? 1 : 0;
  const oldB = provenOld(b) ? 1 : 0;
  if (oldA !== oldB) return oldA - oldB;
  const healthA = _healthRank(a);
  const healthB = _healthRank(b);
  if (healthA !== healthB) return healthA - healthB;
  const seenA = _timeKey(a.lastSeenAt !== undefined ? a.lastSeenAt : a.last_seen_at);
  const seenB = _timeKey(b.lastSeenAt !== undefined ? b.lastSeenAt : b.last_seen_at);
  if (seenA !== seenB) return seenB - seenA; // newest first
  const madeA = _timeKey(a.createdAt !== undefined ? a.createdAt : a.created_at);
  const madeB = _timeKey(b.createdAt !== undefined ? b.createdAt : b.created_at);
  if (madeA !== madeB) return madeA - madeB; // oldest first
  return _compare(_id(a), _id(b));
}

/**
 * Label every row IN PLACE and return the same array.
 *
 * Sets `row.ownerLabel` (the unique display label), `row.labelRole`
 * (`'primary' | 'old' | 'twin'`) and `row.baseDisplayName` (the bare name). Rows are grouped by
 * `lower(trim(base name))` plus the alias edges `opts.canonicalId(a) === b.instanceId` (a row whose
 * id already has a proven successor renders in that successor's group). The first row of each group
 * in rank order is the PRIMARY and keeps the bare name; every other row is `old` when it is proven
 * old or its health is neither `reachable` nor `unhealthy`, and gets `<name> (old)`, `(old 2)`, ...
 * in rank order; a non-primary row that IS reachable/unhealthy is a twin and gets `<name> (2)`,
 * `(3)`, ... in rank order. Every resulting label is unique.
 *
 * `opts.canonicalId(id)` maps an id to its successor (default: identity). `opts.isProvenOld(row)`
 * marks a row that is known to be superseded or malformed (default: nothing). PURE: no clock, no
 * I/O, no requires; a malformed row is skipped, never a throw.
 *
 * @param {Array<object>} rows  machine view rows (mutated; each row is also returned)
 * @param {{canonicalId?: (id: string) => string, isProvenOld?: (row: object) => boolean}} [opts]
 * @returns {Array<object>} the same array
 */
function assignOwnerLabels(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const options = opts && typeof opts === 'object' ? opts : {};
  const canonicalId = typeof options.canonicalId === 'function' ? options.canonicalId : (id) => id;
  const isProvenOld = typeof options.isProvenOld === 'function' ? options.isProvenOld : _neverProvenOld;

  // 1. The bare name of every row, written back so the resolver (step 3, `baseDisplayName`) and the
  // rename box keep reading the unqualified name.
  const entries = [];
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const base = baseOwnerName(row);
    row.baseDisplayName = base;
    entries.push({ row, base, key: base.toLowerCase(), id: _id(row) });
  }

  // 2. Group by name, then fuse groups joined by an alias edge (a -> b when canonicalId(a) === b).
  const parent = entries.map((_, index) => index);
  const find = (index) => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]];
      current = parent[current];
    }
    return current;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return;
    const low = Math.min(rootA, rootB);
    const high = Math.max(rootA, rootB);
    parent[high] = low;
  };
  const firstByKey = new Map();
  const firstById = new Map();
  entries.forEach((entry, index) => {
    if (entry.key) {
      if (firstByKey.has(entry.key)) union(firstByKey.get(entry.key), index);
      else firstByKey.set(entry.key, index);
    }
    if (entry.id && !firstById.has(entry.id)) firstById.set(entry.id, index);
  });
  entries.forEach((entry, index) => {
    if (!entry.id) return;
    let successor = entry.id;
    try {
      successor = _trim(canonicalId(entry.id)) || entry.id;
    } catch {
      successor = entry.id; // expected: a throwing alias reader names no successor
    }
    if (successor !== entry.id && firstById.has(successor)) union(index, firstById.get(successor));
  });

  // 3. Rank each group and write the label.
  const groups = new Map();
  entries.forEach((entry, index) => {
    const root = find(index);
    const bucket = groups.get(root);
    if (bucket) bucket.push(entry);
    else groups.set(root, [entry]);
  });
  const provenOld = (row) => {
    try {
      return Boolean(isProvenOld(row));
    } catch {
      return false; // expected: a throwing predicate proves nothing
    }
  };
  for (const group of groups.values()) {
    const ranked = group.slice().sort((a, b) => compareOwnerRank(a.row, b.row, { provenOld }));
    let oldCount = 0;
    let twinCount = 0;
    ranked.forEach((entry, index) => {
      if (index === 0) {
        entry.row.ownerLabel = entry.base;
        entry.row.labelRole = 'primary';
        return;
      }
      const health = _healthName(entry.row);
      const old = provenOld(entry.row) || !(health === 'reachable' || health === 'unhealthy');
      if (old) {
        oldCount += 1;
        entry.row.labelRole = 'old';
        entry.row.ownerLabel = oldCount === 1 ? `${entry.base} (old)` : `${entry.base} (old ${oldCount})`;
      } else {
        twinCount += 1;
        entry.row.labelRole = 'twin';
        entry.row.ownerLabel = `${entry.base} (${twinCount + 1})`;
      }
    });
  }
  return list;
}

/**
 * The rows a STATUS list shows, plus the count it hides. A row labelled `old` by
 * `assignOwnerLabels` is hidden (the Machines page is where the owner removes it); every other row
 * keeps its order. PURE.
 *
 * @param {Array<object>} rows  labelled rows
 * @returns {{rows: Array<object>, hiddenOld: number}}
 */
function statusListRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const kept = [];
  let hiddenOld = 0;
  for (const row of list) {
    if (row && typeof row === 'object' && row.labelRole === 'old') {
      hiddenOld += 1;
      continue;
    }
    kept.push(row);
  }
  return { rows: kept, hiddenOld };
}

module.exports = {
  UNNAMED,
  ANOTHER,
  THIS,
  baseOwnerName,
  hostFromInstanceId,
  assignOwnerLabels,
  statusListRows,
  looksLikeMachineId,
};

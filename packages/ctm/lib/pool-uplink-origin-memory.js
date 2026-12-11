'use strict';

// The uplink REMEMBERS the origin a proof PASSED for, OUTSIDE the machine row.
//
// THE GAP. An outbound-only member's coordinator row can end up with `peer: {}`, `lanTls: null` and a
// single LAN url while the member's OWN relay is off. `_poolPlan()` then names only the LAN candidate;
// off the home LAN that dial black-holes, and with no relay/alias candidate NO proof runs — so nothing
// can ever re-learn the origin (the proof needs a candidate first). The row cannot be trusted to carry
// it, so the one place that KNOWS writes it here: a passing `_originVerified` proof persists the origin
// for its coordinator, and `_poolPlan` offers it back as a `relay` candidate. It is re-proven on every
// dial (`_originVerified`), never dialled on the memory alone.
//
// The store is now VERSION 2 and follows IDS:
//   * an entry is `{url, at, provenAt, foreignAt?}` — a v1 `{url, at}` still reads with `provenAt=at`;
//   * `readRememberedOrigins(id, {aliases})` unions the id with its alias-graph predecessors, so a
//     re-key done before this change is still found;
//   * `forgetOrigin` marks `foreignAt` (kept for audit, never offered) when a DIFFERENT instance answers
//     it; `rememberOrigin` clears it;
//   * `rekeyRememberedOrigins(from, to)` merges `from` into `to` (to first) and deletes `from`.
//
// LEAF on purpose: `node:fs`, `node:path` and `./data-dir` only, so requiring this file opens no
// boot-order edge and closes no `lib/**` cycle (the same reason lib/member-dial-candidates.js is one).
//
// BEST-EFFORT by construction: a missing, unreadable or corrupt file is simply "nothing remembered",
// and a write fault never breaks the proof that triggered it (every operation is guarded).

const fs = require('node:fs');
const path = require('node:path');

const { getDataDir } = require('./data-dir');
const { renameReplaceSync } = require('@memda/shared/platform/fs-replace.js'); // The one atomic-replace rule

const FILE_NAME = 'pool-uplink-origins.json';
const VERSION = 2;
// The relay-origin cap every peer advertisement in this family uses (`RELAY_ORIGINS_MAX` in
// lib/peer-identity.js / lib/member-dial-candidates.js) — one coordinator can never accumulate more.
const ORIGINS_MAX = 4;

/** Trim to a string; null/undefined read ''. */
function _text(value) {
  return String(value == null ? '' : value).trim();
}

/** A finite positive number, else `fallback`. */
function _num(value, fallback = 0) {
  return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

/**
 * One stored url as the dial list's own `relay` SHAPE: an https ORIGIN (scheme+host, no path, query or
 * userinfo), else ''. Mirrors `member-dial-candidates.js`'s `{originOnly:true, httpsOnly:true}` push and
 * `verified-origin-identity.js`'s `_normalizeOrigins`, so a remembered url can only ever be one the dial
 * list itself would name.
 */
function _normalizeHttpsOrigin(value) {
  const raw = _text(value).replace(/\/+$/, '');
  if (!raw) return '';
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    return ''; // expected: a malformed url remembers no origin
  }
  if (parsed.protocol !== 'https:') return '';
  if (parsed.origin !== raw) return ''; // an origin is an origin, never a path/query/userinfo
  return parsed.origin;
}

/**
 * One stored entry, normalized to the v2 shape `{url, at, provenAt, foreignAt?}` — or null when it
 * names no https origin. A v1 entry (`{url, at}`) reads with `provenAt = at`; a `foreignAt`
 * is carried only when present and positive.
 */
function _entryOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const url = _normalizeHttpsOrigin(value.url);
  if (!url) return null;
  const at = _num(value.at, 0);
  const provenAt = _num(value.provenAt, at);
  const entry = { url, at, provenAt };
  const foreignAt = _num(value.foreignAt, 0);
  if (foreignAt > 0) entry.foreignAt = foreignAt;
  return entry;
}

/** The one file this module owns, under the caller's dir or the canonical data dir. */
function filePath(dataDir) {
  return path.join(dataDir || getDataDir(), FILE_NAME);
}

/** The whole store, or an empty one. A missing/unreadable/corrupt file is empty, never a throw. */
function _readStore(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath(dataDir), 'utf8'));
    const coordinators = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.coordinators && typeof parsed.coordinators === 'object' && !Array.isArray(parsed.coordinators)
      ? parsed.coordinators
      : {};
    return { coordinators };
  } catch {
    return { coordinators: {} }; // expected: a missing or corrupt memory file is simply "nothing remembered"
  }
}

/** Write the whole store atomically (tmp + rename). The caller owns the try/catch. */
function _writeStore(dir, store) {
  const file = filePath(dir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, coordinators: store.coordinators }, null, 2));
  renameReplaceSync(tmp, file);
}

/** The id list a read unions: the coordinator itself plus its alias-graph predecessors (non-empty). */
function _candidateIds(coordinatorId, aliases) {
  const ids = [];
  const push = (value) => {
    const id = _text(value);
    if (id && !ids.includes(id)) ids.push(id);
  };
  push(coordinatorId);
  for (const alias of Array.isArray(aliases) ? aliases : []) push(alias);
  return ids;
}

/**
 * The remembered entries for `coordinatorId`, unioned with `aliases`, newest `provenAt` first, at
 * most `ORIGINS_MAX`, EXCLUDING any entry with a `foreignAt` (a demoted origin is never offered
 * again). Never throws; an unknown coordinator, an empty id, or a missing/corrupt file is `[]`.
 *
 * @param {string} coordinatorId
 * @param {{dataDir?:string, aliases?:string[]}} [opts] `dataDir` is the test seam; production passes none
 * @returns {Array<{url:string, provenAt:number}>}
 */
function readRememberedEntries(coordinatorId, { dataDir, aliases = [] } = {}) {
  const ids = _candidateIds(coordinatorId, aliases);
  if (!ids.length) return [];
  const store = _readStore(dataDir);
  const all = [];
  for (const id of ids) {
    const entries = store.coordinators[id];
    for (const raw of Array.isArray(entries) ? entries : []) {
      const entry = _entryOf(raw);
      if (entry && !(Number(entry.foreignAt) > 0)) all.push(entry);
    }
  }
  // Newest provenAt first; ties keep the id order above (Array#sort is stable).
  all.sort((a, b) => b.provenAt - a.provenAt);
  const out = [];
  const seen = new Set();
  for (const entry of all) {
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    out.push({ url: entry.url, provenAt: entry.provenAt });
    if (out.length >= ORIGINS_MAX) break;
  }
  return out;
}

/**
 * The remembered https origins for `coordinatorId` (unioned with `aliases`), newest first, at most
 * `ORIGINS_MAX`, excluding forgotten (foreign) entries. Never throws.
 *
 * @param {string} coordinatorId
 * @param {{dataDir?:string, aliases?:string[]}} [opts] `dataDir` is the test seam; production passes none
 * @returns {string[]}
 */
function readRememberedOrigins(coordinatorId, opts = {}) {
  return readRememberedEntries(coordinatorId, opts).map((entry) => entry.url);
}

/**
 * Remember `url` as proven for `coordinatorId`: newest first, de-duplicated, capped at `ORIGINS_MAX`, in
 * `getDataDir()`'s small JSON file, written atomically (tmp + rename) as VERSION 2. Re-remembering an
 * origin clears its `foreignAt` (a fresh proof revives it). Returns `true` when it wrote.
 *
 * EVERY fault is swallowed — the caller is the identity proof, and a write fault must never break it.
 *
 * @param {string} coordinatorId
 * @param {string} url an https origin
 * @param {{dataDir?:string, now?:number|Function}} [opts] `dataDir` is the test seam; `now` stamps `at`
 * @returns {boolean}
 */
function rememberOrigin(coordinatorId, url, { dataDir, now } = {}) {
  try {
    const id = _text(coordinatorId);
    const origin = _normalizeHttpsOrigin(url);
    if (!id || !origin) return false;
    const dir = dataDir || getDataDir();
    const store = _readStore(dir);
    const prev = Array.isArray(store.coordinators[id]) ? store.coordinators[id] : [];
    const kept = [];
    for (const raw of prev) {
      const entry = _entryOf(raw);
      if (entry && entry.url !== origin) kept.push(entry);
    }
    const at = _num(now, 0) > 0 ? _num(now, 0) : Date.now();
    // `{url, at, provenAt}` — provenAt mirrors at on a fresh proof, and no `foreignAt` (cleared).
    store.coordinators[id] = [{ url: origin, at, provenAt: at }, ...kept].slice(0, ORIGINS_MAX);
    _writeStore(dir, store);
    return true;
  } catch {
    return false; // expected: a write fault never breaks the proof
  }
}

/**
 * Forget `url` for `coordinatorId`: mark it `foreignAt` on disk (kept for audit) so it is never
 * offered again. A later passing proof (`rememberOrigin`) clears the mark. Returns `true` when it wrote;
 * an unknown url is a no-op (`false`, no file created).
 *
 * @param {string} coordinatorId
 * @param {string} url an https origin
 * @param {{dataDir?:string, now?:number|Function}} [opts]
 * @returns {boolean}
 */
function forgetOrigin(coordinatorId, url, { dataDir, now } = {}) {
  try {
    const id = _text(coordinatorId);
    const origin = _normalizeHttpsOrigin(url);
    if (!id || !origin) return false;
    const dir = dataDir || getDataDir();
    const store = _readStore(dir);
    const prev = Array.isArray(store.coordinators[id]) ? store.coordinators[id] : [];
    let changed = false;
    const next = [];
    const foreignAt = _num(now, 0) > 0 ? _num(now, 0) : Date.now();
    for (const raw of prev) {
      const entry = _entryOf(raw);
      if (!entry) continue;
      if (entry.url === origin) {
        changed = true;
        next.push({ ...entry, foreignAt });
      } else {
        next.push(entry);
      }
    }
    if (!changed) return false;
    store.coordinators[id] = next;
    _writeStore(dir, store);
    return true;
  } catch {
    return false; // expected: a write fault never breaks the proof
  }
}

/**
 * A successor re-key from `fromId` to `toId` moves the remembered origins — `toId`'s entries first,
 * then `fromId`'s (de-duplicated by url, capped), and `fromId`'s key is deleted. Returns `true` when it
 * wrote; a missing `fromId` (or a same/empty id pair) is a no-op.
 *
 * @param {string} fromId
 * @param {string} toId
 * @param {{dataDir?:string}} [opts]
 * @returns {boolean}
 */
function rekeyRememberedOrigins(fromId, toId, { dataDir } = {}) {
  try {
    const from = _text(fromId);
    const to = _text(toId);
    if (!from || !to || from === to) return false;
    const dir = dataDir || getDataDir();
    const store = _readStore(dir);
    const hasFrom = Object.prototype.hasOwnProperty.call(store.coordinators, from);
    if (!hasFrom) return false; // nothing to move
    const fromEntries = Array.isArray(store.coordinators[from]) ? store.coordinators[from] : [];
    const toEntries = Array.isArray(store.coordinators[to]) ? store.coordinators[to] : [];
    const merged = [];
    const seen = new Set();
    for (const raw of [...toEntries, ...fromEntries]) {
      const entry = _entryOf(raw);
      if (!entry || seen.has(entry.url)) continue;
      seen.add(entry.url);
      merged.push(entry);
      if (merged.length >= ORIGINS_MAX) break;
    }
    if (merged.length) store.coordinators[to] = merged;
    else delete store.coordinators[to];
    delete store.coordinators[from];
    _writeStore(dir, store);
    return true;
  } catch {
    return false; // expected: a write fault never breaks the re-key
  }
}

module.exports = {
  readRememberedOrigins,
  readRememberedEntries,
  rememberOrigin,
  forgetOrigin,
  rekeyRememberedOrigins,
  filePath,
  FILE_NAME,
  ORIGINS_MAX,
  VERSION,
};

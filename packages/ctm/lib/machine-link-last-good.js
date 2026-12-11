'use strict';

// The last-good store: "after a restart, start from
// the route that last worked".
//
// Observed (coordinator restart): a member whose inbound direct TCP is black-holed is only
// reachable through its pool uplink — a reach link that overlays the machine's view url with the
// loopback egress `http://127.0.0.1:<port>` (lib/machine-registry-reach.js `viewFields`, whose
// `transport` field is 'reach' for a grant link and 'uplink' for a pool link, 'direct' with no
// live link). After the restart the coordinator has no live link yet, so its control link dials the
// member's persisted DIRECT url — which never worked for that member. That dial is bounded at 10 s
// and re-aimed the moment the uplink comes up; this store is what lets the next dial skip the wasted
// dial altogether: it remembers, per machine, WHICH TRANSPORT the last successful link used, so a later
// dial can wait the ~1 s the uplink needs instead of spending a timeout on a route already known dead.
//
// File: <dataDir>/machine-links/last-good.json
//   {"v":1,"machines":{"<instanceId>":{"transport":"uplink"|"direct","url":"…","at":<ms>}}}
//
// Synchronous by design: the one reader is the dial path, which needs the answer BEFORE it constructs a
// socket, and a link fault must never become a hub fault. Every read/parse/write fault degrades to "no
// record" and is REPORTed at most once (through the injected `log`, when one is given) — never thrown
// into the dial path. The JSON read/write primitives are the tree's existing baselined ones
// (lib/storage-migration.js `safeReadJson`/`ensureDir`, packages/shared/platform/fs-replace.js
// `writeFileAtomicSync`) rather than a second hand-rolled copy, which also keeps this file free of new
// main-thread sync sites (bin/main-thread-lint.js).
//
// Hermeticity, the same rule lib/reach-links.js enforces: in a test process
// (`NODE_TEST_CONTEXT`, stamped by node's own `--test` runner into every test child) this store may
// only read or write UNDER `os.tmpdir()`. Anywhere else it goes inert, so a fixture that forgets to
// point the store at a temp dir can neither read the owner's live `~/.memda/data` last-good row nor
// write one.

const os = require('node:os');
const path = require('node:path');
const { ensureDir, safeReadJson } = require('./storage-migration');
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');

const SCHEMA_VERSION = 1;
// RFC 6555-style cache granularity: a re-stamp of the same route is only worth a write this often.
const LAST_GOOD_REWRITE_MS = 600_000;
// A store is a hint about the machines this hub dials, never a roster: the map is bounded, oldest first.
const MAX_MACHINES = 256;
const TRANSPORTS = new Set(['uplink', 'direct']);

/** The directory holding the store's one file. */
function storeDir(dataDir) {
  return path.join(String(dataDir || ''), 'machine-links');
}

/** The store's one file. */
function storeFile(dataDir) {
  return path.join(storeDir(dataDir), 'last-good.json');
}

/** A machine instance id, or '' when the value cannot be one. */
function _machineId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id.length <= 160 ? id : '';
}

/** One stored row, or null when the value is not one. */
function _normalizeEntry(value) {
  if (!value || typeof value !== 'object') return null;
  const transport = TRANSPORTS.has(value.transport) ? value.transport : null;
  const url = typeof value.url === 'string' ? value.url.slice(0, 1000) : '';
  const at = Number(value.at);
  if (!transport || !url || !Number.isFinite(at) || at <= 0) return null;
  return { transport, url, at };
}

/**
 * The tmp roots a test write may land under: `os.tmpdir()` resolved, plus its macOS `/private` twin
 * (`/var/folders/...` and `/private/var/folders/...` name the same dir). Pure string work, so the
 * guard adds no synchronous filesystem call of its own.
 */
function _tmpRoots() {
  const tmp = path.resolve(os.tmpdir());
  const roots = [tmp];
  if (tmp.startsWith('/private/')) roots.push(tmp.slice('/private'.length));
  else roots.push(`/private${tmp}`);
  return roots;
}

/** Is `dir` a tmp root itself or inside one? */
function _isUnderTmp(dir) {
  const target = path.resolve(String(dir || ''));
  return _tmpRoots().some((tmp) => {
    // Fail closed on a degenerate tmp root: a filesystem root can never bless a write.
    if (tmp === path.parse(tmp).root) return false;
    return target === tmp || target.startsWith(tmp.endsWith(path.sep) ? tmp : `${tmp}${path.sep}`);
  });
}

/** The refusal message for this dir, or null when this process may use it. */
function _testDataDirRefusal(dir) {
  if (!process.env.NODE_TEST_CONTEXT) return null;
  if (_isUnderTmp(dir)) return null;
  return `a test process (NODE_TEST_CONTEXT) may only use a last-good store under ${os.tmpdir()}, not ${dir}`;
}

/**
 * The per-machine "which transport last worked" store. In-memory map loaded on first use, written
 * through on `record`; `get`/`forget` are O(1) after the load.
 */
function createLastGoodStore({ dataDir, fs = require('node:fs'), now = Date.now, log = null } = {}) {
  const dir = dataDir ? storeDir(dataDir) : '';
  const file = dataDir ? storeFile(dataDir) : '';
  const clock = typeof now === 'function' ? now : Date.now;
  let machines = null; // Map<instanceId, {transport, url, at}> once loaded
  let inert = !dataDir; // no dir, a refused dir or an unusable one: get null, record a no-op
  let warned = false;

  function _warn(message) {
    if (warned) return;
    warned = true;
    if (log && typeof log.warn === 'function') log.warn(`[machine-link-last-good] ${message}`);
  }

  function _load() {
    if (machines) return machines;
    machines = new Map();
    if (inert) return machines;
    const refusal = _testDataDirRefusal(path.resolve(dir));
    if (refusal) {
      inert = true;
      _warn(`refusing ${dir}: ${refusal}`);
      return machines;
    }
    const raw = safeReadJson(file, null);
    if (!raw || typeof raw !== 'object' || !raw.machines || typeof raw.machines !== 'object') {
      // A missing or garbled file is "this hub has no last-good route yet" — never a dial failure.
      _warn(`no usable store at ${file} (missing or unreadable); starting empty`);
      return machines;
    }
    for (const [id, value] of Object.entries(raw.machines)) {
      const key = _machineId(id);
      const entry = _normalizeEntry(value);
      if (!key || !entry) continue; // a malformed row is dropped, never repaired into a guess
      machines.set(key, entry);
    }
    return machines;
  }

  /** Bound the map: drop the rows whose `at` is oldest until it fits. */
  function _prune(map) {
    if (map.size <= MAX_MACHINES) return;
    const ordered = [...map.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [id] of ordered) {
      if (map.size <= MAX_MACHINES) return;
      map.delete(id);
    }
  }

  function _write(map) {
    if (inert) return;
    const payload = { v: SCHEMA_VERSION, machines: Object.fromEntries(map) };
    try {
      ensureDir(dir);
      writeFileAtomicSync(file, `${JSON.stringify(payload, null, 2)}\n`, { fs }); // no secret here (transport + url), so the default file mode
    } catch (error) {
      // REPORT, never throw: the dial path called us, and a last-good hint is not an obligation.
      _warn(`could not write ${file}: ${error && error.message}`);
    }
  }

  return {
    /** The last-good route for `id`, or null (no record / unreadable store). Never throws. */
    get(id) {
      const key = _machineId(id);
      if (!key) return null;
      const entry = _load().get(key);
      return entry ? { transport: entry.transport, url: entry.url, at: entry.at } : null;
    },

    /**
     * Remember the route a link just reached, stamped with this store's clock. Writes only when the
     * transport or url moved, or the stored stamp is older than LAST_GOOD_REWRITE_MS — the dial path
     * may call this on every ready transition, so an unchanged route must not cost a write.
     */
    record(id, value) {
      const key = _machineId(id);
      if (!key) return;
      const next = _normalizeEntry({
        transport: value && value.transport,
        url: value && value.url,
        at: Number(clock()) || Date.now(),
      });
      if (!next) return;
      const map = _load();
      const prev = map.get(key);
      if (prev && prev.transport === next.transport && prev.url === next.url
        && next.at - prev.at < LAST_GOOD_REWRITE_MS) return;
      map.set(key, next);
      _prune(map);
      _write(map);
    },

    /** Drop the record for `id` (the machine's route truth changed under us). */
    forget(id) {
      const key = _machineId(id);
      if (!key) return;
      const map = _load();
      if (!map.delete(key)) return;
      _write(map);
    },
  };
}

module.exports = {
  createLastGoodStore,
  storeDir,
  storeFile,
  LAST_GOOD_REWRITE_MS,
  MAX_MACHINES,
  SCHEMA_VERSION,
};

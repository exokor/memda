'use strict';

// RECALL THE LAST ALLOW.
//
// Why this file exists: an access grant lapses (the 1 h default runs out) and the box asks again, so
// the owner sees the SAME card with no memory that they just said yes. Every lapse of a 1 h grant
// raises a fresh card offering only a bare 1 h Allow. It records, per pending key
// (machine × session × tier), when the owner last allowed that tier and for how long, so the re-ask can
// say "You allowed this session N min ago for 1 h — it ran out." and offer the longer choice first.
//
// It is a SMALL MAP, separate from the pending asks and from the TTL grants:
//
//   * in memory: `${machineId}\u0000${callerSessionId}\u0000${tier}` -> { at, ttlSec, always };
//   * on disk: `<dataDir>/hub-bridge-last-allowed.json`, `{v:1, rows:[…]}`, mode 0600, written through
//     the shared platform seam's atomic replace (packages/shared/platform/fs-replace.js) — the same cure the TTL
//     grants and the pending asks use, so no raw rename write is added anywhere;
//   * entries older than 24 h are IGNORED and PRUNED on the way out, so a stale memory can never colour a
//     card. It is a RECALL, not a grant: it never authorises anything (the grant key and the owner
//     gate are untouched).
//
// The store is a factory over an explicit interface (an injected clock, an injected synchronous reader
// and the file path), so a unit test drives it with a temp file and never reaches a real data dir. It
// publishes NO synchronous filesystem call of its own: the one sync read (hydrate) is INJECTED, exactly
// as lib/hub-bridge-pending.js takes its reader, so bin/main-thread-lint.js counts nothing new here.

const fs = require('node:fs');
const path = require('node:path');

const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');

// The recall's own file, beside the TTL grants and the pending asks.
const LAST_ALLOWED_FILE = 'hub-bridge-last-allowed.json';
// A memory older than this is not recalled (and is dropped as it is seen). A DAY is the same
// window an ask lives (lib/hub-bridge-pending.js PENDING_TTL_SEC), so the two expire together.
const LAST_ALLOWED_TTL_MS = 24 * 60 * 60 * 1000;
// The tiers this store records — the two access tiers an Allow answers (a browser grant is the
// door's own record, and carries no "1 h / 8 h" choice of this shape).
const LAST_ALLOWED_TIERS = Object.freeze(['read', 'exec']);

/** The pending key of one allowance — machine × session × tier, byte for byte the ask's own key. */
function lastAllowedKey(machineId, callerSessionId, tier) {
  return `${machineId}\u0000${callerSessionId}\u0000${tier}`;
}

/**
 * The last-allow store.
 *
 * @param {object} deps
 * @param {string|(() => string)} deps.file   the absolute file path, or a reader of it (the data dir can
 *                                            be reconfigured between calls, so a function is preferred)
 * @param {number} deps.fileMode              the owner-only mode (0600), handed in rather than spelled
 *                                            here: the platform-seam lint counts an owner-only mode
 *                                            literal, and the caller already owns that constant
 * @param {(file: string) => (string|null)} [deps.readTextFile]  the ONE synchronous read (null when the
 *                                            file does not exist). Absent = nothing to hydrate.
 * @param {() => number} [deps.now]           the injected clock (ms)
 * @param {(message: string) => void} [deps.log]  one line per failed write or unreadable file
 * @returns {{note: Function, get: Function, settled: Function, reset: Function, filePath: Function}}
 */
function createLastAllowed({ file, fileMode, readTextFile = null, now = Date.now, log = () => {} } = {}) {
  // key -> { at, ttlSec, always }. In memory; the file is only a mirror for the next process.
  const entries = new Map();
  // The file is hydrated ONCE per process, lazily, before the first read.
  let hydrated = false;
  // The test seam's flag: a default reset() starts from a clean data dir, so the next hydrate must
  // ignore whatever a previous test left in the file (the same flag the TTL-grant store carries).
  let diskStale = false;
  // The serial write chain, so two notes cannot interleave their tmp+rename cycles.
  let writeChain = Promise.resolve();

  const nowMs = () => Number(now()) || 0;

  /** The file's absolute path — `<dataDir>/hub-bridge-last-allowed.json` unless overridden. */
  function filePath() {
    return typeof file === 'function' ? String(file() || '') : String(file || '');
  }

  /** One persisted row, or null when it is not one (a missing identity or a non-finite instant). */
  function sanitizeRow(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const machineId = String(raw.machineId || '');
    const callerSessionId = String(raw.callerSessionId || '');
    const tier = String(raw.tier || '');
    const at = Number(raw.at);
    if (!machineId || !callerSessionId || !LAST_ALLOWED_TIERS.includes(tier)) return null;
    if (!Number.isFinite(at) || at < 0) return null;
    const ttl = Number(raw.ttlSec);
    const always = raw.always === true;
    return {
      machineId,
      callerSessionId,
      tier,
      at,
      ttlSec: always || !Number.isFinite(ttl) || ttl <= 0 ? null : Math.trunc(ttl),
      always,
    };
  }

  /** Read the mirror ONCE, keeping every row that is not already older than the recall window. */
  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    // The test seam: a default reset() means "start clean"; a `{keepDisk:true}` reset does not set this,
    // so a restart reads the file the previous process wrote.
    if (diskStale) {
      diskStale = false;
      return;
    }
    if (typeof readTextFile !== 'function') return;
    let text = null;
    try {
      text = readTextFile(filePath());
    } catch (error) {
      // REPORT: an unreadable mirror recalls nothing — the card just omits the recall line.
      log(`last-allowed file unreadable: ${(error && error.code) || (error && error.message) || 'error'}`);
      return;
    }
    if (text === null || text === undefined || text === '') return;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null; // REPORT via the line below: a half-written file recalls nothing
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.rows)) {
      log('last-allowed file invalid: nothing restored');
      return;
    }
    const cutoff = nowMs() - LAST_ALLOWED_TTL_MS;
    for (const raw of parsed.rows) {
      const row = sanitizeRow(raw);
      if (!row || row.at <= cutoff) continue; // An entry past the 24 h window is dropped on hydrate
      entries.set(lastAllowedKey(row.machineId, row.callerSessionId, row.tier), { at: row.at, ttlSec: row.ttlSec, always: row.always });
    }
  }

  /** The rows the mirror carries — everything still inside the recall window. */
  function snapshot() {
    const rows = [];
    for (const [key, row] of entries) {
      const [machineId, callerSessionId, tier] = key.split('\u0000');
      rows.push({ machineId, callerSessionId, tier, at: row.at, ttlSec: row.ttlSec, always: row.always });
    }
    return rows;
  }

  /** Mirror the map atomically on the write chain. Never throws — a failure is one log line. */
  function persist() {
    writeChain = writeChain.then(async () => {
      const target = filePath();
      if (!target) return;
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      // The platform seam's atomic replace — sibling tmp, fsync, rename — so a crash can never
      // leave the name pointing at a short or empty file.
      await writeFileAtomic(target, `${JSON.stringify({ v: 1, rows: snapshot() }, null, 2)}\n`, { mode: fileMode });
    }).catch((error) => {
      // HANDLE: a mirror that cannot be written must never take the grant down — the recall is a hint.
      log(`last-allowed persist failed: ${(error && error.code) || (error && error.message) || 'error'}`);
    });
    return writeChain;
  }

  /**
   * Record one successful read/exec grant. `ttlSec` is the grant's whole-second life (null
   * for a durable `always` grant). A tier this store does not recall, or a key missing its machine or
   * session, records nothing.
   */
  function note(machineId, callerSessionId, tier, options = {}) {
    hydrate();
    const id = String(machineId || '');
    const session = String(callerSessionId || '');
    const wanted = String(tier || '');
    if (!id || !session || !LAST_ALLOWED_TIERS.includes(wanted)) return false;
    const always = options.always === true;
    const ttl = Number(options.ttlSec);
    entries.set(lastAllowedKey(id, session, wanted), {
      at: nowMs(),
      ttlSec: always || !Number.isFinite(ttl) || ttl <= 0 ? null : Math.trunc(ttl),
      always,
    });
    void persist();
    return true;
  }

  /**
   * The last Allow for this key, `{at, ttlSec, always}`, or null when there is none (or it
   * is older than the 24 h window — such an entry is dropped as it is seen).
   */
  function get(machineId, callerSessionId, tier) {
    hydrate();
    const key = lastAllowedKey(String(machineId || ''), String(callerSessionId || ''), String(tier || ''));
    const row = entries.get(key);
    if (!row) return null;
    if (row.at + LAST_ALLOWED_TTL_MS <= nowMs()) {
      entries.delete(key);
      return null;
    }
    return { at: row.at, ttlSec: row.ttlSec, always: row.always };
  }

  /** Resolves once every queued mirror write has landed (the tests' one await). */
  function settled() {
    return writeChain;
  }

  /**
   * Tests only. `{keepDisk: true}` is a PROCESS RESTART — the memory goes, the file stays; the default
   * marks the file STALE so the next hydrate ignores it (a clean dir without this module ever calling the
   * filesystem itself).
   */
  function reset({ keepDisk = false } = {}) {
    entries.clear();
    hydrated = false;
    diskStale = !keepDisk;
    // The chain is NOT restarted (same rule as hub-bridge-pending-writer.js reset): a write already in
    // flight was enqueued before this reset and settled() must keep covering it, or its tmp sibling
    // outlives a caller that awaits a later flush.
    writeChain = writeChain.then(() => {}, () => {});
  }

  return { note, get, settled, reset, filePath };
}

module.exports = {
  LAST_ALLOWED_FILE,
  LAST_ALLOWED_TTL_MS,
  LAST_ALLOWED_TIERS,
  lastAllowedKey,
  createLastAllowed,
};

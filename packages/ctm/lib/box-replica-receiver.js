'use strict';

// The
// COORDINATOR side of one replica pass: the pure logic + file I/O the four `/api/pool/replica/v1/*`
// routes drive. No HTTP here and no main-thread singleton: the module is `require`d by
// `workers/box-replica-receiver-worker.js`, which runs it on a worker thread (so nothing in this file
// may block the CTM main loop — every file touch is `fs.promises`, the same rule lib/box-replica-source.js
// follows).
//
// THE SLOT. One replica per (box_uuid, db_name) at
// `<dataDir>/box-replicas/<box_uuid>/<db_name>`. Only THIS module ever writes that file, and it does so
// exactly once per pass, by an atomic `rename(staging, current)` at commit. A reader
// opens the current file read-only. Beside it, `<db_name>.pagehashes` records the replica's line
// (`db_uuid`, `generation`, `page_size`, `page_count`, `snapshot_sha`) and its packed page-hash list, so
// `begin` can answer the group hashes of a multi-GB replica without rescanning it. It is rewritten at
// every commit and deleted when the generation changes.
//
// WHY THE LINEAGE LIVES IN THE SIDECAR, NOT IN THE REPLICA FILE. Reading `memda_db_identity` out of the
// replica would mean opening it with SQLite — and SQLite opens a WAL-mode file read-only by CREATING
// `-wal`/`-shm` beside it, which would then make the shared `scanPages` refuse the file (`wal_not_empty`)
// and litter the slot. So the current replica is only ever read as RAW BYTES (`scanPages`); its identity
// is the sidecar written by the last commit.
//
// THE FOUR CALLS. `begin` → `{ slot, pass_id, group_hashes, page_count }`; `groups` →
// `{ page_hashes: { [g]: [hex…] } }`; `pages` → `{ ok, written }`; `commit` → `{ outcome, error_code }`.
// `slot` is `new` (no replica, or a replica whose line is unknown → full re-seed), `match` (same
// db_uuid + generation + page size: the box may send a delta) or `generation_changed` (same db_uuid,
// different generation → a full re-seed; the old file is kept as `<db_name>.gen<N>` until the new one
// verifies, then deleted). A refusal is `{ slot: 'refused', error_code }` (`db_uuid_mismatch`,
// `disk_low`; `box_unknown`/`box_uuid_mismatch` are decided by the route from the authenticated peer).
//
// REFUSAL SAFETY. Any refusal or fault deletes the pass's staging file and leaves
// the current replica byte-identical. Every finished pass returns a `state` row for
// `box_db_replica_state` (integer-ms times only); the client upserts it on the main thread.
//
// PASS STATE. An in-memory map `pass_id → {…staging path…}`, expired after PASS_TTL_MS; an expired pass's
// staging file is deleted (and a bumped `generation_changed` old file restored) by `sweepExpired`.
//
// ORPHANS. `sweepExpired` only knows the passes THIS process started, so a staging file left by a process
// that died mid-pass is invisible to it. The first `begin` for a slot dir therefore runs `sweepOrphans`,
// which removes every `<db>.staging-*` file (and its `-wal`/`-shm` sidecar) that no live in-memory pass
// owns — once per slot dir, never touching the live pass's own staging.

const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const Database = require('better-sqlite3');

const { scanPages, groupHashes } = require('@memda/shared/page-map');
const { readDbIdentity } = require('@memda/shared/db-identity');

const fsp = fs.promises;
const { COPYFILE_FICLONE } = fs.constants;

// Constants (mirrors lib/box-replica-source.js).
const SLOT_DIR = 'box-replicas';
const GROUP_PAGES = 256;
const PASS_TTL_MS = 30 * 60 * 1000;
// "Refuse a pass when free space is under 2 × replica size + 50 GB". Named and
// overridable so a test can force `disk_low` without a real 50 GB floor.
const DISK_FLOOR_HEADROOM_BYTES = 50 * 1024 * 1024 * 1024;
// The `/api/sync/apply` body cap reused for `pages`.
const MAX_BODY_BYTES = 2 * 1024 * 1024;
// The sidecar holding the current replica's line + packed page-hash list.
const PAGE_HASHES_SUFFIX = '.pagehashes';
// The staging copy's infix — `<db>.staging-<passId>` (see `begin`). A file carrying it that no LIVE pass
// owns is a leftover from a previous process's crash and is removed on the slot's first `begin`.
const STAGING_INFIX = '.staging-';

const OUTCOMES = Object.freeze(['applied', 'unchanged', 'refused', 'failed']);

function _text(value, max = 256) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _int(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function _nowOf(nowMs) {
  try {
    const value = Number(typeof nowMs === 'function' ? nowMs() : Date.now());
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  } catch {
    return Date.now(); // expected: a throwing injected clock degrades to the wall clock
  }
}

/** A replica db_name is one of the five fixed names; sanitized defensively so a caller can never escape the slot. */
function _safeName(name) {
  const value = _text(name, 64);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes('..') ? value : '';
}

async function _exists(file) {
  try {
    await fsp.stat(file);
    return true;
  } catch {
    return false; // expected: a missing file is the common case for a new slot
  }
}

/** Free bytes on the filesystem holding `dir`, or Infinity when it cannot be read (fail open). */
async function _freeBytes(dir) {
  try {
    const stat = await fsp.statfs(dir);
    return Number(stat.bsize) * Number(stat.bavail);
  } catch {
    return Infinity; // expected: an unreadable statfs must not block a pass the disk can hold
  }
}

function _rmBestEffort(file) {
  if (!file) return Promise.resolve();
  return fsp.rm(file, { force: true }).catch(/* expected: best-effort cleanup must never mask an outcome */ () => {});
}

/** SQLite creates `-wal`/`-shm` beside a WAL-mode file it opens read-only; drop them for a staging path. */
function _rmSqliteSidecars(file) {
  return Promise.all([_rmBestEffort(`${file}-wal`), _rmBestEffort(`${file}-shm`)]).then(() => {});
}

/**
 * The replica's recorded line + page hashes, read from the sidecar. `null` when absent/unreadable/
 * malformed — the caller then treats the slot as `new` (a full, safe re-seed; never a guess).
 */
async function _readSidecar(cachePath) {
  try {
    const parsed = JSON.parse(await fsp.readFile(cachePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: no/invalid sidecar ⇒ the slot has no known line
  }
}

/** Write the sidecar atomically (tmp + rename). Returns the snapshot sha256 it recorded. */
async function _writeSidecar(cachePath, { dbUuid, generation, pageSize, pageCount, hashes }) {
  const snapshotSha = crypto.hash('sha256', hashes, 'hex');
  const body = JSON.stringify({
    db_uuid: dbUuid,
    generation: Number(generation) || 1,
    page_size: pageSize,
    page_count: pageCount,
    snapshot_sha: snapshotSha,
    hashes_b64: Buffer.from(hashes).toString('base64'),
  });
  const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fsp.writeFile(tmp, body);
    await fsp.rename(tmp, cachePath);
  } catch (error) {
    await _rmBestEffort(tmp);
    throw error;
  }
  return snapshotSha;
}

/**
 * `PRAGMA quick_check` (+ the identity row, when present) of one SQLite file. Opens read-only; the
 * caller runs `scanPages` on the file BEFORE this, so the `-wal`/`-shm` SQLite may create cannot be
 * mistaken for a non-empty WAL. Returns `{ quickCheck, identity }`; `quickCheck` is 'ok' or a fault name.
 */
function _quickCheck(file) {
  let db = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
  } catch (error) {
    return { quickCheck: `unreadable:${error && error.code ? error.code : 'err'}`, identity: null };
  }
  try {
    let quickCheck = 'error';
    try {
      const row = db.prepare('PRAGMA quick_check').get();
      quickCheck = String((row && Object.values(row)[0]) || '').toLowerCase();
    } catch (error) {
      quickCheck = `error:${error && error.code ? error.code : 'err'}`;
    }
    const identity = readDbIdentity(db) || null;
    return { quickCheck, identity };
  } finally {
    try { db.close(); } catch { /* expected: a double-close costs nothing */ }
  }
}

/** The `box_db_replica_state` row for one finished pass (integer-ms times only). */
function _stateRow(fields) {
  return {
    box_uuid: fields.boxUuid,
    db_name: fields.dbName,
    db_uuid: fields.dbUuid,
    generation: Number(fields.generation) || 1,
    snapshot_sha: String(fields.snapshotSha || ''),
    page_count: _int(fields.pageCount, 0),
    page_size: _int(fields.pageSize, 0),
    snapshot_at_ms: _int(fields.snapshotAtMs, 0),
    applied_at_ms: _int(fields.appliedAtMs, 0),
    pages_sent: _int(fields.pagesSent, 0),
    bytes_sent: _int(fields.bytesSent, 0),
    outcome: OUTCOMES.includes(fields.outcome) ? fields.outcome : 'failed',
    error_code: String(fields.errorCode || ''),
  };
}

/**
 * Build the receiver over one data dir. All methods are async and never throw: a fault is reported as a
 * `{ ok:false, error_code }` / `{ slot:'refused', error_code }` / `{ outcome:'refused'|'failed', … }`.
 *
 * @param {object} options
 * @param {string} options.dataDir the CTM data dir (the slot tree lives at `<dataDir>/box-replicas`)
 * @param {() => number} [options.now] the clock (integer ms)
 * @param {number} [options.groupPages] pages per group hash (default GROUP_PAGES = 256)
 * @param {number} [options.diskFloorHeadroomBytes] the fixed headroom the disk floor adds (test seam)
 * @param {number} [options.passTtlMs] how long an unfinished pass keeps its staging file
 */
function createReplicaReceiver({ dataDir, now, groupPages = GROUP_PAGES, diskFloorHeadroomBytes = DISK_FLOOR_HEADROOM_BYTES, passTtlMs = PASS_TTL_MS } = {}) {
  const root = String(dataDir || '');
  const clock = typeof now === 'function' ? now : Date.now;
  const perGroup = Math.max(1, _int(groupPages, GROUP_PAGES) || GROUP_PAGES);
  const headroom = Number.isFinite(Number(diskFloorHeadroomBytes)) ? Number(diskFloorHeadroomBytes) : DISK_FLOOR_HEADROOM_BYTES;
  const ttl = Number.isFinite(Number(passTtlMs)) && Number(passTtlMs) > 0 ? Number(passTtlMs) : PASS_TTL_MS;
  const passes = new Map();
  // Slot dirs whose orphan staging files have already been swept this process (see `sweepOrphans`).
  const sweptSlots = new Set();

  function pathsOf(boxUuid, dbName) {
    const slotDir = path.join(root, SLOT_DIR, boxUuid);
    const currentPath = path.join(slotDir, dbName);
    return { slotDir, currentPath, cachePath: `${currentPath}${PAGE_HASHES_SUFFIX}` };
  }

  /** Drop an unfinished pass: delete its staging file (and sidecars) and restore a bumped generation. */
  function dropPass(pass) {
    if (!pass) return Promise.resolve();
    return Promise.all([
      _rmBestEffort(pass.staging_path),
      _rmSqliteSidecars(pass.staging_path),
    ]).then(() => {
      if (pass.old_gen_path) return fsp.rename(pass.old_gen_path, pass.current_path).catch(/* expected: a restore failure only costs the old generation */ () => {});
      return undefined;
    });
  }

  /**
   * Expire passes older than the TTL; returns the expired pass ids. Awaits each pass's cleanup so a
   * caller (or a test) that resumes right after the sweep sees the staging file already gone.
   */
  async function sweepExpired(nowMs = _nowOf(clock)) {
    const cut = _int(nowMs, _nowOf(clock)) - ttl;
    const removed = [];
    const cleanups = [];
    for (const [passId, pass] of passes) {
      // Expiry counts from the pass's LAST call, not its begin: a multi-GB first copy streams for longer
      // than the TTL, and another box's begin must not sweep a pass that is still receiving pages.
      if ((pass.last_at_ms || pass.started_at_ms) <= cut) {
        passes.delete(passId);
        removed.push(passId);
        cleanups.push(dropPass(pass));
      }
    }
    await Promise.all(cleanups);
    return removed;
  }

  /**
   * Remove this slot dir's ORPHAN staging files — a `<db>.staging-<passId>` (plus any `-wal`/`-shm`
   * sidecar) that no LIVE in-memory pass owns, i.e. a leftover from a process that died mid-pass. The
   * TTL sweep (`sweepExpired`) only reaches passes THIS process started, so it can never clear a file a
   * crashed predecessor left. Runs once per slot dir, on the first `begin` that touches it.
   */
  async function sweepOrphans(slotDir) {
    const live = [];
    for (const pass of passes.values()) {
      if (typeof pass.staging_path === 'string' && path.dirname(pass.staging_path) === slotDir) {
        live.push(path.basename(pass.staging_path));
      }
    }
    let entries;
    try {
      entries = await fsp.readdir(slotDir);
    } catch {
      return []; // expected: a slot dir that vanished races nothing — the caller is about to mkdir it
    }
    const removed = [];
    for (const name of entries) {
      if (!name.includes(STAGING_INFIX)) continue;
      if (live.some((base) => name === base || name.startsWith(`${base}-`))) continue;
      removed.push(name);
      const full = path.join(slotDir, name);
      await _rmBestEffort(full);
    }
    return removed;
  }

  /** The `box_db_replica_state` row for a refusal that never reached commit. */
  function refusalStateRow({ boxUuid, dbName, dbUuid, generation, sidecar, errorCode, appliedAtMs }) {
    const pageCount = sidecar ? _int(sidecar.page_count, 0) : 0;
    return _stateRow({
      boxUuid,
      dbName,
      dbUuid: (sidecar && _text(sidecar.db_uuid, 256)) || dbUuid,
      generation: sidecar ? _int(sidecar.generation, generation) : generation,
      snapshotSha: sidecar ? _text(sidecar.snapshot_sha, 128) : '',
      pageCount,
      pageSize: sidecar ? _int(sidecar.page_size, 0) : 0,
      snapshotAtMs: 0,
      appliedAtMs,
      pagesSent: 0,
      bytesSent: 0,
      outcome: 'refused',
      errorCode,
    });
  }

  /**
   * `begin`. Decides the slot, creates the pass's staging copy, and returns the current replica's
   * group hashes (only for `match`).
   */
  async function begin(body = {}) {
    const at = _nowOf(clock);
    await sweepExpired(at);
    const boxUuid = _text(body.box_uuid, 128);
    const dbName = _safeName(body.db_name);
    const dbUuid = _text(body.db_uuid, 256);
    const generation = _int(body.generation, 1) || 1;
    const pageSize = _int(body.page_size, 0);
    const pageCount = _int(body.page_count, 0);
    if (!root || !boxUuid || !dbName || !pageSize) {
      return { slot: 'refused', error_code: 'bad_request' };
    }
    const { slotDir, currentPath, cachePath } = pathsOf(boxUuid, dbName);
    try {
      await fsp.mkdir(slotDir, { recursive: true });
    } catch (error) {
      return { slot: 'refused', error_code: 'slot_unwritable', detail: String(error && error.code ? error.code : error) };
    }
    // First touch of this slot dir this process: clear any staging file a crashed predecessor left.
    if (!sweptSlots.has(slotDir)) {
      sweptSlots.add(slotDir);
      await sweepOrphans(slotDir);
    }

    const hasCurrent = await _exists(currentPath);
    let replicaSize = 0;
    if (hasCurrent) { try { replicaSize = (await fsp.stat(currentPath)).size; } catch { replicaSize = 0; } }
    const free = await _freeBytes(root);
    if (Number.isFinite(free) && free < 2 * replicaSize + headroom) {
      return {
        slot: 'refused',
        error_code: 'disk_low',
        state: refusalStateRow({ boxUuid, dbName, dbUuid, generation, sidecar: await _readSidecar(cachePath), errorCode: 'disk_low', appliedAtMs: at }),
      };
    }

    const sidecar = hasCurrent ? await _readSidecar(cachePath) : null;
    let slot = 'new';
    let oldGenPath = '';
    let coord = null;
    if (hasCurrent && sidecar) {
      const recordedUuid = _text(sidecar.db_uuid, 256);
      if (recordedUuid && dbUuid && recordedUuid !== dbUuid) {
        // The slot already holds a DIFFERENT database. Never mix; keep the replica as it is.
        return {
          slot: 'refused',
          error_code: 'db_uuid_mismatch',
          state: refusalStateRow({ boxUuid, dbName, dbUuid, generation, sidecar, errorCode: 'db_uuid_mismatch', appliedAtMs: at }),
        };
      }
      const recordedGen = _int(sidecar.generation, 0) || 0;
      const sameLine = recordedUuid === dbUuid && _int(sidecar.page_size, 0) === pageSize;
      if (sameLine && recordedGen === generation) {
        const hashes = Buffer.from(String(sidecar.hashes_b64 || ''), 'base64');
        if (hashes.length === _int(sidecar.page_count, 0) * 20 && _int(sidecar.page_count, 0) >= 0) {
          slot = 'match';
          coord = { pageSize, pageCount: _int(sidecar.page_count, 0), hashes };
        }
      } else if (sameLine) {
        // Same database, new generation (restore/recreate) ⇒ full re-seed, keeping the old file.
        slot = 'generation_changed';
        oldGenPath = `${currentPath}.gen${recordedGen || 1}`;
      }
    }

    if (slot === 'generation_changed') {
      try {
        await _rmBestEffort(oldGenPath);
        await fsp.rename(currentPath, oldGenPath);
        await _rmBestEffort(cachePath);
      } catch (error) {
        // A failed rename leaves the current replica untouched; report a clean failure.
        return { slot: 'refused', error_code: 'slot_unwritable', detail: String(error && error.code ? error.code : error) };
      }
    }

    const passId = crypto.randomUUID();
    const stagingPath = `${currentPath}${STAGING_INFIX}${passId}`;
    try {
      if (slot === 'match') await fsp.copyFile(currentPath, stagingPath, COPYFILE_FICLONE);
      else await fsp.writeFile(stagingPath, Buffer.alloc(0));
    } catch (error) {
      await _rmBestEffort(stagingPath);
      return { slot: 'refused', error_code: 'slot_unwritable', detail: String(error && error.code ? error.code : error) };
    }

    passes.set(passId, {
      pass_id: passId,
      box_uuid: boxUuid,
      db_name: dbName,
      db_uuid: dbUuid,
      generation,
      page_size: pageSize,
      page_count: pageCount,
      current_path: currentPath,
      cache_path: cachePath,
      staging_path: stagingPath,
      old_gen_path: oldGenPath,
      slot,
      started_at_ms: at,
      last_at_ms: at,
      pages_sent: 0,
      bytes_sent: 0,
      // The current replica's page hashes as of `begin`, held on the pass so `groups` cannot be
      // perturbed by another pass committing into the same slot between the two calls.
      coord_hashes: coord ? coord.hashes : null,
      coord_page_count: coord ? coord.pageCount : 0,
    });

    const response = { slot, pass_id: passId, group_hashes: [], page_count: 0 };
    if (slot === 'match' && coord) {
      response.group_hashes = groupHashes(coord.hashes, perGroup);
      response.page_count = coord.pageCount;
    }
    return response;
  }

  /** `groups`: per-page hashes for the requested groups of the current replica. */
  async function groups(body = {}) {
    const pass = passes.get(_text(body.pass_id, 128));
    if (!pass) return { ok: false, error_code: 'pass_unknown' };
    const requested = Array.isArray(body.groups) ? body.groups : [];
    const hashes = pass.coord_hashes && Buffer.isBuffer(pass.coord_hashes) ? pass.coord_hashes : Buffer.alloc(0);
    const pageCount = _int(pass.coord_page_count, 0);
    const page_hashes = {};
    for (const raw of requested) {
      const g = _int(raw, -1);
      if (g < 0) continue;
      const from = g * perGroup;
      const to = Math.min(from + perGroup, pageCount);
      const row = [];
      for (let p = from; p < to; p += 1) {
        const slice = hashes.subarray(p * 20, p * 20 + 20);
        row.push(slice.length === 20 ? slice.toString('hex') : '');
      }
      page_hashes[String(g)] = row;
    }
    return { ok: true, page_hashes };
  }

  /** `pages`: positional writes of `{ no, b64 }` into the pass's staging file (page numbers 1-based). */
  async function pages(body = {}) {
    const pass = passes.get(_text(body.pass_id, 128));
    if (!pass) return { ok: false, error_code: 'pass_unknown' };
    pass.last_at_ms = _nowOf(clock);
    const list = Array.isArray(body.pages) ? body.pages : null;
    if (!list || !pass.page_size) return { ok: false, error_code: 'bad_request' };
    let total = 0;
    for (const entry of list) {
      const b64 = String((entry && entry.b64) || '');
      total += Math.floor((b64.length * 3) / 4);
      if (total > MAX_BODY_BYTES) return { ok: false, error_code: 'body_too_large' };
    }
    let handle;
    try {
      handle = await fsp.open(pass.staging_path, 'r+');
    } catch {
      return { ok: false, error_code: 'pass_unknown' };
    }
    try {
      for (const entry of list) {
        const no = _int(entry && entry.no, 0);
        const buf = Buffer.from(String((entry && entry.b64) || ''), 'base64');
        if (!Number.isInteger(no) || no < 1) return { ok: false, error_code: 'bad_page' };
        if (buf.length !== pass.page_size) return { ok: false, error_code: 'bad_page_size' };
        await handle.write(buf, 0, buf.length, (no - 1) * pass.page_size);
        pass.pages_sent += 1;
        pass.bytes_sent += buf.length;
      }
    } catch (error) {
      return { ok: false, error_code: 'write_failed', detail: String(error && error.code ? error.code : error) };
    } finally {
      try { await handle.close(); } catch { /* expected: a close failure must not mask the write outcome */ }
    }
    return { ok: true, written: list.length };
  }

  /** `commit`: verify the staging copy against the box's manifest, then make it current by atomic rename. */
  async function commit(body = {}) {
    const pass = passes.get(_text(body.pass_id, 128));
    const appliedAt = _nowOf(clock);
    if (!pass) return { outcome: 'refused', error_code: 'pass_unknown' };
    passes.delete(pass.pass_id);

    const claimedSha = _text(body.snapshot_sha, 128);
    const claimedCount = _int(body.page_count, pass.page_count);
    const snapshotAt = _int(body.snapshot_at_ms, 0);

    const fail = async (errorCode, outcome = 'refused', extra = {}) => {
      await dropPass(pass);
      return {
        outcome,
        error_code: errorCode,
        state: _stateRow({
          boxUuid: pass.box_uuid, dbName: pass.db_name, dbUuid: pass.db_uuid, generation: pass.generation,
          snapshotSha: claimedSha, pageCount: claimedCount, pageSize: pass.page_size,
          snapshotAtMs: snapshotAt, appliedAtMs: appliedAt, pagesSent: pass.pages_sent, bytesSent: pass.bytes_sent,
          outcome, errorCode,
          ...extra,
        }),
      };
    };

    try {
      // 1. Truncate to the box's page count (a short file grows with zeros, which the hash check refuses).
      await fsp.truncate(pass.staging_path, Math.max(0, claimedCount) * pass.page_size);
      // 2. Recompute the staging file's page-hash list with the SAME reader the box used.
      const scan = await scanPages(pass.staging_path, { refuseWal: true });
      if (scan.pageCount !== claimedCount || scan.pageSize !== pass.page_size) {
        return await fail('page_count_mismatch');
      }
      const sha = crypto.hash('sha256', scan.hashes, 'hex');
      if (claimedSha && sha !== claimedSha) return await fail('hash_mismatch');
      // 3. quick_check the staging file; the identity row (when present) must match the pass's line.
      const probe = _quickCheck(pass.staging_path);
      if (probe.quickCheck !== 'ok') return await fail('quick_check_failed');
      if (probe.identity && _text(probe.identity.db_uuid, 256) && _text(probe.identity.db_uuid, 256) !== pass.db_uuid) {
        return await fail('db_uuid_mismatch');
      }
      // 4. Atomic swap, then record the new line; drop the pre-generation file and the SQLite sidecars.
      await fsp.rename(pass.staging_path, pass.current_path);
      await _writeSidecar(pass.cache_path, {
        dbUuid: pass.db_uuid, generation: pass.generation, pageSize: scan.pageSize, pageCount: scan.pageCount, hashes: scan.hashes,
      });
      // The rename left the staging path free; drop the SQLite sidecars SQLite may have created for the
      // staging open, AND any stale `-wal`/`-shm` the PREVIOUS replica left beside `current` (they
      // belong to the bytes we just replaced). A reader that reopens the new file recreates its own.
      await _rmSqliteSidecars(pass.staging_path);
      await _rmSqliteSidecars(pass.current_path);
      if (pass.old_gen_path) await _rmBestEffort(pass.old_gen_path);
      const outcome = pass.slot === 'match' && pass.pages_sent === 0 ? 'unchanged' : 'applied';
      return {
        outcome,
        error_code: '',
        state: _stateRow({
          boxUuid: pass.box_uuid, dbName: pass.db_name, dbUuid: pass.db_uuid, generation: pass.generation,
          snapshotSha: sha, pageCount: scan.pageCount, pageSize: scan.pageSize,
          snapshotAtMs: snapshotAt, appliedAtMs: appliedAt, pagesSent: pass.pages_sent, bytesSent: pass.bytes_sent,
          outcome, errorCode: '',
        }),
      };
    } catch (error) {
      // REPORT: any fault is the pass's outcome; the current replica is untouched (rename only ran on success).
      return await fail(`commit_error:${(error && error.code) || 'err'}`, 'failed');
    }
  }

  return {
    begin,
    groups,
    pages,
    commit,
    sweepExpired,
    // Test seams.
    _passes: passes,
    _pathsOf: pathsOf,
    passCount: () => passes.size,
  };
}

module.exports = {
  createReplicaReceiver,
  SLOT_DIR,
  GROUP_PAGES,
  PASS_TTL_MS,
  DISK_FLOOR_HEADROOM_BYTES,
  MAX_BODY_BYTES,
  PAGE_HASHES_SUFFIX,
  STAGING_INFIX,
  OUTCOMES,
};

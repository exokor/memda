'use strict';

// The BOX side of one replica pass: snapshot a local DB, hash its pages, exchange the 2-level hash with
// the coordinator, send only the differing pages, commit. The box always dials out; nothing here ever
// listens.
//
// THE SHAPE. `runReplicaPass({ dbName, dataDir, transport, nowMs })` →
// `{ outcome, pagesSent, bytesSent, snapshotSha, errorCode, state? }`. `outcome` is one of the
// coordinator's ledger vocabulary: 'applied' | 'unchanged' | 'refused' | 'failed'. It NEVER throws — a
// transport or snapshot fault is reported as `failed` with an `errorCode`, so the caller's loop can
// record the pass and move on. A `failed`/`refused` return also carries `state: { outcome, error_code }`
// (the coordinator ledger's own vocabulary); there is no route that writes that ledger from the box, so
// the caller names it in the box's pass log line.
//
// A CONSISTENT SNAPSHOT. Two paths, probed at run time, because the live file is WAL and a raw
// read would miss its frames:
//   * PREFERRED — read and hash every page through the `sqlite_dbpage` virtual table inside ONE read
//     transaction on this box's own read-only connection. No copy of a multi-GB file.
//   * OTHERWISE — the SQLite online backup API copies the DB into a box-local staging file under
//     `<dataDir>/box-replica-staging/<db_name>` (one uninterrupted read transaction, so a live writer
//     cannot restart it: lib/backup-copy.js), and that file is hashed with `scanPages`. This path
//     REFUSES to start when the data dir's free space is under 2 × the DB size (there is not room for
//     the copy; `errorCode: 'disk_floor'`).
// `probeDbpage` reports which path is taken; MEASURED in this tree, `sqlite_dbpage` is NOT
// compiled into better-sqlite3's or node:sqlite's SQLite, so
// the backup-API fallback is the live path today.
//
// HASHES. Page hashes are EXACTLY what shared `scanPages` produces for the same bytes (page 1
// from byte 100, every other page whole), so the receiver compares like with like. `snapshot_sha`
// is sha256 over the ordered page-hash list. Group hashes come from the shared `groupHashes`
// (`GROUP_PAGES` pages per group), the level the coordinator compares first.
//
// THE EXCHANGE. `begin` carries this box's identity; a `slot: 'refused'` or a commit
// `outcome: 'refused'` becomes outcome `refused` with the coordinator's `error_code`. When the
// coordinator's group hashes all match AND its page count equals ours, no pages are sent and the
// outcome is `unchanged`. Otherwise `groups` is asked for the differing groups only, the
// differing pages (plus every page beyond the coordinator's page count) are sent in `pages` batches
// whose JSON body stays ≤ 2 MiB, and `commit` carries `{ snapshot_sha, page_count, snapshot_at_ms }`.
// A thrown transport error (a 404 from an undeployed coordinator, a dial fault, a fake's
// mid-upload throw in a test) becomes `failed`; nothing is ever thrown out of this module.
//
// RESPONSE EXTENSIONS OVER THE BASE EXCHANGE (a receiver must match): `begin` also returns `pass_id`
// (the handle `groups`/`pages`/`commit` carry) and `page_count` (the coordinator's CURRENT replica
// length, so the box can decide "no pages" and "pages beyond" without a second round trip). Both default
// safely when absent: a missing `pass_id` is minted locally, a missing `page_count` degrades to "count
// unknown" (group hashes alone decide `unchanged`, and no beyond-count pages are added).

const path = require('node:path');
const crypto = require('node:crypto');

const Database = require('better-sqlite3');

const { scanPages, groupHashes } = require('@memda/shared/page-map');
const { readDbIdentity, REPLICA_DB_NAMES } = require('@memda/shared/db-identity');
const { copyViaBackupApi } = require('./backup-copy');

// Every filesystem touch here is ASYNC (fs.promises): this module is loaded on the CTM main thread
// (the hosted sync worker), so a synchronous stat/mkdir/open site would be an unledgered main-thread
// block (bin/main-thread-lint.js). The callers already await.
const fsp = require('node:fs').promises;

// Replica constants.
const REPLICA_DBS = Object.freeze([...REPLICA_DB_NAMES]);
const GROUP_PAGES = 256; // pages per group hash (sqlite3_rsync protocol-2 shape)
const PASS_INTERVAL_MS = 10 * 60 * 1000; // the pass cadence

// The box-local staging directory, under the CTM data dir.
const STAGING_DIR = 'box-replica-staging';
// The `/api/sync/apply` body cap reused for `pages`.
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** Both outcomes and the one error code this module owns are the coordinator's own closed vocabulary. */
const OUTCOMES = Object.freeze(['applied', 'unchanged', 'refused', 'failed']);

/**
 * The `{ outcome, error_code }` pair a failed or refused pass carries, in the coordinator ledger's own
 * vocabulary (`box_db_replica_state`). The box has no route that records its own outcome on the
 * coordinator — a pass is the four replica calls, and a fault BETWEEN them is never sent — so this pair
 * is what the box's own pass log line names (lib/box-replica-client.js), not a coordinator round trip.
 */
function _passState(outcome, errorCode) {
  return { outcome, error_code: String(errorCode || '') };
}

function _nowMs(nowMs) {
  try {
    const value = Number(typeof nowMs === 'function' ? nowMs() : Date.now());
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  } catch {
    return Date.now(); // expected: a throwing injected clock degrades to the wall clock
  }
}

function _sha256Hex(buffer) {
  return crypto.hash('sha256', buffer, 'hex');
}

/** The box's live uuid (lib/machine-self.js), or '' before it is loaded. Never throws. */
function _boxUuid() {
  try {
    return String(require('./machine-self').getBoxUuid() || '');
  } catch {
    return ''; // expected: no machine-self in this tree ⇒ the identity row's box_uuid is the fallback
  }
}

/** This CTM instance's id, or '' when the CTM DB is not open (lib/instance-identity-access.js). Never throws. */
function _instanceId() {
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return identity && typeof identity.instanceId === 'string' ? identity.instanceId : '';
  } catch {
    return ''; // expected: identity not resolvable yet ⇒ the begin body carries ''
  }
}

/**
 * The box-DB replica switch, default ON in source. FALSE when EITHER:
 *   * the env flag `MEMDA_BOX_DB_REPLICA` is off (`=== '0'`, read through the ONE parser,
 *     lib/env-flags.js, as lib/box-identity.js does, so this module never touches `process.env`
 *     itself — tools/flag-lint.js), OR
 *   * the runtime pause state says paused (lib/box-replica-pause.js `replicaPauseState()`).
 * The env flag is the boot-level switch; the pause state is the persisted, restart-free one. The
 * scheduler's gate (lib/box-replica-client.js) reads this, so a pause takes effect on the next pass —
 * no env change and no CTM restart.
 *
 * SYNCHRONOUS and filesystem-free: the pause state comes from lib/box-replica-pause.js's in-memory cache,
 * refreshed asynchronously (module-load kick-off, an unref'd 30 s timer, and right after a write), so the
 * main thread never blocks on a read here. There is no `dataDir` parameter — the cache follows the data
 * dir the pause module was last refreshed with (in production, the canonical CTM data dir).
 */
function replicaPassEnabled() {
  let envOn;
  try {
    envOn = require('./env-flags').boolFlag('MEMDA_BOX_DB_REPLICA', true);
  } catch {
    envOn = true; // expected: no flag module in this tree ⇒ the default-ON polarity
  }
  if (!envOn) return false;
  try {
    return require('./box-replica-pause').replicaPauseState().paused !== true;
  } catch {
    return true; // expected: a pause-module fault must not wedge the replica off — the env flag still decides
  }
}

/** Probe: does this SQLite build expose the `sqlite_dbpage` virtual table? Never throws. */
function probeDbpage(db) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    db.prepare('SELECT count(*) AS n FROM sqlite_dbpage').get();
    return true;
  } catch {
    return false; // expected: the table is not compiled in ⇒ the backup-API fallback is used
  }
}

/** PRAGMA readers that work on a read-only handle; both answer a positive integer or 0. */
function _pragmaInt(db, name) {
  try {
    const row = db.prepare(`PRAGMA ${name}`).get();
    const value = row ? Object.values(row)[0] : 0;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  } catch {
    return 0; // expected: a closed handle answers nothing
  }
}

/** Free bytes on the filesystem holding `dir`, or Infinity when it cannot be read (fail open to the copy). */
async function _freeBytes(dir) {
  try {
    const stat = await fsp.statfs(dir);
    return Number(stat.bsize) * Number(stat.bavail);
  } catch {
    return Infinity; // expected: an unreadable statfs must not block a pass the disk can hold
  }
}

/**
 * PREFERRED snapshot: hash every page through `sqlite_dbpage` under ONE read transaction. Returns
 * `{ pageSize, pageCount, hashes, readPage, close }`. `readPage(no)` answers the page's full bytes
 * (page 1 includes the 100-byte file header; the hash rule excludes it, matching scanPages).
 */
function _acquireViaDbpage(source) {
  const pageSize = _pragmaInt(source, 'page_size');
  const pageCount = _pragmaInt(source, 'page_count');
  if (!pageSize || !pageCount) throw new Error('sqlite_dbpage: page_size/page_count unavailable');
  const select = source.prepare('SELECT data FROM sqlite_dbpage WHERE pgno = ?');
  const hashes = Buffer.allocUnsafe(pageCount * 20);
  source.exec('BEGIN');
  try {
    for (let page = 1; page <= pageCount; page += 1) {
      const row = select.get(page);
      const data = Buffer.from(row.data);
      const bytes = page === 1 ? data.subarray(100) : data; // page 1 hashes from the file header's end
      crypto.hash('sha1', bytes, 'buffer').copy(hashes, (page - 1) * 20);
    }
  } finally {
    source.exec('COMMIT');
  }
  return {
    pageSize,
    pageCount,
    hashes,
    readPage: (no) => Buffer.from(select.get(no).data),
    close: () => { try { source.close(); } catch { /* expected: a double-close costs nothing */ } },
  };
}

/**
 * FALLBACK snapshot: copy `dbPath` into `stagingPath` with the online backup API (one read
 * transaction, lib/backup-copy.js), hash it with `scanPages`, and read pages back out of the staging
 * file. Returns `{ pageSize, pageCount, hashes, readPage, close }`.
 */
async function _acquireViaBackup(dbPath, stagingPath) {
  await fsp.mkdir(path.dirname(stagingPath), { recursive: true });
  const source = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await copyViaBackupApi(source, stagingPath);
  } finally {
    try { source.close(); } catch { /* expected: a close failure must never mask the copy outcome */ }
  }
  const scan = await scanPages(stagingPath, { refuseWal: true });
  const handle = await fsp.open(stagingPath, 'r');
  return {
    pageSize: scan.pageSize,
    pageCount: scan.pageCount,
    hashes: scan.hashes,
    // The FULL page bytes: page 1 keeps its 100-byte file header, so the receiver reassembles the
    // exact source file (its own scanPages then hashes page 1 from byte 100).
    readPage: async (no) => {
      const buf = Buffer.allocUnsafe(scan.pageSize);
      await handle.read(buf, 0, scan.pageSize, (no - 1) * scan.pageSize);
      return buf;
    },
    close: async () => { try { await handle.close(); } catch { /* expected: already closed */ } },
  };
}

/**
 * The `pages` request bodies for `pageNos`, each a JSON body ≤ MAX_BODY_BYTES, yielded one at a time as
 * an async generator. The caller sends each batch (awaits `transport.pages`) before pulling the next, so
 * peak memory is O(one batch) and independent of the database size. The old array-of-batches form
 * materialised EVERY page — ~1.33x the DB size in base64 JS strings — before the first send, so a full
 * copy of a multi-GB database OOM'd the worker-thread heap. Batch boundaries, page order and the
 * ≤ MAX_BODY_BYTES cap are unchanged.
 */
async function* _pageBatches(snapshot, pageNos) {
  let current = [];
  let bytes = 0;
  for (const no of pageNos) {
    const page = await snapshot.readPage(no);
    const entry = { no, b64: page.toString('base64') };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    // A single page that alone exceeds the cap cannot happen for a legal page size (65536 → ≈87 KB
    // base64), so the flush check is only ever the batch boundary.
    if (current.length && bytes + entryBytes > MAX_BODY_BYTES) {
      yield current;
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += entryBytes;
  }
  if (current.length) yield current;
}

/**
 * One box-side pass. See the module header for the full contract. NEVER throws: every fault is
 * reported as an outcome.
 *
 * @param {object} args
 * @param {string} args.dbName one of REPLICA_DBS
 * @param {string} args.dataDir the CTM data dir holding the DB files
 * @param {{begin:Function, groups:Function, pages:Function, commit:Function}} args.transport the replica RPC
 * @param {() => number} [args.nowMs] the clock (integer ms)
 * @param {string} [args.instanceId] this CTM instance's id, passed IN by the caller. The worker thread
 *   runs with no CTM db module open, so `_instanceId()` below always fails there (the source of the
 *   `initDb()` boot log flood); the main thread resolves it and hands it over as plain data.
 * @param {string} [args.boxUuid] this box's uuid, likewise passed IN when the worker has no `machine-self`
 *   cache loaded; falls back to `_boxUuid()`/the identity row's own `box_uuid`.
 * @returns {Promise<{outcome:string, pagesSent:number, bytesSent:number, snapshotSha:string|null, errorCode:string, errorCause:string, errorOrigin:string, state?:{outcome:string, error_code:string}}>}
 *   `state` is present on the `failed`/`refused` returns only: the same outcome + error code in the
 *   coordinator ledger's vocabulary, for the box's own pass log line (see `_passState`).
 */
async function runReplicaPass({ dbName, dataDir, transport, nowMs = Date.now, instanceId: injectedInstanceId = '', boxUuid: injectedBoxUuid = '' } = {}) {
  let snapshot = null;
  // `errorCause`/`errorOrigin` carry the DIAL detail beside the closed errorCode vocabulary, so
  // the worker's failure line reads `code=dial_failed cause=DEPTH_ZERO_SELF_SIGNED_CERT origin=lan`.
  const fail = (errorCode, pagesSent = 0, bytesSent = 0, snapshotSha = null, detail = null) => {
    const code = String(errorCode || 'replica_error');
    return {
      outcome: 'failed',
      pagesSent,
      bytesSent,
      snapshotSha,
      errorCode: code,
      errorCause: String((detail && detail.causeCode) || ''),
      errorOrigin: String((detail && detail.origin) || ''),
      state: _passState('failed', code),
    };
  };
  try {
    const name = String(dbName || '');
    if (!name || !dataDir || !transport || typeof transport.begin !== 'function') {
      return fail('bad_request');
    }
    const at = _nowMs(nowMs);
    const dbPath = path.join(dataDir, name);
    const stagingPath = path.join(dataDir, STAGING_DIR, name);

    // --- identity -------------------------------------------------------------------------------
    // Read the row from this box's own read-only connection; keep no handle open past the snapshot.
    const identityHandle = new Database(dbPath, { readonly: true, fileMustExist: true });
    let identity = null;
    let useDbpage = false;
    try {
      identity = readDbIdentity(identityHandle) || null;
      useDbpage = probeDbpage(identityHandle);
      if (useDbpage) snapshot = _acquireViaDbpage(identityHandle); // keeps identityHandle open via readPage
    } catch (probeErr) {
      if (snapshot) { await snapshot.close(); snapshot = null; }
      try { identityHandle.close(); } catch { /* expected: already closed */ }
      throw probeErr;
    }
    if (!snapshot) {
      try { identityHandle.close(); } catch { /* expected: already closed */ }
    }

    const dbUuid = String((identity && identity.db_uuid) || '');
    const generation = Number((identity && identity.generation) || 1) || 1;
    // Identity: prefer the values the MAIN thread passed in — the worker thread has neither a
    // CTM db module (for the instance id) nor a loaded `machine-self` cache (for the box uuid). The old
    // readers stay as the fallback a direct main-thread caller (the integration tests) still uses.
    const boxUuid = String(injectedBoxUuid || '') || _boxUuid() || String((identity && identity.box_uuid) || '');
    const instanceId = String(injectedInstanceId || '') || _instanceId();

    // --- fallback snapshot (with the disk floor) ------------------------------------------------
    if (!snapshot) {
      let dbSize = 0;
      try { dbSize = (await fsp.stat(dbPath)).size; } catch { dbSize = 0; }
      const free = await _freeBytes(dataDir);
      if (Number.isFinite(free) && free < 2 * dbSize) {
        return { outcome: 'refused', pagesSent: 0, bytesSent: 0, snapshotSha: null, errorCode: 'disk_floor', errorCause: '', errorOrigin: '', state: _passState('refused', 'disk_floor') };
      }
      snapshot = await _acquireViaBackup(dbPath, stagingPath);
    }

    const { pageSize, pageCount, hashes } = snapshot;
    const snapshotSha = _sha256Hex(hashes);
    const groups = groupHashes(hashes, GROUP_PAGES);

    // --- begin ----------------------------------------------------------------------------------
    const begin = await transport.begin({
      box_uuid: boxUuid, instance_id: instanceId, db_uuid: dbUuid, db_name: name,
      generation, page_size: pageSize, page_count: pageCount,
    }) || {};
    if (begin.slot === 'refused') {
      const refusedCode = String(begin.error_code || 'refused');
      return { outcome: 'refused', pagesSent: 0, bytesSent: 0, snapshotSha, errorCode: refusedCode, errorCause: '', errorOrigin: '', state: _passState('refused', refusedCode) };
    }
    const passId = typeof begin.pass_id === 'string' && begin.pass_id ? begin.pass_id : crypto.randomUUID();
    const coordGroups = Array.isArray(begin.group_hashes) ? begin.group_hashes : [];
    const coordCount = Number(begin.page_count);
    const haveCoordCount = Number.isInteger(coordCount) && coordCount >= 0;

    // Same length and every group hash equal ⇒ nothing changed, send nothing.
    const groupsMatch = coordGroups.length === groups.length && coordGroups.every((h, i) => h === groups[i]);
    if (begin.slot !== 'new' && groupsMatch && haveCoordCount && coordCount === pageCount) {
      const committed = await transport.commit({ pass_id: passId, snapshot_sha: snapshotSha, page_count: pageCount, snapshot_at_ms: at }) || {};
      if (committed.outcome === 'refused') {
        const refusedCode = String(committed.error_code || 'refused');
        return { outcome: 'refused', pagesSent: 0, bytesSent: 0, snapshotSha, errorCode: refusedCode, errorCause: '', errorOrigin: '', state: _passState('refused', refusedCode) };
      }
      return { outcome: 'unchanged', pagesSent: 0, bytesSent: 0, snapshotSha, errorCode: '', errorCause: '', errorOrigin: '' };
    }

    // --- differing groups, then differing pages -------------------------------------------------
    const diffGroups = [];
    for (let g = 0; g < groups.length; g += 1) if (coordGroups[g] !== groups[g]) diffGroups.push(g);

    const differing = new Set();
    if (diffGroups.length) {
      const resp = await transport.groups({ pass_id: passId, groups: diffGroups }) || {};
      const theirs = (resp && resp.page_hashes) || {};
      for (const g of diffGroups) {
        const list = Array.isArray(theirs[g]) ? theirs[g] : [];
        const from = g * GROUP_PAGES;
        const to = Math.min(from + GROUP_PAGES, pageCount);
        for (let p = from; p < to; p += 1) {
          const mine = hashes.subarray(p * 20, p * 20 + 20).toString('hex');
          if (list[p - from] !== mine) differing.add(p + 1); // 1-based page number
        }
      }
    }
    // Every page beyond the coordinator's current length is new to it.
    if (haveCoordCount) for (let p = coordCount + 1; p <= pageCount; p += 1) differing.add(p);

    // Page 1 opens with the 100-byte SQLite file header (page count at 28, freelist trunk/count at
    // 32/36, the change counter) and the page hash skips exactly those bytes, so a change confined to
    // them marks no page as differing. A delta that omits page 1 then leaves the coordinator's PREVIOUS
    // header over the new body and its quick_check refuses the file. Page 1 comes along with every delta.
    if (pageCount >= 1) differing.add(1);

    const pageNos = [...differing].sort((a, b) => a - b);

    let pagesSent = 0;
    let bytesSent = 0;
    // Stream one batch at a time: each is sent before the next pages are read, so the pass never holds
    // the whole file in memory (a full copy of a multi-GB DB used to OOM here).
    for await (const pages of _pageBatches(snapshot, pageNos)) {
      const body = { pass_id: passId, pages };
      await transport.pages(body);
      pagesSent += pages.length;
      bytesSent += Buffer.byteLength(JSON.stringify(body));
    }

    // --- commit ---------------------------------------------------------------------------------
    const committed = await transport.commit({ pass_id: passId, snapshot_sha: snapshotSha, page_count: pageCount, snapshot_at_ms: at }) || {};
    if (committed.outcome === 'refused') {
      const refusedCode = String(committed.error_code || 'refused');
      return { outcome: 'refused', pagesSent, bytesSent, snapshotSha, errorCode: refusedCode, errorCause: '', errorOrigin: '', state: _passState('refused', refusedCode) };
    }
    return { outcome: 'applied', pagesSent, bytesSent, snapshotSha, errorCode: '', errorCause: '', errorOrigin: '' };
  } catch (error) {
    // REPORT: a transport/dial/404/snapshot fault is the pass's outcome, never a throw into the loop.
    const code = error && typeof error.code === 'string' && error.code ? error.code : 'replica_error';
    return fail(code, 0, 0, null, error);
  } finally {
    if (snapshot && typeof snapshot.close === 'function') {
      try { await snapshot.close(); } catch { /* expected: cleanup must never mask the outcome */ }
    }
  }
}

module.exports = {
  runReplicaPass,
  probeDbpage,
  replicaPassEnabled,
  REPLICA_DBS,
  GROUP_PAGES,
  PASS_INTERVAL_MS,
  STAGING_DIR,
  MAX_BODY_BYTES,
  OUTCOMES,
};

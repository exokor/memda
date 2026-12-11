'use strict';

// SQLite ONLINE BACKUP API copy — single-step.
//
// WHY: every member of a daily backup set was copied with
// `VACUUM INTO` and then gzipped in node. VACUUM INTO rebuilds every table and index, and on a large
// database that run overran the backup budget — so a day could close on `timeout` with no core
// member. SQLite's online backup API is a page copy and already backs the non-daily `createBackup`
// path in db/parts/16-create-backup.js.
//
// THROUGHPUT — two measured shapes, with their conditions:
//   * a small fixture with almost NO secondary indexes: VACUUM INTO is the FASTER leg here, because an
//     index-poor file has little to rebuild, so the page copy has no advantage;
//   * an index-heavy database: the backup API wins, because the index rebuild is what VACUUM INTO
//     pays for and a page copy does not.
// So it is a throughput win exactly where it matters (an index-heavy core) and a small loss on a
// toy fixture. The switch's own reason is the one below: a single-step copy is one uninterrupted read
// transaction, so there is no restart-on-writer-commit loop and no multi-hour worst case.
//
// SINGLE-STEP, and why it matters: better-sqlite3's `db.backup()` runs the copy in page STEPS
// (better-sqlite3/lib/methods/backup.js -> `sqlite3_backup_step`; sqlite3.h: "If the source
// database is modified by an external process ... then the backup will be automatically restarted
// by the next call to sqlite3_backup_step()"). The live CTM writer touches the source constantly, so
// a small step budget can restart the copy indefinitely. A `progress` handler that returns a value
// >= the source page count makes the whole copy finish inside ONE `sqlite3_backup_step` call, i.e.
// under one source read transaction. In WAL mode that blocks neither writers nor readers; it only
// delays checkpoint completion for the copy's duration.
//
// MEASURED (better-sqlite3 12.11.1, a small page source):
//   * `progress: () => 0x7fffffff` -> exactly ONE progress call; copy completes single-step.
//   * no handler (better-sqlite3's 100-page default) -> 103 progress calls (the restart window).
//   * `progress: () => 0` -> NEVER completes (transfer(0) copies 0 pages each step) — so 0 is NOT
//     the single-step value; a value >= the page count is.
// better-sqlite3 exposes no `pages` option (`db.backup(filename, { progress })` only; the progress
// return is clamped to [0, 0x7fffffff]), so the handler return is the only lever.
//
// KILL EVIDENCE: a SIGKILLed single-step copy leaves `<dest>.db` plus a
// `<dest>.db-journal` rollback journal on disk — the SAME positive evidence the boot recovery
// already gates on (lib/daily-backup-scheduler.js#discardKilledSet). No new `.partial` marker is
// needed, and "delete only on positive evidence" is unchanged.

const fs = require('node:fs');
const path = require('node:path');
const { strFlag } = require('./env-flags');

// Every filesystem touch here is ASYNC (fs.promises): this module is loaded on the CTM main thread
// (db/parts/16-create-backup.js requires it) as well as inside the backup worker, so a synchronous
// stat/rm/write site would be an unledgered main-thread block (bin/main-thread-lint.js). The callers
// are already async and await these, so the observable behaviour is unchanged.
const fsp = fs.promises;

// The largest page budget better-sqlite3 accepts (its progress return is clamped to 0x7fffffff).
// Any value >= the source page count finishes the copy in one step; the clamp makes this the max.
const MAX_PAGES = 0x7fffffff;

async function fileSizeOrZero(filePath) {
  try { return (await fsp.stat(filePath)).size; } catch { return 0; }
}

// Copy an OPEN better-sqlite3 Database to `destPath` in ONE step. `source` MUST be open readonly and
// MUST NOT be written between the call and its resolution. Returns { copyMs, bytes }.
async function copyViaBackupApi(source, destPath) {
  if (!source || typeof source.backup !== 'function') {
    throw new TypeError('copyViaBackupApi requires an open better-sqlite3 database');
  }
  const startedAt = Date.now();
  await source.backup(destPath, { progress: () => MAX_PAGES });
  return { copyMs: Date.now() - startedAt, bytes: await fileSizeOrZero(destPath) };
}

// Open `srcPath` readonly, copy it to `tmpPath` with the online backup API, and quick_check the
// result. Throws (after removing `tmpPath`) when the copy is not a readable database. The caller
// passes the sqlite-driver factory and the quick-check reader so this stays free of CTM state.
// Returns { copyMs, bytes }.
async function snapshotViaBackupApi({ srcPath, tmpPath, openSource, quickCheckFile }) {
  await fsp.rm(tmpPath, { force: true });
  const source = openSource(srcPath);
  let out;
  try {
    out = await copyViaBackupApi(source, tmpPath);
  } finally {
    try { source.close(); } catch { /* expected: a close failure must never mask the copy's own outcome */ }
  }
  const check = quickCheckFile(tmpPath);
  if (!check.ok) {
    try { await fsp.rm(tmpPath, { force: true }); } catch { /* expected: best-effort removal; the throw below is the outcome */ }
    throw new Error(`quick_check failed: ${check.error}`);
  }
  return out;
}

// The one member log line: the split between the copy leg and the gzip leg, in ms, plus the
// uncompressed byte count. Kept here so the base and the domain siblings format it identically.
function memberLogLine(member, copyMs, gzipMs, bytes) {
  return `[backup] member ${member} copy_ms=${copyMs} gzip_ms=${gzipMs} bytes=${bytes}`;
}

// Remove a finished copy's raw `.db` sidecars. The online backup API copies the SOURCE header's
// journal mode, so a copy of CTM's WAL databases lands in WAL mode (VACUUM INTO's
// output is journal_mode=delete, so this is new with the API), and the readonly quick_check open
// then strands `<tmpPath>-wal` + `-shm` beside it — a readonly connection cannot checkpoint them
// away. `_finalizeBackupAsync` already does this for the BASE member
// (db/parts/16-create-backup.js:1134-1136); each domain sibling must mirror it or every run adds two
// files per member that no retention sweep collects (the sweep removes artifact names, and a sidecar
// is not one). Best-effort: the `.gz` is already written and verified, so a failed unlink here must
// never fail the backup.
async function removeCopySidecars(tmpPath) {
  for (const ext of ['-wal', '-shm']) {
    try { await fsp.rm(tmpPath + ext, { force: true }); } catch { /* expected: a sidecar already gone costs nothing */ }
  }
}

// GZIP LEVEL. Once the copy leg is a single page copy, the gzip leg
// is the whole remaining cost of the daily core member, and node's default level 6 deflates at roughly
// a third of level 1's rate on CTM's own data. On a large compressible backup-API copy
// (mixed text/JSON rows + secondary indexes), single stream,
// `zlib.createGzip`, on a busy host (so absolute MB/s are
// pessimistic; the level RATIO is the decision):
//   level 6 — the old default; level 3 — a faster leg for a somewhat larger member; level 1 — a
//   ~3x faster leg for a ~31% larger member.
// Level 1 is ~3x level 6 for a ~31% larger member: on a large core that is minutes of gzip saved per
// day several times over. gunzip decodes every level (asserted on the restore path,
// tests/backup-worker-timeout-gzip.test.js B6), so the level is a knob, not a format commitment.
// Policy: a member over 4 GiB (the core member on a full deployment) gzips at level 1 — its gzip leg
// is what the daily budget actually has to hold — while everything smaller keeps level 6, where the
// extra seconds are irrelevant and the bytes are not.
const LARGE_MEMBER_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_GZIP_LEVEL = 6;
const LARGE_GZIP_LEVEL = 1;
const GZIP_LEVEL_ENV = 'CTM_BACKUP_GZIP_LEVEL';

// Pure verdict: { level, source } where source is 'env' (a valid CTM_BACKUP_GZIP_LEVEL override) or
// 'size-default'. zlib accepts 0..9; anything else is not a zlib level and is ignored rather than
// passed through (zlib would throw RangeError and fail the whole backup).
function resolveGzipLevel({ memberBytes, rawLevel } = {}) {
  const parsed = Number.parseInt(String(rawLevel ?? '').trim(), 10);
  if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 9) return { level: parsed, source: 'env' };
  const bytes = Number(memberBytes) || 0;
  return { level: bytes > LARGE_MEMBER_BYTES ? LARGE_GZIP_LEVEL : DEFAULT_GZIP_LEVEL, source: 'size-default' };
}

// The wired form: resolve, log ONE line so a run shows the level and where it came from, and return the
// number the caller passes to zlib. An override that is present but not a valid level is reported
// (silently ignoring a typo'd env var is how a "why is this still slow" hunt starts). The env read goes
// through lib/env-flags (the one flag reader — tools/flag-lint.js), so callers outside this module never
// touch process.env.CTM_BACKUP_GZIP_LEVEL themselves.
function gzipLevelForMember({ member, memberBytes, rawLevel = strFlag('CTM_BACKUP_GZIP_LEVEL', ''), log = console.error }) {
  const decision = resolveGzipLevel({ memberBytes, rawLevel });
  if (rawLevel != null && String(rawLevel).trim() !== '' && decision.source !== 'env') {
    log(`[backup] ignoring ${GZIP_LEVEL_ENV}=${rawLevel} (want an integer 0-9)`);
  }
  log(`[backup] gzip_level member=${member} bytes=${Number(memberBytes) || 0} level=${decision.level} source=${decision.source}`);
  return decision.level;
}

// Snapshot every live domain sibling (core/telemetry) of a base backup into the same set, using the
// online backup API for the copy and streaming gzip for the pack. Lives here (not in
// db/parts/16-create-backup.js) so that file stays under its 1500-line cap. The caller injects the
// sqlite driver opener, the quick-check reader, the async gzip and the size reader, so this stays
// free of CTM module state. A member that did not gzip is a FAILED member — the caller rejects and
// discards the whole set. Returns the produced `.gz` basenames. The gzip seam takes the domain name
// as its third argument so the level line names the member (see gzipLevelForMember).
async function snapshotDomainSiblingsAsync({
  ts, tag, backupDir, siblings, openSource, quickCheckFile, gzipAsync, fileSizeOrZero, log = console.error,
}) {
  const produced = [];
  for (const sibling of siblings) {
    const tmpPath = path.join(backupDir, `${sibling.domain}-${ts}${tag}.db`);
    const gzPath = `${tmpPath}.gz`;
    await fsp.rm(gzPath, { force: true });
    let copy;
    try {
      copy = await snapshotViaBackupApi({ srcPath: sibling.path, tmpPath, openSource, quickCheckFile });
    } catch (e) {
      throw new Error(`Backup of domain "${sibling.domain}" failed: ${e.message}`);
    }
    const gzStartedAt = Date.now();
    const gzResult = await gzipAsync(tmpPath, gzPath, sibling.domain);
    if (gzResult !== gzPath) {
      throw new Error(`Backup of domain "${sibling.domain}" failed: gzip did not produce a verified .gz`
        + ` (member=${path.basename(tmpPath)}, bytes=${fileSizeOrZero(tmpPath)})`);
    }
    log(memberLogLine(sibling.domain, copy.copyMs, Date.now() - gzStartedAt, copy.bytes));
    // The .gz is verified above; the raw member and its WAL sidecars are now dead weight (see
    // removeCopySidecars). Dropping them keeps the set a set of exactly the artifacts it names.
    await removeCopySidecars(tmpPath);
    produced.push(path.basename(gzResult));
  }
  return produced;
}

module.exports = {
  copyViaBackupApi, snapshotViaBackupApi, snapshotDomainSiblingsAsync, memberLogLine, removeCopySidecars, MAX_PAGES,
  resolveGzipLevel, gzipLevelForMember, LARGE_MEMBER_BYTES, DEFAULT_GZIP_LEVEL, LARGE_GZIP_LEVEL, GZIP_LEVEL_ENV,
};

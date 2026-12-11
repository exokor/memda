'use strict';

// Re-derive the two brand-spelled history hashes of the migrated CTM database, so the new build
// reads its already-imported conversation history as ITS OWN and does not start a fresh import.
//
// The product keeps two sha256 values whose DOMAIN SEPARATOR spells the brand, and the oss export
// renames every brand spelling it ships:
//
//   1. the SOURCE FINGERPRINT -- packages/ctm/lib/memda-history-source-fingerprint.js:17
//      `FINGERPRINT_SCHEME = '<brand>-history-source-v3'`, hashed at :25 as
//      sha256(scheme NUL ino NUL floor(birthtimeMs) NUL basename(realpath) NUL first <=64 KiB).
//      Stored in `conversation_session_cutover_v2.import_source_fingerprint` and
//      `.verified_source_fingerprint`, in `conversation_ingest_cursor_v2.source_fingerprint` (keyed by
//      the cutover row's source_id) and in `conversation_session_generation_v2.source_fingerprint`
//      (keyed by session_id) -- the migrator writes the same observed fingerprint into all four
//      (memda-history-migrator-v2.js:337/:365/:413 via conversation-store-v2.js:864/:583).
//   2. the VISIBLE DIGEST -- packages/ctm/lib/memda-history-cutover-v2.js:429 `_visibleDigest`
//      = sha256('<brand>-history-cutover-v2' NUL then, per staged row in (position_key, stable_key)
//      order, length-prefixed position_key, stable_key and content_hash). Stored in
//      `conversation_session_cutover_v2.verified_visible_digest`.
//
// Both cells are copied verbatim by the migration, so after the switch the public build recomputes with
// its own label, the stored value never matches, `activeCompatible`
// (memda-history-migrator-v2.js:252-258) is false, a fresh import generation starts from byte 0 and it
// collides on `conversation_projection_v2` UNIQUE(session_id, position_key) -- a first-boot failure.
//
// This module is the migrator's answer: on the TARGET CTM copy, and only there, re-derive each stored
// hash under the CURRENT brand's label. A hash is only ever rewritten when the LEGACY-label value
// recomputed from the ORIGINAL source file equals what the row stores -- the proof that the source the
// legacy build hashed is the source this row is about. A row whose source changed or is gone is left
// byte-identical and counted: the product's own re-import logic then handles it exactly as it would
// have before the switch. Counts, never a mismatch refusal (a mismatch is data, not a bug).
//
// Both labels are BUILT from brand.js's own fields (`stateDirId`, the bare lower-case brand slug: the
// legacy field is held out of the export's rename, the current one is renamed by it), never spelled: a
// literal label would be renamed BY the export, the two labels would collapse into one, and the
// migrator could no longer recompute what the legacy build stored. In tools the pair is the identity,
// which is why every row reads `alreadyCurrent` here; the non-identity pair is what the export
// produces and what the tests inject.
//
// Safety: the target copy is opened READ-WRITE (the one write this module makes, in one transaction);
// the source file is only ever stat'd and read (<=64 KiB, read-only). A transcript's path and content
// are never printed, returned or logged -- every report is counts.
//
// Requires only node: builtins, ../brand.js and siblings (files-manifest.js's published-alone rule).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { LEGACY, CURRENT } = require('../brand');

// The prefix window the product hashes (memda-history-source-fingerprint.js:16).
const MAX_PREFIX_BYTES = 64 * 1024;
// The hash's own suffix, brand-free: only the LABEL in front of it spells the brand.
const SOURCE_SCHEME_SUFFIX = '-history-source-v3';
const DIGEST_LABEL_SUFFIX = '-history-cutover-v2';

// The CTM database's tables and columns. Every name here is brand-free, so the export never renames
// one and the same literals resolve in both trees (the columns are the manifest's own, see
// column-classes.json task-manager.db).
const TABLES = Object.freeze({
  cutover: 'conversation_session_cutover_v2',
  cursor: 'conversation_ingest_cursor_v2',
  generation: 'conversation_session_generation_v2',
  stage: 'conversation_import_stage_v2',
});
// The two fingerprint columns of the cutover row: the one the import wrote and the one its verification
// wrote. They are the same value in a healthy row, and each is repaired on its own evidence.
const CUTOVER_FINGERPRINT_COLUMNS = Object.freeze(['import_source_fingerprint', 'verified_source_fingerprint']);

const CODES = Object.freeze({ internal: 'history_fingerprints_failed' });

function historyError(code, message) {
  return Object.assign(new Error(message), { code });
}

const isFile = (file, fsImpl) => {
  try {
    return fsImpl.lstatSync(file).isFile();
  } catch {
    return false; // expected: an absent path is not a file to repair
  }
};

function hasTable(db, table) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

// ---- the two labels ------------------------------------------------------------------------------

/**
 * The domain-separator label one side of the brand pair writes: `<its bare slug>-history-source-v3`.
 * `stateDirId` is brand.js's own bare lower-case brand id (the legacy field is held out of the export's
 * rename, the current one is renamed by it), so the exported build derives its own label instead of
 * carrying a tools-tree literal -- and in tools the two sides are equal, which is why every legacy row
 * reads `alreadyCurrent` there.
 *
 * @param {{legacy: object, current: object}} brand the brand pair (../brand.js, or a test's pair)
 * @param {'legacy'|'current'} side which label to build
 * @returns {string}
 */
function sourceSchemeLabel(brand, side) {
  const pair = brand || { legacy: LEGACY, current: CURRENT };
  return `${(side === 'legacy' ? pair.legacy : pair.current).stateDirId}${SOURCE_SCHEME_SUFFIX}`;
}

/** The visible-digest label of one side: `<its bare slug>-history-cutover-v2`. */
function cutoverDigestLabel(brand, side) {
  const pair = brand || { legacy: LEGACY, current: CURRENT };
  return `${(side === 'legacy' ? pair.legacy : pair.current).stateDirId}${DIGEST_LABEL_SUFFIX}`;
}

// ---- the two hashes (the product's own formulas, re-derived here: the installer publishes alone) ----

/**
 * The product's source fingerprint for `file` under `label`: sha256 of
 * `label NUL ino NUL floor(birthtimeMs) NUL basename(realpath) NUL first <=64 KiB`. `null` when the
 * file cannot be opened or is not a file -- the caller counts that, never a throw (a missing source is
 * data: the product re-imports it).
 *
 * @returns {string|null}
 */
function sourceFingerprintDigest(label, file, fsImpl = fs) {
  if (!file) return null;
  let resolved;
  try {
    resolved = fsImpl.realpathSync(file);
  } catch {
    return null; // expected: the source is gone -- the row is counted, never guessed at
  }
  let fd;
  try {
    fd = fsImpl.openSync(resolved, 'r');
  } catch {
    return null; // expected: unreadable source, same as missing
  }
  try {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile()) return null;
    const size = Math.max(0, Number(stat.size || 0));
    const length = Math.min(MAX_PREFIX_BYTES, size);
    const prefix = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const got = fsImpl.readSync(fd, prefix, read, length - read, read);
      if (!got) break;
      read += got;
    }
    return crypto.createHash('sha256').update(`${label}\0`)
      .update(String(stat.ino ?? '')).update('\0')
      .update(String(Math.floor(Number(stat.birthtimeMs || 0)))).update('\0')
      .update(path.basename(resolved)).update('\0')
      .update(prefix.subarray(0, read))
      .digest('hex');
  } finally {
    try { fsImpl.closeSync(fd); } catch { /* expected: closing a handle this process already finished with */ }
  }
}

/**
 * The product's visible digest for `rows` (already in (position_key, stable_key) order) under `label`:
 * sha256 of `label NUL` then, per row, the length-prefixed (u32 BE) position_key, stable_key and
 * content_hash.
 */
function visibleDigest(label, rows) {
  const hash = crypto.createHash('sha256').update(`${label}\0`);
  for (const row of rows) {
    const values = [String(row.position_key), String(row.stable_key), row.content_hash];
    for (const value of values) {
      // A BLOB comes back from node:sqlite as a Uint8Array, a text cell as a string.
      const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(bytes.length);
      hash.update(length).update(bytes);
    }
  }
  return hash.digest('hex');
}

// ---- the path pair (the same recipe maps.js maps a path-class cell with) ---------------------------

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A directory prefix matches at a path boundary, exactly as maps.js pathRe does, so `~/.memda-oss`
// never matches `~/.memda`.
const prefixRe = (prefix) => new RegExp(`${escapeRegExp(prefix)}(?=/|$|[^A-Za-z0-9._-])`, 'g');
const trimSlashes = (value) => String(value).replace(/\/+$/, '');
const applyPrefix = (text, from, to) => text.replace(prefixRe(from), () => to);

/**
 * The ORIGINAL (legacy-side) path a migrated `source_path` cell came from: the inverse of the path map
 * the migrator applies -- brand home pairs (`<toHome>/<current home dir>` back to
 * `<fromHome>/<legacy home dir>`, and the `~/` form) then the `--path-alias` pairs in reverse (the
 * alias stage runs FIRST forward, so it is undone LAST here). A path the map never touched (a
 * transcript outside the home, e.g. under `~/.claude` or `~/.codex`) is returned unchanged -- it is
 * the same file.
 *
 * @param {string} value the migrated cell value
 * @returns {string} the legacy-side path
 */
function originalSourcePath(value, { fromHome = null, toHome = null, pathAliases = [], brand = { legacy: LEGACY, current: CURRENT } } = {}) {
  if (typeof value !== 'string' || !value) return value;
  let text = value;
  if (fromHome && toHome) {
    text = applyPrefix(text, `${trimSlashes(toHome)}/${brand.current.homeDirName}`, `${trimSlashes(fromHome)}/${brand.legacy.homeDirName}`);
    text = applyPrefix(text, `~/${brand.current.homeDirName}`, `~/${brand.legacy.homeDirName}`);
  }
  for (const alias of [...(pathAliases || [])].sort((a, b) => String(b.to).length - String(a.to).length)) {
    text = applyPrefix(text, String(alias.to), String(alias.from));
  }
  return text;
}

// `~/x` and a bare `~` mean the service user's home, as layout-source.js expands them.
function expandHome(value, homedir) {
  const text = String(value);
  if (text === '~') return homedir;
  if (text.startsWith('~/')) return path.join(homedir, text.slice(2));
  return text;
}

// ---- the repair -----------------------------------------------------------------------------------

function emptyCounts() {
  return {
    rows: 0, recomputed: 0, alreadyCurrent: 0, sourceChanged: 0, sourceMissing: 0,
    visible: { rows: 0, recomputed: 0, alreadyCurrent: 0, unmatched: 0 },
  };
}

/**
 * Repair one stored fingerprint cell.
 *
 *  * the stored value already equals the CURRENT-label recompute of the file the target build will
 *    read -> `alreadyCurrent` (this is what makes a second run a no-op);
 *  * else the LEGACY-label recompute of the ORIGINAL file equals the stored value -> the source is
 *    proven unchanged, so the CURRENT-label recompute of the TARGET file is stored (`recomputed`);
 *  * else the row is left byte-identical: `sourceMissing` when the original could not be resolved or
 *    is gone, `sourceChanged` when it is there and hashes differently.
 */
function repairFingerprintCell(db, ctx, { table, keyColumn, key, column, stored, targetPath, originalPath }) {
  if (typeof stored !== 'string' || !stored) return; // nothing stored: nothing to re-derive
  ctx.counts.rows += 1;
  if (ctx.digestFor('current', targetPath) === stored) {
    ctx.counts.alreadyCurrent += 1;
    return;
  }
  // Without the run's own path pair (a readopt whose journal is gone) the ORIGINAL file cannot be
  // named at all: nothing may be rewritten on a guess, and the row is counted as missing.
  const legacy = originalPath ? ctx.digestFor('legacy', originalPath) : null;
  if (legacy === null) {
    ctx.counts.sourceMissing += 1;
    return;
  }
  if (legacy !== stored) {
    ctx.counts.sourceChanged += 1;
    return;
  }
  const current = ctx.digestFor('current', targetPath);
  if (current === null) {
    // The file the target build will read is not there: whatever we wrote would be a value the
    // product itself could never recompute. Leave the row byte-identical and count it.
    ctx.counts.sourceMissing += 1;
    return;
  }
  if (!ctx.dryRun) db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${keyColumn} = ?`).run(current, key);
  ctx.counts.recomputed += 1;
}

// The stage rows the stored visible digest was taken over, in the product's own order.
function stageRows(db, sessionId, generation) {
  return db.prepare(`SELECT stable_key,content_hash,position_key FROM ${TABLES.stage}
    WHERE session_id = ? AND import_generation = ? ORDER BY position_key,stable_key`).all(sessionId, generation);
}

// One cutover row: its (up to four) source fingerprints by table, and its visible digest.
function repairCutoverRow(db, ctx, row, has) {
  const targetPath = expandHome(row.source_path, ctx.homedir);
  // The ORIGINAL file is only reachable through the run's own path pair; without it (`fromHome` is the
  // one half a readopt can lose) there is nothing to prove a stored value against.
  const originalPath = ctx.fromHome && ctx.toHome
    ? expandHome(originalSourcePath(row.source_path, ctx), ctx.homedir)
    : null;
  const both = { targetPath, originalPath };
  for (const column of CUTOVER_FINGERPRINT_COLUMNS) {
    repairFingerprintCell(db, ctx, { table: TABLES.cutover, keyColumn: 'session_id', key: row.session_id, column, stored: row[column], ...both });
  }
  // The cursor (keyed by the source id) and the session's generation row carry the very same observed
  // fingerprint (memda-history-migrator-v2.js:413). A row whose value is a DIFFERENT scheme -- the
  // generic importer hashes (provider, source id, dev, ino) -- is left alone by the same legacy-label
  // proof and counted as changed, never rewritten on a guess.
  if (has.cursor) {
    const cell = db.prepare(`SELECT source_fingerprint FROM ${TABLES.cursor} WHERE source_id = ?`).get(row.source_id);
    if (cell) {
      repairFingerprintCell(db, ctx, {
        table: TABLES.cursor, keyColumn: 'source_id', key: row.source_id, column: 'source_fingerprint', stored: cell.source_fingerprint, ...both,
      });
    }
  }
  if (has.generation) {
    const cell = db.prepare(`SELECT source_fingerprint FROM ${TABLES.generation} WHERE session_id = ?`).get(row.session_id);
    if (cell) {
      repairFingerprintCell(db, ctx, {
        table: TABLES.generation, keyColumn: 'session_id', key: row.session_id, column: 'source_fingerprint', stored: cell.source_fingerprint, ...both,
      });
    }
  }
  if (has.stage && typeof row.verified_visible_digest === 'string' && row.verified_visible_digest) {
    ctx.counts.visible.rows += 1;
    const rows = stageRows(db, row.session_id, row.import_generation);
    if (visibleDigest(ctx.legacyDigestLabel, rows) === row.verified_visible_digest) {
      const current = visibleDigest(ctx.currentDigestLabel, rows);
      if (!ctx.dryRun) {
        db.prepare(`UPDATE ${TABLES.cutover} SET verified_visible_digest = ? WHERE session_id = ?`).run(current, row.session_id);
      }
      ctx.counts.visible.recomputed += 1;
      return;
    }
    // The staged rows a digest could be recomputed over are either the CURRENT label's already or not
    // this generation's: both mean "leave it", the second counted as unmatched.
    if (visibleDigest(ctx.currentDigestLabel, rows) === row.verified_visible_digest) ctx.counts.visible.alreadyCurrent += 1;
    else ctx.counts.visible.unmatched += 1;
  }
}

// One TARGET database, one transaction. A database this module has nothing to do in is opened and
// closed without a write (the migrator's own engine already opened every migrated DB read-write).
function repairDatabase(dbPath, ctx) {
  if (!dbPath || !isFile(dbPath, ctx.fsImpl)) return;
  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch {
    return; // HANDLE: an unreadable database is the run's own census/engine refusal, named there
  }
  try {
    const has = {
      cutover: hasTable(db, TABLES.cutover),
      cursor: hasTable(db, TABLES.cursor),
      generation: hasTable(db, TABLES.generation),
      stage: hasTable(db, TABLES.stage),
    };
    if (!has.cutover) return;
    const rows = db.prepare(`SELECT session_id,source_id,import_generation,source_path,${CUTOVER_FINGERPRINT_COLUMNS.join(',')},verified_visible_digest
      FROM ${TABLES.cutover}`).all();
    if (!rows.length) return;
    if (!ctx.dryRun) db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) repairCutoverRow(db, ctx, row, has);
      if (!ctx.dryRun) db.exec('COMMIT');
    } catch (error) {
      if (!ctx.dryRun) db.exec('ROLLBACK');
      throw historyError(CODES.internal, `the history fingerprints of ${path.basename(dbPath)} could not be repaired: ${(error && error.message) || error}`);
    }
  } finally {
    try { db.close(); } catch { /* expected: closing a handle this process already finished with */ }
  }
}

/**
 * Re-derive, on the TARGET copies only, every stored history hash that a brand-spelled label covers:
 * the four source fingerprints and the per-generation visible digest. One transaction per database;
 * nothing is ever written to the legacy home (this module never opens it).
 *
 * @param {{ dbPaths?: string[], fromHome?: string|null, toHome?: string|null, pathAliases?: object[],
 *   homedir?: string, brand?: object, dryRun?: boolean, fs?: object }} o `dbPaths` are the TARGET
 *   database files to examine (a path with no cutover table is opened and closed untouched).
 *   `fromHome`/`toHome`/`pathAliases` are the run's own path pair, used to find the ORIGINAL file a
 *   migrated cell came from; without them only the `alreadyCurrent`/`sourceMissing` verdicts exist.
 * @returns {{ rows: number, recomputed: number, alreadyCurrent: number, sourceChanged: number,
 *   sourceMissing: number, visible: { rows: number, recomputed: number, alreadyCurrent: number, unmatched: number } }}
 */
function repairHistoryFingerprints({
  dbPaths = [], fromHome = null, toHome = null, pathAliases = [], homedir = os.homedir(),
  brand = { legacy: LEGACY, current: CURRENT }, dryRun = false, fs: fsImpl = fs,
} = {}) {
  const counts = emptyCounts();
  // One digest per (side, path): the same source file is usually named by several rows, and the read is
  // the expensive half. `null` (unreadable) is cached too.
  const cache = new Map();
  const ctx = {
    counts,
    fsImpl,
    dryRun,
    homedir,
    brand,
    fromHome,
    toHome,
    pathAliases,
    currentDigestLabel: cutoverDigestLabel(brand, 'current'),
    legacyDigestLabel: cutoverDigestLabel(brand, 'legacy'),
    digestFor(side, file) {
      const key = `${side}\0${file}`;
      if (cache.has(key)) return cache.get(key);
      const value = sourceFingerprintDigest(sourceSchemeLabel(brand, side), file, fsImpl);
      cache.set(key, value);
      return value;
    },
  };
  for (const dbPath of dbPaths || []) repairDatabase(dbPath, ctx);
  return counts;
}

// ---- reporting ------------------------------------------------------------------------------------

/**
 * The two count lines, counts only -- never a path, a hash, a session id or a cell value. `[]` when
 * there is nothing to report (a run whose step never ran), so a caller prints them unconditionally.
 *
 * @returns {string[]}
 */
function formatHistoryFingerprints(counts) {
  if (!counts) return [];
  const c = counts || {};
  const visible = c.visible || {};
  return [
    `history_fingerprints rows=${c.rows || 0} recomputed=${c.recomputed || 0} alreadyCurrent=${c.alreadyCurrent || 0}`
      + ` sourceChanged=${c.sourceChanged || 0} sourceMissing=${c.sourceMissing || 0}`,
    `visible_digests rows=${visible.rows || 0} recomputed=${visible.recomputed || 0}`
      + ` alreadyCurrent=${visible.alreadyCurrent || 0} unmatched=${visible.unmatched || 0}`,
  ];
}

module.exports = {
  MAX_PREFIX_BYTES,
  TABLES,
  CUTOVER_FINGERPRINT_COLUMNS,
  CODES,
  sourceSchemeLabel,
  cutoverDigestLabel,
  sourceFingerprintDigest,
  visibleDigest,
  originalSourcePath,
  repairHistoryFingerprints,
  formatHistoryFingerprints,
};

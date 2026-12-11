'use strict';

// The migrator half: carry the provider-key FILE into the target, and re-seal
// sealed `model_providers.api_key_encrypted` rows under the TARGET brand's AAD label.
//
// The product (packages/shared/provider-key-at-rest.js, mirrored at packages/agent/shared/) seals a provider credential
// as `v1:<iv_b64>:<tag_b64>:<ct_b64>` -- AES-256-GCM, 12-byte IV, 16-byte tag, an AAD LABEL constant
// -- with a 32-byte key kept OUTSIDE the brain at `<brain dir>/keys/provider.key` (dir 0700, file
// 0600). Two things about that break a brand migration, and this module is the migrator's answer to
// both:
//
//   1. THE KEY FILE IS NOT UNDER THE DATA DIR THE FILE STEP WALKS on a split install. The legacy
//      service pins `MEMDA_DATA_DIR=<home>/live-data` (layout-source.js), so the REAL brain -- and
//      `keys/provider.key` beside it -- lives in `<home>/live-data`, while `<home>/data` holds the
//      0-byte brain leftover and the CTM databases. file-classes.json's `keys` rule only ever looked
//      at the ROOT of the walked data dir, so `live-data/keys/provider.key` was never carried and the
//      migrated rows were unreadable. The carry below resolves its source the SAME way the brain did
//      -- the directory the CHOSEN brain file sits in -- and writes it beside the TARGET brain, which
//      is the one place the product looks for it (`dataDirForDb(db)` = the brain file's own dir).
//      A sealed row with no key at the resolved source REFUSES (code `provider_key_missing`), at plan
//      time, before anything under the target is written: a silent skip would hand the owner a brain
//      whose provider credentials cannot be opened.
//   2. THE AAD LABEL SPELLS THE BRAND. packages/shared/provider-key-at-rest.js:51 is
//      `<brand slug>-provider-key-v1`, and the export renames every brand spelling it ships, so a
//      legacy row was sealed under the LEGACY label while the exported build opens under ITS OWN and
//      the row fails authentication even with the key present. Both labels here are BUILT from
//      ../brand.js's own fields -- `stateDirId`, the bare lower-case brand id, kept legacy-side and
//      renamed current-side by the export -- never from a literal: a literal would be renamed BY the
//      export, the two labels would collapse into one, and the migrator could no longer open what the
//      legacy build sealed. In tools the pair is the identity (every row then reads `alreadyCurrent`);
//      the non-identity pair is what the export produces and what the tests inject.
//
// What it never does: write the legacy home (the re-seal runs on the TARGET copy the engine just
// wrote), print or return key bytes, a key hash, a plaintext credential or a ciphertext. Every report
// is counts and booleans.
//
// Requires only node: builtins, ../brand.js and siblings (files-manifest.js's published-alone rule).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { LEGACY, CURRENT } = require('../brand');
// The plan stage reads a SOURCE database (the brain the run resolved), so it reads it
// through a private staged copy: a read-only open of a WAL-mode database creates `<db>-wal`/`<db>-shm`
// beside it, and the migrator never writes under `--from`.
const { withStagedSource } = require('./nested-sqlite');

// The key file's own names and the format constants of the sealed value. These are brand-free: only
// the AAD LABEL spells the brand, and that one is derived (sealLabel below).
const KEY_DIR_NAME = 'keys';
const KEY_FILE_NAME = 'provider.key';
const SEALED_PREFIX = 'v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const GCM_OPTIONS = { authTagLength: 16 };
const KEY_DIR_MODE = 0o700;
const KEY_FILE_MODE = 0o600;

// The brain table and column the sealed credentials live in (packages/agent/brain/schema.js:458, :463).
const PROVIDER_TABLE = 'model_providers';
const PROVIDER_COLUMN = 'api_key_encrypted';

// fsync is best-effort, exactly as the product's own writer treats it: a filesystem without POSIX
// sync (or without POSIX modes) must not fail a carry whose bytes are already written.
const FS_SYNC_TOLERATED = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM', 'EACCES', 'EISDIR', 'EBADF']);

// The named refusals this module raises. The code is the machine-readable half; the message names the
// path or the table, never a value.
const CODES = Object.freeze({
  missing: 'provider_key_missing',
  unreadable: 'provider_key_unreadable',
  unverified: 'provider_key_unverified',
  reseal: 'provider_reseal_failed',
});

function providerKeyError(code, message) {
  return Object.assign(new Error(message), { code });
}

// ---- the label -----------------------------------------------------------------------------------

/**
 * The AAD label one side of the brand pair seals with: `<its bare slug>-provider-key-v1`. `stateDirId`
 * is brand.js's own bare lower-case brand id (the legacy field is held out of the export's rename, the
 * current one is renamed by it), so the exported build derives its own label instead of carrying a
 * tools-tree literal -- and in tools the two sides are equal, which is why every legacy row reads
 * `alreadyCurrent` here.
 *
 * @param {{legacy: object, current: object}} brand the brand pair (../brand.js, or a test's pair)
 * @param {'legacy'|'current'} side which label to build
 * @returns {string}
 */
function sealLabel(brand, side) {
  const pair = brand || { legacy: LEGACY, current: CURRENT };
  const chosen = side === 'legacy' ? pair.legacy : pair.current;
  return `${chosen.stateDirId}-provider-key-v1`;
}

const legacySealLabel = (brand) => sealLabel(brand, 'legacy');
const currentSealLabel = (brand) => sealLabel(brand, 'current');

// ---- the key file --------------------------------------------------------------------------------

/** `<dir>/keys/provider.key` -- the one place the product reads a key from. */
function providerKeyPath(dir) {
  return path.join(String(dir), KEY_DIR_NAME, KEY_FILE_NAME);
}

/** The key file beside a brain: its own directory is the product's data dir (`dataDirForDb`). */
function providerKeyPathForBrain(brainPath) {
  return providerKeyPath(path.dirname(String(brainPath)));
}

/**
 * The 32 key bytes from a file's contents, accepting what the product accepts (_parseKeyBytes): raw
 * 32 bytes, 64 hex digits, or base64 of 32 bytes. Throws `provider_key_unreadable` otherwise.
 */
function parseKeyBytes(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  if (buf.length === KEY_BYTES) return buf;
  const text = buf.toString('utf8').trim();
  if (/^[a-f0-9]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  const decoded = Buffer.from(text, 'base64');
  if (decoded.length === KEY_BYTES) return decoded;
  throw providerKeyError(CODES.unreadable, 'the provider key file is not a 32-byte key (raw, 64-hex or base64)');
}

function isSealed(value) {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX);
}

/** Seal `plaintext` under `label` with a fresh random IV. Returns the stored `v1:` form. */
function sealValue(label, plaintext, key) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, GCM_OPTIONS);
  cipher.setAAD(Buffer.from(label, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return `${SEALED_PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Open a stored `v1:` value under `label`. Throws `provider_key_unreadable` when the value is
 * malformed or does not authenticate -- the caller uses that as "not this label", and never as
 * "no credential".
 */
function openValue(label, stored, key) {
  const parts = String(stored).slice(SEALED_PREFIX.length).split(':');
  if (parts.length !== 3) throw providerKeyError(CODES.unreadable, 'sealed provider credential is malformed');
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const ciphertext = Buffer.from(parts[2], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || !ciphertext.length) {
    throw providerKeyError(CODES.unreadable, 'sealed provider credential is malformed');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, GCM_OPTIONS);
  decipher.setAAD(Buffer.from(label, 'utf8'));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw providerKeyError(CODES.unreadable, 'sealed provider credential does not open under this label with this key');
  }
}

// ---- reading the source --------------------------------------------------------------------------

function isRegularFile(file, fsImpl) {
  try {
    return fsImpl.lstatSync(file).isFile();
  } catch {
    return false; // expected: an absent or unreadable key path is not a key file
  }
}

/**
 * The legacy key file at `keyPath`, or `null` when there is none. Throws `provider_key_unreadable`
 * when the file is there but is not a 32-byte key (raw, 64-hex or base64): a key the migration could
 * not use must be named NOW, not discovered halfway through the re-seal.
 *
 * @returns {{ path: string, bytes: Buffer }|null}
 */
function readSourceKey(keyPath, fsImpl = fs) {
  if (!keyPath || !isRegularFile(keyPath, fsImpl)) return null;
  return { path: keyPath, bytes: parseKeyBytes(fsImpl.readFileSync(keyPath)) };
}

// Every `v1:` value's row id, and the plaintext-row count, in ONE read-only pass. Names and numbers
// only: no cell value is ever read out beyond the prefix test.
//
// The database is read through a private staged copy (`withStagedSource`), so this never opens a
// file under `--from`: on the plan stage the caller hands over the SOURCE brain the run resolved, and a
// read-only open of a WAL-mode database creates `<db>-wal`/`<db>-shm` beside it. Reading the TARGET
// (readopt's repair) through the same copy is harmless and keeps one rule for both.
//
// `stagingDir` is the run's own staging root (run-staging.js) when the caller has one: this is a full
// private copy of the brain, and on a real `--apply` it must not land in the system temp folder.
// `null` (a caller with no run: readopt, a test) keeps that long-standing placement.
// `strict` is set when `dbPath` is the RUN'S OWN snapshot rather than a source file: `--sync`
// hands the resolver's `base.next` copy over through `planProviderKeys`'s `countFrom`. The two forgiving
// branches below -- "no brain at all" and "unreadable" -- are then wrong answers, because the run itself
// made that file a moment ago: the failure is raised instead, and planProviderKeys turns it into a
// refusal naming the file. A silent `readable: false` would report `sealed: 0` and skip the
// sealed-credentials-without-key refusal in planProviderKeys, which is the one guard against carrying a
// brain whose credentials can no longer be opened. On a source path both branches are unchanged.
function countProviderRows(dbPath, fsImpl = fs, stagingDir = null, strict = false) {
  const empty = { readable: false, hasTable: false, sealed: 0, plaintext: 0 };
  if (!dbPath) return empty;
  let stat;
  try {
    stat = fsImpl.lstatSync(dbPath);
  } catch (error) {
    if (strict) throw new Error(`the snapshot could not be read (${(error && error.message) || error})`); // REPORT: planProviderKeys names the file
    return empty; // expected: a home with no brain at all
  }
  if (!stat.isFile() || stat.size === 0) {
    if (strict) throw new Error('the snapshot is empty'); // REPORT: planProviderKeys names the file
    return empty;
  }
  return withStagedSource(dbPath, stagingDir, (copy) => countProviderRowsFrom(copy, fsImpl, strict), fsImpl);
}

function countProviderRowsFrom(dbPath, fsImpl = fs, strict = false) {
  const empty = { readable: false, hasTable: false, sealed: 0, plaintext: 0 };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    if (strict) throw new Error(`the snapshot would not open as a database (${(error && error.message) || error})`); // REPORT: planProviderKeys names the file
    return empty; // HANDLE: the run's own engine/census refusal names an unreadable database
  }
  try {
    if (!hasTable(db, PROVIDER_TABLE)) return { readable: true, hasTable: false, sealed: 0, plaintext: 0 };
    const row = db.prepare(`SELECT
        SUM(CASE WHEN substr(${PROVIDER_COLUMN}, 1, 3) = '${SEALED_PREFIX}' THEN 1 ELSE 0 END) AS sealed,
        SUM(CASE WHEN ${PROVIDER_COLUMN} IS NOT NULL AND ${PROVIDER_COLUMN} <> ''
          AND substr(${PROVIDER_COLUMN}, 1, 3) <> '${SEALED_PREFIX}' THEN 1 ELSE 0 END) AS plaintext
      FROM ${PROVIDER_TABLE}`).get();
    return { readable: true, hasTable: true, sealed: Number(row.sealed) || 0, plaintext: Number(row.plaintext) || 0 };
  } finally {
    try { db.close(); } catch { /* expected: closing a handle this process already finished with */ }
  }
}

function hasTable(db, table) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return Boolean(row);
}

// ---- the plan (read-only; the exit-1 refusals live here) -----------------------------------------

/**
 * The read-only half, run at PLAN time (index.js step 2), so a missing or unusable key file refuses
 * before anything under the target exists.
 *
 * @param {{ brainPath: string|null, countFrom?: string|null, brand?: object, fs?: object, result?: object|null, stagingDir?: string|null }} o `brainPath`
 *   is the SOURCE brain the run resolved (layout-source.js `brainPath`) -- the key file is read from
 *   its directory. When `result` is handed over the counts are recorded on it and the refusals are
 *   pushed into `result.refusals`, the shape reportCensus/planOutsideHome already use. `stagingDir`
 *   is the run's own staging root (run-staging.js) for the private copy this reads through.
 *   `countFrom` is the file the row COUNT reads when the run has its own snapshot of the
 *   brain (`--sync`: the resolver's `base.next` copy, the same file the census reads). `keyPath` is
 *   still derived from `brainPath` -- the key file lives beside the REAL brain, never beside a
 *   snapshot. A `countFrom` file that will not read is a refusal naming it (see countProviderRows).
 * @returns {{ ok: boolean, refusals: string[], counts: object, keyPath: string|null,
 *   brainPath: string|null, readPath: string|null, key: Buffer|null, sealed: number, plaintext: number,
 *   hasTable: boolean }}
 *   `key` is the parsed key BYTES and is for this object's caller only: it is never returned to a
 *   caller that reports, never put on a result object and never logged.
 */
function planProviderKeys({ brainPath = null, countFrom = null, brand = { legacy: LEGACY, current: CURRENT }, fs: fsImpl = fs, result = null, stagingDir = null } = {}) {
  const resolved = brainPath ? path.resolve(String(brainPath)) : null;
  const keyPath = resolved ? providerKeyPathForBrain(resolved) : null;
  const readPath = countFrom ? path.resolve(String(countFrom)) : resolved;
  const refusals = [];
  let found;
  try {
    // Strict only when the count really reads a snapshot: a source path (`countFrom` absent, or one
    // naming the source itself) keeps the long-standing forgiving read byte-for-byte.
    found = countProviderRows(readPath, fsImpl, stagingDir, Boolean(readPath && readPath !== resolved));
  } catch (error) {
    // REPORT: the run's own snapshot could not be read. The refusal names the file, and it stops the run
    // at the plan stage -- the counts must never come back as a silent "no sealed credentials".
    refusals.push(`${CODES.unreadable}: ${readPath}: ${(error && error.message) || error}`);
    found = { readable: false, hasTable: false, sealed: 0, plaintext: 0 };
  }
  let key = null;
  let source = null;
  try {
    source = readSourceKey(keyPath, fsImpl);
  } catch (error) {
    refusals.push(`${CODES.unreadable}: ${keyPath}: ${(error && error.message) || error}`);
  }
  if (source) {
    key = source.bytes;
  } else if (!refusals.length && found.sealed > 0) {
    refusals.push(`${CODES.missing}: the brain ${resolved} holds ${found.sealed} sealed provider credential(s) `
      + `but no key file at ${keyPath}; restore <your legacy data dir>/keys/provider.key (a split install keeps it `
      + 'beside the real brain, under live-data/) and run the migration again. Nothing was written.');
  }
  // The report shape: at plan time the re-seal has not run, so only the source counts are known.
  const counts = {
    carried: 0, verified: false, sealed: found.sealed, resealed: 0, alreadyCurrent: 0, failed: 0, plaintext: found.plaintext,
  };
  if (result) {
    result.providerKeys = counts;
    for (const line of refusals) result.refusals.push(line);
  }
  return {
    ok: refusals.length === 0,
    refusals,
    counts,
    keyPath,
    brainPath: resolved,
    readPath,
    key,
    sealed: found.sealed,
    plaintext: found.plaintext,
    hasTable: found.hasTable,
  };
}

// ---- the carry -----------------------------------------------------------------------------------

/**
 * Publish `bytes` as `<targetDataDir>/keys/provider.key`: dir 0700 (existing dirs are chmod'd), file
 * 0600, fsync'd, then READ BACK and compared by size and sha256. Only the boolean is returned -- the
 * hash never is.
 *
 * @returns {{ path: string, verified: boolean }}
 */
function carryKeyFile({ bytes, targetDataDir, fs: fsImpl = fs }) {
  const dst = providerKeyPath(targetDataDir);
  const dir = path.dirname(dst);
  fsImpl.mkdirSync(dir, { recursive: true, mode: KEY_DIR_MODE });
  try {
    fsImpl.chmodSync(dir, KEY_DIR_MODE);
  } catch (error) {
    if (!FS_SYNC_TOLERATED.has(error && error.code)) throw error; // RETHROW: anything else is a real failure
  }
  const fd = fsImpl.openSync(dst, 'w', KEY_FILE_MODE);
  try {
    fsImpl.writeFileSync(fd, bytes);
    if (typeof fsImpl.fsyncSync === 'function') fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  try {
    fsImpl.chmodSync(dst, KEY_FILE_MODE);
  } catch (error) {
    if (!FS_SYNC_TOLERATED.has(error && error.code)) throw error; // RETHROW: see above
  }
  const readBack = fsImpl.readFileSync(dst);
  const verified = readBack.length === bytes.length
    && crypto.createHash('sha256').update(readBack).digest('hex') === crypto.createHash('sha256').update(bytes).digest('hex');
  return { path: dst, verified };
}

// ---- the re-seal ---------------------------------------------------------------------------------

/**
 * Re-seal every sealed row of the TARGET brain that opens under the LEGACY label, so the rows open
 * under the label THIS build's product uses. Rows that already open under the current label are left
 * byte-identical (`alreadyCurrent`); a row that opens under neither is left untouched (`failed`) --
 * the run reports the count rather than half-rewriting a credential it cannot verify.
 *
 * The whole set is one transaction: any write failure rolls it back and refuses (code
 * `provider_reseal_failed`), so a killed or failing run never leaves a row sealed under a label the
 * target build cannot open.
 *
 * @returns {{ resealed: number, alreadyCurrent: number, failed: number }}
 */
function resealTargetBrain({ dbPath, key, brand, fs: fsImpl = fs }) {
  const counts = { resealed: 0, alreadyCurrent: 0, failed: 0 };
  if (!key || !dbPath || !isRegularFile(dbPath, fsImpl)) return counts;
  const db = new DatabaseSync(dbPath);
  try {
    if (!hasTable(db, PROVIDER_TABLE)) return counts;
    const rows = db.prepare(`SELECT id AS id, ${PROVIDER_COLUMN} AS value FROM ${PROVIDER_TABLE}
      WHERE ${PROVIDER_COLUMN} IS NOT NULL AND substr(${PROVIDER_COLUMN}, 1, 3) = '${SEALED_PREFIX}'`).all();
    if (!rows.length) return counts;
    const current = currentSealLabel(brand);
    const legacy = legacySealLabel(brand);
    const update = db.prepare(`UPDATE ${PROVIDER_TABLE} SET ${PROVIDER_COLUMN} = ? WHERE id = ?`);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        let opens = null;
        for (const label of [current, legacy]) {
          try {
            opens = { label, plaintext: openValue(label, row.value, key) };
            break;
          } catch {
            /* expected: not this label for this row -- try the next one, then count it failed */
          }
        }
        if (!opens) {
          counts.failed += 1;
          continue;
        }
        if (opens.label === current) {
          counts.alreadyCurrent += 1;
          continue;
        }
        const resealed = sealValue(current, opens.plaintext, key);
        // Open the new value under the CURRENT label BEFORE it is stored: a row is only ever written
        // in the shape the product's next read must accept.
        if (openValue(current, resealed, key) !== opens.plaintext) {
          throw providerKeyError(CODES.reseal, `re-seal did not verify for ${PROVIDER_TABLE} row ${row.id}`);
        }
        update.run(resealed, row.id);
        counts.resealed += 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error instanceof Error && error.code === CODES.reseal
        ? error
        : providerKeyError(CODES.reseal, `re-seal failed: ${(error && error.message) || error}`);
    }
    return counts;
  } finally {
    try { db.close(); } catch { /* expected: see above */ }
  }
}

// ---- the two callers' entry points ---------------------------------------------------------------

/**
 * The migrate apply path's step body (index.js, the transform-dbs step -- the brain is on disk and no
 * later step has read it yet). Carries the key, then re-seals the target brain, and returns the
 * counts the run reports. Throws a coded refusal the step turns into its own exit-1 refusal.
 *
 * @returns {{ carried: number, verified: boolean, sealed: number, resealed: number,
 *   alreadyCurrent: number, failed: number, plaintext: number }}
 */
function applyProviderKeys({ plan, targetDataDir, brainFile, brand = { legacy: LEGACY, current: CURRENT }, fs: fsImpl = fs } = {}) {
  const counts = {
    carried: 0,
    verified: false,
    sealed: (plan && plan.sealed) || 0,
    resealed: 0,
    alreadyCurrent: 0,
    failed: 0,
    plaintext: (plan && plan.plaintext) || 0,
  };
  if (!plan || !plan.key) return counts;
  const carried = carryKeyFile({ bytes: plan.key, targetDataDir, fs: fsImpl });
  counts.carried = 1;
  counts.verified = carried.verified;
  if (!carried.verified) {
    throw providerKeyError(CODES.unverified, `the provider key file ${carried.path} does not equal its source; refusing to migrate a brain whose credentials it cannot open`);
  }
  const brainPath = brainFile ? path.join(targetDataDir, brainFile) : null;
  return { ...counts, ...resealTargetBrain({ dbPath: brainPath, key: plan.key, brand, fs: fsImpl }) };
}

/**
 * The legacy key files a readopt may take the key from, given the source home the migration journal
 * recorded: both layouts a legacy install really has -- `<source>/data/keys/provider.key` (flat) and
 * `<source>/live-data/keys/provider.key` (the split one, where the real brain sits). Ordered.
 */
function legacyKeyPathsForSourceRoot(sourceRoot) {
  return [path.join(String(sourceRoot), 'data'), path.join(String(sourceRoot), 'live-data')]
    .map((dir) => providerKeyPath(dir));
}

/**
 * Where a readopt gets the key from: an explicit `--key-from` (a directory, or the key file itself),
 * else the watched home the migration JOURNAL records (`<install root>/migrate/journal.json`, `from`),
 * else the migrated copy's own `<data>/keys/provider.key`. `null` when none of them holds a key file.
 *
 * @returns {string|null} the key file path, or null
 */
function readoptKeyPath({ dataDir, keyFrom = null, fs: fsImpl = fs } = {}) {
  const targetDir = path.resolve(String(dataDir));
  const candidates = [];
  if (keyFrom) {
    const given = path.resolve(String(keyFrom));
    candidates.push(path.basename(given) === KEY_FILE_NAME ? given : providerKeyPath(given));
  }
  const journal = readJsonIfPresent(path.join(path.dirname(targetDir), 'migrate', 'journal.json'), fsImpl);
  if (journal && typeof journal.from === 'string' && journal.from) candidates.push(...legacyKeyPathsForSourceRoot(journal.from));
  candidates.push(providerKeyPath(targetDir));
  return candidates.find((file) => isRegularFile(file, fsImpl)) || null;
}

function readJsonIfPresent(file, fsImpl) {
  try {
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null; // expected: no journal yet, or one that is not readable JSON -- the caller has fallbacks
  }
}

/**
 * `migrate readopt`'s repair, for an ALREADY-migrated data directory (`--data`) whose rows were sealed
 * by a build that used a different label: carry the key from `keyPath` when the migrated copy has none
 * (a run whose key is already there writes no key file: `carried=0`), then re-seal its brain in place.
 * Idempotent: a second run finds every row already current and writes nothing.
 *
 * @param {{ dataDir: string, keyPath: string|null, brainFile: string, brand?: object, dryRun?: boolean, fs?: object }} o
 * @returns {{ ok: boolean, refusal: string|null, carried: number, verified: boolean, sealed: number,
 *   resealed: number, alreadyCurrent: number, failed: number, plaintext: number }}
 */
function repairProviderKeys({ dataDir, keyPath = null, brainFile, brand = { legacy: LEGACY, current: CURRENT }, dryRun = false, fs: fsImpl = fs } = {}) {
  const targetDir = path.resolve(String(dataDir));
  const localKeyPath = providerKeyPath(targetDir);
  const brainPath = path.join(targetDir, brainFile);
  const counts = countProviderRows(brainPath, fsImpl);
  const report = (over) => ({
    ok: true,
    refusal: null,
    carried: 0,
    verified: false,
    sealed: counts.sealed,
    resealed: 0,
    alreadyCurrent: 0,
    failed: 0,
    plaintext: counts.plaintext,
    ...over,
  });
  const refuse = (code, message) => ({ ...report(), ok: false, refusal: `${code}: ${message}` });
  let local = null;
  let source = null;
  try {
    local = readSourceKey(localKeyPath, fsImpl);
    // The key the rows were SEALED with wins over a key the copy happens to hold: the local file was
    // read first only to know whether the carry is still owed.
    source = readSourceKey(keyPath, fsImpl) || local;
  } catch (error) {
    return refuse(CODES.unreadable, `${keyPath || localKeyPath}: ${(error && error.message) || error}`);
  }
  if (!source && counts.sealed > 0) {
    return refuse(CODES.missing, `${brainPath} holds ${counts.sealed} sealed provider credential(s) and no key file was found; pass --key-from <legacy data dir> (the directory holding keys/provider.key) and run readopt again. Nothing was written.`);
  }
  if (!source) return report();
  if (dryRun) return report({ planned: true });
  let carried = 0;
  let verified = local ? local.bytes.equals(source.bytes) : false;
  if (!local) {
    const written = carryKeyFile({ bytes: source.bytes, targetDataDir: targetDir, fs: fsImpl });
    if (!written.verified) return refuse(CODES.unverified, `the carried provider key file ${written.path} does not equal its source`);
    carried = 1;
    verified = true;
  }
  const resealed = resealTargetBrain({ dbPath: brainPath, key: source.bytes, brand, fs: fsImpl });
  return report({ carried, verified, ...resealed });
}

// ---- reporting -----------------------------------------------------------------------------------

/**
 * The one count line: counts and booleans only, never a key, a hash or a credential. `''` when there
 * is nothing to report (a run whose plan never ran), so a caller prints it unconditionally.
 */
function formatProviderKeys(counts) {
  if (!counts) return '';
  const c = counts || {};
  return `provider_keys carried=${c.carried || 0} verified=${Boolean(c.verified)}`
    + ` sealed=${c.sealed || 0} resealed=${c.resealed || 0} alreadyCurrent=${c.alreadyCurrent || 0}`
    + ` failed=${c.failed || 0} plaintext=${c.plaintext || 0}`;
}

module.exports = {
  providerKeyPath,
  providerKeyPathForBrain,
  parseKeyBytes,
  isSealed,
  sealValue,
  openValue,
  sealLabel,
  legacySealLabel,
  currentSealLabel,
  readSourceKey,
  countProviderRows,
  planProviderKeys,
  carryKeyFile,
  resealTargetBrain,
  applyProviderKeys,
  repairProviderKeys,
  readoptKeyPath,
  legacyKeyPathsForSourceRoot,
  formatProviderKeys,
  CODES,
  KEY_DIR_NAME,
  KEY_FILE_NAME,
};

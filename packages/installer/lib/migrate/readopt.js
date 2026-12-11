'use strict';

// `migrate readopt` (the in-place re-adoption of an ALREADY-migrated data directory).
//
// A home migrated by an older build can be MIGRATED-NAMED but not BRAND-CONVERTED: its DB files,
// tables and columns already carry this build's names (`memda-brain.db`, the renamed tables), while
// enum cells still hold the legacy brand (`provider`, `origin`, `runner`, `agent_type`) and schema SQL
// still spells it inside a quoted literal (`CHECK (origin IN ('ctm','<legacy>'))`, a DEFAULT, a
// trigger body). This build refuses such a home's first boot at SQLITE_CONSTRAINT_CHECK -- the new
// code writes and matches the CURRENT token, which the old CHECK and the old cells do not know.
// Re-copying the owner's home to run the migrator again is expensive, so this verb re-adopts the
// directory IN PLACE.
//
// It is a DATA-DIR-ONLY operation. It never stops or starts a service, never quiesces anything and
// never spawns a child process: the caller runs it with the instance stopped (the same precondition
// the migrator's own preflight states, `stop the legacy server first`). The in-use checks below are
// the cheap, service-manager-free half of that precondition -- a non-empty `-wal`/`-shm` beside a DB,
// a recorded pid that is still alive, or a live apply lock.
//
// The per-DB move is the ENGINE's (engine.js) and the check is the VERIFIER's (verify.js) -- the same
// two the migrator calls, with the SAME classes and maps (index.js `readManifests` + `createMaps`):
// the manifest is keyed by CURRENT names, and an already-migrated directory holds exactly those, so
// the lookup is the file's own name (a source that still spells the legacy brand is REFUSED here
// rather than mapped -- the migrator owns that job, this verb only re-adopts a converted directory).
//
// For each such DB: `<db>` is renamed to `<db>.pre-readopt-<UTC stamp>` (one rename(2), same
// directory, so it stays on one filesystem) and the engine migrates `dstPath: <db>` FROM that copy.
// The verifier then compares the pair. The `.pre-readopt-<stamp>` file is KEPT: it is the rollback
// copy, and it is printed. A refusal or a verify failure deletes the partial target and renames the
// copy back, so there is never a half-adopted database.
//
// Idempotent by construction: the plan is recomputed first, and a DB whose plan asks for no cell, no
// DDL object and no rename is reported `unchanged` and NOT touched at all (no rename, no engine run,
// not even an mtime). A second run therefore rewrites nothing.
//
// Identity is NOT touched: no fingerprint is re-stamped and no `*-identity.json` is read, written or
// renamed, so a soak copy stays a clone of the home it was copied from.
//
// Exit codes (the migrator's own): 0 ok/unchanged, 1 a refusal or a verify mismatch, 2 a usage
// problem (nothing written), 3 an internal error -- a bug.

const fs = require('node:fs');
const path = require('node:path');

const { CURRENT, LEGACY } = require('../brand');
const { createMaps } = require('./maps');
const { planDb, migrateDb, MigrateRefusal, summarizeKvCollisions, formatKvCollisionEntries, formatKvCollisions } = require('./engine');
const { verifyDb } = require('./verify');
const { defaultIsAlive, readLock, readJournal } = require('./journal');
// The in-place half of the history-fingerprint repair (module header, history-fingerprints.js).
const { repairHistoryFingerprints, formatHistoryFingerprints } = require('./history-fingerprints');
const { setAsideStamp } = require('./set-aside');
// The provider-key file and the sealed provider credentials of the copy being re-adopted
// (module header, provider-keys.js). A copy an older migrator converted never got its key carried, so
// readopt is the in-place repair for a soak: carry the key, re-seal under this build's label.
const { repairProviderKeys, readoptKeyPath, formatProviderKeys } = require('./provider-keys');
const { isUnreadableDatabaseError } = require('./nested-sqlite');
// SQLite's own temp files (an index build over a brain of several hundred thousand rows spills a sort) must land inside
// `--data`: the unix VFS's default placement is `/var/tmp`, which is OUTSIDE the directory this verb
// was pointed at -- under a write fence that is an unopenable file and a rolled-back brain.
const { pinSqliteTempDir } = require('./sqlite-tmpdir');

const DB_SUFFIX = '.db';
// `<db>.pre-readopt-<UTC stamp>`: the same directory as the database, so the rename is instant and
// stays on one filesystem (a copy would be a second, silently incomplete way to move the owner's
// data). The stamp formatter is set-aside.js's (filesystem-safe, sorts chronologically).
const ROLLBACK_INFIX = '.pre-readopt-';
// An unexpected throw is a bug, not a refusal (index.js makes the same distinction).
const INTERNAL_EXIT_CODE = 3;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The committed column manifest, read exactly as it is (index.js's own reader is private to that
// module; lib/cutover/fake-machine.js reads the same file the same way). It is keyed by CURRENT
// names, and so is an already-migrated directory.
function readColumnManifest() {
  return readJson(path.join(__dirname, 'column-classes.json'));
}

function readdirIfExists(dir, fsImpl) {
  try {
    return fsImpl.readdirSync(dir).sort();
  } catch {
    return []; // expected: an install need not have a run/ directory
  }
}

// The migration journal a copy's install root may still hold: the only record of the home it was
// migrated FROM and of the `--path-alias` pairs that run used. A malformed or unreadable one is not a
// refusal here -- the file pair simply stays unresolved (the fingerprints can then only read as
// already current or missing, never as guessed).
function readJournalIfPresent(targetRoot, fsImpl) {
  try {
    return readJournal(targetRoot, fsImpl);
  } catch {
    return null; // expected: see above
  }
}

// The plan's per-column change counts as one flat map keyed `table.column` -- COUNTS ONLY, never a
// cell value (the result is the --json payload).
function flattenChanges(changes) {
  const out = {};
  let total = 0;
  for (const table of Object.keys(changes || {})) {
    for (const column of Object.keys(changes[table])) {
      const n = Number(changes[table][column]) || 0;
      out[`${table}.${column}`] = n;
      total += n;
    }
  }
  return { out, total };
}

const renameCount = (renames) => Object.keys(renames || {})
  .reduce((n, kind) => n + ((renames[kind] || []).length), 0);

// WHY a verify verdict refused, in the three halves `verifyDb` reports -- a refusal that said only
// "0 mismatch(es)" names nothing to act on (a clean row half can coexist with a failing DDL half).
// The row half stays a count, the DDL half names each mismatched object
// as `<kind> <type>:<name>` (missing object and literal mismatch are different repairs), and the
// schema half reports what it was: compared, or not compared at all. Counts, kinds and object NAMES
// only -- never a cell value.
function describeVerdict(verdict) {
  const rows = Array.isArray(verdict.mismatches) ? verdict.mismatches.length : 0;
  const ddl = verdict.ddl || {};
  const ddlMismatches = Array.isArray(ddl.mismatches) ? ddl.mismatches : [];
  const ddlPart = ddlMismatches.length
    ? `ddl ${ddlMismatches.length} mismatch(es) [${ddlMismatches.map((m) => `${m.kind || 'ddl'} ${m.type}:${m.name}`).join(', ')}]`
    : 'ddl ok';
  const schema = verdict.schema || {};
  const schemaPart = schema.checked ? `schema ${(schema.diff || []).length} diff(s)` : 'schema not checked';
  return `${rows} mismatch(es), ${ddlPart}, ${schemaPart}`;
}

// ---- the in-use checks (no service manager, no child process) ---------------------------------------

// Every `-wal`/`-shm` beside a database that still holds bytes: a non-empty WAL is an un-checkpointed
// write, and a non-empty `-shm` is the shared-memory index of a database SQLite believes is open.
function nonEmptySidecars(dataDir, fsImpl) {
  const out = [];
  for (const name of readdirIfExists(dataDir, fsImpl)) {
    if (!/-(?:wal|shm)$/.test(name)) continue;
    const db = name.replace(/-(?:wal|shm)$/, '');
    if (!db.endsWith(DB_SUFFIX)) continue;
    let size = 0;
    try {
      size = fsImpl.statSync(path.join(dataDir, name)).size;
    } catch {
      continue; // expected: the file went away between the listing and the stat
    }
    if (size > 0) out.push(`${name} is non-empty (${size} byte(s))`);
  }
  return out;
}

// Every recorded pid that is still alive, read from the same three directories the migrator's own
// preflight scans (`<dataDir>`, `<dataDir>/run`, the install's `<root>/run`). Read-only: nothing is
// signalled. The aliveness probe is journal.js's own `defaultIsAlive` (index.js uses it too).
function liveRecordedPids({ dataDir, root, fsImpl, isAlive }) {
  const out = [];
  for (const dir of [dataDir, path.join(dataDir, 'run'), path.join(root, 'run')]) {
    for (const name of readdirIfExists(dir, fsImpl)) {
      if (!name.endsWith('.pid')) continue;
      let text;
      try {
        text = fsImpl.readFileSync(path.join(dir, name), 'utf8');
      } catch {
        continue; // expected: an unreadable pid file names no holder
      }
      const pid = Number.parseInt(String(text).trim().split(/\s+/)[0], 10);
      if (Number.isInteger(pid) && isAlive(pid)) out.push(`${path.join(dir, name)} names the live pid ${pid}`);
    }
  }
  const lock = readLock(root, fsImpl);
  if (lock && isAlive(lock.pid)) out.push(`the apply lock under ${root} is held by the live pid ${lock.pid}`);
  return out;
}

// ---- the plan -----------------------------------------------------------------------------------

/**
 * The read-only plan of one database: what the engine WOULD rewrite, computed without writing.
 *
 * @returns {{ ok: boolean, refusal?: string, cellsByColumn: object, cells: number, ddl: Array<{type: string, name: string}>, renames: number }}
 */
function planOne({ dbPath, dbFile, classes, maps, kvCollision = null }) {
  // The engine's private copy of the source is staged under `--data` (`<db>.plan-src`, removed by the
  // engine however the call ends) instead of under the system temp dir, which is the engine's own
  // default when no dir is given -- the same rule this verb's SQLite temp files follow: the directory
  // it was pointed at is the only one it writes in.
  const plan = planDb({ srcPath: dbPath, dbFile, classes, maps, stagingDir: `${dbPath}.plan-src`, kvCollision });
  const { out, total } = flattenChanges(plan.changes);
  const refuse = plan.unclassified.length || plan.jsonRefusals.length || plan.refusals.length;
  if (refuse) {
    // The engine's own refusal text names the table/column (never a value).
    return { ok: false, refusal: `${dbFile}: ${plan.refusals.join('; ')}`, cellsByColumn: out, cells: total, ddl: [], renames: 0 };
  }
  return {
    ok: true,
    cellsByColumn: out,
    cells: total,
    // Object names and types only: the DDL step's own report shape (`rewriteDdlObjects`).
    ddl: plan.ddl.map((object) => ({ type: object.type, name: object.name })),
    renames: renameCount(plan.renames),
    // The kv-key collision decisions this file's plan produced (names and booleans only): the engine
    // applies them with the same flag, and the verifier is handed them as data.
    kvCollisions: plan.kvResolutions || [],
  };
}

// ---- the run ------------------------------------------------------------------------------------

function newResult(dryRun, at) {
  return {
    ok: false,
    exitCode: 2,
    dryRun: Boolean(dryRun),
    verb: 'readopt',
    at,
    dataDir: null,
    // Every `*.db` the directory holds (names only), and the ones the column manifest does not know:
    // those are reported, never re-adopted (the manifest is the closed world).
    dbsSeen: [],
    skipped: [],
    dbs: [],
    refusals: [],
  };
}

async function readoptDataDir(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const result = newResult(options.dryRun, now());
  // Pin SQLite's temp files BEFORE the first database is opened (the plan step below is the first one),
  // and remove the pin when the run is over, whatever its verdict. A caller that set SQLITE_TMPDIR
  // itself keeps its own placement (sqlite-tmpdir.js), and a run that cannot create the pin warns and
  // goes on with SQLite's own default rather than failing for a reason the caller did not ask about.
  const log = options.log || (() => {});
  const pin = pinSqliteTempDir({
    dataDir: options.dataDir,
    dryRun: result.dryRun,
    fs: options.fs || fs,
    warn: options.warn || ((message) => log(`  warning: ${message}`)),
  });
  try {
    return readoptInto(options, result, { at: result.at });
  } catch (error) {
    // REPORT: a throw that is not one of the named refusals is a bug (exit 3), never a silent pass.
    result.ok = false;
    result.exitCode = INTERNAL_EXIT_CODE;
    result.error = { name: (error && error.name) || 'Error', message: (error && error.message) || String(error) };
    result.refusals.push(`internal error: ${result.error.name}: ${result.error.message}`);
    if (typeof options.onInternalError === 'function') options.onInternalError(error);
    (options.log || (() => {}))(formatReadopt(result));
    return result;
  } finally {
    pin.cleanup();
  }
}

function readoptInto(options, result, { at }) {
  const fsImpl = options.fs || fs;
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : defaultIsAlive;
  const brand = options.brand || { legacy: LEGACY, current: CURRENT };
  const classes = options.classes || readColumnManifest();
  // The verifier seam: the tests inject a failing one to prove the rollback restores the original.
  const verify = typeof options.verify === 'function' ? options.verify : verifyDb;
  const log = options.log || (() => {});

  const usage = (message) => {
    result.exitCode = 2;
    result.refusals.push(message);
    log(formatReadopt(result));
    return result;
  };
  const refuse = (refusals) => {
    result.exitCode = 1;
    result.refusals.push(...refusals);
    log(formatReadopt(result));
    return result;
  };

  if (!options.dataDir) return usage('--data is required: the already-migrated data directory to re-adopt');
  const dataDir = path.resolve(String(options.dataDir));
  result.dataDir = dataDir;
  if (!fsImpl.existsSync(dataDir) || !fsImpl.statSync(dataDir).isDirectory()) {
    return usage(`--data is not a directory: ${dataDir}`);
  }

  // The install root (`<home>/.memda` or `<home>/.memda`) and the HOME above it: the maps' path pair
  // is `<home>/<legacy home dir>` -> `<home>/<current home dir>`, so an in-place run is the identity
  // for a directory that already carries the current brand and still maps a legacy home path.
  const root = path.dirname(dataDir);
  const home = path.dirname(root);
  const maps = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: home, toHome: home });

  const names = readdirIfExists(dataDir, fsImpl).filter((name) => {
    if (!name.endsWith(DB_SUFFIX)) return false;
    try {
      return fsImpl.statSync(path.join(dataDir, name)).isFile();
    } catch {
      return false; // expected: a broken symlink or a vanished entry is not a database to migrate
    }
  });
  // An already-migrated directory: no database still spells the legacy brand. The brain is named
  // explicitly, so the refusal says which file the caller is looking at -- and only when the two
  // brands actually spell it differently (in tools the pair is the identity, and the current brand's
  // own brain file is that very name).
  const legacyBrain = path.join(dataDir, brand.legacy.brainDbFile);
  if (brand.legacy.brainDbFile !== brand.current.brainDbFile && fsImpl.existsSync(legacyBrain)) {
    return refuse([`${legacyBrain} is still named for the legacy brand: this directory has NOT been migrated yet (run \`migrate --from <home>\` instead)`]);
  }
  const legacyNamed = names.filter((name) => maps.mapName(name) !== name);
  if (legacyNamed.length) {
    return refuse(legacyNamed.map((name) => `${path.join(dataDir, name)} is still named for the legacy brand (it maps to ${maps.mapName(name)}): this directory has NOT been migrated yet`));
  }
  const known = names.filter((name) => isManifestKnown(classes, name));
  if (!known.length) {
    return refuse([`${dataDir} holds no current-brand database this build's column manifest knows (${names.length} *.db file(s) seen)`]);
  }

  const busy = [...nonEmptySidecars(dataDir, fsImpl), ...liveRecordedPids({ dataDir, root, fsImpl, isAlive })];
  if (busy.length) {
    return refuse(busy.map((item) => `refusing: the instance that owns ${dataDir} is still running or un-checkpointed -- ${item}; stop it and run readopt again`));
  }

  result.dbsSeen = names;
  result.skipped = names.filter((name) => !known.includes(name));

  for (const file of known) {
    const dbPath = path.join(dataDir, file);
    const started = Date.now();
    const block = { file, cells: 0, cellsByColumn: {}, ddl: [], unchanged: false, verify: null, rollback: null, ms: 0 };
    result.dbs.push(block);

    let plan;
    try {
      plan = planOne({ dbPath, dbFile: file, classes, maps, kvCollision: options.kvCollision });
    } catch (error) {
      // HANDLE: the engine's own plan refusal and an unreadable source are exit-1 refusals naming the
      // file; anything else is a bug and unwinds to the exit-3 handler above.
      if (error instanceof MigrateRefusal || isUnreadableDatabaseError(error)) return refuse([error.message]);
      throw error;
    }
    block.cells = plan.cells;
    block.cellsByColumn = plan.cellsByColumn;
    block.ddl = plan.ddl;
    block.renames = plan.renames;
    block.kvCollisions = plan.kvCollisions || [];
    if (!plan.ok) return refuse([plan.refusal]);
    if (result.dryRun) {
      block.ms = Date.now() - started;
      continue;
    }
    if (!plan.cells && !plan.ddl.length && !plan.renames) {
      // Idempotent: nothing to do, so the file is not even touched (no rename, no engine run).
      block.unchanged = true;
      block.ms = Date.now() - started;
      continue;
    }

    const rollbackPath = `${dbPath}${ROLLBACK_INFIX}${setAsideStamp(at)}`;
    fsImpl.renameSync(dbPath, rollbackPath);
    try {
      migrateDb({ srcPath: rollbackPath, dstPath: dbPath, dbFile: file, classes, maps, kvCollision: options.kvCollision });
      const verdict = verify({
        srcPath: rollbackPath, dstPath: dbPath, dbFile: file, classes, brand, fromHome: home, toHome: home,
        // The decisions the engine just applied, as DATA: the verifier subtracts the dropped source row
        // itself (verify.js kvCollisionRulesFor), which is what makes this call site's check honest.
        kvResolutions: block.kvCollisions,
      });
      if (!verdict.ok) {
        // The three halves, not just the row count: a clean row half with a failing DDL half is why
        // "0 mismatch(es)" named nothing.
        throw new MigrateRefusal('verify', `verify ${file}: ${describeVerdict(verdict)}`);
      }
      block.verify = 'ok';
      block.rollback = rollbackPath;
    } catch (error) {
      // HANDLE: undo this database's own move -- delete the partial target and put the subject back
      // -- so a failed re-adoption never leaves a half-adopted database beside its rollback copy.
      fsImpl.rmSync(`${dbPath}.partial`, { force: true });
      fsImpl.rmSync(dbPath, { force: true });
      fsImpl.renameSync(rollbackPath, dbPath);
      const message = (error && error.message) || String(error);
      return refuse([`${file}: ${message}; the original file was put back, nothing was re-adopted`]);
    }
    block.ms = Date.now() - started;
  }

  // The kv-key collision decisions this run made, rolled up over the per-database blocks: counts, key
  // names and booleans only, on the result so `--json` carries them and `formatReadopt` prints them
  // beside each database's `.pre-readopt-<stamp>` rollback copy.
  result.kvCollisions = summarizeKvCollisions({ option: options.kvCollision, plans: result.dbs.map((db) => ({ kvResolutions: db.kvCollisions })) });

  // The provider-key half, LAST -- every database above is re-adopted (nothing is written
  // before a database refusal), and the brain this repairs is already the copy this build reads. The
  // key comes from --key-from, else the home the migration journal records, else the copy's own
  // `<data>/keys/provider.key`. Nothing to do (no key anywhere and no sealed row) reads as
  // `carried=0 sealed=... `, never as a refusal.
  result.providerKeys = repairProviderKeys({
    dataDir,
    keyPath: readoptKeyPath({ dataDir, keyFrom: options.keyFrom, fs: fsImpl }),
    brainFile: brand.current.brainDbFile,
    brand,
    dryRun: result.dryRun,
    fs: fsImpl,
  });
  if (!result.providerKeys.ok) return refuse([result.providerKeys.refusal]);

  // The same repair for the copy's brand-spelled history hashes. The ORIGINAL files the stored
  // fingerprints are about are resolved through the path pair the run recorded in its own journal
  // (`from`, `pathAliases`); a copy whose journal is gone can only report `alreadyCurrent`/
  // `sourceMissing`, and nothing is ever rewritten without the legacy-label proof. Idempotent: a second
  // run recomputes the same values and finds every cell already current (a dry run writes nothing).
  const journal = readJournalIfPresent(root, fsImpl);
  const sourceRoot = journal && typeof journal.from === 'string' ? journal.from : null;
  result.historyFingerprints = repairHistoryFingerprints({
    dbPaths: known.map((name) => path.join(dataDir, name)),
    fromHome: sourceRoot ? path.dirname(sourceRoot) : null,
    toHome: home,
    pathAliases: (journal && journal.pathAliases) || [],
    brand,
    dryRun: result.dryRun,
    fs: fsImpl,
  });
  result.ok = true;
  result.exitCode = 0;
  log(formatReadopt(result));
  return result;
}

// A manifest key lookup: the manifest is keyed by CURRENT names and this directory's names are those
// names already (a legacy spelling was refused above), so the file's own name is the key.
function isManifestKnown(classes, name) {
  return Boolean(classes && classes.dbs && Object.prototype.hasOwnProperty.call(classes.dbs, name));
}

// The human summary (names, paths and counts only -- never a cell value).
function formatReadopt(result) {
  const lines = [];
  const what = result.dryRun ? 'dry run ok' : result.ok ? 'done' : `refused (exit ${result.exitCode})`;
  if (result.dataDir) lines.push(`migrate readopt: ${what} -- ${result.dbs.length} database(s) in ${result.dataDir}`);
  else lines.push(`migrate readopt: ${what}`);
  if (result.exitCode === 2 && !result.dbs.length) {
    lines.push('  nothing was written');
  }
  for (const db of result.dbs) {
    const cells = Object.entries(db.cellsByColumn).map(([column, n]) => `${column}=${n}`).join(' ');
    const state = db.unchanged ? 'unchanged' : db.verify === 'ok' ? `verify ok${db.rollback ? `, rollback ${db.rollback}` : ''}` : result.dryRun ? 'dry run: nothing written' : 'not re-adopted';
    lines.push(`  ${db.file}: ${db.cells} cell(s)${cells ? ` [${cells}]` : ''}, ${db.ddl.length} DDL object(s)${db.ddl.length ? ` [${db.ddl.map((o) => `${o.type}:${o.name}`).join(' ')}]` : ''} [${state}]`);
    // The kv-key decisions for THIS database, right under the line naming its rollback copy: the source
    // is the copy, so those lines only make sense beside it. Key names and booleans only.
    for (const line of formatKvCollisionEntries(db.kvCollisions)) lines.push(`    ${line}`);
  }
  // The run's count and the stale-flag line (a flag nothing needed), after the per-database blocks.
  for (const line of formatKvCollisions({ ...result.kvCollisions, entries: [] })) lines.push(`  ${line}`);
  // A `*.db` the manifest does not know is reported and left alone (the manifest is the closed world).
  for (const name of result.skipped || []) lines.push(`  ${name}: not a database this build's column manifest knows [skipped]`);
  const keyLine = formatProviderKeys(result.providerKeys);
  if (keyLine) lines.push(`  ${keyLine}`);
  for (const line of formatHistoryFingerprints(result.historyFingerprints)) lines.push(`  ${line}`);
  for (const refusal of result.refusals) lines.push(`  - ${refusal}`);
  return lines.join('\n');
}

module.exports = { readoptDataDir, formatReadopt, ROLLBACK_INFIX, describeVerdict };

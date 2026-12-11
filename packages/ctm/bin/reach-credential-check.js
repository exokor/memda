#!/usr/bin/env node
'use strict';

// READ-ONLY reach / credential-class reporter.
//
// WHY. A pool box can be refused on its population dial while a peer on the SAME build is accepted.
// The leading suspect is a CREDENTIAL-CLASS asymmetry: lib/remote-machine-create.js
// `buildPeerControlHeaders` (:411-436) picks between three credentials, and a LIVE REACH LINK WINS
// over every peer credential. A reach link carries the SESSION plane only —
// lib/machine-registry-reach.js:87-88 states `/api/sync/manifest` "would be a 403" over a link — so a
// box that holds a live reach link to its primary presents a grant the sync-scope route will not
// accept. This script is the instrument that names, per `machines` row, which class the dial would
// use — with no port, no server and no live database opened in place.
//
// WHAT IT READS (every input is named, and every input that CANNOT be read from stored state says so
// in `notes` rather than defaulting):
//   1. `enabled`        — STORED. The row's own `machines.enabled` column; the DDL is
//                         db/parts/06-current-hosted.js:31-42. Read as `Number(enabled) === 1`, the
//                         same predicate bin/owner-channel-check.js:183 applies.
//   2. `reachLinkExists`— STORED. `<data dir>/reach/links.json`, the B-side store's durable mirror
//                         (lib/reach-links.js:48-49 REACH_DIR_NAME/LINKS_FILE_NAME, written by
//                         `_writeNow()` :222-227, record shape `_normalizeRecord()` :171-189). A row
//                         counts as having link state when a stored record's `grantorInstanceId`
//                         equals the row's instance id — the same key `live()` matches on (:561-571).
//   3. `reachIsLive`    — RUNTIME-ONLY, and therefore reported as `"undecidable_from_stored_state"`
//                         for EVERY row. `live()` decides from the `liveAttach` map plus the record it
//                         looks up in `byId`; lib/reach-links.js:209 states "`liveAttach` is RAM-only
//                         by construction" and `byId` is rebuilt from the stored file only by `load()`
//                         (:286), then mutated at runtime by `create()`/`forget()`. Neither input is
//                         reconstructible from a copy of the database or of `links.json`, so no
//                         stored-state read can decide liveness. Guessing `live` is exactly what this
//                         script refuses to do.
//   4. `credentialClass`— MIXED, and the mixed part is why the tool exists.
//                         (a) reach leg — RUNTIME-ONLY (same RAM-only map). This read-only process
//                             never attaches a link, so `reach` can never be reported here; the
//                             liveness question is answered by `reachIsLive` instead.
//                         (b) pool leg  — STORED. `hasPool()` / `isMember()` (lib/machine-pool.js
//                             :240-242, :374-380) read the pool store's own persisted state
//                             `<data dir>/machine-pool.json` (:56-58, `load()` :204-240), loaded here
//                             READ-ONLY (`load()` reads the file and writes nothing).
//                         (c) env leg   — PROCESS-LOCAL. `CTM_SYNC_PEER_TOKEN` / `CTM_SYNC_PEER_TOKENS`
//                             are read from THIS process's environment (:351-356), which is not the
//                             daemon's launchd environment.
//                         The class itself is never derived here: it is LABELLED from the headers
//                         `buildPeerControlHeaders` returns (see `credentialClassOf`), so the word a
//                         row carries cannot drift from the bearer that would actually be sent.
//
// WHAT IT NEVER DOES. It never opens the live database in place: it copies `<db>` (plus its `-wal`,
// the file an uncheckpointed write lives in) into a PRIVATE temp dir and opens the COPY read-only
// (`readonly: true`, `fileMustExist: true`) — every side file SQLite needs is created beside the copy,
// never beside the source — then deletes the temp dir. The two JSON stores are READ (`readFileSync`),
// never opened for write and never written: this is a JSON read, not a SQLite open, so no side file is
// created beside them either. No network, no port, no server, no write under the data dir, no restart.
// Output carries NO instance id, host, URL, token, display name or absolute path — rows are named by
// their RANK only.
//
// USAGE
//   node bin/reach-credential-check.js [--db <path>] [--json]
//
//   --db <path>   the CTM database file (default: `<data dir>/task-manager.db`, then its flipped core
//                 sibling `<data dir>/core.db`, the candidate order bin/owner-channel-check.js
//                 `candidateDbPaths` uses). An explicit path names exactly one file.
//   --json        accepted for symmetry with the other bin checkers; the output is ALWAYS the one JSON
//                 line below (never multi-line JSON, never a table).
//
// OUTPUT (ONE line on stdout):
//   {"tool":"reach-credential-check","dbSource":"present|absent|unreadable",
//    "rows":[{"rank":0,"enabled":true,"reachLinkExists":false,
//             "reachIsLive":"undecidable_from_stored_state","credentialClass":"pool"}],"notes":[...]}
//   `credentialClass` is one of: reach, pool, env, none (the module's own word for `none` is
//   `missing` — lib/remote-machine-create.js:481-484 returns `'missing'` when NO credential exists).
//
// EXIT CODES: 0 when the `machines` table was read (an empty table is a successful empty report); 2
// when the database cannot be read at all — `dbSource` then says `absent` (no candidate file, or none
// carries a `machines` table) or `unreadable` (a file that exists but cannot be read), the JSON line
// is still the one line on stdout with `rows: []`, and stderr carries a message that never holds the
// home part of a path.
//
// LIMITS (stated rather than guessed). Membership is read from the pool store's persisted state, so a
// pool state that changed in RAM within the last unflushed write (lib/machine-pool.js
// `_persistSoon()` :166-183) is not visible here. The env leg is this process's environment, not the
// daemon's. But the two inputs that are RUNTIME-ONLY (the reach link's liveness, and therefore the
// `reach` class) are reported as undecidable rather than defaulted — that honesty is the point.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getDataDir } = require('../lib/data-dir');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { getMachinePool } = require('../lib/machine-pool');
// The ONE decision this tool reports on: `buildPeerControlHeaders` is the function the dial path
// itself calls, so the class below can never drift from the bearer that would be sent. `require`ing
// it opens no store — its reach-link and machine-pool dependencies are lazy (:444-452, :454-471) and
// a store is only *opened for reading* by `reach-links.js load()` / `machine-pool.js load()`, which
// this module never calls on its own.
const { buildPeerControlHeaders } = require('../lib/remote-machine-create');

const TOOL = 'reach-credential-check';
const EXIT_OK = 0;
const EXIT_UNREADABLE = 2;
// The copy this file may create is a throwaway `<db>` + `-wal` pair; nothing else is ever read.
const COPY_SUFFIXES = Object.freeze(['', '-wal']);
const COPY_PREFIX = 'ctm-reach-credential-check-';
// The stored-state locations, cited rather than invented.
const REACH_DIR_NAME = 'reach'; // lib/reach-links.js:48
const REACH_LINKS_FILE = 'links.json'; // lib/reach-links.js:49
// The reach link's liveness — the one value this tool exists to state honestly.
const UNDECIDABLE = 'undecidable_from_stored_state';
const CLASS = Object.freeze({ REACH: 'reach', POOL: 'pool', ENV: 'env', NONE: 'none' });
// A stand-in hop id. `buildPeerControlHeaders` resolves the sender's identity through
// lib/instance-identity-access.js when the caller names none (:254-264, :359-361), which in a process
// that never called `initDb()` reaches db.js and prints a stack (with an absolute path) to the error
// sink. The value only fills `X-CTM-Forwarded-By`; it takes no part in the class decision (:411-436),
// so naming it here is what keeps this run quiet and path-free.
const HOP_ID = 'reach-credential-check';

// ── the class, labelled from the decision itself ────────────────────────────────────────────────

/**
 * The credential class `buildPeerControlHeaders` selects for `instanceId`, as a NAME and never a
 * value. The module's own class function is not exported, and `peerCredentialState` (:481-484)
 * rebuilds its deps without a caller-supplied identity — so this file calls the exported decision
 * (:411-436) and LABELS its answer:
 *   null                                   -> none   (no credential is configured at all)
 *   `X-CTM-Reach-Actor` present            -> reach  (only the reach branch sets it, :410-414)
 *   bearer equal to the loaded pool token  -> pool   (:415-429)
 *   any other non-null bearer              -> env    (:430-435)
 * The reach branch cannot fire in this process (the `liveAttach` map it reads is RAM-only and empty
 * here — see `reachIsLive`), which is stated in `notes` rather than defaulted.
 */
function credentialClassOf(env, instanceId, poolToken) {
  let headers = null;
  try {
    headers = buildPeerControlHeaders(env, { instanceId: String(instanceId || ''), localInstanceId: HOP_ID });
  } catch {
    // REPORT: an unbuildable header set is "no class known", never a guessed one
    return { value: CLASS.NONE, undecided: true };
  }
  if (!headers) return { value: CLASS.NONE, undecided: false };
  if (headers['X-CTM-Reach-Actor'] !== undefined) return { value: CLASS.REACH, undecided: false };
  if (String(headers.Authorization || '') === `Bearer ${poolToken}`) return { value: CLASS.POOL, undecided: false };
  return { value: CLASS.ENV, undecided: false };
}

// ── the two stored JSON stores ──────────────────────────────────────────────────────────────────

/**
 * The reach-link store's stored records, read-only. The location is the one lib/reach-links.js uses
 * (`REACH_DIR_NAME` :48, `LINKS_FILE_NAME` :49, `_dir()` :217-219): `<data dir>/reach/links.json`.
 * Returns `{source, records}` with `source` of `present`, `absent` (no store yet — the store's own
 * `load()` rule :279-285 treats a missing OR garbled file as "this machine has no link") or
 * `unreadable` (the file exists but will not read).
 */
function readReachLinks(dataDir) {
  const file = path.join(String(dataDir || '.'), REACH_DIR_NAME, REACH_LINKS_FILE);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: no links file yet (a machine nothing reaches) is the normal first state
    return { source: error && error.code === 'ENOENT' ? 'absent' : 'unreadable', records: [] };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(String(raw || ''));
  } catch {
    parsed = null; // expected: a garbled file is "no links" for the store too (:283-285)
  }
  const rows = parsed && Array.isArray(parsed.links) ? parsed.links : [];
  const records = rows
    .map((row) => (row && typeof row === 'object'
      ? { linkId: String(row.linkId || ''), grantorInstanceId: String(row.grantorInstanceId || '') }
      : null))
    .filter((record) => record && record.linkId); // lib/reach-links.js `_normalizeRecord` :171-174
  return { source: 'present', records };
}

/** Does the row's instance id have stored reach-link state? An EMPTY id can never match `live()` (:561-564). */
function reachLinkExistsFor(records, instanceId) {
  const id = String(instanceId || '');
  if (!id) return false;
  return records.some((record) => record.grantorInstanceId === id);
}

/**
 * Load the pool store's PERSISTED state, read-only. `load()` reads `<data dir>/machine-pool.json`
 * (lib/machine-pool.js:56-58) into memory and performs no write — the store only writes through its
 * own mutators (`_persist`/`_persistSoon` :161-183), none of which is called here. The token itself
 * is never taken out of the store except to compare against the header the module built; it is never
 * printed, stored or hashed by this file.
 */
async function loadPoolState() {
  try {
    const pool = getMachinePool();
    await pool.load();
    return {
      loaded: true,
      hasPool: typeof pool.hasPool === 'function' ? !!pool.hasPool() : false,
      token: typeof pool.token === 'function' ? String(pool.token() || '') : '',
    };
  } catch {
    // expected: a pool store this process cannot read is reported as "no pool leg here", never a throw
    return { loaded: false, hasPool: false, token: '' };
  }
}

// ── reading the registry (read-only, on a private copy) ─────────────────────────────────────────

/** Copy `<db>` (+ its uncheckpointed `-wal`) into `dir`; returns the copy's path. */
function copyForRead(dbPath, dir, index) {
  const target = path.join(dir, `${index}-${path.basename(dbPath)}`);
  for (const suffix of COPY_SUFFIXES) {
    const source = `${dbPath}${suffix}`;
    if (!fs.existsSync(source)) continue;
    fs.copyFileSync(source, `${target}${suffix}`);
  }
  return target;
}

function tableExists(handle, table) {
  try {
    return !!handle.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table);
  } catch {
    return false; // expected: an unreadable/foreign copy is "no such table", never a crash
  }
}

function machineRowsFrom(handle) {
  return handle.prepare('SELECT instance_id, enabled FROM machines ORDER BY instance_id').all();
}

function closeQuietly(handle) {
  try {
    if (handle) handle.close();
  } catch {
    // expected: a copy that will not close is deleted with the temp dir
  }
}

/**
 * The candidate database files, in the order CTM itself resolves them: the base file, then its flipped
 * core sibling (`machines` is a `core`-domain table — db/parts/06-current-hosted.js:21-25). An
 * explicit `--db` names exactly one file: no sibling is probed for it.
 */
function candidateDbPaths(dbArg) {
  const base = path.resolve(String(dbArg || '').trim() || path.join(getDataDir(), 'task-manager.db'));
  const candidates = [base];
  if (!String(dbArg || '').trim()) {
    try {
      const core = resolveDomainDbPath('core', base, { flipped: true });
      if (core && core !== base) candidates.push(core);
    } catch {
      // expected: a domain resolver that cannot answer leaves the base file as the only candidate
    }
  }
  return candidates;
}

/**
 * Read the first candidate that carries a `machines` table. Returns
 * `{ok: true, dbSource: 'present', rows}` or `{ok: false, dbSource: 'absent'|'unreadable', reason}`.
 */
function readRegistry({ dbArg } = {}) {
  const candidates = candidateDbPaths(dbArg);
  const missing = candidates.filter((candidate) => !fs.existsSync(candidate));
  if (missing.length === candidates.length) return { ok: false, dbSource: 'absent', reason: 'no database file found' };
  // READ-ONLY: the driver's own auto-repair path runs `npm rebuild`/`npm install`
  // (lib/sqlite-driver.js shouldAttemptRepair, gated at :277), which a diagnostic that promises "no
  // network" must never take; a driver this process cannot load is reported instead.
  const Database = loadSqliteDriver({ source: TOOL, autoRepair: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), COPY_PREFIX));
  try {
    for (const [index, candidate] of candidates.entries()) {
      if (!fs.existsSync(candidate)) continue;
      const copy = copyForRead(candidate, dir, index);
      let handle = null;
      try {
        handle = new Database(copy, { readonly: true, fileMustExist: true });
      } catch (error) {
        // REPORT: a copy this driver cannot open is a refusal to read, never an empty report
        return { ok: false, dbSource: 'unreadable', reason: `sqlite ${String((error && error.code) || 'open_failed')}` };
      }
      try {
        if (!tableExists(handle, 'machines')) continue;
        return { ok: true, dbSource: 'present', rows: machineRowsFrom(handle) };
      } catch (error) {
        // REPORT: a table that will not read is a refusal to read, never an empty report
        return { ok: false, dbSource: 'unreadable', reason: `sqlite ${String((error && error.code) || 'read_failed')}` };
      } finally {
        closeQuietly(handle);
      }
    }
    return { ok: false, dbSource: 'absent', reason: 'no machines table' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── output ──────────────────────────────────────────────────────────────────────────────────────

/** A path with its home part removed — the only form a refusal message may carry. */
function hideHome(value) {
  const home = os.homedir();
  const text = String(value === undefined || value === null ? '' : value);
  return home && text.startsWith(home) ? `~${text.slice(home.length)}` : text;
}

/** One output row: rank, the stored flag, the two judgements — and nothing else. */
function describeRow(row, rank, reachRecords, env, poolToken) {
  const instanceId = String((row && row.instance_id) || '');
  const klass = credentialClassOf(env, instanceId, poolToken);
  return {
    rank,
    // `enabled` is the row's own stored flag, read the way bin/owner-channel-check.js:183 reads it.
    enabled: Number(row && row.enabled) === 1,
    reachLinkExists: reachLinkExistsFor(reachRecords, instanceId),
    reachIsLive: UNDECIDABLE,
    credentialClass: klass.value,
  };
}

/**
 * The `notes` array: for EACH of the four fields, which inputs are STORED (copyable from the database
 * or a store file) and which are RUNTIME-ONLY (undecidable from a copy). This honesty is the point of
 * the script; a field that cannot be decided from stored state says so here and never defaults.
 */
function buildNotes({ dbSource, reach, pool }) {
  return [
    'FIELD `enabled` — STORED: the row\'s own machines.enabled column (DDL db/parts/06-current-hosted.js:31-42), read as Number(enabled) === 1 from a private read-only COPY of the database. Nothing runtime about it.',
    'FIELD `reachLinkExists` — STORED: one record per link in <data dir>/reach/links.json (lib/reach-links.js:48-49, written by _writeNow() :222-227, record shape _normalizeRecord() :171-189); a row counts as having link state when a stored record\'s grantorInstanceId equals the row\'s instance id, the same key live() matches on (:561-571). Residual runtime gap: create()/forget() mutate the records in RAM and only then queue the file write (:316-320, :462-486), so a link created or forgotten in the running daemon within the last unflushed write is not in this file.',
    `FIELD \`reachIsLive\` — RUNTIME-ONLY, reported as "${UNDECIDABLE}" for EVERY row and never as "live": live() (:561-571) decides from the liveAttach map plus the record it looks up in byId, and lib/reach-links.js:209 states "liveAttach is RAM-only by construction" while byId is rebuilt from the stored file only by load() (:286) and mutated afterwards by create()/forget(). Neither input is reconstructible from a copy of the database or of links.json, so a stored-state read cannot decide liveness — guessing "live" is exactly what this script refuses to do.`,
    `FIELD \`credentialClass\` — MIXED, one leg per line, because the three legs live in three different places: (a) REACH LEG, RUNTIME-ONLY: _liveReachLink() (lib/remote-machine-create.js:444-452) reads the same RAM-only liveAttach map, and this read-only process never attaches a link, so "${CLASS.REACH}" can never be reported here — the liveness question is reachIsLive's, above. (b) POOL LEG, STORED: hasPool()/isMember() (lib/machine-pool.js:240-242, :374-380) over the pool store's persisted state <data dir>/machine-pool.json (:56-58, loaded by load() :204-240), which this process reads READ-ONLY — only whether a pool exists is used, never the token itself. (c) ENV LEG, PROCESS-LOCAL: CTM_SYNC_PEER_TOKEN / CTM_SYNC_PEER_TOKENS come from THIS process's environment (:351-356), which is not the daemon's launchd environment, so "env"/"none" here states what this process would send. The class is LABELLED from the headers buildPeerControlHeaders (:411-436) returns — X-CTM-Reach-Actor present => reach (:410-414); a bearer equal to the loaded pool token => pool (:415-429); any other non-null bearer => env (:430-435); null => none (the module's own word for it is "missing", :481-484) — never re-derived here, so the word cannot drift from the bearer that would be sent.`,
    'FIELD `enabled` does NOT gate `credentialClass`: buildPeerControlHeaders (:411-436) never consults the machines row, so a DISABLED row still carries the class it would use if it were dialled — the caller decides whether to dial, this report does not decide it for them.',
    `REACH-LINK STORE: ${reach.source} (read-only; ${reach.source === 'present' ? `${reach.records.length} stored record(s)` : reach.source === 'absent' ? 'no store file — a machine nothing reaches, the same state the store\'s load() treats a garbled file as (:283-285)' : 'the store file exists but would not read — reachLinkExists is therefore false and is NOT evidence of an unlinked machine'}).`,
    `POOL STORE: ${pool.loaded ? (pool.hasPool ? 'a pool is persisted, so the pool leg is live for a member row' : 'no pool is persisted, so no row can take the pool leg') : 'unreadable — no row can take the pool leg in this report, which is not evidence that the daemon has no pool'}.`,
    `DATABASE: ${dbSource === 'present' ? 'the machines table was read from a private read-only copy of the database (the copy is deleted afterwards; the source file list, bytes and mtimes are untouched, which tests/reach-credential-check.test.js proves against a WAL source with an uncheckpointed write)' : `dbSource=${dbSource}: the machines table could not be read, so no row is reported this run`}.`,
    'PRIVACY: rows are named by RANK only. No instance id, host, URL, token, display name or absolute path is printed on stdout.',
  ];
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = { db: '', json: false, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item === '--json') { out.json = true; continue; } // accepted for symmetry; output is always JSON
    if (item === '--help' || item === '-h') { out.help = true; continue; }
    if (item === '--db') { out.db = String(args[i + 1] || ''); i += 1; continue; }
    if (item.startsWith('--db=')) { out.db = item.slice('--db='.length); continue; }
  }
  return out;
}

/**
 * Exit code + the two streams this bin writes. Returns 0/2 — never throws.
 *
 * ASYNC for ONE reason: the pool store's PERSISTED state is read through lib/machine-pool.js's own
 * `load()` (the only reader of that file, and read-only), which is async. Every other read here is
 * synchronous.
 */
async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write('usage: node bin/reach-credential-check.js [--db <path>] [--json]\n');
    return EXIT_OK;
  }

  let read = null;
  try {
    read = readRegistry({ dbArg: options.db });
  } catch (error) {
    process.stderr.write(`${TOOL}: cannot read the machines registry (${hideHome(String((error && error.message) || error))})\n`);
    return EXIT_UNREADABLE;
  }

  // The stored-state stores are resolved from the DATA DIR (lib/data-dir.js), which is where the
  // daemon keeps them — not from `--db`'s directory, which is a database-path override only.
  const reach = readReachLinks(getDataDir());
  const pool = await loadPoolState();
  const notes = buildNotes({ dbSource: read.dbSource, reach, pool });

  if (!read.ok) {
    process.stdout.write(`${JSON.stringify({ tool: TOOL, dbSource: read.dbSource, rows: [], notes })}\n`);
    process.stderr.write(`${TOOL}: cannot read the machines registry (${read.reason})\n`);
    return EXIT_UNREADABLE;
  }

  const rows = read.rows.map((row, rank) => describeRow(row, rank, reach.records, process.env, pool.token));
  process.stdout.write(`${JSON.stringify({ tool: TOOL, dbSource: read.dbSource, rows, notes })}\n`);
  return EXIT_OK;
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${TOOL}: cannot read the machines registry (${hideHome(String((error && error.message) || error))})\n`);
      process.exitCode = EXIT_UNREADABLE;
    },
  );
}

module.exports = {
  main,
  parseArgs,
  readRegistry,
  readReachLinks,
  reachLinkExistsFor,
  credentialClassOf,
  buildNotes,
  describeRow,
  candidateDbPaths,
  hideHome,
};

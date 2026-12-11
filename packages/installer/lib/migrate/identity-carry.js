'use strict';

// Identity carry (the REAL cut-over only). The migrator moves a legacy install to a new home, and the
// host identity the boot compares is a HASH OF THE DATA PATH -- so a moved install boots as a CLONE:
// `host_fingerprint_changed` mints a new instance id, switches the brain's responder to observer (it
// stops answering inbound), wipes its loop checkpoints and records a clone lineage row
// (packages/agent/brain.js `_ensureBrainHostIdentity` / `_resetCloneSensitiveCursors`), and CTM records
// `clone_detected` on its own instance_identity row. A REHEARSAL must keep exactly that verdict -- a
// copy must never become a responder beside the live install -- so this runs on the REAL run only: an
// `--apply` outside `--sandbox`, after the files and databases have landed at their target paths.
//
// The four stored fingerprints the boot compares, and the formula it recomputes for each:
//
//   brain identity file   <dataDir>/memda-brain-identity.json       JSON `hostFingerprint`
//   brain kv row          kv_store.key = 'brain_instance_identity'   JSON `hostFingerprint`,
//                                                                    `identityFilePath`
//   CTM identity file     <dataDir>/instance-id.json                 JSON `hostFingerprint`
//   CTM identity row      instance_identity.host_fingerprint
//
//   brain   sha256(`${os.hostname()}:${''}:${realpath(<dataDir>)}/${<brain db basename>}`)[0..24]
//           packages/agent/lib/brain-host-identity.js `brainHostIdentityContext`: the formula is PURE -- no
//           port, no CTM_*/MEMDA_* variable -- and the brain FILE's real path is the whole identity
//           (`_realPathDir` realpaths the dir, falling back to the path as spelled when it is absent).
//   CTM     sha256(`${os.hostname()}:${PORT}:${<dataDir as spelled>}`)[0..24]
//           packages/ctm/db/parts/01-sync-outbox.js `_hostIdentityFingerprints`: `dbPath` is the
//           data DIR (dirname of the DB path), hostname is `os.hostname()` (never the HOSTNAME env),
//           and `PORT` is `parseInt(process.env.CTM_PORT || '3456')` (lib/server-config.js).
//
// Both are re-implemented here rather than required: the installer is published alone (`files` in
// package.json is `bin/ lib/ README.md`, with no @memda/shared dependency) and must not require a tools
// module (tests/migrate-cli.test.js). The parity test
// (tests/migrate-identity-carry.test.js) compares both against the real implementations for the same
// inputs.
//
// Host-rename facts (packages/shared/host-identity.js computeHostLocator): the identity files and the brain kv
// row may also carry `machineId` (the hashed OS machine id) and `hostLocator` (the fingerprint's
// inputs minus the hostname). The `hostLocator` IS re-stamped here, to the TARGET path and port (the
// brain file's own locator is the realpath'd brain path with NO port; CTM's is the data dir with its
// port -- see `brainHostLocator` / `ctmHostLocator`). The rename rule
// (packages/shared/host-identity.js `_isHostRename`) keeps an install's id on a fingerprint mismatch ONLY when
// BOTH the machine id and the locator agree, so a STALE locator -- naming the pre-migration data dir --
// turns a hostname flip between this run's `os.hostname()` and the first boot's into a CLONE re-mint.
// Re-stamping the locator to the target makes that flip a RENAME (id kept) even though the carried
// fingerprint, hashed with the migrator's hostname, no longer matches the first boot's.
//
// `machineId` is deliberately NOT re-stamped: it rides along verbatim (`restampIdentityJsonText`
// rewrites only the keys it names and the file transform only the id keys; CTM's
// instance_identity.machine_id likewise, below), which is correct because a data-dir move does not
// change the machine's OS id, so the stored value still agrees at the first boot.
//
// Carried, never re-minted: the instanceId, createdAt, source, machine_id, and every
// `instance_lineage` row -- that table IS the graph a later re-mint walks, so rewriting an edge would
// falsify it (packages/ctm/lib/instance-id-ownership-manifest.js: both instance_lineage columns
// are classification 'provenance').
//
// THE ID IN THE ROW IS THE ID IN THE FILE. The brain's kv row is not a declared column of the engine's
// value classes (`kv_store.value` is class `semantic`: copied verbatim), so the file transform
// (`files.js` `transformBrainIdentityJson` -> `maps.mapIdentity`) moved the FILE's `instanceId` to the
// new brand prefix and left the row's alone. The boot compares the two (`packages/shared/host-identity.js:141`
// `identity_file_db_mismatch`) and a mismatch is a CLONE verdict -- new id, observer mode, wiped loop
// checkpoints. So this module re-stamps `instanceId` and `priorInstanceId` in the row through the RUN's
// own `maps.mapIdentity` (the same function the file transform used), and the two can never disagree.
//
// THE IDENTITY FILE IS BESIDE THE TARGET BRAIN. `<target>/data/<mapped name>`, whatever the source
// layout: the brain name and the identity file name are the RUN's target names, derived through
// `maps.mapName`, never this module's static `CURRENT` (a bare `CURRENT` in an export run would name
// the wrong file, and the carry would silently skip).
//
// Reports counts only: how many files and how many rows were re-stamped, and which carry was skipped
// and why. A fingerprint VALUE is never reported and never logged.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { CURRENT } = require('../brand');
const { rerecordTargetFile } = require('./files-manifest');

// The manifest's own key for the brain identity row (packages/agent/brain.js `_readBrainIdentityKv`) and the
// CTM identity table/row (`instance_identity`, packages/ctm/lib/db-domain-tables.js:156).
const BRAIN_IDENTITY_KV_KEY = 'brain_instance_identity';
const KV_TABLE = 'kv_store';
const CTM_IDENTITY_TABLE = 'instance_identity';
// packages/shared/host-identity.js `identityFilePath`'s default name: CTM's own identity file.
const CTM_IDENTITY_FILE_NAME = 'instance-id.json';
// Who wrote the file last, recorded on its manifest entry (files-manifest.js `rerecordTargetFile`).
const MODIFIED_BY = 'identity-carry';
// The GitHub account store (file-classes.json, class copy): packages/agent/github/accounts.js.
const GITHUB_ACCOUNTS_FILE = 'github-accounts.json';

/** sha256(text), truncated to the boot's 24 hex characters (packages/shared/host-identity.js:19). */
function fingerprintToken(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);
}

/** packages/shared/host-identity.js `computeHostFingerprint`, re-implemented byte for byte. */
function hostFingerprint({ hostname = '', port = '', dbPath = '' } = {}) {
  return fingerprintToken(`${hostname || ''}:${port || ''}:${dbPath || ''}`);
}

/**
 * packages/shared/host-identity.js `computeHostLocator`, re-implemented byte for byte: the fingerprint's
 * own inputs minus the hostname (`host-locator:<port>:<dbPath>`). The boot compares it through
 * `_isHostRename`, which keeps the id on a fingerprint mismatch only when the locator also agrees.
 */
function hostLocator({ port = '', dbPath = '' } = {}) {
  return fingerprintToken(`host-locator:${port || ''}:${dbPath || ''}`);
}

/** `fs.realpathSync` with the boot's documented fallback (packages/agent/lib/brain-host-identity.js `_realPathDir`). */
function realPathDir(dir, fsImpl = fs) {
  try {
    return fsImpl.realpathSync(dir);
  } catch {
    // expected: ENOENT on a directory this run has not created -- resolve as spelled rather than
    // inventing a path, exactly as the boot does.
    return dir;
  }
}

/**
 * `realPathDir` for a directory that may not exist YET (the final data dir of a staged run is created by
 * the promote rename): the nearest existing ancestor is realpathed and the missing tail is re-appended, so
 * a symlinked HOME resolves exactly as the boot's `_realPathDir` will once the directory exists. An
 * existing directory resolves identically to `realPathDir`; with no existing ancestor it is as spelled.
 */
function realPathDeep(dir, fsImpl = fs) {
  const tail = [];
  let current = dir;
  for (;;) {
    try {
      return path.join(fsImpl.realpathSync(current), ...tail);
    } catch {
      // expected: ENOENT on a directory this run has not created yet -- try its parent.
      const parent = path.dirname(current);
      if (parent === current) return dir;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** The brain's live fingerprint for `dataDir` on this host (packages/agent/lib/brain-host-identity.js:121). */
function brainFingerprint({ dataDir, brainDbName = CURRENT.brainDbFile, hostname = os.hostname(), fs: fsImpl = fs } = {}) {
  return hostFingerprint({ hostname, port: '', dbPath: path.join(realPathDeep(dataDir, fsImpl), brainDbName) });
}

/** The CTM live fingerprint for `dataDir` at `port` on this host (db/parts/01-sync-outbox.js:351). */
function ctmFingerprint({ dataDir, port, hostname = os.hostname() } = {}) {
  return hostFingerprint({ hostname, port: port === undefined || port === null ? '' : String(port), dbPath: dataDir });
}

/**
 * The brain's live locator for `dataDir` on this host (packages/agent/lib/brain-host-identity.js
 * `brainHostIdentityContext` `liveHostLocator`): the realpath'd brain DB path and NO port -- the
 * fingerprint inputs minus the hostname.
 */
function brainHostLocator({ dataDir, brainDbName = CURRENT.brainDbFile, fs: fsImpl = fs } = {}) {
  return hostLocator({ port: '', dbPath: path.join(realPathDir(dataDir, fsImpl), brainDbName) });
}

/** The CTM live locator for `dataDir` at `port` on this host (db/parts/01-sync-outbox.js:385). */
function ctmHostLocator({ dataDir, port } = {}) {
  return hostLocator({ port: port === undefined || port === null ? '' : String(port), dbPath: dataDir });
}

function hasTable(db, table) {
  try {
    return Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table));
  } catch {
    return false; // REPORT: an unreadable schema is "no such table here" for this carry
  }
}

// The JSON-string rewrite both sides agree on: the value that follows `"<key>":` is replaced, and every
// other byte of the object -- key order, spacing, the rest of the value -- is left exactly as it was, so
// a carried row keeps its source formatting. A field value is either a literal (the re-stamped
// fingerprint, the target path) or a FUNCTION applied to the string the row already holds (the run's
// `maps.mapIdentity`, so the row's id moves exactly as the file's did); a key the row does not have is
// never added, and a function that returns the current value leaves those bytes alone. `decode` is this
// module's own; verify.js's expected-value side blanks the same fields instead of writing them (see its
// identityCarry rules).
function restampIdentityJsonText(text, fields) {
  let out = String(text);
  for (const [key, value] of Object.entries(fields)) {
    const re = new RegExp(`("${key}"\\s*:\\s*)"((?:[^"\\\\]|\\\\.)*)"`);
    const match = re.exec(out);
    if (!match) continue;
    const current = JSON.parse(`"${match[2]}"`);
    const next = typeof value === 'function' ? value(current) : value;
    if (typeof next !== 'string' || next === current) continue;
    out = out.replace(re, `$1${JSON.stringify(next)}`);
  }
  return out;
}

// The identity file and the brain it sits beside, as the RUN names them (its own brand map), never as
// this module's static CURRENT names them: in an export run the target holds the new brand's spelling
// of both, and the fingerprint is a hash of the brain's own target path.
function identityNames({ maps = null, brainDbName, brainIdentityFileName } = {}) {
  const mapped = (name) => (maps && typeof maps.mapName === 'function' ? maps.mapName(name) : name);
  return {
    brainDbName: brainDbName || mapped(CURRENT.brainDbFile),
    brainIdentityFileName: brainIdentityFileName || mapped(CURRENT.brainIdentityFile),
  };
}

// `github-accounts.json` `nativeProfiles.<id>.configDir` of a `source: 'managed'` profile must be
// exactly `<data dir>/github/profiles/<id>` (packages/agent/github/accounts.js normalizeNativeProfiles), and the
// file is class `copy`, so it arrived holding the LEGACY data dir. The target is the FINAL data dir the
// install will run from (`fingerprintDataDir`, as spelled -- the boot's `paths.profileDir` is built from the
// same spelling), never the stage. Non-managed profiles name paths this install does not own: untouched.
//
// The same file also carries `ownerMachineId`, the instance id the store keys on
// (packages/agent/github/accounts.js `normalize` line 360 throws `account_machine_mismatch` when it does not
// equal the live id). The id moves with the BRAND PREFIX (maps.mapIdentity, exactly as the identity
// FILE's `instanceId` does -- files.js `transformBrainIdentityJson`), and the store is class `copy`, so a
// byte copy keeps the LEGACY id while `<data dir>/instance-id.json` holds the mapped one: the migrated
// install then cannot read its own accounts. `mapIdentity` is the RUN's own id map (the same function the
// identity files and the brain kv row used), never a second mapping that could disagree.
function githubProfilesPlan({ fingerprintDataDir, maps = null } = {}) {
  const name = maps && typeof maps.mapName === 'function' ? maps.mapName(GITHUB_ACCOUNTS_FILE) : GITHUB_ACCOUNTS_FILE;
  const mapIdentity = maps && typeof maps.mapIdentity === 'function' ? maps.mapIdentity : null;
  return { name, profileDir: path.join(fingerprintDataDir, 'github', 'profiles'), mapIdentity };
}

/**
 * Rewrite the store's `ownerMachineId` (through the run's `mapIdentity`, when the store carries one) and
 * every managed profile's `configDir`; returns how many fields changed. `revision` is deliberately left
 * as the source wrote it: the profiles' configDir rewrite already works that way (a migrated store keeps
 * the source revision), and the store's own lineage re-stamp is what bumps it when the id moved in
 * `accounts.js`, not here.
 */
function rewriteManagedConfigDirs(parsed, profileDir, mapIdentity = null) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
  let changed = 0;
  if (typeof mapIdentity === 'function' && typeof parsed.ownerMachineId === 'string' && parsed.ownerMachineId) {
    const next = mapIdentity(parsed.ownerMachineId);
    if (typeof next === 'string' && next && next !== parsed.ownerMachineId) {
      parsed.ownerMachineId = next;
      changed += 1;
    }
  }
  const profiles = parsed.nativeProfiles;
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return changed;
  for (const [id, value] of Object.entries(profiles)) {
    if (!value || typeof value !== 'object' || value.source !== 'managed') continue;
    const next = path.join(profileDir, id);
    if (value.configDir === next) continue;
    value.configDir = next;
    changed += 1;
  }
  return changed;
}

/** Stamp the GitHub store's managed profile paths in the TARGET copy; re-records it on the manifest. */
function stampGithubProfiles({ plan, targetDataDir, targetRoot, manifest, fs: fsImpl = fs } = {}) {
  const spec = plan && plan.githubProfiles;
  if (!spec) return 0;
  const file = path.join(targetDataDir, spec.name);
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return 0; // expected: the legacy home had no GitHub account store
    plan.skipped.push(`${spec.name}(unreadable)`);
    return 0;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    plan.skipped.push(`${spec.name}(not json)`); // REPORT: carried as written, never guessed at
    return 0;
  }
  if (!rewriteManagedConfigDirs(parsed, spec.profileDir, spec.mapIdentity)) return 0;
  const indent = /^\{\r?\n([ \t]+)"/.exec(text);
  fsImpl.writeFileSync(file, `${JSON.stringify(parsed, null, indent ? indent[1] : 2)}${text.endsWith('\n') ? '\n' : ''}`);
  if (manifest && targetRoot) rerecordTargetFile({ manifest, targetRoot, file, modified: MODIFIED_BY, fs: fsImpl });
  return 1;
}

/**
 * What the real run must re-stamp, resolved once (pure; nothing is written and nothing is opened).
 *
 * @param {{ targetDataDir: string, fingerprintDataDir?: string, dbNames?: string[], port?: number|string, hostname?: string,
 *   brainDbName?: string, brainIdentityFileName?: string, maps?: object, fs?: object }} options
 *   `targetDataDir` is where the files and databases are WRITTEN (the stage on a staged run);
 *   `fingerprintDataDir` is the data dir the install will RUN from (the final dir) and is the ONLY path
 *   the stamped fingerprints and `identityFilePath` are computed from (default: `targetDataDir`).
 *   `dbNames` are the migrated databases' TARGET file names (they decide which files are even opened).
 *   `maps` is the run's own brand map: the brain name, the identity file name and the instance-id
 *   mapping are all resolved through it, so an export run carries the files the run itself wrote.
 *   `port` is the base port this run starts the target install on (index.js `ctx.port`): the CTM
 *   fingerprint hashes it, and when it cannot be resolved the CTM carry is SKIPPED with a reason
 *   rather than guessed (a wrong port would be a wrong fingerprint, i.e. a clone verdict at boot).
 * @returns {{ files: Array<{name: string, fields: object}>, rows: Array<object>, skipped: string[] }}
 */
function planIdentityCarry({
  targetDataDir,
  fingerprintDataDir = targetDataDir,
  dbNames = [],
  port,
  hostname = os.hostname(),
  brainDbName,
  brainIdentityFileName,
  maps = null,
  fs: fsImpl = fs,
} = {}) {
  const skipped = [];
  const names = identityNames({ maps, brainDbName, brainIdentityFileName });
  // The id mapping is the RUN's own (`maps.mapIdentity`, the same function the file transform used):
  // identity-carry must never invent a second mapping that could disagree with the file's.
  const identityOf = maps && typeof maps.mapIdentity === 'function' ? maps.mapIdentity : null;
  const dataDirReal = realPathDeep(fingerprintDataDir, fsImpl);
  const brain = {
    fingerprint: brainFingerprint({ dataDir: fingerprintDataDir, brainDbName: names.brainDbName, hostname, fs: fsImpl }),
    // Host rename != clone: the brain boot's own locator (`liveHostLocator`), so a hostname flip
    // between this run and the first boot is a rename, not a clone (see the header). Realpath'd, no port.
    locator: brainHostLocator({ dataDir: fingerprintDataDir, brainDbName: names.brainDbName, fs: fsImpl }),
    // What the brain's next boot writes into its kv row (`_writeBrainIdentityKv` → `state.filePath`,
    // which `writeIdentityFile` built from the REALPATHED data dir).
    identityFilePath: path.join(dataDirReal, names.brainIdentityFileName),
  };
  const portToken = port === undefined || port === null || String(port).trim() === '' ? '' : String(port);
  const ctm = Number.isInteger(Number(portToken)) && Number(portToken) > 0
    ? {
      fingerprint: ctmFingerprint({ dataDir: fingerprintDataDir, port: portToken, hostname }),
      // The CTM boot's own locator (`_hostIdentityFingerprints` `locator`): the data dir and the port.
      locator: ctmHostLocator({ dataDir: fingerprintDataDir, port: portToken }),
      port: portToken,
    }
    : null;
  if (!ctm) skipped.push(`ctm(port ${portToken || 'unknown'})`);

  // The identity FILES ride the file step; each is re-stamped only if this run actually wrote it. Each
  // carries ITS OWN boot's locator formula (the brain's realpath/no-port vs CTM's data dir/port).
  const files = [{
    name: names.brainIdentityFileName,
    fields: { hostFingerprint: brain.fingerprint, hostLocator: brain.locator },
  }];
  if (ctm) {
    files.push({
      name: CTM_IDENTITY_FILE_NAME,
      fields: { hostFingerprint: ctm.fingerprint, hostLocator: ctm.locator },
    });
  }

  // The GitHub account store embeds absolute data-dir paths.
  const githubProfiles = githubProfilesPlan({ fingerprintDataDir, maps });

  const rows = [];
  for (const name of dbNames) {
    if (name === names.brainDbName) {
      rows.push({
        file: name, table: KV_TABLE, match: { key: BRAIN_IDENTITY_KV_KEY },
        fields: {
          hostFingerprint: brain.fingerprint,
          // The kv row carries the same rename facts the FILE does (brainIdentityRenameFields), so both
          // sides of `_isHostRename` agree after the move.
          hostLocator: brain.locator,
          identityFilePath: brain.identityFilePath,
          // The two id fields move exactly as the FILE's did (`maps.mapIdentity`), so the row and the
          // file can never disagree (packages/shared/host-identity.js:141). Absent without a map: the ids are
          // then left exactly as the engine copied them.
          ...(identityOf ? { instanceId: identityOf, priorInstanceId: identityOf } : {}),
        },
      });
    }
    // CTM's instance_identity has NO host_locator column (only machine_id), so its rename check reads
    // the locator from the identity FILE alone (packages/shared/host-identity.js:189) -- the file
    // re-stamp above is the whole CTM fix. The row keeps the single fingerprint column.
    if (ctm) rows.push({ file: name, table: CTM_IDENTITY_TABLE, match: null, column: 'host_fingerprint', value: ctm.fingerprint });
  }
  return {
    files,
    rows,
    githubProfiles,
    skipped,
    brainDbName: names.brainDbName,
    brainIdentityFileName: names.brainIdentityFileName,
    hostFingerprintInputs: { hostname, port: ctm ? ctm.port : null, dataDir: fingerprintDataDir },
  };
}

// One migrated database: the brain's kv row and/or CTM's instance_identity row, whichever it holds.
// The connection is the run's OWN TARGET database (`<target>/data/<mapped name>`, the copy the engine
// just wrote) -- never a source, and never opened at all on a rehearsal -- which is why it is the third
// read-write open tests/migrate-rehearse-readonly-source.test.js (b) names.
function restampDatabase(file, plan, fsImpl) {
  let db;
  try {
    db = new DatabaseSync(file);
  } catch (error) {
    // HANDLE: a database the engine could not open is reported by the run's own verify, never here.
    return { rows: 0, reason: `unreadable (${error && error.code ? error.code : 'open failed'})` };
  }
  try {
    let rows = 0;
    for (const rule of plan.rows) {
      if (rule.file !== path.basename(file)) continue;
      if (!hasTable(db, rule.table)) continue;
      if (rule.table === CTM_IDENTITY_TABLE) {
        const done = db.prepare(`UPDATE ${CTM_IDENTITY_TABLE} SET host_fingerprint = ? WHERE host_fingerprint IS NOT ?`)
          .run(rule.value, rule.value);
        rows += Number(done.changes) || 0;
        continue;
      }
      const [column, value] = Object.entries(rule.match)[0];
      const row = useBigInts(db.prepare(`SELECT value FROM ${KV_TABLE} WHERE ${column} = ?`)).get(value);
      if (!row || typeof row.value !== 'string') continue; // a non-text cell (e.g. a bigint) is not JSON
      const next = restampIdentityJsonText(row.value, rule.fields);
      if (next === row.value) continue;
      db.prepare(`UPDATE ${KV_TABLE} SET value = ? WHERE ${column} = ?`).run(next, value);
      rows += 1;
    }
    return { rows, reason: null };
  } catch (error) {
    return { rows: 0, reason: `restamp failed (${(error && error.message) || error})` };
  } finally {
    try { db.close(); } catch { /* expected: closing a connection this process already finished with */ }
  }
}

/**
 * The databases' half of the carry -- the transform-dbs step, right after the engine wrote them, so the
 * re-stamped bytes are already on disk before the run's own verify-dbs re-derivation reads them.
 *
 * @returns {{ rows: number, skipped: string[] }}
 */
function stampDatabaseRows({ plan, targetDataDir, fs: fsImpl = fs } = {}) {
  const skipped = [...(plan ? plan.skipped : [])];
  let rows = 0;
  const files = [...new Set((plan ? plan.rows : []).map((rule) => rule.file))];
  for (const name of files) {
    const file = path.join(targetDataDir, name);
    let stat;
    try {
      stat = fsImpl.lstatSync(file);
    } catch {
      skipped.push(`${name}(absent)`); // expected: a manifest entry the source never had
      continue;
    }
    if (!stat.isFile()) continue;
    const outcome = restampDatabase(file, plan, fsImpl);
    rows += outcome.rows;
    if (outcome.reason) skipped.push(`${name}(${outcome.reason})`);
  }
  return { rows, skipped };
}

/**
 * The identity files' half of the carry -- the transform-files step, after the copy wrote them. Each
 * file the carry is responsible for is re-recorded on its manifest entry with `modified` set, exactly as
 * the pinned defaults do for the target `.env`, so verify-files checks it by size and sha256 instead of
 * re-deriving the transformer that is no longer the whole producer.
 *
 * IDEMPOTENT IN THE MANIFEST TOO. The re-record runs whether or not this pass re-stamped the file, from
 * the bytes on disk. A re-run's manifest is seeded from the previous run's per-file state (the `--sync`
 * / `--from-staged` delta applier, sync/files-delta.js), which still names the PRE-carry transform; if
 * the carry only re-recorded a file it had just changed, that seeded entry would survive a re-run whose
 * staged file already carries the fingerprint -- the manifest would describe pre-carry bytes while the
 * file holds the carried fingerprint, and verify-files (a transform entry with no `modified`) would
 * re-derive the transformer and refuse the run's own carry. Re-recording unconditionally keeps the
 * manifest describing exactly what is on disk.
 *
 * @returns {{ files: number, skipped: string[] }}
 */
function stampIdentityFiles({ plan, targetDataDir, targetRoot, manifest, fs: fsImpl = fs } = {}) {
  const skipped = [...(plan ? plan.skipped : [])];
  let files = 0;
  let recorded = 0;
  for (const entry of (plan ? plan.files : [])) {
    const file = path.join(targetDataDir, entry.name);
    let parsed;
    try {
      parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; // expected: the legacy home had no identity file
      skipped.push(`${entry.name}(unreadable)`);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    let changed = false;
    for (const [key, value] of Object.entries(entry.fields)) {
      if (parsed[key] === value) continue;
      parsed[key] = value;
      changed = true;
    }
    if (changed) {
      fsImpl.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
      files += 1;
    }
    // Re-record from the on-disk bytes ALWAYS (changed or not): `rerecordTargetFile` is a no-op for a
    // file with no manifest entry, so this never invents one.
    if (manifest && targetRoot && rerecordTargetFile({ manifest, targetRoot, file, modified: MODIFIED_BY, fs: fsImpl })) recorded += 1;
  }
  files += stampGithubProfiles({ plan, targetDataDir, targetRoot, manifest, fs: fsImpl });
  // The re-record happens AFTER the file step flushed its own entries, so the writer is flushed again:
  // a run killed before this point would otherwise resume against a manifest that still describes the
  // pre-carry bytes and refuse the very write this step made. An already-carried file (files 0) still
  // re-recorded an entry, so the flush is keyed on `recorded` too.
  if ((files > 0 || recorded > 0) && manifest && typeof manifest.flush === 'function') manifest.flush({ force: true });
  return { files, skipped };
}

/**
 * The carry as the run's verifier reads it: for one migrated database, the exact cells this run
 * re-stamped AFTER the column maps produced them. `verify.js` is handed the fields, not the values: its
 * expected side blanks those JSON fields (or that whole column) identically on both sides, so the
 * target is still proven equal to the source in every other byte, and a re-stamp that never ran leaves
 * the two sides different (a real mismatch) instead of silently excusing the row.
 */
function verifyRulesFor({ plan, dbName } = {}) {
  if (!plan) return null;
  const rules = [];
  for (const rule of plan.rows) {
    if (rule.file !== dbName) continue;
    rules.push(rule.table === CTM_IDENTITY_TABLE
      ? { table: rule.table, column: rule.column, where: null, value: rule.value }
      : { table: rule.table, column: 'value', where: rule.match, jsonFields: Object.keys(rule.fields) });
  }
  return rules.length ? rules : null;
}

/**
 * What the migrated TARGET says about its own identity, as the REPORT reads it (counts and booleans
 * only -- never an id, never a fingerprint): whether the file the boot reads is beside the target brain,
 * and whether that file and the kv row carry the same instance id. Read-only, and deliberately computed
 * from the bytes on disk rather than from the plan, so a run that skipped the carry (a rehearsal, a
 * data-only run) still reports what a boot over its copy would see -- on a copy that is `false`, which
 * is exactly the clone verdict a copy must keep.
 */
function observeIdentityPlacement({ targetDataDir, brainDbName, brainIdentityFileName, fs: fsImpl = fs } = {}) {
  let fileId = null;
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(path.join(targetDataDir, brainIdentityFileName), 'utf8'));
    if (parsed && typeof parsed.instanceId === 'string' && parsed.instanceId) fileId = parsed.instanceId;
  } catch {
    // expected: no identity file beside the target brain (a legacy home that never had one) -- REPORTED
    // as `file=missing`, which is what the boot would then see too.
  }
  let rowId = null;
  try {
    // Read-only: this is the run's own TARGET database, already written by the engine and, on a real
    // run, already re-stamped by the database half above.
    const db = new DatabaseSync(path.join(targetDataDir, brainDbName), { readOnly: true });
    try {
      const row = hasTable(db, KV_TABLE) ? useBigInts(db.prepare(`SELECT value FROM ${KV_TABLE} WHERE key = ?`)).get(BRAIN_IDENTITY_KV_KEY) : null;
      const parsed = row && typeof row.value === 'string' ? JSON.parse(row.value) : null;
      if (parsed && typeof parsed.instanceId === 'string' && parsed.instanceId) rowId = parsed.instanceId;
    } finally {
      db.close();
    }
  } catch {
    // expected: no readable brain beside the target data dir, or a kv row this build cannot parse.
  }
  return { file: fileId ? 'placed' : 'missing', fileDbAgree: Boolean(fileId) && fileId === rowId, row: rowId ? 'present' : 'missing' };
}

/**
 * The one count line (the `provider_keys ...` pattern): counts and booleans only, `''` when a run never
 * built a carry, so a caller prints it unconditionally.
 */
function formatIdentityCarry(counts) {
  if (!counts) return '';
  return `identity file=${counts.file === 'placed' ? 'placed' : 'missing'}`
    + ` fileDbAgree=${Boolean(counts.fileDbAgree)} rowRemapped=${counts.rows || 0}`;
}

// The three places the SOURCE brain states which install it is. A file/row pair that disagrees is the
// state `packages/shared/host-identity.js:141` calls `identity_file_db_mismatch` -- the boot's own CLONE signal
// -- so the run must not pick one side for the operator.
const IDENTITY_DISAGREEMENT_RESOLUTION = 'the migrator never reconciles the two sides; boot the legacy '
  + 'build once so it settles its identity, then rerun -- a copy must keep booting as a clone';

/** The instance id a JSON identity file names, or null (absent, unreadable or not this build's shape). */
function instanceIdOfFile(file, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    return parsed && typeof parsed.instanceId === 'string' && parsed.instanceId ? parsed.instanceId : null;
  } catch {
    return null; // expected: no identity file, or one this build cannot parse -- nothing to compare
  }
}

// A read-only open of a WAL-mode database writes `<db>-shm` (and can update `-wal`) BESIDE it, so the
// migrator never opens the source in place: identity-carry.js reads through the same private staged
// copy every other source read uses (nested-sqlite.js), and the source stays byte-identical.
const { withStagedSource, useBigInts } = require('./nested-sqlite');

/**
 * The instance id the brain's own rows name: the kv row, and `brain_local_identity` when it exists.
 * Both are read through the run's private staged copy of the brain, never in place (see the comment
 * above), so a WAL source is not touched by the check itself.
 */
function instanceIdOfRows(brainPath, { stagingDir = null, fs: fsImpl = fs } = {}) {
  try {
    return withStagedSource(brainPath, stagingDir, (copy) => readIdentityRows(copy), fsImpl);
  } catch {
    return { kv: null, local: null }; // expected: no readable brain beside the identity file
  }
}

/** The two identity rows of one openable brain file: `{ kv, local }`, each null when absent. */
function readIdentityRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const read = (sql) => {
    try {
      const row = useBigInts(db.prepare(sql)).get();
      return row && typeof row.instance_id === 'string' && row.instance_id ? row.instance_id : null;
    } catch {
      return null; // expected: a brain older than this table/row
    }
  };
  try {
    const kvRow = (() => {
      try {
        const row = useBigInts(db.prepare(`SELECT value FROM ${KV_TABLE} WHERE key = ?`)).get(BRAIN_IDENTITY_KV_KEY);
        const parsed = row && typeof row.value === 'string' ? JSON.parse(row.value) : null;
        return parsed && typeof parsed.instanceId === 'string' && parsed.instanceId ? parsed.instanceId : null;
      } catch {
        return null; // expected: no kv_store here, or a value this build cannot parse
      }
    })();
    return { kv: kvRow, local: read('SELECT instance_id FROM brain_local_identity WHERE id = 1') };
  } finally {
    db.close();
  }
}

/**
 * REFUSE BY NAME, at plan time and before any write, when the brain's identity FILE
 * and its identity ROWS name different installs. The refusal names the identity file (home-relative)
 * and the two rows it disagrees with, in shape form only -- never an id VALUE.
 *
 * A missing side is NOT a disagreement: the boot bootstraps from whichever side it has
 * (`packages/shared/host-identity.js:137-186`), so there is nothing to refuse.
 *
 * @param {{ home: string, dataDir: string, brainPath: string, identityPath: string|null, fs?: object }} input
 * @returns {string|null} the refusal line, or null when the sides agree (or only one is present).
 */
function identityDisagreementRefusal({ home, dataDir, brainPath, identityPath = null, stagingDir = null, fs: fsImpl = fs } = {}) {
  if (!brainPath) return null;
  const file = identityPath || path.join(dataDir || path.dirname(brainPath), CURRENT.brainIdentityFile);
  const fileId = instanceIdOfFile(file, fsImpl);
  // No identity FILE means no disagreement to have: the boot bootstraps from whichever side it has.
  // Returning here also keeps a run that has nothing to compare from staging the whole brain at all.
  if (!fileId) return null;
  const { kv, local } = instanceIdOfRows(brainPath, { stagingDir, fs: fsImpl });
  const ids = [fileId, kv, local].filter((id) => typeof id === 'string' && id);
  if (ids.length < 2 || new Set(ids).size < 2) return null;
  const rel = home ? path.relative(home, file) : file;
  return `refusing: the brain's identity file ${rel} and its identity rows (${KV_TABLE}.${BRAIN_IDENTITY_KV_KEY}, `
    + `brain_local_identity) disagree; ${IDENTITY_DISAGREEMENT_RESOLUTION}`;
}

/**
 * The run's carry handle: the plan (null on a run that must not carry, so every method is a no-op), the
 * counts the run reports, and the four calls index.js makes -- `stampDatabaseRows` in the transform-dbs
 * step, `stampIdentityFiles` in the transform-files step, `restore`/`record` around the journal, and
 * `rulesFor` for the verifier's per-database items. `result.identityCarry` is the same counts object, so
 * the run's own report (and the receipt) can never disagree with the journal.
 */
function beginCarry({ real, targetDataDir, fingerprintDataDir = targetDataDir, dbNames = [], port, maps = null, result = null, fs: fsImpl = fs } = {}) {
  const plan = real ? planIdentityCarry({ targetDataDir, fingerprintDataDir, dbNames, port, maps, fs: fsImpl }) : null;
  const names = identityNames({ maps });
  const counts = { files: 0, rows: 0, skipped: plan ? [...plan.skipped] : [], file: 'missing', fileDbAgree: false };
  if (result) result.identityCarry = counts;
  const handle = {
    plan,
    counts,
    rulesFor: (dbName) => (plan ? verifyRulesFor({ plan, dbName }) : null),
    // Counts only, and every count cumulative: a resumed run restores them from the journal rather
    // than re-stamping (the steps that did the work are not re-run).
    stampDatabaseRows: () => {
      if (plan) counts.rows += stampDatabaseRows({ plan, targetDataDir, fs: fsImpl }).rows;
      return handle;
    },
    stampIdentityFiles: ({ targetRoot, manifest } = {}) => {
      if (plan) counts.files += stampIdentityFiles({ plan, targetDataDir, targetRoot, manifest, fs: fsImpl }).files;
      // The observation runs for EVERY run that reaches this step (the rehearsal included): it is a
      // read-only report of the target, and the copy's `false` is the clone verdict the copy must keep.
      Object.assign(counts, observeIdentityPlacement({
        targetDataDir, brainDbName: names.brainDbName, brainIdentityFileName: names.brainIdentityFileName, fs: fsImpl,
      }));
      return handle;
    },
    restore: (journal) => {
      if (journal && journal.identityCarry) Object.assign(counts, journal.identityCarry);
      return handle;
    },
    record: (journal) => {
      if (journal) journal.identityCarry = { ...counts };
      return handle;
    },
  };
  return handle;
}

module.exports = {
  BRAIN_IDENTITY_KV_KEY,
  CTM_IDENTITY_FILE_NAME,
  CTM_IDENTITY_TABLE,
  KV_TABLE,
  beginCarry,
  brainFingerprint,
  brainHostLocator,
  ctmFingerprint,
  ctmHostLocator,
  formatIdentityCarry,
  identityDisagreementRefusal,
  instanceIdOfFile,
  instanceIdOfRows,
  readIdentityRows,
  hostFingerprint,
  hostLocator,
  identityNames,
  observeIdentityPlacement,
  planIdentityCarry,
  realPathDeep,
  realPathDir,
  restampIdentityJsonText,
  stampDatabaseRows,
  stampGithubProfiles,
  stampIdentityFiles,
  verifyRulesFor,
};

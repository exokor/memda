'use strict';

// Identity assertion. After the staged home is PROMOTED to its final path, this READS the
// four stored fingerprints back off disk and RECOMPUTES the boot's two formulas for the data dir the
// install now lives at. It reuses nothing from the identity carry: not its plan, not its counts, not its
// formula functions -- the carry hashing the wrong path (for example the stage directory) must not be
// able to make this check agree with it. The formulas below are re-implemented from
// packages/shared/host-identity.js `computeHostFingerprint` and its two callers; the parity test
// (tests/cutover-identity-assert.test.js) compares them with the real implementations.
//
//   brain   sha256(`${hostname}::${realpath(dataDir)}/${brainDbName}`)[0..24]   (no port; realpath)
//   ctm     sha256(`${hostname}:${port}:${dataDir as spelled}`)[0..24]
//
// The installer is published alone: this module requires nothing from the tools tree.
//
// NEVER returns or logs a fingerprint VALUE: a check is a store name, a boolean and a reason.

const crypto = require('node:crypto');
const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const BRAIN_IDENTITY_KV_KEY = 'brain_instance_identity';
const CTM_IDENTITY_FILE_NAME = 'instance-id.json';
// The databases that may hold CTM's `instance_identity` row (the carry re-stamps it wherever it is).
const CTM_IDENTITY_DBS = ['core.db', 'task-manager.db'];

// The stored-fingerprint sites this module checks. The parity test requires this list to equal the four
// the boot compares, as named in the header of packages/installer/lib/migrate/identity-carry.js: a site added
// to the boot and to that header but not here fails the test instead of passing silently.
const STORED_FINGERPRINT_SITES = Object.freeze([
  Object.freeze({ store: 'brain-file', label: 'brain identity file' }),
  Object.freeze({ store: 'brain-kv', label: 'brain kv row' }),
  Object.freeze({ store: 'ctm-file', label: 'CTM identity file' }),
  Object.freeze({ store: 'ctm-row', label: 'CTM identity row' }),
]);

const token = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);

function realpathOrSpelled(dir, fs) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir; // expected: the boot's own fallback (_realPathDir) for a directory that does not exist
  }
}

function brainLive({ dataDir, hostname, brainDbName, fs }) {
  const realDir = realpathOrSpelled(dataDir, fs);
  return { realDir, fingerprint: token(`${hostname}::${path.join(realDir, brainDbName)}`) };
}

const ctmLive = ({ dataDir, hostname, port }) => token(`${hostname}:${port}:${dataDir}`);

function readJsonFile(file, fs) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { absent: true };
    return { error: `unreadable (${(error && error.code) || 'read failed'})` };
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: 'not valid JSON' }; // REPORT: surfaced as a failed check by the caller
  }
}

function fileCheck(store, file, expected, fs) {
  const read = readJsonFile(file, fs);
  if (read.absent) return { store, ok: true, reason: 'absent: no identity file to compare (the boot bootstraps one)' };
  if (read.error) return { store, ok: false, reason: read.error };
  const stored = read.value && typeof read.value.hostFingerprint === 'string' ? read.value.hostFingerprint : '';
  // The boot accepts an EMPTY stored fingerprint (packages/shared/host-identity.js `fingerprintMatchesHost`: `!value`)
  // and stamps it itself, so "nothing stored" is reported as such, not as a mismatch.
  if (!stored) return { store, ok: true, reason: 'absent: no stored fingerprint (the boot stamps it)' };
  return stored === expected ? { store, ok: true } : { store, ok: false, reason: 'stored fingerprint does not match the final data dir' };
}

function withReadOnlyDb(file, fs, fn) {
  if (!fs.existsSync(file)) return { absent: true };
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (error) {
    return { error: `unreadable (${(error && error.code) || 'open failed'})` };
  }
  try {
    return { value: fn(db) };
  } catch (error) {
    return { error: `query failed (${(error && error.code) || 'error'})` };
  } finally {
    try { db.close(); } catch { /* expected: closing a connection this check already finished with */ }
  }
}

const hasTable = (db, table) => Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table));

function brainKvCheck({ dataDir, brainDbName, brain, identityFileName, fs }) {
  const read = withReadOnlyDb(path.join(dataDir, brainDbName), fs, (db) => {
    if (!hasTable(db, 'kv_store')) return null;
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(BRAIN_IDENTITY_KV_KEY);
    return row && typeof row.value === 'string' ? row.value : null;
  });
  if (read.absent) return { store: 'brain-kv', ok: true, reason: 'absent: no brain database' };
  if (read.error) return { store: 'brain-kv', ok: false, reason: read.error };
  if (read.value === null) return { store: 'brain-kv', ok: true, reason: 'absent: no identity row' };
  let parsed;
  try {
    parsed = JSON.parse(read.value);
  } catch {
    return { store: 'brain-kv', ok: false, reason: 'row is not valid JSON' }; // REPORT: a failed check
  }
  if (parsed && typeof parsed === 'object' && !parsed.hostFingerprint) {
    return { store: 'brain-kv', ok: true, reason: 'absent: no stored fingerprint (the boot stamps it)' };
  }
  if (!parsed || parsed.hostFingerprint !== brain.fingerprint) {
    return { store: 'brain-kv', ok: false, reason: 'stored fingerprint does not match the final data dir' };
  }
  if (parsed.identityFilePath !== path.join(brain.realDir, identityFileName)) {
    return { store: 'brain-kv', ok: false, reason: 'identityFilePath does not name the final data dir' };
  }
  return { store: 'brain-kv', ok: true };
}

function ctmRowCheck({ dataDir, expected, fs }) {
  let seen = 0;
  let wrong = 0;
  for (const name of CTM_IDENTITY_DBS) {
    const read = withReadOnlyDb(path.join(dataDir, name), fs, (db) => {
      if (!hasTable(db, 'instance_identity')) return [];
      return db.prepare('SELECT host_fingerprint FROM instance_identity').all().map((r) => r.host_fingerprint);
    });
    if (read.absent) continue;
    if (read.error) return { store: 'ctm-row', ok: false, reason: `${name}: ${read.error}` };
    const stored = read.value.filter((value) => typeof value === 'string' && value.trim() !== ''); // empty = boot stamps it
    seen += stored.length;
    wrong += stored.filter((value) => value !== expected).length;
  }
  if (!seen) return { store: 'ctm-row', ok: true, reason: 'absent: no instance_identity row' };
  return wrong ? { store: 'ctm-row', ok: false, reason: `${wrong} of ${seen} row(s) do not match the final data dir` } : { store: 'ctm-row', ok: true };
}

/**
 * Recompute the boot's formulas for `dataDir` and compare with every stored value. Reads bytes; reuses
 * nothing from the carry's plan.
 *
 * @param {{ dataDir: string, port: number|string, hostname?: string, brainDbName: string,
 *   brainIdentityFileName?: string, fs?: object }} options
 *   `dataDir` is the data dir the install runs from, AS SPELLED (CTM hashes it so; the brain realpaths it).
 *   An unresolvable `port` makes the two CTM checks FAIL with that reason: nothing was stamped for them,
 *   so the run is not "ok" -- it is not silently skipped.
 * @returns {{ ok: boolean, checks: Array<{ store: 'brain-file'|'brain-kv'|'ctm-file'|'ctm-row', ok: boolean, reason?: string }> }}
 */
function assertIdentityForDataDir({
  dataDir, port, hostname = os.hostname(), brainDbName, brainIdentityFileName, fs = nodeFs,
} = {}) {
  if (!dataDir || !brainDbName) throw new TypeError('assertIdentityForDataDir: dataDir and brainDbName are required');
  const identityFileName = brainIdentityFileName || brainDbName.replace(/\.db$/, '-identity.json');
  const brain = brainLive({ dataDir, hostname, brainDbName, fs });
  const portToken = port === undefined || port === null ? '' : String(port).trim();
  const portOk = Number.isInteger(Number(portToken)) && Number(portToken) > 0;

  const checks = [
    fileCheck('brain-file', path.join(dataDir, identityFileName), brain.fingerprint, fs),
    brainKvCheck({ dataDir, brainDbName, brain, identityFileName, fs }),
  ];
  if (portOk) {
    const expected = ctmLive({ dataDir, hostname, port: portToken });
    checks.push(fileCheck('ctm-file', path.join(dataDir, CTM_IDENTITY_FILE_NAME), expected, fs));
    checks.push(ctmRowCheck({ dataDir, expected, fs }));
  } else {
    checks.push({ store: 'ctm-file', ok: false, reason: 'port unresolved: the CTM fingerprint cannot be recomputed' });
    checks.push({ store: 'ctm-row', ok: false, reason: 'port unresolved: the CTM fingerprint cannot be recomputed' });
  }
  return { ok: checks.every((c) => c.ok), checks };
}

/** One line naming only stores and reasons (never a value), for the refusal and the journal. */
function describeIdentityFailure(report) {
  return report.checks.filter((c) => !c.ok).map((c) => `${c.store}: ${c.reason}`).join('; ');
}

module.exports = { assertIdentityForDataDir, describeIdentityFailure, STORED_FINGERPRINT_SITES, CTM_IDENTITY_FILE_NAME };

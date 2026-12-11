'use strict';

// The agent's canonical config (`agent.js` CONFIG_PATH: `<memda>/memda-config.json`) is not a
// SQLite file, so the brain backup never covered it -- a lost or corrupted config had no backup
// at all. lib/config-backup.js pairs a `.config.json` snapshot with each
// `memda-brain-<ts>-<label>.db` backup; this file proves the snapshot copy, its mode, the
// packaged-install symlink case, the absent/failed paths and the paired removal.
//
// Unit tier: node builtins + lib/config-backup.js only -- no brain DB, no child process, no port.
// Every fixture lives under os.tmpdir(); the real `<memda>/memda-config.json` is never read or
// written (the config path is injected through the module's own `_setConfigPathForTests` seam).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const configBackup = require('../lib/config-backup');
const brainBackupTemps = require('../lib/brain-backup-temps');

const scratchDirs = [];

/** A fresh temp dir per fixture, removed when the file finishes. */
function freshDir(prefix = 'memda-config-backup-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

/** Collect console.warn lines for the duration of one call. */
function captureWarns() {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  return { lines, restore: () => { console.warn = original; } };
}

/** A config file with known bytes; returns its path. */
function writeConfig(dir, contents = '{"owner":{"name":"Test"},"shadow":{}}\n') {
  const configPath = path.join(dir, 'memda-config.json');
  fs.writeFileSync(configPath, contents);
  return configPath;
}

afterEach(() => {
  configBackup._setConfigPathForTests(null);
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('a regular config is snapshotted byte-identical, mode 0o600, as <backupName>.config.json', () => {
  const bytes = Buffer.from('{"owner":{"name":"Test"},"shadow":{}}\n');
  const configPath = writeConfig(freshDir(), bytes);
  configBackup._setConfigPathForTests(configPath);
  const backupDir = freshDir();
  const backupName = 'memda-brain-2026-11-05T12-00-00-000Z-t.db';

  const result = configBackup.snapshotAgentConfig(backupDir, backupName);

  assert.deepEqual(result, { snapshotted: true, name: `${backupName}.config.json` });
  const snapshotPath = path.join(backupDir, `${backupName}.config.json`);
  assert.deepEqual(fs.readFileSync(snapshotPath), bytes, 'the snapshot holds the config bytes exactly');
  assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o600, 'the snapshot is owner-only');
  assert.deepEqual(fs.readdirSync(backupDir), [`${backupName}.config.json`], 'no temp file is stranded');
});

test('a symlinked config (the packaged-install alias) is copied through to a regular file', () => {
  const stateDir = path.join(freshDir(), '.state', 'config');
  fs.mkdirSync(stateDir, { recursive: true });
  const target = path.join(stateDir, 'memda-config.json');
  fs.writeFileSync(target, '{"owner":{"name":"Packaged"}}\n');
  const alias = path.join(freshDir(), 'memda-config.json');
  fs.symlinkSync(target, alias);
  configBackup._setConfigPathForTests(alias);
  const backupDir = freshDir();
  const backupName = 'memda-brain-2026-11-05T12-00-01-000Z-t.db';

  const result = configBackup.snapshotAgentConfig(backupDir, backupName);

  assert.equal(result.snapshotted, true);
  const snapshotPath = path.join(backupDir, `${backupName}.config.json`);
  assert.equal(fs.lstatSync(snapshotPath).isSymbolicLink(), false, 'the snapshot is a regular file, not a second alias');
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), '{"owner":{"name":"Packaged"}}\n', "the target's bytes were copied");
  // Proof it is a copy and not another alias: removing the alias leaves the snapshot readable.
  fs.unlinkSync(alias);
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), '{"owner":{"name":"Packaged"}}\n');
});

test('an absent config snapshots nothing, reports reason "absent" and warns nothing', () => {
  configBackup._setConfigPathForTests(path.join(freshDir(), 'no-such-config', 'memda-config.json'));
  const backupDir = freshDir();
  const warns = captureWarns();
  let result;
  try {
    result = configBackup.snapshotAgentConfig(backupDir, 'memda-brain-2026-11-05T12-00-02-000Z-t.db');
  } finally {
    warns.restore();
  }

  assert.deepEqual(result, { snapshotted: false, reason: 'absent' });
  assert.deepEqual(fs.readdirSync(backupDir), [], 'nothing was written beside the DB backup');
  assert.deepEqual(warns.lines, [], 'an absent config is not an error');
});

test('a failing copy reports reason "error", never throws, and warns exactly once with the code only', () => {
  const configPath = writeConfig(freshDir());
  configBackup._setConfigPathForTests(configPath);
  const backupName = 'memda-brain-2026-11-05T12-00-03-000Z-t.db';

  // (1) the backup dir is a regular file: the temp write fails with ENOTDIR.
  const notADir = path.join(freshDir(), 'backups-are-files-here');
  fs.writeFileSync(notADir, 'not a directory');
  let warns = captureWarns();
  let result;
  try {
    result = configBackup.snapshotAgentConfig(notADir, backupName);
  } finally {
    warns.restore();
  }
  assert.deepEqual(result, { snapshotted: false, reason: 'error' });
  assert.deepEqual(warns.lines, ['[backup] agent config snapshot failed: ENOTDIR'], 'one line, code only, no path');
  assert.equal(warns.lines[0].includes(notADir), false, 'the warn never names a path');

  // (2) the config path is a directory: the read fails with EISDIR.
  const configDir = freshDir();
  configBackup._setConfigPathForTests(configDir);
  const backupDir = freshDir();
  warns = captureWarns();
  try {
    result = configBackup.snapshotAgentConfig(backupDir, backupName);
  } finally {
    warns.restore();
  }
  assert.deepEqual(result, { snapshotted: false, reason: 'error' });
  assert.deepEqual(warns.lines, ['[backup] agent config snapshot failed: EISDIR']);
  assert.equal(warns.lines[0].includes(configDir), false, 'the warn never names a path');
  assert.deepEqual(fs.readdirSync(backupDir), [], 'a failed copy strands no temp file');
});

test('removeConfigSnapshot unlinks the pair; a missing snapshot is fine and neither case warns', () => {
  configBackup._setConfigPathForTests(writeConfig(freshDir()));
  const backupDir = freshDir();
  const backupName = 'memda-brain-2026-11-05T12-00-04-000Z-t.db';
  configBackup.snapshotAgentConfig(backupDir, backupName);
  const snapshotPath = path.join(backupDir, `${backupName}.config.json`);
  assert.equal(fs.existsSync(snapshotPath), true, 'fixture sanity: the snapshot exists');

  const warns = captureWarns();
  try {
    assert.equal(configBackup.removeConfigSnapshot(backupDir, backupName), true, 'the pair was removed');
    assert.equal(fs.existsSync(snapshotPath), false);
    assert.equal(configBackup.removeConfigSnapshot(backupDir, backupName), false, 'a second removal is a no-op');
    assert.equal(configBackup.removeConfigSnapshot(freshDir(), backupName), false, 'a never-written snapshot is a no-op');
  } finally {
    warns.restore();
  }
  assert.deepEqual(warns.lines, []);
});

test('removeConfigSnapshot reports a real unlink failure with a warn and never throws', () => {
  const notADir = path.join(freshDir(), 'backups-are-files-here');
  fs.writeFileSync(notADir, 'not a directory');
  const warns = captureWarns();
  let result;
  try {
    result = configBackup.removeConfigSnapshot(notADir, 'memda-brain-2026-11-05T12-00-05-000Z-t.db');
  } finally {
    warns.restore();
  }

  assert.equal(result, false);
  assert.deepEqual(warns.lines, ['[backup] agent config snapshot removal failed: ENOTDIR']);
});

// ---------------------------------------------------------------------------------------------
// The config temp and the stale-temp sweep share one process-global claim registry.
//
// The widened `STALE_BACKUP_TEMP_RE` (lib/brain-backup-temps.js) now matches the config temp
// spelling `.memda-config-<backupName>.config.json.<pid>.tmp` that snapshotAgentConfig writes, so a
// same-process sweep fired between writeFileSync and renameSync could unlink the live temp. The
// contract pinned here is the markInFlight/clearInFlight pair — no brain.js, no DB.

/** The exact temp spelling snapshotAgentConfig writes, claimed by this process. */
function configTempName(backupName) {
  return `.memda-config-${backupName}.config.json.${process.pid}.tmp`;
}

test('sweepStaleBackupTemps spares an in-flight config temp, then reclaims it once released', () => {
  const backupDir = freshDir();
  const backupName = 'memda-brain-2026-11-05T12-00-06-000Z-t.db';
  const tmpPath = path.join(backupDir, configTempName(backupName));
  fs.writeFileSync(tmpPath, '{}');

  brainBackupTemps.markInFlight(tmpPath);
  try {
    assert.equal(brainBackupTemps.sweepStaleBackupTemps(backupDir), 0, 'a marked temp is never swept');
    assert.equal(fs.existsSync(tmpPath), true, 'the in-flight temp survives the sweep');
  } finally {
    brainBackupTemps.clearInFlight(tmpPath);
  }

  assert.equal(brainBackupTemps.sweepStaleBackupTemps(backupDir), 1, 'after clearInFlight the next sweep reclaims it');
  assert.equal(fs.existsSync(tmpPath), false);
});

test('sweepStaleBackupTemps reclaims an unmarked config temp carrying this process pid', () => {
  const backupDir = freshDir();
  const backupName = 'memda-brain-2026-11-05T12-00-07-000Z-t.db';
  const tmpPath = path.join(backupDir, configTempName(backupName));
  fs.writeFileSync(tmpPath, '{}');

  assert.equal(brainBackupTemps.sweepStaleBackupTemps(backupDir), 1, 'an unmarked same-pid temp is reclaimed');
  assert.equal(fs.existsSync(tmpPath), false);
});

test('snapshotAgentConfig releases its claim so the temp name is reclaimable afterwards', () => {
  configBackup._setConfigPathForTests(writeConfig(freshDir()));
  const backupDir = freshDir();
  const backupName = 'memda-brain-2026-11-05T12-00-08-000Z-t.db';
  assert.deepEqual(configBackup.snapshotAgentConfig(backupDir, backupName), {
    snapshotted: true, name: `${backupName}.config.json`,
  });

  // Re-create a same-name temp: if the successful snapshot had leaked its claim, this file would
  // be skipped forever. The `finally` must have released it.
  const tmpPath = path.join(backupDir, configTempName(backupName));
  fs.writeFileSync(tmpPath, '{}');
  assert.equal(brainBackupTemps.sweepStaleBackupTemps(backupDir), 1, 'no claim is left behind by a successful snapshot');
  assert.equal(fs.existsSync(tmpPath), false);
});

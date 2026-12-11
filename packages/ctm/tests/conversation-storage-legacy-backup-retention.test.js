'use strict';
// (oss migration backup floor): the automatic migration's retire pass must not unlink legacy
// CTM/brain backups on its own boot. bin/conversation-storage-legacy-backup-retention.js owns the
// floor: the run records the candidates it found (path + bytes) and a LATER boot -- at least
// ROLLBACK_RETENTION_MS past that run's completion, the same retention the run's own rollback
// copies use -- expires exactly the journaled ones. This file exercises that module directly
// against synthetic fixtures; tests-integration/conversation-storage-auto-migration.test.js
// asserts the same property through the real service, and that a custom backup root outside the
// owning data tree is never scanned.
//
// Fixture ids are invented; everything here is exported to a public repo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const retention = require('../bin/conversation-storage-legacy-backup-retention');
const { ROLLBACK_RETENTION_MS } = require('../bin/conversation-storage-rollback-retention');

const DAY_MS = 24 * 60 * 60 * 1000;

// Guard: never touch a real data home. Every fixture root must live under os.tmpdir().
function openFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = fs.realpathSync.native(os.tmpdir());
  const target = fs.realpathSync.native(dir);
  assert.ok(target === real || target.startsWith(real + path.sep),
    `fixture root ${target} must live under os.tmpdir() (${real})`);
  return dir;
}

// The module prints one count line per pass to stderr; capture and restore around each test.
function captureStderr(t) {
  const lines = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { lines.push(String(chunk)); return original(chunk, ...rest); };
  t.after(() => { process.stderr.write = original; });
  return lines;
}

function countLines(lines) {
  return lines.filter((line) => line.includes('legacy_backups kept=')).map((line) => line.trimEnd());
}

// A live CTM + Memda tree whose legacy backups sit in the CTM database's OWN backup directory, so
// they are inside the owning data tree and therefore real candidates.
function plantBackups(root) {
  const ctmDir = path.join(root, 'ctm');
  const legacyDir = path.join(ctmDir, 'backups');
  fs.mkdirSync(legacyDir, { recursive: true });
  const liveCtm = path.join(ctmDir, 'task-manager.db');
  const liveMemda = path.join(root, 'memda', 'memda-brain.db');
  const files = {
    ctm: path.join(legacyDir, 'task-manager-2026-08-01.db'),
    core: path.join(legacyDir, 'core-2026-08-01.db.gz'),
    telemetry: path.join(legacyDir, 'telemetry-2026-08-01.db.gz'),
    unrelated: path.join(legacyDir, 'personal.db'),
  };
  fs.writeFileSync(files.ctm, 'OLD_CTM_CANARY');
  fs.writeFileSync(files.core, 'OLD_CORE_CANARY');
  fs.writeFileSync(files.telemetry, 'OLD_TELEMETRY_CANARY');
  fs.writeFileSync(files.unrelated, 'KEEP_ME');
  return {
    files,
    options: {
      legacyBackupDirs: { ctm: legacyDir },
      livePaths: new Set([liveCtm, liveMemda]),
    },
  };
}

// The journal the run leaves behind: the recorded candidates plus the completion stamp the floor is
// measured from.
function completedJournal(record, completedAtMs) {
  return {
    schemaVersion: 1,
    state: 'complete',
    phase: 'complete',
    completedAt: new Date(completedAtMs).toISOString(),
    retiredLegacyBackups: [],
    legacyBackups: record,
  };
}

test('the floor is the same retention the run\'s rollback copies use', () => {
  assert.equal(retention.ROLLBACK_RETENTION_MS, ROLLBACK_RETENTION_MS);
  assert.equal(retention.LEGACY_BACKUP_PATTERNS.ctm.test('task-manager-2026-08-01.db'), true);
  assert.equal(retention.LEGACY_BACKUP_PATTERNS.ctm.test('core-2026-08-01.db.gz'), true);
  assert.equal(retention.LEGACY_BACKUP_PATTERNS.memda.test('memda-brain-2026-08-01.db'), true);
  assert.equal(retention.LEGACY_BACKUP_PATTERNS.memda.test('personal.db'), false);
});

test('the run\'s pass records every candidate with its bytes and unlinks nothing', (t) => {
  const root = openFixture(t, 'legacy-backup-record-');
  const { files, options } = plantBackups(root);
  const lines = captureStderr(t);

  const record = retention.recordLegacyBackupCandidates(options);

  assert.deepEqual(record.pending.map((entry) => entry.path), [files.core, files.ctm, files.telemetry].sort());
  assert.deepEqual(record.pending.map((entry) => entry.bytes),
    [Buffer.byteLength('OLD_CORE_CANARY'), Buffer.byteLength('OLD_CTM_CANARY'), Buffer.byteLength('OLD_TELEMETRY_CANARY')]);
  assert.equal(record.keptCount, 3);
  assert.equal(record.keptBytes, Buffer.byteLength('OLD_CTM_CANARY') + Buffer.byteLength('OLD_CORE_CANARY') + Buffer.byteLength('OLD_TELEMETRY_CANARY'));
  for (const file of Object.values(files)) {
    assert.equal(fs.existsSync(file), true, `${path.basename(file)} must survive the run boot`);
  }
  assert.deepEqual(countLines(lines), [
    `[conversation-storage-migration] legacy_backups kept=3 deleted=0 bytes=${record.keptBytes}`,
  ]);
});

test('a boot before the floor keeps every journaled backup and counts them', (t) => {
  const root = openFixture(t, 'legacy-backup-floor-young-');
  const { files, options } = plantBackups(root);
  const record = retention.recordLegacyBackupCandidates(options);
  const completedAtMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const journal = completedJournal(record, completedAtMs);
  const journaledPaths = record.pending.map((entry) => entry.path);
  const lines = captureStderr(t);

  const swept = retention.sweepExpiredLegacyBackups({
    journal,
    now: completedAtMs + ROLLBACK_RETENTION_MS - DAY_MS,
  });

  assert.equal(swept.deletedCount, 0);
  assert.equal(swept.keptCount, 3);
  for (const file of Object.values(files)) assert.equal(fs.existsSync(file), true, path.basename(file));
  assert.deepEqual(journal.legacyBackups.pending.map((entry) => entry.path), journaledPaths);
  assert.deepEqual(journal.retiredLegacyBackups, []);
  assert.deepEqual(countLines(lines), [
    `[conversation-storage-migration] legacy_backups kept=3 deleted=0 bytes=${record.keptBytes}`,
  ]);
});

test('a boot past the floor retires exactly the journaled backups and counts them', (t) => {
  const root = openFixture(t, 'legacy-backup-floor-expired-');
  const { files, options } = plantBackups(root);
  const record = retention.recordLegacyBackupCandidates(options);
  const journaledBytes = record.keptBytes;
  const completedAtMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const journal = completedJournal(record, completedAtMs);
  const lines = captureStderr(t);

  const swept = retention.sweepExpiredLegacyBackups({
    journal,
    now: completedAtMs + ROLLBACK_RETENTION_MS + DAY_MS,
  });

  assert.equal(swept.deletedCount, 3);
  assert.equal(swept.keptCount, 0);
  assert.equal(swept.bytes, journaledBytes);
  assert.deepEqual(swept.retired, [files.core, files.ctm, files.telemetry].sort());
  for (const file of [files.ctm, files.core, files.telemetry]) assert.equal(fs.existsSync(file), false, path.basename(file));
  assert.equal(fs.readFileSync(files.unrelated, 'utf8'), 'KEEP_ME', 'an unrecorded file is never touched');
  assert.deepEqual(journal.legacyBackups.pending, []);
  assert.deepEqual(journal.retiredLegacyBackups, swept.retired, 'retiredLegacyBackups means "actually deleted"');
  assert.deepEqual(countLines(lines), [
    `[conversation-storage-migration] legacy_backups kept=0 deleted=3 bytes=${journaledBytes}`,
  ]);
});

test('a journaled backup replaced since the run (different size) is kept', (t) => {
  const root = openFixture(t, 'legacy-backup-floor-replaced-');
  const { files, options } = plantBackups(root);
  const record = retention.recordLegacyBackupCandidates(options);
  const journaledBytes = record.keptBytes;
  const completedAtMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const journal = completedJournal(record, completedAtMs);
  // The name was reused by a newer backup: same path, different bytes. It is not the file the run
  // journaled, so it is not this pass's to delete.
  const replacement = 'A_NEWER_BACKUP_OF_A_DIFFERENT_SIZE';
  fs.writeFileSync(files.ctm, replacement);
  const lines = captureStderr(t);

  const swept = retention.sweepExpiredLegacyBackups({ journal, now: completedAtMs + ROLLBACK_RETENTION_MS + DAY_MS });

  assert.equal(fs.existsSync(files.ctm), true);
  assert.equal(swept.deletedCount, 2);
  assert.equal(swept.keptCount, 1);
  assert.deepEqual(journal.legacyBackups.pending.map((entry) => entry.path), [files.ctm]);
  assert.deepEqual(journal.retiredLegacyBackups, [files.core, files.telemetry].sort());
  assert.equal(countLines(lines)[0], '[conversation-storage-migration] legacy_backups kept=1 deleted=2'
    + ` bytes=${journaledBytes - Buffer.byteLength('OLD_CTM_CANARY') + replacement.length}`);
});

test('an old-shape journal (no legacyBackups record) deletes nothing that appeared later', (t) => {
  const root = openFixture(t, 'legacy-backup-floor-old-shape-');
  const { files, options } = plantBackups(root);
  retention.recordLegacyBackupCandidates(options);
  const completedAtMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  // A journal written by a build that predates this record: it retired the files it knew about, has
  // no candidate list, and the three files below appeared AFTER it completed.
  const journal = {
    schemaVersion: 1,
    state: 'complete',
    phase: 'complete',
    completedAt: new Date(completedAtMs).toISOString(),
    retiredLegacyBackups: [path.join(root, 'ctm', 'backups', 'task-manager-2026-07-01.db')],
  };
  const lines = captureStderr(t);

  const swept = retention.sweepExpiredLegacyBackups({ journal, now: completedAtMs + (30 * DAY_MS) });

  assert.equal(swept, null);
  assert.deepEqual(countLines(lines), []);
  for (const file of [files.ctm, files.core, files.telemetry]) assert.equal(fs.existsSync(file), true, path.basename(file));
  assert.deepEqual(journal.retiredLegacyBackups, [path.join(root, 'ctm', 'backups', 'task-manager-2026-07-01.db')]);
});

test('a candidate that cannot be removed stays journaled and is reported', (t) => {
  const root = openFixture(t, 'legacy-backup-floor-denied-');
  const { files, options } = plantBackups(root);
  const record = retention.recordLegacyBackupCandidates(options);
  const completedAtMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const journal = completedJournal(record, completedAtMs);
  const journaledPaths = record.pending.map((entry) => entry.path);
  const lines = captureStderr(t);

  const swept = retention.sweepExpiredLegacyBackups({
    journal,
    now: completedAtMs + ROLLBACK_RETENTION_MS + DAY_MS,
    removeFile() {
      const error = new Error('injected cleanup denial');
      error.code = 'EACCES';
      throw error;
    },
  });

  assert.equal(swept.deletedCount, 0);
  assert.equal(swept.keptCount, 3);
  assert.deepEqual(journal.legacyBackups.pending.map((entry) => entry.path), journaledPaths);
  assert.deepEqual(journal.retiredLegacyBackups, []);
  assert.equal(lines.some((line) => line.includes('legacy_backup_sweep_EACCES')), true);
  for (const file of [files.ctm, files.core, files.telemetry]) assert.equal(fs.existsSync(file), true, path.basename(file));
});

test('a journaled candidate already gone counts as neither kept nor deleted', (t) => {
  const root = openFixture(t, 'legacy-backup-floor-vanished-');
  const { files, options } = plantBackups(root);
  const record = retention.recordLegacyBackupCandidates(options);
  const journaledBytes = record.keptBytes;
  const completedAtMs = Date.UTC(2026, 7, 1, 0, 0, 0);
  const journal = completedJournal(record, completedAtMs);
  fs.rmSync(files.core);
  const lines = captureStderr(t);

  const swept = retention.sweepExpiredLegacyBackups({ journal, now: completedAtMs + ROLLBACK_RETENTION_MS + DAY_MS });

  assert.equal(swept.keptCount, 0);
  assert.equal(swept.deletedCount, 2);
  assert.deepEqual(countLines(lines)[0], '[conversation-storage-migration] legacy_backups kept=0 deleted=2'
    + ` bytes=${journaledBytes - Buffer.byteLength('OLD_CORE_CANARY')}`);
});

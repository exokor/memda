'use strict';

// Unit tests for lib/update-failed-fold.js, which server.js's apiUpdatesApply markApplyFailed
// uses to fold create-memda's <installRoot>/update-failed.json into the applyError surfaced
// to the UI.
//
// NOTE: no pre-existing test covered markApplyFailed/apply-state directly (server.js is a
// monolith with no module.exports for its API handlers — grepped tests/ and the whole repo for
// markApplyFailed/applyStatus/apiUpdatesApply and found nothing to extend). This test targets
// the new, genuinely-unit-testable helper module instead; the deviation is deliberate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  updateFailedPath,
  readFreshUpdateFailedRecord,
  foldUpdateFailedIntoApplyError,
} = require('../lib/update-failed-fold');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-update-failed-fold-'));
}

function writeRecord(root, overrides = {}) {
  fs.writeFileSync(updateFailedPath(root), JSON.stringify({
    step: 'npm_install',
    reason: 'better-sqlite3 rebuild failed',
    remediation: 'cd /x/memda && npm rebuild better-sqlite3',
    at: new Date().toISOString(),
    version: '1.2.3',
    ...overrides,
  }, null, 2));
}

test('readFreshUpdateFailedRecord: no file present -> null', async () => {
  const root = tmpDir();
  try {
    const pending = readFreshUpdateFailedRecord(root);
    assert.equal(typeof pending?.then, 'function', 'main-thread file reads must expose an async contract');
    assert.equal(await pending, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readFreshUpdateFailedRecord: fresh record within window -> parsed record', async () => {
  const root = tmpDir();
  try {
    writeRecord(root);
    const record = await readFreshUpdateFailedRecord(root, { freshWithinMs: 30 * 60 * 1000 });
    assert.ok(record);
    assert.equal(record.step, 'npm_install');
    assert.equal(record.reason, 'better-sqlite3 rebuild failed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readFreshUpdateFailedRecord: stale record outside window -> null', async () => {
  const root = tmpDir();
  try {
    const staleAt = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h ago
    writeRecord(root, { at: staleAt });
    const record = await readFreshUpdateFailedRecord(root, { freshWithinMs: 30 * 60 * 1000 });
    assert.equal(record, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readFreshUpdateFailedRecord: malformed JSON -> null, never throws', async () => {
  const root = tmpDir();
  try {
    fs.writeFileSync(updateFailedPath(root), '{ not json');
    assert.equal(await readFreshUpdateFailedRecord(root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('foldUpdateFailedIntoApplyError: folds step/reason/remediation into the base error', async () => {
  const root = tmpDir();
  try {
    writeRecord(root);
    const pending = foldUpdateFailedIntoApplyError(root, 'updater exited with code 1');
    assert.equal(typeof pending?.then, 'function', 'failure folding must not hide a synchronous read');
    const folded = await pending;
    assert.match(folded, /updater exited with code 1/);
    assert.match(folded, /step=npm_install/);
    assert.match(folded, /better-sqlite3 rebuild failed/);
    assert.match(folded, /try: cd \/x\/memda && npm rebuild better-sqlite3/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('foldUpdateFailedIntoApplyError: no fresh record -> returns baseError unchanged', async () => {
  const root = tmpDir();
  try {
    const base = 'updater exited with code 1';
    assert.equal(await foldUpdateFailedIntoApplyError(root, base), base);

    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    writeRecord(root, { at: staleAt });
    assert.equal(await foldUpdateFailedIntoApplyError(root, base, { freshWithinMs: 30 * 60 * 1000 }), base);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

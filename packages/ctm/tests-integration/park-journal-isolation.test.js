'use strict';

// The park journal
// (lib/park-journal.js appendParkRecord) defaults to the user's REAL
// ~/.memda/logs/ctm-park-journal.jsonl when no path override is given. A test that imports
// this module and forgets an explicit filePath/journalPath (or CTM_PARK_JOURNAL_PATH env
// override) silently writes into that live file every run -- exactly what
// tests/session-reclaim-safety.test.js's case did before this fix.
//
// This meta-test asserts the fix two ways:
// (a) running tests/session-reclaim-safety.test.js as a real child `node --test` process with
//     CTM_PARK_JOURNAL_PATH pointed at a tmp file leaves the REAL journal file byte-identical
//     (size + mtime unchanged; skipped gracefully if the real file does not exist on this
//     machine).
// (b) every test file that requires lib/park-journal.js carries its own escape hatch --
//     `filePath`, `journalPath`, or `CTM_PARK_JOURNAL_PATH` -- so a new test cannot reintroduce
//     the same silent-write regression.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const REAL_JOURNAL_PATH = path.join(os.homedir(), '.memda', 'logs', 'ctm-park-journal.jsonl');

function statOrNull(filePath) {
  try { return fs.statSync(filePath); } catch { return null; }
}

test('running session-reclaim-safety.test.js under CTM_PARK_JOURNAL_PATH leaves the real journal untouched', () => {
  const before = statOrNull(REAL_JOURNAL_PATH);
  if (!before) {
    // Nothing to prove a regression against on a machine that has never written this file --
    // skip rather than fabricate a pass.
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-journal-isolation-'));
  const tmpJournalPath = path.join(tmpDir, 'ctm-park-journal.jsonl');
  try {
    // This meta-test itself runs under `node --test`, which stamps NODE_TEST_CONTEXT on its
    // own process env. Node's test runner treats an inherited NODE_TEST_CONTEXT as "a nested
    // `node --test` invocation" and silently no-ops the child run() entirely (a
    // "run() is being called recursively... skipping running files" warning, exit 0, empty
    // stdout) -- so this MUST be stripped or the child below never actually executes
    // session-reclaim-safety.test.js and the assertions below would pass for nothing.
    const childEnv = { ...process.env, CTM_PARK_JOURNAL_PATH: tmpJournalPath };
    delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      '--require', './tests/env-guard.js',
      '--test',
      '--test-force-exit',
      // The file moved tiers (tests/ -> tests-integration/); this spawn path must follow.
      'tests-integration/session-reclaim-safety.test.js',
    ], {
      cwd: ROOT,
      env: childEnv,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `session-reclaim-safety.test.js failed under isolation:\n${result.stdout}\n${result.stderr}`);
    // Guard against the child being silently no-op'd (see the NODE_TEST_CONTEXT comment
    // above): a real run reports its pass count, so an empty/short stdout means nothing
    // actually ran and the size/mtime assertions below would be proving nothing.
    assert.match(result.stdout, /AC-3e/, 'child did not actually run session-reclaim-safety.test.js (stdout empty)');
    assert.match(result.stdout, /\bpass 7\b/, 'child did not report all 7 tests passing');

    const after = statOrNull(REAL_JOURNAL_PATH);
    assert.ok(after, 'real journal must still exist (this test never deletes it)');
    assert.equal(after.size, before.size, 'real journal byte size changed -- a test wrote to it');
    assert.equal(after.mtimeMs, before.mtimeMs, 'real journal mtime changed -- a test wrote to it');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('every test requiring lib/park-journal carries its own isolation override', () => {
  const testDir = path.join(ROOT, 'tests');
  const offenders = [];
  for (const name of fs.readdirSync(testDir)) {
    if (!name.endsWith('.js')) continue;
    const filePath = path.join(testDir, name);
    const content = fs.readFileSync(filePath, 'utf8');
    if (!/require\(['"]\.\.\/lib\/park-journal['"]\)/.test(content)) continue;
    const hasOverride = /journalPath/.test(content)
      || /filePath/.test(content)
      || /CTM_PARK_JOURNAL_PATH/.test(content);
    if (!hasOverride) offenders.push(name);
  }
  assert.deepEqual(offenders, [], `test file(s) require lib/park-journal without an isolation override: ${offenders.join(', ')}`);
});

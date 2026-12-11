'use strict';
// Codex session-store size must be
// computed from a fixture directory tree — never from the real ~/.codex/. Every test here builds
// its own temp tree under os.tmpdir() and removes it in after().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  computeCodexSessionStoreStats,
  codexSessionIdFromRolloutPath,
} = require('../lib/codex-session-store-stats');

function makeFile(fullPath, sizeBytes) {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, Buffer.alloc(sizeBytes, 'x'));
}

let tmpHome;

test.before(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-store-stats-'));
});

test.after(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('codexSessionIdFromRolloutPath extracts the UUID from a rollout filename', () => {
  const id = codexSessionIdFromRolloutPath(
    '/x/2026/08/10/rollout-2026-08-10T12-00-00-5e55bb95-5e55-438c-8a2f-9d74ff8c570b.jsonl',
  );
  assert.equal(id, '5e55bb95-5e55-438c-8a2f-9d74ff8c570b');
});

test('codexSessionIdFromRolloutPath returns empty string for a non-rollout filename', () => {
  assert.equal(codexSessionIdFromRolloutPath('/x/notes.txt'), '');
});

test('computes total bytes, file count, and largest files on a fixture tree', async () => {
  const home = path.join(tmpHome, 'basic');
  const sessions = path.join(home, '.codex', 'sessions');
  const uuidA = '11111111-1111-4111-8111-111111111111';
  const uuidB = '22222222-2222-4222-8222-222222222222';
  const uuidC = '33333333-3333-4333-8333-333333333333';
  makeFile(path.join(sessions, '2026', '08', '10', `rollout-2026-08-10T09-00-00-${uuidA}.jsonl`), 1000);
  makeFile(path.join(sessions, '2026', '08', '09', `rollout-2026-08-09T09-00-00-${uuidB}.jsonl`), 5000);
  makeFile(path.join(sessions, '2026', '08', '08', `rollout-2026-08-08T09-00-00-${uuidC}.jsonl`), 200);

  const stats = await computeCodexSessionStoreStats({ homeDir: home, topN: 2 });

  assert.equal(stats.ok, true);
  assert.equal(stats.fileCount, 3);
  assert.equal(stats.totalBytes, 1000 + 5000 + 200);
  assert.equal(stats.largestFiles.length, 2, 'topN caps the returned list');
  assert.equal(stats.largestFiles[0].sizeBytes, 5000);
  assert.equal(stats.largestFiles[0].sessionId, uuidB);
  assert.equal(stats.largestFiles[1].sizeBytes, 1000);
});

test('includes archived_sessions alongside sessions', async () => {
  const home = path.join(tmpHome, 'archived');
  const uuidA = '44444444-4444-4444-8444-444444444444';
  const uuidB = '55555555-5555-4555-8555-555555555555';
  makeFile(path.join(home, '.codex', 'sessions', '2026', '08', '10', `rollout-2026-08-10T09-00-00-${uuidA}.jsonl`), 300);
  makeFile(path.join(home, '.codex', 'archived_sessions', '2026', '08', '01', `rollout-2026-08-01T09-00-00-${uuidB}.jsonl`), 400);

  const stats = await computeCodexSessionStoreStats({ homeDir: home });
  assert.equal(stats.fileCount, 2);
  assert.equal(stats.totalBytes, 700);
  assert.equal(stats.roots.length, 2);
});

test('returns a zeroed, ok:true result when no session roots exist yet', async () => {
  const home = path.join(tmpHome, 'empty-home-never-run-codex');
  fs.mkdirSync(home, { recursive: true });
  const stats = await computeCodexSessionStoreStats({ homeDir: home });
  assert.equal(stats.ok, true);
  assert.equal(stats.fileCount, 0);
  assert.equal(stats.totalBytes, 0);
  assert.deepEqual(stats.largestFiles, []);
});

test('the walk is off the main thread\'s hot path: yields via setImmediate, not a single sync pass', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-session-store-stats.js'), 'utf8');
  assert.match(source, /setImmediate/);
  assert.doesNotMatch(source, /\.readdirSync\s*\(|\.statSync\s*\(/);
});

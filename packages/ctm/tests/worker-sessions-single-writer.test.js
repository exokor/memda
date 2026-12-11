'use strict';

// source-contract lint, NOT a behavioral test (tests-integration/delegate-worker-identity-
// real-db.test.js exercises the real write). Greps the tree for the two prohibited shapes a
// future refactor could reintroduce:
//   1. a SQL write against worker_sessions (INSERT/UPDATE/DELETE) outside db.js -- the
//      table has exactly one writer, reached only through db.js's insertWorkerSession/
//      updateWorkerSession (called by lib/session-create/delegate-worker.js).
//   2. `agentRole: 'worker'` stamped onto a createSession/upsertSession call anywhere --
//      that shape is retired; worker identity lives in worker_sessions now, never in
//      agent_sessions.agent_role.
// A second writer, or a resurrection of the old agent_sessions shape, fails LOUDLY here
// instead of silently reopening the one-table/one-writer contract established above.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// Test hygiene: this file reads db.js's source text below (to grep for stray
// writers); requiring a real (lightweight) production module too proves this is a live
// contract, not just a stale text pattern -- db-domains.js is directly on-topic (it is
// what classifies worker_sessions' domain). Deliberately NOT `require('../db')` itself:
// that pulls in the heavy sqlite/native-binding module and reclassifies this file into
// the integration tier (tools/classify-test-tier.js's HEAVY_REQUIRE_RE), when this test
// never needs a live database.
const { TABLE_DOMAINS } = require('../lib/db-domains');

const REPO_ROOT = path.join(__dirname, '..');
const LOGICAL_CREATE_ENTRIES = ['lib/session-create/provider-process.js', 'lib/session-create/delegate-worker.js'];
const CREATE_MEMBERS = new Set(LOGICAL_CREATE_ENTRIES.flatMap(rel =>
  require('../lib/split-logical-source').splitSourceFiles(path.join(REPO_ROOT, rel))).map(file => path.resolve(file)));

// Directories whose .js files are production source for this contract's purposes. Tests,
// fixtures, docs and build output are deliberately excluded -- they legitimately construct
// worker_sessions-shaped fixtures/mocks without being a "writer".
const SOURCE_DIRS = ['lib', 'memda'];
const SOURCE_FILES = ['db.js', 'server.js'];
const EXCLUDE_DIR_SEGMENTS = new Set(['node_modules', 'tests', 'tests-integration', 'tests-e2e', '.git']);

function listJsFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // expected: a dir that doesn't exist (e.g. optional SOURCE_DIRS entry) is just skipped
    }
    for (const entry of entries) {
      if (EXCLUDE_DIR_SEGMENTS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
    }
  }
  return out;
}

function collectSourceFiles() {
  const files = [];
  for (const rel of SOURCE_DIRS) files.push(...listJsFiles(path.join(REPO_ROOT, rel)));
  for (const rel of SOURCE_FILES) files.push(path.join(REPO_ROOT, rel));
  return files.filter(file => !CREATE_MEMBERS.has(path.resolve(file)));
}

const WORKER_SESSIONS_WRITE_RE = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+worker_sessions\b/i;

test('worker_sessions is written only from db.js (INSERT/UPDATE/DELETE)', () => {
  const offenders = [];
  for (const file of collectSourceFiles()) {
    if (path.resolve(file) === path.resolve(REPO_ROOT, 'db.js')) continue;
    let text;
    if (LOGICAL_CREATE_ENTRIES.includes(path.relative(REPO_ROOT, file).split(path.sep).join('/'))) {
      text = require('./helpers/source-slice').readLogicalSource(file);
    } else {
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    }
    if (WORKER_SESSIONS_WRITE_RE.test(text)) offenders.push(path.relative(REPO_ROOT, file));
  }
  assert.deepEqual(offenders, [], `worker_sessions must be written only from db.js; found writes in: ${offenders.join(', ')}`);
});

test('worker_sessions is classified core-domain, alongside the ctm_sessions/agent_sessions rows it commits with', () => {
  assert.equal(TABLE_DOMAINS.worker_sessions, 'core');
});

test("db.js's own worker_sessions writers are exactly insertWorkerSession/updateWorkerSession", () => {
  const dbSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(REPO_ROOT, 'db.js')));
  const writeMatches = dbSource.match(new RegExp(WORKER_SESSIONS_WRITE_RE.source, 'gi')) || [];
  assert.ok(writeMatches.length >= 2, 'expected an INSERT (insertWorkerSession) and an UPDATE (updateWorkerSession)');
  assert.ok(dbSource.includes('function insertWorkerSession('), 'insertWorkerSession must exist');
  assert.ok(dbSource.includes('function updateWorkerSession('), 'updateWorkerSession must exist');
});

// Worker session class: the in-memory create msg now carries agentRole: 'worker' so the session is
// born with its class (lib/session-class.js). That stamp lives ONLY in the three create-path files below;
// it must still never reach a DB write (createSession/upsertSession/startup-task sessionData).
const CLASS_AT_BIRTH_FILES = [
  path.join('lib', 'session-create', 'delegate-worker.js'),
  path.join('lib', 'session-create', 'worker-continuation.js'),
  path.join('lib', 'session-create', 'provider-process.js'),
];
test("agentRole: 'worker' is never stamped onto a createSession/upsertSession call outside the class-at-birth create path", () => {
  const offenders = [];
  for (const file of collectSourceFiles()) {
    const rel = path.relative(REPO_ROOT, file);
    if (CLASS_AT_BIRTH_FILES.includes(rel)) continue;
    let text;
    if (LOGICAL_CREATE_ENTRIES.includes(path.relative(REPO_ROOT, file).split(path.sep).join('/'))) {
      text = require('./helpers/source-slice').readLogicalSource(file);
    } else {
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    }
    if (/agentRole:\s*'worker'/.test(text)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `agentRole: 'worker' must never be passed to createSession/upsertSession again; found in: ${offenders.join(', ')}`);
});

test('the class-at-birth agentRole never rides the persisted startup-task sessionData', () => {
  const src = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(REPO_ROOT, 'lib', 'session-create', 'provider-process.js')));
  const start = src.indexOf('sessionData: {');
  assert.notStrictEqual(start, -1);
  assert.ok(!/agentRole/.test(src.slice(start, src.indexOf('},', start))), 'sessionData must not carry agentRole');
});

test('lib/session-create/delegate-worker.js is the one caller that ever sets `workerRow` on a create msg', () => {
  const offenders = [];
  for (const file of collectSourceFiles()) {
    const rel = path.relative(REPO_ROOT, file);
    if (rel === path.join('lib', 'session-create', 'delegate-worker.js')) continue;
    if (rel === 'db.js' || rel === path.join('lib', 'session-create', 'provider-process.js')) continue; // pass-through, not a setter
    let text;
    if (LOGICAL_CREATE_ENTRIES.includes(path.relative(REPO_ROOT, file).split(path.sep).join('/'))) {
      text = require('./helpers/source-slice').readLogicalSource(file);
    } else {
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    }
    if (/workerRow\s*:/.test(text)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `workerRow must be set only by lib/session-create/delegate-worker.js; found in: ${offenders.join(', ')}`);
});

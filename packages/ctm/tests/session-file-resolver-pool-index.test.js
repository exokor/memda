'use strict';

// resolveSessionFiles runs in read-pool workers, where the Codex rollout
// index was never built, so every pool-side codex resolve paid a synchronous readdirSync walk of
// ~/.codex/sessions (thousands of rollouts, tens of GB) up to three times per call — many seconds
// of blocking work. With `codexIndexOnly: true` the resolver now builds/refreshes the SAME index (async fs)
// before resolving, then runs BOTH codex lookups index-only -- zero readdirSync on the sessions tree.
//
// SKIPPED: the state-DB case. No existing resolver test builds a ~/.codex/state_5.sqlite fixture, so
// this file covers the filename-index path only. A missing state DB degrades to
// "unknown thread" and is exercised implicitly by every resolve below.
//
// lib/session-history.js reads fs via `require('node:fs')`, so the synchronous walk is spied by
// patching the shared `node:fs` module object (the same object every require resolves to); both
// spies are restored in the test's finally block.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sessionHistory = require('../lib/session-history');
const resolver = require('../lib/session-file-resolver');

let tmpRoot = '';
let homeSeq = 0;
const savedEnv = {};

// RFC-4122-shaped, all-hex ids so the fixture is readable.
function uuidFor(n) {
  const hex = String(n).padStart(8, '0');
  return hex + '-0000-4000-8000-0000' + hex;
}

// A temp HOME with ~/.codex/sessions/2026/10/13 holding `count` rollouts; rollout 1's filename uuid
// is returned as `sessionId` so the resolver finds it BY FILENAME (session_meta id === filename id).
function makeHome(count) {
  homeSeq += 1;
  const homeDir = path.join(tmpRoot, `home${homeSeq}`);
  const rolloutDir = path.join(homeDir, '.codex', 'sessions', '2026', '10', '13');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const ids = [];
  for (let i = 1; i <= count; i += 1) {
    const id = uuidFor(i);
    ids.push(id);
    const metaLine = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-10-13T12:00:00.000Z',
      payload: { id, timestamp: '2026-10-13T12:00:00.000Z', cwd: '/repo/fixture', originator: 'codex-tui' },
    });
    fs.writeFileSync(path.join(rolloutDir, `rollout-2026-10-13T12-00-00-${id}.jsonl`), metaLine + '\n');
  }
  return { homeDir, rolloutDir, ids, sessionId: ids[0] };
}

function rolloutPathFor(home, id) {
  return path.join(home.rolloutDir, `rollout-2026-10-13T12-00-00-${id}.jsonl`);
}

// Spy on the SYNCHRONOUS walk: counts every readdirSync whose directory is under `<homeDir>/.codex`.
function installSyncSpy(homeDir) {
  const counts = { syncReads: 0 };
  const codexRoot = path.join(homeDir, '.codex');
  const orig = fs.readdirSync;
  fs.readdirSync = function spyReaddirSync(dir, ...rest) {
    if (String(dir).startsWith(codexRoot)) counts.syncReads += 1;
    return orig.call(this, dir, ...rest);
  };
  counts.restore = () => { fs.readdirSync = orig; };
  return counts;
}

// Spy on the ASYNC index build: prebuildCodexRolloutIndex reads this one leaf dir exactly once per
// build, so counting reads of it counts builds on the cold path.
function installAsyncBuildSpy(rolloutDir) {
  const counts = { builds: 0 };
  const orig = fs.promises.readdir;
  fs.promises.readdir = function spyReaddir(dir, ...rest) {
    if (String(dir) === rolloutDir) counts.builds += 1;
    return orig.call(this, dir, ...rest);
  };
  counts.restore = () => { fs.promises.readdir = orig; };
  return counts;
}

function resolvePool(home, extra = {}) {
  return resolver.resolveSessionFiles({
    sessionId: home.sessionId,
    homeDir: home.homeDir,
    db: null,
    knownPaths: [],
    sessionHint: {},
    codexIndexOnly: true,
    ...extra,
  });
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolver-pool-index-'));
  // The Codex root resolver honors these process vars ahead of homeDir; pin them empty so the
  // fixture tree is the only tree this file can reach (never the real ~/.codex).
  for (const key of ['CODEX_HOME', 'CTM_CODEX_SESSIONS_DIR', 'CTM_CODEX_ARCHIVED_SESSIONS_DIR']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

after(() => {
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => { sessionHistory._resetCodexRolloutIndexForTests(); });

test('a cold pool resolve finds the rollout by filename with zero readdirSync on the tree', async () => {
  const home = makeHome(3);
  const asyncSpy = installAsyncBuildSpy(home.rolloutDir);
  const syncSpy = installSyncSpy(home.homeDir);
  try {
    const result = await resolvePool(home);
    assert.deepEqual(result.files, [rolloutPathFor(home, home.sessionId)],
      'the rollout is found by filename through the index');
    assert.equal(syncSpy.syncReads, 0, 'a fresh-index pool resolve never readdirSync-walks the codex tree');
    assert.equal(asyncSpy.builds, 1, 'the cold pool resolve built the index exactly once');
    assert.equal(sessionHistory.codexRolloutIndexStatus(home.homeDir).fresh, true, 'the index is fresh for this home');
  } finally {
    syncSpy.restore();
    asyncSpy.restore();
  }
});

test('a second pool resolve reuses the warm index (no rebuild, no walk)', async () => {
  const home = makeHome(3);
  await resolvePool(home); // warm the index (beforeEach reset it cold)
  const asyncSpy = installAsyncBuildSpy(home.rolloutDir);
  const syncSpy = installSyncSpy(home.homeDir);
  try {
    const result = await resolvePool(home);
    assert.deepEqual(result.files, [rolloutPathFor(home, home.sessionId)], 'the warm resolve still finds the rollout');
    assert.equal(asyncSpy.builds, 0, 'a warm index is never rebuilt');
    assert.equal(syncSpy.syncReads, 0, 'a warm index never walks');
  } finally {
    syncSpy.restore();
    asyncSpy.restore();
  }
});

test('after _resetCodexRolloutIndexForTests the next resolve rebuilds the index once', async () => {
  const home = makeHome(3);
  await resolvePool(home); // warm it first
  sessionHistory._resetCodexRolloutIndexForTests();
  const asyncSpy = installAsyncBuildSpy(home.rolloutDir);
  const syncSpy = installSyncSpy(home.homeDir);
  try {
    const result = await resolvePool(home);
    assert.deepEqual(result.files, [rolloutPathFor(home, home.sessionId)], 'the rebuilt index still resolves');
    assert.equal(asyncSpy.builds, 1, 'a cold index is rebuilt exactly once');
    assert.equal(syncSpy.syncReads, 0, 'even the rebuild uses async fs, never readdirSync');
    assert.equal(sessionHistory.codexRolloutIndexStatus(home.homeDir).fresh, true, 'rebuilt index is fresh');
  } finally {
    syncSpy.restore();
    asyncSpy.restore();
  }
});

test('two concurrent pool resolves on a cold index share exactly one build', async () => {
  const home = makeHome(3);
  const asyncSpy = installAsyncBuildSpy(home.rolloutDir);
  const syncSpy = installSyncSpy(home.homeDir);
  try {
    const [a, b] = await Promise.all([resolvePool(home), resolvePool(home)]);
    assert.deepEqual(a.files, [rolloutPathFor(home, home.sessionId)], 'first concurrent resolve resolves');
    assert.deepEqual(b.files, [rolloutPathFor(home, home.sessionId)], 'second concurrent resolve resolves');
    assert.equal(asyncSpy.builds, 1, 'concurrent cold callers share ONE in-flight build');
    assert.equal(syncSpy.syncReads, 0, 'no sync walk on either resolve');
  } finally {
    syncSpy.restore();
    asyncSpy.restore();
  }
});

test('without codexIndexOnly the resolver keeps the existing walk (behaviour unchanged)', async () => {
  const home = makeHome(3);
  const syncSpy = installSyncSpy(home.homeDir);
  try {
    const result = await resolver.resolveSessionFiles({
      sessionId: home.sessionId, homeDir: home.homeDir, db: null, knownPaths: [], sessionHint: {},
    });
    assert.deepEqual(result.files, [rolloutPathFor(home, home.sessionId)], 'the legacy walk still finds the rollout');
    assert.ok(syncSpy.syncReads > 0, 'without codexIndexOnly the readdirSync walk still runs');
  } finally {
    syncSpy.restore();
  }
});

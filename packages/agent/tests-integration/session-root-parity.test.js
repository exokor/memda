'use strict';

// session-root-parity: the agent's session-transcript root, pinned vs unpinned.
//
// The chain under test is packages/shared/memda-sessions-dir.js, driven here through packages/agent/session-files.js.
// Every case points HOME at a fresh tmp dir and sets/clears the resolver's env by hand, so nothing
// in this file reads or writes a real data home.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSessionRecorder,
  getSessionRoot,
  listSessionFiles,
  readSessionFile,
  resolveSessionFile,
} = require('../session-files');
const { defaultSessionsDir } = require('@memda/shared/memda-sessions-dir');
// The home dir NAME comes from the product constants (the oss export renames the literal there),
// never from a brand string written in this file.
const { PRODUCT_HOME_DIR_NAME } = require('@memda/shared/product-identity');

// Every env name the resolver reads, plus HOME (os.homedir()); each case restores what it found.
const RESOLVER_ENV_KEYS = Object.freeze([
  'HOME',
  'MEMDA_SESSION_DIR',
  'MEMDA_DATA_DIR',
  'MEMDA_SESSIONS_DIR',
  'MEMDA_DEV_DIR',
  'CTM_NETWORK_GUARD_CONTEXT',
]);

describe('session root resolution', () => {
  let savedEnv;
  let home;
  let repoDir;

  const homeSessions = () => path.join(home, PRODUCT_HOME_DIR_NAME, 'sessions');
  const homeDataSessions = () => path.join(home, PRODUCT_HOME_DIR_NAME, 'data', 'sessions');

  beforeEach(() => {
    savedEnv = {};
    for (const key of RESOLVER_ENV_KEYS) savedEnv[key] = process.env[key];
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-root-home-'));
    assert.ok(
      path.resolve(home).startsWith(path.resolve(os.tmpdir())),
      'the fixture home must stay under the tmp dir before anything is written',
    );
    repoDir = path.join(home, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    process.env.HOME = home;
    for (const key of RESOLVER_ENV_KEYS) if (key !== 'HOME') delete process.env[key];
  });

  afterEach(() => {
    for (const key of RESOLVER_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('unpinned resolves through CTM’s own resolver', () => {
    assert.equal(getSessionRoot(), defaultSessionsDir(process.env));
    assert.equal(getSessionRoot(), homeSessions());
  });

  it('a pinned data dir keeps resolving as before, including the default value', () => {
    process.env.MEMDA_DATA_DIR = path.join(home, PRODUCT_HOME_DIR_NAME, 'data');
    assert.equal(getSessionRoot(), homeDataSessions());
    assert.equal(getSessionRoot(), path.join(process.env.MEMDA_DATA_DIR, 'sessions'));

    process.env.MEMDA_DATA_DIR = path.join(home, 'custom-data');
    assert.equal(getSessionRoot(), path.join(home, 'custom-data', 'sessions'));
  });

  it('a pinned session dir keeps resolving as before', () => {
    process.env.MEMDA_SESSION_DIR = path.join(home, 'pinned-sessions');
    assert.equal(getSessionRoot(), process.env.MEMDA_SESSION_DIR);

    process.env.MEMDA_DATA_DIR = path.join(home, 'custom-data');
    assert.equal(getSessionRoot(), process.env.MEMDA_SESSION_DIR);
  });

  it('honours MEMDA_SESSIONS_DIR only when no agent pin is set', () => {
    process.env.MEMDA_SESSIONS_DIR = path.join(home, 'ctm-sessions');
    assert.equal(getSessionRoot(), process.env.MEMDA_SESSIONS_DIR);

    process.env.MEMDA_DATA_DIR = path.join(home, 'custom-data');
    assert.equal(getSessionRoot(), path.join(home, 'custom-data', 'sessions'));

    process.env.MEMDA_SESSION_DIR = path.join(home, 'agent-sessions');
    assert.equal(getSessionRoot(), path.join(home, 'agent-sessions'));
  });

  it('inherits CTM’s test-context guard while unpinned', () => {
    process.env.CTM_NETWORK_GUARD_CONTEXT = 'memda-tests';
    assert.throws(() => getSessionRoot(), (error) => error.code === 'MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS');

    process.env.MEMDA_DATA_DIR = path.join(home, 'custom-data');
    assert.equal(getSessionRoot(), path.join(home, 'custom-data', 'sessions'));
  });

  it('writes to the new root and still reads a pre-consolidation <data>/sessions transcript', async () => {
    const legacyRoot = homeDataSessions();
    const legacy = createSessionRecorder({ sessionId: 'legacy-session', channel: 'ctm', cwd: repoDir, rootDir: legacyRoot });
    legacy.appendMessage('user', 'A transcript written before the session root moved');
    await legacy.flush();

    const write = resolveSessionFile({ sessionId: 'legacy-session', cwd: repoDir });
    assert.equal(write.rootDir, homeSessions(), 'writes stay on the new root');

    const read = await readSessionFile({ sessionId: 'legacy-session', cwd: repoDir });
    assert.ok(read.filePath.startsWith(legacyRoot + path.sep), 'the read fell back to the pre-consolidation root');
    assert.equal(read.events.length, 1);
    assert.equal(read.events[0].message.content, 'A transcript written before the session root moved');

    const listed = await listSessionFiles({ limit: 10 });
    assert.ok(listed.some((entry) => entry.filePath === read.filePath), 'the listing includes the pre-consolidation file');
  });

  it('prefers the new root when both hold the session', async () => {
    const legacy = createSessionRecorder({ sessionId: 'both-roots', channel: 'ctm', cwd: repoDir, rootDir: homeDataSessions() });
    legacy.appendMessage('user', 'Legacy copy');
    await legacy.flush();
    const current = createSessionRecorder({ sessionId: 'both-roots', channel: 'ctm', cwd: repoDir });
    current.appendMessage('user', 'Current copy');
    await current.flush();

    const read = await readSessionFile({ sessionId: 'both-roots', cwd: repoDir });
    assert.equal(path.dirname(path.dirname(read.filePath)), homeSessions());
    assert.equal(read.events[0].message.content, 'Current copy');
  });

  it('never reads the pre-consolidation root once a pin is set', async () => {
    const legacy = createSessionRecorder({ sessionId: 'pinned-away', channel: 'ctm', cwd: repoDir, rootDir: homeDataSessions() });
    legacy.appendMessage('user', 'Legacy copy a pinned install must not see');
    await legacy.flush();

    process.env.MEMDA_DATA_DIR = path.join(home, 'custom-data');
    const read = await readSessionFile({ sessionId: 'pinned-away', cwd: repoDir });
    assert.deepEqual(read.events, []);
    assert.deepEqual(await listSessionFiles({ limit: 10 }), []);
  });
});

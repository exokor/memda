'use strict';

// The batch Codex session-file
// resolver must return exactly what `findCodexSessionFiles(threadId, null, homeDir)` returns,
// while paying one state-DB read and one tree walk per SCAN instead of one of each per Codex row
// (measured live: 4,172 calls per scan at 42-47 ms each, 176-197 s of a 192-223 s scan).
//
// Every fixture path is derived from a fresh os.tmpdir() directory, and CODEX_HOME /
// CTM_CODEX_SESSIONS_DIR / CTM_CODEX_ARCHIVED_SESSIONS_DIR / CTM_DATA_DIR are cleared (or pointed
// at the temp dir) for the duration of the file, so nothing here can read the real ~/.codex tree
// or the real CTM data dir.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');

const sessionHistory = require('../lib/session-history');
const { buildCodexSessionFileResolver } = require('../lib/codex-session-file-resolver');

const hasZstd = typeof zlib.zstdCompressSync === 'function';

// Synthetic ids only; the shape is what codexRolloutFileInfo/UUID_RE parse.
const T_PLAIN = '11111111-1111-4111-8111-111111111111';
const T_STATE = '22222222-2222-4222-8222-222222222222'; // state row -> rollout whose FILENAME id differs
const T_STATE_FILE = '22222222-2222-4222-8222-bbbbbbbbbbbb';
const T_META = '33333333-3333-4333-8333-333333333333'; // metadata-only fallback
const T_META_FILE = '33333333-3333-4333-8333-cccccccccccc';
const T_FILENAME = '44444444-4444-4444-8444-444444444444'; // filename match, foreign session_meta id
const T_OTHER_META = '44444444-4444-4444-8444-dddddddddddd';
const T_TWO = '55555555-5555-4555-8555-555555555555'; // two rollouts, sort order
const T_ABSENT = '66666666-6666-4666-8666-666666666666'; // no rollout at all
const T_MISSING_FILE = '77777777-7777-4777-8777-777777777777'; // state row -> a file that is not there
const T_ZST = '88888888-8888-4888-8888-888888888888'; // present only as its .jsonl.zst sibling
const NOT_A_UUID = 'nope-not-a-uuid';

let tmp;
let home;
let sessionsDir;
let savedEnv = {};

function rolloutName(stamp, id) {
  return `rollout-2026-01-01T00-00-${stamp}-${id}.jsonl`;
}

function rolloutContent(metaId) {
  return [
    JSON.stringify({
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: metaId, cwd: '/tmp/fixture', timestamp: '2026-01-01T00:00:00.000Z' },
    }),
    JSON.stringify({
      timestamp: '2026-01-01T00:00:01.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `fixture prompt for ${metaId}` }] },
    }),
  ].join('\n') + '\n';
}

function writeRollout(name, metaId) {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const filePath = path.join(sessionsDir, name);
  fs.writeFileSync(filePath, rolloutContent(metaId));
  return filePath;
}

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-resolver-')));
  home = path.join(tmp, 'home');
  sessionsDir = path.join(home, '.codex', 'sessions', '2026', '01', '01');
  savedEnv = {};
  for (const key of ['CODEX_HOME', 'CTM_CODEX_SESSIONS_DIR', 'CTM_CODEX_ARCHIVED_SESSIONS_DIR', 'CTM_DATA_DIR']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // The .zst frame cache lives under getDataDir(); keep it inside the fixture.
  process.env.CTM_DATA_DIR = path.join(tmp, 'data');

  // 1. plain rollout: filename id === session_meta id === thread id.
  writeRollout(rolloutName('00', T_PLAIN), T_PLAIN);
  // 2. the thread's state row names a rollout whose FILENAME id differs; session_meta id matches.
  const statePath = writeRollout(rolloutName('01', T_STATE_FILE), T_STATE);
  // 3. metadata-only fallback: no rollout carries this id in its filename.
  writeRollout(rolloutName('02', T_META_FILE), T_META);
  // 4. a filename match whose session_meta id is a DIFFERENT thread.
  writeRollout(rolloutName('03', T_FILENAME), T_OTHER_META);
  // 5. two rollouts for one thread (distinct rollout prefixes -> sort order).
  writeRollout(rolloutName('05', T_TWO), T_TWO);
  writeRollout(rolloutName('10', T_TWO), T_TWO);
  // 6. T_ABSENT gets nothing; T_MISSING_FILE gets a state row pointing at a path that is not there.
  // 7. T_ZST exists only as its compressed sibling.
  if (hasZstd) {
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, `${rolloutName('20', T_ZST)}.zst`),
      zlib.zstdCompressSync(Buffer.from(rolloutContent(T_ZST), 'utf8')),
    );
  }

  const stateDb = new Database(path.join(home, '.codex', 'state_5.sqlite'));
  stateDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, cwd TEXT)');
  const insert = stateDb.prepare('INSERT INTO threads (id, rollout_path, created_at, cwd) VALUES (?, ?, ?, ?)');
  insert.run(T_STATE, statePath, 0, '/tmp/fixture');
  insert.run(T_MISSING_FILE, path.join(sessionsDir, rolloutName('30', T_MISSING_FILE)), 0, '/tmp/fixture');
  stateDb.close();
});

after(() => {
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* expected: fixture teardown is best-effort */ }
});

// The legacy call under comparison, with the prebuilt rollout index and the metadata memo cleared
// so it takes its own walk rather than a Map hit.
function legacyFiles(id) {
  sessionHistory._resetCodexRolloutIndexForTests();
  sessionHistory._resetCodexRolloutMetadataMemoForTests();
  return sessionHistory.findCodexSessionFiles(id, null, home);
}

function resolverFiles(resolver, id) {
  sessionHistory._resetCodexRolloutMetadataMemoForTests();
  return resolver.filesFor(id);
}

function assertMatchesLegacy(resolver, id) {
  assert.deepEqual(resolverFiles(resolver, id), legacyFiles(id), `resolver disagrees with findCodexSessionFiles for ${id}`);
}

test('one state-DB read and one tree walk per scan, however many lookups follow', () => {
  const resolver = buildCodexSessionFileResolver(home);
  const ids = [T_PLAIN, T_STATE, T_META, T_FILENAME, T_TWO, T_ABSENT, T_MISSING_FILE, NOT_A_UUID, T_PLAIN, T_TWO];
  for (const id of ids) resolver.filesFor(id);
  assert.equal(resolver.stats.stateDbOpens, 1, 'exactly one state-DB open per scan');
  assert.equal(resolver.stats.treeWalks, 1, 'exactly one tree walk per scan');
  assert.ok(resolver.stats.metaMapBuilds <= 1, `at most one session_meta map build (got ${resolver.stats.metaMapBuilds})`);
  assert.equal(resolver.stats.lookups, ids.length, 'every lookup is counted');
  assert.equal(typeof resolver.filesFor, 'function');
});

test('case 1: plain rollout, filename id === thread id', () => {
  const resolver = buildCodexSessionFileResolver(home);
  assertMatchesLegacy(resolver, T_PLAIN);
  assert.equal(resolver.filesFor(T_PLAIN).length, 1);
});

test('case 2: state row names a rollout whose filename id differs (session_meta id matches)', () => {
  const resolver = buildCodexSessionFileResolver(home);
  assertMatchesLegacy(resolver, T_STATE);
  const files = resolver.filesFor(T_STATE);
  assert.equal(files.length, 1);
  assert.match(files[0], new RegExp(`${T_STATE_FILE}\\.jsonl$`));
});

test('case 3: metadata-only fallback (no filename match anywhere)', () => {
  const resolver = buildCodexSessionFileResolver(home);
  assertMatchesLegacy(resolver, T_META);
  const files = resolver.filesFor(T_META);
  assert.equal(files.length, 1);
  assert.match(files[0], new RegExp(`${T_META_FILE}\\.jsonl$`));
});

test('case 4: a filename match whose session_meta id is another thread is excluded', () => {
  const resolver = buildCodexSessionFileResolver(home);
  assert.deepEqual(resolver.filesFor(T_FILENAME), []);
  assertMatchesLegacy(resolver, T_FILENAME);
  // ... and the foreign session_meta id still resolves through the metadata fallback, as legacy does.
  assertMatchesLegacy(resolver, T_OTHER_META);
  assert.equal(resolver.filesFor(T_OTHER_META).length, 1);
});

test('case 5: two rollouts for one thread come back in legacy sort order', () => {
  const resolver = buildCodexSessionFileResolver(home);
  assertMatchesLegacy(resolver, T_TWO);
  const files = resolver.filesFor(T_TWO);
  assert.equal(files.length, 2);
  assert.match(files[0], /T00-00-10-/);
  assert.match(files[1], /T00-00-05-/);
});

test('case 6: no rollout, a state row pointing at a missing file, and a non-UUID string', () => {
  const resolver = buildCodexSessionFileResolver(home);
  assert.deepEqual(resolver.filesFor(T_ABSENT), []);
  assertMatchesLegacy(resolver, T_ABSENT);
  assert.deepEqual(resolver.filesFor(T_MISSING_FILE), []);
  assertMatchesLegacy(resolver, T_MISSING_FILE);
  assert.deepEqual(resolver.filesFor(NOT_A_UUID), []);
  assertMatchesLegacy(resolver, NOT_A_UUID);
  assert.deepEqual(resolver.filesFor(''), []);
  assert.deepEqual(resolver.filesFor(null), []);
});

test('case 7: a rollout present only as its .jsonl.zst sibling', { skip: !hasZstd }, () => {
  const resolver = buildCodexSessionFileResolver(home);
  assertMatchesLegacy(resolver, T_ZST);
  const files = resolver.filesFor(T_ZST);
  assert.equal(files.length, 1);
  assert.match(files[0], new RegExp(`${T_ZST}\\.jsonl$`), 'the .zst sibling is named by its logical .jsonl path');
});

test('the resolver is per-call: a second build re-reads the corpus instead of reusing the first', () => {
  const first = buildCodexSessionFileResolver(home);
  const second = buildCodexSessionFileResolver(home);
  assert.notEqual(first, second);
  assert.equal(first.stats.treeWalks, 1);
  assert.equal(second.stats.treeWalks, 1);
  assert.deepEqual(first.filesFor(T_PLAIN), second.filesFor(T_PLAIN));
});

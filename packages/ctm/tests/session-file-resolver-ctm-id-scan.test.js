'use strict';

// resolveSessionFiles must never run the legacy full-tree Codex rollout scan for the CTM
// session id. That id is not a Codex thread id, so the walk (readdirSync over
// ~/.codex/sessions plus a metadata read per rollout) can only answer "no rollout" at a
// cost measured live at 13-15 s. An adopted session whose CTM id IS a thread id is found
// by filename or by the Codex state DB, both of which are covered by indexOnly: true.
//
// lib/session-file-resolver.js destructures findCodexSessionFiles from ./session-history at
// REQUIRE time, so the spy is installed on the session-history module object BEFORE the
// resolver is (re)required (its cache entry is dropped first). Both are restored in after().

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const resolverPath = require.resolve('../lib/session-file-resolver');

const sessionHistory = require('../lib/session-history');
const realFindCodexSessionFiles = sessionHistory.findCodexSessionFiles;

let tmpRoot = '';
let calls = [];
const savedEnv = {};

// Deterministic UUIDs so the fixture is readable; all-hex, RFC-4122 shaped.
function uuidFor(n) {
  const hex = String(n).padStart(8, '0');
  return hex + '-0000-4000-8000-0000' + hex;
}

function makeHome(name) {
  const homeDir = path.join(tmpRoot, name);
  const rolloutDir = path.join(homeDir, '.codex', 'sessions', '2026', '10', '13');
  fs.mkdirSync(rolloutDir, { recursive: true });
  return { homeDir, rolloutDir };
}

// A valid rollout: the filename carries filenameUuid, the first line is the session_meta
// record lib/session-history.js _readCodexRolloutMetadata parses (payload.id + timestamp).
function writeRollout(rolloutDir, filenameUuid, metaId) {
  const file = path.join(rolloutDir, 'rollout-2026-10-13T12-00-00-' + filenameUuid + '.jsonl');
  const metaLine = JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-10-13T12:00:00.000Z',
    payload: {
      id: metaId,
      timestamp: '2026-10-13T12:00:00.000Z',
      cwd: '/repo/scan-fixture',
      originator: 'codex-tui',
    },
  });
  fs.writeFileSync(file, metaLine + '\n');
  return file;
}

function writeDecoys(rolloutDir, count) {
  for (let i = 1; i <= count; i += 1) writeRollout(rolloutDir, uuidFor(i), uuidFor(i));
}

function installSpyResolver() {
  calls = [];
  sessionHistory.findCodexSessionFiles = function spyFindCodexSessionFiles(...args) {
    const options = args[3];
    calls.push({ candidateId: String(args[0] || '').trim(), indexOnly: options && options.indexOnly === true });
    return realFindCodexSessionFiles.apply(this, args);
  };
  delete require.cache[resolverPath];
  return require('../lib/session-file-resolver');
}

function restoreSpyResolver() {
  sessionHistory.findCodexSessionFiles = realFindCodexSessionFiles;
  delete require.cache[resolverPath];
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolver-ctm-id-scan-'));
  // The Codex root resolver honors these process vars ahead of homeDir; pin them empty so
  // the fixture tree is the only tree this file can reach (never the real ~/.codex).
  for (const key of ['CODEX_HOME', 'CTM_CODEX_SESSIONS_DIR', 'CTM_CODEX_ARCHIVED_SESSIONS_DIR']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

after(() => {
  restoreSpyResolver();
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('a CTM id present nowhere never triggers the full Codex tree scan', async () => {
  const ac2a = makeHome('ac2a');
  writeDecoys(ac2a.rolloutDir, 50);
  const sessionId = uuidFor(9001);

  const resolver = installSpyResolver();
  const result = await resolver.resolveSessionFiles({
    sessionId, homeDir: ac2a.homeDir, db: null, knownPaths: [], sessionHint: {},
  });

  assert.deepEqual(result.files, [], 'a CTM id that matches no rollout resolves no files');
  const ctmIdCalls = calls.filter((call) => call.candidateId === sessionId);
  assert.ok(ctmIdCalls.length >= 1, 'the CTM id reached the Codex lookup');
  for (const call of ctmIdCalls) {
    assert.equal(call.indexOnly, true, 'every CTM-id Codex lookup is index-only (never a tree walk)');
  }
});

test('an adopted session whose rollout filename carries the CTM id is returned', async () => {
  const ac2b = makeHome('ac2b');
  writeDecoys(ac2b.rolloutDir, 50);
  const sessionId = uuidFor(9002);
  const adopted = writeRollout(ac2b.rolloutDir, sessionId, sessionId);

  const resolver = installSpyResolver();
  const result = await resolver.resolveSessionFiles({
    sessionId, homeDir: ac2b.homeDir, db: null, knownPaths: [], sessionHint: {},
  });

  assert.deepEqual(result.files, [adopted], 'the filename match still finds the adopted rollout');
});

test('a hint thread id keeps the metadata fallback when the filename id differs', async () => {
  const ac2c = makeHome('ac2c');
  writeDecoys(ac2c.rolloutDir, 50);
  const sessionId = uuidFor(9003);
  const threadId = uuidFor(9004);
  const filenameId = uuidFor(9005);
  const rollout = writeRollout(ac2c.rolloutDir, filenameId, threadId);

  const resolver = installSpyResolver();
  const result = await resolver.resolveSessionFiles({
    sessionId, homeDir: ac2c.homeDir, db: null, knownPaths: [], sessionHint: { agentSessionId: threadId },
  });

  assert.deepEqual(result.files, [rollout], 'the session_meta id fallback still finds the thread');
  const threadCalls = calls.filter((call) => call.candidateId === threadId);
  assert.ok(threadCalls.length >= 1, 'the hint thread id reached the Codex lookup');
  for (const call of threadCalls) {
    assert.notEqual(call.indexOnly, true, 'a real Codex thread id keeps the full lookup (never index-only)');
  }
});

// A Codex link's SOURCE rollout must be resolved
// from the rollout FILES even when the Codex state DB (~/.codex/state_5.sqlite) cannot answer.
// prepareCodexLink (lib/codex-link-preparation.js) resolves the source with
// findCodexSessionFiles(resumeId, null, homeDir, { indexOnly: true }), which only consults the
// prebuilt in-memory rollout index or the state-DB row -- it never walks the sessions tree. On the
// read-pool op path nothing built that index (module-global per worker), so with a missing state DB
// `rolloutPath` came back '' although the rollout file existed: the server then persisted
// jsonl_path='' and never attached the transcript stream (diagnostic `codex-thread-linked-state-only`).
// Same fixture contract as above (env pinned, temp home only); the hooks below are scoped to this block.
const Database = require('better-sqlite3');
const { prepareCodexLink } = require('../lib/codex-link-preparation');

describe('prepareCodexLink with a cold rollout index', () => {
  // RFC-4122-shaped, all-hex id so the fixture is readable.
  const THREAD_ID = '11111111-1111-4111-8111-111111111111';

  // Minimal routed handle: no source_archive_manifest and no agent_sessions table, so transcript
  // stats fall through to the plain-file path and the owner classification stays "unowned" -- exactly
  // what the read-pool worker's _readonlyRoutedDb(dbPath) yields for a fresh install.
  let db = null;

  before(() => {
    db = new Database(path.join(tmpRoot, 'task-manager.db'));
  });

  after(() => {
    try { if (db) db.close(); } catch { /* expected: the handle may already be closed by a failing test */ }
  });

  // A COLD index is the state of a read-pool worker that has never resolved a Codex session.
  beforeEach(() => { sessionHistory._resetCodexRolloutIndexForTests(); });

  // One rollout named `<...>/rollout-<stamp>-<threadId>.jsonl` whose session_meta payload.id is the
  // same threadId, under a temp home with NO .codex/state_5.sqlite. Returns { homeDir, rolloutPath }.
  function makeColdCodexHome(name) {
    const homeDir = path.join(tmpRoot, name);
    const rolloutDir = path.join(homeDir, '.codex', 'sessions', '2026', '10', '17');
    fs.mkdirSync(rolloutDir, { recursive: true, mode: 0o700 });
    const rolloutPath = path.join(rolloutDir, `rollout-2026-10-17T00-00-00-${THREAD_ID}.jsonl`);
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-10-17T00:00:00.000Z',
        payload: { id: THREAD_ID, cwd: path.join(homeDir, 'work'), timestamp: '2026-10-17T00:00:00.000Z', originator: 'codex-tui' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'cold index prompt' },
        timestamp: '2026-10-17T00:00:01.000Z',
      }),
    ];
    fs.writeFileSync(rolloutPath, lines.join('\n') + '\n');
    return { homeDir, rolloutPath };
  }

  test('a cold rollout index still resolves the rollout file when the Codex state DB is absent', async () => {
    const { homeDir, rolloutPath } = makeColdCodexHome('home-cold');
    assert.equal(fs.existsSync(path.join(homeDir, '.codex', 'state_5.sqlite')), false,
      'precondition: no Codex state DB for this home');
    assert.equal(sessionHistory.codexRolloutIndexStatus(homeDir).fresh, false, 'precondition: cold index');

    const result = await prepareCodexLink({ threadId: THREAD_ID, homeDir }, db);

    assert.equal(result.status, 'found');
    assert.equal(result.known, true);
    assert.ok(result.resolved, 'a found thread must carry a resolved link');
    assert.equal(result.resolved.rolloutPath, rolloutPath,
      'the rollout FILE is the source even though the state DB cannot name it');
    assert.equal(result.resolved.agentSessionId, THREAD_ID);
    assert.equal(result.resolved.providerResumeId, '');
    assert.ok(result.resolved.fileSize > 0, 'the resolved rollout is stat-able');
    assert.equal(result.resolved.metadataPresent, true);
  });

  test('the state DB stays authoritative when it has a row for the thread', async () => {
    const { homeDir, rolloutPath } = makeColdCodexHome('home-with-state');
    const stateDb = new Database(path.join(homeDir, '.codex', 'state_5.sqlite'));
    try {
      stateDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER)');
      stateDb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)')
        .run(THREAD_ID, rolloutPath, homeDir, Math.floor(Date.now() / 1000), 0);
    } finally {
      stateDb.close();
    }

    const result = await prepareCodexLink({ threadId: THREAD_ID, homeDir }, db);

    assert.equal(result.status, 'found');
    assert.equal(result.known, true);
    assert.equal(result.resolved.rolloutPath, rolloutPath);
  });
});

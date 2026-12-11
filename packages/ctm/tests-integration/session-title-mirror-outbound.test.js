'use strict';

// Integration coverage for lib/session-title-mirror.js against a REAL tmp SQLite DB (db.js),
// using the real getTitleSpec (agent-capabilities) but INJECTED fake claude/codex adapters —
// no real subprocess, no real SDK. Covers the mirrored-title paths end-to-end against ctm_sessions +
// agent_sessions rows, plus the "not awaited" source-contract check.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { mirrorSessionTitle } = require('../lib/session-title-mirror');

let tmp, db;
const saved = {};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-title-mirror-outbound-')));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR']) saved[k] = process.env[k];
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  db = require('../db');
  db.initDb(path.join(tmp, 'task-manager.db'));
  assert.ok(db.getDbPath().startsWith(tmp), `isolated DB required, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch (error) { void error; /* expected: best-effort teardown */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (error) { void error; /* expected: best-effort teardown */ }
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe('mirrorSessionTitle: real DB, injected adapters', () => {
  it('renamed Codex session with provider_resume_id mirrors and persists title_mirror_value', async () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, title, user_renamed) VALUES ('codex-ctm-1', 'codex', 'Fix Login Bug', 1)"
    ).run();
    db.dbFor('agent_sessions').prepare(
      "INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, created_at) VALUES ('agent-codex-1', 'codex-ctm-1', 'codex', 'thread-abc', datetime('now'))"
    ).run();

    const calls = [];
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'codex-ctm-1',
      adapters: { codex: { setCodexThreadName: async (a) => { calls.push(a); return { state: 'mirrored', reason: '', error: '' }; } } },
    });

    assert.strictEqual(outcome.state, 'mirrored');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].threadId, 'thread-abc');
    assert.strictEqual(calls[0].name, 'Fix Login Bug');

    const row = db.getSessionTitleMirror('codex-ctm-1');
    assert.strictEqual(row.state, 'mirrored');
    assert.strictEqual(row.value, 'Fix Login Bug');
  });

  it('renamed Claude session mirrors via claude adapter with agent_session_id + dir=cwd', async () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, cwd, title, user_renamed) VALUES ('claude-ctm-1', 'claude', '/Users/example-x/proj', 'Refactor DB layer', 1)"
    ).run();
    db.dbFor('agent_sessions').prepare(
      "INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, created_at) VALUES ('claude-agent-1', 'claude-ctm-1', 'claude', datetime('now'))"
    ).run();

    const calls = [];
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'claude-ctm-1',
      adapters: { claude: { setClaudeSessionTitle: async (a) => { calls.push(a); return { state: 'mirrored', reason: '', error: '' }; } } },
    });

    assert.strictEqual(outcome.state, 'mirrored');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].sessionId, 'claude-agent-1');
    assert.strictEqual(calls[0].dir, '/Users/example-x/proj');
    assert.strictEqual(calls[0].title, 'Refactor DB layer');
  });

  it('no provider id at first → unsupported/no_provider_id; after agent_sessions gains the id, second call mirrors', async () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, title, user_renamed) VALUES ('codex-ctm-2', 'codex', 'Later Named', 1)"
    ).run();

    const first = await mirrorSessionTitle({ db, sessionId: 'codex-ctm-2', adapters: {} });
    assert.strictEqual(first.state, 'unsupported');
    assert.strictEqual(first.reason, 'no_provider_id');
    assert.strictEqual(db.getSessionTitleMirror('codex-ctm-2').state, 'unsupported');

    db.dbFor('agent_sessions').prepare(
      "INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, created_at) VALUES ('agent-codex-2', 'codex-ctm-2', 'codex', 'thread-999', datetime('now'))"
    ).run();

    const calls = [];
    const second = await mirrorSessionTitle({
      db,
      sessionId: 'codex-ctm-2',
      adapters: { codex: { setCodexThreadName: async (a) => { calls.push(a); return { state: 'mirrored', reason: '', error: '' }; } } },
    });
    assert.strictEqual(second.state, 'mirrored');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].threadId, 'thread-999');
    assert.strictEqual(db.getSessionTitleMirror('codex-ctm-2').value, 'Later Named');
  });

  it('re-assert is idempotent: a second identical mirror call makes no adapter call', async () => {
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, title, user_renamed) VALUES ('codex-ctm-3', 'codex', 'Stable Title', 1)"
    ).run();
    db.dbFor('agent_sessions').prepare(
      "INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, created_at) VALUES ('agent-codex-3', 'codex-ctm-3', 'codex', 'thread-stable', datetime('now'))"
    ).run();

    const calls = [];
    const adapters = { codex: { setCodexThreadName: async (a) => { calls.push(a); return { state: 'mirrored', reason: '', error: '' }; } } };
    const first = await mirrorSessionTitle({ db, sessionId: 'codex-ctm-3', adapters });
    assert.strictEqual(first.state, 'mirrored');
    assert.strictEqual(calls.length, 1);

    const second = await mirrorSessionTitle({ db, sessionId: 'codex-ctm-3', adapters });
    assert.strictEqual(second.state, 'mirrored');
    assert.strictEqual(second.reason, 'already_mirrored');
    assert.strictEqual(calls.length, 1, 'no second adapter call on idempotent re-assert');
  });
});

describe('_persistSessionRenameOnDbOwner never awaits the mirror (source contract)', () => {
  it('calls mirrorSessionTitle with void, not await', () => {
    const serverSrc = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const start = serverSrc.indexOf('function _persistSessionRenameOnDbOwner(');
    assert.ok(start >= 0, '_persistSessionRenameOnDbOwner not found in server.js');
    // Slice to the next top-level function declaration as an approximate function-body bound.
    const next = serverSrc.indexOf('\nfunction ', start + 1);
    const body = serverSrc.slice(start, next > 0 ? next : start + 4000);
    assert.doesNotMatch(body, /await\s+mirrorSessionTitle/, 'the rename response must not await the mirror');
    assert.match(body, /void\s+mirrorSessionTitle/, 'mirrorSessionTitle must be invoked fire-and-forget');
  });
});

// Client half. A brand-new
// WS dispatch type ('renamed' as a broadcast-to-all live message) moves the checked-in
// ws-client-live-golden census, which cannot land under this repo's isolated-commit rule
// without --no-verify — so the mirror follow-up instead rides the EXISTING 'sessions' list
// broadcast (no new dispatch type, no census change): _sessionPayload now copies
// s._titleMirror into every session row, and _emitTitleMirrorUpdate stashes the fresh mirror
// outcome there once, then calls the existing broadcastSessionList() helper (immediate+fresh,
// so the change is never served stale from the debounced payload memo). server.js is never
// require()'d directly in this suite (it has process-wide side effects on load), so these are
// source-contract checks against the function bodies, matching the source-contract idiom
// already used in this file and session-title-mirror-inbound.test.js.
describe('mirror surfaced through the sessions list, not a new dispatch type (source contract)', () => {
  function readServerSrc() {
    return require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  }

  function sliceFunctionBody(src, signature) {
    const start = src.indexOf(signature);
    assert.ok(start >= 0, `${signature} not found in server.js`);
    const next = src.indexOf('\nfunction ', start + 1);
    return src.slice(start, next > 0 ? next : start + 4000);
  }

  it('handleRename\'s immediate echo no longer carries titleMirror (no client ever read it; dropped the synchronous DB read)', () => {
    const body = sliceFunctionBody(readServerSrc(), 'function handleRename(ws, msg) {');
    assert.match(body, /type:\s*'renamed'/, 'handleRename must still send the renamed echo');
    const renamedLineMatch = body.match(/_wsSend\(ws, JSON\.stringify\(\{ type: 'renamed'.*\}\)\);/);
    assert.ok(renamedLineMatch, 'expected the renamed echo _wsSend call');
    assert.doesNotMatch(renamedLineMatch[0], /titleMirror/, 'the immediate renamed echo must not carry titleMirror');
  });

  it('_emitTitleMirrorUpdate stashes the mirror on the live session and refreshes the sessions list (no new dispatch type)', () => {
    const body = sliceFunctionBody(readServerSrc(), 'function _emitTitleMirrorUpdate(');
    assert.match(
      body,
      /session\._titleMirror\s*=\s*_titleMirrorForClient\(sessionId\)/,
      '_emitTitleMirrorUpdate must stash the fresh mirror outcome on the live session object',
    );
    assert.match(
      body,
      /broadcastSessionList\(true[,)]/,
      '_emitTitleMirrorUpdate must refresh via the existing broadcastSessionList helper (immediate+fresh), not a new dispatch type',
    );
    assert.doesNotMatch(body, /type:\s*'renamed'/, '_emitTitleMirrorUpdate must NOT emit a new \'renamed\' broadcast (census-safe)');
    assert.doesNotMatch(body, /broadcastToAll\(/, '_emitTitleMirrorUpdate must NOT use broadcastToAll (that path was the old renamed-broadcast design)');
  });

  it('_sessionPayload copies titleMirror from the live session object, never a synchronous DB read in the list builder', () => {
    const body = sliceFunctionBody(readServerSrc(), 'function _sessionPayload(s, options = {}) {');
    assert.match(
      body,
      /titleMirror:\s*s\._titleMirror\s*\|\|\s*null/,
      '_sessionPayload must copy s._titleMirror into the wire payload',
    );
    assert.doesNotMatch(
      body,
      /getSessionTitleMirror/,
      '_sessionPayload must never call dbModule.getSessionTitleMirror directly (that would be a synchronous DB read on every broadcast)',
    );
  });

  // The four model-provenance fields must
  // ride the same _sessionPayload projection (and the broadcast-payload-memo key, tested
  // separately in tests/broadcast-payload-memo.test.js), never a synchronous per-broadcast DB
  // read — same shape/rationale as titleMirror above.
  it('_sessionPayload projects the four model-provenance fields from the live session object', () => {
    const body = sliceFunctionBody(readServerSrc(), 'function _sessionPayload(s, options = {}) {');
    assert.match(body, /model_selected:\s*s\.model_selected\s*\|\|\s*''/, '_sessionPayload must project model_selected');
    assert.match(body, /model_source:\s*s\.model_source\s*\|\|\s*''/, '_sessionPayload must project model_source');
    assert.match(body, /model_observed_at:\s*Number\(s\.model_observed_at\)\s*\|\|\s*0/, '_sessionPayload must project model_observed_at');
    assert.match(body, /model_last_turn:\s*s\.model_last_turn\s*\|\|\s*''/, '_sessionPayload must project model_last_turn');
  });

  it('_apiAgentSessionFromDbRow projects the four model-provenance fields from the agent_sessions row', () => {
    const body = sliceFunctionBody(readServerSrc(), 'function _apiAgentSessionFromDbRow(agent, parentRow, options = {}) {');
    assert.match(body, /modelSelected:\s*agent\?\.model_selected\s*\|\|\s*''/, 'agent-session API payload must project modelSelected');
    assert.match(body, /modelSource:\s*agent\?\.model_source\s*\|\|\s*''/, 'agent-session API payload must project modelSource');
    assert.match(body, /modelObservedAt:\s*Number\(agent\?\.model_observed_at\)\s*\|\|\s*0/, 'agent-session API payload must project modelObservedAt');
    assert.match(body, /modelLastTurn:\s*agent\?\.model_last_turn\s*\|\|\s*''/, 'agent-session API payload must project modelLastTurn');
  });

  it('the mirror follow-up chains .then(_emitTitleMirrorUpdate) and routes its own failure to recordSessionDiagnostic', () => {
    const body = sliceFunctionBody(readServerSrc(), 'function _persistSessionRenameOnDbOwner(');
    assert.match(
      body,
      /void\s+mirrorSessionTitle\([^)]*\)\s*\n?\s*\.then\(\(\)\s*=>\s*\{\s*_emitTitleMirrorUpdate\(sessionId\);/,
      'mirrorSessionTitle must chain .then(() => _emitTitleMirrorUpdate(sessionId)) so clients learn the final mirror state',
    );
    assert.match(
      body,
      /recordSessionDiagnostic\(sessionId,\s*'title-mirror-emit-failed'/,
      'a throw from the mirror/emit chain must be routed to recordSessionDiagnostic, not just console.error',
    );
  });

  it('_titleMirrorForClient sends the client ONLY {state,error,value,at} — never title/userRenamed', () => {
    const body = sliceFunctionBody(readServerSrc(), 'function _titleMirrorForClient(');
    assert.match(
      body,
      /state:\s*mirror\.state,\s*error:\s*mirror\.error,\s*value:\s*mirror\.value,\s*at:\s*mirror\.at/,
      '_titleMirrorForClient must return exactly {state,error,value,at}',
    );
    assert.doesNotMatch(body, /title:\s*mirror\.title/, '_titleMirrorForClient must never leak the DB row\'s title field');
    assert.doesNotMatch(body, /userRenamed:\s*mirror\.userRenamed/, '_titleMirrorForClient must never leak userRenamed');
  });
});

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

let tmp;
const saved = {};
let db;
let api;

const sid = '99999999-1111-2222-3333-444444444444';
const CWD = '/tmp/convergence-gate';

const jsonl = (rows) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const cu = (text, ts) => ({ type: 'user', message: { role: 'user', content: text }, timestamp: ts });
const ca = (text, ts) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, timestamp: ts, parentUuid: 'p' });

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-convergence-gate-')));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR', 'MEMDA_SESSIONS_DIR', 'CTM_DUAL_WRITE_BLOB']) saved[k] = process.env[k];
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.MEMDA_SESSIONS_DIR = path.join(tmp, 'memda-sessions');
  process.env.CTM_DUAL_WRITE_BLOB = '1';
  api = require('../api-prompts');
  db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp));
});

after(() => {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test('healthy imported compact pair stays out of import candidates across idle sweeps', async () => {
  const dir = path.join(tmp, '.claude', 'projects', '-tmp-convergence');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file + '.bak', jsonl([cu('before', '2026-07-08T09:00:01Z'), ca('answer before', '2026-07-08T09:00:02Z')]));
  fs.writeFileSync(file, jsonl([cu('after', '2026-07-08T10:00:01Z'), ca('answer after', '2026-07-08T10:00:02Z')]));
  assert.equal(await api.importSessionFile(file, CWD, '-tmp-convergence'), true);

  const beforeStats = api.getConversationImportConvergenceStats(sid);
  const stat = fs.statSync(file);
  for (let i = 0; i < 5; i += 1) {
    const candidates = await api._conversationImportCandidates(
      [{ filePath: file, projectPath: CWD, projectEntry: '-tmp-convergence', sessionId: sid }],
      stat.mtimeMs + 5000,
    );
    assert.deepEqual(candidates.filter(c => c.sessionId === sid), []);
  }
  const afterStats = api.getConversationImportConvergenceStats(sid);
  assert.equal(afterStats.fullRebuildCount, beforeStats.fullRebuildCount, 'idle sweeps do not full rebuild');
  assert.equal(afterStats.appendRefusedCount, beforeStats.appendRefusedCount, 'idle sweeps do not refuse appends');
});

// ---------------------------------------------------------------------------------------------
// `agent_sessions.file_size`
// is DISPLAY metadata: the jsonl watcher advances it to the physical EOF before it asks for a delta
// import (server/parts/16-recent-session.js -> the updateAgentSessionFileMetadata owner op), while a
// v2 ingest records committed progress in `conversation_ingest_cursor_v2`. Discovery therefore read
// a display row already at physical EOF as converged (a measured 276,481 committed vs 284,937
// physical bytes) and never re-selected the file, so a pending native v2 tail was never imported.
// These cases drive the REAL v2 ingest, the REAL cursor rows and the ordinary discovery owner.
// ---------------------------------------------------------------------------------------------

const CLAUDE_V2_SID = 'a0a00000-0000-4000-8000-00000000d1a1';
const CODEX_V2_THREAD = 'a0a00000-0000-4000-8000-00000000d2b2';
const codexMeta = () => ({
  timestamp: '2026-11-09T12:00:00Z',
  type: 'session_meta',
  payload: {
    id: CODEX_V2_THREAD, cwd: CWD, model: 'gpt-5.5-codex', model_provider: 'openai',
    timestamp: '2026-11-09T12:00:00Z',
  },
});
const codexUser = (text, ts) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } });
const codexAssistant = (text, ts) => ({
  timestamp: ts, type: 'response_item',
  payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
});

// The v2 ingest is opted into per case: the Node test default is the legacy parser.
async function withV2Ingest(fn) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  try { return await fn(); } finally {
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
  }
}

// The Node test default is legacy, but a case whose PREMISE is "no v2 evidence" must pin that
// explicitly: an inherited flag would let the setup itself create the cursor row the case asserts
// the absence of. Flag off, restored either way.
async function withLegacyIngest(fn) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '0';
  try { return await fn(); } finally {
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
  }
}

const cursorRow = (sourceId) => db.getDb().prepare(
  'SELECT byte_offset, source_size, provider FROM conversation_ingest_cursor_v2 WHERE source_id = ?'
).get(sourceId);

const displayFileSize = (agentSessionId) => Number(db.getDomainDb('core').prepare(
  'SELECT file_size FROM agent_sessions WHERE agent_session_id = ?'
).get(agentSessionId)?.file_size || 0);

// Exactly the write the jsonl watcher performs (the updateAgentSessionFileMetadata owner op):
// display metadata only, never the v2 cursor.
function stampDisplayEof(agentSessionId, fileSize, modifiedAt) {
  db.getDomainDb('core').prepare(
    "UPDATE agent_sessions SET file_size = ?, compact_bak_size = 0, modified_at = ?, "
    + "updated_at = datetime('now') WHERE agent_session_id = ?"
  ).run(fileSize, modifiedAt, agentSessionId);
}

const v2Texts = () => db.getDb()
  .prepare('SELECT text FROM conversation_text_items_v2').all().map((row) => row.text);

test('a pending Claude v2 tail behind display metadata is selected and converges', async () => {
  await withV2Ingest(async () => {
    const dir = path.join(tmp, '.claude', 'projects', '-tmp-v2-claude');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${CLAUDE_V2_SID}.jsonl`);
    const entry = { filePath: file, projectPath: CWD, projectEntry: '-tmp-v2-claude', sessionId: CLAUDE_V2_SID };

    fs.writeFileSync(file, jsonl([
      cu('v2 first prompt', '2026-11-09T09:00:01Z'),
      ca('v2 first answer', '2026-11-09T09:00:02Z'),
    ]));
    assert.equal(await api.importSessionFile(file, CWD, '-tmp-v2-claude'), true);
    const sourceId = `claude:${CLAUDE_V2_SID}`;
    const first = cursorRow(sourceId);
    assert.ok(first, 'the real v2 ingest commits a cursor row');
    assert.equal(first.byte_offset, fs.statSync(file).size);

    fs.appendFileSync(file, jsonl([
      cu('v2 second prompt', '2026-11-09T10:00:01Z'),
      ca('v2 second answer', '2026-11-09T10:00:02Z'),
    ]));
    const stat = fs.statSync(file);
    const pendingBytes = stat.size - first.byte_offset;
    assert.ok(pendingBytes > 0 && pendingBytes < 64 * 1024, 'the appended turn is a small complete tail');
    stampDisplayEof(CLAUDE_V2_SID, stat.size, new Date(stat.mtimeMs).toISOString());
    assert.equal(displayFileSize(CLAUDE_V2_SID), stat.size, 'display metadata reached physical EOF');

    const watermark = stat.mtimeMs + 60_000;
    const selected = await api._conversationImportCandidates([entry], watermark);
    assert.equal(selected.length, 1, 'a display row at EOF must not hide the pending v2 tail');
    assert.equal(selected[0].reason, 'cache_behind');
    assert.equal(selected[0].staleBytes, pendingBytes);

    assert.equal(
      await api.importSessionFile(selected[0].filePath, selected[0].projectPath, selected[0].projectEntry),
      true,
    );
    assert.equal(cursorRow(sourceId).byte_offset, stat.size, 'the tail import advances the v2 cursor to EOF');
    const texts = v2Texts();
    assert.ok(texts.includes('v2 second prompt') && texts.includes('v2 second answer'),
      'the second canonical turn is committed');

    assert.deepEqual(await api._conversationImportCandidates([entry], watermark), [],
      'discovery converges once the committed cursor reaches the physical size');
  });
});

test('a pending Codex rollout tail behind display metadata is selected and converges', async () => {
  await withV2Ingest(async () => {
    const dir = path.join(tmp, '.codex', 'sessions', '2026', '11', '09');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-11-09T12-00-00-${CODEX_V2_THREAD}.jsonl`);
    const entry = { filePath: file, projectPath: CWD, projectEntry: 'codex', sessionId: CODEX_V2_THREAD };

    fs.writeFileSync(file, jsonl([
      codexMeta(),
      codexUser('v2 codex first prompt', '2026-11-09T12:00:01Z'),
      codexAssistant('v2 codex first answer', '2026-11-09T12:00:02Z'),
    ]));
    assert.equal(await api.importSessionFile(file, CWD, 'codex'), true);
    const sourceId = `codex:${CODEX_V2_THREAD}`;
    const first = cursorRow(sourceId);
    assert.ok(first, 'the real v2 ingest commits a cursor row for the rollout');
    assert.equal(first.byte_offset, fs.statSync(file).size);

    fs.appendFileSync(file, jsonl([
      codexUser('v2 codex second prompt', '2026-11-09T13:00:01Z'),
      codexAssistant('v2 codex second answer', '2026-11-09T13:00:02Z'),
    ]));
    const stat = fs.statSync(file);
    const pendingBytes = stat.size - first.byte_offset;
    assert.ok(pendingBytes > 0 && pendingBytes < 64 * 1024, 'the appended turn is a small complete tail');
    stampDisplayEof(CODEX_V2_THREAD, stat.size, new Date(stat.mtimeMs).toISOString());
    assert.equal(displayFileSize(CODEX_V2_THREAD), stat.size, 'display metadata reached physical EOF');

    const watermark = stat.mtimeMs + 60_000;
    const selected = await api._conversationImportCandidates([entry], watermark);
    assert.equal(selected.length, 1, 'a display row at EOF must not hide the pending rollout tail');
    assert.equal(selected[0].reason, 'cache_behind');
    assert.equal(selected[0].staleBytes, pendingBytes);

    assert.equal(
      await api.importSessionFile(selected[0].filePath, selected[0].projectPath, selected[0].projectEntry),
      true,
    );
    assert.equal(cursorRow(sourceId).byte_offset, stat.size, 'the tail import advances the v2 cursor to EOF');
    const texts = v2Texts();
    assert.ok(texts.includes('v2 codex second prompt') && texts.includes('v2 codex second answer'),
      'the second canonical turn is committed');

    assert.deepEqual(await api._conversationImportCandidates([entry], watermark), [],
      'discovery converges once the committed cursor reaches the physical size');
  });
});

test('a v2 compact pair owns distinct live/archive cursors and stays converged', async () => {
  await withV2Ingest(async () => {
    const dir = path.join(tmp, '.claude', 'projects', '-tmp-v2-pair');
    fs.mkdirSync(dir, { recursive: true });
    const pairSid = 'a0a00000-0000-4000-8000-00000000d7a7';
    const file = path.join(dir, `${pairSid}.jsonl`);
    fs.writeFileSync(file + '.bak', jsonl([
      cu('v2 pair before', '2026-11-09T15:00:01Z'),
      ca('v2 pair before answer', '2026-11-09T15:00:02Z'),
    ]));
    fs.writeFileSync(file, jsonl([
      cu('v2 pair after', '2026-11-09T16:00:01Z'),
      ca('v2 pair after answer', '2026-11-09T16:00:02Z'),
    ]));
    assert.equal(await api.importSessionFile(file, CWD, '-tmp-v2-pair'), true);

    const live = cursorRow(`claude:${pairSid}`);
    const archive = cursorRow(`claude:${pairSid}:bak`);
    assert.ok(live && archive, 'each physical member owns its own v2 cursor row');
    assert.equal(live.byte_offset, fs.statSync(file).size);
    assert.equal(archive.byte_offset, fs.statSync(`${file}.bak`).size);
    assert.equal(displayFileSize(pairSid), live.byte_offset + archive.byte_offset);

    const entry = { filePath: file, projectPath: CWD, projectEntry: '-tmp-v2-pair', sessionId: pairSid };
    assert.deepEqual(
      await api._conversationImportCandidates([entry], fs.statSync(file).mtimeMs + 60_000),
      [],
      'a fully committed compact pair is not re-imported',
    );
    const discoverySize = require('../lib/conversation-discovery-size');
    assert.equal(discoverySize.committedBytesForCandidate(db.getDb(), {
      provider: 'claude', agentSessionId: pairSid, filePath: file, hasCompactSibling: true,
    }), live.byte_offset + archive.byte_offset, 'the pair sums its own two cursors');
    assert.equal(discoverySize.committedBytesForCandidate(db.getDb(), {
      provider: 'claude', agentSessionId: pairSid, filePath: `${file}.bak`, hasCompactSibling: false,
    }), archive.byte_offset, 'the archive candidate is addressed by its own cursor alone');
  });
});

test('committed bytes come from the candidate\'s own cursor rows only', async () => {
  const discoverySize = require('../lib/conversation-discovery-size');
  const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
  const handle = db.getDb();
  const dir = path.join(tmp, '.claude', 'projects', '-tmp-v2-boundary');
  fs.mkdirSync(dir, { recursive: true });
  const selftest = 'a0a00000-0000-4000-8000-00000000d3c3';
  const file = path.join(dir, `${selftest}.jsonl`);
  fs.writeFileSync(file, jsonl([cu('boundary prompt', '2026-11-09T14:00:01Z')]));
  const physical = fs.statSync(file).size;

  const seedCursor = (sourceId, provider, byteOffset) => commitConversationBatchV2(handle, {
    items: [],
    cursor: { sourceId, provider, sourceFingerprint: 'v2-boundary-fp', byteOffset, sourceSize: byteOffset, parserVersion: 1 },
    nowMs: 1_700_000_000_000,
  });

  // (a) byte-complete native source: committed == physical, so nothing is pending.
  seedCursor(`claude:${selftest}`, 'claude', physical);
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'claude', agentSessionId: selftest, filePath: file, hasCompactSibling: false,
  }), physical, 'a byte-complete source reports its committed bytes');

  // (b) zero is valid evidence, not a fallback: the whole file is pending.
  seedCursor(`claude:${selftest}`, 'claude', 0);
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'claude', agentSessionId: selftest, filePath: file, hasCompactSibling: false,
  }), 0, 'a committed zero cursor is evidence, never a display-size fallback');

  // (c) no v2 cursor row at all -> no evidence; the caller keeps its display-size behavior. The
  //     metadata comes from a REAL legacy ingest (flag pinned off), and the absence of v2 evidence is
  //     asserted AFTER that setup and BEFORE discovery, so the integration assertion below cannot
  //     pass on a cursor row this setup created.
  const legacyOnly = 'a0a00000-0000-4000-8000-00000000d4d4';
  const legacyFile = path.join(dir, `${legacyOnly}.jsonl`);
  fs.writeFileSync(legacyFile, jsonl([cu('legacy prompt', '2026-11-09T14:30:01Z')]));
  await withLegacyIngest(async () => {
    assert.equal(await api.importSessionFile(legacyFile, CWD, '-tmp-v2-boundary'), true);
  });
  assert.equal(cursorRow(`claude:${legacyOnly}`), undefined, 'legacy ingest commits no v2 cursor row');
  const legacyStat = fs.statSync(legacyFile);
  stampDisplayEof(legacyOnly, legacyStat.size, new Date(legacyStat.mtimeMs).toISOString());
  const legacyEntry = { filePath: legacyFile, projectPath: CWD, projectEntry: '-tmp-v2-boundary', sessionId: legacyOnly };
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'claude', agentSessionId: legacyOnly, filePath: legacyFile, hasCompactSibling: false,
  }), null, 'an absent v2 cursor is no evidence');
  assert.deepEqual(await api._conversationImportCandidates([legacyEntry], legacyStat.mtimeMs), [],
    'a complete source with no v2 evidence keeps the display-size behavior (not re-imported)');

  // (d) physical compact cursor isolation: without a real `.bak` sibling the archive cursor that an
  //     older rotation left behind contributes nothing, and the pair ingest's distinct ids still add up.
  const pair = 'a0a00000-0000-4000-8000-00000000d5e5';
  const pairFile = path.join(dir, `${pair}.jsonl`);
  seedCursor(`claude:${pair}`, 'claude', 40);
  seedCursor(`claude:${pair}:bak`, 'claude', 900);
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'claude', agentSessionId: pair, filePath: pairFile, hasCompactSibling: false,
  }), 40, 'a stale archive cursor is not counted without its own physical sibling');
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'claude', agentSessionId: pair, filePath: pairFile, hasCompactSibling: true,
  }), 940, 'the archive member is paired only while its physical sibling exists');
  // A `.jsonl.bak` candidate is addressed by its own cursor, never the live member's.
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'claude', agentSessionId: pair, filePath: `${pairFile}.bak`, hasCompactSibling: false,
  }), 900, 'the archive candidate uses only its own cursor');

  // A model label is never a source identity: codex cursors are addressed by their native prefix.
  const codexOnly = 'a0a00000-0000-4000-8000-00000000d6f6';
  seedCursor(`codex:${codexOnly}`, 'openai', 7);
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'codex', agentSessionId: codexOnly, filePath: path.join(dir, `${codexOnly}.jsonl`), hasCompactSibling: false,
  }), 7, 'codex is addressed by its native provider prefix, never by the stored model label');
  assert.equal(discoverySize.committedBytesForCandidate(handle, {
    provider: 'memda', agentSessionId: codexOnly, filePath: path.join(dir, `${codexOnly}.jsonl`), hasCompactSibling: false,
  }), null, 'non-native providers keep the display path');

  // (e) the display-size fallback is for a genuinely absent v2 table ONLY. Every other read failure
  //     must reach the caller (its existing candidate error path) instead of reading as "nothing
  //     committed", which would look exactly like a fresh, converged session.
  const Database = require('better-sqlite3');
  const bareStore = new Database(':memory:');
  try {
    assert.equal(discoverySize.committedBytesForCandidate(bareStore, {
      provider: 'claude', agentSessionId: selftest, filePath: file, hasCompactSibling: false,
    }), null, 'a store without the v2 cursor table is no evidence');
  } finally {
    bareStore.close();
  }
  const busyError = new Error('database is locked');
  busyError.code = 'SQLITE_BUSY';
  assert.throws(() => discoverySize.committedBytesForCandidate({ prepare() { throw busyError; } }, {
    provider: 'claude', agentSessionId: selftest, filePath: file, hasCompactSibling: false,
  }), (error) => error.code === 'SQLITE_BUSY', 'a busy store must not read as no evidence');
  assert.throws(() => discoverySize.committedBytesForCandidate({
    prepare() { throw new Error('unexpected statement failure'); },
  }, {
    provider: 'codex', agentSessionId: codexOnly, filePath: path.join(dir, `${codexOnly}.jsonl`), hasCompactSibling: true,
  }), /unexpected statement failure/, 'an unrelated read failure must reach the caller');
});

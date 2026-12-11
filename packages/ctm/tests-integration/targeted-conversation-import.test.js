'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

let tmp;
let savedEnv;
let db;
let api;

function jsonl(rows) {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n';
}

function claudeUser(text, timestamp) {
  return { type: 'user', message: { role: 'user', content: text }, timestamp };
}

function claudeAssistant(text, timestamp) {
  return {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    timestamp,
    parentUuid: 'parent-1',
  };
}

before(() => {
  savedEnv = { ...process.env };
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-targeted-import-')));
  process.env.CTM_SKIP_DOTENV = '1';
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.CTM_COOP_SCHEDULER = '1';
  process.env.CTM_IMPORT_CHUNK_MIN_BYTES = String(1024 * 1024 * 1024);
  process.env.CTM_IMPORT_CHUNK_MIN_MSGS = String(1024 * 1024);
  // v23: the S2 row store is gone; the test harness must opt into the v2 ingest path
  // a running CTM always takes (lib/transcript-store.js _conversationV2Enabled).
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  delete require.cache[require.resolve('../db')];
  delete require.cache[require.resolve('../api-prompts')];
  db = require('../db');
  db.initDb(path.join(tmp, 'task-manager.db'));
  api = require('../api-prompts');
});

after(() => {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  delete require.cache[require.resolve('../api-prompts')];
  delete require.cache[require.resolve('../db')];
  process.env = savedEnv;
});

test('targeted import advances transcript cursor rows for a linked source id without legacy blob', async () => {
  const ctmId = 'bbbb0000-1111-2222-3333-444444444444';
  const agentId = 'aaaa0000-1111-2222-3333-444444444444';
  const projectPath = path.join(tmp, 'worktree');
  const projectEntry = '-tmp-worktree';
  const projectDir = path.join(tmp, '.claude', 'projects', projectEntry);
  fs.mkdirSync(projectDir, { recursive: true });
  const filePath = path.join(projectDir, `${agentId}.jsonl`);
  fs.writeFileSync(filePath, jsonl([
    claudeUser('first prompt', '2026-06-27T10:00:00.000Z'),
    claudeAssistant('first answer', '2026-06-27T10:00:01.000Z'),
  ]));
  const stat = fs.statSync(filePath);

  db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id, provider, project_path, cwd, title) VALUES (?, ?, ?, ?, ?)')
    .run(ctmId, 'claude', projectPath, projectPath, 'targeted');
  db.dbFor('agent_sessions').prepare(
    `INSERT INTO agent_sessions
       (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, file_size, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(agentId, ctmId, 'claude', projectPath, filePath, stat.size, stat.mtime.toISOString());

  assert.equal(
    db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_conversations'").get(),
    undefined,
    'fixture starts without the retired conversation table'
  );

  const result = await api.importConversationSources({ sourceIds: [agentId] });
  assert.equal(result.imported, 1);
  assert.equal(result.scanned, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.results[0].cursorOnly, true);
  assert.equal(result.results[0].error, undefined,
    'an unregistered cursor source must not reference branch-local observed state');

  assert.equal(
    db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_conversations'").get(),
    undefined,
    'targeted cursor import must not recreate the retired conversation table'
  );
  const rowCount = db.countSessionMessageRows(ctmId);
  assert.equal(rowCount, 2, 'targeted import writes canonical message rows under the CTM session id');
  const cursor = db.getDb().prepare('SELECT offset, size FROM transcript_files WHERE agent_session_id = ?').get(agentId);
  assert.ok(cursor, 'targeted import writes transcript cursor');
  assert.equal(cursor.offset, stat.size, 'cursor catches up to EOF');
  assert.equal(cursor.size, stat.size, 'cursor records live source size');
  assert.equal(db.sessionContentRowsAvailable(ctmId), true, 'row store is available after cursor catch-up');
});

test('targeted import reports unresolved source ids without throwing', async () => {
  const result = await api.importConversationSources({ sourceIds: ['missing-source-id'] });
  assert.equal(result.imported, 0);
  assert.equal(result.scanned, 0);
  assert.equal(result.missing, 1);
  assert.equal(result.results[0].reason, 'no-agent-session');
});

test('targeted import recovers from a durable transcript cursor when agent identity was pruned', async () => {
  const ctmId = 'cccc0000-1111-2222-3333-444444444444';
  const agentId = 'dddd0000-1111-2222-3333-444444444444';
  const projectPath = path.join(tmp, 'cursor-only-worktree');
  const filePath = path.join(tmp, 'cursor-only', `${agentId}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, jsonl([
    claudeUser('cursor-only prompt', '2026-06-27T10:00:00.000Z'),
    claudeAssistant('cursor-only answer', '2026-06-27T10:00:01.000Z'),
  ]));
  const stat = fs.statSync(filePath);

  db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id, provider, project_path, cwd, title) VALUES (?, ?, ?, ?, ?)')
    .run(ctmId, 'claude', projectPath, projectPath, 'cursor-only recovery');
  db.getDb().prepare(
    `INSERT INTO transcript_files
       (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms, offset, status)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'ok')`,
  ).run(filePath, agentId, ctmId, 'claude', stat.size, stat.mtimeMs);

  const result = await api.importConversationSources({ sourceIds: [agentId] });
  assert.equal(result.imported, 1);
  assert.equal(result.missing, 0);
  assert.equal(result.results[0].reason, undefined);
  assert.equal(
    db.countSessionMessageRows(ctmId),
    2,
    'the transcript cursor is sufficient to reconstruct canonical conversation rows',
  );
});

test('owner import ignores a pathless identity placeholder when a provider transcript exists', async () => {
  const ctmId = 'bbbb0000-1111-2222-3333-444444444444';
  const agentId = 'aaaa0000-1111-2222-3333-444444444444';
  const filePath = db.dbFor('agent_sessions').prepare(
    'SELECT jsonl_path FROM agent_sessions WHERE agent_session_id = ?',
  ).get(agentId).jsonl_path;

  db.dbFor('agent_sessions').prepare(
    `INSERT INTO agent_sessions
       (agent_session_id, ctm_session_id, provider, project_path, jsonl_path)
     VALUES (?, ?, ?, ?, '')`,
  ).run(ctmId, ctmId, '', path.dirname(filePath));
  fs.appendFileSync(filePath, jsonl([
    claudeUser('owner prompt', '2026-06-27T10:00:02.000Z'),
    claudeAssistant('owner answer', '2026-06-27T10:00:03.000Z'),
  ]));

  const result = await api.importConversationSources({ sourceIds: [ctmId] });
  assert.equal(result.imported, 1);
  assert.equal(result.missing, 0);
  assert.equal(result.results.some((row) => row.reason === 'no-jsonl-path'), false);
  assert.equal(
    db.countSessionMessageRows(ctmId),
    4,
  );
});

test('targeted transcript import yields to pending interactive work and reports durable redrive debt', async () => {
  const ctmId = 'bbbb0000-1111-2222-3333-444444444444';
  const agentId = 'aaaa0000-1111-2222-3333-444444444444';
  const filePath = db.dbFor('agent_sessions').prepare(
    'SELECT jsonl_path FROM agent_sessions WHERE agent_session_id = ?',
  ).get(agentId).jsonl_path;
  const initialRowCount = db.countSessionMessageRows(ctmId);
  // v23/v2: an import slice is bounded by BYTES (transcriptMaxBytes, floor 256 KiB), not by a
  // message-count chunk (the retired CTM_TRANSCRIPT_INGEST_CHUNK knob). Twelve ~40 KiB messages
  // (~480 KiB) cannot fit one 256 KiB slice, so the first import must stop early and report
  // durable redrive debt; the redrive loop below must then converge.
  const padding = 'x'.repeat(40 * 1024);
  try {
    fs.appendFileSync(filePath, jsonl(Array.from({ length: 12 }, (_, index) => (
      index % 2 === 0
        ? claudeUser(`yield prompt ${index} ${padding}`, `2026-06-27T10:01:${String(index).padStart(2, '0')}.000Z`)
        : claudeAssistant(`yield answer ${index} ${padding}`, `2026-06-27T10:01:${String(index).padStart(2, '0')}.000Z`)
    ))));
    const yielded = await api.importConversationSources({
      sourceIds: [agentId],
      transcriptMaxBytes: 256 * 1024,
    });
    assert.equal(yielded.hasMore, true);
    assert.equal(yielded.results[0].partial, true);
    assert.ok(yielded.results[0].parsed < 12, 'one byte-bounded slice runs before the redrive');

    db.closeDb({ checkpointMode: 'NONE' });
    db.initDb(path.join(tmp, 'task-manager.db'));

    let completed;
    let redrives = 0;
    do {
      completed = await api.importConversationSources({ sourceIds: [agentId] });
      redrives += 1;
    } while (completed.hasMore && redrives < 10);
    assert.equal(completed.hasMore, false);
    assert.ok(redrives >= 1 && redrives < 10, 'bounded slices converge through durable redrive');
    assert.equal(
      db.countSessionMessageRows(ctmId),
      initialRowCount + 12,
    );
    // v2 identity is the stable key (UNIQUE per session), so a redriven slice can only
    // re-place an existing item, never duplicate it -- the exact count above proves it.
    const cursor = db.getDb().prepare(
      'SELECT offset, size, partial_line FROM transcript_files WHERE agent_session_id=?',
    ).get(agentId);
    assert.equal(cursor.offset, cursor.size, 'restart resume reaches EOF');
    assert.equal(cursor.partial_line, '');
  } finally {
  }
});

test('a transcript_files row whose file is gone is a permanent skip, not freshness debt', async () => {
  const ctmId = 'eeee0000-1111-2222-3333-444444444444';
  const agentId = 'ffff0000-1111-2222-3333-444444444444';
  const projectPath = path.join(tmp, 'gone-worktree');
  const filePath = path.join(tmp, 'gone', `${agentId}.jsonl`);
  db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id, provider, project_path, cwd, title) VALUES (?, ?, ?, ?, ?)')
    .run(ctmId, 'claude', projectPath, projectPath, 'gone transcript');
  db.getDb().prepare(
    `INSERT INTO transcript_files
       (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms, offset, status)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'ok')`,
  ).run(filePath, agentId, ctmId, 'claude', 10, Date.now());

  const result = await api.importConversationSources({ sourceIds: [agentId] });
  assert.equal(result.completed, true);
  assert.equal(result.skipped, 'missing-file');
  assert.equal(result.missing, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.hasMore, false);
  assert.deepEqual(
    result.results.map(({ reason, permanent }) => ({ reason, permanent })),
    [{ reason: 'missing-file', permanent: true }],
  );

  // Once the file reappears the same seed imports as before.
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, jsonl([
    claudeUser('restored prompt', '2026-06-27T11:00:00.000Z'),
    claudeAssistant('restored answer', '2026-06-27T11:00:01.000Z'),
  ]));
  const again = await api.importConversationSources({ sourceIds: [agentId] });
  assert.equal(again.imported, 1);
  assert.equal(again.skipped, undefined);
});

test('registry-debt drain deletes the debt row of a source whose file is gone instead of re-marking it on a 250 ms retry', async () => {
  const registry = require('../lib/conversation-source-registry');
  const ctmId = '11110000-1111-2222-3333-444444444444';
  const agentId = '22220000-1111-2222-3333-444444444444';
  const filePath = path.join(tmp, 'gone-debt', `${agentId}.jsonl`);
  db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id, provider, project_path, cwd, title) VALUES (?, ?, ?, ?, ?)')
    .run(ctmId, 'claude', tmp, tmp, 'gone debt');
  db.getDb().prepare(
    `INSERT INTO transcript_files
       (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms, offset, status)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'ok')`,
  ).run(filePath, agentId, ctmId, 'claude', 10, Date.now());
  const sourceId = `claude:${agentId}`;
  registry.enrollConversationSource(db.getDb(), {
    sourceId, provider: 'claude', adapterKind: 'compound-log', canonicalSessionId: agentId,
    logicalSessionKey: agentId, lineageGroup: sourceId, parserVersion: 1,
  });
  registry.upsertConversationSourceMember(db.getDb(), sourceId, {
    memberId: 'ctm-jsonl', locator: filePath, role: 'active', generation: 1,
    fingerprint: 'gone', byteCursor: 0, observedSize: 10, observedMtimeMs: Date.now(),
  });
  registry.markConversationSourceDebt(db.getDb(), sourceId, {
    memberId: 'ctm-jsonl', reason: 'source-observed', priority: 5, observedHwm: {}, notBeforeMs: 0,
  });
  await api._drainConversationSourceDebt({ limit: 20 });
  const count = () => db.getDb().prepare('SELECT COUNT(*) AS n FROM conversation_source_debt WHERE source_id=?').get(sourceId).n;
  assert.equal(count(), 0, 'the debt row is deleted, not retried or quarantined');
  registry.markConversationSourceDebt(db.getDb(), sourceId, {
    memberId: 'ctm-jsonl', reason: 'source-observed', priority: 5, observedHwm: {}, notBeforeMs: 0,
  });
  const again = db.getDb().prepare('SELECT quarantined, attempts FROM conversation_source_debt WHERE source_id=?').get(sourceId);
  assert.equal(again.quarantined, 0, 're-entry works after the file comes back');
  assert.equal(again.attempts, 0);
});

test('a debt mark that lands after the drain claimed the row survives the drain\'s delete (notAfterMs)', () => {
  const registry = require('../lib/conversation-source-registry');
  const sourceId = 'claude:33330000-1111-2222-3333-444444444444';
  registry.enrollConversationSource(db.getDb(), {
    sourceId, provider: 'claude', adapterKind: 'compound-log', canonicalSessionId: '33330000-1111-2222-3333-444444444444',
    logicalSessionKey: sourceId, lineageGroup: sourceId, parserVersion: 1,
  });
  const mark = (nowMs) => registry.markConversationSourceDebt(db.getDb(), sourceId, { memberId: 'ctm-jsonl', reason: 'source-observed', priority: 5, observedHwm: {}, notBeforeMs: 0, nowMs });
  const rows = () => db.getDb().prepare('SELECT updated_at_ms AS at FROM conversation_source_debt WHERE source_id=?').all(sourceId);
  mark(1000);
  const claimedAt = registry.listConversationSourceDebt(db.getDb(), { nowMs: 5000 }).find((r) => r.sourceId === sourceId).updatedAtMs;
  assert.equal(claimedAt, 1000);
  mark(2000); // lands while the drain's import runs
  assert.equal(registry.clearConversationSourceDebt(db.getDb(), sourceId, { notAfterMs: claimedAt }), 0, 'the newer mark is not wiped');
  assert.equal(rows().length, 1);
  assert.equal(registry.clearConversationSourceDebt(db.getDb(), sourceId, { notAfterMs: 2000 }), 1, 'an unchanged claim is cleared');
  mark(3000);
  assert.equal(registry.clearConversationSourceDebt(db.getDb(), sourceId), 1, 'the unbounded form still deletes unconditionally');
});

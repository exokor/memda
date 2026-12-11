'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
  readConversationItemsV2,
} = require('../lib/conversation-store-v2');
const { ensureTranscriptTables, ingestJsonlFile } = require('../lib/transcript-store');

function jsonl(...rows) {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function totalChanges(db) {
  return Number(db.prepare('SELECT total_changes() AS n').get().n);
}

function canaryHits(db, canaries) {
  const hits = [];
  const tables = db.prepare(`
    SELECT name FROM sqlite_master
     WHERE type='table' AND name NOT LIKE 'sqlite_%'
  `).all();
  for (const { name } of tables) {
    let columns;
    try {
      columns = db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all()
        .filter((column) => /TEXT|BLOB/i.test(String(column.type || '')));
    } catch {
      continue;
    }
    for (const column of columns) {
      for (const canary of canaries) {
        let found = null;
        try {
          found = db.prepare(
            `SELECT 1 FROM ${JSON.stringify(name)} WHERE instr(CAST(${JSON.stringify(column.name)} AS TEXT), ?) > 0 LIMIT 1`,
          ).get(canary);
        } catch {}
        if (found) hits.push(`${name}.${column.name}:${canary}`);
      }
    }
  }
  return hits;
}

test('production transcript ingress stores only admitted text and exact replay writes nothing', (t) => {
  const oldFlag = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-v2-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => {
    if (oldFlag === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = oldFlag;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureConversationStoreV2(db);

  const source = path.join(dir, 'session-v2.jsonl');
  fs.writeFileSync(source, jsonl(
    {
      type: 'user',
      uuid: 'u-1',
      timestamp: '2026-08-11T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'PROMPT_KEEP' }] },
    },
    {
      type: 'assistant',
      parentUuid: 'u-1',
      timestamp: '2026-08-11T10:00:01.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'WORKING_CANARY' },
          { type: 'tool_use', id: 'call-SECRET_ID', name: 'Shell_CANARY', input: { cmd: 'TOOL_SECRET' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-08-11T10:00:02.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-SECRET_ID', content: 'RESULT_SECRET' }],
      },
    },
    {
      type: 'assistant',
      parentUuid: 'u-1',
      timestamp: '2026-08-11T10:00:03.000Z',
      message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'FINAL_KEEP' }] },
    },
  ));

  const options = {
    filePath: source,
    provider: 'claude',
    agentSessionId: 'session-v2',
    ctmSessionId: 'ctm-v2',
  };
  const first = ingestJsonlFile(db, options);
  assert.equal(first.partial, false);
  // Conversation-view: an assistant entry's NON-TERMINAL text is durable
  // as `assistant_progress`. Tool rows are NOT conversation rows (a user ruling):
  // no activity line, and tool INPUTS and OUTPUTS stay out -- that
  // is what the canary scan below still proves.
  assert.equal(first.conversationV2.contentChanges, 3);
  assert.deepEqual(
    readConversationItemsV2(db, { sessionId: 'ctm-v2' }).map(({ kind, text }) => [kind, text]),
    [
      ['user_prompt', 'PROMPT_KEEP'],
      ['assistant_progress', 'WORKING_CANARY'],
      ['assistant_final', 'FINAL_KEEP'],
    ],
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_events').get().n, 0);
  const hasLegacyRows = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'",
  ).get();
  assert.equal(hasLegacyRows ? db.prepare('SELECT COUNT(*) AS n FROM session_message_rows').get().n : 0, 0);
  assert.equal(db.prepare('SELECT partial_line FROM transcript_files WHERE jsonl_path=?').get(source).partial_line, '');
  // The payload canaries -- tool input, tool output, provider call id -- must
  // never reach the store. The assistant's own progress text and the tool NAME
  // are conversation content under the ruling and are asserted above instead.
  assert.deepEqual(canaryHits(db, [
    'TOOL_SECRET', 'RESULT_SECRET', 'call-SECRET_ID',
  ]), []);

  const beforeReplay = totalChanges(db);
  const replay = ingestJsonlFile(db, options);
  assert.equal(replay.conversationV2.result, 'noop');
  assert.equal(totalChanges(db), beforeReplay, 'an exact EOF replay changes no SQLite row');

  const touched = new Date(Date.now() + 2_000);
  fs.utimesSync(source, touched, touched);
  const beforeTouchReplay = totalChanges(db);
  const touchReplay = ingestJsonlFile(db, options);
  assert.equal(touchReplay.conversationV2.result, 'noop');
  assert.equal(totalChanges(db), beforeTouchReplay, 'mtime-only touch is not durable progress');

  const ftsBefore = db.prepare(
    "SELECT value FROM conversation_storage_metrics_v2 WHERE metric='fts_insert'",
  ).get().value;
  const outboxBefore = db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n;
  fs.appendFileSync(source, jsonl({
    type: 'user',
    timestamp: '2026-08-11T10:00:04.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'APPENDED_RESULT_SECRET' }] },
  }));
  const rejectedOnly = ingestJsonlFile(db, options);
  assert.equal(rejectedOnly.conversationV2.result, 'cursor_only');
  assert.equal(rejectedOnly.conversationV2.contentChanges, 0);
  assert.equal(db.prepare("SELECT value FROM conversation_storage_metrics_v2 WHERE metric='fts_insert'").get().value, ftsBefore);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n, outboxBefore);
  assert.deepEqual(canaryHits(db, ['APPENDED_RESULT_SECRET']), []);

  const beforeRejectedReplay = totalChanges(db);
  assert.equal(ingestJsonlFile(db, options).conversationV2.result, 'noop');
  assert.equal(totalChanges(db), beforeRejectedReplay);
});

test('Codex final echo does not block later prompts or cursor progress', (t) => {
  const oldFlag = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-v2-codex-final-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => {
    if (oldFlag === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = oldFlag;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureConversationStoreV2(db);

  const source = path.join(dir, 'rollout-codex-final-echo.jsonl');
  const finalText = 'Storage migration completed.';
  fs.writeFileSync(source, jsonl(
    {
      timestamp: '2026-08-12T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'codex-final-echo', originator: 'codex-tui' },
    },
    {
      timestamp: '2026-08-12T10:00:01.000Z',
      ordinal: 1,
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg-final',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: finalText }],
      },
    },
    {
      timestamp: '2026-08-12T10:00:01.025Z',
      ordinal: 2,
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-final',
        last_agent_message: finalText,
      },
    },
    {
      timestamp: '2026-08-12T10:00:02.000Z',
      ordinal: 3,
      type: 'event_msg',
      payload: { type: 'user_message', message: 'continue' },
    },
  ));

  const result = ingestJsonlFile(db, {
    filePath: source,
    provider: 'codex',
    agentSessionId: 'codex-final-echo',
    ctmSessionId: 'ctm-codex-final-echo',
  });
  const sourceSize = fs.statSync(source).size;

  assert.equal(result.partial, false);
  assert.equal(result.offset, sourceSize);
  assert.deepEqual(
    readConversationItemsV2(db, { sessionId: 'ctm-codex-final-echo' })
      .map(({ kind, text }) => [kind, text]),
    [['assistant_final', finalText], ['user_prompt', 'continue']],
  );
  assert.equal(db.prepare(`SELECT byte_offset FROM conversation_ingest_cursor_v2
    WHERE source_id='codex:codex-final-echo'`).get().byte_offset, sourceSize);
});

test('oversized Codex tool record streams past without blocking later prompts', (t) => {
  const oldFlag = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-v2-codex-oversized-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => {
    if (oldFlag === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = oldFlag;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureConversationStoreV2(db);

  const source = path.join(dir, 'rollout-codex-oversized-tool.jsonl');
  const toolCanary = 'OVERSIZED_TOOL_OUTPUT_CANARY';
  fs.writeFileSync(source, jsonl(
    {
      timestamp: '2026-08-12T10:00:00.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'before tool' },
    },
    {
      timestamp: '2026-08-12T10:00:01.000Z',
      ordinal: 2,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          id: 'exec-oversized',
          command: ['/bin/zsh', '-lc', 'npm test'],
          status: 'completed',
          stdout: toolCanary.repeat(8_000),
          stderr: '',
        },
      },
    },
    {
      timestamp: '2026-08-12T10:00:02.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'continue' },
    },
  ));

  const options = {
    filePath: source,
    provider: 'codex',
    agentSessionId: 'codex-oversized-tool',
    ctmSessionId: 'ctm-codex-oversized-tool',
    maxBytes: 32 * 1024,
  };
  const offsets = [];
  let result;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    result = ingestJsonlFile(db, options);
    offsets.push(result.offset);
    if (!result.partial) break;
  }
  const sourceSize = fs.statSync(source).size;

  assert.equal(result.partial, false, `ingest stalled at offsets ${offsets.join(', ')}`);
  assert.equal(result.offset, sourceSize);
  assert.equal(offsets.every((offset, index) => index === 0 || offset > offsets[index - 1]), true);
  assert.deepEqual(
    readConversationItemsV2(db, { sessionId: 'ctm-codex-oversized-tool' })
      .map(({ kind, text }) => [kind, text]),
    [['user_prompt', 'before tool'], ['user_prompt', 'continue']],
  );
  assert.deepEqual(canaryHits(db, [toolCanary]), []);
});

test('source catch-up coalesces migration overlap and preserves chronological latest prompt', (t) => {
  const oldFlag = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-v2-overlap-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => {
    if (oldFlag === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = oldFlag;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureConversationStoreV2(db);

  const sessionId = 'ctm-codex-migration-overlap';
  const firstTimestamp = '2026-08-12T10:00:00.000Z';
  commitConversationBatchV2(db, {
    items: [{
      stableKey: 'legacy-migration-key',
      sessionId,
      turnId: 'legacy-turn',
      kind: 'user_prompt',
      provenance: 'human',
      text: 'already migrated prompt',
      provider: 'openai',
      model: null,
      createdAtMs: Date.parse(firstTimestamp),
      positionKey: `0:${firstTimestamp}:legacy-row`,
    }],
    cursor: {
      sourceId: 'migration:session_message_rows:v2',
      provider: 'host',
      sourceFingerprint: 'legacy-v2',
      byteOffset: 1,
      sourceSize: 1,
      parserVersion: 2,
    },
  });

  const source = path.join(dir, 'rollout-codex-migration-overlap.jsonl');
  fs.writeFileSync(source, jsonl(
    {
      timestamp: firstTimestamp,
      type: 'event_msg',
      payload: { type: 'user_message', message: 'already migrated prompt' },
    },
    {
      timestamp: '2026-08-12T10:01:00.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'continue' },
    },
  ));
  ingestJsonlFile(db, {
    filePath: source,
    provider: 'codex',
    agentSessionId: 'codex-migration-overlap',
    ctmSessionId: sessionId,
  });

  assert.deepEqual(
    readConversationItemsV2(db, { sessionId }).map(({ kind, text }) => [kind, text]),
    [['user_prompt', 'already migrated prompt'], ['user_prompt', 'continue']],
  );
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM conversation_text_items_v2
    WHERE session_id=?`).get(sessionId).n, 2);
});

// A tool call is never a conversation row (a user ruling). The durable
// ingest parser (parseTranscriptTail) must not even MATERIALIZE tool rows for
// the adapter to discard — while messagesFromEntry, which the terminal-formatted
// history still reads, keeps producing them for that surface.
test('the durable ingest parser never materializes a tool row (claude, codex, memda)', () => {
  const pathMod = path;
  const transcriptStore = require('../lib/transcript-store');
  const claudeUserEntry = (text, extra = {}) => ({ type: 'user', uuid: 'u-1', message: { role: 'user', content: [{ type: 'text', text }] }, ...extra });
  const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'ctm-ingest-no-tool-rows-'));
  const TOOL_KINDS = new Set(['tool_call', 'tool_result', 'shell', 'patch', 'web_search']);
  const ts = (n) => `2026-09-21T00:00:0${n}.000Z`;
  const claudeLines = [
    claudeUserEntry('run the tests', { uuid: 'u-1', timestamp: ts(0) }),
    { type: 'assistant', uuid: 'a-1', parentUuid: 'u-1', timestamp: ts(1), message: { role: 'assistant', model: 'claude-x',
      content: [{ type: 'text', text: 'Running them now.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', uuid: 'u-2', parentUuid: 'a-1', timestamp: ts(2), toolUseResult: { stdout: 'all 12 passed' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'all 12 passed' }] } },
    { type: 'assistant', uuid: 'a-2', parentUuid: 'u-2', timestamp: ts(3), message: { role: 'assistant', model: 'claude-x',
      content: [{ type: 'text', text: 'All 12 passed.' }] } },
  ];
  const codexLines = [
    { type: 'response_item', timestamp: ts(0), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list files' }] } },
    { type: 'response_item', timestamp: ts(1), payload: { type: 'function_call', name: 'shell', call_id: 'c-1', arguments: JSON.stringify({ command: ['ls'] }) } },
    { type: 'response_item', timestamp: ts(2), payload: { type: 'function_call_output', call_id: 'c-1', output: 'a.js\nb.js' } },
    { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two files.' }] } },
  ];
  const memdaLines = [
    { type: 'user', provider: 'memda', content: 'hi', timestamp: ts(0) },
    { type: 'memda_part', partType: 'tool_call', data: { id: 't-1', name: 'search' }, timestamp: ts(1) },
    { type: 'memda_part', partType: 'tool_result', data: { id: 't-1', name: 'search', output: 'found' }, timestamp: ts(2) },
    { type: 'assistant', provider: 'memda', content: 'done', timestamp: ts(3) },
  ];
  const cases = [
    ['claude', 'claude-1.jsonl', claudeLines, ['user', 'assistant', 'assistant']],
    ['codex', 'rollout-1.jsonl', codexLines, ['user', 'assistant']],
    ['memda', 'memda-1.jsonl', memdaLines, ['user', 'assistant']],
  ];
  try {
    for (const [provider, name, lines, expectedRoles] of cases) {
      const filePath = pathMod.join(dir, name);
      fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      const parsed = transcriptStore.parseTranscriptTail({ filePath, provider, fromOffset: 0 });
      const roles = parsed.messages.map((m) => m.role);
      assert.deepEqual(roles, expectedRoles, `${provider}: the prose rows and nothing else`);
      for (const m of parsed.messages) {
        assert.ok(!TOOL_KINDS.has(m.metadata?.kind), `${provider}: no tool kind (${m.metadata?.kind})`);
        assert.doesNotMatch(m.text, /^\[Tool/, `${provider}: no tool token row`);
      }
    }
    // The terminal-formatted history still sees the tool call through messagesFromEntry.
    const direct = transcriptStore.messagesFromEntry(claudeLines[1], 'claude', {});
    assert.ok(direct.some((m) => m.metadata?.kind === 'tool_call'), 'messagesFromEntry keeps tool rows for the terminal history');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The real-JSONL prompt-origin ingestion + late-reconciliation contracts live
// in a helper (tests-integration/helpers/prompt-origin-ingest-contracts.js) and are registered ONCE
// here, so this tier gains no new .test file. Requiring the helper IS the registration.
require('./helpers/prompt-origin-ingest-contracts').registerPromptOriginIngestContracts();

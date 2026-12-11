'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const memdaTranscript = require('../lib/memda-transcript');
const semanticShape = (messages) => messages.map((message) => ({
  role: message.role,
  text: message.text || message.content,
}));

const line = (value) => `${JSON.stringify(value)}\n`;
function turn(index, parentUuid = null, prefix = '') {
  const userUuid = `${prefix}user-${index}`;
  const assistantUuid = `${prefix}assistant-${index}`;
  return [
    line({
      type: 'user', provider: 'memda', content: `${prefix}prompt ${index}`,
      timestamp: `2026-07-15T00:${String(index * 2).padStart(2, '0')}:00.000Z`,
      uuid: userUuid, parentUuid,
    }),
    line({
      type: 'assistant', provider: 'memda', content: `${prefix}answer ${index}`,
      timestamp: `2026-07-15T00:${String(index * 2 + 1).padStart(2, '0')}:00.000Z`,
      uuid: assistantUuid, parentUuid: userUuid,
    }),
  ].join('');
}

test('real Memda importer appends stable deltas and atomically reconciles rewrites', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-import-e2e-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  let db;
  try {
    process.env.CTM_DATA_DIR = dir;
    delete require.cache[require.resolve('../db')];
    delete require.cache[require.resolve('../db-owner-client')];
    delete require.cache[require.resolve('../api-prompts')];
    db = require('../db');
    const { importSessionFile } = require('../api-prompts');
    const { readMemdaCtmHistory, memdaHistoryForReview, _clearMemdaHistoryCache } = require('../lib/memda-ctm-history');
    const { getSelectedMemdaHistoryWindow } = require('../lib/session-messages-page');
    const { getConversationCursorV2 } = require('../lib/conversation-store-v2');
    db.initDb(path.join(dir, 'task-manager.db'));

    const sessionId = 'memda-giant-e2e-5555-4555-8555-555555555555';
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const meta = line({
      type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId,
      cwd: '/tmp/memda-giant', modelId: 'claude-opus-4-8', modelProvider: 'anthropic',
      timestamp: '2026-07-15T00:00:00.000Z',
    });
    fs.writeFileSync(filePath, meta + turn(0));
    assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), true);

    let parentUuid = 'assistant-0';
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      fs.appendFileSync(filePath, turn(cycle, parentUuid));
      assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), true);
      parentUuid = `assistant-${cycle}`;
    }
    const expected = memdaHistoryForReview(readMemdaCtmHistory(filePath));
    const firehoseDb = db.getDomainDb('firehose');
    const selected = getSelectedMemdaHistoryWindow(firehoseDb, { sessionId, limit: 100 });
    assert.equal(selected.sourceAuthority, 'v2');
    assert.deepEqual(semanticShape(selected.messages), semanticShape(expected));
    const stableHwm = getConversationCursorV2(firehoseDb, {
      sourceId: `memda:${sessionId}`, provider: 'memda',
    });
    assert.equal(stableHwm.byteOffset, fs.statSync(filePath).size);
    assert.equal(stableHwm.sourceSize, fs.statSync(filePath).size);

    const rewritten = meta + turn(20, null, 'rewritten-')
      + turn(21, 'rewritten-assistant-20', 'rewritten-')
      + turn(22, 'rewritten-assistant-21', 'rewritten-')
      + line({ type: 'memda_part', partType: 'context_snapshot', data: { snapshotId: 'padding'.repeat(100) } });
    fs.writeFileSync(filePath, rewritten);
    assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), true);
    _clearMemdaHistoryCache();
    const oneShotPath = path.join(dir, 'rewritten-one-shot.jsonl');
    fs.copyFileSync(filePath, oneShotPath);
    assert.deepEqual(
      semanticShape(getSelectedMemdaHistoryWindow(firehoseDb, { sessionId, limit: 100 }).messages),
      semanticShape(memdaHistoryForReview(readMemdaCtmHistory(oneShotPath))
        .filter((message) => message.role === 'user' || message.role === 'assistant')),
      'prefix mismatch falls back to a complete authoritative snapshot',
    );
  } finally {
    try { db?.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

'use strict';

// Conversation-view tail paging: a v4 tail page for a
// 3,000-row synthetic session, with the read pool saturated by 8 concurrent HWM op chains, still
// answers inside the client's abort budget (20 s, `_fetchConversationPage` timeoutMs) and is the
// same page the idle pool would have served. The pool is the REAL one (workers, transferred bytes,
// readonly DB handle); nothing here takes a slot-broker lease, so the harness's idle-sampler
// injection is not needed - the file runs under the runner's own slot and its only clock is the
// client's 20 s abort budget.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createReadPoolClient } = require('../lib/read-pool-client');
const { cloneDb } = require('../tests/helpers/temp-db');
const { _parseJsonlIntoMessages } = require('../lib/jsonl-conversation-parser');
const { commitProviderSnapshot } = require('../lib/conversation-provider-adapters');

const CLIENT_ABORT_MS = 20_000;
const TURNS = 1000;
const ROWS = TURNS * 3; // prompt + two answers per turn
const HWM_CHAINS = 8;
const HWM_OPS_PER_CHAIN = 6;
const SESSION_ID = 'v4-under-load-session';

let tmpDir;
let dbModule;
let pool;
let dbPath;

function buildJsonl() {
  const base = Date.parse('2026-09-20T10:00:00.000Z');
  const lines = [];
  let seq = 0;
  let parent = null;
  const push = (type, message, offsetMs) => {
    const uuid = `load-${String(++seq).padStart(6, '0')}`;
    lines.push(JSON.stringify({
      uuid, parentUuid: parent, sessionId: SESSION_ID, type, isSidechain: false,
      timestamp: new Date(base + offsetMs).toISOString(), message,
    }));
    parent = uuid;
  };
  for (let turn = 0; turn < TURNS; turn += 1) {
    const at = turn * 60_000;
    push('user', { role: 'user', content: [{ type: 'text', text: `Synthetic load prompt ${turn}.` }] }, at);
    for (let answer = 0; answer < 2; answer += 1) {
      push('assistant', {
        role: 'assistant', model: 'claude-fixture',
        content: [{ type: 'text', text: `Answer ${answer + 1} to load prompt ${turn}.` }],
      }, at + 1000 * (answer + 1));
    }
  }
  return lines.join('\n') + '\n';
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v4-under-load-'));
  const jsonlPath = path.join(tmpDir, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(jsonlPath, buildJsonl());
  const messages = [];
  _parseJsonlIntoMessages(fs.readFileSync(jsonlPath, 'utf8'), messages, { sourceFile: jsonlPath });
  assert.equal(messages.length, ROWS, 'the synthetic transcript parses into exactly 3,000 rows');

  dbModule = require('../db');
  cloneDb(tmpDir);
  dbPath = dbModule.getDbPath();
  await commitProviderSnapshot(dbModule, {
    storageAuthority: 'v2',
    sourceId: `claude:${SESSION_ID}`,
    provider: 'claude',
    adapterKind: 'jsonl',
    canonicalSessionId: SESSION_ID,
    parserVersion: 2,
    messages,
    observedHwm: { jsonlBytes: fs.statSync(jsonlPath).size },
    snapshotComplete: true,
    memberId: `${SESSION_ID}.jsonl`,
    memberOrder: 1,
  });
  // Checkpoint so the read-only worker handles see the committed rows without a -wal companion.
  dbModule.getDb().pragma('wal_checkpoint(TRUNCATE)');

  pool = createReadPoolClient({ size: 2, requestTimeoutMs: CLIENT_ABORT_MS });
  await pool.start();
});

test.after(async () => {
  if (pool) await pool.close();
  try { dbModule.closeDb(); } catch { /* expected: the fixture may have failed before opening */ }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function v4Request() {
  return pool.request('buildConversationPageV4', {
    dbPath, sessionId: SESSION_ID, limitTurns: 12, outline: false,
  }, { requestClass: 'interactive', timeoutMs: CLIENT_ABORT_MS });
}

function hwmRequest() {
  return pool.request('getSessionMessagesHwm', {
    dbPath, sessionId: SESSION_ID, ctmSessionId: SESSION_ID, preferRichProjection: true,
  }, { requestClass: 'interactive', timeoutMs: CLIENT_ABORT_MS });
}

function decodePage(result) {
  assert.ok(Buffer.isBuffer(result.__resultBuffer), 'the v4 op answers transferred bytes');
  return JSON.parse(result.__resultBuffer.toString('utf8'));
}

test('the v4 tail page of a 3,000-row session answers inside the client abort while 8 HWM chains saturate the pool', async () => {
  const idlePage = decodePage(await v4Request());
  assert.equal(idlePage.contractVersion, 4);
  assert.equal(idlePage.status, 'ready');
  assert.equal(idlePage.turns.length, 12);
  assert.equal(idlePage.turnCount, TURNS);
  assert.equal(idlePage.hasOlder, true);

  const hwmResults = [];
  const chains = Array.from({ length: HWM_CHAINS }, async () => {
    for (let i = 0; i < HWM_OPS_PER_CHAIN; i += 1) hwmResults.push(await hwmRequest());
  });
  // The request itself carries the client's abort budget (timeoutMs): a page slower than 20 s
  // rejects here with the pool's timeout instead of resolving, so resolving IS the assertion.
  const loadedPage = decodePage(await v4Request());
  await Promise.all(chains);
  assert.deepEqual(loadedPage.turns.map(turn => turn.turnId), idlePage.turns.map(turn => turn.turnId),
    'the loaded pool serves the same tail page as the idle pool');
  assert.equal(hwmResults.length, HWM_CHAINS * HWM_OPS_PER_CHAIN, 'every HWM op completed');
  for (const hwm of hwmResults) {
    assert.ok(Number(hwm.rowCount) > 0, 'each HWM op read the seeded rows');
  }
});

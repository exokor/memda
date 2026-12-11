'use strict';

// With zero coding-session rows in `memories`,
// every reader that used to return legacy coding-session memories still returns a row that
// lives only in conversation_projection_v2. Real temp brain; no server, no ports.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { commitConversationProjectionV2 } = require('../memory/conversation-projection-v2');
const chatRead = require('../lib/chat-read-operations');
const contextBuilder = require('../context/context-builder');
const { executeTool } = require('../mcp-server');

let tmpDir;
let savedEnv;
const KEY = 'recall-parity-key-1';
const CONV_ID = `conversation-v2:${KEY}`;

describe('coding-session recall parity (projection only, no ctm memories)', () => {
  before(() => {
    savedEnv = {
      MEMDA_CTM_API_DISABLED: process.env.MEMDA_CTM_API_DISABLED,
      MEMDA_MCP_LOOKUP_WORKER: process.env.MEMDA_MCP_LOOKUP_WORKER,
      CTM_DB_PATH: process.env.CTM_DB_PATH,
    };
    process.env.MEMDA_CTM_API_DISABLED = '1';
    process.env.MEMDA_MCP_LOOKUP_WORKER = '0';
    process.env.CTM_DB_PATH = path.join(os.tmpdir(), 'memda-recall-parity-no-such-ctm.db');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-recall-parity-'));
    brain.closeDb();
    brain.initDb(path.join(tmpDir, 'brain.db'));
    brain.setOwner('name', 'Test User');
    const createdAtMs = Date.parse('2026-04-29T10:00:01.000Z');
    commitConversationProjectionV2(brain.getDb(), [{
      stableKey: KEY, sessionId: 'codex:parity-session', turnId: 'turn-1', kind: 'user_prompt',
      provenance: 'human', text: 'Investigate the zebra-quartz allocator regression',
      provider: 'openai', model: null, createdAtMs,
      positionKey: `${String(createdAtMs).padStart(20, '0')}:0000000000000001`,
    }]);
    assert.equal(brain.getDb().prepare("SELECT count(*) AS n FROM memories WHERE source LIKE '%-jsonl' OR source='ctm'").get().n, 0);
  });

  after(() => {
    brain.closeDb();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('chat search_memories tool returns the projection row', async () => {
    const result = await chatRead.searchMemories(brain, { query: 'zebra-quartz' });
    assert.ok(result.ids.includes(CONV_ID));
    assert.ok(result.memories.some((m) => /zebra-quartz/.test(m.content)));
  });

  it('searchRelevantMemories returns the projection row', () => {
    const rows = contextBuilder.searchRelevantMemories('zebra-quartz allocator', 8);
    assert.ok(rows.some((m) => m.id === CONV_ID));
  });

  it('MCP search_memories returns the projection row', async () => {
    const out = await executeTool('search_memories', { query: 'zebra-quartz', limit: 5 });
    assert.ok(out.results.some((r) => JSON.stringify(r).includes('zebra-quartz')));
  });

  it('memda_lookup_context returns the projection row', async () => {
    const out = await executeTool('memda_lookup_context', { query: 'zebra-quartz allocator regression' });
    assert.ok(JSON.stringify(out).includes('zebra-quartz'), 'lookup context carries the projection text');
  });

  it('memda_search_sessions returns the projection row (conversation-v2: ids pass isSessionMemory)', async () => {
    const out = await executeTool('memda_search_sessions', { query: 'zebra-quartz', limit: 5, prefer_db: false });
    assert.equal(out.results.length, 1);
    assert.match(JSON.stringify(out.results[0]), /zebra-quartz/);
  });

  it('a projection row whose provider maps to no coding source still passes isSessionMemory', async () => {
    const createdAtMs = Date.parse('2026-04-29T11:00:00.000Z');
    commitConversationProjectionV2(brain.getDb(), [{
      stableKey: 'recall-parity-host-key', sessionId: 'host:parity-session', turnId: 'turn-2', kind: 'user_prompt',
      provenance: 'human', text: 'Gnu-pelican host provider prompt',
      provider: 'host', model: null, createdAtMs,
      positionKey: `${String(createdAtMs).padStart(20, '0')}:0000000000000002`,
    }]);
    const out = await executeTool('memda_search_sessions', { query: 'gnu-pelican', limit: 5, prefer_db: false });
    assert.equal(out.results.length, 1);
  });

  it('"zebra unrelatedword" matches from the match:any callers but not from searchMemories (AND)', async () => {
    const chat = await chatRead.searchMemories(brain, { query: 'zebra unrelatedword' });
    assert.ok(chat.ids.includes(CONV_ID), 'chat tool uses OR semantics');
    const ctx = contextBuilder.searchRelevantMemories('zebra unrelatedword', 8);
    assert.ok(ctx.some((m) => m.id === CONV_ID), 'context builder uses OR semantics');
    const andRows = brain.searchMemories({ query: 'zebra unrelatedword', limit: 10 });
    assert.equal(andRows.some((m) => m.id === CONV_ID), false, 'brain.searchMemories keeps AND semantics');
  });

  it('a non-coding source filter suppresses projection rows in the chat tool', async () => {
    const result = await chatRead.searchMemories(brain, { query: 'zebra-quartz', source: 'slack' });
    assert.equal(result.ids.includes(CONV_ID), false);
  });
});

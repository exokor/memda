'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const {
  estimateTokens,
  estimateMessagesTokens,
  estimateImageTokens,
  recordTokenEstimateFeedback,
  calibrationRatio,
} = require('../context/token-counter');
const { shouldCompact, compactToolResult, compactMessages, COMPACTION_THRESHOLD, KEEP_RECENT_MESSAGES } = require('../context/compactor');
const brain = require('../brain');

let testDir;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-compactor-test-'));
  const testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
  brain.setOwner('name', 'TestUser');
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

// --- Token Counter Tests ---

describe('Token Counter', () => {
  it('estimateTokens returns reasonable values for short text', () => {
    // "hello" = 5 chars -> 5/4 * 1.2 = 1.5 -> ceil = 2
    const tokens = estimateTokens('hello');
    assert.ok(tokens > 0);
    assert.ok(tokens < 10);
  });

  it('estimateTokens returns 0 for empty/null input', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens(null), 0);
    assert.equal(estimateTokens(undefined), 0);
  });

  it('estimateTokens scales with text length', () => {
    const short = estimateTokens('hi');
    const long = estimateTokens('a'.repeat(1000));
    assert.ok(long > short);
    // 1000 chars / 4 * 1.2 = 300 tokens
    assert.equal(long, 300);
  });

  it('estimateMessagesTokens sums across messages', () => {
    const messages = [
      { role: 'user', content: 'Hello there' },
      { role: 'assistant', content: 'Hi! How can I help?' },
    ];
    const tokens = estimateMessagesTokens(messages);
    assert.ok(tokens > 0);
    // Two messages with some text + overhead
    assert.ok(tokens > 10);
  });

  it('estimateMessagesTokens handles structured content', () => {
    const messages = [
      { role: 'assistant', content: [
        { type: 'text', text: 'Let me search for that.' },
        { type: 'tool_use', name: 'search_memories', input: { query: 'test' } },
      ]},
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: '123', content: '{"count": 5}' },
      ]},
    ];
    const tokens = estimateMessagesTokens(messages);
    assert.ok(tokens > 0);
  });

  it('estimateMessagesTokens handles empty/null input', () => {
    assert.equal(estimateMessagesTokens(null), 0);
    assert.equal(estimateMessagesTokens([]), 0);
  });

  it('scales image estimates by dimensions and falls back conservatively when unknown', () => {
    const thumbnail = estimateImageTokens({ type: 'image', width: 400, height: 300 });
    const fullSize = estimateImageTokens({ type: 'image', width: 2400, height: 1800 });
    const unknownSize = estimateImageTokens({ type: 'image', url: '/screenshots/latest.png' });

    assert.ok(thumbnail >= 256, 'small images retain a non-zero floor');
    assert.ok(thumbnail < fullSize, 'larger dimensions increase the estimate');
    assert.equal(fullSize, unknownSize, 'unknown dimensions use the conservative full-size fallback');
  });

  it('calibrates an EMA independently for each provider/model', () => {
    const messages = [{ role: 'user', content: 'x'.repeat(1000) }];
    const estimated = estimateMessagesTokens(messages);
    const alpha = { provider: 'r5-test', model: 'alpha' };
    const beta = { provider: 'r5-test', model: 'beta' };

    recordTokenEstimateFeedback({ ...alpha, estimated, actual: estimated * 2 });
    assert.equal(calibrationRatio(alpha), 2);
    assert.equal(calibrationRatio(beta), 1, 'feedback does not bleed into another model');

    recordTokenEstimateFeedback({ ...alpha, estimated: estimated * 2, actual: estimated });
    assert.ok(Math.abs(calibrationRatio(alpha) - 1.71) < 1e-9, 'second sample is EMA-smoothed and clamped');
    assert.equal(estimateMessagesTokens(messages, alpha), Math.ceil(estimated * 1.71));
  });
});

// --- Compactor Tests ---

describe('Compactor', () => {
  it('shouldCompact returns false when under threshold', () => {
    const messages = [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello!' },
    ];
    assert.equal(shouldCompact(messages, 1000), false);
  });

  it('shouldCompact returns true when over threshold', () => {
    // Create messages that exceed 75% of 200K tokens
    // 200K * 0.75 = 150K tokens. Each token ~3.3 chars. So ~500K chars needed.
    const bigContent = 'x'.repeat(500000);
    const messages = [
      { role: 'user', content: bigContent },
    ];
    assert.equal(shouldCompact(messages, 1000), true);
  });

  it('shouldCompact respects custom context window', () => {
    const content = 'x'.repeat(10000); // ~3000 tokens
    const messages = [{ role: 'user', content }];
    // With a tiny window, this should trigger compaction
    assert.equal(shouldCompact(messages, 0, 3000), true);
    // With default large window, it should not
    assert.equal(shouldCompact(messages, 0), false);
  });

  describe('compactToolResult', () => {
    it('keeps think results unmodified', () => {
      const result = JSON.stringify({ acknowledged: true, reasoning: 'a'.repeat(5000) });
      assert.equal(compactToolResult('think', result), result);
    });

    it('truncates search_memories to top 5', () => {
      const memories = Array.from({ length: 20 }, (_, i) => ({
        content: `Memory ${i}`,
        timestamp: '2024-01-01',
      }));
      const result = JSON.stringify({ count: 20, memories });
      const compacted = compactToolResult('search_memories', result);
      const parsed = JSON.parse(compacted);
      assert.equal(parsed.memories.length, 5);
      assert.equal(parsed._compacted, true);
    });

    it('truncates slack results to 2000 chars', () => {
      const longResult = JSON.stringify({ messages: 'x'.repeat(5000) });
      const compacted = compactToolResult('slack_search', longResult);
      assert.ok(compacted.length <= 2020); // 2000 + "... [truncated]" suffix
    });

    it('truncates mcp_call results to 2000 chars', () => {
      const longResult = 'x'.repeat(5000);
      const compacted = compactToolResult('mcp_call', longResult);
      assert.ok(compacted.length <= 2020);
    });

    it('truncates other tools to 3000 chars', () => {
      const longResult = 'x'.repeat(5000);
      const compacted = compactToolResult('lookup_person', longResult);
      assert.ok(compacted.length <= 3020);
    });

    it('returns short results unchanged', () => {
      const result = JSON.stringify({ name: 'Test', role: 'Engineer' });
      assert.equal(compactToolResult('lookup_person', result), result);
    });
  });

  describe('compactMessages', () => {
    it('returns unchanged if messages <= KEEP_RECENT_MESSAGES', async () => {
      const messages = [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
      ];
      const mockProvider = { async chat() { throw new Error('should not be called'); } };
      const result = await compactMessages(messages, mockProvider, { durability: 'ephemeral' });
      assert.equal(result.messages.length, 2);
      assert.equal(result.summary, null);
    });

    it('summarizes older messages and keeps recent ones', async () => {
      const messages = [
        { role: 'user', content: 'First question about project alpha' },
        { role: 'assistant', content: 'Project alpha is a web app built with React' },
        { role: 'user', content: 'What tech stack does it use?' },
        { role: 'assistant', content: 'React, Node.js, PostgreSQL' },
        { role: 'user', content: 'How do I deploy it?' },
        { role: 'assistant', content: 'Use docker-compose up' },
        { role: 'user', content: 'What about CI/CD?' },
        { role: 'assistant', content: 'GitHub Actions with auto-deploy to AWS' },
      ];

      const mockProvider = {
        async chat() {
          return {
            content: 'User discussed project alpha (React/Node.js/PostgreSQL). Deployment via docker-compose. CI/CD uses GitHub Actions -> AWS.',
            toolCalls: [],
            stopReason: 'end_turn',
          };
        },
      };

      const result = await compactMessages(messages, mockProvider, { durability: 'ephemeral' });

      // Should have: summary message + assistant ack + last 4 messages
      assert.equal(result.messages.length, 2 + KEEP_RECENT_MESSAGES);
      assert.ok(result.summary.includes('project alpha'));
      // Note: for short test messages, compacted may be larger due to summary overhead.
      // In production with large tool results, compaction always saves tokens.
      assert.ok(result.tokensBeforeCompaction > 0);
      assert.ok(result.tokensAfterCompaction > 0);

      // First message should be the summary
      assert.ok(result.messages[0].content.includes('[Conversation history summary]'));
      assert.equal(result.messages[0].role, 'user');
      assert.equal(result.messages[1].role, 'assistant');
    });

    it('labels degraded mechanical preparation instead of masquerading it as a committed model summary', async () => {
      const messages = [
        { role: 'user', content: 'msg 1' },
        { role: 'assistant', content: 'reply 1' },
        { role: 'user', content: 'msg 2' },
        { role: 'assistant', content: 'reply 2' },
        { role: 'user', content: 'msg 3' },
        { role: 'assistant', content: 'reply 3' },
      ];

      const mockProvider = {
        async chat() { throw new Error('API error'); },
      };

      const before = structuredClone(messages);
      const result = await compactMessages(messages, mockProvider, { durability: 'ephemeral' });
      assert.equal(result.status, 'prepared');
      assert.equal(result.preparationOnly, true);
      assert.equal(result.summaryDegraded, true);
      assert.equal(result.summaryMode, 'mechanical_degraded');
      assert.deepEqual(messages, before);
    });

    it('does not cut across a tool pair at the four-message boundary', async () => {
      const messages = [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'boundary', name: 'read_file', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'boundary', content: 'ok' }] },
        { role: 'user', content: 'question two' },
        { role: 'assistant', content: 'answer two' },
        { role: 'user', content: 'question three' },
      ];
      const before = structuredClone(messages);
      let providerCalls = 0;
      const result = await compactMessages(messages, {
        async chat() { providerCalls += 1; return { content: 'must not summarize a split pair' }; },
      }, { durability: 'ephemeral', provider: 'anthropic' });

      assert.equal(result.compacted, false);
      assert.equal(result.status, 'failed');
      assert.equal(providerCalls, 0);
      assert.deepEqual(result.messages, before);
      assert.deepEqual(messages, before);
    });
  });
});

// --- Session Save/Load Tests ---

describe('Session CRUD', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  it('upsertSession creates a new session', () => {
    const id = brain.upsertSession({
      id: 'test-session-1',
      channel: 'ctm',
      summary: 'Test conversation about deployment',
      turn_count: 5,
      token_estimate: 3000,
    });
    assert.equal(id, 'test-session-1');
  });

  it('getSession retrieves the session', () => {
    const session = brain.getSession('test-session-1');
    assert.ok(session);
    assert.equal(session.id, 'test-session-1');
    assert.equal(session.channel, 'ctm');
    assert.equal(session.summary, 'Test conversation about deployment');
    assert.equal(session.turn_count, 5);
    assert.equal(session.token_estimate, 3000);
  });

  it('upsertSession updates an existing session', () => {
    brain.upsertSession({
      id: 'test-session-1',
      channel: 'ctm',
      summary: 'Updated summary',
      compacted_messages: JSON.stringify([{ role: 'user', content: 'compacted' }]),
      turn_count: 10,
      token_estimate: 5000,
    });

    const session = brain.getSession('test-session-1');
    assert.equal(session.summary, 'Updated summary');
    assert.equal(session.turn_count, 10);
    assert.equal(Object.hasOwn(session, 'compacted_messages'), false);
  });

  it('getSession returns null for non-existent id', () => {
    assert.equal(brain.getSession('nonexistent'), null);
  });

  it('listSessions returns sessions ordered by updated_at', () => {
    brain.upsertSession({ id: 'test-session-2', channel: 'ctm', summary: 'Second session' });
    const sessions = brain.listSessions({ channel: 'ctm' });
    assert.ok(sessions.length >= 2);
    // Most recently updated should be first
    assert.equal(sessions[0].id, 'test-session-2');
  });

  it('listSessions filters by channel', () => {
    brain.upsertSession({ id: 'test-session-imsg', channel: 'imessage', summary: 'iMessage session' });
    const imsgSessions = brain.listSessions({ channel: 'imessage' });
    assert.equal(imsgSessions.length, 1);
    assert.equal(imsgSessions[0].channel, 'imessage');
  });

  it('listSessions respects limit', () => {
    const sessions = brain.listSessions({ limit: 1 });
    assert.equal(sessions.length, 1);
  });

  it('session save/load keeps summary but rejects compacted replay messages', () => {
    const compactedMsgs = [
      { role: 'user', content: '[Conversation history summary]\nDiscussed project alpha deployment.' },
      { role: 'assistant', content: 'Understood. Continuing.' },
      { role: 'user', content: 'How do I rollback?' },
      { role: 'assistant', content: 'Run docker-compose down && git revert HEAD' },
    ];

    brain.upsertSession({
      id: 'roundtrip-test',
      channel: 'ctm',
      summary: 'Deployment discussion',
      compacted_messages: JSON.stringify(compactedMsgs),
      turn_count: 8,
      token_estimate: estimateMessagesTokens(compactedMsgs),
    });

    const loaded = brain.getSession('roundtrip-test');
    assert.ok(loaded);
    assert.equal(loaded.summary, 'Deployment discussion');
    assert.equal(Object.hasOwn(loaded, 'compacted_messages'), false);
    assert.ok(loaded.token_estimate > 0);
  });
});

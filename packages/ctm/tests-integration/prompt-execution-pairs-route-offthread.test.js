'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const api = require('../api-prompts');
const { getHttpAuthRule } = require('../lib/auth-rules');

function responseCapture() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(value = '') { this.body = Buffer.isBuffer(value) ? value : Buffer.from(String(value)); },
  };
}

test('prompt execution pairs route forwards worker bytes and never opens the main DB', async () => {
  const originalGetDb = db.getDb;
  let syncCalls = 0;
  let receivedOptions = null;
  db.getDb = () => { syncCalls += 1; throw new Error('main DB access forbidden'); };
  api.setPromptExecutionsOffThread(async (options) => {
    receivedOptions = options;
    return Buffer.from(JSON.stringify({
      pairs: [{ session_id: 's1', prompt: 'long prompt', response: 'long response' }],
      nextCursor: { executedAt: '2026-07-14T01:00:00.000Z', sessionId: 's1', messageIndex: 4 },
      hasMore: false,
    }));
  });
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/prompt-execution-pairs?limit=250&after=2026-07-14T00%3A00%3A00.000Z&afterSessionId=s0&afterMessageIndex=2'),
    );

    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body.toString()).pairs.length, 1);
    assert.deepEqual(receivedOptions, {
      mode: 'pairs',
      limit: '250',
      after: '2026-07-14T00:00:00.000Z',
      afterSessionId: 's0',
      afterMessageIndex: '2',
    });
    assert.equal(syncCalls, 0);
  } finally {
    api.setPromptExecutionsOffThread(null);
    db.getDb = originalGetDb;
  }
});

test('prompt execution pairs route uses the same read capability as execution rows', () => {
  for (const pathname of ['/api/prompt-execution-pairs', '/api/prompt-execution-sessions']) {
    const rule = getHttpAuthRule('GET', pathname);
    assert.equal(rule?.scope, 'read');
    assert.equal(rule?.mutation, false);
  }
});

test('prompt execution sessions route forwards a bounded worker request', async () => {
  let receivedOptions = null;
  api.setPromptExecutionsOffThread(async (options) => {
    receivedOptions = options;
    return Buffer.from(JSON.stringify({ sessions: [], nextCursor: null, hasMore: false }));
  });
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/prompt-execution-sessions?limit=3&maxMessages=12&maxMessageChars=32000&after=2026-01-01&afterStartedAt=2026-02-01&afterSessionId=s0'),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(receivedOptions, {
      mode: 'sessions',
      limit: '3',
      maxMessages: '12',
      maxMessageChars: '32000',
      after: '2026-01-01',
      afterStartedAt: '2026-02-01',
      afterSessionId: 's0',
    });
  } finally {
    api.setPromptExecutionsOffThread(null);
  }
});

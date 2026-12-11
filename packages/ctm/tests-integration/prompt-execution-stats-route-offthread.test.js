'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const api = require('../api-prompts');

function responseCapture() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(value = '') { this.body = Buffer.from(String(value)); },
  };
}

test('prompt execution stats serve worker results without opening the main DB', async () => {
  const originalGetDb = db.getDb;
  let syncCalls = 0;
  db.getDb = () => { syncCalls += 1; throw new Error('main DB access forbidden'); };
  api.setPromptExecutionStatsOffThread(async () => ({
    totalSessions: 12,
    totalPairs: 34,
    multiTurnSessions: 5,
  }));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/prompt-executions/stats'),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body.toString()), {
      totalSessions: 12,
      totalPairs: 34,
      multiTurnSessions: 5,
    });
    assert.equal(syncCalls, 0);
  } finally {
    api.setPromptExecutionStatsOffThread(null);
    db.getDb = originalGetDb;
  }
});

test('prompt execution stats fail fast when the read pool is unavailable', async () => {
  const originalGetDb = db.getDb;
  let syncCalls = 0;
  db.getDb = () => { syncCalls += 1; return originalGetDb(); };
  api.setPromptExecutionStatsOffThread(async () => null);
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/prompt-executions/stats'),
    );
    assert.equal(res.status, 503);
    assert.equal(res.headers['Retry-After'], '1');
    assert.deepEqual(JSON.parse(res.body.toString()), { deferred: true, retry: true });
    assert.equal(syncCalls, 0);
  } finally {
    api.setPromptExecutionStatsOffThread(null);
    db.getDb = originalGetDb;
  }
});

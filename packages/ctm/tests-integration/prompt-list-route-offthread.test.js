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
    end(value = '') { this.body = Buffer.isBuffer(value) ? value : Buffer.from(String(value)); },
  };
}

test('prompt list serves worker rows without using the synchronous DB reader', async () => {
  const originalList = db.listPrompts;
  db.listPrompts = () => { throw new Error('sync prompt list reader forbidden'); };
  let receivedOpts = null;
  api.setPromptsListOffThread(async (opts) => {
    receivedOpts = opts;
    return [{ id: 7, title: 'worker row' }];
  });
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/prompts?search=worker&limit=10'),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body.toString()), [{ id: 7, title: 'worker row' }]);
    assert.equal(receivedOpts.search, 'worker');
    assert.equal(receivedOpts.limit, 10);
  } finally {
    api.setPromptsListOffThread(null);
    db.listPrompts = originalList;
  }
});

test('prompt list fails fast when the read pool is saturated', async () => {
  const originalList = db.listPrompts;
  let syncCalls = 0;
  db.listPrompts = () => { syncCalls += 1; return []; };
  api.setPromptsListOffThread(async () => null);
  try {
    const res = responseCapture();
    await api.handlePromptApi({ method: 'GET' }, res, new URL('http://localhost/api/prompts'));
    assert.equal(res.status, 503);
    assert.equal(res.headers['Retry-After'], '1');
    assert.equal(syncCalls, 0);
  } finally {
    api.setPromptsListOffThread(null);
    db.listPrompts = originalList;
  }
});

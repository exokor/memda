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

test('GET /api/conversations/:id serves the injected worker buffer without sync DB readers', async () => {
  const originalConversation = db.getSessionRowConversation;
  const originalMessages = db.getSessionMessagesArray;
  db.getSessionRowConversation = () => { throw new Error('sync conversation reader forbidden'); };
  db.getSessionMessagesArray = () => { throw new Error('sync message reader forbidden'); };
  const payload = Buffer.from(JSON.stringify({ session_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', messages: '[]' }));
  api.setConversationReader(async () => payload);
  try {
    const res = responseCapture();
    const handled = api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/conversations/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    );
    await handled;
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, payload);
  } finally {
    api.setConversationReader(null);
    db.getSessionRowConversation = originalConversation;
    db.getSessionMessagesArray = originalMessages;
  }
});

test('conversation route distinguishes worker saturation from not found', async () => {
  api.setConversationReader(async () => null);
  let res = responseCapture();
  await api.handlePromptApi({ method: 'GET' }, res,
    new URL('http://localhost/api/conversations/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'));
  assert.equal(res.status, 503);
  assert.equal(res.headers['Retry-After'], '1');

  api.setConversationReader(async () => Buffer.alloc(0));
  res = responseCapture();
  await api.handlePromptApi({ method: 'GET' }, res,
    new URL('http://localhost/api/conversations/cccccccc-cccc-cccc-cccc-cccccccccccc'));
  assert.equal(res.status, 404);
  api.setConversationReader(null);
});

test('conversation search skips exact message-row counts in the read worker', async () => {
  let receivedOpts = null;
  api.setConversationsListOffThread(async (opts) => {
    receivedOpts = opts;
    return [];
  });
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/conversations?search=needle&limit=20&all_devices=1'),
    );
    assert.equal(res.status, 200);
    assert.equal(receivedOpts.search, 'needle');
    assert.equal(receivedOpts.limit, 20);
    assert.equal(receivedOpts.countsFromRows, false);
  } finally {
    api.setConversationsListOffThread(null);
  }
});

test('conversation list fails fast when the read pool is saturated', async () => {
  const originalList = db.listSessionRowMetadata;
  let syncCalls = 0;
  db.listSessionRowMetadata = () => {
    syncCalls += 1;
    throw new Error('sync conversation list reader forbidden');
  };
  api.setConversationsListOffThread(async () => null);
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/conversations?search=needle&limit=20&all_devices=1'),
    );
    assert.equal(res.status, 503);
    assert.equal(res.headers['Retry-After'], '1');
    assert.equal(syncCalls, 0);
  } finally {
    api.setConversationsListOffThread(null);
    db.listSessionRowMetadata = originalList;
  }
});

test('conversation list marks a warm degraded worker result as stale', async () => {
  const rows = [{ session_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', title: 'last good' }];
  api.setConversationsListOffThread(async () => ({ rows, stale: true }));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/conversations?all_devices=1'),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers['X-CTM-Stale'], '1');
    assert.deepEqual(JSON.parse(res.body.toString()), rows);
  } finally {
    api.setConversationsListOffThread(null);
  }
});

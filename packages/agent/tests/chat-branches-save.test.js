'use strict';

// Tree-only branch persistence: the conversation is rebuilt from chat_messages
// parent_uuid edges, so the ONLY persisted branch state is the head-leaf pointer
// (KV memda_session_head:<sid>). POST /chat/branch-state writes the head; GET
// /chat/branches returns it. No index blob, no event log, no legacy POST /branches.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { handleMemdaChatApi } = require('../http/chat-api');

function callChat(method, pathname, rawBody, { brain } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(rawBody != null ? [Buffer.from(rawBody)] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
      },
    };
    try {
      const handled = handleMemdaChatApi(req, res, new URL('http://localhost' + pathname), {
        brain: brain || makeBrain(),
        ensureBrainInit: () => true,
      });
      if (!handled) resolve({ status: 404, body: null, unhandled: true });
    } catch (err) { reject(err); }
  });
}

function makeBrain() {
  const kv = {};
  const calls = [];
  const brain = {
    setKv(key, value) { calls.push({ kind: 'setKv', key, value }); kv[key] = value; },
    getKv(key) { calls.push({ kind: 'getKv', key }); return kv[key] || ''; },
  };
  brain._calls = calls;
  brain._kv = kv;
  return brain;
}

test('POST /chat/branch-state persists ONLY the head-leaf pointer (no blob)', async () => {
  const brain = makeBrain();
  const res = await callChat('POST', '/api/memda/chat/branch-state', JSON.stringify({
    session_id: 'sess-1', head_uuid: 'leaf-9', updated_at_ms: 1790000000000,
  }), { brain });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.ok, true);
  assert.equal(brain._kv['memda_session_head:sess-1'], 'leaf-9');
  // The only write is the head KV — no state/event persistence.
  assert.deepEqual(brain._calls.filter((c) => c.kind === 'setKv').map((c) => c.key), ['memda_session_head:sess-1']);
});

test('POST /chat/branch-state without a head_uuid is a no-op 200', async () => {
  const brain = makeBrain();
  const res = await callChat('POST', '/api/memda/chat/branch-state', JSON.stringify({ session_id: 'sess-2' }), { brain });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.ok, true);
  assert.equal(brain._calls.some((c) => c.kind === 'setKv'), false, 'nothing written without a head');
});

test('GET /chat/branches returns the persisted head pointer + frozen marker', async () => {
  const brain = makeBrain();
  brain._kv['memda_session_head:sess-3'] = 'leaf-3';
  const res = await callChat('GET', '/api/memda/chat/branches?session_id=sess-3', null, { brain });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { head_uuid: 'leaf-3', head_frozen: false });
});

test('the explicit-delete frozen marker round-trips through POST then GET', async () => {
  const brain = makeBrain();
  // A delete persists head + frozen=true.
  let res = await callChat('POST', '/api/memda/chat/branch-state', JSON.stringify({
    session_id: 'sess-4', head_uuid: 'parent-4', head_frozen: true,
  }), { brain });
  assert.equal(res.status, 200);
  assert.equal(brain._kv['memda_session_head_frozen:sess-4'], '1');

  res = await callChat('GET', '/api/memda/chat/branches?session_id=sess-4', null, { brain });
  assert.deepEqual(res.body.data, { head_uuid: 'parent-4', head_frozen: true });

  // A forward turn clears it.
  await callChat('POST', '/api/memda/chat/branch-state', JSON.stringify({
    session_id: 'sess-4', head_uuid: 'leaf-4', head_frozen: false,
  }), { brain });
  assert.equal(brain._kv['memda_session_head_frozen:sess-4'], '');
  res = await callChat('GET', '/api/memda/chat/branches?session_id=sess-4', null, { brain });
  assert.deepEqual(res.body.data, { head_uuid: 'leaf-4', head_frozen: false });
});

test('the branch-state endpoint keeps the standard 1MB body limit (not a blob uploader)', async () => {
  const brain = makeBrain();
  const body = JSON.stringify({ session_id: 'sess-1', head_uuid: 'x'.repeat(2 * 1024 * 1024) });
  const res = await callChat('POST', '/api/memda/chat/branch-state', body, { brain });
  assert.equal(res.status, 413);
  assert.equal(res.body.code, 'BODY_TOO_LARGE');
  assert.equal(brain._calls.some((c) => c.kind === 'setKv'), false, 'nothing persisted when the body is refused');
});

test('the legacy index-blob POST /chat/branches route is gone', async () => {
  const brain = makeBrain();
  const res = await callChat('POST', '/api/memda/chat/branches', JSON.stringify({ session_id: 'sess-1', branches: {}, active: {}, history: [] }), { brain });
  // No handler matches the retired route → not handled here (proxied/404 upstream).
  assert.equal(res.unhandled, true);
});

'use strict';

// Phase A of the stable-message-id work: a user message has no shared identity across
// its render/store sources (optimistic append, server memda-user echo, queue pending
// bubble, durable transcript replay), so a queued send shows the prompt twice. The fix
// is a single id-keyed upsert: insert a user message once per stable uuid, and treat a
// repeat of the same uuid (a double echo, a reconnect replay) as a no-op instead of a
// second bubble. upsertUserMessageById is that choke point. Loaded under vm like the
// other memda-session unit tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadMemdaSession() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const docStub = new Proxy({}, { get: () => noopProxy });
  const sandbox = {
    window: {}, document: docStub, navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (s) => s, DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

function freshWs() { return { messages: [], messageCount: 0 }; }

test('upsertUserMessageById: a new uuid appends once and stamps the id', () => {
  const WS = loadMemdaSession();
  const ws = freshWs();
  const r = WS.upsertUserMessageById(ws, { uuid: 'm1', content: 'hello', timestamp: 1 });
  assert.equal(r.added, true);
  assert.equal(ws.messages.length, 1);
  assert.equal(ws.messages[0].role, 'user');
  assert.equal(ws.messages[0].content, 'hello');
  assert.equal(ws.messages[0].uuid, 'm1');
  assert.equal(ws.messageCount, 1);
});

test('upsertUserMessageById: the SAME uuid is a no-op (no second bubble) — the duplicate fix', () => {
  const WS = loadMemdaSession();
  const ws = freshWs();
  WS.upsertUserMessageById(ws, { uuid: 'm1', content: 'hello', timestamp: 1 });
  const r = WS.upsertUserMessageById(ws, { uuid: 'm1', content: 'hello', timestamp: 2 });
  assert.equal(r.added, false, 'repeat of the same id does not add a second message');
  assert.equal(ws.messages.length, 1);
  assert.equal(ws.messages[0].uuid, 'm1');
});

test('upsertUserMessageById: different uuids each append', () => {
  const WS = loadMemdaSession();
  const ws = freshWs();
  WS.upsertUserMessageById(ws, { uuid: 'm1', content: 'a', timestamp: 1 });
  WS.upsertUserMessageById(ws, { uuid: 'm2', content: 'b', timestamp: 2 });
  assert.equal(ws.messages.length, 2);
  assert.deepEqual(ws.messages.map((m) => m.uuid), ['m1', 'm2']);
});

test('upsertUserMessageById: an id-less (legacy) message always appends (no id to dedup on)', () => {
  const WS = loadMemdaSession();
  const ws = freshWs();
  WS.upsertUserMessageById(ws, { content: 'x', timestamp: 1 });
  const r = WS.upsertUserMessageById(ws, { content: 'x', timestamp: 2 });
  assert.equal(r.added, true);
  assert.equal(ws.messages.length, 2, 'without a uuid there is no identity to collapse on');
  assert.equal('uuid' in ws.messages[0], false);
});

test('upsertUserMessageById: carries attachments and tolerates junk input', () => {
  const WS = loadMemdaSession();
  const ws = freshWs();
  const r = WS.upsertUserMessageById(ws, { uuid: 'm1', content: 'pic', attachments: [{ url: '/a.png' }] });
  assert.equal(r.added, true);
  assert.equal(ws.messages[0].attachments.length, 1);
  assert.equal(ws.messages[0].attachments[0].url, '/a.png');
  // junk attachments → empty array, no throw
  const ws2 = freshWs();
  WS.upsertUserMessageById(ws2, { uuid: 'm2', content: 'y', attachments: 'nope' });
  assert.equal(Array.isArray(ws2.messages[0].attachments), true);
  assert.equal(ws2.messages[0].attachments.length, 0);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

// Load the browser IIFE (public/js/memda-session.js) under minimal stubs so we
// can exercise its pure branch-snapshot helpers in Node, matching the pattern
// used by terminal-reconciler.test.js.
function loadMemdaSession() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const docStub = new Proxy({}, { get: () => noopProxy });
  const sandbox = {
    window: {},
    document: docStub,
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (s) => s, DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

// The send-filter predicate in sendOutboundMessage: an attachment is sent when
// it has inline data OR a disk reference the server can rehydrate from.
function sendFilterKeeps(a) {
  return !!(a && (a.data || a.url || a.path || a.file_path || a.filename));
}

test('branchSafeAttachments drops base64 data but keeps the reference fields', () => {
  const WS = loadMemdaSession();
  const bigData = 'data:image/png;base64,' + 'A'.repeat(500 * 1024); // ~500KB inline
  const out = WS.branchSafeAttachments([{
    type: 'image',
    name: 'shot.png',
    filename: 'abc123.png',
    label: '[Image #3]',
    url: '/api/images/file/abc123.png',
    path: '/data/images/abc123.png',
    id: 42,
    mediaType: 'image/png',
    imageWidth: 1200,
    imageHeight: 800,
    resizedForProvider: true,
    data: bigData,
  }]);

  assert.equal(out.length, 1);
  const a = out[0];
  assert.equal('data' in a, false, 'base64 payload is stripped');
  assert.equal(a.url, '/api/images/file/abc123.png');
  assert.equal(a.path, '/data/images/abc123.png');
  assert.equal(a.filename, 'abc123.png');
  assert.equal(a.label, '[Image #3]');
  assert.equal(a.id, 42);
  assert.equal(a.mediaType, 'image/png');
  assert.equal(a.imageWidth, 1200);
  assert.equal(a.resizedForProvider, true);

  // The stripped object is tiny vs the original, and still resends (server
  // rehydrates from the reference) — so no regression on edit-after-reload.
  assert.ok(JSON.stringify(a).length < 1024, 'stripped attachment is small');
  assert.equal(sendFilterKeeps(a), true, 'stripped attachment still passes the send filter');
});

test('branchSafeAttachments leaves a reference-only attachment usable', () => {
  const WS = loadMemdaSession();
  const out = WS.branchSafeAttachments([{ filename: 'only-ref.png', url: '/api/images/file/only-ref.png' }]);
  assert.equal(out.length, 1);
  assert.equal('data' in out[0], false);
  assert.equal(sendFilterKeeps(out[0]), true);
});

test('branchSafeAttachments tolerates junk input', () => {
  const WS = loadMemdaSession();
  // Note: arrays cross the vm realm boundary, so compare by length/elements
  // rather than deepStrictEqual (which checks the Array prototype identity).
  assert.equal(WS.branchSafeAttachments(undefined).length, 0);
  assert.equal(WS.branchSafeAttachments(null).length, 0);
  assert.equal(WS.branchSafeAttachments('nope').length, 0);
  // Non-object entries pass through untouched rather than throwing.
  const out = WS.branchSafeAttachments([null, 5]);
  assert.equal(out.length, 2);
  assert.equal(out[0], null);
  assert.equal(out[1], 5);
});

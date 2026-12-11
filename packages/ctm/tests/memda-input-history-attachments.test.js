'use strict';
const { readMemdaSessionSource } = require('./helpers/frontend-source');

// Up-arrow prompt recall lost the pasted image: ws.inputHistory is re-seeded from ws.messages on
// every history frame, and a durable user row that arrived WITHOUT attachment refs serialized to a
// bare string — so normalizeInputHistoryEntry stripped the "[Image #1]" label and left no chip to
// restore. The row store now carries ref-only attachments (lib/memda-ctm-history.js), and seeding
// upgrades an attachment-less twin in place so a row written before that fix cannot shadow the
// send-time entry that still has the image.
//
// memda-session.js is an IIFE, not Node-requireable: sandbox pattern per tests/stream-part-clamp.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function loadMemdaSession() {
  const registryCode = fs.readFileSync(path.join(ROOT, 'public/js/memda-history-request-registry.js'), 'utf8');
  const operationCode = fs.readFileSync(path.join(ROOT, 'public/js/memda-history-operation-controller.js'), 'utf8');
  const code = readMemdaSessionSource();
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const sandbox = {
    window: {},
    document: new Proxy({}, { get: () => noopProxy }),
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (s) => s, DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(operationCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

const IMAGE_REF = {
  type: 'image',
  label: '[Image #1]',
  filename: 'c4c0dc-shot.png',
  url: '/api/images/file/c4c0dc-shot.png',
  path: '/Users/example-tester/.memda/data/images/c4c0dc-shot.png',
};

test('a durable row that carries attachment refs recalls the prompt with its image', () => {
  const WS = loadMemdaSession();
  const ws = {
    messages: [{ role: 'user', content: 'ctm often shows this [Image #1]', attachments: [{ ...IMAGE_REF }] }],
    inputHistory: [],
  };

  WS._seedInputHistoryFromMessagesForTest(ws);

  assert.equal(ws.inputHistory.length, 1);
  const entry = WS._normalizeInputHistoryEntryForTest(ws.inputHistory[0]);
  assert.match(entry.text, /\[Image #1\]/);
  assert.equal(entry.attachments.length, 1);
  assert.equal(entry.attachments[0].url, IMAGE_REF.url);
});

test('an attachment-less durable row does not shadow the send-time entry that still has the image', () => {
  const WS = loadMemdaSession();
  const ws = {
    // The lossy row (no attachments) plus the send-time entry recorded by recordInputHistory.
    messages: [{ role: 'user', content: 'ctm often shows this [Image #1]' }],
    inputHistory: [{ text: 'ctm often shows this [Image #1]', attachments: [{ ...IMAGE_REF }] }],
  };

  WS._seedInputHistoryFromMessagesForTest(ws);

  assert.equal(ws.inputHistory.length, 1, 'the twin is upgraded in place, not appended below');
  const entry = WS._normalizeInputHistoryEntryForTest(ws.inputHistory[0]);
  assert.match(entry.text, /\[Image #1\]/, 'the label survives recall');
  assert.equal(entry.attachments.length, 1);
  assert.equal(entry.attachments[0].filename, IMAGE_REF.filename);
});

test('seeding still dedupes and keeps distinct prompts, newest first', () => {
  const WS = loadMemdaSession();
  const ws = {
    messages: [
      { role: 'user', content: 'first prompt' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'second prompt' },
    ],
    inputHistory: ['second prompt', 'older typed prompt'],
  };

  WS._seedInputHistoryFromMessagesForTest(ws);

  assert.deepEqual([...ws.inputHistory], ['second prompt', 'first prompt', 'older typed prompt']);
  assert.equal(ws.inputHistoryIdx, -1);
});

test('an image-only prompt with no text still recalls its attachment', () => {
  const WS = loadMemdaSession();
  const ws = {
    messages: [{ role: 'user', content: '[Image #1]' }],
    inputHistory: [{ text: '[Image #1]', attachments: [{ ...IMAGE_REF }] }],
  };

  WS._seedInputHistoryFromMessagesForTest(ws);

  assert.equal(ws.inputHistory.length, 1);
  const entry = WS._normalizeInputHistoryEntryForTest(ws.inputHistory[0]);
  assert.equal(entry.attachments.length, 1);
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

const fixture = require('./fixtures/prompt-outbox-ghost-placement.json');

function loadMemdaSession() {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noop = new Proxy(function() {}, { get: () => noop, apply: () => noop });
  const sandbox = {
    window: { addEventListener() {}, MR: { classifyMessage: () => 'normal' } },
    document: new Proxy({ addEventListener() {} }, { get: () => noop }),
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    send: () => true, state: { sessions: new Map() }, escHtml: String,
    DOMPurify: { sanitize: String }, console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(source, sandbox);
  return sandbox.window.MemdaSession;
}

test('the fixture keeps the durable sequence and the missing ghost row', () => {
  assert.deepEqual(fixture.durableRows.map(row => row.messageIndex), [47, 50, 51, 54, 55, 58]);
  assert.equal(fixture.durableRows.some(row => row.uuid === fixture.outbox.clientMessageId), false);
});

// Ghost placement is no longer
// timestamp-bisected — a pending ghost with no durable twin appends at the TAIL with a live
// stamp (it is by definition newer than all durable content), and a ghost whose uuid already
// has a row keeps the existing row's position (upsert-by-uuid, no insert). The invariants this
// incident test protects are unchanged: the ghost never becomes the latest prompt and never
// captures the durable response.
test('ghost annotation appends at the tail, never latest, and never captures the durable response', () => {
  const api = loadMemdaSession();
  const durable = fixture.durableRows.slice(-2).map(row => ({ ...row }));
  const ghost = {
    role: 'user', uuid: fixture.outbox.clientMessageId, content: fixture.outbox.text,
    timestamp: fixture.outbox.createdAt, clientOutboxGhost: true,
  };
  const ordered = api._insertOutboxGhostForTest(durable, ghost);
  const turns = api._groupMemdaMessagesIntoTurnsForTest(ordered);
  const ghostTurn = turns.find(turn => turn.prompt?.message?.clientOutboxGhost);
  const latestTurn = turns.find(turn => turn.isLatestPrompt);

  assert.equal(ordered[ordered.length - 1].uuid, ghost.uuid);
  assert.equal(ghostTurn.responses.length, 0);
  assert.equal(latestTurn.prompt.message.uuid, 'umsg-4c3c31b6-0963-fixture');
  assert.equal(latestTurn.responses[0].message.uuid, '228a955d-702f-fixture');
});

test('Retry resolves the live prompt outbox rather than an unbound identifier', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const start = source.indexOf('function renderPromptOutboxEntries');
  const end = source.indexOf('\n  function promptOutboxDrainControls', start);
  const body = source.slice(start, end);
  assert.match(body, /var outbox = promptOutbox\(\)/);
  assert.match(body, /outbox\.retry\(id, entry\.clientMessageId\)/);
});

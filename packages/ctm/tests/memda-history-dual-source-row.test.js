'use strict';
// One send served as TWO history rows — a legacy/source-fold row (uuid == historyRowUuid
// == the client `umsg-` id, no orderKey) followed by the conversation-v2 row for the same turn
// (opaque turn id, v2 orderKey). The serve path emits the raw fold while the v2 projection is
// still empty ("syncing"), and the client must REPLACE it with the v2 page that follows.
//
// The page shapes below are the two real server payloads (see lib/memda-history-serve.js: the
// non-prewindowed fold page stamps `projection.status:'source'`, `epoch: 0`, `stale/catchingUp/
// degraded`; the durable v2 page carries `projection.epoch >= 1` and settles). Ids are synthetic
// placeholders only — no real session, row, or turn ids appear here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Mirrors tests/memda-history-lifecycle.02.test.js's vm harness: run the real client modules.
function loadClient() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const sandbox = {
    window: {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      CTM_MEMDA_HISTORY_HTTP_FALLBACK: false,
    },
    document: { visibilityState: 'visible', addEventListener() {}, getElementById() { return null; } },
    navigator: { clipboard: {}, platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send: (message) => { sent.push(message); return true; },
    state,
    escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return { api: sandbox.window.MemdaSession, state, window: sandbox.window, sent };
}

const SESSION_ID = 'sess-dual-source-1';
const CLIENT_ID = 'umsg-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';      // the client-minted prompt id
const TURN_ID = '1'.repeat(64); // opaque v2 turn id
const STABLE_KEY = '2'.repeat(64);
const ORDER_KEY = '0:2026-12-05T12:21:46.823Z:source:00000000:00000000000000000000:0000000000000001';
const TS = '2026-12-05T12:21:46.823Z';

function mount(api, state, id = SESSION_ID) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = api.getState(id);
  ws.historyLifecycle = api._createHistoryLifecycleForTest(id);
  return ws;
}

// The legacy/source-fold row exactly as the fold page serves it: the client id on both uuid and
// historyRowUuid, no orderKey.
function foldRow(overrides = {}) {
  return Object.assign({
    role: 'user', content: 'Verify the shell script', timestamp: TS,
    uuid: CLIENT_ID, historyRowUuid: CLIENT_ID, historyIndex: 0, messageIndex: 0,
  }, overrides);
}

// The conversation-v2 row for the same turn: opaque turn id, v2 stable key + order key.
function v2Row(overrides = {}) {
  return Object.assign({
    role: 'user', content: 'Verify the shell script', timestamp: TS,
    uuid: TURN_ID, historyRowUuid: STABLE_KEY, orderKey: ORDER_KEY, historyIndex: 0, messageIndex: 0,
    kind: 'user_prompt', durableV2: true, stableKey: STABLE_KEY,
    recordKey: 'conversation-v2:' + STABLE_KEY, turnId: TURN_ID, metadata: { turnId: TURN_ID },
  }, overrides);
}

function page(msg, extra = {}) {
  return Object.assign({
    type: 'memda-history', id: SESSION_ID, mode: 'replace', historyMode: 'replace',
    total: Array.isArray(msg.messages) ? msg.messages.length : 0,
    windowStart: 0, windowEnd: Array.isArray(msg.messages) ? msg.messages.length : 0,
    hasMore: false, hasMoreNewer: false, offset: 0, promptEntries: [], promptCount: 0,
  }, msg, extra);
}

// The fold page: served by P1-1 while the v2 projection is empty. Non-authoritative by design.
function foldPage(messages, overrides = {}) {
  return page({ messages }, Object.assign({
    source: 'memda-session-rows-syncing', settled: false, stale: true, catchingUp: true,
    degraded: true, degradedReason: 'projection_empty', readiness: { reason: 'rows_behind' },
    projection: { valid: true, revalidating: false, status: 'source', version: 1, epoch: 0, error: '', staleReason: '' },
  }, overrides));
}

// The durable v2 page: authoritative, generation >= 1 (memda-history-projection.js `Math.max(1, …)`).
function v2Page(messages, overrides = {}) {
  return page({ messages }, Object.assign({
    source: 'memda-session-rows', settled: true, readiness: { reason: 'complete' },
    projection: { valid: true, status: 'healthy', epoch: 5, orderingEpoch: 2 },
  }, overrides));
}

function userRows(ws) {
  return (ws.messages || []).filter((m) => m && m.role === 'user');
}

test('a fold "syncing" page followed by the v2 page renders ONE user row for the turn', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  api._injectHistoryForTest(foldPage([foldRow()]));
  assert.equal(userRows(ws).length, 1, 'the fold page renders its own row');
  api._injectHistoryForTest(v2Page([v2Row()]));
  const rows = userRows(ws);
  assert.equal(rows.length, 1, 'the v2 page must REPLACE the fold row, not append a second one');
  assert.equal(rows[0].uuid, TURN_ID, 'the surviving row is the durable v2 row');
  assert.equal(rows[0].orderKey, ORDER_KEY);
});

test('a stale fold page arriving after the durable v2 page must not remove the v2 row', () => {
  // The reverse ordering is unreachable in production (the P1-1 fold path only fires while the v2
  // projection is empty), but the stale page must never be allowed to wipe an authoritative row:
  // this guards the fix from being widened into a rule that lets a non-authoritative page supersede.
  const { api, state } = loadClient();
  const ws = mount(api, state);
  api._injectHistoryForTest(v2Page([v2Row()]));
  assert.equal(userRows(ws).length, 1);
  api._injectHistoryForTest(foldPage([foldRow()]));
  const ids = userRows(ws).map((m) => m.uuid);
  assert.ok(ids.includes(TURN_ID), 'the durable v2 row survives a later stale fold page');
});

test('a supported older record (fold row, no durable turn id) still renders', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  api._injectHistoryForTest(foldPage([foldRow({ uuid: 'legacy-1', historyRowUuid: 'legacy-1' })]));
  const rows = userRows(ws);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].uuid, 'legacy-1');
});

test('two identical-text sends with distinct turn ids stay two rows (never dedupe on text)', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  const turnB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  api._injectHistoryForTest(v2Page([
    v2Row(),
    v2Row({ uuid: turnB, historyRowUuid: turnB, turnId: turnB, stableKey: turnB, metadata: { turnId: turnB } }),
  ]));
  assert.equal(userRows(ws).length, 2);
});

test('a non-authoritative catch-up page at generation 0 does not wipe cached rows', () => {
  const { api, state } = loadClient();
  const ws = mount(api, state);
  api._injectHistoryForTest(foldPage([foldRow()]));
  assert.equal(userRows(ws).length, 1);
  // A later non-authoritative catch-up frame (no rows admitted) must keep the cached row.
  api._injectHistoryForTest(page({ messages: [] }, {
    source: 'memda-session-rows-syncing', settled: false, stale: true, catchingUp: true,
    readiness: { reason: 'rows_behind' },
    projection: { valid: true, status: 'healthy', epoch: 5, orderingEpoch: 2 },
  }));
  assert.equal(userRows(ws).length, 1, 'a catch-up page keeps cached rows visible');
});

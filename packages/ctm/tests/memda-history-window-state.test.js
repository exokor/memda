'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadMemdaSession() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const sandbox = {
    window: {}, document: new Proxy({}, { get: () => noopProxy }), navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: (fn) => { fn(); return 0; }, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 0; }, cancelAnimationFrame: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value }, console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/core/frame-slot.js'), 'utf8') + '\n' + code, sandbox); // frame-slot.js loads before memda-session.js in index.html
  return sandbox.window.MemdaSession;
}

function row(index, content) {
  return {
    historyRowUuid: `row-${index}`,
    historyIndex: index,
    role: index % 2 ? 'assistant' : 'user',
    content: content || `message-${index}`,
  };
}

test('identity overlay preserves loaded prefix and replaces matching authoritative rows', () => {
  const WS = loadMemdaSession();
  const merged = WS.mergeHistoryRowsByIdentity(
    [row(0), row(1), row(4, 'stale'), row(5)],
    [row(2), row(3), row(4, 'fresh')],
  );

  assert.deepEqual(Array.from(merged, (message) => message.historyRowUuid), [
    'row-0', 'row-1', 'row-2', 'row-3', 'row-4', 'row-5',
  ]);
  assert.equal(merged[4].content, 'fresh');
});

test('loaded history ranges coalesce adjacent windows but preserve real gaps', () => {
  const WS = loadMemdaSession();
  let ranges = WS.mergeLoadedHistoryRange([], 60, 120);
  ranges = WS.mergeLoadedHistoryRange(ranges, 0, 60);
  ranges = WS.mergeLoadedHistoryRange(ranges, 180, 240);

  assert.deepEqual(Array.from(ranges, (range) => Array.from(range)), [[0, 120], [180, 240]]);
});

test('jump-to-live visibility follows viewport review state as well as server pagination', () => {
  const WS = loadMemdaSession();

  assert.equal(WS.shouldShowJumpToPresent({ _histHasNewer: false, _followLive: false }), true);
  assert.equal(WS.shouldShowJumpToPresent({ _histHasNewer: false, _followLive: true }), false);
  assert.equal(WS.shouldShowJumpToPresent({ _histHasNewer: true, _followLive: true }), true);
});

test('jump-to-live scrolls the mounted live edge immediately without waiting for history', () => {
  const WS = loadMemdaSession();
  let sentinelScrolls = 0;
  const sentinel = {
    scrollIntoView(options) {
      sentinelScrolls += 1;
      assert.equal(options.block, 'end');
    },
  };
  const area = {
    scrollTop: 0,
    scrollHeight: 900,
    clientHeight: 300,
    querySelector: (selector) => selector === '.memda-present-sentinel' ? sentinel : null,
  };
  const ws = { _followLive: false, _liveUnreadCount: 3 };

  assert.equal(WS._scrollMemdaToPresentForTest(ws, area), true);
  assert.equal(ws._followLive, true);
  assert.equal(ws._liveUnreadCount, 0);
  assert.equal(area.scrollTop, 900);
  assert.ok(sentinelScrolls >= 1);
});

test('new live activity increments only while the viewport is in review mode', () => {
  const WS = loadMemdaSession();
  const reviewing = { _followLive: false, _liveUnreadCount: 1 };
  const following = { _followLive: true, _liveUnreadCount: 0 };

  assert.equal(WS._noteUnseenLiveActivityForTest(reviewing), 2);
  assert.equal(WS._noteUnseenLiveActivityForTest(following), 0);
});

test('discontinuous history ranges retain the newest range as the recent island', () => {
  const WS = loadMemdaSession();
  const presentation = WS._historyRangePresentationForTest([[0, 120], [180, 240]]);

  assert.equal(presentation.hasGap, true);
  assert.deepEqual(Array.from(presentation.recentRange), [180, 240]);
  assert.deepEqual(
    Array.from(presentation.olderRanges, (range) => Array.from(range)),
    [[0, 120]],
  );
  assert.equal(presentation.recentLabel, 'Recent activity');
});

test('partial import overlays an older authoritative page without discarding the recent island', () => {
  const WS = loadMemdaSession();
  const recentRows = [row(180), row(181)];
  const importedRows = [row(0), row(1)];
  const merged = WS._mergeRecentHistoryDuringImportForTest(recentRows, importedRows, {
    importProgress: { state: 'migrating', ingestedBytes: 1024, totalBytes: 4096 },
    sameOrdering: true,
  });

  assert.deepEqual(Array.from(merged, (message) => message.historyRowUuid), [
    'row-0', 'row-1', 'row-180', 'row-181',
  ]);
});

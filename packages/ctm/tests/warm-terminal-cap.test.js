'use strict';

// A LIVE, non-visible terminal past TERMINAL_HOT_CACHE_LIMIT is disposed (remote-first, then least
// recently active) through the existing evicted-buffer/dispose path; a session holding input or
// an open bootstrap/switch episode keeps its terminal; a disposed live session re-activates
// through the existing bootstrap (`_terminalBootstrapRequired`).
//
// The REAL functions are sliced out of the dashboard client source (public/index.html +
// public/js/terminal/runtime-12.js) and run in a vm context with the browser collaborators
// stubbed -- the production decision logic runs, not a re-implementation.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const fs = require('node:fs');
const { readDashboardClientSourceMasked } = require('./helpers/dashboard-client-source');
const { createClientDiagHandler } = require('../lib/client-diag-handler');

const client = readDashboardClientSource(path.join(__dirname, '..'));
const fn = name => extractFunctionSource(client, name, { kind: 'function' }).text;
const limitMatch = /const TERMINAL_HOT_CACHE_LIMIT = (\d+);/.exec(client);
assert.ok(limitMatch, 'TERMINAL_HOT_CACHE_LIMIT must be defined in the dashboard client');
const TERMINAL_HOT_CACHE_LIMIT = Number(limitMatch[1]);

// Hub desktop parity (the hubDesktopParity flag): the
// top-level constants the recency exemption and the TTL sweep read, sliced the same way.
const constLine = name => {
  const m = new RegExp('^const ' + name + ' = [^\\n]*;', 'm').exec(client);
  assert.ok(m, name + ' must be defined in the dashboard client');
  return m[0];
};

const SOURCE = [
  constLine('HUB_DESKTOP_RECENT_BOX_TABS'),
  constLine('TERMINAL_EVICTED_RECORD_TTL_MS'),
  constLine('BOX_EVICTED_RECORD_TTL_MS'),
  constLine('_evictedRecordExpiredIds'),
  fn('_isBoxSessionRow'),
  fn('_hubDesktopParityEnabled'),
  fn('_recentBoxTabIds'),
  fn('_evictedBufferRecordTtlMs'),
  fn('_noteEvictedRecordExpired'),
  fn('_noteEvictedRehydrateWhy'),
  fn('_runEvictedBufferRecordReleaseSweep'),
  fn('_warmTerminalDisposalBlocked'),
  fn('_warmTerminalEvictionRank'),
  fn('_scheduleTerminalHotCacheEviction'),
  fn('_disposeTerminalForHotCache'),
  fn('_pruneTerminalHotCache'),
  fn('_terminalBootstrapRequired'),
  fn('_collectVisibleSessionIds'),
].join('\n\n');

function makeHarness() {
  const calls = { released: [], diag: [], registered: [], disposedTerms: [] };
  const ctx = {
    console,
    TERMINAL_HOT_CACHE_LIMIT,
    state: { sessions: new Map(), terminalHotOrder: [], activeTab: null, splitRoot: null },
    _activationClickTimestamps: new Map(),
    Date,
    window: {
      TerminalHistoryViewport: { isActive: () => false, park: () => {}, residentStats: () => null },
      HistoryPaintedRows: { drop: () => {} },
    },
    send: msg => { calls.diag.push(msg); return true; },
    setTimeout, clearTimeout,
    _deferOutgoingCaptureEnabled: () => false, // dispose synchronously: the prune result is observable at once
    _runOnNextIdleAfterPaint: f => f(),
    _releaseWarmTerminalRenderer: (s, reason) => { calls.released.push([s._id, reason]); return true; },
    _captureTerminalScrollbackForRestore: s => { s._savedScrollbackText = 'scrollback:' + s._id; },
    _switchIdentitySnapshotEnabled: () => false,
    _evictedBufferRehydrateEnabled: () => true,
    _capTerminalRestoreTextSize: text => text,
    _disposeTerminalRenderer: () => {},
    _registerWarmSessionSurface: (id, s) => { calls.registered.push([id, s.term]); },
    isSessionVisibleInSplit: id => {
      if (!ctx.state.splitRoot) return false;
      return ctx.state.splitRoot.leaves.some(leaf => leaf.sessionId === id);
    },
    allLeaves: root => root.leaves,
  };
  vm.createContext(ctx);
  vm.runInContext(SOURCE + '\nthis.__api = { _pruneTerminalHotCache, _disposeTerminalForHotCache, _terminalBootstrapRequired, _collectVisibleSessionIds, _warmTerminalEvictionRank, _recentBoxTabIds, _runEvictedBufferRecordReleaseSweep, _evictedBufferRecordTtlMs, _noteEvictedRehydrateWhy, TERMINAL_EVICTED_RECORD_TTL_MS, BOX_EVICTED_RECORD_TTL_MS };', ctx);
  return { ctx, calls, api: ctx.__api };
}

function addSession(h, id, extra) {
  const term = { cols: 120, rows: 40, dispose() { h.calls.disposedTerms.push(id); } };
  const s = {
    _id: id,
    term,
    writer: { queue: '', scheduled: false },
    container: null,
    ...(extra || {}),
  };
  s.meta = { type: 'pty', ...((extra && extra.meta) || {}) }; // after the spread: extra.meta never drops type
  h.ctx.state.sessions.set(id, s);
  h.ctx.state.terminalHotOrder.push(id); // oldest first, as _touchTerminalHotCache keeps it
  return s;
}

function liveTerminals(h) {
  // Same predicate as window.__ctmClientMemoryProbe (public/index.html): s.term && not memda.
  let n = 0;
  for (const [, s] of h.ctx.state.sessions) if (s && s.term && s.meta?.type !== 'memda') n += 1;
  return n;
}

test('111 live rows -> after one prune liveTerminals <= visible + TERMINAL_HOT_CACHE_LIMIT', () => {
  const h = makeHarness();
  for (let i = 0; i < 111; i += 1) addSession(h, 'live-' + i);
  h.ctx.state.activeTab = 'live-110';
  assert.equal(liveTerminals(h), 111);
  h.api._pruneTerminalHotCache(h.ctx.state.activeTab, { trigger: 'timer' });
  const visible = h.api._collectVisibleSessionIds().size;
  assert.ok(liveTerminals(h) <= visible + TERMINAL_HOT_CACHE_LIMIT,
    `liveTerminals ${liveTerminals(h)} must be <= ${visible} + ${TERMINAL_HOT_CACHE_LIMIT}`);
  assert.equal(liveTerminals(h), TERMINAL_HOT_CACHE_LIMIT, 'the cap is filled, not over-evicted');
  assert.ok(h.ctx.state.sessions.get('live-110').term, 'the active tab is never disposed');
  // least recently active go first: the three newest survive.
  for (const id of ['live-108', 'live-109', 'live-110']) assert.ok(h.ctx.state.sessions.get(id).term, id);
  const row = h.calls.diag.find(m => m.event === 'hot-cache-prune');
  assert.equal(row.details.disposedCount, 108);
  assert.equal(row.details.trigger, 'timer');
});

test('split leaves are visible and kept; the cap still bounds the rest', () => {
  const h = makeHarness();
  for (let i = 0; i < 111; i += 1) addSession(h, 'live-' + i);
  h.ctx.state.activeTab = 'live-50';
  h.ctx.state.splitRoot = { leaves: [{ sessionId: 'live-50' }, { sessionId: 'live-3' }, { sessionId: 'live-7' }, { sessionId: 'live-90' }] };
  h.api._pruneTerminalHotCache(h.ctx.state.activeTab, { trigger: 'activation' });
  const visible = h.api._collectVisibleSessionIds();
  assert.equal(visible.size, 4);
  for (const id of visible) assert.ok(h.ctx.state.sessions.get(id).term, 'visible ' + id + ' kept');
  assert.ok(liveTerminals(h) <= visible.size + TERMINAL_HOT_CACHE_LIMIT);
});

test('eviction ordering: exited first, then remote live (remote-mirror or another machine), then local LRU', () => {
  const h = makeHarness();
  addSession(h, 'local-old');
  addSession(h, 'remote-box', { meta: { machine: 'box-b.example', machineSelf: false } });
  addSession(h, 'local-mid');
  addSession(h, 'mirror', { meta: { parkReason: 'remote-mirror' } });
  addSession(h, 'self-machine', { meta: { machine: 'box-a.example', machineSelf: true } });
  addSession(h, 'exited', { _exited: true });
  addSession(h, 'active');
  h.ctx.state.activeTab = 'active';
  assert.equal(h.api._warmTerminalEvictionRank(h.ctx.state.sessions.get('exited')), 0);
  assert.equal(h.api._warmTerminalEvictionRank(h.ctx.state.sessions.get('remote-box')), 1);
  assert.equal(h.api._warmTerminalEvictionRank(h.ctx.state.sessions.get('mirror')), 1);
  assert.equal(h.api._warmTerminalEvictionRank(h.ctx.state.sessions.get('self-machine')), 2);
  // 7 live, budget for non-protected = 3 - 1 = 2 -> evict 4: exited, remote-box, mirror, local-old.
  h.api._pruneTerminalHotCache('active', { trigger: 'timer' });
  assert.deepEqual(h.calls.disposedTerms, ['exited', 'remote-box', 'mirror', 'local-old']);
  for (const id of ['local-mid', 'self-machine', 'active']) assert.ok(h.ctx.state.sessions.get(id).term, id + ' kept');
});

test('a disposed live session re-activates through the existing bootstrap with its record kept', () => {
  const h = makeHarness();
  const target = addSession(h, 'target', { _stateSyncBaseline: { seq: 17 }, _terminalProcessGeneration: 2 });
  for (let i = 0; i < 4; i += 1) addSession(h, 'live-' + i);
  h.ctx.state.activeTab = 'live-3';
  assert.equal(h.api._terminalBootstrapRequired(target, { hasReusableHotTerminal: false }), false,
    'a warm live terminal needs no bootstrap before disposal');
  h.api._pruneTerminalHotCache('live-3', { trigger: 'timer' });
  assert.equal(target.term, null, 'the least recently active live session is disposed');
  assert.equal(target.needsTerminal, true);
  assert.equal(target._exited, undefined, 'still live');
  assert.equal(h.api._terminalBootstrapRequired(target, { hasReusableHotTerminal: false }), true,
    'activation takes the existing bootstrap path');
  assert.equal(target._evictedBufferRecord.content, 'scrollback:target', 'evicted-buffer record captured');
  assert.equal(target._evictedBufferRecord.appliedSeq, 17);
  assert.deepEqual(h.calls.registered.find(([id]) => id === 'target'), ['target', null],
    'the surface runtime drops the disposed xterm');
  assert.ok(!h.calls.released.some(([id]) => id === 'target'), 'disposed, not only renderer-released');
});

test('held input, an open bootstrap, an open switch episode or an in-flight apply is never disposed', () => {
  const blockers = {
    'held-bootstrap-input': { _terminalBootstrapHeldInput: 'ls\r' },
    'held-attachment': { _terminalAttachmentHeld: { sinceAt: 1, heldBytes: 3 } },
    'send-retry-queue': { _terminalInputSendRetryQueue: 'y' },
    'bootstrap-pending': { _terminalBootstrapPending: true },
    'bootstrap-awaiting-live': { _terminalBootstrapAwaitingLive: { since: 1, socketGeneration: 1 } },
    'bootstrap-retry': { _terminalBootstrapRetryTimer: 42 },
    'switch-episode': { _switchPaintEpisode: { settled: false } },
    'frame-apply': { _stateSyncFrameApplyPending: true },
    'restore-in-progress': { _snapshotRestoreInProgress: true },
  };
  const h = makeHarness();
  for (const [id, extra] of Object.entries(blockers)) addSession(h, id, extra);
  addSession(h, 'settled-episode', { _switchPaintEpisode: { settled: true } });
  addSession(h, 'plain');
  addSession(h, 'active');
  h.ctx.state.activeTab = 'active';
  h.api._pruneTerminalHotCache('active', { trigger: 'timer' });
  for (const id of Object.keys(blockers)) {
    assert.ok(h.ctx.state.sessions.get(id).term, id + ' must keep its terminal');
    assert.ok(h.calls.released.some(([sid, reason]) => sid === id && reason === 'hot-cache-live'),
      id + ' only loses its renderer');
  }
  assert.equal(h.ctx.state.sessions.get('settled-episode').term, null, 'a settled episode is not a blocker');
  assert.equal(h.ctx.state.sessions.get('plain').term, null);
  // Direct call (the deferred eviction re-validates at idle time): still refused.
  assert.equal(h.api._disposeTerminalForHotCache('bootstrap-pending'), false);
  assert.ok(h.ctx.state.sessions.get('bootstrap-pending').term);
});

test('input that arrives between selection and the deferred dispose still blocks it', () => {
  const h = makeHarness();
  h.ctx._deferOutgoingCaptureEnabled = () => true;
  const idle = [];
  h.ctx._runOnNextIdleAfterPaint = f => { idle.push(f); };
  const s = addSession(h, 'late-input');
  for (let i = 0; i < 4; i += 1) addSession(h, 'live-' + i);
  h.ctx.state.activeTab = 'live-3';
  h.api._pruneTerminalHotCache('live-3', { trigger: 'timer' });
  assert.ok(s.term, 'deferred: nothing disposed on the selection tick');
  s._terminalBootstrapHeldInput = 'echo hi\r';
  idle.splice(0).forEach(f => f());
  assert.ok(s.term, 'held input at idle time refuses the dispose');
  assert.equal(s._terminalBootstrapHeldInput, 'echo hi\r', 'held input untouched');
});

test('visible tabs are never disposed even when everything else is blocked or gone', () => {
  const h = makeHarness();
  addSession(h, 'a');
  addSession(h, 'b');
  h.ctx.state.activeTab = 'a';
  h.ctx.state.splitRoot = { leaves: [{ sessionId: 'a' }, { sessionId: 'b' }] };
  assert.equal(h.api._disposeTerminalForHotCache('a'), false);
  assert.equal(h.api._disposeTerminalForHotCache('b'), false);
  assert.ok(h.ctx.state.sessions.get('a').term && h.ctx.state.sessions.get('b').term);
});

// ---- hub desktop parity: recent box tabs and record TTL ------------------------------------------

const BOX = { machine: 'box-a.example', machineSelf: false };

test('the 3 most recently activated box tabs are never chosen for disposal; older box tabs still go first', () => {
  const h = makeHarness();
  const clicks = h.ctx._activationClickTimestamps;
  for (let i = 0; i < 6; i += 1) {
    addSession(h, 'box-' + i, { meta: BOX });
    clicks.set('box-' + i, 1000 + i * 10); // box-5 is the most recent activation
  }
  addSession(h, 'local-a');
  addSession(h, 'local-b');
  addSession(h, 'active');
  h.ctx.state.activeTab = 'active';
  assert.deepEqual([...h.api._recentBoxTabIds([...h.ctx.state.sessions.keys()])].sort(), ['box-3', 'box-4', 'box-5']);
  h.api._pruneTerminalHotCache('active', { trigger: 'timer' });
  for (const id of ['box-3', 'box-4', 'box-5', 'active']) assert.ok(h.ctx.state.sessions.get(id).term, id + ' kept');
  for (const id of ['box-0', 'box-1', 'box-2', 'local-a', 'local-b']) assert.equal(h.ctx.state.sessions.get(id).term, null, id + ' disposed');
  // Box tabs still go before local ones (the eviction rank is unchanged for the rest).
  assert.deepEqual(h.calls.disposedTerms.slice(0, 3), ['box-0', 'box-1', 'box-2']);
});

test('ties go to recency (the later hot-order slot); a never-activated or exited box tab is not exempt', () => {
  const h = makeHarness();
  const clicks = h.ctx._activationClickTimestamps;
  addSession(h, 'tie-old', { meta: BOX });
  addSession(h, 'tie-new', { meta: BOX });
  addSession(h, 'recent-1', { meta: BOX });
  addSession(h, 'recent-2', { meta: BOX });
  addSession(h, 'never-clicked', { meta: BOX });
  addSession(h, 'exited-box', { meta: BOX, _exited: true });
  clicks.set('tie-old', 500); clicks.set('tie-new', 500); clicks.set('recent-1', 900); clicks.set('recent-2', 950);
  clicks.set('exited-box', 999);
  const recent = h.api._recentBoxTabIds([...h.ctx.state.sessions.keys()]);
  assert.deepEqual([...recent].sort(), ['recent-1', 'recent-2', 'tie-new']);
});

test('flag off (CTM_HUB_DESKTOP_PARITY=0): recent box tabs are evicted exactly as before', () => {
  const run = (flags) => {
    const h = makeHarness();
    if (flags) h.ctx.window.CTM_AGENT_UI_FLAGS = flags;
    const clicks = h.ctx._activationClickTimestamps;
    for (let i = 0; i < 4; i += 1) { addSession(h, 'box-' + i, { meta: BOX }); clicks.set('box-' + i, 100 + i); }
    addSession(h, 'local-a');
    addSession(h, 'active');
    h.ctx.state.activeTab = 'active';
    h.api._pruneTerminalHotCache('active', { trigger: 'timer' }); // 5 non-protected, budget 2
    return h.calls.disposedTerms;
  };
  assert.deepEqual(run({ sharedRenderer: true, hubDesktopParity: false }), ['box-0', 'box-1', 'box-2'], 'pre-parity order');
  assert.deepEqual(run(null), ['box-0', 'local-a'], 'flag on: box-1..3 are exempt and still count against the budget');
});

function recordFor(h, id, meta, ageMs) {
  const s = addSession(h, id, { meta });
  s.term = null;
  s.needsTerminal = true;
  s._evictedBufferRecord = { content: 'x', capturedAt: Date.now() - ageMs, box: !!(meta && meta.machine) };
  return s;
}

test('a box tab\'s record lives 60 min, a local tab\'s 10 min', () => {
  const h = makeHarness();
  assert.equal(h.api.TERMINAL_EVICTED_RECORD_TTL_MS, 10 * 60_000);
  assert.equal(h.api.BOX_EVICTED_RECORD_TTL_MS, 60 * 60_000);
  const box11 = recordFor(h, 'box-11min', BOX, 11 * 60_000);
  const box59 = recordFor(h, 'box-59min', BOX, 59 * 60_000);
  const box61 = recordFor(h, 'box-61min', BOX, 61 * 60_000);
  const local9 = recordFor(h, 'local-9min', null, 9 * 60_000);
  const local11 = recordFor(h, 'local-11min', null, 11 * 60_000);
  h.api._runEvictedBufferRecordReleaseSweep();
  assert.ok(box11._evictedBufferRecord, 'box record at 11 min kept');
  assert.ok(box59._evictedBufferRecord, 'box record at 59 min kept');
  assert.equal(box61._evictedBufferRecord, null, 'box record at 61 min swept');
  assert.ok(local9._evictedBufferRecord, 'local record at 9 min kept');
  assert.equal(local11._evictedBufferRecord, null, 'local record at 11 min swept (unchanged)');
});

test('the dispose-time record says whether it is a box tab (meta is not restored yet at rehydrate)', () => {
  const h = makeHarness();
  const box = addSession(h, 'box', { meta: BOX });
  const local = addSession(h, 'local');
  addSession(h, 'active');
  h.ctx.state.activeTab = 'active';
  h.api._disposeTerminalForHotCache('box');
  h.api._disposeTerminalForHotCache('local');
  assert.equal(box._evictedBufferRecord.box, true);
  assert.equal(local._evictedBufferRecord.box, false);
});

test('flag off: a box record is swept at the local 10 min TTL', () => {
  const h = makeHarness();
  h.ctx.window.CTM_AGENT_UI_FLAGS = { hubDesktopParity: false };
  const box11 = recordFor(h, 'box-11min', BOX, 11 * 60_000);
  h.api._runEvictedBufferRecordReleaseSweep();
  assert.equal(box11._evictedBufferRecord, null);
});

test('a record the TTL sweep dropped makes the next rehydrate report l0Why "expired", once', () => {
  const h = makeHarness();
  const swept = recordFor(h, 'local-11min', null, 11 * 60_000);
  h.api._runEvictedBufferRecordReleaseSweep();
  assert.equal(swept._evictedBufferRecord, null);
  const episode = { settled: false };
  const fresh = { _switchPaintEpisode: episode };
  assert.equal(h.api._noteEvictedRehydrateWhy(fresh, 'local-11min', 'no-record'), false);
  assert.equal(episode.l0Why, 'expired');
  const episode2 = { settled: false };
  h.api._noteEvictedRehydrateWhy({ _switchPaintEpisode: episode2 }, 'local-11min', 'no-record');
  assert.equal(episode2.l0Why, 'no-record', 'the tombstone is single-use');
});

// =================================================================================================
// The former switch-paint test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
test.describe('switch paint: l0Why, hiddenMs and the stale-paint marker', () => {
  // The switch parts and the stale-paint marker of hub desktop parity:
  //   - the switch episode reports the hidden time inside its ttp window as `hiddenMs`, and the server
  //     row keeps it;
  //   - every switch that consults the evicted record carries `l0Why` (why it did or did not paint);
  //   - an evicted box tab's hit, and a warm box tab's stale buffer, show "as of HH:MM:SS · updating"
  //     in the pane; the first live frame removes it (unit half -- the render half is a browser check).
  //
  // The REAL functions are sliced from the dashboard client source (public/index.html + runtime-12.js)
  // and run in a vm context with a tiny fake DOM; the state-sync-client part is required as shipped.

  const ROOT = path.join(__dirname, '..');
  const { source: client, masked } = readDashboardClientSourceMasked(ROOT);
  const fn = name => extractFunctionSource(client, name, { kind: 'function' }).text;
  // A top-level `const NAME = ...;` -- scanned on the masked text (same offsets), so a ';' or a bracket
  // inside a string literal never ends the statement early.
  function constStatement(name) {
    const match = new RegExp('^const ' + name + ' = ', 'm').exec(masked);
    assert.ok(match, name + ' must exist in the dashboard client');
    let depth = 0;
    let i = match.index;
    for (; i < masked.length; i += 1) {
      const ch = masked[i];
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
      else if (ch === ';' && depth === 0) break;
    }
    return client.slice(match.index, i + 1);
  }

  const FRAME_SLOT_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'frame-slot.js'), 'utf8');
  const SOURCE = [
    FRAME_SLOT_SRC,
    constStatement('TERMINAL_RESTORE_TEXT_MAX_BYTES'),
    constStatement('_evictedRecordExpiredIds'),
    constStatement('_stalePaintMarkers'),
    constStatement('STALE_PAINT_MARKER_CSS'),
    fn('_evictedBufferRehydrateEnabled'),
    fn('_capTerminalRestoreTextSize'),
    fn('_isBoxSessionRow'),
    fn('_hubDesktopParityEnabled'),
    fn('_noteEvictedRehydrateWhy'),
    fn('_stalePaintMarkerText'),
    fn('_showStalePaintMarker'),
    fn('_clearStalePaintMarker'),
    fn('_checkStalePaintMarkers'),
    fn('_markWarmStalePaint'),
    fn('_applyEvictedBufferRehydrate'),
  ].join('\n\n');

  // ---- a fake DOM: just what the marker touches -----------------------------------------------
  function fakeElement(tag) {
    return {
      tagName: tag, children: [], parentNode: null, style: {}, attrs: {}, textContent: '', className: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this; this.children.push(child); return child;
      },
      removeChild(child) { this.children = this.children.filter(c => c !== child); child.parentNode = null; return child; },
    };
  }

  function makeHarness(opts) {
    const o = opts || {};
    const panes = new Map();
    const calls = { writes: [] };
    const ctx = {
      console, Date, Map, Set, Number, String, Math,
      state: { sessions: new Map(), activeTab: null, _lastDeclaredView: { ids: new Set(), activeId: '' } },
      window: {
        CTM_EVICTED_BUFFER_REHYDRATE: o.rehydrate === false ? false : true,
        CTM_APPLY_SPAN: false,
        CTM_AGENT_UI_FLAGS: o.flags || { sharedRenderer: true, hubDesktopParity: true },
        StateSyncClient: require('../public/js/state-sync-client'),
      },
      document: {
        getElementById: id => panes.get(id) || null,
        createElement: tag => fakeElement(tag),
      },
      _activationPaintTelemetry: new Map(),
      chunkedWrite: (s, data, onDone) => { calls.writes.push(data); if (onDone) onDone(); },
      _captureActivationFirstPaint: () => {},
      _reportActivationPaint: () => {},
      requestAnimationFrame: cb => { cb(); return 1; },
    };
    vm.createContext(ctx);
    vm.runInContext(SOURCE + '\nthis.__api = { _applyEvictedBufferRehydrate, _noteEvictedRehydrateWhy, _markWarmStalePaint, _clearStalePaintMarker, _checkStalePaintMarkers, _stalePaintMarkerText };', ctx);
    const pane = id => { const el = fakeElement('div'); el.id = 'term-' + id; panes.set('term-' + id, el); return el; };
    return { ctx, api: ctx.__api, pane, calls };
  }

  const BOX = { machine: 'box-a.example', machineSelf: false };
  const recordFor = (box, extra) => ({
    content: 'hello box\r\n', grid: { cols: 80, rows: 24 }, appliedSeq: 9, viewportFp: 'fp',
    capturedAt: Date.now() - 5 * 60_000, processGeneration: 2, box, ...(extra || {}),
  });
  function freshSession(h, id, extra) {
    const s = {
      _id: id, term: { cols: 80, rows: 24, resize() {}, write() {} }, _terminalProcessGeneration: 2,
      _switchPaintEpisode: { settled: false }, _stateSyncBaseline: { seq: 1 }, ...(extra || {}),
    };
    h.ctx.state.sessions.set(id, s);
    return s;
  }
  const markerIn = pane => pane.children.find(c => c.className === 'ctm-stale-paint-marker') || null;

  // ---- l0Why on every consult ------------------------------------------------------------

  test('each rehydrate outcome names its reason on the open switch episode', () => {
    const cases = [
      ['hit', s => { s._evictedBufferRecord = recordFor(false); }, true],
      ['no-record', () => {}, false],
      ['l0-cache-applied', s => { s._evictedBufferRecord = recordFor(false); s._l0CacheApplied = true; }, false],
      ['stale-generation', s => { s._evictedBufferRecord = recordFor(false, { processGeneration: 7 }); }, false],
      ['stale-capture', s => { s._evictedBufferRecord = recordFor(false, { capturedAt: Date.now() + 60_000 }); }, false],
      ['empty', s => { s._evictedBufferRecord = recordFor(false, { content: '' }); }, false],
      ['error', s => { s._evictedBufferRecord = recordFor(false); s.term.resize = () => { throw new Error('boom'); }; s.term.cols = 1; }, false],
      ['no-term', s => { s.term = null; }, false],
    ];
    for (const [why, setup, expected] of cases) {
      const h = makeHarness();
      const s = freshSession(h, 'sess-' + why);
      setup(s);
      assert.equal(h.api._applyEvictedBufferRehydrate(s, s._id), expected, why + ' return value unchanged');
      assert.equal(s._switchPaintEpisode.l0Why, why, why);
    }
    const h = makeHarness({ rehydrate: false });
    const s = freshSession(h, 'flag-off');
    s._evictedBufferRecord = recordFor(false);
    assert.equal(h.api._applyEvictedBufferRehydrate(s, s._id), false);
    assert.equal(s._switchPaintEpisode.l0Why, 'disabled');
    assert.ok(s._evictedBufferRecord, 'flag off still never touches the record');
  });

  test('the summary row carries l0Why and hiddenMs only when they say something; the server keeps both', () => {
    const ssc = require('../public/js/state-sync-client');
    const quiet = ssc.beginSwitchEpisode('s1', Date.now());
    ssc.noteEpisodeTtp(quiet, 40);
    const quietRow = ssc.buildSwitchEpisodeSummary(quiet);
    assert.equal('hiddenMs' in quietRow, false, 'an always-visible switch keeps the old row shape');
    assert.equal('l0Why' in quietRow, false);
    quiet.l0Why = 'hit';
    assert.equal(ssc.buildSwitchEpisodeSummary(quiet).l0Why, 'hit');

    const records = [];
    const handle = createClientDiagHandler({
      getSession: () => ({}),
      recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
      now: () => 1000,
    });
    handle({}, { id: 's1', event: 'switch-episode-summary', details: { switchId: 'a-1', ttpMs: 9000, hiddenMs: 8200, l0Why: 'expired' } });
    handle({}, { id: 's2', event: 'switch-episode-summary', details: { switchId: 'a-2', ttpMs: 50, hiddenMs: -4, l0Why: 42 } });
    assert.equal(records[0].event, 'client-switch-episode-summary');
    assert.equal(records[0].details.hiddenMs, 8200);
    assert.equal(records[0].details.l0Why, 'expired');
    assert.equal('hiddenMs' in records[1].details, false, 'junk hiddenMs is dropped');
    assert.equal('l0Why' in records[1].details, false, 'a non-string l0Why is dropped');
  });

  // ---- hidden time inside the ttp window ----------------------------------------------------

  test('hiding the page mid-episode reports hiddenMs ~ the hidden span; ttpMs stays raw', () => {
    const realNow = Date.now;
    const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
    const realDocument = globalThis.document;
    const listeners = [];
    const fakeDoc = { hidden: false, addEventListener: (type, cb) => { if (type === 'visibilitychange') listeners.push(cb); } };
    const ids = Object.keys(require.cache).filter(k => k.includes(`${path.sep}state-sync-client`));
    const saved = ids.map(k => [k, require.cache[k]]);
    const savedCore = globalThis.__StateSyncClientCore;
    let now = 1_000_000;
    try {
      Date.now = () => now;
      globalThis.document = fakeDoc;
      for (const k of ids) delete require.cache[k];
      delete globalThis.__StateSyncClientCore;
      const ssc = require('../public/js/state-sync-client');
      const flip = hidden => { fakeDoc.hidden = hidden; listeners.forEach(cb => cb()); };
      const episode = ssc.beginSwitchEpisode('box-1', now);
      assert.equal(listeners.length, 1, 'the first switch arms one visibilitychange listener');
      ssc.beginSwitchEpisode('box-0', now);
      assert.equal(listeners.length, 1, 'and only one');
      now += 2_000; flip(true);          // hidden 2 s after the click
      now += 60_000; flip(false);        // back after 60 s
      now += 1_500;                      // first paint 1.5 s later
      ssc.noteEpisodeTtp(episode, now - episode.startedAt);
      const row = ssc.buildSwitchEpisodeSummary(episode);
      assert.equal(row.ttpMs, 63_500, 'ttpMs is unchanged (raw)');
      assert.equal(row.hiddenMs, 60_000, 'hiddenMs = the hidden span');
      assert.equal(row.ttpMs - row.hiddenMs, 3_500, 'what the owner waited');
      // Hidden time AFTER the ttp is not charged to it.
      now += 1_000; flip(true); now += 30_000; flip(false);
      assert.equal(ssc.buildSwitchEpisodeSummary(episode).hiddenMs, 60_000);
      // An episode still open while hidden counts up to now.
      const open = ssc.beginSwitchEpisode('box-2', now);
      flip(true); now += 5_000;
      assert.equal(ssc.buildSwitchEpisodeSummary(open).hiddenMs, 5_000);
      flip(false);
    } finally {
      Date.now = realNow;
      if (hadDocument) globalThis.document = realDocument; else delete globalThis.document;
      for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}state-sync-client`)) delete require.cache[k];
      globalThis.__StateSyncClientCore = savedCore;
      for (const [k, mod] of saved) require.cache[k] = mod;
    }
  });

  // ---- the "as of" marker (unit half) -------------------------------------------------

  test('an evicted box tab\'s hit shows "as of HH:MM:SS · updating" in its pane; a local tab\'s does not', () => {
    const h = makeHarness();
    const boxPane = h.pane('box-1');
    const localPane = h.pane('local-1');
    const box = freshSession(h, 'box-1', { _evictedBufferRecord: recordFor(true) });
    const local = freshSession(h, 'local-1', { _evictedBufferRecord: recordFor(false) });
    const asOf = box._evictedBufferRecord.capturedAt;
    assert.equal(h.api._applyEvictedBufferRehydrate(box, 'box-1'), true);
    assert.equal(h.api._applyEvictedBufferRehydrate(local, 'local-1'), true);
    assert.equal(box._switchPaintEpisode.l0Why, 'hit', 'the switch reports evicted-hit as l0Why "hit"');
    const marker = markerIn(boxPane);
    assert.ok(marker, 'the box pane shows the marker');
    assert.match(marker.textContent, /^as of \d\d:\d\d:\d\d · updating$/);
    assert.equal(marker.textContent, h.api._stalePaintMarkerText(asOf), 'as of the record capture time');
    assert.equal(marker.style.cssText.includes('top:8px') && marker.style.cssText.includes('left:12px'), true, 'chip slot: top-left');
    assert.equal(markerIn(localPane), null, 'no marker on a local tab');
    assert.deepEqual(h.calls.writes, ['hello box\r\n', 'hello box\r\n'], 'the marker is DOM text, never a terminal write');
  });

  test('the first live frame removes the marker (state-sync-client _settleAppliedFrame hook)', () => {
    const h = makeHarness();
    const pane = h.pane('box-1');
    const s = freshSession(h, 'box-1', { _evictedBufferRecord: recordFor(true) });
    h.api._applyEvictedBufferRehydrate(s, 'box-1');
    assert.ok(markerIn(pane));
    const core = require('../public/js/state-sync-client/core');
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const realWindow = globalThis.window;
    try {
      globalThis.window = { _clearStalePaintMarker: h.api._clearStalePaintMarker };
      core.parts.noteEpisode._settleAppliedFrame(s, { id: 'box-1', seq: 5, changedRows: [] }, '', {});
      assert.equal(markerIn(pane), null, 'removed on the first live frame');
      // A frame for a session with no marker is a no-op (one map size check per frame).
      assert.equal(h.api._clearStalePaintMarker(s, 'box-1'), false);
    } finally {
      if (hadWindow) globalThis.window = realWindow; else delete globalThis.window;
    }
  });

  test('a snapshot path (a new authoritative baseline, no state-sync frame) also removes it on the 2 s sweep tick', () => {
    const h = makeHarness();
    const pane = h.pane('box-1');
    const s = freshSession(h, 'box-1', { _evictedBufferRecord: recordFor(true) });
    h.api._applyEvictedBufferRehydrate(s, 'box-1');
    h.api._checkStalePaintMarkers();
    assert.ok(markerIn(pane), 'nothing authoritative yet: still shown');
    s._stateSyncBaseline = { seq: 12 };
    h.api._checkStalePaintMarkers();
    assert.equal(markerIn(pane), null);
    // The sweep calls the check (index.html, guarded so the sliced sweep still runs alone).
    assert.match(fn('_runEvictedBufferRecordReleaseSweep'), /_checkStalePaintMarkers\(\)/);
  });

  test('a warm box tab out of view gets the marker as of its last frame; in-view, local or flag off do not', () => {
    const h = makeHarness();
    const pane = h.pane('box-warm');
    const at = Date.now() - 90_000;
    freshSession(h, 'box-warm', { meta: BOX, _terminalFrameAppliedAt: at });
    assert.equal(h.api._markWarmStalePaint('box-warm'), true);
    assert.equal(markerIn(pane).textContent, h.api._stalePaintMarkerText(at));

    h.pane('box-split');
    freshSession(h, 'box-split', { meta: BOX, _terminalFrameAppliedAt: at });
    h.ctx.state._lastDeclaredView.ids.add('box-split');
    assert.equal(h.api._markWarmStalePaint('box-split'), false, 'already in the declared view = live');

    h.pane('local-warm');
    freshSession(h, 'local-warm', { meta: { machine: 'box-a.example', machineSelf: true }, _terminalFrameAppliedAt: at });
    assert.equal(h.api._markWarmStalePaint('local-warm'), false, 'a local session is never stale-marked');

    const off = makeHarness({ flags: { hubDesktopParity: false } });
    off.pane('box-warm');
    freshSession(off, 'box-warm', { meta: BOX, _terminalFrameAppliedAt: at });
    assert.equal(off.api._markWarmStalePaint('box-warm'), false, 'flag off: no marker');
    const offEvicted = freshSession(off, 'box-ev', { _evictedBufferRecord: recordFor(true) });
    off.pane('box-ev');
    assert.equal(off.api._applyEvictedBufferRehydrate(offEvicted, 'box-ev'), true, 'flag off: the rehydrate itself is unchanged');
    assert.equal(markerIn(off.ctx.document.getElementById('term-box-ev')), null);
  });

  test('noteEpisodeHotPath (warm/hot paint) asks for the warm marker; a cold path does not', () => {
    const ssc = require('../public/js/state-sync-client');
    const asked = [];
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const realWindow = globalThis.window;
    try {
      globalThis.window = { _markWarmStalePaint: id => { asked.push(id); return true; } };
      const warm = ssc.beginSwitchEpisode('box-1', Date.now());
      ssc.noteEpisodeHotPath(warm, true);
      const cold = ssc.beginSwitchEpisode('box-2', Date.now());
      ssc.noteEpisodeHotPath(cold, false);
    } finally {
      if (hadWindow) globalThis.window = realWindow; else delete globalThis.window;
    }
    assert.deepEqual(asked, ['box-1']);
  });
});

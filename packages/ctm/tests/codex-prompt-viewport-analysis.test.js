'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const start = html.indexOf('function _ctmCodexPromptViewportCacheKey(');
const end = html.indexOf('function _ctmCodexNativePromptAnchor(', start);
assert.ok(start > 0 && end > start, 'prompt viewport analysis source anchors must exist');

function loadAnalysis(uncached, requestIdleCallback, scanBounds = true, now = () => 1000, cooperativeYield = () => Promise.resolve()) {
  return new Function(
    '_ctmCodexWrappedPromptGroupAtUncached',
    '_clientAgentTypeForSession',
    '_requestWakeIdleCallback',
    '_ctmPromptDraftText',
    '_ctmCodexPromptImageCompatibility',
    '_ctmPromptDraftNorm',
    '_ctmCodexScanBoundsEnabled',
    '_ctmCodexScanMemoRecord',
    '_ctmBufferLineText',
    '_ctmCodexPromptMarkerCol',
    'CTM_CODEX_SCAN_CACHE_LEASE_MS',
    'Date',
    'performance',
    'window',
    'ctmYield',
    `${html.slice(start, end)}\nreturn {\n` +
      '  analyze: _ctmCodexPromptViewportAnalysis,\n' +
      '  analyzeCooperative: _ctmCodexPromptViewportAnalysisCooperative,\n' +
      '  groupAt: _ctmCodexWrappedPromptGroupAt,\n' +
      '};'
  )(
    uncached,
    () => 'codex',
    requestIdleCallback,
    value => String(value || ''),
    (left, right) => ({ compatible: left === right }),
    value => String(value || '').trim(),
    () => scanBounds,
    () => {},
    line => line?.translateToString?.() || '',
    value => Math.max(String(value || '').lastIndexOf('›'), String(value || '').lastIndexOf('>')),
    120,
    { now },
    performance,
    { CTM_CODEX_SCAN_BOUNDS: '1' },
    cooperativeYield,
  );
}

function fakeSession(lineCount = 24) {
  const lines = Array.from({ length: lineCount }, (_, index) => `row-${index}`);
  lines[0] = '› /model'; // the cursor row is the composer: a real Codex prompt row
  const buffer = {
    length: lineCount,
    viewportY: 0,
    baseY: 0,
    getLine(row) {
      return { translateToString() { return lines[row] || ''; } };
    },
  };
  const session = {
    term: { cols: 120, rows: lineCount, buffer: { active: buffer } },
    _terminalInputDraft: { text: '/model' },
    _terminalMutationSeq: 1,
    _terminalParsedSeq: 1,
    _stateSyncLastRenderedSeq: 10,
  };
  session.setLine = (row, value) => { lines[row] = value; };
  return session;
}

test('prompt viewport analysis reuses an unchanged row-span hash after the 120ms lease', () => {
  let scans = 0;
  let now = 1000;
  const mod = loadAnalysis(() => { scans += 1; return null; }, callback => callback({}), true, () => now);
  const session = fakeSession(24);

  const first = mod.analyze(session, 0, 23);
  assert.equal(scans, 24);
  assert.equal(mod.analyze(session, 0, 23), first);
  assert.equal(scans, 24, 'same parsed frame must not rescan the viewport');

  session._terminalParsedSeq += 1;
  assert.equal(mod.analyze(session, 0, 23), first);
  assert.equal(scans, 24, 'a mutation inside the lease must not rescan the viewport');

  now += 121;
  assert.equal(mod.analyze(session, 0, 23), first);
  assert.equal(scans, 24, 'an unchanged row-span hash must renew the cached analysis');

  now += 121;
  session._terminalParsedSeq += 1;
  session.setLine(0, 'changed-composer-row');
  assert.notEqual(mod.analyze(session, 0, 23), first);
  assert.equal(scans, 48, 'a changed row-span hash must rebuild physical geometry');

  session._terminalInputDraft.text = '/models';
  mod.analyze(session, 0, 23);
  assert.equal(scans, 48, 'draft changes must not invalidate physical row geometry');
});

test('a changed composer row never reads a stale analysis inside the 120ms lease', () => {
  // Real failure: Codex skill-picker typing "$demo" then ArrowDown sampled the prompt group as "$dem"
  // because the lease returned the analysis built one frame earlier. The lease exists for OUTPUT
  // mutations elsewhere in the viewport; the composer row's own content is in the cache key.
  let scans = 0;
  const now = 1000;
  const mod = loadAnalysis(
    (session, row) => {
      scans += 1;
      const text = session.term.buffer.active.getLine(row).translateToString();
      return row === 0 ? { startRow: 0, endRow: 0, visibleDraft: text.slice(2) } : null;
    },
    callback => callback({}), true, () => now,
  );
  const session = fakeSession(24);
  session.setLine(0, '› $dem');
  assert.equal(mod.groupAt(session, 0, 0, 23).visibleDraft, '$dem');
  session._terminalParsedSeq += 1;
  session.setLine(0, '› $demo'); // the next frame lands inside the lease window
  assert.equal(mod.groupAt(session, 0, 0, 23).visibleDraft, '$demo');
  session.setLine(10, 'streamed output elsewhere');
  const before = scans;
  mod.groupAt(session, 0, 0, 23);
  assert.equal(scans, before, 'unchanged composer row + output elsewhere still rides the lease');
});

test('draft compatibility is projected over cached physical row geometry', () => {
  let scans = 0;
  const physical = {
    startRow: 0,
    endRow: 1,
    visibleDraft: '/model',
    inferredPhysicalWrap: true,
  };
  const mod = loadAnalysis((_session, row) => {
    scans += 1;
    return row === 0 ? physical : null;
  }, callback => callback({}));
  const session = fakeSession(2);

  assert.ok(mod.groupAt(session, 0, 0, 1));
  session._terminalInputDraft.text = '/different';
  assert.equal(mod.groupAt(session, 0, 0, 1), null);
  assert.equal(scans, 1, 'draft projection must not rescan physical rows');
});

test('CTM_CODEX_SCAN_BOUNDS=0 restores draft-driven viewport invalidation', () => {
  let scans = 0;
  const mod = loadAnalysis(
    () => { scans += 1; return null; },
    callback => callback({}),
    false,
  );
  const session = fakeSession(2);

  mod.analyze(session, 0, 1);
  assert.equal(scans, 2);
  session._terminalInputDraft.text = '/different';
  mod.analyze(session, 0, 1);
  assert.equal(scans, 4);
});

test('draft projection keeps the longest compatible physical wrap prefix', () => {
  let scans = 0;
  const physical = {
    startRow: 0,
    endRow: 1,
    promptCol: 0,
    draftStartCol: 2,
    visibleDraft: '/model wrong',
    visibleNorm: '/model wrong',
    inferredPhysicalWrap: true,
    projectionCandidates: [
      {
        endRow: 0,
        draftStartCol: 2,
        visibleDraft: '/model ',
        visibleNorm: '/model',
        inferredPhysicalWrap: false,
        allowedWithoutDraft: true,
      },
      {
        endRow: 1,
        draftStartCol: 2,
        visibleDraft: '/model wrong',
        visibleNorm: '/model wrong',
        inferredPhysicalWrap: true,
        allowedWithoutDraft: true,
      },
    ],
  };
  const mod = loadAnalysis((_session, row) => {
    scans += 1;
    return row === 0 ? physical : null;
  }, callback => callback({}));
  const session = fakeSession(2);
  session._terminalInputDraft.text = '/model expected';

  const group = mod.groupAt(session, 0, 0, 1);
  assert.ok(group);
  assert.equal(group.endRow, 0);
  assert.equal(group.visibleDraft, '/model ');
  assert.equal(scans, 1);

  session._terminalInputDraft.text = '/model wrong';
  assert.equal(mod.groupAt(session, 1, 0, 1).endRow, 1);
  assert.equal(scans, 1, 'draft projection must reuse the physical candidate geometry');
});

test('prompt viewport analysis indexes every row of a wrapped group once', () => {
  let scans = 0;
  const wrapped = { startRow: 2, endRow: 5, visibleDraft: '/model' };
  const mod = loadAnalysis((_session, row) => {
    scans += 1;
    return row === 2 ? wrapped : null;
  }, callback => callback({}));
  const session = fakeSession(8);

  assert.equal(mod.groupAt(session, 4, 0, 7), wrapped);
  assert.equal(mod.groupAt(session, 5, 0, 7), wrapped);
  assert.equal(scans, 5, 'the scan must jump over rows already owned by a wrapped group');
});

test('cooperative prompt viewport analysis uses input-aware yields between bounded scan slices', async () => {
  let idleYields = 0;
  let cooperativeYields = 0;
  let scans = 0;
  const mod = loadAnalysis(
    () => { scans += 1; return null; },
    callback => {
      idleYields += 1;
      setImmediate(() => callback({ didTimeout: false, timeRemaining: () => 50 }));
    },
    true,
    () => 1000,
    async () => {
      cooperativeYields += 1;
      await new Promise(resolve => setImmediate(resolve));
    },
  );
  const session = fakeSession(41);

  await mod.analyzeCooperative(session);
  assert.equal(scans, 41);
  assert.equal(idleYields, 0, 'an input-readiness scan must not wait for idle time');
  assert.ok(cooperativeYields >= 5, `expected at least five cooperative yields, got ${cooperativeYields}`);
});

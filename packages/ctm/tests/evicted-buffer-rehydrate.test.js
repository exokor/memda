'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// Hot-cache eviction disposes the xterm instance and DOM but retains a
// captured buffer record (content + grid + appliedSeq + fp + capturedAt + processGeneration).
// Re-promotion rehydrates locally through chunkedWrite before the next authoritative snapshot.
//
// Same technique as tests/switch-identity-snapshot.test.js: extract the REAL functions out
// of public/index.html by brace-balancing and eval them in a minimal sandbox with stubbed
// collaborators (chunkedWrite, _runTerminalMutation, telemetry) so the actual production
// decision logic runs, not a re-implementation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { extractFunctionSource } = require('./helpers/source-slice');
const dashboard = readDashboardClientSource(path.join(__dirname, '..'));
// _applyEvictedBufferRehydrate schedules its paint capture through requestOwnerFrame (core/frame-slot.js).
const FRAME_SLOT_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8');

function extractStatement(markerRegex, label) {
  const match = markerRegex.exec(dashboard);
  assert.ok(match, `${label} must exist in public/index.html`);
  const start = match.index;
  let depth = 0;
  let i = start;
  for (; i < dashboard.length; i++) {
    const ch = dashboard[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ';' && depth === 0) break;
  }
  return dashboard.slice(start, i + 1);
}

const SRC = [
  extractFunctionSource(dashboard, '_evictedBufferRehydrateEnabled', { kind: 'function' }).text,
  extractStatement(/const TERMINAL_RESTORE_TEXT_MAX_BYTES = /, 'TERMINAL_RESTORE_TEXT_MAX_BYTES'),
  extractFunctionSource(dashboard, '_capTerminalRestoreTextSize', { kind: 'function' }).text,
  extractFunctionSource(dashboard, '_applyEvictedBufferRehydrate', { kind: 'function' }).text,
].join('\n\n');

function loadSandbox(opts) {
  opts = opts || {};
  const calls = {
    chunkedWriteCalls: [],
    runTerminalMutationCalls: [],
    resizeCalls: [],
  };
  const sandboxWindow = {
    CTM_EVICTED_BUFFER_REHYDRATE: opts.flagOn === false ? false : true,
    CTM_REHYDRATE_DELTA_MAX_ROWS: opts.maxRows != null ? opts.maxRows : 500,
    CTM_TERMINAL_CATCHUP_MIN_ROWS: undefined,
    CTM_APPLY_SPAN: false, // keep the span-measurement branch out of the way
    CTMApplySpan: null,
    // The rehydrate path now resets the baseline tuple via the real
    // StateSyncClient.resetFrameApplyState instead of claiming an accepted seq.
    StateSyncClient: require('../public/js/state-sync-client'),
  };
  const activationPaintTelemetry = new Map();
  const exportsBag = {};
  const fn = new Function('window', '_activationPaintTelemetry', 'chunkedWrite', '_runTerminalMutation',
    '_chunkAllActivationWritesEnabled', '_captureActivationFirstPaint', '_reportActivationPaint',
    'requestAnimationFrame', 'exportsBag', `
    ${FRAME_SLOT_SRC}
    ${SRC}
    exportsBag._evictedBufferRehydrateEnabled = _evictedBufferRehydrateEnabled;
    exportsBag._capTerminalRestoreTextSize = _capTerminalRestoreTextSize;
    exportsBag._applyEvictedBufferRehydrate = _applyEvictedBufferRehydrate;
    exportsBag.TERMINAL_RESTORE_TEXT_MAX_BYTES = TERMINAL_RESTORE_TEXT_MAX_BYTES;
  `);
  fn(
    sandboxWindow,
    activationPaintTelemetry,
    (s, data, onDone, writeOpts) => { calls.chunkedWriteCalls.push({ s, data, writeOpts }); if (onDone) onDone(); },
    (s, kind, mutateFn) => { calls.runTerminalMutationCalls.push({ s, kind }); return mutateFn(); },
    () => opts.chunkAll !== false,
    () => {},
    () => {},
    (cb) => cb(),
    exportsBag,
  );
  return { window: sandboxWindow, calls, telemetry: activationPaintTelemetry, ...exportsBag };
}

function makeFakeTerm(cols, rows) {
  const resizeCalls = [];
  return {
    cols,
    rows,
    resizeCalls,
    resize(c, r) { resizeCalls.push([c, r]); this.cols = c; this.rows = r; },
    write(data, onDone) { if (onDone) onDone(); },
  };
}

const FRESH_RECORD = () => ({
  content: 'hello world\r\n',
  grid: { cols: 100, rows: 30 },
  appliedSeq: 42,
  viewportFp: 'fp-evicted',
  capturedAt: Date.now(),
  processGeneration: 3,
});

// ---- (a) evict->promote with 0 server growth --------------------------------------

test('fresh record rehydrates via chunkedWrite exactly once, marks the record consumed', () => {
  const sb = loadSandbox({ flagOn: true });
  const s = { term: makeFakeTerm(80, 24), _terminalProcessGeneration: 3, _evictedBufferRecord: FRESH_RECORD() };
  const applied = sb._applyEvictedBufferRehydrate(s, 'sess-1');
  assert.equal(applied, true);
  assert.equal(sb.calls.chunkedWriteCalls.length, 1, 'exactly one write (repaint budget)');
  assert.equal(sb.calls.chunkedWriteCalls[0].data, 'hello world\r\n');
  assert.equal(sb.calls.chunkedWriteCalls[0].writeOpts.source, 'evicted-buffer-rehydrate');
  assert.equal(s._evictedBufferRecord, null, 'single-use: record consumed regardless of outcome');
  assert.equal(s._l0CacheApplied, true, 'shares the L0-cache first-paint guard');
  assert.equal(s.term.cols, 100, 'sized to the record grid BEFORE writing');
  assert.equal(s.term.rows, 30);
  assert.deepEqual(s.term.resizeCalls, [[100, 30]], 'a local xterm resize, never a PTY resize');
  // This cache paints content that never arrived as a frame -- it must
  // NEVER claim record.appliedSeq as an accepted seq (that was the bug: it forbids a
  // Math.max merge across lifetimes). The rehydrate resets the tuple instead; the next real
  // authoritative snapshot or keyframe is the only thing allowed to establish a baseline.
  assert.equal(s._stateSyncBaseline, null, 'the rehydrate resets the tuple rather than claiming an unverified seq');
});

test('RED-AT-BASE: flag OFF never touches chunkedWrite / the record (byte-equivalent cold path)', () => {
  const sb = loadSandbox({ flagOn: false });
  const s = { term: makeFakeTerm(80, 24), _terminalProcessGeneration: 3, _evictedBufferRecord: FRESH_RECORD() };
  const applied = sb._applyEvictedBufferRehydrate(s, 'sess-1');
  assert.equal(applied, false);
  assert.equal(sb.calls.chunkedWriteCalls.length, 0, '0 seed bytes written locally when flag is off');
  // Flag-off must return before ever touching the record — untouched, cold-rebuild path taken.
  assert.ok(s._evictedBufferRecord, 'the record itself is left untouched (not even consumed) when flag is off');
  assert.equal(s._l0CacheApplied, undefined);
});

// ---- (c) processGeneration mismatch -> record dropped, seed fallback --------------

test('processGeneration mismatch drops the record and refuses rehydrate', () => {
  const sb = loadSandbox({ flagOn: true });
  const record = FRESH_RECORD();
  record.processGeneration = 3;
  const s = { term: makeFakeTerm(80, 24), _terminalProcessGeneration: 9, _evictedBufferRecord: record };
  const applied = sb._applyEvictedBufferRehydrate(s, 'sess-1');
  assert.equal(applied, false);
  assert.equal(sb.calls.chunkedWriteCalls.length, 0);
  assert.equal(s._evictedBufferRecord, null, 'a stale record is dropped, not retried against a new generation');
  assert.equal(s.term.resizeCalls.length, 0, 'no local mutation attempted for a rejected record');
});

test('a capturedAt from the future (clock skew / corrupt record) is treated as stale', () => {
  const sb = loadSandbox({ flagOn: true });
  const record = FRESH_RECORD();
  record.capturedAt = Date.now() + 60_000;
  const s = { term: makeFakeTerm(80, 24), _terminalProcessGeneration: 3, _evictedBufferRecord: record };
  const applied = sb._applyEvictedBufferRehydrate(s, 'sess-1');
  assert.equal(applied, false);
  assert.equal(sb.calls.chunkedWriteCalls.length, 0);
});

test('rehydrate is a no-op without s.term, without a record, or once already L0-applied', () => {
  const sb = loadSandbox({ flagOn: true });
  assert.equal(sb._applyEvictedBufferRehydrate(null, 'x'), false);
  assert.equal(sb._applyEvictedBufferRehydrate({ term: null, _evictedBufferRecord: FRESH_RECORD() }, 'x'), false);
  assert.equal(sb._applyEvictedBufferRehydrate({ term: makeFakeTerm(80, 24) }, 'x'), false, 'no record at all');
  const s = { term: makeFakeTerm(80, 24), _l0CacheApplied: true, _evictedBufferRecord: FRESH_RECORD() };
  assert.equal(sb._applyEvictedBufferRehydrate(s, 'x'), false, 'a first paint already happened this activation');
  assert.equal(s._evictedBufferRecord, null, 'still single-use even on this early exit');
});

// ---- (d) content cap: oversized capture keeps the TAIL, bounded by the existing 2MB cap ---

test('content cap: _capTerminalRestoreTextSize (the SAME cap the record capture reuses) keeps the tail', () => {
  const sb = loadSandbox({ flagOn: true });
  const cap = sb.TERMINAL_RESTORE_TEXT_MAX_BYTES;
  const head = 'HEAD-MARKER\r\n';
  const filler = 'x'.repeat(cap + 50_000);
  const tail = '\r\nTAIL-MARKER';
  const oversized = head + filler + tail;
  const capped = sb._capTerminalRestoreTextSize(oversized);
  assert.ok(capped.length <= cap, `capped output (${capped.length}) must not exceed the ${cap}-byte bound`);
  assert.ok(capped.includes('TAIL-MARKER'), 'the TAIL is kept, not the head');
  assert.ok(!capped.includes('HEAD-MARKER'), 'the head is dropped once the source exceeds the cap');
});

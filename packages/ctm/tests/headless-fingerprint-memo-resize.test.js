// A PTY/mirror
// resize used to schedule a fresh fingerprint heartbeat only "after output quiet"
// (_scheduleFingerprintRefreshAfterOutputQuiet), gated on session._outputBytesCounter > 0
// (_fingerprintRefreshEligible). A session that has never produced any PTY output at all
// (_outputBytesCounter === 0, e.g. immediately after spawn, or any session between real
// output bursts once the counter itself is reset) is NOT eligible, so a resize on it never
// scheduled anything — the client re-asserts the old dims forever with nothing correcting it.
//
// This drives the REAL functions sliced from server.js (no interpolation, no
// reimplementation), same slice-eval convention as tests/pty-resize-guard.test.js:
//   _headlessFpMemo / _getHeadlessFingerprint / _invalidateHeadlessFingerprintMemo
//   _fingerprintRefreshEligible / _scheduleFingerprintRefreshAfterOutputQuiet / _refreshSessionFingerprint
//   _applyPrimaryPtyResize / _syncHeadlessEmitClamp

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { bottomAnchorClampRows } = require('../lib/state-sync/emit-clamp');
const { buildPtyResizeAppliedDetail } = require('../lib/geometry-diagnostic-rows');

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function slice(startAnchor, endAnchor) {
  const start = serverSrc.indexOf(startAnchor);
  const end = serverSrc.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return serverSrc.slice(start, end);
}

// Three independent function-declaration slices, concatenated: they are far apart in
// server.js but call each other only at runtime (by name), so a single combined
// `new Function` body resolves them like any other top-level script.
const memoSrc = slice('const _headlessFpMemo = new Map();', '\nfunction _recheckHeadlessApprovalPrompt');
const fingerprintSrc = slice('function _fingerprintRefreshEligible', '\nfunction _clearServerWaitingForInput');
const resizeSrc = slice('function _applyPrimaryPtyResize', '\n// Queue a primary resize while output is in flight');

// A minimal in-process stand-in for the headless worker: postMessage('fingerprint', ...)
// answers asynchronously (microtask) via the same 'message' event contract
// `_getHeadlessFingerprintUncached` listens on.
function makeFakeHeadlessWorker() {
  const emitter = new EventEmitter();
  const requests = [];
  const resizes = [];
  emitter.postMessage = (m) => {
    if (m.type === 'fingerprint') {
      requests.push(m);
      queueMicrotask(() => emitter.emit('message', {
        type: 'fingerprinted', requestId: m.requestId, fp: `fp-${m.cols}x${m.rows}`, cols: m.cols, rows: m.rows,
      }));
    } else if (m.type === 'resize') {
      resizes.push(m);
    }
  };
  emitter.requests = requests;
  emitter.resizes = resizes;
  return emitter;
}

function makeHarness({ outputBytesCounter = 5 } = {}) {
  const heartbeats = [];
  const diags = [];
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { const t = { fn, ms, fired: false, ran: false, unref() {} }; timers.push(t); return t; };
  const fakeClearTimeout = (t) => { if (t) t.fired = true; };

  const headlessWorker = makeFakeHeadlessWorker();
  const client = { readyState: 1 };
  const session = {
    id: 'sess-1',
    ptyProcess: { resize: () => {} },
    clients: [client],
    _ptyCols: 203,
    _ptyRows: 47,
    _mirrorCols: 203,
    _mirrorRows: 47,
    _outputBytesCounter: outputBytesCounter,
    _lastRawPtyOutputAt: 1000,
  };
  const sessions = new Map([['sess-1', session]]);

  // eslint-disable-next-line no-new-func — evaluating our OWN trusted server.js slices (no interpolation)
  const factory = new Function(
    'sessions', 'headlessWorker', 'recordSessionDiagnostic', 'buildPtyResizeAppliedDetail',
    'bottomAnchorClampRows', 'setTimeout', 'clearTimeout', 'isSubscribed', '_wsSend',
    'CTM_FP_MEMO_ENABLED', 'FINGERPRINT_QUIET_FLOOR_MS', '_snapshotOutputMarker', '_scheduleSecondaryPush',
    memoSrc + '\n' + fingerprintSrc + '\n' + resizeSrc + '\n'
      + '; return { _applyPrimaryPtyResize, _invalidateHeadlessFingerprintMemo, _getHeadlessFingerprint, '
      + '_scheduleFingerprintRefreshAfterOutputQuiet, _refreshSessionFingerprint, _headlessFpMemo };'
  );

  const api = factory(
    sessions,
    headlessWorker,
    (id, event, details) => diags.push({ id, event, details }),
    buildPtyResizeAppliedDetail,
    bottomAnchorClampRows,
    fakeSetTimeout, fakeClearTimeout,
    () => true, // isSubscribed
    (_client, payload) => heartbeats.push(JSON.parse(payload)), // _wsSend
    true, // CTM_FP_MEMO_ENABLED
    1000, // FINGERPRINT_QUIET_FLOOR_MS
    () => 0, // _snapshotOutputMarker
    () => {}, // _scheduleSecondaryPush
  );

  return { api, session, sessions, heartbeats, diags, headlessWorker, timers };
}

test('idle session: a PTY resize fires the fingerprint heartbeat now, at the new dims, without waiting on output', async () => {
  const h = makeHarness({ outputBytesCounter: 0 }); // never produced any output — the eligibility gate blocks the quiet-timer path entirely

  const applied = h.api._applyPrimaryPtyResize(h.session, 'sess-1', 194, 47, { site: 'geometry-claim' });
  assert.equal(applied, true);
  assert.equal(h.session._ptyCols, 194, 'PTY dims update synchronously');

  // FAILS ON BASE: _applyPrimaryPtyResize used to call ONLY
  // _scheduleFingerprintRefreshAfterOutputQuiet, a no-op for outputBytesCounter === 0
  // (_fingerprintRefreshEligible returns false) — no heartbeat is ever scheduled, so
  // the client never learns the new dims. The rule fires the heartbeat immediately,
  // independent of the output-quiet eligibility gate.
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(h.heartbeats.length, 1, 'a heartbeat must fire immediately on a dims change, even when idle');
  assert.equal(h.heartbeats[0].cols, 194);
  assert.equal(h.heartbeats[0].rows, 47);
});

test('a resize invalidates the memo bucket so a re-read at the new dims is never served a stale cached entry', async () => {
  const h = makeHarness({ outputBytesCounter: 5 });

  // Prime the memo at the OLD dims/version.
  const first = await h.api._getHeadlessFingerprint('sess-1', 203, 47);
  assert.equal(first.fp, 'fp-203x47');
  assert.equal(h.api._headlessFpMemo.get('sess-1')?.size, 1);

  h.api._invalidateHeadlessFingerprintMemo('sess-1');

  assert.equal(h.api._headlessFpMemo.has('sess-1'), false, 'the whole per-session bucket is dropped, not just the old grid key');
});

test('an active resize invalidates the memo AND fires an immediate heartbeat at the new dims', async () => {
  const h = makeHarness({ outputBytesCounter: 5 });

  await h.api._getHeadlessFingerprint('sess-1', 203, 47); // prime the OLD-dims memo entry
  assert.equal(h.api._headlessFpMemo.get('sess-1')?.size, 1);

  h.api._applyPrimaryPtyResize(h.session, 'sess-1', 194, 47, { site: 'geometry-claim' });
  assert.equal(h.api._headlessFpMemo.has('sess-1'), false, 'resize invalidates the memo synchronously, before the async heartbeat resolves');

  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(h.heartbeats.length, 1);
  assert.equal(h.heartbeats[0].cols, 194);
  assert.equal(h.heartbeats[0].rows, 47);
});

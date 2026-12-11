// Coverage for the reflow/attach headless-serialize TIMEOUT bridge ladder
// (_serveCachedSnapshotOnSerializeTimeout).
//
// When the single shared headless worker can't serialize in time (mass-restore contention
// or an oversized Codex buffer), the old code sent `data: null`, leaving the client on its
// stale/half-painted frame (the "30s blank / several tries" symptom). The function now
// serves the best available frame instead:
//   STEP 1 (always): a complete, dims-correct cached frame  -> full repaint.
//   STEPS 2-4 (gated CTM_SERIALIZE_TIMEOUT_BRIDGE): an interim/dirty/mismatched in-memory
//     cache, or the on-disk scrollback tail, as an INTERIM bridge the client paints
//     readable and then heals via reconcile.
//   STEP 5: data:null only when nothing exists at all.
//
// We extract the REAL helper (+ its slice deps) from server.js and drive it with a fake ws
// + session, injecting _ensureScrollbackTailCache / _isCodexTranscriptPagerSnapshot mocks.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { coalesceSyncFrames, SYNC_ON, SYNC_OFF } = require('../lib/coalesce-sync-frames');
const { cachedSnapshotServeDecision } = require('../lib/codex-rollout-snapshot');
const { neuterQueries } = require('../public/js/terminal-query-protocol');

const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S6: moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S6: moved apiAttachSession */;

function slice(startAnchor, endAnchor) {
  const start = src.indexOf(startAnchor);
  const end = src.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return src.slice(start, end);
}

// cachedSnapshotMatchesDimensions .. end of _serveCachedSnapshotOnSerializeTimeout (the slice
// now also includes the CTM_SERIALIZE_TIMEOUT_BRIDGE / interactive-timeout consts + the
// helpers, which is fine — they read process.env / a local Map only).
const body = slice('function cachedSnapshotMatchesDimensions', '\nfunction _markTerminalLifecycleChanged');

// Load a fresh module instance with the bridge flag set as requested, plus injected deps.
function loadMod({ bridge = true, ptyGrid = false } = {}) {
  const prev = process.env.CTM_SERIALIZE_TIMEOUT_BRIDGE;
  process.env.CTM_SERIALIZE_TIMEOUT_BRIDGE = bridge ? '1' : '0';
  const diags = [];
  // _ensureScrollbackTailCache mock: when a session has no in-memory cache but a __diskTail,
  // load it as the interim+dirty disk bridge (mirrors the real function's effect).
  const ensureTail = (session) => {
    if (!session || session._cachedSnapshot || !session.__diskTail) return false;
    session._cachedSnapshot = session.__diskTail;
    session._cachedSnapshotCols = 0;
    session._cachedSnapshotRows = 0;
    session._cachedSnapshotScrollbackRows = null;
    session._cachedSnapshotInterim = true;
    session._cachedSnapshotDirty = true;
    return true;
  };
  const isPager = (session) => !!(session && session.__isPager);
  try {
    // eslint-disable-next-line no-new-func — evaluating our OWN trusted server.js slice (no interpolation)
    return {
      diags,
      mod: new Function(
        'CTM_SNAPSHOT_PTY_GRID_ENABLED',
        'normalizeSnapshotScrollbackRows', 'recordSessionDiagnostic',
        '_ensureScrollbackTailCache', '_isCodexTranscriptPagerSnapshot',
        '_coalesceSnapshotSynchronizedFrames',
        '_snapshotContainsUnsafeCursorRedraw',
        '_frameOwnedCacheReplayDecision',
        'codexRolloutHistory',
        '_cachedSnapshotServeDecision',
        'neuterQueries',
        '_wsSend',
        body + '\n; return { _serveCachedSnapshotOnSerializeTimeout, cachedSnapshotMatchesDimensions, _interactiveSerializePending, _noteInteractiveSerializeStart, _noteInteractiveSerializeDone };'
      )(
        ptyGrid,
        (v) => v,
        (id, ev, d) => diags.push({ id, ev, d }),
        ensureTail,
        isPager,
        coalesceSyncFrames,
        (data) => {
          const text = String(data || '');
          if (!text || text.includes('\x1b[?2026h')) return false;
          return /\x1b\[[0-9;]*A/.test(text) && /\x1b\[[0-9;]*J/.test(text);
        },
        (input = {}) => !input.frameOwnedViewport
          || (!input.cachedInterim
            && (input.authorityMatch ?? input.dimensionsMatch)
            && input.dimensionsKnown !== false) ? 'serve' : 'skip',
        // shard S9: _codexRolloutHistoryActive moved to lib/codex-rollout-history.js, so the
        // slice now reaches it through the module object.
        { _codexRolloutHistoryActive: (session) => !!session?.__rolloutHistoryActive },
        cachedSnapshotServeDecision,
        neuterQueries,
        (ws, payload) => ws.send(payload),
      ),
    };
  } finally {
    if (prev === undefined) delete process.env.CTM_SERIALIZE_TIMEOUT_BRIDGE;
    else process.env.CTM_SERIALIZE_TIMEOUT_BRIDGE = prev;
  }
}

function fakeWs(readyState = 1) {
  const sent = [];
  return { readyState, sent, send: (s) => sent.push(JSON.parse(s)) };
}

function syncFrame(label, fullClear = false) {
  const clear = fullClear ? '\x1b[2J\x1b[3J\x1b[H' : '';
  return `${SYNC_ON}${clear}\x1b[1;1H\x1b[K${label}${SYNC_OFF}`;
}

function cachedSession(over = {}) {
  return {
    _cachedSnapshot: 'CLEAN_FRAME_BYTES',
    _cachedSnapshotCols: 80,
    _cachedSnapshotRows: 24,
    _cachedSnapshotScrollbackRows: 500,
    _cachedSnapshotInterim: false,
    _cachedSnapshotDirty: false,
    _cachedSnapshotComposed: false,
    _cachedSnapshotFrameOwnedViewport: false,
    _cachedSnapshotDisplayMode: '',
    ...over,
  };
}

test('PTY-grid cache authority ignores a viewer-sized request without marking it interim', () => {
  const { mod, diags } = loadMod({ ptyGrid: true });
  const ws = fakeWs();
  const session = cachedSession({
    _cachedSnapshotCols: 120,
    _cachedSnapshotRows: 32,
    _ptyCols: 120,
    _ptyRows: 32,
  });
  assert.strictEqual(
    mod._serveCachedSnapshotOnSerializeTimeout(ws, session, 'sid', 74, 29, 'attach', 9),
    true,
  );
  assert.strictEqual(ws.sent[0].ptyCols, 120);
  assert.strictEqual(ws.sent[0].ptyRows, 32);
  assert.strictEqual(ws.sent[0].interim, false);
  assert.equal(JSON.stringify(diags).includes('dimensionsMatch'), false);
});

// ---- STEP 1: complete, dims-correct frame (always on) ----

test('serves the dims-correct complete frame (full repaint, fromCache, not interim)', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid1', 80, 24, 'reflow', 7);
  assert.strictEqual(ok, true);
  assert.strictEqual(ws.sent.length, 1);
  const m = ws.sent[0];
  assert.strictEqual(m.data, 'CLEAN_FRAME_BYTES');
  assert.strictEqual(m.restoreSource, 'reflow');
  assert.strictEqual(m.fromCache, true);
  assert.strictEqual(m.interim, false); // complete frame, not a bridge
  assert.strictEqual(m.clientRestoreSeq, 7);
});

test('a DIRTY same-dims cache is served by step 1 (not interim) — clean beats blank', () => {
  const { mod, diags } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({ _cachedSnapshotDirty: true }), 'sid', 80, 24, 'attach', 2);
  assert.strictEqual(ok, true);
  assert.strictEqual(ws.sent[0].interim, false);
  assert.strictEqual(diags.at(-1).ev, 'serialize-timeout-cache-fallback');
  assert.strictEqual(diags.at(-1).d.dirty, true);
  assert.strictEqual(diags.at(-1).d.interim, false);
});

test('unknown (0) request dims serve the cached frame (matches any)', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid', 0, 0, 'attach', 1);
  assert.strictEqual(ok, true);
  assert.strictEqual(ws.sent[0].ptyCols, 80);
});

test('does nothing when the socket is not open', () => {
  const { mod } = loadMod();
  const ws = fakeWs(0);
  assert.strictEqual(mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid', 80, 24, 'reflow', 1), false);
  assert.strictEqual(ws.sent.length, 0);
});

test('matching complete frame-owned cache preserves the ownership handshake metadata', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({
    _cachedSnapshotComposed: true,
    _cachedSnapshotFrameOwnedViewport: true,
    _cachedSnapshotDisplayMode: 'terminal-markdown',
  }), 'sid', 80, 24, 'attach', 8);
  assert.strictEqual(ok, true);
  assert.strictEqual(ws.sent[0].codexRolloutComposed, true);
  assert.strictEqual(ws.sent[0].frameOwnedViewport, true);
  assert.strictEqual(ws.sent[0].terminalDisplayMode, 'terminal-markdown');
  assert.strictEqual(ws.sent[0].interim, false);
});

test('mismatched or interim frame-owned cache is never used as a timeout bridge', () => {
  for (const session of [
    cachedSession({ _cachedSnapshotComposed: true, _cachedSnapshotFrameOwnedViewport: true }),
    cachedSession({ _cachedSnapshotComposed: true, _cachedSnapshotFrameOwnedViewport: true, _cachedSnapshotInterim: true }),
  ]) {
    const { mod, diags } = loadMod();
    const ws = fakeWs();
    const requestedCols = session._cachedSnapshotInterim ? 80 : 120;
    const requestedRows = session._cachedSnapshotInterim ? 24 : 40;
    const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, session, 'sid', requestedCols, requestedRows, 'attach', 9);
    assert.strictEqual(ok, false);
    assert.strictEqual(ws.sent.length, 0);
    assert.strictEqual(diags.at(-1).ev, 'frame-owned-serialize-timeout-cache-skip');
  }
});

test('rollout-backed timeout bridge rejects a settled raw precache entry', () => {
  const { mod, diags } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({
    __rolloutHistoryActive: true,
    _cachedSnapshotComposed: false,
  }), 'sid', 80, 24, 'attach', 10);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
  assert.strictEqual(diags.at(-1).ev, 'rollout-noncomposed-serialize-timeout-cache-skip');
});

// ---- STEPS 2-4: bridge ladder (gated, default ON) ----

test('mismatched dims -> withheld so the caller retries a fresh authoritative snapshot', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid', 120, 40, 'attach', 3);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

test('interim in-memory cache -> withheld so a fresh snapshot retry owns cold restore', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({ _cachedSnapshotInterim: true }), 'sid', 80, 24, 'attach', 1);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

// ---- The fix: a REFLOW must NOT be bridged with a STALE frame ----
// The bridge is seq-guard-exempt, so painting a stale frame over a reflow REVERTS a good
// render to bad (the "reflow fixes it, then it reverts in a second" loop on a huge,
// continuously-emitting Codex session whose ~800KB serialize keeps timing out). A reflow
// already has a frame on screen, so we keep it (return false -> caller sends data:null ->
// client keeps its frame). Only a CLEAN dims-correct cache (a real good frame) is still
// served on a reflow; cold ATTACH still bridges stale frames (beats a 30s blank).

test('reflow + DIRTY dims-correct cache -> refused (keeps the good frame, not reverted)', () => {
  const { mod, diags } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({ _cachedSnapshotDirty: true }), 'sid', 80, 24, 'reflow', 9);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
  assert.strictEqual(diags.at(-1).ev, 'serialize-timeout-dirty-reflow-skip');
});

test('reflow + interim cache -> refused (no stale bridge over a live reflow frame)', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({ _cachedSnapshotInterim: true }), 'sid', 80, 24, 'reflow', 1);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

test('reflow + mismatched dims -> refused (no interim wrong-width bridge over a reflow)', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid', 120, 40, 'reflow', 1);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

test('reflow + CLEAN dims-correct cache is STILL served (a good frame, not a revert)', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid', 80, 24, 'reflow', 4);
  assert.strictEqual(ok, true);
  assert.strictEqual(ws.sent[0].data, 'CLEAN_FRAME_BYTES');
  assert.strictEqual(ws.sent[0].interim, false);
});

test('attach + DIRTY dims-correct cache STILL bridges (cold restore beats a blank)', () => {
  const { mod, diags } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({ _cachedSnapshotDirty: true }), 'sid', 80, 24, 'attach', 2);
  assert.strictEqual(ok, true);
  assert.strictEqual(ws.sent[0].interim, false);
  assert.strictEqual(diags.at(-1).ev, 'serialize-timeout-cache-fallback');
  assert.strictEqual(diags.at(-1).d.interim, false);
});

test('attach bridge coalesces obsolete synchronized frames before send', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const staleSnapshot = [
    'BOOT\r\n',
    syncFrame('CLAUDE_STALE_FRAME_0'),
    syncFrame('CLAUDE_STALE_FRAME_1'),
    syncFrame('CLAUDE_LATEST_PROMPT_READY', true),
  ].join('');
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({
    _cachedSnapshot: staleSnapshot,
    _cachedSnapshotDirty: true,
  }), 'sid', 80, 24, 'attach', 2);
  assert.strictEqual(ok, true);
  assert.match(ws.sent[0].data, /CLAUDE_LATEST_PROMPT_READY/);
  assert.doesNotMatch(ws.sent[0].data, /CLAUDE_STALE_FRAME_/);
  assert.strictEqual(ws.sent[0].interim, false, 'the client discards interim frames -- this bridge frame must not be tagged interim');
});

test('no in-memory cache but a disk tail -> withheld; raw tail never becomes a snapshot', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const sess = { _cachedSnapshot: null, __diskTail: 'DISK_TAIL_BYTES' };
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, sess, 'sid', 80, 24, 'attach', 5);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

test('unsafe cursor-redraw disk tail is withheld before any raw-tail inspection', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const sess = { _cachedSnapshot: null, __diskTail: 'OLD\r\n\x1b[8A\x1b[JNEW\r\n' };
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, sess, 'sid', 80, 24, 'attach', 5);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

test('never bridges a Codex transcript-pager frame', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({ _cachedSnapshotInterim: true, __isPager: true }), 'sid', 80, 24, 'reflow', 1);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

test('truly nothing (no cache, no disk tail) -> returns false (caller sends data:null)', () => {
  const { mod } = loadMod();
  const ws = fakeWs();
  const ok = mod._serveCachedSnapshotOnSerializeTimeout(ws, { _cachedSnapshot: null }, 'sid', 80, 24, 'reflow', 1);
  assert.strictEqual(ok, false);
  assert.strictEqual(ws.sent.length, 0);
});

// ---- flag OFF: only step 1, the rest falls through to data:null ----

test('with the bridge flag off, mismatched dims is refused (today\'s behavior)', () => {
  const { mod } = loadMod({ bridge: false });
  const ws = fakeWs();
  assert.strictEqual(mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid', 120, 40, 'reflow', 1), false);
  assert.strictEqual(ws.sent.length, 0);
});

test('with the bridge flag off, an interim cache is refused', () => {
  const { mod } = loadMod({ bridge: false });
  const ws = fakeWs();
  assert.strictEqual(mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession({ _cachedSnapshotInterim: true }), 'sid', 80, 24, 'reflow', 1), false);
});

test('with the bridge flag off, a dims-correct complete frame is STILL served (step 1)', () => {
  const { mod } = loadMod({ bridge: false });
  const ws = fakeWs();
  assert.strictEqual(mod._serveCachedSnapshotOnSerializeTimeout(ws, cachedSession(), 'sid', 80, 24, 'reflow', 1), true);
  assert.strictEqual(ws.sent[0].interim, false);
});

// ---- Interactive-serialize in-flight tracking (prewarm gate) ----

test('interactive in-flight: pending while a reqId is open, clears on done', () => {
  const { mod } = loadMod();
  assert.strictEqual(mod._interactiveSerializePending(), false);
  mod._noteInteractiveSerializeStart('req-1');
  assert.strictEqual(mod._interactiveSerializePending(), true);
  mod._noteInteractiveSerializeStart('req-2');
  mod._noteInteractiveSerializeDone('req-1');
  assert.strictEqual(mod._interactiveSerializePending(), true); // req-2 still open
  mod._noteInteractiveSerializeDone('req-2');
  assert.strictEqual(mod._interactiveSerializePending(), false);
});

// ---- handleAttach's `_onSnapAsync` serialize reply -- the cold-attach
// stale-marker silence. When PTY bytes land between the serialize request and the
// worker's `serialized` reply, `_cacheSerializedSnapshot` reports `stale:true` (the
// output marker moved). The OLD code's `if (!staleSnapshot && ...)` guard then skipped
// the ONLY `snapshot` send in this function -- a cold-attach viewer (no frame on screen
// yet) got nothing, forever -- while `attach-fresh-snapshot-send` fired unconditionally
// two lines later, so the diagnostic lied about a send having happened. Fixed: the stale
// frame is still sent (flagged stale+allowStaleSnapshotData, the client's existing
// contract at public/index.html ~22123/22185), and the diagnostic name tells the truth:
// `attach-stale-snapshot-send` on the stale branch, `attach-fresh-snapshot-send` only
// when nothing was stale. The cache decision (`_cacheSerializedSnapshot`) is untouched by
// this test — it is exercised directly by the injected fake below.

const onSnapAsyncBody = slice('const _onSnapAsync = async (resp) => {', "\n  headlessWorker.on('message', _onSnap);");

// Wrap the real slice with its closure deps supplied as one object (the earlier
// pattern above uses positional params; this function has too many attach-scoped
// closure vars for that to stay readable, so we destructure one `deps` object instead).
function buildOnSnapAsync(deps) {
  const preamble = 'const { sessions, _snapReqId, _attachTimer, _noteInteractiveSerializeDone, '
    + 'headlessWorker, _onSnap, _attachId, _attachUseRolloutHistory, _composeCodexRolloutResp, '
    + '_applyActivationArchiveTopup, _attachScrollbackRows, _topupPrefetch, _cacheSerializedSnapshot, '
    + '_attachOutputMarker, recordSessionDiagnostic, _attachWs, _coalesceSnapshotSynchronizedFrames, '
    + '_wsSend, msg, _wsClientAsset } = deps;\n';
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted server.js slice (no interpolation)
  return new Function('deps', preamble + onSnapAsyncBody + '\nreturn _onSnapAsync;')(deps);
}

function buildOnSnapDeps(over = {}) {
  const diags = [];
  const session = { id: 'sid' };
  const ws = fakeWs();
  const deps = {
    sessions: { get: (id) => (id === 'sid' ? session : undefined) },
    _snapReqId: 'req-1',
    _attachTimer: setTimeout(() => {}, 0),
    _noteInteractiveSerializeDone: () => {},
    headlessWorker: { off: () => {} },
    _onSnap: () => {},
    _attachId: 'sid',
    _attachUseRolloutHistory: false,
    _composeCodexRolloutResp: (s, sid, resp) => resp,
    _applyActivationArchiveTopup: async (sid, rows, resp) => resp,
    _attachScrollbackRows: 500,
    _topupPrefetch: null,
    _cacheSerializedSnapshot: () => ({ stale: false }),
    _attachOutputMarker: '0:0',
    recordSessionDiagnostic: (id, ev, d) => diags.push({ id, ev, d }),
    _attachWs: ws,
    _coalesceSnapshotSynchronizedFrames: (data) => data,
    _wsSend: (socket, payload) => socket.send(payload),
    msg: { clientRestoreSeq: 3 },
    _wsClientAsset: () => 'asset-1',
    ...over,
  };
  clearTimeout(deps._attachTimer);
  return { deps, diags, ws };
}

test('non-stale reply: sends the snapshot plain and records attach-fresh-snapshot-send only', async () => {
  const { deps, diags, ws } = buildOnSnapDeps();
  const _onSnapAsync = buildOnSnapAsync(deps);
  await _onSnapAsync({ type: 'serialized', requestId: 'req-1', data: 'FRESH_BYTES', cols: 80, rows: 24, scrollback: 500 });

  assert.strictEqual(ws.sent.length, 1);
  assert.strictEqual(ws.sent[0].type, 'snapshot');
  assert.strictEqual(ws.sent[0].data, 'FRESH_BYTES');
  assert.strictEqual(ws.sent[0].stale, undefined);
  assert.strictEqual(ws.sent[0].allowStaleSnapshotData, undefined);

  const events = diags.map((d) => d.ev);
  assert.deepStrictEqual(events, ['attach-fresh-snapshot-send']);
  assert.strictEqual(diags[0].d.stale, false);
});

test('stale reply (marker moved): STILL sends the frame flagged stale+allowStaleSnapshotData, records attach-stale-snapshot-send only (not attach-fresh-snapshot-send)', async () => {
  const { deps, diags, ws } = buildOnSnapDeps({
    _cacheSerializedSnapshot: () => ({ stale: true, marker: '0:0', current: '66:0' }),
  });
  const _onSnapAsync = buildOnSnapAsync(deps);
  await _onSnapAsync({ type: 'serialized', requestId: 'req-1', data: 'STALE_BUT_SOMETHING_BYTES', cols: 120, rows: 30, scrollback: 500 });

  // The real bug: on the unfixed tree, this send never happened at all.
  assert.strictEqual(ws.sent.length, 1, 'a stale reply must still reach a cold-attach viewer with nothing on screen');
  assert.strictEqual(ws.sent[0].type, 'snapshot');
  assert.strictEqual(ws.sent[0].data, 'STALE_BUT_SOMETHING_BYTES');
  assert.strictEqual(ws.sent[0].stale, true);
  assert.strictEqual(ws.sent[0].allowStaleSnapshotData, true);
  assert.strictEqual(ws.sent[0].restoreSource, 'attach');

  const events = diags.map((d) => d.ev);
  assert.deepStrictEqual(events, ['attach-stale-output-after-request', 'attach-stale-snapshot-send']);
  assert.strictEqual(events.includes('attach-fresh-snapshot-send'), false, 'the stale branch must never also claim a fresh send');
  const sendDiag = diags.find((d) => d.ev === 'attach-stale-snapshot-send');
  assert.strictEqual(sendDiag.d.requestId, 'req-1');
  assert.strictEqual(sendDiag.d.clientAsset, 'asset-1');
  assert.strictEqual(sendDiag.d.cols, 120);
  assert.strictEqual(sendDiag.d.rows, 30);
  assert.strictEqual(sendDiag.d.bytes, 'STALE_BUT_SOMETHING_BYTES'.length);
  assert.strictEqual(sendDiag.d.marker, '0:0');
  assert.strictEqual(sendDiag.d.current, '66:0');
});

test('stale reply on a closed socket: no send, but the stale diagnostics still land', async () => {
  const { deps, diags, ws } = buildOnSnapDeps({
    _cacheSerializedSnapshot: () => ({ stale: true, marker: '0:0', current: '5:0' }),
  });
  ws.readyState = 0;
  const _onSnapAsync = buildOnSnapAsync(deps);
  await _onSnapAsync({ type: 'serialized', requestId: 'req-1', data: 'BYTES', cols: 80, rows: 24, scrollback: 500 });

  assert.strictEqual(ws.sent.length, 0);
  const events = diags.map((d) => d.ev);
  assert.deepStrictEqual(events, ['attach-stale-output-after-request', 'attach-stale-snapshot-send']);
});

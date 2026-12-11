'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// Unit-level
// (not source-scan) coverage of the mechanism itself: _repaintTerminalViewport's opt-in
// atlas-clear gate, and the two hot-switch helpers (_activationRendererSwapPending,
// _activationRendererSwapCause) that decide whether an activation earns a renderer-swap repaint at all.
//
// Sliced straight out of public/index.html via vm (same technique as
// tests/activation-cover-debt.test.js's loadActivationCommit) — this exercises the REAL
// production code, not a reimplementation.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));


function sliceConstLine(name) {
  const re = new RegExp('const ' + name + ' = [^\\n]*;');
  const m = html.match(re);
  assert.ok(m, 'missing const ' + name);
  return m[0];
}

// Builds a runnable context with the REAL _repaintTerminalViewport, _repaintCauseTaxonomyEnabled,
// _activationRendererSwapPending, _activationRendererSwapCause, and the two taxonomy const
// arrays, sliced from public/index.html. Everything else _repaintTerminalViewport touches
// (send, sync-mode checks, render-controller defer, episode counters) is stubbed so this stays a
// narrow unit test of the gate, not an integration test of the whole activation stack.
function loadRepaintGate(overrides) {
  const sent = [];
  const episodeRepaintCalls = [];
  const ctx = Object.assign({
    window: {
      CTM_REPAINT_CAUSE_TAXONOMY: false,
      StateSyncClient: {
        noteEpisodeRepaint(episode, key) {
          episodeRepaintCalls.push(key);
          return episode;
        },
      },
    },
    Object,
    String,
    send(msg) { sent.push(msg); },
    _terminalSyncModeActive: () => false,
    _scheduleTerminalSyncModeWatchdog: () => {},
    _deferTerminalMutationForRenderController: () => false,
    _canUseHardwareTerminalWebgl: () => true,
  }, overrides || {});
  const source = [
    sliceConstLine('CTM_REPAINT_CAUSES'),
    sliceConstLine('CTM_ATLAS_CLEAR_CAUSES'),
    extractFunctionSource(html, '_repaintCauseTaxonomyEnabled', { kind: 'function' , sourcePath: HTML_PATH }).text,
    extractFunctionSource(html, '_repaintTerminalViewport', { kind: 'function' , sourcePath: HTML_PATH }).text,
    extractFunctionSource(html, '_activationRendererSwapPending', { kind: 'function' , sourcePath: HTML_PATH }).text,
    extractFunctionSource(html, '_activationRendererSwapCause', { kind: 'function' , sourcePath: HTML_PATH }).text,
  ].join('\n')
    + '\nthis._repaintTerminalViewport = _repaintTerminalViewport;'
    + '\nthis._activationRendererSwapPending = _activationRendererSwapPending;'
    + '\nthis._activationRendererSwapCause = _activationRendererSwapCause;';
  vm.runInNewContext(source, ctx);
  ctx._sent = sent;
  ctx._episodeRepaintCalls = episodeRepaintCalls;
  return ctx;
}

function fakeSession(overrides) {
  return Object.assign({
    term: {
      rows: 24,
      cols: 80,
      clearTextureAtlas() { this._atlasCleared = (this._atlasCleared || 0) + 1; },
      refresh() { this._refreshed = (this._refreshed || 0) + 1; },
    },
  }, overrides || {});
}

// --- Red-at-base: flag OFF reproduces today's unconditional atlas-clear behavior -------------

test('RED-AT-BASE (flag off): clearTextureAtlas:true always clears the atlas, no cause required', () => {
  const ctx = loadRepaintGate();
  const s = fakeSession();
  ctx._repaintTerminalViewport(s, 'reuse-hot-terminal-paint-initial', { clearTextureAtlas: true });
  assert.equal(s.term._atlasCleared, 1, 'flag off: atlas clear must fire unconditionally (the pre-gate behavior)');
  assert.equal(s.term._refreshed, 1);
});

test('flag ON + cause renderer-swap: atlas clear is preserved', () => {
  const ctx = loadRepaintGate({ window: { CTM_REPAINT_CAUSE_TAXONOMY: true, StateSyncClient: { noteEpisodeRepaint: () => {} } } });
  const s = fakeSession();
  ctx._repaintTerminalViewport(s, 'reuse-hot-terminal-paint-initial', { clearTextureAtlas: true, cause: 'renderer-swap' });
  assert.equal(s.term._atlasCleared, 1);
});

test('flag ON + cause context-loss: atlas clear is preserved', () => {
  const ctx = loadRepaintGate({ window: { CTM_REPAINT_CAUSE_TAXONOMY: true, StateSyncClient: { noteEpisodeRepaint: () => {} } } });
  const s = fakeSession();
  ctx._repaintTerminalViewport(s, 'context-lost-recovery', { clearTextureAtlas: true, cause: 'context-loss' });
  assert.equal(s.term._atlasCleared, 1);
});

test('flag ON + cause buffer-rewrite (an opt-in but non-earning cause): atlas clear is stripped, repaint still fires', () => {
  const diag = [];
  const ctx = loadRepaintGate({
    window: { CTM_REPAINT_CAUSE_TAXONOMY: true, StateSyncClient: { noteEpisodeRepaint: () => {} } },
    send: (msg) => diag.push(msg),
  });
  const s = fakeSession();
  const result = ctx._repaintTerminalViewport(s, 'some-repaint', { clearTextureAtlas: true, cause: 'buffer-rewrite' });
  assert.equal(result, true, 'the repaint itself must still fire — only the atlas clear is stripped');
  assert.equal(s.term._atlasCleared, undefined, 'buffer-rewrite does not earn atlas-clear rights');
  assert.equal(s.term._refreshed, 1);
  assert.ok(diag.some((d) => d.event === 'repaint-atlas-clear-suppressed'), 'must record the suppression');
});

test('flag ON + no cause key at all: opt-in scoping leaves the caller untouched (uncaused survivor)', () => {
  const ctx = loadRepaintGate({ window: { CTM_REPAINT_CAUSE_TAXONOMY: true, StateSyncClient: { noteEpisodeRepaint: () => {} } } });
  const s = fakeSession();
  ctx._repaintTerminalViewport(s, 'terminal-theme', { clearTextureAtlas: true });
  assert.equal(s.term._atlasCleared, 1, 'a caller that never mentions `cause` is not opted into the gate');
});

// --- _activationRendererSwapPending / _activationRendererSwapCause ---------------------------

test('_activationRendererSwapPending: true only when webgl-capable AND addon currently null AND hardware webgl usable', () => {
  const ctx = loadRepaintGate();
  assert.equal(ctx._activationRendererSwapPending({ _loadWebgl: () => {}, _webglAddon: null }), true);
  assert.equal(ctx._activationRendererSwapPending({ _loadWebgl: () => {}, _webglAddon: {} }), false, 'a live addon is not a swap');
  assert.equal(ctx._activationRendererSwapPending({ _loadWebgl: null, _webglAddon: null }), false, 'session never opted into webgl');
  assert.equal(ctx._activationRendererSwapPending(null), false);
});

test('_activationRendererSwapPending: false when hardware webgl is unusable even if addon is null', () => {
  const ctx = loadRepaintGate({ _canUseHardwareTerminalWebgl: () => false });
  assert.equal(ctx._activationRendererSwapPending({ _loadWebgl: () => {}, _webglAddon: null }), false);
});

test('_activationRendererSwapCause: context-loss when the session was flagged, then reverts to renderer-swap (one-shot)', () => {
  const ctx = loadRepaintGate();
  const s = { _rendererContextLostPending: true };
  assert.equal(ctx._activationRendererSwapCause(s), 'context-loss');
  assert.equal(s._rendererContextLostPending, false, 'must consume the flag');
  assert.equal(ctx._activationRendererSwapCause(s), 'renderer-swap', 'a later unrelated swap is not mislabeled context-loss');
});

// --- Hot-path reuse repaint counts (rule: at most one repaint, only when a cause exists) -----
//
// This is the scenario the brief asks for directly: a plain hot reuse with a LIVE renderer
// performs 0 repaints/atlas clears; a hot reuse where the renderer is pending recreation
// performs exactly 1, with cause renderer-swap. Modeled at the _repaintTerminalViewport +
// _activationRendererSwapPending level (the same predicate _reuseHotTerminalOnActivation calls)
// rather than re-driving the whole activation function, whose surrounding control flow (fit,
// writer-queue flush, focus, snapshot bypass) is orthogonal to this invariant and covered by the
// existing activation/resume test suites.

function simulateHotReuseInitialRepaint(ctx, s) {
  const taxonomyOn = true;
  const swapPending = taxonomyOn && ctx._activationRendererSwapPending(s);
  if (!taxonomyOn || swapPending) {
    ctx._repaintTerminalViewport(s, 'reuse-hot-terminal-paint-initial', {
      clearTextureAtlas: true,
      cause: taxonomyOn ? ctx._activationRendererSwapCause(s) : undefined,
      key: 'reuse-hot-terminal-paint:test',
    });
  }
}

test('hot-path reuse, live renderer: 0 repaints, 0 atlas clears (flag on)', () => {
  const ctx = loadRepaintGate({ window: { CTM_REPAINT_CAUSE_TAXONOMY: true, StateSyncClient: { noteEpisodeRepaint: () => {} } } });
  const s = fakeSession({ _loadWebgl: () => {}, _webglAddon: {} });
  simulateHotReuseInitialRepaint(ctx, s);
  assert.equal(s.term._refreshed, undefined);
  assert.equal(s.term._atlasCleared, undefined);
});

test('hot-path reuse, renderer pending recreation: exactly 1 repaint with cause renderer-swap (flag on)', () => {
  const ctx = loadRepaintGate({ window: { CTM_REPAINT_CAUSE_TAXONOMY: true, StateSyncClient: { noteEpisodeRepaint: () => {} } } });
  const s = fakeSession({ _loadWebgl: () => {}, _webglAddon: null });
  simulateHotReuseInitialRepaint(ctx, s);
  assert.equal(s.term._refreshed, 1);
  assert.equal(s.term._atlasCleared, 1);
});

test('RED-AT-BASE via episode counters: flag off records the old unconditional atlas-clear repaint every time', () => {
  const episodeRepaintCalls = [];
  const ctx = loadRepaintGate({
    window: { CTM_REPAINT_CAUSE_TAXONOMY: false, StateSyncClient: { noteEpisodeRepaint: (ep, key) => episodeRepaintCalls.push(key) } },
  });
  const episode = { repaints: {} };
  for (let i = 0; i < 3; i += 1) {
    const s = fakeSession({ _switchPaintEpisode: episode, _loadWebgl: () => {}, _webglAddon: {} });
    ctx._repaintTerminalViewport(s, 'reuse-hot-terminal-paint-initial', { clearTextureAtlas: true });
  }
  assert.equal(episodeRepaintCalls.filter((k) => k === 'reuse-hot-terminal-paint-initial').length, 3,
    'red-at-base: with the flag off, every hot reuse (even with a live renderer) still counts a repaint');
});

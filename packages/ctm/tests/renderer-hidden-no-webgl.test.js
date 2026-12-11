'use strict';

// After the subscription fan-out is bounded back to the visible ∪ hot set, no HIDDEN surface may
// keep holding a WebGL context: a hidden surface found still holding WebGL is released from
// setPaneVisible(…, false) through the existing releaseRenderer adapter.
//
// Investigation finding (recorded here rather than as a new guard test): the
// release path already exists and is already wired. `_terminalRendererMode(id, visibleSessionIds)`
// (public/js/terminal/runtime-02.js) grants 'webgl' ONLY to `id === state.activeTab` -- every
// other session (including every hidden one) gets 'canvas' or 'parked'. `_rebalanceTerminalRenderers`
// disposes the WebGL context (`_disposeTerminalWebgl`, which releases through
// `_terminalWebglSteward.release`) for every session whose mode isn't 'webgl', and it runs on
// every `_subscribeVisibleSessions()` pass (index.html's `_updateAllTerminalVisibilityStates`,
// called at the end of the subscribe pass) -- i.e. after every tab switch / selection change,
// not just on a dedicated setPaneVisible(false) hook. This test pins that invariant so a future
// change to the activeTab gate or the rebalance wiring is caught, rather than adding a second,
// parallel release path.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { extractFunctionSource } = require('./helpers/source-slice');

const runtime02Src = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-02.js'), 'utf8',
);

function loadRendererModule() {
  const src = [
    extractFunctionSource(runtime02Src, '_terminalRendererMode', { kind: 'function' }).text,
    extractFunctionSource(runtime02Src, '_disposeTerminalWebgl', { kind: 'function' }).text,
    extractFunctionSource(runtime02Src, '_rebalanceTerminalRenderers', { kind: 'function' }).text,
  ].join('\n');

  const factory = new Function(
    'state', 'window', '_sessionVisibility', '_markTerminalRendererChanged',
    '_scheduleTerminalWebglUpgrade', '_reportTerminalWebglState', '_armFocusedTerminalNoWebglDiagnostic',
    '_terminalWebglSteward', '_canUseHardwareTerminalWebgl',
    `${src}
    return { terminalRendererMode: _terminalRendererMode, rebalanceTerminalRenderers: _rebalanceTerminalRenderers };`,
  );

  return (deps) => factory(
    deps.state, deps.window || {}, deps._sessionVisibility, deps._markTerminalRendererChanged || (() => {}),
    deps._scheduleTerminalWebglUpgrade || (() => {}), deps._reportTerminalWebglState || (() => {}),
    deps._armFocusedTerminalNoWebglDiagnostic || (() => {}), deps._terminalWebglSteward,
    deps._canUseHardwareTerminalWebgl || (() => true),
  );
}

test('_terminalRendererMode grants webgl ONLY to the active tab -- every hidden surface gets canvas/parked', () => {
  const build = loadRendererModule();
  const state = { activeTab: 'active-1' };
  const mod = build({ state });
  const visible = new Set(['active-1', 'visible-canvas-1']);

  assert.equal(mod.terminalRendererMode('active-1', visible), 'webgl');
  assert.equal(mod.terminalRendererMode('visible-canvas-1', visible), 'canvas',
    'a visible-but-not-active surface must never be webgl either -- only ONE surface owns webgl at a time');
  assert.equal(mod.terminalRendererMode('hidden-1', visible), 'parked',
    'a hidden surface must never be granted webgl');
});

test('_rebalanceTerminalRenderers disposes the WebGL context of every non-active session, including previously-hidden ones', () => {
  const build = loadRendererModule();
  const released = [];
  const disposed = [];
  const steward = {
    release(id) { released.push(id); return true; },
    isOnProbation: () => false,
  };
  const state = { activeTab: 'active-1', sessions: new Map() };
  const sessionIds = ['active-1', 'hidden-1', 'hidden-2', 'hidden-3'];
  for (const id of sessionIds) {
    state.sessions.set(id, {
      _id: id, term: {}, meta: { type: 'terminal' }, _webglAddon: id === 'active-1' ? null : { dispose() {} },
    });
  }
  const mod = build({
    state,
    _sessionVisibility: (id) => (id === 'active-1' ? 'visible' : 'hidden'),
    _terminalWebglSteward: steward,
    _markTerminalRendererChanged: (s, reason) => disposed.push({ id: s._id, reason }),
  });

  mod.rebalanceTerminalRenderers('tab-switch');

  for (const id of ['hidden-1', 'hidden-2', 'hidden-3']) {
    const s = state.sessions.get(id);
    assert.equal(s._rendererMode === 'webgl', false, `${id} must not be left on webgl after rebalance`);
    assert.ok(released.includes(id) || s._webglAddon === null,
      `${id}'s WebGL context must be released (via the steward or direct dispose) once hidden`);
  }
});

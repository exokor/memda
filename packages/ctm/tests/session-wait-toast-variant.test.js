'use strict';

// @test-inputs: ../public/index.html ../public/js/terminal/runtime-21.js ../public/js/dashboard-client-function-order.json ../lib/wait-state.js ../lib/resume-viewport-classifier.js ../public/js/index/
//
// The session-wait toast must read as a DECISION when the agent is blocked on a choice, never as a
// green "success". The Codex hook-consent menu is the case that made this visible: its card label is
// the canonical title ("Codex hooks need review"), the toast is yellow with the alert sound, and a
// label that already ends a sentence must not render as "…them.: Waiting for your choice".
//
// `public/` is a boot snapshot (restart-gated), so the client branch is driven as SOURCE, the same
// way tests/session-stream-user-identity.test.js drives it: the composed dashboard client is sliced
// to onWaitingForInput (tests/helpers/source-slice.js) and run in a vm context with just the globals
// that function reads. The browser-level check on /ctm-dev stays the lead's; what this proves is the
// branch itself — the text, the colour and the sound.
//
// Design of record (anti-goals: the
// toast never auto-answers the menu, never writes hook trust, never adds a bypass flag).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const { evaluateWaitState } = require('../lib/wait-state');

const AT = '2026-11-13T22:00:00.000Z';
const ROOT = path.join(__dirname, '..');
const FUNCTION_SOURCE = extractFunctionSource(
  readDashboardClientSource(ROOT), 'onWaitingForInput', { kind: 'function' },
).text;

// The Codex hook-consent fixture (the same menu tests/wait-state.test.js pins). Its rows above the
// options are provider prose, NOT a caption.
const CODEX_HOOK_REVIEW = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '❯ 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  'enter confirm · esc skip',
].join('\n');

function harness({ sessions = {}, activeTab = 'other', hidden = false } = {}) {
  const toasts = [];
  const sounds = [];
  const context = {
    Date, Map,
    state: { sessions: new Map(Object.entries(sessions)), tabOrder: [], activeTab },
    document: {
      hidden,
      title: 'CTM',
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    window: {},
    _lastNotif: {},
    _titleFlashStop: null,
    scheduleStandupRefresh: () => {},
    invalidatePromptScanCacheForSession: () => {},
    scanPromptLines: () => {},
    playNotificationSound: (kind) => { sounds.push(kind); },
    showToast: (text, color, ms, onClick, opts) => { toasts.push({ text, color, ms, opts }); },
    activateTab: () => {},
    _sessionWaitingToastKey: (sessionId, reason) => `${sessionId}:${reason}`,
    renderSessionStatusChrome: () => {},
    currentActiveSort: 'by_activity',
    _clientAgentTypeForSession: () => 'claude',
    _invalidateCodexBusySnapshotCacheForIdle: () => {},
    _maybeRecoverCodexIdleTerminalRender: () => {},
    _scheduleCodexTransientStatusReconcile: () => {},
  };
  vm.createContext(context);
  vm.runInContext(`${FUNCTION_SOURCE}\nthis.onWaitingForInput = onWaitingForInput;`, context);
  return { context, toasts, sounds, fn: context.onWaitingForInput };
}

describe('session-wait toast variant — a choice reads as a warning, not a green success', () => {
  test('choice → yellow toast, alert sound, "Codex hooks need review: Waiting for your choice"', () => {
    const h = harness();
    h.fn({
      type: 'waiting-for-input', id: 'sess-codex', reason: 'choice',
      label: 'Codex hooks need review', timestamp: Date.parse(AT),
    });
    assert.equal(h.toasts.length, 1);
    assert.equal(h.toasts[0].text, 'Codex hooks need review: Waiting for your choice');
    assert.equal(h.toasts[0].color, 'var(--yellow)', 'a decision is never painted as success-green');
    assert.deepEqual(h.sounds, ['alert'], 'a choice chimes like an approval');
    assert.equal(h.toasts[0].opts.kind, 'session-wait', 'the session-wait toast lane is kept');
  });

  test('a sentence-ending label is not doubled into "Pick one.: …"', () => {
    const h = harness();
    h.fn({
      type: 'waiting-for-input', id: 'sess-pick', reason: 'choice',
      label: 'Pick one.', timestamp: Date.parse(AT),
    });
    assert.equal(h.toasts[0].text, 'Pick one: Waiting for your choice');
    assert.equal(h.toasts[0].color, 'var(--yellow)');
  });

  test('a question-marked or colon-ended label is trimmed the same way', () => {
    for (const [label, expected] of [
      ['Which model?', 'Which model: Waiting for your choice'],
      ['Choose:', 'Choose: Waiting for your choice'],
    ]) {
      const h = harness();
      h.fn({ type: 'waiting-for-input', id: 's', reason: 'choice', label, timestamp: Date.parse(AT) });
      assert.equal(h.toasts[0].text, expected);
    }
  });

  test('input stays the green "Ready for input" composer state', () => {
    const h = harness();
    h.fn({ type: 'waiting-for-input', id: 'sess-idle', reason: 'input', label: 'Lane One', timestamp: Date.parse(AT) });
    assert.equal(h.toasts[0].text, 'Lane One: Ready for input');
    assert.equal(h.toasts[0].color, 'var(--green)');
    assert.deepEqual(h.sounds, ['chime']);
  });

  test('owner_question is the yellow variant too (its sound is unchanged)', () => {
    const h = harness();
    h.fn({
      type: 'waiting-for-input', id: 'sess-q', reason: 'owner_question',
      label: 'Question waiting', snippet: 'Go?', timestamp: Date.parse(AT),
    });
    assert.equal(h.toasts[0].color, 'var(--yellow)');
    assert.deepEqual(h.sounds, ['chime'], 'only approval/choice take the alert sound');
  });

  test('approval is unchanged — yellow with the alert sound', () => {
    const h = harness();
    h.fn({ type: 'waiting-for-input', id: 'sess-appr', reason: 'approval', label: 'Bash', snippet: 'x', timestamp: Date.parse(AT) });
    assert.equal(h.toasts[0].text, 'Bash: Needs approval');
    assert.equal(h.toasts[0].color, 'var(--yellow)');
    assert.deepEqual(h.sounds, ['alert']);
  });

  test('the evaluated wait-state label feeds the toast without the prose caption', () => {
    // The whole chain: the live frame classifies as a choice whose label is the canonical title, and
    // that label is what the toast renders.
    const state = evaluateWaitState({ providerId: 'codex', viewportText: CODEX_HOOK_REVIEW });
    assert.equal(state.label, 'Codex hooks need review');
    const h = harness();
    h.fn({ type: 'waiting-for-input', id: 'sess-codex', reason: state.kind, label: state.label, timestamp: Date.parse(AT) });
    assert.equal(h.toasts[0].text, 'Codex hooks need review: Waiting for your choice');
    assert.equal(h.toasts[0].color, 'var(--yellow)');
    assert.deepEqual(h.sounds, ['alert']);
  });
});

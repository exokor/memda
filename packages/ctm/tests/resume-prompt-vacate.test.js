'use strict';

// PROMPT_VACATED — the only exit that
// can make a real prompt disappear. This suite is deliberately weighted toward the safety
// criterion: a live menu frame must NEVER vacate. See lib/resume-attempt-state.js
// shouldVacatePrompt for why byte volume alone is not, and never becomes, the trigger.

const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldVacatePrompt, RESUME_EVENT } = require('../lib/resume-attempt-state');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');
const terminalChoice = require('../lib/terminal-choice');
const { getStateDetector } = require('../workers/state-detectors');

// ── shouldVacatePrompt truth table ─────────────────────────────────────────────────────────────

test('shouldVacatePrompt truth table — exactly one of 8 combinations vacates', () => {
  const cases = [
    { readOk: false, activelyGenerating: false, menuPresent: false, reason: 'read-unavailable' },
    { readOk: false, activelyGenerating: false, menuPresent: true, reason: 'read-unavailable' },
    { readOk: false, activelyGenerating: true, menuPresent: false, reason: 'read-unavailable' },
    { readOk: false, activelyGenerating: true, menuPresent: true, reason: 'read-unavailable' },
    { readOk: true, activelyGenerating: false, menuPresent: false, reason: 'not-generating' },
    { readOk: true, activelyGenerating: false, menuPresent: true, reason: 'menu-present' },
    { readOk: true, activelyGenerating: true, menuPresent: true, reason: 'menu-present' },
    { readOk: true, activelyGenerating: true, menuPresent: false, reason: 'generating-no-menu' },
  ];
  assert.equal(cases.length, 8, 'truth table must cover all 8 input combinations');

  let vacateTrueCount = 0;
  for (const testCase of cases) {
    const { reason: expectedReason, ...input } = testCase;
    const result = shouldVacatePrompt(input);
    assert.equal(
      result.reason,
      expectedReason,
      `input ${JSON.stringify(input)} expected reason '${expectedReason}', got '${result.reason}'`,
    );
    if (expectedReason === 'generating-no-menu') {
      assert.equal(result.vacate, true, `${JSON.stringify(input)} must vacate`);
      vacateTrueCount += 1;
    } else {
      assert.equal(result.vacate, false, `${JSON.stringify(input)} must NOT vacate`);
    }
  }
  assert.equal(vacateTrueCount, 1, 'exactly one input combination may return vacate:true');
});

// ── An unreadable mirror is never evidence ────────────────────────────────────────────────────

test('readOk:false never vacates, even with generating:true and menuPresent:false', () => {
  const result = shouldVacatePrompt({ readOk: false, activelyGenerating: true, menuPresent: false });
  assert.equal(result.vacate, false);
  assert.equal(result.reason, 'read-unavailable');
});

// ── Shared coordinator harness, wired with the REAL probes (mirrors server.js's wiring) ─────────

function createClock(start = 100) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, Number(delay) || 0), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        await due[1].fn();
      }
      now = target;
    },
  };
}

function realProbeHarness(options = {}) {
  const clock = createClock();
  const sessions = new Map();
  const diagnostics = [];
  const clearWaitCardCalls = [];
  let viewport = '';
  const coordinator = createResumeSessionCoordinator({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 50,
    quietMs: 100,
    safetyMs: 500,
    terminalClearMs: 0,
    settleMs: 10,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => viewport,
    publish: () => {},
    recordDiagnostic: (session, type, detail) => diagnostics.push({ session, type, detail }),
    terminate: () => {},
    // The REAL probes — exactly what server.js wires — so this exercises the actual detector and
    // the actual menu extractor, not a stand-in.
    activelyGenerating: (session, viewportText) => {
      try { return getStateDetector('claude-code').detectActivelyGenerating(String(viewportText || '')); }
      catch { return false; }
    },
    menuPresent: (viewportText) => {
      try { return !!terminalChoice.extractTerminalChoice(String(viewportText || '')); }
      catch { return true; }
    },
    clearWaitCard: (session) => clearWaitCardCalls.push(session.id),
    ...options,
  });
  return {
    clock,
    coordinator,
    sessions,
    diagnostics,
    clearWaitCardCalls,
    setViewport(value) { viewport = value; },
  };
}

function session(generation = 7) {
  return { id: 'session-1', _launchPlanGeneration: generation, _providerId: 'claude-code' };
}

// ── THE SAFETY CRITERION: a live-menu frame must never vacate ─────────────────────

// A synthetic minimal resume menu, in the shape the extractor recognises.
const MENU_FRAME = [
  '❯ 1. First example option',
  '  2. Second example option',
  '  3. Third example option',
  'Enter to confirm · Esc to cancel',
].join('\n');

test('the resume menu frame is detected as a live menu, and as NOT generating', () => {
  const menu = terminalChoice.extractTerminalChoice(MENU_FRAME);
  assert.ok(menu, 'the menu frame must parse as a live menu (menuPresent === true)');

  const generating = getStateDetector('claude-code').detectActivelyGenerating(MENU_FRAME);
  assert.equal(generating, false, 'a live menu frame has no "esc to interrupt" footer — must not read as generating');

  // The two conditions independently both refuse: menuPresent alone already blocks a vacate
  // (shouldVacatePrompt checks menu-present before generating), and activelyGenerating alone would
  // also refuse (not-generating) if menuPresent were somehow wrong.
  const decision = shouldVacatePrompt({ readOk: true, activelyGenerating: generating, menuPresent: !!menu });
  assert.equal(decision.vacate, false);
  assert.equal(decision.reason, 'menu-present');
});

test('the coordinator, wired with the REAL detector and REAL menu extractor, never dispatches PROMPT_VACATED for the menu frame', async () => {
  const h = realProbeHarness();
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(MENU_FRAME);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, MENU_FRAME, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user', 'the menu must latch a real prompt');

  // Feed the SAME real menu frame back through the classifier again (a legitimate redraw — cursor
  // blink, spinner, whatever) and confirm it is still refused.
  h.coordinator.noteOutput(s, MENU_FRAME, 200);
  await h.clock.advance(10);

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user', 'a real live menu must never be vacated');
  assert.ok(s._resumeAttemptState.prompt, 'the prompt must still be present for the user to answer');
  const vacated = h.diagnostics.find((d) => d.type === 'resume-prompt-vacated');
  assert.equal(vacated, undefined, 'PROMPT_VACATED must never have been dispatched');
  assert.equal(h.clearWaitCardCalls.length, 0, 'the wait card must not have been cleared');
});

// ── Coordinator-level: an unreadable mirror never vacates, even past a disabled read guard ─────

test('an unreadable viewport read never vacates, even with real generating/menu probes and viewportReadGuard disabled', async () => {
  let unreadable = false;
  const h = realProbeHarness({
    viewportReadGuard: false,
    getViewportText: async () => (unreadable
      ? { ok: false, text: '', reason: 'mirror-unreadable' }
      : MENU_FRAME),
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, MENU_FRAME, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');

  unreadable = true;
  h.coordinator.noteOutput(s, 'more bytes', 200);
  await h.clock.advance(10);

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user', 'an unreadable mirror must never be read as the prompt being gone');
  const vacated = h.diagnostics.find((d) => d.type === 'resume-prompt-vacated');
  assert.equal(vacated, undefined);
});

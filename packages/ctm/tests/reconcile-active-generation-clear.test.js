'use strict';

// Regression for the recurring "frozen Approval needed: <choice> — choice" banner.
//
// Scenario from the bug report (a multi-question Claude AskUserQuestion):
//   1. The menu is on screen → the choice banner is raised with the QUESTION label.
//   2. The user answers; Claude resumes and STREAMS output ("still thinking",
//      "esc to interrupt") continuously. The prompt is gone, but the banner stayed
//      frozen for the whole (minutes-long) generation because the reconcile quiet-gate
//      bailed every tick while the spinner repainted, and the idle path can't clear a
//      reconcile-raised card.
//
// reconcileSessionWaitState now clears a card during active output when the provider
// detector positively reports the agent is GENERATING. This test exercises the exact
// two decisions reconcile makes, over the fixture frames, with the real
// modules — so the behavioral contract can't silently regress:
//   A. live menu frame  -> evaluateWaitState = choice + question label (banner up)
//   B. generating frame  -> detectActivelyGenerating = true              (banner clears)
//   C. live menu frame   -> detectActivelyGenerating = false             (banner STAYS)

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateWaitState } = require('../lib/wait-state');
const { getStateDetector } = require('../workers/state-detectors');

const PROVIDER = 'claude-code';
const detector = getStateDetector(PROVIDER);

// The AskUserQuestion-style menu (the first frame): question wraps, "?" mid-line.
const MENU_FRAME = [
  ' Model   Approach   Submit →',
  '────────────────────────────────',
  'Which cache eviction policy should the sample service use (the one noted in the runbook)? This is the single knob I keep getting wrong — the eviction bug',
  'fires only under the least-recently-used policy, so I need the exact one to reproduce it deterministically.',
  '',
  '❯ 1. FIFO',
  '     The staging cache uses this.',
  '  2. LRU',
  '  3. A size-bounded TTL cache',
  '  4. Whatever the default is',
  '  5. Type something.',
  '  6. Chat about this',
  '',
  'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
].join('\n');

// After the answer: Claude is streaming ("still thinking", "esc to interrupt") — the
// second frame. The prompt is GONE; the banner must clear.
const GENERATING_FRAME = [
  'User answered Claude\'s questions:',
  '  Which cache eviction policy … → LRU with a size bound.',
  '  How should I run it … → Reproduce + fix locally',
  '',
  '✻ Flibbertigibbeting… (5m 24s · ↓ 19.6k tokens · still thinking)',
  '  Tip: Use /btw to ask a quick side question without interrupting Claude',
  '',
  '> ',
  '  esc to interrupt',
].join('\n');

describe('reconcile clears a stale choice banner once the agent is actively generating', () => {
  test('A. the live menu raises a choice card labelled with the question', () => {
    const ws = evaluateWaitState({ providerId: PROVIDER, viewportText: MENU_FRAME });
    assert.equal(ws.kind, 'choice', 'menu frame classifies as choice (banner raised)');
    assert.equal(
      ws.label,
      'Which cache eviction policy should the sample service use (the one noted in the runbook)?',
      'the banner label is the menu question, never blank/divider',
    );
  });

  test('B. once the agent streams, detectActivelyGenerating is TRUE → reconcile clears', () => {
    assert.equal(
      !!detector.detectActivelyGenerating(GENERATING_FRAME),
      true,
      '"esc to interrupt" while streaming is positive moved-on evidence',
    );
    // And the settled classifier no longer sees a choice on that frame either.
    assert.notEqual(evaluateWaitState({ providerId: PROVIDER, viewportText: GENERATING_FRAME }).kind, 'choice');
  });

  test('C. a STILL-live menu is NOT "actively generating" → the banner is kept (no false clear)', () => {
    assert.equal(
      !!detector.detectActivelyGenerating(MENU_FRAME),
      false,
      'navigating/selecting a live menu must never be mistaken for generation',
    );
  });
});

'use strict';
// The phone scroll-nav primitive's pure core. The DOM half (attach/self-install) is exercised by
// tests/rendering/scenarios/mobile-scroll-nav.spec.js; here nothing touches a DOM.
//
// Every case is named for the rule it proves, so a rule added without a case (or a case drifting from
// its rule) is visible in the report — the "rule drift" gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const nav = require('../public/m/scroll-nav');
const { CONSTANTS, initialState, decide, pickStep, countNewKeys, applyContext } = nav;

const CTM = path.join(__dirname, '..');
function read(rel) { return fs.readFileSync(path.join(CTM, rel), 'utf8'); }

// A 619 px window over a 9.5-screen transcript, exactly the "By prompt" measurement.
const GEO = { scrollHeight: 6619, clientHeight: 619 };
const REST_BOTTOM = { ...GEO, scrollTop: GEO.scrollHeight - GEO.clientHeight }; // bottomGap = 0
const T0 = 1_000_000;

/** Feed samples in sequence; return the final { state, view }. */
function feed(initial, samples) {
  let state = initial;
  let view = null;
  for (const sample of samples) {
    const result = decide(state, sample);
    state = result.state;
    view = result.view;
  }
  return { state, view };
}

/** Prime a state the way attach() does: one repaint at `scrollTop` re-bases lastTop. */
function primed(scrollTop, now = T0) {
  return feed(initialState(), [{ ...GEO, scrollTop, now, userInput: false, kind: 'repaint' }]).state;
}

function scroll(state, scrollTop, now, userInput = true) {
  return decide(state, { ...GEO, scrollTop, now, userInput, kind: 'scroll' });
}

test('constants are exactly the documented values, frozen', () => {
  assert.deepEqual(CONSTANTS, {
    MIN_SCREENS: 2, INTENT_PX: 48, FAR_SCREENS: 1, END_ZONE_PX: 72,
    IDLE_HIDE_MS: 2500, GESTURE_WINDOW_MS: 1000, JUMP_SMOOTH_MAX_SCREENS: 3,
    JUMP_SETTLE_MS: 1500, TALL_CARD_SCREENS: 1, STEP_MARGIN_PX: 8, UNREAD_CAP: 99,
  });
  assert.ok(Object.isFrozen(CONSTANTS));
  // The STEPS_ENABLED switch is gone: Prev/Next are live now, gated by pickStep() rather
  // than by a build-time flag.
  assert.equal(nav.STEPS_ENABLED, undefined, 'the STEPS_ENABLED stub is gone');
});

test('content shorter than 2 screens never shows a control', () => {
  const short = { scrollTop: 300, scrollHeight: 1000, clientHeight: 619, now: T0, userInput: true, kind: 'scroll' };
  const { view } = feed(initialState(), [short]);
  assert.deepEqual(view, { pair: null, showLatest: false, latestLabel: '', nextAllowed: false });
});

test('a hidden scroller (clientHeight 0) shows nothing', () => {
  const { view } = feed(initialState(), [
    { scrollTop: 0, scrollHeight: 6619, clientHeight: 0, now: T0, userInput: true, kind: 'scroll' },
  ]);
  assert.equal(view.pair, null);
  assert.equal(view.showLatest, false);
});

test('at rest at the bottom nothing shows', () => {
  const { view } = feed(primed(REST_BOTTOM.scrollTop), [
    { ...GEO, scrollTop: REST_BOTTOM.scrollTop, now: T0 + 10, userInput: false, kind: 'repaint' },
  ]);
  assert.equal(view.pair, null);
});

test('47 px up does not show; 48 px up shows Top', () => {
  // Start mid-transcript so the travel is the only variable: bottomGap stays clear of END_ZONE_PX.
  const start = 3000;
  const at47 = scroll(primed(start), start - 47, T0 + 10);
  assert.equal(at47.view.pair, null, '47 px is below INTENT_PX');
  const at48 = scroll(primed(start), start - 48, T0 + 10);
  assert.equal(at48.view.pair, 'up', '48 px reaches INTENT_PX');
});

test('48 px up inside END_ZONE_PX of the bottom shows nothing; the same travel clear of it shows Top', () => {
  // 48 px of genuine reader travel, but it ends with only 48 px of bottomGap (< END_ZONE_PX): the last
  // line would sit under the cluster, so the up pair is suppressed (bottom-end case).
  const bottom = REST_BOTTOM.scrollTop; // 6000, bottomGap 0
  const nearBottom = scroll(primed(bottom), bottom - 48, T0 + 10);
  assert.equal(nearBottom.view.pair, null, 'bottomGap 48 < END_ZONE_PX hides Top');
  // The SAME 48 px of travel, starting clear of the end zone (bottomGap 96 -> 144), shows Top.
  const start = GEO.scrollHeight - GEO.clientHeight - 96; // bottomGap 96
  const clear = scroll(primed(start), start - 48, T0 + 10);
  assert.equal(clear.view.pair, 'up', 'bottomGap 144 >= END_ZONE_PX shows Top');
});

test('up near the top (scrollTop < END_ZONE_PX) shows nothing', () => {
  // 48 px of travel but only 50 px from the top of the scroller.
  const state = primed(98);
  const { view } = feed(state, [
    { ...GEO, scrollTop: 50, now: T0 + 10, userInput: true, kind: 'scroll' },
  ]);
  assert.equal(view.pair, null);
});

test('down travel shows the down pair away from the bottom', () => {
  const state = primed(2000);
  const { view } = feed(state, [{ ...GEO, scrollTop: 2048, now: T0 + 10, userInput: true, kind: 'scroll' }]);
  assert.equal(view.pair, 'down');
  assert.equal(view.latestLabel, '', 'a plain down pair lets the caller name Latest/Bottom');
});

test('within END_ZONE_PX of the bottom the down pair hides', () => {
  // travel 48 px down but only 40 px of bottomGap left.
  const state = primed(GEO.scrollHeight - GEO.clientHeight - 40 - 48);
  const { view } = feed(state, [
    { ...GEO, scrollTop: GEO.scrollHeight - GEO.clientHeight - 40, now: T0 + 10, userInput: true, kind: 'scroll' },
  ]);
  assert.equal(view.pair, null);
});

test('47 px the other way keeps the pair; 48 px flips it', () => {
  // Start high enough that the flipped down pair still has a full screen of bottomGap.
  const start = 4000;
  const shown = scroll(primed(start), start - 200, T0 + 10);
  assert.equal(shown.view.pair, 'up');
  const back47 = scroll(shown.state, start - 200 + 47, T0 + 20);
  assert.equal(back47.view.pair, 'up', 'a sub-INTENT move against the pair does not hide it');
  const flipped = scroll(back47.state, start - 200 + 48, T0 + 30);
  assert.equal(flipped.view.pair, 'down', '48 px the other way flips Top to Latest');
});

test('idle at 2,499 ms keeps the pair; at 2,500 ms it hides', () => {
  const start = REST_BOTTOM.scrollTop;
  const shown = scroll(primed(start), start - 200, T0);
  const at2499 = decide(shown.state, { ...GEO, scrollTop: start - 200, now: T0 + 2499, userInput: false, kind: 'idle' });
  assert.equal(at2499.view.pair, 'up', 'still inside the idle window');
  const at2500 = decide(shown.state, { ...GEO, scrollTop: start - 200, now: T0 + 2500, userInput: false, kind: 'idle' });
  assert.equal(at2500.view.pair, null, 'IDLE_HIDE_MS after the last scroll event the pair hides');
});

test('a repaint is not travel — it neither shows nor hides a pair', () => {
  const start = REST_BOTTOM.scrollTop;
  const shown = scroll(primed(start), start - 200, T0);
  assert.equal(shown.view.pair, 'up');
  // renderUnifiedTimeline restored the anchor and moved scrollTop by +89 px, then the observer fired.
  const afterRepaint = decide(shown.state, { ...GEO, scrollTop: start - 200 + 89, now: T0 + 20, userInput: false, kind: 'repaint' });
  assert.equal(afterRepaint.view.pair, 'up', 'the +89 px restore is not reader travel');
  // A repaint on a transcript with no pair never invents one, however far it moved.
  const none = decide(primed(start), { ...GEO, scrollTop: start - 500, now: T0 + 20, userInput: false, kind: 'repaint' });
  assert.equal(none.view.pair, null);
});

test('a scroll event with no gesture is not travel', () => {
  const start = REST_BOTTOM.scrollTop;
  const state = primed(start);
  const { view } = feed(state, [{ ...GEO, scrollTop: start - 800, now: T0 + 10, userInput: false, kind: 'scroll' }]);
  assert.equal(view.pair, null, 'an anchor restore / programmatic move is not reader intent');
});

test('unread while away keeps Latest visible and counted', () => {
  const state = primed(REST_BOTTOM.scrollTop);
  state.away = true;
  state.unread = 3;
  const { view } = decide(state, { ...GEO, scrollTop: 1000, now: T0 + 5000, userInput: false, kind: 'repaint' });
  assert.equal(view.showLatest, true);
  assert.equal(view.pair, 'down', 'Latest replaces Top while unread');
  assert.equal(view.latestLabel, '3 new');
  // A Latest that arrives with unread output and no reader travel rides alone — the
  // reducer used to name the down pair here, which made paint() show Next alongside it; Next is a travel
  // aid, so nextAllowed is now the separate flag paint() reads.
  assert.equal(view.nextAllowed, false, 'Latest alone, no Next, without reader travel');
});

test('unread with no reader travel shows Latest alone — Next is not allowed', () => {
  // With unread>0 and no travel the down pair is Latest's alone, and Next (a travel
  // aid) must not ride along. paint() reads view.nextAllowed, so the reducer is where this is pinned.
  const state = primed(REST_BOTTOM.scrollTop);
  state.away = true;
  state.unread = 4;
  const { view } = decide(state, { ...GEO, scrollTop: 1000, now: T0 + 5000, userInput: false, kind: 'repaint' });
  assert.equal(view.showLatest, true);
  assert.equal(view.nextAllowed, false, 'a Latest-only down pair does not allow Next');
});

test('reader travel down allows Next', () => {
  const start = 2000; // clear of both end zones (bottomGap ~3940)
  const { view } = scroll(primed(start), start + 60, T0 + 10);
  assert.equal(view.pair, 'down');
  assert.equal(view.nextAllowed, true, 'the reader’s own travel keeps Next');
});

test('after IDLE_HIDE_MS Next is gone while Latest still shows', () => {
  const start = 2000;
  const shown = scroll(primed(start), start + 60, T0); // travel down -> the down pair, Next allowed
  assert.equal(shown.view.nextAllowed, true);
  // Unread output arrives while the reader is away; the idle rule clears the travelled pair but
  // Latest must stay. Next follows the travel, so it is not allowed once the pair is idled out.
  shown.state.away = true;
  shown.state.unread = 2;
  const idled = decide(shown.state, {
    ...GEO, scrollTop: start + 60, now: T0 + CONSTANTS.IDLE_HIDE_MS, userInput: false, kind: 'idle',
  });
  assert.equal(idled.view.showLatest, true, 'Latest still shows while output is unread');
  assert.equal(idled.view.pair, 'down');
  assert.equal(idled.view.nextAllowed, false, 'the idle rule drops Next, never Latest');
});

// The earlier tests each called decide() ONCE per state, so they
// missed that the forced pair was written back into `s.pair`: the NEXT decide() read that 'down' back
// and re-allowed Next on any later repaint/idle tick ("Next still painted beside 1 new").
// These three call decide() repeatedly and inspect the persisted `state.pair` as well as the view.
test('unread with no travel keeps Latest alone across repeated decides (repaint, scroll, idle)', () => {
  let state = primed(REST_BOTTOM.scrollTop);
  state.away = true;
  state.unread = 3;
  const samples = [
    { ...GEO, scrollTop: 1000, now: T0 + 5000, userInput: false, kind: 'repaint' },
    { ...GEO, scrollTop: 1000, now: T0 + 6000, userInput: false, kind: 'scroll' },
    { ...GEO, scrollTop: 1000, now: T0 + 7000, userInput: false, kind: 'idle' },
  ];
  for (const sample of samples) {
    const result = decide(state, sample);
    state = result.state;
    assert.equal(result.view.showLatest, true, `showLatest stays true (${sample.kind})`);
    assert.equal(result.view.pair, 'down', `the VIEW still displays the down pair (${sample.kind})`);
    assert.equal(result.view.nextAllowed, false, `Next is never allowed without reader travel (${sample.kind})`);
    assert.equal(state.pair, null, `the reader's persisted pair is never forced to 'down' (${sample.kind})`);
  }
});

test('reader travel earns Next; the idle rule drops it and a later repaint does not revive it', () => {
  const start = 2000; // clear of both end zones (bottomGap ~4000)
  const travelled = scroll(primed(start), start + 60, T0);
  assert.equal(travelled.view.pair, 'down');
  assert.equal(travelled.view.nextAllowed, true, 'the reader’s own travel earns Next');

  // Unread arrives while the reader is away, then IDLE_HIDE_MS passes: the idle rule clears the reader's
  // pair, so Next is gone while Latest stays.
  travelled.state.unread = 2;
  travelled.state.away = true;
  const afterIdle = decide(travelled.state, {
    ...GEO, scrollTop: start + 60, now: T0 + CONSTANTS.IDLE_HIDE_MS, userInput: false, kind: 'idle',
  });
  assert.equal(afterIdle.view.showLatest, true, 'Latest still shows while output is unread');
  assert.equal(afterIdle.view.nextAllowed, false, 'the idle rule drops Next');

  // A later repaint with unread STILL must not resurrect Next (the forced pair was
  // persisted into s.pair and read back).
  const afterRepaint = decide(afterIdle.state, {
    ...GEO, scrollTop: start + 60, now: T0 + CONSTANTS.IDLE_HIDE_MS + 1000, userInput: false, kind: 'repaint',
  });
  assert.equal(afterRepaint.view.showLatest, true);
  assert.equal(afterRepaint.view.pair, 'down');
  assert.equal(afterRepaint.view.nextAllowed, false, 'a later repaint does not revive Next');
});

test('unread replaces a reader up pair; clearing the unread does not bring the up pair back', () => {
  const start = 4000; // clear of both end zones
  const up = scroll(primed(start), start - 60, T0);
  assert.equal(up.view.pair, 'up', 'reader travel up shows Top');
  assert.equal(up.state.pair, 'up', 'the reader up pair is persisted');

  // Unread arrives: the module displays the down pair and CLEARS the reader's up pair (at most one pair).
  up.state.unread = 3;
  up.state.away = true;
  const withUnread = decide(up.state, { ...GEO, scrollTop: start - 60, now: T0 + 1000, userInput: false, kind: 'repaint' });
  assert.equal(withUnread.view.pair, 'down', 'Latest replaces the up pair');
  assert.equal(withUnread.state.pair, null, 'the reader up pair is cleared, never persisted as down');

  // The unread clears at the bottom. The up pair must NOT reappear.
  const cleared = decide(withUnread.state, {
    ...GEO, scrollTop: REST_BOTTOM.scrollTop, now: T0 + 2000, userInput: false, kind: 'scroll',
  });
  assert.equal(cleared.view.showLatest, false, 'reaching the bottom clears the unread');
  assert.equal(cleared.view.pair, null, 'the up pair does not reappear once the unread clears');
});

test('the count caps at 99+', () => {
  const state = primed(REST_BOTTOM.scrollTop);
  state.away = true;
  state.unread = 250;
  const { view } = decide(state, { ...GEO, scrollTop: 1000, now: T0 + 5000, userInput: false, kind: 'repaint' });
  assert.equal(view.latestLabel, '99+');
});

test('scrollHeight growth with no new key reads New output', () => {
  const state = primed(REST_BOTTOM.scrollTop);
  state.away = true;
  state.newOutput = true;
  const { view } = decide(state, { ...GEO, scrollTop: 1000, now: T0 + 5000, userInput: false, kind: 'repaint' });
  assert.equal(view.showLatest, true);
  assert.equal(view.latestLabel, 'New output');
});

test('reaching the bottom clears the count', () => {
  const state = primed(REST_BOTTOM.scrollTop);
  state.away = true;
  state.unread = 4;
  state.newOutput = true;
  const { state: next, view } = decide(state, { ...GEO, scrollTop: REST_BOTTOM.scrollTop, now: T0 + 9000, userInput: false, kind: 'scroll' });
  assert.equal(view.showLatest, false);
  assert.equal(view.latestLabel, '');
  assert.equal(next.unread, 0);
  assert.equal(next.newOutput, false);
  assert.equal(next.away, false);
});

test('a session change resets to initialState() through the real reset', () => {
  const dirty = { ...initialState(), dir: 'up', travel: 400, pair: 'up', unread: 7, newOutput: true, away: true };
  const reset = applyContext(dirty, { session: 's1', mode: 'conversation' }, { session: 's2', mode: 'conversation' });
  assert.notEqual(reset, dirty, 'a new object, not the same state');
  assert.deepEqual(reset, initialState());
  assert.equal(reset.unread, 0);
  assert.equal(reset.pair, null);
  assert.equal(reset.away, false);
});

test('a timeline-mode change resets to initialState() too', () => {
  const dirty = { ...initialState(), pair: 'down', unread: 2, newOutput: true };
  const reset = applyContext(dirty, { session: 's1', mode: 'conversation' }, { session: 's1', mode: 'normal' });
  assert.deepEqual(reset, initialState());
  assert.equal(reset.unread, 0);
  assert.equal(reset.newOutput, false);
});

test('applyContext: no session or mode change keeps the state untouched', () => {
  const state = { ...initialState(), pair: 'up', unread: 5 };
  assert.equal(applyContext(state, { session: 's1', mode: 'normal' }, { session: 's1', mode: 'normal' }), state);
});

test('countNewKeys: keys appended after the anchor count, prepended ones never do', () => {
  const prev = new Set(['a', 'b', 'c']);
  // Appended after the anchor c.
  assert.deepEqual(countNewKeys(prev, 'c', ['a', 'b', 'c', 'd', 'e']).added, ['d', 'e']);
  // Prepended before the anchor b ("Load earlier messages"): x and y sit before b -> never counted.
  assert.deepEqual(countNewKeys(prev, 'b', ['x', 'y', 'a', 'b', 'c']).added, []);
  // The anchor itself never counts, and lastKey is the current trailing key.
  const { added, lastKey } = countNewKeys(prev, 'b', ['a', 'b', 'c']);
  assert.deepEqual(added, []);
  assert.equal(lastKey, 'c');
});

test('countNewKeys: a key duplicated on a row and its child counts once', () => {
  const prev = new Set(['a']);
  // annotateMobileMessageKeys stamps `d` on the row AND its `.msg-text` child.
  assert.deepEqual(countNewKeys(prev, 'a', ['a', 'd', 'd', 'd']).added, ['d']);
});

test('countNewKeys: an already-seen key never re-counts', () => {
  assert.deepEqual(countNewKeys(new Set(['a', 'b']), 'a', ['a', 'b', 'c']).added, ['c']);
});

test('countNewKeys: a removed anchor (missing) makes every unseen key count', () => {
  // The anchor row is gone: indexOf -> -1 -> startIdx 0, so any unseen key is counted.
  assert.deepEqual(countNewKeys(new Set(['a']), 'gone', ['a', 'b']).added, ['b']);
  // With nothing unseen, a removed anchor adds nothing.
  assert.deepEqual(countNewKeys(new Set(['a', 'b']), 'gone', ['a', 'b']).added, []);
  // An empty transcript has no last key.
  assert.deepEqual(countNewKeys(new Set(['a']), 'a', []), { added: [], lastKey: null });
});

test('at max scroll (bottomGap < END_ZONE_PX) nothing is shown', () => {
  const state = primed(REST_BOTTOM.scrollTop);
  state.pair = 'down';
  const { view } = decide(state, { ...GEO, scrollTop: REST_BOTTOM.scrollTop, now: T0 + 20, userInput: false, kind: 'scroll' });
  assert.equal(view.pair, null);
});

test('decide() is pure: it does not mutate the state or the sample it is given', () => {
  const state = primed(REST_BOTTOM.scrollTop);
  const snapshot = JSON.stringify(state);
  const sample = { ...GEO, scrollTop: 5000, now: T0 + 10, userInput: true, kind: 'scroll' };
  const sampleSnapshot = JSON.stringify(sample);
  decide(state, sample);
  assert.equal(JSON.stringify(state), snapshot);
  assert.equal(JSON.stringify(sample), sampleSnapshot);
});

// ------------------------------------------------------------------------------------------------
// pickStep() — the step boundary picker. Pure; synthetic geometry only.
// Content coordinates for a 619 px window: a prompt at the very top, one tall card (900..5100) and a
// trailing prompt below it. The tall card's edges give targets 892 (top) and 4481 (bottom).
// ------------------------------------------------------------------------------------------------
const STEP_GEO = [
  { top: 12, bottom: 60, kind: 'prompt' },
  { top: 900, bottom: 5100, kind: 'tall' },
  { top: 5500, bottom: 5540, kind: 'prompt' },
];

test('pickStep() returns null for an empty boundary list', () => {
  assert.equal(pickStep([], 1234, 619, 'prev'), null);
  assert.equal(pickStep([], 1234, 619, 'next'), null);
  assert.equal(pickStep(null, 0, 619, 'next'), null);
});

test('pickStep() picks the nearest boundary above (prev) and below (next)', () => {
  // Above the tall card: Prev reaches the prompt above, Next stops at the card's TOP edge.
  assert.equal(pickStep(STEP_GEO, 500, 619, 'prev'), 4);       // 12 - 8
  assert.equal(pickStep(STEP_GEO, 500, 619, 'next'), 892);     // 900 - 8
  // Below the card: Next reaches the trailing prompt, Prev stops at the card's BOTTOM edge.
  assert.equal(pickStep(STEP_GEO, 5400, 619, 'next'), 5492);   // 5500 - 8
  assert.equal(pickStep(STEP_GEO, 5400, 619, 'prev'), 4481);   // 5100 - 619
});

test('pickStep() honours the 8 px dead band on both sides', () => {
  const one = [{ top: 1000, bottom: 1000, kind: 'prompt' }]; // a single target at 992
  assert.equal(pickStep(one, 992, 619, 'next'), null, 'sitting on the target is not a forward step');
  assert.equal(pickStep(one, 983, 619, 'next'), 992, '9 px before the target is a forward step');
  assert.equal(pickStep(one, 984, 619, 'next'), null, 'exactly 8 px before is inside the dead band');
  assert.equal(pickStep(one, 1000, 619, 'prev'), null, 'exactly 8 px after is inside the dead band');
  assert.equal(pickStep(one, 1001, 619, 'prev'), 992, '9 px after the target is a backward step');
});

test("pickStep() orders a tall card's top edge before its bottom edge", () => {
  const tall = [{ top: 500, bottom: 3000, kind: 'tall' }]; // targets 492 (top) and 2381 (bottom)
  // From above the card, Next lands on the card's TOP…
  assert.equal(pickStep(tall, 100, 619, 'next'), 492);
  // …and from inside it, on the card's BOTTOM (the card's end at the viewport bottom).
  assert.equal(pickStep(tall, 1500, 619, 'next'), 2381);
  // From inside the card, Prev lands on the card's TOP first, not on anything above it.
  assert.equal(pickStep(tall, 1500, 619, 'prev'), 492);
  // A second Prev from the top edge finds nothing: the top edge is the boundary we are sitting on.
  assert.equal(pickStep(tall, 492, 619, 'prev'), null);
});

test('document mode has no prompts, so only tall-row boundaries are picked', () => {
  // Document mode passes the tall rows alone.
  const tallOnly = [{ top: 500, bottom: 3000, kind: 'tall' }, { top: 4000, bottom: 9000, kind: 'tall' }];
  assert.equal(pickStep(tallOnly, 1500, 619, 'prev'), 492);
  assert.equal(pickStep(tallOnly, 1500, 619, 'next'), 2381, 'the FIRST card bottom, not the next card top');
  assert.equal(pickStep(tallOnly, 3500, 619, 'next'), 3992);  // 4000 - 8
});

test('pickStep() clamps every target at 0 (never above the content)', () => {
  // A row top at 4 gives a top target of -4, which clamps to 0.
  assert.equal(pickStep([{ top: 4, bottom: 2000, kind: 'tall' }], 500, 619, 'prev'), 0);
  // A tall row SHORTER than the window: bottom − clientHeight is negative and clamps to 0 as well.
  assert.equal(pickStep([{ top: 100, bottom: 300, kind: 'tall' }], 50, 619, 'prev'), 0);
});

test('pickStep() is pure — it does not mutate the boundaries it is given', () => {
  const boundaries = JSON.parse(JSON.stringify(STEP_GEO));
  const snapshot = JSON.stringify(boundaries);
  pickStep(boundaries, 500, 619, 'next');
  assert.equal(JSON.stringify(boundaries), snapshot);
});

test('registration: the shell loads, precaches and watches scroll-nav.js', () => {
  const html = read('public/m/index.html');
  const sw = read('public/m/sw.js');
  const init12 = read('server/init/12.js');
  const css = read('lint/mobile-css-floor.config.json');

  assert.match(html, /<script src="\/m\/scroll-nav\.js\?v=__CTM_MOBILE_ASSET__"><\/script>/);
  // Loaded AFTER active-row-reveal.js.
  assert.ok(html.indexOf('/m/active-row-reveal.js') < html.indexOf('/m/scroll-nav.js'));
  assert.match(sw, /'\/m\/scroll-nav\.js\?v=__CTM_MOBILE_ASSET__'/);
  assert.match(init12, /'packages\/ctm\/public\/m\/scroll-nav\.js'/);
  assert.ok(JSON.parse(css).interactiveSelectors.includes('.scroll-nav-btn'));
});

test('registration: app.js is untouched by this module (frozen file)', () => {
  const app = read('public/m/app.js');
  // Read the ceiling from the freeze ledger and count lines the way wc -l does: a trailing
  // newline is not an extra line.
  const ceiling = JSON.parse(read('lint/file-size-freeze.json')).files['public/m/app.js'];
  assert.ok(Number.isInteger(ceiling), 'lint/file-size-freeze.json carries the app.js ceiling');
  const lines = app.endsWith('\n') ? app.split('\n').length - 1 : app.split('\n').length;
  assert.ok(lines <= ceiling, `public/m/app.js stays within its freeze (${lines} > ${ceiling})`);
  assert.doesNotMatch(app, /CTMScrollNav/);
});

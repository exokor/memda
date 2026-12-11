'use strict';

// @test-inputs: ../public/js/core/phone-prompt.js ../public/m/prompt-card.js ../public/m/prompt-card-geometry.js ../public/m/prompt-card-feedback.js ../public/m/prompt-card-triggers.js ../public/m/app.js ../public/m/index.html ../public/m/outbox-persistence.js ../public/m/delivery-status-copy.js ../lib/session-geometry-borrow.js

// The ONE trigger decision
// (`PhonePrompt.openDecision`) and the trigger state machine (`window.CTMPromptCardTriggers`),
// together with the `‹ Back` / onCardHide pair that shares them.
// Split verbatim out of tests/phone-prompt.test.js: that file had reached 1554 lines
// against the 1500-line cap, so this material lives here rather than the ratchet being raised.
//
// Tier: unit. Everything here is a pure function, the model, or the hand-written DOM double in
// tests/helpers/mr-dom-shim.js — no port, no process, no browser. The 390x844 render proof is
// scenarios/mobile-screen-sheet.spec.js (Playwright).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installDocument } = require('./helpers/mr-dom-shim');

// The card reads `document` at load; installing the double first keeps module load and configure() in
// agreement (configure({ document }) would work either way).
installDocument();
const Model = require('../public/js/core/phone-prompt.js');
const Card = require('../public/m/prompt-card.js');
// The shared refusal registry the card reads through `window.CTMRemoteOutcomeCodes` — the arbiter of
// which Close refusals are real.
const OutcomeCodes = require('../public/js/core/remote-outcome-codes.js');

const CTM_DIR = path.join(__dirname, '..');

// ── synthetic frames + an injected clock ────────────────────────────────────────────────────────
// The styled frame carries the server's class (`interactive.screenClass`) and the
// scaffold's own weak validator, exactly as `buildScreenWire` ships them.
function screenOf(overrides = {}) {
  const fingerprint = overrides.fingerprint || 'fp-A';
  return {
    fingerprint,
    validator: overrides.validator !== undefined ? overrides.validator : `v-${fingerprint}`,
    interactive: { screenClass: overrides.screenClass || 'screen', ...(overrides.interactive || { active: true, reason: 'composer_absent' }) },
    modes: { mouse: { encoding: overrides.encoding || 'sgr' } },
    appCursor: false,
    bracketedPaste: false,
    lines: overrides.lines || [[['one', 0, null, null]]],
    cursor: overrides.cursor || { x: 0, y: 0, visible: true },
    prompt: overrides.prompt || null,
    links: overrides.links || [],
    rows: overrides.rows || 1,
    cols: overrides.cols || 80,
  };
}

function frameOf(overrides = {}) {
  return { id: overrides.id || 'sess-1', seq: overrides.seq || 1, screen: screenOf(overrides) };
}

function mountCard(options = {}) {
  Card.reset();
  const clock = { ms: 0 };
  const mount = document.createElement('div');
  const sent = [];
  const ws = [];
  const status = [];
  // A fake timer: the card arms its Close settle timer through this seam, so the test advances
  // time deliberately instead of sleeping. `advance(ms)` moves the clock and fires everything due.
  const timers = new Map();
  let timerId = 0;
  const setTimer = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, at: clock.ms + Number(ms || 0) }); return id; };
  const clearTimer = (id) => { timers.delete(id); };
  Card.configure({
    document,
    mount,
    deps: {
      now: () => clock.ms,
      setTimer,
      clearTimer,
      sendWs: (payload) => { ws.push(payload); },
      enqueue: (type, body, opts) => { sent.push({ type, body, opts }); return { id: `e${sent.length}` }; },
      getSessionTitle: () => 'lane 1',
      getMachine: () => 'box-beta',
      onStatus: (text, kind) => { status.push({ text, kind }); },
      // The app's hide hook. `configure` MERGES deps and `reset` does not clear
      // them, so pin it every mount (undefined unless this mount passes one) — never inherit a peer's.
      onCardHide: options.onCardHide,
      // The phone's own column count. The DOM double has no layout, so a test that
      // wants a borrow injects one; undefined means the real measurement path, which reports no width
      // here and therefore never borrows. Pinned per mount for the same reason as `onCardHide`.
      measurePhoneCols: options.measurePhoneCols,
    },
  });
  const advance = (ms) => {
    clock.ms += Number(ms || 0);
    for (const [id, timer] of [...timers]) {
      if (timer.at <= clock.ms) { timers.delete(id); timer.fn(); }
    }
  };
  const pendingTimers = () => timers.size;
  if (options.open !== false) Card.open('sess-1', { reason: 'manual' });
  return { clock, mount, sent, ws, status, advance, pendingTimers };
}

// ── The ONE trigger decision and the trigger state machine ─────────────────────────────────
const Triggers = require('../public/m/prompt-card-triggers.js');

test('index.html loads the trigger machine after the card and before app.js; the shell lists name it', () => {
  const html = fs.readFileSync(path.join(CTM_DIR, 'public/m/index.html'), 'utf8');
  const card = html.indexOf('<script src="/m/prompt-card.js');
  const triggers = html.indexOf('<script src="/m/prompt-card-triggers.js');
  const app = html.indexOf('<script src="/m/app.js');
  assert.ok(card > 0 && triggers > 0 && app > 0, 'all three script tags are present');
  assert.ok(card < triggers, 'the card loads before its trigger machine');
  assert.ok(triggers < app, 'the trigger machine loads before app.js');

  const init = fs.readFileSync(path.join(CTM_DIR, 'server/init/12.js'), 'utf8');
  assert.match(init, /'packages\/ctm\/public\/m\/prompt-card-triggers\.js'/);
  const sw = fs.readFileSync(path.join(CTM_DIR, 'public/m/sw.js'), 'utf8');
  assert.match(sw, /'\/m\/prompt-card-triggers\.js\?v=__CTM_MOBILE_ASSET__'/);
});

// The pure decision — a plain-text send never opens the card.
test('PhonePrompt.openDecision opens only for a phone slash send or a refusal', () => {
  assert.equal(Model.SLASH_AUTO_OPEN_WINDOW_MS, 120000);
  // No slash send, no refusal, screen inactive -> nothing.
  assert.equal(Model.openDecision({ nowMs: 1000, slashSentAt: 0, interactiveActive: false, cardOpen: false }), 'none');
  // A plain-text send arms nothing (the trigger refuses to even record it — see the next test).
  assert.equal(Model.openDecision({ nowMs: 1000, slashSentAt: 0, interactiveActive: false, cardOpen: false, refusalCode: '' }), 'none');
  // Inside the window -> open, once.
  assert.equal(Model.openDecision({ nowMs: 1000, slashSentAt: 900, interactiveActive: false, cardOpen: false }), 'open');
  // Already opened for this exact send -> never again, and never a banner either.
  assert.equal(Model.openDecision({ nowMs: 1000, slashSentAt: 900, lastAutoOpenedFor: 900, interactiveActive: true, cardOpen: false }), 'none');
  // Outside the window -> the interactive verdict decides (banner / none).
  assert.equal(Model.openDecision({ nowMs: 130001, slashSentAt: 900, interactiveActive: true, cardOpen: false }), 'banner');
  assert.equal(Model.openDecision({ nowMs: 130001, slashSentAt: 900, interactiveActive: false, cardOpen: false }), 'none');
  // At exactly the window edge it is still inside.
  assert.equal(Model.openDecision({ nowMs: 900 + 120000, slashSentAt: 900, interactiveActive: false, cardOpen: false }), 'open');
  // The two refused-send codes open the card; nothing else does.
  for (const code of ['session_waiting_for_approval', 'screen_changed']) {
    assert.equal(Model.openDecision({ nowMs: 5, interactiveActive: false, cardOpen: false, refusalCode: code }), 'open');
  }
  assert.equal(Model.openDecision({ nowMs: 5, interactiveActive: false, cardOpen: false, refusalCode: 'session_busy' }), 'none');
  // An open card is the owner's: no decision ever touches it.
  assert.equal(Model.openDecision({ nowMs: 1000, slashSentAt: 900, interactiveActive: true, cardOpen: true }), 'none');
  assert.equal(Model.openDecision({ nowMs: 5, interactiveActive: false, cardOpen: true, refusalCode: 'screen_changed' }), 'none');
});

function mountTriggers(overrides = {}) {
  const instance = Triggers.createTriggers();
  const clock = { ms: 10_000 };
  const calls = { opened: [], refreshes: [] };
  const timers = [];
  const banner = document.createElement('div');
  banner.hidden = true;
  instance.configure({
    deps: {
      model: Model,
      now: () => clock.ms,
      document,
      bannerElement: () => banner,
      openCard: (id, opts) => { calls.opened.push({ id, opts }); },
      isCardOpen: overrides.isCardOpen || (() => false),
      getActiveDetailSessionId: overrides.getActiveDetailSessionId || (() => 'sess-1'),
      // The app's own re-subscribe seam + a fake clock, so the slash window's expiry
      // is DRIVEN by the test (never by sleeping, anywhere).
      resubscribeTail: (id) => { calls.refreshes.push(String(id)); },
      setTimeout: (fn, ms) => { const timer = { fn, at: clock.ms + Number(ms || 0), cleared: false, fired: false }; timers.push(timer); return timer; },
      clearTimeout: (timer) => { if (timer) timer.cleared = true; },
    },
  });
  function advance(ms) {
    clock.ms += Number(ms) || 0;
    for (const timer of timers.slice()) {
      if (timer.cleared || timer.fired || timer.at > clock.ms) continue;
      timer.fired = true;
      timer.fn();
    }
  }
  return { instance, clock, calls, banner, timers, advance };
}

test('the trigger arms only on a slash send and opens once, on the first screen frame', () => {
  const { instance, clock, calls, banner } = mountTriggers();
  // A plain-text send never arms the window (the exact server-side test: text.trimStart().startsWith('/')).
  assert.equal(instance.noteSlashSend('sess-1', 'please fix the build'), false);
  assert.equal(instance.onTailFrame(frameOf()), 'banner', 'a plain send never OPENS the card (a banner is not an open)');
  assert.equal(calls.opened.length, 0);
  // A slash send arms it; the first frame that CARRIES a screen opens it.
  assert.equal(instance.noteSlashSend('sess-1', '/status'), true);
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 1 }), 'none', 'a frame with no screen decides nothing');
  assert.equal(instance.onTailFrame(frameOf({ seq: 2 })), 'open');
  // The open carries the REAL command text, so the card's first paint can name it.
  assert.deepEqual(calls.opened, [{ id: 'sess-1', opts: { reason: 'slash-send', command: '/status' } }]);
  assert.equal(banner.hidden, true, 'the banner is cleared when the card opens');
  // A second frame in the same window never opens again.
  assert.equal(instance.onTailFrame(frameOf({ seq: 3 })), 'none');
  assert.equal(calls.opened.length, 1);
  // A fresh send arms a fresh window.
  clock.ms += 1000;
  assert.equal(instance.noteSlashSend('sess-1', '  /model'), true, 'the leading whitespace is skipped');
  assert.equal(instance.onTailFrame(frameOf({ seq: 4 })), 'open');
  assert.equal(calls.opened.length, 2);
});

test('a closed card is never re-opened by the same send inside its window', () => {
  const { instance, banner } = mountTriggers();
  instance.noteSlashSend('sess-1', '/status');
  assert.equal(instance.onTailFrame(frameOf({ seq: 1 })), 'open');
  instance.onCardClose();
  assert.equal(instance.onTailFrame(frameOf({ seq: 2 })), 'none', 'the window is spent for this send');
  assert.equal(banner.hidden, true, 'and it does not even degrade to a banner');
});

test('a screen the phone did not trigger is a banner, never an auto-open', () => {
  const { instance, banner, calls } = mountTriggers();
  const decision = instance.onTailFrame(frameOf({ seq: 1, interactive: { active: true, reason: 'composer_absent' } }));
  assert.equal(decision, 'banner');
  assert.equal(calls.opened.length, 0, 'nothing is auto-opened');
  assert.equal(instance.isBannerVisible('sess-1'), true);
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.sessionId, 'sess-1');
  // The verdict turning false takes the banner away.
  assert.equal(instance.onTailFrame(frameOf({ seq: 2, interactive: { active: false, reason: null } })), 'none');
  assert.equal(banner.hidden, true);
});

test('showTerminal opens the card for any session, whatever the screen says', () => {
  const { instance, calls, banner } = mountTriggers();
  banner.hidden = false; // a banner is up; showTerminal must clear it
  assert.equal(instance.showTerminal('sess-plain'), true);
  assert.deepEqual(calls.opened, [{ id: 'sess-plain', opts: { reason: 'manual' } }]);
  assert.equal(banner.hidden, true);
  assert.equal(instance.showTerminal(''), false, 'no session, nothing to open');
});

test('the two refusals open the card, and the waiting-for-approval copy carries an action', () => {
  const { instance, calls } = mountTriggers();
  assert.equal(instance.noteRefusal('sess-1', 'session_waiting_for_approval'), 'open');
  assert.deepEqual(calls.opened, [{ id: 'sess-1', opts: { reason: 'refusal' } }]);
  // Both auto-open codes are exercised on the session the detail view shows
  // (`sess-1`, mountTriggers' default) — a refusal for any other session is the no-op its own test pins.
  assert.equal(instance.noteRefusal('sess-1', 'screen_changed'), 'open');
  assert.equal(instance.noteRefusal('sess-3', 'session_busy'), 'none');
  assert.equal(calls.opened.length, 2);
  assert.equal(instance.composerActionFor('session_busy', 'sess-1'), null);
  const action = instance.composerActionFor('session_waiting_for_approval', 'sess-1');
  assert.equal(action.label, 'Open terminal');
  action.run();
  assert.deepEqual(calls.opened[calls.opened.length - 1], { id: 'sess-1', opts: { reason: 'manual' } });
});

// The refusal auto-open is gated on the session the detail view is SHOWING. The
// outbox failure names the session whose send was refused, which can be a session the owner has since
// left: opening the card for it would render a card whose frames app.js never routes, and `open()`
// would drop the live tail of the session still on screen. Any other session is a no-op.
test('a refusal auto-opens only for the session the detail view is showing', () => {
  const { instance, calls, banner } = mountTriggers({ getActiveDetailSessionId: () => 'sess-live' });
  banner.hidden = false; // a banner is up; an off-screen refusal must leave it exactly as it found it
  for (const code of ['session_waiting_for_approval', 'screen_changed']) {
    assert.equal(instance.noteRefusal('sess-other', code), 'none', `${code} for another session never opens the card`);
  }
  assert.equal(instance.noteRefusal('', 'session_waiting_for_approval'), 'none', 'no session, nothing to open');
  assert.equal(calls.opened.length, 0);
  assert.equal(banner.hidden, false, 'the banner survives an off-screen refusal');
  // The session on screen still opens, with the refusal reason.
  assert.equal(instance.noteRefusal('sess-live', 'session_waiting_for_approval'), 'open');
  assert.deepEqual(calls.opened, [{ id: 'sess-live', opts: { reason: 'refusal' } }]);
  // With no `getActiveDetailSessionId` seam at all, nothing is "active": the refusal is inert.
  const bare = mountTriggers();
  bare.instance.configure({ deps: { getActiveDetailSessionId: undefined } });
  assert.equal(bare.instance.noteRefusal('sess-1', 'session_waiting_for_approval'), 'none');
  assert.equal(bare.calls.opened.length, 0);
});

// The opt-in is bounded by the slash window. Outside it the detail view
// costs no headless screen read and every frame stays byte-identical to the earlier one.
test('the trigger opts the detail session into styled screens ONLY inside an armed slash window', () => {
  const { instance } = mountTriggers({ getActiveDetailSessionId: () => 'sess-live' });
  assert.equal(instance.wantsScreen('sess-live'), false, 'no window armed -> no opt-in');
  assert.equal(instance.wantsScreen('other'), false);
  assert.equal(instance.wantsScreen(''), false);
  instance.noteSlashSend('sess-live', '/status');
  assert.equal(instance.wantsScreen('sess-live'), true, 'the armed window opts the detail session in');
  assert.equal(instance.wantsScreen('other'), false, 'a session the detail view is not showing never opts in');
  assert.equal(instance.wantsScreen(''), false);
});

// The window closes on its own, and closing it must DROP the opt-in — through
// the app's own re-subscribe path (app.js resubscribeTerminalTail), never by a private ws send.
test('the window expiry re-subscribes the detail tail so the opt-in is dropped', () => {
  const { instance, calls, advance } = mountTriggers();
  assert.equal(instance.noteSlashSend('sess-1', '/status'), true);
  assert.deepEqual(calls.refreshes, ['sess-1'], 'arming re-subscribed the detail tail with `screen`');
  assert.equal(instance.wantsScreen('sess-1'), true);
  advance(120001);
  assert.equal(instance.wantsScreen('sess-1'), false, 'the window has closed');
  assert.deepEqual(calls.refreshes, ['sess-1', 'sess-1'], 'the drop re-subscribed without `screen`');
});

test('an auto-open spends the window, and its timer sends no later drop frame', () => {
  const { instance, calls, advance } = mountTriggers();
  instance.noteSlashSend('sess-1', '/status');
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 1, interactive: { active: true, reason: 'composer_absent' } }), 'open');
  assert.equal(calls.opened.length, 1);
  advance(300000);
  assert.deepEqual(calls.refreshes, ['sess-1'], 'the spent window\'s timer was cleared when the card opened');
  assert.equal(instance.wantsScreen('sess-1'), false, 'the spent window is not armed again');
});

// The banner is driven by the plain frame's cheap top-level bit, with no
// `screen` field at all — so a phone that never opted in still sees the one bit.
test('the banner reads the plain frame\'s top-level `interactive` bit, with no screen', () => {
  const { instance, banner, calls } = mountTriggers();
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 1, interactive: { active: true, reason: 'composer_absent' } }), 'banner');
  assert.equal(calls.opened.length, 0, 'never an auto-open');
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.sessionId, 'sess-1');
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 2 }), 'none', 'a frame with neither verdict decides nothing');
  assert.equal(banner.hidden, true, 'absence means NOT interactive, so the banner clears');
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 3, interactive: { active: false, reason: null } }), 'none');
  assert.equal(banner.hidden, true, 'the verdict turning false takes the banner away');
});

// `noteRefusal` is called for EVERY outbox failure, so it must act only
// for the model's two auto-open codes.
test('noteRefusal is a no-op for every code but the two auto-open ones', () => {
  const { instance, banner, calls } = mountTriggers();
  assert.equal(Model.isRefusalAutoOpen('session_waiting_for_approval'), true);
  assert.equal(Model.isRefusalAutoOpen('screen_changed'), true);
  assert.equal(Model.isRefusalAutoOpen('session_busy'), false);
  assert.equal(Model.isRefusalAutoOpen('composer_empty'), false);
  assert.equal(Model.isRefusalAutoOpen(''), false);
  banner.hidden = false; // a banner is up; an unrelated failure must not take it away
  for (const code of ['session_busy', 'composer_empty', 'choice_stale']) {
    assert.equal(instance.noteRefusal('sess-1', code), 'none', `${code} is not an auto-open code`);
  }
  assert.equal(calls.opened.length, 0);
  assert.equal(banner.hidden, false, 'the banner survives an unrelated outbox failure');
  assert.equal(instance.noteRefusal('sess-1', 'session_waiting_for_approval'), 'open');
  assert.deepEqual(calls.opened, [{ id: 'sess-1', opts: { reason: 'refusal' } }]);
});

test('renderComposerAction draws the one inline action with textContent only', () => {
  const { instance } = mountTriggers();
  const statusEl = document.createElement('div');
  instance.renderComposerAction(statusEl, { label: 'Open terminal', run: () => {} });
  assert.equal(statusEl.children.length, 1);
  assert.equal(statusEl.children[0].textContent, 'Open terminal');
  assert.equal(statusEl.children[0].className, 'composer-status-action');
  instance.renderComposerAction(statusEl, null);
  assert.equal(statusEl.children.length, 0, 'a null action leaves the status line bare');
});

// The approval banner's tap-time request id, and the shared option row's preventDefault.
test('the approval banner resolves the request id at TAP time', () => {
  const source = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.js'), 'utf8');
  assert.match(
    source,
    /onAnswer: \(decision\) => sendApprovalResponse\(decision, \{ approvalId: String\(cardWait\(state\.activeSession\)\?\.approval\?\.requestId \|\| ''\)\.trim\(\) \}\)/,
    'the request id comes from cardWait(state.activeSession) when the tap happens',
  );
});

test('the shared option row preventDefaults before onAnswer', () => {
  const source = fs.readFileSync(path.join(CTM_DIR, 'public/m/prompt-card.js'), 'utf8');
  assert.match(
    source,
    /node\.addEventListener\('click', \(event\) => \{ event\?\.preventDefault\?\.\(\); onAnswer\(option\.id\); \}\)/,
    'the one shared row handler calls preventDefault first',
  );
});

// ── `‹ Back` and the onCardHide hand-off. The third Close state — a settled "closed" Close hides the
// card, while "stepped back" (one Esc moved to a parent menu) and "still open" keep it up — is asserted
// on the Close tests in tests/phone-prompt.test.js. ──────────────────────────────────────────────
test('`‹ Back` is one named, non-keybar header control that hides the card and sends no key', () => {
  const { mount, sent, ws } = mountCard();
  const root = mount.children[0];
  const back = root.querySelectorAll('.prompt-back');
  assert.equal(back.length, 1, 'exactly ONE `‹ Back`');
  assert.equal(back[0].getAttribute('aria-label'), 'Back to the conversation');
  assert.equal(root.querySelector('.prompt-keybar').querySelectorAll('.prompt-back').length, 0, 'never in the key bar');
  back[0].click();
  assert.equal(Card.isOpen(), false);
  assert.equal(root.hidden, true);
  assert.equal(sent.length, 0, '`‹ Back` queues no envelope');
  assert.deepEqual(ws.map((m) => m.type), ['subscribe-terminal-tail', 'unsubscribe-terminal-tail'], 'no key reaches the socket');
});

test('hiding calls the app\'s onCardHide and sends no card unsubscribe; with no wiring the fallback stands', () => {
  const hidden = [];
  const wired = mountCard({ onCardHide: (id) => hidden.push(id) });
  Card.dismiss();
  assert.deepEqual(hidden, ['sess-1']);
  assert.deepEqual(wired.ws.map((m) => m.type), ['subscribe-terminal-tail'], 'the app owns the detail subscription');
  const bare = mountCard();
  Card.dismiss();
  assert.deepEqual(bare.ws[1], { type: 'unsubscribe-terminal-tail', sessionId: 'sess-1' }, 'no app wiring: unchanged fallback');
});

// ── The trigger states
// that are about the TRIGGER rather than the card's own guards, plus the banner rules, plus the
// "older frame" cases that ride on the helpers here. The remaining trigger rows and the
// Close settle tests live in tests/phone-prompt.test.js, which is at the 1500-line cap.
function bodyOf() {
  const dom = Card.__dom();
  const body = !dom.stateText.hidden ? { kind: 'text', text: String(dom.stateText.textContent || '') }
    : !dom.options.hidden ? { kind: 'rows', text: String(dom.options.textContent || '') }
      : !dom.pane.hidden ? { kind: 'pane', text: String(dom.grid.textContent || '') } : { kind: 'none', text: '' };
  assert.notEqual(body.kind, 'none', 'exactly one body block is visible');
  assert.notEqual(body.text.trim(), '', 'the visible body is never blank');
  return body;
}

test('opened before any screen frame, the body is "Reading the terminal…"', () => {
  mountCard();
  assert.deepEqual(bodyOf(), { kind: 'text', text: Card.COPY.reading });
});

test('a ready composer says "Back at the prompt. Nothing to answer."', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'ready', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.deepEqual(bodyOf(), { kind: 'text', text: Card.COPY.ready });
  assert.equal(Card.__dom().options.hidden, true, 'no rows and no pane for a ready composer');
});

test('a hand-opened card stays when the screen returns to ready, showing the ready body', () => {
  mountCard(); // reason 'manual'
  Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' } }));
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'ready', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.isOpen(), true, 'a card the owner opened by hand is never auto-hidden');
  assert.deepEqual(bodyOf(), { kind: 'text', text: Card.COPY.ready });
});

test('a slash-window card hides itself when the session returns to ready', () => {
  mountCard({ open: false });
  Card.open('sess-1', { reason: 'slash-send' });
  Card.onTailFrame(frameOf({ seq: 1, validator: 'prompt:ccc', interactive: { active: true, reason: 'blocking_prompt', screenClass: 'prompt' }, prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
  assert.equal(Card.isOpen(), true, 'the slash-opened card is up');
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'ready', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.isOpen(), false, 'it hides itself once the session reaches ready');
});

test('switching sessions while open is state 1 for the new session', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' } }));
  Card.open('sess-2', { reason: 'manual' });
  assert.equal(Card.__state().screen, null);
  assert.equal(Card.__state().baselineValidator, '', 'no validator is carried across the switch');
  assert.deepEqual(bodyOf(), { kind: 'text', text: Card.COPY.reading });
});

// ABSENCE of evidence is not interactivity — the top-level `interactive` key ships ONLY
// while the screen is active, so a bare frame now CLEARS the banner instead of leaving it stale.
test('a frame carrying neither `screen` nor top-level `interactive` is NOT interactive — the banner clears', () => {
  const { instance, banner } = mountTriggers();
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 1, interactive: { active: true, reason: 'composer_absent' } }), 'banner');
  assert.equal(banner.hidden, false);
  assert.equal(instance.isBannerVisible('sess-1'), true);
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 2 }), 'none', 'no bit and no screen: no evidence of interactivity');
  assert.equal(banner.hidden, true, 'so the banner it raised goes away');
  assert.equal(instance.isBannerVisible('sess-1'), false);
});

// A `working` frame is never evidence of an interactive screen — no banner, and the
// 120 s slash window is not spent on it (a card must not pop over a turn the owner just started).
test('a `working` frame shows no banner and never spends the slash window', () => {
  const { instance, banner, calls } = mountTriggers();
  assert.equal(instance.noteSlashSend('sess-1', '/status'), true);
  assert.equal(
    instance.onTailFrame(frameOf({ seq: 1, validator: 'working', interactive: { active: false, reason: 'working', screenClass: 'working' } })),
    'none',
  );
  assert.equal(banner.hidden, true);
  assert.equal(calls.opened.length, 0, 'auto-open skips a working turn');
  // Defensive: even a styled frame that claimed `active` while its class is `working` raises nothing —
  // the class is the one authority, read inside PhonePrompt.openDecision.
  assert.equal(
    instance.onTailFrame(frameOf({ seq: 2, validator: 'working', interactive: { active: true, reason: 'composer_absent', screenClass: 'working' } })),
    'none',
  );
  assert.equal(banner.hidden, true);
  assert.equal(calls.opened.length, 0, 'never an auto-open on a working turn');
  // The window is still armed, so the next non-working frame opens the card once.
  assert.equal(
    instance.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-B', validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' } })),
    'open',
  );
  // The open carries the REAL command text, so the card's first paint can name it.
  assert.deepEqual(calls.opened, [{ id: 'sess-1', opts: { reason: 'slash-send', command: '/status' } }]);
});

// ── The "older frame" cases (moved here: tests/phone-prompt.test.js is at
// the 1500-line cap, and both cases ride on the helpers this file already owns). ────────────────────
// A relay reconnect keeps the last body and rides "Reconnecting…" beside it; the guarded
// keys stay inert until a FRESH frame arrives, and nothing is sent meanwhile.
function guardedKeys() {
  return Card.__dom().keybar.querySelectorAll('.prompt-key').filter((node) => node.dataset && node.dataset.screenKey);
}

test('a relay reconnect keeps the last body, adds "Reconnecting…", disables the guards', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' }, lines: [[['last body', 0, null, null]]] }));
  Card.onRelayState('down');
  const dom = Card.__dom();
  assert.equal(dom.reconnect.hidden, false, '"Reconnecting…" rides with the body, never alone');
  assert.equal(dom.reconnect.textContent, Card.COPY.reconnecting);
  assert.deepEqual(bodyOf(), { kind: 'pane', text: 'last body' }, 'the last body is KEPT');
  for (const key of guardedKeys()) assert.equal(key.disabled, true, 'guarded keys wait for a fresh frame');
  assert.equal(dom.input.disabled, true);
  const before = sent.length;
  assert.equal(Card.sendKey('down'), null, 'and nothing is sent');
  assert.equal(Card.sendText(true), null);
  assert.equal(sent.length, before);
  // A fresh frame clears it and re-enables everything.
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' } }));
  assert.equal(dom.reconnect.hidden, true);
  assert.ok(Card.sendKey('down'));
});

// The "older frame" case the old suite skipped. There is no reorder buffer — a frame with a lower
// `seq` is taken as received — but the body still comes from whatever screen is in hand, so the card is
// never left blank.
test('(older frame): a frame older than the latest still paints a non-blank body', () => {
  mountCard();
  // The newest frame: the terminal is at its prompt, so the body is the ready sentence.
  Card.onTailFrame(frameOf({ seq: 9, fingerprint: 'fp-B', validator: 'ready', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.__dom().stateText.textContent, Card.COPY.ready);
  // An OLDER frame (a lower seq) arrives late.
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-A', validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' }, lines: [[['older frame', 0, null, null]]] }));
  assert.equal(Card.__state().frameSeq, 2, 'the seq is taken as received (no reorder buffer)');
  assert.deepEqual(bodyOf(), { kind: 'pane', text: 'older frame' });
});

// ── A Close whose
// refusal the registry does not know hides the card with ONE plain sentence, never a raw code. ──────
test('a Close transport failure (app.js forwards the Error message) hides the card, never a raw string', () => {
  const { sent, status, mount } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' } }));
    Card.close();
    // The EXACT shape app.js's failure path sends for a lost network: the fetch error's own message,
    // which is NOT a registered refusal code (public/m/app.js responseErrorCode keeps err.message).
    Card.onOutboxResult(
      { type: 'session.screen_keys', sessionId: 'sess-1', actionKey: sent[sent.length - 1].opts.actionKey },
      { result: { ok: false, error: 'TypeError: Failed to fetch' } },
    );
    assert.equal(Card.isOpen(), false, 'the card hides (Back semantics)');
    assert.deepEqual(status.pop(), { text: Card.COPY.closeNotSent, kind: 'error' }, 'the composer says the key was not sent');
    assert.equal(Card.__dom().refuseRow.hidden, true, 'never the refusal row');
    assert.doesNotMatch(mount.textContent, /Failed to fetch/, 'no raw error string is rendered anywhere in the card');
    assert.doesNotMatch(mount.textContent, /TypeError/, 'and nothing else from the transport error leaks through');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

test('a Close refusal the registry knows AND a Close reaches keeps the row with its registry copy', () => {
  const { sent, mount } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' }, lines: [[['panel', 0, null, null]]] }));
    Card.close();
    Card.onOutboxResult(
      { type: 'session.screen_keys', sessionId: 'sess-1', actionKey: sent[sent.length - 1].opts.actionKey },
      { result: { ok: false, error: 'session_input_in_flight', input_seq: 4 } },
    );
    const dom = Card.__dom();
    assert.equal(Card.isOpen(), true, 'the card stays up so the owner sees what the terminal said');
    assert.equal(dom.refuseRow.hidden, false, 'the refusal row is shown');
    assert.equal(dom.refuseText.textContent, OutcomeCodes.specFor('session_input_in_flight').fallback, 'its registry copy, never the code');
    assert.deepEqual(bodyOf(), { kind: 'pane', text: 'panel' }, 'the state body is still beside it');
    assert.doesNotMatch(mount.textContent, /session_input_in_flight/, 'the code itself is never rendered');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

test('refuseCopy never renders a raw code — an unregistered code gets the plain fallback sentence', () => {
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    const copy = Card.__refuseCopy('weird_unregistered_x');
    assert.equal(copy.text, Card.COPY.refusalUnknown, 'the one plain sentence, straight from COPY');
    assert.doesNotMatch(copy.text, /weird_unregistered_x/, 'the code is never the copy');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

// ── A Close refused
// with a code the registry KNOWS is a real SERVER refusal, not a network drop. The card still hides
// (Back semantics), but the composer status carries THAT row's own sentence — never COPY.closeNotSent's
// "the connection dropped", which over-claims a transport cause for e.g. `terminal_input_refused`. ────
test('a Close refused with a registry-known code hides the card and shows that row sentence, not "connection dropped"', () => {
  const { sent, status, mount } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' }, lines: [[['panel', 0, null, null]]] }));
    Card.close();
    Card.onOutboxResult(
      { type: 'session.screen_keys', sessionId: 'sess-1', actionKey: sent[sent.length - 1].opts.actionKey },
      { result: { ok: false, error: 'terminal_input_refused' } },
    );
    assert.equal(Card.isOpen(), false, 'the card hides (Back semantics) — the hide is KEPT');
    const spec = OutcomeCodes.specFor('terminal_input_refused');
    assert.ok(spec && spec.fallback, 'the registry knows terminal_input_refused and carries a fallback');
    assert.deepEqual(status.pop(), { text: spec.fallback, kind: 'error' }, "the composer shows the registry row's own sentence");
    assert.notEqual(spec.fallback, Card.COPY.closeNotSent, 'sanity: the row sentence is not the network sentence');
    assert.doesNotMatch(mount.textContent, /connection dropped/i, 'never the network over-claim');
    assert.doesNotMatch(mount.textContent, /terminal_input_refused/, 'and never the raw code');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

// ── The phone's own column count ───────────────────────────────────────────────────────────────────────────────────
// The geometry BORROW. While the card's terminal pane is open the phone asks the server to lay the
// terminal out at the PHONE's own columns, renews every 10 s while that holds, and releases the moment
// it stops holding. Every message is transient: it never becomes an outbox entry, is never replayed
// after a reconnect, and never paints composer status. The injected `enqueue` records exactly what the
// app seam (public/m/app.js `enqueueRemoteAction`) branches on, so `opts.transient` here is the same
// flag production reads.
const SCREEN = { active: true, reason: 'composer_absent', screenClass: 'screen' };

function geometrySends(sent, op) {
  return sent.filter((s) => s.type === 'session.screen_geometry' && s.body.op === op);
}

test('an open pane on a wider frame borrows at the phone\'s own columns', () => {
  const { sent, status } = mountCard({ measurePhoneCols: () => 48 });
  assert.equal(geometrySends(sent, 'borrow').length, 0, 'nothing is borrowed before a screen frame');
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  const borrows = geometrySends(sent, 'borrow');
  assert.equal(borrows.length, 1, 'one borrow, on the frame that opened the pane');
  assert.deepEqual(borrows[0].body, { op: 'borrow', session_id: 'sess-1', cols: 48 }, 'the phone\'s own cols, for this session');
  assert.equal(borrows[0].opts.transient, true, 'transient: never persisted, never replayed');
  assert.deepEqual(status, [], 'no composer status noise');
});

test('a frame no wider than the phone borrows nothing', () => {
  const { sent } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 48, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 0);
  assert.equal(geometrySends(sent, 'release').length, 0, 'and nothing to release');
});

test('a DOM that cannot measure the phone\'s columns never borrows', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 0, 'no measurement, no borrow — the safe direction');
});

test('phoneCols clamps to 40..100 and refuses an unmeasurable pane', () => {
  assert.equal(Model.phoneCols({ paneWidth: 400, gridPadding: 16, charWidth: 8 }), 48);
  assert.equal(Model.phoneCols({ paneWidth: 100, gridPadding: 16, charWidth: 8 }), 40, 'floor is 40');
  assert.equal(Model.phoneCols({ paneWidth: 4000, gridPadding: 0, charWidth: 8 }), 100, 'ceiling is 100');
  assert.equal(Model.phoneCols({ paneWidth: 400, gridPadding: 0, charWidth: 0 }), null);
  assert.equal(Model.phoneCols({ paneWidth: 0, gridPadding: 0, charWidth: 8 }), null);
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: true, frameCols: 160, cols: 48 }), true);
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: true, frameCols: 48, cols: 48 }), false);
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: false, frameCols: 160, cols: 48 }), false);
  // A HELD lease is kept whatever `frameCols` says (the width test is the START gate only),
  // while the other three facts still end it — and an already-held lease does not need a fresh
  // measurement, so an unmeasurable phone keeps the borrow it has.
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: true, frameCols: 48, cols: 48, borrowing: true }), true);
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: true, frameCols: 40, cols: null, borrowing: true }), true);
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: false, visible: true, frameCols: 160, cols: 48, borrowing: true }), false, 'the pane hid');
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: false, frameCols: 160, cols: 48, borrowing: true }), false, 'the page hid');
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: false, paneOpen: true, visible: true, frameCols: 160, cols: 48, borrowing: true }), false, 'the card closed');
});

test('the borrow renews every 10 s and stops the moment it is released', () => {
  const { sent, advance } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 1);
  advance(9999);
  assert.equal(geometrySends(sent, 'borrow').length, 1, 'not before the renewal bound');
  advance(1);
  assert.equal(geometrySends(sent, 'borrow').length, 2, 'the 10 s renewal');
  // The harness fires the timers it can see at the start of the call and re-arms inside `fn()`, so one
  // `advance(10000)` is one renewal; the count keeps climbing for as long as the borrow holds.
  advance(10000);
  assert.equal(geometrySends(sent, 'borrow').length, 3, 'and every 10 s after that');
  advance(10000);
  assert.equal(geometrySends(sent, 'borrow').length, 4, 'still renewing while it holds');
  Card.dismiss();
  assert.equal(geometrySends(sent, 'release').length, 1, 'hiding the card releases');
  advance(60000);
  assert.equal(geometrySends(sent, 'borrow').length, 4, 'a released borrow is never renewed again');
});

// The width test gates only the START of a borrow. Once the server has redrawn
// the PTY at the phone's own columns, the very next frame carries `cols == phone cols` — so re-testing the
// width on every frame released the borrow, the server restored the desktop width, the following frame was
// wide again, and the PTY oscillated for as long as the pane stayed open. The render test only sampled the
// FIRST redrawn frame, which is exactly why it did not catch this.
test('a frame drawn AT the phone\'s own columns never releases the borrow', () => {
  const { sent, advance } = mountCard({ measurePhoneCols: () => 48 });
  // 1. a 160-col desktop frame starts the borrow at the phone's own 48 columns.
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 1);
  // 2. the SERVER has redrawn the PTY at the borrowed width; that frame comes back.
  Card.onTailFrame(frameOf({ seq: 2, cols: 48, interactive: SCREEN }));
  assert.deepEqual(geometrySends(sent, 'release'), [], 'the redrawn frame must not release the borrow');
  assert.equal(geometrySends(sent, 'borrow').length, 1, 'and must not re-borrow either');
  // 3. not even a NARROWER frame is a reason to let go: the lease is the phone's own width, and the held
  //    borrow is kept whatever `frameCols` says.
  Card.onTailFrame(frameOf({ seq: 3, cols: 40, interactive: SCREEN }));
  assert.deepEqual(geometrySends(sent, 'release'), [], 'a narrower frame does not release either');
  // 4. 30 s of renewals: three of them, all at the lease width, and still no release.
  advance(10000);
  advance(10000);
  advance(10000);
  assert.equal(geometrySends(sent, 'borrow').length, 4, 'the borrow was renewed three times');
  assert.deepEqual(geometrySends(sent, 'release'), [], 'and never released while the pane stayed open');
  assert.deepEqual(
    geometrySends(sent, 'borrow').map((s) => s.body.cols),
    [48, 48, 48, 48],
    'every renewal carries the lease width, not the newest frame\'s',
  );
  // 5. the pane hides — exactly ONE release, and nothing after it.
  Card.closeTerminal();
  assert.equal(geometrySends(sent, 'release').length, 1, 'exactly one release');
  advance(30000);
  assert.equal(geometrySends(sent, 'release').length, 1, 'and only one');
  assert.equal(geometrySends(sent, 'borrow').length, 4, 'no renewal after the release');
});

// ── A preemption must be DISCHARGED, not merely obeyed ───────────────────────────────────────────────
// The borrow was one-way after `geometry_borrow_preempted`: the phone dropped its own
// lease without sending a `release`, and the server's preemption marker is retired by nothing else
// (lib/session-geometry-borrow.js `release()`), so every later borrow from this device was refused for the
// life of the session — across pane reopens and even a page reload. This test wires the REAL server module
// to the REAL phone module, so what is asserted is the two implementations agreeing, not the phone's
// message shape against a recording stub.
const ServerGeometry = require('../lib/session-geometry-borrow.js');
const DESKTOP_COLS = 170;
const PHONE_COLS = 48;
const DEVICE_ID = 'phone-a';

test('a preempted borrow is retired by exactly one release, so the next open borrows again', async () => {
  const { sent, session, server, advance, flush } = wireRealServer();
  const borrows = () => geometrySends(sent, 'borrow');
  const releases = () => geometrySends(sent, 'release');

  // 1. the pane is open on a 170-column desktop terminal: the phone borrows its own 48 columns and the
  //    server writes them to the PTY.
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 1, cols: DESKTOP_COLS, interactive: SCREEN }));
  await flush();
  assert.deepEqual(borrows().map((s) => s.body.cols), [PHONE_COLS]);
  assert.equal(session._ptyCols, PHONE_COLS, 'the PTY is at the phone\'s width');
  assert.equal(session._geometryBorrow.deviceId, DEVICE_ID);

  // 2. a human types on the DESKTOP: the borrow ends, the desktop gets its width back, and the server
  //    remembers this device as preempted (lib/session-geometry-borrow.js `end()`).
  server.end(session, session.id, 'desktop-input');
  assert.equal(session._ptyCols, DESKTOP_COLS, 'the desktop got its terminal back');
  assert.equal(session._geometryBorrowPreemptedFor, DEVICE_ID, 'and the phone is marked preempted');

  // 3. the phone's 10 s renewal is refused with `geometry_borrow_preempted`, so the phone pauses.
  advance(10000);
  await flush();
  assert.equal(borrows().length, 2, 'the renewal went out');
  assert.equal(Card.__geometry.__state().paused, true, 'and the refusal paused the phone');
  advance(60000);
  await flush();
  assert.equal(borrows().length, 2, 'a paused phone sends no further renewals');

  // 4. the OWNER closes the pane: exactly ONE transient release goes out, and the server's marker is
  //    retired. This is the step the pre-fix phone skipped, which made the preemption permanent.
  Card.closeTerminal();
  await flush();
  assert.equal(releases().length, 1, 'exactly one release retires the preemption');
  assert.equal(releases()[0].opts.transient, true, 'and it is transient, like every borrow message');
  assert.equal(session._geometryBorrowPreemptedFor, null, 'the server\'s marker is cleared');
  assert.equal(Card.__geometry.__state().preempted, false, 'and the phone no longer owes one');
  advance(60000);
  await flush();
  assert.equal(releases().length, 1, 'sent once — never once per render');

  // 5. the OWNER opens the pane again: the borrow is ACCEPTED and the PTY is the phone's width again —
  //    the recovery the one-way preemption made impossible.
  Card.openTerminal();
  await flush();
  assert.equal(borrows().length, 3, 'the reopen borrows again');
  assert.equal(session._ptyCols, PHONE_COLS, 'and the terminal is the phone\'s width again');
  assert.equal(session._geometryBorrow.deviceId, DEVICE_ID);
});

// The two other exits the fix covers: the card's own Close and a session SWITCH (`reset()`). Both
// leave the card, so a preemption the phone still owes must be discharged there too — otherwise the marker
// outlives the card and the next mount starts refused.
function wireRealServer(options = {}) {
  // The stub routes every op by `body.session_id` to that session's OWN object, so a
  // release that carried the wrong session id can no longer pass unnoticed (the old stub applied
  // everything to the single `sess-1`). `hold: true` leaves every answer UNRESOLVED, for the race
  // where a refusal must still be in flight while the owner switches sessions.
  const { hold, ...mountOptions } = options;
  const mounted = mountCard({ open: false, measurePhoneCols: () => PHONE_COLS, ...mountOptions });
  const sessions = new Map();
  const sessionFor = (id) => {
    if (!sessions.has(id)) sessions.set(id, { id, _ptyCols: DESKTOP_COLS, _ptyRows: 40, ptyProcess: { pid: 1 } });
    return sessions.get(id);
  };
  const server = ServerGeometry.createGeometryBorrow({
    now: () => mounted.clock.ms,
    setTimer: () => 0,
    clearTimer: () => {},
    applyPtyResize: (s, sessionId, cols, rows, opts = {}) => {
      if (server.gate(s, sessionId, cols, rows, opts.site)) return false;
      s._ptyCols = Number(cols);
      s._ptyRows = Number(rows);
      return true;
    },
  });
  const held = [];
  Card.configure({
    deps: {
      enqueue: (type, body, opts) => {
        mounted.sent.push({ type, body, opts });
        const target = sessionFor(body.session_id);
        // The server handles the request when the phone SENDS it, so a held refusal is a real refusal —
        // resolving it later cannot turn it into a success.
        const answer = body.op === 'borrow'
          ? server.borrow(target, target.id, { deviceId: DEVICE_ID, cols: body.cols })
          : server.release(target, target.id, { deviceId: DEVICE_ID });
        if (!hold) return Promise.resolve(answer);
        return new Promise((resolve) => { held.push({ body, answer, resolve: () => resolve(answer) }); });
      },
    },
  });
  return {
    ...mounted,
    session: sessionFor('sess-1'),
    sessions,
    server,
    held,
    flush: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

test('a Close that SETTLES retires a preemption the phone still owes', async () => {
  const { sent, session, server, advance, flush } = wireRealServer();
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 1, cols: DESKTOP_COLS, interactive: SCREEN }));
  await flush();
  assert.equal(session._ptyCols, PHONE_COLS);
  server.end(session, session.id, 'interaction-claim');
  // The phone learns it from the refused renewal — the server answers `geometry_borrow_preempted`.
  advance(10000);
  await flush();
  assert.equal(Card.__geometry.__state().paused, true, 'the phone paused on the preemption');
  Card.close();
  await flush();
  // The borrow is held for the WHOLE walk, so the first Esc hands nothing back.
  assert.equal(geometrySends(sent, 'release').length, 0, 'the walk holds the borrow — no release at the first Esc');
  // The screen does not redraw, so the settle timer reads "still open" — and THAT is where the borrow ends
  // (settleClose's geom.pause()), which retires the preemption the phone still owed.
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  await flush();
  assert.equal(geometrySends(sent, 'release').length, 1, 'the card\'s own settle retired the marker');
  assert.equal(session._geometryBorrowPreemptedFor, null, 'and the server cleared it');
});

test('a session switch retires a preemption it still owes', async () => {
  const { sent, session, server, advance, flush } = wireRealServer();
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 1, cols: DESKTOP_COLS, interactive: SCREEN }));
  await flush();
  server.end(session, session.id, 'desktop-input');
  advance(10000);
  await flush();
  assert.equal(Card.__geometry.__state().paused, true, 'the phone paused on the preemption');
  // The switch itself (`reset()`): the phone holds no lease here, so this release can only be the
  // preemption being handed back.
  Card.open('sess-2', { reason: 'manual' });
  await flush();
  assert.equal(geometrySends(sent, 'release').length, 1, 'the switch sent exactly one release');
  assert.equal(session._geometryBorrowPreemptedFor, null, 'the server\'s marker is cleared');
  assert.equal(Card.__geometry.__state().preempted, false, 'and nothing is owed on the new session');
});

// The phone's `preempted` debt is module-global, so a refusal that
// resolves AFTER a session switch used to be attributed to the session that REPLACED the preempted one —
// pausing a session that was never preempted, and later handing it a release it never owed. The answer is
// stamped with the borrow generation it was sent under, and `reset()` bumps the generation, so a stale
// answer is dropped. The stub holds the refusal in flight across the switch, which is the only way to see
// this: an answer that resolves before `Card.open('sess-2')` is already retired by the switch's release.
test('a refusal that resolves after a session switch cannot preempt the new session', async () => {
  const { sent, sessions, server, held, advance, flush } = wireRealServer({ hold: true });
  const sess1 = sessions.get('sess-1');
  const sess2 = () => sessions.get('sess-2'); // created lazily, the first time the card targets it
  const borrowsFor = (id) => geometrySends(sent, 'borrow').filter((s) => s.body.session_id === id);
  const releasesFor = (id) => geometrySends(sent, 'release').filter((s) => s.body.session_id === id);

  // 1. the pane is open on sess-1: the phone borrows its own columns and the answer lands.
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 1, cols: DESKTOP_COLS, interactive: SCREEN }));
  assert.equal(held.length, 1, 'the first borrow is in flight');
  held.shift().resolve();
  await flush();
  assert.equal(sess1._ptyCols, PHONE_COLS, 'sess-1 is borrowed at the phone\'s width');
  assert.equal(Card.__geometry.__state().borrowing, true);

  // 2. a human types on the DESKTOP: sess-1 ends its borrow and the server marks this device preempted.
  server.end(sess1, sess1.id, 'desktop-input');
  assert.equal(sess1._geometryBorrowPreemptedFor, DEVICE_ID, 'sess-1 is marked preempted');

  // 3. the 10 s renewal goes out; its REFUSAL is still in flight when the owner leaves.
  advance(10000);
  await flush();
  assert.equal(held.length, 1, 'the renewal\'s refusal is in flight');
  assert.equal(held[0].body.session_id, 'sess-1');
  assert.equal(held[0].answer.error, 'geometry_borrow_preempted', 'and it is a real refusal');

  // 4. the owner switches to sess-2 BEFORE that refusal lands: `reset()` runs and sess-2 borrows.
  Card.open('sess-2', { reason: 'manual' });
  Card.onTailFrame(frameOf({ id: 'sess-2', seq: 2, cols: DESKTOP_COLS, interactive: SCREEN }));
  const switchRelease = held.findIndex((h) => h.body.op === 'release' && h.body.session_id === 'sess-1');
  assert.ok(switchRelease >= 0, 'the switch released the OLD session');
  held[switchRelease].resolve();
  const sessBorrow = held.findIndex((h) => h.body.op === 'borrow' && h.body.session_id === 'sess-2');
  assert.ok(sessBorrow >= 0, 'sess-2 borrowed');
  held[sessBorrow].resolve();
  await flush();
  assert.equal(sess2()._ptyCols, PHONE_COLS, 'sess-2 borrows normally');

  // 5. NOW the stale refusal for sess-1 resolves — its borrow lifecycle is over.
  const stale = held.findIndex((h) => h.body.op === 'borrow' && h.body.session_id === 'sess-1');
  assert.ok(stale >= 0, 'the stale renewal is still pending');
  held[stale].resolve();
  await flush();

  // 6. the NEW session is untouched: not paused, owes nothing, and keeps renewing its own lease.
  assert.equal(Card.__geometry.__state().paused, false, 'the stale refusal did not pause sess-2');
  assert.equal(Card.__geometry.__state().preempted, false, 'and it owes no release on sess-2');
  assert.ok(!sess2()._geometryBorrowPreemptedFor, 'sess-2 carries no preemption marker at all');
  assert.deepEqual(releasesFor('sess-2'), [], 'no release was sent for sess-2 from that stale answer');
  const renewals = borrowsFor('sess-2').length;
  advance(10000);
  await flush();
  assert.equal(borrowsFor('sess-2').length, renewals + 1, 'sess-2 still holds and renews its lease');
});

test('a Close that SETTLES releases, and nothing borrows again until the pane is reopened', () => {
  const { sent, advance } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  Card.close();
  // No release at the first Esc — the borrow is held through the walk.
  assert.equal(geometrySends(sent, 'release').length, 0, 'the walk holds the borrow');
  // The panel closes (the frame comes back `ready`), which SETTLES the walk — and THAT is where it releases.
  Card.onTailFrame(frameOf({ seq: 2, cols: 160, interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(geometrySends(sent, 'release').length, 1);
  advance(60000);
  assert.equal(geometrySends(sent, 'borrow').length, 1, 'no renewal after the close');
  // The 'closed' settle HID the card (hideCard), so a bare pane toggle cannot borrow — there is no card
  // to borrow for. The owner reopens the CARD; its next frame borrows again, i.e. the walk's release is
  // not a permanent preemption (contrast the geometry_borrow_preempted case below).
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 3, cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 2, 'reopening the card borrows again');
});

test('hiding the pane releases; opening it again borrows', () => {
  const { sent } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  Card.closeTerminal();
  assert.equal(geometrySends(sent, 'release').length, 1, 'the pane hid');
  Card.openTerminal();
  assert.equal(geometrySends(sent, 'borrow').length, 2);
});

test('opening another session releases the previous one\'s borrow', () => {
  const { sent } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 1);
  Card.open('sess-2', { reason: 'manual' });
  const releases = geometrySends(sent, 'release');
  assert.equal(releases.length, 1, 'the session switch released');
  assert.equal(releases[0].body.session_id, 'sess-1', 'and released the OLD session');
  assert.equal(geometrySends(sent, 'borrow').length, 1, 'the new session holds no frame yet, so nothing is borrowed for it');
});

test('a hidden page releases the borrow (the visibilitychange listener\'s own sync)', () => {
  const { sent, advance } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 1);
  document.visibilityState = 'hidden';
  try {
    Card.__geometry.sync();
    assert.equal(geometrySends(sent, 'release').length, 1, 'visibility hidden releases');
    advance(60000);
    assert.equal(geometrySends(sent, 'borrow').length, 1, 'and nothing renews while the page is hidden');
  } finally {
    delete document.visibilityState;
  }
});

test('geometry_borrow_preempted stops the borrow until the pane is closed and reopened', () => {
  const { sent, advance } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 1);
  assert.equal(Card.__geometry.noteAnswer({ result: { ok: false, error: 'geometry_borrow_preempted' } }), true);
  advance(60000);
  assert.equal(geometrySends(sent, 'borrow').length, 1, 'preempted: no renewal, and no new borrow');
  Card.onTailFrame(frameOf({ seq: 2, validator: 'v2', cols: 160, interactive: SCREEN }));
  assert.equal(geometrySends(sent, 'borrow').length, 1, 'a further frame does not resume it either');
  Card.closeTerminal();
  Card.openTerminal();
  assert.equal(geometrySends(sent, 'borrow').length, 2, 'closing and reopening the pane borrows again');
  assert.equal(Card.__geometry.noteAnswer({ result: { ok: false, error: 'session_not_live' } }), false, 'only preemption pauses');
});

test('the borrow messages never become outbox entries, retries or composer status', () => {
  const { sent, status, mount, advance } = mountCard({ measurePhoneCols: () => 48 });
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  advance(10000);
  Card.dismiss();
  const msgs = sent.filter((s) => s.type === 'session.screen_geometry');
  assert.ok(msgs.length >= 3, 'borrow + renewal + release');
  for (const m of msgs) assert.equal(m.opts.transient, true, 'every geometry message is transient');
  assert.deepEqual(status, [], 'no composer status text');
  assert.doesNotMatch(String(mount.textContent || ''), /Sent from phone/i);
  // The app seam is what makes `transient` mean "not persisted": the branch runs BEFORE the outbox entry
  // is even built, so nothing reaches the IndexedDB outbox (public/m/outbox-persistence.js).
  const app = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.js'), 'utf8');
  const branch = app.indexOf('if (opts.transient === true) return sendRemoteMessage(type, body);');
  const entry = app.indexOf('const entry = normalizeRemoteOutboxEntry({', app.indexOf('function enqueueRemoteAction'));
  assert.ok(branch > 0, 'the transient branch exists in enqueueRemoteAction');
  assert.ok(entry > branch, 'it returns before the outbox entry is built — nothing is persisted');
  assert.doesNotMatch(fs.readFileSync(path.join(CTM_DIR, 'public/m/outbox-persistence.js'), 'utf8'), /screen_geometry/);
});

// ── The card never draws a blank body, and never claims the prompt is back before
// the terminal has shown that the phone's own command landed ────────────────────────────────────
test('a terminal class with the pane hidden says so instead of drawing nothing', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  Card.closeTerminal();
  const dom = Card.__dom();
  assert.equal(dom.pane.hidden, true, 'the owner hid the pane');
  assert.equal(dom.stateText.hidden, false, 'and the card still draws ONE body block');
  assert.equal(dom.stateText.textContent, Card.COPY.terminalHidden);
  assert.deepEqual(bodyOf(), { kind: 'text', text: Card.COPY.terminalHidden });
});

test('opened for a slash send with no frame at all, the body names the real command', () => {
  mountCard({ open: false });
  Card.open('sess-1', { reason: 'slash-send', command: '/status' });
  const dom = Card.__dom();
  assert.equal(dom.stateText.textContent, Card.COPY.sentWaitingSecs('/status', 0));
  assert.match(dom.stateText.textContent, /\/status/, 'the REAL command text, not a generic sentence');
  assert.notEqual(dom.stateText.textContent, Card.COPY.ready, 'never "Back at the prompt. Nothing to answer."');
});

test('the pre-send composer frame does not claim "Nothing to answer"', () => {
  const { sent } = mountCard({ open: false });
  Card.open('sess-1', { reason: 'slash-send', command: '/status' });
  // The first frame after the send is the server's snapshot of the PRE-send composer — the exact frame
  // that used to paint "Back at the prompt. Nothing to answer." while the panel was still coming.
  Card.onTailFrame(frameOf({ seq: 1, interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.__dom().stateText.textContent, Card.COPY.sentWaitingSecs('/status', 0));
  assert.notEqual(Card.__dom().stateText.textContent, Card.COPY.ready);
  // The panel itself proves the send landed; from there the grid is the body.
  Card.onTailFrame(frameOf({ seq: 2, validator: 'v2', cols: 160, interactive: SCREEN }));
  assert.equal(Card.__dom().pane.hidden, false, 'the grid is the body');
  assert.equal(Card.__dom().stateText.hidden, true);
  // A hand-opened card (no slash reason) keeps the plain ready sentence: the bound is the SEND, not the class.
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 1, interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.__dom().stateText.textContent, Card.COPY.ready);
});

test('a new screen class drops the owner\'s pane override', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, eps: undefined, cols: 160, interactive: SCREEN }));
  Card.closeTerminal();
  assert.equal(Card.__state().paneOpen, false, 'the owner hid the pane on this class');
  Card.onTailFrame(frameOf({ seq: 2, validator: 'v2', cols: 160, interactive: { active: true, reason: 'composer_absent', screenClass: 'menu' } }));
  assert.equal(Card.__state().paneOpen, null, 'a different class is a different screen — the override is gone');
});

// ── Close walks a LAYERED panel out, one Esc per settled frame, bounded to 3 ───────
// Close used to read one frame and settle: on a panel that needs TWO Escs (`/config`, measured
// on Claude Code 2.1.332) the owner tapped Close, the card said "Still open", and the owner had to tap
// again. The layered walk-out does it for them — via the SAME guarded Close path (`session.screen_keys`
// with `intent: close`), never a bare key — one Esc per settled frame, at most
// `Model.PHONE_PROMPT_CLOSE_MAX_ESCS` per tap. Kept beside the trigger material because
// tests/phone-prompt.test.js is at the 1500-line cap (same reason as the split above).
//
// A newer frame SEQ is NOT proof the CLI processed the previous Esc (a redraw or
// a tail repaint moves it too), so the walk waits for two more things before it writes again: the Close
// POST that carried the Esc must come back `delivered` (`ackClose` below answers the envelope the way
// app.js does — with its OWN action key), and the frames must then go QUIET for
// `Model.PHONE_PROMPT_CLOSE_QUIET_MS` (`advance(QUIET_MS)`, the shared Close timer slot). "One Esc per
// SETTLED frame" is now literal: frame → ack → advance(QUIET_MS) → the next Esc.
function ackClose(sent, index = sent.length - 1) {
  const entry = sent[index];
  assert.ok(entry, 'there is a Close envelope to acknowledge');
  return Card.onOutboxResult(
    { type: entry.type, sessionId: 'sess-1', actionKey: entry.opts && entry.opts.actionKey },
    { result: { result: { ok: true, delivered: true, outcome: 'delivered', input_effect: 'typed', input_seq: index + 1 } } });
}

test('a frame that keeps the SAME class as the pre-Close baseline escalates one more Esc', () => {
  const { sent, advance } = mountCard();
  // A full-screen panel (class `screen`, the real `/config` shape): the owner taps Close once.
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' }));
  Card.close();
  assert.equal(sent.length, 1, 'Close sends the first Esc');
  assert.deepEqual(sent[0].body.keys, ['esc']);
  assert.equal(Card.__state().closeState, 'pending');
  // Esc #1 is DELIVERED before the walk may advance.
  ackClose(sent);
  // Esc #1 only steps OUT of the panel's search level — the SAME class redraws on the next frame. The
  // frame alone is not enough (SEQ movement is not proof of processing): it becomes a CANDIDATE and the
  // walk waits for it to go quiet.
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen' }));
  assert.equal(sent.length, 1, 'a fresh frame is only a candidate — nothing is sent until it goes quiet');
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(sent.length, 2, 'the card sends the NEXT Esc through the same guarded Close path');
  assert.deepEqual(sent[1].body.keys, ['esc']);
  assert.equal(sent[1].body.intent, Model.CLOSE_INTENT, 'still a guarded Close Esc');
  assert.equal(Card.__state().closeState, 'pending', 'still pending while the panel is walked out');
  assert.equal(Card.isOpen(), true, 'the card stays up until the panel is really gone');
  // Esc #2 closes the panel → the CLI is back at its own ready composer.
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-C', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.__state().closeState, 'closed');
  assert.equal(Card.isOpen(), false, 'the card hides once the panel is really closed');
  assert.equal(sent.length, 2, 'no third Esc was needed');
});

test('a fresh frame whose Esc is UNACKED never escalates, however its SEQ moves', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' }));
  Card.close();
  // The frame redraws and moves SEQ, but its Esc's POST has NOT come back yet — so the walk holds.
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen' }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(sent.length, 1, 'an unacknowledged Esc is never doubled — SEQ movement is not proof it landed');
  assert.equal(Card.__state().closeState, 'pending');
  // Even the settle bound must not turn it into a blind second Esc: it settles "still open".
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(sent.length, 1, 'the walk never writes a second Esc while the first is unacknowledged');
  assert.equal(Card.__state().closeState, 'still_open');
});

test('prompt → screen — an Esc that leaves a menu for a read-only panel still escalates', () => {
  const { sent, advance } = mountCard();
  // The class DOES move while one Close walks a layered stack, so the rule cannot be "same class as the
  // baseline": here the first Esc leaves a MENU (`prompt`) and lands on a read-only panel (`screen`),
  // which is exactly a level of the same walk. An automatic Esc is sent ONLY
  // into a read-only `screen` panel, so this direction is covered while `screen → prompt` is a
  // `stepped_back` (see the next test). The real `/config` on Claude Code 2.1.332 closes through
  // `screen → screen` (both measured runs tapped Close with `classBefore: 'screen'`) — this case exists
  // for the mixed stack, not as a claim about `/config`.
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'prompt:1b6850f2', screenClass: 'prompt' }));
  Card.close();
  assert.equal(sent.length, 1, 'Close sends the first Esc');
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen' }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(sent.length, 2, 'Esc #1 left the menu level — the panel it revealed is still up, so Esc #2 follows');
  assert.equal(sent[1].body.seen_validator, 'screen', 'the second Esc names the frame the owner is looking at');
  assert.equal(sent[1].body.escalation, 2, 'and it is the automatic one, so the server can still refuse it');
  assert.equal(Card.__state().closeState, 'pending');
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-C', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.__state().closeState, 'closed', 'Esc #2 closed the panel — one Close tap, two Escs');
  assert.equal(Card.isOpen(), false);
  assert.equal(sent.length, 2, 'no third Esc');
});

test('a second Close tap while the walk is PENDING sends nothing and keeps the count', () => {
  const { sent, advance } = mountCard();
  // A full-screen panel, and the owner taps Close — the walk starts at Esc #1.
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' }));
  Card.close();
  assert.equal(sent.length, 1, 'the first tap sends Esc #1');
  assert.equal(Card.__state().closeEscCount, 1);
  // The owner taps Close AGAIN before the walk settles (the panel is still up). The bound is per owner
  // INTENT, not per tap: a re-tap must not restart the walk (which would re-time the settle window) nor
  // reset the Esc count (which would let a re-tap loop sail past PHONE_PROMPT_CLOSE_MAX_ESCS).
  assert.equal(Card.close(), null, 'the re-tap returns nothing at all');
  assert.equal(sent.length, 1, 'no second envelope is minted for the re-tap');
  assert.equal(Card.__state().closeEscCount, 1, 'the count is not reset');
  assert.equal(Card.__state().closeState, 'pending', 'the walk in flight still owns the outcome');
  // …and it is genuinely ignored, not merely deferred: the walk continues from the frame that was already
  // coming, with the re-tap's own settle window never armed on top of it.
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen' }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(sent.length, 2, 'the FRAME moves the walk, never the re-tap');
  assert.equal(sent[1].body.escalation, 2, 'the automatic Esc is the second of the tap that started the walk');
  assert.equal(Card.__state().closeState, 'pending', 'still the same walk, one Esc per settled frame');
});

test('after a peeled level the card re-baselines, so a prompt appearing from there is a step back', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'prompt:aa', screenClass: 'prompt' }));
  Card.close();
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen' }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(sent.length, 2, 'Esc #1 peeled the search level');
  // From the panel BODY a menu appears (a permission prompt, say). That is a NEW screen, not another
  // level of the panel Close was walking, so the walk stops here and no Esc is thrown at it.
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-C', validator: 'prompt:bb', screenClass: 'prompt' }));
  assert.equal(Card.__state().closeState, 'stepped_back');
  assert.equal(sent.length, 2, 'a prompt that appears mid-walk never gets an Esc');
  assert.equal(Card.isOpen(), true);
});

test('a class CHANGE is a real step back (stepped_back), never an escalation', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' }));
  Card.close();
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'prompt:deadbeef', screenClass: 'prompt' }));
  assert.equal(Card.__state().closeState, 'stepped_back');
  assert.equal(sent.length, 1, 'a class change never escalates — no second Esc');
  assert.equal(Card.isOpen(), true, 'the owner still has a screen to answer');
});

test('the escalation is bounded to 3 Escs total — a 4th unchanged frame reads "still open"', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' }));
  Card.close();                                                                                          // Esc #1
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' })); // candidate
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);                                                            // Esc #2
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' })); // candidate
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);                                                            // Esc #3
  assert.equal(sent.length, 3, 'bounded to Model.PHONE_PROMPT_CLOSE_MAX_ESCS in total');
  // The next unchanged frame is PAST the bound: settle "still open" so Interrupt becomes reachable.
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 4, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' })); // past the bound
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  assert.equal(sent.length, 3, 'no Esc is sent beyond the bound');
  assert.equal(Card.isOpen(), true, 'still_open keeps the card up');
  assert.equal(Model.PHONE_PROMPT_CLOSE_MAX_ESCS, 3);
});

test('the settle TIMER never escalates (the screen did not redraw), it reads "still open"', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' }));
  Card.close();
  assert.equal(sent.length, 1);
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  assert.equal(sent.length, 1, 'a silent timer sends no further Esc');
  // …and the copy names what the owner is looking at, never a phantom "moved on".
  assert.equal(Card.__dom().stillOpen.hidden, false, 'the pane says "Still open" plainly');
  assert.match(Card.__dom().stillOpen.textContent, /Still open/);
});

// Dismissing the card (‹ Back / dismiss()) ENDS the Close walk with
// it. Before the fix hideCard() left `closeState` at 'pending' (and the action key set), so a late
// `delivered` ack for the Esc the owner's Close had already sent reached onOutboxResult -> settleClose,
// which re-armed the quiet timer and escalated ONE MORE Esc while no card was up. A late ack must never
// re-enter a walk on a card the owner has left.
test('a late delivered ack after dismiss() never escalates a further Esc', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen' }));
  Card.close();                                   // Esc #1 is out; the walk is pending
  const closeKey = sent[0].opts.actionKey;
  assert.equal(Card.__state().closeState, 'pending');
  // The owner leaves the card (‹ Back / dismiss) before the Esc's HTTP answer comes back.
  Card.dismiss();
  assert.equal(Card.isOpen(), false, 'the card is hidden');
  assert.equal(Card.__state().closeState, null, 'dismiss() tears the walk down with the card');
  // The late ack (still `delivered`) and a newer `screen` frame both arrive after the card is gone.
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey },
    { result: { result: { ok: true, delivered: true, outcome: 'delivered', input_effect: 'typed', input_seq: 1 } } });
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen' }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  const escs = sent.filter((e) => e.type === 'session.screen_keys' && e.body.keys.includes('esc'));
  assert.equal(escs.length, 1, 'no further Esc is ever written after the card is hidden');
  assert.equal(Card.__state().closeState, null, 'the walk stays torn down');
});

// ── The phone's own copy for a send acceptance ──────────────────────────────────────────────────────
// `lib/submission-ack.js:339` still writes its server-internal sentence into `result.message` ("The
// terminal screen changed after CTM pressed Enter for this phone reply.") and the WEB ROOT keeps it;
// only the PHONE's rendering changes (public/m/app.js::remoteSubmissionStatusMessage, ~6292). The
// shipped function is lifted through the shared VM helper, so this runs the source that ships rather
// than a restatement of it. The tests that pin the untouched sides: tests/delivery-status-copy.test.js
// (the `'Agent accepted it.'` fallback literal + the no-"Mac" scan over this same function).
test('a `screen_changed` acceptance reads "Sent." on the phone, never the server sentence', () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(path.join(CTM_DIR, 'public', 'm', 'app.js'), 'utf8');
  const SERVER_SENTENCE = 'The terminal screen changed after CTM pressed Enter for this phone reply.';
  const context = {
    REMOTE_SUBMISSION_PENDING_STATUSES: new Set(['received', 'typed_to_pty', 'enter_sent', 'observing', 'launched_with_prompt']),
    REMOTE_SUBMISSION_ACCEPTED_STATUSES: new Set(['accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent']),
    REMOTE_SUBMISSION_ATTENTION_STATUSES: new Set(['blocked', 'failed']),
    deliveryCopy: (stage, target, opts) => require('../public/m/delivery-status-copy').line(stage, target, opts),
    deliveryTarget: () => ({ box: 'gpu-box-1', hub: 'hub-laptop', local: false }),
  };
  const statusMessage = new Function('scope', `with (scope) { return (${extractFunctionSource(source, 'remoteSubmissionStatusMessage').text}); }`)(context);
  // The measured phone path: the observer accepted the reply because the SCREEN changed under it.
  const screenChanged = statusMessage({ status: 'accepted_by_terminal', result: { reason: 'screen_changed', message: SERVER_SENTENCE } });
  assert.equal(screenChanged, 'Sent.', 'the owner reads plain phone copy');
  assert.doesNotMatch(screenChanged, /terminal screen changed|CTM pressed Enter/, 'never the server-internal sentence');
  // Every OTHER acceptance keeps its own detail — only the mapped reason changed.
  assert.equal(statusMessage({ status: 'accepted_by_terminal', result: { message: 'Accepted — the agent has it.' } }), 'Accepted — the agent has it.');
  assert.equal(statusMessage({ status: 'accepted_by_terminal', result: {} }), 'Agent accepted it.', 'the pinned fallback literal is untouched (tests/delivery-status-copy.test.js)');
  // …and the other stages are untouched: pending keeps its delivery sentence, attention keeps its detail.
  assert.equal(statusMessage({ status: 'received', sessionId: 's1', result: {} }), 'Delivered to gpu-box-1 · waiting for the agent to accept it…');
  assert.equal(statusMessage({ sessionId: 's1', status: 'failed', result: { message: 'The agent refused it.' } }), 'The agent refused it.');
});

// ── The walk never escalates on the phone's own borrow reflow ───────────────────────────────────────
// The Close walk holds the geometry borrow for its whole life, and borrowing RE-SIZES the PTY: the CLI
// repaints the panel it already had at the phone's own width, as a new frame at a new geometry. Measured
// on the real CLI (Claude Code 2.1.332, `/config`): the walk minted its third Esc on the borrowed 48x44
// repaint of the 188x44 panel it was already closing — 37 ms before the `ready` frame that ended the walk
// anyway. `closeOutcome` now refuses to read a frame at a geometry the previous Esc was NOT written
// against as movement (`resized`), so the walk waits for a frame at the Esc's own geometry, or lets its
// own settle bound read `still_open`. No command, wording or provider is matched — the signal is the
// terminal geometry the phone itself changed, recorded at each escalated Esc (prompt-card.js settleClose).
test('closeOutcome never escalates on a frame re-wrapped at another geometry', () => {
  const panel = (cols) => ({ screen: { cols, rows: 44, validator: 'screen', interactive: { screenClass: 'screen' } } });
  const args = { freshScreen: true, frameSeq: 9, escSeq: 4, escCols: 188, escRows: 44, fromFrame: true, escAcked: true, quietSettled: false, escCount: 1 };
  assert.equal(Model.closeOutcome({ ...args, frame: panel(48) }), 'resized', 'the borrowed 48x44 repaint of a 188x44 panel is not movement');
  assert.equal(Model.closeOutcome({ ...args, frame: panel(48), quietSettled: true }), 'still_open', 'a walk whose own bound runs out on one never mints another Esc');
  assert.equal(Model.closeOutcome({ ...args, frame: panel(188), quietSettled: true }), 'escalate', 'the same panel at the Esc\'s own geometry still escalates');
  assert.equal(Model.closeOutcome({ ...args, frame: panel(188), quietSettled: true, escCols: null, escRows: null }), 'escalate', 'an Esc with no recorded geometry (the walk\'s first) is never refused');
  assert.equal(Model.closeOutcome({ ...args, frame: panel(48), quietSettled: true, escCols: 188, escRows: 44 }), 'still_open', 'and the bound is what settles it, not a fourth Esc');
});

test('a panel re-wrapped at the phone\'s borrowed geometry costs no third Esc', () => {
  const { sent, advance } = mountCard();
  // The layered panel the owner tapped Close on, at the geometry its Esc is written against.
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen', cols: 188, rows: 44 }));
  Card.close();
  ackClose(sent);
  // Esc #1 only steps out of the panel's first level: the SAME class redraws, at the SAME geometry.
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen', cols: 188, rows: 44 }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(sent.length, 2, 'the panel is still up at the Esc\'s own geometry — the walk escalates');
  assert.equal(sent[1].body.escalation, 2);
  ackClose(sent);
  // The borrow lands: the panel the walk is already closing repaints at the phone's own 48 columns.
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-C', validator: 'screen', screenClass: 'screen', cols: 48, rows: 44 }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  assert.equal(sent.length, 2, 'a re-wrapped panel is not movement — no third Esc');
  assert.equal(Card.__state().closeState, 'pending', 'the walk waits for a frame at the Esc\'s own geometry');
  // The CLI is really back at its composer, and that frame settles the walk closed.
  Card.onTailFrame(frameOf({ seq: 4, fingerprint: 'fp-D', interactive: { active: false, reason: null, screenClass: 'ready' }, cols: 48, rows: 44 }));
  assert.equal(Card.__state().closeState, 'closed');
  assert.equal(Card.isOpen(), false, 'the card hides once the panel is really closed');
  assert.equal(sent.length, 2, 'two Escs closed a two-layer panel — never three');
});

test('nothing else moving after a borrowed-geometry repaint reads "still open"', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'screen', cols: 188, rows: 44 }));
  Card.close();
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'screen', screenClass: 'screen', cols: 188, rows: 44 }));
  advance(Model.PHONE_PROMPT_CLOSE_QUIET_MS);
  ackClose(sent);
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-C', validator: 'screen', screenClass: 'screen', cols: 48, rows: 44 }));
  // Nothing else arrives: the walk's own settle bound owns the outcome, and it is never a blind Esc.
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open', 'the walk settles rather than hanging on the resized frame');
  assert.equal(sent.length, 2, 'and it never escalates one');
});

// ── The pinned status dialog ─────────────────
// The pinned foot, the "every tap answers" feedback, and the borrow-before-the-panel. The 390x844 render
// proof lives in scenarios/mobile-screen-sheet.spec.js; everything below is the model or the card
// over the DOM double.
test('the foot carries the key bar and survives "Hide terminal" and a prompt class', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, cols: 160, interactive: SCREEN }));
  const dom = Card.__dom();
  assert.equal(dom.foot.hidden, false, 'a screen-class card shows the foot');
  assert.equal(dom.keybar.parentNode, dom.foot, 'the key bar lives in the foot, not the scrolling pane');
  assert.equal(dom.pane.querySelectorAll('.prompt-keybar').length, 0, 'and it is no longer inside .prompt-terminal');
  assert.ok(dom.foot.querySelectorAll('.prompt-key').length > 0, 'the Esc/arrow keys are in it');
  Card.closeTerminal(); // the owner taps Hide terminal
  assert.equal(dom.pane.hidden, true);
  assert.equal(dom.foot.hidden, false, 'Hide terminal hides the grid, never the way out');
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'p', interactive: { active: true, reason: 'blocking_prompt', screenClass: 'prompt' }, prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
  assert.equal(dom.foot.hidden, false, 'a prompt-class card shows the foot');
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'r', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(dom.foot.hidden, true, 'a ready card has nothing to answer, so no foot');
});

test('a Close tap answers in the same frame and repaints the seconds every second', () => {
  const { status, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', interactive: SCREEN }));
  Card.close();
  const dom = Card.__dom();
  assert.equal(dom.close.textContent, Card.COPY.closeBusyLabel, 'the button reads Closing… at once');
  assert.equal(dom.close.getAttribute('aria-busy'), 'true', 'and is busy to assistive tech');
  assert.deepEqual(status.at(-1), { text: Card.COPY.closePending(0), kind: '' }, 'the line names the wait');
  advance(1000);
  assert.deepEqual(status.at(-1), { text: Card.COPY.closePending(1), kind: '' });
  advance(1000);
  assert.deepEqual(status.at(-1), { text: Card.COPY.closePending(2), kind: '' }, 'after 2 s it reads (2 s)');
});

test('a repeat Close tap enqueues nothing and says how long the Esc has been out', () => {
  const { sent, status, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', interactive: SCREEN }));
  Card.close();
  advance(2000);
  assert.equal(Card.__state().closeState, 'pending', 'still inside the settle bound');
  const count = sent.length;
  assert.equal(Card.close(), null, 'a second tap returns nothing');
  assert.equal(sent.length, count, 'and enqueues nothing — the bound is per intent, not per tap');
  assert.deepEqual(status.at(-1), { text: Card.COPY.closeRepeat(2), kind: '' }, 'but it is never silent');
});

test('More ▾ opens on a fresh card; Interrupt is listed but disabled with the reason', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', interactive: SCREEN }));
  const dom = Card.__dom();
  assert.equal(dom.overflow.hidden, false, 'More ▾ is available on a fresh card');
  assert.equal(Card.toggleMenu(true), true, 'and it opens');
  assert.equal(dom.menu.hidden, false);
  assert.equal(dom.interruptItem.disabled, true, 'Interrupt is listed but inert before still_open');
  assert.equal(dom.interruptWaiting.textContent, Card.COPY.interruptLater, 'and says why');
  assert.equal(Card.openInterruptConfirm(), false, 'so it cannot be armed');
  Card.close();
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: sent.at(-1).opts.actionKey }, { result: { result: { ok: true, input_seq: 1 } } });
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  assert.equal(dom.interruptItem.disabled, false, 'still_open + acked enables Interrupt (Model.canInterrupt unchanged)');
  assert.equal(dom.interruptWaiting.hidden, true);
});

test('when the walk settles the label returns to Close and no interval is left', () => {
  const { advance, pendingTimers } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', interactive: SCREEN }));
  Card.close();
  assert.equal(Card.__dom().close.textContent, Card.COPY.closeBusyLabel);
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open', 'the walk settled');
  assert.equal(Card.__dom().close.textContent, 'Close', 'the button is not busy any more');
  assert.equal(pendingTimers(), 0, 'no settle timer and no repaint tick are left');
  advance(30000);
  assert.equal(pendingTimers(), 0, 'and none comes back');
});

test('a pane opened with a measurable phone borrows before any frame; no measurement does not', () => {
  const { sent } = mountCard({ measurePhoneCols: () => 48 });
  assert.equal(geometrySends(sent, 'borrow').length, 0, 'a closed pane borrows nothing');
  Card.openTerminal();
  const borrows = geometrySends(sent, 'borrow');
  assert.equal(borrows.length, 1, 'opening the pane borrows at once, with no frame in hand');
  assert.deepEqual(borrows[0].body, { op: 'borrow', session_id: 'sess-1', cols: 48 });
  assert.equal(borrows[0].opts.transient, true, 'and it is transient, like every other borrow');
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: true, frameCols: null, cols: 48 }), true, 'model');
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: true, frameCols: null, cols: null }), false, 'unmeasurable still borrows nothing');
  assert.equal(Model.shouldBorrowGeometry({ cardOpen: true, paneOpen: true, visible: true, frameCols: undefined, cols: undefined }), false);
  const plain = mountCard();
  Card.openTerminal();
  assert.equal(geometrySends(plain.sent, 'borrow').length, 0, 'no measurement, no borrow — the safe direction');
});

test('while the sent frame is pending the grid is empty and the body counts the seconds', () => {
  const { advance } = mountCard({ open: false });
  Card.open('sess-1', { reason: 'slash-send', command: '/status' });
  const dom = Card.__dom();
  assert.equal(dom.stateText.textContent, Card.COPY.sentWaitingSecs('/status', 0));
  assert.equal(dom.grid.textContent, '', 'the pre-send frame is not painted into the grid');
  advance(2000);
  assert.equal(dom.stateText.textContent, Card.COPY.sentWaitingSecs('/status', 2), 'the seconds advance');
  Card.onTailFrame(frameOf({ seq: 1, validator: 'v1', cols: 160, interactive: SCREEN }));
  assert.equal(Card.__dom().pane.hidden, false, 'the first non-ready frame makes the grid the body');
  assert.equal(Card.__dom().grid.textContent, 'one', 'and paints it');
  assert.equal(Card.__state().sawSendLanded, true);
});

test('30 s with no frame — the seconds advance and exactly one Close Esc was enqueued', () => {
  const { sent, status, advance, pendingTimers } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', interactive: SCREEN }));
  Card.close();
  for (let i = 0; i < 30; i += 1) advance(1000);
  const escs = sent.filter((s) => s.type === 'session.screen_keys' && s.body && s.body.intent === Model.CLOSE_INTENT);
  assert.equal(escs.length, 1, 'exactly one Esc for the whole 30 s — no retry loop, no repeat');
  const lines = status.filter((s) => /waiting for the terminal \(/.test(String(s.text))).map((s) => s.text);
  assert.deepEqual(lines, [0, 1, 2].map((n) => Card.COPY.closePending(n)), 'the seconds advanced once a second');
  assert.equal(pendingTimers(), 0, 'and no timer is left behind');
});

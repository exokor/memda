'use strict';

// @test-inputs: ../public/js/core/phone-prompt.js ../public/m/prompt-card.js ../public/m/prompt-card-triggers.js ../lib/terminal-screen-wire.js ../workers/state-detectors/

// An auto-opened slash-send card for
// a command that draws NO interactive screen (a plain-line command, or one that errors) must not sit on
// "Sent <cmd>. Waiting for the terminal…" for ever. The card's own gate (prompt-card.js:1177) only hides
// it on ready <- NON-ready, so a command whose frames never leave `ready` never closes; the trigger now
// closes it once the send SETTLES (PHONE_PROMPT_CLOSE_SETTLE_MS) with no screen seen.
// Split verbatim out of tests/phone-prompt-triggers.test.js: that file had reached 1562
// lines against the 1500-line cap (file-size-lint), so this material lives here rather than the
// ratchet being raised — the same trap, and the same remedy, as its own earlier split out of
// tests/phone-prompt.test.js.
//
// Tier: unit. Everything here is the model or the real trigger/card modules over the hand-written DOM
// double in tests/helpers/mr-dom-shim.js — no port, no process, no browser. The 390x844 render proof is
// scenarios/mobile-screen-sheet.spec.js (Playwright).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installDocument } = require('./helpers/mr-dom-shim');

// The card reads `document` at load; installing the double first keeps module load and configure() in
// agreement (configure({ document }) would work either way).
installDocument();
const Model = require('../public/js/core/phone-prompt.js');
const Card = require('../public/m/prompt-card.js');
const Triggers = require('../public/m/prompt-card-triggers.js');
// The two cases at the bottom of this file feed the
// trigger machine the REAL `lib/terminal-screen-wire.js` output (the same module the server ships),
// classified by the REAL provider detector — not a hand-written `interactive` bit. Moved verbatim out
// of tests/phone-prompt-triggers.test.js: that file had reached 1557 lines against the
// 1500-line cap (file-size-lint), so the wire cases live here rather than the ratchet being
// raised — the same trap, and the same remedy, as its own earlier split out of the same file.
const { buildScreenWire: buildPhoneWire } = require('../lib/terminal-screen-wire.js');
const { getStateDetector: phoneDetector } = require('../workers/state-detectors');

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

// The wiring below is app.js's own (card fed first, trigger second; the trigger opens the real card).
function mountCardAndTriggers() {
  Card.reset();
  const clock = { ms: 10_000 };
  const mount = document.createElement('div');
  const timers = new Map();
  let tid = 0;
  const setTimer = (fn, ms) => { const id = ++tid; timers.set(id, { fn, at: clock.ms + Number(ms || 0) }); return id; };
  const clearTimer = (id) => timers.delete(id);
  Card.configure({
    document,
    mount,
    deps: { now: () => clock.ms, setTimer, clearTimer, sendWs: () => {}, enqueue: () => ({ id: 'e1' }), getSessionTitle: () => '', getMachine: () => '', onStatus: () => {} },
  });
  const banner = document.createElement('div');
  banner.hidden = true;
  const instance = Triggers.createTriggers();
  instance.configure({
    deps: {
      model: Model, now: () => clock.ms, document, bannerElement: () => banner,
      openCard: (id, opts) => Card.open(id, opts),
      isCardOpen: (id) => Card.wantsScreen(id) === true,
      closeCard: (id) => Card.dismiss(id),
      getActiveDetailSessionId: () => 'sess-1',
      resubscribeTail: () => {},
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    },
  });
  const advance = (ms) => {
    clock.ms += Number(ms || 0);
    for (const [id, timer] of [...timers]) if (timer.at <= clock.ms) { timers.delete(id); timer.fn(); }
  };
  const feed = (frame) => { Card.onTailFrame(frame); instance.onTailFrame(frame); }; // app.js order
  return { clock, instance, advance, feed, banner };
}

const readyFrame = (seq, fingerprint) => frameOf({ seq, fingerprint: fingerprint || `r${seq}`, validator: 'ready', interactive: { active: false, reason: null, screenClass: 'ready' } });
const panelFrame = (seq, fingerprint) => frameOf({ seq, fingerprint: fingerprint || `p${seq}`, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' } });
const workingFrame = (seq, fingerprint) => frameOf({ seq, fingerprint: fingerprint || `w${seq}`, validator: 'working', interactive: { active: false, reason: null, screenClass: 'working' } });

test('PhonePrompt.slashCardIdleExit — false until the send settles, false once a screen was seen', () => {
  assert.equal(Model.slashCardIdleExit({ slashSend: false, sawScreen: false, elapsedMs: 10 ** 9 }), false, 'not a slash send');
  assert.equal(Model.slashCardIdleExit({ slashSend: true, sawScreen: true, elapsedMs: 10 ** 9 }), false, 'a screen appeared');
  assert.equal(Model.slashCardIdleExit({ slashSend: true, sawScreen: false, elapsedMs: 0 }), false, 'not yet settled');
  assert.equal(Model.slashCardIdleExit({ slashSend: true, sawScreen: false, elapsedMs: Model.PHONE_PROMPT_CLOSE_SETTLE_MS }), true, 'settled with no screen');
});

test('a plain-line slash send leaves no open card within the bound (before the fix it stayed open)', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  assert.equal(instance.noteSlashSend('sess-1', '/say-ok'), true);
  feed(readyFrame(1, 'pre'));
  assert.equal(Card.isOpen(), true, 'the card opens on the pre-send composer frame');
  assert.equal(Card.__dom().stateText.textContent, Card.COPY.sentWaitingSecs('/say-ok', 0), 'and names the real command');
  feed(readyFrame(2, 'post'));
  assert.equal(Card.isOpen(), true, 'still inside the settle bound');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.isOpen(), false, 'a screen-less slash send closes its own card within the bound');
});

test('a real panel cancels the idle-exit reflex and the card still closes on its own return to ready', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  instance.noteSlashSend('sess-1', '/status');
  feed(readyFrame(1, 'pre'));
  feed(panelFrame(2, 'panel'));
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS * 3);
  assert.equal(Card.isOpen(), true, 'a panel keeps the card up past the bound');
  feed(readyFrame(3, 'after'));
  assert.equal(Card.isOpen(), false, 'and the card closes itself when the panel returns to ready');
});

test('a hand-opened card is never closed by the idle-exit reflex', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  instance.noteSlashSend('sess-1', '/say-ok');
  feed(readyFrame(1, 'pre'));
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.isOpen(), false, 'the auto-opened card closed');
  instance.showTerminal('sess-1');
  assert.equal(Card.isOpen(), true, 'the owner reopened it by hand');
  feed(readyFrame(2, 'post'));
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS * 3);
  assert.equal(Card.isOpen(), true, 'a hand-opened card is the owner\'s — nothing closes it');
});

// ── A panel that draws AFTER the idle-exit ───────────────────────────────────────────────────────
// The idle-exit closes an auto-opened slash card when no screen has shown inside the settle bound. A
// panel can still draw later (the CLI is slow, or the panel loads data first), which leaves the owner
// looking at a card with no content yet. The reflex remembers the send IT closed and the ONE
// real-screen frame inside the same window re-opens the card once. Facts and class only: no command,
// provider or screen phrase anywhere.
test('PhonePrompt.openDecision re-opens only a reflex-closed send, only on a real screen', () => {
  const base = { nowMs: 10_100, slashSentAt: 10_000, lastAutoOpenedFor: 10_000, cardOpen: false };
  assert.equal(Model.openDecision({ ...base, interactiveActive: true, idleExitedFor: 0 }), 'none',
    'a send already opened once is never re-opened — the reflex did not close it');
  assert.equal(Model.openDecision({ ...base, interactiveActive: true, idleExitedFor: 10_000 }), 'open',
    'the reflex closed this send and a real screen arrived: re-open');
  assert.equal(Model.openDecision({ ...base, interactiveActive: false, idleExitedFor: 10_000 }), 'none',
    'the reflex closed this send but no screen arrived: never re-open');
  assert.equal(Model.openDecision({ ...base, interactiveActive: true, idleExitedFor: 10_000, screenClass: 'working' }), 'none',
    'a working frame is never evidence of a screen');
  assert.equal(Model.openDecision({ ...base, interactiveActive: true, idleExitedFor: 10_000, cardOpen: true }), 'none',
    'an open card is the owner\'s');
});

test('a panel that draws AFTER the idle-exit re-opens the card exactly once', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  const opens = [];
  instance.configure({ deps: { openCard: (id, opts) => { opens.push(String((opts && opts.reason) || '')); Card.open(id, opts); } } });
  instance.noteSlashSend('sess-1', '/slow-panel');
  feed(readyFrame(1, 'pre'));
  assert.deepEqual(opens, ['slash-send'], 'the auto-open happens once, on the composer frame');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.isOpen(), false, 'no screen inside the bound: the reflex closed the card');
  feed(panelFrame(2, 'late')); // t + settle: the real panel finally draws, still inside the window
  assert.deepEqual(opens, ['slash-send', 'slash-send'], 'the late panel re-opens the card once');
  assert.equal(Card.isOpen(), true, 'and the card is up');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS * 3);
  feed(panelFrame(3, 'late-2'));
  assert.deepEqual(opens, ['slash-send', 'slash-send'], 'a second panel frame never re-opens it again');
  assert.equal(Card.isOpen(), true, 'the re-opened card is the real one and stays for its panel');
});

test('ready and working frames after the idle-exit never re-open the card', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  const opens = [];
  instance.configure({ deps: { openCard: (id, opts) => { opens.push(String((opts && opts.reason) || '')); Card.open(id, opts); } } });
  instance.noteSlashSend('sess-1', '/say-ok');
  feed(readyFrame(1, 'pre'));
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.isOpen(), false, 'the reflex closed it');
  feed(readyFrame(2, 'r2'));
  feed(workingFrame(3, 'w3'));
  feed(readyFrame(4, 'r4'));
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS * 2);
  assert.equal(Card.isOpen(), false, 'a plain ready/working frame never re-opens the card');
  assert.deepEqual(opens, ['slash-send'], 'and the trigger opened it exactly once for this send');
});

test('a card the OWNER closed never re-opens on a later panel', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  const opens = [];
  instance.configure({ deps: { openCard: (id, opts) => { opens.push(String((opts && opts.reason) || '')); Card.open(id, opts); } } });
  instance.noteSlashSend('sess-1', '/say-ok');
  feed(readyFrame(1, 'pre'));
  assert.deepEqual(opens, ['slash-send']);
  Card.dismiss(); // the owner tapped ‹ Back (the card's one hide path, sending no key)
  assert.equal(Card.isOpen(), false, 'the owner hid the card');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS); // the reflex timer fires, but the card is not ours to close
  feed(panelFrame(2, 'panel'));
  assert.deepEqual(opens, ['slash-send'], 'the reflex never re-opens a card the owner closed');
  assert.equal(Card.isOpen(), false, 'and the panel raises no card either');
});

// ── The reflex close must not drop the styled-screen opt-in ───────────────────────────────────────
// `hideCard` re-subscribes through app.js, which asks for `screen: true` only while `wantsScreen` is
// true. The earlier fix closed the card and left `openedFor === sentAt`, so that read was false and the phone
// opted OUT of styled screens exactly when it needed them to see a late panel — the reopen could never
// fire in the real app. The fix keeps the opt-in alive through the reflex close (and re-arms the window
// timer so it still drops at the owner's window end).
test('the styled-screen opt-in survives the reflex close and drops when the window ends', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  const refreshes = [];
  instance.configure({ deps: { resubscribeTail: (id) => refreshes.push(id) } });
  instance.noteSlashSend('sess-1', '/slow-panel');
  feed(readyFrame(1, 'pre'));
  assert.equal(Card.isOpen(), true, 'auto-opened on the composer frame');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.isOpen(), false, 'the reflex closed the card');
  assert.equal(instance.wantsScreen('sess-1'), true,
    'the phone KEEPS its styled-screen opt-in, so a late panel can still be seen');
  advance(Model.SLASH_AUTO_OPEN_WINDOW_MS);
  assert.equal(instance.wantsScreen('sess-1'), false, 'the opt-in drops when the owner\'s window ends');
  assert.ok(refreshes.length >= 1, 'the re-armed window timer sent the drop frame at expiry');
});

test('a card the OWNER closed drops the opt-in — no reopen path', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  instance.noteSlashSend('sess-1', '/say-ok');
  feed(readyFrame(1, 'pre'));
  Card.dismiss(); // the owner tapped ‹ Back before the reflex could fire
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(instance.wantsScreen('sess-1'), false,
    'an owner close never keeps the styled-screen opt-in');
});

// ── The reflex owns ONLY a card it opened for a slash send ─────────────────────────────────────────
// `act()` used to mark every `'open'` with `openedFor = sentAt`, and `trackSlashExit` read that as "the
// trigger auto-opened this for a slash send". A REFUSAL open (`noteRefusal` — the card the
// server puts up to show what the terminal is stuck on) therefore inherited a stale send's reflex: the
// settle timer was already past due, so it fired in ~1 ms and silently closed the refusal card.
test('the reflex never closes a card a REFUSAL opened', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  const opens = [];
  instance.configure({ deps: { openCard: (id, opts) => { opens.push(String((opts && opts.reason) || '')); Card.open(id, opts); } } });
  instance.noteSlashSend('sess-1', '/say-ok');
  feed(readyFrame(1, 'pre'));
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.isOpen(), false, 'the reflex closed the slash card');
  // The send is never cleared when its window closes, so it is still there for the refusal to inherit.
  assert.equal(instance.noteRefusal('sess-1', 'session_waiting_for_approval'), 'open');
  assert.deepEqual(opens, ['slash-send', 'refusal'], 'the server\'s refusal card is up');
  feed(readyFrame(2, 'post-refusal')); // a non-interactive tail frame: the old guard armed the reflex here
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS * 3);
  assert.equal(Card.isOpen(), true, 'the refusal card is the server\'s — the reflex never closes it');
  assert.deepEqual(opens, ['slash-send', 'refusal'], 'and it is never re-opened by the reflex either');
});

test('a send outside the auto-open window never arms the reflex', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  instance.noteSlashSend('sess-1', '/say-ok');
  advance(Model.SLASH_AUTO_OPEN_WINDOW_MS + 1); // the owner's window closes with no frame at all
  assert.equal(instance.noteRefusal('sess-1', 'session_waiting_for_approval'), 'open');
  assert.equal(Card.isOpen(), true, 'the refusal card is up');
  feed(readyFrame(1, 'after-window'));
  assert.equal(instance.__state().settleTimers.size, 0, 'a stale send arms no reflex at all');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS * 3);
  assert.equal(Card.isOpen(), true, 'and nothing closes the card outside the owner\'s window');
});

// ── The licence is checked at FIRE time, not only at arm time ──────────────────────────────────
// (f)/(g) disarm at arm time. This is the race they miss: the reflex is armed by a genuine slash-send
// auto-open, the card is then hidden WITHOUT the trigger being told (owner `‹ Back`, or the card's own
// ready gate — app.js wires no `onCardClose`), and a refusal opens the card before the settle time. The
// stale timer was still pending, so it fired and closed the server's refusal card
// (and set `idleExitedFor` for a send the reflex never closed). `fire()` now re-checks the licence.
test('a pending reflex never fires onto a refusal card opened after an owner dismiss', () => {
  const { instance, advance, feed } = mountCardAndTriggers();
  instance.noteSlashSend('sess-1', '/say-ok');
  feed(readyFrame(1, 'pre'));
  assert.equal(Card.isOpen(), true, 'the slash send auto-opened the card');
  assert.equal(instance.__state().settleTimers.size, 1, 'and armed its idle-exit reflex');
  Card.dismiss(); // the owner taps ‹ Back before the settle time — the trigger is never told
  assert.equal(Card.isOpen(), false, 'the owner hid the auto-opened card');
  assert.equal(instance.noteRefusal('sess-1', 'session_waiting_for_approval'), 'open');
  assert.equal(Card.isOpen(), true, 'the server\'s refusal card is up before the settle time');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS * 3);
  assert.equal(Card.isOpen(), true, 'the stale reflex timer never closes the refusal card');
  assert.equal(instance.__state().idleExitedFor.get('sess-1'), undefined, 'and it never licenses a re-open either');
});

// ── Close on a READY/WORKING screen is a local hide ────────────────────────────
// The owner opens the Terminal sheet BY HAND through the app's real manual
// entry point (`CTMPromptCardTriggers.showTerminal` -> `openCard(id,'manual')`) while a turn is running;
// the turn then ends and a `terminal-tail` frame arrives whose screen class is `ready` with `prompt: null`.
// prompt-card.js's onTailFrame hides only cards the phone AUTO-opened for a slash window, so a
// hand-opened sheet stays up showing the ready body. The rule (close()): a frame that is
// NOT a prompt — screen class `ready` or `working` — hides the sheet ON THE TAP ITSELF and sends NOTHING.
//   (1) the sheet closes on the phone AT ONCE, synchronously on the click, with no reply and no frame;
//   (2) nothing is sent to the server: no key can land, and a stale frame can never let the server's
//        live-screen check write Esc into a menu the phone is not showing (the server's own Close on
//        ready/working is a no-op anyway — lib/api/remote-screen-input.js `_closeSettled`).
// A frame that IS a prompt keeps today's guarded path: one Esc on `session.screen_keys`, settled from the
// server's own outcome. The frames are the harness's own `workingFrame`/`readyFrame`: their
// `interactive.screenClass` + `validator` are exactly what the working / ready wires ship
// in tests/screen-wire-generic.test.js, which is all the card reads (the phone never re-derives the
// class from screen text). `readyFrame` also carries `prompt: null` — the ready screen's own shape.
//
// The real listeners: recording enqueue + composer status, on top of the idle-exit harness.
function mountHandOpenCard() {
  const h = mountCardAndTriggers();
  const sent = [];
  const status = [];
  Card.configure({ deps: {
    enqueue: (type, body, opts) => { sent.push({ type, body, opts }); return { id: `e${sent.length}` }; },
    onStatus: (text, kind) => { status.push({ text, kind }); },
  } });
  return { ...h, sent, status };
}

test('hand-open: the ready frame keeps the sheet up, then Close hides it AT ONCE with nothing sent', () => {
  const { instance, sent, status, feed } = mountHandOpenCard();
  const working = workingFrame(1, 'incident');
  const ready = readyFrame(2, 'incident-ready');
  // The incident's own classes (the card reads exactly these fields).
  assert.deepEqual(working.screen.interactive, { active: false, reason: null, screenClass: 'working' });
  assert.equal(working.screen.validator, 'working');
  assert.deepEqual(ready.screen.interactive, { active: false, reason: null, screenClass: 'ready' });
  assert.equal(ready.screen.validator, 'ready');
  assert.equal(ready.screen.prompt, null, 'a ready screen carries no prompt (rule 1)');

  // (1) the owner opens the sheet BY HAND through the app's real manual entry point.
  assert.equal(instance.showTerminal('sess-1'), true, 'the manual entry point opens the card');
  assert.equal(Card.isOpen(), true, 'the sheet is up');
  assert.equal(Card.__state().reason, 'manual', 'a manual open, not a slash-send auto-open');

  // (2) the turn is running: a working frame arrives and the card holds its class.
  feed(working);
  assert.equal(Card.isOpen(), true, 'the sheet stays up on the working screen');
  assert.equal(Card.__state().screenClass, 'working');
  feed(working); // a second plain working frame must not kick the card either
  assert.equal(Card.isOpen(), true, 'a repeated working frame leaves the hand-opened sheet up');

  // (3) the turn ends: the ready frame arrives (prompt null) — the hand-opened sheet stays.
  feed(ready);
  assert.equal(Card.isOpen(), true, 'a HAND-opened sheet is NOT auto-hidden on returning to ready');
  assert.equal(Card.__state().screenClass, 'ready');
  assert.equal(Card.__state().prompt, null);
  assert.equal(sent.length, 0, 'no request was sent to reach the ready body');

  // (4) the owner taps Close — the real DOM listener on the always-visible control.
  Card.__dom().close.click();
  // A ready frame is no prompt, so the sheet hides on
  // the tap ITSELF and NOTHING is sent — no reply to wait on, no frame needed, no key that could land.
  assert.equal(Card.isOpen(), false, 'R1: the sheet hides synchronously on the click');
  assert.equal(sent.length, 0, 'R2: a ready frame sends NOTHING to the outbox');
  assert.equal(Card.__state().closeState, 'closed', 'the same settled marker the server path writes');
  assert.equal(status[status.length - 1].text, Card.COPY.closeAlreadyClosed, 'the already-closed copy');
});

test('hand-open: Close on a WORKING frame hides at once and sends nothing (no reply is ever delivered)', () => {
  const { instance, sent, status, feed } = mountHandOpenCard();
  instance.showTerminal('sess-1');
  feed(workingFrame(1, 'incident'));
  assert.equal(Card.__state().screenClass, 'working');
  Card.__dom().close.click();
  assert.equal(Card.isOpen(), false, 'R1: the sheet hides synchronously, with no reply ever delivered');
  assert.equal(sent.length, 0, 'R2: a working frame sends NOTHING');
  assert.equal(Card.__state().closeState, 'closed');
  assert.equal(status[status.length - 1].text, Card.COPY.closeAgentWorking, 'the working copy');
});

test('hand-open: Close on a PROMPT frame keeps the guarded path — one Esc, then the reply hides it', () => {
  const { instance, sent, feed } = mountHandOpenCard();
  instance.showTerminal('sess-1');
  // A real menu: class `prompt` with rows, so the frame IS a prompt.
  feed(frameOf({
    seq: 1, fingerprint: 'menu', validator: 'prompt:aa',
    interactive: { active: true, reason: 'blocking_prompt', screenClass: 'prompt' },
    prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 },
  }));
  assert.equal(Card.__state().screenClass, 'prompt');
  Card.__dom().close.click();
  assert.equal(sent.length, 1, 'a prompt keeps today\'s guarded path: exactly one envelope');
  assert.equal(sent[0].type, 'session.screen_keys');
  assert.deepEqual(sent[0].body.keys, ['esc']);
  assert.equal(sent[0].body.intent, 'close', 'Close names its intent so the server decides it');
  assert.equal(Card.isOpen(), true, 'the card stays up pending the server outcome');
  assert.equal(Card.__state().closeState, 'pending');
  // The server's own outcome is what hides it — never a local hide for a prompt.
  Card.onOutboxResult(
    { type: 'session.screen_keys', sessionId: 'sess-1', actionKey: Card.__state().closeActionKey },
    { result: { result: { ok: true, delivered: true, outcome: 'already_closed', input_effect: 'none' } } },
  );
  assert.equal(Card.isOpen(), false, 'the server reply hides it');
  assert.equal(Card.__state().closeState, 'closed');
});

// ── These screens decide 'none' ─────────────────
// The banner/no-banner verdict is `PhonePrompt.openDecision`, read by the trigger machine's
// `onTailFrame`. These two cases feed that decision the production `buildScreenWire` output — frames of
// the shape these screens draw — so a future change to the wire's class (a false `prompt`) or to its
// `interactive.active` bit fails here rather than only in a screenshot. Every row value below is
// SYNTHETIC — the spinner, the idle summary, the update-check line and the footers are all invented
// here, never a capture. Neither the idle screen nor the
// in-flight turn may raise a banner or open the sheet. Moved out of
// tests/phone-prompt-triggers.test.js. The idle-exit harness opens the production card
// (`openCard -> Card.open`), so "no sheet" is read as `Card.isOpen() === false`; its banner element is
// the same `bannerElement()` double the triggers harness used, now returned from the mount.
const WIRE_OPTS = { detector: phoneDetector('claude'), agentRequiresReadyPrompt: true };
const HORIZONTAL_RULE = '─'.repeat(74);
function phoneSnap(lines) {
  return {
    cols: 80, rows: lines.length, buffer: 'normal',
    cursor: { x: 0, y: 0, visible: true },
    modes: { bracketedPaste: false, appCursor: false },
    lines, wrapped: lines.map(() => false), oscLinks: [], fingerprint: 'fp-reflex',
  };
}
function replyRows() {
  return [
    [['● ', 0, 153, null], ['The index rebuild finished before the batch window closed. … the export job’s timer ran out', 0, null, null]],
    [['  without a report, so I restarted it … the nightly check found', 0, null, null]],
    [['  nothing new to review.', 0, null, null]],
  ];
}

test('the idle screen (wire shape) decides none — no banner, no sheet', () => {
  const screen = buildPhoneWire(phoneSnap([
    ...replyRows(),
    [['✻ Sifted for 14s · done 11:41 PM', 0, null, null]],
    [[' '.repeat(30) + '✗ Sample update check failed · run the example tool to fetch a newer build now', 0, 196, null]],
    [[HORIZONTAL_RULE, 0, null, null]],
    [['❯ ', 0, null, null]],
    [[HORIZONTAL_RULE, 0, null, null]],
    // The synthetic idle footer.
    [['  ⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now', 0, null, null]],
  ]), WIRE_OPTS);
  assert.deepEqual(screen.interactive, { active: false, reason: null, screenClass: 'ready' });
  assert.equal(screen.prompt, null, 'a ready screen is not a menu');
  const { instance, banner } = mountCardAndTriggers();
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 1, screen }), 'none');
  assert.equal(banner.hidden, true, 'no banner on the idle screen');
  assert.equal(Card.isOpen(), false, 'no sheet on the idle screen');
});

test('the working screen (wire shape) decides none — no banner, no sheet', () => {
  const screen = buildPhoneWire(phoneSnap([
    ...replyRows(),
    [['· Rummaging… (12s · ↓ 2.632k tokens · thought for 34s)', 0, null, null]],
    [[HORIZONTAL_RULE, 0, null, null]],
    [['❯', 0, null, null]],
    [[HORIZONTAL_RULE, 0, null, null]],
    [['  ⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now · ⧉ 5 · esc to interrupt · 7 feedback drafts', 0, null, null]],
  ]), WIRE_OPTS);
  assert.deepEqual(screen.interactive, { active: false, reason: 'working', screenClass: 'working' });
  assert.equal(screen.prompt, null, 'a working turn is not a menu');
  const { instance, banner } = mountCardAndTriggers();
  assert.equal(instance.onTailFrame({ id: 'sess-1', seq: 1, screen }), 'none');
  assert.equal(banner.hidden, true, 'no banner on the working screen');
  assert.equal(Card.isOpen(), false, 'no sheet on the working screen');
});

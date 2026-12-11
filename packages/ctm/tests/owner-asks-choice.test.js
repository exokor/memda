'use strict';
// @test-inputs: ../lib/owner-asks.js ../lib/owner-asks-decide.js ../server/parts/30-wait-state.js ../lib/terminal-choice.js ../lib/api/owner-asks.js ../lib/api/remote-sessions/parts/02-functions.js ../public/js/core/owner-asks-inbox.js

// Answering a single-select terminal choice from the "need you" inbox.
//
//   producer  lib/owner-asks.js       `ownerAskChoiceFromMenu` decides whether a parsed menu is
//                                     answerable inline (single-select, ≤ 9 options); `choiceAsks`
//                                     carries it on the item as `choice` + `actions:['choose','open']`
//   capture   server/parts/30-wait-state.js  the reconcile path already holds the cleaned viewport,
//                                     so the menu is parsed there (`_captureChoiceMenu`) and cleared
//                                     wherever the wait clears / the reason stops being `choice`
//   decide    lib/owner-asks-decide.js  `choose` rides the ONE decide route: locally it runs the
//                                     owning machine's own `_selectRemoteTerminalChoice`, and a foreign
//                                     machine gets the same body forwarded byte-exact
//
// Tier: unit. No server, no port, no db, no PTY, no clock: the producers are pure, the decide deps are
// counted fakes, and the wait-state capture is driven through its exported seam with `server/state.js`'s
// real `S.terminalChoice` binding (server/init/02.js:499) installed — the same in-process pattern
// tests/session-wait-clear-route.test.js uses. The server-side cases live here; the client half is
// appended to tests/owner-asks-inbox.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ownerAsks = require('../lib/owner-asks');
const { createOwnerAskDecider, validateDecideBody } = require('../lib/owner-asks-decide');
const { OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');
const S = require('../server/state');
const waitState = require('../server/parts/30-wait-state');

const SELF = 'hub-a';
const BOX = 'box-b';
const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });
// The owner a same-origin hub browser is (lib/program/owner-auth.js).
const BROWSER = () => ({ ok: true, client: 'browser:cors' });

// A real Claude Code AskUserQuestion widget, reassembled the way the reconcile path holds it: the
// question line, the numbered options with the highlight marker, and the key-hint footer. Kept as text
// (not a JSON fixture) because that is exactly what `_captureChoiceMenu` is handed.
const QUESTION_VIEWPORT = [
  'Which agent should handle this?',
  '',
  '❯ 1. Claude Code',
  '  2. Codex',
  '  3. Both',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');
// The same widget with a free-text meta-option — the shape the row must refuse to answer inline.
const QUESTION_VIEWPORT_WITH_FREE_TEXT = [
  'Which agent should handle this?',
  '',
  '❯ 1. Claude Code',
  '  2. Codex',
  '  3. Type something',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

const parsedMenu = (text) => require('../lib/terminal-choice').extractTerminalChoice(text);

function menuOf(options, overrides = {}) {
  return {
    kind: 'numbered',
    fingerprint: 'f74c45ac',
    title: 'Which agent should handle this?',
    requiresSubmit: false,
    options,
    ...overrides,
  };
}

function optionsOf(count) {
  return Array.from({ length: count }, (unused, index) => ({ value: String(index + 1), label: 'Option ' + (index + 1) }));
}

// ---------------------------------------------------------------------------------------------
// The producer's "is this menu answerable from a row?" predicate
// ---------------------------------------------------------------------------------------------

test('a 3-option single-select menu yields 3 options with value and label', () => {
  const choice = ownerAsks.ownerAskChoiceFromMenu(parsedMenu(QUESTION_VIEWPORT));
  assert.equal(choice.fingerprint, parsedMenu(QUESTION_VIEWPORT).fingerprint);
  assert.equal(choice.title, 'Which agent should handle this?');
  assert.deepEqual(choice.options, [
    { value: '1', label: 'Claude Code' },
    { value: '2', label: 'Codex' },
    { value: '3', label: 'Both' },
  ]);
});

test('checkbox / freeText / requiresSubmit / 0 or 10 options / a non-menu all yield null', () => {
  const usable = { value: '1', label: 'Yes' };
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(null), null);
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(undefined), null);
  assert.equal(ownerAsks.ownerAskChoiceFromMenu('nonsense'), null);
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf([], {})), null, '0 options is not a question');
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf(optionsOf(10))), null, '> 9 options is a wall of buttons');
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf([usable], { requiresSubmit: true })), null, 'submit needs a form');
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf([{ ...usable, checkbox: true }])), null, 'multi-select needs a form');
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf([{ ...usable, freeText: true }])), null, 'free text needs a form');
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf([null])), null, 'a non-object option is no menu at all');
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf([{ value: '   ', label: 'x' }])), null, 'an option with no value is not postable');
  // The real widget: "Type something." parses to freeText, so the whole menu stays Open-only.
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(parsedMenu(QUESTION_VIEWPORT_WITH_FREE_TEXT)), null);
  // 9 options is still answerable — the cap is inclusive.
  assert.equal(ownerAsks.ownerAskChoiceFromMenu(menuOf(optionsOf(9))).options.length, 9);
});

test('labels, values, fingerprint and title are bounded, and whitespace is collapsed', () => {
  const choice = ownerAsks.ownerAskChoiceFromMenu(menuOf(
    [{ value: '  ' + 'v'.repeat(60) + '  ', label: '  line one\n\tline two  ' + 'x'.repeat(200) }],
    { fingerprint: 'f'.repeat(300), title: '  t  '.repeat(200) },
  ));
  assert.equal(choice.options[0].value.length, 40, 'the value cap matches the decide route’s DECIDE_VALUE_MAX');
  assert.equal(choice.options[0].label.length, 80);
  assert.ok(choice.options[0].label.startsWith('line one line two x'), 'newlines and runs of spaces collapse to one space');
  assert.equal(choice.fingerprint.length, 200);
  assert.equal(choice.title.length, 160, 'TITLE_MAX');
});

// ---------------------------------------------------------------------------------------------
// choiceAsks carries the menu (and only when the session really is waiting on a choice)
// ---------------------------------------------------------------------------------------------

function choiceSession(overrides = {}) {
  return {
    id: 'sess-1',
    _waitingForInput: true,
    _waitingForInputReason: 'choice',
    _waitingForInputAt: 1_700_000_000_000,
    _waitingForInputMessage: 'Which agent should handle this?',
    label: 'calibration',
    ...overrides,
  };
}

test('a session with a captured menu emits choice + actions [choose, open] and the menu’s title', () => {
  const menu = ownerAsks.ownerAskChoiceFromMenu(parsedMenu(QUESTION_VIEWPORT));
  // A session-scoped source answers `{items, observedSessionIds}`.
  const { items: [item] } = ownerAsks.choiceAsks({
    sessions: [choiceSession({ _waitingForInputChoice: menu })],
    machine: SELF,
    machineName: 'Hub A',
  });
  assert.equal(item.kind, 'choice');
  assert.deepEqual(item.actions, ['choose', 'open']);
  assert.deepEqual(item.choice, menu);
  assert.equal(item.title, 'Which agent should handle this?', 'the menu’s own question wins');
  assert.deepEqual(item.ref, {});
  assert.equal(item.sessionId, 'sess-1');
  assert.equal(item.sessionLabel, 'calibration');
});

test('without a captured menu the item is EXACTLY as it was (open-only, no choice key)', () => {
  const { items: [item] } = ownerAsks.choiceAsks({ sessions: [choiceSession()], machine: SELF, machineName: 'Hub A' });
  assert.deepEqual(item, {
    id: 'choice:sess-1',
    kind: 'choice',
    machine: SELF,
    machineName: 'Hub A',
    sessionId: 'sess-1',
    sessionLabel: 'calibration',
    title: 'Which agent should handle this?',
    detail: '',
    createdAt: 1_700_000_000_000,
    expiresAt: null,
    actions: ['open'],
    ref: {},
  });
  assert.equal('choice' in item, false);
});

test('an unusable capture (free text) and a non-choice reason both stay open-only', () => {
  const unusable = ownerAsks.ownerAskChoiceFromMenu(parsedMenu(QUESTION_VIEWPORT_WITH_FREE_TEXT));
  assert.equal(unusable, null);
  const { items: [freeText] } = ownerAsks.choiceAsks({
    sessions: [choiceSession({ _waitingForInputChoice: unusable })], machine: SELF, machineName: 'Hub A',
  });
  assert.deepEqual(freeText.actions, ['open']);
  assert.deepEqual(ownerAsks.choiceAsks({
    sessions: [choiceSession({ _waitingForInputReason: 'approval', _waitingForInputChoice: menuOf(optionsOf(2)) })],
    machine: SELF, machineName: 'Hub A',
  }).items, [], 'the producer never trusts a menu on a non-choice wait — it emits no choice item at all');
});

test('title falls back to the wait message, then to a generic one, and is bounded', () => {
  const menu = ownerAsks.ownerAskChoiceFromMenu(parsedMenu(QUESTION_VIEWPORT));
  const titleOf = (session) => ownerAsks.choiceAsks({ sessions: [session], machine: SELF, machineName: 'Hub A' }).items[0].title;
  assert.equal(titleOf(choiceSession({ _waitingForInputChoice: { ...menu, title: '' } })), 'Which agent should handle this?');
  assert.equal(titleOf(choiceSession({ _waitingForInputChoice: { ...menu, title: '' }, _waitingForInputMessage: '' })),
    'Waiting for your answer');
  // TITLE_MAX is 160 (lib/owner-asks.js) and a FAST-path title is clamped there, not thrown away.
  assert.equal(titleOf(choiceSession({
    _waitingForInputChoice: { ...menu, title: 'T'.repeat(300) }, _waitingForInputMessage: 'ignored',
  })).length, 160);
});

// ---------------------------------------------------------------------------------------------
// The wait-state capture: the menu the reconcile path parses out of the cleaned viewport
// ---------------------------------------------------------------------------------------------

test('the capture parses a Claude AskUserQuestion viewport and clears with the wait', () => {
  S.terminalChoice = require('../lib/terminal-choice'); // server/init/02.js:499
  const session = choiceSession();
  const captured = waitState._captureChoiceMenu(session, 'choice', QUESTION_VIEWPORT);
  assert.deepEqual(captured, ownerAsks.ownerAskChoiceFromMenu(parsedMenu(QUESTION_VIEWPORT)));
  assert.deepEqual(captured.options.map((option) => option.value), ['1', '2', '3']);
  session._waitingForInputChoice = captured;
  waitState._clearChoiceMenu(session);
  assert.equal(session._waitingForInputChoice, null, 'the freeze and the resume both drop the menu');
});

test('a non-choice reason, a blank viewport and no session all capture nothing', () => {
  S.terminalChoice = require('../lib/terminal-choice');
  assert.equal(waitState._captureChoiceMenu(choiceSession(), 'approval', QUESTION_VIEWPORT), null);
  assert.equal(waitState._captureChoiceMenu(choiceSession(), 'choice', ''), null);
  assert.equal(waitState._captureChoiceMenu(null, 'choice', QUESTION_VIEWPORT), null);
  // The widget captures nothing either, so the item stays Go-to-session only.
  assert.equal(waitState._captureChoiceMenu(choiceSession(), 'choice', QUESTION_VIEWPORT_WITH_FREE_TEXT), null);
});

test('a throwing parser is reported and yields null instead of breaking wait-state', () => {
  const real = S.terminalChoice;
  S.terminalChoice = { extractTerminalChoice() { throw new Error('boom'); } };
  try {
    assert.equal(waitState._captureChoiceMenu(choiceSession(), 'choice', QUESTION_VIEWPORT), null);
  } finally {
    S.terminalChoice = real; // restore: the shared server/state.js object outlives this file
  }
});

test('wiring: the reconcile raise site assigns the capture from the cleaned viewport', () => {
  // The reconcile path itself needs a headless read (server/parts/28-terminal-tail.js) and is therefore
  // not drivable in a unit test; this asserts the WIRING — that the one raising branch assigns the
  // capture from the same cleaned viewport it derives the banner label from (`cleanViewport`,
  // server/parts/30-wait-state.js:745), and never from the raw frame.
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '30-wait-state.js'), 'utf8');
  assert.match(source,
    /session\._waitingForInputChoice = _captureChoiceMenu\(session, session\._waitingForInputReason, cleanViewport\)/);
  assert.match(source, /const cleanViewport = terminalTail\.stripAnsi\(viewportText\)/);
  // Every clear is the shared helper, so no site can leave a stale menu behind: the resume, the
  // wait-clear, the approval-hook raise, and both lane `session.waiting` raisers.
  assert.equal((source.match(/_clearChoiceMenu\(session\);/g) || []).length, 5);
});

// ---------------------------------------------------------------------------------------------
// The LOCAL `choose`: the owning machine's own executor, once, and its answer mapped
// ---------------------------------------------------------------------------------------------

function choiceAsk(overrides = {}) {
  return {
    id: 'choice:sess-1',
    kind: 'choice',
    machine: SELF,
    machineName: 'Hub A',
    sessionId: 'sess-1',
    sessionLabel: 'calibration',
    title: 'Which agent should handle this?',
    detail: '',
    createdAt: 1,
    expiresAt: null,
    actions: ['choose', 'open'],
    choice: { fingerprint: 'f74c45ac', title: 'Which agent should handle this?', options: [{ value: '2', label: 'Codex' }] },
    ref: {},
    ...overrides,
  };
}

function makeDecider(overrides = {}) {
  const calls = { selectChoice: [], forwarded: [], logs: [] };
  const asks = [choiceAsk(), choiceAsk({ id: 'approval:req-1', kind: 'approval', sessionId: 'sess-1', ref: { approvalId: 'req-1' } })];
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    localSnapshot: () => ({ machine: SELF, asks }),
    merged: () => ({ at: 0, machines: [], asks: [] }),
    selectChoice: async (req, sessionId, body) => { calls.selectChoice.push({ req, sessionId, body }); return { ok: true, state: 'resolved' }; },
    catalog: { resolveForwardTarget: () => ({ ok: true, machine: { machineInstanceId: BOX, baseUrl: 'http://box-b' } }) },
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) };
    },
    log: (message) => calls.logs.push(message),
    ...overrides,
  });
  return { decider, calls, asks };
}

const chooseBody = (overrides = {}) => ({
  machine: SELF, id: 'choice:sess-1', decision: 'choose', value: '2', fingerprint: 'f74c45ac', ...overrides,
});

test('a local choose calls deps.selectChoice once and answers 200 {ok,state:resolved}', async () => {
  const { decider, calls } = makeDecider();
  const answer = await decider.decide({ req: REQ, body: chooseBody() });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, { ok: true, state: 'resolved' });
  assert.equal(calls.selectChoice.length, 1, 'exactly one keystroke path');
  // `req` is threaded through the decide call: the decider is built ONCE at boot, so
  // the request that reached the route rides along to `_selectRemoteTerminalChoice` — the same shape the
  // phone's own selectChoice caller passes.
  assert.deepEqual(calls.selectChoice[0], { req: REQ, sessionId: 'sess-1', body: { value: '2', fingerprint: 'f74c45ac' } });
  assert.equal(calls.forwarded.length, 0, 'a local ask is never forwarded');
});

test('choice_stale is 409; any other executor error is 400 carrying that error', async () => {
  const stale = makeDecider({ selectChoice: async () => ({ ok: false, error: 'choice_stale' }) });
  const staleAnswer = await stale.decider.decide({ req: REQ, body: chooseBody() });
  assert.equal(staleAnswer.status, 409);
  assert.deepEqual(staleAnswer.payload, { ok: false, error: 'choice_stale' });

  const moved = makeDecider({ selectChoice: async () => ({ ok: false, error: 'choice_option_not_found' }) });
  const movedAnswer = await moved.decider.decide({ req: REQ, body: chooseBody() });
  assert.equal(movedAnswer.status, 400);
  assert.deepEqual(movedAnswer.payload, { ok: false, error: 'choice_option_not_found' });

  const notLive = makeDecider({ selectChoice: async () => ({ ok: false, error: 'session_not_live' }) });
  const notLiveAnswer = await notLive.decider.decide({ req: REQ, body: chooseBody() });
  assert.equal(notLiveAnswer.status, 400);
  assert.equal(notLiveAnswer.payload.error, 'session_not_live');
});

test('a missing value is 400 value_required, before any executor call', async () => {
  const { decider, calls } = makeDecider();
  const answer = await decider.decide({ req: REQ, body: chooseBody({ value: '   ' }) });
  assert.equal(answer.status, 400);
  assert.deepEqual(answer.payload, { ok: false, error: 'value_required' });
  assert.equal(calls.selectChoice.length, 0);
  assert.equal(validateDecideBody({ machine: SELF, id: 'choice:sess-1', decision: 'choose' }).payload.error, 'value_required');
  assert.equal(validateDecideBody({ machine: SELF, id: 'choice:sess-1', decision: 'choose', value: '2' }), null);
  // Bounded, not refused: the value/fingerprint are clamped exactly like machine/id/decision above.
  const long = validateDecideBody({ machine: SELF, id: 'choice:sess-1', decision: 'choose', value: 'v'.repeat(100) });
  assert.equal(long, null);
});

test('choose on an approval is 400 not_decidable, and a choice still refuses allow/deny', async () => {
  const { decider, calls } = makeDecider();
  const approval = await decider.decide({ req: REQ, body: chooseBody({ id: 'approval:req-1' }) });
  assert.equal(approval.status, 400);
  assert.deepEqual(approval.payload, { ok: false, error: 'not_decidable' });
  const allow = await decider.decide({ req: REQ, body: { machine: SELF, id: 'choice:sess-1', decision: 'allow' } });
  assert.equal(allow.status, 400, 'pre-change behaviour: a choice is not an approval');
  assert.equal(allow.payload.error, 'not_decidable');
  assert.equal(calls.selectChoice.length, 0, 'nothing is executed for a refused kind');
});

test('a build with no selectChoice dep, and a throwing executor, are both 400 (never a false 200)', async () => {
  const undecidable = await makeDecider({ selectChoice: undefined })
    .decider.decide({ req: REQ, body: chooseBody() });
  assert.equal(undecidable.status, 400);
  assert.deepEqual(undecidable.payload, { ok: false, error: 'not_decidable' });

  const { decider, calls } = makeDecider({ selectChoice: async () => { throw new Error('pty gone'); } });
  const failed = await decider.decide({ req: REQ, body: chooseBody() });
  assert.equal(failed.status, 400);
  assert.deepEqual(failed.payload, { ok: false, error: 'choice_failed' });
  assert.equal(calls.logs.length, 1, 'the fault is reported, not swallowed');
});

// ---------------------------------------------------------------------------------------------
// A foreign machine gets the same answer, byte-exact
// ---------------------------------------------------------------------------------------------

test('a foreign choose forwards value + fingerprint byte-exact and relays the owner’s answer', async () => {
  const { decider, calls } = makeDecider();
  const answer = await decider.decide({ req: REQ, body: chooseBody({ machine: BOX }) });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, { ok: true, state: 'resolved', answeredBy: BOX, relayedBy: SELF });
  assert.equal(calls.forwarded.length, 1);
  const forwarded = calls.forwarded[0];
  assert.equal(forwarded.pathname, '/api/owner-asks/decide');
  assert.equal(forwarded.body,
    '{"machine":"box-b","id":"choice:sess-1","decision":"choose","value":"2","fingerprint":"f74c45ac"}',
    'the forward body carries exactly the five fields, in this order — no ttlSec/always');
  assert.deepEqual(JSON.parse(forwarded.body), {
    machine: BOX, id: 'choice:sess-1', decision: 'choose', value: '2', fingerprint: 'f74c45ac',
  });
  assert.equal(calls.selectChoice.length, 0, 'the hub never touches the PTY of another machine');
  // The hub mints its owner assertion for the forward — a choose is not a weaker call than allow.
  assert.ok(String(forwarded.extraHeaders && forwarded.extraHeaders[OWNER_ASSERT_HEADER] || '').length > 0);
});

test('an empty fingerprint is forwarded as an empty string, never dropped', async () => {
  const { decider, calls } = makeDecider();
  await decider.decide({ req: REQ, body: chooseBody({ machine: BOX, value: ' 3 ', fingerprint: '' }) });
  assert.deepEqual(JSON.parse(calls.forwarded[0].body), {
    machine: BOX, id: 'choice:sess-1', decision: 'choose', value: '3', fingerprint: '',
  });
});

test('an allow/deny forward body is untouched by the choose fields', async () => {
  const { decider, calls } = makeDecider();
  await decider.decide({ req: REQ, body: { machine: BOX, id: 'approval:req-9', decision: 'deny' } });
  assert.equal(calls.forwarded[0].body, '{"machine":"box-b","id":"approval:req-9","decision":"deny"}');
});

// ---------------------------------------------------------------------------------------------
// The server half: the boot wiring itself
// ---------------------------------------------------------------------------------------------

test('wiring: lib/api/owner-asks.js builds the decider with the remote-session choice executor', () => {
  // The client half is in tests/owner-asks-inbox.test.js; this is the one line that connects the
  // route's `choose` to the keystroke path (lib/api/owner-asks.js is not required here: it pulls in
  // lib/api-router, which tools/classify-test-tier.js reads as an integration signal).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'owner-asks.js'), 'utf8');
  assert.match(source,
    /selectChoice: \(req, sessionId, body\) => S\._selectRemoteTerminalChoice\(req, sessionId, body, \{ type: 'owner-ask\.choose', id: '' \}\)/);
  // The decision rides the existing route — no second endpoint grew beside it.
  assert.match(source, /\{ method: 'POST', path: '\/api\/owner-asks\/decide', handler:/);
  assert.equal(/path: '\/api\/owner-asks\/(choose|select|answer)'/.test(source), false);
});

// A regression (dev browser run): `choose` answered 400 choice_failed because
// `S._selectRemoteTerminalChoice` was never assigned — the decide tests inject the dep, so only the
// boot wiring can catch it.
test('the server boot puts the choice executor on S for the decide route', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '14.js'), 'utf8');
  assert.match(src, /^S\._selectRemoteTerminalChoice = remoteTerminal\._selectRemoteTerminalChoice;/m);
  const part = require('../server/parts/13-remote-terminal');
  assert.equal(typeof part._selectRemoteTerminalChoice, 'function');
});

'use strict';

// The phone's two
// SCREEN input envelopes — `session.screen_keys` and `session.screen_text`.
//
// The closed key table and its two cursor-key encodings (lib/screen-keys.js)
// Pasted text: control characters stripped, bracketed paste only when the screen asked
// A stale `seen_validator` writes nothing and schedules one flush
// No durable row carries the text; the receipt proves it by sha256 + length (real store + DB)
//
// Re-keys the precondition
// on the WEAK VALIDATOR (the screen class, plus the prompt rows and highlight for a menu) instead of
// the viewport fingerprint, and adds the server-decided Close:
// Close against a churning screen writes one Esc; on `ready`/`working` it writes nothing
// A row tap is admitted while the prompt rows are stable; a moved highlight is `screen_changed`
// Text/keys on a `working` screen are refused `agent_working` with 0 bytes; Interrupt stands
//
// The "no command/provider/phrase literal" scan over lib/screen-keys.js and the handler lives in
// tests/screen-wire-generic.test.js, beside the rest of that scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { encodeScreenKeys, sanitizeScreenText, encodeScreenText, encodeScreenClick,
  SCREEN_KEYS, MAX_KEYS, MAX_TEXT_LENGTH, PHONE_PROMPT_INTERRUPT_REPEAT_MS }
  = require('../lib/screen-keys');
const screenInput = require('../lib/api/remote-screen-input');
// The same wire the handler classifies with, so a case can read off the phone's `seen_validator`
// (exactly what the phone reads from its frame) instead of hard-coding a hash.
const { buildScreenWire } = require('../lib/terminal-screen-wire');
// The REAL provider detectors, so the Close case classifies the screen exactly as the
// live server does (no stub).
const { getStateDetector } = require('../workers/state-detectors');
const remoteCommandStore = require('../lib/remote-command-store');
const protocol = require('../lib/remote-relay-protocol');
const relayStore = require('../lib/remote-relay-store');
const S = require('../lib/api/remote-sessions/state');
// The two server seams the handler writes through, exactly as `server/init/14.js` composes them into
// `S._deps` (late-bound lambdas): the harness below installs the lambdas, so replacing either module
// export — which every test here does — drives the handler without a server. The session lookup is
// injected too, so this file needs no server-state import (which would classify it as integration).
const getHeadless = require('../server/parts/08-get-headless');
const terminalTail = require('../server/parts/28-terminal-tail');
// The tail module's own two follow-ups from the review — in the block at the end of this
// file. They live here, not in their own spec, because this file ALREADY requires both
// server/parts/08-get-headless and server/parts/28-terminal-tail, so the test-reach closure of those
// modules (and of the hubs they drag in) does not grow by a new test node; the alternative host,
// tests/terminal-choice-codex.test.js, names both modules in comments only. `serverS` is the SERVER
// state singleton (the `S` above is this handler module's own state object).
const serverS = require('../server/state');
const wsOutbound = require('../server/parts/01-ws-outbound');
const { waitFor } = require('../../../tools/wait-for');
const { withClonedDb } = require('./helpers/temp-db');

const SESSION_ID = 'sess-screen-1';
const DEVICE_AUTH = Object.freeze({
  authenticated: true,
  source: 'device-token',
  isLoopback: false,
  deviceId: 'device-phone',
  scopes: new Set(['read', 'respond', 'create']),
  stepUpFresh: true,
});

// ── the pure vocabulary ────────────────────────────────────────────────────

test('the key table is closed and the cursor keys follow the screen mode', () => {
  assert.equal(encodeScreenKeys(['up'], { appCursor: true }), '\x1bOA');
  assert.equal(encodeScreenKeys(['up'], { appCursor: false }), '\x1b[A');
  assert.equal(encodeScreenKeys(['down'], { appCursor: true }), '\x1bOB');
  assert.equal(encodeScreenKeys(['right'], { appCursor: true }), '\x1bOC');
  assert.equal(encodeScreenKeys(['left'], { appCursor: true }), '\x1bOD');
  assert.equal(encodeScreenKeys(['home'], { appCursor: false }), '\x1b[H');
  assert.equal(encodeScreenKeys(['home'], { appCursor: true }), '\x1bOH');
  assert.equal(encodeScreenKeys(['end'], { appCursor: false }), '\x1b[F');
  assert.equal(encodeScreenKeys(['down', 'down', 'enter'], { appCursor: false }), '\x1b[B\x1b[B\r');
  for (const name of ['enter', 'esc', 'tab', 'shift_tab', 'backspace', 'space', 'page_up', 'page_down']) {
    assert.equal(typeof SCREEN_KEYS[name], 'string', `${name} is a single byte string`);
  }
  assert.equal(encodeScreenKeys(['enter']), '\r');
  assert.equal(encodeScreenKeys(['esc']), '\x1b');
  assert.equal(encodeScreenKeys(['shift_tab']), '\x1b[Z');
  assert.equal(encodeScreenKeys(['backspace']), '\x7f');
  assert.equal(encodeScreenKeys(['page_up']), '\x1b[5~');
  assert.equal(encodeScreenKeys(['page_down']), '\x1b[6~');
  for (const digit of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']) {
    assert.equal(encodeScreenKeys([digit]), digit, `the ${digit} key types itself`);
  }
  // No control chord can be smuggled through: the table has no `ctrl_c`/`ctrl_d` style name.
  for (const name of Object.keys(SCREEN_KEYS)) {
    assert.equal(/^ctrl/i.test(name), false, `${name} is not a control chord`);
  }
});

test('an unknown key, an empty list and an over-long list are all refused, naming the key', () => {
  assert.deepEqual(encodeScreenKeys(['nope'], {}), { error: 'invalid_screen_key', key: 'nope' });
  assert.deepEqual(encodeScreenKeys([], {}), { error: 'invalid_screen_key', key: '' });
  assert.deepEqual(encodeScreenKeys(['up', 'nope'], { appCursor: true }), { error: 'invalid_screen_key', key: 'nope' });
  const tooMany = Array.from({ length: MAX_KEYS + 1 }, () => 'down');
  assert.deepEqual(encodeScreenKeys(tooMany, {}), { error: 'invalid_screen_key', key: '' });
  assert.equal(encodeScreenKeys(Array.from({ length: MAX_KEYS }, () => 'down'), {}).length, MAX_KEYS * 3);
  assert.deepEqual(encodeScreenKeys('up', {}), { error: 'invalid_screen_key', key: '' });
  for (const inherited of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.deepEqual(encodeScreenKeys([inherited], {}), { error: 'invalid_screen_key', key: inherited });
  }
});

test('unit: control characters are stripped and the result is NFC-normalised', () => {
  assert.equal(sanitizeScreenText('ab\x1b[31mc\n'), 'ab[31mc');
  assert.equal(sanitizeScreenText('a\x00b\x7fc'), 'abc');
  assert.equal(sanitizeScreenText('é'), 'é', 'a combining sequence normalises to one code point');
  assert.deepEqual(sanitizeScreenText(''), { error: 'invalid_screen_text' });
  assert.deepEqual(sanitizeScreenText('\x1b\n'), { error: 'invalid_screen_text' }, 'a control-only paste is empty');
  assert.deepEqual(sanitizeScreenText('x'.repeat(MAX_TEXT_LENGTH + 1)), { error: 'invalid_screen_text' });
  assert.equal(sanitizeScreenText('x'.repeat(MAX_TEXT_LENGTH)).length, MAX_TEXT_LENGTH);
});

test('unit: bracketed paste wraps only when the screen asked for it', () => {
  assert.equal(encodeScreenText('ab\x1b[31mc\n', { bracketedPaste: false }), 'ab[31mc');
  assert.equal(encodeScreenText('ab\x1b[31mc\n', {}), 'ab[31mc');
  assert.equal(encodeScreenText('ab\x1b[31mc\n', { bracketedPaste: true }), '\x1b[200~ab[31mc\x1b[201~');
});

// ── the handler, driven with a stubbed server seam ──────────────────────────────────────

const SCREEN = Object.freeze({
  cols: 40, rows: 4, buffer: 'normal',
  cursor: { x: 0, y: 0, visible: true },
  modes: { bracketedPaste: false, appCursor: false },
  lines: [[['menu', 0, null, null]]], wrapped: [false], oscLinks: [], fingerprint: 'fp-1',
});

// A viewport whose mirror reports SGR mouse tracking — the only state in which a
// click is written. `SCREEN` above keeps the earlier shape (no `mouse` field), which the click gate
// reads as "no mouse input".
const MOUSE_SCREEN = Object.freeze({
  ...SCREEN,
  modes: { bracketedPaste: false, appCursor: false, mouse: { tracking: 'vt200', encoding: 'sgr' } },
});

// The provider state detectors the live classification reads, as the smallest object that
// answers the two predicates `buildInteractive` asks. A detector with NO composer predicate (the base
// detector, `detector: null` above) cannot answer "is a composer drawn" and yields `unknown`.
const readyDetector = () => ({ id: 'stub-ready', detectComposerDrawn: () => true, detectActivelyGenerating: () => false, detectWaitingInput: () => null });
const workingDetector = () => ({ id: 'stub-working', detectComposerDrawn: () => false, detectActivelyGenerating: () => true, detectWaitingInput: () => null });

// `unknown` keeps a STRONG validator — the class is NOT enough, because no
// predicate is published, so `screenValidator` folds the viewport fingerprint back in. The base-detector
// screen (`SCREEN`, `MOUSE_SCREEN`) carries fingerprint `fp-1`, so the phone's value for an unchanged
// one is this. Read it off the wire rather than hard-coding it, so the two can never drift.
const UNKNOWN_VALIDATOR = buildScreenWire(SCREEN, { detector: null, agentRequiresReadyPrompt: true }).validator;

// A Claude-shaped option block — a styled gutter `❯` (rule a) on row 0 over two plain
// rows — so `detectScreenPrompt` folds the class to `prompt` and the weak validator becomes
// `prompt:<hash>` over the three row texts + the selected row. `highlight` moves the gutter, which is
// the one change the validator is meant to catch.
function menuScreen({ highlight = 0, extra = {} } = {}) {
  const options = ['1. Option one', '2. Option two', '3. Option three'];
  const lines = options.map((text, i) => (i === highlight
    ? [['❯ ', 0, 153, null], [text, 0, 246, null]]
    : [['  ' + text, 0, 246, null]]));
  return {
    cols: 40, rows: 5, buffer: 'normal',
    cursor: { x: 0, y: 0, visible: true },
    modes: { bracketedPaste: false, appCursor: false },
    lines, wrapped: lines.map(() => false), oscLinks: [], fingerprint: 'fp-menu',
    ...extra,
  };
}

const ORIGINAL = {
  deps: S._deps,
  readScreen: getHeadless._getHeadlessScreen,
  flush: terminalTail._scheduleTerminalTailFlush,
};

test.after(() => {
  S._deps = ORIGINAL.deps;
  getHeadless._getHeadlessScreen = ORIGINAL.readScreen;
  terminalTail._scheduleTerminalTailFlush = ORIGINAL.flush;
});

// A minimal but honest harness: the session the handler looks up, the ownership blocker (stubbed to
// "nothing to say"), the terminal-target write path, the screen read and the tail flush. Every one of
// them arrives through `S._deps`, so the file drives the handler exactly as the composed server does
// (server/init/14.js) — including the late binding of the two server seams, which the two module
// exports below are replaced through.
//
// The harness also owns the handler's clock (`now`) and clears the two per-session guards —
// last-written frame/`input_seq` row and interrupt repeat window — because the handler module is a
// process singleton shared by every case in this file.
function harness({ screen = SCREEN, writeResult = { ok: true }, blocker = null, session = { id: SESSION_ID }, now = 1_000_000, detector = null, requiresReadyPrompt } = {}) {
  const written = [];
  const flushes = [];
  const diagnostics = [];
  screenInput._internal._reset();
  const clock = { value: now };
  S._deps = {
    remoteRelayProtocol: protocol,
    _remoteTerminalSubmissionBlocker: () => blocker,
    recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
    // The provider state detector the live-screen classification reads. `null` is the base
    // detector (no composer predicate → class `unknown`, validator `UNKNOWN_VALIDATOR`); a case that
    // needs `ready`/`working`/`prompt` installs a stub below.
    getStateDetector: () => detector,
    // The per-session `agentRequiresReadyPrompt` seam the tail path also
    // reads. Installed ONLY when a case names it (`requiresReadyPrompt`); a harness without it exercises
    // the "seam missing → true" fallback in `_requiresReadyPrompt`, which is why every pre-fix case is
    // unchanged.
    ...(requiresReadyPrompt === undefined ? {} : { _remoteTerminalRequiresReadyPrompt: () => requiresReadyPrompt }),
    now: () => clock.value,
    remoteTerminalTarget: {
      captureRemoteTerminalTarget: () => ({ isCurrent: () => true }),
      writeRemoteTerminalInput: async ({ message }) => { written.push(String(message.data)); return writeResult; },
    },
    // The production composition (server/init/14.js), point for point: the session lookup plus the
    // two late-bound server seams, so replacing either module export below still reaches the handler.
    getSession: (id) => (id === SESSION_ID ? session : undefined),
    _getHeadlessScreen: (id, timeoutMs) => getHeadless._getHeadlessScreen(id, timeoutMs),
    _scheduleTerminalTailFlush: (id, delayMs) => terminalTail._scheduleTerminalTailFlush(id, delayMs),
  };
  getHeadless._getHeadlessScreen = async () => screen;
  terminalTail._scheduleTerminalTailFlush = (id, delay) => { flushes.push({ id, delay }); };
  return { written, flushes, diagnostics, clock };
}

test('handler: keys are encoded with the screen mode and written in ONE authenticated write', async () => {
  const h = harness();
  const result = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down', 'down', 'enter'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys', id: 'm-1' });
  assert.deepEqual(result, {
    ok: true, delivered: true, outcome: 'delivered', input_effect: 'typed', keys: ['down', 'down', 'enter'],
    input_seq: 1,
  });
  assert.deepEqual(h.written, ['\x1b[B\x1b[B\r']);
  assert.deepEqual(h.flushes, [{ id: SESSION_ID, delay: 0 }], 'the phone is pushed the screen AFTER the key');
  assert.equal(h.diagnostics.length, 1);
  assert.equal(h.diagnostics[0].event, 'remote-screen-input');
  assert.deepEqual(h.diagnostics[0].details.keys, ['down', 'down', 'enter']);
});

test('handler: the pasted text is written clean, and Enter rides as a second write after the paste', async () => {
  const plain = harness();
  const unwrapped = await screenInput.screenText({}, SESSION_ID, { text: 'ab\x1b[31mc\n', seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_text' });
  assert.equal(unwrapped.ok, true);
  assert.deepEqual(plain.written, ['ab[31mc'], 'no bracketed-paste wrap when the screen did not ask');

  const wrapped = harness({ screen: { ...SCREEN, modes: { bracketedPaste: true, appCursor: false } } });
  const withEnter = await screenInput.screenText({}, SESSION_ID, { text: 'ab\x1b[31mc\n', enter: true, seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_text' });
  assert.equal(withEnter.ok, true);
  assert.deepEqual(wrapped.written, ['\x1b[200~ab[31mc\x1b[201~', '\r'], 'the wrap, then Enter as its own write');
  assert.equal(wrapped.flushes.length, 1);
});

test('a stale seen_validator writes nothing, schedules one flush and records one refusal', async () => {
  // The live screen is the base-detector `unknown` (validator `UNKNOWN_VALIDATOR`, i.e. the class plus
  // its fingerprint); the phone names a validator it read off some OTHER screen. The
  // mismatch — not the viewport fingerprint — is the refusal, and exactly one diagnostic is recorded.
  const h = harness();
  const result = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: 'ready' },
    { type: 'session.screen_keys' });
  assert.deepEqual(result, {
    ok: false,
    error: 'screen_changed',
    retryable: false,
    effect: 'none',
    message: 'The screen changed before your key arrived. Look again and retry.',
    input_seq: 0,
  });
  assert.equal(h.written.length, 0, 'nothing is written against a screen the phone did not see');
  assert.deepEqual(h.flushes, [{ id: SESSION_ID, delay: 0 }]);
  assert.equal(h.diagnostics.length, 1, 'exactly one refusal diagnostic');
  assert.equal(h.diagnostics[0].event, 'screen_input_refused');
  assert.equal(h.diagnostics[0].details.code, 'screen_changed');
  assert.equal(h.diagnostics[0].details.seenValidator, 'ready');
  assert.equal(h.diagnostics[0].details.liveValidator, UNKNOWN_VALIDATOR);
  assert.equal(h.diagnostics[0].details.liveClass, 'unknown');
});

test('an unreadable screen is a retryable refusal with no write and no flush', async () => {
  const missing = harness({ screen: null });
  const result = await screenInput.screenText({}, SESSION_ID, { text: 'hi', seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_text' });
  assert.deepEqual(result, {
    ok: false,
    error: 'screen_unavailable',
    retryable: true,
    effect: 'none',
    message: 'CTM could not read the screen yet. Retrying.',
    input_seq: 0,
  });
  assert.equal(missing.written.length, 0);
  assert.equal(missing.flushes.length, 0);

  const throwing = harness();
  getHeadless._getHeadlessScreen = async () => { throw new Error('mirror is gone'); };
  const thrown = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(thrown.error, 'screen_unavailable', 'a throwing read is the refusal, never a thrown handler');
  assert.equal(throwing.written.length, 0);
});

test('an unknown key and empty text are the phone\'s own bug, and nothing is written', async () => {
  const keys = harness();
  const badKey = await screenInput.screenKeys({}, SESSION_ID, { keys: ['nope'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.error, 'invalid_screen_key');
  assert.equal(badKey.key, 'nope');
  assert.equal(badKey.effect, 'none');
  assert.equal(keys.written.length, 0);

  const text = harness();
  const badText = await screenInput.screenText({}, SESSION_ID, { text: '\x1b\x00', seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_text' });
  assert.equal(badText.ok, false);
  assert.equal(badText.error, 'invalid_screen_text');
  assert.equal(text.written.length, 0);
});

test('an unknown session is session_not_found and the ownership blocker is asked FIRST', async () => {
  const unknown = harness({ session: null });
  const missing = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.deepEqual(missing, { ok: false, error: 'session_not_found', input_seq: 0 });

  // The send gate's ownership verdict (lead-model switch, liveness, in-flight) is reused
  // verbatim — asked with the composer-ready gate switched off — and its refusal is returned as-is.
  const refusal = { ok: false, error: 'lead_model_switching', retryable: true, message: 'switching model' };
  const blocked = harness({ blocker: refusal });
  let asked = null;
  S._deps._remoteTerminalSubmissionBlocker = (sessionId, session, now, options) => {
    asked = { sessionId, options };
    return refusal;
  };
  const result = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.deepEqual(result, { ...refusal, input_seq: 0 }, 'a blocker verdict is returned with the current seq attached');
  assert.equal(asked.sessionId, SESSION_ID);
  assert.equal(asked.options.screenInput, true, 'the composer-ready gate is explicitly switched off');
  assert.equal(blocked.written.length, 0, 'the screen was never even read');
});

// ── The click envelope, the last-written guard and the interrupt key ────

test('encodeScreenClick is the SGR press+release pair (1-based) and refuses non-integers/negatives', () => {
  assert.equal(encodeScreenClick(4, 10), '\x1b[<0;11;5M\x1b[<0;11;5m');
  assert.equal(encodeScreenClick(0, 0), '\x1b[<0;1;1M\x1b[<0;1;1m');
  for (const [row, col] of [[-1, 0], [0, -1], [1.5, 0], [0, '2'], [null, 0], [0, undefined], [NaN, 0]]) {
    assert.deepEqual(encodeScreenClick(row, col), { error: 'invalid_screen_click' }, `${row},${col} is refused`);
  }
});

test('a click writes the SGR pair and its receipt is only {row, col}; a cell outside the viewport writes nothing', async () => {
  const h = harness({ screen: MOUSE_SCREEN });
  const ins = await screenInput.screenClick({}, SESSION_ID, { row: 2, col: 7, seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_click', id: 'c-1' });
  assert.equal(ins.ok, true);
  assert.deepEqual(h.written, ['\x1b[<0;8;3M\x1b[<0;8;3m'], 'the press+release pair for cell (row 2, col 7)');
  assert.deepEqual({ row: ins.row, col: ins.col }, { row: 2, col: 7 });
  assert.deepEqual(Object.keys(ins).sort(), ['col', 'delivered', 'input_effect', 'input_seq', 'ok', 'outcome', 'row'],
    'the receipt carries the tapped cell and nothing read off the screen');
  assert.equal(h.diagnostics[0].details.row, 2);
  assert.equal(h.diagnostics[0].details.col, 7);

  // row === rows and col === cols are one past the viewport — refused, 0 bytes, no frame pushed.
  for (const body of [{ row: MOUSE_SCREEN.rows, col: 0 }, { row: 0, col: MOUSE_SCREEN.cols }]) {
    const out = harness({ screen: MOUSE_SCREEN });
    const res = await screenInput.screenClick({}, SESSION_ID, { ...body, seen_validator: UNKNOWN_VALIDATOR },
      { type: 'session.screen_click' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'invalid_screen_click');
    assert.equal(res.effect, 'none');
    assert.equal(out.written.length, 0);
    assert.equal(out.flushes.length, 0);
  }
});

test('a click on a mirror that is not reporting SGR mouse input is refused mouse_unavailable', async () => {
  // The earlier viewport (no `mouse` field), SGR reported but tracking off, and tracking on with a
  // non-SGR encoder — all three are "no click" and write nothing.
  for (const modes of [
    { bracketedPaste: false, appCursor: false },
    { bracketedPaste: false, appCursor: false, mouse: { tracking: 'none', encoding: 'x10' } },
    { bracketedPaste: false, appCursor: false, mouse: { tracking: 'vt200', encoding: 'x10' } },
  ]) {
    const h = harness({ screen: { ...SCREEN, modes } });
    const res = await screenInput.screenClick({}, SESSION_ID, { row: 0, col: 0, seen_validator: UNKNOWN_VALIDATOR },
      { type: 'session.screen_click' });
    assert.deepEqual(res, {
      ok: false,
      error: 'mouse_unavailable',
      retryable: true,
      effect: 'none',
      message: 'This terminal is not reporting mouse input. Use the key bar.',
      input_seq: 0,
    }, JSON.stringify(modes));
    assert.equal(h.written.length, 0, 'no click byte is written without SGR tracking');
    assert.equal(h.diagnostics.length, 0, 'a mouse_unavailable refusal is not a delivered input');
  }
});

// The guard stops two envelopes minted from the SAME frame BEFORE the
// phone saw the first one's ack — never a deliberate next input. `input_seq` is the ack; `after_input_seq`
// is the envelope naming it.
test('the guard refuses only a same-frame envelope whose ack the phone has not seen (screen_input_repeat, 0 bytes)', async () => {
  const h = harness();
  const first = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(first.ok, true);
  assert.equal(first.input_seq, 1, 'the first written input is seq 1');
  assert.deepEqual(h.written, ['\x1b[B']);

  // Two envelopes minted from ONE frame, the second naming no ack: refused, and nothing further is written.
  const second = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.deepEqual(second, {
    ok: false,
    error: 'screen_input_repeat',
    retryable: false,
    effect: 'none',
    message: 'Your last tap is still being answered. Wait for the screen to update, then tap again.',
    input_seq: 1,
  });
  assert.deepEqual(h.written, ['\x1b[B'], 'the second envelope minted from the same frame writes nothing');
  assert.deepEqual(h.flushes, [{ id: SESSION_ID, delay: 0 }, { id: SESSION_ID, delay: 0 }]);

  // A STALE ack — the phone named a seq that is not the last-written one — is the same refusal.
  const stale = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: 0 }, { type: 'session.screen_keys' });
  assert.equal(stale.error, 'screen_input_repeat');
  assert.equal(stale.input_seq, 1);

  // The phone SAW the ack (input_seq 1) and names it: the same frame is answered again, on purpose.
  const acked = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: 1 }, { type: 'session.screen_keys' });
  assert.equal(acked.ok, true, 'naming the ack lets a deliberate next input through on an unchanged frame');
  assert.equal(acked.input_seq, 2, 'the accepted write advanced the seq');
  assert.deepEqual(h.written, ['\x1b[B', '\x1b[B']);

  // A CHANGED screen (a different class, hence a different validator) needs no seq: the guard never
  // applies to a screen the phone has not answered. The move is the validator, not a fingerprint.
  S._deps.getStateDetector = () => readyDetector();
  const changed = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: 'ready' },
    { type: 'session.screen_keys' });
  assert.equal(changed.ok, true);
  assert.equal(changed.input_seq, 3);
  assert.deepEqual(h.written, ['\x1b[B', '\x1b[B', '\x1b[B']);
});

// ── The refusal hands back the seq the phone must echo ────────────────────────────
// The reopened-card lockout: a phone that lost its
// ack — a same-session re-open, a page reload, or a second phone — is refused `screen_input_repeat`
// ONCE, and the refusal carries `input_seq` (the last WRITTEN seq) so the owner's NEXT tap is written.
// The guard still refuses a genuine double-fire of one frame, and nothing here auto-resends.
test('a repeat envelope with no ack is refused, carries input_seq, and the next tap echoing it is written', async () => {
  const h = harness();
  // (1) the first write mints seq 1 and records the frame it answered
  const first = await screenInput.screenKeys({}, SESSION_ID, { keys: ['enter'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(first.ok, true);
  assert.equal(first.input_seq, 1);
  assert.deepEqual(h.written, ['\r']);

  // (2) a phone with NO ack (a reload / a re-open that dropped it) is refused, writes nothing, and the
  //     refusal names the seq it must echo
  const refused = await screenInput.screenKeys({}, SESSION_ID, { keys: ['enter'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'screen_input_repeat');
  assert.equal(refused.retryable, false, 'the refusal is never auto-retried');
  assert.equal(refused.input_seq, 1, 'the refusal carries the last written seq, the ack the phone must echo');
  assert.deepEqual(h.written, ['\r'], 'the refused envelope wrote nothing');

  // (3) the owner taps again, echoing that seq: the SAME frame is written, and the seq advances
  const next = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['enter'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: refused.input_seq },
    { type: 'session.screen_keys' });
  assert.equal(next.ok, true, 'the next deliberate tap is written, not refused');
  assert.equal(next.input_seq, 2);
  assert.deepEqual(h.written, ['\r', '\r']);

  // (4) the guard's own purpose is unchanged: a genuine double-fire of one frame (no ack) on the new
  //     validator is still refused once
  const doubleFire = await screenInput.screenKeys({}, SESSION_ID, { keys: ['esc'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(doubleFire.error, 'screen_input_repeat');
  assert.equal(doubleFire.input_seq, 2, 'and it, too, carries the seq to echo');
  assert.deepEqual(h.written, ['\r', '\r'], 'a true double-fire still writes nothing');
  const recovered = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['esc'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: doubleFire.input_seq },
    { type: 'session.screen_keys' });
  assert.equal(recovered.ok, true);
  assert.deepEqual(h.written, ['\r', '\r', '\x1b']);
});

// The exact path the guard must not break: Close sends Esc, the CLI does NOT repaint ("Still
// open"), and the phone's Interrupt names the ack it just saw and IS written as one Ctrl-C byte.
test('a "Still open" Interrupt on an unchanged frame is written when it names the ack', async () => {
  const h = harness();
  const esc = await screenInput.screenKeys({}, SESSION_ID, { keys: ['esc'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(esc.ok, true);
  assert.equal(esc.input_seq, 1);
  assert.deepEqual(h.written, ['\x1b']);

  // WITHOUT the ack the retry is refused — the phone is told to wait, not that the screen moved.
  const blind = await screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(blind.error, 'screen_input_repeat');
  assert.notEqual(blind.error, 'screen_changed', 'the screen did not change, so the copy must not say it did');

  // WITH the ack the Interrupt is written — exactly one Ctrl-C byte.
  const interrupt = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['interrupt'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: esc.input_seq },
    { type: 'session.screen_keys' });
  assert.equal(interrupt.ok, true);
  assert.equal(interrupt.input_seq, 2);
  assert.deepEqual(h.written, ['\x1b', '\x03'], 'the interrupt is exactly one Ctrl-C byte');

  // The guard is per SESSION, not per envelope: a click followed by keys on the same frame is refused.
  const hm = harness({ screen: MOUSE_SCREEN });
  const click = await screenInput.screenClick({}, SESSION_ID, { row: 1, col: 1, seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_click' });
  assert.equal(click.ok, true);
  const keysAfterClick = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(keysAfterClick.error, 'screen_input_repeat');
  assert.deepEqual(hm.written, ['\x1b[<0;2;2M\x1b[<0;2;2m'], 'only the click was written');
});

// A single `session_not_found` must NOT drop the guards. The lookup can miss transiently
// (a session mid-rebuild), and clearing a row mid-flight would let a same-frame replay through; the
// bounded FIFO in `_rememberWrittenInput` is the only cleanup.
test('a single session_not_found does not clear the guard rows — the bounded FIFO is the cleanup', async () => {
  const h = harness();
  const first = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(first.ok, true);
  assert.equal(first.input_seq, 1);

  // A transient lookup miss is refused, and the guard row survives it (its seq is still 1).
  S._deps.getSession = () => undefined;
  const gone = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.deepEqual(gone, { ok: false, error: 'session_not_found', input_seq: 1 },
    'the guard row was not dropped by the transient miss');

  // The session comes back: the SAME frame with no ack is still refused (the row never went away),
  // and naming the ack the phone already saw is accepted.
  S._deps.getSession = (id) => (id === SESSION_ID ? { id: SESSION_ID } : undefined);
  const replay = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(replay.error, 'screen_input_repeat', 'the row survived the transient miss');
  const acked = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: 1 }, { type: 'session.screen_keys' });
  assert.equal(acked.ok, true);
  assert.deepEqual(h.written, ['\x1b[B', '\x1b[B']);
});

// ── two envelopes for one session can never both write ───────────────────────────
//
// Both guards (`_lastWritten`, `_lastInterruptAt`) are armed only AFTER the write await, so without a
// serializing marker two envelopes dispatched together both pass the same-frame guard and the interrupt repeat check and
// BOTH write. These cases overlap two envelopes through a
// screen read parked on a promise this file controls — no timers, and no reliance on real latency.

// A harness whose screen read parks on `gate` until `release()`; `reads()` counts how many envelopes
// actually reached the read (i.e. got past the per-session marker).
function gatedHarness({ screen = SCREEN } = {}) {
  const h = harness({ screen });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let count = 0;
  getHeadless._getHeadlessScreen = async () => { count += 1; await gate; return screen; };
  return { ...h, release: () => release(), reads: () => count };
}

test('two overlapping interrupts write exactly ONE Ctrl-C; the loser is refused session_input_in_flight', async () => {
  const h = gatedHarness();
  const envelopes = [
    screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: UNKNOWN_VALIDATOR },
      { type: 'session.screen_keys', id: 'i-1' }),
    screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: UNKNOWN_VALIDATOR },
      { type: 'session.screen_keys', id: 'i-2' }),
  ];
  // The second envelope was refused synchronously, before it ever read the screen.
  assert.equal(h.reads(), 1, 'only the first envelope reached the screen read');
  h.release();
  const [first, second] = await Promise.all(envelopes);

  assert.equal(first.ok, true, 'the first interrupt is delivered');
  assert.deepEqual({ ...second, input_seq: undefined }, {
    ok: false,
    error: 'session_input_in_flight',
    retryable: true,
    effect: 'none',
    message: 'Another prompt is already being delivered to this session.',
    input_seq: undefined,
  }, 'the overlapping envelope is refused in-flight, not screen_input_repeat');
  assert.equal(typeof second.input_seq, 'number', 'the refusal carries the current input_seq like every other result');
  assert.deepEqual(h.written, ['\x03'], 'exactly one Ctrl-C byte — a repeated Ctrl-C can quit the CLI');
  assert.deepEqual(h.flushes, [{ id: SESSION_ID, delay: 0 }], 'only the delivered input pushed a frame');
});

test('two overlapping down taps write once', async () => {
  const h = gatedHarness();
  const envelopes = [
    screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR }, { type: 'session.screen_keys' }),
    screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR }, { type: 'session.screen_keys' }),
  ];
  assert.equal(h.reads(), 1, 'the second tap never read the screen');
  h.release();
  const [first, second] = await Promise.all(envelopes);
  assert.equal(first.ok, true);
  assert.equal(second.error, 'session_input_in_flight');
  assert.deepEqual(h.written, ['\x1b[B'], 'two taps on one frame move one row, not two');
});

test('the in-flight marker is released when the input settles, so a later acked tap is accepted', async () => {
  const h = harness();
  const first = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(first.ok, true);
  assert.equal(first.input_seq, 1);
  const next = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: 1 }, { type: 'session.screen_keys' });
  assert.equal(next.ok, true, 'the marker was released — the packed tap is a legitimate next input');
  assert.equal(next.input_seq, 2);
  assert.deepEqual(h.written, ['\x1b[B', '\x1b[B']);
});

test('the in-flight marker is released after a refusal and after a thrown write', async () => {
  const h = harness();

  // (a) a refusal (a stale validator) releases it: the very next input is not refused in-flight.
  const stale = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: 'ready' },
    { type: 'session.screen_keys' });
  assert.equal(stale.error, 'screen_changed');
  const ok = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(ok.ok, true, 'the refusal released the marker');
  assert.equal(ok.input_seq, 1);

  // (b) a THROWING write releases it too (the `finally` on the throw path).
  let throwing = true;
  S._deps.remoteTerminalTarget.writeRemoteTerminalInput = async ({ message }) => {
    if (throwing) throw new Error('pty gone');
    h.written.push(String(message.data));
    return { ok: true };
  };
  await assert.rejects(
    () => screenInput.screenKeys({}, SESSION_ID,
      { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: 1 }, { type: 'session.screen_keys' }),
    /pty gone/,
    'a throwing write rejects the handler',
  );
  throwing = false;
  const recovered = await screenInput.screenKeys({}, SESSION_ID,
    { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR, after_input_seq: 1 }, { type: 'session.screen_keys' });
  assert.equal(recovered.ok, true, 'the marker was released after the thrown write');
  assert.equal(recovered.input_seq, 2);
  assert.deepEqual(h.written, ['\x1b[B', '\x1b[B']);
});

test('the marker is per session — two sessions in flight at once both write', async () => {
  const OTHER = 'sess-screen-2';
  const h = gatedHarness();
  S._deps.getSession = (id) => (id === SESSION_ID || id === OTHER ? { id } : undefined);
  const both = [
    screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR }, { type: 'session.screen_keys' }),
    screenInput.screenKeys({}, OTHER, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR }, { type: 'session.screen_keys' }),
  ];
  assert.equal(h.reads(), 2, 'both sessions reached the screen read — the marker is per session');
  h.release();
  const [a, b] = await Promise.all(both);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.deepEqual(h.written, ['\x1b[B', '\x1b[B']);
});

test('interrupt is a named key worth one Ctrl-C', () => {
  assert.equal(SCREEN_KEYS.interrupt, '\x03');
  assert.equal(encodeScreenKeys(['interrupt']), '\x03');
});

test('an interrupt mixed with any other key is refused invalid_screen_key and writes 0 bytes', async () => {
  for (const keys of [['interrupt', 'down'], ['down', 'interrupt'], ['interrupt', 'interrupt']]) {
    const h = harness();
    const res = await screenInput.screenKeys({}, SESSION_ID, { keys, seen_validator: UNKNOWN_VALIDATOR },
      { type: 'session.screen_keys' });
    assert.equal(res.ok, false, JSON.stringify(keys));
    assert.equal(res.error, 'invalid_screen_key', JSON.stringify(keys));
    assert.equal(res.key, 'interrupt');
    assert.equal(res.effect, 'none');
    assert.equal(h.written.length, 0);
  }
});

test('a second interrupt inside the repeat window is refused interrupt_repeat_refused; after it, accepted', async () => {
  const h = harness({ now: 1_000 });
  const first = await screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: UNKNOWN_VALIDATOR },
    { type: 'session.screen_keys' });
  assert.equal(first.ok, true);
  assert.deepEqual(h.written, ['\x03'], 'exactly one Ctrl-C byte is written');

  // A NEW screen arrives (a different class, hence a different validator, so the guard does not pre-empt with
  // screen_input_repeat), still inside the window.
  S._deps.getStateDetector = () => readyDetector();
  h.clock.value = 1_000 + PHONE_PROMPT_INTERRUPT_REPEAT_MS - 1;
  const repeat = await screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: 'ready' },
    { type: 'session.screen_keys' });
  assert.deepEqual(repeat, {
    ok: false,
    error: 'interrupt_repeat_refused',
    retryable: false,
    effect: 'none',
    message: 'A second interrupt was refused — a repeated Ctrl-C can quit the CLI.',
    input_seq: 1,
  });
  assert.deepEqual(h.written, ['\x03'], 'the refused second interrupt writes nothing');

  // At the window boundary the interrupt is accepted again.
  h.clock.value = 1_000 + PHONE_PROMPT_INTERRUPT_REPEAT_MS;
  const later = await screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: 'ready' },
    { type: 'session.screen_keys' });
  assert.equal(later.ok, true, 'the window has elapsed');
  assert.deepEqual(h.written, ['\x03', '\x03']);
});

test('with CTM_PHONE_PROMPT_INTERRUPT_ENABLED=0 the interrupt key is refused, and other keys still work', async () => {
  process.env.CTM_PHONE_PROMPT_INTERRUPT_ENABLED = '0';
  try {
    const h = harness();
    const off = await screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: UNKNOWN_VALIDATOR },
      { type: 'session.screen_keys' });
    assert.equal(off.ok, false);
    assert.equal(off.error, 'invalid_screen_key');
    assert.equal(h.written.length, 0);

    const normal = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: UNKNOWN_VALIDATOR },
      { type: 'session.screen_keys' });
    assert.equal(normal.ok, true, 'the switch only governs the interrupt key');
  } finally {
    delete process.env.CTM_PHONE_PROMPT_INTERRUPT_ENABLED;
  }
});

// ── Close is decided by the server from the LIVE class, never the validator ──────────

test('Close writes one Esc on a churning screen; on ready/working it writes nothing and settles', async () => {
  // (a) A stub whose fingerprint changes on EVERY read. Close never consults the validator (that guard
  // would otherwise refuse it), so it still writes one Esc.
  const h = harness();
  let reads = 0;
  getHeadless._getHeadlessScreen = async () => ({ ...SCREEN, fingerprint: 'fp-' + (reads += 1) });
  const closed = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'] },
    { type: 'session.screen_keys' });
  assert.equal(closed.ok, true);
  assert.equal(closed.input_effect, 'typed');
  assert.deepEqual(closed.keys, ['esc']);
  assert.deepEqual(h.written, ['\x1b'], 'Close is exactly one Esc byte');

  // (b) ready → nothing written, settled `already_closed`.
  const ready = harness({ detector: readyDetector() });
  const alreadyClosed = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'] },
    { type: 'session.screen_keys' });
  assert.deepEqual({ ...alreadyClosed, input_seq: undefined }, {
    ok: true,
    delivered: true,
    outcome: 'already_closed',
    input_effect: 'none',
    effect: 'none',
    keys: ['esc'],
    input_seq: undefined,
  });
  assert.equal(ready.written.length, 0, 'a ready composer is already closed — nothing is typed');
  assert.equal(ready.flushes.length, 0, 'nothing changed, so no frame is pushed');

  // (c) working → nothing written, settled `agent_working`.
  const working = harness({ detector: workingDetector() });
  const stillWorking = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'] },
    { type: 'session.screen_keys' });
  assert.equal(stillWorking.ok, true);
  assert.equal(stillWorking.outcome, 'agent_working');
  assert.equal(stillWorking.input_effect, 'none');
  assert.equal(working.written.length, 0, 'Close never types while the agent is working');
});

// A STYLED screen driven through the
// real Close path, not a stub detector. Every row value is SYNTHETIC — the reply rows, the spinner,
// the update-check line and the footers are invented here, never a capture. The screen is a wrapped
// assistant reply (a coloured `● ` bullet
// row plus hang-indented continuation rows) under a live spinner — exactly what the generic option-block
// detector reads as a three-row menu. That false upgrade made the LIVE class `prompt`, so Close fell
// through to `_writeScreenInput` and wrote one Esc, interrupting the running turn. With the gate
// (lib/terminal-screen-wire.js buildScreenWire) the class stays `working`, so Close settles
// `agent_working` and writes nothing.
const WORKING_SCREEN = Object.freeze({
  cols: 80, rows: 8, buffer: 'normal',
  cursor: { x: 0, y: 7, visible: true },
  modes: { bracketedPaste: false, appCursor: false },
  lines: [
    [['● ', 0, 153, null], ["Drafting the summary … the first loop closed", 0, null, null]],
    [["  and logged a row, so it continued … the scan found", 0, null, null]],
    [['  nothing else to note.', 0, null, null]],
    [['· Rummaging… (12s · ↓ 2.632k tokens · thought for 34s)', 0, null, null]],
    [['─'.repeat(74), 0, null, null]],
    [['❯', 0, null, null]],
    [['─'.repeat(74), 0, null, null]],
    [['  ⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now · ⧉ 5 · esc to interrupt', 0, null, null]],
  ],
  wrapped: [false, false, false, false, false, false, false, false],
  oscLinks: [], fingerprint: 'fp-working',
});

test('Close on the working screen settles agent_working and writes no key', async () => {
  // The REAL claude detector, over the screen's own rows — no stub. It calls the screen `working`, so
  // the close settles before the false menu upgrade could turn it into an Esc.
  const h = harness({ screen: WORKING_SCREEN, detector: getStateDetector('claude') });
  const result = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'] },
    { type: 'session.screen_keys' });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'agent_working');
  assert.equal(result.input_effect, 'none');
  assert.deepEqual(h.written, [], 'Close never types while the agent is working');
  assert.equal(h.flushes.length, 0, 'nothing changed, so no frame is pushed');

  // Contrast (now unreachable through the wire): the detector ALONE reads the reply rows as a menu —
  // the false upgrade that once wrote an Esc into a live turn.
  const { detectScreenPrompt } = require('../lib/screen-prompt');
  assert.ok(detectScreenPrompt(WORKING_SCREEN.lines, WORKING_SCREEN.cols, WORKING_SCREEN.cursor),
    'the reply rows are exactly the detector\'s "one row differs" shape');
});

// The hand-opened READY case. The two screens are the same
// scene — the assistant's wrapped reply, the auto-update line, then the idle
// composer between its rules — but this one sits at the prompt (`✻ Sifted for 14s · done`), not under a
// live spinner. The sequence: the owner opens the sheet by hand while a turn is running, the turn ends,
// and a `ready`/`prompt:null` frame arrives. The hand-opened sheet stays open
// (public/m/prompt-card.js row 12 hides only auto-opened cards); the owner then taps Close. The
// server must settle `already_closed` from the LIVE class alone and write NOTHING — no Esc into a
// composer the owner is looking at. The false menu upgrade made the LIVE class `prompt`, so the same
// Close fell through to `_writeScreenInput` and wrote one Esc. Driven with the REAL claude detector over
// the idle snapshot, exactly as the working-screen case does.
const READY_SCREEN = Object.freeze({
  cols: 80, rows: 9, buffer: 'normal',
  cursor: { x: 0, y: 0, visible: true },
  modes: { bracketedPaste: false, appCursor: false },
  lines: [
    [['● ', 0, 153, null], ["Drafting the summary … the first loop closed", 0, null, null]],
    [["  and logged a row, so it continued … the scan found", 0, null, null]],
    [['  nothing else to note.', 0, null, null]],
    [['✻ Sifted for 14s · done', 0, null, null]],
    [[' '.repeat(30) + '✗ Sample update check failed · run the example tool to fetch a newer build now', 0, 196, null]],
    [['─'.repeat(74), 0, null, null]],
    [['❯ ', 0, null, null]],
    [['─'.repeat(74), 0, null, null]],
    [['  ⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now', 0, null, null]],
  ],
  wrapped: [false, false, false, false, false, false, false, false, false],
  oscLinks: [], fingerprint: 'fp-ready',
});

test('Close on the READY screen settles already_closed and writes no key', async () => {
  // The REAL claude detector, over the idle runs — no stub. It calls the screen `ready`, so the
  // hand-opened sheet's Close settles `already_closed` before the false menu upgrade could turn it into
  // an Esc that types into the composer.
  const wire = buildScreenWire(READY_SCREEN, { detector: getStateDetector('claude'), agentRequiresReadyPrompt: true });
  assert.deepEqual(wire.interactive, { active: false, reason: null, screenClass: 'ready' }, 'the T2 idle screen is `ready`');
  assert.equal(wire.prompt, null, 'a ready screen carries no prompt (rule 1)');
  assert.equal(wire.validator, 'ready', 'the class alone');

  const h = harness({ screen: READY_SCREEN, detector: getStateDetector('claude') });
  const result = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'], seen_validator: 'ready' },
    { type: 'session.screen_keys' });
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.outcome, 'already_closed');
  assert.equal(result.input_effect, 'none');
  assert.deepEqual(result.keys, ['esc']);
  assert.deepEqual(h.written, [], 'a ready composer is already closed — Close writes no key');
  assert.equal(h.flushes.length, 0, 'nothing changed, so no frame is pushed');

  // Contrast (now unreachable through the wire): the detector ALONE reads the reply rows as a menu —
  // the false upgrade that once wrote an Esc into a live turn.
  const { detectScreenPrompt } = require('../lib/screen-prompt');
  assert.ok(detectScreenPrompt(READY_SCREEN.lines, READY_SCREEN.cols, READY_SCREEN.cursor),
    'the reply rows are exactly the detector\'s "one row differs" shape');
});

// ── The server's independent refusal of an ESCALATED Close ────────

// The server takes the Close walk's own tail in its hands: a second/third Esc (the card marks it
// `escalation: n`) is written ONLY while the LIVE class is still the read-only `screen` panel the walk
// started on. On `ready`/`working` Close already settles, and on a `prompt` (a menu or approval box) the
// escalation is refused outright — Esc there would ANSWER or DECLINE the prompt, never leave it. A
// first-tap Close carries no marker, so all of this is invisible to it.
const screenDetector = () => ({ id: 'stub-screen', detectComposerDrawn: () => false, detectActivelyGenerating: () => false, detectWaitingInput: () => null });
const promptDetector = () => ({ id: 'stub-prompt', detectComposerDrawn: () => false, detectActivelyGenerating: () => false, detectWaitingInput: () => 'waiting' });

test('an escalated Close writes nothing on ready/prompt; one Esc on a live `screen`; first-tap unchanged', async () => {
  // (a) escalated Close, live `ready` — Close still SETTLES first (nothing is typed, nothing pushed).
  const ready = harness({ detector: readyDetector() });
  const readyResult = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'], escalation: 2 },
    { type: 'session.screen_keys' });
  assert.equal(readyResult.ok, true);
  assert.equal(readyResult.outcome, 'already_closed');
  assert.equal(readyResult.input_effect, 'none');
  assert.equal(ready.written.length, 0, 'a ready composer is already closed — the escalation never types');

  // (b) escalated Close, live `prompt` — the server refuses it with the registered `screen_changed`
  // code (the walk stopped because the live screen is no longer the panel), 0 bytes, one diagnostic
  // that carries the escalation ordinal so the refusal is distinguishable from a plain screen_changed.
  const prompt = harness({ detector: promptDetector() });
  const promptResult = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'], escalation: 2 },
    { type: 'session.screen_keys' });
  assert.deepEqual(promptResult, {
    ok: false,
    error: 'screen_changed',
    retryable: false,
    effect: 'none',
    message: 'The screen changed before your key arrived. Look again and retry.',
    input_seq: 0,
  });
  assert.equal(prompt.written.length, 0, 'an escalation must never type into a prompt/menu');
  assert.equal(prompt.diagnostics.length, 1);
  assert.equal(prompt.diagnostics[0].event, 'screen_input_refused');
  assert.equal(prompt.diagnostics[0].details.code, 'screen_changed');
  assert.equal(prompt.diagnostics[0].details.escalation, 2, 'the diagnostic names the escalation ordinal');
  assert.equal(prompt.diagnostics[0].details.liveClass, 'prompt');

  // (c) escalated Close, live `screen` — the panel is still the one the walk started on, so exactly one
  // Esc byte is written and Close is `delivered`.
  const screen = harness({ detector: screenDetector() });
  const screenResult = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'], escalation: 2 },
    { type: 'session.screen_keys' });
  assert.equal(screenResult.ok, true);
  assert.equal(screenResult.input_effect, 'typed');
  assert.deepEqual(screen.written, ['\x1b'], 'the escalation IS one Esc while the class is still `screen`');

  // (d) a FIRST-TAP Close (no marker) on the SAME live `prompt` screen writes ONE Esc — the marker, not
  // the class, is what turns the walk off; today`s first-tap behaviour is unchanged.
  const firstTap = harness({ detector: promptDetector() });
  const firstTapResult = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'] },
    { type: 'session.screen_keys' });
  assert.equal(firstTapResult.ok, true);
  assert.equal(firstTapResult.input_effect, 'typed');
  assert.deepEqual(firstTap.written, ['\x1b'], 'a first-tap Close is unchanged');
});

// ── The weak validator decides a guarded key, and only the PROMPT part of it ─────────

test('a tap is admitted while the prompt rows hold; a moved highlight is screen_changed with one diagnostic', async () => {
  // The phone reads its validator off the frame the server ships — the same `buildScreenWire` the
  // handler classifies with. This menu is real: a styled gutter over two plain rows → class `prompt`.
  const wire = buildScreenWire(menuScreen(), { detector: null, agentRequiresReadyPrompt: true });
  assert.equal(wire.interactive.screenClass, 'prompt');
  assert.match(wire.validator, /^prompt:/);
  const validator = wire.validator;

  // (a) CHURN outside the prompt (the viewport fingerprint) does not move the validator → admitted.
  const h = harness();
  let reads = 0;
  getHeadless._getHeadlessScreen = async () => ({ ...menuScreen(), fingerprint: 'fp-churn-' + (reads += 1) });
  const tap = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: validator },
    { type: 'session.screen_keys' });
  assert.equal(tap.ok, true, 'fingerprint churn must not refuse a tap on an unchanged menu');
  assert.deepEqual(h.written, ['\x1b[B']);
  assert.equal(h.diagnostics.length, 1, 'only the delivered diagnostic');

  // (b) The HIGHLIGHT moved (row 1 selected instead of row 0) → a different validator → screen_changed
  // with exactly one refusal diagnostic carrying BOTH validators and never any screen text.
  const h2 = harness();
  getHeadless._getHeadlessScreen = async () => menuScreen({ highlight: 1 });
  const moved = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: validator },
    { type: 'session.screen_keys' });
  assert.equal(moved.ok, false);
  assert.equal(moved.error, 'screen_changed');
  assert.equal(h2.written.length, 0);
  const refusals = h2.diagnostics.filter((d) => d.event === 'screen_input_refused');
  assert.equal(refusals.length, 1, 'exactly one refusal diagnostic');
  assert.equal(refusals[0].details.code, 'screen_changed');
  assert.equal(refusals[0].details.seenValidator, validator);
  assert.notEqual(refusals[0].details.liveValidator, validator);
  assert.match(refusals[0].details.liveValidator, /^prompt:/);
  assert.equal(refusals[0].details.liveClass, 'prompt');

  // (c) no `seen_validator` at all → screen_unseen (defence in depth; the phone never sends this).
  const h3 = harness();
  getHeadless._getHeadlessScreen = async () => menuScreen();
  const unseen = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'] },
    { type: 'session.screen_keys' });
  assert.equal(unseen.error, 'screen_unseen');
  assert.equal(h3.written.length, 0);
  assert.equal(h3.diagnostics[0].event, 'screen_input_refused');
  assert.equal(h3.diagnostics[0].details.code, 'screen_unseen');
  assert.equal(h3.diagnostics[0].details.seenValidator, null);
  assert.equal(h3.diagnostics[0].details.liveClass, 'prompt');
});

// The `unknown` class must keep a STRONG validator. Its detector publishes no
// predicate, so the bare class string would be a CONSTANT and every tap's `seen_validator` would match —
// the guard would be OFF exactly on the sessions the earlier viewport fingerprint protected. So the
// validator folds the fingerprint back in: churn between the phone's frame and the input is refused, an
// unchanged viewport is admitted.
test('an `unknown`-class screen is guarded by its fingerprint — churn refuses, a steady view is admitted', async () => {
  const frame = buildScreenWire(SCREEN, { detector: null, agentRequiresReadyPrompt: true });
  assert.equal(frame.interactive.screenClass, 'unknown', 'no predicate → the base class');
  assert.equal(frame.validator, UNKNOWN_VALIDATOR);
  assert.notEqual(frame.validator, 'unknown', 'the bare class would be a constant, so the guard would be off');

  // (a) the live viewport is the one the phone read → admitted, one write.
  const steady = harness();
  const admitted = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: frame.validator },
    { type: 'session.screen_keys' });
  assert.equal(admitted.ok, true);
  assert.deepEqual(steady.written, ['\x1b[B']);

  // (b) the fingerprint MOVED between the phone's frame and the input → screen_changed, 0 bytes, and one
  // diagnostic carrying BOTH validators.
  const churned = harness();
  getHeadless._getHeadlessScreen = async () => ({ ...SCREEN, fingerprint: 'fp-2' });
  const refused = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: frame.validator },
    { type: 'session.screen_keys' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'screen_changed');
  assert.equal(churned.written.length, 0, 'nothing is written against a viewport the phone did not see');
  assert.equal(churned.diagnostics.length, 1);
  assert.equal(churned.diagnostics[0].event, 'screen_input_refused');
  assert.equal(churned.diagnostics[0].details.code, 'screen_changed');
  assert.equal(churned.diagnostics[0].details.seenValidator, 'unknown:fp-1');
  assert.equal(churned.diagnostics[0].details.liveValidator, 'unknown:fp-2');
  assert.equal(churned.diagnostics[0].details.liveClass, 'unknown');
});

// The live classifier must ask the SAME per-session
// `agentRequiresReadyPrompt` question the tail path asks (`server/parts/28-terminal-tail.js`
// `_screenWireOptions`). On a session whose transport is not a ready-prompt agent (a memda/ACP session
// with a TUI provider id) the tail frames carry the `unknown:<fp>` validator; a hard-coded `true` here
// would compute a real class instead and refuse every non-Close tap `screen_changed` for a mismatch the
// phone could never resolve.
test('a non-Close tap is admitted on a session whose agentRequiresReadyPrompt is false', async () => {
  const ready = readyDetector();
  // The phone's frame comes from the TAIL path, carrying the session's own flag (false here) — so its
  // class is `unknown` and its validator is `unknown:<fingerprint>`, even though the detector COULD
  // answer the ready-prompt question.
  const frame = buildScreenWire(SCREEN, { detector: ready, agentRequiresReadyPrompt: false });
  assert.equal(frame.interactive.screenClass, 'unknown');
  assert.equal(frame.validator, 'unknown:fp-1');

  // The live classifier resolves the same flag → the same class and validator → the tap is admitted.
  const h = harness({ detector: ready, requiresReadyPrompt: false });
  const tap = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: frame.validator },
    { type: 'session.screen_keys' });
  assert.equal(tap.ok, true, 'the live check must not disagree with the tail frame the phone read');
  assert.notEqual(tap.error, 'screen_changed');
  assert.deepEqual(h.written, ['\x1b[B']);
  assert.equal(h.diagnostics.filter((d) => d.event === 'screen_input_refused').length, 0);

  // Close on that session is unchanged: the class is `unknown`, so it still writes exactly one Esc and
  // consults no validator.
  const hc = harness({ detector: ready, requiresReadyPrompt: false });
  const closed = await screenInput.screenKeys({}, SESSION_ID, { intent: 'close', keys: ['esc'] },
    { type: 'session.screen_keys' });
  assert.equal(closed.ok, true);
  assert.deepEqual(hc.written, ['\x1b']);

  // And a session whose seam says `true` still classifies with the detector — the fix changed the
  // QUESTION, not the answer `true` gives.
  const hReady = harness({ detector: ready, requiresReadyPrompt: true });
  const readied = await screenInput.screenKeys({}, SESSION_ID, { keys: ['down'], seen_validator: 'ready' },
    { type: 'session.screen_keys' });
  assert.equal(readied.ok, true);
  assert.deepEqual(hReady.written, ['\x1b[B']);
});

// ── No key, text or click may reach a WORKING turn (the lone Interrupt excepted) ──────

test('text and keys on a working screen are refused agent_working with 0 bytes; a lone Interrupt stands', async () => {
  const cases = [
    ['screenKeys', { keys: ['down'] }, 'session.screen_keys'],
    ['screenText', { text: 'hello' }, 'session.screen_text'],
    ['screenClick', { row: 0, col: 0 }, 'session.screen_click'],
  ];
  for (const [call, body, type] of cases) {
    const h = harness({ detector: workingDetector() });
    const res = await screenInput[call]({}, SESSION_ID, { ...body, seen_validator: 'working' }, { type });
    assert.deepEqual({ ...res, input_seq: undefined }, {
      ok: false,
      error: 'agent_working',
      retryable: false,
      effect: 'none',
      message: 'The agent is working, so nothing was sent.',
      input_seq: undefined,
    }, call);
    assert.equal(h.written.length, 0, `${call}: nothing reaches a running turn`);
    assert.equal(h.diagnostics.length, 1, `${call}: one refusal diagnostic`);
    assert.equal(h.diagnostics[0].event, 'screen_input_refused');
    assert.equal(h.diagnostics[0].details.code, 'agent_working');
    assert.equal(h.diagnostics[0].details.liveClass, 'working');
  }

  // The lone Interrupt is unchanged — it is exactly one Ctrl-C byte on a working screen.
  const h = harness({ detector: workingDetector() });
  const interrupt = await screenInput.screenKeys({}, SESSION_ID, { keys: ['interrupt'], seen_validator: 'working' },
    { type: 'session.screen_keys' });
  assert.equal(interrupt.ok, true);
  assert.deepEqual(h.written, ['\x03'], 'the lone Interrupt still stops a running turn');
});

// ── The text never reaches durable storage ────────────────────────────────────────

const SECRET = 'FAKE-CODE-1234';
const SECRET_SHA = crypto.createHash('sha256').update(SECRET, 'utf8').digest('hex');

test('the store replaces a declared field with its sha256 + length, keyed on the type', () => {
  // The `seen_validator` value here is deliberately an opaque literal: this is the redaction helper's
  // own unit test, so it must not depend on the validator scheme (it only asserts the field survives).
  const redacted = remoteCommandStore.redactRemoteCommandBodyFields(
    protocol.MESSAGE_REGISTRY['session.screen_text'],
    { text: SECRET, seen_validator: 'unknown' },
  );
  assert.equal(Object.prototype.hasOwnProperty.call(redacted, 'text'), false, 'the text is gone from the copy');
  assert.equal(redacted.text_sha256, SECRET_SHA);
  assert.equal(redacted.text_length, SECRET.length);
  assert.equal(redacted.seen_validator, 'unknown', 'every other field is untouched');

  // A type that declares no redacted field is returned byte-identical (the helper is not a filter).
  const keys = { keys: ['down'], seen_validator: 'unknown' };
  assert.equal(remoteCommandStore.redactRemoteCommandBodyFields(protocol.MESSAGE_REGISTRY['session.screen_keys'], keys), keys);
  assert.equal(remoteCommandStore.redactRemoteCommandBodyFields(null, keys), keys);
});

test('no durable row a screen_text produces contains the text — only its hash and length', async () => {
  await withClonedDb(async (db) => {
    relayStore.ensureRemoteRelaySchema(db); // the relay tables the installed pipeline writes through
    const h = harness();
    // The diagnostic the handler hands the production writer. `recordSessionDiagnostic` writes the
    // object through verbatim (`JSON.stringify(details)` into the telemetry-domain
    // `session_diagnostics` row), so capturing the exact argument is capturing the durable content.
    const diagnosticPayloads = [];
    S._deps.recordSessionDiagnostic = (sessionId, event, details) => diagnosticPayloads.push(details);

    // The installed relay pipeline, exactly as the phone reaches it: real dispatcher, real store.
    const relayResult = await protocol.handleRemoteMessage(db, {
      id: 'msg-screen-1',
      type: 'session.screen_text',
      version: 1,
      created_at: new Date().toISOString(),
      device_id: DEVICE_AUTH.deviceId,
      body: { session_id: SESSION_ID, text: SECRET, seen_validator: UNKNOWN_VALIDATOR },
    }, {
      auth: DEVICE_AUTH,
      handlers: { screenText: (sessionId, body, message) => screenInput.screenText({ ctmAuth: DEVICE_AUTH }, sessionId, body, message) },
    });
    assert.equal(relayResult.ok, true, 'the relay pipeline delivered the screen text');
    assert.deepEqual(h.written, [SECRET], 'the terminal received the real text');

    // The diagnostic carries the hash and the length, never the text.
    assert.equal(diagnosticPayloads.length, 1, 'one diagnostic is written');
    const diagnostic = diagnosticPayloads[0];
    assert.equal(diagnostic.event, undefined, 'the event name is an argument, not part of the payload');
    assert.equal(Object.prototype.hasOwnProperty.call(diagnostic, 'text'), false, 'the payload has no `text` key');
    assert.equal(JSON.stringify(diagnostic).includes(SECRET), false, 'the serialised payload never carries the text');
    assert.equal(diagnostic.text_sha256, SECRET_SHA, 'the payload proves the text by hash');
    assert.equal(diagnostic.text_length, SECRET.length);

    // Nothing durable carries it either: dump every table's rows and search the serialisation.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    const dump = [];
    const unreadable = [];
    for (const table of tables) {
      if (table.startsWith('sqlite_')) continue;
      try {
        for (const row of db.prepare(`SELECT * FROM "${table}"`).all()) dump.push({ table, row });
      } catch {
        // expected: a cross-domain shadow table (an fts index whose content table lives on another
        // domain handle) cannot be read from this clone's core handle; the two relay tables below
        // are asserted readable, so the scan is not silently vacuous.
        unreadable.push(table);
      }
    }
    assert.ok(dump.length > 0, 'the scan actually read rows');
    for (const required of ['ctm_remote_audit_log', 'ctm_remote_message_idempotency']) {
      assert.equal(unreadable.includes(required), false, `${required} must be readable in the scan`);
    }
    const offenders = dump.filter((d) => JSON.stringify(d.row).includes(SECRET)).map((d) => d.table);
    assert.deepEqual(offenders, [], 'no stored row may contain the pasted text');

    // The relay's own durable rows prove the input by hash instead — the audit row and the
    // idempotency row the installed pipeline writes.
    const audit = dump.find((d) => d.table === 'ctm_remote_audit_log');
    assert.ok(audit, 'the audit row was written');
    assert.equal(audit.row.action, 'session.screen_text');

    const idempotency = dump.find((d) => d.table === 'ctm_remote_message_idempotency');
    assert.ok(idempotency, 'the idempotency row was written');
    assert.match(idempotency.row.result_json, new RegExp(SECRET_SHA), 'the cached result proves the text by hash');
    assert.equal(idempotency.row.result_json.includes(SECRET), false);
  });
});

// ── The two terminal-tail follow-ups from the review ──────────────────────
//   a session with ANY screen socket awaited the (≤1 s) viewport read before ANY subscriber was
//       served, so a socket that never opted into the viewport could be held behind a read it never
//       wanted. `_flushTerminalTail` now broadcasts the content-bearing frame first and reads the
//       screen afterwards, for the opted-in sockets only.
//   `_destroySession` cleared `_terminalTailState` and `_terminalTailSubscribers` on teardown but
//       not `_terminalTailScreenSockets`, so a closed session's opt-in socket set lived on.

const TAIL_ROWS = [{ text: 'tail line', wrapped: false, dim: false }];
const SCREEN_SNAPSHOT = {
  cols: 20, rows: 2, buffer: 'normal',
  cursor: { x: 1, y: 0, visible: true },
  modes: { bracketedPaste: false, appCursor: false },
  lines: [[['hi', 0, null, null]], []], wrapped: [false, false], oscLinks: [], fingerprint: 'fp-tail',
};

// The same minimal tail surface queue-autosend-truth.test.js's block installs: the per-session
// maps, the frame sink and the three headless reads `_flushTerminalTail` makes.
function tailHarness({ screenSnapshot = SCREEN_SNAPSHOT } = {}) {
  serverS.sessions = new Map();
  serverS._terminalTailSubscribers = new Map();
  serverS._terminalTailState = new Map();
  serverS._terminalTailScreenSockets = undefined;
  serverS.buildTailExtras = require('../lib/terminal-tail-payload').buildTailExtras;
  serverS.TERMINAL_TAIL_MAX_CHARS = 14 * 1024;
  serverS.WS_SEND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
  serverS.ADMISSION_RESULTS = { SENT: 'sent', DROPPED: 'dropped' };
  serverS.approvalHook = { questionFormFor: () => null };
  serverS._stripAnsiMemo = new Map();
  serverS.stripTerminalReplies = (value) => String(value == null ? '' : value);
  serverS.sessions.set('sess-tail', { cmd: 'bash', type: 'pty', _providerId: 'shell' });

  const frames = [];
  wsOutbound._wsSend = (ws, payload) => {
    frames.push({ ws, payload });
    return serverS.ADMISSION_RESULTS.SENT;
  };
  getHeadless._getHeadlessRows = async () => TAIL_ROWS;
  getHeadless._getHeadlessText = async () => 'tail line';
  getHeadless._getHeadlessScreen = async () => screenSnapshot;
  return frames;
}

// `_subscribeTerminalTail` floats its init chain (`void …then(…)`), so the tests wait on the
// CONDITION they need rather than on a sleep (tools/test-timing-lint.js TM-1: a promise-resolving
// `setTimeout` is sleep-as-synchronisation).
const tailSocket = () => ({ readyState: 1, bufferedAmount: 0 });
const waitForFramesFor = (frames, ws, count, label) =>
  waitFor(() => frames.filter((f) => f.ws === ws).length >= count, { label });

test('a plain socket gets its content frame even when the screen read never resolves', async () => {
  const frames = tailHarness();
  const plain = tailSocket();
  const withScreen = tailSocket();
  terminalTail._subscribeTerminalTail(plain, 'sess-tail');
  terminalTail._subscribeTerminalTail(withScreen, 'sess-tail', { screen: true });
  await waitForFramesFor(frames, plain, 2, 'the plain socket\'s init frames');
  await waitForFramesFor(frames, withScreen, 2, 'the opted-in socket\'s init frames');

  // New content — and a screen read that never settles. NOT awaited: the flush stays parked on the
  // read by design, which is exactly the state this case asserts.
  getHeadless._getHeadlessRows = async () => [{ text: 'tail line two', wrapped: false, dim: false }];
  getHeadless._getHeadlessText = async () => 'tail line two';
  getHeadless._getHeadlessScreen = () => new Promise(() => {});
  const plainBefore = frames.filter((f) => f.ws === plain).length;
  const screenBefore = frames.filter((f) => f.ws === withScreen).length;

  void terminalTail._flushTerminalTail('sess-tail', 'output');
  await waitForFramesFor(frames, plain, plainBefore + 1, 'the plain socket\'s content frame');

  const plainFrames = frames.filter((f) => f.ws === plain);
  const last = plainFrames[plainFrames.length - 1].payload;
  assert.equal(last.text, 'tail line two', 'the plain socket got the NEW content, not the previous frame');
  assert.equal(Object.prototype.hasOwnProperty.call(last, 'screen'), false);
  assert.equal(frames.filter((f) => f.ws === withScreen).length, screenBefore,
    'the opted-in socket is still parked on the read that never resolves — nothing was sent to it yet');
});

test('_destroySession clears the screen opt-in map alongside the other two tail maps', async () => {
  const ws = tailSocket();
  serverS.sessions = new Map([['sess-d', { cmd: 'bash', type: 'pty' }]]);
  serverS.serverConfig = { CTM_SESSION_HOST_PROCESS: '0' };
  serverS.headlessWorker = { postMessage() {} };
  serverS._imageWriteProofs = { releaseSession() {} };
  serverS._headlessFpMemo = new Map([['sess-d', 'fp']]);
  serverS._stateSyncViewingKeys = new Map([['sess-d', new Set()]]);
  serverS._mouseModeFlips = { forget() {} };
  serverS.approvalAgent = { clearSessionDedup() {}, forgetApprovalBreakerSession() {} };
  serverS._terminalTailState = new Map([['sess-d', { seq: 3, text: 'old output' }]]);
  serverS._terminalTailSubscribers = new Map([['sess-d', new Set([ws])]]);
  serverS._terminalTailScreenSockets = new Map([['sess-d', new Set([ws])]]);

  await getHeadless._destroySession('sess-d', 'session-deleted', { deleteSession: false });

  assert.equal(serverS._terminalTailState.has('sess-d'), false, 'the tail state map is cleared');
  assert.equal(serverS._terminalTailSubscribers.has('sess-d'), false, 'the subscriber map is cleared');
  assert.equal(serverS._terminalTailScreenSockets.has('sess-d'), false,
    'the styled-viewport opt-in map is cleared too — a closed session\'s socket set is not retained');
});

// =============================================================================================
// The three new codes
// are rows of the ONE outcome registry, with the policy the handler's refusals promise. The
// registry's own producer walk (tests/remote-outcome-codes-complete.test.js) reaches the handler
// file only if `lib/api/remote-screen-input.js` is added to its corpus list — that file is NOT owned
// by this task, so the parity walk itself is reported as a required change rather than edited here;
// these assertions keep the criterion covered from the file that owns the handler.
// =============================================================================================
const outcomeCodes = require('../public/js/core/remote-outcome-codes');

test('screen_input_repeat, mouse_unavailable, invalid_screen_click and interrupt_repeat_refused are registry rows', () => {
  const expected = {
    screen_input_repeat: { effect: 'none', retry: 'user', action: 'none', copy: 'server' },
    mouse_unavailable: { effect: 'none', retry: 'auto', action: 'none', copy: 'server' },
    invalid_screen_click: { effect: 'none', retry: 'never', action: 'none', copy: 'server' },
    interrupt_repeat_refused: { effect: 'none', retry: 'never', action: 'none', copy: 'server' },
    // The two new refusal codes carry the same non-retryable, effect-none policy
    // their handler refusals promise.
    agent_working: { effect: 'none', retry: 'user', action: 'none', copy: 'server' },
    screen_unseen: { effect: 'none', retry: 'user', action: 'none', copy: 'server' },
  };
  for (const [code, want] of Object.entries(expected)) {
    const row = outcomeCodes.CODES[code];
    assert.ok(row, `${code} is a row of public/js/core/remote-outcome-codes.js`);
    assert.equal(row.effect, want.effect, `${code}.effect`);
    assert.equal(row.retry, want.retry, `${code}.retry`);
    assert.equal(row.action, want.action, `${code}.action`);
    assert.equal(row.copy, want.copy, `${code}.copy`);
    assert.equal(typeof row.fallback, 'string');
    assert.ok(row.fallback.length > 0, `${code} carries a non-empty fallback sentence`);
    assert.deepEqual(outcomeCodes.specFor(code), { ...row }, `specFor('${code}') resolves the row itself`);
  }
});

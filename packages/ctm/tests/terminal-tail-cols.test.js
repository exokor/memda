'use strict';

// The phone's copy listener
// rejoins a hard-wrapped command by handing TerminalCleanCopy.cleanRows the wrap edge `cols - 1`. The
// width comes from the server: `frameOf()` in server/parts/28-terminal-tail.js spreads
// `...(session && session._ptyCols > 0 ? { cols: session._ptyCols } : {})` onto every terminal-tail
// frame. This file pins both cases of that field, driven through the REAL
// `_subscribeTerminalTail`/`_flushTerminalTail` (the harness pattern tests/queue-autosend-truth.test.js
// and tests/screen-wire-generic.test.js use), and pins the phone-side reader the value feeds.
//
// (a) `_ptyCols = 202`      -> the frame carries `cols === 202`
// (b) no `_ptyCols` / `0`   -> the frame carries NO `cols` key at all (the frame without a width, byte for byte)
//
// Guessing the edge from the widest row of the body was rejected (a tail of
// only short real lines — `a.txt`, `bb.txt`, `c.txt` — merged into one line). So the failure modes this
// file also pins are the ones that would silently re-introduce a guess: a zero, negative, non-numeric or
// missing width must all read as "no width", never as a small number.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../server/state');
const tailModule = require('../server/parts/28-terminal-tail');
const tailPayload = require('../lib/terminal-tail-payload');
const wsOutbound = require('../server/parts/01-ws-outbound');
const getHeadless = require('../server/parts/08-get-headless');
const { waitFor } = require('../../../tools/wait-for');

// The same module the browser loads as a classic script (`window.TerminalCleanCopy` is set by
// public/js/terminal/clean-copy.js's UMD branch; under `require()` it is `module.exports`). Reading its
// `readCols` here is what ties the server field to the phone's own reader in one assertion.
const LiveTailCopy = require('../public/m/live-tail-copy.js');

const SESSION_ID = 'sess-cols';
const TAIL_ROWS = [{ text: 'tail line', wrapped: false, dim: false }];
// The key set without a width, exactly as tests/queue-autosend-truth.test.js and
// tests/screen-wire-generic.test.js pin it. A frame with no width must still match this, key for key.
const TAIL_FRAME_KEYS = ['type', 'id', 'seq', 'text', 'rows', 'choice', 'composer', 'timestamp', 'reason'];

// ── the harness ─────────────────────────────────────────────────────────────────────────────────
// `S` is a process-wide singleton, so every field this file writes is captured first and restored in
// `test.after` (test hygiene: no cross-file contamination).
const SAVED = {};
const S_FIELDS = ['sessions', '_terminalTailSubscribers', '_terminalTailState', '_terminalTailScreenSockets',
  'buildTailExtras', 'TERMINAL_TAIL_MAX_CHARS', 'WS_SEND_BUFFER_HIGH_WATER_BYTES', 'ADMISSION_RESULTS',
  'approvalHook', '_stripAnsiMemo', 'stripTerminalReplies'];

test.before(() => {
  for (const key of S_FIELDS) SAVED[key] = { had: Object.prototype.hasOwnProperty.call(S, key), value: S[key] };
  SAVED._wsSend = wsOutbound._wsSend;
  SAVED._getHeadlessRows = getHeadless._getHeadlessRows;
  SAVED._getHeadlessText = getHeadless._getHeadlessText;
  SAVED._getHeadlessScreen = getHeadless._getHeadlessScreen;
});

test.after(() => {
  for (const key of S_FIELDS) {
    if (SAVED[key].had) S[key] = SAVED[key].value;
    else delete S[key];
  }
  wsOutbound._wsSend = SAVED._wsSend;
  getHeadless._getHeadlessRows = SAVED._getHeadlessRows;
  getHeadless._getHeadlessText = SAVED._getHeadlessText;
  getHeadless._getHeadlessScreen = SAVED._getHeadlessScreen;
});

// Wires the real tail path with the headless seams stubbed (nothing spawned), subscribes one socket and
// resolves with every frame it received, in order. `session` is the object `S.sessions.get(sessionId)`
// returns — the only thing that varies between the cases.
async function tailFramesFor(session, { screen = false } = {}) {
  S.sessions = new Map();
  S._terminalTailSubscribers = new Map();
  S._terminalTailState = new Map();
  S._terminalTailScreenSockets = undefined;
  S.buildTailExtras = tailPayload.buildTailExtras;
  S.TERMINAL_TAIL_MAX_CHARS = 14 * 1024;
  S.WS_SEND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
  S.ADMISSION_RESULTS = { SENT: 'sent', DROPPED: 'dropped' };
  S.approvalHook = { questionFormFor: () => null };
  S._stripAnsiMemo = new Map();
  S.stripTerminalReplies = (value) => String(value == null ? '' : value);
  S.sessions.set(SESSION_ID, session);

  const frames = [];
  wsOutbound._wsSend = (ws, payload) => { frames.push(payload); return S.ADMISSION_RESULTS.SENT; };
  getHeadless._getHeadlessRows = async () => TAIL_ROWS;
  getHeadless._getHeadlessText = async () => 'tail line';
  getHeadless._getHeadlessScreen = async () => null;

  tailModule._subscribeTerminalTail({ readyState: 1, bufferedAmount: 0 }, SESSION_ID, screen ? { screen: true } : undefined);
  // `_subscribeTerminalTail` floats its init chain (`void …then(…)`), so wait on the CONDITION
  // (`tools/test-timing-lint.js` TM-1: no promise-resolving sleep as synchronisation).
  await waitFor(() => frames.some((payload) => Number(payload.seq) >= 1), { label: 'the init flush frame' });
  return frames;
}

const contentFrame = (frames) => frames.find((payload) => Number(payload.seq) >= 1);

// ── (a) a session with a PTY width ──────────────────────────────────────────────────────────────

test('a 202-column session ships cols === 202 on its terminal-tail frame', async () => {
  const frames = await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: 202 });
  const flush = contentFrame(frames);
  assert.equal(flush.type, 'terminal-tail');
  assert.equal(flush.id, SESSION_ID);
  assert.equal(flush.cols, 202, 'the frame carries the session PTY width');
  assert.deepEqual(Object.keys(flush).slice().sort(), TAIL_FRAME_KEYS.concat('cols').slice().sort(),
    'cols is the ONE key the width field adds');
});

test('the phone reader turns the shipped cols into the wrap edge (cols - 1)', async () => {
  const frames = await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: 202 });
  const cols = LiveTailCopy.readCols({ CTMLiveTailCols: contentFrame(frames).cols });
  assert.equal(cols, 202, 'the phone reads exactly what the server shipped');
});

test('cols rides the content frame whatever the socket opted into', async () => {
  const plain = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: 202 }));
  const screen = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: 202 }, { screen: true }));
  assert.equal(plain.cols, 202);
  assert.equal(screen.cols, 202);
  assert.equal(Object.prototype.hasOwnProperty.call(screen, 'screen'), false, 'the headless read returned null, so no screen key');
});

// ── (b) a session with no known width: the frame is the frame without a width ─────────────────

test('a session with no _ptyCols ships NO cols key — the frame stays byte-identical', async () => {
  const flush = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell' }));
  assert.equal(Object.prototype.hasOwnProperty.call(flush, 'cols'), false, 'no width -> no cols at all');
  assert.deepEqual(Object.keys(flush).slice().sort(), TAIL_FRAME_KEYS.slice().sort(), 'the key set without a width, key for key');
  assert.equal(LiveTailCopy.readCols({ CTMLiveTailCols: flush.cols }), 0, 'the phone reads an absent width as 0 (no rejoin)');
});

test('a zero width is not a width', async () => {
  const flush = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: 0 }));
  assert.equal(Object.prototype.hasOwnProperty.call(flush, 'cols'), false);
  assert.deepEqual(Object.keys(flush).slice().sort(), TAIL_FRAME_KEYS.slice().sort());
});

// ── unlisted shapes (≥3 beyond the two above) ───────────────────────────────────────────────────

test('an unlisted shape: a negative width is not a width', async () => {
  const flush = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: -80 }));
  assert.equal(Object.prototype.hasOwnProperty.call(flush, 'cols'), false);
});

test('an unlisted shape: a non-numeric width is not a width (never a small number)', async () => {
  const flush = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: 'wide' }));
  assert.equal(Object.prototype.hasOwnProperty.call(flush, 'cols'), false, 'NaN > 0 is false, so nothing is shipped');
  assert.equal(LiveTailCopy.readCols({ CTMLiveTailCols: flush.cols }), 0);
});

test('an unlisted shape: an explicit null / undefined width is not a width', async () => {
  for (const bad of [null, undefined]) {
    const flush = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: bad }));
    assert.equal(Object.prototype.hasOwnProperty.call(flush, 'cols'), false, `_ptyCols=${String(bad)} ships no cols`);
  }
});

test('an unlisted shape: a numeric-STRING width still reaches the phone as 202 (the wire type is the session\'s)', async () => {
  // Producers can hand the session a string (`53-restore-task.js:188` takes `restoreSnapshotGrid?.cols`;
  // `36-image-delivery.js:413` wraps `msg.cols` in `Number()`). The frame then carries the string, and the
  // phone's `readCols` coerces it — so the phone's edge is 201 either way. Pinned so the type cannot drift
  // into a value the phone reads as 0.
  const flush = contentFrame(await tailFramesFor({ cmd: 'bash', type: 'pty', _providerId: 'shell', _ptyCols: '202' }));
  assert.equal(Number(flush.cols), 202);
  assert.equal(LiveTailCopy.readCols({ CTMLiveTailCols: flush.cols }), 202, 'the phone coerces the string');
});

// ── the phone's protection: only the ACTIVE session's frame may set the width ────────────────────

test('public/m/app.js writes the width only inside the active session\'s terminal-tail branch', () => {
  // The phone's reader is the global `window.CTMLiveTailCols` (live-tail-copy.js `readCols`). A global is
  // only safe if the ONE writer is guarded by the active session, or a background session's frame would
  // clobber the width of the tail actually on screen. app.js is an IIFE with no boot harness, so this is a
  // source-level contract check (the same shape as this suite's other source scans): the assignment's nearest
  // enclosing `if (msg.type === 'terminal-tail' …)` must filter on the active session id.
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8').split('\n');
  const at = src.findIndex((line) => line.includes('window.CTMLiveTailCols ='));
  assert.ok(at !== -1, 'app.js assigns window.CTMLiveTailCols');
  assert.match(src[at], /Number\(msg\.cols\) > 0 \? Math\.floor\(Number\(msg\.cols\)\) : 0/,
    'the writer coerces, floors and defaults to 0 — it cannot throw and cannot store a non-number');
  let guard = null;
  for (let i = at; i >= 0; i--) {
    if (/if \(msg\.type === 'terminal-tail'/.test(src[i])) { guard = src[i]; break; }
  }
  assert.ok(guard, 'the assignment sits inside the terminal-tail branch');
  assert.match(guard, /msg\.id === state\.activeSession\.id/,
    'the branch filters on the ACTIVE session, so a background session cannot overwrite the width');
});

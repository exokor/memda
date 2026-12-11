'use strict';
// Alt-screen wheel forwarding (altScreenWheelReport).
//
// A full-screen TUI (Codex always; Claude with "fullscreen rendering") runs on the ALTERNATE screen
// buffer, which has no terminal scrollback -- the app owns its viewport and expects the terminal to
// forward wheel events so IT scrolls. CTM's wheel handler only scrolled local xterm scrollback (empty
// in alt-screen) and xterm.js does not encode the wheel as a mouse report (proven live: a wheel over
// an alt-screen mouse-mode terminal emitted zero onData and zero PTY input), because the mouse-enable
// DECSETs are STRIPPED from the browser fan-out and always will be. So this helper produces the
// PTY bytes to forward.
//
// The contract is now "a mouse report in the
// app's own negotiated encoding, or NOTHING". The old `else { seq = up ? '\x1b[A' : '\x1b[B' }` arm
// that synthesised cursor-arrow keys for an alt-screen app with no mouse is DELETED, not gated --
// a wheel gesture is never a key. Absent proof of mouse tracking the encoder refuses (fail closed)
// and names the refusal so the caller can tell the user instead of dropping the gesture in silence.
//
// One DOM wheel event
// is exactly one report -- no distance-to-steps conversion, no 40px accumulator, no remainder, no
// multiplier, no cap on steps. The encoder's input is now `direction: -1 | 1` (the net sign for the
// animation frame), not `deltaY`/`lineHeight`. `altScreenWheelInputPaced` is deleted, not gated.
//
// The single input is `mouse: { tracking, encoding } | null` -- the vocabulary that travels on
// `frame.surface.mouse`. `mouseProtocol` / `mouseEncoding` / `allowArrowFallback` / `altBuffer` are
// gone: the alternate buffer alone is no longer a reason to forward anything, so it is no longer an
// input, and there is no fallback to allow.

const test = require('node:test');
const assert = require('node:assert');
const C = require('../public/js/state-sync-client.js');
const enc = C.altScreenWheelReport;

const SGR = { tracking: 'any', encoding: 'sgr' };
const X10 = { tracking: 'any', encoding: 'x10' };
const BASE = { direction: -1, col: 1, row: 1, cols: 120, rows: 40, mouse: X10 };

// ---- Unknown or off mouse mode forwards NOTHING, and says why ----

test('no mouse signal at all (mouse: null) -> zero bytes and refusalReason mouse-mode-unknown', () => {
  for (const direction of [-1, 0, 1]) {
    assert.deepStrictEqual(enc({ ...BASE, direction, mouse: null }),
      { data: '', refusalReason: 'mouse-mode-unknown' });
  }
  assert.deepStrictEqual(enc({ ...BASE, mouse: undefined }),
    { data: '', refusalReason: 'mouse-mode-unknown' });
  assert.deepStrictEqual(enc(null), { data: '', refusalReason: 'mouse-mode-unknown' });
});

test("proven tracking: 'none' (the app does NOT want the mouse) -> zero bytes, same refusal", () => {
  // A proven "no mouse" and "no signal" differ as evidence but not as wheel output: there is
  // nothing this app will accept, so nothing is sent. The user-facing copy is the same too.
  assert.deepStrictEqual(enc({ ...BASE, direction: -1, mouse: { tracking: 'none', encoding: 'sgr' } }),
    { data: '', refusalReason: 'mouse-mode-unknown' });
  assert.deepStrictEqual(enc({ ...BASE, direction: 1, mouse: { tracking: 'none', encoding: 'x10' } }),
    { data: '', refusalReason: 'mouse-mode-unknown' });
});

test('an off-vocabulary mouse shape is NOT evidence -> refused, never coerced to a default', () => {
  for (const mouse of [{ tracking: 'vt220', encoding: 'sgr' }, { tracking: 'any', encoding: 'SGR' },
    { tracking: 'any' }, { encoding: 'sgr' }, {}, [], 'sgr', 7]) {
    assert.deepStrictEqual(enc({ ...BASE, direction: -1, mouse }),
      { data: '', refusalReason: 'mouse-mode-unknown' }, JSON.stringify(mouse));
  }
});

// ---- The arrow arm is gone, proven on emitted BYTES over the whole option space ----

test('byte sweep: no combination of inputs can emit an arrow key', () => {
  // enforcement: the sweep enumerates the option KEYS from the exported constant, so a new
  // option added to the encoder without extending this sweep fails here loudly rather than
  // escaping coverage silently.
  const values = {
    direction: [-1, 0, 1],
    col: [1, 5, 500],
    row: [1, 9, 500],
    cols: [1, 120, 300],
    rows: [1, 40, 300],
    mouse: [null, undefined, { tracking: 'none', encoding: 'x10' },
      ...['x10', 'vt200', 'drag', 'any'].flatMap(tracking =>
        C.MOUSE_ENCODING_VALUES.map(encoding => ({ tracking, encoding })))],
  };
  assert.deepStrictEqual(Object.keys(values).sort(), [...C.ALT_SCREEN_WHEEL_OPTION_KEYS].sort(),
    'the sweep must cover exactly the encoder option keys');
  let combinations = 0;
  for (const direction of values.direction) {
    for (const mouse of values.mouse) {
      for (const col of values.col) {
        for (const row of values.row) {
          for (const cols of values.cols) {
            for (const rows of values.rows) {
              const o = { direction, col, row, cols, rows, mouse };
              const data = enc(o).data;
              assert.ok(!data.includes('\x1b[A') && !data.includes('\x1b[B'),
                `${JSON.stringify(o)} emitted an arrow key: ${JSON.stringify(data)}`);
              combinations += 1;
            }
          }
        }
      }
    }
  }
  assert.ok(combinations > 1000, `sweep covered only ${combinations} outputs`);
});

// ---- The app's own negotiated encoding, honoured verbatim ----

test('sgr: wheel-up -> \x1b[<64;col;rowM, wheel-down -> button 65', () => {
  assert.deepStrictEqual(enc({ ...BASE, direction: -1, mouse: SGR, col: 5, row: 9 }),
    { data: '\x1b[<64;5;9M', refusalReason: null });
  assert.deepStrictEqual(enc({ ...BASE, direction: 1, mouse: SGR, col: 5, row: 9 }),
    { data: '\x1b[<65;5;9M', refusalReason: null });
});

test('x10: wheel-up -> \x1b[M with 32-biased button/col/row', () => {
  // \x1b[M <32+64=96 '`'> <32+col> <32+row>; col=row=1 -> 33 '!'
  assert.strictEqual(enc({ ...BASE, direction: -1 }).data, '\x1b[M' + String.fromCharCode(96, 33, 33));
  assert.strictEqual(enc({ ...BASE, direction: 1 }).data, '\x1b[M' + String.fromCharCode(97, 33, 33));
});

test('utf8 (1005) emits the X10 byte form: identical for every coordinate CTM can produce', () => {
  // 1005 only differs from X10 above 223, and CTM caps its coordinates at 223 -- there is no real
  // geometry where the two disagree, so the byte form is the CORRECT encoding, not a fallback.
  const x10Up = '\x1b[M' + String.fromCharCode(96, 33, 33);
  assert.deepStrictEqual(enc({ ...BASE, direction: -1, mouse: { tracking: 'any', encoding: 'utf8' } }),
    { data: x10Up, refusalReason: null });
});

test('urxvt (1015) emits the DECIMAL CSI form with the 32-biased button, not the X10 byte form', () => {
  // CSI Cb ; Cx ; Cy M -- Cb keeps X10's 32 bias (32 + 64 + button), but the coordinates are plain
  // 1-based decimals, which is the entire point of 1015: it escapes X10's 223-cell ceiling. Emitting
  // the X10 byte form to a 1015 app (what this encoder used to do) sends coordinates it will
  // misparse, and past col 223 sends the WRONG cell outright.
  assert.deepStrictEqual(enc({ ...BASE, direction: -1, col: 5, row: 9, mouse: { tracking: 'any', encoding: 'urxvt' } }),
    { data: '\x1b[96;5;9M', refusalReason: null });   // 32 + 64 + 0 = 96 (wheel up)
  assert.deepStrictEqual(enc({ ...BASE, direction: 1, col: 5, row: 9, mouse: { tracking: 'any', encoding: 'urxvt' } }),
    { data: '\x1b[97;5;9M', refusalReason: null });   // 32 + 64 + 1 = 97 (wheel down)
  // The coordinates are NOT capped at 223 here -- that ceiling is an X10 byte-width artifact.
  assert.strictEqual(enc({ ...BASE, direction: -1, col: 250, row: 240, cols: 300, rows: 300,
    mouse: { tracking: 'any', encoding: 'urxvt' } }).data, '\x1b[96;250;240M');
});

test('sgr-pixels (1016) is REFUSED: the encoder has cells, not pixels, and will not invent them', () => {
  // 1016 reports the pointer in PIXELS. This encoder is handed cell coordinates; multiplying by a
  // guessed cell size would send the app a coordinate CTM made up. Fail closed with a named reason
  // -- the handler surfaces it through the same mouse_mode_unknown toast path.
  for (const direction of [-1, 0, 1]) {
    assert.deepStrictEqual(enc({ ...BASE, direction, mouse: { tracking: 'any', encoding: 'sgr-pixels' } }),
      { data: '', refusalReason: 'mouse-encoding-unsupported' });
  }
  // A proven-OFF mouse still reports the MOUSE-mode refusal, not the encoding one: tracking is
  // decided first because it is the stronger statement.
  assert.strictEqual(enc({ ...BASE, direction: -1, mouse: { tracking: 'none', encoding: 'sgr-pixels' } }).refusalReason,
    'mouse-mode-unknown');
});

test('every tracking value other than none is proof enough to forward', () => {
  for (const tracking of ['x10', 'vt200', 'drag', 'any']) {
    assert.strictEqual(enc({ ...BASE, direction: -1, mouse: { tracking, encoding: 'sgr' }, col: 2, row: 3 }).data,
      '\x1b[<64;2;3M', tracking);
  }
});

// One report for direction +-1 in each encoding -- never more than one, regardless of how
// large the original deltaY that produced the sign was (that magnitude is no longer this encoder's
// business at all -- the multiplier is deleted).
test('exactly one report per call, for every encoding, both directions', () => {
  const one = '\x1b[M' + String.fromCharCode(96, 33, 33);
  assert.strictEqual(enc({ ...BASE, direction: -1 }).data, one);
  assert.strictEqual(enc({ ...BASE, direction: 1 }).data.length, one.length);
  for (const encoding of C.MOUSE_ENCODING_VALUES) {
    if (encoding === 'sgr-pixels') continue;
    const r = enc({ ...BASE, direction: -1, mouse: { tracking: 'any', encoding } });
    assert.strictEqual(r.refusalReason, null, encoding);
    assert.ok(r.data.length > 0, encoding);
  }
});

// The frame
// sender now sends data.repeat(n) for a frame whose summed steps are n -- the encoder itself is
// unchanged (still one report per call), but the repeated payload must split into exactly n
// well-formed, identical reports for every encoding.
test('data.repeat(3) splits into exactly 3 well-formed identical reports, for every encoding', () => {
  for (const encoding of C.MOUSE_ENCODING_VALUES) {
    if (encoding === 'sgr-pixels') continue;
    const r = enc({ ...BASE, direction: -1, mouse: { tracking: 'any', encoding } });
    assert.strictEqual(r.refusalReason, null, encoding);
    const repeated = r.data.repeat(3);
    let reports;
    if (encoding === 'sgr' || encoding === 'urxvt') {
      reports = repeated.match(/\x1b\[<?\d+;\d+;\d+[Mm]/g) || [];
    } else {
      // x10 / utf8: fixed-length \x1b[M + 3 bytes.
      const reportLength = r.data.length;
      reports = [];
      for (let i = 0; i < repeated.length; i += reportLength) {
        reports.push(repeated.slice(i, i + reportLength));
      }
    }
    assert.strictEqual(reports.length, 3, encoding);
    for (const one of reports) assert.strictEqual(one, r.data, encoding);
  }
});

test('col/row clamp to grid and to the 223 X10 ceiling', () => {
  const r = enc({ ...BASE, col: 500, row: 500, cols: 300, rows: 300, direction: -1 });
  assert.strictEqual(r.data, '\x1b[M' + String.fromCharCode(96, 255, 255)); // 32+223=255
});

test("zero direction with a proven mouse -> no bytes and NO refusal (nothing to say)", () => {
  assert.deepStrictEqual(enc({ ...BASE, direction: 0 }), { data: '', refusalReason: null });
  assert.deepStrictEqual(enc({ ...BASE, direction: undefined }), { data: '', refusalReason: null });
});

// ---- The client's mouse belief, first DEFINED wins ----
const mouseState = C.terminalMouseState;

test('source 1: a frame surface.mouse wins over every other source', () => {
  assert.deepStrictEqual(mouseState({
    frameMouse: { tracking: 'vt200', encoding: 'sgr' },
    tuiAppMouse: false, tuiMouseEnc: 'DEFAULT', xtermProtocol: 'NONE', xtermEncoding: 'DEFAULT',
  }), { active: true, mouse: { tracking: 'vt200', encoding: 'sgr' }, source: 'frame' });
});

test("first DEFINED, not first truthy: a frame tracking of 'none' is a definite NO", () => {
  // verbatim: { frameMouse: { tracking: 'none' }, tuiAppMouse: true } must NOT fall through.
  assert.deepStrictEqual(mouseState({
    frameMouse: { tracking: 'none', encoding: 'x10' }, tuiAppMouse: true, xtermProtocol: 'SGR',
  }), { active: false, mouse: { tracking: 'none', encoding: 'x10' }, source: 'frame' });
});

test('source 2: tui-mode is used only when the frame carries no mouse at all', () => {
  assert.deepStrictEqual(mouseState({ frameMouse: null, tuiAppMouse: true, tuiMouseEnc: 'SGR' }),
    { active: true, mouse: { tracking: 'any', encoding: 'sgr' }, source: 'tui-mode' });
  // tui-mode's own "no mouse" is also definite -- it does not fall through to xterm.
  assert.deepStrictEqual(mouseState({ frameMouse: null, tuiAppMouse: false, xtermProtocol: 'SGR' }),
    { active: false, mouse: { tracking: 'none', encoding: 'x10' }, source: 'tui-mode' });
  // xterm's live encoding refines tui-mode's hint only while xterm is actually TRACKING (a real
  // activeProtocol, not 'NONE') -- that is the only time an unstripped stream let xterm observe the
  // app's own choice at all.
  assert.deepStrictEqual(
    mouseState({ frameMouse: null, tuiAppMouse: true, tuiMouseEnc: 'DEFAULT', xtermProtocol: 'ANY', xtermEncoding: 'SGR' }),
    { active: true, mouse: { tracking: 'any', encoding: 'sgr' }, source: 'tui-mode' });
  // Proven live bug shape: xtermProtocol 'NONE' means xterm is NOT tracking, so its
  // 'DEFAULT' activeEncoding is untouched noise, not the app's choice -- tui-mode's DECSET-scanned
  // 'SGR' must decide instead. Before the fix this silently fell to XTERM_ENCODING_TO_WIRE.DEFAULT
  // ('x10'), turning the app's SGR wheel reports into X10 ones.
  assert.deepStrictEqual(
    mouseState({ frameMouse: undefined, tuiAppMouse: true, tuiMouseEnc: 'SGR', xtermProtocol: 'NONE', xtermEncoding: 'DEFAULT' }),
    { active: true, mouse: { tracking: 'any', encoding: 'sgr' }, source: 'tui-mode' });
  // xtermProtocol 'NONE' and no tuiMouseEnc at all -> unchanged fallback to 'x10'.
  assert.deepStrictEqual(
    mouseState({ frameMouse: null, tuiAppMouse: true, xtermProtocol: 'NONE' }),
    { active: true, mouse: { tracking: 'any', encoding: 'x10' }, source: 'tui-mode' });
});

test('source 2 end-to-end: the live-bug shape forwards an SGR wheel-up report, not X10', () => {
  const state = mouseState({
    frameMouse: undefined, tuiAppMouse: true, tuiMouseEnc: 'SGR',
    xtermProtocol: 'NONE', xtermEncoding: 'DEFAULT',
  });
  const r = enc({ ...BASE, direction: -1, col: 5, row: 9, mouse: state.mouse });
  assert.deepStrictEqual(r, { data: '\x1b[<64;5;9M', refusalReason: null });
});

test('xterm-arm (third source): untouched by the tracking gate -- unchanged behaviour', () => {
  // tui-mode never arrived (tuiAppMouse undefined/null) so source 3 (xterm's own protocol) decides;
  // the tracking gate only governs whether xterm's encoding refines tui-mode's hint in source 2, and
  // must not change this arm at all.
  assert.deepStrictEqual(mouseState({ xtermProtocol: 'VT200', xtermEncoding: 'SGR' }),
    { active: true, mouse: { tracking: 'any', encoding: 'sgr' }, source: 'xterm' });
});

test("source 3: xterm's own protocol is last, and only when nothing else is defined", () => {
  assert.deepStrictEqual(mouseState({ xtermProtocol: 'ANY', xtermEncoding: 'SGR' }),
    { active: true, mouse: { tracking: 'any', encoding: 'sgr' }, source: 'xterm' });
  assert.deepStrictEqual(mouseState({ xtermProtocol: 'NONE' }),
    { active: false, mouse: null, source: 'unknown' });
});

test('fail closed: no source at all is UNKNOWN, never re-read as "the app does not want the mouse"', () => {
  for (const o of [undefined, null, {}, { frameMouse: undefined, tuiAppMouse: undefined }]) {
    assert.deepStrictEqual(mouseState(o), { active: false, mouse: null, source: 'unknown' });
  }
});

test('an off-vocabulary frame mouse is no signal at all, and falls through to tui-mode', () => {
  assert.deepStrictEqual(mouseState({ frameMouse: { tracking: 'vt220', encoding: 'sgr' }, tuiAppMouse: true }),
    { active: true, mouse: { tracking: 'any', encoding: 'x10' }, source: 'tui-mode' });
});

test("terminalMouseState's mouse output is always an encoder-acceptable shape or null", () => {
  for (const frameMouse of [null, { tracking: 'any', encoding: 'sgr' }, { tracking: 'bogus' }]) {
    for (const tuiAppMouse of [undefined, true, false]) {
      for (const xtermProtocol of [undefined, 'NONE', 'ANY']) {
        const r = mouseState({ frameMouse, tuiAppMouse, xtermProtocol });
        if (r.mouse === null) { assert.strictEqual(r.active, false); continue; }
        assert.ok(C.MOUSE_TRACKING_VALUES.includes(r.mouse.tracking));
        assert.ok(C.MOUSE_ENCODING_VALUES.includes(r.mouse.encoding));
        assert.strictEqual(r.active, r.mouse.tracking !== 'none');
      }
    }
  }
});

// ---- wheelDeadZoneSnapshotRequest: empty-scrollback wheel-up dead zone ----
// A codex pane can end up with content in the viewport but EMPTY xterm scrollback
// (baseY===0): wheel-up is then a total no-op — altScreenWheelReport's forward branch requires
// (mouseActive||isAlt), the local-scroll path requires hasScrollback (baseY>0), there's no
// scrollbar, and nothing re-requests the server's composed history. This decides when to break
// that dead zone by requesting a fresh snapshot. The composed seed was retired, so claude
// no longer qualifies here — see the disqualifier test below.
const deadZone = C.wheelDeadZoneSnapshotRequest;
const DEAD_BASE = { deltaY: -50, baseY: 0, bufferType: 'normal', mouseActive: false, isAlt: false,
  agentKind: 'codex', exited: false, lastRequestAtMs: 0, nowMs: 10000 };

test('fires in the exact dead zone: wheel-up, no scrollback, no forward path, codex, not exited, throttle elapsed', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE }), true);
});

// Claude's composed seed is retired -- the dead-zone snapshot request no longer
// fires for a claude session, even though the shape (wheel-up, no scrollback, not exited,
// throttle elapsed) is otherwise identical to the codex case above.
test('the dead zone no longer fires for claude', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, agentKind: 'claude' }), false);
});

test('disqualifier: wheel-down (deltaY > 0) never fires', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, deltaY: 50 }), false);
});

test('disqualifier: scrollback already exists (baseY > 0) -> local-scroll path owns it', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, baseY: 5 }), false);
});

test('disqualifier: alternate buffer -> a real alt-screen surface has its own path', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, bufferType: 'alternate' }), false);
});

test('normal-buffer Codex snapshot request wins over stale mouse mode', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, mouseActive: true }), true);
});

// A live regression: an earlier ruling made `isAlt: true` a disqualifier here, so a SERVER-alt
// codex surface with no local scrollback (the post-resume/reload shape) never re-requested its
// composed history and the wheel went to the app as mouse reports instead. `isAlt` is accepted as
// a fact but is NOT a disqualifier for codex: the snapshot request is exactly how that shape gets
// its scrollback. The composed seed was retired entirely, so this server-alt shape
// no longer re-requests anything for claude, isAlt or not.
test('a server-alt surface with no local scrollback still re-requests the snapshot on wheel-up (codex)', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, isAlt: true }), true);
  assert.strictEqual(deadZone({ ...DEAD_BASE, isAlt: false }), true);
  assert.strictEqual(deadZone({ ...DEAD_BASE }), true);
});

test('a server-alt surface with no local scrollback does NOT re-request for claude', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, isAlt: true, agentKind: 'claude' }), false);
});

// A mouse-claiming
// alt-screen session has no composed seed to request -- the app owns its whole history in-app.
// This is the FIRST guard (checked ahead of every other disqualifier/qualifier above), so it wins
// over every other input combination, including ones that would otherwise fire (codex/claude,
// throttle elapsed, wheel-up, no scrollback).
test('appMouse && isAlt refuses the dead-zone snapshot regardless of every other input', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: true, isAlt: true }), false);
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: true, isAlt: true, agentKind: 'claude' }), false);
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: true, isAlt: true, deltaY: 50 }), false);
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: true, isAlt: true, baseY: 5 }), false);
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: true, isAlt: true, bufferType: 'alternate' }), false);
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: true, isAlt: true, lastRequestAtMs: 6000, nowMs: 10000 }), false);
  // appMouse alone (isAlt false) or isAlt alone (appMouse false) does NOT trigger it -- both must
  // be true, same as decideWheel's gate and terminalWheelRoute's new first arm.
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: true, isAlt: false }), true);
  assert.strictEqual(deadZone({ ...DEAD_BASE, appMouse: false, isAlt: true }), true);
});

test('disqualifier: unknown/empty/claude agentKind -> only codex has server-composed history', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, agentKind: '' }), false);
  assert.strictEqual(deadZone({ ...DEAD_BASE, agentKind: 'gemini' }), false);
  assert.strictEqual(deadZone({ ...DEAD_BASE, agentKind: 'claude' }), false);
});

test('disqualifier: exited session -> no snapshot to request', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, exited: true }), false);
});

test('disqualifier: throttle not yet elapsed', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, lastRequestAtMs: 9000, nowMs: 10000 }), false); // 1000ms < 4000ms default
});

test('throttle boundary: exactly throttleMs since the last request fires', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, lastRequestAtMs: 6000, nowMs: 10000 }), true); // exactly 4000ms
  assert.strictEqual(deadZone({ ...DEAD_BASE, lastRequestAtMs: 6001, nowMs: 10000 }), false); // 3999ms, just short
});

test('missing lastRequestAtMs is treated as 0', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, lastRequestAtMs: undefined, nowMs: 4000 }), true);
  assert.strictEqual(deadZone({ ...DEAD_BASE, lastRequestAtMs: undefined, nowMs: 3999 }), false);
});

test('custom throttleMs overrides the 4000ms default', () => {
  assert.strictEqual(deadZone({ ...DEAD_BASE, lastRequestAtMs: 9000, nowMs: 10000, throttleMs: 1000 }), true);
});

test('missing/null options -> false, never throws', () => {
  assert.strictEqual(deadZone(), false);
  assert.strictEqual(deadZone(null), false);
  assert.strictEqual(deadZone({}), false);
});

// ---- altScreenClickReports: press+release pair, SAME refusal rules as the wheel encoder ----
const { isPureMouseReportInput } = require('../public/js/mouse-input-class.js');
const click = C.altScreenClickReports;
const CLICK_BASE = { col: 5, row: 9, cols: 120, rows: 40, mouse: SGR };

test('sgr press/release bytes', () => {
  assert.deepStrictEqual(click({ ...CLICK_BASE, mouse: SGR }),
    { press: '\x1b[<0;5;9M', release: '\x1b[<0;5;9m', refusalReason: null });
});

test('x10 byte values match exactly (col=1,row=1)', () => {
  const r = click({ col: 1, row: 1, cols: 120, rows: 40, mouse: X10 });
  assert.strictEqual(r.press, '\x1b[M' + String.fromCharCode(32, 33, 33));   // chr(32+0) chr(32+1) chr(32+1)
  assert.strictEqual(r.release, '\x1b[M' + String.fromCharCode(35, 33, 33)); // chr(32+3) chr(32+1) chr(32+1)
});

test('utf8 (1005) shares the x10 byte form', () => {
  const utf8 = { tracking: 'any', encoding: 'utf8' };
  const r = click({ col: 1, row: 1, cols: 120, rows: 40, mouse: utf8 });
  assert.strictEqual(r.press, '\x1b[M' + String.fromCharCode(32, 33, 33));
  assert.strictEqual(r.release, '\x1b[M' + String.fromCharCode(35, 33, 33));
});

test('urxvt (1015) press 32;C;RM, release 35;C;RM', () => {
  const urxvt = { tracking: 'any', encoding: 'urxvt' };
  assert.deepStrictEqual(click({ col: 5, row: 9, cols: 120, rows: 40, mouse: urxvt }),
    { press: '\x1b[32;5;9M', release: '\x1b[35;5;9M', refusalReason: null });
});

test('col/row clamp to grid and to the 223 x10 ceiling', () => {
  const r = click({ col: 500, row: 500, cols: 300, rows: 300, mouse: X10 });
  assert.strictEqual(r.press, '\x1b[M' + String.fromCharCode(32, 255, 255)); // 32+223=255
});

test('no mouse signal / tracking none -> zero bytes, refusalReason mouse-mode-unknown', () => {
  assert.deepStrictEqual(click({ ...CLICK_BASE, mouse: null }),
    { press: '', release: '', refusalReason: 'mouse-mode-unknown' });
  assert.deepStrictEqual(click({ ...CLICK_BASE, mouse: { tracking: 'none', encoding: 'sgr' } }),
    { press: '', release: '', refusalReason: 'mouse-mode-unknown' });
  assert.deepStrictEqual(click(null), { press: '', release: '', refusalReason: 'mouse-mode-unknown' });
  assert.deepStrictEqual(click({ ...CLICK_BASE, mouse: { tracking: 'vt220', encoding: 'sgr' } }),
    { press: '', release: '', refusalReason: 'mouse-mode-unknown' }, 'off-vocabulary tracking is no signal');
});

test('sgr-pixels (1016) refuses -- cell coordinates, no pixel geometry to invent', () => {
  assert.deepStrictEqual(click({ ...CLICK_BASE, mouse: { tracking: 'any', encoding: 'sgr-pixels' } }),
    { press: '', release: '', refusalReason: 'mouse-encoding-unsupported' });
});

test('isPureMouseReportInput(press + release) is true for sgr, x10, utf8 and urxvt', () => {
  for (const mouse of [SGR, X10, { tracking: 'any', encoding: 'utf8' }, { tracking: 'any', encoding: 'urxvt' }]) {
    const r = click({ ...CLICK_BASE, mouse });
    assert.strictEqual(isPureMouseReportInput(r.press + r.release), true, JSON.stringify(mouse));
  }
});

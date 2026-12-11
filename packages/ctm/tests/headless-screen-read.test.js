'use strict';

// The styled VIEWPORT read behind
// the new `getScreen` worker op, and the per-terminal OSC 8 ring it reports hyperlinks from.
//
// Runs merged by identical style, inverse/bold bits
// Wide characters counted once, true colour round-trip, terminal modes
// The OSC 8 ring (the target the mirror saw, rebased to a viewport row) and its bounds
//
// Nothing here names a command, a provider or a screen phrase: the read is the terminal's own grid.

const test = require('node:test');
const assert = require('node:assert/strict');

const svc = require('../lib/headless-term-service');
const S = require('../lib/headless-term-service/state');
const { readScreen } = require('../lib/headless-term-service/parts/screen-read');

const replies = [];
svc.bindHeadlessTerminalService({ postMessage: (message) => replies.push(message) });

const write = (term, d) => new Promise((resolve) => term.write(d, resolve));

test('readScreen merges style-identical neighbours into runs (inverse then bold)', async () => {
  const entry = svc.getOrCreate('screen-runs', 80, 24);
  await write(entry.term, 'a\x1b[7mINV\x1b[0m\x1b[1mB');

  const screen = readScreen(entry);
  assert.deepEqual(screen.lines[0], [
    ['a', 0, null, null],
    ['INV', 16, null, null],
    ['B', 1, null, null],
  ]);
  // ...and nothing else on the row: trailing default-styled blanks are dropped.
  assert.equal(screen.lines.length, 24);
  assert.equal(screen.cols, 80);
  assert.equal(screen.rows, 24);
  assert.equal(screen.buffer, 'normal');
  assert.deepEqual(screen.cursor, { x: 5, y: 0, visible: true });
  assert.equal(typeof screen.fingerprint, 'string');
  assert.ok(screen.fingerprint.length > 0);
});

test('wide characters contribute once, true colour round-trips, modes are reported', async () => {
  const entry = svc.getOrCreate('screen-wide-color', 80, 24);
  await write(entry.term, '\x1b[?2004h漢字x\x1b[38;2;1;2;3mZ');

  const screen = readScreen(entry);
  // '漢字x' is three cells of run text (each wide glyph once) — not five padded cells.
  assert.deepEqual(screen.lines[0], [['漢字x', 0, null, null], ['Z', 0, '#010203', null]]);
  assert.equal(screen.modes.bracketedPaste, true);
  assert.equal(screen.modes.appCursor, false);
});

test('the 16-colour and 256-colour palettes are reported as their indices', async () => {
  const entry = svc.getOrCreate('screen-palette', 80, 24);
  await write(entry.term, '\x1b[31mA\x1b[38;5;196mB\x1b[48;2;255;0;128mC\x1b[0m\x1b[3mD\x1b[4mE\x1b[9mF');

  const screen = readScreen(entry);
  assert.deepEqual(screen.lines[0], [
    ['A', 0, 1, null],
    ['B', 0, 196, null],
    ['C', 0, 196, '#ff0080'],
    ['D', 4, null, null],      // italic
    ['E', 12, null, null],     // italic | underline
    ['F', 76, null, null],     // italic | underline | strikethrough
  ]);
});

test('an OSC 8 open is recorded on the entry ring and read back as a viewport row', async () => {
  const url = 'https://login.example.invalid/oauth/authorize?code=true&client_id=fake'
    + '&response_type=code&state=deadbeef&scope=user%3Ainference+org%3Aread+offline_access';
  const entry = svc.getOrCreate('screen-osc8', 80, 24);
  await write(entry.term, "Browser didn't open? Use the url below to sign in:\r\n\r\n"
    + '\x1b]8;;' + url + '\x1b\\' + url + '\x1b]8;;\x1b\\' + '\r\n');

  assert.equal(entry.oscLinks.length, 1);
  assert.equal(entry.oscLinks[0].uri, url);
  assert.equal(entry.oscLinks[0].absRow, 2);

  const screen = readScreen(entry);
  assert.deepEqual(screen.oscLinks, [{ uri: url, row: 2 }]);
  // The visible text is untouched by the ring (the handler still returns true).
  assert.equal(screen.lines[2].map((run) => run[0]).join('').length, 80);
});

test('the ring keeps the newest 32 targets, and a mirror reset empties it', async () => {
  const entry = svc.getOrCreate('screen-osc8-ring', 80, 24);
  let out = '';
  for (let i = 0; i < 40; i += 1) out += '\x1b]8;;https://e.invalid/' + i + '\x1b\\x\x1b]8;;\x1b\\';
  await write(entry.term, out);

  assert.equal(entry.oscLinks.length, 32);
  assert.equal(entry.oscLinks[0].uri, 'https://e.invalid/8');
  assert.equal(entry.oscLinks[31].uri, 'https://e.invalid/39');

  await svc.handleMessage({ type: 'reset', sessionId: 'screen-osc8-ring' });
  assert.equal(entry.oscLinks.length, 0);
});

test('the getScreen op answers {type:screen} with the viewport, and null when there is no mirror', async () => {
  const entry = svc.getOrCreate('screen-op', 20, 4);
  await write(entry.term, 'hi');

  replies.length = 0;
  await svc.handleMessage({ type: 'getScreen', sessionId: 'screen-op', requestId: 'req-known' });
  const hit = replies.find((m) => m.requestId === 'req-known');
  assert.ok(hit, 'the op must answer the requestId it was given');
  assert.equal(hit.type, 'screen');
  assert.equal(hit.sessionId, 'screen-op');
  assert.equal(hit.screen.cols, 20);
  assert.equal(hit.screen.rows, 4);
  assert.deepEqual(hit.screen.lines[0], [['hi', 0, null, null]]);

  replies.length = 0;
  await svc.handleMessage({ type: 'getScreen', sessionId: 'screen-op-absent', requestId: 'req-absent' });
  const miss = replies.find((m) => m.requestId === 'req-absent');
  assert.ok(miss, 'a session with no mirror is still answered');
  assert.equal(miss.type, 'screen');
  assert.equal(miss.screen, null);
});

test('readScreen is null for an entry with no terminal, and S.readScreen is the wired export', () => {
  assert.equal(readScreen(null), null);
  assert.equal(readScreen({}), null);
  assert.equal(typeof S.readScreen, 'function');
  const entry = svc.getOrCreate('screen-wiring', 10, 2);
  assert.deepEqual(S.readScreen(entry), readScreen(entry));
});

// ── The mouse-tracking mode ─────────────────────────────────────────────
// The app's own `surface.mouse` vocabulary, read through lib/state-sync/surface-mouse.js. The phone
// clicks only on `encoding === 'sgr'`, so the wire carries both the tracking mode and the encoding.
test('a mirror fed the SGR mouse DECSETs reports tracking on and encoding sgr', async () => {
  const entry = svc.getOrCreate('screen-mouse-sgr', 80, 24);
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'none', encoding: 'x10' },
    'an untouched mirror reports no mouse and the x10 fallback');

  await write(entry.term, '\x1b[?1000h\x1b[?1006h');
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'vt200', encoding: 'sgr' });

  // Turning the encoding off returns to the fail-closed default the phone refuses to click on.
  await write(entry.term, '\x1b[?1006l');
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'vt200', encoding: 'x10' });

  // The other tracking modes xterm names, and the SGR-pixels encoder, round-trip through the read.
  await write(entry.term, '\x1b[?1000l\x1b[?1002h');
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'drag', encoding: 'x10' });
  await write(entry.term, '\x1b[?1002l\x1b[?1003h');
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'any', encoding: 'x10' });
  await write(entry.term, '\x1b[?1003l\x1b[?9h');
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'x10', encoding: 'x10' });
  await write(entry.term, '\x1b[?9l\x1b[?1000h\x1b[?1016h');
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'vt200', encoding: 'sgr-pixels' });

  // A mirror reset is a new process generation: the modes read back to the fail-closed default.
  await svc.handleMessage({ type: 'reset', sessionId: 'screen-mouse-sgr' });
  assert.deepEqual(readScreen(entry).modes.mouse, { tracking: 'none', encoding: 'x10' });
});

// ── The OSC 8 ring is tagged by buffer and survives a ?1049l round trip ─
test('normal-buffer links are kept across an alternate-buffer round trip', async () => {
  const url = 'https://e.invalid/oauth';
  const entry = svc.getOrCreate('screen-f6', 40, 6);
  await write(entry.term, '\x1b]8;;' + url + '\x1b\\x\x1b]8;;\x1b\\');
  assert.equal(entry.oscLinks.length, 1, 'the normal screen recorded its target');
  assert.deepEqual(readScreen(entry).oscLinks.map((l) => l.uri), [url]);

  // ENTER the alternate buffer: the normal link is not shown in the alternate viewport read, but it is
  // NOT discarded -- it is still drawn on the normal screen a later ?1049l reveals.
  await write(entry.term, '\x1b[?1049h');
  assert.equal(readScreen(entry).buffer, 'alternate');
  assert.deepEqual(readScreen(entry).oscLinks, [], 'the alternate viewport does not show normal links');
  assert.equal(entry.oscLinks.length, 1, 'the normal-buffer link survives the switch into alternate');

  // A target drawn ON the alternate screen is shown while alternate is active.
  await write(entry.term, '\x1b]8;;' + url + '/alt\x1b\\y\x1b]8;;\x1b\\');
  assert.deepEqual(readScreen(entry).oscLinks.map((l) => l.uri), [url + '/alt']);
  assert.equal(entry.oscLinks.length, 2, 'both buffers now hold a target');

  // LEAVE the alternate buffer: the normal-buffer link is visible again, still valid.
  await write(entry.term, '\x1b[?1049l');
  assert.equal(readScreen(entry).buffer, 'normal');
  assert.deepEqual(readScreen(entry).oscLinks.map((l) => l.uri), [url],
    'the normal-buffer link is recovered on the way back');

  // RE-ENTER the alternate buffer: the stale alternate-tagged entry is dropped, the normal one kept.
  await write(entry.term, '\x1b[?1049h');
  assert.equal(entry.oscLinks.length, 1, 're-entering alternate drops the stale alternate-tagged entry');
  assert.equal(entry.oscLinks[0].buffer, 'normal');
  assert.deepEqual(readScreen(entry).oscLinks, [], 'and the alternate viewport is empty again');
});

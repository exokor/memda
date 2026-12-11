'use strict';
// Pins lib/restore-seed-modes.js -- the content-only transform a restore seed must pass
// through before it reaches a NEW process's headless mirror. The first two cases are the pure table;
// the third drives the REAL @xterm/headless terminal (no real Claude process) and asserts BOTH the
// bug (the raw seed leaves the buffer on the alternate screen, losing every line) and the fix
// (the cleaned seed lands in the normal buffer with the dead process's last screen as history).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const {
  contentOnlyRestoreSeed,
  dropNormalUnderLiveAlt,
  ALT_SCREEN_PARAMS,
  MOUSE_PARAMS,
} = require('../lib/restore-seed-modes');

// ── Alt enter -> push-out, cursor home ─────────────────────────────────────────
test('a lone alt-screen enter becomes a push-out of `rows` lines', () => {
  const result = contentOnlyRestoreSeed('\x1b[?1049h\x1b[Hpic', 3);
  assert.equal(result.data, '\x1b[3;1H\n\n\n\x1b[H\x1b[Hpic');
  assert.equal(result.altEntersConverted, 1);
  assert.equal(result.altLeavesDropped, 0);
  assert.equal(result.mouseEnablesDropped, 0);
});

// ── multi-param DECSET, leaves, mouse enables/disables, invalid rows ────────────
test('multi-param DECSET keeps its other params, order defined, counts exact', () => {
  const multi = contentOnlyRestoreSeed('\x1b[?2004;1049;1006h', 3);
  // 2004 (bracketed paste) stays, placed BEFORE the push-out; 1049 converted; 1006 dropped.
  assert.equal(multi.data, '\x1b[?2004h\x1b[3;1H\n\n\n\x1b[H');
  assert.equal(multi.altEntersConverted, 1);
  assert.equal(multi.altLeavesDropped, 0);
  assert.equal(multi.mouseEnablesDropped, 1);
});

test('alt-screen leaves are dropped (other params kept)', () => {
  const result = contentOnlyRestoreSeed('a\x1b[?1049lb\x1b[?47lc\x1b[?1047ld', 3);
  assert.equal(result.data, 'abcd');
  assert.equal(result.altEntersConverted, 0);
  assert.equal(result.altLeavesDropped, 3);
  assert.equal(result.mouseEnablesDropped, 0);

  const mixed = contentOnlyRestoreSeed('\x1b[?2004;1049l', 3);
  assert.equal(mixed.data, '\x1b[?2004l');
  assert.equal(mixed.altLeavesDropped, 1);
});

test('every mouse enable is dropped, incl. inside a multi-param DECSET; disables are kept', () => {
  const enables = contentOnlyRestoreSeed(
    `\x1b[?${MOUSE_PARAMS.join(';')}h`, 3,
  );
  assert.equal(enables.data, '');
  assert.equal(enables.mouseEnablesDropped, MOUSE_PARAMS.length);
  assert.equal(enables.altEntersConverted, 0);

  const disables = contentOnlyRestoreSeed(`\x1b[?${MOUSE_PARAMS.join(';')}l`, 3);
  assert.equal(disables.data, `\x1b[?${MOUSE_PARAMS.join(';')}l`);
  assert.equal(disables.mouseEnablesDropped, 0);
  assert.equal(disables.altLeavesDropped, 0);
});

test('an invalid row count drops alt enters (no push-out) but still counts them', () => {
  for (const rows of [0, -1, NaN, undefined, null, 1.5, '3']) {
    const result = contentOnlyRestoreSeed('\x1b[?1049h\x1b[Hpic', rows);
    assert.equal(result.data, '\x1b[Hpic', `rows=${String(rows)} must drop the enter with no push-out`);
    assert.equal(result.altEntersConverted, 1, `rows=${String(rows)} must still count the enter`);
    assert.equal(result.altLeavesDropped, 0);
    assert.equal(result.mouseEnablesDropped, 0);
  }
});

test('non-string input and a mode-free string are returned untouched with zero counts', () => {
  assert.deepEqual(contentOnlyRestoreSeed(null, 3), {
    data: null, altEntersConverted: 0, altLeavesDropped: 0, mouseEnablesDropped: 0,
  });
  const plain = 'just text\r\nwith no modes';
  const result = contentOnlyRestoreSeed(plain, 3);
  assert.equal(result.data, plain);
  assert.equal(result.altEntersConverted + result.altLeavesDropped + result.mouseEnablesDropped, 0);
});

test('the exported param lists match the expected values', () => {
  assert.deepEqual(ALT_SCREEN_PARAMS, [1049, 1047, 47]);
  assert.deepEqual(MOUSE_PARAMS, [1000, 1002, 1003, 1005, 1006, 1015, 1016]);
});

// ── With `{ dropAltPicture: true }` the transform removes every alternate-screen
// SPAN (alt ENTER .. the next alt LEAVE, or the seed's end) instead of turning the enter into a
// push-out that keeps the dead process's full-screen picture as normal-buffer history.
test('a terminated alt span is removed whole; its enter is not counted as converted', () => {
  const result = contentOnlyRestoreSeed('pre\x1b[?1049h\x1b[Hpic\x1b[?1049lpost', 3, { dropAltPicture: true });
  assert.equal(result.data, 'prepost');
  assert.equal(result.altPicturesDropped, 1);
  assert.equal(result.altEntersConverted, 0);
  assert.equal(result.altLeavesDropped, 0);
  assert.equal(result.mouseEnablesDropped, 0);
});

test('an unterminated span runs to the end of the seed; no push-out is emitted', () => {
  const result = contentOnlyRestoreSeed('pre\x1b[?1049h\x1b[Hpic', 3, { dropAltPicture: true });
  assert.equal(result.data, 'pre');
  assert.equal(result.altPicturesDropped, 1);
  assert.equal(result.altEntersConverted, 0);
  // A push-out would have contained the cursor-position prefix; nothing may survive here.
  assert.doesNotMatch(result.data, /\dH/);
});

test('the DECSET opening a span keeps its non-alt, non-mouse params; the mouse enable is counted', () => {
  const result = contentOnlyRestoreSeed('\x1b[?2004;1049;1006hpic', 3, { dropAltPicture: true });
  assert.equal(result.data, '\x1b[?2004h');
  assert.equal(result.mouseEnablesDropped, 1);
  assert.equal(result.altPicturesDropped, 1);
  assert.equal(result.altEntersConverted, 0);
});

test('two spans in one seed are both dropped and both counted', () => {
  const result = contentOnlyRestoreSeed(
    'a\x1b[?1049hone\x1b[?1049lb\x1b[?47htwo\x1b[?47lc', 3, { dropAltPicture: true },
  );
  assert.equal(result.data, 'abc');
  assert.equal(result.altPicturesDropped, 2);
  assert.equal(result.altEntersConverted, 0);
  assert.equal(result.altLeavesDropped, 0);
});

test('bytes inside a dropped span go with it -- DECSET/DECRST included, uncounted', () => {
  const result = contentOnlyRestoreSeed(
    'a\x1b[?1049h\x1b[?1006h\x1b[?2004hmid\x1b[?1006l\x1b[?2004lpic\x1b[?1049lb', 3,
    { dropAltPicture: true },
  );
  // Everything from the enter up to and including the leave is discarded with the span.
  assert.equal(result.data, 'ab');
  assert.equal(result.altPicturesDropped, 1);
  assert.equal(result.mouseEnablesDropped, 0);
  assert.equal(result.altLeavesDropped, 0);
});

test('text after the leave is kept and still goes through the existing mode rules', () => {
  const result = contentOnlyRestoreSeed(
    '\x1b[?1049hpic\x1b[?1049ltail\x1b[?1006h\x1b[?1049hagain', 3, { dropAltPicture: true },
  );
  // `tail` survives; the post-leave mouse enable is dropped and counted; the second span runs to
  // the end of the seed.
  assert.equal(result.data, 'tail');
  assert.equal(result.mouseEnablesDropped, 1);
  assert.equal(result.altPicturesDropped, 2);
});

test('{dropAltPicture:false} is byte-identical to no option at all', () => {
  const inputs = [
    ['\x1b[?1049h\x1b[Hpic', 3], // first case's input
    ['\x1b[?2004;1049;1006h', 3], // second case's input
    ['a\x1b[?1049lb\x1b[?47lc\x1b[?1047ld', 3],
    ['\x1b[?1049h\x1b[Hpic\x1b[?1049lpost', 3],
    ['plain\r\ntext with no modes', 45],
    ['\x1b[?h\x1b[?l', 45],
  ];
  for (const [data, rows] of inputs) {
    const off = contentOnlyRestoreSeed(data, rows);
    const explicit = contentOnlyRestoreSeed(data, rows, { dropAltPicture: false });
    assert.equal(explicit.data, off.data, `data must match for ${JSON.stringify(data)}`);
    assert.equal(explicit.altEntersConverted, off.altEntersConverted);
    assert.equal(explicit.altLeavesDropped, off.altLeavesDropped);
    assert.equal(explicit.mouseEnablesDropped, off.mouseEnablesDropped);
    assert.equal(explicit.altPicturesDropped, 0);
  }
});

// ── Headless replay against a real @xterm/headless terminal ─────────────────────
const COLS = 80;
const ROWS = 10;
const SEED_LINE_COUNT = 7;

function seedLines() {
  const out = [];
  for (let i = 0; i < SEED_LINE_COUNT; i++) out.push(`seed line ${i}`);
  return out;
}
function rawSeed() {
  // The persisted snapshot of a fullscreen process: SerializeAddon emits a leading ?1049h
  // then the visible picture.
  return `\x1b[?1049h\x1b[H${seedLines().join('\r\n')}\r\n`;
}
function inlineStream(n = 60) {
  let out = '';
  for (let i = 0; i < n; i++) out += `line ${i}\r\n`;
  return out;
}
function write(term, data) {
  return new Promise((resolve) => { term.write(data, resolve); });
}
function rowText(normal, index) {
  const line = normal.getLine(index);
  return line ? line.translateToString(true).trim() : '';
}
function normalLines(term) {
  const normal = term.buffer.normal;
  const out = [];
  for (let i = 0; i < normal.length; i++) out.push(rowText(normal, i));
  return out;
}

test('an inline process fed the RAW seed is trapped on the alternate buffer (the bug)', async () => {
  const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true });
  try {
    await write(term, rawSeed());
    await write(term, inlineStream());
    assert.equal(term.buffer.active.type, 'alternate',
      'without the transform the mirror must stay on the alternate screen (this is the incident)');
    assert.equal(term.buffer.normal.baseY, 0, 'the normal buffer receives nothing while the alternate screen is active');
  } finally {
    term.dispose();
  }
});

test('the CLEANED seed lands the inline process in the normal buffer with the seed as history', async () => {
  const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true });
  try {
    const cleaned = contentOnlyRestoreSeed(rawSeed(), ROWS);
    assert.equal(cleaned.altEntersConverted, 1);
    assert.equal(cleaned.mouseEnablesDropped, 0);
    await write(term, cleaned.data);
    await write(term, inlineStream());

    assert.equal(term.buffer.active.type, 'normal', 'the cleaned seed keeps the new process on the normal buffer');
    const lines = normalLines(term);
    for (const seedLine of seedLines()) {
      assert.ok(lines.includes(seedLine), `normal history must still contain the seed line ${JSON.stringify(seedLine)}`);
    }
    assert.ok(lines.includes('line 0'), 'normal history must contain the inline stream from its first row');
  } finally {
    term.dispose();
  }
});

test('a fullscreen process still gets its own alt screen and mouse after the cleaned seed', async () => {
  const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true });
  try {
    const cleaned = contentOnlyRestoreSeed(rawSeed(), ROWS);
    await write(term, cleaned.data);
    await write(term, '\x1b[?1049h\x1b[?1000h\x1b[?1006h');
    assert.equal(term.buffer.active.type, 'alternate', 'the live process owns its own alt-screen entry');
    assert.notEqual(term.modes.mouseTrackingMode, 'none', 'the live process owns its own mouse enable');
  } finally {
    term.dispose();
  }
});

// ── The real thing:
// a full-screen Claude frame serialized by SerializeAddon, then
// restored three times through the transform, exactly as the server does it. With the picture
// dropped the normal buffer gains no prompt box, no status line and no blank padding; without
// the option the same replay reproduces the reported bug (that half is the red-on-old-behavior
// proof that this test measures the symptom, not a tautology).
const RESTORE_COLS = 80;
const RESTORE_ROWS = 45;

function inlineSeedLines(n = 10) {
  let out = '';
  for (let i = 0; i < n; i += 1) out += `inline line ${i}\r\n`;
  return out;
}

// The dead process's full-screen frame: conversation rows at the top, then the
// prompt box (`────` / `❯ ` / `────`) and the `⏵⏵ auto mode on` status line on the last rows.
function claudeFullscreenFrame() {
  let out = '\x1b[?1049h\x1b[H\x1b[2J';
  for (let i = 0; i < 12; i += 1) out += `conv row ${i}\r\n`;
  out += '\x1b[42;1H' + '─'.repeat(20);
  out += '\x1b[43;1H❯ ';
  out += '\x1b[44;1H' + '─'.repeat(24);
  out += '\x1b[45;1H  ⏵⏵ auto mode on';
  return out;
}

// One restore generation: a brand-new mirror (as a restored session gets), fed the seed and then
// the frame the restored process paints, serialized again the way the server snapshots it.
async function restoreGeneration(seed, dropAltPicture) {
  const term = new Terminal({
    cols: RESTORE_COLS, rows: RESTORE_ROWS, scrollback: 2000, allowProposedApi: true,
  });
  const addon = new SerializeAddon();
  term.loadAddon(addon);
  try {
    await write(term, seed);
    await write(term, claudeFullscreenFrame());
    return { snapshot: addon.serialize(), lines: normalLines(term) };
  } finally {
    term.dispose();
  }
}

async function replayRestores(dropAltPicture) {
  const gen0 = await restoreGeneration(inlineSeedLines(), dropAltPicture);
  const gen1 = await restoreGeneration(
    contentOnlyRestoreSeed(gen0.snapshot, RESTORE_ROWS, { dropAltPicture }).data, dropAltPicture,
  );
  const gen2 = await restoreGeneration(
    contentOnlyRestoreSeed(gen1.snapshot, RESTORE_ROWS, { dropAltPicture }).data, dropAltPicture,
  );
  return gen2.lines;
}

// The same harness, but run the way the server ran it BEFORE this change (`dropAltPicture:false`,
// so every alt picture is pushed out into normal-buffer history). Three generations reproduce the
// copies measured on disk; the newest snapshot is then restored with the new option.
// Built once: the copy reproduction is the shared fixture of the three tests below.
let legacyReplayPromise = null;
function legacyReplay() {
  if (!legacyReplayPromise) {
    legacyReplayPromise = (async () => {
      const gen0 = await restoreGeneration(inlineSeedLines(), false);
      const gen1 = await restoreGeneration(
        contentOnlyRestoreSeed(gen0.snapshot, RESTORE_ROWS, { dropAltPicture: false }).data, false,
      );
      return restoreGeneration(
        contentOnlyRestoreSeed(gen1.snapshot, RESTORE_ROWS, { dropAltPicture: false }).data, false,
      );
    })();
  }
  return legacyReplayPromise;
}

function promptRows(lines) {
  return lines.filter((line) => /^\s*❯/.test(line));
}
function nonBlankRows(lines) {
  return lines.filter((line) => line !== '');
}

// One restore generation of an arbitrary seed, as the server does it (transform, feed, frame,
// serialize) -- the same shape replayRestores uses, but returning the terminal's normal buffer.
async function restoreOnce(seed) {
  const term = new Terminal({
    cols: RESTORE_COLS, rows: RESTORE_ROWS, scrollback: 2000, allowProposedApi: true,
  });
  try {
    await write(term, seed);
    await write(term, claudeFullscreenFrame());
    return normalLines(term);
  } finally {
    term.dispose();
  }
}

// The longest run of blank rows that sits BETWEEN the first and last non-blank rows.
function longestInteriorBlankRun(lines) {
  const first = lines.findIndex((line) => line !== '');
  if (first < 0) return 0;
  let last = lines.length - 1;
  while (last > first && lines[last] === '') last -= 1;
  let longest = 0;
  let run = 0;
  for (let i = first; i <= last; i += 1) {
    if (lines[i] === '') { run += 1; if (run > longest) longest = run; } else run = 0;
  }
  return longest;
}

test('three restores of a full-screen Claude frame add no prompt box, status line or blank padding', async () => {
  const lines = await replayRestores(true);
  const offenders = lines.filter((line) => /^❯|auto mode on/.test(line));
  assert.deepEqual(offenders, [],
    'the dead process\'s prompt box / status line must not reach normal-buffer history');
  assert.equal(longestInteriorBlankRun(lines), 0,
    `restores must not pad history with blank rows; normal buffer was ${JSON.stringify(lines)}`);
  assert.ok(lines.filter((line) => line.startsWith('inline line ')).length >= 10,
    'the pre-alt normal history must survive the restore');
});

test('the same replay WITHOUT the option keeps the dead frame -- this is the reported bug', async () => {
  const lines = await replayRestores(false);
  assert.ok(lines.some((line) => /^❯|auto mode on/.test(line)),
    `without the drop the dead frame accumulates in history; normal buffer was ${JSON.stringify(lines)}`);
  assert.ok(longestInteriorBlankRun(lines) >= 4,
    `without the drop the push-out leaves a >=4-row blank run; normal buffer was ${JSON.stringify(lines)}`);
});

// ── `dropNormalUnderAlt` also drops the seed's normal-buffer prefix when the
// last alt enter is never closed -- SerializeAddon's "serialized while the alternate screen was
// active" grammar, and the measurement showed that such a process paints nothing real into the normal
// buffer. The DEC private modes already emitted before that enter are kept, in order; the opening
// DECSET's own non-alt, non-mouse params are kept exactly once. A seed with no alt enter, a seed
// whose last alt span is closed, and every call without the option are byte-identical to before.
test('an unclosed alt enter drops the normal prefix but keeps the modes already emitted', () => {
  const result = contentOnlyRestoreSeed('pre\x1b[?2004hrows\x1b[?1049h\x1b[Hpic', 3,
    { dropAltPicture: true, dropNormalUnderAlt: true });
  assert.equal(result.data, '\x1b[?2004h');
  assert.equal(result.altPicturesDropped, 1);
  assert.equal(result.altEntersConverted, 0);
  assert.equal(result.normalPrefixBytesDropped, 'prerows'.length);
});

test('the opening multi-param DECSET keeps its own kept params -- once, not lost', () => {
  const multi = contentOnlyRestoreSeed('x\x1b[?2004;1049;1006hpic', 3,
    { dropAltPicture: true, dropNormalUnderAlt: true });
  assert.equal(multi.data, '\x1b[?2004h');
  assert.equal(multi.mouseEnablesDropped, 1);
  assert.equal(multi.altPicturesDropped, 1);
  assert.equal(multi.normalPrefixBytesDropped, 1);

  // A mode kept out of the prefix AND the opening DECSET's own head: both survive, once each.
  const both = contentOnlyRestoreSeed('pre\x1b[?2004hrows\x1b[?1004;1049hpic', 3,
    { dropAltPicture: true, dropNormalUnderAlt: true });
  assert.equal(both.data, '\x1b[?2004h\x1b[?1004h');
  assert.equal(both.normalPrefixBytesDropped, 'prerows'.length);
});

test('a closed last alt span drops nothing of the normal buffer', () => {
  const seed = 'a\x1b[?1049hpic\x1b[?1049lb';
  const withOption = contentOnlyRestoreSeed(seed, 3, { dropAltPicture: true, dropNormalUnderAlt: true });
  const without = contentOnlyRestoreSeed(seed, 3, { dropAltPicture: true });
  assert.equal(withOption.data, without.data, 'the output must match dropAltPicture alone');
  assert.equal(withOption.data, 'ab');
  assert.equal(withOption.normalPrefixBytesDropped, 0);
});

test('only the LAST unclosed enter sets the drop boundary (a closed span clears it)', () => {
  // A closed span, then a later unclosed one: everything up to the second enter is residue, and
  // only what that enter emitted (its kept params) survives.
  const result = contentOnlyRestoreSeed('a\x1b[?1049hpic\x1b[?1049lb\x1b[?2004;1049hmore', 3,
    { dropAltPicture: true, dropNormalUnderAlt: true });
  assert.equal(result.data, '\x1b[?2004h');
  assert.equal(result.altPicturesDropped, 2);
  assert.equal(result.normalPrefixBytesDropped, 'ab'.length);
});

test('a DECRST in the dropped prefix is kept like a DECSET (order preserved)', () => {
  const result = contentOnlyRestoreSeed('x\x1b[?2004l\x1b[?1049hpic', 3,
    { dropAltPicture: true, dropNormalUnderAlt: true });
  assert.equal(result.data, '\x1b[?2004l');
  assert.equal(result.normalPrefixBytesDropped, 'x'.length);
});

test('an inline seed (no alt enter) is byte-identical with the option set', () => {
  const inline = 'line1\r\nline2\x1b[?2004h';
  const result = contentOnlyRestoreSeed(inline, 45,
    { dropAltPicture: true, dropNormalUnderAlt: true });
  assert.equal(result.data, inline);
  assert.equal(result.normalPrefixBytesDropped, 0);
});

test('without dropNormalUnderAlt the output is byte-identical to the option-less transform', () => {
  const inputs = [
    ['pre\x1b[?2004hrows\x1b[?1049h\x1b[Hpic', 3],
    ['x\x1b[?2004;1049;1006hpic', 3],
    ['a\x1b[?1049hpic\x1b[?1049lb', 3],
    ['\x1b[?1049h\x1b[Hpic', 3],
    ['line1\r\nline2\x1b[?2004h', 45],
  ];
  for (const [data, rows] of inputs) {
    const explicit = contentOnlyRestoreSeed(data, rows,
      { dropAltPicture: true, dropNormalUnderAlt: false });
    const off = contentOnlyRestoreSeed(data, rows, { dropAltPicture: true });
    assert.equal(explicit.data, off.data, `data must match for ${JSON.stringify(data)}`);
    assert.equal(explicit.normalPrefixBytesDropped, 0);
    // The early "nothing changed" return carries the field too.
    const untouched = contentOnlyRestoreSeed(data, rows, { dropNormalUnderAlt: true });
    assert.equal(untouched.data, contentOnlyRestoreSeed(data, rows).data);
    assert.equal(untouched.normalPrefixBytesDropped, 0);
  }
});

test('(red half): three legacy restores leave >= 2 stale prompt copies in the normal buffer', async () => {
  const legacy = await legacyReplay();
  assert.ok(promptRows(legacy.lines).length >= 2,
    `the legacy replay must reproduce the measured copies; normal buffer was ${JSON.stringify(legacy.lines)}`);
});

test('restoring the legacy snapshot with dropNormalUnderAlt leaves a clean normal buffer', async () => {
  const legacy = await legacyReplay();
  const cleaned = contentOnlyRestoreSeed(legacy.snapshot, RESTORE_ROWS,
    { dropAltPicture: true, dropNormalUnderAlt: true });
  assert.ok(cleaned.normalPrefixBytesDropped > 0, 'the stale normal prefix must be counted as dropped');
  const lines = await restoreOnce(cleaned.data);
  assert.deepEqual(promptRows(lines), [],
    `no prompt box may reach history; normal buffer was ${JSON.stringify(lines)}`);
  assert.deepEqual(lines.filter((line) => line.includes('⏵⏵')), [],
    `no status line may reach history; normal buffer was ${JSON.stringify(lines)}`);
  assert.deepEqual(nonBlankRows(lines), [],
    `nothing of the dead process may reach history; normal buffer was ${JSON.stringify(lines)}`);
});

test('the same restore WITHOUT dropNormalUnderAlt keeps the copies (non-tautological)', async () => {
  const legacy = await legacyReplay();
  const kept = contentOnlyRestoreSeed(legacy.snapshot, RESTORE_ROWS, { dropAltPicture: true });
  assert.equal(kept.normalPrefixBytesDropped, 0);
  const lines = await restoreOnce(kept.data);
  assert.ok(promptRows(lines).length >= 1,
    `without the option the stale prompt box survives; normal buffer was ${JSON.stringify(lines)}`);
  assert.ok(lines.some((line) => line.includes('⏵⏵')),
    `without the option the stale status line survives; normal buffer was ${JSON.stringify(lines)}`);
});

// ── The LIVE-mirror transform:
// dropNormalUnderLiveAlt is the LIVE-mirror transform: it keeps everything from the final unclosed alt
// enter on VERBATIM, dropping only the normal prefix under it, and keeps the DEC private modes already
// emitted there. ─────────────────────────────────────────────────────────────────────────
test('an unclosed alt enter drops the normal prefix (keeping the modes emitted in it)', () => {
  const result = dropNormalUnderLiveAlt('pre\x1b[?2004hrows\x1b[?1049h\x1b[Hpic');
  assert.equal(result.data, '\x1b[?2004h\x1b[?1049h\x1b[Hpic');
  assert.equal(result.normalPrefixBytesDropped, 7);
});

test('a multi-param DECSET opens the span; only the bytes before it are dropped', () => {
  const result = dropNormalUnderLiveAlt('x\x1b[?2004;1049;1006hpic');
  assert.equal(result.data, '\x1b[?2004;1049;1006hpic');
  assert.equal(result.normalPrefixBytesDropped, 1);
});

test('a closed last alt span and a no-alt string are returned unchanged with 0 dropped', () => {
  const closed = dropNormalUnderLiveAlt('a\x1b[?1049hpic\x1b[?1049lb');
  assert.equal(closed.data, 'a\x1b[?1049hpic\x1b[?1049lb');
  assert.equal(closed.normalPrefixBytesDropped, 0);
  const inline = dropNormalUnderLiveAlt('line1\r\nline2\x1b[?2004h');
  assert.equal(inline.data, 'line1\r\nline2\x1b[?2004h');
  assert.equal(inline.normalPrefixBytesDropped, 0);
});

test('dropNormalUnderLiveAlt is idempotent and non-string input passes through', () => {
  for (const data of [
    'pre\x1b[?2004hrows\x1b[?1049h\x1b[Hpic',
    'x\x1b[?2004;1049;1006hpic',
    'a\x1b[?1049hpic\x1b[?1049lb',
    'line1\r\nline2\x1b[?2004h',
  ]) {
    const once = dropNormalUnderLiveAlt(data);
    const twice = dropNormalUnderLiveAlt(once.data);
    assert.equal(twice.data, once.data, `f(f(x)) must equal f(x) for ${JSON.stringify(data)}`);
    assert.equal(twice.normalPrefixBytesDropped, 0, 'the second pass has nothing left to drop');
  }
  assert.deepEqual(dropNormalUnderLiveAlt(null), { data: null, normalPrefixBytesDropped: 0 });
});

// ── The LIVE mirror path. The same 3-generation legacy snapshot measured on disk (built
// with dropAltPicture:false), scrubbed by dropNormalUnderLiveAlt and restored into a fresh mirror:
// the normal buffer must come back empty and the alternate picture must be byte-identical row by row. ──
function bufferLines(buffer) {
  const lines = [];
  for (let i = 0; i < buffer.length; i += 1) lines.push(buffer.getLine(i).translateToString(true));
  return lines;
}

// legacyReplay(), but the LAST generation's terminal is kept so its alternate buffer can be read.
async function legacyReplayKeepTerminal() {
  let term = null;
  const gen = async (seed) => {
    if (term) term.dispose();
    term = new Terminal({ cols: RESTORE_COLS, rows: RESTORE_ROWS, scrollback: 2000, allowProposedApi: true });
    const addon = new SerializeAddon();
    term.loadAddon(addon);
    await write(term, seed);
    await write(term, claudeFullscreenFrame());
    return addon.serialize();
  };
  const snap1 = await gen(inlineSeedLines());
  const snap2 = await gen(contentOnlyRestoreSeed(snap1, RESTORE_ROWS, { dropAltPicture: false }).data);
  const snap3 = await gen(contentOnlyRestoreSeed(snap2, RESTORE_ROWS, { dropAltPicture: false }).data);
  return { term, snapshot: snap3 };
}

test('scrubbing a live full-screen snapshot leaves an empty normal buffer and an identical alt picture', async () => {
  const original = await legacyReplayKeepTerminal();
  try {
    assert.equal(original.term.buffer.active.type, 'alternate', 'the fixture ends on the alternate screen');
    assert.ok(promptRows(bufferLines(original.term.buffer.normal)).length >= 2,
      'the fixture carries >= 2 stale ❯ rows in normal');

    const scrubbed = dropNormalUnderLiveAlt(original.snapshot);
    assert.ok(scrubbed.normalPrefixBytesDropped > 0, 'the stale normal prefix is counted as dropped');

    const fresh = new Terminal({ cols: RESTORE_COLS, rows: RESTORE_ROWS, scrollback: 2000, allowProposedApi: true });
    try {
      await write(fresh, scrubbed.data);
      assert.equal(fresh.buffer.active.type, 'alternate', 'the scrubbed seed must land on the alternate screen');
      const normalKept = bufferLines(fresh.buffer.normal).filter((line) => line !== '');
      assert.deepEqual(normalKept, [], `the normal buffer must hold no residue; got ${JSON.stringify(normalKept)}`);
      assert.deepEqual(bufferLines(fresh.buffer.active), bufferLines(original.term.buffer.active),
        'the alternate picture must be identical row by row');
    } finally {
      fresh.dispose();
    }
  } finally {
    original.term.dispose();
  }
});

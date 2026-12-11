'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const ImageComposerScan = require('../lib/image-composer-scan');
const { providerPromptMarker } = require('../lib/terminal-image-transport');
const { detectAddedToken } = require('../lib/terminal-image-token-ack');

// Minimal fake of the xterm.js / @xterm/headless buffer shape both the client's live
// Terminal and the server's headless mirror expose -- exactly what composerSnapshotFromTerm
// and boundedBufferTokens read (getLine/translateToString, baseY/cursorY/cursorX/viewportY,
// cols/rows/length). Recorded fixture ROWS are plain strings (no ANSI), one per terminal row,
// scrollback-then-viewport ordered by absolute row index starting at 0.
function makeTerm(rows, { cursorRow, cursorCol = 0, viewportRows = null, cols = 80, viewportY = 0, wrapped = null } = {}) {
  const visibleRows = viewportRows || rows.length;
  return {
    cols,
    rows: visibleRows,
    buffer: {
      active: {
        baseY: 0,
        viewportY,
        cursorY: cursorRow,
        cursorX: cursorCol,
        length: rows.length,
        getLine(row) {
          if (row < 0 || row >= rows.length) return null;
          const text = rows[row];
          return { isWrapped: !!(wrapped && wrapped[row]), translateToString: () => text };
        },
      },
    },
  };
}

// Claude Code's Ink renderer
// word-wraps a long pasted prompt at the space INSIDE the [Image #1] token, so
// the mirror holds three explicit (non-isWrapped) rows with the token split
// '...readability[Image' / '  #1]'. translateToString(false) pads every row to
// cols, so the seam between the halves carries padding spaces.
function explicitInkTokenRows(cols = 100) {
  return [
    '❯ please describe what you see in the layout of the panel, then compare it with the previous',
    '  screenshot and list every difference in the order of how much they hurt readability[Image',
    '  #1]',
  ].map((row) => row.padEnd(cols));
}

test('composerSnapshotFromTerm: unknown when agentType is unsupported or term is missing', () => {
  const term = makeTerm(['❯ hello'], { cursorRow: 0, cursorCol: 7 });
  assert.equal(ImageComposerScan.composerSnapshotFromTerm(term, 'shell', providerPromptMarker).known, false);
  assert.equal(ImageComposerScan.composerSnapshotFromTerm(null, 'claude', providerPromptMarker).known, false);
  assert.equal(ImageComposerScan.composerSnapshotFromTerm(term, 'claude', null).known, false);
});

test('composerSnapshotFromTerm: Claude marker (❯ ) on a single-line composer', () => {
  const term = makeTerm(['some earlier output', '❯ describe this image'], { cursorRow: 1, cursorCol: 22 });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.content, 'describe this image');
  assert.deepEqual(snapshot.tokens, []);
});

test('composerSnapshotFromTerm: Codex marker (› ) with an [Image #N] token already in the composer', () => {
  const term = makeTerm(['› describe [Image #1] please'], { cursorRow: 0, cursorCol: 29 });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'codex', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.content, 'describe [Image #1] please');
  assert.deepEqual(snapshot.tokens.map((t) => t.label), ['[Image #1]']);
});

test('composerSnapshotFromTerm: Codex also accepts the plain ">" and "user: " markers', () => {
  const gt = makeTerm(['> hi'], { cursorRow: 0, cursorCol: 4 });
  assert.equal(ImageComposerScan.composerSnapshotFromTerm(gt, 'codex', providerPromptMarker).known, true);
  const userPrompt = makeTerm(['user: hi'], { cursorRow: 0, cursorCol: 8 });
  assert.equal(ImageComposerScan.composerSnapshotFromTerm(userPrompt, 'codex', providerPromptMarker).known, true);
});

test('composerSnapshotFromTerm: Claude does NOT accept the codex-only ">" marker', () => {
  const term = makeTerm(['> hi'], { cursorRow: 0, cursorCol: 4 });
  assert.equal(ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker).known, false);
});

test('composerSnapshotFromTerm: multi-row composer flattens marker-row..cursor-row', () => {
  const term = makeTerm([
    'previous output',
    '❯ describe this',
    'multi-line image',
  ], { cursorRow: 2, cursorCol: 17, cols: 40 });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.ok(snapshot.content.includes('describe this'));
  assert.ok(snapshot.content.includes('multi-line image'));
});

test('composerSnapshotFromTerm: single-line composer (no rows after the marker) is trivially active', () => {
  const term = makeTerm(['some earlier output', '❯ describe this image'], { cursorRow: 1, cursorCol: 22 });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.active, true);
});

test('composerSnapshotFromTerm: active=true when every row after the marker is a wrapped continuation', () => {
  const term = makeTerm([
    'previous output',
    '❯ describe this',
    'multi-line image',
  ], { cursorRow: 2, cursorCol: 17, cols: 40, wrapped: { 2: true } });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.active, true, 'row 2 (after the marker) is a wrapped continuation of row 1');
});

test('composerSnapshotFromTerm: active=false when a blank row ends the composer block above the cursor (stale marker)', () => {
  const term = makeTerm([
    'previous output',
    '❯ describe this',
    '',
    'independent new output landed below the marker',
  ], { cursorRow: 3, cursorCol: 17, cols: 40 }); // wrapped defaults to false for every row
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.active, false, 'the blank row at index 2 ends the composer block; the cursor is past its end, so the marker is stale');
});

test('composerSnapshotFromTerm: explicit two-row Claude prompt (Ink rows) is active; soft-wrapped variant too', () => {
  const rows = [
    '❯ please walk through the draft and note what still needs work',
    'then summarize the changes in a short reply',
  ];
  const explicit = ImageComposerScan.composerSnapshotFromTerm(
    makeTerm(rows, { cursorRow: 1, cursorCol: 10, cols: 40 }), 'claude', providerPromptMarker);
  assert.equal(explicit.known, true);
  assert.equal(explicit.active, true, 'a non-blank explicit renderer row (Ink writes every row with \\n, none isWrapped) is a continuation');
  const softWrapped = ImageComposerScan.composerSnapshotFromTerm(
    makeTerm(rows, { cursorRow: 1, cursorCol: 10, cols: 40, wrapped: { 1: true } }), 'claude', providerPromptMarker);
  assert.equal(softWrapped.known, true);
  assert.equal(softWrapped.active, true, 'terminal soft-wrap continuation rows keep the composer active');
});

test('composerSnapshotFromTerm: token word-wrapped at its inner space across explicit Ink rows is still recognised', () => {
  const cols = 100;
  const rows = explicitInkTokenRows(cols);
  const term = makeTerm(rows, { cursorRow: 2, cursorCol: rows[2].trimEnd().length, cols });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.deepEqual(snapshot.tokens.map((t) => t.label), ['[Image #1]'],
    'the padded seam between "Image" and "#1]" is a whitespace run, not exactly one space');
  assert.equal(snapshot.active, true, 'explicit non-blank Ink rows are composer continuations');
});

test('boundedBufferTokens: the same explicit-row token split is still extracted', () => {
  const cols = 100;
  const rows = explicitInkTokenRows(cols);
  const term = makeTerm(rows, { cursorRow: 2, cursorCol: rows[2].trimEnd().length, cols });
  assert.deepEqual(ImageComposerScan.boundedBufferTokens(term), ['[Image #1]'],
    'the newline-joined seam between "Image" and "#1]" is a whitespace run');
});

test('composerSnapshotFromTerm: soft-wrapped mid-word token split still reassembles', () => {
  const cols = 40;
  const rows = ['❯ compare both screenshots and list [Ima', 'ge #1]'];
  assert.equal(rows[0].length, cols, 'a terminal soft-wrap breaks the logical line at exactly cols');
  const term = makeTerm(rows, { cursorRow: 1, cursorCol: rows[1].length, cols, wrapped: { 1: true } });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.deepEqual(snapshot.tokens.map((t) => t.label), ['[Image #1]'],
    'flattening rejoins the halves with no gap: [Ima + ge #1]');
  assert.equal(snapshot.active, true, 'a wrapped continuation row keeps the composer active');
});

test('detectAddedToken: the wrapped-seam snapshot drives the confirm path, not retry', () => {
  const cols = 100;
  const rows = explicitInkTokenRows(cols);
  const term = makeTerm(rows, { cursorRow: 2, cursorCol: rows[2].trimEnd().length, cols });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  // beforeTokens: the composer before the paste holds no tokens; afterTokens:
  // 1's snapshot. This is the reconciler's confirm-vs-retry decision.
  assert.deepEqual(detectAddedToken([], snapshot.tokens), { label: '[Image #1]', ordinal: 1 });
});

test('composerSnapshotFromTerm: marker, blank row, output rows, cursor on the last output row -> active=false', () => {
  const term = makeTerm([
    '❯ old prompt',
    '',
    'output line 1',
    'output line 2',
  ], { cursorRow: 3, cursorCol: 13 });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.active, false, 'the blank row at index 1 ends the composer block; the cursor is past its end, so the marker is stale');
});

test('composerSnapshotFromTerm: single-row composer (cursor on the marker row) stays active with non-blank rows below it', () => {
  const term = makeTerm([
    '❯ prompt with the cursor on this row',
    'output below the composer 1',
    'output below the composer 2',
  ], { cursorRow: 0, cursorCol: 36 });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.active, true, 'rows below the cursor are never inspected (unchanged behaviour)');
});

test('composerSnapshotFromTerm: footer/border rows below the cursor do not affect active', () => {
  const term = makeTerm([
    '❯ two row prompt first half',
    'second half explicit',
    '────────',
    '⏵⏵ auto mode on (shift+tab to cycle)',
  ], { cursorRow: 1, cursorCol: 19, cols: 40 });
  const snapshot = ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker);
  assert.equal(snapshot.known, true);
  assert.equal(snapshot.active, true, 'the border and footer rows sit below the cursor row and are never inspected');
});

test('composerSnapshotFromTerm: the upward scan picks the nearest marker; the second-marker branch is defensive only', () => {
  const nearest = ImageComposerScan.composerSnapshotFromTerm(
    makeTerm(['❯ first', '❯ second', 'tail'], { cursorRow: 2, cursorCol: 4 }), 'claude', providerPromptMarker);
  assert.equal(nearest.known, true);
  assert.equal(nearest.active, true, 'the cursor row (tail) is a non-blank explicit row continuing the NEAREST marker at index 1');
  assert.ok(nearest.content.includes('second') && nearest.content.includes('tail'), `content flattens from the nearest marker (row 1): ${nearest.content}`);
  assert.ok(!nearest.content.includes('first'), 'the farther marker row (index 0) is not part of the snapshot');

  const cursorOnSecondMarker = ImageComposerScan.composerSnapshotFromTerm(
    makeTerm(['❯ first', 'x', '❯ second'], { cursorRow: 2, cursorCol: 9 }), 'claude', providerPromptMarker);
  assert.equal(cursorOnSecondMarker.known, true);
  assert.equal(cursorOnSecondMarker.active, true, 'the cursor row itself is the marker, so there are no rows after it');
  assert.ok(cursorOnSecondMarker.content.includes('second'));

  const codexExplicit = ImageComposerScan.composerSnapshotFromTerm(
    makeTerm(['› codex first row', 'codex second row explicit'], { cursorRow: 1, cursorCol: 24 }), 'codex', providerPromptMarker);
  assert.equal(codexExplicit.known, true);
  assert.equal(codexExplicit.active, true, 'explicit rows are continuations for the Codex (›) marker too');
});

test('composerSnapshotFromTerm fuzz: explicit/wrapped mixes never flip active; one inserted blank row always does', () => {
  // mulberry32 — small inline seeded PRNG: the whole 2,000-case corpus is reproducible from SEED alone.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const SEED = 20261014;
  const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel',
    'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa'];
  const rand = mulberry32(SEED);
  function randomWords() {
    const count = 1 + Math.floor(rand() * 4);
    const words = [];
    for (let w = 0; w < count; w += 1) words.push(WORDS[Math.floor(rand() * WORDS.length)]);
    return words.join(' ');
  }
  for (let iteration = 0; iteration < 2000; iteration += 1) {
    const followCount = 1 + Math.floor(rand() * 6); // 1..6 rows after the marker row
    const rows = ['❯ fuzz prompt marker'];
    const wrapped = {};
    for (let row = 1; row <= followCount; row += 1) {
      if (rand() < 0.5) {
        rows.push('soft wrapped continuation text');
        wrapped[row] = true; // terminal soft-wrap continuation
      } else {
        rows.push(randomWords()); // explicit non-blank row; lowercase words never start with a marker glyph
      }
    }
    const layout = JSON.stringify({ rows, wrapped });
    const live = ImageComposerScan.composerSnapshotFromTerm(
      makeTerm(rows, { cursorRow: rows.length - 1, cursorCol: 3, cols: 60 }), 'claude', providerPromptMarker);
    assert.equal(live.known, true, `seed=${SEED} iteration=${iteration} layout=${layout}`);
    assert.equal(live.active, true, `cursor inside the block: explicit and wrapped rows are all continuations. seed=${SEED} iteration=${iteration} layout=${layout}`);

    // Insert one blank row at a random position between the marker and the cursor row
    // the blank ends the block above the cursor.
    const blankAt = 1 + Math.floor(rand() * followCount);
    const staleRows = rows.slice();
    const staleWrapped = {};
    for (let row = 0; row < rows.length; row += 1) {
      if (wrapped[row]) staleWrapped[row < blankAt ? row : row + 1] = true;
    }
    staleRows.splice(blankAt, 0, '');
    const staleLayout = JSON.stringify({ rows: staleRows, wrapped: staleWrapped });
    const stale = ImageComposerScan.composerSnapshotFromTerm(
      makeTerm(staleRows, { cursorRow: staleRows.length - 1, cursorCol: 3, cols: 60 }), 'claude', providerPromptMarker);
    assert.equal(stale.known, true, `the marker still parses above the blank row. seed=${SEED} iteration=${iteration} layout=${staleLayout}`);
    assert.equal(stale.active, false, `blank row at index ${blankAt} ends the block, so the marker is stale. seed=${SEED} iteration=${iteration} layout=${staleLayout}`);
  }
});

test('composerSnapshotFromTerm: no marker in the viewport window -> known false', () => {
  const term = makeTerm(['just some output', 'more output'], { cursorRow: 1, cursorCol: 5, viewportRows: 2 });
  assert.equal(ImageComposerScan.composerSnapshotFromTerm(term, 'claude', providerPromptMarker).known, false);
});

test('boundedBufferTokens: extracts [Image #N] tokens from a bounded recent-row window', () => {
  const term = makeTerm(['line 0', 'line 1 [Image #2]', 'line 2'], { cursorRow: 2, cursorCol: 0 });
  const tokens = ImageComposerScan.boundedBufferTokens(term);
  assert.deepEqual(tokens, ['[Image #2]']);
});

test('boundedBufferTokens: empty for a missing term', () => {
  assert.deepEqual(ImageComposerScan.boundedBufferTokens(null), []);
});

test('extractImageTokens: parses ordinal and offsets', () => {
  const tokens = ImageComposerScan.extractImageTokens('a [Image #3] b [Image #10]');
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0].label, '[Image #3]');
  assert.equal(tokens[1].label, '[Image #10]');
});

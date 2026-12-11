'use strict';

// P1 (Option B cursor-placement fix): on restore, the frame-hold releases when the agent's
// resume output goes quiet — which can fall in the gap AFTER the agent's clear (ESC[2J/home)
// but BEFORE its multi-second redraw. The keyframe then captures a BLANK mirror with the cursor
// at row 1, so the client paints a blank screen with the caret parked at the top until the redraw
// lands seconds later. Fix: a restore-release keyframe-req carries deferIfBlank; when the grid is
// blank with the cursor at home, the emitter DEFERS the keyframe (client keeps the correct held
// seed) and emits it on the next mirror update that has real content.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createFrameEmitter, gridIsBlankAtHome } = require('../lib/state-sync/frame-emitter');

const BLANK_ROW = '\x1b[0m';                       // SGR reset only — no glyph
const blankGrid = (rows = 5, cursorRow = 1) => ({
  cols: 20, rows, rowAnsi: Array.from({ length: rows }, () => BLANK_ROW), cursor: { row: cursorRow, col: 1 },
});
const contentGrid = (composerRow = 4) => ({
  cols: 20, rows: 5,
  rowAnsi: ['hello world', 'second line', '', '', '❯ '],
  cursor: { row: composerRow, col: 3 },
});

function makeEmitter(initialGrid) {
  let grid = initialGrid;
  const sent = [];
  const emitter = createFrameEmitter({
    send: (id, frame) => sent.push(frame),
    extractGrid: () => grid,
    now: (() => { let t = 1000; return () => (t += 50); })(),
  });
  return { emitter, sent, setGrid: (g) => { grid = g; } };
}

test('gridIsBlankAtHome: blank rows + cursor at row<=1 is blank; content or non-home cursor is not', () => {
  assert.equal(gridIsBlankAtHome(blankGrid(5, 1)), true);
  assert.equal(gridIsBlankAtHome(blankGrid(5, 0)), true);
  assert.equal(gridIsBlankAtHome({ ...blankGrid(5, 5) }), false, 'cursor not at home => not blank-at-home');
  assert.equal(gridIsBlankAtHome(contentGrid()), false, 'real content => not blank');
  assert.equal(gridIsBlankAtHome({
    ...blankGrid(1, 1),
    rowAnsi: ['\x1b[44m   \x1b[0m'],
  }), false, 'styled blank cells are authoritative content');
});

test('a styled-blank baseline at cursor home emits immediately on client attach', () => {
  const styledBlank = {
    ...blankGrid(1, 1),
    rowAnsi: ['\x1b[44m   \x1b[0m'],
  };
  const { emitter, sent } = makeEmitter(styledBlank);
  assert.equal(emitter.noteClientAttached('styled', 'viewer-a', { socketGeneration: 1 }), true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].ansiPatch, /\x1b\[44m/);
});

// A frame is minted only from a per-viewer delivery. These clientId-less
// keyframe-req calls model the restore-hold-release worker-internal trigger (
// headless-term-service.js `restore-applied`) -- production always attaches a real delivery
// before this fires. Attach first so `onKeyframeReq`'s clientId-less tail (iterating
// deliveries via `forEachDelivery`) has something to iterate.
function attach(ctx, id = 's1') {
  return ctx.emitter.noteClientAttached(id, 'viewer', { socketGeneration: 1 });
}

test('deferIfBlank keyframe-req on a blank+home mirror sends NOTHING (client keeps the seed)', () => {
  const ctx = makeEmitter(blankGrid(5, 1));
  attach(ctx); // blank grid -> attach itself defers too, sent stays empty
  assert.equal(ctx.sent.length, 0);
  const emitted = ctx.emitter.onKeyframeReq('s1', { deferIfBlank: true });
  assert.equal(emitted, false);
  assert.equal(ctx.sent.length, 0, 'no blank keyframe shipped');
});

test('the deferred keyframe fires on the next mirror update that has real content', () => {
  const ctx = makeEmitter(blankGrid(5, 1));
  attach(ctx);
  ctx.emitter.onKeyframeReq('s1', { deferIfBlank: true });
  assert.equal(ctx.sent.length, 0);

  // mirror still blank => still nothing
  ctx.emitter.onMirrorUpdated('s1', { bypassRate: true });
  assert.equal(ctx.sent.length, 0, 'still deferring while blank');

  // redraw lands => keyframe now ships with content + the real composer cursor
  ctx.setGrid(contentGrid(4));
  ctx.emitter.onMirrorUpdated('s1', { bypassRate: true });
  assert.equal(ctx.sent.length, 1, 'one keyframe after content arrives');
  const f = ctx.sent[0];
  assert.equal(f.baseSeq, 0, 'it is a full keyframe');
  assert.equal(f.cursor.row, 4, 'cursor at the composer row, not 1');
  assert.ok(f.ansiPatch.includes('hello world'), 'carries real content');
});

test('deferIfBlank with content ALREADY present emits immediately (fast path unchanged)', () => {
  const ctx = makeEmitter(contentGrid(4));
  // Content is non-blank, so attach itself ships the initial keyframe immediately.
  attach(ctx);
  assert.equal(ctx.sent.length, 1);
  const before = ctx.sent.length;
  const emitted = ctx.emitter.onKeyframeReq('s1', { deferIfBlank: true });
  assert.equal(emitted, true);
  assert.equal(ctx.sent.length, before + 1);
  const last = ctx.sent.at(-1);
  assert.equal(last.baseSeq, 0);
  assert.equal(last.cursor.row, 4);
});

test('a NORMAL keyframe-req (no deferIfBlank) still emits on a blank grid (desync resync unchanged)', () => {
  const ctx = makeEmitter(blankGrid(5, 1));
  attach(ctx); // blank grid -> attach itself sends nothing
  assert.equal(ctx.sent.length, 0);
  const emitted = ctx.emitter.onKeyframeReq('s1', {});
  assert.equal(emitted, true, 'normal keyframe path must not be gated');
  assert.equal(ctx.sent.length, 1);
});

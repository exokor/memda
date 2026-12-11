'use strict';
// Meta-test for the image-paste partial-repaint path. Drives N=200 frames
// alternating `frameRows` between 42 and 46 against a FIXED 42-row terminal through the real
// `applyFrame` (public/js/state-sync-client.js), and proves after every single frame that:
//   (a) no write handed to term.write() carries a row-address above term.rows, and
//   (b) a simulated CUP-clamp+wrap buffer never grows a line from a clamped write.
//
// This is the RED-at-base / GREEN-after-fix proof for reanchorRowPatch + skewPlacement
// wiring in applyFrame. Without the guard, a frame authored at frameRows=46
// handed verbatim to a 42-row terminal writes CUP addresses up to row 46, which a real xterm
// clamps onto row 42 and WRAPS on overflow — scrolling the buffer and baking unerasable duplicate
// lines into scrollback (the exact defect this repairs). Only the code under test differs
// between the failing and passing runs; this file's own content is the same in both.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyFrame } = require('../public/js/state-sync-client');

const TERM_ROWS = 42;
const COLS = 80;
const N = 200;

// Builds a cell-diff.js-shaped keyframe patch (see lib/state-sync/cell-diff.js:108-121) authored
// at `frameRows` rows. Row text is deliberately longer than COLS so that a clamped write (multiple
// distinct source rows landing on the same last row under the earlier code) would visibly WRAP
// under the buffer model below, not just silently overwrite — a faithful proxy for the real xterm
// clamp+wrap mechanics (xterm.js CUP addresses above term.rows clamp to the last row; a write that
// then overflows the line width auto-wraps, scrolling a new line into the buffer).
//
// `withMirrorShrinkErase` appends erase-only segments for rows frameRows+1..frameRows+2 — the
// cell-diff.js maxRows = Math.max(nextRows, cmp.length) shape: the mirror just shrank from a
// taller prior grid, so the diff still carries empty-text erase segments for the rows that no
// longer exist at frameRows. Those rows must be DROPPED by reanchorRowPatch, not clamped.
function buildFramePatch(frameRows, seed, withMirrorShrinkErase) {
  let body = '';
  for (let r = 1; r <= frameRows; r++) {
    const text = `f${seed}-r${r}-` + 'x'.repeat(COLS);
    body += `\x1b[${r};1H\x1b[0m\x1b[2K${text}`;
  }
  if (withMirrorShrinkErase) {
    body += `\x1b[${frameRows + 1};1H\x1b[0m\x1b[2K`;
    body += `\x1b[${frameRows + 2};1H\x1b[0m\x1b[2K`;
  }
  return `\x1b[?2026h${body}\x1b[?2026l`;
}

// Row-target extraction on the RAW bytes handed to term.write — exactly what a real xterm CUP
// parser would address, clamped or not. Deliberately independent of reanchorRowPatch's own parser
// so this test can't pass by construction — it re-derives row addresses from scratch off the wire
// bytes applyFrame actually produced.
function extractRowTargets(bytes) {
  const out = [];
  const re = /\x1b\[(\d+);1H/g;
  let m;
  while ((m = re.exec(bytes))) out.push(Number(m[1]));
  return out;
}

test('frame-skew soak: N=200 frames alternating 42/46 rows into a fixed 42-row terminal never write a row-address above term.rows and never grow the buffer from clamping', () => {
  // The simulated xterm buffer: TERM_ROWS visible lines. A write whose CUP row-address exceeds
  // term.rows clamps onto the last row (index TERM_ROWS-1) and — because our synthetic text always
  // overflows COLS — wraps, which real xterm resolves by scrolling: the whole buffer shifts up and
  // a NEW line is appended, growing buffer.length past TERM_ROWS. That growth is exactly the
  // "unerasable duplicate lines baked into scrollback" defect.
  //
  // Violations are COLLECTED, not thrown from inside term.write: applyFrame's write path treats a
  // thrown term.write callback as a transport failure (onApplyFailed / 'write-failed'), which would
  // swallow the informative assertion message behind a generic action-mismatch. Asserting after the
  // full N-frame run keeps the failure diagnostic (which frame, which row) intact in either
  // direction — RED at base, GREEN after the fix.
  const buffer = new Array(TERM_ROWS).fill('');
  const overRangeWrites = []; // { frameIndex, frameRows, row }
  const nonApplyActions = []; // { frameIndex, action }
  const session = {};
  for (let i = 0; i < N; i++) {
    const frameRows = (i % 2 === 0) ? 46 : 42;
    const withMirrorShrinkErase = frameRows === 46 && i % 10 === 0;
    const patch = buildFramePatch(frameRows, i, withMirrorShrinkErase);
    const frame = {
      seq: i + 1,
      baseSeq: 0, // keyframe: stateSyncFrameAction always applies these, independent of prior seq
      rows: frameRows,
      cols: COLS,
      ansiPatch: patch,
      cursor: { row: frameRows, col: 1 },
    };
    const term = {
      rows: TERM_ROWS,
      write: (data, cb) => {
        const targets = extractRowTargets(data);
        for (const r of targets) {
          if (r > TERM_ROWS) {
            overRangeWrites.push({ frameIndex: i, frameRows, row: r });
            // What a real terminal does with the clamped, overflowing write: scroll a NEW line in.
            buffer.push(`clamp-wrap-overflow-row${r}`);
          } else {
            buffer[r - 1] = data;
          }
        }
        if (cb) cb();
      },
    };
    const action = applyFrame(session, term, frame, { sendAck: () => {} });
    if (action !== 'apply') nonApplyActions.push({ frameIndex: i, action });
  }
  assert.equal(
    nonApplyActions.length, 0,
    `applyFrame returned a non-'apply' action for ${nonApplyActions.length} frame(s): `
    + JSON.stringify(nonApplyActions.slice(0, 5)),
  );
  assert.equal(
    overRangeWrites.length, 0,
    `(a) ${overRangeWrites.length} write(s) carried a row-address above term.rows=${TERM_ROWS}: `
    + JSON.stringify(overRangeWrites.slice(0, 10)),
  );
  assert.equal(
    buffer.length, TERM_ROWS,
    `(b) simulated buffer line count grew from ${TERM_ROWS} to ${buffer.length} from clamped writes`,
  );
});

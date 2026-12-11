'use strict';

// Once a
// seeded (restore-replay) write to the headless mirror has applied, the rows it just wrote
// must become ordinary scrollback BEFORE anything else can cover them -- most importantly
// before Claude Code's own `ESC[?1049h` alt-screen entry, which (per the DECSET 1049 spec)
// disables scrollback saving for as long as the alt screen is active. Scrolling the seed's
// own rows off the top NOW, while the buffer is still normal, is the only point at which
// this is possible.
//
// Kept in its own module (not lib/headless-term-service.js, which is a size-ratcheted
// file).

// Pure. Returns '' when nothing must be written.
// rows: term.rows. cursorY: term.buffer.normal.cursorY (0-based), read AFTER the seeded
// write has applied. activeType: term.buffer.active.type, read at the same time.
function seedPushOutSequence({ rows, cursorY, activeType }) {
  if (activeType !== 'normal') return '';
  const r = Math.floor(Number(rows));
  const y = Math.floor(Number(cursorY));
  if (!(r > 0) || !(y > 0)) return '';
  // Move to the bottom row first so each LF scrolls exactly one row -- exactly
  // min(cursorY, rows) rows (the rows the seed occupies) leave the viewport, whether the
  // seed filled the screen or not. Then home the cursor.
  return '\x1b[' + r + ';1H' + '\n'.repeat(Math.min(y, r)) + '\x1b[H';
}

// Reads term.buffer.active.type / term.buffer.normal.cursorY AFTER the seed has applied,
// writes the push-out sequence (if any) to `term`, and calls `done()` exactly once, once
// the write has been applied (or immediately, if there was nothing to write, or the term
// is unusable). Never throws.
function applySeedPushOut(term, done) {
  const finish = typeof done === 'function' ? done : () => {};
  let seq = '';
  try {
    const buffer = term && term.buffer;
    const activeType = buffer && buffer.active && buffer.active.type;
    const normal = buffer && buffer.normal;
    seq = seedPushOutSequence({
      rows: term && term.rows,
      cursorY: normal && normal.cursorY,
      activeType,
    });
  } catch { /* expected: a disposed/unusable term must never block the write queue */ }

  if (!seq) {
    finish();
    return;
  }

  // ALWAYS the public async write, never term._core.writeSync: this runs from inside the seed
  // write's own completion callback, and xterm's WriteBuffer invokes that callback BEFORE it
  // advances its buffer offset -- a writeSync there re-parses the seed chunk it just finished
  // (observed: a 10,500-row aligned seed archived twice, every row duplicated).
  try {
    term.write(seq, finish);
  } catch { /* expected: a disposed term must still let the write queue advance */ finish(); }
}

module.exports = { seedPushOutSequence, applySeedPushOut };

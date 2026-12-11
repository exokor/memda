'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const { computeAnsiPatch } = require('../lib/state-sync/cell-diff');
const { serializeRowState } = require('../lib/state-sync/row-serializer');

const COLS = 18;
const ROWS = 5;
const SEEDS = 1024;

function rng(seed) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

function choice(random, values) {
  return values[Math.floor(random() * values.length)];
}

function generatedRows(seed) {
  const random = rng(seed);
  const glyphs = ['a', 'Z', '7', '界', '🙂', 'e\u0301', ' ', '·'];
  const styles = [
    '\x1b[0m', '\x1b[1;31m', '\x1b[2;38;5;214m', '\x1b[3;4;36m',
    '\x1b[7m', '\x1b[48;5;238m', '\x1b[38;2;255;80;40m', '\x1b[9m',
  ];
  return Array.from({ length: ROWS }, () => {
    if (random() < 0.18) return random() < 0.5 ? '' : '\x1b[48;5;238m   \x1b[0m';
    let row = '';
    const count = 1 + Math.floor(random() * 6);
    for (let index = 0; index < count; index += 1) {
      if (random() < 0.55) row += choice(random, styles);
      row += choice(random, glyphs);
    }
    return row + '\x1b[0m';
  });
}

function program(rows) {
  let out = '\x1b[?2026h';
  for (let row = 0; row < ROWS; row += 1) {
    out += `\x1b[${row + 1};1H\x1b[0m\x1b[2K${rows[row] || ''}`;
  }
  return out + '\x1b[1;1H\x1b[?2026l';
}

function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

function grid(term) {
  const active = term.buffer.active;
  const states = Array.from({ length: ROWS }, (_, row) => (
    serializeRowState(active.getLine(active.baseY + row), COLS)
  ));
  return {
    cols: COLS,
    rows: ROWS,
    baseRow: Number(active.baseY || 0),
    rowAnsi: states.map((state) => state.ansi),
    rowDigests: states.map((state) => state.digest),
  };
}

test('1024 deterministic real-xterm patches reproduce every canonical next grid', async () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const previous = new Terminal({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true });
    const next = new Terminal({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true });
    const browser = new Terminal({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true });
    try {
      await Promise.all([
        write(previous, program(generatedRows(seed * 2))),
        write(next, program(generatedRows(seed * 2 + 1))),
      ]);
      const previousGrid = grid(previous);
      const nextGrid = grid(next);
      await write(browser, computeAnsiPatch(
        { cols: COLS, rows: 0, baseRow: 0, rowAnsi: [], rowDigests: [] },
        previousGrid,
        { keyframe: true },
      ).ansi);
      const patch = computeAnsiPatch(previousGrid, nextGrid);
      await write(browser, patch.ansi);
      const actualGrid = grid(browser);
      assert.deepEqual(actualGrid.rowDigests, nextGrid.rowDigests, `canonical mismatch at seed ${seed}`);
      const expectedRows = nextGrid.rowDigests
        .map((digest, index) => digest === previousGrid.rowDigests[index] ? 0 : index + 1)
        .filter(Boolean);
      assert.deepEqual(patch.changedRows, expectedRows, `changed-row mismatch at seed ${seed}`);
    } finally {
      previous.dispose();
      next.dispose();
      browser.dispose();
    }
  }
});

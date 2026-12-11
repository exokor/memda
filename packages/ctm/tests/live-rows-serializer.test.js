'use strict';

// serializeLiveRows must be
// a byte-exact copy of a live xterm buffer's viewport rows -- round-tripped through a REAL
// xterm Terminal (write ANSI -> serialize -> write into a fresh Terminal -> compare cells),
// not compared as raw strings (SGR emission order/coalescing may legitimately differ from
// the input bytes while still producing an identical rendered cell grid).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const { serializeLiveRows, serializeLiveRow } = require('../public/js/live-rows-serializer');

async function feed(term, data) {
  await new Promise((resolve) => term.write(data, resolve));
}

// Compares two terminals' rendered cell grids over `cols`x`rows`, per-cell, on the visible
// attributes serializeLiveRows claims to round-trip (fg/bg mode+color, bold, dim, italic,
// underline, inverse, strikethrough, text, width).
function cellSnapshot(term, cols, rows, viewportY) {
  const out = [];
  for (let r = 0; r < rows; r += 1) {
    const line = term.buffer.active.getLine(viewportY + r);
    const row = [];
    for (let c = 0; c < cols; c += 1) {
      const cell = line && line.getCell(c);
      row.push(!cell ? null : {
        chars: cell.getChars(),
        width: cell.getWidth(),
        fgMode: cell.getFgColorMode(), fg: cell.getFgColor(),
        bgMode: cell.getBgColorMode(), bg: cell.getBgColor(),
        bold: cell.isBold(), dim: cell.isDim(), italic: cell.isItalic(),
        underline: cell.isUnderline(), inverse: cell.isInverse(), strike: cell.isStrikethrough(),
      });
    }
    out.push(row);
  }
  return out;
}

async function roundTrip(cols, rows, seedAnsi) {
  const src = new Terminal({ cols, rows, scrollback: 10, allowProposedApi: true });
  await feed(src, seedAnsi);
  const ansiRows = serializeLiveRows(src.buffer.active, { cols, rows, viewportY: src.buffer.active.viewportY });
  const dst = new Terminal({ cols, rows, scrollback: 10, allowProposedApi: true });
  for (const rowAnsi of ansiRows) await feed(dst, rowAnsi + '\r\n');
  return {
    src: cellSnapshot(src, cols, rows, src.buffer.active.viewportY),
    dst: cellSnapshot(dst, cols, rows, 0),
    ansiRows,
  };
}

test('serializer round-trip: plain text, no attributes', async () => {
  const { src, dst } = await roundTrip(20, 3, 'hello world\r\nsecond row\r\nthird');
  assert.deepEqual(dst[0].map((c) => c && c.chars), src[0].map((c) => c && c.chars));
  assert.deepEqual(dst[1].map((c) => c && c.chars), src[1].map((c) => c && c.chars));
});

test('serializer round-trip: bold, dim, italic, underline, inverse, strikethrough per cell class', async () => {
  const seed = '\x1b[1mbold\x1b[0m \x1b[2mdim\x1b[0m \x1b[3mitalic\x1b[0m \x1b[4munderline\x1b[0m \x1b[7minverse\x1b[0m \x1b[9mstrike\x1b[0m';
  const { src, dst, ansiRows } = await roundTrip(60, 2, seed);
  assert.deepEqual(dst[0], src[0], JSON.stringify({ ansiRows }));
});

test('serializer round-trip: fg/bg default, palette16, palette256, rgb', async () => {
  const seed = 'plain \x1b[31mred\x1b[0m \x1b[38;5;200mp256\x1b[0m \x1b[38;2;10;20;30mrgb\x1b[0m'
    + ' \x1b[41mbgred\x1b[0m \x1b[48;5;44mbgp256\x1b[0m \x1b[48;2;1;2;3mbgrgb\x1b[0m';
  const { src, dst, ansiRows } = await roundTrip(80, 2, seed);
  assert.deepEqual(dst[0], src[0], JSON.stringify({ ansiRows }));
});

test('serializer round-trip: wide chars and their trailing placeholder', async () => {
  const { src, dst } = await roundTrip(20, 2, 'ＡＢ wide'); // fullwidth A B
  assert.deepEqual(dst[0].map((c) => c && c.chars), src[0].map((c) => c && c.chars));
  assert.deepEqual(dst[0].map((c) => c && c.width), src[0].map((c) => c && c.width));
});

test('serializer trims blank trailing cells: an empty row serializes to the empty string', async () => {
  const term = new Terminal({ cols: 20, rows: 2, scrollback: 10, allowProposedApi: true });
  await feed(term, 'row one\r\n');
  const rows = serializeLiveRows(term.buffer.active, { cols: 20, rows: 2, viewportY: term.buffer.active.viewportY });
  assert.equal(rows[1], '');
  assert.ok(rows[0].length > 0);
});

test('serializer trims a trailing run of trailing spaces after real content', async () => {
  const term = new Terminal({ cols: 20, rows: 1, scrollback: 10, allowProposedApi: true });
  await feed(term, 'abc');
  const [row] = serializeLiveRows(term.buffer.active, { cols: 20, rows: 1, viewportY: term.buffer.active.viewportY });
  assert.equal(row, 'abc');
});

test('serializeLiveRows: defensive defaults never throw on a malformed buffer', () => {
  assert.deepEqual(serializeLiveRows(null, { cols: 10, rows: 2 }), []);
  assert.deepEqual(serializeLiveRows({}, { cols: 10, rows: 2 }), []);
  assert.doesNotThrow(() => serializeLiveRow(null, 10));
  assert.equal(serializeLiveRow(null, 10), '');
});

test('serializeLiveRows: reads exactly `rows` lines starting at viewportY', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 10, allowProposedApi: true });
  await feed(term, 'r0\r\nr1\r\nr2\r\nr3\r\nr4');
  const rows = serializeLiveRows(term.buffer.active, { cols: 10, rows: 5, viewportY: 0 });
  assert.equal(rows.length, 5);
  assert.ok(rows[0].includes('r0'));
  assert.ok(rows[4].includes('r4'));
});

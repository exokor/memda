'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const {
  installResizeInvariantPatch,
  repairTerminalBufferRows,
  flooredCharWidth,
  alignDomRendererCellMetric,
  installCellMetricPatch,
  cellMetricPatchStatus,
} = require('../public/js/xterm-ctm-patches');

function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

test('unpatched xterm 6.0.0 control violates the live-row invariant', async () => {
  const term = new Terminal({ cols: 39, rows: 18, scrollback: 100, allowProposedApi: true });
  await write(term, Array.from({ length: 22 }, (_, index) => 'line-' + index + '\r\n').join('') + '\x1b[4A');
  const buffer = term._core._bufferService.buffer;
  assert.equal(buffer.ybase, 5);
  buffer.lines.length = 18;
  term.resize(37, 23);
  assert.ok(buffer.lines.length < buffer.ybase + term.rows);
  term.dispose();
});

test('patched xterm repairs missing live viewport rows after a scrolled row-growth resize', async () => {
  installResizeInvariantPatch(Terminal);
  const term = new Terminal({
    cols: 39,
    rows: 18,
    scrollback: 100,
    allowProposedApi: true,
  });
  await write(
    term,
    Array.from({ length: 22 }, (_, index) => 'line-' + index + '\r\n').join('') + '\x1b[4A',
  );
  const buffer = term._core._bufferService.buffer;
  assert.equal(buffer.ybase, 5);
  buffer.lines.length = 18;

  term.resize(37, 23);

  assert.ok(buffer.lines.length >= buffer.ybase + term.rows);
  await write(term, '\x1b[18;1H\x1b[2Krow17\x1b[19;1H\x1b[2Krow18');
  assert.ok(term.buffer.active.getLine(18));
  term.dispose();
});

test('buffer repair covers normal and alternate buffers and patch installation is idempotent', () => {
  class FakeTerminal {
    constructor() {
      this.rows = 4;
      const makeBuffer = length => ({
        ybase: 1,
        lines: {
          rows: Array.from({ length }, () => ({})),
          get length() { return this.rows.length; },
          push(value) { this.rows.push(value); },
        },
        getBlankLine: () => ({ blank: true }),
      });
      this._core = { _bufferService: { buffers: { normal: makeBuffer(2), alt: makeBuffer(3) } } };
    }
    resize() { this.resizeCalls = (this.resizeCalls || 0) + 1; }
  }
  installResizeInvariantPatch(FakeTerminal);
  installResizeInvariantPatch(FakeTerminal);
  const term = new FakeTerminal();
  term.resize(80, 4);
  assert.equal(term.resizeCalls, 1);
  assert.equal(term._core._bufferService.buffers.normal.lines.length, 5);
  assert.equal(term._core._bufferService.buffers.alt.lines.length, 5);
  assert.equal(repairTerminalBufferRows(term), 0);
});

// Live incident (three pool-host wedges; the stall file named op=resize): the
// repair loop demanded `ybase + rows` lines from a buffer whose circular list can hold at
// most `maxLength`. A full CircularList's push() overwrites and never grows `length`, so
// `while (lines.length < needed)` never ended and allocated one blank line per iteration
// (the GC-heavy single-job signature sampled on every wedge). Real trigger: the
// zero-scrollback evidence terminal after a rows shrink + column change (ybase=1, rows=47,
// maxLength=47 => needed=48).
test('repair never demands more rows than the circular list can hold (would loop forever)', () => {
  class CappedList {
    constructor(length, maxLength) { this.rows = Array.from({ length }, () => ({})); this.maxLength = maxLength; this.pushes = 0; }
    get length() { return this.rows.length; }
    push(value) {
      this.pushes += 1;
      if (this.pushes > this.maxLength * 4) throw new Error('repair loop did not terminate: pushed ' + this.pushes + ' times against maxLength ' + this.maxLength);
      if (this.rows.length >= this.maxLength) return; // a full CircularList overwrites; length stays
      this.rows.push(value);
    }
  }
  const lines = new CappedList(47, 47);
  const term = { rows: 47, _core: { _bufferService: { buffers: { normal: { ybase: 1, lines, getBlankLine: () => ({ blank: true }) } } } } };
  assert.equal(repairTerminalBufferRows(term), 0);
  assert.equal(lines.length, 47);
});

test('real headless xterm: the incident resize sequence on a scrollback:0 terminal completes', async () => {
  installResizeInvariantPatch(Terminal);
  const term = new Terminal({ cols: 203, rows: 47, scrollback: 0, allowProposedApi: true });
  await write(term, Array.from({ length: 120 }, (_, i) => 'row-' + i + '\r\n').join(''));
  for (let d = -6; d <= 6; d++) term.resize(203, 47 + d);
  term.resize(189, 47); // hung forever before the fix (needed=48 > maxLength=47)
  const buffer = term._core._bufferService.buffer;
  assert.ok(buffer.lines.length <= buffer.lines.maxLength);
  assert.ok(buffer.lines.length >= term.rows);
  term.dispose();
});

test('flooredCharWidth floors to whole device pixels, in CSS px', () => {
  assert.equal(flooredCharWidth(7.8277, 2), 7.5);
  assert.equal(flooredCharWidth(7.8277, 1), 7);
  assert.equal(flooredCharWidth(7.8277, 1.25), Math.floor(7.8277 * 1.25) / 1.25);
  assert.equal(flooredCharWidth(7.8277, 1.25), 7.2);
  assert.equal(flooredCharWidth(0, 2), 0);
  assert.equal(flooredCharWidth(-3, 2), -3);
  assert.equal(flooredCharWidth(7.8, 0), 7.8);
});

function stubDomRenderer({ width = 7.8277, dpr = 2, letterSpacing = 0 } = {}) {
  const r = {
    _charSizeService: { width, height: 18 },
    _coreBrowserService: { dpr },
    _optionsService: { rawOptions: { letterSpacing } },
    dimensions: { css: { cell: { width: 0, height: 0 } } },
    _updateDimensions() {
      // DomRenderer: cell width = device cell width / dpr, from the char size service
      const d = this._coreBrowserService.dpr;
      const deviceCell = Math.round(this._charSizeService.width * d) + Math.round(this._optionsService.rawOptions.letterSpacing);
      this.dimensions.css.cell.width = deviceCell / d;
      this.dimensions.css.cell.height = this._charSizeService.height;
    },
    handleCharSizeChanged() { this._updateDimensions(); },
  };
  r._updateDimensions();
  return r;
}

test('aligned DOM renderer reports the floored device cell width at every dpr', () => {
  for (const dpr of [1, 1.25, 1.5, 2, 3]) {
    for (const letterSpacing of [0, 1]) {
      const r = stubDomRenderer({ dpr, letterSpacing });
      assert.equal(alignDomRendererCellMetric(r), true);
      const want = (Math.floor(7.8277 * dpr) + Math.round(letterSpacing)) / dpr;
      assert.equal(r.dimensions.css.cell.width, want, `dpr ${dpr} ls ${letterSpacing}`);
      assert.ok(Math.abs(r.dimensions.css.cell.width * dpr - Math.round(r.dimensions.css.cell.width * dpr)) < 1e-9);
    }
  }
});

test('a dpr change is followed by the next _updateDimensions', () => {
  const r = stubDomRenderer({ dpr: 2 });
  alignDomRendererCellMetric(r);
  assert.equal(r.dimensions.css.cell.width, 7.5);
  r._coreBrowserService.dpr = 1;
  r._updateDimensions();
  assert.equal(r.dimensions.css.cell.width, 7);
});

test('a renderer missing a required field is left unmodified', () => {
  for (const field of ['_charSizeService', '_coreBrowserService', '_optionsService', 'dimensions', '_updateDimensions', 'handleCharSizeChanged']) {
    const r = stubDomRenderer();
    delete r[field];
    const before = { ...r };
    assert.equal(alignDomRendererCellMetric(r), false, field);
    assert.deepEqual(Object.keys(r), Object.keys(before));
    for (const key of Object.keys(before)) assert.equal(r[key], before[key], `${field}/${key}`);
  }
  assert.equal(alignDomRendererCellMetric(null), false);
});

test('installCellMetricPatch is idempotent and wraps _createRenderer once per core', () => {
  let creates = 0;
  function FakeTerminal() { this._core = { _createRenderer() { creates += 1; return stubDomRenderer(); } }; }
  FakeTerminal.prototype.open = function open() { return this._core._createRenderer(); };
  assert.equal(installCellMetricPatch(FakeTerminal), true);
  assert.equal(installCellMetricPatch(FakeTerminal), false);
  const before = cellMetricPatchStatus();
  const t = new FakeTerminal();
  const renderer = t.open({});
  t.open({});
  assert.equal(creates, 2);
  assert.equal(renderer.dimensions.css.cell.width, 7.5);
  const after = cellMetricPatchStatus();
  assert.equal(after.installed, true);
  assert.equal(after.aligned - before.aligned, 2, 'wrapped once: one alignment per create');
  assert.equal(after.failed, before.failed);
  assert.equal(installCellMetricPatch(null), false);
});

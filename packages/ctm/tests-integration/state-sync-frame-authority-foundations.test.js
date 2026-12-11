'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { computeAnsiPatch } = require('../lib/state-sync/cell-diff');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const rowSerializer = require('../lib/state-sync/row-serializer');
const headless = require('../lib/headless-term-service');

function cell(overrides = {}) {
  const values = {
    chars: '', width: 1, fgMode: 0, fg: -1, bgMode: 0, bg: -1,
    bold: false, dim: false, italic: false, underline: false,
    blink: false, inverse: false, invisible: false, strike: false,
    ...overrides,
  };
  return {
    getChars: () => values.chars,
    getWidth: () => values.width,
    getFgColorMode: () => values.fgMode,
    getFgColor: () => values.fg,
    getBgColorMode: () => values.bgMode,
    getBgColor: () => values.bg,
    isBold: () => values.bold,
    isDim: () => values.dim,
    isItalic: () => values.italic,
    isUnderline: () => values.underline,
    isBlink: () => values.blink,
    isInverse: () => values.inverse,
    isInvisible: () => values.invisible,
    isStrikethrough: () => values.strike,
  };
}

test('cell-v1 canonical codec frames every field and hashes styled blanks and Unicode cells', async () => {
  const codec = require('../public/js/state-sync-cell-codec');
  const corpus = [
    cell(),
    cell({ bgMode: 0x2000000, bg: 17 }),
    cell({ chars: 'A', fgMode: 0x1000000, fg: 4, bold: true, dim: true }),
    cell({ chars: '界', width: 2, fgMode: 0x3000000, fg: 0x123456, italic: true }),
    cell({ width: 0 }),
    cell({ chars: 'e\u0301', underline: true, blink: true, inverse: true, invisible: true, strike: true }),
    cell({ chars: '👩🏽‍💻', width: 2 }),
  ].map(codec.canonicalCellFromXterm);

  assert.deepEqual(corpus[0], ['', 1, 0, -1, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(corpus[4][1], 0, 'width-zero continuation is retained deterministically');
  const encoded = codec.encodeCanonicalRow(corpus);
  assert.ok(encoded instanceof Uint8Array);
  const digest = await codec.digestCanonicalRow(corpus);
  assert.equal(digest, crypto.createHash('sha256').update(encoded).digest('hex'));
  assert.notEqual(await codec.digestCanonicalRow([corpus[0]]), await codec.digestCanonicalRow([corpus[1]]));
  assert.deepEqual(await codec.digestCanonicalRows([corpus, corpus]), [digest, digest]);

  const ambiguousA = [codec.canonicalCellFromXterm(cell({ chars: 'ab' })), codec.canonicalCellFromXterm(cell({ chars: 'c' }))];
  const ambiguousB = [codec.canonicalCellFromXterm(cell({ chars: 'a' })), codec.canonicalCellFromXterm(cell({ chars: 'bc' }))];
  assert.notDeepEqual(Array.from(codec.encodeCanonicalRow(ambiguousA)), Array.from(codec.encodeCanonicalRow(ambiguousB)));
});

test('cell-v1 canonical codec ignores color payload bits when the color mode is default', async () => {
  const codec = require('../public/js/state-sync-cell-codec');
  const cleanDefault = codec.canonicalCellFromXterm(cell());
  const staleDefault = codec.canonicalCellFromXterm(cell({
    fgMode: 0,
    fg: 0x123456,
    bgMode: 0,
    bg: 201,
  }));

  assert.deepEqual(
    staleDefault,
    cleanDefault,
    'xterm may retain inactive color payload bits; default-mode cells are visually identical',
  );
  assert.equal(
    await codec.digestCanonicalRow([staleDefault]),
    await codec.digestCanonicalRow([cleanDefault]),
    'authoritative verification must hash renderable state rather than inactive payload bits',
  );
});

test('row authority canonicalizes implicit blanks to the spaces required by ANSI replay', async () => {
  const { Terminal } = require('@xterm/headless');
  const source = new Terminal({ cols: 8, rows: 2, allowProposedApi: true });
  const replay = new Terminal({ cols: 8, rows: 2, allowProposedApi: true });
  try {
    await new Promise((resolve) => source.write('\x1b[1;2HX', resolve));
    const state = rowSerializer.serializeRowState(source.buffer.active.getLine(0), source.cols);
    assert.equal(state.ansi, ' X');
    assert.equal(source.buffer.active.getLine(0).getCell(0).getChars(), '');

    await new Promise((resolve) => replay.write(state.ansi, resolve));
    const replayCells = rowSerializer.canonicalizeRow(replay.buffer.active.getLine(0), replay.cols);
    assert.equal(
      state.digest,
      rowSerializer.digestCanonicalRowSync(replayCells),
      'the authoritative source digest must describe the terminal produced by its ANSI row',
    );
  } finally {
    source.dispose();
    replay.dispose();
  }
});

test('cell-v1 UMD produces identical canonical bytes and digests in browser and Node runtimes', async () => {
  const nodeCodec = require('../public/js/state-sync-cell-codec');
  const source = fs.readFileSync(path.join(__dirname, '../public/js/state-sync-cell-codec.js'), 'utf8');
  const browser = vm.createContext({
    crypto: crypto.webcrypto,
    TextEncoder,
    Uint8Array,
  });
  vm.runInContext(source, browser);
  const browserCodec = browser.StateSyncCellCodec;
  const tuples = [
    nodeCodec.canonicalCellFromXterm(cell({ chars: '👩🏽‍💻', width: 2, bgMode: 0x3000000, bg: 0x010203 })),
    nodeCodec.canonicalCellFromXterm(cell({ width: 0 })),
    nodeCodec.canonicalCellFromXterm(cell({ chars: 'e\u0301', fgMode: 0x2000000, fg: 201, bold: true })),
  ];
  assert.deepEqual(
    Array.from(browserCodec.encodeCanonicalRow(tuples)),
    Array.from(nodeCodec.encodeCanonicalRow(tuples)),
  );
  assert.equal(await browserCodec.digestCanonicalRow(tuples), await nodeCodec.digestCanonicalRow(tuples));
});

test('cell diff returns exact one-based authoritative rows and a compatibility count', () => {
  const grid = (rows, extra = {}) => ({ cols: 8, rows: rows.length, rowAnsi: rows, ...extra });
  assert.deepEqual(computeAnsiPatch(grid(['a', 'b', 'c']), grid(['A', 'b', 'C'])).changedRows, [1, 3]);
  const shrink = computeAnsiPatch(grid(['a', 'b', 'c']), grid(['a']));
  assert.deepEqual(shrink.changedRows, [2, 3]);
  assert.equal(shrink.changedRowCount, 2);
  const cursorOnly = computeAnsiPatch(grid(['a']), grid(['a']));
  assert.deepEqual(cursorOnly.changedRows, []);
  assert.equal(cursorOnly.changedRowCount, 0);
  const scroll = computeAnsiPatch(
    grid(['same', 'same'], { baseRow: 0, rowDigests: ['a', 'a'] }),
    grid(['same', 'same'], { baseRow: 1, rowDigests: ['a', 'a'] }),
  );
  assert.deepEqual(scroll.changedRows, [2], 'only the newly exposed bottom row changes after the shift');
  assert.match(scroll.ansi, /\n/, 'the coordinate scroll still reaches the client');
});

test('keyframe replacement clears every live row before repaint and never erases display or resets terminal', () => {
  const next = { cols: 8, rows: 3, rowAnsi: ['top', '', 'bottom'] };
  const out = computeAnsiPatch({ cols: 0, rows: 0, rowAnsi: [] }, next, { keyframe: true });
  const clear1 = out.ansi.indexOf('\x1b[1;1H\x1b[0m\x1b[2K');
  const clear2 = out.ansi.indexOf('\x1b[2;1H\x1b[0m\x1b[2K');
  const clear3 = out.ansi.indexOf('\x1b[3;1H\x1b[0m\x1b[2K');
  const paint1 = out.ansi.indexOf('\x1b[1;1H\x1b[0mtop');
  assert.ok(clear1 >= 0 && clear2 > clear1 && clear3 > clear2, 'full live region is cleared in row order');
  assert.ok(paint1 > clear3, 'painting starts only after the replacement clear pass');
  assert.deepEqual(out.changedRows, [1, 2, 3]);
  assert.ok(!out.ansi.includes('\x1b[2J'), 'ED2 is forbidden');
  assert.ok(!out.ansi.includes('\x1bc'), 'RIS is forbidden');
});

test('emitter aligns v2 authority metadata and advances surface epoch only for identity changes', async () => {
  const codec = require('../public/js/state-sync-cell-codec');
  async function authorityGrid(rows, extra = {}) {
    const cols = extra.cols || 8;
    const rowCells = rows.map((text) => Array.from({ length: cols }, (_, index) =>
      codec.canonicalCellFromXterm(cell({ chars: Array.from(text)[index] || '' }))));
    return {
      cols, rows: rows.length, rowAnsi: rows, rowCells,
      rowDigests: await codec.digestCanonicalRows(rowCells),
      baseRow: 0, bufferType: 'normal', cursor: { row: 1, col: 1, visible: true },
      ...extra,
    };
  }

  const grids = [
    await authorityGrid(['a', '', 'c']),
    await authorityGrid(['a', '', 'C']),
    await authorityGrid(['a', '', 'C'], { cursor: { row: 1, col: 2, visible: true } }),
    await authorityGrid(['a', '', 'C', ''], { rows: 4 }),
    await authorityGrid(['a', '', 'C', ''], { rows: 4, bufferType: 'alternate' }),
  ];
  const sent = [];
  // Frames are minted only for an attached
  // per-viewer delivery. Attach the viewer against a blank pre-grid (the attach itself then holds
  // instead of emitting) so the first onMirrorUpdated below is still the first frame.
  const BLANK = { cols: 8, rows: 3, rowAnsi: ['', '', ''], baseRow: 0, bufferType: 'normal', cursor: { row: 1, col: 1, visible: true } };
  const V = { clientId: 'v1', socketGeneration: 1 };
  const deliveryState = () => emitter._stateForTest('s').clients.get(JSON.stringify([V.clientId, V.socketGeneration])).state;
  let index = -1;
  let now = 1000;
  const emitter = createFrameEmitter({
    send: (_id, frame) => sent.push(frame),
    extractGrid: () => (index < 0 ? BLANK : grids[index]),
    now: () => now,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  emitter.noteClientAttached('s', V.clientId, { socketGeneration: V.socketGeneration });
  index = 0;

  assert.equal(emitter.onMirrorUpdated('s', { bypassRate: true }), true);
  assert.equal(sent[0].type, 'frame');
  assert.equal(sent[0].kind, 'keyframe');
  // The surface
  // carries the mirror's proven mouse state; a grid with no mouseTracking/mouseEncoding reads as
  // the frozen defaults (lib/state-sync/surface-mouse.js).
  assert.deepEqual(sent[0].surface, { id: 'live', epoch: 1, top: 1, rows: 3, cols: 8, mouse: { tracking: 'none', encoding: 'x10' } });
  assert.deepEqual(sent[0].changedRows, [1, 2, 3]);
  assert.deepEqual(sent[0].rowDigests, { algorithm: 'sha256-cell-v1', values: grids[0].rowDigests });
  // onAck no longer verifies a v2 proof
  // -- "seq === inFlightSeq" is the whole rule, so a v2-shaped ctx with an unrelated surfaceEpoch
  // still advances the base exactly like a legacy (proofless) ACK does. The return value is
  // "did a further frame ship as a result" (a coalesced dirty catch-up), not "was the ack itself
  // accepted" -- nothing is dirty here, so it returns false even though the ack was accepted.
  assert.equal(emitter.onAck('s', 1, {
    ...V, gridRevision: sent[0].gridRevision, surfaceEpoch: 999, contentVerified: true,
  }), false, 'accepted, but no coalesced catch-up was pending');
  assert.equal(deliveryState().ackedSeq, 1, 'proof fields are no longer read -- the seq match alone advanced the base');

  index = 1; now += 20; emitter.onMirrorUpdated('s', { bypassRate: true });
  assert.equal(sent[1].kind, 'delta');
  assert.equal(sent[1].surface.epoch, 1);
  assert.deepEqual(sent[1].changedRows, [3]);
  assert.deepEqual(sent[1].rowDigests.values, [grids[1].rowDigests[2]]);
  emitter.onAck('s', 2, V);

  index = 2; now += 20; emitter.onMirrorUpdated('s', { bypassRate: true });
  assert.equal(sent[2].surface.epoch, 1);
  assert.deepEqual(sent[2].changedRows, [1], 'cursor-only delta verifies the cursor presentation row');
  assert.equal(sent[2].cursor.visible, true);
  emitter.onAck('s', 3, V);

  index = 3; now += 20; emitter.onMirrorUpdated('s', { bypassRate: true });
  assert.equal(sent[3].kind, 'keyframe');
  assert.equal(sent[3].surface.epoch, 2, 'dimension change advances identity');
  emitter.onAck('s', 4, V);

  index = 4; now += 20; emitter.onMirrorUpdated('s', { force: true, bypassRate: true });
  assert.equal(sent[4].surface.epoch, 3, 'active buffer identity change advances identity');
  emitter.onAck('s', 5, V);

  emitter.onKeyframeReq('s', { ...V });
  assert.equal(sent[5].surface.epoch, 3, 'recovery keyframe preserves the same surface identity');
  emitter.onAck('s', 6, V);

  emitter.reset('s');
  // The process-wide shared surface-epoch cache is deleted -- a NEW delivery's
  // surface epoch starts at 1. After an explicit reset nothing is minted until a viewer attaches
  // again, and its first keyframe (baseSeq 0) always applies, so cross-lifetime monotonicity is
  // neither needed nor promised.
  assert.equal(emitter.onMirrorUpdated('s', { bypassRate: true }), false, 'no viewer after reset ⇒ no frame');
  emitter.noteClientAttached('s', V.clientId, { socketGeneration: V.socketGeneration });
  assert.equal(sent[6].kind, 'keyframe');
  assert.equal(sent[6].surface.epoch, 1, 'a fresh delivery restarts its surface epoch at 1');
});

test('canonical digest changes emit even when serialized ANSI is byte-identical', () => {
  const sent = [];
  let index = 0;
  const grids = [
    { cols: 4, rows: 1, rowAnsi: ['same'], rowDigests: ['1'.repeat(64)], digestAlgorithm: 'sha256-cell-v1', baseRow: 0, bufferType: 'normal', cursor: { row: 1, col: 1, visible: true } },
    { cols: 4, rows: 1, rowAnsi: ['same'], rowDigests: ['2'.repeat(64)], digestAlgorithm: 'sha256-cell-v1', baseRow: 0, bufferType: 'normal', cursor: { row: 1, col: 1, visible: true } },
  ];
  const V = { clientId: 'v1', socketGeneration: 1 };
  const BLANK = { cols: 4, rows: 1, rowAnsi: [''], baseRow: 0, bufferType: 'normal', cursor: { row: 1, col: 1, visible: true } };
  index = -1;
  const emitter = createFrameEmitter({
    extractGrid: () => (index < 0 ? BLANK : grids[index]), send: (_id, frame) => sent.push(frame),
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  emitter.noteClientAttached('canonical-change', V.clientId, { socketGeneration: V.socketGeneration });
  index = 0;
  emitter.onMirrorUpdated('canonical-change', { bypassRate: true });
  emitter.onAck('canonical-change', 1, V);
  index = 1;
  assert.equal(emitter.onMirrorUpdated('canonical-change', { bypassRate: true }), true);
  assert.deepEqual(sent[1].changedRows, [1]);
  assert.deepEqual(sent[1].rowDigests.values, ['2'.repeat(64)]);
});

test('headless row cache invalidates on packed and combined-cell changes without rehashing stable rows', async () => {
  const id = `frame-row-cache-${process.pid}-${Date.now()}`;
  const entry = headless.getOrCreate(id, 40, 4);
  try {
    await new Promise((resolve) => entry.term.write('\x1b[1;1H👩🏽‍💻 stable\x1b[2;1Hplain', resolve));
    const first = headless.extractGrid(id, { scrollbackRows: 0 });
    const second = headless.extractGrid(id, { scrollbackRows: 0 });
    assert.deepEqual(second.rowDigests, first.rowDigests, 'stable packed rows reuse the canonical result');

    await new Promise((resolve) => entry.term.write('\x1b[1;1H👨🏽‍💻', resolve));
    const changed = headless.extractGrid(id, { scrollbackRows: 0 });
    assert.notEqual(changed.rowDigests[0], first.rowDigests[0], 'combined Unicode source invalidates the row');
    assert.equal(changed.rowDigests[1], first.rowDigests[1], 'unmodified sibling row retains its digest');
  } finally {
    await headless.handleMessage({ type: 'destroy', sessionId: id });
  }
});

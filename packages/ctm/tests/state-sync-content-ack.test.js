'use strict';
// Content verification is now
// report-only -- it runs after the ack, never gates it, and never sends a content NACK. The
// async verify-then-ack/superseded-settle/degraded-latch machinery this file used to pin
// (applyFrame's old content-v2 branch) is deleted. validateFrameEnvelope/authoritativeFramePayload
// and verifyFrameContent are pure, unrelated to that gate, and stay.

const test = require('node:test');
const assert = require('node:assert/strict');

const codec = require('../public/js/state-sync-cell-codec');
const {
  applyFrame,
  authoritativeFramePayload,
  validateFrameEnvelope,
  verifyFrameContent,
} = require('../public/js/state-sync-client');

function xtermCell(values = {}) {
  const state = {
    chars: '', width: 1, fgMode: 0, fg: -1, bgMode: 0, bg: -1,
    bold: false, dim: false, italic: false, underline: false,
    blink: false, inverse: false, invisible: false, strike: false,
    ...values,
  };
  return {
    getChars: () => state.chars,
    getWidth: () => state.width,
    getFgColorMode: () => state.fgMode,
    getFgColor: () => state.fg,
    getBgColorMode: () => state.bgMode,
    getBgColor: () => state.bg,
    isBold: () => state.bold,
    isDim: () => state.dim,
    isItalic: () => state.italic,
    isUnderline: () => state.underline,
    isBlink: () => state.blink,
    isInverse: () => state.inverse,
    isInvisible: () => state.invisible,
    isStrikethrough: () => state.strike,
  };
}

function line(cells) {
  return { getCell: (index) => cells[index] || xtermCell() };
}

function termForRows(rows, options = {}) {
  const active = {
    baseY: 0,
    cursorY: Number(options.cursorRow || 1) - 1,
    cursorX: Number(options.cursorCol || 1) - 1,
    getLine: (index) => line(rows[index] || []),
  };
  return {
    cols: Number(options.cols || 3),
    rows: rows.length,
    buffer: { active },
    write(_data, done) { done(); },
  };
}

async function v2Frame(rows, overrides = {}) {
  const canonicalRows = rows.map((cells) => cells.map(codec.canonicalCellFromXterm));
  return {
    type: 'frame-v2', protocolVersion: 2, id: 's', seq: 1, baseSeq: 0,
    gridRevision: 7, baseGridRevision: 0, kind: 'keyframe', ansiPatch: 'server-bytes',
    surface: { id: 'live', epoch: 1, top: 1, rows: rows.length, cols: rows[0].length },
    changedRows: rows.map((_row, index) => index + 1),
    rowDigests: { algorithm: 'sha256-cell-v1', values: await codec.digestCanonicalRows(canonicalRows) },
    cursor: { row: 1, col: 1, visible: true },
    ...overrides,
  };
}

function deferredDigest() {
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  return {
    codec: { ...codec, digestCanonicalRows: () => { entered.resolve(); return result.promise; } },
    entered: entered.promise,
    release: result.resolve,
  };
}

test('v2 envelope validation freezes an exact immutable ANSI payload', async () => {
  const cells = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const frame = await v2Frame(cells);
  const envelope = validateFrameEnvelope(frame);
  assert.equal(envelope.ansiPatch, 'server-bytes');
  assert.equal(Object.isFrozen(envelope), true);
  assert.equal(Object.isFrozen(envelope.surface), true);
  assert.equal(authoritativeFramePayload(envelope), 'server-bytes');
  assert.throws(() => validateFrameEnvelope({ ...frame, changedRows: [0] }), /changedRows/i);
  assert.throws(() => validateFrameEnvelope({ ...frame, kind: 'delta', baseSeq: 0 }), /delta.*baseSeq/i);
  assert.throws(() => validateFrameEnvelope({ ...frame, seq: 0 }), /seq/i);
  assert.throws(
    () => validateFrameEnvelope({
      ...frame,
      kind: 'delta',
      seq: 2,
      baseSeq: 1,
      gridRevision: 7,
      baseGridRevision: 7,
      changedRows: [1],
      rowDigests: { ...frame.rowDigests, values: [frame.rowDigests.values[0]] },
    }),
    /gridRevision/i,
  );
  assert.throws(
    () => validateFrameEnvelope({ ...frame, surface: { ...frame.surface, top: 2 } }),
    /surface\.top/i,
  );
});

test('content verification hashes xterm cells after parser completion and includes styled blanks', async () => {
  const cells = [[xtermCell({ chars: 'x' }), xtermCell({ bgMode: 0x2000000, bg: 9 }), xtermCell()]];
  const frame = await v2Frame(cells);
  const term = termForRows(cells, { cols: 3 });
  const result = await verifyFrameContent(term, validateFrameEnvelope(frame), { codec });
  assert.deepEqual(result, { ok: true, gridRevision: 7, surfaceEpoch: 1 });

  const mismatched = termForRows([[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]], { cols: 3 });
  const failure = await verifyFrameContent(mismatched, validateFrameEnvelope(frame), { codec });
  assert.equal(failure.ok, false);
  assert.equal(failure.reason, 'content_mismatch');
  assert.equal(failure.row, 1);
  assert.match(failure.expectedDigestPrefix, /^[0-9a-f]{12}$/);
  assert.match(failure.actualDigestPrefix, /^[0-9a-f]{12}$/);
});

test('content verification keeps the cursor observed with rows across deferred digesting', async () => {
  const cells = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const frame = validateFrameEnvelope(await v2Frame(cells));
  const term = termForRows(cells, { cols: 3, cursorRow: 1, cursorCol: 1 });
  const digest = deferredDigest();
  const verification = verifyFrameContent(term, frame, { codec: digest.codec });
  await digest.entered;
  term.buffer.active.cursorX = 2;
  digest.release(await codec.digestCanonicalRows(cells.map((row) => row.map(codec.canonicalCellFromXterm))));
  assert.deepEqual(await verification, { ok: true, gridRevision: 7, surfaceEpoch: 1 });
});

test('content verification still reports a cursor mismatch from its captured observation', async () => {
  const cells = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const frame = validateFrameEnvelope(await v2Frame(cells));
  const term = termForRows(cells, { cols: 3, cursorRow: 1, cursorCol: 2 });
  const result = await verifyFrameContent(term, frame, { codec });
  assert.deepEqual(result, { ok: false, reason: 'cursor_mismatch', row: 1 });
});

test('content verification becomes inconclusive when a deferred digest is superseded', async () => {
  const cells = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const frame = validateFrameEnvelope(await v2Frame(cells));
  const term = termForRows(cells, { cols: 3 });
  const digest = deferredDigest();
  let mutated = false;
  const verification = verifyFrameContent(term, frame, { codec: digest.codec, mutated: () => mutated });
  await digest.entered;
  mutated = true;
  digest.release(await codec.digestCanonicalRows(cells.map((row) => row.map(codec.canonicalCellFromXterm))));
  assert.deepEqual(await verification, { ok: true, inconclusive: true, reason: 'mutated-mid-verify' });
});


test('applyFrame verifies a synchronous write only after its immediate ACK and baseline commit', async () => {
  const cells = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const frame = await v2Frame(cells);
  const session = {};
  const acks = [];
  const verified = Promise.withResolvers();
  applyFrame(session, termForRows(cells), frame, {
    cellCodec: codec,
    sendAck: seq => acks.push(seq),
    onContentVerified: value => verified.resolve(value.seq),
    reportError: (_kind, error) => verified.reject(error),
  });
  assert.deepEqual(acks, [1]);
  assert.equal(session._stateSyncBaseline.seq, 1);
  assert.equal(await verified.promise, 1);
});

test('applyFrame discards superseded digest results without suppressing the current verification', async () => {
  const cells = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const first = await v2Frame(cells);
  const second = await v2Frame(cells, { seq: 2, gridRevision: 8 });
  const term = termForRows(cells);
  const session = {};
  const digest = deferredDigest();
  const current = Promise.withResolvers();
  const acks = [], verified = [], diagnostics = [];
  let calls = 0;
  const deps = {
    cellCodec: { ...codec, digestCanonicalRows: rows => (++calls === 1 ? digest.codec.digestCanonicalRows(rows) : codec.digestCanonicalRows(rows)) },
    sendAck: seq => acks.push(seq),
    send: message => diagnostics.push(message),
    onContentVerified: frame => { verified.push(frame.seq); if (frame.seq === 2) current.resolve(); },
    reportError: (_kind, error) => current.reject(error),
  };
  applyFrame(session, term, first, deps);
  assert.deepEqual(acks, [1]);
  await digest.entered;
  applyFrame(session, term, second, deps);
  assert.deepEqual(acks, [1, 2]);
  digest.release(['0'.repeat(64)]);
  await current.promise;
  await new Promise(setImmediate); // Drain already-resolved report-only continuations.
  assert.deepEqual(verified, [2]);
  assert.deepEqual(diagnostics, []);
});

test('applyFrame abandons a superseded row-budget walk without mixing terminal generations', async (t) => {
  const before = [Object.getOwnPropertyDescriptor(globalThis, 'createSliceBudget'), Object.getOwnPropertyDescriptor(globalThis, 'ctmYield')];
  t.after(() => {
    ['createSliceBudget', 'ctmYield'].forEach((name, index) => {
      if (before[index]) Object.defineProperty(globalThis, name, before[index]);
      else delete globalThis[name];
    });
  });
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let budgets = 0;
  globalThis.createSliceBudget = () => (++budgets === 1 ? {
    shouldYield: () => true,
    yield: () => { entered.resolve(); return resume.promise; },
  } : { shouldYield: () => false });
  globalThis.ctmYield = () => Promise.resolve();
  const cells = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const first = await v2Frame(cells);
  const second = await v2Frame(cells, { seq: 2, gridRevision: 8 });
  const session = {}, term = termForRows(cells);
  const acks = [], verified = [], diagnostics = [];
  const current = Promise.withResolvers();
  const deps = {
    cellCodec: codec,
    sendAck: seq => acks.push(seq),
    send: message => diagnostics.push(message),
    onContentVerified: frame => { verified.push(frame.seq); if (frame.seq === 2) current.resolve(); },
    reportError: (_kind, error) => current.reject(error),
  };
  applyFrame(session, term, first, deps);
  await entered.promise;
  applyFrame(session, term, second, deps);
  assert.deepEqual(acks, [1, 2]);
  resume.resolve();
  await current.promise;
  await new Promise(setImmediate);
  assert.deepEqual(verified, [2]);
  assert.deepEqual(diagnostics, []);
});

test('applyFrame still reports a genuine current content mismatch without delaying its ACK', async () => {
  const expected = [[xtermCell({ chars: 'x' }), xtermCell(), xtermCell()]];
  const actual = [[xtermCell({ chars: 'wrong' }), xtermCell(), xtermCell()]];
  const frame = await v2Frame(expected);
  const acks = [];
  const mismatch = Promise.withResolvers();
  applyFrame({}, termForRows(actual), frame, {
    cellCodec: codec,
    sendAck: seq => acks.push(seq),
    send: message => mismatch.resolve(message),
    reportError: (_kind, error) => mismatch.reject(error),
  });
  assert.deepEqual(acks, [1]);
  const diagnostic = await mismatch.promise;
  assert.equal(diagnostic.event, 'frame-content-mismatch');
  assert.deepEqual(diagnostic.details, { seq: 1, reason: 'content_mismatch' });
});

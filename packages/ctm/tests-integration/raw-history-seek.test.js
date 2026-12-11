'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getRawCodexHistoryWindow, encodeRawCodexHistoryCursor, decodeRawCodexHistoryCursor } = require('../lib/raw-codex-history-window');

test('pre-semantic raw cursors expire rather than reinterpreting their fragment offsets', t => {
  const {read}=fixture(t), secret=Buffer.alloc(32,7);
  const current=decodeRawCodexHistoryCursor(read({}).seekCursor,secret);
  const legacy=encodeRawCodexHistoryCursor({...current,k:'raw-v1'},secret);
  const result=read({cursor:legacy,direction:'older'});
  assert.equal(result.state,'cursor-expired');
  assert.equal(result.meta.actualBytesRead,0);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-seek-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = [0, 1].map(source => {
    const file = path.join(dir, `${source}.jsonl`);
    fs.writeFileSync(file, Array.from({ length: 400 }, (_, i) => JSON.stringify({
      type: 'event_msg', payload: { type: 'user_message', message: `SOURCE_${source}_${i}: ${'text '.repeat(20)}` },
    }) + '\n').join(''));
    return { jsonl_path: file, provider: 'codex' };
  });
  const read = options => getRawCodexHistoryWindow(sources, {
    sessionId: 'seek-test', provider: 'codex', cursorSecret: Buffer.alloc(32, 7),
    maxRows: 20, maxBytes: 16384, ...options,
  });
  return { sources, read };
}

test('seek is authenticated, snapshot-pinned, bounded and spans trusted sources', t => {
  const { sources, read } = fixture(t);
  const initial = read({});
  assert.ok(initial.seekCursor);
  const total = sources.reduce((n, row) => n + fs.statSync(row.jsonl_path).size, 0);
  assert.equal(initial.coverage.sourcePosition.total, total);
  for (const ratio of [0, 0.25, 0.5, 0.75, 1]) {
    const page = read({ direction: 'around', cursor: initial.seekCursor, seekRatio: ratio });
    assert.equal(page.state, 'ready');
    assert.ok(page.items.length);
    // The bound includes the bounded leadPrompt scan (one earlier block when a seek lands on a block start; LEAD_SCAN_MAX_BLOCKS caps it).
    assert.ok(page.meta.actualBytesRead < 320000, 'seek must not scan the whole file');
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16384);
    assert.equal(page.coverage.sourcePosition.total, total);
    assert.ok(page.items.every(item => item.sourceOffset >= 0 && item.sourceEndOffset <= total));
    if (ratio === 0) assert.match(page.rows.join(''), /SOURCE_0_0:/);
    if (ratio === 1) assert.match(page.rows.join(''), /SOURCE_1_399:/);
  }
  fs.appendFileSync(sources[1].jsonl_path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'NEW_APPEND' } }) + '\n');
  const pinned = read({ direction: 'around', cursor: initial.seekCursor, seekRatio: 1 });
  assert.equal(pinned.coverage.sourcePosition.total, total);
  assert.doesNotMatch(pinned.rows.join(''), /NEW_APPEND/);
});

test('seek rejects unsigned, malformed and conflicting requests without reading content', t => {
  const { read } = fixture(t);
  const cursor = read({}).seekCursor;
  for (const options of [
    { seekRatio: 0.5 },
    { cursor, seekRatio: -1 }, { cursor, seekRatio: 2 },
    { cursor, seekRatio: NaN }, { cursor, seekRatio: Infinity },
    { cursor, seekRatio: '0.5' },
    { cursor, seekRatio: 0.5, direction: 'older' },
    { cursor, seekRatio: 0.5, anchorItemId: 'x', anchorFragmentOffset: 0 },
    { cursor, seekRatio: 0.5, sessionId: 'other' },
  ]) {
    const result = read({ direction: 'around', ...options });
    assert.equal(result.state, 'cursor-expired', JSON.stringify(options));
    assert.equal(result.meta.actualBytesRead, 0);
  }
});

test('an authenticated seek over empty pinned sources stays empty and honest under the response budget', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-seek-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(file, '');
  const read = options => getRawCodexHistoryWindow([{ jsonl_path: file, provider: 'codex' }], {
    sessionId: 'seek-empty', provider: 'codex', cursorSecret: Buffer.alloc(32, 8), maxBytes: 4096, ...options,
  });
  const initial = read({});
  const sought = read({ direction: 'around', cursor: initial.seekCursor, seekRatio: 0.5 });
  assert.equal(initial.state, 'empty');
  assert.equal(sought.state, 'empty');
  assert.equal(sought.coverage.sourcePosition.total, 0);
  assert.equal(sought.seekCursor, initial.seekCursor);
  assert.ok(Buffer.byteLength(JSON.stringify(sought)) <= 4096);
});

test('tail seek and initial older entry skip empty trusted source files while retaining their pinned aggregate offsets', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-seek-sparse-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (name, message) => {
    const file = path.join(dir, name); fs.writeFileSync(file, message ? JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } }) + '\n' : '');
    return { jsonl_path: file, provider: 'codex' };
  };
  const sources = [make('leading.jsonl'), make('first.jsonl', 'FIRST'), make('middle.jsonl'), make('tail.jsonl', 'TAIL'), make('trailing.jsonl')];
  const read = options => getRawCodexHistoryWindow(sources, { sessionId: 'seek-sparse-sources', provider: 'codex', cursorSecret: Buffer.alloc(32, 6), maxBytes: 8192, ...options });
  const initial = read({});
  assert.match(initial.rows.join(''), /TAIL/);
  const total = sources.reduce((n, source) => n + fs.statSync(source.jsonl_path).size, 0);
  const tail = read({ direction: 'around', cursor: initial.seekCursor, seekRatio: 1 });
  assert.match(tail.rows.join(''), /TAIL/);
  assert.equal(tail.coverage.sourcePosition.total, total);
  fs.appendFileSync(sources[4].jsonl_path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'LATE' } }) + '\n');
  assert.doesNotMatch(read({ direction: 'around', cursor: initial.seekCursor, seekRatio: 1 }).rows.join(''), /LATE/);
});

test('a sixteen-source response reports a budget error rather than exceeding maxBytes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-seek-many-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = Array.from({ length: 16 }, (_, index) => {
    const file = path.join(dir, `${index}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: `source-${index}` } })}\n`);
    return { jsonl_path: file, provider: 'codex' };
  });
  const page = getRawCodexHistoryWindow(sources, { sessionId: 'seek-many', provider: 'codex',
    cursorSecret: Buffer.alloc(32, 9), maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096);
  assert.equal(page.state, 'retryable-error');
  assert.equal(page.meta.reason, 'response-budget-too-small');
});

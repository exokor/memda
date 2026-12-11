'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { getRawCodexHistoryWindow: page } = require('../lib/raw-codex-history-window');
const { readRawHistoryBlock } = require('../lib/raw-history-block');

// Units are TUI-parity rows now (SGR-styled, "> " prompt prefix), so text is compared with the SGR
// stripped; the renderer's own separators are the empty rows.
const plain = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, '');

function fixture(messages) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-history-review-'));
  const file = path.join(dir, 'fixture.jsonl');
  fs.writeFileSync(file, messages.map(message => JSON.stringify({
    type: 'event_msg', payload: { type: 'user_message', message },
  }) + '\n').join(''));
  const sources = [{ jsonl_path: file, provider: 'codex' }];
  const options = { sessionId: 'review-session', provider: 'codex', cursorSecret: crypto.randomBytes(32),
    maxRows: 200, maxBytes: 4096, cols: 80 };
  return { file, sources, options, close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('raw parsing requires an explicitly identified Codex source', () => {
  const fx = fixture(['content']);
  try {
    assert.throws(() => page([{ jsonl_path: fx.file, provider: '' }], fx.options), /trusted Codex/);
  } finally { fx.close(); }
});

test('full packet budgeting keeps all records reachable with a large requested row count', () => {
  const values = Array.from({ length: 100 }, (_, i) => `marker-${i.toString().padStart(3, '0')}:${'x'.repeat(160)}`);
  const fx = fixture(values);
  try {
    const seen = [];
    let cursor = '';
    for (let n = 0; n < 1000; n++) {
      const result = page(fx.sources, { ...fx.options, direction: 'older', cursor });
      assert.equal(result.ok, true, result.state);
      assert.ok(Buffer.byteLength(JSON.stringify(result)) <= fx.options.maxBytes);
      seen.unshift(...result.items.map(item => plain(item.content)));
      if (!result.olderCursor) { assert.equal(result.reachedStart, true); break; }
      assert.notEqual(result.olderCursor, cursor);
      cursor = result.olderCursor;
      assert.ok(n < 999, 'paging must terminate');
    }
    const markers = seen.map(row => /marker-\d{3}/.exec(row)?.[0]).filter(Boolean);
    assert.deepEqual(markers, values.map((_, i) => `marker-${i.toString().padStart(3, '0')}`));
    const body = seen.map(row => row.replace(/^› /, '').replace(/^marker-\d{3}:/, '')).join('').replace(/ /g, '');
    assert.equal(body, 'x'.repeat(160 * values.length), 'every byte of every record is retained exactly once');
  } finally { fx.close(); }
});

test('zero-width text cannot become an oversized single-row dead end', () => {
  const value = `a${'\u0301'.repeat(9000)}`;
  const fx = fixture([value]);
  try {
    let cursor = ''; const seen = [];
    for (let n = 0; n < 1000; n++) {
      const result = page(fx.sources, { ...fx.options, direction: 'older', cursor });
      assert.equal(result.ok, true, result.state);
      assert.ok(result.rows.length > 0, 'retained text must not disappear at a byte limit');
      assert.ok(Buffer.byteLength(JSON.stringify(result)) <= fx.options.maxBytes);
      seen.unshift(...result.items.map(item => plain(item.content)));
      if (!result.olderCursor) break;
      assert.notEqual(result.olderCursor, cursor); cursor = result.olderCursor;
      assert.ok(n < 999, 'paging must terminate');
    }
    assert.equal(seen.join('').replace(/[^\u0301]/g, '').length, 9000, 'every combining mark is retained');
    assert.ok(seen.join('').includes('a'));
  } finally { fx.close(); }
});

test('around keeps a rendered anchor exact at the same cols and re-anchors at the unit start when cols change', () => {
  const value = 'abcdefghijklmnopqrstuvwxyz0123456789 '.repeat(3);
  const fx = fixture(['first', value, 'last']);
  try {
    const initial = page(fx.sources, { ...fx.options, maxBytes: 65536, direction: 'newer' });
    const rowsOfValue = initial.items.filter(entry => plain(entry.content).includes('abcdefghijkl') || plain(entry.content).startsWith('  '));
    assert.ok(rowsOfValue.length > 1, 'the long user message wraps at 80 cols');
    const id = rowsOfValue[0].id; const second = rowsOfValue[1];
    const same = page(fx.sources, { ...fx.options, direction: 'around', cursor: initial.anchor.cursor,
      anchorItemId: id, anchorFragmentOffset: second.fragmentStart });
    assert.equal(same.ok, true);
    assert.equal(same.items[0].id, id);
    assert.equal(same.items[0].fragmentStart, second.fragmentStart, 'same cols: the exact row is the anchor');
    const reflowed = page(fx.sources, { ...fx.options, direction: 'around', cols: 20,
      cursor: initial.anchor.cursor, anchorItemId: id, anchorFragmentOffset: second.fragmentStart });
    assert.equal(reflowed.ok, true);
    assert.equal(reflowed.items[0].id, id);
    assert.equal(reflowed.items[0].fragmentStart, 0, 'other cols: offsets into rendered text are meaningless, so the unit start anchors');
    const older = page(fx.sources, { ...fx.options, direction: 'older', cols: 20, cursor: reflowed.olderCursor });
    assert.equal(older.ok, true);
    assert.ok(older.items.every(entry => entry.id !== id), 'nothing of the anchored unit precedes its start');
    const stale = page(fx.sources, { ...fx.options, direction: 'older', cols: 20, cursor: same.olderCursor });
    assert.equal(stale.state, 'cursor-expired', 'a partial rendered offset cannot cross a cols change');
    assert.equal(stale.coverage.reason, 'cols-changed');
  } finally { fx.close(); }
});

test('initial latest page finds a normal record owned by the preceding block', () => {
  const fx = fixture(['seed']);
  try {
    const metadata = { type: 'session_meta', padding: '' };
    metadata.padding = 'x'.repeat(32760 - Buffer.byteLength(JSON.stringify(metadata) + '\n'));
    const newest = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'latest cross-seam message' } }) + '\n';
    fs.writeFileSync(fx.file, JSON.stringify(metadata) + '\n' + newest);
    const result = page(fx.sources, { ...fx.options, direction: 'around' });
    assert.equal(result.ok, true);
    assert.ok(result.rows.join('').includes('latest cross-seam message'));
    assert.equal(result.reachedSnapshotTail, true);
    assert.ok(result.meta.actualBytesRead <= 6 * 32768 + 4096);
  } finally { fx.close(); }
});

test('record ownership cannot hide fragments larger than the configured lookaround', () => {
  const fx = fixture(['seed']);
  try {
    const raw = 'z'.repeat(700) + '\n'; fs.writeFileSync(fx.file, raw);
    const fd = fs.openSync(fx.file, 'r');
    try {
      const result = Array.from({ length: Math.ceil(raw.length / 256) }, (_, blockIndex) =>
        readRawHistoryBlock(fd, { blockIndex, blockBytes: 256, snapshotEnd: raw.length }))
        .flatMap(block => block.units).map(unit => unit.text).join('');
      assert.equal(result, raw);
    } finally { fs.closeSync(fd); }
  } finally { fx.close(); }
});

test('logical UTF-8 boundaries own a record whose first codepoint crosses the nominal seam', () => {
  const fx = fixture(['seed']);
  try {
    const raw = 'xx\n雪\n'; fs.writeFileSync(fx.file, raw);
    const fd = fs.openSync(fx.file, 'r');
    try {
      const result = [0, 1].flatMap(blockIndex => readRawHistoryBlock(fd, {
        blockIndex, blockBytes: 4, snapshotEnd: Buffer.byteLength(raw),
      }).units).map(unit => unit.text).join('');
      assert.equal(result, raw);
    } finally { fs.closeSync(fd); }
  } finally { fx.close(); }
});

test('a pathological deeply nested tool payload is one placeholder row instead of an error or transport JSON', () => {
  const fx = fixture(['seed']);
  try {
    const record = '{"type":"response_item","payload":{"type":"function_call_output","output":'
      + '['.repeat(100) + '0' + ']'.repeat(100) + '}}\n';
    assert.ok(Buffer.byteLength(record) < 32 * 1024, 'a small record: the nesting limit, not the size, is what stops it');
    fs.writeFileSync(fx.file, record);
    const result = page(fx.sources, { ...fx.options, direction: 'around' });
    assert.equal(result.state, 'ready');
    assert.deepEqual(result.rows.map(plain).filter(row => row !== ''), [`· record not shown (${Math.ceil(Buffer.byteLength(record) / 1024)} KB)`]);
    assert.equal(result.rows.some(row => /payload|\[\[\[/.test(row)), false, 'no transport JSON');
  } finally { fx.close(); }
});

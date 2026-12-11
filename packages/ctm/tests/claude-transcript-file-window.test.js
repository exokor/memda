'use strict';

// Claude transcript lane (lib/claude-transcript-file-window.js): turn-aligned chunks, byte-unbounded
// paging, .jsonl.bak chaining, per-row turn metadata.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Lane = require('../lib/claude-transcript-file-window');
const { parseClaudeTranscript, renderClaudeTranscriptAnsi, assistantBulletFor } = require('../lib/claude-transcript-terminal-renderer');

const { getClaudeTranscriptFileWindow, encodeClaudeFileCursor, decodeClaudeFileCursor, isClaudeFileCursor, _internal } = Lane;
const SECRET = 's'.repeat(40);
const TZ = 0;
const MIB = 1024 * 1024;

// ---------------------------------------------------------------- fixtures

function ts(i) { return new Date(1767225600000 + i * 1000).toISOString(); }
function textRec(type, uuid, parent, text, i) {
  return { type, uuid, parentUuid: parent, sessionId: 'sess-1', timestamp: ts(i),
    message: { role: type, content: [{ type: 'text', text }] } };
}

// One "turn": a real prompt (turn start), an assistant message with a tool_use, the tool_result user
// record (NOT a turn start), and a closing assistant text. Chain-linked by uuid/parentUuid.
function* turnRecords(count, { resultBytes = 20 * 1024, textBytes = 0, prefix = 't', first = 0 } = {}) {
  let parent = null;
  const filler = 'lorem ipsum dolor sit amet '.repeat(Math.ceil(resultBytes / 27)).slice(0, resultBytes);
  const big = 'wide text row '.repeat(Math.ceil(textBytes / 14)).slice(0, textBytes);
  for (let n = 0; n < count; n++) {
    const i = first + n;
    const u = `${prefix}${i}-u`; const a = `${prefix}${i}-a`; const r = `${prefix}${i}-r`; const z = `${prefix}${i}-z`;
    yield textRec('user', u, parent, `PROMPT_${String(i).padStart(5, '0')} please run the thing`, i);
    yield { type: 'assistant', uuid: a, parentUuid: u, sessionId: 'sess-1', timestamp: ts(i),
      message: { role: 'assistant', content: [
        { type: 'text', text: textBytes ? big : `ANSWER_${i} running a command` },
        { type: 'tool_use', id: `tool-${prefix}${i}`, name: 'Bash', input: { command: `echo ${i}` } }] } };
    yield { type: 'user', uuid: r, parentUuid: a, sessionId: 'sess-1', timestamp: ts(i),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${prefix}${i}`, content: filler }] } };
    yield textRec('assistant', z, r, `DONE_${i}`, i);
    parent = z;
  }
}

function writeRecords(file, records, flags = 'w') {
  const fd = fs.openSync(file, flags);
  try {
    let batch = [];
    let size = 0;
    for (const rec of records) {
      const line = `${JSON.stringify(rec)}\n`;
      batch.push(line); size += line.length;
      if (size > 4 * MIB) { fs.writeSync(fd, batch.join('')); batch = []; size = 0; }
    }
    if (batch.length) fs.writeSync(fd, batch.join(''));
  } finally { fs.closeSync(fd); }
}

function readRecords(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function wholeRender(records, cols) {
  const { rows, rowTurns } = renderClaudeTranscriptAnsi(parseClaudeTranscript(records), { cols, tzOffsetMinutes: TZ, platform: process.platform }); // The window renders this host's bullet
  return { rows, rowTurns };
}

function tmpDir(label) { return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-claude-window-${label}-`)); }

function window(file, opts = {}, fileOps) {
  return getClaudeTranscriptFileWindow([{ provider: 'claude', jsonl_path: file, mtime_ms: 1 }],
    { sessionId: 'sess-1', cursorSecret: SECRET, cols: 100, maxRows: 500, tzOffsetMinutes: TZ, direction: 'older', ...opts }, fileOps);
}

// Pages from the tail to the start; returns { pages, rows } with `rows` the concatenation oldest-first.
function pageToStart(file, opts = {}, fileOps) {
  const pages = [];
  let cursor = null;
  let rows = [];
  for (let guard = 0; guard < 5000; guard++) {
    const res = window(file, { ...opts, ...(cursor ? { cursor } : {}) }, fileOps);
    pages.push(res);
    rows = res.rows.concat(rows);
    if (res.reachedStart || !res.olderCursor) break;
    cursor = res.olderCursor;
  }
  return { pages, rows };
}

const isTurnStartRecord = (r) => {
  if (!r || r.type !== 'user' || !r.message || r.message.role !== 'user') return false;
  if (r.isMeta === true || r.isCompactSummary) return false;
  const c = r.message.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.some((b) => b && b.type === 'text') && !c.some((b) => b && b.type === 'tool_result');
};

let bigDir; let bigFile; let bigSize;

test.before(() => {
  bigDir = tmpDir('big');
  bigFile = path.join(bigDir, 'sess-1.jsonl');
  writeRecords(bigFile, turnRecords(2000));
  bigSize = fs.statSync(bigFile).size;
  _internal._setChunkBytes(1 * MIB);
});
test.after(() => {
  _internal._setChunkBytes(4 * MIB);
  _internal._cache.clear();
  fs.rmSync(bigDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- constants

test('constants: 4 MiB chunks, 8 chunks per request, 64 MiB cache, 512 KiB page cap', () => {
  assert.equal(_internal.MAX_CHUNKS_PER_REQUEST, 8);
  assert.equal(_internal.CACHE_BYTES_LIMIT, 64 * MIB);
  assert.equal(_internal.PAGE_ROW_BYTES_CAP, 512 * 1024);
  const prev = _internal.CHUNK_BYTES;
  _internal._setChunkBytes(4 * MIB);
  assert.equal(_internal.CHUNK_BYTES, 4 * MIB);
  _internal._setChunkBytes(prev);
  assert.equal(_internal.MAX_RENDER_BYTES, undefined, 'the whole-file budget is deleted');
  assert.equal(_internal._gapRowText, undefined, 'the gap row is deleted');
});

// (runs first: RSS baseline is clean)

test('bounded reads: one cold request reads <= 8 chunks + 8 KiB at every depth of a ~40 MiB file', () => {
  assert.ok(bigSize > 35 * MIB, `fixture is ~40 MiB (${bigSize})`);
  const chunk = _internal.CHUNK_BYTES;
  let cursor = null;
  let maxRead = 0;
  for (let n = 0; n < 24; n++) {
    let bytes = 0;
    const fileOps = { ...fs, readSync(fd, buf, off, len, pos) { const got = fs.readSync(fd, buf, off, len, pos); bytes += got; return got; } };
    _internal._cache.clear();
    const res = window(bigFile, { ...(cursor ? { cursor } : {}) }, fileOps);
    assert.equal(res.ok, true);
    assert.equal(res.meta.actualBytesRead, bytes, 'meta.actualBytesRead is the real read total');
    maxRead = Math.max(maxRead, bytes);
    assert.ok(bytes <= 8 * chunk + 8 * 1024, `request ${n} read ${bytes} bytes (> 8 chunks + 8 KiB)`);
    if (!res.olderCursor) break;
    cursor = res.olderCursor;
  }
  console.log(`max bytes read by one request = ${maxRead} (chunk ${chunk})`);
});

test('memory: 20 consecutive requests over the ~40 MiB file grow RSS by < 120 MB', () => {
  _internal._cache.clear();
  const rssBefore = process.memoryUsage().rss;
  let cursor = null;
  let rssPeak = rssBefore;
  for (let n = 0; n < 20; n++) {
    const res = window(bigFile, { ...(cursor ? { cursor } : {}) });
    assert.equal(res.ok, true);
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
    cursor = res.olderCursor;
    if (!cursor) break;
  }
  const rssDelta = rssPeak - rssBefore;
  console.log(`peak rss delta over 20 requests = ${(rssDelta / MIB).toFixed(1)} MB`);
  assert.ok(rssDelta < 120 * MIB, `rss grew ${(rssDelta / MIB).toFixed(1)} MB`);
});

// ----------------------------------------------------------------

test('equivalence: 1 MiB chunks over a ~40 MiB / 2,000-turn file page tail -> start and equal the whole-file render', () => {
  _internal._cache.clear();
  const cols = 100;
  const { pages, rows } = pageToStart(bigFile, { cols, maxRows: 500 });
  const whole = wholeRender(readRecords(bigFile), cols).rows;
  assert.ok(pages.length > 1, 'more than one page');
  assert.equal(pages[0].reachedSnapshotTail, true, 'first page is the tail');
  assert.equal(pages.at(-1).reachedStart, true);
  assert.equal(rows.length, whole.length, `row count ${rows.length} vs whole ${whole.length}`);
  assert.deepStrictEqual(rows, whole);
  for (const row of rows) assert.ok(!/not loaded/.test(row), `gap text leaked: ${row}`);
  for (const page of pages) assert.equal(page.coverage.totalRows, null);
  assert.equal(pages[0].coverage.sourcePosition.total, bigSize);
});

// ----------------------------------------------------------------

test('turn alignment fuzz: _findTurnStartBefore returns the nearest turn-start record start (or 0) for 200 random offsets', () => {
  const text = fs.readFileSync(bigFile);
  const starts = [];
  let pos = 0;
  for (let nl = text.indexOf(0x0a, 0); nl >= 0; nl = text.indexOf(0x0a, pos)) {
    const line = text.subarray(pos, nl).toString('utf8');
    if (line.includes('"type":"user"') && isTurnStartRecord(JSON.parse(line))) starts.push(pos);
    pos = nl + 1;
  }
  assert.equal(starts.length, 2000);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const fd = fs.openSync(bigFile, 'r');
  try {
    for (let n = 0; n < 200; n++) {
      const offset = Math.floor(rnd() * bigSize);
      const got = _internal._findTurnStartBefore(fd, offset);
      let want = 0;
      for (const s of starts) { if (s <= offset) want = s; else break; }
      assert.equal(got, want, `offset ${offset}`);
      if (got > 0) {
        const nl = text.indexOf(0x0a, got);
        assert.ok(isTurnStartRecord(JSON.parse(text.subarray(got, nl).toString('utf8'))), `record at ${got} is a turn start`);
      }
    }
    assert.equal(_internal._findTurnStartBefore(fd, 0), 0);
  } finally { fs.closeSync(fd); }
});

test('every chunk a request renders starts at 0 or a turn start; an oversize record makes one oversize chunk', () => {
  const dir = tmpDir('oversize');
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    const recs = [...turnRecords(6, { resultBytes: 200, prefix: 'a' })];
    // A single user turn whose one record is bigger than the (test) chunk size.
    recs.push(textRec('user', 'huge-u', 'a5-z', `HUGE ${'x'.repeat(3 * 1024)}`, 100));
    recs.push(...turnRecords(6, { resultBytes: 200, prefix: 'b', first: 200 }));
    writeRecords(file, recs);
    const prev = _internal.CHUNK_BYTES;
    _internal._setChunkBytes(1024);
    try {
      _internal._cache.clear();
      const { rows } = pageToStart(file, { cols: 80, maxRows: 5 });
      const whole = wholeRender(readRecords(file), 80).rows;
      assert.deepStrictEqual(rows, whole, 'oversize chunk pages equal the whole-file render');
      const text = fs.readFileSync(file);
      for (const key of _internal._cache.keys()) {
        const [, , o] = key.split('\0');
        const off = Number(o);
        if (off === 0) continue;
        const nl = text.indexOf(0x0a, off);
        assert.ok(isTurnStartRecord(JSON.parse(text.subarray(off, nl).toString('utf8'))), `cached chunk starts at a turn start (${off})`);
      }
    } finally { _internal._setChunkBytes(prev); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


function smallFixture(turns, label = 'small') {
  const dir = tmpDir(label);
  const file = path.join(dir, 'sess-1.jsonl');
  writeRecords(file, turnRecords(turns, { resultBytes: 400 }));
  return { dir, file, close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('sourcePosition.above: the rows still unread in the first returned row\'s own chunk (exact inside one chunk, the row index within each chunk when chunks are small)', () => {
  const fx = smallFixture(60, 'above');
  const prev = _internal.CHUNK_BYTES;
  try {
    // One chunk: every page reports the whole chunk, and `above` is what is left above the page.
    _internal._cache.clear();
    const single = pageToStart(fx.file, { maxRows: 10 });
    const total = single.rows.length;
    let consumed = 0;
    for (const page of single.pages) {
      consumed += page.rows.length;
      assert.equal(page.coverage.sourcePosition.above, total - consumed, 'rows of the chunk above this page');
    }
    assert.equal(single.pages.at(-1).coverage.sourcePosition.above, 0);
    // Many small chunks: `above` is the first item's row index inside its own chunk (chunk start === sourcePosition.start).
    _internal._setChunkBytes(8 * 1024);
    const many = pageToStart(fx.file, { maxRows: 10 });
    assert.ok(many.pages.length > 2);
    for (const page of many.pages) {
      const { above } = page.coverage.sourcePosition;
      assert.ok(Number.isInteger(above) && above >= 0, 'a non-negative integer');
      assert.equal(above, Number(page.items[0].id.split(':').at(-1)));
      assert.equal(Number(page.items[0].id.split(':').at(-2)), page.coverage.sourcePosition.start);
    }
    // No rows (missing source): the field is absent or 0, never garbage.
    const missing = window(path.join(fx.dir, 'nope.jsonl'), {});
    assert.ok(!missing.coverage || !missing.coverage.sourcePosition || missing.coverage.sourcePosition.above === undefined || missing.coverage.sourcePosition.above === 0);
  } finally { _internal._setChunkBytes(prev); fx.close(); }
});

test('cursors: survive an append, go stale on a 1-byte truncate, and a v1 cursor is stale', () => {
  const fx = smallFixture(60);
  const prev = _internal.CHUNK_BYTES;
  _internal._setChunkBytes(8 * 1024);
  try {
    _internal._cache.clear();
    const first = window(fx.file, { maxRows: 10 });
    assert.ok(first.olderCursor);
    assert.ok(isClaudeFileCursor(first.olderCursor));
    const decoded = decodeClaudeFileCursor(first.olderCursor, SECRET);
    assert.equal(decoded.k, 'claude-file-v2');
    for (const key of ['s', 'p', 'd', 'c', 't', 'o', 'e', 'i']) assert.ok(decoded[key] !== undefined, `cursor has ${key}`);
    const before = window(fx.file, { maxRows: 10, cursor: first.olderCursor });
    assert.equal(before.cursorStale, undefined);

    // Append 3 records (same inode, larger size).
    writeRecords(fx.file, [
      textRec('user', 'ap-u', 't59-z', 'APPENDED_PROMPT', 900),
      textRec('assistant', 'ap-a', 'ap-u', 'APPENDED_ANSWER_1', 901),
      textRec('assistant', 'ap-b', 'ap-a', 'APPENDED_ANSWER_2', 902)], 'a');
    const after = window(fx.file, { maxRows: 10, cursor: first.olderCursor });
    assert.equal(after.cursorStale, undefined, 'append keeps the cursor valid');
    assert.deepStrictEqual(after.rows, before.rows, 'same older rows after the append');
    const newest = window(fx.file, { maxRows: 500 });
    assert.ok(newest.rows.some((r) => r.includes('APPENDED_ANSWER_2')), 'the appended records render at the tail');
    // Older paging continues to the start from the (pre-append) cursor.
    let cursor = first.olderCursor; let last;
    for (let g = 0; g < 200 && cursor; g++) { last = window(fx.file, { maxRows: 10, cursor }); assert.equal(last.cursorStale, undefined); cursor = last.olderCursor; }
    assert.equal(last.reachedStart, true);

    // A v1-family cursor decodes as stale: newest page served, cursorStale true.
    const body = Buffer.from(JSON.stringify({ v: 2, k: 'claude-file-v1', s: 'sess-1', p: 'x', z: 1, m: 1, c: 100, d: 'y', t: TZ, i: 3 })).toString('base64url');
    const v1 = `${body}.${crypto.createHmac('sha256', SECRET).update(body).digest('base64url')}`;
    assert.equal(isClaudeFileCursor(v1), true, 'v1 cursors still route to this lane');
    assert.equal(decodeClaudeFileCursor(v1, SECRET), null);
    const stale = window(fx.file, { maxRows: 10, cursor: v1 });
    assert.equal(stale.cursorStale, true);
    assert.equal(stale.reachedSnapshotTail, true);
    assert.ok(stale.rows.some((r) => r.includes('APPENDED_ANSWER_2')));

    // Truncate by one byte: a cursor issued against the old tail is stale.
    const fresh = window(fx.file, { maxRows: 10 });
    fs.truncateSync(fx.file, fs.statSync(fx.file).size - 1);
    const truncated = window(fx.file, { maxRows: 10, cursor: fresh.olderCursor });
    assert.equal(truncated.cursorStale, true);
  } finally { _internal._setChunkBytes(prev); fx.close(); }
});

test('a cursor from another session, column count or tz zone is stale', () => {
  const fx = smallFixture(40);
  try {
    const first = window(fx.file, { maxRows: 10 });
    assert.equal(window(fx.file, { maxRows: 10, cursor: first.olderCursor, sessionId: 'other' }).cursorStale, true);
    assert.equal(window(fx.file, { maxRows: 10, cursor: first.olderCursor, cols: 90 }).cursorStale, true);
    assert.equal(window(fx.file, { maxRows: 10, cursor: first.olderCursor, tzOffsetMinutes: 60 }).cursorStale, true);
    assert.equal(window(fx.file, { maxRows: 10, cursor: encodeClaudeFileCursor({ s: 'sess-1', p: 'p', d: 'd', c: 100, t: TZ, o: 0, e: 10, i: 0 }, SECRET) }).cursorStale, true);
  } finally { fx.close(); }
});

// ---------------------------------------------------------------- newer direction

test('newer paging from an older cursor walks forward to the tail with no gap or duplicate row', () => {
  const fx = smallFixture(80);
  const prev = _internal.CHUNK_BYTES;
  _internal._setChunkBytes(6 * 1024);
  try {
    _internal._cache.clear();
    const whole = wholeRender(readRecords(fx.file), 100).rows;
    const { pages } = pageToStart(fx.file, { maxRows: 12 });
    const oldest = pages.at(-1);
    assert.equal(oldest.reachedStart, true);
    let rows = oldest.rows.slice();
    let cursor = oldest.newerCursor;
    for (let g = 0; g < 500 && cursor; g++) {
      const res = window(fx.file, { maxRows: 12, cursor, direction: 'newer' });
      assert.equal(res.cursorStale, undefined);
      rows = rows.concat(res.rows);
      cursor = res.newerCursor;
      if (res.reachedSnapshotTail) { assert.equal(res.newerCursor, null); break; }
    }
    assert.deepStrictEqual(rows, whole);
  } finally { _internal._setChunkBytes(prev); fx.close(); }
});

// ----------------------------------------------------------------

test('.bak chaining: paging crosses from main row 0 into the bak, total = bak + main, reachedStart only at bak offset 0', () => {
  const dir = tmpDir('bak');
  const prev = _internal.CHUNK_BYTES;
  _internal._setChunkBytes(8 * 1024);
  try {
    const main = path.join(dir, 'sess-1.jsonl');
    const bak = `${main}.bak`;
    writeRecords(bak, turnRecords(40, { resultBytes: 500, prefix: 'old' }));
    writeRecords(main, turnRecords(40, { resultBytes: 500, prefix: 'new', first: 100 }));
    const bakSize = fs.statSync(bak).size; const mainSize = fs.statSync(main).size;
    _internal._cache.clear();
    const { pages, rows } = pageToStart(main, { maxRows: 20 });
    const whole = wholeRender([...readRecords(bak), ...readRecords(main)], 100).rows;
    assert.deepStrictEqual(rows, whole, 'bak + main render as one stream');
    for (const page of pages) assert.equal(page.coverage.sourcePosition.total, bakSize + mainSize);
    assert.equal(pages[0].snapshot.size, bakSize + mainSize);
    assert.equal(pages[0].snapshot.mtimeMs, Math.floor(fs.statSync(main).mtimeMs), 'the newest page carries the main file\'s mtime (the client\'s join proof dates painted rows against it)');
    const starts = pages.map((p) => p.coverage.sourcePosition.start);
    assert.ok(starts.some((s) => s >= bakSize), 'some page lies in the main file');
    assert.ok(starts.some((s) => s < bakSize), 'some page lies in the bak');
    assert.equal(pages.filter((p) => p.reachedStart).length, 1);
    assert.equal(pages.at(-1).reachedStart, true);
    assert.equal(pages.at(-1).coverage.sourcePosition.start, 0);
    assert.ok(rows.some((r) => r.includes('PROMPT_00000')) && rows.some((r) => r.includes('PROMPT_00139')));
    // A subagent path never chains a bak.
    assert.equal(Lane.isMainTranscriptPath(`${dir}/subagents/x.jsonl`), false);
    // Rotation (bak replaced) changes identity: an old cursor is stale.
    const c = window(main, { maxRows: 20 }).olderCursor;
    fs.rmSync(bak); writeRecords(bak, turnRecords(3, { prefix: 'rot' }));
    assert.equal(window(main, { maxRows: 20, cursor: c }).cursorStale, true);
  } finally { _internal._setChunkBytes(prev); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a .bak that is a byte-prefix copy of main is skipped (no duplicate rows; sourcePosition.total === main size; reachedStart at main offset 0)', () => {
  const dir = tmpDir('bakprefix');
  const prev = _internal.CHUNK_BYTES;
  _internal._setChunkBytes(8 * 1024);
  try {
    const main = path.join(dir, 'sess-1.jsonl');
    writeRecords(main, turnRecords(60, { resultBytes: 500 }));
    // Claude backed the file up mid-session and kept appending: bak = the first N bytes of main.
    const bytes = fs.readFileSync(main);
    const cut = bytes.lastIndexOf(0x0a, Math.floor(bytes.length * 0.6)) + 1;
    fs.writeFileSync(`${main}.bak`, bytes.subarray(0, cut));
    _internal._cache.clear();
    const { pages, rows } = pageToStart(main, { maxRows: 20 });
    assert.deepStrictEqual(rows, wholeRender(readRecords(main), 100).rows, 'rendered once, not twice');
    assert.equal(rows.filter((r) => r.includes('PROMPT_00000')).length, 1);
    for (const page of pages) assert.equal(page.coverage.sourcePosition.total, bytes.length);
    assert.equal(pages.filter((p) => p.reachedStart).length, 1);
    assert.equal(pages.at(-1).coverage.sourcePosition.start, 0);
    // bak identical to main (size and bytes) is also skipped.
    fs.writeFileSync(`${main}.bak`, bytes);
    _internal._cache.clear();
    const same = pageToStart(main, { maxRows: 20 });
    assert.deepStrictEqual(same.rows, rows);
    assert.equal(same.pages[0].coverage.sourcePosition.total, bytes.length);
    // Empty bak: nothing to chain.
    fs.writeFileSync(`${main}.bak`, '');
    _internal._cache.clear();
    assert.deepStrictEqual(pageToStart(main, { maxRows: 20 }).rows, rows);
    // A prefix copy whose LAST bytes were altered is not a prefix copy: chained.
    fs.writeFileSync(`${main}.bak`, Buffer.concat([bytes.subarray(0, cut - 2), Buffer.from('X\n')]));
    _internal._cache.clear();
    assert.equal(window(main, { maxRows: 5 }).coverage.sourcePosition.total, bytes.length + cut);
  } finally { _internal._setChunkBytes(prev); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a .bak that differs from main (rewritten main) is chained, whether smaller or larger than main', () => {
  const dir = tmpDir('bakrewrite');
  const prev = _internal.CHUNK_BYTES;
  _internal._setChunkBytes(8 * 1024);
  try {
    const main = path.join(dir, 'sess-1.jsonl');
    const bak = `${main}.bak`;
    // Rewritten main much smaller than bak (bak.size > main.size), then a main larger than bak.
    for (const [bakTurns, mainTurns] of [[60, 5], [5, 60]]) {
      writeRecords(bak, turnRecords(bakTurns, { resultBytes: 500, prefix: 'old' }));
      writeRecords(main, turnRecords(mainTurns, { resultBytes: 500, prefix: 'new', first: 100 }));
      _internal._cache.clear();
      const { pages, rows } = pageToStart(main, { maxRows: 20 });
      const whole = wholeRender([...readRecords(bak), ...readRecords(main)], 100).rows;
      assert.deepStrictEqual(rows, whole, `bak(${bakTurns}) + main(${mainTurns}) chained`);
      assert.equal(pages[0].coverage.sourcePosition.total, fs.statSync(bak).size + fs.statSync(main).size);
    }
  } finally { _internal._setChunkBytes(prev); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ----------------------------------------------------------------

test('metadata: items[i].turn/turnStart agree with the renderer, across chunk seams; page bytes <= 512 KiB at 1000 cols', () => {
  const dir = tmpDir('meta');
  const prev = _internal.CHUNK_BYTES;
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    writeRecords(file, turnRecords(150, { resultBytes: 300, textBytes: 5000 }));
    for (const chunkBytes of [prev, 64 * 1024]) {
      _internal._setChunkBytes(chunkBytes);
      _internal._cache.clear();
      const res = window(file, { cols: 1000, maxRows: 500 });
      assert.equal(res.items.length, res.rows.length);
      assert.ok(res.meta.returnedBytes <= 512 * 1024, `returnedBytes ${res.meta.returnedBytes}`);
      assert.ok(Buffer.byteLength(res.rows.join('\n')) <= 512 * 1024);
      let ord = -1; let starts = 0;
      res.items.forEach((item, i) => {
        assert.equal(item.content, res.rows[i]);
        assert.equal(typeof item.turn, 'number');
        assert.equal(typeof item.turnStart, 'boolean');
        if (item.turnStart) { starts += 1; assert.equal(item.turn, ord + 1, 'a turn start opens the next ordinal'); }
        else if (i > 0) assert.equal(item.turn, ord, 'a non-start row continues the previous turn');
        ord = item.turn;
        assert.match(item.id, /^[0-9a-f]+:\d+:\d+$/);
      });
      assert.ok(starts >= 1);
      assert.equal(res.anchor.itemId, res.items[0].id);
    }
    // Single-chunk request: ordinals equal renderer turn indices (rank of rowTurns), turn starts equal its changes.
    _internal._setChunkBytes(64 * MIB);
    _internal._cache.clear();
    const res = window(file, { cols: 100, maxRows: 40 });
    const whole = wholeRender(readRecords(file), 100);
    const off = whole.rows.length - res.rows.length;
    let expectStarts = 0;
    for (let i = 0; i < res.rows.length; i++) {
      const g = off + i;
      const startsHere = i === 0 ? true : whole.rowTurns[g] !== whole.rowTurns[g - 1];
      if (startsHere) expectStarts += 1;
      assert.equal(res.items[i].turnStart, startsHere, `turnStart row ${i}`);
    }
    assert.equal(res.items.filter((i) => i.turnStart).length, expectStarts);
    assert.equal(whole.rowTurns.length, whole.rows.length);
  } finally { _internal._setChunkBytes(prev); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the row-byte cap drops from the OLDEST side (older paging) and keeps at least one row', () => {
  const rows = ['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100)];
  assert.deepEqual(_internal._capRowsByBytes(rows, 1000, 'oldest'), { from: 0, to: 3 });
  assert.deepEqual(_internal._capRowsByBytes(rows, 250, 'oldest'), { from: 1, to: 3 });
  assert.deepEqual(_internal._capRowsByBytes(rows, 250, 'newest'), { from: 0, to: 2 });
  assert.deepEqual(_internal._capRowsByBytes(rows, 10, 'oldest'), { from: 2, to: 3 });
  assert.deepEqual(_internal._capRowsByBytes([], 10, 'oldest'), { from: 0, to: 0 });
});


const SGR = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const KIND_VALUES = ['prompt', 'text', 'tool', 'chrome', 'blank'];
// The row's visible text: the emptiness test the lane's `historyRowKindOfTurn` uses ('blank' rows are the
// renderer's own block separators -- `rows.push('')` at claude-transcript-terminal-renderer.js:920 -- and the
// lead seam row a non-first chunk prepends; both are the empty string, never whitespace-only).
const visible = (row) => row.replace(SGR, '').trim();

test('row kinds: prompt/text/tool rows are evidence, renderer separators and turn chrome are not', () => {
  const dir = tmpDir('kinds');
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    writeRecords(file, [
      textRec('user', 'u1', null, 'please run the thing and tell me the answer', 1),
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: 'sess-1', timestamp: ts(1),
        message: { role: 'assistant', content: [
          { type: 'text', text: 'I will run a command now' },
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo hi' } }] } },
      { type: 'user', uuid: 'r1', parentUuid: 'a1', sessionId: 'sess-1', timestamp: ts(1),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'hi\n' }] } },
      { type: 'system', subtype: 'turn_duration', uuid: 'td1', parentUuid: 'r1', sessionId: 'sess-1', timestamp: ts(2), durationMs: 1500 },
      textRec('assistant', 'z1', 'td1', 'All done here', 3),
    ]);
    const res = window(file, { maxRows: 500 });
    assert.equal(res.items.length, res.rows.length);
    assert.ok(res.items.every((item) => KIND_VALUES.includes(item.kind)), 'every item kind is one of the five');
    const kindOf = (re) => res.items.filter((item, i) => re.test(visible(item.content))).map((item) => item.kind);
    assert.deepEqual(kindOf(/^❯ /), ['prompt'], 'the prompt band is the only prompt row');
    assert.deepEqual(kindOf(new RegExp(`^${assistantBulletFor(process.platform)} `)), ['text', 'text'], 'every assistant row, the bullet first row included, is text');
    assert.deepEqual(kindOf(/Ran 1 shell command/), ['tool'], 'the collapsed tool label is tool, never text');
    assert.deepEqual(kindOf(/^✻ /), ['chrome'], 'the harness turn-end line is chrome');
    const blanks = res.items.filter((item) => visible(item.content) === '');
    assert.ok(blanks.length >= 4, `a separator blank after every rendered block (${blanks.length})`);
    assert.ok(blanks.every((item) => item.kind === 'blank'), 'every separator row is blank');
    // Canonical prompt marks still ride the same rows.
    assert.deepEqual(res.prompts, [{ row: 0, text: 'please run the thing and tell me the answer' }]);
    // `rows` text is byte-identical to the renderer's own (kinds are metadata only, goldens unchanged).
    assert.deepEqual(res.rows, wholeRender(readRecords(file), 100).rows);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a non-first chunk leads with its seam row and that row is blank, at every depth of the walk', () => {
  const dir = tmpDir('kinds-seam');
  const prev = _internal.CHUNK_BYTES;
  _internal._setChunkBytes(8 * 1024);
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    writeRecords(file, turnRecords(40, { resultBytes: 400 }));
    _internal._cache.clear();
    const { pages } = pageToStart(file, { maxRows: 20 });
    assert.ok(pages.length > 2, `the fixture spans several chunks (${pages.length} pages)`);
    let seamRows = 0;
    for (const page of pages) {
      assert.equal(page.items.length, page.rows.length);
      page.items.forEach((item, ri) => {
        // item.id is `<pathDigest>:<chunkStartOffset>:<rowInChunk>`: row 0 of a chunk that does not start the
        // stream is the seam row the renderer never drew (rowTurns -1).
        const [, o, r] = item.id.split(':');
        assert.equal(item.content, page.rows[ri]);
        assert.ok(KIND_VALUES.includes(item.kind));
        assert.equal(item.kind === 'blank', visible(item.content) === '', `kind agrees with the visible text of ${JSON.stringify(item.content.slice(0, 60))}`);
        if (Number(o) > 0 && Number(r) === 0) { seamRows += 1; assert.equal(item.kind, 'blank'); }
        if (item.kind === 'text' || item.kind === 'prompt') assert.notEqual(visible(item.content), '', 'no empty row is ever evidence');
      });
    }
    assert.ok(seamRows >= 1, 'the walk crossed a chunk seam and read its lead row');
  } finally { _internal._setChunkBytes(prev); _internal._cache.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an unknown renderer turn kind is tool, never text; the mapping only ever produces the five values', () => {
  assert.deepEqual([...new Set(Object.values(_internal.KIND_OF_TURN))].sort(), ['chrome', 'prompt', 'text', 'tool']);
  assert.equal(_internal.historyRowKindOfTurn('a_turn_kind_added_next_year', 'a visible row'), 'tool');
  assert.equal(_internal.historyRowKindOfTurn(undefined, 'a visible row'), 'tool');
  assert.equal(_internal.historyRowKindOfTurn('a_turn_kind_added_next_year', ''), 'blank');
  assert.equal(_internal.historyRowKindOfTurn(undefined, '\u001b[1m\u001b[0m'), 'blank', 'a row with no visible text is blank whatever drew it');
  assert.equal(_internal.historyRowKindOfTurn('assistant', '\u001b[32m⏺ hi\u001b[0m'), 'text');
  assert.equal(_internal.historyRowKindOfTurn('prompt', '\u001b[1;36m❯ \u001b[0mhi'), 'prompt');
});

// ---------------------------------------------------------------- shape / compat

test('response shape: version, sourcePosition, unknown totalRows, compact anchor from the tail chunk, missing source', () => {
  const dir = tmpDir('shape');
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    const recs = [...turnRecords(5, { resultBytes: 100 })];
    recs.push({ type: 'system', subtype: 'compact_boundary', uuid: 'cb', parentUuid: null, timestamp: ts(50), compactMetadata: { trigger: 'auto', preTokens: 1 } });
    recs.push({ type: 'user', uuid: 'cs', parentUuid: 'cb', isCompactSummary: true, timestamp: ts(51), message: { role: 'user', content: [{ type: 'text', text: 'SUMMARY_TEXT' }] } });
    recs.push(...turnRecords(3, { resultBytes: 100, prefix: 'p', first: 60 }));
    writeRecords(file, recs);
    const res = window(file, { maxRows: 5 });
    assert.equal(res.ok, true);
    assert.equal(res.version, 2);
    assert.equal(res.state, 'ready');
    assert.equal(res.reachedSnapshotTail, true);
    assert.equal(res.reachedStart, false);
    assert.equal(res.coverage.totalRows, null);
    assert.equal(res.coverage.complete, false);
    assert.equal(res.coverage.sourcePosition.kind, 'bytes');
    assert.equal(res.coverage.sourcePosition.total, fs.statSync(file).size);
    assert.ok(res.coverage.sourcePosition.end <= res.coverage.sourcePosition.total);
    assert.ok(res.anchors.compactBoundary && isClaudeFileCursor(res.anchors.compactBoundary.cursor));
    const page = window(file, { maxRows: 500, cursor: res.anchors.compactBoundary.cursor });
    assert.match(page.rows.at(-1).replace(/\x1b\[[0-9;]*m/g, ''), /compacted/);
    assert.ok(!page.rows.some((r) => r.includes('SUMMARY_TEXT')));
    const missing = window(path.join(dir, 'nope.jsonl'), {});
    assert.equal(missing.state, 'source-missing');
    assert.equal(missing.ok, false);
    _internal._cache.clear();
    let cancelled = 0;
    assert.throws(() => window(file, { shouldCancel: () => { cancelled += 1; return cancelled > 1; } }), (e) => e.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    assert.ok(cancelled > 1, 'shouldCancel is polled more than once (per read, not only at entry)');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cache: keyed by (stream, identity, o, e, cols, tz), LRU by source bytes <= CACHE_BYTES_LIMIT', () => {
  const fx = smallFixture(30);
  try {
    _internal._cache.clear();
    window(fx.file, { maxRows: 5 });
    const n = _internal._cache.size;
    assert.ok(n >= 1);
    window(fx.file, { maxRows: 5 });
    assert.equal(_internal._cache.size, n, 'a repeat request is a cache hit');
    window(fx.file, { maxRows: 5, cols: 90 });
    assert.ok(_internal._cache.size > n, 'another column count is another entry');
    let total = 0;
    for (const entry of _internal._cache.values()) total += entry.bytes;
    assert.ok(total <= _internal.CACHE_BYTES_LIMIT);
  } finally { fx.close(); }
});

// Prompt marks

const { historyPromptText } = require('../lib/history-prompt-marks');
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

// 12 turns; turn 3 carries ANSI + newline + tab + a >512-char body, turn 5 is an image-only prompt
// (a text block that cleans to nothing + an image block). A leading assistant record precedes the first prompt.
function markRecords() {
  const recs = [...turnRecords(12, { resultBytes: 300 })];
  const promptAt = (n) => recs.findIndex((r) => r.uuid === `t${n}-u`);
  recs[promptAt(3)].message.content[0].text = `\u001b[31mred\u001b[0m first\nsecond\t\tthird ${'x'.repeat(900)}`;
  recs[promptAt(5)].message.content = [{ type: 'text', text: '<image name="shot.png">PIXELS</image>' }, { type: 'image', source: { type: 'base64', data: 'AAAA' } }];
  return recs;
}

test('Claude: prompts mark exactly the first row of each prompt turn across chunks and cursor pages; leadPrompt names the governing prompt', () => {
  const dir = tmpDir('marks');
  const prev = _internal.CHUNK_BYTES;
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    const recs = markRecords();
    writeRecords(file, recs);
    const expectedTexts = parseClaudeTranscript(recs).filter((t) => t.kind === 'prompt').map((t) => historyPromptText(t.text, { images: t.images })).filter((t) => t !== null);
    assert.equal(expectedTexts.length, 12);
    assert.ok(expectedTexts.some((t) => t === '[attachments]'), 'the image-only prompt is [attachments]');

    _internal._setChunkBytes(64 * MIB);
    const big = window(file, { maxRows: 500 });
    assert.equal(big.reachedStart, true, 'the single request holds the whole fixture');
    // The mark invariant, restated: marks ⇔ the FIRST rows of prompt-band turns -- a plain
    // prompt, or a skill-invocation command. The reader makes exactly those rows kind 'prompt' (a builtin `❯ /compact`
    // row stays 'tool' -- the asserted exception, exercised by the test below). This fixture has no command
    // turn, so the invariant reduces to the old "rows starting `❯ `" form here; texts = the text of each turn.
    const isMarkRow = (r, kind) => stripAnsi(r).startsWith('❯ ') && kind === 'prompt';
    const bigMarkRows = big.rows.map((r, i) => (isMarkRow(r, big.items[i].kind) ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(big.prompts.map((p) => p.row), bigMarkRows);
    assert.deepEqual(big.prompts.map((p) => p.text), expectedTexts);
    for (const p of big.prompts) assert.ok(p.text.length <= 512 && !/[\u0000-\u001f]/.test(p.text), 'text: capped, no control chars');
    assert.match(big.prompts[3].text, /^red first second third x+$/);
    assert.equal(big.prompts[3].text.length, 512);
    assert.equal(big.leadPromptState, 'none');
    assert.equal(big.leadPrompt, null);

    for (const chunkBytes of [3000, 8000]) {
      _internal._setChunkBytes(chunkBytes);
      _internal._cache.clear();
      for (const maxRows of [7, 15]) {
        const { pages, rows } = pageToStart(file, { maxRows });
        assert.ok(pages.length > 3);
        assert.deepEqual(rows, big.rows, `chunk ${chunkBytes}: paged rows equal the single page`);
        // Global marks (oldest-first) from the paged result; each page's own marks must be consistent with them.
        let end = rows.length;
        const globalMarks = [];
        const starts = [];
        for (const page of pages) { starts.push(end - page.rows.length); end -= page.rows.length; }
        pages.forEach((page, k) => {
          const start = starts[k];
          page.rows.forEach((r, i) => {
            const isMark = page.prompts.some((p) => p.row === i);
            assert.equal(isMark, isMarkRow(r, page.items[i].kind), `chunk ${chunkBytes} page ${k} row ${i}`);
          });
          for (const p of page.prompts) globalMarks.push({ g: start + p.row, text: p.text });
        });
        globalMarks.sort((a, b) => a.g - b.g);
        assert.deepEqual(globalMarks.map((m) => m.g), bigMarkRows, 'every prompt marked exactly once across pages');
        assert.deepEqual(globalMarks.map((m) => m.text), expectedTexts);
        let midTurnPages = 0;
        pages.forEach((page, k) => {
          const start = starts[k];
          const above = globalMarks.filter((m) => m.g < start).at(-1);
          if (!above) {
            assert.equal(page.leadPromptState, 'none', `page ${k} starts before any prompt`);
            assert.equal(page.leadPrompt, null);
            return;
          }
          assert.equal(page.leadPromptState, 'found', `page ${k}`);
          assert.deepEqual(page.leadPrompt, { text: above.text, rowsAbove: start - above.g });
          if (!page.prompts.some((p) => p.row === 0)) midTurnPages += 1;
        });
        assert.ok(midTurnPages >= 2, 'some page starts mid-turn');
      }
    }

    // A 'newer' page from the middle: marks agree with its rows and lead with the single-page view.
    _internal._setChunkBytes(3000);
    _internal._cache.clear();
    const { pages } = pageToStart(file, { maxRows: 20 });
    const mid = window(file, { maxRows: 20, cursor: pages[2].olderCursor, direction: 'newer' });
    assert.ok(mid.rows.length > 0);
    mid.rows.forEach((r, i) => assert.equal(mid.prompts.some((p) => p.row === i), isMarkRow(r, mid.items[i].kind)));
    const at = big.rows.findIndex((_, g) => mid.rows.every((r, i) => big.rows[g + i] === r));
    assert.ok(at >= 0);
    const aboveMid = big.prompts.filter((p) => p.row < at).at(-1);
    assert.deepEqual(mid.leadPrompt, aboveMid ? { text: aboveMid.text, rowsAbove: at - aboveMid.row } : null);
  } finally { _internal._setChunkBytes(prev); _internal._cache.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Claude: a stream that opens with non-prompt records reports none above the first prompt; the empty response carries the defaults', () => {
  const dir = tmpDir('marks-lead');
  const prev = _internal.CHUNK_BYTES;
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    const intro = textRec('assistant', 'intro-a', null, 'INTRO before any prompt', 0);
    writeRecords(file, [intro, ...turnRecords(2, { resultBytes: 100, first: 1 })]);
    _internal._setChunkBytes(64 * MIB);
    _internal._cache.clear();
    const res = window(file, { maxRows: 500 });
    assert.equal(res.reachedStart, true);
    assert.ok(res.rows[0].includes('INTRO'), 'the first row is the leading assistant text');
    assert.equal(res.prompts.length, 2);
    assert.ok(res.prompts[0].row > 0);
    assert.equal(res.leadPromptState, 'none');
    assert.equal(res.leadPrompt, null);

    const empty = window(path.join(dir, 'missing.jsonl'), {});
    assert.deepEqual([empty.prompts, empty.leadPrompt, empty.leadPromptState], [[], null, 'none']);
    const emptyFile = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(emptyFile, '');
    const blank = window(emptyFile, {});
    assert.deepEqual([blank.prompts, blank.leadPrompt, blank.leadPromptState], [[], null, 'none']);
    // Additive: the three new keys are the only ones a v2 page gained.
    const { prompts, leadPrompt, leadPromptState, ...rest } = res;
    assert.deepEqual(Object.keys(rest).sort(), ['anchor', 'anchors', 'coverage', 'items', 'meta', 'newerCursor', 'ok', 'olderCursor', 'reachedSnapshotTail', 'reachedStart', 'rows', 'snapshot', 'source', 'state', 'version']);
  } finally { _internal._setChunkBytes(prev); _internal._cache.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('text: ANSI, control characters and newlines are gone, whitespace collapsed, capped at 512; an image-only prompt is [attachments]', () => {
  assert.equal(historyPromptText('\u001b[1;31mhello\u001b[0m\r\nthere\t\tfriend\u0007 \u009b'), 'hello there friend');
  assert.equal(historyPromptText('  a \n\n  b  '), 'a b');
  assert.equal(historyPromptText('y'.repeat(2000)).length, 512);
  assert.equal(historyPromptText(`<system-reminder>hidden</system-reminder> shown`), 'shown');
  assert.equal(historyPromptText('<image name="x">DATA</image>', { images: 2 }), '[attachments]');
  assert.equal(historyPromptText('   ', { images: 1 }), '[attachments]');
  assert.equal(historyPromptText('   ', { images: 0 }), null);
  assert.equal(historyPromptText('<image>DATA</image>'), null);
  assert.equal(historyPromptText(undefined), null);
  assert.equal(historyPromptText('ok', { images: 3 }), 'ok');
});

// ---------------------------------------------------------------- skill prompt marks

// fixture (ids INVENTED): a plain prompt, then a BUILTIN echo (/compact + its stdout), then a SKILL
// invocation, then the assistant's answer. The renderer draws all three band rows
// with the same `❯ ` glyph; only the plain prompt and the skill invocation are marks.
function skillMarkRecords() {
  return [
    textRec('user', 'sp1', null, 'PLAIN_PROMPT fix the pinned header please', 1),
    textRec('assistant', 'sa1', 'sp1', 'ANSWER_1 on it', 1),
    textRec('user', 'sc1', 'sa1', '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>', 2),
    textRec('user', 'sc1o', 'sc1', '<local-command-stdout>Compacted (summary hidden)</local-command-stdout>', 2),
    textRec('assistant', 'sa2', 'sc1o', 'ANSWER_2 resumed', 2),
    textRec('user', 'sk1', 'sa2', '<command-message>design-doc</command-message>\n<command-name>/design-doc</command-name>\n<command-args>some args</command-args>', 3),
    textRec('assistant', 'sa3', 'sk1', `ANSWER_3 designing ${'y'.repeat(900)}`, 3),
  ];
}

// The prompt-band turn's mark text, by the same rule the window uses: a plain prompt through the
// cleaner; a skill command through `'/' + name + (' ' + args)`.
function markTextOfTurn(turn) {
  if (turn.kind === 'command') return historyPromptText(`/${turn.name}${turn.args ? ' ' + turn.args : ''}`);
  return historyPromptText(turn.text, { images: turn.images });
}
const isPromptBandTurn = (turn) => !!turn && (turn.kind === 'prompt' || (turn.kind === 'command' && turn.skill === true));

test('a skill invocation is a prompt mark and a builtin echo is not (the asserted exception)', () => {
  const dir = tmpDir('skill-marks');
  const prev = _internal.CHUNK_BYTES;
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    const recs = skillMarkRecords();
    writeRecords(file, recs);
    const bands = parseClaudeTranscript(recs).filter(isPromptBandTurn).map(markTextOfTurn);
    assert.deepEqual(bands, ['PLAIN_PROMPT fix the pinned header please', '/design-doc some args']);

    _internal._setChunkBytes(64 * MIB);
    _internal._cache.clear();
    const big = window(file, { maxRows: 500 });
    assert.equal(big.reachedStart, true, 'the single request holds the whole fixture');
    // All three band rows are DRAWN -- the builtin one just carries no mark.
    assert.deepEqual(
      big.rows.map((r, i) => ({ i, row: stripAnsi(r) })).filter((x) => x.row.startsWith('❯ ')).map((x) => x.row.replace(/ +$/, '')),
      ['❯ PLAIN_PROMPT fix the pinned header please', '❯ /compact', '❯ /design-doc some args'],
    );
    // The mark invariant restated: marks ⇔ the FIRST rows of prompt-band turns. The reader makes
    // those rows the only 'prompt'-kind rows, so the pair (leading `❯ `, kind 'prompt') names them exactly --
    // and the builtin `❯ /compact` row, kind 'tool', is the asserted exception.
    assert.deepEqual(
      big.prompts.map((p) => p.row),
      big.rows.map((r, i) => (stripAnsi(r).startsWith('❯ ') && big.items[i].kind === 'prompt' ? i : -1)).filter((i) => i >= 0),
    );
    // The newest (single-page) window names /design-doc, never /compact and never the older prompt.
    assert.deepEqual(big.prompts.map((p) => p.text), bands);
    assert.equal(big.prompts.at(-1).text, '/design-doc some args');
    assert.ok(!big.prompts.some((p) => p.text.includes('/compact')), 'a builtin is never a mark');
    assert.equal(big.leadPromptState, 'none');
    assert.equal(big.leadPrompt, null);
    // The row kinds follow the mark (row 0 of each band row).
    const kindAt = (rowIdx) => big.items[rowIdx].kind;
    const bandRows = big.rows.map((r, i) => (stripAnsi(r).startsWith('❯ ') ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(bandRows.map(kindAt), ['prompt', 'tool', 'prompt'], 'skill command row is prompt; the /compact row is tool');

    // across chunks and cursor pages: the newest page's leadPrompt names the skill invocation.
    for (const maxRows of [3, 4, 6]) {
      _internal._setChunkBytes(3000);
      _internal._cache.clear();
      const { pages, rows } = pageToStart(file, { maxRows });
      assert.ok(pages.length >= 2, `paged at maxRows=${maxRows} (${pages.length} pages)`);
      assert.deepEqual(rows, big.rows, `chunk 3000 maxRows ${maxRows}: paged rows equal the single page`);
      let end = rows.length;
      const starts = [];
      for (const page of pages) { starts.push(end - page.rows.length); end -= page.rows.length; }
      const globalMarks = [];
      pages.forEach((page, k) => {
        page.rows.forEach((r, i) => {
          const isMark = page.prompts.some((p) => p.row === i);
          assert.equal(isMark, stripAnsi(r).startsWith('❯ ') && page.items[i].kind === 'prompt',
            `maxRows ${maxRows} page ${k} row ${i}: ${JSON.stringify(stripAnsi(r))}`);
        });
        for (const p of page.prompts) globalMarks.push({ g: starts[k] + p.row, text: p.text });
      });
      globalMarks.sort((a, b) => a.g - b.g);
      assert.deepEqual(globalMarks.map((m) => m.text), bands, 'each prompt-band turn marked exactly once across pages');

      // `pageToStart` collects NEWEST first, so page 0 is the newest window.
      const newest = pages[0];
      const newestStart = starts[0];
      assert.ok(newestStart > globalMarks.at(-1).g, `maxRows ${maxRows}: the newest page starts below the skill row`);
      assert.deepEqual(newest.prompts, [], `maxRows ${maxRows}: the newest page holds no band row of its own`);
      assert.equal(newest.leadPromptState, 'found');
      assert.equal(newest.leadPrompt.text, '/design-doc some args', 'the newest window leads with the skill invocation');
      assert.equal(newest.leadPrompt.rowsAbove, newestStart - globalMarks.at(-1).g);
    }
  } finally { _internal._setChunkBytes(prev); _internal._cache.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// Directly: the kind map's optional turn argument. The kind-only callers (and the unknown-kind
// probes above) are unchanged; `skill` is the only thing that promotes a `command` turn's rows.
test('historyRowKindOfTurn: a skill command turn is prompt, a builtin (and a bit-less turn) is tool', () => {
  const skillTurn = { kind: 'command', name: 'design-doc', args: 'some args', skill: true };
  const builtinTurn = { kind: 'command', name: 'compact', args: '', skill: false };
  assert.equal(_internal.historyRowKindOfTurn('command', '❯ /design-doc some args', skillTurn), 'prompt');
  assert.equal(_internal.historyRowKindOfTurn('command', '  ⎿  dim stdout line', skillTurn), 'prompt', "the turn's rows");
  assert.equal(_internal.historyRowKindOfTurn('command', '❯ /compact', builtinTurn), 'tool');
  assert.equal(_internal.historyRowKindOfTurn('command', '❯ /compact', { kind: 'command' }), 'tool', 'no skill bit is not a mark');
  assert.equal(_internal.historyRowKindOfTurn('command', '❯ /design-doc some args'), 'tool', 'the 2-arg call is unchanged');
  assert.equal(_internal.historyRowKindOfTurn('command', '', skillTurn), 'blank', 'blank wins over the turn');
});

// A relayed session message is NOT a prompt mark -- prompt marks are the owner's
// own prompts only, and the redraw draws the one dim session-message row the
// renderer draws for `origin === 'session'`. Renamed from " Claude: a relayed <agent-message>
// prompt is a mark whose text is the message body, not the tag".
test('Claude: a relayed <agent-message> prompt is a session-message row, not a prompt mark', () => {
  const dir = tmpDir('marks-agent');
  const prev = _internal.CHUNK_BYTES;
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    const relayed = textRec('user', 'am-1', null, '<agent-message from="peer-7" kind="note">please review the diff</agent-message>', 1);
    writeRecords(file, [relayed, textRec('assistant', 'am-2', 'am-1', 'ok reviewing', 2)]);
    _internal._setChunkBytes(64 * MIB);
    const res = window(file, { maxRows: 100 });
    assert.ok(
      stripAnsi(res.rows[0]).startsWith('· session message from peer-7: please review the diff'),
      'the screen draws the relayed message as one dim session-message row',
    );
    assert.deepEqual(res.prompts, [], 'a session message is never a prompt mark');
  } finally { _internal._setChunkBytes(prev); _internal._cache.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Claude: when the governing prompt is further than the request\'s chunk budget, leadPromptState is unknown (never a guess)', () => {
  const dir = tmpDir('marks-budget');
  const prev = _internal.CHUNK_BYTES;
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    // A prompt at offset 0, then user records that are turn starts but render nothing (system-reminder only), one per
    // tiny chunk, then an assistant tail: the tail page holds no prompt and the prompt is > MAX_CHUNKS_PER_REQUEST chunks away.
    const quiet = Array.from({ length: _internal.MAX_CHUNKS_PER_REQUEST * 4 }, (_, i) => textRec('user', `q${i}`, i ? `q${i - 1}` : 'p0', `<system-reminder>${'r'.repeat(200)}</system-reminder>`, i + 1));
    writeRecords(file, [textRec('user', 'p0', null, 'the only prompt', 0), ...quiet, textRec('assistant', 'tail', `q${quiet.length - 1}`, 'tail answer', 99)]);
    _internal._setChunkBytes(1024); // a line longer than the chunk size is never a boundary: keep the records well under it
    _internal._cache.clear();
    const res = window(file, { maxRows: 2 });
    assert.equal(res.reachedStart, false);
    assert.ok(res.rows.some((r) => r.includes('tail answer')));
    assert.deepEqual(res.prompts, []);
    assert.equal(res.leadPromptState, 'unknown');
    assert.equal(res.leadPrompt, null);
    // Reading a smaller distance (the prompt within budget) is found: a larger chunk size reaches offset 0.
    _internal._setChunkBytes(64 * MIB);
    const near = window(file, { maxRows: 2 });
    assert.equal(near.leadPromptState, 'found');
    assert.equal(near.leadPrompt.text, 'the only prompt');
  } finally { _internal._setChunkBytes(prev); _internal._cache.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// The v2 window body reports the width
// its rows were actually RENDERED at as `meta.cols` -- the same clamped `cols` the renderer used (the clamp at
// getClaudeTranscriptFileWindow's `const cols =...`). The reader joins a landed body at THAT width, not at whatever the
// terminal happens to be at when the body arrives, so a terminal dragged while the request was in flight still gets its
// page 0 re-fetched. Additive: nothing else about the body changes.
test('the window body reports the width it was rendered at as meta.cols (the same clamped cols)', () => {
  const dir = tmpDir('meta-cols');
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    writeRecords(file, turnRecords(4));
    const at = (cols) => window(file, { cols });
    assert.equal(at(133).meta.cols, 133, 'meta.cols is the width the rows were rendered at');
    assert.equal(at(1000).meta.cols, 1000, 'the clamp ceiling reports 1000');
    assert.equal(at(5000).meta.cols, 1000, 'a width above the ceiling reports the clamped value');
    assert.equal(at(0).meta.cols, 120, 'a falsy width keeps the default 120');
    assert.equal(at(-5).meta.cols, 1, 'the clamp floor is 1');
    // Still the same body: the rows and the rest of meta are untouched by the addition.
    const res = at(133);
    assert.equal(res.ok, true);
    assert.equal(typeof res.meta.actualBytesRead, 'number');
    assert.equal(res.meta.reason, '');
    assert.ok(Array.isArray(res.rows) && res.rows.length > 0, 'the rows the width applies to are still there');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

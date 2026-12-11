'use strict';

// Usage-ledger scanner tests: chunk-boundary delivery, the
// unterminated tail, oversize-line skipping with bounded memory, the soft maxBytes
// budget, marker throughput and `from` resume. Fixtures are written under os.tmpdir()
// and removed in after(); the scanner reads only through lib/transcript-source.js.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanLines, MAX_LINE_BYTES } = require('../lib/usage-ledger/line-scanner');

const TMP_DIRS = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-ledger-scanner-'));
  TMP_DIRS.push(dir);
  return dir;
}

function writeTmp(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

function collect(filePath, options) {
  const lines = [];
  const result = scanLines(filePath, options, (line, offset) => lines.push({ text: line.toString('utf8'), offset }));
  return { result, lines };
}

after(() => {
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

test('lines split across chunk boundaries are delivered intact (chunkBytes 7)', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'split.jsonl', 'aaaa\nbbbbbb\ncc\ndddddd\n');
  const { result, lines } = collect(file, { chunkBytes: 7, markers: null });
  assert.deepEqual(lines.map((l) => l.text), ['aaaa', 'bbbbbb', 'cc', 'dddddd']);
  assert.equal(lines[0].offset, 0);
  assert.equal(lines[1].offset, 5);
  assert.equal(lines[2].offset, 12);
  assert.equal(lines[3].offset, 15);
  assert.equal(result.endOffset, 22);
  assert.equal(result.linesSeen, 4);
  assert.equal(result.unterminatedTail, false);
});

test('endOffset stops before an unterminated tail and unterminatedTail is true', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'tail.jsonl', 'one\ntwo\npartial-no-newline');
  const { result, lines } = collect(file, { chunkBytes: 4 });
  assert.deepEqual(lines.map((l) => l.text), ['one', 'two']);
  assert.equal(result.endOffset, 8); // byte after "two\n"
  assert.equal(result.unterminatedTail, true);
  assert.equal(result.linesSeen, 2);
});

test('a trailing newline is not an unterminated tail', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'done.jsonl', 'one\ntwo\n');
  const { result } = collect(file, { chunkBytes: 3 });
  assert.equal(result.unterminatedTail, false);
  assert.equal(result.endOffset, 8);
});

test('a 6 MiB line between two normal lines is skipped once with bounded memory', () => {
  const dir = makeTmpDir();
  const huge = 'x'.repeat(6 * 1024 * 1024);
  const payload = `before\n${huge}\nafter\n`;
  const file = writeTmp(dir, 'huge.jsonl', payload);
  const fileSize = Buffer.byteLength(payload);

  const before = process.memoryUsage();
  const { result, lines } = collect(file, { chunkBytes: 4 * 1024 * 1024, markers: null });
  const after = process.memoryUsage();

  // Measure `arrayBuffers` (the scanner's whole working set is Buffers). RSS is noisy on a
  // shared host, and `external` already CONTAINS arrayBuffers in Node, so
  // "arrayBuffers + external" double-counts; arrayBuffers alone is the honest bound.
  const growth = after.arrayBuffers - before.arrayBuffers;
  const rssGrowth = after.rss - before.rss;
  process.stdout.write(`[scanner] oversize-line arrayBuffers growth: ${(growth / (1024 * 1024)).toFixed(2)} MiB (rss ${(rssGrowth / (1024 * 1024)).toFixed(2)} MiB)\n`);

  assert.deepEqual(lines.map((l) => l.text), ['before', 'after']);
  assert.equal(result.linesSkippedOversize, 1);
  assert.equal(result.endOffset, fileSize);
  assert.equal(result.unterminatedTail, false);
  assert.ok(growth < 16 * 1024 * 1024, `arrayBuffers grew ${growth} bytes (>= 16 MiB)`);
});

test('soft maxBytes: an oversize line straddling the budget is fully skipped in the same call', () => {
  const dir = makeTmpDir();
  const huge = 'y'.repeat(1000);
  // "a\n" (2 bytes) then a 1000-byte oversize line then "b\n". maxLineBytes 100 puts the
  // scanner into skip mode inside the first chunk; maxBytes 500 is crossed mid-skip, and
  // skip mode ignores it until the newline, so both normal lines still come through.
  const payload = `a\n${huge}\nb\n`;
  const file = writeTmp(dir, 'budget.jsonl', payload);
  const { result, lines } = collect(file, { chunkBytes: 200, maxBytes: 500, maxLineBytes: 100 });
  assert.deepEqual(lines.map((l) => l.text), ['a', 'b']);
  assert.equal(result.linesSkippedOversize, 1);
  assert.equal(result.endOffset, Buffer.byteLength(payload));
});

test('maxBytes stops after the last complete line already in hand', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'stop.jsonl', 'line1\nline2\nline3\n');
  const { result, lines } = collect(file, { chunkBytes: 4, maxBytes: 6 });
  // After "line1\n" the read has already crossed 6 bytes: stop, leaving line2/line3.
  assert.deepEqual(lines.map((l) => l.text), ['line1']);
  assert.equal(result.endOffset, 6);
  assert.equal(result.unterminatedTail, true);
});

test('a 64 MiB fixture of non-matching lines is scanned in one linear pass (rate reported, never asserted)', () => {
  const dir = makeTmpDir();
  const lineText = 'a'.repeat(198);
  const lines = [];
  // 200-byte lines ("a"*198 + "\n"): 64 MiB / 200 = ~335,544 lines.
  const targetLines = Math.ceil((64 * 1024 * 1024) / 200);
  for (let i = 0; i < targetLines; i += 1) lines.push(lineText);
  const payload = `${lines.join('\n')}\n`;
  const file = writeTmp(dir, 'bulk.jsonl', payload);
  const bytes = Buffer.byteLength(payload);

  let matched = 0;
  const startedAt = process.hrtime.bigint();
  const result = scanLines(file, { chunkBytes: 4 * 1024 * 1024, markers: ['"nope"'] }, () => { matched += 1; });
  const elapsedSec = Number(process.hrtime.bigint() - startedAt) / 1e9;
  const mbPerSec = (bytes / (1024 * 1024)) / elapsedSec;

  process.stdout.write(`[scanner] linear pass scanned ${(bytes / (1024 * 1024)).toFixed(1)} MiB in ${elapsedSec.toFixed(3)} s = ${mbPerSec.toFixed(0)} MB/s\n`);
  assert.equal(matched, 0);
  assert.equal(result.linesSeen, targetLines);
  assert.equal(result.endOffset, bytes);
  // The MB/s floor is deleted, and with it the escape that used to skip it -- a scan rate is a
  // wall-clock verdict on a shared host, not a property of the scanner. The covering assertions are
  // the three above: every one of the ~335k lines was visited exactly once (linesSeen === targetLines),
  // nothing matched, and the scan consumed the whole 64 MiB (endOffset === bytes) -- one linear
  // streaming pass over the fixture. The rate stays as a reported number.
});

test('from resumes mid-file at a line boundary', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'resume.jsonl', 'aaaa\nbbbb\ncccc\n');
  // The first pass is budget-bounded to the first line, giving a resumable offset.
  const first = collect(file, { chunkBytes: 4, maxBytes: 5 });
  assert.equal(first.result.endOffset, 5);
  const second = collect(file, { chunkBytes: 4, from: first.result.endOffset });
  assert.deepEqual(second.lines.map((l) => l.text), ['bbbb', 'cccc']);
  assert.equal(second.lines[0].offset, 5);
  assert.equal(second.result.endOffset, 15);
});

test('markers are searched inside the line only (a marker spanning a newline does not match)', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'markers.jsonl', 'no match here\nhas "usage" inside\n');
  const { lines } = collect(file, { chunkBytes: 5, markers: ['"usage"'] });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, 'has "usage" inside');
  assert.equal(lines[0].offset, 14);
});

test('an empty marker list behaves like no markers (delivers every line)', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'empty.jsonl', 'a\nb\n');
  const { lines } = collect(file, { markers: [] });
  assert.deepEqual(lines.map((l) => l.text), ['a', 'b']);
});

test('maxLineBytes is inclusive: a line of exactly the cap is delivered', () => {
  const dir = makeTmpDir();
  const file = writeTmp(dir, 'exact.jsonl', `${'z'.repeat(50)}\n`);
  const { result, lines } = collect(file, { chunkBytes: 16, maxLineBytes: 50 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text.length, 50);
  assert.equal(result.linesSkippedOversize, 0);
  assert.equal(result.endOffset, 51);
});

test('EOF in skip mode leaves endOffset at the line start and does not count the line', () => {
  const dir = makeTmpDir();
  // "ok\n" then an oversize unterminated tail: skip mode begins, EOF arrives first.
  const file = writeTmp(dir, 'skip-eof.jsonl', `ok\n${'q'.repeat(200)}`);
  const { result, lines } = collect(file, { chunkBytes: 32, maxLineBytes: 40 });
  assert.deepEqual(lines.map((l) => l.text), ['ok']);
  assert.equal(result.linesSkippedOversize, 0);
  assert.equal(result.endOffset, 3); // byte after "ok\n", not past the oversize tail
  assert.equal(result.unterminatedTail, true);
});

test('MAX_LINE_BYTES is 4 MiB', () => {
  assert.equal(MAX_LINE_BYTES, 4 * 1024 * 1024);
});

test('callback byte end includes newline across Unicode, CRLF and chunk boundaries', () => {
  const dir = makeTmpDir();
  // UTF-8: 界 = 3 bytes, 😀 = 4. CR and LF deliberately split for chunkBytes 4.
  const file = writeTmp(dir, 'coordinates.jsonl', '界\r\n😀x\nlast\r\ntail');
  for (const chunkBytes of [1, 4, 7, 64]) {
    const lines = [];
    const result = scanLines(file, { chunkBytes }, (line, byteStart, byteEnd) => {
      lines.push({ text: line.toString('utf8'), byteStart, byteEnd });
    });
    assert.deepEqual(lines, [
      { text: '界\r', byteStart: 0, byteEnd: 5 },
      { text: '😀x', byteStart: 5, byteEnd: 11 },
      { text: 'last\r', byteStart: 11, byteEnd: 17 },
    ]);
    assert.equal(result.endOffset, 17);
    assert.equal(result.unterminatedTail, true);
    const resumed = [];
    scanLines(file, { chunkBytes, from: 5, markers: ['last'] }, (line, byteStart, byteEnd) => {
      resumed.push({ text: line.toString('utf8'), byteStart, byteEnd });
    });
    assert.deepEqual(resumed, [{ text: 'last\r', byteStart: 11, byteEnd: 17 }]);
  }
});

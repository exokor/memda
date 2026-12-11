'use strict';

// CTM heap OOM fix: the Claude transcript scan in lib/session-token-usage.js now reads the span
// [offset, size) in bounded chunks instead of ONE utf8 string. These tests pin the two properties
// that fix relies on: (1) a chunked scan produces exactly the same summary as a single-shot one and
// is append-stable, and (2) the scan never materialises a range larger than the chunk size.
//
// Fixtures are visibly synthetic (Examplecorp / example.com placeholders, per CLAUDE.md "no real-life
// examples"); no real transcript, session or captured content is used.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const ctmRoot = path.join(__dirname, '..');
const transcriptSource = require('../lib/transcript-source');
const { computeSessionTokenUsage, _resetCacheForTests } = require('../lib/session-token-usage');

const CHUNK_ENV = 'CTM_CLAUDE_SCAN_CHUNK_BYTES';
const MODEL = 'claude-sonnet-4-6';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One assistant record carrying message.usage (the only shape scanChunk counts) plus multibyte text.
function assistant(id, input, output, cacheRead, cacheCreate, text) {
  return JSON.stringify({
    type: 'assistant',
    message: {
      id,
      role: 'assistant',
      model: MODEL,
      content: [{ type: 'text', text }],
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreate,
      },
    },
  });
}

// assistant records with usage, a manual compact_boundary, multibyte (emoji/CJK) content, and a
// stray non-assistant record that must NOT be counted.
function transcriptLines() {
  return [
    assistant('msg-1', 100, 50, 1000, 200, '🙂 example text'),
    assistant('msg-2', 10, 5, 0, 0, '例文テキスト — Exampleville'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '🙂🙂 example.com' }] } }),
    assistant('msg-3', 20, 7, 3, 1, '✓ done'),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 5000, postTokens: 77 } }),
  ];
}

// Run `fn` with CTM_CLAUDE_SCAN_CHUNK_BYTES set (the lib reads it through lib/env-flags.js live).
function withChunk(bytes, fn) {
  const prior = process.env[CHUNK_ENV];
  process.env[CHUNK_ENV] = String(bytes);
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env[CHUNK_ENV];
    else process.env[CHUNK_ENV] = prior;
  }
}

function scan(jsonlPath) {
  return computeSessionTokenUsage({ provider: 'claude', jsonlPath, model: MODEL });
}

test('chunked Claude scan equals a single-shot scan for tiny and huge chunk sizes', (t) => {
  const dir = tmpDir(t, 'ctm-chunk-eq-');
  const lines = transcriptLines();

  const fixtures = [
    ['trailing-newline.jsonl', lines.join('\n') + '\n'],
    // The last record ends without a newline: the eofDigest tail path must agree too.
    ['no-trailing-newline.jsonl', lines.join('\n')],
  ];

  for (const [name, content] of fixtures) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, content, 'utf8');

    _resetCacheForTests();
    const tiny = withChunk(64, () => scan(p));
    _resetCacheForTests();
    const huge = withChunk(1 << 30, () => scan(p));

    assert.ok(tiny && huge, `${name}: both scans produce a summary`);
    assert.deepEqual(tiny, huge, `${name}: 64-byte chunks and one 1 GiB chunk agree exactly`);

    // Guards against a vacuous all-equal compare: the fixture really is counted.
    assert.equal(tiny.breakdown.input, 130, `${name}: input summed`);
    assert.equal(tiny.breakdown.output, 62, `${name}: output summed`);
    assert.equal(tiny.breakdown.cacheRead, 1003, `${name}: cacheRead summed`);
    assert.equal(tiny.breakdown.cacheCreate, 201, `${name}: cacheCreate summed`);
    assert.equal(tiny.total, 393, `${name}: total = input + cacheCreate + output`);
    assert.equal(tiny.ctx, 77, `${name}: the manual compact boundary's postTokens owns current context`);
  }
});

test('chunked Claude scan is append-stable: an incremental rescan equals a cold full scan', (t) => {
  const dir = tmpDir(t, 'ctm-chunk-append-');
  const p = path.join(dir, 'grow.jsonl');
  fs.writeFileSync(p, transcriptLines().join('\n') + '\n', 'utf8');

  const got = withChunk(48, () => {
    _resetCacheForTests();
    const cold = scan(p);
    fs.appendFileSync(p, assistant('msg-4', 7, 3, 11, 1, '🙂 appended turn') + '\n');
    const incremental = scan(p);
    _resetCacheForTests();
    const coldFull = scan(p);
    return { cold, incremental, coldFull };
  });

  assert.ok(got.cold && got.incremental);
  assert.deepEqual(got.incremental, got.coldFull, 'append + rescan matches a cold full scan');
  assert.equal(got.incremental.total, got.cold.total + 7 + 1 + 3, 'only the appended turn is added');
});

test('chunked Claude scan keeps the EOF-without-newline checkpoint semantics', (t) => {
  const dir = tmpDir(t, 'ctm-chunk-eof-');
  const lines = transcriptLines();

  // (a) The final line is a PARTIAL record (invalid JSON until completed): completing it must count
  //     the record exactly once, and the checkpoint must not advance past the last newline.
  const partialPath = path.join(dir, 'partial.jsonl');
  const lastRecord = assistant('msg-x', 500, 900, 40, 2, '🙂 a final record long enough to straddle a chunk boundary');
  const half = Math.floor(lastRecord.length / 2);
  fs.writeFileSync(partialPath, lines.join('\n') + '\n' + lastRecord.slice(0, half), 'utf8');

  withChunk(64, () => {
    _resetCacheForTests();
    scan(partialPath); // the partial tail is not valid JSON yet; contributes nothing
    fs.appendFileSync(partialPath, lastRecord.slice(half) + '\n');
    const completed = scan(partialPath);
    _resetCacheForTests();
    const cold = scan(partialPath);
    assert.deepEqual(completed, cold, 'completing the partial record does not double-count it');
    assert.equal(completed.total, 393 + 500 + 2 + 900, 'the completed record is counted once');
  });

  // (b) The final line is a COMPLETE record with no trailing newline: the eofDigest suppression must
  //     keep it from being counted twice once the terminating newline is appended.
  const eofPath = path.join(dir, 'complete-no-newline.jsonl');
  fs.writeFileSync(eofPath, lines.join('\n') + '\n' + assistant('msg-eof', 40, 8, 5, 1, '🙂'), 'utf8');

  withChunk(32, () => {
    _resetCacheForTests();
    const before = scan(eofPath);
    assert.equal(before.total, 393 + 40 + 1 + 8, 'the un-terminated EOF record is counted once');
    fs.appendFileSync(eofPath, '\n');
    const after = scan(eofPath);
    assert.deepEqual(after, before, 'adding the terminating newline does not replay the EOF record');
  });
});

test('chunked Claude scan reads the transcript in bounded ranges, never the whole file at once', (t) => {
  const dir = tmpDir(t, 'ctm-chunk-bound-');
  const p = path.join(dir, 'bound.jsonl');
  const chunk = 256;
  const lines = [];
  for (let i = 0; i < 1500; i += 1) lines.push(assistant(`msg-${i}`, 1, 1, 1, 1, `示例 line ${i} 🙂`));
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');

  const size = fs.statSync(p).size;
  assert.ok(size > 64 * chunk, `fixture (${size} B) is large enough to require many chunks`);

  const realRead = transcriptSource.readTranscriptRangeSync;
  const readLens = [];
  transcriptSource.readTranscriptRangeSync = (file, start, end, opts) => {
    readLens.push(end - start);
    return realRead(file, start, end, opts);
  };
  let summary;
  try {
    _resetCacheForTests();
    summary = withChunk(chunk, () => scan(p));
  } finally {
    transcriptSource.readTranscriptRangeSync = realRead;
  }

  assert.ok(summary && summary.total > 0, 'the bounded scan still produced a summary');
  assert.ok(readLens.length > 1, `the scan used more than one bounded read (${readLens.length})`);
  assert.ok(Math.max(...readLens) <= chunk, `every read is <= ${chunk} B (max ${Math.max(...readLens)} B)`);
  assert.equal(readLens.reduce((a, b) => a + b, 0), size, 'the reads cover exactly the file, once');
});

test('chunked Claude scan completes under a 48 MB worker heap cap (the old single-shot read OOMs)', async (t) => {
  const dir = tmpDir(t, 'ctm-chunk-oom-');
  const p = path.join(dir, 'large.jsonl');
  // 64 MiB transcript: the pre-fix scan turns the whole span into ONE ~64 MiB string, which cannot
  // fit a 48 MB old-generation cap; the chunked scan stays O(chunk). The cap is enforced with a
  // worker_threads resourceLimit (no child process, so this file stays in the unit tier). Verified:
  // the pre-fix lib does not finish under this cap (V8 reports a heap-limit failure / the worker
  // exits non-zero), the chunked lib completes.
  writeLargeTranscript(p, 64 * 1024 * 1024);

  const res = await runScanInWorker(p, { maxOldGenerationSizeMb: 48 });
  assert.equal(res.ok, true, `worker did not complete: ${res.err || JSON.stringify(res)}`);
  assert.ok(res.total > 0, 'the chunked scan completed under a 48 MB worker heap');
});

// ---------------------------------------------------------------------------------------------
// Helpers for the heap-cap test.
// ---------------------------------------------------------------------------------------------

// Runs the REAL computeSessionTokenUsage on a synthetic transcript inside a worker whose old
// generation is capped, and reports what happened (never a child process -> stays out of e2e tier).
const WORKER_SRC = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
try {
  const tokenUsage = require(workerData.lib);
  const s = tokenUsage.computeSessionTokenUsage({ provider: 'claude', jsonlPath: workerData.file, model: 'claude-sonnet-4-6' });
  if (!s || !Number.isFinite(s.total)) parentPort.postMessage({ ok: false, err: 'no summary computed' });
  else parentPort.postMessage({ ok: true, total: s.total, rss: process.memoryUsage().rss });
} catch (e) {
  parentPort.postMessage({ ok: false, err: String(e && e.message) });
}
`;

function runScanInWorker(file, resourceLimits) {
  return new Promise((resolve) => {
    const w = new Worker(WORKER_SRC, {
      eval: true,
      workerData: { lib: path.join(ctmRoot, 'lib/session-token-usage.js'), file },
      resourceLimits,
    });
    let done = false;
    w.on('message', (m) => { done = true; resolve(m); w.terminate(); });
    w.on('error', (e) => {
      done = true;
      resolve({ ok: false, err: `${(e && e.code) || 'ERR'} : ${e && e.message}` });
    });
    w.on('exit', (code) => { if (!done) resolve({ ok: false, err: `worker exited without a message (code ${code})` }); });
  });
}

function writeLargeTranscript(file, targetBytes) {
  const record = assistant('msg-0', 100, 20, 1000, 50, 'Examplecorp synthetic placeholder text for the bounded-memory fixture');
  const per = Buffer.byteLength(record) + 1;
  const perBlock = Math.max(1, Math.floor((1024 * 1024) / per));
  const block = `${record}\n`.repeat(perBlock);
  const blockBytes = Buffer.byteLength(block);
  const fd = fs.openSync(file, 'w');
  try {
    let written = 0;
    while (written < targetBytes) {
      fs.writeSync(fd, block);
      written += blockBytes;
    }
  } finally {
    fs.closeSync(fd);
  }
}

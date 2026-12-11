'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const transcriptCursor = require('../lib/transcript-cursor');

test('transcript cursor computes compact-pair effective file metadata', () => {
  const calls = [];
  const cache = {
    get(filePath, statPath, opts) {
      calls.push({ filePath, statPath, opts });
      return 125;
    },
  };
  const meta = transcriptCursor.effectiveFileMeta('/tmp/s.jsonl', 500, {
    compactBakSizeCache: cache,
    statPath: '/private/tmp/s.jsonl',
    forceBakStat: true,
  });
  assert.deepEqual(meta, { fileSize: 625, compactBakSize: 125 });
  assert.equal(calls[0].opts.force, true);
});

test('effectiveFileMeta forwards offlineOnly only for an explicit true and preserves legacy options', () => {
  const calls = [];
  const cache = { get: (filePath, statPath, options) => { calls.push({ filePath, statPath, options }); return 125; } };
  for (const [offlineOnly, expected] of [
    [undefined, { force: true }], [false, { force: true }], ['true', { force: true }],
    [true, { force: true, offlineOnly: true }],
  ]) {
    assert.deepEqual(transcriptCursor.effectiveFileMeta('virtual://session', 500, {
      statPath: '/fixture/live.jsonl', compactBakSizeCache: cache, forceBakStat: true, offlineOnly,
    }), { fileSize: 625, compactBakSize: 125 });
    assert.deepEqual(calls.at(-1), { filePath: 'virtual://session', statPath: '/fixture/live.jsonl', options: expected });
  }
});

test('effectiveFileMeta offlineOnly never falls back to stat on miss, expiry or force', (t) => {
  const source = require('../lib/transcript-source');
  let clock = 100;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(source, 'statTranscriptSync', () => { assert.fail('offline metadata must never synchronously stat'); });
  const cache = transcriptCursor.createCompactBakSizeCache({ ttlMs: 1000 });
  const meta = (forceBakStat = false) => transcriptCursor.effectiveFileMeta('/fixture/live.jsonl', 500, {
    compactBakSizeCache: cache, offlineOnly: true, forceBakStat,
  });
  assert.deepEqual(meta(), { fileSize: 500, compactBakSize: 0 }, 'unseeded offline metadata remains the existing numeric shape');
  cache.seed(new Map([['/fixture/live.jsonl.bak', { exists: true, size: 125 }]]));
  assert.deepEqual(meta(true), { fileSize: 625, compactBakSize: 125 }, 'force cannot activate synchronous fallback in offline mode');
  clock = 1100;
  assert.deepEqual(meta(), { fileSize: 625, compactBakSize: 125 }, 'offline mode preserves the existing cached fallback after TTL expiry');
  assert.deepEqual(meta(true), { fileSize: 625, compactBakSize: 125 });
});

test('effectiveFileMeta defaults retain legacy synchronous compact backup lookup behavior', (t) => {
  const source = require('../lib/transcript-source');
  const paths = [];
  t.mock.method(source, 'statTranscriptSync', (p) => { paths.push(p); return { exists: true, size: 25 }; });
  const cache = transcriptCursor.createCompactBakSizeCache({ ttlMs: 0 });
  const result = transcriptCursor.effectiveFileMeta('/fixture/live.jsonl', 500, { compactBakSizeCache: cache });
  assert.deepEqual(result, { fileSize: 525, compactBakSize: 25 });
  assert.deepEqual(paths, ['/fixture/live.jsonl.bak']);
});

test('fileIdentity fences an archived transcript by its manifest hash, not an inode', () => {
  const plain = transcriptCursor.fileIdentity('/x.jsonl', { dev: 7, ino: 9, size: 10 });
  assert.equal(plain.dev, 7);
  assert.equal(plain.ino, 9);
  assert.equal(plain.content, undefined);
  const archived = transcriptCursor.fileIdentity('/x.jsonl', { dev: 'content', ino: 'abc:10', size: 10 });
  assert.equal(archived.dev, 0);
  assert.equal(archived.content, 'abc:10');
});

test('transcript cursor computes prefix hash from the first bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cursor-'));
  const file = path.join(dir, 'sample.jsonl');
  fs.writeFileSync(file, 'abcdefg');
  const a = transcriptCursor.prefixHash(file, 4);
  fs.writeFileSync(file, 'abcdXYZ');
  const b = transcriptCursor.prefixHash(file, 4);
  fs.writeFileSync(file, 'wxyzXYZ');
  const c = transcriptCursor.prefixHash(file, 4);
  assert.equal(a, b, 'same prefix keeps identity stable');
  assert.notEqual(a, c, 'changed prefix resets identity');
});

'use strict';

// Scale fix: `<stage>/state.json` must scale to millions of source files. The old writer did
// `JSON.stringify(state, null, 2)` -- one string proportional to the file count, past
// buffer.constants.MAX_STRING_LENGTH (~512 MiB) -- and
// the read side parsed it back whole. These tests pin the line-oriented fix:
//
//   * NO WHOLE-STATE STRING: writing N records hands fs many small writes and never one string near the
//     total size (an fs PROXY measures both the largest single write and the bytes written -- the old
//     writer's single ~total-size write would fail this).
//   * STREAMED READ: a line-oriented state is read one line at a time; the reader never calls
//     `readFileSync` (a proxy counts the calls -- the old reader read the whole file as one string).
//   * ROUND TRIP: a written state reads back identical, and the file is still ONE valid JSON object.
//   * LAST-WINS: a duplicate record key reads back as the last line.
//   * OLD FORMAT: a one-JSON-object state an older migrator wrote still reads.
//   * ATOMIC: a failure mid-write leaves the previous state.json BYTE-IDENTICAL (tmp + fsync + rename).
//
// Safety: fixtures under os.tmpdir() only (asserted before the first write). No real home is touched.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readState, writeState, statePath } = require('../lib/migrate/sync/state');

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sync-state-stream-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const stage = path.join(base, 'stage');
  return { base, stage };
}

// An fs proxy that counts what the writer/reader hand to fs, while forwarding to the real fs.
function countingFs() {
  const counter = { bytes: 0, writes: 0, maxWrite: 0, readFileCalls: 0 };
  const proxy = Object.create(fs);
  proxy.writeSync = (fd, data, ...rest) => {
    const n = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    counter.bytes += n;
    counter.writes += 1;
    if (n > counter.maxWrite) counter.maxWrite = n;
    return fs.writeSync(fd, data, ...rest);
  };
  proxy.readFileSync = (...args) => {
    counter.readFileCalls += 1;
    return fs.readFileSync(...args);
  };
  return { proxy, counter };
}

const recordFor = (i) => ({
  type: 'file',
  mode: 0o644,
  size: i,
  mtimeNs: String(1000000 + i),
  ctimeNs: String(2000000 + i),
  ino: String(3000000 + i),
  link: null,
  entryName: `file-${i}`,
  action: 'copy',
  dstRel: `data/program-lanes/lane-${i}/file-${i}.txt`,
  bytes: i,
  sha256: `sha-${i}`,
  manifest: { rel: `data/program-lanes/lane-${i}/file-${i}.txt`, bytes: i, sha256: `sha-${i}`, mode: 0o644, action: 'copy' },
});

function stateWith(files, extra = {}) {
  return {
    schema: 1,
    baseId: '1-2026-11-29T000000Z',
    runs: 1,
    dbs: { 'data/core.db': { schemaSig: null, baseSnap: 'data/core.db' } },
    files: { schema: 1, srcRoot: '/src/home', stagedRoot: '/stage/target/home', realTargetRoot: '/home/user/.memda', files },
    pinnedCommit: null,
    at: '2026-11-29T00:00:00.000Z',
    ...extra,
  };
}

test('the writer never builds a whole-state string and the reader streams (200k records)', async (t) => {
  const f = fixture(t);
  const N = 200000;

  const files = {};
  for (let i = 0; i < N; i += 1) files[`data/program-lanes/lane-${i}/file-${i}.txt`] = recordFor(i);
  const state = stateWith(files);

  const { proxy: wProxy, counter: w } = countingFs();
  writeState(f.stage, state, wProxy);

  const file = statePath(f.stage);
  const finalSize = fs.statSync(file).size;
  assert.ok(finalSize > 10 * 1024 * 1024, `the fixture state is large: ${finalSize} bytes`);
  // ONE SMALL WRITE PER RECORD: the largest string the writer ever hands fs is one record (a few hundred
  // bytes), never a string near the total. The old `JSON.stringify(state, null, 2)` did exactly one write
  // of ~finalSize, which this bound rejects.
  assert.ok(w.maxWrite < 8192, `the largest single write was ${w.maxWrite} bytes; a whole-state string was built`);
  // LINEAR: it writes the state about once (header + records + tail), not quadratically.
  const ratio = w.bytes / finalSize;
  assert.ok(ratio < 2, `wrote ${w.bytes} byte(s) for a ${finalSize}-byte state (${ratio.toFixed(2)}x): not linear`);

  // STREAMED READ: the reader never reads the whole file as one string.
  const { proxy: rProxy, counter: r } = countingFs();
  const read = readState(f.stage, rProxy);
  assert.equal(r.readFileCalls, 0, 'the reader called readFileSync on a line-oriented state');
  assert.equal(Object.keys(read.files.files).length, N);
  assert.deepEqual(read.files.files['data/program-lanes/lane-0/file-0.txt'], recordFor(0));
  assert.deepEqual(read.files.files[`data/program-lanes/lane-${N - 1}/file-${N - 1}.txt`], recordFor(N - 1));
  // ... and the same object, fields and all, round-trips through the top-level shape.
  assert.equal(read.schema, 1);
  assert.equal(read.baseId, state.baseId);
  assert.equal(read.runs, 1);
  assert.deepEqual(read.dbs, state.dbs);
  assert.equal(read.at, state.at);

  // The file is STILL one, whole, valid JSON object an ordinary `JSON.parse` reader can open.
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.keys(parsed.files.files).length, N);
  assert.deepEqual(parsed.files.files['data/program-lanes/lane-0/file-0.txt'], recordFor(0));
});

test('round trip: a written state reads back deep-equal, and a small one is still one JSON object', async (t) => {
  const f = fixture(t);
  const files = { 'a.txt': recordFor(1), 'data/b.txt': { ...recordFor(2), action: 'transform' } };
  const state = stateWith(files, { finalAt: '2026-11-29T01:00:00.000Z', finalSource: [{ file: 'core.db', rel: 'data/core.db', size: 10, mtimeMs: 20 }] });
  writeState(f.stage, state);
  const read = readState(f.stage);
  assert.deepEqual(read, state);
  // The top-level non-`files` fields and the nested files object survive JSON.parse too.
  const parsed = JSON.parse(fs.readFileSync(statePath(f.stage), 'utf8'));
  assert.deepEqual(parsed, state);
});

test('last-wins: a duplicate record key reads back as the last line', async (t) => {
  const f = fixture(t);
  // A state an interrupted older writer could leave: the same srcRel recorded twice. The reader keeps the
  // LAST record for the key (the same rule the object map had).
  const first = recordFor(1);
  const last = { ...recordFor(1), bytes: 4242, sha256: 'sha-last' };
  writeState(f.stage, stateWith({ 'dup.txt': first }));
  const text = fs.readFileSync(statePath(f.stage), 'utf8');
  const cut = text.lastIndexOf('\n}}}');
  fs.writeFileSync(statePath(f.stage), `${text.slice(0, cut)},\n"dup.txt":${JSON.stringify(last)}${text.slice(cut)}`);
  const read = readState(f.stage);
  assert.equal(Object.keys(read.files.files).length, 1, 'exactly one record per key');
  assert.equal(read.files.files['dup.txt'].bytes, 4242, 'the last record wins');
  assert.equal(read.files.files['dup.txt'].sha256, 'sha-last');
});

test('an old one-JSON-object state.json (pretty-printed) still reads', async (t) => {
  const f = fixture(t);
  const files = { 'a.txt': recordFor(1) };
  const state = stateWith(files);
  fs.mkdirSync(f.stage, { recursive: true });
  // Exactly what the pre-fix writer wrote: one pretty-printed object, no line layout.
  fs.writeFileSync(statePath(f.stage), `${JSON.stringify(state, null, 2)}\n`);
  const read = readState(f.stage);
  assert.deepEqual(read, state);
});

test('a failed write leaves the previous state.json byte-identical', async (t) => {
  const f = fixture(t);
  writeState(f.stage, stateWith({ 'a.txt': recordFor(1) }));
  const file = statePath(f.stage);
  const before = fs.readFileSync(file, 'utf8');

  // A writer that dies part-way through: the 3rd writeSync throws (header, then a couple of records).
  let calls = 0;
  const dying = Object.create(fs);
  dying.writeSync = (fd, data, ...rest) => {
    calls += 1;
    if (calls >= 3) throw new Error('simulated mid-write failure');
    return fs.writeSync(fd, data, ...rest);
  };
  assert.throws(() => writeState(f.stage, stateWith({ 'x.txt': recordFor(9), 'y.txt': recordFor(10) }), dying), /simulated mid-write failure/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a failed write leaves the previous state byte-identical');
});

test('a missing state.json reads as null (run 0)', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.stage, { recursive: true });
  assert.equal(readState(f.stage), null);
});

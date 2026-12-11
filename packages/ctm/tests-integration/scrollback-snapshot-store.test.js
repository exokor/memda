'use strict';

// Tests for the transient per-session scrollback snapshot store
// (lib/scrollback-snapshot-store.js). Correctness = a full-overwrite round-trips
// the blob + identity header, remove deletes, listSessionIds enumerates for orphan
// cleanup, files land in a LOCAL dir (never CTM_DATA_DIR), and bad input is safe.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createScrollbackSnapshotStore } = require('../lib/scrollback-snapshot-store');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sb-snap-'));
}

test('write then read round-trips the blob, identity, and renderer freshness header', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    const ok = store.write('sess-1', {
      data: 'SERIALIZED-BYTES',
      agentSessionId: 'agent-1',
      cols: 120,
      rows: 40,
      fp: 'fp123',
      ts: 1000,
      rendererVersion: 3,
      composedAt: 900,
      viewportData: 'NATIVE-VIEWPORT',
      archiveSeamRow: 5041,
    });
    assert.equal(ok, true);
    const rec = store.read('sess-1');
    assert.equal(rec.data, 'SERIALIZED-BYTES');
    assert.equal(rec.agentSessionId, 'agent-1');
    assert.equal(rec.cols, 120);
    assert.equal(rec.rows, 40);
    assert.equal(rec.fp, 'fp123');
    assert.equal(rec.ts, 1000);
    assert.equal(rec.rendererVersion, 3);
    assert.equal(rec.composedAt, 900);
    assert.equal(rec.viewportData, 'NATIVE-VIEWPORT');
    // The recorded-seam-identity fix: the recorded archive seam row round-trips too --
    // server.js's restore-time hydration probe reads this field to decide by exact index
    // identity instead of guessing from text (see lib/hydration-alignment.js).
    assert.equal(rec.archiveSeamRow, 5041);
    // File physically lives in the requested local dir.
    assert.ok(fs.existsSync(path.join(dir, 'sess-1.scrollback.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The recorded-seam-identity fix: additive field -- absent input defaults to null
// (never undefined, never a silently-dropped key), so a legacy record read back by a
// pre-upgrade reader (or a caller that never set it) fails the hydration probe's
// `Number.isFinite(recordedSeamRow)` check cleanly rather than crashing or coercing.
test('archiveSeamRow is additive: absent input round-trips as null, not undefined or dropped', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    store.write('sess-no-seam', { data: 'X', agentSessionId: 'agent-3' });
    const rec = store.read('sess-no-seam');
    assert.equal(rec.archiveSeamRow, null);
    assert.ok(Object.prototype.hasOwnProperty.call(rec, 'archiveSeamRow'),
      'the field must be present (as null), not simply missing from the JSON');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archiveSeamRow rejects non-finite input, storing null rather than NaN/Infinity', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    store.write('sess-bad-seam', { data: 'X', archiveSeamRow: NaN });
    assert.equal(store.read('sess-bad-seam').archiveSeamRow, null);
    store.write('sess-bad-seam-2', { data: 'X', archiveSeamRow: 'not-a-number' });
    assert.equal(store.read('sess-bad-seam-2').archiveSeamRow, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeAsync round-trips identically to write (off-loop I/O)', async () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    const ok = await store.writeAsync('sess-async', { data: 'ASYNC-BYTES', agentSessionId: 'agent-2', cols: 80, rows: 24, fp: 'fpA', ts: 2000 });
    assert.equal(ok, true);
    const rec = store.read('sess-async');
    assert.equal(rec.data, 'ASYNC-BYTES');
    assert.equal(rec.agentSessionId, 'agent-2');
    assert.equal(rec.cols, 80);
    assert.equal(rec.rows, 24);
    assert.equal(rec.fp, 'fpA');
    assert.equal(rec.ts, 2000);
    assert.ok(fs.existsSync(path.join(dir, 'sess-async.scrollback.json')));
    // No temp leftovers (atomic rename completed).
    assert.deepEqual(fs.readdirSync(dir), ['sess-async.scrollback.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readAsync round-trips without using the synchronous reader', async () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    store.write('sess-read-async', { data: 'ASYNC-READ', agentSessionId: 'agent-a' });
    const original = fs.readFileSync;
    fs.readFileSync = () => { throw new Error('sync reader forbidden'); };
    try {
      const rec = await store.readAsync('sess-read-async');
      assert.equal(rec.data, 'ASYNC-READ');
      assert.equal(rec.agentSessionId, 'agent-a');
    } finally {
      fs.readFileSync = original;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeAsync rejects bad input without throwing (resolves false)', async () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    assert.equal(await store.writeAsync('', { data: 'x' }), false);
    assert.equal(await store.writeAsync('s', null), false);
    assert.equal(await store.writeAsync('s', { data: 123 }), false, 'non-string data rejected');
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing written for invalid input');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('write is a full overwrite (not append)', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    store.write('s', { data: 'first', ts: 1 });
    store.write('s', { data: 'second', ts: 2 });
    const rec = store.read('s');
    assert.equal(rec.data, 'second', 'second write replaces the first, no accumulation');
    // Exactly one file, no temp leftovers.
    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ['s.scrollback.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read returns null for missing / corrupt files', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    assert.equal(store.read('nope'), null);
    fs.writeFileSync(store.pathFor('bad'), '{ not json');
    assert.equal(store.read('bad'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remove deletes the file and is idempotent', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    store.write('s', { data: 'x' });
    store.remove('s');
    assert.equal(store.read('s'), null);
    store.remove('s'); // no throw on already-gone
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listSessionIds enumerates current snapshots (for orphan cleanup)', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    store.write('a', { data: '1' });
    store.write('b', { data: '2' });
    assert.deepEqual(store.listSessionIds().sort(), ['a', 'b']);
    store.remove('a');
    assert.deepEqual(store.listSessionIds(), ['b']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('default dir is $CTM_DATA_DIR/scrollback', () => {
  const prevData = process.env.CTM_DATA_DIR;
  const prevSb = process.env.CTM_SCROLLBACK_DIR;
  try {
    process.env.CTM_DATA_DIR = '/some/ctm/data';
    delete process.env.CTM_SCROLLBACK_DIR;
    const store = createScrollbackSnapshotStore();
    assert.equal(store.snapshotDir(), path.join('/some/ctm/data', 'scrollback'));
  } finally {
    if (prevData === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevData;
    if (prevSb === undefined) delete process.env.CTM_SCROLLBACK_DIR; else process.env.CTM_SCROLLBACK_DIR = prevSb;
  }
});

test('primary and /ctm-dev get DISTINCT dirs via their distinct CTM_DATA_DIRs', () => {
  const prevData = process.env.CTM_DATA_DIR;
  const prevSb = process.env.CTM_SCROLLBACK_DIR;
  try {
    delete process.env.CTM_SCROLLBACK_DIR;
    process.env.CTM_DATA_DIR = '/Users/example-me/Dropbox/work/claude/task-manager';
    const primary = createScrollbackSnapshotStore().snapshotDir();
    process.env.CTM_DATA_DIR = '/tmp/memda-dev-4321';
    const dev = createScrollbackSnapshotStore().snapshotDir();
    assert.notEqual(primary, dev, 'primary and dev must never share a scrollback dir');
    assert.equal(dev, path.join('/tmp/memda-dev-4321', 'scrollback'));
  } finally {
    if (prevData === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevData;
    if (prevSb === undefined) delete process.env.CTM_SCROLLBACK_DIR; else process.env.CTM_SCROLLBACK_DIR = prevSb;
  }
});

test('CTM_SCROLLBACK_DIR override is honored', () => {
  const dir = tmpDir();
  const prev = process.env.CTM_SCROLLBACK_DIR;
  try {
    process.env.CTM_SCROLLBACK_DIR = dir;
    const store = createScrollbackSnapshotStore();
    assert.equal(store.snapshotDir(), dir);
  } finally {
    if (prev === undefined) delete process.env.CTM_SCROLLBACK_DIR; else process.env.CTM_SCROLLBACK_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects bad input without throwing', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    assert.equal(store.write('', { data: 'x' }), false);
    assert.equal(store.write('s', null), false);
    assert.equal(store.write('s', { data: 123 }), false, 'non-string data rejected');
    assert.equal(store.read(''), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('path traversal in session id is neutralized', () => {
  const dir = tmpDir();
  try {
    const store = createScrollbackSnapshotStore({ dir });
    store.write('../escape', { data: 'x' });
    // File stays inside dir (name sanitized), nothing written above it.
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.ok(files[0].startsWith('.._escape') || files[0].includes('escape'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

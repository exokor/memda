'use strict';

// lib/agent-bundle/gc.js — the event-driven sweep of the box store.
//
// Everything here is deterministic by construction: the CLOCK IS INJECTED (`now`) and every "old"
// artifact is aged with fs.utimesSync, so no test sleeps and none depends on wall-clock drift.
// NOW is captured once, at module load, and is never advanced — a file a test just wrote is therefore
// "young" (its mtime is >= NOW) unless the test ages it explicitly.
//
//   A tree kept by a hub pointer, and by a live session record, survives any age; an
//          unreferenced tree past 7 days is removed (read-only 0555/0444 dirs and all); an
//          unreferenced tree one day old is kept; unreferenced blobs past the grace are removed,
//          a young one and a referenced one survive, and the empty blobs/<hh> shard goes with them
//   A session record whose session no longer exists is removed; an existing one is kept; a
//          `sessionExists` that throws keeps the record and REPORTs; a torn record is kept and REPORTed
//   temps  an abandoned trees/.tmp-* and a stale blob temp file past the grace are removed, young
//          ones are kept
//   the legacy path  a kept tree with no manifest copy has its files hashed, so its blobs survive
//   single-flight   two concurrent scheduleCollectGarbage calls share one promise; a later call runs
//
// No process.env is written at module scope and every path is inside a mkdtemp'd root.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/agent-bundle/store');
const gc = require('../lib/agent-bundle/gc');
const { computeTreeHash } = require('../lib/agent-bundle/build');

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SIX_DAYS = 6 * DAY;
const EIGHT_DAYS = 8 * DAY;

let tmpRoot = '';
let dataDir = '';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The same hub-side bundle shape tests/agent-bundle-store.test.js builds (sorted, four keys). */
function makeBundle(files) {
  const entries = [];
  const blobs = new Map();
  for (const file of files) {
    const buffer = Buffer.from(file.content);
    const digest = sha256(buffer);
    entries.push({ path: file.path, mode: 0o444, sha256: digest, size: buffer.length });
    if (!blobs.has(digest)) blobs.set(digest, buffer);
  }
  entries.sort((a, b) => comparePaths(a.path, b.path));
  return { manifest: { schema: 1, entries, items: [], heldBack: [] }, treeHash: computeTreeHash(entries), blobs };
}

async function putBundleBlobs(dir, bundle) {
  for (const [digest, buffer] of bundle.blobs) await store.putBlob(dir, digest, buffer);
}

/** Materialize one real tree through the real store, so what GC walks is what the store writes. */
async function materialize(dir, files, peer) {
  const bundle = makeBundle(files);
  await putBundleBlobs(dir, bundle);
  const result = await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  const hex = bundle.treeHash.replace(/^sha256:/, '');
  return { bundle, result, hex, treeDir: path.join(store.storeRoot(dir), 'trees', hex) };
}

/** Age a path to `ms` before NOW — the injected clock makes this the ONLY source of "old". */
function age(target, ms) {
  const when = new Date(NOW - ms);
  fs.utimesSync(target, when, when);
}

/** A per-test store root under the shared mkdtemp'd root; no test can see another's litter. */
function subDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function blobsDir(dir) {
  return path.join(store.storeRoot(dir), 'blobs');
}

function treesDir(dir) {
  return path.join(store.storeRoot(dir), 'trees');
}

function shardDir(dir, hex) {
  return path.join(blobsDir(dir), hex.slice(0, 2));
}

function collect(dir, options = {}) {
  return gc.collectGarbage(dir, { sessionExists: async () => true, now: () => NOW, ...options });
}

/** Collects REPORTed faults so "kept and REPORTed" is an assertion, not a hope. */
function collectingReport() {
  const errors = [];
  return { errors, report: (error) => errors.push(error) };
}

function chmodWritable(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    /* expected: the path is already gone */
    return;
  }
  if (!stat.isDirectory()) return;
  try {
    fs.chmodSync(target, 0o700);
  } catch {
    /* expected: an already-removed dir needs no chmod */
  }
  for (const name of fs.readdirSync(target)) chmodWritable(path.join(target, name));
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-gc-'));
  dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
});

after(() => {
  chmodWritable(tmpRoot);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

test('a tree a hub still points at is kept however old it is', async () => {
  const dir = subDir('hub-referenced');
  const peer = 'hub-gc-pointer';
  const { hex, treeDir, bundle } = await materialize(dir, [
    { path: 'claude/.claude/skills/alpha/SKILL.md', content: 'alpha' },
  ], peer);
  age(treeDir, 30 * DAY);
  for (const [digest] of bundle.blobs) age(path.join(blobsDir(dir), digest.slice(0, 2), digest), 30 * DAY);

  const result = await collect(dir, { treeMaxAgeMs: 7 * DAY, blobGraceMs: HOUR });
  assert.deepEqual(result.removedTrees, [], 'a referenced tree is never removed');
  assert.equal(result.keptTrees, 1, 'keptTrees counts the surviving tree, not its manifest copy');
  assert.equal(fs.existsSync(treeDir), true, 'the very old tree is still there');
  for (const [digest] of bundle.blobs) {
    assert.equal(fs.existsSync(path.join(blobsDir(dir), digest.slice(0, 2), digest)), true, 'its blob is kept');
  }
  assert.equal(result.removedBlobs, 0);
});

test('a tree referenced only by a live session record is kept', async () => {
  const dir = subDir('session-referenced');
  const hex = 'a'.repeat(64);
  const treeDir = path.join(treesDir(dir), hex);
  fs.mkdirSync(path.join(treeDir, 'plugins', 'x'), { recursive: true });
  fs.writeFileSync(path.join(treeDir, 'plugins', 'x', 'index.js'), 'x\n');
  // No hubs/*.json at all: the session record is the ONLY thing naming this tree.
  await store.recordSessionHub(dir, 'sess-live', 'hub-gc-session', `sha256:${hex}`);
  age(treeDir, 30 * DAY);

  const result = await collect(dir, { treeMaxAgeMs: 7 * DAY });
  assert.deepEqual(result.removedTrees, []);
  assert.equal(fs.existsSync(treeDir), true, 'the session record keeps its tree alive');
});

test('an unreferenced tree past the ceiling is removed — read-only dirs included', async () => {
  const dir = subDir('unreferenced-old');
  const { hex, treeDir } = await materialize(dir, [
    { path: 'claude/.claude/skills/old/SKILL.md', content: 'old' },
    { path: 'plugins/old/index.js', content: 'module.exports = 1;\n' },
  ], 'hub-gc-stale');
  // The hub moved on: with no pointer and no session record, nothing references this tree.
  fs.rmSync(path.join(store.storeRoot(dir), 'hubs'), { recursive: true, force: true });
  assert.equal(fs.statSync(treeDir).mode & 0o777, 0o555, 'the tree really is read-only (0555)');
  age(treeDir, EIGHT_DAYS);

  const result = await collect(dir, { treeMaxAgeMs: 7 * DAY });
  assert.deepEqual(result.removedTrees, [hex]);
  assert.equal(fs.existsSync(treeDir), false, 'the 0555 tree was removed');
  assert.equal(
    fs.existsSync(path.join(treesDir(dir), `${hex}.manifest.json`)),
    false,
    'the manifest copy went with its tree',
  );
  assert.equal(result.keptTrees, 0);
});

test('an unreferenced tree one day old is kept', async () => {
  const dir = subDir('unreferenced-young');
  const { treeDir } = await materialize(dir, [
    { path: 'codex/young/SKILL.md', content: 'young' },
  ], 'hub-gc-young');
  fs.rmSync(path.join(store.storeRoot(dir), 'hubs'), { recursive: true, force: true });
  age(treeDir, DAY);

  const result = await collect(dir, { treeMaxAgeMs: 7 * DAY });
  assert.deepEqual(result.removedTrees, [], 'inside the ceiling, so it stays');
  assert.equal(fs.existsSync(treeDir), true);
  assert.equal(result.keptTrees, 1);
});

test('unreferenced blobs past the grace go; a young one, a referenced one and their shards stay', async () => {
  const dir = subDir('blobs');
  // A real tree, so `refHex` is referenced by a manifest copy the store wrote.
  const referenced = Buffer.from('referenced payload');
  const { bundle } = await materialize(dir, [
    { path: 'claude/.claude/skills/ref/SKILL.md', content: referenced.toString() },
  ], 'hub-gc-blobs');
  assert.ok(bundle.blobs.has(sha256(referenced)), 'the tree carries the referenced blob');

  const oldBuffer = Buffer.from('unreferenced and stale');
  const youngBuffer = Buffer.from('unreferenced but fresh');
  const oldHex = sha256(oldBuffer);
  const youngHex = sha256(youngBuffer);
  await store.putBlob(dir, oldHex, oldBuffer);
  await store.putBlob(dir, youngHex, youngBuffer);
  const refHex = sha256(referenced);
  age(path.join(shardDir(dir, oldHex), oldHex), 2 * HOUR);
  age(path.join(shardDir(dir, refHex), refHex), 2 * HOUR);

  const result = await collect(dir, { blobGraceMs: HOUR });
  assert.equal(result.removedBlobs, 1, 'exactly the stale, unreferenced blob');
  assert.equal(fs.existsSync(path.join(shardDir(dir, oldHex), oldHex)), false, 'the stale orphan is gone');
  assert.equal(
    fs.existsSync(shardDir(dir, oldHex)),
    false,
    'its blobs/<hh> shard was emptied and removed',
  );
  assert.equal(fs.existsSync(path.join(shardDir(dir, youngHex), youngHex)), true, 'the young orphan stays');
  assert.equal(fs.existsSync(path.join(shardDir(dir, refHex), refHex)), true, 'the referenced blob stays');
  assert.equal(fs.existsSync(shardDir(dir, youngHex)), true, 'a shard holding a kept blob stays');
});

test('unreferenced blobs younger than the grace are never touched (a push may be in flight)', async () => {
  const dir = subDir('blob-grace');
  const buffer = Buffer.from('just uploaded');
  const hex = sha256(buffer);
  await store.putBlob(dir, hex, buffer);

  const result = await collect(dir, { blobGraceMs: HOUR });
  assert.equal(result.removedBlobs, 0);
  assert.equal(fs.existsSync(path.join(shardDir(dir, hex), hex)), true);
});

test('a kept tree with no manifest copy is hashed, so its blobs survive (legacy tree)', async () => {
  const dir = subDir('legacy-tree');
  const payload = Buffer.from('legacy tree payload');
  const hex = sha256(payload);
  await store.putBlob(dir, hex, payload);
  age(path.join(shardDir(dir, hex), hex), 2 * HOUR);

  // A tree materialized BEFORE this change: no `trees/<hex>.manifest.json`, content identical to the blob.
  const treeHex = 'b'.repeat(64);
  const treeDir = path.join(treesDir(dir), treeHex);
  fs.mkdirSync(path.join(treeDir, 'claude', '.claude', 'skills', 'legacy'), { recursive: true });
  fs.writeFileSync(path.join(treeDir, 'claude', '.claude', 'skills', 'legacy', 'SKILL.md'), payload);
  const hubsDir = path.join(store.storeRoot(dir), 'hubs');
  fs.mkdirSync(hubsDir, { recursive: true });
  fs.writeFileSync(path.join(hubsDir, 'hub-legacy.json'), JSON.stringify({ treeHash: `sha256:${treeHex}`, at: NOW }));
  assert.equal(fs.existsSync(path.join(treesDir(dir), `${treeHex}.manifest.json`)), false, 'the copy is absent');

  const result = await collect(dir, { blobGraceMs: HOUR });
  assert.equal(result.removedBlobs, 0, 'hashing the legacy tree found the blob reference');
  assert.equal(fs.existsSync(path.join(shardDir(dir, hex), hex)), true, 'the legacy tree blob survives');
});

test('a session record whose session is gone is removed; an existing one is kept', async () => {
  const dir = subDir('sessions');
  await store.recordSessionHub(dir, 'sess-gone', 'hub-gc-sessions', null);
  await store.recordSessionHub(dir, 'sess-live-2', 'hub-gc-sessions', null);

  const result = await collect(dir, { sessionExists: async (id) => id === 'sess-live-2' });
  assert.deepEqual(result.removedSessions, ['sess-gone']);
  const sessionsDir = path.join(store.storeRoot(dir), 'sessions');
  assert.equal(fs.existsSync(path.join(sessionsDir, 'sess-gone.json')), false, 'the dead record is gone');
  assert.equal(fs.existsSync(path.join(sessionsDir, 'sess-live-2.json')), true, 'the live record stays');
});

test('a sessionExists that throws keeps the record and REPORTs (never delete on uncertainty)', async () => {
  const dir = subDir('sessions-throw');
  await store.recordSessionHub(dir, 'sess-boom', 'hub-gc-throw', null);
  const sink = collectingReport();

  const result = await collect(dir, {
    report: sink.report,
    sessionExists: async () => { throw new Error('the session table is unreachable'); },
  });
  assert.deepEqual(result.removedSessions, []);
  assert.equal(
    fs.existsSync(path.join(store.storeRoot(dir), 'sessions', 'sess-boom.json')),
    true,
    'an unanswerable check never deletes',
  );
  assert.equal(sink.errors.length, 1);
  assert.match(String(sink.errors[0].message), /unreachable/);
});

test('a torn session record is kept and REPORTed', async () => {
  const dir = subDir('sessions-torn');
  const sessionsDir = path.join(store.storeRoot(dir), 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, 'sess-torn.json'), '{not json');
  const sink = collectingReport();

  const result = await collect(dir, { report: sink.report, sessionExists: async () => false });
  assert.deepEqual(result.removedSessions, []);
  assert.equal(fs.existsSync(path.join(sessionsDir, 'sess-torn.json')), true, 'a torn record is kept');
  assert.equal(sink.errors.length, 1, 'and REPORTed');
  assert.match(String(sink.errors[0].message), /unusable session record/);
});

/** An OLD tree no pointer and no session record names — the shape a superseded tree has
 *  once the hub has moved on. Materialized by the real store, its hub pointer then removed. */
async function aliasFreeTree(dir, tag) {
  const made = await materialize(dir, [
    { path: `claude/.claude/skills/${tag}/SKILL.md`, content: tag },
  ], `hub-gc-${tag}`);
  fs.rmSync(path.join(store.storeRoot(dir), 'hubs'), { recursive: true, force: true });
  age(made.treeDir, EIGHT_DAYS);
  return made;
}

test('a tree a LIVE process still holds survives the ceiling; a tree nobody names is collected', async () => {
  const dir = subDir('live-held');
  const held = await aliasFreeTree(dir, 'held');
  const orphan = await aliasFreeTree(dir, 'orphan');
  assert.notEqual(held.hex, orphan.hex, 'the two trees are distinct');

  // ONE sweep, so the set is proven to be consulted rather than the sweep being a no-op.
  const result = await collect(dir, { treeMaxAgeMs: 7 * DAY, liveTreeHexes: () => new Set([held.hex]) });
  assert.deepEqual(result.removedTrees, [orphan.hex], 'only the tree no live process names');
  assert.equal(fs.existsSync(held.treeDir), true, 'the tree a live process watches is kept');
  assert.equal(fs.existsSync(path.join(treesDir(dir), `${held.hex}.manifest.json`)), true, 'with its manifest copy');
  assert.equal(fs.existsSync(orphan.treeDir), false, 'an alias-free tree is still collected');
  assert.equal(result.keptTrees, 1);
});

test('an invalid liveTreeHexes entry is ignored — it never acts as a wildcard', async () => {
  const dir = subDir('live-invalid');
  const { hex, treeDir } = await aliasFreeTree(dir, 'invalid');

  // 'unknown' is the unreadable-process sentinel; the rest are malformed in a different way each.
  // Every one of them must normalise to "no reference here", so the tree is still collected.
  const result = await collect(dir, {
    treeMaxAgeMs: 7 * DAY,
    liveTreeHexes: () => ['unknown', null, undefined, '', 'not-a-hex', `sha256:${'z'.repeat(64)}`, `SHA256:${hex}`, 42],
  });
  assert.deepEqual(result.removedTrees, [hex], 'no invalid entry kept the tree');
  assert.equal(fs.existsSync(treeDir), false, 'an unusable reference is not a wildcard');
});

test('an invalid entry beside a VALID one does not disturb the valid reference', async () => {
  const dir = subDir('live-mixed');
  const { hex, treeDir } = await aliasFreeTree(dir, 'mixed');

  const result = await collect(dir, {
    treeMaxAgeMs: 7 * DAY,
    liveTreeHexes: () => ['unknown', '', hex, null],
  });
  assert.deepEqual(result.removedTrees, [], 'the valid hex still keeps its tree');
  assert.equal(fs.existsSync(treeDir), true);
});

test('scheduleCollectGarbage hands liveTreeHexes through to the sweep', async () => {
  const dir = subDir('live-scheduled');
  const { hex, treeDir } = await aliasFreeTree(dir, 'scheduled');

  gc._resetGcForTests();
  try {
    const result = await gc.scheduleCollectGarbage(dir, {
      sessionExists: async () => true, now: () => NOW, treeMaxAgeMs: 7 * DAY, liveTreeHexes: () => [hex],
    });
    assert.deepEqual(result.removedTrees, [], 'the scheduler forwarded the live set');
    assert.equal(fs.existsSync(treeDir), true, 'so the held tree survives the scheduled sweep');
  } finally {
    gc._resetGcForTests();
  }
});

test('temps: an abandoned .tmp tree and a stale blob temp file past the grace are removed, young ones kept', async () => {
  const dir = subDir('temps');
  const staleTree = path.join(treesDir(dir), `.tmp-${'c'.repeat(64)}-deadbeef`);
  const youngTree = path.join(treesDir(dir), `.tmp-${'d'.repeat(64)}-cafebabe`);
  fs.mkdirSync(staleTree, { recursive: true });
  fs.writeFileSync(path.join(staleTree, 'partial'), 'half a tree\n');
  fs.mkdirSync(youngTree, { recursive: true });

  const staleBlobHex = 'e'.repeat(64);
  const youngBlobHex = 'f'.repeat(64);
  fs.mkdirSync(shardDir(dir, staleBlobHex), { recursive: true });
  const staleBlobTmp = path.join(shardDir(dir, staleBlobHex), `.${staleBlobHex}.tmp-1234-abcd`);
  const youngBlobTmp = path.join(shardDir(dir, youngBlobHex), `.${youngBlobHex}.tmp-1234-beef`);
  fs.mkdirSync(shardDir(dir, youngBlobHex), { recursive: true });
  fs.writeFileSync(staleBlobTmp, 'partial');
  fs.writeFileSync(youngBlobTmp, 'partial');
  age(staleTree, 2 * HOUR);
  age(staleBlobTmp, 2 * HOUR);

  const result = await collect(dir, { tempGraceMs: HOUR });
  assert.equal(result.removedTemps, 2, 'the stale temp tree and the stale blob temp');
  assert.equal(fs.existsSync(staleTree), false, 'the abandoned materialization is swept');
  assert.equal(fs.existsSync(staleBlobTmp), false, 'the abandoned blob temp is swept');
  assert.equal(fs.existsSync(youngTree), true, 'a young temp tree may be in use');
  assert.equal(fs.existsSync(youngBlobTmp), true, 'a young blob temp may be in use');
});

test('single-flight: concurrent calls share one promise, and a later call runs again', async () => {
  const dir = subDir('single-flight');
  const staleTree = path.join(treesDir(dir), `.tmp-${'1'.repeat(64)}-aaaa`);
  fs.mkdirSync(staleTree, { recursive: true });
  age(staleTree, 2 * HOUR);

  gc._resetGcForTests();
  const options = { sessionExists: async () => true, now: () => NOW, tempGraceMs: HOUR };
  const first = gc.scheduleCollectGarbage(dir, options);
  const second = gc.scheduleCollectGarbage(dir, options);
  assert.equal(first, second, 'a call during a run gets THAT run promise');
  const firstResult = await first;
  assert.equal(firstResult.removedTemps, 1);

  // A trigger after the run settled starts a NEW run: fresh stale litter is swept by it.
  const anotherStale = path.join(treesDir(dir), `.tmp-${'2'.repeat(64)}-bbbb`);
  fs.mkdirSync(anotherStale, { recursive: true });
  age(anotherStale, 2 * HOUR);
  const third = gc.scheduleCollectGarbage(dir, options);
  assert.notEqual(third, first, 'a later call is a new run');
  const thirdResult = await third;
  assert.equal(thirdResult.removedTemps, 1, 'the second run did its own work');
  assert.equal(fs.existsSync(anotherStale), false);
  gc._resetGcForTests();
});

test('a data dir with no store at all is a clean no-op', async () => {
  const dir = subDir('empty');
  const sink = collectingReport();
  const result = await collect(dir, { report: sink.report });
  assert.deepEqual(result, {
    removedTrees: [],
    removedBlobs: 0,
    removedSessions: [],
    removedTemps: 0,
    keptTrees: 0,
  });
  assert.deepEqual(sink.errors, [], 'nothing to report');
});

test('scheduleCollectGarbage never rejects, even when the sweep itself fails', async () => {
  gc._resetGcForTests();
  const sink = collectingReport();
  const dir = subDir('broken');
  const root = store.storeRoot(dir);
  fs.mkdirSync(root, { recursive: true });
  fs.chmodSync(root, 0o000); // an unreadable store root: every readdir below it is EACCES
  try {
    const result = await gc.scheduleCollectGarbage(dir, { sessionExists: async () => true, report: sink.report });
    assert.deepEqual(result.removedTrees, [], 'a failed sweep resolves to an empty result');
    assert.equal(sink.errors.length, 1, 'and REPORTs why');
  } finally {
    fs.chmodSync(root, 0o700);
  }
  gc._resetGcForTests();
});

'use strict';

// Unit owner for tools/impact-cache-prune.js (cache-directory prune policy). Every case works in
// its OWN fs.mkdtempSync directory under os.tmpdir() and removes it in t.after, so no test here ever
// touches the real cache directory (the defect this policy fixes was a build statSync-ing
// os.tmpdir() itself).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  pruneStaleImpactCaches,
  IMPACT_CACHE_MAX_FILES,
  PRUNE_INTERVAL_MS,
  PRUNE_STAMP_NAME,
} = require('../tools/impact-cache-prune.js');
// The wrapper the graph's default write reaches (tools/test-impact-graph-cache.js#pruneImpactCacheCapacity):
// it owns the "is this directory actually ours?" refusal in front of this policy.
const { pruneImpactCacheCapacity } = require('../tools/test-impact-graph-cache.js');

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function ownedDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-cache-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A name the policy's RE matches: 16 lowercase hex characters.
function cacheName(seed) {
  return `ctm-memda-impact-graph-${seed.toString(16).padStart(16, '0')}.json`;
}

// The OTHER family in the same directory: tools/test-plan.js's per-base-tree base graph, a 20-hex key.
function baseCacheName(seed) {
  return `ctm-memda-impact-base-${seed.toString(16).padStart(20, '0')}.json`;
}

// `ageMs` is how long before `now` the file's mtime sits (negative = future mtime, used by the
// cap's fresh-victim case to force a tie that sorts before `now`).
function writeAged(dir, name, { ageMs = 0, now = Date.now(), content = '{}' } = {}) {
  const full = path.join(dir, name);
  fs.writeFileSync(full, content);
  const at = (now - ageMs) / 1000;
  fs.utimesSync(full, at, at);
  return full;
}

function writeCache(dir, name, options) {
  return writeAged(dir, name, options);
}

function writeStamp(dir, { ageMs = 0, now = Date.now() } = {}) {
  return writeAged(dir, PRUNE_STAMP_NAME, { ageMs, now, content: '' });
}

function entriesOf(dir) {
  return fs.readdirSync(dir).filter((name) => name !== PRUNE_STAMP_NAME);
}

test('throttle: a fresh stamp skips the scan, so an 8-day-old file survives', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const expired = writeCache(dir, cacheName(1), { ageMs: 8 * DAY_MS, now });
  writeStamp(dir, { now });
  assert.deepEqual(pruneStaleImpactCaches(dir, { now }), { ran: false, scanned: 0, removed: 0 });
  assert.equal(fs.existsSync(expired), true, 'the scan never ran, so the expired file is untouched');
});

test('throttle: a stamp older than the interval runs the prune and is refreshed', (t) => {
  const dir = ownedDir(t);
  const now = 1_790_000_000_000; // an injected clock on a whole second: utimesSync then stores it exactly
  const expired = writeCache(dir, cacheName(2), { ageMs: 8 * DAY_MS, now });
  const kept = writeCache(dir, cacheName(3), { ageMs: DAY_MS, now });
  const stamp = writeStamp(dir, { ageMs: PRUNE_INTERVAL_MS + 1000, now });
  const result = pruneStaleImpactCaches(dir, { now });
  assert.equal(result.ran, true);
  assert.equal(result.scanned, 2);
  assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.existsSync(kept), true);
  assert.equal(fs.statSync(stamp).mtimeMs, now, 'the stamp was touched at `now`');
});

test('a missing stamp runs the prune and creates the stamp', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const expired = writeCache(dir, cacheName(4), { ageMs: 8 * DAY_MS, now });
  assert.equal(fs.existsSync(path.join(dir, PRUNE_STAMP_NAME)), false);
  const result = pruneStaleImpactCaches(dir, { now });
  assert.equal(result.ran, true);
  assert.equal(result.scanned, 1);
  assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.existsSync(path.join(dir, PRUNE_STAMP_NAME)), true);
});

test('age: only matching files older than the max age are removed', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const expired = writeCache(dir, cacheName(5), { ageMs: 8 * DAY_MS, now });
  const kept = writeCache(dir, cacheName(6), { ageMs: DAY_MS, now });
 // Never matching: neither name has the 16-hex-character cache key, so neither is even statted.
  const foreign = [
    writeAged(dir, 'impact-graph-cache-1.json', { ageMs: 30 * DAY_MS, now }),
    writeAged(dir, 'ctm-memda-impact-graph-xyz.json', { ageMs: 30 * DAY_MS, now }),
    writeAged(dir, 'ctm-memda-impact-graph-0123456789abcde.json', { ageMs: 30 * DAY_MS, now }),
    writeAged(dir, 'ctm-memda-impact-graph-0123456789abcdef.JSON', { ageMs: 30 * DAY_MS, now }),
  ];
  const result = pruneStaleImpactCaches(dir, { now });
  assert.equal(result.scanned, 2, 'only the two matching files are statted');
  assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.existsSync(kept), true);
  for (const full of foreign) assert.equal(fs.existsSync(full), true, `${path.basename(full)} is untouched`);
});

test('age: BOTH cache families are matched -- an 8-day-old base cache goes, a fresh one stays', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const expiredBase = writeCache(dir, baseCacheName(1), { ageMs: 8 * DAY_MS, now });
  const keptBase = writeCache(dir, baseCacheName(2), { ageMs: DAY_MS, now });
  const expiredGraph = writeCache(dir, cacheName(8), { ageMs: 8 * DAY_MS, now });
  const keptGraph = writeCache(dir, cacheName(9), { ageMs: DAY_MS, now });
 // Neither base name has the 20-hex key, so neither is even statted (the family is not "any base name").
  const foreign = [
    writeAged(dir, 'ctm-memda-impact-base-0123456789abcdef012.json', { ageMs: 30 * DAY_MS, now }),
    writeAged(dir, 'ctm-memda-impact-base-0123456789abcdef01234.json', { ageMs: 30 * DAY_MS, now }),
  ];
  const result = pruneStaleImpactCaches(dir, { now });
  assert.equal(result.ran, true);
  assert.equal(result.scanned, 4, 'both families are statted, and only the two matching members of each');
  assert.equal(result.removed, 2);
  assert.equal(fs.existsSync(expiredBase), false, 'the expired base cache is removed');
  assert.equal(fs.existsSync(expiredGraph), false, 'the expired graph cache is removed');
  assert.equal(fs.existsSync(keptBase), true, 'the fresh base cache is kept');
  assert.equal(fs.existsSync(keptGraph), true, 'the fresh graph cache is kept');
  for (const full of foreign) assert.equal(fs.existsSync(full), true, `${path.basename(full)} is untouched`);
});

test('cap: only the oldest files above the maximum are removed', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const names = [];
  for (let i = 0; i < 300; i += 1) {
 // i=0 is 1 minute old (the newest), i=299 is 300 minutes old (the oldest).
    const name = cacheName(1000 + i);
    writeCache(dir, name, { ageMs: (i + 1) * MIN_MS, now });
    names.push(name);
  }
  const result = pruneStaleImpactCaches(dir, { now });
  assert.equal(result.ran, true);
  assert.equal(result.scanned, 300);
  assert.equal(result.removed, 300 - IMPACT_CACHE_MAX_FILES);
  assert.equal(entriesOf(dir).length, IMPACT_CACHE_MAX_FILES);
  for (const [i, name] of names.entries()) {
    assert.equal(fs.existsSync(path.join(dir, name)), i < IMPACT_CACHE_MAX_FILES, `age ${i + 1} min`);
  }
});

test('cap: a file whose mtime is within the last minute is never a victim, so the cap cannot be reached', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
 // A full tie across the directory, written moments ago: the cap wants 44 removals and the
 // just-written guard refuses every one of them, so the directory is left alone.
  for (let i = 0; i < 300; i += 1) writeCache(dir, cacheName(2000 + i), { ageMs: 0, now });
  const result = pruneStaleImpactCaches(dir, { now });
  assert.equal(result.ran, true);
  assert.equal(result.scanned, 300);
  assert.equal(result.removed, 0, 'a fresh file is never a victim, not even to reach the cap');
  assert.equal(entriesOf(dir).length, 300);
});

test('cap: five files written at `now` survive while the older excess is removed', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const fresh = [];
  for (let i = 0; i < 5; i += 1) fresh.push(writeCache(dir, cacheName(4000 + i), { ageMs: 0, now }));
  for (let i = 0; i < 295; i += 1) writeCache(dir, cacheName(5000 + i), { ageMs: 10 * MIN_MS, now });
  const result = pruneStaleImpactCaches(dir, { now });
  assert.equal(result.ran, true);
  assert.equal(result.removed, 300 - IMPACT_CACHE_MAX_FILES);
  assert.equal(entriesOf(dir).length, IMPACT_CACHE_MAX_FILES);
  for (const full of fresh) assert.equal(fs.existsSync(full), true, `${path.basename(full)} is never a victim`);
});

test('force: a fresh stamp is ignored', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const expired = writeCache(dir, cacheName(7), { ageMs: 8 * DAY_MS, now });
  writeStamp(dir, { now });
  assert.equal(pruneStaleImpactCaches(dir, { now }).ran, false);
  assert.equal(fs.existsSync(expired), true);
  const forced = pruneStaleImpactCaches(dir, { now, force: true });
  assert.equal(forced.ran, true);
  assert.equal(forced.removed, 1);
  assert.equal(fs.existsSync(expired), false);
});

test('meta: a throttled build stats exactly one path (the stamp), never the cache files', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  for (let i = 0; i < 1000; i += 1) writeCache(dir, cacheName(100000 + i), { ageMs: 0, now });
  writeStamp(dir, { now });
  const realStatSync = fs.statSync;
  let stats = 0;
  fs.statSync = (...args) => { stats += 1; return realStatSync(...args); };
  let result;
  try {
    result = pruneStaleImpactCaches(dir, { now });
  } finally {
    fs.statSync = realStatSync;
  }
  assert.deepEqual(result, { ran: false, scanned: 0, removed: 0 });
  assert.equal(stats, 1, 'exactly one statSync in the steady state: the prune stamp');
});

// The graph module keeps the dedicated-directory guard in front of the policy (pruneStaleImpactCaches
// is not exported, so the guard is reached the way a caller reaches it: a build with an explicit
// cachePath). A caller cachePath in its own directory must cost ZERO statSync calls there.
test('guard: a build whose cachePath is NOT impactCacheDir() never stats that directory', (t) => {
  const cacheDir = ownedDir(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-cache-prune-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
 // Expired, matching name, sitting right beside this build's own cache file: a walk of cacheDir
 // would remove it on sight.
  const planted = writeCache(cacheDir, cacheName(777), { ageMs: 8 * DAY_MS, now });
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'tiny.js'), "'use strict';\nmodule.exports = 1;\n");

  const graph = require('../tools/test-impact-graph.js');
 // If these ever coincided the case would prove nothing about the guard.
  assert.notEqual(path.resolve(cacheDir), path.resolve(graph.impactCacheDir()));

  const realStatSync = fs.statSync;
  let statsInCacheDir = 0;
  fs.statSync = (target, ...rest) => {
    if (typeof target === 'string' && target.startsWith(`${cacheDir}${path.sep}`)) statsInCacheDir += 1;
    return realStatSync(target, ...rest);
  };
  try {
    graph.loadOrBuildGraph(root, { roots: ['lib'], cachePath: path.join(cacheDir, cacheName(778)) });
  } finally {
    fs.statSync = realStatSync;
  }
  assert.equal(statsInCacheDir, 0, 'the guard returns before any statSync of the foreign directory');
  assert.equal(fs.existsSync(planted), true, 'the planted 8-day-old cache file survives: the guard skipped the walk');
});

// ---------------------------------------------------------------------------
// The wrapper (pruneImpactCacheCapacity) in front of this policy: the graph's default write calls
// it, so "the directory is actually ours" is decided there -- against the REAL filesystem -- and a
// refusal must cost zero writes: no throttle stamp, no cache file removed, no directory created.
// ---------------------------------------------------------------------------

test('wrapper: a permitted private directory delegates to the policy pass', (t) => {
  const dir = ownedDir(t);
  const now = Date.now();
  const expired = writeCache(dir, cacheName(9001), { ageMs: 8 * DAY_MS, now });
  const result = pruneImpactCacheCapacity(dir, { now });
  assert.deepEqual(result, { ran: true, scanned: 1, removed: 1 }, 'the policy\'s own counters are returned unchanged');
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.existsSync(path.join(dir, PRUNE_STAMP_NAME)), true, 'the permitted pass is the policy\'s, stamp included');
});

test('wrapper: the shared host tmp root is refused with no stamp and no removal', (t) => {
  const host = ownedDir(t);
  const planted = writeCache(host, cacheName(9002), { ageMs: 8 * DAY_MS });
  const previousHostTmp = process.env.CTM_TEST_HOST_TMPDIR;
  process.env.CTM_TEST_HOST_TMPDIR = host;
  let result;
  try {
    result = pruneImpactCacheCapacity(host);
  } finally {
    if (previousHostTmp === undefined) delete process.env.CTM_TEST_HOST_TMPDIR;
    else process.env.CTM_TEST_HOST_TMPDIR = previousHostTmp;
  }
  assert.deepEqual(result, { ran: false, scanned: 0, removed: 0, refused: true, reason: 'shared-host-tmp-root' });
  assert.equal(fs.existsSync(planted), true, 'the shared root is never walked');
  assert.equal(fs.existsSync(path.join(host, PRUNE_STAMP_NAME)), false, 'a refused call writes no stamp');

  const landed = pruneImpactCacheCapacity(os.tmpdir());
  assert.equal(landed.refused, true, 'the process tmp dir is refused too, whatever its mode happens to be');
  assert.equal(landed.ran, false);
});

test('wrapper: a symlinked namespace is refused, and nothing is written through it', (t) => {
  const root = ownedDir(t);
  const host = path.join(root, 'host');
  const target = path.join(root, 'target');
  fs.mkdirSync(host, { recursive: true, mode: 0o700 });
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const planted = writeCache(target, cacheName(9003), { ageMs: 8 * DAY_MS });
  const link = path.join(host, 'namespace');
  fs.symlinkSync(target, link);

  const result = pruneImpactCacheCapacity(link);
  assert.deepEqual(result, { ran: false, scanned: 0, removed: 0, refused: true, reason: 'symlink' });
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the link itself is left alone');
  assert.equal(fs.existsSync(planted), true, 'the link target is never walked through');
  assert.equal(fs.existsSync(path.join(target, PRUNE_STAMP_NAME)), false);
});

test('wrapper: a group/other-writable namespace is refused before any scan', (t) => {
  const dir = ownedDir(t);
  const planted = writeCache(dir, cacheName(9004), { ageMs: 8 * DAY_MS });
  fs.chmodSync(dir, 0o777);
  const result = pruneImpactCacheCapacity(dir);
  assert.deepEqual(result, { ran: false, scanned: 0, removed: 0, refused: true, reason: 'permissive-mode' });
  assert.equal(fs.existsSync(planted), true);
  assert.equal(fs.existsSync(path.join(dir, PRUNE_STAMP_NAME)), false);
});

test('wrapper: a missing namespace is refused and never created', (t) => {
  const root = ownedDir(t);
  const missing = path.join(root, 'never-created');
  const result = pruneImpactCacheCapacity(missing);
  assert.deepEqual(result, { ran: false, scanned: 0, removed: 0, refused: true, reason: 'missing' });
  assert.equal(fs.existsSync(missing), false, 'the wrapper never mkdirs a namespace of its own');
});

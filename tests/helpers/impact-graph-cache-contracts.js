'use strict';

// Deterministic contracts for tools/test-impact-graph-cache.js: the
// bounded cache-directory sweep and the private per-user cache namespace that
// tools/test-impact-graph.js delegates to.
//
// Registered by tests-integration/test-impact-graph.test.js with ONE literal require and
// ONE call (registerContracts(test)), so the contracts run inside the integration tier
// that already owns the graph's cache contracts and no new *.test.js file is needed.
//
// Every counter asserted here is a WORK count (entries inspected, stat calls issued,
// paths removed) against an injected filesystem, and every freshness decision is an
// INPUT (a fixed clock and fixed mtimes) -- never a wall-clock reading, never a sleep,
// never a duration. The same assertions hold on an idle host and on a loaded one.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cache = require('../../tools/test-impact-graph-cache');
const impactGraph = require('../../tools/test-impact-graph');
const policy = require('../../tools/impact-cache-prune');

const {
  IMPACT_CACHE_FILE_RE,
  IMPACT_CACHE_MAX_AGE_MS,
  IMPACT_CACHE_SWEEP_LIMIT,
  impactCacheDirName,
  defaultImpactCacheDir,
  prepareCacheDir,
  pruneStaleImpactCaches,
} = cache;

// A FIXED clock. STALE is one millisecond past the cutoff, FRESH one millisecond inside
// it, so neither case can drift with the host clock.
const NOW = 1_700_000_000_000;
const STALE = NOW - IMPACT_CACHE_MAX_AGE_MS - 1;
const FRESH = NOW - 1;
const cacheFileName = (key) => `ctm-memda-impact-graph-${key}.json`;
const OLD_KEY = 'a'.repeat(16);
const FRESH_KEY = 'b'.repeat(16);

function direntFor(name, kind) {
  return {
    name,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  };
}

// A directory whose entries, mtimes and failures are all inputs, recording the work the
// sweep actually performs: directory opens, entry reads, the single close, the paths
// statted and the paths removed.
function fakeNamespace(entries, { openFails = false, readFailsOn = -1, closeFails = false, statFails = false } = {}) {
  const calls = { open: 0, read: 0, close: 0, statted: [], removed: [] };
  // Keyed by entry NAME, so the same fixture can be swept under any directory path.
  const mtimeByName = new Map(entries.map((entry) => [entry.name, entry.mtimeMs]));
  let index = 0;
  return {
    calls,
    fsImpl: {
      opendirSync() {
        calls.open += 1;
        if (openFails) {
          const error = new Error('ENOENT: no such file or directory');
          error.code = 'ENOENT';
          throw error;
        }
        return {
          readSync() {
            calls.read += 1;
            if (calls.read === readFailsOn) throw new Error('EIO: i/o error');
            if (index >= entries.length) return null;
            const entry = entries[index];
            index += 1;
            return direntFor(entry.name, entry.kind || 'file');
          },
          closeSync() {
            calls.close += 1;
            if (closeFails) throw new Error('EBADF: bad file descriptor');
          },
        };
      },
      statSync(fullPath) {
        calls.statted.push(fullPath);
        if (statFails) throw new Error('ENOENT: no such file or directory');
        return { mtimeMs: mtimeByName.get(path.basename(fullPath)) ?? NOW };
      },
      rmSync(fullPath) { calls.removed.push(fullPath); },
    },
  };
}

function registerContracts(test) {
  test('impact-cache: one sweep inspects and stats at most 128 entries, and no directory is swept twice', () => {
    const entries = [];
    for (let i = 0; i < 500; i += 1) {
      entries.push(i % 2 === 0
        ? { name: cacheFileName(i.toString(16).padStart(16, '0')), mtimeMs: STALE }
        : { name: `unrelated-${i}.json`, mtimeMs: STALE });
    }
    const first = fakeNamespace(entries);
    const swept = new Set();
    const worked = pruneStaleImpactCaches('/fake/cache', { now: NOW, fsImpl: first.fsImpl, swept });

    assert.equal(worked.skipped, false);
    assert.equal(worked.inspected, 128, 'the entry budget is the acceptance number, not "however many there were"');
    assert.equal(worked.inspected, IMPACT_CACHE_SWEEP_LIMIT);
    assert.equal(worked.statted, IMPACT_CACHE_SWEEP_LIMIT / 2, 'exactly one stat per matching entry, never two');
    assert.equal(worked.removed, IMPACT_CACHE_SWEEP_LIMIT / 2);
    assert.equal(first.calls.read, 128, 'the sweep reads no entry it does not inspect');
    assert.equal(first.calls.open, 1);
    assert.equal(first.calls.close, 1, 'the directory handle is released on the success path too');
    assert.equal(first.calls.statted.length, 64);
    assert.equal(first.calls.removed.length, 64, 'only the stale half of the matching entries is removed');

    const second = fakeNamespace(entries);
    const repeated = pruneStaleImpactCaches('/fake/cache', { now: NOW, fsImpl: second.fsImpl, swept });
    assert.deepEqual(repeated, { inspected: 0, statted: 0, removed: 0, skipped: true });
    assert.equal(second.calls.open, 0, 'a second sweep of the same directory does no fs work at all');

    const other = fakeNamespace(entries);
    const elsewhere = pruneStaleImpactCaches('/fake/cache-elsewhere', { now: NOW, fsImpl: other.fsImpl, swept });
    assert.equal(elsewhere.inspected, IMPACT_CACHE_SWEEP_LIMIT, 'the once-per-process guard is per directory, not per process');

    // A caller cannot raise the bound. Only a smaller non-negative integer lowers it.
    for (const [label, limit] of [['oversized', 10_000], ['infinite', Number.POSITIVE_INFINITY]]) {
      const capped = fakeNamespace(entries);
      const clamped = pruneStaleImpactCaches(`/fake/capped-${label}`, { now: NOW, fsImpl: capped.fsImpl, limit, swept: new Set() });
      assert.equal(clamped.inspected, IMPACT_CACHE_SWEEP_LIMIT, `a ${label} limit must clamp to the acceptance number`);
      assert.equal(clamped.statted, IMPACT_CACHE_SWEEP_LIMIT / 2, `a ${label} limit must not widen the stat budget either`);
    }
    const lowered = fakeNamespace(entries);
    const small = pruneStaleImpactCaches('/fake/lowered', { now: NOW, fsImpl: lowered.fsImpl, limit: 3, swept: new Set() });
    assert.equal(small.inspected, 3, 'a smaller non-negative limit still lowers the budget');
  });

  test('impact-cache: only regular, owned-name files older than the cutoff are removed', () => {
    const dir = '/fake/retention';
    const entries = [
      { name: cacheFileName(OLD_KEY), mtimeMs: STALE, kind: 'file' },
      { name: cacheFileName(FRESH_KEY), mtimeMs: FRESH, kind: 'file' },
      { name: 'ctm-memda-impact-graph-not-hex.json', mtimeMs: STALE, kind: 'file' },
      { name: 'unrelated.json', mtimeMs: STALE, kind: 'file' },
      { name: cacheFileName('c'.repeat(16)), mtimeMs: STALE, kind: 'dir' },
      { name: cacheFileName('d'.repeat(16)), mtimeMs: STALE, kind: 'symlink' },
    ];
    const fake = fakeNamespace(entries);
    const worked = pruneStaleImpactCaches(dir, { now: NOW, fsImpl: fake.fsImpl, swept: new Set() });

    assert.equal(worked.inspected, entries.length, 'a directory smaller than the budget is read to its end');
    assert.deepEqual(fake.calls.removed, [path.join(dir, cacheFileName(OLD_KEY))]);
    assert.deepEqual(
      fake.calls.statted,
      [path.join(dir, cacheFileName(OLD_KEY)), path.join(dir, cacheFileName(FRESH_KEY))],
      'a matching NAME is statted; a directory or symlink entry is never followed',
    );
    assert.equal(worked.statted, 2);
    assert.equal(worked.removed, 1, 'fresh, non-matching, directory and symlink entries all survive');
    // The symlink above carries a matching NAME: what keeps it is its entry type, which is
    // why the sweep tests isFile() before it ever looks at the name.
    assert.equal(IMPACT_CACHE_FILE_RE.test(cacheFileName('d'.repeat(16))), true);
    assert.equal(IMPACT_CACHE_FILE_RE.test('ctm-memda-impact-graph-not-hex.json'), false);
  });

  test('impact-cache: read, close, stat and open failures are tolerated and the handle is closed either way', () => {
    const entries = [0, 1, 2, 3, 4].map((i) => ({ name: cacheFileName(String(i).repeat(16)), mtimeMs: STALE, kind: 'file' }));

    const readFails = fakeNamespace(entries, { readFailsOn: 3 });
    const interrupted = pruneStaleImpactCaches('/fake/read-failure', { now: NOW, fsImpl: readFails.fsImpl, swept: new Set() });
    assert.equal(interrupted.inspected, 2, 'the entries read before the failure are the ones counted');
    assert.equal(readFails.calls.close, 1, 'closeSync still runs in the finally');

    const closeFails = fakeNamespace(entries, { closeFails: true });
    assert.doesNotThrow(
      () => pruneStaleImpactCaches('/fake/close-failure', { now: NOW, fsImpl: closeFails.fsImpl, swept: new Set() }),
      'a throwing closeSync is not a sweep failure',
    );
    assert.equal(closeFails.calls.close, 1);

    const statFails = fakeNamespace(entries, { statFails: true });
    const raced = pruneStaleImpactCaches('/fake/stat-failure', { now: NOW, fsImpl: statFails.fsImpl, swept: new Set() });
    assert.equal(raced.statted, entries.length, 'every matching entry is attempted');
    assert.equal(raced.removed, 0, 'a sibling that vanished before its stat is skipped, never fatal');

    const missing = fakeNamespace([], { openFails: true });
    const absent = pruneStaleImpactCaches('/fake/missing', { now: NOW, fsImpl: missing.fsImpl, swept: new Set() });
    assert.deepEqual(absent, { inspected: 0, statted: 0, removed: 0, skipped: false });
    assert.equal(missing.calls.open, 1);
    assert.equal(missing.calls.close, 0, 'nothing to close when the directory never opened');
  });

  test('impact-cache: the default cache directory is this user\u2019s own, never the shared temp root', () => {
    assert.equal(impactCacheDirName(501), 'ctm-memda-impact-graphs-501');
    assert.equal(impactCacheDirName(null), 'ctm-memda-impact-graphs', 'no uid means no owner suffix to claim');

    const hostRoot = path.join(path.sep, 'tmp', 'host-tmp');
    const dir = defaultImpactCacheDir({ env: {}, tmpdir: hostRoot, uid: 501 });
    assert.equal(dir, path.join(hostRoot, 'ctm-memda-impact-graphs-501'));
    assert.notEqual(dir, hostRoot, 'the cache must not be written into the shared temp root itself');
    assert.equal(path.dirname(dir), hostRoot);
    assert.equal(
      defaultImpactCacheDir({ env: { CTM_TEST_HOST_TMPDIR: '/tmp/host-override' }, tmpdir: hostRoot, uid: 7 }),
      path.join('/tmp/host-override', 'ctm-memda-impact-graphs-7'),
      'CTM_TEST_HOST_TMPDIR still wins over os.tmpdir()',
    );

    // The graph module's own default cache path keeps the frozen basename contract AND is
    // the file that lands in that dedicated directory: repository identity still keys the
    // NAME (so worktrees keep sharing one file), while the PARENT is now private.
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-cache-key-'));
    try {
      const graphCachePath = impactGraph.defaultCachePath(fixtureRoot, ['lib']);
      assert.match(path.basename(graphCachePath), /^ctm-memda-impact-graph-[0-9a-f]{16}\.json$/);
      assert.equal(path.dirname(graphCachePath), defaultImpactCacheDir());
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test('impact-cache: the namespace is created 0700 and refused when it is a symlink or another user\u2019s directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-cache-contracts-'));
    try {
      const dir = path.join(root, 'ctm-memda-impact-graphs-501');
      assert.deepEqual(prepareCacheDir(dir), { ok: true, reason: null });
      const stats = fs.lstatSync(dir);
      assert.equal(stats.mode & 0o777, 0o700, 'the cache namespace is created private to this user');
      assert.equal(stats.isSymbolicLink(), false);
      assert.equal(stats.isDirectory(), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }

    const dirStats = (extra) => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 501, mode: 0o700, ...extra });
    const statOnly = (stats) => ({ mkdirSync: () => {}, lstatSync: () => stats });
    assert.deepEqual(
      prepareCacheDir('/fake/symlink', { fsImpl: statOnly({ isSymbolicLink: () => true, isDirectory: () => false }), uid: 501 }),
      { ok: false, reason: 'symlink' },
      'a symlinked namespace is refused, never followed',
    );
    assert.deepEqual(prepareCacheDir('/fake/foreign', { fsImpl: statOnly(dirStats({ uid: 0 })), uid: 501 }), { ok: false, reason: 'foreign-owner' });
    assert.deepEqual(
      prepareCacheDir('/fake/permissive', { fsImpl: statOnly(dirStats({ mode: 0o777 })), uid: 501 }),
      { ok: false, reason: 'permissive-mode' },
      'a same-owner directory another user can write into is refused, not trusted',
    );
    assert.deepEqual(
      prepareCacheDir('/fake/unknown-uid', { fsImpl: statOnly(dirStats({ uid: 0 })), uid: null }),
      { ok: true, reason: null },
      'with no uid on this platform the owner claim cannot be checked, so it is not invented',
    );
    assert.deepEqual(prepareCacheDir('/fake/regular-file', { fsImpl: statOnly(dirStats({ isDirectory: () => false })), uid: 501 }), { ok: false, reason: 'not-directory' });
    assert.equal(
      prepareCacheDir('/fake/readonly', { fsImpl: { mkdirSync: () => { throw new Error('EROFS: read-only file system'); } }, uid: 501 }).reason,
      'uncreatable',
    );
    const vanished = {
      mkdirSync: () => {},
      lstatSync: () => {
        const error = new Error('ENOENT: no such file or directory');
        error.code = 'ENOENT';
        throw error;
      },
    };
    assert.deepEqual(prepareCacheDir('/fake/vanished', { fsImpl: vanished, uid: 501 }), { ok: false, reason: 'missing' });

    let mode = null;
    prepareCacheDir('/fake/mode', {
      fsImpl: { mkdirSync: (target, options) => { mode = options && options.mode; }, lstatSync: () => dirStats({}) },
      uid: 501,
    });
    assert.equal(mode, 0o700, 'mkdirSync is asked for 0700, not for the ambient umask default');
  });

  test('impact-cache: an explicit cachePath is honoured and its directory is never swept', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-cache-explicit-'));
    try {
      const repo = path.join(root, 'repo');
      fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'lib', 'a.js'), 'module.exports = 1;\n');
      const callerDir = path.join(root, 'caller-owned');
      fs.mkdirSync(callerDir, { recursive: true });
      // A caller-owned directory may hold anything, including an ancient file that happens
      // to match our name: the sweep is for the DEFAULT namespace only.
      const staleDecoy = path.join(callerDir, cacheFileName(OLD_KEY));
      fs.writeFileSync(staleDecoy, '{"algorithmVersion":0,"records":{}}');
      fs.utimesSync(staleDecoy, 0, 0);
      const cachePath = path.join(callerDir, 'graph.json');

      const loaded = impactGraph.loadOrBuildGraph(repo, { roots: ['lib'], cachePath });
      assert.equal(loaded.cacheHit, false);
      assert.equal(loaded.reparsed, 1, 'explicit cachePath semantics are unchanged: records still store and reuse');
      assert.equal(fs.existsSync(cachePath), true);
      assert.equal(fs.existsSync(staleDecoy), true, 'a caller-owned directory is not this namespace to sweep');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('impact-cache: a poisoned default namespace is neither read nor written through', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-cache-poison-'));
    const previousHostTmp = process.env.CTM_TEST_HOST_TMPDIR;
    try {
      const repo = path.join(root, 'repo');
      fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
      const source = 'module.exports = 1;\n';
      fs.writeFileSync(path.join(repo, 'lib', 'a.js'), source);
      const hostTmp = path.join(root, 'host-tmp');
      const decoy = path.join(root, 'attacker-dir');
      fs.mkdirSync(hostTmp, { recursive: true });
      fs.mkdirSync(decoy, { recursive: true });

      // Point the DEFAULT namespace at a private host tmp, then make the namespace itself a
      // symlink into a directory an attacker could have prepared, holding a cache file whose
      // record would be a HIT for this fixture (its blob shas are the file's real ones), so a
      // `cacheHit: true` below could only mean the poisoned file was actually read.
      process.env.CTM_TEST_HOST_TMPDIR = hostTmp;
      const namespace = defaultImpactCacheDir();
      assert.equal(path.dirname(namespace), hostTmp, 'the namespace hangs off the host tmp root');
      fs.symlinkSync(decoy, namespace);
      const poisonedPath = impactGraph.defaultCachePath(repo, ['lib']);
      const content = fs.readFileSync(path.join(repo, 'lib', 'a.js'));
      const blobSha = crypto.createHash('sha1')
        .update(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content]))
        .digest('hex');
      const poisonedBody = `${JSON.stringify({
        algorithmVersion: impactGraph.GRAPH_ALGORITHM_VERSION,
        records: { 'lib/a.js': { blobSha, contentBlobSha: blobSha } },
      })}\n`;
      fs.writeFileSync(poisonedPath, poisonedBody);

      const loaded = impactGraph.loadOrBuildGraph(repo, { roots: ['lib'], blobShaMapImpl: () => new Map([['lib/a.js', blobSha]]) });
      assert.equal(loaded.cacheHit, false, 'a symlinked namespace is refused, never read');
      assert.equal(loaded.fromCache, 0);
      assert.equal(loaded.reparsed, 1);
      assert.equal(fs.readFileSync(poisonedPath, 'utf8'), poisonedBody, 'nothing was written through the symlink either');

      // The historical graph cache shares this namespace and must refuse the same symlink.
      const { execFileSync } = require('node:child_process');
      const { sanitizedGitEnv } = require('../../tools/git-test-env');
      const plan = require('../../tools/test-plan');
      for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
        execFileSync('git', args, { cwd: repo, env: sanitizedGitEnv(), stdio: 'pipe' });
      }
      const explicit = path.join(root, 'base.json');
      const baseline = plan.baseGraph(repo, 'HEAD', ['lib'], { cachePath: explicit });
      const poisonedBase = plan.cachePathForBase(baseline.tree, ['lib']);
      const baseBytes = fs.readFileSync(explicit);
      fs.writeFileSync(poisonedBase, baseBytes);
      const realRead = fs.readFileSync, realWrite = fs.writeFileSync;
      let reads = 0, writes = 0, rebuilt;
      fs.readFileSync = function (file, ...args) { if (String(file) === poisonedBase) reads += 1; return realRead.call(this, file, ...args); };
      fs.writeFileSync = function (file, ...args) { if (String(file).startsWith(poisonedBase)) writes += 1; return realWrite.call(this, file, ...args); };
      try { rebuilt = plan.baseGraph(repo, 'HEAD', ['lib']); }
      finally { fs.readFileSync = realRead; fs.writeFileSync = realWrite; }
      assert.equal(rebuilt.cacheHit, false, 'the historical graph is rebuilt from its source, never trusted through a symlink');
      assert.equal(reads, 0, 'the poisoned historical cache is not read');
      assert.equal(writes, 0, 'a rebuild is not written through the unsafe namespace');
      assert.deepEqual(fs.readFileSync(poisonedBase), baseBytes);

    } finally {
      if (previousHostTmp === undefined) delete process.env.CTM_TEST_HOST_TMPDIR;
      else process.env.CTM_TEST_HOST_TMPDIR = previousHostTmp;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('impact-cache: the CAP256 capacity pass is reachable on the real default write, and the just-written cache survives', () => {
    // The graph write's OWN bounded sweep is a TTL sweep: every file planted here is younger than
    // its 7-day rule, so that sweep removes none of them. Only the second bound on the same write --
    // main's throttled CAP256 policy, reached through pruneImpactCacheCapacity -- can bound this
    // directory, which is what makes this case evidence that the capacity path is really on the
    // production write path rather than merely exported.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-cache-capacity-'));
    const previousHostTmp = process.env.CTM_TEST_HOST_TMPDIR;
    try {
      const host = path.join(root, 'host-tmp');
      fs.mkdirSync(host, { recursive: true, mode: 0o700 });
      process.env.CTM_TEST_HOST_TMPDIR = host;

      const repo = path.join(root, 'repo');
      fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'lib', 'a.js'), 'module.exports = 1;\n');

      const cacheDir = defaultImpactCacheDir();
      assert.equal(path.dirname(cacheDir), host, 'the default namespace hangs off the private host tmp fixture');
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700, 'the namespace is this user\'s own, mode 0700');

      // Both families, every file OLDER than the policy's one-minute fresh-victim guard and YOUNGER
      // than its 7-day age rule.
      for (let i = 0; i < 300; i += 1) {
        const name = i % 2 === 0
          ? cacheFileName(String(i).padStart(16, '0'))
          : `ctm-memda-impact-base-${String(i).padStart(20, '0')}.json`;
        assert.equal(IMPACT_CACHE_FILE_RE.test(name), true, `${name} is a matching cache name`);
        const full = path.join(cacheDir, name);
        fs.writeFileSync(full, '{}');
        const when = new Date(Date.now() - (5 * 60 * 1000));
        fs.utimesSync(full, when, when);
      }

      const loaded = impactGraph.loadOrBuildGraph(repo, { roots: ['lib'] });
      assert.equal(loaded.cacheHit, false, 'this fixture is not a Git repo, so its write is the one under test');
      assert.equal(loaded.reparsed, 1);

      const current = impactGraph.defaultCachePath(repo, ['lib']);
      assert.equal(path.dirname(current), cacheDir);
      assert.equal(fs.existsSync(current), true, 'the cache this write just renamed in is never its own victim');

      const survivors = fs.readdirSync(cacheDir).filter((name) => IMPACT_CACHE_FILE_RE.test(name));
      assert.ok(survivors.length <= policy.IMPACT_CACHE_MAX_FILES,
        `the directory is bounded to the capacity (${survivors.length} of 301 matching files survived)`);
      assert.equal(survivors.length, policy.IMPACT_CACHE_MAX_FILES, 'the just-written cache plus exactly the cap');
      assert.equal(survivors.includes(path.basename(current)), true);
    } finally {
      if (previousHostTmp === undefined) delete process.env.CTM_TEST_HOST_TMPDIR;
      else process.env.CTM_TEST_HOST_TMPDIR = previousHostTmp;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

module.exports = { registerContracts };

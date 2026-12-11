'use strict';

// A small-profile boot calls `applySmallProfileBudgets` (server/parts/60-run-boot.js), and the
// history-cache default is the profile's `ctmMemdaHistoryCacheBytes` — small 64 MiB / standard
// 512 MiB — with CTM_MEMDA_HISTORY_CACHE_BUDGET_BYTES winning over it.
// The modules are absent from the SERVER's `require.cache` after boot and present after
// their first route hit. Within this change's file set only api-reviews.js is deloadable
// · api-prompts.js is genuinely read during boot (server/init/02.js:158 wires ~40 `S.set*`
//            setters at module load), so it stays eager — a lazy form would have to defer
//            those setters, the "risky rewrite" this change refuses;
//          · lib/program/*, lib/github-session-wiring.js and lib/hosted-sync-worker.js are pulled in by
//            boot files OUTSIDE this change's file set (server/parts/23-load-messages.js:16 and
//            parts/24-session-search.js:12 require the wiring module at top level; parts/47-refresh-session.js:658
//            reads `S.parseSyncPeers` from the boot-time sync-outbox reconcile; the program surface is used
//            throughout server/init/13.js and 14.js). Moving those requires is a different change's file set.
//        So this file pins the api-reviews half — the half this change could actually move — and the report
//        names the blocked modules with the exact call sites.
//
// The child's require.cache is invisible to this process, so the boot is observed through a tiny
// `--require` preload written into this test's OWN tmpdir. The preload rewrites
// a snapshot of the MAIN thread's require.cache after every require, so the file always reflects the
// latest state and flips the moment api-reviews is pulled in. NODE_OPTIONS is APPENDED to, never
// replaced, so the runner's own env-guard preload survives into the child.
//
// Boot budget: the file makes exactly TWO server boots — the small-profile test, and ONE shared
// standard-profile boot shared by every boot-shape check (a describe with before/after). Five
// separate boots are slow enough to overrun the 60 s unit-tier file timeout, so the
// standard checks now share one boot; the order of the boot-shape subtests is load-bearing (the
// absent-after-boot snapshot must be read before the prefix-gate subtest loads api-reviews).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('./helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');
const { getMemoryProfile } = require('@memda/shared/memory-profile');
const { fileTimeoutMsFor } = require('../../../tools/lib-test-env');

// Two real boots are slow enough under host load that this file carries a PER_FILE_TIMEOUT_MS row
// (tools/lib-test-env.js, 180 s). Its wait guards come from THAT budget (an env override still wins),
// not from the 60 s unit-tier default that hangGuardMsFor() alone would read (27 s per boot).
const FILE_BUDGET_MS = fileTimeoutMsFor(__filename, {
  envKey: 'CTM_TEST_FILE_TIMEOUT_MS',
  projectRoot: path.join(__dirname, '..'),
});
const guardMs = () => hangGuardMsFor(__filename, { env: { CTM_TEST_FILE_TIMEOUT_MS: String(FILE_BUDGET_MS) } });

const MIB = 1024 * 1024;

// The child-side observer. Runs before server.js (via --require), patches Module.prototype.require and
// rewrites <out> with the main thread's cache state after every top-level require. Worker threads and
// child processes share the process but NOT require.cache, and the fixture child spawns both, so the
// dump is gated on the main thread whose argv[1] is server.js.
const PRELOAD_SOURCE = `'use strict';
const fs = require('node:fs');
const wt = require('node:worker_threads');
const out = process.env.CTM_TEST_LAZY_REQUIRES_OUT;
if (out && wt.isMainThread && String(process.argv[1] || '').endsWith('server.js')) {
  const Module = require('node:module');
  const originalRequire = Module.prototype.require;
  // First caller stack per watched module: names WHICH boot file pulls it in.
  const loaders = Object.create(null);
  const WATCH = ['/lib/github-session-wiring.js', '/lib/hosted-sync-worker.js'];
  const write = () => {
    try {
      const keys = Object.keys(require.cache);
      // Atomic replace (tmp + rename): a plain writeFileSync truncates first, so a reader racing a
      // post-require rewrite saw an empty file and readSnapshot() returned null (verify-main red).
      const tmp = out + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({
        apiReviewsInCache: keys.some((k) => k.endsWith('/api-reviews.js')),
        apiPromptsInCache: keys.some((k) => k.endsWith('/api-prompts.js')),
        githubSessionWiringInCache: keys.some((k) => k.endsWith('/lib/github-session-wiring.js')),
        hostedSyncWorkerInCache: keys.some((k) => k.endsWith('/lib/hosted-sync-worker.js')),
        loaders,
        moduleCount: keys.length,
      }));
      fs.renameSync(tmp, out);
    } catch { /* expected: a torn read of the snapshot is never a test verdict */ }
  };
  Module.prototype.require = function patched(id) {
    const value = originalRequire.apply(this, arguments);
    try {
      const file = Module._resolveFilename(id, this);
      for (const name of WATCH) {
        if (file.endsWith(name) && !loaders[name]) {
          loaders[name] = String(new Error().stack || '').split('\\n').slice(2, 8).join('\\n');
        }
      }
    } catch { /* expected: an unresolvable require is not the watcher's business */ }
    write();
    return value;
  };
  process.on('exit', write);
  write();
}
`;

/** A tmpdir holding the preload, its snapshot path and the fixture data dir. */
function makeScratch(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const preload = path.join(dir, 'lazy-requires-preload.js');
  fs.writeFileSync(preload, PRELOAD_SOURCE);
  return { dir, preload, snapshot: path.join(dir, 'require-cache.json'), dataDir: path.join(dir, 'data') };
}

/** The env a booted child needs: the preload appended to whatever the runner already exports. */
function envFor(scratch, extra = {}) {
  return {
    ...extra,
    CTM_TEST_LAZY_REQUIRES_OUT: scratch.snapshot,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${scratch.preload}`.trim(),
  };
}

function readSnapshot(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // not written yet
  }
}

// ── the history-cache default and the env override ────────────────────────────────

test('the history-cache default is 64 MiB small and 512 MiB standard', () => {
  const deps = (profileClass) => ({ env: { MEMDA_MEMORY_PROFILE: profileClass }, constrainedMemory: () => undefined, totalmem: () => 32 * 1024 * MIB });
  const small = getMemoryProfile(deps('small'));
  const standard = getMemoryProfile(deps('standard'));
  assert.equal(small.class, 'small');
  assert.equal(standard.class, 'standard');
  assert.equal(small.sizes.ctmMemdaHistoryCacheBytes, 64 * MIB);
  assert.equal(standard.sizes.ctmMemdaHistoryCacheBytes, 512 * MIB);
});

test('a <=4 GiB box is small by the cgroup rule and carries the 64 MiB default', () => {
  const profile = getMemoryProfile({ env: {}, constrainedMemory: () => 2 * 1024 * MIB, totalmem: () => 32 * 1024 * MIB });
  assert.equal(profile.class, 'small');
  assert.equal(profile.source, 'cgroup');
  assert.equal(profile.sizes.ctmMemdaHistoryCacheBytes, 64 * MIB);
});

test('CTM_MEMDA_HISTORY_CACHE_BUDGET_BYTES wins over the profile default', () => {
  // The shipped expression is evaluated as written (against a stubbed `process`/`require`), so this
  // pins the real precedence in lib/memda-ctm-history.js, not a copy of it.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-ctm-history.js'), 'utf8');
  const match = source.match(/const MEMDA_HISTORY_CACHE_BUDGET_BYTES = ([^;]+);/);
  assert.ok(match, 'lib/memda-ctm-history.js must define MEMDA_HISTORY_CACHE_BUDGET_BYTES');
  const evaluate = new Function('process', 'require', `return (${match[1]});`); // eslint-disable-line no-new-func
  const profileStub = () => ({ getMemoryProfile: () => ({ sizes: { ctmMemdaHistoryCacheBytes: 64 * MIB } }) });
  assert.equal(
    evaluate({ env: { CTM_MEMDA_HISTORY_CACHE_BUDGET_BYTES: '1048576' } }, profileStub),
    1048576,
    'the env value wins',
  );
  assert.equal(
    evaluate({ env: {} }, profileStub),
    64 * MIB,
    'with no env value the profile default is used',
  );
});

// ── a small-profile boot applies the small budgets ────────────────────────────────

test('a small-profile boot calls applySmallProfileBudgets once', async () => {
  const scratch = makeScratch('ctm-lazy-requires-small-');
  let server = null;
  try {
    server = await startServer({
      dataDir: scratch.dataDir,
      readyTimeoutMs: guardMs(),
      env: envFor(scratch, { MEMDA_MEMORY_PROFILE: 'small' }),
    });
    await waitFor(() => /\[memory-profile\] small: applied boot budget trims/.test(server.getLog()), {
      timeoutMs: guardMs(),
      label: 'the small-profile boot trim line',
    });
    assert.match(server.getLog(), /\[memory-profile\] small: applied boot budget trims/);
  } finally {
    if (server) await server.stop();
    fs.rmSync(scratch.dir, { recursive: true, force: true });
  }
});

// ── ONE shared standard-profile boot ──────────────────────────────────
//
// These five checks all need a standard-profile server and its post-boot require.cache snapshot.
// They share one boot (this describe's before/after) to stay inside the 60 s unit-tier file budget;
// The small-profile test above keeps its own boot. Order is load-bearing: the after-boot
// snapshot (b) is read before the prefix-gate probe (d) pulls api-reviews into the cache.
describe('the standard-profile boot shape (one shared server)', () => {
  let scratch = null;
  let server = null;
  // A boot failure is recorded and re-thrown by every test below, so a server that never came up
  // fails the tests instead of letting them pass (or skip) against a dead fixture.
  let bootFailure = null;

  before(async () => {
    try {
      scratch = makeScratch('ctm-lazy-requires-standard-');
      server = await startServer({
        dataDir: scratch.dataDir,
        readyTimeoutMs: guardMs(),
        env: envFor(scratch, { MEMDA_MEMORY_PROFILE: 'standard' }),
      });
      // The fixture's own readiness probe (GET /api/services/status + /api/instance/manifest) is an
      // authorized API request, so this snapshot is taken AFTER a request has already gone through the
      // parts/11 dispatcher that reads `S.handleReviewApi` — neither probe is a review path.
      await waitFor(() => readSnapshot(scratch.snapshot)?.moduleCount > 0, {
        timeoutMs: guardMs(),
        label: 'the child require.cache snapshot',
      });
    } catch (err) {
      bootFailure = err;
    }
  });

  after(async () => {
    if (server) await server.stop();
    if (scratch) fs.rmSync(scratch.dir, { recursive: true, force: true });
  });

  /** Fail loudly (never skip) when this suite's shared boot did not come up. */
  function requireBoot() {
    if (bootFailure) throw bootFailure;
  }

  test('a standard-profile boot does NOT apply the small budgets', () => {
    requireBoot();
    // Readiness proves the boot sequence ran; the trim line must still be absent.
    assert.doesNotMatch(server.getLog(), /applied boot budget trims/);
  });

  test('api-reviews.js is absent from require.cache after boot', () => {
    requireBoot();
    const afterBoot = readSnapshot(scratch.snapshot);
    assert.equal(afterBoot.apiReviewsInCache, false, 'api-reviews must not be loaded by the boot');
    assert.equal(afterBoot.apiPromptsInCache, true, 'api-prompts stays eager (boot wires its setters)');
  });

  // The two modules the lazy-require round moved out of server/parts.
  //
  // github-session-wiring and hosted-sync-worker could NOT be made absent-after-boot within the owned
  // file set: both still have a genuine boot consumer outside server/parts —
  //   · github-session-wiring: server/init/14.js:425 builds the session-selector service and registers
  //     its two routes at boot (S.githubSessionService must exist before any restored launch activation
  //     or client admission reads it);
  //   · hosted-sync-worker: server/init/01.js:284 (the S.startHostedSyncWorker seam) and
  //     server/parts/47-refresh-session.js:624/626, whose _startHostedSyncWorker starts the
  //     MACHINES-ONLY sweep (lib/hosted-sync-worker/parts/03-make-catalog.js:372/377 ->
  //     _startMachinesOnlyLoop) even with zero peers configured, so the module is not a no-op a boot
  //     can skip.
  // This test therefore pins what the change DID achieve — server/parts/23 and server/parts/24 no
  // longer pull github-session-wiring in — and names the residual loader, so the seam cannot silently
  // regress to eager and the remaining blocker is machine-visible.
  test('server/parts/23 and 24 no longer load github-session-wiring at boot; the residual loader is init/14', () => {
    requireBoot();
    const afterBoot = readSnapshot(scratch.snapshot);
    const stack = String(afterBoot.loaders['/lib/github-session-wiring.js'] || '');
    assert.ok(stack, 'the watcher must have seen github-session-wiring load during boot');
    assert.doesNotMatch(stack, /parts\/23-load-messages\.js/, 'parts/23 must not load it at boot');
    assert.doesNotMatch(stack, /parts\/24-session-search\.js/, 'parts/24 must not load it at boot');
    // The residual, NOT-owned-here loader (see the block comment): recorded so a future change can
    // flip it and update this assertion deliberately.
    assert.match(stack, /init\/14\.js/, 'the residual boot loader is server/init/14.js:425');
  });

  test('a review-prefixed path the module cannot serve still loads it once (the prefix gate)', async () => {
    requireBoot();
    assert.equal(readSnapshot(scratch.snapshot).apiReviewsInCache, false, 'absent before the review path is probed');

    // Any `/api/review…` path passes the gate and loads the module (which then answers false for an
    // unknown sub-path). This is the failure path of the added wrapper: a non-review path must NOT
    // reach the module, and an unknown review path must NOT be swallowed as handled.
    const res = await testFetch(`${server.url}/api/reviews/ctm-lazy-requires-probe`);
    assert.equal(res.status, 404, 'an unknown review sub-path falls through to the 404');
    res.resume?.();
    await waitFor(() => readSnapshot(scratch.snapshot)?.apiReviewsInCache === true, {
      timeoutMs: guardMs(),
      label: 'api-reviews loaded by the review-prefixed probe',
    });
  });

  test('api-reviews answers the review route once loaded', async () => {
    requireBoot();
    // The prefix-gate test above was api-reviews' first route hit, so the module is already in cache
    // here; this keeps the original status assertion for GET /api/reviews.
    const res = await testFetch(`${server.url}/api/reviews`);
    assert.ok(res.status < 500, `GET /api/reviews answered ${res.status}`);
    res.resume?.();
    await waitFor(() => readSnapshot(scratch.snapshot)?.apiReviewsInCache === true, {
      timeoutMs: guardMs(),
      label: 'api-reviews in require.cache after its first route hit',
    });
    assert.equal(readSnapshot(scratch.snapshot).apiReviewsInCache, true);
  });
});

test('parts/23 and parts/24 reach github-session-wiring through a memoized literal getter', () => {
  for (const rel of ['23-load-messages.js', '24-session-search.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', rel), 'utf8');
    assert.doesNotMatch(
      src,
      /^const\s*\{[^}]*clearDeletedGithubSelection[^}]*\}\s*=\s*require\(/m,
      `${rel} must not destructure github-session-wiring at top level`,
    );
    assert.match(
      src,
      /const githubSessionWiring = \(\) => \(_githubSessionWiring \|\|= require\('\.\.\/\.\.\/lib\/github-session-wiring'\)\);/,
      `${rel} must lazy-load github-session-wiring through the memoized literal getter`,
    );
    assert.match(src, /githubSessionWiring\(\)\.clearDeletedGithubSelection\(/, `${rel} call site must go through the getter`);
  }
});

'use strict';
// @test-inputs: ../lib/fleet-resolver-tick.js ../lib/landing-fix-sessions.js ../lib/landing/fix-request.js ../lib/process-launch.js ../lib/landing-fix-sessions/

// The landing fix-session tick: the spawn broker that runs its git, and the ancestry memo.
//
//   lib/fleet-resolver-tick.js's ONE launcher is lib/process-launch.js's execFile, so a
//                `git` call from the landing fix-session tick goes over the spawn broker instead of
//                forking CTM's multi-GB main thread. Proven behaviourally with
//                `process-launch._setBrokerForTest`: the call is counted brokered and the fake client
//                sees the exact file/args.
//   Two 30 s ticks over the SAME still-open request probe the fence ancestry ONCE — the
//                `git merge-base --is-ancestor <verifierTip> <validated>` answer for two full ids is
//                immutable, so the steady state is zero git forks per pass.
//   A non-hex ref (a branch name, a short id) is never cached: it can be rewritten, so
//                every call probes.
//   A probe that REJECTS is not cached — a transient git failure must not become a
//                permanent "not an ancestor".
//   The memo is a bounded LRU: it never holds more than ANCESTRY_MEMO_MAX entries, and the
//                oldest entry is the one evicted.
//
// Tier: unit. Everything runs over `os.tmpdir()` scratch roots with an INJECTED git runner — no git
// process, no session, no port, no network. The one exception is the proof, which installs a fake
// broker client (no process is spawned by it either). Hygiene: no process.env at module
// scope (LAND_RED_FIXER is set in `before` and restored in `after`), every scratch root removed in
// `after`, and the module-level memo is reset per test so no test depends on another's order.

const { test, describe, after, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
const fleetResolverTick = require('../lib/fleet-resolver-tick');
const processLaunch = require('../lib/process-launch');

const SHA_A = '1'.repeat(40);
const SHA_B = '2'.repeat(40);
const SHA_C = '3'.repeat(40);

const tmpDirs = [];
let previousRedFixer;
let previousCodeRedNotify;

before(() => {
  previousRedFixer = process.env.LAND_RED_FIXER;
  previousCodeRedNotify = process.env.LAND_CODE_RED_NOTIFY;
  // With the fixer off the tick still reads the requests and still runs `closeAdvancedRequests` —
  // which is the pass under test here — and never spawns, ends or escalates anything.
  process.env.LAND_RED_FIXER = '0';
  process.env.LAND_CODE_RED_NOTIFY = '0';
});

after(() => {
  if (previousRedFixer === undefined) delete process.env.LAND_RED_FIXER;
  else process.env.LAND_RED_FIXER = previousRedFixer;
  if (previousCodeRedNotify === undefined) delete process.env.LAND_CODE_RED_NOTIFY;
  else process.env.LAND_CODE_RED_NOTIFY = previousCodeRedNotify;
  processLaunch._setBrokerForTest(null);
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** A scratch landing world: `<repo>` is the injected "git common dir", `<repo>/landing` the root. */
function world() {
  const repo = mkTmp('ctm-ancestry-memo-');
  return { repo, root: path.join(repo, 'landing') };
}

/** The injected git runner: `rev-parse` answers the scratch repo, every `merge-base` FAILS (exit 1),
 *  which is the ordinary "not an ancestor" answer — so the request under test stays open across passes. */
function probeGit(repo, mergeBaseAnswer = () => { throw new Error('exit 1'); }) {
  const calls = [];
  const runGit = async (args, options) => {
    calls.push({ args, cwd: options && options.cwd });
    if (args[0] === 'rev-parse') return repo;
    return mergeBaseAnswer(args);
  };
  return {
    runGit,
    calls,
    mergeBaseCalls: () => calls.filter((call) => call.args[0] === 'merge-base').length,
  };
}

function unit(file) {
  return { kind: 'test', identityKey: `test::${file}`, phase: '', file, cases: ['a case'], paths: [file] };
}

function readRequest(written) {
  return JSON.parse(fs.readFileSync(written.path, 'utf8'));
}

function writeFence(root, validated) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated }));
}

/** 40-hex characters for the LRU bound test (a valid full id for any `n` it is given). */
function hex40(n) {
  return n.toString(16).padStart(40, '0');
}

// The launcher is process-launch ------------------------------------------------------------------

describe('lib/fleet-resolver-tick.js launches through lib/process-launch', () => {
  /** A broker client that answers in-process: it records every request and returns a shaped result. */
  function fakeBrokerClient(respond) {
    const calls = [];
    return {
      calls,
      async start() {},
      status() {
        return { ready: true, pid: 4242, inFlight: 0, restarts: 0, exited: 0, lastError: '' };
      },
      request(req) {
        calls.push(req);
        return Promise.resolve(respond(req));
      },
      cancel() {},
      async close() {},
    };
  }

  test('runGitAsync is brokered (the file/args the caller passed reach the broker, not node:child_process)', async () => {
    const client = fakeBrokerClient(() => ({ code: 0, signal: null, stdout: '  abc123  \n', stderr: '' }));
    processLaunch._setBrokerForTest(client);
    try {
      const before = processLaunch.status().brokered;
      const out = await fleetResolverTick.runGitAsync(['merge-base', '--is-ancestor', SHA_A, SHA_B], { cwd: '/tmp/scratch' });
      assert.strictEqual(out, 'abc123', 'the promise still resolves the trimmed stdout');
      assert.strictEqual(processLaunch.status().brokered, before + 1, 'the call was counted as brokered');
      assert.strictEqual(client.calls.length, 1);
      assert.deepStrictEqual(
        [client.calls[0].file, ...client.calls[0].args],
        ['git', 'merge-base', '--is-ancestor', SHA_A, SHA_B],
        'the broker got the exact command',
      );
      assert.strictEqual(client.calls[0].cwd, '/tmp/scratch', 'the caller cwd travels with the call');
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });
});

// Two ticks, one probe ---------------------------------------------------------------------------

describe('the ancestry answer for two full ids is asked once per process', () => {
  test('two ticks over the same open request probe the fence ONCE', async () => {
    fixSessions._resetAncestryMemoForTests();
    const { repo, root } = world();
    writeFence(root, SHA_B);
    const written = fixRequest.writeFixRequest(root, {
      kind: 'fix_forward',
      units: [unit('t/a.test.js')],
      verifierTip: SHA_A,
    });
    const git = probeGit(repo);
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: {},
      runGit: git.runGit,
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });

    await tick.tick();
    assert.strictEqual(git.mergeBaseCalls(), 1, 'the first pass probes the fence');
    await tick.tick();

    assert.strictEqual(git.mergeBaseCalls(), 1, 'the second pass answers out of the memo — no second fork');
    assert.strictEqual(readRequest(written).closed, undefined, 'the request is still open, so the probe was really needed twice');
    assert.ok(
      git.calls.some((call) => call.args.join(' ') === `merge-base --is-ancestor ${SHA_A} ${SHA_B}`),
      'the probe that ran is the fence ancestry question',
    );
  });

  test('a full-id pair is memoized on the direct call too (hit reuses the value)', async () => {
    fixSessions._resetAncestryMemoForTests();
    let probes = 0;
    const probe = async () => { probes += 1; return true; };
    assert.strictEqual(await fixSessions.isAncestorMemo(SHA_A, SHA_B, probe), true);
    assert.strictEqual(await fixSessions.isAncestorMemo(SHA_A, SHA_B, probe), true);
    assert.strictEqual(probes, 1, 'the same pair is probed once');
  });

  test('a 64-hex id pair is cacheable as well, and identity short-circuits without a probe', async () => {
    fixSessions._resetAncestryMemoForTests();
    const long = 'a'.repeat(64);
    const other = 'b'.repeat(64);
    let probes = 0;
    const probe = async () => { probes += 1; return false; };
    await fixSessions.isAncestorMemo(long, other, probe);
    await fixSessions.isAncestorMemo(long, other, probe);
    assert.strictEqual(probes, 1, 'sha256-length full ids are immutable too');
    assert.strictEqual(await fixSessions.isAncestorMemo(SHA_C, SHA_C, probe), true, 'a id is its own ancestor');
    assert.strictEqual(probes, 1, 'the identity answer needs no probe');
  });
});

// Non-hex refs are never cached ------------------------------------------------------------------

describe('a non-hex ref is probed every time', () => {
  test('a branch name, a short id and a mixed pair are all probed on every call', async () => {
    fixSessions._resetAncestryMemoForTests();
    let probes = 0;
    const probe = async () => { probes += 1; return false; };
    await fixSessions.isAncestorMemo('main', SHA_B, probe);
    await fixSessions.isAncestorMemo('main', SHA_B, probe);
    await fixSessions.isAncestorMemo('a1b2c3d', SHA_B, probe);
    await fixSessions.isAncestorMemo(`F${SHA_A.slice(1)}`, SHA_B, probe);
    assert.strictEqual(probes, 4, 'nothing about a non-hex ref is cached');
    assert.strictEqual(fixSessions._ancestryMemoSizeForTests(), 0, 'and nothing was stored');
  });
});

// A rejected probe is not cached -----------------------------------------------------------------

describe('a probe that rejects is not cached', () => {
  test('the rejection propagates and the next call probes again', async () => {
    fixSessions._resetAncestryMemoForTests();
    let probes = 0;
    const probe = async () => {
      probes += 1;
      throw new Error('git broke');
    };
    await assert.rejects(fixSessions.isAncestorMemo(SHA_A, SHA_B, probe), /git broke/);
    await assert.rejects(fixSessions.isAncestorMemo(SHA_A, SHA_B, probe), /git broke/);
    assert.strictEqual(probes, 2, 'a transient failure is retried, never remembered');
    assert.strictEqual(fixSessions._ancestryMemoSizeForTests(), 0);
  });

  test('a later successful probe is the value that gets cached', async () => {
    fixSessions._resetAncestryMemoForTests();
    let probes = 0;
    const probe = async () => {
      probes += 1;
      if (probes === 1) throw new Error('git broke');
      return true;
    };
    await assert.rejects(fixSessions.isAncestorMemo(SHA_A, SHA_B, probe));
    assert.strictEqual(await fixSessions.isAncestorMemo(SHA_A, SHA_B, probe), true);
    assert.strictEqual(await fixSessions.isAncestorMemo(SHA_A, SHA_B, probe), true);
    assert.strictEqual(probes, 2, 'the successful answer is what is remembered');
  });
});

// The LRU bound ----------------------------------------------------------------------------------

describe('the memo is bounded at ANCESTRY_MEMO_MAX entries', () => {
  test('filling past the bound evicts the OLDEST entry and keeps the rest', async () => {
    fixSessions._resetAncestryMemoForTests();
    const bound = fixSessions.ANCESTRY_MEMO_MAX;
    assert.strictEqual(bound, 4096);
    let probes = 0;
    const probe = async () => { probes += 1; return true; };
    for (let i = 0; i <= bound; i += 1) {
      await fixSessions.isAncestorMemo(hex40(i), SHA_C, probe);
    }
    assert.strictEqual(probes, bound + 1, 'every distinct pair was probed');
    assert.strictEqual(fixSessions._ancestryMemoSizeForTests(), bound, 'the size never exceeds the bound');

    // The oldest key was evicted: it is probed again, while the newest is still a hit.
    const before = probes;
    await fixSessions.isAncestorMemo(hex40(bound), SHA_C, probe);
    assert.strictEqual(probes, before, 'the newest entry is still resident');
    await fixSessions.isAncestorMemo(hex40(0), SHA_C, probe);
    assert.strictEqual(probes, before + 1, 'the oldest entry was the one evicted');
    assert.strictEqual(fixSessions._ancestryMemoSizeForTests(), bound, 'still bounded after the eviction');
  });

  test('_resetAncestryMemoForTests empties the memo', async () => {
    fixSessions._resetAncestryMemoForTests();
    await fixSessions.isAncestorMemo(SHA_A, SHA_C, async () => true);
    assert.strictEqual(fixSessions._ancestryMemoSizeForTests(), 1);
    fixSessions._resetAncestryMemoForTests();
    assert.strictEqual(fixSessions._ancestryMemoSizeForTests(), 0);
  });
});

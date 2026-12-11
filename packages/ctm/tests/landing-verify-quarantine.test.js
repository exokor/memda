'use strict';
// Unit acceptance: the verify-tip quarantine module
// (`lib/landing/verify-quarantine.js`).
//
// These are META-tests: they build a REAL scratch git repository with ledger commits, so
// the helper is proven on git (first-parent diffs included), never on mocks alone. The wait and its
// job reader are driven with an injected `listJobs` and an injected clock; one case flips the kill
// switch in the body and restores it (never at module scope).
//
// The change's two integration hooks in `merge-first.js` (the tick wait and the pre-gate retip) are driven
// end to end in `tests/landing-merge-first.test.js`.
//
// Removed the mid-run stop: a
// quarantine-add landing while a verify is in flight no longer aborts it. The regression drives the REAL
// `verifierTick`/`runVerifier` end to end (only `gate.runGate` is stubbed) HERE rather than in
// `tests/landing-merge-first.test.js` because that file sits at its 1,500-line cap
// (`lint/file-size.config.json` `maxFileLines`).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { runGitRaw } = require('../lib/landing/git');
const mergeFirst = require('../lib/landing/merge-first');
const gate = require('../lib/landing/gate');
const verifyQuarantine = require('../lib/landing/verify-quarantine');
// A ONE-LEVEL project ledger inside the fixture repo (`<project>/tests/quarantine.json`, the depth
// gate.js's discovery and isLedgerRel accept). The directory is the fixture's own, never the host
// tree's project directory: the OSS export puts CTM two levels down (`packages/ctm`), so a host-derived
// path would test a depth the rule deliberately does not cover and fail only in the export.
const NESTED_LEDGER = 'proj/tests/quarantine.json';

const { mkWorld, mkTmp, cleanup, killChildren, landingDir, metricLines, runOk } = require('./helpers/landing-world')
  .createWorldRegistry();

after(async () => {
  await cleanup();
});

// The integration cases below run the module-level verifier: reset it and reap any runner they
// started, exactly as `tests/landing-merge-first.test.js` does for its own cases.
afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

// --- scratch-repo helpers (the shape `tests/landing-verify-milestone.test.js` uses) ----------------

function gitIn(repo, args) {
  const res = runGitRaw(repo, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '').trim();
}

function commitAll(repo, message) {
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', message]);
  return gitIn(repo, ['rev-parse', 'HEAD']);
}

function writeLedger(repo, rel, entries) {
  const file = path.join(repo, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ entries }, null, 2)}\n`);
}

function readRows(root) {
  const dir = path.join(root, 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: nothing has been metered in this scratch root yet */
    void error;
    return [];
  }
  const rows = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      rows.push(JSON.parse(line));
    }
  }
  return rows;
}

// The queue record an auto-quarantine job is enqueued as (`auto-quarantine.js#buildQuarantineRecord`),
// with only the fields the reader touches.
function quarantineJob(overrides = {}) {
  return {
    contract: 1,
    id: 'q-default',
    kind: 'quarantine',
    state: 'queued',
    submittedBy: { session: null },
    priority: 'urgent',
    priorityHistory: [{ via: 'auto_quarantine' }],
    timestamps: { queued: '2026-11-22T03:04:12.000Z' },
    ...overrides,
  };
}

function withFlag(value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, verifyQuarantine.FLAG)
    ? process.env[verifyQuarantine.FLAG] : null;
  if (value === null) delete process.env[verifyQuarantine.FLAG];
  else process.env[verifyQuarantine.FLAG] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[verifyQuarantine.FLAG];
    else process.env[verifyQuarantine.FLAG] = saved;
  }
}

// ================================================================================================
// landedQuarantineSteps on a real repo
// ================================================================================================

describe('landedQuarantineSteps counts only the steps that ADD ledger entries', () => {
  test('an add counts, a release and a non-ledger commit do not, a merge counts by its first-parent diff', () => {
    const world = mkWorld();
    const repo = world.repo;
    const from = gitIn(repo, ['rev-parse', 'HEAD']);

    // (1) an ADD: two entries appear in the root ledger.
    writeLedger(repo, 'tests/quarantine.json', [
      { file: 'a.test.js', test: 'x', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
      { file: 'b.test.js', test: 'y', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
    ]);
    const add = commitAll(repo, 'quarantine: add a and b');

    // (2) a RELEASE: one entry is removed — the key set does not grow.
    writeLedger(repo, 'tests/quarantine.json', [
      { file: 'a.test.js', test: 'x', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
    ]);
    const release = commitAll(repo, 'quarantine: release b');

    // (3) a NON-LEDGER commit.
    fs.writeFileSync(path.join(repo, 'plain.txt'), 'nothing to do with quarantine\n');
    const plain = commitAll(repo, 'plain: unrelated');

    // (4) an ADD in a ONE-LEVEL project ledger (`<project>/tests/quarantine.json`).
    writeLedger(repo, NESTED_LEDGER, [
      { file: 'c.test.js', test: 'z', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
    ]);
    const nested = commitAll(repo, 'quarantine(proj): add c');

    // (5) a MERGE whose FIRST-PARENT diff adds entries (the branch changed the ledger, main did not).
    const mainBranch = gitIn(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    gitIn(repo, ['checkout', '-q', '-b', 'side']);
    writeLedger(repo, 'tests/quarantine.json', [
      { file: 'a.test.js', test: 'x', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
      { file: 'd.test.js', test: 'w', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
    ]);
    commitAll(repo, 'side: add d');
    gitIn(repo, ['checkout', '-q', mainBranch]);
    gitIn(repo, ['merge', '-q', '--no-ff', '-m', 'join side', 'side']);
    const merge = gitIn(repo, ['rev-parse', 'HEAD']);

    const steps = verifyQuarantine.landedQuarantineSteps(repo, from, merge);

    assert.deepStrictEqual(steps.map((step) => step.commit), [add, nested, merge], 'oldest first, only the adds');
    assert.strictEqual(steps[0].added, 2, 'the two-entry add');
    assert.deepStrictEqual(steps[0].ledgers, ['tests/quarantine.json']);
    assert.strictEqual(steps[1].added, 1, 'the one-level project ledger add');
    assert.deepStrictEqual(steps[1].ledgers, [NESTED_LEDGER]);
    assert.strictEqual(steps[2].added, 1, 'the merge, judged on its first-parent diff');
    assert.deepStrictEqual(steps[2].ledgers, ['tests/quarantine.json']);
    assert.ok(!steps.some((step) => step.commit === release), 'a release removes entries — it never counts');
    assert.ok(!steps.some((step) => step.commit === plain), 'a non-ledger commit never counts');
  });

  test('an empty range and an unchanged ledger answer []', () => {
    const world = mkWorld();
    const repo = world.repo;
    const tip = gitIn(repo, ['rev-parse', 'HEAD']);
    assert.deepStrictEqual(verifyQuarantine.landedQuarantineSteps(repo, tip, tip), []);
    fs.writeFileSync(path.join(repo, 'plain.txt'), 'x\n');
    const after = commitAll(repo, 'plain: unrelated');
    assert.deepStrictEqual(verifyQuarantine.landedQuarantineSteps(repo, tip, after), []);
  });
});

// ================================================================================================
// pendingQuarantineJobs + holdForQuarantine
// ================================================================================================

describe('the wait, its job reader and its cap', () => {
  test('a queued auto-quarantine job is pending; landed/held/failed/canceled are not', () => {
    const listJobs = () => [
      quarantineJob({ id: 'q-queued', state: 'queued' }),
      quarantineJob({ id: 'q-active', state: 'in_progress' }),
      quarantineJob({ id: 'q-landed', state: 'landed' }),
      quarantineJob({ id: 'q-held', state: 'blocked' }),
      quarantineJob({ id: 'q-failed', state: 'failed' }),
      quarantineJob({ id: 'q-canceled', state: 'canceled' }),
      // The SECOND shape (`queue-holds.js#isQueueOwned`): no session, no `kind`, but the queue's own
      // `auto_quarantine` history entry — the queue was the submitter, so the verifier waits for it too.
      quarantineJob({ id: 'q-owned', kind: null }),
      { contract: 1, id: 'session-job', state: 'queued', kind: null, submittedBy: { session: 's1' }, priorityHistory: [], timestamps: { queued: '2026-11-22T03:00:00.000Z' } },
    ];
    const pending = verifyQuarantine.pendingQuarantineJobs('/root', { listJobs });
    assert.deepStrictEqual(pending.map((job) => job.id).sort(), ['q-active', 'q-owned', 'q-queued'], 'only queued/in_progress, and the queue\'s own shapes');
    // `sinceMs` excludes a job queued before the last verify's end.
    const after = verifyQuarantine.pendingQuarantineJobs('/root', { listJobs, sinceMs: Date.parse('2026-11-22T03:04:13.000Z') });
    assert.deepStrictEqual(after, [], 'the job is older than the last verify');
    const before = verifyQuarantine.pendingQuarantineJobs('/root', { listJobs, sinceMs: Date.parse('2026-11-22T03:04:00.000Z') });
    assert.deepStrictEqual(before.map((job) => job.id).sort(), ['q-active', 'q-owned', 'q-queued']);
  });

  test('a pending job holds the tick and writes ONE wait row per distinct job set', () => {
    verifyQuarantine.resetHoldTracking();
    const root = mkTmp('landing-vq-');
    const due = { target: 'main' };
    const sinceMs = Date.parse('2026-11-22T03:04:00.000Z');
    const one = () => [quarantineJob({ id: 'q1' })];
    const two = () => [quarantineJob({ id: 'q1' }), quarantineJob({ id: 'q2' })];

    assert.strictEqual(verifyQuarantine.holdForQuarantine({ root }, due, {
      now: Date.parse('2026-11-22T03:04:20.000Z'), listJobs: one, sinceMs,
    }), true, 'the queued quarantine holds the tick');
    // the SAME set on the next tick writes no second row
    assert.strictEqual(verifyQuarantine.holdForQuarantine({ root }, due, {
      now: Date.parse('2026-11-22T03:04:21.000Z'), listJobs: one, sinceMs,
    }), true);
    let waitRows = readRows(root).filter((row) => row.event === 'verify_quarantine_wait');
    assert.strictEqual(waitRows.length, 1, 'ONE row per distinct job set');
    assert.deepStrictEqual(waitRows[0].jobIds, ['q1']);
    assert.strictEqual(waitRows[0].target, 'main');
    assert.strictEqual(waitRows[0].waitedMs, 8000);
    assert.strictEqual(waitRows[0].capMs, verifyQuarantine.QUARANTINE_WAIT_CAP_MS);
    assert.strictEqual(waitRows[0].capped, undefined);

    // a DIFFERENT set is a new row
    assert.strictEqual(verifyQuarantine.holdForQuarantine({ root }, due, {
      now: Date.parse('2026-11-22T03:04:22.000Z'), listJobs: two, sinceMs,
    }), true);
    waitRows = readRows(root).filter((row) => row.event === 'verify_quarantine_wait');
    assert.strictEqual(waitRows.length, 2, 'a changed job set writes its own row');
    assert.deepStrictEqual(waitRows[1].jobIds, ['q1', 'q2']);
  });

  test('the cap ends the wait, once, with capped:true', () => {
    verifyQuarantine.resetHoldTracking();
    const root = mkTmp('landing-vq-');
    const due = { target: 'main' };
    const queuedAt = Date.parse('2026-11-22T03:04:12.000Z');
    const listJobs = () => [quarantineJob({ id: 'q-cap' })];
    const capMs = 60000;
    const call = (now) => verifyQuarantine.holdForQuarantine({ root }, due, { now, listJobs, capMs });

    assert.strictEqual(call(queuedAt + capMs - 1), true, 'still inside the cap');
    assert.strictEqual(call(queuedAt + capMs), false, 'the cap ends the wait');
    const waitRows = readRows(root).filter((row) => row.event === 'verify_quarantine_wait');
    assert.strictEqual(waitRows.length, 2, 'the capped outcome is its own row');
    assert.strictEqual(waitRows[0].capped, undefined);
    assert.strictEqual(waitRows[1].capped, true);
    assert.deepStrictEqual(waitRows[1].jobIds, ['q-cap']);
  });

  test('a landed, held, failed or canceled job never holds', () => {
    verifyQuarantine.resetHoldTracking();
    const root = mkTmp('landing-vq-');
    const due = { target: 'main' };
    for (const state of ['landed', 'blocked', 'failed', 'canceled']) {
      assert.strictEqual(verifyQuarantine.holdForQuarantine({ root }, due, {
        listJobs: () => [quarantineJob({ id: `q-${state}`, state })], sinceMs: 0,
      }), false, `${state} does not hold`);
    }
  });
});

// ================================================================================================
// retipBeforeGate / retipOrNull
// ================================================================================================

describe('the pre-gate re-check', () => {
  function worldWithQuarantineAfterTip() {
    const world = mkWorld();
    const repo = world.repo;
    const tip = gitIn(repo, ['rev-parse', 'HEAD']);
    gitIn(repo, ['update-ref', 'refs/landing/validated/main', tip]);
    writeLedger(repo, 'tests/quarantine.json', [
      { file: 'a.test.js', test: 'x', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
    ]);
    const quarantineCommit = commitAll(repo, 'quarantine: add a');
    return { world, repo, tip, quarantineCommit, root: mkTmp('landing-vq-') };
  }

  test('a hit when main gained a quarantine-add after due.tip; null otherwise', () => {
    const { repo, tip, quarantineCommit, root } = worldWithQuarantineAfterTip();
    const ctx = { cwd: repo, root };
    const due = { target: 'main', config: { target: 'main' }, tip, base: null };

    const hit = verifyQuarantine.retipBeforeGate(ctx, due);
    assert.ok(hit, 'main moved past the tip with a quarantine-add');
    assert.strictEqual(hit.reason, 'quarantine_landed_before_gate');
    assert.strictEqual(hit.newTip, quarantineCommit);
    assert.deepStrictEqual(hit.steps.map((step) => step.commit), [quarantineCommit]);

    // The tip IS main's tip now: nothing to re-tip.
    assert.strictEqual(verifyQuarantine.retipBeforeGate(ctx, { ...due, tip: quarantineCommit }), null);

    // A non-quarantine landing does not re-tip either.
    const world2 = mkWorld();
    const repo2 = world2.repo;
    const tip2 = gitIn(repo2, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repo2, 'plain.txt'), 'x\n');
    const plain = commitAll(repo2, 'plain: unrelated');
    const ctx2 = { cwd: repo2, root: mkTmp('landing-vq-') };
    assert.strictEqual(verifyQuarantine.retipBeforeGate(ctx2, { target: 'main', config: { target: 'main' }, tip: tip2, base: null }), null,
      'a non-quarantine landing is not a re-tip');
    void plain;
  });

  test('retipOrNull writes ONE verify_retip row, records no verdict and clears the attempted key', () => {
    const { repo, tip, quarantineCommit, root } = worldWithQuarantineAfterTip();
    const ctx = { cwd: repo, root };
    const due = { target: 'main', config: { target: 'main' }, tip, base: null };
    const attempted = new Set([`${due.base}..${due.tip}`]);

    const result = verifyQuarantine.retipOrNull(ctx, due, { attempted });
    assert.ok(result, 'the run is abandoned');
    assert.strictEqual(result.held, true, 'the "nothing happened" shape the tick chain already treats as no run');
    assert.strictEqual(result.advanced, false);
    assert.strictEqual(result.reason, 'quarantine_landed_before_gate');
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'verdict'), 'NO verdict is recorded');
    assert.deepStrictEqual(result.steps.map((step) => step.commit), [quarantineCommit]);

    assert.strictEqual(attempted.size, 0, 'the attempted key is cleared so the next tick re-derives `due`');

    const rows = readRows(root).filter((row) => row.event === 'verify_retip');
    assert.strictEqual(rows.length, 1, 'ONE verify_retip row');
    assert.strictEqual(rows[0].contract, 2);
    assert.strictEqual(rows[0].tip, tip);
    assert.strictEqual(rows[0].newTip, quarantineCommit);
    assert.strictEqual(rows[0].reason, 'quarantine_landed_before_gate');
    assert.deepStrictEqual(rows[0].steps, [quarantineCommit.slice(0, 12)]);

    // No fence change: the abandoned attempt ran no gate and moved no ref.
    assert.strictEqual(gitIn(repo, ['rev-parse', 'refs/landing/validated/main']), tip);
    assert.ok(!fs.existsSync(path.join(root, 'verdicts')), 'no verdict file was written');

    // The do-nothing path writes no row at all.
    assert.strictEqual(verifyQuarantine.retipOrNull(ctx, { ...due, tip: quarantineCommit }, { attempted }), null);
    assert.strictEqual(readRows(root).filter((row) => row.event === 'verify_retip').length, 1);
  });
});

// ================================================================================================
// the kill switch
// ================================================================================================

describe('LAND_VERIFY_QUARANTINE_AWARE=0 restores today’s behaviour', () => {
  test('every function answers its "do nothing" value', () => {
    const world = mkWorld();
    const repo = world.repo;
    const tip = gitIn(repo, ['rev-parse', 'HEAD']);
    writeLedger(repo, 'tests/quarantine.json', [
      { file: 'a.test.js', test: 'x', owner: 'o', expires: '2099-01-01T00:00:00.000Z' },
    ]);
    const quarantineCommit = commitAll(repo, 'quarantine: add a');
    const root = mkTmp('landing-vq-');
    const ctx = { cwd: repo, root };
    const due = { target: 'main', config: { target: 'main' }, tip, base: null };
    const listJobs = () => [quarantineJob({ id: 'q1' })];

    withFlag('0', () => {
      assert.strictEqual(verifyQuarantine.awareEnabled(), false);
      assert.deepStrictEqual(verifyQuarantine.landedQuarantineSteps(repo, tip, quarantineCommit), []);
      assert.deepStrictEqual(verifyQuarantine.pendingQuarantineJobs(root, { listJobs }), []);
      assert.strictEqual(verifyQuarantine.holdForQuarantine({ root }, due, { listJobs }), false);
      assert.strictEqual(verifyQuarantine.retipBeforeGate(ctx, due), null);
      assert.strictEqual(verifyQuarantine.retipOrNull(ctx, due, { attempted: new Set() }), null);
      // The switch turns the real-stop routing off as well — no interception, and no row.
      assert.strictEqual(verifyQuarantine.stopOrNull(ctx, due, { verdict: null, reason: 'gate_stopped' }, { attempted: new Set() }), null);
      assert.deepStrictEqual(readRows(root), [], 'the switch off writes no rows');
    });

    // …and it is ON by default in source.
    assert.strictEqual(verifyQuarantine.awareEnabled(), true);
  });
});

// ================================================================================================
// `stopOrNull` stays for a REAL gate stop (the fix removed the mid-run quarantine stop)
// ================================================================================================

describe('a real gate stop is routed out with no row and no restart marker', () => {
  test('stopOrNull returns the "nothing happened" shape, writes NO row and clears the attempted key', () => {
    const root = mkTmp('landing-vq-');
    const ctx = { root };
    const due = { target: 'main', tip: 'a'.repeat(40), base: 'b'.repeat(40) };
    const attempted = new Set([`${due.base}..${due.tip}`]);

    // A non-stop result is never intercepted and writes/clears nothing.
    assert.strictEqual(verifyQuarantine.stopOrNull(ctx, due, { verdict: 'PASS', reason: null }, { attempted }), null);
    assert.strictEqual(verifyQuarantine.stopOrNull(ctx, due, { verdict: 'FAIL', reason: 'tests' }, { attempted }), null);
    assert.strictEqual(verifyQuarantine.stopOrNull(ctx, due, null, { attempted }), null);
    assert.strictEqual(attempted.size, 1, 'a non-stop result clears nothing');

    const stopped = verifyQuarantine.stopOrNull(ctx, due, { verdict: null, reason: 'gate_stopped' }, { attempted });
    assert.ok(stopped, 'a real gate stop is routed out');
    assert.strictEqual(stopped.held, true, 'the "nothing happened" shape the tick chain treats as no run');
    assert.strictEqual(stopped.advanced, false);
    assert.strictEqual(stopped.stopped, true);
    assert.strictEqual(stopped.reason, 'gate_stopped');
    assert.ok(!Object.prototype.hasOwnProperty.call(stopped, 'verdict'), 'NO verdict is recorded');
    assert.strictEqual(attempted.size, 0, 'the attempted key is cleared so the next tick re-derives `due`');
    assert.deepStrictEqual(readRows(root), [], 'a plain stop writes NO row — there is no quarantine hit to record');

    // The kill switch still turns the routing off.
    withFlag('0', () => {
      assert.strictEqual(verifyQuarantine.stopOrNull(ctx, due, { verdict: null, reason: 'gate_stopped' }, { attempted }), null);
    });
    // …and a caller that passes no `deps.attempted` at all must not throw.
    assert.strictEqual(verifyQuarantine.stopOrNull(ctx, due, { verdict: null, reason: 'gate_stopped' }, {}).stopped, true);
  });
});

// ================================================================================================
// A quarantine-add
// landing WHILE a verify gates no longer stops it. The tick and the run path are the REAL ones; only
// `gate.runGate` is stubbed. The run is NOT aborted and writes no `verify_preempted` row.
// ================================================================================================

describe('a quarantine-add landing mid-run never aborts the running verify', () => {
  function ctxFor(world) {
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
  }

  function commitOnMain(world, files, message) {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(world.repo, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', message]);
    return runOk(world.repo, ['rev-parse', 'HEAD']).trim();
  }

  const LEDGER = gate.QUARANTINE_LEDGER_REL;
  const ENTRY = { file: 'a.test.js', test: 'the flaky one', owner: 'landing', expires: '2099-01-01T00:00:00.000Z' };
  const ledgerText = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;

  function stubGate(t, runGate) {
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = runGate;
  }

  function passingGate(gateCtx) {
    fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
    return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
  }

  test('the run’s AbortController is not aborted and no verify_preempted row is written', async (t) => {
    mergeFirst.verifierReset();
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = commitOnMain(world, { 'other.txt': 'moved\n' }, 'main: the tip this run chose');

    let entered;
    const inGate = new Promise((resolve) => { entered = resolve; });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const gates = [];
    stubGate(t, async (gateCtx) => { gates.push(gateCtx); entered(); await held; return passingGate(gateCtx); });
    const deps = { afterValidated: async () => {} };

    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), moved, 'a run is due on the unverified tip');
    await inGate; // the run is now INSIDE the gate

    // The quarantine lands on main while the gate is working. The fix: the NEXT drain
    // beat must NOT abort the live run (the change used to, through `verifier.run.abort`).
    commitOnMain(world, { [LEDGER]: ledgerText([ENTRY]) }, 'quarantine: add a.test.js');
    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), null, 'no new run starts while one is in flight');
    assert.strictEqual(gates[0].signal.aborted, false, 'the live run is NOT aborted by a quarantine landing');

    release();
    const result = await mergeFirst.verifierSettled();
    assert.strictEqual(result.verdict, 'PASS', 'the run finishes normally and records its own verdict');
    assert.strictEqual(gates.length, 1, 'exactly one gate ran — and it was not stopped');

    const rows = metricLines(world);
    assert.strictEqual(rows.filter((row) => row.event === 'verify_preempted').length, 0, 'no verify_preempted row is written');
    assert.strictEqual(rows.filter((row) => row.event === 'verify').length, 1, 'the run records its own verify row');
  });
});

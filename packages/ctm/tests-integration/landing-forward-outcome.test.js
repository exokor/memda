'use strict';
// THE META-TEST.
//
// THE CLAIM THIS FILE PINS. A mirror's forward is push-only: `forward-op.js#FORWARD_STAGES` has no
// outcome stage, so a local job leaves `forwarded` only by PULL — and both old pullers (`land wait`'s
// 4 h loop and the rewake hook's 12 h) die with the submitting process. A mirror job can then sit
// `forwarded` while its integrator job is `parked_conflict`. A later change gave the outcome a reader
// that outlives the session: the mirror's own follower tick calls the SAME `syncForwardedOnce` the dead
// pullers called, for every handed-off job.
//
// The meta-claim is stated as a property: after the mirror tick runs ONCE, with NO PULLER ALIVE,
// any handed-off job whose integrator job has reached a terminal state is no longer handed off. This
// file drives that tick the way the follower does — one direct call to `replayAllPendingForwards`, the
// entry `lib/fleet-origin-follower.js` -> `sync-cli.js` reaches on the mirror branch — and nothing here
// starts a runner, a watcher, a `land wait`, or a child process. The integrator is the existing
// `deps.transport` seam, so the whole file is a scratch landing root under os.tmpdir(), one JSON record
// per case, and no git, ssh, port or clock.
//
// THE REGRESSION GUARD IS THE POINT. The claim is only worth anything if the PRE-FIX code
// failed it. The `REGRESSION GUARD` test below runs the pre-sweep shape — the `forwardPending`-only
// loop, i.e. `replayAllPendingForwards` before added its second arm — against the SAME fixture the
// shipped sweep now reconciles, and asserts the pre-fix sweep leaves the job at `forwarded` for ever
// (that is the bug this guards). The shipped sweep is then asserted to move the same fixture to terminal, so
// the guard is a real discriminator and not a tautology.
//
// Tier: integration (it exercises the mirror follower tick's own entry point over a landing store).

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const forward = require('../lib/landing/forward');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const audit = require('../bin/land-forwarded-audit');

// - the scratch landing store (the test's own fixtures, reused verbatim) ---------------------

const ROOTS = [];
after(() => {
  for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'forward-outcome-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ROOTS.push(root);
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  return root;
}

function ctxOf(root) {
  return { cwd: root, top: root, common: root, root };
}

function writeJob(root, job) {
  fs.writeFileSync(path.join(root, 'jobs', `${job.id}.json`), `${JSON.stringify({ contract: state.CONTRACT, ...job }, null, 2)}\n`);
}

function jobOf(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, 'jobs', `${id}.json`), 'utf8'));
}

function metricRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort()
    .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n'))
    .filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/**
 * A job on disk exactly as `land submit` on a MIRROR leaves it: state `forwarded`, out of `queue.json`'s
 * order, carrying the integrator's own job id — the one fact the read-back needs.
 */
function mirrorJob(root, { id, integratorJobId, integrator = 'box-int', extra = {}, extraForwarded = {} } = {}) {
  writeJob(root, {
    id,
    repo: path.join(root, '..'),
    branch: `lane/${id}`,
    tip: 'a'.repeat(40),
    title: `${id}: fixture`,
    submittedBy: { session: 'sess-m', pid: process.pid, cwd: root },
    state: 'forwarded',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    forwarded: {
      integrator,
      integratorJobId,
      base: 'b'.repeat(40),
      at: new Date(Date.now() - 3600_000).toISOString(),
      proofs: 0,
      ...extraForwarded,
    },
    ...extra,
  });
  return id;
}

/** The integrator-side record `forward.cmdImport` writes when a packet arrives: `forwarded.originalJobId`
 *  is what makes a root an INTEGRATOR's, not a mirror's.*/
function integratorJob(root, { id, state, originalJobId = 'mirror-job' } = {}) {
  writeJob(root, {
    id,
    repo: path.join(root, '..'),
    branch: `lane/${originalJobId}`,
    tip: 'c'.repeat(40),
    title: `${id}: imported`,
    submittedBy: { session: 'sess-i', pid: process.pid, cwd: root },
    state,
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    forwarded: { from: 'box-m', session: 'sess-m', originalJobId },
  });
  return id;
}

/** The transport seam, keyed by the integrator's job id (the existing `deps.transport`). */
function transportFor(byJobId) {
  return {
    async inspect({ jobId }) {
      const entry = byJobId[jobId];
      if (!entry) throw Object.assign(new Error(`no fixture for ${jobId}`), { code: 'fixture_missing' });
      if (entry instanceof Error) throw entry;
      return { status: 0, stdout: `${JSON.stringify({ contract: 1, job: entry })}\n`, stderr: '' };
    },
  };
}

function depsFor(byJobId) {
  return { transport: transportFor(byJobId), integratorRepo: '/srv/example/tools' };
}

/**
 * THE FOLLOWER TICK, called directly. No puller is started, awaited or registered — this is the whole
 * mover in every test below (the point of the tick alone is enough).
 */
async function tick(root, byJobId) {
  return forward.replayAllPendingForwards(ctxOf(root), depsFor(byJobId));
}

/**
 * THE PRE-FIX SWEEP (REGRESSION GUARD). `replayAllPendingForwards` before handled ONE shape:
 * `job.forwardPending` — the parked packet, replayed. A successfully forwarded job carries
 * `forwardPending: null` (`forward.js:893,1002`), so the loop skipped it and the integrator's terminal
 * state was never read back. This is that loop's shape, verbatim; the `REGRESSION GUARD` test is what
 * makes the distinction observable.
 */
async function preFixSweep(root) {
  const results = [];
  for (const job of queue.listJobs(root)) {
    if (!job) continue;
    if (job.forwardPending) {
      results.push({ jobId: job.id, pending: true });
      continue;
    }
    // pre-nothing else. No `isHandedOff` arm, no `syncForwardedOnce` — the bug this guards.
  }
  return results;
}

/** Capture one `main()` call's stdout and exit code (the audit command's own surface). */
function runAudit(argv) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  let code;
  try {
    code = audit.main(['node', 'land-forwarded-audit.js', ...argv]);
  } finally {
    process.stdout.write = original;
  }
  return { code, stdout: chunks.join('') };
}

// - one tick, no puller alive, every terminal integrator state reaches the mirror ----------

describe('the mirror tick reconciles every terminal integrator outcome, with no puller alive', () => {
  for (const terminal of queue.TERMINAL_STATES) {
    test(`one direct tick moves M to '${terminal}' (the integrator's own terminal state)`, async () => {
      const root = store();
      const id = mirrorJob(root, { id: `m-${terminal}`, integratorJobId: `remote-${terminal}` });
      const train = 'd'.repeat(40);

      // NOTHING here runs `land wait` or the rewake hook: the tick is the only mover.
      const results = await tick(root, {
        [`remote-${terminal}`]: { id: `remote-${terminal}`, state: terminal, train, reason: terminal === 'failed' ? 'base_unproven' : null },
      });

      assert.equal(results.length, 1, 'the tick reports what it saw for the one handed-off job');
      assert.equal(results[0].jobId, id);
      assert.equal(results[0].terminal, true);

      const job = jobOf(root, id);
      assert.equal(job.state, terminal, 'the local record took the integrator\'s terminal state');
      assert.equal(queue.isTerminal(job), true);
      assert.equal(job.forwarded.remoteState, terminal);
      assert.match(job.forwarded.observedAt, /^\d{4}-\d{2}-\d{2}T/, 'the observation is stamped');
      assert.equal(forward.exitCodeForState(job.state), terminal === 'parked_conflict' ? 3 : (terminal === 'landed' ? 0 : 1));
      assert.deepEqual(queue.readQueue(root).order, [], 'a settled forward is not runnable here');
    });
  }
});

// - REGRESSION GUARD: the pre-fix sweep leaves the job `forwarded` (this is the bug) ---

describe('REGRESSION GUARD: the pre-fix sweep leaves M at forwarded', () => {
  test('pre-fix (forwardPending-only) leaves M forwarded; the shipped sweep moves the SAME fixture', async () => {
    const root = store();
    const id = mirrorJob(root, { id: 'guard-m', integratorJobId: 'guard-int' });
    const byJobId = { 'guard-int': { id: 'guard-int', state: 'landed', train: 'e'.repeat(40) } };

    // (a) THE PRE-FIX CODE PATH — the whole failure, expressed as a test.
    const preFixResults = await preFixSweep(root);
    assert.deepEqual(preFixResults, [], 'the pre-fix sweep had no arm for a forwarded job');
    let job = jobOf(root, id);
    assert.equal(job.state, 'forwarded', 'the integrator job is terminal and the mirror never hears');
    assert.equal(job.forwarded.remoteState, undefined, 'no outcome was read back');
    assert.equal(job.forwarded.observedAt, undefined, 'and nothing was even observed');
    assert.deepEqual(metricRows(root), [], 'the pre-fix sweep wrote no ledger row');

    // (b) THE SAME code shape, as shipped: the kill switch turns the arm off — exactly the earlier
    // mirror — and the job is stranded identically.
    const previous = process.env.CTM_LANDING_FORWARD_RECONCILE;
    process.env.CTM_LANDING_FORWARD_RECONCILE = '0';
    let offResults;
    try {
      offResults = await tick(root, byJobId);
    } finally {
      if (previous === undefined) delete process.env.CTM_LANDING_FORWARD_RECONCILE;
      else process.env.CTM_LANDING_FORWARD_RECONCILE = previous;
    }
    assert.deepEqual(offResults, [], 'the arm is off: nothing is reconciled');
    assert.equal(jobOf(root, id).state, 'forwarded', 'still the bug');

    // (c) ...and the SHIPPED sweep, on the very same fixture, ends it. Without (c) the guard above
    // would be satisfied by code that never reconciles anything.
    await tick(root, byJobId);
    job = jobOf(root, id);
    assert.equal(job.state, 'landed', 'the shipped tick reads the outcome back');
    assert.equal(job.forwarded.remoteState, 'landed');
  });
});

// - three synthetic stranded records, with their integrator jobs ---------------------------

describe('three synthetic stranded records reconcile against their integrator jobs', () => {
  // the shape of a stranded record. Ids, branch names and tips are invented; the
  // remote states are the three the outcome mix can take.
  const REAL = [
    { id: '01m0000000000001', branch: 'design/example-a', tip: '000000000001', integratorJobId: '01m0000000000002', remoteState: 'parked_conflict' },
    { id: '01m0000000000003', branch: 'design/example-b', tip: '000000000002', integratorJobId: '01m0000000000004', remoteState: 'landed' },
    { id: '01m0000000000005', branch: 'fix/example-c', tip: '000000000003', integratorJobId: '01m0000000000006', remoteState: 'landed' },
  ];

  test('all three are still handed off, and one tick returns each integrator\'s real state', async () => {
    const root = store('forward-outcome-real-');
    const byJobId = {};
    for (const record of REAL) {
      mirrorJob(root, {
        id: record.id,
        integratorJobId: record.integratorJobId,
        // The records carry `remoteState: null` — the outcome that exists and was unreachable.
        extraForwarded: { remoteState: null },
        extra: { branch: record.branch, tip: record.tip },
      });
      // The integrator's own record, as the fixture carries it — the outcome that exists and
      // (before) was unreachable from the mirror.
      integratorJob(root, { id: record.integratorJobId, state: record.remoteState, originalJobId: record.id });
      byJobId[record.integratorJobId] = { id: record.integratorJobId, state: record.remoteState, train: 'f'.repeat(40) };
    }

    // Before the tick every mirror record is stranded.
    for (const record of REAL) {
      assert.equal(jobOf(root, record.id).state, 'forwarded');
      assert.equal(jobOf(root, record.id).forwarded.remoteState, null);
    }

    const results = await tick(root, byJobId);

    assert.equal(results.length, REAL.length, 'one disposition per mirror record');
    for (const record of REAL) {
      const job = jobOf(root, record.id);
      assert.equal(job.state, record.remoteState, `${record.id} takes ${record.remoteState}`);
      assert.equal(job.forwarded.remoteState, record.remoteState);
    }
    // The outcome mix is now visible on the mirror side: the affected record is the parked one.
    assert.equal(jobOf(root, '01m0000000000001').state, 'parked_conflict');
    assert.equal(forward.exitCodeForState('parked_conflict'), 3, 'a park is not success');
  });
});

// - (adversarial half, = runtime half): an unknown integrator state is refused ---------

describe('an integrator state outside JOB_STATES is refused, never written locally', () => {
  test('a bogus remote state leaves the local job untouched and is reported, not swallowed', async () => {
    const root = store();
    const id = mirrorJob(root, { id: 'unknown-m', integratorJobId: 'unknown-int' });

    const results = await tick(root, { 'unknown-int': { id: 'unknown-int', state: 'definitely_not_a_state' } });

    // The JOB RECORD is the surface: it never takes a state the vocabulary does not declare, and no
    // undeclared outcome is copied onto it. The job is left exactly where it was.
    const job = jobOf(root, id);
    assert.equal(job.state, 'forwarded', 'the local job is left exactly where it was');
    assert.equal(job.forwarded.remoteState, undefined, 'no undeclared outcome reached the record');
    assert.ok(queue.JOB_STATES.includes(job.state), 'and it is still a declared state');
    assert.equal(queue.isHandedOff(job), true, 'so the next tick reads it again');

    // It was OBSERVED and REPORTED — the ledger row names what came back — never treated as a
    // settlement: nothing was pushed as a terminal read-back, and no transition was written.
    assert.deepEqual(results, []);
    const rows = metricRows(root);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].phase, 'reconcile');
    assert.equal(rows[0].remoteState, 'definitely_not_a_state');
    assert.equal(rows[0].to, undefined, 'an unknown state never becomes a transition');
  });
});

// - (load half): the tick terminates and no job is written twice for the same integratorRev --

describe('200 handed-off jobs, ~1 in 3 reads failing, terminate with faults reported', () => {
  test('every job reaches its integrator\'s terminal state; a repeat observation adds no second row', async () => {
    const root = store('forward-outcome-load-');
    const COUNT = 200;
    const byJobId = {};
    for (let index = 0; index < COUNT; index += 1) {
      const id = `load-${String(index).padStart(3, '0')}`;
      mirrorJob(root, { id, integratorJobId: `remote-${id}` });
      byJobId[`remote-${id}`] = { id: `remote-${id}`, state: 'landed', train: 'a'.repeat(40) };
    }

    // A deterministic ~1-in-3 transport fault: the same job id fails on every tick until its turn comes
    // round again, so the sweep must RETRY rather than give up (faults reported, sweep continues).
    let calls = 0;
    const flaky = {
      async inspect({ jobId }) {
        calls += 1;
        if (calls % 3 === 0) throw Object.assign(new Error('ssh: connection reset'), { code: 'integrator_unreachable' });
        return { status: 0, stdout: `${JSON.stringify({ contract: 1, job: byJobId[jobId] })}\n`, stderr: '' };
      },
    };
    const deps = { transport: flaky, integratorRepo: '/srv/example/tools' };

    let faults = 0;
    let ticks = 0;
    let remaining = COUNT;
    while (remaining > 0 && ticks < 7) {          // the LAND_OUTCOME_PUSH_ATTEMPTS ceiling, +slack
      ticks += 1;
      // eslint-disable-next-line no-await-in-loop
      const results = await forward.replayAllPendingForwards(ctxOf(root), deps);
      faults += results.filter((entry) => entry.failed).length;
      remaining = queue.listJobs(root).filter((job) => queue.isHandedOff(job)).length;
    }

    assert.equal(remaining, 0, `every job settled within ${ticks} tick(s)`);
    assert.ok(ticks <= 7, `ticks=${ticks}`);
    assert.ok(faults > 0, 'the injected faults were reported, never swallowed');
    const transitions = metricRows(root).filter((row) => typeof row.to === 'string');
    assert.equal(transitions.length, COUNT, 'exactly one transition row per job — no job written twice');

    // A further tick is a no-op: nothing is handed off, so nothing is read or written.
    const before = metricRows(root).length;
    assert.deepEqual(await forward.replayAllPendingForwards(ctxOf(root), deps), []);
    assert.equal(metricRows(root).length, before, 'an all-settled root appends nothing');
  });
});

// - the audit command on a fixture (mirror stranded / clean / integrator) ------------

describe('bin/land-forwarded-audit.js', () => {
  test('a mirror with a genuinely stranded job exits non-zero and names it', () => {
    const root = store('forward-audit-strand-');
    mirrorJob(root, { id: 'audit-m', integratorJobId: 'audit-int' });
    integratorJob(root, { id: 'audit-int', state: 'landed', originalJobId: 'audit-m' });

    const { code, stdout } = runAudit(['--json', '--root', root]);
    const parsed = JSON.parse(stdout);

    assert.equal(code, 1, 'a stranded local job is a non-zero exit');
    assert.equal(parsed.mirror, true);
    assert.equal(parsed.strandedCount, 1);
    assert.deepEqual(parsed.stranded.map((row) => row.jobId), ['audit-m']);
    assert.equal(parsed.stranded[0].remoteState, 'landed');
  });

  test('a mirror whose integrator jobs are NOT terminal exits 0 (nothing is stranded)', () => {
    const root = store('forward-audit-clean-');
    mirrorJob(root, { id: 'audit-ok', integratorJobId: 'audit-int-inflight' });
    integratorJob(root, { id: 'audit-int-inflight', state: 'in_progress', originalJobId: 'audit-ok' });

    const { code, stdout } = runAudit(['--json', '--root', root]);

    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).strandedCount, 0);
  });

  test('an integrator root reports "not a mirror" and exits 0', () => {
    const root = store('forward-audit-integrator-');
    // Integrator-side records only: `forwarded.originalJobId`, never `forwarded.integratorJobId`.
    integratorJob(root, { id: 'int-1', state: 'landed', originalJobId: 'mirror-a' });
    integratorJob(root, { id: 'int-2', state: 'parked_conflict', originalJobId: 'mirror-b' });

    const { code, stdout } = runAudit(['--json', '--root', root]);
    const parsed = JSON.parse(stdout);

    assert.equal(code, 0, 'an integrator is not a mirror: 0 stranded local jobs');
    assert.equal(parsed.mirror, false);
    assert.equal(parsed.strandedCount, 0);
    assert.equal(parsed.integratorSideJobs, 2);

    // The human form says it in words, too.
    const human = runAudit(['--root', root]);
    assert.equal(human.code, 0);
    assert.match(human.stdout, /not a mirror/);
  });

  test('a live mirror whose integrator record is elsewhere is honest: `unknown`, never a claimed clean', () => {
    const root = store('forward-audit-unknown-');
    mirrorJob(root, { id: 'audit-remote', integratorJobId: 'not-in-this-root' });

    const { code, stdout } = runAudit(['--json', '--root', root]);
    const parsed = JSON.parse(stdout);

    // The mirror has one forwarded record, but the integrator's own job is not in THIS root — so no
    // terminal state is visible and nothing is reported as stranded (the audit does not cry wolf).
    assert.equal(code, 0);
    assert.equal(parsed.mirror, true);
    assert.equal(parsed.mirrorSideJobs, 1);
    assert.equal(parsed.strandedCount, 0);
    // ...and the row is REPORTED as uncheckable, so the zero above is not read as "verified clean".
    assert.deepEqual(parsed.unknown.map((row) => row.jobId), ['audit-remote']);

    const human = runAudit(['--root', root]);
    assert.match(human.stdout, /uncheckable here/);
  });
});

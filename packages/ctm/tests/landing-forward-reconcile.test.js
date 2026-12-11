'use strict';
// Acceptance: a forwarded outcome is never lost.
//
// THE CONTRACT. A mirror's forward is push-only: `forward-op.js#FORWARD_STAGES` has no outcome stage,
// so a local job leaves `forwarded` only by PULL — and both old pullers (`land wait`'s 4 h loop and the
// rewake hook's 12 h) die with the submitting process. The incident's job sat `forwarded` for 29 h
// while its integrator job was `parked_conflict` at +24 h. The follower gives the outcome a reader that
// outlives the session: the mirror's own follower tick calls the SAME `syncForwardedOnce` the dead
// pullers called, for every handed-off job.
//
// WHAT THIS FILE OWNS. The sweep arm (`replayAllPendingForwards`), the hold arm added to
// `syncForwardedOnce`, the `observedAt`/`integratorRev` stamps, the `CTM_LANDING_FORWARD_RECONCILE`
// kill switch, and the ledger row the sweep writes. The integrator is a fake transport (`deps.transport`
// — the existing seam), so the whole file is: a scratch landing store under os.tmpdir(), one job file
// per case, and no git, no ssh, no child process, no port, no clock.
//
// THE INCIDENT, PRE-FIX vs POST-FIX. The regression test: one sweep call with the integrator's
// answer injected moves the local job to terminal, and the sweep is the only mover — nothing here runs
// `land wait` or the rewake hook. The last test in the file turns the arm OFF
// (`CTM_LANDING_FORWARD_RECONCILE=0`, i.e. exactly the pre-fix code path) and shows the job staying
// `forwarded` for ever: that is the failure this check exists to prevent.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const forward = require('../lib/landing/forward');
const queue = require('../lib/landing/queue');

// --- the scratch landing store -------------------------------------------------------------------

const ROOTS = [];
after(() => {
  for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'landing-reconcile-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ROOTS.push(root);
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  return root;
}

function ctxOf(root) {
  return { cwd: root, top: root, common: root, root };
}

function writeJob(root, job) {
  fs.writeFileSync(path.join(root, 'jobs', `${job.id}.json`), `${JSON.stringify({ contract: 1, ...job }, null, 2)}\n`);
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

// The transition rows (`from`/`to`), which is what `stats.js#isTransition` counts — the sweep must
// never add a second one for the same job.
function transitionRows(root) {
  return metricRows(root).filter((row) => typeof row.to === 'string');
}

/**
 * A job on disk exactly as `land submit` on a MIRROR leaves it: state `forwarded` (or `forwarding`
 * for a parked packet), OUT of `queue.json`'s order, carrying the integrator's own job id — the one
 * fact the read-back needs. `at` is an hour ago so the ledger row's `seconds` is a real latency.
 */
function handedOff(root, { id, state = 'forwarded', extra = {} } = {}) {
  writeJob(root, {
    id,
    repo: path.join(root, '..'),
    branch: `lane/${id}`,
    tip: 'a'.repeat(40),
    title: `${id}: fixture`,
    submittedBy: { session: 'sess-m', pid: process.pid, cwd: root },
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
    forwarded: { integrator: 'integrator-host', integratorJobId: `remote-${id}`, base: 'b'.repeat(40), at: new Date(Date.now() - 3600_000).toISOString(), proofs: 0 },
    ...extra,
  });
  return id;
}

/**
 * The transport seam, keyed by the integrator's job id: `syncForwardedOnce` reads a job's state
 * through `transport.inspect({ repo, jobId })` exactly as the pool link and the ssh carrier both do,
 * so one entry per job is all a case needs. An `Error` value is THROWN (a transport fault).
 */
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

function sweep(root, byJobId) {
  return forward.replayAllPendingForwards(ctxOf(root), depsFor(byJobId));
}

/** Run `fn` with stderr captured, the way `land sync` runs the sweep through its own `progress`. */
async function withStderr(fn) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    return { value: await fn(), stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

describe('the mirror reconciles a handed-off job on its own tick', () => {
  // THE INCIDENT'S REGRESSION TEST. A local job in `forwarded` whose integrator job is
  // terminal reaches that terminal state after ONE sweep call, with the sweep as the only mover (no
  // `land wait`, no rewake hook — nothing else in this file runs).
  test('one sweep call makes a forwarded job terminal from the integrator\'s own answer', async () => {
    const root = store();
    const id = handedOff(root, { id: 'job-a' });
    const train = 'c'.repeat(40);

    const results = await sweep(root, { [`remote-${id}`]: { id: `remote-${id}`, state: 'landed', train } });

    assert.equal(results.length, 1, 'the sweep reports what it saw for the one handed-off job');
    assert.equal(results[0].jobId, id);
    assert.equal(results[0].terminal, true);

    const job = jobOf(root, id);
    assert.equal(job.state, 'landed', 'the local record is terminal: the outcome came back');
    assert.equal(job.forwarded.remoteState, 'landed');
    assert.equal(job.forwarded.landedCommit, train, 'the commit the integrator landed is recorded');
    assert.match(job.forwarded.observedAt, /^\d{4}-\d{2}-\d{2}T/, 'the observation is stamped');
    assert.deepEqual(queue.readQueue(root).order, [], 'a settled forward is still not runnable here');
  });

  // The state the incident actually produced: the integrator job was PARKED, and the mirror
  // never heard. `parked_conflict` is in TERMINAL_STATES, so the same arm carries it back.
  test('an integrator job parked_conflict reaches the mirror as parked_conflict (rc 3, not success)', async () => {
    const root = store();
    const id = handedOff(root, { id: 'job-b' });

    await sweep(root, { [`remote-${id}`]: { id: `remote-${id}`, state: 'parked_conflict' } });

    const job = jobOf(root, id);
    assert.equal(job.state, 'parked_conflict');
    assert.equal(job.forwarded.remoteState, 'parked_conflict');
    assert.equal(forward.exitCodeForState(job.state), 3, 'a park is not success');
    assert.equal(job.forwarded.remoteHold, undefined, 'a parked job is an outcome, not a hold');
  });

  // The ordering. `isHandedOff` covers `forwarding` too, so the `continue` on the parked arm
  // is the ONLY thing keeping a parked packet out of the read-back arm. The transport here throws if
  // it is ever reached: the assertion is "it was not".
  test('a forwardPending job is the parked arm\'s — never double-processed by the sweep', async () => {
    const root = store();
    const id = handedOff(root, {
      id: 'job-c',
      state: 'forwarding',
      extra: {
        forwardPending: {
          bundlePath: path.join(root, 'forward-outbox', 'job-c', 'bundle'),
          packetPath: path.join(root, 'forward-outbox', 'job-c', 'packet.json'),
          base: 'b'.repeat(40),
          firstAttemptAt: queue.nowIso(),
          lastAttemptAt: queue.nowIso(),
          attempts: 1,
          lastError: null,
          nextAttemptAt: new Date(Date.now() + 3600_000).toISOString(),
          staleNotified: false,
        },
      },
    });
    let reads = 0;
    const transport = { async inspect() { reads += 1; throw new Error('the reconcile arm must not read a parked job'); } };

    const results = await forward.replayAllPendingForwards(ctxOf(root), { transport, integratorRepo: '/srv/example/tools' });

    assert.equal(reads, 0, 'the parked arm owns this job; its outcome is never read back as one');
    assert.deepEqual(results, [{ jobId: id, pending: true, throttled: true }], 'exactly one disposition, from the parked arm');
    const job = jobOf(root, id);
    assert.equal(job.state, 'forwarding', 'still parked — the sweep changed nothing');
    assert.equal(job.forwarded.remoteState, undefined);
  });

  // A HELD integrator job is information the mirror used to drop (the incident's
  // bare `forwarded` for 29 h). The hold lands on the local record, and the local job stays
  // non-terminal: a hold is not a landing.
  test('a held integrator job writes forwarded.remoteHold and the local job stays non-terminal', async () => {
    const root = store();
    const id = handedOff(root, { id: 'job-d' });
    const since = '2026-11-17T00:00:00.000Z';
    const hold = { reason: 'conflict', paths: ['a.txt', 'b.txt'], base: 'd'.repeat(40), since };

    await sweep(root, {
      [`remote-${id}`]: { id: `remote-${id}`, state: 'queued', hold },
    });

    const job = jobOf(root, id);
    assert.equal(job.state, 'forwarded', 'a hold is not a landing: the local job is NOT terminal');
    assert.equal(queue.isTerminal(job), false);
    assert.deepEqual(job.forwarded.remoteHold, { reason: 'conflict', paths: ['a.txt', 'b.txt'], base: 'd'.repeat(40) });
    assert.equal(job.forwarded.remoteState, 'queued');
    // WHEN it was observed, and WHICH integrator revision it was observed at (the hold's own
    // transition time is the integrator's revision here).
    assert.match(job.forwarded.observedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(job.forwarded.integratorRev, `queued@${since}`);
    // The reader already put in place renders it, from the record alone. The cell
    // now names WHAT the integrator held on — the conflict paths `remoteHoldCarry` copied — not merely
    // that it is held.
    assert.equal(
      queue.stateCell(job, Date.parse(job.forwarded.observedAt)),
      `forwarded -> integrator-host #remote-${id} (0m), HELD (remote: conflict on a.txt, b.txt)`,
    );
    // The same ledger a human already reads, discriminated by `phase` — one row, and it is not a
    // transition (no `to`), because a hold is not a state change.
    const rows = metricRows(root);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event, 'forwarded');
    assert.equal(rows[0].phase, 'reconcile');
    assert.equal(rows[0].remoteState, 'queued');
    assert.equal(rows[0].jobId, id);
    assert.equal(rows[0].integratorJobId, `remote-${id}`);
    assert.ok(Number.isFinite(rows[0].seconds) && rows[0].seconds >= 0, `seconds=${rows[0].seconds}`);
    assert.equal(rows[0].to, undefined);
  });

  // The integrator's conflict hold names the base AND the ref it lives on, and the mirror's OWN job records
  // BOTH. The base half already travelled; `targetRef` is what wires
  // through — the integrator's holder writes it (lib/landing/queue-holds.js#holdJobLocked) and the
  // mirror copies it with the ONE carry builder (`remoteHoldCarry`), so the author on THIS box is told
  // what to merge, not only which paths collided.
  test('a held integrator job puts its {base, targetRef} on the mirror\'s own job', async () => {
    const root = store();
    const id = handedOff(root, { id: 'job-e' });
    const base = 'd'.repeat(40);
    const hold = { reason: 'conflict', paths: ['a.txt'], base, targetRef: 'refs/heads/main', since: '2026-11-17T00:00:00.000Z' };

    await sweep(root, { [`remote-${id}`]: { id: `remote-${id}`, state: 'queued', hold } });

    const job = jobOf(root, id);
    assert.equal(job.state, 'forwarded');
    assert.deepEqual(
      job.forwarded.remoteHold,
      { reason: 'conflict', paths: ['a.txt'], base, targetRef: 'refs/heads/main' },
      'both halves of the payload reach the mirror\'s own job',
    );
    // An integrator whose hold names no target ref — an older binary, or a `gate_failed`/`known_red`
    // hold, which names no conflict at all — yields the EXACT record the sweep wrote: no new keys, so no
    // reader downstream is handed an `undefined`.
    const olderRoot = store();
    const older = handedOff(olderRoot, { id: 'job-e-old' });
    await sweep(olderRoot, {
      [`remote-${older}`]: { id: `remote-${older}`, state: 'queued', hold: { reason: 'conflict', paths: ['a.txt'], base: 'e'.repeat(40) } },
    });
    assert.deepEqual(
      jobOf(olderRoot, older).forwarded.remoteHold,
      { reason: 'conflict', paths: ['a.txt'], base: 'e'.repeat(40) },
      'an integrator from before this change keeps the byte-identical record',
    );
  });

  // A transport fault on ONE job is reported (stderr, in the existing idiom, plus the
  // existing transient/permanent classifier) and the sweep CONTINUES: the next job still reconciles.
  test('a transport fault is reported with its class and does not stop the sweep', async () => {
    const root = store();
    const bad = handedOff(root, { id: 'job-1-bad' });
    const good = handedOff(root, { id: 'job-2-good' });
    const boom = Object.assign(new Error('ssh: connect to host integrator-host port 22: No route to host'), { code: 'integrator_unreachable' });
    const byJobId = {
      [`remote-${bad}`]: boom,
      [`remote-${good}`]: { id: `remote-${good}`, state: 'landed', train: 'e'.repeat(40) },
    };

    const { value: results, stderr } = await withStderr(() => sweep(root, byJobId));

    const failed = results.find((entry) => entry.jobId === bad);
    assert.ok(failed, 'the fault is in the sweep\'s results, never swallowed');
    assert.equal(failed.failed, true);
    assert.equal(failed.transient, true, 'integrator_unreachable is the transient class: next tick retries');
    assert.equal(failed.error.code, 'integrator_unreachable');
    assert.match(stderr, new RegExp(`forward reconcile for ${bad} failed \\(integrator_unreachable\\)`));
    // ...and the sweep moved on: the OTHER job reached its terminal state in the same call.
    assert.ok(results.some((entry) => entry.jobId === good && entry.terminal === true));
    assert.equal(jobOf(root, good).state, 'landed');
    assert.equal(jobOf(root, bad).state, 'forwarded', 'a read fault is not the job\'s verdict');
  });

  // Idempotence. Running the sweep twice writes the same values and appends no second
  // transition row; the second look at an unchanged integrator revision appends no row at all.
  test('running the sweep twice writes the same values and appends no second row', async () => {
    const root = store();
    const id = handedOff(root, { id: 'job-f' });
    const byJobId = { [`remote-${id}`]: { id: `remote-${id}`, state: 'queued', hold: { reason: 'conflict', paths: ['x.txt'], base: 'f'.repeat(40), since: '2026-11-17T00:00:00.000Z' } } };

    await sweep(root, byJobId);
    const first = jobOf(root, id);
    const rowsAfterFirst = metricRows(root);
    assert.equal(rowsAfterFirst.length, 1, 'the first observation is news');

    await sweep(root, byJobId);
    const second = jobOf(root, id);

    assert.deepEqual(second.forwarded.remoteHold, first.forwarded.remoteHold, 'the same values');
    assert.equal(second.forwarded.remoteState, first.forwarded.remoteState);
    assert.equal(second.forwarded.integratorRev, first.forwarded.integratorRev);
    assert.equal(second.state, first.state);
    assert.deepEqual(metricRows(root), rowsAfterFirst, 'an unchanged observation appends nothing');
    assert.deepEqual(transitionRows(root), [], 'a hold is not a transition: no from/to row at all');
  });

  test('a terminal outcome is written once — the second sweep does not even read the integrator', async () => {
    const root = store();
    const id = handedOff(root, { id: 'job-t' });
    let reads = 0;
    const transport = {
      async inspect({ jobId }) {
        reads += 1;
        return { status: 0, stdout: `${JSON.stringify({ contract: 1, job: { id: jobId, state: 'landed', train: '9'.repeat(40) } })}\n`, stderr: '' };
      },
    };
    const deps = { transport, integratorRepo: '/srv/example/tools' };

    await forward.replayAllPendingForwards(ctxOf(root), deps);
    const afterFirst = transitionRows(root);
    assert.equal(afterFirst.length, 1, 'exactly one transition row, written by the queue\'s own finishJob');

    const secondResults = await forward.replayAllPendingForwards(ctxOf(root), deps);
    assert.equal(reads, 1, 'the job is terminal now: it is not a handed-off job any more');
    assert.deepEqual(secondResults, [], 'nothing to reconcile');
    assert.deepEqual(transitionRows(root), afterFirst, 'no second transition row');
  });

  // The kill switch (lib/env-flags.js). Default ON: the tests above reach the integrator with no
  // environment set. With the flag OFF the sweep is exactly the pre-fix mirror — which is the incident:
  // a local job whose integrator job is terminal, sitting `forwarded` for ever.
  test('flag: CTM_LANDING_FORWARD_RECONCILE=0 restores the pre-fix mirror (the incident)', async () => {
    const root = store();
    const id = handedOff(root, { id: 'job-off' });
    const previous = process.env.CTM_LANDING_FORWARD_RECONCILE;
    process.env.CTM_LANDING_FORWARD_RECONCILE = '0';
    let results;
    try {
      results = await sweep(root, { [`remote-${id}`]: { id: `remote-${id}`, state: 'parked_conflict' } });
    } finally {
      if (previous === undefined) delete process.env.CTM_LANDING_FORWARD_RECONCILE;
      else process.env.CTM_LANDING_FORWARD_RECONCILE = previous;
    }

    assert.deepEqual(results, [], 'the arm is off');
    const job = jobOf(root, id);
    assert.equal(job.state, 'forwarded', 'the integrator job is terminal and the mirror never hears');
    assert.equal(job.forwarded.remoteState, undefined);
    assert.deepEqual(metricRows(root), [], 'and nothing is written to the ledger');
  });

  test('the flag is registered through lib/env-flags.js, default ON in source', () => {
    const envFlags = require('../lib/env-flags');
    const entry = envFlags.listFlags().find((flag) => flag.name === 'CTM_LANDING_FORWARD_RECONCILE');
    assert.ok(entry, 'registered, so the kill switch is discoverable');
    assert.equal(entry.kind, 'bool');
    assert.equal(entry.default, true);
    // Read through the one truthiness parser: only a falsy token turns it off.
    assert.equal(envFlags.landingForwardReconcileEnabled(), true);
    process.env.CTM_LANDING_FORWARD_RECONCILE = 'false';
    try {
      assert.equal(envFlags.landingForwardReconcileEnabled(), false);
    } finally {
      delete process.env.CTM_LANDING_FORWARD_RECONCILE;
    }
  });
});

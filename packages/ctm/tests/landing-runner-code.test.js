'use strict';
// Acceptance cases:
// a runner must run the landing code MAIN advertises, and the record must SAY which code it ran.
//
//   * every take writes `runnerCodeRev` (the revision this process loaded) — on the job record
//          and on the take's metrics row (`to: 'in_progress'`), together with `runnerCodeStale`
//          (`queueWaitMs` / `verifierWaitMs` ride along on the record).
//   * a runner whose revision is not main's for longer than `LAND_STALE_CODE_ALERT_S`
//          (default 900 s) records ONE `runner_code_stale` alarm row naming both revisions and stops
//          taking — through the SAME hand-off exit `shouldHandOff` already used.
//   * a take by a runner whose code was ALREADY behind main records that staleness ON THE JOB
//          so a terminal red produced
//          from it names the stale runner instead of leaving a metrics row to be correlated.
//   * the data carries the revision DELTA — the runner's revision beside main's (`mainCodeRev`)
//          — on the job record and on the take's row, so a reader prints it without re-deriving it.
//
// Everything here is a scratch landing root under os.tmpdir() plus a FAKED clock and a FAKED
// revision pair: no git, no gate, no runner process, no real landing state. (The breach —
// seven takes of one job on pre-cap code, the counter still reading 1 — is exactly what the
// field makes self-evident after the fact, and the case drives the revision by hand.)

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const drainSettle = require('../lib/landing/drain-settle');

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort cleanup of a scratch directory this file created */
    }
  }
});

function mkRoot(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `landing-runner-code-${name}-`));
  tmpDirs.push(dir);
  return dir;
}

// A queued job, written through the real enqueue path (the canonical order and the canonical
// `timestamps.queued` the take's `queueWaitMs` is measured from).
function seedJob(root, index, { branch = `rc/${index}` } = {}) {
  const id = String(index).padStart(6, '0');
  queue.enqueue(root, {
    id,
    branch,
    tip: `tip${index}`,
    state: 'queued',
    title: branch,
    priority: 'normal',
    submittedBy: { session: 'runner-code-test', kind: 'test' },
    timestamps: { queued: queue.nowIso() },
  });
  return id;
}

// Every metrics row this job appears in, as parsed objects (a transition row or a named event).
function metricRows(root, id) {
  let names = [];
  try {
    names = fs.readdirSync(queue.metricsDir(root)).filter((name) => name.endsWith('.jsonl')).sort();
  } catch (error) {
    /* expected: nothing has been recorded in this scratch root yet */
    return [];
  }
  const rows = [];
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(queue.metricsDir(root), name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let entry = null;
      try {
        entry = JSON.parse(line);
      } catch (error) {
        /* expected: a torn trailing line (a writer mid-append) is not a row */
        continue;
      }
      if (entry && entry.jobId === id) rows.push(entry);
    }
  }
  return rows;
}

// The environment is touched only inside a case, and restored before it returns.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// A drain observer with a FAKED clock, a FAKED revision pair and a FAKED verifier — the three inputs
// need to be driven by hand.
function fakeSettle({ startRev = 'runner-rev-1', clock = { ms: 0 }, rows = [], lines = [], verifierTip = { value: null } } = {}) {
  const settle = drainSettle.createDrainSettle({
    startRev,
    root: '/scratch/landing',
    progress: (line) => lines.push(line),
    appendMetric: (root, row) => rows.push(row),
    verifierInFlight: () => verifierTip.value,
    now: () => clock.ms,
    nowIso: () => new Date(clock.ms).toISOString(),
  });
  return { settle, clock, rows, lines };
}

describe('every take names the revision that performed it', () => {
  test('the job record and the take metrics row carry runnerCodeRev, the row carries runnerCodeStale', () => {
    const root = mkRoot('take');
    const id = seedJob(root, 1);
    const [taken] = queue.takeNextBatch(root, {
      targetTip: 'main-tip',
      runnerCodeRev: 'lib-tree:cli-blob',
      runnerCodeStale: true,
      verifierWaitMs: 1234,
    });

    assert.strictEqual(taken.id, id);
    assert.strictEqual(taken.runnerCodeRev, 'lib-tree:cli-blob', 'the record names the code that ran the take');
    assert.strictEqual(taken.verifierWaitMs, 1234, 'the verifier wait this take served');
    assert.strictEqual(typeof taken.queueWaitMs, 'number', 'the time this job spent queued');
    assert.ok(taken.queueWaitMs >= 0);

    const row = metricRows(root, id).find((entry) => entry.to === 'in_progress');
    assert.ok(row, `the take row exists: ${JSON.stringify(metricRows(root, id))}`);
    assert.strictEqual(row.runnerCodeRev, 'lib-tree:cli-blob', 'the take row carries the revision');
    assert.strictEqual(row.runnerCodeStale, true, 'and whether it was already behind main');
    assert.strictEqual(queue.readJob(root, id).runnerCodeRev, 'lib-tree:cli-blob', 'the record on disk agrees');
  });

  test('a caller that knows no revision records null — "cannot tell", never a guess at main\'s', () => {
    const root = mkRoot('unknown');
    const id = seedJob(root, 1);
    const [taken] = queue.takeNextBatch(root, { targetTip: 'main-tip' });
    assert.strictEqual(taken.runnerCodeRev, null);
    const row = metricRows(root, id).find((entry) => entry.to === 'in_progress');
    assert.strictEqual(row.runnerCodeRev, null);
    assert.strictEqual(row.runnerCodeStale, false);
  });
});

describe('a stale-runner take says so, and carries the revision delta', () => {
  test('the JOB record carries runnerCodeStale and mainCodeRev beside runnerCodeRev (and so does the row)', () => {
    const root = mkRoot('stale-take');
    const id = seedJob(root, 1);
    const [taken] = queue.takeNextBatch(root, {
      targetTip: 'main-tip',
      runnerCodeRev: 'lib-tree:stale-blob',
      runnerCodeStale: true,
      mainCodeRev: 'lib-tree:main-blob',
    });

    assert.strictEqual(taken.runnerCodeRev, 'lib-tree:stale-blob');
    assert.strictEqual(taken.runnerCodeStale, true, 'the JOB says its take ran stale code');
    assert.strictEqual(taken.mainCodeRev, 'lib-tree:main-blob', 'and names what it was behind');
    const onDisk = queue.readJob(root, id);
    assert.strictEqual(onDisk.runnerCodeStale, true, 'the record on disk agrees');
    assert.strictEqual(onDisk.mainCodeRev, 'lib-tree:main-blob');

    const row = metricRows(root, id).find((entry) => entry.to === 'in_progress');
    assert.strictEqual(row.runnerCodeStale, true, 'the take row carries the same flag');
    assert.strictEqual(row.mainCodeRev, 'lib-tree:main-blob', '... and the same delta');
  });

  test('a caller that knows no revision records "cannot tell" for main\'s too — never a guess', () => {
    const root = mkRoot('stale-unknown');
    const id = seedJob(root, 1);
    const [taken] = queue.takeNextBatch(root, { targetTip: 'main-tip' });
    assert.strictEqual(taken.runnerCodeStale, false);
    assert.strictEqual(taken.mainCodeRev, null);
    const row = metricRows(root, id).find((entry) => entry.to === 'in_progress');
    assert.strictEqual(row.mainCodeRev, null);
  });

  test('a terminal RED from a stale-runner take names the stale runner that produced it', () => {
    const root = mkRoot('stale-terminal');
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, {
      targetTip: 'main-tip',
      runnerCodeRev: 'lib-tree:stale-blob',
      runnerCodeStale: true,
      mainCodeRev: 'lib-tree:main-blob',
    });

    // The ONE terminal path every red leaves through (`finishJob` -> `finishJobLocked`), driven here
    // exactly as the runner drives it.
    const taken = queue.readJob(root, id);
    const terminal = queue.finishJob(root, id, {
      state: 'failed',
      verdict: 'FAIL',
      reason: 'gate_red',
      timestamps: { ...taken.timestamps, gated: queue.nowIso() },
    }, { gateSeconds: 42 });

    assert.strictEqual(terminal.state, 'failed');
    assert.strictEqual(terminal.runnerCodeStale, true, 'the red names the stale runner that gated it');
    assert.strictEqual(terminal.runnerCodeRev, 'lib-tree:stale-blob');
    assert.strictEqual(terminal.mainCodeRev, 'lib-tree:main-blob', 'the delta survives to the terminal record');
    assert.strictEqual(queue.readJob(root, id).runnerCodeStale, true, 'the record on disk is the terminal one');
    assert.ok(metricRows(root, id).some((entry) => entry.to === 'failed'), 'the terminal row was written');
  });

  test('the start cap\'s terminal red carries the flag too (the terminal write inside the take)', () => {
    const root = mkRoot('stale-capped');
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, {
      targetTip: 'main-tip',
      runnerCodeRev: 'lib-tree:stale-blob',
      runnerCodeStale: true,
      mainCodeRev: 'lib-tree:main-blob',
    });
    // The take's own record, back in the queue with its one start already spent — a job re-queued
    // WITHOUT a refund (the requeue paths that carry a verdict about this job's own code).
    const taken = queue.readJob(root, id);
    queue.writeJob(root, { ...taken, state: 'queued', timestamps: { ...taken.timestamps, started: undefined } });

    withEnv('LAND_MAX_UNCHANGED_STARTS', '1', () => {
      const drawn = queue.takeNextBatch(root, { targetTip: 'main-tip' });
      assert.deepStrictEqual(drawn, [], 'the capped job is not taken again');
    });

    const record = queue.readJob(root, id);
    assert.strictEqual(record.state, 'failed');
    assert.strictEqual(record.reason, 'retry_exhausted');
    assert.strictEqual(record.runnerCodeStale, true, 'the cap red names the stale runner too');
    assert.strictEqual(record.runnerCodeRev, 'lib-tree:stale-blob');
    assert.strictEqual(record.mainCodeRev, 'lib-tree:main-blob');
  });
});

describe('a stale runner alarms once and stops (faked revisions)', () => {
  test('stale past LAND_STALE_CODE_ALERT_S writes ONE alarm row with both revisions and stops', () => {
    const { settle, clock, rows, lines } = fakeSettle();
    assert.strictEqual(drainSettle.staleAlertSeconds(), 900, 'the source default');

    const fresh = settle.observe('runner-rev-1');
    assert.strictEqual(fresh.stop, false, 'our own revision is not stale');
    assert.strictEqual(fresh.fields.runnerCodeStale, false);

    const first = settle.observe('main-rev-2');
    assert.strictEqual(first.stop, true, 'main moved under this runner');
    assert.strictEqual(first.alarm, false, 'not yet — the alert window has not passed');
    assert.strictEqual(first.line, drainSettle.HANDOFF_LINE, 'the stop is the existing hand-off sentence');
    assert.strictEqual(first.fields.runnerCodeRev, 'runner-rev-1');
    assert.strictEqual(first.fields.runnerCodeStale, true, 'the take row would say so');
    assert.strictEqual(rows.length, 0, 'nothing alarmed yet');

    clock.ms = 899000;
    assert.strictEqual(settle.observe('main-rev-2').alarm, false, 'just under the window');
    clock.ms = 900001;
    const alarm = settle.observe('main-rev-2');
    assert.strictEqual(alarm.stop, true);
    assert.strictEqual(alarm.alarm, true, 'the window has passed');
    assert.strictEqual(rows.length, 1, 'exactly one alarm row');
    assert.strictEqual(rows[0].event, 'runner_code_stale');
    assert.strictEqual(rows[0].runnerCodeRev, 'runner-rev-1');
    assert.strictEqual(rows[0].mainCodeRev, 'main-rev-2');
    assert.strictEqual(rows[0].staleSeconds, 900);

    clock.ms = 2000000;
    assert.strictEqual(settle.observe('main-rev-2').alarm, false, 'the alarm is written once per process');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(settle.observe('main-rev-2').defer, false, 'a stale runner is never deferred');

    // The measurement: main's revision beside ours, ONCE for the pair — the transition, not a
    // heartbeat (five observations, two distinct pairs).
    assert.deepStrictEqual(lines, [
      'landing code revision: runner runner-rev-1 main runner-rev-1',
      'landing code revision: runner runner-rev-1 main main-rev-2',
    ]);
  });

  test('the revision line reports a transition: first observation, then only when the pair moves', () => {
    const { settle, lines } = fakeSettle();
    settle.observe('runner-rev-1');
    settle.observe('runner-rev-1');
    settle.observe(null); // "cannot tell" is a pair of its own
    settle.observe(null);
    settle.observe('runner-rev-1');
    settle.observe('main-rev-9'); // main moved
    settle.observe('main-rev-9');
    assert.deepStrictEqual(lines, [
      'landing code revision: runner runner-rev-1 main runner-rev-1',
      'landing code revision: runner runner-rev-1 main unknown',
      'landing code revision: runner runner-rev-1 main runner-rev-1',
      'landing code revision: runner runner-rev-1 main main-rev-9',
    ]);
  });

  test('a revision that catches up (or cannot be read) clears the window instead of alarming', () => {
    const { settle, clock, rows } = fakeSettle();
    clock.ms = 5000000;
    assert.strictEqual(settle.observe('main-rev-2').stop, true);
    clock.ms = 5000001;
    assert.strictEqual(settle.observe('main-rev-2').stop, true);
    clock.ms = 5000002;
    const caughtUp = settle.observe('runner-rev-1');
    assert.strictEqual(caughtUp.stop, false, 'main is ours again');
    assert.strictEqual(caughtUp.fields.runnerCodeStale, false);
    assert.strictEqual(rows.length, 0, 'nothing alarmed');
    // "cannot tell" (no git, no HEAD) is never a hand-off, however long it lasts.
    clock.ms = 60000000;
    assert.strictEqual(settle.observe(null).stop, false);
    assert.strictEqual(settle.observe(null).fields.runnerCodeStale, false);
    assert.strictEqual(rows.length, 0);
  });

  test('the alert window is LAND_STALE_CODE_ALERT_S, read per call (invalid values keep the default)', () => {
    withEnv('LAND_STALE_CODE_ALERT_S', '1', () => {
      assert.strictEqual(drainSettle.staleAlertSeconds(), 1);
      const { settle, clock, rows } = fakeSettle();
      assert.strictEqual(settle.observe('main-rev-2').alarm, false);
      clock.ms = 1500;
      assert.strictEqual(settle.observe('main-rev-2').alarm, true, '1 s is the window');
      assert.strictEqual(rows.length, 1);
    });
    withEnv('LAND_STALE_CODE_ALERT_S', 'not-a-number', () => {
      assert.strictEqual(drainSettle.staleAlertSeconds(), 900);
    });
    assert.strictEqual(process.env.LAND_STALE_CODE_ALERT_S, undefined, 'and the flag is not left set');
  });
});

describe('the observer is the ONE place the revision decides', () => {
  test('land.js reaches the hand-off through drain-settle, and still through a single exit', () => {
    const land = fs.readFileSync(require.resolve('../bin/land.js'), 'utf8');
    assert.match(land, /const settle = drainSettle\.createDrainSettle\(/, 'the loop builds one observer');
    assert.match(land, /const take = settle\.observe\(landingCodeRevision\(mainWorktreeOf\(ctx\.cwd\)\)\)/, 'once per iteration');
    assert.match(land, /if \(take\.stop\) \{ progress\(take\.line\); handOff = true; break; \}/,
      'the stop is the pre-existing handOff/break path — no second exit, and never deferred');
    // The stop is honoured BEFORE the take, and the idle branch honours it too.
    assert.strictEqual((land.match(/handOff = true/g) || []).length, 2, 'two hand-off sites: before the take, and the idle branch');
  });
});

// Every `land run` progress line carries an
// ISO-8601 timestamp prefix, so the no-runner window per hand-off is measurable from the runner log.
// The stamp is the ONLY format change — the text after it is byte-identical to the old `land: <line>`.
describe('progressLine stamps every runner progress line', () => {
  const { progressLine } = require('../lib/landing/runner-code');
  const STAMPED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) land: /;

  test('a pinned clock renders exactly `<iso> land: <line>`', () => {
    const now = Date.parse('2020-01-02T03:04:05.678Z');
    assert.strictEqual(progressLine('drained 3 job(s)', now), '2020-01-02T03:04:05.678Z land: drained 3 job(s)');
  });

  test('the tail after the stamp is byte-identical to the old un-stamped line', () => {
    const line = 'train train-01abc: admission tests PASS in 4.2s (cached 1, executed 2)';
    const rendered = progressLine(line, Date.parse('2026-01-02T03:04:05.006Z'));
    const m = STAMPED.exec(rendered);
    assert.ok(m, `expected an ISO-8601 prefix: ${rendered}`);
    assert.strictEqual(rendered.slice(m[0].length), line, 'the message itself is unchanged');
    assert.strictEqual(`${m[1]} land: ${line}`, rendered);
  });

  test('the default clock is the write moment, still a valid ISO-8601 prefix', () => {
    const before = Date.now();
    const rendered = progressLine('another runner holds the lease (pid 42)');
    const after = Date.now();
    const m = STAMPED.exec(rendered);
    assert.ok(m, `expected an ISO-8601 prefix: ${rendered}`);
    const at = Date.parse(m[1]);
    assert.ok(at >= before && at <= after, `the stamp is the write moment (${m[1]})`);
    assert.strictEqual(rendered.slice(m[0].length), 'another runner holds the lease (pid 42)');
  });

  test('a non-finite clock falls back to now rather than rendering "Invalid Date"', () => {
    const rendered = progressLine('x', NaN);
    assert.match(rendered, STAMPED, rendered);
    assert.ok(!rendered.includes('Invalid Date'), rendered);
  });

  test("rewake-watch's human-line parser still reads a stamped progress line", () => {
    const rewake = require('../lib/landing/rewake-watch');
    const stamped = progressLine('Job 010000000000test is queued at position 5. A newer commit on this branch can be submitted the same way.', Date.parse('2020-01-02T03:04:05.678Z'));
    assert.strictEqual(rewake.jobIdFromText(stamped), '010000000000test');
  });
});

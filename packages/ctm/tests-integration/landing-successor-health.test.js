'use strict';
// A hand-off to a successor that cannot start leaves the landing
// queue with no runner: the runner log carries one `land: error: repo_not_trusted` line and
// exits right after spawn. These cases drive the two questions the fix asks before and after the
// spawn (`lib/landing/successor-health.js`), and pin the two call sites in `bin/land.js` that honour them.
//
// The probe runs REAL child processes: a fixture successor script is what stands in for an
// untrusted main (a world whose `.ctm.json` triggers `repo_not_trusted` cannot
// be built from a scratch repo, because the trust store is CTM's, not the repository's). Every clock and
// every lease/log reader the watch uses is injectable, so no case waits SUCCESSOR_BOUND_MS (20 s) or the
// re-probe window (900 s) for real, and the probe's own bound is passed explicitly.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const health = require('../lib/landing/successor-health');
const drainSettle = require('../lib/landing/drain-settle');
const fixRequest = require('../lib/landing/fix-request');

const CTM_ROOT = path.join(__dirname, '..');
// The repository top: what `mainWorktreeOf(ctx.cwd)` answers in production and what `runnerScriptFor`
// re-roots a script at (never the project directory itself).
const REPO_TOP = path.resolve(CTM_ROOT, '../..');
const tmpDirs = [];

function tmp(prefix = 'fx15a-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a temp dir already removed by a case, or one this process may not own */
    }
  }
});

// A fixture successor: the script a probe is pointed at, in place of main's `bin/land.js`.
function script(file, body) {
  fs.writeFileSync(file, `${body}\n`);
  return file;
}

function ctxFor(root, cwd = root) {
  return { root, cwd };
}

const DIES_UNTRUSTED = "process.stderr.write('land: error: repo_not_trusted: repository /nowhere is not trusted by CTM\\n'); process.exit(1);";
const REFUSES_WITH_EXIT_0 = 'process.stdout.write(JSON.stringify({ contract: 1, config: { ok: false, error: { code: "repo_not_trusted", message: "repository /nowhere is not trusted by CTM" } } }) + "\\n"); process.exit(0);';
const HEALTHY = 'process.stdout.write(JSON.stringify({ contract: 1, queue: { depth: 0 }, config: { ok: true, gates: [] } }) + "\\n"); process.exit(0);';
const SILENT = 'process.exit(0);';
const HANGS = 'setTimeout(() => {}, 60000);';

async function codeReds(root) {
  return (await fixRequest.readFixRequests(root)).filter((row) => row.kind === 'code_red');
}

// --- the probe's two synthetic verdicts -------------------------------

describe('the successor probe', () => {
  test('a successor that dies repo_not_trusted is unhealthy, named with ITS OWN code', async () => {
    const dir = tmp();
    const result = await health.probeSuccessor(ctxFor(dir), { mainDir: dir, script: script(path.join(dir, 'successor.js'), DIES_UNTRUSTED) });
    assert.strictEqual(result.ok, false, 'a successor that cannot load its policy is not healthy');
    assert.strictEqual(result.code, 'repo_not_trusted', 'the successor\'s own error code, never "unparseable"');
    assert.match(result.message, /not trusted by CTM/, 'and its own message');
  });

  test('`config.ok: false` with exit 0 is unhealthy — exit code alone is not a verdict', async () => {
    const dir = tmp();
    const result = await health.probeSuccessor(ctxFor(dir), { mainDir: dir, script: script(path.join(dir, 'refuse.js'), REFUSES_WITH_EXIT_0) });
    assert.strictEqual(result.ok, false, 'cmdStatus CATCHES this refusal and still exits 0');
    assert.strictEqual(result.code, 'repo_not_trusted');
    assert.match(result.message, /not trusted/);
  });

  test('a healthy successor passes (exit 0, parsed JSON, config.ok !== false)', async () => {
    const dir = tmp();
    const result = await health.probeSuccessor(ctxFor(dir), { mainDir: dir, script: script(path.join(dir, 'healthy.js'), HEALTHY) });
    assert.deepStrictEqual(result, { ok: true });
  });

  test('a successor that never answers is bounded, and is not read as healthy', async () => {
    const dir = tmp();
    // The bound is exercised through an INJECTED clock: the probe resolves the moment its deadline
    // promise does, and the never-exiting fixture child is then SIGKILLed — no real wait, and no shrunk
    // production timeout (the probe's own default is untouched).
    const result = await health.probeSuccessor(ctxFor(dir), {
      mainDir: dir,
      script: script(path.join(dir, 'hang.js'), HANGS),
      sleep: async () => {},
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'probe_timeout');
  });

  test('a successor that prints nothing parseable says so', async () => {
    const dir = tmp();
    const result = await health.probeSuccessor(ctxFor(dir), { mainDir: dir, script: script(path.join(dir, 'silent.js'), SILENT) });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'probe_unparseable');
  });

  test('the probe runs the REAL `status --json --read-only` of this checkout and finds it healthy', async () => {
    // The strongest available end-to-end evidence: the exact script `runnerScriptFor` hands a successor,
    // against a real repository, through the same child the gate uses.
    const result = await health.probeSuccessor(ctxFor(REPO_TOP, CTM_ROOT), { mainDir: REPO_TOP, script: health.mainLandScript() });
    assert.deepStrictEqual(result, { ok: true });
  });

  test('the DEFAULT script is what a hand-off would launch — `runnerScriptFor`\'s answer, not this checkout\'s path', () => {
    const { runnerScriptFor } = require('../lib/landing/runner-code');
    // main carries `<ctm>/bin/land.js`, so the re-rooted answer IS main's copy — and it is the same
    // helper (pin included) `spawnRunner` reaches through, never a second spelling of the path.
    assert.strictEqual(health.successorScriptFor(REPO_TOP), runnerScriptFor(REPO_TOP, health.mainLandScript()));
    assert.strictEqual(health.successorScriptFor(REPO_TOP), require.resolve('../bin/land.js'), 'main\'s own copy of this CLI');
    assert.strictEqual(path.isAbsolute(health.mainLandScript()), true);
  });
});

// --- the watch

function launchFor(dir, { log = null, pid = null, failed = false, reason = null } = {}) {
  const logPath = path.join(dir, 'runner.log');
  fs.writeFileSync(logPath, log === null ? '' : log);
  return { mode: 'direct', scope: false, pid, launchPid: pid, unit: null, logPath, failed, reason };
}

describe('the post-spawn watch', () => {
  test('the successor log\'s own `land: error:` line is detected WITHOUT waiting the bound', async () => {
    const dir = tmp();
    let slept = 0;
    const launch = launchFor(dir, { log: 'land: error: repo_not_trusted: repository /nowhere is not trusted by CTM\n' });
    const result = await health.watchSuccessor(ctxFor(dir), launch, { ourToken: 'ours', sleep: async () => { slept += 1; } });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'repo_not_trusted');
    assert.strictEqual(slept, 0, 'a dead successor is not waited for');
  });

  test('a known pid that has exited is detected at once, and never waited for', async () => {
    const dir = tmp();
    let slept = 0;
    const launch = launchFor(dir, { pid: 4242 });
    const result = await health.watchSuccessor(ctxFor(dir), launch, { ourToken: 'ours', isAlive: () => false, sleep: async () => { slept += 1; } });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'successor_exited');
    assert.strictEqual(slept, 0);
  });

  test('a launcher that reported a failed lifecycle never claims to be healthy', async () => {
    const dir = tmp();
    const launch = launchFor(dir, { failed: true, reason: 'exit 1' });
    const result = await health.watchSuccessor(ctxFor(dir), launch, { ourToken: 'ours', sleep: async () => {} });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'successor_launch_failed');
  });

  test('healthy as soon as a DIFFERENT, live token holds the lease', async () => {
    const dir = tmp();
    const result = await health.watchSuccessor(ctxFor(dir), launchFor(dir), {
      ourToken: 'ours', readLease: () => ({ pid: process.pid, token: 'theirs', heartbeatAt: new Date().toISOString() }), isDead: () => false,
    });
    assert.deepStrictEqual(result, { ok: true, token: 'theirs' });
  });

  test('a different-but-DEAD holder is not a healthy successor', async () => {
    const dir = tmp();
    const result = await health.watchSuccessor(ctxFor(dir), launchFor(dir), {
      ourToken: 'ours', readLease: () => ({ pid: process.pid, token: 'theirs' }), isDead: () => true, boundMs: 8,
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'successor_no_claim');
  });

  test('a successor that never claims is unhealthy AT THE BOUND — and the caller re-claims the lease', async () => {
    const dir = tmp();
    const root = path.join(dir, 'landing');
    fs.mkdirSync(root, { recursive: true });
    // An injected clock: `sleep` advances it, so the 20 s bound is crossed in a handful of steps and
    // nothing here waits. The lease stays OURS for the whole watch — the successor never claims.
    let clock = 0;
    let reclaimed = 0;
    const gate = health.createSuccessorGate(ctxFor(root), {
      progress: () => {},
      probe: async () => ({ ok: true }),
      now: () => clock,
      sleep: async () => { clock += health.SUCCESSOR_BOUND_MS; },
      readLease: () => ({ pid: process.pid, token: 'ours' }),
      isDead: () => false,
    });
    const resume = await gate.watch(launchFor(dir), 'ours', () => { reclaimed += 1; return { token: 'reclaimed' }; });
    assert.strictEqual(reclaimed, 1, 'the old runner re-claims the lease rather than leaving the queue bare');
    assert.strictEqual(resume.token, 'reclaimed');
    const reds = await codeReds(root);
    assert.strictEqual(reds.length, 1, 'and one code red records why');
    assert.strictEqual(reds[0].evidence.code, 'successor_unhealthy');
    assert.match(reds[0].evidence.message, /successor_no_claim/);
    // The real watch, with the injected clock (kept beside the gate case so the bound itself is pinned).
    const watch = await health.watchSuccessor(ctxFor(dir), launchFor(dir), {
      ourToken: 'ours', now: () => clock, sleep: async () => { clock += health.SUCCESSOR_BOUND_MS; }, readLease: () => ({ pid: process.pid, token: 'ours' }), isDead: () => false,
    });
    assert.strictEqual(watch.ok, false);
    assert.strictEqual(watch.code, 'successor_no_claim');
    assert.strictEqual(health.SUCCESSOR_BOUND_MS, 2 * require('../lib/landing/lease').LAND_HEARTBEAT_MS, 'the bound is DERIVED from the lease heartbeat');
  });
});

// --- the re-probe cadence

describe('the rejected revision is re-probed, but not on every iteration', () => {
  test('probed once, remembered, re-probed after the stale window and on a new main rev', async () => {
    const root = tmp();
    const previous = process.env.LAND_STALE_CODE_ALERT_S;
    process.env.LAND_STALE_CODE_ALERT_S = '5';
    try {
      let clock = 0;
      const probes = [];
      const lines = [];
      const gate = health.createSuccessorGate(ctxFor(root), {
        now: () => clock,
        progress: (line) => lines.push(line),
        probe: async (rev) => { probes.push(rev); return { ok: false, code: 'repo_not_trusted', message: `repository /nowhere is not trusted (${rev})` }; },
      });
      assert.strictEqual(await gate.rejected('rev-A'), true, 'main moved and its successor cannot serve');
      assert.deepStrictEqual(probes, ['rev-A']);
      assert.strictEqual(lines.length, 1, 'ONE progress line, not one per iteration');
      const reds = await codeReds(root);
      assert.strictEqual(reds.length, 1, 'ONE code red');
      assert.strictEqual(reds[0].evidence.code, 'successor_unhealthy');
      assert.match(reds[0].evidence.message, /repo_not_trusted/, 'the successor\'s own code is named');
      clock = 4000;
      assert.strictEqual(await gate.rejected('rev-A'), true, 'still the same rejected revision');
      assert.deepStrictEqual(probes, ['rev-A'], 'and it is NOT re-probed inside the window');
      assert.strictEqual(lines.length, 1);
      // The window is `drain-settle.js`'s own flag (900 s in source) — a trust write is not a
      // code change, so the revision alone would never have retried it.
      assert.strictEqual(drainSettle.staleAlertSeconds(), 5, 'the gate reads drain-settle\'s window');
      clock = 6001;
      assert.strictEqual(await gate.rejected('rev-A'), true);
      assert.deepStrictEqual(probes, ['rev-A', 'rev-A'], 'the same revision is re-probed after the window');
      assert.strictEqual(lines.length, 2, 'and reports the still-broken successor again');
      clock = 6100;
      assert.strictEqual(await gate.rejected('rev-B'), true, 'a NEW main revision is probed at once');
      assert.deepStrictEqual(probes, ['rev-A', 'rev-A', 'rev-B']);
    } finally {
      if (previous === undefined) delete process.env.LAND_STALE_CODE_ALERT_S;
      else process.env.LAND_STALE_CODE_ALERT_S = previous;
    }
  });

  test('a healthy successor is probed, accepted, and clears the remembered rejection', async () => {
    const root = tmp();
    const answers = [{ ok: false, code: 'repo_not_trusted', message: 'no' }, { ok: true }];
    let calls = 0;
    const gate = health.createSuccessorGate(ctxFor(root), { progress: () => {}, probe: async () => answers[calls++] });
    assert.strictEqual(await gate.rejected('rev-A'), true);
    assert.strictEqual(await gate.rejected('rev-B'), false, 'main moved onto code that can serve');
    assert.strictEqual(gate.state().rejectedRev, null);
    assert.strictEqual(calls, 2);
  });
});

// --- a rejected successor must not stop the loop it sent back into

describe('a rejected revision keeps the runner serving (the stop decision reads the gate)', () => {
  test('a rejection for the OBSERVED rev suppresses the stop, keeps `runnerCodeStale`, and expires', async () => {
    const root = tmp();
    const previous = process.env.LAND_STALE_CODE_ALERT_S;
    process.env.LAND_STALE_CODE_ALERT_S = '5';
    try {
      let clock = 1000;
      const rows = [];
      const probes = [];
      const gate = health.createSuccessorGate(ctxFor(root), {
        now: () => clock,
        progress: () => {},
        probe: async (rev) => { probes.push(rev); return { ok: false, code: 'repo_not_trusted', message: `repository /nowhere is not trusted (${rev})` }; },
      });
      assert.strictEqual(await gate.rejected('REV'), true, 'the hand-off is refused and the rejection remembered');
      assert.strictEqual(gate.rejectionHolds('REV', 1000), true, 'and the synchronous read agrees');
      // The pass the rejection sends the runner back into: it observed main move to REV, the successor
      // for REV is a known failure, so `observe` must NOT stop on that same observation.
      const settle = drainSettle.createDrainSettle({
        startRev: 'OLD', ctx: ctxFor(root), root, progress: () => {}, appendMetric: (r, row) => rows.push(row), now: () => clock, successor: gate,
      });
      const held = settle.observe('REV');
      assert.strictEqual(held.stop, false, 'the runner keeps serving on the code it has');
      assert.strictEqual(held.fields.runnerCodeStale, true, 'and the take STILL says its code is stale');
      assert.strictEqual(held.fields.runnerCodeRev, 'OLD', 'stamped with the code that RAN (the re-entered pass\'s own rev), not main\'s');
      assert.strictEqual(held.line, null, 'nothing to print — the refusal already printed its line');
      assert.strictEqual(held.alarm, false, 'the stale alarm has not crossed its own window yet');
      clock = 4000;
      assert.strictEqual(settle.observe('REV').stop, false, 'still inside the rejection window (probed at 1000)');
      assert.strictEqual(await settle.successorRejected(), false, 'and off a stop path nothing is probed');
      assert.deepStrictEqual(probes, ['REV'], 'exactly one probe so far');
      clock = 7000;
      // Both windows are 5 s from the same clock reading: the stale alarm fires (7 s since the first
      // stale observation) and the rejection has expired (6 s since the probe) — one probe, one stop.
      const expired = settle.observe('REV');
      assert.strictEqual(expired.stop, true, 'the stop comes back once the window expires');
      assert.strictEqual(expired.alarm, true, 'and the ONE stale alarm is written even though stops were suppressed');
      assert.strictEqual(rows.length, 1, 'one alarm row, never one per iteration');
      assert.strictEqual(await settle.successorRejected(), true, 'the finally re-probes (still broken) and re-enters once');
      assert.deepStrictEqual(probes, ['REV', 'REV'], 'one probe per window');
      // The re-entered pass observes main's own revision; the fresh rejection keeps it serving.
      const again = drainSettle.createDrainSettle({ startRev: 'REV', ctx: ctxFor(root), root, progress: () => {}, now: () => clock, successor: gate });
      assert.strictEqual(again.observe('REV').stop, false, 'the re-entered pass serves — no second break, no spin');
      assert.strictEqual(await again.successorRejected(), false, 'and it does not probe again');
      assert.deepStrictEqual(probes, ['REV', 'REV']);
      // A NEW main revision is a new question: no rejection is remembered for it, so it may hand off.
      const fresh = drainSettle.createDrainSettle({ startRev: 'REV', ctx: ctxFor(root), root, progress: () => {}, now: () => clock, successor: gate });
      assert.strictEqual(fresh.observe('REV-B').stop, true, 'a different revision is probed by the finally, not suppressed');
    } finally {
      if (previous === undefined) delete process.env.LAND_STALE_CODE_ALERT_S;
      else process.env.LAND_STALE_CODE_ALERT_S = previous;
    }
  });

  test('a post-spawn failure records the rejection, so the pass it re-enters serves', async () => {
    const root = tmp();
    let clock = 0;
    const gate = health.createSuccessorGate(ctxFor(root), {
      progress: () => {},
      probe: async () => ({ ok: true }),
      successorCodeRevision: () => 'MAIN',
      now: () => clock,
      // A successor that never claims: the watch runs out its bound on the injected clock and fails.
      sleep: async () => { clock += health.SUCCESSOR_BOUND_MS; },
      readLease: () => ({ pid: process.pid, token: 'ours' }),
      isDead: () => false,
    });
    const resume = await gate.watch(launchFor(root), 'ours', () => ({ token: 'reclaimed' }));
    assert.ok(clock > 0, 'the watch ran out its bound, not a real wait (the clock is injected)');
    assert.strictEqual(resume.token, 'reclaimed', 'the old runner re-claims');
    assert.strictEqual(gate.state().rejectedRev, 'MAIN', 'the failure is remembered against main\'s current revision');
    assert.strictEqual(gate.rejectionHolds('MAIN', clock), true);
    const settle = drainSettle.createDrainSettle({ startRev: 'OLD', ctx: ctxFor(root), root, progress: () => {}, now: () => clock, successor: gate });
    assert.strictEqual(settle.observe('MAIN').stop, false, 'the re-entered pass serves instead of breaking at once');
    assert.strictEqual(settle.observe('MAIN').fields.runnerCodeStale, true);
  });

  test('with the probe OFF, `observe` is byte-for-byte today\'s decision', () => {
    const previous = process.env.LAND_SUCCESSOR_PROBE;
    process.env.LAND_SUCCESSOR_PROBE = '0';
    try {
      const root = tmp();
      const gate = health.createSuccessorGate(ctxFor(root), { progress: () => {}, probe: async () => ({ ok: false, code: 'repo_not_trusted', message: 'no' }) });
      const settle = drainSettle.createDrainSettle({ startRev: 'OLD', ctx: ctxFor(root), root, progress: () => {}, successor: gate });
      const take = settle.observe('REV');
      assert.strictEqual(take.stop, true, 'a stale runner stops — the switch never changes the stop decision');
      assert.strictEqual(take.fields.runnerCodeStale, true);
      assert.strictEqual(gate.rejectionHolds('REV', 0), false);
    } finally {
      if (previous === undefined) delete process.env.LAND_SUCCESSOR_PROBE;
      else process.env.LAND_SUCCESSOR_PROBE = previous;
    }
  });
});

// --- the kill switch

describe('LAND_SUCCESSOR_PROBE=0', () => {
  test('OFF is today\'s behaviour — no probe, no watch, no re-claim, no code red', async () => {
    const previous = process.env.LAND_SUCCESSOR_PROBE;
    process.env.LAND_SUCCESSOR_PROBE = '0';
    try {
      const root = tmp();
      let probed = 0;
      let reclaimed = 0;
      const gate = health.createSuccessorGate(ctxFor(root), { progress: () => {}, probe: async () => { probed += 1; return { ok: false, code: 'repo_not_trusted', message: 'no' }; } });
      assert.strictEqual(health.successorProbeEnabled(), false);
      assert.strictEqual(await gate.rejected('rev-A'), false, 'the hand-off is never gated');
      assert.strictEqual(await gate.watch(launchFor(root, { failed: true, reason: 'exit 1' }), 'ours', () => { reclaimed += 1; return { token: 'x' }; }), null);
      assert.strictEqual(probed, 0, 'nothing was probed');
      assert.strictEqual(reclaimed, 0, 'nothing was re-claimed');
      assert.strictEqual((await codeReds(root)).length, 0, 'and nothing was written');
    } finally {
      if (previous === undefined) delete process.env.LAND_SUCCESSOR_PROBE;
      else process.env.LAND_SUCCESSOR_PROBE = previous;
    }
  });

  test('ON in source: a run with no flag set probes', () => {
    const previous = process.env.LAND_SUCCESSOR_PROBE;
    delete process.env.LAND_SUCCESSOR_PROBE;
    try {
      assert.strictEqual(health.successorProbeEnabled(), true);
    } finally {
      if (previous !== undefined) process.env.LAND_SUCCESSOR_PROBE = previous;
    }
  });
});

// --- the drain observer's own half, and the two call sites -----------------------------------------

describe('the drain observer and the bin/land.js call sites', () => {
  test('the observer only asks the successor question on a stop path', async () => {
    const root = tmp();
    let asked = 0;
    const settle = drainSettle.createDrainSettle({
      startRev: 'runner-rev', ctx: ctxFor(root), root, progress: () => {},
      successor: { rejected: async () => { asked += 1; return true; } },
    });
    assert.strictEqual(settle.observe('runner-rev').stop, false, 'main did not move');
    assert.strictEqual(await settle.successorRejected(), false, 'so no probe is paid for');
    assert.strictEqual(asked, 0);
    assert.strictEqual(settle.observe('main-rev-2').stop, true, 'main moved');
    assert.strictEqual(await settle.successorRejected(), true, 'and its successor is refused');
    assert.strictEqual(asked, 1);
    assert.strictEqual(await settle.successorRejected(), true, 'the last observation is reused — no caller plumbing');
    assert.strictEqual(asked, 2);
  });

  test('bin/land.js refuses the hand-off BEFORE it gives anything up, and keeps serving', () => {
    const land = fs.readFileSync(require.resolve('../bin/land.js'), 'utf8');
    const branch = land.slice(land.indexOf('if (handOff) {'), land.indexOf('} else {', land.indexOf('if (handOff) {')));
    const gate = branch.indexOf('settle.successorRejected()');
    const release = branch.indexOf('if (!released) lease.release(ctx.root, token);');
    const spawn = branch.indexOf('spawnRunner(ctx);');
    assert.ok(gate > 0 && release > gate && spawn > release,
      'the probe runs before the lease is released and before the successor is spawned');
    assert.match(branch.slice(gate, spawn), /return drain\(ctx, claimRunner\(ctx, null\) \|\| record, \{ \.\.\.opts, codeRev \}\);/,
      'a rejected successor means the runner keeps serving on the code it has, not an exit');
    assert.match(land, /return resume \? drain\(ctx, resume, \{ \.\.\.opts, codeRev \}\) : processed;/,
      'and a post-spawn rejection re-enters the loop with the re-claimed lease');
    assert.match(land, /resume = await require\('\.\.\/lib\/landing\/successor-health'\)\.successorGate\(ctx, \{ progress \}\)\.watch\(launch, token, \(\) => claimRunner\(ctx, null\)\);/,
      'the watch is fed the launcher\'s own result and re-claims through the one claim helper');
  });

  test('a re-entered pass is stamped with the revision THIS PROCESS loaded, never main\'s new one', () => {
    const land = fs.readFileSync(require.resolve('../bin/land.js'), 'utf8');
    // The declaration: a re-entry's `opts.codeRev` wins; only a fresh pass asks main.
    assert.match(land, /let codeRev = opts\.codeRev \|\| landingCodeRevision\(mainWorktreeOf\(ctx\.cwd\)\);/,
      'the pass keeps the revision it was handed, and asks main only when it was handed none');
    // BOTH re-entry calls carry it (the pre-hand-off rejection and the post-spawn one) — otherwise the
    // re-entered pass stamps main's new revision onto code it is not running, never re-probes, and
    // That would record a false last-known-good. Exactly two, and every one of them is a `drain(` re-entry.
    const handed = land.split('\n').filter((line) => line.includes('{ ...opts, codeRev }'));
    assert.strictEqual(handed.length, 2, `both re-entries pass the process's own revision, got ${handed.length}`);
    for (const line of handed) assert.match(line, /return .*\bdrain\(ctx,/, `a re-entry carries it: ${line.trim()}`);
  });

  test('the take fields of a stale pass carry the ORIGINAL startRev (what will read)', () => {
    const root = tmp();
    const settle = drainSettle.createDrainSettle({ startRev: 'THE-CODE-THIS-PROCESS-LOADED', ctx: ctxFor(root), root, progress: () => {}, now: () => 0 });
    const take = settle.observe('MAIN-MOVED-ON');
    assert.strictEqual(take.stop, true, 'no rejection here: an ordinary stale pass stops as it always did');
    assert.strictEqual(take.fields.runnerCodeRev, 'THE-CODE-THIS-PROCESS-LOADED', 'the stamp is the code that RAN, not main\'s new revision');
    assert.strictEqual(take.fields.runnerCodeStale, true);
  });
});

// --- a successor that is not the integrator retires this runner ------

describe('a not_integrator successor is a retirement, not an outage (single-integrator flip)', () => {
  const NOT_INTEGRATOR_LOG = 'land: error: not_integrator: this box (bx-a) is not the integrator for main (bx-b); only the integrator runs the landing queue\n';

  test('post-spawn: no code red and no re-claim — the old runner stops instead of landing on a non-integrator box', async () => {
    const root = tmp();
    let reclaimed = 0;
    const lines = [];
    const gate = health.createSuccessorGate(ctxFor(root), {
      progress: (line) => lines.push(line),
      probe: async () => ({ ok: true }),
      successorCodeRevision: () => 'MAIN',
      sleep: async () => {},
      readLease: () => null,
      isDead: () => false,
    });
    const resume = await gate.watch(launchFor(root, { log: NOT_INTEGRATOR_LOG }), 'ours', () => { reclaimed += 1; return { token: 'x' }; });
    assert.strictEqual(resume, null, 'nothing to resume');
    assert.strictEqual(reclaimed, 0, 'the lease is NOT re-claimed');
    assert.strictEqual((await codeReds(root)).length, 0, 'no code red');
    assert.strictEqual(gate.state().rejectedRev, null, 'and no rejection is remembered');
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /not_integrator/);
  });

  test('pre-hand-off: a not_integrator probe lets the hand-off proceed (the runner retires) without a code red', async () => {
    const root = tmp();
    const gate = health.createSuccessorGate(ctxFor(root), {
      progress: () => {},
      probe: async () => ({ ok: false, code: 'not_integrator', message: 'not the integrator' }),
    });
    assert.strictEqual(await gate.rejected('rev-A'), false);
    assert.strictEqual((await codeReds(root)).length, 0);
  });

  test('any other refusal is still a code red', () => {
    assert.strictEqual(health.isRetirement({ ok: false, code: 'not_integrator' }), true);
    assert.strictEqual(health.isRetirement({ ok: false, code: 'repo_not_trusted' }), false);
    assert.strictEqual(health.isRetirement({ ok: true }), false);
  });
});

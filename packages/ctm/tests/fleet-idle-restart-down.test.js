'use strict';

// A CTM unit was
// stopped (`systemctl --user stop`, so its port REFUSED connections) and fleet-apply read that as a
// busy gate — it kept polling while holding `apply.lock` against a 24 h deadline. The fix makes a refused
// connection a different signal from a busy gate, and these are its acceptance cases:
//
//   Refused polls + an `inactive`/`failed` unit → `primary_down` after EXACTLY `downAfterPolls`
//          gate polls, nothing posted, with the unit probed once
//   The same refusals + a LIVE unit (`activating`) → the wait continues and still restarts
//   A readable gate between refusals resets the count, so the probe is never made
//   fleet-apply writes `reason:'primary_down'` and releases `apply.lock` — `busy_timeout`'s path
//
// The split of responsibility these cases pin: `lib/fleet-idle-restart.js` owns the DECISION (a streak
// of refused connections plus a unit state) and takes the probe as an injected seam; `tools/fleet-apply.js`
// owns the PROBE (`unitStateProbe`) because naming a service manager, an argv and a platform is
// process-role knowledge. The lib's own default is inert (`'unknown'`), so a caller that injects nothing
// never turns an unreadable box into a verdict — and never spawns anything.
//
// Everything is driven through those seams ("fake fetch rejection + fake
// unitState; no real spawn"): an injected `fetchImpl`, an injected `unitState`, an injected clock
// (`now` + `sleepImpl`, so "waited 45 s" costs no wall clock), an injected `log`, and — for the probe
// itself — an injected `spawnSyncImpl`. No socket is bound and no service manager is started or
// queried: that is exactly why nothing here may touch one.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULTS, waitForIdleAndRestart } = require('../lib/fleet-idle-restart');
const fleetUpdate = require('../lib/fleet-update');

// ── fleet-apply's half, loaded ONCE with the idle wait stubbed ────────────────────────────────────
//
// `runFleetApply` supplies its own probe at the call site (there is no `unitState` option to inject),
// so the only way to drive its `primary_down` branch without querying this machine's service manager is
// to hand it a stubbed wait — `require.cache`, the pattern other unit files in this repo already use.
// The stub must be in place BEFORE `tools/fleet-apply.js` is first required (it destructures the wait at
// load time), which is why this happens here, at module scope, and why the lib's REAL exports are
// restored immediately afterwards for every case above to use.
const libPath = require.resolve('../lib/fleet-idle-restart');
const realLib = require('../lib/fleet-idle-restart');
const TARGET = 'b'.repeat(40);
/** Every options object `runFleetApply` handed the wait — how the scan sees what it passes down. */
const waitOptions = [];
require.cache[libPath].exports = {
  ...realLib,
  waitForIdleAndRestart: async (options) => {
    waitOptions.push(options);
    return { status: 'primary_down', sha: TARGET, unitState: 'inactive' };
  },
};
const { runFleetApply, unitStateProbe } = require('../../../tools/fleet-apply.js');
require.cache[libPath].exports = realLib;

const BASE = 'http://127.0.0.1:39999';

/** A renaming "async json response" — the shape `httpJson` reads. */
function reply(status, body) { return { status, json: async () => body }; }

/** What a stopped unit's port does: `httpJson` turns this into `{ status: 0 }`, the down signal. */
function refuse() {
  return Promise.reject(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:39999'), { code: 'ECONNREFUSED' }));
}

/**
 * The fake CTM surface, scripted one gate read per poll: `'refuse'` is a dead port, a NUMBER is a
 * READABLE blocked gate with that many `active_sessions`, `'clear'` is an idle box. The LAST entry
 * repeats, so `['refuse']` is "refused forever" and `state.gatePolls` — not the script — is the
 * assertion. `/readyz` reports the target and the restart POST is recorded, so "posted the restart" and
 * "confirmed it" are both checkable.
 */
function makeCtm(script) {
  const state = { gatePolls: 0, restarts: [], readyzProbes: 0 };
  const fetchImpl = async (url, options) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/instance/update-gate') {
      state.gatePolls += 1;
      const step = script[Math.min(state.gatePolls, script.length) - 1];
      if (step === 'refuse') return refuse();
      if (step === 'clear') return reply(200, { ok: true, gate: 'clear', reason: 'no_blocking_sessions', active_sessions: 0 });
      return reply(409, { ok: false, gate: 'blocked', reason: 'active_sessions_would_be_interrupted', active_sessions: step });
    }
    if (parsed.pathname === '/api/restart/ctm') {
      state.restarts.push({ force: parsed.searchParams.get('force') === 'true' });
      return reply(200, { ok: true, message: 'CTM server restarting...' });
    }
    if (parsed.pathname === '/readyz') {
      state.readyzProbes += 1;
      return reply(200, { ok: true, status: 'ready', build: { sha: TARGET } });
    }
    return reply(404, { error: 'not_found' });
  };
  return { state, fetchImpl };
}

/** An injected clock: `now()` reads the tick counter, every injected sleep moves it on (no real timer). */
function makeClock() {
  const sleptMs = [];
  let t = 0;
  return {
    sleptMs,
    now: () => t,
    sleepImpl: async (ms) => { sleptMs.push(ms); t += ms; },
  };
}

/** Every wait in this file runs on the injected clock and a no-op log; a case adds its own seams. */
function opts(server, clock, extra = {}) {
  return {
    baseUrl: BASE,
    sha: TARGET,
    fetchImpl: server.fetchImpl,
    sleepImpl: clock.sleepImpl,
    now: clock.now,
    log: () => {},
    idlePollMs: DEFAULTS.idlePollMs,
    ...extra,
  };
}

/** A `unitState` that counts its calls and answers with `value` — the probe, without the service manager. */
function probe(value) {
  const calls = { count: 0 };
  calls.unitState = async () => { calls.count += 1; return value; };
  return calls;
}

describe('a refused gate is not a busy gate', () => {
  test('a stopped unit is primary_down after EXACTLY three refused polls — nothing posted', async () => {
    const server = makeCtm(['refuse']);
    const clock = makeClock();
    const unit = probe('inactive');
    const outcome = await waitForIdleAndRestart(opts(server, clock, { unitState: unit.unitState }));

    assert.equal(outcome.status, 'primary_down');
    assert.equal(outcome.unitState, 'inactive', 'the verdict carries the state it was made on');
    assert.equal(outcome.sha, TARGET);
    assert.equal(server.state.gatePolls, 3, 'three reads, not the whole wait: the count reaching downAfterPolls ends it');
    assert.equal(unit.count, 1, 'the unit is probed once, when the count reaches the threshold');
    assert.equal(server.state.restarts.length, 0, 'nothing is posted');
    assert.equal(server.state.readyzProbes, 0, 'and nothing is confirmed');
    assert.deepEqual(clock.sleptMs, [15000, 15000], 'one idle tick between the reads — 45 s of evidence');
  });

  test('`failed` is down too, and the one log line names the state and the owner', async () => {
    const server = makeCtm(['refuse']);
    const clock = makeClock();
    const lines = [];
    const unit = probe('failed');
    const outcome = await waitForIdleAndRestart(opts(server, clock, {
      unitState: unit.unitState,
      log: (line) => lines.push(line),
    }));

    assert.equal(outcome.status, 'primary_down');
    assert.equal(outcome.unitState, 'failed');
    const down = lines.filter((line) => line.startsWith('primary down (unit '));
    assert.deepEqual(down, ['primary down (unit failed) — not restarting it; start it with the owner\'s word']);
    assert.equal(server.state.gatePolls, 3);
  });

  test('a live unit (`activating`) keeps waiting, and the later idle gate still restarts', async () => {
    // Refused 3x (probe: activating) then refused again, so the count starts over at 1 — a CTM that is
    // BOOTING refuses connections for seconds, and that must not end the wait.
    const server = makeCtm(['refuse', 'refuse', 'refuse', 'refuse', 'clear']);
    const clock = makeClock();
    const unit = probe('activating');
    const outcome = await waitForIdleAndRestart(opts(server, clock, {
      unitState: unit.unitState,
      skipIfAlreadyRunning: false,
      readyTimeoutMs: 50,
      readyPollMs: 1,
    }));

    assert.equal(outcome.status, 'confirmed', 'the wait continued past the probe and restarted');
    assert.equal(unit.count, 1, 'one probe, then a fresh count that never reached the threshold again');
    assert.equal(server.state.gatePolls, 5);
    assert.equal(server.state.restarts.length, 1, 'exactly one non-force restart');
    assert.equal(server.state.restarts[0].force, false);
  });

  test('a readable gate between refusals resets the count — the unit is never probed', async () => {
    // TWO refusals, a READABLE blocked gate, TWO more, a readable one, then refusals to the deadline:
    // the longest run is two, so the probe never fires and the wait ends as busy_timeout — the honest
    // verdict for "the box is up and busy". (A run of THREE first is the probe case: that one DOES probe.)
    const server = makeCtm(['refuse', 'refuse', 2, 'refuse', 'refuse', 2, 'refuse']);
    const clock = makeClock();
    const unit = probe('inactive');
    const outcome = await waitForIdleAndRestart(opts(server, clock, {
      unitState: unit.unitState,
      idleMaxMs: 6 * DEFAULTS.idlePollMs,
    }));

    assert.equal(outcome.status, 'busy_timeout');
    assert.equal(unit.count, 0, 'a readable gate — even a BLOCKED one — is a live server, so the streak resets');
    assert.equal(server.state.gatePolls, 7, 'one read per tick, the seventh being the deadline check');
  });

  test('the lib\'s DEFAULT probe is inert: no injection ever means primary_down', async () => {
    // The decision needs a unit state this module does not own, so with nothing injected it polls
    // exactly as it did before — past the threshold, and on to the deadline. `downAfterPolls` is
    // reached twice here (7 refusals), which is precisely the case that must NOT report the box down.
    const server = makeCtm(['refuse']);
    const clock = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, clock, { idleMaxMs: 6 * DEFAULTS.idlePollMs }));

    assert.equal(outcome.status, 'busy_timeout');
    assert.equal(server.state.gatePolls, 7, 'the threshold polled and went back to waiting, twice');
    assert.equal(server.state.restarts.length, 0);
  });

  test('downAfterPolls is configurable: 1 ends the wait on the first refusal', async () => {
    const server = makeCtm(['refuse']);
    const clock = makeClock();
    const unit = probe('inactive');
    const outcome = await waitForIdleAndRestart(opts(server, clock, { unitState: unit.unitState, downAfterPolls: 1 }));

    assert.equal(outcome.status, 'primary_down');
    assert.equal(server.state.gatePolls, 1);
  });

  test('the defaults are the sequence fleet-apply has always run, plus the three polls', async () => {
    assert.equal(DEFAULTS.downAfterPolls, 3);
    assert.equal(DEFAULTS.idlePollMs, 15000);
    assert.equal(DEFAULTS.idleMaxMs, 24 * 3600 * 1000);
  });
});

// ── The probe itself, on fleet-apply's side of the seam ─────────────────────────────────

/** A `spawnSyncImpl` that records its call and answers `result` — no process is ever launched. */
function spawnRecorder(result) {
  const calls = [];
  const spawnSyncImpl = (cmd, args, options) => { calls.push({ cmd, args, options }); return result; };
  return { calls, spawnSyncImpl };
}

describe('fleet-apply\'s read-only unit probe', () => {
  test('linux: reads ActiveState through one bounded `systemctl --user show ctm.service`', () => {
    const mapping = [
      ['active\n', 'active'],
      ['  active  \n', 'active'],
      ['activating\n', 'activating'],
      ['inactive\n', 'inactive'],
      ['failed\n', 'failed'],
      ['deactivating\n', 'unknown'],
      ['', 'unknown'],
    ];
    for (const [stdout, expected] of mapping) {
      const rec = spawnRecorder({ status: 0, stdout });
      assert.equal(unitStateProbe({ platform: 'linux', spawnSyncImpl: rec.spawnSyncImpl }), expected, JSON.stringify(stdout));
      assert.equal(rec.calls.length, 1, 'one read per probe');
      assert.equal(rec.calls[0].cmd, 'systemctl');
      assert.deepEqual(rec.calls[0].args, ['--user', 'show', 'ctm.service', '-p', 'ActiveState', '--value']);
      assert.equal(rec.calls[0].options.encoding, 'utf8');
      assert.equal(rec.calls[0].options.timeout, 5000, 'a wedged service manager cannot hang the wait');
      assert.deepEqual(rec.calls[0].options.stdio, ['ignore', 'pipe', 'ignore']);
    }
  });

  test('darwin: `launchctl print gui/<uid>/com.memda.server` — exit 0 is loaded, anything else is not', () => {
    const loaded = spawnRecorder({ status: 0, stdout: 'gui/501/com.memda.server = { ... }' });
    assert.equal(unitStateProbe({ platform: 'darwin', spawnSyncImpl: loaded.spawnSyncImpl, uid: () => 501 }), 'active');
    assert.equal(loaded.calls[0].cmd, 'launchctl');
    assert.deepEqual(loaded.calls[0].args, ['print', 'gui/501/com.memda.server']);

    const notLoaded = spawnRecorder({ status: 113, stdout: 'Could not find service' });
    assert.equal(unitStateProbe({ platform: 'darwin', spawnSyncImpl: notLoaded.spawnSyncImpl, uid: () => 501 }), 'inactive');
  });

  test('an unknown platform spawns nothing and answers unknown', () => {
    const rec = spawnRecorder({ status: 0, stdout: 'active' });
    assert.equal(unitStateProbe({ platform: 'win32', spawnSyncImpl: rec.spawnSyncImpl }), 'unknown');
    assert.equal(rec.calls.length, 0);
  });

  test('a probe that cannot run is unknown, never a throw into the idle loop', () => {
    const missing = () => { throw Object.assign(new Error('spawnSync systemctl ENOENT'), { code: 'ENOENT' }); };
    assert.equal(unitStateProbe({ platform: 'linux', spawnSyncImpl: missing }), 'unknown');
    // The timeout shape spawnSync really returns: an `error` and no stdout, not a throw.
    const timedOut = () => ({ status: null, signal: 'SIGTERM', stdout: '', error: new Error('ETIMEDOUT') });
    assert.equal(unitStateProbe({ platform: 'linux', spawnSyncImpl: timedOut }), 'unknown');
  });

  test('both platforms are READS — no start/restart/stop/kickstart argv exists', () => {
    const rec = spawnRecorder({ status: 0, stdout: 'inactive' });
    unitStateProbe({ platform: 'linux', spawnSyncImpl: rec.spawnSyncImpl });
    unitStateProbe({ platform: 'darwin', spawnSyncImpl: rec.spawnSyncImpl, uid: () => 7 });
    const argvs = rec.calls.map((call) => `${call.cmd} ${call.args.join(' ')}`);
    assert.deepEqual(argvs, [
      'systemctl --user show ctm.service -p ActiveState --value',
      'launchctl print gui/7/com.memda.server',
    ]);
    for (const argv of argvs) assert.doesNotMatch(argv, /start|restart|stop|kickstart|bootstrap/);
    // `inactive` is a verdict, not an instruction: the probe reports and never acts.
    assert.equal(unitStateProbe({ platform: 'linux', spawnSyncImpl: rec.spawnSyncImpl }), 'inactive');
  });
});

// ── fleet-apply's half ────────────────────────────────────────────────────────────────────

describe('fleet-apply reports primary_down and gives the lock back', () => {
  test('a primary_down wait ends the run refused/primary_down, writes state.json, releases apply.lock', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-down-data-'));
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-down-repo-'));
    // Every git read this run makes, answered from the fixture: main, clean, HEAD == target, nothing
    // diverged. `runCmd` is never reached (no lockfile moved), so it must not be called at all.
    const runGit = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { code: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { code: 0, stdout: `${TARGET}\n`, stderr: '' };
      return { code: 0, stdout: args[0] === 'status' ? '' : '', stderr: '' };
    };
    const commands = [];
    const lines = [];
    try {
      const outcome = await runFleetApply({
        to: TARGET,
        dataDir,
        repoRoot,
        runGit,
        runCmd: async (cmd, args) => { commands.push([cmd, ...args]); return { code: 0, stdout: '', stderr: '' }; },
        fetchImpl: async () => { throw new Error('no HTTP in this case: the wait is stubbed'); },
        log: (line) => lines.push(line),
      });

      assert.equal(outcome.code, 3, 'the same exit code busy_timeout reports');
      assert.equal(outcome.verdict, 'refused');
      assert.equal(outcome.reason, 'primary_down');
      assert.equal(outcome.to, TARGET);
      assert.deepEqual(lines.filter((line) => line.startsWith('refused: primary is down')), ['refused: primary is down (unit inactive)']);
      assert.deepEqual(commands, [], 'nothing was installed and no service manager was run');
      assert.equal(
        waitOptions.at(-1).unitState,
        unitStateProbe,
        'the run hands its OWN read-only probe to the wait — the lib decides, fleet-apply reads',
      );

      const state = JSON.parse(fs.readFileSync(fleetUpdate.fleetStatePath(dataDir), 'utf8'));
      assert.equal(state.state, 'idle');
      assert.equal(state.last.verdict, 'refused');
      assert.equal(state.last.reason, 'primary_down', 'the box operator reads the reason off state.json');
      assert.equal(typeof state.last.at, 'number');
      assert.equal(fs.existsSync(fleetUpdate.fleetApplyLockPath(dataDir)), false, 'apply.lock is released — a past symptom was a lock left held across a restart');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

'use strict';

// lib/fleet-idle-restart.js — the ONE idle-restart sequence shared
// by tools/fleet-apply.js (steps 5-7) and bin/fleet-sync.js.
//
// Everything here is driven through the module's own seams: an injected `fetchImpl` (no socket is ever
// bound), an injected clock (`now` + `sleepImpl`, so "waited 15 s twice" costs no wall clock) and
// an injected `log`. The shapes are the ones server.js serves (`/api/instance/update-gate`:
// 409 + `active_sessions` while blocked, 200 + `gate:'clear'` when idle; `/readyz`: `build.sha`).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULTS, RESTART_REFUSAL_REASONS, alreadyRunning, gateBlockingCount, httpJson, readyzSha,
  requesterHeader, restartAndConfirm, restartRefusalReason, shortSha,
  waitForIdleAndRestart, waitForReady,
} = require('../lib/fleet-idle-restart');
const { OPEN_TURN_HOLD_MS } = require('../lib/restart-guard');

const TARGET = 'b'.repeat(40);
const OTHER = 'a'.repeat(40);
const BASE = 'http://127.0.0.1:39999';

/** A renaming "async json response" — the shape `httpJson` reads. */
function reply(status, body) {
  return { status, json: async () => body };
}

/**
 * The fake CTM surface: `blockedPolls` 409s before the gate clears, `/readyz` reports `readyShas`
 * one value per probe (the last repeats) and a restart POST flips it to `TARGET` after
 * `readyProbesAfterRestart` more probes — so "polled after the restart" is an assertion, not a hope.
 *
 * The gate can also be blocked by OPEN TURNS ALONE — `openTurnOnly` (every blocked
 * read) or `gatePlan` (one kind per read: `'open_turn' | 'blocked' | 'clear'`, the last repeating).
 * Such a read mirrors the server's own contract rather than the client's belief about it: it carries
 * `open_turn_only: true`, and `?open_turn_hold=0` answers CLEAR, because the waiver is exactly what
 * cuts those turns. A `'blocked'` read is never waived. `now` (optional) stamps every call with the
 * injected clock, so a test can assert WHEN the waiver fired and when the restart was posted.
 */
function makeCtm({ blockedPolls = 0, readySha = OTHER, flipOnRestart = true, restartStatus = 200, readyProbesAfterRestart = 0, openTurnOnly = false, gatePlan = null, now = null } = {}) {
  const state = { gatePolls: 0, readyzProbes: 0, restarts: [], readyzAfterRestart: 0, urls: [], calls: [] };
  const initial = readySha;
  let sha = initial;
  /** How many /readyz probes must still serve the OLD build after the restart was accepted. */
  let pendingOld = null;
  /** What the n-th gate read (1-based) is: see the header — a 'blocked' read is never waived. */
  const gateKind = (pollIndex) => {
    if (gatePlan) return gatePlan[Math.min(pollIndex - 1, gatePlan.length - 1)];
    if (pollIndex <= blockedPolls) return openTurnOnly ? 'open_turn' : 'blocked';
    return 'clear';
  };
  const fetchImpl = async (url, options) => {
    const parsed = new URL(String(url));
    const call = `${options && options.method ? options.method : 'GET'} ${parsed.pathname}${parsed.search}`;
    state.urls.push(call);
    state.calls.push({ url: call, t: now ? now() : null });
    if (parsed.pathname === '/api/instance/update-gate') {
      state.gatePolls += 1;
      const kind = gateKind(state.gatePolls);
      const waived = parsed.searchParams.get('open_turn_hold') === '0';
      if (kind === 'open_turn' && !waived) {
        return reply(409, { ok: false, gate: 'blocked', reason: 'active_sessions_would_be_interrupted', active_sessions: 2, open_turn_only: true });
      }
      if (kind === 'blocked') {
        return reply(409, { ok: false, gate: 'blocked', reason: 'active_sessions_would_be_interrupted', active_sessions: 2 });
      }
      return reply(200, { ok: true, gate: 'clear', reason: 'no_blocking_sessions', active_sessions: 0 });
    }
    if (parsed.pathname === '/api/restart/ctm') {
      state.restarts.push({
        force: parsed.searchParams.get('force') === 'true',
        query: parsed.search,
        requester: String((options && options.headers && options.headers['X-CTM-Restart-Requester']) || ''),
      });
      if (restartStatus >= 200 && restartStatus < 300 && flipOnRestart) {
        pendingOld = readyProbesAfterRestart;
        sha = pendingOld === 0 ? TARGET : initial;
      }
      return reply(restartStatus, { ok: true, message: 'CTM server restarting...' });
    }
    if (parsed.pathname === '/readyz') {
      state.readyzProbes += 1;
      if (state.restarts.length) state.readyzAfterRestart += 1;
      if (pendingOld !== null) {
        if (pendingOld <= 0) { sha = TARGET; pendingOld = null; } else pendingOld -= 1;
      }
      return reply(200, { ok: true, status: 'ready', build: { sha } });
    }
    return reply(404, { error: 'not_found' });
  };
  return { state, fetchImpl };
}

/** An injected clock: `now()` reads `t`, every injected sleep moves it on. */
function makeClock(stepMs = 15000) {
  const clock = { t: 0, sleeps: 0, sleptMs: [] };
  return {
    clock,
    now: () => clock.t,
    sleepImpl: async (ms) => {
      const waited = Number.isFinite(ms) ? ms : stepMs;
      clock.sleeps += 1;
      clock.sleptMs.push(waited);
      clock.t += waited;
    },
  };
}

function opts(server, clock, extra = {}) {
  return {
    baseUrl: BASE,
    sha: TARGET,
    fetchImpl: server.fetchImpl,
    sleepImpl: clock.sleepImpl,
    now: clock.now,
    log: () => {},
    // A real (if clocked) readyz window: the fake clock advances 1 ms per poll, so a case that wants
    // "the probe after the restart" needs a budget that is not zero (0 is fleet-apply's disabling value).
    readyTimeoutMs: 50,
    readyPollMs: 1,
    idlePollMs: 15000,
    ...extra,
  };
}

describe('fleet-idle-restart: readers', () => {
  test('gateBlockingCount never turns a blocked gate into "clear"', () => {
    assert.equal(gateBlockingCount({ ok: true, gate: 'clear', active_sessions: 0 }), 0);
    assert.equal(gateBlockingCount({ gate: 'clear' }), 0);
    assert.equal(gateBlockingCount({ ok: false, active_sessions: 3 }), 3);
    assert.equal(gateBlockingCount({ ok: false, active_sessions: 0 }), 1, 'a blocked gate with no sessions is still blocked');
    assert.equal(gateBlockingCount({ ok: false }), null);
    assert.equal(gateBlockingCount(null), null);
  });

  test('readyzSha / shortSha / alreadyRunning read the served build sha', async () => {
    assert.equal(readyzSha({ build: { sha: TARGET } }), TARGET);
    assert.equal(readyzSha(null), '');
    assert.equal(shortSha(TARGET), TARGET.slice(0, 12));
    const server = makeCtm({ readySha: TARGET });
    assert.equal(await alreadyRunning(server.fetchImpl, BASE, OTHER), false);
    assert.equal(await alreadyRunning(server.fetchImpl, BASE, TARGET), true);
    assert.equal(await alreadyRunning(server.fetchImpl, BASE, ''), false, 'an empty target never matches');
  });

  test('httpJson turns a connection error into data, not a throw', async () => {
    const boom = async () => { throw new Error('ECONNREFUSED'); };
    const res = await httpJson(boom, BASE);
    assert.equal(res.ok, false);
    assert.equal(res.status, 0);
    assert.match(res.error, /ECONNREFUSED/);
  });

  test('the requester header names the caller and never carries a flag', () => {
    assert.match(requesterHeader('fleet-apply', TARGET), /^fleet-apply pid=\d+ to=bbbbbbbbbbbb$/);
    assert.equal(requesterHeader((sha) => `custom ${shortSha(sha)}`, TARGET), 'custom bbbbbbbbbbbb');
  });
});

describe('fleet-idle-restart: the sequence', () => {
  test('blocking>0 twice then 0: exactly ONE non-force restart, confirmed on /readyz', async () => {
    const server = makeCtm({ blockedPolls: 2, readyProbesAfterRestart: 1 });
    const { clock, now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }));

    assert.equal(outcome.status, 'confirmed');
    assert.equal(server.state.gatePolls, 3, 'two blocked reads and the one that cleared');
    assert.equal(server.state.restarts.length, 1, 'exactly one restart');
    assert.equal(server.state.restarts[0].force, false, 'never force');
    assert.equal(server.state.restarts[0].query, '', 'no query string at all');
    assert.match(server.state.restarts[0].requester, /^fleet-idle-restart pid=\d+ to=bbbbbbbbbbbb$/);
    assert.deepEqual(clock.sleptMs.filter((ms) => ms === 15000), [15000, 15000], 'one 15 s idle tick per blocked read');
    assert.ok(server.state.readyzAfterRestart >= 2, `/readyz is polled after the restart (got ${server.state.readyzAfterRestart})`);
  });

  test('an ALREADY idle box with the target already running is NOT restarted', async () => {
    const server = makeCtm({ readySha: TARGET });
    const { now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }));
    assert.equal(outcome.status, 'already_running');
    assert.equal(server.state.restarts.length, 0, 'nothing was posted');
  });

  test('skipIfAlreadyRunning:false restarts even when /readyz already reports the target', async () => {
    const server = makeCtm({ readySha: TARGET });
    const { now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { skipIfAlreadyRunning: false }));
    assert.equal(outcome.status, 'confirmed');
    assert.equal(server.state.restarts.length, 1, 'a private-checkout move changes no build sha');
  });

  test('a refused restart goes back to the gate instead of inventing a verdict', async () => {
    const server = makeCtm({ blockedPolls: 1, readyProbesAfterRestart: 0 });
    let refusals = 0;
    const fetchImpl = async (url, options) => {
      // The FIRST POST is refused the way a real one is when a session became active again: the box
      // did not restart, so the loop must read the gate again rather than call this a finished restart.
      if (String(url).includes('/api/restart/ctm') && refusals === 0) { refusals += 1; return reply(409, { ok: false }); }
      return server.fetchImpl(url, options);
    };
    const { now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { fetchImpl }));
    assert.equal(outcome.status, 'confirmed');
    assert.equal(refusals, 1, 'the refusal was retried once the gate was read again');
    assert.equal(server.state.restarts.length, 1, 'only the accepted restart was ever recorded');
  });

  test('a box that never goes idle is busy_timeout and posts nothing', async () => {
    const server = makeCtm({ blockedPolls: 99 });
    const { now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { idleMaxMs: 30000 }));
    assert.equal(outcome.status, 'busy_timeout');
    assert.equal(server.state.restarts.length, 0);
    assert.equal(server.state.gatePolls, 3, 'the deadline is checked after each read (2 ticks inside 30 s)');
  });

  test('an accepted restart whose /readyz never reports the target is readyz_timeout', async () => {
    const server = makeCtm({ flipOnRestart: false });
    const { now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { readyTimeoutMs: 0 }));
    assert.equal(outcome.status, 'readyz_timeout');
    assert.equal(server.state.restarts.length, 1, 'the restart itself DID happen — the caller owns the verdict');
  });

  test('an unreadable gate is treated as busy, never as clear', async () => {
    let calls = 0;
    const server = makeCtm({});
    const fetchImpl = async (url, options) => {
      calls += 1;
      if (calls === 1) throw new Error('ECONNREFUSED');
      return server.fetchImpl(url, options);
    };
    const { now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { fetchImpl }));
    assert.equal(outcome.status, 'confirmed');
    assert.equal(server.state.gatePolls, 1);
  });

  test('onIdlePoll can stop the wait or hand the failure back to the caller', async () => {
    const server = makeCtm({ blockedPolls: 5 });
    const { now, sleepImpl } = makeClock();
    const stopped = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { onIdlePoll: () => ({ stop: 'superseded' }) }));
    assert.equal(stopped.status, 'superseded');
    assert.equal(server.state.gatePolls, 0, 'a stop is decided before the gate is read');

    const failed = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { onIdlePoll: () => ({ fail: 'install_failed:root' }) }));
    assert.equal(failed.status, 'hook_failed');
    assert.equal(failed.reason, 'install_failed:root');
    assert.equal(server.state.restarts.length, 0);
  });

  test('beforeRestart runs once, immediately before the POST', async () => {
    const server = makeCtm({});
    const { now, sleepImpl } = makeClock();
    const seen = [];
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      beforeRestart: async (sha) => { seen.push([sha, server.state.restarts.length]); },
    }));
    assert.equal(outcome.status, 'confirmed');
    assert.deepEqual(seen, [[TARGET, 0]], 'the hook saw the target and no restart yet');
  });

  test('a sha GETTER is read at the moment of use (fleet-apply adopts newer heads while waiting)', async () => {
    const server = makeCtm({ blockedPolls: 1, readyProbesAfterRestart: 0 });
    const { now, sleepImpl } = makeClock();
    let target = OTHER;
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      sha: () => target,
      onIdlePoll: () => { target = TARGET; return null; },
    }));
    assert.equal(outcome.status, 'confirmed');
    assert.equal(outcome.sha, TARGET);
    assert.match(server.state.restarts[0].requester, /to=bbbbbbbbbbbb$/, 'the ADOPTED sha was requested');
  });

  test('restartAndConfirm / waitForReady keep their own three-outcome contract', async () => {
    const server = makeCtm({ readyProbesAfterRestart: 0 });
    const { now, sleepImpl } = makeClock();
    const clock = { now, sleepImpl };
    assert.equal(await waitForReady(server.fetchImpl, BASE, TARGET, { readyTimeoutMs: 0, readyPollMs: 1, ...clock, log: () => {} }), false);
    assert.equal(await restartAndConfirm(server.fetchImpl, BASE, TARGET, { readyTimeoutMs: 0, readyPollMs: 1, ...clock, log: () => {} }), 'confirmed');
    assert.equal(await restartAndConfirm(() => reply(503, {}), BASE, TARGET, { readyTimeoutMs: 0, readyPollMs: 1, ...clock, log: () => {} }), 'refused');
  });
});

describe('fleet-idle-restart: the guards a restart owner re-applies', () => {
  test('restartRefusalReason names both box guards and nothing else', () => {
    assert.deepEqual([...RESTART_REFUSAL_REASONS], ['no_env', 'dev_instance']);
    assert.equal(restartRefusalReason({}), 'no_env');
    assert.equal(restartRefusalReason({ CTM_DATA_DIR: '/tmp/x' }), 'no_env', 'the port is required too');
    assert.equal(restartRefusalReason({ CTM_PORT: '3456' }), 'no_env');
    assert.equal(restartRefusalReason({ CTM_DATA_DIR: '/tmp/x', CTM_PORT: '3456', CTM_INSTANCE_TAG: 'dev-abc' }), 'dev_instance');
    assert.equal(restartRefusalReason({ CTM_DATA_DIR: '/tmp/x', CTM_PORT: '3456' }), null);
    assert.equal(restartRefusalReason({ CTM_DATA_DIR: '/tmp/x', CTM_PORT: '3456', CTM_INSTANCE_TAG: 'box-a' }), null);
  });

  test('the defaults are the sequence fleet-apply has always run', () => {
    assert.equal(DEFAULTS.idlePollMs, 15000);
    assert.equal(DEFAULTS.readyPollMs, 2000);
    assert.equal(DEFAULTS.readyTimeoutMs, 180000);
    assert.equal(DEFAULTS.idleMaxMs, 24 * 3600 * 1000);
  });

  test('no code path can force: no restart URL ever carries the flag', async () => {
    const server = makeCtm({ blockedPolls: 1 });
    const { now, sleepImpl } = makeClock();
    await waitForIdleAndRestart(opts(server, { sleepImpl, now }));
    for (const url of server.state.urls.filter((entry) => entry.includes('/api/restart/ctm'))) {
      assert.doesNotMatch(url, /force/, `${url} must not carry force`);
    }
    assert.equal(server.state.restarts.length, 1);
    assert.equal(server.state.restarts[0].force, false);
  });
});

// ── The coalescing hold ───────────────────────────────────────────────────────────────
//
// The cases that coalesce the primary CTM's self-restarts live in
// tests-integration/fleet-update-status.test.js: they drive a REAL scratch git repo, and a unit-tier
// file under tests/ may not (tools/tier-placement-lint.js classifies it integration/e2e). What stays
// here is the module contract they and tools/fleet-apply.js both depend on: a `{hold}` poll.
//
// The measured problem: every landing scheduled `fleet-apply.js --local <sha>`, so a busy fleet ran a
// primary restart per landing, each paying a spell of degraded service per boot. The policy's replay
// coalesces them: a bounded number of restarts per day, at most one in any hour, so the landing ->
// restart latency stays inside its measured p50 / p90 / max envelope.

describe('coalescing: the hold contract', () => {
  test('a {hold} poll skips the gate and the restart, and its text is logged once', async () => {
    const server = makeCtm({});
    const { now, sleepImpl } = makeClock();
    const lines = [];
    let polls = 0;
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      log: (line) => lines.push(line),
      onIdlePoll: () => { polls += 1; return polls <= 4 ? { hold: 'coalescing: min_interval — main quiet 0s/300s' } : null; },
    }));

    assert.equal(outcome.status, 'confirmed');
    assert.equal(server.state.gatePolls, 1, 'the gate was read only once the hold was over');
    assert.equal(server.state.restarts.length, 1);
    const holds = lines.filter((line) => line.startsWith('coalescing: '));
    assert.deepEqual(holds, ['coalescing: min_interval — main quiet 0s/300s'], `four holds, one line: ${JSON.stringify(lines)}`);
  });

  test('a hold that changes its text logs the new one, and the same text again later', async () => {
    const server = makeCtm({});
    const { now, sleepImpl } = makeClock();
    const lines = [];
    const texts = ['coalescing: min_interval', 'coalescing: min_interval', 'coalescing: quiet_wait', 'coalescing: min_interval'];
    let polls = 0;
    await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      log: (line) => lines.push(line),
      onIdlePoll: () => {
        polls += 1;
        return polls <= texts.length ? { hold: texts[polls - 1] } : null;
      },
    }));
    assert.deepEqual(
      lines.filter((line) => line.startsWith('coalescing: ')),
      ['coalescing: min_interval', 'coalescing: quiet_wait', 'coalescing: min_interval'],
    );
  });

  test('a hold that outlives the deadline is busy_timeout, exactly like a busy gate', async () => {
    const server = makeCtm({});
    const { now, sleepImpl } = makeClock();
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      idleMaxMs: 30000,
      onIdlePoll: () => ({ hold: 'coalescing: min_interval' }),
    }));
    assert.equal(outcome.status, 'busy_timeout');
    assert.equal(server.state.gatePolls, 0, 'nothing was ever read');
    assert.equal(server.state.restarts.length, 0, 'a hold never posts');
  });

  test('stop and fail still win over a hold', async () => {
    const server = makeCtm({});
    const { now, sleepImpl } = makeClock();
    const stopped = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { onIdlePoll: () => ({ stop: 'superseded' }) }));
    assert.equal(stopped.status, 'superseded');
    const failed = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { onIdlePoll: () => ({ fail: 'install_failed:root' }) }));
    assert.equal(failed.status, 'hook_failed');
    assert.equal(failed.reason, 'install_failed:root');
  });
});

// ── The open-turn hold is bounded PER RESTART ATTEMPT ───────────────────────────────
//
// The gate holds for any session whose turn is younger than OPEN_TURN_HOLD_MS, measured per
// TURN. On a box with many live sessions that is a gate which never clears: the wait below would spend
// its whole 24 h window inside `busy_timeout`, starving exactly the landing restarts this was meant to
// protect (a burst of landing-driven restarts). The bound is on the WAIT instead of the
// turn: one attempt waits at most OPEN_TURN_HOLD_MS for open turns, then reads the gate and posts the
// restart with `open_turn_hold=0` -- the server cuts them, and the interrupted nudge resumes them
// on the first watchdog tick after boot. Every other blocker is exactly as blocking as it was.
//
// The clock is the injected one (`now` + `sleepImpl`), so "waited ten minutes" costs no wall time, and
// `state.calls` carries the injected instant of every request, so "the waiver fired at exactly the
// hold" is an assertion rather than a hope.
describe('per-attempt open-turn hold', () => {
  const HOLD = OPEN_TURN_HOLD_MS;
  const POLL_MS = 60000;
  const gateReads = (state) => state.calls.filter((call) => call.url.startsWith('GET /api/instance/update-gate'));
  const waivedCalls = (state) => state.calls.filter((call) => call.url.includes('open_turn_hold=0'));
  const postCall = (state) => state.calls.find((call) => call.url.startsWith('POST /api/restart/ctm'));

  test('an open-turn-only gate is waived at exactly OPEN_TURN_HOLD_MS — not one poll earlier', async () => {
    const { clock, now, sleepImpl } = makeClock();
    const server = makeCtm({ openTurnOnly: true, blockedPolls: 999, now });
    const lines = [];
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      idlePollMs: POLL_MS,
      log: (line) => lines.push(line),
    }));

    assert.equal(outcome.status, 'confirmed', 'proceeds instead of waiting the box out');
    assert.equal(server.state.restarts.length, 1, 'exactly one restart');
    assert.equal(server.state.restarts[0].force, false, 'a waived restart is still never forced');
    assert.equal(server.state.restarts[0].query, '?open_turn_hold=0', 'the POST carries the waiver');

    const waived = waivedCalls(server.state);
    assert.equal(waived.length, 2, 'the waived gate read and the POST that followed it');
    assert.equal(waived[0].t, HOLD, `the waiver fires exactly at the hold (t=${waived[0].t})`);
    assert.equal(waived[1].t, HOLD, 'the POST is the same instant: no idle tick is spent between them');
    // −1 poll: the read one tick earlier is unwaived, so nothing was waived before the bound.
    const earlier = gateReads(server.state).find((call) => call.t === HOLD - POLL_MS);
    assert.ok(earlier, 'the poll one tick earlier happened');
    assert.doesNotMatch(earlier.url, /open_turn_hold/, 'and it was NOT waived');
    assert.equal(gateReads(server.state).filter((call) => call.t < HOLD).length, HOLD / POLL_MS, 'ten unwaived reads before the bound');
    assert.equal(clock.t, HOLD, 'the clock stopped at the hold — no poll after the restart');

    // One line, naming how long the attempt waited and how many open turns it is cutting.
    assert.deepEqual(
      lines.filter((line) => line.startsWith('open-turn hold expired')),
      [`open-turn hold expired after ${HOLD} ms — restarting with open_turn_hold=0 (2 open turns)`],
    );
  });

  test('a gate blocked by anything else is never waived, however long the wait', async () => {
    const { clock, now, sleepImpl } = makeClock();
    // The plain blocker the fake has always served: `active_sessions: 2`, no `open_turn_only`.
    const server = makeCtm({ blockedPolls: 999, now });
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      idlePollMs: 600000,
      idleMaxMs: 1800000,
    }));

    assert.equal(outcome.status, 'busy_timeout', 'the deadline still owns every non-open-turn blocker');
    assert.equal(server.state.restarts.length, 0, 'nothing was ever posted');
    assert.deepEqual(waivedCalls(server.state), [], 'no read and no POST ever carried the waiver');
    assert.equal(clock.t, 1800000, 'the wait ran to its deadline, exactly as before');
  });

  test('the hold restarts when the blocker kind changes', async () => {
    const { now, sleepImpl } = makeClock();
    // Polls 1-3 are open-turn-only, poll 4 is a plain blocker, every poll after that is open-turn-only
    // again. The abandoned streak started at t=0, so a timer that was NOT reset would have waived at
    // 600000; the current streak starts at 240000 and may only waive at 840000.
    const server = makeCtm({ gatePlan: ['open_turn', 'open_turn', 'open_turn', 'blocked', 'open_turn'], now });
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { idlePollMs: POLL_MS }));

    assert.equal(outcome.status, 'confirmed');
    assert.ok(server.state.calls.some((call) => call.t === 180000 && call.url === 'GET /api/instance/update-gate'),
      'the plain blocker was read between the two streaks');
    const waived = waivedCalls(server.state);
    assert.equal(waived.length, 2, 'one waived read and the POST');
    assert.equal(waived[0].t, 240000 + HOLD, 'the bound is measured from THIS attempt\'s first open-turn-only poll');
    assert.equal(gateReads(server.state).find((call) => call.t === 240000 + HOLD - POLL_MS).url.includes('open_turn_hold'), false,
      'the poll one tick before the new bound is unwaived');
  });

  test('a clear gate ends the hold, so the next streak starts its own clock', async () => {
    const { now, sleepImpl } = makeClock();
    // Polls 1-3 open-turn-only, poll 4 CLEAR (the restart there is refused), open-turn-only again from
    // poll 5. Without the reset the timer from t=0 would have waived at 600000.
    const server = makeCtm({ gatePlan: ['open_turn', 'open_turn', 'open_turn', 'clear', 'open_turn'], now });
    // The refused POST never reaches the fake (it is the box saying "no"), so it is recorded here.
    const posts = [];
    const fetchImpl = async (url, options) => {
      if (String(url).includes('/api/restart/ctm')) {
        posts.push({ url: String(url), t: now() });
        if (posts.length === 1) return reply(409, { ok: false });
      }
      return server.fetchImpl(url, options);
    };
    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, { fetchImpl, idlePollMs: POLL_MS }));

    assert.equal(posts.length, 2, 'the refused restart and the accepted one');
    assert.equal(posts[0].url, `${BASE}/api/restart/ctm`, 'the refused POST carried no waiver — the first streak had not expired');
    assert.equal(posts[0].t, 180000, 'it was posted as soon as the gate read clear');
    assert.equal(outcome.status, 'confirmed');
    assert.equal(postCall(server.state).t, 240000 + HOLD, 'the second attempt waited its own bound');
    const waived = waivedCalls(server.state);
    assert.equal(waived.length, 2, 'only the second attempt waived');
    assert.equal(waived[0].t, 240000 + HOLD);
  });
});

// ── There is NO validated-boot deferral any more ───────────────────────────────────────
//
// The door once answered 409 `unvalidated_boot` while the box's HEAD was ahead of
// `refs/landing/validated/main`, and `restartAndConfirm` mapped that ONE body to its own status (a
// WAIT — exit 4 / verdict `deferred`). The guard is gone: EVERY non-2xx answer is the ordinary
// `'refused'`, and a clear-gate refusal just sends the loop back to waiting_idle. These tests pin BOTH
// halves of that — the helper returns `refused` for the removed `unvalidated_boot` 409 exactly as it
// does for any other 409, and the loop never grows a fence-specific status, line or retry cadence.
// Everything runs through the injected fetch/clock/log seams — no socket, no wall clock.

/** Wrap a `makeCtm` fetchImpl so restart POSTs come from `respond(postIndex)` — a null delegates. */
function withRestartPlan(server, respond, now = null) {
  const posts = [];
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/api/restart/ctm')) {
      posts.push({ url: String(url), t: now ? now() : null });
      const answer = respond(posts.length - 1);
      if (answer) return answer;
    }
    return server.fetchImpl(url, options);
  };
  return { fetchImpl, posts };
}

describe('fleet-idle-restart: no 409 body is a validated-boot deferral', () => {
  // The 409 body the removed guard used to write (server/parts/52-restart-guard.js#unvalidatedBootRefusalBody).
  // Kept here as INPUT, so the test proves it is NOT special any more.
  const OLD_FENCE_BODY = {
    ok: false,
    error: 'unvalidated_boot',
    reason: 'main_ahead_of_validated',
    head: 'c'.repeat(40),
    validated: 'd'.repeat(40),
    hint: 'wait for the post-merge verifier to advance refs/landing/validated/main, or pass allow_unvalidated=1',
  };

  test('restartAndConfirm reports the old 409 body as `refused`, exactly like any other 409', async () => {
    const server = makeCtm({});
    const { now, sleepImpl } = makeClock();
    const lines = [];
    const { fetchImpl, posts } = withRestartPlan(server, () => reply(409, OLD_FENCE_BODY));

    const status = await restartAndConfirm(fetchImpl, BASE, TARGET, {
      readyTimeoutMs: 50, readyPollMs: 1, sleepImpl, now, log: (line) => lines.push(line),
    });

    assert.equal(status, 'refused', 'no fence-specific status survives');
    assert.equal(posts.length, 1, 'one POST, no retry inside the helper');
    assert.deepEqual(lines, ['restart refused (409) — a session became active again, back to waiting_idle'],
      'the ordinary refusal line, never a fence/deferral line');
  });

  test('an `unvalidated_boot` 409 is byte-for-byte the same refusal as a plain 409', async () => {
    const { now, sleepImpl } = makeClock();
    const run = async (body) => {
      const server = makeCtm({});
      const lines = [];
      const { fetchImpl } = withRestartPlan(server, () => reply(409, body));
      const status = await restartAndConfirm(fetchImpl, BASE, TARGET, {
        readyTimeoutMs: 50, readyPollMs: 1, sleepImpl, now, log: (line) => lines.push(line),
      });
      return { status, lines };
    };
    assert.deepEqual(await run(OLD_FENCE_BODY), await run({ ok: false }),
      'the removed fence body is indistinguishable from any other refusal');
  });

  test('the loop never invents a deferral: a box held on the old fence body ends as busy_timeout', async () => {
    const server = makeCtm({}); // the gate is clear; only the POST refuses
    const { now, sleepImpl } = makeClock();
    const lines = [];
    const { fetchImpl, posts } = withRestartPlan(server, () => reply(409, OLD_FENCE_BODY), now);

    const outcome = await waitForIdleAndRestart(opts(server, { sleepImpl, now }, {
      fetchImpl, idlePollMs: 15000, idleMaxMs: 45000, log: (line) => lines.push(line),
    }));

    assert.equal(outcome.status, 'busy_timeout', 'a clear gate that keeps refusing is just "never went idle"');
    assert.notEqual(outcome.status, 'unvalidated_boot');
    assert.equal(outcome.head, undefined, 'no head is ever surfaced');
    assert.equal(outcome.validated, undefined, 'no validated sha is ever surfaced');
    assert.deepEqual(posts.map((p) => p.t), [0, 15000, 30000, 45000],
      'the POST is re-tried on every clear-gate tick — no fence backoff cadence');
    assert.deepEqual(lines.filter((line) => /deferred|unvalidated|validated/.test(line)), [],
      'nothing is reported as deferred or validated');
    assert.equal(lines.filter((line) => line.startsWith('restart refused (409)')).length, posts.length,
      'every refusal gets the ordinary pre-existing line');
  });
});

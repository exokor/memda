'use strict';
// the fixer liveness probe must never call a LIVE session `gone`.
//
// THE DEFECT. `planFixer` ended a fixer attempt with `why:'gone'` on the strength of ONE boolean:
// `Boolean(deps.sessionAlive(sessionId))` (`lib/landing-fix-sessions/parts/02-is-ancestor.js`
// `buildLiveFixer`), whose production implementation is `Boolean(id && sessions.getSession(id))`
// (`lib/fleet-resolver-effects.js`) — a lookup in THIS process's in-memory session map
// (`server-state.js`). A fixer session that this process cannot SEE therefore read as DEAD, and
// `parts/01-code-red.js:181` turned that into `end = { why: 'gone' }`.
//
// A fixer session this process cannot see therefore reads as dead: its attempt ends almost
// immediately (`why:'gone'`), the request burns that attempt, a retry starts and ends the same way,
// and the request escalates `reason:'attempts'` with no human ever having looked at the red — the
// false-negative this suite pins.
//
// THE FIX (this suite is its regression). The probe is TRI-STATE — `'alive' | 'gone' | 'unknown'` —
// and only a POSITIVE `gone` ends an attempt. Production carries it as
// `lib/fleet-resolver-effects.js#sessionLiveness` (wired through `resolveEffects`, `server/init/13.js`),
// where a map MISS is `'unknown'`, never death; the one durable positive is the one-off ledger row.
//
// The suite drives the REAL `planFixer` and the REAL `createFixSessionTick` seam with the probe the
// production wiring injects, plus the REAL `createResolverEffects` probe, and asserts an attempt is NOT
// ended `gone` while its session is alive — or while the probe cannot tell.
//
// @test-inputs: ../lib/landing-fix-sessions/parts/01-code-red.js
// @test-inputs: ../lib/landing-fix-sessions/parts/02-is-ancestor.js ../lib/landing/fixer-session-end.js
// @test-inputs: ../lib/landing-fix-sessions/init/01.js
// @test-inputs: ../lib/landing-fix-sessions/state.js
// @test-inputs: ../lib/fleet-resolver-effects.js
// @test-inputs: ../lib/landing/fix-request.js
// @test-inputs: ../lib/oneoff/constants.js

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
const { createResolverEffects } = require('../lib/fleet-resolver-effects');

// The instant these cases pin the tick's clock to, so a stamped attempt reads FRESH against the
// assertions (and never hits stale ceiling).
const ATTEMPT_STARTED_AT = '2026-01-01T00:00:00.000Z';
const INCIDENT_NOW = Date.parse(ATTEMPT_STARTED_AT) + 21 * 1000;
const INCIDENT_SESSION = '00000000-0000-4000-8000-00000000f1e0';

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

/** A scratch landing world: `<repo>` is the injected "git common dir", `<repo>/landing` the root. */
function world() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fixer-liveness-'));
  tmpDirs.push(repo);
  return { repo, root: path.join(repo, 'landing') };
}

/** The injected git runner: the one `rev-parse --git-common-dir` answers the scratch repo, so the
 *  landing root is `<repo>/landing` and the suite spawns no git process. */
function fakeGit(repo) {
  return async (args) => {
    if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error(`fatal: '${args[args.length - 1]}' is not a valid ref`);
    return repo;
  };
}

function unit(file) {
  return { kind: 'test', identityKey: `test::${file}`, phase: '', file, cases: ['a case'], paths: [file] };
}

function readRequest(written) {
  return JSON.parse(fs.readFileSync(written.path, 'utf8'));
}

/**
 * One open fix request carrying a LIVE fixer stamp, written through the real store — the state a CTM
 * restart leaves on disk (`stampAttempt`'s `'started'` arm). No session is ever spawned.
 */
async function openRequestWithFixer(root, { sessionId = 'fixer-1', attempt = 1, at = ATTEMPT_STARTED_AT, file = 't/a.test.js' } = {}) {
  const written = fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit(file)] });
  await fixRequest.recordAttempt(root, written.id, { sessionId, attempt, at, outcome: 'started' });
  return written;
}

/**
 * The tick's effect seam. `sessionLiveness` / `sessionAlive` are the probe under test — exactly one is
 * wired per case, the way production wires `sessionLiveness` and an older caller wires `sessionAlive`.
 */
function effectsFor(calls, { sessionLiveness = null, sessionAlive = null, sessionIdle = null } = {}) {
  const effects = {
    prepareWorkspace: async (args) => ({ cwd: `${args.repoRoot}/fix-worktree`, branch: args.branchName }),
    resolvePick: async () => ({ model: 'claude-opus-5-5', source: 'queue_policy', argv: [] }),
    createSession: async () => ({ sessionId: 'fixer-new' }),
    sessionIdle: typeof sessionIdle === 'function' ? sessionIdle : () => false,
    sessionSpend: async () => ({ calls: 0, costMicros: 0 }),
    closeSession: async (id) => { calls.push({ effect: 'closeSession', id }); },
  };
  if (typeof sessionLiveness === 'function') effects.sessionLiveness = sessionLiveness;
  if (typeof sessionAlive === 'function') effects.sessionAlive = sessionAlive;
  return effects;
}

function closeCalls(calls) {
  return calls.filter((call) => call.effect === 'closeSession');
}

/** The record's own attempts entry for the incident session, if one was written. */
function goneAttempt(record, sessionId = INCIDENT_SESSION) {
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  return attempts.find((attempt) => attempt && attempt.sessionId === sessionId && attempt.why === 'gone');
}

// --- planFixer: only a POSITIVE `gone` ends an attempt ---------------------------------------------

describe('planFixer ends an attempt only on a positive `gone`', () => {
  const fixer = (alive) => ({ sessionId: 'fixer-1', alive, idle: false, ownJobActive: false, calls: 0 });

  test('`alive: null` (the probe cannot tell) does NOT end the attempt', () => {
    const plan = fixSessions.planFixer([], { liveFixer: fixer(null) });
    assert.strictEqual(plan.end, null, 'an unreadable probe must never end the attempt');
  });

  test('an ABSENT `alive` is not death either', () => {
    const plan = fixSessions.planFixer([], { liveFixer: { sessionId: 'fixer-1', idle: false, ownJobActive: false, calls: 0 } });
    assert.strictEqual(plan.end, null);
  });

  test('`alive: true` does not end the attempt; `alive: false` still does', () => {
    assert.strictEqual(fixSessions.planFixer([], { liveFixer: fixer(true) }).end, null);
    assert.deepStrictEqual(fixSessions.planFixer([], { liveFixer: fixer(false) }).end, { sessionId: 'fixer-1', why: 'gone' });
  });

  test('the `budget` and `idle` arms are untouched by the tri-state change', () => {
    // arithmetic must be exactly as it was: an unreadable liveness fact still lets the OTHER
    // two arms end the attempt, or a fixer the probe cannot see could hang for ever.
    const budget = fixSessions.planFixer([], { liveFixer: { ...fixer(null), calls: 93 }, maxCalls: 92 });
    assert.deepStrictEqual(budget.end, { sessionId: 'fixer-1', why: 'budget' });

    const idle = fixSessions.planFixer([], {
      liveFixer: { ...fixer(null), idle: true },
      idlePasses: 2,
      idleNudges: 1,
    });
    assert.deepStrictEqual(idle.end, { sessionId: 'fixer-1', why: 'idle' });

    // ...and the nudge rung still comes first, unchanged.
    const nudge = fixSessions.planFixer([], {
      liveFixer: { ...fixer(null), idle: true },
      idlePasses: 2,
      idleNudges: 0,
    });
    assert.deepStrictEqual(nudge.nudge, { sessionId: 'fixer-1', rung: 'idle_nudge' });
    assert.strictEqual(nudge.end, null);
  });
});

// --- the real tick seam ----------------------------------------------------------------------------

describe('the tick never ends an attempt on an unreadable probe', () => {
  test('a probe that CANNOT TELL (`unknown`) leaves the attempt running', async () => {
    const { repo, root } = world();
    const written = await openRequestWithFixer(root, { sessionId: INCIDENT_SESSION });
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionLiveness: () => 'unknown' }),
      runGit: fakeGit(repo),
      now: () => INCIDENT_NOW,
    });

    await tick.tick();

    assert.deepStrictEqual(closeCalls(calls), [], 'the session this process cannot see is NOT closed');
    const record = readRequest(written);
    assert.strictEqual(goneAttempt(record), undefined, 'no `why:"gone"` attempt is written');
    assert.deepStrictEqual(record.fixer, {
      sessionId: INCIDENT_SESSION, attempt: 1, at: ATTEMPT_STARTED_AT, startedAt: ATTEMPT_STARTED_AT,
    }, 'the open stamp survives, so single-flight keeps the attempt');
  });

  test('the session is genuinely ALIVE — the attempt is not ended', async () => {
    const { repo, root } = world();
    const written = await openRequestWithFixer(root, { sessionId: INCIDENT_SESSION });
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionLiveness: () => 'alive' }),
      runGit: fakeGit(repo),
      // PIN the clock to the fixture instant (as the sibling cases already do).
      // Without it the fixture's `ATTEMPT_STARTED_AT` is 3 days old against the real
      // `Date.now()`, so `planFixer`'s `expired` arm — `alive === true` && !ownJobActive && age >=
      // FIXER_CLAIM_MAX_AGE_MS — ends the attempt and the assertion fails. This is a FIXTURE gap,
      // not a defect in the `expired` arm.
      now: () => INCIDENT_NOW,
    });

    await tick.tick();

    assert.deepStrictEqual(closeCalls(calls), []);
    const record = readRequest(written);
    assert.strictEqual(goneAttempt(record), undefined);
    assert.ok(record.fixer, 'the fixer is still the live one');
  });

  test('a POSITIVE `gone` still ends the attempt — the honest path is not disabled', async () => {
    const { repo, root } = world();
    const written = await openRequestWithFixer(root, { sessionId: INCIDENT_SESSION });
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionLiveness: () => 'gone' }),
      runGit: fakeGit(repo),
      now: () => INCIDENT_NOW,
    });

    const acted = await tick.tick();

    assert.deepStrictEqual(closeCalls(calls), [{ effect: 'closeSession', id: INCIDENT_SESSION }],
      'a session proven gone is closed exactly once');
    assert.deepStrictEqual(acted, [written.id]);
    const record = readRequest(written);
    assert.strictEqual(record.fixer, undefined, 'the ended attempt loses the stamp');
    assert.deepStrictEqual(record.attempts.map((attempt) => ({ sessionId: attempt.sessionId, outcome: attempt.outcome, why: attempt.why })), [
      { sessionId: INCIDENT_SESSION, outcome: 'failed', why: 'gone' },
    ]);
  });

  test('the older BOOLEAN probe keeps its exact meaning (its other callers must not move)', async () => {
    const alive = world();
    const aliveWritten = await openRequestWithFixer(alive.root, { sessionId: INCIDENT_SESSION });
    const aliveCalls = [];
    await fixSessions.createFixSessionTick({
      repoRoot: alive.repo,
      effects: effectsFor(aliveCalls, { sessionAlive: () => true }),
      runGit: fakeGit(alive.repo),
      // Pin the clock (see the sibling case) so the fixture does not read
      // as older than FIXER_CLAIM_MAX_AGE_MS and trip the `expired` arm.
      now: () => INCIDENT_NOW,
    }).tick();
    assert.deepStrictEqual(closeCalls(aliveCalls), [], '`sessionAlive: () => true` is still alive');
    assert.ok(readRequest(aliveWritten).fixer);

    const dead = world();
    const deadWritten = await openRequestWithFixer(dead.root, { sessionId: INCIDENT_SESSION });
    const deadCalls = [];
    const acted = await fixSessions.createFixSessionTick({
      repoRoot: dead.repo,
      effects: effectsFor(deadCalls, { sessionAlive: () => false }),
      runGit: fakeGit(dead.repo),
      now: () => INCIDENT_NOW,
    }).tick();
    assert.deepStrictEqual(closeCalls(deadCalls), [{ effect: 'closeSession', id: INCIDENT_SESSION }],
      '`sessionAlive: () => false` is still gone — the legacy contract is pinned');
    assert.deepStrictEqual(acted, [deadWritten.id]);
  });
});

// --- the one-off ledger: the ONE durable positive ------------------------------------------------

describe('the one-off ledger is the durable positive when the map cannot tell', () => {
  function ledgerWith(state, calls) {
    return {
      bySession: () => ({ id: 'oneoff-1', state }),
      beginEnd: (id, args) => { calls.push({ effect: 'beginEnd', id, args }); },
    };
  }

  test('a LIVE row (`running`) keeps the attempt running — the restart state', async () => {
    const { repo, root } = world();
    const written = await openRequestWithFixer(root, { sessionId: INCIDENT_SESSION });
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionLiveness: () => 'unknown' }),
      ledger: ledgerWith('running', calls),
      runGit: fakeGit(repo),
      now: () => INCIDENT_NOW,
    });

    await tick.tick();

    assert.deepStrictEqual(closeCalls(calls), []);
    assert.strictEqual(goneAttempt(readRequest(written)), undefined);
    assert.ok(readRequest(written).fixer, 'a `running` one-off is not a gone session');
  });

  test('a TERMINAL row (`landed`) is a positive gone — the attempt ends', async () => {
    const { repo, root } = world();
    const written = await openRequestWithFixer(root, { sessionId: INCIDENT_SESSION });
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionLiveness: () => 'unknown' }),
      ledger: ledgerWith('landed', calls),
      runGit: fakeGit(repo),
    });

    const acted = await tick.tick();

    assert.deepStrictEqual(acted, [written.id]);
    assert.deepStrictEqual(calls.filter((call) => call.effect === 'beginEnd').map((call) => call.args), [{ why: 'gone' }],
      'the ledger row is moved to `ending` with the why — one closer, never a second close path');
    const record = readRequest(written);
    assert.strictEqual(record.fixer, undefined);
    assert.deepStrictEqual(record.attempts.map((attempt) => ({ sessionId: attempt.sessionId, outcome: attempt.outcome, why: attempt.why })), [
      { sessionId: INCIDENT_SESSION, outcome: 'failed', why: 'gone' },
    ]);
  });

  test('a `reaped` row is a positive gone; an unrecognised state is NOT', async () => {
    const reaped = world();
    const reapedWritten = await openRequestWithFixer(reaped.root, { sessionId: INCIDENT_SESSION });
    const reapedCalls = [];
    const reapedActed = await fixSessions.createFixSessionTick({
      repoRoot: reaped.repo,
      effects: effectsFor(reapedCalls, { sessionLiveness: () => 'unknown' }),
      ledger: ledgerWith('reaped', reapedCalls),
      runGit: fakeGit(reaped.repo),
      now: () => INCIDENT_NOW,
    }).tick();
    assert.deepStrictEqual(reapedActed, [reapedWritten.id], '`reaped` is over');

    const odd = world();
    const oddWritten = await openRequestWithFixer(odd.root, { sessionId: INCIDENT_SESSION });
    const oddCalls = [];
    const oddActed = await fixSessions.createFixSessionTick({
      repoRoot: odd.repo,
      effects: effectsFor(oddCalls, { sessionLiveness: () => 'unknown' }),
      ledger: ledgerWith('something_new', oddCalls),
      runGit: fakeGit(odd.repo),
      now: () => INCIDENT_NOW,
    }).tick();
    assert.strictEqual(goneAttempt(readRequest(oddWritten)), undefined);
    assert.ok(!oddActed.includes(oddWritten.id), 'a state we do not recognise is never read as death');
  });
});

// --- the production probe itself -------------------------------------------------------------------

describe('the production probe: a map MISS is `unknown`, never `gone`', () => {
  function effectsOver(map) {
    return createResolverEffects({ getSession: (id) => map.get(id) });
  }

  test('a session absent from this process\'s map is UNKNOWN', () => {
    const map = new Map();
    const effects = effectsOver(map);
    assert.strictEqual(effects.sessionLiveness(INCIDENT_SESSION), 'unknown',
      'absence from the local map is not proof of death — the old boolean said `false`, i.e. gone');
    // ...while the older boolean keeps saying what it always said (its other callers rely on it).
    assert.strictEqual(effects.sessionAlive(INCIDENT_SESSION), false);
  });

  test('a record in the map is ALIVE unless it is positively ended', () => {
    const map = new Map();
    map.set('live', { id: 'live' });
    map.set('exited', { id: 'exited', _exited: true });
    map.set('killed', { id: 'killed', _intentionalKill: true });
    map.set('closing', { id: 'closing', _closing: true });
    const effects = effectsOver(map);

    assert.strictEqual(effects.sessionLiveness('live'), 'alive');
    assert.strictEqual(effects.sessionLiveness('exited'), 'gone');
    assert.strictEqual(effects.sessionLiveness('killed'), 'gone');
    assert.strictEqual(effects.sessionLiveness('closing'), 'gone');
  });

  test('a missing id or a box with no session reader is UNKNOWN, never a throw', () => {
    const effects = effectsOver(new Map());
    assert.strictEqual(effects.sessionLiveness(''), 'unknown');
    assert.strictEqual(effects.sessionLiveness(null), 'unknown');
    assert.strictEqual(effects.sessionLiveness(undefined), 'unknown');
    assert.strictEqual(createResolverEffects({}).sessionLiveness('x'), 'unknown');
  });

  test('the production wiring is what the tick reads (no second rule)', async () => {
    // The real probe, over a map that does NOT hold the incident session, injected into the real tick:
    // the attempt must survive — which is exactly what the false `gone` broke.
    const { repo, root } = world();
    const written = await openRequestWithFixer(root, { sessionId: INCIDENT_SESSION });
    const calls = [];
    const effects = effectsFor(calls, {});
    Object.assign(effects, { sessionLiveness: effectsOver(new Map()).sessionLiveness });

    await fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo), now: () => INCIDENT_NOW }).tick();

    assert.deepStrictEqual(closeCalls(calls), []);
    assert.strictEqual(goneAttempt(readRequest(written)), undefined);
    assert.ok(readRequest(written).fixer);
  });
});

// - (harness fix): the stale ceiling on the REAL tick ----------------------------------------
//
// makes an unreadable probe (`'unknown'` → `alive: null`) a non-death, so an attempt whose session
// is missing from CTM's process-local map had NO termination arm: no `'gone'` (that needs `false`), no
// `'budget'` (its calls read 0), no idle end (an absent session is not idle) and no
// `'work_item_closed'` (its stamped requests are still OPEN). The tick then returned no spawn and no end
// on every pass, for ever. This suite drives the REAL tick over a real scratch
// world to prove the ceiling (`FIXER_STALE_ATTEMPT_MS`, 2 h) settles the attempt `why:'stale'` — never
// `'gone'` — and that the NEXT pass dispatches the waiting work.
describe('the tick ends an attempt it cannot see once it is older than the ceiling', () => {
  const HOUR = 60 * 60 * 1000;
  const NOW = Date.parse('2026-11-23T05:00:00.000Z');

  /** An OPEN `quarantine_fix` request with no `fixer` stamp — work waiting for a fixer. */
  function openWaiting(root, file) {
    return fixRequest.writeFixRequest(root, { kind: 'quarantine_fix', units: [unit(file)] });
  }

  /** The tick's effects with `createSession` RECORDED (the base fixture does not count spawns). */
  function recordingEffects(calls, options) {
    const effects = effectsFor(calls, options);
    let sessions = 0;
    effects.createSession = async () => {
      sessions += 1;
      calls.push({ effect: 'createSession' });
      return { sessionId: `fixer-new-${sessions}` };
    };
    return effects;
  }

  /** Every request record currently carrying a `fixer` stamp. */
  function stampedRequests(root) {
    const dir = path.join(root, 'fix-requests');
    return fs.readdirSync(dir)
      .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
      .filter((record) => record && record.fixer);
  }

  test('pass 1 settles the unreadable attempt `stale`; pass 2 dispatches the waiting requests', async () => {
    const { repo, root } = world();
    const staleAt = new Date(NOW - 3 * HOUR).toISOString();
    // rule 5 (`FIXER_MAX_CLUSTER = 4`): the fixture is exactly one cluster wide — three waiting
    // requests plus the stale one — so pass 2 can dispatch the WHOLE open set and this case keeps
    // asserting the thing it is about (the ceiling settles the attempt, the next pass dispatches the
    // waiting work), not the cluster slice, which the unit suites pin.
    const waiting = [0, 1, 2].map((index) => openWaiting(root, `t/wait-${index}.test.js`));
    // The 4th request carries a `fixer` stamp 3 h before now, from a session this process cannot see.
    const stale = await openRequestWithFixer(root, { sessionId: 'fixer-stale', at: staleAt, file: 't/stale.test.js' });

    const calls = [];
    let now = NOW;
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: recordingEffects(calls, { sessionLiveness: () => 'unknown' }),
      runGit: fakeGit(repo),
      now: () => now,
    });

    // pass 1 — the attempt is three hours old and the probe cannot tell: settle it, spawn nothing.
    await tick.tick();
    assert.deepStrictEqual(calls.filter((call) => call.effect === 'createSession'), [],
      'the settle pass starts no fixer');
    const settled = readRequest(stale);
    assert.strictEqual(settled.fixer, undefined, 'the single-flight stamp is released');
    const staleAttempt = (settled.attempts || []).find((attempt) => attempt.sessionId === 'fixer-stale');
    assert.ok(staleAttempt, 'the ended attempt is recorded');
    assert.strictEqual(staleAttempt.outcome, 'failed');
    assert.strictEqual(staleAttempt.why, 'stale', 'recorded `stale`, never `gone`');
    assert.strictEqual(goneAttempt(settled, 'fixer-stale'), undefined, 'no `why:"gone"` record is written');
    assert.strictEqual(staleAttempt.startedAt, staleAt, 'the record keeps the attempt\'s own start instant');
    void waiting;

    // pass 2 (30 s later) — nothing is live now, so the waiting work is dispatched: ONE session...
    now = NOW + 30000;
    await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'createSession').length, 1,
      'exactly one fixer — one cluster, one session');
    // ...and every request is stamped with it: the three that waited, plus the settled one (still an open
    // red with no fixer stamp after its attempt was settled).
    for (const written of waiting) {
      const record = readRequest(written);
      assert.strictEqual(record.fixer && record.fixer.sessionId, 'fixer-new-1',
        'a waiting request is stamped with the new fixer');
    }
    assert.strictEqual(stampedRequests(root).length, 4, 'all open requests share the one new fixer');
  });

  test('a FRESH unreadable attempt is left running on the real tick — is preserved', async () => {
    const { repo, root } = world();
    const freshAt = new Date(NOW - 1000).toISOString();
    const written = await openRequestWithFixer(root, { sessionId: INCIDENT_SESSION, at: freshAt });

    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: recordingEffects(calls, { sessionLiveness: () => 'unknown' }),
      runGit: fakeGit(repo),
      now: () => NOW,
    });

    await tick.tick();

    assert.deepStrictEqual(closeCalls(calls), [], 'a young attempt is not closed');
    assert.strictEqual(goneAttempt(readRequest(written)), undefined, 'and never recorded `gone`');
    assert.ok(readRequest(written).fixer, 'the stamp survives — single-flight keeps the attempt');
    assert.strictEqual(calls.filter((call) => call.effect === 'createSession').length, 0,
      'and no second fixer is started');
  });
});

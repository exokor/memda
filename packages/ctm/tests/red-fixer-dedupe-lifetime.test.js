'use strict';
// Incident ("two live red fixers on one request set"): the two REGRESSIONS the durable
// fixer claim (`lib/landing/fixer-spawn-guard.js`) fixes, driven end to end through the real tick.
//
// The observed shape:
//   (a) two live red fixers (pids 12345 and  67890) BOTH titled "Red fixer for 13 fix request(s): …"
//       — the same request set, started ~10 min apart. The single-flight lock was the `fixer` STAMP on
//       the request records; the stamp is written only AFTER the session exists and is deleted the
//       moment an attempt is settled (`fix-request.js#stampAttempt`), and `endAttempt` never confirms
//       the session is gone. So a SETTLED-but-still-LIVE session owned nothing on disk and the next
//       pass spawned a second fixer over the same requests.
//   (b) a long-lived fixer: `planFixer`'s only age bound
//       (`why:'stale'`) requires the probe to answer `alive === null`; a session the process can SEE
//       was never ended on age at all.
//
// Unit tier: every effect is stubbed (no session is created, no port opened, no network, no git, no
// child process) and the clock is injected, so "10 minutes later" / "3 hours later" are fixtures.
// This suite NEVER starts, signals or touches a real fixer.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
const spawnGuard = require('../lib/landing/fixer-spawn-guard');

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

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** A scratch landing world: `<repo>` is the injected "git common dir", `<repo>/landing` the root. */
function world() {
  const repo = mkTmp('ctm-red-fixer-dedupe-');
  return { repo, root: path.join(repo, 'landing') };
}

/** The injected git runner: one `rev-parse --git-common-dir` answering the scratch repo (no git process). */
function fakeGit(repo) {
  const runGit = async (args) => {
    if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('fatal: not a valid ref');
    return repo;
  };
  return { runGit };
}

function unit(file, cases = ['a case']) {
  return { kind: 'test', identityKey: `test::${file}`, phase: '', file, cases, paths: [file] };
}

function writeRequest(root, { kind = 'fix_forward', file = 't/a.test.js', ...rest } = {}) {
  return fixRequest.writeFixRequest(root, { kind, units: [unit(file)], ...rest });
}

function readRequest(written) {
  return JSON.parse(fs.readFileSync(written.path, 'utf8'));
}

/** Recording stubs for every effect the tick reads. `sessionAlive` is a closure so a test can flip the
 *  fixer's liveness between passes; nothing here starts a real session. */
function effectsFor(calls, options = {}) {
  let sessions = 0;
  return {
    prepareWorkspace: async (args) => ({ cwd: `${args.repoRoot}/fix-worktree`, branch: args.branchName }),
    resolvePick: async () => ({ model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] }),
    createSession: async () => {
      sessions += 1;
      calls.push({ effect: 'createSession', sessionId: `fixer-${sessions}` });
      return { sessionId: `fixer-${sessions}` };
    },
    sessionAlive: typeof options.sessionAlive === 'function' ? options.sessionAlive : () => false,
    sessionIdle: () => false,
    sessionSpend: async () => ({ calls: 0, costMicros: 0 }),
    closeSession: async (id) => { calls.push({ effect: 'closeSession', id }); },
  };
}

function createdSessions(calls) {
  return calls.filter((call) => call.effect === 'createSession');
}

function closedSessions(calls) {
  return calls.filter((call) => call.effect === 'closeSession').map((call) => call.id);
}

/** A tick over one scratch world with an injected clock (an object so the test can advance it). */
function tickFor({ repo, calls, clock, sessionAlive = () => true, ledger = null }) {
  const effects = effectsFor(calls, { sessionAlive });
  return fixSessions.createFixSessionTick({
    repoRoot: repo,
    effects,
    ledger,
    runGit: fakeGit(repo).runGit,
    now: () => clock.value,
  });
}

/**
 * A fake one-off ledger whose rows are keyed by session. `beginEnd` THROWS
 * on any row, exactly as the real ledger refuses a terminal row (`lib/oneoff/ledger.js:320`
 * `oneoff_transition_invalid`, `requireRow`/`ONEOFF_LIVE_STATES`) — so a test that reaches `beginEnd` for
 * a terminal row fails loudly here instead of silently passing. `intent`/`bind`/`end` are the no-ops the
 * spawn seam needs; no database is opened.
 */
function fakeLedgerFor(rows) {
  const bySession = new Map((Array.isArray(rows) ? rows : []).map((row) => [row.ctm_session_id, row]));
  return {
    intent: () => ({ id: 'oo_test' }),
    bind: () => {},
    end: () => {},
    bySession: (id) => bySession.get(id) || null,
    beginEnd: (id) => { throw new Error(`one-off attempt ${id} is terminal; it cannot end again`); },
  };
}

describe('red-fixer dedupe and lifetime', () => {
  test('two dispatch ticks over one request set spawn ONE fixer, even after the attempt is settled while its session is still live', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-24T15:00:14.000Z') };
    const tick = tickFor({ repo, calls, clock });

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'the first pass spawns exactly one fixer');
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1', 'the cluster stamp names it');
    const firstClaim = spawnGuard.readFixerClaim(root);
    assert.strictEqual(firstClaim.sessionId, 'fixer-1', 'the durable claim names the same session');

    // Shape (a): the attempt is SETTLED — exactly what `endAttempt`'s `why:'budget'` does —
    // which deletes the `fixer` stamp, but the fixer's session is STILL ALIVE.
    await fixRequest.recordAttempt(root, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: new Date(clock.value).toISOString(), outcome: 'ok', why: '',
    });
    assert.strictEqual(readRequest(written).fixer, undefined, 'the single-flight stamp is gone');
    clock.value += 56 * 1000; // the second fixer arrived 56 s later

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'no second fixer: the still-live claim owns the repository, not the stamp');
    assert.strictEqual(spawnGuard.readFixerClaim(root).token, firstClaim.token, 'the claim was neither taken over nor released');
  });

  test('a fixer past the claim max age loses its claim, and its requests are handed off and dispatchable again', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-24T09:32:10.000Z') };
    const tick = tickFor({ repo, calls, clock });

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'the first pass spawns the fixer');
    const firstClaim = spawnGuard.readFixerClaim(root);

    // Past the 2 h max age, with the session STILL ALIVE — the 3 d 6 h fixer of the incident. The
    // tick's next pass must END the stalled attempt (`why:'expired'`) and record the hand-off on disk.
    clock.value += spawnGuard.FIXER_CLAIM_MAX_AGE_MS + 60 * 1000;
    await tick.tick();

    assert.deepStrictEqual(closedSessions(calls), ['fixer-1'], 'the stalled attempt is ended, not signalled');
    assert.strictEqual(readRequest(written).fixer, undefined, 'its attempt is settled: the requests are unstamped');
    const expired = spawnGuard.readFixerClaim(root);
    assert.ok(expired.expiredAt, 'the hand-off is a RECORD on disk an operator can see');
    assert.strictEqual(expired.token, firstClaim.token, 'the expired claim still names the old owner; nothing was killed');
    assert.strictEqual(spawnGuard.fixerClaimBlocking(expired, { nowMs: clock.value }), false, 'the expired claim no longer blocks');

    // The next pass: the requests are dispatchable again and a FRESH fixer takes over.
    clock.value += 30 * 1000;
    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 2, 'a fresh fixer is handed the requests');
    assert.strictEqual(spawnGuard.readFixerClaim(root).sessionId, 'fixer-2', 'and owns the repository');
  });

  test('a live, in-bound fixer keeps its claim across passes', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-24T12:00:00.000Z') };
    const tick = tickFor({ repo, calls, clock });

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1);
    const firstClaim = spawnGuard.readFixerClaim(root);

    // 1 h in — under the 2 h max age — and the session is alive. Nothing is ended, nothing is spawned.
    clock.value += 60 * 60 * 1000;
    const acted = await tick.tick();
    assert.deepStrictEqual(acted, [], 'an in-bound live fixer is left alone');
    assert.strictEqual(createdSessions(calls).length, 1, 'no second fixer');
    assert.deepStrictEqual(closedSessions(calls), [], 'the attempt is not ended on age yet');
    const claim2 = spawnGuard.readFixerClaim(root);
    assert.strictEqual(claim2.token, firstClaim.token, 'the claim is unchanged');
    assert.strictEqual(claim2.expiredAt || '', '', 'and not expired');
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1', 'the attempt stamp is intact');
  });

  // The SETTLED-attempt gap: `planFixer`'s `expired` arm (01-code-red.js:396) only sees a STAMPED,
  // live attempt; once the attempt is SETTLED its `fixer` stamp is gone, so `plan.end` is `null` and
  // NOTHING closes the session — a settled attempt can run on for days. The tick's ended-session
  // finalizer must close it through the reaper path even with no stamp left.
  test('a SETTLED attempt whose session is still alive is closed once its claim expires (the 3 d 6 h gap)', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-21T23:02:45.000Z') };
    const tick = tickFor({ repo, calls, clock });

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'the first pass spawns the fixer');
    assert.strictEqual(spawnGuard.readFixerClaim(root).sessionId, 'fixer-1');
    // The attempt is SETTLED `ok` — the stamp is deleted, so `planFixer` will produce no `end` for it.
    await fixRequest.recordAttempt(root, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: new Date(clock.value).toISOString(), outcome: 'ok', why: '',
    });
    assert.strictEqual(readRequest(written).fixer, undefined, 'no stamp: no planner `end` arm can fire');
    // The session has NO ledger row here (the unit seam), so the close is the owner's `closeSession`.
    assert.deepStrictEqual(closedSessions(calls), [], 'nothing closed it yet');
    clock.value += spawnGuard.FIXER_CLAIM_MAX_AGE_MS + 60 * 1000;

    const acted = await tick.tick();
    assert.deepStrictEqual(closedSessions(calls), ['fixer-1'], 'the finalizer closes the settled session that nothing else would');
    assert.ok(acted.includes(written.id), 'the pass reports the handed-off request');
    // The hand-off is a RECORD on disk (the expired claim), and the SAME pass hands the requests to a
    // fresh fixer — the expired claim is kept, a new one is appended beside it.
    const held = spawnGuard.readFixerClaims(root);
    assert.ok(held.some((entry) => entry.expiredAt && entry.sessionId === 'fixer-1'), 'the old claim records the hand-off');
    assert.strictEqual(createdSessions(calls).length, 2, 'and a fresh fixer takes the requests');
  });

  // With the stamp STILL present, `plan.end` (`why:'expired'`) is the ONE path that ends
  // the attempt — the finalizer must not close the same session a second time.
  test('a still-stamped attempt past the max age is ended EXACTLY ONCE', async () => {
    const { repo, root } = world();
    writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-24T09:32:10.000Z') };
    const tick = tickFor({ repo, calls, clock });

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1);
    clock.value += spawnGuard.FIXER_CLAIM_MAX_AGE_MS + 60 * 1000;
    await tick.tick();
    assert.deepStrictEqual(closedSessions(calls), ['fixer-1'], 'ended once, not once per claimant');
  });

  // The TERMINAL-but-UNREAPED ledger-row shape: a row (`landed`, `reaped_at: null`) must NOT read as
  // "already closed". `beginEnd` REFUSES a terminal row (`lib/oneoff/ledger.js:320`), so without a
  // REAP nothing closed the session and the fixer outlived its attempt.
  test('an EXPIRED claim whose ledger row is terminal-but-UNREAPED is closed through closeSession', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-21T23:02:45.000Z') };
    const ledger = fakeLedgerFor([{ id: 'oo_landed', ctm_session_id: 'fixer-1', state: 'landed', reaped_at: null }]);
    const tick = tickFor({ repo, calls, clock, ledger });

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'the fixer spawns');
    // The attempt is SETTLED, so `planFixer` produces NO `end` — only the claim finalizer can close it.
    await fixRequest.recordAttempt(root, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: new Date(clock.value).toISOString(), outcome: 'ok', why: '',
    });
    clock.value += spawnGuard.FIXER_CLAIM_MAX_AGE_MS + 60 * 1000;

    await tick.tick();
    assert.deepStrictEqual(closedSessions(calls), ['fixer-1'],
      'the terminal-but-unreaped session is closed directly (reaped_at null is NOT "already closed")');
  });

  test('a REAPED ledger row is already closed — closeSession is NOT called', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-21T23:02:45.000Z') };
    const ledger = fakeLedgerFor([{
      id: 'oo_reaped', ctm_session_id: 'fixer-1', state: 'reaped', reaped_at: Date.parse('2026-11-21T23:30:00.000Z'),
    }]);
    const tick = tickFor({ repo, calls, clock, ledger });

    await tick.tick();
    await fixRequest.recordAttempt(root, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: new Date(clock.value).toISOString(), outcome: 'ok', why: '',
    });
    clock.value += spawnGuard.FIXER_CLAIM_MAX_AGE_MS + 60 * 1000;

    await tick.tick();
    assert.deepStrictEqual(closedSessions(calls), [], 'a reaped row is already closed: nothing is closed again');
  });

  test('endAttempt on a terminal-but-unreaped row closes the session directly', async () => {
    const { repo, root } = world();
    writeRequest(root, { file: 't/red.test.js' });
    const calls = [];
    const clock = { value: Date.parse('2026-11-24T09:32:10.000Z') };
    const ledger = fakeLedgerFor([{ id: 'oo_landed2', ctm_session_id: 'fixer-1', state: 'landed', reaped_at: null }]);
    const tick = tickFor({ repo, calls, clock, ledger });

    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1);
    // The stamp is STILL present, so `plan.end` fires `why:'expired'` → `endAttempt`. Its `beginEnd` on the
    // terminal row THROWS (the real ledger refuses it); the fall-through must close the session directly.
    clock.value += spawnGuard.FIXER_CLAIM_MAX_AGE_MS + 60 * 1000;
    await tick.tick();
    assert.deepStrictEqual(closedSessions(calls), ['fixer-1'],
      'a terminal-but-unreaped row is closed directly, not left open by beginEnd throwing');
  });
});

'use strict';
// The red-fixer NUDGE rung, split out of tests/landing-fix-sessions.test.js.
//
// This file exists because that suite crossed the 1500-line `lint/file-size.config.json` cap when the
// nudge cases were added, and the repo's own remedy for exactly this file is a split (precedent:
// the claimed-close proof contract moved into tests/landing-fix-claim-proof.test.js).
//
// It owns three blocks, moved here VERBATIM from tests/landing-fix-sessions.test.js:
//   `planFixer — nudge before the idle end`,
//   `planFixer — a spawn that never ran does not consume an attempt`, and
//   `createFixSessionTick — a fixer that dies inside its first tick is retried`;
// plus the TICK-level cases proving the rung is EXECUTED — an idle fixer is re-prompted (not ended),
// and only a fixer still idle after the nudge was spent is ended `why:'idle'`.
//
// The fixtures below are deliberately DUPLICATED from the original rather than imported: the original
// keeps its own module-scope helpers and its own `after` hook, and a hidden cross-file dependency on
// that scope is worse than a duplicated cheap test helper (the same note tests/landing-fix-claim-proof.test.js
// carries — see `tools/split-file.js`'s refusal of the shared-fixture layout it was handed).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
const { createResolverEffects } = require('../lib/fleet-resolver-effects');

// --- fixtures: copied verbatim from tests/landing-fix-sessions.test.js (see the header note) ---------

const DAY = '2026-11-15';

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
  const repo = mkTmp('ctm-red-fixer-');
  return { repo, root: path.join(repo, 'landing') };
}

// The injected git runner: one `rev-parse --git-common-dir` answering the scratch repo, so the suite
// spawns no git process and the landing root is `<repo>/landing`.
//
// `branches` are the branch names that ALREADY exist: the spawn guard's
// `git rev-parse --verify --quiet refs/heads/<name>` probe exits non-zero (throws, as the real async
// runner does) for every name that is not in the list, which is the "the name is free" answer.
function fakeGit(repo, { branches = [], showFiles = null } = {}) {
  const calls = [];
  const runGit = async (args, options) => {
    calls.push({ args, cwd: options && options.cwd });
    if (args[0] === '--no-optional-locks' && args[1] === 'show') return showAt(repo, showFiles, args[2]);
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const name = String(args[args.length - 1] || '').replace(/^refs\/heads\//, '');
      if (branches.includes(name)) return name;
      throw new Error(`fatal: '${name}' is not a valid ref`);
    }
    return repo;
  };
  return { runGit, calls };
}

// The `git show <revision>:<path>` arm the release reader calls
// (`fix-request.js#readActiveQuarantineEntriesAt` -> `02-is-ancestor.js#gitShowAt`). The LEDGERS ARE READ
// AT A REVISION, so a case can make the revision DIVERGE from the checkout: `showFiles` is keyed by the
// repo-relative path (`tests/quarantine.json`) and a `null` value means "not in that revision". Without
// `showFiles` the checkout's own bytes are served, which is the steady state — the checkout IS V. A
// missing path throws, as `git show` exits non-zero; the reader reads that as "no ledger here", never as
// a release.
function showAt(repo, showFiles, spec) {
  const rel = String(spec || '').slice(String(spec || '').indexOf(':') + 1);
  if (showFiles) {
    const text = showFiles[rel];
    if (typeof text === 'string') return text;
  } else {
    const abs = path.join(repo, rel);
    if (fs.existsSync(abs)) return fs.readFileSync(abs, 'utf8');
  }
  throw new Error(`fatal: path '${rel}' does not exist in the requested revision`);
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

function outStamp(iso = `${DAY}T00:00:00.000Z`) {
  return iso;
}

/**
 * Recording stubs for every effect the tick reads. `options.sessionAlive`/`sessionIdle` are closures so
 * a test can flip a fixer's liveness between passes; the rest are recorders. `nudgeSession` is
 * a recorder too — its absence is "this tick cannot re-prompt", which the tick tells the planner.
 */
function effectsFor(calls, options = {}) {
  let sessions = 0;
  const effects = {
    prepareWorkspace: async (args) => {
      calls.push({ effect: 'prepareWorkspace', args });
      return { cwd: `${args.repoRoot}/fix-worktree`, branch: args.branchName };
    },
    resolvePick: async (args) => {
      calls.push({ effect: 'resolvePick', args });
      return { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] };
    },
    createSession: async (args) => {
      calls.push({ effect: 'createSession', args });
      sessions += 1;
      return { sessionId: `fixer-${sessions}` };
    },
    sessionAlive: typeof options.sessionAlive === 'function' ? options.sessionAlive : () => false,
    sessionIdle: typeof options.sessionIdle === 'function' ? options.sessionIdle : () => false,
    sessionSpend: async (id) => {
      calls.push({ effect: 'sessionSpend', id });
      return { calls: typeof options.calls === 'function' ? options.calls(id) : (options.calls || 0), costMicros: 0 };
    },
    closeSession: async (id) => { calls.push({ effect: 'closeSession', id }); },
  };
  // Only wired when the case asks for it — an unwired tick keeps the plain idle end.
  if (options.nudgeSession !== false) {
    effects.nudgeSession = async (id, opts) => {
      calls.push({ effect: 'nudgeSession', id, opts });
      return { sent: true };
    };
  }
  return effects;
}

function createdSessions(calls) {
  return calls.filter((call) => call.effect === 'createSession');
}

function nudgeCalls(calls) {
  return calls.filter((call) => call.effect === 'nudgeSession');
}

function closeCalls(calls) {
  return calls.filter((call) => call.effect === 'closeSession');
}

// --- the PLANNER's half — an idle fixer is nudge-first -------------------------------------------------------
//
// A fix session can end — and be recorded as a failed attempt — without the fixer ever having acted on
// its own request, so the request escalates with nobody having looked at the red. The one-off ladder
// already had the missing rung — `lib/oneoff/ladder.js`'s `{rung:'idle_nudge'}`, one nudge then a
// nudge-window wait — and the fixer path had none. These cases pin both halves:
//
//   * the idle fixer is nudged ONCE (the ladder's own rung word), and only a fixer still idle after that
//     nudge is ended with the existing `why:'idle'`;
//   * a session that goes `gone` inside a single tick is RECORDED (the record is the audit trail) but
//     does not COUNT against FIXER_MAX_FAILED_ATTEMPTS, so the request is retried instead of escalated.
const idleFixer = { sessionId: 'fixer-1', alive: true, idle: true, ownJobActive: false, calls: 0 };

describe('planFixer — nudge before the idle end', () => {
  test('an idle fixer with no own job is NUDGED first, never ended', () => {
    const plan = fixSessions.planFixer([], { liveFixer: idleFixer, idlePasses: 2, idleNudges: 0 });
    assert.deepStrictEqual(plan.nudge, { sessionId: 'fixer-1', rung: 'idle_nudge' },
      "the one-off ladder's own rung word, spelled once");
    assert.strictEqual(plan.end, null, 'the attempt is not given up on before the nudge is spent');
    assert.strictEqual(plan.spawn, null, 'a nudged fixer is still the live fixer: nothing is spawned');
  });

  test('a fixer still idle after the nudge IS ended, with the existing why', () => {
    const plan = fixSessions.planFixer([], { liveFixer: idleFixer, idlePasses: 2, idleNudges: 1 });
    assert.strictEqual(plan.nudge, null);
    assert.deepStrictEqual(plan.end, { sessionId: 'fixer-1', why: 'idle' }, 'the same outcome word as before the nudge rung');
  });

  test('below the idle threshold nothing happens; a fixer with a landing job of its own is never nudged', () => {
    assert.deepStrictEqual(
      fixSessions.planFixer([], { liveFixer: idleFixer, idlePasses: 1, idleNudges: 0 }),
      { notify: [], nudge: null, end: null, escalate: [], spawn: null, defer: null },
      'one idle pass is not enough',
    );
    const busy = { ...idleFixer, ownJobActive: true };
    const plan = fixSessions.planFixer([], { liveFixer: busy, idlePasses: 9, idleNudges: 0 });
    assert.strictEqual(plan.nudge, null, 'its own job is still in flight: the fixer is still working');
    assert.strictEqual(plan.end, null);
  });

  test('an untracked or torn nudge count keeps the plain idle end (a fixer is never nudged for ever)', () => {
    for (const idleNudges of [undefined, null, 1, 2, 'nope', Number.NaN]) {
      const plan = fixSessions.planFixer([], { liveFixer: idleFixer, idlePasses: 2, idleNudges });
      assert.strictEqual(plan.nudge, null, `idleNudges=${String(idleNudges)} does not nudge`);
      assert.deepStrictEqual(plan.end, { sessionId: 'fixer-1', why: 'idle' },
        `idleNudges=${String(idleNudges)} still ends the attempt`);
    }
  });

  test('a gone fixer is ended, never nudged: a dead session cannot be re-prompted', () => {
    const plan = fixSessions.planFixer([], { liveFixer: { ...idleFixer, alive: false }, idlePasses: 2, idleNudges: 0 });
    assert.strictEqual(plan.nudge, null);
    assert.deepStrictEqual(plan.end, { sessionId: 'fixer-1', why: 'gone' });
  });
});

describe('planFixer — a spawn that never ran does not consume an attempt', () => {
  // One finished attempt shaped the way `stampAttempt` writes it: `why` says how it ended, the two
  // instants say how long it lived.
  function attempt({ startedAt, outcomeAt, why = 'gone', outcome = 'failed', sessionId = 'fixer-1', at = startedAt }) {
    return { sessionId, attempt: 1, at, outcome, why, startedAt, outcomeAt };
  }
  const openRequest = (attempts) => ({ id: 'r1', kind: 'fix_forward', createdAt: outStamp(), attempts });
  const ms = (iso, plus) => new Date(Date.parse(iso) + plus).toISOString();

  test('a gone attempt that lived 5.3 s is RECORDED but not counted: the request is retried, not escalated', () => {
    const request = openRequest([attempt({ startedAt: `${DAY}T22:35:00.000Z`, outcomeAt: `${DAY}T22:35:05.300Z` })]);
    assert.strictEqual(fixRequest.failedAttempts(request), 1, 'the record still shows the attempt — that is the audit trail');
    const plan = fixSessions.planFixer([request], { spawnsToday: 0, maxPerDay: 19 });
    assert.deepStrictEqual(plan.escalate, [], 'one never-ran spawn is not a failed attempt');
    assert.deepStrictEqual(plan.spawn, { cluster: ['r1'] }, 'the request is retried on this pass');
  });

  test('two never-ran spawns still do not escalate; two that had a pass in which to act do', () => {
    const quick = (minute) => attempt({
      startedAt: `${DAY}T22:${String(minute).padStart(2, '0')}:00.000Z`,
      outcomeAt: `${DAY}T22:${String(minute).padStart(2, '0')}:05.300Z`,
    });
    const requests = [
      openRequest([quick(1), quick(2)]),
      {
        id: 'r2',
        kind: 'fix_forward',
        createdAt: outStamp(),
        attempts: [
          attempt({ startedAt: `${DAY}T20:00:00.000Z`, outcomeAt: `${DAY}T20:05:00.000Z`, why: 'idle' }),
          attempt({ startedAt: `${DAY}T21:00:00.000Z`, outcomeAt: `${DAY}T21:05:00.000Z`, why: 'budget' }),
        ],
      },
    ];
    const plan = fixSessions.planFixer(requests, { spawnsToday: 0, maxPerDay: 19 });
    assert.deepStrictEqual(plan.escalate, [{ id: 'r2', reason: 'attempts' }], 'only the two real failures escalate');
    assert.deepStrictEqual(plan.spawn, { cluster: ['r1'] }, 'the never-ran request is retried; an escalated one never rejoins a cluster');
  });

  test('the grace is exactly one tick: 29.999 s does not count, 30 s does', () => {
    const started = `${DAY}T20:00:00.000Z`;
    const oneCounted = (livedMs) => openRequest([
      attempt({ startedAt: started, outcomeAt: ms(started, livedMs) }),
      attempt({ startedAt: `${DAY}T21:00:00.000Z`, outcomeAt: `${DAY}T21:05:00.000Z`, why: 'idle' }),
    ]);
    assert.deepStrictEqual(fixSessions.planFixer([oneCounted(29999)], {}).escalate, [],
      'under a tick: one counted failure, no escalation');
    assert.deepStrictEqual(fixSessions.planFixer([oneCounted(30000)], {}).escalate, [{ id: 'r1', reason: 'attempts' }],
      'a full tick of life is a real failed attempt');
  });

  test('a torn record counts conservatively: unknown instants are a failed attempt', () => {
    // A record written before the timing fields carries `at` but neither instant; two of those still escalate.
    const torn = openRequest([
      { sessionId: 'fixer-1', attempt: 1, at: outStamp(), outcome: 'failed', why: 'gone' },
      { sessionId: 'fixer-2', attempt: 1, at: outStamp(), outcome: 'failed', why: 'idle' },
    ]);
    assert.deepStrictEqual(fixSessions.planFixer([torn], {}).escalate, [{ id: 'r1', reason: 'attempts' }]);
  });
});

// --- the TICK executes the rung (the planning half alone changes nothing) -------------------------------

describe('createFixSessionTick — the idle nudge is EXECUTED', () => {
  test('a fixer idle with no own job is nudged on the second idle pass and the attempt is not ended', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => true });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick(); // pass 1: spawn fixer-1
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1');

    await tick.tick(); // pass 2: idle #1 — below FIXER_IDLE_PASSES, nothing happens
    assert.deepStrictEqual(nudgeCalls(calls), [], 'one idle pass is not enough to nudge');

    await tick.tick(); // pass 3: idle #2 — the nudge rung
    assert.deepStrictEqual(nudgeCalls(calls), [{ effect: 'nudgeSession', id: 'fixer-1', opts: { rung: 'idle_nudge' } }],
      "the live fixer was re-prompted, with the one-off ladder's own rung word");
    assert.strictEqual(closeCalls(calls).length, 0, 'the attempt is NOT ended on the nudge pass');
    assert.strictEqual(readRequest(written).attempts, undefined, 'nothing is recorded: the attempt is still running');
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1', 'the same fixer is still the live one');
  });

  test('a fixer still idle after the nudge is spent IS ended, with why:idle', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => true });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick(); // spawn
    await tick.tick(); // idle #1
    await tick.tick(); // idle #2 -> nudge
    assert.strictEqual(nudgeCalls(calls).length, 1);

    await tick.tick(); // idle #3 -> the nudge was spent: the existing idle end
    assert.strictEqual(closeCalls(calls).length, 1, 'exactly one close');
    assert.strictEqual(nudgeCalls(calls).length, 1, 'exactly ONE nudge: the budget is 1, never two');
    const record = readRequest(written);
    assert.strictEqual(record.fixer, undefined, 'a still-open request loses the stamp');
    assert.strictEqual(record.attempts[0].outcome, 'failed');
    assert.strictEqual(record.attempts[0].why, 'idle', 'the same outcome word as before the nudge rung');
  });

  test('a fixer that acts again is a new episode: the nudge budget is restored', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    let idle = true;
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => idle });
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    await tick.tick(); // spawn
    await tick.tick(); // idle #1
    await tick.tick(); // idle #2 -> nudge #1
    assert.strictEqual(nudgeCalls(calls).length, 1);
    idle = false;
    await tick.tick(); // busy: the episode resets ("any new progress")
    idle = true;
    await tick.tick(); // idle #1 of the new episode
    await tick.tick(); // idle #2 -> nudge #2
    assert.strictEqual(nudgeCalls(calls).length, 2, 'a fixer that works again may be re-prompted once more');
    assert.strictEqual(closeCalls(calls).length, 0, 'the reset attempt is still running');
  });

  test('a tick with no nudgeSession effect wired keeps the plain idle end', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    // `nudgeSession: false` — this tick CANNOT re-prompt, so the planner keeps the idle end.
    const effects = effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => true, nudgeSession: false });
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    await tick.tick(); // spawn
    await tick.tick(); // idle #1
    await tick.tick(); // idle #2 -> the idle end (no rung this tick can deliver)
    assert.strictEqual(closeCalls(calls).length, 1);
    assert.deepStrictEqual(nudgeCalls(calls), [], 'no effect is called, so no rung is emitted either');
  });
});

describe('createFixSessionTick — a fixer that dies inside its first tick is retried', () => {
  test('the gone attempt is recorded and never counts: the next pass spawns a fresh fixer', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    let alive = true;
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => alive });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick(); // pass 1: spawn fixer-1
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1');

    alive = false;
    await tick.tick(); // pass 2: the session is gone in the very tick it was spawned in
    const record = readRequest(written);
    assert.strictEqual(record.attempts.length, 1);
    assert.strictEqual(record.attempts[0].why, 'gone');
    assert.strictEqual(record.attempts[0].startedAt, record.attempts[0].outcomeAt,
      '0 ms of life: it never had a pass in which to act');
    assert.strictEqual(record.escalated, undefined, 'one dead-within-a-tick spawn is not a failed attempt');

    alive = true;
    await tick.tick(); // pass 3: the request was NOT burned — a fresh fixer is spawned
    assert.strictEqual(createdSessions(calls).length, 2, 'the request is retried, not given up on');
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-2');

    alive = false;
    await tick.tick(); // pass 4: and again, inside the same tick
    assert.strictEqual(readRequest(written).escalated, undefined, 'two never-ran spawns still do not escalate');
    assert.strictEqual(fixRequest.failedAttempts(readRequest(written)), 2, 'both are on the record');
  });
});

// --- the EFFECT itself — a real guarded submit, never a stub that only logs ----------------------------

describe('createResolverEffects — nudgeSession is a guarded submit', () => {
  // The seam `lib/fleet-resolver-effects.js` reads in production is `programParkDeps()`
  // (`lib/api/ingress.js`); here it is injected on the server object, so no live CTM is touched.
  function depsOf({ idle = true, ownerHold = false, draft = false, missingIdle = false, missingSubmit = false } = {}) {
    const submitted = [];
    const park = {
      isIdle: missingIdle ? undefined : () => idle,
      ownerHoldOf: () => ownerHold,
      stopCompact: { draftOpen: () => draft },
      submitPrompt: missingSubmit ? undefined : async (args) => { submitted.push(args); },
    };
    return { submitted, park };
  }

  test('an idle, un-held session with no draft is re-prompted with the ladder\'s own sentence', async () => {
    const { submitted, park } = depsOf();
    const effects = createResolverEffects({ programParkDeps: park });
    const answer = await effects.nudgeSession('fixer-1', { rung: 'idle_nudge' });
    assert.deepStrictEqual(answer, { sent: true });
    assert.strictEqual(submitted.length, 1, 'exactly one submit');
    assert.strictEqual(submitted[0].sessionId, 'fixer-1');
    assert.strictEqual(submitted[0].text, 'Continue your task. If something blocks you, say what in one line.',
      "lib/oneoff/ladder.js#IDLE_NUDGE_TEXT, verbatim — one spelling for the same rung");
    assert.ok(String(submitted[0].clientMessageId).includes('idle_nudge'), 'the rung rides the message id');
  });

  test('the guards run before the submit: owner hold, an open draft and a busy session all refuse', async () => {
    for (const [options, why] of [
      [{ ownerHold: true }, 'owner_hold'],
      [{ draft: true }, 'user_driving'],
      [{ idle: false }, 'not_idle'],
    ]) {
      const { submitted, park } = depsOf(options);
      const effects = createResolverEffects({ programParkDeps: park });
      const answer = await effects.nudgeSession('fixer-1', { rung: 'idle_nudge' });
      assert.deepStrictEqual(answer, { sent: false, why }, `${why}: the session is left strictly alone`);
      assert.deepStrictEqual(submitted, [], `${why}: nothing is typed`);
    }
  });

  test('an unwired gate or submit path refuses rather than typing unguarded', async () => {
    for (const [options, why] of [
      [{ missingIdle: true }, 'idle_gate_unwired'],
      [{ missingSubmit: true }, 'submit_unwired'],
    ]) {
      const { submitted, park } = depsOf(options);
      const effects = createResolverEffects({ programParkDeps: park });
      assert.deepStrictEqual(await effects.nudgeSession('fixer-1', { rung: 'idle_nudge' }), { sent: false, why });
      assert.deepStrictEqual(submitted, []);
    }
    // No session id at all is a caller bug, never a submit to nobody.
    assert.deepStrictEqual(await createResolverEffects({}).nudgeSession('', {}), { sent: false, why: 'no_session' });
  });

  test('the fixer\'s re-prompt is on the effects object beside the other four fixer facts', () => {
    const effects = createResolverEffects({});
    for (const name of ['sessionAlive', 'sessionIdle', 'sessionSpend', 'closeSession', 'nudgeSession']) {
      assert.strictEqual(typeof effects[name], 'function', `${name} is wired`);
    }
  });
});

// --- the cap bounds the RATE of spawns, it never abandons a red ---------------------------------------

describe('planFixer — the daily cap defers, it never escalates', () => {
  const SPACING = 30 * 60 * 1000;
  const atCap = { spawnsToday: 19, maxPerDay: 19 };
  const red = () => [{ id: 'r1', kind: 'fix_forward', createdAt: `${DAY}T00:00:00Z` }];

  test('at the cap, fenceRed and the spacing elapsed -> one over-cap spawn, nothing escalated', () => {
    const plan = fixSessions.planFixer(red(), { ...atCap, fenceRed: true, msSinceLastSpawn: SPACING });
    assert.deepStrictEqual(plan.spawn, { cluster: ['r1'], overCap: true });
    assert.deepStrictEqual(plan.escalate, []);
    assert.strictEqual(plan.defer, null);
  });

  test('at the cap the pass defers — the remainder while RED, retryInMs null on a GREEN fence', () => {
    const redFence = fixSessions.planFixer(red(), { ...atCap, fenceRed: true, msSinceLastSpawn: 60000 });
    assert.strictEqual(redFence.spawn, null);
    assert.deepStrictEqual(redFence.escalate, []);
    assert.deepStrictEqual(redFence.defer, { reason: 'daily_cap', ids: ['r1'], waiting: 1, fenceRed: true, retryInMs: SPACING - 60000 });
    const green = fixSessions.planFixer(red(), { ...atCap, fenceRed: false, msSinceLastSpawn: SPACING * 9 });
    assert.strictEqual(green.spawn, null, 'the cap is not dead code');
    assert.deepStrictEqual(green.escalate, []);
    assert.deepStrictEqual(green.defer, { reason: 'daily_cap', ids: ['r1'], waiting: 1, fenceRed: false, retryInMs: null });
  });

  test('a legacy daily_cap stamp is not terminal — spawnable under the cap and over it while red', () => {
    const legacy = red();
    legacy[0].escalated = { at: outStamp(), reason: 'daily_cap', attempts: 0 };
    assert.deepStrictEqual(fixSessions.planFixer(legacy, { spawnsToday: 0, maxPerDay: 19 }).spawn, { cluster: ['r1'] }, 'under the cap, no longer parked');
    assert.deepStrictEqual(fixSessions.planFixer(legacy, { ...atCap, fenceRed: true, msSinceLastSpawn: SPACING }).spawn, { cluster: ['r1'], overCap: true }, 'over it too, while red');
    assert.deepStrictEqual(fixSessions.planFixer(legacy, atCap).defer, { reason: 'daily_cap', ids: ['r1'], waiting: 1, fenceRed: false, retryInMs: null });
  });

  test('terminal reasons are unchanged — inside its backoff a terminal request neither spawns nor defers, and after it re-arms', () => {
    const terminal = red();
    terminal[0].escalated = { at: outStamp(), reason: 'attempts', attempts: 2 };
    // The stamp is still terminal, but it is no longer a permanent verdict. Nothing happens AT the
    // stamp instant (its first backoff is one spacing, 30 min: no attempt started after the escalation);
    // one spacing later the SAME request re-arms — that bounded exit is the whole change.
    const atStamp = { spawnsToday: 0, maxPerDay: 19, msSinceLastSpawn: SPACING * 9, nowMs: Date.parse(outStamp()) };
    assert.strictEqual(fixSessions.planFixer(terminal, atStamp).spawn, null);
    assert.strictEqual(fixSessions.planFixer(terminal, atStamp).defer, null, 'a terminal request is not even deferred');
    const later = { ...atStamp, nowMs: Date.parse(outStamp()) + SPACING + 60000 };
    assert.deepStrictEqual(fixSessions.planFixer(terminal, later).spawn, { cluster: ['r1'], rearm: 'attempts' },
      'one spacing later the park is over: no escalation is for ever');
    const spent = red();
    spent[0].attempts = [
      { sessionId: 's1', attempt: 1, at: `${DAY}T00:00:00Z`, startedAt: `${DAY}T00:00:00Z`, outcomeAt: `${DAY}T01:00:00Z`, outcome: 'failed', why: 'gone' },
      { sessionId: 's2', attempt: 2, at: `${DAY}T02:00:00Z`, startedAt: `${DAY}T02:00:00Z`, outcomeAt: `${DAY}T03:00:00Z`, outcome: 'failed', why: 'gone' },
    ];
    assert.deepStrictEqual(fixSessions.planFixer(spent, { spawnsToday: 0, maxPerDay: 19 }).escalate, [{ id: 'r1', reason: 'attempts' }]);
    const over = fixSessions.planFixer(red(), { ...atCap, fenceRed: true, msSinceLastSpawn: SPACING, spawnFailures: { r1: { count: 3, error: 'boom' } } });
    assert.deepStrictEqual(over.escalate, [{ id: 'r1', reason: 'spawn_failed', error: 'boom' }], 'the over-cap path keeps the spawn_failed clause');
    assert.strictEqual(over.spawn, null);
  });

  test('property — no input makes escalate carry reason daily_cap', () => {
    const live = { sessionId: 's', alive: true, calls: 0, idle: false, ownJobActive: false };
    const table = [0, 18, 19, 25].flatMap((spawnsToday) => [false, true].flatMap((fenceRed) => [0, 60000, SPACING, Infinity].flatMap(
      (msSinceLastSpawn) => [null, live].map((liveFixer) => ({ spawnsToday, maxPerDay: 19, fenceRed, msSinceLastSpawn, liveFixer })),
    )));
    assert.strictEqual(table.length, 64);
    for (const facts of table) {
      assert.ok(!fixSessions.planFixer(red(), facts).escalate.some((entry) => entry.reason === 'daily_cap'), JSON.stringify(facts));
    }
  });

  test('meta — six 10-min red passes at the cap spawn exactly once and never neither', () => {
    let since = 0; const passes = [];
    for (let pass = 0; pass < 6; pass += 1) {
      const plan = fixSessions.planFixer(red(), { ...atCap, fenceRed: true, msSinceLastSpawn: since });
      assert.ok(plan.spawn || plan.defer, `pass ${pass}: an open non-terminal request is never neither spawned nor deferred`);
      passes.push(plan.spawn ? 'spawn' : 'defer');
      since = (plan.spawn ? 0 : since) + 10 * 60 * 1000; // a spawn restarts the clock; every other pass advances 10 min
    }
    assert.deepStrictEqual(passes, ['defer', 'defer', 'defer', 'spawn', 'defer', 'defer']);
  });

  test('lastSpawnAtOf — startedAt beats at, torn stamps are ignored, no stamp is null', () => {
    assert.strictEqual(fixSessions.lastSpawnAtOf(), null);
    assert.strictEqual(fixSessions.lastSpawnAtOf([{ id: 'a' }, { id: 'b', attempts: [{ at: 'torn' }], fixer: { at: 'torn' } }]), null);
    const started = { id: 'a', attempts: [{ sessionId: 's1', at: `${DAY}T05:00:00Z`, startedAt: `${DAY}T01:00:00Z` }] };
    const older = { id: 'b', fixer: { sessionId: 's2', at: `${DAY}T02:00:00Z` } };
    assert.strictEqual(fixSessions.lastSpawnAtOf([started, older]), Date.parse(`${DAY}T02:00:00Z`));
    assert.strictEqual(fixSessions.lastSpawnAtOf([started]), Date.parse(`${DAY}T01:00:00Z`), 'the START, not the outcome');
  });
});

// --- under a RED fence an `attempts` escalation re-arms at the over-cap spacing -----------------------
//
// Two COUNTED failed attempts escalate a request `reason:'attempts'` (planFixer's escalate loop) and that
// stamp is TERMINAL: the request is never spawned for again. Under a red fence that would leave main red
// with ZERO fixers — the exact outcome the daily cap's rule removed — so the rule (main stays green)
// decides it: the PLANNER re-arms the request at the same over-cap spacing. The STAMP stays terminal in
// the store (`isTerminalEscalation` unchanged — it is the record that the owner was told the fixer gave
// up); only the planner's decision changes.
//
// These cases pin: a red fence only; `attempts` only; only when the normal cluster is empty; the re-arm
// cluster; always paced (`rearm` marker, `overCap` when also over the cap); and the meta-rule that a red
// pass is never both spawnless and deferless.
describe('planFixer — an attempts escalation re-arms under a red fence', () => {
  const SPACING = 30 * 60 * 1000;

  /** An open request the fixer already gave up on: two COUNTED failed attempts + the terminal stamp. */
  function givenUp(id, createdAt) {
    return {
      id,
      kind: 'fix_forward',
      createdAt,
      escalated: { at: `${DAY}T00:00:00.000Z`, reason: 'attempts', attempts: 2 },
      attempts: [
        { sessionId: `${id}-s1`, attempt: 1, at: `${DAY}T01:00:00Z`, startedAt: `${DAY}T01:00:00Z`, outcomeAt: `${DAY}T02:00:00Z`, outcome: 'failed', why: 'gone' },
        { sessionId: `${id}-s2`, attempt: 2, at: `${DAY}T03:00:00Z`, startedAt: `${DAY}T03:00:00Z`, outcomeAt: `${DAY}T04:00:00Z`, outcome: 'failed', why: 'gone' },
      ],
    };
  }
  const underCap = { spawnsToday: 0, maxPerDay: 19 };

  test('red fence, every open request attempts-escalated and the spacing elapsed -> ONE re-arm spawn', () => {
    const plan = fixSessions.planFixer(
      [givenUp('old', `${DAY}T00:00:00Z`), givenUp('new', `${DAY}T05:00:00Z`)],
      { ...underCap, fenceRed: true, msSinceLastSpawn: SPACING },
    );
    assert.deepStrictEqual(plan.spawn, { cluster: ['new', 'old'], rearm: 'attempts' }, 'newest first, the normal cluster ordering');
    assert.deepStrictEqual(plan.escalate, [], 'the stamp is already on disk: there is nothing left to escalate');
    assert.strictEqual(plan.defer, null);
  });

  test('within the spacing the pass defers with the remainder — a re-arm is never faster than the over-cap rate', () => {
    const plan = fixSessions.planFixer([givenUp('r1', `${DAY}T00:00:00Z`)], { ...underCap, fenceRed: true, msSinceLastSpawn: 60000 });
    assert.strictEqual(plan.spawn, null);
    assert.deepStrictEqual(plan.defer, { reason: 'attempts_rearm', ids: ['r1'], waiting: 1, fenceRed: true, retryInMs: SPACING - 60000 });
    assert.deepStrictEqual(plan.escalate, []);
  });

  test('a GREEN fence re-arms too — inside the backoff nothing at all happens, after it the same request is dispatched', () => {
    // `givenUp` escalated at T00 with two attempts started after it ⇒ its first backoff is 2 h, measured
    // from the newest attempt. An earlier revision parked it for ever on a green fence.
    const base = { ...underCap, fenceRed: false, msSinceLastSpawn: SPACING * 9 };
    assert.deepStrictEqual(
      fixSessions.planFixer([givenUp('r1', `${DAY}T00:00:00Z`)], { ...base, nowMs: Date.parse(`${DAY}T05:59:00Z`) }),
      { notify: [], nudge: null, end: null, escalate: [], spawn: null, defer: null },
      'not even a defer: no cap was reached and the re-arm set is still empty',
    );
    assert.deepStrictEqual(
      fixSessions.planFixer([givenUp('r1', `${DAY}T00:00:00Z`)], { ...base, nowMs: Date.parse(`${DAY}T06:01:00Z`) }).spawn,
      { cluster: ['r1'], rearm: 'attempts' },
      'the fence colour does not decide it: a green main re-arms the request too',
    );
  });

  test('a spawn_failed escalation re-arms as well — the transient failure is not a permanent verdict', () => {
    const neverStarted = givenUp('r1', `${DAY}T00:00:00Z`);
    neverStarted.escalated = { at: `${DAY}T00:00:00.000Z`, reason: 'spawn_failed', attempts: 2, error: 'createSession exploded' };
    const base = { ...underCap, fenceRed: true, msSinceLastSpawn: SPACING * 9 };
    const plan = fixSessions.planFixer([neverStarted], { ...base, nowMs: Date.parse(`${DAY}T06:01:00Z`) });
    assert.deepStrictEqual(plan.spawn, { cluster: ['r1'], rearm: 'spawn_failed' },
      're-spawning is the fix here: what failed was the SPAWN (a SQLite write lock), not the red');
    assert.deepStrictEqual(plan.escalate, []);
    const early = fixSessions.planFixer([neverStarted], { ...base, nowMs: Date.parse(`${DAY}T05:59:00Z`) });
    assert.strictEqual(early.spawn, null, 'and it still waits its own backoff first');
    assert.strictEqual(early.defer, null);
  });

  test('a live red request always goes first — the re-arm never mixes into a normal cluster', () => {
    const plan = fixSessions.planFixer(
      [givenUp('r1', `${DAY}T00:00:00Z`), { id: 'fresh', kind: 'fix_forward', createdAt: `${DAY}T05:00:00Z` }],
      { ...underCap, fenceRed: true, msSinceLastSpawn: SPACING },
    );
    assert.deepStrictEqual(plan.spawn, { cluster: ['fresh'] }, 'the non-terminal cluster, and NO rearm marker');
    assert.strictEqual(plan.spawn.rearm, undefined);
  });

  test('over the cap AND red -> the re-arm spawn carries overCap as well', () => {
    const plan = fixSessions.planFixer([givenUp('r1', `${DAY}T00:00:00Z`)], { spawnsToday: 19, maxPerDay: 19, fenceRed: true, msSinceLastSpawn: SPACING });
    assert.deepStrictEqual(plan.spawn, { cluster: ['r1'], rearm: 'attempts', overCap: true });
    assert.deepStrictEqual(plan.escalate, []);
    assert.strictEqual(plan.defer, null);
  });

  test('meta-rule — six 10-min red passes never give a pass with no spawn and no finite defer', () => {
    let since = 0;
    const passes = [];
    for (let pass = 0; pass < 6; pass += 1) {
      const plan = fixSessions.planFixer([givenUp('r1', `${DAY}T00:00:00Z`)], { spawnsToday: 19, maxPerDay: 19, fenceRed: true, msSinceLastSpawn: since });
      assert.ok(plan.spawn || (plan.defer && Number.isFinite(plan.defer.retryInMs)),
        `pass ${pass}: main is red and a fix request is open — never neither a spawn nor a finite retry instant`);
      passes.push(plan.spawn ? 'spawn' : 'defer');
      since = (plan.spawn ? 0 : since) + 10 * 60 * 1000; // a spawn restarts the clock; every other pass advances 10 min
    }
    assert.deepStrictEqual(passes, ['defer', 'defer', 'defer', 'spawn', 'defer', 'defer']);
  });

  test('only the given-up cluster — a stamped request and one awaiting a verdict are never re-armed', () => {
    const inFlight = givenUp('r1', `${DAY}T00:00:00Z`);
    inFlight.fixer = { sessionId: 'fixer-9', attempt: 3, at: `${DAY}T05:00:00Z`, startedAt: `${DAY}T05:00:00Z` };
    const awaiting = givenUp('r2', `${DAY}T06:00:00Z`);
    awaiting.attempts = [...awaiting.attempts, { sessionId: 'fixer-8', attempt: 3, at: `${DAY}T07:00:00Z`, outcome: 'awaiting', why: '' }];
    // The pass's OWN clock — 1 h after the claim's stamp, i.e. INSIDE the 6 h awaiting ceiling, so
    // the claim still parks its request (the expiry is pinned in tests/landing-fix-sessions-rearm.test.js).
    const plan = fixSessions.planFixer([inFlight, awaiting],
      { ...underCap, fenceRed: true, msSinceLastSpawn: SPACING * 9, nowMs: Date.parse(`${DAY}T08:00:00Z`) });
    assert.strictEqual(plan.spawn, null, 'a claimed request waits for its verdict, and a live stamp is single-flight');
    assert.strictEqual(plan.defer, null);
  });
});

// --- a fixer stamp that outlives its own request must be SETTLED, then spawned past ---------------------
//
// A request stays stamped after the fence advances past it, so `closeAdvancedRequests` closes it
// `fence_advanced` — but `closeFixRequest` retires the request and leaves `fixer` in place
// (`lib/landing/fix-request.js` writes `{...record, closed}` and nothing else). `resolveFixerStamp` scans
// EVERY request, closed ones included, so every pass builds a "live" fixer out of a retired attempt — and
// that part is deliberate: the stamp is what lets the pass SETTLE the attempt (`endAttempt` writes the
// record and retires the session, one fixer at a time). What was missing was the termination arm: the
// liveness probe is tri-state — a session this process cannot see (`livenessOf` over CTM's process-local
// session map, or no one-off ledger row: the map miss is `'unknown'`, never `'gone'`) — and neither
// `budget` nor the idle rule fires, so `planFixer` set no `end`, and its `if (!liveFixer && !end)` guard
// suppressed every spawn for ever. The fix is the `why:'work_item_closed'` end arm: a live fixer whose
// every stamped request is CLOSED is ended, not deferred to — otherwise nothing is dispatchable while main
// stays red.
describe('createFixSessionTick — a fixer stamp that outlives its request is settled, then spawned past', () => {
  test('an alive/unknown probe over a CLOSED stamp settles the attempt, and the next pass dispatches', async () => {
    // The shape: the stamp outlives the close, and the probe is never a POSITIVE `gone`.
    // `alive` (the session is still visible to this process) and `unknown` (a miss on CTM's process-local
    // map, with no terminal ledger row) are the two answers that used to leave the attempt un-ended for
    // ever — no spawn AND no end.
    for (const probe of ['alive', 'unknown']) {
      const { repo, root } = world();
      const first = writeRequest(root, { kind: 'fix_forward', file: 't/old.test.js' });
      const calls = [];
      const effects = effectsFor(calls, { sessionAlive: () => true });
      if (probe === 'unknown') effects.sessionLiveness = () => 'unknown';
      const tick = fixSessions.createFixSessionTick({
        repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
      });
      await tick.tick(); // pass 1: spawn fixer-1 for the first request
      assert.strictEqual(readRequest(first).fixer.sessionId, 'fixer-1');
      // The fence advances past the request: it is closed and its stamp STAYS on the record.
      const closed = await fixRequest.closeFixRequest(root, first.id, {
        reason: 'fence_advanced', by: 'landing-fix-sessions', at: `${DAY}T12:01:00.000Z`,
      });
      assert.strictEqual(closed.code, 'closed');
      assert.ok(readRequest(first).closed, 'the request is retired');
      assert.strictEqual(readRequest(first).fixer.sessionId, 'fixer-1', 'the retired attempt keeps its stamp');

      const fresh = writeRequest(root, { kind: 'fix_forward', file: 't/new.test.js' });
      await tick.tick(); // pass 2: the retired attempt is ENDED — never deferred to for ever
      assert.strictEqual(createdSessions(calls).length, 1, `${probe}: the settle pass spawns nothing (one fixer at a time)`);
      assert.strictEqual(readRequest(first).attempts[0].outcome, 'ok', `${probe}: the retired request's attempt is settled`);
      assert.strictEqual(readRequest(first).fixer, undefined, `${probe}: the single-flight stamp is released`);

      await tick.tick(); // pass 3: with no stamp left, the open request gets the next fixer
      assert.strictEqual(createdSessions(calls).length, 2, `${probe}: the open request is dispatched`);
      assert.strictEqual(readRequest(fresh).fixer.sessionId, 'fixer-2', `${probe}: a fresh fixer, not the retired one`);
    }
  });

  test('single-flight is intact: an OPEN stamped request still blocks a second fixer', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    writeRequest(root, { kind: 'fix_forward', file: 't/b.test.js' });
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true });
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    await tick.tick();
    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'one live fixer, one spawn — the stamps still hold');
  });
});

// --- an OVERDUE escalation with no attempts must still start a fixer -----------------------------------
//
// The parallel-fix rule plus the main-stays-green rule decide it: a missed quarantine deadline is an
// ALARM, not a give-up. While `fix-request.js#isTerminalEscalation` read every reason but `daily_cap` as
// terminal, `overdue` entries were never spawned for. It is the same
// parking-stamp shape as the legacy `daily_cap`, so it is spawned for the same way — while the
// record keeps its `overdue` stamp, and an entry that already has a live fixer is never given a second one.
describe('planFixer — an overdue escalation does not park the request', () => {
  const overdue = (id, at = `${DAY}T04:00:00.000Z`) => ({
    id, kind: 'quarantine_fix', createdAt: at,
    escalated: { at, reason: 'overdue', attempts: 0 },
  });

  test('an overdue-escalated request with no attempts gets a spawn', () => {
    const plan = fixSessions.planFixer([overdue('q1')], { spawnsToday: 0, maxPerDay: 19 });
    assert.deepStrictEqual(plan.spawn, { cluster: ['q1'] }, 'the missed deadline is an alarm, not a give-up');
    assert.deepStrictEqual(plan.escalate, [], 'nothing is re-stamped: the overdue record stays the owner-visible alarm');
    assert.strictEqual(plan.defer, null, 'the cap was not reached');
  });

  test('the entry and its escalation record share ONE cluster — one fixer, never two', () => {
    const dispatch = { id: 'd1', kind: 'quarantine_fix', createdAt: `${DAY}T04:00:30.000Z` };
    const plan = fixSessions.planFixer([overdue('q1'), dispatch], { spawnsToday: 0, maxPerDay: 19 });
    assert.deepStrictEqual(plan.spawn, { cluster: ['d1', 'q1'] }, 'newest first, ONE session for both records');
  });

  test('a live fixer wins: an entry already dispatched is never given a second fixer', () => {
    const inFlight = overdue('q1');
    inFlight.fixer = { sessionId: 'fixer-9', attempt: 1, at: `${DAY}T05:00:00Z`, startedAt: `${DAY}T05:00:00Z` };
    const plan = fixSessions.planFixer([inFlight], {
      liveFixer: { sessionId: 'fixer-9', alive: true, idle: false, ownJobActive: false, calls: 0 },
    });
    assert.strictEqual(plan.spawn, null, 'one live fixer, no duplicate');
    assert.strictEqual(plan.defer, null);
  });
});

// --- the `work_item_closed` end arm — the planner half of the stall fix ---------------------------------
//
// The stamp survives the close on purpose (see the tick describe above): it is what makes `endAttempt`
// settle the retired attempt. So the missing termination arm lives in the PLANNER: a live fixer whose
// every stamped request is CLOSED is ended (`why:'work_item_closed'`), while a fixer with ANY open stamp
// keeps its single-flight. Checked LAST, so `gone` > `budget` > idle/nudge still win.
describe('planFixer — a live fixer with no open stamped request is ended', () => {
  const live = {
    sessionId: 'fixer-1', alive: null, idle: false, ownJobActive: false, calls: 0,
  };
  const stamped = (id, { closed = false, session = 'fixer-1' } = {}) => ({
    id,
    kind: 'fix_forward',
    createdAt: `${DAY}T04:00:00.000Z`,
    fixer: { sessionId: session, attempt: 1, at: `${DAY}T04:00:00Z`, startedAt: `${DAY}T04:00:00Z` },
    ...(closed ? { closed: { reason: 'fence_advanced', by: 'landing-fix-sessions', at: `${DAY}T05:00:00Z` } } : {}),
  });

  test('every stamped request closed → end work_item_closed, and this pass spawns nothing', () => {
    const plan = fixSessions.planFixer([stamped('r1', { closed: true })], {
      liveFixer: live, spawnsToday: 0, maxPerDay: 19,
    });
    assert.deepStrictEqual(plan.end, { sessionId: 'fixer-1', why: 'work_item_closed' }, 'the retired attempt is settled');
    assert.strictEqual(plan.spawn, null, 'one fixer at a time: the settle pass spawns nothing');
    assert.strictEqual(plan.defer, null, 'and nothing is parked');
    assert.strictEqual(plan.nudge, null);
  });

  test('ONE open stamped request still holds the single-flight lock', () => {
    const plan = fixSessions.planFixer([stamped('r1', { closed: true }), stamped('r2')], {
      liveFixer: live, spawnsToday: 0, maxPerDay: 19,
    });
    assert.strictEqual(plan.end, null, 'a fixer still working on a live red is not ended');
    assert.strictEqual(plan.spawn, null, 'one live fixer');
  });

  test('a stamp for a DIFFERENT session never ends this fixer', () => {
    const plan = fixSessions.planFixer([stamped('r1', { closed: true, session: 'fixer-8' })], {
      liveFixer: live, spawnsToday: 0, maxPerDay: 19,
    });
    assert.strictEqual(plan.end, null, 'someone else\'s retired stamp is not this fixer\'s termination');
  });

  test('a fixer this pass sees no stamp for at all is never ended by this arm', () => {
    // The tick always builds its `liveFixer` FROM a stamp, so this is the direct-caller shape: an empty
    // record set must not end an attempt (the original behaviour, pinned by the budget table in
    // tests/landing-fix-sessions.test.js).
    const plan = fixSessions.planFixer([], { liveFixer: live, spawnsToday: 0, maxPerDay: 19 });
    assert.strictEqual(plan.end, null);
  });

  test('POSITIVE death and the budget still win over the new arm (precedence unchanged)', () => {
    const closed = [stamped('r1', { closed: true })];
    assert.deepStrictEqual(
      fixSessions.planFixer(closed, { liveFixer: { ...live, alive: false } }).end,
      { sessionId: 'fixer-1', why: 'gone' },
    );
    assert.deepStrictEqual(
      fixSessions.planFixer(closed, { liveFixer: { ...live, calls: 93 }, maxCalls: 92 }).end,
      { sessionId: 'fixer-1', why: 'budget' },
    );
  });
});

// --- a harness fix: an attempt this process CANNOT SEE is ended once it is older than the ceiling --
//
// The tri-state liveness probe made `'unknown'` a non-death, which left one hole: an attempt whose session is
// missing from CTM's process-local map (`alive === null`) had NO termination arm at all — no `'gone'`
// (that needs `false`), no `'budget'` (calls read 0), no `'idle'` (an absent session is not idle), and
// no `'work_item_closed'` (its stamped requests are still OPEN). Every pass returned `end:null,
// spawn:null`, so nothing was dispatchable. The ceiling (`staleAttemptMs`,
// default `FIXER_STALE_ATTEMPT_MS` = 2 h) is ONE arm AFTER idle/nudge and BEFORE `work_item_closed`: only `alive === null`
// may go stale, and only when the session has no landing job of its OWN active.
describe('planFixer — an unreadable attempt is ended `stale` once it is older than the ceiling', () => {
  const HOUR = 60 * 60 * 1000;
  const live = {
    sessionId: 'fixer-1', alive: null, idle: false, ownJobActive: false, calls: 0,
  };

  test('an unreadable attempt older than the ceiling is ended `stale`, and this pass spawns nothing', () => {
    const plan = fixSessions.planFixer([], {
      liveFixer: live, attemptAgeMs: 3 * HOUR, staleAttemptMs: 2 * HOUR, spawnsToday: 0, maxPerDay: 19,
    });
    assert.deepStrictEqual(plan.end, { sessionId: 'fixer-1', why: 'stale' }, 'the stalled attempt is settled');
    assert.strictEqual(plan.spawn, null, 'one fixer at a time: the settle pass spawns nothing');
    assert.strictEqual(plan.defer, null, 'and nothing is parked');
    assert.strictEqual(plan.nudge, null, 'a fixer the probe cannot see is not nudged');
  });

  test('a FRESH attempt this process cannot see is LEFT RUNNING — unknown is still not dead', () => {
    const plan = fixSessions.planFixer([], {
      liveFixer: live, attemptAgeMs: 1000, staleAttemptMs: 2 * HOUR, spawnsToday: 0, maxPerDay: 19,
    });
    assert.strictEqual(plan.end, null, 'a young attempt is never ended for want of a probe');
    assert.strictEqual(plan.spawn, null, 'the live stamp still holds single-flight');
  });

  test('the ceiling is inclusive (`>=`): exactly `staleAttemptMs` old is already stale', () => {
    const plan = fixSessions.planFixer([], {
      liveFixer: live, attemptAgeMs: 2 * HOUR, staleAttemptMs: 2 * HOUR,
    });
    assert.deepStrictEqual(plan.end, { sessionId: 'fixer-1', why: 'stale' });
  });

  test('the default ceiling is 2 h and a missing age never ends the attempt', () => {
    // No age passed at all: the default 0 can never reach the ceiling — the pinned `work_item_closed` single-flight case
    // ("ONE open stamped request still holds the single-flight lock") depends on exactly this.
    assert.strictEqual(fixSessions.planFixer([], { liveFixer: live }).end, null);
    assert.strictEqual(fixSessions.planFixer([], { liveFixer: live, attemptAgeMs: 2 * HOUR - 1 }).end, null,
      'one ms under the default ceiling is still young');
    assert.deepStrictEqual(fixSessions.planFixer([], { liveFixer: live, attemptAgeMs: 2 * HOUR }).end,
      { sessionId: 'fixer-1', why: 'stale' }, 'and one ms at the default 2 h ceiling is stale');
  });

  test('a PROBED-LIVE session is never ended `stale`; past the claim max age it is ended `expired`', () => {
    // The `stale` arm fires ONLY on `alive === null` — a visible session is never
    // called stale. But a probed-LIVE attempt is not UNBOUNDED: past the fixer claim's max age
    // (`claimMaxAgeMs`, 2 h, the same ceiling as `staleAttemptMs`) it is ended `why:'expired'`
    // and its requests are handed off.
    const young = fixSessions.planFixer([], {
      liveFixer: { ...live, alive: true }, attemptAgeMs: 2 * HOUR - 1, staleAttemptMs: 2 * HOUR,
    });
    assert.strictEqual(young.end, null, 'one ms under the claim max age: a visible session is left to work');
    const expired = fixSessions.planFixer([], {
      liveFixer: { ...live, alive: true }, attemptAgeMs: 9 * HOUR, staleAttemptMs: 2 * HOUR,
    });
    assert.deepStrictEqual(expired.end, { sessionId: 'fixer-1', why: 'expired' }, 'past the claim max age the hand-off fires');
    assert.strictEqual(fixSessions.planFixer([], {
      liveFixer: { ...live, alive: true }, attemptAgeMs: 9 * HOUR, claimMaxAgeMs: 24 * HOUR,
    }).end, null, 'no `expired` arm below the configured claim max age');
  });

  test('a session with a landing job of its OWN active is never ended `stale`', () => {
    const plan = fixSessions.planFixer([], {
      liveFixer: { ...live, ownJobActive: true }, attemptAgeMs: 9 * HOUR, staleAttemptMs: 2 * HOUR,
    });
    assert.strictEqual(plan.end, null, 'an attempt still landing its own work is making progress');
  });

  test('precedence: POSITIVE death, the budget and the idle end all still win over `stale`', () => {
    const stale = { attemptAgeMs: 9 * HOUR, staleAttemptMs: 2 * HOUR };
    assert.deepStrictEqual(
      fixSessions.planFixer([], { liveFixer: { ...live, alive: false }, ...stale }).end,
      { sessionId: 'fixer-1', why: 'gone' },
    );
    assert.deepStrictEqual(
      fixSessions.planFixer([], { liveFixer: { ...live, calls: 93 }, maxCalls: 92, ...stale }).end,
      { sessionId: 'fixer-1', why: 'budget' },
    );
    assert.deepStrictEqual(
      fixSessions.planFixer([], { liveFixer: { ...live, idle: true }, idlePasses: 2, idleNudges: 1, ...stale }).end,
      { sessionId: 'fixer-1', why: 'idle' },
    );
  });
});

// --- a fence advance never closes a quarantine_fix request ---------------------------------------------
//
// Quarantine-and-fix is meant to run automatically, so a fence advance must never close a
// quarantine_fix request. A quarantine_fix request's `verifierTip` is
// an ancestor of V precisely BECAUSE its quarantine entry landed on main, so `closeAdvancedRequests` must
// NOT retire it `fence_advanced`: the test is skipped, not fixed. The request stays open and the ONE
// `planFixer` path spawns a fixer for it; it is retired only once every entry it names is gone from the
// ledgers AT V — the validated tip (released) — or expired. These cases live here, not in
// tests/landing-fix-sessions.test.js, because that file is 1475 lines of its 1500-line cap (no
// headroom) — the same reason this file exists.

// The ROOT quarantine ledger (`<repo>/tests/quarantine.json`) — the same discovery the reconciler uses
// (`tools/lib-repo-layout.js` `projectDirs`, never a spelled project dir).
function ledgerText(entries) {
  return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
}

function writeQuarantineLedger(dir, entries) {
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'quarantine.json'), ledgerText(entries));
}

function quarantineEntry(file, test = 'a case') {
  return {
    file,
    test,
    evidence: 'tests/.deflake/known-flaky-example.json',
    owner: 'maintainer',
    created: '2026-11-15T00:00:00.000Z',
    expires: '2999-01-01T00:00:00.000Z',
  };
}

// A runGit whose `merge-base --is-ancestor <tip> <V>` says YES for `tip` and whose spawn-guard branch
// probe always answers "free".
function fencePassedGit(repo, tip, showFiles = null) {
  return async (args) => {
    if (args[0] === '--no-optional-locks' && args[1] === 'show') return showAt(repo, showFiles, args[2]);
    if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('exit 1');
    if (args[0] === 'rev-parse') return repo;
    if (args[0] === 'merge-base' && args[2] === tip) return '';
    throw new Error('exit 1');
  };
}

// A runGit whose `merge-base --is-ancestor` exits non-zero for EVERY pair — the fence has NOT passed the
// request's own tip (the pre-landing window: auto-quarantine wrote the request, its `land-quarantine/*`
// job has not merged yet). The spawn-guard branch probe still answers "free".
function fenceNotPassedGit(repo, showFiles = null) {
  return async (args) => {
    if (args[0] === '--no-optional-locks' && args[1] === 'show') return showAt(repo, showFiles, args[2]);
    if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('exit 1');
    if (args[0] === 'rev-parse') return repo;
    throw new Error('exit 1');
  };
}

describe('createFixSessionTick — a fence advance never closes a quarantine_fix request', () => {
  test('a quarantine_fix request the fence passed is NOT closed and the SAME pass spawns a fixer', async () => {
    const { repo, root } = world();
    const tip = 'a'.repeat(40);
    const req = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/quarantined.test.js', verifierTip: tip });
    // Its entry is still in the ledger (active), so neither the fence advance nor a release may close it.
    writeQuarantineLedger(repo, [quarantineEntry('tests/quarantined.test.js')]);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: fencePassedGit(repo, tip),
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });
    const acted = await tick.tick();

    const record = readRequest(req);
    assert.strictEqual(record.closed, undefined, 'a fence advance must never close a quarantine_fix request');
    assert.ok(acted.includes(req.id), 'the same pass plans a fixer for the still-open request');
    assert.strictEqual(record.fixer && record.fixer.sessionId, 'fixer-1');
  });

  test('a main_red request in the same position is STILL closed fence_advanced', async () => {
    const { repo, root } = world();
    const tip = 'a'.repeat(40);
    const req = writeRequest(root, { kind: 'main_red', file: 't/red.test.js', verifierTip: tip });
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: fencePassedGit(repo, tip),
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });
    await tick.tick();

    assert.deepStrictEqual(readRequest(req).closed,
      { reason: 'fence_advanced', by: 'landing-fix-sessions', at: '2026-11-15T12:00:00.000Z' },
      'every other kind keeps closing fence_advanced exactly as before');
  });

  test('a quarantine_fix whose entry is gone from the ledger is closed `released`; one still present is not', async () => {
    const { repo, root } = world();
    const tip = 'a'.repeat(40);
    const still = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/still.test.js', verifierTip: tip });
    // `released` now also needs the request's own quarantine PROVEN inside V (`fakeGit` answers
    // "ancestor" to every probe, so the job's `state`/`landedCommit` are the facts that matter here).
    const gone = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/gone.test.js', verifierTip: tip, quarantineJobId: 'job-gone' });
    fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'jobs', 'job-gone.json'), JSON.stringify({ contract: 1, id: 'job-gone', kind: 'quarantine', state: 'landed', landedCommit: 'c'.repeat(40) }));
    writeQuarantineLedger(repo, [quarantineEntry('tests/still.test.js')]);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: fakeGit(repo).runGit,
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });
    await tick.tick();

    assert.deepStrictEqual(readRequest(gone).closed,
      { reason: 'released', by: 'landing-fix-sessions', at: '2026-11-15T12:00:00.000Z' },
      'a request whose entry is gone from the ledger is retired `released`');
    assert.strictEqual(readRequest(still).closed, undefined, 'an entry still in the ledger keeps its request open');
  });

  test('a quarantine_fix whose verifierTip the fence has NOT passed (quarantine not landed yet) stays OPEN', async () => {
    const { repo, root } = world();
    // Distinct full ids, so the process-global ancestry memo (populated `... tip..V -> true` by the cases
    // above) can never answer this probe: the pair must be FORKED and its non-zero exit read as "not passed".
    const tip = 'c'.repeat(40);
    const req = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/pending.test.js', verifierTip: tip });
    // The ledgers EXIST and are readable, but name only an UNRELATED file: this request's own quarantine
    // has not landed yet (auto-quarantine writes the request first, then submits `land-quarantine/<id>-*`,
    // which merges minutes later). Absence of an entry here proves nothing — the fence has not passed the
    // request's own `verifierTip`, so it must NOT be retired `released` in that window.
    writeQuarantineLedger(repo, [quarantineEntry('tests/other.test.js')]);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'f'.repeat(40) }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: fenceNotPassedGit(repo),
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });
    const acted = await tick.tick();

    const record = readRequest(req);
    assert.strictEqual(record.closed, undefined,
      'a request whose own quarantine has not landed must never be retired `released`');
    assert.ok(acted.includes(req.id), 'the still-open request is planned for a fixer');
  });
});

// --- an `overdue` quarantine_fix owes no fence probe ----------------------------------------------------
//
// The release-close requires the fence to have PASSED the request's own `verifierTip` (`releaseFenceProbe`
// :645) — the guard against auto-quarantine's pre-landing window. An `overdue` escalation (the parking
// alarm, `quarantine-reconcile.js#writeOverdueEscalation`) names an entry ALREADY on main, so it carries NO
// `verifierTip` and that probe can never pass: today such a request can never be closed. This rule exempts exactly
// that shape (reason `overdue` AND no `verifierTip`); a request that carries a `verifierTip` keeps the guard.
//
// And "released" is a property of V — the validated tip — not of the working checkout. A release
// that landed on main but is not yet in V (or a checkout ahead of V) must not retire the request, and the
// cases below pin the divergence: the checkout's byte-content and V's byte-content disagree, and V wins.

describe('createFixSessionTick — an overdue quarantine_fix needs no fence probe', () => {
  test('an `overdue` quarantine_fix with no verifierTip and no ledger entry is released; one still present is not', async () => {
    const { repo, root } = releaseWorld();
    writeQuarantineLedger(repo, [quarantineEntry('tests/overdue-still.test.js')]);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    // `released` additionally needs V committed STRICTLY AFTER the request, so both carry
    // a pinned `createdAt` (`${DAY}T00:00:00Z`) and V is read at noon — one pass, V post-dating both.
    const gone = writeRawQuarantineRequest(root, '00000000000000a0', { reason: 'overdue', file: 'tests/overdue-gone.test.js' });
    const still = writeRawQuarantineRequest(root, '00000000000000a1', { reason: 'overdue', file: 'tests/overdue-still.test.js' });

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }),
      runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`), now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.deepStrictEqual(readJson(gone.path).closed, RELEASED,
      'an overdue quarantine_fix (no verifierTip) is release-closed once its entry is gone');
    assert.strictEqual(readJson(still.path).closed, undefined,
      'an entry still in the ledger keeps its overdue request open');
  });

  test('a quarantine_fix WITH a verifierTip keeps the fence guard exactly', async () => {
    const { repo, root } = world();
    const tip = 'e'.repeat(40);
    const req = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/overdue-tip.test.js', verifierTip: tip, reason: 'overdue' });
    // The ledgers are readable and name only an UNRELATED file: the request's own entry is gone, but its
    // `verifierTip` is present, so the fence guard still applies and the probe (which does not pass) holds it.
    writeQuarantineLedger(repo, [quarantineEntry('tests/other.test.js')]);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: fenceNotPassedGit(repo),
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });
    await tick.tick();

    assert.strictEqual(readRequest(req).closed, undefined,
      'only the no-verifierTip `overdue` shape is exempt; the fence guard is otherwise unchanged');
  });

  test('released is read AT V — gone from the checkout but present at V stays OPEN', async () => {
    const { repo, root } = releaseWorld();
    const ledgerRel = path.join('tests', 'quarantine.json');
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    // BOTH requests are `overdue` (no `verifierTip`, no fence probe), so V's ledger read is the ONLY thing
    // that can release them. The CHECKOUT has been cleaned of both entries — as if the release landed
    // after V was cut, or this worktree is ahead of V. V is the question that counts: V
    // also has to post-date the requests, so both carry `${DAY}T00:00:00Z` and V is read at noon.
    const pinnedByV = writeRawQuarantineRequest(root, '00000000000000a2', { reason: 'overdue', file: 'tests/at-v.test.js' });
    const goneAtV = writeRawQuarantineRequest(root, '00000000000000a3', { reason: 'overdue', file: 'tests/released.test.js' });
    // At V only `at-v.test.js` is still quarantined; `released.test.js` is gone there too.
    const showFiles = { [ledgerRel]: ledgerText([quarantineEntry('tests/at-v.test.js')]) };

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }),
      runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`, showFiles), now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    assert.strictEqual(readJson(pinnedByV.path).closed, undefined,
      'an entry still ACTIVE at V was skipped by V\'s verify, so a checkout-side release must not retire it');
    assert.deepStrictEqual(readJson(goneAtV.path).closed, RELEASED,
      'the entry is gone AT V — the revision that counts — so the request is released');
  });

  test('a verifierTip request the fence passed is still pinned by V\'s ledger', async () => {
    const { repo, root } = world();
    const ledgerRel = path.join('tests', 'quarantine.json');
    const tip = 'b'.repeat(40); // a fresh pair, so the process-global ancestry memo answers it directly
    const pinnedByV = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/v-pin.test.js', verifierTip: tip });
    // The checkout says the entry is gone; the fence HAS passed `tip`. Only the read AT V stops the close.
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const showFiles = { [ledgerRel]: ledgerText([quarantineEntry('tests/v-pin.test.js')]) };

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: fencePassedGit(repo, tip, showFiles),
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });
    await tick.tick();

    assert.strictEqual(readRequest(pinnedByV).closed, undefined,
      'a passed fence is not enough while V\'s own ledger still quarantines the unit');
  });
});

// --- the TICK's claiming close reads the PROOF TIP, not the checkout -----------------
//
// `fix-request.js` launches no git (`bin/main-thread-lint.js` ledgers each launch site individually), so
// the at-revision read is INJECTED by the caller — the fixer tick, which already injects `isAncestor`.
// These cases drive the tick end to end: the fixer lands a commit, dies, and the tick makes the claim.
describe('createFixSessionTick — the tick\'s claiming close reads the PROOF TIP', () => {
  const FIX_COMMIT = 'f'.repeat(40);
  const PROOF_TIP = 'e'.repeat(40);
  const LEDGER_REL = path.join('tests', 'quarantine.json');

  // The tick's own runner: containment says YES for `FIX_COMMIT` in `PROOF_TIP`, and `show` serves the
  // INJECTED revision content — never the checkout's — so the at-tip read is what decides the claim.
  function claimGit(repo, showFiles) {
    return async (args) => {
      if (args[0] === '--no-optional-locks' && args[1] === 'show') return showAt(repo, showFiles, args[2]);
      if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('exit 1');
      if (args[0] === 'rev-parse') return repo;
      if (args[0] === 'merge-base' && args[2] === FIX_COMMIT && args[3] === PROOF_TIP) return '';
      throw new Error('exit 1');
    };
  }

  /** One PASS verdict at `PROOF_TIP` containing `FIX_COMMIT` and listing none of the request's identities. */
  function provenVerdict(root) {
    fs.mkdirSync(path.join(root, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, 'metrics', `${DAY}.jsonl`),
      `${JSON.stringify({ event: 'verify', at: `${DAY}T11:30:00.000Z`, target: 'main', tip: PROOF_TIP, verdict: 'PASS', identities: [] })}\n`);
  }

  /** The fixer's own landed job: `ownJobs` reads the commit from `landedCommit`. */
  function landedJob(root, sessionId) {
    fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'jobs', 'job-1.json'), JSON.stringify({
      id: 'job-1', state: 'landed', landedCommit: FIX_COMMIT, timestamps: { landed: `${DAY}T11:00:00.000Z` },
      submittedBy: { session: sessionId },
    }));
  }

  /** The checkout names NO entry — the release is only visible (or not) AT the proof tip. */
  async function landedClaim(showFiles) {
    const { repo, root } = world();
    const opened = writeRequest(root, { kind: 'quarantine_fix', file: 'tests/tick-claim.test.js', verifierTip: 'a'.repeat(40) });
    writeQuarantineLedger(repo, []);
    provenVerdict(root);
    const calls = [];
    let alive = true;
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls, { sessionAlive: () => alive }), runGit: claimGit(repo, showFiles),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick(); // pass 1: the fixer is spawned and stamped
    assert.strictEqual(createdSessions(calls).length, 1);
    landedJob(root, readRequest(opened).fixer.sessionId);
    alive = false;
    await tick.tick(); // pass 2: the dead fixer's attempt ends and the claim is made
    return { opened };
  }

  test('a claim the PROOF TIP still quarantines is AWAITING, never closed', async () => {
    const { opened } = await landedClaim({ [LEDGER_REL]: ledgerText([quarantineEntry('tests/tick-claim.test.js')]) });
    const record = readRequest(opened);
    assert.strictEqual(record.closed, undefined, 'the checkout is clean, but the tip the verdict ran at was not');
    assert.strictEqual(record.attempts[0].outcome, 'awaiting', 'the claim waits for a verdict that RAN the test');
  });

  test('the same claim with a clean PROOF TIP closes with provenBy', async () => {
    const { opened } = await landedClaim({ [LEDGER_REL]: ledgerText([]) });
    const record = readRequest(opened);
    assert.strictEqual(record.attempts[0].outcome, 'ok');
    assert.deepStrictEqual(record.closed.provenBy, { tip: PROOF_TIP, at: `${DAY}T11:30:00.000Z`, verdict: 'PASS' });
  });
});

// --- the release-close probe budget + the no-`verifierTip` close rules ----------------------
//
// Two defects leave `quarantine_fix` requests open for ever:
//
//  (1) STARVATION. Every request whose `needsFenceProbe` is true spent one of the 20 AUTO_CLOSE_MAX probes,
//      and an exhausted budget `break`-ed the WHOLE loop. Requests with NO `verifierTip` (an `export dest
//      quarantine …` request, a `quarantine_ledger` one) can never pass a tip probe, so they failed
//      instantly yet still spent budget; enough of them sorted ahead starved the closable requests behind
//      them. Now only a `verifierTip` request spends budget, and an exhausted budget SKIPS (`continue`)
//      rather than `break`s.
//
//  (2) `quarantine_ledger`. `quarantine-reconcile.js` writes these FROM a ledger entry already on main (no
//      `verifierTip`), so the fence probe could never pass and they were never closed. The rule passes such a
//      request iff V's committer time is strictly later than its `createdAt` (the queue lands by merge
//      commits). An `export dest quarantine …` request is decided on its OWN destination ledger
//      (the destination quarantine ledger), which the at-V reader DOES consult now; its
//      tick cases live in tests/landing-fix-sessions-rearm.test.js (moved there for this file's size cap).

/** A `quarantine_fix` request written under a CHOSEN id (and thus file name), so a case can pin the ORDER
 *  `readFixRequests` iterates in — `<id>.json`, sorted. `writeFixRequest` derives an opaque hash id, so it
 *  cannot PLACE a request; the starvation depends on the no-tip requests sorting ahead of the closable ones. */
function writeRawQuarantineRequest(root, id, {
  reason = null, verifierTip = null, createdAt = `${DAY}T00:00:00.000Z`, file = `tools/${id}.test.js`, evidence = null,
} = {}) {
  const dir = path.join(root, 'fix-requests');
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    contract: 1,
    id,
    kind: 'quarantine_fix',
    reason,
    verifierTip,
    units: [{ kind: 'test', identityKey: `test::${file}`, phase: '', file, cases: [], paths: [file] }],
    evidence,
    culpritJobId: null,
    members: [],
    quarantineJobId: null,
    advisory: null,
    session: null,
    createdAt,
  };
  const recordPath = path.join(dir, `${id}.json`);
  fs.writeFileSync(recordPath, JSON.stringify(record));
  return { id, path: recordPath };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The release reader's `show <rev>:<path>` arm PLUS the `show -s --format=%cI <V>` committer-time
 *  read — `committedIso`, or a THROW when it is `null` (the "time read fails" case). `showFiles`
 *  makes the ledger read diverge from the checkout, exactly as `fakeGit`'s does. */
function committedAtGit(repo, committedIso, showFiles = null) {
  return async (args) => {
    if (args[0] === '--no-optional-locks' && args[1] === 'show' && args[2] === '-s') {
      if (committedIso === null) throw new Error('exit 128');
      return committedIso;
    }
    if (args[0] === '--no-optional-locks' && args[1] === 'show') return showAt(repo, showFiles, args[2]);
    if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('exit 1');
    if (args[0] === 'rev-parse') return repo;
    throw new Error('exit 1');
  };
}

const RELEASED = { reason: 'released', by: 'landing-fix-sessions', at: `${DAY}T12:00:00.000Z` };

/** `world()` with the landing root imported — these cases write `fence-state.json` before any request. */
function releaseWorld() {
  const w = world();
  fs.mkdirSync(w.root, { recursive: true });
  return w;
}

describe('createFixSessionTick — the release-close probe budget bounds git probes only', () => {
  test('25 no-tip requests ahead of 3 overdue ones do not starve them — all 3 close in ONE pass', async () => {
    const { repo, root } = releaseWorld();
    writeQuarantineLedger(repo, []); // a readable (empty) ledger: every request's entry is gone at V
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    // The no-tip requests must be ITERATED FIRST: ids sort as file names, and `0…` < `f…`.
    const oss = [];
    for (let i = 0; i < 25; i += 1) oss.push(writeRawQuarantineRequest(root, `0${String(i).padStart(15, '0')}`, { reason: 'export dest quarantine oss' }));
    const overdue = [];
    for (let i = 0; i < 3; i += 1) overdue.push(writeRawQuarantineRequest(root, `f${String(i).padStart(15, '0')}`, { reason: 'overdue' }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }),
      runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`), now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    for (const req of overdue) {
      assert.deepStrictEqual(readJson(req.path).closed, RELEASED,
        'all 3 overdue requests close in the ONE pass even though 25 no-tip requests sort ahead of them');
    }
    for (const req of oss) {
      assert.strictEqual(readJson(req.path).closed, undefined,
        'a no-tip request that is neither `overdue` nor `quarantine_ledger` is never release-closed');
    }
  });

  test('a budget exhausted by real (verifierTip) probes still closes later overdue requests in the same pass', async () => {
    const { repo, root } = releaseWorld();
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    // 21 requests WITH a `verifierTip` whose `merge-base` probe exits non-zero: each spends one of the 20
    // probes. They sort BEFORE the overdue ones (`1…` < `f…`).
    for (let i = 0; i < 21; i += 1) {
      writeRawQuarantineRequest(root, `1${String(i).padStart(15, '0')}`, { verifierTip: String(i % 10).repeat(40) });
    }
    const overdue = [];
    for (let i = 0; i < 2; i += 1) overdue.push(writeRawQuarantineRequest(root, `f${String(i).padStart(15, '0')}`, { reason: 'overdue' }));

    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    for (const req of overdue) {
      assert.deepStrictEqual(readJson(req.path).closed, RELEASED,
        'an exhausted probe budget must SKIP further probes, not the no-probe requests after them');
    }
  });
});

describe('createFixSessionTick — a quarantine_ledger request is decided by V\'s committer time', () => {
  const idFor = (n) => `c${String(n).padStart(15, '0')}`;

  test('closes when V was committed strictly AFTER createdAt', async () => {
    const { repo, root } = releaseWorld();
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, idFor(1), { reason: 'quarantine_ledger', createdAt: `${DAY}T00:00:00.000Z` });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, `${DAY}T01:00:00.000Z`),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.deepStrictEqual(readJson(req.path).closed, RELEASED,
      'V committed after the request holds the main the reconcile read ⇒ the fence has passed');
  });

  test('stays OPEN when V was committed at or BEFORE createdAt (V lags the reconcile read)', async () => {
    for (const committedIso of [`${DAY}T00:00:00.000Z`, '2026-11-14T23:59:59.000Z']) {
      const { repo, root } = releaseWorld();
      writeQuarantineLedger(repo, []);
      fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
      const req = writeRawQuarantineRequest(root, idFor(2), { reason: 'quarantine_ledger', createdAt: `${DAY}T00:00:00.000Z` });
      const tick = fixSessions.createFixSessionTick({
        repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, committedIso),
        now: () => Date.parse(`${DAY}T12:00:00Z`),
      });
      await tick.tick();
      assert.strictEqual(readJson(req.path).closed, undefined,
        `V committed at ${committedIso} does not prove the entry landed after the request`);
    }
  });

  test('stays OPEN when the committer-time read fails (fail closed)', async () => {
    const { repo, root } = releaseWorld();
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, idFor(3), { reason: 'quarantine_ledger', createdAt: `${DAY}T00:00:00.000Z` });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, null),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.strictEqual(readJson(req.path).closed, undefined,
      'an unreadable V instant proves nothing — the request stays open (fail closed)');
  });
});

describe('createFixSessionTick — an overdue row from a destination ledger is never release-closed', () => {
  test('overdue + evidence.ledger under tools/export/quarantine/ stays OPEN; a tools-ledger overdue closes', async () => {
    const { repo, root } = releaseWorld();
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const dest = writeRawQuarantineRequest(root, '00000000000000d0', {
      reason: 'overdue', evidence: { source: 'quarantine-overdue', ledger: 'tools/export/quarantine/oss/quarantine.json' },
    });
    const tools = writeRawQuarantineRequest(root, '00000000000000d1', {
      reason: 'overdue', evidence: { source: 'quarantine-overdue', ledger: 'tests/quarantine.json' },
    });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`),
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.strictEqual(readJson(dest.path).closed, undefined,
      'the destination ledger is not read at V, so its absence there is no release (that would loop close/reopen)');
    assert.deepStrictEqual(readJson(tools.path).closed, RELEASED, 'a tools-ledger overdue row still closes on the at-V read');
  });
});

describe('createFixSessionTick — an overdue destination row closes once the at-V read COVERED its ledger', () => {
  test('covered + absent at V closes (released); a ledger the read did not cover keeps the request open', async () => {
    const { repo, root } = releaseWorld();
    writeQuarantineLedger(repo, []);
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const OSS = 'tools/export/quarantine/oss/quarantine.json';
    const covered = writeRawQuarantineRequest(root, '00000000000000e0', {
      reason: 'overdue', evidence: { source: 'quarantine-overdue', ledger: OSS },
    });
    const stillThere = writeRawQuarantineRequest(root, '00000000000000e1', {
      reason: 'overdue', evidence: { source: 'quarantine-overdue', ledger: OSS }, file: 'tools/still.test.js',
    });
    const otherDest = writeRawQuarantineRequest(root, '00000000000000e2', {
      reason: 'overdue', evidence: { source: 'quarantine-overdue', ledger: 'tools/export/quarantine/personal/quarantine.json' },
    });
    const real = fixRequest.readActiveQuarantineEntriesAt;
    fixRequest.readActiveQuarantineEntriesAt = async () => ({
      known: true, active: [{ repoFile: 'tools/still.test.js', test: '(file)' }], destLedgers: [OSS],
    });
    try {
      const tick = fixSessions.createFixSessionTick({
        repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`),
        now: () => Date.parse(`${DAY}T12:00:00Z`),
      });
      await tick.tick();
    } finally {
      fixRequest.readActiveQuarantineEntriesAt = real;
    }
    assert.deepStrictEqual(readJson(covered.path).closed, RELEASED, 'absent from a destination ledger the read covered is a release');
    assert.strictEqual(readJson(stillThere.path).closed, undefined, 'a row the covered ledger still names stays open');
    assert.strictEqual(readJson(otherDest.path).closed, undefined, 'a destination ledger the read did not cover proves nothing');
  });
});

'use strict';
// The QUEUE-OWNED red fixer (`lib/landing-fix-sessions.js`) — the pure plan, the cluster brief, the tick
// that runs notify -> end -> escalate -> spawn, and the owner notifier.
//
// The tests this file replaced pinned `decide`'s `wake` op, per-request spawning and `LAND_FIX_SESSIONS`.
// Each of those
// assertions is INVERTED here rather than dropped: a live culprit submitter now gets a fixer
// one attempt takes the whole cluster, and the single switch is `LAND_RED_FIXER`.
//
// Unit tier: every effect is stubbed (no session is created, no port is opened, no network is touched,
// no git and no child process is spawned — the one git read is injected), and everything runs over
// `os.tmpdir()` scratch roots. `notifyLandingCodeRed` is driven through the real dispatcher with a fake
// web-push sender and a lenient fake db, so the push category/severity are asserted on the payload the
// sender received.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
// The spawn guard (`lib/landing/fixer-spawn-guard.js`): the name probe and the rollback the tick and
// the resolver effects share. Imported for its bound only — the tests drive it through the tick.
const spawnGuard = require('../lib/landing/fixer-spawn-guard');
// The tree's own project directories (never a spelled name: tools/layout-literal-lint.js).
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { launchPromptArgv } = require('../lib/agent-capabilities');
const {
  CATEGORY_SEVERITY,
  createMobileNotificationDispatcher,
  normalizeNotification,
  payloadFor,
} = require('../lib/mobile-notification-dispatcher');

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
function fakeGit(repo, { branches = [] } = {}) {
  const calls = [];
  const runGit = async (args, options) => {
    calls.push({ args, cwd: options && options.cwd });
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const name = String(args[args.length - 1] || '').replace(/^refs\/heads\//, '');
      if (branches.includes(name)) return name;
      throw new Error(`fatal: '${name}' is not a valid ref`);
    }
    return repo;
  };
  return { runGit, calls };
}

function unit(file, cases = ['a case']) {
  return { kind: 'test', identityKey: `test::${file}`, phase: '', file, cases, paths: [file] };
}

function writeRequest(root, { kind = 'fix_forward', file = 't/a.test.js', ...rest } = {}) {
  return fixRequest.writeFixRequest(root, { kind, units: [unit(file)], ...rest });
}

// A request whose `createdAt` is pinned, so a cluster's newest-first order is a fact of the fixture and
// not of the millisecond the test ran in.
function writeRequestAt(root, opts, createdAt) {
  const written = writeRequest(root, opts);
  const record = readRequest(written);
  record.createdAt = createdAt;
  fs.writeFileSync(written.path, `${JSON.stringify(record, null, 2)}\n`);
  return written;
}

function readRequest(written) {
  return JSON.parse(fs.readFileSync(written.path, 'utf8'));
}

function outStamp(iso = `${DAY}T00:00:00.000Z`) {
  return iso;
}

/** One finished attempt, written through the real store (not hand-edited JSON). */
async function recordFailedAttempt(root, id, { sessionId, attempt, at = outStamp(), why = 'gone' }) {
  return fixRequest.recordAttempt(root, id, { sessionId, attempt, at, outcome: 'failed', why });
}

// The PROOF a claiming close needs ---------------------------------------------
//
// A `fixed`/`already_green` close is no longer written on the strength of the claim: it is PROVEN by the
// newest `{event:'verify'}` metrics row whose `tip` CONTAINS the fix commit and that lists none of the
// request's identities. The production writer is `merge-first.js`; the day file is name-sorted, exactly as
// `stats.readMetrics` reads it. Without a fix commit a claim can never be proven, so it is always
// `claimed` and nothing is written — which is the behaviour these cases pin.
const FIX_COMMIT = 'f'.repeat(40);
const PROOF_TIP = 'e'.repeat(40);

function writeVerifyRow(root, row) {
  const file = path.join(root, 'metrics', `${String(row.at).slice(0, 10)}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

/** The verdict that proves a fix: green on a tip that CONTAINS `FIX_COMMIT`. */
function proveFix(root, { at = `${DAY}T11:00:00.000Z`, identities = [], tip = PROOF_TIP } = {}) {
  writeVerifyRow(root, { event: 'verify', at, target: 'main', tip, verdict: 'PASS', identities });
}

// The containment seam the cases own: the `[ancestor, descendant]` pairs that CONTAIN one another. It
// stands in for `git merge-base --is-ancestor <ancestor> <descendant>` (exit 0), so no repository and no
// git process is needed.
function contains(pairs) {
  const set = new Set(pairs.map(([ancestor, descendant]) => `${ancestor} ${descendant}`));
  return (ancestor, descendant) => set.has(`${ancestor} ${descendant}`);
}

/** The claiming close the protocol's step 1/5 makes, with its proof seam (`--fix-commit`). */
function claimClose(root, id, { reason = 'fixed', by = 'red-fixer', fixCommit = FIX_COMMIT } = {}) {
  return fixRequest.closeFixRequest(root, id, {
    reason, by, fixCommit, isAncestor: contains([[fixCommit, PROOF_TIP]]),
  });
}

/** A landed fixer job (`<root>/jobs/<id>.json`): the record `landing-fix-sessions.js` reads the fix
 *  commit from (`landedCommit`) and the liveness from (`state`). */
function writeLandedJob(root, { sessionId, landedCommit = FIX_COMMIT, at = `${DAY}T11:00:00.000Z`, id = 'job-1', state = 'landed' } = {}) {
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'jobs', `${id}.json`), JSON.stringify({
    id, state, landedCommit, timestamps: { landed: at }, submittedBy: { session: sessionId },
  }));
}

/**
 * Recording stubs for every effect the tick reads. `options.sessionAlive`/`sessionIdle` are closures so
 * a test can flip a fixer's liveness between passes; the rest are recorders.
 */
function effectsFor(calls, options = {}) {
  let sessions = 0;
  return {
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
}

function createdSessions(calls) {
  return calls.filter((call) => call.effect === 'createSession');
}

// There is no wake op and no submitter input at all ---------------------------------------

describe('planFixer — the wake op is gone', () => {
  test('the retired API is not exported, and a live culprit submitter still gets a fixer', async () => {
    for (const gone of ['decide', 'briefFor', 'titleFor', 'fixSessionsEnabled', 'resolveSubmitters', 'culpritJobIdOf']) {
      assert.strictEqual(fixSessions[gone], undefined, `${gone} is deleted`);
    }
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js', culpritJobId: 'job-live' });
    fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'jobs', 'job-live.json'),
      JSON.stringify({ id: 'job-live', state: 'landed', submittedBy: { session: 'sess-live' } }),
    );
    const calls = [];
    // The culprit's submitter session IS live — the old `decide` would have woken it instead.
    const effects = effectsFor(calls, { sessionAlive: (id) => id === 'sess-live' });
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    const acted = await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'the queue owns the red: one fixer, whoever submitted it');
    assert.deepStrictEqual(acted, [written.id]);
    const record = readRequest(written);
    assert.strictEqual(record.session, null, 'no session record: nothing is woken or addressed');
    assert.strictEqual(record.fixer.sessionId, 'fixer-1', 'the cluster stamp is what single-flight reads');
    // And the pure plan has no seat for a wake. The `nudge` seat is the FIXER's own
    // re-prompt rung (`idle_nudge`), never a wake of the culprit's submitter.
    const plan = fixSessions.planFixer([{ id: 'x', kind: 'fix_forward', createdAt: outStamp() }], {});
    // The return shape gains `defer`; every other seat is unchanged.
    assert.deepStrictEqual(Object.keys(plan).sort(), ['defer', 'end', 'escalate', 'notify', 'nudge', 'spawn']);
  });
});

// One cluster per attempt ----------------------------------------------------------------

describe('planFixer — the cluster', () => {
  function five(createdStamps) {
    return createdStamps.map((createdAt, index) => ({
      id: `r${index + 1}`, kind: 'fix_forward', createdAt, units: [],
    }));
  }

  test('cluster = every open, non-escalated, unstamped request, newest createdAt first', () => {
    const requests = [
      ...five(['2026-11-15T00:01:00Z', '2026-11-15T00:02:00Z', '2026-11-15T00:03:00Z', '2026-11-15T00:04:00Z', '2026-11-15T00:05:00Z']),
      { id: 'done', kind: 'fix_forward', createdAt: '2026-11-15T09:00:00Z', closed: { at: outStamp() } },
      { id: 'taken', kind: 'fix_forward', createdAt: '2026-11-15T08:00:00Z', fixer: { sessionId: 'fixer-9', attempt: 1, at: outStamp() } },
      { id: 'given-up', kind: 'fix_forward', createdAt: '2026-11-15T07:00:00Z', escalated: { at: outStamp(), reason: 'attempts', attempts: 2 } },
    ];
    const plan = fixSessions.planFixer(requests, { spawnsToday: 0, maxPerDay: 19 });
    // The cluster is the newest FIXER_MAX_CLUSTER (4) — five dispatchable requests do
    // not fit one attempt; the fifth waits for the next one.
    assert.deepStrictEqual(plan.spawn, { cluster: ['r5', 'r4', 'r3', 'r2'] });
    assert.deepStrictEqual(plan.end, null);
    assert.deepStrictEqual(plan.escalate, []);
    assert.deepStrictEqual(plan.notify, []);
  });

  test('5 open requests: one spawn of the newest 4, every one of them stamped; the next pass spawns nothing', async () => {
    const { repo, root } = world();
    const written = [];
    for (let index = 0; index < 5; index += 1) {
      written.push(writeRequestAt(root, { kind: 'fix_forward', file: `t/a${index}.test.js` }, `2026-11-15T00:0${index}:00Z`));
    }
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: (id) => id === 'fixer-1' });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });

    const acted = await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'ONE session for the whole cluster');
    const created = createdSessions(calls)[0].args;
    // The cluster is the newest FIXER_MAX_CLUSTER (4) — the fifth request waits for the next pass.
    assert.strictEqual(created.title, 'red-fixer: 4 request(s)');
    assert.strictEqual(created.cwd, `${repo}/fix-worktree`);
    assert.deepStrictEqual(created.argv, ['--model', 'claude-opus-5-5']);
    const prepare = calls.find((call) => call.effect === 'prepareWorkspace');
    assert.strictEqual(prepare.args.baseRef, 'main');
    assert.strictEqual(prepare.args.repoRoot, repo);
    // Newest first, and the attempt-scoped names spells (off the NEWEST request of the cluster).
    const newestFirst = [...written].sort((a, b) => readRequest(b).createdAt.localeCompare(readRequest(a).createdAt));
    assert.strictEqual(prepare.args.worktreeName, `fix-red-${newestFirst[0].id}-a1`);
    assert.strictEqual(prepare.args.branchName, `fix/red-${newestFirst[0].id}-a1`);
    const clustered = newestFirst.slice(0, 4);
    assert.deepStrictEqual(acted.slice().sort(), clustered.map((w) => w.id).sort());
    for (const request of clustered) {
      assert.deepStrictEqual(readRequest(request).fixer, {
        sessionId: 'fixer-1', attempt: 1, at: `${DAY}T12:00:00.000Z`, startedAt: `${DAY}T12:00:00.000Z`,
      }, `${request.id} is stamped`);
    }
    assert.strictEqual(readRequest(newestFirst[4]).fixer, undefined, 'the oldest request waits for the next pass');
    // The next pass: the fixer is alive and busy — nothing is spawned, ended or escalated.
    assert.deepStrictEqual(await tick.tick(), []);
    assert.strictEqual(createdSessions(calls).length, 1);
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 0);
  });
});

// The attempt ends ------------------------------------------------------------------------

describe('planFixer — end', () => {
  test('alive:false ends the attempt once and the open requests take a failed attempt', async () => {
    const { repo, root } = world();
    const opened = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    let alive = true;
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => alive });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.strictEqual(readRequest(opened).fixer.sessionId, 'fixer-1');

    alive = false;
    const acted = await tick.tick();
    assert.deepStrictEqual(calls.filter((call) => call.effect === 'closeSession'), [{ effect: 'closeSession', id: 'fixer-1' }],
      'the ended session is closed exactly once');
    assert.deepStrictEqual(acted, [opened.id]);
    const record = readRequest(opened);
    assert.strictEqual(record.fixer, undefined, 'a still-open request loses the stamp');
    assert.deepStrictEqual(record.attempts, [{
      sessionId: 'fixer-1', attempt: 1, at: `${DAY}T12:00:00.000Z`, outcome: 'failed', why: 'gone',
      outcomeAt: `${DAY}T12:00:00.000Z`, startedAt: `${DAY}T12:00:00.000Z`,
    }]);
    // A third pass: no stamp anywhere, so this is a fresh attempt — the session is not closed again.
    await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 1);
  });

  test('idle with no own job for 2 consecutive passes ends the attempt: closed requests ok, open ones failed', async () => {
    const { repo, root } = world();
    const fixed = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const stillOpen = writeRequest(root, { kind: 'fix_forward', file: 't/b.test.js' });
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => true });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'one cluster, two requests');

    // The fixer closed one of them itself (the protocol's `land fix-request close --reason fixed
    // --fix-commit <sha>`). The close is only written once a verdict on a tip CONTAINING that
    // commit has observed the identities green — the claim alone writes nothing and leaves it OPEN.
    proveFix(root);
    await claimClose(root, fixed.id);
    assert.strictEqual(readRequest(fixed).closed.reason, 'fixed', 'the proven close is what is on disk');

    // Pass 2 of idle: one pass is not enough.
    await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 0, 'one idle pass is not an end');

    // Pass 3 is the second consecutive idle pass.
    const acted = await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 1, 'exactly one close');
    assert.deepStrictEqual(acted.slice().sort(), [fixed.id, stillOpen.id].sort());
    const fixedRecord = readRequest(fixed);
    assert.strictEqual(fixedRecord.fixer, undefined);
    assert.strictEqual(fixedRecord.attempts[0].outcome, 'ok');
    assert.strictEqual(fixedRecord.attempts[0].why, '');
    assert.strictEqual(fixedRecord.closed.reason, 'fixed', "the fixer's own close is kept");
    const openRecord = readRequest(stillOpen);
    assert.strictEqual(openRecord.attempts[0].outcome, 'failed');
    assert.strictEqual(openRecord.attempts[0].why, 'idle');
  });

  test('idle resets when the fixer is busy again (never 2 consecutive passes)', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    let idle = true;
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => idle });
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    await tick.tick(); // pass 1: spawn (no live fixer yet, so no idle count)
    await tick.tick(); // pass 2: idle #1
    idle = false;
    await tick.tick(); // pass 3: busy -> reset
    idle = true;
    await tick.tick(); // pass 4: idle #1 again
    await tick.tick(); // pass 5: idle #2 -> end
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 1);
  });

  test('a landing job of its own keeps an idle fixer alive (ownJobActive)', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => true });
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    await tick.tick();
    fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'jobs', 'job-1.json'), JSON.stringify({
      id: 'job-1', state: 'verifying', submittedBy: { session: 'fixer-1' },
    }));
    await tick.tick();
    await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 0,
      'its own job is still in flight: the attempt keeps running');
    // The job settles: two idle passes later the attempt ends on its own.
    fs.writeFileSync(path.join(root, 'jobs', 'job-1.json'), JSON.stringify({
      id: 'job-1', state: 'landed', submittedBy: { session: 'fixer-1' },
    }));
    await tick.tick();
    await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 1);
  });
});

// The claimed-close proof contract now lives in the sibling file
// tests/landing-fix-claim-proof.test.js — split, this file was over the 1500-line cap.

// --- The red-fixer NUDGE suite — the planner's rung and the tick that executes
// it — now lives in the sibling file tests/landing-fix-sessions-nudge.test.js (split out because this file
// was over the 1500-line cap).

// The per-attempt call budget --------------------------------------------------------------

describe('planFixer — budget', () => {
  const live = (calls) => ({ sessionId: 'fixer-1', alive: true, idle: false, ownJobActive: false, calls });

  test('calls 93 > 92 is a budget end; 92 is not', () => {
    assert.deepStrictEqual(fixSessions.planFixer([], { liveFixer: live(92), maxCalls: 92 }).end, null);
    assert.deepStrictEqual(fixSessions.planFixer([], { liveFixer: live(93), maxCalls: 92 }).end,
      { sessionId: 'fixer-1', why: 'budget' });
    assert.strictEqual(fixSessions.maxCallsPerAttempt(), 92, 'the default: the biggest real fix session');
  });

  test('LAND_RED_FIXER_MAX_CALLS overrides the threshold (11 > 10)', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true, calls: () => 11 });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 0, '11 calls is under the 92 default');
    const previous = process.env.LAND_RED_FIXER_MAX_CALLS;
    process.env.LAND_RED_FIXER_MAX_CALLS = '10';
    try {
      assert.strictEqual(fixSessions.maxCallsPerAttempt(), 10);
      await tick.tick();
    } finally {
      if (previous === undefined) delete process.env.LAND_RED_FIXER_MAX_CALLS;
      else process.env.LAND_RED_FIXER_MAX_CALLS = previous;
    }
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 1, 'the overridden budget ended the attempt');
    assert.strictEqual(readRequest(written).attempts[0].why, 'budget');
  });

  test('an unwired/unreadable spend reader is 0 calls, never an end', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => true });
    delete effects.sessionSpend;
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    await tick.tick();
    await tick.tick();
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 0);
  });
});

// Escalation after 2 failed attempts -------------------------------------------------------

describe('planFixer — giving up', () => {
  test('2 failed attempts escalate with reason attempts, push once, and re-arm only after the bounded backoff', async () => {
    const { repo, root } = world();
    const given = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    await recordFailedAttempt(root, given.id, { sessionId: 'fixer-1', attempt: 1, why: 'gone' });
    await recordFailedAttempt(root, given.id, { sessionId: 'fixer-2', attempt: 1, why: 'idle' });
    assert.strictEqual(fixRequest.failedAttempts(readRequest(given)), 2);

    const calls = [];
    const pushed = [];
    const desktop = [];
    const notifier = fixSessions.createCodeRedNotifier({
      notifyCodeRed: (event) => { pushed.push(event); },
      notifyDesktop: (title, body) => desktop.push({ title, body }),
    });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionAlive: () => true }),
      notifier,
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    const acted = await tick.tick();
    assert.deepStrictEqual(acted, [given.id]);
    assert.deepStrictEqual(readRequest(given).escalated, { at: `${DAY}T12:00:00.000Z`, reason: 'attempts', attempts: 2 });
    assert.strictEqual(pushed.length, 1, 'exactly one owner push');
    assert.strictEqual(pushed[0].id, `red-fixer-escalated:${given.id}`);
    assert.ok(pushed[0].privatePreview.startsWith('RED FIXER GAVE UP'), pushed[0].privatePreview);
    assert.strictEqual(pushed[0].privatePreview, 'RED FIXER GAVE UP: 1 request(s) (attempts)');
    assert.strictEqual(desktop.length, 1);
    assert.strictEqual(createdSessions(calls).length, 0, 'an escalated request is never spawned for');

    // A second pass: no repeat push (the stamp is kept), and still no spawn.
    assert.deepStrictEqual(await tick.tick(), []);
    assert.strictEqual(pushed.length, 1);
    assert.strictEqual(createdSessions(calls).length, 0);
    // An `attempts` stamp is TERMINAL in the store, but the
    // planner RE-ARMS it on a bounded, growing backoff — on a GREEN fence too. No attempt here was STARTED
    // after the stamp, so the wait is one spacing (30 min); 31 min later the request is dispatchable again.
    const facts = (nowMs) => ({ spawnsToday: 0, maxPerDay: 19, fenceRed: false, msSinceLastSpawn: Infinity, nowMs });
    const atStamp = Date.parse(`${DAY}T12:00:00Z`);
    assert.strictEqual(fixSessions.planFixer([readRequest(given)], facts(atStamp)).spawn, null,
      'no re-arm in the very pass that wrote the stamp');
    assert.deepStrictEqual(fixSessions.planFixer([readRequest(given)], facts(atStamp + 31 * 60 * 1000)).spawn,
      { cluster: [given.id], rearm: 'attempts' },
      'one spacing later it is looked at again, even with the fence GREEN — never parked for ever');
  });
});

// --- a REOPENED request must not re-ask for attempt 1 -------------------------------------------------
//
// A fix request was closed `fixed` and reopened under the same id
// (a reopen moves the old `attempts` into `history[]`, leaving `attempts` empty). `attemptForCluster`
// read only `attempts`, so every 30 s pass answered attempt 1 again, `git branch -m
// fix/red-<id>-a1` failed ("a branch named … already exists" — the earlier attempt's branch, already
// merged), the worktree the prepared-create had just made was never removed, and every later slot
// was taken: the request stayed `session: null`, 0 attempts, never escalated.

describe('attemptForCluster — attempt numbering survives a reopen (2026-11-16)', () => {
  test('attempts recorded under history[] count too (reopened request → attempt 2)', () => {
    assert.strictEqual(fixSessions.attemptForCluster([{ id: 'x', attempts: [], history: [] }]), 1, 'a plain first attempt');
    const reopened = {
      id: '0123456789abcdef',
      attempts: [],
      history: [{
        closed: { reason: 'fixed' },
        verifierTip: 'b'.repeat(40),
        attempts: [{ sessionId: 'fixer-1', attempt: 1, at: outStamp(), outcome: 'ok', why: '' }],
      }],
    };
    assert.strictEqual(fixSessions.attemptForCluster([reopened]), 2, 'the reopen does not forget the attempt already spent');
    assert.strictEqual(
      fixSessions.attemptForCluster([{ id: 'x', attempts: [{ attempt: 3 }], history: [{ attempts: [{ attempt: 5 }] }] }]),
      6,
      'both places count, and the highest wins',
    );
    assert.strictEqual(
      fixSessions.attemptForCluster([reopened, { id: 'y', attempts: [{ attempt: 4 }] }]),
      5,
      'the whole cluster counts, not just its first request',
    );
    for (const torn of [null, undefined, {}, { history: null }, { history: [null, { attempts: 'nope' }] }]) {
      assert.strictEqual(fixSessions.attemptForCluster(torn), 1, 'a torn record is attempt 1, never a throw');
    }
  });

  test('the reopened request spawns attempt 2: worktree and branch both carry -a2', async () => {
    const { repo, root } = world();
    const file = 't/a.test.js';
    const first = writeRequest(root, { kind: 'fix_forward', file, verifierTip: 'b'.repeat(40) });
    await recordFailedAttempt(root, first.id, { sessionId: 'fixer-1', attempt: 1 });
    // The close the fixer claimed is only written with a verdict on a tip containing
    // its fix commit — a claim on its own writes nothing, and the reopen below is keyed on `closed`.
    proveFix(root);
    await claimClose(root, first.id);
    // The red recurs on a NEW tip: the SAME request id is reopened and the old attempt moves
    // into history[] — exactly the shape a reopen produces.
    const reopened = writeRequest(root, { kind: 'fix_forward', file, verifierTip: 'c'.repeat(40) });
    assert.strictEqual(reopened.id, first.id, 'the identity stays (kind, units)');
    assert.strictEqual(readRequest(reopened).attempts, undefined, 'the reopen leaves attempts empty');
    assert.strictEqual(readRequest(reopened).history[0].attempts[0].attempt, 1);

    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    const prepare = calls.find((call) => call.effect === 'prepareWorkspace');
    assert.strictEqual(prepare.args.worktreeName, `fix-red-${first.id}-a2`);
    assert.strictEqual(prepare.args.branchName, `fix/red-${first.id}-a2`);
    assert.strictEqual(readRequest(reopened).fixer.attempt, 2);
  });
});

// Incident: no name collision, no leaked worktree -------------------------------------

describe('spawnOne — no name collision and no leak (2026-11-16)', () => {
  test('an existing branch is bumped (-2, -3, …) with the same final suffix on the worktree', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const taken = [`fix/red-${written.id}-a1`, `fix/red-${written.id}-a1-2`];
    const git = fakeGit(repo, { branches: taken });
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: git.runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();

    const prepare = calls.find((call) => call.effect === 'prepareWorkspace');
    assert.strictEqual(prepare.args.branchName, `fix/red-${written.id}-a1-3`, 'the first free branch name');
    assert.strictEqual(prepare.args.worktreeName, `fix-red-${written.id}-a1-3`, 'the same final suffix');
    for (const name of taken) {
      assert.ok(
        git.calls.some((call) => call.args.join(' ') === `rev-parse --verify --quiet refs/heads/${name}`),
        `the probe asks about ${name}`,
      );
    }
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1', 'the bumped name is what the attempt is stamped with');
  });

  test('every candidate taken → a typed spawn_name_exhausted, and no worktree is created', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const base = `fix/red-${written.id}-a1`;
    const branches = [base, ...Array.from({ length: spawnGuard.SPAWN_NAME_TRIES - 1 }, (_, index) => `${base}-${index + 2}`)];
    assert.strictEqual(branches.length, spawnGuard.SPAWN_NAME_TRIES);
    const calls = [];
    const warnings = [];
    const originalWarn = console.warn;
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: fakeGit(repo, { branches }).runGit,
    });
    console.warn = (line, ...rest) => { warnings.push(String(line)); return originalWarn.call(console, line, ...rest); };
    try {
      await tick.tick();
    } finally {
      console.warn = originalWarn;
    }
    assert.strictEqual(calls.filter((call) => call.effect === 'prepareWorkspace').length, 0, 'nothing is prepared without a free name');
    assert.strictEqual(calls.filter((call) => call.effect === 'createSession').length, 0);
    assert.ok(
      warnings.some((line) => line.includes('spawn failed') && line.includes(base) && line.includes('no free branch name')),
      `the exhaustion is named: ${warnings.join('|')}`,
    );
    assert.strictEqual(readRequest(written).fixer, undefined, 'nothing is stamped, so the next pass retries');
  });

  test('createSession throwing rolls the workspace back through the removeWorkspace effect, then rethrows', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    const warnings = [];
    const effects = {
      ...effectsFor(calls),
      createSession: async () => { throw new Error('session create exploded'); },
      removeWorkspace: async (args) => { calls.push({ effect: 'removeWorkspace', args }); },
    };
    const originalWarn = console.warn;
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    console.warn = (line, ...rest) => { warnings.push(String(line)); return originalWarn.call(console, line, ...rest); };
    try {
      await tick.tick();
    } finally {
      console.warn = originalWarn;
    }
    const rollback = calls.filter((call) => call.effect === 'removeWorkspace');
    assert.strictEqual(rollback.length, 1, 'exactly one rollback');
    assert.deepStrictEqual(rollback[0].args, {
      repoRoot: repo,
      cwd: `${repo}/fix-worktree`,
      branch: `fix/red-${written.id}-a1`,
      baseRef: 'main',
    });
    assert.ok(
      warnings.some((line) => line.includes('session create exploded')),
      `the original error is rethrown and reported: ${warnings.join('|')}`,
    );
    assert.strictEqual(readRequest(written).fixer, undefined, 'a rolled-back spawn stamps nothing');
  });

  test('with no removeWorkspace effect the rollback runs git: worktree remove --force, then branch -D', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const git = fakeGit(repo);
    const calls = [];
    // A session with no id is the other post-prepare failure C names: the workspace must go too.
    const effects = { ...effectsFor(calls), createSession: async () => ({}) };
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: git.runGit });
    await tick.tick();

    assert.deepStrictEqual(
      git.calls.filter((call) => call.args[0] === 'worktree'),
      [{ args: ['worktree', 'remove', '--force', `${repo}/fix-worktree`], cwd: repo }],
      'the worktree is removed FROM THE REPO ROOT',
    );
    assert.ok(git.calls.some((call) => call.args.join(' ') === `merge-base --is-ancestor fix/red-${written.id}-a1 main`));
    assert.ok(git.calls.some((call) => call.args.join(' ') === `branch -D fix/red-${written.id}-a1`));
    assert.strictEqual(readRequest(written).fixer, undefined);
  });

  test('a branch with commits of its own past baseRef is never deleted by the rollback', async () => {
    const { repo } = world();
    const removed = [];
    const runGit = async (args, options) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('no such ref');
      if (args[0] === 'merge-base') throw new Error('exit 1');   // not an ancestor → the branch has work
      removed.push({ args, cwd: options && options.cwd });
      return '';
    };
    const failures = await spawnGuard.removeWorktreeAndBranch(runGit, {
      repoRoot: repo, cwd: `${repo}/fix-worktree`, branch: 'fix/red-0123456789abcdef-a1', baseRef: 'main',
    });
    assert.deepStrictEqual(failures, [], 'the worktree removal itself succeeded');
    assert.ok(!removed.some((call) => call.args[0] === 'branch'), 'no branch is deleted on doubt');
    assert.ok(removed.some((call) => call.args[0] === 'worktree'));
  });
});

// Incident: 3 consecutive spawn failures are escalated, never retried for ever ---------

describe('spawn_failed escalation (2026-11-16)', () => {
  // A tick whose `createSession` always fails, over the standard recording effects.
  function failingTick(repo, calls, pushed) {
    return fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: {
        ...effectsFor(calls),
        createSession: async (args) => {
          calls.push({ effect: 'createSession', args });
          throw new Error('session create exploded');
        },
      },
      notifier: fixSessions.createCodeRedNotifier({ notifyCodeRed: (event) => pushed.push(event), notifyDesktop: () => {} }),
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
  }

  test('3 consecutive failing spawns escalate every request of the cluster ONCE, with the last error', async () => {
    const { repo, root } = world();
    const older = writeRequestAt(root, { kind: 'fix_forward', file: 't/a.test.js' }, `${DAY}T00:01:00Z`);
    const newer = writeRequestAt(root, { kind: 'fix_forward', file: 't/b.test.js' }, `${DAY}T00:02:00Z`);
    const calls = [];
    const pushed = [];
    const tick = failingTick(repo, calls, pushed);

    for (let pass = 1; pass <= 3; pass += 1) {
      assert.deepStrictEqual(await tick.tick(), [], `pass ${pass}: a failed spawn acts on nothing`);
      assert.strictEqual(readRequest(newer).escalated, undefined, `pass ${pass}: not escalated before the 3rd failure`);
    }
    assert.strictEqual(calls.filter((call) => call.effect === 'createSession').length, 3, 'three attempts were made');

    // The 4th pass gives up on the whole cluster instead of trying a 4th time (the newest request leads).
    const acted = await tick.tick();
    assert.deepStrictEqual(acted.slice().sort(), [older.id, newer.id].sort());
    assert.strictEqual(calls.filter((call) => call.effect === 'createSession').length, 3, 'never a 4th attempt');
    for (const request of [older, newer]) {
      assert.deepStrictEqual(readRequest(request).escalated, {
        at: `${DAY}T12:00:00.000Z`, reason: 'spawn_failed', attempts: 0, error: 'session create exploded',
      }, `${request.id} is escalated with the last error`);
    }
    assert.strictEqual(pushed.length, 1, 'ONE owner push');
    assert.strictEqual(pushed[0].privatePreview, 'RED FIXER GAVE UP: 2 request(s) (spawn_failed)');

    // Given up is given up: no 5th attempt, no second push.
    assert.deepStrictEqual(await tick.tick(), []);
    assert.strictEqual(calls.filter((call) => call.effect === 'createSession').length, 3);
    assert.strictEqual(pushed.length, 1);
  });

  test('a successful spawn in between RESETS the count (two failures, a success, two more is not 3 in a row)', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const calls = [];
    const pushed = [];
    const base = effectsFor(calls);
    let failing = true;
    let alive = false;
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: {
        ...base,
        createSession: async (args) => {
          if (failing) throw new Error('session create exploded');
          return base.createSession(args);
        },
        sessionAlive: () => alive,
      },
      notifier: fixSessions.createCodeRedNotifier({ notifyCodeRed: (event) => pushed.push(event), notifyDesktop: () => {} }),
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });

    await tick.tick(); // 1: spawn fails (count 1)
    await tick.tick(); // 2: spawn fails (count 2)
    failing = false;
    await tick.tick(); // 3: the spawn SUCCEEDS → the count is reset
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1');
    await tick.tick(); // 4: the fixer is not alive → the attempt is settled (one failed attempt recorded)
    assert.strictEqual(readRequest(written).fixer, undefined, 'the stamp is gone: the next pass may spawn');
    failing = true;
    await tick.tick(); // 5: fail (count 1 again — not 4)
    await tick.tick(); // 6: fail (2)
    assert.strictEqual(readRequest(written).escalated, undefined, 'the successful spawn reset the counter');
    await tick.tick(); // 7: fail (3)
    assert.strictEqual(readRequest(written).escalated, undefined, 'the escalation is decided on the pass AFTER the 3rd failure');
    const acted = await tick.tick(); // 8: give up
    assert.deepStrictEqual(acted, [written.id]);
    assert.deepStrictEqual(readRequest(written).escalated, {
      at: `${DAY}T12:00:00.000Z`, reason: 'spawn_failed', attempts: 1, error: 'session create exploded',
    });
    assert.strictEqual(pushed.length, 1);
  });
});

// The daily cap ---------------------------------------------------------------------------

describe('planFixer — the daily cap', () => {
  test('spawnsToday counts distinct attempt sessions stamped today, closed requests included', () => {
    const requests = [
      { id: 'a', attempts: [{ sessionId: 's1', at: `${DAY}T01:00:00Z`, outcome: 'failed' }, { sessionId: 's2', at: `${DAY}T02:00:00Z`, outcome: 'ok' }] },
      { id: 'b', fixer: { sessionId: 's3', attempt: 1, at: `${DAY}T03:00:00Z` } },
      { id: 'c', closed: { at: outStamp() }, attempts: [{ sessionId: 's1', at: `${DAY}T04:00:00Z`, outcome: 'ok' }] },
      { id: 'd', attempts: [{ sessionId: 's9', at: '2026-11-14T23:00:00Z', outcome: 'failed' }] },
    ];
    assert.strictEqual(fixSessions.spawnsTodayOf(requests, Date.parse(`${DAY}T12:00:00Z`)), 3,
      's1 (twice on purpose), s2 and s3 are today; s9 is yesterday');
    assert.strictEqual(fixSessions.spawnsTodayOf(requests, Date.parse('2026-11-16T00:00:00Z')), 0);
  });

  // Over the cap on a GREEN fence the pass DEFERS — no stamp on any request and one
  // owner notice per UTC day. The old form pinned `daily_cap` on all 19 requests: a permanent parking stamp.
  test('over the cap on a green fence the pass defers — no stamp, nothing acted on, ONE notice a day', async () => {
    const { repo, root } = world();
    const spent = Array.from({ length: 19 }, (_, index) => writeRequest(root, { kind: 'fix_forward', file: `t/a${index}.test.js` }));
    for (const [index, request] of spent.entries()) {
      await recordFailedAttempt(root, request.id, { sessionId: `spent-${index}`, attempt: 1, at: `${DAY}T0${index % 10}:00:00Z` });
    }
    const calls = []; const pushed = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
      // The notice's id is `<UTC day>`-keyed, so the same `now` is handed to the notifier to keep
      // the id deterministic (production's default is `Date.now`).
      notifier: fixSessions.createCodeRedNotifier({
        notifyCodeRed: (event) => pushed.push(event), notifyDesktop: () => {}, now: () => Date.parse(`${DAY}T12:00:00Z`),
      }),
    });
    assert.deepStrictEqual(await tick.tick(), [], 'a defer writes nothing and acts on nothing');
    assert.strictEqual(createdSessions(calls).length, 0, 'the cap still bounds spawns when main is green');
    for (const request of spent) assert.strictEqual(readRequest(request).escalated, undefined, 'no terminal stamp');
    assert.strictEqual(pushed.length, 1, 'the owner is told ONCE, never silently parked');
    // A defer is not a give-up — its own wording, its own id (never a real give-up's), its own day.
    // The notice reports the TRUE backlog — all 19 open requests — not the FIXER_MAX_CLUSTER (4) one
    // attempt would carry: the owner must be able to read how much work is queued off the notice alone.
    assert.strictEqual(pushed[0].privatePreview,
      'RED FIXER AT DAILY CAP: 19 request(s) waiting — it keeps fixing every 30 min while main is red');
    assert.strictEqual(pushed[0].id, `red-fixer-cap:${DAY}`, 'the id is day-keyed, so it can never collide with a give-up push');
    await tick.tick();
    assert.strictEqual(pushed.length, 1, 'a second pass on the same UTC day pushes nothing more');
    assert.strictEqual(fixSessions.maxSpawnsPerDay(), 19, 'the default is kept as the historical under-cap rate');
  });

  // The SAME cap with a RED fence spawns anyway.
  test('over the cap on a FAIL fence one over-cap fixer spawns (main is always green)', async () => {
    const { repo, root } = world();
    const spent = Array.from({ length: 19 }, (_, index) => writeRequest(root, { kind: 'fix_forward', file: `t/a${index}.test.js` }));
    for (const [index, request] of spent.entries()) {
      await recordFailedAttempt(root, request.id, { sessionId: `spent-${index}`, attempt: 1, at: `${DAY}T0${index % 10}:00:00Z` });
    }
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'a'.repeat(40), lastVerdict: 'FAIL' }));
    const calls = [];
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects: effectsFor(calls), runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`) });
    const acted = await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'the cap may never leave a red with ZERO fixers');
    // The cluster is sliced to the newest FIXER_MAX_CLUSTER (4), so the over-cap attempt stamps 4.
    assert.strictEqual(acted.length, fixSessions.FIXER_MAX_CLUSTER, 'the over-cap attempt stamps the sliced cluster');
  });

  // An `attempts` stamp is TERMINAL in the store and RE-ARMED by the planner under a
  // red fence — so the tick must spawn for it (through the ordinary path: attempt 3, one past the two
  // spent), and push NO owner notice: the give-up notice went out when the stamp was written.
  test('tick: a FAIL fence + one attempts-escalated request spawns one fixer and pushes nothing', async () => {
    const { repo, root } = world();
    const request = writeRequest(root, { kind: 'fix_forward', file: 't/given-up.test.js' });
    await recordFailedAttempt(root, request.id, { sessionId: 'spent-1', attempt: 1, at: `${DAY}T01:00:00Z` });
    await recordFailedAttempt(root, request.id, { sessionId: 'spent-2', attempt: 2, at: `${DAY}T02:00:00Z` });
    await fixRequest.recordEscalated(root, request.id, { at: `${DAY}T03:00:00Z`, reason: 'attempts', attempts: 2 });
    assert.strictEqual(readRequest(request).escalated.reason, 'attempts');
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'a'.repeat(40), lastVerdict: 'FAIL' }));
    const calls = []; const pushed = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls),
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse(`${DAY}T12:00:00Z`),
      notifier: fixSessions.createCodeRedNotifier({ notifyCodeRed: (event) => pushed.push(event), notifyDesktop: () => {} }),
    });
    const acted = await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'a red main is never left with ZERO fixers by an attempts stamp');
    assert.deepStrictEqual(acted, [request.id], 'the re-arm attempt is stamped onto the request');
    assert.deepStrictEqual(readRequest(request).fixer, {
      sessionId: 'fixer-1', attempt: 3, at: `${DAY}T12:00:00.000Z`, startedAt: `${DAY}T12:00:00.000Z`,
    }, 'the SAME spawn path, one attempt past the two that were spent');
    assert.deepStrictEqual(pushed, [], 'the owner was already told: the stamp IS the give-up notice');
  });

  // The re-arm is PACED, and a paced pass is a LOG line only — never a second owner push
  // (the give-up notice went out with the attempts stamp; re-sending it every 30 s is exactly the spam the
  // daily-cap notice's once-a-day memo exists to avoid).
  test('tick: within the spacing the re-arm is deferred — no spawn, no stamp, no owner push', async () => {
    const { repo, root } = world();
    const request = writeRequest(root, { kind: 'fix_forward', file: 't/given-up.test.js' });
    await recordFailedAttempt(root, request.id, { sessionId: 'spent-1', attempt: 1, at: `${DAY}T11:00:00Z` });
    await recordFailedAttempt(root, request.id, { sessionId: 'spent-2', attempt: 2, at: `${DAY}T11:55:00Z` });
    await fixRequest.recordEscalated(root, request.id, { at: `${DAY}T11:56:00Z`, reason: 'attempts', attempts: 2 });
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'a'.repeat(40), lastVerdict: 'FAIL' }));
    const calls = []; const pushed = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls),
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse(`${DAY}T12:00:00Z`),
      notifier: fixSessions.createCodeRedNotifier({ notifyCodeRed: (event) => pushed.push(event), notifyDesktop: () => {} }),
    });
    assert.deepStrictEqual(await tick.tick(), [], 'a defer acts on nothing and writes nothing');
    assert.strictEqual(createdSessions(calls).length, 0, 'the re-arm is paced: five minutes is not thirty');
    assert.strictEqual(readRequest(request).fixer, undefined, 'no stamp — the pass only parked');
    assert.deepStrictEqual(pushed, [], 'the owner is not told again');
  });
});

// The one switch ---------------------------------------------------------------------------

describe('LAND_RED_FIXER gates spawning only', () => {
  test('off: no spawn, no end, no escalate — the code_red owner push still runs', async () => {
    const { repo, root } = world();
    const red = writeRequest(root, { kind: 'code_red', file: 't/red.test.js' });
    const taken = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    await fixRequest.recordAttempt(root, taken.id, { sessionId: 'fixer-1', attempt: 1, at: `${DAY}T01:00:00Z`, outcome: 'started' });
    const givenUp = writeRequest(root, { kind: 'fix_forward', file: 't/b.test.js' });
    await recordFailedAttempt(root, givenUp.id, { sessionId: 'fixer-2', attempt: 1 });
    await recordFailedAttempt(root, givenUp.id, { sessionId: 'fixer-3', attempt: 1 });

    const calls = [];
    const pushed = [];
    const desktops = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionAlive: () => true, sessionIdle: () => true }),
      notifier: fixSessions.createCodeRedNotifier({
        notifyCodeRed: (event) => pushed.push(event),
        notifyDesktop: (title, body) => desktops.push({ title, body }),
      }),
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    const previous = process.env.LAND_RED_FIXER;
    process.env.LAND_RED_FIXER = '0';
    try {
      assert.strictEqual(fixSessions.redFixerEnabled(), false);
      await tick.tick();
    } finally {
      if (previous === undefined) delete process.env.LAND_RED_FIXER;
      else process.env.LAND_RED_FIXER = previous;
    }
    assert.strictEqual(createdSessions(calls).length, 0, 'no spawn');
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 0, 'no end');
    assert.strictEqual(readRequest(givenUp).escalated, undefined, 'no escalate');
    assert.deepStrictEqual(readRequest(taken).fixer, {
      sessionId: 'fixer-1', attempt: 1, at: `${DAY}T01:00:00Z`, startedAt: `${DAY}T01:00:00Z`,
    }, 'the live stamp is left exactly as it was');
    assert.strictEqual(readRequest(red).notified.at, `${DAY}T12:00:00.000Z`, 'the owner is still told (LAND_CODE_RED_NOTIFY)');
    assert.deepStrictEqual(pushed, [{ id: red.id, privatePreview: 'CODE RED: 1 failing on main (code red)' }]);
    assert.strictEqual(desktops.length, 1);
  });

  test('off + LAND_CODE_RED_NOTIFY=0: not even the owner push', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'code_red', file: 't/red.test.js' });
    const calls = [];
    const pushed = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls),
      notifier: fixSessions.createCodeRedNotifier({ notifyCodeRed: (event) => pushed.push(event), notifyDesktop: () => {} }),
      runGit: fakeGit(repo).runGit,
    });
    const before = { a: process.env.LAND_RED_FIXER, b: process.env.LAND_CODE_RED_NOTIFY };
    process.env.LAND_RED_FIXER = '0';
    process.env.LAND_CODE_RED_NOTIFY = '0';
    try {
      await tick.tick();
    } finally {
      if (before.a === undefined) delete process.env.LAND_RED_FIXER; else process.env.LAND_RED_FIXER = before.a;
      if (before.b === undefined) delete process.env.LAND_CODE_RED_NOTIFY; else process.env.LAND_CODE_RED_NOTIFY = before.b;
    }
    assert.deepStrictEqual(pushed, []);
    assert.deepStrictEqual(calls, []);
  });
});

// The cluster brief -----------------------------------------------------------------------

describe('fixTickArmable (across processes)', () => {
  test('a dev instance never arms the fixer; a real (writer-role) box with a blank or "primary" tag does', () => {
    assert.strictEqual(fixSessions.fixTickArmable('dev-4567'), false);
    assert.strictEqual(fixSessions.fixTickArmable('request-zone-4100'), false);
    assert.strictEqual(fixSessions.fixTickArmable('', { instanceRole: 'primary' }), true);
    assert.strictEqual(fixSessions.fixTickArmable('primary', { instanceRole: 'primary' }), true);
  });
});

// The integrator gate ------------------------------------------------
//
// The role is the one `lib/api/fleet.js` computes ONCE at arm time via lib/landing/integrator.js#role
// (`.ctm.json#landing.integrator` + local git config `landing.boxId`); it is handed to the gate as
// data here, so these cases need no `git config` of their own. Box ids are invented.
describe('only the integrator consumes landing work', () => {
  const UNCONFIGURED = { role: 'integrator', integrator: null, boxId: null, configured: false };
  const INTEGRATOR = { role: 'integrator', integrator: 'bx-test-b', boxId: 'bx-test-b', configured: true };
  const MIRROR = { role: 'mirror', integrator: 'bx-test-b', boxId: 'bx-test-a', configured: true };

  function readById(root, id) {
    return JSON.parse(fs.readFileSync(fixRequest.fixRequestFile(root, id), 'utf8'));
  }

  test('with landing.integrator unset every writer box arms — the single-machine case', () => {
    assert.strictEqual(fixSessions.fixTickArmable('primary', { role: UNCONFIGURED, instanceRole: 'primary' }), true);
    assert.strictEqual(fixSessions.fixTickArmable('primary', { role: null, instanceRole: 'primary' }), true, 'no role read = the earlier behaviour');
    assert.strictEqual(fixSessions.fixTickArmable('primary', { instanceRole: 'primary' }), true, 'the older call still arms on a writer');
    assert.strictEqual(fixSessions.fixTickArmable('primary', { role: INTEGRATOR, instanceRole: 'primary' }), true, 'the integrator itself arms');
    assert.strictEqual(fixSessions.fixTickArmable('dev-4567', { role: INTEGRATOR, instanceRole: 'primary' }), false, 'the dev-instance rule still holds');
  });

  test('a mirror never arms, and its open requests are closed not_integrator:<id> exactly once', async () => {
    const { repo, root } = world();
    const first = writeRequest(root, { kind: 'fix_forward', file: 't/one.test.js' });
    const second = writeRequest(root, { kind: 'code_red', file: 't/two.test.js' });
    const settled = writeRequest(root, { kind: 'main_red', file: 't/three.test.js' });
    // `already_green` is a CLAIM too, so it needs its proof — a verdict on a tip
    // containing the fix commit that lists none of the request's identities. Without one nothing is
    // written and this request would still be open (and swept below), which is the point of the case.
    proveFix(root);
    await claimClose(root, settled.id, { reason: 'already_green', by: 'land' });

    assert.strictEqual(fixSessions.fixTickArmable('primary', { role: MIRROR, instanceRole: 'primary' }), false, 'a mirror is not the integrator');

    const lines = [];
    const logger = { log: (line) => lines.push(line), warn: (line) => lines.push(line) };
    const sweep = await fixSessions.closeMirrorRequests({
      repoRoot: repo, integrator: MIRROR.integrator, runGit: fakeGit(repo).runGit, logger, at: `${DAY}T00:30:00.000Z`,
    });
    assert.deepStrictEqual(sweep.closed.slice().sort(), [first.id, second.id].sort(), 'every OPEN request is closed');
    assert.strictEqual(sweep.skipped, 1, 'the already-closed request is skipped, not re-stamped');
    for (const id of [first.id, second.id]) {
      assert.deepStrictEqual(readById(root, id).closed, {
        reason: 'not_integrator:bx-test-b', by: 'landing-fix-sessions', at: `${DAY}T00:30:00.000Z`,
      });
    }
    assert.strictEqual(readById(root, settled.id).closed.reason, 'already_green', 'an existing close is left exactly as it was');
    assert.deepStrictEqual(lines, [
      '[landing-fix-sessions] mirror (integrator bx-test-b): closed 2 open fix request(s) not_integrator; 1 already settled',
    ], 'one line, with the count');

    // The second arm (a restart, a re-configure, a second call in one process) closes nothing more.
    const again = await fixSessions.closeMirrorRequests({ repoRoot: repo, integrator: MIRROR.integrator, runGit: fakeGit(repo).runGit, logger });
    assert.deepStrictEqual(again.closed, [], 'idempotent: nothing is closed twice');
    assert.strictEqual(readById(root, first.id).closed.at, `${DAY}T00:30:00.000Z`, 'the first close is not rewritten');
  });

  test('a mirror never plans — planFixer is not called (spy), and no effect runs', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'code_red', file: 't/red.test.js' });
    const calls = [];
    const planned = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls),
      runGit: fakeGit(repo).runGit,
      role: MIRROR,
      planFixerImpl: (...args) => { planned.push(args); return fixSessions.planFixer(...args); },
    });
    const acted = await tick.tick();
    assert.deepStrictEqual(planned, [], 'planFixer is never reached on a mirror');
    assert.deepStrictEqual(calls, [], 'no spawn, no end, no session close — no effect at all');
    assert.deepStrictEqual(acted, [], 'the pass acts on nothing');
  });
});

describe('clusterBriefFor', () => {
  const cluster = [
    {
      id: 'aaaa1111',
      kind: 'code_red',
      units: [unit('tests/x.test.js', ['alpha one', 'beta two'])],
      evidence: { verifierTip: 'tipsha', base: 'basesha' },
      culpritJobId: 'job-2',
      quarantineJobId: 'job-q',
      verifierTip: 'tipsha',
      advisory: { reason: 'found', culprit: 'sha' },
    },
    { id: 'bbbb2222', kind: 'quarantine_fix', units: [unit('t/b.test.js')], verifierTip: 'tip2' },
  ];

  test('the brief is bounded: full detail for the newest CLUSTER_DETAIL_MAX, a file pointer for the rest, capped cases', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      id: `req${String(i).padStart(4, '0')}`,
      kind: 'code_red',
      units: Array.from({ length: 15 }, (__, u) => unit(`tests/u${u}.test.js`, Array.from({ length: 200 }, (___, c) => `case ${c} ${'x'.repeat(40)}`))),
      evidence: 'e'.repeat(5000),
      verifierTip: 'tip',
    }));
    const brief = fixSessions.clusterBriefFor(many);
    assert.ok(brief.startsWith('Red fixer for 40 fix request(s): req0000,'), brief.slice(0, 60));
    assert.ok(Buffer.byteLength(brief) < 128 * 1024, `brief is ${Buffer.byteLength(brief)} bytes`);
    assert.strictEqual(fixSessions.CLUSTER_DETAIL_MAX, 8);
    assert.ok(brief.includes('Request req0000 — kind code_red.\nUnits:'));
    // a small cluster keeps full detail up to CLUSTER_DETAIL_MAX
    const small = fixSessions.clusterBriefFor(many.slice(0, 9).map((r) => ({ ...r, units: [unit('t/a.test.js')], evidence: 'e' })));
    assert.ok(small.includes('Request req0007 — kind code_red.\nUnits:'));
    assert.ok(small.includes('Request req0008 — kind code_red: details in'));
    assert.ok(brief.includes('Request req0008 — kind code_red: details in `$(git rev-parse --git-common-dir)/landing/fix-requests/req0008.json`.'));
    assert.ok(brief.includes(`; … (${200 - fixSessions.UNIT_CASES_MAX} more)`));
    assert.deepStrictEqual(require('../lib/agent-capabilities').launchPromptArgv('claude', brief), [brief]);
  });

  test('names the cluster, the protocol and every request, and is argv-safe', () => {
    const brief = fixSessions.clusterBriefFor(cluster);
    assert.ok(brief.startsWith('Red fixer for 2 fix request(s): aaaa1111, bbbb2222.'), brief.slice(0, 80));
    assert.ok(brief.includes('nobody else is told about these reds'));
    assert.notStrictEqual(brief[0], '-');
    for (const needle of [
      'aaaa1111',
      'bbbb2222',
      'tests/x.test.js',
      'alpha one',
      '"reason":"found"',
      'job-2',
      'tipsha',
      'Verdict protocol, in this order:',
      '1. Run each named unit as a single on current `main`. Green → `land fix-request close <id> --reason already_green`.',
      '2. Reproduces and the culprit is isolated and recent → `git revert` the culprit and land it.',
      'the culprit commit is the only first-parent commit since the verifier base',
      'no later first-parent commit on `main` touched a file the culprit touched',
      'git log --first-parent --name-only',
      'no time constant',
      '3. Reproduces otherwise → fix forward, including code owned by another program or oss-routed files',
      'reason: fix in place',
      '4. Intermittent → `bash tools/deflake.sh <file> 10`',
      'quarantine.json',
      'OWN commit',
      'owner `land-verifier`, 7-day expiry',
      '5. Submit with `land submit --priority urgent --reason "red-fixer <id>"`.',
      '--reason fixed|reverted|quarantined',
      'never push',
      'git stash',
      '3456/3457',
      'lint chain',
    ]) {
      assert.ok(brief.includes(needle), `the brief names ${needle}`);
    }
    assert.ok(brief.endsWith(`${fixSessions.NODE_MODULES_RULE}\n`), 'the node_modules rule is the last line');
    // The launch path itself must accept it as the CLI's positional prompt.
    assert.deepStrictEqual(launchPromptArgv('claude', brief), [brief]);
  });

  test('the node_modules rule is present VERBATIM', () => {
    const brief = fixSessions.clusterBriefFor([{ id: 'x', kind: 'code_red', units: [unit('t/a.test.js')] }]);
    assert.ok(brief.includes(fixSessions.NODE_MODULES_RULE));
    assert.ok(brief.includes('ln -s from the main checkout'));
    assert.ok(brief.includes('never run npm ci or npm install'));
  });

  test('a cluster of one with no units still renders an argv-safe brief', () => {
    const brief = fixSessions.clusterBriefFor([{ id: 'empty', kind: 'main_red', units: [] }]);
    assert.ok(brief.includes('(none named on the request'));
    assert.strictEqual(fixSessions.fixerTitleFor([{}]), 'red-fixer: 1 request(s)');
  });
});

// The fence still retires what it has passed ------------------------------------------

describe('createFixSessionTick — closeAdvancedRequests', () => {
  test('a request whose verifierTip the fence passed is closed fence_advanced and never spawned for', async () => {
    const { repo, root } = world();
    const passedTip = 'a'.repeat(40);
    const aheadTip = 'b'.repeat(40);
    const validated = 'd'.repeat(40);
    const passed = writeRequest(root, { kind: 'fix_forward', file: 't/passed.test.js', verifierTip: passedTip });
    const ahead = writeRequest(root, { kind: 'fix_forward', file: 't/ahead.test.js', verifierTip: aheadTip });
    const already = writeRequest(root, { kind: 'fix_forward', file: 't/already.test.js', verifierTip: 'c'.repeat(40) });
    await fixRequest.closeFixRequest(root, already.id, { reason: 'by hand', by: 'test' });
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated }));

    const gitCalls = [];
    const runGit = async (args, options) => {
      gitCalls.push({ args, cwd: options && options.cwd });
      // The spawn guard's branch probe: this repo has no `fix/red-…` branch yet, so the ref is missing.
      if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('exit 1');
      if (args[0] === 'rev-parse') return repo;
      if (args[0] === 'merge-base' && args[2] === passedTip) return '';
      throw new Error('exit 1');
    };
    const calls = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionAlive: () => true }),
      runGit,
      now: () => Date.parse('2026-11-15T12:00:00Z'),
    });
    const acted = await tick.tick();

    const closed = readRequest(passed);
    assert.deepStrictEqual(closed.closed, { reason: 'fence_advanced', by: 'landing-fix-sessions', at: '2026-11-15T12:00:00.000Z' });
    assert.strictEqual(closed.fixer, undefined, 'a closed request is not in the cluster');
    assert.ok(gitCalls.some((call) => call.args.join(' ') === `merge-base --is-ancestor ${passedTip} ${validated}`));
    assert.ok(gitCalls.every((call) => call.cwd === repo), 'every probe runs in the checkout the tick was given');
    assert.strictEqual(readRequest(ahead).closed, undefined, 'a tip the fence has NOT passed stays open');
    assert.strictEqual(readRequest(already).closed.reason, 'by hand', 'an already closed request is left alone');
    assert.deepStrictEqual(acted, [ahead.id], 'the still-open request is the one spawned for');
    assert.strictEqual(readRequest(ahead).fixer.sessionId, 'fixer-1');
  });

  test('no fence-state (or one with no validated tip) closes nothing', async () => {
    const { repo, root } = world();
    const written = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js', verifierTip: 'a'.repeat(40) });
    const calls = [];
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects: effectsFor(calls), runGit: fakeGit(repo).runGit });
    await tick.tick();
    assert.strictEqual(readRequest(written).closed, undefined);
  });
});

// The spawn symlinks node_modules -----------------------------------------------------

describe('createFixSessionTick — node_modules', () => {
  test('the spawn symlinks the main checkout node_modules into the workspace', async () => {
    const { repo, root } = world();
    // The scratch repo carries no root manifest, so the code under test resolves it by DIRECTORY NAME
    // (lib-repo-layout resolveLayout). Use a project directory spelled that way in this layout: in the
    // OSS export the first project is `packages/shared`, which no name rule claims.
    const projectDir = Object.values(projectDirs()).find((dir) => NAME_TO_PROJECT.has(dir));
    fs.mkdirSync(path.join(repo, projectDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(repo, projectDir, 'node_modules', 'a-dep.txt'), 'x\n');
    fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const workspace = mkTmp('ctm-fix-worktree-');
    const effects = { ...effectsFor([]), prepareWorkspace: async () => ({ cwd: workspace }) };
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    await tick.tick();
    for (const rel of [path.join(projectDir, 'node_modules'), 'node_modules']) {
      const link = fs.lstatSync(path.join(workspace, rel));
      assert.ok(link.isSymbolicLink(), `${rel} is a symlink`);
      assert.strictEqual(fs.realpathSync(path.join(workspace, rel)), fs.realpathSync(path.join(repo, rel)));
    }
    assert.deepStrictEqual(fixSessions.nodeModulesLinks(repo).sort(), [path.join(projectDir, 'node_modules'), 'node_modules'].sort());
  });

  test('a failing effect is reported and never stops the tick', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    const warnings = [];
    const effects = {
      prepareWorkspace: async () => { throw new Error('no worktree'); },
      resolvePick: async () => ({ model: 'm', argv: [] }),
      createSession: async () => ({ sessionId: 's' }),
      sessionAlive: () => false,
    };
    const originalWarn = console.warn;
    const tick = fixSessions.createFixSessionTick({ repoRoot: repo, effects, runGit: fakeGit(repo).runGit });
    console.warn = (line, ...rest) => { warnings.push(String(line)); return originalWarn.call(console, line, ...rest); };
    let acted;
    try {
      acted = await tick.tick();
    } finally {
      console.warn = originalWarn;
    }
    assert.deepStrictEqual(acted, [], 'nothing was acted on');
    assert.ok(warnings.some((line) => line.includes('[landing-fix-sessions]')), `the failure is reported: ${warnings.join('|')}`);
    assert.strictEqual(readRequest(fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit('t/a.test.js')] })).fixer, undefined,
      'a failed spawn stamps nothing, so the next pass retries');
  });
});

// --- the owner's phone ------------------------------------------------------------------------------

describe('code red delivery', () => {
  function redRequest(root) {
    return writeRequest(root, { kind: 'code_red', file: 't/a.test.js', members: ['job-1'], evidence: { reason: 'per_verify_cap' } });
  }

  test('the tick notifies once and records `notified`; a second tick is silent', async () => {
    const { repo, root } = world();
    const written = redRequest(root);
    const calls = [];
    let notified = 0;
    const notifier = { codeRed: async () => { notified += 1; } };
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls, { sessionAlive: () => true }),
      notifier,
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse('2026-11-15T00:00:00Z'),
    });
    await tick.tick();
    assert.strictEqual(notified, 1, 'the code red notifies once');
    assert.strictEqual(readRequest(written).notified.at, '2026-11-15T00:00:00.000Z');
    await tick.tick();
    assert.strictEqual(notified, 1, 'the second tick does not notify again');
  });

  test('the notifier pushes the landing_code_red category and the desktop notice', async () => {
    const sent = [];
    const desktop = [];
    const pushed = [];
    const { root } = world();
    const written = redRequest(root);
    const dispatcher = createMobileNotificationDispatcher({
      db: fakePushDb(),
      configDir: mkTmp('ctm-fix-vapid-'),
      webPush: fakeWebPush(sent),
      now: () => Date.parse('2026-11-15T00:00:00Z'),
      logger: { warn() {} },
    });
    // The push seam is `resolverEffects.notifyCodeRed` (lib/fleet-resolver-effects.js), which owns the
    // wire shape; fleet.js injects it into the notifier. Here it is a spy over the real dispatcher.
    const notifier = fixSessions.createCodeRedNotifier({
      notifyCodeRed: (event) => { pushed.push(event); return dispatcher.notifyLandingCodeRed({
        id: event.id,
        stateKey: `landing-code-red:${event.id}`,
        privatePreview: event.privatePreview,
      }); },
      notifyDesktop: (title, body) => desktop.push({ title, body }),
    });
    await notifier.codeRed(readRequest(written));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(pushed, [{ id: written.id, privatePreview: 'CODE RED: 1 failing on main (per_verify_cap)' }]);
    assert.strictEqual(sent.length, 0, 'no device is subscribed in the fake db: nothing is delivered');
    assert.strictEqual(desktop.length, 1, 'one desktop notification');
    assert.strictEqual(desktop[0].title, 'CTM landing: CODE RED');
    assert.strictEqual(desktop[0].body, 'CODE RED: 1 failing on main (per_verify_cap)');

    // The same record through the real dispatcher with one deliverable device.
    const deviceSent = [];
    const withDevice = createMobileNotificationDispatcher({
      db: fakePushDb([deviceRow()]),
      configDir: mkTmp('ctm-fix-vapid-'),
      webPush: fakeWebPush(deviceSent),
      now: () => Date.parse('2026-11-15T00:00:00Z'),
      logger: { warn() {} },
    });
    const result = await withDevice.notifyLandingCodeRed({
      id: written.id,
      stateKey: `landing-code-red:${written.id}`,
      privatePreview: fixSessions.codeRedSummary(readRequest(written)),
    });
    assert.strictEqual(result.sent, 1, 'one push went out');
    assert.strictEqual(deviceSent[0].payload.category, 'landing_code_red');
    assert.strictEqual(deviceSent[0].payload.severity, 'high');
    assert.strictEqual(deviceSent[0].payload.data.category, 'landing_code_red');
    assert.strictEqual(deviceSent[0].options.urgency, 'high');
    assert.strictEqual(deviceSent[0].options.TTL, 60);
    assert.strictEqual(CATEGORY_SEVERITY.landing_code_red, 'high');
    assert.strictEqual(payloadFor(normalizeNotification({ category: 'landing_code_red' })).title, 'CTM landing: CODE RED');
  });

  test('the notifier reports a process with no push seam and still sends the desktop notice', async () => {
    const warnings = [];
    const desktop = [];
    const { root } = world();
    const written = redRequest(root);
    const notifier = fixSessions.createCodeRedNotifier({
      notifyCodeRed: null,
      notifyDesktop: (title, body) => desktop.push({ title, body }),
      log: { warn: (line) => warnings.push(String(line)) },
    });
    await notifier.codeRed(readRequest(written));
    assert.strictEqual(desktop.length, 1);
    assert.ok(warnings.some((line) => line.includes('no code-red push wired')), `the skip is reported: ${warnings.join('|')}`);
  });

  test('LAND_CODE_RED_NOTIFY=0 sends no push and no desktop notice', async () => {
    const { repo, root } = world();
    redRequest(root);
    const desktop = [];
    const pushed = [];
    const notifier = fixSessions.createCodeRedNotifier({
      notifyCodeRed: () => { pushed.push(true); throw new Error('the push must not be attempted'); },
      notifyDesktop: (title, body) => desktop.push({ title, body }),
    });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor([]),
      notifier,
      runGit: fakeGit(repo).runGit,
    });
    const previous = process.env.LAND_CODE_RED_NOTIFY;
    process.env.LAND_CODE_RED_NOTIFY = '0';
    try {
      assert.strictEqual(fixSessions.codeRedNotifyEnabled(), false);
      await tick.tick();
    } finally {
      if (previous === undefined) delete process.env.LAND_CODE_RED_NOTIFY;
      else process.env.LAND_CODE_RED_NOTIFY = previous;
    }
    assert.deepStrictEqual(desktop, [], 'no desktop notification');
    assert.deepStrictEqual(pushed, [], 'no push either — the flag gates the whole delivery');
  });
});

// The two meta tests moved to tests/landing-fix-claim-proof.test.js — same split.

// A lenient fake db: `ensureMobilePushSchema`/dedupe/record writers only need `exec` and `prepare().run`,
// and the deliverable-subscription read gets the rows handed in. Keeps this file in the unit tier (no
// better-sqlite3, no db.js).
function fakePushDb(subscriptionRows = []) {
  return {
    exec() {},
    prepare(sql) {
      const statement = String(sql);
      if (statement.includes('FROM ctm_push_subs')) {
        return { all: () => subscriptionRows, get: () => subscriptionRows[0], run: () => ({ changes: 1 }) };
      }
      return { all: () => [], get: () => undefined, run: () => ({ changes: 1 }) };
    },
  };
}

function deviceRow() {
  return {
    id: 'sub-1',
    device_token_id: 'dev-1',
    device_label: 'Phone',
    device_scopes: '["respond"]',
    endpoint: 'https://push.example.test/sub',
    p256dh: 'p256dh-key',
    auth: 'auth-key',
    settings_updated_at: null,
  };
}

function fakeWebPush(sent) {
  return {
    generateVAPIDKeys: () => ({ publicKey: 'public-vapid', privateKey: 'private-vapid' }),
    setVapidDetails: () => {},
    sendNotification: async (subscription, payload, options) => {
      sent.push({ subscription, payload: JSON.parse(payload), options });
    },
  };
}

// The attempt ends, the ONE-OFF REAPER closes -------------------------------------

describe('endAttempt hands the session to the reaper when a ledger row exists', () => {
  test('a ledger row moves the attempt to ending and the fixer does NOT close the session itself', async () => {
    const { repo, root } = world();
    const opened = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js' });
    let alive = true;
    const calls = [];
    const endings = [];
    const effects = effectsFor(calls, { sessionAlive: () => alive });
    // A fake ledger row for the fixer: this is the seam lib/oneoff/reaper.js reads.
    const ledger = {
      // The door writes intent → bind around the session create; the reaper then reads the row
      // back by session id. Both halves are what the fixer tick actually touches.
      intent: () => ({ id: 'oo_test000000000001' }),
      bind: () => {},
      bySession: (id) => (id === 'fixer-1' ? { id: 'oo_test000000000001', ctm_session_id: 'fixer-1', state: 'running' } : null),
      beginEnd: (id, opts) => { endings.push([id, opts]); },
    };
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, ledger, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.strictEqual(readRequest(opened).fixer.sessionId, 'fixer-1');

    alive = false;
    await tick.tick();
    assert.deepStrictEqual(endings, [['oo_test000000000001', { why: 'gone' }]],
      'the fixer moves its attempt to ending with its own why');
    assert.strictEqual(calls.filter((call) => call.effect === 'closeSession').length, 0,
      'ONE closer: the reaper closes the session, never the fixer');
    // The request stamps are still written: the ledger row is bookkeeping, not a replacement.
    assert.strictEqual(readRequest(opened).fixer, undefined, 'a still-open request loses the stamp');
    assert.strictEqual(readRequest(opened).attempts[0].why, 'gone');
  });

  test('a session with no ledger row keeps the direct close (nothing is ever left open)', async () => {
    const { repo, root } = world();
    writeRequest(root, { kind: 'fix_forward', file: 't/b.test.js' });
    let alive = true;
    const calls = [];
    const effects = effectsFor(calls, { sessionAlive: () => alive });
    const ledger = {
      intent: () => ({ id: 'oo_test000000000002' }),
      bind: () => {},
      bySession: () => null,
      beginEnd: () => { throw new Error('must not be called'); },
    };
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, ledger, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    alive = false;
    await tick.tick();
    assert.deepStrictEqual(calls.filter((call) => call.effect === 'closeSession'), [{ effect: 'closeSession', id: 'fixer-1' }],
      'a session from before this change (or a process without a ledger) is still closed here');
  });
});

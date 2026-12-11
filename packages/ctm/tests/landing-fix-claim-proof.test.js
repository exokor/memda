'use strict';
// @test-inputs: ../lib/landing/settled-green-close.js ../lib/landing/stream-red.js ../lib/landing/stats.js
//
// split of tests/landing-fix-sessions.test.js: the claimed-close proof-contract suite
// and the meta tests moved here whole so the original file stays under the 1500-line
// file-size cap. Nothing was deleted or loosened — the two `describe` blocks are copied verbatim.
//
// The two blocks at the end moved here whole from tests/landing-settled-green-close.test.js (the
// file-count ratchet is a ratchet: it only goes down, so a new suite goes into an existing file rather
// than a new one).
//
// The fixtures below are deliberately DUPLICATED from the original rather than imported: the original
// keeps its own module-scope helpers and its own `after` hook, and a hidden cross-file dependency on
// that scope is worse than a duplicated cheap test helper (which is why `tools/split-file.js` refused the
// shared-fixture layout it was handed).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
const settledGreenClose = require('../lib/landing/settled-green-close');
const streamRed = require('../lib/landing/stream-red');
const stats = require('../lib/landing/stats');
const failureIdentity = require('../lib/landing/failure-identity');
const { projectDirs } = require('../../../tools/lib-repo-layout');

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

function readRequest(written) {
  return JSON.parse(fs.readFileSync(written.path, 'utf8'));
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

// --- the PROOF a claiming close needs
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

/** The claiming close the protocol's step 1/5 makes, with its proof seam (`--fix-commit`).*/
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

// --- a claimed close is NOT a close
//
// `closeFixRequest` returns `{ok:true, code:'claimed', state:'claimed'}` when no verdict contains the fix
// commit, and writes NOTHING. The whole point
// of this contract is that the caller reads `state`/`code`, never `ok`: `ok` means "the call was processed".
// The tick is the caller that settles the fixer's attempt, so these cases drive IT, not the module.
describe('a claimed close is not a close, and is never re-dispatched', () => {
  // One fixer attempt that landed a commit: the request is raised, the session is spawned by the tick,
  // and the fixer's own job record names the commit it landed (`landedCommit`).
  async function landedAttempt({ sessionId = 'fixer-1' } = {}) {
    const { repo, root } = world();
    const opened = writeRequest(root, { kind: 'fix_forward', file: 't/a.test.js', verifierTip: 'b'.repeat(40) });
    const calls = [];
    let alive = true;
    const effects = effectsFor(calls, { sessionAlive: () => alive });
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'one fixer attempt is running');
    writeLandedJob(root, { sessionId: readRequest(opened).fixer.sessionId });
    return { root, opened, calls, tick, end: () => { alive = false; } };
  }

  test('no verdict contains the fix commit → the request stays OPEN on disk and is not re-dispatched', async () => {
    const { root, opened, calls, tick, end } = await landedAttempt();
    end();
    await tick.tick(); // the attempt ends: the tick makes the fixer's claim with the commit it landed

    const record = readRequest(opened);
    assert.strictEqual(record.closed, undefined, 'a claimed close writes NOTHING: the request stays OPEN');
    assert.strictEqual(record.fixer, undefined, 'the attempt is settled and loses the stamp');
    assert.strictEqual(record.attempts.length, 1);
    assert.strictEqual(record.attempts[0].outcome, 'awaiting', "the attempt is AWAITING A VERDICT — not 'failed'");
    assert.strictEqual(record.attempts[0].why, '', 'and it carries no failure reason');

    // Not re-dispatched: the pure plan hands a second fixer nothing, and the tick starts no session.
    // `nowMs` is explicit and 5 minutes after the claim — an `awaiting` claim parks its request
    // for FIXER_AWAITING_MAX_MS (6 h), so this case must read the claim FRESH, not against the real clock.
    assert.strictEqual(fixSessions.awaitingVerdict(record), true);
    assert.deepStrictEqual(
      fixSessions.planFixer([record], { spawnsToday: 0, maxPerDay: 19, nowMs: Date.parse(`${DAY}T12:05:00Z`) }).spawn,
      null,
      'a claimed request waits for a verdict, it is not retried',
    );
    end();
    await tick.tick();
    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 1, 'no second fixer was ever started over it');
  });

  test('a containing verdict that still lists the identity → still_red: the attempt really failed', async () => {
    const { root, opened, calls, tick, end } = await landedAttempt();
    // The newest verdict whose tip CONTAINS the fix commit still reports the request's own identity.
    writeVerifyRow(root, {
      event: 'verify', at: `${DAY}T11:00:00.000Z`, target: 'main', tip: PROOF_TIP, verdict: 'FAIL',
      identities: [unit('t/a.test.js').identityKey],
    });
    end();
    await tick.tick();

    const record = readRequest(opened);
    assert.strictEqual(record.closed, undefined, 'a contradicted claim closes nothing');
    assert.strictEqual(record.attempts[0].outcome, 'failed', 'the fix did not hold: this attempt failed');
    assert.strictEqual(record.attempts[0].why, 'gone', 'with the end reason');
    // …and an honest failure IS retried (the next attempt is the point of the fixer).
    await tick.tick();
    assert.strictEqual(createdSessions(calls).length, 2, 'a failed attempt is re-dispatched');
  });

  test('a containing verdict that lists none of them → the close lands and the attempt settles ok', async () => {
    const { root, opened, tick, end } = await landedAttempt();
    proveFix(root);
    end();
    await tick.tick();

    const record = readRequest(opened);
    assert.strictEqual(record.attempts[0].outcome, 'ok');
    assert.strictEqual(record.closed.by, 'red-fixer');
    assert.deepStrictEqual(record.closed.provenBy, {
      tip: PROOF_TIP, at: `${DAY}T11:00:00.000Z`, verdict: 'PASS',
    }, 'the verdict that proved it is written on the record');
    assert.strictEqual(record.resolvedByVerdictTip, PROOF_TIP);
  });
});

// --- the two meta tests

describe('meta tests', () => {
  function burstWorld() {
    const { repo, root } = world();
    const live = new Set();
    const created = [];
    const calls = [];
    const closes = [];
    const effects = {
      prepareWorkspace: async (args) => {
        calls.push({ effect: 'prepareWorkspace', args });
        return { cwd: `${args.repoRoot}/wt-${args.worktreeName}` };
      },
      resolvePick: async () => ({ model: 'claude-opus-5-5', argv: ['--model', 'claude-opus-5-5'] }),
      createSession: async (args) => {
        if (live.size) throw new Error('two fixers would be live at once');
        calls.push({ effect: 'createSession', args });
        const sessionId = `fixer-${created.length + 1}`;
        live.add(sessionId);
        created.push({ sessionId, title: args.title, prompt: args.prompt });
        return { sessionId };
      },
      sessionAlive: (id) => live.has(id),
      sessionIdle: () => false,
      sessionSpend: async () => ({ calls: 1, costMicros: 0 }),
      closeSession: async (id) => { closes.push(id); live.delete(id); },
    };
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    return { repo, root, tick, live, created, calls, closes };
  }

  test('META burst: 25 requests + 10 late ones → exactly 2 sessions over 40 ticks, never two at once', async () => {
    const { root, tick, live, created, closes } = burstWorld();
    const first25 = [];
    for (let index = 0; index < 25; index += 1) {
      first25.push(writeRequest(root, { kind: 'fix_forward', file: `t/first${index}.test.js` }));
    }
    await tick.tick();
    assert.strictEqual(created.length, 1, 'one session for the 25');
    // rule 5 (FIXER_MAX_CLUSTER = 4): ONE attempt takes the newest four — a wider cluster lets
    // one fixer claim far more requests than it can land in a single commit.
    assert.strictEqual(created[0].title, 'red-fixer: 4 request(s)');
    const stamped = first25.filter((request) => readRequest(request).fixer);
    assert.strictEqual(stamped.length, fixSessions.FIXER_MAX_CLUSTER, 'exactly one attempt-wide cluster is stamped');
    for (const request of stamped) assert.strictEqual(readRequest(request).fixer.sessionId, 'fixer-1');
    assert.strictEqual(first25.length - stamped.length, 21, 'the rest of the burst waits for the next attempt');

    // 10 more reds arrive while the fixer is live.
    const late = [];
    for (let index = 0; index < 10; index += 1) {
      late.push(writeRequest(root, { kind: 'fix_forward', file: `t/late${index}.test.js` }));
    }
    for (let pass = 0; pass < 39; pass += 1) await tick.tick();
    assert.strictEqual(created.length, 1, 'exactly one session across 40 live ticks');
    for (const request of late) {
      assert.strictEqual(readRequest(request).fixer, undefined, 'a request that arrives mid-attempt waits for the next one');
    }

    // The fixer closes the four it owns and its session goes away; the tick settles the attempt.
    // the claims are proven by the ONE verdict on a tip containing the fix commit — a claim with
    // no verdict would write nothing, which is exactly the old contract this case used to encode.
    proveFix(root);
    for (const request of stamped) await claimClose(root, request.id);
    live.delete('fixer-1');
    await tick.tick();
    assert.strictEqual(created.length, 1);
    for (const request of stamped) {
      assert.strictEqual(readRequest(request).attempts[0].outcome, 'ok');
    }

    // Everything the first attempt left behind (21 waiting + the 10 late arrivals) is the next attempt:
    // one more session, still never two at once, and again only the newest four of them.
    await tick.tick();
    assert.strictEqual(created.length, 2, 'the requests the first attempt left behind form the second attempt');
    assert.strictEqual(created[1].title, 'red-fixer: 4 request(s)');
    const second = [...first25.filter((request) => !stamped.includes(request)), ...late]
      .filter((request) => readRequest(request).fixer);
    assert.strictEqual(second.length, fixSessions.FIXER_MAX_CLUSTER, 'the second attempt is one cluster wide too');
    for (const request of second) assert.strictEqual(readRequest(request).fixer.sessionId, 'fixer-2');
    assert.deepStrictEqual(closes, ['fixer-1'], 'the first attempt closed its own session, exactly once');
  });

  test('META restart: a new tick over the same root sees the stamp and spawns nothing', async () => {
    const { repo, root } = world();
    const calls1 = [];
    const tick1 = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls1), runGit: fakeGit(repo).runGit, now: () => Date.parse(`${DAY}T12:00:00Z`),
    });
    const written = writeRequest(root, { kind: 'code_red', file: 't/a.test.js' });
    await tick1.tick();
    assert.strictEqual(createdSessions(calls1).length, 1);
    assert.strictEqual(readRequest(written).fixer.sessionId, 'fixer-1');

    // CTM restarts: a brand new tick over the SAME landing root, with the fixer still alive.
    const calls2 = [];
    const tick2 = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls2, { sessionAlive: (id) => id === 'fixer-1' }),
      runGit: fakeGit(repo).runGit,
      now: () => Date.parse(`${DAY}T12:05:00Z`),
    });
    assert.deepStrictEqual(await tick2.tick(), []);
    assert.strictEqual(createdSessions(calls2).length, 0, 'single-flight survives the restart: the stamp is the lock');
    assert.strictEqual(calls2.filter((call) => call.effect === 'closeSession').length, 0);
  });
});

// =================================================================================================
// A SETTLED verify run closes the fix requests it PROVED green, and sweeps the stream-red
// ledgers whose own run never settled. Moved here whole from tests/landing-settled-green-close.test.js.
//
// Every case is a scratch root under `os.tmpdir()` (the file's own `mkTmp`); nothing here touches a real
// landing directory. The module is driven with its seams INJECTED (the fix-request store, the metrics
// stream, the ledgers, the containment probe and the at-revision quarantine reader), so no case needs a
// repository or a gate log — except the parser case, which is PURE and reads a synthetic log string
// built in this file.
//
// The quarantine-at-the-tip case is the important one: it exercises the REAL `fix-request.js` proof rule
// (`closeFixRequest` → `readFixProof` → `quarantineClaimUnproven`), not a stand-in, so the automatic
// close is held to exactly what a manual `--reason already_green` claim is held to.
// =================================================================================================

const CTM_DIR = projectDirs().ctm;

function tmpRoot() {
  return mkTmp('settled-green-');
}

/** One `quarantine_fix` unit, spelled the way `stream-red.js` mints it (a phase-qualified identity). */
function settledUnit(file, phase = 'ctm-unit') {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase, key: file }),
    phase,
    file,
    cases: [],
    paths: [file],
  };
}

// A `{event:'verify'}` metrics row, written the way the store stores it (`metrics/<date>.jsonl`).
function writeSettledVerifyRow(root, row) {
  const dir = path.join(root, 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const at = row.at || '2026-01-01T00:00:00Z';
  fs.appendFileSync(path.join(dir, `${at.slice(0, 10)}.jsonl`), `${JSON.stringify({ contract: 1, event: 'verify', ...row, at })}\n`);
}

// A PROVISIONAL request the settle CONFIRMED (`stream-red.js#promote` sets `provisional.confirmed = true`),
// written through the module's own writer so the record shape is the production one.
function writeConfirmedRequest(root, { files, verifierTip, session = null, confirmed = true }) {
  const units = files.map((file) => settledUnit(file));
  const written = fixRequest.writeFixRequest(root, {
    kind: 'quarantine_fix',
    units,
    verifierTip,
    reason: 'provisional_stream',
  });
  const file = fixRequest.fixRequestFile(root, written.id);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.provisional = {
    verifyJobId: 'verify-main-old',
    phase: units[0].phase,
    failingAt: '2026-01-01T00:00:00Z',
    mintedAt: '2026-01-01T00:00:00Z',
    confirmed,
  };
  if (session !== null) record.session = session;
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  return written.id;
}

function readRecord(root, id) {
  return JSON.parse(fs.readFileSync(fixRequest.fixRequestFile(root, id), 'utf8'));
}

// The production seams, with the two git-touching ones replaced by in-memory fakes (decision 1).
function makeDeps({ contained = () => true, active = { known: true, active: [] } } = {}) {
  return {
    repoRoot: '',
    readFixRequests: fixRequest.readFixRequests,
    readMetrics: stats.readMetrics,
    listLedgers: streamRed.listLedgers,
    writeLedger: streamRed.writeLedger,
    closeFixRequest: fixRequest.closeFixRequest,
    isAncestor: (ancestor, descendant) => contained(ancestor, descendant),
    readActiveAt: async () => active,
  };
}

describe('parseExecutedFiles — the run\'s executed set, from its own log', () => {
  test('a root phase keeps its path; a ctm phase prefixes its launcher dir; a nested `# ▶` row is ignored', () => {
    const text = [
      '[test-gate] >>> ctm-unit',
      '[adapter] concurrency=18',
      '',
      '▶ tests/a.test.js',
      '# ▶ tests/nested-relay.test.js',
      '[test-gate] PASS  ctm-unit (1s wall)',
      '[test-gate] >>> test-substrate',
      '▶ tests-integration/b.test.js',
      '[test-gate] PASS  test-substrate (1s wall)',
    ].join('\n');

    const files = settledGreenClose.parseExecutedFiles(text, { repoRoot: path.resolve(__dirname, '..', '..', '..') });

    assert.ok(files.has(`${CTM_DIR}/tests/a.test.js`), [...files].join(', '));
    assert.ok(files.has('tests-integration/b.test.js'), [...files].join(', '));
    assert.ok(!files.has(`${CTM_DIR}/tests/nested-relay.test.js`), 'a TAP-relayed `# ▶` row is a nested run, never this run');
    assert.strictEqual(files.size, 2);
  });

  test('three unlisted shapes: an unknown phase adds no prefix, `./` is stripped, a backslash path is normalised', () => {
    const text = [
      '[test-gate] >>> unknown-phase',
      '▶ tests/c.test.js',
      '[test-gate] >>> root-selected',
      '▶ ./tests/d.test.js',
      '▶ tests\\integration\\e.test.js',
    ].join('\n');

    const files = settledGreenClose.parseExecutedFiles(text, { repoRoot: path.resolve(__dirname, '..', '..', '..') });

    assert.ok(files.has('tests/c.test.js'), 'an unknown phase falls back to no project dir, never a guess');
    assert.ok(files.has('tests/d.test.js'), 'a leading ./ is stripped');
    assert.ok(files.has('tests/integration/e.test.js'), 'a backslash path is normalised to /');
  });

  test('an empty/absent log yields an empty set (which closes nothing)', () => {
    assert.strictEqual(settledGreenClose.parseExecutedFiles('').size, 0);
    assert.strictEqual(settledGreenClose.parseExecutedFiles(null).size, 0);
  });
});

describe('a settled PASS closes the requests it proved green', () => {
  test('a CONFIRMED provisional request whose unit ran green on a descendant PASS tip is closed, provenBy exactly', async () => {
    const root = tmpRoot();
    const id = writeConfirmedRequest(root, { files: [`${CTM_DIR}/tests/a.test.js`], verifierTip: 'fixc0ffee' });
    writeSettledVerifyRow(root, { tip: 'passtip12', verdict: 'PASS' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'passtip12', verifyJobId: 'verify-main-passtip12', executedFiles: new Set([`${CTM_DIR}/tests/a.test.js`]) },
      makeDeps({ contained: (a, b) => a === 'fixc0ffee' && b === 'passtip12' }),
    );

    assert.deepStrictEqual(res.closed, [id], JSON.stringify(res));
    const record = readRecord(root, id);
    assert.strictEqual(record.closed.reason, 'already_green');
    assert.strictEqual(record.closed.by, 'verifier');
    assert.deepStrictEqual(record.closed.provenBy, { tip: 'passtip12', at: '2026-01-01T00:00:00Z', verdict: 'PASS' });
    assert.strictEqual(record.resolvedByVerdictTip, 'passtip12');
  });

  test('a unit QUARANTINED at the proving tip stays OPEN (the real rule returns claimed/still_red)', async () => {
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/q.test.js`;
    const id = writeConfirmedRequest(root, { files: [file], verifierTip: 'fixq' });
    writeSettledVerifyRow(root, { tip: 'passtipQ', verdict: 'PASS' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'passtipQ', verifyJobId: 'verify-main-passtipQ', executedFiles: new Set([file]) },
      makeDeps({
        contained: () => true,
        active: { known: true, active: [{ repoFile: file, test: 'a case' }] },
      }),
    );

    assert.deepStrictEqual(res.closed, [], JSON.stringify(res));
    assert.deepStrictEqual(res.skipped, [id]);
    assert.strictEqual(readRecord(root, id).closed, undefined, 'a quarantined unit is never closed');
  });

  test('a file that was NOT executed stays OPEN (a PASS that did not select it proves nothing)', async () => {
    const root = tmpRoot();
    const id = writeConfirmedRequest(root, { files: [`${CTM_DIR}/tests/never-ran.test.js`], verifierTip: 'fixne' });
    writeSettledVerifyRow(root, { tip: 'passtipNE', verdict: 'PASS' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'passtipNE', verifyJobId: 'verify-main-passtipNE', executedFiles: new Set([`${CTM_DIR}/tests/other.test.js`]) },
      makeDeps(),
    );

    assert.deepStrictEqual(res.closed, []);
    assert.deepStrictEqual(res.skipped, []);
    assert.strictEqual(readRecord(root, id).closed, undefined);
  });

  test('not a descendant, a named owner session, and a FAIL verdict each leave the request OPEN', async () => {
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/s.test.js`;
    const notDescendant = writeConfirmedRequest(root, { files: [file], verifierTip: 'other' });
    writeSettledVerifyRow(root, { tip: 'passtipX', verdict: 'PASS' });

    const base = { root, verdict: 'PASS', tip: 'passtipX', verifyJobId: 'verify-main-passtipX', executedFiles: new Set([file]) };
    await settledGreenClose.settleRequests(base, makeDeps({ contained: () => false }));
    assert.strictEqual(readRecord(root, notDescendant).closed, undefined, 'a non-descendant tip proves nothing');

    const owned = writeConfirmedRequest(root, { files: [file], verifierTip: 'owned', session: { id: 'session-abc', op: 'fix' } });
    await settledGreenClose.settleRequests(base, makeDeps());
    assert.strictEqual(readRecord(root, owned).closed, undefined, 'a request a session owns is never closed automatically');

    const failRun = writeConfirmedRequest(root, { files: [file], verifierTip: 'failrun' });
    await settledGreenClose.settleRequests({ ...base, verdict: 'FAIL' }, makeDeps());
    assert.strictEqual(readRecord(root, failRun).closed, undefined, 'a FAIL observed a red');
  });

  test('a unit with NO file never closes (it names nothing to prove)', async () => {
    const root = tmpRoot();
    const written = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix',
      units: [{ kind: 'test', identityKey: 'test::', phase: '', file: '', cases: [], paths: [] }],
      verifierTip: 'nofile',
      reason: 'provisional_stream',
    });
    const file = fixRequest.fixRequestFile(root, written.id);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.provisional = { verifyJobId: 'verify-main-old', phase: '', failingAt: '', mintedAt: '', confirmed: true };
    fs.writeFileSync(file, JSON.stringify(record));
    writeSettledVerifyRow(root, { tip: 'passtipNF', verdict: 'PASS' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'passtipNF', verifyJobId: 'verify-main-passtipNF', executedFiles: new Set([`${CTM_DIR}/tests/x.test.js`]) },
      makeDeps(),
    );
    assert.deepStrictEqual(res.closed, []);
    assert.strictEqual(readRecord(root, written.id).closed, undefined);
  });

  test('a second call is idempotent — the request is already closed and the file is untouched', async () => {
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/id.test.js`;
    const id = writeConfirmedRequest(root, { files: [file], verifierTip: 'fixid' });
    writeSettledVerifyRow(root, { tip: 'passtipID', verdict: 'PASS' });
    const opts = { root, verdict: 'PASS', tip: 'passtipID', verifyJobId: 'verify-main-passtipID', executedFiles: new Set([file]) };
    const deps = makeDeps();

    const first = await settledGreenClose.settleRequests(opts, deps);
    assert.deepStrictEqual(first.closed, [id]);
    const after1 = fs.readFileSync(fixRequest.fixRequestFile(root, id), 'utf8');

    const second = await settledGreenClose.settleRequests(opts, deps);
    assert.deepStrictEqual(second.closed, []);
    assert.strictEqual(fs.readFileSync(fixRequest.fixRequestFile(root, id), 'utf8'), after1, 'the record is not rewritten');
  });

  test('the evidence tip is used when the record carries no verifierTip', async () => {
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/ev.test.js`;
    const written = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix',
      units: [settledUnit(file)],
      evidence: { verifierTip: 'evtip', provisional: true },
      reason: 'provisional_stream',
    });
    const reqFile = fixRequest.fixRequestFile(root, written.id);
    const record = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
    record.provisional = { verifyJobId: 'verify-main-old', phase: 'ctm-unit', failingAt: '', mintedAt: '', confirmed: true };
    fs.writeFileSync(reqFile, JSON.stringify(record));
    writeSettledVerifyRow(root, { tip: 'passtipEV', verdict: 'PASS' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'passtipEV', verifyJobId: 'verify-main-passtipEV', executedFiles: new Set([file]) },
      makeDeps({ contained: (a, b) => a === 'evtip' && b === 'passtipEV' }),
    );
    assert.deepStrictEqual(res.closed, [written.id], JSON.stringify(res));
  });

  test('a non-quarantine_fix request is never touched', async () => {
    const root = tmpRoot();
    const written = fixRequest.writeFixRequest(root, { kind: 'main_red', units: [settledUnit(`${CTM_DIR}/tests/mr.test.js`)], verifierTip: 'mrtip' });
    writeSettledVerifyRow(root, { tip: 'passtipMR', verdict: 'PASS' });
    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'passtipMR', verifyJobId: 'verify-main-passtipMR', executedFiles: new Set([`${CTM_DIR}/tests/mr.test.js`]) },
      makeDeps(),
    );
    assert.deepStrictEqual(res.closed, []);
    assert.strictEqual(readRecord(root, written.id).closed, undefined);
  });
});

// --- the COST of a settle: the at-revision reader is memoised per revision for one pass -----------------
//
// The first PASS after a landing can close ~90 requests, and each close asks `fix-request.js` the SAME
// question of the SAME proving tip ("is any unit quarantined at this revision?"). `stream-red.js#
// settleRequests` wraps its reader in `memoizeReaderByRevision`, so one pass makes ONE ledger read per
// revision however many requests share it.
describe('cost — one ledger read per revision, per pass', () => {
  test('two closes on one proving tip read the ledgers once; two DIFFERENT tips read once each', async () => {
    const root = tmpRoot();
    const fileA = `${CTM_DIR}/tests/memo-a.test.js`;
    const fileB = `${CTM_DIR}/tests/memo-b.test.js`;
    const fileC = `${CTM_DIR}/tests/memo-c.test.js`;
    // `fixA` is proved by the NEWER verdict only; `fixB` by the older one — so the two requests reach
    // `readActiveAt` with two DIFFERENT revisions, and the third shares `fixA`'s.
    const idA = writeConfirmedRequest(root, { files: [fileA], verifierTip: 'fixA' });
    const idB = writeConfirmedRequest(root, { files: [fileB], verifierTip: 'fixB' });
    const idC = writeConfirmedRequest(root, { files: [fileC], verifierTip: 'fixA' });
    writeSettledVerifyRow(root, { at: '2026-01-01T00:00:00Z', tip: 'tip-one', verdict: 'PASS' });
    writeSettledVerifyRow(root, { at: '2026-01-02T00:00:00Z', tip: 'tip-two', verdict: 'PASS' });

    const pairs = [['fixA', 'tip-two'], ['fixB', 'tip-one'], ['fixA', 'passtipMEMO'], ['fixB', 'passtipMEMO']];
    const revisions = [];
    const reader = async (revision) => { revisions.push(revision); return { known: true, active: [] }; };
    const deps = {
      ...makeDeps({ contained: (a, b) => pairs.some(([x, y]) => a === x && b === y) }),
      readActiveAt: streamRed.memoizeReaderByRevision(reader),
    };

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'passtipMEMO', verifyJobId: 'verify-main-passtipMEMO', executedFiles: new Set([fileA, fileB, fileC]) },
      deps,
    );

    assert.deepStrictEqual(res.closed.slice().sort(), [idA, idB, idC].sort(), JSON.stringify(res));
    assert.deepStrictEqual(revisions.slice().sort(), ['tip-one', 'tip-two'], `one read per revision, saw ${JSON.stringify(revisions)}`);
  });

  test('a read that FAILS is not memoised — the next request in the pass retries it', async () => {
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient tree read');
      return { known: true, active: [] };
    };
    const memo = streamRed.memoizeReaderByRevision(flaky);

    assert.strictEqual(typeof memo, 'function');
    assert.strictEqual(streamRed.memoizeReaderByRevision(null), null, 'no reader is nothing to wrap, never a throw');
    await assert.rejects(() => memo('rev'), /transient tree read/);
    assert.deepStrictEqual(await memo('rev'), { known: true, active: [] }, 'the failed read is retried, not cached');
    assert.strictEqual(calls, 2);
    // ...and a SUCCESSFUL read IS cached: the third call is served from the memo.
    assert.deepStrictEqual(await memo('rev'), { known: true, active: [] });
    assert.strictEqual(calls, 2);
  });
});

describe('the orphan sweep', () => {
  function writeOrphanLedger(root, { verifyJobId, tip, requestId, unitFile }) {
    streamRed.writeLedger(root, {
      verifyJobId,
      tip,
      offset: 0,
      openSection: null,
      failingAt: {},
      progressFailedSeen: {},
      units: [{
        unitKey: fixRequest.unitKey(settledUnit(unitFile)),
        requestId,
        created: true,
        phase: 'ctm-unit',
        failingAt: '2025-12-01T00:00:00Z',
        mintedAt: '2025-12-01T00:00:00Z',
        confirmed: false,
        closed: false,
      }],
    });
  }

  test('an orphan ledger whose run never settled closes `superseded` when its file ran on a descendant tip', async () => {
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/orphan.test.js`;
    const id = writeConfirmedRequest(root, { files: [file], verifierTip: 'orphan', confirmed: false });
    writeOrphanLedger(root, { verifyJobId: 'verify-main-000000000002', tip: '000000000002', requestId: id, unitFile: file });
    writeSettledVerifyRow(root, { tip: 'newtip99', verdict: 'PASS' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'newtip99', verifyJobId: 'verify-main-newtip99', executedFiles: new Set([file]) },
      makeDeps({ contained: (a, b) => a === '000000000002' && b === 'newtip99' }),
    );

    assert.deepStrictEqual(res.orphans, [id], JSON.stringify(res));
    assert.strictEqual(readRecord(root, id).closed.reason, 'superseded');
    const ledger = JSON.parse(fs.readFileSync(streamRed.ledgerFile(root, 'verify-main-000000000002'), 'utf8'));
    assert.strictEqual(ledger.units[0].closed, true);
  });

  test('an orphan is NOT swept when its file did not run', async () => {
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/orphan2.test.js`;
    const notRun = writeConfirmedRequest(root, { files: [file], verifierTip: 'orphan2', confirmed: false });
    writeOrphanLedger(root, { verifyJobId: 'verify-main-aaaa', tip: 'aaaa', requestId: notRun, unitFile: file });
    writeSettledVerifyRow(root, { tip: 'settledtip', verdict: 'PASS' });

    const noExec = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'settledtip', verifyJobId: 'verify-main-settledtip', executedFiles: new Set([`${CTM_DIR}/tests/unrelated.test.js`]) },
      makeDeps({ contained: () => true }),
    );
    assert.deepStrictEqual(noExec.orphans, []);
    assert.strictEqual(readRecord(root, notRun).closed, undefined);
  });

  test('an orphan is NOT swept when a verdict already exists for its tip (its run settled — `finishRun` owns it)', async () => {
    // A ledger whose own tip HAS a PASS/FAIL verdict row belongs to a run that settled; `finishRun` closed
    // its unconfirmed rows at the end of that run, and the sweep must not touch it, however green THIS run was.
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/orphan3.test.js`;
    const settled = writeConfirmedRequest(root, { files: [file], verifierTip: 'orphan3', confirmed: false });
    writeOrphanLedger(root, { verifyJobId: 'verify-main-bbbb', tip: 'bbbb', requestId: settled, unitFile: file });
    writeSettledVerifyRow(root, { tip: 'bbbb', verdict: 'FAIL' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'PASS', tip: 'settledtip', verifyJobId: 'verify-main-settledtip', executedFiles: new Set([file]) },
      makeDeps({ contained: () => true }),
    );
    assert.deepStrictEqual(res.orphans, [], JSON.stringify(res));
    assert.strictEqual(readRecord(root, settled).closed, undefined);
  });

  test('runs for a FAIL settled run too, and skips the run\'s OWN ledger', async () => {
    const root = tmpRoot();
    const file = `${CTM_DIR}/tests/orphan4.test.js`;
    const id = writeConfirmedRequest(root, { files: [file], verifierTip: 'orphan4', confirmed: false });
    writeOrphanLedger(root, { verifyJobId: 'verify-main-cccc', tip: 'cccc', requestId: id, unitFile: file });
    writeSettledVerifyRow(root, { tip: 'failtip', verdict: 'FAIL' });

    const res = await settledGreenClose.settleRequests(
      { root, verdict: 'FAIL', tip: 'failtip', verifyJobId: 'verify-main-failtip', executedFiles: new Set([file]) },
      makeDeps({ contained: () => true }),
    );
    assert.deepStrictEqual(res.orphans, [id], JSON.stringify(res));
    assert.strictEqual(readRecord(root, id).closed.reason, 'superseded');
  });
});

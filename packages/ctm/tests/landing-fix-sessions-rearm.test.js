'use strict';
// The red-fixer planner's BOUNDED RE-ARM — a parked request becomes dispatchable again after a growing,
// capped backoff, on a GREEN fence as well as a red one.
//
// The defect this suite pins: a store full of open `quarantine_fix` requests, NONE dispatchable — many with
// a newest attempt `awaiting` (a claim no verdict can ever prove: a quarantined test is never run), the rest
// escalated `spawn_failed` by a TRANSIENT "SQLite write lock busy" — so no fixer started while the fence
// was green.
//
// PURE: every `planFixer` case is a call over plain objects — no fs, no timers, no tick, no git, no
// process, and no real clock (`nowMs` is always passed explicitly, so "31 minutes ago" is a fixture).
//
// The destination-ledger tick cases moved here (from tests/landing-fix-sessions-nudge.test.js, whose
// file-size cap was exceeded); they DO drive `createFixSessionTick` over a scratch fs world, like the
// release-close tick cases that stayed behind. The fixtures below are deliberately DUPLICATED from the nudge file rather than
// imported — a hidden cross-file dependency on another suite's module scope is worse than duplicated
// cheap test helpers (the same note tests/landing-fix-claim-proof.test.js carries).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');

// The one clock every case is written against: an explicit instant, never `Date.now()`.
const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const iso = (ms) => new Date(ms).toISOString();

/** The under-cap, green-fence base facts: any case that wants the cap or a red fence overrides them. */
function facts(overrides = {}) {
  return {
    spawnsToday: 0,
    maxPerDay: 19,
    fenceRed: false,
    msSinceLastSpawn: Infinity,
    nowMs: NOW,
    ...overrides,
  };
}

/** An open record with a fresh `createdAt`, oldest first when several are built by `idsOf`. */
function request(id, extra = {}) {
  return { id, kind: 'fix_forward', createdAt: iso(NOW - 1000), ...extra };
}

/**
 * `k` finished attempts, the newest one's `outcomeAt` exactly `newestAgeMs` before NOW, every attempt
 * STARTED before that (so the newest attempt is the last one started).
 */
function attempts(k, newestAgeMs, outcome = 'failed') {
  const list = [];
  for (let index = 0; index < k; index += 1) {
    const started = NOW - newestAgeMs - (k - index) * MIN;
    list.push({
      sessionId: `s${index}`,
      attempt: index + 1,
      at: iso(started),
      startedAt: iso(started),
      outcomeAt: iso(started + 30 * 1000),
      outcome,
      why: '',
    });
  }
  if (list.length) list[list.length - 1].outcomeAt = iso(NOW - newestAgeMs);
  return list;
}

/** An open request TERMINALLY escalated `reason` `escalatedAgoMs` ago, with `k` attempts started after it. */
function escalatedRequest(id, { reason = 'attempts', escalatedAgoMs, k = 0, newestAgeMs = 0, extra = {} } = {}) {
  return request(id, {
    escalated: { at: iso(NOW - escalatedAgoMs), reason, attempts: k },
    attempts: attempts(k, newestAgeMs),
    ...extra,
  });
}

describe('planFixer — the bounded re-arm (awaiting expiry)', () => {
  test('an `awaiting` claim older than FIXER_AWAITING_MAX_MS joins the normal cluster; a fresher one does not', () => {
    const parked = request('a', { attempts: attempts(1, 6 * HOUR - MIN, 'awaiting') });
    const expiredAtLimit = request('b', { attempts: attempts(1, 6 * HOUR + MIN, 'awaiting') });
    const expired = fixSessions.planFixer([expiredAtLimit], facts());
    assert.deepStrictEqual(expired.spawn, { cluster: ['b'] },
      '6 h 1 min after the claim, waiting can no longer prove it — the request is dispatched again');
    assert.strictEqual(expired.escalate.length, 0, 'an expired claim is NOT a failed attempt');
    const parkedPlan = fixSessions.planFixer([parked], facts());
    assert.strictEqual(parkedPlan.spawn, null, '5 h 59 min after the claim, it still waits for its verdict');
    assert.strictEqual(parkedPlan.defer, null, 'a parked claim is neither spawned nor deferred');
  });

  test('the awaiting ceiling is the fact, and an expired claim never spends the attempts budget', () => {
    const claim = request('a', { attempts: attempts(1, 2 * HOUR, 'awaiting') });
    assert.strictEqual(fixSessions.planFixer([claim], facts({ awaitingMaxMs: 3 * HOUR })).spawn, null,
      'a 3 h ceiling still parks a 2 h old claim');
    assert.deepStrictEqual(fixSessions.planFixer([claim], facts({ awaitingMaxMs: HOUR })).spawn, { cluster: ['a'] },
      'a 1 h ceiling already dispatches it');
    // An expired claim is NOT an escalation: the request is dispatched through the NORMAL cluster path and
    // nothing is written for it (the record's single `awaiting` entry is not a failed attempt).
    const expired = fixSessions.planFixer([claim], facts({ awaitingMaxMs: HOUR }));
    assert.deepStrictEqual(expired.escalate, [], 'the awaiting outcome is never counted as a failed attempt');
    assert.strictEqual(fixSessions.FIXER_AWAITING_MAX_MS, 6 * HOUR, 'the default ceiling is 6 h');
  });
});

describe('planFixer — the re-arm set, on either fence colour', () => {
  test('green fence + a `spawn_failed` request: 31 min after the escalation spawns, 29 min does not', () => {
    const ready = fixSessions.planFixer([escalatedRequest('a', { reason: 'spawn_failed', escalatedAgoMs: 31 * MIN })], facts());
    assert.deepStrictEqual(ready.spawn, { cluster: ['a'], rearm: 'spawn_failed' },
      'the spawn carries the lead request\'s own reason');
    assert.strictEqual(ready.defer, null);
    const waiting = fixSessions.planFixer([escalatedRequest('a', { reason: 'spawn_failed', escalatedAgoMs: 29 * MIN })], facts());
    assert.strictEqual(waiting.spawn, null, 'the first re-arm waits one spacing (30 min)');
    assert.strictEqual(waiting.defer, null, 'and it is not dispatched at all — nothing to defer yet');
  });

  test('green fence + an `attempts` request: 2 h 1 min after the newest attempt spawns, 1 h 59 min does not', () => {
    const base = { escalatedAgoMs: 3 * HOUR, k: 2 };
    const ready = fixSessions.planFixer([escalatedRequest('a', { ...base, newestAgeMs: 2 * HOUR + MIN })], facts());
    assert.deepStrictEqual(ready.spawn, { cluster: ['a'], rearm: 'attempts' });
    const waiting = fixSessions.planFixer([escalatedRequest('a', { ...base, newestAgeMs: 2 * HOUR - MIN })], facts());
    assert.strictEqual(waiting.spawn, null, 'k = 2 attempts started after the escalation ⇒ 2 x 30 min = 2 h');
  });

  test('the backoff grows 30 min → 1 h → 2 h → 4 h and never exceeds FIXER_REARM_MAX_BACKOFF_MS (k = 10)', () => {
    const spacing = 30 * MIN;
    const cap = fixSessions.FIXER_REARM_MAX_BACKOFF_MS;
    assert.strictEqual(cap, 6 * HOUR, 'the ceiling is 6 h');
    const wait = (k) => fixSessions.rearmWait(escalatedRequest('a', { escalatedAgoMs: 24 * HOUR, k }), spacing, cap);
    assert.deepStrictEqual([0, 1, 2, 3, 9, 10, 40].map((k) => wait(k).backoffMs / MIN), [30, 60, 120, 240, 360, 360, 360]);
    const ready = fixSessions.planFixer([escalatedRequest('a', { escalatedAgoMs: 24 * HOUR, k: 10, newestAgeMs: 6 * HOUR + MIN })], facts());
    assert.deepStrictEqual(ready.spawn, { cluster: ['a'], rearm: 'attempts' }, '6 h 1 min clears the capped wait');
    const waiting = fixSessions.planFixer([escalatedRequest('a', { escalatedAgoMs: 24 * HOUR, k: 10, newestAgeMs: 6 * HOUR - MIN })], facts());
    assert.strictEqual(waiting.spawn, null, '5 h 59 min does not');
  });

  test('the re-arm is the NEWEST 4 (FIXER_MAX_CLUSTER) and keeps the normal cluster\'s newest-first order', () => {
    assert.strictEqual(fixSessions.FIXER_MAX_CLUSTER, 4);
    // Ten re-armable requests, `r0` the newest; each one's own backoff (k = 3 ⇒ 4 h) has elapsed.
    const many = Array.from({ length: 10 }, (_, index) => request(`r${index}`, {
      createdAt: iso(NOW - index * MIN),
      escalated: { at: iso(NOW - 6 * HOUR), reason: 'attempts', attempts: 3 },
      attempts: attempts(3, 6 * HOUR + index * MIN),
    }));
    const plan = fixSessions.planFixer(many, facts());
    assert.deepStrictEqual(plan.spawn, { cluster: ['r0', 'r1', 'r2', 'r3'], rearm: 'attempts' },
      'newest createdAt first, sliced to the newest 4');
  });

  test('10 dispatchable requests are sliced to the newest 4 (the cluster cap)', () => {
    const ten = Array.from({ length: 10 }, (_, index) => request(`n${index}`, { createdAt: iso(NOW - index * MIN) }));
    const plan = fixSessions.planFixer(ten, facts());
    assert.deepStrictEqual(plan.spawn, { cluster: ['n0', 'n1', 'n2', 'n3'] });
    assert.strictEqual(plan.spawn.rearm, undefined, 'a normal cluster carries no rearm marker');
    const capped = fixSessions.planFixer(ten, facts({ maxCluster: 2 }));
    assert.deepStrictEqual(capped.spawn, { cluster: ['n0', 'n1'] }, 'the cap is the fact');
  });

  test('a `fixLanded` request is parked only while its stamp is FRESH — past FIXER_AWAITING_MAX_MS it is dispatched again', () => {
    const landed = request('fl', { fixLanded: { commit: '0123456789ab', at: iso(NOW - 2 * HOUR), detectedAt: iso(NOW - 2 * HOUR) } });
    landed.escalated = { at: iso(NOW - 3 * HOUR), reason: 'attempts', attempts: 2 };
    assert.deepStrictEqual(fixSessions.planFixer([landed], facts()),
      { notify: [], nudge: null, end: null, escalate: [], spawn: null, defer: null },
      'its fix commit is already on main: it waits for its quarantine release, not for a fixer');
    const mixed = fixSessions.planFixer([landed, request('ok')], facts());
    assert.deepStrictEqual(mixed.spawn, { cluster: ['ok'] }, 'the landed request never rides along');
    // The parking is BOUNDED, exactly like an `awaiting` claim — at the ceiling the request
    // is dispatchable like any other, because nothing else will ever release a request whose row vanished.
    const stale = request('fl', { fixLanded: { commit: '0123456789ab', detectedAt: iso(NOW - 6 * HOUR - MIN) } });
    assert.deepStrictEqual(fixSessions.planFixer([stale], facts()).spawn, { cluster: ['fl'] },
      '6 h 1 min after the stamp the landed fix is no longer a reason to keep a fixer away');
    assert.strictEqual(fixSessions.planFixer([stale], facts({ awaitingMaxMs: 24 * HOUR })).spawn, null,
      'the ceiling is the FACT, as it is for an `awaiting` claim');
    // An unreadable `detectedAt` counts as EXPIRED: the stamp is this queue's own record, and an
    // unreadable fact must never be what parks a request for ever.
    const torn = request('fl', { fixLanded: { commit: '0123456789ab' } });
    assert.deepStrictEqual(fixSessions.planFixer([torn], facts()).spawn, { cluster: ['fl'] },
      'an unreadable instant reads as expired — dispatchable, never parked');
  });

  test('a terminally escalated `fixLanded` request rejoins the RE-ARM set once its stamp expires', () => {
    const landed = (detectedAt, commit) => escalatedRequest('fl', {
      reason: 'attempts', escalatedAgoMs: 8 * HOUR, k: 0, newestAgeMs: 8 * HOUR, extra: { fixLanded: { commit, detectedAt } },
    });
    const base = { spawnsToday: 0, maxPerDay: 19, msSinceLastSpawn: 31 * MIN };
    assert.deepStrictEqual(fixSessions.planFixer([landed(iso(NOW - 7 * HOUR), '0123456789ab')], facts(base)).spawn,
      { cluster: ['fl'], rearm: 'attempts' },
      'past the ceiling the landed stamp no longer parks a re-armable escalation');
    assert.strictEqual(fixSessions.planFixer([landed(iso(NOW - HOUR), '0123456789ac')], facts(base)).spawn, null,
      'a fresh stamp still parks it: the fix is on main and nothing has been released');
  });
});

describe('planFixer — the re-arm still respects the cap and the spawn-failure budget', () => {
  test('over the cap on a GREEN fence: the normal cluster defers, and the re-arm does too', () => {
    const atCap = { spawnsToday: 19, maxPerDay: 19, fenceRed: false };
    const normal = fixSessions.planFixer([request('n')], facts(atCap));
    assert.strictEqual(normal.spawn, null, 'the cap still binds when main is green');
    assert.deepStrictEqual(normal.defer, { reason: 'daily_cap', ids: ['n'], waiting: 1, fenceRed: false, retryInMs: null });
    const rearm = fixSessions.planFixer([escalatedRequest('a', { reason: 'spawn_failed', escalatedAgoMs: 31 * MIN })], facts(atCap));
    assert.strictEqual(rearm.spawn, null, 'over the cap a GREEN fence never spawns, re-arm included');
    assert.deepStrictEqual(rearm.defer, { reason: 'attempts_rearm', ids: ['a'], waiting: 1, fenceRed: false, retryInMs: 0 });
    const red = fixSessions.planFixer(
      [escalatedRequest('a', { reason: 'spawn_failed', escalatedAgoMs: 31 * MIN })],
      facts({ spawnsToday: 19, maxPerDay: 19, fenceRed: true, msSinceLastSpawn: 31 * MIN }),
    );
    assert.deepStrictEqual(red.spawn, { cluster: ['a'], rearm: 'spawn_failed', overCap: true },
      'a RED fence keeps the over-cap spawn — the cap may never leave main red with zero fixers');
  });

  test('a SPENT spawn-failure budget spawns again once its own backoff since `lastAt` elapsed', () => {
    const lead = escalatedRequest('a', { reason: 'spawn_failed', escalatedAgoMs: 40 * MIN });
    const spent = (lastAtAgoMs) => ({ spawnFailures: { a: { count: 3, error: 'SQLite write lock busy', lastAt: NOW - lastAtAgoMs } } });
    const ready = fixSessions.planFixer([lead], facts(spent(31 * MIN)));
    assert.deepStrictEqual(ready.spawn, { cluster: ['a'], rearm: 'spawn_failed' },
      'the transient failure is not a permanent verdict: the count is kept, the spawn is allowed again');
    const waiting = fixSessions.planFixer([lead], facts(spent(29 * MIN)));
    assert.deepStrictEqual(waiting.defer, { reason: 'attempts_rearm', ids: ['a'], waiting: 1, fenceRed: false, retryInMs: 0 },
      'inside the backoff the pass reports the non-terminal parking and spawns nothing');
    assert.strictEqual(waiting.spawn, null);
    // A `lastAt` the fact object does not carry at all reads as 0 ("no failure we can date"), i.e. the
    // escape is ALLOWED — an unreadable fact must never be the reason a request stays parked.
    assert.deepStrictEqual(fixSessions.planFixer([lead], facts({ spawnFailures: { a: { count: 3, error: 'boom' } } })).spawn,
      { cluster: ['a'], rearm: 'spawn_failed' });
  });

  test('a defer reports the TRUE backlog: `ids` is the sliced cluster, `waiting` the whole candidate set', () => {
    // The owner notice must not lie about how much work is queued: `ids` is what this pass names, `waiting`
    // is every request that was dispatchable before the cap sliced it.
    const ten = Array.from({ length: 10 }, (_, index) => request(`n${index}`, { createdAt: iso(NOW - index * MIN) }));
    const plan = fixSessions.planFixer(ten, facts({ spawnsToday: 19, maxPerDay: 19 }));
    assert.deepStrictEqual(plan.defer, { reason: 'daily_cap', ids: ['n0', 'n1', 'n2', 'n3'], waiting: 10, fenceRed: false, retryInMs: null });
    assert.strictEqual(plan.spawn, null);
  });

  test('the NORMAL cluster\'s first-escalation-to-spawn_failed behaviour is unchanged', () => {
    const fresh = request('fresh');
    const plan = fixSessions.planFixer([fresh], facts({
      spawnFailures: { fresh: { count: 3, error: 'session create exploded', lastAt: NOW - 24 * HOUR } },
    }));
    assert.deepStrictEqual(plan.escalate, [{ id: 'fresh', reason: 'spawn_failed', error: 'session create exploded' }]);
    assert.strictEqual(plan.spawn, null, 'a never-started spawn is still given up on, not retried for ever');
  });

  test('meta: whatever the facts, a pass with a parked request is never both spawnless and deferless', () => {
    // The one property every rule above exists to keep: an open request with a terminal stamp is looked at
    // again — spawned, or reported as a non-terminal defer — and never silently parked for ever.
    const parked = () => escalatedRequest('a', { reason: 'spawn_failed', escalatedAgoMs: 3 * HOUR });
    for (const fenceRed of [false, true]) {
      for (const msSinceLastSpawn of [0, 10 * MIN, 31 * MIN, Infinity]) {
        const plan = fixSessions.planFixer([parked()], facts({ fenceRed, msSinceLastSpawn }));
        assert.ok(plan.spawn || plan.defer, `fenceRed=${fenceRed} since=${msSinceLastSpawn}: never neither`);
      }
    }
  });
});

// --- the tick fixtures, moved here with the cases (see the header note) ---------------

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
  const repo = mkTmp('ctm-red-fixer-rearm-');
  return { repo, root: path.join(repo, 'landing') };
}

// The `git show <revision>:<path>` arm the release reader calls. See the nudge file's
// copy for the full note; `showFiles` lets a case make the revision diverge from the checkout.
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

/** Recording stubs for every effect the tick reads (verbatim from the nudge file's copy). */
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
  if (options.nudgeSession !== false) {
    effects.nudgeSession = async (id, opts) => {
      calls.push({ effect: 'nudgeSession', id, opts });
      return { sent: true };
    };
  }
  return effects;
}

/** A `quarantine_fix` request written under a CHOSEN id (and thus file name) — see the nudge file's copy. */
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

/** The release reader's `show <rev>:<path>` arm PLUS the `show -s --format=%cI <V>` committer-time read. */
function committedAtGit(repo, committedIso) {
  return async (args) => {
    if (args[0] === '--no-optional-locks' && args[1] === 'show' && args[2] === '-s') {
      if (committedIso === null) throw new Error('exit 128');
      return committedIso;
    }
    if (args[0] === '--no-optional-locks' && args[1] === 'show') return showAt(repo, null, args[2]);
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

describe('createFixSessionTick — an export dest quarantine request closes on its OWN ledger at V', () => {
  const OSS = 'tools/export/quarantine/oss/quarantine.json';
  const DEST_REASON = 'export dest quarantine oss';
  const covered = (active = []) => ({ known: true, active, destLedgers: [OSS] });
  /** One pass over `repo`/`root` with the at-V read pinned to `read` (the covered-read pattern). */
  async function tickWith(read, repo, root, committedIso = `${DAY}T12:00:00.000Z`) {
    const real = fixRequest.readActiveQuarantineEntriesAt;
    fixRequest.readActiveQuarantineEntriesAt = async () => read;
    try {
      const tick = fixSessions.createFixSessionTick({
        repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, committedIso),
        now: () => Date.parse(`${DAY}T12:00:00Z`),
      });
      await tick.tick();
    } finally {
      fixRequest.readActiveQuarantineEntriesAt = real;
    }
  }

  test('destination: covered + absent at V + V committed after createdAt ⇒ `released`', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, '00000000000000f0', { reason: DEST_REASON, createdAt: `${DAY}T00:00:00.000Z` });
    await tickWith(covered(), repo, root, `${DAY}T01:00:00.000Z`);
    assert.deepStrictEqual(readJson(req.path).closed, RELEASED,
      'its own destination ledger was READ at V, V was cut after the request, and no unit is active: the row is gone');
  });

  test('a unit STILL ACTIVE at V is never released, however well covered its ledger is', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, '00000000000000f1', { reason: DEST_REASON, file: 'tools/f1.test.js' });
    await tickWith(covered([{ repoFile: 'tools/f1.test.js', test: '(file)' }]), repo, root, `${DAY}T01:00:00.000Z`);
    assert.strictEqual(readJson(req.path).closed, undefined, 'the entry is still in the ledger at V: nothing is released');
  });

  test('V at or before createdAt keeps the request open — the pre-landing window', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, '00000000000000f2', { reason: DEST_REASON, createdAt: `${DAY}T02:00:00.000Z` });
    await tickWith(covered(), repo, root, `${DAY}T02:00:00.000Z`);
    assert.strictEqual(readJson(req.path).closed, undefined,
      'V committed AT createdAt proves nothing: the request is written before its quarantine lands');
  });

  test('a destination ledger the read did NOT cover proves nothing', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, '00000000000000f3', { reason: DEST_REASON });
    await tickWith({ known: true, active: [], destLedgers: ['tests/quarantine.json'] }, repo, root, `${DAY}T01:00:00.000Z`);
    assert.strictEqual(readJson(req.path).closed, undefined,
      'only the request\'s OWN ledger, actually read, can release it (the covered-read rule, unchanged)');
  });
});

// --- an `overdue` request is not released before V post-dates it -----------------------
//
// A fix request must not be `released` and then reopened in a close/reopen loop. A freshly
// quarantined entry is on MAIN but not yet in V, so "absent at V"
// alone is NOT a release; V must be committed strictly after the request's `createdAt`, exactly the destination rule.
describe('createFixSessionTick — an overdue request closes only once V post-dates it', () => {
  /** One pass with the at-V read pinned (the destination-case pattern). `destLedgers: []` names a TOOLS-ledger row. */
  async function tickWith(read, repo, root, committedIso) {
    const real = fixRequest.readActiveQuarantineEntriesAt;
    fixRequest.readActiveQuarantineEntriesAt = async () => read;
    try {
      const tick = fixSessions.createFixSessionTick({
        repoRoot: repo, effects: effectsFor([], { sessionAlive: () => true }), runGit: committedAtGit(repo, committedIso),
        now: () => Date.parse(`${DAY}T12:00:00Z`),
      });
      await tick.tick();
    } finally {
      fixRequest.readActiveQuarantineEntriesAt = real;
    }
  }

  const toolsRead = { known: true, active: [], destLedgers: [] };

  test('entry absent at V but V OLDER than the request ⇒ stays OPEN (the pre-landing window)', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, '00000000000000e0', {
      reason: 'overdue', createdAt: `${DAY}T02:00:00.000Z`, file: 'tools/e0.test.js',
      evidence: { source: 'quarantine-overdue', ledger: 'tests/quarantine.json' },
    });
    await tickWith(toolsRead, repo, root, `${DAY}T00:00:00.000Z`);
    assert.strictEqual(readJson(req.path).closed, undefined,
      'the entry is on main but not yet in V — "absent at V" alone is not a release');
  });

  test('the same row IS released once V is committed after the request', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const req = writeRawQuarantineRequest(root, '00000000000000e1', {
      reason: 'overdue', createdAt: `${DAY}T00:00:00.000Z`, file: 'tools/e1.test.js',
      evidence: { source: 'quarantine-overdue', ledger: 'tests/quarantine.json' },
    });
    await tickWith(toolsRead, repo, root, `${DAY}T05:00:00.000Z`);
    assert.deepStrictEqual(readJson(req.path).closed, RELEASED,
      'V was cut after the request and names no entry for the file: the row is gone (released)');
  });

  // The destination-ledger arm itself (a DESTINATION-ledger row the at-V read COVERED) obeys the SAME rule in one pass: V at
  // 01:00 predates the 02:00 request (open) and post-dates the 00:00 one (released), pinned per row.
  test('covered destination-ledger overdue rows are released only once V post-dates each one', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40) }));
    const OSS = 'tools/export/quarantine/oss/quarantine.json';
    const late = writeRawQuarantineRequest(root, '00000000000000e2', {
      reason: 'overdue', createdAt: `${DAY}T02:00:00.000Z`, file: 'tools/e2.test.js',
      evidence: { source: 'quarantine-overdue', ledger: OSS },
    });
    const early = writeRawQuarantineRequest(root, '00000000000000e3', {
      reason: 'overdue', createdAt: `${DAY}T00:00:00.000Z`, file: 'tools/e3.test.js',
      evidence: { source: 'quarantine-overdue', ledger: OSS },
    });
    await tickWith({ known: true, active: [], destLedgers: [OSS] }, repo, root, `${DAY}T01:00:00.000Z`);
    assert.strictEqual(readJson(late.path).closed, undefined,
      'the 02:00 row is newer than V — "absent at V" alone is not a release');
    assert.deepStrictEqual(readJson(early.path).closed, RELEASED,
      'the 00:00 row is older than V and its covered ledger does not name it: released');
  });
});

// --- TRANSIENT vs PERMANENT spawn failures --------------------------------------------------------
//
// A `quarantine_fix` request can be escalated `spawn_failed` carrying a raw SQLite lock error: a spawn
// pass hits a write lock held only briefly by another CTM transaction, so `FIXER_MAX_SPAWN_FAILURES`
// can be spent by a fixer that never started once. The bounded re-arm already
// makes that stamp re-armable; the defect underneath is the CLASSIFICATION, and these cases pin it: an
// infrastructure/lock condition is not a verdict on the work and must not spend the budget a structural
// failure is for. See `parts/03-transient-spawn.js`.

const LOCK_MESSAGE = 'SQLite write lock busy pid=4242 label=transaction: /home/x/.memda/data/core.db.write-lock';

/** A spawn-failure fact for one cluster lead, `count` failures, the last `lastAtAgoMs` before NOW. */
function spawnFailures(count, error, lastAtAgoMs = 0, lead = 'a') {
  return { [lead]: { count, error, lastAt: NOW - lastAtAgoMs } };
}

describe('spawn failures — the transient classifier and its retry backoff', () => {
  test('the classifier: the raw lock message, the CTM lock code and the busy errnos are transient; a missing binary is not', () => {
    const transient = [
      LOCK_MESSAGE,
      { code: 'SQLITE_WRITE_LOCK_BUSY', message: LOCK_MESSAGE },
      { code: 'SQLITE_BUSY', message: 'database is locked' },
      { code: 'SQLITE_LOCKED', message: 'database table is locked' },
      { message: 'EBUSY: resource busy or locked, open /tmp/x' },
      { message: 'connect ECONNREFUSED 127.0.0.1:3456' },
      { message: 'connect ETIMEDOUT' },
      { code: 'EAGAIN', message: 'resource temporarily unavailable' },
      { message: 'CTM unreachable: no answer from the box' },
      { message: 'memda timed out after 30000 ms' },
      // A wrapped/re-thrown error: the classification reads the whole `cause` chain.
      { message: 'spawn failed', cause: { code: 'SQLITE_BUSY' } },
    ];
    for (const error of transient) {
      assert.strictEqual(fixSessions.isTransientSpawnError(error), true, `transient: ${JSON.stringify(error)}`);
    }
    const permanent = [
      { code: 'ENOENT', message: 'spawn /usr/local/bin/claude ENOENT' },
      { message: 'prepareWorkspace failed: fatal: not a git repository' },
      { message: 'session create exploded' },
      { code: 'EACCES', message: 'EACCES: permission denied, mkdir /x' },
      undefined, null, '', {}, 'boom',
    ];
    for (const error of permanent) {
      assert.strictEqual(fixSessions.isTransientSpawnError(error), false, `permanent: ${JSON.stringify(error)}`);
    }
  });

  test('the transient backoff doubles from one tick and is capped at the over-cap spacing', () => {
    assert.strictEqual(fixSessions.FIXER_TRANSIENT_BACKOFF_BASE_MS, 30 * 1000,
      'one tick (DEFAULT_INTERVAL_MS) — the FIRST retry is the next pass, i.e. today\'s cadence');
    assert.strictEqual(fixSessions.FIXER_TRANSIENT_BACKOFF_MAX_MS, 30 * MIN,
      'the over-cap spacing (FIXER_OVER_CAP_SPACING_MS): never slower than a red already being paced');
    assert.strictEqual(fixSessions.FIXER_TRANSIENT_MAX_FAILURES, 8, 'the bound (see the next case)');
    assert.deepStrictEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 40].map((k) => fixSessions.transientBackoffMs(k) / MIN),
      [0.5, 1, 2, 4, 8, 16, 30, 30, 30],
    );
    assert.strictEqual(fixSessions.transientBackoffMs(0), fixSessions.FIXER_TRANSIENT_BACKOFF_BASE_MS,
      'a torn/absent count reads as the FIRST retry, never as no retry at all');
  });

  test('nextSpawnFailure: a transient run and a permanent run never add to each other; `lastAt` is the pass instant', () => {
    const lock = new Error(LOCK_MESSAGE);
    const missing = Object.assign(new Error('spawn /usr/local/bin/claude ENOENT'), { code: 'ENOENT' });
    const first = fixSessions.nextSpawnFailure(null, lock, NOW);
    assert.deepStrictEqual(first, { count: 1, error: LOCK_MESSAGE, lastAt: NOW });
    const second = fixSessions.nextSpawnFailure(first, lock, NOW + 30 * 1000);
    assert.deepStrictEqual(second, { count: 2, error: LOCK_MESSAGE, lastAt: NOW + 30 * 1000 });
    // The KIND flips: the permanent budget starts at its own 1 — the transient run's count is NOT spent on it.
    assert.strictEqual(fixSessions.nextSpawnFailure(second, missing, NOW).count, 1,
      'a permanent fault after transient ones is judged on its own FIXER_MAX_SPAWN_FAILURES');
    const permanent = fixSessions.nextSpawnFailure(null, missing, NOW);
    assert.strictEqual(fixSessions.nextSpawnFailure(permanent, lock, NOW).count, 1,
      'and a transient fault after permanent ones never inherits the permanent run either');
  });

  test('three write-lock-busy failures in a row are NOT an escalation — the planner waits a growing backoff, then spawns', () => {
    const wait = (count, lastAtAgoMs) => fixSessions.planFixer([request('a')], facts({ spawnFailures: spawnFailures(count, LOCK_MESSAGE, lastAtAgoMs) }));
    // Three consecutive transient failures, the last one THIS pass.
    const third = wait(3, 0);
    assert.deepStrictEqual(third.escalate, [], 'a transient failure never spends FIXER_MAX_SPAWN_FAILURES');
    assert.strictEqual(third.spawn, null, 'and nothing is written for it either');
    assert.deepStrictEqual(third.defer, {
      reason: 'spawn_retry', ids: ['a'], waiting: 1, fenceRed: false, retryInMs: 2 * MIN,
    }, 'the pass reports the non-terminal retry (count 3 ⇒ 30 s x 2^2 = 2 min), so it is never silently parked');
    // The backoff GROWS: 1 failure waits 30 s, 2 wait 1 min, 3 wait 2 min.
    assert.strictEqual(wait(1, 0).defer.retryInMs, 30 * 1000);
    assert.strictEqual(wait(2, 0).defer.retryInMs, MIN);
    assert.strictEqual(wait(1, 29 * 1000).defer.retryInMs, 1000, 'the wait is measured from the last failure');
    assert.deepStrictEqual(wait(1, 30 * 1000).spawn, { cluster: ['a'] }, 'one tick after it, the retry runs');
    assert.deepStrictEqual(wait(3, 2 * MIN).spawn, { cluster: ['a'] }, 'the third failure retries 2 min later');
    // Nothing about a transient run is a verdict: no `escalate` entry at ANY count below the bound.
    for (let count = 1; count < fixSessions.FIXER_TRANSIENT_MAX_FAILURES; count += 1) {
      assert.deepStrictEqual(wait(count, 24 * HOUR).escalate, [], `count ${count} is ridden out`);
    }
  });

  test('the transient run is BOUNDED: FIXER_TRANSIENT_MAX_FAILURES in a row escalate, exactly like a permanent run', () => {
    const max = fixSessions.FIXER_TRANSIENT_MAX_FAILURES;
    const spent = fixSessions.planFixer([request('a')], facts({ spawnFailures: spawnFailures(max, LOCK_MESSAGE, 0) }));
    assert.deepStrictEqual(spent.escalate, [{ id: 'a', reason: 'spawn_failed', error: LOCK_MESSAGE }],
      'eight in a row is over an hour of retrying: the cluster is given up on, loudly, with the last error');
    assert.strictEqual(spent.spawn, null);
    const last = fixSessions.planFixer([request('a')], facts({ spawnFailures: spawnFailures(max - 1, LOCK_MESSAGE, 30 * MIN) }));
    assert.deepStrictEqual(last.spawn, { cluster: ['a'] }, 'the eighth attempt is still made');
    // And the escalation is NOT a park: it is a `spawn_failed` stamp, which `planRearm` re-arms (see the `attempts: 0` cases below).
  });

  test('a permanent failure (ENOENT on the CLI binary) still escalates after FIXER_MAX_SPAWN_FAILURES', () => {
    const enoent = 'spawn /usr/local/bin/claude ENOENT';
    const one = fixSessions.planFixer([request('a')], facts({ spawnFailures: spawnFailures(1, enoent, 0) }));
    assert.deepStrictEqual(one.spawn, { cluster: ['a'] }, 'a permanent run is retried immediately — today\'s behaviour');
    assert.strictEqual(one.defer, null);
    const three = fixSessions.planFixer([request('a')], facts({ spawnFailures: spawnFailures(3, enoent, 0) }));
    assert.deepStrictEqual(three.escalate, [{ id: 'a', reason: 'spawn_failed', error: enoent }],
      'FIXER_MAX_SPAWN_FAILURES = 3 permanent failures in a row is still the give-up — byte-for-byte');
    assert.strictEqual(three.spawn, null);
    assert.strictEqual(three.defer, null, 'an escalation is not a defer');
    // Three PERMANENT failures are three; three TRANSIENT ones are not — the same count, told apart by kind.
    assert.deepStrictEqual(fixSessions.planFixer([request('a')], facts({ spawnFailures: spawnFailures(2, enoent, 0) })).spawn,
      { cluster: ['a'] }, 'two permanent failures is one short of the budget');
    assert.strictEqual(fixSessions.planFixer([request('a')], facts({ spawnFailures: spawnFailures(3, LOCK_MESSAGE, 24 * HOUR) })).escalate.length, 0,
      'the same count transiently is ridden out');
  });
});

describe('planFixer — an `attempts: 0` spawn_failed escalation is never left parked', () => {
  /** A record escalated a while ago, `attempts: 0` on the STAMP and no `attempts[]` array
   *  at all — no fixer ever started, so there is no attempt instant for a backoff to be measured from. */
  const elapsedSpawnFailed = (escalatedAgoMs = 31 * MIN, extra = {}) => request('0000000000000000', {
    kind: 'quarantine_fix',
    escalated: { at: iso(NOW - escalatedAgoMs), reason: 'spawn_failed', attempts: 0, error: LOCK_MESSAGE },
    ...extra,
  });

  test('re-armed (spawn planned) on BOTH fence colours once the escalation spacing has elapsed', () => {
    for (const fenceRed of [false, true]) {
      const ready = fixSessions.planFixer([elapsedSpawnFailed()], facts({ fenceRed }));
      assert.deepStrictEqual(ready.spawn, { cluster: ['0000000000000000'], rearm: 'spawn_failed' },
        `fenceRed=${fenceRed}: the terminal stamp is re-armed on either colour`);
      assert.deepStrictEqual(ready.escalate, [], 'and nothing is re-stamped — the record is already terminal');
      const waiting = fixSessions.planFixer([elapsedSpawnFailed(29 * MIN)], facts({ fenceRed }));
      assert.strictEqual(waiting.spawn, null, `fenceRed=${fenceRed}: inside the spacing nothing is dispatched`);
      assert.strictEqual(waiting.defer, null, 'and nothing is deferred either — the next pass re-plans the same facts');
    }
  });

  test('`attempts: 0` is not read as "no attempt ever started, so no backoff begins"', () => {
    // The two spellings the record could carry, both re-armed identically: the stamp's own count only
    // (no `attempts[]` at all), and an empty `attempts[]`.
    const variants = [elapsedSpawnFailed(), elapsedSpawnFailed(31 * MIN, { attempts: [] })];
    for (const record of variants) {
      assert.deepStrictEqual(fixSessions.planFixer([record], facts()).spawn,
        { cluster: ['0000000000000000'], rearm: 'spawn_failed' });
    }
    // The re-arm is still BOUNDED: the wait grows with k and never exceeds the 6 h ceiling, so a request
    // re-armed and re-escalated for ever is paced at worst at 6 h, not retried on every 30 s pass.
    const long = elapsedSpawnFailed(24 * HOUR, { escalated: { at: iso(NOW - 24 * HOUR), reason: 'spawn_failed', attempts: 12 }, attempts: attempts(12, 6 * HOUR - MIN) });
    assert.strictEqual(fixSessions.planFixer([long], facts()).spawn, null, '5 h 59 min into a capped 6 h wait');
    long.attempts[long.attempts.length - 1].outcomeAt = iso(NOW - 6 * HOUR - MIN);
    assert.deepStrictEqual(fixSessions.planFixer([long], facts()).spawn, { cluster: ['0000000000000000'], rearm: 'spawn_failed' },
      '6 h 1 min clears it — the bounded exit, never a life sentence');
  });

  test('meta: an escalated `spawn_failed` with a SPENT spawn budget still re-arms once its own backoff elapsed', () => {
    // The third path: the in-memory consecutive-failure budget is spent AND the record
    // is already escalated. Both halves must agree, or the request is parked for ever.
    const lead = elapsedSpawnFailed(40 * MIN);
    const spent = (lastAtAgoMs) => ({ spawnFailures: spawnFailures(3, LOCK_MESSAGE, lastAtAgoMs, '0000000000000000') });
    assert.deepStrictEqual(fixSessions.planFixer([lead], facts(spent(31 * MIN))).spawn,
      { cluster: ['0000000000000000'], rearm: 'spawn_failed' },
      'spent budget + 31 min since `lastAt` ⇒ the re-arm spawn is allowed');
    assert.strictEqual(fixSessions.planFixer([lead], facts(spent(29 * MIN))).spawn, null,
      'inside that backoff, no');
  });
});

describe('createFixSessionTick — a transient spawn failure is retried, never escalated', () => {
  const T0 = Date.parse(`${DAY}T12:00:00Z`);
  const ID = '0000000000000000';

  /** A `fix_forward` request written straight into the landing root — `readFixRequests` is a plain JSON read. */
  function writeFixForward(root, id, createdAt = `${DAY}T00:00:00.000Z`) {
    const dir = path.join(root, 'fix-requests');
    fs.mkdirSync(dir, { recursive: true });
    const recordPath = path.join(dir, `${id}.json`);
    fs.writeFileSync(recordPath, JSON.stringify({
      contract: 1, id, kind: 'fix_forward', reason: null, verifierTip: null,
      units: [{ kind: 'test', identityKey: 'test::tools/a.test.js', phase: '', file: 'tools/a.test.js', cases: [], paths: ['tools/a.test.js'] }],
      evidence: null, culpritJobId: null, members: [], quarantineJobId: null, advisory: null, session: null, createdAt,
    }));
    return { id, path: recordPath };
  }

  test('tick: three consecutive write-lock-busy fallouts escalate nothing; the backoff paces the retry; the fourth starts the fixer', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40), lastVerdict: 'PASS' }));
    const req = writeFixForward(root, ID);
    const calls = [];
    let attempts = 0;
    let clock = T0;
    const effects = effectsFor(calls, { sessionAlive: () => false });
    effects.createSession = async (args) => {
      attempts += 1;
      calls.push({ effect: 'createSession', args, at: clock });
      if (attempts <= 3) throw new Error(LOCK_MESSAGE);
      return { sessionId: `fixer-${attempts}` };
    };
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`), now: () => clock,
    });

    // Pass 1 (T0): the spawn is attempted and fails transiently — nothing is written for the request.
    await tick.tick();
    assert.strictEqual(attempts, 1, 'the first pass attempted the spawn');
    assert.strictEqual(readJson(req.path).escalated, undefined, 'a transient failure is not a verdict on the work');
    assert.strictEqual(readJson(req.path).fixer, undefined);
    // Pass 2 (T0 + 30 s, the first backoff): attempted, fails — this is the pass that used to be the third.
    clock += 30 * 1000;
    await tick.tick();
    assert.strictEqual(attempts, 2, 'one tick later the transient run retries');
    // Pass 3 (T1 + 60 s, the second backoff): attempted, fails — the THIRD failure, i.e. the count that
    // escalated 0000000000000000 under FIXER_MAX_SPAWN_FAILURES alone.
    clock += 60 * 1000;
    await tick.tick();
    assert.strictEqual(attempts, 3);
    assert.strictEqual(readJson(req.path).escalated, undefined,
      'three transient failures in a row escalate NOTHING');
    // Pass 4 (119 s after the third failure, inside the 2 min backoff): NOT attempted at all.
    clock += 2 * MIN - 1000;
    await tick.tick();
    assert.strictEqual(attempts, 3, 'the growing backoff paces the retry: no fourth attempt inside 2 min');
    assert.strictEqual(readJson(req.path).escalated, undefined, 'and the wait is not a parking of the request');
    // Pass 5 (one tick later, 2 min elapsed): attempted and SUCCEEDS — the fixer starts.
    clock += 1000;
    await tick.tick();
    assert.strictEqual(attempts, 4, 'the retry runs once the backoff has elapsed');
    assert.strictEqual(readJson(req.path).fixer.sessionId, 'fixer-4', 'a spawn that then succeeds starts the fixer');
    assert.strictEqual(readJson(req.path).escalated, undefined, 'and the request is never escalated on the way');
    assert.strictEqual(calls.filter((call) => call.effect === 'createSession').length, 4, 'exactly four spawn attempts');
  });

  test('tick: a permanent failure still escalates the request after FIXER_MAX_SPAWN_FAILURES passes', async () => {
    const { repo, root } = releaseWorld();
    fs.writeFileSync(path.join(root, 'fence-state.json'), JSON.stringify({ validated: 'd'.repeat(40), lastVerdict: 'PASS' }));
    const req = writeFixForward(root, ID);
    const effects = effectsFor([], { sessionAlive: () => false });
    let attempts = 0;
    effects.createSession = async () => {
      attempts += 1;
      const error = new Error('spawn /usr/local/bin/claude ENOENT');
      error.code = 'ENOENT';
      throw error;
    };
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects, runGit: committedAtGit(repo, `${DAY}T12:00:00.000Z`), now: () => T0,
    });
    // Three consecutive passes (a permanent failure is retried immediately, as today) — the third’s NEXT
    // pass plans the escalation, which is the pre-existing behaviour.
    await tick.tick();
    await tick.tick();
    await tick.tick();
    assert.strictEqual(attempts, 3);
    await tick.tick();
    const escalated = readJson(req.path).escalated;
    assert.ok(escalated, 'a missing CLI binary is a structural fault: the request IS given up on');
    assert.strictEqual(escalated.reason, 'spawn_failed');
    assert.strictEqual(escalated.attempts, 0, 'no attempt ever started — the stamp says so');
    assert.match(escalated.error, /ENOENT/);
    assert.strictEqual(attempts, 3, 'and no fourth attempt is made for a request that is over');
  });
});

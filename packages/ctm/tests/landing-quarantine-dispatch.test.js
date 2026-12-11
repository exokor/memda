'use strict';
// The LEDGER RECONCILER — every ACTIVE `tests/quarantine.json` entry gets an open fix request (and so a
// fixer) within ONE tick, a second tick writes NO duplicate, and an EXPIRED entry is skipped.
//
// Unit tier: the tick runs over `os.tmpdir()` scratch roots with every effect stubbed (no session, no
// port, no network, no git process — the one git read is injected), and the ledger beneath the scratch
// checkout is the whole input. Nothing here writes inside the tree.
//
// The gap these cases pin is not hypothetical: fixer dispatch is keyed on a fix REQUEST, so ledger entries
// that carried ZERO open requests could never be dispatched at all.
//
// The two project directories the fixture lays out are DERIVED from the layout table, never spelled: a
// literal project-directory name in a test fails `tools/layout-literal-lint.js`, because the OSS export
// moves them under `packages/*`. Which projects they are does not matter — the fixture needs two DISTINCT
// directories one level below the root, which is exactly the discovery bound.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixSessions = require('../lib/landing-fix-sessions');
const fixLanded = require('../lib/landing/fix-landed');
const reconcile = require('../lib/landing/quarantine-reconcile');
const { projectDirs } = require('../../../tools/lib-repo-layout');
// The fence cases below run REAL git over throwaway scratch repos. The spawn lives in the shared
// helper (`tests/helpers/git-repo-fixture.js`, whose own header documents this rule), never here:
// `tools/classify-test-tier.js` reads a spawn call in a `tests/**.test.js` file as an
// integration/e2e placement signal, and `tools/tier-placement-lint.js` fails the unit tier for it.
const { gitIn } = require('./helpers/git-repo-fixture');
// A whole-file pass receipt is
// LOCAL EVIDENCE and never a tracked repo file -- it rides the RELEASE COMMIT MESSAGE as a
// `Whole-File-Pass-Receipt:` trailer (read by the commit-msg/range halves) and its producer STORE copy
// (`<landing root>/receipt-producer/store/<flat>.<layout>.json`) is what the queue SWEEP reads. The
// module's own `receiptPath`/`receiptTrailerLine` spell both, so this file never hand-rolls a path.
const wholeFilePassReceipt = require('../../../tools/whole-file-pass-receipt');

// A green receipt DOCUMENT for `file`, tested at `sha` (an ancestor of the release commit whose tree
// never touches `file`, so the receipt is not stale). Module-level so both the release-fence block and
// the SWEEP block below speak the same artifact.
function passReceiptDoc(file, sha, layout = 'tools') {
  return {
    schema: 'whole-file-pass-receipt/v1', file, layout, sha, testBlob: '', scope: 'file',
    runs: 3, passed: 3, failed: 0, at: '2026-12-01T00:00:00.000Z', producer: 'test-fixture',
  };
}

// The `Whole-File-Pass-Receipt:` TRAILER LINE for `file` -- carried in a release commit MESSAGE.
function passReceiptTrailer(file, sha, layout = 'tools') {
  return wholeFilePassReceipt.receiptTrailerLine(passReceiptDoc(file, sha, layout));
}

// Write the producer STORE copy the SWEEP reads (`<root>/receipt-producer/store/<flat>.<layout>.json`).
function writeToolsReceipt(root, file, sha, layout = 'tools') {
  const rel = wholeFilePassReceipt.receiptPath(file, layout);
  const abs = path.join(root, 'receipt-producer', 'store', rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(passReceiptDoc(file, sha, layout), null, 2)}\n`);
  return rel;
}

const DAY = '2026-11-19';
const NEXT_DAY = '2026-11-20';
const NOW = Date.parse(`${DAY}T12:00:00Z`);
// The fix deadline (`LAND_QUARANTINE_FIX_HOURS` after the entry's REAL quarantine instant, 4 h by default) gives the
// fixture a second clock, so the default entry is "just created": one hour before NOW, i.e. its fix deadline
// is 15:00Z — comfortably INSIDE the horizon. The dispatch cases below are about DISPATCH and must not double
// as escalation cases; the escalation cases ask for a date-only `created` explicitly.
//
// The ledger `created` is a DATE, whose own instant is MIDNIGHT — EARLIER than the real
// quarantine instant — so it never anchors the deadline on its own: with no matching fix request the deadline
// falls at the END of that day (`created + 24 h`) + hours. `OVERDUE_CREATED` is therefore YESTERDAY: its
// end-of-day anchor puts the deadline at `${DAY}T04:00:00Z`, the same instant the earlier rule produced.
const CREATED_RECENT = `${DAY}T11:00:00Z`;
const OVERDUE_CREATED = '2026-11-18';
const LEDGER_FILE = path.posix.join('tests', 'quarantine.json');
const CASE = 'a case nobody ever dispatched';
const PRIMARY_FILE = 'tests/hand-written.test.js';
// Two distinct project directories of THIS checkout, in layout order.
const PROJECT_DIRS = Object.values(projectDirs());
const PRIMARY = PROJECT_DIRS[0];
const SECONDARY = PROJECT_DIRS[1];
const PRIMARY_REPO_FILE = path.posix.join(PRIMARY, PRIMARY_FILE);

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

/** A scratch landing world: `<repo>` is the checkout (and the injected "git common dir"), `<repo>/landing`
 *  the landing root the fix requests live in. */
function world() {
  const repo = mkTmp('ctm-quarantine-dispatch-');
  return { repo, root: path.join(repo, 'landing') };
}

/** The injected git runner: `resolveCommonDir` answers the scratch repo, so the suite spawns no git.
 *
 *  `git show <rev>:<path>` (the tick's at-TIP ledger read, `fixLanded.quarantineReaderAtTarget`) is served
 *  from the working tree — a scratch checkout has no git history. A fixture that wants a row to be LIVE in
 *  the working tree but GONE at the tip writes the tip's copy under `<repo>/.tip/<path>` (the overlay is
 *  read first), which is exactly the STALE worktree the bug is about. A path in neither is a throw, which
 *  `gitShowAt` reads as "no ledger there" (never proof of a release). */
function fakeGit(repo, { tipDir = path.join(repo, '.tip') } = {}) {
  const calls = [];
  const runGit = async (args, options) => {
    calls.push({ args, cwd: options && options.cwd });
    const spec = String(args[args.length - 1] || '');
    if (args.includes('show') && spec.includes(':')) {
      const rel = spec.slice(spec.indexOf(':') + 1);
      for (const dir of [tipDir, repo]) {
        const file = path.join(dir, rel);
        if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
      }
      throw new Error(`fatal: path '${rel}' does not exist in '${spec}'`);
    }
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      throw new Error(`fatal: '${String(args[args.length - 1] || '')}' is not a valid ref`);
    }
    return repo;
  };
  return { runGit, calls };
}

/** Recording stubs for every effect the tick reads — no session is ever created for real. */
function effectsFor(calls) {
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
    sessionAlive: () => false,
    sessionIdle: () => false,
    sessionSpend: async () => ({ calls: 0, costMicros: 0 }),
    closeSession: async (id) => { calls.push({ effect: 'closeSession', id }); },
  };
}

function createdSessions(calls) {
  return calls.filter((call) => call.effect === 'createSession');
}

function tickFor(repo, calls, notifier = null) {
  return fixSessions.createFixSessionTick({
    repoRoot: repo, effects: effectsFor(calls), runGit: fakeGit(repo).runGit, now: () => NOW, notifier,
  });
}

/** One hand-written ledger entry, schema-complete (`tools/quarantine-lib.js#REQUIRED_FIELDS`). */
function entry({
  file = PRIMARY_FILE, test = CASE, owner = 'example-program', expires = '2099-12-31', created = CREATED_RECENT, dueAt = null,
} = {}) {
  // An entry MAY carry its own fix deadline (`dueAt`), which wins over the derived one (`deadlineMsFor`).
  // `.deflake` paths are local evidence and never
  // tracked, so a schema-valid `evidence` names the settled proof by content hash.
  return { file, test, evidence: 'deflake sha256:0123456789abcdef 10/10 pass', owner, created, expires, ...(dueAt ? { dueAt } : {}) };
}

/** The queue's notifier with its push recorded — the seam the escalation must reach. */
function notifierFor(pushed) {
  return fixSessions.createCodeRedNotifier({
    notifyCodeRed: (event) => pushed.push(event),
    notifyDesktop: () => {},
    log: { warn() {}, log() {} },
  });
}

/** The escalation record's id for one entry — the store's own recipe, asked for the way the tick asks. */
function overdueIdFor(file = PRIMARY_REPO_FILE, test = CASE) {
  return reconcile.overdueRequestId({ repoFile: file, test });
}

/** Write one ledger into the scratch checkout: `<repo>/<projectDir>/tests/quarantine.json`. */
function writeLedger(repo, projectDir, entries) {
  const file = path.join(repo, projectDir, LEDGER_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ entries }, null, 2)}\n`);
  return file;
}

function readRequests(root) {
  return fixRequest.readFixRequests(root);
}

function unit(file, cases = [CASE]) {
  return { kind: 'test', identityKey: `test\u0000\u0000${file}`, phase: '', file, cases, paths: [file] };
}

// --- One tick, one request, one fixer, owner carried --------------------------------------------------

describe('a hand-written ledger entry has a fixer after ONE tick', () => {
  test('the request names the repo-relative identity, carries owner+expires, and is dispatched the same pass', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry()]);
    const calls = [];
    const tick = tickFor(repo, calls);

    const acted = await tick.tick();

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'exactly one fix request for the one ledger entry');
    const request = requests[0];
    assert.strictEqual(request.kind, 'quarantine_fix', 'the kind the dispatcher already understands');
    // The ledger says `tests/hand-written.test.js` (project-relative); the request must name the
    // CHECKOUT-relative file every other identity in the queue uses.
    assert.strictEqual(request.units.length, 1);
    assert.strictEqual(request.units[0].file, PRIMARY_REPO_FILE);
    assert.deepStrictEqual(request.units[0].cases, [CASE]);
    assert.deepStrictEqual(request.units[0].paths, [PRIMARY_REPO_FILE]);
    // The entry's owner and its deadline ride the request (in `evidence`, the one free field).
    assert.strictEqual(request.evidence.source, 'quarantine-ledger');
    assert.strictEqual(request.evidence.owner, 'example-program');
    assert.strictEqual(request.evidence.expires, '2099-12-31');
    assert.strictEqual(request.evidence.file, PRIMARY_REPO_FILE);
    assert.strictEqual(request.evidence.ledger, path.posix.join(PRIMARY, LEDGER_FILE));
    assert.strictEqual(request.closed, undefined, 'the request is OPEN');
    // The SAME pass planned it — one session, stamped, and `acted` names it.
    assert.strictEqual(createdSessions(calls).length, 1, 'the reconciler dispatches on the pass that wrote it');
    assert.strictEqual(createdSessions(calls)[0].args.title, 'red-fixer: 1 request(s)');
    assert.deepStrictEqual(acted, [request.id]);
    const stamped = (await readRequests(root)).find((record) => record.id === request.id);
    assert.strictEqual(stamped.fixer.sessionId, 'fixer-1', 'the tick stamps the request — the only single-flight mechanism');
  });

  test('a second tick writes NO duplicate and starts no second session per pass', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry()]);
    const calls = [];
    const tick = tickFor(repo, calls);
    await tick.tick();
    const id = (await readRequests(root))[0].id;

    // The fixer from pass 1 is gone (the stub never reports it alive), so pass 2 settles that attempt and
    // pass 3 re-plans — the request itself must NOT be rewritten by the reconciler.
    await tick.tick();
    await tick.tick();
    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'still exactly one request file');
    assert.strictEqual(requests[0].id, id, 'the id is unchanged — the reconciler wrote nothing new');
    assert.strictEqual(createdSessions(calls).length, 2, 'one session per attempt, never two in one pass');
  });
});

// --- An EXPIRED entry is skipped ----------------------------------------------------------------------

describe('an expired entry is skipped', () => {
  test('the active entry is dispatched and the expired one is not', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [
      entry({ file: 'tests/expired.test.js', test: 'expired case', expires: '2026-11-18' }),
      entry({ file: 'tests/active.test.js', test: 'active case', expires: '2099-12-31' }),
    ]);
    const calls = [];
    await tickFor(repo, calls).tick();

    const requests = await readRequests(root);
    const files = requests.flatMap((request) => request.units.map((row) => row.file));
    assert.deepStrictEqual(files, [path.posix.join(PRIMARY, 'tests/active.test.js')], 'only the ACTIVE entry got a request');
    assert.strictEqual(createdSessions(calls).length, 1, 'one cluster, one session');
  });

  test('the reader reports the expired rows without reconciling them', async () => {
    const { repo } = world();
    writeLedger(repo, PRIMARY, [
      entry({ file: 'tests/expired.test.js', test: 'expired case', expires: '2026-11-18' }),
    ]);
    const read = await reconcile.readActiveQuarantineEntries(repo, { now: new Date(NOW) });
    assert.deepStrictEqual(read.entries, []);
    assert.strictEqual(read.expired.length, 1);
    assert.strictEqual(read.expired[0].test, 'expired case');
  });
});

// --- one session per repository, however many ledgers and entries ------------------------------------

describe('single-flight — many ledgers, many entries, ONE fixer', () => {
  test('the root ledger and every project ledger are reconciled into one cluster', async () => {
    const { repo, root } = world();
    assert.ok(PRIMARY && SECONDARY && PRIMARY !== SECONDARY, 'the layout table gives this fixture two project directories');
    writeLedger(repo, '', [entry({ file: 'tests/root-ledger.test.js', test: 'root case', owner: 'example-program' })]);
    writeLedger(repo, PRIMARY, [entry({ file: 'tests/a.test.js', test: 'case a' }), entry({ file: 'tests/b.test.js', test: 'case b' })]);
    writeLedger(repo, SECONDARY, [entry({ file: 'tests/c.test.js', test: 'case c' })]);
    const calls = [];
    await tickFor(repo, calls).tick();

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 4, 'one request per DISTINCT identity');
    assert.deepStrictEqual(
      requests.map((request) => request.units[0].file).sort(),
      [
        path.posix.join(PRIMARY, 'tests/a.test.js'),
        path.posix.join(PRIMARY, 'tests/b.test.js'),
        path.posix.join(SECONDARY, 'tests/c.test.js'),
        'tests/root-ledger.test.js',
      ].sort(),
    );
    assert.strictEqual(createdSessions(calls).length, 1, 'ONE session for the whole cluster');
    for (const request of requests) assert.strictEqual(request.evidence.owner, 'example-program');
  });

  test('an identity an OPEN request already names is not written again', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry()]);
    // The automatic path (`never-block-settle.js`) already opened a request naming this file+case.
    const opened = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [unit(PRIMARY_REPO_FILE, [CASE])], evidence: null,
    });
    assert.strictEqual(opened.created, true);
    const calls = [];
    await tickFor(repo, calls).tick();

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'no second request for an identity already covered');
    assert.strictEqual(requests[0].id, opened.id);
    // ...and the reconciler's OWN verdict, so this case cannot pass by writing nothing at all.
    const direct = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });
    assert.strictEqual(direct.covered, 1, 'the identity was recognised as covered');
    assert.deepStrictEqual(direct.written, [], 'nothing was written for a covered identity');
  });
});

// --- the reconciler never fights a settlement, and never swallows a refusal --------------------------

describe('the pure coverage rule and its refusals', () => {
  const identity = { repoFile: PRIMARY_REPO_FILE, test: CASE };

  test('requestCoversIdentity: open + same file (any phase, any cases)', () => {
    const base = { kind: 'quarantine_fix', units: [unit(PRIMARY_REPO_FILE, [CASE])], closed: undefined };
    assert.strictEqual(reconcile.requestCoversIdentity(base, identity), true);
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, units: [unit(PRIMARY_REPO_FILE, [])] }, identity), true, 'a whole-file unit covers every case');
    // A fix request is a request for a FILE, so a unit naming a DIFFERENT case of the same file still
    // covers — the earlier case-level miss wrote a SECOND open request for one file (a ledger row spelled
    // `test: "(file)"` was not covered by an open request whose unit named one case of that file).
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, units: [unit(PRIMARY_REPO_FILE, ['another case'])] }, identity), true, 'any case of the same file is covered — a fix request is per file');
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, units: [unit(PRIMARY_REPO_FILE, ['case one', 'case two'])] }, identity), true, 'a multi-case unit for the same file covers too');
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, units: [unit(PRIMARY_REPO_FILE, [CASE])], escalated: { reason: 'overdue' } }, identity), true, 'an overdue stamp is NOT terminal for spawning, so the request still covers (and is still dispatched for)');
    // A DESTINATION identity is named by the export-layout PHASE, not by a case, so a plain (phase-less)
    // unit for the same tools file does NOT cover it.
    assert.strictEqual(reconcile.requestCoversIdentity(base, { ...identity, dest: 'public/js/x.js' }), false, 'a phase-less unit never covers a destination identity');
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, units: [unit('tests/other.test.js', [CASE])] }, identity), false);
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, closed: { reason: 'fixed' } }, identity), false, 'a settlement is not a fixer');
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, escalated: { reason: 'attempts' } }, identity), false, 'an escalation is terminal');
    // The stamp is read through `fix-request.js#isTerminalEscalation`, not a bare truthiness — a
    // legacy `daily_cap` parking stamp is NOT terminal, so that request still covers (and is dispatched for)
    // its identity; the reconciler writes no duplicate for it.
    assert.strictEqual(reconcile.requestCoversIdentity({ ...base, escalated: { reason: 'daily_cap' } }, identity), true,
      'a legacy daily_cap stamp is not terminal, so the request is still a fixer for this identity');
  });

  test('a CLOSED request with the reconciler own id is reported, never silently overwritten', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry()]);
    // Exactly the record the reconciler would write, already closed (a fixer finished and `land` closed it).
    const units = [reconcile.unitForIdentity({ repoFile: PRIMARY_REPO_FILE, test: CASE })];
    const id = fixRequest.requestId(reconcile.REQUEST_KIND, units);
    fs.mkdirSync(path.join(root, 'fix-requests'), { recursive: true });
    const closed = { reason: 'fixed', by: 'red-fixer', at: `${DAY}T10:00:00.000Z` };
    fs.writeFileSync(path.join(root, 'fix-requests', `${id}.json`), `${JSON.stringify({
      contract: 'fix-request/1', id, kind: 'quarantine_fix', units, closed,
    })}\n`);

    const result = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });

    assert.deepStrictEqual(result.written, []);
    assert.strictEqual(result.blocked.length, 1);
    assert.strictEqual(result.blocked[0].reason, 'closed');
    const record = JSON.parse(fs.readFileSync(path.join(root, 'fix-requests', `${id}.json`), 'utf8'));
    assert.deepStrictEqual(record.closed, closed, 'the close stands');
    assert.strictEqual(record.history, undefined, 'nothing was rewritten (no recurrence reopen)');
  });

  test('a malformed ledger is REPORTed and its sibling ledger is still reconciled', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [{ file: 'tests/nope.test.js', test: 'x' }]); // no owner/evidence
    writeLedger(repo, SECONDARY, [entry({ file: 'tests/c.test.js', test: 'second project case' })]);
    const result = await reconcile.reconcileQuarantineRequests(root, [], {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });

    assert.strictEqual(result.errors.length, 1, 'the malformed ledger names itself');
    assert.deepStrictEqual(result.written.map((row) => row.identity), [`${path.posix.join(SECONDARY, 'tests/c.test.js')} :: second project case`]);
    assert.strictEqual((await readRequests(root)).length, 1);
  });

  test('a missing ledger writes nothing (an empty directory is not an error)', async () => {
    const { repo, root } = world();
    const result = await reconcile.reconcileQuarantineRequests(root, [], {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });
    assert.deepStrictEqual(result.written, []);
    assert.deepStrictEqual(result.errors, []);
    assert.deepStrictEqual(await readRequests(root), []);
  });
});

// --- The DEADLINE, and the escalation it owes ----------------------------------------------------------

describe('the deadline rule itself', () => {
  test('deadlineMsFor: a declared dueAt wins, else the anchored instant + hours, else there is no clock', () => {
    assert.strictEqual(reconcile.deadlineMsFor({ created: DAY }), Date.parse(`${NEXT_DAY}T04:00:00Z`), 'a date-only `created` anchors at END of day');
    assert.strictEqual(reconcile.deadlineMsFor({ created: DAY }, { hours: 1 }), Date.parse(`${NEXT_DAY}T01:00:00Z`), 'the flag moves it');
    assert.strictEqual(
      reconcile.deadlineMsFor({ created: DAY, dueAt: `${DAY}T09:30:00Z` }),
      Date.parse(`${DAY}T09:30:00Z`),
      'an entry that names its own deadline is taken at its word (`dueAt`)',
    );
    assert.strictEqual(
      reconcile.deadlineMsFor({ created: `${DAY}T11:00:00Z` }),
      Date.parse(`${DAY}T15:00:00Z`),
      'a `created` that carries a time keeps created + hours, unchanged by the end-of-day anchor',
    );
    assert.strictEqual(reconcile.deadlineMsFor({ created: 'not a date' }), null, 'an unreadable clock is NOT epoch (or every malformed entry escalates for ever)');
    assert.strictEqual(reconcile.deadlineMsFor({}), null);
    assert.strictEqual(reconcile.deadlineMsFor(null), null);
  });

  // A date-only `created` yields 00:00Z, so `created + hours` fell at 04:00Z — every entry
  // quarantined after 04:00Z was overdue the instant it existed, firing the
  // overdue push about one-minute-old entries. The preferred anchor is the entry's REAL quarantine instant,
  // recovered from the fix request that names its file (`quarantineAnchorMs`).
  test('a date-only `created` anchors on the real quarantine instant, never on midnight', () => {
    const quarantined = Date.parse(`${DAY}T21:12:10.894Z`); // the auto-quarantine request's `createdAt`
    assert.strictEqual(
      reconcile.deadlineMsFor({ created: DAY }, { anchorMs: quarantined }),
      Date.parse(`${NEXT_DAY}T01:12:10.894Z`),
      'deadline = the real instant + 4 h — NOT 04:00Z the same day',
    );
    const at2130 = reconcile.overdueStateFor({ created: DAY }, { nowMs: Date.parse(`${DAY}T21:13:00Z`), anchorMs: quarantined });
    assert.strictEqual(at2130.overdue, false, 'a one-minute-old entry is not overdue');
    assert.strictEqual(at2130.overdueMs, 0);
    assert.strictEqual(
      reconcile.deadlineMsFor({ created: DAY }, { anchorMs: Number.NaN }),
      Date.parse(`${NEXT_DAY}T04:00:00Z`),
      'an unreadable anchor falls back to END of day — never EARLIER than the real instant',
    );
    assert.strictEqual(
      reconcile.deadlineMsFor({ created: `${DAY}T21:12:10.894Z` }, { anchorMs: Date.parse(`${DAY}T23:00:00Z`) }),
      Date.parse(`${NEXT_DAY}T01:12:10.894Z`),
      'a timestamped `created` keeps created + hours (the anchor is ignored)',
    );
  });

  test('quarantineAnchorMs recovers the earliest non-`overdue` request that names the file', () => {
    const units = (file) => [{ kind: 'test', file, cases: [] }];
    const requests = [
      { kind: 'quarantine_fix', reason: 'overdue', createdAt: `${DAY}T21:13:33.174Z`, units: units(PRIMARY_REPO_FILE) },
      { kind: 'quarantine_fix', reason: null, createdAt: `${DAY}T21:12:10.894Z`, units: units(PRIMARY_REPO_FILE) },
      { kind: 'quarantine_fix', reason: 'quarantine_ledger', createdAt: `${DAY}T21:12:40.000Z`, units: units(PRIMARY_REPO_FILE) },
      { kind: 'quarantine_fix', reason: null, createdAt: `${DAY}T20:00:00.000Z`, units: units('tests/other.test.js') },
      { kind: 'quarantine_fix', reason: null, createdAt: '2026-11-17T09:00:00.000Z', units: units(PRIMARY_REPO_FILE) },
    ];
    assert.strictEqual(
      reconcile.quarantineAnchorMs({ repoFile: PRIMARY_REPO_FILE, created: DAY }, requests),
      Date.parse(`${DAY}T21:12:10.894Z`),
      'the earliest naming request on/after the created date — never a before-the-date one, nor the overdue alarm',
    );
    assert.strictEqual(reconcile.quarantineAnchorMs({ repoFile: PRIMARY_REPO_FILE, created: DAY }, []), null, 'no naming request ⇒ no anchor');
    assert.strictEqual(reconcile.quarantineAnchorMs({ repoFile: PRIMARY_REPO_FILE, created: DAY }, null), null);
  });

  test('the reconciler anchors a date-only entry on the fix request that names its file', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: DAY })]);
    const anchor = {
      id: 'a'.repeat(16), kind: 'quarantine_fix', reason: null, createdAt: `${DAY}T21:12:10.894Z`,
      units: [reconcile.unitForIdentity({ repoFile: PRIMARY_REPO_FILE, test: CASE })],
    };
    const logger = { warn() {}, log() {} };
    const fresh = await reconcile.reconcileQuarantineRequests(root, [anchor], {
      repoRoot: repo, now: new Date(Date.parse(`${DAY}T21:13:00Z`)), logger,
    });
    assert.deepStrictEqual(fresh.overdue, [], 'a one-minute-old entry is not overdue (deadline 01:12Z next day)');
    assert.deepStrictEqual(fresh.escalations, []);
    const late = await reconcile.reconcileQuarantineRequests(root, [anchor], {
      repoRoot: repo, now: new Date(Date.parse(`${NEXT_DAY}T02:00:00Z`)), logger,
    });
    assert.strictEqual(late.overdue.length, 1, 'past the anchored deadline it is overdue');
    assert.strictEqual(late.escalations.length, 1);
    assert.strictEqual(late.escalations[0].dueAt, `${NEXT_DAY}T01:12:10.894Z`, 'the escalation carries the ANCHORED instant, not 04:00Z the same day');
  });

  test('overdueStateFor: overdue at nowMs >= the deadline, and it reports how long', () => {
    const due = Date.parse(`${NEXT_DAY}T04:00:00Z`); // date-only `created`, no anchor ⇒ END of day + 4 h
    assert.strictEqual(reconcile.overdueStateFor({ created: DAY }, { nowMs: due - 1 }).overdue, false, 'one ms early is not overdue');
    assert.strictEqual(reconcile.overdueStateFor({ created: DAY }, { nowMs: due }).overdue, true, 'the deadline instant itself is');
    const late = reconcile.overdueStateFor({ created: DAY }, { nowMs: Date.parse(`${NEXT_DAY}T12:00:00Z`) });
    assert.strictEqual(late.overdue, true);
    assert.strictEqual(late.overdueMs, 8 * 3600000, '8 h overdue');
    assert.deepStrictEqual(reconcile.overdueStateFor({ created: '' }, { nowMs: NOW }), { overdue: false, dueAtMs: null, overdueMs: 0 });
  });
});

describe('an entry past its fix deadline escalates itself, with no person', () => {
  test('one tick records ONE escalation and delivers it through the notification seam', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]); // End of 11-18 ⇒ deadline 11-19T04:00Z, NOW 12:00Z
    const calls = [];
    const pushed = [];
    await tickFor(repo, calls, notifierFor(pushed)).tick();

    const requests = await readRequests(root);
    // ONE open request for the file. With no other open request naming it, the alarm itself IS that
    // request — the old code wrote the alarm AND a `quarantine-ledger` dispatch request, two open requests
    // for one file (two fixers for one red).
    assert.strictEqual(requests.length, 1, 'ONE open request for the file — the ESCALATION record, and never a second');
    const escalationId = overdueIdFor();
    const escalation = requests[0];
    assert.strictEqual(escalation.id, escalationId, 'it sits at the store content-addressed id the entry mints');
    assert.strictEqual(escalation.kind, 'quarantine_fix', 'no new kind: the store’s own, so no reader learns a shape');
    assert.strictEqual(escalation.reason, 'overdue');
    assert.strictEqual(escalation.units.length, 1);
    assert.strictEqual(escalation.units[0].phase, 'overdue', 'its own phase — it can never collide with a ledger request');
    assert.strictEqual(escalation.units[0].file, PRIMARY_REPO_FILE);
    assert.strictEqual(escalation.escalated.reason, 'overdue', 'the deadline alarm, on the file’s own request');
    assert.strictEqual(escalation.evidence.source, 'quarantine-overdue');
    assert.strictEqual(escalation.evidence.owner, 'example-program', 'the owner is carried');
    assert.strictEqual(escalation.evidence.test, CASE);
    assert.strictEqual(escalation.evidence.dueAt, `${DAY}T04:00:00.000Z`, 'the deadline it missed, on the record');
    assert.strictEqual(escalation.evidence.overdueMs, Number(NOW) - Date.parse(`${DAY}T04:00:00Z`));
    assert.strictEqual(escalation.closed, undefined, 'the deadline is NOT an expiry');

    // The entry keeps its ONE open request, and that request is still a fixer — an `overdue`
    // stamp is NOT terminal for spawning ("you always fix the failures in parallel"), so the pass plans and
    // spawns for it exactly as it would for a `quarantine-ledger` request.
    assert.strictEqual(fixRequest.isTerminalEscalation(escalation), false, 'the alarm is not terminal: it is still dispatched for');
    assert.strictEqual(fixRequest.failedAttempts(escalation), 0, 'and it is not a failed attempt');
    assert.strictEqual(createdSessions(calls).length, 1, 'the file’s one request gets ONE fixer');
    assert.strictEqual(createdSessions(calls)[0].args.title, 'red-fixer: 1 request(s)');
    assert.strictEqual((await readRequests(root))[0].fixer.sessionId, 'fixer-1', 'and the request is stamped by that session');

    // It reached the seam once, on its own stateKey, naming the entry.
    assert.strictEqual(pushed.length, 1, 'exactly one push — nothing else is code_red here');
    assert.strictEqual(pushed[0].id, reconcile.OVERDUE_STATE_KEY, 'its OWN stateKey');
    assert.match(pushed[0].privatePreview, /^QUARANTINE OVERDUE: 1 entry\/entries past the fix deadline/);
    assert.ok(pushed[0].privatePreview.includes(CASE), 'the owner-facing line names the entry');
  });

  test('a second and third tick re-escalate nothing and re-push nothing', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]);
    const calls = [];
    const pushed = [];
    const tick = tickFor(repo, calls, notifierFor(pushed));
    await tick.tick();
    await tick.tick();
    await tick.tick();

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'still exactly ONE file — the file’s one open request was written once');
    assert.strictEqual(requests.filter((record) => record.escalated && record.escalated.reason === 'overdue').length, 1);
    assert.strictEqual(
      pushed.filter((event) => event.id === reconcile.OVERDUE_STATE_KEY).length, 1,
      'the escalation reached the owner exactly once',
    );
  });

  // An overdue alarm is never silenced by an earlier close. The escalation
  // record is content-addressed with NO verifierTip, so the store's recurrence path (a DIFFERENT
  // tip reopens a CLOSED record) never fired for it: once the alarm was CLOSED — a claim, `released`, a
  // mistaken close — every later tick found the closed record, got `created:false` and wrote nothing,
  // while the entry was still (or again) quarantined and overdue. Records were
  // closed `fixed` while their entries were still in `tests/quarantine.json`.
  test('an alarm CLOSED while the entry is still overdue re-fires on the next pass', async () => {
    const { repo, root } = world();
    // The entry names its OWN deadline (`dueAt`), so it is overdue on EVERY pass regardless of how the
    // derived deadline anchors — this case is about the alarm re-firing, not about the derivation.
    writeLedger(repo, PRIMARY, [entry({ created: DAY, dueAt: `${DAY}T04:00:00Z` })]);
    const firstPushed = [];
    await tickFor(repo, [], notifierFor(firstPushed)).tick();
    const escalationId = overdueIdFor();
    assert.strictEqual(firstPushed.filter((event) => event.id === reconcile.OVERDUE_STATE_KEY).length, 1, 'the first alarm fired');

    // Close the alarm with the store's OWN closer and a non-claiming reason (the shape a release/withdrawal
    // close writes): nothing about the entry changes, so it is still active and still overdue.
    const closed = await fixRequest.closeFixRequest(root, escalationId, { reason: 'released', by: 'test' });
    assert.strictEqual(closed.code, 'closed', 'the alarm record is CLOSED on disk');
    assert.ok((await readRequests(root)).find((record) => record.id === escalationId).closed);

    // The next TICK: the entry is still overdue, so the alarm must fire again — on disk AND at the seam.
    const pushed = [];
    await tickFor(repo, [], notifierFor(pushed)).tick();

    const reopened = (await readRequests(root)).find((record) => record.id === escalationId);
    assert.strictEqual(reopened.closed, undefined, 'the alarm is OPEN again — an earlier close never silences it');
    assert.strictEqual(reopened.escalated.reason, 'overdue', 'and it is stamped overdue again');
    assert.strictEqual(reopened.history.length, 1, 'the old close survives in history[]');
    assert.strictEqual(reopened.history[0].closed.reason, 'released');
    assert.strictEqual(
      pushed.filter((event) => event.id === reconcile.OVERDUE_STATE_KEY).length, 1,
      'and the owner is told again — the alarm is not muted by the earlier close',
    );

    // ...and the pass reports it as a NEW escalation (`result.escalations`), so the caller logs/pushes it.
    const closedAgain = await fixRequest.closeFixRequest(root, escalationId, { reason: 'released', by: 'test' });
    assert.strictEqual(closedAgain.code, 'closed');
    const direct = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });
    assert.strictEqual(direct.escalations.length, 1, 'reported like a first-time escalation');
    assert.strictEqual(direct.escalations[0].id, escalationId);
  });

  test('the pass right after the reopen writes nothing new (idempotent)', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: DAY, dueAt: `${DAY}T04:00:00Z` })]);
    await tickFor(repo, []).tick();
    const escalationId = overdueIdFor();
    await fixRequest.closeFixRequest(root, escalationId, { reason: 'released', by: 'test' });
    await tickFor(repo, []).tick(); // the reopen pass

    const openedAt = (await readRequests(root)).find((record) => record.id === escalationId).escalated.at;
    const direct = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });
    assert.deepStrictEqual(direct.escalations, [], 'an OPEN alarm record is never rewritten');
    const again = (await readRequests(root)).find((record) => record.id === escalationId);
    assert.strictEqual(again.closed, undefined, 'the record is OPEN');
    assert.ok(Array.isArray(again.history) && again.history.length === 1, 'still exactly one historical close');
    assert.strictEqual(again.escalated.at, openedAt, 'the stamp is the FIRST one, not a fresh restamp');
    // An OPEN alarm record is not rewritten either — already pinned by the re-escalation case above
    // ("a second and third tick re-escalate nothing and re-push nothing").
  });

  // ONE open request per FILE, and the deadline rides it. The reconciler used to write
  // a SECOND open request for a file that already had one — a case-level coverage miss on the dispatch side
  // (a ledger row spelled `(file)` was not covered by a request whose unit named one case of that file) and
  // a separate alarm record on the overdue side.
  test('an open request naming ONE case of a file covers the file’s whole-file row', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ test: '(file)' })]);
    // The automatic path (`never-block-settle.js`) opened a request naming ONE case of the same file.
    const opened = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [unit(PRIMARY_REPO_FILE, ['case X'])], evidence: null,
    });
    assert.strictEqual(opened.created, true);

    const result = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'no second open request for a file that already has one');
    assert.strictEqual(requests[0].id, opened.id);
    assert.strictEqual(result.covered, 1, 'the whole-file row is COVERED by the case-level request');
    assert.deepStrictEqual(result.written, [], 'and nothing was written for it');
  });

  test('an overdue row rides the open dispatch request for its file — no second alarm record', async () => {
    const { repo, root } = world();
    // The entry names its OWN deadline, so it is overdue whatever the anchor says.
    writeLedger(repo, PRIMARY, [entry({ created: DAY, dueAt: `${DAY}T04:00:00Z` })]);
    const opened = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [unit(PRIMARY_REPO_FILE, [CASE])], evidence: null,
    });
    const quiet = { warn() {}, log() {} };

    const first = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: quiet,
    });

    assert.deepStrictEqual(first.overdue.length, 1, 'the row IS overdue');
    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'no alarm record file — the deadline rides the request that exists');
    assert.strictEqual(requests[0].id, opened.id);
    const stamped = requests[0];
    assert.strictEqual(stamped.escalated.reason, 'overdue', 'the open request carries the alarm');
    assert.strictEqual(fixRequest.isTerminalEscalation(stamped), false, 'and an `overdue` stamp is NOT terminal for spawning');
    assert.strictEqual(first.escalations.length, 1, 'the owner push still fires once');
    assert.strictEqual(first.escalations[0].id, opened.id, 'naming the covering request, not a fresh alarm');

    // ...and a second pass adds nothing (idempotent): one escalation row, one stamp instant.
    const second = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: quiet,
    });
    assert.deepStrictEqual(second.escalations, [], 'an already-stamped request is not stamped again');
    assert.strictEqual((await readRequests(root)).length, 1, 'and no alarm record appeared on the second pass');
    assert.strictEqual((await readRequests(root))[0].escalated.at, stamped.escalated.at, 'the stamp is the FIRST one');
  });

  test('a CLOSED alarm with another open request for the file stays closed', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: DAY, dueAt: `${DAY}T04:00:00Z` })]);
    const quiet = { warn() {}, log() {} };
    // The row's OWN alarm is written (one pass, no other open request for the file) and then CLOSED — a
    // claim, a `released`, a mistaken close…
    await reconcile.reconcileQuarantineRequests(root, [], { repoRoot: repo, now: new Date(NOW), logger: quiet });
    const alarmId = overdueIdFor();
    const closed = await fixRequest.closeFixRequest(root, alarmId, { reason: 'released', by: 'test' });
    assert.strictEqual(closed.code, 'closed');
    // …and the AUTOMATIC path opens its own request for the same file.
    const opened = fixRequest.writeFixRequest(root, {
      kind: 'quarantine_fix', units: [unit(PRIMARY_REPO_FILE, [CASE])], evidence: null,
    });
    assert.strictEqual(opened.created, true);

    const result = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: quiet,
    });

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 2, 'the closed alarm and the open request — nothing new was written');
    const alarm = requests.find((record) => record.id === alarmId);
    assert.ok(alarm.closed, 'the alarm stays CLOSED: reopening it beside another open request is the second open request');
    const open = requests.filter((record) => !record.closed);
    assert.strictEqual(open.length, 1, 'exactly ONE open request for the file');
    assert.strictEqual(open[0].id, opened.id, 'the request that already existed — not the alarm');
    assert.strictEqual(open[0].escalated.reason, 'overdue', 'the open request takes the deadline stamp');
    assert.strictEqual(result.escalations.length, 1, 'and the owner push fires once, from that request');
    assert.strictEqual(result.escalations[0].id, opened.id);
    assert.deepStrictEqual(result.written, [], 'and no third request was written');
  });

  test('an entry comfortably inside its horizon is not escalated at all', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry()]); // created 11:00Z, deadline 15:00Z, NOW 12:00Z
    const calls = [];
    const pushed = [];
    await tickFor(repo, calls, notifierFor(pushed)).tick();

    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'one dispatch request and no escalation record');
    assert.strictEqual(requests[0].escalated, undefined);
    assert.deepStrictEqual(pushed, [], 'and the owner is not told about a deadline that has not passed');
    // ...and the reconciler's OWN verdict, so this case cannot pass by writing nothing at all.
    const direct = await reconcile.reconcileQuarantineRequests(root, requests, {
      repoRoot: repo, now: new Date(NOW), logger: { warn() {}, log() {} },
    });
    assert.deepStrictEqual(direct.overdue, []);
    assert.deepStrictEqual(direct.escalations, []);
  });

  test('an overdue entry still escalates while the daily cap defers the pass', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]);
    const calls = [];
    const pushed = [];
    // The cap is REACHED (`spawnsToday` 0 >= `LAND_RED_FIXER_PER_DAY` 0): the state in which the brake can
    // swallow a real red.
    const previous = process.env.LAND_RED_FIXER_PER_DAY;
    process.env.LAND_RED_FIXER_PER_DAY = '0';
    try {
      await tickFor(repo, calls, notifierFor(pushed)).tick();

      const requests = await readRequests(root);
      const escalationId = overdueIdFor();
      assert.strictEqual(createdSessions(calls).length, 0, 'at the cap nothing is spawned');
      assert.strictEqual(requests.length, 1, 'the file has ONE open request — the deadline alarm');
      const escalation = requests[0];
      assert.strictEqual(escalation.id, escalationId, 'the deadline escalation is NOT swallowed by the cap');
      assert.strictEqual(escalation.escalated.reason, 'overdue');
      // The cap no longer parks the REQUEST — it `defer`s the PASS, and the planner re-plans
      // from these same files next tick. The alarm's own `overdue` stamp is an alarm, not
      // a give-up, so the record is still a spawnable fixer. (This line used to pin
      // `escalated.reason === 'daily_cap'`, the exact write that swallowed the red: a stamped request is
      // never re-planned, so main stayed red with zero fixers for the rest of the day.)
      assert.strictEqual(fixRequest.isTerminalEscalation(escalation), false, 'so nothing about the request is terminal');
      assert.strictEqual(escalation.fixer, undefined, 'and no spawn happened, so the request of this pass is not stamped');
      assert.strictEqual(
        pushed.filter((event) => event.id === reconcile.OVERDUE_STATE_KEY).length, 1,
        'and it reaches the owner — a human-or-queue outcome, never a log line',
      );
    } finally {
      if (previous === undefined) delete process.env.LAND_RED_FIXER_PER_DAY;
      else process.env.LAND_RED_FIXER_PER_DAY = previous;
    }
  });

  test('a notifier that only implements `escalated` still receives the escalation (never silently dropped)', async () => {
    const { repo } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]);
    const calls = [];
    const seen = [];
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo,
      effects: effectsFor(calls),
      runGit: fakeGit(repo).runGit,
      now: () => NOW,
      notifier: { codeRed: async () => {}, escalated: async (requests, reason) => { seen.push({ ids: requests.map((r) => r.id), reason }); } },
    });
    await tick.tick();

    const overdue = seen.filter((call) => call.reason === reconcile.OVERDUE_REASON);
    assert.strictEqual(overdue.length, 1, 'the tick falls back to the seam it has, rather than dropping the escalation');
    assert.deepStrictEqual(overdue[0].ids, [overdueIdFor()]);
  });
});

// --- The WORKING TREE is not the authority ------------------------------------------------------------
//
// The reconciler READS the ledgers from the caller's checkout but WRITES into the shared landing root, so a
// non-dev CTM process running from a STALE worktree saw rows the LANDING TARGET released long ago: it wrote
// dispatch requests for them AND reopened their `overdue` alarms (`writeOverdueEscalation`,
// `reopenClosed: true`), fighting the release-close, which reads the ledger AT the validated fence instead.
// The tick now hands `readLive` (the same read, at the repository's LANDING TARGET branch — `.ctm.json`'s
// `landing.target`, never a hardcoded `main`; see the "target ref" describe below) and an entry the tip
// does not carry is skipped in BOTH loops; a read that proves nothing (`known:false`, or a throw) writes
// NOTHING (fail closed).

describe('a row the LANDING TIP does not carry is never dispatched or alarmed', () => {
  const quiet = { warn() {}, log() {} };
  const liveAtTip = (rows) => async () => ({ known: true, active: rows });

  test('a not-live row writes no request and no alarm, and `notLive` names it', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]); // overdue IF it were live
    const result = await reconcile.reconcileQuarantineRequests(root, [], {
      repoRoot: repo, now: new Date(NOW), logger: quiet, readLive: liveAtTip([]),
    });

    assert.deepStrictEqual(await readRequests(root), [], 'nothing was written for a row the tip released');
    assert.deepStrictEqual(result.written, []);
    assert.deepStrictEqual(result.escalations, []);
    assert.deepStrictEqual(result.overdue, [], 'skipped in the overdue loop too');
    assert.strictEqual(result.notLive.length, 1, 'the row is REPORTED as not live, never silently dropped');
    assert.strictEqual(result.notLive[0].identity, `${PRIMARY_REPO_FILE} :: ${CASE}`);
    assert.strictEqual(result.notLive[0].ledger, path.posix.join(PRIMARY, LEDGER_FILE));
  });

  test('an unverified tip read (`known:false`, or a throw) writes nothing — fail closed', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]);
    const warnings = [];
    const result = await reconcile.reconcileQuarantineRequests(root, [], {
      repoRoot: repo, now: new Date(NOW), logger: { warn: (line) => warnings.push(line), log() {} },
      readLive: async () => ({ known: false, active: [] }),
    });

    assert.deepStrictEqual(await readRequests(root), [], 'a read that proves nothing writes nothing');
    assert.deepStrictEqual(result.blocked, [{ identity: `${PRIMARY_REPO_FILE} :: ${CASE}`, reason: 'ledger_unverified' }]);
    assert.deepStrictEqual(result.escalations, []);
    assert.strictEqual(warnings.length, 1, 'ONE warn line, naming the pass');
    assert.match(warnings[0], /writing nothing this pass/);

    // A THROW is the same fact as `known:false`: the read could not be completed, so nothing is written.
    const threw = await reconcile.reconcileQuarantineRequests(root, [], {
      repoRoot: repo, now: new Date(NOW), logger: quiet,
      readLive: async () => { throw new Error('git is not answering'); },
    });
    assert.deepStrictEqual(await readRequests(root), []);
    assert.deepStrictEqual(threw.blocked, [{ identity: `${PRIMARY_REPO_FILE} :: ${CASE}`, reason: 'ledger_unverified' }]);
  });

  test('a CLOSED alarm for a not-live row is not reopened (the re-fire rule is about LIVE rows)', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]);
    // A live pass writes the alarm (and the dispatch request)...
    await reconcile.reconcileQuarantineRequests(root, [], {
      repoRoot: repo, now: new Date(NOW), logger: quiet, readLive: liveAtTip([{ repoFile: PRIMARY_REPO_FILE, test: CASE }]),
    });
    const alarmId = overdueIdFor();
    // ...the alarm is then closed (a claim, a `released`, a mistaken close)...
    const closed = await fixRequest.closeFixRequest(root, alarmId, { reason: 'released', by: 'test' });
    assert.strictEqual(closed.code, 'closed');

    // ...and the row is GONE at the tip: the next pass must not reopen it.
    const result = await reconcile.reconcileQuarantineRequests(root, await readRequests(root), {
      repoRoot: repo, now: new Date(NOW), logger: quiet, readLive: liveAtTip([]),
    });

    const after = (await readRequests(root)).find((record) => record.id === alarmId);
    assert.ok(after.closed, 'the alarm stays CLOSED — a row the tip does not carry cannot re-fire it');
    assert.deepStrictEqual(result.escalations, []);
    assert.deepStrictEqual(result.written, []);
    assert.strictEqual(result.notLive.length, 1);
  });

  test('the TICK reads the tip: a stale working-tree row gets no request and no alarm', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]);
    // The TIP's copy of the ledger: the row is gone (released on main long ago). The working tree still has it.
    const tipLedger = path.join(repo, '.tip', PRIMARY, LEDGER_FILE);
    fs.mkdirSync(path.dirname(tipLedger), { recursive: true });
    fs.writeFileSync(tipLedger, `${JSON.stringify({ entries: [] })}\n`);

    const calls = [];
    await tickFor(repo, calls).tick();

    assert.deepStrictEqual(await readRequests(root), [], 'the stale row is not dispatched and its alarm is not written');
    assert.strictEqual(createdSessions(calls).length, 0, 'and no fixer is spawned for it');
  });
});

// --- The reconcile reads the ledger at the LANDING TARGET -----------------------------------------------
//
// `readLive` used to be spelled `quarantineReaderAt(...)('refs/heads/main')` — a literal, so a repository
// whose `.ctm.json` names `landing.target: trunk` reconciled against `main`: rows the target had released
// were dispatched again (and re-alarmed), and rows it had NOT yet released were read as gone. The reader is
// now `fixLanded.quarantineReaderAtTarget`, which resolves the branch from the policy (main/master probe
// only when the policy names no target) and fails CLOSED — one warn line, `{known:false}`, write nothing —
// when it cannot learn the branch, so nothing is ever guessed onto `main`.

describe('target ref — the reconcile reads the ledger at the landing target', () => {
  const quiet = { warn() {}, log() {} };
  const gitShowSpecs = (gitCalls) => gitCalls
    .filter((call) => call.args.includes('show') && String(call.args[call.args.length - 1]).includes(':'))
    .map((call) => String(call.args[call.args.length - 1]));

  /** The tick, with the suite's own recording git runner — `tickFor` builds a `fakeGit` it discards, so
   *  the reconcile's `git show` calls are unobservable through it. */
  function tickWithGit(repo, extra = {}) {
    const calls = [];
    const git = fakeGit(repo);
    const tick = fixSessions.createFixSessionTick({
      repoRoot: repo, effects: effectsFor(calls), runGit: git.runGit, now: () => NOW, ...extra,
    });
    return { tick, calls, gitCalls: git.calls };
  }

  test('a `.ctm.json` target of `trunk` reads `refs/heads/trunk` — never `refs/heads/main`', async () => {
    const { repo, root } = world();
    fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'trunk' } })}\n`);
    writeLedger(repo, PRIMARY, [entry()]);

    const { tick, calls, gitCalls } = tickWithGit(repo);
    await tick.tick();

    const specs = gitShowSpecs(gitCalls);
    assert.ok(specs.length > 0, 'the reconcile DID read a ledger at a tip (the assertion below is not vacuous)');
    assert.ok(specs.every((spec) => spec.startsWith('refs/heads/trunk:')), `every show is at the TARGET ref, got ${JSON.stringify(specs)}`);
    assert.ok(
      !gitCalls.some((call) => call.args.some((arg) => String(arg).includes('refs/heads/main'))),
      `no call may name refs/heads/main, got ${JSON.stringify(gitCalls.map((call) => call.args))}`,
    );
    // ...and the read was HONOURED: the row is live at the target, so it is dispatched on this very pass.
    const requests = await readRequests(root);
    assert.strictEqual(requests.length, 1, 'the live row got its request');
    assert.strictEqual(requests[0].units[0].file, PRIMARY_REPO_FILE);
    assert.strictEqual(createdSessions(calls).length, 1, 'and the fixer was spawned');
  });

  test('`quarantineReaderAtTarget` with an injected target reads that ref', async () => {
    const { repo } = world();
    writeLedger(repo, PRIMARY, [entry()]);
    const git = fakeGit(repo);
    const reader = fixLanded.quarantineReaderAtTarget(repo, repo, git.runGit, { readTarget: async () => 'trunk' });

    const read = await reader();

    assert.strictEqual(read.known, true, 'the ledger was readable at that ref');
    const specs = gitShowSpecs(git.calls);
    assert.ok(specs.length > 0);
    assert.ok(specs.every((spec) => spec.startsWith('refs/heads/trunk:')), `got ${JSON.stringify(specs)}`);
    assert.ok(!git.calls.some((call) => call.args.some((arg) => String(arg).includes('refs/heads/main'))));
  });

  test('an unresolvable target fails CLOSED: one warn, `known:false`, and no request written', async () => {
    const { repo, root } = world();
    writeLedger(repo, PRIMARY, [entry({ created: OVERDUE_CREATED })]); // would escalate if it were read as live
    const warnings = [];
    const reader = fixLanded.quarantineReaderAtTarget(repo, repo, fakeGit(repo).runGit, {
      readTarget: async () => { throw new Error('policy unreadable'); },
      logger: { warn: (line) => warnings.push(line) },
    });

    assert.deepStrictEqual(await reader(), { known: false, active: [] }, 'a target this build cannot learn is never guessed as `main`');
    assert.strictEqual(warnings.length, 1, 'exactly one warn line');
    assert.match(warnings[0], /landing target not resolved/);

    const result = await reconcile.reconcileQuarantineRequests(root, [], {
      repoRoot: repo, now: new Date(NOW), logger: quiet, readLive: reader,
    });
    assert.deepStrictEqual(await readRequests(root), [], 'the reconciler wrote nothing for an unverified read');
    assert.deepStrictEqual(result.written, []);
    assert.deepStrictEqual(result.escalations, []);
    assert.deepStrictEqual(result.blocked, [{ identity: `${PRIMARY_REPO_FILE} :: ${CASE}`, reason: 'ledger_unverified' }]);
  });

  test('a repo with NO `.ctm.json` falls back to the main/master probe — `refs/heads/main`', async () => {
    const { repo, root } = world(); // a scratch checkout with no `.ctm.json` at all
    writeLedger(repo, PRIMARY, [entry()]);

    const { tick, calls, gitCalls } = tickWithGit(repo);
    await tick.tick();

    const specs = gitShowSpecs(gitCalls);
    assert.ok(specs.length > 0, 'the reconcile read a ledger');
    assert.ok(specs.every((spec) => spec.startsWith('refs/heads/main:')), `a no-policy repo resolves to main, got ${JSON.stringify(specs)}`);
    assert.ok(
      gitCalls.some((call) => call.args.includes('rev-parse') && call.args.includes('refs/heads/main')),
      'the fallback is `resolveMainBranchAsync`, which probes the ref',
    );
    assert.strictEqual((await readRequests(root)).length, 1, 'and the live row was dispatched');
    assert.strictEqual(createdSessions(calls).length, 1);
  });

  test('the reader is built ONCE per tick: its policy cache outlives the pass', async () => {
    const { repo, root } = world();
    // A `.ctm.json` that names NO target: `readLandingPolicy` then probes main/master itself and caches
    // the answered policy under `(mtimeMs, size)`. That cache is the observable — a reader rebuilt on every
    // pass would probe again on pass 2.
    fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: {} })}\n`);
    writeLedger(repo, PRIMARY, [entry()]);
    const probes = (gitCalls) => gitCalls.filter((call) => call.args.includes('rev-parse') && call.args.includes('refs/heads/main')).length;

    const { tick, gitCalls } = tickWithGit(repo);
    await tick.tick();
    await tick.tick();

    assert.strictEqual(probes(gitCalls), 1, 'the main/master probe ran ONCE across two passes — the policy cache is per reader');
    assert.strictEqual((await readRequests(root)).length, 1, 'still one request');
  });
});

// The queue half of the rule: the landing queue re-runs the commit-msg hook's
// quarantine release fence over the RANGE a train carries, so a commit made with `--no-verify` cannot
// land a release the fence (`refs/landing/validated/main`) has not proved. ONE implementation lives in
// `tools/quarantine-release-guard.js`; `lib/landing/gate.js#releaseFenceReason` only calls it.
describe('the landing queue re-runs the quarantine release fence over a submitted range', () => {
  const gate = require('../lib/landing/gate');

  const RELEASE_LEDGER = path.posix.join('tests', 'quarantine.json');
  const releaseRow = () => ({
    file: 'tests/fenced.test.js', test: 'a fenced case', evidence: 'deflake sha256:0123456789abcdef 10/10 pass',
    owner: 'fixture', created: '2026-11-01', expires: '2099-12-31',
  });
  const ledgerText = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;

  function scratchRepo() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'land-release-fence-')));
    const git = gitIn(root); // the shared spawn owner (sanitized git env), never an inline spawn
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.com');
    git('config', 'user.name', 'Fixture');
    const write = (rel, content) => {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    return { root, git, write };
  }

  test('a release inside V..tip is refused, and admitted once V passes the quarantine commit', () => {
    const { root, git, write } = scratchRepo();
    try {
      write(RELEASE_LEDGER, ledgerText([]));
      git('add', '-A');
      git('commit', '-q', '-m', 'base: empty ledger');
      const base = git('rev-parse', 'HEAD').trim();
      write(RELEASE_LEDGER, ledgerText([releaseRow()]));
      git('add', '-A');
      git('commit', '-q', '-m', 'quarantine the fenced case');
      const quarantine = git('rev-parse', 'HEAD').trim();
      // V is still at the base, so the release below is NOT yet proved.
      git('update-ref', 'refs/landing/validated/main', base);
      write(RELEASE_LEDGER, ledgerText([]));
      // The release commit carries the whole-file pass receipt for the row it releases, as a MESSAGE
      // trailer (local evidence never lands as a tracked file).
      git('add', '-A');
      git('commit', '-q', '-m', `release the fenced case\n\n${passReceiptTrailer(releaseRow().file, base)}\n`);
      const tip = git('rev-parse', 'HEAD').trim();

      const refused = gate.releaseFenceReason(root, { base, train: tip });
      assert.ok(refused, 'the queue must refuse a release the fence has not proved');
      assert.match(refused, /Quarantine-Release-Override/);
      assert.ok(refused.includes(quarantine), `the refusal names the quarantine commit:\n${refused}`);

      // A verifier PASS that moves V past the quarantine commit admits the same range.
      git('update-ref', 'refs/landing/validated/main', tip);
      assert.strictEqual(gate.releaseFenceReason(root, { base, train: tip }), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // merge-first's train is a MERGE (`train.buildBatchTrain` -> `commit-tree <tree> -p <head> -p
  // <member.tip>`), so the range the queue hands `runGate` contains a merge commit -- and
  // `git diff-tree -r <merge>` prints nothing at all. The queue must still refuse a release the fence
  // has not proved, whichever commit of the range carried it.
  test('a release resolved into a merge train is refused, not hidden by the merge', () => {
    const { root, git, write } = scratchRepo();
    try {
      write(RELEASE_LEDGER, ledgerText([]));
      git('add', '-A');
      git('commit', '-q', '-m', 'base: empty ledger');
      const base = git('rev-parse', 'HEAD').trim();
      const trunk = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
      write(RELEASE_LEDGER, ledgerText([releaseRow()]));
      git('add', '-A');
      git('commit', '-q', '-m', 'quarantine the fenced case');
      git('checkout', '-q', '-b', 'feature', base);
      write(RELEASE_LEDGER, ledgerText([{ ...releaseRow(), test: 'the other case' }]));
      git('add', '-A');
      git('commit', '-q', '-m', 'add another entry');
      git('checkout', '-q', trunk);
      // A CONFLICTING merge is the point: `gitIn` is `execFileSync`, which THROWS on a non-zero exit,
      // so the non-zero status this case needs is read off the thrown error (never a bare catch).
      assert.throws(() => git('merge', '--no-ff', '-m', 'train: merge feature', 'feature'),
        (err) => err.status !== 0,
        'both sides rewrite the ledger, so the train has a conflict to resolve');
      write(RELEASE_LEDGER, ledgerText([]));
      git('add', '-A');
      git('commit', '-q', '-m', 'train: resolve the ledger');
      const tip = git('rev-parse', 'HEAD').trim();
      // V has not reached any of this: the quarantine commit is inside the range below.
      git('update-ref', 'refs/landing/validated/main', base);
      assert.strictEqual(git('diff-tree', '--no-commit-id', '--name-only', '-r', tip).trim(), '',
        'the gap this case exists for: a merge commit has no diff-tree output');
      const refused = gate.releaseFenceReason(root, { base, train: tip });
      assert.ok(refused, 'the queue refuses a release the fence has not proved, merge or not');
      assert.match(refused, /Quarantine-Release-Override/);
      assert.ok(refused.includes('tests/fenced.test.js :: a fenced case'), refused);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// The sweep half: the queue's own auto-quarantine release
// (`lib/landing/auto-quarantine.js#releaseExecute`) is the one path that removes ledger entries WITHOUT
// a human commit, so it must not BUILD a release commit the queue would then reject. It asks the same
// shared reader (`tools/quarantine-release-guard.js#filterReleaseCandidates`).
describe('the auto-quarantine release sweep obeys the same fence', () => {
  const autoQuarantine = require('../lib/landing/auto-quarantine');

  const LEDGER = path.posix.join('tests', 'quarantine.json');
  const PROOF = { kind: 'deflake-seal', runId: 'run-1', passes: 10, runs: 10 };
  const row = () => ({
    file: 'tests/swept.test.js', test: 'a swept case', evidence: 'deflake sha256:0123456789abcdef 10/10 pass',
    owner: 'fixture', created: '2026-11-01', expires: '2099-12-31', proof: PROOF,
  });

  function repo() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'land-sweep-fence-')));
    const git = gitIn(root); // the shared spawn owner (sanitized git env), never an inline spawn
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.com');
    git('config', 'user.name', 'Fixture');
    return { root, git };
  }

  test('a streak-proven candidate whose quarantine V has not proved is held, and released once it has', async () => {
    const { root, git } = repo();
    try {
      const write = (entries) => {
        fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(root, LEDGER), `${JSON.stringify({ entries }, null, 2)}\n`);
      };
      write([]);
      git('add', '-A');
      git('commit', '-q', '-m', 'base: empty ledger');
      const base = git('rev-parse', 'HEAD').trim();
      write([row()]);
      git('add', '-A');
      git('commit', '-q', '-m', 'quarantine the swept case');
      const quarantine = git('rev-parse', 'HEAD').trim();
      git('update-ref', 'refs/landing/validated/main', base);

      const held = await autoQuarantine.releaseExecute({ ctx: { root, cwd: root }, due: { tip: quarantine } });
      assert.deepStrictEqual(held.released, [], 'no release commit may be built before the fence proves it');
      assert.strictEqual(held.skipped.length, 1);
      assert.strictEqual(held.skipped[0].skipped, 'quarantine_release_unvalidated');
      assert.strictEqual(held.skipped[0].add, quarantine, 'the hold names the quarantine commit it waits for');
      assert.strictEqual(held.skipped[0].test, row().test);

      // The verifier PASSES a commit PAST the quarantine — a real fix, not the quarantine commit itself.
      // A verifier that moved ONTO the quarantine commit with a probe that SKIPPED the quarantined
      // cases is what released a row nobody fixed, so it is refused above and the
      // release is earned only by an ordinary change after the quarantine.
      fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(root, 'lib', 'swept-fix.js'), '// the fix the release waits for\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'fix(ctm): fix the swept case');
      const fix = git('rev-parse', 'HEAD').trim();
      // The sweep demands a whole-file pass receipt at `tip`, read from the
      // producer STORE (`<landing root>/receipt-producer/store`), never the repo tree -- write one for the
      // swept row naming the fix commit, whose tree never touches the row's file, so it is fresh.
      writeToolsReceipt(root, row().file, fix);
      git('update-ref', 'refs/landing/validated/main', fix);
      const released = await autoQuarantine.releaseExecute({ ctx: { root, cwd: root }, due: { tip: fix } });
      assert.strictEqual(released.released.length, 1, JSON.stringify(released));
      assert.strictEqual(released.released[0].ledger, LEDGER);
      assert.strictEqual(released.released[0].removed.length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------------------------------------
// The admission half — this file is the release fence's own home. The fence refuses BEFORE the
// landing, and only there.
//
// The fence has one call site per phase — the commit-msg hook, the queue's auto-release sweep (pinned
// above), and merge-first ADMISSION. These cases pin the third (the only path that lands a train with NO
// gate run at all) and the exemption that keeps the POST-MERGE VERIFIER out of it. The end-to-end landing
// behaviour is `tests-integration/landing-merge-first.test.js`; what is pinned here is the decision
// itself, over real scratch landing worlds.

describe('the release fence refuses admission, and only admission', () => {
  const { afterEach } = require('node:test');
  const queue = require('../lib/landing/queue');
  const gate = require('../lib/landing/gate');
  const mergeFirst = require('../lib/landing/merge-first');
  const landingTrain = require('../lib/landing/train');
  const releaseAdmission = require('../lib/landing/quarantine-release-admission');
  const { mkWorld, advanceTarget, runOk, seedJob, landingDir, metricLines, cleanup, killChildren } = require('./helpers/landing-world')
    .createWorldRegistry();

  // The teardown these cases had in their old file: reset the verifier state, kill this registry's
  // children, and remove its scratch worlds once the suite is done.
  afterEach(async () => { mergeFirst.verifierReset(); await killChildren(); });
  after(async () => { await cleanup(); });

  const LEDGER = 'tests/quarantine.json';
  const ENTRY = {
    file: 'tests/known-flaky.test.js',
    test: 'a known-flaky case',
    evidence: 'deflake sha256:0123456789abcdef 10/10 pass',
    owner: 'maintainer',
    created: '2026-11-12T00:00:00.000Z',
    expires: '2099-01-01T00:00:00.000Z',
  };

  function rootFor(world) {
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  function writeLedger(repo, entries) {
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, LEDGER), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  }

  // The whole-file pass receipt a release must carry rides the release
  // commit MESSAGE as a `Whole-File-Pass-Receipt:` trailer (never a tracked file), naming the world's
  // base -- an ancestor of the release commit whose tree never touches the fixture file, so it is fresh.
  function releaseMessage(subject, file, sha) {
    return `${subject}\n\n${passReceiptTrailer(file, sha)}\n`;
  }

  function commitAll(repo, message) {
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', message]);
    return runOk(repo, ['rev-parse', 'HEAD']).trim();
  }

  // The state the fence is about: V (the fence) stands at the world's base, which is BEFORE the commit
  // that quarantined the entry — so the entry's add commit is not an ancestor of V. The member branch
  // `feature` quarantines it and then RELEASES it, which is the commit the fence must refuse; `sib` is an
  // innocent branch off the same base. The workdir is left ON `feature`, exactly as the submitter's own
  // checkout is.
  function releaseWorld(member = 'feature') {
    const world = mkWorld();
    const root = rootFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    runOk(world.repo, ['checkout', '-q', '-b', 'sib']);
    fs.writeFileSync(path.join(world.repo, 'sib.txt'), 'sib\n');
    commitAll(world.repo, 'sib: add sib.txt');
    runOk(world.repo, ['checkout', '-q', 'main']);
    runOk(world.repo, ['checkout', '-q', '-b', member]);
    writeLedger(world.repo, [ENTRY]);
    const quarantineTip = commitAll(world.repo, 'q: quarantine a red');
    writeLedger(world.repo, []);
    const tip = commitAll(world.repo, releaseMessage('release: the red is fixed', ENTRY.file, world.base));
    return {
      world,
      root,
      tip,
      quarantineTip,
      base: world.base,
      siblingTip: runOk(world.repo, ['rev-parse', 'sib']).trim(),
      ctx: { cwd: world.repo, root, common: path.join(world.repo, '.git') },
    };
  }

  // The SAME release, measured in a workdir standing on the TARGET —
  // which is where the real queue workdir stands (the submitter's branch is a ref, not the checkout's
  // HEAD). The member's commits are reachable and the range `base..tip` resolves, but they are NOT in the
  // workdir's HEAD history: a fence that looked the add commit up from HEAD would find none, read that as
  // "this entry was never quarantined", and refuse a release V has already proved — forever.
  function releaseWorldOnTarget(member = 'feature') {
    const world = mkWorld();
    const root = rootFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    runOk(world.repo, ['checkout', '-q', '-b', member]);
    writeLedger(world.repo, [ENTRY]);
    const quarantineTip = commitAll(world.repo, 'q: quarantine a red');
    writeLedger(world.repo, []);
    const tip = commitAll(world.repo, releaseMessage('release: the red is fixed', ENTRY.file, world.base));
    runOk(world.repo, ['checkout', '-q', 'main']); // the queue workdir: on the TARGET, never the member
    return {
      world,
      root,
      tip,
      quarantineTip,
      base: world.base,
      ctx: { cwd: world.repo, root, common: path.join(world.repo, '.git') },
    };
  }

  test('a member that releases an unvalidated entry is refused ALONE, and its sibling is left to land', () => {
    const { world, root, tip, siblingTip, ctx } = releaseWorld();
    const offender = seedJob(world, { id: 'job-release', branch: 'feature', tip });
    const mate = seedJob(world, { id: 'job-mate', branch: 'sib', tip: siblingTip });
    const lines = [];
    const keep = releaseAdmission.refuseUnvalidated({
      ctx,
      deps: { progress: (line) => lines.push(line) },
      workdir: world.repo,
      config: { target: 'main' },
      members: [offender, mate],
    });

    assert.deepStrictEqual(keep.map((member) => member.id), ['job-mate'],
      'only the innocent sibling is left for admission — the refused member never reaches the CAS');
    const held = queue.readJob(root, 'job-release');
    assert.strictEqual(held.state, 'queued', 'refused IN PLACE: a hold is not a terminal failure');
    assert.strictEqual(held.hold.by, 'quarantine_release_fence');
    assert.deepStrictEqual(held.hold.paths, [LEDGER], 'the hold names the ledger the release emptied');
    assert.match(held.attributed.wake, /QUARANTINE RELEASE REFUSED/, 'the refusal text is the submitter’s own instruction');
    assert.match(held.attributed.wake, /refs\/landing\/validated\/main/);
    assert.strictEqual(queue.readJob(root, 'job-mate').hold, undefined, 'the sibling is not touched');
    const rows = metricLines(world).filter((row) => row.event === 'admission' && row.jobId === 'job-release');
    assert.strictEqual(rows.length, 1, 'one admission row, carrying the typed reason');
    assert.strictEqual(rows[0].verdict, 'REFUSED');
    assert.strictEqual(rows[0].reason, releaseAdmission.REASON);
    assert.strictEqual(rows[0].reason, 'quarantine_release_unvalidated');
    assert.match(lines.join('\n'), /REFUSED before landing/, 'and the run says so once, in its own line');
  });

  test('the entry is released the moment V is past its add commit — no override, no operator', () => {
    const { world, root, tip, ctx } = releaseWorld();
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
    const offender = seedJob(world, { id: 'job-release', branch: 'feature', tip });
    const keep = releaseAdmission.refuseUnvalidated({
      ctx, deps: { progress: () => {} }, workdir: world.repo, config: { target: 'main' }, members: [offender],
    });
    assert.deepStrictEqual(keep.map((member) => member.id), ['job-release'], 'the fence has proved it: nothing to refuse');
    assert.strictEqual(queue.readJob(root, 'job-release').hold, undefined);
  });

  // The queue workdir stands on the TARGET, so the add commit is NOT
  // in HEAD's history — the fence must look it up in the range it was handed (`<sha>^`), never in HEAD.
  test('HEAD is the TARGET, not the member: a validated release still lands', () => {
    const { world, root, tip, quarantineTip, ctx } = releaseWorldOnTarget();
    assert.strictEqual(runOk(world.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main',
      'the workdir is the real one: the target is checked out, the member branch is only a ref');
    assert.throws(() => runOk(world.repo, ['merge-base', '--is-ancestor', quarantineTip, 'HEAD']),
      'the quarantine commit is NOT in HEAD’s history — a search from HEAD could not have found the add commit');
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', tip]); // the verifier PASS moved V past the quarantine
    const member = seedJob(world, { id: 'job-release', branch: 'feature', tip });
    const keep = releaseAdmission.refuseUnvalidated({
      ctx, deps: { progress: () => {} }, workdir: world.repo, config: { target: 'main' }, members: [member],
    });
    assert.deepStrictEqual(keep.map((row) => row.id), ['job-release'],
      'the add commit is found in the MEMBER history the range names, not in the workdir HEAD');
    assert.strictEqual(queue.readJob(root, 'job-release').hold, undefined, 'nothing is held: the release is proved');
  });

  test('HEAD is the TARGET, not the member: an unvalidated release is still refused', () => {
    const { world, root, tip, base, ctx } = releaseWorldOnTarget();
    const member = seedJob(world, { id: 'job-release', branch: 'feature', tip, session: 'sess-1' });
    const keep = releaseAdmission.refuseUnvalidated({
      ctx, deps: { progress: () => {} }, workdir: world.repo, config: { target: 'main' }, members: [member],
    });
    assert.deepStrictEqual(keep, [], 'the member never reaches the CAS');
    const held = queue.readJob(root, 'job-release');
    assert.strictEqual(held.state, 'queued', 'refused IN PLACE');
    assert.strictEqual(held.hold.reason, 'quarantine_release_unvalidated',
      'its OWN reason, not `gate_failed`: no gate ran and nothing about the tree is red');
    assert.strictEqual(held.hold.by, 'quarantine_release_fence');
    assert.deepStrictEqual(held.hold.quarantineRelease, {
      v: base, entries: [`${LEDGER}: ${ENTRY.file} :: ${ENTRY.test}`],
    }, 'the hold NAMES the entry it releases and the V the fence stood on');
    // The submitter’s own sentence, built from those fields: what they wait for, and the owner’s way out.
    assert.match(held.attention.detail, /RELEASES tests\/quarantine\.json: tests\/known-flaky\.test\.js :: a known-flaky case/);
    assert.match(held.attention.detail, /refs\/landing\/validated\/main is at /);
    assert.match(held.attention.next_step, /wait for a verifier PASS/);
    assert.match(held.attention.next_step, /Quarantine-Release-Override: <the owner’s exact words>/);
    assert.match(held.attributed.wake, /QUARANTINE RELEASE REFUSED/, 'and the refusal text is still the rerun line');
  });

  test('the gate refuses the same range, and does NOT run the fence when its caller opts out', async (t) => {
    const { world, tip, ctx } = releaseWorld();
    const saved = {
      runShell: landingTrain.runShell,
      addTrainWorktree: landingTrain.addTrainWorktree,
      removeTrainWorktree: landingTrain.removeTrainWorktree,
      linkCachePaths: landingTrain.linkCachePaths,
    };
    landingTrain.runShell = async () => ({ status: 0, signal: null });
    landingTrain.addTrainWorktree = () => {};
    landingTrain.removeTrainWorktree = () => ({ removed: true });
    landingTrain.linkCachePaths = () => [];
    t.after(() => { Object.assign(landingTrain, saved); });
    const built = {
      kind: 'train', base: world.base, changedBase: world.base, tree: runOk(world.repo, ['rev-parse', `${tip}^{tree}`]).trim(), train: tip, conflicts: [],
    };
    const runGate = (extra) => gate.runGate({
      cwd: world.repo,
      dir: world.repo,
      config: { gates: [], cachePaths: [] }, // no gate command: this case is about the fence, not the gates
      job: { id: 'verifier-1', tip, kind: 'verifier' },
      built,
      token: 'tok',
      root: ctx.root,
      logFile: path.join(ctx.root, 'logs', 'release-fence.log'),
      sourceDir: world.repo,
      ...extra,
    });

    const refused = await runGate({});
    assert.strictEqual(refused.verdict, 'FAIL');
    assert.strictEqual(refused.reason, 'quarantine_release_unvalidated');
    // The VERIFIER's own call (merge-first.js: `releaseFence: false`): it re-proves a range that already
    // landed, so a refusal here could not undo the landing — it would only freeze V and deadlock every
    // later release. It judges tests, and the fence is admission's.
    const verifier = await runGate({ releaseFence: false, logFile: path.join(ctx.root, 'logs', 'verifier.log') });
    assert.strictEqual(verifier.verdict, 'PASS', 'no test failed: the fence is not the verifier’s to run');
    assert.strictEqual(verifier.reason, null);
    assert.strictEqual(gate.wantsReleaseFence({}), true, 'a gate-first train keeps the fence');
    assert.strictEqual(gate.wantsReleaseFence({ releaseFence: false }), false);
  });

  test('the verifier hands the gate its exemption (the wiring, not just the predicate)', async (t) => {
    mergeFirst.verifierReset();
    const world = mkWorld();
    const root = rootFor(world);
    const ctx = { cwd: world.repo, root, common: path.join(world.repo, '.git') };
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    advanceTarget(world, 'other.txt', 'moved\n', 'main: the tip nobody has verified');
    const seen = [];
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = (gateCtx) => {
      seen.push(gateCtx);
      fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
      return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
    };
    const result = await mergeFirst.verifyOnce(ctx, null, mergeFirst.verifierDue(ctx).due, {});
    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(seen.length, 1, 'the verifier ran the gate once');
    assert.strictEqual(seen[0].releaseFence, false, 'and told it not to run the release fence');
  });
});

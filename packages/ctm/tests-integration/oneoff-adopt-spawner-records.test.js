'use strict';

// ADOPTION BY THE SPAWNER'S OWN RECORD.
//
// THE HOLE THIS CLOSES. The adoption predicate used to be ONE statement: "the session has a
// `session_queue_origin` row `source_kind='automatic'` that is its own root". A session spawned by a
// build older than the origin row / the ledger (or by any path that did not write one) therefore stayed
// unowned for ever — while the spawner's own durable record (resolver.json / the fix-request files)
// named it. Worse, the CTM record of such a session can since have been re-pointed at the MAIN checkout
// with branch `main`, so lib/oneoff/families.js#workItemFor finds no family in its name either.
//
// WHAT IS TESTED HERE:
//   a resolver-record session (no origin row, cwd = the main checkout, branch `main`) is adopted
//       once, as `fleet_sync`/`sync_job`, off the record's own branch/worktree; its record is `done`,
//       so the row ends `work_item_closed` and the main checkout is never a removal target
//   an adopted session sitting IN the main checkout (no record worktree) never has it removed
//   a session named by a fix request's `fixer` stamp / `attempts[]` / legacy `session` field is
//       adopted `merge_queue`/`fix_request`, its work keys being every request that names it
//   a human session named by no record is never adopted
//   a second tick adopts nothing new (idempotent)
//   a session the OWNER renamed (`userRenamed`) is never adopted, whatever names it — no row,
//       never closed, its worktree untouched (the TAKEOVER GUARD: such a session was reused for
//       unrelated owner work after its queue record said `done`)
//   the same, for a session that ALSO carries an automatic origin row
//
// WHY THE INTEGRATION TIER: real temp git repositories (files under os.tmpdir()), an in-memory
// database and an injected clock. No session is created, no port is opened, no CTM process is touched.
// Every id and hash here is INVENTED and built at runtime (no literal hex key, so the secret scanners
// have nothing to fire on).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { createOneOffReaper } = require('../lib/oneoff/reaper');
const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const { buildOneOffAutomaticRoots, buildOneOffWorkItems } = require('../lib/api/fleet');
const { spawnerForWorkKind } = require('../lib/oneoff/constants');
const { syncWorkKeyOf, fixRequestSessionIds } = require('../lib/oneoff/families');
const { gitIn, makeRepoTracker } = require('../tests/helpers/git-repo-fixture');
const dbModule = require('../db');
const { withClonedDb } = require('../tests/helpers/temp-db');

const NOW = Date.now();
const TTL = 10 * 60_000;
const SESSION = 'sess-spawner-1';
const SESSION_ATTEMPT = 'sess-spawner-2';
// A session a fix request only WOKE (legacy `session.op = 'wake'`) — never the queue's to adopt.
const SESSION_WOKEN = 'sess-spawner-woken';
const SESSION_HUMAN = 'sess-spawner-human';
const SESSION_OWNER = 'sess-owner-takeover-1';
// A SECOND owner-claimed id: the "once per process per session id" REPORT is memoised, so a distinct
// id is what proves the ORIGIN-row path reports its own skip.
const SESSION_OWNER_2 = 'sess-owner-takeover-2';
const OWNER_INSTANCE = 'inst-oneoff-owner-fixture';
// Invented, runtime-built ids: 12 hex for a resolver tip, 16 hex for a request id.
const TIP12 = 'ab'.repeat(6);
const TIP40 = `${TIP12}${'0'.repeat(28)}`;
const REQ_A = 'cd'.repeat(8);
const REQ_B = 'ef'.repeat(8);
const REQ_C = 'a1'.repeat(8);

const tracker = makeRepoTracker();
const scratch = [];
test.after(() => {
  tracker.cleanup();
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* REPORT: best-effort temp cleanup */
    }
  }
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** The production git runner's shape (`(args, {cwd}) -> stdout`), backed by the shared fixture. */
async function runGit(args, { cwd } = {}) {
  return gitIn(cwd)(...args);
}

/** `<repo>/.git/landing` — the one landing root rule (lib/oneoff/spawn.js writes the same path). */
function landingRootOf(repoDir) {
  return path.join(repoDir, '.git', 'landing');
}

/** One resolver.json exactly as lib/fleet-resolver.js writes it (contract 2, current + history). */
function writeResolverState(repoDir, { current = null, history = [] }) {
  const dir = landingRootOf(repoDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'resolver.json'), `${JSON.stringify({ contract: 2, current, history }, null, 2)}\n`);
}

/** One fix-request record, in the shape lib/landing/fix-request.js writes. */
function writeFixRequest(repoDir, record) {
  const dir = path.join(landingRootOf(repoDir), 'fix-requests');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${record.id}.json`), `${JSON.stringify({
    contract: 1, reason: null, units: [], evidence: null, culpritJobId: null, members: [],
    quarantineJobId: null, verifierTip: null, advisory: null, session: null,
    createdAt: '2026-11-01T00:00:00.000Z', ...record,
  }, null, 2)}\n`);
}

/** Recording effects, all async, with the real git-backed archive/removal/branch ops. */
function fakeEffects() {
  const calls = { closeSession: [], closeBlockers: [], removeWorktree: [], writeArchiveRef: [], deleteBranch: [] };
  return {
    calls,
    effects: {
      async closeSession(id, opts) { calls.closeSession.push({ id, ...(opts || {}) }); },
      async closeBlockers(id) { calls.closeBlockers.push(id); return []; },
      async removeWorktree(args) {
        calls.removeWorktree.push(args);
        await runGit(['worktree', 'remove', args.worktreePath], { cwd: args.repoRoot });
      },
      async writeArchiveRef(args) {
        calls.writeArchiveRef.push(args);
        await runGit(['update-ref', args.ref, args.sha, ''], { cwd: args.repoRoot });
      },
      async deleteBranch(args) {
        calls.deleteBranch.push(args);
        await runGit(['branch', '-D', args.branch], { cwd: args.repoRoot });
      },
    },
  };
}

/** A ledger over a fresh in-memory DB plus the reaper over it, with a clock the test moves. */
function harness({ effects = {}, automaticRoots = null, workItems = null, maxPerTick = 2 } = {}) {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = NOW;
  const ledger = createOneOffLedger({ db, now: () => clock });
  const lines = [];
  const warnings = [];
  const reaper = createOneOffReaper({
    ledger,
    effects,
    git: runGit,
    workItems,
    automaticRoots,
    maxPerTick,
    ttlAfterEndMs: TTL,
    now: () => clock,
    logger: { log: (line) => lines.push(line), warn: (line) => warnings.push(line) },
  });
  return { db, ledger, reaper, lines, warnings, at: (ms) => { clock = ms; } };
}

function rowFor(db, sessionId) {
  return db.prepare('SELECT * FROM oneoff_attempts WHERE ctm_session_id=?').get(sessionId) || null;
}

function rowsOf(db) {
  return db.prepare('SELECT * FROM oneoff_attempts ORDER BY created_at ASC').all();
}

// ==================================================================================================
// The two record readers (pure)
// ==================================================================================================

test('syncWorkKeyOf reads the 12-hex tip off the branch, and falls back to the record tip', () => {
  assert.equal(syncWorkKeyOf({ branch: `sync/origin-${TIP12}`, tip: TIP40 }), TIP12);
  assert.equal(syncWorkKeyOf({ branch: '', tip: TIP40 }), TIP12, 'no branch: the tip is truncated to 12');
  assert.equal(syncWorkKeyOf({ branch: 'chore/not-a-family', tip: TIP40 }), TIP12);
  assert.equal(syncWorkKeyOf({}), '', 'a record that names nothing answers nothing');
});

test('fixRequestSessionIds reads the fixer stamp, every attempt, and the legacy session field (spawn only)', () => {
  assert.deepEqual(fixRequestSessionIds({
    fixer: { sessionId: SESSION, attempt: 2 },
    attempts: [{ sessionId: SESSION_ATTEMPT }, { sessionId: SESSION }, { sessionId: '' }],
    session: SESSION_HUMAN,
  }), [SESSION, SESSION_ATTEMPT], 'the fixer stamp and every attempt; the BARE legacy field proves no spawn');
  assert.deepEqual(fixRequestSessionIds({ session: { id: SESSION } }), [],
    'an object session with no `op` proves no spawn — the queue may only have WOKEN it');
  assert.deepEqual(fixRequestSessionIds({ session: { id: SESSION, op: 'wake' } }), [],
    '`op: wake` names a session the queue woke, not one it owns');
  assert.deepEqual(fixRequestSessionIds({ session: { id: SESSION, op: 'spawn' } }), [SESSION],
    '`op: spawn` is the one legacy spelling that proves the queue created the session');
  assert.deepEqual(fixRequestSessionIds({ sessions: [SESSION] }), [], 'no recognised field: nothing');
  assert.deepEqual(fixRequestSessionIds({}), []);
  assert.deepEqual(fixRequestSessionIds(null), []);
});

// ==================================================================================================
// Adopted off the resolver record, from the main checkout
// ==================================================================================================

test('a resolver-record session is adopted fleet_sync/sync_job off the record (cwd = main checkout)', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-spawner-repo-' });
  const recordWorktree = path.join(tempDir('ctm-oneoff-spawner-wt-'), `sync-origin-${TIP12}`);
  // The record is DONE (settled) and lives in `history[]` — so nothing is `current`, and the work item
  // reads as closed. Its worktree is already gone: this is the real-world shape this test reproduces.
  writeResolverState(repo.dir, {
    history: [{
      jobId: 'job-invented-1', sessionId: SESSION, branch: `sync/origin-${TIP12}`,
      worktree: recordWorktree, tip: TIP40, state: 'done',
    }],
  });

  const automaticRoots = buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    // The live-session list the server holds: cwd = the MAIN checkout, branch = main (the re-pointed
    // record). `SESSION_HUMAN` is live too, and named by no record.
    liveSessions: () => [
      { ctmSessionId: SESSION, cwd: repo.dir, branch: 'main' },
      { ctmSessionId: SESSION_HUMAN, cwd: repo.dir, branch: 'main' },
    ],
    // This process has no core db at all — which is the POINT of this case (the ORIGIN-row
    // source below is the unreadable one) — so the durable claim read cannot run here either, and
    // leaving it to `readOwnerClaims` would make the adoption pass adopt nothing. The claim read is injected as "this
    // box has no claimed session"; the claim facts themselves are pinned against a REAL core store in
    // tests-integration/oneoff-adopt-owner-claims.test.js, which is the only place that
    // exercises the store read.
    readClaims: () => new Map(),
  });
  const roots = await automaticRoots();
  assert.equal(roots.length, 1, 'exactly the recorded session — the human session is not named by any record');
  const [root] = roots;
  assert.equal(root.ctmSessionId, SESSION);
  assert.equal(root.spawner, 'fleet_sync');
  assert.equal(root.workKind, 'sync_job');
  assert.equal(root.workKey, undefined, 'the singular spelling is normalised away');
  assert.deepEqual(root.workKeys, [TIP12]);
  assert.equal(root.branch, `sync/origin-${TIP12}`, 'the RECORD names the branch, not the session map');
  assert.equal(root.recordWorktree, recordWorktree);
  assert.equal(root.cwd, repo.dir);

  const { effects, calls } = fakeEffects();
  // This process has no core db, so the ORIGIN-row source fails; the fleet.js reader REPORTs that and
  // still reads the records — exactly the "one unreadable source contributes nothing" rule.
  const report = t.mock.method(console, 'warn', () => {});
  const { db, reaper, at } = harness({
    effects, automaticRoots, workItems: buildOneOffWorkItems(),
  });
  t.after(() => db.close());

  const first = await reaper.tick();
  assert.equal(first.adopted, 1, 'the first tick adopts it');
  // Two ends in one tick, by design: adoption's own `beginEnd(work_item_closed)` (step 1) and the
  // terminalization of the `ending` row it left behind (step 4).
  assert.equal(first.ended, 2, 'its work item is closed, so it begins ending in the SAME tick');

  const row = rowFor(db, SESSION);
  assert.equal(row.family, 'adopted');
  assert.equal(row.spawner, 'fleet_sync');
  assert.equal(row.work_kind, 'sync_job');
  assert.deepEqual(JSON.parse(row.work_keys), [TIP12], 'the work key is the 12-hex tip');
  assert.equal(row.branch, `sync/origin-${TIP12}`);
  assert.equal(row.worktree_path, recordWorktree, 'the RECORD worktree, never the main checkout the cwd names');
  assert.equal(row.repo_root, repo.dir);
  assert.equal(row.landing_root, landingRootOf(repo.dir));
  // The row passed through `ending` in this tick and the disposition took it to `superseded` —
  // the same terminal reading every other closed-work-item attempt gets (its reason is preserved).
  assert.equal(row.reason, 'work_item_closed');
  assert.equal(row.state, 'superseded');
  // The adopted row is closed by the reaper, so the accepted-close record names it as the source.
  assert.deepEqual(calls.closeSession, [{ id: SESSION, reason: 'oneoff_superseded', source: 'oneoff-reaper' }]);

  // Idempotence: a second tick adds nothing, whatever the records say.
  const second = await reaper.tick();
  assert.equal(second.adopted, 0, 'a second tick adopts nothing new');
  assert.equal(rowsOf(db).length, 1);

  // Past the ttl the release runs. The record's worktree is already gone, so nothing is removed — and
  // above all the MAIN CHECKOUT is untouched.
  at(NOW + TTL);
  await reaper.tick();
  const released = JSON.parse(db.prepare('SELECT released_json FROM oneoff_attempts WHERE id=?').get(row.id).released_json);
  assert.equal(released.worktree, 'skipped:absent');
  assert.deepEqual(calls.removeWorktree, [], 'nothing was removed');
  assert.equal(fs.existsSync(repo.dir), true, 'the main checkout is still here');
  assert.equal(fs.existsSync(path.join(repo.dir, 'readme.txt')), true);
  assert.ok(repo.git('branch', '--list', 'main').trim(), 'and so is its branch');
  const reported = report.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(reported.some((line) => line.includes('queue origins not read')),
    'the unreadable origin store is REPORTed, and the record path still ran');
});

// ==================================================================================================
// An adopted session sitting IN the main checkout is never removed
// ==================================================================================================

test('an adopted session whose cwd IS the main checkout never has the main checkout removed', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-spawner-main-' });
  const { effects, calls } = fakeEffects();
  // No record names this one, so its name is the only work item — and `main` names no family.
  const { db, reaper, at } = harness({
    effects,
    automaticRoots: async () => [{ ctmSessionId: SESSION, cwd: repo.dir, branch: 'main' }],
    workItems: { async isClosed() { return false; } },
  });
  t.after(() => db.close());

  await reaper.tick();
  const row = rowFor(db, SESSION);
  assert.equal(row.work_kind, 'unknown');
  assert.equal(row.reason, 'work_item_unreadable', 'nothing readable names a work item');
  assert.equal(row.worktree_path, repo.dir);

  at(NOW + TTL);
  await reaper.tick();
  const released = JSON.parse(db.prepare('SELECT released_json FROM oneoff_attempts WHERE id=?').get(row.id).released_json);
  assert.equal(released.worktree, 'skipped:main_checkout', 'the main checkout is never a removal target');
  assert.equal(released.branch, 'skipped:worktree_kept');
  assert.deepEqual(calls.removeWorktree, []);
  assert.deepEqual(calls.deleteBranch, []);
  assert.equal(fs.existsSync(repo.dir), true);
  assert.ok(repo.git('branch', '--list', 'main').trim());
});

// ==================================================================================================
// Adopted off a merge-queue fix request
// ==================================================================================================

test('sessions named by a fix request are adopted merge_queue/fix_request with every request id', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-spawner-fix-' });
  const worktree = path.join(tempDir('ctm-oneoff-spawner-fix-wt-'), `fix-${REQ_A}`);
  repo.git('worktree', 'add', '-q', '-b', `fix/${REQ_A}`, worktree);
  const wokenWorktree = path.join(tempDir('ctm-oneoff-spawner-woken-wt-'), `fix-${REQ_C}`);
  repo.git('worktree', 'add', '-q', '-b', `fix/${REQ_C}`, wokenWorktree);
  // Request A names two sessions: the live `fixer` stamp and one recorded attempt.
  writeFixRequest(repo.dir, { id: REQ_A, kind: 'fix_forward', fixer: { sessionId: SESSION, attempt: 2 }, attempts: [{ sessionId: SESSION_ATTEMPT, outcome: 'failed' }] });
  // Request B names the same live session through the LEGACY `session` field, saying SPAWN — the one
  // legacy spelling that proves the queue created the session.
  writeFixRequest(repo.dir, { id: REQ_B, kind: 'fix_forward', session: { id: SESSION, op: 'spawn' } });
  // Request C names a THIRD live session through the same legacy field saying WAKE: the queue only woke
  // a lane that already existed, so that session is not the queue's to adopt. Its worktree is a real
  // one, so "was it ever touched" is answerable below.
  writeFixRequest(repo.dir, { id: REQ_C, kind: 'fix_forward', session: { id: SESSION_WOKEN, op: 'wake' } });

  const automaticRoots = buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    liveSessions: () => [
      { ctmSessionId: SESSION, cwd: worktree, branch: `fix/${REQ_A}` },
      { ctmSessionId: SESSION_ATTEMPT, cwd: worktree, branch: `fix/${REQ_A}` },
      { ctmSessionId: SESSION_WOKEN, cwd: wokenWorktree, branch: `fix/${REQ_C}` },
    ],
    // No core db in this process (as in the first case) — see the note there; the durable claim read has
    // its own suite.
    readClaims: () => new Map(),
  });
  const roots = await automaticRoots();
  const byId = new Map(roots.map((root) => [root.ctmSessionId, root]));
  assert.equal(roots.length, 2, 'the WOKEN session is not a root');
  assert.equal(byId.has(SESSION_WOKEN), false, 'a legacy `op: wake` record never adopts its session');
  assert.equal(byId.get(SESSION).spawner, 'merge_queue');
  assert.equal(byId.get(SESSION).workKind, 'fix_request');
  assert.deepEqual(byId.get(SESSION).workKeys, [REQ_A, REQ_B], 'every request that names the session');
  assert.deepEqual(byId.get(SESSION_ATTEMPT).workKeys, [REQ_A], 'an attempts[] session is found too');
  assert.equal(byId.get(SESSION_ATTEMPT).spawner, 'merge_queue');

  const { effects } = fakeEffects();
  const { db, reaper } = harness({
    effects, automaticRoots, workItems: { async isClosed() { return false; } },
  });
  t.after(() => db.close());
  const stats = await reaper.tick();
  assert.equal(stats.adopted, 2);
  const row = rowFor(db, SESSION);
  assert.equal(row.spawner, 'merge_queue');
  assert.equal(row.work_kind, 'fix_request');
  assert.deepEqual(JSON.parse(row.work_keys), [REQ_A, REQ_B]);
  assert.equal(row.state, 'running', 'an open work item leaves the adopted attempt running');
  assert.equal(row.worktree_path, worktree);
  assert.equal(rowFor(db, SESSION_ATTEMPT).spawner, 'merge_queue');
  assert.equal(rowFor(db, SESSION_WOKEN), null, 'the WOKEN session has no ledger row at all');
  assert.equal(fs.existsSync(wokenWorktree), true, 'and its worktree is untouched');
  assert.ok(repo.git('branch', '--list', `fix/${REQ_C}`).trim(), 'and so is its branch');
});

// ==================================================================================================
// A human session is never adopted
// ==================================================================================================

test('a live session named by no record and with no origin row is never adopted', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-spawner-human-' });
  const human = path.join(tempDir('ctm-oneoff-spawner-human-wt-'), `fix-${REQ_A}`);
  const { effects, calls } = fakeEffects();
  const automaticRoots = buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    liveSessions: () => [{ ctmSessionId: SESSION_HUMAN, cwd: human, branch: 'chore/scratch' }],
  });
  const { db, reaper } = harness({ effects, automaticRoots, workItems: { async isClosed() { return false; } } });
  t.after(() => db.close());

  assert.deepEqual(await automaticRoots(), [], 'no origin row and no record: not an automatic root');
  await reaper.tick();
  assert.deepEqual(rowsOf(db), [], 'a human session is never adopted');
  assert.deepEqual(calls.closeSession, [], 'and never closed');
});

// ==================================================================================================
// THE TAKEOVER GUARD: the owner's claim beats every record
// ==================================================================================================

test('an OWNER-renamed session named by a resolver record is never adopted (takeover guard)', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-owner-repo-' });
  // A REAL resolver worktree on the record's own branch: if adoption ever happened, the reaper would
  // end the session and remove this — so its survival is the assertion that matters.
  const recordWorktree = path.join(tempDir('ctm-oneoff-owner-wt-'), `sync-origin-${TIP12}`);
  repo.git('worktree', 'add', '-q', '-b', `sync/origin-${TIP12}`, recordWorktree);
  writeResolverState(repo.dir, {
    history: [{
      jobId: 'job-invented-owner', sessionId: SESSION_OWNER, branch: `sync/origin-${TIP12}`,
      worktree: recordWorktree, tip: TIP40, state: 'done',
    }],
  });
  const automaticRoots = buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    // The live session object exactly as the server holds it after a UI rename: `userRenamed` is the
    // camelCase flag `server/parts/42-active-session.js#handleRename` sets (and 52-restart-guard
    // restores from `ctm_sessions.user_renamed`).
    liveSessions: () => [{ ctmSessionId: SESSION_OWNER, cwd: recordWorktree, branch: `sync/origin-${TIP12}`, userRenamed: true }],
  });
  const report = t.mock.method(console, 'warn', () => {});
  const { effects, calls } = fakeEffects();
  const { db, reaper, at } = harness({ effects, automaticRoots, workItems: buildOneOffWorkItems() });
  t.after(() => db.close());

  // The LIVE flag is the reason this one is claimed, and the report says so (`live_renamed`) —
  // the durable `ctm_sessions.user_renamed` read is its own case in the owner-claims suite.
  const claimed = () => report.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('live_renamed'));
  assert.deepEqual(await automaticRoots(), [], 'the record names it, but the owner owns it');
  assert.equal(claimed().length, 1, 'the skip is REPORTed');
  assert.match(claimed()[0], /sess-owner-takeover-1/, 'the line names the session');
  assert.match(claimed()[0], /is live_renamed; NOT adopting it as a queue one-off/, 'in the pinned wording');
  await automaticRoots();
  assert.equal(claimed().length, 1, '…once per process per session id, not once per tick');

  await reaper.tick();
  at(NOW + TTL);
  await reaper.tick();
  assert.deepEqual(rowsOf(db), [], 'no ledger row is ever written for it');
  assert.deepEqual(calls.closeSession, [], 'and the owner session is never closed');
  assert.deepEqual(calls.removeWorktree, []);
  assert.equal(fs.existsSync(recordWorktree), true, 'its worktree is untouched');
  assert.ok(repo.git('branch', '--list', `sync/origin-${TIP12}`).trim(), 'and so is its branch');
});

test('an OWNER-renamed session with an automatic ORIGIN ROW is never adopted either', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-owner-origin-' });
  await withClonedDb(async () => {
    const db = dbModule.getDomainDb('core');
    // The origin row the prepared-create path writes — the OTHER source, read by this reader through
    // `_coreHandle()` (`require('../../db').getDomainDb('core')`).
    db.prepare('INSERT OR IGNORE INTO ctm_sessions (id) VALUES (?)').run(SESSION_OWNER_2);
    db.prepare(`INSERT INTO session_queue_origin
      (ctm_session_id, root_ctm_session_id, parent_ctm_session_id, birth_generation, owner_instance_id,
       source_kind, evidence_sha256, created_at)
      VALUES (?, ?, '', 0, ?, 'automatic', ?, ?)`)
      .run(SESSION_OWNER_2, SESSION_OWNER_2, OWNER_INSTANCE, 'a'.repeat(64), new Date(NOW).toISOString());

    const automaticRoots = buildOneOffAutomaticRoots({
      repoRoot: repo.dir,
      liveSessions: () => [{ ctmSessionId: SESSION_OWNER_2, cwd: repo.dir, branch: 'main', userRenamed: true }],
    });
    const report = t.mock.method(console, 'warn', () => {});
    assert.deepEqual(await automaticRoots(), [], 'an automatic root the owner has taken over is not a queue one-off');
    assert.equal(report.mock.calls.filter((call) => String(call.arguments[0]).includes('live_renamed')).length, 1,
      'the skip is REPORTed, not silent');

    const { effects, calls } = fakeEffects();
    const { db: ledgerDb, reaper, at } = harness({
      effects, automaticRoots, workItems: { async isClosed() { return true; } },
    });
    t.after(() => ledgerDb.close());
    await reaper.tick();
    at(NOW + TTL);
    await reaper.tick();
    assert.equal(ledgerDb.prepare('SELECT COUNT(*) AS n FROM oneoff_attempts').get().n, 0, 'no adoption row');
    assert.deepEqual(calls.closeSession, [], 'and no close');
  });
});

// ==================================================================================================
// The spawner records are read through their own readers, and a wiped state answers nothing
// ==================================================================================================

test('an absent or corrupt records directory contributes nothing and never throws', async () => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-spawner-empty-' });
  const session = { ctmSessionId: SESSION, cwd: repo.dir, branch: 'main' };
  const warnings = [];
  const original = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    // Nothing written at all: no resolver.json, no fix-requests/.
    assert.deepEqual(await buildOneOffAutomaticRoots({ repoRoot: repo.dir, liveSessions: () => [session] })(), []);
    // A torn resolver.json is the reader's own `emptyState` (REPORTed there), never a throw here.
    fs.mkdirSync(landingRootOf(repo.dir), { recursive: true });
    fs.writeFileSync(path.join(landingRootOf(repo.dir), 'resolver.json'), '{ not json');
    assert.deepEqual(await buildOneOffAutomaticRoots({ repoRoot: repo.dir, liveSessions: () => [session] })(), []);
    // A repository that cannot be read at all loses only that source.
    assert.deepEqual(
      await buildOneOffAutomaticRoots({ repoRoot: '/nonexistent/invented/repo', liveSessions: () => [session] })(),
      [],
    );
  } finally {
    console.warn = original;
  }
  assert.ok(warnings.some((line) => line.includes('spawner records not read')),
    'the failure is REPORTed, not swallowed');
  assert.ok(!warnings.some((line) => line.includes('cannot read')), 'and never thrown');
});

// ==================================================================================================
// The work-kind -> service map is the ONE copy both readers share
// ==================================================================================================

test('spawnerForWorkKind maps the two service kinds and nothing else', () => {
  assert.equal(spawnerForWorkKind('sync_job'), 'fleet_sync');
  assert.equal(spawnerForWorkKind('fix_request'), 'merge_queue');
  assert.equal(spawnerForWorkKind('unknown'), '');
  assert.equal(spawnerForWorkKind(''), '');
  assert.equal(spawnerForWorkKind(undefined), '');
});

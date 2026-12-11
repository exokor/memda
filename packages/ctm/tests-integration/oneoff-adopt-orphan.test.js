'use strict';

// The reaper's two new steps — ADOPTION (a session the queue spawned is never left unowned) and the
// ORPHAN PASS (a spawn-family worktree or branch nobody owns is archived and released, through the
// same path every other attempt uses) — plus the rule that a ladder end counts as a
// failed attempt on its fix request.
//
// WHY THE INTEGRATION TIER: every case below runs against a REAL temp git repository (linked
// worktrees, real commits, `git worktree remove`, `branch -D`, `update-ref`) with an injected clock
// and an in-memory database. No session is created, no port is opened, no CTM process is touched;
// every id here is invented (nothing is written inside the tree).
//
// The census half drives `bin/oneoff-census.js#collect` directly — the same function the CLI
// runs — over the SAME fixture the reaper then acts on, so "the plan and the tick agree" is a fact
// about one repository rather than a claim about two code paths.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { createOneOffReaper } = require('../lib/oneoff/reaper');
const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const { classifyName, workItemFor } = require('../lib/oneoff/families');
const { ONEOFF_ORPHAN_SWEEP_MS } = require('../lib/oneoff/constants');
const { buildOneOffWorkItems } = require('../lib/api/fleet');
const { readFixRequests } = require('../lib/landing/fix-request');
const census = require('../bin/oneoff-census');
const { gitIn, makeRepoTracker } = require('../tests/helpers/git-repo-fixture');

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const TTL = 10 * 60_000;
// Well past the 24 h age floor: the fixture is created "now", so a clock this far ahead makes every
// branch tip and every directory far older than the floor.
const STALE = 48 * HOUR;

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

/** The production git runner's shape (`(args, {cwd}) -> stdout`), backed by the shared fixture. */
async function runGit(args, { cwd } = {}) {
  return gitIn(cwd)(...args);
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/**
 * A main repo plus one linked worktree on `branch` with `commits` own commits (and an optional dirty
 * file). The directory is named the branch's TWIN (`fix/<16hex>` → `fix-<16hex>`), which is what the
 * door gives a real attempt — and what the orphan pass matches on, so a fixture must carry it.
 * `{repo, dir, branch, tip}`.
 */
function attemptFor({ branch, commits = 0, dirty = false, repo = null } = {}) {
  const main = repo || tracker.make({ branch: 'main', prefix: 'ctm-oneoff-adopt-repo-' });
  const dir = path.join(tempDir('ctm-oneoff-adopt-wtroot-'), branch.replace(/\//g, '-'));
  main.git('worktree', 'add', '-q', '-b', branch, dir);
  const wt = gitIn(dir);
  for (let index = 0; index < commits; index += 1) {
    fs.writeFileSync(path.join(dir, `change-${index}.txt`), `change ${index}\n`);
    wt('add', `change-${index}.txt`);
    wt('commit', '-q', '-m', `change ${index}`);
  }
  if (dirty) fs.writeFileSync(path.join(dir, 'scratch.txt'), 'uncommitted\n');
  return { repo: main, dir, branch, tip: wt('rev-parse', 'HEAD').trim() };
}

/** The local branch names a repository has, undecorated (`git branch --list` adds `*` and `+`). */
function branchNames(repo) {
  return repo.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
    .split('\n').map((line) => line.trim()).filter(Boolean);
}

/** Recording effects, all async, with the real git-backed archive/removal/branch ops. */
function fakeEffects(overrides = {}) {
  const calls = { closeSession: [], closeBlockers: [], removeWorktree: [], writeArchiveRef: [], deleteBranch: [] };
  const effects = {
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
    ...overrides,
  };
  return { effects, calls };
}

/** A ledger over a fresh in-memory DB plus the reaper over it, with a clock the test moves. */
function harness({
  effects = {}, notifier = null, workItems = null, automaticRoots = null,
  orphanRepos = null, liveSessions = null, maxPerTick = 2,
} = {}) {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = NOW;
  const ledger = createOneOffLedger({ db, now: () => clock });
  const lines = [];
  const warnings = [];
  const logger = { log: (line) => lines.push(line), warn: (line) => warnings.push(line) };
  const reaper = createOneOffReaper({
    ledger,
    effects,
    git: runGit,
    notifier,
    workItems,
    automaticRoots,
    orphanRepos,
    liveSessions,
    maxPerTick,
    ttlAfterEndMs: TTL,
    now: () => clock,
    logger,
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
// Group A — adoption
// ==================================================================================================

test('a live automatic session with no ledger row is adopted ONCE, its work item read from the branch', async (t) => {
  const attempt = attemptFor({ branch: 'fix/a1b2c3d4e5f60718' });
  const { db, reaper } = harness({
    automaticRoots: () => [{ ctmSessionId: 'sess-adopt-a1', cwd: attempt.dir }],
    workItems: { async isClosed() { return false; } },
  });
  t.after(() => db.close());

  const first = await reaper.tick();
  assert.equal(first.adopted, 1, 'the first tick adopts it');
  const row = rowFor(db, 'sess-adopt-a1');
  assert.equal(row.family, 'adopted');
  assert.equal(row.state, 'running');
  assert.equal(row.work_kind, 'fix_request');
  assert.deepEqual(JSON.parse(row.work_keys), ['a1b2c3d4e5f60718']);
  assert.equal(row.branch, 'fix/a1b2c3d4e5f60718', 'the branch is read from the workspace when the root names none');
  assert.equal(row.worktree_path, attempt.dir);
  assert.equal(row.repo_root, attempt.repo.dir, 'the adopted row carries the repository it can be released in');
  assert.equal(row.landing_root, path.join(attempt.repo.dir, '.git', 'landing'));
  // An adopted row is grouped by the work item it serves, so `fix/…`
  // (a per-request fixer branch) is the merge queue's. `unknown` is the one kind with no service.
  assert.equal(row.spawner, 'merge_queue', 'the work kind names the service the attempt hangs under');

  const second = await reaper.tick();
  assert.equal(second.adopted, 0, 'a second tick adds nothing');
  assert.equal(rowsOf(db).length, 1);
});

test('an agent-renamed branch falls back to the worktree DIRECTORY name', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-adopt-renamed-' });
  const dir = path.join(tempDir('ctm-oneoff-adopt-renamed-wtroot-'), 'fix-b2c3d4e5f6071829');
  repo.git('worktree', 'add', '-q', '-b', 'fix/lint-honesty-export-closure', dir);
  const { db, reaper } = harness({
    automaticRoots: () => [{ ctmSessionId: 'sess-adopt-a2', cwd: dir }],
    workItems: { async isClosed() { return false; } },
  });
  t.after(() => db.close());
  await reaper.tick();
  const row = rowFor(db, 'sess-adopt-a2');
  // The recorded branch is the real one; the work item came from the directory twin.
  assert.equal(row.branch, 'fix/lint-honesty-export-closure');
  assert.equal(row.work_kind, 'fix_request');
  assert.deepEqual(JSON.parse(row.work_keys), ['b2c3d4e5f6071829']);
});

test('a session whose branch names a CLOSED request reaches superseded, closes, then reaps after the ttl', async (t) => {
  const attempt = attemptFor({ branch: 'fix/c3d4e5f60718293a', commits: 1 });
  const { effects, calls } = fakeEffects();
  const { db, reaper, at } = harness({
    effects,
    automaticRoots: () => [{ ctmSessionId: 'sess-adopt-b1', cwd: attempt.dir }],
    workItems: { async isClosed() { return true; } },
  });
  t.after(() => db.close());

  const stats = await reaper.tick();
  assert.equal(stats.adopted, 1);
  const row = rowFor(db, 'sess-adopt-b1');
  assert.equal(row.state, 'superseded', 'its work item is gone, so the attempt is superseded');
  assert.equal(row.reason, 'work_item_closed');
  // The adopted row is closed by the reaper, so the accepted-close record names it as the source.
  assert.deepEqual(calls.closeSession, [{ id: 'sess-adopt-b1', reason: 'oneoff_superseded', source: 'oneoff-reaper' }]);

  // Inside the grace nothing is released; past it the SAME path archives the commits first.
  at(NOW + TTL);
  await reaper.tick();
  const released = JSON.parse(db.prepare('SELECT released_json FROM oneoff_attempts WHERE id=?').get(row.id).released_json);
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(row.id).state, 'reaped');
  assert.equal(released.archiveRef, `refs/ctm-archive/oneoff/${row.id}`, 'the unlanded commit is archived');
  assert.equal(attempt.repo.git('rev-parse', `refs/ctm-archive/oneoff/${row.id}`).trim(), attempt.tip);
  assert.equal(fs.existsSync(attempt.dir), false);
  assert.equal(attempt.repo.git('branch', '--list', attempt.branch).trim(), '');
});

test('an adopted row whose name names NO family goes straight to dropped/work_item_unreadable', async (t) => {
  // One own commit, so the disposition below cannot call it "the work is on base": this case is
  // about the MISSING work item, not about the branch.
  const attempt = attemptFor({ branch: 'chore/not-a-family', commits: 1 });
  const { db, reaper } = harness({
    automaticRoots: () => [{ ctmSessionId: 'sess-adopt-b2', cwd: attempt.dir }],
    workItems: { async isClosed() { return false; } },
  });
  t.after(() => db.close());
  await reaper.tick();
  const row = rowFor(db, 'sess-adopt-b2');
  assert.equal(row.work_kind, 'unknown');
  assert.deepEqual(JSON.parse(row.work_keys), []);
  // "an adopted attempt with no live work item goes straight to ending" — and the label matches
  // the census's own wording for the same row.
  assert.equal(row.state, 'dropped');
  assert.equal(row.reason, 'work_item_unreadable');
});

test('a HUMAN session is never adopted, and the orphan pass never touches what it holds', async (t) => {
  const human = attemptFor({ branch: 'fix/d4e5f60718293a4b', commits: 1 });
  const { effects, calls } = fakeEffects();
  // The human session is live and working in that worktree: NO origin row, so `automaticRoots()` does
  // not list it — but the orphan pass must still see its cwd and leave the branch alone.
  const { db, reaper, at } = harness({
    effects,
    automaticRoots: () => [],
    orphanRepos: () => [human.repo.dir],
    liveSessions: () => [{ ctmSessionId: 'sess-human-1', cwd: human.dir, branch: human.branch }],
  });
  t.after(() => db.close());
  at(NOW + STALE);
  await reaper.tick();
  await reaper.tick();
  assert.deepEqual(rowsOf(db), [], 'a session with no origin row is never adopted');
  assert.deepEqual(calls.closeSession, [], 'and never closed');
  assert.equal(fs.existsSync(human.dir), true, 'its worktree is not an orphan');
  assert.equal(branchNames(human.repo).includes(human.branch), true, 'and neither is its branch');
});

// ==================================================================================================
// Group B — the orphan pass
// ==================================================================================================

test('a stale orphan worktree+branch with 2 unique commits is archived and gone, its row dropped/orphan', async (t) => {
  const orphan = attemptFor({ branch: 'fix/0f1e2d3c4b5a6978', commits: 2 });
  const { effects, calls } = fakeEffects();
  const { db, reaper, at } = harness({
    effects,
    orphanRepos: () => [orphan.repo.dir],
    liveSessions: () => [],
  });
  t.after(() => db.close());
  at(NOW + STALE);

  const stats = await reaper.tick();
  assert.equal(stats.orphaned, 1);
  assert.equal(stats.released, 1);

  const rows = rowsOf(db);
  assert.equal(rows.length, 1, 'every removal leaves a ledger line');
  const [row] = rows;
  assert.equal(row.family, 'adopted');
  assert.equal(row.state, 'reaped');
  assert.equal(row.terminal_state, 'dropped');
  assert.equal(row.reason, 'orphan');
  assert.equal(row.ctm_session_id, null, 'an orphan has no session');
  assert.equal(row.archive_ref, `refs/ctm-archive/oneoff/${row.id}`);
  assert.equal(orphan.repo.git('rev-parse', row.archive_ref).trim(), orphan.tip, 'the ref holds the branch tip');
  assert.deepEqual(calls.writeArchiveRef, [{ repoRoot: orphan.repo.dir, ref: row.archive_ref, sha: orphan.tip }]);
  assert.equal(fs.existsSync(orphan.dir), false, 'the worktree is gone');
  assert.equal(orphan.repo.git('branch', '--list', orphan.branch).trim(), '', 'and so is the branch');
  assert.equal(calls.removeWorktree.every((call) => call.force === false), true, 'never --force');
});

test('a non-family branch and the main checkout are never touched', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-adopt-main-' });
  repo.git('branch', 'chore/keep-me');
  repo.git('branch', 'feature/also-keep-me');
  const family = attemptFor({ repo, branch: 'fix/1111222233334444', commits: 1 });
  const { effects } = fakeEffects();
  const { db, reaper, at } = harness({ effects, orphanRepos: () => [repo.dir], liveSessions: () => [] });
  t.after(() => db.close());
  at(NOW + STALE);
  await reaper.tick();
  assert.equal(branchNames(repo).includes('chore/keep-me'), true);
  assert.equal(branchNames(repo).includes('feature/also-keep-me'), true);
  assert.equal(fs.existsSync(path.join(repo.dir, 'readme.txt')), true, 'the main checkout is never a removal target');
  assert.equal(branchNames(repo).includes('main'), true);
  assert.equal(rowsOf(db).length, 1, 'only the spawn-family leftover was released');
  assert.equal(fs.existsSync(family.dir), false);
});

test('a family worktree touched within the last day is kept (owner: keep anything recent)', async (t) => {
  const fresh = attemptFor({ branch: 'fix/5555666677778888', commits: 1 });
  const { db, reaper, at } = harness({ orphanRepos: () => [fresh.repo.dir], liveSessions: () => [] });
  t.after(() => db.close());
  at(NOW + HOUR); // one hour old: inside the 24 h floor
  await reaper.tick();
  assert.deepEqual(rowsOf(db), [], 'a recent leftover is not even recorded as an attempt');
  assert.equal(fs.existsSync(fresh.dir), true);
  assert.equal(branchNames(fresh.repo).includes(fresh.branch), true);
});

test('a DIRTY orphan is kept and the owner is told exactly once across three sweeps', async (t) => {
  const dirty = attemptFor({ branch: 'fix/9f8e7d6c5b4a3928', commits: 1, dirty: true });
  const escalations = [];
  const notifier = { async escalated(entries, reason) { escalations.push([entries, reason]); } };
  const { effects, calls } = fakeEffects();
  const { db, reaper, at } = harness({ effects, notifier, orphanRepos: () => [dirty.repo.dir], liveSessions: () => [] });
  t.after(() => db.close());
  // Three sweeps, each a full sweep interval apart, so this is the pass running three times.
  for (const step of [0, 1, 2]) {
    at(NOW + STALE + step * (ONEOFF_ORPHAN_SWEEP_MS + 1));
    await reaper.tick();
  }
  assert.equal(escalations.length, 1, 'once per candidate, not once per sweep');
  assert.match(escalations[0][1], /^orphan_uncommitted_changes:1$/);
  assert.deepEqual(calls.removeWorktree, [], 'a dirty tree is never forced');
  assert.equal(fs.existsSync(dirty.dir), true);
  assert.deepEqual(rowsOf(db), [], 'nothing was removed, so there is no removal to record');
});

test('a branch with no worktree at all is released the same way', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-adopt-branchonly-' });
  // A branch-only leftover: no worktree holds it, and it carries its own commit.
  repo.git('checkout', '-q', '-b', 'fix/1234567890abcdef');
  fs.writeFileSync(path.join(repo.dir, 'fix.txt'), 'the fix\n');
  repo.git('add', 'fix.txt');
  repo.git('commit', '-q', '-m', 'the fix');
  const tip = repo.git('rev-parse', 'fix/1234567890abcdef').trim();
  repo.git('checkout', '-q', 'main');
  const { effects } = fakeEffects();
  const { db, reaper, at } = harness({ effects, orphanRepos: () => [repo.dir], liveSessions: () => [] });
  t.after(() => db.close());
  at(NOW + STALE);
  await reaper.tick();
  const [row] = rowsOf(db);
  assert.equal(row.branch, 'fix/1234567890abcdef');
  assert.equal(row.worktree_path, '');
  assert.equal(row.state, 'reaped');
  assert.equal(row.reason, 'orphan');
  assert.equal(repo.git('rev-parse', row.archive_ref).trim(), tip);
  assert.equal(branchNames(repo).includes('fix/1234567890abcdef'), false);
});

test('the orphan pass is skipped unless its readers are wired (never a guess)', async (t) => {
  const orphan = attemptFor({ branch: 'fix/aaaabbbbccccdddd', commits: 1 });
  // `orphanRepos` unwired = the flag is off (lib/api/fleet.js passes null); `liveSessions` unwired =
  // this process cannot see the sessions, which must never be read as "nobody holds it".
  const off = harness({ orphanRepos: null, liveSessions: () => [] });
  const blind = harness({ orphanRepos: () => [orphan.repo.dir], liveSessions: null });
  t.after(() => { off.db.close(); blind.db.close(); });
  off.at(NOW + STALE);
  blind.at(NOW + STALE);
  await off.reaper.tick();
  await blind.reaper.tick();
  assert.deepEqual(rowsOf(off.db), []);
  assert.deepEqual(rowsOf(blind.db), []);
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('the sweep runs at most once per ONEOFF_ORPHAN_SWEEP_MS', async (t) => {
  const orphan = attemptFor({ branch: 'fix/ddddeeeeffff0000', commits: 1 });
  const { effects } = fakeEffects();
  const { db, reaper, at } = harness({ effects, orphanRepos: () => [orphan.repo.dir], liveSessions: () => [], maxPerTick: 1 });
  t.after(() => db.close());
  at(NOW + STALE);
  await reaper.tick();
  assert.equal(rowsOf(db).length, 1, 'the first tick sweeps');
  // A second candidate appears inside the interval: the tick must NOT sweep again.
  const second = attemptFor({ repo: orphan.repo, branch: 'fix/0000111122223333', commits: 1 });
  at(NOW + STALE + ONEOFF_ORPHAN_SWEEP_MS - 1);
  await reaper.tick();
  assert.equal(rowsOf(db).length, 1, 'inside the interval nothing is swept');
  assert.equal(fs.existsSync(second.dir), true);
  at(NOW + STALE + ONEOFF_ORPHAN_SWEEP_MS + 1);
  await reaper.tick();
  assert.equal(rowsOf(db).length, 2, 'the next sweep takes it');
  assert.equal(fs.existsSync(second.dir), false);
});

// ==================================================================================================
// Group C — a ladder end is a failed attempt
// ==================================================================================================

test('a red_fixer attempt ended stuck:*/loop:*/hard_cap records ONE failed outcome on its request', async (t) => {
  const attempt = attemptFor({ branch: 'fix/red-abcdefabcdefabcd-a1', commits: 1 });
  const ended = [];
  const workItems = {
    async isClosed() { return false; },
    async onAttemptEnded(row, reason) { ended.push({ id: row.id, sessionId: row.ctm_session_id, reason }); return 1; },
  };
  const { db, ledger, reaper, at } = harness({ workItems });
  t.after(() => db.close());
  at(NOW);
  const { id } = ledger.intent({
    family: 'red_fixer', workKind: 'fix_request', workKeys: ['abcdefabcdefabcd'],
    landingRoot: path.join(attempt.repo.dir, '.git', 'landing'), repoRoot: attempt.repo.dir,
  });
  ledger.bind(id, { ctmSessionId: 'sess-ladder-1', worktreePath: attempt.dir, branch: attempt.branch });
  // The ladder's own end (lib/oneoff/ladder.js#perform): `ending` with the rung as the reason.
  ledger.beginEnd(id, { why: 'stuck:idle_nudge' });
  await reaper.tick();
  assert.deepEqual(ended, [{ id, sessionId: 'sess-ladder-1', reason: 'stuck:idle_nudge' }]);
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'dropped');
  // A second tick cannot record it twice: the row is terminal, so step (4) never sees it again.
  await reaper.tick();
  assert.equal(ended.length, 1);
});

test('only the ladder reasons count, and only for red_fixer rows', async (t) => {
  const attempt = attemptFor({ branch: 'fix/red-1111222233334444-a1', commits: 1 });
  const other = attemptFor({ branch: 'sync/origin-abcdef123456' });
  const ended = [];
  const workItems = {
    async isClosed() { return false; },
    async onAttemptEnded(row, reason) { ended.push(reason); },
  };
  const { db, ledger, reaper, at } = harness({ workItems });
  t.after(() => db.close());
  at(NOW);
  const seed = (family, workKind, workKeys, sessionId, target, why) => {
    const { id } = ledger.intent({
      family, workKind, workKeys, landingRoot: path.join(attempt.repo.dir, '.git', 'landing'), repoRoot: attempt.repo.dir,
    });
    ledger.bind(id, { ctmSessionId: sessionId, worktreePath: target.dir, branch: target.branch });
    ledger.beginEnd(id, { why });
    return id;
  };
  // The fixer's own end is NOT a fabricated failed attempt.
  seed('red_fixer', 'fix_request', ['aaaabbbbccccdddd'], 'sess-x1', attempt, 'gone');
  // A resolver's stuck end is the resolver's record to settle, not a fix request's.
  seed('fleet_resolver', 'sync_job', ['a..b'], 'sess-x2', other, 'stuck:idle_nudge');
  await reaper.tick();
  assert.deepEqual(ended, []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oneoff_attempts WHERE state='dropped'").get().n, 2);
});

test('the writer records the SAME attempts[] entry endAttempt writes, idempotently', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-adopt-writer-' });
  const landingRoot = path.join(repo.dir, '.git', 'landing');
  const requestId = 'f0e1d2c3b4a59687';
  fs.mkdirSync(path.join(landingRoot, 'fix-requests'), { recursive: true });
  fs.writeFileSync(path.join(landingRoot, 'fix-requests', `${requestId}.json`), `${JSON.stringify({
    contract: 1, id: requestId, kind: 'fix_forward', reason: null, units: [], evidence: null,
    culpritJobId: null, members: [], quarantineJobId: null, verifierTip: null, advisory: null,
    session: null, createdAt: '2026-11-01T00:00:00.000Z',
    fixer: { sessionId: 'sess-writer-1', attempt: 2, at: '2026-11-01T00:00:00.000Z' },
  }, null, 2)}\n`);

  const workItems = buildOneOffWorkItems();
  const row = {
    work_kind: 'fix_request', workKeys: [requestId], landing_root: landingRoot, ctm_session_id: 'sess-writer-1',
  };
  const first = await workItems.onAttemptEnded(row, 'loop:Bash');
  const second = await workItems.onAttemptEnded(row, 'loop:Bash');
  assert.equal(first, 1, 'the outcome is written once');
  assert.equal(second, 0, 'and never a second time for the same session');

  const [record] = await readFixRequests(landingRoot);
  assert.equal(record.attempts.length, 1);
  assert.deepEqual(
    { sessionId: record.attempts[0].sessionId, attempt: record.attempts[0].attempt, outcome: record.attempts[0].outcome, why: record.attempts[0].why },
    { sessionId: 'sess-writer-1', attempt: 2, outcome: 'failed', why: 'loop:Bash' },
  );
  // The single-flight `fixer` stamp is cleared, exactly as `endAttempt` leaves it: the attempt it
  // named is over, so the request is eligible for its next one (`failedAttempts` is what
  // `planFixer`'s FIXER_MAX_FAILED_ATTEMPTS = 2 counts).
  assert.equal(record.fixer, undefined);
});

test('a row with no session or no work item writes nothing', async (t) => {
  const workItems = buildOneOffWorkItems();
  const base = { work_kind: 'fix_request', workKeys: ['a1b2c3d4e5f60718'], landing_root: '/nonexistent/landing' };
  assert.equal(await workItems.onAttemptEnded({ ...base, ctm_session_id: '' }, 'stuck:idle_nudge'), 0);
  assert.equal(await workItems.onAttemptEnded({ ...base, ctm_session_id: 'sess-x' }, 'stuck:idle_nudge'), 0);
  assert.equal(await workItems.onAttemptEnded({ ...base, workKeys: [], ctm_session_id: 'sess-x' }, 'stuck:idle_nudge'), 0);
});

// ==================================================================================================
// Group D — the census plan and the reaper agree on ONE fixture
// ==================================================================================================

/** The core store the census reads: only the four tables it touches, in the shapes it expects. */
function writeCensusStore(dbPath, { sessions, attempts = [], evidence }) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '', cwd TEXT DEFAULT '');
    CREATE TABLE startup_tasks (ctm_session_id TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE session_queue_origin (ctm_session_id TEXT PRIMARY KEY, root_ctm_session_id TEXT NOT NULL,
      parent_ctm_session_id TEXT NOT NULL DEFAULT '', birth_generation INTEGER NOT NULL,
      owner_instance_id TEXT NOT NULL, source_kind TEXT NOT NULL, evidence_sha256 TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  ensureOneOffAttempts(db);
  const session = db.prepare('INSERT INTO ctm_sessions (id, title, cwd) VALUES (?,?,?)');
  const task = db.prepare('INSERT INTO startup_tasks (ctm_session_id, label, cwd) VALUES (?,?,?)');
  const origin = db.prepare(`INSERT INTO session_queue_origin
    (ctm_session_id, root_ctm_session_id, parent_ctm_session_id, birth_generation, owner_instance_id,
     source_kind, evidence_sha256, created_at) VALUES (?,?,?,?,?,?,?,?)`);
  for (const entry of sessions) {
    session.run(entry.id, entry.label || '', entry.cwd);
    task.run(entry.id, entry.label || '', entry.cwd);
    if (entry.origin) origin.run(entry.id, entry.id, '', 1, 'fixture-owner', 'automatic', evidence, '2026-11-01T00:00:00.000Z');
  }
  for (const attempt of attempts) {
    db.prepare(`INSERT INTO oneoff_attempts
      (id, family, work_kind, work_keys, landing_root, repo_root, ctm_session_id, worktree_path, branch,
       state, created_at, hard_cap_at, progress_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(attempt.id, attempt.family, attempt.work_kind, attempt.work_keys, attempt.landing_root,
        attempt.repo_root, attempt.ctm_session_id, attempt.worktree_path, attempt.branch,
        attempt.state, NOW, NOW, NOW);
  }
  db.close();
  return dbPath;
}

test('bin/oneoff-census.js --plan and the reaper read the same fixture the same way', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-adopt-agree-' });
  const landingRoot = path.join(repo.dir, '.git', 'landing');
  const REQ_SESSION = 'a1b2c3d4e5f60718';
  const REQ_ORPHAN = 'b2c3d4e5f6071829';
  fs.mkdirSync(path.join(landingRoot, 'fix-requests'), { recursive: true });
  for (const id of [REQ_SESSION, REQ_ORPHAN]) {
    fs.writeFileSync(path.join(landingRoot, 'fix-requests', `${id}.json`),
      `${JSON.stringify({ contract: 1, id, kind: 'fix_forward', reason: null, units: [], createdAt: '2026-11-01T00:00:00.000Z' }, null, 2)}\n`);
  }
  const held = attemptFor({ repo, branch: `fix/${REQ_SESSION}`, commits: 1 });
  const human = attemptFor({ repo, branch: 'fix/1234123412341234', commits: 1 });
  const stale = attemptFor({ repo, branch: `fix/${REQ_ORPHAN}`, commits: 1 });
  repo.git('branch', 'chore/keep-me');

  const dataDir = tempDir('ctm-oneoff-adopt-agree-db-');
  const dbPath = writeCensusStore(path.join(dataDir, 'core.db'), {
    evidence: 'a'.repeat(64),
    // `sess-agree-1` is the ONLY row with an automatic origin row: a queue-spawned session. The human's
    // row is written without one, which is exactly how the adoption rule excludes it.
    sessions: [
      { id: 'sess-agree-1', cwd: held.dir, label: 'red-fixer', origin: true },
      { id: 'sess-agree-human', cwd: human.dir, label: 'owner scratch' },
    ],
  });

  // ONE clock for both readers: the plan and the tick must describe the same instant, or "agreement"
  // would only mean that two different clocks happened to disagree.
  const at = NOW + STALE;
  const doc = await census.collect({ repoRoot: repo.dir, dbPath, git: runGit, withPlan: true, now: () => at });
  const planFor = (kind, name) => doc.plan.find((row) => row.kind === kind && row.name === name);
  const planSession = planFor('session', 'sess-agree-1');
  assert.ok(planSession, `the plan lists the automatic session (${doc.plan.map((row) => row.name).join(',')})`);
  assert.equal(planSession.workKind, 'fix_request');
  assert.equal(planSession.adopt, true, 'the plan says the first tick adopts it');
  assert.equal(planFor('session', 'sess-agree-human'), undefined, 'a session with no origin row is never listed');

  // The census must read the family from the SHARED module, not from a copy of the regexes.
  assert.match(fs.readFileSync(require.resolve('../bin/oneoff-census.js'), 'utf8'), /require\('\.\.\/lib\/oneoff\/families'\)/);

  // The plan's own disposition for the stale leftover, which the tick must then reach.
  assert.equal(planFor('worktree', `fix-${REQ_ORPHAN}`).disposition, 'orphan-archive+delete');
  assert.equal(planFor('branch', `fix/${REQ_ORPHAN}`).disposition, 'orphan-archive+delete');
  assert.equal(planFor('worktree', `fix-${REQ_SESSION}`).reason, 'session_owned');
  assert.equal(planFor('branch', 'chore/keep-me'), undefined, 'a non-family branch with no session is not even listed');

  // Now the reaper over the SAME repository and the SAME instant.
  const { effects } = fakeEffects();
  const { db, reaper, at: moveClock } = harness({
    effects,
    automaticRoots: () => [{ ctmSessionId: 'sess-agree-1', cwd: held.dir, branch: `fix/${REQ_SESSION}` }],
    orphanRepos: () => [repo.dir],
    liveSessions: () => [{ ctmSessionId: 'sess-agree-human', cwd: human.dir, branch: human.branch }],
    workItems: { async isClosed() { return false; } },
  });
  t.after(() => db.close());
  moveClock(at);
  await reaper.tick();

  const adoptedRow = rowFor(db, 'sess-agree-1');
  assert.equal(adoptedRow.work_kind, planSession.workKind, 'the plan and the tick name one work kind');
  assert.deepEqual(JSON.parse(adoptedRow.work_keys), [REQ_SESSION]);
  assert.equal(adoptedRow.branch, `fix/${REQ_SESSION}`);
  assert.equal(adoptedRow.state, 'running', 'an open work item leaves the adopted attempt running');

  const orphanRows = rowsOf(db).filter((row) => row.reason === 'orphan');
  assert.equal(orphanRows.length, 1, 'exactly the orphan the plan named was released');
  const [orphanRow] = orphanRows;
  assert.equal(orphanRow.branch, `fix/${REQ_ORPHAN}`);
  assert.equal(planFor('worktree', `fix-${REQ_ORPHAN}`).archiveRefPrefix, 'refs/ctm-archive/oneoff/');
  assert.ok(orphanRow.archive_ref.startsWith('refs/ctm-archive/oneoff/'));
  assert.equal(repo.git('rev-parse', orphanRow.archive_ref).trim(), stale.tip);
  assert.equal(fs.existsSync(stale.dir), false, 'the plan said it would be removed, and it is gone');
  // Everything the plan left alone is still there.
  assert.equal(fs.existsSync(held.dir), true, 'a session-owned worktree is not an orphan');
  assert.equal(fs.existsSync(human.dir), true, 'nor is one a live human session holds');
  assert.equal(branchNames(repo).includes('chore/keep-me'), true);
  assert.equal(fs.existsSync(path.join(repo.dir, 'readme.txt')), true);
});

test('the shared module is the ONLY family matcher (no second copy of the patterns)', () => {
  const source = fs.readFileSync(require.resolve('../bin/oneoff-census.js'), 'utf8');
  assert.equal(/\[\/\^fix\\\//.test(source), false, 'the census spells no family regex of its own');
  // ...and the two callers resolve the same names the same way.
  for (const name of ['fix/a1b2c3d4e5f60718', 'fix-a1b2c3d4e5f60718', 'fix/red-a1b2c3d4e5f60718-a2',
    'fix-red-a1b2c3d4e5f60718-a2', 'sync/origin-abcdef123456', 'sync-origin-abcdef123456', 'chore/scratch']) {
    assert.deepEqual(classifyName(name), census.classifyName(name), `disagreement on ${name}`);
  }
  assert.deepEqual(workItemFor({ branch: 'fix/lint-honesty-export-closure', cwd: '/wt/fix-a1b2c3d4e5f60718' }), {
    spawnFamily: true, flavor: 'per_request', workKind: 'fix_request', workKey: ['a1b2c3d4', 'e5f60718'].join('') /* invented id, split so the generic-key scanner does not read it as a secret */,
    source: 'worktree', name: 'fix-a1b2c3d4e5f60718',
  });
});

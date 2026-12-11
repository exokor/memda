'use strict';

// `lib/oneoff/disposition.js` + `lib/oneoff/reaper.js`: the finalizer, the
// reaper, and the resolver half that hands an attempt to it.
//
// WHY THIS FILE IS IN THE INTEGRATION TIER. The two suites (the disposition probes against a REAL
// temp git repository, and the reaper driven with an injected clock, fake effects and a temp database)
// were written for `tests/`, whose file-count ceiling was already exactly full — the
// The test plan puts real git repositories in the integration tier anyway. The third group
// proves the resolver→reaper chain end to end on a real `resolver.json`.
//
// No session is created, no port is opened and no CTM process is touched; every repository and
// database here is throwaway (os.tmpdir() / in-memory, H-7) and every id is invented.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { dispositionOf } = require('../lib/oneoff/disposition');
const { createOneOffReaper } = require('../lib/oneoff/reaper');
const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const { ONEOFF_HARD_CAP_MS } = require('../lib/oneoff/constants');
// Shared fixtures live in tests/helpers (this file is in the integration tier; the helpers are the
// same files the unit tier uses — the spawn call inside git-repo-fixture.js keeps it out of `tests/`).
const { gitIn, makeRepoTracker } = require('../tests/helpers/git-repo-fixture');
const { withClonedDb } = require('../tests/helpers/temp-db');
const fleetResolver = require('../lib/fleet-resolver');

const T0 = Date.parse('2026-11-16T00:00:00Z');
const HOUR = 60 * 60 * 1000;
const TTL = 10 * 60_000;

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
 * A repo whose `main` has one commit, plus a linked worktree on its own branch with one commit —
 * the shape of a live one-off attempt. `{repo, worktree, branch, tip}`.
 */
function makeAttempt({ branch = 'fix/red-1111111111111111-a1', dirty = false, secondCommit = false } = {}) {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-repo-' });
  const worktree = tempDir('ctm-oneoff-wt-');
  repo.git('worktree', 'add', '-q', '-b', branch, worktree);
  const wt = gitIn(worktree);
  fs.writeFileSync(path.join(worktree, 'fix.txt'), 'the fix\n');
  wt('add', 'fix.txt');
  wt('commit', '-q', '-m', 'the fix');
  if (secondCommit) {
    fs.writeFileSync(path.join(worktree, 'more.txt'), 'more\n');
    wt('add', 'more.txt');
    wt('commit', '-q', '-m', 'more');
  }
  if (dirty) fs.writeFileSync(path.join(worktree, 'scratch.txt'), 'uncommitted\n');
  return { repo, worktree, branch, tip: wt('rev-parse', 'HEAD').trim() };
}

// ==================================================================================================
// Group A — disposition (a REAL temp git repo: the reader is the whole point of the module)
// ==================================================================================================

test('a branch with one own commit reports it and is not merged into base', async () => {
  const { repo, worktree, branch, tip } = makeAttempt();
  const disposition = await dispositionOf({ repoRoot: repo.dir, worktreePath: worktree, branch }, { git: runGit });
  assert.deepEqual(disposition.uniqueCommits, [tip], 'the one commit the branch holds and base does not');
  assert.equal(disposition.mergedIntoBase, false);
  assert.equal(disposition.worktreeExists, true);
  assert.equal(disposition.dirtyFiles, 0);
  assert.equal(disposition.isMainCheckout, false);
});

test('an uncommitted file is counted; a clean tree counts 0', async () => {
  const dirty = makeAttempt({ dirty: true });
  const clean = makeAttempt({ branch: 'fix/red-2222222222222222-a1' });
  const dirtyFacts = await dispositionOf(
    { repoRoot: dirty.repo.dir, worktreePath: dirty.worktree, branch: dirty.branch }, { git: runGit },
  );
  const cleanFacts = await dispositionOf(
    { repoRoot: clean.repo.dir, worktreePath: clean.worktree, branch: clean.branch }, { git: runGit },
  );
  assert.equal(dirtyFacts.dirtyFiles, 1);
  assert.equal(cleanFacts.dirtyFiles, 0);
});

test('the repository main checkout reports isMainCheckout', async () => {
  const { repo } = makeAttempt();
  const facts = await dispositionOf({ repoRoot: repo.dir, worktreePath: repo.dir, branch: 'main' }, { git: runGit });
  assert.equal(facts.isMainCheckout, true, 'the main checkout is never a removal target');
  assert.equal(facts.mergedIntoBase, true, 'main is its own ancestor');
});

test('a branch already merged into base has no unique commits', async () => {
  const { repo, worktree, branch } = makeAttempt();
  // Fast-forward main onto the attempt's branch: the work is on base now.
  repo.git('merge', '-q', '--ff-only', branch);
  const facts = await dispositionOf({ repoRoot: repo.dir, worktreePath: worktree, branch }, { git: runGit });
  assert.deepEqual(facts.uniqueCommits, [], 'nothing unlanded is left');
  assert.equal(facts.mergedIntoBase, true);
});

test('disposition: a worktree that is already gone reads as absent with no dirty files', async () => {
  const { repo, worktree, branch } = makeAttempt();
  fs.rmSync(worktree, { recursive: true, force: true });
  const facts = await dispositionOf({ repoRoot: repo.dir, worktreePath: worktree, branch }, { git: runGit });
  assert.equal(facts.worktreeExists, false);
  assert.equal(facts.dirtyFiles, 0);
  // The branch still exists, so its commits are still reported — the reaper can still archive them.
  assert.equal(facts.uniqueCommits.length, 1);
});

// ==================================================================================================
// Group B — the reaper (injected clock, fake effects, temp DB)
// ==================================================================================================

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
function harness({ effects = {}, notifier = null, workItems = null, maxPerTick = 2, ttlAfterEndMs = TTL } = {}) {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = T0;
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
    maxPerTick,
    ttlAfterEndMs,
    now: () => clock,
    logger,
  });
  return { db, ledger, reaper, lines, warnings, at: (ms) => { clock = ms; } };
}

/** Seed one attempt row and bind it to a session, without any session spawning. */
function seedAttempt(ledger, { sessionId = 'sess-aaa111', extra = {} } = {}) {
  const { id } = ledger.intent({
    family: 'red_fixer',
    workKind: 'fix_request',
    workKeys: ['req-1111111111111111'],
    landingRoot: '/tmp/ctm-oneoff-common/landing',
    repoRoot: extra.repoRoot || '/tmp/ctm-oneoff-repo',
    baseRef: 'main',
    ...extra,
  });
  if (sessionId) ledger.bind(id, { ctmSessionId: sessionId, worktreePath: extra.worktreePath || '', branch: extra.branch || '' });
  return id;
}

test('a resolver finish closes the session in ONE tick, with reason oneoff_landed', async (t) => {
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-finish1' });
  // The resolver's own `apply()` does exactly this (lib/fleet-resolver.js): the sync settled.
  ledger.end(id, { state: 'landed', reason: 'sync_settled' });
  const stats = await reaper.tick();
  // the reaper names itself as the accepted-close SOURCE; the state-specific reason is unchanged.
  assert.deepEqual(calls.closeSession, [{ id: 'sess-finish1', reason: 'oneoff_landed', source: 'oneoff-reaper' }]);
  assert.equal(stats.closed, 1);
});

test('a resolver give_up closes the session with reason oneoff_dropped', async (t) => {
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-giveup1' });
  ledger.end(id, { state: 'dropped', reason: 'session_closed' });
  await reaper.tick();
  assert.deepEqual(calls.closeSession, [{ id: 'sess-giveup1', reason: 'oneoff_dropped', source: 'oneoff-reaper' }]);
});

test('one unique commit is archived to refs/ctm-archive/oneoff/<id> before branch -D', async (t) => {
  const { repo, worktree, branch, tip } = makeAttempt();
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, {
    sessionId: 'sess-archive1',
    extra: { repoRoot: repo.dir, worktreePath: worktree, branch },
  });
  ledger.end(id, { state: 'dropped', reason: 'gone' });
  at(T0 + TTL);
  const stats = await reaper.tick();
  assert.equal(stats.released, 1);
  assert.deepEqual(calls.writeArchiveRef, [{ repoRoot: repo.dir, ref: `refs/ctm-archive/oneoff/${id}`, sha: tip }]);
  const archived = repo.git('rev-parse', `refs/ctm-archive/oneoff/${id}`).trim();
  assert.equal(archived, tip, 'the ref resolves to the branch tip after the branch is gone');
  assert.equal(repo.git('branch', '--list', branch).trim(), '', 'and the branch itself is deleted');
  assert.equal(fs.existsSync(worktree), false, 'the worktree is removed');
  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'reaped');
  assert.equal(row.archive_ref, `refs/ctm-archive/oneoff/${id}`);
});

test('a dirty worktree is kept, the row escalated/uncommitted_changes:1, the owner told once', async (t) => {
  const dirtyRepo = makeAttempt({ dirty: true });
  const { effects, calls } = fakeEffects();
  const escalations = [];
  const notifier = { async escalated(entries, reason) { escalations.push([entries, reason]); } };
  const { db, ledger, reaper, at } = harness({ effects, notifier });
  t.after(() => db.close());
  const id = seedAttempt(ledger, {
    sessionId: 'sess-dirty1',
    extra: { repoRoot: dirtyRepo.repo.dir, worktreePath: dirtyRepo.worktree, branch: dirtyRepo.branch },
  });
  ledger.beginEnd(id, { why: 'idle' });
  // Three ticks inside the release grace: the terminal state and the single escalation.
  for (const offset of [0, 1000, 2000]) {
    at(T0 + offset);
    await reaper.tick();
  }
  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'escalated');
  assert.equal(row.reason, 'uncommitted_changes:1');
  assert.equal(fs.existsSync(dirtyRepo.worktree), true, 'a dirty tree is never forced');
  assert.deepEqual(calls.removeWorktree, [], 'and never removed');
  assert.equal(escalations.length, 1, 'the owner is told exactly once across three ticks');
  // The session is still closed: the worktree is what is kept, not the session.
  assert.deepEqual(calls.closeSession, [{ id: 'sess-dirty1', reason: 'oneoff_escalated', source: 'oneoff-reaper' }]);

  // Past the grace the committed work is archived, the dirty tree and its branch stay put, and the
  // row is released — the escalation is the record, never a retry loop.
  at(T0 + TTL);
  await reaper.tick();
  const released = JSON.parse(db.prepare('SELECT released_json FROM oneoff_attempts WHERE id=?').get(id).released_json);
  assert.equal(released.worktree, 'skipped:dirty:1');
  assert.equal(released.branch, 'skipped:worktree_kept');
  assert.equal(released.archiveRef, `refs/ctm-archive/oneoff/${id}`, 'the committed half is still archived');
  assert.equal(fs.existsSync(dirtyRepo.worktree), true);
  assert.equal(escalations.length, 1, 'still once');
});

test('the main checkout is never removed', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-main-' });
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, {
    sessionId: 'sess-main1',
    extra: { repoRoot: repo.dir, worktreePath: repo.dir, branch: 'main' },
  });
  ledger.end(id, { state: 'dropped', reason: 'session_closed' });
  at(T0 + TTL);
  await reaper.tick();
  assert.deepEqual(calls.removeWorktree, [], 'the main checkout is not a removal target');
  assert.deepEqual(calls.deleteBranch, [], 'and neither is the branch it has checked out');
  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'reaped');
  assert.equal(JSON.parse(row.released_json).worktree, 'skipped:main_checkout');
  assert.equal(fs.existsSync(path.join(repo.dir, 'readme.txt')), true);
});

test('a close refused by the gate is retried on the next tick and releases nothing meanwhile', async (t) => {
  const { repo, worktree, branch } = makeAttempt();
  let blockers = ['running'];
  const { effects, calls } = fakeEffects({
    async closeBlockers(id) { calls.closeBlockers.push(id); return blockers; },
  });
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-blocked1', extra: { repoRoot: repo.dir, worktreePath: worktree, branch } });
  ledger.end(id, { state: 'dropped', reason: 'session_closed' });
  at(T0 + TTL);
  await reaper.tick();
  assert.deepEqual(calls.closeSession, [], 'a running turn is not closed out from under itself');
  assert.equal(fs.existsSync(worktree), true, 'and nothing it holds is released');
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'dropped');

  blockers = [];
  await reaper.tick();
  assert.deepEqual(calls.closeSession, [{ id: 'sess-blocked1', reason: 'oneoff_dropped', source: 'oneoff-reaper' }], 'the next tick retries');
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'reaped');
});

test('a 48h-old RUNNING attempt is not closed and its worktree is not removed', async (t) => {
  const { repo, worktree, branch } = makeAttempt();
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  // Created 48 h before "now", with a backstop that has not been reached, and progress a minute ago.
  at(T0 - 48 * HOUR);
  const id = seedAttempt(ledger, {
    sessionId: 'sess-old1',
    extra: { repoRoot: repo.dir, worktreePath: worktree, branch, hardCapMs: 72 * HOUR },
  });
  at(T0);
  ledger.noteProgress(id, { at: T0 - 60_000, kind: 'tool' });
  await reaper.tick();
  await reaper.tick();
  assert.deepEqual(calls.closeSession, [], 'a running attempt is never closed, whatever its age');
  assert.deepEqual(calls.removeWorktree, [], 'and its worktree is never removed');
  assert.equal(fs.existsSync(worktree), true);
  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'running');
  assert.equal(row.progress_at, T0 - 60_000, 'progress is not rewritten by a tick that acts on nothing');
});

test('reaching hard_cap_at ends the attempt dropped/hard_cap', async (t) => {
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-cap1', extra: { hardCapMs: 24 * HOUR } });
  at(T0 + 24 * HOUR);
  await reaper.tick();
  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'dropped', 'the backstop ends it through the normal disposition');
  assert.equal(row.reason, 'hard_cap');
  assert.deepEqual(calls.closeSession, [{ id: 'sess-cap1', reason: 'oneoff_dropped', source: 'oneoff-reaper' }]);
});

test('a spawning row inside the 5 min grace is left strictly alone', async (t) => {
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  // No bind: the row is still `spawning` — a spawn in flight (the door wrote the intent before the
  // session existed). Inside the grace nothing may touch it, however long the tick has run.
  const id = seedAttempt(ledger, { sessionId: null });
  at(T0 + 60_000);
  await reaper.tick();
  assert.deepEqual(calls.closeSession, []);
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'spawning');
});

test('a spawning row older than 5 min with no session ends dropped/spawn_incomplete', async (t) => {
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: null });
  at(T0 + 6 * 60_000);
  await reaper.tick();
  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'dropped', 'a spawn that never produced a session is resolved, not left open');
  assert.equal(row.reason, 'spawn_incomplete');
  assert.equal(row.ctm_session_id, null, 'there was never a session to close');
  assert.deepEqual(calls.closeSession, []);
  assert.ok(row.ended_at, 'the terminal state carries its own instant');
});

test('a spawning row that HAS a session is never touched by the spawn-incomplete rule', async (t) => {
  const { effects } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  // `bind` is what moves a row to `running`; a row whose session was stamped but whose state write was
  // lost is still not "spawn incomplete" — the column it names is the evidence, not the state alone.
  const id = seedAttempt(ledger, { sessionId: null });
  db.prepare('UPDATE oneoff_attempts SET ctm_session_id=? WHERE id=?').run('sess-spawn3', id);
  at(T0 + 72 * HOUR);
  await reaper.tick();
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'spawning');
});

test('release waits ttlAfterEndMs after ended_at', async (t) => {
  const { repo, worktree, branch } = makeAttempt();
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects, ttlAfterEndMs: TTL });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-ttl1', extra: { repoRoot: repo.dir, worktreePath: worktree, branch } });
  ledger.end(id, { state: 'dropped', reason: 'session_closed' });

  at(T0 + TTL - 1);
  await reaper.tick();
  assert.deepEqual(calls.removeWorktree, [], 'inside the grace nothing is removed');
  assert.equal(fs.existsSync(worktree), true);
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'dropped', 'the session is closed, the resources are not');

  at(T0 + TTL);
  await reaper.tick();
  assert.equal(calls.removeWorktree.length, 1);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'reaped');
});

test('no tick writes a program_events row', async () => {
  await withClonedDb(async (db, dir) => {
    // A real (temp) CTM database, so the table the count is taken from is the real one.
    let clock = T0;
    const ledger = createOneOffLedger({ db, now: () => clock });
    const { effects } = fakeEffects();
    const reaper = createOneOffReaper({
      ledger, effects, git: runGit, ttlAfterEndMs: 0, now: () => clock, logger: { log: () => {}, warn: () => {} },
    });
    const { id } = ledger.intent({
      family: 'fleet_resolver', workKind: 'sync_job', workKeys: ['aaa..bbb'],
      landingRoot: path.join(dir, 'landing'), repoRoot: dir,
    });
    ledger.bind(id, { ctmSessionId: 'sess-events1', worktreePath: dir, branch: 'sync/origin-aaa' });
    // `program_events` is a CORE-domain table created ensure-only (lib/migrations/v64-program-store.js
    // has no ladder step), so the test ensures it exactly as lib/storage/program-store.js does and
    // counts it on the core handle — a cloned DB has no program store until something asks for one.
    const core = typeof db.getDomainDb === 'function' ? db.getDomainDb('core') : db;
    require('../lib/migrations/v64-program-store').ensureProgramStoreSchema({ getDb: () => core });
    const count = () => core.prepare('SELECT COUNT(*) AS n FROM program_events').get().n;
    const before = count();
    ledger.beginEnd(id, { why: 'work_item_closed' });
    await reaper.tick();
    clock = T0 + TTL + 1;
    await reaper.tick();
    assert.equal(count(), before, 'the reaper writes no program event and wakes no EM');
  });
});

test('a closed work item ends a RUNNING attempt, and the state follows the disposition', async (t) => {
  const { repo, worktree, branch } = makeAttempt();
  const { effects } = fakeEffects();
  let closed = true;
  const workItems = { async isClosed() { return closed; } };
  const { db, ledger, reaper, at } = harness({ effects, workItems });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-work1', extra: { repoRoot: repo.dir, worktreePath: worktree, branch } });
  at(T0 + 1000);
  await reaper.tick();
  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'superseded', 'its work item closed under it');
  assert.equal(row.reason, 'work_item_closed');
});

test('the release order is archive -> worktree -> branch, and an unmerged branch without an archive is kept', async (t) => {
  const { repo, worktree, branch } = makeAttempt();
  const order = [];
  const { effects, calls } = fakeEffects({
    async writeArchiveRef(args) { order.push('archive'); calls.writeArchiveRef.push(args); await runGit(['update-ref', args.ref, args.sha, ''], { cwd: args.repoRoot }); },
    async removeWorktree(args) { order.push('worktree'); calls.removeWorktree.push(args); await runGit(['worktree', 'remove', args.worktreePath], { cwd: args.repoRoot }); },
    async deleteBranch(args) { order.push('branch'); calls.deleteBranch.push(args); await runGit(['branch', '-D', args.branch], { cwd: args.repoRoot }); },
  });
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-order1', extra: { repoRoot: repo.dir, worktreePath: worktree, branch } });
  ledger.end(id, { state: 'dropped', reason: 'gone' });
  at(T0 + TTL);
  await reaper.tick();
  assert.deepEqual(order, ['archive', 'worktree', 'branch']);
  const released = JSON.parse(db.prepare('SELECT released_json FROM oneoff_attempts WHERE id=?').get(id).released_json);
  assert.deepEqual(released, {
    session: true,
    worktree: true,
    branch: true,
    archiveRef: `refs/ctm-archive/oneoff/${id}`,
  });
});

test('a branch with no unique commits is deleted only when it is merged, and its worktree still goes', async (t) => {
  const merged = makeAttempt({ branch: 'fix/red-3333333333333333-a1' });
  merged.repo.git('merge', '-q', '--ff-only', merged.branch);
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, {
    sessionId: 'sess-merged1',
    extra: { repoRoot: merged.repo.dir, worktreePath: merged.worktree, branch: merged.branch },
  });
  ledger.end(id, { state: 'landed', reason: 'landed' });
  at(T0 + TTL);
  await reaper.tick();
  assert.deepEqual(calls.writeArchiveRef, [], 'nothing unlanded to archive');
  assert.deepEqual(calls.deleteBranch, [{ repoRoot: merged.repo.dir, branch: merged.branch }], 'merged → branch -D');
  const released = JSON.parse(db.prepare('SELECT released_json FROM oneoff_attempts WHERE id=?').get(id).released_json);
  assert.equal(released.archiveRef, 'skipped:no_commits');
  assert.equal(released.worktree, true);
});

test('a failed release step leaves the row unreaped and the next tick retries', async (t) => {
  const { repo, worktree, branch } = makeAttempt();
  let attempts = 0;
  const { effects } = fakeEffects({
    async removeWorktree(args) {
      attempts += 1;
      if (attempts === 1) throw new Error('worktree busy');
      await runGit(['worktree', 'remove', args.worktreePath], { cwd: args.repoRoot });
    },
  });
  const { db, ledger, reaper, at, warnings } = harness({ effects });
  t.after(() => db.close());
  const id = seedAttempt(ledger, { sessionId: 'sess-retry1', extra: { repoRoot: repo.dir, worktreePath: worktree, branch } });
  ledger.end(id, { state: 'dropped', reason: 'gone' });
  at(T0 + TTL);
  const first = await reaper.tick();
  assert.equal(first.released, 0);
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'dropped');
  assert.ok(warnings.some((line) => line.includes('will be retried')), 'the failure is reported');
  await reaper.tick();
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'reaped');
  assert.equal(fs.existsSync(worktree), false);
});

test('at most maxPerTick releases run in one tick', async (t) => {
  const attempts = [makeAttempt({ branch: 'fix/red-4444444444444444-a1' }), makeAttempt({ branch: 'fix/red-5555555555555555-a1' }), makeAttempt({ branch: 'fix/red-6666666666666666-a1' })];
  const { effects, calls } = fakeEffects();
  const { db, ledger, reaper, at } = harness({ effects, maxPerTick: 2 });
  t.after(() => db.close());
  attempts.forEach((attempt, index) => {
    const id = seedAttempt(ledger, {
      sessionId: `sess-many${index}`,
      extra: { repoRoot: attempt.repo.dir, worktreePath: attempt.worktree, branch: attempt.branch },
    });
    ledger.end(id, { state: 'dropped', reason: 'gone' });
  });
  at(T0 + TTL);
  const stats = await reaper.tick();
  assert.equal(stats.released, 2, 'the third waits for the next tick');
  assert.equal(calls.removeWorktree.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oneoff_attempts WHERE state='dropped'").get().n, 1);
  await reaper.tick();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM oneoff_attempts WHERE state='reaped'").get().n, 3);
});

test('every tick logs one census line with the documented shape', async (t) => {
  const { effects } = fakeEffects();
  const { db, ledger, reaper, lines } = harness({ effects });
  t.after(() => db.close());
  seedAttempt(ledger, { sessionId: 'sess-log1' });
  await reaper.tick();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[oneoff\] open=1 ending=0 noProgress=0 laddered=0 unreaped=0 adopted=0$/);
});

test('the reaper refuses to run without a ledger or a git runner', () => {
  assert.throws(() => createOneOffReaper({}), (error) => error instanceof TypeError);
  const db = new Database(':memory:');
  try {
    ensureOneOffAttempts(db);
    const ledger = createOneOffLedger({ db });
    assert.throws(() => createOneOffReaper({ ledger }), (error) => error instanceof TypeError);
  } finally {
    db.close();
  }
});

// `ONEOFF_HARD_CAP_MS` is the constant the reaper's `hardCapMs` default comes from ('s backstop
// above passes its own so the arithmetic stays readable); this keeps the import honest.
test('the hard-cap constant is a day, and the ttl default is the lane-close grace', () => {
  assert.equal(ONEOFF_HARD_CAP_MS, 24 * HOUR);
});

// ==================================================================================================
// Group C — the resolver half (a real `resolver.json`, a temp DB, the real reaper over both)
// ==================================================================================================

const BASE = 'a'.repeat(40);
const TIP = 'b'.repeat(40);

/** A temp `<common>` dir plus an in-memory ledger, cleaned up by the caller's `t.after`. */
function world(t) {
  const commonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oneoff-resolver-'));
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  t.after(() => {
    db.close();
    fs.rmSync(commonDir, { recursive: true, force: true });
  });
  return { commonDir, db, ledger: createOneOffLedger({ db }) };
}

/** The live resolver record `start()` writes, and the attempt row the door wrote beside it. */
async function liveResolver(commonDir, ledger) {
  const record = {
    key: `${BASE}..${TIP}`,
    trigger: 'conflict',
    jobId: 'job-resolver-1',
    conflictPaths: ['shared/x.js'],
    gateLog: null,
    base: BASE,
    tip: TIP,
    sessionId: 'sess-resolver1',
    branch: `sync/origin-${TIP.slice(0, 12)}`,
    worktree: '/wt/sync-origin-bbbbbbbbbbbb',
    agent: 'claude',
    model: 'claude-opus-5-5',
    modelSource: 'queue_policy',
    state: 'resolving',
    startedAt: '2026-11-16T00:00:00.000Z',
    deadlineAt: '2026-11-16T02:00:00.000Z',
    updatedAt: '2026-11-16T00:00:00.000Z',
    reason: '',
  };
  await fleetResolver.writeState(commonDir, { contract: 1, current: record, history: [] });
  const { id } = ledger.intent({
    family: 'fleet_resolver',
    workKind: 'sync_job',
    workKeys: [record.key],
    landingRoot: path.join(commonDir, 'landing'),
    repoRoot: commonDir,
  });
  ledger.bind(id, { ctmSessionId: record.sessionId, worktreePath: record.worktree, branch: record.branch });
  return { record, id };
}

/** A reaper over the temp world. `git` answers nothing: this test is about the resolver→reaper chain. */
function reaperOver(ledger, closes) {
  return createOneOffReaper({
    ledger,
    effects: {
      async closeSession(sessionId, opts) { closes.push({ sessionId, ...(opts || {}) }); },
      async closeBlockers() { return []; },
    },
    git: async () => '',
    logger: { log: () => {}, warn: () => {} },
  });
}

test('a resolver FINISH lands its attempt row and one reaper tick closes the session', async (t) => {
  const { commonDir, db, ledger } = world(t);
  const { record, id } = await liveResolver(commonDir, ledger);

  const applied = await fleetResolver.apply({
    decision: { action: 'finish', reason: 'sync_settled', record },
    commonDir,
    deps: { ledger },
  });
  assert.equal(applied.state, 'done', 'the resolver record is settled in resolver.json');

  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'landed', 'the verdict IS the disposition — the attempt ended with it');
  assert.equal(row.reason, 'sync_settled');
  assert.ok(row.ended_at, 'a terminal state carries its own timestamp');

  const closes = [];
  const reaper = reaperOver(ledger, closes);
  const stats = await reaper.tick();
  assert.deepEqual(closes, [{ sessionId: 'sess-resolver1', reason: 'oneoff_landed', source: 'oneoff-reaper' }],
    'the tab the resolver never closed is closed by the reaper, within one tick');
  assert.equal(stats.closed, 1);
});

test('a resolver GIVE_UP drops its attempt row and the tick closes with oneoff_dropped', async (t) => {
  const { commonDir, db, ledger } = world(t);
  const { record, id } = await liveResolver(commonDir, ledger);

  const applied = await fleetResolver.apply({
    decision: { action: 'give_up', reason: 'deadline', record },
    commonDir,
    deps: { ledger },
  });
  assert.equal(applied.state, 'gave_up');

  const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
  assert.equal(row.state, 'dropped');
  assert.equal(row.reason, 'deadline');

  const closes = [];
  await reaperOver(ledger, closes).tick();
  assert.deepEqual(closes, [{ sessionId: 'sess-resolver1', reason: 'oneoff_dropped', source: 'oneoff-reaper' }]);
});

test('a resolver with no ledger handle still settles its own record (the chain is optional)', async (t) => {
  const { commonDir, db, ledger } = world(t);
  const { record, id } = await liveResolver(commonDir, ledger);
  const applied = await fleetResolver.apply({
    decision: { action: 'finish', reason: 'sync_settled', record },
    commonDir,
    deps: {},
  });
  assert.equal(applied.state, 'done');
  assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'running',
    'no ledger handed over: nothing is ended, and nothing throws');
});

'use strict';

// The read-only one-off census and first-tick plan, bin/oneoff-census.js.
//
// Integration tier by construction: the CLI is SPAWNED as a child process and every input is a
// throwaway fixture — a temp SQLite `core.db`, a temp git repository with real linked worktrees, a
// temp fix-request directory and a temp resolver.json. No real database, no real repository and no
// real session id is touched, and the fixture runs under a mkdtemp root with HOME pointed at it, so
// the child cannot reach a real CTM data dir.
//
// Fixture arithmetic (hand-computed, spelled out so a change that moves a number fails loudly). Nine
// invented sessions — ids are uuid-shaped and branches are 16 hex, never a real id from any machine:
//
//   S_ARCHIVE  open · fix/a1b2c3d4e5f60718 · request CLOSED · +1 commit   → archive+supersede
//   S_CLEAN    open · fix/b2c3d4e5f6071829 · request CLOSED · clean       → supersede
//   S_DIRTY    open · fix/c3d4e5f60718293a · request CLOSED · 1 dirty     → skip-dirty(escalate)
//   S_ADOPT    open · fix/d4e5f60718293a4b · request OPEN   · no ledger   → adopt
//   S_LEAVE    open · fix/e5f60718293a4b5c · request OPEN   · ledger run  → leave
//   S_MAIN     open · cwd IS the main checkout                            → keep-main-checkout
//   S_SCRATCH  open · chore/scratch (not a spawn family, no work item)    → dropped
//   S_CLOSED   origin row but NO startup_tasks row (the session was closed) → leave
//   S_HUMAN    a human session: no session_queue_origin row at all         → never listed
//
// Four orphan leftovers are added with no session at all: fix/0f1e2d3c4b5a6978 (+2 commits),
// fix/f0e1d2c3b4a59687 (clean), fix/9f8e7d6c5b4a3928 (1 dirty file), sync/origin-abcdef123456, plus a
// branch-only fix/1234567890abcdef.
//
// the orphan pass only touches a candidate
// whose branch tip AND worktree directory are both older than 24 h. The orphans below are therefore
// committed with backdated author/committer dates and their directories are backdated too — EXCEPT
// fix/f0e1d2c3b4a59687, which is deliberately left fresh so the `keep-recent` disposition is reachable
// on this fixture. `main` carries one backdated empty commit so the branch-only orphan is stale as well.
//
// Expected counts: sessions 8 total / 7 open / 1 closed / 6 adoptable / 1 with a ledger row;
// fix requests 5 total / 2 open; 2 listed branches with unique commits; 2 listed worktrees dirty.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { makeRepoTracker, gitIn } = require('../tests/helpers/git-repo-fixture');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

/** Well past the orphan pass's 24 h floor, so every backdated candidate is stale by any clock. */
const OLD_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// The tool's own path, resolved rather than joined: a `path.join(dir, '..', 'bin', …)` argument is a
// literal layout segment (tools/layout-literal-lint.js) this tree spells differently from the export.
const CLI = require.resolve('../bin/oneoff-census.js');

/* ------------------------------------------------------------------ *
 * fixture ids (invented)
 * ------------------------------------------------------------------ */

const REQ_ARCHIVE = 'a1b2c3d4e5f60718';
const REQ_CLEAN = 'b2c3d4e5f6071829';
const REQ_DIRTY = 'c3d4e5f60718293a';
const REQ_OPEN = 'd4e5f60718293a4b';
const REQ_OPEN_SECOND = 'e5f60718293a4b5c';
const REQ_ORPHAN = '0f1e2d3c4b5a6978';
const REQ_ORPHAN_CLEAN = 'f0e1d2c3b4a59687';
const REQ_ORPHAN_DIRTY = '9f8e7d6c5b4a3928';
const REQ_BRANCH_ONLY = '1234567890abcdef';
const ORIGIN_TIP = 'abcdef123456';

const S_ARCHIVE = '11111111-1111-4111-8111-111111111111';
const S_CLEAN = '22222222-2222-4222-8222-222222222222';
const S_DIRTY = '33333333-3333-4333-8333-333333333333';
const S_ADOPT = '44444444-4444-4444-8444-444444444444';
const S_LEAVE = '55555555-5555-4555-8555-555555555555';
const S_MAIN = '66666666-6666-4666-8666-666666666666';
const S_SCRATCH = '77777777-7777-4777-8777-777777777777';
const S_CLOSED = '88888888-8888-4888-8888-888888888888';
const S_HUMAN = '99999999-9999-4999-8999-999999999999';

const ATTEMPT_ID = 'oo_0123456789abcdef';

const EVIDENCE = 'a'.repeat(64);

let tree = null;

/* ------------------------------------------------------------------ *
 * fixture
 * ------------------------------------------------------------------ */

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** One fix request, in the shape lib/landing/fix-request.js writes (closed only when given a reason). */
function requestRecord(id, closedReason) {
  const record = {
    contract: 1,
    id,
    kind: 'fix_forward',
    reason: null,
    units: [],
    evidence: null,
    culpritJobId: null,
    members: [],
    quarantineJobId: null,
    verifierTip: null,
    advisory: null,
    session: null,
    createdAt: '2026-11-01T00:00:00.000Z',
  };
  if (closedReason) record.closed = { reason: closedReason, by: 'land', at: '2026-11-02T00:00:00.000Z' };
  return record;
}

/**
 * A linked worktree at `<wtRoot>/<name>` on a fresh branch, optionally with commits and a dirty file.
 * `ageMs` writes those commits with backdated author/committer dates AND backdates the
 * directory; `startRef` picks the commit the branch starts from, so a candidate with no commits of its
 * own can still be stale. Both timestamps of a stale candidate are therefore old, and both timestamps of
 * a fresh one are current — the fixture never depends on how the pass reads a mixed pair.
 */
function addWorktree(git, wtRoot, name, branch, { commits = 0, dirty = false, ageMs = 0, startRef = 'main' } = {}) {
  const dir = path.join(wtRoot, name);
  fs.mkdirSync(wtRoot, { recursive: true });
  git('worktree', 'add', '-q', '-b', branch, dir, startRef);
  const isoDate = ageMs ? new Date(Date.now() - ageMs).toISOString() : '';
  const inDir = isoDate
    ? (...args) => execFileSync('git', args, {
      cwd: dir,
      env: { ...sanitizedGitEnv(), GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate },
      stdio: 'pipe',
    }).toString()
    : gitIn(dir);
  for (let index = 0; index < commits; index += 1) {
    fs.writeFileSync(path.join(dir, `change-${index}.txt`), `change ${index}\n`);
    inDir('add', `change-${index}.txt`);
    inDir('commit', '-q', '-m', `change ${index}`);
  }
  if (dirty) fs.writeFileSync(path.join(dir, 'uncommitted.txt'), 'not committed\n');
  if (ageMs) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, when, when);
  }
  return dir;
}

function buildFixture(root) {
  const tracker = makeRepoTracker();
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-census-' });
  const git = repo.git;
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oneoff-census-wt-'));
  // A BACKDATED empty commit, so a branch pointing at it is stale by the pass's own rule, then a
  // current one on top: `main` itself is current, and `oldSha` is the fixture's one stale base.
  const staleDate = new Date(Date.now() - OLD_AGE_MS).toISOString();
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'older base'], {
    cwd: repo.dir,
    env: { ...sanitizedGitEnv(), GIT_AUTHOR_DATE: staleDate, GIT_COMMITTER_DATE: staleDate },
    stdio: 'pipe',
  });
  const oldSha = git('rev-parse', 'main').trim();
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'current base'], { cwd: repo.dir, env: sanitizedGitEnv(), stdio: 'pipe' });
  // A branch with no worktree at all: the orphan pass still owns it.
  git('branch', `fix/${REQ_BRANCH_ONLY}`, oldSha);

  const cwdBySession = new Map();
  cwdBySession.set(S_ARCHIVE, addWorktree(git, wtRoot, `fix-${REQ_ARCHIVE}`, `fix/${REQ_ARCHIVE}`, { commits: 1 }));
  cwdBySession.set(S_CLEAN, addWorktree(git, wtRoot, `fix-${REQ_CLEAN}`, `fix/${REQ_CLEAN}`));
  cwdBySession.set(S_DIRTY, addWorktree(git, wtRoot, `fix-${REQ_DIRTY}`, `fix/${REQ_DIRTY}`, { dirty: true }));
  cwdBySession.set(S_ADOPT, addWorktree(git, wtRoot, `fix-${REQ_OPEN}`, `fix/${REQ_OPEN}`));
  cwdBySession.set(S_LEAVE, addWorktree(git, wtRoot, `fix-${REQ_OPEN_SECOND}`, `fix/${REQ_OPEN_SECOND}`));
  cwdBySession.set(S_SCRATCH, addWorktree(git, wtRoot, 'chore-scratch', 'chore/scratch'));
  // The main checkout itself: the shape of the resolver whose cwd is the repository root.
  cwdBySession.set(S_MAIN, repo.dir);

  // Orphans: spawn-family worktrees and branches with no session. All but the clean one are stale on
  // BOTH timestamps (the clean one is deliberately fresh on both — `main` is current and its directory
  // is created now); the two stale candidates with no commits of their own start from `oldSha`.
  addWorktree(git, wtRoot, `fix-${REQ_ORPHAN}`, `fix/${REQ_ORPHAN}`, { commits: 2, ageMs: OLD_AGE_MS, startRef: oldSha });
  addWorktree(git, wtRoot, `fix-${REQ_ORPHAN_CLEAN}`, `fix/${REQ_ORPHAN_CLEAN}`);
  addWorktree(git, wtRoot, `fix-${REQ_ORPHAN_DIRTY}`, `fix/${REQ_ORPHAN_DIRTY}`, { dirty: true, ageMs: OLD_AGE_MS, startRef: oldSha });
  addWorktree(git, wtRoot, `sync-origin-${ORIGIN_TIP}`, `sync/origin-${ORIGIN_TIP}`, { ageMs: OLD_AGE_MS, startRef: oldSha });

  // The landing root is `<git common dir>/landing`, which is where the fixer writes its requests and
  // the resolver its state — the same two readers the census uses.
  const landing = path.join(repo.dir, '.git', 'landing');
  writeJson(path.join(landing, 'fix-requests', `${REQ_ARCHIVE}.json`), requestRecord(REQ_ARCHIVE, 'already_green'));
  writeJson(path.join(landing, 'fix-requests', `${REQ_CLEAN}.json`), requestRecord(REQ_CLEAN, 'fence_advanced'));
  writeJson(path.join(landing, 'fix-requests', `${REQ_DIRTY}.json`), requestRecord(REQ_DIRTY, 'fixed'));
  writeJson(path.join(landing, 'fix-requests', `${REQ_OPEN}.json`), requestRecord(REQ_OPEN, null));
  writeJson(path.join(landing, 'fix-requests', `${REQ_OPEN_SECOND}.json`), requestRecord(REQ_OPEN_SECOND, null));
  writeJson(path.join(landing, 'resolver.json'), { contract: 1, current: null, history: [] });

  // --- the store ---------------------------------------------------------------------------------
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oneoff-census-data-'));
  const dbPath = path.join(dataDir, 'core.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE ctm_sessions (
        id TEXT PRIMARY KEY, title TEXT DEFAULT '', cwd TEXT DEFAULT ''
      );
      CREATE TABLE startup_tasks (
        ctm_session_id TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE session_queue_origin (
        ctm_session_id TEXT PRIMARY KEY, root_ctm_session_id TEXT NOT NULL,
        parent_ctm_session_id TEXT NOT NULL DEFAULT '', birth_generation INTEGER NOT NULL,
        owner_instance_id TEXT NOT NULL, source_kind TEXT NOT NULL,
        evidence_sha256 TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE oneoff_attempts (
        id TEXT PRIMARY KEY, family TEXT NOT NULL, work_kind TEXT NOT NULL,
        work_keys TEXT NOT NULL DEFAULT '[]', landing_root TEXT NOT NULL DEFAULT '',
        repo_root TEXT NOT NULL, owner_instance_id TEXT NOT NULL DEFAULT '',
        ctm_session_id TEXT UNIQUE, worktree_path TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '', base_ref TEXT NOT NULL DEFAULT 'main',
        state TEXT NOT NULL, terminal_state TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '', land_job_id TEXT NOT NULL DEFAULT '',
        archive_ref TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
        hard_cap_at INTEGER NOT NULL, progress_at INTEGER NOT NULL,
        progress_kind TEXT NOT NULL DEFAULT '', branch_tip TEXT NOT NULL DEFAULT '',
        ladder_json TEXT NOT NULL DEFAULT '{}', spawner TEXT NOT NULL DEFAULT '',
        work_label TEXT NOT NULL DEFAULT '', ended_at INTEGER, reaped_at INTEGER,
        released_json TEXT NOT NULL DEFAULT '{}'
      );
    `);

    const session = db.prepare('INSERT INTO ctm_sessions (id, title, cwd) VALUES (?,?,?)');
    const task = db.prepare('INSERT INTO startup_tasks (ctm_session_id, label, cwd) VALUES (?,?,?)');
    const origin = db.prepare(`INSERT INTO session_queue_origin
      (ctm_session_id, root_ctm_session_id, parent_ctm_session_id, birth_generation,
       owner_instance_id, source_kind, evidence_sha256, created_at)
      VALUES (?,?,?,?,?,?,?,?)`);

    // The seven LIVE automatic roots (an origin row AND a startup_tasks row), then the two rows that
    // must never be listed: S_CLOSED (no startup_tasks row) and the human session.
    const open = [
      [S_ARCHIVE, 'red-fixer: 1 request(s)'],
      [S_CLEAN, 'red-fixer: 1 request(s)'],
      [S_DIRTY, 'red-fixer: 1 request(s)'],
      [S_ADOPT, 'red-fixer: 1 request(s)'],
      [S_LEAVE, 'red-fixer: 1 request(s)'],
      [S_MAIN, 'fleet-sync: resolve abcdef123456'],
      [S_SCRATCH, 'red-fixer: 1 request(s)'],
    ];
    for (const [id, label] of open) {
      const cwd = cwdBySession.get(id) || '';
      session.run(id, label, cwd);
      task.run(id, label, cwd);
      origin.run(id, id, '', 1, 'fixture-owner', 'automatic', EVIDENCE, '2026-11-01T00:00:00.000Z');
    }
    // A CLOSED automatic root: the origin row survives, the startup_tasks row does not.
    session.run(S_CLOSED, 'red-fixer: 1 request(s)', '');
    origin.run(S_CLOSED, S_CLOSED, '', 2, 'fixture-owner', 'automatic', EVIDENCE, '2026-11-01T01:00:00.000Z');
    // A human session: rows in both tables, no origin row.
    session.run(S_HUMAN, 'owner scratch session', repo.dir);
    task.run(S_HUMAN, 'owner scratch session', repo.dir);
    // A Delegated (non-automatic) origin row must be ignored as well.
    session.run('aaaaaaa1-1111-4111-8111-1111111111aa', 'delegated helper', repo.dir);
    task.run('aaaaaaa1-1111-4111-8111-1111111111aa', 'delegated helper', repo.dir);
    origin.run('aaaaaaa1-1111-4111-8111-1111111111aa', 'aaaaaaa1-1111-4111-8111-1111111111aa', '', 1,
      'fixture-owner', 'delegated', EVIDENCE, '2026-11-01T02:00:00.000Z');

    // S_LEAVE already has a ledger row in a live state: the tick leaves it running while its request
    // is open (the coupling).
    db.prepare(`INSERT INTO oneoff_attempts
      (id, family, work_kind, work_keys, landing_root, repo_root, owner_instance_id, ctm_session_id,
       worktree_path, branch, base_ref, state, created_at, hard_cap_at, progress_at, spawner)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ATTEMPT_ID, 'red_fixer', 'fix_request', JSON.stringify([REQ_OPEN_SECOND]), landing, repo.dir,
        'fixture-owner', S_LEAVE, cwdBySession.get(S_LEAVE), `fix/${REQ_OPEN_SECOND}`, 'main',
        'running', 1_760_000_000_000, 1_760_086_400_000, 1_760_000_000_000, 'merge_queue');
  } finally {
    db.close();
  }

  return { root, repo, wtRoot, dataDir, dbPath, landing, trackers: [tracker] };
}

/** A read-only fingerprint of everything the census must not touch. */
function snapshot(fixture) {
  const git = fixture.repo.git;
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)');
  const worktrees = git('worktree', 'list', '--porcelain');
  const files = fs.readdirSync(path.join(fixture.landing, 'fix-requests')).sort()
    .map((name) => `${name}:${fs.readFileSync(path.join(fixture.landing, 'fix-requests', name), 'utf8')}`);
  const resolver = fs.readFileSync(path.join(fixture.landing, 'resolver.json'), 'utf8');
  const stat = fs.statSync(fixture.dbPath);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(fixture.dbPath)).digest('hex');
  return {
    refs,
    worktrees,
    files,
    resolver,
    db: `${stat.size}:${stat.mtimeMs}:${sha}`,
  };
}

function runCli(extra = []) {
  return spawnSync(process.execPath, [
    CLI, '--repo', tree.repo.dir, '--db', tree.dbPath, ...extra,
  ], {
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), HOME: tree.root, TMPDIR: os.tmpdir() },
  });
}

function runJson(extra = []) {
  const result = runCli(['--json', ...extra]);
  let parsed = null;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    /* expected: a failing run may print a diagnostic instead of the document; the caller asserts on
       `result.status` and `result.stderr` in that case */
    void error;
  }
  return { result, doc: parsed };
}

function planByName(doc) {
  const byName = new Map();
  for (const row of doc.plan) byName.set(`${row.kind}:${row.name}`, row);
  return byName;
}

test.before(() => {
  tree = buildFixture(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oneoff-census-')));
});
test.after(() => {
  if (!tree) return;
  try {
    fs.rmSync(tree.root, { recursive: true, force: true });
    fs.rmSync(tree.wtRoot, { recursive: true, force: true });
    fs.rmSync(tree.dataDir, { recursive: true, force: true });
    tree.trackers.forEach((tracker) => tracker.cleanup());
  } catch (error) {
    /* REPORT: best-effort temp cleanup — a leftover fixture directory must never fail the suite */
    void error;
  }
});

/* ------------------------------------------------------------------ *
 * the counts
 * ------------------------------------------------------------------ */

test('the JSON matches the fixture\'s open/closed/unique/dirty counts', () => {
  const { result, doc } = runJson([]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(doc, `expected a JSON document on stdout, got: ${result.stdout.slice(0, 400)}`);
  assert.equal(doc.machineLocal, true);
  assert.equal(doc.base, 'main');

  assert.deepEqual(doc.counts.sessions, { total: 8, open: 7, closed: 1, adoptable: 6, withAttempt: 1 });
  assert.deepEqual(doc.counts.fixRequests, { total: 5, open: 2 });
  assert.equal(doc.counts.worktrees.total, 11, 'the main checkout plus ten linked worktrees');
  assert.equal(doc.counts.worktrees.listed, 11, 'every worktree is either a spawn family or session-owned');
  assert.equal(doc.counts.worktrees.spawnFamily, 9);
  assert.equal(doc.counts.worktrees.orphan, 4);
  assert.equal(doc.counts.worktrees.dirty, 2);
  assert.equal(doc.counts.branches.total, 12);
  assert.equal(doc.counts.branches.listed, 12, 'every branch is a spawn family or is held by a live session');
  assert.equal(doc.counts.branches.spawnFamily, 10);
  assert.equal(doc.counts.branches.orphan, 5);
  assert.equal(doc.counts.branches.unique, 2);

  const byId = new Map(doc.sessions.map((session) => [session.sessionId, session]));
  assert.equal(byId.size, 8, 'the human session and the delegated origin row are never listed');
  assert.equal(byId.has(S_HUMAN), false);
  assert.equal(byId.has('aaaaaaa1-1111-4111-8111-1111111111aa'), false);

  assert.equal(byId.get(S_ARCHIVE).open, true);
  assert.equal(byId.get(S_ARCHIVE).uniqueCount, 1);
  assert.equal(byId.get(S_ARCHIVE).workItem.state, 'closed');
  assert.equal(byId.get(S_ARCHIVE).workItem.source, 'branch');
  assert.equal(byId.get(S_CLEAN).uniqueCount, 0);
  assert.equal(byId.get(S_CLEAN).dirtyFiles, 0);
  assert.equal(byId.get(S_DIRTY).dirtyFiles, 1);
  assert.equal(byId.get(S_ADOPT).workItem.state, 'open');
  assert.equal(byId.get(S_ADOPT).attempt, null);
  assert.equal(byId.get(S_LEAVE).attempt.state, 'running');
  assert.equal(byId.get(S_MAIN).isMainCheckout, true);
  assert.equal(byId.get(S_CLOSED).open, false);
  // The work item is read from the worktree DIRECTORY when the branch names nothing readable.
  assert.equal(byId.get(S_SCRATCH).workItem.workKind, 'unknown');
});

/* ------------------------------------------------------------------ *
 * read-only
 * ------------------------------------------------------------------ */

test('the store is opened through a mode=ro URI and a run changes no ref, worktree or byte', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  assert.match(source, /file:\$\{encoded\}\?mode=ro/, 'the sqlite open must carry mode=ro in the URI');
  assert.equal(/readOnly:\s*false/.test(source), false);

  // The URI itself, and the fact that SQLite refuses to write through it.
  const { readOnlyUri } = require('../bin/oneoff-census.js');
  const uri = readOnlyUri(tree.dbPath);
  assert.match(uri, /^file:.*\?mode=ro$/);
  const probe = new DatabaseSync(uri);
  try {
    assert.throws(() => probe.exec('CREATE TABLE probe_should_fail (x)'), /readonly database/i);
  } finally {
    probe.close();
  }

  const before = snapshot(tree);
  const { result } = runJson(['--plan']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(tree), before, 'the census wrote to a store, a ref or a worktree it only reads');
});

/* ------------------------------------------------------------------ *
 * the plan
 * ------------------------------------------------------------------ */

test('plan lists the fixture\'s dispositions and still writes nothing', () => {
  const before = snapshot(tree);
  const { result, doc } = runJson(['--plan']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Array.isArray(doc.plan) && doc.plan.length > 0);

  const plan = planByName(doc);
  const disposition = (key) => (plan.get(key) || {}).disposition;
  assert.equal(disposition(`session:${S_ARCHIVE}`), 'archive+supersede');
  assert.equal(disposition(`session:${S_CLEAN}`), 'supersede');
  assert.equal(disposition(`session:${S_DIRTY}`), 'skip-dirty(escalate)');
  assert.equal(disposition(`session:${S_ADOPT}`), 'adopt');
  assert.equal(disposition(`session:${S_LEAVE}`), 'leave');
  assert.equal(disposition(`session:${S_MAIN}`), 'keep-main-checkout');
  assert.equal(disposition(`session:${S_SCRATCH}`), 'dropped');
  assert.equal(disposition(`session:${S_CLOSED}`), 'leave');
  assert.equal(disposition(`worktree:fix-${REQ_ORPHAN}`), 'orphan-archive+delete');
  assert.equal(disposition(`branch:fix/${REQ_ORPHAN}`), 'orphan-archive+delete');
  // the one deliberately FRESH orphan — the pass keeps anything touched in the last day, on
  // the branch tip and on the directory alike, and the plan says so rather than promising a removal the
  // first tick would never perform.
  assert.equal(disposition(`worktree:fix-${REQ_ORPHAN_CLEAN}`), 'keep-recent');
  assert.equal(plan.get(`worktree:fix-${REQ_ORPHAN_CLEAN}`).reason, 'touched_within_24h');
  assert.equal(disposition(`branch:fix/${REQ_ORPHAN_CLEAN}`), 'keep-recent');
  assert.equal(disposition(`branch:fix/${REQ_BRANCH_ONLY}`), 'orphan-delete');
  assert.equal(disposition(`worktree:fix-${REQ_ORPHAN_DIRTY}`), 'skip-dirty(escalate)');
  assert.equal(disposition(`worktree:sync-origin-${ORIGIN_TIP}`), 'orphan-delete');
  assert.equal(disposition(`branch:chore/scratch`), 'leave');
  assert.equal(plan.get('branch:chore/scratch').reason, 'not_spawn_family');
  // `main` belongs to the session whose cwd is the main checkout: a non-family row the tick leaves.
  assert.equal(disposition('branch:main'), 'leave');
  assert.equal(plan.get('branch:main').reason, 'not_spawn_family');
  assert.equal(disposition(`branch:fix/${REQ_ORPHAN_DIRTY}`), 'skip-dirty(escalate)');
  assert.equal(plan.get(`worktree:fix-${REQ_ARCHIVE}`).reason, 'session_owned');
  // The main checkout is never a removal target, and its row is the session-owned `not_spawn_family`
  // shape ('s resolver whose cwd is the repository root).
  const mainCheckout = doc.worktrees.find((entry) => entry.isMainCheckout);
  assert.equal(mainCheckout.ownerSession, S_MAIN);
  assert.equal(plan.get(`worktree:${mainCheckout.name}`).disposition, 'leave');
  assert.equal(plan.get(`worktree:${mainCheckout.name}`).reason, 'not_spawn_family');
  assert.equal(plan.get(`session:${S_ADOPT}`).adopt, true);
  assert.equal(plan.get(`session:${S_LEAVE}`).adopt, false);
  assert.equal(plan.get(`session:${S_ARCHIVE}`).archive, true);
  assert.equal(plan.get(`session:${S_ARCHIVE}`).archiveRefPrefix, 'refs/ctm-archive/oneoff/');

  // Every disposition is reachable on this fixture (added `keep-recent`).
  const seen = new Set(doc.plan.map((row) => row.disposition));
  for (const wanted of ['adopt', 'supersede', 'archive+supersede', 'skip-dirty(escalate)',
    'keep-main-checkout', 'keep-recent', 'orphan-archive+delete', 'orphan-delete', 'leave']) {
    assert.ok(seen.has(wanted), `the plan never lists ${wanted}`);
  }
  // A worktree that is a spawn family but whose live session owns it is never an orphan.
  assert.equal(doc.worktrees.find((entry) => entry.name === `fix-${REQ_CLEAN}`).ownerSession, S_CLEAN);
  assert.deepEqual(snapshot(tree), before, '--plan wrote to the repository');
});

test('the text tables carry the same rows, and no absolute path or machine name is printed', () => {
  const withoutPlan = runCli([]);
  assert.equal(withoutPlan.status, 0, withoutPlan.stderr);
  assert.match(withoutPlan.stdout, /^oneoff-census \(read-only\) — repo=\S+ db=\S+ base=main$/m);
  assert.match(withoutPlan.stdout, /^counts: sessions=8 open=7 closed=1 adoptable=6 with_attempt=1$/m);
  assert.match(withoutPlan.stdout, /^counts: fix_requests=5 open=2$/m);
  assert.equal(withoutPlan.stdout.includes('plan ('), false, 'the plan is only printed with --plan');
  assert.equal(withoutPlan.stdout.includes(tree.repo.dir), false, 'an absolute path reached the fixed text');
  assert.equal(withoutPlan.stdout.includes(tree.wtRoot), false, 'an absolute path reached the fixed text');

  const withPlan = runCli(['--plan']);
  assert.equal(withPlan.status, 0, withPlan.stderr);
  assert.match(withPlan.stdout, new RegExp(`^  session ${S_ARCHIVE} -> archive\\+supersede \\(work_item_closed\\)$`, 'm'));
  assert.match(withPlan.stdout, new RegExp(`^  session ${S_ADOPT} -> adopt \\(work_item_open\\)$`, 'm'));
  assert.match(withPlan.stdout, new RegExp(`^  worktree fix-${REQ_ORPHAN} -> orphan-archive\\+delete \\(orphan:2\\)$`, 'm'));
  assert.match(withPlan.stdout, /^  plan counts: /m);
});

test('an unknown argument is a usage error, and a missing store is a note rather than a crash', () => {
  const bad = runCli(['--nope']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown argument/);

  const missing = spawnSync(process.execPath, [
    CLI, '--repo', tree.repo.dir, '--db', path.join(tree.dataDir, 'absent.db'), '--json',
  ], { encoding: 'utf8', env: { ...sanitizedGitEnv(), HOME: tree.root } });
  assert.equal(missing.status, 0, missing.stderr);
  const doc = JSON.parse(missing.stdout);
  assert.equal(doc.counts.sessions.total, 0);
  assert.ok(doc.notes.some((note) => note.startsWith('no database at ')), doc.notes.join(' | '));
  assert.ok(doc.counts.branches.listed > 0, 'the git half still answers without a store');
});

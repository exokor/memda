'use strict';

// ONE-OFF ADOPTION NEVER TAKES A CLAIMED SESSION.
//
// THE BUG THIS PINS. The one-off reaper adopted a live program EM session as a merge-queue
// `fix_request` one-off and closed it, 60 s after its own tick adopted it; the same tick also took two
// sessions the OWNER had renamed by hand. Three causes, one test each:
//   The legacy `session` field of a fix request proves SPAWNED only when its own `op` says
//              `spawn`; `op: 'wake'` names a session the queue merely WOKE, which it never owned.
//   The owner's rename is `ctm_sessions.user_renamed`, read from the store — the live-object
//              flag no boot restore sets (`52-restart-guard.js:429` writes Recent rows, not `S.sessions`).
//   Program membership is ownership: `program_members` / `program_lanes` claim the session.
//   All FOUR adoption sources go through ONE durable claim read per tick.
//   The claim is re-read at the DESTRUCTIVE ACT: a claimed attempt is DISOWNED — nothing
//              closed, no worktree removed, no branch deleted, no archive ref written.
//   An unreadable claim store adopts nothing and defers the release; it is never read as
//              "unclaimed".
//
// WHY THE INTEGRATION TIER. A real temp core database (`tests/helpers/temp-db.js`, one clone for the
// file, closed in `after()`) and real temp git repositories (os.tmpdir()). No session is created,
// no port is opened and no CTM process is touched. Every id here is INVENTED and built at runtime (no
// literal hex key, so the secret scanners have nothing to fire on), and nothing names a machine, a
// hostname or a home path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { createOneOffReaper } = require('../lib/oneoff/reaper');
const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
// The program store is ENSURE-ONLY (`lib/migrations/v64-program-store.js`): nothing calls it at boot,
// so a test that wants a `program_members` row creates the tables the way the first program write does.
const { ensureProgramStoreSchema } = require('../lib/migrations/v64-program-store');
const { buildOneOffAutomaticRoots, buildOneOffOwnerClaim, readOwnerClaims } = require('../lib/api/fleet');
const { fixRequestSessionIds } = require('../lib/oneoff/families');
const { gitIn, makeRepoTracker } = require('../tests/helpers/git-repo-fixture');
const dbModule = require('../db');
const { cloneDb } = require('../tests/helpers/temp-db');

const NOW = Date.parse('2026-11-16T00:00:00Z');
const ISO = new Date(NOW).toISOString();
const TTL = 10 * 60_000;
const INSTANCE = 'inst-oneoff-claims-fixture';
// Runtime-built, invented ids: 12 hex names a resolver tip, 16 hex a fix request.
const TIP12 = 'ab'.repeat(6);
const TIP40 = `${TIP12}${'0'.repeat(28)}`;
const PROGRAM_ID = 'prg-claims';

const tracker = makeRepoTracker();
const scratch = [];
let cloneRoot = '';

test.before(() => {
  cloneRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oneoff-claims-db-'));
  cloneDb(cloneRoot);
  ensureProgramStoreSchema({ getDb: () => coreDb() });
});

test.after(() => {
  try { dbModule.closeDb(); } catch { /* REPORT: best-effort close of the clone this file opened */ }
  try { fs.rmSync(cloneRoot, { recursive: true, force: true }); } catch { /* REPORT: best-effort temp cleanup */ }
  tracker.cleanup();
  for (const dir of scratch) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* REPORT: best-effort temp cleanup */ }
  }
});

/** The ONE core handle `lib/api/fleet.js#_coreHandle` resolves — the same store the readers read. */
function coreDb() {
  return dbModule.getDomainDb('core');
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** The production git runner's shape (`(args, {cwd}) -> stdout`), backed by the shared fixture. */
async function runGit(args, { cwd } = {}) {
  return gitIn(cwd || process.cwd())(...args);
}

/**
 * A real worktree on `branch` with ONE commit of its own, so the branch is NOT an ancestor of `main`
 * — an on-base branch is `landed`, and these tests are about the OTHER terminal states.
 * @returns {string} the worktree path
 */
function worktreeWithWork(repo, prefix, branch) {
  const worktree = path.join(tempDir(prefix), path.basename(branch));
  repo.git('worktree', 'add', '-q', '-b', branch, worktree);
  fs.writeFileSync(path.join(worktree, 'work.txt'), 'queue work\n');
  gitIn(worktree)('add', '-A');
  gitIn(worktree)('commit', '-q', '-m', 'queue work');
  return worktree;
}

/** `<repo>/.git/landing` — the one landing root rule (lib/oneoff/spawn.js writes the same path). */
function landingRootOf(repoDir) {
  return path.join(repoDir, '.git', 'landing');
}

// ── the durable facts (real rows in the real core store) ──────────────────────────────

/** One `ctm_sessions` row, with the column the rename writer sets. */
function seedSession(sessionId, { userRenamed = false } = {}) {
  coreDb().prepare('INSERT OR REPLACE INTO ctm_sessions (id, user_renamed) VALUES (?, ?)')
    .run(sessionId, userRenamed ? 1 : 0);
}

/** One `session_queue_origin` row, in the shape the prepared-create path writes (the first source). */
function seedOriginRoot(sessionId) {
  coreDb().prepare(`INSERT OR REPLACE INTO session_queue_origin
    (ctm_session_id, root_ctm_session_id, parent_ctm_session_id, birth_generation, owner_instance_id,
     source_kind, evidence_sha256, created_at)
    VALUES (?, ?, '', 0, ?, 'automatic', ?, ?)`)
    .run(sessionId, sessionId, INSTANCE, 'a'.repeat(64), ISO);
}

/** One program + one membership row (role `em`/`tl`) — the first claim. */
function seedProgramMember(sessionId, role) {
  coreDb().prepare(`INSERT OR REPLACE INTO programs
    (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, '{}', 'active', ?, ?)`)
    .run(PROGRAM_ID, PROGRAM_ID, PROGRAM_ID, sessionId, ISO, ISO);
  coreDb().prepare('INSERT OR REPLACE INTO program_members (ctm_session_id, program_id, role, joined_at) VALUES (?, ?, ?, ?)')
    .run(sessionId, PROGRAM_ID, role, ISO);
}

/** One program lane bound to a session — the second claim. */
function seedProgramLane(ticketId, sessionId) {
  coreDb().prepare(`INSERT OR REPLACE INTO programs
    (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, '{}', 'active', ?, ?)`)
    .run(PROGRAM_ID, PROGRAM_ID, PROGRAM_ID, 'sess-claims-absent-em', ISO, ISO);
  coreDb().prepare(`INSERT OR REPLACE INTO program_lanes
    (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
     ctm_session_id, model_choice_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'implementation', 'repo_home', '', '', ?, ?, '{}', ?, ?)`)
    .run(ticketId, PROGRAM_ID, ticketId, ticketId, '/invented/repo', sessionId, ISO, ISO);
}

// ── the two spawner records (the second/third sources) ──────────────────────────────────────────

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
    createdAt: ISO, ...record,
  }, null, 2)}\n`);
}

// ── the reaper harness ────────────────────────────────────────────────────────────────────────────

/** Recording effects: every destructive act is a spy, so "was it called?" is the assertion. */
function spyEffects() {
  const calls = { closeSession: [], closeBlockers: [], removeWorktree: [], writeArchiveRef: [], deleteBranch: [] };
  return {
    calls,
    effects: {
      async closeSession(id, opts) { calls.closeSession.push({ id, ...(opts || {}) }); },
      async closeBlockers(id) { calls.closeBlockers.push(id); return []; },
      async removeWorktree(args) { calls.removeWorktree.push(args); },
      async writeArchiveRef(args) { calls.writeArchiveRef.push(args); },
      async deleteBranch(args) { calls.deleteBranch.push(args); },
    },
  };
}

/** A ledger over a fresh in-memory DB plus the reaper over it, with a clock the test moves. */
function harness({ effects = {}, automaticRoots = null, workItems = null } = {}) {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = NOW;
  const ledger = createOneOffLedger({ db, now: () => clock });
  const warnings = [];
  const reaper = createOneOffReaper({
    ledger,
    effects,
    git: runGit,
    workItems,
    automaticRoots,
    ttlAfterEndMs: TTL,
    now: () => clock,
    // `log` is dropped on the floor on purpose: the two lines this suite asserts on are `warn`s.
    logger: { log: () => {}, warn: (line) => warnings.push(String(line)) },
  });
  return { db, ledger, reaper, warnings, at: (ms) => { clock = ms; } };
}

function rowFor(db, sessionId) {
  return db.prepare('SELECT * FROM oneoff_attempts WHERE ctm_session_id=?').get(sessionId) || null;
}

// ==================================================================================================
// The legacy `session` field is spawn evidence only when it says so
// ==================================================================================================

test('fixRequestSessionIds takes the legacy session field only for op: spawn', () => {
  assert.deepEqual(fixRequestSessionIds({ session: { id: 'sess-a', op: 'wake' } }), [],
    'a `wake` names a session the queue WOKE — it was never the queue\'s to adopt');
  assert.deepEqual(fixRequestSessionIds({ session: { id: 'sess-a', op: 'spawn' } }), ['sess-a']);
  assert.deepEqual(fixRequestSessionIds({ session: { id: 'sess-a' } }), [],
    'no `op` at all is not spawn evidence either');
  assert.deepEqual(fixRequestSessionIds({ session: 'sess-a' }), [],
    'the same, for the bare pre-object spelling');
  assert.deepEqual(fixRequestSessionIds({
    fixer: { sessionId: 'sess-b', attempt: 1 },
    attempts: [{ sessionId: 'sess-c' }, { sessionId: 'sess-b' }],
    session: { id: 'sess-d', op: 'wake' },
  }), ['sess-b', 'sess-c'], 'the fix changes the legacy field ONLY: fixer + attempts are unchanged');
});

// ==================================================================================================
// The owner's rename is durable, and no live flag is needed to see it
// ==================================================================================================

test('a session renamed BEFORE this process started is still the owner\'s', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-claims-rename-' });
  const session = 'sess-claims-renamed';
  // The durable fact: the owner renamed it in an EARLIER process. Nothing restores this onto the live
  // session object (`52-restart-guard.js:429` writes the Recent rows, not `S.sessions`), which is
  // exactly why the live flag alone let it be adopted.
  seedSession(session, { userRenamed: true });
  seedOriginRoot(session);

  const reports = [];
  t.mock.method(console, 'warn', (line) => reports.push(String(line)));
  const automaticRoots = buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    // The live entry is what a boot restore leaves — NO `userRenamed` at all.
    liveSessions: () => [{ ctmSessionId: session, cwd: repo.dir, branch: 'main' }],
    readClaims: readOwnerClaims,
  });
  assert.deepEqual(await automaticRoots(), [], 'the durable column decides, not the live flag');
  const claimed = reports.filter((line) => line.includes('NOT adopting it as a queue one-off'));
  assert.equal(claimed.length, 1, 'the skip is REPORTed exactly once');
  assert.match(claimed[0], /sess-claims-renamed is owner_renamed; NOT adopting it as a queue one-off/,
    'and the line names the reason found');
  await automaticRoots();
  assert.equal(claimed.length, 1, '…once per process per id, not once per tick');

  const { effects, calls } = spyEffects();
  const { db, reaper, at } = harness({ effects, automaticRoots, workItems: { async isClosed() { return true; } } });
  t.after(() => db.close());
  await reaper.tick();
  at(NOW + TTL);
  await reaper.tick();
  assert.equal(rowFor(db, session), null, 'no ledger row is ever written for the owner\'s session');
  assert.deepEqual(calls.closeSession, [], 'and it is never closed');
});

// ==================================================================================================
// A program member (em, tl) or a program lane owns its session
// ==================================================================================================

test('a program EM/TL or a program lane is never adopted, whatever names it', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-claims-program-' });
  const em = 'sess-claims-em';
  const tl = 'sess-claims-tl';
  const lane = 'sess-claims-lane';
  const none = 'sess-claims-none';
  const req = 'ab'.repeat(8);
  seedSession(em);
  seedSession(tl);
  seedSession(lane);
  seedSession(none);
  seedProgramMember(em, 'em');
  seedProgramMember(tl, 'tl');
  seedProgramLane('lane-claims-1', lane);

  // The THREE facts, read directly: first reason wins, unclaimed ids are absent.
  assert.deepEqual([...readOwnerClaims([em, tl, lane, none])],
    [[em, 'program_member'], [tl, 'program_member'], [lane, 'program_lane']]);

  // Each session is named by a DIFFERENT adoption source, so no source can bypass the filter.
  writeFixRequest(repo.dir, { id: req, kind: 'fix_forward', fixer: { sessionId: em, attempt: 1 } });
  writeResolverState(repo.dir, {
    history: [{
      jobId: 'job-claims-1', sessionId: lane, branch: `sync/origin-${TIP12}`,
      worktree: tempDir('ctm-oneoff-claims-lane-wt-'), tip: TIP40, state: 'done',
    }],
  });
  seedOriginRoot(tl);
  seedOriginRoot(none); // named by a source but claimed by NONE: this one IS adopted

  const automaticRoots = buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    liveSessions: () => [em, tl, lane, none].map((id) => ({ ctmSessionId: id, cwd: repo.dir, branch: 'main' })),
    readClaims: readOwnerClaims,
  });
  const roots = await automaticRoots();
  assert.deepEqual(roots.map((root) => root.ctmSessionId), [none],
    'only the unclaimed session is an automatic root');

  const { effects, calls } = spyEffects();
  const { db, reaper } = harness({ effects, automaticRoots, workItems: { async isClosed() { return true; } } });
  t.after(() => db.close());
  await reaper.tick();
  for (const id of [em, tl, lane]) assert.equal(rowFor(db, id), null, `${id} has no ledger row`);
  assert.deepEqual(calls.closeSession.map((call) => call.id), [none], 'only the unclaimed one is closed');
});

// ==================================================================================================
// Every source, one claim read, exactly the unclaimed ids
// ==================================================================================================

test('three adoption sources, ONE claim read per tick, and only the 15 unclaimed ids', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-claims-all-' });
  const originIds = Array.from({ length: 10 }, (_, i) => `sess-origin-${i + 1}`);
  const resolverIds = Array.from({ length: 10 }, (_, i) => `sess-resolver-${i + 1}`);
  const fixIds = Array.from({ length: 10 }, (_, i) => `sess-fix-${i + 1}`);
  const all = [...originIds, ...resolverIds, ...fixIds];
  /** Positions 1..5 of every group are claimed, one per fact; 6..10 are not. */
  const claimKindFor = (position) => {
    if (position <= 2) return 'owner_renamed';
    if (position <= 4) return 'program_member';
    if (position === 5) return 'program_lane';
    return '';
  };
  const claimed = new Set();
  for (const group of [originIds, resolverIds, fixIds]) {
    group.forEach((id, index) => {
      const kind = claimKindFor(index + 1);
      seedSession(id, { userRenamed: kind === 'owner_renamed' });
      if (kind === 'program_member') seedProgramMember(id, index % 2 === 0 ? 'em' : 'tl');
      if (kind === 'program_lane') seedProgramLane(`lane-claims-${id}`, id);
      if (kind) claimed.add(id);
    });
  }
  for (const id of originIds) seedOriginRoot(id);
  writeResolverState(repo.dir, {
    history: resolverIds.map((sessionId, index) => ({
      jobId: `job-claims-${index}`, sessionId, branch: `sync/origin-${TIP12}`,
      worktree: tempDir('ctm-oneoff-claims-all-wt-'), tip: TIP40, state: 'done',
    })),
  });
  fixIds.forEach((sessionId, index) => {
    writeFixRequest(repo.dir, {
      // A distinct 16-hex key per record (a repeated name would silently overwrite an earlier file).
      id: `${(index + 1).toString(16).padStart(8, '0')}${'ab'.repeat(4)}`,
      kind: 'fix_forward',
      fixer: { sessionId, attempt: index + 1 },
    });
  });
  const unclaimed = all.filter((id) => !claimed.has(id)).sort();
  assert.equal(all.length, 30);
  assert.equal(claimed.size, 15);
  assert.equal(unclaimed.length, 15);

  let reads = 0;
  let widest = 0;
  const readClaims = (ids) => {
    reads += 1;
    widest = Math.max(widest, Array.isArray(ids) ? ids.length : -1);
    return readOwnerClaims(ids);
  };
  const automaticRoots = buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    liveSessions: () => all.map((id) => ({ ctmSessionId: id, cwd: repo.dir, branch: 'main' })),
    readClaims,
  });

  const roots = await automaticRoots();
  assert.equal(reads, 1, 'ONE claim read for the whole adoption pass — not one per source, not one per id');
  assert.equal(widest, 30, 'and it was handed every candidate id both sources produced');
  assert.deepEqual(roots.map((root) => root.ctmSessionId).sort(), unclaimed,
    'exactly the unclaimed ids survive, whichever source named them');

  const { effects } = spyEffects();
  const { db, reaper } = harness({ effects, automaticRoots, workItems: { async isClosed() { return false; } } });
  t.after(() => db.close());
  const stats = await reaper.tick();
  assert.equal(stats.adopted, 15, 'the tick adopts the 15 unclaimed sessions');
  assert.equal(reads, 2, '…and still reads the claims exactly once for that tick');
  for (const id of claimed) assert.equal(rowFor(db, id), null, `${id} is claimed and was not adopted`);
  for (const id of unclaimed) assert.ok(rowFor(db, id), `${id} is unclaimed and was adopted`);
});

// ==================================================================================================
// The ids are BOUND, in 500-id chunks, and the tail chunk is read
// ==================================================================================================

test('the claim read binds its ids in 500-id chunks, tail chunk included', (t) => {
  const ids = Array.from({ length: 501 }, (_, index) => `sess-chunk-${index}`);
  const tail = ids[500];
  seedSession(tail, { userRenamed: true });
  // The REAL core handle `_coreHandle()` resolves, so the counted `prepare` is the one `readOwnerClaims`
  // calls — no module mock, just a counting wrapper over the object it already uses.
  const core = coreDb();
  const realPrepare = core.prepare;
  let prepares = 0;
  core.prepare = function counted(sql) {
    prepares += 1;
    return realPrepare.call(this, sql);
  };
  t.after(() => { delete core.prepare; });

  assert.deepEqual([...readOwnerClaims(ids)], [[tail, 'owner_renamed']],
    'the 501st id sits in the TAIL chunk and is still read');
  assert.equal(prepares, 8, '4 facts × 2 chunks — the read binds the ids, never one statement over all of them');
  prepares = 0;
  readOwnerClaims(ids.slice(0, 500));
  assert.equal(prepares, 4, 'exactly 500 ids is still ONE chunk');
});

// ==================================================================================================
// The claim is re-read at the destructive act, and a claimed attempt is DISOWNED
// ==================================================================================================

test('an attempt whose session becomes claimed while it is open is disowned, never released', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-claims-disown-' });
  const session = 'sess-claims-disown';
  const req = 'cd'.repeat(8);
  // A REAL worktree on a spawn-family branch: if the release ever ran, this directory and this branch
  // would be the evidence. Their survival is the assertion.
  const worktree = worktreeWithWork(repo, 'ctm-oneoff-claims-disown-wt-', `fix/${req}`);
  seedSession(session); // UNCLAIMED at adoption — the owner names it later
  seedOriginRoot(session); // …and the queue's own origin row is what makes it adoptable at all
  let workClosed = false;

  const { effects, calls } = spyEffects();
  const { db, reaper, warnings, at } = harness({
    effects: {
      ...effects,
      // The PRODUCTION effect (the wiring in lib/api/fleet.js), not a stub: the disown is proven
      // against the real store read.
      ownerClaim: buildOneOffOwnerClaim(),
    },
    automaticRoots: buildOneOffAutomaticRoots({
      repoRoot: repo.dir,
      liveSessions: () => [{ ctmSessionId: session, cwd: worktree, branch: `fix/${req}` }],
      readClaims: readOwnerClaims,
    }),
    workItems: { async isClosed() { return workClosed; } },
  });
  t.after(() => db.close());

  const first = await reaper.tick();
  assert.equal(first.adopted, 1, 'the open attempt is adopted while it is still the queue\'s');
  const row = rowFor(db, session);
  assert.equal(row.state, 'running');
  assert.deepEqual(calls.closeSession, [], 'nothing is closed while the work item is open');

  // The owner renames the session (or a program takes it) AFTER adoption — the window the disown path exists for.
  coreDb().prepare('UPDATE ctm_sessions SET user_renamed = 1 WHERE id = ?').run(session);
  workClosed = true;

  // Tick 2: the work item closes, so the attempt reaches a terminal state — and every close is refused.
  at(NOW + TTL + 1);
  const second = await reaper.tick();
  assert.equal(second.closed, 0, 'a claimed session is not closed');
  assert.equal(second.disowned, 0, 'the row is terminal but not yet past its release grace');
  assert.equal(rowFor(db, session).state, 'superseded');

  // Tick 3: past the grace, the release runs — and DISOWNS instead.
  at(NOW + 2 * TTL + 2);
  const third = await reaper.tick();
  assert.equal(third.disowned, 1, 'the attempt is disowned');
  assert.equal(third.released, 0, 'nothing was released');
  const expected = 'skipped:owner_claimed:owner_renamed';
  const reaped = rowFor(db, session);
  assert.equal(reaped.state, 'reaped');
  assert.deepEqual(JSON.parse(reaped.released_json),
    { session: expected, worktree: expected, branch: expected, archiveRef: expected },
    'every released field carries the SAME skip');
  assert.ok(warnings.some((line) => line.includes(`attempt ${row.id} disowned: session ${session} ${expected}`)),
    'and the disown is reported on its own line');
  assert.deepEqual(calls.closeSession, [], 'no close, ever');
  assert.deepEqual(calls.removeWorktree, [], 'no worktree removal');
  assert.deepEqual(calls.deleteBranch, [], 'no branch delete');
  assert.deepEqual(calls.writeArchiveRef, [], 'no archive ref');
  assert.equal(fs.existsSync(worktree), true, 'the owner\'s worktree is still here');
  assert.ok(repo.git('branch', '--list', `fix/${req}`).trim(), 'and so is its branch');

  // Tick 4: the row is reaped, so it is no longer tracked — and nothing new is said about it.
  const mark = warnings.length;
  const fourth = await reaper.tick();
  assert.equal(fourth.disowned, 0);
  assert.equal(warnings.length, mark, 'a second tick logs nothing new for a disowned attempt');
});

// ==================================================================================================
// An unreadable claim is never read as "unclaimed"
// ==================================================================================================

test('a claim read that throws adopts nothing this tick', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-claims-unreadable-' });
  const session = 'sess-claims-unreadable';
  seedSession(session);
  seedOriginRoot(session);
  const reports = [];
  t.mock.method(console, 'warn', (line) => reports.push(String(line)));

  const roots = await buildOneOffAutomaticRoots({
    repoRoot: repo.dir,
    liveSessions: () => [{ ctmSessionId: session, cwd: repo.dir, branch: 'main' }],
    readClaims: () => { throw new Error('core handle unavailable'); }, // eslint-disable-line
  })();
  assert.deepEqual(roots, [], 'no ownership answer means NO adoption, not adoption of everything');
  assert.ok(reports.some((line) => line.includes('owner claims not read') && line.includes('adopting nothing this tick')),
    'and the reason is REPORTed');
});

test('a claim effect that throws defers the release and leaves the session open', async (t) => {
  const repo = tracker.make({ branch: 'main', prefix: 'ctm-oneoff-claims-defer-' });
  const session = 'sess-claims-defer';
  const req = 'ef'.repeat(8);
  const worktree = worktreeWithWork(repo, 'ctm-oneoff-claims-defer-wt-', `fix/${req}`);
  seedSession(session);
  seedOriginRoot(session);
  let workClosed = false;
  let unreadable = false;

  const { effects, calls } = spyEffects();
  const { db, reaper, warnings, at } = harness({
    effects: {
      ...effects,
      async ownerClaim() {
        if (unreadable) throw new Error('core handle unavailable');
        return '';
      },
    },
    automaticRoots: buildOneOffAutomaticRoots({
      repoRoot: repo.dir,
      liveSessions: () => [{ ctmSessionId: session, cwd: worktree, branch: `fix/${req}` }],
      readClaims: () => new Map(),
    }),
    workItems: { async isClosed() { return workClosed; } },
  });
  t.after(() => db.close());

  assert.equal((await reaper.tick()).adopted, 1, 'the attempt is adopted while the claim read is fine');
  const row = rowFor(db, session);
  unreadable = true;
  workClosed = true;
  at(NOW + TTL + 1);
  await reaper.tick();
  at(NOW + 2 * TTL + 2);
  const third = await reaper.tick();

  assert.equal(third.disowned, 0, 'nothing is disowned on an unreadable claim');
  assert.equal(third.released, 0, 'nothing is released on an unreadable claim');
  assert.deepEqual(calls.closeSession, [], 'the session is left OPEN');
  assert.deepEqual(calls.removeWorktree, []);
  const deferred = rowFor(db, session);
  assert.notEqual(deferred.state, 'reaped', 'the row stays unreaped, so the next tick retries');
  assert.deepEqual(JSON.parse(deferred.released_json), {}, '…with nothing recorded as released');
  assert.ok(warnings.some((line) => line.includes(`close of attempt ${row.id} is blocked by owner_claim_unreadable`)),
    'the deferral names its own reason');
  assert.equal(fs.existsSync(worktree), true);
});

'use strict';
// @test-inputs: ../lib/oneoff/families.js ../lib/oneoff/reaper.js ../lib/oneoff/ledger.js ../lib/migrations/v71-oneoff-attempts.js ../lib/landing/fixer-spawn-guard.js

// A fix request closed while its gate ran leaves no worktree.
//
// THE TWO SPELLINGS OF ONE ATTEMPT. `lib/landing-fix-sessions.js#attemptNameFor` names an attempt
// twice — branch `fix/red-<16hex>-a<n>`, worktree directory `fix-red-<16hex>-a<n>` — and the spawn
// guard appends the SAME `-<slot>` to both while probing only the `fix/…` spelling. The name that
// actually lands on disk is the DIRECTORY one: `git-utils.js#createWorktree` runs
// `git worktree add -b <candidateName> <candidatePath>` with `candidateName` = the directory name, and
// the in-place rename to the `fix/…` spelling happens only after the create returns. So a rolled-back
// create, or a request that closes with the tree still on disk, leaves `fix-red-<16hex>-a<n>-<slot>` —
// a directory name the family matcher could not classify, which is what made some of the leaked trees
// invisible to the ONE automatic cleanup (`lib/oneoff/reaper.js` orphan pass, `if (!family.spawnFamily)
// continue`).
//
// WHY THIS FILE IS PURE. Every git call is an injected runner and every side effect an injected
// function: no child process, no port, no CTM process, no real repository — only throwaway directories
// under `os.tmpdir()`, each removed in its own `t.after`. That keeps it in the unit tier; the
// reaper's real-repository coverage lives in `tests-integration/oneoff-adopt-orphan.test.js`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { classifyName, workItemFor } = require('../lib/oneoff/families');
const { createOneOffReaper } = require('../lib/oneoff/reaper');
const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const { freeAttemptNames, SPAWN_NAME_TRIES } = require('../lib/landing/fixer-spawn-guard');

// A red-fixer request's worktree was the unlanded tip (`fix-red-<16hex>-a1`);
// the leaked slot-suffixed siblings are the `-a2-<slot>` trees beside it. The id below is invented —
// this fixture must never carry a real fix-request id.
const ID = '00000000000000f1';
const NOW = Date.parse('2026-11-17T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const scratch = [];
test.after(() => {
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

// ==================================================================================================
// Group A — the family matcher (the classification half)
// ==================================================================================================

test('a slot-suffixed red-fixer name classifies as the red_fixer/fix_request family', () => {
  for (const name of [`fix/red-${ID}-a2-3`, `fix-red-${ID}-a2-3`, `fix-red-${ID}-a2-10`]) {
    const family = classifyName(name);
    assert.equal(family.spawnFamily, true, `${name} must be a spawn family — the orphan pass skips every non-family name`);
    assert.equal(family.flavor, 'red_fixer', name);
    assert.equal(family.workKind, 'fix_request', name);
    assert.equal(family.workKey, ID, `${name}: the capture group still names the fix request`);
  }
});

test('the unsuffixed spellings are unchanged, and a non-family name is still refused', () => {
  for (const name of [`fix/red-${ID}-a1`, `fix-red-${ID}-a1`]) {
    const family = classifyName(name);
    assert.equal(family.spawnFamily, true, name);
    assert.equal(family.flavor, 'red_fixer', name);
    assert.equal(family.workKey, ID, name);
  }
  assert.equal(classifyName('feature/thing').spawnFamily, false);
  assert.equal(classifyName(`fix-red-${ID}`).spawnFamily, false, 'no attempt token at all is not this family');
  assert.equal(classifyName(`fix-red-${ID}-a2-x`).spawnFamily, false, 'a non-numeric slot is not a slot');
});

test('workItemFor reads the fix-request id off the leaked DIRECTORY name', () => {
  const item = workItemFor({ branch: '', cwd: path.join('/nonexistent', `fix-red-${ID}-a2-3`) });
  assert.equal(item.spawnFamily, true);
  assert.equal(item.workKind, 'fix_request');
  assert.equal(item.workKey, ID);
  assert.equal(item.source, 'worktree');
  assert.equal(item.name, `fix-red-${ID}-a2-3`);
});

// ==================================================================================================
// Group B — the spawn guard's free-name probe (the producing bug)
// ==================================================================================================

/** A `runGit` that answers "taken" for exactly the names in `taken` and throws for every other ref. */
function fakeRunGit(taken) {
  const asked = [];
  const runGit = async (args) => {
    const ref = String(args[args.length - 1] || '');
    const name = ref.replace(/^refs\/heads\//, '');
    asked.push(name);
    if (taken.has(name)) return 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n';
    const error = new Error('fatal: Needed a single revision');
    error.code = 1;
    throw error;
  };
  return { runGit, asked };
}

test('the guard does not re-propose a name whose worktree-spelled twin already exists', async () => {
  const branchName = `fix/red-${ID}-a2`;
  const worktreeName = `fix-red-${ID}-a2`;
  // The leaked twin a rolled-back create left behind: the DIRECTORY spelling, which the branch probe
  // never looked at.
  const { runGit, asked } = fakeRunGit(new Set([`fix-red-${ID}-a2`]));

  const names = await freeAttemptNames(runGit, { repoRoot: '/repo', branchName, worktreeName });

  assert.equal(names.suffix, '-2', 'the taken twin pushes the attempt to the next slot');
  assert.equal(names.branchName, `fix/red-${ID}-a2-2`);
  assert.equal(names.worktreeName, `fix-red-${ID}-a2-2`);
  assert.ok(asked.includes(`fix-red-${ID}-a2`), `the dashed twin is probed: ${asked.join(', ')}`);
});

test('a fully free name is still answered first, and exhaustion is still typed', async () => {
  const base = `fix/red-${ID}-a1`;
  const free = await freeAttemptNames(fakeRunGit(new Set()).runGit, {
    repoRoot: '/repo', branchName: base, worktreeName: `fix-red-${ID}-a1`,
  });
  assert.equal(free.branchName, base, 'a name nobody holds is used unchanged');

  const everySlot = new Set([`fix/red-${ID}-a1`]);
  for (let index = 2; index <= SPAWN_NAME_TRIES; index += 1) everySlot.add(`fix/red-${ID}-a1-${index}`);
  await assert.rejects(
    () => freeAttemptNames(fakeRunGit(everySlot).runGit, {
      repoRoot: '/repo', branchName: base, worktreeName: `fix-red-${ID}-a1`,
    }),
    (error) => error.code === 'spawn_name_exhausted',
  );
});

// ==================================================================================================
// Group C — the orphan pass releases what a closed fix request left behind (the reachability half)
// ==================================================================================================

function orphanFixture() {
  const root = tempDir('oneoff-orphan-');
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot);
  // The leaked directory, in the DIRECTORY spelling a rolled-back create leaves behind.
  const leakedDir = path.join(root, `fix-red-${ID}-a2-3`);
  fs.mkdirSync(leakedDir);
  // Nothing is "touched in the last day" here: the request closed days ago (the age floor).
  const old = new Date(NOW - 3 * DAY);
  fs.utimesSync(leakedDir, old, old);

  const worktreeList = [
    `worktree ${repoRoot}`, 'branch refs/heads/main', '',
    `worktree ${leakedDir}`, `branch refs/heads/fix-red-${ID}-a2-3`, '',
  ].join('\n');

  const git = async (args) => {
    const head = String(args[0] || '');
    if (head === 'worktree' && args[1] === 'list') return worktreeList;
    // The dashed branch lives outside `refs/heads/fix*`, so the branch scan is legitimately empty —
    // the WORKTREE listing is the only place this tree can be seen from.
    if (head === 'for-each-ref') return '';
    if (head === 'log') return String(Math.floor((NOW - 3 * DAY) / 1000));
    if (head === 'status') return '';
    if (head === 'cherry') return '';
    if (head === 'rev-list') return '';
    if (head === 'merge-base') return '';
    if (head === 'rev-parse') return 'a'.repeat(40);
    return '';
  };

  const calls = { removeWorktree: [], writeArchiveRef: [], deleteBranch: [], closeSession: [] };
  const effects = {
    removeWorktree: async (args) => { calls.removeWorktree.push(args); },
    writeArchiveRef: async (args) => { calls.writeArchiveRef.push(args); },
    deleteBranch: async (args) => { calls.deleteBranch.push(args); },
    closeSession: async (id, opts) => { calls.closeSession.push({ id, opts }); },
  };

  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  const ledger = createOneOffLedger({ db, now: () => NOW });
  const warnings = [];
  const reaper = createOneOffReaper({
    ledger,
    effects,
    git,
    orphanRepos: () => [repoRoot],
    // The fixing session is GONE: its request is closed and no session sits in the tree.
    liveSessions: () => [],
    now: () => NOW,
    logger: { log: () => {}, warn: (line) => warnings.push(String(line)) },
  });
  return { db, reaper, calls, warnings, leakedDir, repoRoot };
}

test('a closed fix request leaves no worktree — the orphan pass reaches the slot-suffixed tree', async (t) => {
  const { db, reaper, calls, leakedDir } = orphanFixture();
  t.after(() => db.close());

  const stats = await reaper.tick();

  assert.equal(stats.orphaned, 1, 'the leaked tree is an orphan candidate (classification is the only gate)');
  assert.deepEqual(
    calls.removeWorktree.map((args) => args.worktreePath),
    [leakedDir],
    'the orphan pass removes exactly the leaked directory',
  );
  const rows = db.prepare('SELECT family, state, terminal_state, reason, work_kind, work_keys, ctm_session_id FROM oneoff_attempts').all();
  assert.equal(rows.length, 1, 'every removal leaves one ledger line');
  assert.equal(rows[0].family, 'adopted');
  assert.equal(rows[0].reason, 'orphan');
  assert.equal(rows[0].terminal_state, 'dropped');
  assert.equal(rows[0].ctm_session_id, null, 'an orphan has no session');
});

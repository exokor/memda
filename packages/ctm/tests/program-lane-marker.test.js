'use strict';

// @test-inputs: ../lib/program/lane-marker.js ../lib/lane-policy/role-pair.js

// The lane
// marker writer.
//
// Tier: unit. The fixtures are plain directories under os.tmpdir() built with fs alone -- no `git`, no
// child process, no server, no port. That is also the point of the shape under test: the writer finds
// the git dir by READING `<worktreePath>/.git`, exactly the two things git itself defines there
// (a directory, or a `gitdir: <path>` pointer file for a linked worktree), so nothing in the lane
// creation path has to spawn a process on CTM's event loop.
//
// The READER is tools/program-precheck-mode.js -- the hook's own process -- and has its own test
// (tests/program-precheck-mode.test.js at the repo root). Here the marker file is read directly.
//
// The "lane-create writes the marker" half lives in tests/program-lane-create.test.js, which
// injects a fake writer; this file proves the real one does what that fake stands in for.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { writeLaneMarker, clearLaneMarker, readLaneMarker, resolveWorktreeGitDir, MARKER_FILENAME } = require('../lib/program/lane-marker');
// A computed (never literal) well-formed key: a hex literal beside a `*Key` name reads as a secret to the privacy scan.
const ROLE_PAIR_KEY = require('../lib/lane-policy/role-pair').pairKeyOf('role-strong', 'role-economy');

const PROGRAM = 'prog_0123456789abcdef';
const TICKET = 'lane_0123456789abcdef';
const LANE_BRANCH = 'prog-one-lane-alpha';
const AT_MS = 1762387200000;

/** A throwaway directory of its own per fixture, removed with the test. */
function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A LINKED WORKTREE: `<main>/.git/worktrees/x` on disk, and `<worktree>/.git` a pointer FILE. */
function makeLinkedWorktree(t, { relativePointer = false } = {}) {
  const main = tempDir(t, 'ctm-lane-main-');
  const worktreePath = path.join(main, 'wt');
  fs.mkdirSync(worktreePath, { recursive: true });
  const gitDir = path.join(main, '.git', 'worktrees', 'x');
  fs.mkdirSync(gitDir, { recursive: true });
  const pointer = relativePointer ? path.relative(worktreePath, gitDir) : gitDir;
  fs.writeFileSync(path.join(worktreePath, '.git'), `gitdir: ${pointer}\n`);
  return { main, worktreePath, gitDir };
}

/** A PLAIN checkout: `<repo>/.git` is a real directory. */
function makePlainCheckout(t) {
  const root = tempDir(t, 'ctm-lane-plain-');
  fs.mkdirSync(path.join(root, '.git'));
  return { root, gitDir: path.join(root, '.git') };
}

function readMarker(gitDir) {
  return JSON.parse(fs.readFileSync(path.join(gitDir, MARKER_FILENAME), 'utf8'));
}

test('a linked worktree is marked in ITS OWN git dir, not in the shared one', async (t) => {
  const { main, worktreePath, gitDir } = makeLinkedWorktree(t);

  const written = await writeLaneMarker(
    { worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH },
    { now: () => AT_MS },
  );

  // The linked worktree's git dir is `<main>/.git/worktrees/x` -- the marker must land THERE, so two
  // lanes in one repository can never read each other's marker.
  assert.equal(written.path, path.join(gitDir, MARKER_FILENAME));
  assert.equal(fs.existsSync(written.path), true);
  assert.deepEqual(readMarker(gitDir), { version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS });
  assert.equal(fs.existsSync(path.join(main, '.git', MARKER_FILENAME)), false, 'the shared git dir stays unmarked');
  assert.deepEqual(fs.readdirSync(gitDir), [MARKER_FILENAME], 'no tmp file survives the write');
});

test('a RELATIVE `gitdir:` pointer is resolved against the worktree', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t, { relativePointer: true });

  const written = await writeLaneMarker({ worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });

  assert.equal(written.path, path.join(gitDir, MARKER_FILENAME));
  assert.equal(readMarker(gitDir).branch, LANE_BRANCH);
});

test('a plain checkout (.git is a directory) is marked at <repo>/.git/ctm-program-lane.json', async (t) => {
  const { root, gitDir } = makePlainCheckout(t);

  assert.equal(await resolveWorktreeGitDir(root), gitDir);
  const written = await writeLaneMarker({ worktreePath: root, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });

  assert.equal(written.path, path.join(gitDir, MARKER_FILENAME));
  assert.equal(readMarker(gitDir).programId, PROGRAM);
});

test('the write is async: it completes after the call returns, never inside it', async (t) => {
  const { root, gitDir } = makePlainCheckout(t);
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  assert.equal(fs.existsSync(markerPath), false);

  const pending = writeLaneMarker({ worktreePath: root, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });

  assert.equal(typeof pending.then, 'function', 'writeLaneMarker returns a promise');
  assert.equal(fs.existsSync(markerPath), false, 'nothing is written before the first await settles');
  await pending;
  assert.equal(fs.existsSync(markerPath), true);
});

test('a lane never marks main or master', async (t) => {
  const { root, gitDir } = makePlainCheckout(t);
  for (const branch of ['main', 'master']) {
    await assert.rejects(
      writeLaneMarker({ worktreePath: root, programId: PROGRAM, ticketId: TICKET, branch }),
      /refusing to mark the protected branch/,
    );
  }
  assert.equal(fs.existsSync(path.join(gitDir, MARKER_FILENAME)), false);
});

test('a missing argument is refused', async (t) => {
  const { root } = makePlainCheckout(t);
  const base = { worktreePath: root, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH };
  await assert.rejects(writeLaneMarker({ ...base, worktreePath: '' }), /worktreePath is required/);
  await assert.rejects(writeLaneMarker({ ...base, programId: '' }), /programId is required/);
  await assert.rejects(writeLaneMarker({ ...base, ticketId: '' }), /ticketId is required/);
  await assert.rejects(writeLaneMarker({ ...base, branch: '' }), /branch is required/);
});

test('a checkout with no .git, or a .git that is not a git dir, is refused rather than guessed at', async (t) => {
  const root = tempDir(t, 'ctm-lane-none-');
  await assert.rejects(resolveWorktreeGitDir(path.join(root, 'does-not-exist')), /cannot read/);

  // A `.git` file that is not git's `gitdir: <path>` pointer: a marker written into whatever we felt
  // like resolving would land outside this worktree, so the writer must refuse.
  const bogus = path.join(root, 'bogus');
  fs.mkdirSync(bogus);
  fs.writeFileSync(path.join(bogus, '.git'), 'not a pointer\n');
  await assert.rejects(resolveWorktreeGitDir(bogus), /is not a "gitdir: <path>" pointer file/);

  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  fs.writeFileSync(path.join(empty, '.git'), 'gitdir:\n');
  await assert.rejects(resolveWorktreeGitDir(empty), /is not a "gitdir: <path>" pointer file/);
});

// --- The level block carries protectedGlobs ------------------------------------------

test('the level block writes protectedGlobs, trimmed, de-duplicated and order-preserving', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  await writeLaneMarker({
    worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    workType: 'bugfix', reviewLevel: 'L1', allowedWrites: ['lib/a.js'],
    protectedGlobs: ['  x/lib/a/**  ', 'x/lib/b/**', 'x/lib/a/**', '', '   ', 7, null],
  });

  assert.deepEqual(readMarker(gitDir).protectedGlobs, ['x/lib/a/**', 'x/lib/b/**']);
});

test('a lane the rule did not cover (or with an empty list) writes today\'s marker byte-for-byte', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  const base = { worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH };
  const now = { now: () => AT_MS };

  // No level block at all: a stray protectedGlobs on the request must not appear in the marker.
  await writeLaneMarker({ ...base, protectedGlobs: ['x/lib/a/**'] }, now);
  assert.deepEqual(readMarker(gitDir), {
    version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS,
  });

  // A covered lane with an EMPTY protected list also writes no protectedGlobs key.
  await writeLaneMarker({
    ...base, workType: 'bugfix', reviewLevel: 'L1', allowedWrites: ['lib/a.js'], protectedGlobs: [],
  }, now);
  assert.deepEqual(readMarker(gitDir), {
    version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS,
    workType: 'bugfix', reviewLevel: 'L1', allowedWrites: ['lib/a.js'],
  });
});

// --- The (strong, economy) role-pair block ---------------------------------------
//
// The writer records a pair only when the caller hands a WELL-FORMED key (`p_` + 12 hex, the grammar the
// resolver owns); the strong model rides beside it and the economy model only when the lane really has
// one. Everything else — no key, a malformed key, an empty economy model — leaves the marker untouched.

test('a well-formed pairKey writes the role-pair block (pairKey + strongModel + economyModel)', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  await writeLaneMarker({
    worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    pairKey: ROLE_PAIR_KEY, strongModel: '  role-strong  ', economyModel: ' role-economy ',
  }, { now: () => AT_MS });

  assert.deepEqual(readMarker(gitDir), {
    version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS,
    pairKey: ROLE_PAIR_KEY, strongModel: 'role-strong', economyModel: 'role-economy',
  });
});

test('an EMPTY economyModel omits ONLY that key — the lane has one role, not two', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  await writeLaneMarker({
    worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    pairKey: ROLE_PAIR_KEY, strongModel: 'role-strong', economyModel: '',
  }, { now: () => AT_MS });

  const marker = readMarker(gitDir);
  assert.equal(marker.pairKey, ROLE_PAIR_KEY);
  assert.equal(marker.strongModel, 'role-strong');
  assert.equal('economyModel' in marker, false, 'an empty economy model is not a key');
});

test('no pairKey, or one outside the grammar, writes today\'s marker byte-for-byte', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  const base = { worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH };
  const now = { now: () => AT_MS };
  const plain = { version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS };

  // A pair block with no key at all: nothing is recorded.
  await writeLaneMarker({ ...base, strongModel: 'role-strong', economyModel: 'role-economy' }, now);
  assert.deepEqual(readMarker(gitDir), plain);

  // A key outside the grammar (wrong prefix, wrong length, non-hex, non-string) never reaches the file.
  for (const pairKey of [`${ROLE_PAIR_KEY}c`, `q_${ROLE_PAIR_KEY.slice(2)}`, 'p_ZZZZZZZZZZZZ', '', null, 42]) {
    await writeLaneMarker({ ...base, pairKey, strongModel: 'role-strong' }, now);
    assert.deepEqual(readMarker(gitDir), plain, `pairKey ${JSON.stringify(pairKey)} is not a valid key`);
  }
});

// --- The CELL block -------------------------------------------------------
//
// The writer records a cell only when the caller hands a WELL-FORMED `cell` (`work_type/nature/risk`, three
// `/`-separated parts); its `nature`/`natureReason`/`risk` ride beside it, plus the two declared facts the
// cell derives from — `judgementKinds` only when non-empty and `recipeRef` only when set. Everything else
// — no cell, a malformed cell — leaves the marker byte-for-byte what it was.

test('a well-formed cell writes the cell block (cell + nature + natureReason + risk + judgementKinds + recipeRef)', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  await writeLaneMarker({
    worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    cell: 'bugfix/judgement/ordinary', nature: 'judgement', natureReason: 'judgement_declared', risk: 'ordinary',
    judgementKinds: ['  matcher  ', 'ordering', '', 7], recipeRef: ' docs/recipe.md ',
  }, { now: () => AT_MS });

  assert.deepEqual(readMarker(gitDir), {
    version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS,
    cell: 'bugfix/judgement/ordinary', nature: 'judgement', natureReason: 'judgement_declared', risk: 'ordinary',
    judgementKinds: ['matcher', 'ordering'], recipeRef: 'docs/recipe.md',
  });
});

test('an empty judgementKinds and an unset recipeRef omit ONLY those keys', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  await writeLaneMarker({
    worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    cell: 'docs/none/ordinary', nature: 'none', natureReason: 'no_code', risk: 'ordinary',
    judgementKinds: [], recipeRef: '',
  }, { now: () => AT_MS });

  const marker = readMarker(gitDir);
  assert.equal(marker.cell, 'docs/none/ordinary');
  assert.equal(marker.natureReason, 'no_code');
  assert.equal('judgementKinds' in marker, false, 'an empty kinds list is not a key');
  assert.equal('recipeRef' in marker, false, 'an empty recipe_ref is not a key');
});

test('no cell, or a cell outside the grammar, writes today\'s marker byte-for-byte', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  const base = { worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH };
  const now = { now: () => AT_MS };
  const plain = { version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS };

  // A cell block with no `cell` at all: nothing is recorded, however complete the rest looks.
  await writeLaneMarker({ ...base, nature: 'judgement', risk: 'ordinary', judgementKinds: ['matcher'] }, now);
  assert.deepEqual(readMarker(gitDir), plain);

  // A `cell` that is not three `/`-separated non-empty parts never reaches the file.
  for (const cell of ['bugfix/judgement', 'bugfix/judgement/ordinary/extra', '/judgement/ordinary', 'bugfix//ordinary', '', null, 42]) {
    await writeLaneMarker({ ...base, cell, nature: 'judgement', risk: 'ordinary' }, now);
    assert.deepEqual(readMarker(gitDir), plain, `cell ${JSON.stringify(cell)} is not a valid cell`);
  }
});

// --- The LEAD POLICY block (policyBasis + policyLead) ---------------------------
//
// The create site writes the policy's decision — the ROLE it chose and WHY — only when the policy RAN
// (a lane whose model path did not consult the policy, e.g. an explicit `model_tier` or a stated rule,
// hands neither field and keeps a byte-for-byte unchanged marker). The outcome ledger reads
// `policyBasis` off this marker.

test('a policy decision writes policyBasis + policyLead (trimmed)', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  await writeLaneMarker({
    worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    cell: 'bugfix/recipe/ordinary', nature: 'recipe', risk: 'ordinary',
    policyBasis: '  calibrated  ', policyLead: ' economy ',
  }, { now: () => AT_MS });

  const marker = readMarker(gitDir);
  assert.equal(marker.policyBasis, 'calibrated');
  assert.equal(marker.policyLead, 'economy');
});

test('no policy fields (a policy that never ran) writes today\'s marker byte-for-byte', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  const base = { worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH };
  const now = { now: () => AT_MS };
  const plain = { version: 1, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, atMs: AT_MS };

  // Neither field present, and each empty/non-string token never reaches the file.
  for (const extra of [{}, { policyBasis: '', policyLead: '' }, { policyBasis: '   ' }, { policyLead: null }, { policyBasis: 42 }]) {
    await writeLaneMarker({ ...base, ...extra }, now);
    assert.deepEqual(readMarker(gitDir), plain, `policy fields ${JSON.stringify(extra)} write nothing`);
  }
});

test('policyBasis and policyLead are independent — a strong lead has a basis but records the role it is', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  await writeLaneMarker({
    worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    policyBasis: 'single_model',
    policyLead: 'strong',
  }, { now: () => AT_MS });

  const marker = readMarker(gitDir);
  assert.equal(marker.policyBasis, 'single_model');
  assert.equal(marker.policyLead, 'strong');
});

// --- clearLaneMarker: an ended lane's marker must not survive into an adopted worktree ------------------
//
// A lane that ADOPTS an existing worktree writes no marker of its own (the worktree belongs to the
// session that already runs there), so any marker still present is the PREVIOUS lane's. The helper
// removes it unless it already names this lane's ticket -- removing a foreign marker can only move a
// commit onto the full gate, never weaken it.

test('clearLaneMarker removes a foreign-ticket marker and reports the ticket it removed', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  await writeLaneMarker({ worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });
  assert.equal(fs.existsSync(path.join(gitDir, MARKER_FILENAME)), true);

  const result = await clearLaneMarker({ worktreePath, keepTicketId: 'lane_deadbeefdeadbeef' });

  assert.deepEqual(result, { removed: true, previousTicketId: TICKET });
  assert.equal(fs.existsSync(path.join(gitDir, MARKER_FILENAME)), false, 'the foreign marker is gone');
  assert.deepEqual(fs.readdirSync(gitDir), [], 'and no tmp file is left behind');
});

test('clearLaneMarker KEEPS a marker that already names this lane (keepTicketId)', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  await writeLaneMarker({ worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });

  const result = await clearLaneMarker({ worktreePath, keepTicketId: TICKET });

  assert.deepEqual(result, { removed: false, previousTicketId: TICKET });
  assert.equal(readMarker(gitDir).ticketId, TICKET, 'this lane keeps its own marker');
});

test('clearLaneMarker with an empty keepTicketId removes unconditionally', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  await writeLaneMarker({ worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });

  const result = await clearLaneMarker({ worktreePath });

  assert.deepEqual(result, { removed: true, previousTicketId: TICKET });
  assert.equal(fs.existsSync(path.join(gitDir, MARKER_FILENAME)), false);
});

test('clearLaneMarker is a no-op when there is no marker', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);

  const result = await clearLaneMarker({ worktreePath, keepTicketId: TICKET });

  assert.deepEqual(result, { removed: false });
  assert.deepEqual(fs.readdirSync(gitDir), []);
});

test('clearLaneMarker removes an unparsable marker (its ticket cannot be trusted)', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  fs.writeFileSync(path.join(gitDir, MARKER_FILENAME), '{ half-written', 'utf8');

  const result = await clearLaneMarker({ worktreePath, keepTicketId: TICKET });

  assert.deepEqual(result, { removed: true });
  assert.equal(fs.existsSync(path.join(gitDir, MARKER_FILENAME)), false);
});

test('clearLaneMarker refuses a missing worktreePath', async () => {
  await assert.rejects(clearLaneMarker({ keepTicketId: TICKET }), /worktreePath is required/);
});

test('readLaneMarker reads the marker, and returns null when it is missing or unparsable', async (t) => {
  const { worktreePath, gitDir } = makeLinkedWorktree(t);
  assert.equal(await readLaneMarker(worktreePath), null, 'no marker yet');

  await writeLaneMarker({ worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });
  assert.equal((await readLaneMarker(worktreePath)).ticketId, TICKET);

  fs.writeFileSync(path.join(gitDir, MARKER_FILENAME), 'not json', 'utf8');
  assert.equal(await readLaneMarker(worktreePath), null, 'an unparsable marker reads as no marker');
});

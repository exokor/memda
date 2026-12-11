// The CREATE-time CELL — the two declared request fields (`judgement_kinds` / `recipe_ref`) validated
// before ANY write, the cell computed from the lane's declared work_type/scope/class, and the cell
// carried onto the lane marker through the real create path.
//
// Tier: unit. The pure refusal cases call `resolveLaneCell` directly with a `deps.runGit` seam (no git is
// ever spawned for them). The create-path cases drive the real `createLane` over an in-memory store and a
// throwaway git repo — the spawn lives in tests/helpers/git-repo-fixture.js, so this file stays unit-tier —
// with the launch / worktree / marker writer replaced by spies, so the assertions can prove a refusal
// happens before any of them runs.
//
// @test-inputs: ../lib/program/lane-review-level.js ../lib/lane-policy/lead-policy.js ../lib/program/lane-create.js ../lib/lane-review/review-level.js
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { resolveLaneCell } = require('../lib/program/lane-review-level');
const { JUDGEMENT_KINDS } = require('../lib/lane-policy/lead-policy');
const { createProgramStore } = require('../lib/storage/program-store');
const laneCreate = require('../lib/program/lane-create');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');
// The tree's own layout, never re-spelled: the oss export renames the project directory (layout-literal-lint).
const CTM_DIR = require('../../../tools/lib-repo-layout.js').projectDirs().ctm;

// --- The refusals, at the unit boundary --------------------------------------------------------
//
// Every case is a declared BAD value; an UNDECLARED field is never refused. Each throws the
// create site's own refusal: code `invalid_request`, `field` the offending request field.

/** A git seam that says status 0 for every call — "the ref resolves". */
const GIT_OK = async () => ({ status: 0, stdout: '', stderr: '' });
/** A git seam that says the ref is not there (a non-zero exit — exactly what the real runner returns). */
const GIT_MISS = async () => ({ status: 1, stdout: '', stderr: '' });
/** A git seam that REJECTS (a launch failure — what the real runner swallows into "does not resolve"). */
const GIT_THROWS = async () => { throw Object.assign(new Error('git exploded'), { status: 128 }); };

/** Assert `promise` refuses with the create site's contract: `invalid_request` naming `field`. */
async function assertRefusal(promise, field, messagePart) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'ProgramError', 'a ProgramError');
    assert.equal(error.code, 'invalid_request', 'code');
    assert.equal(error.field, field, 'the refusal names the field');
    if (messagePart) assert.match(String(error.message), messagePart, 'the refusal says why');
    return true;
  });
}

test('judgement_kinds present but not an array is refused (field judgement_kinds)', async () => {
  for (const judgement_kinds of ['matcher', 7, { kind: 'matcher' }, true]) {
    await assertRefusal(
      resolveLaneCell({ args: { work_type: 'bugfix', judgement_kinds } }),
      'judgement_kinds',
      /must be an array/,
    );
  }
});

test('an unknown judgement kind is refused, naming the value (field judgement_kinds)', async () => {
  for (const [value, shown] of [['none', 'none'], ['', ''], ['Matcher', 'Matcher'], ['nope', 'nope'], [7, '7']]) {
    const promise = resolveLaneCell({ args: { work_type: 'bugfix', judgement_kinds: [value] } });
    await assert.rejects(promise, (error) => {
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'judgement_kinds');
      assert.ok(String(error.message).includes(`judgement_kind_unknown:${shown}`), `names the bad value ${shown}`);
      return true;
    });
  }
});

test('a recipe_ref that does not resolve is refused (field recipe_ref)', async () => {
  const bad = [
    { name: 'a missing path', raw: 'nope/missing.js', runGit: GIT_MISS },
    { name: 'a parent-relative path', raw: '../x', runGit: GIT_OK },
    { name: 'an absolute path', raw: '/abs/path.js', runGit: GIT_OK },
    { name: 'a backslash path', raw: 'a\\b.js', runGit: GIT_OK },
    { name: 'a newline in the path', raw: 'a\nb.js', runGit: GIT_OK },
    { name: 'a hex that is not an ancestor', raw: 'deadbeef1', runGit: GIT_MISS },
    { name: 'a git error', raw: 'lib/a.js', runGit: GIT_THROWS },
    { name: 'a non-git workspace', raw: 'lib/a.js', runGit: GIT_OK, repoRoot: '' },
    { name: 'a ref longer than 512 chars', raw: `${'a'.repeat(513)}`, runGit: GIT_OK },
  ];
  for (const row of bad) {
    await assertRefusal(
      resolveLaneCell({
        args: { work_type: 'bugfix', recipe_ref: row.raw },
        repoRoot: row.repoRoot === undefined ? '/repo' : row.repoRoot,
        deps: { runGit: row.runGit },
      }),
      'recipe_ref',
      /recipe_ref_unresolved/,
    );
  }
});

test('a declared recipe_ref is validated even on a no-code type (nature stays none)', async () => {
  // A BAD ref on `docs` is still refused ...
  await assertRefusal(
    resolveLaneCell({ args: { work_type: 'docs', recipe_ref: 'nope/missing.js' }, repoRoot: '/repo', deps: { runGit: GIT_MISS } }),
    'recipe_ref', /recipe_ref_unresolved/,
  );
  // ... while a GOOD one keeps the no-code nature (`none`), not `recipe`.
  const cell = await resolveLaneCell({
    args: { work_type: 'docs', recipe_ref: 'docs/design.html' }, repoRoot: '/repo', deps: { runGit: GIT_OK },
  });
  assert.equal(cell.nature, 'none');
  assert.equal(cell.natureReason, 'no_code');
  assert.equal(cell.recipeRef, 'docs/design.html');
});

// --- The cell, at the unit boundary -----------------------------------------------------------

test('an undeclared nature is recorded as judgement/nature_undeclared, never refused', async () => {
  const cell = await resolveLaneCell({
    args: { work_type: 'feature' }, scopePaths: ['lib/program/report.js'], protectedPaths: [], policy: {},
  });
  assert.deepEqual(cell, {
    cell: 'feature/judgement/ordinary', workType: 'feature', nature: 'judgement', natureReason: 'nature_undeclared',
    risk: 'ordinary', riskHit: null, judgementKinds: [], recipeRef: null,
  });
});

test('judgement_kinds AND a resolving recipe_ref is judgement (judgement wins)', async () => {
  const cell = await resolveLaneCell({
    args: { work_type: 'bugfix', judgement_kinds: ['matcher', 'ordering', 'matcher'], recipe_ref: 'lib/a.js' },
    scopePaths: ['lib/a.js'], protectedPaths: [], policy: {}, repoRoot: '/repo', deps: { runGit: GIT_OK },
  });
  assert.equal(cell.nature, 'judgement', 'a declared judgement kind wins over the recipe ref');
  assert.equal(cell.natureReason, 'judgement_declared');
  assert.deepEqual(cell.judgementKinds, ['matcher', 'ordering'], 'de-duplicated, first-seen order');
  assert.equal(cell.recipeRef, 'lib/a.js', 'the ref is still recorded');
  assert.equal(cell.cell, 'bugfix/judgement/ordinary');
});

test('a resolvable recipe_ref alone makes a code lane recipe', async () => {
  const cell = await resolveLaneCell({
    args: { work_type: 'test_fix', recipe_ref: 'lib/a.js#frag' },
    scopePaths: ['lib/a.js'], protectedPaths: [], policy: {}, repoRoot: '/repo', deps: { runGit: GIT_OK },
  });
  assert.equal(cell.nature, 'recipe');
  assert.equal(cell.natureReason, 'recipe_ref');
  assert.equal(cell.recipeRef, 'lib/a.js#frag');
  assert.equal(cell.cell, 'test_fix/recipe/ordinary');
});

test('a transform with a replayable command is none/transform_replayable; without one it is not', async () => {
  const replayable = await resolveLaneCell({
    args: { work_type: 'transform', transform_cmd: 'node bin/x.js a b' },
    scopePaths: ['lib/a.js'], protectedPaths: [], policy: {},
  });
  assert.equal(replayable.nature, 'none');
  assert.equal(replayable.natureReason, 'transform_replayable');
  assert.equal(replayable.cell, 'transform/none/ordinary');

  // With NO command there is nothing to replay, so the cell falls through to the judgement rules.
  const bare = await resolveLaneCell({
    args: { work_type: 'transform' }, scopePaths: ['lib/a.js'], protectedPaths: [], policy: {},
  });
  assert.equal(bare.nature, 'judgement');
  assert.equal(bare.natureReason, 'nature_undeclared');
});

test('no resolvable work_type, and an adopted lane, both produce NO cell', async () => {
  // No work_type declared and no work_shape that maps to one: nothing to name, so null (never a refusal).
  assert.equal(await resolveLaneCell({ args: {}, scopePaths: ['lib/a.js'] }), null);
  // An adopted lane is untouched (its scope is its brief).
  assert.equal(await resolveLaneCell({ args: { work_type: 'feature' }, scopePaths: ['lib/a.js'], adopted: true }), null);
});

test('the risk records the protected overlay and the tooling class — protected beats tooling beats ordinary', async () => {
  const protectedCell = await resolveLaneCell({
    args: { work_type: 'bugfix' }, scopePaths: [`${CTM_DIR}/lib/landing/submit.js`], protectedPaths: ['**/lib/landing/**'], policy: {},
  });
  assert.equal(protectedCell.risk, 'protected');
  assert.equal(protectedCell.cell, 'bugfix/judgement/protected');

  const toolingCell = await resolveLaneCell({
    args: { work_type: 'tooling' }, scopePaths: ['lib/a.js'], protectedPaths: [], policy: {},
  });
  assert.equal(toolingCell.risk, 'gate_tooling');
  assert.equal(toolingCell.cell, 'tooling/judgement/gate_tooling');
});

test('JUDGEMENT_KINDS is the closed 7-value enum the schema advertises', () => {
  assert.deepEqual(JUDGEMENT_KINDS, [
    'matcher', 'ordering', 'contract', 'timing', 'external_contract', 'design_choice', 'per_site_behaviour',
  ]);
});

// --- (create path): every refusal happens BEFORE any write ---------------------------------------
//
// The door with the cell wired in, driven through the REAL store over an in-memory DB and a throwaway
// git repo. The launch, the worktree creator and the marker writer are spies, so asserting they were
// never called proves the refusal fired before the lane row, the enrollment, the worktree and the launch.

const EM = 'sess-em';
const AT = '2026-11-06T00:00:00.000Z';

const repos = makeRepoTracker();
const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) {
    try { db.close(); } catch { /* REPORT: best-effort temp cleanup */ }
  }
  repos.cleanup();
});

/** A one-program world over the real store, recording every store op it is asked to perform. */
function cellWorld() {
  const repo = repos.make();
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const ops = [];
  const mutate = (op, payload) => { ops.push(op); return store.mutate(op, payload); };
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const setting = { v: 1, em: {}, tl: { 'claude-code': { model: 'tl-model-strong', effort: 'high' } }, placement: { prefer_not: [] }, set_by: [] };
  return { db, repo, ops, mutate, programId, getSetting: (key, def) => (key === 'staffing_defaults' ? setting : def) };
}

function cellArgs(w, extra = {}) {
  return {
    program_id: w.programId, caller_session_id: EM, slug: 'lane-alpha', lane_class: 'implementation',
    why_session: 'multi_wp', scope_md: 'Land the alpha piece.', source_md: 'source bytes',
    repo_root: w.repo.dir, scope_paths: ['lib/program/report.js'], work_type: 'feature',
    ...extra,
  };
}

function cellDeps(w, spies, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: w.getSetting, listModelOptions: async () => ([{ model: 'tl-model-strong', health: 'healthy' }]) },
    machines: [{
      id: '', healthy: true, harnesses: { 'claude-code': { installed: true, authed: true } }, repos: [w.repo.dir],
      sample: { load1: 1, cores: 10, memUsedBytes: 1, memTotalBytes: 16, tasks: { running: 0 } },
    }],
    launch: async () => { spies.launch += 1; return { ok: true, ctm_session_id: 'sess-lane-1' }; },
    now: () => new Date(AT),
    createWorktree: async () => { spies.worktree += 1; return { path: path.join(w.repo.dir, '.claude', 'worktrees', 'lane-alpha') }; },
    writeLaneMarker: async (request) => { spies.marker.push(request); return { path: '/never' }; },
    ...overrides,
  };
}

test('(create path): a bad declared field is refused before the lane row, the worktree, the marker or the launch', async () => {
  const cases = [
    { name: 'judgement_kinds not an array', extra: { judgement_kinds: 'matcher' }, field: 'judgement_kinds' },
    { name: 'an unknown judgement kind', extra: { judgement_kinds: ['none'] }, field: 'judgement_kinds' },
    { name: 'an unresolved recipe_ref', extra: { recipe_ref: 'nope/missing.js' }, field: 'recipe_ref', runGit: GIT_MISS },
  ];
  for (const row of cases) {
    const w = cellWorld();
    const spies = { launch: 0, worktree: 0, marker: [] };
    const opsBefore = w.ops.length;
    await assert.rejects(
      laneCreate.createLane(cellArgs(w, row.extra), cellDeps(w, spies, row.runGit ? { runGit: row.runGit } : {})),
      (error) => error.code === 'invalid_request' && error.field === row.field,
    );
    assert.equal(spies.launch, 0, `${row.name}: nothing launched`);
    assert.equal(spies.worktree, 0, `${row.name}: no worktree created`);
    assert.equal(spies.marker.length, 0, `${row.name}: no marker written`);
    assert.equal(w.ops.slice(opsBefore).includes('programLaneCreate'), false, `${row.name}: no lane row written`);
  }
});

// --- The cell reaches the marker writer, key for key --------------------------------------------

test('a created lane hands the marker writer its cell (nature/reason/risk) and the declared fields', async () => {
  const w = cellWorld();
  const spies = { launch: 0, worktree: 0, marker: [] };
  await laneCreate.createLane(
    cellArgs(w, { work_type: 'bugfix', judgement_kinds: ['matcher', 'ordering'] }),
    cellDeps(w, spies),
  );

  assert.equal(spies.marker.length, 1, 'the marker is written exactly once');
  const request = spies.marker[0];
  assert.equal(request.cell, 'bugfix/judgement/ordinary');
  assert.equal(request.nature, 'judgement');
  assert.equal(request.natureReason, 'judgement_declared');
  assert.equal(request.risk, 'ordinary');
  assert.deepEqual(request.judgementKinds, ['matcher', 'ordering']);
  assert.equal(request.recipeRef, null, 'no recipe_ref declared ⇒ none carried');
});

test('a lane with no resolvable work_type carries NO cell to the marker (byte-identical marker)', async () => {
  const w = cellWorld();
  const spies = { launch: 0, worktree: 0, marker: [] };
  await laneCreate.createLane(cellArgs(w, { work_type: undefined, scope_paths: ['lib/program/report.js'] }), cellDeps(w, spies));

  assert.equal(spies.marker.length, 1);
  assert.equal('cell' in spies.marker[0], false, 'no cell ⇒ no cell keys on the request');
  assert.equal('nature' in spies.marker[0], false);
});

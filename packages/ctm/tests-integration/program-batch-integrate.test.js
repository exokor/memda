'use strict';

// @test-inputs: ../lib/program/batch-integrate.js ../lib/program/store-read.js ../lib/storage/program-store.js ../../../tools/check-isolated-commit.js ../../../tools/git-test-env.js ../../../tools/check-isolated-commit/

// The program BATCH INTEGRATOR against REAL git.
//
// Tier: integration — this file spawns git against a throwaway fixture repository (a real `main`, real
// lane branches, real merges, real commits). It drives integrate() through
// `productionIntegrationDeps` — the same async execFile wiring CTM runs — NOT through fakes, which is
// what makes "the committed golden equals what the generator produces on the combined tree"
// evidence about the production path rather than about a stub.
//
// CRITICAL: every git spawn here passes
// `env: sanitizedGitEnv()`, so a leaked ambient GIT_DIR can never redirect this file's git at the
// real repository.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { binScript, binDirName } = require('@memda/shared/repo-root');
const { copyFixtureClosure } = require('../../../tests/helpers/fixture-tree');
const { createProgramStore } = require('../lib/storage/program-store');
const integrate = require('../lib/program/batch-integrate');
const storeRead = require('../lib/program/store-read');
// The trust list `.ctm.json#program.regenerate` is gated by (see `integrationDeps`).
const trustedRepos = require('../lib/trusted-repos');

// The bin directory's NAME in THIS tree (`bin` here, `tools` in the OSS export), probed rather than
// spelled (packages/shared/repo-root.js). The fixture below IS a throwaway repository, so its bin directory
// only has to be the same one on every side: the writer, the generator command and the git spawn.
const BIN_DIR = binDirName(__dirname);

const FIXTURES = [];
const OPEN_DBS = [];
test.after(() => {
  for (const dir of FIXTURES) fs.rmSync(dir, { recursive: true, force: true });
  for (const db of OPEN_DBS) db.close();
});

// The trust list a fixture's `.ctm.json#program.regenerate` is gated by, pinned per
// test through the module's own `configure` seam (never a real settings read). Empty ⇒ nothing trusted
// (the module's no-seed default), so `trust()` is what lets a fixture's generator run.
let trustedDirs = [];
test.beforeEach(() => {
  trustedDirs = [];
  trustedRepos.configure({
    getSetting: (key, fallback) => (key === trustedRepos.SETTING_KEY ? trustedDirs : fallback),
  });
});
test.afterEach(() => {
  trustedRepos._reset();
});
function trust(...dirs) {
  trustedDirs = [...trustedDirs, ...dirs.filter(Boolean).map((dir) => fs.realpathSync(dir))];
}

const T0 = Date.parse('2026-11-06T00:00:00.000Z');

// The CTM project directory's NAME, spelled ONCE and derived from this tree. The export moves
// the CTM project directory to its export name and re-points only SOME spellings of it (a bare token
// literal, or a token inside a template literal like FAKE_GOLDEN_SCRIPT below, but not a
// `path.join(<fixture dir>, <ctm dir>, …)` run), so a file that spells it in two places
// ends up with the fixture in one directory and the generated script looking in another. The fixture
// is a throwaway repository — nothing outside this file reads its layout — so the name only has to be
// the SAME on every side: the fixture writer, the generated script, the lane paths and the expected
// file lists all come from here.
const PROJECT_DIR = path.basename(path.resolve(__dirname, '..'));

/** `<project dir>/<segments…>`, repo-root relative (the spelling git reports inside the fixture). */
function projectPath(...segments) {
  return [PROJECT_DIR, ...segments].join('/');
}

/** git in a fixture: the ONE spawn helper, always env-scrubbed (tools/git-test-env.js). */
function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd, env: sanitizedGitEnv(), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options,
  });
}

function writeFile(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

// The fixture's stand-in for tools/regen-golden.sh <target>: one of the five generated-file families
// whose output is a pure function of the merged tree, so the test can re-derive it.
const FAKE_GOLDEN_SCRIPT = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const apiDir = path.join(root, ${JSON.stringify(PROJECT_DIR)}, 'lib', 'api');
const files = fs.readdirSync(apiDir).filter((name) => name.endsWith('.js')).sort();
const golden = files.map((name) => ({ file: name, body: fs.readFileSync(path.join(apiDir, name), 'utf8').trim() }));
fs.writeFileSync(path.join(root, ${JSON.stringify(PROJECT_DIR)}, 'lint', 'route-golden.json'), JSON.stringify(golden, null, 2) + '\\n');
`;

/**
 * A throwaway repository with the shape this integrator cares about: a `main`, a `.ctm.json` naming
 * one generator, a tiny `lib/api/`, a checked-in golden that the generator owns, and — because
 * production deps classify through a SUBPROCESS — the real repo-root `tools/check-isolated-commit.js`
 * (copied, not re-implemented: the fixture's check-isolated-commit rule is the repo's own).
 */
function mkFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  FIXTURES.push(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'ctm@test']);
  git(dir, ['config', 'user.name', 'CTM Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeFile(path.join(dir, '.gitignore'), '.worktrees/\n');
  writeFile(path.join(dir, '.ctm.json'), `${JSON.stringify({ program: { regenerate: [`node ${BIN_DIR}/fake-golden.js`] } }, null, 2)}\n`);
  writeFile(path.join(dir, BIN_DIR, 'fake-golden.js'), FAKE_GOLDEN_SCRIPT);
  writeFile(path.join(dir, PROJECT_DIR, 'lib', 'api', 'shared.js'), '// shared\n');
  writeFile(path.join(dir, PROJECT_DIR, 'lint', 'silent-catch-baseline.json'), '{}\n');
  // The checker and its real relative-require closure, read from the SAME bin directory this tree
  // probes (packages/shared/repo-root.js). Copied by closure, not by a hand-maintained sibling list: the
  // checker's own static runtime closure (split-file/metadata-relocation.js -> emit-cjs.js ->
  // rewrite-ops.js, freeze-merge-bound.js -> ledger-merge.js) is what the integrator's subprocess
  // loads, and `bounded.js` is the bin-dir PROBE script every real checkout carries
  // (packages/shared/repo-root.js BIN_PROBE_SCRIPT) — the fixture's bin dir has to answer that probe too.
  copyFixtureClosure({
    sourceRoot: path.dirname(binScript('check-isolated-commit.js', __dirname)),
    destRoot: path.join(dir, BIN_DIR),
    entries: ['check-isolated-commit.js', 'bounded.js'],
  });
  runGenerator(dir); // main's golden is the generator's own output for [shared.js]
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'main: fixture base']);
  return dir;
}

/** Run the fixture's golden generator in `cwd` (the production deps do the same via `bash -c`). */
function runGenerator(cwd) {
  execFileSync(process.execPath, [path.join(cwd, BIN_DIR, 'fake-golden.js')], {
    cwd, env: sanitizedGitEnv(), encoding: 'utf8',
  });
}

/** A lane branch off main with one commit; returns its tip. */
function mkBranch(dir, branch, files) {
  git(dir, ['checkout', '-q', '-b', branch, 'main']);
  for (const [rel, body] of Object.entries(files)) writeFile(path.join(dir, rel), body);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', `lane ${branch}`]);
  const tip = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '-q', 'main']);
  return tip;
}

/** The program store, a program, its lanes/members and ONE batch holding the given hand-ins. */
function seedBatch(dir, entries) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{}',
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', joinedAt: new Date(T0).toISOString() });
  const batchId = store.mutate('programBatchOpen', {
    programId, openedAt: new Date(T0).toISOString(), closesAt: new Date(T0 + 30 * 60_000).toISOString(),
  }).id;
  entries.forEach((entry, index) => {
    const ticketId = store.mutate('programLaneCreate', {
      programId, slug: entry.slug, title: entry.slug, laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: dir, ctmSessionId: `sess-${entry.slug}`,
      modelChoiceJson: '{}', createdAt: new Date(T0).toISOString(),
    }).ticket_id;
    store.mutate('programMemberUpsert', { ctmSessionId: `sess-${entry.slug}`, programId, role: 'tl', ticketId, joinedAt: new Date(T0).toISOString() });
    store.mutate('programBatchAddMember', {
      batchId, ticketId, branch: entry.branch, tip: entry.tip, base: 'main',
      pathsJson: JSON.stringify(entry.paths), precheckJson: '{}', state: 'pending',
      handedInAt: new Date(T0 + index * 4 * 60_000).toISOString(),
    });
  });
  return { db, store, programId, batchId };
}

/**
 * The production wiring: async execFile git, the real `.ctm.json#program.regenerate`, real commits
 * through whatever hook the fixture has (none — in the real repo the pre-commit hook IS the one gate)
 * `over` overrides individual deps (a fixture whose generator list is injected instead of read).
 *
 * The fixture's `.ctm.json#program.regenerate` is gated by the trust list, so every
 * fixture that expects its generator to run is TRUSTED here — pinned through `lib/trusted-repos.js`'s
 * own `configure` seam, exactly as `tests-integration/landing-repo-trust.test.js` pins it. The
 * refusal itself (untrusted ⇒ nothing spawned) is the unit tier's
 * (`tests/program-batch-integrate.test.js`).
 */
function integrationDeps(dir, over = {}) {
  trust(dir);
  return {
    ...integrate.productionIntegrationDeps({ repoRoot: dir, baseBranch: 'main', env: sanitizedGitEnv() }),
    ...over,
  };
}

// --- one batch commit on the combined tree ---

test('three fixture lanes touching lib/api produce ONE batch commit whose golden is the generator\'s output on the combined tree', async () => {
  const dir = mkFixture();
  const baseSha = git(dir, ['rev-parse', 'main']).trim();
  const entries = [
    { slug: 'lane-a', branch: 'lane/a', paths: [projectPath('lib', 'api', 'a.js')] },
    { slug: 'lane-b', branch: 'lane/b', paths: [projectPath('lib', 'api', 'b.js')] },
    { slug: 'lane-c', branch: 'lane/c', paths: [projectPath('lib', 'api', 'c.js'), projectPath('lint', 'silent-catch-baseline.json')] },
  ];
  entries[0].tip = mkBranch(dir, 'lane/a', { [projectPath('lib', 'api', 'a.js')]: "module.exports = 'a';\n" });
  entries[1].tip = mkBranch(dir, 'lane/b', { [projectPath('lib', 'api', 'b.js')]: "module.exports = 'b';\n" });
  entries[2].tip = mkBranch(dir, 'lane/c', {
    [projectPath('lib', 'api', 'c.js')]: "module.exports = 'c';\n",
    [projectPath('lint', 'silent-catch-baseline.json')]: '{"new.js::f": 1}\n',
  });
  const world = seedBatch(dir, entries);
  const deps = { ...integrationDeps(dir), db: world.db, mutate: world.store.mutate };

  const result = await integrate.integrate(world.batchId, { worktreeRoot: dir }, deps);

  assert.equal(result.state, 'gating');
  assert.equal(result.base_sha, baseSha, 'the integration base is current main');
  assert.ok(/^[0-9a-f]{40}$/.test(result.commit_sha), 'a real batch commit sha');
  assert.ok(/^[0-9a-f]{40}$/.test(result.followup_sha), 'the baseline change made a follow-up commit');
  assert.deepEqual(result.ejected, []);

  // ONE batch commit, directly on main: everything else was a transient merge the integrator collapsed.
  assert.equal(git(dir, ['rev-parse', `${result.commit_sha}^`]).trim(), baseSha, 'the batch commit sits on base');
  assert.equal(git(dir, ['rev-parse', `${result.followup_sha}^`]).trim(), result.commit_sha, 'exactly one follow-up commit on top');
  // The TIP is published as a local ref in the MAIN repo, so the landing queue can resolve it
  // (`land submit --branch program-batch/<id>`; the commits above live on a detached worktree).
  assert.equal(git(dir, ['rev-parse', `program-batch/${world.batchId}`]).trim(), result.followup_sha,
    'the ref is the batch tip — the follow-up sha, which sits on top');
  const batchFiles = git(dir, ['show', '--name-only', '--format=', result.commit_sha]).trim().split('\n').filter(Boolean).sort();
  assert.deepEqual(batchFiles, [
    projectPath('lib', 'api', 'a.js'),
    projectPath('lib', 'api', 'b.js'),
    projectPath('lib', 'api', 'c.js'),
    projectPath('lint', 'route-golden.json'),
  ], 'code + its companion golden are ONE commit');

  // The golden in that commit is EXACTLY what the generator produces on the combined tree: check out
  // the commit, re-run the generator, and prove the tree is still clean.
  const verifyDir = path.join(dir, '.worktrees', 'verify');
  git(dir, ['worktree', 'add', '--detach', '--force', verifyDir, result.commit_sha]);
  try {
    const committed = fs.readFileSync(path.join(verifyDir, PROJECT_DIR, 'lint', 'route-golden.json'), 'utf8');
    assert.deepEqual(JSON.parse(committed).map((row) => row.file), ['a.js', 'b.js', 'c.js', 'shared.js']);
    runGenerator(verifyDir);
    assert.equal(git(verifyDir, ['status', '--porcelain']), '', 'the committed golden already equals the generator output');
    assert.equal(fs.readFileSync(path.join(verifyDir, PROJECT_DIR, 'lint', 'route-golden.json'), 'utf8'), committed);
  } finally {
    git(dir, ['worktree', 'remove', '--force', '--force', verifyDir]);
  }

  // The batch row records the three shas, the state, and the two numbers.
  const row = storeRead.getBatch(world.db, world.batchId);
  assert.equal(row.state, 'gating');
  assert.equal(row.baseSha, baseSha);
  assert.equal(row.commitSha, result.commit_sha);
  assert.equal(row.followupSha, result.followup_sha);
  assert.equal(row.evidence.size, 3);
  assert.equal(row.evidence.handin_spread_ms, 8 * 60_000, 'three hand-ins, four minutes apart');
  assert.equal(row.evidence.batch_ref, `program-batch/${world.batchId}`, 'the evidence names the published ref');
  assert.deepEqual(row.evidence.generators.map((receipt) => [receipt.command, receipt.ok]), [[`node ${BIN_DIR}/fake-golden.js`, true]]);
  assert.deepEqual(storeRead.listBatchMembers(world.db, world.batchId).map((member) => member.state), ['merged', 'merged', 'merged']);
  // The integration worktree is cleaned up, so nothing is left locked for the next batch — and the ref
  // is in the MAIN repo, not that worktree.
  assert.equal(fs.existsSync(path.join(dir, '.worktrees', `land-batch-${world.batchId}`)), false);
  assert.equal(git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/program-batch/${world.batchId}`]).trim(),
    result.followup_sha);
});

// --- the ratchet follow-up commit ---

test('the follow-up commit carries only the ratchet files, and check-isolated-commit.js accepts it', async () => {
  const dir = mkFixture();
  const entries = [
    { slug: 'lane-a', branch: 'lane/a', paths: [projectPath('lib', 'api', 'a.js')], tip: null },
    {
      slug: 'lane-b', branch: 'lane/b',
      paths: [projectPath('lib', 'api', 'b.js'), projectPath('lint', 'silent-catch-baseline.json'), projectPath('tests', 'quarantine.json')],
      tip: null,
    },
  ];
  entries[0].tip = mkBranch(dir, 'lane/a', { [projectPath('lib', 'api', 'a.js')]: "module.exports = 'a';\n" });
  entries[1].tip = mkBranch(dir, 'lane/b', {
    [projectPath('lib', 'api', 'b.js')]: "module.exports = 'b';\n",
    [projectPath('lint', 'silent-catch-baseline.json')]: '{"new.js::f": 1}\n',
    [projectPath('tests', 'quarantine.json')]: '{}\n',
  });
  const world = seedBatch(dir, entries);
  const deps = { ...integrationDeps(dir), db: world.db, mutate: world.store.mutate };

  const result = await integrate.integrate(world.batchId, { worktreeRoot: dir }, deps);

  assert.equal(result.state, 'gating');
  const followupFiles = git(dir, ['show', '--name-only', '--format=', result.followup_sha]).trim().split('\n').filter(Boolean).sort();
  assert.deepEqual(followupFiles, [
    projectPath('lint', 'silent-catch-baseline.json'),
    projectPath('tests', 'quarantine.json'),
  ], 'lint baselines and quarantine go in their OWN commit');

  // The REAL script, on the follow-up's own file list, from inside the fixture repo.
  const checker = require('@memda/shared/repo-root').binScript('check-isolated-commit.js', __dirname);
  const runCheck = (files) => execFileSync(process.execPath, [checker, '--files', files.join(',')], {
    cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  assert.match(runCheck(followupFiles), /isolated commit: only sensitive\/evidence files staged/);

  // And the batch commit's own file list is accepted too: its golden is a COMPANION of lib/api/.
  const batchFiles = git(dir, ['show', '--name-only', '--format=', result.commit_sha]).trim().split('\n').filter(Boolean);
  assert.deepEqual(batchFiles.sort(), [
    projectPath('lib', 'api', 'a.js'),
    projectPath('lib', 'api', 'b.js'),
    projectPath('lint', 'route-golden.json'),
  ]);
  assert.match(runCheck(batchFiles), /no sensitive files staged/);
});

// --- the G-6 checker is found in EITHER layout -------------------------------------------------------

// The OSS export moves the repo-root bin/ to tools/ (packages/shared/repo-root.js BIN_DIR_CANDIDATES), and the
// export's path pass cannot re-spell `path.join(dir, 'bin', …)` when `dir` is a worktree parameter.
// RC parity: in an earlier release candidate every program batch failed `classify_failed` because classifyIsolated
// named `<worktree>/bin/check-isolated-commit.js`. Both layouts are modelled here, whichever tree
// this file runs in, so the tools tree proves the export layout too.
for (const layoutBinDir of ['bin', 'tools']) {
  test(`classifyIsolated finds the checker in a repo whose bin directory is ${layoutBinDir}/`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-classify-'));
    FIXTURES.push(dir);
    // The checker, its real relative-require closure, and the bin-dir probe script (packages/shared/repo-root.js
    // BIN_PROBE_SCRIPT) every real checkout carries — exactly what mkFixture lays down, in whichever
    // bin layout this test is standing in.
    copyFixtureClosure({
      sourceRoot: path.dirname(binScript('check-isolated-commit.js', __dirname)),
      destRoot: path.join(dir, layoutBinDir),
      entries: ['check-isolated-commit.js', 'bounded.js'],
    });
    const deps = integrationDeps(dir);
    const files = [projectPath('lib', 'api', 'a.js'), projectPath('tests', 'quarantine.json')];
    const parsed = await deps.classifyIsolated({ repoRoot: dir, files });
    assert.deepEqual(parsed, { batchFiles: [files[0]], followupFiles: [files[1]] });
  });
}

test('classifyIsolated with no checker in either layout is a loud classify_failed, never a guess', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-classify-'));
  FIXTURES.push(dir);
  await assert.rejects(integrationDeps(dir).classifyIsolated({ repoRoot: dir, files: [projectPath('lib', 'x.js')] }),
    (error) => error.code === 'classify_failed' && /BIN_DIR_NOT_FOUND|check-isolated-commit/.test(String(error.message)));
});

// --- The published ref, against real git ------------------------------------------------------------

test('the ref is a real local branch of the MAIN repo, a re-integration MOVES it, and a failed batch leaves none', async () => {
  const dir = mkFixture();
  const tip = mkBranch(dir, 'lane/a', { [projectPath('lib', 'api', 'a.js')]: "module.exports = 'a';\n" });
  const world = seedBatch(dir, [{ slug: 'lane-a', branch: 'lane/a', paths: [projectPath('lib', 'api', 'a.js')], tip }]);
  const deps = { ...integrationDeps(dir), db: world.db, mutate: world.store.mutate };
  const ref = `program-batch/${world.batchId}`;

  const first = await integrate.integrate(world.batchId, { worktreeRoot: dir }, deps);

  assert.equal(git(dir, ['rev-parse', ref]).trim(), first.commit_sha, 'no ratchet files -> the batch commit is the tip');
  assert.equal(storeRead.getBatch(world.db, world.batchId).evidence.batch_ref, ref);
  // One batch, one name — and the ref lives in the MAIN repo, not in the integration worktree that was
  // just removed (that is what makes it resolvable by the landing queue).
  assert.equal(fs.existsSync(path.join(dir, '.worktrees', `land-batch-${world.batchId}`)), false);
  assert.equal(git(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads/program-batch/']).trim(),
    `refs/heads/${ref}`);

  // The verdict handler failed the batch (so the ref was cleared there); a human retries it later, and
  // main has moved on in the meantime — the retry's tip is therefore genuinely different.
  await world.store.mutate('programBatchSetState', {
    id: world.batchId, state: 'failed', updatedAt: new Date(T0).toISOString(),
  });
  writeFile(path.join(dir, PROJECT_DIR, 'lib', 'api', 'other.js'), "module.exports = 'other';\n");
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'main moves on']);
  const second = await integrate.integrate(world.batchId, { worktreeRoot: dir }, deps);

  assert.notEqual(second.commit_sha, first.commit_sha, 'a new base sha -> a new batch commit');
  assert.equal(git(dir, ['rev-parse', ref]).trim(), second.commit_sha, 'the SAME ref was MOVED, not duplicated');
  assert.equal(git(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads/program-batch/']).trim(),
    `refs/heads/${ref}`, 'still exactly one ref for the batch');

  // And a batch that never commits (the generator failed) publishes nothing at all.
  const failedDir = mkFixture();
  const failedTip = mkBranch(failedDir, 'lane/f', { [projectPath('lib', 'api', 'f.js')]: "module.exports = 'f';\n" });
  const failedWorld = seedBatch(failedDir, [
    { slug: 'lane-f', branch: 'lane/f', paths: [projectPath('lib', 'api', 'f.js')], tip: failedTip },
  ]);
  const failedDeps = {
    ...integrationDeps(failedDir, { generators: [`node ${BIN_DIR}/fake-golden.js && exit 3`] }),
    db: failedWorld.db, mutate: failedWorld.store.mutate,
  };

  const failedResult = await integrate.integrate(failedWorld.batchId, { worktreeRoot: failedDir }, failedDeps);

  assert.equal(failedResult.state, 'failed');
  assert.throws(() => git(failedDir, ['rev-parse', '--verify', '--quiet', `refs/heads/program-batch/${failedWorld.batchId}`]),
    'a batch with no commit has no ref to land');
});

// --- The re-integration door, against real git -------------------------------------------------------

test('a `gating` batch is re-integrable with the flag alone, and the round MOVES the ref', async () => {
  const dir = mkFixture();
  const aTip = mkBranch(dir, 'lane/a', { [projectPath('lib', 'api', 'a.js')]: "module.exports = 'a';\n" });
  const bTip = mkBranch(dir, 'lane/b', { [projectPath('lib', 'api', 'b.js')]: "module.exports = 'b';\n" });
  const world = seedBatch(dir, [
    { slug: 'lane-a', branch: 'lane/a', paths: [projectPath('lib', 'api', 'a.js')], tip: aTip },
    { slug: 'lane-b', branch: 'lane/b', paths: [projectPath('lib', 'api', 'b.js')], tip: bTip },
  ]);
  const deps = { ...integrationDeps(dir), db: world.db, mutate: world.store.mutate };
  const ref = `program-batch/${world.batchId}`;
  const members = storeRead.listBatchMembers(world.db, world.batchId).map((row) => row.ticketId);

  const first = await integrate.integrate(world.batchId, { worktreeRoot: dir }, deps);
  assert.equal(storeRead.getBatch(world.db, world.batchId).state, 'gating');

  // Without the flag this is exactly the refusal the rounds used to hit — the state above — and the
  // ref does not move.
  await assert.rejects(
    integrate.integrate(world.batchId, { worktreeRoot: dir, members: [members[0]] }, deps),
    (error) => error.code === 'batch_already_integrated' && error.state === 'gating',
  );
  assert.equal(git(dir, ['rev-parse', ref]).trim(), first.commit_sha);

  // With it, the round integrates the remainder on current main, through the normal hook, and the one
  // ref for this batch names the round's tip — so a later PASS can land it.
  const round = await integrate.integrate(
    world.batchId, { worktreeRoot: dir, members: [members[1]], reintegrate: true }, deps,
  );
  assert.equal(round.state, 'gating');
  assert.equal(round.size, 1, 'the round is the subset the verdict attributed away from');
  assert.notEqual(round.commit_sha, first.commit_sha, 'a new base/revision -> a new batch commit');
  assert.equal(git(dir, ['rev-parse', ref]).trim(), round.commit_sha, 'the same ref, at the round tip');
  assert.equal(git(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads/program-batch/']).trim(),
    `refs/heads/${ref}`, 'still exactly one ref for the batch');
  assert.match(git(dir, ['log', '-1', '--format=%s', round.commit_sha]).trim(), /integrate 1 lane change\(s\)/);
});

// --- (b) a real conflict --------------------------------------------------------------------------

test('a real conflicting member is ejected with the unmerged paths, and the others still integrate', async () => {
  const dir = mkFixture();
  const entries = [
    { slug: 'lane-x', branch: 'lane/x', paths: [projectPath('lib', 'api', 'shared.js')], tip: null },
    { slug: 'lane-y', branch: 'lane/y', paths: [projectPath('lib', 'api', 'shared.js')], tip: null },
    { slug: 'lane-z', branch: 'lane/z', paths: [projectPath('lib', 'api', 'z.js')], tip: null },
  ];
  entries[0].tip = mkBranch(dir, 'lane/x', { [projectPath('lib', 'api', 'shared.js')]: "module.exports = 'x';\n" });
  entries[1].tip = mkBranch(dir, 'lane/y', { [projectPath('lib', 'api', 'shared.js')]: "module.exports = 'y';\n" });
  entries[2].tip = mkBranch(dir, 'lane/z', { [projectPath('lib', 'api', 'z.js')]: "module.exports = 'z';\n" });
  const world = seedBatch(dir, entries);
  const deps = { ...integrationDeps(dir), db: world.db, mutate: world.store.mutate };

  const result = await integrate.integrate(world.batchId, { worktreeRoot: dir }, deps);

  assert.equal(result.state, 'gating');
  assert.equal(result.ejected.length, 1, 'exactly the second writer of shared.js is ejected');
  const members = storeRead.listBatchMembers(world.db, world.batchId);
  assert.equal(result.ejected[0].ticket_id, members[1].ticketId, 'the SECOND hand-in lost, in hand-in order');
  assert.deepEqual(result.ejected[0].conflict_preview.paths, [projectPath('lib', 'api', 'shared.js')]);
  // The preview's `base` is the chain head git was sitting on when the merge refused — lane/x's own
  // merge commit, whose second parent is lane/x's tip (the queue's onSkip contract).
  assert.match(result.ejected[0].conflict_preview.base, /^[0-9a-f]{40}$/);
  assert.equal(git(dir, ['rev-parse', `${result.ejected[0].conflict_preview.base}^2`]).trim(), entries[0].tip);
  // The member row carries the preview, and batchStatus surfaces it.
  const ejectedMember = members.find((member) => member.state === 'ejected');
  assert.deepEqual(JSON.parse(ejectedMember.ejectReason), result.ejected[0].conflict_preview);
  // The lane was woken with a program event through the STORE (production deps carry no router).
  const events = world.db.prepare("SELECT * FROM program_events WHERE kind = 'lane.stage'").all();
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0].payload_json).reason, 'batch_ejected');
  assert.equal(events[0].target_ctm_session_id, 'sess-lane-y');
  // The other two integrated, and the batch's golden is the generator's output for the survivors.
  assert.deepEqual(
    storeRead.listBatchMembers(world.db, world.batchId).map((member) => member.state),
    ['merged', 'ejected', 'merged'],
  );
  // The ejected member's rejected work is nowhere in the commit.
  assert.equal(
    git(dir, ['show', `${result.commit_sha}:${projectPath('lib', 'api', 'shared.js')}`]).trim(),
    "module.exports = 'x';",
    'the first writer wins',
  );
  assert.match(git(dir, ['show', `${result.commit_sha}:${projectPath('lib', 'api', 'z.js')}`]), /'z'/);
  const committed = JSON.parse(git(dir, ['show', `${result.commit_sha}:${projectPath('lint', 'route-golden.json')}`]));
  assert.deepEqual(committed.map((row) => row.file), ['shared.js', 'z.js']);
});

// --- (c)/(d) a failing generator, against real git ------------------------------------------------

test('a failing generator fails the batch closed on real git too: not a byte is committed', async () => {
  const dir = mkFixture();
  const tip = mkBranch(dir, 'lane/a', { [projectPath('lib', 'api', 'a.js')]: "module.exports = 'a';\n" });
  const world = seedBatch(dir, [{ slug: 'lane-a', branch: 'lane/a', paths: [projectPath('lib', 'api', 'a.js')], tip }]);
  const baseSha = git(dir, ['rev-parse', 'main']).trim();
  const deps = {
    ...integrationDeps(dir, { generators: [`node ${BIN_DIR}/fake-golden.js && exit 3`] }),
    db: world.db, mutate: world.store.mutate,
  };

  const result = await integrate.integrate(world.batchId, { worktreeRoot: dir }, deps);

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'generator_failed');
  assert.equal(result.commit_sha, null);
  assert.equal(result.generator.code, 3);
  assert.equal(git(dir, ['rev-parse', 'main']).trim(), baseSha, 'main did not move');
  const row = storeRead.getBatch(world.db, world.batchId);
  assert.equal(row.state, 'failed');
  assert.equal(row.commitSha, null);
  assert.equal(row.evidence.reason, 'generator_failed');
  assert.equal(row.evidence.size, 1, 'evidence is recorded even when the batch fails');
  assert.equal(storeRead.listBatchMembers(world.db, world.batchId)[0].state, 'merged');
});

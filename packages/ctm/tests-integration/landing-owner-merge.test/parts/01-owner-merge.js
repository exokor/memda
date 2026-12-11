'use strict';
const S = require('../state');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');



function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  S.tmpDirs.push(dir);
  return dir;
}

// Fixture git: no leaked GIT_*, no system config, no user global config.
function gitEnv(extra) {
  return {
    ...S.sanitizedGitEnv({ ...process.env, ...S.IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args, extraEnv) {
  return S.spawnSync('git', args, { cwd, env: S.sanitizedGitEnv(gitEnv(extraEnv)), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function runOk(cwd, args, extraEnv) {
  const res = runGit(cwd, args, extraEnv);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

// The `land` CLI as a child process — only the read verb `status` and the no-argument `merge` usage
// path use it here; every merge in this file goes through the module so the starter and the gate can
// be injected.
function runLand(cwd, args, extraEnv) {
  const env = gitEnv({
    CTM_SESSION_ID: '',
    // A runner is handed to a transient `systemd-run --user --scope` unit whenever INVOCATION_ID is
    // set, which a gate run inside ctm.service exports to every descendant. A scratch world must
    // never ask the HOST's user manager for a unit.
    INVOCATION_ID: '',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    NODE_OPTIONS: S.detachedFixtureNodeOptions(),
    ...(extraEnv || {}),
  });
  delete env.CTM_SESSION_ID;
  return S.spawnSync(process.execPath, [S.LAND, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function tipOf(repo, rev) {
  return runOk(repo, ['rev-parse', rev]).trim();
}

// --- fixtures ------------------------------------------------------------------------------------

// A scratch repository with the target `main` and four branches around it:
//   base ── A (main, shared.txt = 'main') ── fast ── ... and `race` (both descendants of A)
//       └─ side   (its own file: merges into A cleanly)
//       └─ clash  (shared.txt = 'clash': conflicts with A)
// Every commit is made BEFORE the guard is installed: `git commit` moves refs/heads/main, which the
// guard would (correctly) refuse.
function mkWorld(prefix) {
  const dir = mkTmp(prefix);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', S.IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', S.IDENTITY.GIT_AUTHOR_EMAIL]);
  writeFile(path.join(repo, 'shared.txt'), 'base\n');
  // Every world in this file now carries the derived-pin fixtures, so the check runs GREEN on
  // the merges these cases are about (the shape a real repository has: the check scripts and their
  // ledgers exist and pass) and each case keeps asserting the refusal it is named for. The RED pin
  // cases are the block at the bottom, which builds its own world on top of this one.
  writePinFixtures(repo, { ceiling: 0 });
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  const base = tipOf(repo, 'main');

  runOk(repo, ['checkout', '-q', '-b', 'side', base]);
  writeFile(path.join(repo, 'side.txt'), 'side\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'side']);
  const side = tipOf(repo, 'side');

  runOk(repo, ['checkout', '-q', '-b', 'clash', base]);
  writeFile(path.join(repo, 'shared.txt'), 'clash\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'clash']);
  const clash = tipOf(repo, 'clash');

  runOk(repo, ['checkout', '-q', 'main']);
  writeFile(path.join(repo, 'shared.txt'), 'main\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'main advance']);
  const main = tipOf(repo, 'main');

  runOk(repo, ['checkout', '-q', '-b', 'fast', main]);
  writeFile(path.join(repo, 'fast.txt'), 'fast\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'fast']);
  const fast = tipOf(repo, 'fast');

  runOk(repo, ['checkout', '-q', '-b', 'race', main]);
  writeFile(path.join(repo, 'race.txt'), 'race\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'race']);
  const race = tipOf(repo, 'race');

  runOk(repo, ['checkout', '-q', 'main']);
  installGuard(repo);
  return { dir, repo, base, side, clash, main, fast, race };
}

function installGuard(repo) {
  const res = runLand(repo, ['guard', 'install']);
  assert.strictEqual(res.status, 0, `land guard install failed: ${res.stderr}`);
}

// A branch of `main` whose fast-forward REWRITES shared.txt — the shape that makes a local edit to
// that path OVERLAP the move (git refuses; it tolerates dirt on paths the move does not touch). The
// commits happen on the throwaway branch, never on the target: the guard fences refs/heads/main only.
function branchAdvancingShared(world, name) {
  runOk(world.repo, ['checkout', '-q', '-b', name, world.main]);
  writeFile(path.join(world.repo, 'shared.txt'), `${name}\n`);
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', name]);
  const tip = tipOf(world.repo, name);
  runOk(world.repo, ['checkout', '-q', 'main']);
  return tip;
}

function checkout(repo, branch) {
  runOk(repo, ['checkout', '-q', branch]);
  assert.strictEqual(tipOf(repo, 'HEAD'), tipOf(repo, branch), `HEAD is not ${branch}`);
}

// The production shape is a LINKED checkout of the merged branch beside the repository
// root, with the target (`main`) still checked out at the root. The path deliberately carries a space
// so a whitespace-splitting worktree reader cannot be the thing that makes these cases pass.
function linkedCheckout(repo, prefix, branch) {
  const dir = path.join(mkTmp(prefix), 'linked source');
  runOk(repo, ['worktree', 'add', '-q', dir, branch]);
  assert.strictEqual(tipOf(dir, 'HEAD'), tipOf(repo, branch), `the linked checkout is on ${branch}`);
  return dir;
}

// The blob oid the checkout's INDEX holds for `rel`, or null when the index does not know the path.
// `ls-files -s` is an index READ (it never refreshes or rewrites the index), so comparing it against
// `HEAD:<rel>` proves the index really moved with the checkout instead of merely being read back.
function indexBlobOf(dir, rel) {
  const line = runOk(dir, ['ls-files', '-s', '--', rel]).trim();
  return line ? line.split(/\s+/)[1] : null;
}

// The bytes a caller can prove UNCHANGED around a refused merge: the named refs, the checkout's own
// HEAD, its index ENTRIES (`ls-files -s`, which never refreshes the index), the porcelain status and
// the tracked files on disk. `for-each-ref` is deliberately NOT used: every worktree of one repository
// shares its refs, so a foreign ref moving is not this checkout moving.
function checkoutState(dir, { refs = [], files = [] } = {}) {
  return {
    refs: refs.map((ref) => `${ref} ${runOk(dir, ['rev-parse', ref]).trim()}`),
    head: runOk(dir, ['rev-parse', 'HEAD']).trim(),
    index: runOk(dir, ['ls-files', '-s']).trim(),
    status: runOk(dir, ['status', '--porcelain']).trim(),
    files: files.map((rel) => {
      const file = path.join(dir, rel);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    }),
  };
}

// The attestation CTM writes before it spawns the merge.
function attest(repo, fields) {
  return S.ownerMerge.createReceipt({
    common: S.commonDir(repo),
    session: 'sess-1',
    quote: 'merge that branch',
    rowRef: 'row-1',
    saidAt: '2026-11-10T11:59:00.000Z',
    target: 'main',
    dirty: false,
    now: S.NOW,
    ...fields,
  });
}

// A startCheck stub: `land merge` must never be able to start a real durable job in this file.
function stubStart(dir) {
  const calls = [];
  const startCheck = async (receipt, opts) => {
    calls.push({ receipt, opts });
    return { dir };
  };
  startCheck.calls = calls;
  return startCheck;
}

// The stopJob stub: the same rule — no case here runs a real `durable-job stop`.
function stubStop() {
  const calls = [];
  const stopJob = async (args) => {
    calls.push(args);
    return { ...args };
  };
  stopJob.calls = calls;
  return stopJob;
}

// Every metrics line in the scratch repo (appendMetric writes `<root>/metrics/<day>.jsonl`).
function metricsRows(repo) {
  const dir = path.join(S.commonDir(repo), 'landing', 'metrics');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

function ownerMergeRows(repo) {
  return metricsRows(repo).filter((row) => row && row.event === 'owner_merge');
}

function receiptOf(repo, id) {
  return S.ownerMerge.readReceipt(S.commonDir(repo), id);
}

// A receipt that looks like a FINISHED merge with a live check, without running one (the
// supersede scan reads receipts, not jobs, so a receipt is all a case needs).
function seedMergedReceipt(world, { branch, tip, to, dir }) {
  const created = attest(world.repo, { branch, tip });
  return S.ownerMerge.writeReceipt(S.commonDir(world.repo), {
    ...created.receipt,
    state: 'merged',
    from: world.base,
    to,
    check: { state: 'running', dir, log: null, failedPhases: [] },
  });
}

function jobState(repo, id) {
  return S.queue.readJob(path.join(S.commonDir(repo), 'landing'), id);
}

// The canonical scratch job record (landing-queue.test.js's fixture).
function seedJob(repo, { id, branch, tip }) {
  const root = path.join(S.commonDir(repo), 'landing');
  S.queue.enqueue(root, {
    contract: 1,
    id,
    repo,
    branch,
    tip,
    title: `${id}: seeded`,
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPreview: null,
    overlapWithTarget: [],
    gateLog: null,
    timestamps: { queued: S.queue.nowIso() },
  });
  return id;
}

// --- the simulated race ----------------------------------------------------------------------

// "main moves between build and move (simulated)". The module destructures `landTrain`
// from ./train when it loads, and `landTrain` is the ONLY mover (a checked-out target
// fast-forwards, an unchecked-out one compare-and-swaps), so a ONE-SHOT patch of that export, with
// the module cache for owner-merge.js dropped, makes the target move exactly between the build and the
// move — the way a concurrent `land submit` would. The patched call then delegates to the real mover,
// which sees the moved ref. Nothing outside this file is patched, and the cache is cleaned up by the
// caller.
function ownerMergeWithRacedTarget(moveTarget) {
  // Every specifier is a literal, so the impact graph still follows this file (dynamic-require lint);
  // the cache key is the module's own resolved file, computed from `__dirname`.
  const ownerFile = path.join(S.__dirname, '..', 'lib', 'landing', 'owner-merge.js');
  const trainModule = require('../../../lib/landing/train');
  const real = trainModule.landTrain;
  trainModule.landTrain = function patchedLandTrain(cwd, target, train, expectedBase, opts) {
    trainModule.landTrain = real;
    moveTarget();
    return real(cwd, target, train, expectedBase, opts);
  };
  delete S.__require.cache[ownerFile];
  try {
    return require('../../../lib/landing/owner-merge');
  } finally {
    trainModule.landTrain = real;
  }
}

// --- The load smoke in front of the move and at the head of the check ---------------
//
// The fixture
// module references a name at top level that does not exist, which parses fine and
// throws the moment the file is REQUIRED (`node --check` passes it, a load does not).
function brokenModuleSource() {
  return [
    "'use strict';",
    '// The tail references a name the file no longer defines.',
    'module.exports = { configure: missingFacadeName };',
    '',
  ].join('\n');
}

function mkBrokenBranch(world, name) {
  runOk(world.repo, ['checkout', '-q', '-b', name, world.main]);
  writeFile(path.join(world.repo, S.BROKEN_REL), brokenModuleSource());
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', `${name}: add a module that cannot load`]);
  const tip = tipOf(world.repo, name);
  runOk(world.repo, ['checkout', '-q', 'main']);
  return tip;
}

// --- The facts the door reads before it writes a receipt -----------------------------------
//
// The reader is now ASYNC and
// every git call goes through the spawn broker, so this block also pins the ONE thing an async
// rewrite can silently lose: that a repository which cannot answer (a bad revision) still REFUSES
// with a typed error the route can map to 502 repo_facts_failed.

// A scratch repository on `main` with one commit and no `.ctm.json` — the layout the door's
// `target` default (`main`, then `master`, then `main`) is observable in. Realpath'd up front: git
// reports physical paths, and `--git-common-dir` is what the receipt is bound to.
function mkFactsRepo(prefix) {
  const dir = fs.realpathSync(mkTmp(prefix));
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', S.IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', S.IDENTITY.GIT_AUTHOR_EMAIL]);
  writeFile(path.join(dir, 'tracked.txt'), 'base\n');
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  return dir;
}

// The generator the refresh entry runs: it derives the INDEX from the branch's own source file, so the
// merged tree's copy is stale exactly while the source moved.
function indexGenerator() {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    `const out = path.join(process.cwd(), ${JSON.stringify(S.INDEX_REL)});`,
    "fs.mkdirSync(path.dirname(out), { recursive: true });",
    "fs.writeFileSync(out, `index of ${fs.readFileSync(path.join(process.cwd(), 'src.txt'), 'utf8').trim()}\\n`);",
    '',
  ].join('\n');
}

// Every `PIN_CHECKS` entry, as the stand-in script the module will actually run — at the path its own
// `cwdRel` + `argv[1]` resolve, so a check this module ever respells becomes a MISSING file (a red
// row), never a silent pass. The two project directories are materialized too, because the module runs
// the project-relative commands with those directories as cwd.
function writePinFixtures(repo, { ceiling = 0 } = {}) {
  // Several checks share one script path, so the table is collapsed FIRST: the ceiling-aware stub is
  // the one that must win, or a later `exit 0` entry would silently disarm the check the case is about.
  const scripts = new Map();
  for (const pin of S.PIN_CHECKS) {
    const file = path.join(repo, pin.cwdRel, pin.argv[1]);
    if (pin.check !== 'test-file-count:ctm' && scripts.has(file)) continue;
    scripts.set(file, pin.check === 'test-file-count:ctm' ? S.COUNT_LINT : 'process.exit(0);\n');
  }
  for (const [file, content] of scripts) writeFile(file, content);
  writeFile(path.join(repo, S.CTM_DIR, 'keep.txt'), 'fixture\n');
  writeFile(path.join(repo, S.MEMDA_DIR, 'keep.txt'), 'fixture\n');
  writeFile(path.join(repo, S.CTM_DIR, 'lint', 'test-file-count-baseline.json'), JSON.stringify({ ceilings: { [path.basename(S.CTM_DIR)]: ceiling } }));
  writeFile(path.join(repo, S.MEMDA_DIR, 'lint', 'test-file-count-baseline.json'), JSON.stringify({ ceilings: { [path.basename(S.MEMDA_DIR)]: 0 } }));
}

// The pin world: `mkWorld`'s repository plus the derived files, on a `pins` branch that FORKS before
// main's own advance (so the merge is a real two-parent commit) and a `main` that carries the
// committed policy `loadTargetLandingConfig` reads — and therefore the tracked INDEX that policy names.
//
// `tipTests` / `mainTests` are the *.test.js file names each side adds under `<ctm>/tests-integration`,
// which is the union both sides measure.
function mkPinWorld(prefix, { ceiling = 0, tipTests = [], mainTests = [] } = {}) {
  const world = mkWorld(prefix);
  const repo = world.repo;
  runOk(repo, ['checkout', '-q', '-b', 'pins', world.base]);
  // The ledger THIS world's ceiling lives in (the base commit carries the shared zero-ceiling one).
  writePinFixtures(repo, { ceiling });
  writeFile(path.join(repo, S.BIN_DIR, 'regen-index.js'), indexGenerator());
  writeFile(path.join(repo, 'src.txt'), 'source-tip\n');
  // Both sides carry the same committed INDEX: `loadTargetLandingConfig` reads the policy from the
  // TARGET branch while the tracked-path check runs against the working tree's own index, and the merge
  // has to be a clean one — so the derived pair is identical on both sides and only the SOURCE moved.
  writeFile(path.join(repo, '.ctm.json'), S.PIN_CONFIG(ceiling));
  writeFile(path.join(repo, S.CTM_DIR, 'docs', 'INDEX.html'), 'stale\n');
  for (const name of tipTests) writeFile(path.join(repo, S.CTM_DIR, 'tests-integration', name), '/* fixture */\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'pins: the derived files']);
  const pinsTip = tipOf(repo, 'pins');

  // main has to DIVERGE from the fork point, so the merge is a real two-parent commit (the test asserts
  // the parents), and `mainTests` is the half of the union that only exists on this side.
  runOk(repo, ['checkout', '-q', 'main']);
  writeFile(path.join(repo, 'main-side.txt'), 'main\n');
  // The policy `loadTargetLandingConfig` reads comes from the TARGET branch's committed `.ctm.json`
  // (`git show refs/heads/main:.ctm.json`) — the same entry the pins side carries, so the merge is
  // clean and the refresh pass really runs on the union.
  writeFile(path.join(repo, '.ctm.json'), S.PIN_CONFIG(ceiling));
  for (const name of mainTests) writeFile(path.join(repo, S.CTM_DIR, 'tests-integration', name), '/* fixture */\n');
  runOk(repo, ['add', '-A']);
  // The guard is installed by `mkWorld`; a direct commit on the target is the guard's own manual
  // fast-forward path (the same one the race case drives with `update-ref`). `LAND_MANUAL_RECORD=0` (the
  // race fixture), so this is world SETUP: the reason and the record's detached
  // check child stay out of it.
  runOk(repo, ['commit', '-qm', 'main: the union side'], { LAND_ALLOW_MANUAL: '1', LAND_MANUAL_RECORD: '0' });
  const mainTip = tipOf(repo, 'main');
  // The receipt is executed in the checkout of the branch it names.
  runOk(repo, ['checkout', '-q', 'pins']);
  return { ...world, pinsTip, mainTip };
}

// The probe worktree the check makes for one run, addressed exactly as production does.
function probeDirOf(repo, id) {
  return S.train.trainDirFor(S.train.trainsRoot(repo, S.commonDir(repo)).dir, id);
}

function mainIndex(repo) {
  return runOk(repo, ['show', `main:${S.INDEX_REL}`]);
}
exports.mkTmp = mkTmp;
exports.gitEnv = gitEnv;
exports.runGit = runGit;
exports.runOk = runOk;
exports.runLand = runLand;
exports.writeFile = writeFile;
exports.tipOf = tipOf;
exports.mkWorld = mkWorld;
exports.installGuard = installGuard;
exports.branchAdvancingShared = branchAdvancingShared;
exports.checkout = checkout;
exports.linkedCheckout = linkedCheckout;
exports.indexBlobOf = indexBlobOf;
exports.checkoutState = checkoutState;
exports.attest = attest;
exports.stubStart = stubStart;
exports.stubStop = stubStop;
exports.metricsRows = metricsRows;
exports.ownerMergeRows = ownerMergeRows;
exports.receiptOf = receiptOf;
exports.seedMergedReceipt = seedMergedReceipt;
exports.jobState = jobState;
exports.seedJob = seedJob;
exports.ownerMergeWithRacedTarget = ownerMergeWithRacedTarget;
exports.brokenModuleSource = brokenModuleSource;
exports.mkBrokenBranch = mkBrokenBranch;
exports.mkFactsRepo = mkFactsRepo;
exports.indexGenerator = indexGenerator;
exports.writePinFixtures = writePinFixtures;
exports.mkPinWorld = mkPinWorld;
exports.probeDirOf = probeDirOf;
exports.mainIndex = mainIndex;

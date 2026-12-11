'use strict';
// (privacy at merge-first admission): the admission must refuse a train whose OWN diff carries a
// path the privacy engine calls a leak, BEFORE the CAS — instead of admitting it and letting the
// post-merge verifier's `privacy` phase hold the validated fence as `publication_unsafe` after main has
// already moved.
//
// Why the injected scan is the right seam. The engine is a separate process (`tools/privacy/cli.js`), so
// the admission's decision is exactly "what did the engine answer for THIS diff?" — the runner is
// injected here, and the diff itself is read from a real scratch repository, so the cases below pin the
// two halves separately: (a) a leak verdict on a path the train ADDS refuses the member that added it and
// names the path; (b) a clean verdict admits unchanged; (c) a train that only DELETES a binary is not
// refused (the engine's own `--diff-filter=d` selection drops the deletion from the scan targets).
//
// Tier: unit, on scratch repositories under os.tmpdir() via the shared world helper — never this
// repository's own suite, never a port, never the real landing store.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('./helpers/landing-world');
const privacy = require('../lib/landing/admission-privacy');
const syncCli = require('../lib/landing/sync-cli');
const queue = require('../lib/landing/queue');
const { loadTargetLandingConfig } = require('../lib/landing/config');

const {
  mkWorld, makeBranch, seedJob, jobById, landingDir, runOk, cleanup, killChildren, mkTmp, initRepo,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// PNG magic bytes — a real binary the engine's `binaries` check classifies as `binary-unlisted`.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

// The world's (fake) engine file, written at the exact path the module probes so `gate` proceeds; the
// runner itself is always injected, so these bytes are never executed.
//
// It must be written AFTER the member branches exist: `makeBranch` ends with `git checkout <from>`, and a
// file written before it would have been committed onto the member branch (its `git add -A` takes
// everything untracked) and then removed by that checkout — leaving the worktree with no engine at all.
// Untracked, in the worktree, is exactly what the module's own existence probe is about.
function writeEngine(world, body = '// injected engine (never executed)\n') {
  const engine = path.join(world.repo, privacy.ENGINE_REL);
  fs.mkdirSync(path.dirname(engine), { recursive: true });
  fs.writeFileSync(engine, body);
}

// One drawn member: a job seeded in the queue and the train entry `admitTrain` would hand the gate. For a
// one-member draw the train commit IS that member's tip, which is what `builtTrain.train` is set to below.
function drawn(world, { id, branch, files, message }) {
  const tip = makeBranch(world.repo, branch, files, message || `${branch}: change`);
  const job = seedJob(world, { id, branch, tip });
  return { job, base: world.base, tree: tip, train: tip, tip };
}

function ctxOf(world) {
  return { root: landingDir(world) };
}

const scanReturning = (result, calls) => async (args) => { calls.push(args); return result; };

describe('merge-first admission refuses an unlisted binary', () => {
  test('(a) a job that ADDS an unlisted PNG is refused, and the path is named', async () => {
    const world = mkWorld();
    const leak = drawn(world, {
      id: 'job-png',
      branch: 'adds-png',
      files: { 'docs/evidence/shot.png': PNG, 'notes.txt': 'hello\n' },
    });
    const innocent = drawn(world, { id: 'job-text', branch: 'adds-text', files: { 'other.txt': 'text\n' } });
    writeEngine(world);
    const calls = [];
    const stdout = 'docs/evidence/shot.png:1 binaries binary-unlisted\n[privacy] verdict leak\n';
    const outcome = await privacy.gate({
      ctx: ctxOf(world),
      deps: { runPrivacyScan: scanReturning({ status: 1, stdout, stderr: '' }, calls) },
      config: {},
      workdir: world.repo,
      base: world.base,
      builtTrain: { train: leak.tip },
      inTrain: [leak, innocent],
      rest: [],
      jobId: 'train-png',
      signal: new AbortController().signal,
    });

    assert.ok(outcome, 'a leak verdict refuses the draw');
    assert.strictEqual(calls.length, 1, 'the engine was asked exactly once for the train diff');
    const held = queue.readJob(ctxOf(world).root, leak.job.id);
    assert.strictEqual(held.hold.reason, 'gate_failed', 'the culprit is held through the queue writer');
    assert.deepStrictEqual(held.hold.failing, ['docs/evidence/shot.png'], 'and the failing path is NAMED');
    assert.ok(outcome.settled.map((job) => job.id).includes(leak.job.id), 'the culprit is the settled member');
    const untouched = queue.readJob(ctxOf(world).root, innocent.job.id);
    assert.notStrictEqual(untouched.hold && untouched.hold.reason, 'gate_failed', 'the innocent member is not held');
    assert.ok(outcome.requeued.includes(innocent.job.id), 'the innocent member is requeued unharmed');
    assert.ok(!outcome.requeued.includes(leak.job.id), 'the culprit is not requeued');
  });

  test('(b) a job with no binary changes is admitted unchanged (no refusal)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-plain', branch: 'adds-note', files: { 'note.txt': 'plain\n' } });
    writeEngine(world);
    const calls = [];
    const outcome = await privacy.gate({
      ctx: ctxOf(world),
      deps: { runPrivacyScan: scanReturning({ status: 0, stdout: '[privacy] verdict clean\n', stderr: '' }, calls) },
      config: {},
      workdir: world.repo,
      base: world.base,
      builtTrain: { train: member.tip },
      inTrain: [member],
      rest: [],
      jobId: 'train-plain',
      signal: new AbortController().signal,
    });
    assert.strictEqual(outcome, null, 'a clean scan admits exactly as before');
    assert.strictEqual(calls.length, 1, 'and the train diff WAS scanned');
  });

  test('(c) a job that only DELETES a binary is not refused', async () => {
    const world = mkWorld();
    // Commit a binary on main, then a member that removes it.
    fs.mkdirSync(path.join(world.repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(world.repo, 'docs', 'old.png'), PNG);
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'add binary to main']);
    const base = runOk(world.repo, ['rev-parse', 'HEAD']).trim();
    runOk(world.repo, ['checkout', '-q', '-b', 'drops-png']);
    runOk(world.repo, ['rm', '-q', 'docs/old.png']);
    fs.writeFileSync(path.join(world.repo, 'kept.txt'), 'x\n');
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'delete the binary']);
    runOk(world.repo, ['checkout', '-q', 'main']);
    writeEngine(world);
    const commit = runOk(world.repo, ['rev-parse', 'drops-png']).trim();

    assert.deepStrictEqual(
      privacy.changedPaths(world.repo, base, commit),
      ['kept.txt'],
      'the deletion is excluded from the scan targets (the engine\'s own --diff-filter=d selection)',
    );

    const job = seedJob(world, { id: 'job-del', branch: 'drops-png', tip: commit });
    const calls = [];
    const outcome = await privacy.gate({
      ctx: ctxOf(world),
      deps: { runPrivacyScan: scanReturning({ status: 0, stdout: '[privacy] verdict clean\n', stderr: '' }, calls) },
      config: {},
      workdir: world.repo,
      base,
      builtTrain: { train: commit },
      inTrain: [{ job, base, tree: commit, train: commit }],
      rest: [],
      jobId: 'train-del',
      signal: new AbortController().signal,
    });
    assert.strictEqual(outcome, null, 'deleting a binary is never refused');
    assert.strictEqual(calls.length, 1, 'the scan runs on the one remaining text path');
    assert.deepStrictEqual(calls[0].changedPaths, ['kept.txt'], 'and the deleted binary was never a scan target');
    assert.strictEqual(jobById(world, 'job-del').hold, undefined, 'and the member keeps its place');
  });
});

describe('the shapes around the decision', () => {
  test('a train that changes no path is not scanned at all', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-noop', branch: 'noop', files: { 'n.txt': 'n\n' } });
    writeEngine(world);
    const calls = [];
    const outcome = await privacy.gate({
      ctx: ctxOf(world),
      deps: {
        changedPaths: () => [],
        runPrivacyScan: scanReturning({ status: 1, stdout: 'x.png:1 binaries binary-unlisted\n', stderr: '' }, calls),
      },
      config: {},
      workdir: world.repo,
      base: world.base,
      builtTrain: { train: member.tip },
      inTrain: [member],
      rest: [],
      jobId: 'train-noop',
      signal: new AbortController().signal,
    });
    assert.strictEqual(outcome, null);
    assert.strictEqual(calls.length, 0, 'nothing changed → no process spawned');
  });

  test('a tree with no privacy engine has no opinion (admitted unchanged)', async () => {
    const world = mkWorld(); // no tools/privacy/cli.js
    const member = drawn(world, { id: 'job-noeng', branch: 'adds', files: { 'a.txt': 'a\n' } });
    let called = 0;
    const outcome = await privacy.gate({
      ctx: ctxOf(world),
      deps: { runPrivacyScan: async () => { called += 1; return { status: 1, stdout: 'a.png:1 binaries binary-unlisted\n', stderr: '' }; } },
      config: {},
      workdir: world.repo,
      base: world.base,
      builtTrain: { train: member.tip },
      inTrain: [member],
      rest: [],
      jobId: 'train-noeng',
      signal: new AbortController().signal,
    });
    assert.strictEqual(outcome, null);
    assert.strictEqual(called, 0, 'no engine → no scan');
  });

  test('an unmeasured scan (exit 2) requeues every member, never refuses one', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-unm', branch: 'adds-u', files: { 'u.txt': 'u\n' } });
    writeEngine(world);
    const outcome = await privacy.gate({
      ctx: ctxOf(world),
      deps: { runPrivacyScan: async () => ({ status: 2, stdout: '', stderr: '[privacy] gitleaks unmeasured\n' }) },
      config: {},
      workdir: world.repo,
      base: world.base,
      builtTrain: { train: member.tip },
      inTrain: [member],
      rest: [],
      jobId: 'train-unm',
      signal: new AbortController().signal,
    });
    assert.ok(outcome, 'unmeasured is not a pass — the draw is handed back');
    assert.deepStrictEqual(outcome.requeued, ['job-unm']);
    const job = queue.readJob(ctxOf(world).root, 'job-unm');
    assert.notStrictEqual(job.hold && job.hold.reason, 'gate_failed', 'and the member is never blamed');
    assert.strictEqual(job.privacyUnmeasured, 1, 'the retry is counted');
  });

  test('the DEFAULT runner speaks to the engine and reads its exit code (no injected fake)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-real', branch: 'adds-real', files: { 'docs/shot.png': PNG } });
    const call = (jobId) => privacy.gate({
      ctx: ctxOf(world),
      config: {},
      workdir: world.repo,
      base: world.base,
      builtTrain: { train: member.tip },
      inTrain: [member],
      rest: [],
      jobId,
      signal: new AbortController().signal,
    });

    // Exit 0 with a clean report: admitted unchanged, and the engine was handed `scan` + the range.
    const argvFile = path.join(world.repo, 'engine-argv.json');
    writeEngine(world, `require('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2))); process.exit(0);\n`);
    assert.strictEqual(await call('train-real-clean'), null, 'exit 0 is a pass');
    const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
    assert.strictEqual(argv[0], 'scan', 'the engine is asked to scan');
    assert.deepStrictEqual(argv.slice(1, 3), ['--repo', world.repo], 'against the landing worktree');
    assert.deepStrictEqual(
      argv.slice(argv.indexOf('--changed-from'), argv.indexOf('--changed-from') + 2),
      ['--changed-from', world.base],
      'for exactly the train\'s own range',
    );

    // Exit 1 with one finding row: refused, on the path the row names.
    writeEngine(world, 'process.stdout.write("docs/shot.png:1 binaries binary-unlisted\\n"); process.exit(1);\n');
    const outcome = await call('train-real-leak');
    assert.ok(outcome, 'exit 1 is a refusal');
    assert.deepStrictEqual(outcome.settled.map((job) => job.id), ['job-real']);
    assert.deepStrictEqual(
      queue.readJob(ctxOf(world).root, 'job-real').hold.failing,
      ['docs/shot.png'],
      'the finding row names the held path',
    );

    // Exit 2: never a member verdict — requeued, never held.
    writeEngine(world, 'process.stderr.write("gitleaks missing\\n"); process.exit(2);\n');
    const unm = await call('train-real-unm');
    assert.deepStrictEqual(unm.requeued, ['job-real'], 'exit 2 hands the draw back');
  });

  test('the finding-row parser reads only `<path>:<line> <check> <rule>` rows', () => {
    // Verbatim the engine's own report for the defect's own shape (`node tools/privacy/cli.js scan
    // --repo <scratch> --source dest --rev <train> --changed-from <base> --dest oss --checks … --generic-only`
    // on a commit that adds one screenshot): exit 1, the summary lines all start with `[`, and the ONE
    // finding row is the path to hold.
    const stdout = [
      '[privacy] names clean scanned=2 findings=0 review=0',
      '[privacy] binaries leak scanned=2 findings=1 review=0',
      'docs/evidence/example-run/shot.png:1 binaries binary-unlisted',
      '[privacy] verdict leak',
    ].join('\n');
    assert.deepStrictEqual(privacy.findingPaths(stdout), ['docs/evidence/example-run/shot.png']);
    assert.deepStrictEqual(privacy.findingPaths('[privacy] verdict clean\n'), []);
    // The parser is a COPY of the verifier's own reader (so the admission module carries no import of the
    // attribution cluster): pin the two spellings together so a change to either cannot drift unnoticed.
    const attribution = require('../lib/landing/failure-attribution');
    assert.deepStrictEqual(privacy.findingPaths(stdout), attribution.privacyPaths(stdout), 'the admission parser and the verifier reader agree row for row');
  });

  test('PRIVACY_CHECKS carries corpus-fp beside hashed-terms (the admission asks what the gate asks)', () => {
    // The private-corpus fingerprint check joins the admission's check set, after hashed-terms,
    // so the admission's `--checks` can never judge less than the gate's `privacy` phase. An absent
    // corpus leaves the check a no-op (registered in the engine; see tests/privacy-corpus-fp-registration).
    const ids = privacy.PRIVACY_CHECKS.split(',');
    assert.ok(ids.includes('corpus-fp'), `corpus-fp missing from PRIVACY_CHECKS: ${privacy.PRIVACY_CHECKS}`);
    assert.equal(ids[ids.indexOf('hashed-terms') + 1], 'corpus-fp', `corpus-fp must follow hashed-terms: ${privacy.PRIVACY_CHECKS}`);
  });

  test('the wake paragraph names the path and carries a fix: line (never an exemption)', () => {
    const text = privacy.refusalWake({
      job: { id: 'j1', branch: 'b', tip: 'abc123456789' },
      paths: ['docs/evidence/shot.png'],
      command: 'node tools/privacy/cli.js scan --repo R --source tools',
    });
    assert.match(text, /docs\/evidence\/shot\.png/);
    assert.match(text, /fix:/);
    assert.match(text, /never add a privacy exemption/);
  });

  test('the switch turns the whole pass off', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-off', branch: 'adds-o', files: { 'o.txt': 'o\n' } });
    writeEngine(world);
    const saved = process.env.LAND_ADMISSION_PRIVACY;
    process.env.LAND_ADMISSION_PRIVACY = '0';
    let called = 0;
    try {
      const outcome = await privacy.gate({
        ctx: ctxOf(world),
        deps: { runPrivacyScan: async () => { called += 1; return { status: 1, stdout: 'x.png:1 binaries binary-unlisted\n', stderr: '' }; } },
        config: {},
        workdir: world.repo,
        base: world.base,
        builtTrain: { train: member.tip },
        inTrain: [member],
        rest: [],
        jobId: 'train-off',
        signal: new AbortController().signal,
      });
      assert.strictEqual(outcome, null);
      assert.strictEqual(called, 0);
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_PRIVACY; else process.env.LAND_ADMISSION_PRIVACY = saved;
    }
  });
});

// ================================================================================================
// The CLEAN-SYNC fast path refuses an unlisted binary too (sync-cli.js)
// ================================================================================================
//
// The export tool's merges land through the clean-sync fast path (`sync-cli.js#settleCleanSyncMember`): a merge
// that is clean and whose merged tree lints clean is CASed with NO gate run at all. That route had the
// SAME hole merge-first admission had — no privacy scan — so an unlisted binary origin adds could land
// unverified. It now calls the same `scanTrain` core (`admission-privacy.js#syncRefusal`) before its
// CAS, and these cases pin both halves of the decision on a real scratch world:
//   (a) a sync merge that ADDS an unlisted PNG is refused — the path is NAMED, nothing lands, and the
//       job keeps the caller's gate-first path;
//   (b) a clean sync merge is admitted unchanged (the scan still runs);
//   (c) an UNMEASURED scan (exit 2) is never a pass — the job is not landed here, exactly as an
//       inconclusive lint is not (the choice this route makes);
//   (d) `LAND_ADMISSION_PRIVACY=0` switches the sync-path scan off too.
//
// The engine is INJECTED (a separate process in production), so no real `tools/privacy/cli.js` need
// exist beyond the committed stub the module's existence probe reads.

const SYNC_CTM_JSON = `${JSON.stringify({
  landing: { target: 'main', mode: 'serial', guard: false, publish: { remote: 'origin', branch: 'main' } },
}, null, 2)}\n`;

// A committed stub at the exact path `scanTrain` probes, so the route proceeds to the injected runner;
// the bytes are never executed. Committed into the base commit, so the landing worktree stays clean and
// the stub is never part of the train's own diff.
function writeEngineAt(repo) {
  const engine = path.join(repo, privacy.ENGINE_REL);
  fs.mkdirSync(path.dirname(engine), { recursive: true });
  fs.writeFileSync(engine, '// injected engine (never executed)\n');
}

// A repository whose local `main` and origin's tip have DIVERGED (the divergence case), with
// origin's tip materialised as the remote-tracking ref a fetch leaves behind and the validated fence at
// `main`. `binary` puts a real PNG on origin's side — the unlisted binary the scan is about; `engine`
// false leaves the tree with no `tools/privacy/cli.js` at all.
function mkSyncWorld({ binary = false, engine = true } = {}) {
  const repo = mkTmp('landing-sync-priv-');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, '.ctm.json'), SYNC_CTM_JSON);
  if (engine) writeEngineAt(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);

  runOk(repo, ['checkout', '-q', '-b', 'landing/origin-main']);
  const added = binary ? 'docs/evidence/shot.png' : 'origin.txt';
  fs.mkdirSync(path.dirname(path.join(repo, added)), { recursive: true });
  fs.writeFileSync(path.join(repo, added), binary ? PNG : 'origin\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'origin: move on']);
  const originTip = runOk(repo, ['rev-parse', 'HEAD']).trim();
  runOk(repo, ['checkout', '-q', 'main']);

  fs.writeFileSync(path.join(repo, 'count.txt'), 'local-base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'main: local work']);
  const mainTip = runOk(repo, ['rev-parse', 'main']).trim();

  runOk(repo, ['update-ref', 'refs/remotes/origin/main', originTip]);
  runOk(repo, ['update-ref', 'refs/landing/validated/main', mainTip]);
  return { repo, mainTip, originTip };
}

// The sync job exactly as `sync-cli.syncJobRecord` writes it (the fields this route reads).
function syncJob(id, tip, repo) {
  return {
    contract: 1, id, kind: 'sync', syncAttempt: 1, repo: path.join(repo, '.git'),
    branch: 'landing/origin-main', tip, title: 'origin/main sync (attempt 1)',
    submittedBy: { session: null, pid: process.pid, cwd: repo }, state: 'queued', reason: null,
    priority: 'normal', priorityHistory: [], preemptions: 0, base: null, train: null, tree: null,
    verdict: null, conflictPaths: [], conflictPreview: null, overlapWithTarget: [], policySource: null,
    runnerPid: null, timestamps: { queued: queue.nowIso() }, gateLog: null,
  };
}

function syncCtx(repo, job) {
  const root = path.join(repo, '.git', 'landing');
  queue.enqueue(root, job);
  queue.updateJob(root, job.id, { state: 'in_progress' });
  return { root, cwd: repo, common: path.join(repo, '.git') };
}

// The runner's own deps for this route, with the gate made FATAL (a clean sync job that reached a gate
// would abort the test rather than pass quietly) and the privacy scan runner INJECTED.
function syncDeps(repo, runPrivacyScan) {
  const calls = { runJob: 0, landed: [] };
  return {
    calls,
    deps: {
      runJob: () => { calls.runJob += 1; throw new Error('a gate was spawned for a clean sync job'); },
      progress: () => {},
      submitterWorkdir: () => repo,
      branchRef: (target) => `refs/heads/${target}`,
      afterTrainLanded: async (ctxArg, records) => { calls.landed.push(...records); },
      ...(runPrivacyScan ? { runPrivacyScan } : {}),
    },
  };
}

// `sync-cli`'s process-level bindings (bin/land.js injects once at load); a case that wants the
// route's own progress lines passes its collector, exactly as the sync fast-path suite does.
function configureSync(progress = () => {}) {
  syncCli.configure({
    progress,
    emitLine: () => {},
    emitJson: () => {},
    emitJsonOrLine: () => {},
    delay: () => Promise.resolve(),
    context: (cwd) => ({ root: path.join(cwd, '.git', 'landing'), cwd, common: path.join(cwd, '.git') }),
    branchRef: (target) => `refs/heads/${target}`,
    spawnRunner: () => {},
    readGuardState: () => null,
    CONTRACT: 1,
    WAIT_TIMEOUT_MS: 60000,
    POLL_MS: 5,
  });
}

describe('the clean-sync fast path refuses an unlisted binary', () => {
  test('(a) a sync merge that ADDS an unlisted PNG is refused, the path is named, nothing lands', async () => {
    const world = mkSyncWorld({ binary: true });
    const config = loadTargetLandingConfig(world.repo);
    const job = syncJob('j-sync-png', world.originTip, world.repo);
    const ctx = syncCtx(world.repo, job);
    const lines = [];
    configureSync((line) => lines.push(line));
    const scanCalls = [];
    const { deps, calls } = syncDeps(world.repo, scanReturning({
      status: 1, stdout: 'docs/evidence/shot.png:1 binaries binary-unlisted\n[privacy] verdict leak\n', stderr: '',
    }, scanCalls));

    assert.strictEqual(syncCli.cleanSyncApplies({ cwd: world.repo, config, job, branchRef: deps.branchRef }), true, 'the merge itself is clean');

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.deepStrictEqual(step.settled, [], 'a leak lands nothing');
    assert.deepStrictEqual(step.rest.map((member) => member.id), [job.id], 'the caller\'s gate-first path owns it');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress', 'the job is not settled here');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.mainTip, 'the target did not move');
    assert.strictEqual(calls.runJob, 0, 'this route spawned no gate — the caller\'s path still does');
    assert.strictEqual(scanCalls.length, 1, 'the train\'s own diff was scanned exactly once');
    assert.deepStrictEqual(scanCalls[0].changedPaths, ['docs/evidence/shot.png'], 'on exactly the path the merge brings in');

    const refusal = lines.find((line) => /privacy/.test(line));
    assert.ok(refusal, `the refusal is what was said: ${lines.join(' | ')}`);
    assert.match(refusal, /docs\/evidence\/shot\.png/, 'the leaking path is NAMED');
    assert.match(refusal, /fix:/, 'and the fix line is present');
    assert.match(refusal, /never add a privacy exemption/, 'never an exemption');
    assert.match(refusal, /privacy_leak/, 'in the merge-first reason family');
  });

  test('(b) a clean sync merge is admitted unchanged (the scan still runs)', async () => {
    const world = mkSyncWorld();
    const job = syncJob('j-sync-clean', world.originTip, world.repo);
    const ctx = syncCtx(world.repo, job);
    configureSync();
    const scanCalls = [];
    const { deps, calls } = syncDeps(world.repo, scanReturning({ status: 0, stdout: '[privacy] verdict clean\n', stderr: '' }, scanCalls));

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.strictEqual(step.settled.length, 1, 'a clean sync lands');
    assert.deepStrictEqual(step.rest, [], 'and nothing is left for the gate-first path');
    assert.strictEqual(scanCalls.length, 1, 'the scan ran before the CAS');
    assert.strictEqual(calls.runJob, 0, 'no gate was spawned');
    const record = queue.readJob(ctx.root, job.id);
    assert.strictEqual(record.state, 'landed');
    assert.strictEqual(record.reason, 'merge_first');
    assert.notStrictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.mainTip, 'the landing moved main');
    assert.strictEqual(calls.landed.length, 1, 'the after-land hook runs (the publish half)');
  });

  test('(c) an unmeasured scan (exit 2) is never a pass: the job is not landed here', async () => {
    const world = mkSyncWorld({ binary: true });
    const job = syncJob('j-sync-unm', world.originTip, world.repo);
    const ctx = syncCtx(world.repo, job);
    const lines = [];
    configureSync((line) => lines.push(line));
    const { deps } = syncDeps(world.repo, async () => ({ status: 2, stdout: '', stderr: '[privacy] gitleaks unmeasured\n' }));

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.deepStrictEqual(step.settled, [], 'an unmeasured scan lands nothing');
    assert.deepStrictEqual(step.rest.map((member) => member.id), [job.id], 'the caller\'s gate-first path owns it');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress', 'the job is not settled here');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.mainTip, 'the target did not move');

    const refusal = lines.find((line) => /privacy_unmeasured/.test(line));
    assert.ok(refusal, `the choice is what was said: ${lines.join(' | ')}`);
    assert.match(refusal, /gate-first$/);
  });

  test('(d) LAND_ADMISSION_PRIVACY=0 switches the sync-path scan off too', async () => {
    const world = mkSyncWorld({ binary: true });
    const job = syncJob('j-sync-off', world.originTip, world.repo);
    const ctx = syncCtx(world.repo, job);
    configureSync();
    const scanCalls = [];
    const { deps } = syncDeps(world.repo, scanReturning({ status: 1, stdout: 'docs/evidence/shot.png:1 binaries binary-unlisted\n', stderr: '' }, scanCalls));
    const saved = process.env.LAND_ADMISSION_PRIVACY;
    process.env.LAND_ADMISSION_PRIVACY = '0';
    try {
      const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
      assert.strictEqual(step.settled.length, 1, 'with the switch off the fast path lands exactly as before');
      assert.strictEqual(scanCalls.length, 0, 'no scan was spawned');
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_PRIVACY; else process.env.LAND_ADMISSION_PRIVACY = saved;
    }
  });

  test('(e) a merge that names SEVERAL leaking paths refuses and names them all', async () => {
    const world = mkSyncWorld({ binary: true });
    const job = syncJob('j-sync-multi', world.originTip, world.repo);
    const ctx = syncCtx(world.repo, job);
    const lines = [];
    configureSync((line) => lines.push(line));
    const stdout = [
      'docs/evidence/a.png:1 binaries binary-unlisted',
      'docs/evidence/b.png:1 binaries binary-unlisted',
      '[privacy] verdict leak',
    ].join('\n');
    const { deps } = syncDeps(world.repo, async () => ({ status: 1, stdout, stderr: '' }));

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.deepStrictEqual(step.settled, [], 'a leak lands nothing');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.mainTip, 'the target did not move');
    const refusal = lines.find((line) => /privacy_leak/.test(line));
    assert.ok(refusal, `the refusal is what was said: ${lines.join(' | ')}`);
    assert.match(refusal, /docs\/evidence\/a\.png/, 'every leaking path is named');
    assert.match(refusal, /docs\/evidence\/b\.png/);
  });

  test('(f) a sync merge that only DELETES a binary is not refused', async () => {
    // A binary on base, origin removes it and adds text, main moves on its own file: the merge deletes
    // the binary and adds text — the engine's own `--diff-filter=d` drops the deletion from the targets.
    const repo = mkTmp('landing-sync-priv-del-');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, '.ctm.json'), SYNC_CTM_JSON);
    writeEngineAt(repo);
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'old.png'), PNG);
    fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);

    runOk(repo, ['checkout', '-q', '-b', 'landing/origin-main']);
    runOk(repo, ['rm', '-q', 'docs/old.png']);
    fs.writeFileSync(path.join(repo, 'origin.txt'), 'origin\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'origin: drop the binary']);
    const originTip = runOk(repo, ['rev-parse', 'HEAD']).trim();
    runOk(repo, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(repo, 'count.txt'), 'local-base\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'main: local work']);
    const mainTip = runOk(repo, ['rev-parse', 'main']).trim();
    runOk(repo, ['update-ref', 'refs/remotes/origin/main', originTip]);
    runOk(repo, ['update-ref', 'refs/landing/validated/main', mainTip]);

    const job = syncJob('j-sync-del', originTip, repo);
    const ctx = syncCtx(repo, job);
    configureSync();
    const scanCalls = [];
    const { deps } = syncDeps(repo, scanReturning({ status: 0, stdout: '[privacy] verdict clean\n', stderr: '' }, scanCalls));

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.strictEqual(step.settled.length, 1, 'deleting a binary is never refused');
    assert.deepStrictEqual(scanCalls[0].changedPaths, ['origin.txt'], 'the deleted binary is never a scan target');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'landed');
  });

  test('(g) a tree with no privacy engine has no opinion (the sync lands unchanged)', async () => {
    const world = mkSyncWorld({ binary: true, engine: false });
    const job = syncJob('j-sync-noeng', world.originTip, world.repo);
    const ctx = syncCtx(world.repo, job);
    configureSync();
    const scanCalls = [];
    const { deps } = syncDeps(world.repo, scanReturning({ status: 1, stdout: 'docs/evidence/shot.png:1 binaries binary-unlisted\n', stderr: '' }, scanCalls));

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.strictEqual(step.settled.length, 1, 'no engine → no opinion this module can run → the fast path lands');
    assert.strictEqual(scanCalls.length, 0, 'and no scan was spawned');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'landed');
  });
});

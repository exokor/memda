'use strict';
// The publish-side privacy belt: the SAME scan the merge-first admission (`gate`) and the
// clean-sync route (`syncRefusal`) already run records a TREE-keyed verdict under
// `<root>/privacy/<tree>.json`, and `publishRefusal` reads it back at the PUSH
// (`sync-cli.js#afterTrainLanded`, before `syncOnce`). The belt exists because a landing publishes
// `origin/main` itself: a tip carrying a prohibited term or an unlisted binary must not be pushed
// merely because its own tree was never put through the public privacy policy.
//
// The two failure shapes the belt used to get wrong are pinned here:
//   * a GATE-FIRST landing (no receipt, no merge-first stamp — `LAND_MERGE_FIRST=0`, a member handed to
//     `rest`, the clean-sync route refusing) PUBLISHES;
//   * a merge-first landing that ran the gate, with privacy ON and an engine on the tip tree, and left
//     NO receipt is REFUSED (the gate should have written one; its absence is the fail-closed case).
//
// The scan engine is a separate process (`tools/privacy/cli.js`), so the runner is INJECTED and the
// diff is read from a real scratch repository — never this repository's own suite, never a port, never
// the real landing store. Tier: unit, on scratch repositories under os.tmpdir() via the shared world
// helper.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('./helpers/landing-world');
const privacy = require('../lib/landing/admission-privacy');
const queue = require('../lib/landing/queue');

const {
  mkWorld, makeBranch, seedJob, landingDir, runOk, cleanup, killChildren, mkTmp, initRepo,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// PNG magic bytes — a real binary the engine's `binaries` check classifies as `binary-unlisted`.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

// The world's (fake) engine, written UNTRACKED in the worktree at the exact path `scanTrain`'s
// existence probe reads; the runner is always injected, so these bytes are never executed.
function writeEngine(world, body = '// injected engine (never executed)\n') {
  const engine = path.join(world.repo, privacy.ENGINE_REL);
  fs.mkdirSync(path.dirname(engine), { recursive: true });
  fs.writeFileSync(engine, body);
}

// One drawn member: a job seeded in the queue and the train entry `gate` reads. For a one-member draw
// the train commit IS that member's tip.
function drawn(world, { id, branch, files, message }) {
  const tip = makeBranch(world.repo, branch, files, message || `${branch}: change`);
  const job = seedJob(world, { id, branch, tip });
  return { job, base: world.base, tree: tip, train: tip, tip };
}

function ctxOf(world) {
  return { root: landingDir(world) };
}

const CLEAN_SCAN = () => ({ status: 0, stdout: '[privacy] verdict clean\n', stderr: '' });
const treeOfRev = (world, rev) => privacy.treeOf(world.repo, rev);
const receiptFileFor = (world, tree) => path.join(landingDir(world), 'privacy', `${tree}.json`);
const readReceiptFor = (world, tree) => JSON.parse(fs.readFileSync(receiptFileFor(world, tree), 'utf8'));
const mergeFirstJob = (id) => ({ id, state: 'landed', reason: 'merge_first', admission: 'merge_first' });

// Write a receipt directly (the unit seam), so a case can pin one verdict without a full gate run.
function writeReceipt(world, tip, scan) {
  return privacy.recordTreeVerdict({
    root: ctxOf(world).root, workdir: world.repo, train: tip, base: world.base, jobId: 'unit', scan,
  });
}

function callBelt(world, tip, jobs, deps) {
  return privacy.publishRefusal({
    root: ctxOf(world).root, cwd: world.repo, config: {}, tip, jobs, ...(deps ? { deps } : {}),
  });
}

// --- a repository whose origin/main has diverged (the sync route's shape) ------------------------

const SYNC_CTM_JSON = `${JSON.stringify({
  landing: { target: 'main', mode: 'serial', guard: false, publish: { remote: 'origin', branch: 'main' } },
}, null, 2)}\n`;

// A committed stub at the exact path `scanTrain` probes, so the route proceeds to the injected runner.
function writeEngineAt(repo) {
  const engine = path.join(repo, privacy.ENGINE_REL);
  fs.mkdirSync(path.dirname(engine), { recursive: true });
  fs.writeFileSync(engine, '// injected engine (never executed)\n');
}

function mkSyncWorld() {
  const repo = mkTmp('landing-belt-sync-');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, '.ctm.json'), SYNC_CTM_JSON);
  writeEngineAt(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);

  runOk(repo, ['checkout', '-q', '-b', 'landing/origin-main']);
  fs.writeFileSync(path.join(repo, 'origin.txt'), 'origin\n');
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

function syncCtx(repo, job) {
  const root = path.join(repo, '.git', 'landing');
  queue.enqueue(root, job);
  queue.updateJob(root, job.id, { state: 'in_progress' });
  return { root, cwd: repo, common: path.join(repo, '.git') };
}

function syncJob(id, tip, repo) {
  return { contract: 1, id, kind: 'sync', branch: 'landing/origin-main', tip, state: 'in_progress' };
}

describe('the admission records a tree-keyed receipt', () => {
  test('a clean train writes a receipt keyed by the train TREE', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-rc', branch: 'rc', files: { 'c.txt': 'c\n' } });
    writeEngine(world);
    const outcome = await privacy.gate({
      ctx: ctxOf(world), config: {}, workdir: world.repo, base: world.base,
      builtTrain: { train: member.tip }, inTrain: [member], rest: [], jobId: 'train-rc',
      signal: new AbortController().signal,
      deps: { runPrivacyScan: async () => CLEAN_SCAN() },
    });
    assert.strictEqual(outcome, null, 'a clean scan admits');
    const tree = treeOfRev(world, member.tip);
    assert.ok(tree, 'the train resolves to a tree id');
    assert.ok(fs.existsSync(receiptFileFor(world, tree)), 'a receipt keyed by the train TREE was written');
    const receipt = readReceiptFor(world, tree);
    assert.strictEqual(receipt.verdict, 'clean');
    assert.strictEqual(receipt.train, member.tip);
    assert.strictEqual(receipt.base, world.base);
    assert.strictEqual(receipt.jobId, 'train-rc');
    assert.strictEqual(receipt.paths, undefined, 'a clean verdict names no path');
  });

  test('a leak writes a receipt carrying path NAMES only (never a matched value)', async () => {
    const world = mkWorld();
    const leak = drawn(world, { id: 'job-rl', branch: 'rl', files: { 'docs/shot.png': PNG, 'n.txt': 'n\n' } });
    writeEngine(world);
    const stdout = [
      '[privacy] terms leak scanned=2 findings=1 review=0',
      'docs/shot.png:1 terms secret-rule TOPSECRETVALUE',
      '[privacy] verdict leak',
    ].join('\n');
    const outcome = await privacy.gate({
      ctx: ctxOf(world), config: {}, workdir: world.repo, base: world.base,
      builtTrain: { train: leak.tip }, inTrain: [leak], rest: [], jobId: 'train-rl',
      signal: new AbortController().signal,
      deps: { runPrivacyScan: async () => ({ status: 1, stdout, stderr: '' }) },
    });
    assert.ok(outcome, 'a leak refuses');
    const tree = treeOfRev(world, leak.tip);
    const receipt = readReceiptFor(world, tree);
    assert.strictEqual(receipt.verdict, 'leak');
    assert.deepStrictEqual(receipt.paths, ['docs/shot.png']);
    const raw = fs.readFileSync(receiptFileFor(world, tree), 'utf8');
    assert.ok(!raw.includes('TOPSECRETVALUE'), 'the matched value never reaches the receipt');
  });

  test('the clean-sync route records the same tree-keyed receipt', async () => {
    const world = mkSyncWorld();
    const job = syncJob('j-rfr', world.originTip, world.repo);
    const ctx = syncCtx(world.repo, job);
    const tree = treeOfRev(world, world.originTip);
    const refusal = await privacy.syncRefusal({
      ctx, job, workdir: world.repo, built: { base: world.mainTip, train: world.originTip, tree }, progress: () => {},
      deps: { runPrivacyScan: async () => CLEAN_SCAN() },
    });
    assert.strictEqual(refusal, null, 'a clean sync merge proceeds');
    const file = path.join(ctx.root, 'privacy', `${tree}.json`);
    assert.ok(fs.existsSync(file), 'the sync route wrote a tree-keyed receipt');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).verdict, 'clean');
  });

  test('a receipt write failure is REPORTED and never refuses a clean admission', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-wf', branch: 'wf', files: { 'w.txt': 'w\n' } });
    writeEngine(world);
    // A `root` that is a FILE: `<root>/privacy/` cannot be created.
    const rootFile = path.join(world.dir, 'root-is-a-file');
    fs.writeFileSync(rootFile, 'x');
    const lines = [];
    const outcome = await privacy.gate({
      ctx: { root: rootFile }, config: {}, workdir: world.repo, base: world.base,
      builtTrain: { train: member.tip }, inTrain: [member], rest: [], jobId: 'train-wf',
      signal: new AbortController().signal,
      deps: { progress: (line) => lines.push(line), runPrivacyScan: async () => CLEAN_SCAN() },
    });
    assert.strictEqual(outcome, null, 'a write failure never turns a clean admission into a refusal');
    assert.ok(lines.some((line) => /could not be written/.test(line)), `the failure is reported: ${lines.join(' | ')}`);
  });

  test('the switch OFF writes no receipt (a skip the gate never reached is not a verdict)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-off-r', branch: 'off-r', files: { 'o.txt': 'o\n' } });
    writeEngine(world);
    const saved = process.env.LAND_ADMISSION_PRIVACY;
    process.env.LAND_ADMISSION_PRIVACY = '0';
    try {
      const outcome = await privacy.gate({
        ctx: ctxOf(world), config: {}, workdir: world.repo, base: world.base,
        builtTrain: { train: member.tip }, inTrain: [member], rest: [], jobId: 'train-off-r',
        signal: new AbortController().signal,
        deps: { runPrivacyScan: async () => { throw new Error('no scan under the switch off'); } },
      });
      assert.strictEqual(outcome, null);
      assert.ok(!fs.existsSync(receiptFileFor(world, treeOfRev(world, member.tip))), 'no receipt is written');
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_PRIVACY; else process.env.LAND_ADMISSION_PRIVACY = saved;
    }
  });
});

describe('publishRefusal reads the receipt back at the push', () => {
  test('a leak receipt refuses; the message names the tree, the verdict and the fix', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-belt-leak', branch: 'bl', files: { 'docs/shot.png': PNG } });
    await writeReceipt(world, member.tip, { verdict: 'leak', paths: ['docs/shot.png'] });
    const held = await callBelt(world, member.tip, [mergeFirstJob('job-belt-leak')]);
    assert.ok(held, 'a leak verdict refuses the publish');
    assert.match(held.error.message, /leak/);
    assert.match(held.error.message, new RegExp(treeOfRev(world, member.tip).slice(0, 12)));
    assert.match(held.error.message, /fix:/);
    assert.match(held.error.message, /never add a privacy exemption/);
    assert.strictEqual(held.error.code, 'privacy_leak');
  });

  test('an unmeasured receipt refuses too', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-belt-um', branch: 'bu', files: { 'u.txt': 'u\n' } });
    await writeReceipt(world, member.tip, { verdict: 'unmeasured', reason: 'scan_unmeasured' });
    const held = await callBelt(world, member.tip, [mergeFirstJob('job-belt-um')]);
    assert.ok(held);
    assert.match(held.error.message, /unmeasured/);
  });

  test('an unmeasured receipt does NOT hold a gate-first landing of the same tree', async () => {
    // An unmeasured admission requeues the train to the gate-first path, which may land this exact tree
    // after its own privacy phase passed: that landing must publish.
    const world = mkWorld();
    const member = drawn(world, { id: 'job-belt-um-gf', branch: 'bugf', files: { 'u.txt': 'u\n' } });
    await writeReceipt(world, member.tip, { verdict: 'unmeasured', reason: 'scan_unmeasured' });
    assert.strictEqual(await callBelt(world, member.tip, [{ id: 'job-belt-um-gf', state: 'landed', reason: 'proven' }]), null);
  });

  test('a clean receipt and a skip receipt both publish', async () => {
    const clean = mkWorld();
    const cleanMember = drawn(clean, { id: 'job-belt-clean', branch: 'bc', files: { 'c.txt': 'c\n' } });
    await writeReceipt(clean, cleanMember.tip, { verdict: 'clean' });
    assert.strictEqual(await callBelt(clean, cleanMember.tip, [mergeFirstJob('job-belt-clean')]), null, 'clean publishes');

    const skip = mkWorld();
    const skipMember = drawn(skip, { id: 'job-belt-skip', branch: 'bs', files: { 's.txt': 's\n' } });
    await writeReceipt(skip, skipMember.tip, { verdict: 'skip', paths: [], reason: 'no_paths' });
    assert.strictEqual(await callBelt(skip, skipMember.tip, [mergeFirstJob('job-belt-skip')]), null, 'skip publishes');
  });

  test('a corrupt, verdict-less or unreadable receipt refuses (fail closed)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-belt-cor', branch: 'bcor', files: { 'x.txt': 'x\n' } });
    const file = receiptFileFor(world, treeOfRev(world, member.tip));
    fs.mkdirSync(path.dirname(file), { recursive: true });

    fs.writeFileSync(file, '{ not json');
    let held = await callBelt(world, member.tip, [mergeFirstJob('job-belt-cor')]);
    assert.ok(held, 'torn JSON refuses');
    assert.match(held.error.message, /corrupt/);

    fs.writeFileSync(file, '{"hello":1}');
    held = await callBelt(world, member.tip, [mergeFirstJob('job-belt-cor')]);
    assert.ok(held, 'JSON with no verdict refuses');
    assert.match(held.error.message, /corrupt/);

    fs.rmSync(file);
    fs.mkdirSync(file); // a directory in the receipt's place: unreadable
    held = await callBelt(world, member.tip, [mergeFirstJob('job-belt-cor')]);
    assert.ok(held, 'an unreadable receipt refuses');
    assert.match(held.error.message, /corrupt/);
  });

  test('a GATE-FIRST landing with no receipt publishes (definition of done)', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-gf', branch: 'gf', files: { 'g.txt': 'g\n' } });
    // No gate run → no receipt for this tree.
    assert.strictEqual(await callBelt(world, member.tip, [{ id: 'job-gf', state: 'landed', reason: 'proven' }]), null,
      'a gate-first landing (no admission: merge_first stamp) publishes');

    // A draw only PARTLY merge-first: the member handed to `rest` (gate-first) is enough to publish.
    assert.strictEqual(await callBelt(world, member.tip, [mergeFirstJob('job-gf'), { id: 'job-rest', state: 'landed', reason: 'proven' }]), null,
      'a member handed to rest is not merge-first → publish');

    // LAND_MERGE_FIRST=0 produces exactly the gate-first shape; the belt reads the record, not the flag.
    const saved = process.env.LAND_MERGE_FIRST;
    process.env.LAND_MERGE_FIRST = '0';
    try {
      assert.strictEqual(await callBelt(world, member.tip, [{ id: 'job-gf', state: 'landed', reason: 'proven' }]), null);
    } finally {
      if (saved === undefined) delete process.env.LAND_MERGE_FIRST; else process.env.LAND_MERGE_FIRST = saved;
    }
  });

  test('a merge-first landing whose tree has no receipt is refused (privacy on, engine present)', async () => {
    const world = mkWorld();
    // The engine is COMMITTED on the branch, so the tip TREE carries it
    // (`git cat-file -e <tip>:tools/privacy/cli.js`).
    const member = drawn(world, { id: 'job-mf', branch: 'mf', files: { [privacy.ENGINE_REL]: '// engine\n', 'm.txt': 'm\n' } });
    assert.strictEqual(privacy.treeHasEngine(world.repo, member.tip), true, 'the tip tree carries the engine');
    const held = await callBelt(world, member.tip, [mergeFirstJob('job-mf')]);
    assert.ok(held, 'the gate ran and should have left a receipt — refuse (fail closed)');
    assert.match(held.error.message, /missing/);
    assert.match(held.error.message, /fix:/);
  });

  test('privacy OFF, no engine on the tree, or an unresolvable tree all publish', async () => {
    const world = mkWorld();
    const member = drawn(world, { id: 'job-j', branch: 'j', files: { [privacy.ENGINE_REL]: '// engine\n', 'j.txt': 'j\n' } });
    const jobs = [mergeFirstJob('job-j')];

    const saved = process.env.LAND_ADMISSION_PRIVACY;
    process.env.LAND_ADMISSION_PRIVACY = '0';
    try {
      assert.strictEqual(await callBelt(world, member.tip, jobs), null, 'the switch off publishes');
    } finally {
      if (saved === undefined) delete process.env.LAND_ADMISSION_PRIVACY; else process.env.LAND_ADMISSION_PRIVACY = saved;
    }

    const noEngine = drawn(world, { id: 'job-ne', branch: 'ne', files: { 'ne.txt': 'ne\n' } });
    assert.strictEqual(await callBelt(world, noEngine.tip, jobs), null, 'no engine on the tip tree → nothing to judge');

    // A git failure resolving the tree is REPORTED, never a refusal.
    const lines = [];
    const held = await privacy.publishRefusal({
      root: ctxOf(world).root, cwd: path.join(world.repo, 'no-such-dir'), config: {}, tip: member.tip, jobs,
      deps: { progress: (line) => lines.push(line) },
    });
    assert.strictEqual(held, null, 'git cannot resolve the tree → publish');
    assert.ok(lines.some((line) => /could not be resolved/.test(line)), `the skip is reported: ${lines.join(' | ')}`);
  });
});

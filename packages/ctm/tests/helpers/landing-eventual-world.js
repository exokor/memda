'use strict';
// Scratch world for the integration transaction (ControlV2/progressV2).
//
// A throwaway Git repository with a REAL v2 control, progress record, journal, writer lease and ref,
// plus the transaction's own dependency seam. Only the proof-verified engine pin is injected, because
// proving one needs a materialized runtime checkout and a stored gate verdict that a scratch repo
// cannot carry; everything else is the production module. Nothing here touches production state.

const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../../tools/git-test-env');
const state = require('../../lib/landing/state');
const queue = require('../../lib/landing/queue');
const lease = require('../../lib/landing/lease');
const train = require('../../lib/landing/train');
const gitLib = require('../../lib/landing/git');
const publicationStore = require('../../lib/landing/publication-store');
const eventual = require('../../lib/landing/eventual-state');
const runtimePin = require('../../lib/landing/runtime-pin');
const journal = require('../../lib/landing/journal');
const transaction = require('../../lib/landing/integration-transaction');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing eventual world',
  GIT_AUTHOR_EMAIL: 'landing-eventual@example.com',
  GIT_COMMITTER_NAME: 'Landing eventual world',
  GIT_COMMITTER_EMAIL: 'landing-eventual@example.com',
};
// `<landing-lib-tree>:<cli-blob>` — the pin's own shape, so the record is one `readRuntimePin` accepts.
const ENGINE_REVISION = `${'b'.repeat(40)}:${'c'.repeat(40)}`;
const worlds = [];

// The scratch-repo command wrapper is `runGit`; the module exports the REAL git library as `git`,
// because a case that substitutes one read must spread a complete module (`{ ...git }`), and a
// function object spreads to nothing.
function runGit(repo, args) {
  const res = spawnSync('git', args, {
    cwd: repo,
    env: sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${repo}: ${res.stderr}`);
  return res.stdout.trim();
}

function commitFile(repo, file, content, message) {
  fs.writeFileSync(path.join(repo, file), content);
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-qm', message]);
  return runGit(repo, ['rev-parse', 'HEAD']);
}

// A commit that descends from the current HEAD but is not reachable from the branch it started on:
// created on a scratch branch, then that branch is left behind.
function tipOnBranch(world, name, files) {
  const from = runGit(world.repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  runGit(world.repo, ['checkout', '-q', '-b', name]);
  for (const [file, content] of Object.entries(files)) {
    // A fixture file may live in a directory the branch does not have yet (`generated/a.txt`).
    const target = path.join(world.repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  runGit(world.repo, ['add', '-A']);
  runGit(world.repo, ['commit', '-qm', `${name}: tip`]);
  const tip = runGit(world.repo, ['rev-parse', 'HEAD']);
  runGit(world.repo, ['checkout', '-q', from]);
  return tip;
}

// A descendant of HEAD with an IDENTICAL tree — the "different commit, same tree" case.
function emptyTip(world, name) {
  const from = runGit(world.repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  runGit(world.repo, ['checkout', '-q', '-b', name]);
  runGit(world.repo, ['commit', '-q', '--allow-empty', '-m', `${name}: empty`]);
  const tip = runGit(world.repo, ['rev-parse', 'HEAD']);
  runGit(world.repo, ['checkout', '-q', from]);
  return tip;
}

// `controlOverrides` is the one place a case can build an identity the store would refuse to write
// later: `installationId`/`publisherId` are immutable after enrollment, so a FOLLOWER installation
// (whose publisher is a different installation) must be initialized that way, never mutated into it.
function enroll(world, controlOverrides = {}) {
  publicationStore.initializeEventualControl(world.root, {
    contract: 1,
    controlVersion: 2,
    revision: 1,
    installationId: 'inst-1',
    publisherId: 'inst-1',
    target: 'main',
    remote: 'origin',
    remoteUrl: 'ssh://example.invalid/repo.git',
    remoteBranch: 'refs/heads/main',
    activeEpochId: 'epoch-1',
    publication: 'held',
    owner: 'landing-test',
    reason: 'integration transaction test',
    promotion: null,
    integration: {
      mode: 'optimistic-main',
      ref: 'refs/heads/main',
      validatedRef: 'refs/heads/validated/main',
      generation: 1,
      intentId: null,
      expectedFrom: null,
      expectedTo: null,
    },
    ...controlOverrides,
  });
  eventual.initializeProgress(world.root, {
    contract: 2,
    revision: 1,
    generation: 1,
    installationId: 'inst-1',
    publisherId: 'inst-1',
    engineRevision: ENGINE_REVISION,
    mode: 'optimistic-main',
    integrationRef: 'refs/heads/main',
    validatedRef: 'refs/heads/validated/main',
    integratedOid: world.base,
    certifiedOid: null,
    publishedOid: null,
    debtBatchIds: [],
    activeCandidateId: null,
    pendingThroughOid: null,
    publication: 'held',
    enrollmentVersion: 2,
  });
  world.pin = {
    contract: 1,
    oid: world.base,
    tree: runGit(world.repo, ['rev-parse', `${world.base}^{tree}`]),
    engineRevision: ENGINE_REVISION,
    relativeCli: runtimePin.RELATIVE_CLI,
    gatesHash: 'a'.repeat(64),
    proofLogPath: path.join(world.dir, 'gate.log'),
  };
  publicationStore.writeDurableJson(runtimePin.pinFile(world.root), world.pin);
  fs.writeFileSync(world.pin.proofLogPath, 'PASS\n');
  world.lease = lease.claim(world.root, { jobId: null });
  world.ctx = { cwd: world.repo, root: world.root, token: world.lease.token };
  return world;
}

// A scratch policy the controller can load. The gate command writes a sentinel file, so a case
// can prove the integration path never ran one; `regenerate` owns `generated/*`, `refresh` owns
// `refresh.txt`.
function intakeLanding(dir) {
  return {
    landing: {
      target: 'main',
      mode: 'serial',
      gates: [{ name: 'sentinel', run: `/bin/sh -c 'echo ran >> ${path.join(dir, 'gate-ran.txt')}'`, timeoutSeconds: 60 }],
      // `.cache` is the cache-backed dependency: both generator commands FAIL unless the controller
      // linked it into the worktree BEFORE they ran (the prepareWorktree seam), so the fixture proves
      // the ordering instead of merely observing it.
      cachePaths: ['.cache'],
      regenerate: [{ paths: ['generated/*.txt'], run: "/bin/sh -c 'test -f .cache/stamp || exit 7; printf \"regenerated\\n\" > generated/a.txt'" }],
      refresh: [{ paths: ['refresh.txt'], run: "/bin/sh -c 'test -f .cache/stamp || exit 7; printf \"refreshed\\n\" > refresh.txt'" }],
    },
  };
}

function mkEventualWorld(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-eventual-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runGit(repo, ['init', '-q', '-b', 'main', '.']);
  runGit(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runGit(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  const landing = options.landing === undefined ? intakeLanding(dir) : options.landing;
  if (landing !== null) fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify(landing, null, 2)}\n`);
  // A cache-backed dependency the generator commands require, present only in the source checkout.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.cache/\n');
  fs.mkdirSync(path.join(repo, '.cache'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.cache', 'stamp'), 'linked\n');
  // The intake config's `regenerate`/`refresh` globs must match TRACKED files, so the base commit
  // seeds the paths they own. The refreshed value is deliberately NOT what the refresh command
  // writes: a base that already carried the refreshed text would make the pass a no-op, and the
  // "the refresh pass ran on the final train" case would pass vacuously.
  fs.mkdirSync(path.join(repo, 'generated'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'generated', 'a.txt'), 'seed\n');
  fs.writeFileSync(path.join(repo, 'refresh.txt'), 'seed\n');
  const base = commitFile(repo, 'count.txt', 'base\n', 'base');
  const world = { dir, repo, base, root: null, gateSentinel: path.join(dir, 'gate-ran.txt') };
  world.root = state.landingDir(repo);
  state.ensureDirs(world.root);
  worlds.push(world);
  return enroll(world, options.control || {});
}

function cleanupWorlds() {
  for (const world of worlds) fs.rmSync(world.dir, { recursive: true, force: true });
  worlds.length = 0;
}

// --- readers and builders -----------------------------------------------------------------------

const ref = (world) => runGit(world.repo, ['rev-parse', 'main']);
const control = (world) => publicationStore.readControl(world.root);
const progress = (world) => eventual.readProgress(world.root);
const readPin = (world) => runtimePin.readRuntimePin(world.root);

function writeJob(world, id, patch = {}) {
  const job = {
    contract: 1, id, branch: `job/${id}`, tip: world.base, state: 'queued', submittedBy: 'landing-test', ...patch,
  };
  state.writeJsonAtomic(queue.jobFile(world.root, id), job);
  return job;
}

function readJob(world, id) {
  return JSON.parse(fs.readFileSync(queue.jobFile(world.root, id), 'utf8'));
}

function request(world, overrides = {}) {
  return {
    intentId: 'intent-1',
    batchId: 'batch-1',
    generation: 1,
    expectedRevision: 1,
    oldOid: world.base,
    newOid: world.base,
    jobPins: [],
    ...overrides,
  };
}

// The pinned-tip job projection.
function projection(oid) {
  return {
    integration: 'integrated',
    integrationOid: oid,
    verification: 'pending',
    candidateIds: [],
    publication: 'pending',
    includedBy: null,
  };
}

// --- injected dependencies ----------------------------------------------------------------------

// The fixture CLI path: the fixture checkout root plus the CLI's own repo-relative path as
// `runtime-pin.js` publishes it (`RELATIVE_CLI`) — never a layout literal spelled here, which is what
// layout-literal-lint exists to prevent.
function fixtureCli(world) {
  return path.join(world.dir, ...runtimePin.RELATIVE_CLI.split('/'));
}

// Production modules, with the proof-verified pin substituted (see the file header) and whatever a
// case adds. `resolveRuntimePin` may be overridden to prove the preflight/inside-mutex recheck.
function deps(world, extra = {}) {
  const { resolveRuntimePin = () => ({ pin: world.pin, dir: world.dir, script: fixtureCli(world) }), ...rest } = extra;
  return { runtimePin: { ...runtimePin, resolveRuntimePin }, ...rest };
}

// The REAL train.landTrain, wrapped so a case can count the moves, act before/after one, or fail it.
function moverSpy({ before, after } = {}) {
  const calls = [];
  return {
    calls,
    module: {
      ...train,
      landTrain: (cwd, target, newOid, oldOid, opts) => {
        const call = { target, newOid, oldOid, env: (opts && opts.env) || {} };
        calls.push(call);
        if (before) before(call);
        const result = train.landTrain(cwd, target, newOid, oldOid, opts);
        if (after) after(call, result);
        return result;
      },
    },
  };
}

// A job-projection writer that fails for the files `fail(file)` names and is the real durable writer
// otherwise, so a crash lands exactly where the case says it does.
function storeFault(fail) {
  return {
    writeDurableJson: (file, value, options) => {
      fail(file);
      return publicationStore.writeDurableJson(file, value, options);
    },
  };
}

// The same seam, but RECORDING every durable write (file + value) so a case can prove the barrier
// order: which record was re-written, at which revision, before what.
function recordingStore(fail) {
  const writes = [];
  return {
    writes,
    module: {
      writeDurableJson: (file, value, options) => {
        if (fail) fail(file, value);
        writes.push({ file, value });
        return publicationStore.writeDurableJson(file, value, options);
      },
    },
  };
}

// An fs whose DIRECTORY fsync fails (the record's own file fsync still succeeds), so a durable write
// fails AFTER its rename: the record is VISIBLE but not durable — exactly the window the recovery
// durability barrier exists for.
function dirFsyncFault(message = 'injected-dir-fsync') {
  const boom = new Error(message);
  const fds = new Map();
  const fsImpl = Object.create(fs);
  fsImpl.openSync = (file, flags, mode) => {
    const fd = fs.openSync(file, flags, mode);
    fds.set(fd, !String(flags).includes('w'));
    return fd;
  };
  fsImpl.fsyncSync = (fd) => {
    if (fds.get(fd) === true) throw boom;
    return fs.fsyncSync(fd);
  };
  fsImpl.closeSync = (fd) => {
    fds.delete(fd);
    return fs.closeSync(fd);
  };
  return { fsImpl, boom };
}

// --- the transaction --------------------------------------------------------------------------

const commit = (world, req = request(world), extra = {}, ctx = world.ctx) => transaction.commitIntegration(ctx, req, deps(world, extra));
const recover = (world, extra = {}, ctx = world.ctx) => transaction.recoverIntegration(ctx, deps(world, extra));
const journalIntent = (world, id) => journal.readIntent(world.root, id);

// --- Intake world ------------------------------------------------------------------------

// The controller's ctx: the caller owns the writer lease, so the world's own lease token rides along.
function intakeCtx(world) {
  return { cwd: world.repo, root: world.root, common: runGit(world.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), token: world.lease.token };
}

// One queued job whose tip is a real commit on its own scratch branch, appended to queue.json's order.
// `patch` may carry dependsOn/manifest/priority/stopRequest/state to model a specific snapshot.
function addIntakeJob(world, id, files = {}, patch = {}) {
  const tip = tipOnBranch(world, `job/${id}`, { [`${id}.txt`]: `${id}\n`, ...files });
  const job = { branch: `job/${id}`, state: 'queued', submittedBy: 'landing-intake-test', tip, ...patch, id };
  state.writeJsonAtomic(queue.jobFile(world.root, id), job);
  const order = queue.readQueue(world.root).order;
  queue.writeQueue(world.root, order.includes(id) ? order : [...order, id]);
  return job;
}

function queueOrder(world) {
  return queue.readQueue(world.root).order;
}

function jobOrderOf(world) {
  return queueOrder(world).filter((id) => {
    const job = queue.readJob(world.root, id);
    return Boolean(job) && job.state !== 'landed';
  });
}

function metricEvents(world, event) {
  const dir = queue.metricsDir(world.root);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no metric was written in this world yet */
    return [];
  }
  const rows = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      if (row.event === event) rows.push(row);
    }
  }
  return rows;
}

function capture(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

function codeOf(fn) {
  const error = capture(fn);
  assert.ok(error instanceof Error, `expected a typed refusal, got ${error}`);
  return error.code;
}

// The async equivalents: the controller is async, so a synchronous capture would only ever see an
// unawaited promise and report "no refusal".
async function captureAsync(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

async function codeOfAsync(fn) {
  const error = await captureAsync(fn);
  assert.ok(error instanceof Error, `expected a typed refusal, got ${error}`);
  return error.code;
}

// The transaction module as the CONTROLLER calls it: production defaults would refuse in a scratch
// repo (there is no proof-backed pin there), so every intake case binds the fixture deps to all three
// entry points, and a case layers its own mover/other overrides on top. The production validations
// themselves are untouched — this only supplies the same modules with the fixture seam.
function fixtureTransaction(world, extra = {}) {
  return {
    recoverIntegration: (ctx) => transaction.recoverIntegration(ctx, deps(world, extra)),
    commitIntegration: (ctx, request) => transaction.commitIntegration(ctx, request, deps(world, extra)),
    retryIntegration: (ctx) => transaction.retryIntegration(ctx, deps(world, extra)),
  };
}

module.exports = {
  ENGINE_REVISION,
  intakeLanding,
  intakeCtx,
  addIntakeJob,
  queueOrder,
  jobOrderOf,
  metricEvents,
  // The REAL git library, so a case can spread a complete module; `runGit` is the scratch-repo
  // command wrapper (`runGit(repo, args)`), which is NOT module-shaped.
  git: gitLib,
  runGit,
  commitFile,
  tipOnBranch,
  emptyTip,
  mkEventualWorld,
  cleanupWorlds,
  ref,
  control,
  progress,
  readPin,
  writeJob,
  readJob,
  request,
  projection,
  deps,
  moverSpy,
  storeFault,
  recordingStore,
  dirFsyncFault,
  commit,
  recover,
  journalIntent,
  capture,
  codeOf,
  captureAsync,
  codeOfAsync,
  fixtureTransaction,
  train,
  queue,
  state,
  eventual,
  publicationStore,
  runtimePin,
  journal,
  transaction,
};

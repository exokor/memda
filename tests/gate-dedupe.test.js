'use strict';

// The tree-keyed gate dedupe — "never gate the same tree twice" — and the JSON run record that
// makes a gate VISIBLE while it is in flight.
//
// A second gate request for a tree with an in-flight run attaches to it and creates NO new
// run directory; a tree with a PASS proof is joined without a gate; box-gate writes the
// JSON run record.
//
// Everything here is a throwaway git repo under os.tmpdir() plus a throwaway runs root, so no test
// touches this checkout's git state, the real machine run store, or the network. The box-gate
// wiring is driven with a FAKE ssh (`BOX_GATE_SSH`): the proof case must refuse BEFORE any ssh, and
// the record case is reached with the doctor's ssh checks skipped — never a real box.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const dedupe = require('../tools/gate-dedupe');

const REPO_ROOT = path.resolve(__dirname, '..');
const REAL_HELPER = require('../packages/shared/repo-root').binScript('gate-dedupe.js', __dirname, { root: REPO_ROOT });
const REAL_BOX_GATE = require('../packages/shared/repo-root').binScript('box-gate.sh', __dirname, { root: REPO_ROOT });
const TREE = 'c'.repeat(40);
const OTHER_TREE = 'd'.repeat(40);
const BASE_TREE = 'e'.repeat(40);

function makeRoot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dedupe-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A throwaway repo on a non-integration branch, with one commit, plus isolated state dirs. */
function makeRepo(t) {
  const root = makeRoot(t);
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: path.join(root, 'home'),
    XDG_STATE_HOME: path.join(root, 'state'),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
  };
  fs.mkdirSync(env.HOME, { recursive: true });
  fs.mkdirSync(env.XDG_STATE_HOME, { recursive: true });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'fixture@example.com']);
  git(['config', 'user.name', 'Fixture']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'base']);
  git(['checkout', '-q', '-b', 'prog-lane-one']);
  return { root, repo, env, git, gitDir: path.join(repo, '.git'), runsRoot: path.join(env.XDG_STATE_HOME, 'ctm-memda', 'gate-runs') };
}

function cli(args) {
  const result = spawnSync(process.execPath, [REAL_HELPER, ...args], { encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function decisionOf(stdout) {
  return Object.fromEntries(stdout.trimEnd().split('\n').map((line) => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
}

function writeProof(gitDir, name, record) {
  const dir = path.join(gitDir, 'landing', 'verdicts');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `${JSON.stringify(record, null, 2)}\n`);
  return path.join(dir, name);
}

// --- The proof store ----------------------------------------------------------------------

test('a tree-keyed PASS proof is joined — the caller must not gate again', (t) => {
  const { gitDir } = makeRepo(t);
  const proofPath = writeProof(gitDir, `${TREE}.json`, { contract: 1, tree: TREE, planBaseTree: BASE_TREE, gatesHash: 'g1', verdict: 'PASS' });

  const result = cli(['check', '--git-dir', gitDir, '--tree', TREE]);
  assert.equal(result.code, 0, result.stdout);
  const fields = decisionOf(result.stdout);
  assert.equal(fields.decision, dedupe.DECISION_JOIN_PROOF);
  assert.equal(fields.proof_path, proofPath);
  assert.equal(fields.verdict, 'PASS');
  assert.equal(fields.reason, 'proof_exists');
});

test('the pair-keyed proof store counts too, and only PASS is a proof', (t) => {
  const { gitDir } = makeRepo(t);
  writeProof(gitDir, `${TREE}.${BASE_TREE}.json`, { contract: 1, tree: TREE, planBaseTree: BASE_TREE, verdict: 'PASS' });
  assert.equal(dedupe.checkJoin({ gitDir, tree: TREE }).decision, dedupe.DECISION_JOIN_PROOF);

 // A FAIL verdict is evidence, never a proof (the landing queue's own rule).
  writeProof(gitDir, `${OTHER_TREE}.json`, { contract: 1, tree: OTHER_TREE, verdict: 'FAIL' });
  assert.equal(dedupe.checkJoin({ gitDir, tree: OTHER_TREE }).decision, dedupe.DECISION_PROCEED);
});

test('a proof recorded under a different gates hash is not a proof for this gate set', (t) => {
  const { gitDir } = makeRepo(t);
  writeProof(gitDir, `${TREE}.json`, { contract: 1, tree: TREE, gatesHash: 'other-gates', verdict: 'PASS' });
  assert.equal(dedupe.checkJoin({ gitDir, tree: TREE, gatesHash: 'this-gates' }).decision, dedupe.DECISION_PROCEED);
 // Without a gates hash the tree-keyed proof is the answer (the rule as written).
  assert.equal(dedupe.checkJoin({ gitDir, tree: TREE }).decision, dedupe.DECISION_JOIN_PROOF);
});

test('a torn proof file, an unknown tree and an empty store all proceed', (t) => {
  const { gitDir } = makeRepo(t);
  const dir = path.join(gitDir, 'landing', 'verdicts');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${TREE}.json`), '{ not json');
 // A `.tmp` staging name is never read as a proof.
  fs.writeFileSync(path.join(dir, `${TREE}.json.1234.abcd.tmp`), `${JSON.stringify({ tree: TREE, verdict: 'PASS' })}`);
  assert.equal(dedupe.checkJoin({ gitDir, tree: TREE }).decision, dedupe.DECISION_PROCEED);
  assert.equal(dedupe.checkJoin({ gitDir, tree: OTHER_TREE }).decision, dedupe.DECISION_PROCEED);
  assert.equal(dedupe.checkJoin({ gitDir: path.join(gitDir, 'nope'), tree: TREE }).decision, dedupe.DECISION_PROCEED);
});

// --- The run record + the in-flight attach ------------------------------------------------

test('`record` writes the run record and `listRunRecords`/`findInflightRun` see it', (t) => {
  const { runsRoot } = makeRepo(t);
  const file = dedupe.recordRun({
    runsRoot, runId: 'run-one', tree: TREE, tip: 'f'.repeat(40), branch: 'prog-lane-one', host: 'box-a',
    pid: process.pid, startedAtMs: 1762387200000,
  });
  assert.equal(file, path.join(runsRoot, 'run-one', dedupe.RUN_RECORD_FILENAME));
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(record).sort(),
    ['branch', 'endedAtMs', 'host', 'pid', 'runId', 'startedAtMs', 'tip', 'tree', 'verdict']);
  assert.equal(record.runId, 'run-one');
  assert.equal(record.tree, TREE);
  assert.equal(record.tip, 'f'.repeat(40));
  assert.equal(record.branch, 'prog-lane-one');
  assert.equal(record.host, 'box-a');
  assert.equal(record.pid, process.pid);
  assert.equal(record.startedAtMs, 1762387200000);
  assert.equal(record.endedAtMs, null, 'an open run has no end');
  assert.equal(record.verdict, null);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [dedupe.RUN_RECORD_FILENAME], 'no tmp file survives');
  assert.equal(dedupe.findInflightRun(runsRoot, TREE).record.runId, 'run-one');
  assert.equal(dedupe.findInflightRun(runsRoot, OTHER_TREE), null, 'a run is keyed by tree');

 // Finishing MERGES: the identity fields survive, the end and the verdict are added.
  dedupe.recordRun({ runsRoot, runId: 'run-one', endedAtMs: 1762387260000, verdict: 'PASS' });
  const finished = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(finished.tree, TREE);
  assert.equal(finished.branch, 'prog-lane-one');
  assert.equal(finished.startedAtMs, 1762387200000);
  assert.equal(finished.endedAtMs, 1762387260000);
  assert.equal(finished.verdict, 'PASS');
  assert.equal(dedupe.findInflightRun(runsRoot, TREE), null, 'a finished run is not in flight');
});

test('a second gate request for an in-flight tree attaches to it and starts no new run', (t) => {
  const { runsRoot } = makeRepo(t);
  dedupe.recordRun({ runsRoot, runId: 'run-open', tree: TREE, tip: 'f'.repeat(40), branch: 'b', host: 'h', pid: process.pid });

 // No proof yet; the run is live, so this request WAITS for it. The clock is injected and the
 // sleeping thread finishes the run — exactly what tools/box-gate.sh's EXIT trap does for real.
  let nowMs = 0;
  const result = dedupe.checkJoin({
    gitDir: path.join(makeRoot(t), 'none'),
    tree: TREE,
    runsRoot,
    waitMs: 60000,
    now: () => nowMs,
    sleep: (ms) => {
      nowMs += ms;
      dedupe.recordRun({ runsRoot, runId: 'run-open', endedAtMs: nowMs, verdict: 'PASS' });
    },
    write: () => {},
  });
  assert.equal(result.decision, dedupe.DECISION_JOIN_RUN);
  assert.equal(result.runId, 'run-open');
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.reason, 'run_passed');
 // "Creates NO new run directory": the join created nothing, and the store still holds one run.
  assert.deepEqual(fs.readdirSync(runsRoot), ['run-open']);
});

test('an in-flight run that ends FAIL, dies, or outlives the wait makes the caller gate itself', (t) => {
  const runsRoot = path.join(makeRoot(t), 'gate-runs');

 // (a) ends FAIL: its verdict is not ours to adopt.
  dedupe.recordRun({ runsRoot, runId: 'run-fail', tree: TREE, pid: process.pid });
  let nowMs = 0;
  const failed = dedupe.checkJoin({
    gitDir: '/nonexistent', tree: TREE, runsRoot, waitMs: 60000, now: () => nowMs, write: () => {},
    sleep: (ms) => { nowMs += ms; dedupe.recordRun({ runsRoot, runId: 'run-fail', endedAtMs: nowMs, verdict: 'FAIL' }); },
  });
  assert.equal(failed.decision, dedupe.DECISION_PROCEED);
  assert.equal(failed.verdict, 'FAIL');
  assert.equal(failed.reason, 'run_not_pass');

 // (b) the owner is gone: not in flight at all.
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  dedupe.recordRun({ runsRoot, runId: 'run-dead', tree: OTHER_TREE, pid: dead.pid });
  const orphan = dedupe.checkJoin({ gitDir: '/nonexistent', tree: OTHER_TREE, runsRoot, waitMs: 60000, write: () => {} });
  assert.equal(orphan.decision, dedupe.DECISION_PROCEED);
  assert.equal(orphan.reason, 'no_proof_no_run');

 // (c) still running when the bound expires.
  dedupe.recordRun({ runsRoot, runId: 'run-slow', tree: 'a'.repeat(40), pid: process.pid });
  let waited = 0;
  const timedOut = dedupe.checkJoin({
    gitDir: '/nonexistent', tree: 'a'.repeat(40), runsRoot, waitMs: 500,
    now: () => waited, sleep: (ms) => { waited += ms; }, write: () => {},
  });
  assert.equal(timedOut.decision, dedupe.DECISION_PROCEED);
  assert.equal(timedOut.reason, 'wait_timeout');
});

test('the CLI exit code carries the decision: 0 join, 1 proceed, 2 usage', (t) => {
  const { gitDir, runsRoot } = makeRepo(t);
  writeProof(gitDir, `${TREE}.json`, { tree: TREE, verdict: 'PASS' });
  assert.equal(cli(['check', '--git-dir', gitDir, '--tree', TREE]).code, 0);
  assert.equal(cli(['check', '--git-dir', gitDir, '--tree', OTHER_TREE]).code, 1, 'no proof, no run');
  assert.equal(cli(['check', '--git-dir', gitDir, '--tree', TREE, '--runs-root', runsRoot]).code, 0);
  assert.equal(cli(['check', '--tree', TREE]).code, 2, 'a missing --git-dir is a usage error');
  assert.equal(cli(['--nope']).code, 2);
  assert.equal(cli(['record', '--runs-root', runsRoot, '--run-id', '../escape', '--tree', TREE]).code, 2, 'a run id is never a path');
});

// --- The box-gate wiring (never ssh) -------------------------------------------------------

/** A fake `ssh` that records its own invocation and always fails — no box, no network. */
function writeFakeSsh(root) {
  const log = path.join(root, 'ssh.log');
  const file = path.join(root, 'fake-ssh');
  fs.writeFileSync(file, ['#!/bin/bash', `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`, 'exit 1', ''].join('\n'));
  fs.chmodSync(file, 0o755);
  return { file, log };
}

test('box-gate refuses BEFORE shipping when the tree already has a PASS proof (no ssh runs)', (t) => {
  const world = makeRepo(t);
  const fake = writeFakeSsh(world.root);
  fs.writeFileSync(path.join(world.repo, 'work.txt'), 'staged\n');
  world.git(['add', 'work.txt']);
  const tree = world.git(['write-tree']).trim();
  writeProof(world.gitDir, `${tree}.json`, { contract: 1, tree, verdict: 'PASS' });
  fs.writeFileSync(path.join(world.root, 'msg.txt'), 'a commit message\n');

  const result = spawnSync('bash', [REAL_BOX_GATE, 'commit', '-F', path.join(world.root, 'msg.txt'), '--host', 'example.invalid'], {
    cwd: world.repo, env: { ...world.env, BOX_GATE_SSH: fake.file }, encoding: 'utf8',
  });
  const out = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 2, out);
  assert.match(out, new RegExp(`tree ${tree} already has a PASS proof`));
  assert.match(out, /refusing: the tree is already proven;/);
  assert.equal(fs.existsSync(fake.log), false, 'the refusal happens before any ssh');
  assert.equal(fs.existsSync(world.runsRoot), false, 'and before any run directory is created');
});

test('box-gate writes the JSON run record next to its run dir, and closes it on exit', (t) => {
  const world = makeRepo(t);
  const fake = writeFakeSsh(world.root);
  fs.writeFileSync(path.join(world.repo, 'work.txt'), 'staged\n');
  world.git(['add', 'work.txt']);
  fs.writeFileSync(path.join(world.root, 'msg.txt'), 'a commit message\n');

  const result = spawnSync('bash', [REAL_BOX_GATE, 'commit', '-F', path.join(world.root, 'msg.txt'), '--host', 'example.invalid'], {
    cwd: world.repo,
    env: {
      ...world.env,
      BOX_GATE_SSH: fake.file,
 // Skip every doctor check that would need a real box; the transport still fails below, which
 // is all this test needs (it asserts the RECORD, not the run).
      BOX_GATE_DOCTOR_SKIP: 'ssh gate-repo node npm-cli tmp-space playwright',
    },
    encoding: 'utf8',
    timeout: 60000,
  });
  const out = `${result.stdout}${result.stderr}`;
  assert.notEqual(result.status, 0, out);

  const runDirs = fs.existsSync(world.runsRoot) ? fs.readdirSync(world.runsRoot) : [];
  const recordFiles = runDirs.map((name) => path.join(world.runsRoot, name, dedupe.RUN_RECORD_FILENAME)).filter((file) => fs.existsSync(file));
  assert.equal(recordFiles.length, 1, `expected one run record, saw ${JSON.stringify(runDirs)}: ${out}`);
  const record = JSON.parse(fs.readFileSync(recordFiles[0], 'utf8'));
  const tree = world.git(['write-tree']).trim();
  const tip = world.git(['rev-parse', 'HEAD']).trim();
  assert.equal(record.tree, tree, out);
  assert.equal(record.tip, tip);
  assert.equal(record.branch, 'prog-lane-one');
  assert.equal(typeof record.host, 'string');
  assert.equal(Number.isInteger(record.pid) && record.pid > 0, true);
  assert.equal(typeof record.startedAtMs, 'number');
  assert.equal(typeof record.endedAtMs, 'number', 'the EXIT trap closed the record');
  assert.equal(record.verdict, 'FAIL', 'the local exit code decides the verdict (the transport failed)');
  assert.equal(typeof record.runId === 'string' && record.runId.length > 0, true);
});

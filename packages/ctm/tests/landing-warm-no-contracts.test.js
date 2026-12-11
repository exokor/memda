// @test-inputs: ../lib/landing/warm.js ../lib/landing/queue.js ../lib/landing/state.js ../lib/landing/train.js helpers/git-repo-fixture.js

'use strict';
// A repo with no `tests/test-contracts.json` has NOTHING to warm. `tools/test-plan.js#loadContracts` reads that file
// with a bare `fs.readFileSync`, so before this change every job of the pass reported its own
// `warm: job <id> skipped (ENOENT: … tests/test-contracts.json)` — once per job, per pass, forever.
//
// The contract now: at most ONE `warm: no test contracts in this repo — nothing to warm` line per
// process, and NO ENOENT per job. Any OTHER read error keeps today's per-job line.
//
// Tier: unit. The git fixtures come from tests/helpers/git-repo-fixture.js (a real work tree under
// os.tmpdir(), so the spawn stays out of this file); the landing store is a scratch directory, never
// `.git/landing`. The planner is a fake whose ONLY read is the contracts file, so the ENOENT under test
// is Node's own, not a hand-built error object.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const warm = require('../lib/landing/warm');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');

const NOTICE = 'warm: no test contracts in this repo — nothing to warm';

const tracker = makeRepoTracker();
const stores = [];

after(() => {
  tracker.cleanup();
  for (const root of stores) fs.rmSync(root, { recursive: true, force: true });
});

function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-warm-nocontracts-'));
  stores.push(root);
  state.ensureDirs(root);
  return root;
}

// `main` plus `count` branches one commit ahead of it — the tips `buildBatchTrain` merges.
function repoWithJobs(count = 3) {
  const repo = tracker.make({ prefix: 'ctm-warm-nocontracts-' });
  const base = repo.git('rev-parse', 'main').trim();
  const tips = [];
  for (let index = 1; index <= count; index += 1) {
    repo.git('checkout', '-q', '-b', `b${index}`, base);
    fs.writeFileSync(path.join(repo.dir, `job${index}.txt`), `job ${index}\n`);
    repo.git('add', `job${index}.txt`);
    repo.git('commit', '-q', '-m', `job ${index}`);
    tips.push(repo.git('rev-parse', 'HEAD').trim());
  }
  repo.git('checkout', '-q', 'main');
  return { repo, tips };
}

function seedJob(root, { id, branch, tip }) {
  queue.enqueue(root, {
    contract: state.CONTRACT,
    id,
    repo: path.join(root, '..'),
    branch,
    tip,
    title: `${branch}: fixture`,
    kind: null,
    submittedBy: { session: 'session-warm', pid: process.pid, cwd: root },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: 'refs/heads/main',
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
  });
}

// The real planner's FIRST move, on the checkout directory it is handed: read `tests/test-contracts.json`.
// A repo without that file therefore throws the SAME ENOENT `tools/test-plan.js#loadContracts` does.
const readsContracts = ({ root }) => JSON.parse(fs.readFileSync(path.join(root, 'tests', 'test-contracts.json'), 'utf8'));

// --- no contracts -> one line, no ENOENT per job ---------------------------------------------

test('a repo with no test contracts prints ONE notice and never an ENOENT per job', async () => {
  warm._resetNoContractsNotice();
  const { repo, tips } = repoWithJobs(3);
  const root = store();
  for (let index = 0; index < 3; index += 1) seedJob(root, { id: `j${index + 1}`, branch: `b${index + 1}`, tip: tips[index] });

  const lines = [];
  const ctx = { root, cwd: repo.dir };
  const written = await warm.sweep(ctx, repo.dir, { target: 'main' }, { plan: readsContracts, progress: (line) => lines.push(line) });

  assert.equal(written, 0, 'nothing is planned, so no warm record is written');
  assert.deepEqual(lines, [NOTICE], `exactly one line, and it is the notice — got ${JSON.stringify(lines)}`);
  assert.equal(lines.some((line) => line.includes('ENOENT')), false, 'no per-job ENOENT line');
});

test('at most one notice per PROCESS — a coalesced second pass adds nothing', async () => {
  warm._resetNoContractsNotice();
  const { repo, tips } = repoWithJobs(2);
  const root = store();
  seedJob(root, { id: 'k1', branch: 'b1', tip: tips[0] });
  seedJob(root, { id: 'k2', branch: 'b2', tip: tips[1] });

  const lines = [];
  const ctx = { root, cwd: repo.dir };
  const deps = { plan: readsContracts, progress: (line) => lines.push(line) };
  await warm.sweep(ctx, repo.dir, { target: 'main' }, deps);
  await warm.sweep(ctx, repo.dir, { target: 'main' }, deps);

  assert.equal(lines.filter((line) => line === NOTICE).length, 1, `the notice is emitted once, got ${JSON.stringify(lines)}`);
  assert.equal(lines.every((line) => line === NOTICE), true, 'no other line is emitted for this repo');
});

// --- any OTHER read error keeps today's behaviour ----------------------------------------------------

test('a NON-ENOENT planner failure keeps the per-job line and never claims "no contracts"', async () => {
  const { repo, tips } = repoWithJobs(3);
  const root = store();
  for (let index = 0; index < 3; index += 1) seedJob(root, { id: `m${index + 1}`, branch: `b${index + 1}`, tip: tips[index] });

  const boom = () => {
    const error = new Error('EACCES: permission denied, open \'/w/trains/example/tests/test-contracts.json\'');
    error.code = 'EACCES';
    throw error;
  };
  const lines = [];
  await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, { plan: boom, progress: (line) => lines.push(line) });

  assert.equal(lines.includes(NOTICE), false, 'an EACCES is not "no contracts"');
  assert.equal(lines.length, 3, `one REPORT line per job, as before — got ${JSON.stringify(lines)}`);
  for (const line of lines) assert.match(line, /^warm: job m[123] skipped \(EACCES:/);
});

test('a repo WITH contracts emits neither the notice nor an ENOENT', async () => {
  const { repo, tips } = repoWithJobs(2);
  const root = store();
  seedJob(root, { id: 'n1', branch: 'b1', tip: tips[0] });
  seedJob(root, { id: 'n2', branch: 'b2', tip: tips[1] });

  const lines = [];
  const written = await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, {
    plan: () => ({ dispositions: [] }),
    progress: (line) => lines.push(line),
  });
  assert.equal(written, 2, 'both jobs are planned');
  assert.equal(lines.includes(NOTICE), false);
  assert.equal(lines.some((line) => line.includes('ENOENT')), false);
});

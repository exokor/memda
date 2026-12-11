'use strict';
// Task: the terminal metrics row of a `kind: 'sync'` job (the OSS/origin publish job) must carry
// its own verb — `reason: 'sync'` — so the scorecard's route split can name the route from the metrics
// stream alone, without joining the job record. Before this change the row was appended with no
// `reason` at all, so `land stats` printed `sync n=0` while the job files held landed `kind: 'sync'`
// jobs (they were miscounted under `other`).
//
// This file drives the WRITER (`finishJobLocked` in lib/landing/queue/parts/02-main-red.js) through the
// queue's public `finishJob`, on a SCRATCH landing store under os.tmpdir() — never a live `.git/landing`.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

const roots = [];

function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-sync-reason-'));
  roots.push(root);
  state.ensureDirs(root);
  return root;
}

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// A job record exactly as `land submit`/`land sync` leaves one behind (`queue.enqueue` is the queue's
// own writer). `kind: 'sync'` is the one marker that says "this job publishes origin".
function jobRecord(root, { id, kind }) {
  return {
    contract: state.CONTRACT,
    id,
    kind,
    repo: path.join(root, '..'),
    branch: 'b1',
    tip: 'a'.repeat(40),
    title: `${id}: fixture`,
    submittedBy: { session: 'session-sync-reason', pid: process.pid, cwd: root },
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
  };
}

// The ONE terminal row for `id` in the state a case asserts (`to`), read back from the metrics stream.
function terminalRow(root, id, to) {
  const dir = queue.metricsDir(root);
  const rows = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      rows.push(JSON.parse(line));
    }
  }
  return rows.find((row) => row.jobId === id && row.to === to);
}

describe('a sync job\'s terminal landed row carries reason:sync', () => {
  test('a kind:sync job landing records reason:sync on its terminal row', () => {
    const root = store();
    queue.enqueue(root, jobRecord(root, { id: 'job-sync-1', kind: 'sync' }));
    queue.finishJob(root, 'job-sync-1', { state: 'landed' });
    const row = terminalRow(root, 'job-sync-1', 'landed');
    assert.ok(row, 'the landed row was appended');
    assert.strictEqual(row.reason, 'sync');
  });

  test('an ordinary (non-sync) job landing records no reason — its row is unchanged', () => {
    const root = store();
    queue.enqueue(root, jobRecord(root, { id: 'job-normal-1', kind: null }));
    queue.finishJob(root, 'job-normal-1', { state: 'landed' });
    const row = terminalRow(root, 'job-normal-1', 'landed');
    assert.ok(row, 'the landed row was appended');
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'reason'), 'no `reason` field on a normal landed row');
  });

  test('a sync job finishing in a non-landed state records no reason', () => {
    const root = store();
    queue.enqueue(root, jobRecord(root, { id: 'job-sync-2', kind: 'sync' }));
    queue.finishJob(root, 'job-sync-2', { state: 'failed' });
    const row = terminalRow(root, 'job-sync-2', 'failed');
    assert.ok(row, 'the failed row was appended');
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'reason'), '`reason:sync` is only for a LANDED sync row');
  });
});

// The READER half (lib/landing/stats.js routeOf): a throwaway repository whose
// `<git-common-dir>/landing/metrics/` holds `rows`, written by hand (no `git init` child process, so the
// file stays in the unit tier) -- the same shape tests/land-stats.test.js uses.
const stats = require('../lib/landing/stats');
const land = require('../bin/land.js');

function makeRepo(rows, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const metrics = path.join(dir, '.git', 'landing', 'metrics');
  fs.mkdirSync(metrics, { recursive: true });
  fs.writeFileSync(path.join(metrics, '2026-11-10.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return dir;
}

function fixtureRoot(repo) {
  return path.join(repo, '.git', 'landing');
}

// The `sync` route. A landed row's own `reason: 'sync'` (the writer
// half) and a job RECORD whose `kind: 'sync'` backfills a reason-less row both resolve to `sync`; an
// ADMITTED admission still wins first. Ids here are made up.
describe('the sync route (row reason + job-record backfill)', () => {
  const row = (id, to, at, extra = {}) => ({ contract: 1, jobId: id, from: to === 'in_progress' ? 'queued' : 'in_progress', to, at, ...extra });
  const start = (id, at) => row(id, 'in_progress', at);

  async function cmd(repo, jobs) {
    const chunks = [];
    const status = await stats.cmdStats(land.parseArgs(['--json'], land.FLAG_SPECS.stats), repo, {
      write: (chunk) => chunks.push(String(chunk)), grantLogDir: path.join(repo, '.no-grant-log'), root: fixtureRoot(repo), jobs,
    });
    return { status, report: JSON.parse(chunks.join('')) };
  }

  test('(a) a landed row whose own reason is sync routes to sync', () => {
    const report = stats.summarize([
      start('job-a', '2026-11-10T09:00:00.000Z'),
      row('job-a', 'landed', '2026-11-10T09:05:00.000Z', { reason: 'sync' }),
    ], { files: 1 });
    assert.strictEqual(report.routes.sync.n, 1);
    assert.strictEqual(report.routes.other.n, 0);
  });

  test('(b) a job record with kind sync backfills a reason-less landed row, through cmdStats', async () => {
    const repo = makeRepo([
      start('job-b', '2026-11-10T09:00:00.000Z'),
      row('job-b', 'landed', '2026-11-10T09:05:00.000Z'),
    ], 'land-stats-sync');
    const { status, report } = await cmd(repo, [{ id: 'job-b', kind: 'sync' }]);
    assert.strictEqual(status, 0);
    assert.strictEqual(report.routes.sync.n, 1);
    assert.strictEqual(report.routes.other.n, 0);
  });

  test('(c) an ordinary landed job still routes as before (reason-less, not a sync record)', async () => {
    const repo = makeRepo([
      start('job-c', '2026-11-10T09:00:00.000Z'),
      row('job-c', 'landed', '2026-11-10T09:05:00.000Z', { gate: { mode: 'broad' } }),
    ], 'land-stats-nosync');
    const { report } = await cmd(repo, [{ id: 'job-other', kind: 'resolve' }]);
    assert.strictEqual(report.routes.sync.n, 0);
    assert.strictEqual(report.routes['gate:broad'].n, 1);
  });

  test('(d) precedence: an ADMITTED admission wins over a sync-kind job record', async () => {
    const repo = makeRepo([
      { contract: 1, event: 'admission', jobId: 'job-d', verdict: 'ADMITTED', at: '2026-11-10T08:59:00.000Z' },
      start('job-d', '2026-11-10T09:00:00.000Z'),
      row('job-d', 'landed', '2026-11-10T09:05:00.000Z'),
    ], 'land-stats-sync-precedence');
    const { report } = await cmd(repo, [{ id: 'job-d', kind: 'sync' }]);
    assert.strictEqual(report.routes.merge_first.n, 1);
    assert.strictEqual(report.routes.sync.n, 0);
  });
});

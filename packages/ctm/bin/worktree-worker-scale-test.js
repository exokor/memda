#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');

const count = Math.max(120, Number(process.env.CTM_SCALE_WORKTREES) || 120);
const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worktree-scale-'));
const repo = path.join(parent, 'repo');
const worktreesDir = path.join(repo, '.claude', 'worktrees');

function git(args, cwd = repo) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

async function measured(request) {
  const delays = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    delays.push(Math.max(0, now - last - 5));
    last = now;
  }, 5);
  try {
    const result = await request();
    await new Promise(resolve => setTimeout(resolve, 25));
    return { result, p99Ms: percentile(delays, 0.99), maxMs: Math.max(0, ...delays), samples: delays.length };
  } finally {
    clearInterval(timer);
  }
}

async function main() {
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'scale-test@example.invalid']);
  git(['config', 'user.name', 'CTM Scale Test']);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'scale\n');
  git(['add', 'tracked.txt']);
  git(['commit', '-q', '-m', 'scale fixture']);
  for (let index = 0; index < count; index += 1) {
    git(['worktree', 'add', '-q', '-b', `scale-${index}`, path.join(worktreesDir, `scale-${index}`), 'main']);
  }

  process.env.CTM_TEST_DIAGNOSTICS = '1';
  process.env.CTM_GIT_TEST_SPAWN_DELAY_MS = process.env.CTM_GIT_TEST_SPAWN_DELAY_MS || '5';
  process.env.CTM_WORKTREE_GIT_CONCURRENCY = '4';
  const client = createWorktreeWorkerClient({ requestTimeoutMs: 10 * 60_000 });
  try {
    const inventoryRun = await measured(() => client.request('listRichWorktrees', { cwd: repo }, { timeoutMs: 10 * 60_000 }));
    const inventory = inventoryRun.result;
    const basicCount = Number(git(['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree ')).length);
    const syncRun = await measured(() => client.request('syncAllWorktrees', {
      cwd: repo,
      strategy: 'merge',
      worktrees: inventory.worktrees,
      options: {},
    }, { timeoutMs: 10 * 60_000 }));
    const output = {
      requestedWorktrees: count,
      inventoryCount: inventory.worktrees.length,
      basicCount,
      inventoryReads: inventory.metrics.inventoryReads,
      peakGitProbes: inventory.metrics.peakGitProbes,
      inventoryMainLoopP99Ms: inventoryRun.p99Ms,
      inventoryMainLoopMaxMs: inventoryRun.maxMs,
      syncMainLoopP99Ms: syncRun.p99Ms,
      syncMainLoopMaxMs: syncRun.maxMs,
      syncInventorySource: syncRun.result.inventorySource,
    };
    console.log(JSON.stringify(output, null, 2));
    if (inventory.worktrees.length !== count + 1 || basicCount !== count + 1) throw new Error('worktree inventory parity failed');
    if (inventory.metrics.inventoryReads !== 1) throw new Error('inventory was computed more than once');
    if (inventory.metrics.peakGitProbes > 4) throw new Error('Git probe concurrency exceeded four');
    if (inventoryRun.p99Ms >= 50 || syncRun.p99Ms >= 50) throw new Error('main-loop p99 exceeded 50ms');
    if (syncRun.result.inventorySource !== 'provided') throw new Error('sync did not reuse the supplied inventory');
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

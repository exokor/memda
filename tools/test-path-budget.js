#!/usr/bin/env node
'use strict';

// The per-file path-budget meter. Run one test file under a private TMPDIR
// with a recursive fs.watch over that TMPDIR, count the DISTINCT relative names fseventsd
// delivers (plus the raw event total), and compare against a budget. The
// engineering bound is 10,000 unique paths per file run.
//
// Why distinct names and not events-per-second: events/s was 19/s
// even while the daemon was at 100% CPU, so volume says nothing about damage; fseventsd's
// memory tracks the table of distinct records, and distinct paths in a burst are the
// controllable input (colima#1569).
//
// This is a budget tool, not a gate step: it re-runs the test, so it is the acceptance check of a
// fixture review, never part of the commit gate.
//
// A degraded host is reported, never scored: one canary file is written into the private
// TMPDIR before the child starts and must be delivered within 2 s. A miss means fseventsd
// is dropping silently — exit 3 with a pointer at
// tools/fsevents-probe.js, never a green "0 paths".
//
// Usage: node tools/test-path-budget.js [--budget 10000] [--json] [--node <execPath>] <test-file>
// Exit: 0 within budget; 1 over budget; 2 the test itself failed; 3 watcher unavailable/degraded.
//
// measureTestPaths() is exported for tests (tests-integration/test-path-budget.test.js).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_ROOT = path.join(os.homedir(), '.cache', 'ctm-memda', 'path-budget');
const DEFAULT_BUDGET = 10000;
const SLOT_COUNT = 16;
const SETTLE_MS = 1500;
const CANARY_TIMEOUT_MS = 2000;
const CANARY_NAME = 'path-budget-canary';

const VERDICT_EXIT = { ok: 0, 'over-budget': 1, failed: 2, degraded: 3 };

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

// A pid is "dead" for lock-reclaim purposes when signal 0 is refused with ESRCH; EPERM
// means the process exists but is not ours — still alive.
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readLockOwner(lockDir) {
  try {
    const payload = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    return Number.isInteger(payload.pid) ? payload : null;
  } catch {
    /* expected: an unreadable/half-written owner file is treated as ownerless (reclaimable) */
    return null;
  }
}

// Claim the lowest free slot (0..SLOT_COUNT-1) with an atomic `mkdir <slot>.lock`. A lock
// whose owner.json pid is dead is reclaimed. Never mkdtemp: the slot names are fixed so a
// census of ~/.cache/ctm-memda/path-budget stays bounded at SLOT_COUNT directories.
function acquireSlot(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });
  for (let index = 0; index < SLOT_COUNT; index += 1) {
    const slotDir = path.join(rootDir, `slot-${index}`);
    const lockDir = path.join(rootDir, `slot-${index}.lock`);
    let held = false;
    try {
      fs.mkdirSync(lockDir);
      held = true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const owner = readLockOwner(lockDir);
      if (!owner || isProcessAlive(owner.pid)) continue;
      // Stale lock from a crashed run: drop it and retry the atomic claim once.
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
        fs.mkdirSync(lockDir);
        held = true;
      } catch {
        /* expected: another process won the reclaim race — move on to the next slot */
        continue;
      }
    }
    if (!held) continue;
    fs.writeFileSync(path.join(lockDir, 'owner.json'), `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
    const tmpDir = path.join(slotDir, 'tmp');
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    return { index, slotDir, lockDir, tmpDir };
  }
  throw new Error(`test-path-budget: no free slot (${SLOT_COUNT} in use) under ${rootDir}`);
}

function releaseSlot(slot) {
  try {
    fs.rmSync(slot.tmpDir, { recursive: true, force: true });
  } catch {
    /* expected: nothing to remove (or already gone) — cleanup is best effort */
  }
  try {
    fs.rmSync(slot.lockDir, { recursive: true, force: true });
  } catch {
    /* expected: the lock may already be gone — releasing is best effort */
  }
}

// The nearest ancestor of `start` that holds a package.json (the child's cwd); the nearest
// ancestor of the test file if none exists up to the filesystem root.
function findProjectRoot(start) {
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function verdictFor({ failed, uniquePaths, budget }) {
  if (failed) return 'failed';
  return uniquePaths <= budget ? 'ok' : 'over-budget';
}

// Runs the child to completion, resolving { code, signal, stdout, stderr } — never rejects;
// a spawn failure resolves with a synthetic code so the caller maps it to "the test failed".
function runChild({ nodePath, testFile, cwd, tmpDir }) {
  // A test child inherits NODE_TEST_CONTEXT from its own runner; leaving it set makes THIS
  // child speak the v8 test-child protocol to a parent that is not there — it exits 0
  // without running the file, so every measured run would read as "0 paths, passed". The
  // measurement must be a top-level `node --test`.
  const env = { ...process.env, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(nodePath, ['--test', testFile], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: 1, signal: null, stdout: '', stderr: String(err && err.message), spawnError: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => resolve({ code: 1, signal: null, stdout, stderr: `${stderr}${err.message}`, spawnError: true }));
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

/**
 * Measure the distinct filesystem paths one test file mints under a private TMPDIR.
 * Returns `{ file, code, uniquePaths, events, budget, verdict, slot, projectRoot, tmpDir }`.
 * `code` is the CLI exit code (0 ok, 1 over budget, 2 test failed, 3 degraded host).
 */
async function measureTestPaths({
  testFile,
  budget = DEFAULT_BUDGET,
  nodePath = process.execPath,
  rootDir = DEFAULT_ROOT,
  settleMs = SETTLE_MS,
  canaryTimeoutMs = CANARY_TIMEOUT_MS,
  spawnFn = runChild,
} = {}) {
  if (!testFile) throw new Error('measureTestPaths: a test file path is required');
  const file = path.resolve(testFile);
  const projectRoot = findProjectRoot(path.dirname(file));
  const slot = acquireSlot(rootDir);
  let watcher = null;
  try {
    const unique = new Set();
    let events = 0;
    let watchFailed = false;
    let canaryResolve = null;
    const canaryDelivered = new Promise((resolve) => { canaryResolve = resolve; });

    try {
      watcher = fs.watch(slot.tmpDir, { recursive: true }, (eventType, filename) => {
        events += 1;
        const name = filename == null ? '' : String(filename);
        if (name) unique.add(name);
        if (name === CANARY_NAME && canaryResolve) canaryResolve(true);
      });
    } catch {
      /* expected: recursive watch may be unavailable on this host/fs — reported as degraded below */
      watchFailed = true;
    }

    if (!watchFailed && watcher) {
      // libuv broadcasts UV_EMFILE to every directory watcher on the async path; with no
      // 'error' listener Node throws out of the event loop (fs-watch error-listener inventory).
      watcher.on('error', () => {
        watchFailed = true;
        if (canaryResolve) canaryResolve(false);
      });
    }

    if (watchFailed) {
      return degrade({ file, budget, slot, projectRoot, reason: 'fs.watch could not start' });
    }

    // Canary gate: on a degraded host fseventsd drops silently, so a run that sees nothing
    // would otherwise read as a clean "0 paths". Require one delivery before trusting it.
    fs.writeFileSync(path.join(slot.tmpDir, CANARY_NAME), `${process.pid}\n`);
    const delivered = await Promise.race([canaryDelivered, delay(canaryTimeoutMs).then(() => false)]);
    if (delivered !== true) {
      return degrade({
        file,
        budget,
        slot,
        projectRoot,
        reason: `canary not delivered within ${canaryTimeoutMs} ms`,
      });
    }

    const child = await spawnFn({ nodePath, testFile: file, cwd: projectRoot, tmpDir: slot.tmpDir });
    // Keep counting for a settle window after the child exits: FSEvents delivery is async.
    await delay(settleMs);

    if (watchFailed) {
      return degrade({ file, budget, slot, projectRoot, reason: 'the watcher errored during the run' });
    }

    const uniquePaths = unique.size;
    const failed = child.code !== 0;
    const verdict = verdictFor({ failed, uniquePaths, budget });
    return {
      file,
      code: VERDICT_EXIT[verdict],
      uniquePaths,
      events,
      budget,
      verdict,
      slot: slot.index,
      projectRoot,
      tmpDir: slot.tmpDir,
      childCode: child.code,
    };
  } finally {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* expected: the watcher may already be closed — closing is best effort */
      }
    }
    releaseSlot(slot);
  }
}

function degrade({ file, budget, slot, projectRoot, reason }) {
  return {
    file,
    code: VERDICT_EXIT.degraded,
    uniquePaths: 0,
    events: 0,
    budget,
    verdict: 'degraded',
    slot: slot.index,
    projectRoot,
    tmpDir: slot.tmpDir,
    reason,
  };
}

function parseArgs(argv) {
  const opts = { budget: DEFAULT_BUDGET, json: false, nodePath: process.execPath, files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--budget') opts.budget = Number(argv[(i += 1)]);
    else if (arg === '--json') opts.json = true;
    else if (arg === '--node') opts.nodePath = argv[(i += 1)];
    else opts.files.push(arg);
  }
  if (!Number.isFinite(opts.budget) || opts.budget < 0) throw new Error('test-path-budget: --budget must be a non-negative number');
  if (opts.files.length !== 1) {
    throw new Error('usage: node tools/test-path-budget.js [--budget 10000] [--json] [--node <execPath>] <test-file>');
  }
  return opts;
}

function formatLine(result) {
  const { file, code, uniquePaths, events, budget, verdict } = result;
  return `{file: ${JSON.stringify(file)}, code: ${code}, uniquePaths: ${uniquePaths}, events: ${events}, budget: ${budget}, verdict: ${JSON.stringify(verdict)}}`;
}

async function main(argv) {
  const opts = parseArgs(argv);
  const result = await measureTestPaths({ testFile: opts.files[0], budget: opts.budget, nodePath: opts.nodePath });
  if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(`${formatLine(result)}\n`);
  if (result.verdict === 'degraded') {
    process.stderr.write(`[test-path-budget] watcher unavailable or degraded (${result.reason || 'unknown'}); run node tools/fsevents-probe.js to confirm\n`);
  }
  return result.code;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 3;
    },
  );
}

module.exports = { measureTestPaths, acquireSlot, releaseSlot, findProjectRoot, parseArgs, formatLine, VERDICT_EXIT, DEFAULT_BUDGET, DEFAULT_ROOT, SLOT_COUNT, CANARY_NAME };

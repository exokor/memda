'use strict';
// @test-inputs: ../lib/landing/submit-busy.js ../lib/landing/state.js ../lib/landing/queue.js ../lib/api/landing.js ../bin/land.js

// Acceptance (landing-queue). A `land submit` that loses the race for the landing mutex
// (`<landing>/.mutex`, 10 s in lib/landing/state.js) used to end `failed` with `mutex_timeout`, and
// the submitter had to re-submit by hand. This file pins the bounded retry in
// lib/landing/submit-busy.js — and the ONE property the retry leans on: a submit is idempotent per
// (branch, tip), so re-running it writes exactly one job.
//
//   With the mutex held past the 10 s window and then released, the submit ends as a queued job
//        — never `failed`. (Uses the REAL `state.withMutex` with a short `timeoutMs` so the genuine
//        `mutex_timeout` is what is retried; the release is a timer the injected backoff lets fire.)
//   Two submits of the same tip while busy produce exactly one job (the queue's own idempotency).
//   With the mutex held past the whole bound, the result is the typed `queue_busy` refusal and no
//        partial job is written.
//
// No real seconds are slept: the backoff `sleep`/`jitter` are injected, and the two real-mutex cases
// use `timeoutMs: 40` / 30 with 0 ms backoffs. The landing state is a scratch directory under
// os.tmpdir() (no git, no child process, no port). Tier: unit.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withBusyRetry, isMutexTimeout, BUSY_CODE, BUSY_MESSAGE, MUTEX_TIMEOUT_CODE, DEFAULT_DELAYS_MS } = require('../lib/landing/submit-busy');
const state = require('../lib/landing/state');
const queue = require('../lib/landing/queue');
const { interpretCliResult } = require('../lib/api/landing');

const BRANCH = 'feat/busy-retry';
const TIP = 'a'.repeat(40);
const TEMP_DIRS = [];
const CTM_ROOT = path.join(__dirname, '..');

function tempRoot() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-submit-busy-')));
  TEMP_DIRS.push(dir);
  state.ensureDirs(dir);
  return dir;
}

function read(rel) {
  return fs.readFileSync(path.join(CTM_ROOT, rel), 'utf8');
}

after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

/** The exact error `state.withMutex` throws when the wait is spent (shape copied from state.js). */
function busyError(mutexDir = '/x/landing/.mutex') {
  const error = new Error(`timed out after 10000ms waiting for ${mutexDir}`);
  error.code = MUTEX_TIMEOUT_CODE;
  error.mutexDir = mutexDir;
  error.timeoutMs = 10000;
  return error;
}

/** Take the landing mutex by hand, exactly as `tryClaimMutex` stamps it, with a LIVE pid so the
 *  reaper never frees it. Returns the path to release. */
function holdMutex(root) {
  const dir = state.mutexPath(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, state.OWNER_FILENAME), JSON.stringify({ pid: process.pid, since: new Date().toISOString() }), 'utf8');
  return dir;
}

function releaseMutex(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** One job record, the minimal shape `queue.enqueue`/`activeJobFor` need. */
function makeJob(overrides = {}) {
  return { contract: 1, id: queue.newJobId(), branch: BRANCH, tip: TIP, state: 'queued', timestamps: { queued: queue.nowIso() }, ...overrides };
}

/** The submit body the retry re-runs: take the mutex (may time out), then write the ONE job for
 *  (branch, tip) — the production idempotency, on the real queue module. */
function submitBody(root, opts = {}) {
  state.withMutex(root, () => {}, { timeoutMs: opts.timeoutMs === undefined ? 40 : opts.timeoutMs });
  const existing = queue.activeJobFor(root, BRANCH, TIP);
  if (existing) return existing;
  const job = makeJob();
  queue.enqueue(root, job);
  return job;
}

/** A timing seam that records the virtual backoffs and never really waits. `macrotask` resolves on a
 *  real timer (0 ms) so a test's own release timer can run between attempts. */
function recorder({ macrotask = false } = {}) {
  const slept = [];
  const progressLines = [];
  return {
    slept,
    progressLines,
    sleep: (ms) => {
      slept.push(ms);
      return macrotask ? new Promise((resolve) => setTimeout(resolve, 0)) : Promise.resolve();
    },
    jitter: () => 0,
    progress: (line) => progressLines.push(line),
  };
}

function jobsDirFiles(root) {
  try {
    return fs.readdirSync(path.join(root, 'jobs')).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

// --- a submit survives a busy mutex ---------------------------------------------------------------

describe('a submit survives a busy mutex', () => {
  test('the REAL mutex, held past the window then released, ends as a queued job — never failed', async () => {
    const root = tempRoot();
    const held = holdMutex(root);
    const seam = recorder({ macrotask: true });
    setTimeout(() => releaseMutex(held), 0); // released while the first retry's backoff runs
    const job = await withBusyRetry(() => submitBody(root, { timeoutMs: 30 }), { delaysMs: [0, 0, 0], ...seam });
    assert.equal(job.state, 'queued');
    assert.equal(queue.readQueue(root).order.length, 1, 'exactly the one job');
    assert.equal(queue.readJob(root, job.id).state, 'queued', 'the job on disk is queued, not failed');
    assert.strictEqual(seam.slept.length, 1, 'it took exactly one retry');
    assert.match(seam.progressLines[0], /queue busy .* retry 1\/3 in 0s/);
  });

  test('the backoff is 1 s / 2 s / 4 s (bounded under the 60 s CLI timeout), one progress line each (jitter 0)', async () => {
    const root = tempRoot();
    let busy = DEFAULT_DELAYS_MS.length;
    const seam = recorder();
    const job = await withBusyRetry(
      () => { if (busy > 0) { busy -= 1; throw busyError(); } return submitBody(root); },
      { delaysMs: DEFAULT_DELAYS_MS, ...seam },
    );
    assert.deepEqual(seam.slept, [1000, 2000, 4000]);
    assert.equal(seam.progressLines.length, 3, 'one line per retry, none for the first attempt');
    assert.match(seam.progressLines[0], /retry 1\/3 in 1s/);
    assert.match(seam.progressLines[2], /retry 3\/3 in 4s/);
    assert.equal(queue.readQueue(root).order.length, 1);
    assert.equal(job.state, 'queued');
  });

  test('jitter is added to each backoff', async () => {
    const seam = recorder();
    seam.jitter = () => 137;
    let busy = 1;
    await withBusyRetry(
      () => { if (busy > 0) { busy -= 1; throw busyError(); } return 'ok'; },
      { delaysMs: [2000], jitterMs: 250, ...seam },
    );
    assert.deepEqual(seam.slept, [2137]);
  });
});

// --- a re-submitted tip is one job ----------------------------------------------------------------

describe('a re-submitted tip is one job', () => {
  test('two submits of the same tip while busy produce exactly one job', async () => {
    const root = tempRoot();
    const held = holdMutex(root);
    const seam = recorder({ macrotask: true });
    setTimeout(() => releaseMutex(held), 0);
    const first = await withBusyRetry(() => submitBody(root, { timeoutMs: 30 }), { delaysMs: [0, 0, 0], ...seam });
    const second = await withBusyRetry(() => submitBody(root, { timeoutMs: 30 }), { delaysMs: [0, 0, 0], ...seam });
    assert.equal(first.id, second.id, 'the same job is answered');
    assert.equal(queue.readQueue(root).order.length, 1);
    assert.equal(jobsDirFiles(root).length, 1, 'one job file on disk');
  });
});

// --- the bound is spent ---------------------------------------------------------------------------

describe('the bound is spent', () => {
  test('the REAL mutex held past the whole bound is the typed queue_busy refusal, and no job is written', async () => {
    const root = tempRoot();
    holdMutex(root); // never released
    const seam = recorder();
    await assert.rejects(
      withBusyRetry(() => submitBody(root, { timeoutMs: 20 }), { delaysMs: [0, 0], ...seam }),
      (error) => {
        assert.equal(error.code, BUSY_CODE);
        assert.equal(error.message, BUSY_MESSAGE);
        assert.equal(error.attempts, 3, 'the first attempt plus the two backoffs');
        assert.equal(error.timeoutMs, 20);
        return true;
      },
    );
    assert.equal(queue.readQueue(root).order.length, 0, 'no partial job');
    assert.equal(jobsDirFiles(root).length, 0, 'no job file at all');
    assert.strictEqual(seam.slept.length, 2, 'two retries were slept');
  });

  test('an empty delay list is a single attempt, then queue_busy', async () => {
    let calls = 0;
    const seam = recorder();
    await assert.rejects(
      withBusyRetry(() => { calls += 1; throw busyError(); }, { delaysMs: [], ...seam }),
      (error) => error.code === BUSY_CODE,
    );
    assert.equal(calls, 1);
    assert.equal(seam.slept.length, 0);
  });
});

// --- unlisted shapes: what must NOT be retried, and the value passthrough -------------------------

describe('shapes beyond the listed cases', () => {
  test('a non-mutex error is rethrown at once — never retried, never slept on', async () => {
    let calls = 0;
    const seam = recorder();
    const refusal = Object.assign(new Error('no landing.gates configured'), { code: 'config_gates_missing' });
    await assert.rejects(
      withBusyRetry(() => { calls += 1; throw refusal; }, { delaysMs: [2000], ...seam }),
      (error) => error === refusal,
    );
    assert.equal(calls, 1);
    assert.equal(seam.slept.length, 0);
  });

  test('a mutex_timeout after a DIFFERENT earlier error still retries (only the code decides)', async () => {
    let calls = 0;
    const seam = recorder();
    const result = await withBusyRetry(
      () => { calls += 1; if (calls === 1) throw busyError(); return 'done'; },
      { delaysMs: [0, 0], ...seam },
    );
    assert.equal(result, 'done');
    assert.equal(calls, 2);
  });

  test('the resolved value passes through unchanged (sync and async bodies)', async () => {
    assert.equal(await withBusyRetry(() => 7), 7);
    assert.equal(await withBusyRetry(async () => 'async-value'), 'async-value');
  });

  test('isMutexTimeout is exactly `code === mutex_timeout`', () => {
    assert.equal(isMutexTimeout(busyError()), true);
    assert.equal(isMutexTimeout(new Error('x')), false);
    assert.equal(isMutexTimeout(null), false);
    assert.equal(isMutexTimeout({ code: 'other' }), false);
  });
});

// --- the CTM/MCP door keeps the typed code (never a generic failure) ------------------------------

describe('the refusal the caller sees', () => {
  test('a queue_busy payload at CLI exit 1 is preserved by interpretCliResult', () => {
    const payload = JSON.stringify({ contract: 1, ok: false, error: { code: BUSY_CODE, message: BUSY_MESSAGE } });
    const result = interpretCliResult({ code: 1 }, payload, '');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.error.code, BUSY_CODE, 'the typed code rides through, not `cli_refused`');
    assert.equal(result.error.message, BUSY_MESSAGE);
  });

  test('the CTM route maps the CLI exit 1 to a 409 refusal (source pin)', () => {
    assert.match(read('lib/api/landing.js'), /if \(exitCode === 1\) return _send\(res, 409, payload\);/);
  });
});

// --- the wiring and the untouched constant ------------------------------------------------

describe('wiring', () => {
  test('bin/land.js routes the submit verb through the retry module', () => {
    assert.match(read('bin/land.js'), /case 'submit': return await require\('\.\.\/lib\/landing\/submit-busy'\)\.withBusyRetry\(\(\) => cmdSubmit\(opts, cwd\), \{ progress \}\);/);
  });

  test('state.js keeps its 10 s default and 2ms→25ms backoff (no timeout constant changed)', () => {
    const source = read('lib/landing/state.js');
    assert.match(source, /Number\.isFinite\(opts\.timeoutMs\) \? opts\.timeoutMs : 10000/, 'both mutexes keep the 10 s default');
    assert.match(source, /delay = Math\.min\(delay \* 2, 25\)/, 'the backoff ceiling is unchanged');
    assert.match(source, /let delay = 2;/, 'the backoff floor is unchanged');
  });
});

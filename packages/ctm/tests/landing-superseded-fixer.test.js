'use strict';
// (2026-11-26): a QUEUED red-fixer landing job whose red is ALREADY FIXED — its fix request is
// closed, or another commit's fix already landed on the target — must be swept as SUPERSEDED and
// retired `canceled`, rather than left queued to re-gate a change the target already carries.
// `lib/landing/superseded-fixer.js` proves it from the request record alone and retires the job through
// the queue's own writers.
//
// These cases run against a REAL scratch git repository under os.tmpdir() (never this repository) plus
// a scratch landing root and a scratch `fix-requests/` dir. Git is driven through
// `lib/landing/git.js#runGitRaw` (its `childEnv` scrubs the GIT_* names for us) — there is no direct
// `spawn*('git', …)` in this file, so it stays in the unit tier (tools/classify-test-tier.js) exactly as
// the sibling landing git fixtures do.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { runGitRaw } = require('../lib/landing/git');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const fixRequest = require('../lib/landing/fix-request');
const supersededFixer = require('../lib/landing/superseded-fixer');

// --- scratch fixtures ---------------------------------------------------------------------------

const dirs = [];
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function gitIn(repo, args) {
  const res = runGitRaw(repo, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${repo}: ${res.stderr}`);
  return String(res.stdout || '');
}

function write(repo, file, content) {
  const full = path.join(repo, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commit(repo, file, content, subject) {
  write(repo, file, content);
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-q', '-m', subject]);
  return gitIn(repo, ['rev-parse', 'HEAD']).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main', '.']);
  gitIn(dir, ['config', 'user.name', 'Superseded Fixer Test']);
  gitIn(dir, ['config', 'user.email', 'superseded-fixer-test@example.com']);
  commit(dir, 'count.txt', 'base\n', 'chore: base');
  return dir;
}

// A landing root under the same scratch dir.
function store(dir) {
  const root = path.join(dir, 'landing');
  state.ensureDirs(root);
  return root;
}

const QUEUED_AT = '2026-11-25T22:39:05.038Z';
const REQUEST_ID = '0011223344556677';

// A job record shaped like the ones `queue.enqueue` writes, defaulting to a queued fixer job.
function jobRecord({ id, branch, tip, state: jobState = 'queued', kind = null }) {
  return {
    contract: state.CONTRACT,
    id,
    repo: null,
    branch,
    tip,
    title: `${branch}: fixture`,
    kind,
    submittedBy: { session: 'sess-fixer-tester', pid: process.pid, cwd: '/' },
    state: jobState,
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
    timestamps: { queued: QUEUED_AT },
    gateLog: null,
  };
}

function seedJob(root, opts) {
  const record = jobRecord(opts);
  queue.enqueue(root, record);
  return record;
}

// Write a fix-request record at `<root>/fix-requests/<id>.json` — the exact file `fix-request.js` reads.
function seedRequest(root, id, record) {
  const file = fixRequest.fixRequestFile(root, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ contract: 1, id, kind: 'main_red', units: [], ...record }, null, 2)}\n`);
}

function metricRows(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      out.push(JSON.parse(line));
    }
  }
  return out;
}

function supersederRows(root) {
  return metricRows(root).filter((row) => row.event === 'fixer_job_superseded');
}

function sweep(root, repo, targetTip, extra = {}) {
  return supersededFixer.sweepSupersededFixers({ root, cwd: repo, target: 'main', targetTip, ...extra });
}

// A repo whose main has moved PAST the fixer branch, so the fixer tip is NOT an ancestor of the target
// (the containment exclusion must not fire). `fixerTip` is the job under test's own commit; `otherTip`
// is a second fix commit that IS on the target (the fix that actually landed).
function fixerWorld() {
  const dir = mkTmp('landing-superseded-fixer-');
  const repo = initRepo(path.join(dir, 'repo'));
  // A committed landing policy on `main` so `lib/landing/config.js#loadTargetLandingConfig` resolves —
  // the wiring case drives `batch-reconcile.js#sweepBlockedContained`, which reads the target from the
  // repo's own `.ctm.json`. The gates are inert (never executed here).
  write(repo, '.ctm.json', `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'noop', run: 'true', timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`);
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-q', '-m', 'chore: landing policy']);
  const base = gitIn(repo, ['rev-parse', 'main']).trim();

  gitIn(repo, ['checkout', '-q', '-b', `fix/red-${REQUEST_ID}-a3`]);
  const fixerTip = commit(repo, 'fix.txt', 'attempt a3\n', `fix(main red): attempt a3 (red-fixer ${REQUEST_ID})`);

  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['checkout', '-q', '-b', `fix/red-${REQUEST_ID}-a9`]);
  const otherTip = commit(repo, 'fix.txt', 'attempt a9\n', `fix(main red): attempt a9 (red-fixer ${REQUEST_ID})`);
  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['merge', '-q', '--no-ff', '-m', `merge fix/red-${REQUEST_ID}-a9`, `fix/red-${REQUEST_ID}-a9`]);
  const targetTip = gitIn(repo, ['rev-parse', 'main']).trim();

  // A third attempt whose commit is NEVER merged into the target — a commit that exists but is not an
  // ancestor of `main` (used to prove a `fixLanded` commit off the target does not supersede).
  gitIn(repo, ['checkout', '-q', '-b', `fix/red-${REQUEST_ID}-a5`, 'main']);
  const danglingTip = commit(repo, 'fix.txt', 'attempt a5\n', `fix(main red): attempt a5 (red-fixer ${REQUEST_ID})`);
  gitIn(repo, ['checkout', '-q', 'main']);

  return { dir, repo, root: store(dir), base, fixerTip, otherTip, danglingTip, targetTip };
}

// --- C1: a closed request supersedes the queued fixer job ----------------------------------------

test('C1: a queued fixer job whose request is CLOSED is retired as superseded', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, {
    closed: { reason: 'released', by: 'landing-fix-sessions', at: '2026-11-25T23:00:00.000Z' },
  });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['fixer-1'], JSON.stringify(result));
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.scanned, 1);

  const job = queue.readJob(world.root, 'fixer-1');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.kind, 'superseded');
  assert.strictEqual(job.retiredBy.reason, 'fix_request_closed');
  assert.strictEqual(job.retiredBy.fixRequestId, REQUEST_ID);
  assert.strictEqual(job.retiredBy.closeReason, 'released', 'the close reason that judged the red fixed');
  assert.strictEqual(job.retiredBy.actor, 'superseded-fixer-sweep');
  assert.strictEqual(job.retiredBy.priorState, 'queued');
  assert.match(job.retiredBy.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(job.timestamps.canceled, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(!queue.readQueue(world.root).order.includes('fixer-1'), 'the retired job left the queue');

  const rows = supersederRows(world.root);
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(world.root)));
  assert.strictEqual(rows[0].jobId, 'fixer-1');
  assert.strictEqual(rows[0].fixRequestId, REQUEST_ID);
  assert.strictEqual(rows[0].reason, 'fix_request_closed');
  assert.strictEqual(rows[0].closeReason, 'released');
  assert.strictEqual(rows[0].priorState, 'queued');
  assert.strictEqual(rows[0].actor, 'superseded-fixer-sweep');
});

test('C1: the sweep is idempotent — a second pass finds nothing to retire', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  assert.deepStrictEqual(sweep(world.root, world.repo, world.targetTip).retired, ['fixer-1']);
  const second = sweep(world.root, world.repo, world.targetTip);
  assert.deepStrictEqual(second.retired, [], 'a retired job is `canceled` and is not scanned again');
  assert.deepStrictEqual(second.skipped, []);
  assert.strictEqual(second.scanned, 0);
  assert.strictEqual(supersederRows(world.root).length, 1);
});

// --- C1b: a close reason that does NOT mean the red is fixed -------------------------------------
//
// A request can be CLOSED for reasons that say nothing about the red being gone — `quarantined` (the red
// was only quarantined, so the queued fixer job may be its real fix), `job_canceled`, and free-text
// operator closes. Retiring on one of those would discard work on a red that is still red, so only the
// explicit `FIXED_CLOSE_REASONS` (or a close that STATES the fix) may retire.

test('C1b: a request closed `quarantined` leaves the queued fixer job untouched', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, {
    closed: { reason: 'quarantined', by: 'landing-fix-sessions', at: '2026-11-25T23:00:00.000Z' },
  });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'fixer-1', reason: 'closed-not-fixed' }]);
  assert.strictEqual(queue.readJob(world.root, 'fixer-1').state, 'queued');
  assert.ok(queue.readQueue(world.root).order.includes('fixer-1'));
  assert.strictEqual(supersederRows(world.root).length, 0);
});

test('C1b: a request closed `job_canceled` leaves the queued fixer job untouched', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, {
    closed: { reason: 'job_canceled', by: 'operator', at: '2026-11-25T23:00:00.000Z' },
  });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'fixer-1', reason: 'closed-not-fixed' }]);
  assert.strictEqual(queue.readJob(world.root, 'fixer-1').state, 'queued');
});

test('C1b: a free-text close that STATES the fix retires the job', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, {
    closed: {
      reason: 'historical red (2026-11-20, verifier a1b2c3): already fixed on main (commit deadbeef)',
      by: 'owner',
      at: '2026-11-25T23:00:00.000Z',
    },
  });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['fixer-1'], JSON.stringify(result));
  const job = queue.readJob(world.root, 'fixer-1');
  assert.strictEqual(job.retiredBy.reason, 'fix_request_closed');
  assert.match(job.retiredBy.closeReason, /already fixed on main/);
  assert.strictEqual(supersederRows(world.root)[0].closeReason, job.retiredBy.closeReason);
});

test('C1b: isFixedCloseReason is the one allow-list rule', () => {
  for (const reason of ['released', 'already_green', 'fixed', 'fence_advanced']) {
    assert.strictEqual(supersededFixer.isFixedCloseReason(reason), true, `${reason} is a fixed close`);
  }
  assert.strictEqual(supersededFixer.isFixedCloseReason('already_green (v12)'), true, 'a stating prefix counts');
  assert.strictEqual(supersededFixer.isFixedCloseReason('red on main; fixed on main 2026-11-20'), true);
  for (const reason of ['quarantined', 'job_canceled', 'policy v12 (global): stop notifying', '', null, undefined]) {
    assert.strictEqual(supersededFixer.isFixedCloseReason(reason), false, `${JSON.stringify(reason)} is NOT a fixed close`);
  }
});

// --- C2: fixLanded by ANOTHER commit supersedes; this job's own tip does not ---------------------

test('C2: a fixLanded commit on the target that is NOT this job tip retires the job', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-a3', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, {
    fixLanded: { commit: world.otherTip, at: '2026-11-25T23:00:00.000Z', detectedAt: '2026-11-25T23:00:00.000Z' },
  });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['fixer-a3'], JSON.stringify(result));
  const job = queue.readJob(world.root, 'fixer-a3');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.reason, 'fix_landed');
  assert.strictEqual(job.retiredBy.fixRequestId, REQUEST_ID);
  assert.strictEqual(job.retiredBy.closeReason, null, 'the landed arm carries no close reason');
  assert.strictEqual(supersederRows(world.root)[0].fixCommit, world.otherTip);
});

test('C2: a fixLanded commit naming THIS job own tip leaves the job untouched', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-a3', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  // The request's `fixLanded` names this job's own tip — so this job IS the fix, not a loser of the race.
  seedRequest(world.root, REQUEST_ID, {
    fixLanded: { commit: world.fixerTip, at: '2026-11-25T23:00:00.000Z', detectedAt: '2026-11-25T23:00:00.000Z' },
  });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'fixer-a3', reason: 'not-superseded' }]);
  assert.strictEqual(queue.readJob(world.root, 'fixer-a3').state, 'queued');
  assert.strictEqual(supersederRows(world.root).length, 0);
});

// --- C3: an open request with no landed fix is left alone ----------------------------------------

test('C3: an OPEN request with no fixLanded leaves the queued job untouched', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, { reason: 'per_verify' });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'fixer-1', reason: 'not-superseded' }]);
  const job = queue.readJob(world.root, 'fixer-1');
  assert.strictEqual(job.state, 'queued');
  assert.ok(queue.readQueue(world.root).order.includes('fixer-1'));
});

test('C3: a fixLanded commit NOT on the target leaves the job untouched', () => {
  const world = fixerWorld();
  // A commit that exists but is NOT an ancestor of the target: the un-merged a5 attempt.
  seedJob(world.root, { id: 'fixer-a3', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, {
    fixLanded: { commit: world.danglingTip, at: '2026-11-25T23:00:00.000Z', detectedAt: '2026-11-25T23:00:00.000Z' },
  });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.strictEqual(queue.readJob(world.root, 'fixer-a3').state, 'queued');
});

// --- exclusions: `-release`, `in_progress`, contained tip ----------------------------------------

test('a `-release` branch is never swept, even with a closed request', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'release-1', branch: `fix/red-${REQUEST_ID}-release`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [], 'a `-release` job is not even scanned');
  assert.strictEqual(result.scanned, 0);
  assert.strictEqual(queue.readJob(world.root, 'release-1').state, 'queued');
});

test('an in_progress job is never swept, even with a closed request', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'running-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip, state: 'in_progress' });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.strictEqual(result.scanned, 0);
  assert.strictEqual(queue.readJob(world.root, 'running-1').state, 'in_progress');
});

test('a quota-excluded kind (quarantine) is never swept', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'quar-1', branch: `fix/red-${REQUEST_ID}-a1`, tip: world.fixerTip, kind: 'quarantine' });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.strictEqual(result.scanned, 0);
  assert.strictEqual(queue.readJob(world.root, 'quar-1').state, 'queued');
});

test('a tip already contained in the target is left to contained-settle (skipped as contained)', () => {
  const world = fixerWorld();
  // The job's tip IS the target itself -> an ancestor of itself -> containment exclusion.
  seedJob(world.root, { id: 'contained-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.targetTip });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'contained-1', reason: 'contained' }]);
  assert.strictEqual(queue.readJob(world.root, 'contained-1').state, 'queued');
});

// --- unreadable evidence is never a settlement ---------------------------------------------------

test('a missing request file is skipped and the job left untouched', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  // No `fix-requests/<id>.json` written at all.

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'fixer-1', reason: 'unreadable' }]);
  assert.strictEqual(queue.readJob(world.root, 'fixer-1').state, 'queued');
  assert.strictEqual(supersederRows(world.root).length, 0);
});

test('a torn request file is skipped and the job left untouched', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  const file = fixRequest.fixRequestFile(world.root, REQUEST_ID);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"id": "0011223344556677", "closed":'); // torn JSON

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'fixer-1', reason: 'unreadable' }]);
  assert.strictEqual(queue.readJob(world.root, 'fixer-1').state, 'queued');
});

// --- the request id may also come from the TITLE or the TIP COMMIT MESSAGE -----------------------

test('the request id is read from the tip commit message when the branch does not name one', () => {
  const world = fixerWorld();
  // A branch that does NOT match `fix/red-<id>`; the tip commit message carries the `red-fixer <id>` token.
  seedJob(world.root, { id: 'fixer-msg', branch: 'relay-typing-xyz', tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['fixer-msg'], JSON.stringify(result));
  assert.strictEqual(queue.readJob(world.root, 'fixer-msg').retiredBy.fixRequestId, REQUEST_ID);
});

test('the request id is read from the title when the branch does not name one', () => {
  const world = fixerWorld();
  const record = seedJob(world.root, { id: 'fixer-title', branch: 'relay-typing-abc', tip: world.fixerTip });
  queue.writeJob(world.root, { ...record, title: `fix(main red): x (red-fixer ${REQUEST_ID})` });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['fixer-title'], JSON.stringify(result));
});

test('a queued job that names no request is never scanned', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'plain-1', branch: 'feature/plain', tip: world.base });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.scanned, 0);
  assert.strictEqual(queue.readJob(world.root, 'plain-1').state, 'queued');
});

// --- advisory contract: an unresolved target tip retires nothing ---------------------------------

test('an unresolved target tip retires nothing (advisory contract)', () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-1', branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const result = supersededFixer.sweepSupersededFixers({ root: world.root, cwd: world.repo, target: 'main', targetTip: null });

  assert.deepStrictEqual(result.retired, []);
  assert.strictEqual(result.scanned, 0);
  assert.strictEqual(queue.readJob(world.root, 'fixer-1').state, 'queued');
});

// --- `limit` bounds the candidates scanned -------------------------------------------------------

test('`limit` caps the fixer candidates scanned, and the next pass converges the remainder', () => {
  const world = fixerWorld();
  for (const id of ['fixer-a', 'fixer-b', 'fixer-c']) {
    seedJob(world.root, { id, branch: `fix/red-${REQUEST_ID}-a3`, tip: world.fixerTip });
  }
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'released', by: 'x', at: '2026-11-25T23:00:00.000Z' } });

  const capped = sweep(world.root, world.repo, world.targetTip, { limit: 2 });
  assert.strictEqual(capped.scanned, 2);
  assert.deepStrictEqual(capped.retired, ['fixer-a', 'fixer-b']);
  assert.strictEqual(queue.readJob(world.root, 'fixer-c').state, 'queued');

  const rest = sweep(world.root, world.repo, world.targetTip);
  assert.deepStrictEqual(rest.retired, ['fixer-c']);
});

// --- the pure helpers ----------------------------------------------------------------------------

test('requestIdFromBranch reads the id off every documented branch shape', () => {
  assert.strictEqual(supersededFixer.requestIdFromBranch(`fix/red-${REQUEST_ID}`), REQUEST_ID);
  assert.strictEqual(supersededFixer.requestIdFromBranch(`fix/red-${REQUEST_ID}-a3`), REQUEST_ID);
  assert.strictEqual(supersededFixer.requestIdFromBranch(`fix/red-${REQUEST_ID}-a9`), REQUEST_ID);
  assert.strictEqual(supersededFixer.requestIdFromBranch(`fix/red-${REQUEST_ID}-release`), REQUEST_ID);
  assert.strictEqual(supersededFixer.requestIdFromBranch('feature/red-thing'), null);
  assert.strictEqual(supersededFixer.requestIdFromBranch('fix/red-0018'), null, 'a 4-char id is not a request id');
});

test('requestIdFromText reads the `red-fixer <id>` token and never leaks the global regex', () => {
  assert.strictEqual(supersededFixer.requestIdFromText(`x (red-fixer ${REQUEST_ID})`), REQUEST_ID);
  assert.strictEqual(supersededFixer.requestIdFromText('nothing here'), null);
  // A second call must still match — the regex is global (stateful).
  assert.strictEqual(supersededFixer.requestIdFromText(`y (red-fixer ${REQUEST_ID})`), REQUEST_ID);
});

// --- wiring: the sweep rides the batched runner's advisory pass ----------------------------------

test('wiring: sweepBlockedContained retires the superseded fixer job and reports it', async () => {
  const world = fixerWorld();
  seedJob(world.root, { id: 'fixer-wired', branch: `fix/red-${REQUEST_ID}-a2`, tip: world.fixerTip });
  seedRequest(world.root, REQUEST_ID, { closed: { reason: 'fixed', by: 'landing-fix-sessions', at: '2026-11-25T23:00:00.000Z' } });

  const lines = [];
  // `batch-reconcile.configure` mutates module-level deps; restore it afterwards so nothing leaks into
  // another case that happens to share this process.
  const batchReconcile = require('../lib/landing/batch-reconcile');
  let result;
  try {
    batchReconcile.configure({
      progress: (line) => lines.push(line),
      branchRef: (target) => `refs/heads/${target}`,
      submitterWorkdir: () => world.repo,
    });
    result = await batchReconcile.sweepBlockedContained({ root: world.root, cwd: world.repo });
  } finally {
    batchReconcile.configure({});
  }

  assert.ok(result.supersededFixers, 'the advisory pass reports the fixer sweep result');
  assert.ok(
    result.supersededFixers.retired.includes('fixer-wired'),
    `the superseded fixer job is retired by the pass: ${JSON.stringify(result.supersededFixers)}`,
  );

  const job = queue.readJob(world.root, 'fixer-wired');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.kind, 'superseded');
  assert.strictEqual(job.retiredBy.fixRequestId, REQUEST_ID);
  assert.strictEqual(job.retiredBy.closeReason, 'fixed');

  const reported = lines.find((line) => /retired \d+ red-fixer job\(s\) whose fix already landed/.test(line));
  assert.ok(reported, `a progress line reports the fixer retirement: ${JSON.stringify(lines)}`);
  assert.match(reported, /on main$/, 'the line names the target it was judged against');
});

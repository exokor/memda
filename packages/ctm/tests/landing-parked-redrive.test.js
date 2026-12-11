'use strict';
// A `parked_conflict` job is never looked at again — the
// supersession sweep required `job.hold` (a park DELETES it) and nothing else revisited the record.
// `lib/landing/parked-redrive.js` is the missing second look: re-drive when the target moved past
// `parked.base`, bounded and spaced, surfaced when the bound is spent.
//
// These cases run against a REAL scratch git repository under os.tmpdir() (never this repository) plus
// a scratch landing root. Git is driven through `lib/landing/git.js#runGitRaw` (its `childEnv` scrubs
// the GIT_* names for us) — there is no direct `spawn*('git', …)` in this file, so it stays in the
// unit tier (tools/classify-test-tier.js) exactly as the other landing git fixtures do.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { runGitRaw } = require('../lib/landing/git');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const parkedRedrive = require('../lib/landing/parked-redrive');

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
  gitIn(dir, ['config', 'user.name', 'Parked Redrive Test']);
  gitIn(dir, ['config', 'user.email', 'parked-redrive-test@example.com']);
  commit(dir, 'count.txt', 'base\n', 'chore: base');
  return dir;
}

function store(dir) {
  const root = path.join(dir, 'landing');
  state.ensureDirs(root);
  return root;
}

const SESSION = 'sess-parked-tester';
const PARKED_AT = '2026-11-20T00:00:00.000Z';
const HOUR_MS = 60 * 60 * 1000;

// A job record shaped like the ones `queue.enqueue` writes. `extra` spreads in the parked-specific
// fields (`parked`, `holdHistory`, top-level `redrive`).
function jobRecord(root, { id, branch, tip, session = SESSION, base = null, extra = {} }) {
  return {
    contract: state.CONTRACT,
    id,
    repo: root,
    branch,
    tip,
    title: `${branch}: fixture`,
    submittedBy: { session, pid: process.pid, cwd: '/' },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: 'refs/heads/main',
    runnerPid: null,
    timestamps: { queued: PARKED_AT },
    gateLog: null,
    ...extra,
  };
}

// A `parked_conflict` record — the shape `queue-holds.js#parkConflictHold` writes: no `hold`, a
// `parked` block, and the released hold in `holdHistory[]`.
function seedParked(root, { id, branch, tip, base, parkedAt = PARKED_AT, redrive = null }) {
  const record = jobRecord(root, {
    id,
    branch,
    tip,
    extra: {
      ...(redrive ? { redrive } : {}),
      state: 'parked_conflict',
      parked: { at: parkedAt, why: 'conflict_expired', paths: ['w.txt'], base, ageMs: null, firstSince: null },
      holdHistory: [{ reason: 'conflict', paths: ['w.txt'], base, released_at: parkedAt, how: 'parked' }],
    },
  });
  queue.enqueue(root, record);
  // `parkConflictHold` also drops the id from `queue.json`'s order; mirror that so the fixture is
  // faithful (the sweep reads `listJobs`, not `order`, but a reader should not see it queued).
  queue.writeQueue(root, queue.readQueue(root).order.filter((queuedId) => queuedId !== id));
  return record;
}

// Simulate the successor the ordinary cycle produces: a fresh job that later parks again. Its
// top-level `redrive` counter (carried by the re-drive) survives the spread.
function parkSuccessor(root, jobId, { base, parkedAt }) {
  const job = queue.readJob(root, jobId);
  queue.writeJob(root, {
    ...job,
    state: 'parked_conflict',
    parked: { at: parkedAt, why: 'conflict_expired', paths: ['w.txt'], base, ageMs: null, firstSince: null },
    holdHistory: [...(job.holdHistory || []), { reason: 'conflict', paths: ['w.txt'], base, released_at: parkedAt, how: 'parked' }],
  });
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

function sweep(root, repo, targetTip, now, opts = {}) {
  return parkedRedrive.sweepParkedRedrive({ root, cwd: repo, target: 'main', targetTip, now, ...opts });
}

// A world whose `main` has MOVED once past `base`: `base` -> `moved`. A parked job still sitting on
// the pre-move base is exactly the shape this module re-drives.
function movedWorld() {
  const dir = mkTmp('landing-parked-redrive-');
  const repo = initRepo(path.join(dir, 'repo'));
  const base = gitIn(repo, ['rev-parse', 'main']).trim();
  gitIn(repo, ['checkout', '-q', '-b', 'bp']);
  commit(repo, 'w.txt', 'work\n', 'feat: parked work');
  const tip = gitIn(repo, ['rev-parse', 'bp']).trim();
  gitIn(repo, ['checkout', '-q', 'main']);
  const moved = commit(repo, 'm.txt', 'moved\n', 'chore: move main');
  return { dir, repo, root: store(dir), base, tip, targetTip: moved };
}

// --- a parked job whose target moved past parked.base is re-driven once -------------------

test('a parked job whose target moved past parked.base is re-driven once and linked', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: world.base });

  const now = Date.parse(PARKED_AT) + HOUR_MS;
  const result = sweep(world.root, world.repo, world.targetTip, now);

  assert.strictEqual(result.redriven.length, 1, JSON.stringify(result));
  const hit = result.redriven[0];
  assert.strictEqual(hit.id, parkedId);
  assert.strictEqual(hit.attempts, 1);
  assert.strictEqual(hit.linked, parkedId, 'the queue link writer matched the parked job');

  const parked = queue.readJob(world.root, parkedId);
  assert.strictEqual(parked.state, 'parked_conflict');
  assert.strictEqual(parked.resumedBy, hit.newJobId, 'the parked record is linked forward');
  assert.strictEqual(parked.parked.redrive.attempts, 1, 'the count lives on the parked record');
  assert.strictEqual(parked.parked.redrive.lastAt, new Date(now).toISOString());

  const successor = queue.readJob(world.root, hit.newJobId);
  assert.strictEqual(successor.state, 'queued');
  assert.strictEqual(successor.resumes, parkedId, 'the successor carries resumes');
  assert.strictEqual(successor.branch, 'bp');
  assert.strictEqual(successor.tip, world.tip, 'the successor carries the same commit');
  assert.strictEqual(successor.redrive.attempts, 1, 'the lineage counter is carried forward');
  assert.ok(queue.readQueue(world.root).order.includes(hit.newJobId), 'the successor is queued');

  const rows = metricRows(world.root).filter((row) => row.event === 'parked_redrive');
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(world.root)));
  assert.strictEqual(rows[0].jobId, parkedId);
  assert.strictEqual(rows[0].newJobId, hit.newJobId);
  assert.strictEqual(rows[0].attempts, 1);
});

test('a second pass does not re-drive a job that already has resumedBy', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: world.base });
  const now = Date.parse(PARKED_AT) + HOUR_MS;

  assert.strictEqual(sweep(world.root, world.repo, world.targetTip, now).redriven.length, 1);
  const second = sweep(world.root, world.repo, world.targetTip, now + 7 * HOUR_MS);
  assert.deepStrictEqual(second.redriven, []);
  assert.strictEqual(metricRows(world.root).filter((row) => row.event === 'parked_redrive').length, 1);
});

// --- spacing — never more than one re-drive per LAND_PARKED_REDRIVE_MS -------------------

test('a lineage re-driven inside the spacing window is not re-driven again', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  // A successor that parked again, carrying the lineage counter with a RECENT lastAt (1 h ago).
  const now = Date.parse(PARKED_AT) + 12 * HOUR_MS;
  seedParked(world.root, {
    id: parkedId,
    branch: 'bp',
    tip: world.tip,
    base: world.base,
    redrive: { attempts: 1, lastAt: new Date(now - HOUR_MS).toISOString(), of: 'genesis' },
  });

  const result = sweep(world.root, world.repo, world.targetTip, now);

  assert.deepStrictEqual(result.redriven, []);
  assert.deepStrictEqual(result.skipped, [{ id: parkedId, reason: 'redrive-spacing' }]);
  assert.strictEqual(queue.readJob(world.root, parkedId).resumedBy, undefined);
});

// --- the bound — MAX attempts then SURFACED (metric + status line) -----------------------

test('a parked lineage is re-driven up to LAND_PARKED_REDRIVE_MAX times, then surfaced', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: world.base });

  // A deterministic, strictly increasing id generator for the successors, so the newest-of-branch
  // guard can never be fooled by two ids minted in the same millisecond.
  let seq = 0;
  const genId = () => queue.newJobId(Date.UTC(2027, 0, 1) + (seq += 1));
  const opts = { newJobId: genId };

  // Round 1: 0 attempts -> re-drive (1).
  let now = Date.parse(PARKED_AT) + HOUR_MS;
  let result = sweep(world.root, world.repo, world.targetTip, now, opts);
  assert.strictEqual(result.redriven.length, 1);
  const gen2 = result.redriven[0].newJobId;
  parkSuccessor(world.root, gen2, { base: world.base, parkedAt: new Date(now).toISOString() });

  // Round 2: 1 attempt -> re-drive (2). (advance past the 6 h spacing window)
  now += 7 * HOUR_MS;
  result = sweep(world.root, world.repo, world.targetTip, now, opts);
  assert.strictEqual(result.redriven.length, 1, JSON.stringify(result));
  assert.strictEqual(result.redriven[0].attempts, 2);
  const gen3 = result.redriven[0].newJobId;
  parkSuccessor(world.root, gen3, { base: world.base, parkedAt: new Date(now).toISOString() });

  // Round 3: 2 attempts -> re-drive (3) — the LAST allowed (MAX = 3).
  now += 7 * HOUR_MS;
  result = sweep(world.root, world.repo, world.targetTip, now, opts);
  assert.strictEqual(result.redriven.length, 1, JSON.stringify(result));
  assert.strictEqual(result.redriven[0].attempts, 3);
  const gen4 = result.redriven[0].newJobId;
  parkSuccessor(world.root, gen4, { base: world.base, parkedAt: new Date(now).toISOString() });

  // Round 4: 3 attempts == MAX -> SURFACED, never re-driven.
  now += 7 * HOUR_MS;
  result = sweep(world.root, world.repo, world.targetTip, now, opts);
  assert.deepStrictEqual(result.redriven, []);
  assert.deepStrictEqual(result.skipped, [{ id: gen4, reason: 'redrive-exhausted' }]);
  assert.strictEqual(result.surfaced.length, 1, JSON.stringify(result));
  assert.strictEqual(result.surfaced[0].id, gen4);
  assert.strictEqual(result.surfaced[0].attempts, 3);
  assert.strictEqual(result.surfaced[0].max, 3);

  // The metric row is written ONCE...
  const exhausted = metricRows(world.root).filter((row) => row.event === 'parked_redrive_exhausted');
  assert.strictEqual(exhausted.length, 1, JSON.stringify(metricRows(world.root)));
  assert.strictEqual(exhausted[0].jobId, gen4);
  assert.strictEqual(exhausted[0].attempts, 3);

  // ...and `land status` shows a stale line for it.
  const lines = queue.parkedLines(world.root, now);
  assert.strictEqual(lines[0], 'parked: 4', JSON.stringify(lines));
  const stale = lines.find((line) => line.includes(gen4));
  assert.ok(stale, JSON.stringify(lines));
  assert.match(stale, /STALE: re-drive exhausted after 3 re-drive attempt\(s\)/);

  // Idempotent: a further pass re-surfaces in the report but appends no second metric row.
  const again = sweep(world.root, world.repo, world.targetTip, now + 7 * HOUR_MS);
  assert.strictEqual(again.surfaced.length, 1);
  assert.strictEqual(metricRows(world.root).filter((row) => row.event === 'parked_redrive_exhausted').length, 1);
});

// --- NOT moved past parked.base -> not re-driven -----------------------------------------

test('a parked job whose target has not moved past parked.base is not re-driven', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  // parked.base is the target itself: the target has not moved past it.
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: world.targetTip });

  const result = sweep(world.root, world.repo, world.targetTip, Date.parse(PARKED_AT) + HOUR_MS);

  assert.deepStrictEqual(result.redriven, []);
  assert.deepStrictEqual(result.skipped, [{ id: parkedId, reason: 'target-not-moved' }]);
  const parked = queue.readJob(world.root, parkedId);
  assert.strictEqual(parked.resumedBy, undefined);
  assert.strictEqual(parked.parked.redrive, undefined, 'nothing was written');
});

test('an unreadable parked.base is not evidence of a move — not re-driven', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: 'f'.repeat(40) });

  const result = sweep(world.root, world.repo, world.targetTip, Date.parse(PARKED_AT) + HOUR_MS);

  assert.deepStrictEqual(result.redriven, []);
  assert.deepStrictEqual(result.skipped, [{ id: parkedId, reason: 'target-not-moved' }]);
});

// --- a RESUBMITTED branch is never re-driven ---------------------------------------------
//
// Re-driving a parked job whose branch already has a NEWER job would
// duplicate work that is already done or already in flight, and would let the queue's link writer
// match that newer record instead of the swept one. The newest-of-branch rule (the same one
// `queue-holds.js#resumeParkedBranch` uses) skips it as `resubmitted` — and it must never be surfaced
// as exhausted either.

test('a parked job whose branch has a newer landed job is not re-driven (resubmitted)', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  // The parked record is at its re-drive bound, so WITHOUT the resubmitted guard it would be surfaced.
  seedParked(world.root, {
    id: parkedId,
    branch: 'bp',
    tip: world.tip,
    base: world.base,
    redrive: { attempts: 3, lastAt: new Date(Date.parse(PARKED_AT) - HOUR_MS).toISOString(), of: 'genesis' },
  });
  // A NEWER job of the same branch: the branch was resubmitted after the park and that job landed.
  const newerId = queue.newJobId(Date.UTC(2027, 0, 1));
  queue.enqueue(world.root, jobRecord(world.root, { id: newerId, branch: 'bp', tip: world.tip }));
  queue.finishJob(world.root, newerId, { state: 'landed', reason: null, timestamps: { queued: PARKED_AT, landed: PARKED_AT } });

  const result = sweep(world.root, world.repo, world.targetTip, Date.parse(PARKED_AT) + HOUR_MS);

  assert.deepStrictEqual(result.redriven, []);
  assert.deepStrictEqual(result.skipped, [{ id: parkedId, reason: 'resubmitted' }]);
  // It is NOT surfaced as exhausted, and no exhausted metric row is written.
  assert.deepStrictEqual(result.surfaced, []);
  assert.strictEqual(metricRows(world.root).filter((row) => row.event === 'parked_redrive_exhausted').length, 0);
  assert.strictEqual(metricRows(world.root).filter((row) => row.event === 'parked_redrive').length, 0);

  const parked = queue.readJob(world.root, parkedId);
  assert.strictEqual(parked.state, 'parked_conflict');
  assert.strictEqual(parked.resumedBy, undefined, 'nothing was linked');
  assert.strictEqual(parked.parked.redrive, undefined, 'nothing was written onto the parked record');
  assert.strictEqual(parked.redrive.attempts, 3, 'the seeded lineage counter is untouched');
});

// --- an unreadable commit is never re-driven ---------------------------------------------

test('a parked job whose commit cannot be resolved is skipped as unreadable', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: 'f'.repeat(40), base: world.base });

  const result = sweep(world.root, world.repo, world.targetTip, Date.parse(PARKED_AT) + HOUR_MS);

  assert.deepStrictEqual(result.redriven, []);
  assert.deepStrictEqual(result.skipped, [{ id: parkedId, reason: 'unreadable-tip' }]);
  assert.strictEqual(queue.readJob(world.root, parkedId).resumedBy, undefined);
});

// --- advisory contract / off switch ------------------------------------------------------

test('an unresolved target tip re-drives nothing (advisory contract)', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: world.base });

  const result = sweep(world.root, world.repo, null, Date.parse(PARKED_AT) + HOUR_MS);
  assert.deepStrictEqual(result.redriven, []);
  assert.strictEqual(result.scanned, 0);
  assert.strictEqual(queue.readJob(world.root, parkedId).resumedBy, undefined);
});

test('LAND_PARKED_REDRIVE_MAX=0 turns the re-drive off', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: world.base });

  const previous = process.env.LAND_PARKED_REDRIVE_MAX;
  process.env.LAND_PARKED_REDRIVE_MAX = '0';
  try {
    assert.strictEqual(parkedRedrive.parkedRedriveMax(), 0);
    const result = sweep(world.root, world.repo, world.targetTip, Date.parse(PARKED_AT) + HOUR_MS);
    assert.deepStrictEqual(result.redriven, []);
    assert.deepStrictEqual(result.skipped, [{ id: parkedId, reason: 'redrive-off' }]);
    assert.strictEqual(queue.readJob(world.root, parkedId).resumedBy, undefined);
    assert.strictEqual(metricRows(world.root).filter((row) => row.event === 'parked_redrive_exhausted').length, 0);
  } finally {
    if (previous === undefined) delete process.env.LAND_PARKED_REDRIVE_MAX;
    else process.env.LAND_PARKED_REDRIVE_MAX = previous;
  }
});

// --- a publish job is never re-driven ----------------------------------------------------

test('a parked `sync` (publish) job is never a re-drive candidate', () => {
  const world = movedWorld();
  const parkedId = queue.newJobId(0);
  const record = seedParked(world.root, { id: parkedId, branch: 'bp', tip: world.tip, base: world.base });
  queue.writeJob(world.root, { ...queue.readJob(world.root, parkedId), kind: 'sync' });

  const result = sweep(world.root, world.repo, world.targetTip, Date.parse(PARKED_AT) + HOUR_MS);

  assert.deepStrictEqual(result.redriven, []);
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.scanned, 0, 'a non-comparable kind is not even scanned');
  assert.strictEqual(record.state, 'parked_conflict');
});

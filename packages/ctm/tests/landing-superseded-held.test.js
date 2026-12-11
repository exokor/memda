'use strict';
// Brief B / incident (job 01m0000000000000000): a HELD job (`queued` + `job.hold`) whose own
// commits already landed on the target under DIFFERENT job ids — same session, rebased, so the patch
// ids and trees differ — must not sit `queued` forever. `lib/landing/superseded-held.js` proves it by
// commit SUBJECT (or by content) and retires the record through the queue's own writers.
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
const supersededHeld = require('../lib/landing/superseded-held');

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
  gitIn(dir, ['config', 'user.name', 'Superseded Held Test']);
  gitIn(dir, ['config', 'user.email', 'superseded-held-test@example.com']);
  commit(dir, 'count.txt', 'base\n', 'chore: base');
  return dir;
}

// A landing root under the same scratch dir, plus the two writers this file uses.
function store(dir) {
  const root = path.join(dir, 'landing');
  state.ensureDirs(root);
  return root;
}

const SESSION = 'sess-held-tester';
const QUEUED_AT = '2026-11-22T22:39:05.038Z';
const LANDED_AT = '2026-11-23T05:12:44.411Z';

// A job record shaped like the ones `queue.enqueue` writes. `hold` is spread in only when the case
// wants one (a job WITHOUT a hold is never touched).
function jobRecord(root, { id, branch, tip, session = SESSION, hold = null, base = null, train = null, kind = null }) {
  return {
    contract: state.CONTRACT,
    id,
    repo: root,
    branch,
    tip,
    title: `${branch}: fixture`,
    kind,
    submittedBy: { session, pid: process.pid, cwd: '/' },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base,
    train,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: 'refs/heads/main',
    runnerPid: null,
    timestamps: { queued: QUEUED_AT },
    gateLog: null,
    ...(hold ? { hold } : {}),
  };
}

// Enqueue a HELD job and leave it `queued` with its hold — the incident's state.
function seedHeld(root, opts) {
  queue.enqueue(root, jobRecord(root, opts));
  return opts.tip;
}

// Enqueue a job and finish it `landed` at `LANDED_AT`, carrying `train`/`base`/`tip` (what the title
// arm reads). The landed record is the whole point: its work is already on the target.
function seedLanded(root, { id, branch, tip, base, train, session = SESSION }) {
  const record = jobRecord(root, { id, branch, tip, base, train, session });
  queue.enqueue(root, record);
  queue.finishJob(root, id, { state: 'landed', reason: null, timestamps: { queued: QUEUED_AT, landed: LANDED_AT } });
}

// A `parked_conflict` record — the shape `queue-holds.js#parkConflictHold` writes. It has NO
// `job.hold` (that moved into `holdHistory[]` released `how: 'parked'`), which is exactly why the old
// `Boolean(job.hold)` candidate filter never scanned it.
function seedParked(root, { id, branch, tip, base = null, session = SESSION, why = 'conflict_expired' }) {
  const record = jobRecord(root, { id, branch, tip, session });
  queue.enqueue(root, {
    ...record,
    state: 'parked_conflict',
    parked: { at: LANDED_AT, why, paths: ['a.txt'], base, ageMs: null, firstSince: null },
    holdHistory: [{ reason: 'conflict', paths: ['a.txt'], base, released_at: LANDED_AT, how: 'parked' }],
  });
  return record;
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

function sweep(root, repo, targetTip) {
  return supersededHeld.sweepSupersededHeld({ root, cwd: repo, target: 'main', targetTip });
}

// --- the shared world: the incident, rebuilt ----------------------------------------------------

// main: base -> diverge; branch `held` off base with two commits A("feat: alpha"), B("fix: beta");
// branch `landed` off the diverged main with A'("feat: alpha"), B'("fix: beta") — same subjects,
// different content — merged into main. Exactly the rebased-resubmission shape of the incident.
function incidentWorld() {
  const dir = mkTmp('landing-superseded-');
  const repo = initRepo(path.join(dir, 'repo'));
  const base = gitIn(repo, ['rev-parse', 'main']).trim();

  gitIn(repo, ['checkout', '-q', '-b', 'held']);
  commit(repo, 'a.txt', 'A-content\n', 'feat: alpha');
  commit(repo, 'b.txt', 'B-content\n', 'fix: beta');
  const heldTip = gitIn(repo, ['rev-parse', 'held']).trim();

  gitIn(repo, ['checkout', '-q', 'main']);
  const diverge = commit(repo, 'm.txt', 'diverge\n', 'chore: diverge');

  gitIn(repo, ['checkout', '-q', '-b', 'landed']);
  commit(repo, 'a.txt', 'A-prime\n', 'feat: alpha');
  commit(repo, 'b.txt', 'B-prime\n', 'fix: beta');
  const landedTip = gitIn(repo, ['rev-parse', 'landed']).trim();

  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['merge', '-q', '--no-ff', '-m', 'merge landed', 'landed']);
  const targetTip = gitIn(repo, ['rev-parse', 'main']).trim();

  return { dir, repo, root: store(dir), base, diverge, heldTip, landedTip, targetTip };
}

// --- C3a: every subject landed by the same session -> cancelled ----------------------------------

test('C3a: a held job whose subjects all landed under another id is retired as superseded', () => {
  const world = incidentWorld();
  seedHeld(world.root, { id: 'held-1', branch: 'held', tip: world.heldTip, hold: { reason: 'gate_failed' } });
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['held-1'], JSON.stringify(result));
  assert.deepStrictEqual(result.superseded.map((hit) => hit.id), ['held-1']);
  assert.strictEqual(result.superseded[0].supersededBy, 'landed-1');
  assert.strictEqual(result.superseded[0].detectedBy, 'title-match');
  assert.deepStrictEqual(result.superseded[0].titles.slice().sort(), ['feat: alpha', 'fix: beta']);

  const job = queue.readJob(world.root, 'held-1');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.kind, 'superseded');
  assert.strictEqual(job.retiredBy.jobId, 'landed-1');
  assert.strictEqual(job.retiredBy.actor, 'superseded-held-sweep');
  assert.strictEqual(job.retiredBy.priorState, 'queued');
  assert.match(job.timestamps.canceled, /^\d{4}-\d{2}-\d{2}T/);
  // The destination pointer travels in the SAME write (provenance.js's record shape).
  assert.strictEqual(job.landedAs.detectedBy, 'title-match');
  assert.strictEqual(job.landedAs.jobId, 'landed-1');
  assert.strictEqual(job.landedAs.commit, world.heldTip);

  assert.ok(!queue.readQueue(world.root).order.includes('held-1'), 'the retired job left the queue');

  const rows = metricRows(world.root).filter((row) => row.event === 'held_job_superseded');
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(world.root)));
  assert.strictEqual(rows[0].jobId, 'held-1');
  assert.strictEqual(rows[0].supersededBy, 'landed-1');
  assert.strictEqual(rows[0].detectedBy, 'title-match');
  assert.strictEqual(rows[0].holdReason, 'gate_failed', 'the reason the job was held is recorded');
  assert.deepStrictEqual(rows[0].titles.slice().sort(), ['feat: alpha', 'fix: beta']);
});

test('C3a: the sweep is idempotent — a second pass finds nothing to retire', () => {
  const world = incidentWorld();
  seedHeld(world.root, { id: 'held-1', branch: 'held', tip: world.heldTip, hold: { reason: 'gate_failed' } });
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  assert.deepStrictEqual(sweep(world.root, world.repo, world.targetTip).retired, ['held-1']);
  const second = sweep(world.root, world.repo, world.targetTip);
  assert.deepStrictEqual(second.retired, [], 'a retired job is `canceled` and is not scanned again');
  assert.strictEqual(metricRows(world.root).filter((row) => row.event === 'held_job_superseded').length, 1);
});

// --- C3b: a different session -> NOT cancelled ---------------------------------------------------

test('C3b: a landed job from a different session does not supersede the held job', () => {
  const world = incidentWorld();
  seedHeld(world.root, { id: 'held-1', branch: 'held', tip: world.heldTip, hold: { reason: 'gate_failed' } });
  // Same subjects, same ancestry — but somebody else's session, so it is not this submitter's retry.
  seedLanded(world.root, { id: 'landed-other', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip, session: 'sess-somebody-else' });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.superseded, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'held-1', reason: 'not-superseded' }]);
  const job = queue.readJob(world.root, 'held-1');
  assert.strictEqual(job.state, 'queued', 'the job stays exactly where it was');
  assert.ok(queue.readQueue(world.root).order.includes('held-1'));
  assert.strictEqual(metricRows(world.root).filter((row) => row.event === 'held_job_superseded').length, 0);
});

// --- C3c: only one of the two subjects landed -> NOT cancelled -----------------------------------

test('C3c: a partial subject match does not supersede the held job', () => {
  // A world of its own: main carries a landed branch with ONLY `feat: alpha`. The held branch has both
  // `feat: alpha` and `fix: beta`, so exactly one of its two subjects is on the target — the case the
  // "EVERY subject" rule exists for. (Built from scratch, not from `incidentWorld()`: that world's
  // merge already puts BOTH subjects on main, so no branch off it can be partial.)
  const dir = mkTmp('landing-superseded-partial-');
  const repo = initRepo(path.join(dir, 'repo'));
  const base = gitIn(repo, ['rev-parse', 'main']).trim();

  gitIn(repo, ['checkout', '-q', '-b', 'held']);
  commit(repo, 'a.txt', 'A-content\n', 'feat: alpha');
  commit(repo, 'b.txt', 'B-content\n', 'fix: beta');
  const heldTip = gitIn(repo, ['rev-parse', 'held']).trim();

  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['checkout', '-q', '-b', 'partial']);
  commit(repo, 'a.txt', 'A-partial\n', 'feat: alpha');
  const partialTip = gitIn(repo, ['rev-parse', 'partial']).trim();
  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['merge', '-q', '--no-ff', '-m', 'merge partial', 'partial']);
  const targetTip = gitIn(repo, ['rev-parse', 'main']).trim();

  const root = store(dir);
  seedHeld(root, { id: 'held-1', branch: 'held', tip: heldTip, hold: { reason: 'gate_failed' } });
  seedLanded(root, { id: 'landed-partial', branch: 'partial', tip: partialTip, base, train: targetTip });

  const result = supersededHeld.sweepSupersededHeld({ root, cwd: repo, target: 'main', targetTip });

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'held-1', reason: 'not-superseded' }]);
  assert.strictEqual(queue.readJob(root, 'held-1').state, 'queued');
});

// --- C3d: the content arm ------------------------------------------------------------------------

test('C3d: identical blobs on every changed path supersede the held job (content-contained)', () => {
  const dir = mkTmp('landing-superseded-content-');
  const repo = initRepo(path.join(dir, 'repo'));

  gitIn(repo, ['checkout', '-q', '-b', 'held']);
  commit(repo, 'a.txt', 'same-content\n', 'feat: gamma');
  const heldTip = gitIn(repo, ['rev-parse', 'held']).trim();

  // main independently reaches the SAME blob for a.txt, with no matching landed job at all.
  gitIn(repo, ['checkout', '-q', 'main']);
  const targetTip = commit(repo, 'a.txt', 'same-content\n', 'feat: gamma-by-other');

  const root = store(dir);
  seedHeld(root, { id: 'held-content', branch: 'held', tip: heldTip, hold: { reason: 'gate_failed' } });

  const result = supersededHeld.sweepSupersededHeld({ root, cwd: repo, target: 'main', targetTip });

  assert.deepStrictEqual(result.retired, ['held-content'], JSON.stringify(result));
  assert.strictEqual(result.superseded[0].detectedBy, 'content-contained');
  assert.strictEqual(result.superseded[0].supersededBy, null);

  const job = queue.readJob(root, 'held-content');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.kind, 'superseded');
  assert.strictEqual(job.retiredBy.jobId, null, 'no landed job contributed — the arm is content, not title');
  assert.strictEqual(job.landedAs.detectedBy, 'content-contained');
  assert.strictEqual(job.landedAs.commit, heldTip);

  const rows = metricRows(root).filter((row) => row.event === 'held_job_superseded');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].detectedBy, 'content-contained');
  assert.strictEqual(rows[0].supersededBy, null);
});

// --- A PARKED job (no `job.hold`) is a candidate too ----------------------------------------
//
// Two jobs were conflict-held, then parked (`state: parked_conflict`) — which DELETES `job.hold`, moving it
// into `holdHistory[]`. The old `Boolean(job.hold)` filter therefore never scanned a parked job: never
// retired when superseded, never re-driven (`parked-redrive.js`). Both cases now run.

test('C3a-parked: a parked_conflict job whose subjects landed under another id is retired as superseded', () => {
  const world = incidentWorld();
  seedParked(world.root, { id: 'parked-1', branch: 'held', tip: world.heldTip, base: world.diverge });
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['parked-1'], JSON.stringify(result));
  assert.strictEqual(result.superseded[0].supersededBy, 'landed-1');
  assert.strictEqual(result.superseded[0].detectedBy, 'title-match');

  const job = queue.readJob(world.root, 'parked-1');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.kind, 'superseded');
  assert.strictEqual(job.retiredBy.jobId, 'landed-1');
  // The prior state is the RECORD's own — a parked job reports `parked_conflict`, not `queued`.
  assert.strictEqual(job.retiredBy.priorState, 'parked_conflict');
  assert.strictEqual(job.landedAs.detectedBy, 'title-match');
  assert.strictEqual(job.landedAs.commit, world.heldTip);

  const rows = metricRows(world.root).filter((row) => row.event === 'held_job_superseded');
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(world.root)));
  // The reason the hold carried survives in `holdHistory[]`, and the row reports it.
  assert.strictEqual(rows[0].holdReason, 'conflict');
});

test('C3a-parked: a parked job NOT superseded is left exactly where it is', () => {
  const world = incidentWorld();
  seedParked(world.root, { id: 'parked-1', branch: 'held', tip: world.heldTip, base: world.diverge });
  // Same subjects, but a different session — not this job's resubmission.
  seedLanded(world.root, { id: 'landed-other', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip, session: 'sess-somebody-else' });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'parked-1', reason: 'not-superseded' }]);
  assert.strictEqual(queue.readJob(world.root, 'parked-1').state, 'parked_conflict');
});

// --- a job without a hold is never touched -------------------------------------------------------

test('a held-state job with no `hold` is never a candidate', () => {
  const world = incidentWorld();
  // Same branch/tip/subjects as the superseded case — but no hold, so it is not this sweep's business.
  queue.enqueue(world.root, jobRecord(world.root, { id: 'plain-1', branch: 'held', tip: world.heldTip }));
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.superseded, []);
  assert.deepStrictEqual(result.skipped, [], 'a job with no hold is not even scanned');
  const job = queue.readJob(world.root, 'plain-1');
  assert.strictEqual(job.state, 'queued');
  assert.ok(queue.readQueue(world.root).order.includes('plain-1'));
});

// --- evidence that could not be read is never a settlement ---------------------------------------

test('an unreadable tip is reported as skipped and NEVER settled', () => {
  const world = incidentWorld();
  seedHeld(world.root, { id: 'held-bad-tip', branch: 'held', tip: 'f'.repeat(40), hold: { reason: 'gate_failed' } });
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'held-bad-tip', reason: 'unreadable' }]);
  assert.strictEqual(queue.readJob(world.root, 'held-bad-tip').state, 'queued');
});

test('a tip already contained in the target is left to contained-settle (skipped as contained)', () => {
  const world = incidentWorld();
  // The target itself is a tip the target contains (ancestor of itself) → zero commits in the range.
  seedHeld(world.root, { id: 'held-contained', branch: 'main', tip: world.targetTip, hold: { reason: 'gate_failed' } });

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'held-contained', reason: 'contained' }]);
  assert.strictEqual(queue.readJob(world.root, 'held-contained').state, 'queued');
});

test('an unreadable policy or unresolved target tip retires nothing (advisory contract)', () => {
  const world = incidentWorld();
  seedHeld(world.root, { id: 'held-1', branch: 'held', tip: world.heldTip, hold: { reason: 'gate_failed' } });
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  const result = supersededHeld.sweepSupersededHeld({ root: world.root, cwd: world.repo, target: 'main', targetTip: null });

  assert.deepStrictEqual(result.retired, []);
  assert.strictEqual(queue.readJob(world.root, 'held-1').state, 'queued');
});

// --- regression ------------------------------------------------------------------
//
// The sweep used to slice the WHOLE job list to `limit` before filtering, but `queue.listJobs` returns
// every job ever submitted (thousands in production), id-sorted oldest-first. A held job past row 200 —
// and the landed superseders the title arm needs — were therefore invisible. The cap now bounds the HELD
// candidates only; the title arm still reads the whole list.

test('a held job sorted past row `limit` is still found and retired (the cap counts held candidates, not rows)', () => {
  const world = incidentWorld();
  // 250 landed jobs of an UNRELATED session whose ids sort BEFORE the held job and its superseder, so
  // the held job sits at row 250 of the list `queue.listJobs` hands the sweep. Their tip is the target
  // itself (an ancestor of main); the session differs, so the title arm never reads git for them.
  for (let i = 0; i < 250; i += 1) {
    const id = `filler-${String(i).padStart(3, '0')}`;
    const filler = jobRecord(world.root, { id, branch: `filler-${i}`, tip: world.targetTip, session: 'sess-unrelated' });
    queue.writeJob(world.root, { ...filler, state: 'landed', timestamps: { queued: QUEUED_AT, landed: LANDED_AT } });
  }
  seedHeld(world.root, { id: 'held-1', branch: 'held', tip: world.heldTip, hold: { reason: 'gate_failed' } });
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  const all = queue.listJobs(world.root);
  const heldIndex = all.findIndex((job) => job.id === 'held-1');
  assert.strictEqual(all.length, 252, 'the store carries every job ever submitted');
  assert.ok(heldIndex >= 200, `the held job sorts at row ${heldIndex}, past the default limit of 200`);

  const result = sweep(world.root, world.repo, world.targetTip);

  assert.deepStrictEqual(result.retired, ['held-1'], JSON.stringify(result));
  assert.strictEqual(result.scanned, 1, 'one held candidate was scanned; the 251 other rows were not counted');
  const job = queue.readJob(world.root, 'held-1');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.jobId, 'landed-1');
  assert.strictEqual(job.landedAs.detectedBy, 'title-match');
});

test('`limit` caps the held candidates scanned, and the next pass converges the remainder', () => {
  const world = incidentWorld();
  // Three held jobs, all superseded by the one same-session landed job.
  for (const id of ['held-a', 'held-b', 'held-c']) {
    seedHeld(world.root, { id, branch: 'held', tip: world.heldTip, hold: { reason: 'gate_failed' } });
  }
  seedLanded(world.root, { id: 'landed-1', branch: 'landed', tip: world.landedTip, base: world.diverge, train: world.targetTip });

  const capped = supersededHeld.sweepSupersededHeld({ root: world.root, cwd: world.repo, target: 'main', targetTip: world.targetTip, limit: 2 });

  assert.strictEqual(capped.scanned, 2, 'exactly `limit` held candidates are scanned');
  assert.deepStrictEqual(capped.retired, ['held-a', 'held-b']);
  assert.strictEqual(queue.readJob(world.root, 'held-a').state, 'canceled');
  assert.strictEqual(queue.readJob(world.root, 'held-b').state, 'canceled');
  assert.strictEqual(queue.readJob(world.root, 'held-c').state, 'queued', 'the third held job waits for the next pass');
  assert.ok(queue.readQueue(world.root).order.includes('held-c'));

  const rest = sweep(world.root, world.repo, world.targetTip);
  assert.deepStrictEqual(rest.retired, ['held-c'], 'the default limit converges the remainder on the next pass');
  assert.strictEqual(queue.readJob(world.root, 'held-c').state, 'canceled');
});

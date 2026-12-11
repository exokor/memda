'use strict';
// Incident (revert job 01m0000000000000000): a conflict-held AUTOMATIC revert with no
// submitter session sat held (`hold.reason: 'conflict'`, `hold.escalate.why: 'submitter_absent'`)
// escalated to an owner who was away, and main stayed red until a red-fixer cancelled it by hand.
// `lib/landing/held-revert-fallback.js` falls back to the other never-block remedy once the hold is older
// than `LAND_REVERT_CONFLICT_FALLBACK_MS`: quarantine the culprit's red tests (through
// `auto-quarantine.js#execute`), write a `fix_forward` request, and retire the revert — and NEVER retires
// the revert unless the quarantine actually went out.
//
// These cases run against a REAL scratch git repository under os.tmpdir() (never this repository) plus a
// scratch landing root, exactly like `tests/landing-superseded-held.test.js`. Git is driven through
// `lib/landing/git.js#runGitRaw` (its `childEnv` scrubs the GIT_* names), so there is no direct
// `spawn*('git', …)` here and the file stays in the unit tier (`tools/classify-test-tier.js`).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { runGitRaw } = require('../lib/landing/git');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const heldRevertFallback = require('../lib/landing/held-revert-fallback');
// The RUNNER's advisory pass, where the sweep is actually wired in (`sweepBlockedContained`). Its
// `configure` seam is process-global, so the wiring case sets it and no other case reads it.
const reconcile = require('../lib/landing/batch-reconcile');

// --- scratch fixtures ---------------------------------------------------------------------------

const dirs = [];
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// The fallback bound for the WHOLE file, set in `before`/`after` (never a write at module scope).
// It is the module's own default, and every case below ages its hold against THIS number — 20 min fires,
// 1 min does not — so the fixtures never ride an inherited environment. The `=0` case overrides it
// locally through `withFallbackMs`.
let savedFallbackKnob = null;
test.before(() => {
  savedFallbackKnob = Object.prototype.hasOwnProperty.call(process.env, heldRevertFallback.FALLBACK_ENV)
    ? process.env[heldRevertFallback.FALLBACK_ENV]
    : null;
  process.env[heldRevertFallback.FALLBACK_ENV] = String(heldRevertFallback.DEFAULT_FALLBACK_MS);
});
test.after(() => {
  if (savedFallbackKnob === null) delete process.env[heldRevertFallback.FALLBACK_ENV];
  else process.env[heldRevertFallback.FALLBACK_ENV] = savedFallbackKnob;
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
  gitIn(dir, ['config', 'user.name', 'Held Revert Fallback Test']);
  gitIn(dir, ['config', 'user.email', 'held-revert-fallback-test@example.com']);
  // The landing policy `batch-reconcile.js#sweepBlockedContained` resolves is the target branch's
  // COMMITTED `.ctm.json` (`config.js#loadTargetLandingConfig`), so the scratch repo carries one on
  // `main`. `target: 'main'` must agree with the working-tree loader's own answer — a disagreement is a
  // `config_target_mismatch` refusal, not a guess — and `mode: 'serial'` is the only mode there is.
  write(dir, '.ctm.json', `${JSON.stringify({ landing: { target: 'main', mode: 'serial', gates: [] } }, null, 2)}\n`);
  commit(dir, 'count.txt', 'base\n', 'chore: base');
  return dir;
}

// A landing root under the same scratch dir.
function store(dir) {
  const root = path.join(dir, 'landing');
  state.ensureDirs(root);
  return root;
}

// A world: the scratch repo (with `main`) plus its landing root. `tip` is the target head the quarantine
// commits are built on.
function world() {
  const dir = mkTmp('landing-held-revert-');
  const repo = initRepo(path.join(dir, 'repo'));
  const tip = gitIn(repo, ['rev-parse', 'main']).trim();
  return { dir, repo, root: store(dir), tip };
}

// The verifier identities of the incident (one `test` file, one `phase`) — the `key` is the
// repo-root-relative file, so the row lands in the repository-root ledger.
const IDENTITIES = Object.freeze([
  {
    kind: 'test', phase: 'test-substrate', key: 'tests-integration/test-impact-graph.test.js', project: null, detail: [], reason: 'terminal attempt failed', loadAttributed: false,
  },
  {
    kind: 'phase', phase: 'test-substrate', key: 'test-substrate', project: null, detail: [], reason: null, loadAttributed: false,
  },
]);

const MINUTE_MS = 60 * 1000;

// A `kind: 'revert'` record shaped like the incident's (`auto-revert.js#buildRevertRecord`): held on a
// merge conflict with NO submitter session, aged `holdAgeMs` ago. `session`/`identities`/`holdReason` are
// overridable so the untouched cases can be built from the same record.
function revertRecord(root, tip, {
  id = 'revert-1', holdAgeMs = 20 * MINUTE_MS, session = null, identities = IDENTITIES, holdReason = 'conflict', now = Date.now(),
} = {}) {
  const holdSince = new Date(now - holdAgeMs).toISOString();
  return {
    contract: state.CONTRACT,
    id,
    repo: root,
    branch: 'land-revert/culprit-1',
    tip,
    title: 'Revert "feat: something" (auto, land-first)',
    titleExplicit: true,
    submittedBy: { session, pid: process.pid, cwd: '/' },
    state: 'queued',
    reason: null,
    priority: 'urgent',
    priorityHistory: [{ from: 'normal', to: 'urgent', reason: 'auto_revert', via: 'auto_revert', at: holdSince, by: 'land-first-verifier' }],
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
    timestamps: { queued: holdSince },
    gateLog: null,
    kind: 'revert',
    revertOf: { jobId: 'culprit-1', commit: tip, identities, verifierTip: tip },
    hold: {
      reason: holdReason,
      attention_id: null,
      since: holdSince,
      firstSince: holdSince,
      by: 'singleton',
      paths: ['tests-integration/conflicted-fixture.test.js'],
      base: tip,
      targetRef: 'refs/heads/main',
      failing: [],
      log: null,
      escalate: { why: 'submitter_absent', at: holdSince },
    },
    conflictSince: { at: holdSince, tip },
  };
}

function seedRevert(root, tip, opts) {
  const record = revertRecord(root, tip, opts);
  queue.enqueue(root, record);
  return record;
}

function jobsOf(root) {
  return queue.listJobs(root);
}

function quarantineJobs(root) {
  return jobsOf(root).filter((job) => job.kind === 'quarantine');
}

function fixRequestFiles(root) {
  const dir = path.join(root, 'fix-requests');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
}

function readFixRequest(root, name) {
  return JSON.parse(fs.readFileSync(path.join(root, 'fix-requests', name), 'utf8'));
}

function metricRows(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) out.push(JSON.parse(line));
  }
  return out;
}

function sweep(root, repo, tip, extra) {
  return heldRevertFallback.sweepHeldReverts({ root, cwd: repo, target: 'main', targetTip: tip, ...(extra || {}) });
}

// The knob is read per call from the environment; save/restore around the call (never at module
// top level).
async function withFallbackMs(value, fn) {
  const saved = process.env[heldRevertFallback.FALLBACK_ENV];
  if (value === undefined) delete process.env[heldRevertFallback.FALLBACK_ENV];
  else process.env[heldRevertFallback.FALLBACK_ENV] = String(value);
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[heldRevertFallback.FALLBACK_ENV];
    else process.env[heldRevertFallback.FALLBACK_ENV] = saved;
  }
}

// --- 1. the incident: an aged, session-less conflict-held revert falls back ----------------------

test('an aged, session-less conflict-held revert is quarantined, fix-forwarded and retired', async () => {
  const w = world();
  seedRevert(w.root, w.tip);

  const result = await sweep(w.root, w.repo, w.tip);

  assert.deepStrictEqual(result.fellBack.map((row) => row.id), ['revert-1'], JSON.stringify(result));
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.scanned, 1);
  assert.strictEqual(result.fellBack[0].culpritJobId, 'culprit-1');

  // (a) ONE quarantine job, carrying the test identity's whole-file row in the repository-root ledger.
  const qjobs = quarantineJobs(w.root);
  assert.strictEqual(qjobs.length, 1, JSON.stringify(jobsOf(w.root).map((job) => job.kind)));
  const q = qjobs[0];
  assert.strictEqual(q.quarantineOf.ledger, 'tests/quarantine.json');
  assert.strictEqual(q.quarantineOf.entries.length, 1, JSON.stringify(q.quarantineOf.entries));
  assert.strictEqual(q.quarantineOf.entries[0].file, 'tests-integration/test-impact-graph.test.js');
  assert.strictEqual(q.quarantineOf.entries[0].test, '(file)');
  assert.strictEqual(q.quarantineOf.entries[0].owner, 'land-verifier');
  // The commit is the isolated change of exactly that one ledger on top of the target tip.
  const changed = gitIn(w.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', q.tip]).split('\n').filter(Boolean);
  assert.deepStrictEqual(changed, ['tests/quarantine.json']);
  assert.strictEqual(gitIn(w.repo, ['rev-parse', `${q.tip}^`]).trim(), w.tip);
  const ledger = JSON.parse(gitIn(w.repo, ['show', `${q.tip}:tests/quarantine.json`]));
  assert.strictEqual(ledger.entries.length, 1);
  assert.strictEqual(ledger.entries[0].file, 'tests-integration/test-impact-graph.test.js');
  assert.deepStrictEqual(result.fellBack[0].quarantineJobs, [q.id]);

  // (b) ONE fix_forward request naming the culprit job.
  const files = fixRequestFiles(w.root);
  assert.strictEqual(files.length, 1, JSON.stringify(files));
  const request = readFixRequest(w.root, files[0]);
  assert.strictEqual(request.kind, 'fix_forward');
  assert.strictEqual(request.culpritJobId, 'culprit-1');
  assert.strictEqual(result.fellBack[0].fixRequestId, request.id);
  assert.deepStrictEqual(request.units.map((unit) => unit.file), ['tests-integration/test-impact-graph.test.js']);

  // (c) the revert is retired through the queue's own terminal writer.
  const job = queue.readJob(w.root, 'revert-1');
  assert.strictEqual(job.state, 'canceled');
  assert.strictEqual(job.retiredBy.kind, 'revert_conflict_fallback');
  assert.strictEqual(job.retiredBy.actor, 'held-revert-fallback');
  assert.strictEqual(job.retiredBy.priorState, 'queued');
  assert.deepStrictEqual(job.retiredBy.quarantineJobs, [q.id]);
  assert.strictEqual(job.retiredBy.fixRequestId, request.id);
  assert.match(job.timestamps.canceled, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(!queue.readQueue(w.root).order.includes('revert-1'), 'the retired revert left the queue');

  // the non-test identity is reported, never quarantined.
  assert.deepStrictEqual(result.fellBack[0].nonTestIdentities, [{ kind: 'phase', key: 'test-substrate' }]);

  // the metrics row
  const rows = metricRows(w.root).filter((row) => row.event === 'held_revert_fallback');
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(w.root)));
  assert.strictEqual(rows[0].jobId, 'revert-1');
  assert.deepStrictEqual(rows[0].quarantineJobs, [q.id]);
  assert.strictEqual(rows[0].fixRequestId, request.id);
});

// --- 2. untouched cases: younger than the bound, a submitter session, the knob off ----------------

test('a conflict hold younger than the bound is left exactly where it is', async () => {
  const w = world();
  seedRevert(w.root, w.tip, { holdAgeMs: 1 * MINUTE_MS });

  const result = await sweep(w.root, w.repo, w.tip);

  assert.deepStrictEqual(result.fellBack, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'revert-1', reason: 'within-bound' }]);
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued');
  assert.strictEqual(quarantineJobs(w.root).length, 0);
  assert.strictEqual(fixRequestFiles(w.root).length, 0);
});

test('a conflict-held revert WITH a submitter session is not the fallback’s to take', async () => {
  const w = world();
  seedRevert(w.root, w.tip, { session: 'sess-somebody' });

  const result = await sweep(w.root, w.repo, w.tip);

  assert.deepStrictEqual(result.fellBack, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'revert-1', reason: 'submitter_session' }]);
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued');
  assert.strictEqual(quarantineJobs(w.root).length, 0);
});

test('LAND_REVERT_CONFLICT_FALLBACK_MS=0 turns the fallback OFF', async () => {
  const w = world();
  seedRevert(w.root, w.tip);

  const result = await withFallbackMs(0, () => sweep(w.root, w.repo, w.tip));

  assert.deepStrictEqual(result.fellBack, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'revert-1', reason: 'fallback-off' }]);
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued');
  assert.strictEqual(quarantineJobs(w.root).length, 0);
});

test('a non-conflict hold (e.g. gate_failed) is never a candidate', async () => {
  const w = world();
  seedRevert(w.root, w.tip, { holdReason: 'gate_failed' });

  const result = await sweep(w.root, w.repo, w.tip);

  assert.deepStrictEqual(result.fellBack, []);
  assert.deepStrictEqual(result.skipped, [], 'a non-conflict hold is not even scanned');
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued');
});

// --- 3. the safety rule: no quarantine, no cancel -------------------------------------------------

test('no test identities → the revert is LEFT HELD and reported in `skipped`', async () => {
  const w = world();
  seedRevert(w.root, w.tip, { identities: [{ kind: 'phase', phase: 'test-substrate', key: 'test-substrate' }] });

  const result = await sweep(w.root, w.repo, w.tip);

  assert.deepStrictEqual(result.fellBack, []);
  assert.strictEqual(result.skipped.length, 1);
  assert.strictEqual(result.skipped[0].reason, 'no_test_identities');
  const job = queue.readJob(w.root, 'revert-1');
  assert.strictEqual(job.state, 'queued', 'the revert is NEVER cancelled without a quarantine');
  assert.ok(job.hold && job.hold.reason === 'conflict');
  assert.strictEqual(fixRequestFiles(w.root).length, 0);
});

test('a quarantine build failure leaves the revert held (injected executor)', async () => {
  const w = world();
  seedRevert(w.root, w.tip);

  const result = await sweep(w.root, w.repo, w.tip, {
    deps: { quarantine: async () => ({ skipped: 'invalid_ledger', refusals: [{ ledger: 'tests/quarantine.json', skipped: 'invalid_ledger' }] }) },
  });

  assert.deepStrictEqual(result.fellBack, []);
  assert.strictEqual(result.skipped.length, 1);
  assert.strictEqual(result.skipped[0].reason, 'quarantine_failed');
  assert.strictEqual(result.skipped[0].detail, 'invalid_ledger');
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued');
  assert.strictEqual(fixRequestFiles(w.root).length, 0);
});

test('a quarantine executor that THROWS never escapes the sweep and leaves the revert held', async () => {
  const w = world();
  seedRevert(w.root, w.tip);

  const result = await sweep(w.root, w.repo, w.tip, {
    deps: { quarantine: async () => { throw new Error('boom'); } },
  });

  assert.deepStrictEqual(result.fellBack, []);
  assert.strictEqual(result.skipped.length, 1);
  assert.strictEqual(result.skipped[0].reason, 'quarantine_failed');
  assert.strictEqual(result.skipped[0].detail, 'boom');
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued');
});

// --- 4. idempotency ------------------------------------------------------------------------------

test('a second sweep enqueues no duplicate quarantine job and writes no second fix request', async () => {
  const w = world();
  seedRevert(w.root, w.tip);

  const first = await sweep(w.root, w.repo, w.tip);
  assert.deepStrictEqual(first.fellBack.map((row) => row.id), ['revert-1']);

  const second = await sweep(w.root, w.repo, w.tip);
  // The first sweep retired the revert, so the second pass does not even scan it.
  assert.deepStrictEqual(second.fellBack, []);
  assert.strictEqual(second.scanned, 0);
  assert.strictEqual(quarantineJobs(w.root).length, 1);
  assert.strictEqual(fixRequestFiles(w.root).length, 1);
});

test('an un-retired fallback (retirement no-op) is idempotent on a second pass', async () => {
  const w = world();
  seedRevert(w.root, w.tip);
  // Simulate a retirement write that failed: the job stays non-terminal, so both passes scan it.
  const noopFinish = () => null;

  const first = await sweep(w.root, w.repo, w.tip, { deps: { finishJob: noopFinish } });
  const second = await sweep(w.root, w.repo, w.tip, { deps: { finishJob: noopFinish } });

  assert.deepStrictEqual(first.fellBack.map((row) => row.id), ['revert-1']);
  // The quarantine ref and the fix-request id are content addressed: the second pass adds neither.
  assert.strictEqual(quarantineJobs(w.root).length, 1, 'no duplicate quarantine job');
  assert.strictEqual(fixRequestFiles(w.root).length, 1, 'no second fix request');
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued', 'the retirement was a no-op, so the job is still held');
  assert.ok(second.fellBack.length === 1 || second.skipped.some((row) => row.id === 'revert-1'), JSON.stringify(second));
});

// --- 5. bounded + advisory ------------------------------------------------------------------------

test('`limit` bounds the candidates scanned', async () => {
  const w = world();
  for (const id of ['revert-a', 'revert-b', 'revert-c']) seedRevert(w.root, w.tip, { id });

  const result = await sweep(w.root, w.repo, w.tip, { limit: 2 });

  assert.strictEqual(result.scanned, 2);
  assert.deepStrictEqual(result.fellBack.map((row) => row.id), ['revert-a', 'revert-b']);
  assert.strictEqual(queue.readJob(w.root, 'revert-c').state, 'queued');
});

test('an unresolved target tip settles nothing (advisory contract)', async () => {
  const w = world();
  seedRevert(w.root, w.tip);

  const result = await heldRevertFallback.sweepHeldReverts({ root: w.root, cwd: w.repo, target: 'main', targetTip: null });

  assert.deepStrictEqual(result.fellBack, []);
  assert.deepStrictEqual(result.skipped, [{ id: 'revert-1', reason: 'no_target_tip' }]);
  assert.strictEqual(queue.readJob(w.root, 'revert-1').state, 'queued');
});

// --- 6. the integration wiring: `batch-reconcile.js#sweepBlockedContained` -------------------------
//
// This is only worth anything if the RUNNER reaches it. `sweepBlockedContained` resolves the target
// policy from the runner's own workdir and hands the sweep `{root, cwd, target, targetTip}`, exactly as
// it does for the supersession and re-drive sweeps beside it — so this case drives that entry point
// (through its own `configure` seam) on the incident fixture and asserts both halves: the revert is
// genuinely retired through it, and the pass REPORTS the fallback on its result and on the run line.

test('the runner\'s advisory pass reaches the fallback and reports it', async () => {
  const w = world();
  seedRevert(w.root, w.tip);

  const lines = [];
  reconcile.configure({
    progress: (line) => lines.push(line),
    branchRef: (target) => `refs/heads/${target}`,
    submitterWorkdir: () => w.repo,
  });

  // `await`ed on purpose: the pass is advisory but its RESULT is the contract (and an async
  // `sweepBlockedContained` — the fix for the sync/async mismatch this case exists to catch — must keep
  // working here). Awaiting a plain object is a no-op, so the case reads identically either way.
  const result = await reconcile.sweepBlockedContained({ root: w.root, cwd: w.repo });

  // The effect: the pass cancels the revert through the queue's own terminal writer, and the quarantine
  // job it enqueued is the only one — the earlier sweeps on the same pass leave a `revert` alone.
  // The pass is awaited, so the retirement is already on disk — no wait needed.
  const job = queue.readJob(w.root, 'revert-1');
  assert.strictEqual(job.state, 'canceled', 'the advisory pass retires the held revert');
  assert.strictEqual(job.retiredBy.kind, 'revert_conflict_fallback');
  assert.strictEqual(job.retiredBy.actor, 'held-revert-fallback');
  assert.strictEqual(quarantineJobs(w.root).length, 1, 'the one quarantine job the fallback enqueued');

  // The report: the pass hands the sweep's own result back under `heldRevertFallback`, and says so on the
  // run line. A sweep the pass SILENTLY dropped would leave main red with nothing on the run line at all.
  const report = result.heldRevertFallback;
  assert.ok(Array.isArray(report && report.fellBack),
    `the advisory pass must report the fallback under \`heldRevertFallback\` — got ${JSON.stringify(report)} with progress ${JSON.stringify(lines)}`);
  assert.strictEqual(report.fellBack.length, 1);
  assert.strictEqual(report.fellBack[0].id, 'revert-1');
  assert.ok(lines.some((line) => /conflict-held revert/.test(line)),
    `a progress line must mention the fallback — got ${JSON.stringify(lines)}`);
});

// --- 7. the incident: HOLD a later submission while its auto-revert is un-relanded ------
//
// A job (branch `fix-completeness`) landed, its land-first verifier
// failed it, and the queue auto-reverted it (revert job, landed commit). The
// SAME branch then submitted a later job, whose tip still descends from the reverted commits:
// because they were already merged, git kept the revert in place while the new work landed, and every
// worker launch threw "relatedSitesEnabled is not a function" until the revert was itself re-landed
// (the reverted era). The rule (`lib/landing/revert-pending-admission.js`) HOLDS that later submission
// (`hold.reason: 'revert_pending'`) and releases it automatically (`how: 'relanded'`) the moment main
// re-lands the culprit. These cases build the incident in a REAL scratch repository (as the file above
// does) and drive the rule, the refuser and the release sweep.

const revertPending = require('../lib/landing/revert-pending-admission');
const queueHolds = require('../lib/landing/queue-holds');
// The SECOND admission
// screen (the quarantine release fence) and the start cap's own reading, so the cases below can assert the
// refund and the cap against the real queue functions.
const quarantineAdmission = require('../lib/landing/quarantine-release-admission');
const maxUnchanged = require('../lib/landing/queue/parts/01-max-unchanged');

function tipOf(repo, ref) {
  return gitIn(repo, ['rev-parse', ref]).trim();
}

function landOnMain(repo, src) {
  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['merge', '-q', '--no-edit', src]);
  return tipOf(repo, 'main');
}

function revertOnMain(repo, commit) {
  gitIn(repo, ['checkout', '-q', 'main']);
  gitIn(repo, ['revert', '--no-edit', commit]);
  return tipOf(repo, 'main');
}

// The incident's scratch world: `feat` commits a culprit, main lands it and the auto-revert lands on top
// of main; `feat`'s tip keeps descending from the culprit (`feat` later picks up one more commit).
function incidentWorld() {
  const dir = mkTmp('landing-revert-pending-');
  const repo = initRepo(path.join(dir, 'repo'));
  gitIn(repo, ['checkout', '-q', '-b', 'feat']);
  const culpritCommit = commit(repo, 'lib/feature.js', 'export function relatedSitesEnabled() { return true; }\n', 'feat: culprit');
  landOnMain(repo, 'feat');
  const revertCommit = revertOnMain(repo, culpritCommit);
  const revertedTip = tipOf(repo, 'main');
  gitIn(repo, ['checkout', '-q', 'feat']);
  const tip = commit(repo, 'lib/caller.js', 'export const callsRelated = true;\n', 'feat: later submission');
  return { dir, repo, root: store(dir), culpritCommit, revertCommit, revertedTip, tip };
}

// The two LANDED records the rule walks: the culprit (the rule reads its `branch`/`tip`) and the
// auto-revert that names it (`revertOf.jobId`). `kind` on the culprit is irrelevant to the rule.
function landedPair({ repo, culpritCommit, revertCommit, culpritBranch = 'feat', culpritTip = culpritCommit }) {
  const at = new Date().toISOString();
  return [
    {
      contract: state.CONTRACT, id: 'culprit-1', repo, branch: culpritBranch, tip: culpritTip, state: 'landed', kind: 'fix', landedCommit: culpritCommit, timestamps: { landed: at },
    },
    {
      contract: state.CONTRACT, id: 'revert-1', repo, branch: 'land-revert/culprit-1', tip: revertCommit, state: 'landed', kind: 'revert', landedCommit: revertCommit, revertOf: { jobId: 'culprit-1', commit: culpritCommit }, timestamps: { landed: at },
    },
  ];
}

function memberOf(tip, branch = 'feat', id = 'later-1') {
  return { id, branch, tip, state: 'queued' };
}

// A QUEUED submission record for the scratch store: no hold (the refuser writes the one under test), the
// submitter's cwd pointing at the scratch repo (so the release sweep's `jobWorktree` can measure it) and
// the branch/tip the rule reads.
function queuedSubmission(root, repo, tip, { id = 'later-1', branch = 'feat', kind = null } = {}) {
  const record = revertRecord(root, tip, { id });
  const copy = { ...record, kind, branch, tip, state: 'queued', submittedBy: { session: null, pid: process.pid, cwd: repo } };
  delete copy.hold;
  delete copy.attention;
  return copy;
}

// Drive the refuser (the merge-first admission half) on a scratch root; returns the members it KEPT and
// the progress lines it wrote.
function refuseRevertPendingFor(root, workdir, members) {
  const lines = [];
  const kept = revertPending.refuseRevertPending({
    ctx: { root }, deps: { progress: (line) => lines.push(line) }, workdir, config: { target: 'main' }, members,
  });
  return { kept, lines };
}

test('the incident shape — a reverted branch\'s later submission is HELD `revert_pending`', () => {
  const w = incidentWorld();
  const jobs = landedPair(w);
  // Sanity: the rule itself measures the incident (the branch tip still descends from the culprit, main
  // still carries the revert) as "hold".
  const verdict = revertPending.revertPendingFor({ cwd: w.repo, target: 'main', job: memberOf(w.tip), jobs });
  assert.strictEqual(verdict.hold, true, JSON.stringify(verdict));
  assert.strictEqual(verdict.reason, 'revert_pending');
  assert.strictEqual(verdict.revertJobId, 'revert-1');
  assert.strictEqual(verdict.culpritJobId, 'culprit-1');
  assert.strictEqual(verdict.revertCommit, w.revertCommit);
  assert.strictEqual(verdict.culpritCommit, w.culpritCommit);
  // The incident's branch matched by NAME (the culprit is its own branch), so the remedy is the
  // revert-the-revert one — reverting the revert re-adds the reverted commits.
  assert.strictEqual(verdict.matchedBy, 'same_branch');

  // The refusal path: the job is HELD ALONE (the refuser returns no kept member), the hold names the
  // revert and its culprit on the RECORD, and the admission row carries the typed reason.
  for (const record of jobs) queue.writeJob(w.root, record);
  queue.enqueue(w.root, queuedSubmission(w.root, w.repo, w.tip));
  const { kept, lines } = refuseRevertPendingFor(w.root, w.repo, [memberOf(w.tip)]);
  assert.deepStrictEqual(kept, [], 'the reverted branch\'s later submission is refused, not kept');

  const job = queue.readJob(w.root, 'later-1');
  assert.strictEqual(job.hold.reason, 'revert_pending');
  assert.strictEqual(job.hold.by, 'revert_pending_admission');
  assert.strictEqual(job.hold.revertPending.revertJobId, 'revert-1');
  assert.strictEqual(job.hold.revertPending.culpritJobId, 'culprit-1');
  assert.strictEqual(job.hold.revertPending.revertCommit, w.revertCommit);
  assert.strictEqual(job.hold.revertPending.culpritCommit, w.culpritCommit);
  assert.strictEqual(job.hold.revertPending.matchedBy, 'same_branch', 'the match path is on the record');
  assert.strictEqual(job.hold.revertPending.targetTip, w.revertedTip);
  assert.strictEqual(job.state, 'queued', 'a held job keeps its place');
  assert.ok(lines.some((line) => /REFUSED before landing \(revert_pending\)/.test(line)), JSON.stringify(lines));

  // The admission row is the verdict `land stats` reads.
  const rows = metricRows(w.root).filter((row) => row.event === 'admission' && row.jobId === 'later-1');
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(w.root)));
  assert.strictEqual(rows[0].verdict, 'REFUSED');
  assert.strictEqual(rows[0].reason, 'revert_pending');

  // The attention sentence names the revert, the culprit and the fix (the hold's own text table).
  const text = queueHolds.holdText({ reason: 'revert_pending', id: 'later-1', branch: 'feat', pos: 1, target: 'main', revertPending: job.hold.revertPending });
  assert.match(text.detail, /main carries auto-revert revert-1/);
  assert.match(text.detail, /culprit-1/);
  assert.match(text.next_step, new RegExp(`git revert ${w.revertCommit}`));
});

test('a later tip that carries the re-land (the branch reverted the revert) is NOT held', () => {
  const dir = mkTmp('landing-revert-pending-reland-');
  const repo = initRepo(path.join(dir, 'repo'));
  const root = store(dir);
  gitIn(repo, ['checkout', '-q', '-b', 'feat']);
  const culpritCommit = commit(repo, 'lib/feature.js', 'export function relatedSitesEnabled() { return true; }\n', 'feat: culprit');
  landOnMain(repo, 'feat');
  const revertCommit = revertOnMain(repo, culpritCommit);
  // The fix the hold asks for: the branch picks up main's revert and reverts the revert.
  gitIn(repo, ['checkout', '-q', '-B', 'feat', 'main']);
  gitIn(repo, ['revert', '--no-edit', revertCommit]);
  const tip = commit(repo, 'lib/caller.js', 'export const callsRelated = true;\n', 'feat: later');
  const jobs = landedPair({ repo, culpritCommit, revertCommit });

  const verdict = revertPending.revertPendingFor({ cwd: repo, target: 'main', job: memberOf(tip), jobs });
  assert.strictEqual(verdict.hold, false, JSON.stringify(verdict));
  // The branch was rebuilt on main, so it already contains R: the candidate is skipped outright.
  assert.strictEqual(verdict.reason, 'no_candidate');

  // Through the refuser too: the member is KEPT (nothing is held).
  for (const record of jobs) queue.writeJob(root, record);
  queue.enqueue(root, queuedSubmission(root, repo, tip));
  const { kept } = refuseRevertPendingFor(root, repo, [memberOf(tip)]);
  assert.deepStrictEqual(kept.map((m) => m.id), ['later-1']);
  assert.strictEqual(queue.readJob(root, 'later-1').hold, undefined);
});

test('main re-lands the culprit → not held, and the standing hold is released `relanded`', () => {
  const w = incidentWorld();
  const jobs = landedPair(w);
  for (const record of jobs) queue.writeJob(w.root, record);
  queue.enqueue(w.root, queuedSubmission(w.root, w.repo, w.tip));
  // The hold the incident's admission wrote, measured against the tip main stood at when it was taken.
  queue.holdJob(w.root, 'later-1', {
    reason: 'revert_pending',
    by: 'revert_pending_admission',
    revertPending: {
      revertJobId: 'revert-1', culpritJobId: 'culprit-1', revertCommit: w.revertCommit, culpritCommit: w.culpritCommit, targetTip: w.revertedTip,
    },
  });
  assert.strictEqual(queue.readJob(w.root, 'later-1').hold.reason, 'revert_pending');

  // The sweep's cheap gate: while main stands where the hold was measured, nothing is re-measured.
  queue.setQueueOwnedSeams({ revertPendingFor: revertPending.revertPendingFor });
  try {
    assert.strictEqual(queue.releaseQueueOwnedHolds(w.root, w.revertedTip), 0);
    assert.strictEqual(queue.readJob(w.root, 'later-1').hold.reason, 'revert_pending', 'a hold measured at this tip stands');

    // Main re-lands the culprit (the second revert).
    gitIn(w.repo, ['checkout', '-q', 'main']);
    gitIn(w.repo, ['revert', '--no-edit', w.revertCommit]);
    const relandedTip = tipOf(w.repo, 'main');
    assert.notStrictEqual(relandedTip, w.revertedTip);

    // The rule no longer refuses (the merge result carries the re-land), so the sweep releases the hold.
    const verdict = revertPending.revertPendingFor({ cwd: w.repo, target: 'main', job: memberOf(w.tip), jobs: queue.listJobs(w.root) });
    assert.strictEqual(verdict.hold, false, JSON.stringify(verdict));

    queue.releaseQueueOwnedHolds(w.root, relandedTip);
    const after = queue.readJob(w.root, 'later-1');
    assert.strictEqual(after.hold, undefined, 'the hold is gone');
    assert.strictEqual(after.state, 'queued', 'released, not killed — it keeps its place');
    const history = after.holdHistory[after.holdHistory.length - 1];
    assert.strictEqual(history.how, 'relanded');
    assert.strictEqual(history.reason, 'revert_pending');
    const released = metricRows(w.root).filter((row) => row.reason === 'revert_pending_released');
    assert.strictEqual(released.length, 1, JSON.stringify(metricRows(w.root)));
    assert.strictEqual(released[0].how, 'relanded');
    assert.strictEqual(released[0].jobId, 'later-1');
  } finally {
    queue.setQueueOwnedSeams({ revertPendingFor: null });
  }
});

test('an unrelated branch (no shared history) is NOT held', () => {
  const w = incidentWorld();
  const jobs = landedPair(w);
  gitIn(w.repo, ['checkout', '-q', '--orphan', 'unrelated']);
  gitIn(w.repo, ['rm', '-rq', '--cached', '.']);
  const tip = commit(w.repo, 'lib/other.js', 'export const z = 3;\n', 'unrelated: root');

  const verdict = revertPending.revertPendingFor({ cwd: w.repo, target: 'main', job: memberOf(tip, 'unrelated', 'other-1'), jobs });
  assert.strictEqual(verdict.hold, false, JSON.stringify(verdict));
  assert.strictEqual(verdict.reason, 'no_candidate');

  for (const record of jobs) queue.writeJob(w.root, record);
  queue.enqueue(w.root, queuedSubmission(w.root, w.repo, tip, { id: 'other-1', branch: 'unrelated' }));
  const { kept } = refuseRevertPendingFor(w.root, w.repo, [memberOf(tip, 'unrelated', 'other-1')]);
  assert.deepStrictEqual(kept.map((m) => m.id), ['other-1']);
  assert.strictEqual(queue.readJob(w.root, 'other-1').hold, undefined);
});

test('a git error is a NON-ANSWER — the member is kept, never held (fail open)', () => {
  const w = incidentWorld();
  const jobs = landedPair(w);
  for (const record of jobs) queue.writeJob(w.root, record);
  queue.enqueue(w.root, queuedSubmission(w.root, w.repo, w.tip));
  const notARepo = mkTmp('landing-revert-pending-nogit-');

  // The rule itself reports the non-answer.
  const verdict = revertPending.revertPendingFor({ cwd: notARepo, target: 'main', job: memberOf(w.tip), jobs });
  assert.strictEqual(verdict.hold, false, JSON.stringify(verdict));
  assert.strictEqual(verdict.reason, 'git_error');

  // ...and the refuser keeps the member with ONE progress line saying why.
  const { kept, lines } = refuseRevertPendingFor(w.root, notARepo, [memberOf(w.tip)]);
  assert.deepStrictEqual(kept.map((m) => m.id), ['later-1']);
  assert.strictEqual(queue.readJob(w.root, 'later-1').hold, undefined);
  assert.strictEqual(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /revert-pending admission not measured/);
  assert.match(lines[0], /not refused/);
});

test('a branch that merged the culprit under another name (ancestor match) IS held', () => {
  const dir = mkTmp('landing-revert-pending-ancestor-');
  const repo = initRepo(path.join(dir, 'repo'));
  const root = store(dir);
  // The culprit landed from a DIFFERENT branch, so the candidate is matched by ancestry, not by name.
  gitIn(repo, ['checkout', '-q', '-b', 'other']);
  const culpritCommit = commit(repo, 'lib/feature.js', 'export function relatedSitesEnabled() { return true; }\n', 'other: culprit');
  landOnMain(repo, 'other');
  const revertCommit = revertOnMain(repo, culpritCommit);
  // `feat` is cut from `other` (the culprit's branch), NOT from main: the culprit is an ancestor of its
  // tip, the revert is not, and the change is still reverted in the merge result.
  gitIn(repo, ['checkout', '-q', '-b', 'feat', culpritCommit]);
  const tip = commit(repo, 'lib/caller.js', 'export const callsRelated = true;\n', 'feat: later');
  const jobs = landedPair({ repo, culpritCommit, revertCommit, culpritBranch: 'other' });

  const verdict = revertPending.revertPendingFor({ cwd: repo, target: 'main', job: memberOf(tip), jobs });
  assert.strictEqual(verdict.hold, true, JSON.stringify(verdict));
  assert.strictEqual(verdict.reason, 'revert_pending');
  assert.strictEqual(verdict.culpritJobId, 'culprit-1');
  // This branch matched by ANCESTRY (the culprit landed from `other`), so its remedy must merge
  // current main — never revert the revert (that would re-land the culprit's work).
  assert.strictEqual(verdict.matchedBy, 'ancestor');

  for (const record of jobs) queue.writeJob(root, record);
  queue.enqueue(root, queuedSubmission(root, repo, tip));
  const { kept } = refuseRevertPendingFor(root, repo, [memberOf(tip)]);
  assert.deepStrictEqual(kept, []);
  assert.strictEqual(queue.readJob(root, 'later-1').hold.reason, 'revert_pending');
  assert.strictEqual(queue.readJob(root, 'later-1').hold.revertPending.matchedBy, 'ancestor');
});

test('the live shape — a branch off CURRENT main (contains both C and R) is NOT held', () => {
  // An un-relanded auto-revert inside RECENT_MS held every new submission, because every branch
  // cut from main after the culprit landed has C as an ancestor. Such a branch also contains R: it has
  // seen the revert, so merging it cannot bring C back.
  const dir = mkTmp('landing-revert-pending-live-');
  const repo = initRepo(path.join(dir, 'repo'));
  const root = store(dir);
  gitIn(repo, ['checkout', '-q', '-b', 'other']);
  const culpritCommit = commit(repo, 'lib/feature.js', 'export function relatedSitesEnabled() { return true; }\n', 'other: culprit');
  landOnMain(repo, 'other');
  const revertCommit = revertOnMain(repo, culpritCommit);
  gitIn(repo, ['checkout', '-q', '-b', 'feat', 'main']);
  const tip = commit(repo, 'lib/caller.js', 'export const callsRelated = true;\n', 'feat: unrelated later work');
  const jobs = landedPair({ repo, culpritCommit, revertCommit, culpritBranch: 'other' });

  const verdict = revertPending.revertPendingFor({ cwd: repo, target: 'main', job: memberOf(tip), jobs });
  assert.strictEqual(verdict.hold, false, JSON.stringify(verdict));
  assert.strictEqual(verdict.reason, 'no_candidate');

  // The culprit's OWN branch name, rebuilt on main (contains R), is not held either (sameBranch path).
  const same = revertPending.revertPendingFor({ cwd: repo, target: 'main', job: memberOf(tip, 'other', 'later-2'), jobs });
  assert.strictEqual(same.hold, false, JSON.stringify(same));

  for (const record of jobs) queue.writeJob(root, record);
  queue.enqueue(root, queuedSubmission(root, repo, tip));
  const { kept } = refuseRevertPendingFor(root, repo, [memberOf(tip)]);
  assert.deepStrictEqual(kept.map((m) => m.id), ['later-1']);
  assert.strictEqual(queue.readJob(root, 'later-1').hold, undefined);
});

test('the queue\'s OWN job kinds are never measured — a `revert`/`sync` member is kept, not held', () => {
  // The rule belongs to a SUBMITTER's later submission. A `revert` is what UN-does a culprit (holding it
  // would keep main broken and the auto-revert could never land), and `queue-holds.js#holdJobLocked`
  // refuses to hold a `sync` publish job at all — so a refusal here would print a refusal and write an
  // admission row for a job that is left unheld, i.e. a row with no hold under it. Both are skipped with
  // a non-answer, and the member is KEPT with no hold and no admission row.
  const w = incidentWorld();
  const jobs = landedPair(w);
  for (const record of jobs) queue.writeJob(w.root, record);
  for (const kind of revertPending.SKIP_KINDS) {
    const id = `own-${kind}`;
    // The pure rule: the same incident member, only its `kind` differs — a non-answer, never a hold.
    const verdict = revertPending.revertPendingFor({ cwd: w.repo, target: 'main', job: { ...memberOf(w.tip, 'feat', id), kind }, jobs });
    assert.strictEqual(verdict.hold, false, `${kind}: ${JSON.stringify(verdict)}`);
    assert.strictEqual(verdict.reason, 'kind_skipped');

    queue.enqueue(w.root, queuedSubmission(w.root, w.repo, w.tip, { id, kind }));
    const before = metricRows(w.root).length;
    const { kept, lines } = refuseRevertPendingFor(w.root, w.repo, [{ ...memberOf(w.tip, 'feat', id), kind }]);
    assert.deepStrictEqual(kept.map((m) => m.id), [id], `${kind} is kept, never refused`);
    assert.strictEqual(queue.readJob(w.root, id).hold, undefined, `${kind} is not held`);
    assert.deepStrictEqual(lines, [], `${kind} writes no progress line`);
    assert.strictEqual(metricRows(w.root).length, before, `${kind} writes no admission row`);
  }
});

// --- 8. the start refund ----------
//
// An admission refusal proceeds a take that produced NO verdict about the member's own code —
// nothing was gated, main is simply not ready — so the start it was drawn on is REFUNDED. Without it,
// take → refuse → release → re-take burns the cap (`LAND_MAX_UNCHANGED_STARTS`) and fails a job no gate
// ever judged (the incident: jobs taken → refused → released → re-taken until `retry_exhausted`).
// The hold records HOW the branch matched — `same_branch` (revert the revert) or `ancestor`
// (merge current main, which already carries the revert) — and `holdText` renders the right remedy.

// The take's own write, verbatim from `queue-batches.js:459` (the one place the counter moves). The real
// take needs the batch machinery and a git repo; this is the one line it adds to the record under test.
function takeOnce(root, id) {
  const job = queue.readJob(root, id);
  const prev = job.starts && job.starts.tip === job.tip && Number.isInteger(job.starts.count) ? job.starts.count : 0;
  const next = { ...job, state: 'in_progress', starts: { tip: job.tip, count: prev + 1 } };
  queue.writeJob(root, next);
  return next;
}

// The incident's landed pair, seeded, plus the later submission enqueued and TAKEN once.
function takenIncident() {
  const w = incidentWorld();
  for (const record of landedPair(w)) queue.writeJob(w.root, record);
  queue.enqueue(w.root, queuedSubmission(w.root, w.repo, w.tip));
  takeOnce(w.root, 'later-1');
  return w;
}

test('a take then a revert_pending refusal refunds the start (count 1 → 0)', () => {
  const w = takenIncident();
  assert.strictEqual(maxUnchanged.startsForTip(queue.readJob(w.root, 'later-1')), 1, 'the take counted one start');

  const { kept } = refuseRevertPendingFor(w.root, w.repo, [memberOf(w.tip)]);
  assert.deepStrictEqual(kept, [], 'the member is refused');

  const job = queue.readJob(w.root, 'later-1');
  assert.strictEqual(job.hold.reason, 'revert_pending');
  assert.strictEqual(maxUnchanged.startsForTip(job), 0, 'the refusal gives the start back');
  assert.deepStrictEqual(job.starts, { tip: w.tip, count: 0 });
});

test('five take/refuse/release cycles on one tip leave the count at 0 and never retry_exhausted', () => {
  const w = incidentWorld();
  for (const record of landedPair(w)) queue.writeJob(w.root, record);
  queue.enqueue(w.root, queuedSubmission(w.root, w.repo, w.tip));
  const cap = maxUnchanged.maxUnchangedStarts();
  assert.ok(cap > 0, 'the cap must be on for this case to mean anything');

  for (let cycle = 0; cycle < 5; cycle += 1) {
    takeOnce(w.root, 'later-1');
    const { kept } = refuseRevertPendingFor(w.root, w.repo, [memberOf(w.tip)]);
    assert.deepStrictEqual(kept, [], `cycle ${cycle}: the member is refused`);
    assert.strictEqual(queue.readJob(w.root, 'later-1').hold.reason, 'revert_pending', `cycle ${cycle}: held`);
    queue.releaseHold(w.root, 'later-1', { how: 'relanded' });
    assert.strictEqual(maxUnchanged.startsForTip(queue.readJob(w.root, 'later-1')), 0, `cycle ${cycle}: refunded`);
  }

  const job = queue.readJob(w.root, 'later-1');
  assert.strictEqual(job.state, 'queued', 'the job keeps its place');
  assert.notStrictEqual(job.reason, 'retry_exhausted', 'five refunded cycles never reach the cap');
  assert.strictEqual(maxUnchanged.startsForTip(job), 0);
});

test('a quarantine_release_unvalidated refusal also refunds the start', () => {
  const w = takenIncident();
  assert.strictEqual(maxUnchanged.startsForTip(queue.readJob(w.root, 'later-1')), 1, 'the take counted one start');

  const gate = require('../lib/landing/gate');
  const real = gate.releaseFenceRefusal;
  const lines = [];
  try {
    // The fence's own answer: a refusal that NAMES its rows (an entries-less refusal is never held).
    gate.releaseFenceRefusal = () => ({
      reason: 'the release is not behind the fence', ledgers: ['tests/quarantine.json'], entries: [{ ledger: 'tests/quarantine.json', file: 'tests/x.test.js', test: '(file)' }], validated: w.revertedTip,
    });
    const kept = quarantineAdmission.refuseUnvalidated({
      ctx: { root: w.root }, deps: { progress: (line) => lines.push(line) }, workdir: w.repo, config: { target: 'main' }, members: [memberOf(w.tip)],
    });
    assert.deepStrictEqual(kept, [], 'the member is refused');
    const job = queue.readJob(w.root, 'later-1');
    assert.strictEqual(job.hold.reason, 'quarantine_release_unvalidated');
    assert.strictEqual(maxUnchanged.startsForTip(job), 0, 'the refusal gives the start back');
    assert.deepStrictEqual(job.starts, { tip: w.tip, count: 0 });
  } finally {
    gate.releaseFenceRefusal = real;
  }
});

test('a hold without refundStart leaves starts byte-identical (a conflict hold)', () => {
  const w = takenIncident();
  const before = queue.readJob(w.root, 'later-1').starts;
  assert.deepStrictEqual(before, { tip: w.tip, count: 1 });

  const held = queue.holdJob(w.root, 'later-1', { reason: 'conflict', paths: ['lib/x.js'], base: w.tip, by: 'test' });
  assert.strictEqual(held.hold.reason, 'conflict');
  assert.deepStrictEqual(queue.readJob(w.root, 'later-1').starts, before, 'a hold that did not ask for a refund keeps starts exactly');
});

// The remedy follows the match path. The old record (no `matchedBy`) renders the safe one.
function revertHoldText(matchedBy) {
  return queueHolds.holdText({
    reason: 'revert_pending', id: 'later-1', branch: 'feat', pos: 1, target: 'main',
    revertPending: {
      revertJobId: 'revert-1', culpritJobId: 'culprit-1', revertCommit: 'abc1234567', culpritCommit: 'def1234567',
      ...(matchedBy ? { matchedBy } : {}),
    },
  });
}

test('a same_branch hold keeps the revert-the-revert remedy', () => {
  const text = revertHoldText('same_branch');
  assert.match(text.next_step, /git revert abc1234567/);
  assert.ok(!/do NOT revert the revert/.test(text.next_step), 'no merge-main warning on the same-branch path');
});

test('an ancestor hold merges current main, names the culprit and forbids reverting the revert', () => {
  const text = revertHoldText('ancestor');
  assert.match(text.next_step, /merge/);
  assert.match(text.next_step, /do NOT revert the revert/);
  assert.match(text.next_step, /culprit-1/);
  assert.ok(!text.next_step.includes('git revert'), `must not tell the ancestor path to revert: ${text.next_step}`);
  assert.match(text.detail, /cut before the revert/);
});

test('a record with no matchedBy renders the ancestor (safe) text', () => {
  const text = revertHoldText(null);
  assert.match(text.next_step, /do NOT revert the revert/);
  assert.ok(!text.next_step.includes('git revert'), text.next_step);
});

// --- 9. a rule never judges its own repair -------------
//
// A RULE NEVER JUDGES ITS OWN REPAIR. `screenAdmission` withholds a member from a rule's `screen` when the
// member's OWN diff (`git diff --name-only <merge-base(target, tip)> <tip>`) touches one of that rule's
// modules, records an admission row whose `reason` is the rule's, and KEEPS it — so a commit that
// fixes the revert_pending rule can no longer be held by the rule it replaces. Every
// OTHER rule still runs on it. These cases drive the registry against a REAL scratch repo (the incident
// fixtures above) with ONLY the `changedPaths` git runner stubbed — each rule's own `screen` still measures
// the real repo through `runGitRaw`.

const admissionRules = require('../lib/landing/admission-rules');

// A repo path in the MONOREPO spelling is the project directory + the path; an EXPORTED repo spells it bare
// (`lib/…`). The prefix is COMPUTED from this tree, never a literal (`layout-literal-lint` keeps test files
// free of project-directory spellings) — the point of these cases is that the SUFFIX match accepts BOTH.
const PROJECT_DIR = path.basename(path.resolve(__dirname, '..'));
const repoPath = (rel) => `${PROJECT_DIR}/${rel}`;

// The incident world, seeded and with the later submission enqueued.
function seededIncident() {
  const w = incidentWorld();
  for (const record of landedPair(w)) queue.writeJob(w.root, record);
  queue.enqueue(w.root, queuedSubmission(w.root, w.repo, w.tip));
  return w;
}

function admissionRows(root, id = 'later-1') {
  return metricRows(root).filter((row) => row.event === 'admission' && row.jobId === id);
}

// A `changedPaths` git runner stub answering a fixed base + path list. Only the self-repair predicate reads
// it; a rule's own `screen` calls the real `runGitRaw`.
function gitRunWith(paths, { base = 'ba5e0000000000000000000000000000000000000', diffStatus = 0 } = {}) {
  const calls = [];
  const fn = (cwd, args) => {
    calls.push(args);
    if (args[0] === 'merge-base') return { status: 0, stdout: `${base}\n`, stderr: '' };
    if (args[0] === 'diff' && args[1] === '--name-only') {
      return diffStatus === 0
        ? { status: 0, stdout: paths.length ? `${paths.join('\n')}\n` : '', stderr: '' }
        : { status: diffStatus, stdout: '', stderr: 'boom' };
    }
    return { status: 128, stdout: '', stderr: `unexpected git ${args.join(' ')}` };
  };
  fn.calls = calls;
  return fn;
}

// A git runner that answers per member TIP, so two members of one draw can carry different diffs.
// `['diff', '--name-only', <base>, <tip>]` — the tip is the LAST arg, after the `--name-only` flag.
function gitRunByTip(byTip, base = 'ba5e0000000000000000000000000000000000000') {
  return (cwd, args) => {
    if (args[0] === 'merge-base') return { status: 0, stdout: `${base}\n`, stderr: '' };
    if (args[0] === 'diff' && args[1] === '--name-only') {
      const paths = byTip[args[args.length - 1]] || [];
      return { status: 0, stdout: paths.length ? `${paths.join('\n')}\n` : '', stderr: '' };
    }
    return { status: 128, stdout: '', stderr: `unexpected git ${args.join(' ')}` };
  };
}

test('a member whose own diff touches the rule\'s module is KEPT, with a bypass receipt', () => {
  const w = seededIncident();

  // (sanity) WITHOUT the bypass this exact member IS held by the rule — the incident shape.
  const verdict = revertPending.revertPendingFor({ cwd: w.repo, target: 'main', job: memberOf(w.tip), jobs: queue.listJobs(w.root) });
  assert.strictEqual(verdict.hold, true, JSON.stringify(verdict));

  const lines = [];
  const kept = admissionRules.screenAdmission({
    ctx: { root: w.root },
    deps: { progress: (line) => lines.push(line) },
    workdir: w.repo,
    config: { target: 'main' },
    members: [memberOf(w.tip)],
    // The member's own diff: the rule's module (plus a bystanding file). Only revert_pending owns it.
    gitRun: gitRunWith([repoPath('lib/landing/revert-pending-admission.js'), 'lib/caller.js']),
  });

  assert.deepStrictEqual(kept.map((m) => m.id), ['later-1'], 'the member is KEPT, never refused');
  assert.strictEqual(queue.readJob(w.root, 'later-1').hold, undefined, 'no hold was written');

  const rows = admissionRows(w.root);
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(w.root)));
  assert.strictEqual(rows[0].reason, 'revert_pending', 'the row names the rule whose own repair was let through');
  // The receipt has its own verdict and names the rule-owned paths that triggered the bypass.
  assert.strictEqual(rows[0].verdict, 'BYPASSED_SELF_REPAIR');
  assert.ok(Array.isArray(rows[0].paths) && rows[0].paths.some((p) => p.endsWith('lib/landing/revert-pending-admission.js')), JSON.stringify(rows[0]));
  assert.ok(!('breakerId' in rows[0]), 'a bypass row carries no breaker id');
  assert.ok(lines.some((line) => /BYPASSED for self-repair/.test(line)), JSON.stringify(lines));
  assert.ok(lines.some((line) => line.includes('lib/landing/revert-pending-admission.js')), JSON.stringify(lines));
});

test('the bypassed member is still passed to the other rule\'s screen (the fence still runs)', () => {
  const w = seededIncident();
  const seen = [];
  const real = quarantineAdmission.refuseUnvalidated;
  try {
    // The registry's screen closure resolves `require('./quarantine-release-admission').refuseUnvalidated`
    // at call time, so replacing the export is the spy.
    quarantineAdmission.refuseUnvalidated = (args) => { seen.push(args); return real(args); };
    admissionRules.screenAdmission({
      ctx: { root: w.root },
      deps: { progress: () => {} },
      workdir: w.repo,
      config: { target: 'main' },
      members: [memberOf(w.tip)],
      gitRun: gitRunWith([repoPath('lib/landing/revert-pending-admission.js')]),
    });
  } finally {
    quarantineAdmission.refuseUnvalidated = real;
  }
  assert.strictEqual(seen.length, 1, 'the fence screened exactly once');
  assert.deepStrictEqual(seen[0].members.map((m) => m.id), ['later-1'], 'with the member revert_pending would have withheld');
});

test('a diff equal to a synthetic commit\'s stat is bypassed for revert_pending ONLY', () => {
  const w = seededIncident();
  // The synthetic commit changed exactly these two paths: the rule's own module and this test file.
  const STAT = [
    repoPath('lib/landing/revert-pending-admission.js'),
    repoPath('tests/landing-held-revert-fallback.test.js'),
  ];
  const fenceSaw = [];
  const ruleSaw = [];
  const realFence = quarantineAdmission.refuseUnvalidated;
  const realRule = revertPending.refuseRevertPending;
  try {
    quarantineAdmission.refuseUnvalidated = (args) => { fenceSaw.push(args.members.map((m) => m.id)); return realFence(args); };
    revertPending.refuseRevertPending = (args) => { ruleSaw.push(args.members.map((m) => m.id)); return realRule(args); };
    const kept = admissionRules.screenAdmission({
      ctx: { root: w.root },
      deps: { progress: () => {} },
      workdir: w.repo,
      config: { target: 'main' },
      members: [memberOf(w.tip)],
      gitRun: gitRunWith(STAT),
    });
    assert.deepStrictEqual(kept.map((m) => m.id), ['later-1']);
  } finally {
    quarantineAdmission.refuseUnvalidated = realFence;
    revertPending.refuseRevertPending = realRule;
  }
  assert.deepStrictEqual(fenceSaw, [['later-1']], 'the quarantine fence still screened it — it owns no path in this diff');
  assert.deepStrictEqual(ruleSaw, [[]], 'the revert_pending rule saw NO members: its own repair was withheld');
});

test('an unreadable diff (git error) bypasses nothing — the rule runs and holds', () => {
  const w = seededIncident();

  // A non-zero exit is a NON-ANSWER: `changedPaths` says `null`, so no rule is bypassed.
  const nonZero = () => ({ status: 128, stdout: '', stderr: 'boom' });
  assert.strictEqual(admissionRules.changedPaths(w.repo, 'main', w.tip, nonZero), null);
  assert.strictEqual(admissionRules.changedPaths(w.repo, 'main', w.tip, () => ({ status: 0, stdout: '  \n' })), null, 'an empty base is a non-answer');
  assert.strictEqual(admissionRules.changedPaths(w.repo, 'main', w.tip, () => { throw new Error('spawn failed'); }), null, 'a throwing runner is a non-answer');
  assert.strictEqual(admissionRules.changedPaths(null, 'main', w.tip), null, 'no workdir is a non-answer');

  const kept = admissionRules.screenAdmission({
    ctx: { root: w.root },
    deps: { progress: () => {} },
    workdir: w.repo,
    config: { target: 'main' },
    members: [memberOf(w.tip)],
    gitRun: nonZero,
  });
  assert.deepStrictEqual(kept, [], 'no bypass: the rule refuses the incident member exactly as before');
  assert.strictEqual(queue.readJob(w.root, 'later-1').hold.reason, 'revert_pending');
  // ...and the row is the rule's own REFUSED row, never a bypass row.
  const rows = admissionRows(w.root);
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(w.root)));
  assert.strictEqual(rows[0].verdict, 'REFUSED');
  assert.strictEqual(rows[0].reason, 'revert_pending');
});

test('the registry pin — every RULES entry is typed and its modules resolve on disk', () => {
  const ctmRoot = path.join(__dirname, '..');
  assert.ok(Object.isFrozen(admissionRules.RULES), 'the registry is frozen');
  for (const rule of admissionRules.RULES) {
    assert.strictEqual(typeof rule.reason, 'string', `${rule.reason} names itself`);
    assert.strictEqual(typeof rule.safety, 'boolean', `${rule.reason}.safety is a boolean`);
    assert.strictEqual(typeof rule.screen, 'function', `${rule.reason}.screen is a function`);
    assert.ok(Array.isArray(rule.modules) && rule.modules.length > 0, `${rule.reason} owns at least one module`);
    for (const module of rule.modules) {
      assert.strictEqual(typeof module, 'string');
      assert.ok(!path.isAbsolute(module), `${module} is repo-relative`);
      assert.ok(fs.existsSync(path.join(ctmRoot, module)), `${module} resolves under packages/ctm/`);
    }
  }
  // The reasons are EXACTLY the hold reasons the two screens write — never a fourth spelling.
  const reasons = admissionRules.RULES.map((rule) => rule.reason).sort();
  const holdReasons = [queueHolds.HOLD_REASON_QUARANTINE_RELEASE, queueHolds.HOLD_REASON_REVERT_PENDING].sort();
  assert.deepStrictEqual(reasons, holdReasons);
  // The fence is a safety rule; the revert-pending rule is not (only a non-safety rule may suspend).
  assert.strictEqual(admissionRules.ruleFor('quarantine_release_unvalidated').safety, true);
  assert.strictEqual(admissionRules.ruleFor('revert_pending').safety, false);
  assert.strictEqual(admissionRules.ruleFor('conflict'), null, 'a non-admission hold reason has no rule');
});

test('suspended: an open breaker keeps the member with a `suspended` receipt', () => {
  const w = seededIncident();
  const lines = [];
  const kept = admissionRules.screenAdmission({
    ctx: { root: w.root },
    deps: { progress: (line) => lines.push(line) },
    workdir: w.repo,
    config: { target: 'main' },
    members: [memberOf(w.tip)],
    // A diff that touches NO rule module — the self-repair bypass is not in play here; only the breaker is.
    gitRun: gitRunWith(['lib/caller.js']),
    isRuleSuspended: (_root, reason) => (reason === 'revert_pending' ? { suspended: true, id: 'brk-9' } : { suspended: false, id: null }),
  });
  assert.deepStrictEqual(kept.map((m) => m.id), ['later-1'], 'a suspended rule keeps its members');
  assert.strictEqual(queue.readJob(w.root, 'later-1').hold, undefined, 'nothing is held');
  const rows = admissionRows(w.root);
  assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(w.root)));
  assert.strictEqual(rows[0].reason, 'revert_pending');
  assert.strictEqual(rows[0].verdict, 'SUSPENDED');
  assert.strictEqual(rows[0].breakerId, 'brk-9', 'the receipt names the breaker that suspended the rule');
  assert.ok(!('paths' in rows[0]), 'a suspension row carries no bypass paths');
  assert.ok(lines.some((line) => /SUSPENDED by breaker brk-9/.test(line)), JSON.stringify(lines));
});

test('probe: a rule that throws judges nothing — its members are kept (REPORT disposition)', () => {
  const w = seededIncident();
  const lines = [];
  const real = revertPending.refuseRevertPending;
  let kept;
  try {
    revertPending.refuseRevertPending = () => { throw new Error('rule exploded'); };
    kept = admissionRules.screenAdmission({
      ctx: { root: w.root },
      deps: { progress: (line) => lines.push(line) },
      workdir: w.repo,
      config: { target: 'main' },
      members: [memberOf(w.tip)],
      gitRun: gitRunWith(['lib/caller.js']),
    });
  } finally {
    revertPending.refuseRevertPending = real;
  }
  assert.deepStrictEqual(kept.map((m) => m.id), ['later-1'], 'a throwing rule drops nothing');
  assert.strictEqual(queue.readJob(w.root, 'later-1').hold, undefined);
  assert.ok(lines.some((line) => /screen threw/.test(line)), JSON.stringify(lines));
});

test('probe: kept + bypassed re-join in the caller\'s ORIGINAL order', () => {
  const root = store(mkTmp('landing-admission-order-'));
  const a = { id: 'a', tip: 'aaaa0000000000000000000000000000000000000' };
  const b = { id: 'b', tip: 'bbbb0000000000000000000000000000000000000' };
  const c = { id: 'c', tip: 'cccc0000000000000000000000000000000000000' };
  const gitRun = gitRunByTip({
    [a.tip]: [repoPath('lib/landing/revert-pending-admission.js')], // bypassed for revert_pending
    [b.tip]: [],
    [c.tip]: [],
  });
  const realFence = quarantineAdmission.refuseUnvalidated;
  const realRule = revertPending.refuseRevertPending;
  let kept;
  try {
    quarantineAdmission.refuseUnvalidated = ({ members }) => members; // the fence keeps everything
    revertPending.refuseRevertPending = ({ members }) => members; // the rule keeps everything it sees
    kept = admissionRules.screenAdmission({
      ctx: { root }, deps: { progress: () => {} }, workdir: process.cwd(), config: { target: 'main' }, members: [a, b, c], gitRun,
    });
  } finally {
    quarantineAdmission.refuseUnvalidated = realFence;
    revertPending.refuseRevertPending = realRule;
  }
  assert.deepStrictEqual(kept, [a, b, c], 'a bypassed member is re-joined in its original position');
  // Only `a` was withheld, and its row is the bypass receipt.
  assert.deepStrictEqual(admissionRows(root, 'a').map((row) => row.reason), ['revert_pending']);
  assert.deepStrictEqual(admissionRows(root, 'b'), []);
  assert.deepStrictEqual(admissionRows(root, 'c'), []);
  assert.strictEqual(admissionRules.screenAdmission({ members: [] }).length, 0, 'an empty draw is an empty result');
});

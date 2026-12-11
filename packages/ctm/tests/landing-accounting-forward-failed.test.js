'use strict';
// The mirror-never-loses-a-commit fix: a `failed/forward_failed` job whose commits never reached the
// target is NOT the ordinary dead-with-no-destination residual. Before this fix the census classified
// it `failed-no-destination` / `residual`, which by design NEVER alarms (accounting.js) — so a
// mirror whose forward died permanently (a session-less forward refused by the hub bridge, a
// `hub_grant_required`, an unreadable outbox) stranded its commits silently. The classifier now gives it
// its own STRUCTURAL reason, so the EXISTING stranded-work alarm (`lib/landing/unaccounted-alarm.js`)
// fires; no new alarm path is introduced.
//
// PURE-ish UNIT TEST: no repository, no runner, no gate, no child process. The corpus is written to a
// scratch landing store under os.tmpdir() (NEVER the live `.git/landing`).
//
// @test-inputs: ../lib/landing/accounting.js ../lib/landing/unaccounted-alarm.js ../lib/landing/queue.js ../lib/landing/state.js ../lib/landing/forward.js ../lib/api/fleet.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const accounting = require('../lib/landing/accounting');
const unaccountedAlarm = require('../lib/landing/unaccounted-alarm');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const roots = [];
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'landing-fwd-failed-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  state.ensureDirs(root);
  return root;
}

// One job record on disk, written through the queue's own writer (never a hand-rolled JSON blob).
function seedJob(root, job) {
  queue.writeJob(root, { contract: state.CONTRACT, reason: null, timestamps: { queued: new Date(NOW - DAY_MS).toISOString() }, ...job });
  return queue.readJob(root, job.id);
}

const ctxFor = (over = {}) => ({
  boxRole: 'mirror', inOrder: false, targetTip: 'aa'.repeat(20), now: NOW,
  proof: { isContained: () => false }, ...over,
});

// --- the classifier's new arm --------------------------------------------------------------------

test('a failed/forward_failed job whose tip is NOT in the target is UNACCOUNTED/forward-failed-stranded/structural', () => {
  const job = { id: 'ff-1', branch: 'lane/x', state: 'failed', reason: 'forward_failed', tip: 'bb'.repeat(20) };
  assert.deepEqual(accounting.classifyJob(job, ctxFor()), {
    bucket: 'UNACCOUNTED', reason: 'forward-failed-stranded', severity: 'structural', ageMs: null,
  });
  // The STRUCTURAL severity is what makes the EXISTING alarm fire (no new alarm path). That the map is
  // TOTAL over the reason (a missing entry would fall back to structural, so behaviour alone cannot
  // prove it) is pinned by source in tests/landing-state-vocab.test.js.
});

test('a failed/forward_failed job whose tip IS in the target is CLOSED (it landed some other way)', () => {
  const job = { id: 'ff-2', branch: 'lane/x', state: 'failed', reason: 'forward_failed', tip: 'bb'.repeat(20) };
  const verdict = accounting.classifyJob(job, ctxFor({ proof: { isContained: () => true } }));
  assert.deepEqual(verdict, { bucket: 'CLOSED', reason: 'contained-in-target', severity: null, ageMs: null });
});

test('a failed/forward_failed job with a proven destination pointer is CLOSED (the operator retired it)', () => {
  const job = {
    id: 'ff-3', branch: 'lane/x', state: 'failed', reason: 'forward_failed', tip: 'bb'.repeat(20),
    landedAs: { jobId: 'other', branch: 'lane/y', commit: 'c'.repeat(40), detectedBy: 'ancestor-proven', at: new Date(NOW).toISOString() },
  };
  assert.equal(accounting.classifyJob(job, ctxFor()).bucket, 'CLOSED');
});

test('every OTHER failed job stays the residual failed-no-destination (only reason forward_failed changes)', () => {
  for (const reason of ['gate_failed', 'base_broken', 'conflict', null, undefined]) {
    const job = { id: `f-${String(reason)}`, branch: 'lane/x', state: 'failed', reason: reason === undefined ? undefined : reason, tip: 'bb'.repeat(20) };
    const verdict = accounting.classifyJob(job, ctxFor());
    assert.equal(verdict.bucket, 'UNACCOUNTED', `${String(reason)} bucket`);
    assert.equal(verdict.reason, 'failed-no-destination', `${String(reason)} reason`);
    assert.equal(verdict.severity, 'residual', `${String(reason)} severity — never alarms`);
  }
});

// --- the pass persists the structural row, and the alarm selects it ------------------------------

test('accountJobs persists the stranded forward as a STRUCTURAL row, and the alarm names it', () => {
  const root = store();
  seedJob(root, { id: 'stranded', branch: 'lane/stranded', state: 'failed', reason: 'forward_failed', tip: 'dd'.repeat(20), error: { code: 'hub_grant_required', message: 'no grant' } });
  seedJob(root, { id: 'ordinary', branch: 'lane/ordinary', state: 'failed', reason: 'gate_failed', tip: 'ee'.repeat(20) });

  const summary = accounting.accountJobs({ root, boxRole: 'mirror', now: () => NOW, targetTip: null });
  assert.equal(summary.counts.unaccounted, 2, 'both dead records are listed');
  const stranded = summary.unaccounted.find((row) => row.id === 'stranded');
  const ordinary = summary.unaccounted.find((row) => row.id === 'ordinary');
  assert.deepEqual(
    { reason: stranded.reason, severity: stranded.severity },
    { reason: 'forward-failed-stranded', severity: 'structural' },
  );
  assert.deepEqual(
    { reason: ordinary.reason, severity: ordinary.severity },
    { reason: 'failed-no-destination', severity: 'residual' },
  );

  // The alarm reads the census it just wrote (never re-classifies) and fires on the structural row.
  const alarm = unaccountedAlarm.unaccountedAlarm({ ...unaccountedAlarm.readUnaccountedFacts(root, NOW), role: 'mirror', box: 'box-mirror' });
  assert.ok(alarm, 'the stranded forward must raise the alarm');
  assert.ok(alarm.reasons.includes('structural-unaccounted'), JSON.stringify(alarm.reasons));
  assert.ok(alarm.reasons.includes('forward-failed-stranded'), JSON.stringify(alarm.reasons));
  assert.deepEqual(alarm.forwardFailedIds, ['stranded']);
  assert.match(alarm.recoveryHint, /CTM session/);
  assert.match(alarm.recoveryHint, /land import/);
  assert.equal(alarm.structural, 1, 'the ordinary gate failure is residual, so it does not inflate structural');
});

test('a store with only ordinary failures stays residual and NEVER alarms', () => {
  const root = store();
  for (let index = 0; index < 6; index += 1) seedJob(root, { id: `dead-${index}`, branch: `lane/d${index}`, state: 'failed', reason: 'gate_failed', tip: `${index}${index}`.repeat(20) });
  accounting.accountJobs({ root, boxRole: 'integrator', now: () => NOW, targetTip: null });
  const facts = unaccountedAlarm.readUnaccountedFacts(root, NOW);
  assert.equal(facts.structural, 0, 'no structural rows');
  assert.deepEqual(facts.forwardFailedIds, []);
  assert.equal(unaccountedAlarm.unaccountedAlarm({ ...facts, role: 'integrator', box: 'box-x' }), null, 'residual never alarms');
});

// --- the alarm TEXT: the payload's recovery sentence renders, and only when the payload has one ----

test('unaccountedAlarmSummary renders the payload recoveryHint, and leaves every other alarm byte-identical', () => {
  // `lib/api/fleet.js#unaccountedAlarmSummary` is the owner-facing text of this alarm. It is required
  // lazily: this is the only test that needs the (larger) api layer.
  const fleetApi = require('../lib/api/fleet');
  // Byte-for-byte the historical shape: a payload WITHOUT a hint gains no separator, no clause.
  assert.equal(
    fleetApi.unaccountedAlarmSummary({
      box: 'box-mirror', role: 'mirror', reasons: ['structural-unaccounted'],
      structural: 1, residual: 0, oldestAgeMs: DAY_MS, orderDepth: 0, runnerLive: true, structuralIds: ['ff-9'],
    }),
    'UNACCOUNTED: box box-mirror (mirror) — 1 structural, oldest 1d, 0 residual; order 0 with a live runner;'
      + ' structural-unaccounted [ff-9] — re-run: land status',
  );

  // The real stranded payload: the census writes the structural row, the alarm assembles the facts, and
  // the text carries the ONE sentence that says how to get the commits back — recovery.js cannot be the
  // fix (integrator-gated; it repairs only blocked/parked_conflict), so the alarm text IS the recovery loop.
  const root = store();
  seedJob(root, { id: 'ff-9', branch: 'lane/ff-9', state: 'failed', reason: 'forward_failed', tip: 'ff'.repeat(20) });
  accounting.accountJobs({ root, boxRole: 'mirror', now: () => NOW, targetTip: null });
  const alarm = unaccountedAlarm.unaccountedAlarm({ ...unaccountedAlarm.readUnaccountedFacts(root, NOW), role: 'mirror', box: 'box-mirror' });
  const line = fleetApi.unaccountedAlarmSummary(alarm);
  assert.ok(line.includes(alarm.recoveryHint), `the text carries the payload's own sentence: ${line}`);
  assert.match(line, /forward-failed-stranded/);
  assert.match(line, /CTM session/);
  assert.match(line, /land import/);
  // The hint rides exactly where the fix loop is announced: `… <reasons> [ids] — <hint> — re-run: land status`.
  assert.ok(line.endsWith(` — ${alarm.recoveryHint} — re-run: land status`), line);
  assert.match(line, /— re-run: land status$/);
});

// --- every UNACCOUNTED reason the classifier can emit, one shape each -----------------------------

test('every UNACCOUNTED reason carries its severity, `forward-failed-stranded` among them', () => {
  // One minimal shape per reason the classifier can emit, with the severity it must carry. Spelled
  // out on purpose: adding a reason to the classifier without a severity must show up HERE. (Whether
  // SEVERITY_OF_REASON is TOTAL over this set — a missing entry falls back to structural, invisible to
  // behaviour — is pinned by source in tests/landing-state-vocab.test.js.)
  const mirrorCtx = { boxRole: 'mirror', inOrder: false, targetTip: null, now: NOW, proof: { isContained: () => false } };
  const integratorCtx = { ...mirrorCtx, boxRole: 'integrator' };
  const CASES = [
    ['mirror-cannot-drain', 'structural', { id: 'c1', state: 'queued', tip: '11'.repeat(20) }, mirrorCtx],
    ['active-not-in-order', 'structural', { id: 'c2', state: 'in_progress', tip: '22'.repeat(20) }, integratorCtx],
    ['blocked-unfinished', 'structural', { id: 'c3', state: 'blocked', tip: '33'.repeat(20) }, integratorCtx],
    ['parked-conflict-unfinished', 'structural', { id: 'c4', state: 'parked_conflict', tip: '44'.repeat(20) }, integratorCtx],
    ['canceled-no-destination', 'residual', { id: 'c5', state: 'canceled', tip: '55'.repeat(20) }, integratorCtx],
    ['failed-no-destination', 'residual', { id: 'c6', state: 'failed', reason: 'gate_failed', tip: '66'.repeat(20) }, integratorCtx],
    ['forward-failed-stranded', 'structural', { id: 'c7', state: 'failed', reason: 'forward_failed', tip: '77'.repeat(20) }, integratorCtx],
    ['unclassifiable', 'structural', { id: 'c8', state: 'teleported', tip: '88'.repeat(20) }, integratorCtx],
  ];
  for (const [reason, severity, job, ctx] of CASES) {
    const verdict = accounting.classifyJob(job, ctx);
    assert.equal(verdict.bucket, 'UNACCOUNTED', reason);
    assert.equal(verdict.reason, reason, reason);
    assert.equal(verdict.severity, severity, `${reason} → ${verdict.severity}`);
  }
  // Both severities are exercised, so a regression that flattens every reason to one of them is caught.
  assert.deepEqual([...new Set(CASES.map((row) => row[1]))].sort(), ['residual', 'structural']);
});

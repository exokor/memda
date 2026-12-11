'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ApplyStall = require('../public/js/terminal-apply-stall');

const html = readDashboardClientSource(path.join(__dirname, '..'));

const T0 = 1000000;

test('no backlog (received caught up, empty queue) never stalls', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  assert.deepEqual(probe.observe({ receivedSeq: 5, appliedSeq: 5, queueDepth: 0 }, T0), { action: 'none', stalledMs: 0 });
  assert.deepEqual(
    probe.observe({ receivedSeq: 5, appliedSeq: 5, queueDepth: 0 }, T0 + 999999),
    { action: 'none', stalledMs: 0 },
  );
});

test('backlog present but appliedSeq advances every tick never stalls', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  for (let i = 0; i < 20; i++) {
    const decision = probe.observe({ receivedSeq: 100, appliedSeq: i, queueDepth: 1 }, T0 + i * 4000);
    assert.equal(decision.action, 'none', `tick ${i} should not stall while appliedSeq advances`);
  }
});

// appliedSeq is the progress mark and must be RENDERED/ACKED frames ONLY --
// the probe no longer trusts a caller-folded "settled" seq for progress.
// Instead, a real stall requires receivedSeq to have moved at least once since the stall anchor.
// A session whose last received frame was simply rejected has a permanently frozen receivedSeq
// (nothing new is arriving) and must never misfire, however long appliedSeq lags behind it.
test('idle-after-rejection: a frozen receivedSeq with a lagging appliedSeq never stalls', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  const facts = { receivedSeq: 10, appliedSeq: 9, queueDepth: 0 };
  assert.deepEqual(probe.observe(facts, T0), { action: 'none', stalledMs: 0 });
  for (const dt of [4999, 5000, 15000, 60000, 600000]) {
    const decision = probe.observe(facts, T0 + dt);
    assert.equal(decision.action, 'none', `receivedSeq frozen at +${dt}ms must never escalate`);
  }
});

// The supersede-chain shape -- under sustained typing, every input-correlated
// frame cancels the apply in progress (terminal-apply-supervisor offer() -> onInteractiveReserved
// -> owner.cancel -> finishSuperseded), so receivedSeq keeps climbing while appliedSeq never
// moves. This must still escalate (receivedSeq IS moving, so it is not the idle-after-rejection
// case) once the pipeline has been backlogged for stallMs.
test('supersede chain: receivedSeq advancing every tick while appliedSeq stays frozen reports at >=5s (never heals)', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  let sawReport = false;
  for (let i = 0; i <= 10; i++) {
    const dt = i * 500; // one new (superseding) frame every 500ms
    const decision = probe.observe({ receivedSeq: 100 + i, appliedSeq: 0, queueDepth: 1 }, T0 + dt);
    if (dt < 5000) {
      assert.equal(decision.action, 'none', `tick at +${dt}ms should not yet escalate`);
    } else {
      assert.notEqual(decision.action, 'report-and-heal', 'the probe must never heal');
      if (decision.action === 'report') sawReport = true;
    }
  }
  assert.ok(sawReport, 'the pipeline must report once receivedSeq keeps moving past stallMs (5s)');
});

// A single stuck frame -- the server's lost-ack sweep keeps forcing a fresh
// keyframe in (receivedSeq bumps once), but the apply pipeline is otherwise wedged (appliedSeq
// never moves again). The single receivedSeq bump is enough to prove frames are still arriving.
test('single stuck frame: one receivedSeq bump then frozen still escalates at +5s', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  assert.deepEqual(probe.observe({ receivedSeq: 5, appliedSeq: 0, queueDepth: 1 }, T0), { action: 'none', stalledMs: 0 });
  assert.deepEqual(
    probe.observe({ receivedSeq: 5, appliedSeq: 0, queueDepth: 1 }, T0 + 2999),
    { action: 'none', stalledMs: 2999 },
  );
  // the one new frame arrives at +3s
  assert.deepEqual(
    probe.observe({ receivedSeq: 6, appliedSeq: 0, queueDepth: 1 }, T0 + 3000),
    { action: 'none', stalledMs: 3000 },
  );
  // frozen again from here on -- but receivedSeq already moved once since the anchor (5 -> 6)
  assert.deepEqual(
    probe.observe({ receivedSeq: 6, appliedSeq: 0, queueDepth: 1 }, T0 + 4999),
    { action: 'none', stalledMs: 4999 },
  );
  assert.deepEqual(
    probe.observe({ receivedSeq: 6, appliedSeq: 0, queueDepth: 1 }, T0 + 5000),
    { action: 'report', stalledMs: 5000, reports: 1 },
  );
});

test('frozen backlog (receivedSeq bumped once early): report at 5s, up to 3 reports 10s apart, then periodic report every 30s', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  const anchorFacts = { receivedSeq: 5, appliedSeq: 0, queueDepth: 1 };
  const facts = { receivedSeq: 6, appliedSeq: 0, queueDepth: 1 }; // one bump right after the anchor is set
  assert.deepEqual(probe.observe(anchorFacts, T0), { action: 'none', stalledMs: 0 });
  assert.deepEqual(probe.observe(facts, T0 + 4999), { action: 'none', stalledMs: 4999 });
  assert.deepEqual(probe.observe(facts, T0 + 5000), { action: 'report', stalledMs: 5000, reports: 1 });
  // still within the 10s report-every window -- no repeat report yet
  assert.deepEqual(probe.observe(facts, T0 + 9000), { action: 'none', stalledMs: 9000 });
  // 10s after the first report -- second report fires (still under the budget of 3)
  assert.deepEqual(probe.observe(facts, T0 + 15000), { action: 'report', stalledMs: 15000, reports: 2 });
  // 10s after the second report -- third (and, per reportBudget=3, final budgeted) report fires
  assert.deepEqual(probe.observe(facts, T0 + 25000), { action: 'report', stalledMs: 25000, reports: 3 });
  // budget exhausted; not yet 30s since the third report -- nothing
  assert.deepEqual(probe.observe(facts, T0 + 35000), { action: 'none', stalledMs: 35000 });
  assert.deepEqual(probe.observe(facts, T0 + 45000), { action: 'none', stalledMs: 45000 });
  // 30s after the third report -- periodic quiet cadence kicks in
  assert.deepEqual(probe.observe(facts, T0 + 55000), { action: 'report', stalledMs: 55000, reports: 4 });
  assert.deepEqual(probe.observe(facts, T0 + 65000), { action: 'none', stalledMs: 65000 });
  assert.deepEqual(probe.observe(facts, T0 + 75000), { action: 'none', stalledMs: 75000 });
  assert.deepEqual(probe.observe(facts, T0 + 85000), { action: 'report', stalledMs: 85000, reports: 5 });
});

test('appliedSeq advancing after reports resets the report counter, so a later stall can report again from budget', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  const anchorFacts = { receivedSeq: 5, appliedSeq: 0, queueDepth: 1 };
  const stalledFacts = { receivedSeq: 6, appliedSeq: 0, queueDepth: 1 };
  probe.observe(anchorFacts, T0);
  [5000, 15000, 25000].forEach((dt) => probe.observe(stalledFacts, T0 + dt));
  assert.equal(probe.snapshot().reports, 3, 'precondition: report budget maxed out');

  // progress resets the anchor; the anchor-setting call captures sinceReceivedSeq = 6 again
  const progressedAnchor = { receivedSeq: 6, appliedSeq: 1, queueDepth: 1 };
  const onProgress = probe.observe(progressedAnchor, T0 + 26000);
  assert.deepEqual(onProgress, { action: 'none', stalledMs: 0 });
  assert.equal(probe.snapshot().reports, 0, 'progress must reset the report counter');

  // no report has landed yet in this new episode -- receivedSeq has not moved yet either, so
  // both gates agree on 'none'.
  assert.deepEqual(probe.observe(progressedAnchor, T0 + 34999), { action: 'none', stalledMs: 8999 });
  // receivedSeq moves once more (6 -> 7) and reports is back to 0 -- a fresh report fires
  // immediately (no lastReportAt yet in this episode).
  const progressedFacts = { receivedSeq: 7, appliedSeq: 1, queueDepth: 1 };
  assert.deepEqual(probe.observe(progressedFacts, T0 + 35000), { action: 'report', stalledMs: 9000, reports: 1 });
});

test('hidden:true reports none and resets the stall clock (including the receivedSeq anchor)', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  const anchorFacts = { receivedSeq: 5, appliedSeq: 0, queueDepth: 1 };
  probe.observe(anchorFacts, T0);
  assert.deepEqual(probe.observe(anchorFacts, T0 + 3000), { action: 'none', stalledMs: 3000 });
  assert.deepEqual(
    probe.observe({ ...anchorFacts, hidden: true }, T0 + 3000),
    { action: 'none', stalledMs: 0 },
  );
  assert.equal(probe.snapshot().since, 0, 'hidden must clear the stall anchor');
  assert.equal(probe.snapshot().sinceReceivedSeq, 0, 'hidden must clear the receivedSeq anchor too');
  // clock restarts from this observation, not from the pre-hidden anchor; receivedSeq re-anchors
  // at 5 again here and must bump once before the 5s mark for the stall to be real.
  assert.deepEqual(probe.observe(anchorFacts, T0 + 3500), { action: 'none', stalledMs: 0 });
  const bumped = { receivedSeq: 6, appliedSeq: 0, queueDepth: 1 };
  assert.deepEqual(probe.observe(bumped, T0 + 3500 + 4999), { action: 'none', stalledMs: 4999 });
  assert.deepEqual(
    probe.observe(bumped, T0 + 3500 + 5000),
    { action: 'report', stalledMs: 5000, reports: 1 },
  );
});

test('queueRunning:true alone (received caught up to applied) counts as backlog once receivedSeq moves', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  const anchorFacts = { receivedSeq: 5, appliedSeq: 5, queueDepth: 0, queueRunning: true };
  assert.deepEqual(probe.observe(anchorFacts, T0), { action: 'none', stalledMs: 0 });
  const bumped = { receivedSeq: 6, appliedSeq: 5, queueDepth: 0, queueRunning: true };
  assert.deepEqual(probe.observe(bumped, T0 + 5000), { action: 'report', stalledMs: 5000, reports: 1 });
});

test('mutationsQueued/mutationsRunning alone also count as backlog once receivedSeq moves', () => {
  const queuedProbe = ApplyStall.createApplyPipelineStallProbe();
  queuedProbe.observe({ receivedSeq: 5, appliedSeq: 5, queueDepth: 0, mutationsQueued: 1 }, T0);
  assert.equal(
    queuedProbe.observe({ receivedSeq: 6, appliedSeq: 5, queueDepth: 0, mutationsQueued: 1 }, T0 + 5000).action,
    'report',
  );

  const runningProbe = ApplyStall.createApplyPipelineStallProbe();
  runningProbe.observe({ receivedSeq: 5, appliedSeq: 5, queueDepth: 0, mutationsRunning: true }, T0);
  assert.equal(
    runningProbe.observe({ receivedSeq: 6, appliedSeq: 5, queueDepth: 0, mutationsRunning: true }, T0 + 5000).action,
    'report',
  );
});

test('the probe never returns report-and-heal, regardless of how many observations elapse', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  const anchorFacts = { receivedSeq: 5, appliedSeq: 0, queueDepth: 1 };
  probe.observe(anchorFacts, T0);
  for (let i = 1; i <= 20; i++) {
    const decision = probe.observe({ receivedSeq: 5 + i, appliedSeq: 0, queueDepth: 1 }, T0 + i * 5000);
    assert.notEqual(decision.action, 'report-and-heal');
    assert.ok(['none', 'report'].includes(decision.action), `unexpected action "${decision.action}"`);
  }
});

// Source-level wiring assertions (mirroring tests/terminal-paste-classify.test.js).
test('the 2s writer-health reaper calls the apply-pipeline stall sweep', () => {
  const reapStart = html.indexOf('function _reapStateSyncApplySupervisors');
  const reapEnd = html.indexOf('\n}', reapStart);
  const reapBody = html.slice(reapStart, reapEnd);
  assert.match(reapBody, /_terminalApplyPipelineStallSweep\(s, nowMs\)/);
});

test('runtime-14.js defines the sweep and emits the stall diag event', () => {
  const fs = require('node:fs');
  const runtime14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js'), 'utf8');
  assert.match(runtime14, /function _terminalApplyPipelineStallSweep\s*\(/);
  assert.match(runtime14, /state-sync-apply-pipeline-stalled/);
  assert.match(runtime14, /_stateSyncLastSettledSeq/);
});

// The sweep is
// report-only -- no heal path may remain in its source.
test('the sweep never retires an apply attempt, detaches the queue, resets frame-apply state, or requests a keyframe', () => {
  const fs = require('node:fs');
  const runtime14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js'), 'utf8');
  const fnStart = runtime14.indexOf('function _terminalApplyPipelineStallSweep');
  const fnEnd = runtime14.indexOf('\n}', fnStart) + 2;
  const body = runtime14.slice(fnStart, fnEnd);
  for (const forbidden of [
    '_retireStateSyncApplyAttempt', 'detachQueue', 'resetFrameApplyState', '_requestStateSyncKeyframe',
    '_resumeStateSyncAuthoritativeRecovery', "'report-and-heal'",
  ]) {
    assert.ok(!body.includes(forbidden), `sweep body must not contain "${forbidden}"`);
  }
});

// The progress mark must be the ACKED seq
// (`_stateSyncBaseline.seq`, stamped in `_sendFrameAck` -- state-sync-client.js ~859, exactly
// the quantity the server emitter's in-flight gate waits on) and NEVER `_contentAppliedSeq`
// (stamped at PARSE completion in `_finishFrameApply` -- state-sync-client.js ~992, before
// verification and before the ack). The live stall shape on primary was "a ~300KB keyframe
// parsed, never rendered/acked": `_contentAppliedSeq` advances even though nothing actually
// settled, so folding it into the progress mark made the probe blind to exactly that stall.
test('the sweep uses the ACKED seq (_stateSyncBaseline.seq) as appliedSeq, never _contentAppliedSeq', () => {
  const fs = require('node:fs');
  const runtime14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js'), 'utf8');
  const fnStart = runtime14.indexOf('function _terminalApplyPipelineStallSweep');
  const fnEnd = runtime14.indexOf('\n}', fnStart) + 2;
  const body = runtime14.slice(fnStart, fnEnd);
  assert.match(body, /appliedSeq\s*=\s*Number\(s\._stateSyncBaseline\?\.seq \|\| 0\)/);
  assert.ok(!body.includes('_contentAppliedSeq'), 'the sweep must not reference _contentAppliedSeq');
});

test('probe unit case: parsed-but-never-acked keyframe (receivedSeq advances, acked appliedSeq frozen, queueRunning) reports at 5s', () => {
  const probe = ApplyStall.createApplyPipelineStallProbe();
  // appliedSeq here models the ACKED seq only -- frozen even though a real implementation's
  // _contentAppliedSeq would have advanced on parse completion. receivedSeq keeps climbing
  // (frames keep arriving/parsing), queueRunning stays true (the queue is still "processing"
  // the unacked frame) -- this is the exact shape the old _contentAppliedSeq-folded progress
  // mark was blind to.
  assert.deepEqual(probe.observe({ receivedSeq: 10, appliedSeq: 0, queueDepth: 1, queueRunning: true }, T0), { action: 'none', stalledMs: 0 });
  assert.deepEqual(probe.observe({ receivedSeq: 11, appliedSeq: 0, queueDepth: 1, queueRunning: true }, T0 + 4999), { action: 'none', stalledMs: 4999 });
  assert.deepEqual(
    probe.observe({ receivedSeq: 12, appliedSeq: 0, queueDepth: 1, queueRunning: true }, T0 + 5000),
    { action: 'report', stalledMs: 5000, reports: 1 },
  );
});

// Settlement dispositions (including 'superseded') are tracked per-session so the
// diag can report supersededCount/appliedCount since the last report.
test('runtime-14.js defines _stampStateSyncSettlement and reads the settled-disposition fields', () => {
  const fs = require('node:fs');
  const runtime14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js'), 'utf8');
  assert.match(runtime14, /function _stampStateSyncSettlement\s*\(/);
  assert.match(runtime14, /_stateSyncLastSettledDisposition/);
  assert.match(runtime14, /_stateSyncSettledCounts/);
});

test('runtime-16.js stamps _stateSyncLastSettledSeq and calls _stampStateSyncSettlement on every terminal disposition', () => {
  const fs = require('node:fs');
  const runtime16 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
  const start = runtime16.indexOf('async function _settleStateSyncTerminalDisposition');
  assert.notEqual(start, -1);
  const end = runtime16.indexOf('\n}', start);
  const body = runtime16.slice(start, end);
  assert.match(body, /_stateSyncLastSettledSeq/);
  assert.match(body, /_stampStateSyncSettlement\(s, msg, disposition\)/);
});

// lib/client-diag-handler.js's generic client-diag intake branch keeps at most 24
// detail keys and only number/boolean/string/array-of-string values -- a nested object value is
// silently DROPPED. The diag details literal must therefore be flat (no nested object literals)
// and carry exactly the flattened key set the server actually persists.
// pendingFrameStage/leaseTargetSeq/mutationKind were dropped to make room for
// lastSettled/supersededCount/appliedCount while staying at exactly 24 keys.
test('the stall diag details object is flat (no nested objects) and carries the flattened key set', () => {
  const fs = require('node:fs');
  const runtime14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js'), 'utf8');
  const fnStart = runtime14.indexOf('function _terminalApplyPipelineStallSweep');
  assert.notEqual(fnStart, -1, 'sweep function not found');
  const detailsStart = runtime14.indexOf('details: {', fnStart);
  assert.notEqual(detailsStart, -1, 'details literal not found');
  const braceStart = runtime14.indexOf('{', detailsStart);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < runtime14.length; i++) {
    if (runtime14[i] === '{') depth++;
    else if (runtime14[i] === '}') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.notEqual(end, -1, 'unterminated details literal');
  const block = runtime14.slice(braceStart, end);
  const inner = block.slice(1, -1); // strip the outer { }
  assert.doesNotMatch(inner, /:\s*\{/, 'details must contain no nested object literal');
  for (const forbidden of [
    'pendingFrame:', 'queue: {', 'recovery: {', 'supervisor: {', 'lease: {', 'mutations: {',
    'keyframeRequest', 'leaseTargetSeq', 'mutationKind', 'pendingFrameStage', 'heal:', 'heals:',
  ]) {
    assert.ok(!inner.includes(forbidden), `details must not contain "${forbidden}"`);
  }
  // Delivery-path reset (priority 1): 'leaseState' dropped -- its only source,
  // _stateSyncAtomicLeases, is deleted (it was always undefined; createAtomicEnvelopeLeaseController
  // no longer exists on window.StateSyncClient).
  const expectedKeys = [
    'action', 'stalledMs', 'reports', 'gate', 'receivedSeq', 'appliedSeq', 'settledSeq',
    'applyStartedAgeMs',
    'pendingFrameSeq', 'lastSettled', 'supersededCount', 'appliedCount',
    'recoveryReason', 'recoveryAgeMs',
  ];
  assert.equal(expectedKeys.length, 14);
  for (const key of expectedKeys) {
    // shorthand properties (e.g. `heal,` for `heal: heal`) as well as `key: value` forms.
    assert.match(inner, new RegExp(`\\b${key}\\s*[:,]`), `details must contain key "${key}"`);
  }
});

test('the settled-disposition counters reset after each report so each row counts since the last report', () => {
  const fs = require('node:fs');
  const runtime14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js'), 'utf8');
  const fnStart = runtime14.indexOf('function _terminalApplyPipelineStallSweep');
  const fnBody = runtime14.slice(fnStart);
  const sendAt = fnBody.indexOf('send({');
  const afterSend = fnBody.slice(sendAt);
  assert.match(afterSend, /_stateSyncSettledCounts\s*=\s*\{\s*\}/, 'settled counts must reset after the diag is sent');
});

test('the apply-stall script tag precedes the runtime-14 script tag', () => {
  // runtime-14.js is inlined by readDashboardClientSource (EXTRACTED_SOURCE_RE), replacing its
  // <script src="..."> tag with a data-test-inlined-src marker at the same position -- assert
  // against the raw index.html instead so both markers are literal script tags.
  const fs = require('node:fs');
  const rawHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const stallTag = rawHtml.search(/<script src="js\/terminal-apply-stall\.js(\?v=[^"]*)?"><\/script>/);
  const runtime14Tag = rawHtml.search(/<script src="js\/terminal\/runtime-14\.js(\?v=[^"]*)?"><\/script>/);
  assert.ok(stallTag >= 0 && stallTag < runtime14Tag, `stallTag=${stallTag} runtime14Tag=${runtime14Tag}`);
});

// The delivery-path reset: the sweep is now reachable for
// every session with a term (no more supervisor.currentAgeMs/candidatePresent gate) and no
// longer reads the apply supervisor's queue/mutation snapshots. These tests actually EXECUTE the
// extracted sweep in a vm context (not just source-pattern assertions) against a real
// TerminalApplyStall probe, so a reintroduced heal/reactivation call would throw
// ReferenceError (nothing in the harness defines a reactivation/keyframe global) rather than
// pass silently.
function loadSweepHarness(opts) {
  const o = opts || {};
  const sweepSource = extractFunctionSource(html, '_terminalApplyPipelineStallSweep', { kind: 'function' }).text;
  const sent = [];
  const context = {
    window: { TerminalApplyStall: require('../public/js/terminal-apply-stall') },
    document: { hidden: o.hidden === true, visibilityState: o.hidden === true ? 'hidden' : 'visible' },
    state: { activeTab: o.activeTab === undefined ? 's1' : o.activeTab },
    send: (msg) => { sent.push(msg); },
  };
  vm.createContext(context);
  vm.runInContext(
    `${sweepSource}\nthis.sweep = _terminalApplyPipelineStallSweep;`,
    context,
    { filename: path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-14.js') },
  );
  return { sweep: context.sweep, sent, context };
}

test('receivedSeq advancing while the acked seq (baseline.seq) is frozen ships exactly one rate-limited diag and requests no reactivation', () => {
  const { sweep, sent } = loadSweepHarness();
  const T0 = 1000000;
  const s = { _id: 's1', term: {}, _stateSyncLastReceivedSeq: 5, _stateSyncBaseline: { seq: 0 } };
  sweep(s, T0);
  assert.equal(sent.length, 0, 'no report before a real backlog is observed');
  s._stateSyncLastReceivedSeq = 6;
  sweep(s, T0 + 4999);
  assert.equal(sent.length, 0, 'no report before the 5s stall threshold');
  sweep(s, T0 + 5000);
  assert.equal(sent.length, 1, 'exactly one report at the 5s threshold');
  assert.equal(sent[0].type, 'client-diag');
  assert.equal(sent[0].event, 'state-sync-apply-pipeline-stalled');
  assert.equal(sent[0].details.action, 'report');
  assert.equal(sent[0].details.receivedSeq, 6);
  assert.equal(sent[0].details.appliedSeq, 0);
  // rate-limited: no repeat report immediately after, even though receivedSeq keeps advancing
  s._stateSyncLastReceivedSeq = 7;
  sweep(s, T0 + 5100);
  assert.equal(sent.length, 1, 'the probe must not send a second report inside its report-every window');
});

test('receivedSeq and the acked seq both advancing together ships nothing', () => {
  const { sweep, sent } = loadSweepHarness();
  const T0 = 1000000;
  const s = { _id: 's1', term: {} };
  for (let i = 0; i < 6; i++) {
    s._stateSyncLastReceivedSeq = 5 + i;
    s._stateSyncBaseline = { seq: 5 + i };
    sweep(s, T0 + i * 4000);
  }
  assert.equal(sent.length, 0, 'progress every tick must never stall');
});

test('a hidden document skips every session, even with a real backlog', () => {
  const { sweep, sent } = loadSweepHarness({ hidden: true });
  const T0 = 1000000;
  const s = { _id: 's1', term: {}, _stateSyncLastReceivedSeq: 5, _stateSyncBaseline: { seq: 0 } };
  sweep(s, T0);
  s._stateSyncLastReceivedSeq = 6;
  sweep(s, T0 + 5000);
  assert.equal(sent.length, 0, 'a hidden document must never report a stall');
});

test('a background (inactive, non-split-visible) tab is treated as hidden and skipped', () => {
  const { sweep, sent } = loadSweepHarness({ activeTab: 'some-other-session' });
  const T0 = 1000000;
  const s = { _id: 's1', term: {}, _stateSyncLastReceivedSeq: 5, _stateSyncBaseline: { seq: 0 } };
  sweep(s, T0);
  s._stateSyncLastReceivedSeq = 6;
  sweep(s, T0 + 5000);
  assert.equal(sent.length, 0, 'an inactive tab not visible in a split must never report a stall');
});

test('a session with no term is skipped entirely (no probe allocated, nothing sent)', () => {
  const { sweep, sent } = loadSweepHarness();
  const T0 = 1000000;
  const s = { _id: 's1', term: null, _stateSyncLastReceivedSeq: 5, _stateSyncBaseline: { seq: 0 } };
  sweep(s, T0);
  s._stateSyncLastReceivedSeq = 6;
  sweep(s, T0 + 5000);
  assert.equal(sent.length, 0);
  assert.equal(s._stateSyncApplyStallProbe, undefined);
});

test('the reaper (_reapStateSyncApplySupervisors) is unconditional: calls the sweep for every session with a term, no supervisor-snapshot gate', () => {
  const reapStart = html.indexOf('function _reapStateSyncApplySupervisors');
  const reapEnd = html.indexOf('\n}', reapStart);
  const reapBody = html.slice(reapStart, reapEnd);
  assert.match(reapBody, /_terminalApplyPipelineStallSweep\(s, nowMs\)/);
  assert.ok(!reapBody.includes('_terminalApplySupervisor'), 'the reaper must not look up the apply supervisor any more');
  assert.ok(!reapBody.includes('candidatePresent'), 'the dead candidatePresent gate must be gone');
  assert.ok(!reapBody.includes('currentAgeMs'), 'the dead currentAgeMs gate must be gone');
});

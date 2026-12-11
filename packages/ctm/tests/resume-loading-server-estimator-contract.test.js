'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readSessionCreateSource } = require('./helpers/session-create-source');
const { readLogicalSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
// file-size cap: server.js is the split loader; read its PRE-SPLIT logical program and append
// the moved session-create module text, exactly as tests/helpers/session-create-source.js composed it.
const server = `${readLogicalSource('packages/ctm/server.js')}\n${readSessionCreateSource()}`;
// The whole prepared-create
// orchestration moved out of server.js into lib/session-create/prepared.js, and the provider step
// that stamps the estimate onto the session lives in lib/session-create/provider-process.js. Both
// are read explicitly because the composed server text concatenates server.js with the OTHER
// five session-create modules -- prepared.js is deliberately not among them.
const prepared = fs.readFileSync(path.join(root, 'lib', 'session-create', 'prepared.js'), 'utf8');
const providerProcess = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'session-create', 'provider-process.js')));
const coordinator = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'resume-session-coordinator.js')));

test('launch preparation obtains ETA history through the read pool before spawning', () => {
  assert.match(server, /readResumeReadyHistory/);
  // The estimate is computed in the prepared-create body (lib/session-create/prepared.js), only
  // for a plan that actually carries a resume.
  assert.match(prepared, /if \(result\.plan\.resume\) \{[\s\S]{0,400}_resumeReadyEstimator\.estimate\(/);
  assert.doesNotMatch(server, /dbModule\.(?:get|all).*resume-ready/);
});

test('the estimate rides on the create MESSAGE, never written onto the pool\'s frozen launch plan', () => {
  // lib/launch-plan-pool.js's deepFreezePlan() deep-freezes every plan before it is returned, and
  // lib/session-create/identity.js verifies the plan by IDENTITY against server.js's
  // `_trustedLaunchPlans`. `result.plan.resumeReadyEstimate = ...` therefore used to throw
  // "TypeError: Cannot add property resumeReadyEstimate, object is not extensible" in this
  // strict-mode module on every resume create, and a defensive copy would fail the trusted-plan
  // check. The estimate has to travel on the message instead.
  assert.doesNotMatch(prepared, /plan\.resumeReadyEstimate\s*=/);
  assert.doesNotMatch(providerProcess, /preparedLaunchPlan\.resumeReadyEstimate/);
  assert.match(prepared, /preparedMsg\._resumeReadyEstimate = resumeReadyEstimate;/);
  assert.match(providerProcess, /session\._resumeReadyEstimate = msg\._resumeReadyEstimate \|\| null;/);
});

test('coordinator and ready telemetry receive the same server-owned estimate', () => {
  assert.match(coordinator, /etaMs:\s*info\.etaMs/);
  assert.match(coordinator, /etaP90Ms:\s*info\.etaP90Ms/);
  assert.match(coordinator, /etaSource:\s*info\.etaSource/);
  assert.match(providerProcess, /_resumeLifecycleCoordinator\.begin\(session,[\s\S]{0,1000}_resumeReadyEstimate/);
  assert.match(server, /predictedEtaMs:\s*Number\(session\._resumeReadyEstimate\?\.etaMs/);
  assert.match(server, /etaSource:\s*String\(session\._resumeReadyEstimate\?\.etaSource/);
});

// ---- [resume-prep] pre-spawn timing (folded here from its own file: test-file-count ceiling) ----

// @test-inputs: ../lib/session-create/resume-prep-timing.js ../lib/session-create/provider-process/parts/01-read-codex.js ../lib/session-create/provider-process/parts/01b-prepare-steps.js ../lib/agent-bundle/spawn.js ../lib/env-flags.js

// The `[resume-prep]` line's formatter and its one-per-restore gate.
//
// Tier: UNIT. No server boot, no port, no PTY, no DB. The formatter/timer is driven with an injected
// clock, and the gate is proved through the REAL `prepareProviderSession` on the one path that needs
// no dependency at all (the durable-generation refusal), so "exactly one line for a restore, none
// for a fresh create" is asserted against production code rather than a copy of its condition.


const timing = require('../lib/session-create/resume-prep-timing');

const PREFIX = '[resume-prep] ';

// A deterministic clock: the test advances `clock` between operations, exactly like wall time.
function withClock() {
  let clock = 1_000;
  return {
    now: () => clock,
    advance(ms) { clock += ms; },
  };
}

test('a timer that never marks a step prints every step as -1 and all of totalMs as other', () => {
  const c = withClock();
  const timer = timing.createResumePrepTimer(c.now);
  c.advance(37);

  assert.equal(timing.formatResumePrepLine('abcdef1234567890', timer),
    '[resume-prep] id=abcdef12 totalMs=37 queueAttemptMs=-1 queueLaunchMs=-1 seedMs=-1 '
    + 'leadGateMs=-1 leadRouteMs=-1 pinBackfillMs=-1 subagentPickMs=-1 spawnBundleMs=-1 '
    + 'pluginTreeMs=-1 bundleResolveMs=-1 trustMs=-1 other=37');
});

test('each mark is the wall time since the previous mark, and other is totalMs minus their sum', () => {
  const c = withClock();
  const timer = timing.createResumePrepTimer(c.now);

  c.advance(120); assert.equal(timer.mark('queueAttemptMs'), 120);
  c.advance(4); assert.equal(timer.mark('queueLaunchMs'), 4);
  c.advance(2600); assert.equal(timer.mark('seedMs'), 2600);
  c.advance(9); timer.mark('leadGateMs');
  c.advance(1531); timer.mark('subagentPickMs');
  c.advance(5); // sync tail work between the last await and the emission point

  const line = timing.formatResumePrepLine('deadbeefcafe', timer);
  assert.equal(line, '[resume-prep] id=deadbeef totalMs=4269 queueAttemptMs=120 queueLaunchMs=4 '
    + 'seedMs=2600 leadGateMs=9 leadRouteMs=-1 pinBackfillMs=-1 subagentPickMs=1531 spawnBundleMs=-1 '
    + 'pluginTreeMs=-1 bundleResolveMs=-1 trustMs=-1 other=5');
});

test('a skipped step stays -1 while its neighbours keep their own deltas', () => {
  const c = withClock();
  const timer = timing.createResumePrepTimer(c.now);

  c.advance(70); timer.mark('seedMs');
  c.advance(11); timer.mark('spawnBundleMs');

  const line = timing.formatResumePrepLine('c0ffee', timer);
  assert.match(line, /seedMs=70 /);
  assert.match(line, /spawnBundleMs=11 /);
  assert.match(line, /leadRouteMs=-1/);
  assert.match(line, /pinBackfillMs=-1/);
  assert.match(line, /other=0/);
});

test('the line carries exactly one prefix, an 8-char id and every field in the brief order', () => {
  const c = withClock();
  const line = timing.formatResumePrepLine('', timing.createResumePrepTimer(c.now)).slice(PREFIX.length);
  const keys = line.split(' ').map((pair) => pair.split('=')[0]);

  assert.equal((line.match(/\[resume-prep\]/g) || []).length, 0, 'the prefix is stripped for this check');
  assert.deepEqual(keys, ['id', 'totalMs', ...timing.RESUME_PREP_STEPS, ...timing.RESUME_PREP_SUBSTEPS, 'other']);
  assert.equal(line.split(' ')[0], 'id=');
});

test('the flag gate is default-ON, and 0 turns the line off', (t) => {
  const saved = process.env.CTM_RESUME_SPAN_TELEMETRY;
  t.after(() => {
    if (saved === undefined) delete process.env.CTM_RESUME_SPAN_TELEMETRY;
    else process.env.CTM_RESUME_SPAN_TELEMETRY = saved;
  });

  const timer = timing.createResumePrepTimer(() => 0);
  const printed = [];
  const original = console.log;
  console.log = (...args) => { printed.push(args.join(' ')); };
  t.after(() => { console.log = original; });

  delete process.env.CTM_RESUME_SPAN_TELEMETRY;
  assert.equal(timing.resumePrepTelemetryEnabled(), true);
  assert.equal(timing.logResumePrepLine('id1', timer), true);

  process.env.CTM_RESUME_SPAN_TELEMETRY = '0';
  assert.equal(timing.resumePrepTelemetryEnabled(), false);
  assert.equal(timing.logResumePrepLine('id1', timer), false);

  assert.equal(printed.length, 1, 'exactly one line was printed, and only while the flag was on');
  assert.ok(printed[0].startsWith(PREFIX));
});

test('a non-restore create has no timer, so nothing is printed', () => {
  const printed = [];
  const original = console.log;
  console.log = (...args) => { printed.push(args.join(' ')); };
  try {
    assert.equal(timing.logResumePrepLine('id1', null), false);
  } finally { console.log = original; }
  assert.deepEqual(printed, []);
});

test('withResumePrepTiming threads a timer only into a restore, prints one line per exit and rethrows', async (t) => {
  const saved = process.env.CTM_RESUME_SPAN_TELEMETRY;
  t.after(() => {
    if (saved === undefined) delete process.env.CTM_RESUME_SPAN_TELEMETRY;
    else process.env.CTM_RESUME_SPAN_TELEMETRY = saved;
  });
  delete process.env.CTM_RESUME_SPAN_TELEMETRY;

  const printed = [];
  const original = console.log;
  console.log = (...args) => { printed.push(args.join(' ')); };
  t.after(() => { console.log = original; });

  const seen = [];
  const timed = timing.withResumePrepTiming(async (state, timer) => {
    seen.push({ id: state.id, restored: timer !== null });
    if (state.boom) throw new Error('prep refused');
    return state.id + ':' + (timer ? 'timed' : 'untimed');
  });

  assert.equal(await timed({ id: 'aaaa1111', msg: { _isRestore: true } }), 'aaaa1111:timed');
  assert.equal(await timed({ id: 'bbbb2222', msg: {} }), 'bbbb2222:untimed');
  await assert.rejects(() => timed({ id: 'cccc3333', msg: { _isRestore: true }, boom: true }), /prep refused/);

  assert.deepEqual(seen, [
    { id: 'aaaa1111', restored: true },
    { id: 'bbbb2222', restored: false },
    { id: 'cccc3333', restored: true },
  ]);
  const lines = printed.filter((line) => line.startsWith(PREFIX));
  assert.equal(lines.length, 2, 'one line for each restore create — including the one that threw — and none for the fresh create');
  assert.match(lines[0], /^\[resume-prep\] id=aaaa1111 /);
  assert.match(lines[1], /^\[resume-prep\] id=cccc3333 /);
});

test('prepareProviderSession prints exactly one [resume-prep] line for a restore and none for a fresh create', async () => {
  // The durable-generation refusal is the earliest exit of the prep chain and touches no dependency,
  // so an empty dep getter is enough to drive the REAL seam through its wrapper.
  const providerProcess = require('../lib/session-create/provider-process');
  providerProcess.configure(() => ({}));

  const saved = process.env.CTM_RESUME_SPAN_TELEMETRY;
  delete process.env.CTM_RESUME_SPAN_TELEMETRY;
  const printed = [];
  const original = console.log;
  console.log = (...args) => { printed.push(args.join(' ')); };
  try {
    const refusal = { handled: true, result: null };
    assert.deepEqual(await providerProcess.prepareProviderSession(
      { id: 'abcdef1234567890', msg: { _isRestore: true }, preparedLaunchPlan: { generation: 0 } }), refusal);
    assert.deepEqual(await providerProcess.prepareProviderSession(
      { id: 'abcdef1234567890', msg: {}, preparedLaunchPlan: { generation: 0 } }), refusal);
  } finally {
    console.log = original;
    if (saved === undefined) delete process.env.CTM_RESUME_SPAN_TELEMETRY;
    else process.env.CTM_RESUME_SPAN_TELEMETRY = saved;
  }

  const lines = printed.filter((line) => line.startsWith(PREFIX));
  assert.equal(lines.length, 1, 'one line for the restore, none for the fresh create');
  assert.match(lines[0], /^\[resume-prep\] id=abcdef12 totalMs=\d+ queueAttemptMs=-1 queueLaunchMs=-1 seedMs=-1 leadGateMs=-1 leadRouteMs=-1 pinBackfillMs=-1 subagentPickMs=-1 spawnBundleMs=-1 pluginTreeMs=-1 bundleResolveMs=-1 trustMs=-1 other=\d+$/);
});

test('the spawnBundle SUB-spans print after their parent and never enter the other sum', () => {
  const c = withClock();
  const timer = timing.createResumePrepTimer(c.now);

  c.advance(100); timer.mark('spawnBundleMs');
  c.advance(30); timer.mark('pluginTreeMs');
  c.advance(40); timer.mark('bundleResolveMs');
  c.advance(50); timer.mark('trustMs');
  c.advance(7);

  const line = timing.formatResumePrepLine('subspan1', timer);
  assert.equal(line, '[resume-prep] id=subspan1 totalMs=227 queueAttemptMs=-1 queueLaunchMs=-1 '
    + 'seedMs=-1 leadGateMs=-1 leadRouteMs=-1 pinBackfillMs=-1 subagentPickMs=-1 spawnBundleMs=100 '
    + 'pluginTreeMs=30 bundleResolveMs=40 trustMs=50 other=127');
  // The arithmetic, stated twice: `other` is totalMs minus the MAIN steps only. Were the sub-spans
  // (30+40+50) also summed it would read 227 − 100 − 120 = 7, so 127 is the discriminating value.
  assert.equal(Number(/(^| )other=(\d+)/.exec(line)[2]), 127);
});

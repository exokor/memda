'use strict';

// The level-triggered
// lane-resume step (lib/program/watchdog-lane-resume.js). Unit-level with an injected clock, stub
// liveness and a stub resume — no server, no DB.

const test = require('node:test');
const assert = require('node:assert');
const {
  createLaneResumeStep, laneResumeNudgeText, LANE_AUTO_RESUME_MAX,
} = require('../lib/program/watchdog-lane-resume');

const ACTOR = 'system:lane-survival';
const OFF_FLAGS = { boolFlag: () => true };

function lane(over = {}) {
  return { ticketId: 'tkt-1', programId: 'p1', slug: 'lane-one', ctmSessionId: 'sess-1', machineId: '', ended: null, modelChoice: null, ...over };
}

function step(over = {}) {
  const calls = { resume: [], nudge: [] };
  const deps = {
    listLiveLanes: () => [lane()],
    livenessFor: () => ({ state: 'absent' }),
    resumeLane: (l, opts) => { calls.resume.push({ lane: l, opts }); return Promise.resolve({ ok: true, state: 'relaunched' }); },
    store: { latestReports: () => [{ state: 'working', summary: 'ok' }] },
    now: () => 1_000_000,
    log: () => {},
    bootRestoreSettled: () => true,
    bootCause: { kind: 'crash' },
    bootAt: '2026-12-05T00:00:00.000Z',
    canonicalMachineId: 'box-1',
    inFlightIds: [],
    submitPrompt: (p) => { calls.nudge.push(p); return Promise.resolve(true); },
    flags: OFF_FLAGS,
    ...over,
  };
  return { s: createLaneResumeStep(deps), calls };
}

test('an absent local lane is resumed with actor system:lane-survival after settle', async () => {
  const { s, calls } = step();
  const out = await s.run(1_000_000);
  assert.equal(out.ran, true);
  assert.deepEqual(out.resumed, ['tkt-1']);
  assert.equal(calls.resume.length, 1);
  assert.equal(calls.resume[0].opts.actor, ACTOR);
});

test('nothing runs before bootRestoreSettled()', async () => {
  const { s, calls } = step({ bootRestoreSettled: () => false });
  const out = await s.run(1_000_000);
  assert.equal(out.ran, false);
  assert.equal(out.pending, true);
  assert.equal(calls.resume.length, 0);
});

test('ended, remote, adopted and live lanes are never touched', async () => {
  const lanes = [
    lane({ ticketId: 'ended', ended: true }),
    lane({ ticketId: 'remote', machineId: 'other-box' }),
    lane({ ticketId: 'adopted', modelChoice: { source: 'adopted' } }),
    lane({ ticketId: 'live', ctmSessionId: 'sess-live' }),
  ];
  const { s, calls } = step({ listLiveLanes: () => lanes, livenessFor: (id) => ({ state: id === 'sess-live' ? 'live' : 'absent' }) });
  const out = await s.run(1_000_000);
  assert.deepEqual(out.resumed, []);
  assert.equal(calls.resume.length, 0);
  assert.ok(out.skipped.includes('remote') && out.skipped.includes('adopted'));
});

test('a marker.inFlight lane is nudged exactly once per boot; an idle lane is woken with no nudge', async () => {
  const lanes = [lane({ ticketId: 'inflight', ctmSessionId: 'sess-inflight' }), lane({ ticketId: 'idle', ctmSessionId: 'sess-idle' })];
  const { s, calls } = step({
    listLiveLanes: () => lanes,
    livenessFor: () => ({ state: 'parked' }),
    store: { latestReports: () => [{ state: 'working', summary: 's' }] },
    inFlightIds: ['sess-inflight'],
  });
  await s.run(1_000_000);
  await s.run(1_000_060); // a second tick must not nudge again
  const nudgedFor = calls.nudge.map((p) => p.sessionId);
  assert.deepEqual(nudgedFor, ['sess-inflight']);
  const text = calls.nudge[0].text;
  assert.match(text, /CTM on this machine restarted at 2026-12-05T00:00:00\.000Z \(crash\)/);
  assert.match(text, /Your lane lane-one was working/);
});

test('a lane whose latest report is progress is nudged even with no inFlight marker', async () => {
  const { s, calls } = step({ store: { latestReports: () => [{ state: 'progress', summary: 'x' }] } });
  await s.run(1_000_000);
  assert.equal(calls.nudge.length, 1);
});

test('the 4th resume within 60 min is not made and the lane is capped', async () => {
  const { s, calls } = step({ maxResumes: LANE_AUTO_RESUME_MAX });
  for (let i = 0; i < 5; i += 1) await s.run(1_000_000 + i * 1000);
  assert.equal(calls.resume.length, 3, 'only LANE_AUTO_RESUME_MAX resumes are made');
  assert.deepEqual(s.cappedLanes(), ['tkt-1']);
});

test('the cap is a sliding window — a resume after the window is allowed again', async () => {
  const { s, calls } = step();
  await s.run(0);
  await s.run(1);
  await s.run(2);
  await s.run(3_600_001); // window passed; attempts pruned
  assert.equal(calls.resume.length, 4);
  assert.deepEqual(s.cappedLanes(), []);
});

test('flag off disables the step entirely', async () => {
  const { s, calls } = step({ flags: { boolFlag: () => false } });
  const out = await s.run(1_000_000);
  assert.equal(out.reason, 'flag_off');
  assert.equal(calls.resume.length, 0);
});

test('laneResumeNudgeText bounds the summary to 300 chars', () => {
  const text = laneResumeNudgeText({ at: 'T', cause: 'crash', slug: 'x', stage: 'working', state: 'progress', summary: 'y'.repeat(500) });
  assert.ok(text.includes('y'.repeat(300)));
  assert.ok(!text.includes('y'.repeat(301)));
});

test('a livenessFor that throws skips that lane and never aborts the tick', async () => {
  const lanes = [lane({ ticketId: 'boom', ctmSessionId: 'sess-boom' }), lane({ ticketId: 'ok', ctmSessionId: 'sess-ok' })];
  const { s, calls } = step({
    listLiveLanes: () => lanes,
    livenessFor: (id) => { if (id === 'sess-boom') throw new Error('liveness down'); return { state: 'absent' }; },
  });
  const out = await s.run(1_000_000);
  assert.equal(out.ran, true);
  assert.deepEqual(out.resumed, ['ok']);
  assert.equal(calls.resume.length, 1);
});

test('a stageFor that throws degrades the nudge text but still delivers the nudge', async () => {
  const { s, calls } = step({
    listLiveLanes: () => [lane({ ticketId: 'inflight', ctmSessionId: 'sess-inflight' })],
    livenessFor: () => ({ state: 'parked' }),
    inFlightIds: ['sess-inflight'],
    stageFor: () => { throw new Error('stage read failed'); },
  });
  await s.run(1_000_000);
  assert.equal(calls.nudge.length, 1);
  assert.match(calls.nudge[0].text, /Your lane lane-one was working/);
});

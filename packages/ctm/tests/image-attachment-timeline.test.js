'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createAttachmentTimeline } = require('../lib/image-attachment-timeline');

function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, advance(ms) { t += ms; } };
}

test('attachment-timeline: happy path emits exactly one row with the full stage breakdown', () => {
  const clock = fakeClock(1_000_000);
  const rows = [];
  const timeline = createAttachmentTimeline({ now: clock.now, recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }) });

  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1', provider: 'claude', ordinal: 1 });
  clock.advance(50); // ready -> first delivery attempt
  timeline.onDeliveryBegin({ sessionId: 's1', attachmentId: 'a1', retried: false });
  clock.advance(120); // delivery_pending -> ack confirmed
  const row = timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'attached', ackSource: 'mirror' });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'image-timeline');
  assert.equal(row.attachmentId, 'a1');
  assert.equal(row.provider, 'claude');
  assert.equal(row.ordinal, 1);
  assert.equal(row.uploadMs, null, 'uploadMs is not measured server-side (documented deviation)');
  assert.equal(row.deliveryMs, 50);
  assert.equal(row.ackMs, 120);
  assert.equal(row.totalMs, 170);
  assert.equal(row.ackSource, 'mirror');
  assert.equal(row.outcome, 'attached');
  assert.equal(row.retries, 0);
  assert.deepEqual(row.waitReasons, []);
});

test('attachment-timeline: onTerminal is idempotent -- only the FIRST terminal call emits a row', () => {
  const clock = fakeClock(0);
  const rows = [];
  const timeline = createAttachmentTimeline({ now: clock.now, recordDiagnostic: (sessionId, event, details) => rows.push(details) });
  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1' });
  timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'attached' });
  timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'failed' }); // should be a no-op
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'attached');
});

test('attachment-timeline: waitReasons accumulate distinct reasons with total ms, retries counted', () => {
  const clock = fakeClock(0);
  const rows = [];
  const timeline = createAttachmentTimeline({ now: clock.now, recordDiagnostic: (sessionId, event, details) => rows.push(details) });
  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1' });
  timeline.onWaitSample('a1', 'provider_busy', 1000);
  timeline.onWaitSample('a1', 'provider_busy', 500);
  timeline.onWaitSample('a1', 'approval_open', 2000);
  timeline.onWaitSample('a1', 'none', 999); // 'none' is not a wait reason -- ignored
  timeline.onDeliveryBegin({ sessionId: 's1', attachmentId: 'a1', retried: false });
  timeline.onDeliveryBegin({ sessionId: 's1', attachmentId: 'a1', retried: true }); // one retry
  const row = timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'attached' });
  assert.equal(row.retries, 1);
  assert.deepEqual(
    row.waitReasons.sort((a, b) => a.reason.localeCompare(b.reason)),
    [{ reason: 'approval_open', ms: 2000 }, { reason: 'provider_busy', ms: 1500 }],
  );
});

test('attachment-timeline: a draft that never reaches delivery_pending (e.g. removed while ready) has null deliveryMs/ackMs', () => {
  const clock = fakeClock(0);
  const rows = [];
  const timeline = createAttachmentTimeline({ now: clock.now, recordDiagnostic: (sessionId, event, details) => rows.push(details) });
  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1' });
  clock.advance(30);
  const row = timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'orphaned', reason: 'removed by user' });
  assert.equal(row.deliveryMs, null);
  assert.equal(row.ackMs, null);
  assert.equal(row.totalMs, 30);
  assert.equal(row.outcome, 'orphaned');
  assert.equal(row.reason, 'removed by user');
});

test('attachment-timeline: onTerminal with an unrecognized outcome is ignored', () => {
  const rows = [];
  const timeline = createAttachmentTimeline({ recordDiagnostic: (sessionId, event, details) => rows.push(details) });
  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1' });
  const result = timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'ready' });
  assert.equal(result, null);
  assert.equal(rows.length, 0);
});

test('attachment-timeline: submitted is a real terminal outcome while canary identity is retained', () => {
  const rows = [];
  const timeline = createAttachmentTimeline({ recordDiagnostic: (_sid, _event, row) => rows.push(row) });
  timeline.onCreated({ sessionId: 'session-real', attachmentId: 'att-real', provider: 'claude', ordinal: 1 });
  const submitted = timeline.onTerminal({
    sessionId: 'session-real', attachmentId: 'att-real', outcome: 'submitted', reason: 'prompt_submitted',
  });
  assert.equal(submitted.outcome, 'submitted');
  assert.equal(rows.length, 1);

  timeline.onCreated({
    sessionId: '__ctm_image_canary__:test', attachmentId: 'att-canary', provider: 'canary', ordinal: 1,
  });
  const canary = timeline.onTerminal({
    sessionId: '__ctm_image_canary__:test', attachmentId: 'att-canary', outcome: 'attached',
  });
  assert.equal(canary.provider, 'canary');
  assert.match(canary.sessionId, /__ctm_image_canary__/);
});

test('attachment-timeline: terminal SLI includes observer probe-shape counts', () => {
  const rows = [];
  const timeline = createAttachmentTimeline({ recordDiagnostic: (_sid, _event, row) => rows.push(row), now: () => 1000 });
  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1', provider: 'claude', ordinal: 1 });
  timeline.onProbe('a1', 'timedOut');
  timeline.onProbe('a1', 'missing');
  timeline.onProbe('a1', 'stale');
  timeline.onProbe('a1', 'live-negative');
  timeline.onProbe('a1', 'confirm');
  timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'unconfirmed', reason: 'observer_unavailable' });
  assert.deepEqual(rows[0].probeShapes, {
    timedOut: 1, missing: 1, stale: 1, liveNegative: 1, confirm: 1,
  });
});

test('attachment-timeline: getRecent returns most-recent-first, bounded by ringSize', () => {
  const timeline = createAttachmentTimeline({ ringSize: 2 });
  for (const id of ['a1', 'a2', 'a3']) {
    timeline.onCreated({ sessionId: 's1', attachmentId: id });
    timeline.onTerminal({ sessionId: 's1', attachmentId: id, outcome: 'attached' });
  }
  const recent = timeline.getRecent(10);
  assert.equal(recent.length, 2);
  assert.deepEqual(recent.map((r) => r.attachmentId), ['a3', 'a2']);
});

test('attachment-timeline: repeated onCreated for the same attachmentId (idempotent-create replay) keeps the original readyAt', () => {
  const clock = fakeClock(0);
  const rows = [];
  const timeline = createAttachmentTimeline({ now: clock.now, recordDiagnostic: (sessionId, event, details) => rows.push(details) });
  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1', provider: 'claude', ordinal: 1 });
  clock.advance(500);
  timeline.onCreated({ sessionId: 's1', attachmentId: 'a1', provider: 'claude', ordinal: 1 }); // replayed create
  clock.advance(10);
  const row = timeline.onTerminal({ sessionId: 's1', attachmentId: 'a1', outcome: 'attached' });
  assert.equal(row.totalMs, 510, 'readyAt is set once, not reset by the replayed create');
});

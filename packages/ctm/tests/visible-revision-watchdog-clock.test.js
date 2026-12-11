'use strict';

// The visible-revision watchdog used to age a boundary as
// `now() - row.stages.get(previousBoundary)`. When the previous boundary (`applied`) carried the
// CLIENT clock (the receipt path stamps it with the client's `clientAt`) while `at`/the row start
// were the server clock, `boundaryAgeMs` was taken against a skewed client clock and a
// `visible-revision-stall` row fired on nearly every keystroke. Each stage now also records the
// SERVER receive time of its own note, and the age is computed from those.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVisibleRevisionWatchdog } = require('../lib/visible-revision-watchdog');

// A loaded client host whose browser wall clock is skewed well behind the server's.
const CLIENT_SKEW_MS = -240_000;

// The shape under test: `mirror-revision`/`frame-sent` are stamped server-side, while
// the client receipts (`socket-received`/`apply-started`/`applied`) carry the client's `clientAt`.
function armAtServerTime(watchdog, interactionId, serverReceivedAt) {
  for (const stage of ['mirror-revision', 'frame-sent']) {
    watchdog.note({
      interactionId, sessionId: 'sess-a', clientId: 'client-1', stage, at: serverReceivedAt, serverReceivedAt,
    });
  }
  for (const stage of ['socket-received', 'apply-started', 'applied']) {
    watchdog.note({
      interactionId,
      sessionId: 'sess-a',
      clientId: 'client-1',
      stage,
      at: serverReceivedAt + CLIENT_SKEW_MS,
      serverReceivedAt,
    });
  }
}

test('a skewed client stamp is aged on the server clock, not the client clock', () => {
  // Swept 20 ms after the applied receipt (below the painted deadline of 50): no incident.
  {
    let now = 1000;
    const reports = [];
    const watchdog = createVisibleRevisionWatchdog({ now: () => now, report: (row) => reports.push(row) });
    armAtServerTime(watchdog, 'i-1', now);
    now = 1020;
    assert.deepEqual(watchdog.sweep(), []);
    assert.deepEqual(reports, [], 'a 20 ms old boundary is not a stall');
  }

  // The SAME client stamp, swept 200 ms later: one incident, aged 200 ms -- never the client skew.
  {
    let now = 1000;
    const reports = [];
    const watchdog = createVisibleRevisionWatchdog({ now: () => now, report: (row) => reports.push(row) });
    armAtServerTime(watchdog, 'i-1', now);
    now = 1200;
    const incidents = watchdog.sweep();
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].missingBoundary, 'painted');
    assert.equal(incidents[0].previousBoundary, 'applied');
    assert.equal(incidents[0].boundaryAgeMs, 200, 'aged from the server receive time, not the client stamp');
    assert.equal(incidents[0].ageMs, 200);
    assert.deepEqual(reports, incidents);
  }

  // A painted receipt arriving inside the deadline discharges the row with no incident at all.
  {
    let now = 1000;
    const reports = [];
    const watchdog = createVisibleRevisionWatchdog({ now: () => now, report: (row) => reports.push(row) });
    armAtServerTime(watchdog, 'i-1', now);
    now = 1020;
    watchdog.note({
      interactionId: 'i-1',
      sessionId: 'sess-a',
      clientId: 'client-1',
      stage: 'painted',
      at: now + CLIENT_SKEW_MS,
      serverReceivedAt: now,
    });
    assert.deepEqual(watchdog.sweep(), []);
    assert.deepEqual(reports, []);
    assert.deepEqual(watchdog.snapshot(), { pending: 0 });
  }
});

test('a stage with no serverReceivedAt falls back to the sweep clock (unchanged behaviour)', () => {
  let now = 100;
  const incidents = [];
  const watchdog = createVisibleRevisionWatchdog({ now: () => now, report: (row) => incidents.push(row) });
  for (const stage of ['mirror-revision', 'frame-sent', 'socket-received', 'apply-started', 'applied']) {
    watchdog.note({ interactionId: 'i-2', sessionId: 'sess-a', clientId: 'client-1', stage, at: now });
  }
  now = 300;
  const swept = watchdog.sweep();
  assert.equal(swept.length, 1);
  assert.equal(swept[0].missingBoundary, 'painted');
  assert.equal(swept[0].boundaryAgeMs, 200);
});

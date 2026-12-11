'use strict';

// server.js's
// _refreshStandupMaterializedSnapshot broadcasts data-changed('standup') only when the
// rebuilt snapshot's revision differs from the previously stored one — see
// snapshotRevisionChanged in lib/standup-incremental.js, which is the exact loop-guard
// predicate server.js gates the broadcast on. server.js itself can't be required in a unit
// test (it boots an HTTP server, DB, workers, etc. as side effects of module load), so this
// exercises the guard directly plus a harness that mirrors server.js's control flow: capture
// `previous`, build `next`, store it, broadcast iff snapshotRevisionChanged(previous, next).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { snapshotRevisionChanged, snapshotIndex, dataChangedMarksStandupDirty } = require('../lib/standup-incremental');

function snapshot(sessions, extra = {}) {
  return {
    generatedAt: extra.generatedAt || '2026-07-27T12:00:00.000Z',
    counts: extra.counts || { total: sessions.length },
    lanes: extra.lanes || [{ id: 'running', title: 'Running', sessions }],
    sessions,
  };
}

// Mirrors the control flow inside server.js's _refreshStandupMaterializedSnapshot: track the
// previously stored snapshot, and count a broadcast only when the rebuild's revision changed.
function makeRefreshHarness() {
  let previous = null;
  let broadcastCount = 0;
  const broadcastReasons = [];
  return {
    refresh(nextSnapshot) {
      if (snapshotRevisionChanged(previous, nextSnapshot)) {
        broadcastCount += 1;
        broadcastReasons.push('standup:refreshed');
      }
      previous = nextSnapshot;
    },
    get broadcastCount() { return broadcastCount; },
    get broadcastReasons() { return broadcastReasons; },
  };
}

describe('snapshotRevisionChanged', () => {
  it('reports a change when there is no previous snapshot (first rebuild)', () => {
    const next = snapshot([{ id: 's1', title: 'One', lane: 'running' }]);
    assert.equal(snapshotRevisionChanged(null, next), true);
  });

  it('reports no change when the rebuild reproduces byte-identical content', () => {
    const one = snapshot([{ id: 's1', title: 'One', lane: 'running' }]);
    const two = snapshot([{ id: 's1', title: 'One', lane: 'running' }]);
    assert.equal(snapshotRevisionChanged(one, two), false);
  });

  it('ignores volatile fields the revision hash already excludes (ageMs, relative activity evidence)', () => {
    const one = snapshot([{ id: 's1', title: 'One', lane: 'running', ageMs: 10, evidence: ['last activity just now'] }]);
    const two = snapshot([{ id: 's1', title: 'One', lane: 'running', ageMs: 999999, evidence: ['last activity 2h ago'] }]);
    assert.equal(snapshotRevisionChanged(one, two), false);
  });

  it('reports a change when a session is added, removed, or edited', () => {
    const base = snapshot([{ id: 's1', title: 'One', lane: 'running' }]);
    const added = snapshot([{ id: 's1', title: 'One', lane: 'running' }, { id: 's2', title: 'Two', lane: 'continue_later' }]);
    const edited = snapshot([{ id: 's1', title: 'One (edited)', lane: 'running' }]);
    const removed = snapshot([]);
    assert.equal(snapshotRevisionChanged(base, added), true);
    assert.equal(snapshotRevisionChanged(base, edited), true);
    assert.equal(snapshotRevisionChanged(base, removed), true);
  });

  it('returns false when there is no next snapshot to broadcast', () => {
    assert.equal(snapshotRevisionChanged(snapshot([]), null), false);
  });
});

describe('broadcast loop guard — quiescence', () => {
  it('emits exactly one broadcast for a rebuild that actually changed something', () => {
    const harness = makeRefreshHarness();
    harness.refresh(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
    assert.equal(harness.broadcastCount, 1);
  });

  it('emits zero broadcasts across any number of identical rebuilds (the core quiescence property)', () => {
    const harness = makeRefreshHarness();
    const identical = () => snapshot([{ id: 's1', title: 'One', lane: 'running' }]);

    harness.refresh(identical()); // first rebuild — always "changes" from nothing
    assert.equal(harness.broadcastCount, 1);

    // Simulate the self-triggered extra rebuild: server.js's
    // broadcastDataChanged('standup', ...) itself re-marks the snapshot dirty, scheduling one
    // more rebuild. As long as nothing actually changed server-side, that rebuild — and any
    // further ones — must stay silent forever, not cycle.
    for (let i = 0; i < 10; i += 1) harness.refresh(identical());
    assert.equal(harness.broadcastCount, 1, 'no additional broadcasts once the snapshot stopped changing');
  });

  it('emits exactly one broadcast across 100 rebuilds of a busy session whose volatile fields churn', () => {
    // Reproduces the phone feedback loop: a busy session's lastActivity / rss_mb / idleMin
    // (and the other revision-volatile keys) change on every rebuild. If those keys leak into
    // the revision hash, every rebuild looks like a real change and the client's
    // refetch -> dirty-mark -> rebuild -> broadcast cycle never quiesces (an unbounded
    // churn loop). Exactly one broadcast (the first, from no previous) is the
    // quiescent outcome.
    const harness = makeRefreshHarness();
    for (let i = 0; i < 100; i += 1) {
      harness.refresh(snapshot([{
        id: 's1',
        title: 'Busy',
        lane: 'running',
        status: 'running',
        lastActivity: 1_700_000_000_000 + i,
        lastAgentOutputAt: 1_700_000_000_000 + i,
        rss_mb: 100 + i,
        rssMB: 100 + i,
        idleMin: i,
        idle_min: i,
      }]));
    }
    assert.equal(harness.broadcastCount, 1, 'no additional broadcasts once only volatile fields changed');
  });

  it('resumes broadcasting exactly once per subsequent real change, staying silent in between', () => {
    const harness = makeRefreshHarness();
    harness.refresh(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
    harness.refresh(snapshot([{ id: 's1', title: 'One', lane: 'running' }])); // identical — silent
    harness.refresh(snapshot([{ id: 's1', title: 'One', lane: 'running' }])); // identical — silent
    assert.equal(harness.broadcastCount, 1);

    harness.refresh(snapshot([{ id: 's1', title: 'One', lane: 'ready_review' }])); // real change
    assert.equal(harness.broadcastCount, 2);

    harness.refresh(snapshot([{ id: 's1', title: 'One', lane: 'ready_review' }])); // identical again — silent
    assert.equal(harness.broadcastCount, 2);
  });
});

describe('dataChangedMarksStandupDirty', () => {
  it('does not mark dirty for the standup refreshed broadcast (the loop-closing edge)', () => {
    assert.equal(dataChangedMarksStandupDirty('standup', 'refreshed'), false);
  });

  it('marks dirty for session/standup mutations', () => {
    assert.equal(dataChangedMarksStandupDirty('standup', 'update'), true);
    assert.equal(dataChangedMarksStandupDirty('sessions', 'POST'), true);
    assert.equal(dataChangedMarksStandupDirty('session', 'x'), true);
  });

  it('does not mark dirty for unrelated resources', () => {
    assert.equal(dataChangedMarksStandupDirty('reviews', 'POST'), false);
  });
});

describe('snapshotIndex sanity (revision is a stable, order-sensitive-by-content hash)', () => {
  it('produces the same revision regardless of object identity for equal content', () => {
    const a = snapshotIndex(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
    const b = snapshotIndex(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
    assert.equal(a.revision, b.revision);
  });
});

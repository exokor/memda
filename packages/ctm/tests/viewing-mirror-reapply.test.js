'use strict';

// The compatibility mirror (`ws.viewing`) is what the frame fan-out reads
// (server/init/09.js: `isSubscribed: (client, sessionId) => client?.viewing instanceof Set &&
// client.viewing.has(sessionId)`), and `reapplyForAttach` is the choke point that exists to
// re-project the client's last DECLARED visible set. In production the aggregate row was
// already `visible`, the mirror lacked the ID, `reapplyForAttach` returned `noop`, so the very next
// targeted frame was a `subscribed-miss` -> it posted client-detached -> the emitter deleted the
// delivery -> the tab stayed frozen.
//
// Everything here runs the REAL adapter (createSessionPaintServerAdapter over the real aggregate
// authority + runtime registry) and the REAL fan-out (`planFrameFanout`) with the production
// subscription predicate. No wall clock, no sleeps.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const { createSessionPaintAuthority } = require('../lib/session-runtime/paint-authority');
const { createSessionPaintServerAdapter } = require('../lib/session-runtime/paint-server-adapter');
const { planFrameFanout } = require('../lib/state-sync/frame-fanout');

const SESSION = 'sess-view-1';
const CANDIDATES = ['sess-view-1', 'sess-view-2', 'sess-view-3'];

// The production predicate, verbatim from server/init/09.js (pinned by
// tests/state-sync-frame-fanout-undeliverable.test.js's structural pin).
const isSubscribed = (client, sessionId) => client?.viewing instanceof Set && client.viewing.has(sessionId);

function buildAdapter(opts = {}) {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const diagnostics = [];
  const adapter = createSessionPaintServerAdapter({
    authority,
    getSession: () => null,
    geometryLease: () => null,
    recordDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    // Test-injectable clock for the divergence window.
    now: opts.now,
  });
  return { registry, authority, adapter, diagnostics };
}

/** The aggregate moving on its own: production connects a viewer at subscribe time, outside the adapter. */
function connectViewer(registry, sessionId, clientId, socketGeneration) {
  registry.dispatchSync(sessionId, { type: 'viewer-connected', clientId, socketGeneration });
  registry.dispatchSync(sessionId, {
    type: 'viewer-dimensions-observed', clientId, socketGeneration,
    cols: 120, rows: 40, source: 'measured', observedAtMs: 1,
  });
}

function setAggregateVisible(registry, sessionId, clientId, socketGeneration) {
  registry.dispatchSync(sessionId, {
    type: 'viewer-visibility-changed', clientId, socketGeneration, visibility: 'visible',
  });
}

function divergenceRows(diagnostics, branch) {
  return diagnostics.filter((row) => row.event === 'viewing-mirror-divergence'
    && (branch === undefined || row.details.branch === branch));
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- The repair ---------------------------------------------------------------------

test('aggregate visible + mirror missing + reapplyForAttach ⇒ mirror gains the ID, returns repaired, one divergence row', () => {
  const { registry, adapter, diagnostics } = buildAdapter();
  const ws = { clientId: 'desk-1', socketGeneration: 7 };
  // The client declared the session visible BEFORE the viewer existed on the aggregate -- the
  // set-visible is rejected (unknown-viewer) and, by design, the mirror stays empty.
  adapter.applyVisibleSet(ws, new Set([SESSION]));
  assert.deepEqual([...ws.viewing], [], 'the pre-subscribe declaration never lands on the mirror');
  // The viewer now exists and the aggregate knows it is visible (the authority path, not the adapter).
  connectViewer(registry, SESSION, ws.clientId, ws.socketGeneration);
  setAggregateVisible(registry, SESSION, ws.clientId, ws.socketGeneration);

  const status = adapter.reapplyForAttach(ws, SESSION);

  assert.deepEqual(status, { status: 'repaired' }, 'the choke point repairs rather than no-ops');
  assert.equal(ws.viewing.has(SESSION), true, 'the mirror now reflects the aggregate');
  const rows = divergenceRows(diagnostics, 'reapply-repaired');
  assert.equal(rows.length, 1, 'exactly one divergence row for the repair');
  assert.equal(rows[0].sessionId, SESSION);
  assert.equal(rows[0].details.branch, 'reapply-repaired');
  assert.equal(rows[0].details.clientId, 'desk-1');
  assert.equal(rows[0].details.socketGeneration, 7);
  assert.equal(rows[0].details.rowPresent, true);
  assert.equal(rows[0].details.rowConnected, true);
  assert.equal(rows[0].details.rowVisibility, 'visible');
  // The rejected pre-subscribe declaration that set the trap is reported too -- the two rows
  // together are the whole incident, before and at the repair.
  assert.equal(divergenceRows(diagnostics, 'project').length, 1);
});

test('a second reapplyForAttach on a repaired mirror no-ops and writes no second row', () => {
  const { registry, adapter, diagnostics } = buildAdapter();
  const ws = { clientId: 'desk-1', socketGeneration: 7 };
  adapter.applyVisibleSet(ws, new Set([SESSION]));
  connectViewer(registry, SESSION, ws.clientId, ws.socketGeneration);
  setAggregateVisible(registry, SESSION, ws.clientId, ws.socketGeneration);

  assert.deepEqual(adapter.reapplyForAttach(ws, SESSION), { status: 'repaired' });
  assert.deepEqual(adapter.reapplyForAttach(ws, SESSION), { status: 'noop' });

  assert.equal(divergenceRows(diagnostics, 'reapply-repaired').length, 1, 'the divergence row is per occurrence, not per call');
});

// --- The behaviour is unchanged -----------------------------------------------------

test('a re-attach with no aggregate row still no-ops (unchanged), but the divergence is recorded', () => {
  const { adapter, diagnostics } = buildAdapter();
  const ws = { clientId: 'desk-1', socketGeneration: 7 };

  const early = adapter.applyVisibleSet(ws, new Set([SESSION]));
  assert.equal(early.rejected.length, 1);
  assert.equal(early.rejected[0].receipt.violations[0].code, 'unknown-viewer');
  assert.deepEqual([...ws.viewing], [], 'no viewer row ⇒ nothing is projected');

  const status = adapter.reapplyForAttach(ws, SESSION);

  assert.deepEqual(status, { status: 'noop' }, 'the no-row path keeps its old return value');
  assert.deepEqual([...ws.viewing], []);
  const rows = divergenceRows(diagnostics).filter((row) => row.details.branch === 'reapply-no-row');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.rowPresent, false);
  assert.equal(rows[0].details.rowConnected, false);
  assert.equal(rows[0].details.rowVisibility, '');
});

test('a re-attach for a session the client never declared visible stays a silent noop', () => {
  const { adapter, diagnostics } = buildAdapter();
  const ws = { clientId: 'desk-1', socketGeneration: 7 };
  assert.deepEqual(adapter.reapplyForAttach(ws, SESSION), { status: 'noop' });
  assert.equal(divergenceRows(diagnostics).length, 0, 'an undeclared session is not a divergence');
});

// --- applyVisibleSet reports a dropped declared-visible ID ---------------------------

test('a declared-visible ID the projection drops records one viewing-mirror-divergence (branch project)', () => {
  const { adapter, diagnostics } = buildAdapter();
  const ws = { clientId: 'ghost', socketGeneration: 3 };

  const result = adapter.applyVisibleSet(ws, new Set(['sess-view-9']));

  assert.equal(result.rejected.length, 1, 'unknown-viewer, exactly as before');
  const rows = divergenceRows(diagnostics);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessionId, 'sess-view-9');
  assert.equal(rows[0].details.branch, 'project');
  assert.equal(rows[0].details.clientId, 'ghost');
  assert.equal(rows[0].details.socketGeneration, 3);
  assert.equal(rows[0].details.rowPresent, false);
  assert.equal(rows[0].details.rowConnected, false);
});

test('the healthy path records nothing -- every declared ID projects', () => {
  const { registry, adapter, diagnostics } = buildAdapter();
  const ws = { clientId: 'desk-1', socketGeneration: 7 };
  connectViewer(registry, SESSION, ws.clientId, ws.socketGeneration);

  const result = adapter.applyVisibleSet(ws, new Set([SESSION]));

  assert.deepEqual(result.rejected, []);
  assert.deepEqual([...ws.viewing], [SESSION]);
  assert.equal(diagnostics.length, 0, 'no row on the healthy path');
});

test('the same divergence is reported at most once per key per 60 s', () => {
  let t = 1_000_000;
  const { adapter, diagnostics } = buildAdapter({ now: () => t });
  const ws = { clientId: 'ghost', socketGeneration: 3 };
  const declare = () => adapter.applyVisibleSet(ws, new Set(['sess-view-9']));

  declare();
  assert.equal(divergenceRows(diagnostics, 'project').length, 1, 'the first divergence is reported');

  t += 59_999;
  declare();
  assert.equal(divergenceRows(diagnostics, 'project').length, 1, 'a repeat inside the window is suppressed');

  t += 1; // exactly 60 s after the first report
  declare();
  assert.equal(divergenceRows(diagnostics, 'project').length, 2, 'a divergence after the window is reported again');

  // The key carries socketGeneration, so a fresh socket is not suppressed by the old one's window.
  const other = { clientId: 'ghost', socketGeneration: 4 };
  adapter.applyVisibleSet(other, new Set(['sess-view-9']));
  assert.equal(divergenceRows(diagnostics, 'project').length, 3, 'a new socketGeneration is its own key');
});

// --- The repair is what stops the freeze ------------------------------------------

test('with the mirror repaired, 200 targeted frames are all delivered and none detaches the client', () => {
  const { registry, adapter } = buildAdapter();
  const ws = { clientId: 'desk-1', socketGeneration: 7, readyState: 1, viewing: new Set() };
  adapter.applyVisibleSet(ws, new Set([SESSION]));
  connectViewer(registry, SESSION, ws.clientId, ws.socketGeneration);
  setAggregateVisible(registry, SESSION, ws.clientId, ws.socketGeneration);

  const fanout = () => planFrameFanout([ws], {
    isSubscribed,
    sessionId: SESSION,
    frameKind: 'diff',
    targetClientId: ws.clientId,
    targetSocketGeneration: ws.socketGeneration,
  });

  // BEFORE the repair this is exactly the incident: a targeted frame that reaches nobody, whose
  // dropReason makes server/init/09.js post client-detached and delete the delivery.
  const stuck = fanout();
  assert.deepEqual(stuck.deliverTo, []);
  assert.equal(stuck.dropReason, 'subscribed-miss');

  assert.deepEqual(adapter.reapplyForAttach(ws, SESSION), { status: 'repaired' });

  let delivered = 0;
  let detachPosts = 0;
  for (let i = 0; i < 200; i += 1) {
    const plan = fanout();
    delivered += plan.deliverTo.length;
    if (plan.dropReason === 'subscribed-miss') detachPosts += 1;
  }
  assert.equal(delivered, 200, 'every targeted frame reaches the re-attached socket');
  assert.equal(detachPosts, 0, 'no frame becomes a subscribed-miss, so nothing detaches the delivery');
});

// --- The mirror equals the aggregate after every adapter entry point ----------------

test('generated sequences leave ws.viewing equal to the aggregate projection at every step', () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const rnd = mulberry32(seed);
    const { registry, authority, adapter } = buildAdapter();
    const ws = { clientId: 'desk-1', socketGeneration: 1 };
    const subset = () => new Set(CANDIDATES.filter(() => rnd() < 0.5));

    for (let step = 0; step < 40; step += 1) {
      const op = Math.floor(rnd() * 5);
      const id = CANDIDATES[Math.floor(rnd() * CANDIDATES.length)];
      if (op === 0) {
        adapter.applyVisibleSet(ws, subset());
      } else if (op === 1) {
        adapter.reapplyForAttach(ws, id);
      } else if (op === 2) {
        // The shape: declare it while the viewer is unknown (rejected), then the aggregate
        // learns the viewer exists and is visible, then the choke point runs.
        adapter.applyVisibleSet(ws, new Set([id]));
        connectViewer(registry, id, ws.clientId, ws.socketGeneration);
        setAggregateVisible(registry, id, ws.clientId, ws.socketGeneration);
        adapter.reapplyForAttach(ws, id);
      } else if (op === 3) {
        // Socket construction: a fresh socket, no aggregate row of its own yet.
        const fresh = { clientId: `desk-fresh-${step}`, socketGeneration: 1 };
        adapter.initVisible(fresh);
        adapter.applyVisibleSet(fresh, subset());
      } else {
        // Disconnect cleanup: production detaches every session before clearVisible.
        for (const candidate of CANDIDATES) {
          registry.dispatchSync(candidate, {
            type: 'viewer-disconnected', clientId: ws.clientId, socketGeneration: ws.socketGeneration,
          });
        }
        adapter.clearVisible(ws);
      }

      for (const candidate of CANDIDATES) {
        const row = authority.viewer(candidate, ws);
        const want = !!(row?.connected && row.visibility === 'visible');
        assert.equal(
          ws.viewing instanceof Set && ws.viewing.has(candidate),
          want,
          `seed ${seed} step ${step} op ${op}: ws.viewing disagrees with the aggregate for ${candidate}`,
        );
      }
    }
  }
});

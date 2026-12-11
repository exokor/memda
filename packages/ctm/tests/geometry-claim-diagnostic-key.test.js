'use strict';

// The server's
// terminal-geometry-claim diagnostic de-duped for 1s on
// `clientHash:disposition:reason:ownerGeneration`. Every claim from one client that
// shared those four fields collapsed into a single row plus a `suppressedCount`, so a
// grid flip inside one second was only partly attributable (the collapsed row kept only
// one claim). The key now also carries the claim's
// `measurementId` and claimed grid, so a flip can never hide behind the de-dupe again.
//
// Harness note: `server/parts/01-ws-outbound.js` is loaded standalone (no server/init
// boot), so the state collaborators `recordSessionDiagnostic` reaches for are installed
// here; each write appends one row, which is the observable the de-dupe decides to skip.

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../server/state');

const rows = [];
let wsOutbound = null;
let originals = null;

test.before(() => {
  originals = {
    coalescer: S._sessionDiagnosticCoalescer,
    sessionDiagnostics: S.sessionDiagnostics,
    diagBatcher: S._diagBatcher,
    reconnectDiagLogger: S._reconnectDiagLogger,
    debug: S.SESSION_DIAGNOSTIC_DEBUG,
  };
  S._sessionDiagnosticCoalescer = { record: () => false }; // never absorb -- record straight through
  S.sessionDiagnostics = {
    record: (sessionId, event, details) => {
      rows.push({ sessionId, event, details });
      return { sessionId, event, details };
    },
  };
  S._diagBatcher = { enqueue: () => {} };
  S._reconnectDiagLogger = { maybeLog: () => {} };
  S.SESSION_DIAGNOSTIC_DEBUG = false;
  wsOutbound = require('../server/parts/01-ws-outbound');
});

test.after(() => {
  const restore = (key, value) => { if (value === undefined) delete S[key]; else S[key] = value; };
  restore('_sessionDiagnosticCoalescer', originals.coalescer);
  restore('sessionDiagnostics', originals.sessionDiagnostics);
  restore('_diagBatcher', originals.diagBatcher);
  restore('_reconnectDiagLogger', originals.reconnectDiagLogger);
  restore('SESSION_DIAGNOSTIC_DEBUG', originals.debug);
});

// The shape `lib/session-geometry-authority-handler.js` passes to the recorder: same
// disposition/reason/ownerGeneration for a whole flip, differing only by measurementId
// and the grid the client actually claimed.
function claimDetails(overrides = {}) {
  return {
    disposition: 'queued',
    reason: 'streaming-grid-transition-queued',
    intent: 'activation',
    ownerGeneration: 3,
    measurementId: 2,
    cols: 191, rows: 50,
    viewerRegistered: true,
    claimCols: 191, claimRows: 50,
    ...overrides,
  };
}

const BASE_TIME = 1_700_000_000_000;

test('two claims from one client differing only by measurementId inside 1s both write a row', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE_TIME);
  rows.length = 0;
  const session = { id: 's1' };
  const first = wsOutbound._recordTerminalGeometryClaimDiagnostic(
    session, 's1', 'client-a', claimDetails({ measurementId: 2, claimCols: 191, claimRows: 50 }),
  );
  t.mock.timers.tick(120); // same client, same disposition/reason/ownerGeneration, inside the 1s window
  const second = wsOutbound._recordTerminalGeometryClaimDiagnostic(
    session, 's1', 'client-a', claimDetails({ measurementId: 3, claimCols: 88, claimRows: 24 }),
  );
  assert.equal(first, true);
  assert.equal(second, true, 'a claim for a different measurementId must not collapse into the previous row');
  assert.deepEqual(rows.map((row) => row.details.measurementId), [2, 3]);
  t.mock.timers.reset();
});

test('two claims from one client differing only by the claimed grid inside 1s both write a row', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE_TIME);
  rows.length = 0;
  const session = { id: 's1' };
  const first = wsOutbound._recordTerminalGeometryClaimDiagnostic(
    session, 's1', 'client-a', claimDetails({ measurementId: 5, claimCols: 191, claimRows: 50 }),
  );
  t.mock.timers.tick(300);
  const second = wsOutbound._recordTerminalGeometryClaimDiagnostic(
    session, 's1', 'client-a', claimDetails({ measurementId: 5, claimCols: 88, claimRows: 24 }),
  );
  assert.equal(first, true);
  assert.equal(second, true, 'a claim for a different grid must not collapse into the previous row');
  assert.deepEqual(rows.map((row) => `${row.details.claimCols}x${row.details.claimRows}`), ['191x50', '88x24']);
  t.mock.timers.reset();
});

test('identical repeated claims inside 1s stay suppressed and are counted in suppressedCount', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE_TIME);
  rows.length = 0;
  const session = { id: 's1' };
  const details = claimDetails({ measurementId: 7, claimCols: 88, claimRows: 24 });
  assert.equal(wsOutbound._recordTerminalGeometryClaimDiagnostic(session, 's1', 'client-a', details), true);
  t.mock.timers.tick(100);
  assert.equal(wsOutbound._recordTerminalGeometryClaimDiagnostic(session, 's1', 'client-a', details), false);
  t.mock.timers.tick(100);
  assert.equal(wsOutbound._recordTerminalGeometryClaimDiagnostic(session, 's1', 'client-a', details), false);
  assert.equal(rows.length, 1, 'an identical repeat inside the window must not write a row');
  t.mock.timers.tick(1200); // outside the 1s window: the next write reports what it absorbed
  assert.equal(wsOutbound._recordTerminalGeometryClaimDiagnostic(session, 's1', 'client-a', details), true);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].details.suppressedCount, 2, 'the two suppressed repeats must be counted');
  t.mock.timers.reset();
});

test('the claim-diagnostic LRU stays bounded at 64 keys', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE_TIME);
  rows.length = 0;
  const session = { id: 's1' };
  for (let i = 0; i < 70; i += 1) {
    wsOutbound._recordTerminalGeometryClaimDiagnostic(
      session, 's1', 'client-a', claimDetails({ measurementId: i + 1, claimCols: 80 + i, claimRows: 24 }),
    );
    t.mock.timers.tick(2);
  }
  assert.equal(rows.length, 70, 'every distinct measurementId/grid pair writes its own row');
  assert.ok(
    session._geometryClaimDiagnosticState.size <= 64,
    `de-dupe state must stay bounded at 64 keys, saw ${session._geometryClaimDiagnosticState.size}`,
  );
  t.mock.timers.reset();
});

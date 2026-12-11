'use strict';

// After a mid-session socket drop, the reborn socket claims geometry focus (set-visible /
// client-visibility) BEFORE any measured dims report reaches the server, so _claimGeometryFocus
// refuses under the grid-provenance veto (cols:0 rows:0 source:default) -- and nothing re-drives the
// claim when the dims DO arrive. The activation then deadlines (measuring -> degraded), input stays
// locked, the attachment repair ladder ages out into a 4011 teardown, and the loop restarts on
// a fresh socket.
//
// The fix has two halves, both source-pinned here out of public server.js (same vm-slice idiom
// as selfheal-escalated-mint.test.js):
//   1. the provenance-refusal branch of _claimGeometryFocus ARMS a per-socket waiter, and
//   2. _recordViewerDims, on a MEASURED dims arrival for a waited (ws, session), fires exactly
//      one re-driven claim with reason 'dims-arrived'.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extractFunctionBody(source, marker) {
  const idx = source.indexOf(marker);
  assert.ok(idx >= 0, `expected to find ${marker} in server.js`);
  const braceStart = source.indexOf('{', source.indexOf(')', idx));
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart + 1, i);
    }
  }
  assert.fail('unbalanced braces while extracting ' + marker);
}

// --- half 2: _recordViewerDims fires the re-drive on measured dims ---

function buildRecordViewerDims(calls) {
  const body = extractFunctionBody(src, 'function _recordViewerDims(ws, sessionId, cols, rows, source = \'default\') {');
  const fn = new Function(
    'ws', 'sessionId', 'cols', 'rows', 'source',
    '_claimGeometryFocus', 'setImmediate', 'sessionGeometry',
    body,
  );
  return (ws, sessionId, cols, rows, source) => fn(
    ws, sessionId, cols, rows, source,
    (w, id, reason, opts) => calls.push({ w, id, reason, opts }),
    (f) => f(),
    { recordDimensions: () => ({ status: 'applied' }) },
  );
}

test('measured dims for a waited (ws, session) re-drive the focus claim exactly once with reason dims-arrived', () => {
  const calls = [];
  const record = buildRecordViewerDims(calls);
  const ws = { _geometryFocusDimsWaiters: new Map([['sess-1', { reason: 'set-visible', at: 1 }]]) };
  record(ws, 'sess-1', 190, 52, 'measured');
  assert.equal(calls.length, 1, 'exactly one re-driven claim');
  assert.equal(calls[0].reason, 'dims-arrived');
  assert.equal(calls[0].id, 'sess-1');
  assert.equal(ws._geometryFocusDimsWaiters.has('sess-1'), false, 'the waiter is consumed');
  record(ws, 'sess-1', 190, 52, 'measured');
  assert.equal(calls.length, 1, 'a consumed waiter must not re-fire');
});

test('a receipt-source dims report does not fire the re-drive (receipt must not outrank measurement)', () => {
  const calls = [];
  const record = buildRecordViewerDims(calls);
  const ws = { _geometryFocusDimsWaiters: new Map([['sess-1', { reason: 'set-visible', at: 1 }]]) };
  record(ws, 'sess-1', 190, 52, 'receipt');
  assert.equal(calls.length, 0, 'receipt dims must not re-drive the claim');
  assert.equal(ws._geometryFocusDimsWaiters.has('sess-1'), true, 'the waiter stays armed');
});

test('measured dims with no waiter change nothing (the common path stays claim-free)', () => {
  const calls = [];
  const record = buildRecordViewerDims(calls);
  const ws = {};
  record(ws, 'sess-1', 190, 52, 'measured');
  assert.equal(calls.length, 0);
});

// --- half 1: the provenance refusal arms the waiter ---

test('the grid-provenance refusal in _claimGeometryFocus arms a dims waiter for that (ws, session)', () => {
  const body = extractFunctionBody(src, 'function _claimGeometryFocus(');
  assert.ok(body.includes('_geometryFocusDimsWaiters'), 'the refusal branch must arm the dims waiter (anchor moved?)');
  const diag = [];
  const ws = { clientId: 'client-a', send: () => {}, _sessionDims: new Map() };
  const session = { clients: [ws] };
  const fn = new Function(
    'ws', 'sessionId', 'reason', 'opts',
    'CTM_GEOMETRY_FOCUS_OWNER_ENABLED', 'sessions', 'staleOwnerArbitration',
    '_sessionHasEligibleGeometryCandidate', 'CTM_GRID_PROVENANCE', 'mayHoldGeometryFocus',
    '_viewerDimensions', '_recordGridProvenanceDiagnostic',
    // The refusal path returns before any of these run; provide throwing stubs so the test
    // fails loudly if the extraction ever drifts past the refusal.
    '_markViewerInteract', 'hasLiveGeometryOwner', 'geometryFocusClaimDecision', 'Date',
    'const { interaction = false, force = false, applyGeometry = true, geometryFence = null, broadcastRoles = true } = opts || {};' + body,
  );
  const result = fn(
    ws, 'sess-1', 'set-visible', {},
    true, new Map([['sess-1', session]]), () => ({ allowed: true }),
    () => false, true, () => false,
    () => null,
    (s, id, event, details) => diag.push({ event, details }),
    () => { throw new Error('unreachable'); }, () => { throw new Error('unreachable'); },
    () => { throw new Error('unreachable'); }, Date,
  );
  assert.equal(result, false, 'the refusal still refuses');
  assert.ok(ws._geometryFocusDimsWaiters instanceof Map, 'waiter map created');
  assert.equal(ws._geometryFocusDimsWaiters.get('sess-1')?.reason, 'set-visible');
  assert.ok(diag.some((d) => d.event === 'geometry-focus-refused'), 'the refusal diagnostic still fires');
});

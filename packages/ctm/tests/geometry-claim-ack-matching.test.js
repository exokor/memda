'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { evaluateGeometryClaimAck } = require('../public/js/terminal-geometry-claim-ack');

const baseAwaiting = { measurementId: 3, expectedOwnerGeneration: 1, claimKey: '0:3:1:activation' };

// The pure matcher's contract CHANGED for these two cases --
// 'ignore' (silently drop the only unlock signal) became 'reset' with a teach payload.
// The module has no environment/flag access (documented in its header), so this is now its
// UNCONDITIONAL contract; gating whether the CALLER actually acts on 'reset' lives in
// index.html (window.CTM_GEOMETRY_RECONVERGE_CLIENT), covered by the source-pin test below.
test('wrong socketGeneration -> reset (was ignore) with teach payload', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: baseAwaiting,
    msg: {
      socketGeneration: 1, measurementId: 3, expectedOwnerGeneration: 1, disposition: 'accepted',
      ownerGeneration: 5, leaseMeasurementId: 6, ptyCols: 120, ptyRows: 40,
    },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, {
    action: 'reset',
    why: 'socket-generation',
    teach: { ownerGeneration: 5, leaseMeasurementId: 6, ptyCols: 120, ptyRows: 40 },
  });
});

// Base-behavior companion: confirms the OLD 'ignore' shape is gone from the pure contract
// (no flag makes this module return it any more) -- the caller is what restores
// ignore-equivalent behavior when its flag is off (see the source-pin test below).
test('base-behavior companion: an older server message with no teach fields still resets, with an all-zero teach payload', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: baseAwaiting,
    msg: { socketGeneration: 1, measurementId: 3, expectedOwnerGeneration: 1, disposition: 'accepted' },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, {
    action: 'reset',
    why: 'socket-generation',
    teach: { ownerGeneration: 0, leaseMeasurementId: 0, ptyCols: 0, ptyRows: 0 },
  });
});

test('no awaiting claim -> ignore (unchanged: nothing to reset without a correlation token)', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: null,
    msg: { socketGeneration: 0, measurementId: 3, expectedOwnerGeneration: 1, disposition: 'accepted' },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, { action: 'ignore', why: 'no-awaiting' });
});

test('mismatched expectedOwnerGeneration -> reset/foreign-claim (was ignore) with teach payload', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: baseAwaiting,
    msg: {
      socketGeneration: 0, measurementId: 3, expectedOwnerGeneration: 2, disposition: 'accepted',
      ownerGeneration: 2, leaseMeasurementId: 4, committedGrid: { cols: 100, rows: 30 },
    },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, {
    action: 'reset',
    why: 'foreign-claim',
    teach: { ownerGeneration: 2, leaseMeasurementId: 4, ptyCols: 100, ptyRows: 30 },
  });
});

test('mismatched measurementId (not the awaited claim) -> reset/foreign-claim (was ignore)', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: baseAwaiting,
    msg: { socketGeneration: 0, measurementId: 9, expectedOwnerGeneration: 1, disposition: 'accepted' },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, {
    action: 'reset',
    why: 'foreign-claim',
    teach: { ownerGeneration: 0, leaseMeasurementId: 0, ptyCols: 0, ptyRows: 0 },
  });
});

test('accepted ack -> absorb accepted=true shouldCasRetry=false', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: baseAwaiting,
    msg: { socketGeneration: 0, measurementId: 3, expectedOwnerGeneration: 1, disposition: 'accepted' },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, { action: 'absorb', accepted: true, shouldCasRetry: false });
});

test('rejection with other reason -> absorb, shouldCasRetry=false', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: baseAwaiting,
    msg: {
      socketGeneration: 0, measurementId: 3, expectedOwnerGeneration: 1,
      disposition: 'rejected', reason: 'measurement-stale',
    },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, { action: 'absorb', accepted: false, shouldCasRetry: false });
});

// THE GUARD: an ack for a SUPERSEDED measurement must still absorb and trigger
// a CAS retry. awaiting.measurementId=3, msg.measurementId=3 — the ack matches the
// AWAITING claim even though the session's current measurement has since moved to 4.
// The matcher takes no currentMeasurementId input at all, so there is nothing for a
// "session's current measurement" to even compare against here — that's the point.
test('GUARD: ack for a superseded measurement still absorbs with CAS retry (owner-generation-mismatch)', () => {
  const verdict = evaluateGeometryClaimAck({
    awaiting: { measurementId: 3, expectedOwnerGeneration: 1, claimKey: '0:3:1:activation' },
    msg: {
      socketGeneration: 0, measurementId: 3, expectedOwnerGeneration: 1,
      disposition: 'rejected', reason: 'owner-generation-mismatch',
    },
    currentSocketGeneration: 0,
  });
  assert.deepEqual(verdict, { action: 'absorb', accepted: false, shouldCasRetry: true });
});

// GUARD DISCIPLINE: assert the real index.html wiring calls the matcher and that the old
// current-measurement-equality precondition (the actual bug) is gone from the handler
// body. This fails if the fix is reverted.
test('index.html wiring: handler uses TerminalGeometryClaimAck and drops the stale current-measurement guard', () => {
  const indexPath = path.join(__dirname, '..', 'public', 'index.html');
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const fnStart = html.indexOf('function _onTerminalGeometryClaimAckV2(');
  assert.ok(fnStart >= 0, 'expected to find _onTerminalGeometryClaimAckV2 in index.html');
  const fnEnd = html.indexOf('\nfunction ', fnStart + 1);
  assert.ok(fnEnd > fnStart, 'expected to find the end of _onTerminalGeometryClaimAckV2');
  const body = html.slice(fnStart, fnEnd);

  assert.ok(
    body.includes('window.TerminalGeometryClaimAck.evaluateGeometryClaimAck'),
    'handler must call TerminalGeometryClaimAck.evaluateGeometryClaimAck',
  );
  assert.ok(
    !body.includes('Number(msg.measurementId || 0) !== Number(s._terminalMeasurementV2?.measurementId'),
    'the stale current-measurement-equality precondition must not reappear',
  );
});

// Source-pin the CALLER half -- the 'reset' verdict must actually clear
// the two fields that made those cases permanent, seed the ledger from the taught identity, gate
// on the window.* boot-config idiom (so a flag-off tab keeps the old no-op contract),
// and bound its re-claim to one attempt per taught (ownerGeneration, leaseMeasurementId) pair.
test("index.html wiring: _onTerminalGeometryClaimAckResetV2 clears awaiting+dedupe, seeds the ledger, gates on the client flag, and re-claims exactly once per taught pair", () => {
  const indexPath = path.join(__dirname, '..', 'public', 'index.html');
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const fnStart = html.indexOf('function _onTerminalGeometryClaimAckResetV2(');
  assert.ok(fnStart >= 0, 'expected to find _onTerminalGeometryClaimAckResetV2 in index.html');
  const fnEnd = html.indexOf('\nfunction ', fnStart + 1);
  assert.ok(fnEnd > fnStart, 'expected to find the end of _onTerminalGeometryClaimAckResetV2');
  const body = html.slice(fnStart, fnEnd);

  assert.doesNotMatch(body, /CTM_GEOMETRY_RECONVERGE_CLIENT/,
    'geometry truth adoption is sealed on and has no rollout fork');
  assert.ok(
    body.includes('s._terminalGeometryClaimAwaitingV2 = null'),
    'must clear the awaiting flag that never cleared on a generation-bump/foreign-claim ack',
  );
  assert.ok(
    body.includes('s._terminalGeometryClaimSentKeyV2 = null'),
    'must clear the dedupe key that suppressed the next fit from re-sending',
  );
  assert.ok(
    body.includes('.seedMeasurementLedger('),
    'must seed the measurement ledger from the taught identity',
  );
  assert.ok(
    /if \(s\._terminalGeometryResetReclaimKeyV2 === reclaimKey\) return false;/.test(body),
    'must bound the re-claim to exactly one attempt per taught (ownerGeneration, leaseMeasurementId) pair',
  );
  assert.ok(
    body.includes('_sendTerminalGeometryClaimV2('),
    'must re-claim through the EXISTING re-claim path, not a new retry loop',
  );

  const callerStart = html.indexOf('function _onTerminalGeometryClaimAckV2(');
  const callerEnd = html.indexOf('\nfunction ', callerStart + 1);
  const callerBody = html.slice(callerStart, callerEnd);
  assert.ok(
    callerBody.includes("verdict.action === 'reset'")
      && callerBody.includes('_onTerminalGeometryClaimAckResetV2('),
    "the ack handler must route the 'reset' verdict to the reset helper",
  );
});

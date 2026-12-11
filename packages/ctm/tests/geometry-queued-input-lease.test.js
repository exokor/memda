'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// A grid transition requested while the provider is streaming is deliberately QUEUED until the
// stream goes quiet — resizing the PTY mid-stream corrupts scrollback, so deferring the RESIZE is
// correct. What is not correct is revoking terminal INPUT for the duration: typing sends bytes, it
// does not resize anything, and the queue can last as long as the turn.
//
// The covered case: a tab re-acquires the lease, then its next measurement is answered
// `queued / streaming-grid-transition-queued` while a long turn streams. The authority probe
// reports a mismatched measurementId and row count with leaseOwnerMatches:true — the client owns
// the lease and still cannot type.
//
// The safety property that actually matters is already expressed by the grid comparison in this
// same predicate: never accept bytes while the local terminal disagrees with the committed grid.
// The `!queued` clause added nothing to that and cost the user a whole turn of typing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function extract(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const parenStart = html.indexOf('(', start);
  let depth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < html.length; i += 1) {
    if (html[i] === '(') depth += 1;
    if (html[i] === ')' && --depth === 0) { parenEnd = i; break; }
  }
  const brace = html.indexOf('{', parenEnd);
  let braces = 0;
  let quote = '';
  let escaped = false;
  for (let i = brace; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') braces += 1;
    if (ch === '}' && --braces === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function leaseCurrent(session) {
  const context = {
    window: { CTM_TERMINAL_GEOMETRY_CLAIM_V2: true },
    _sessionGeometrySnapshot: s => s._sessionGeometryRuntime.snapshot(),
  };
  vm.runInNewContext(
    `${extract('_terminalGeometryInputLeaseCurrent')}; this.check = _terminalGeometryInputLeaseCurrent;`,
    context,
  );
  return context.check(session);
}

// An owner whose terminal sits on the committed grid — the healthy baseline.
function owner(overrides = {}) {
  return {
    term: { cols: 193, rows: 42 },
    _sessionGeometryRuntime: { snapshot: () => ({
      access: overrides.access || 'owner',
      committedGrid: Object.hasOwn(overrides, "committedGrid") ? overrides.committedGrid : { cols: 193, rows: 42 },
      pending: !!overrides._terminalGeometryClaimAwaitingV2,
      queued: !!overrides._terminalGeometryClaimQueuedV2,
    }) },
    _geometryClaimDispositionV2: 'accepted',
    ...overrides,
  };
}

test('an owner on the committed grid holds the input lease', () => {
  assert.equal(leaseCurrent(owner()), true);
});

// The regression this file exists for.
test('a queued grid transition does not revoke input on the committed grid', () => {
  const session = owner({
    _terminalGeometryClaimQueuedV2: {
      measurementId: 7,
      expectedOwnerGeneration: 3,
      reason: 'streaming-grid-transition-queued',
    },
  });
  assert.equal(leaseCurrent(session), true,
    'deferring a resize to protect streaming scrollback must not stop the user typing');
});

test('a queued transition still cannot admit input when the local grid disagrees', () => {
  // The real safety property: the terminal has already been resized locally to the proposed grid
  // and has NOT been rolled back to what the PTY committed. Bytes must not flow here.
  const session = owner({
    term: { cols: 193, rows: 44 },
    committedGrid: { cols: 193, rows: 42 },
    _terminalGeometryClaimQueuedV2: { reason: 'streaming-grid-transition-queued' },
  });
  assert.equal(leaseCurrent(session), false);
});

test('a claim still awaiting its ack does revoke input', () => {
  // A claim that is genuinely in flight — sent, unanswered, no deferral recorded — may still be
  // about to move the committed grid, so this veto stays. Such a claim is not necessarily
  // short-lived, which is why the deferred case below is separated from this one.
  assert.equal(leaseCurrent(owner({ _terminalGeometryClaimAwaitingV2: { measurementId: 8 } })), false);
});

test('a non-owner never holds the input lease', () => {
  assert.equal(leaseCurrent(owner({ access: 'read-only' })), false);
  assert.equal(leaseCurrent(owner({ _geometryClaimDispositionV2: 'retained' })), false);
});

test('a correction in preparation still revokes input', () => {
  assert.equal(leaseCurrent(owner({ _terminalGeometryCorrectionPreparingV2: true })), false);
});

test('an uncommitted grid never holds the input lease', () => {
  assert.equal(leaseCurrent(owner({ committedGrid: { cols: 0, rows: 0 } })), false);
  assert.equal(leaseCurrent(owner({ committedGrid: null })), false);
});

// The state production actually produces: _onTerminalGeometryClaimAckV2's queued branch returns
// EARLY, before the line that clears `_terminalGeometryClaimAwaitingV2` — deliberately, because
// that token is the correlation handle the server's bounded timer needs to deliver the eventual
// terminal ACK. So a queued transition leaves BOTH flags set, and vetoing on `awaiting` would
// re-lock input after the `queued` veto was removed.
//
// Setting only `queued` would therefore model a state the client never reaches.
//
// A correlation token is not a reason to refuse bytes. While a decision is deferred the terminal
// has been rolled back to the committed grid and nothing is about to move, so the committed-grid
// comparison below remains the only thing that should gate input.
test('a queued transition still holds input when the awaiting correlation token is kept', () => {
  const session = owner({
    _terminalGeometryClaimQueuedV2: { reason: 'streaming-grid-transition-queued' },
    _terminalGeometryClaimAwaitingV2: { measurementId: 7, expectedOwnerGeneration: 3 },
  });
  assert.equal(leaseCurrent(session), true,
    'the awaiting token is correlation for a deferred decision, not an in-flight grid change');
});

test('an awaiting claim with no deferral still revokes input', () => {
  // Genuinely in flight: sent, unanswered, and the committed grid may be about to move.
  const session = owner({ _terminalGeometryClaimAwaitingV2: { measurementId: 8 } });
  assert.equal(leaseCurrent(session), false);
});

test('queued plus awaiting still cannot admit input when the local grid disagrees', () => {
  const session = owner({
    term: { cols: 193, rows: 44 },
    committedGrid: { cols: 193, rows: 42 },
    _terminalGeometryClaimQueuedV2: { reason: 'streaming-grid-transition-queued' },
    _terminalGeometryClaimAwaitingV2: { measurementId: 7 },
  });
  assert.equal(leaseCurrent(session), false, 'the real safety property is unchanged');
});

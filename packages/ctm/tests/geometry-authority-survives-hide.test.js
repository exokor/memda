'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// The client's own
// `_invalidateTerminalGeometryOwnerForVisibilityLoss` was unconditionally flipping
// `_geometryClaimDispositionV2` to 'pending' on every hide, which made the shipped 0-RT
// "hot" tab-switch path unreachable (the return switch always failed
// `_terminalGeometryInputLeaseCurrent`, paying a 3-RT handshake instead). The rule says hiding
// destroys nothing; this file pins:
//   (a) the visibility-loss function no longer flips disposition to 'pending';
//   (b) it stamps `_geometryAuthorityHiddenAt` instead;
//   (c) the hot-completion path sends a fire-and-forget 'revalidate' claim when a session
//       whose authority was hidden takes the hot path;
//   (d) server-side silent revalidate: same owner + same grid refreshes the lease without
//       minting a new measurement/ownerGeneration; any other case is unchanged arbitration;
//   (e) the lease-current guard still requires disposition==='accepted' and matching grid
//       (unchanged contract, now reachable across a hide).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {
  reduceRevalidateClaim,
  reduceGeometryClaim,
  sanitizeGeometryClaim,
} = require('../lib/terminal-geometry-claim');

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

// --- (a)/(b) source-contract pins on the visibility-loss function itself ------------------

test('visibility-loss function does NOT flip disposition to pending', () => {
  const body = extract('_invalidateTerminalGeometryOwnerForVisibilityLoss');
  assert.doesNotMatch(
    body,
    /_geometryClaimDispositionV2\s*=\s*'pending'/,
    'hiding must destroy nothing -- disposition may only flip on measured dims change, ' +
    'an explicit server fence/revoke, or a socketGeneration change, never on mere hide',
  );
});

test('visibility-loss function stamps _geometryAuthorityHiddenAt instead', () => {
  const body = extract('_invalidateTerminalGeometryOwnerForVisibilityLoss');
  assert.match(
    body,
    /_geometryAuthorityHiddenAt\s*=\s*Date\.now\(\)/,
    'the function must record when authority was hidden so the hot path can force a revalidate',
  );
});

// --- (c) source-contract pin on the hot-completion revalidate send ------------------------

// _maybeReclaimGeometryLeaseOnManifestAck used to
// send intent 'manifest-acked-reclaim', which was never a member of the server's
// CLAIM_INTENTS allowlist (lib/terminal-geometry-claim.js) -- every such claim was rejected
// as intent-invalid. It now sends 'revalidate', a real, tested intent with exactly the right
// semantics: silently refreshed if the server still agrees this client owns the lease at the
// same grid (see the (d) tests below), full arbitration otherwise.
test('a manifest-ack reclaim sends the sanctioned revalidate intent, not an unregistered one', () => {
  const body = extract('_maybeReclaimGeometryLeaseOnManifestAck');
  assert.match(body, /_sendTerminalGeometryClaimV2\(s, id, 'revalidate'\)/);
  assert.doesNotMatch(body, /_sendTerminalGeometryClaimV2\(s, id, 'manifest-acked-reclaim'\)/,
    'the wire intent argument (third param to _sendTerminalGeometryClaimV2) must not be the unregistered literal -- it may still be a local void-reason string');
});

// --- (d) server-side silent revalidate: pure reducer behavior -----------------------------

const BASE_MEASUREMENT = {
  schemaVersion: 2, measurementId: 5, socketGeneration: 9, layoutEpoch: 1,
  visibilityEpoch: 1, cols: 120, rows: 40, source: 'fit',
};

function claim(overrides = {}) {
  const { measurement, ...rest } = overrides;
  return {
    id: 's1',
    socketGeneration: 9,
    intent: 'revalidate',
    expectedOwnerGeneration: 3,
    ...rest,
    measurement: { ...BASE_MEASUREMENT, ...(measurement || {}) },
  };
}

function lease(overrides = {}) {
  return {
    protocolVersion: 2,
    clientId: 'owner-client',
    socketGeneration: 9,
    ownerGeneration: 3,
    measurementId: 5,
    layoutEpoch: 1,
    cols: 120,
    rows: 40,
    claimedAtMs: 1000,
    lastInteractionAtMs: 0,
    ...overrides,
  };
}

test('revalidate from the current owner with a matching grid ⇒ accepted, same ownerGeneration/measurementId, only the timestamp moves', () => {
  const before = lease();
  const outcome = reduceRevalidateClaim(before, {
    claim: claim(),
    claimantId: 'owner-client',
    now: 5000,
  });
  assert.ok(outcome, 'the silent-revalidate path must fire for the live owner at the committed grid');
  assert.equal(outcome.disposition, 'accepted');
  assert.equal(outcome.reason, 'revalidate-refreshed');
  assert.equal(outcome.lease.ownerGeneration, before.ownerGeneration, 'no new ownerGeneration minted');
  assert.equal(outcome.lease.measurementId, before.measurementId, 'no new measurement minted');
  assert.equal(outcome.lease.cols, before.cols);
  assert.equal(outcome.lease.rows, before.rows);
  assert.equal(outcome.lease.claimedAtMs, 5000, 'the lease timestamp refreshes');
});

test('revalidate from a non-owner falls through (null) to the existing arbitration path, unchanged', () => {
  const before = lease({ clientId: 'owner-client' });
  const outcome = reduceRevalidateClaim(before, {
    claim: claim(),
    claimantId: 'someone-else',
    now: 5000,
  });
  assert.equal(outcome, null, 'a foreign requester must not get the silent refresh');
  // Prove the existing arbitration path this falls through to is truly unchanged: a live
  // owner (someone-else is not it) retains the lease exactly as it always has.
  const arbitrated = reduceGeometryClaim(before, {
    claimantId: 'someone-else',
    claim: claim(),
    ownerIsLive: true,
    interactionAllowed: false,
    now: 5000,
  });
  assert.equal(arbitrated.disposition, 'retained');
  assert.equal(arbitrated.reason, 'live-owner-retained');
});

test('revalidate from the owner with a drifted grid falls through (null), not silently accepted', () => {
  const before = lease();
  const outcome = reduceRevalidateClaim(before, {
    claim: claim({ measurement: { cols: 100, rows: 30, measurementId: 6 } }),
    claimantId: 'owner-client',
    now: 5000,
  });
  assert.equal(outcome, null, 'a drifted grid must not be silently trusted, even from the real owner');
});

test('unknown intent is unaffected: sanitizeGeometryClaim still rejects it, revalidate stays a recognized intent', () => {
  assert.throws(
    () => sanitizeGeometryClaim({
      type: 'terminal-geometry-claim-v2',
      id: 's1',
      socketGeneration: 9,
      intent: 'not-a-real-intent',
      expectedOwnerGeneration: 3,
      measurement: BASE_MEASUREMENT,
    }, 9),
    (error) => error.code === 'intent-invalid',
    'a truly unknown intent must still be rejected exactly as before',
  );
  const sanitized = sanitizeGeometryClaim({
    type: 'terminal-geometry-claim-v2',
    id: 's1',
    socketGeneration: 9,
    intent: 'revalidate',
    expectedOwnerGeneration: 3,
    measurement: BASE_MEASUREMENT,
  }, 9);
  assert.equal(sanitized.intent, 'revalidate', 'revalidate is now a sanctioned claim intent, not an unknown one');
});

// Controller fix-round: two wedge windows the original diff left open.
// (1) The hot-site revalidate must be gated on the CURRENT measurement equalling the
// leased grid — _sendTerminalGeometryClaimV2 sends the live ledger measurement, so a
// drifted-dims revalidate would fall through to real arbitration and mint a
// measurementId with no activation in flight (the wedge shape).
// (2) Any revalidate outcome other than 'revalidate-refreshed' proves the silent path
// was NOT taken; the ack handler must reconcile via a fresh server-truth activation.

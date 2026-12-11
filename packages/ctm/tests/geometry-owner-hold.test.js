'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const {
  geometryFocusClaimDecision,
} = require('../lib/geometry-focus-owner');

const HOLD_MS = 10_000;
const GRACE_MS = 30_000;
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S6: moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S6: moved apiAttachSession */;
const createResponse = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8');

test('alternating interaction queues competing owners during the minimum hold', () => {
  let owner = 'a';
  let ownerClaimedAt = 0;
  let claims = 1;

  for (let now = 200; now < HOLD_MS; now += 200) {
    const requester = owner === 'a' ? 'b' : 'a';
    const decision = geometryFocusClaimDecision({
      ownerIsLive: true,
      ownerIsRequester: requester === owner,
      interaction: true,
      viewerCount: 2,
      ownerClaimedAt,
      now,
      minHoldMs: HOLD_MS,
    });
    assert.equal(decision.action, 'queue');
    assert.equal(decision.dueAt, HOLD_MS);
  }

  const matured = geometryFocusClaimDecision({
    ownerIsLive: true,
    ownerIsRequester: false,
    interaction: true,
    viewerCount: 2,
    ownerClaimedAt,
    now: HOLD_MS,
    minHoldMs: HOLD_MS,
  });
  if (matured.action === 'claim') claims += 1;
  assert.equal(matured.action, 'claim');
  assert.equal(claims, 2);
});

test('visibility and attach never displace a live owner', () => {
  for (const reason of ['visibility', 'attach']) {
    assert.deepEqual(geometryFocusClaimDecision({
      ownerIsLive: true,
      ownerIsRequester: false,
      interaction: false,
      viewerCount: 2,
      ownerClaimedAt: 0,
      now: HOLD_MS * 2,
      minHoldMs: HOLD_MS,
    }), { action: 'retain', reason: 'non-interaction' }, reason);
  }
});

test('departure grace parks the PTY grid until interaction or expiry', () => {
  assert.deepEqual(geometryFocusClaimDecision({
    ownerIsLive: false,
    ownerIsRequester: false,
    interaction: false,
    viewerCount: 1,
    departGraceUntil: GRACE_MS,
    now: 1_000,
  }), { action: 'park', dueAt: GRACE_MS, reason: 'departure-grace' });

  assert.equal(geometryFocusClaimDecision({
    ownerIsLive: false,
    ownerIsRequester: false,
    interaction: true,
    viewerCount: 1,
    departGraceUntil: GRACE_MS,
    now: 1_000,
  }).action, 'claim');

  assert.equal(geometryFocusClaimDecision({
    ownerIsLive: false,
    ownerIsRequester: false,
    interaction: false,
    viewerCount: 1,
    departGraceUntil: GRACE_MS,
    now: GRACE_MS,
  }).action, 'claim');
});

test('single-viewer sessions retain immediate claim behavior without a departure grace', () => {
  assert.equal(geometryFocusClaimDecision({
    ownerIsLive: false,
    ownerIsRequester: false,
    interaction: false,
    viewerCount: 1,
    departGraceUntil: 0,
    now: 1,
  }).action, 'claim');
});

test('fresh and resumed PTY output both schedule secondary snapshot progress', () => {
  const freshStart = createResponse.indexOf('function flushOutput()');
  const resumedStart = server.indexOf('function flushOutput2()');
  assert.ok(freshStart >= 0 && resumedStart >= 0);
  const fresh = createResponse.slice(freshStart, createResponse.indexOf('const processPtyData', freshStart));
  const resumed = server.slice(resumedStart, server.indexOf('function flushForcedOutput2', resumedStart));
  assert.match(fresh, /_scheduleSecondaryPush\(runtime\.session, runtime\.id, 'output'\)/);
  assert.match(resumed, /_scheduleSecondaryPush\(session, tabId, 'output'\)/);
});

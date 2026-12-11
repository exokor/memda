'use strict';
// @test-inputs: ../server.js ../server/

// The converged-row contract.
//
// The contract: a row whose committed signature already equals the staged one contributes NOTHING to
// a client's plan — on any tick, including the 60 s full reconcile whose batch stages every session
// id (lib/dirty-projection-queue.js:28-36, server/init/12.js:85-87). A plan with zero rows that is
// keepalive-due is `metadataOnly` (the 152 B `keepaliveFrame(now)`,
// lib/session-status-runtime.js:1098) and carries the same liveness: staleness is per CONNECTION
// (public/js/session-phase.js:169-209, STALE_FRAME_MS 15 s, any frame counts), so no row needs
// re-sending for the feed to read fresh. Changed and never-delivered rows are unchanged: full payload.
//
// Measured on the pre-fix tree: the removed `else if (keepaliveDue)` branch re-sent a
// `_heartbeatKeepaliveProjection` of every converged row — 1,103 B/row, 33,102 B for 30 idle
// sessions, where the keepalive frame carries the same liveness.
//
// Harness: `server.js` cannot be required from a test (it boots the server), so the plan is sliced
// out of the composed logical source with the shared brace-balanced slicer and run in a vm sandbox
// over the handful of free names it reads — the same pattern tests/heartbeat-dirty-projection.test.js
// uses for this plan. The logical reader strips the split's `S.<name>` rewrite, so the sandbox
// supplies those names bare.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The layout, never a spelling of it (tools/layout-literal-lint.js).
const CTM_DIR = projectDirs(path.resolve(__dirname, '..', '..', '..')).ctm;
const SERVER_SRC = readLogicalSource(path.join(CTM_DIR, 'server.js'));

const NOW = 1_700_000_000_000;
const KEEPALIVE_MS = 9_000;
const MOBILE_INTERVAL_MS = 15_000;
const SESSION_COUNT = 30;

// The fix deletes `_heartbeatKeepaliveProjection` with its only caller. On a tree that still
// carries the pre-fix branch the real function is sliced too, so the failing-first run drives the
// shipping code path rather than a stand-in.
const KEEPALIVE_PROJECTION_DEFINED = /function _heartbeatKeepaliveProjection\(/.test(SERVER_SRC);

function loadPlan() {
  const sandbox = {
    _heartbeatClientDelivery: new WeakMap(),
    _HEARTBEAT_KEEPALIVE_MS: KEEPALIVE_MS,
    _tunnelLaneGovernor: { MOBILE_ACTIVITY_INTERVAL_MS: MOBILE_INTERVAL_MS },
  };
  vm.createContext(sandbox);
  const names = ['_heartbeatClientDeliveryState', '_heartbeatDeliveryPlan'];
  if (KEEPALIVE_PROJECTION_DEFINED) names.push('_heartbeatKeepaliveProjection');
  // Post-fix the call is gone; the stand-in keeps a stale caller from throwing instead of failing.
  else sandbox._heartbeatKeepaliveProjection = entry => (entry && entry.payload) || null;
  for (const name of names) {
    const { text } = extractFunctionSource(SERVER_SRC, name, { kind: 'function' });
    vm.runInContext(`${text}\nthis.${name} = ${name};`, sandbox);
  }
  return sandbox;
}

// The staged-memo shape `_heartbeatProjection` writes: the committed signature plus the full payload
// the wire carries when that signature CHANGED (`tokens`/`restoreInterruption` included — the
// keepalive projection drops both, so their presence proves a row is a full row, not a keepalive).
function stagedRows(count = SESSION_COUNT) {
  const memo = new Map();
  for (let index = 0; index < count; index += 1) {
    const id = `s${index}`;
    memo.set(id, {
      signature: `sig:${id}:v1`,
      payload: {
        id,
        status: 'idle',
        statusReason: 'idle:hook-stop',
        statusTimestamp: NOW - 1_000,
        ts: NOW - 5_000,
        verdictAt: NOW - 1_000,
        evidenceAges: { agentOutput: 5_000 },
        tokens: { total: 1_234 },
        restoreInterruption: null,
      },
    });
  }
  return memo;
}

function committedSignatures(memo) {
  const signatures = new Map();
  for (const [id, entry] of memo) signatures.set(id, entry.signature);
  return signatures;
}

function clientFor(sandbox, opts = {}) {
  const client = opts.surface ? { clientBuild: { surface: opts.surface } } : {};
  const state = sandbox._heartbeatClientDeliveryState(client);
  if (opts.signatures) state.signatures = opts.signatures;
  state.lastKeepaliveAt = opts.lastKeepaliveAt === undefined ? NOW - 60_000 : opts.lastKeepaliveAt;
  if (opts.lastMobileDeliveryAt !== undefined) state.lastMobileDeliveryAt = opts.lastMobileDeliveryAt;
  return client;
}

test('(1) a converged client gets no rows on a keepalive-due batch — metadataOnly keepalive', () => {
  const sandbox = loadPlan();
  const staged = stagedRows();
  const client = clientFor(sandbox, { signatures: committedSignatures(staged) }); // every row already committed
  const plan = sandbox._heartbeatDeliveryPlan(client, staged, null, NOW);
  assert.equal(plan.rows.length, 0, 'no converged row is re-sent');
  assert.equal(plan.metadataOnly, true, 'zero rows + keepaliveDue == the 152 B keepalive frame');
  assert.equal(plan.refreshesAllLiveness, false);
});

test('(2) one changed row among 30 sends exactly that row, as its full payload', () => {
  const sandbox = loadPlan();
  const staged = stagedRows();
  const signatures = committedSignatures(staged);
  signatures.set('s7', 'sig:s7:v0'); // this client has not seen s7's current revision
  const client = clientFor(sandbox, { signatures });
  const plan = sandbox._heartbeatDeliveryPlan(client, staged, null, NOW);
  const changed = staged.get('s7');
  assert.equal(plan.rows.length, 1, 'the changed row only — the other 29 are converged');
  assert.equal(plan.rows[0], changed.payload, 'identity: the full payload object, not a keepalive projection');
  assert.ok('tokens' in plan.rows[0], 'a full row still carries tokens');
  assert.deepEqual(Array.from(plan.deliveredSignatures, ([id, signature]) => [id, signature]), [['s7', changed.signature]]);
  assert.equal(plan.metadataOnly, false);
  assert.equal(plan.refreshesAllLiveness, false, '1 of 30 rows is not all-liveness');
});

test('(3) a never-delivered client still gets every full payload, all-liveness', () => {
  const sandbox = loadPlan();
  const staged = stagedRows();
  const client = clientFor(sandbox, { signatures: new Map(), lastKeepaliveAt: 0 });
  const plan = sandbox._heartbeatDeliveryPlan(client, staged, null, NOW);
  assert.equal(plan.rows.length, SESSION_COUNT);
  for (const entry of staged.values()) {
    assert.ok(plan.rows.includes(entry.payload), `${entry.payload.id} arrives as its own payload`);
  }
  const arrived = Array.from(plan.rows);
  assert.deepEqual(arrived, Array.from(staged.values()).map(entry => entry.payload));
  assert.equal(arrived[0].tokens.total, 1_234, 'first delivery is the full row');
  assert.equal(plan.refreshesAllLiveness, true, 'every active row was sent');
  assert.equal(plan.metadataOnly, false);
});

test('(4) a mobile client inside its 15 s window is unchanged — empty plan, not metadataOnly', () => {
  const sandbox = loadPlan();
  const staged = stagedRows();
  const client = clientFor(sandbox, {
    surface: 'mobile',
    signatures: new Map(),
    lastKeepaliveAt: 0,
    lastMobileDeliveryAt: NOW - 5_000, // inside MOBILE_ACTIVITY_INTERVAL_MS
  });
  const plan = sandbox._heartbeatDeliveryPlan(client, staged, null, NOW);
  assert.equal(plan.rows.length, 0);
  assert.equal(plan.metadataOnly, false, 'the gate returns before the keepalive decision');
  assert.equal(plan.refreshesAllLiveness, false);
});

test('a converged client on a tick that is not keepalive-due gets nothing at all', () => {
  const sandbox = loadPlan();
  const staged = stagedRows();
  const client = clientFor(sandbox, { signatures: committedSignatures(staged), lastKeepaliveAt: NOW - 1_000 });
  const plan = sandbox._heartbeatDeliveryPlan(client, staged, null, NOW);
  assert.equal(plan.rows.length, 0);
  assert.equal(plan.metadataOnly, false, 'nothing to say and no keepalive due');
  assert.equal(plan.refreshesAllLiveness, false);
});

test('an empty batch keeps the keepalive shape, and a dropped row keeps its committed signature', () => {
  const sandbox = loadPlan();
  const client = clientFor(sandbox, { signatures: new Map([['gone', 'sig:gone:v1']]), lastKeepaliveAt: 0 });
  const plan = sandbox._heartbeatDeliveryPlan(client, new Map([['gone', null]]), new Set(), NOW);
  assert.equal(plan.rows.length, 0);
  assert.equal(plan.metadataOnly, true, 'a session the snapshot dropped contributes no row');
  assert.equal(plan.refreshesAllLiveness, false, 'no active rows is not all-liveness');
});

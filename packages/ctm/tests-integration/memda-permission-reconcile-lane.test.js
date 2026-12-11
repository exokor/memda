'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const db = require('../db');
const { reconcileForwardingMemdaPermissions } = require('../lib/memda-permission-reply');
const { getDbOwnerDispatchDeclaration, assertDbOwnerOpDispatch } = require('../lib/db-owner-op-registry');
const tempDb = require('../tests/helpers/temp-db');

// The permission-reconciler urgent-lane contract:
// claimMemdaPermissionResolution / commitMemdaPermissionResolution /
// expireOpenMemdaPermissions are classified 'user-blocking' in
// db-owner-op-registry.js. assertDbOwnerOpDispatch throws
// "user-blocking DB owner operations must use the urgent lane" for any
// user-blocking op dispatched without priority:'urgent'. The 15s background
// forwarding reconciler (server.js _memdaPermissionReconcileTimer ->
// reconcileForwardingMemdaPermissions) must dispatch these ops with
// priority:'urgent' so the assert passes BY CONSTRUCTION, not because the
// assert was loosened or the ops were reclassified as background.
//
// This test exercises the REAL assertDbOwnerOpDispatch (not a stub) by
// wrapping db.js's claim/commit functions in a fake db-owner-client that
// performs the exact same declaration lookup + assert the real worker
// (workers/db-owner-worker.js _pump()) performs before running an op, using
// the SAME actionOptions priority map server.js wires into
// dbModule.configureOwnerMutations() for these two op names.

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-permission-reconcile-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  const suffix = randomUUID();
  const requestId = `request-${suffix}`;
  const expected = {
    permissionContextId: `context-${suffix}`, ctmSessionId: 'ctm-1', memdaSessionId: `session-${suffix}`,
    turnId: `turn-${suffix}`, toolCallId: `call-${suffix}`, actionHash: 'a'.repeat(64), planHash: 'b'.repeat(64),
    intentHash: suffix.replaceAll('-', '').padEnd(64, 'c'), intentRevision: 1,
  };
  db.addApprovalDecision({
    sessionId: 'ctm-1', toolName: 'run_shell', commandSummary: 'echo ok', decision: 'escalated',
    memdaRequestId: requestId, permissionSchemaVersion: 2,
    approvalOptions: ['allow_once', 'deny'], ...expected,
  });
  return { dir, expected, requestId };
}

// Mirrors server.js's `dbModule.configureOwnerMutations(..., { actionOptions })`
// wiring (`_prepareDbOwnerAndArm` in server.js) for exactly the two ops the
// reconciler calls, then runs every dispatch through the real registry
// assert — same op name, same priority lookup, same throw path a caller with
// a missing/wrong actionOptions entry would hit.
function makeDispatchingDbModule(actionOptions) {
  function dispatch(action, args) {
    const declaration = getDbOwnerDispatchDeclaration('runDbMutation', { action, args });
    assertDbOwnerOpDispatch(declaration, { priority: actionOptions[action]?.priority, op: action });
    return db[action](...args);
  }
  return {
    claimMemdaPermissionResolution: (...args) => dispatch('claimMemdaPermissionResolution', args),
    commitMemdaPermissionResolution: (...args) => dispatch('commitMemdaPermissionResolution', args),
    listForwardingMemdaPermissionResolutions: (...args) => db.listForwardingMemdaPermissionResolutions(...args),
  };
}

test('reconciler dispatches claim+commit at urgent priority and terminalizes a forwarding row in one call', async () => {
  const { dir, expected, requestId } = fixture();
  try {
    // Put the row into 'forwarding' state the way a real client claim would —
    // this exercises the same claim path the reconciler's own dispatch will
    // re-run through, so the fixture and the assertion under test share one
    // code path.
    const claimed = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'reconcile-resolution', decision: 'allow', mode: 'once',
    });
    assert.equal(claimed.code, 'permission_claimed');
    assert.equal(db.listForwardingMemdaPermissionResolutions().length, 1);

    const urgentDbModule = makeDispatchingDbModule({
      claimMemdaPermissionResolution: { priority: 'urgent' },
      commitMemdaPermissionResolution: { priority: 'urgent' },
    });
    const memdaClient = {
      async requestJson() {
        return { status: 200, json: { ok: true, code: 'permission_resolved' } };
      },
    };

    // Real assertDbOwnerOpDispatch runs inside dispatch(); if the priority
    // wiring regresses, this throws instead of resolving. ReconcileForwardingMemdaPermissions
    // no longer reads the forwarding list itself (that's off-thread now, see
    // lib/memda-permission-reconcile-read.js) -- read it here the same way the tick would.
    const rows = db.listForwardingMemdaPermissionResolutions();
    const results = await reconcileForwardingMemdaPermissions({ db: urgentDbModule, memdaClient, rows });
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 200);

    assert.equal(db.listForwardingMemdaPermissionResolutions().length, 0);
    const row = db.listApprovalDecisions({ sessionId: 'ctm-1' }).find((entry) => entry.memda_request_id === requestId);
    assert.equal(row.forward_state, 'terminal');
    assert.equal(row.decision, 'approved');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression guard: dispatching claim at the default (non-urgent) priority throws the real lane assert', async () => {
  const { dir, expected, requestId } = fixture();
  try {
    db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'reconcile-resolution-2', decision: 'allow', mode: 'once',
    });
    // No actionOptions entries at all -> dispatch() falls back to the
    // registry's default priority ('high'), reproducing exactly the throw
    // the urgent wiring exists to prevent when the actionOptions wiring for these op names is
    // missing or dropped. resolveMemdaPermissionV2 catches the throw from
    // db.claimMemdaPermissionResolution and reports it as a typed 503 rather
    // than letting it escape as an unhandled rejection — assert on that typed
    // outcome, and assert the underlying error is in fact the lane assert
    // (not some other failure masquerading as 503).
    const noPriorityDbModule = makeDispatchingDbModule({});
    const memdaClient = { async requestJson() { return { status: 200, json: { ok: true } }; } };
    const rows = db.listForwardingMemdaPermissionResolutions();
    const results = await reconcileForwardingMemdaPermissions({ db: noPriorityDbModule, memdaClient, rows });
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 503);
    assert.equal(results[0].code, 'permission_service_unavailable');
    assert.match(results[0].error, /user-blocking DB owner operations must use the urgent lane/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('expireOpenMemdaPermissions is also classified user-blocking and requires the urgent lane', () => {
  const declaration = getDbOwnerDispatchDeclaration('runDbMutation', { action: 'expireOpenMemdaPermissions', args: [] });
  assert.equal(declaration.opClass, 'user-blocking');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(declaration, { priority: 'urgent', op: 'expireOpenMemdaPermissions' }));
  assert.throws(
    () => assertDbOwnerOpDispatch(declaration, { priority: 'high', op: 'expireOpenMemdaPermissions' }),
    /user-blocking DB owner operations must use the urgent lane/,
  );
});

// server.js's actionOptions map (wired in _prepareDbOwnerAndArm via
// dbModule.configureOwnerMutations) is the single place the reconciler's
// three user-blocking ops actually get their urgent priority in production.
// Source-scan it so a future edit that drops one of these entries fails a
// fast unit test instead of surfacing as a silent 15s throw loop in prod.
test('server.js wires urgent priority for all three memda-permission user-blocking ops', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  for (const action of ['claimMemdaPermissionResolution', 'commitMemdaPermissionResolution', 'expireOpenMemdaPermissions']) {
    const re = new RegExp(`${action}:\\s*\\{\\s*priority:\\s*'urgent'`);
    assert.match(serverSource, re, `server.js actionOptions must set priority:'urgent' for ${action}`);
  }
});

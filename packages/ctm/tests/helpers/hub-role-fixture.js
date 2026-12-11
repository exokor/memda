'use strict';

// Integration fixture:
// The REAL hub-role facade over a fresh in-memory core handle, plus an
// in-process dispatch through the REAL lib/api-router with an explicit owner auth context.
//
// INTEGRATION-ONLY. This module requires lib/api-router, which tools/classify-test-tier.js treats as
// a heavy require (HEAVY_REQUIRE_API_RE): any *.test.js that imports it is classified integration
// and must live under tests-integration/. The unit tier must never import this helper — the two pure
// resolveOwnerMachineChannel cases stay in tests/machine-self-outbound-only.test.js.
//
// Every Database this module opens is tracked so a caller can bound its own handles:
//   const deps = createHubRoleTestDeps();
//   ...
//   test.after(() => closeAllHubRoleFixtures());

const { Readable } = require('node:stream');
const assert = require('node:assert/strict');

const Database = require('better-sqlite3');

const { createHubRoleStore } = require('../../lib/storage/hub-role-store');
const realHubRole = require('../../lib/hub-role');
const realPopulation = require('../../lib/population-configuration');
const { dispatchApi } = require('../../lib/api-router');

const T0 = 1_700_000_000_000; // a fixed hub clock; never Date.now()

const OPEN_DBS = [];

function closeDb(db) {
  const index = OPEN_DBS.indexOf(db);
  if (index >= 0) OPEN_DBS.splice(index, 1);
  try { db.close(); } catch { /* expected: an already-closed handle is not an error */ }
}

/**
 * {dbModule, hubRole, population, selfInstanceId, now} over a fresh in-memory core handle — the
 * production facades, no stubs — plus `db` and a `cleanup()` for this fixture's own handle.
 *
 * `opts.poolId` / `opts.knownMachineIds` configure the population-configuration cache the
 * same way server/init/13.js does (a lazy pool-id accessor and a closure over the enabled registry
 * rows), so an owner set exercises the production pool/root fences rather than a stub's.
 */
function createHubRoleTestDeps(selfInstanceId = 'box-self', machines = [], opts = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createHubRoleStore({ getCoreDb: () => db });
  const now = typeof opts.now === 'function' ? opts.now : () => T0;
  const known = typeof opts.knownMachineIds === 'function'
    ? opts.knownMachineIds
    : () => (Array.isArray(opts.knownMachineIds)
      ? opts.knownMachineIds
      : machines.map((row) => String((row && row.instanceId) || '')).filter(Boolean));
  realHubRole._resetForTests();
  realHubRole.configure({
    db: { hubRoleStoreMutate: (op, args) => store.mutate(op, args) },
    selfInstanceId: () => selfInstanceId,
    now,
  });
  realPopulation._resetForTests();
  realPopulation.configure({
    db: { hubRoleStoreMutate: (op, args) => store.mutate(op, args) },
    selfInstanceId: () => selfInstanceId,
    poolId: typeof opts.poolId === 'function' ? opts.poolId : () => String(opts.poolId || ''),
    knownMachineIds: known,
    now,
    onChanged: typeof opts.onChanged === 'function' ? opts.onChanged : null,
  });
  return {
    db,
    // The registry rows this scenario needs are supplied EXPLICITLY: a standalone test must not
    // depend on a roster an earlier case happened to seed.
    dbModule: { hubRoleStoreMutate: (op, args) => store.mutate(op, args), listMachineRows: () => machines },
    hubRole: realHubRole,
    population: realPopulation,
    selfInstanceId: () => selfInstanceId,
    now,
    cleanup: () => closeDb(db),
  };
}

/** Close every Database this fixture opened (the bounded handle cleanup for a file's test.after). */
function closeAllHubRoleFixtures() {
  while (OPEN_DBS.length) closeDb(OPEN_DBS[OPEN_DBS.length - 1]);
}

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; return this; },
  };
}

/** One in-process request through the REAL router (and the real handler), with an explicit auth. */
async function dispatchOwnerCall(method, pathname, auth, body) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from([Buffer.from(payload)]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.ctmAuth = auth;
  const res = fakeRes();
  const handled = await dispatchApi(req, res, new URL(`http://localhost${pathname}`), {});
  return { handled, res };
}

/** The owner auth context the in-process scenarios use. */
function ownerAuth() {
  return { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'local', owner: true };
}

/** The owner PRINCIPAL context the facade's owner ops require (no HTTP layer involved). */
function ownerContext() {
  return { isOwner: true, principalId: 'owner-1' };
}

/**
 * Drive the REAL facade through one owner role commit
 * and hand back the durable operation the store now holds. There is NO stub here — the returned
 * operation is the one `read` reports as the CURRENT row (`resulting_revision = role.revision`), which
 * is exactly what a restart must resume. `enabled: false` needs `acknowledgeLocalOnly` (or a known
 * alternate hub), so the defaulted value keeps the demotion scenarios honest rather than special.
 */
async function commitHubRole(deps, { enabled, requestId, expectedRevision, historyMode = 'on-demand', acknowledgeLocalOnly = !enabled } = {}) {
  const owner = ownerContext();
  const preflight = await deps.hubRole.preflightHubRole(
    { enabled, historyMode, expectedRevision, acknowledgeLocalOnly },
    owner,
  );
  assert.ok(preflight.preflightId, 'a preflight mints an id');
  const committed = await deps.hubRole.setHubRole(
    { preflightId: preflight.preflightId, requestId, expectedRevision },
    owner,
  );
  assert.equal(committed.role.revision, expectedRevision + 1, 'one owner commit moves the role revision by exactly one');
  return committed.operation;
}

/**
 * The OWNER loopback path assigns `fleet-updates` to an explicit target instance — exactly
 * what the owner dashboard does — and returns the response header map a coordinator caller must now
 * send. The revision is READ BACK from the owner write and asserted to be a positive safe integer; it
 * is never hardcoded, so a fixture cannot pin a number production owns. `asLocal` is the caller's own
 * trusted on-box request function (the real HTTP child, or an in-process dispatch).
 */
async function assignFleetUpdatesFromOwner(asLocal, assigneeInstanceId) {
  const res = await asLocal('PUT', '/api/machine-responsibilities/fleet-updates', {
    body: { assigneeInstanceId, expectedRevision: 0 },
  });
  assert.equal(res.status, 200, `the owner must be able to assign fleet-updates: ${res.json ? JSON.stringify(res.json) : res.text}`);
  const revision = res.json && res.json.responsibility && res.json.responsibility.revision;
  assert.ok(Number.isSafeInteger(revision) && revision > 0,
    `the owner write must return a positive safe-integer revision, saw ${revision}`);
  assert.equal(res.json.responsibility.assigneeInstanceId, assigneeInstanceId, 'the owner write named the coordinator it returns');
  return { 'x-ctm-fleet-coordinator-revision': String(revision) };
}

module.exports = {
  createHubRoleTestDeps, closeAllHubRoleFixtures, dispatchOwnerCall, ownerAuth, ownerContext, commitHubRole,
  assignFleetUpdatesFromOwner,
};

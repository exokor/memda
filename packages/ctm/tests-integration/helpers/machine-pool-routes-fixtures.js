'use strict';

// Fixtures extracted from tests-integration/machine-pool-routes.test.js so the test
// file stays under the file-size cap. Moved verbatim; only require paths changed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dispatchApi } = require('../../lib/api-router');

const POOL_ID = 'wxyz234567ab';

// The env-era credential, still configured so the fallback path is live on the same box.
const ENV_PEER_TOKEN = 'wp2a-env-peer-token';
const USER_TOKEN = 'wp2a-user-token';
const PEER_ID = 'box-a';

/** The refusal code a failed request reports — `{error}` from the auth gate, `{code}` from the
 * proxy/router layers; both spellings are asserted through this one reader. */
function failureCode(res) {
  return (res.json && (res.json.code || res.json.error)) || '';
}

const T0 = 1_700_000_000_000; // a fixed hub clock; never Date.now()

// --- fakes ---------------------------------------------------------------------------------

/** In-memory stand-in for db.js's machines owner functions (write path via dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  return {
    rows,
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    upsertMachineRow(row) {
      const previous = rows.get(row.instanceId) || { health: 'unknown', healthDetail: '', lastSeenAt: 0 };
      rows.set(row.instanceId, {
        instanceId: row.instanceId,
        displayName: row.displayName || '',
        url: row.url,
        memdaUrl: row.memdaUrl || '',
        enabled: Number(row.enabled ?? 1) ? 1 : 0,
        health: previous.health,
        healthDetail: previous.healthDetail,
        lastSeenAt: previous.lastSeenAt,
      });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
    deleteMachineRow: (instanceId) => (rows.delete(instanceId) ? 1 : 0),
  };
}

function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box-a', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0, ...overrides,
  };
}

/** The store seam: a store-like object that records every appended row, synchronously. */
function createFakeTransitions() {
  const rows = [];
  return { rows, append(row) { rows.push(row); return Promise.resolve(); } };
}

/**
 * Manifest fetch double over a set of LIVE hosts. `live` maps `host:port` -> instance id; a host not
 * in it throws (unreachable). Non-manifest reads (the sign-in/host-stats/models side probes) throw
 * too — none of them is a liveness miss, and the walk under test never depends on their answers.
 */
function manifestFetch(live = {}) {
  return async (url) => {
    const { host, pathname } = new URL(url);
    if (pathname !== '/api/sync/manifest') throw new Error('ECONNREFUSED');
    if (!Object.prototype.hasOwnProperty.call(live, host)) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: live[host] } }) };
  };
}

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; return this; },
  };
}

async function call(method, pathname) {
  const url = new URL(`http://localhost${pathname}`);
  const res = fakeRes();
  const handled = await dispatchApi({ method, headers: {} }, res, url, {});
  return { handled, res };
}

const HUB_ROLE_CAPABILITIES = ['hub-role-v1', 'catalog-interest-v1'];
const UNCONFIGURED_ROLE = {
  configured: false, enabled: false, revision: 0, state: 'unconfigured',
  historyMode: 'existing', coordinatorIds: [],
};

function assertSafeRoleSummary(role) {
  assert.deepEqual(Object.keys(role).sort(), [
    'capabilities', 'configured', 'coordinatorIds', 'enabled', 'historyMode', 'revision', 'state', 'updatedAt',
  ]);
  assert.deepEqual(role.capabilities, HUB_ROLE_CAPABILITIES);
  return role;
}

const { resolveOwnerMachineChannel } = require('../../lib/owner-machine-channel');
const hubRoleApi = require('../../lib/api/hub-role');
// The in-process owner-scenario harness (REAL facade over an in-memory core handle + a REAL
// api-router dispatch with an explicit auth context) is shared with the moved case; the
// aliases below keep every existing call site in this file unchanged.
const {
  createHubRoleTestDeps: hubRoleTestDeps,
  closeAllHubRoleFixtures,
  dispatchOwnerCall: orchestratorCall,
  ownerAuth,
  assignFleetUpdatesFromOwner,
} = require('../../tests/helpers/hub-role-fixture');

module.exports = {
  POOL_ID,
  ENV_PEER_TOKEN,
  USER_TOKEN,
  PEER_ID,
  failureCode,
  T0,
  createFakeDb,
  machineRow,
  createFakeTransitions,
  manifestFetch,
  fakeRes,
  call,
  HUB_ROLE_CAPABILITIES,
  UNCONFIGURED_ROLE,
  assertSafeRoleSummary,
  resolveOwnerMachineChannel,
  hubRoleApi,
  hubRoleTestDeps,
  closeAllHubRoleFixtures,
  orchestratorCall,
  ownerAuth,
  assignFleetUpdatesFromOwner,
};

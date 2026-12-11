'use strict';

// @test-inputs: ../lib/plugin-parity/expected.js ../lib/plugin-parity/runtime.js ../lib/api/plugin-parity.js ../lib/api/hub-role.js ../lib/peer-sign.js ../lib/api/pool-config.js ../lib/pool-config.js ../lib/pool-config-adapters.js ../lib/pool-config-registry.js ../lib/migrations/v79-pool-config-registers.js

// The pool's
// EXPECTED plugin set — the pure validator, its ONE owner-write surface, the replicated adapter, and
// the adopt-from-report builder.
//
//   validateExpected accepts a valid set and refuses each code with its field
//   The owner PUT on one node replicates to a peer through the pool's own sweep — and the
//          peer's STORE ends up holding the value, so a later reconcile has something to read
//   Trust: a peer/sync/reach source is owner_required; an on-box agent caller needs a grant
//   The generic override is refused (even for a valid authored value) before the adapter runs;
//          an incoming value with no setBy is recorded unservable and never applied
//   Adopt builds entries from ACTIVE CTM inventory records and copies a spec ONLY from pins
//
// Tier: UNIT. In-process nodes with INJECTED deps only — a raw in-memory better-sqlite3 handle, an
// in-memory settings store behind the REAL adapters (lib/pool-config-adapters.js, so the replicated
// apply is exercised for real), the REAL registry, and a fake `forward` that dispatches GET/PUT
// straight to the target node's `snapshot()`/`applyIncoming`. No server, no port, no real timer, no
// file on disk. Machine names and plugin ids are neutral placeholders (hub-h / box-a / box-b /
// example-alpha) and every spec is `file://` or `example.invalid` — never a real box, plugin or repo.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const { createAdapters } = require('../lib/pool-config-adapters');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');
const expected = require('../lib/plugin-parity/expected');
const api = require('../lib/api/plugin-parity');
const poolConfigApi = require('../lib/api/pool-config');
const peerSign = require('../lib/peer-sign');
const { internalCallerProof } = require('@memda/shared/internal-caller-proof');

const BASE_NOW = 1_700_000_000_000;
const KEY = 'pool.plugins.expected';
const SETTING = 'pool_plugins_expected';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

// A valid pinned git spec: a full-sha ref is pinned by construction (packages/shared/plugin-install/git-pin.js),
// so the validator accepts it with no remote runner. The host is example.invalid — never a real remote.
const GIT_SPEC_A = `git+https://example.invalid/example-alpha.git#${SHA_A}`;

// ---- shared harness ------------------------------------------------------------------------------

function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

// The CTM settings store behind the expected-set adapter: `getSetting`/`setSetting`/`deleteSetting`
// over a Map (the three the ctmSetting adapter's read/apply/clear already use).
function makeSettings() {
  const map = new Map();
  return {
    map,
    getSetting(name, fallback) { return map.has(name) ? map.get(name) : fallback; },
    setSetting(name, value) { map.set(name, value); },
    deleteSetting(name) { map.delete(name); },
  };
}

function rowOf(node, key) {
  return node.db.prepare('SELECT * FROM pool_config_registers WHERE key = ?').get(key) || null;
}

// One in-process node: its own core db, its own settings store, the REAL adapters, its own pool.
function makeNode({ instanceId, hub = false, machineRows = [], forward, now = () => BASE_NOW } = {}) {
  const db = makeDb();
  const settings = makeSettings();
  const adapters = createAdapters({ db: settings });
  const pool = createPoolConfig({
    db,
    registry,
    adapters,
    selfInstanceId: instanceId,
    machineRows: () => (hub ? machineRows : []),
    forward,
    now,
    log: { warn() {}, info() {}, error() {} },
  });
  return { instanceId, db, settings, pool };
}

// A fake forwardMachineHttp: GET -> the target's snapshot, PUT -> the target's applyIncoming.
function makeForward(nodesByInstance) {
  const calls = [];
  const forward = async ({ machine, method, body }) => {
    calls.push({ instanceId: machine && machine.instanceId, method, body });
    const node = nodesByInstance.get(machine && machine.instanceId);
    if (!node) return { ok: false, code: 'machine_unreachable', error: 'no such node' };
    if (method === 'GET') return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(node.pool.snapshot()) };
    if (method === 'PUT') {
      const registers = JSON.parse(body || '{}').registers || [];
      const result = await node.pool.applyIncoming(registers);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(result) };
    }
    return { ok: false, code: 'bad_method', error: method };
  };
  return { forward, calls };
}

// ---- the API module harness ----------------------------------------------------------------------

const TOKEN = 'test-internal-caller-token';

function makeRes() {
  return { statusCode: 0, body: null };
}

function makeReq(body, auth = {}) {
  return { body, ctmAuth: auth, headers: {}, rawHeaders: [] };
}

const OWNER_AUTH = { authenticated: true, source: 'browser', isLoopback: true, principalId: 'owner-local' };

// The OWNER MACHINE CHANNEL caller the PEER's Fix handler sees. It carries the pool
// bearer's peer-control scope and a PROVEN owner identity (lib/peer-sign `isOwnerMachine`), so it is
// admitted by the TARGET-side `peerOwner` branch — while `ownerPrincipal` refuses it, because a
// machine credential is never the owner's own browser. The self-id seam below is the ONE test-only
// hook (no test edits the identity module).
const OWNER_CHANNEL_BOX = 'box-a';
test.before(() => { peerSign._setProbeSelfInstanceIdForTests(() => OWNER_CHANNEL_BOX); });
test.after(() => { peerSign._setProbeSelfInstanceIdForTests(null); });

/** A request shaped like the owner channel's dial of the TARGET-side `POST /api/pool/plugins/fix`. */
function makePeerOwnerReq(body) {
  const req = makeReq(body, {
    authenticated: true,
    source: 'sync',
    isLoopback: false,
    scopes: new Set(['sync', 'peer-control']),
    peerInstanceId: 'hub-owner',
    proven: true,
    provenInstanceId: OWNER_CHANNEL_BOX,
    keyid: OWNER_CHANNEL_BOX,
  });
  req.method = 'POST';
  req.url = '/api/pool/plugins/fix';
  return req;
}

// Point lib/api/plugin-parity.js at one node's pool + settings, with fakes for the transport seams.
function configureApi(node, overrides = {}) {
  api.configure({
    pool: node.pool,
    db: node.settings,
    readJsonRequestBody: async (req) => req.body,
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    internalCallerToken: () => TOKEN,
    now: () => BASE_NOW,
    // The production wiring (server/init/09.js) hands the API its own instance id, so the self-vs-peer
    // branch of the Fix (and the self-only default of adopt) matches the box under test rather than
    // whatever identity store this process happens to have.
    selfInstanceId: node.instanceId,
    ...overrides,
  });
}

function withCallerProof(req) {
  req.headers['x-internal-caller-proof'] = internalCallerProof(TOKEN);
  return req;
}

// ==================================================================================================
// validateExpected
// ==================================================================================================

describe('validateExpected accepts a valid set and refuses each code with its field', () => {
  test('a valid set normalises: v forced to 1, plugins sorted by id, entry fields trimmed', () => {
    const result = expected.validateExpected({
      v: 1,
      plugins: [
        { id: 'example-zeta', version: '2.0.0' },
        { id: 'example-alpha', commit: SHA_A, spec: ` ${GIT_SPEC_A} ` },
      ],
      setBy: 'owner-local',
      setAt: 1234,
      strictExtras: false,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, {
      v: 1,
      plugins: [
        { id: 'example-alpha', commit: SHA_A, spec: GIT_SPEC_A },
        { id: 'example-zeta', version: '2.0.0' },
      ],
      setBy: 'owner-local',
      setAt: 1234,
      strictExtras: false,
    });
  });

  test('expected_invalid: a non-object, a bad v, and a non-array plugins each name their field', () => {
    assert.deepEqual(expected.validateExpected(null), { ok: false, code: 'expected_invalid', field: 'value' });
    assert.deepEqual(expected.validateExpected('nope'), { ok: false, code: 'expected_invalid', field: 'value' });
    assert.deepEqual(expected.validateExpected({ v: 3, plugins: [] }), { ok: false, code: 'expected_invalid', field: 'v' });
    assert.deepEqual(expected.validateExpected({ plugins: {} }), { ok: false, code: 'expected_invalid', field: 'plugins' });
  });

  test('entry_invalid: a non-object entry, a missing id, and no version/commit each name their field', () => {
    assert.deepEqual(expected.validateExpected({ plugins: ['x'] }), { ok: false, code: 'entry_invalid', field: 'plugins[0]' });
    assert.deepEqual(expected.validateExpected({ plugins: [{ version: '1.0.0' }] }), { ok: false, code: 'entry_invalid', field: 'plugins[0].id' });
    assert.deepEqual(expected.validateExpected({ plugins: [{ id: 'example-alpha' }] }), { ok: false, code: 'entry_invalid', field: 'plugins[0]' });
  });

  test('commit_invalid: a commit that is not a full 40-hex sha', () => {
    const result = expected.validateExpected({ plugins: [{ id: 'example-alpha', commit: 'abc123' }] });
    assert.deepEqual(result, { ok: false, code: 'commit_invalid', field: 'plugins[0].commit' });
  });

  test('spec_unpinned: a git spec whose ref is a movable name', () => {
    const result = expected.validateExpected({
      plugins: [{ id: 'example-alpha', version: '1.0.0', spec: 'git+https://example.invalid/example-alpha.git#main' }],
    });
    assert.deepEqual(result, { ok: false, code: 'spec_unpinned', field: 'plugins[0].spec' });
  });

  test('spec_has_credentials: URL userinfo is refused whatever the pin state', () => {
    const result = expected.validateExpected({
      plugins: [{ id: 'example-alpha', version: '1.0.0', spec: `git+https://user:pass@example.invalid/example-alpha.git#${SHA_A}` }],
    });
    assert.deepEqual(result, { ok: false, code: 'spec_has_credentials', field: 'plugins[0].spec' });
  });

  test('duplicate_id: the second occurrence names its own index', () => {
    const result = expected.validateExpected({
      plugins: [{ id: 'example-alpha', version: '1.0.0' }, { id: 'example-alpha', version: '2.0.0' }],
    });
    assert.deepEqual(result, { ok: false, code: 'duplicate_id', field: 'plugins[1].id' });
  });
});

// ==================================================================================================
// buildExpectedFromReport (adopt)
// ==================================================================================================

describe('adopt builds entries from ACTIVE CTM inventory records and copies a spec only from pins', () => {
  const report = {
    plugins: {
      ctm: {
        plugins: [
          { id: 'example-alpha', version: '1.2.3', commit: SHA_A, status: 'active' },
          { id: 'example-beta', version: '2.0.0', commit: SHA_B, status: 'failed' },
          { id: 'example-gamma', version: '3.0.0', status: 'disabled' },
          { id: 'example-delta', commit: SHA_B, status: 'active' },
        ],
      },
      pins: [{ id: 'example-alpha', spec: GIT_SPEC_A }],
    },
  };

  test('only active records become entries; a spec comes only from that box\'s pins', () => {
    const candidate = expected.buildExpectedFromReport(report, { setBy: 'owner-local', now: () => BASE_NOW });
    assert.deepEqual(candidate, {
      v: 1,
      plugins: [
        { id: 'example-alpha', version: '1.2.3', commit: SHA_A, spec: GIT_SPEC_A },
        { id: 'example-delta', commit: SHA_B },
      ],
      setBy: 'owner-local',
      setAt: BASE_NOW,
      strictExtras: false,
    });
    // The candidate is writable as-is: the caller's validateExpected accepts it.
    assert.equal(expected.validateExpected(candidate).ok, true);
  });

  test('a report with no pins contributes no specs — never an invented one', () => {
    const candidate = expected.buildExpectedFromReport(
      { plugins: { ctm: { plugins: [{ id: 'example-alpha', version: '1.0.0', status: 'active' }] } } },
      { setBy: 'owner-local', now: () => BASE_NOW },
    );
    assert.deepEqual(candidate.plugins, [{ id: 'example-alpha', version: '1.0.0' }]);
  });

  // The adopt fetch is the injected collector when one is configured, so the owner can seed the
  // expected set from ANY box in the pool (not just this machine's self-only default).
  test('adopt fetches the named PEER box through an injected collector and builds from ITS report', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const fetched = [];
    const collector = {
      fetchMachineReport: async (machineId) => {
        fetched.push(machineId);
        if (machineId !== 'box-b') return null;
        return {
          instanceId: 'box-b',
          displayName: 'box-b',
          plugins: {
            ctm: {
              plugins: [
                { id: 'example-alpha', version: '1.2.3', commit: SHA_A, status: 'active' },
                { id: 'example-beta', version: '2.0.0', status: 'failed' },
              ],
            },
            pins: [{ id: 'example-alpha', spec: GIT_SPEC_A }],
          },
        };
      },
    };
    configureApi(node, { collector });
    const res = makeRes();
    await api.handleAdopt(makeReq({ machineId: 'box-b' }, OWNER_AUTH), res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(fetched, ['box-b'], 'the collector fetched exactly the named box');
    const expectedSet = res.body.expected;
    assert.equal(expectedSet.setBy, 'owner-local');
    assert.deepEqual(expectedSet.plugins, [
      { id: 'example-alpha', version: '1.2.3', commit: SHA_A, spec: GIT_SPEC_A },
    ], 'only box-b\'s ACTIVE record, with the pin copied from box-b');
    // The write landed in the same store the adapter reads.
    assert.deepEqual(node.settings.map.get(SETTING), expectedSet);
  });

  test('adopt answers 502 machine_report_unavailable when the collector has no report for the box', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    configureApi(node, { collector: { fetchMachineReport: async () => null } });
    const res = makeRes();
    await api.handleAdopt(makeReq({ machineId: 'box-b' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.body, { ok: false, code: 'machine_report_unavailable' });
    assert.equal(node.settings.map.has(SETTING), false, 'a failed fetch wrote nothing');
  });

  test('an explicit fetchMachineReport dep still wins over the collector (compatibility)', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    let collectorCalled = false;
    configureApi(node, {
      collector: { fetchMachineReport: async () => { collectorCalled = true; return null; } },
      fetchMachineReport: async () => ({
        plugins: { ctm: { plugins: [{ id: 'example-alpha', version: '9.9.9', status: 'active' }] } },
      }),
    });
    const res = makeRes();
    await api.handleAdopt(makeReq({ machineId: 'box-b' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 200);
    assert.equal(collectorCalled, false, 'the explicit dep short-circuits the collector');
    assert.deepEqual(res.body.expected.plugins, [{ id: 'example-alpha', version: '9.9.9' }]);
  });
});

// ==================================================================================================
// The owner PUT replicates through the pool's own sweep
// ==================================================================================================

describe('the owner PUT on the hub replicates to a member with the same value, rev and store', () => {
  test('the member snapshot carries the expected set and the hub rev, and the member store holds it', async () => {
    const nodes = new Map();
    const { forward } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, machineRows: [{ instanceId: 'box-b' }], forward });
    const B = makeNode({ instanceId: 'box-b' });
    nodes.set('hub-h', H);
    nodes.set('box-b', B);

    configureApi(H);
    // The FIRST capture on any machine is a rev-0 seed (there is no hub privilege), so a second
    // owner PUT is what makes the register carry a real HLC rev — the rev that must travel to the peer.
    const seed = makeRes();
    await api.handleExpectedPut(makeReq({ plugins: [{ id: 'example-alpha', version: '0.0.1' }] }, OWNER_AUTH), seed);
    assert.equal(seed.statusCode, 200);

    const res = makeRes();
    await api.handleExpectedPut(
      makeReq({ plugins: [{ id: 'example-alpha', version: '1.0.0' }] }, OWNER_AUTH),
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.expected.setBy, 'owner-local');
    assert.equal(res.body.expected.plugins.length, 1);
    const hubRev = res.body.rev;
    assert.ok(hubRev > 0, 'the hub published a real rev');

    // The hub's own register now carries the value at that rev.
    const hubRow = rowOf(H, KEY);
    assert.deepEqual(JSON.parse(hubRow.value_json), res.body.expected);
    assert.equal(Number(hubRow.rev), hubRev);

    await H.pool.sweepMembers();

    const memberRow = rowOf(B, KEY);
    assert.ok(memberRow, 'the member received the register');
    assert.deepEqual(JSON.parse(memberRow.value_json), res.body.expected, 'the member tracks the same value');
    assert.equal(Number(memberRow.rev), hubRev, 'the member tracks the hub rev');

    const viewReg = B.pool.snapshot().registers.find((row) => row.key === KEY);
    assert.deepEqual(viewReg.value, res.body.expected, 'the member snapshot serves the same value');
    assert.equal(viewReg.rev, hubRev, 'the member snapshot serves the same rev');

    // The member's STORE took the value too: the adapter WRITES the settings row
    // on the replicated path, so a later reconcile on box-b has the expected set to read. The refusal
    // lives on the generic override route (lib/pool-config.js `setOverride`, registry `override:false`),
    // not here — otherwise every peer would hold a row that says "served" over an empty store.
    assert.deepEqual(B.settings.map.get(SETTING), res.body.expected, 'the member store took the replicated expectation');
    assert.equal(memberRow.status, 'served', 'the member row reads served over a real store read-back');
    assert.deepEqual(JSON.parse(memberRow.store_json), res.body.expected, 'the read-back is the expected set');
  });
});

// ==================================================================================================
// The trust rule
// ==================================================================================================

describe('the trust rule — peer/sync/reach sources and un-granted agent callers are owner_required', () => {
  test('a peer-control / sync / reach-grant source, or any peerInstanceId, is 403 owner_required', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    configureApi(node);
    const sources = ['machine-pool', 'reach-grant', 'sync', 'peer-control'];
    for (const source of sources) {
      const res = makeRes();
      await api.handleExpectedPut(
        makeReq({ plugins: [{ id: 'example-alpha', version: '1.0.0' }] }, { authenticated: true, source, isLoopback: true, principalId: 'peer-1' }),
        res,
      );
      assert.equal(res.statusCode, 403, `${source} must be refused`);
      assert.deepEqual(res.body, { ok: false, code: 'owner_required' });
    }
    const res = makeRes();
    await api.handleExpectedPut(
      makeReq({ plugins: [{ id: 'example-alpha', version: '1.0.0' }] }, { authenticated: true, source: 'browser', isLoopback: true, principalId: 'peer-1', peerInstanceId: 'box-x' }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { ok: false, code: 'owner_required' });
  });

  test('an on-box agent caller (internal-caller proof) with no accepted grant is 403 owner_required', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    configureApi(node, { checkOwnerGrant: async () => ({ ok: false }) });
    const req = withCallerProof(makeReq({ plugins: [{ id: 'example-alpha', version: '1.0.0' }] }, OWNER_AUTH));
    const res = makeRes();
    await api.handleExpectedPut(req, res);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { ok: false, code: 'owner_required' });
    assert.equal(node.settings.map.has(SETTING), false, 'a refused caller never wrote the store');
  });

  test('the same agent caller with an accepted grant is 200', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    let seen = null;
    configureApi(node, {
      checkOwnerGrant: async ({ grantId, kind }) => { seen = { grantId, kind }; return { ok: grantId === 'grant-ok' }; },
    });
    const req = withCallerProof(makeReq({ plugins: [{ id: 'example-alpha', version: '1.0.0' }], grantId: 'grant-ok' }, OWNER_AUTH));
    const res = makeRes();
    await api.handleExpectedPut(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(seen, { grantId: 'grant-ok', kind: 'pool_plugins_expected' });
  });

  test('a plain loopback owner with no caller proof needs no grant', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    configureApi(node, { checkOwnerGrant: async () => ({ ok: false }) });
    const res = makeRes();
    await api.handleExpectedPut(makeReq({ plugins: [{ id: 'example-alpha', version: '1.0.0' }] }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
  });
});

// ==================================================================================================
// The generic override is refused, and an un-authored value is never applied
// ==================================================================================================

describe('the generic override is refused and an incoming value with no setBy is not applied', () => {
  const good = { v: 1, plugins: [{ id: 'example-alpha', version: '1.0.0' }], setBy: 'owner-local', setAt: 1, strictExtras: false };

  test('setOverride refuses even a VALID authored value, before the adapter runs (override_refused/owner_written)', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    await assert.rejects(
      () => node.pool.setOverride(KEY, good),
      (error) => {
        assert.equal(error.code, 'override_refused');
        assert.equal(error.status, 422);
        assert.equal(error.upstreamCode, 'owner_written');
        return true;
      },
    );
    assert.equal(rowOf(node, KEY), null, 'a refused override left no register');
    assert.equal(node.settings.map.has(SETTING), false, 'the store was never written');
  });

  test('setOverride refuses an INVALID value the same way — the owner-written guard fires BEFORE validation', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    await assert.rejects(
      () => node.pool.setOverride(KEY, { v: 1, plugins: [{ id: 'example-alpha' }], setBy: 'owner-local' }),
      (error) => { assert.equal(error.code, 'override_refused'); assert.equal(error.status, 422); assert.equal(error.upstreamCode, 'owner_written'); return true; },
    );
    assert.equal(rowOf(node, KEY), null, 'no register either way');
  });

  test('a REPLICATED well-formed value writes the store and the row reads served', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const result = await node.pool.applyIncoming([{ key: KEY, value: good, rev: BASE_NOW + 1000, origin_instance_id: 'hub-h' }]);
    assert.ok(result.applied.includes(KEY), 'the row was written');
    const row = rowOf(node, KEY);
    assert.equal(row.status, 'served', 'the replicated value is servable');
    assert.equal(row.status_code, '', 'a served row carries no refusal code');
    assert.deepEqual(node.settings.map.get(SETTING), good, 'the peer store took the replicated expectation');
    assert.deepEqual(JSON.parse(row.store_json), good, 'the read-back is the expectation');
  });

  test('the hook fires for a replicated well-formed value, and a throwing listener is swallowed', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const seen = [];
    const boom = () => { throw new Error('subscriber exploded'); };
    const unsub = expected.onApplied(boom);
    const stop = expected.onApplied((value) => seen.push(value));
    try {
      await node.pool.applyIncoming([{ key: KEY, value: good, rev: BASE_NOW + 1000, origin_instance_id: 'hub-h' }]);
    } finally {
      stop();
      unsub();
    }
    assert.equal(seen.length, 1, 'the good listener saw exactly one apply');
    assert.deepEqual(seen[0].plugins, [{ id: 'example-alpha', version: '1.0.0' }]);
  });

  test('the OVERRIDE ROUTE itself answers 422 override_refused / upstream_code owner_written', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    poolConfigApi.configure({
      pool: node.pool,
      readJsonRequestBody: async (req) => req.body,
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    });
    const res = makeRes();
    await poolConfigApi.handleOverridePut(
      makeReq({ value: good }, OWNER_AUTH),
      res,
      `/api/pool/config/${KEY}/override`,
      { 1: KEY },
    );
    assert.equal(res.statusCode, 422, 'the generic override route refuses the owner-written key');
    assert.deepEqual(res.body, { ok: false, code: 'override_refused', upstream_code: 'owner_written' });
    assert.equal(rowOf(node, KEY), null, 'the register is untouched by the refusal');
  });

  test('an incoming replicated value with an empty setBy is recorded unservable and never applied', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const incoming = { v: 1, plugins: [{ id: 'example-alpha', version: '1.0.0' }], setBy: '', setAt: 1, strictExtras: false };
    const result = await node.pool.applyIncoming([{ key: KEY, value: incoming, rev: BASE_NOW + 1000, origin_instance_id: 'hub-h' }]);
    assert.ok(result.applied.includes(KEY), 'the row was written (it tracks the rev)');
    const row = rowOf(node, KEY);
    assert.equal(row.status, 'unservable');
    assert.equal(row.status_code, 'setby_required');
    assert.equal(row.store_json, 'null', 'the store read-back is empty — the value was never applied');
    assert.equal(node.settings.map.has(SETTING), false, 'the store never took the un-authored value');
  });

  test('an incoming INVALID pinch is recorded unservable with the validator code, not retried', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const incoming = { v: 1, plugins: [{ id: 'example-alpha', commit: 'abc123' }], setBy: 'owner-local', setAt: 1, strictExtras: false };
    const result = await node.pool.applyIncoming([{ key: KEY, value: incoming, rev: BASE_NOW + 1000, origin_instance_id: 'hub-h' }]);
    assert.ok(result.applied.includes(KEY), 'the row was written (it tracks the rev)');
    const row = rowOf(node, KEY);
    assert.equal(row.status, 'unservable', 'an unservable value is not retried');
    assert.equal(row.status_code, 'commit_invalid', "the validator's own code rides on the row");
    assert.equal(node.settings.map.has(SETTING), false, 'the invalid value never reached the store');
  });
});

// ==================================================================================================
// registry wiring: the key resolves to the expected-set adapter
// ==================================================================================================

describe('registry row', () => {
  test('pool.plugins.expected is a pool row on the poolPluginsExpected adapter', () => {
    const entry = registry.poolKeys().find((row) => row.key === KEY);
    assert.ok(entry, 'the registry carries pool.plugins.expected');
    assert.equal(entry.scope, 'pool');
    assert.equal(entry.adapter, 'poolPluginsExpected');
    assert.equal(entry.arg, SETTING);
    // The owner-written flag is what fences the generic override route — without it the key
    // would be overridable and the owner's route would be one of two writers.
    assert.equal(entry.override, false, 'the row is marked owner-written');
  });
});

// ==================================================================================================
// The owner's Fix (POST /api/pool/plugins/fix)
// ==================================================================================================

describe('the Fix route reconciles the owner\'s box and refuses everyone else', () => {
  // A runtime stub: it records how often `fix()` ran and answers the summary/restart a test wires in.
  function fixRuntime({ summary = { at: 1, trigger: 'fix', installed: [], failed: [], needsSource: [], disabledExtras: [] }, restart = null } = {}) {
    const calls = { fix: 0 };
    return {
      calls,
      runtime: {
        fix: async () => { calls.fix += 1; return { summary, restart }; },
        run: async () => summary,
        lastSummary: () => summary,
        pendingRestart: () => false,
      },
    };
  }

  test('a non-owner caller (a peer/sync/reach source, or no auth) is 403 owner_required', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    configureApi(node, { runtime: rt });
    for (const auth of [{ authenticated: true, source: 'peer-control', isLoopback: true, principalId: 'peer-1' }, {}]) {
      const res = makeRes();
      await api.handleFix(makeReq({}, auth), res);
      assert.equal(res.statusCode, 403, `${JSON.stringify(auth)} must be refused`);
      assert.deepEqual(res.body, { ok: false, code: 'owner_required' });
    }
    assert.equal(calls.fix, 0, 'a refused caller never reconciles');
  });

  test('the owner with an empty machineId fixes THIS box and returns the summary + restart', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const summary = { at: 1, trigger: 'fix', installed: ['example-alpha'], failed: [], needsSource: [], disabledExtras: [] };
    const { runtime: rt, calls } = fixRuntime({ summary, restart: { status: 'scheduled' } });
    configureApi(node, { runtime: rt, listMachines: () => [{ instanceId: 'box-b' }] });
    const res = makeRes();
    await api.handleFix(makeReq({}, OWNER_AUTH), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.machineId, 'box-a');
    assert.deepEqual(res.body.summary, summary);
    assert.deepEqual(res.body.restart, { status: 'scheduled' });
    assert.equal(calls.fix, 1);
  });

  test('the owner naming THIS box\'s own id fixes it locally', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    configureApi(node, { runtime: rt });
    const res = makeRes();
    await api.handleFix(makeReq({ machineId: 'box-a' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.machineId, 'box-a');
    assert.equal(calls.fix, 1);
  });

  test('the owner naming a KNOWN peer forwards over the owner channel and returns the peer\'s own answer', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    const peerSummary = { at: 9, trigger: 'fix', installed: ['example-beta'], failed: [], needsSource: [], disabledExtras: [] };
    const forwards = [];
    configureApi(node, {
      runtime: rt,
      listMachines: () => [{ instanceId: 'box-b' }],
      forwardOwnerRoute: async (machineId, routeName, body) => {
        forwards.push({ machineId, routeName, body });
        return { ok: true, status: 200, payload: { ok: true, machineId: 'box-b', summary: peerSummary, restart: null } };
      },
    });
    const res = makeRes();
    await api.handleFix(makeReq({ machineId: 'box-b' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.machineId, 'box-b');
    assert.deepEqual(res.body.summary, peerSummary, 'the PEER\'s own reconcile summary is returned');
    assert.equal(res.body.forwardedTo, 'box-b');
    assert.deepEqual(forwards, [{ machineId: 'box-b', routeName: 'pluginsFix', body: { machineId: 'box-b' } }],
      'it dialled exactly one owner-channel forward, for the named route');
    assert.equal(calls.fix, 0, 'the coordinator never runs install commands for another box');
  });

  test('a forward REFUSAL keeps its status and its named code', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    configureApi(node, {
      runtime: rt,
      listMachines: () => [{ instanceId: 'box-b' }],
      forwardOwnerRoute: async () => ({ ok: false, status: 502, payload: { ok: false, code: 'machine_unreachable' } }),
    });
    const res = makeRes();
    await api.handleFix(makeReq({ machineId: 'box-b' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, 'machine_unreachable');
    assert.equal(calls.fix, 0);
  });

  test('a KNOWN peer with NO forwarder wired is a named 502, never a local run for another box', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    configureApi(node, { runtime: rt, listMachines: () => [{ instanceId: 'box-b' }] });
    const res = makeRes();
    await api.handleFix(makeReq({ machineId: 'box-b' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, 'forward_failed');
    assert.equal(calls.fix, 0, 'the coordinator never runs install commands for another box');
  });

  test('a forward that THROWS is a named 502 forward_failed, never a bodyless 500', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    configureApi(node, {
      runtime: rt,
      listMachines: () => [{ instanceId: 'box-b' }],
      forwardOwnerRoute: async () => { throw new Error('socket closed'); },
    });
    const res = makeRes();
    await api.handleFix(makeReq({ machineId: 'box-b' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, 'forward_failed');
    assert.equal(calls.fix, 0);
  });

  test('a peer-owner request (the owner channel) may only fix THIS box — a foreign machineId is 400 forward_refused', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    let forwarded = 0;
    configureApi(node, {
      runtime: rt,
      listMachines: () => [{ instanceId: 'box-b' }],
      forwardOwnerRoute: async () => { forwarded += 1; return { ok: true, status: 200, payload: {} }; },
    });
    const res = makeRes();
    await api.handleFix(makePeerOwnerReq({ machineId: 'box-b' }), res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { ok: false, code: 'forward_refused' });
    assert.equal(forwarded, 0, 'a terminal peer-owner request never forwards again');
    assert.equal(calls.fix, 0, 'and it never reconciles a foreign box');
  });

  test('a peer-owner request for THIS box runs the local reconcile', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const summary = { at: 1, trigger: 'fix', installed: [], failed: [], needsSource: [], disabledExtras: [] };
    const { runtime: rt, calls } = fixRuntime({ summary });
    configureApi(node, { runtime: rt });
    const res = makeRes();
    await api.handleFix(makePeerOwnerReq({}), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.machineId, 'box-a');
    assert.deepEqual(res.body.summary, summary);
    assert.equal(calls.fix, 1);
  });

  test('a NON-owner, non-peer-owner caller (no peer-control scope) is 403 owner_required', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    configureApi(node, { runtime: rt });
    const req = makeReq({}, {
      authenticated: true, source: 'sync', isLoopback: false, scopes: new Set(['sync']), proven: true, provenInstanceId: OWNER_CHANNEL_BOX,
    });
    req.method = 'POST';
    req.url = '/api/pool/plugins/fix';
    const res = makeRes();
    await api.handleFix(req, res);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { ok: false, code: 'owner_required' });
    assert.equal(calls.fix, 0);
  });

  test('an UNKNOWN machineId answers 404 unknown_machine and never reconciles', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const { runtime: rt, calls } = fixRuntime();
    configureApi(node, { runtime: rt, listMachines: () => [{ instanceId: 'box-b' }] });
    const res = makeRes();
    await api.handleFix(makeReq({ machineId: 'box-zzz' }, OWNER_AUTH), res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.code, 'unknown_machine');
    assert.equal(calls.fix, 0);
  });

  test('with no runtime wired the route answers 503 plugin_parity_unavailable', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    require('../lib/plugin-parity/runtime')._resetSharedForTests();
    configureApi(node, { runtime: null });
    const res = makeRes();
    await api.handleFix(makeReq({}, OWNER_AUTH), res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'plugin_parity_unavailable');
  });

  test('a runtime that throws is 502 fix_failed, never a bodyless 500', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    configureApi(node, { runtime: { fix: async () => { throw new Error('engine exploded'); } } });
    const res = makeRes();
    await api.handleFix(makeReq({}, OWNER_AUTH), res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, 'fix_failed');
  });

  test('the fix route is registered on the API router', () => {
    const rows = api.PLUGIN_PARITY_NEVER_ROWS.filter((row) => row.method === 'POST' && row.path === '/api/pool/plugins/fix');
    assert.equal(rows.length, 1, 'the fix route has exactly one declared row');
  });
});

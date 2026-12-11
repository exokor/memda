'use strict';
const S = require('../state');
const createFake = require('../parts/01-create-fake');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const T0 = 1_700_000_000_000;



test('every per-machine leg carries the credential peerHeadersFor picks for THAT machine', async () => {
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-member', url: 'http://member:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'box-legacy', url: 'http://legacy:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  const pool = { Authorization: 'Bearer ctmpool1_testpool.secret', 'X-CTM-Forwarded-By': 'self-1' };
  const env = { Authorization: 'Bearer legacy-env-token', 'X-CTM-Sync-Peer': 'legacy' };
  const headersFor = (instanceId) => (instanceId === 'box-member' ? pool : env);

  const inner = createFake.machineFetch({
    manifests: { 'member:3556': createFake.manifestBody('box-member'), 'legacy:3556': createFake.manifestBody('box-legacy') },
    logins: { 'member:3556': createFake.loginStateBody(true, true), 'legacy:3556': createFake.loginStateBody(false, false) },
    stats: { 'member:3556': createFake.hostStatsBody({ at: T0, load1: 1 }), 'legacy:3556': createFake.hostStatsBody({ at: T0, load1: 2 }) },
  });
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, headers: init.headers }); return inner(url, init); };

  await S.registry.probeMachinesOnce({ fetchImpl }, { db, peerHeadersFor: headersFor, machinePool: createFake.createNoPool(), now: () => T0 });

  assert.ok(seen.length > 0);
  for (const call of seen) {
    const expected = call.url.includes('//member:3556/') ? pool : env;
    // The leg is a signed peer dial — its OWN target's credential AND that credential's
    // Ed25519 proof (keyid derived from `X-CTM-Sync-Peer` / `X-CTM-Forwarded-By`), verified here.
    createFake.assertSignedPeerDial(call.url, call.headers, expected);
  }
  // The boxes' chains run concurrently, so each box's OWN dial order is pinned
  // (the available-agents, inventory and availability legs ride the same pass and credential).
  const legs = ['sync/manifest', 'access/status', 'providers/login-state', 'models/available-agents', 'agent-skills/inventory', 'models/availability', 'host/stats?latest=1'];
  for (const host of ['member', 'legacy']) {
    assert.deepEqual(seen.map((call) => call.url).filter((url) => url.includes(`//${host}:3556/`)), legs.map((leg) => `http://${host}:3556/api/${leg}`));
  }
});

test('the test seam clears every cache (host stats and the cached manifest executionHost)', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  await S.registry.probeMachinesOnce(
    {
      fetchImpl: createFake.machineFetch({
        manifests: { 'box:3556': createFake.manifestBody('box-1', { displayName: 'Box A', favorite: true }) },
        stats: { 'box:3556': createFake.hostStatsBody({ at: T0, load1: 1 }) },
      }),
    },
    { db, machinePool: createFake.createNoPool(), now: () => T0 },
  );
  assert.notEqual(S.registry.hostStatsFor('box-1'), null);
  assert.equal(S.registry.listMachines({ db }).machines[0].favorite, true);

  S.registry._resetMachineRegistryStateForTests();
  assert.equal(S.registry.hostStatsFor('box-1'), null);
  assert.equal(S.registry.listMachines({ db }).machines[0].favorite, false, 'the cached manifest is gone too');
});

// --- The box skill-inventory read
// the RETURN path. The hub reads each reachable box's OWN skill inventory on the SAME
// tick and the SAME per-instance 60 s stamp as its sign-in truth — this module still owns no timer of
// its own — classifies it against the hub's own build and the base the BOX reported, and surfaces the
// result on the row as `skills.onBox`. Nothing is ever copied in either direction.

/** A plausible item hash; the rules compare strings, so distinctness is all a fixture needs. */
S.skillHash = (ch) => `sha256:${ch.repeat(64)}`;

test('a box inventory lands on the row as skills.onBox within ONE sweep, classified against the hub own build', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const buildCalls = [];
  const buildAgentBundle = async (opts) => {
    buildCalls.push(opts);
    return {
      items: [
        { agent: 'claude', kind: 'skill', name: 'hub-only', itemHash: S.skillHash('a') },
        // A Claude plugin is never a box row's counterpart — it must not create a `same`.
        { agent: 'claude', kind: 'plugin', name: 'plug@market', itemHash: S.skillHash('b') },
      ],
    };
  };
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    inventories: {
      'box:3556': createFake.inventoryBody({
        skills: [
          createFake.boxSkillRow('box-only', S.skillHash('c')),
          // CTM's own copy is never a proposal the user is asked to review.
          createFake.boxSkillRow('delegate', S.skillHash('d'), { managed: 'ctm-managed' }),
          createFake.boxSkillRow('pristine', S.skillHash('e'), { managed: 'agent-bundle' }),
        ],
      }),
    },
  });

  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), buildAgentBundle, now: () => T0 });

  // The hub walks its OWN tree once, for the BOX's platform — and reads the box once.
  assert.deepEqual(buildCalls, [{ targetPlatform: 'linux' }]);
  assert.deepEqual(fetchImpl.callsFor('/api/agent-skills/inventory'), ['http://box:3556/api/agent-skills/inventory']);

  // The row carries the classification, and a hash the box never sent is never invented: the hub's
  // own item is not in `onBox` at all.
  assert.deepEqual(S.registry.listMachines({ db }).machines[0].skills, {
    sentTreeHash: null,
    sentAt: 0,
    sentCount: 0,
    heldBack: [],
    // The plugin names the last push carried; nothing was pushed in this test.
    plugins: [],
    pushError: null,
    // No push has carried timings yet, and "none yet" is null — never a zeroed set.
    pushTimings: null,
    onBox: [{
      agent: 'claude',
      name: 'box-only',
      state: 'new_on_box',
      boxHash: S.skillHash('c'),
      hubHash: null,
      baseHash: null,
    }],
    checkedAt: T0,
    // The same block carries this hub's per-machine plugin exclusions — none here, since
    // `listMachines` was called with no `excludePluginsFor` provider.
    excludePlugins: [],
  });
});

test('a recorded push and a later inventory read are ONE block on the row (the review card input)', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const sentTreeHash = S.skillHash('f');
  S.registry.recordAgentBundlePush('box-1', { ok: true, treeHash: sentTreeHash, sentCount: 2, heldBack: [] }, { now: () => T0 });

  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    inventories: {
      'box:3556': createFake.inventoryBody({
        skills: [createFake.boxSkillRow('box-only', S.skillHash('c'))],
        base: { treeHash: sentTreeHash, items: [{ agent: 'claude', kind: 'skill', name: 'box-only', itemHash: S.skillHash('9') }] },
      }),
    },
  });
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), buildAgentBundle: async () => ({ items: [] }), now: () => T0 });

  const skills = S.registry.listMachines({ db }).machines[0].skills;
  assert.equal(skills.sentTreeHash, sentTreeHash, 'the push half');
  assert.equal(skills.sentCount, 2);
  // The base came from the BOX (the adjustment), so `hub == base` never holds for a box skill the
  // hub does not have — it is new_on_box, not changed_on_box or conflict.
  assert.equal(skills.onBox[0].state, 'new_on_box');
  assert.equal(skills.onBox[0].baseHash, S.skillHash('9'));
  assert.equal(skills.checkedAt, T0, 'the inventory half');
});

// --- The failed-push path --------------------------------------------------
// A failed push keeps the box's own reason as `pushError.message`; `pushError.code` is unchanged, so
// nothing that branches on `agent_bundle_push_http_<n>` changes.

test('a failed push stamps the box’s own reason as pushError.message (code unchanged)', () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1' })]);
  S.registry.recordAgentBundlePush('box-1', {
    ok: false,
    code: 'agent_bundle_push_http_403',
    detail: 'missing check answered 403',
    boxCode: 'agent_bundle_peer_unidentified',
  }, { now: () => T0 });

  const skills = S.registry.listMachines({ db }).machines[0].skills;
  assert.equal(skills.pushError.code, 'agent_bundle_push_http_403');
  assert.equal(skills.pushError.message, 'agent_bundle_peer_unidentified', 'the box said why');
  assert.equal(skills.pushError.at, T0);
  // A failed push changes nothing about the last successful push's fields.
  assert.equal(skills.sentTreeHash, null);
});

test('without a boxCode there is no message key at all (never an empty string)', () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1' })]);
  S.registry.recordAgentBundlePush('box-1', { ok: false, code: 'agent_bundle_push_timeout' }, { now: () => T0 });

  const skills = S.registry.listMachines({ db }).machines[0].skills;
  assert.equal(skills.pushError.code, 'agent_bundle_push_timeout');
  assert.equal(skills.pushError.at, T0);
  assert.ok(!Object.prototype.hasOwnProperty.call(skills.pushError, 'message'), 'no fabricated reason');
});

test('pushTimings keeps finite numbers only; pushError.continuing only when true', () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1' })]);
  const view = () => S.registry.listMachines({ db }).machines[0].skills;

  assert.equal(view(), null, 'nothing pushed, nothing read and nothing excluded is no block at all');

  // A push that outlived the caller's wait: the failure is stamped `continuing`, the timings keep
  // ONLY the finite numbers (`bad:'x'` is dropped).
  S.registry.recordAgentBundlePush('box-1', {
    ok: false, code: 'agent_bundle_push_timeout', continuing: true, timings: { buildMs: 5, bad: 'x' },
  }, { now: () => T0 });
  assert.equal(view().pushError.continuing, true);
  assert.equal(view().pushError.at, T0);
  assert.deepEqual(view().pushTimings, { buildMs: 5 });
  assert.ok(!Object.prototype.hasOwnProperty.call(view().pushError, 'message'), 'no fabricated reason');

  const revision = S.registry.registryRevision();
  S.registry.recordAgentBundlePush('box-1', {
    ok: false, code: 'agent_bundle_push_timeout', continuing: true, timings: { buildMs: 5, bad: 'x' },
  }, { now: () => T0 });
  assert.equal(S.registry.registryRevision(), revision, 're-stamping the same result is not a change');

  // The LATE ok clears pushError exactly as an on-time ok does, and keeps its OWN timings.
  S.registry.recordAgentBundlePush('box-1', {
    ok: true, treeHash: S.skillHash('f'), sentCount: 1, heldBack: [], timings: { manifestMs: 30, bogus: null },
  }, { now: () => T0 + 5 });
  assert.equal(view().pushError, null);
  assert.equal(view().sentTreeHash, S.skillHash('f'));
  assert.deepEqual(view().pushTimings, { manifestMs: 30 });

  // And `continuing` is ABSENT — not false — when the push did not outlive its caller.
  S.registry.recordAgentBundlePush('box-1', { ok: false, code: 'agent_bundle_push_http_500' }, { now: () => T0 + 10 });
  assert.ok(!Object.prototype.hasOwnProperty.call(view().pushError, 'continuing'));
  assert.equal(view().pushTimings, null, 'a result with no timings stores null');
});

test('the inventory shares the sign-in 60 s gate — a second tick inside 60 s does not re-read it', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    logins: { 'box:3556': createFake.loginStateBody(true, true) },
    inventories: { 'box:3556': createFake.inventoryBody({ skills: [createFake.boxSkillRow('box-only', S.skillHash('c'))] }) },
  });
  const deps = { db, machinePool: createFake.createNoPool(), buildAgentBundle: async () => ({ items: [] }), now: () => now };

  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/agent-skills/inventory').length, 1);

  now = T0 + 59_999;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/agent-skills/inventory').length, 1, 'inside the window the classification is reused');
  assert.equal(S.registry.listMachines({ db }).machines[0].skills.checkedAt, T0);

  now = T0 + 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/agent-skills/inventory').length, 2, 'at 60 s the box is re-read');
  assert.equal(S.registry.listMachines({ db }).machines[0].skills.checkedAt, T0 + 60_000);
  // The read rides the manifest tick — no timer of this module's own.
  assert.equal(fetchImpl.callsFor('/api/sync/manifest').length, 3);
});

test('an older box (no inventory route) never blanks a list we already read, and a box that never had one keeps skills null', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const newer = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    inventories: { 'box:3556': createFake.inventoryBody({ skills: [createFake.boxSkillRow('box-only', S.skillHash('c'))] }) },
  });
  // No `inventories` entry at all: the box answers nothing on that path — exactly what a CTM older
  // than this build does. It must read as "no inventory this time", never as "this box has no skills".
  const older = createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') } });
  const deps = { db, machinePool: createFake.createNoPool(), buildAgentBundle: async () => ({ items: [] }), now: () => now };

  await S.registry.probeMachinesOnce({ fetchImpl: older }, deps);
  assert.equal(S.registry.listMachines({ db }).machines[0].skills, null, 'no push and no inventory: no block at all');

  now = T0 + 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl: newer }, deps);
  const read = S.registry.listMachines({ db }).machines[0].skills;
  assert.equal(read.onBox.length, 1);
  assert.equal(read.checkedAt, T0 + 60_000);

  // The box goes back to answering nothing (still alive — its manifest answers): the list stays.
  now = T0 + 120_000;
  await S.registry.probeMachinesOnce({ fetchImpl: older }, deps);
  const kept = S.registry.listMachines({ db }).machines[0].skills;
  assert.deepEqual(kept.onBox, read.onBox, 'a silent inventory read is not a box that lost its skills');
  assert.equal(kept.checkedAt, T0 + 120_000, 'the attempt is stamped, so the next read waits its full 60 s');
  assert.equal(older.callsFor('/api/agent-skills/inventory').length, 2, 'the read was attempted, not skipped');
});

test('a hub-side build fault keeps every box list exactly as it was (REPORTed, never published as empty)', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    inventories: { 'box:3556': createFake.inventoryBody({ skills: [createFake.boxSkillRow('box-only', S.skillHash('c'))] }) },
  });
  const deps = { db, machinePool: createFake.createNoPool(), buildAgentBundle: async () => ({ items: [] }), now: () => now };
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  const first = S.registry.listMachines({ db }).machines[0].skills;
  assert.equal(first.onBox.length, 1);

  // The hub cannot read its OWN skills now: "the hub has no skills" and "the hub cannot read its
  // skills" are different claims, and only the second one must leave the box's list alone.
  now = T0 + 60_000;
  const broken = { ...deps, buildAgentBundle: async () => { throw new Error('hub tree unreadable'); } };
  const result = await S.registry.probeMachinesOnce({ fetchImpl }, broken);

  assert.equal(result.ok, true, 'a hub-side fault never fails the sweep');
  const second = S.registry.listMachines({ db }).machines[0].skills;
  assert.deepEqual(second.onBox, first.onBox, 'the box list is neither emptied nor rewritten');
  assert.equal(second.checkedAt, T0 + 60_000, 'the read was made; only the hub half failed');
});

test('a box holding ONLY managed copies costs the hub no walk of its own tree', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const buildCalls = [];
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    inventories: {
      'box:3556': createFake.inventoryBody({
        skills: [
          createFake.boxSkillRow('delegate', S.skillHash('d'), { managed: 'ctm-managed' }),
          createFake.boxSkillRow('pristine', S.skillHash('e'), { managed: 'agent-bundle' }),
        ],
      }),
    },
  });
  await S.registry.probeMachinesOnce({
    fetchImpl,
  }, {
    db,
    machinePool: createFake.createNoPool(),
    buildAgentBundle: async (opts) => { buildCalls.push(opts); return { items: [] }; },
    now: () => T0,
  });

  assert.deepEqual(buildCalls, [], 'nothing unmanaged on the box: nothing to classify, so no hub walk');
  assert.deepEqual(S.registry.listMachines({ db }).machines[0].skills.onBox, []);
});

test('the hub own item list is built once per platform per 60 s, however many boxes report', async () => {
  let now = T0;
  const db = createFake.createFakeDb([
    createFake.machineRow({ instanceId: 'box-1', url: 'http://box-1:3556', health: 'reachable', lastSeenAt: T0 }),
    createFake.machineRow({ instanceId: 'box-2', url: 'http://box-2:3556', health: 'reachable', lastSeenAt: T0 }),
  ]);
  const platforms = [];
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box-1:3556': createFake.manifestBody('box-1'), 'box-2:3556': createFake.manifestBody('box-2') },
    inventories: {
      'box-1:3556': createFake.inventoryBody({ skills: [createFake.boxSkillRow('one', S.skillHash('c'))] }),
      'box-2:3556': createFake.inventoryBody({ platform: 'linux', skills: [createFake.boxSkillRow('two', S.skillHash('d'))] }),
    },
  });
  const deps = {
    db,
    machinePool: createFake.createNoPool(),
    buildAgentBundle: async (opts) => { platforms.push(opts.targetPlatform); return { items: [] }; },
    now: () => now,
  };

  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.deepEqual(platforms, ['linux'], 'two boxes on one platform cost ONE build');

  now = T0 + 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.deepEqual(platforms, ['linux', 'linux'], 'at 60 s the memo expires and the tree is re-read');
  assert.equal(fetchImpl.callsFor('/api/agent-skills/inventory').length, 4, 'each box is still read on its own stamp');
});

test('the test seam clears the inventory state and the hub-item memo', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const platforms = [];
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    inventories: { 'box:3556': createFake.inventoryBody({ skills: [createFake.boxSkillRow('box-only', S.skillHash('c'))] }) },
  });
  const deps = {
    db,
    machinePool: createFake.createNoPool(),
    buildAgentBundle: async (opts) => { platforms.push(opts.targetPlatform); return { items: [] }; },
    now: () => T0,
  };
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.notEqual(S.registry.listMachines({ db }).machines[0].skills, null);

  S.registry._resetMachineRegistryStateForTests();
  assert.equal(S.registry.listMachines({ db }).machines[0].skills, null, 'the inventory (and the push block) are gone');
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(platforms.length, 2, 'the memo is gone too, so the tree is built again rather than reused');
});

test('the box\'s own availability answer lands on the row as the derived models block', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    models: {
      'box:3556': createFake.availabilityBody({
        routes: [
          createFake.routeRow('live', { type: 'deepseek' }),
          createFake.routeRow('corporate', { type: 'openai', origin: 'https://gw.corp.test', reach: 'unreachable' }),
          createFake.routeRow('local', { type: 'ollama', origin: 'http://127.0.0.1:11434', reach: 'no_server' }),
          createFake.routeRow('keyless', { type: 'moonshot', keyed: false }),
          createFake.routeRow('disabled', { type: 'zai', enabled: false, reach: 'unreachable' }),
        ],
        delegateDefaults: [
          { agent: 'claude', lane: 'routed', model: 'deepseek-v4p1-flash', routeId: 'live', reach: 'reachable' },
          { agent: 'codex', lane: 'routed', model: 'gpt-5.6-sol', routeId: 'corporate', reach: 'unreachable' },
        ],
      }),
    },
  });

  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });

  const row = S.registry.listMachines({ db }).machines[0];
  // usable = enabled && (keyed || ollama) && reachable: 'live' only — 'keyless' answers but has no
  // credential, 'local' has no server, 'corporate' is unreachable, and the disabled row is skipped.
  assert.equal(row.models.usable, 1);
  assert.deepEqual(row.models.unreachable, [
    { id: 'corporate', type: 'openai', origin: 'https://gw.corp.test' },
    { id: 'local', type: 'ollama', origin: 'http://127.0.0.1:11434' },
  ]);
  assert.deepEqual(row.models.delegate, [
    { agent: 'claude', routeId: 'live', model: 'deepseek-v4p1-flash', reach: 'reachable' },
    { agent: 'codex', routeId: 'corporate', model: 'gpt-5.6-sol', reach: 'unreachable' },
  ]);
  assert.deepEqual(row.models.native, { claude: { signedIn: true }, codex: { signedIn: false } });
  assert.equal(row.models.checkedAt, new Date(T0).toISOString());
  // Nothing about a key crosses: the block is ids, types, origins and verdicts only.
  assert.equal(JSON.stringify(row.models).includes('sk-'), false);
});

test('forgetMachineModelRoutes drops just-removed routes from the cached block at once and re-reads on the next tick', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    models: {
      'box:3556': createFake.availabilityBody({
        routes: [
          createFake.routeRow('live'),
          createFake.routeRow('corp-a', { type: 'openai', origin: 'https://gw.corp.test', reach: 'unreachable' }),
          createFake.routeRow('corp-b', { type: 'openai', origin: 'https://gw.corp.test', reach: 'unreachable' }),
        ],
      }),
    },
  });
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });
  assert.deepEqual(S.registry.listMachines({ db }).machines[0].models.unreachable.map((row) => row.id), ['corp-a', 'corp-b']);

  S.registry.forgetMachineModelRoutes('box-1', ['corp-a', 'not-there']);
  const block = S.registry.listMachines({ db }).machines[0].models;
  assert.deepEqual(block.unreachable.map((row) => row.id), ['corp-b'], 'only the removed id leaves the list');
  assert.equal(block.usable, 1, 'every other field stays as the box last said it');

  // The stamp was zeroed: the very next tick (same instant) re-reads the box instead of waiting out the TTL.
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });
  assert.deepEqual(S.registry.listMachines({ db }).machines[0].models.unreachable.map((row) => row.id), ['corp-a', 'corp-b']);

  // A box this process never read has nothing to forget, and a junk argument is a no-op.
  assert.doesNotThrow(() => S.registry.forgetMachineModelRoutes('never-read', ['x']));
  assert.doesNotThrow(() => S.registry.forgetMachineModelRoutes('box-1', null));
});

test('A 404 from an older box records models:null, once per ORIGIN_TTL_MS and never on every tick', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  // No `models` entry for the host: the double answers 404, exactly like a box older than this build.
  const fetchImpl = createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') } });
  const deps = { db, machinePool: createFake.createNoPool(), now: () => now };

  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(S.registry.listMachines({ db }).machines[0].models, null, 'the row renders exactly as it did before');
  assert.equal(fetchImpl.callsFor('/api/models/availability').length, 1);

  now = T0 + 60_000;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/models/availability').length, 1, 'a 60 s tick does not re-ask inside the TTL');

  now = T0 + 10 * 60 * 1000;
  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(fetchImpl.callsFor('/api/models/availability').length, 2, 'at ORIGIN_TTL_MS the box is asked again');
});

test('a FAILED read keeps the previous block (never blanked to "this box can reach nothing")', async () => {
  let now = T0;
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    models: { 'box:3556': createFake.availabilityBody({ routes: [createFake.routeRow('live')] }) },
  });
  const deps = { db, machinePool: createFake.createNoPool(), now: () => now };

  await S.registry.probeMachinesOnce({ fetchImpl }, deps);
  const first = S.registry.listMachines({ db }).machines[0].models;
  assert.equal(first.usable, 1);

  // The box answers 500 from here on: the block we hold stays, and the next attempt waits its TTL.
  fetchImpl.modelsDown = true;
  const down = createFake.machineFetch({ manifests: { 'box:3556': createFake.manifestBody('box-1') }, models: { 'box:3556': 500 } });
  now = T0 + 11 * 60 * 1000;
  await S.registry.probeMachinesOnce({ fetchImpl: down }, deps);
  assert.deepEqual(S.registry.listMachines({ db }).machines[0].models, first, 'a failed read is not news about the box');

  // …and a transport throw behaves the same way.
  now = T0 + 22 * 60 * 1000;
  await S.registry.probeMachinesOnce({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }, deps);
  assert.deepEqual(S.registry.listMachines({ db }).machines[0].models, first);
});

test('machine-registry.js keeps its own module identity for the app (no test-only deps)', () => {
  // Guard against a test seam leaking into the shipped exports: the file is required by
  // server.js and lib/hosted-sync-worker.js, so only the documented surface may exist.
  assert.deepEqual(Object.keys(S.registry).sort(), [
    'AGENT_AUTH_REFRESH_MS', 'HEALTH_STATES', 'HOST_STATS_REFRESH_MS', 'PLANNED_RESTART_GRACE_MS', 'UNKNOWN_AFTER_MISSES', 'UNREACHABLE_AFTER_MS',
    '_resetMachineRegistryStateForTests', 'agentAuthFor',
    // The per-machine "does this box have dsh?" reader /api/machines and the New
    // Session card both read.
    'agentAvailabilityFor',
    'agentBundlePushFor', 'forgetMachineModelRoutes', 'healthTransitions', 'hostStatsFor',
    // The two seams the hub's skill routes use — the hub-item memo drop and the
    // "re-read this box next tick" stamp.
    'invalidateHubItemCache',
    'listMachines', 'machineAwayReason', 'manifestHostFor',
    // The block reader the hub's "Use on <box>" list needs, and the stamp-zeroing
    // seam its copy calls after the box accepted a row.
    'markMachineModelsStale', 'markSkillInventoryStale', 'modelsFor',
    // A control link's hello records reachability.
    'noteLinkHello',
    'notePlannedRestart', 'notePlannedRestartEnded', 'noteRegistryChanged',
    // Every health transition announces itself; the catalog re-broadcasts on it.
    'onHealthTransition',
    'probeMachinesOnce', 'recordAgentAuthObservation', 'recordAgentBundlePush',
    'registerMachine', 'registryRevision', 'seedMachinesFromSyncPeers', 'summarizeMachines',
  ]);
  assert.equal(S.__require.resolve('../lib/machine-registry'), path.resolve(S.__dirname, '../lib/machine-registry.js'));
});

test('the block surfaces the box\'s route list — id/origin/reach only, and never a row with no id', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    models: {
      'box:3556': createFake.availabilityBody({
        routes: [
          // Extra fields the body carries (type/keyed/enabled/status/connectMs/probedAt) must
          // NOT reach the block: the hub needs "have I got this id" and "can the box reach this
          // origin", nothing else.
          { ...createFake.routeRow('live'), name: 'Live route', api_key_encrypted: 'sk-' + 'fixture-must-not-surface' },
          createFake.routeRow('corp', { origin: 'https://gw.corp.test', reach: 'unreachable' }),
          createFake.routeRow('local', { type: 'ollama', origin: null, reach: 'unknown' }),
          // A malformed row with no id cannot be matched against a hub route, so it is skipped
          // rather than surfaced as an empty id.
          { type: 'openai', origin: 'https://ghost.test', reach: 'reachable' },
          null,
        ],
      }),
    },
  });
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });

  const block = S.registry.listMachines({ db }).machines[0].models;
  assert.deepEqual(block.routes, [
    { id: 'live', origin: 'https://api.deepseek.com', reach: 'reachable' },
    { id: 'corp', origin: 'https://gw.corp.test', reach: 'unreachable' },
    { id: 'local', origin: null, reach: 'unknown' },
  ]);
  for (const row of block.routes) {
    assert.deepEqual(Object.keys(row).sort(), ['id', 'origin', 'reach'], 'exactly three fields per row');
  }
  assert.equal(JSON.stringify(block).includes('sk-' + 'fixture-must-not-surface'), false, 'no key material, from any route field');
  assert.equal(JSON.stringify(block).includes('Live route'), false, 'and no names — the copy list is built from the HUB\'s rows');
  // The rest of the block is exactly what it was: `routes` is an addition, not a replacement.
  assert.equal(block.usable, 1);
  assert.deepEqual(block.unreachable.map((row) => row.id), ['corp']);
});

test('markMachineModelsStale zeroes the stamp WITHOUT dropping the block (a copy ADDS a row)', async () => {
  const db = createFake.createFakeDb([createFake.machineRow({ instanceId: 'box-1', url: 'http://box:3556', health: 'reachable', lastSeenAt: T0 })]);
  const fetchImpl = createFake.machineFetch({
    manifests: { 'box:3556': createFake.manifestBody('box-1') },
    models: {
      'box:3556': createFake.availabilityBody({
        routes: [createFake.routeRow('live'), createFake.routeRow('corp', { origin: 'https://gw.corp.test', reach: 'unreachable' })],
      }),
    },
  });
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });
  const before = S.registry.listMachines({ db }).machines[0].models;
  assert.deepEqual(before.routes.map((row) => row.id), ['live', 'corp']);

  S.registry.markMachineModelsStale('box-1');
  const stale = S.registry.listMachines({ db }).machines[0].models;
  assert.deepEqual(stale, before, 'the block is kept readable — only the stamp moved, so nothing blanks to "no routes"');

  // …and the very next tick (same instant) re-reads the box, which is the point of zeroing the stamp.
  await S.registry.probeMachinesOnce({ fetchImpl }, { db, machinePool: createFake.createNoPool(), now: () => T0 });
  assert.equal(fetchImpl.callsFor('/api/models/availability').length, 2, 'a stale stamp re-reads the box instead of waiting out ORIGIN_TTL_MS');

  // A box this process never read, and a junk id, are no-ops.
  assert.doesNotThrow(() => S.registry.markMachineModelsStale('never-read'));
  assert.doesNotThrow(() => S.registry.markMachineModelsStale(''));
});


// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The hub re-learns a keyed box's LAN urls over the box's OWN verified relay origin, under the SPKI
// the row already pins. Kept in THIS file (not a standalone test file) because this split family
// already reaches every module these cases need, so the reach ratchet is unmoved. Block-scoped so
// none of its top-level names can collide with the host's.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
{
  // The hub re-learns a keyed box's LAN urls over the box's OWN verified
  // relay origin, and only ever under the SPKI the row already pins.
  //
  //   Row {url A, lanTls{spki S, urls [A]}, relayOrigins [R]} with A dead and R's manifest
  //          lanTls{spki S, urls [B]} → ONE sweep writes lanTls.urls [B] and a dial list starting with
  //          B; the address the box really answers on (B) is then dialled and the row re-points to it.
  //   A manifest naming ANOTHER instance → no write, `relay_failed` with `origin_foreign`.
  //   A manifest naming another KEY → no write, `key_changed`.
  //   A second attempt inside 300 s → no relay call, `rate_limited`.
  //   No https relay origin, or no 64-hex pinned spki → no relay call at all.
  //   A row whose direct probe succeeds never touches the relay.
  //   Exactly one `[machine-relearn] machine=<id> outcome=<outcome> code=<code|->` line per
  //          non-rate-limited outcome, carrying no url, token or header; the `/api/machines` row
  //          view carries `relearn: {at, outcome}`.
  //   Meta   1000 simulated sweeps on a dead box call the relay at most ceil(1000·interval/300000)
  //          times, and an alternating S/S′ manifest never writes S′.
  //
  // Tier: INTEGRATION. The relay dial is injected through lib/peer-identity.js's own fetch seam (no test
  // replaces `globalThis.fetch`), the pinned dials are the registry's own injected `fetchImpl`,
  // and the one real database is tests/helpers/temp-db.js's clone. Every address is an RFC 5737
  // documentation address and every name is an `example` name: nothing here can reach a live service,
  // bind a LAN address, or open 3456/3457.
  //
  // (moved from a standalone tests-integration file; the host owns the cache descriptor)

  const { test, after, beforeEach } = require('node:test');
  const assert = require('node:assert/strict');
  const os = require('node:os');
  const path = require('node:path');

  const registry = require('../../../lib/machine-registry');
  const regState = require('../../../lib/machine-registry/state');
  const peerIdentity = require('../../../lib/peer-identity');
  const peerTransport = require('../../../lib/peer-transport');
  const relearn = require('../../../lib/machine-relay-relearn');
  const relayRelearn = relearn;
  const { withClonedDb } = require('../../../tests/helpers/temp-db');

  const T0 = 1_700_000_000_000;
  // The sweep cadence the hosted worker runs on (lib/hosted-sync-worker/parts/03-make-catalog.js
  // DEFAULT_INTERVAL_MS) — the interval the Meta test's fake clock advances by.
  const SWEEP_INTERVAL_MS = 15_000;

  const BOX = 'ctm-box-a-3466';
  const OTHER_BOX = 'ctm-box-z-3466';
  const A = 'https://192.0.2.10:3466';   // the stale LAN address the row still holds
  const B = 'https://192.0.2.20:3466';   // the address the box moved to
  const RELAY = 'https://box-a.r.example.test';
  const RELAY_2 = 'https://box-a.r2.example.test';
  const SPKI = 'a1'.repeat(32);          // the pinned key (unchanged across a same-key re-issue)
  const SPKI_OTHER = 'b2'.repeat(32);    // a DIFFERENT key — never adopted
  const FP = 'c3'.repeat(32);
  const MEMBER_KEY = 'cGVlci1rZXk=';
  const BEARER = 'fixture-bearer';
  const LOG_PREFIX = '[machine-relearn]';

  beforeEach(() => {
    registry._resetMachineRegistryStateForTests();
    relearn._resetForTests();
  });

  after(() => {
    peerIdentity._setProbeFetchForTests(null);
    registry._resetMachineRegistryStateForTests();
    relearn._resetForTests();
  });

  // --- fixtures -------------------------------------------------------------------------------------

  function boxRow(overrides = {}) {
    return {
      instanceId: BOX, displayName: 'box-a', url: A, memdaUrl: '', enabled: 1,
      health: 'unknown', healthDetail: '', lastSeenAt: 0,
      urls: [A],
      lanTls: { fingerprint: FP, spki: SPKI, urls: [A] },
      peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY] },
      ...overrides,
    };
  }

  /** The stored row as `relearnLanAddressOverRelay` sees it (the db read shape). */
  const rowFor = (overrides = {}) => boxRow(overrides);

  /**
   * One dial double for BOTH legs: the registry's manifest probe (`fetchImpl`) and the relay identity
   * read (lib/peer-identity.js's own fetch seam). `A` is dead, `B` answers as the box, each relay origin
   * answers the manifest `byOrigin[origin]`. Every dial is recorded.
   */
  function dialStub({ byOrigin = {}, boxId = BOX, onB = null } = {}) {
    const calls = [];
    const impl = async (url, init = {}) => {
      const parsed = new URL(String(url));
      calls.push({
        host: parsed.hostname,
        origin: parsed.origin,
        path: parsed.pathname,
        auth: String((init && init.headers && init.headers.authorization) || ''),
      });
      if (parsed.origin === new URL(A).origin || parsed.hostname === new URL(A).hostname) {
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }
      if (parsed.origin === new URL(B).origin || parsed.hostname === new URL(B).hostname) {
        if (typeof onB === 'function') return onB(parsed, init);
        return { ok: true, status: 200, json: async () => ({ instanceId: boxId, displayName: 'box-a' }), text: async () => JSON.stringify({ instanceId: boxId }) };
      }
      for (const [origin, payload] of Object.entries(byOrigin)) {
        if (parsed.origin === new URL(origin).origin) {
          if (payload === 'refuse') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
      }
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    };
    impl.calls = calls;
    impl.relayCalls = () => calls.filter((call) => call.origin === new URL(RELAY).origin || call.origin === new URL(RELAY_2).origin);
    impl.dialsTo = (url) => calls.filter((call) => call.origin === new URL(url).origin);
    return impl;
  }

  /** A manifest body in the shape `GET /api/instance/manifest` answers. */
  function relayManifest({ instanceId = BOX, spki = SPKI, fingerprint = FP, urls = [B] } = {}) {
    return { instanceId, lanTls: { fingerprint, spki, urls }, peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY] } };
  }

  /** The machines owner as db.js exposes it (mirrors tests/machine-registry-lan-repin.test.js). */
  function createFakeDb(seed = []) {
    const rows = new Map();
    for (const row of seed) rows.set(row.instanceId, { ...row });
    const upserts = [];
    return {
      rows,
      upserts,
      listMachineRows() { return [...rows.values()].map((row) => ({ ...row })); },
      upsertMachineRow(row = {}) {
        upserts.push({ ...row });
        rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row });
        return 1;
      },
      recordMachineProbe(instanceId, patch = {}) {
        const row = rows.get(instanceId);
        if (!row) return 0;
        rows.set(instanceId, {
          ...row,
          health: String(patch.health || row.health),
          healthDetail: String(patch.healthDetail || ''),
          lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
          lastProbeCode: String(patch.probeCode || ''),
        });
        return 1;
      },
      deleteMachineRow: () => 0,
    };
  }

  /** One probe sweep on the injected hub clock, with the relay read wired to the REAL verifier. */
  async function sweep(spec = {}) {
    const db = spec.db || createFakeDb([boxRow()]);
    const logs = [];
    const result = await registry.probeMachinesOnce(
      { fetchImpl: spec.fetchImpl },
      {
        db,
        now: spec.now || (() => T0),
        // The pinned clock above is far in the past; the sweep's resume detector would void it (see
        // tests/machine-registry-lan-repin.test.js) — inject the documented "no resume" seam.
        lastResumeAt: () => 0,
        healthTransitions: { append: () => {} },
        awayPathProxyExists: false,
        machinePool: { hasPool: () => false },
        verifyOriginIdentity: spec.verifyOriginIdentity || peerIdentity.verifyOriginIdentity,
        bearer: spec.bearer === undefined ? BEARER : spec.bearer,
        log: (line) => logs.push(String(line)),
        ...(spec.deps || {}),
      },
    );
    return { result, db, logs, relearnLines: logs.filter((line) => line.startsWith(LOG_PREFIX)) };
  }

  // ---------------------------------------------------------------------------------------------
  // wiring — the composition root publishes the prover where the sweep can read it
  // ---------------------------------------------------------------------------------------------

  test('wiring: requiring lib/peer-identity.js binds verifyOriginIdentity onto the registry state bag the sweep reads', () => {
    // lib/machine-registry/parts/01-probe-agent.js can never require lib/peer-identity.js (the
    // dependency lint refuses the cycle), so the prover is published on the leaf state object — the same
    // idiom lib/hub-bridge-peer.js uses for `peerProbe`/`verifyLanKeyProof`. No injected deps: this is
    // the production path.
    assert.equal(typeof regState.verifyOriginIdentity, 'function', 'the binding is in place');
    assert.equal(regState.verifyOriginIdentity, peerIdentity.verifyOriginIdentity, 'and it is the real prover');
  });

  // ---------------------------------------------------------------------------------------------
  // One sweep re-learns the row over the relay and re-points it at the address that answers
  // ---------------------------------------------------------------------------------------------

  test('one sweep adopts the relay manifest urls under the SAME pin, re-probes, and moves `url` to B', async () => {
    const row = boxRow();
    const db = createFakeDb([row]);
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest() } });
    peerIdentity._setProbeFetchForTests(stub);

    const { result, logs, relearnLines } = await sweep({ db, fetchImpl: stub, now: () => T0 + registry.UNREACHABLE_AFTER_MS });

    const stored = db.rows.get(BOX);
    assert.equal(stored.url, B, 'the row is re-pointed to the address that answered');
    assert.equal(stored.urls[0], B, 'the dial list starts with the new address');
    assert.ok(stored.urls.includes(A), 'the stale address is kept as a later candidate');
    assert.deepEqual(stored.lanTls, { fingerprint: FP, spki: SPKI, urls: [B] }, 'the pin block carries the manifest urls under the SAME key');
    assert.equal(result.reachable, 1, 'the row ends the sweep reachable');
    assert.equal(stored.health, 'reachable');
    assert.equal(db.upserts.length >= 2, true, 'the re-learn write and the sweep re-point are separate owner writes');

    // (second half): B is now covered by the pin the row holds — a pinned dial of B presents S.
    assert.equal(peerTransport.pinFor(B, stored), FP, 'the fingerprint pin now covers B');
    assert.equal(peerTransport.spkiPinFor(B, stored), SPKI, 'the KEY pin now covers B');
    assert.equal(stub.dialsTo(B).length >= 1, true, 'B was actually dialled');
    assert.equal(stub.relayCalls().length, 1, 'exactly one relay read');
    assert.equal(stub.relayCalls()[0].auth, `Bearer ${BEARER}`, 'the relay read rides the pool bearer');
    assert.deepEqual(relearnLines, [`${LOG_PREFIX} machine=${BOX} outcome=adopted code=-`], 'exactly one line');
    assert.equal(logs.join('\n').includes(B), false, 'no url in the log');
  });

  test('(real store): the write lands in the real `machines` columns — urls_json starts with B, lan_tls_json carries S', async () => {
    const dbModule = require('../../../db');
    await withClonedDb(async () => {
      const stub = dialStub({ byOrigin: { [RELAY]: relayManifest() } });
      peerIdentity._setProbeFetchForTests(stub);
      dbModule.upsertMachineRow({
        instanceId: BOX, displayName: 'box-a', url: A, urls: [A],
        lanTls: { fingerprint: FP, spki: SPKI, urls: [A] },
        peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY] },
      });
      const verdict = await relayRelearn.relearnLanAddressOverRelay(rowFor(), {
        verifyOriginIdentity: peerIdentity.verifyOriginIdentity,
        bearer: BEARER,
        now: T0,
        log: () => {},
        upsertMachineRow: (write, opts) => dbModule.upsertMachineRow(write, opts),
      });
      assert.equal(verdict.outcome, 'adopted');
      const stored = dbModule.listMachineRows().find((entry) => entry.instanceId === BOX);
      assert.equal(stored.url, A, 'the re-learn never re-points `url` itself');
      assert.deepEqual(stored.urls, [B, A], 'urls_json now starts with B and keeps A');
      assert.deepEqual(stored.lanTls, { fingerprint: FP, spki: SPKI, urls: [B] });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // The two refusals that WRITE NOTHING
  // ---------------------------------------------------------------------------------------------

  test('a manifest naming ANOTHER instance is relay_failed/origin_foreign and writes nothing', async () => {
    const row = boxRow();
    const db = createFakeDb([row]);
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest({ instanceId: OTHER_BOX }) } });
    peerIdentity._setProbeFetchForTests(stub);

    const { db: swept, relearnLines } = await sweep({ db, fetchImpl: stub, now: () => T0 + registry.UNREACHABLE_AFTER_MS });

    assert.equal(swept.rows.get(BOX).url, A, 'the row is untouched');
    assert.deepEqual(swept.rows.get(BOX).lanTls, { fingerprint: FP, spki: SPKI, urls: [A] });
    assert.equal(swept.upserts.length, 0, 'no write at all');
    assert.deepEqual(relearnLines, [`${LOG_PREFIX} machine=${BOX} outcome=relay_failed code=origin_foreign`]);
  });

  test('a manifest naming a DIFFERENT key is key_changed and writes nothing', async () => {
    const row = boxRow();
    const db = createFakeDb([row]);
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest({ spki: SPKI_OTHER }) } });
    peerIdentity._setProbeFetchForTests(stub);

    const { db: swept, relearnLines } = await sweep({ db, fetchImpl: stub, now: () => T0 + registry.UNREACHABLE_AFTER_MS });

    assert.equal(swept.rows.get(BOX).url, A);
    assert.deepEqual(swept.rows.get(BOX).lanTls, { fingerprint: FP, spki: SPKI, urls: [A] }, 'the pinned key is never replaced');
    assert.equal(swept.upserts.length, 0, 'a changed key is never re-pinned');
    assert.deepEqual(relearnLines, [`${LOG_PREFIX} machine=${BOX} outcome=key_changed code=-`]);
    assert.equal(stub.dialsTo(B).length, 0, 'and B is never dialled on that path');
  });

  // ---------------------------------------------------------------------------------------------
  // The three refusals that never touch the network
  // ---------------------------------------------------------------------------------------------

  test('a second attempt inside 300 s makes NO relay call and logs nothing', async () => {
    const attempts = new Map();
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest() } });
    peerIdentity._setProbeFetchForTests(stub);
    const deps = (now) => ({
      verifyOriginIdentity: peerIdentity.verifyOriginIdentity, bearer: BEARER, now,
      log: () => {}, lastAttemptAt: attempts, upsertMachineRow: () => 1,
    });

    assert.equal((await relayRelearn.relearnLanAddressOverRelay(rowFor(), deps(T0))).outcome, 'adopted');
    assert.equal(stub.relayCalls().length, 1);

    // 299_999 ms later: still inside the window — no dial.
    const limited = await relayRelearn.relearnLanAddressOverRelay(rowFor(), deps(T0 + relearn.RELEARN_MIN_INTERVAL_MS - 1));
    assert.equal(limited.outcome, 'rate_limited');
    assert.equal(stub.relayCalls().length, 1, 'no second relay call');

    // AT the boundary the window has elapsed — the next real read is allowed.
    const allowed = await relayRelearn.relearnLanAddressOverRelay(rowFor(), deps(T0 + relearn.RELEARN_MIN_INTERVAL_MS));
    assert.notEqual(allowed.outcome, 'rate_limited');
    assert.equal(stub.relayCalls().length, 2, 'the boundary is inclusive of the next attempt');
  });

  test('the rate-limited sweep leaves no line and no record', async () => {
    const db = createFakeDb([boxRow()]);
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest() } });
    peerIdentity._setProbeFetchForTests(stub);

    const first = await sweep({ db, fetchImpl: stub, now: () => T0 + registry.UNREACHABLE_AFTER_MS });
    assert.equal(first.relearnLines.length, 1);
    const recordAfterAdoption = relayRelearn.relearnRecordFor(BOX);
    assert.equal(recordAfterAdoption.outcome, 'adopted');

    const second = await sweep({ db, fetchImpl: stub, now: () => T0 + registry.UNREACHABLE_AFTER_MS + 1000 });
    assert.deepEqual(second.relearnLines, [], 'rate_limited says nothing');
    assert.deepEqual(relayRelearn.relearnRecordFor(BOX), recordAfterAdoption, 'and it leaves the last real verdict standing');
  });

  test('no https relay origin, or no 64-hex pinned spki, is decided with NO relay call', async () => {
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest() } });
    peerIdentity._setProbeFetchForTests(stub);
    const deps = (row) => ({ verifyOriginIdentity: peerIdentity.verifyOriginIdentity, bearer: BEARER, now: T0, log: () => {}, upsertMachineRow: () => 1 });

    const noRelay = await relayRelearn.relearnLanAddressOverRelay(
      rowFor({ peer: { memberKey: MEMBER_KEY, relayOrigins: [] } }), deps());
    assert.equal(noRelay.outcome, 'no_relay');

    const httpOrigin = await relayRelearn.relearnLanAddressOverRelay(
      rowFor({ peer: { memberKey: MEMBER_KEY, relayOrigins: ['http://box-a.r.example.test'] } }), deps());
    assert.equal(httpOrigin.outcome, 'no_relay', 'a plaintext origin is not a relay origin');

    const noSpki = await relayRelearn.relearnLanAddressOverRelay(
      rowFor({ lanTls: { fingerprint: FP, urls: [A] } }), deps());
    assert.equal(noSpki.outcome, 'no_pin', 'no key pin ⇒ no key to hold the answer to');

    const shortSpki = await relayRelearn.relearnLanAddressOverRelay(
      rowFor({ lanTls: { fingerprint: FP, spki: 'a1', urls: [A] } }), deps());
    assert.equal(shortSpki.outcome, 'no_pin');

    assert.equal(stub.relayCalls().length, 0, 'none of the four dialled the relay');
  });

  test('a row whose direct probe SUCCEEDS never calls the relay', async () => {
    const row = boxRow();
    const db = createFakeDb([row]);
    // The row's own address answers: nothing failed, so there is nothing to re-learn.
    const stub = dialStub({ boxId: BOX, onB: null, byOrigin: { [RELAY]: relayManifest() } });
    const liveStub = async (url, init) => {
      const parsed = new URL(String(url));
      stub.calls.push({ host: parsed.hostname, origin: parsed.origin, path: parsed.pathname, auth: '' });
      if (parsed.origin === new URL(A).origin) {
        return { ok: true, status: 200, json: async () => ({ instanceId: BOX }), text: async () => JSON.stringify({ instanceId: BOX }) };
      }
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    };
    peerIdentity._setProbeFetchForTests(stub);

    const { relearnLines } = await sweep({ db, fetchImpl: liveStub, now: () => T0 + registry.UNREACHABLE_AFTER_MS });
    assert.deepEqual(relearnLines, [], 'no re-learn verdict is reached');
    assert.equal(stub.relayCalls().length, 0, 'and the relay is never asked');
    assert.equal(db.rows.get(BOX).url, A);
  });

  // ---------------------------------------------------------------------------------------------
  // The log line, and the row view
  // ---------------------------------------------------------------------------------------------

  test('exactly ONE line per non-rate-limited outcome, in the fixed shape, with no url', async () => {
    const seen = [];
    const shared = new Map();
    const deps = (row, verify, map = new Map()) => ({
      verifyOriginIdentity: verify, bearer: BEARER, now: T0, lastAttemptAt: map,
      log: (line) => seen.push(String(line)), upsertMachineRow: () => 1,
    });
    const okVerifier = async (origin, id) => ({ ok: true, code: 'ok', instanceId: id, lanTls: { fingerprint: FP, spki: SPKI, urls: [B] } });

    await relayRelearn.relearnLanAddressOverRelay(rowFor(), deps(null, okVerifier, shared));                          // adopted
    await relayRelearn.relearnLanAddressOverRelay(rowFor({ lanTls: { fingerprint: FP, spki: SPKI, urls: [B] } }), deps(null, okVerifier)); // unchanged
    await relayRelearn.relearnLanAddressOverRelay(rowFor({ peer: { relayOrigins: [] } }), deps(null, okVerifier));      // no_relay
    await relayRelearn.relearnLanAddressOverRelay(rowFor({ lanTls: { fingerprint: FP, urls: [A] } }), deps(null, okVerifier)); // no_pin
    await relayRelearn.relearnLanAddressOverRelay(rowFor(), deps(null, async () => ({ ok: false, code: 'http_401' }))); // relay_failed
    await relayRelearn.relearnLanAddressOverRelay(rowFor(), deps(null, async (origin, id) => ({ ok: true, code: 'ok', instanceId: id, lanTls: { fingerprint: FP, spki: SPKI_OTHER, urls: [B] } }))); // key_changed
    await relayRelearn.relearnLanAddressOverRelay(rowFor(), deps(null, okVerifier, shared));                          // rate_limited (same map)

    assert.deepEqual(seen, [
      `${LOG_PREFIX} machine=${BOX} outcome=adopted code=-`,
      `${LOG_PREFIX} machine=${BOX} outcome=unchanged code=-`,
      `${LOG_PREFIX} machine=${BOX} outcome=no_relay code=-`,
      `${LOG_PREFIX} machine=${BOX} outcome=no_pin code=-`,
      `${LOG_PREFIX} machine=${BOX} outcome=relay_failed code=http_401`,
      `${LOG_PREFIX} machine=${BOX} outcome=key_changed code=-`,
    ], 'six outcomes, six lines, none for rate_limited');
    for (const line of seen) {
      assert.equal(line.includes('https://'), false, 'never a url');
      assert.equal(line.includes(BEARER), false, 'never a token');
      assert.equal(/\s[0-9a-f]{64}\s/.test(line), false, 'never a key');
    }
  });

  test('the /api/machines row carries `relearn: {at, outcome}` once a verdict exists', async () => {
    const { dispatchApi } = require('../../../lib/api-router');
    const machinesApi = require('../../../lib/api/machines');
    const EventEmitter = require('node:events');
    if (!require('../../../lib/api-router').listRegisteredRoutes().some((route) => route.method === 'GET' && route.path === '/api/machines')) {
      machinesApi.register();
    }
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest() } });
    peerIdentity._setProbeFetchForTests(stub);
    // One real verdict for the row, then the route is read.
    await relayRelearn.relearnLanAddressOverRelay(rowFor(), {
      verifyOriginIdentity: peerIdentity.verifyOriginIdentity, bearer: BEARER, now: T0, log: () => {}, upsertMachineRow: () => 1,
    });
    const db = createFakeDb([boxRow()]);
    const tmp = path.join(os.tmpdir(), `ctm-relearn-api-${process.pid}`);
    machinesApi.configure({
      db,
      registry,
      readJsonRequestBody: async () => ({}),
      sendJsonResponse: (res, status, payload) => { res.writeHead(status); res.end(JSON.stringify(payload)); },
      dataDir: path.join(tmp, 'data'),
      hubHomeDir: path.join(tmp, 'home'),
      hubEnv: {},
      now: () => T0,
    });
    const res = {
      status: 0, body: null,
      writeHead(status) { this.status = status; return this; },
      end(payload) { this.body = payload ? JSON.parse(payload) : null; return this; },
    };
    const req = new EventEmitter();
    req.method = 'GET';
    req.headers = {};
    req.on('error', () => {});
    setImmediate(() => req.emit('end'));
    const handled = await dispatchApi(req, res, new URL('http://localhost/api/machines'), {});
    assert.equal(handled, true);
    assert.equal(res.status, 200);
    const row = res.body.machines.find((machine) => machine.instanceId === BOX);
    assert.ok(row, 'the row is served');
    assert.deepEqual(row.relearn, { at: T0, outcome: 'adopted' });
  });

  // ---------------------------------------------------------------------------------------------
  // Meta — the rate limit holds over a long run, and a toggling key is never adopted
  // ---------------------------------------------------------------------------------------------

  test('Meta: 1000 sweeps on a dead box call the relay at most ceil(1000·interval/300000) times, and never write S′', async () => {
    const attempts = new Map();
    const writes = [];
    let relayCalls = 0;
    let clock = T0;
    let row = rowFor();
    const verify = async (origin, id) => {
      relayCalls += 1;
      // A hostile relay that alternates the key: the pin must hold, so S′ is never adopted.
      const spki = relayCalls % 2 === 1 ? SPKI : SPKI_OTHER;
      return { ok: true, code: 'ok', instanceId: id, lanTls: { fingerprint: FP, spki, urls: [B] } };
    };
    const deps = {
      verifyOriginIdentity: verify, bearer: BEARER, now: () => clock,
      log: () => {}, lastAttemptAt: attempts,
      upsertMachineRow: (write) => { writes.push(write); row = { ...row, ...write, lanTls: write.lanTls || row.lanTls }; },
    };

    for (let i = 0; i < 1000; i += 1) {
      clock = T0 + i * SWEEP_INTERVAL_MS;
      await relayRelearn.relearnLanAddressOverRelay(row, deps);
    }

    const ceiling = Math.ceil((1000 * SWEEP_INTERVAL_MS) / relayRelearn.RELEARN_MIN_INTERVAL_MS);
    assert.equal(ceiling, 50, 'fixture: 15 s sweeps ⇒ one relay read per 20 sweeps');
    assert.ok(relayCalls <= ceiling, `relay reads ${relayCalls} ≤ ${ceiling}`);
    assert.equal(writes.some((write) => String(write.lanTls && write.lanTls.spki) === SPKI_OTHER), false, 'S′ is never written');
    assert.equal(row.lanTls.spki, SPKI, 'the row still pins the key it started with');
    assert.deepEqual(row.lanTls.urls, [B], 'the one adoption that proved S is the only write that happened');
  });

  // ---------------------------------------------------------------------------------------------
  // The unlisted shapes — a reviewer's cross-check of the same rules
  // ---------------------------------------------------------------------------------------------

  test('shape: the first live relay origin wins; a refusing first origin falls through to the second', async () => {
    const stub = dialStub({ byOrigin: { [RELAY]: 'refuse', [RELAY_2]: relayManifest() } });
    peerIdentity._setProbeFetchForTests(stub);
    const writes = [];
    const verdict = await relayRelearn.relearnLanAddressOverRelay(
      rowFor({ peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY, RELAY_2] } }),
      { verifyOriginIdentity: peerIdentity.verifyOriginIdentity, bearer: BEARER, now: T0, log: () => {}, upsertMachineRow: (write) => { writes.push(write); return 1; } },
    );
    assert.equal(verdict.outcome, 'adopted');
    assert.equal(stub.relayCalls().length, 2, 'both origins were tried, in order');
    assert.equal(writes.length, 1);
  });

  test('shape: the same urls in a DIFFERENT order are `unchanged` (the comparison is a set), and no write happens', async () => {
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest({ urls: [A, B] }) } });
    peerIdentity._setProbeFetchForTests(stub);
    const writes = [];
    const verdict = await relayRelearn.relearnLanAddressOverRelay(
      rowFor({ urls: [B, A], lanTls: { fingerprint: FP, spki: SPKI, urls: [B, A] } }),
      { verifyOriginIdentity: peerIdentity.verifyOriginIdentity, bearer: BEARER, now: T0, log: () => {}, upsertMachineRow: (write) => { writes.push(write); return 1; } },
    );
    assert.equal(verdict.outcome, 'unchanged');
    assert.deepEqual(writes, []);
  });

  test('shape: the merge keeps BOTH the row dial list and its stored pin urls — no dial candidate is dropped', async () => {
    // A row whose `urls_json` (dial list) and `lanTls.urls` (pin scope) differ: the manifest's urls come
    // first, then every stale address the row still holds from EITHER list.
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest({ urls: [B] }) } });
    peerIdentity._setProbeFetchForTests(stub);
    const writes = [];
    const verdict = await relayRelearn.relearnLanAddressOverRelay(
      // url A dies; the dial list also carries a second dead address C, and the pin block carries D.
      rowFor({ urls: [A, 'https://192.0.2.30:3466'], lanTls: { fingerprint: FP, spki: SPKI, urls: [A, 'https://192.0.2.40:3466'] } }),
      { verifyOriginIdentity: peerIdentity.verifyOriginIdentity, bearer: BEARER, now: T0, log: () => {}, lastAttemptAt: new Map(), upsertMachineRow: (write) => { writes.push(write); return 1; } },
    );
    assert.equal(verdict.outcome, 'adopted');
    assert.deepEqual(writes[0].urls, [B, A, 'https://192.0.2.30:3466', 'https://192.0.2.40:3466'], 'manifest urls first, then both stored lists');
    assert.deepEqual(writes[0].lanTls, { fingerprint: FP, spki: SPKI, urls: [B] }, 'the pin block carries ONLY the manifest urls');
  });

  test('shape: a malformed or absent manifest pin is relay_failed, never a write', async () => {
    const writes = [];
    // A fresh rate-limit map per call: this test is about the manifest shape, not the window.
    const deps = (verify) => ({
      verifyOriginIdentity: verify, bearer: BEARER, now: T0, log: () => {},
      lastAttemptAt: new Map(), upsertMachineRow: (write) => { writes.push(write); return 1; },
    });

    const noBlock = deps(async (origin, id) => ({ ok: true, code: 'ok', instanceId: id })); // no lanTls at all
    assert.equal((await relayRelearn.relearnLanAddressOverRelay(rowFor(), noBlock)).outcome, 'relay_failed');
    assert.deepEqual(writes, []);

    const bare = deps(async (origin, id) => ({ ok: true, code: 'ok', instanceId: id, lanTls: { fingerprint: FP, urls: [] } }));
    assert.equal((await relayRelearn.relearnLanAddressOverRelay(rowFor(), bare)).outcome, 'relay_failed');
    assert.deepEqual(writes, [], 'an spki-less block proves no key, so it can never be adopted');
  });

  test('shape: a throwing prover, a row with no url, and a refused write are all named verdicts with no adoption', async () => {
    const mk = (extra = {}) => ({ bearer: BEARER, now: T0, log: () => {}, lastAttemptAt: new Map(), ...extra });
    const threw = await relayRelearn.relearnLanAddressOverRelay(rowFor(), mk({
      verifyOriginIdentity: async () => { throw new Error('prover exploded'); }, upsertMachineRow: () => 1,
    }));
    assert.equal(threw.outcome, 'relay_failed');
    assert.equal(threw.code, 'probe_failed');

    const noVerifier = await relayRelearn.relearnLanAddressOverRelay(rowFor(), mk({ upsertMachineRow: () => 1 }));
    assert.equal(noVerifier.outcome, 'relay_failed');
    assert.equal(noVerifier.code, 'no_verifier');

    const okVerify = async (origin, id) => ({ ok: true, code: 'ok', instanceId: id, lanTls: { fingerprint: FP, spki: SPKI, urls: [B] } });
    const noUrl = await relayRelearn.relearnLanAddressOverRelay(rowFor({ url: '' }), mk({ verifyOriginIdentity: okVerify, upsertMachineRow: () => 1 }));
    assert.equal(noUrl.outcome, 'relay_failed');
    assert.equal(noUrl.code, 'no_url');

    const refused = await relayRelearn.relearnLanAddressOverRelay(rowFor(), mk({
      verifyOriginIdentity: okVerify, upsertMachineRow: () => { throw new Error('db refused'); },
    }));
    assert.equal(refused.outcome, 'relay_failed');
    assert.equal(refused.code, 'write_failed');
  });

  test('shape: the sweep\'s re-probe never runs for an unadopted verdict — `url` stays where it was', async () => {
    const row = boxRow();
    const db = createFakeDb([row]);
    // The relay answers, but with a different key: nothing is written, so there is nothing to re-probe.
    const stub = dialStub({ byOrigin: { [RELAY]: relayManifest({ spki: SPKI_OTHER }) } });
    peerIdentity._setProbeFetchForTests(stub);
    await sweep({ db, fetchImpl: stub, now: () => T0 + registry.UNREACHABLE_AFTER_MS });
    assert.equal(stub.dialsTo(B).length, 0);
    assert.equal(db.rows.get(BOX).url, A);
    assert.equal(db.upserts.length, 0);
  });
}

'use strict';
const S = require('../state');
const createFake = require('../parts/01-create-fake');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const T0 = 1_700_000_000_000;
const SENTINEL_TOKEN = 'test-sentinel-token-123';
const fsp = require('node:fs/promises');



// the three machine routes.
// Two layers are covered here, both through the REAL wiring:
// 1. the auth rows in lib/auth-rules.js (loopbackOnly + admin) evaluated by the same
// authorize() the server calls — a non-loopback caller is refused 403 loopback_only;
// 2. route registration/dispatch through lib/api-router.js, with the machines module
// configured against an in-memory machine table and an injected global.fetch.
// No listener is opened and the fetch double is installed/removed inside each test.


{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; }




{ const __split_t = require('../../../lib/auth-rules'); S.getHttpAuthRule = __split_t.getHttpAuthRule; S.authorize = __split_t.authorize; }
{ const __split_t = require('../../../lib/api-router'); S.dispatchApi = __split_t.dispatchApi; S.listRegisteredRoutes = __split_t.listRegisteredRoutes; }
S.machinesApi = require('../../../lib/api/machines');
S.registry = require('../../../lib/machine-registry');



// Registered ONCE per process: the api router rejects a duplicate exact registration, and the
// route table is process-global by design. Only the injected deps change per test.
S.machinesApi.register();

// the machines module reads a hub DATA DIR (import backups + the plugin exclusion file) and a
// hub HOME (the installed skill root). Both are pointed at ONE temp dir here so no test in this file
// can ever read this machine's real CTM data dir or `~/.claude`.
S.wpTmpDir = '';
test.before(async () => {
  const fsp = require('node:fs/promises');
  S.wpTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-api-machines'));
});

test.beforeEach(() => S.registry._resetMachineRegistryStateForTests());

// `peerCredential` is computed from process.env by the handler, so the two credential
// vars are cleared for this file and restored after it (H-hygiene: never mutate process.env at
// module top level, and never leave a token set for a sibling test file in the same process).
S.CREDENTIAL_VARS = ['CTM_SYNC_PEER_TOKEN', 'CTM_SYNC_PEER_TOKENS'];
S.savedCredentials = new Map();

// `peerCredential` now has a THIRD source — the machine pool's own secret file. This file is
// about the env credential, so the pool singleton is pointed at an empty temp dir (H-7: nothing is
// written in-tree) and must be read as pool-less; otherwise a stray machine-pool.json in the real
// data dir would silently flip every row to 'pool' and the assertions below would be measuring the
// wrong thing.
S.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-api-machines-'));
S.savedDataDir = { value: process.env.CTM_DATA_DIR };

test.before(async () => {
  process.env.CTM_DATA_DIR = S.dataDir;
  for (const name of S.CREDENTIAL_VARS) {
    S.savedCredentials.set(name, process.env[name]);
    delete process.env[name];
  }
  await require('../../../lib/machine-pool').getMachinePool().load();
});

test.after(() => {
  for (const [name, value] of S.savedCredentials) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  S.savedCredentials.clear();
  if (S.savedDataDir.value === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = S.savedDataDir.value;
  fs.rmSync(S.dataDir, { recursive: true, force: true });
});

test('this harness is pool-less, so `peerCredential` is decided by the env credential alone', () => {
  assert.equal(require('../../../lib/machine-pool').getMachinePool().hasPool(), false,
    'the temp data dir carries no machine-pool.json');
  assert.equal(fs.existsSync(path.join(S.dataDir, 'machine-pool.json')), false);
});

// --- auth rules ----------------------------------------------------------------------------

// The pin on /api/machines was rewritten:
// /api/machines is no longer loopbackOnly. A hub is exercised by a human on a phone as often as on
// the box, so "the box you are talking to rules the rows it already owns" — read anywhere, write
// from anywhere, and the identity probe is what keeps a bad URL from pinning a machine. Step-up was
// retired: a remote admin holding `admin` is admitted with no ceremony.
test('the machine routes: GET reads remotely, POSTs are admin from loopback or a remote device', () => {
  const readRule = S.getHttpAuthRule('GET', '/api/machines');
  assert.ok(readRule, 'GET /api/machines must have an auth rule (a missing rule is 403 auth_rule_missing)');
  assert.equal(readRule.scope, 'read');
  assert.notEqual(readRule.loopbackOnly, true, 'the hub reads rows from a phone');
  assert.equal(readRule.stepUp, 'never', 'reading the registry is not a step-up act');
  for (const auth of [
    { authenticated: true, isLoopback: true, scopes: ['read'] },
    { authenticated: true, isLoopback: false, scopes: ['read'] },
    { authenticated: true, isLoopback: false, scopes: ['read', 'admin'] },
  ]) {
    const decision = S.authorize(auth, readRule, { enforceStepUp: true });
    assert.equal(decision.ok, true, `GET /api/machines (loopback=${auth.isLoopback}, scopes=${auth.scopes})`);
  }

  // The writes are admin — reachable from a remote principal with the scope and NOT loopbackOnly.
  // (Step-up was retired 12-01, so the positional `stepUp: 'remote'` no longer refuses a cold
  // remote.), and /pair joined the same family: the member side of pairing is an admin act,
  // and the box's own two routes are covered by tests-integration/machine-pool-pairing.test.js
  // (where the join is PRE-AUTH by design and has no row here at all).
  for (const [method, path] of [
    ['POST', '/api/machines'],
    ['POST', '/api/machines/pair'],
    ['POST', '/api/machines/box-a/remove'],
  ]) {
    const rule = S.getHttpAuthRule(method, path);
    assert.ok(rule, `${method} ${path} must have an auth rule`);
    assert.equal(rule.scope, 'admin', `${method} ${path} scope`);
    assert.notEqual(rule.loopbackOnly, true, `${method} ${path} is reachable from a phone`);
    assert.equal(rule.stepUp, 'remote', `${method} ${path} keeps the remote step-up`);
    const local = S.authorize({ authenticated: true, isLoopback: true, scopes: ['admin'] }, rule, { enforceStepUp: true });
    assert.equal(local.ok, true, `${method} ${path} from loopback`);
    const remote = S.authorize({ authenticated: true, isLoopback: false, scopes: ['admin'], stepUpFresh: true }, rule, { enforceStepUp: true });
    assert.equal(remote.ok, true, `${method} ${path} from a remote`);
    const cold = S.authorize({ authenticated: true, isLoopback: false, scopes: ['admin'], stepUpFresh: false }, rule, { enforceStepUp: true });
    assert.equal(cold.ok, true, `${method} ${path} from a remote WITHOUT a step-up (step-up retired 12-01)`);
    // …and a read-only remote principal is stopped by the scope.
    const under = S.authorize({ authenticated: true, isLoopback: false, scopes: ['read'], stepUpFresh: true }, rule, { enforceStepUp: true });
    assert.equal(under.code, 'insufficient_scope', `${method} ${path} from a read-only principal`);
  }
});

test('an unauthenticated caller is refused before the loopback check', () => {
  const rule = S.getHttpAuthRule('GET', '/api/machines');
  const decision = S.authorize({ authenticated: false, isLoopback: true }, rule);
  assert.equal(decision.ok, false);
  assert.equal(decision.status, 401);
});

// --- route registration + dispatch ----------------------------------------------------------

test('the machine routes are registered on the api router', () => {
  createFake.configure(createFake.createFakeDb());
  const registered = S.listRegisteredRoutes().filter((route) => route.group === 'machines');
  assert.deepEqual(registered.map((route) => `${route.method} ${route.kind} ${route.spec}`).sort(), [
    'GET exact /api/machines',
    'GET regex ^\\/api\\/machines\\/([^/]+)\\/health-history$',
    // the cloud-box add over SSH — admin + step-up remote, never on the LAN allowlist.
    'POST exact /api/machines/ssh-add',
    // the LAN-neighbourhood READ, registered in this same 'machines' group.
    'GET exact /api/machines/nearby',
    'POST exact /api/machines',
    // the member side of pairing (the box's own two routes live in the separate
    // 'machine-pairing' group, one of them in the PRE-AUTH 'api-cloudflare' phase — pinned in
    // tests-integration/machine-pool-pairing.test.js).
    'POST exact /api/machines/pair',
    // the READ side of the
    // pairing attempt registry — the poll target the add-machine dialog uses while the POST above is
    // still in flight. Same admin + remote step-up rule as the POST it observes.
    'GET exact /api/machines/pair/attempt',
    'POST regex ^\\/api\\/machines\\/([^/]+)\\/remove$',
    // LAN: the owner
    // "Re-verify" action for a row whose pinned LAN dial last met a different leaf.
    'POST regex ^\\/api\\/machines\\/([^/]+)\\/lan-repin$',
    // the hub-local one-skill exchange + the per-machine plugin exclusions.
    'POST regex ^\\/api\\/machines\\/([^/]+)\\/skills\\/import$',
    'POST regex ^\\/api\\/machines\\/([^/]+)\\/skills\\/retire$',
    'PUT regex ^\\/api\\/machines\\/([^/]+)\\/skills\\/exclude-plugins$',
    // the Review dialog's diff source — the one READ row in this family.
    'GET regex ^\\/api\\/machines\\/([^/]+)\\/skills\\/preview$',
    // the BOX's own answer about its own routes, registered
    // beside the machine-self/agent-skills peer reads (it is dialled with the peer bearer).
    'GET exact /api/models/availability',
    // "Remove from <box>" — the BOX end that deletes this
    // machine's own rows (dialled with the peer bearer), and the HUB end that dials it.
    'POST exact /api/models/remove',
    'POST regex ^\\/api\\/machines\\/([^/]+)\\/models\\/remove$',
    // "Use on <box>" — the BOX end that writes
    // ONE exported row into this machine's own Memda, and the two HUB ends (the list that drives
    // the card, and the copy that reads the key over loopback and hands it to the box).
    'POST exact /api/models/import',
    'GET regex ^\\/api\\/machines\\/([^/]+)\\/models\\/copyable$',
    'POST regex ^\\/api\\/machines\\/([^/]+)\\/models\\/copy$',
  ].sort());
});

// Found on real boxes: the registry view carried `reason:'member_link_down'` but this route's
// field whitelist dropped it, so a peer's Machines list never named why a link-only member was down.
test('GET /api/machines names a link-only member with no live link as member_link_down (and adds nothing to any other row)', async () => {
  const db = createFake.createFakeDb([
    { instanceId: 'box-link-only', displayName: 'outbound', url: 'http://0.0.0.0:1', memdaUrl: '', enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: T0, reach: 'link-only' },
    { instanceId: 'box-plain', displayName: 'plain', url: 'http://127.0.0.1:3557', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0 },
  ]);
  createFake.configure(db);
  const { res } = await createFake.call('GET', '/api/machines');
  const byId = new Map(res.body.machines.map((m) => [m.instanceId, m]));
  assert.equal(byId.get('box-link-only').reason, 'member_link_down');
  assert.equal(byId.get('box-link-only').since, T0);
  assert.equal(byId.get('box-link-only').health, 'unreachable');
  assert.equal('reason' in byId.get('box-plain'), false, 'a row that is not link-only keeps today’s shape');
  assert.equal('since' in byId.get('box-plain'), false);
});

test('GET /api/machines returns the registry rows plus the sweep verdict', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);

  const { handled, res } = await createFake.call('GET', '/api/machines');
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  // `fleetTarget` is the hub's own local main — a live repo fact, so it is asserted by
  // type/shape here and by equality in tests/fleet-update-status.test.js against a temp repo.
  // `selfHub` is one hub-local fact per LIST (its detail lives in the hub-observation suite).
  const { fleetTarget, selfHub, ...rest } = res.body;
  assert.equal(typeof fleetTarget, 'string');
  createFake.assertSelfHubBlock(selfHub);
  assert.deepEqual(rest, {
    machines: [{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
      // the PLAIN name travels beside the (possibly suffixed) displayName, so the name box
      // can open on what the owner typed. A lone row is never suffixed, so both read 'box-a' here.
      baseDisplayName: 'box-a',
      // the ONE label policy's two view fields ride every row — this lone row is its
      // group's `primary` member, and its owner label IS the plain name (nothing to disambiguate).
      ownerLabel: 'box-a', labelRole: 'primary',
      enabled: true, health: 'reachable', healthDetail: '', awayReason: null, lastSeenAt: T0,
      pickerState: 'reachable', visible: true,
      peerCredential: 'missing',
      // never fetched on this hub, so the honest all-'unknown' default (never a claim either way).
      agents: { claude: 'unknown', codex: 'unknown', checkedAt: 0 },
      // the box was never asked about the DeepSeek Harness, so there is no verdict —
      // null, never a fabricated "not installed".
      agentPresence: { dsh: null },
      // Machine pool: never probed, so no manifest settings, no stats and no dial list yet.
      urls: [], favorite: 0, hidden: 0, stats: null, lastUsedAt: 0, os: '', arch: '', hostname: '',
      // never probed, so no build stamp either (null, never a fabricated {sha:''}).
      build: null,
      // no hub manifest was ever verified for this box — null, not a fake block.
      hub: null,
      // no reconciler pass
      // has run in this process, so there is no fleet decision to report — null, never a fabricated
      // "current". tests-integration/fleet-hub.test.js proves what a pass writes here.
      fleet: null,
      // Remote agent skills: no bundle was ever pushed to this box.
      skills: null,
      // no availability read has ever succeeded for this
      // box, so the honest answer is `null` — never a fabricated "nothing is reachable".
      models: null,
      // the peer's internet-access summary and the path this hub last reached it
      // over. This hub has never read either, so both are null — "never read" is a fact, never an
      // empty object that a card would render as Off.
      access: null,
      lastProbePath: null,
      // the LAST ATTEMPT on this
      // box, success or failure, and the probe code it ended on. Never probed here ⇒ 0/'' — "no attempt
      // recorded yet", never a fabricated success time (`lastSeenAt` is the last ANSWER, a different
      // fact: a registered box that never answers keeps lastSeenAt 0 for ever while its attempt stamp
      // moves).
      lastAttemptAt: 0,
      lastProbeCode: '',
      // LAN: no pinned LAN dial ever met a different leaf here, so the key is not
      // in doubt -- all three are '' (in-memory registry state, never a DB column).
      lanKeyState: '', presentedSpki: '', lanKeyProof: '',
      // the row's pinned member-key
      // DIGEST, never the key — this fixture row pins no `peer.memberKey`, so '' . The positive case
      // (two rows that pin one key share the digest) is the test right below.
      memberKeyFingerprint: '',
    }],
    hubNetworkSuspect: false,
  });
});

test('two colliding rows each carry baseDisplayName = the plain name; displayName stays unique and never an id', async () => {
  // a colliding label now gets a WORD
  // qualifier ("(2)"), never `(<instanceId>)`, so no label ever leaks an id. The name box still opens on
  // what the owner typed — the plain name — which the API carries beside the label in `baseDisplayName`.
  // Two rows on one host is the exact case that used to seed the box with `box-a (ctm-box-a-3456)`.
  const db = createFake.createFakeDb([
    { instanceId: 'ctm-box-a-3456', displayName: 'box-a', url: 'http://127.0.0.1:4511', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0 },
    { instanceId: 'ctm-box-a-3456-bbbbbb', displayName: 'box-a', url: 'http://127.0.0.1:4513', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0 },
  ]);
  createFake.configure(db);
  const { handled, res } = await createFake.call('GET', '/api/machines');
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(res.body.machines.map((machine) => [machine.instanceId, machine]));
  assert.ok(byId['ctm-box-a-3456'] && byId['ctm-box-a-3456-bbbbbb'], 'both colliding rows are listed');
  // The primary keeps the bare name; the live twin gets the next word qualifier (rank order, id asc).
  const expectedLabel = { 'ctm-box-a-3456': 'box-a', 'ctm-box-a-3456-bbbbbb': 'box-a (2)' };
  for (const id of Object.keys(expectedLabel)) {
    assert.equal(byId[id].baseDisplayName, 'box-a', `${id} keeps the plain name in baseDisplayName`);
    assert.equal(byId[id].displayName, expectedLabel[id], `${id} carries the unique word-qualified label`);
    assert.equal(byId[id].ownerLabel, byId[id].displayName, `${id} ownerLabel equals its displayName`);
  }
  for (const machine of res.body.machines) {
    assert.equal(String(machine.displayName).includes('ctm-'), false, `no displayName leaks an id: ${machine.displayName}`);
  }
});

test('every row carries a member-key DIGEST — two rows pinning one key share it, and the raw key never rides the payload', async () => {
  const crypto = require('node:crypto');
  const base = { displayName: 'box-a', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0 };
  const db = createFake.createFakeDb([
    { ...base, instanceId: 'box-live', url: 'http://box-live:3556', peer: { memberKey: 'k1' } },
    { ...base, instanceId: 'box-dup', url: 'http://box-dup:3556', peer: { memberKey: 'k1' } },
    { ...base, instanceId: 'box-nokey', url: 'http://box-nokey:3556' },
  ]);
  createFake.configure(db);

  const { handled, res } = await createFake.call('GET', '/api/machines');
  assert.equal(handled, true);
  assert.equal(res.status, 200);

  const byId = Object.fromEntries(res.body.machines.map((row) => [row.instanceId, row]));
  const expected = crypto.createHash('sha256').update('k1').digest('hex').slice(0, 16);
  assert.match(expected, /^[0-9a-f]{16}$/);
  assert.equal(byId['box-live'].memberKeyFingerprint, expected, 'the row digest is the sha256 prefix of the pinned key');
  assert.equal(byId['box-dup'].memberKeyFingerprint, expected, 'two rows that pin the same key share the digest');
  assert.equal(byId['box-nokey'].memberKeyFingerprint, '', 'a row that pins no key carries the empty digest');

  // The RAW key never rides the payload: the digest is the only form of it on the wire.
  const payload = JSON.stringify(res.body);
  assert.equal(payload.includes('"memberKey"'), false, 'no raw member-key field is exposed on any row');
  assert.equal(payload.includes('"k1"'), false, 'the raw member-key value never appears in the payload');
});

test('a link whose GRANTOR is a placeholder identity adds no row to /api/machines (the "Placeholder Hub" ghost)', async () => {
  // a reach link
  // filed under the hub's own `ctm-unknown-host-<port>` placeholder (lib/api/reach.js
  // `FALLBACK_INSTANCE_ID_RE`) used to be adopted by lib/machine-registry-reach.js
  // `appendLinkOnlyMachines` as a real box — the nameless duplicate "Placeholder Hub" this listing then drew.
  // The link store is a temp dir here, so nothing in this test reads or writes this machine's real one.
  const os = require('node:os');
  const { getLinkStore, _resetLinkStoreForTests } = require('../../../lib/reach-links');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-api-machines-reach-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  _resetLinkStoreForTests();

  try {
    const links = getLinkStore();
    links.create({ grantorInstanceId: 'ctm-unknown-host-3456', grantorName: 'Placeholder Hub', grantToken: 'ctmpool1_ac3c.test-secret' });
    links.create({ grantorInstanceId: 'ctm-box-linked-3456', grantorName: 'Linked Box', grantToken: 'ctmpool1_ac3c.test-secret' });
    // fixture-leak: settle both queued writes HERE, while CTM_DATA_DIR still names this temp dir;
    // the `finally` below restores the env, and a write still queued then would re-resolve onto the
    // fallback data home instead. Ordering only — no assertion changes.
    await links.flush();

    const db = createFake.createFakeDb([{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
    }]);
    createFake.configure(db);

    const { res } = await createFake.call('GET', '/api/machines');
    const ids = res.body.machines.map((machine) => machine.instanceId);
    assert.ok(ids.includes('ctm-box-linked-3456'), 'the real link is still listed (the append path really ran)');
    assert.equal(ids.includes('ctm-unknown-host-3456'), false, 'the placeholder produces NO row');
    for (const machine of res.body.machines) {
      assert.doesNotMatch(machine.instanceId, /^ctm-unknown-host-\d+$/, 'no placeholder identity reaches the phone');
    }
    assert.deepEqual(res.body.machines.filter((machine) => machine.displayName === 'Placeholder Hub'), [],
      'and nothing is named "Placeholder Hub"');
  } finally {
    _resetLinkStoreForTests();
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remote agent skills: rows carry the last bundle push — sentTreeHash after a success, pushError after a failure', async (t) => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);
  t.after(() => S.registry._resetMachineRegistryStateForTests());
  const treeHash = `sha256:${'a'.repeat(64)}`;

  S.registry.recordAgentBundlePush('box-a', { ok: true, treeHash, sentCount: 3, heldBack: [] }, { now: () => T0 });
  const sent = await createFake.call('GET', '/api/machines');
  assert.deepEqual(sent.res.body.machines[0].skills, {
    sentTreeHash: treeHash, sentAt: T0, sentCount: 3, heldBack: [], pushError: null, pushTimings: null,
    // the OTHER half of the block — this hub has never read this box's own inventory, and a
    // missing read is null, never an empty list.
    onBox: null, checkedAt: null,
    // nothing is excluded for this machine yet.
    excludePlugins: [],
    // and the plugin names the push carried — this result reports no items, so empty.
    plugins: [],
  });

  // A failed push keeps what the box already holds and names the failure.
  S.registry.recordAgentBundlePush('box-a', { ok: false, code: 'agent_bundle_push_timeout' }, { now: () => T0 + 1000 });
  const failed = await createFake.call('GET', '/api/machines');
  assert.deepEqual(failed.res.body.machines[0].skills, {
    sentTreeHash: treeHash, sentAt: T0, sentCount: 3, heldBack: [],
    pushError: { code: 'agent_bundle_push_timeout', at: T0 + 1000 }, pushTimings: null,
    onBox: null, checkedAt: null,
    excludePlugins: [],
    plugins: [],
  });
});

test('remote agent skills: the row carries the box own skill inventory as skills.onBox after one sweep', async (t) => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);
  t.after(() => S.registry._resetMachineRegistryStateForTests());
  const boxHash = `sha256:${'c'.repeat(64)}`;

  // The route a box serves, plus the three legs the sweep already made. `buildAgentBundle` is
  // injected so this hub never reads ITS own home: the hub holds no skill by that name, so the box's
  // copy is `new_on_box`.
  const savedFetch = global.fetch;
  global.fetch = async (url) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/api/agent-skills/inventory') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          platform: 'linux',
          checkedAt: T0,
          roots: [{ agent: 'claude', root: '/home/example-box/.claude/skills' }],
          skills: [{ agent: 'claude', name: 'box-only', itemHash: boxHash, managed: null, mtimeMs: T0 }],
          base: { treeHash: null, items: [] },
        }),
      };
    }
    if (pathname === '/api/providers/login-state') {
      return { ok: true, status: 200, json: async () => ({ providers: {} }) };
    }
    if (pathname === '/api/host/stats') {
      return { ok: true, status: 200, json: async () => ({ ok: true, latest: null }) };
    }
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-a' } }) };
  };
  try {
    await S.registry.probeMachinesOnce(
      { fetchImpl: global.fetch },
      { db, now: () => T0, buildAgentBundle: async () => ({ items: [] }) },
    );
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }

  const probed = await createFake.call('GET', '/api/machines');
  assert.deepEqual(probed.res.body.machines[0].skills, {
    sentTreeHash: null, sentAt: 0, sentCount: 0, heldBack: [], pushError: null, pushTimings: null,
    onBox: [{
      agent: 'claude', name: 'box-only', state: 'new_on_box',
      boxHash, hubHash: null, baseHash: null,
    }],
    checkedAt: T0,
    excludePlugins: [],
    // no push result carried items here, so the checklist is empty (never absent).
    plugins: [],
  });
});

// the
// build a box publishes in its own manifest rides out on its /api/machines row, and the hub's fleet
// target is a string.
test('a probed box carries its manifest build.sha on the row, plus the hub fleetTarget', async (t) => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);
  t.after(() => S.registry._resetMachineRegistryStateForTests());

  const never = await createFake.call('GET', '/api/machines');
  assert.equal(never.res.body.machines[0].build, null, 'before any probe there is no build claim');
  assert.equal(typeof never.res.body.fleetTarget, 'string', 'fleetTarget is always a string (or "")');

  const savedFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith('/api/sync/manifest')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          manifest: {
            instanceId: 'box-a',
            build: { sha: 'FLEETBOX1', version: '1.2.3', release: 'rel-9', builtAt: 'ignored' },
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  try {
    await S.registry.probeMachinesOnce(
      { fetchImpl: global.fetch },
      { db, now: () => T0, buildAgentBundle: async () => ({ items: [] }) },
    );
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }

  const probed = await createFake.call('GET', '/api/machines');
  assert.equal(probed.res.status, 200);
  assert.deepEqual(probed.res.body.machines[0].build, { sha: 'FLEETBOX1', version: '1.2.3', release: 'rel-9' },
    'the row carries the manifest build block, bounded to sha/version/release');
  assert.equal(typeof probed.res.body.fleetTarget, 'string');
});

test('rows carry the box\'s coding-CLI sign-in verdict the probe sweep last read', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);

  // (a) never fetched: the all-'unknown' default, per row, with no timestamp claim.
  const never = await createFake.call('GET', '/api/machines');
  assert.deepEqual(never.res.body.machines[0].agents, { claude: 'unknown', codex: 'unknown', checkedAt: 0 });

  // (b) after ONE sweep that answered both legs, the row carries the box's own verdict.
  const savedFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith('/api/providers/login-state')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          providers: { claude: { account: { signedIn: false } }, codex: { account: { signedIn: true } } },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-a' } }) };
  };
  try {
    await S.registry.probeMachinesOnce({ fetchImpl: global.fetch }, { db, now: () => T0 });
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }

  const probed = await createFake.call('GET', '/api/machines');
  assert.deepEqual(probed.res.body.machines[0].agents, { claude: 'signed_out', codex: 'signed_in', checkedAt: T0 });
});

// each row also carries whether THE BOX has the DeepSeek Harness, as the hub last
// read it from that box's own /api/models/available-agents answer. Null is the honest "no verdict"
// the New Session card must never read a null as "not installed".
test('each machine row carries agentPresence.dsh — true / false / null, never invented', async () => {
  const db = createFake.createFakeDb([
    { instanceId: 'box-has', displayName: 'has', url: 'http://127.0.0.1:3556', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0 },
    { instanceId: 'box-lacks', displayName: 'lacks', url: 'http://127.0.0.1:3557', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0 },
  ]);
  createFake.configure(db);

  // (a) before any read: no verdict at all, for every row, and the field is present (never absent).
  const never = await createFake.call('GET', '/api/machines');
  for (const machine of never.res.body.machines) {
    assert.deepEqual(machine.agentPresence, { dsh: null }, `${machine.instanceId} has no verdict before a read`);
  }

  const savedFetch = global.fetch;
  global.fetch = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/models/available-agents') {
      const has = parsed.port === '3556';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          agents: { dsh: { available: has, path: has ? '/box/node_modules/@deepseek-ai/dsh/bin/dsh' : null } },
          dsh: has,
        }),
      };
    }
    // The manifest must answer with the row's OWN instance id, or the sweep reads the box as
    // unreachable and never asks it anything else.
    const instanceId = parsed.port === '3556' ? 'box-has' : 'box-lacks';
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId } }) };
  };
  try {
    await S.registry.probeMachinesOnce({ fetchImpl: global.fetch }, { db, now: () => T0 });
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }

  const probed = await createFake.call('GET', '/api/machines');
  const byId = Object.fromEntries(probed.res.body.machines.map((m) => [m.instanceId, m]));
  assert.deepEqual(byId['box-has'].agentPresence, { dsh: true }, 'the box that answered yes reads true');
  assert.deepEqual(byId['box-lacks'].agentPresence, { dsh: false }, 'the box that answered no reads false');

  // (b) a registry without the reader (an older hub module) still serves the field as null, never
  // undefined — the card's "unknown leaves the card enabled" rule must survive a partial module.
  S.machinesApi.configure({
    db,
    registry: { listMachines: (opts) => S.registry.listMachines(opts) },
    readJsonRequestBody: createFake.readJsonRequestBody, sendJsonResponse: createFake.sendJsonResponse, now: () => T0,
    dataDir: path.join(S.wpTmpDir, 'data'), hubHomeDir: path.join(S.wpTmpDir, 'hub-home'), hubEnv: {},
  });
  const bare = await createFake.call('GET', '/api/machines');
  for (const machine of bare.res.body.machines) {
    assert.deepEqual(machine.agentPresence, { dsh: null });
  }
  createFake.configure(db); // restore the real registry for any later test in this file
});

test('every row carries the hub-local peer credential state, and the token value is never echoed', async () => {
  const db = createFake.createFakeDb([
    {
      instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
    },
    {
      instanceId: 'box-air', displayName: 'air', url: 'http://127.0.0.1:4556', memdaUrl: '',
      enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: T0,
    },
  ]);
  createFake.configure(db);

  // Without a credential the hub says so on every row (the same fact, once per machine).:
  // the third state is 'pool' — this harness is pool-less (temp CTM_DATA_DIR, see before()), so
  // the honest answer here is 'missing'.
  const without = await createFake.call('GET', '/api/machines');
  assert.deepEqual(without.res.body.machines.map((row) => row.peerCredential), ['missing', 'missing']);

  // With one configured the rows flip to 'env' (old 'configured' split in because
  // a pool secret can now be the credential), and the VALUE is never in the response.
  process.env.CTM_SYNC_PEER_TOKEN = SENTINEL_TOKEN;
  try {
    const withToken = await createFake.call('GET', '/api/machines');
    assert.equal(withToken.res.status, 200);
    assert.deepEqual(withToken.res.body.machines.map((row) => row.peerCredential), ['env', 'env']);
    assert.equal(typeof withToken.res.payload, 'string', 'the raw body is what is searched for the token');
    assert.equal(withToken.res.payload.includes(SENTINEL_TOKEN), false, 'the token value never appears in the response');
  } finally {
    delete process.env.CTM_SYNC_PEER_TOKEN;
  }
});

test('GET /api/machines on an empty registry is an empty list, not an error', async () => {
  createFake.configure(createFake.createFakeDb());
  const { handled, res } = await createFake.call('GET', '/api/machines');
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  const { fleetTarget, selfHub, ...rest } = res.body;
  assert.equal(typeof fleetTarget, 'string', 'the fleet target rides on every list response');
  // the additive block rides an EMPTY registry too; the rows + verdict below stay verbatim.
  createFake.assertSelfHubBlock(selfHub);
  assert.deepEqual(rest, { machines: [], hubNetworkSuspect: false });
});

test('POST /api/machines registers a machine by probing its manifest', async () => {
  const db = createFake.createFakeDb();
  createFake.configure(db);
  const savedFetch = global.fetch;
  global.fetch = await createFake.fetchWith({ '127.0.0.1:3556': 'box-a' });
  try {
    const { handled, res } = await createFake.call('POST', '/api/machines', JSON.stringify({ url: 'http://127.0.0.1:3556', displayName: 'box-a' }));
    assert.equal(handled, true);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.machine.instanceId, 'box-a');
    assert.equal(res.body.machine.health, 'reachable');
    assert.equal(db.rows.size, 1);
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }
});

test('POST /api/machines answers 502 machine_unreachable for a dead URL', async () => {
  const db = createFake.createFakeDb();
  createFake.configure(db);
  const savedFetch = global.fetch;
  global.fetch = await createFake.fetchWith({});
  try {
    const { res } = await createFake.call('POST', '/api/machines', JSON.stringify({ url: 'http://dead:3556' }));
    assert.equal(res.status, 502);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error, 'machine_unreachable');
    assert.equal(db.rows.size, 0);
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }
});

test('POST /api/machines answers 409 machine_identity_mismatch for the wrong box', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-1', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);
  const savedFetch = global.fetch;
  global.fetch = await createFake.fetchWith({ '127.0.0.1:3556': 'box-2' });
  try {
    const { res } = await createFake.call('POST', '/api/machines', JSON.stringify({ url: 'http://127.0.0.1:3556' }));
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'machine_identity_mismatch');
    assert.equal(db.rows.size, 1);
    assert.equal(db.rows.get('box-1').health, 'reachable');
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }
});

test('POST /api/machines rejects a malformed body with 400', async () => {
  createFake.configure(createFake.createFakeDb());
  const { res } = await createFake.call('POST', '/api/machines', '{not json');
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_json');
});

test('POST /api/machines/:id/remove unregisters the machine', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);

  const { handled, res } = await createFake.call('POST', '/api/machines/box-a/remove');
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, removed: 1 });
  assert.equal(db.rows.size, 0);

  // Unknown id: a no-op, still 200 (nothing else keys on the row).
  const again = await createFake.call('POST', '/api/machines/box-a/remove');
  assert.equal(again.res.status, 200);
  assert.equal(again.res.body.removed, 0);
});

test('a url-encoded machine id is decoded before the delete', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'unpinned:http://127.0.0.1:9999', displayName: '', url: 'http://127.0.0.1:9999', memdaUrl: '',
    enabled: 0, health: 'unknown', healthDetail: '', lastSeenAt: 0,
  }]);
  createFake.configure(db);
  const { res } = await createFake.call('POST', `/api/machines/${encodeURIComponent('unpinned:http://127.0.0.1:9999')}/remove`);
  assert.equal(res.status, 200);
  assert.equal(res.body.removed, 1);
  assert.equal(db.rows.size, 0);
});

// --- wiring ----------------------------------------------------------------------------

test('the machines rollup feeds buildInstanceSyncStatus', async () => {
  const { buildInstanceSyncStatus } = require('../../../lib/instance-sync-status');
  const db = createFake.createFakeDb([{
    instanceId: 'box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  const status = buildInstanceSyncStatus({ env: {}, machines: S.registry.summarizeMachines({ db }) });
  // `sweep` is the last sweep's verdict off the worker's own block; no worker here, so null.
  assert.deepEqual(status.machines, {
    count: 1, reachable: 1, unknown: 0, unreachable: 0, unhealthy: 0, restarting: 0, hubNetworkSuspect: false, sweep: null,
  });
  // No input at all is still a well-formed section.
  const empty = buildInstanceSyncStatus({ env: {} });
  assert.deepEqual(empty.machines, {
    count: 0, reachable: 0, unknown: 0, unreachable: 0, unhealthy: 0, restarting: 0, hubNetworkSuspect: false, sweep: null,
  });
});

// The hub-local one-skill exchange. The EXCHANGE itself (verification, backup, retire, the
// box's own status mapping) is covered in tests/agent-bundle-skill-transfer.test.js; what these
// pin is the ROUTE: id/credential/body validation, and the exclusion write's shape.

test('the skills routes refuse an unknown machine with 404 before anything else', async () => {
  createFake.configure(createFake.createFakeDb());
  for (const [method, pathname, body] of [
    ['POST', '/api/machines/ghost/skills/import', { agent: 'claude', name: 'x' }],
    ['POST', '/api/machines/ghost/skills/retire', { agent: 'claude', name: 'x' }],
    ['PUT', '/api/machines/ghost/skills/exclude-plugins', { plugins: [] }],
  ]) {
    const { handled, res } = await createFake.call(method, pathname, JSON.stringify(body));
    assert.equal(handled, true, `${method} ${pathname} is registered`);
    assert.equal(res.status, 404, `${method} ${pathname}`);
    assert.equal(res.body.error, 'machine_not_found');
  }
});

test('a machine with no configured credential is 409, not a 502 "the box is down"', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-nocred', displayName: 'nocred', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);
  // `peerCredentialState` reads the real environment for this machine id; a random id has no
  // credential, which is exactly the 409 the user must act on.
  const { res } = await createFake.call('POST', '/api/machines/box-nocred/skills/import',
    JSON.stringify({ agent: 'claude', name: 'x', expectBoxHash: `sha256:${'a'.repeat(64)}` }));
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'agent_skill_no_credential');
});

test('a malformed JSON body is 400 on both skill legs', async () => {
  // No credential is configured for this id, and the credential gate runs BEFORE the body on purpose
  // (there is nothing to transfer to without one) — so drive the body check through a machine whose
  // credential state is 'missing' by asserting the ORDER: the gate answers first and identically.
  const db = createFake.createFakeDb([{
    instanceId: 'box-ref', displayName: 'ref', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);
  const gated = await createFake.call('POST', '/api/machines/box-ref/skills/import', '{not json');
  assert.equal(gated.res.status, 409, 'the credential gate is reached before the body');
  assert.equal(gated.res.body.error, 'agent_skill_no_credential');
  // The exclusion row has no credential gate, so the body check is directly observable there.
  const malformed = await createFake.call('PUT', '/api/machines/box-ref/skills/exclude-plugins', '{not json');
  assert.equal(malformed.res.status, 400);
  assert.equal(malformed.res.body.error, 'invalid_json');
});

test('PUT exclude-plugins stores the list and returns it; a bad shape is 422', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-excl', displayName: 'excl', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  const dataDir = path.join(S.wpTmpDir, 'exclude-route-data');
  createFake.configure(db, { dataDir });

  const ok = await createFake.call('PUT', '/api/machines/box-excl/skills/exclude-plugins',
    JSON.stringify({ plugins: ['zeta', 'alpha', 'alpha'] }));
  assert.equal(ok.res.status, 200);
  assert.deepEqual(ok.res.body, { ok: true, excludePlugins: ['alpha', 'zeta'] });

  // The very next GET /api/machines reads the same file back through the row's `skills` block.
  const listed = await createFake.call('GET', '/api/machines');
  assert.deepEqual(listed.res.body.machines[0].skills.excludePlugins, ['alpha', 'zeta']);

  const bad = await createFake.call('PUT', '/api/machines/box-excl/skills/exclude-plugins',
    JSON.stringify({ plugins: [1, 2] }));
  assert.equal(bad.res.status, 422);
  assert.equal(bad.res.body.error, 'exclude_plugins_invalid');
});

// GET
// /api/machines/:id/skills/preview — the Review dialog's DIFF SOURCE.
// The box is stubbed the way the unit suite stubs its transports: the box's OWN
// lib/agent-bundle/skill-transfer.js export runs in-process and its body is relayed through the
// injected `fetchImpl` (the same seam sweep test uses), so what this file pins is the ROUTE
// — the query validation, the two credential gates, and the response shape — over real bytes.


S.skillTransfer = require('../../../lib/agent-bundle/skill-transfer');

test('the preview route is a READ — admin scope, no step-up, not peerControl', () => {
  const rule = S.getHttpAuthRule('GET', '/api/machines/box-prev/skills/preview');
  assert.ok(rule, 'GET …/skills/preview must have an auth rule (a missing rule is 403 auth_rule_missing)');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, false, 'the preview writes nothing on either side');
  assert.equal(rule.stepUp, 'never', 'reading a diff is not a step-up act');
  assert.notEqual(rule.peerControl, true, 'the peer bearer is for machine-to-machine calls, not this dialog');
  assert.notEqual(rule.loopbackOnly, true, 'the phone reaches a member through the hub (phone parity)');
  for (const auth of [
    { authenticated: true, isLoopback: true, scopes: ['admin'] },
    { authenticated: true, isLoopback: false, scopes: ['admin'] },
  ]) {
    assert.equal(S.authorize(auth, rule, { enforceStepUp: true }).ok, true, `loopback=${auth.isLoopback}`);
  }
  const readOnly = S.authorize({ authenticated: true, isLoopback: true, scopes: ['read'] }, rule, { enforceStepUp: true });
  assert.equal(readOnly.code, 'insufficient_scope');
});

test('the preview relays the box copy and the hub copy, verified byte for byte', async () => {
  const { root, boxHome, hubHome } = await createFake.previewHomes('shared');
  const boxText = '# box copy\nsecond line\n';
  const hubText = '# hub copy\n';
  await fsp.writeFile(path.join(boxHome, '.claude', 'skills', 'shared', 'SKILL.md'), boxText);
  await fsp.writeFile(path.join(hubHome, '.claude', 'skills', 'shared', 'SKILL.md'), hubText);
  const expected = await S.skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name: 'shared' });
  createFake.configure(createFake.previewRow(), { hubHomeDir: hubHome, hubEnv: {}, fetchImpl: createFake.exportFetchStub(boxHome, 'shared') });

  const { handled, res } = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-prev/skills/preview?agent=claude&name=shared'));
  assert.equal(handled, true, 'the preview route is registered');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.agent, 'claude');
  assert.equal(res.body.name, 'shared');
  // The hash the Import button sends back as `expectBoxHash` is the SAME verification an import runs.
  assert.equal(res.body.boxHash, expected.itemHash);
  assert.deepEqual(res.body.box.files, [{ path: 'SKILL.md', text: boxText, binary: false, size: boxText.length }]);
  assert.deepEqual(res.body.hub.files, [{ path: 'SKILL.md', text: hubText, binary: false, size: hubText.length }]);
  await fsp.rm(root, { recursive: true, force: true });
});

test('a non-UTF-8 file reads as binary with its size, never as garbled text', async () => {
  const { root, boxHome, hubHome } = await createFake.previewHomes('bin');
  // An item is recognised by its SKILL.md (build.js's listers), so the folder carries BOTH: the text
  // file the dialog can diff, and the bytes it must report rather than render.
  await fsp.writeFile(path.join(boxHome, '.claude', 'skills', 'bin', 'SKILL.md'), '# bin\n');
  const raw = Buffer.from([0x23, 0x20, 0x00, 0xff, 0xfe, 0x0a]);
  await fsp.writeFile(path.join(boxHome, '.claude', 'skills', 'bin', 'data.bin'), raw);
  createFake.configure(createFake.previewRow(), { hubHomeDir: hubHome, hubEnv: {}, fetchImpl: createFake.exportFetchStub(boxHome, 'bin') });

  const { res } = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-prev/skills/preview?agent=claude&name=bin'));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.box.files, [
    { path: 'SKILL.md', text: '# bin\n', binary: false, size: 6 },
    { path: 'data.bin', text: null, binary: true, size: raw.length },
  ]);
  await fsp.rm(root, { recursive: true, force: true });
});

test('a skill the hub does not hold previews with hub: null (there is nothing to diff)', async () => {
  const { root, boxHome, hubHome } = await createFake.previewHomes('only-on-box');
  await fsp.writeFile(path.join(boxHome, '.claude', 'skills', 'only-on-box', 'SKILL.md'), '# box only\n');
  // The hub holds no such folder AT ALL (an empty one would be a different answer).
  await fsp.rm(path.join(hubHome, '.claude', 'skills', 'only-on-box'), { recursive: true, force: true });
  createFake.configure(createFake.previewRow(), { hubHomeDir: hubHome, hubEnv: {}, fetchImpl: createFake.exportFetchStub(boxHome, 'only-on-box') });

  const { res } = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-prev/skills/preview?agent=claude&name=only-on-box'));
  assert.equal(res.status, 200);
  assert.equal(res.body.hub, null);
  assert.equal(res.body.box.files.length, 1);
  await fsp.rm(root, { recursive: true, force: true });
});

test('a preview past the response cap is 413 agent_skill_preview_too_large', async () => {
  const { root, boxHome, hubHome } = await createFake.previewHomes('huge');
  await fsp.writeFile(
    path.join(boxHome, '.claude', 'skills', 'huge', 'SKILL.md'),
    'x'.repeat(S.skillTransfer.MAX_PREVIEW_BYTES + 1),
  );
  createFake.configure(createFake.previewRow(), { hubHomeDir: hubHome, hubEnv: {}, fetchImpl: createFake.exportFetchStub(boxHome, 'huge') });

  const { res } = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-prev/skills/preview?agent=claude&name=huge'));
  assert.equal(res.status, 413);
  assert.equal(res.body.error, 'agent_skill_preview_too_large');
  await fsp.rm(root, { recursive: true, force: true });
});

test('the preview validates id, ref and credential in that order', async () => {
  const { root, boxHome, hubHome } = await createFake.previewHomes('shared');
  await fsp.writeFile(path.join(boxHome, '.claude', 'skills', 'shared', 'SKILL.md'), '# x\n');

  // 1. an unknown machine is 404 before anything else.
  createFake.configure(createFake.createFakeDb(), { hubHomeDir: hubHome, hubEnv: {}, fetchImpl: createFake.exportFetchStub(boxHome, 'shared') });
  const unknown = await createFake.call('GET', '/api/machines/ghost/skills/preview?agent=claude&name=shared');
  assert.equal(unknown.res.status, 404);
  assert.equal(unknown.res.body.error, 'machine_not_found');

  // 2. a bad ref is 400 — and it does NOT depend on the credential, so the same answer comes back
  // on a hub that holds nothing to dial with (this suite's default).
  createFake.configure(createFake.previewRow(), { hubHomeDir: hubHome, hubEnv: {}, fetchImpl: createFake.exportFetchStub(boxHome, 'shared') });
  for (const query of ['agent=perl&name=shared', 'agent=claude&name=', 'agent=claude&name=..%2Fescape', 'name=shared']) {
    const bad = await createFake.call('GET', `/api/machines/box-prev/skills/preview?${query}`);
    assert.equal(bad.res.status, 400, query);
    assert.equal(bad.res.body.error, 'agent_skill_invalid', query);
  }

  // 3. a well-formed ref on a box this hub has no credential for is 409, not a 502 "the box is down".
  const noCredential = await createFake.call('GET', '/api/machines/box-prev/skills/preview?agent=claude&name=shared');
  assert.equal(noCredential.res.status, 409);
  assert.equal(noCredential.res.body.error, 'agent_skill_no_credential');

  // 4. and a box that refuses the export is relayed as its own 404 (the folder is gone on the box).
  const goneBoxHome = path.join(root, 'gone-box-home');
  await fsp.mkdir(goneBoxHome, { recursive: true });
  createFake.configure(createFake.previewRow(), { hubHomeDir: hubHome, hubEnv: {}, fetchImpl: createFake.exportFetchStub(goneBoxHome, 'shared') });
  const missing = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-prev/skills/preview?agent=claude&name=shared'));
  assert.equal(missing.res.status, 404);
  assert.equal(missing.res.body.error, 'agent_skill_not_found');
  await fsp.rm(root, { recursive: true, force: true });
});

// `GET /api/models/availability` — the BOX answers what IT can reach, with an unauthenticated probe
// and no credential of any kind on the wire, and the hub's rows carry that answer.
// The three seams (the loopback Memda read, the coding-CLI sign-in probe and the delegate-default
// read) are injected here, exactly like the other configure() seams in this file, so this suite
// pins the ROUTE — the auth row, the caller key, the refresh query — over the module's own real
// logic (whose probe/cache arithmetic is covered by tests/model-availability.test.js).

test('GET /api/models/availability answers this box\'s own routes — verdicts only, never key bytes', async () => {
  const providers = [
    // A keyed row of each shape: one with no base_url (the adapter default origin), a keyless local
    // runtime, and a type this build has no default origin for.
    { id: 'route-deepseek', type: 'deepseek', enabled: 1, has_credential: true, api_key_encrypted: 'sk-BOX-fixture-key', base_url: null },
    { id: 'route-ollama', type: 'ollama', enabled: 1, has_credential: false, base_url: null },
    { id: 'route-exotic', type: 'corp-gateway', enabled: 1, has_credential: true, base_url: '' },
  ];
  const probed = [];
  createFake.configure(createFake.createFakeDb(), {
    memdaClient: {
      requestJson: async (pathname) => {
        assert.equal(pathname, '/api/models/providers', 'the box reads ITS OWN route table over loopback');
        return { status: 200, json: { providers } };
      },
    },
    probeLoginState: async () => ({ claude: { signedIn: true }, codex: { signedIn: false } }),
    delegateDefaults: async () => [
      { agent: 'claude', lane: 'routed', model: 'deepseek-v4p1-flash', routeId: 'route-deepseek' },
    ],
    probe: async (origin) => {
      probed.push(origin);
      if (origin === 'http://127.0.0.1:11434') {
        return { reach: 'no_server', status: null, connectMs: 4, probedAt: new Date(T0).toISOString() };
      }
      return { reach: 'reachable', status: 401, connectMs: 12, probedAt: new Date(T0).toISOString() };
    },
  });

  const { handled, res } = await createFake.call('GET', '/api/models/availability');
  assert.equal(handled, true, 'the availability route is registered');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  // ONE probe per DISTINCT origin, and none at all for a type with no known origin (the box must not
  // invent a host to dial).
  assert.deepEqual(probed, ['https://api.deepseek.com', 'http://127.0.0.1:11434']);

  const byId = new Map(res.body.routes.map((row) => [row.id, row]));
  assert.equal(byId.get('route-deepseek').origin, 'https://api.deepseek.com');
  assert.equal(byId.get('route-deepseek').reach, 'reachable');
  assert.equal(byId.get('route-deepseek').status, 401, 'ANY status proves the network path');
  assert.equal(byId.get('route-deepseek').keyed, true);
  assert.equal(byId.get('route-ollama').reach, 'no_server', 'a refused loopback port is "nothing is listening"');
  assert.equal(byId.get('route-ollama').keyed, false);
  assert.equal(byId.get('route-exotic').origin, null);
  assert.equal(byId.get('route-exotic').reach, 'unknown');

  // The delegate defaults are reported as a verdict against the row they point at…
  assert.deepEqual(res.body.delegateDefaults, [
    { agent: 'claude', lane: 'routed', routeId: 'route-deepseek', model: 'deepseek-v4p1-flash', reach: 'reachable' },
  ]);
  // …and the box's own native sign-in truth rides along (a hub cannot infer it from its own).
  assert.deepEqual(res.body.native, { claude: { signedIn: true }, codex: { signedIn: false } });
  // NOTHING from a route row crosses: the key bytes the fixture rows carry are absent from the wire.
  assert.equal(res.payload.includes('sk-BOX-fixture-key'), false, 'no key bytes in the availability answer');
  assert.equal(res.payload.includes('api_key_encrypted'), false);
});
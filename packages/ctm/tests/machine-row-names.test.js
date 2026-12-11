'use strict';

// Machines page / phone: a peer row carries a NAME, a dial URL is never a label, and an un-probed
// row is not "an older version".
//
// Three separate facts, none of which the code could state before:
//   1. the roster and the join payload carry `displayName`, so a receiver can label a member it has
//      never talked to (lib/api/machine-pool.js `rosterMembers`, lib/population-directory.js
//      `buildJoinMembers`) — and an EMPTY name never blanks a stored one (db/parts/14-record-sync.js
//      `upsertMachineRow`);
//   2. a reach-link-only row falls back to the grantor's ID, never its loopback egress URL
//      (lib/machine-registry-reach.js `appendLinkOnlyMachines`);
//   3. the card title falls back to the id's HOST (the last rung — a name, never the id); a dial url is
//      never a label (public/js/app/machines-page.js, public/m/machines.js), and the role sentence says
//      "Box — not read yet" for a row whose manifest this hub has never read, keeping "older version"
//      for a box that published a manifest without a usable role block
//      (public/js/machine-hub-presenter.js, public/js/machines-view-model.js).
//
// Fixtures use invented ids and RFC 5737 documentation addresses only.
//
// @test-inputs: ../lib/api/machine-pool.js ../lib/population-directory.js ../db/parts/14-record-sync.js ../lib/machine-registry-reach.js ../lib/reach-links.js ../public/js/app/machines-page.js ../public/m/machines.js ../public/js/machine-hub-presenter.js ../public/js/machines-view-model.js ../lib/api/machine-pool/

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { withClonedDb } = require('./helpers/temp-db');
const S = require('./helpers/machines-page-harness');
const machinePoolApi = require('../lib/api/machine-pool');
const directory = require('../lib/population-directory');
const lanListener = require('../lib/lan-listener');
const identityAccess = require('../lib/instance-identity-access');
const reachLinksModule = require('../lib/reach-links');
const machineRegistryReach = require('../lib/machine-registry-reach');
// The heavy db.js specifier is built with path.join, exactly as tests/lan-advertise.test.js does.
const db = require(path.join(__dirname, '..', 'db.js'));
// The sweep's observed-peer normalizer, plus the encKey binding signer the
// fixtures need. Both are leaf modules — no new hub edge.
const observedIdentity = require('../lib/machine-observed-identity');
const credCrypto = require('../lib/pool-credential-crypto');
// Rung 3: the id host is the last NAMED rung of the label ladder, so an unnamed row falls to
// it rather than to a blank.
const { hostFromInstanceId } = require('@memda/shared/machine-owner-label');

const SELF_ID = 'ctm-self-3456';
const PEER_ID = 'ctm-box-a-3456';
const ROOT_ID = 'ctm-root-b-3457';
const PEER_URL = 'https://192.0.2.10:3456';
const ROOT_URL = 'http://198.51.100.7:3456';
const SELF_URL = 'https://192.0.2.11:3456';
// The reach transport's loopback egress port (a reach row's dial address is ALWAYS a local port).
const EGRESS_URL = 'http://127.0.0.1:55911';

/** A patched module method, restored by the caller (module-level stubs are never left behind). */
function patch(target, name, replacement) {
  const original = target[name];
  target[name] = replacement;
  return () => { target[name] = original; };
}

/** Run `fn` with one process env var set (undefined = unset) and restored afterwards. */
async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

const _realLanListeners = lanListener.currentLanListeners;
const _realIdentity = identityAccess.getInstanceIdentity;

test.after(() => {
  lanListener.currentLanListeners = _realLanListeners;
  identityAccess.getInstanceIdentity = _realIdentity;
  machinePoolApi.configure({ db: null, pool: null, machineSelf: null, listeners: () => [], publicOrigin: () => '' });
  directory._resetForTests();
});

/* ================================================================================================
 * rosterMembers() carries displayName
 * ============================================================================================== */

/** One roster read over stubbed rows / identity / listeners. The peer-direct lane is OFF so the self
 * entry is built without peering IO the roster name has nothing to do with (its own off switch). */
function rosterFor({ rows, selfName }) {
  machinePoolApi.configure({
    db: { listMachineRows: () => rows },
    pool: { isMember: (id) => rows.some((row) => row.instanceId === id), members: () => rows.map((row) => row.instanceId) },
    machineSelf: { current: () => ({ displayName: selfName }) },
    listeners: () => [],
    publicOrigin: () => '',
  });
  identityAccess.getInstanceIdentity = () => ({ instanceId: SELF_ID });
  lanListener.currentLanListeners = () => [];
  return machinePoolApi.rosterMembers();
}

test('rosterMembers() carries a stored peer name and this machine\'s own name', async () => {
  await withEnv('CTM_PEER_DIRECT', '0', () => {
    const members = rosterFor({
      rows: [{ instanceId: PEER_ID, url: PEER_URL, urls: [PEER_URL], displayName: 'Box A' }],
      selfName: 'box-c',
    });
    assert.equal(members.find((m) => m.instanceId === PEER_ID).displayName, 'Box A', "a peer's stored name rides the roster");
    assert.equal(members.find((m) => m.instanceId === SELF_ID).displayName, 'box-c', "self's own name rides the roster");
  });
});

test('a nameless member omits displayName instead of carrying an empty one', async () => {
  await withEnv('CTM_PEER_DIRECT', '0', () => {
    const members = rosterFor({
      rows: [{ instanceId: PEER_ID, url: PEER_URL, urls: [PEER_URL] }],
      selfName: '',
    });
    assert.equal('displayName' in members.find((m) => m.instanceId === PEER_ID), false, 'a nameless peer carries no key');
    assert.equal('displayName' in members.find((m) => m.instanceId === SELF_ID), false, 'a nameless self carries no key');
  });
});

/* ================================================================================================
 * buildJoinMembers() carries displayName
 * ============================================================================================== */

test('buildJoinMembers() carries the source and target names, omitting an empty one', () => {
  directory.configure({ configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }) });
  const result = directory.buildJoinMembers({
    selfMember: { instanceId: SELF_ID, urls: [SELF_URL], displayName: 'box-c' },
    newTarget: { instanceId: PEER_ID, urls: [PEER_URL], displayName: 'Box A' },
  });
  assert.equal(result.ok, true, 'the set is built');
  assert.deepEqual(result.members.map((m) => m.instanceId), [SELF_ID, PEER_ID]);
  assert.equal(result.members[0].displayName, 'box-c', 'the source keeps its own name');
  assert.equal(result.members[1].displayName, 'Box A', 'the joined machine keeps the name it was announced with');

  const nameless = directory.buildJoinMembers({
    selfMember: { instanceId: SELF_ID, urls: [SELF_URL] },
    newTarget: { instanceId: PEER_ID, urls: [PEER_URL] },
  });
  assert.deepEqual(nameless.members.map((m) => m.displayName), [undefined, undefined], 'no name ⇒ no key at all');
  assert.equal('displayName' in nameless.members[0], false);
  assert.equal('displayName' in nameless.members[1], false);
});

test('a configured root is named from its registry row', () => {
  directory.configure({ configuration: () => ({ configured: true, revision: 2, assignment: { coordinatorIds: [ROOT_ID] } }) });
  const result = directory.buildJoinMembers({
    selfMember: { instanceId: SELF_ID, urls: [SELF_URL], displayName: 'box-c' },
    rows: [{ instanceId: ROOT_ID, url: ROOT_URL, urls: [ROOT_URL], displayName: 'Root Box' }],
    isPoolMember: (id) => id === ROOT_ID,
  });
  assert.deepEqual(result.members.map((m) => m.instanceId), [SELF_ID, ROOT_ID], 'self then the verified root');
  assert.equal(result.members[1].displayName, 'Root Box');
  assert.equal(result.complete, true);
});

/* ================================================================================================
 * An empty incoming name never blanks a stored one
 * ============================================================================================== */

const storedName = (id) => {
  const row = db.listMachineRows().find((entry) => entry.instanceId === id);
  return row ? String(row.displayName || '') : null;
};

test('an empty display name leaves the stored one alone; a real rename still wins', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: PEER_ID, displayName: 'Box A', url: PEER_URL, urls: [PEER_URL] });
    assert.equal(storedName(PEER_ID), 'Box A');

    db.upsertMachineRow({ instanceId: PEER_ID, displayName: '', url: PEER_URL, urls: [PEER_URL] });
    assert.equal(storedName(PEER_ID), 'Box A', 'a nameless push never blanks the stored name');

    db.upsertMachineRow({ instanceId: PEER_ID, url: PEER_URL, urls: [PEER_URL] });
    assert.equal(storedName(PEER_ID), 'Box A', 'a push that omits the key never blanks it either');

    db.upsertMachineRow({ instanceId: PEER_ID, displayName: 'Box A renamed', url: PEER_URL, urls: [PEER_URL] });
    assert.equal(storedName(PEER_ID), 'Box A renamed', 'a non-empty name replaces the stored one');
  });
});

test('a roster push without names keeps the names already stored', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: PEER_ID, displayName: 'Box A', url: PEER_URL, urls: [PEER_URL] });
    db.replaceRosterMachines({
      members: [{ instanceId: PEER_ID, urls: [PEER_URL], url: PEER_URL }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    assert.equal(storedName(PEER_ID), 'Box A', 'the roster push leaves the label alone');
  });
});

/* ================================================================================================
 * A link-only row is labelled by the grantor id, never the egress URL
 * ============================================================================================== */

function reachAccessWith(links) {
  const store = {
    list: () => links.map((link) => ({ ...link })),
    live: (instanceId) => links.find((link) => link.grantorInstanceId === instanceId && link.live) || null,
  };
  const restore = patch(reachLinksModule, 'getLinkStore', () => store);
  return {
    restore,
    access: machineRegistryReach({
      dialUrls: (machine) => [...(machine.urls || []), machine.url].filter(Boolean),
      getJsonBox: async () => ({ ok: true, body: {} }),
    }),
  };
}

test('a link-only row with no grantor name is labelled by its instance id, url still the egress', () => {
  const { access, restore } = reachAccessWith([
    { linkId: 'link-1', grantorInstanceId: PEER_ID, grantorName: '', egressUrl: EGRESS_URL, lastAttachedAt: 7, live: true },
  ]);
  try {
    const rows = access.appendLinkOnlyMachines([]);
    assert.equal(rows.length, 1, 'the link IS the row');
    assert.equal(rows[0].displayName, PEER_ID, 'the id labels the row — never the loopback egress port');
    assert.equal(rows[0].url, EGRESS_URL, 'the dial address is still the egress url');
    assert.deepEqual(rows[0].urls, [EGRESS_URL]);
  } finally {
    restore();
  }
});

test('an advertised grantor name still wins over the id', () => {
  const { access, restore } = reachAccessWith([
    { linkId: 'link-1', grantorInstanceId: PEER_ID, grantorName: 'Box A', egressUrl: EGRESS_URL, lastAttachedAt: 7, live: true },
  ]);
  try {
    assert.equal(access.appendLinkOnlyMachines([])[0].displayName, 'Box A');
  } finally {
    restore();
  }
});

/* ================================================================================================
 * The two client surfaces
 * ============================================================================================== */

// public/index.html's own load order, exactly as tests/helpers/machines-page-harness.js drives it.
function desktop(rows) {
  const client = S.loadMachinesPage({ now: () => S.NOW });
  Object.assign(client.context._machinesPageState, {
    loaded: true, loading: false, error: '',
    machines: rows,
    pool: { hasPool: true, problems: [], members: [], secret: { generation: 1, of: 0, converged: 0, waiting: [] } },
    selfHub: {
      instanceId: SELF_ID,
      displayName: 'box-c',
      hub: null,
      population: { configured: false, revision: 0, poolId: 'abcdefghijkl', assignment: null },
      traffic: null, bulk: null,
    },
    selfInstanceId: SELF_ID,
    selfSettings: { displayName: 'box-c', favorite: 0, hidden: 0 },
    self: null,
    histories: {},
    accessPending: [],
    hubNetworkSuspect: false,
  });
  client.context.renderMachinesPage();
  return { html: String(client.dom.panel.innerHTML), context: client.context };
}

// public/m/index.html's order for the modules the card renders from (tests/machines-phone-parity
// .test.js's PHONE_FILES list), then the phone page itself.
const PHONE_FILES = [
  // public/m/index.html:554 loads the ONE owner-label helper before every module that names a machine.
  ['js/core/machine-owner-label.js', 'public/js/core/machine-owner-label.js'],
  ['js/machine-pool-hub-bridge.js', 'public/js/machine-pool-hub-bridge.js'],
  ['js/machine-pool-shared.js', 'public/js/machine-pool-shared.js'],
  ['js/machines-view-model.js', 'public/js/machines-view-model.js'],
  ['js/machines-card-html.js', 'public/js/machines-card-html.js'],
  ['js/fleet-settings-view.js', 'public/js/fleet-settings-view.js'],
  ['js/machine-access-shared.js', 'public/js/machine-access-shared.js'],
  ['js/machine-hub-presenter.js', 'public/js/machine-hub-presenter.js'],
  ['m/machines.js', 'public/m/machines.js'],
];

function phoneSurface() {
  const context = { console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, URL, isFinite: Number.isFinite };
  vm.createContext(context);
  for (const [name, rel] of PHONE_FILES) {
    vm.runInContext(fs.readFileSync(path.join(S.ROOT, rel), 'utf8'), context, { filename: name });
  }
  assert.ok(context.CtmPhoneMachines && typeof context.CtmPhoneMachines.create === 'function', 'the phone module must be in the realm');
  return context.CtmPhoneMachines.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => S.NOW,
    api: () => Promise.reject(new Error('no transport in this spec')),
    toast: () => {},
  });
}

/** The ONE card's own markup, cut out of the panel by its own data-machine-id (never the self card,
 * which is rendered first and would answer for everyone else). */
function cardHtmlFor(panelHtml, id) {
  const match = new RegExp('<article class="[^"]*" data-machine-id="' + id + '"[\\s\\S]*?</article>').exec(String(panelHtml));
  assert.ok(match, 'the panel renders a card for ' + id + '');
  return match[0];
}

/** The card NAME as rendered: the rename input's own value, on either surface. */
function cardName(html, surface) {
  const cls = surface === 'phone' ? 'mp-name' : 'mpc-name';
  const match = new RegExp('<input class="' + cls + '"[^>]*value="([^"]*)"').exec(String(html));
  return match ? match[1] : null;
}

/** The card ROLE sentence as rendered: `<p class="…-role">…</p>`. */
function cardRole(html, surface) {
  const cls = surface === 'phone' ? 'mp-role' : 'mpc-role';
  const match = new RegExp('<p class="' + cls + '">([\\s\\S]*?)</p>').exec(String(html));
  return match ? match[1] : null;
}

// The nameless row: no name, no hostname — the dial URL is the ONLY thing left to mislabel it with.
const NAMELESS_ROW = { instanceId: PEER_ID, url: PEER_URL, urls: [PEER_URL], health: 'reachable' };

/** The member card the desktop page rendered, from a whole-panel render of `rows`. */
function desktopCard(rows, id) {
  return cardHtmlFor(desktop(rows).html, id);
}

/** The member card the phone builder produced for `row`. */
function phoneCard(row) {
  const surface = phoneSurface();
  surface.state.machines = [row];
  surface.state.loaded = true;
  return surface.machineCardHtml(row);
}

test('the desktop card is titled by its host name, never by its dial url', () => {
  assert.equal(cardName(desktopCard([NAMELESS_ROW], PEER_ID), 'desktop'), hostFromInstanceId(PEER_ID));
});

test('the phone card is titled by its host name, never by its dial url', () => {
  assert.equal(cardName(phoneCard(NAMELESS_ROW), 'phone'), hostFromInstanceId(PEER_ID));
});

test('a real name still wins over the id on both surfaces', () => {
  const named = { ...NAMELESS_ROW, displayName: 'Box A' };
  assert.equal(cardName(desktopCard([named], PEER_ID), 'desktop'), 'Box A');
  assert.equal(cardName(phoneCard(named), 'phone'), 'Box A');
});

test('machinesVmRowName() orders name, hostname, the id\'s host — a dial url is never a label', () => {
  const page = desktop([]).context;
  assert.equal(page.machinesVmRowName({ instanceId: PEER_ID, url: PEER_URL }, ''), hostFromInstanceId(PEER_ID), 'a dial address is never the label; the id yields its host, a name');
  assert.equal(page.machinesVmRowName({ instanceId: PEER_ID, hostname: 'box-a.example', url: PEER_URL }, ''), 'box-a.example', 'a real hostname still wins');
  assert.equal(page.machinesVmRowName({ instanceId: PEER_ID, displayName: 'Box A', hostname: 'box-a.example', url: PEER_URL }, ''), 'Box A', 'the stored name wins over everything');
  // The name is
  // never an id or a url. A row whose only field is a dial address has no rung left, so it reads the
  // caller's terminator: the VM's own default 'A machine' for the empty fallback passed here.
  assert.equal(page.machinesVmRowName({ instanceId: '', url: PEER_URL }, ''), 'A machine', 'a dial address is never a label');
});

test('an un-probed row reads "Box — not read yet" on the card and in the presenter', () => {
  assert.equal(cardRole(desktopCard([NAMELESS_ROW], PEER_ID), 'desktop'), 'Box — not read yet');
  assert.equal(cardRole(phoneCard(NAMELESS_ROW), 'phone'), 'Box — not read yet');

  const P = desktop([]).context.MACHINE_HUB_PRESENTER;
  assert.equal(P.roleSentence(P.normalize(undefined, { now: S.NOW }), { probed: false }), 'Box — not read yet');
  // A caller that does not say keeps the published-role wording (the self card, a bare hub view).
  assert.equal(P.roleSentence(P.normalize(undefined, { now: S.NOW }), {}), 'Box (older version — update to change its role)');
});

test('a probed row with no usable role block keeps the older-version sentence', () => {
  const probedRow = { ...NAMELESS_ROW, build: { sha: 'abc1234' }, hostname: 'box-a.example' };
  assert.equal(cardRole(desktopCard([probedRow], PEER_ID), 'desktop'), 'Box (older version — update to change its role)');

  // An older capability is the SAME fact as a missing block: the box published something the hub
  // cannot read a role out of — never "not read yet".
  const oldCapability = { ...NAMELESS_ROW, hub: { configured: true, enabled: true, capabilities: [] } };
  assert.equal(cardRole(desktopCard([oldCapability], PEER_ID), 'desktop'), 'Box (older version — update to change its role)');
});

test('the coordinator / backup / hub sentences are unchanged', () => {
  const P = desktop([]).context.MACHINE_HUB_PRESENTER;
  const hub = P.normalize({
    configured: true, enabled: true, revision: 3, state: 'ready', historyMode: 'on-demand',
    coordinatorIds: [], capabilities: ['hub-role-v1'], checkedAt: S.NOW,
    observed: { state: 'ready', ready: true, reason: '', observedAt: S.NOW },
  }, { now: S.NOW });
  // A row WITH a published role keeps it — the un-probed sentence never overrides a real block.
  assert.equal(P.roleSentence(hub, { isCoordinator: true, probed: false }), 'Coordinator — phones and away machines connect here');
  assert.equal(P.roleSentence(hub, { isBackup: true, probed: false }), 'Backup — keeps a copy, ready to take over');
  assert.equal(P.roleSentence(hub, { probed: false }), 'Access hub — shows every machine\'s sessions');
  const box = P.normalize({
    configured: true, enabled: false, revision: 3, state: 'box', historyMode: 'on-demand',
    coordinatorIds: [], capabilities: ['hub-role-v1'], checkedAt: S.NOW,
    observed: { state: 'box', ready: false, reason: '', observedAt: S.NOW },
  }, { now: S.NOW });
  assert.equal(P.roleSentence(box, { coordinatorName: 'box-c' }), 'Box — runs sessions; reached through box-c');
});

/* ================================================================================================
 * The pair/join selfMember seams carry this machine's own name
 * ============================================================================================== */

test('both selfMember seams name this machine from machine-self, and omit the key when there is none', () => {
  const machinesApi = require('../lib/api/machines');
  // The two modules lib/api/machines/parts/01-self-hub.js's configure() rebinds: the pairing group
  // (S.machineDirectoryPairing) and the demand-only directory group (S.populationDirectoryApi).
  const pairingApi = require('../lib/api/machine-directory-pairing');
  const directoryApi = require('../lib/api/population-directory');

  // Capture the seam itself — called directly, it is exactly the source row the join sends.
  const seams = [];
  const restorePairing = patch(pairingApi, 'configure', (cfg) => { seams.push(cfg.selfMember); });
  const restoreDirectory = patch(directoryApi, 'configure', (cfg) => { seams.push(cfg.selfMember); });
  identityAccess.getInstanceIdentity = () => ({ instanceId: SELF_ID });
  try {
    // machinePoolApi.configure() also reaches the directory group (its own selfMember seam), so the
    // machine-self store is primed first; the seams counted below are the ones the ROUTE configure
    // rebinds.
    const seamsFor = (selfName) => {
      machinePoolApi.configure({
        db: null, pool: null, machineSelf: { current: () => ({ displayName: selfName }) },
        listeners: () => [], publicOrigin: () => '',
      });
      seams.length = 0;
      machinesApi.configure({});
      return seams.slice();
    };

    const named = seamsFor('box-c');
    assert.equal(named.length, 2, 'ONE route configure() rebinds BOTH seams');
    for (const seam of named) {
      const member = seam();
      assert.equal(member.instanceId, SELF_ID, "the seam is THIS machine's own row");
      assert.equal(member.displayName, 'box-c', "the joining machine's own name rides into the pair flow");
    }

    // machine-self has no name yet (early boot, no override): the key is OMITTED, never carried empty,
    // so a receiver can never read an empty string as a name to store over one it already holds.
    const nameless = seamsFor('');
    assert.equal(nameless.length, 2);
    for (const seam of nameless) {
      assert.equal('displayName' in seam(), false, 'no name ⇒ no key at all, exactly as the roster');
    }
  } finally {
    restorePairing();
    restoreDirectory();
  }
});

/* ================================================================================================
 * The label ladder ends at a hostname, never at a URL
 * ============================================================================================== */

test('the row label falls back to the manifest hostname, never to a dial URL', () => {
  const registry = require('../lib/machine-registry');
  // The manifest cache is module state (`lib/machine-registry/state.js`, installed by
  // lib/machine-registry/init/01.js); the split loader's registry module does not re-export it.
  const { manifestCache } = require('../lib/machine-registry/state');
  const row = {
    instanceId: PEER_ID, displayName: '', hostname: 'row-host', url: PEER_URL, urls: [PEER_URL],
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0_FOR_ROW_NAMES,
  };
  const view = () => registry.listMachines({ db: { listMachineRows: () => [{ ...row }] } }).machines[0];
  try {
    // 1. the manifest's own display name wins over everything.
    manifestCache.cacheHost(PEER_ID, { displayName: 'Box A Studio', hostname: 'box-a-01' });
    assert.equal(view().displayName, 'Box A Studio');

    // 2. no manifest name ⇒ the box's own hostname (a name, not an address).
    manifestCache.cacheHost(PEER_ID, { displayName: '', hostname: 'box-a-01' });
    assert.equal(view().displayName, 'box-a-01');

    // 3. a manifest with neither ⇒ the STORED row name.
    manifestCache.cacheHost(PEER_ID, { displayName: '', hostname: '' });
    row.displayName = 'Stored Box';
    assert.equal(view().displayName, 'Stored Box');
    row.displayName = '';

    // 4. nothing at all ⇒ the stored row hostname — and still never the URL.
    assert.equal(view().displayName, 'row-host');
    assert.notEqual(view().displayName, PEER_URL);
    row.hostname = '';
    // Rung 3: with no stored name and no manifest hostname, the label falls to the host parsed out
    // of the well-formed id — still a name, never the dial URL.
    assert.equal(view().displayName, hostFromInstanceId(PEER_ID),
      'a nameless well-formed row falls to its id host, never a dial address');
    assert.notEqual(view().displayName, PEER_URL);
  } finally {
    manifestCache.reset();
  }
});

const T0_FOR_ROW_NAMES = 1_700_000_000_000;

/* ================================================================================================
 * The member encKey pair, at BOTH seams that decide whether it reaches a row
 *
 * The member X25519 `encKey` is bound to the memberKey by an Ed25519 `encKeySig`. Two seams
 * carry it:
 *   * the SWEEP's observed-peer normalizer (`lib/machine-observed-identity.js` `_normalizeObservedPeer`)
 *     must CARRY the pair the manifest publishes — both-or-nothing, trimmed, in the store's own key
 *     order — or `_observedDiffers` compares encKey-blind and a memberKey-only row is never repaired
 *     (the defect this pins: instance B's `dev-0000` row kept `{memberKey, relayOrigins}` at rev 0 while the
 *     manifest kept publishing a valid pair);
 *   * the ONE row writer (`lib/population-directory.js` `applyMemberUpsert` → the store's
 *     `_peerEncValue`), which pins a pair ONLY when its signature verifies against the row's pinned
 *     memberKey.
 * ============================================================================================== */

/** One machine's identity: an Ed25519 member key (signs the encKey binding) and an X25519 encKey. */
function makeIdentity(instanceId) {
  const ed = crypto.generateKeyPairSync('ed25519');
  const x = crypto.generateKeyPairSync('x25519');
  const memberKey = ed.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const encKey = x.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const signDetached = (text) => crypto.sign(null, Buffer.from(String(text), 'utf8'), ed.privateKey).toString('base64');
  const encKeySig = credCrypto.signEncKey({ instanceId, encKey }, { signDetached });
  return { instanceId, encKey, memberKey, signDetached, peer: { memberKey, encKey, encKeySig } };
}

test.describe('the sweep observed-peer normalizer carries the encKey pair', () => {
  // The pinned memberKey this box advertises; its own pair, verifiable against it.
  const identity = makeIdentity('ctm-box-a-3456');
  const pairBlock = { memberKey: identity.memberKey, relayOrigins: [], encKey: identity.encKey, encKeySig: identity.peer.encKeySig };

  test('_normalizeObservedPeer keeps a trimmed, both-or-nothing pair in the store key order', () => {
    const observed = observedIdentity._normalizeObservedPeer({
      memberKey: identity.memberKey, relayOrigins: [], encKey: ` ${identity.encKey} `, encKeySig: ` ${identity.peer.encKeySig} `,
    });
    assert.deepEqual(observed, pairBlock, 'the pair rides the observed block, trimmed');
    // Key order is the store's `_peerJsonOf` order, so `_observedDiffers` compares like-for-like.
    assert.equal(JSON.stringify(observed), JSON.stringify(pairBlock));

    // Both-or-nothing: a half-pair is dropped and the block keeps exactly the pre-change bytes.
    assert.deepEqual(
      observedIdentity._normalizeObservedPeer({ memberKey: identity.memberKey, relayOrigins: [], encKey: identity.encKey }),
      { memberKey: identity.memberKey, relayOrigins: [] },
    );
    assert.deepEqual(
      observedIdentity._normalizeObservedPeer({ memberKey: identity.memberKey, relayOrigins: [], encKeySig: identity.peer.encKeySig }),
      { memberKey: identity.memberKey, relayOrigins: [] },
    );
    // A pair with no memberKey at all is still no peer block.
    assert.equal(observedIdentity._normalizeObservedPeer({ encKey: identity.encKey, encKeySig: identity.peer.encKeySig }), null);
  });

  test('_observedDiffers fires for a stored memberKey-only row vs a manifest carrying the pair', () => {
    const observed = observedIdentity._normalizeObservedPeer(pairBlock);
    const predicate = observedIdentity._normalizeObservedPeer;
    assert.equal(
      observedIdentity._observedDiffers(observed, { memberKey: identity.memberKey, relayOrigins: [] }, predicate),
      true,
      'a pair the row lacks is a difference — the encKey fill-in the sweep must offer',
    );
    assert.equal(observedIdentity._observedDiffers(observed, pairBlock, predicate), false, 'the same pair already held is NOT a difference (no churn)');
    assert.equal(
      observedIdentity._observedDiffers(observed, { ...pairBlock, encKeySig: 'A'.repeat(88) }, predicate),
      true,
      'a rotated encKeySig over the same encKey is a difference too',
    );
  });
});

const POOL_STUB = { addMember: () => {}, bumpRoster: async () => ({ revision: 1 }) };
const HUB_ID = 'ctm-hub-3456';
const BOX_A_ID = 'ctm-box-a-3456';
const BOX_A_URL = 'https://192.0.2.10:3456';

/** The directory's row reader over the cloned store, with the poke's own off switch (unconfigured). */
function configureDirectoryReader() {
  directory.configure({
    configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }),
    listRows: () => db.listMachineRows(),
    isPoolMember: () => true,
    selfInstanceId: () => HUB_ID,
  });
}

/** The stored peer block of a row, or null. */
function storedPeer(instanceId) {
  const row = db.listMachineRows().find((entry) => entry.instanceId === instanceId);
  return row && row.peer ? row.peer : null;
}

/** One announcement for box-a carrying `peer` (omitted when null) at `rev`. */
function announcement(peer, rev) {
  return { instanceId: BOX_A_ID, displayName: 'box-a', urls: [BOX_A_URL], ...(peer ? { peer } : {}), rev };
}

test.describe('an announcement repairs a memberKey-only row (the encKey fill-in)', () => {
  test.after(() => { directory._resetForTests(); });

  test('a later VERIFIED announcement pins the pair on a memberKey-only row at an unchanged rev', async () => {
    await withClonedDb(async () => {
      const identity = makeIdentity(BOX_A_ID);
      db.upsertMachineRow({ instanceId: BOX_A_ID, displayName: 'box-a', url: BOX_A_URL, urls: [BOX_A_URL], peer: { memberKey: identity.memberKey }, recordRev: 3 });
      assert.equal(storedPeer(BOX_A_ID).encKey, undefined, 'the row starts memberKey-only (the pre-encKey pairing row)');

      configureDirectoryReader();
      const result = await directory.applyMemberUpsert({ member: announcement({ ...identity.peer }, 3), db, pool: POOL_STUB });

      assert.equal(result.applied, true, 'the pair is a FILL-IN at an unchanged rev — the encKey-drop defect');
      assert.equal(storedPeer(BOX_A_ID).encKey, identity.encKey, 'the verified encKey is stored');
      assert.equal(storedPeer(BOX_A_ID).encKeySig, identity.peer.encKeySig, 'with its binding signature');
      assert.equal(storedPeer(BOX_A_ID).memberKey, identity.memberKey, 'and the pinned memberKey is untouched');
    });
  });

  test('an already-held pair is NOT material (a re-announcement never churns the roster)', async () => {
    await withClonedDb(async () => {
      const identity = makeIdentity(BOX_A_ID);
      db.upsertMachineRow({ instanceId: BOX_A_ID, displayName: 'box-a', url: BOX_A_URL, urls: [BOX_A_URL], peer: { ...identity.peer }, recordRev: 3 });
      configureDirectoryReader();
      const result = await directory.applyMemberUpsert({ member: announcement({ ...identity.peer }, 3), db, pool: POOL_STUB });
      assert.equal(result.applied, false, 'nothing changed — the row already holds the pair');
      assert.equal(result.stale, true, 'an equal rev with no new fact is the stale branch, not a fill-in');
    });
  });

  test('an UNVERIFIABLE pair never pins: not at an unchanged rev, not even at a newer one', async () => {
    await withClonedDb(async () => {
      const identity = makeIdentity(BOX_A_ID);
      const stranger = makeIdentity(BOX_A_ID);
      db.upsertMachineRow({ instanceId: BOX_A_ID, displayName: 'box-a', url: BOX_A_URL, urls: [BOX_A_URL], peer: { memberKey: identity.memberKey }, recordRev: 3 });
      configureDirectoryReader();
      // A real pair, but signed by ANOTHER member key: it does not verify against this row's pin.
      const forged = { memberKey: identity.memberKey, encKey: stranger.encKey, encKeySig: stranger.encKeySig };

      const same = await directory.applyMemberUpsert({ member: announcement(forged, 3), db, pool: POOL_STUB });
      assert.equal(same.applied, false, "a pair the row's own key did not sign is not a fill-in");
      assert.equal(storedPeer(BOX_A_ID).encKey, undefined, 'and nothing was pinned');

      const newer = await directory.applyMemberUpsert({ member: announcement(forged, 4), db, pool: POOL_STUB });
      assert.equal(newer.applied, true, 'a newer rev is material on its own');
      assert.equal(storedPeer(BOX_A_ID).encKey, undefined, 'but the store still DROPS the unverifiable pair');
      assert.equal(storedPeer(BOX_A_ID).memberKey, identity.memberKey, 'only the pinned key is left');
    });
  });

  test('a memberKey-CHANGING announcement never re-pins the row and lands no pair', async () => {
    await withClonedDb(async () => {
      const pinned = makeIdentity(BOX_A_ID);
      const other = makeIdentity(BOX_A_ID);
      db.upsertMachineRow({ instanceId: BOX_A_ID, displayName: 'box-a', url: BOX_A_URL, urls: [BOX_A_URL], peer: { memberKey: pinned.memberKey }, recordRev: 3 });
      configureDirectoryReader();

      const same = await directory.applyMemberUpsert({ member: announcement({ ...other.peer }, 3), db, pool: POOL_STUB });
      assert.equal(same.applied, false, 'a memberKey CHANGE is not a fill-in — the stale branch keeps it');

      const newer = await directory.applyMemberUpsert({ member: announcement({ ...other.peer }, 4), db, pool: POOL_STUB });
      assert.equal(newer.applied, true, 'a newer rev is material');
      assert.equal(storedPeer(BOX_A_ID).memberKey, pinned.memberKey, 'the announcement never replaces the pinned memberKey');
      assert.equal(storedPeer(BOX_A_ID).encKey, undefined, 'and no pair the stranger signed is pinned');
    });
  });

  test('a MALFORMED pair is never a fill-in and never throws (the verifier answers false)', async () => {
    await withClonedDb(async () => {
      const identity = makeIdentity(BOX_A_ID);
      db.upsertMachineRow({ instanceId: BOX_A_ID, displayName: 'box-a', url: BOX_A_URL, urls: [BOX_A_URL], peer: { memberKey: identity.memberKey }, recordRev: 3 });
      configureDirectoryReader();

      // Charset junk that is not base64 of the right shape: the verifier answers false, it does not throw.
      const junk = { memberKey: identity.memberKey, encKey: 'not-base64-!!', encKeySig: 'also-junk' };
      const same = await directory.applyMemberUpsert({ member: announcement(junk, 3), db, pool: POOL_STUB });
      assert.equal(same.applied, false, 'junk is not a fill-in at an unchanged rev');
      assert.equal(storedPeer(BOX_A_ID).encKey, undefined, 'and nothing is pinned');

      // A non-string pair (a hostile body) must not throw either: the call added here degrades to `false`.
      const weird = { memberKey: identity.memberKey, encKey: { evil: true }, encKeySig: 42 };
      const newer = await directory.applyMemberUpsert({ member: announcement(weird, 4), db, pool: POOL_STUB });
      assert.equal(newer.applied, true, 'a newer rev is material on its own');
      assert.equal(storedPeer(BOX_A_ID).encKey, undefined, 'the store drops the non-string pair');
    });
  });
});

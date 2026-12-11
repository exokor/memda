'use strict';

// @test-inputs: ../lib/pool-status.js ../lib/machine-pool.js ../lib/api/machine-pool.js ../lib/pool-easy-flag.js ../public/js/app/machines-page.js ../public/js/machine-pool-hub-bridge.js ../public/js/machine-pool-shared.js ../public/m/machines.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js ../public/js/fleet-settings-view.js ../public/js/machine-access-shared.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../lib/api/machine-pool/
//
// The OWNER-readable pool picture, and the predicate both Machines pages read it with.
//
// The rule has two halves, and both run SHIPPED source:
//   1. the server half — lib/pool-status.js `buildPoolStatus()` with every source injected, so a
//      "machine with only legacy rows" is asserted field by field, and no real data dir is touched;
//   2. the UI half — the predicate is a function the PAGES export, so it is called through the same
//      vm harness tests/machines-page.test.js drives the desktop page with (the presenters are
//      top-level declarations of a classic script, so they land on the vm context), and through the
//      phone module's own published surface for public/m/machines.js.
//
// The point of the rule: "in a pool" is `status.hasPool`, never `machines.length`. The case
// that matters is a hub with registry rows and NO pool file: it must not claim to be in a pool and
// must not offer Leave.
//
// The HTTP half (a peer principal's 403 owner_only, and the zero-leak string search over a real
// response) is tests-integration/machine-pool-status.test.js; what is proven here is the handler's
// own refusal, which needs no server.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildPoolStatus } = require('../lib/pool-status');
const { TOKEN_PREFIX, createMachinePool, ROTATION_MAX_WINDOW_MS } = require('../lib/machine-pool');
const machinePoolApi = require('../lib/api/machine-pool');
const harness = require('./helpers/machines-page-harness');

const ROOT = path.join(__dirname, '..');
const POOL_ID = 'wxyz234567ab';
// A fixture secret, built at run time so no credential-shaped literal sits in the file (privacy scan).
const POOL_SECRET = Buffer.from('secret-half-must-never-leave-this-test').toString('base64url');
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.${POOL_SECRET}`;

// ── an injected world ────────────────────────────────────────────────────────────────────────────
/**
 * Every source buildPoolStatus() reads, as plain values. `over` replaces any of them, so each case
 * states only the fact it is about. Nothing here reaches the filesystem, the db, the registry, the
 * reach store or the clock.
 */
function world(over = {}) {
  const base = {
    pool: { hasPool: () => false, isMember: () => false, poolId: () => '', rosterVersion: () => ({ revision: 0, updatedAt: 0, by: '' }), previousValidUntil: () => 0 },
    env: {},
    trust: { default: 'ask', machines: {} },
    trustFor: () => 'ask',
    machines: [],
    dbMachineIds: [],
    selfInstanceId: 'self-1',
    selfName: 'This Mac',
    linkFor: () => null,
    openedMachineIds: () => [],
    reachLive: () => null,
  };
  return { ...base, ...over };
}

const legacyRow = (over = {}) => ({
  instanceId: 'legacy-box',
  displayName: 'Legacy box',
  health: 'reachable',
  url: 'http://legacy-box.localhost:3456',
  lastSeenAt: 1_700_000_000_000,
  transport: 'direct',
  ...over,
});

// ── the server half ───────────────────────────────────────────────────────────────────────────
test('a machine with only legacy rows has no pool, and every row says legacy_not_in_pool', () => {
  const status = buildPoolStatus(world({
    machines: [legacyRow(), legacyRow({ instanceId: 'legacy-box-2', displayName: 'Second box', lastSeenAt: 0 })],
    dbMachineIds: ['legacy-box', 'legacy-box-2'],
  }));

  assert.equal(status.ok, true);
  assert.equal(status.hasPool, false, 'the pool file decides, and there is none');
  assert.equal(status.poolId, null);
  assert.equal(status.roster, null, 'no pool ⇒ no roster version to report');
  assert.equal(status.secret, null, 'no pool ⇒ no secret block at all');
  assert.deepEqual(status.pending, []);
  assert.deepEqual(status.problems, [], 'nothing pool-level is computable without a pool');
  assert.deepEqual(status.self, { instanceId: 'self-1', name: 'This Mac' });
  assert.deepEqual(status.trust, { default: 'ask', perMachine: {} });

  assert.equal(status.members.length, 2, 'registry rows, whatever the pool file says');
  for (const member of status.members) {
    assert.equal(member.kind, 'legacy', 'a registry row that is not a member is legacy');
    assert.equal(member.credential, 'none', 'no env token configured ⇒ buildPeerControlHeaders sends nothing');
    assert.deepEqual(member.problems, ['legacy_not_in_pool']);
    assert.equal(member.trustHere, 'ask');
    assert.equal(member.rosterRevisionSeen, null, 'no roster revision has been seen yet');
    assert.deepEqual(member.route, { kind: 'direct', url: member.route.url, via: null });
  }
  // The 0-epoch row is "never seen", not "seen in 1970" (iso() never invents a date for 0).
  assert.equal(status.members[1].lastSeenAt, null);
  assert.equal(status.members[0].lastSeenAt, new Date(1_700_000_000_000).toISOString());
});

test('credential mirrors buildPeerControlHeaders — reach, then pool, then env, then none', () => {
  const env = { CTM_SYNC_PEER_TOKEN: 'env-bearer', CTM_SYNC_PEER_TOKENS: '' };
  const pool = { hasPool: () => true, isMember: (id) => id === 'member-1', poolId: () => POOL_ID, rosterVersion: () => ({ revision: 4, updatedAt: 1, by: 'x' }), previousValidUntil: () => 0 };
  const status = buildPoolStatus(world({
    pool,
    env,
    machines: [
      legacyRow({ instanceId: 'legacy-box' }),                       // env bearer
      legacyRow({ instanceId: 'member-1' }),                         // the pool secret
      legacyRow({ instanceId: 'reach-box', transport: 'reach' }),    // a live reach grant wins
    ],
    dbMachineIds: ['legacy-box', 'member-1'],
    reachLive: (id) => (id === 'reach-box' ? { grantToken: 'grant', egressUrl: 'http://x' } : null),
  }));

  const byId = Object.fromEntries(status.members.map((m) => [m.instanceId, m]));
  assert.equal(byId['legacy-box'].credential, 'env', 'a non-member keeps the legacy env bearer');
  assert.equal(byId['member-1'].credential, 'pool');
  assert.equal(byId['reach-box'].credential, 'reach');

  assert.equal(status.hasPool, true);
  assert.equal(status.poolId, POOL_ID);
  assert.deepEqual(status.roster, { revision: 4, updatedAt: 1, by: 'x' });
  assert.deepEqual(status.secret, { generation: 0, previousValidUntil: null, converged: 0, of: 0, waiting: [] }, 'emits only this field');

  // `kind`: pool = isMember; reach = LINK-ONLY (a link overlay on a real row does not make the
  // row a reach row — lib/machine-registry-reach.js viewFields marks both `transport: 'reach'`).
  assert.equal(byId['member-1'].kind, 'pool');
  assert.equal(byId['reach-box'].kind, 'reach', 'no db row behind it ⇒ link-only');
  assert.equal(byId['legacy-box'].kind, 'legacy');
  const overlayed = buildPoolStatus(world({
    machines: [legacyRow({ instanceId: 'legacy-box', transport: 'reach' })],
    dbMachineIds: ['legacy-box'],
  }));
  assert.equal(overlayed.members[0].kind, 'legacy', 'a live link over a real row is still a registry row');
});

test('route/link/trust/problems are the pool-status fields, and self is never one of "N other machines"', () => {
  const status = buildPoolStatus(world({
    pool: { hasPool: () => true, isMember: (id) => id === 'member-1', poolId: () => POOL_ID, rosterVersion: () => ({ revision: 1, updatedAt: 1, by: '' }), previousValidUntil: () => 0 },
    trustFor: (id) => (id === 'member-1' ? 'ask' : 'always'),
    machines: [
      legacyRow({ instanceId: 'member-1', health: 'unreachable' }),
      legacyRow({ instanceId: 'self-1', displayName: 'This machine, pushed into its own roster' }),
    ],
    dbMachineIds: ['member-1', 'self-1'],
    linkFor: (id) => (id === 'member-1' ? { linkId: 'l1' } : null),
    openedMachineIds: () => [],
  }));

  assert.equal(status.members.length, 1, 'self renders as its own card, never as a member');
  const member = status.members[0];
  assert.deepEqual(member.route, { kind: 'none', url: 'http://legacy-box.localhost:3456', via: null }, 'unreachable ⇒ no route');
  assert.deepEqual(member.link, { open: true, openedBy: 'peer' }, 'a link this machine did not open is the peer’s');
  assert.equal(member.trustHere, 'ask');
  assert.deepEqual(member.problems, ['trust_not_set', 'no_route', 'unreachable']);

  // The mesh's opened set is INJECTED (lib/api/machine-pool.js `_statusDeps`): lib/hub-bridge-mesh.js
  // already requires that module, so this one may not require it back (dependency-lint cycle 0). What
  // the seam must promise: 'self' when the set names the member, 'peer' when the set is known and does
  // not, and `null` — never a guess — when no set was injected at all.
  const withMesh = (openedMachineIds) => buildPoolStatus(world({
    pool: { hasPool: () => true, isMember: () => true, poolId: () => POOL_ID, rosterVersion: () => ({ revision: 1, updatedAt: 1, by: '' }), previousValidUntil: () => 0 },
    machines: [legacyRow({ instanceId: 'member-1' })],
    dbMachineIds: ['member-1'],
    linkFor: () => ({ linkId: 'l1' }),
    openedMachineIds,
  }));
  assert.equal(withMesh(() => ['member-1']).members[0].link.openedBy, 'self', 'our own mesh opened it');
  assert.equal(withMesh(() => []).members[0].link.openedBy, 'peer', 'a link our mesh did not open is the peer’s');
  assert.equal(withMesh(null).members[0].link.openedBy, null, 'no injected set ⇒ unknown, not "peer"');
  assert.equal(withMesh(null).members[0].link.open, true, '…and the link is still reported open');
  assert.equal(withMesh(() => { throw new Error('mesh unwired'); }).members[0].link.openedBy, null,
    'a mesh read fault reads as unknown, never as a thrown status');
});

test('a reachable legacy row is reported legacy_not_in_pool, an unreachable one is not', () => {
  // The rule is "kind legacy, REACHABLE" — an unreachable row cannot be adopted, so offering
  // "Add to pool" for it would be copy the owner cannot act on.
  const status = buildPoolStatus(world({
    machines: [legacyRow({ instanceId: 'down-box', health: 'unreachable' })],
    dbMachineIds: ['down-box'],
  }));
  assert.equal(status.members[0].problems.includes('legacy_not_in_pool'), false);
  assert.deepEqual(status.members[0].problems, ['no_route', 'unreachable']);
});

// ── The secret never appears in the payload ───────────────────────────────────────
test('the status payload never carries the pool secret — poolId is the public half only', async () => {
  const pool = createMachinePool({
    now: () => 1_000_000,
    readFile: async () => JSON.stringify({
      version: 1,
      token: POOL_TOKEN,
      previous: null,
      roster: { revision: 7, updatedAt: 1_600_000_000_000, by: 'box-a' },
      members: ['member-1'],
    }),
    writeFileAtomic: async () => {},
  });
  await pool.load();
  assert.equal(pool.hasPool(), true, 'the fixture pool really loaded');

  const status = buildPoolStatus(world({
    pool,
    machines: [legacyRow({ instanceId: 'member-1' }), legacyRow({ instanceId: 'legacy-box' })],
    dbMachineIds: ['member-1', 'legacy-box'],
  }));
  assert.equal(status.poolId, POOL_ID, 'the public half is the poolId');
  assert.equal(status.members.find((m) => m.instanceId === 'member-1').kind, 'pool');

  const body = JSON.stringify(status);
  assert.equal(body.includes(TOKEN_PREFIX), false, 'no ctmpool1_ anywhere in the payload');
  assert.equal(body.includes(POOL_SECRET), false, 'the secret half is never serialised');
  assert.equal(body.includes(POOL_TOKEN), false);

  // The rotation window is the only thing this block carries, and only then.
  assert.deepEqual(status.secret, { generation: 0, previousValidUntil: null, converged: 0, of: 0, waiting: [] }, 'no rotation in flight');
  await pool.rotate();
  const rotated = buildPoolStatus(world({ pool, machines: [], dbMachineIds: [] }));
  assert.deepEqual(rotated.secret, {
    generation: 1,
    previousValidUntil: new Date(1_000_000 + ROTATION_MAX_WINDOW_MS).toISOString(),
    converged: 0,
    of: 1,
    waiting: ['member-1'],
  }, 'the window waits for the one member present at the rotation');
  assert.deepEqual(rotated.problems, ['rotation_waiting']);
  assert.equal(JSON.stringify(rotated).includes(POOL_SECRET), false);
});

// ── the UI half: the predicate both pages read ────────────────────────────────────────────────
test('the desktop predicate reads "Not in a pool yet" off status.hasPool, not the row count', () => {
  const client = harness.loadMachinesPage({ machines: [harness.member('box-1'), harness.member('box-2')] });
  // The presenters moved into public/js/machine-pool-shared.js (loaded into this realm first, exactly
  // as public/index.html loads it before the page), read through the page-keyed state both pages share.
  const note = (status) => { client.context.machinePoolSetStatus('d', status); return client.context.machinePoolNoteText('d'); };
  const list = (status) => { client.context.machinePoolSetStatus('d', status); return client.context.machinePoolListHtml('d', String); };

  // A hub with two registry rows and no pool file.
  const noPool = { ok: true, hasPool: false, members: [{ instanceId: 'box-1', kind: 'legacy' }, { instanceId: 'box-2', kind: 'legacy' }] };
  assert.equal(note(noPool), 'Not in a pool yet');
  assert.equal(note(null), 'Not in a pool yet', 'an older server (or the flag off) claims no pool either');
  assert.equal(note({ ok: true }), 'Not in a pool yet');
  assert.equal(list(noPool), '', 'and there is no pool list to draw');

  const inPool = {
    hasPool: true,
    members: [
      { instanceId: 'box-1', name: 'Box 1', kind: 'pool', credential: 'pool', route: { kind: 'direct' }, trustHere: 'always', problems: [] },
      { instanceId: 'box-2', name: 'Box 2', kind: 'pool', credential: 'pool', route: { kind: 'none' }, trustHere: 'ask', problems: ['trust_not_set', 'no_route'] },
      { instanceId: 'box-3', kind: 'legacy', credential: 'env', problems: ['legacy_not_in_pool'] },
    ],
  };
  assert.equal(note(inPool), 'In a pool with 2 other machines', 'N counts POOL members only');
  const html = list(inPool);
  assert.ok(html.includes('data-member-id="box-1"') && html.includes('data-member-id="box-2"'), 'every pool member is listed');
  assert.equal(html.includes('data-member-id="box-3"'), false, 'a legacy row is not a pool member');
  for (const chip of ['pool', 'direct', 'always', 'trust_not_set', 'no_route']) {
    assert.ok(html.includes('>' + chip + '<'), `the ${chip} chip is drawn as plain text`);
  }
});

test('the desktop Leave button follows status.hasPool, and the phone page says the same words', () => {
  const client = harness.loadMachinesPage({ machines: [harness.member('box-1')] });
  const state = client.context._machinesPageState;
  // The page keeps the raw /api/pool/status body on its own state: that is what the FLEET BAR
  // and the Fleet settings section (`fleetSettingsSectionHtml`) read, through the same
  // `machinesFleetFacts` the page builds. One status object feeds them all, exactly as a poll does.
  const setPool = (status) => {
    client.context.machinePoolSetStatus('d', status);
    state.pool = status;
    state.machines = [harness.member('box-1')];
  };

  // The live-hub case: a registry row, no pool file — "in a pool" is status.hasPool, never the
  // row count. The pool note moved off the self card (the FLEET BAR says it now), and the same change moved
  // "Leave pool" out of the page HEADER into the Fleet settings section, which renders it only for a
  // pool — so neither surface offers it here.
  setPool({ hasPool: false, members: [{ instanceId: 'box-1', kind: 'legacy' }] });
  let header = client.context.machinesPageHeaderHtml();
  assert.equal(header.includes('Leave pool'), false, 'a hub with rows but no pool must not offer Leave');
  assert.equal(client.context.fleetSettingsSectionHtml().includes('Leave pool'), false,
    'nor does the Fleet settings section offer Leave without a pool');
  assert.ok(header.includes('mpc-fleet-bar'), 'the fleet bar rides above the cards');
  const noPoolBar = client.context.machinesPageFleetBar();
  assert.match(noPoolBar, /not a pool yet/, 'a hub with rows but no pool file says so in the fleet bar');
  assert.doesNotMatch(noPoolBar, /Pooled/, 'and never claims a pool');
  // The note is no longer the self card's, and neither is the member list.
  const aloneSelf = client.context.machinesSelfCardHtml();
  assert.equal(aloneSelf.includes('Not in a pool yet'), false, 'the self card no longer carries the pool note');
  assert.equal(aloneSelf.includes('data-member-id='), false, 'nor lists pool members');

  setPool({ hasPool: true, members: [{ instanceId: 'box-1', name: 'Box 1', kind: 'pool', credential: 'pool', route: { kind: 'direct' }, trustHere: 'always', problems: [] }] });
  header = client.context.machinesPageHeaderHtml();
  assert.equal(header.includes('Leave pool'), false, 'Leave pool left the page header');
  assert.ok(client.context.fleetSettingsSectionHtml().includes('Leave pool'),
    'a real pool offers Leave — in the Fleet settings section');
  const pooledBar = client.context.machinesPageFleetBar();
  assert.match(pooledBar, /No coordinator chosen yet/, "a pool with no coordinator says so in plain words");
  assert.doesNotMatch(pooledBar, /not a pool yet/);
  // Each pool member is its OWN card now: box-1 renders through the page's member card.
  const memberCard = client.context.machineCardHtml(harness.member('box-1'), null);
  assert.ok(memberCard.includes('data-machine-id="box-1"'), 'box-1 has its own member card');
  assert.equal(client.context.machinesSelfCardHtml().includes('data-member-id="box-1"'), false,
    'the member list no longer rides under the self card');
  client.context.machinePoolSetStatus('d', null); // no state leaks into the next case

  // PHONE = DESKTOP PARITY: same two presenters, same words, run from public/m/machines.js itself.
  const phone = loadPhoneModule();
  phone.surface.state.machines = [harness.member('box-1')];
  // The phone mirrors the desktop — the fleet bar carries the pool note, Leave pool lives in
  // Fleet settings (never the header), and members are their own cards, not a list on This Mac.
  const setPhonePool = (status) => { phone.context.machinePoolSetStatus('m', status); phone.surface.state.pool = status; };
  setPhonePool({ hasPool: false, members: [{ instanceId: 'box-1', kind: 'legacy' }] });
  assert.equal(phone.context.machinePoolNoteText('m'), 'Not in a pool yet');
  assert.equal(phone.surface.headerHtml().includes('Leave pool'), false);
  assert.equal(phone.context.fleetSettingsSectionHtml().includes('Leave pool'), false);
  assert.equal(phone.surface.selfCardHtml().includes('Not in a pool yet'), false, 'the phone self card drops the note too');

  setPhonePool({ hasPool: true, members: [{ instanceId: 'box-1', name: 'Box 1', kind: 'pool', credential: 'pool', route: { kind: 'direct' }, trustHere: 'always', problems: [] }] });
  assert.equal(phone.context.machinePoolNoteText('m'), 'In a pool with 1 other machine');
  assert.equal(phone.surface.headerHtml().includes('Leave pool'), false, 'Leave pool left the phone header too');
  assert.ok(phone.context.fleetSettingsSectionHtml().includes('Leave pool'), 'the phone offers Leave in Fleet settings');
  assert.equal(phone.surface.selfCardHtml().includes('data-member-id="box-1"'), false, 'nor lists pool members');
  assert.ok(phone.surface.machineCardHtml(harness.member('box-1'), null).includes('data-machine-id="box-1"'), 'box-1 has its own phone card');
});

/**
 * public/m/machines.js in the vm realm tests/phone-machines.test moves it into: the shared presenters
 * first (page order), then the module, then one surface built through its own injected deps.
 */
function loadPhoneModule() {
  const context = { console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite, URL };
  vm.createContext(context);
  // public/m/index.html order: the phone card IS the shared view model's card.
  // The pending trio rides machine-access-shared.js and the coordinator surface
  // rides fleet-settings-view.js — the pinned phone shell carries no separate scripts for either.
  for (const name of ['machine-pool-hub-bridge.js', 'machine-pool-shared.js', 'machines-view-model.js', 'machines-card-html.js', 'fleet-settings-view.js', 'machine-access-shared.js', 'machine-hub-presenter.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'js', name), 'utf8'), context, { filename: 'js/' + name });
  }
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'm', 'machines.js'), 'utf8'), context, { filename: 'm/machines.js' });
  assert.ok(context.CtmPhoneMachines && typeof context.CtmPhoneMachines.create === 'function', 'the phone module publishes itself');
  const surface = context.CtmPhoneMachines.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => 1_761_000_000_000,
    api: () => Promise.reject(new Error('no transport in this spec')),
    toast: () => {},
  });
  return { api: context.CtmPhoneMachines, surface, context };
}

// ── the handler half ───────────────────────────────────────────────────────────────────
/** Call the route's handler directly with a principal this file controls. Returns the reply. */
function callStatus(req) {
  const sent = [];
  machinePoolApi.configure({
    pool: { hasPool: () => false, isMember: () => false, members: () => [], leave: async () => {} },
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  return Promise.resolve(machinePoolApi.handlePoolStatus(req, {})).then(() => sent[0]);
}

test('a peer principal is refused 403 owner_only; an owner principal is not', async () => {
  const peer = await callStatus({ ctmAuth: { scopes: new Set(['sync', 'peer-control']) }, headers: {} });
  assert.equal(peer.status, 403);
  assert.equal(peer.payload.code, 'owner_only');
  assert.equal(peer.payload.ok, false);

  // The peer-control scope is the whole test: the pool/env bearer holds it, and this route's row
  // declares `peerControl: true` so the bearer REACHES the handler instead of being stopped by the
  // wall with `insufficient_scope`. Everything else is an owner.
  for (const scopes of [new Set(['read', 'admin']), new Set(['read']), undefined]) {
    const owner = await callStatus({ ctmAuth: scopes ? { scopes } : null, headers: {} });
    assert.equal(owner.status, 200, `scopes ${scopes ? [...scopes].join(',') : '(none)'} is an owner principal`);
    assert.equal(owner.payload.ok, true);
  }
});

test('the flag is ON in source, and OFF 404s the route with pool_easy_disabled', async () => {
  const { poolEasyEnabled } = require('../lib/pool-easy-flag');
  const before = process.env.CTM_POOL_EASY;
  try {
    delete process.env.CTM_POOL_EASY;
    assert.equal(before, undefined, 'this spec owns the flag: nothing ambient set it');
    assert.equal(poolEasyEnabled(), true, 'default ON in source');

    process.env.CTM_POOL_EASY = '0';
    assert.equal(poolEasyEnabled(), false);
    const off = await callStatus({ ctmAuth: { scopes: new Set(['read', 'admin']) }, headers: {} });
    assert.equal(off.status, 404);
    assert.equal(off.payload.code, 'pool_easy_disabled');
    // …and a peer gets the same 404, not the 403: with the route gone there is nothing to refuse.
    const peer = await callStatus({ ctmAuth: { scopes: new Set(['sync', 'peer-control']) }, headers: {} });
    assert.equal(peer.status, 404);
  } finally {
    if (before === undefined) delete process.env.CTM_POOL_EASY;
    else process.env.CTM_POOL_EASY = before;
  }
});

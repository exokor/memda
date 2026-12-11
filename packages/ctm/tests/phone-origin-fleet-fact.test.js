'use strict';

// @test-inputs: ../lib/phone-origin-follow.js ../lib/api/machines.js ../lib/api/machines/parts/01-self-hub.js ../lib/instance-manifest.js ../lib/machine-manifest-blocks.js ../lib/machine-manifest-cache.js ../server/parts/47-refresh-session.js ../public/js/machine-access-shared.js ../public/js/machine-phone-origin.js ../public/js/machine-pool-shared.js ../public/js/machines-card-html.js

// The phone-origin verdict as a FLEET FACT.
//
// Two halves, unit-tested here:
//   1. the ONE server builder — `lib/phone-origin-follow.js#phoneOriginFact(status, now, machineId)`,
//      wired into the Machines payload by `lib/api/machines/parts/01-self-hub.js#_phoneOriginFact()`;
//   2. the ONE client renderer — `public/js/machine-access-shared.js#renderPhoneOriginLine(fact, now,
//      opts)`, which the coordinator card reads on EVERY machine (its own card via `selfHub.phoneOrigin`,
//      another hub's card via that row's `hub.phoneOrigin`, the fact the coordinator published in its
//      manifest `hub` block).
//
// Everything is pure and injected: the clock is an argument (`now`), never a real timer. The card-level
// parity cases live in tests/machines-phone-parity.test.js; this file pins the fact's shape and the
// renderer's words, including the staleness line.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const follow = require('../lib/phone-origin-follow');
// The split entry installs the machines cluster's shared state; the part carries the payload builder
// (the same load order tests/replication-stall-status.test.js uses).
require('../lib/api/machines');
const machinesPart = require('../lib/api/machines/parts/01-self-hub');
const access = require('../public/js/machine-access-shared.js');
// The publisher's block builder, the hub's block reader, and the server manifest seam
// that injects the fact into the published role.
const manifest = require('../lib/instance-manifest');
const blocks = require('../lib/machine-manifest-blocks');
// The hub's LAST hop: the probe sweep's process-local cache, which is what the Machines API actually
// reads a remote row's `hub` block out of (`lib/machine-registry/parts/01-probe-agent.js`).
const manifestCache = require('../lib/machine-manifest-cache');
const refreshSession = require('../server/parts/47-refresh-session');
const S = require('./helpers/machines-page-harness');

const AT = Date.parse('2026-11-22T12:00:00.000Z');
const MIN = 60 * 1000;
const HOST = 'box-b.relay.example.test';

/* ------------------------------------------------------------------------------------------------
 * 1. the server builder
 * ---------------------------------------------------------------------------------------------- */

test('phoneOriginFact: no verdict in ⇒ null out — a missing fact is never a guessed state', () => {
  assert.equal(follow.phoneOriginFact(null, AT, 'm-1'), null, 'null status');
  assert.equal(follow.phoneOriginFact(undefined, AT, 'm-1'), null, 'undefined status');
  assert.equal(follow.phoneOriginFact('held', AT, 'm-1'), null, 'a bare string is not a status');
  assert.equal(follow.phoneOriginFact({}, AT, 'm-1'), null, 'no state');
  assert.equal(follow.phoneOriginFact({ state: '   ' }, AT, 'm-1'), null, 'a blank state is no state');
});

test('phoneOriginFact: the fact shape', () => {
  const status = {
    state: 'held', slug: 'mac', hostname: HOST, epoch: 3, reason: null,
    at: AT, checkedAt: new Date(AT).toISOString(), since: AT - MIN, machineId: 'ignored',
  };
  assert.deepEqual(follow.phoneOriginFact(status, AT, 'ctm-box-a'), {
    state: 'held',
    slug: 'mac',
    hostname: HOST,
    epoch: 3,
    reason: null,
    checkedAt: '2026-11-22T12:00:00.000Z',
    machineId: 'ctm-box-a',
    // The standby-serving boolean is ALWAYS present, false unless the box
    // is serving the phone name as the pool standby. No `at`/`since` leak.
    servingStandby: false,
  }, 'exactly the eight fields, no `at`/`since` leak');
});

test('phoneOriginFact: checkedAt falls back to the tick’s own `at`, then to nowMs', () => {
  assert.equal(follow.phoneOriginFact({ state: 'held', at: AT }, AT + 5 * MIN, 'm-1').checkedAt,
    new Date(AT).toISOString(), 'the tick stamp wins over the caller’s clock');
  assert.equal(follow.phoneOriginFact({ state: 'held' }, AT, 'm-1').checkedAt,
    new Date(AT).toISOString(), 'no stamp at all ⇒ the read clock');
  assert.equal(follow.phoneOriginFact({ state: 'held' }, null, 'm-1').checkedAt, null,
    'no stamp and no clock ⇒ null, never "now"');
  assert.equal(follow.phoneOriginFact({ state: 'held', checkedAt: 'not-a-date' }, AT, 'm-1').checkedAt,
    new Date(AT).toISOString(), 'an unparsable stamp falls back');
});

test('phoneOriginFact: every string is bounded and every non-string is coerced or dropped', () => {
  const long = follow.phoneOriginFact({
    state: 'x'.repeat(80), slug: 's'.repeat(120), hostname: 'h'.repeat(400),
    epoch: -4, reason: 'r'.repeat(120),
  }, AT, 42);
  assert.equal(long.state.length, 40);
  assert.equal(long.slug.length, 64);
  assert.equal(long.hostname.length, 255);
  assert.equal(long.reason.length, 64);
  assert.equal(long.epoch, null, 'a negative epoch is not an epoch');
  assert.equal(long.machineId, '42', 'a numeric machine id is stringified');

  const bare = follow.phoneOriginFact({ state: 'held' }, AT, undefined);
  assert.deepEqual(bare, { state: 'held', slug: null, hostname: null, epoch: null, reason: null, checkedAt: new Date(AT).toISOString(), machineId: '', servingStandby: false },
    'unset optionals are null/empty, not undefined');
});

test('phoneOriginFact: servingStandby stays a boolean — the four standby states travel in `state`', () => {
  for (const state of ['standby_off', 'standby_waiting', 'standby_held', 'standby_serving']) {
    const fact = follow.phoneOriginFact({ state, slug: 'mac', hostname: HOST, servingStandby: state === 'standby_serving' }, AT, 'm-1');
    assert.equal(fact.state, state, 'the standby state survives in `state`');
    assert.equal(fact.servingStandby, state === 'standby_serving', 'servingStandby mirrors only standby_serving: ' + state);
  }
  // Anything that is not exactly `true` reads false — never a truthy string echoed through.
  assert.equal(follow.phoneOriginFact({ state: 'standby_held', servingStandby: 'yes' }, AT, 'm-1').servingStandby, false);
});

test('the Machines payload carries the same fact, and nothing when no follow is wired', () => {
  try {
    assert.equal(machinesPart._phoneOriginFact(), null, 'no active follow ⇒ no fact (pre-boot read)');
    follow.setActiveFollow({ status: () => ({ state: 'blocked', reason: 'relay_not_enrolled', slug: 'mac', hostname: HOST, at: AT }) });
    const fact = machinesPart._phoneOriginFact();
    assert.equal(fact.state, 'blocked');
    assert.equal(fact.reason, 'relay_not_enrolled');
    assert.equal(fact.hostname, HOST);
    assert.equal(fact.checkedAt, new Date(AT).toISOString());
    assert.equal(fact.machineId, machinesPart._instanceId(), 'this machine’s own id, from the payload’s own read');
  } finally {
    follow.setActiveFollow(null);
  }
});

/* ------------------------------------------------------------------------------------------------
 * 2. the client renderer
 * ---------------------------------------------------------------------------------------------- */

/** The fact the coordinator publishes when it holds the phone URL. */
const heldFact = (over = {}) => ({ state: 'held', slug: 'mac', hostname: HOST, epoch: 2, reason: null, checkedAt: new Date(AT).toISOString(), machineId: 'ctm-box-a', ...over });

test('a held fact names the host and the arrow points at the coordinator', () => {
  assert.equal(access.renderPhoneOriginLine(heldFact(), AT, {}), 'Phone URL box-b.relay.example.test → the coordinator',
    'no name given ⇒ "the coordinator"');
  assert.equal(access.renderPhoneOriginLine(heldFact(), AT, { name: 'Box A' }), 'Phone URL box-b.relay.example.test → Box A');
  assert.equal(access.renderPhoneOriginLine(heldFact(), AT, { self: true }), 'Phone URL box-b.relay.example.test → this machine',
    'the coordinator’s own card says "this machine"');
  assert.equal(access.renderPhoneOriginLine(heldFact({ hostname: null }), AT, { name: 'Box A' }), 'Phone URL mac → Box A',
    'no hostname ⇒ the slug stands in');
  assert.equal(access.renderPhoneOriginLine(heldFact({ hostname: null, slug: null }), AT, { name: 'Box A' }), 'Phone URL the phone URL → Box A',
    'neither ⇒ a plain-words placeholder, never "undefined"');
});

test('a blocked fact says the reason in plain words, never a raw code', () => {
  const blocked = (reason) => access.renderPhoneOriginLine({ state: 'blocked', reason, checkedAt: new Date(AT).toISOString() }, AT, { name: 'Box A' });
  assert.equal(blocked('relay_not_enrolled'), 'Phone URL is not on the coordinator: not enrolled in the relay');
  assert.equal(blocked('certificate_pending'), 'Phone URL is not on the coordinator: the certificate is still being issued');
  assert.equal(blocked('standby_certificate_failed'),
    'Phone URL is not on the coordinator: this machine could not get a certificate for the phone name');
  assert.equal(blocked('flag_off'), 'Phone URL is not on the coordinator: the follow is switched off on the coordinator');
  assert.equal(blocked('some_new_code'), 'Phone URL is not on the coordinator: some new code',
    'an unmapped code is de-underscored, never shown raw');
  assert.equal(blocked(null), 'Phone URL is not on the coordinator: the reason is unknown');
  // The whole reason table is plain words: no code survives verbatim.
  for (const code of Object.keys(access.MACHINE_PHONE_ORIGIN_REASONS)) {
    assert.doesNotMatch(access.phoneOriginReasonText(code), /_/, 'a mapped reason is de-underscored: ' + code);
  }
});

test('a claim in flight, and this card’s own non-coordinator verdict', () => {
  assert.equal(access.renderPhoneOriginLine({ state: 'claiming' }, AT, { name: 'Box A' }), 'Phone URL: moving to Box A…');
  assert.equal(access.renderPhoneOriginLine({ state: 'claiming' }, AT, { self: true }), 'Phone URL: moving here…');
  assert.equal(access.renderPhoneOriginLine({ state: 'claimed' }, AT, { name: 'Box A' }), 'Phone URL: moving to Box A…');
  assert.equal(access.renderPhoneOriginLine({ state: 'not_coordinator' }, AT, { required: true }), '',
    'this machine is not the coordinator — its card says nothing about the phone URL');
  assert.equal(access.renderPhoneOriginLine({ state: 'unknown_state' }, AT, { required: true }), '');
});

test('the four standby states render their own words (additive)', () => {
  const fact = (over) => ({ state: 'standby_held', slug: 'mac', hostname: HOST, epoch: 2, reason: null, checkedAt: new Date(AT).toISOString(), machineId: 'ctm-standby', ...over });
  // The box that IS the standby says who it is standing in for, from the caller's own name.
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_serving', servingStandby: true }), AT, { name: 'Box A' }),
    'Serving the phone URL box-b.relay.example.test while Box A is away');
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_serving', servingStandby: true }), AT, {}),
    'Serving the phone URL box-b.relay.example.test while the coordinator is away', 'no name given ⇒ "the coordinator"');
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_held' }), AT, { name: 'Box A' }),
    'Standing by for the phone URL box-b.relay.example.test');
  // The standby is waiting for the ENGINE to write the certificate pair inside a window.
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_claiming', reason: 'certificate_pending' }), AT, {}),
    'Getting the certificate for the phone URL box-b.relay.example.test');
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_claiming', hostname: null }), AT, {}),
    'Getting the certificate for the phone URL mac');
  // The two idle states name their reason in plain words, never a raw code.
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_off', reason: 'standby_not_enabled' }), AT, {}),
    'Phone URL standby is not serving: standby takeover is switched off on this machine');
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_waiting', reason: 'standby_epoch_mismatch' }), AT, {}),
    'Phone URL standby is not serving: the phone name is held at a different revision');
  // With no reason on the fact, the STATE is the fallback — still plain words, never a raw code.
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_off', reason: null }), AT, {}),
    'Phone URL standby is not serving: standby takeover is switched off on this machine');
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'standby_waiting', reason: 'some_new_code' }), AT, {}),
    'Phone URL standby is not serving: some new code', 'an unmapped standby reason is de-underscored');
  // A non-coordinator card still says nothing about the phone URL, standby state or not.
  assert.equal(access.renderPhoneOriginLine(fact({ state: 'not_coordinator' }), AT, { required: true }), '');
  // A stale standby fact still reads the not-running line — staleness precedes the state table.
  assert.match(access.renderPhoneOriginLine(fact({ state: 'standby_serving', checkedAt: new Date(AT - 4 * MIN).toISOString() }), AT, {}),
    /^Phone URL follow check not running \(last checked 4m ago\)$/);
});

test('a stale tick (and a missing fact on the coordinator) says the check is not running', () => {
  assert.equal(access.MACHINE_PHONE_ORIGIN_STALE_MS, 3 * MIN, 'the threshold is ONE named constant, three minutes');
  const stale = heldFact({ checkedAt: new Date(AT - 4 * MIN).toISOString() });
  assert.equal(access.renderPhoneOriginLine(stale, AT, { name: 'Box A' }),
    'Phone URL follow check not running (last checked 4m ago)');
  assert.equal(access.phoneOriginAttribute(stale, AT), 'stale', 'the data hook carries the reason for styling');

  // The boundary is strict: at exactly the threshold the fact is still current, one ms past it is not.
  const edge = heldFact({ checkedAt: new Date(AT - access.MACHINE_PHONE_ORIGIN_STALE_MS).toISOString() });
  assert.equal(access.renderPhoneOriginLine(edge, AT, {}), 'Phone URL box-b.relay.example.test → the coordinator', 'at 3m exactly: still current');
  const past = heldFact({ checkedAt: new Date(AT - access.MACHINE_PHONE_ORIGIN_STALE_MS - 1).toISOString() });
  assert.match(access.renderPhoneOriginLine(past, AT, {}), /^Phone URL follow check not running \(last checked 3m ago\)$/);

  // A missing fact is news only on the card that IS the coordinator (`required`).
  assert.equal(access.renderPhoneOriginLine(null, AT, {}), '', 'a non-coordinator card says nothing');
  assert.equal(access.renderPhoneOriginLine(null, AT, { required: true }), 'Phone URL follow check not running');
  assert.equal(access.renderPhoneOriginLine(undefined, AT, { self: true, required: true }), 'Phone URL follow check not running');
  // Staleness needs a clock: without one the age is unknowable, so the fact renders as itself.
  assert.equal(access.renderPhoneOriginLine(stale, null, {}), 'Phone URL box-b.relay.example.test → the coordinator');
});

test('the card line wrapper escapes its text and tags the state for styling', () => {
  const html = access.machinePhoneOriginLineHtml(heldFact({ hostname: '<img src=x>' }), { now: AT, name: 'Box A', scope: 'phone' });
  assert.equal(html, '<div class="mp-note mp-remote-access" data-phone-origin="held">Phone URL &lt;img src=x&gt; → Box A</div>',
    'escaped, phone-scoped classes, and the state in the data hook');
  assert.equal(access.machinePhoneOriginLineHtml(heldFact({ checkedAt: new Date(AT - 5 * MIN).toISOString() }), { now: AT }), '<div class="mpc-note mpc-remote-access" data-phone-origin="stale">Phone URL follow check not running (last checked 5m ago)</div>',
    'desktop classes by default; the stale line is tagged stale');
  assert.equal(access.machinePhoneOriginLineHtml(null, { required: true, now: AT }), '<div class="mpc-note mpc-remote-access" data-phone-origin="missing">Phone URL follow check not running</div>');
  assert.equal(access.machinePhoneOriginLineHtml(null, { now: AT }), '', 'nothing to say ⇒ no node at all');
});

/* ------------------------------------------------------------------------------------------------
 * 3. the card, on the coordinator and on a hub that is not the coordinator
 * ---------------------------------------------------------------------------------------------- */

const SELF_ID = 'self-1';

// The phone-origin fact moved to public/js/machine-phone-origin.js, which both pages load
// immediately after js/machine-access-shared.js. tests/helpers/machines-page-harness.js runs a fixed
// source list that predates the split (that shared helper is outside this split's file list), so every
// desktop realm this file builds is completed here, in the page's own order — nothing else changes.
const PHONE_ORIGIN_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machine-phone-origin.js'), 'utf8');
function loadMachinesPage(opts) {
  const client = S.loadMachinesPage(opts);
  vm.runInContext(PHONE_ORIGIN_SOURCE, client.context, { filename: 'machine-phone-origin.js' });
  return client;
}

/** Render the desktop page over ONE fixture and hand back its HTML. */
function renderPage(machines, selfHub) {
  const client = loadMachinesPage({ now: () => AT });
  Object.assign(client.context._machinesPageState, {
    loaded: true, loading: false, error: '',
    machines, pool: null, selfHub,
    selfInstanceId: SELF_ID, selfSettings: { displayName: 'This Mac' }, self: null,
    histories: {}, accessPending: [], hubNetworkSuspect: false,
  });
  client.context.renderMachinesPage();
  return String(client.dom.panel.innerHTML);
}

const CARD_RE = /<article class="[^"]*" data-machine-id="([^"]*)"[^>]*>([\s\S]*?)<\/article>/g;
function cardOf(html, id) {
  CARD_RE.lastIndex = 0;
  let m;
  while ((m = CARD_RE.exec(html))) if (m[1] === id) return m[2];
  return '';
}
function phoneRowOf(html, id) {
  const m = /data-access-row="phone"><dt>Phone URL<\/dt><dd>([^<]*)<\/dd>/.exec(cardOf(html, id));
  return m ? m[1] : '';
}

/** The coordinator is hub-1; this machine (self-1) is not it. */
function selfHubWith(populationOver = {}) {
  return {
    instanceId: SELF_ID,
    displayName: 'This Mac',
    hub: { enabled: true, state: 'hub' },
    population: {
      configured: true, revision: 4, poolId: 'pool-1',
      assignment: { poolId: 'pool-1', authorityId: 'hub-1', revision: 2, coordinatorIds: ['hub-1'], ...populationOver },
    },
    traffic: null, bulk: null,
  };
}

test('a hub that is NOT the coordinator renders the coordinator’s line from its own row', () => {
  // The coordinator published the fact in its manifest `hub` block; the hub's probe sweep surfaced it
  // as `row.hub.phoneOrigin`. This machine's own `selfHub.phoneOrigin` is absent (or not_coordinator),
  // and must NOT be the source.
  const coordinatorRow = S.member('hub-1', { displayName: 'Box A', hub: { enabled: true, state: 'hub', phoneOrigin: heldFact() } });
  const html = renderPage([coordinatorRow], selfHubWith());
  assert.equal(phoneRowOf(html, 'hub-1'), 'box-b.relay.example.test → Box A', 'the hub names the coordinator, from the fleet fact');
  assert.equal(phoneRowOf(html, SELF_ID), '', 'this machine’s own card carries no phone row — it is not the coordinator');
});

test('the plain-words reason reaches a hub’s card too', () => {
  const coordinatorRow = S.member('hub-1', {
    displayName: 'Box A',
    hub: { enabled: true, state: 'hub', phoneOrigin: { state: 'blocked', reason: 'relay_not_enrolled', hostname: null, slug: 'mac', checkedAt: new Date(AT).toISOString() } },
  });
  assert.equal(phoneRowOf(renderPage([coordinatorRow], selfHubWith()), 'hub-1'),
    'Is not on the coordinator: not enrolled in the relay', 'the row’s <dt> reads "Phone URL", so the prefix is stripped');
});

test('a stale published fact is "not running" on the hub, and the coordinator’s own card reads its local verdict', () => {
  const staleRow = S.member('hub-1', {
    displayName: 'Box A',
    hub: { enabled: true, state: 'hub', phoneOrigin: heldFact({ checkedAt: new Date(AT - 7 * MIN).toISOString() }) },
  });
  assert.equal(phoneRowOf(renderPage([staleRow], selfHubWith()), 'hub-1'),
    'Follow check not running (last checked 7m ago)', 'a hub never shows a stale fact as held');
  // No published fact at all, on the card that IS the coordinator: news, in the same words.
  const noFactRow = S.member('hub-1', { displayName: 'Box A', hub: { enabled: true, state: 'hub' } });
  assert.equal(phoneRowOf(renderPage([noFactRow], selfHubWith()), 'hub-1'), 'Follow check not running');

  // A page whose coordinator IS this machine reads the LOCAL follow verdict (`selfHub.phoneOrigin`) —
  // the same renderer and the same words, so the local and fleet paths cannot drift.
  const local = renderPage(
    [S.member('hub-1', { displayName: 'Hub One', hub: { enabled: true, state: 'hub' } })],
    { ...selfHubWith({ coordinatorIds: [SELF_ID] }), phoneOrigin: heldFact() },
  );
  assert.equal(phoneRowOf(local, SELF_ID), 'box-b.relay.example.test → this machine', 'the local verdict, on this machine’s own card');
  assert.equal(phoneRowOf(local, 'hub-1'), '', 'and no phone row on a machine that is not the coordinator');
});

/* ------------------------------------------------------------------------------------------------
 * 4. the transport: the manifest's `hub` block (publisher → wire → hub reader)
 * ---------------------------------------------------------------------------------------------- */

/** The fact the follow publishes while it holds the phone URL, through the REAL producer. */
const producedHeld = () => follow.phoneOriginFact(
  { state: 'held', slug: 'mac', hostname: HOST, epoch: 2, at: AT, checkedAt: new Date(AT).toISOString() }, AT, 'ctm-box-a');

/** One manifest body, built by the real builder, then round-tripped through JSON like a peer read. */
function manifestBody(hubRole) {
  return manifest.buildInstanceManifest({ env: {}, hostname: 'box-a.example', port: 3456, hubRole });
}
const wire = (body) => JSON.parse(JSON.stringify(body));

test('the hub block ALWAYS exists — a machine with no hub role still publishes its fact', () => {
  // The verification this suite pins: `normalizeHubRoleBlock` never returns null, so the phone
  // origin verdict always has a carrier — a coordinator whose hub role is unconfigured or disabled
  // still publishes it. (The alternative — a null block — would silently strand the fact.)
  for (const role of [undefined, null, {}, { enabled: false, state: 'unconfigured' }, { enabled: false, state: 'box' }]) {
    const block = manifest.normalizeHubRoleBlock(role);
    assert.ok(block && typeof block === 'object' && !Array.isArray(block),
      'never null, for role ' + JSON.stringify(role));
    assert.equal(typeof block.state, 'string', 'always a state');
  }
  assert.equal(manifest.normalizeHubRoleBlock(undefined).enabled, false, 'no role ⇒ not enabled');
  assert.equal(manifest.normalizeHubRoleBlock(undefined).state, 'unconfigured');
  const fact = producedHeld();
  assert.deepEqual(manifest.normalizeHubRoleBlock({ enabled: false, state: 'unconfigured', phoneOrigin: fact }).phoneOrigin, fact,
    'a DISABLED hub role still carries the fact');
  assert.deepEqual(manifestBody({ enabled: false, state: 'unconfigured', phoneOrigin: fact }).hub.phoneOrigin, fact,
    'and it reaches the built manifest body');
});

test('the manifest round trip: the publisher’s fact and a hub’s read of it are identical', () => {
  const fact = producedHeld();
  const body = manifestBody({ enabled: true, revision: 3, state: 'box', coordinatorIds: ['ctm-box-a'], phoneOrigin: fact });
  assert.deepEqual(body.hub.phoneOrigin, fact, 'published unchanged (the producer already bounded it)');
  const read = blocks.manifestHubBlock(wire(body));
  assert.deepEqual(read.phoneOrigin, fact, 'read back byte-identical off the JSON wire');
  // The reader is also fed the whole probe body shape, not just the manifest.
  assert.deepEqual(blocks.manifestHubBlock(wire({ manifest: body })).phoneOrigin, fact);
});

test('an oversized or garbage phoneOrigin is bounded or dropped — never rendered as a guess', () => {
  const bounded = blocks.normalizePhoneOriginFact({
    state: 'x'.repeat(80), slug: 's'.repeat(120), hostname: 'h'.repeat(400), machineId: 'm'.repeat(400),
    reason: 'r'.repeat(120), epoch: -1, checkedAt: new Date(AT).toISOString(),
  });
  assert.equal(bounded.state.length, 40, 'state bounded');
  assert.equal(bounded.slug.length, 64, 'slug bounded');
  assert.equal(bounded.hostname.length, 255, 'hostname bounded');
  assert.equal(bounded.machineId.length, 160, 'machineId bounded');
  assert.equal(bounded.reason, null, 'a 120-char reason is not a reason token');
  assert.equal(bounded.epoch, null, 'a negative epoch is not an epoch');
  // servingStandby is a BOOLEAN and nothing else — absent/non-true reads false, true survives.
  assert.equal(bounded.servingStandby, false, 'an absent servingStandby reads false');
  assert.equal(blocks.normalizePhoneOriginFact({ state: 'standby_serving', servingStandby: true }).servingStandby, true);
  assert.equal(blocks.normalizePhoneOriginFact({ state: 'standby_held', servingStandby: 1 }).servingStandby, false,
    'a truthy non-boolean is not true');

  for (const bad of [null, undefined, 'held', 42, [], {}, { state: '   ' }, { state: 42 }]) {
    assert.equal(blocks.normalizePhoneOriginFact(bad), null, 'no readable verdict: ' + JSON.stringify(bad));
  }
  assert.equal(blocks.normalizePhoneOriginFact({ state: 'held', checkedAt: 'not-a-date' }), null,
    'an unreadable stamp drops the WHOLE fact — no reader could age it');
  assert.equal(blocks.normalizePhoneOriginFact({ state: 'blocked', reason: '../etc/passwd' }).reason, null,
    'a reason that is not a token is refused, never rendered');
  assert.equal(blocks.normalizePhoneOriginFact({ state: 'blocked', reason: 'relay-timeout_2' }).reason, 'relay-timeout_2',
    'a real code survives');

  // DROPPED means the key is ABSENT, never `null`: the block keeps its previous (legacy) exact shape.
  const block = manifest.normalizeHubRoleBlock({ state: 'box', phoneOrigin: { state: 'held', checkedAt: 'garbage' } });
  assert.equal(Object.prototype.hasOwnProperty.call(block, 'phoneOrigin'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(manifest.normalizeHubRoleBlock({ state: 'box' }), 'phoneOrigin'), false,
    'a caller that supplies no fact publishes no key');
  assert.equal(Object.prototype.hasOwnProperty.call(
    blocks.manifestHubBlock(wire(manifestBody({ state: 'box' }))), 'phoneOrigin'), false,
    'and a legacy peer reads back with no key either');
});

test('the manifest seam injects the follow’s verdict into the published hub role', () => {
  try {
    assert.equal(Object.prototype.hasOwnProperty.call(refreshSession._hubRoleForManifest(), 'phoneOrigin'), false,
      'no follow wired ⇒ no key at all (the legacy manifest shape)');
    follow.setActiveFollow({ status: () => ({ state: 'held', slug: 'mac', hostname: HOST, epoch: 2, at: AT, checkedAt: new Date(AT).toISOString() }) });
    const role = refreshSession._hubRoleForManifest();
    assert.equal(role.phoneOrigin.state, 'held');
    assert.equal(role.phoneOrigin.hostname, HOST);
    assert.equal(role.phoneOrigin.checkedAt, new Date(AT).toISOString());
    // The pure publisher and the hub's reader accept exactly what the seam produced.
    const read = blocks.manifestHubBlock(wire(manifestBody(role)));
    assert.equal(read.phoneOrigin.state, 'held');
    assert.equal(read.phoneOrigin.hostname, HOST);
    assert.equal(read.phoneOrigin.machineId, role.phoneOrigin.machineId);
    assert.equal(refreshSession._phoneOriginFact().state, 'held', 'the seam’s own builder');
  } finally {
    follow.setActiveFollow(null);
  }
});

/* ------------------------------------------------------------------------------------------------
 * 5. the whole path: the publisher’s bytes → a hub’s card
 * ---------------------------------------------------------------------------------------------- */

test('a REMOTE row on a hub renders the held line from the manifest-narrowed fact', () => {
  const fact = producedHeld();
  const published = blocks.manifestHubBlock(wire(manifestBody({
    enabled: true, revision: 3, state: 'box', coordinatorIds: ['ctm-box-a'], phoneOrigin: fact,
  }))).phoneOrigin;
  // The hub's probe sweep caches this as the coordinator row's `hub` block; the card renders it.
  const row = S.member('hub-1', { displayName: 'Box A', hub: { enabled: true, state: 'box', phoneOrigin: published } });
  assert.equal(phoneRowOf(renderPage([row], selfHubWith()), 'hub-1'), 'box-b.relay.example.test → Box A',
    'the hub shows the coordinator’s phone name, from the fact that travelled in its manifest');
});

test('the blocked words and the stale line also survive the transport', () => {
  const rowFor = (status) => S.member('hub-1', {
    displayName: 'Box A',
    hub: {
      enabled: true, state: 'box',
      phoneOrigin: blocks.manifestHubBlock(wire(manifestBody({
        enabled: true, revision: 3, state: 'box', coordinatorIds: ['ctm-box-a'],
        phoneOrigin: follow.phoneOriginFact(status, AT, 'ctm-box-a'),
      }))).phoneOrigin,
    },
  });
  assert.equal(phoneRowOf(renderPage([rowFor({ state: 'blocked', reason: 'relay_not_enrolled', at: AT })], selfHubWith()), 'hub-1'),
    'Is not on the coordinator: not enrolled in the relay');
  assert.equal(phoneRowOf(renderPage([rowFor({ state: 'held', hostname: HOST, at: AT - 7 * MIN })], selfHubWith()), 'hub-1'),
    'Follow check not running (last checked 7m ago)', 'a fact published seven minutes ago is stale on the hub');
});

/* ------------------------------------------------------------------------------------------------
 * 6. the LAST hop: the hub's manifest cache (`cacheHub` → `hubFor` → the row the API serves)
 * ---------------------------------------------------------------------------------------------- */

/** The published hub block as the hub's probe sweep reads it off the wire, fact and all. */
function publishedBlock(phoneOrigin) {
  const hubRole = { enabled: true, revision: 3, state: 'box', coordinatorIds: ['ctm-box-a'] };
  if (phoneOrigin !== undefined) hubRole.phoneOrigin = phoneOrigin;
  return blocks.manifestHubBlock(wire(manifestBody(hubRole)));
}

test('the full hop: published block → cacheHub → hubFor carries the fact byte-identically', () => {
  const fact = producedHeld();
  const changes = [];
  const c = manifestCache.createMachineManifestCache({ onChanged: () => changes.push(1), now: () => AT });
  // The published bytes, narrowed by the hub's own reader — exactly what the probe sweep caches.
  const published = publishedBlock(fact);
  assert.deepEqual(published.phoneOrigin, fact, 'precondition: the wire block carries the fact');
  c.cacheHub('ctm-box-a', published, AT);
  const row = c.hubFor('ctm-box-a'); // no read clock ⇒ the cache's injected `now` (AT)
  assert.deepEqual(row.phoneOrigin, fact, 'hubFor — the block the Machines API serves — carries the fact');
  assert.equal(row.phoneOrigin.hostname, HOST, 'the phone name every hub must see');
  assert.equal(row.checkedAt, AT, 'with the hub-clock probe stamp beside it');
  assert.equal(row.ageMs, 0, 'read at the probe instant');
  assert.equal(changes.length, 1, 'the first read of a role is news');
});

test('a re-probe that moves only a clock is not news, but the newest stamp is stored', () => {
  const fact = producedHeld();
  let calls = 0;
  const c = manifestCache.createMachineManifestCache({ onChanged: () => { calls += 1; }, now: () => AT });
  c.cacheHub('ctm-box-a', publishedBlock(fact), AT);
  assert.equal(calls, 1, 'the first read');

  // (a) the HUB clock moved: the probe ran again, the verdict did not change.
  c.cacheHub('ctm-box-a', publishedBlock(fact), AT + MIN);
  assert.equal(calls, 1, 'a moved probe clock is not a role change');
  assert.equal(c.hubFor('ctm-box-a', AT + MIN).checkedAt, AT + MIN, 'yet the newest probe stamp is stored');

  // (b) the VERDICT's own tick moved: the follow settled again in the same state.
  const later = { ...fact, checkedAt: new Date(AT + 2 * MIN).toISOString() };
  c.cacheHub('ctm-box-a', publishedBlock(later), AT + 2 * MIN);
  assert.equal(calls, 1, 'the verdict’s tick time is a clock too, not news');
  assert.equal(c.hubFor('ctm-box-a', AT + 2 * MIN).phoneOrigin.checkedAt, later.checkedAt,
    'and the newer tick is what the row reports (staleness must be judged on the latest settle)');
});

test('a changed verdict IS news — the fact’s state and the block’s state both notify', () => {
  const fact = producedHeld();
  const seen = [];
  const c = manifestCache.createMachineManifestCache({
    onChanged: () => seen.push(c.hubFor('ctm-box-a').phoneOrigin.state), now: () => AT,
  });
  c.cacheHub('ctm-box-a', publishedBlock(fact), AT);
  c.cacheHub('ctm-box-a', publishedBlock({ ...fact, state: 'blocked', reason: 'relay_not_enrolled' }), AT + MIN);
  c.cacheHub('ctm-box-a', publishedBlock({ ...fact, state: 'claiming', reason: null }), AT + 2 * MIN);
  assert.deepEqual(seen, ['held', 'blocked', 'claiming'], 'every state change is registry news');

  // A change to the BLOCK's own role state is news as well — the whole verdict moved.
  let blockCalls = 0;
  const c2 = manifestCache.createMachineManifestCache({ onChanged: () => { blockCalls += 1; }, now: () => AT });
  c2.cacheHub('ctm-box-a', publishedBlock(fact), AT);
  c2.cacheHub('ctm-box-a', blocks.manifestHubBlock(wire(manifestBody({
    enabled: true, revision: 3, state: 'degraded', coordinatorIds: ['ctm-box-a'], phoneOrigin: fact,
  }))), AT + MIN);
  assert.equal(blockCalls, 2, 'box → degraded is news');
});

test('a block with no readable fact caches phoneOrigin: null — never undefined, never a guess', () => {
  const c = manifestCache.createMachineManifestCache({ now: () => AT });

  // (a) a legacy peer: the key is absent off the wire (`manifestHubBlock` drops it).
  c.cacheHub('ctm-legacy', publishedBlock(undefined), AT);
  const legacy = c.hubFor('ctm-legacy');
  assert.equal(legacy.phoneOrigin, null, 'no published fact ⇒ null');
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'phoneOrigin'), true,
    'PRESENT as null, so a reader can tell "no verdict" from "never cached"');

  // (b) an unreadable fact: the cache normalizes at its OWN boundary too, so a caller that hands it a
  // raw block cannot get a broken object back out.
  c.cacheHub('ctm-bad', {
    configured: true, enabled: true, revision: 1, state: 'box', historyMode: 'existing',
    capabilities: [], coordinatorIds: [], phoneOrigin: { state: 'held', checkedAt: 'garbage' },
  }, AT);
  assert.equal(c.hubFor('ctm-bad').phoneOrigin, null, 'an unreadable stamp is dropped at the cache boundary');

  // (c) what a reader gets is a COPY — mutating it cannot reach back into the cache.
  const fact = producedHeld();
  c.cacheHub('ctm-box-a', publishedBlock(fact), AT);
  const row = c.hubFor('ctm-box-a');
  row.phoneOrigin.hostname = 'mutated.example';
  row.phoneOrigin.state = 'blocked';
  assert.equal(c.hubFor('ctm-box-a').phoneOrigin.hostname, HOST, 'the cached fact is untouched');
  assert.equal(c.hubFor('ctm-box-a').phoneOrigin.state, 'held');
});

test('end to end: the CACHED row renders the coordinator’s phone name on a hub', () => {
  const fact = producedHeld();
  const c = manifestCache.createMachineManifestCache({ now: () => AT });
  c.cacheHub('ctm-box-a', publishedBlock(fact), AT);
  const cached = c.hubFor('ctm-box-a');
  // The probe sweep puts this on the row as `hub`; the card reads `row.hub.phoneOrigin`.
  const row = S.member('hub-1', {
    displayName: 'Box A',
    hub: { enabled: true, state: cached.state, phoneOrigin: cached.phoneOrigin },
  });
  assert.equal(phoneRowOf(renderPage([row], selfHubWith()), 'hub-1'), 'box-b.relay.example.test → Box A',
    'the last hop is closed: published bytes → cache → row → card');

  // And a legacy coordinator (no fact cached anywhere) reads honestly, not as a held line.
  const legacyCache = manifestCache.createMachineManifestCache({ now: () => AT });
  legacyCache.cacheHub('ctm-legacy', publishedBlock(undefined), AT);
  const legacyRow = S.member('hub-1', {
    displayName: 'Box A', hub: { enabled: true, state: 'box', phoneOrigin: legacyCache.hubFor('ctm-legacy').phoneOrigin },
  });
  assert.equal(phoneRowOf(renderPage([legacyRow], selfHubWith()), 'hub-1'), 'Follow check not running');
});

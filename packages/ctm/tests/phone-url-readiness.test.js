'use strict';

// @test-inputs: ../lib/phone-url-readiness.js ../lib/phone-origin-follow.js ../lib/instance-manifest.js ../lib/machine-manifest-blocks.js ../lib/machine-manifest-cache.js ../server/parts/47-refresh-session.js ../lib/api/machines/parts/01-self-hub.js ../public/js/phone-url-readiness-view.js ../public/js/machine-access-shared.js ../public/js/machine-pool-shared.js ../public/js/machines-card-html.js

// The phone-URL READINESS fact — "can this machine hold the phone URL?" — and its ONE client
// renderer.
//
// Two halves, unit-tested here:
//   1. the ONE server builder — `lib/phone-url-readiness.js#phoneUrlReadiness`, reusing the follow's
//      OWN enrollment predicate (`lib/phone-origin-follow.js#_enrolled`) and the policy it last read
//      (`activePhoneOriginPolicy`), so the readiness fact and the follow's verdict cannot drift;
//   2. the ONE client renderer — `public/js/phone-url-readiness-view.js`, which the standby's card
//      reads (`row.hub.phoneOriginReadiness`, or `selfHub.phoneOriginReadiness` on this machine's own
//      card) and the switch dialog's warning reuses.
//
// Everything is pure and injected: the clock is an argument (`now`), never a real timer. The switch /
// takeover REFUSAL lives in tests/coordinator-switch-phone-preflight.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const readiness = require('../lib/phone-url-readiness');
const follow = require('../lib/phone-origin-follow');
// The split entry installs the machines cluster's shared state; the part carries the payload builder.
require('../lib/api/machines');
const machinesPart = require('../lib/api/machines/parts/01-self-hub');
const view = require('../public/js/phone-url-readiness-view.js');
// transport: the publisher's block builder, the hub's block reader, and the server manifest seam.
const manifest = require('../lib/instance-manifest');
const blocks = require('../lib/machine-manifest-blocks');
const manifestCache = require('../lib/machine-manifest-cache');
const refreshSession = require('../server/parts/47-refresh-session');
const S = require('./helpers/machines-page-harness');

const AT = Date.parse('2026-11-22T12:00:00.000Z');
const ISO = new Date(AT).toISOString();

/* ------------------------------------------------------------------------------------------------
 * 1. the server builder: the reason table
 * ---------------------------------------------------------------------------------------------- */

test('phoneUrlReadiness: an enrolled machine is ready, and `reason` is null (never a stale code)', () => {
  assert.deepEqual(readiness.phoneUrlReadiness({ policy: { enabled: true }, now: AT }),
    { ready: true, reason: null, checkedAt: ISO });
  // Extra policy fields (the slug, the tunnel name) are ignored — only `enabled` decides.
  assert.deepEqual(readiness.phoneUrlReadiness({ policy: { enabled: true, slug: 'mac', name: 'x' }, now: AT }),
    { ready: true, reason: null, checkedAt: ISO });
});

test('phoneUrlReadiness: the follow’s OFF flag is relay_disabled, checked FIRST', () => {
  assert.equal(readiness.phoneUrlReadiness({ flagEnabled: false, policy: { enabled: true }, now: AT }).reason,
    'relay_disabled', 'a switched-off follow outranks an enrolled policy');
  assert.equal(readiness.phoneUrlReadiness({ flagEnabled: false, now: AT }).ready, false);
});

test('phoneUrlReadiness: an unreadable / unenrolled policy is relay_not_enrolled — fail-closed', () => {
  assert.equal(readiness.phoneUrlReadiness({ now: AT }).reason, 'relay_not_enrolled', 'no policy key at all');
  assert.equal(readiness.phoneUrlReadiness({ policy: undefined, now: AT }).reason, 'relay_not_enrolled',
    'undefined is "never read" — never a guessed ready');
  assert.equal(readiness.phoneUrlReadiness({ policy: null, now: AT }).reason, 'relay_not_enrolled');
  assert.equal(readiness.phoneUrlReadiness({ policy: {}, now: AT }).reason, 'relay_not_enrolled', 'enabled is not true');
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: 'yes' }, now: AT }).reason, 'relay_not_enrolled',
    'a non-boolean truthy `enabled` is not the follow’s own test (=== true)');
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: false }, now: AT }).reason, 'relay_not_enrolled');
});

test('phoneUrlReadiness: an explicit tunnelConnected:false downgrades an enrolled machine', () => {
  assert.deepEqual(readiness.phoneUrlReadiness({ policy: { enabled: true }, tunnelConnected: false, now: AT }),
    { ready: false, reason: 'tunnel_not_connected', checkedAt: ISO });
  // `true` and `undefined` are both "no downgrade" — the module reports from enrollment alone today.
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: true }, tunnelConnected: true, now: AT }).ready, true);
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: true }, tunnelConnected: null, now: AT }).ready, true);
});

test('phoneUrlReadiness: garbage input never throws and reads as not-enrolled', () => {
  for (const bad of [undefined, null, 'held', 42, [], true]) {
    const out = readiness.phoneUrlReadiness(bad);
    assert.equal(out.ready, false, 'input ' + JSON.stringify(bad));
    assert.equal(out.reason, 'relay_not_enrolled');
  }
  // An array policy is refused by the follow’s own test.
  assert.equal(readiness.phoneUrlReadiness({ policy: [], now: AT }).reason, 'relay_not_enrolled');
});

test('phoneUrlReadiness: checkedAt is the injected clock as canonical ISO, null for no clock', () => {
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: true }, now: AT }).checkedAt, ISO);
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: true } }).checkedAt, null, 'no clock ⇒ null, never "now"');
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: true }, now: 0 }).checkedAt, null, 'epoch 0 is not a stamp');
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: true }, now: -5 }).checkedAt, null);
  assert.equal(readiness.phoneUrlReadiness({ policy: { enabled: true }, now: 'nope' }).checkedAt, null);
});

test('the three reason codes are the module’s own named constants', () => {
  assert.equal(readiness.REASON_RELAY_DISABLED, 'relay_disabled');
  assert.equal(readiness.REASON_RELAY_NOT_ENROLLED, 'relay_not_enrolled');
  assert.equal(readiness.REASON_TUNNEL_NOT_CONNECTED, 'tunnel_not_connected');
  assert.equal(readiness.REASON_UNKNOWN, 'unknown');
});

/* ------------------------------------------------------------------------------------------------
 * 2. this machine's own fact: the follow's cached policy, with NO I/O on the manifest path
 * ---------------------------------------------------------------------------------------------- */

test('localPhoneUrlReadiness: before any tick read a policy, this machine is NOT READY (fail-closed)', () => {
  const fact = readiness.localPhoneUrlReadiness(AT);
  assert.equal(fact.ready, false, 'no policy read yet ⇒ never a guessed ready');
  assert.equal(fact.reason, 'relay_not_enrolled');
  assert.equal(fact.checkedAt, ISO);
});

test('phoneUrlReadiness: the standbyTakeover pair rides along when supplied, and is ABSENT otherwise', () => {
  // Supplied: the verdict carries the pair verbatim (bounded) under the same key.
  assert.deepEqual(
    readiness.phoneUrlReadiness({ policy: { enabled: true }, now: AT, standbyTakeover: { enabled: true, state: 'standby_held' } }).standbyTakeover,
    { enabled: true, state: 'standby_held' });
  // Not supplied (an older caller): the base shape is EXACTLY today's — the key is not present.
  const bare = readiness.phoneUrlReadiness({ policy: { enabled: true }, now: AT });
  assert.equal(Object.prototype.hasOwnProperty.call(bare, 'standbyTakeover'), false);
  // A garbage pair is dropped (no key), and the verdict itself is untouched.
  const bad = readiness.phoneUrlReadiness({ policy: { enabled: true }, now: AT, standbyTakeover: 7 });
  assert.equal(Object.prototype.hasOwnProperty.call(bad, 'standbyTakeover'), false);
  assert.equal(bad.ready, true);
  // The pair never changes the readiness verdict, on any branch.
  assert.equal(readiness.phoneUrlReadiness({ flagEnabled: false, now: AT, standbyTakeover: { enabled: true, state: 'standby_serving' } }).reason,
    'relay_disabled');
});

test('localPhoneUrlReadiness: a follow tick that reads an enrolled policy makes the fact ready — no file read here', async () => {
  // The follow reads the policy on EVERY machine, before the coordinator gate, so a standby that
  // never claims still publishes an honest verdict. Drive one tick through the real reconciler.
  const f = follow.createPhoneOriginFollow({
    readPolicy: async () => ({ enabled: true, slug: 'mac' }),
    readAssignment: () => null,
    flagEnabled: () => true,
    now: () => AT,
  });
  await f.tick();
  assert.deepEqual(follow.activePhoneOriginPolicy(), { enabled: true, slug: 'mac' }, 'the tick cached the policy');
  assert.deepEqual(readiness.localPhoneUrlReadiness(AT), {
    ready: true, reason: null, checkedAt: ISO,
    // This machine's OWN takeover verdict rides along, read from the flag (off here) and the
    // local follow status (no follow wired ⇒ no state). The verdict fields above are untouched.
    standbyTakeover: { enabled: false, state: null },
  }, 'and the readiness fact reads only the cached policy — no relay, no fs, no timer');

  // A tick that reads an UNENROLLED policy flips it back, in the same breath.
  const f2 = follow.createPhoneOriginFollow({
    readPolicy: async () => ({ enabled: false }), readAssignment: () => null, flagEnabled: () => true, now: () => AT,
  });
  await f2.tick();
  assert.equal(readiness.localPhoneUrlReadiness(AT).reason, 'relay_not_enrolled');

  // An unreadable policy reader is "not enrolled", never a crash.
  const f3 = follow.createPhoneOriginFollow({
    readPolicy: async () => { throw new Error('no file'); }, readAssignment: () => null, flagEnabled: () => true, now: () => AT,
  });
  await f3.tick();
  assert.equal(follow.activePhoneOriginPolicy(), null, 'an unreadable policy reads as null');
  assert.equal(readiness.localPhoneUrlReadiness(AT).reason, 'relay_not_enrolled');
});

test('localPhoneUrlReadiness: the takeover pair reflects the flag AND the local follow status', () => {
  const prev = process.env.CTM_RELAY_STANDBY_TAKEOVER;
  const HOST = 'box-b.relay.example.test';
  try {
    process.env.CTM_RELAY_STANDBY_TAKEOVER = '1';
    follow.setActiveFollow({ status: () => ({ state: 'standby_serving', slug: 'mac', hostname: HOST, servingStandby: true }) });
    assert.deepEqual(readiness.localPhoneUrlReadiness(AT).standbyTakeover,
      { enabled: true, state: 'standby_serving' }, 'flag on + serving ⇒ enabled/state');
    // The state is the LOCAL verdict and is reported whatever the flag says; the flag is its own field.
    process.env.CTM_RELAY_STANDBY_TAKEOVER = '0';
    assert.deepEqual(readiness.localPhoneUrlReadiness(AT).standbyTakeover,
      { enabled: false, state: 'standby_serving' }, 'flag off ⇒ enabled false, the state still reported');
  } finally {
    follow.setActiveFollow(null);
    if (prev === undefined) delete process.env.CTM_RELAY_STANDBY_TAKEOVER;
    else process.env.CTM_RELAY_STANDBY_TAKEOVER = prev;
  }
});

test('the Machines payload and the manifest seam publish THIS machine’s readiness', () => {
  // Both producers read the SAME fact (localPhoneUrlReadiness) — no second reading can disagree.
  const payloadFact = machinesPart._phoneUrlReadiness();
  assert.equal(typeof payloadFact.ready, 'boolean');
  assert.equal(payloadFact.ready, readiness.localPhoneUrlReadiness(Date.now()).ready,
    'the payload reads the same cached fact (only `checkedAt` is its own clock)');

  const role = refreshSession._hubRoleForManifest();
  assert.ok(role && typeof role.phoneOriginReadiness === 'object', 'the seam always carries the fact');
  assert.equal(typeof role.phoneOriginReadiness.ready, 'boolean');
  assert.equal(role.phoneOriginReadiness.ready, machinesPart._phoneUrlReadiness().ready,
    'the manifest seam and the self-hub payload agree (same builder)');
});

/* ------------------------------------------------------------------------------------------------
 * 3. the preflight decision (the rule the switch API calls — API-level refusal is in the sibling file)
 * ---------------------------------------------------------------------------------------------- */

test('phoneUrlPreflight: a READY fact passes with no acknowledgement', () => {
  assert.deepEqual(readiness.phoneUrlPreflight({ ready: true, reason: null, checkedAt: ISO }),
    { ok: true, reason: null, needsAck: false });
});

test('phoneUrlPreflight: a not-ready fact refuses and names its reason, and needs the ack', () => {
  for (const reason of ['relay_not_enrolled', 'relay_disabled', 'tunnel_not_connected']) {
    assert.deepEqual(readiness.phoneUrlPreflight({ ready: false, reason, checkedAt: ISO }),
      { ok: false, reason, needsAck: true });
  }
});

test('phoneUrlPreflight: a MISSING / unreadable fact is unknown, never ready (an older build)', () => {
  for (const missing of [undefined, null, {}, { reason: 'relay_not_enrolled' }, 'ready', 42, []]) {
    assert.deepEqual(readiness.phoneUrlPreflight(missing), { ok: false, reason: 'unknown', needsAck: true },
      'input ' + JSON.stringify(missing));
  }
  // A not-ready fact whose reason is unreadable still refuses, as `unknown`.
  assert.deepEqual(readiness.phoneUrlPreflight({ ready: false, reason: '' }), { ok: false, reason: 'unknown', needsAck: true });
  assert.deepEqual(readiness.phoneUrlPreflight({ ready: false, reason: 42 }), { ok: false, reason: 'unknown', needsAck: true });
});

/* ------------------------------------------------------------------------------------------------
 * 4. the transport: the manifest's `hub` block (publisher → wire → hub reader)
 * ---------------------------------------------------------------------------------------------- */

/** One manifest body, built by the real builder, then round-tripped through JSON like a peer read. */
function manifestBody(hubRole) {
  return manifest.buildInstanceManifest({ env: {}, hostname: 'box-a.example', port: 3456, hubRole });
}
const wire = (body) => JSON.parse(JSON.stringify(body));

test('normalizePhoneUrlReadiness: bounds, garbage tolerance and forward tolerance', () => {
  // A readable verdict survives, bounded to exactly three fields.
  assert.deepEqual(blocks.normalizePhoneUrlReadiness({ ready: true, reason: 'whatever', checkedAt: ISO }),
    { ready: true, reason: null, checkedAt: ISO }, 'a ready fact reads reason: null');
  assert.deepEqual(blocks.normalizePhoneUrlReadiness({ ready: false, reason: 'relay_not_enrolled', checkedAt: ISO }),
    { ready: false, reason: 'relay_not_enrolled', checkedAt: ISO });

  // Garbage drops the WHOLE fact: no readable verdict.
  for (const bad of [null, undefined, 'ready', 42, [], {}, { ready: 'yes' }, { ready: 1 }, { ready: null }]) {
    assert.equal(blocks.normalizePhoneUrlReadiness(bad), null, 'no verdict: ' + JSON.stringify(bad));
  }

  // An unreadable reason keeps the refusal but reads `unknown` — never a raw code, never a path.
  assert.equal(blocks.normalizePhoneUrlReadiness({ ready: false, reason: '../etc/passwd' }).reason, 'unknown');
  assert.equal(blocks.normalizePhoneUrlReadiness({ ready: false, reason: 'x'.repeat(200) }).reason, 'unknown');
  assert.equal(blocks.normalizePhoneUrlReadiness({ ready: false }).reason, 'unknown');
  assert.equal(blocks.normalizePhoneUrlReadiness({ ready: false, reason: null }).reason, 'unknown');
  assert.equal(blocks.normalizePhoneUrlReadiness({ ready: false, reason: 'tunnel-not_connected2' }).reason, 'tunnel-not_connected2',
    'a real token survives');

  // Forward tolerance: unknown extra fields are IGNORED, never echoed — the fact stays a fixed shape.
  const extra = blocks.normalizePhoneUrlReadiness({ ready: true, certPreHeld: true, phoneAuthMirrored: false, noise: { deep: 1 } });
  assert.deepEqual(Object.keys(extra).sort(), ['checkedAt', 'ready', 'reason']);
  assert.equal(extra.certPreHeld, undefined);

  // `standbyTakeover` is the ONE additive field that SURVIVES — present exactly when the
  // publisher sent a readable pair, ABSENT (key omitted) otherwise, so a legacy fact keeps its shape.
  assert.deepEqual(
    blocks.normalizePhoneUrlReadiness({ ready: true, standbyTakeover: { enabled: true, state: 'standby_held' } }).standbyTakeover,
    { enabled: true, state: 'standby_held' });
  const noPair = blocks.normalizePhoneUrlReadiness({ ready: true, standbyTakeover: 'nonsense' });
  assert.equal(Object.prototype.hasOwnProperty.call(noPair, 'standbyTakeover'), false, 'an unreadable pair is omitted, not nulled');
  assert.deepEqual(Object.keys(noPair).sort(), ['checkedAt', 'ready', 'reason']);
  assert.deepEqual(blocks.normalizePhoneUrlReadiness({ ready: true, standbyTakeover: { enabled: 1, state: 7 } }).standbyTakeover,
    { enabled: false, state: null }, 'enabled is a boolean and state a string, and nothing else');

  // checkedAt normalizes a numeric ms and drops an unreadable stamp to null (the fact is still a verdict).
  assert.equal(blocks.normalizePhoneUrlReadiness({ ready: true, checkedAt: AT }).checkedAt, ISO);
  assert.equal(blocks.normalizePhoneUrlReadiness({ ready: true, checkedAt: 'garbage' }).checkedAt, null);
});

test('normalizeHubRoleBlock: the readiness key is PRESENT only when a readable fact was published', () => {
  const fact = { ready: false, reason: 'relay_not_enrolled', checkedAt: ISO };
  assert.deepEqual(manifest.normalizeHubRoleBlock({ enabled: true, state: 'box', phoneOriginReadiness: fact }).phoneOriginReadiness, fact);
  assert.equal(Object.prototype.hasOwnProperty.call(
    manifest.normalizeHubRoleBlock({ enabled: true, state: 'box', phoneOriginReadiness: { ready: 'yes' } }), 'phoneOriginReadiness'), false,
  'an unreadable fact publishes no key (the legacy manifest shape is preserved)');
  assert.equal(Object.prototype.hasOwnProperty.call(manifest.normalizeHubRoleBlock({ enabled: true, state: 'box' }), 'phoneOriginReadiness'), false);
  // A DISABLED hub role still carries it — a box that is not a hub today may be an access hub later.
  assert.deepEqual(manifest.normalizeHubRoleBlock({ enabled: false, state: 'unconfigured', phoneOriginReadiness: fact }).phoneOriginReadiness, fact);
});

test('the manifest round trip: the publisher’s readiness and a hub’s read of it are identical', () => {
  const fact = { ready: false, reason: 'relay_not_enrolled', checkedAt: ISO };
  const body = manifestBody({ enabled: true, revision: 3, state: 'box', coordinatorIds: ['ctm-box-a'], phoneOriginReadiness: fact });
  assert.deepEqual(body.hub.phoneOriginReadiness, fact, 'published unchanged');
  assert.deepEqual(blocks.manifestHubBlock(wire(body)).phoneOriginReadiness, fact, 'read back byte-identical off the JSON wire');
  assert.deepEqual(blocks.manifestHubBlock(wire({ manifest: body })).phoneOriginReadiness, fact, 'the whole probe-body shape too');
  // A legacy peer publishes no key, and reads back with none.
  assert.equal(Object.prototype.hasOwnProperty.call(blocks.manifestHubBlock(wire(manifestBody({ state: 'box' }))), 'phoneOriginReadiness'), false);
});

/* ------------------------------------------------------------------------------------------------
 * 5. the LAST hop: the hub's manifest cache (`cacheHub` → `hubFor` → the row the API serves)
 * ---------------------------------------------------------------------------------------------- */

function publishedBlock(fact) {
  const hubRole = { enabled: true, revision: 3, state: 'box', coordinatorIds: ['ctm-box-a'] };
  if (fact !== undefined) hubRole.phoneOriginReadiness = fact;
  return blocks.manifestHubBlock(wire(manifestBody(hubRole)));
}

test('the full hop: published block → cacheHub → hubFor carries the readiness fact byte-identically', () => {
  const fact = { ready: false, reason: 'relay_not_enrolled', checkedAt: ISO };
  const c = manifestCache.createMachineManifestCache({ now: () => AT });
  c.cacheHub('ctm-box-a', publishedBlock(fact), AT);
  const row = c.hubFor('ctm-box-a');
  assert.deepEqual(row.phoneOriginReadiness, fact, 'the block the Machines API serves as row.hub carries the fact');
  // A COPY, never the cache's own object.
  row.phoneOriginReadiness.ready = true;
  assert.equal(c.hubFor('ctm-box-a').phoneOriginReadiness.ready, false);
});

test('a re-probe moving only the verdict’s clock is not news, but the newest stamp is stored', () => {
  let calls = 0;
  const c = manifestCache.createMachineManifestCache({ onChanged: () => { calls += 1; }, now: () => AT });
  c.cacheHub('ctm-box-a', publishedBlock({ ready: false, reason: 'relay_not_enrolled', checkedAt: ISO }), AT);
  assert.equal(calls, 1, 'the first read of a role is news');
  const later = { ready: false, reason: 'relay_not_enrolled', checkedAt: new Date(AT + 60 * 1000).toISOString() };
  c.cacheHub('ctm-box-a', publishedBlock(later), AT + 60 * 1000);
  assert.equal(calls, 1, 'a moved `checkedAt` is a clock, not a change');
  assert.equal(c.hubFor('ctm-box-a', AT + 60 * 1000).phoneOriginReadiness.checkedAt, later.checkedAt,
    'yet the newest tick is what the row reports');
});

test('a changed verdict IS news — the flip to ready notifies once', () => {
  const seen = [];
  const c = manifestCache.createMachineManifestCache({
    onChanged: () => seen.push(c.hubFor('ctm-box-a').phoneOriginReadiness.ready), now: () => AT,
  });
  c.cacheHub('ctm-box-a', publishedBlock({ ready: false, reason: 'relay_not_enrolled', checkedAt: ISO }), AT);
  c.cacheHub('ctm-box-a', publishedBlock({ ready: true, reason: null, checkedAt: ISO }), AT + 60 * 1000);
  assert.deepEqual(seen, [false, true], 'not-ready → ready is registry news');
});

test('a block with no readable fact caches phoneOriginReadiness: null — present, never undefined', () => {
  const c = manifestCache.createMachineManifestCache({ now: () => AT });
  c.cacheHub('ctm-legacy', publishedBlock(undefined), AT);
  const legacy = c.hubFor('ctm-legacy');
  assert.equal(legacy.phoneOriginReadiness, null, 'no published fact ⇒ null');
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'phoneOriginReadiness'), true,
    'PRESENT as null, so a reader can tell "no verdict" from "never cached"');
});

/* ------------------------------------------------------------------------------------------------
 * 6. the client renderer: the ONE sentence, in plain words
 * ---------------------------------------------------------------------------------------------- */

test('phoneUrlCanTakeOverText: yes / no (reason) / unknown, never a raw code', () => {
  assert.equal(view.phoneUrlCanTakeOverText({ ready: true, reason: null }), 'Can take over the phone URL: yes');
  assert.equal(view.phoneUrlCanTakeOverText({ ready: false, reason: 'relay_not_enrolled' }),
    'Can take over the phone URL: no (not enrolled in the relay)');
  assert.equal(view.phoneUrlCanTakeOverText({ ready: false, reason: 'relay_disabled' }),
    'Can take over the phone URL: no (the relay follow is switched off on it)');
  assert.equal(view.phoneUrlCanTakeOverText({ ready: false, reason: 'tunnel_not_connected' }),
    'Can take over the phone URL: no (its relay tunnel is not connected)');
  assert.equal(view.phoneUrlCanTakeOverText({ ready: false, reason: 'some_new_code' }),
    'Can take over the phone URL: no (some new code)', 'an unmapped code is de-underscored, never shown raw');
  assert.equal(view.phoneUrlCanTakeOverText({ ready: false, reason: null }),
    'Can take over the phone URL: no (the reason is unknown)');
  assert.equal(view.phoneUrlCanTakeOverText(null), 'Can take over the phone URL: unknown');
  assert.equal(view.phoneUrlCanTakeOverText({ reason: 'x' }), 'Can take over the phone URL: unknown',
    'no boolean `ready` ⇒ unknown');
  // The whole reason table is plain words: no code survives verbatim.
  for (const code of Object.keys(view.PHONE_URL_READINESS_REASONS)) {
    assert.doesNotMatch(view.PHONE_URL_READINESS_REASONS[code], /_/, 'a mapped reason is plain words: ' + code);
  }
});

test('phoneUrlReadinessAttribute: the styling hook is yes / no / unknown', () => {
  assert.equal(view.phoneUrlReadinessAttribute({ ready: true }), 'yes');
  assert.equal(view.phoneUrlReadinessAttribute({ ready: false, reason: 'relay_not_enrolled' }), 'no');
  assert.equal(view.phoneUrlReadinessAttribute(null), 'unknown');
  assert.equal(view.phoneUrlReadinessAttribute({ reason: 'x' }), 'unknown');
});

test('phoneUrlReadinessFor: this machine reads selfHub, every other hub reads its own row', () => {
  const selfHub = { instanceId: 'self-1', phoneOriginReadiness: { ready: true, reason: null } };
  const facts = { selfHub, rows: [] };
  assert.deepEqual(view.phoneUrlReadinessFor({}, true, facts), { ready: true, reason: null }, 'self ⇒ selfHub');
  assert.equal(view.phoneUrlReadinessFor({ hub: { phoneOriginReadiness: { ready: false, reason: 'relay_not_enrolled' } } }, false, facts)
    .reason, 'relay_not_enrolled', 'a peer ⇒ its own row');
  assert.equal(view.phoneUrlReadinessFor({}, false, facts), null, 'a peer with no fact ⇒ null');
  assert.equal(view.phoneUrlReadinessFor({}, true, {}), null, 'no selfHub ⇒ null');
});

test('phoneUrlTakesOverAutomaticallyText: yes ONLY for standby_held / standby_serving, else the reason', () => {
  const t = (pair) => view.phoneUrlTakesOverAutomaticallyText(pair === undefined ? {} : { ready: true, standbyTakeover: pair });
  assert.equal(t({ enabled: true, state: 'standby_held' }), 'Takes over automatically: yes');
  assert.equal(t({ enabled: true, state: 'standby_serving' }), 'Takes over automatically: yes');
  // Enabled but not yet serving (waiting on the relay edge) is a plain-words NO.
  assert.equal(t({ enabled: true, state: 'standby_waiting' }),
    'Takes over automatically: no (this machine is waiting for the relay edge)');
  // The flag off is its own reason, never a bare code.
  assert.equal(t({ enabled: false, state: 'standby_off' }), 'Takes over automatically: no (takeover is switched off on it)');
  // A fact with no takeover pair at all (an older publisher) never claims yes.
  assert.equal(t(undefined), 'Takes over automatically: no (it published no takeover state)');
  assert.equal(t(null), 'Takes over automatically: no (it published no takeover state)');
  // An unknown state is de-underscored, never shown raw.
  assert.equal(t({ enabled: true, state: 'standby_new' }), 'Takes over automatically: no (standby new)');
  // The styling hook mirrors the verdict.
  assert.equal(view.phoneUrlTakeoverAttribute({ standbyTakeover: { enabled: true, state: 'standby_serving' } }), 'yes');
  assert.equal(view.phoneUrlTakeoverAttribute({ standbyTakeover: { enabled: true, state: 'standby_waiting' } }), 'no');
  assert.equal(view.phoneUrlTakeoverAttribute({}), 'unknown');
  // Plain words only: no mapped reason keeps a raw underscore.
  for (const code of Object.keys(view.PHONE_URL_TAKEOVER_REASONS)) {
    assert.doesNotMatch(view.PHONE_URL_TAKEOVER_REASONS[code], /_/, 'a mapped takeover reason is plain words: ' + code);
  }
});

/* ------------------------------------------------------------------------------------------------
 * 7. the standby card's line, through the real page (vm harness)
 * ---------------------------------------------------------------------------------------------- */

const SELF_ID = 'self-1';

function renderPage(machines, selfHub) {
  const client = S.loadMachinesPage({ now: () => AT });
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
function urlLineOf(html, id) {
  const m = /data-phone-url-readiness="([^"]*)">([^<]*)<\/div>/.exec(cardOf(html, id));
  return m ? { attr: m[1], text: m[2] } : null;
}
/** The standby card's SECOND line, its own `data-phone-url-takeover` hook. */
function takeoverLineOf(html, id) {
  const m = /data-phone-url-takeover="([^"]*)">([^<]*)<\/div>/.exec(cardOf(html, id));
  return m ? { attr: m[1], text: m[2] } : null;
}

/** hub-1 is the coordinator, hub-2 is its standby; this machine (self-1) is a third box. */
function selfHubWith(populationOver = {}, over = {}) {
  return {
    instanceId: SELF_ID,
    displayName: 'This Mac',
    hub: { enabled: true, state: 'hub' },
    population: {
      configured: true, revision: 4, poolId: 'pool-1',
      assignment: { poolId: 'pool-1', authorityId: 'hub-1', revision: 2, coordinatorIds: ['hub-1', 'hub-2'], ...populationOver },
    },
    traffic: null, bulk: null,
    ...over,
  };
}

test('the standby’s card says "Can take over the phone URL: yes" from its published fact', () => {
  const standbyRow = S.member('hub-2', {
    displayName: 'Standby',
    hub: { enabled: true, state: 'box', phoneOriginReadiness: { ready: true, reason: null, checkedAt: ISO } },
  });
  const html = renderPage([standbyRow], selfHubWith());
  assert.deepEqual(urlLineOf(html, 'hub-2'), { attr: 'yes', text: 'Can take over the phone URL: yes' });
});

test('a not-ready standby names the reason in plain words, never a raw code', () => {
  const standbyRow = S.member('hub-2', {
    displayName: 'Standby',
    hub: { enabled: true, state: 'box', phoneOriginReadiness: { ready: false, reason: 'relay_not_enrolled', checkedAt: ISO } },
  });
  assert.deepEqual(urlLineOf(renderPage([standbyRow], selfHubWith()), 'hub-2'),
    { attr: 'no', text: 'Can take over the phone URL: no (not enrolled in the relay)' });
});

test('a standby that published NO readable fact reads "unknown" — never a guessed yes', () => {
  const noFact = S.member('hub-2', { displayName: 'Standby', hub: { enabled: true, state: 'box' } });
  assert.deepEqual(urlLineOf(renderPage([noFact], selfHubWith()), 'hub-2'),
    { attr: 'unknown', text: 'Can take over the phone URL: unknown' });
});

test('only the STANDBY gets the line — the coordinator and non-coordinators render nothing', () => {
  const coordinator = S.member('hub-1', {
    displayName: 'Coord', hub: { enabled: true, state: 'hub', phoneOriginReadiness: { ready: true, reason: null, checkedAt: ISO } },
  });
  const stranger = S.member('hub-3', {
    displayName: 'Other', hub: { enabled: true, state: 'box', phoneOriginReadiness: { ready: true, reason: null, checkedAt: ISO } },
  });
  const html = renderPage([coordinator, stranger], selfHubWith());
  assert.equal(urlLineOf(html, 'hub-1'), null, 'the current coordinator already holds the phone URL');
  assert.equal(urlLineOf(html, 'hub-3'), null, 'a box that is not a takeover candidate is not asked');
});

test('THIS machine’s own card reads its local verdict when it is the standby', () => {
  const html = renderPage([], selfHubWith({ coordinatorIds: ['hub-1', SELF_ID] }, {
    phoneOriginReadiness: { ready: false, reason: 'relay_disabled', checkedAt: ISO },
  }));
  assert.deepEqual(urlLineOf(html, SELF_ID),
    { attr: 'no', text: 'Can take over the phone URL: no (the relay follow is switched off on it)' });
});

test('a single-coordinator assignment has no standby, so no card shows the line', () => {
  const row = S.member('hub-1', {
    displayName: 'Coord', hub: { enabled: true, state: 'hub', phoneOriginReadiness: { ready: true, reason: null, checkedAt: ISO } },
  });
  const html = renderPage([row], selfHubWith({ coordinatorIds: ['hub-1'] }));
  assert.equal(urlLineOf(html, 'hub-1'), null);
  assert.equal(String(html).indexOf('Can take over the phone URL'), -1, 'no card carries the sentence');
});

test('the standby card gains a "Takes over automatically" line beside the readiness sentence', () => {
  const serving = S.member('hub-2', {
    displayName: 'Standby',
    hub: { enabled: true, state: 'box', phoneOriginReadiness: { ready: true, reason: null, checkedAt: ISO, standbyTakeover: { enabled: true, state: 'standby_serving' } } },
  });
  const html = renderPage([serving], selfHubWith());
  // The readiness sentence is UNCHANGED; a SECOND sibling line carries the takeover verdict.
  assert.deepEqual(urlLineOf(html, 'hub-2'), { attr: 'yes', text: 'Can take over the phone URL: yes' });
  assert.deepEqual(takeoverLineOf(html, 'hub-2'), { attr: 'yes', text: 'Takes over automatically: yes' });
  // A standby carrying no takeover pair (an older publisher) says so, never a guessed yes.
  const noPair = S.member('hub-2', {
    displayName: 'Standby',
    hub: { enabled: true, state: 'box', phoneOriginReadiness: { ready: false, reason: 'relay_not_enrolled', checkedAt: ISO } },
  });
  assert.deepEqual(takeoverLineOf(renderPage([noPair], selfHubWith()), 'hub-2'),
    { attr: 'unknown', text: 'Takes over automatically: no (it published no takeover state)' });
  // The takeover line is the STANDBY's alone: no other card carries it.
  const stranger = S.member('hub-3', { displayName: 'Other', hub: { enabled: true, state: 'box' } });
  assert.equal(takeoverLineOf(renderPage([stranger], selfHubWith()), 'hub-3'), null);
});

/* ------------------------------------------------------------------------------------------------
 * 8. the switch dialog's warning + checkbox markup (the rendering half)
 * ---------------------------------------------------------------------------------------------- */

function renderWarning(decision) {
  // A minimal escaper, exactly the shape the page hands in (`machine-access-shared`'s accessEscFor).
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return view.phoneUrlPreflightWarningHtml(decision, { esc });
}

test('a ready target renders NO warning (nothing to acknowledge)', () => {
  assert.equal(renderWarning({ ok: true, reason: null, needsAck: false }), '');
  assert.equal(renderWarning(null), '');
});

test('a not-ready target renders the warning, its reason and the confirmation checkbox', () => {
  const html = renderWarning({ ok: false, reason: 'relay_not_enrolled', needsAck: true });
  assert.match(html, /data-phone-url-warning="relay_not_enrolled"/);
  assert.match(html, /Phone URL will not follow: not enrolled in the relay/);
  assert.match(html, /type="checkbox"/);
  assert.match(html, new RegExp('id="' + view.PHONE_URL_ACK_FIELD_ID + '"'));
  assert.match(html, /data-coordinator-ack="phone-url"/, 'the change handler reads this hook');
  assert.match(html, /I understand the phone URL will not follow to this machine/);
});

test('an unknown target (an older build) warns too, with the unknown words', () => {
  const html = renderWarning({ ok: false, reason: 'unknown', needsAck: true });
  assert.match(html, /data-phone-url-warning="unknown"/);
  assert.match(html, /Phone URL will not follow: its readiness is unknown/);
  assert.equal(view.phoneUrlNeedsAck({ ok: false, reason: 'unknown', needsAck: true }), true);
  assert.equal(view.phoneUrlNeedsAck({ ok: true, reason: null, needsAck: false }), false);
  assert.equal(view.phoneUrlNeedsAck(null), false);
});

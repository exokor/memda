'use strict';

// The PURE half of the provenance module — mint at an owner door, honour only from a
// machine-principal link, the local door columns and the label vocabulary. No database is opened
// here; the writer's row shape is covered here and its SQL in tests-integration/prompt-provenance.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  mintOriginStamp, mintPhoneForwardStamp, honourOriginStamp, localStampColumns, provenanceLabel, buildProvenanceRow,
} = require('../lib/prompt-origin-stamp');

// Fresh auth contexts, exactly the shapes lib/prompt-origin-runtime.js#classifyDoor decides on.
const OWNER_UI_AUTH = Object.freeze({ source: 'loopback', authenticated: true, isLoopback: true });
const OWNER_PRINCIPAL_AUTH = Object.freeze({ principal: { kind: 'owner' } });
const PHONE_AUTH = Object.freeze({ source: 'device-token', authenticated: true, isLoopback: false, deviceId: 'device-1' });
// CTM's own runtime route: an application door with no owner marker.
const APPLICATION_AUTH = Object.freeze({ source: 'runtime-goal-token', authenticated: true, isLoopback: true });

function peerAuth(source, peerInstanceId) {
  return Object.freeze({ source, authenticated: true, peerInstanceId });
}

// ── mintOriginStamp ──────────────────────────────────────────────────────────────────────────────

test('mintOriginStamp: an owner socket mints a one-hop stamp; every other door mints nothing', () => {
  const ui = mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'M' });
  assert.equal(ui.v, 1);
  assert.equal(ui.actor, 'owner');
  assert.equal(ui.source, 'owner_ui');
  assert.equal(ui.surfaceKind, 'web');
  assert.equal(ui.surfaceMachine, 'M');
  assert.deepEqual(ui.hops, ['M']);

  const principal = mintOriginStamp({ auth: OWNER_PRINCIPAL_AUTH, transportKind: 'ws', selfInstanceId: 'M' });
  assert.equal(principal.source, 'owner_ui');

  const phone = mintOriginStamp({ auth: PHONE_AUTH, transportKind: 'ws', selfInstanceId: 'M', deviceId: 'device-1' });
  assert.equal(phone.source, 'owner_phone');
  assert.equal(phone.surfaceKind, 'phone');
  assert.equal(phone.deviceId, 'device-1');

  assert.equal(mintOriginStamp({ auth: APPLICATION_AUTH, transportKind: 'ws', selfInstanceId: 'M' }), null);
  assert.equal(mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws' }), null, 'no machine identity -> no stamp');
  assert.equal(mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'http', selfInstanceId: 'M' }), null,
    'an http door is an application door, never an owner door');
  assert.equal(mintOriginStamp(), null);
});

// The phone lane's coordinator-side mint. The phone's device token is authorized on
// the anchor's own HTTP door, so classifyDoor never sees a ws socket here -- this is the ONE owner
// door that is not a ws transport, and it mints ONLY for the exact device-token triple.
test('mintPhoneForwardStamp: mints for the phone device door only, naming the coordinator surface', () => {
  const s = mintPhoneForwardStamp({ auth: PHONE_AUTH, selfInstanceId: 'K' });
  assert.equal(s.v, 1);
  assert.equal(s.actor, 'owner');
  assert.equal(s.source, 'owner_phone');
  assert.equal(s.surfaceKind, 'phone');
  assert.equal(s.surfaceMachine, 'K');
  assert.equal(s.surfaceId, null, 'the phone has no presence surface id; the device id names it');
  assert.equal(s.deviceId, 'device-1');
  assert.deepEqual(s.hops, ['K']);

  // An explicit deviceId wins over the auth's own, and a bounded surfaceId is kept.
  const explicit = mintPhoneForwardStamp({ auth: PHONE_AUTH, selfInstanceId: 'K', surfaceId: 'surface-9', deviceId: 'device-9' });
  assert.equal(explicit.deviceId, 'device-9');
  assert.equal(explicit.surfaceId, 'surface-9');

  // Only the exact device-token door: an owner ws/loopback auth, a machine socket and a missing id
  // all mint nothing.
  assert.equal(mintPhoneForwardStamp({ auth: OWNER_UI_AUTH, selfInstanceId: 'K' }), null);
  assert.equal(mintPhoneForwardStamp({ auth: peerAuth('machine-pool', 'H'), selfInstanceId: 'K' }), null);
  assert.equal(mintPhoneForwardStamp({ auth: { source: 'device-token', authenticated: true, isLoopback: true }, selfInstanceId: 'K' }), null);
  assert.equal(mintPhoneForwardStamp({ auth: PHONE_AUTH }), null, 'no machine identity -> no stamp');
  assert.equal(mintPhoneForwardStamp(), null);
});

// ── honourOriginStamp ────────────────────────────────────────────────────────────────────────────

test('honourOriginStamp: direct from the exact link peer, relayed across hops, refused otherwise', () => {
  const stamp = mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' });
  for (const source of ['sync-peer-token', 'machine-pool', 'pool-uplink']) {
    const honoured = honourOriginStamp({ stamp, auth: peerAuth(source, 'H'), selfInstanceId: 'B' });
    assert.equal(honoured.attestation, 'direct', source);
    assert.equal(honoured.attested_by, 'H');
    assert.equal(honoured.claimed_actor, 'owner');
    assert.equal(honoured.claimed_source, 'owner_ui');
    assert.equal(honoured.surface_machine_id, 'H');
    assert.equal(honoured.hops_json, '["H"]');
  }

  // Multi-hop: the link peer is an intermediate machine, not the owner's own socket machine.
  const multi = { ...stamp, hops: ['H', 'Q'] };
  const relayed = honourOriginStamp({ stamp: multi, auth: peerAuth('machine-pool', 'Q'), selfInstanceId: 'B' });
  assert.equal(relayed.attestation, 'relayed');
  assert.equal(relayed.attested_by, 'Q');
  assert.equal(relayed.surface_machine_id, 'H');
  assert.equal(relayed.hops_json, '["H","Q"]');

  // A single hop that is NOT the link peer is still relayed, never direct.
  const mismatched = honourOriginStamp({ stamp, auth: peerAuth('sync-peer-token', 'Q'), selfInstanceId: 'B' });
  assert.equal(mismatched.attestation, 'relayed');

  // A non-machine socket discards the stamp and is counted.
  assert.deepEqual(
    honourOriginStamp({ stamp, auth: OWNER_UI_AUTH, selfInstanceId: 'B' }),
    { ignored: 'not_machine_principal' },
  );
  assert.deepEqual(
    honourOriginStamp({ stamp, auth: APPLICATION_AUTH, selfInstanceId: 'B' }),
    { ignored: 'not_machine_principal' },
  );
});

test('honourOriginStamp: malformed and oversized stamps are refused distinctly', () => {
  const stamp = mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' });
  const machine = peerAuth('machine-pool', 'H');
  for (const bad of [null, undefined, 'stamp', 42, [], { ...stamp, v: 2 }, { ...stamp, actor: 'application' }]) {
    assert.deepEqual(honourOriginStamp({ stamp: bad, auth: machine, selfInstanceId: 'B' }), { ignored: 'malformed' });
  }
  assert.deepEqual(honourOriginStamp({ stamp: { ...stamp, surfaceKind: 'watch' }, auth: machine, selfInstanceId: 'B' }), { ignored: 'malformed' });
  assert.deepEqual(honourOriginStamp({ stamp: { ...stamp, hops: [] }, auth: machine, selfInstanceId: 'B' }), { ignored: 'hops' });
  assert.deepEqual(honourOriginStamp({ stamp: { ...stamp, hops: ['H', 'A', 'B', 'C', 'D'] }, auth: machine, selfInstanceId: 'B' }), { ignored: 'hops' });
  assert.deepEqual(honourOriginStamp({ stamp: { ...stamp, hops: ['X'] }, auth: machine, selfInstanceId: 'B' }), { ignored: 'hops' });
});

// ── localStampColumns ────────────────────────────────────────────────────────────────────────────

test('localStampColumns: an owner door is local with self as the surface; other doors are none/null', () => {
  const local = localStampColumns({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'M', surfaceId: 'srf-1' });
  assert.equal(local.attestation, 'local');
  assert.equal(local.surface_machine_id, 'M');
  assert.equal(local.attested_by, 'M');
  assert.equal(local.surface_kind, 'web');
  assert.equal(local.surface_id, 'srf-1');
  assert.equal(local.claimed_actor, null);

  const phone = localStampColumns({
    auth: PHONE_AUTH, transportKind: 'ws', selfInstanceId: 'M', transportMetadata: { device_id: 'device-9' },
  });
  assert.equal(phone.attestation, 'local');
  assert.equal(phone.surface_kind, 'phone');
  assert.equal(phone.device_id, 'device-9');

  const none = localStampColumns({ auth: peerAuth('sync-peer-token', 'H'), transportKind: 'ws', selfInstanceId: 'M' });
  assert.equal(none.attestation, 'none');
  assert.equal(none.surface_machine_id, null);
  assert.equal(none.surface_kind, null);
  assert.equal(none.surface_id, null);
  assert.equal(none.device_id, null);
});

// ── provenanceLabel ────────────────────────────────────────────────────────

test('provenanceLabel: every label branch', () => {
  assert.equal(provenanceLabel({ attestation: 'local', local_actor: 'owner', local_source: 'owner_ui', surface_machine_id: 'M' }), 'owner-web@M');
  assert.equal(provenanceLabel({ attestation: 'local', local_actor: 'owner', local_source: 'owner_phone', surface_machine_id: 'M' }), 'owner-phone@M');
  assert.equal(provenanceLabel({ attestation: 'direct', claimed_actor: 'owner', claimed_source: 'owner_terminal', surface_machine_id: 'H' }), 'owner-terminal@H');
  assert.equal(provenanceLabel({ attestation: 'relayed', claimed_actor: 'owner', claimed_source: 'owner_ui', surface_machine_id: 'H' }), 'owner-web@H');
  // A claimed owner source is preferred over the local verdict when the row carries a claim.
  assert.equal(provenanceLabel({
    attestation: 'direct', claimed_actor: 'owner', claimed_source: 'owner_phone', surface_machine_id: 'K',
    local_actor: 'application', local_source: 'runtime_api',
  }), 'owner-phone@K');
  assert.equal(provenanceLabel({ attestation: 'none', local_actor: 'peer', local_source: 'session_peer' }), 'session');
  assert.equal(provenanceLabel({ attestation: 'none', local_actor: 'application', local_source: 'program_lane' }), 'session');
  assert.equal(provenanceLabel({ attestation: 'none', local_actor: 'application', local_source: 'program_event' }), 'session');
  assert.equal(provenanceLabel({ attestation: 'none', local_actor: 'application', local_source: 'runtime_api' }), 'automation');
  assert.equal(provenanceLabel({ attestation: 'none', local_actor: 'application', local_source: 'fleet_resolver' }), 'automation');
  assert.equal(provenanceLabel({ attestation: 'none', local_actor: 'unknown', local_source: 'unknown' }), 'unknown');
  // queued wraps whatever the inner label is.
  assert.equal(provenanceLabel({ attestation: 'local', local_actor: 'owner', local_source: 'owner_ui', surface_machine_id: 'M', queued: 1 }), 'queue(owner-web@M)');
  assert.equal(provenanceLabel({ attestation: 'local', local_actor: 'owner', local_source: 'owner_ui', surface_machine_id: 'M', queued: 0 }), 'owner-web@M');
  assert.equal(provenanceLabel(null), 'unknown');
});

// ── buildProvenanceRow ──────────────────────────────────────────────────────

test('buildProvenanceRow: local owner tab, unstamped peer doors and an honoured relay stamp', () => {
  const ownerRow = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: OWNER_UI_AUTH, selfInstanceId: 'M',
    deliveryPath: 'ws-submit', textSha256: 'a'.repeat(64), queued: false,
  });
  assert.equal(ownerRow.local_actor, 'owner');
  assert.equal(ownerRow.local_source, 'owner_ui');
  assert.equal(ownerRow.attestation, 'local');
  assert.equal(ownerRow.surface_machine_id, 'M');
  assert.equal(ownerRow.label, 'owner-web@M');
  assert.equal(ownerRow.delivery_path, 'ws-submit');

  // sync-peer-token with no stamp -> session; machine-pool with no stamp -> automation.
  const peerRow = buildProvenanceRow({ ctmSessionId: 'session-1', transportKind: 'ws', auth: peerAuth('sync-peer-token', 'H'), selfInstanceId: 'M', deliveryPath: 'ws-submit' });
  assert.equal(peerRow.attestation, 'none');
  assert.equal(peerRow.local_source, 'session_peer');
  assert.equal(peerRow.label, 'session');
  assert.equal(peerRow.surface_machine_id, null);

  const poolRow = buildProvenanceRow({ ctmSessionId: 'session-1', transportKind: 'ws', auth: peerAuth('machine-pool', 'H'), selfInstanceId: 'M', deliveryPath: 'ws-submit' });
  assert.equal(poolRow.label, 'automation');

  // Hub H relays the owner's prompt to box B: local_* unchanged, claimed_* from the stamp.
  const stamp = mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' });
  const relayRow = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: peerAuth('machine-pool', 'H'), selfInstanceId: 'B',
    deliveryPath: 'ws-submit', stamp,
  });
  assert.equal(relayRow.attestation, 'direct');
  assert.equal(relayRow.claimed_source, 'owner_ui');
  assert.equal(relayRow.surface_machine_id, 'H');
  assert.equal(relayRow.local_source, 'runtime_api');
  assert.equal(relayRow.label, 'owner-web@H');
});

// ── the QUEUE and PROGRAM delivery paths ─────────────────────────────────

test('a QUEUED prompt wraps the enqueuer label — queue(owner-web@M)', () => {
  // The ROOT PENDING QUEUE re-drives the SAME committed admission on the owner's own door, so the
  // inner label is that door's verdict and `queued` wraps it (lib/root-prompt-flow.js#rootJobDriver
  // passes deliveryPath 'queue' + queued on an automatic re-drive).
  const row = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: OWNER_UI_AUTH, selfInstanceId: 'M',
    deliveryPath: 'queue', queued: true,
  });
  assert.equal(row.delivery_path, 'queue');
  assert.equal(row.queued, 1, 'the queued column is 1, not true');
  assert.equal(row.attestation, 'local');
  assert.equal(row.local_source, 'owner_ui');
  assert.equal(row.label, 'queue(owner-web@M)');

  // A queued PHONE reply whose owner stamp was honoured over the coordinator link wraps the CLAIM.
  const phoneStamp = mintPhoneForwardStamp({ auth: PHONE_AUTH, selfInstanceId: 'K', deviceId: 'device-1' });
  const phoneRow = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'http', auth: peerAuth('machine-pool', 'K'), selfInstanceId: 'B',
    deliveryPath: 'queue', queued: true, stamp: phoneStamp,
  });
  assert.equal(phoneRow.label, 'queue(owner-phone@K)');

  // queued=0 (an interactive submit) is never wrapped -- the wrapper is the ONLY difference.
  const notQueued = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: OWNER_UI_AUTH, selfInstanceId: 'M',
    deliveryPath: 'ws-submit', queued: false,
  });
  assert.equal(notQueued.label, 'owner-web@M');
});

test('program-event / session-ask / runtime-api rows keep their delivery path', () => {
  // A program-event and an ask are delivered by CTM itself (the program drain), so the LOCAL door
  // verdict is application/runtime_api and the label rule renders them `automation`; `session` is reserved for the
  // sync-peer door, which is the only local verdict that maps to it (lib/prompt-origin-runtime.js
  // #classifyDoor cannot emit program_event/program_lane, and a stamp may only claim an OWNER source).
  const program = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: {}, selfInstanceId: 'M', deliveryPath: 'program-event',
  });
  assert.equal(program.delivery_path, 'program-event');
  assert.equal(program.local_source, 'runtime_api');
  assert.equal(program.label, 'automation');

  const ask = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: {}, selfInstanceId: 'M', deliveryPath: 'session-ask',
  });
  assert.equal(ask.delivery_path, 'session-ask');
  assert.equal(ask.label, 'automation');

  // The runtime HTTP door (POST /api/sessions/:id/submit-prompt) is `runtime-api`.
  const api = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'http', auth: APPLICATION_AUTH, selfInstanceId: 'M', deliveryPath: 'runtime-api',
  });
  assert.equal(api.delivery_path, 'runtime-api');
  assert.equal(api.label, 'automation');

  // The one local door calls `session`: a relayed sync-peer prompt.
  const peer = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: peerAuth('sync-peer-token', 'H'), selfInstanceId: 'M', deliveryPath: 'ws-submit',
  });
  assert.equal(peer.label, 'session');
});

test('an unknown delivery path degrades to other, never to a guessed path', () => {
  const row = buildProvenanceRow({
    ctmSessionId: 'session-1', transportKind: 'ws', auth: OWNER_UI_AUTH, selfInstanceId: 'M', deliveryPath: 'not-a-path',
  });
  assert.equal(row.delivery_path, 'other');
});

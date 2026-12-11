'use strict';
const S = require('../state');
const pwaitFor = require('../parts/01-wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HUB_SESSION_ID = '11111111-2222-3333-4444-555555555555';
const HUB_SESSION_TITLE = 'Hub-side parser repair';
const BOX_B_DISPLAY = 'Box A B';
const BOX_B_TAG = 'ctm-box-b';
const B_SESSION_ID = '5e555c3d-5e55-27f2-389a-064b89d67e11';
const B_MARKER_NAME = 'only-on-box-b.txt';



// The box -> hub request lane against TWO REAL CTM instances.
//
// Topology (the pairing tests-integration/machine-pool-routes.test.js and
// tests-integration/remote-machine-create.test.js use, reused via tests/helpers/remote-pair.js):
//   hub (A)  boots, registers the box through the REAL POST /api/machines pin, then forwards a real
//  create — which triggers the catalog refresh that opens A's CONTROL link to B.
//   box (B)  its own data dir, the same CTM_SYNC_PEER_TOKENS so it authorises A's peer bearer.
//
//  GET  B/api/hub-bridge/status -> { role:'box', hubs:[{ hubInstanceId: A }] }
//  POST B/api/hub-bridge/call { callerSessionId: <A's mirror of B>, op:'ping' }
//            -> { ok:true, result.hubInstanceId: A }; an id A does not own -> caller_session_not_on_machine
//  with A stopped, the call returns hub_unreachable within the deadline
//  A session that lives ON THE HUB is read from the BOX by its hub URL: the messages come back, labelled
//            with the machine that answered.
//  the SAME round trip through the `session.context` op: the hub resolves and labels its own answer.
//  ONE machine-scoped ('*') 1-hour READ grant from the hub lets TWO different box caller
//            sessions run `fs.read`, and the ask it answered is gone.
//
// No fetch is stubbed and no handler is called directly: every request travels the real HTTP gate,
// the real auth context, the real router and the real WS dispatch on both hosts.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }








{ const __split_t = require('../../../../../tools/wait-for'); S.hangGuardMsFor = __split_t.hangGuardMsFor; S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../../../tests/helpers/server-fixture'); S.startServer = __split_t.startServer; }
{ const __split_t = require('../../../lib/conversation-store-v2'); S.commitConversationBatchV2 = __split_t.commitConversationBatchV2; S.ensureConversationStoreV2 = __split_t.ensureConversationStoreV2; }
{ const __split_t = require('../../../tests/helpers/remote-pair'); S.HUB_TAG = __split_t.HUB_TAG; S.BOX_TAG = __split_t.BOX_TAG; S.PEER_TOKENS = __split_t.PEER_TOKENS; S.configureRemotePair = __split_t.configureRemotePair; S.hostEnv = __split_t.hostEnv; S.api = __split_t.api; S.readInstanceId = __split_t.readInstanceId; S.openHubSocket = __split_t.openHubSocket; S.createOnBox = __split_t.createOnBox; S.liveCreateFrame = __split_t.liveCreateFrame; }
// The peer-proof fixtures (manifest member key, roster push, coordinator pin, the in-process proven
// pool principal) — one shared copy, tests/helpers/peer-proof-fixture.js.
{ const __split_t = require('../../../tests/helpers/peer-proof-fixture'); S.apiWithHeaders = __split_t.apiWithHeaders; S.manifestMemberKey = __split_t.manifestMemberKey; S.pushRosterWithKeys = __split_t.pushRosterWithKeys; S.pinCoordinator = __split_t.pinCoordinator; S.poolRelayAuth = __split_t.poolRelayAuth; S.withCoordinator = __split_t.withCoordinator; }
// The one shared "the TARGET's own relay route presents the TARGET's identity" seam.
{ const __split_t = require('../../../tests/helpers/relay-target-identity'); S.targetAwareSelfIdentity = __split_t.targetAwareSelfIdentity; S.asRelayTarget = __split_t.asRelayTarget; }

S.HANG_GUARD_MS = S.hangGuardMsFor(S.__filename);

// The box's OWN peer bearer — the credential the hub accepts on the sync/peer-control
// rows, and the one the hub-side grant rows must refuse.
S.boxPeerToken = Object.fromEntries(S.PEER_TOKENS.split(',').map((pair) => pair.split('=')))[S.BOX_TAG];

// The session that lives on the HUB. The id must be a canonical uuid — the op parses the
// ref with the same parser the search box uses, which only recognises uuids.


S.HUB_MESSAGES = [
  { role: 'user', at: Date.parse('2026-04-30T11:00:00.000Z'), text: 'Fix the parser regression on the hub.' },
  { role: 'assistant', at: Date.parse('2026-04-30T11:01:00.000Z'), text: 'The hub parser bug came from stale rows.' },
];

S.tmpRoot = '';
S.hubDir = '';
S.boxDir = '';
S.hub = null;
S.box = null;
S.hubInstanceId = '';
S.boxInstanceId = '';
S.hubStopped = false;

// --------------------
//
// The THREE-instance topology: H (this file's `hub`, the hub), A (this file's `box`) and B (booted
// by the test below). Both A and B are paired into H's pool and trusted 'always' — but
//  Note that trust
// + pairing dial NOTHING: the mesh's desired set is the ADMITTED population peers, never the roster,
// so the two CONTROL links this test needs are DEMAND — one standard create frame forwarded by H to
// A (the caller session) and one forwarded to B (B's catalog demand). An agent on A then names a
// machine that is NOT a connected hub: the box relays the op to its creator hub as `relay.<op>`, H
// resolves the name in its registry, decides the PAIR policy, forwards it to B over the existing
// peer HTTP leg, and B runs it locally and audits it.
//
// A and B run on the SAME host, so their default display name (the hostname, lib/machine-self.js) is not
// unique: B is given the operator label below BEFORE it is paired, so H's registry row names it. H's relay
// audit `target` carries the CANONICAL INSTANCE ID (`BOX_B_TAG`), which the box resolves the typed name to
// before the lane choice (lib/hub-bridge-box.js `_selectAndSend`, hub-bridge-access.js `relayRow`).

// B MUST carry its own instance tag: the manifest's id is `CTM_INSTANCE_ID || CTM_INSTANCE_TAG`
// (lib/instance-manifest.js:83), so a second box sharing A's tag would mint A's identity and the
// hub's registry (keyed by instance id) could not hold both.

// The B-side session the hub mirrors, and the 8-hex prefix resolves from A (a unique
// >= 8-hex prefix resolves over the listed sessions).

S.B_SESSION_PREFIX = B_SESSION_ID.slice(0, 8);
// A file that exists ONLY inside B's data dir, so an `fs.list` answer proving B ran it cannot come
// from A or H (the exec child env is stripped to PATH/HOME, which is why this test lists a path).


S.boxB = null;
S.boxBDir = '';
S.boxBInstanceId = '';

S.before(async () => {
  S.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-two-instance-'));
  S.hubDir = path.join(S.tmpRoot, 'hub');
  S.boxDir = path.join(S.tmpRoot, 'box');
  fs.mkdirSync(S.hubDir, { recursive: true });
  fs.mkdirSync(S.boxDir, { recursive: true });

  // This fixture binds 127.0.0.1 ONLY, and lib/api/machine-pool.js#selfUrls() deliberately
  // DROPS a loopback-bound listener — so a host here has no dial URL of its own unless it advertises
  // one. A pairing SOURCE without one is refused `source_unreachable` by
  // lib/population-directory.js#buildJoinMembers BEFORE any code is spent or token handed over
  // (server/init/13.js publishes exactly this origin on executionHost.publicOrigin). Each instance
  // advertises its OWN leased loopback URL through the sanctioned canonical-origin seam — the shape
  // tests-integration/machine-pool-pairing.test.js uses. Truthful, not fabricated: it is the port the
  // process really bound, and loopback binds are unchanged.
  S.box = await S.startServer({
    dataDir: S.boxDir,
    env: (port, url) => ({ ...S.hostEnv(S.BOX_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
    readyTimeoutMs: S.HANG_GUARD_MS,
  });
  S.hub = await S.startServer({
    dataDir: S.hubDir,
    env: (port, url) => ({ ...S.hostEnv(S.HUB_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
    readyTimeoutMs: S.HANG_GUARD_MS,
  });

  S.hubInstanceId = await S.readInstanceId(S.hub);
  S.boxInstanceId = await S.readInstanceId(S.box);
  assert.notEqual(S.hubInstanceId, S.boxInstanceId, 'the two hosts are distinct machines');
  S.configureRemotePair({ hangGuardMs: S.HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${S.hub.port}`, boxInstanceId: S.boxInstanceId });

  // The REAL pin: the manifest probe is the identity, so the row's instance id is the box's
  // own minted id. The hub now has a CONTROL link lane to dial the moment something asks for it.
  const registered = await S.api(S.hub, 'POST', '/api/machines', { url: S.box.url, displayName: 'Box A' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, S.boxInstanceId);
  assert.equal(registered.body.machine.health, 'reachable');
});

S.after(async () => {
  for (const srv of [S.boxB, S.box, S.hub]) {
    if (!srv) continue;
    try {
      await srv.stop();
    } catch {
      // expected: the case already stopped the hub.
    }
  }
  S.boxB = null;
  S.box = null;
  S.hub = null;
  if (S.tmpRoot) fs.rmSync(S.tmpRoot, { recursive: true, force: true });
  // The in-process block's own singletons, env and temp dir — put back the way the
  // rest of the process expects them (the production handles its own load installed).
  delete process.env.CTM_HUB_BRIDGE;
  await S.hubBridgeBox.status(); // the link-events append is fire-and-forget: let it land before the rm
  S.hubBridge._resetForTests();
  S.hubBridgeBox._resetForTests();
  S.hubBridgeApi.configure({});
  S.populationOps.configureProviders({
    readthrough: S.readthroughModule,
    runtime: require('../../../lib/population-runtime'),
  });
  if (S.bridgeTmp) fs.rmSync(S.bridgeTmp, { recursive: true, force: true });
});

S.test('the hub dials its CONTROL link, the box registers it from hub-bridge-hello, and a mirrored session can ping the hub', async (t) => {
  // A real create on the box through the hub — this both mirrors the session on the hub and
  // triggers the catalog refresh that opens the hub's CONTROL link to the box.
  const created = await S.createOnBox(t, S.liveCreateFrame({ id: 'bridge-session-0000-0000-0000001' }), 'the box\'s created frame relayed by the hub');
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, S.boxInstanceId, 'the relayed frame names the box');
  const callerSessionId = created.frame.id;

  // The box now knows exactly one hub, and it is the hub's own minted id.
  const status = await pwaitFor.waitForStatus((body) => body.role === 'box' && body.hubs.length === 1, 'the box registers the hub CONTROL link');
  assert.equal(status.hubs[0].hubInstanceId, S.hubInstanceId, 'the hello named the hub\'s minted instance id');
  assert.equal(status.hubs[0].connected, true);
  // The other-pool-member count rides the same status body (Memda reads it to decide
  // whether to list the `hub_*` tools at all).
  assert.ok(Number.isInteger(status.poolMembers) && status.poolMembers >= 0, `poolMembers is a count: ${status.poolMembers}`);

  // The round trip: box -> hub (ownership ok) -> ping result back down the same socket.
  const ping = await S.api(S.box, 'POST', '/api/hub-bridge/call', { callerSessionId, op: 'ping' });
  assert.equal(ping.status, 200, `POST /api/hub-bridge/call: ${ping.status} ${ping.text.slice(0, 400)}`);
  assert.equal(ping.body.ok, true, `ping failed: ${JSON.stringify(ping.body)}`);
  assert.equal(ping.body.result.hubInstanceId, S.hubInstanceId, 'the hub answered with its own identity');

  // A caller id the hub does not own is refused by the check on the HUB, which proves
  // the request really made the round trip (a local refusal would look identical otherwise).
  const unknown = await S.api(S.box, 'POST', '/api/hub-bridge/call', { callerSessionId: 'not-a-mirror-0000-0000-00000001', op: 'ping' });
  assert.equal(unknown.status, 200, 'a bridge error is data with HTTP 200');
  assert.equal(unknown.body.ok, false);
  assert.equal(unknown.body.error.code, 'caller_session_not_on_machine');

  // And an op nobody registered is a named refusal, still a round trip. (`exec` used to be the
  // unregistered stand-in here; the exec lane registers it, then registered `mcp.list`/`mcp.call`, so
  // this uses a name no release ships.)
  const unknownOp = await S.api(S.box, 'POST', '/api/hub-bridge/call', { callerSessionId, op: 'bogus.not_registered' });
  assert.equal(unknownOp.body.ok, false);
  assert.equal(unknownOp.body.error.code, 'op_unknown');

  // Malformed JSON is the ONLY 400 (never a bridge error).
  const badJson = await pwaitFor.rawPost(S.box, '/api/hub-bridge/call', '{not json');
  assert.equal(badJson.status, 400);
});

S.test('a box session reads a session that lives on the hub, named by its hub URL', async (t) => {
  // The CALLER is a session the hub mirrors FROM THE BOX (the link owns the caller, not the
  // body), so it must be created on the box through the hub relay — exactly as the create above does.
  const created = await S.createOnBox(t, S.liveCreateFrame({ id: 'read-caller-0000-0000-0000001' }), 'the box session that asks for a hub read');
  assert.equal(created.frame.type, 'created', `the box created the caller session: ${JSON.stringify(created.frame)}`);
  const callerSessionId = created.frame.id;

  // The TARGET lives on the HUB and was never created on the box: a plain local session with two
  // stored messages, seeded into the hub's own files.
  const seeded = pwaitFor.seedHubSession(S.hubDir, { sessionId: HUB_SESSION_ID, title: HUB_SESSION_TITLE, messages: S.HUB_MESSAGES });
  assert.equal(seeded.store, 1, 'the hub conversation store was seeded once');

  const res = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'session.read',
    args: { ref: `http://localhost:${S.hub.port}/index.html#session=${HUB_SESSION_ID}` },
  });
  assert.equal(res.status, 200, `POST /api/hub-bridge/call: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.ok, true, `session.read failed: ${JSON.stringify(res.body)}`);

  const result = res.body.result;
  assert.equal(result.session.id, HUB_SESSION_ID);
  // Labelled by the one policy (baseOwnerName); this unnamed, host-less hub reads "Unnamed machine", never its id.
  const hubSelfLabel = require('@memda/shared/machine-owner-label').baseOwnerName({ instanceId: S.hubInstanceId });
  assert.equal(hubSelfLabel, 'Unnamed machine', 'this fixture leaves the hub unnamed');
  assert.equal(result.session.machine, hubSelfLabel, 'the machine that answered is named');
  assert.deepEqual(result.messages.map((message) => message.text), S.HUB_MESSAGES.map((message) => message.text));
  assert.deepEqual(result.messages.map((message) => message.role), ['user', 'assistant'], 'newest last');
  assert.equal(result.truncated, false);

  // The SAME read through the new resolver op — the hub answers its own session
  // and labels where it came from, over the real frame gate, the real auth context and the
  // real WS dispatch.
  const viaContext = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'session.context',
    args: { ref: `http://localhost:${S.hub.port}/index.html#session=${HUB_SESSION_ID}` },
  });
  assert.equal(viaContext.status, 200, `POST /api/hub-bridge/call: ${viaContext.status} ${viaContext.text.slice(0, 400)}`);
  assert.equal(viaContext.body.ok, true, `session.context failed: ${JSON.stringify(viaContext.body)}`);
  assert.equal(viaContext.body.result.location.source, 'local', 'the hub answered from its own disk');
  assert.equal(viaContext.body.result.location.machine_name, hubSelfLabel, 'the resolver labels its own machine the same way');
  assert.equal(viaContext.body.result.sessions[0].ctm_session_id, HUB_SESSION_ID);
  // session.context is the RAW resolver answer (session.read is the projected one), so the rows
  // still carry their `content` field.
  assert.deepEqual(
    viaContext.body.result.messages.map((message) => message.content),
    S.HUB_MESSAGES.map((message) => message.text),
  );

  // A bare uuid resolves the same way (the `#session=` wrapper is not what makes it work).
  const bare = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'session.read',
    args: { ref: HUB_SESSION_ID },
  });
  assert.equal(bare.body.ok, true, `bare uuid failed: ${JSON.stringify(bare.body)}`);
  assert.equal(bare.body.result.session.id, HUB_SESSION_ID);

  // And an id that is on no machine is a NAMED refusal, not an empty success.
  const missing = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'session.read',
    args: { ref: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
  });
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.error.code, 'session_not_found');
});

S.test('an explicit demand (a create forwarded to the box) opens and holds the hub\'s CONTROL link to it — trust+pairing alone dials nothing — and the box can exec on the hub by machine id', async (t) => {
  //  pairing: B shows a code, A redeems it. That is what puts the two hosts in ONE pool — the
  // precondition for the hub to be allowed to dial the box at all.
  const offer = await S.api(S.box, 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `POST /api/machine-pairing/offers on the box: ${offer.status} ${offer.text.slice(0, 400)}`);
  const code = String((offer.body && offer.body.code) || '');
  assert.ok(code, `the box minted a pairing code: ${offer.text.slice(0, 400)}`);
  const paired = await S.api(S.hub, 'POST', '/api/machines/pair', { code, url: S.box.url });
  assert.equal(paired.status, 201, `POST /api/machines/pair on the hub: ${paired.status} ${paired.text.slice(0, 400)}`);

  // "trust every machine" — the hub-side user (loopback) writes the policy, which is also the
  // mesh's reconcile trigger. Reconcile dials the ADMITTED population peers only, and an
  // unconfigured runtime admits nobody, so this write opens no link by itself.
  const trust = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { default: 'always' });
  assert.equal(trust.status, 200, `PUT /api/hub-bridge/trust: ${trust.status} ${trust.text.slice(0, 400)}`);
  assert.equal(trust.body.default, 'always');

  // The DEMAND: the caller session lives on the box and is mirrored on the hub — created
  // THROUGH the hub, which is what makes the hub open its CONTROL link to the box (a
  // successful forwarded create fires the catalog refresh, lib/remote-machine-create.js
  // `_refreshCatalog` -> fetchCatalog -> openLink). The `created` reply is the causal barrier that
  // proves the demand crossed; the hub's dial is fired at that same moment.
  const created = await S.createOnBox(t, S.liveCreateFrame({ id: 'mesh-caller-0000-0000-00000001' }), 'the box session that reaches the hub over the CONTROL link');
  assert.equal(created.frame.type, 'created', `the box created the caller session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, S.boxInstanceId, 'the create landed on the box');
  const callerSessionId = created.frame.id;

  // The link is there because of that demand — the hub registered itself on the box over the
  // CONTROL socket it just dialled. Nothing claims pairing or trust opened it.
  const status = await pwaitFor.waitForStatusOn(S.box, (body) => body.role === 'box' && body.hubs.length >= 1, 'the box registers the hub\'s demand-opened CONTROL link');
  assert.equal(status.hubs.length, 1, 'exactly one hub: the pool member that was demanded');
  assert.equal(status.hubs[0].hubInstanceId, S.hubInstanceId, 'the link is the hub that demanded it');
  assert.equal(status.hubs[0].connected, true);

  // The link is NOT a viewer link: closing the hub browser socket that carried the create does not
  // take it down — it lives under the normal 60 s idle close, with the demand's own catalog/bridge
  // user refcount, not the socket.
  created.ws.close();
  const afterClose = await pwaitFor.waitForStatusOn(S.box, (body) => body.role === 'box' && body.hubs.length === 1, 'the CONTROL link survives the browser closing');
  assert.equal(afterClose.hubs[0].connected, true);

  // The box runs a command ON the hub, naming it with `machine` (top-level, not an op arg).
  const res = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'exec',
    args: { command: 'hostname' },
    machine: S.hubInstanceId,
  });
  assert.equal(res.status, 200, `POST /api/hub-bridge/call: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.ok, true, `exec over the CONTROL link failed: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.result.exit_code, 0, `hostname exited 0: ${JSON.stringify(res.body.result)}`);
  assert.ok(String(res.body.result.stdout || '').trim(), 'the command ran on A and printed its hostname');

  // Box-to-box reach: `exec` is relayable,
  // so a name that is not a connected hub is RELAYED to the creator hub, which resolves it against
  // its machines registry — a miss is a NAMED `machine_unknown` that lists the pool members. Never a
  // local run, never a silent fallback to the one hub that happens to exist.
  const wrong = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'exec',
    args: { command: 'hostname' },
    machine: 'not-a-machine-in-this-pool',
  });
  assert.equal(wrong.status, 200);
  assert.equal(wrong.body.ok, false);
  assert.equal(wrong.body.error.code, 'machine_unknown');
  assert.match(wrong.body.error.message, /no pool member matches 'not-a-machine-in-this-pool'/);
});

S.test('the hub-side grant surface takes the loopback user and refuses the box\'s peer bearer', async () => {
  // The user (loopback) is the ONLY principal that may read or mint a grant.
  const listed = await S.api(S.hub, 'GET', '/api/hub-bridge/grants');
  assert.equal(listed.status, 200, `GET /api/hub-bridge/grants: ${listed.status} ${listed.text.slice(0, 400)}`);
  assert.ok(Array.isArray(listed.body.grants) && Array.isArray(listed.body.pending));

  const minted = await S.api(S.hub, 'POST', '/api/hub-bridge/grants', {
    machineId: S.boxInstanceId,
    callerSessionId: 'grant-caller',
    tier: 'read',
    ttlSec: 120,
  });
  assert.equal(minted.status, 200, `POST /api/hub-bridge/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  assert.equal(minted.body.ok, true);
  assert.equal(minted.body.grant.tier, 'read');

  // The SAME act through the BOX's peer bearer: the row deliberately carries NO `peerControl`, so
  // the machine that is being granted can never grant itself.
  const asPeer = await S.apiWithHeaders(S.hub, 'POST', '/api/hub-bridge/grants', {
    machineId: S.boxInstanceId,
    callerSessionId: 'peer-caller',
    tier: 'exec',
  }, { Authorization: `Bearer ${S.boxPeerToken}`, 'X-CTM-Sync-Peer': S.BOX_TAG });
  assert.equal(asPeer.status, 403, `a peer bearer must not mint a grant: ${asPeer.status} ${asPeer.text.slice(0, 300)}`);
  assert.equal(asPeer.body.error, 'insufficient_scope');

  const after = await S.api(S.hub, 'GET', '/api/hub-bridge/grants');
  assert.deepEqual(after.body.grants.map((grant) => grant.callerSessionId), ['grant-caller'], 'the refused mint left no row');

  // The trust policy write validates its values; the audit read answers.
  const trust = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { machines: { [S.boxInstanceId]: 'ask' } });
  assert.equal(trust.status, 200, `PUT /api/hub-bridge/trust: ${trust.status} ${trust.text.slice(0, 400)}`);
  assert.equal(trust.body.machines[S.boxInstanceId], 'ask');
  const badTrust = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { machines: { [S.boxInstanceId]: 'sometimes' } });
  assert.equal(badTrust.status, 400);
  assert.equal(badTrust.body.error.code, 'trust_value_invalid');

  const audit = await S.api(S.hub, 'GET', '/api/hub-bridge/audit');
  assert.equal(audit.status, 200, `GET /api/hub-bridge/audit: ${audit.status} ${audit.text.slice(0, 400)}`);
  assert.ok(Array.isArray(audit.body.entries));

  const revoked = await S.api(S.hub, 'DELETE', '/api/hub-bridge/grants', { machineId: S.boxInstanceId, callerSessionId: 'grant-caller' });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.removed, 1);
});

/**
 * The whole point of the '*' scope — a box running N delegated workers raises N asks, and ONE answer from
 * the hub must settle all of them for a bounded time.
 *
 * It runs AFTER on purpose: that test leaves this box pinned at trust 'ask' (so the pass below
 * cannot come from machine trust), and has already put the two hosts in one pool. The op
 * is `fs.read` (tier 'read'), the same gated op family the file already drives with `exec`.
 * Everything it changes is reset before it returns.
 */
S.test('one "*" read grant from the hub lets two different box sessions run a read op, then is revoked', async (t) => {
  // Trust state in force: set the pool default to 'always', pinned THIS box to 'ask'.
  // Re-assert the box's own row so a pass here can only come from the grant.
  const pinned = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { machines: { [S.boxInstanceId]: 'ask' } });
  assert.equal(pinned.status, 200, `PUT /api/hub-bridge/trust: ${pinned.status} ${pinned.text.slice(0, 400)}`);
  assert.equal(pinned.body.machines[S.boxInstanceId], 'ask', 'the box is NOT trusted: only a grant can allow the ops below');

  // Two DIFFERENT sessions of the box, each created through the hub relay so the hub mirrors both
  // (ownership is per caller session — that is exactly why N workers raise N asks).
  const first = await S.createOnBox(t, S.liveCreateFrame({ id: 'star-caller-a-0000-0000-000001' }), 'the box\'s first "*"-grant caller');
  assert.equal(first.frame.type, 'created', `the box created the first caller: ${JSON.stringify(first.frame)}`);
  const second = await S.createOnBox(t, S.liveCreateFrame({ id: 'star-caller-b-0000-0000-000002' }), 'the box\'s second "*"-grant caller');
  assert.equal(second.frame.type, 'created', `the box created the second caller: ${JSON.stringify(second.frame)}`);
  const callers = [first.frame.id, second.frame.id];
  assert.notEqual(callers[0], callers[1], 'two genuinely different caller sessions');
  const readArgs = { path: S.__filename };

  // Ungranted, the FIRST session's read is an ask — the refusal the user answers below.
  const refused = await S.api(S.box, 'POST', '/api/hub-bridge/call', { callerSessionId: callers[0], op: 'fs.read', args: readArgs });
  assert.equal(refused.status, 200, `a bridge refusal is data with HTTP 200: ${refused.status} ${refused.text.slice(0, 400)}`);
  assert.equal(refused.body.ok, false, `fs.read must be refused while ungranted: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error.code, 'hub_grant_required');
  assert.equal(refused.body.error.tier, 'read');

  // ONE answer from the hub user, machine-scoped and bounded.
  const minted = await S.api(S.hub, 'POST', '/api/hub-bridge/grants', {
    machineId: S.boxInstanceId,
    callerSessionId: '*',
    tier: 'read',
    ttlSec: 3600,
  });
  assert.equal(minted.status, 200, `POST /api/hub-bridge/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  assert.equal(minted.body.ok, true);
  assert.equal(minted.body.grant.scope, 'machine', 'the sentinel caller is machine scope');
  assert.equal(minted.body.grant.always, false, 'this one is the 1-hour kind');
  assert.equal(minted.body.grant.ttlSec, 3600);

  // The ask it answered is already gone (one cleared frame, nothing left pending on the hub).
  const listed = await S.api(S.hub, 'GET', '/api/hub-bridge/grants');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.pending, [], 'the "*" grant cleared the box\'s open ask');
  assert.deepEqual(listed.body.grants.map((grant) => [grant.callerSessionId, grant.scope, grant.tier]), [['*', 'machine', 'read']]);

  // BOTH sessions now run the read op — over the real HTTP gate, the real auth context, the real
  // router, the real WS dispatch and the real access decision on the hub.
  for (const callerSessionId of callers) {
    const res = await S.api(S.box, 'POST', '/api/hub-bridge/call', { callerSessionId, op: 'fs.read', args: readArgs });
    assert.equal(res.status, 200, `POST /api/hub-bridge/call: ${res.status} ${res.text.slice(0, 400)}`);
    assert.equal(res.body.ok, true, `fs.read for ${callerSessionId} failed: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.result.path, S.__filename, 'the hub read the file the caller named');
    assert.ok(Array.isArray(res.body.result.lines) && res.body.result.lines.length > 0, 'and returned its first lines');
  }

  // Reset what this test changed: the grant, then the trust pin it re-asserted.
  const revoked = await S.api(S.hub, 'DELETE', '/api/hub-bridge/grants', { machineId: S.boxInstanceId, callerSessionId: '*' });
  assert.equal(revoked.status, 200, `DELETE /api/hub-bridge/grants: ${revoked.status} ${revoked.text.slice(0, 400)}`);
  assert.equal(revoked.body.removed, 1);
  const afterRevoke = await S.api(S.hub, 'GET', '/api/hub-bridge/grants');
  assert.deepEqual(afterRevoke.body.grants, [], 'nothing is left granted');
  const unpinned = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { machines: { [S.boxInstanceId]: 'ask' } });
  assert.equal(unpinned.status, 200);
  assert.equal(unpinned.body.machines[S.boxInstanceId], 'ask');
});

/**
 * The whole path with REAL processes — an agent on box A names box B, the hub routes it, and B is the one that runs it.
 *
 *  A -> POST /api/hub-bridge/call { op:'fs.list', machine:'Box A B' }
 *            -> A relays `relay.fs.list` to H over H's CONTROL link
 *            -> H resolves the name, decides the PAIR trust, forwards to B's POST /api/hub-bridge/relay
 *            -> B runs it under its OWN gate, on the relay lane, and audits it (machineId A).
 *          Then the negative: H trusts B 'never' -> `hub_bridge_denied`, and B's audit gains no row.
 *  A -> `session.read` with an 8-hex prefix of a session that lives on B resolves to that
 *          session and is labelled with B's machine name.
 *
 * It runs AFTER the pool setup (which put A in H's pool) and BEFORE the hub shutdown. The trust state it
 * needs for A is re-asserted here rather than inherited.
 */
S.test('box A relays fs.list to box B through the hub and resolves a B-side session by 8-hex prefix', async (t) => {
  // --- boot the third instance (B) -------------------------------------------------------------
  S.boxBDir = path.join(S.tmpRoot, 'box-b');
  fs.mkdirSync(S.boxBDir, { recursive: true });
  S.boxB = await S.startServer({
    dataDir: S.boxBDir,
    // B's own tag in both places the peer credential is read from: its identity (the manifest id,
    // And the token map it authenticates inbound peers with.
    // Same own-URL seam as A and H above: without a dial URL of its own this host could not be a
    // pairing source either.
    env: (port, url) => ({
      ...S.hostEnv(BOX_B_TAG),
      CTM_SYNC_PEER_TOKENS: `${S.PEER_TOKENS},${BOX_B_TAG}=box-b-peer-token`,
      CTM_CANONICAL_PUBLIC_ORIGIN: url,
    }),
    readyTimeoutMs: S.HANG_GUARD_MS,
  });
  S.boxBInstanceId = await S.readInstanceId(S.boxB);
  assert.notEqual(S.boxBInstanceId, S.boxInstanceId, 'B is a third, genuinely distinct machine');

  // The operator label is machine-owned and is what H's registry row (and the relay target)
  // carries. Written BEFORE the pairing, because the join is what snapshots it onto H's row.
  const namedB = await S.api(S.boxB, 'POST', '/api/machine-self', { displayName: BOX_B_DISPLAY });
  assert.equal(namedB.status, 200, `POST /api/machine-self on B: ${namedB.status} ${namedB.text.slice(0, 300)}`);
  assert.equal(namedB.body.self.displayName, BOX_B_DISPLAY);

  //  pairing: B shows a code, H redeems it — that is what puts B in H's pool.
  const offerB = await S.api(S.boxB, 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offerB.status, 201, `POST /api/machine-pairing/offers on B: ${offerB.status} ${offerB.text.slice(0, 400)}`);
  const codeB = String((offerB.body && offerB.body.code) || '');
  assert.ok(codeB, `B minted a pairing code: ${offerB.text.slice(0, 400)}`);
  const pairedB = await S.api(S.hub, 'POST', '/api/machines/pair', { code: codeB, url: S.boxB.url });
  assert.equal(pairedB.status, 201, `POST /api/machines/pair on H: ${pairedB.status} ${pairedB.text.slice(0, 400)}`);
  assert.equal(pairedB.body.machine.instanceId, S.boxBInstanceId, 'H pinned B\'s own minted identity');

  // The REAL pin, exactly as before() pins A: the manifest probe is the identity, and it is
  // what records the row `reachable`. The demand below reaches B through the registry row this pin
  // writes (lib/remote-machine-create.js resolves `machine` against it), and the catalog fetch that
  // dials the CONTROL link refuses a row whose health is not 'reachable' — so without this pin the
  // demand is refused and no link is ever opened.
  const pinnedB = await S.api(S.hub, 'POST', '/api/machines', { url: S.boxB.url, displayName: BOX_B_DISPLAY });
  assert.equal(pinnedB.status, 200, `POST /api/machines on H for B: ${pinnedB.status} ${pinnedB.text.slice(0, 400)}`);
  assert.equal(pinnedB.body.machine.instanceId, S.boxBInstanceId);
  assert.equal(pinnedB.body.machine.displayName, BOX_B_DISPLAY, 'the pin snapshot is B\'s own operator label');
  assert.equal(pinnedB.body.machine.health, 'reachable');

  // Both members 'always' on H, so the PAIR policy the relay below consults is derived
  // 'always' with no ask. This write is also the mesh's reconcile trigger, but reconcile dials
  // the ADMITTED population peers only — an unconfigured runtime admits nobody — so it opens neither
  // of the links this test needs. Those come from the two explicit demands below.
  const trust = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', {
    machines: { [S.boxInstanceId]: 'always', [S.boxBInstanceId]: 'always' },
  });
  assert.equal(trust.status, 200, `PUT /api/hub-bridge/trust: ${trust.status} ${trust.text.slice(0, 400)}`);
  assert.equal(trust.body.machines[S.boxInstanceId], 'always');
  assert.equal(trust.body.machines[S.boxBInstanceId], 'always');

  // DEMAND 1 — A: the caller session is created THROUGH H (the standard create frame a hub browser
  // sends), so H resolves A's row and fetches A's catalog over A's CONTROL link. It lives on A and is
  // mirrored on H (H owns the caller by the LINK, not the body).
  const created = await S.createOnBox(t, S.liveCreateFrame({ id: 'relay-caller-0000-0000-0000001' }), 'the A-side caller session H mirrors');
  assert.equal(created.frame.type, 'created', `A created the caller session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, S.boxInstanceId, 'the caller session lives on A');
  const callerSessionId = created.frame.id;

  // DEMAND 2 — B: ONE explicit demand, through the SAME existing peer-demand path (a standard create
  // frame naming B, forwarded by H) — never an internal handler, a fake admission or a test hook. The
  // `created` reply is the barrier that proves the demand crossed; H's dial is fired at that moment.
  // The browser socket is closed right after it: the demand is on record, and the socket is not what
  // holds the link.
  const demandB = await S.createOnBox(t, {
    ...S.liveCreateFrame({ id: 'b-catalog-demand-0000-0000-0001', label: 'box-B catalog demand' }),
    machine: S.boxBInstanceId,
  }, 'the explicit demand for B that opens H\'s CONTROL link');
  assert.equal(demandB.frame.type, 'created', `B created the demand session: ${JSON.stringify(demandB.frame)}`);
  assert.equal(demandB.frame.machine, S.boxBInstanceId, 'the demand landed on B');
  demandB.ws.close();

  // Each box registered H's own demand-opened CONTROL link; the boxes see exactly one hub, and it is H.
  const statusA = await pwaitFor.waitForStatusOn(S.box, (body) => body.role === 'box' && body.hubs.length === 1, 'A registers H\'s CONTROL link');
  assert.equal(statusA.hubs[0].hubInstanceId, S.hubInstanceId);
  assert.equal(statusA.hubs[0].connected, true);
  const statusB = await pwaitFor.waitForStatusOn(S.boxB, (body) => body.role === 'box' && body.hubs.length === 1, 'B registers H\'s CONTROL link');
  assert.equal(statusB.hubs[0].hubInstanceId, S.hubInstanceId);
  assert.equal(statusB.hubs[0].connected, true);

  // B must be able to PROVE H on the relay dial, and must know H COORDINATES it — the two facts
  // lib/api/hub-bridge.js `handleRelay` needs to accept a frame whose actor is A while the
  // proven caller is H. Neither comes from the pairing (see the two helpers): the pairing writes a row
  // with no key and pins no coordinator.
  const hubMemberKey = await S.manifestMemberKey(S.hub);
  await S.pushRosterWithKeys(S.boxB, S.boxBDir, S.hubInstanceId, {
    [S.hubInstanceId]: { memberKey: hubMemberKey, relayOrigins: [] },
  });
  await S.pinCoordinator(S.boxB, S.boxBInstanceId, S.hubInstanceId, 'B names the hub it dials as its pool coordinator');

  // A file that exists only inside B's data dir: an answer naming it can only have been produced by B.
  fs.writeFileSync(path.join(S.boxBDir, B_MARKER_NAME), 'box-B marker\n');

  // A names B, and B runs the op ------------------------------------------------
  // One-authority (the regression guard): the TARGET runs its OWN gate on the relay
  // lane. H's pair policy is already 'always' and B has no trust file, so the FIRST relay is refused
  // ON B (a full structured refusal, never a hub-side one) and nothing runs there.
  const refused = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'fs.list',
    args: { path: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(refused.status, 200, 'a bridge refusal is data with HTTP 200');
  assert.equal(refused.body.ok, false, `B's own gate must refuse it first: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error.code, 'hub_grant_required');
  assert.equal(refused.body.error.servingMachine, S.boxBInstanceId, 'the refusal names B as the serving machine');
  assert.equal(refused.body.error.callerMachine, S.boxInstanceId, 'and A as the caller');
  assert.equal(refused.body.error.tier, 'read');
  assert.equal(pwaitFor.readAuditRows(S.boxBDir).filter((row) => row.kind === undefined && row.ok === true).length, 0, 'a refused relay never RUNS on B — only an EXECUTED row (no `kind`) counts, never a lifecycle row');

  // B's OWN ask, on B's OWN inbox surface — the row the owner answers, on the machine that would run it.
  const bInbox = await S.api(S.boxB, 'GET', '/api/hub-bridge/grants');
  const bAsk = bInbox.body.pending.find((row) => row.machineId === S.boxInstanceId && row.callerSessionId === callerSessionId);
  assert.deepEqual(
    [bInbox.status, bAsk && bAsk.tier, bAsk && bAsk.lane, bAsk && bAsk.id],
    [200, 'read', 'relay', refused.body.error.pendingId],
  );

  // ONE Allow, minted ON B (the machine that does the work is the one that consents).
  const bAllow = await S.api(S.boxB, 'POST', '/api/hub-bridge/grants', {
    machineId: S.boxInstanceId,
    callerSessionId,
    tier: 'read',
    ttlSec: 3600,
  });

  const relayed = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'fs.list',
    args: { path: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(relayed.status, 200, `POST /api/hub-bridge/call: ${relayed.status} ${relayed.text.slice(0, 400)}`);
  assert.equal(relayed.body.ok, true, `the relayed fs.list failed: ${JSON.stringify(relayed.body)}`);
  assert.equal(relayed.body.result.path, S.boxBDir, 'B listed the directory the caller named');
  assert.ok(
    relayed.body.result.entries.some((entry) => entry.name === B_MARKER_NAME),
    `the listing is B's: ${JSON.stringify(relayed.body.result.entries)}`,
  );

  // B's OWN record: the run names A as the machine, B's own decision in `via`, and the lane.
  const bRow = await S.waitFor(
    () => pwaitFor.auditRow(S.boxBDir, (row) => row.op === 'fs.list' && row.machineId === S.boxInstanceId && row.ok === true),
    { timeoutMs: Math.min(S.HANG_GUARD_MS, 30000), intervalMs: 100, label: 'B writes its own relay audit row' },
  );
  assert.equal(bRow.via, 'grant', 'B names the Allow that admitted A, not the hub that relayed it');
  assert.equal(bRow.lane, 'relay', 'the row is marked as the relay lane');
  assert.equal(bRow.callerSessionId, callerSessionId);

  // H's record: the hub row names the TARGET it forwarded to, and the relay op. The box resolved
  // the caller's `machine:'Box A B'` to ONE instance id first, so `target` is B's instance id.
  const hRow = await S.waitFor(
    () => pwaitFor.auditRow(S.hubDir, (row) => row.op === 'relay.fs.list' && row.machineId === S.boxInstanceId && row.ok === true),
    { timeoutMs: Math.min(S.HANG_GUARD_MS, 30000), intervalMs: 100, label: 'H writes its relay audit row' },
  );
  assert.equal(hRow.target, S.boxBInstanceId, 'H names the machine it forwarded to (its canonical instance id)');
  assert.equal(hRow.via, 'trust', 'the pair policy derived from both members being trusted');
  assert.equal(hRow.ok, true, `H audited a successful relay: ${JSON.stringify(hRow)}`);

  // Negative: a `never` on the target denies, and B never hears about it -----------
  const pinnedNever = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { machines: { [S.boxBInstanceId]: 'never' } });
  assert.equal(pinnedNever.status, 200, `PUT /api/hub-bridge/trust: ${pinnedNever.status} ${pinnedNever.text.slice(0, 400)}`);
  assert.equal(pinnedNever.body.machines[S.boxBInstanceId], 'never');
  const rowsBeforeDenial = pwaitFor.readAuditRows(S.boxBDir);

  const denied = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'fs.list',
    args: { path: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(denied.status, 200, 'a bridge refusal is data with HTTP 200');
  assert.equal(denied.body.ok, false, `a 'never' target must be refused: ${JSON.stringify(denied.body)}`);
  assert.equal(denied.body.error.code, 'hub_bridge_denied');
  // The refusal happened on H, before any forward: B ran nothing and wrote nothing.
  assert.deepEqual(pwaitFor.readAuditRows(S.boxBDir), rowsBeforeDenial, 'a denied relay never reaches B, so B audits nothing new');

  // Restore the pair policy (the relay below is judged on it again). This write is not what
  // holds a link — the CONTROL link H reads B's sessions through is the demand-opened one, and the
  // create below refreshes that listing itself.
  const restored = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { machines: { [S.boxBInstanceId]: 'always' } });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.machines[S.boxBInstanceId], 'always');

  // An 8-hex prefix of a session that lives on B resolves from A -----------------
  const createdB = await S.createOnBox(t, {
    ...S.liveCreateFrame({ id: B_SESSION_ID, label: 'box-B session' }),
    machine: S.boxBInstanceId,
  }, 'the B-side session H mirrors');
  assert.equal(createdB.frame.type, 'created', `B created its session: ${JSON.stringify(createdB.frame)}`);
  assert.equal(createdB.frame.machine, S.boxBInstanceId, 'the target session lives on B');

  // The prefix resolves over the LISTED sessions. The hub's refresh after the create is
  // fire-and-forget, so poll the real call until the listing is there — never a sleep.
  const read = await S.waitFor(async () => {
    const res = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
      callerSessionId,
      op: 'session.read',
      args: { ref: S.B_SESSION_PREFIX },
    });
    return res.status === 200 && res.body && res.body.ok === true ? res.body : false;
  }, { timeoutMs: Math.min(S.HANG_GUARD_MS, 30000), intervalMs: 250, label: 'H lists B\'s session and resolves its 8-hex prefix' });
  assert.equal(read.result.session.id, B_SESSION_ID, 'the prefix resolved to the full B-side session id');
  assert.equal(read.result.session.machine, BOX_B_DISPLAY, 'the answer is labelled with the machine that answered (B)');
});

/**
 * The OTHER direction of the SAME relay — a session that lives ON THE HUB H runs an op on a pool member
 * H dials. H has no hub of its own, so a `machine` naming one of H's OWN enabled registry rows is the
 * LOCAL-ORIGIN lane (lib/hub-bridge-box.js `_selectAndSend`): H checks the caller is a session ON H
 *  and forwards the op to B over the EXISTING peer HTTP leg.
 * The relay op registry (lib/hub-bridge-relay-ops.js) makes this SELF-brokered lane SKIP H's own pair gate — H
 * gating itself would only split the grant key — so B's OWN gate is the one authority: it decides under
 * the actor key H (its trust for H is the trust file's `default` 'ask') and runs the op under its grant.
 *
 *  H's status names the members it dials (A and B), never itself.
 *  no `machine` on a machine with local members is refused `machine_required`, naming them.
 *  with B's trust for H at 'ask' the call is `hub_grant_required` (tier read, pendingId) —
 *          raised by B, and B audits its own refusal row.
 *  after ONE grant on B (keyed by the actor H and the brokered session) the call runs on B,
 *          and BOTH ends audit it (B `via:grant`, H `local-origin`); an `exec` grant runs a REAL command.
 *  B's own trust for H set to 'never' vetoes the run (`relay_denied_by_target`), no new row.
 *  a caller session H only MIRRORS from A is not a session on H: `caller_session_not_on_machine`.
 *  an op the relay lane does not carry is `op_not_relayable` — never a local run.
 *
 * It runs AFTER the earlier pairing (which booted B, paired it into H's pool and left H's
 * trust default at 'always') and BEFORE the hub shutdown; every socket it opens is closed by `t.after`.
 */
S.test('pool-exec: a session on the hub runs fs.list/exec on box B by name, under the owner\'s Allow on B, and B can veto', async (t) => {
  // The H -> B pair governs the relay, and the actor is H itself. Pin H's own row AND the
  // explicit pair entry to 'ask'. This makes H's SELF-brokered lane skip its own pair gate
  // and forward to B, so the refusal comes from B's gate — B's trust for H is still the fresh trust
  // file's `default` 'ask', which is what raises the ask (the pair entry is what a non-self broker reads).
  const pairKey = `${S.hubInstanceId}->${S.boxBInstanceId}`;
  const pinnedAsk = await S.api(S.hub, 'PUT', '/api/hub-bridge/trust', { machines: { [S.hubInstanceId]: 'ask', [pairKey]: 'ask' } });
  assert.equal(pinnedAsk.status, 200, `PUT /api/hub-bridge/trust: ${pinnedAsk.status} ${pinnedAsk.text.slice(0, 400)}`);
  assert.equal(pinnedAsk.body.machines[S.hubInstanceId], 'ask');
  assert.equal(pinnedAsk.body.machines[pairKey], 'ask', 'the pair entry is what keeps the derived value from being the default');

  // The caller must be a session ON this machine. A standard browser create frame with NO
  // `machine` field spawns `/bin/cat` locally on H and writes H's own startup-task row — the row the
  // local-origin branch reads as its only proof the caller lives here.
  const hubSocket = await S.openHubSocket(t);
  const localCreated = await S.createOnBox(t, {
    ...S.liveCreateFrame({ id: 'hub-local-caller-0000-0000-000001', label: 'hub-local caller' }),
    machine: undefined,
  }, 'H creates the hub-local caller session', hubSocket);
  assert.equal(localCreated.frame.type, 'created', `H created the hub-local caller: ${JSON.stringify(localCreated.frame)}`);
  const hubLocalSessionId = localCreated.frame.id;
  // The lane runs RIGHT after `created`, with no wait for H's row. The create reply
  // races its own fire-and-forget startup-task write (provider-process.js `_startupPersistence`);
  // the lane's proof awaits that SAME in-flight write, so a brand-new session is never refused
  // `caller_session_not_on_machine`.
  const asked = await S.api(S.hub, 'POST', '/api/hub-bridge/call', {
    callerSessionId: hubLocalSessionId,
    op: 'fs.list',
    args: { path: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(asked.status, 200, `POST /api/hub-bridge/call: ${asked.status} ${asked.text.slice(0, 400)}`);
  assert.equal(asked.body.ok, false, `an ungranted pair must ask first: ${JSON.stringify(asked.body)}`);
  assert.equal(asked.body.error.code, 'hub_grant_required');
  assert.equal(asked.body.error.tier, 'read');
  assert.ok(asked.body.error.pendingId, `the ask names its pending row: ${JSON.stringify(asked.body.error)}`);
  // H skips its own pair gate and FORWARDS — the ask is raised and audited by B's own gate.
  const bAsk = await S.waitFor(
    () => pwaitFor.auditRow(S.boxBDir, (row) => row.kind === 'refusal' && row.code === 'hub_grant_required'
      && row.machineId === S.hubInstanceId && row.callerSessionId === hubLocalSessionId),
    { timeoutMs: Math.min(S.HANG_GUARD_MS, 30000), intervalMs: 100, label: 'B audits its own refusal of the relayed ask' },
  );
  assert.equal(bAsk.op, 'fs.list', `B refused the relayed fs.list, not another call: ${JSON.stringify(bAsk)}`);
  assert.equal(bAsk.tier, 'read');
  assert.equal(bAsk.ok, false);
  assert.ok(!pwaitFor.readAuditRows(S.boxBDir).some((row) => row.callerSessionId === hubLocalSessionId && row.ok === true),
    'B never ran the ungranted call, so no success row names this session');

  // H's own status names the machines it DIALS — A and B — and never itself.
  const status = await S.api(S.hub, 'GET', '/api/hub-bridge/status');
  assert.equal(status.status, 200, `GET /api/hub-bridge/status: ${status.status} ${status.text.slice(0, 400)}`);
  const memberIds = status.body.members.map((member) => member.instanceId);
  assert.ok(memberIds.includes(S.boxBInstanceId), `H lists B among its members: ${JSON.stringify(status.body.members)}`);
  assert.ok(status.body.members.some((member) => member.displayName === BOX_B_DISPLAY), 'H lists B under its operator label');
  assert.ok(!memberIds.includes(S.hubInstanceId), 'H never lists itself');

  // A bare call on a machine with no hub of its own but WITH local members is refused,
  // and the refusal names them — the caller can pass `machine` in one shot.
  const noMachine = await S.api(S.hub, 'POST', '/api/hub-bridge/call', { callerSessionId: hubLocalSessionId, op: 'fs.list' });
  assert.equal(noMachine.status, 200, 'a bridge refusal is data with HTTP 200');
  assert.equal(noMachine.body.ok, false, `a call with no 'machine' must be refused: ${JSON.stringify(noMachine.body)}`);
  assert.equal(noMachine.body.error.code, 'machine_required');
  assert.ok(noMachine.body.error.members.includes(BOX_B_DISPLAY), `the refusal names the members: ${JSON.stringify(noMachine.body.error)}`);

  // The old H-side pair form is now UNREACHABLE (the self-broker rule): H raises
  // no pair ask for its own call, so a hand-minted pair grant has no pending row to match and is
  // refused `grant_key_unmatchable` before any write — proving the old shape cannot silently mint.
  const unmatchable = await S.api(S.hub, 'POST', '/api/hub-bridge/grants', {
    machineId: pairKey,
    callerSessionId: hubLocalSessionId,
    tier: 'read',
    ttlSec: 120,
  });
  assert.equal(unmatchable.status, 400, `a hand-minted pair grant with no ask behind it must be refused: ${unmatchable.text.slice(0, 200)}`);
  assert.equal(unmatchable.body.error.code, 'grant_key_unmatchable', 'H raises no pair ask for its own call any more');

  // Granted: H forwards, so the ask lives on B and the owner answers THERE.
  const readGrant = await S.api(S.boxB, 'POST', '/api/hub-bridge/grants', {
    machineId: S.hubInstanceId,
    callerSessionId: hubLocalSessionId,
    tier: 'read',
    ttlSec: 120,
  });
  assert.equal(readGrant.status, 200, `POST /api/hub-bridge/grants on B: ${readGrant.status} ${readGrant.text.slice(0, 400)}`);
  assert.equal(readGrant.body.ok, true, `the grant did not mint: ${readGrant.text.slice(0, 400)}`);
  assert.equal(readGrant.body.grant.machineId, S.hubInstanceId, 'B keys the grant by the actor machine whose gate asked');
  assert.equal(readGrant.body.grant.callerSessionId, hubLocalSessionId);

  const relayed = await S.api(S.hub, 'POST', '/api/hub-bridge/call', {
    callerSessionId: hubLocalSessionId,
    op: 'fs.list',
    args: { path: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(relayed.status, 200, `POST /api/hub-bridge/call: ${relayed.status} ${relayed.text.slice(0, 400)}`);
  assert.equal(relayed.body.ok, true, `the hub-origin relay failed: ${JSON.stringify(relayed.body)}`);
  assert.equal(relayed.body.result.path, S.boxBDir, 'B listed the directory the caller named');
  assert.ok(
    relayed.body.result.entries.some((entry) => entry.name === B_MARKER_NAME),
    `the listing is B's: ${JSON.stringify(relayed.body.result.entries)}`,
  );

  // B's OWN record: the refusal is ALSO a row here, so take the success (`ok:true`, `lane:relay`).
  const bRow = await S.waitFor(
    () => pwaitFor.auditRow(S.boxBDir, (row) => row.op === 'fs.list' && row.machineId === S.hubInstanceId
      && row.callerSessionId === hubLocalSessionId && row.ok === true && row.lane === 'relay'),
    { timeoutMs: Math.min(S.HANG_GUARD_MS, 30000), intervalMs: 100, label: 'B writes its own relay audit row for the hub-origin run' },
  );
  assert.equal(bRow.via, 'grant', 'B names the grant that admitted H');
  assert.equal(bRow.ok, true, `B audited a successful run: ${JSON.stringify(bRow)}`);

  // H's record: the LOCAL-ORIGIN run, named by the relay op and the target it forwarded to.
  const hRow = await S.waitFor(
    () => pwaitFor.auditRow(S.hubDir, (row) => row.op === 'relay.fs.list' && row.machineId === S.hubInstanceId
      && row.callerSessionId === hubLocalSessionId && row.ok === true),
    { timeoutMs: Math.min(S.HANG_GUARD_MS, 30000), intervalMs: 100, label: 'H writes its own local-origin audit row' },
  );
  // The local-origin lane resolves the typed name to the member's INSTANCE ID before runLocalOp.
  assert.equal(hRow.target, S.boxBInstanceId, 'H names the machine it forwarded to');
  assert.equal(hRow.via, 'local-origin', 'H ran the relay op locally, as the pool member origin');

  // Exec: no exec grant yet (the read grant covers `read` only), so B's own gate asks; the owner
  // then answers with an exec grant ON B and the relay runs a REAL command on B.
  const execAsked = await S.api(S.hub, 'POST', '/api/hub-bridge/call', {
    callerSessionId: hubLocalSessionId,
    op: 'exec',
    args: { command: 'pwd', cwd: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(execAsked.status, 200, `POST /api/hub-bridge/call: ${execAsked.status} ${execAsked.text.slice(0, 400)}`);
  assert.equal(execAsked.body.ok, false, `an ungranted exec must ask first: ${JSON.stringify(execAsked.body)}`);
  assert.equal(execAsked.body.error.code, 'hub_grant_required');
  assert.equal(execAsked.body.error.tier, 'exec');

  const execGrant = await S.api(S.boxB, 'POST', '/api/hub-bridge/grants', {
    machineId: S.hubInstanceId,
    callerSessionId: hubLocalSessionId,
    tier: 'exec',
    ttlSec: 120,
  });
  assert.equal(execGrant.status, 200, `POST /api/hub-bridge/grants on B: ${execGrant.status} ${execGrant.text.slice(0, 400)}`);
  assert.equal(execGrant.body.grant.tier, 'exec');

  const executed = await S.api(S.hub, 'POST', '/api/hub-bridge/call', {
    callerSessionId: hubLocalSessionId,
    op: 'exec',
    args: { command: 'pwd', cwd: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(executed.status, 200, `POST /api/hub-bridge/call: ${executed.status} ${executed.text.slice(0, 400)}`);
  assert.equal(executed.body.ok, true, `the hub-origin exec failed: ${JSON.stringify(executed.body)}`);
  assert.equal(executed.body.result.exit_code, 0, `pwd exited 0: ${JSON.stringify(executed.body.result)}`);
  assert.equal(
    fs.realpathSync(String(executed.body.result.stdout || '').trim()),
    fs.realpathSync(S.boxBDir),
    'the command really ran in B\'s directory',
  );

  // B's OWN veto — its trust for the actor H is 'never', so the op never runs there.
  const vetoed = await S.api(S.boxB, 'PUT', '/api/hub-bridge/trust', { machines: { [S.hubInstanceId]: 'never' } });
  assert.equal(vetoed.status, 200, `PUT /api/hub-bridge/trust on B: ${vetoed.status} ${vetoed.text.slice(0, 400)}`);
  assert.equal(vetoed.body.machines[S.hubInstanceId], 'never');
  const bRowsBeforeVeto = pwaitFor.readAuditRows(S.boxBDir);

  const denied = await S.api(S.hub, 'POST', '/api/hub-bridge/call', {
    callerSessionId: hubLocalSessionId,
    op: 'fs.list',
    args: { path: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(denied.status, 200, 'a bridge refusal is data with HTTP 200');
  assert.equal(denied.body.ok, false, `B's 'never' must veto the run: ${JSON.stringify(denied.body)}`);
  assert.equal(denied.body.error.code, 'relay_denied_by_target');
  assert.deepEqual(pwaitFor.readAuditRows(S.boxBDir), bRowsBeforeVeto, 'a vetoed relay never runs on B, so B audits nothing new');

  const restoredB = await S.api(S.boxB, 'PUT', '/api/hub-bridge/trust', { machines: { [S.hubInstanceId]: 'ask' } });
  assert.equal(restoredB.status, 200, `PUT /api/hub-bridge/trust on B: ${restoredB.status} ${restoredB.text.slice(0, 400)}`);
  assert.equal(restoredB.body.machines[S.hubInstanceId], 'ask', 'B\'s trust is put back');

  // A session H only MIRRORS from A is not a session ON H — the local-origin lane
  // refuses before it relays anything, even though the pair above is granted.
  const mirrored = await S.createOnBox(t, S.liveCreateFrame({ id: 'mirrored-caller-0000-0000-000001' }), 'the A-side session H only mirrors');
  assert.equal(mirrored.frame.type, 'created', `A created the mirrored caller: ${JSON.stringify(mirrored.frame)}`);
  assert.equal(mirrored.frame.machine, S.boxInstanceId, 'the mirrored session lives on A, not H');
  const notLocal = await S.api(S.hub, 'POST', '/api/hub-bridge/call', {
    callerSessionId: mirrored.frame.id,
    op: 'fs.list',
    args: { path: S.boxBDir },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(notLocal.status, 200, 'a bridge refusal is data with HTTP 200');
  assert.equal(notLocal.body.ok, false, `a mirrored session is not a session on H: ${JSON.stringify(notLocal.body)}`);
  assert.equal(notLocal.body.error.code, 'caller_session_not_on_machine');

  // An op the relay lane does not carry is a NAMED refusal — never a local run. `session.context`
  // is the example: unlike `session.read`, the raw resolver answer stays out.
  const notRelayable = await S.api(S.hub, 'POST', '/api/hub-bridge/call', {
    callerSessionId: hubLocalSessionId,
    op: 'session.context',
    args: { ref: HUB_SESSION_ID },
    machine: BOX_B_DISPLAY,
  });
  assert.equal(notRelayable.status, 200, 'a bridge refusal is data with HTTP 200');
  assert.equal(notRelayable.body.ok, false, `session.context is not relayable: ${JSON.stringify(notRelayable.body)}`);
  assert.equal(notRelayable.body.error.code, 'op_not_relayable');
});

S.test('with the hub stopped the box answers hub_unreachable within the deadline (never a local run)', async () => {
  assert.ok(S.box, 'the box is still up');
  await S.hub.stop();
  S.hubStopped = true;

  const res = await S.api(S.box, 'POST', '/api/hub-bridge/call', {
    callerSessionId: 'bridge-session-0000-0000-0000001',
    op: 'ping',
    deadlineMs: 2000,
  });
  assert.equal(res.status, 200, `POST /api/hub-bridge/call: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, 'hub_unreachable');
});
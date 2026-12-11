'use strict';

// HARDENING: the TARGET of a `relay.setup` must see the OWNER's
// decision, not only the hub's word — and "the hub's word" has to mean the HUB, not any proven member.
//
// Pass 1 minted `v1:<op>:<target>:<expiry>`. That value carries NO SECRET: any proven pool member can
// write the same string, and `auth.proven` only proves who SENT the frame. Pass 2 therefore binds the
// ACCEPTANCE side to the party that actually ran the owner gate: the frame's proven caller
// (`auth.provenInstanceId`, the signature keyid — never a body field) must be the machine this target has
// PINNED as its hub/coordinator (`isOwnerMachine`, lib/peer-sign.js over lib/peer-identity.js
// `_rosterCoordinatorId` -> lib/population-configuration.js / lib/hub-role.js — a STORED read). The mint
// itself stays inside the owner-gated `handleMemberRelaySetup`.
//
// What is pinned here, at the TARGET's dispatch:
//   A1  no assertion                                        -> 403 `relay_owner_assert_required`, op NOT run
//   A2  an assertion minted for another op                  -> 403 `relay_owner_assert_wrong_op`
//   A3  an assertion minted for another machine              -> 403 `relay_owner_assert_wrong_target`
//   A4  an expired assertion                                 -> 403 `relay_owner_assert_expired`
//   A5  a caller whose identity is not PROVEN                -> 403 `relay_actor_untrusted` / `_unproven`
//   A6  a malformed binding                                  -> 403 `relay_owner_assert_malformed`
//   A7  the exact binding, from the pinned hub               -> dispatched, op never sees the binding
//   A8  the HUB's own route mints that exact binding          -> `handleMemberRelaySetup`'s dispatch args
//   B1  a PROVEN POOL MEMBER that is not the hub, with a well-formed unexpired binding -> 403
//       `relay_owner_assert_not_hub`, op NOT run (the lead's regression for the pass-1 hole)
//   B2  no pinned hub (unpaired)                             -> 403 `relay_owner_assert_not_hub` (fail closed)
//
// The fakes are the minimal in-process set tests/relay-setup-op.test.js already uses (env
// in before()/after(), a capture-only response seam, every temp dir under os.tmpdir and removed).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const hubBridge = require('../lib/hub-bridge');
const hubBridgeAccess = require('../lib/hub-bridge-access');
const { registerHostOps } = require('../lib/hub-bridge-ops');
const relaySetup = require('../lib/relay-setup-op');
const apiHubBridge = require('../lib/api/hub-bridge');
const peerSign = require('../lib/peer-sign');

/** THIS machine — the member the owner asked to set up. */
const TARGET = Object.freeze({ instanceId: 'box-a', displayName: 'Box A' });
/** The hub/coordinator this target is paired to: the ONE party whose local route is owner-gated. */
const HUB = 'box-hub';
/** A plain pool member: proven by its own signature, but NOT this target's hub. */
const MEMBER = 'box-m';
/** A machine this target is not. */
const ANOTHER = 'box-b';
const OP = 'relay.setup';

const strayDirs = [];
function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  strayDirs.push(dir);
  return dir;
}

let savedEnv = null;
let dataDir = '';
let savedProviders = null;

test.before(() => {
  savedEnv = {
    CTM_HUB_BRIDGE: process.env.CTM_HUB_BRIDGE,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
  };
  process.env.CTM_HUB_BRIDGE = '1';
  dataDir = mkTemp('hub-bridge-owner-assert-');
  process.env.CTM_DATA_DIR = dataDir;
  // The STORED hub pin, through the ONE test seam lib/peer-identity.js registers itself (the same seam
  // tests/owner-auth-desktop.test.js:86 and tests/desktop-pairing-request-zone.test.js:172 use): this
  // machine's own id and the coordinator it is paired to. Nothing pinned would answer "no owner" for
  // every id, which is what B2 pins as the fail-closed direction.
  peerSign.setOwnerContextProviders({ selfInstanceId: () => TARGET.instanceId, coordinatorId: () => HUB });
});

test.after(() => {
  peerSign.setOwnerContextProviders(savedProviders);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of strayDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** The body the member's own relay plugin answers with. */
function boxBody() {
  return { ok: true, state: 'ready', steps: [], hostname: 'box-a.r.example.test', policy: { schema: 1, instanceId: TARGET.instanceId } };
}

/** The in-process member plugin route the registered op invokes. */
function fakeRoute(body) {
  const calls = [];
  const route = {
    pluginId: 'relay',
    method: 'POST',
    handler: (req, res, ctx) => {
      const chunks = [];
      return new Promise((resolve) => {
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          calls.push({ url: req.url, body: text ? JSON.parse(text) : {} });
          ctx.json(res, 200, typeof body === 'function' ? body(calls[calls.length - 1].body) : body);
          resolve();
        });
      });
    },
  };
  return { route, calls };
}

/** A proven pool caller — the `req.ctmAuth` lib/auth-context.js resolves for a signed pool bearer. */
function provenAuth(provenInstanceId = HUB) {
  return {
    authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
    source: 'machine-pool', proven: true, provenInstanceId, claimedInstanceId: provenInstanceId, keyid: provenInstanceId,
  };
}

/**
 * Boot the target: the real hub-bridge dispatcher, the real access store (in a temp dir) and the REAL
 * `relay.setup` op registered over an injected plugin route — so a dispatched run is observable and a
 * refused one provably never ran.
 */
function bootTarget() {
  hubBridge._resetForTests();
  hubBridgeAccess.configure({ dataDir, now: () => Date.now(), randomUUID: () => 'rid-owner-assert', broadcast: () => {} });
  hubBridge.configure({
    selfIdentity: () => TARGET,
    now: () => Date.now(),
    decide: (request) => hubBridgeAccess.decide(request),
    audit: (entry) => hubBridgeAccess.audit(entry),
  });
  const fake = fakeRoute(boxBody());
  registerHostOps(hubBridge, {
    findRoute: (method, pathname) => (method === 'POST' && pathname === relaySetup.RELAY_SETUP_ROUTE ? fake.route : null),
    dataDir: () => dataDir,
  });
  let reply = null;
  let body = null;
  apiHubBridge.configure({
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { reply = { status, payload }; return payload; },
  });
  return {
    calls: fake.calls,
    /** POST one relay frame at the target, exactly as lib/relay-setup-op.js forwards it. */
    relay: async (frame, auth = provenAuth()) => {
      body = frame;
      reply = null;
      await apiHubBridge.handleRelay({ ctmAuth: auth }, {});
      return reply;
    },
  };
}

/** A relay frame as the hub's forwarder writes it, with `args.ownerAssert` set by the caller. */
function relayFrame(ownerAssert, { op = OP, actorId = HUB } = {}) {
  const args = { invite: 'ctmrelay1:synthetic-owner-assert' };
  if (ownerAssert !== undefined) args.ownerAssert = ownerAssert;
  return {
    v: 1,
    op,
    args,
    actor: { machineInstanceId: actorId, machineName: 'Box Hub', callerSessionId: '' },
    via: { hubInstanceId: HUB },
  };
}

/** Mint as the hub does — the value is a plain binding, so anyone can recompute it. */
const mintFor = (target, now) => apiHubBridge.relaySetupOwnerAssertValue(OP, target, now);

// ── A1..A6: every refusal happens BEFORE the op is dispatched ─────────────────────────────────────

test('A1: relay.setup with NO owner assertion is refused before dispatch', async () => {
  const t = bootTarget();
  const reply = await t.relay(relayFrame(undefined));
  assert.equal(reply.status, 403, JSON.stringify(reply.payload));
  assert.equal(reply.payload.error.code, 'relay_owner_assert_required');
  assert.equal(t.calls.length, 0, 'the op never ran');
});

test('A1 probe: an EMPTY assertion string is the missing case, not a malformed one', async () => {
  const t = bootTarget();
  const reply = await t.relay(relayFrame(''));
  assert.equal(reply.payload.error.code, 'relay_owner_assert_required');
  assert.equal(t.calls.length, 0);
});

test('A2: an assertion minted for ANOTHER OP is refused', async () => {
  const t = bootTarget();
  const reply = await t.relay(relayFrame(apiHubBridge.relaySetupOwnerAssertValue('exec', TARGET.instanceId)));
  assert.equal(reply.payload.error.code, 'relay_owner_assert_wrong_op');
  assert.equal(t.calls.length, 0);
});

test('A3: an assertion minted for ANOTHER MACHINE is refused on this one', async () => {
  const t = bootTarget();
  const reply = await t.relay(relayFrame(mintFor(ANOTHER)));
  assert.equal(reply.payload.error.code, 'relay_owner_assert_wrong_target');
  assert.equal(t.calls.length, 0);
});

test('A4: an EXPIRED assertion is refused', async () => {
  const t = bootTarget();
  // Minted an hour ago with the 5-minute TTL: the expiry is already in the past.
  const reply = await t.relay(relayFrame(mintFor(TARGET.instanceId, Date.now() - 3_600_000)));
  assert.equal(reply.payload.error.code, 'relay_owner_assert_expired');
  assert.equal(t.calls.length, 0);
});

test('A5: an UNSIGNED (unproven) caller cannot present the binding', async () => {
  const t = bootTarget();
  const unproven = { ...provenAuth(''), proven: false, provenInstanceId: '', keyid: '' };
  const reply = await t.relay(relayFrame(mintFor(TARGET.instanceId)), unproven);
  assert.equal(reply.status, 403, JSON.stringify(reply.payload));
  // With CTM_PEER_PROVEN_IDENTITY on (the default) the actor-vs-proven-caller binding — which precedes
  // this check — already refuses an unproven caller: `relay_actor_untrusted`. Both are refusals before
  // dispatch; which one answers is fixed by this order.
  assert.equal(reply.payload.error.code, 'relay_actor_untrusted');
  assert.equal(t.calls.length, 0);
});

test('A5 probe: with CTM_PEER_PROVEN_IDENTITY=0 the ASSERTION is what refuses the unproven caller', async () => {
  const saved = process.env.CTM_PEER_PROVEN_IDENTITY;
  process.env.CTM_PEER_PROVEN_IDENTITY = '0';
  try {
    const t = bootTarget();
    const unproven = { ...provenAuth(''), proven: false, provenInstanceId: '', keyid: '' };
    const reply = await t.relay(relayFrame(mintFor(TARGET.instanceId)), unproven);
    assert.equal(reply.status, 403, JSON.stringify(reply.payload));
    assert.equal(reply.payload.error.code, 'relay_owner_assert_unproven', 'the assertion, not the actor binding, is the gate in the mixed-version state');
    assert.equal(t.calls.length, 0);
  } finally {
    if (saved === undefined) delete process.env.CTM_PEER_PROVEN_IDENTITY;
    else process.env.CTM_PEER_PROVEN_IDENTITY = saved;
  }
});

test('A6: a malformed binding is refused (never parsed as the empty/valid case)', async () => {
  const t = bootTarget();
  const reply = await t.relay(relayFrame('not-a-binding'));
  assert.equal(reply.payload.error.code, 'relay_owner_assert_malformed');
  assert.equal(t.calls.length, 0);
});

// ── A7: the exact binding the hub mints is dispatched, and the op never sees it ────────────────────

test('A7: the exact action-scoped binding is dispatched, and is NOT an op argument', async () => {
  const t = bootTarget();
  const reply = await t.relay(relayFrame(mintFor(TARGET.instanceId)));
  assert.equal(reply.status, 200, JSON.stringify(reply.payload));
  assert.equal(reply.payload.ok, true, JSON.stringify(reply.payload));
  assert.deepEqual(reply.payload.result, boxBody());
  assert.equal(t.calls.length, 1, 'the op ran exactly once');
  assert.equal(t.calls[0].body.invite, 'ctmrelay1:synthetic-owner-assert', 'the real args survived');
  assert.equal(
    JSON.stringify(t.calls[0].body).includes('ownerAssert'),
    false,
    'the assertion is route metadata and must be stripped before the op runs',
  );
});

test('A7 probe: the binding also matches this machine by its DISPLAY NAME (the page sends a name)', async () => {
  const t = bootTarget();
  const reply = await t.relay(relayFrame(mintFor(TARGET.displayName)));
  assert.equal(reply.payload.ok, true, JSON.stringify(reply.payload));
  assert.equal(t.calls.length, 1);
});

// ── B: WHO sent it — the hole the first pass missed ───────────────────────────────────────────────

test('B1: a PROVEN POOL MEMBER (not the hub) with a well-formed, unexpired binding is refused', async () => {
  const t = bootTarget();
  // The value is not a secret: this member computes exactly the string the hub would mint. Its signature
  // is valid and its actor matches its own proven id, so the actor binding passes — and the caller
  // binding is what refuses it.
  const reply = await t.relay(
    relayFrame(mintFor(TARGET.instanceId), { actorId: MEMBER }),
    provenAuth(MEMBER),
  );
  assert.equal(reply.status, 403, JSON.stringify(reply.payload));
  assert.equal(reply.payload.error.code, 'relay_owner_assert_not_hub');
  assert.equal(t.calls.length, 0, 'a non-hub caller never reaches the op');
});

test('B1 probe: the SAME value is dispatched from the hub and refused from the member', async () => {
  const value = mintFor(TARGET.instanceId);
  const asHub = await bootTarget().relay(relayFrame(value), provenAuth(HUB));
  assert.equal(asHub.payload.ok, true, JSON.stringify(asHub.payload));
  const asMember = await bootTarget().relay(relayFrame(value, { actorId: MEMBER }), provenAuth(MEMBER));
  assert.equal(asMember.payload.error.code, 'relay_owner_assert_not_hub');
});

test('B1 probe: a member that RELAYS FOR the hub (actor = hub) is still refused, because the caller is not the hub', async () => {
  const t = bootTarget();
  // actor.machineInstanceId is the hub's id, and the flag-on actor binding refuses that first for a
  // non-coordinator caller — so the frame dies at `relay_actor_untrusted` before the caller binding.
  // Either way it is a 403 before dispatch; the probe pins WHICH, so the two guards cannot silently swap.
  const reply = await t.relay(relayFrame(mintFor(TARGET.instanceId), { actorId: HUB }), provenAuth(MEMBER));
  assert.equal(reply.status, 403, JSON.stringify(reply.payload));
  assert.equal(reply.payload.error.code, 'relay_actor_untrusted');
  assert.equal(t.calls.length, 0);
});

test('B2 probe: with NO pinned hub the hub id itself is refused (fail closed, never fail open)', async () => {
  peerSign.setOwnerContextProviders({ selfInstanceId: () => TARGET.instanceId, coordinatorId: () => '' });
  try {
    const t = bootTarget();
    const reply = await t.relay(relayFrame(mintFor(TARGET.instanceId)), provenAuth(HUB));
    assert.equal(reply.status, 403, JSON.stringify(reply.payload));
    assert.equal(reply.payload.error.code, 'relay_owner_assert_not_hub');
    assert.equal(t.calls.length, 0);
  } finally {
    peerSign.setOwnerContextProviders({ selfInstanceId: () => TARGET.instanceId, coordinatorId: () => HUB });
  }
});

// ── A8: the legitimate INITIATOR mints that exact binding ─────────────────────────────────────────

test('A8: the hub route mints a binding the target accepts for the member it named', async () => {
  const seen = [];
  apiHubBridge.configure({
    relaySetupDispatch: async (request) => { seen.push(request); return boxBody(); },
    sendJsonResponse: (res, status, payload) => ({ status, payload }),
  });
  const req = Readable.from([Buffer.from(JSON.stringify({ invite: 'ctmrelay1:x', callerSessionId: 's9' }))]);
  req.method = 'POST';
  req.url = '/api/hub-bridge/members/Box%20A/relay-setup';
  await apiHubBridge.handleMemberRelaySetup(req, {}, null, { machine: TARGET.displayName });

  assert.equal(seen.length, 1);
  const assertion = seen[0].args.ownerAssert;
  assert.equal(typeof assertion, 'string');
  assert.match(String(assertion), /^v1:relay\.setup:Box A:\d+$/, 'op + the member the page named + an absolute expiry');
  const expiry = Number(String(assertion).split(':').pop());
  assert.ok(expiry > Date.now(), 'the expiry is in the future');
  assert.ok(expiry <= Date.now() + 5 * 60 * 1000 + 5_000, 'the expiry is the short 5-minute window');
  // The TARGET's own verdict, re-derived from the hub's value: dispatchable HERE, from the hub...
  assert.deepEqual(
    apiHubBridge.checkRelaySetupOwnerAssert(assertion, {
      op: OP, selfId: TARGET.instanceId, selfName: TARGET.displayName, auth: provenAuth(HUB),
    }),
    { ok: true },
  );
  // ... refused on another machine, and refused from a plain member even on this one.
  assert.equal(
    apiHubBridge.checkRelaySetupOwnerAssert(assertion, {
      op: OP, selfId: ANOTHER, selfName: 'Box B', auth: provenAuth(HUB),
    }).ok,
    false,
    'the same value is refused on another machine',
  );
  assert.equal(
    apiHubBridge.checkRelaySetupOwnerAssert(assertion, {
      op: OP, selfId: TARGET.instanceId, selfName: TARGET.displayName, auth: provenAuth(MEMBER),
    }).code,
    'relay_owner_assert_not_hub',
    'and refused from a caller that is not the pinned hub',
  );
});

test('A8 probe: the read-only twin (relay.setup_state) is NOT owner-asserted', async () => {
  const t = bootTarget();
  const frame = relayFrame(undefined, { op: 'relay.setup_state' });
  const reply = await t.relay(frame);
  // `relay.setup_state` is not in OWNER_MACHINE_RELAY_OPS: it goes through the ordinary dispatcher,
  // whose access decision (tier 'none') admits it. The point of the probe is that the hardening did
  // not make the read-only half unreachable.
  assert.notEqual(reply.payload.error?.code, 'relay_owner_assert_required');
});

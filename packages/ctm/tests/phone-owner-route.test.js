'use strict';
// The phone's ONE owner-routing choke point.
//
// The phone holds a device token for ONE anchor. A session the phone sees may be OWNED BY A BOX
// (decided only by `getMirrorSessionMachine`, lib/remote-machine-catalog.js). Before this routing the anchor
// ran every phone command against its OWN sessions Map and answered a false `session_not_found`
// ("no longer exists on the Mac") for a box-owned id — the bug.
//
// Two layers are asserted here, and neither is a re-implementation:
//   * the SHIPPED forwarder, lib/phone-owner-route.js, driven with stub catalog/proxy;
//   * the SHIPPED call sites, lifted out of lib/api/remote-sessions.js with the module's own `_deps`
//     seam and run in a vm (the pattern tests/remote-sessions-acp-send.test.js:40-60 established), so
//     what is asserted is the bytes that ship.
//
// Retry/gate mapping: a box-owned command that is not forwarded, forwarded with a different id or
// carrying anchor/device ids, a box id answered `session_not_found`, or a peer admitted for a
// non-routed type each turn one of these tests red.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');
const { withClonedDb } = require('./helpers/temp-db');

const phoneOwnerRoute = require('../lib/phone-owner-route');
const remoteSessions = require('../lib/api/remote-sessions');
const Confirm = require('../public/js/prompt-outbox-confirm');
const protocol = require('../lib/remote-relay-protocol');
const authRules = require('../lib/auth-rules');
const commandQueries = require('../lib/remote-command-queries');
const commandContext = require('../lib/remote-command-context');
const relayStore = require('../lib/remote-relay-store');
const { remoteCommandReceiptId } = require('../lib/remote-command-store');
const { migrateToV47 } = require('../lib/migrations/v47-remote-command-receipts');

const ROOT = path.join(__dirname, '..');
const MODULE_PATH = path.join(ROOT, 'lib', 'api', 'remote-sessions.js');
const MODULE_SOURCE = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(MODULE_PATH));

const BOX_SESSION_ID = 'dddddddd-1111-2222-3333-444444444444';
const LOCAL_SESSION_ID = 'local-session-1';
const MACHINE_NAME = 'Box B';
const MACHINE_INSTANCE_ID = 'box-instance-1';
const ANCHOR_INSTANCE_ID = 'anchor-instance-1';
// A live timestamp: the shipped envelope validator enforces REPLAY_WINDOW_MS (5 min), so a frozen
// literal would make every assertion here fail as `message_replay_window_expired`.
const CREATED_AT = new Date().toISOString();

// The sandbox's `_sendRemoteJson` writes into a plain array; the payloads are built inside the vm
// realm, so compare data rather than prototypes.
function plain(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value));
}

// ---------------------------------------------------------------------------------------------
// Stub catalog + stub proxy: the smallest honest owner, so the forwarder's own bytes are what is
// under test. `resolveForwardTarget` is the shipped value-returning twin; here it is a stub
// so the row/health matrix can be driven directly and a proxy call can be counted.
// ---------------------------------------------------------------------------------------------
function ownerHarness({ owners, target, answer } = {}) {
  const forwards = [];
  const proxy = {
    async forwardMachineHttp(args) {
      forwards.push(args);
      if (typeof answer === 'function') return answer(args, forwards.length);
      if (answer !== undefined) return answer;
      return {
        ok: true,
        status: 200,
        text: JSON.stringify({ ok: true, type: args.method === 'GET' ? null : 'session.send_message', result: { ok: true, status: 'sent' } }),
      };
    },
  };
  const ownership = owners || new Map([[
    BOX_SESSION_ID,
    { machineInstanceId: MACHINE_INSTANCE_ID, machineName: MACHINE_NAME, health: 'ok', source: 'catalog', at: 1 },
  ]]);
  const catalog = {
    getMirrorSessionMachine: (id) => ownership.get(String(id)) || null,
    resolveForwardTarget: (mirror) => (target !== undefined
      ? target
      : { ok: true, machine: { instanceId: mirror.machineInstanceId, url: 'http://box.example.test' }, machineName: mirror.machineName, proxy }),
  };
  const deps = { catalog, proxy };
  // The shipped call sites invoke the module with NO deps (the production wiring); wrap it so the
  // same bytes run with the stub seam, exactly as `_deps.phoneOwnerRoute` is shaped.
  return {
    forwards,
    deps,
    route: {
      routePhoneMessage: (message) => phoneOwnerRoute.routePhoneMessage(message, deps),
      routeSubmissionsRead: (url) => phoneOwnerRoute.routeSubmissionsRead(url, deps),
    },
  };
}

function envelope(overrides = {}) {
  return {
    id: 'm-1',
    type: 'session.send_message',
    version: 1,
    created_at: CREATED_AT,
    account_id: 'acct-anchor',
    instance_id: ANCHOR_INSTANCE_ID,
    device_id: 'device-phone',
    body: { session_id: BOX_SESSION_ID, text: 'hello box' },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// The anchor's shipped handler, lifted verbatim and run against the module's `_deps` seam.
// ---------------------------------------------------------------------------------------------
const DEVICE_AUTH = Object.freeze({
  authenticated: true,
  source: 'device-token',
  isLoopback: false,
  deviceId: 'device-phone',
  scopes: new Set(['read', 'respond', 'create']),
  stepUpFresh: true,
});

function liftedAnchor({ deps = {} } = {}) {
  const calls = { replies: [], executes: [], submissionsGet: 0 };
  const state = { body: null };
  const runtime = {
    freshHttpContext: async () => ({ ok: true, status: 200, auth: deps.auth || DEVICE_AUTH, namespace: { instanceId: ANCHOR_INSTANCE_ID, namespaceHash: 'a'.repeat(64) } }),
    inputGuard: () => null,
    httpStatus: (result) => Number(result && result.status) || 200,
    // The local pipeline's answer. A routed request never reaches this; the local/unknown-id tests
    // below assert that an unknown/local id does. The handler sends the coordinator's return value ITSELF (it is already
    // the wire payload), so the stub returns the payload shape the real one produces.
    execute: async (args) => {
      calls.executes.push(args);
      return { ok: false, status: 400, result: { ok: false, error: 'session_not_found' }, type: args.message.type };
    },
    handleSubmissionsGet: async (args) => {
      calls.submissionsGet += 1;
      args.sendJson(200, { ok: true, submissions: [] });
    },
  };
  const context = {
    console,
    // `_remoteRelayBootInstance.relay_account_id` is truthy in this harness, so the handler's inline
    // `require('../env-flags')` is short-circuited; a require reaching the sandbox is a wiring bug.
    require: (id) => { throw new Error(`unexpected require(${id}) inside the lifted handler`); },
    // The lifted `handleRemoteApi` names its module's own `screenInput` binding — the
    // ONE line that registers both screen envelopes. The sandbox therefore provides it exactly as the
    // real module scope does, the same courtesy `_deps` gets; its handler bodies run outside this realm.
    screenInput: require('../lib/api/remote-screen-input'),
    _deps: {
      dbModule: { getDb: () => ({}) },
      sessions: new Map(),
      remoteRelayProtocol: protocol,
      _remoteCommandRuntime: runtime,
      _remoteRelayBootInstance: { id: ANCHOR_INSTANCE_ID, relay_account_id: 'acct-anchor' },
      _writeLockBusyApiError: () => null,
      _sendRemoteJson: (res, status, payload) => { calls.replies.push({ status, payload }); res.writableEnded = true; },
      readMobileJsonBody: async () => state.body,
      ...deps,
    },
  };
  vm.createContext(context);
  // `extractFunctionSource` returns `{ text, start, end }` — the declaration itself, verbatim.
  const { text: source } = extractFunctionSource(MODULE_SOURCE, 'handleRemoteApi', { sourcePath: MODULE_PATH });
  // The shipped `handleRemoteApi` calls its module's own `_answerOwnerUnknownMirror` on the
  // submissions read path, so that declaration is lifted beside it — the same real bytes, its `_deps`
  // reads resolving to the seam above — rather than a stub the sandbox would re-implement.
  const { text: ownerUnknownMirror } = extractFunctionSource(MODULE_SOURCE, '_answerOwnerUnknownMirror', { sourcePath: MODULE_PATH });
  vm.runInContext(`${ownerUnknownMirror}\n${source}\nthis.handleRemoteApi = handleRemoteApi;`, context);
  return {
    calls,
    setBody: (body) => { state.body = body; },
    async post(rawEnvelope) {
      state.body = { message: rawEnvelope };
      const req = { method: 'POST', ctmAuth: undefined, headers: {}, socket: {}, aborted: false, destroyed: false };
      const res = { writableEnded: false, destroyed: false };
      await context.handleRemoteApi(req, res, new URL('http://anchor.example.test/api/remote/messages'));
      return calls.replies[calls.replies.length - 1];
    },
    async getSubmissions(search) {
      const req = { method: 'GET', ctmAuth: undefined, headers: {}, socket: {}, aborted: false, destroyed: false };
      const res = { writableEnded: false, destroyed: false };
      await context.handleRemoteApi(req, res, new URL(`http://anchor.example.test/api/remote/submissions${search}`));
      return calls.replies[calls.replies.length - 1];
    },
  };
}

// =============================================================================================
// The anchor forwards a box-owned command once, id unchanged, with no anchor/device ids
// =============================================================================================
test('a box-owned session.send_message is forwarded once, verbatim, with no anchor/device ids', async () => {
  const { route, forwards } = ownerHarness();
  const message = envelope();

  const routed = await route.routePhoneMessage(message);

  assert.equal(forwards.length, 1, 'forwardMachineHttp is called exactly once');
  const call = forwards[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.pathname, '/api/remote/messages');
  assert.equal(call.search, '');
  assert.equal(call.machine.instanceId, MACHINE_INSTANCE_ID);
  const sent = JSON.parse(call.body);
  assert.deepEqual(Object.keys(sent), ['message'], 'the wire body is exactly { message }');
  assert.deepEqual(sent.message, {
    id: 'm-1',
    type: 'session.send_message',
    version: 1,
    created_at: CREATED_AT,
    body: { session_id: BOX_SESSION_ID, text: 'hello box' },
  });
  // The box binds its own account/instance/device ids (bindTrustedEnvelope); the anchor's
  // identity must not travel, or the box would refuse the forward as a trusted-target mismatch.
  for (const key of ['account_id', 'instance_id', 'device_id', 'accountId', 'instanceId', 'deviceId']) {
    assert.equal(Object.hasOwn(sent.message, key), false, `${key} must not be forwarded`);
  }
  assert.equal(routed.status, 200);
  assert.equal(routed.payload.forwarded, true);
  assert.equal(routed.payload.machine_name, MACHINE_NAME);
  assert.deepEqual(plain(routed.payload.result), { ok: true, status: 'sent' });
});

test('the shipped call site forwards before execute and answers with the box status', async () => {
  const { route, forwards } = ownerHarness();
  const anchor = liftedAnchor({ deps: { phoneOwnerRoute: route } });

  const reply = await anchor.post(envelope());

  assert.equal(forwards.length, 1, 'the shipped call site forwards exactly once');
  assert.equal(anchor.calls.executes.length, 0, 'a routed command never reaches _remoteCommandRuntime.execute');
  assert.equal(reply.status, 200);
  assert.equal(reply.payload.forwarded, true);
  assert.equal(reply.payload.machine_name, MACHINE_NAME);
  assert.notEqual(reply.payload.error, 'session_not_found');
});

test('a throwing proxy is a 503 machine_unreachable with retryable:true, never a session refusal', async () => {
  const failure = Object.assign(new Error('socket hang up'), { code: 'ETIMEDOUT' });
  const { route } = ownerHarness({ answer: () => { throw failure; } });

  const routed = await route.routePhoneMessage(envelope());

  assert.equal(routed.status, 503);
  assert.deepEqual(plain(routed.payload), {
    ok: false,
    error: 'machine_unreachable',
    code: 'machine_unreachable',
    retryable: true,
    machine_name: MACHINE_NAME,
    detail: 'ETIMEDOUT',
  });
});

test('a non-JSON box answer is 503 machine_unreachable, not a relayed body', async () => {
  const { route } = ownerHarness({ answer: { ok: true, status: 200, text: '<html>nope</html>' } });

  const routed = await route.routePhoneMessage(envelope());

  assert.equal(routed.status, 503);
  assert.equal(routed.payload.code, 'machine_unreachable');
  assert.equal(routed.payload.retryable, true);
  assert.equal(routed.payload.detail, 'invalid_box_answer');
});

test('an old box\'s own refusal is relayed verbatim (its status, its code) and tagged forwarded', async () => {
  const { route } = ownerHarness({
    answer: { ok: true, status: 403, text: JSON.stringify({ ok: false, error: 'insufficient_scope', code: 'insufficient_scope' }) },
  });

  const routed = await route.routePhoneMessage(envelope());

  assert.equal(routed.status, 403);
  assert.equal(routed.payload.code, 'insufficient_scope');
  assert.equal(routed.payload.forwarded, true);
  assert.equal(routed.payload.machine_name, MACHINE_NAME);
});

// =============================================================================================
// The same for every type in PHONE_OWNER_ROUTED_TYPES
// =============================================================================================
const ROUTED_BODIES = Object.freeze({
  'sessions.get': { session_id: BOX_SESSION_ID },
  'session.send_message': { session_id: BOX_SESSION_ID, text: 'hi' },
  'session.activate': { session_id: BOX_SESSION_ID, pending_text: 'hi' },
  'session.submit_input': { session_id: BOX_SESSION_ID },
  'session.cancel_stream': { session_id: BOX_SESSION_ID },
  'session.prompt_history': { session_id: BOX_SESSION_ID, direction: 'next' },
  'session.select_choice': { session_id: BOX_SESSION_ID, index: 0 },
  'approval.respond': { session_id: BOX_SESSION_ID, decision: 'approve' },
  'memda.set_model': { session_id: BOX_SESSION_ID, model: 'gpt-6.1-sol' },
  // The screen input envelopes act
  // on ONE session, so they route to that session's owner exactly like `session.submit_input` above.
  // The click envelope sits beside its two siblings.
  'session.screen_keys': { session_id: BOX_SESSION_ID, keys: ['down'], seen_fingerprint: 'fp-1' },
  'session.screen_text': { session_id: BOX_SESSION_ID, text: 'hello', seen_fingerprint: 'fp-1' },
  'session.screen_click': { session_id: BOX_SESSION_ID, row: 2, col: 7, seen_fingerprint: 'fp-1' },
  // The geometry-borrow envelope acts on ONE session like its three screen
  // siblings above, so it routes to that session's owner and not the anchor.
  'session.screen_geometry': { session_id: BOX_SESSION_ID, op: 'borrow', cols: 60 },
  // The phone's Memda chat send joins the routed set — a `chat-*` (hub-local)
  // thread id is not a mirror, so routePhoneMessage returns null and the local sendMemdaMessage runs.
  'memda.send_message': { session_id: BOX_SESSION_ID, text: 'hi box' },
});

test('every routed type is forwarded with its type and body intact', async () => {
  assert.deepEqual(
    Object.keys(ROUTED_BODIES).sort(),
    [...protocol.PHONE_OWNER_ROUTED_TYPES].sort(),
    'the table covers exactly the routed set',
  );
  for (const type of protocol.PHONE_OWNER_ROUTED_TYPES) {
    const { route, forwards } = ownerHarness();
    const routed = await route.routePhoneMessage(envelope({ id: `m-${type}`, type, body: ROUTED_BODIES[type] }));
    assert.equal(forwards.length, 1, `${type} must be forwarded`);
    const sent = JSON.parse(forwards[0].body);
    assert.equal(sent.message.type, type, `${type} travels unchanged`);
    assert.deepEqual(sent.message.body, ROUTED_BODIES[type]);
    assert.equal(sent.message.id, `m-${type}`, `${type}: the phone's id is not minted`);
    assert.equal(routed.payload.forwarded, true);
  }
});

test('a type outside the routed set is never forwarded (the caller keeps its local pipeline)', async () => {
  for (const type of ['sessions.list', 'instance.status', 'memda.status', 'session.kill']) {
    const { route, forwards } = ownerHarness();
    const routed = await route.routePhoneMessage(envelope({ type, body: { session_id: BOX_SESSION_ID } }));
    assert.equal(routed, null, `${type} must not be routed`);
    assert.equal(forwards.length, 0, `${type} must not reach forwardMachineHttp`);
  }
});

// =============================================================================================
// memda.send_message: mirrored for a box thread, local for a hub chat
// =============================================================================================
test('memda.send_message forwards for a MIRROR thread id and returns null for a hub-local chat-* id', async () => {
  // A mirror: the box owns the thread, so the SAME envelope (id included) is dialled to its own
  // POST /api/remote/messages and the box's answer is the phone's answer.
  const mirrored = ownerHarness();
  const routed = await mirrored.route.routePhoneMessage(envelope({
    id: 'm-memda-1',
    type: 'memda.send_message',
    body: { session_id: BOX_SESSION_ID, text: 'hi box' },
  }));
  assert.equal(mirrored.forwards.length, 1, 'a mirror thread must be forwarded');
  assert.equal(routed.payload.forwarded, true);
  assert.equal(JSON.parse(mirrored.forwards[0].body).message.type, 'memda.send_message');

  // A hub-local chat thread (`chat-*`) is not in the catalog's mirror map — the forwarder must return
  // null so the anchor's own sendMemdaMessage runs byte-identically to today.
  const local = ownerHarness({ owners: new Map() });
  const notRouted = await local.route.routePhoneMessage(envelope({
    id: 'm-memda-2',
    type: 'memda.send_message',
    body: { session_id: 'chat-8f14e45fceea167a', text: 'hi hub' },
  }));
  assert.equal(notRouted, null, 'a hub-local chat thread must keep the local pipeline');
  assert.equal(local.forwards.length, 0, 'a hub-local chat thread must never reach forwardMachineHttp');
});

// =============================================================================================
// The row/health matrix, with no proxy call when the owner cannot be reached
// =============================================================================================
const REFUSAL_MATRIX = Object.freeze([
  {
    label: 'no registry row for the machine',
    code: 'machine_unreachable',
    target: {
      ok: false,
      status: 503,
      body: {
        ok: false, code: 'machine_unreachable', error: `Machine ${MACHINE_NAME} is not available`,
        machine: MACHINE_INSTANCE_ID, machineName: MACHINE_NAME,
      },
    },
  },
  {
    label: 'health=unreachable',
    code: 'machine_unreachable',
    target: {
      ok: false,
      status: 503,
      body: {
        ok: false, code: 'machine_unreachable', error: `Machine ${MACHINE_NAME} is unreachable`,
        machine: MACHINE_INSTANCE_ID, machineName: MACHINE_NAME,
      },
    },
  },
  {
    label: 'health=restarting',
    code: 'machine_restarting',
    target: {
      ok: false,
      status: 503,
      body: {
        ok: false, code: 'machine_restarting', error: `${MACHINE_NAME} is restarting — try again in a few seconds`,
        machine: MACHINE_INSTANCE_ID, machineName: MACHINE_NAME,
      },
    },
  },
]);

test('an unreachable or restarting owner is a 503 naming the machine, with no proxy call', async () => {
  for (const entry of REFUSAL_MATRIX) {
    const { route, forwards } = ownerHarness({ owners: entry.owners, target: entry.target });
    const routed = await route.routePhoneMessage(envelope());
    assert.equal(routed.status, 503, `${entry.label}: 503`);
    assert.equal(routed.payload.code, entry.code, `${entry.label}: its own code`);
    assert.equal(routed.payload.error, entry.code, `${entry.label}: error names the code`);
    assert.equal(routed.payload.machine_name, MACHINE_NAME, `${entry.label}: machine_name is present`);
    assert.equal(forwards.length, 0, `${entry.label}: the proxy is never dialed`);
    // Never a session refusal for a machine problem.
    assert.notEqual(routed.payload.error, 'session_not_found');
  }
});

test('an unregistered owner (mirror id with no machine row) is machine_unreachable, not a dead end', async () => {
  const { route, forwards } = ownerHarness({
    target: { ok: false, status: 503, body: { ok: false, code: 'machine_unreachable', error: 'Machine Box B is not available', machine: MACHINE_INSTANCE_ID, machineName: MACHINE_NAME } },
  });
  const routed = await route.routePhoneMessage(envelope());
  assert.equal(routed.status, 503);
  assert.equal(routed.payload.code, 'machine_unreachable');
  assert.equal(forwards.length, 0);
});

// =============================================================================================
// A local/unknown id keeps today's behaviour; a catalog fault fails OPEN
// =============================================================================================
test('a LOCAL id returns null against the real catalog (the local session always wins)', async () => {
  const realCatalog = require('../lib/remote-machine-catalog');
  const routed = await phoneOwnerRoute.routePhoneMessage(
    envelope({ body: { session_id: LOCAL_SESSION_ID, text: 'hi' } }),
    { catalog: realCatalog, localSession: (id) => id === LOCAL_SESSION_ID },
  );
  assert.equal(routed, null, 'a local id is never routed');
});

test('an unknown id returns null, so the anchor runs its own pipeline (execute is reached)', async () => {
  const { route, forwards } = ownerHarness({ owners: new Map() });
  assert.equal(await route.routePhoneMessage(envelope({ body: { session_id: 'nobody-owns-me' } })), null);
  assert.equal(forwards.length, 0);

  const anchor = liftedAnchor({ deps: { phoneOwnerRoute: route } });
  const reply = await anchor.post(envelope({ body: { session_id: 'nobody-owns-me' } }));
  assert.equal(forwards.length, 0, 'an unknown id is not forwarded');
  assert.equal(anchor.calls.executes.length, 1, 'the id reaches the anchor\'s existing local pipeline');
  // The local refusals themselves are unedited shipped handlers; this is their shape.
  assert.equal(reply.status, 400);
  assert.equal(reply.payload.result.error, 'session_not_found');
});

test('a catalog fault fails OPEN — the local pipeline still answers', async () => {
  const throwing = {
    getMirrorSessionMachine: () => { throw new Error('catalog exploded'); },
    resolveForwardTarget: () => { throw new Error('never reached'); },
  };
  const routed = await phoneOwnerRoute.routePhoneMessage(envelope(), { catalog: throwing });
  assert.equal(routed, null, 'a catalog fault is "not mine to route", never a refusal');

  const anchor = liftedAnchor({ deps: { phoneOwnerRoute: { routePhoneMessage: (m) => phoneOwnerRoute.routePhoneMessage(m, { catalog: throwing }) } } });
  const reply = await anchor.post(envelope());
  assert.equal(anchor.calls.executes.length, 1, 'the local pipeline still answers');
  assert.equal(reply.payload.result.error, 'session_not_found');
});

test('ownerFor returns null for an empty id and never dials for a non-routed type', async () => {
  assert.equal(phoneOwnerRoute.ownerFor(''), null);
  assert.equal(phoneOwnerRoute.ownerFor('   '), null);
  const { route, forwards } = ownerHarness();
  assert.equal(await route.routePhoneMessage(envelope({ type: 'sessions.list', body: {} })), null);
  assert.equal(forwards.length, 0);
});

// =============================================================================================
// An envelope the anchor refuses is never forwarded
// =============================================================================================
const REFUSALS = Object.freeze([
  {
    label: 'device scope',
    auth: { ...DEVICE_AUTH, scopes: new Set(['read']) },
    code: 'insufficient_scope',
    status: 403,
  },
  {
    label: 'missing device id',
    auth: { ...DEVICE_AUTH, deviceId: '' },
    envelope: { device_id: '' },
    code: 'device_token_required',
    status: 403,
  },
]);

test('a refused envelope (scope, device) is never forwarded', async () => {
  for (const entry of REFUSALS) {
    const { route, forwards } = ownerHarness();
    const anchor = liftedAnchor({ deps: { phoneOwnerRoute: route, auth: entry.auth } });
    const reply = await anchor.post(envelope(entry.envelope || {}));
    assert.equal(forwards.length, 0, `${entry.label}: not forwarded`);
    assert.equal(anchor.calls.executes.length, 0, `${entry.label}: not executed locally either`);
    assert.equal(reply.status, entry.status, `${entry.label}: status`);
    assert.equal(reply.payload.error, entry.code, `${entry.label}: code`);
  }
});

test('a disabled type is refused before the routing choke point, and never forwarded', async () => {
  const { route, forwards } = ownerHarness();
  const anchor = liftedAnchor({
    deps: { phoneOwnerRoute: route, auth: { ...DEVICE_AUTH, scopes: new Set(['read', 'respond', 'create', 'admin']) } },
  });
  const reply = await anchor.post(envelope({ id: 'k-1', type: 'session.kill', body: { session_id: BOX_SESSION_ID } }));
  assert.equal(forwards.length, 0, 'a disabled type is never forwarded');
  assert.equal(anchor.calls.executes.length, 0);
  assert.equal(reply.status, 403);
  assert.equal(reply.payload.error, 'remote_action_not_enabled');
});

// =============================================================================================
// Every screen input envelope carries exactly the authority of typing today
// =============================================================================================
const SCREEN_INPUT_TYPES = Object.freeze(['session.screen_keys', 'session.screen_text', 'session.screen_click']);

function screenBody(type) {
  if (type === 'session.screen_keys') return { session_id: BOX_SESSION_ID, keys: ['down'], seen_fingerprint: 'fp-1' };
  if (type === 'session.screen_click') return { session_id: BOX_SESSION_ID, row: 2, col: 7, seen_fingerprint: 'fp-1' };
  return { session_id: BOX_SESSION_ID, text: 'the code', seen_fingerprint: 'fp-1' };
}

test('the three screen input types are refused without the respond scope and on a mismatched device', () => {
  for (const type of SCREEN_INPUT_TYPES) {
    const scoped = protocol.authorizeRemoteEnvelope(
      envelope({ id: `s-${type}`, type, body: screenBody(type) }),
      { ...DEVICE_AUTH, scopes: new Set(['read']) },
    );
    assert.equal(scoped.ok, false, `${type}: a read-only bearer is refused`);
    assert.equal(scoped.error, 'insufficient_scope', `${type}: its scope refusal names the code`);
    assert.equal(scoped.status, 403, `${type}: 403`);
    assert.equal(scoped.required_scope, 'respond', `${type}: the missing scope is machine-readable`);

    const mismatch = protocol.authorizeRemoteEnvelope(
      envelope({ id: `m-${type}`, type, body: screenBody(type), device_id: 'a-different-phone' }),
      DEVICE_AUTH,
    );
    assert.equal(mismatch.ok, false, `${type}: a foreign device is refused`);
    assert.equal(mismatch.error, 'device_mismatch', `${type}: its device refusal names the code`);

    const missing = protocol.authorizeRemoteEnvelope(
      envelope({ id: `n-${type}`, type, body: screenBody(type), device_id: '' }),
      { ...DEVICE_AUTH, deviceId: '' },
    );
    assert.equal(missing.ok, false, `${type}: a bearer with no device id is refused`);
    assert.equal(missing.error, 'device_token_required', `${type}: it falls through to the device path`);

    // …and a well-scoped, device-bound phone bearer IS admitted, exactly like session.submit_input.
    const admitted = protocol.authorizeRemoteEnvelope(
      envelope({ id: `ok-${type}`, type, body: screenBody(type) }),
      DEVICE_AUTH,
    );
    assert.equal(admitted.ok, true, `${type}: a respond bearer on the paired device is admitted`);
  }
});

test('every screen input type is a respond/medium/no-step-up row and is owner-routed', () => {
  for (const type of SCREEN_INPUT_TYPES) {
    const row = protocol.MESSAGE_REGISTRY[type];
    assert.ok(row, `${type} is a registered message type`);
    assert.equal(row.scope, 'respond', `${type}: exactly the authority of typing today`);
    assert.equal(row.risk, 'medium', `${type}: medium risk`);
    assert.equal(row.stepUp, false, `${type}: no fresh biometric step-up`);
    assert.equal(row.enabled, true, `${type}: enabled`);
    assert.ok(protocol.PHONE_OWNER_ROUTED_TYPES.has(type),
      `${type}: acts on ONE session, so it belongs on the box that owns it`);
  }
});

test('session.screen_text declares its redacted body field on the registry row, and only it', () => {
  assert.deepEqual(protocol.MESSAGE_REGISTRY['session.screen_text'].redactBody, ['text'],
    'the envelope type itself states that a `text` field must never be stored in the clear');
  assert.equal(protocol.MESSAGE_REGISTRY['session.screen_keys'].redactBody, undefined,
    'a key envelope carries no text, so it declares no redacted field');
  for (const [type, row] of Object.entries(protocol.MESSAGE_REGISTRY)) {
    if (type === 'session.screen_text') continue;
    assert.equal(row.redactBody, undefined, `${type}: no other row grew a redactBody field`);
  }
});

// =============================================================================================
// The box side: the peer bearer is admitted for exactly the routed set
// =============================================================================================
const PEER_AUTH = Object.freeze({
  authenticated: true,
  source: 'sync-peer-token',
  isLoopback: false,
  peerInstanceId: ANCHOR_INSTANCE_ID,
  tokenHashPrefix: 'deadbeef',
  scopes: new Set(['sync', 'peer-control']),
});

// The SECOND relay-peer credential class. A pool member dialled with the shared pool secret resolves in
// lib/auth-context.js `resolveSyncPeerToken` to `source: 'machine-pool'` with the same scopes, and
// the phone-routing branch now asks the ONE predicate — so it must behave identically.
const POOL_PEER_AUTH = Object.freeze({ ...PEER_AUTH, source: 'machine-pool' });
const PEER_CLASSES = Object.freeze([['sync-peer-token', PEER_AUTH], ['machine-pool', POOL_PEER_AUTH]]);

function peerEnvelope(type, body = {}) {
  return { id: `peer-${type}`, type, version: 1, created_at: CREATED_AT, body: { session_id: BOX_SESSION_ID, ...body } };
}

test('the peer bearer is authorized for each routed type, for BOTH credential classes', () => {
  for (const [label, auth] of PEER_CLASSES) {
    for (const type of protocol.PHONE_OWNER_ROUTED_TYPES) {
      const decision = protocol.authorizeRemoteEnvelope(peerEnvelope(type, { direction: 'next', decision: 'approve' }), auth);
      assert.equal(decision.ok, true, `${type} must be admitted for a peer-control ${label} bearer`);
    }
  }
});

test('an ENABLED type outside the routed set is 403 peer_action_not_routable, for BOTH classes', () => {
  for (const [label, auth] of PEER_CLASSES) {
    for (const [type, body] of [['instance.status', {}], ['sessions.list', {}], ['memda.status', {}]]) {
      const decision = protocol.authorizeRemoteEnvelope(peerEnvelope(type, body), auth);
      assert.equal(decision.ok, false, `${type} (${label}) must be refused`);
      assert.equal(decision.error, 'peer_action_not_routable', `${type} (${label}): its own reason`);
      assert.equal(decision.status, 403);
    }
  }
});

test('a DISABLED type reports its own reason (remote_action_not_enabled), for BOTH classes', () => {
  for (const [label, auth] of PEER_CLASSES) {
    const decision = protocol.authorizeRemoteEnvelope(peerEnvelope('session.kill'), auth);
    assert.equal(decision.ok, false, label);
    assert.equal(decision.error, 'remote_action_not_enabled', label);
    assert.equal(decision.status, 403, label);
  }
});

test('a peer bearer WITHOUT the peer-control scope is no peer, for BOTH classes', () => {
  for (const [label, auth] of PEER_CLASSES) {
    const noScope = { ...auth, scopes: new Set(['sync']) };
    const decision = protocol.authorizeRemoteEnvelope(peerEnvelope('session.send_message'), noScope);
    assert.equal(decision.ok, false, `${label}: a plain sync bearer is not a peer`);
    assert.equal(decision.error, 'device_token_required',
      `${label}: it falls through to the ordinary device path, exactly as before the peer branch existed`);
  }
});

test('device-token behaviour is unchanged (same type, same refusal, no peer branch)', () => {
  const deviceAuth = { ...DEVICE_AUTH, scopes: new Set(['read']) };
  const decision = protocol.authorizeRemoteEnvelope(
    { id: 'd-1', type: 'session.send_message', version: 1, created_at: CREATED_AT, device_id: 'device-phone', body: { session_id: LOCAL_SESSION_ID, text: 'hi' } },
    deviceAuth,
  );
  assert.equal(decision.error, 'insufficient_scope', 'the device path is untouched');
  // A device bearer is NOT admitted by the peer branch just because its scopes exist.
  const noDevice = protocol.authorizeRemoteEnvelope(
    { id: 'd-2', type: 'session.send_message', version: 1, created_at: CREATED_AT, body: { session_id: LOCAL_SESSION_ID, text: 'hi' } },
    { ...DEVICE_AUTH, deviceId: '' },
  );
  assert.equal(noDevice.error, 'device_token_required');
});

// =============================================================================================
// The box's HTTP route rows carry the peer flag, scope/mutation/step-up unchanged
// =============================================================================================
test('POST /api/remote/messages has peerControl:true and its original scope/mutation/step-up', () => {
  const rule = authRules.getHttpAuthRule('POST', '/api/remote/messages');
  assert.ok(rule, 'the route row exists');
  assert.equal(rule.peerControl, true);
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.reach, 'drive');
});

test('GET /api/remote/submissions has peerControl:true and its original scope/mutation/step-up', () => {
  const rule = authRules.getHttpAuthRule('GET', '/api/remote/submissions');
  assert.ok(rule, 'the route row exists');
  assert.equal(rule.peerControl, true);
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.reach, 'read');
});

test('POST /api/mobile/attachments/upload has peerControl:true and its original scope/mutation/step-up', () => {
  const rule = authRules.getHttpAuthRule('POST', '/api/mobile/attachments/upload');
  assert.ok(rule, 'the route row exists');
  assert.equal(rule.peerControl, true);
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.reach, 'drive');
});

test('the peer bearer is admitted on the box route by the peer flag alone (short-circuit)', () => {
  const rule = authRules.getHttpAuthRule('POST', '/api/remote/messages');
  const decision = authRules.authorize(PEER_AUTH, rule, { enforceStepUp: true });
  assert.equal(decision.ok, true, 'peerControl short-circuits scope for the peer bearer, as designed');
  assert.equal(authRules.hasPeerControlScope({ scopes: new Set(['peer-control']) }), true);
  assert.equal(authRules.hasPeerControlScope({ scopes: new Set(['sync']) }), false);
});

test('server/init/14.js wires the shipped module into the module seam', () => {
  const wiring = fs.readFileSync(path.join(ROOT, 'server', 'init', '14.js'), 'utf8');
  assert.match(wiring, /phoneOwnerRoute:\s*require\('\.\.\/\.\.\/lib\/phone-owner-route'\)/,
    'the choke point is reachable through _deps.phoneOwnerRoute in production');
});

// =============================================================================================
// The registry pin: a session-scoped type cannot silently stay anchor-local
// =============================================================================================
// A type "takes a session id" when the shipped dispatcher hands its handler that id — derived
// behaviourally, not by a hand-kept list, so a NEW type added to MESSAGE_REGISTRY is caught.
function sessionScopedTypes() {
  const seen = new Set();
  for (const type of Object.keys(protocol.MESSAGE_REGISTRY)) {
    let firstArg = Symbol('unused');
    const handler = (...args) => { firstArg = args[0]; return { ok: true }; };
    const handlers = {
      getSession: handler, sendSessionMessage: handler, activateSession: handler, submitSessionInput: handler,
      cancelSessionStream: handler, navigatePromptHistory: handler, selectChoice: handler,
      sendMemdaMessage: handler, setMemdaModel: handler, respondApproval: handler,
      // The screen input handlers take the session id as their first argument, so the
      // derivation below sees them and the registry-pin test holds them to the routed set with no exception.
      screenKeys: handler, screenText: handler, screenClick: handler, screenGeometry: handler,
    };
    protocol.dispatchMessage({ type, body: { session_id: BOX_SESSION_ID, direction: 'next', decision: 'approve' } }, { handlers });
    if (firstArg === BOX_SESSION_ID) seen.add(type);
  }
  return seen;
}

test('every session-scoped message type is routed, or in the named exclusion list', () => {
  // This list used to hold one entry; `memda.send_message` is now
  // routed, because a box-owned Memda chat thread's send belongs to the box that owns it (a `chat-*`
  // hub thread is not a mirror, so it still runs the anchor's own sendMemdaMessage). The list stays —
  // empty — so a future exclusion has to be named here with its reason, and this test keeps failing
  // for any session-scoped type that is silently anchor-local.
  const EXCLUDED = new Set();
  const scoped = sessionScopedTypes();
  assert.ok(scoped.size >= 10, `the derivation must actually see the session-scoped types (saw ${scoped.size})`);
  for (const type of scoped) {
    const routed = protocol.PHONE_OWNER_ROUTED_TYPES.has(type);
    assert.ok(routed || EXCLUDED.has(type),
      `${type} takes a session id but is neither in PHONE_OWNER_ROUTED_TYPES nor in the named exclusion list — it would silently stay anchor-local for a box session`);
  }
  for (const type of EXCLUDED) {
    assert.equal(protocol.PHONE_OWNER_ROUTED_TYPES.has(type), false, `${type} is excluded on purpose`);
  }
  // And the routed set contains nothing that the dispatcher does not send a session id to.
  for (const type of protocol.PHONE_OWNER_ROUTED_TYPES) {
    assert.ok(protocol.MESSAGE_REGISTRY[type], `${type} must still be a registered message type`);
    assert.ok(scoped.has(type), `${type} is routed but takes no session id`);
  }
});

// =============================================================================================
// Id integrity under concurrency: no minting, no anchor dedup, no drops
// =============================================================================================
test('20 concurrent routed sends over 5 phone ids produce 20 forwards of exactly those ids', async () => {
  const { route, forwards } = ownerHarness();
  const ids = ['m-a', 'm-b', 'm-c', 'm-d', 'm-e'];
  const batch = [];
  for (let index = 0; index < 20; index += 1) {
    const id = ids[index % ids.length];
    batch.push(route.routePhoneMessage(envelope({ id, body: { session_id: BOX_SESSION_ID, text: `turn ${index}` } })));
  }
  const routed = await Promise.all(batch);

  assert.equal(forwards.length, 20, 'every phone action is forwarded — no anchor-side dedup');
  assert.equal(routed.length, 20);
  const forwardedIds = forwards.map((call) => JSON.parse(call.body).message.id);
  assert.deepEqual([...new Set(forwardedIds)].sort(), [...ids].sort(), 'the id set equals the phone ids exactly — none minted');
  assert.equal(forwardedIds.length, 20, 'none dropped');
  for (const call of forwards) {
    assert.equal(call.pathname, '/api/remote/messages');
    assert.equal(call.method, 'POST');
  }
});

// =============================================================================================
// The status poll follows the command
// =============================================================================================
test('a box-owned submissions read is forwarded with the same query and no local read', async () => {
  const { route, forwards } = ownerHarness({
    answer: { ok: true, status: 200, text: JSON.stringify({ ok: true, submissions: [{ message_id: 'remote-v2:x', status: 'sent' }] }) },
  });
  const anchor = liftedAnchor({ deps: { phoneOwnerRoute: route } });

  const reply = await anchor.getSubmissions(`?session_id=${BOX_SESSION_ID}&limit=5`);

  assert.equal(forwards.length, 1, 'forwarded exactly once');
  assert.equal(forwards[0].method, 'GET');
  assert.equal(forwards[0].pathname, '/api/remote/submissions');
  assert.equal(forwards[0].search, `?session_id=${BOX_SESSION_ID}&limit=5`, 'the phone query travels unchanged');
  assert.equal(anchor.calls.submissionsGet, 0, 'no local read for a box-owned session');
  assert.equal(reply.status, 200);
  assert.equal(reply.payload.forwarded, true);
  assert.equal(reply.payload.machine_name, MACHINE_NAME);
  assert.equal(reply.payload.submissions.length, 1);
});

test('an unreachable owner makes the status read a 503 naming the machine, with retryable:true', async () => {
  const { route, forwards } = ownerHarness({
    target: { ok: false, status: 503, body: { ok: false, code: 'machine_restarting', error: `${MACHINE_NAME} is restarting`, machine: MACHINE_INSTANCE_ID, machineName: MACHINE_NAME } },
  });
  const anchor = liftedAnchor({ deps: { phoneOwnerRoute: route } });

  const reply = await anchor.getSubmissions(`?session_id=${BOX_SESSION_ID}`);

  assert.equal(forwards.length, 0);
  assert.equal(reply.status, 503);
  assert.equal(reply.payload.code, 'machine_restarting');
  assert.equal(reply.payload.machine_name, MACHINE_NAME);
  assert.equal(anchor.calls.submissionsGet, 0);
});

// =============================================================================================
// No session id, or a local id: the anchor's own read, unchanged
// =============================================================================================
test('a read without session_id stays anchor-local', async () => {
  const { route, forwards } = ownerHarness();
  const anchor = liftedAnchor({ deps: { phoneOwnerRoute: route } });

  const reply = await anchor.getSubmissions('?limit=5');

  assert.equal(forwards.length, 0, 'no session id ⇒ nothing is forwarded');
  assert.equal(anchor.calls.submissionsGet, 1, 'the anchor runs its own read');
  assert.equal(reply.status, 200);
  assert.equal(reply.payload.forwarded, undefined);
});

test('a read for a local id stays anchor-local', async () => {
  const { route, forwards } = ownerHarness({ owners: new Map() });
  const anchor = liftedAnchor({ deps: { phoneOwnerRoute: route } });

  const reply = await anchor.getSubmissions(`?session_id=${LOCAL_SESSION_ID}`);

  assert.equal(forwards.length, 0, 'a local id is never forwarded');
  assert.equal(anchor.calls.submissionsGet, 1, 'the anchor runs its own read');
  assert.equal(reply.status, 200);
});

test('with no phoneOwnerRoute dep the handler behaves exactly as today', async () => {
  const anchor = liftedAnchor();
  const reply = await anchor.getSubmissions(`?session_id=${BOX_SESSION_ID}`);
  assert.equal(anchor.calls.submissionsGet, 1, 'an unwired anchor keeps its own read');
  assert.equal(reply.status, 200);

  const posted = await liftedAnchor().post(envelope());
  assert.equal(posted.payload.result.error, 'session_not_found', 'an unwired anchor keeps the pre-routing path');
});

// =============================================================================================
// A box 401 refuses the COORDINATOR's peer credential, never the phone's
//
// A box can answer the coordinator's forward with
// `401 {"error":"unauthorized","code":"unauthorized"}`. Relayed verbatim, the phone would read it as its
// OWN sign-in failing and park the message as `needs_attention`. RFC 9110 §15.5.2: a 401 is a
// challenge to the requesting agent's credentials — here the coordinator's, not the phone's — and a
// 401 at the box happens before its pipeline runs, so nothing was executed anywhere and the same
// message id is safe to retry. A 401 therefore maps to the retryable 503 (`machine_unreachable`)
// naming the machine, exactly like a refused/gone owner.
// =============================================================================================
const BOX_401 = { ok: true, status: 401, text: JSON.stringify({ ok: false, error: 'unauthorized', code: 'unauthorized' }) };

test('a box 401 on a forwarded command is a retryable 503, never the phone\'s 401', async () => {
  const { route } = ownerHarness({ answer: BOX_401 });

  const routed = await route.routePhoneMessage(envelope());

  assert.equal(routed.status, 503, 'the box 401 is not relayed as the phone\'s 401');
  assert.deepEqual(plain(routed.payload), {
    ok: false,
    error: 'machine_unreachable',
    code: 'machine_unreachable',
    retryable: true,
    machine_name: MACHINE_NAME,
    detail: 'peer_auth_refused:unauthorized',
  });
});

test('a box 401 on a forwarded submissions read is the same retryable 503', async () => {
  const { route } = ownerHarness({ answer: BOX_401 });

  const routed = await route.routeSubmissionsRead(new URL(`http://anchor.example.test/api/remote/submissions?session_id=${BOX_SESSION_ID}`));

  assert.equal(routed.status, 503);
  assert.equal(routed.payload.code, 'machine_unreachable');
  assert.equal(routed.payload.retryable, true);
  assert.equal(routed.payload.machine_name, MACHINE_NAME);
  assert.equal(routed.payload.detail, 'peer_auth_refused:unauthorized');
});

test('a box 401 whose code is a bare error string still names the refused credential', async () => {
  const { route } = ownerHarness({
    answer: { ok: true, status: 401, text: JSON.stringify({ ok: false, error: 'peer_credential_expired' }) },
  });

  const routed = await route.routePhoneMessage(envelope());

  assert.equal(routed.status, 503);
  assert.equal(routed.payload.code, 'machine_unreachable');
  assert.equal(routed.payload.detail, 'peer_auth_refused:peer_credential_expired');
});

test('a box 403 insufficient_scope is relayed verbatim (only 401 is remapped)', async () => {
  const answer = { ok: true, status: 403, text: JSON.stringify({ ok: false, error: 'insufficient_scope', code: 'insufficient_scope' }) };
  const { route } = ownerHarness({ answer });

  const command = await route.routePhoneMessage(envelope());
  assert.equal(command.status, 403);
  assert.equal(command.payload.code, 'insufficient_scope');
  assert.equal(command.payload.forwarded, true);
  assert.equal(command.payload.machine_name, MACHINE_NAME);

  const read = await route.routeSubmissionsRead(new URL(`http://anchor.example.test/api/remote/submissions?session_id=${BOX_SESSION_ID}`));
  assert.equal(read.status, 403);
  assert.equal(read.payload.code, 'insufficient_scope');
  assert.equal(read.payload.forwarded, true);
});

test('a box 400 session_not_found-style result is relayed verbatim', async () => {
  const answer = { ok: true, status: 400, text: JSON.stringify({ ok: false, error: 'session_not_found', code: 'session_not_found' }) };
  const { route } = ownerHarness({ answer });

  const routed = await route.routePhoneMessage(envelope());

  assert.equal(routed.status, 400);
  assert.equal(routed.payload.code, 'session_not_found');
  assert.equal(routed.payload.forwarded, true);
  assert.equal(routed.payload.machine_name, MACHINE_NAME);
});

test('a box 200 is relayed verbatim (unchanged)', async () => {
  const answer = { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ok: true, status: 'sent' } }) };
  const { route } = ownerHarness({ answer });

  const routed = await route.routePhoneMessage(envelope());

  assert.equal(routed.status, 200);
  assert.equal(routed.payload.forwarded, true);
  assert.equal(routed.payload.machine_name, MACHINE_NAME);
  assert.deepEqual(plain(routed.payload.result), { ok: true, status: 'sent' });
});

// =============================================================================================
// Namespace isolation between two peers, using the real scoped query
// =============================================================================================
function peerNamespace(peerInstanceId, boxInstanceId, source = 'sync-peer-token') {
  return commandContext.deriveRemoteCommandNamespace({
    authenticated: true,
    source,
    isLoopback: false,
    peerInstanceId,
    tokenHashPrefix: '',
    scopes: new Set(['sync', 'peer-control']),
  }, boxInstanceId);
}

function seedPeerRow(db, { namespace, commandId, action = 'session.send_message', sessionId = BOX_SESSION_ID, status = 'sent', updatedAt }) {
  const receiptId = remoteCommandReceiptId(namespace.namespaceHash, commandId);
  db.prepare(`
    INSERT INTO ctm_remote_command_receipts
      (receipt_id, namespace_hash, command_id, instance_id, action, session_id, payload_hash, claim_nonce,
       state, result_json, reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, '', ?, ?)
  `).run(receiptId, namespace.namespaceHash, commandId, namespace.instanceId, action, sessionId,
    'b'.repeat(64), `nonce-${commandId}`, JSON.stringify({ ok: true }), updatedAt, updatedAt);
  relayStore.upsertRemoteSubmission(db, {
    messageId: receiptId,
    sessionId,
    messageType: action,
    text: `text for ${commandId}`,
    status,
    result: { ok: true, status },
  }, updatedAt);
  return receiptId;
}

test('two peers that each own rows for the same session see only their own', async () => {
  await withClonedDb(async (db) => {
    relayStore.ensureRemoteRelaySchema(db);
    migrateToV47({ getDb: () => db, setSchemaVersion: () => {}, log: { log() {} } });

    const boxInstanceId = 'box-instance-ns';
    const peerA = peerNamespace('anchor-A', boxInstanceId);
    const peerB = peerNamespace('anchor-B', boxInstanceId);
    assert.notEqual(peerA.namespaceHash, peerB.namespaceHash, 'the two peers get distinct namespaces');
    assert.equal(peerA.principalKind, 'peer');
    assert.equal(peerA.instanceId, boxInstanceId);

    const receiptA = seedPeerRow(db, { namespace: peerA, commandId: 'a-1', updatedAt: 1_700_000_000_000 });
    const receiptB = seedPeerRow(db, { namespace: peerB, commandId: 'b-1', updatedAt: 1_700_000_000_001 });

    const readA = commandQueries.listScopedRemoteSubmissions(db, {
      namespaceHash: peerA.namespaceHash, instanceId: peerA.instanceId, sessionId: BOX_SESSION_ID,
    });
    const readB = commandQueries.listScopedRemoteSubmissions(db, {
      namespaceHash: peerB.namespaceHash, instanceId: peerB.instanceId, sessionId: BOX_SESSION_ID,
    });

    assert.equal(readA.length, 1, 'A sees exactly its own row');
    assert.equal(readA[0].message_id, receiptA);
    assert.equal(readA[0]._remoteCommand.commandId, 'a-1');
    assert.equal(readB.length, 1, 'B sees exactly its own row');
    assert.equal(readB[0].message_id, receiptB);
    assert.equal(readB[0]._remoteCommand.commandId, 'b-1');

    // A namespace the box never recorded for this session answers empty — the phone cannot read
    // another peer's traffic, and an unrelated session id is empty too.
    const stranger = peerNamespace('anchor-C', boxInstanceId);
    assert.deepEqual(commandQueries.listScopedRemoteSubmissions(db, {
      namespaceHash: stranger.namespaceHash, instanceId: stranger.instanceId, sessionId: BOX_SESSION_ID,
    }), []);
    assert.deepEqual(commandQueries.listScopedRemoteSubmissions(db, {
      namespaceHash: peerA.namespaceHash, instanceId: peerA.instanceId, sessionId: 'other-session',
    }), []);
  });
});

test('the peer is authorized by the shipped rule before its read runs', () => {
  const rule = authRules.getHttpAuthRule('GET', '/api/remote/submissions');
  assert.equal(authRules.authorize(PEER_AUTH, rule, { enforceStepUp: true }).ok, true,
    'the same rule row the box consults admits the peer bearer');
  assert.equal(authRules.authorize(POOL_PEER_AUTH, rule, { enforceStepUp: true }).ok, true,
    'the pool-member credential class is admitted by the same row');
});

test('a pool member keeps the hub\'s namespace and its rows (the identity is the hub)', async () => {
  await withClonedDb(async (db) => {
    relayStore.ensureRemoteRelaySchema(db);
    migrateToV47({ getDb: () => db, setSchemaVersion: () => {}, log: { log() {} } });

    const boxInstanceId = 'box-instance-pool';
    const syncPeer = peerNamespace('anchor-A', boxInstanceId, 'sync-peer-token');
    const poolPeer = peerNamespace('anchor-A', boxInstanceId, 'machine-pool');
    assert.deepEqual(poolPeer, syncPeer,
      'the same hub id derives the same namespace whichever credential class dialled');

    const receipt = seedPeerRow(db, { namespace: syncPeer, commandId: 'a-1', updatedAt: 1_700_000_000_000 });
    // The hub re-dials with the pool secret: it still sees the receipt it created under the env
    // bearer, so a credential switch never strands the owner's prompt.
    const read = commandQueries.listScopedRemoteSubmissions(db, {
      namespaceHash: poolPeer.namespaceHash, instanceId: poolPeer.instanceId, sessionId: BOX_SESSION_ID,
    });
    assert.equal(read.length, 1, 'the pool member reads the same row set');
    assert.equal(read[0].message_id, receipt);

    // …and a DIFFERENT pool member stays isolated.
    const otherPool = peerNamespace('anchor-B', boxInstanceId, 'machine-pool');
    assert.deepEqual(commandQueries.listScopedRemoteSubmissions(db, {
      namespaceHash: otherPool.namespaceHash, instanceId: otherPool.instanceId, sessionId: BOX_SESSION_ID,
    }), []);
  });
});

// ---------------------------------------------------------------------------------------------
// The one-hop guard (lib/remote-machine-proxy.js:407-420): a request that already came from a pool
// member (X-CTM-Forwarded-By) is never forwarded again, so two machines whose catalogs each name the
// other as owner cannot bounce one phone command between them (A→B→A).
// ---------------------------------------------------------------------------------------------
test('an already-forwarded command or status read runs locally and is never forwarded again', async () => {
  const { deps, forwards } = ownerHarness();
  const hop = { headers: { 'x-ctm-forwarded-by': ANCHOR_INSTANCE_ID } };
  assert.equal(await phoneOwnerRoute.routePhoneMessage(envelope(), { ...deps, req: hop }), null);
  const url = new URL(`http://anchor.example.test/api/remote/submissions?session_id=${BOX_SESSION_ID}&limit=5`);
  assert.equal(await phoneOwnerRoute.routeSubmissionsRead(url, { ...deps, req: hop }), null);
  assert.equal(forwards.length, 0, 'nothing is dialled for a forwarded request');
  // The phone's own request (no hop header) still routes.
  const direct = await phoneOwnerRoute.routePhoneMessage(envelope(), { ...deps, req: { headers: {} } });
  assert.equal(direct.payload.forwarded, true);
  assert.equal(forwards.length, 1);
});

test('both shipped call sites hand the inbound request to the router', () => {
  assert.match(MODULE_SOURCE, /routePhoneMessage\(initialEnvelope\.message \|\| message, \{ req \}\)/);
  assert.match(MODULE_SOURCE, /routeSubmissionsRead\(url, \{ req \}\)/);
});

// These tests live here, not in tests/remote-outcome-stamp.test.js, so that file requires only
// lib/remote-outcome-stamp.js.
// ---------------------------------------------------------------------------------------------
// The coordinator's phone forward (lib/phone-owner-route.js#_forward)
// ---------------------------------------------------------------------------------------------

const STAMP_BOX_SESSION_ID = 'dddddddd-1111-2222-3333-444444444444';
const STAMP_MACHINE_NAME = 'Box C';

function stampHarness(boxBody) {
  const proxy = {
    async forwardMachineHttp() {
      return { ok: true, status: 200, text: JSON.stringify(boxBody) };
    },
  };
  const catalog = {
    getMirrorSessionMachine: () => ({ machineInstanceId: 'box-1', machineName: STAMP_MACHINE_NAME, health: 'ok' }),
    resolveForwardTarget: () => ({ ok: true, machine: { instanceId: 'box-1', url: 'http://box.example.test' }, machineName: STAMP_MACHINE_NAME, proxy }),
  };
  return { catalog, proxy };
}

function stampEnvelope() {
  return {
    id: 'm-1',
    type: 'session.send_message',
    version: 1,
    created_at: new Date().toISOString(),
    body: { session_id: STAMP_BOX_SESSION_ID, text: 'hello box' },
  };
}

function stampPlain(value) { return JSON.parse(JSON.stringify(value)); }

test('a box answer that LACKS outcome is stamped by the forward', async () => {
  // An older box relays an unstamped refusal.
  const deps = stampHarness({ ok: false, error: 'session_busy', code: 'session_busy', message: 'The agent is busy.' });
  const routed = await phoneOwnerRoute.routePhoneMessage(stampEnvelope(), deps);
  assert.equal(routed.status, 200);
  assert.equal(routed.payload.outcome, 'not_delivered');
  assert.equal(routed.payload.input_effect, 'none');
  assert.equal(routed.payload.reason, 'session_busy');
  assert.equal(routed.payload.message, 'The agent is busy.');
  assert.equal(routed.payload.forwarded, true);
  assert.equal(routed.payload.machine_name, STAMP_MACHINE_NAME);
});

test('a box answer that HAS outcome is passed through byte-identical', async () => {
  const boxAnswer = {
    ok: false, error: 'choice_not_submit_form', code: 'choice_not_submit_form',
    outcome: 'not_delivered', input_effect: 'none', reason: 'choice_not_submit_form', message: 'no separate submit step',
  };
  const deps = stampHarness(boxAnswer);
  const routed = await phoneOwnerRoute.routePhoneMessage(stampEnvelope(), deps);
  // The box's own outcome fields are never rewritten; only the anchor's forwarding tags are added.
  assert.deepEqual(stampPlain(routed.payload), { ...boxAnswer, machine_name: STAMP_MACHINE_NAME, forwarded: true });
});

test('a successful old-box answer is stamped delivered', async () => {
  const deps = stampHarness({ ok: true, type: 'session.send_message', result: { ok: true, status: 'sent' } });
  const routed = await phoneOwnerRoute.routePhoneMessage(stampEnvelope(), deps);
  assert.equal(routed.payload.outcome, 'delivered');
  assert.equal(routed.payload.input_effect, 'full');
  assert.deepEqual(routed.payload.result, { ok: true, status: 'sent' });
});

// =============================================================================================
// A known MIRROR whose owner cannot be resolved answers 503 owner_unknown, never a local 200
//
// A `GET /api/remote/submissions` read for a session the hub KNOWS is a MIRROR but whose owner it
// cannot resolve must answer 503 {ok:false, code:'owner_unknown'} — never fall through to this
// machine's own read, which holds no row for the box's command and answers an empty 200. The client
// reads an empty 200 as "absent" and RESENDS. A truly local session keeps its local read
// byte-identically.
// =============================================================================================
const MIRROR_SESSION_ID = 'eeeeeeee-1111-2222-3333-444444444444';
const MIRROR_ROW = { machineInstanceId: 'box-instance-1', machineName: 'box-one', health: 'ok', source: 'catalog', at: 1 };

test('isKnownMirrorSession is the catalog ownership resolver, and it fails closed', () => {
  const deps = { catalog: { getMirrorSessionMachine: (id) => (String(id) === MIRROR_SESSION_ID ? MIRROR_ROW : null) } };
  assert.equal(phoneOwnerRoute.isKnownMirrorSession(MIRROR_SESSION_ID, deps), true);
  assert.equal(phoneOwnerRoute.isKnownMirrorSession(LOCAL_SESSION_ID, deps), false, 'a local/unknown id is never a mirror');
  assert.equal(phoneOwnerRoute.isKnownMirrorSession('', deps), false, 'no id is never a mirror');
  const throwing = { catalog: { getMirrorSessionMachine: () => { throw new Error('catalog fault'); } } };
  assert.equal(phoneOwnerRoute.isKnownMirrorSession(MIRROR_SESSION_ID, throwing), false, 'a catalog fault is not a refusal');
  assert.equal(phoneOwnerRoute.isKnownMirrorSession(MIRROR_SESSION_ID, {}), false, 'no catalog seam');
});

test('a forwarded submissions read names its purpose session-forward:remote-submissions', async () => {
  const forwards = [];
  const deps = {
    catalog: {
      getMirrorSessionMachine: () => MIRROR_ROW,
      resolveForwardTarget: () => ({
        ok: true,
        machine: { instanceId: MIRROR_ROW.machineInstanceId, url: 'http://box.example.test' },
        machineName: MIRROR_ROW.machineName,
        proxy: {
          forwardMachineHttp: async (args) => {
            forwards.push(args);
            return { ok: true, status: 200, text: JSON.stringify({ ok: true, submissions: [] }) };
          },
        },
      }),
    },
  };
  const reply = await phoneOwnerRoute.routeSubmissionsRead(
    new URL(`http://anchor.example.test/api/remote/submissions?session_id=${MIRROR_SESSION_ID}&limit=5`), deps);
  assert.equal(forwards.length, 1, 'forwarded exactly once');
  assert.equal(forwards[0].method, 'GET');
  assert.equal(forwards[0].pathname, '/api/remote/submissions');
  assert.equal(forwards[0].purpose, 'session-forward:remote-submissions', 'the read is observable in the hub log');
  assert.equal(reply.status, 200);
});

// The shipped route (the /api/remote/submissions branch of handleRemoteApi) driven through the
// module's own `configure()` seam — what is asserted is the code that ships.
function installConfiguredAnchor(deps) {
  const calls = { replies: [], localReads: 0 };
  remoteSessions.configure({
    dbModule: { getDb: () => ({}) },
    sessions: deps.localSessions || new Map(),
    phoneOwnerRoute: deps.route,
    _remoteSubmissionPublic: (row) => row,
    _mainDbCensus: { runOutsideRequestZone: (fn) => fn() },
    _healRemoteSubmissionRows: async (submissions) => submissions,
    _sendRemoteJson: (res, status, payload) => { calls.replies.push({ status, payload }); res.writableEnded = true; },
    _remoteCommandRuntime: {
      handleSubmissionsGet: async (args) => { calls.localReads += 1; args.sendJson(200, { ok: true, submissions: [] }); },
    },
  });
  return calls;
}

async function getConfiguredSubmissions(search, deps) {
  const calls = installConfiguredAnchor(deps);
  const req = { method: 'GET', headers: {}, socket: {}, aborted: false, destroyed: false };
  const res = { writableEnded: false, destroyed: false };
  await remoteSessions.handleRemoteApi(req, res, new URL(`http://anchor.example.test/api/remote/submissions${search}`));
  return { calls, reply: calls.replies[calls.replies.length - 1] };
}

test('a known mirror with no resolvable owner answers 503 owner_unknown, never a local 200', async () => {
  const route = { routeSubmissionsRead: async () => null, isKnownMirrorSession: (id) => String(id) === MIRROR_SESSION_ID };
  const { calls, reply } = await getConfiguredSubmissions(`?session_id=${MIRROR_SESSION_ID}`, { route, localSessions: new Map() });

  assert.equal(reply.status, 503);
  assert.equal(reply.payload.ok, false);
  assert.equal(reply.payload.code, 'owner_unknown');
  assert.equal(reply.payload.retryable, true);
  assert.equal(calls.localReads, 0, 'a mirror with an unresolved owner never falls through to the hub-local read');

  // The client verdict for that 503 is cannot_check: no resend, absentStreak stays 0.
  const verdict = Confirm.classifyAnswer(
    { clientMessageId: 'cmid-1', createdAt: 0 }, { status: 503, payload: reply.payload }, 0);
  assert.equal(verdict.kind, 'cannot_check');
  assert.equal(verdict.code, 'owner_unknown');
});

test('a LOCAL session is never a "known mirror", so its hub-local read runs unchanged', async () => {
  // The local-wins rule lives in the resolver itself (lib/remote-machine-catalog.js
  // `getMirrorSessionMachine` returns null for an id this instance holds), which the predicate test
  // above drives. The route therefore only needs the resolver's own verdict: a local id is not a
  // mirror, and the local read below runs byte-identically to before.
  const localSessions = new Map([[LOCAL_SESSION_ID, { id: LOCAL_SESSION_ID }]]);
  const route = {
    routeSubmissionsRead: async () => null,
    isKnownMirrorSession: (id) => String(id) === MIRROR_SESSION_ID,
  };
  const { calls, reply } = await getConfiguredSubmissions(`?session_id=${LOCAL_SESSION_ID}`, { route, localSessions });

  assert.equal(calls.localReads, 1, 'the local session map wins: its read is unchanged');
  assert.equal(reply.status, 200);
  assert.equal(reply.payload.ok, true);
});

test('an unknown id, and a read with no session_id, keep the hub-local read', async () => {
  const route = { routeSubmissionsRead: async () => null, isKnownMirrorSession: () => false };
  const unknown = await getConfiguredSubmissions('?session_id=nobody-knows-this', { route, localSessions: new Map() });
  assert.equal(unknown.calls.localReads, 1);
  assert.equal(unknown.reply.status, 200);

  const noId = await getConfiguredSubmissions('?limit=5', { route, localSessions: new Map() });
  assert.equal(noId.calls.localReads, 1);
  assert.equal(noId.reply.status, 200);
});

test('a successfully forwarded read is returned as-is and never runs the local read', async () => {
  const route = {
    routeSubmissionsRead: async () => ({ status: 200, payload: { ok: true, forwarded: true, submissions: [{ message_id: 'x', status: 'sent' }] } }),
    isKnownMirrorSession: () => true,
  };
  const { calls, reply } = await getConfiguredSubmissions(`?session_id=${MIRROR_SESSION_ID}`, { route, localSessions: new Map() });
  assert.equal(reply.status, 200);
  assert.equal(reply.payload.forwarded, true);
  assert.equal(reply.payload.submissions.length, 1);
  assert.equal(calls.localReads, 0);
});

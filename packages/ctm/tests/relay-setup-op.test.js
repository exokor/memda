'use strict';

// The `relay.setup` / `relay.setup_state` bridge ops and the hub route that
// dispatches them.
//
// the hub's op reaches a fake box and returns the shape unchanged, and the hub process
// performs no relay write (an EMPTY data dir on the hub side).
// the invitation/code/DNS token are consumed on the BOX (the fake box sees them) and appear
// in NO hub response, audit row or log line (a canary string, asserted on all three).
// an outbound-only hub refuses `outbound_only_machine` BEFORE any frame is sent.
// a box that refuses with the ownership codes has that refusal returned unchanged and
// nothing on either side is touched.
// `CTM_RELAY_HUB_SETUP=0`: the op is not registered and the Machines control is not rendered.
// `deadlineMs` is honoured — a stalled box answers a NAMED timeout, never an unhandled
// rejection — and the budget is clamped to the bridge's own ceiling.
//
// The op body is exercised over an INJECTED route seam (`findRoute`), so no plugin is loaded and no
// port is opened; the hub dispatch is exercised over injected `machineRows` / `forward` / `runLocalOp`
// seams for the same reason (nothing is written into the tree, every temp dir is under os.tmpdir()
// and removed in `after`).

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

const SELF = Object.freeze({ instanceId: 'hub-1', displayName: 'Hub One' });
const MEMBER = Object.freeze({ instanceId: 'box-2', displayName: 'Box Two', enabled: true, url: 'http://box-2.example.test:3456' });
const CANARY = 'ctmrelay1:CANARY-INVITE-do-not-echo-9f3a7b';
const CANARY_TOKEN = 'examplecorp-CANARY-DNS-TOKEN-4c1d';

const strayDirs = [];

function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  strayDirs.push(dir);
  return dir;
}

/** Everything under `dir`, recursively, as posix-relative paths — the "did anything get written" read. */
function listAll(dir) {
  const out = [];
  const walk = (base, rel) => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(next);
      if (entry.isDirectory()) walk(path.join(base, entry.name), next);
    }
  };
  walk(dir, '');
  return out.sort();
}

// The target of a `relay.setup` accepts the hub's owner assertion only from the
// machine it has PINNED as its hub/coordinator (`isOwnerMachine`, lib/peer-sign.js) — the party whose own
// local relay-setup route is the owner-gated one. In this file the frames are forwarded by THIS machine
// which is the hub, so pin SELF as its own owner through the same seam lib/peer-identity.js registers at
// boot. Nothing pinned would answer "no owner" for every id, which is the fail-closed direction.
test.before(() => {
  peerSign.setOwnerContextProviders({ selfInstanceId: () => SELF.instanceId, coordinatorId: () => SELF.instanceId });
});

test.after(() => {
  peerSign.setOwnerContextProviders(null);
  for (const dir of strayDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** The body a box's own `/api/plugins/relay/setup` answers with. */
function boxBody(overrides = {}) {
  return {
    ok: true,
    state: 'ready',
    steps: [
      { id: 'managed_record', status: 'skipped', detail: 'already adopted' },
      { id: 'enrollment', status: 'done', detail: 'enrolled' },
      { id: 'dns', status: 'done', detail: 'record published' },
    ],
    hostname: 'box-a.relay.example.test',
    caa_record: '0 issue "letsencrypt.org; accounturi=https://acme/acct/1; validationmethods=tls-alpn-01"',
    dns: { mode: 'written', record: null, verified: true },
    policy: { schema: 1, instanceId: 'box-2', revision: 3, enabled: true },
    ...overrides,
  };
}

/** A fake in-process plugin route: records the body it was handed, answers `body`. */
function fakeRoute(body, { status = 200, onCall = null } = {}) {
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
          const parsed = text ? JSON.parse(text) : {};
          calls.push({ method: req.method, url: req.url, body: parsed, dataDir: ctx.dataDir });
          if (onCall) onCall({ req, res, ctx, body: parsed });
          ctx.json(res, status, typeof body === 'function' ? body(parsed) : body);
          resolve();
        });
      });
    },
  };
  return { route, calls };
}

/** A capturing logger: any line it is handed is recorded verbatim. */
function capturingLogger() {
  const lines = [];
  const push = (...args) => lines.push(args.map((value) => String(value)).join(' '));
  return { lines, log: push, info: push, warn: push, error: push };
}

// ── the hub dispatches, the box runs, the hub writes nothing ───────────────────────────────

test('the dispatch reaches the member and returns its body unchanged', async () => {
  const hubDir = mkTemp('relay-hub-');
  const forwardCalls = [];
  const result = await relaySetup.dispatchRelaySetupToMember({
    machine: 'Box Two',
    op: relaySetup.RELAY_SETUP_OP,
    args: { invite: CANARY, revision: 1 },
    callerSessionId: 'session-1',
    deadlineMs: 110000,
  }, {
    machineRows: () => [MEMBER, SELF],
    selfIdentity: () => SELF,
    outboundOnly: () => false,
    dataDir: () => hubDir,
    forward: async (request) => {
      forwardCalls.push(request);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, result: boxBody() }) };
    },
  });

  assert.deepEqual(result, boxBody(), "the member's response is returned byte for byte");
  assert.equal(forwardCalls.length, 1, 'exactly one frame was sent');
  const sent = forwardCalls[0];
  assert.equal(sent.pathname, '/api/hub-bridge/relay');
  assert.equal(sent.method, 'POST');
  const frame = JSON.parse(sent.body);
  assert.equal(frame.v, 1);
  assert.equal(frame.op, 'relay.setup', 'the member is asked for the relay-setup op');
  assert.equal(frame.actor.machineInstanceId, SELF.instanceId, 'the actor is the HUB, taken from this machine');
  assert.equal(frame.actor.callerSessionId, 'session-1');
  assert.equal(frame.via.hubInstanceId, SELF.instanceId);
  assert.equal(sent.deps.timeoutMs, 110000, 'the explicit deadline rides the forward');
  assert.deepEqual(listAll(hubDir), [], 'the hub process wrote no relay file, and nothing else');
});

test('the op drives the box\'s own plugin route in process, and the box writes are the box\'s', async () => {
  const boxDir = mkTemp('relay-box-');
  const { route, calls } = fakeRoute(boxBody());
  const result = await relaySetup.runRelaySetupOp(
    { invite: CANARY, machineName: 'box-a', revision: 1, deadlineMs: 5000 },
    {},
    { findRoute: (method, pathname) => (method === 'POST' && pathname === relaySetup.RELAY_SETUP_ROUTE ? route : null), dataDir: () => boxDir },
  );
  assert.deepEqual(result, boxBody(), 'the plugin route\'s body comes back unchanged');
  assert.equal(calls.length, 1, 'the route was invoked exactly once');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, relaySetup.RELAY_SETUP_ROUTE);
  assert.equal(calls[0].dataDir, boxDir, 'the route is handed the box\'s own data dir');
  assert.deepEqual(listAll(boxDir), [], 'the op itself writes no relay file: the plugin route owns every write');
});

test('a machine with no relay plugin route is a named refusal, never a crash', async () => {
  await assert.rejects(
    () => relaySetup.runRelaySetupOp({ invite: CANARY }, {}, { findRoute: () => null, dataDir: () => mkTemp('relay-none-') }),
    (error) => error.code === relaySetup.RELAY_SETUP_UNAVAILABLE_CODE,
  );
});

test('the default route seam reads the plugin host route table (and is safe with nothing loaded)', () => {
  const deps = relaySetup.relaySetupDeps({});
  const route = deps.findRoute('POST', relaySetup.RELAY_SETUP_ROUTE);
  assert.ok(route === null || typeof route.handler === 'function', 'a loaded plugin host answers a route, an empty one answers null');
});

test('the route table lookup is what decides, so a state read uses the GET route', async () => {
  const { route, calls } = fakeRoute({ ok: true, state: 'service_running', steps: [] });
  const asked = [];
  const result = await relaySetup.runRelaySetupStateOp({ fresh: true, deadlineMs: 1000 }, {}, {
    findRoute: (method, pathname) => {
      asked.push(`${method} ${pathname}`);
      return method === 'GET' ? route : null;
    },
    dataDir: () => mkTemp('relay-state-'),
  });
  assert.deepEqual(asked, [`GET ${relaySetup.RELAY_SETUP_STATE_ROUTE}`]);
  assert.deepEqual(result, { ok: true, state: 'service_running', steps: [] });
  assert.equal(calls[0].url, `${relaySetup.RELAY_SETUP_STATE_ROUTE}?fresh=1`);
});

// ── the canary — the credential is consumed on the box and echoed nowhere ────────────────────

test('the invitation and DNS token reach the BOX and appear in no hub response, audit row or log', async () => {
  const hubDir = mkTemp('relay-canary-');
  const logger = capturingLogger();
  const { route, calls } = fakeRoute((body) => boxBody({ dns: { mode: 'written', record: null, verified: true } }));
  hubBridge.configure({ audit: (entry) => hubBridgeAccess.audit(entry), now: () => 1762819200000 });
  hubBridgeAccess.configure({ dataDir: hubDir, now: () => 1762819200000 });
  registerHostOps(hubBridge, {
    findRoute: (method, pathname) => (method === 'POST' && pathname === relaySetup.RELAY_SETUP_ROUTE ? route : null),
    dataDir: () => hubDir,
    logger,
  });

  const verdict = await hubBridge.runLocalOp(
    relaySetup.RELAY_SETUP_OP,
    { invite: CANARY, code: 'code-canary-11', dnsToken: CANARY_TOKEN, revision: 1 },
    { machineInstanceId: MEMBER.instanceId, callerSessionId: 'session-canary', via: 'relay:hub-1' },
  );

  // 1. The box SAW both secrets — the credential really is consumed on the member.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.invite, CANARY, 'the invitation arrives on the box');
  assert.equal(calls[0].body.dns_token, CANARY_TOKEN, 'the DNS token arrives on the box');
  // 2. The hub's response carries neither (and carries the box's own body).
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.result, boxBody());
  const responseText = JSON.stringify(verdict);
  assert.ok(!responseText.includes(CANARY), 'no invitation in the hub response');
  assert.ok(!responseText.includes(CANARY_TOKEN), 'no DNS token in the hub response');
  assert.ok(!responseText.includes('code-canary-11'), 'no enrollment code in the hub response');
  // 3. The audit row — the production sink digests args, so the file must not carry them either.
  await hubBridgeAccess.flushAudit();
  const auditText = fs.readFileSync(path.join(hubDir, 'hub-bridge-audit.jsonl'), 'utf8');
  assert.ok(auditText.includes('relay.setup'), 'the run WAS audited');
  assert.ok(!auditText.includes(CANARY) && !auditText.includes(CANARY_TOKEN) && !auditText.includes('code-canary-11'),
    'no secret can reach the audit row');
  // 4. Nothing was logged.
  assert.deepEqual(logger.lines.filter((line) => line.includes('CANARY')), [], 'no secret is logged');
});

test('a refusal from the box never echoes the credential either', async () => {
  const { route } = fakeRoute((body) => {
    // A hostile/naive plugin that echoed its input would fail this test — the op must not add to it.
    return { ok: false, code: 'relay_invite_malformed', message: 'invite is not a ctmrelay1: invitation', fix: 'Ask for a fresh invitation.' };
  });
  const result = await relaySetup.runRelaySetupOp({ invite: CANARY }, {}, {
    findRoute: () => route,
    dataDir: () => mkTemp('relay-refuse-'),
  });
  assert.equal(result.code, 'relay_invite_malformed');
  assert.ok(!JSON.stringify(result).includes(CANARY));
});

// ── an outbound-only machine never sets itself up through this op ────────────────────

test('an outbound-only hub refuses outbound_only_machine before any frame is sent', async () => {
  const sent = [];
  const ran = [];
  await assert.rejects(
    () => relaySetup.dispatchRelaySetupToMember(
      { machine: SELF.instanceId, op: relaySetup.RELAY_SETUP_OP, args: { invite: CANARY } },
      {
        machineRows: () => [MEMBER, SELF],
        selfIdentity: () => SELF,
        outboundOnly: () => true,
        forward: async (request) => { sent.push(request); return { ok: true, status: 200, text: '{}' }; },
        runLocalOp: async () => { ran.push('local'); return { ok: true, result: {} }; },
      },
    ),
    (error) => error.code === 'outbound_only_machine',
  );
  assert.deepEqual(sent, [], 'nothing was sent on the wire');
  assert.deepEqual(ran, [], 'and no local run happened either');
});

test('a hub that is NOT outbound-only sets ITSELF up locally, without a relay hop', async () => {
  const ran = [];
  const sent = [];
  const result = await relaySetup.dispatchRelaySetupToMember(
    { machine: 'Hub One', op: relaySetup.RELAY_SETUP_OP, args: { invite: CANARY }, callerSessionId: 's1' },
    {
      machineRows: () => [MEMBER, SELF],
      selfIdentity: () => SELF,
      outboundOnly: () => false,
      forward: async (request) => { sent.push(request); return { ok: true, status: 200, text: '{}' }; },
      runLocalOp: async (op, args, ctx) => { ran.push({ op, args, ctx }); return { ok: true, result: boxBody() }; },
    },
  );
  assert.deepEqual(result, boxBody());
  assert.deepEqual(sent, [], 'a self-target never crosses the wire');
  assert.equal(ran.length, 1);
  assert.equal(ran[0].op, 'relay.setup');
  assert.equal(ran[0].ctx.via, 'relay:self');
});

test('a name that matches no member is machine_unknown, never a local run', async () => {
  await assert.rejects(
    () => relaySetup.dispatchRelaySetupToMember({ machine: 'nope', op: relaySetup.RELAY_SETUP_OP }, {
      machineRows: () => [MEMBER],
      selfIdentity: () => SELF,
      outboundOnly: () => false,
      forward: async () => { throw new Error('must not be sent'); },
    }),
    (error) => error.code === 'machine_unknown' && /Box Two/.test(error.message),
  );
});

// ── the box's own refusals come back unchanged and nothing is touched ──────────────────

test("the box's ownership refusal is returned unchanged and neither side is written", async () => {
  const boxDir = mkTemp('relay-own-box-');
  const hubDir = mkTemp('relay-own-hub-');
  const jobFile = path.join(boxDir, 'relay-client-job.json');
  fs.writeFileSync(jobFile, '{"instance":"someone-else"}\n');
  const before = fs.statSync(jobFile).mtimeMs;

  const { route } = fakeRoute({ ok: false, code: 'relay_service_other_instance', message: 'a relay job on this machine serves another instance', fix: 'Resolve the collision by hand.', state: 'service_installed', steps: [] });
  const result = await relaySetup.runRelaySetupOp({ invite: CANARY }, {}, { findRoute: () => route, dataDir: () => boxDir });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'relay_service_other_instance', 'the code is passed through, not re-worded');
  assert.equal(fs.statSync(jobFile).mtimeMs, before, 'the box\'s job file was not touched');
  assert.deepEqual(listAll(hubDir), [], 'and the hub side wrote nothing');

  // The same refusal travelling through the hub dispatch keeps its code and its body.
  const forwarded = await relaySetup.dispatchRelaySetupToMember(
    { machine: 'Box Two', op: relaySetup.RELAY_SETUP_OP, args: { invite: CANARY } },
    {
      machineRows: () => [MEMBER],
      selfIdentity: () => SELF,
      outboundOnly: () => false,
      forward: async () => ({ ok: true, status: 200, text: JSON.stringify({ ok: true, result }) }),
    },
  );
  assert.deepEqual(forwarded, result);
});

test('an unreachable member is machine_unreachable; a member with no relay route is relay_unsupported', async () => {
  const deps = (forward) => ({ machineRows: () => [MEMBER], selfIdentity: () => SELF, outboundOnly: () => false, forward });
  await assert.rejects(
    () => relaySetup.dispatchRelaySetupToMember({ machine: 'Box Two', op: relaySetup.RELAY_SETUP_OP }, deps(async () => ({ ok: false, code: 'timeout', error: 'timeout' }))),
    (error) => error.code === 'machine_unreachable',
  );
  await assert.rejects(
    () => relaySetup.dispatchRelaySetupToMember({ machine: 'Box Two', op: relaySetup.RELAY_SETUP_OP }, deps(async () => ({ ok: true, status: 404, text: '' }))),
    (error) => error.code === 'relay_unsupported',
  );
});

// ── the flag ────────────────────────────────────────────────────────────────────────────────

test('with CTM_RELAY_HUB_SETUP=0 the op is not registered at all', () => {
  const previous = process.env.CTM_RELAY_HUB_SETUP;
  process.env.CTM_RELAY_HUB_SETUP = '0';
  try {
    const registered = [];
    const fake = { registerOp: (name) => registered.push(name) };
    relaySetup.registerRelaySetupOps(fake, {});
    assert.deepEqual(registered, [], 'a switched-off build registers neither name');
  } finally {
    if (previous === undefined) delete process.env.CTM_RELAY_HUB_SETUP;
    else process.env.CTM_RELAY_HUB_SETUP = previous;
  }
});

test('with the flag on, both names register with their tiers and are relayable', () => {
  const seen = new Map();
  const fake = { registerOp: (name, def) => seen.set(name, def) };
  relaySetup.registerRelaySetupOps(fake, {});
  assert.deepEqual([...seen.keys()].sort(), ['relay.setup', 'relay.setup_state']);
  assert.equal(seen.get('relay.setup').tier, 'mutating');
  assert.equal(seen.get('relay.setup_state').tier, 'none');
  assert.ok(hubBridge.RELAYABLE_OPS.includes('relay.setup'), 'the member is reached over the relay lane');
  assert.ok(hubBridge.RELAYABLE_OPS.includes('relay.setup_state'));
  assert.ok(!hubBridge.MACHINE_SCOPED_RELAY_OPS.includes('relay.setup'), 'a setup call always has a caller session');
});

// ── the deadline ────────────────────────────────────────────────────────────────────────────

test('a stalled box answers the op\'s NAMED timeout, at the deadline it was given', async () => {
  let budget = 0;
  const stalled = { pluginId: 'relay', handler: () => new Promise(() => {}) };
  await assert.rejects(
    () => relaySetup.runRelaySetupOp({ invite: CANARY, deadlineMs: 4242 }, {}, {
      findRoute: () => stalled,
      dataDir: () => mkTemp('relay-stall-'),
      setTimeoutFn: (fn, ms) => { budget = ms; return setTimeout(fn, 1); },
      clearTimeoutFn: (timer) => clearTimeout(timer),
    }),
    (error) => error.code === relaySetup.RELAY_SETUP_TIMEOUT_CODE,
  );
  assert.equal(budget, 4242, 'the caller\'s own budget is the one used');
});

test('the budget defaults to 110 000 ms and can never exceed the bridge ceiling', () => {
  assert.equal(relaySetup.relaySetupDeadlineMs(undefined), relaySetup.RELAY_SETUP_DEFAULT_DEADLINE_MS);
  assert.equal(relaySetup.RELAY_SETUP_DEFAULT_DEADLINE_MS, 110000);
  assert.ok(relaySetup.RELAY_SETUP_DEFAULT_DEADLINE_MS < 122000, 'below the bridge MAX (lib/hub-bridge-box.js)');
  assert.equal(relaySetup.relaySetupDeadlineMs(999999), relaySetup.RELAY_SETUP_MAX_DEADLINE_MS);
  assert.equal(relaySetup.relaySetupDeadlineMs(-1), relaySetup.RELAY_SETUP_DEFAULT_DEADLINE_MS);
  assert.equal(relaySetup.relaySetupDeadlineMs('nonsense'), relaySetup.RELAY_SETUP_DEFAULT_DEADLINE_MS);
});

test('a route handler that throws is a NAMED refusal, never an unhandled rejection', async () => {
  await assert.rejects(
    () => relaySetup.runRelaySetupOp({ invite: CANARY }, {}, {
      findRoute: () => ({ handler: () => { throw new Error('boom'); } }),
      dataDir: () => mkTemp('relay-throw-'),
    }),
    (error) => error.code === relaySetup.RELAY_SETUP_FAILED_CODE,
  );
});

// ── the hub HTTP route ────────────────────────────────────────────────────────────────────────────

/** A request whose body is `body` (a plain object), as node's http server would hand it over. */
function postReq(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = 'POST';
  req.url = '/api/hub-bridge/members/box-a/relay-setup';
  return req;
}

/** Wire the route's two seams (the dispatcher and the response capture) in ONE configure. */
function captureResponses(dispatch) {
  const captured = [];
  apiHubBridge.configure({
    relaySetupDispatch: dispatch,
    sendJsonResponse: (res, status, payload) => { captured.push({ status, payload }); return payload; },
  });
  return captured;
}

test('route: POST /members/:machine/relay-setup dispatches and answers the member body with HTTP 200', async () => {
  const seen = [];
  const captured = captureResponses(async (request) => { seen.push(request); return boxBody(); });
  await apiHubBridge.handleMemberRelaySetup(postReq({ invite: CANARY, machineName: 'box-a', dnsToken: CANARY_TOKEN, revision: 2, callerSessionId: 's9', deadlineMs: 60000 }), {}, null, { machine: 'box-a' });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].status, 200);
  assert.deepEqual(captured[0].payload, boxBody(), 'the member\'s response is returned unchanged');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].machine, 'box-a');
  assert.equal(seen[0].op, 'relay.setup');
  assert.equal(seen[0].callerSessionId, 's9');
  assert.equal(seen[0].deadlineMs, 60000);
  assert.equal(seen[0].args.invite, CANARY);
  assert.equal(seen[0].args.dnsToken, CANARY_TOKEN);
});

test('route: a named refusal is DATA with HTTP 200; a bad body or a missing machine is a 400', async () => {
  const captured = captureResponses(async () => { const error = new Error('Hub One is outbound-only'); error.code = 'outbound_only_machine'; throw error; });
  await apiHubBridge.handleMemberRelaySetup(postReq({}), {}, null, { machine: 'hub-1' });
  assert.equal(captured[0].status, 200, 'named refusals are data, like every other bridge route');
  assert.equal(captured[0].payload.ok, false);
  assert.equal(captured[0].payload.error.code, 'outbound_only_machine');
  assert.ok(!JSON.stringify(captured[0].payload).includes(CANARY));

  await apiHubBridge.handleMemberRelaySetup(postReq({}), {}, null, { machine: '' });
  assert.equal(captured[1].status, 400);
  assert.equal(captured[1].payload.error.code, 'machine_required');

  const bad = Readable.from([Buffer.from('{not json')]);
  bad.method = 'POST';
  await apiHubBridge.handleMemberRelaySetup(bad, {}, null, { machine: 'box-a' });
  assert.equal(captured[2].status, 400);
  assert.equal(captured[2].payload.error.code, 'invalid_json');
});

test('route: GET /members/:machine/relay-setup-state is the read-only twin and passes ?fresh=1', async () => {
  const seen = [];
  const captured = captureResponses(async (request) => { seen.push(request); return { ok: true, state: 'dns_pending', steps: [] }; });
  const url = new URL('http://localhost/api/hub-bridge/members/box-a/relay-setup-state?fresh=1&deadlineMs=5000');
  await apiHubBridge.handleMemberRelaySetupState({ method: 'GET' }, {}, url, { machine: 'box-a' });
  assert.equal(captured[0].status, 200);
  assert.deepEqual(captured[0].payload, { ok: true, state: 'dns_pending', steps: [] });
  assert.equal(seen[0].op, relaySetup.RELAY_SETUP_STATE_OP);
  assert.equal(seen[0].args.fresh, true);
  assert.equal(seen[0].deadlineMs, 5000);
});

test('route: the handler resolves lib/relay-setup-op.js\'s own dispatch lazily (no boot wiring needed)', async () => {
  // Configure with NO dispatcher at all: the handler must fall back to the module's production
  // dispatch, whose deps are resolved lazily on the call. A member that matches nothing in this
  // process's registry proves it ran and refused by name, rather than crashing on a missing dep.
  const captured = [];
  apiHubBridge.configure({
    relaySetupDispatch: null,
    sendJsonResponse: (res, status, payload) => { captured.push({ status, payload }); return payload; },
  });
  await apiHubBridge.handleMemberRelaySetup(postReq({}), {}, null, { machine: 'ghost-instance-id' });
  assert.equal(captured[0].status, 200);
  assert.equal(captured[0].payload.error.code, 'machine_unknown');
});

// ── the OWNER's machine action keeps the pre-change relay path ─────────────────────────

test('relay.setup RUNS over the relay route (the owner\'s step-up is its authority), while exec is gated on the target', async () => {
  const dir = mkTemp('relay-owner-op-');
  const clock = 1762819200000;
  hubBridge._resetForTests();
  hubBridgeAccess.configure({ dataDir: dir, now: () => clock, randomUUID: () => 'ask-owner-op-1', broadcast: () => {} });
  hubBridge.configure({
    selfIdentity: () => SELF,
    now: () => clock,
    decide: (request) => hubBridgeAccess.decide(request),
    audit: (entry) => hubBridgeAccess.audit(entry),
  });
  const { route, calls } = fakeRoute(() => boxBody());
  registerHostOps(hubBridge, {
    findRoute: (method, pathname) => (method === 'POST' && pathname === relaySetup.RELAY_SETUP_ROUTE ? route : null),
    dataDir: () => dir,
  });
  // The `exec` BODY is not what this test measures — only that an agent op reaches the target's gate.
  hubBridge.registerOp('exec', { tier: 'exec', run: async () => ({ stdout: 'ran', code: 0 }) });

  let body = null;
  let reply = null;
  apiHubBridge.configure({
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { reply = { status, payload }; return payload; },
  });
  // The relay route binds the body's
  // `actor.machineInstanceId` to the PROVEN caller. These frames are forwarded by THIS machine
  // (lib/relay-setup-op.js dials with its own pool bearer and this machine's identity), so the proven
  // caller is SELF — the principal lib/auth-context.js resolves and writes to `req.ctmAuth` before the
  // handler runs. The in-process dispatch below hands the handler that same `ctmAuth` shape (there is no
  // socket/stream, so lib/peer-identity.js `canBindPeerBody` is false and the injected reader owns the body).
  const provenAuth = { authenticated: true, source: 'machine-pool', proven: true, provenInstanceId: SELF.instanceId };
  const relay = async (request) => { body = request; reply = null; await apiHubBridge.handleRelay({ ctmAuth: provenAuth }, {}); return reply; };
  const actor = { machineInstanceId: SELF.instanceId, machineName: SELF.displayName, callerSessionId: '' };

  // 1. The Machines-page action, forwarded exactly as lib/relay-setup-op.js forwards it — `callerSessionId: ''`
  // carrying the owner assertion the hub mints for this exact machine.
  const setup = await relay({
    v: 1,
    op: relaySetup.RELAY_SETUP_OP,
    args: {
      invite: 'ctmrelay1:synthetic-owner-op',
      ownerAssert: apiHubBridge.relaySetupOwnerAssertValue(relaySetup.RELAY_SETUP_OP, SELF.instanceId),
    },
    actor,
    via: { hubInstanceId: SELF.instanceId },
  });
  assert.equal(setup.status, 200);
  assert.equal(setup.payload.ok, true, `relay.setup runs on the relay lane: ${JSON.stringify(setup.payload)}`);
  assert.deepEqual(setup.payload.result, boxBody(), 'the member\'s own body, unchanged');
  assert.equal(calls.length, 1, 'the member\'s plugin route really ran');
  await hubBridgeAccess.flushAudit();
  const setupRow = fs.readFileSync(path.join(dir, 'hub-bridge-audit.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line)).find((row) => row.op === relaySetup.RELAY_SETUP_OP);
  assert.equal(setupRow.via, `relay:${SELF.instanceId}`, 'the relay identity, byte for byte');
  assert.equal(setupRow.lane, 'relay');
  assert.equal(setupRow.relayedBy, SELF.instanceId);

  // 2. Same lane, same hub, an AGENT op: the TARGET decides — no trust, no grant, so an ask.
  const exec = await relay({
    v: 1, op: 'exec', args: { command: 'echo hi' },
    actor: { ...actor, callerSessionId: 'owner-op-session' }, via: { hubInstanceId: SELF.instanceId },
  });
  assert.equal(exec.payload.ok, false, 'an agent op is refused by the TARGET, never admitted by the hub');
  assert.equal(exec.payload.error.code, 'hub_grant_required');
  assert.equal(typeof exec.payload.error.askExpiresAt, 'number');

  // 3. The `never` veto still runs FIRST on the owner path too: a vetoed run never reaches the member.
  await hubBridgeAccess.writeTrust({ machines: { [SELF.instanceId]: 'never' } });
  const vetoed = await relay({
    v: 1, op: relaySetup.RELAY_SETUP_OP, args: { invite: 'ctmrelay1:synthetic-owner-op' },
    actor, via: { hubInstanceId: SELF.instanceId },
  });
  assert.equal(vetoed.payload.error.code, 'relay_denied_by_target');
  assert.equal(calls.length, 1, 'a vetoed run never reaches the member');
});

// ── the Machines card ────────────────────────────────────────────────────────────

const card = require('../public/js/machines-card-html.js');

function memberRow(relay) {
  return { instanceId: 'box-2', displayName: 'Box Two', health: 'reachable', relay };
}

test('card: a member whose relay state is not ready renders ONE control plus the plain-language steps', () => {
  const html = card.machinesCardRelaySetupHtml(memberRow({
    state: 'dns_pending',
    steps: [{ id: 'dns', status: 'pending', detail: 'no token configured' }, { id: 'certificate', status: 'pending' }],
    failure: { code: 'relay_dns_no_token', message: 'No DNS token is configured.', fix: 'Paste the record shown by hand.' },
  }), {});
  assert.equal((html.match(/data-machine-relay-setup="/g) || []).length, 1, 'exactly ONE control');
  assert.match(html, /Turn on internet access/);
  assert.match(html, /data-relay-setup="dns_pending"/);
  // Each step is its label; the pending word lives in the summary, not on every row.
  assert.match(html, /Publish the DNS\/CAA record/);
  assert.match(html, /Get the certificate/);
  assert.doesNotMatch(html, /— to do/);
  // The failure record folds the list open and stays visible above it.
  assert.match(html, /<details data-relay-steps data-el="B30" open>/);
  const failureAt = html.indexOf('<div data-relay-failure>');
  const detailsAt = html.indexOf('<details data-relay-steps');
  assert.ok(failureAt !== -1 && detailsAt !== -1 && failureAt < detailsAt, 'the failure div is above the details');
  assert.match(html, /No DNS token is configured\./);
  assert.match(html, /Paste the record shown by hand\./);
});

test('card: a ready member renders no control, and an unread row renders nothing', () => {
  assert.equal(card.machinesCardRelaySetupHtml(memberRow({ state: 'ready', steps: [] }), {}), '');
  assert.equal(card.machinesCardRelaySetupHtml(memberRow(undefined), {}), '');
  assert.equal(card.machinesCardRelaySetupHtml(null, {}), '');
});

test('card: the member id is escaped and a card with no id renders a disabled control', () => {
  const html = card.machinesCardRelaySetupHtml({ instanceId: '"onmouseover="evil', displayName: 'x', relay: { state: 'unknown' } }, {});
  assert.ok(!html.includes('onmouseover="evil"'), 'the id is escaped into the attribute');
  assert.match(html, /&quot;onmouseover=&quot;evil/);
  assert.match(card.machinesCardRelaySetupHtml({ relay: { state: 'unknown' } }, {}), /disabled/);
});

test('card: with the client flag off the control is not rendered', () => {
  const previous = globalThis.CTM_RELAY_HUB_SETUP;
  globalThis.CTM_RELAY_HUB_SETUP = false;
  try {
    assert.equal(card.machinesRelayHubSetupEnabled(), false);
    assert.equal(card.machinesCardRelaySetupHtml(memberRow({ state: 'not_enrolled', steps: [] }), {}), '');
  } finally {
    if (previous === undefined) delete globalThis.CTM_RELAY_HUB_SETUP;
    else globalThis.CTM_RELAY_HUB_SETUP = previous;
  }
  assert.equal(card.machinesCardRelaySetupHtml(memberRow({ state: 'not_enrolled', steps: [] }), {}).includes('Turn on internet access'), true);
});

test('card: the control reaches the Access section of a MEMBER card only (never this machine\'s own)', () => {
  const relay = { state: 'not_enrolled', steps: [{ id: 'enrollment', status: 'pending' }] };
  const member = card.machinesCardAccessHtml(memberRow(relay), false, 1762819200000, undefined, {}, {});
  assert.match(member, /data-machine-relay-setup="box-2"/, 'a member card offers the control');
  assert.match(member, /Enroll this machine with the invitation/);
  assert.doesNotMatch(member, /— to do/);
  const self = card.machinesCardAccessHtml(memberRow(relay), true, 1762819200000, undefined, {}, {});
  assert.equal(self.includes('data-machine-relay-setup'), false, 'a self card is never dispatched to');
});

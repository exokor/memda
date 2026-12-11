'use strict';

// The phone-access orchestrator's PURE logic. Every dependency is injected, so this file opens no socket and starts
// no listener — the network half of the contract ("always connect to 127.0.0.1") is pinned here by
// the recorded call table, and structurally by tests/phone-access-channels.test.js.
//
// What is asserted:
//   - plan channels: 'forward' for `*.localhost` rows, 'none' for LAN / tailnet / reach rows;
//   - approve order, and the exact paths + bodies the four calls carry;
//   - `no_admin_channel` for a channel-'none' member while the others still complete;
//   - no `ctmreach1_` / `ctmattach1_` / `ctmpool1_` / offer code in any result or log line.

// @test-inputs: ../lib/phone-access.js ../lib/api/phone-access.js

const test = require('node:test');
const assert = require('node:assert/strict');

const phoneAccess = require('../lib/phone-access');

const SELF = { instanceId: 'hub-1', displayName: 'Hub' };
const SELF_PORT = 4000;
const ANCHOR = 'anchor-1';
const MEMBER = 'member-1';
const ANCHOR_PUBLIC_URL = 'https://anchor.r.memda.sh';
const NOW = 1_700_000_000_000;
// The three credential families the secret scan looks for, plus a one-time offer code.
const OFFER_CODE = 'BCDF-GHJK';
const SECRETS = [
  'ctmreach1_zzzz.yyyy',
  'ctmattach1_zzzz.yyyy',
  `ctmpool1_${'a'.repeat(16)}.${'b'.repeat(16)}`,
];

/** The fleet every test starts from: one anchor, one forward member, and three non-channels. */
function defaultFleet() {
  return [
    { instanceId: ANCHOR, displayName: 'Anchor', url: `http://anchor.localhost:4101` },
    { instanceId: MEMBER, displayName: 'Box A', url: 'http://box-a.localhost:4102' },
    { instanceId: 'lan-1', displayName: 'Lan', url: 'http://192.0.2.9:4009' },
    { instanceId: 'tail-1', displayName: 'Tail', url: 'http://box-a.tailnet-a.ts.net:4008' },
    { instanceId: 'reach-1', displayName: 'Reach', url: 'http://reach.localhost:4103', transport: 'reach' },
  ];
}

function facts(instanceId, publicUrls, extra = {}) {
  return { status: 200, json: { instanceId, name: instanceId, publicUrls, pairable: true, ...extra } };
}

/**
 * Install stubbed deps and record every channel call.
 *
 * `routes` is keyed `"<port> <METHOD> <path>"` first, then `"<METHOD> <path>"`, then `"<path>"`;
 * a missing entry answers 404 `not_found` (the real wall's own shape for an unknown route). A route
 * value may be a plain response or a function of the recorded call.
 */
function harness({ machines = defaultFleet(), routes = {} } = {}) {
  const calls = [];
  const logs = [];
  const table = new Map(Object.entries(routes));
  phoneAccess.configure({
    listMachines: () => ({ machines, hubNetworkSuspect: false }),
    selfIdentity: () => SELF,
    selfPort: () => SELF_PORT,
    now: () => NOW,
    logger: { warn: (line) => logs.push(String(line)) },
    httpRequest: async (options) => {
      const call = {
        host: options.host,
        port: options.port,
        hostHeader: options.hostHeader,
        method: options.method,
        path: options.path,
        body: options.body,
        headers: options.headers,
      };
      calls.push(call);
      const key = `${options.port} ${options.method} ${options.path}`;
      const entry = table.get(key) ?? table.get(`${options.method} ${options.path}`) ?? table.get(options.path);
      if (entry === undefined) {
        if (table.get('__throw__') === key) throw new Error('connect ECONNREFUSED');
        return { status: 404, json: { error: 'not_found' } };
      }
      return typeof entry === 'function' ? entry(call) : entry;
    },
  });
  return {
    calls,
    logs,
    paths: () => calls.map((call) => `${call.method} ${call.path}`),
    portOf: (path) => calls.filter((call) => call.path === path).map((call) => call.port),
  };
}

/** A fleet where the anchor is A and every reachable machine has no grant yet. */
function happyRoutes(extra = {}) {
  return {
    [`${SELF_PORT} GET /api/phone-access/anchor-facts`]: facts(SELF.instanceId, []),
    [`4101 GET /api/phone-access/anchor-facts`]: facts(ANCHOR, [ANCHOR_PUBLIC_URL]),
    [`${SELF_PORT} GET /api/reach/grants`]: { status: 200, json: { ok: true, grants: [], dialer: [] } },
    [`4102 GET /api/reach/grants`]: { status: 200, json: { ok: true, grants: [], dialer: [] } },
    '4101 POST /api/reach/offers': { status: 200, json: { ok: true, code: OFFER_CODE, url: 'http://127.0.0.1:3456', expiresAt: NOW + 60_000 } },
    ...extra,
  };
}

test.afterEach(() => phoneAccess._resetForTests());

// ---------------------------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------------------------

test('channelFor answers self, forward or none — and nothing else', () => {
  const { channelFor } = phoneAccess;
  assert.equal(channelFor({ instanceId: SELF.instanceId, url: '' }, SELF.instanceId), 'self');
  assert.equal(channelFor({ instanceId: ANCHOR, url: 'http://anchor.localhost:4101' }, SELF.instanceId), 'forward');
  assert.equal(channelFor({ instanceId: ANCHOR, url: 'http://ANCHOR.LOCALHOST:4101' }, SELF.instanceId), 'forward',
    'the host match is case-insensitive (a Host header is too)');
  assert.equal(channelFor({ instanceId: ANCHOR, url: 'http://box-a-2.localhost:1' }, SELF.instanceId), 'forward');

  const none = [
    'http://192.0.2.9:4009', // a documentation address: never a `<name>.localhost` forward
    'http://192.0.2.5:4009',
    'http://198.51.100.4:4009',
    'http://box-a.tailnet-a.ts.net:4008', // a tailnet name
    'https://anchor.localhost:4101', // not plain http — the SSH forward is http
    'http://localhost:4101', // the bare loopback name is not a `<name>.localhost` forward
    'http://anchor.localhost', // no port, nothing to connect to
    'http://anchor.localhost:0',
    'http://anchor.localhost:99999',
    '',
    'not a url',
    'file:///tmp/x',
  ];
  for (const url of none) {
    assert.equal(channelFor({ instanceId: 'box-x', url }, SELF.instanceId), 'none', `url ${JSON.stringify(url)}`);
  }
  assert.equal(channelFor({ instanceId: 'reach-1', url: 'http://reach.localhost:4103', transport: 'reach' }, SELF.instanceId), 'none',
    'a reach row is never an admin channel, however its url reads');
  assert.equal(channelFor(null, SELF.instanceId), 'none');
});

test('the plan tags every machine with its channel, and names the anchor', async () => {
  const h = harness({ routes: happyRoutes() });
  const plan = await phoneAccess.buildPlan();

  assert.equal(plan.ok, true);
  assert.equal(plan.anchor.instanceId, ANCHOR, 'the anchor is the first machine whose anchor-facts carries a public url');
  assert.deepEqual(plan.anchor.publicUrls, [ANCHOR_PUBLIC_URL]);
  assert.equal(plan.anchor.ready, true);

  const byId = new Map(plan.machines.map((row) => [row.instanceId, row]));
  assert.equal(byId.get(SELF.instanceId).channel, 'self');
  assert.equal(byId.get(SELF.instanceId).role, 'self');
  assert.equal(byId.get(ANCHOR).channel, 'forward');
  assert.equal(byId.get(ANCHOR).role, 'anchor');
  assert.equal(byId.get(ANCHOR).grantToAnchor, null, 'the anchor holds no grant to itself');
  assert.equal(byId.get(MEMBER).channel, 'forward');
  assert.equal(byId.get(MEMBER).role, 'member');
  assert.equal(byId.get(MEMBER).grantToAnchor, null);
  for (const id of ['lan-1', 'tail-1', 'reach-1']) {
    assert.equal(byId.get(id).channel, 'none', id);
    assert.equal(byId.get(id).reason, 'no_admin_channel', id);
  }
  assert.deepEqual(plan.machines.map((row) => row.instanceId),
    [SELF.instanceId, ANCHOR, MEMBER, 'lan-1', 'tail-1', 'reach-1'], 'the self row is always first');

  // Nothing was dialled but the three anchor-facts probes (every admin channel answers, in
  // parallel), the two grant reads, and the ONE pairable machine's pending list (self has no
  // public url, so it has no queue to read).
  assert.deepEqual(h.paths(), [
    'GET /api/phone-access/anchor-facts',
    'GET /api/phone-access/anchor-facts',
    'GET /api/phone-access/anchor-facts',
    'GET /api/reach/grants',
    'GET /api/reach/grants',
    'GET /api/auth/pairing-requests',
  ]);
  assert.deepEqual(h.portOf('/api/reach/grants'), [SELF_PORT, 4102], 'self and the forward member, never a none-channel row');
});

test('self is the anchor when its own anchor-facts has a public url', async () => {
  const h = harness({
    routes: {
      ...happyRoutes(),
      [`${SELF_PORT} GET /api/phone-access/anchor-facts`]: facts(SELF.instanceId, ['https://hub.r.memda.sh']),
    },
  });
  const plan = await phoneAccess.buildPlan();
  assert.equal(plan.anchor.instanceId, SELF.instanceId);
  assert.equal(plan.anchor.channel, 'self');
  assert.equal(h.paths()[0], 'GET /api/phone-access/anchor-facts');
});

test('CTM_PHONE_ANCHOR pins the anchor (and an unreachable pin is reported, not thrown)', async () => {
  const h = harness({
    routes: happyRoutes({
      '4102 GET /api/phone-access/anchor-facts': facts(MEMBER, ['https://box-a.relay.example.test']),
    }),
  });
  process.env.CTM_PHONE_ANCHOR = MEMBER;
  try {
    const plan = await phoneAccess.buildPlan();
    assert.equal(plan.anchor.instanceId, MEMBER, 'the pin wins over the first-answering rule');
    // A pin naming a machine with no channel leaves no anchor at all; the plan says so.
    process.env.CTM_PHONE_ANCHOR = 'lan-1';
    const pinned = await phoneAccess.buildPlan();
    assert.equal(pinned.anchor.instanceId, '');
    assert.equal(pinned.anchor.ready, false);
    assert.equal(pinned.anchor.reason, 'no_anchor');
    assert.deepEqual(pinned.pendingRequests, []);
  } finally {
    delete process.env.CTM_PHONE_ANCHOR;
  }
  assert.ok(h.calls.length > 0, 'the harness really was driven');
});

// ---------------------------------------------------------------------------------------------
// callOverChannel — the one socket
// ---------------------------------------------------------------------------------------------

test('callOverChannel always connects to 127.0.0.1 and carries the forward Host header', async () => {
  const h = harness({
    routes: {
      '4101 GET /api/x': { status: 200, json: { ok: true } },
      [`${SELF_PORT} GET /api/x`]: { status: 200, json: { ok: true } },
    },
  });

  const forward = await phoneAccess.callOverChannel(
    { instanceId: ANCHOR, channel: 'forward', url: 'http://anchor.localhost:4101' }, 'GET', '/api/x');
  assert.equal(forward.status, 200);
  assert.deepEqual(h.calls[0], {
    host: '127.0.0.1',
    port: 4101,
    hostHeader: 'anchor.localhost:4101',
    method: 'GET',
    path: '/api/x',
    body: undefined,
    headers: {},
  });

  await phoneAccess.callOverChannel({ instanceId: SELF.instanceId, channel: 'self' }, 'GET', '/api/x');
  assert.equal(h.calls[1].host, '127.0.0.1');
  assert.equal(h.calls[1].port, SELF_PORT);
  assert.equal(h.calls[1].hostHeader, `127.0.0.1:${SELF_PORT}`);

  for (const call of h.calls) {
    assert.equal(call.host, '127.0.0.1', 'every call is loopback, whatever the row said');
    assert.equal(Object.keys(call.headers).filter((key) => /authorization|cookie/i.test(key)).length, 0,
      'no credential is ever attached');
  }
});

test('a channel with no admin path is refused, never dialled', async () => {
  const h = harness({ routes: happyRoutes() });
  for (const target of [{ channel: 'none' }, { channel: '' }, { channel: 'forward', url: 'http://x.example.test:1' }, null]) {
    await assert.rejects(
      () => phoneAccess.callOverChannel(target, 'GET', '/api/x'),
      (error) => error.code === 'phone_access_channel_refused' && error.name === 'PhoneAccessError',
      `target ${JSON.stringify(target)}`,
    );
  }
  assert.equal(h.calls.length, 0, 'a refused channel opens no socket');
});

// ---------------------------------------------------------------------------------------------
// buildPlan — pendingRequests and degradation
// ---------------------------------------------------------------------------------------------

test('pendingRequests keeps only pending, unexpired requests, and only their public fields', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 GET /api/auth/pairing-requests': {
        status: 200,
        json: {
          ok: true,
          requests: [
            { id: 'req-pending', code: '123456', label: 'Phone', created_at: 10, expires_at: NOW + 60_000, secret: SECRETS[0] },
            { id: 'req-expired', code: '222222', label: 'Stale', created_at: 9, expires_at: NOW - 1 },
            { id: 'req-approved', code: '333333', label: 'Done', created_at: 8, expires_at: NOW + 60_000, approved_at: 11 },
            { id: 'req-rejected', code: '444444', label: 'No', created_at: 7, expires_at: NOW + 60_000, rejected_at: 12 },
            { id: '', code: '555555', created_at: 6, expires_at: NOW + 60_000 },
          ],
        },
      },
    }),
  });
  const plan = await phoneAccess.buildPlan();
  assert.deepEqual(plan.pendingRequests, [
    {
      requestId: 'req-pending',
      code: '123456',
      label: 'Phone',
      createdAt: 10,
      expiresAt: NOW + 60_000,
      instanceId: ANCHOR,
      machineName: 'Anchor',
      origin: '',
      deviceHint: '',
      isAnchor: true,
    },
  ], 'exactly the pending, unexpired request: its five public fields plus the machine it sits on');
  assert.equal(h.portOf('/api/auth/pairing-requests')[0], 4101, 'read off the ANCHOR, over its channel');
});

test('an unreachable machine reports reason unreachable and never throws', async () => {
  const h = harness({
    routes: {
      ...happyRoutes(),
      '4102 GET /api/reach/grants': () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4102'); },
    },
  });
  const plan = await phoneAccess.buildPlan();
  const member = plan.machines.find((row) => row.instanceId === MEMBER);
  assert.equal(member.channel, 'forward');
  assert.equal(member.reason, 'unreachable');
  assert.equal(member.grantToAnchor, null);
  assert.equal(plan.anchor.instanceId, ANCHOR, 'one silent machine does not hide the anchor');
  assert.ok(h.logs.some((line) => line.includes(MEMBER)), 'the failure is reported once, in a log line');
});

test('a member with no channel is never asked for a plan-side grant read', async () => {
  const h = harness({ routes: happyRoutes() });
  const plan = await phoneAccess.buildPlan();
  assert.equal(h.portOf('/api/reach/grants').includes(4009), false);
  assert.equal(plan.machines.filter((row) => row.channel === 'none').length, 3);
});

// ---------------------------------------------------------------------------------------------
// Approve
// ---------------------------------------------------------------------------------------------

test('approve (read) makes exactly these calls, in this order, with these bodies', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 POST /api/auth/pairing-requests/req-1/approve': { status: 200, json: { ok: true, request: { id: 'req-1' } } },
      '4102 POST /api/reach/grants': { status: 200, json: { ok: true, grant: { grantId: 'g-2', token: SECRETS[0] } } },
    }),
  });

  const outcome = await phoneAccess.approve({ requestId: 'req-1', include: [MEMBER], scope: 'read' });

  assert.deepEqual(outcome, {
    ok: true,
    status: 200,
    results: [
      { instanceId: ANCHOR, step: 'approve', ok: true },
      { instanceId: MEMBER, step: 'grant', ok: true },
    ],
  });

  assert.deepEqual(h.calls.map((call) => `${call.port} ${call.method} ${call.path}`), [
    `${SELF_PORT} GET /api/phone-access/anchor-facts`, // 1. find the anchor (self first)
    `4101 GET /api/phone-access/anchor-facts`,
    `4102 GET /api/phone-access/anchor-facts`, // ...every admin channel answers, in parallel
    `4101 POST /api/auth/pairing-requests/req-1/approve`, // 2. the phone's request, on the anchor
    `4102 GET /api/reach/grants`, // 3. does the member already hold a grant?
    `4101 POST /api/reach/offers`, // 4. mint the one-time code ON the anchor
    `4102 POST /api/reach/grants`, // 5. hand it to the member (the offer path)
  ]);

  assert.deepEqual(h.calls[3].body, { scopes: ['read'] }, "read maps to the store's ['read']");
  assert.deepEqual(h.calls[5].body, {}, 'the offer mints with no body');
  assert.deepEqual(h.calls[6].body, {
    url: ANCHOR_PUBLIC_URL,
    code: OFFER_CODE,
    scope: 'read',
    expiry: 'never',
  }, 'the offer path: the anchor’s public url + the one-time code, never a peerInstanceId');

  // The forward legs carry the row's Host header; the anchor's own loopback leg does not.
  assert.equal(h.calls[0].hostHeader, `127.0.0.1:${SELF_PORT}`);
  assert.equal(h.calls[1].hostHeader, 'anchor.localhost:4101');
  assert.equal(h.calls[3].hostHeader, 'anchor.localhost:4101');
  assert.equal(h.calls[4].hostHeader, 'box-a.localhost:4102');
  assert.equal(h.calls[5].hostHeader, 'anchor.localhost:4101');
  assert.equal(h.calls[6].hostHeader, 'box-a.localhost:4102');
});

test('drive maps to read + respond, and the anchor is never granted to itself', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 POST /api/auth/pairing-requests/req-2/approve': { status: 200, json: { ok: true, request: { id: 'req-2' } } },
      [`${SELF_PORT} POST /api/reach/grants`]: { status: 200, json: { ok: true, grant: { grantId: 'g-self' } } },
    }),
  });

  const outcome = await phoneAccess.approve({ requestId: 'req-2', include: [ANCHOR, SELF.instanceId], scope: 'drive' });
  assert.equal(outcome.ok, true);
  assert.deepEqual(h.calls[3].body, { scopes: ['read', 'respond'] }, "drive maps to ['read','respond']");
  assert.deepEqual(outcome.results, [
    { instanceId: ANCHOR, step: 'approve', ok: true },
    { instanceId: SELF.instanceId, step: 'grant', ok: true },
  ], 'the anchor is stepped over in (2): there is no grant to itself');
  assert.equal(h.portOf('/api/reach/grants').length, 2, 'the self member asks for its grants exactly once');
  assert.deepEqual(h.calls[6].body, {
    url: ANCHOR_PUBLIC_URL, code: OFFER_CODE, scope: 'drive', expiry: 'never',
  });
});

// ---------------------------------------------------------------------------------------------
// Partial completion
// ---------------------------------------------------------------------------------------------

test('a channel-none member is no_admin_channel while the others still complete', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 POST /api/auth/pairing-requests/req-3/approve': { status: 200, json: { ok: true, request: { id: 'req-3' } } },
      '4102 POST /api/reach/grants': { status: 200, json: { ok: true, grant: { grantId: 'g-3' } } },
      [`${SELF_PORT} POST /api/reach/grants`]: { status: 200, json: { ok: true, grant: { grantId: 'g-self-3' } } },
    }),
  });

  const outcome = await phoneAccess.approve({
    requestId: 'req-3',
    include: ['lan-1', MEMBER, 'reach-1', SELF.instanceId],
    scope: 'read',
  });

  assert.equal(outcome.ok, true, 'a partial failure is still a 200 with per-machine results');
  assert.deepEqual(outcome.results, [
    { instanceId: ANCHOR, step: 'approve', ok: true },
    { instanceId: 'lan-1', step: 'grant', ok: false, code: 'no_admin_channel' },
    { instanceId: MEMBER, step: 'grant', ok: true },
    { instanceId: 'reach-1', step: 'grant', ok: false, code: 'no_admin_channel' },
    { instanceId: SELF.instanceId, step: 'grant', ok: true },
  ]);

  // The refused machines were never dialled, and the ticked ones each got their own grant call
  // (a read, then the offer-path write).
  assert.deepEqual(h.portOf('/api/reach/grants'), [4102, 4102, SELF_PORT, SELF_PORT]);
});

test('a member that already holds a live grant to the anchor is skipped', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 POST /api/auth/pairing-requests/req-4/approve': { status: 200, json: { ok: true, request: { id: 'req-4' } } },
      '4102 GET /api/reach/grants': {
        status: 200,
        json: {
          ok: true,
          grants: [
            { grantId: 'g-old', peerInstanceId: ANCHOR, scopes: ['read'], createdAt: 1, revokedAt: null, expiresAt: null },
            { grantId: 'g-revoked', peerInstanceId: ANCHOR, scopes: ['read'], createdAt: 9, revokedAt: 10, expiresAt: null },
            { grantId: 'g-other', peerInstanceId: 'someone-else', scopes: ['read'], createdAt: 11, revokedAt: null, expiresAt: null },
          ],
          dialer: [{ grantId: 'g-old', state: 'connected' }],
        },
      },
    }),
  });

  const plan = await phoneAccess.buildPlan();
  const member = plan.machines.find((row) => row.instanceId === MEMBER);
  assert.deepEqual(member.grantToAnchor, { grantId: 'g-old', scope: 'read', state: 'connected' },
    'the newest NON-REVOKED grant, plus the dialer state, is what the plan shows');

  h.calls.length = 0;
  const outcome = await phoneAccess.approve({ requestId: 'req-4', include: [MEMBER], scope: 'read' });
  assert.deepEqual(outcome.results, [
    { instanceId: ANCHOR, step: 'approve', ok: true },
    { instanceId: MEMBER, step: 'grant', ok: true, code: 'already_granted' },
  ]);
  assert.deepEqual(h.paths().filter((path) => path === 'POST /api/reach/offers'), [],
    'a live grant means no code is minted and nothing is re-granted');
  assert.deepEqual(h.paths().filter((path) => path === 'POST /api/reach/grants'), []);
});

test('an unknown instanceId, and a failure in (2), never undo (1)', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 POST /api/auth/pairing-requests/req-5/approve': { status: 200, json: { ok: true, request: { id: 'req-5' } } },
      '4102 POST /api/reach/grants': { status: 409, json: { error: 'reach_link_peer_mismatch' } },
      '4101 POST /api/reach/offers': { status: 200, json: { ok: true, code: OFFER_CODE } },
    }),
  });
  const outcome = await phoneAccess.approve({ requestId: 'req-5', include: ['ghost-1', MEMBER], scope: 'read' });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.results, [
    { instanceId: ANCHOR, step: 'approve', ok: true },
    { instanceId: 'ghost-1', step: 'grant', ok: false, code: 'machine_unknown' },
    { instanceId: MEMBER, step: 'grant', ok: false, code: 'reach_link_peer_mismatch' },
  ]);
  const approved = h.calls.find((call) => call.path.endsWith('/approve'));
  assert.ok(approved, 'the phone’s approval was not rolled back by the member failure');
});

test('an offer that fails reports offer_failed and the member is never asked to grant', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 POST /api/auth/pairing-requests/req-6/approve': { status: 200, json: { ok: true, request: { id: 'req-6' } } },
      '4101 POST /api/reach/offers': { status: 500, json: { error: 'internal_error' } },
    }),
  });
  const outcome = await phoneAccess.approve({ requestId: 'req-6', include: [MEMBER], scope: 'read' });
  assert.deepEqual(outcome.results, [
    { instanceId: ANCHOR, step: 'approve', ok: true },
    { instanceId: MEMBER, step: 'grant', ok: false, code: 'internal_error' },
  ]);
  assert.deepEqual(h.paths().filter((path) => path === 'POST /api/reach/grants'), []);
});

test('a pairing request the anchor does not know is a 404, and an unreachable anchor a 502', async () => {
  const missing = harness({
    routes: happyRoutes({ '4101 POST /api/auth/pairing-requests/nope/approve': { status: 404, json: { error: 'pairing_request_not_found' } } }),
  });
  assert.deepEqual(await phoneAccess.approve({ requestId: 'nope', include: [], scope: 'read' }),
    { ok: false, status: 404, code: 'request_not_found' });

  const down = harness({
    routes: {
      ...happyRoutes(),
      '4101 POST /api/auth/pairing-requests/req-7/approve': () => { throw new Error('socket hang up'); },
    },
  });
  assert.deepEqual(await phoneAccess.approve({ requestId: 'req-7', include: [], scope: 'read' }),
    { ok: false, status: 502, code: 'anchor_unreachable' });
  assert.ok(missing.calls.length && down.calls.length);
});

test('with no reachable anchor at all, approve refuses with 409 anchor_no_channel', async () => {
  const h = harness({
    routes: {
      [`${SELF_PORT} GET /api/phone-access/anchor-facts`]: facts(SELF.instanceId, []),
      '4101 GET /api/phone-access/anchor-facts': facts(ANCHOR, []),
    },
  });
  assert.deepEqual(await phoneAccess.approve({ requestId: 'req-8', include: [], scope: 'read' }),
    { ok: false, status: 409, code: 'anchor_no_channel' });
  assert.equal(h.calls.some((call) => call.method === 'POST'), false, 'nothing is written without an anchor');
});

// ---------------------------------------------------------------------------------------------
// input validation
// ---------------------------------------------------------------------------------------------

test('approve validates its three inputs before any call', async () => {
  const h = harness({ routes: happyRoutes() });
  const cases = [
    [{ scope: 'read', include: [] }, 400, 'invalid_request', 'requestId is required'],
    [{ requestId: 7, include: [], scope: 'read' }, 400, 'invalid_request', 'requestId must be a string'],
    [{ requestId: 'x'.repeat(phoneAccess.MAX_REQUEST_ID_LENGTH + 1), include: [], scope: 'read' }, 400, 'invalid_request', 'requestId length cap'],
    [{ requestId: 'r', include: [], scope: 'admin' }, 400, 'invalid_scope', 'only read|drive are ours'],
    [{ requestId: 'r', include: [], scope: '' }, 400, 'invalid_scope', 'scope is required'],
    [{ requestId: 'r', include: 'member-1', scope: 'read' }, 400, 'invalid_request', 'include must be an array'],
    [{ requestId: 'r', include: [null], scope: 'read' }, 400, 'invalid_request', 'ids must be strings'],
    [{ requestId: 'r', include: [''], scope: 'read' }, 400, 'invalid_request', 'ids must be non-empty'],
    [{ requestId: 'r', include: Array.from({ length: phoneAccess.MAX_INCLUDE_IDS + 1 }, (unused, index) => `m-${index}`), scope: 'read' },
      400, 'invalid_request', 'the include cap is 16'],
  ];
  for (const [input, status, code, why] of cases) {
    const outcome = await phoneAccess.approve(input);
    assert.deepEqual(outcome, { ok: false, status, code }, why);
  }
  assert.equal(h.calls.length, 0, 'a refused request touches no machine');

  assert.equal(phoneAccess.MAX_INCLUDE_IDS, 16);
  assert.equal(phoneAccess.MAX_REQUEST_ID_LENGTH, 128);
  assert.deepEqual(phoneAccess.SCOPES, ['read', 'drive']);
  assert.deepEqual(phoneAccess.PAIRING_SCOPES, { read: ['read'], drive: ['read', 'respond'] });
});

// ---------------------------------------------------------------------------------------------
// No secret leaves the machine
// ---------------------------------------------------------------------------------------------

test('no credential family and no offer code appears in a result or a log line', async () => {
  const h = harness({
    routes: happyRoutes({
      '4101 POST /api/auth/pairing-requests/req-9/approve': {
        status: 409,
        json: { ok: false, error: SECRETS[2], detail: `bearer ${SECRETS[0]}` },
      },
      [`${SELF_PORT} POST /api/reach/grants`]: { status: 403, json: { error: SECRETS[1] } },
      '4101 POST /api/reach/offers': { status: 200, json: { ok: true, code: OFFER_CODE } },
    }),
  });

  // A failing approve, whose every answered body is full of credentials.
  const refused = await phoneAccess.approve({ requestId: 'req-9', include: [SELF.instanceId, MEMBER], scope: 'read' });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused, { ok: false, status: 409, code: 'approve_failed' },
    'the credential-shaped body degrades to the caller’s own fixed code');

  // ...and a plan, whose anchor answer carries a token in a field the planner does not publish.
  const h2 = harness({
    routes: {
      [`${SELF_PORT} GET /api/phone-access/anchor-facts`]: facts(SELF.instanceId, []),
      '4101 GET /api/phone-access/anchor-facts': facts(ANCHOR, [ANCHOR_PUBLIC_URL], { token: SECRETS[0] }),
      '4101 GET /api/auth/pairing-requests': {
        status: 200,
        json: { ok: true, requests: [{ id: 'req-9', code: '654321', label: 'Phone', created_at: 1, expires_at: NOW + 1000, secret: SECRETS[1] }] },
      },
      [`${SELF_PORT} GET /api/reach/grants`]: { status: 200, json: { ok: true, grants: [], dialer: [] } },
      '4102 GET /api/reach/grants': {
        status: 200,
        json: { ok: true, grants: [{ grantId: 'g', peerInstanceId: ANCHOR, scopes: ['read'], createdAt: 1, token: SECRETS[1] }], dialer: [] },
      },
    },
  });
  const plan = await phoneAccess.buildPlan();
  assert.equal(plan.pendingRequests[0].code, '654321', 'the PHONE’s own code is the one thing the plan does carry');

  const haystack = JSON.stringify([refused, plan, h.calls, h2.calls]);
  const logs = [...h.logs, ...h2.logs].join('\n');
  for (const secret of SECRETS) {
    assert.equal(haystack.includes(secret), false, `${secret} must not appear in any result`);
    assert.equal(logs.includes(secret), false, `${secret} must not appear in a log line`);
  }
  assert.equal(haystack.includes(OFFER_CODE), false, 'the one-time offer code is used and dropped, never returned');
  assert.equal(logs.includes(OFFER_CODE), false, 'and never logged');
  assert.equal(/[A-Z]{4}-[A-Z]{4}/.test(JSON.stringify([refused, plan])), false,
    'no result carries an offer-code-shaped value');
});

// ---------------------------------------------------------------------------------------------
// Every pairable machine's queue; approve/reject name the machine the request sits on.
// ---------------------------------------------------------------------------------------------

const BOX_B = 'box-b';
const BOX_B_PUBLIC_URL = 'https://boxb.r.memda.sh';

/** The multi-machine fleet: self (no public url) + A (the anchor, one pending) + B (pairable, one pending) + a LAN row. */
function multiFleet() {
  return [
    { instanceId: ANCHOR, displayName: 'Anchor Box', url: 'http://anchor.localhost:4101' },
    { instanceId: BOX_B, displayName: 'Box B', url: 'http://boxb.localhost:4102' },
    { instanceId: 'lan-1', displayName: 'Lan', url: 'http://192.0.2.9:4009' },
  ];
}

/** Both pairable machines answer anchor-facts; A holds one pending request (created_at 20), B one (10). */
function multiRoutes(extra = {}) {
  return {
    [`${SELF_PORT} GET /api/phone-access/anchor-facts`]: facts(SELF.instanceId, []),
    '4101 GET /api/phone-access/anchor-facts': facts(ANCHOR, [ANCHOR_PUBLIC_URL]),
    '4102 GET /api/phone-access/anchor-facts': facts(BOX_B, [BOX_B_PUBLIC_URL]),
    [`${SELF_PORT} GET /api/reach/grants`]: { status: 200, json: { ok: true, grants: [], dialer: [] } },
    '4102 GET /api/reach/grants': { status: 200, json: { ok: true, grants: [], dialer: [] } },
    '4101 GET /api/auth/pairing-requests': {
      status: 200,
      json: {
        ok: true,
        requests: [{
          id: 'req-a', code: '111111', label: 'Phone A', created_at: 20, expires_at: NOW + 60_000,
          origin: ANCHOR_PUBLIC_URL, device_hint: 'iPhone Safari',
        }],
      },
    },
    '4102 GET /api/auth/pairing-requests': {
      status: 200,
      json: {
        ok: true,
        requests: [{
          id: 'req-b', code: '222222', label: 'Phone B', created_at: 10, expires_at: NOW + 60_000,
          origin: BOX_B_PUBLIC_URL, device_hint: 'Pixel Chrome',
        }],
      },
    },
    ...extra,
  };
}

test('the plan carries every pairable machine’s request, sorted, each naming its machine', async () => {
  const h = harness({ machines: multiFleet(), routes: multiRoutes() });
  const plan = await phoneAccess.buildPlan();

  assert.equal(plan.ok, true);
  assert.equal(plan.anchor.instanceId, ANCHOR, 'the anchor is still the first pairable machine');
  assert.deepEqual(plan.pendingRequests, [
    {
      requestId: 'req-b',
      code: '222222',
      label: 'Phone B',
      createdAt: 10,
      expiresAt: NOW + 60_000,
      instanceId: BOX_B,
      machineName: 'Box B',
      origin: BOX_B_PUBLIC_URL,
      deviceHint: 'Pixel Chrome',
      isAnchor: false,
    },
    {
      requestId: 'req-a',
      code: '111111',
      label: 'Phone A',
      createdAt: 20,
      expiresAt: NOW + 60_000,
      instanceId: ANCHOR,
      machineName: 'Anchor Box',
      origin: ANCHOR_PUBLIC_URL,
      deviceHint: 'iPhone Safari',
      isAnchor: true,
    },
  ], 'sorted by createdAt ascending, each entry naming its machine, its origin and its device');
  assert.deepEqual(h.portOf('/api/auth/pairing-requests'), [4101, 4102],
    'both pairable machines were read, in _machines() order');
  assert.equal(h.calls.some((call) => call.port === 4009), false, 'the no-channel row was never dialled');
});

test('a queue that lists the same request twice is de-duplicated by (instanceId, requestId)', async () => {
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4101 GET /api/auth/pairing-requests': {
        status: 200,
        json: {
          ok: true,
          requests: [
            { id: 'req-a', code: '111111', created_at: 20, expires_at: NOW + 60_000 },
            { id: 'req-a', code: '111111', created_at: 21, expires_at: NOW + 60_000 },
          ],
        },
      },
    }),
  });
  const plan = await phoneAccess.buildPlan();
  assert.deepEqual(plan.pendingRequests.map((entry) => `${entry.instanceId}/${entry.requestId}`),
    [`${BOX_B}/req-b`, `${ANCHOR}/req-a`], 'A listed req-a twice; it appears once');
});

test('one machine’s pending read failing leaves the others in the plan, with exactly one warn', async () => {
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 GET /api/auth/pairing-requests': () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4102'); },
    }),
  });
  const plan = await phoneAccess.buildPlan();

  assert.equal(plan.ok, true, 'a failing machine is skipped, never a failed plan');
  assert.deepEqual(plan.pendingRequests.map((entry) => entry.requestId), ['req-a']);
  assert.equal(h.logs.length, 1, `exactly one warn line: ${JSON.stringify(h.logs)}`);
  assert.match(h.logs[0], /^\[phone-access\] /);
  assert.ok(h.logs[0].includes(BOX_B), 'the skipped machine is named');
});

test('a machine whose anchor-facts carries no public url is never asked for its queue', async () => {
  const h = harness({
    machines: [...multiFleet(), { instanceId: 'box-c', displayName: 'Box C', url: 'http://boxc.localhost:4103' }],
    routes: {
      ...multiRoutes(),
      '4103 GET /api/phone-access/anchor-facts': facts('box-c', []),
      '4103 GET /api/auth/pairing-requests': {
        status: 200,
        json: { ok: true, requests: [{ id: 'req-c', code: '333333', created_at: 1, expires_at: NOW + 60_000 }] },
      },
    },
  });
  const plan = await phoneAccess.buildPlan();
  assert.equal(h.portOf('/api/auth/pairing-requests').includes(4103), false,
    'an unpairable machine is asked for nothing');
  assert.deepEqual(plan.pendingRequests.map((entry) => entry.requestId), ['req-b', 'req-a']);
});

// --- approve on the request's own machine ----------------------------------------------

test('approve on a non-anchor machine posts only to that machine and mints no reach code', async () => {
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 POST /api/auth/pairing-requests/req-b/approve': { status: 200, json: { ok: true, request: { id: 'req-b' } } },
    }),
  });

  const outcome = await phoneAccess.approve({ requestId: 'req-b', instanceId: BOX_B, include: [], scope: 'read' });

  assert.deepEqual(outcome, { ok: true, status: 200, results: [{ instanceId: BOX_B, step: 'approve', ok: true }] },
    'one result: the approve, on the machine that holds the request');
  const writes = h.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(writes.map((call) => `${call.port} ${call.path}`),
    [`4102 /api/auth/pairing-requests/req-b/approve`], 'exactly one POST, on B');
  assert.deepEqual(writes[0].body, { scopes: ['read'] });
  assert.equal(writes[0].hostHeader, 'boxb.localhost:4102', 'over B’s own forward channel');
  assert.deepEqual(h.paths().filter((path) => path.includes('/api/reach/')), [],
    'a non-anchor approval offers no reach code and mints no grant');
});

test('approve on a non-anchor machine accepts include [itself] and refuses anyone else', async () => {
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 POST /api/auth/pairing-requests/req-b/approve': { status: 200, json: { ok: true } },
    }),
  });

  assert.deepEqual(await phoneAccess.approve({ requestId: 'req-b', instanceId: BOX_B, include: [BOX_B], scope: 'drive' }),
    { ok: true, status: 200, results: [{ instanceId: BOX_B, step: 'approve', ok: true }] });
  assert.deepEqual(h.calls.filter((call) => call.method === 'POST')[0].body, { scopes: ['read', 'respond'] });

  h.calls.length = 0;
  for (const include of [[ANCHOR], [BOX_B, ANCHOR], ['ghost-1']]) {
    assert.deepEqual(await phoneAccess.approve({ requestId: 'req-b', instanceId: BOX_B, include, scope: 'read' }),
      { ok: false, status: 400, code: 'invalid_request' },
      `include ${JSON.stringify(include)} names a machine other than the target`);
  }
  assert.equal(h.calls.some((call) => call.method === 'POST'), false, 'a refused include writes nothing');
});

test('approve refuses an unknown target, and follows the target’s own answer', async () => {
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 POST /api/auth/pairing-requests/nope/approve': { status: 404, json: { error: 'pairing_request_not_found' } },
      '4102 POST /api/auth/pairing-requests/req-b/approve': { status: 409, json: { error: 'pairing_request_decided' } },
    }),
  });

  assert.deepEqual(await phoneAccess.approve({ requestId: 'r', instanceId: 'ghost-1', include: [], scope: 'read' }),
    { ok: false, status: 404, code: 'machine_unknown' });
  assert.deepEqual(await phoneAccess.approve({ requestId: 'r', instanceId: 'lan-1', include: [], scope: 'read' }),
    { ok: false, status: 404, code: 'machine_unknown' }, 'a row with no admin channel is not a target');
  assert.deepEqual(await phoneAccess.approve({ requestId: 'nope', instanceId: BOX_B, include: [], scope: 'read' }),
    { ok: false, status: 404, code: 'request_not_found' });
  assert.deepEqual(await phoneAccess.approve({ requestId: 'req-b', instanceId: BOX_B, include: [], scope: 'read' }),
    { ok: false, status: 502, code: 'pairing_request_decided' },
    'any other non-200 from the box is a machine-level failure, carrying the box’s own code');

  const down = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 POST /api/auth/pairing-requests/req-b/approve': () => { throw new Error('socket hang up'); },
    }),
  });
  assert.deepEqual(await phoneAccess.approve({ requestId: 'req-b', instanceId: BOX_B, include: [], scope: 'read' }),
    { ok: false, status: 502, code: 'machine_unreachable' });
  assert.equal(down.logs.length, 1);
});

test('approve validates instanceId, and an omitted one is the untouched anchor path', async () => {
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4101 POST /api/auth/pairing-requests/req-a/approve': { status: 200, json: { ok: true } },
    }),
  });

  for (const instanceId of ['', 7, null, {}, 'x'.repeat(201)]) {
    assert.deepEqual(await phoneAccess.approve({ requestId: 'req-a', instanceId, include: [], scope: 'read' }),
      { ok: false, status: 400, code: 'invalid_request' }, `instanceId ${JSON.stringify(instanceId)}`);
  }
  assert.equal(h.calls.length, 0, 'a refused instanceId touches no machine');

  // Omitted (or the anchor's own id) is today's path: approve on the anchor.
  assert.deepEqual(await phoneAccess.approve({ requestId: 'req-a', include: [], scope: 'read' }),
    { ok: true, status: 200, results: [{ instanceId: ANCHOR, step: 'approve', ok: true }] });
  h.calls.length = 0;
  assert.deepEqual(await phoneAccess.approve({ requestId: 'req-a', instanceId: ANCHOR, include: [], scope: 'read' }),
    { ok: true, status: 200, results: [{ instanceId: ANCHOR, step: 'approve', ok: true }] });
  assert.deepEqual(h.calls.filter((call) => call.method === 'POST').map((call) => call.port), [4101]);
});

// --- reject ----------------------------------------------------------------------------

test('reject posts exactly one /reject to the named machine', async () => {
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 POST /api/auth/pairing-requests/req-b/reject': { status: 200, json: { ok: true, request: { id: 'req-b' } } },
    }),
  });

  assert.deepEqual(await phoneAccess.reject({ requestId: 'req-b', instanceId: BOX_B }), { ok: true, status: 200 });
  assert.deepEqual(h.calls.map((call) => `${call.port} ${call.method} ${call.path}`),
    ['4102 POST /api/auth/pairing-requests/req-b/reject'], 'exactly one call, and it is the reject');
  assert.deepEqual(h.calls[0].body, {}, 'the reject carries no body');
  assert.equal(h.calls[0].hostHeader, 'boxb.localhost:4102', 'over B’s own forward channel');

  // The anchor and this machine itself are legitimate reject targets too.
  const anchorReject = harness({
    machines: multiFleet(),
    routes: multiRoutes({ '4101 POST /api/auth/pairing-requests/req-a/reject': { status: 200, json: { ok: true } } }),
  });
  assert.deepEqual(await phoneAccess.reject({ requestId: 'req-a', instanceId: ANCHOR }), { ok: true, status: 200 });
  assert.deepEqual(anchorReject.portOf('/api/auth/pairing-requests/req-a/reject'), [4101]);
});

test('reject refuses an unknown machine and an invalid instanceId, before any call', async () => {
  const h = harness({ machines: multiFleet(), routes: multiRoutes() });
  const cases = [
    [{ requestId: 'req-b', instanceId: 'ghost-1' }, 404, 'machine_unknown'],
    [{ requestId: 'req-b', instanceId: 'lan-1' }, 404, 'machine_unknown'],
    [{ requestId: 'req-b' }, 400, 'invalid_request'],
    [{ requestId: 'req-b', instanceId: '' }, 400, 'invalid_request'],
    [{ requestId: 'req-b', instanceId: 7 }, 400, 'invalid_request'],
    [{ requestId: 'req-b', instanceId: 'x'.repeat(201) }, 400, 'invalid_request'],
    [{ instanceId: BOX_B }, 400, 'invalid_request'],
    [{ requestId: '', instanceId: BOX_B }, 400, 'invalid_request'],
    [{ requestId: 'x'.repeat(phoneAccess.MAX_REQUEST_ID_LENGTH + 1), instanceId: BOX_B }, 400, 'invalid_request'],
  ];
  for (const [input, status, code] of cases) {
    assert.deepEqual(await phoneAccess.reject(input), { ok: false, status, code }, JSON.stringify(input));
  }
  assert.equal(h.calls.length, 0, 'a refused reject touches no machine');
});

test('reject follows the box’s answer — 404, transport, and any other non-200', async () => {
  const missing = harness({
    machines: multiFleet(),
    routes: multiRoutes({ '4102 POST /api/auth/pairing-requests/nope/reject': { status: 404, json: { error: 'pairing_request_not_found' } } }),
  });
  assert.deepEqual(await phoneAccess.reject({ requestId: 'nope', instanceId: BOX_B }),
    { ok: false, status: 404, code: 'request_not_found' });

  const refused = harness({
    machines: multiFleet(),
    routes: multiRoutes({ '4102 POST /api/auth/pairing-requests/req-b/reject': { status: 409, json: { error: 'pairing_request_decided' } } }),
  });
  assert.deepEqual(await phoneAccess.reject({ requestId: 'req-b', instanceId: BOX_B }),
    { ok: false, status: 502, code: 'pairing_request_decided' });

  const credentialShaped = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 POST /api/auth/pairing-requests/req-b/reject': { status: 500, json: { error: SECRETS[2], detail: `bearer ${SECRETS[0]}` } },
    }),
  });
  assert.deepEqual(await phoneAccess.reject({ requestId: 'req-b', instanceId: BOX_B }),
    { ok: false, status: 502, code: 'machine_unreachable' }, 'a credential-shaped body degrades to the fixed code');

  const down = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4102 POST /api/auth/pairing-requests/req-b/reject': () => { throw new Error('socket hang up'); },
    }),
  });
  assert.deepEqual(await phoneAccess.reject({ requestId: 'req-b', instanceId: BOX_B }),
    { ok: false, status: 502, code: 'machine_unreachable' });
  assert.ok(missing.calls.length && refused.calls.length && down.calls.length);
});

// --- no secret leaves its machine, on any of the three paths -------------------------

test('no plan/approve/reject result or warn line carries a request or claim secret', async () => {
  // A request secret and a claim secret in the shapes the box mints (lib/mobile-auth-store.js →
  // lib/auth-rules.js' credential families), i.e. the values the module's prefix gate must refuse to echo.
  const REQUEST_SECRET = `ctmattach1_${'r'.repeat(16)}.${'s'.repeat(16)}`;
  const CLAIM_SECRET = `ctmdev1_${'c'.repeat(16)}.${'d'.repeat(16)}`;
  const h = harness({
    machines: multiFleet(),
    routes: multiRoutes({
      '4101 GET /api/auth/pairing-requests': {
        status: 200,
        json: {
          ok: true,
          requests: [{
            id: 'req-a', code: '111111', label: 'Phone A', created_at: 20, expires_at: NOW + 60_000,
            origin: ANCHOR_PUBLIC_URL, device_hint: 'iPhone Safari',
            secret: REQUEST_SECRET, claim_secret: CLAIM_SECRET, token: SECRETS[2],
          }],
        },
      },
      '4102 GET /api/auth/pairing-requests': () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4102'); },
      '4102 POST /api/auth/pairing-requests/req-b/approve': {
        status: 403, json: { error: REQUEST_SECRET, claim_secret: CLAIM_SECRET, token: SECRETS[1] },
      },
      '4102 POST /api/auth/pairing-requests/req-b/reject': {
        status: 409, json: { error: REQUEST_SECRET, detail: `claim ${CLAIM_SECRET}`, token: SECRETS[0] },
      },
    }),
  });

  const plan = await phoneAccess.buildPlan();
  const approved = await phoneAccess.approve({ requestId: 'req-b', instanceId: BOX_B, include: [], scope: 'read' });
  const rejected = await phoneAccess.reject({ requestId: 'req-b', instanceId: BOX_B });

  assert.equal(plan.pendingRequests.length, 1, 'A’s request is still the one thing the plan carries');
  assert.equal(approved.ok, false);
  assert.equal(rejected.ok, false);
  assert.equal(approved.code, 'machine_unreachable', 'the credential-shaped box answer degrades to our own code');
  assert.equal(rejected.code, 'machine_unreachable');

  const haystack = JSON.stringify([plan, approved, rejected, h.calls]);
  const logs = h.logs.join('\n');
  for (const secret of [REQUEST_SECRET, CLAIM_SECRET, ...SECRETS]) {
    assert.equal(haystack.includes(secret), false, `${secret} must not appear in any result`);
    assert.equal(logs.includes(secret), false, `${secret} must not appear in a log line`);
  }
});

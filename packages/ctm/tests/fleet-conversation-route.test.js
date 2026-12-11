'use strict';

// Covers, in one place: the conversations route spec (order, limit
// unfiltered), the `fleetRouted` end-to-end envelope against a fake local leg + one fake box, the
// peer-bearer auth rows, and the PE publisher's two accepted body shapes, status lines and
// machine chip.

const test = require('node:test');
const assert = require('node:assert/strict');

const authRules = require('../lib/auth-rules');
const { FLEET_LIST_ROUTES, fleetRouted, createFleetLastGood, FLEET_ROUTED } = require('../lib/fleet-session-lists');
const {
  CONVERSATIONS_ROUTE,
  conversationsFleetSpec,
} = require('../lib/fleet-conversation-route');
const PEPrivateContentLifetime = require('../public/js/pe-private-content-lifetime');

const CONVERSATIONS_URL = 'http://hub.test/api/conversations';

function urlFor(search = '') {
  return new URL(`${CONVERSATIONS_URL}${search}`);
}

// ---------------------------------------------------------------------------------------------
// spec: the route's own order, limit rule, and cache eligibility
// ---------------------------------------------------------------------------------------------

test('spec: registered under the expected key with the exception envelope shape', () => {
  assert.equal(FLEET_LIST_ROUTES[CONVERSATIONS_ROUTE], conversationsFleetSpec);
  assert.equal(conversationsFleetSpec.rowsKey, null);
  assert.equal(conversationsFleetSpec.fleetRowsKey, 'conversations');
  assert.equal(conversationsFleetSpec.lastGood, true);
});

test('rowId is session_id || ctm_session_id, and empty when the row carries neither', () => {
  assert.equal(conversationsFleetSpec.rowId({ session_id: 's-1' }), 's-1');
  assert.equal(conversationsFleetSpec.rowId({ ctm_session_id: 'c-1' }), 'c-1');
  assert.equal(conversationsFleetSpec.rowId({ session_id: 's-1', ctm_session_id: 'c-1' }), 's-1');
  assert.equal(conversationsFleetSpec.rowId({}), '');
});

test('select orders last_message_at desc, NaN last, then ctm_session_id || session_id asc, then the limit', () => {
  const rows = [
    { session_id: 'b', last_message_at: '2026-10-31T00:00:00.000Z' },
    { session_id: 'a', last_message_at: '2026-11-01T00:00:00.000Z' },
    { session_id: 'unparseable', last_message_at: 'not-a-timestamp' },
    { session_id: 'd', last_message_at: '2026-10-31T00:00:00.000Z' }, // ties with `b` -> id asc
    { session_id: 'empty', last_message_at: '' },
    { session_id: 'numeric', last_message_at: Date.parse('2026-10-30T00:00:00.000Z') },
  ];
  const ordered = conversationsFleetSpec.select(rows, { limit: 10 });
  assert.deepEqual(ordered.map((row) => row.session_id),
    ['a', 'b', 'd', 'numeric', 'empty', 'unparseable'],
    'desc by last_message_at; every NaN (empty or unparseable) after every parseable value');

  assert.deepEqual(conversationsFleetSpec.select(rows, { limit: 2 }).map((row) => row.session_id), ['a', 'b']);
  // Pure: the caller's array is never reordered in place.
  assert.deepEqual(rows.map((row) => row.session_id),
    ['b', 'a', 'unparseable', 'd', 'empty', 'numeric']);
});

test('limitOf: the route default (100) for a missing, unparseable or non-positive limit', () => {
  assert.equal(conversationsFleetSpec.limitOf(urlFor()), 100);
  assert.equal(conversationsFleetSpec.limitOf(urlFor('?limit=25')), 25);
  assert.equal(conversationsFleetSpec.limitOf(urlFor('?limit=0')), 100);
  assert.equal(conversationsFleetSpec.limitOf(urlFor('?limit=-3')), 100);
  assert.equal(conversationsFleetSpec.limitOf(urlFor('?limit=abc')), 100);
});

test('only a search-free list is cache-eligible', () => {
  assert.equal(conversationsFleetSpec.unfiltered(urlFor()), true);
  assert.equal(conversationsFleetSpec.unfiltered(urlFor('?limit=100')), true);
  assert.equal(conversationsFleetSpec.unfiltered(urlFor('?search=fix')), false);
});

// ---------------------------------------------------------------------------------------------
// The fleetRouted end-to-end envelope, and the untouched non-fleet body
// ---------------------------------------------------------------------------------------------

/** A capture response: `done` resolves when the handler writes its body. */
function captureResponse() {
  const chunks = [];
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const res = {
    statusCode: 0,
    headers: {},
    headersSent: false,
    writeHead(status, headers) { res.statusCode = Number(status) || 200; res.headers = headers || {}; res.headersSent = true; },
    setHeader() {},
    write(chunk) { if (chunk !== undefined && chunk !== null) chunks.push(Buffer.from(String(chunk))); return true; },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.from(String(chunk)));
      res.body = Buffer.concat(chunks).toString('utf8');
      resolveDone();
    },
  };
  return { res, done };
}

const LOCAL_ROWS = [
  { session_id: 'local-1', ctm_session_id: 'local-1', title: 'Hub row', last_message_at: '2026-11-01T00:00:00.000Z' },
];
const BOX_ROWS = [
  // A box's COPY of the hub's own session: it must never displace or duplicate the local row.
  { session_id: 'local-1', title: 'Hub row (box copy)', last_message_at: '2026-11-01T00:00:00.000Z' },
  { session_id: 'box-1', title: 'Box row', last_message_at: '2026-10-31T00:00:00.000Z' },
];

function fleetDeps(overrides = {}) {
  return {
    machineRows: () => [{ instanceId: 'box-1', displayName: 'Box One', enabled: true, health: 'reachable' }],
    localIdentity: () => ({ instanceId: 'hub-1', displayName: 'Hub' }),
    localOwnerIds: () => new Set(['hub-1']),
    env: {}, // pool flag default ON, via lib/env-flags.js
    // The cache is per-instance here, so no test can serve another test's last good rows.
    lastGood: createFleetLastGood(),
    ...overrides,
  };
}

test('scope=fleet answers { conversations, machines, partial }, merged, stamped and ordered', async () => {
  const forwarded = [];
  const local = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(LOCAL_ROWS));
  };
  const handler = fleetRouted(CONVERSATIONS_ROUTE, local, conversationsFleetSpec, fleetDeps({
    forward: async (request) => {
      forwarded.push(request);
      return { ok: true, status: 200, text: JSON.stringify(BOX_ROWS) };
    },
  }));
  assert.equal(handler[FLEET_ROUTED], CONVERSATIONS_ROUTE);

  const { res, done } = captureResponse();
  await handler({ method: 'GET', headers: {}, url: '/api/conversations?limit=100&scope=fleet' }, res,
    urlFor('?limit=100&scope=fleet'));
  await done;

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json');
  const body = JSON.parse(res.body);
  assert.deepEqual(body.conversations.map((row) => row.session_id), ['local-1', 'box-1'],
    'local row wins its id; the box copy is dropped; the box-owned row is kept');
  const boxRow = body.conversations.find((row) => row.session_id === 'box-1');
  assert.equal(boxRow.machine, 'box-1', 'a surviving box row is stamped with its source machine');
  assert.equal(boxRow.machineName, 'Box One');
  const localRow = body.conversations.find((row) => row.session_id === 'local-1');
  assert.equal(localRow.machine, undefined, 'a local row keeps whatever machine it already carried');
  assert.deepEqual(body.machines, [
    { machine_id: 'hub-1', machine_name: 'Hub', status: 'ok', count: 1 },
    { machine_id: 'box-1', machine_name: 'Box One', status: 'ok', count: 2 },
  ]);
  assert.equal(body.partial, false);
  // The leg carries no `scope`, and asks the box for its OWN rows only.
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].pathname, '/api/conversations');
  assert.equal(forwarded[0].search, '?limit=100&owner=self');
});

test('without scope the local handler\'s bare array is written byte-for-byte', async () => {
  const local = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(LOCAL_ROWS));
  };
  const handler = fleetRouted(CONVERSATIONS_ROUTE, local, conversationsFleetSpec, fleetDeps({
    forward: async () => { throw new Error('a non-fleet request must never fan out'); },
  }));

  const direct = captureResponse();
  local({ method: 'GET' }, direct.res, urlFor());
  await direct.done;

  const captured = captureResponse();
  await handler({ method: 'GET', headers: {}, url: '/api/conversations' }, captured.res, urlFor());
  await captured.done;

  assert.equal(captured.res.body, direct.res.body, 'byte-identical to today\'s non-fleet response');
  assert.deepEqual(JSON.parse(captured.res.body), LOCAL_ROWS);
});

test('a member that did not answer is named in machines[] and makes the body partial', async () => {
  const local = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(LOCAL_ROWS));
  };
  const handler = fleetRouted(CONVERSATIONS_ROUTE, local, conversationsFleetSpec, fleetDeps({
    forward: async () => ({ ok: false, code: 'machine_unreachable', error: 'timeout' }),
    deadlineMs: 20,
  }));

  const { res, done } = captureResponse();
  await handler({ method: 'GET', headers: {}, url: '/api/conversations?scope=fleet' }, res, urlFor('?scope=fleet'));
  await done;

  assert.equal(res.statusCode, 200, 'partial is still a 2xx');
  const body = JSON.parse(res.body);
  assert.deepEqual(body.conversations.map((row) => row.session_id), ['local-1']);
  const member = body.machines.find((entry) => entry.machine_id === 'box-1');
  assert.equal(member.status, 'timeout', 'a silent box is named with its own failure status');
  assert.equal(member.machine_name, 'Box One');
  assert.equal(body.partial, true);
});

// ---------------------------------------------------------------------------------------------
// The box admits the peer bearer on both conversation paths, nothing else changes
// ---------------------------------------------------------------------------------------------

const PEER_AUTH = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set([authRules.PEER_CONTROL_SCOPE]),
};
const READ_AUTH = { authenticated: true, isLoopback: false, scopes: new Set(['read']) };

test('the peer bearer is admitted on GET /api/conversations and /api/conversations/<hex id>', () => {
  for (const path of ['/api/conversations', '/api/conversations/5e5514d5-5e55-3946-fc3a-bdddd3f5568a']) {
    const rule = authRules.getHttpAuthRule('GET', path);
    assert.ok(rule, `${path}: no auth rule`);
    assert.equal(rule.peerControl, true, `${path}: the box would refuse the peer leg`);
    assert.deepEqual(authRules.authorize(PEER_AUTH, rule), { ok: true });
  }
});

test('a non-peer caller keeps exactly the decision the broad read regex gave it', () => {
  for (const path of ['/api/conversations', '/api/conversations/5e5514d5-5e55-3946-fc3a-bdddd3f5568a']) {
    const rule = authRules.getHttpAuthRule('GET', path);
    assert.equal(rule.scope, 'read');
    assert.equal(rule.mutation, false);
    assert.equal(rule.stepUp, 'never');
    assert.equal(rule.loopbackOnly, undefined);
    assert.deepEqual(authRules.authorize(READ_AUTH, rule), { ok: true });
    // A capability the row never granted before still is not granted: `read` is not implied by `sync`.
    assert.deepEqual(authRules.authorize({ authenticated: true, isLoopback: false, scopes: new Set(['sync']) }, rule),
      { ok: false, status: 403, code: 'insufficient_scope' });
  }
});

test('meta: the peer flag is NOT on a neighbouring conversations path, so the check is specific', () => {
  const importRule = authRules.getHttpAuthRule('GET', '/api/conversations/import');
  assert.ok(importRule, 'the import path still has a rule (the broad read regex)');
  assert.notEqual(importRule.peerControl, true);
  assert.equal(authRules.authorize(PEER_AUTH, importRule).ok, false);
  assert.equal(authRules.getHttpAuthRule('POST', '/api/conversations').peerControl, undefined);
});

// ---------------------------------------------------------------------------------------------
// The PE publisher accepts both body shapes, renders the status lines and the chip
// ---------------------------------------------------------------------------------------------

function makeAccess() {
  const lease = { id: 'lease-1' };
  return {
    capture: () => lease,
    verifyCurrent: async () => true,
    isCurrent: () => true,
    registerDisposer: () => true,
  };
}

function makeConversationsHarness() {
  const nodes = new Map();
  const list = { id: 'pe-conv-list', innerHTML: '' };
  nodes.set('pe-conv-list', list);
  const doc = { getElementById: (id) => nodes.get(id) || null };
  const access = makeAccess();
  const api = PEPrivateContentLifetime.create({
    window: { setTimeout, clearTimeout, AbortController },
    getAccess: () => access,
    state: {},
    document: doc,
    api: (path) => path,
    reliability: { create: () => ({}) },
    fetchFn: async () => ({}),
  });
  const escape = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return {
    list,
    publish: (data) => api.publishConversations(
      api.capturePaneActionContext('conversationsLoad', ['pe-conv-list'], null),
      data, { escape, timeAgo: () => '2m ago' },
    ),
  };
}

const CONVERSATION_ROW = {
  session_id: 'box-conv',
  title: 'Box conversation',
  project_path: '/Users/example-someone/code/app',
  user_msg_count: 3,
  assistant_msg_count: 4,
  git_branch: 'main',
  imported_at: '2026-10-31T00:00:00.000Z',
  machine: 'box-1',
  machineName: 'Box One',
};

test('a bare array (today\'s body) still renders — no chip, empty machine argument', async () => {
  const harness = makeConversationsHarness();
  const localRow = { session_id: 'local-conv', title: 'Local conversation', user_msg_count: 1, assistant_msg_count: 2 };
  assert.equal(await harness.publish([localRow]), true);
  assert.match(harness.list.innerHTML, /PE\.viewConversation\('local-conv', ''\)/);
  assert.doesNotMatch(harness.list.innerHTML, /prompt-meta">\s*<span class="machine-chip"/);
  assert.doesNotMatch(harness.list.innerHTML, /pe-fleet-status/);
});

test('the fleet envelope renders its conversations, the status lines, and the chip', async () => {
  const harness = makeConversationsHarness();
  const now = Date.now();
  globalThis.machineChipHtml = (row) => `<span class="machine-chip">◈ ${row.machineName}</span>`;
  try {
    assert.equal(await harness.publish({
      conversations: [CONVERSATION_ROW],
      machines: [
        { machine_id: 'hub-1', machine_name: 'Hub', status: 'ok', count: 1 },
        { machine_id: 'box-2', machine_name: 'Box Two', status: 'timeout', count: 0 },
        { machine_id: 'box-3', machine_name: 'Box Three', status: 'unreachable', count: 0 },
        { machine_id: 'box-4', machine_name: 'Box Four', status: 'error', count: 0 },
        { machine_id: 'box-5', machine_name: 'Box Five', status: 'stale', count: 3, as_of: now - 5 * 60 * 1000 },
      ],
      partial: true,
    }), true);
  } finally {
    delete globalThis.machineChipHtml;
  }

  const html = harness.list.innerHTML;
  assert.match(html, /Box Two didn't answer in time — its sessions are missing/);
  assert.match(html, /Box Three is unreachable — its sessions are missing/);
  assert.match(html, /Box Four returned an error — its sessions are missing/);
  assert.match(html, /Box Five: showing its list from 5m ago/);
  assert.doesNotMatch(html, /Hub:/, 'a member that answered ok gets no status line');
  assert.ok(html.indexOf('pe-fleet-status') < html.indexOf('prompt-item'),
    'the status block is rendered ABOVE the list');
  assert.match(html, /<span class="machine-chip">◈ Box One<\/span>/, 'the ◈ machine chip');
  assert.match(html, /PE\.viewConversation\('box-conv', 'box-1'\)/);
});

test('an empty fleet answer still names the boxes that did not answer', async () => {
  const harness = makeConversationsHarness();
  assert.equal(await harness.publish({
    conversations: [],
    machines: [{ machine_id: 'box-2', machine_name: 'Box Two', status: 'timeout', count: 0 }],
    partial: true,
  }), true);
  assert.match(harness.list.innerHTML, /No Conversations Imported/);
  assert.match(harness.list.innerHTML, /Box Two didn't answer in time — its sessions are missing/);
});

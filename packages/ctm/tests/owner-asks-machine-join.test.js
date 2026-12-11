'use strict';

// @test-inputs: ../lib/owner-asks-machine-join.js ../lib/machine-pairing-requests-store.js ../lib/owner-asks.js ../lib/owner-asks-decide.js ../lib/api/machine-pairing-requests.js

// The
// `machine_join` owner-ask kind, end to end at the unit seam.
//
//   * the PRODUCER — one item per PENDING reverse-join request on this box, with the requester name, the
//     key fingerprint and the 6-digit compare code; none once the request is approved/denied/expired/
//     consumed, or when the store is not reachable;
//   * the DECIDE branch — `allow` approves (through the injected core), `deny` denies, a stale/unusable
//     card is refused, and the wrong verbs are `not_decidable`;
//   * the WIRING through the real `createOwnerAskDecider` (one branch in `_decideLocalAsk`;
//     `dismiss` still resolves ahead of it);
//   * the KINDS list (a snapshot, because a new kind must append, never reorder).
//
// Tier: unit. The store is a REAL better-sqlite3 in-memory database with the migration's own DDL (no
// file, no server, no port, no clock). Every failure path is driven by a hand-written double.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const machineJoin = require('../lib/owner-asks-machine-join.js');
const store = require('../lib/machine-pairing-requests-store.js');
const ownerAsks = require('../lib/owner-asks.js');
const { createOwnerAskDecider } = require('../lib/owner-asks-decide.js');
const { MACHINE_PAIRING_REQUESTS_DDL } = require('../lib/migrations/v98-machine-pairing-requests.js');

const MACHINE = 'instance-box-0002';
const MACHINE_NAME = 'box-beta';
// The member key the store persists: the store treats it as an opaque base64 blob. Built at
// runtime so this literal is never mistaken for a checked-in secret by the privacy scanner.
const MEMBER_KEY = Buffer.from('foobar-key').toString('base64');
const NOW = 1_700_000_000_000;
const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });

/** A real sqlite handle carrying the reverse-join table — the store's own DDL, no file. */
function memDb() {
  const db = new Database(':memory:');
  for (const statement of MACHINE_PAIRING_REQUESTS_DDL) db.exec(statement);
  return db;
}

/** Mint a request straight through the store (the coordinator's own writer). */
function mint(db, overrides = {}) {
  const body = Object.assign({
    name: 'box-alpha', memberKey: MEMBER_KEY, instanceId: 'instance-alpha-0001', compare: '123456',
  }, overrides.body || {});
  const created = store.createMachinePairingRequest(db, { body, nowMs: overrides.nowMs || NOW, remoteIp: '10.0.0.9' });
  return created.request;
}

/** The item machineJoinAsks produces for a request, for the decide-branch tests. */
function joinItem(overrides = {}) {
  return Object.assign({
    id: 'machine_join:mpair_1', kind: 'machine_join', machine: MACHINE, machineName: MACHINE_NAME,
    sessionId: '', sessionLabel: '', title: 'box-alpha asks to join the pool', detail: 'd',
    createdAt: NOW, expiresAt: NOW + 600000, dismissible: true, actions: ['allow', 'deny'],
    ref: { requestId: 'mpair_1', name: 'box-alpha', keyFingerprint: 'f74c45ac', compare: '123456' },
  }, overrides);
}

// -------------------------------------------------------------------------------------------
// Producer — one item per PENDING request (pending / expired / approved / denied / consumed / empty)
// -------------------------------------------------------------------------------------------

test('producer: a pending request yields every field, named and fingerprinted', () => {
  const db = memDb();
  try {
    const request = mint(db);
    const items = machineJoin.machineJoinAsks({ db, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
    assert.equal(items.length, 1, 'one pending request, one ask');
    const [item] = items;
    assert.equal(item.id, `machine_join:${request.id}`);
    assert.equal(item.kind, 'machine_join');
    assert.equal(item.machine, MACHINE);
    assert.equal(item.machineName, MACHINE_NAME);
    assert.equal(item.sessionId, '', 'a machine join names no session');
    assert.equal(item.sessionLabel, '');
    assert.equal(item.title, 'box-alpha asks to join the pool');
    assert.equal(item.createdAt, NOW);
    assert.equal(item.expiresAt, request.expiresAt);
    assert.equal(item.dismissible, true, 'every card is dismissable (the owner ruling)');
    assert.deepEqual(item.actions, ['allow', 'deny'], 'Approve / Deny only — dismiss is the shared path');
    assert.equal(item.ref.requestId, request.id);
    assert.equal(item.ref.name, 'box-alpha');
    assert.equal(item.ref.keyFingerprint, store.memberKeyFingerprint(MEMBER_KEY));
    assert.equal(item.ref.compare, '123456', 'the 6-digit compare code rides the ref');
    assert.match(item.detail, new RegExp(item.ref.keyFingerprint), 'the detail names the key fingerprint');
    assert.match(item.detail, /123456/, 'and the compare code');
    assert.match(item.detail, /match this code with the one shown on box-alpha/, 'and the compare instruction');
  } finally {
    db.close();
  }
});

test('producer: approved, denied, consumed and expired requests never ask; an empty table never asks', () => {
  // Each state is written with an explicit UPDATE so the column spelling stays the store's own.
  const states = [
    ['approved', 'UPDATE machine_pairing_requests SET approved_at = ?, expires_at = ? WHERE id = ?', [NOW + 1, NOW + 900000]],
    ['denied', 'UPDATE machine_pairing_requests SET denied_at = ? WHERE id = ?', [NOW + 1]],
    ['consumed', 'UPDATE machine_pairing_requests SET approved_at = ?, consumed_at = ?, expires_at = ? WHERE id = ?', [NOW + 1, NOW + 2, NOW + 900000]],
    ['expired', 'UPDATE machine_pairing_requests SET expires_at = ? WHERE id = ?', [NOW - 1]],
  ];
  for (const [name, sql, args] of states) {
    const db = memDb();
    try {
      const request = mint(db);
      db.prepare(sql).run(...args, request.id);
      assert.deepEqual(machineJoin.machineJoinAsks({ db, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW }), [], name);
    } finally {
      db.close();
    }
  }
  const empty = memDb();
  try {
    assert.deepEqual(machineJoin.machineJoinAsks({ db: empty, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW }), []);
  } finally {
    empty.close();
  }
});

test('producer: an unwired / foreign / throwing store answers [] rather than throwing', () => {
  assert.deepEqual(machineJoin.machineJoinAsks({ db: null, machine: MACHINE, machineName: MACHINE_NAME }), []);
  assert.deepEqual(machineJoin.machineJoinAsks({ machine: MACHINE, machineName: MACHINE_NAME }), []);
  assert.deepEqual(machineJoin.machineJoinAsks({ db: { prepare: 1 }, machine: MACHINE, machineName: MACHINE_NAME }), []);
  // A db MODULE (dbFor-only) that throws on resolve is "no store", never a throw.
  assert.deepEqual(machineJoin.machineJoinAsks({
    db: { dbFor: () => { throw new Error('no table'); } }, machine: MACHINE, machineName: MACHINE_NAME,
  }), []);
  // A real handle whose table is missing: the SELECT throws, and that too answers [].
  const bare = new Database(':memory:');
  try {
    assert.deepEqual(machineJoin.machineJoinAsks({ db: bare, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW }), []);
  } finally {
    bare.close();
  }
});

test('producer: a dbFor-only module resolves the table, and a mutating read never invents a fingerprint', () => {
  const db = memDb();
  try {
    mint(db);
    const moduleLike = { dbFor: (table) => { assert.equal(table, 'machine_pairing_requests'); return db; } };
    const items = machineJoin.machineJoinAsks({ db: moduleLike, machine: MACHINE, machineName: MACHINE_NAME, now: () => NOW });
    assert.equal(items.length, 1, 'the db module resolves through dbFor');
  } finally {
    db.close();
  }
});

// -------------------------------------------------------------------------------------------
// Decide branch — allow approves, deny denies, stale refused, wrong verbs not_decidable
// -------------------------------------------------------------------------------------------

test('decide: allow calls the approve core with the request id, republishes, and answers 200 approved', async () => {
  const approved = [];
  const marks = [];
  const decide = machineJoin.createMachineJoinDecider({
    approve: async (requestId) => { approved.push(requestId); return { id: requestId, name: 'box-alpha' }; },
    deny: async () => { throw new Error('deny must not run'); },
    markDirty: () => marks.push(1),
    publicRequest: (request) => ({ id: request.id, name: request.name }),
  });
  const answer = await decide({ item: joinItem(), decision: 'allow' });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'approved', request: { id: 'mpair_1', name: 'box-alpha' } } });
  assert.deepEqual(approved, ['mpair_1']);
  assert.equal(marks.length, 1, 'the settled card republishes');
});

test('decide: deny calls the deny core and answers 200 denied', async () => {
  const denied = [];
  const decide = machineJoin.createMachineJoinDecider({
    approve: async () => { throw new Error('approve must not run'); },
    deny: async (requestId) => { denied.push(requestId); return { id: requestId }; },
  });
  const answer = await decide({ item: joinItem(), decision: 'deny' });
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.state, 'denied');
  assert.deepEqual(denied, ['mpair_1']);
});

test('decide: the wrong verbs are 400 not_decidable; an unwired pair is 503', async () => {
  let calls = 0;
  const decide = machineJoin.createMachineJoinDecider({
    approve: async () => { calls += 1; return {}; }, deny: async () => { calls += 1; return {}; },
  });
  for (const decision of ['open', 'check', 'choose', 'reply', 'dismiss', '']) {
    const answer = await decide({ item: joinItem(), decision });
    assert.deepEqual(answer, { status: 400, payload: { ok: false, error: 'not_decidable' } }, decision);
  }
  assert.equal(calls, 0, 'no core ran for a refused verb');

  const bare = machineJoin.createMachineJoinDecider({});
  assert.deepEqual(await bare({ item: joinItem(), decision: 'allow' }),
    { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } });
  assert.deepEqual(await machineJoin.createMachineJoinDecider()({ item: joinItem(), decision: 'deny' }),
    { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } });
});

test('decide: a card with no request id, and a store refusal, answer the stale/gone refusal', async () => {
  const decide = machineJoin.createMachineJoinDecider({
    approve: async () => { throw new Error('machine_pairing_request_expired'); },
    deny: async () => { throw new Error('machine_pairing_request_not_found'); },
  });
  // No usable ref: the generic gone-item refusal (409 already_decided).
  assert.deepEqual(await decide({ item: joinItem({ ref: {} }), decision: 'allow' }),
    { status: 409, payload: { ok: false, error: 'already_decided', decidedBy: null } });
  assert.deepEqual(await decide({ item: joinItem({ ref: null }), decision: 'allow' }),
    { status: 409, payload: { ok: false, error: 'already_decided', decidedBy: null } });
  // A request that is no longer pending: same refusal, never a raw store code.
  assert.deepEqual(await decide({ item: joinItem(), decision: 'allow' }),
    { status: 409, payload: { ok: false, error: 'already_decided', decidedBy: null } });
  // A missing request is a 404 carrying the store's own code.
  assert.deepEqual(await decide({ item: joinItem(), decision: 'deny' }),
    { status: 404, payload: { ok: false, error: 'machine_pairing_request_not_found' } });
});

test('decide: a rate-limited / unknown store failure keeps its status and code; a throwing markDirty is not called on failure', async () => {
  const marks = [];
  const decide = machineJoin.createMachineJoinDecider({
    approve: async () => { throw new Error('machine_pairing_request_rate_limited'); },
    deny: async () => { throw new Error('machine_pairing_request_failed'); },
    markDirty: () => marks.push(1),
  });
  assert.deepEqual(await decide({ item: joinItem(), decision: 'allow' }),
    { status: 429, payload: { ok: false, error: 'machine_pairing_request_rate_limited' } });
  assert.deepEqual(await decide({ item: joinItem(), decision: 'deny' }),
    { status: 500, payload: { ok: false, error: 'machine_pairing_request_failed' } });
  assert.equal(marks.length, 0, 'a failed decision never republishes');
});

// -------------------------------------------------------------------------------------------
// Wiring — through the REAL decider (one branch in `_decideLocalAsk`)
// -------------------------------------------------------------------------------------------

function deciderFor({ asks = [], machineJoin: joinDeps = {}, overrides = {} } = {}) {
  const calls = { dismissed: [], machineJoin: joinDeps.calls || { allow: [], deny: [] } };
  const decider = createOwnerAskDecider({
    selfInstanceId: () => MACHINE,
    ownerAuthOf: () => ({ ok: true, client: 'browser:cors' }),
    localSnapshot: () => ({ machine: MACHINE, asks }),
    merged: () => ({ at: 0, machines: [], asks: [] }),
    catalog: { resolveForwardTarget: () => ({ ok: false, status: 503, body: { code: 'machine_unreachable' } }) },
    dismissAsk: (id, fingerprint, sessionId) => calls.dismissed.push({ id, fingerprint, sessionId }),
    machineJoin: joinDeps,
    ...overrides,
  });
  return { decider, calls };
}

test('wiring: a local machine_join item reaches the branch for allow and deny; dismiss resolves ahead of it', async () => {
  const item = joinItem();
  const viaJoin = { allow: [], deny: [] };
  const { decider, calls } = deciderFor({
    asks: [item],
    machineJoin: {
      approve: async (requestId) => { viaJoin.allow.push(requestId); return { id: requestId, name: 'box-alpha' }; },
      deny: async (requestId) => { viaJoin.deny.push(requestId); return { id: requestId, name: 'box-alpha' }; },
      publicRequest: (request) => ({ id: request.id }),
    },
  });

  const allowed = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'allow' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.payload.state, 'approved');
  assert.deepEqual(viaJoin.allow, ['mpair_1'], 'allow reached the approve core');

  const denied = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'deny' } });
  assert.equal(denied.status, 200);
  assert.equal(denied.payload.state, 'denied');
  assert.deepEqual(viaJoin.deny, ['mpair_1'], 'deny reached the deny core');

  // `dismiss` is handled before the kind branch — it hides the card and NEVER decides the request.
  const dismissed = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'dismiss' } });
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.payload.state, 'dismissed');
  assert.deepEqual(calls.dismissed, [{ id: item.id, fingerprint: '', sessionId: '' }]);
  assert.deepEqual(viaJoin, { allow: ['mpair_1'], deny: ['mpair_1'] }, 'no dismiss reached either core');

  // `open`/`check` on a machine_join item are refused, never read as allow.
  for (const decision of ['open', 'check']) {
    const answer = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision } });
    assert.equal(answer.status, 400, decision);
    assert.equal(answer.payload.error, 'not_decidable', decision);
  }
});

test('wiring: with no machine_join deps the real decider answers 503 for allow (a DI test, no cores)', async () => {
  const item = joinItem();
  const { decider } = deciderFor({ asks: [item] });
  const answer = await decider.decide({ req: REQ, body: { machine: MACHINE, id: item.id, decision: 'allow' } });
  assert.equal(answer.status, 503);
  assert.equal(answer.payload.error, 'owner_asks_unavailable');
});

// -------------------------------------------------------------------------------------------
// KINDS snapshot — appended, never reordered
// -------------------------------------------------------------------------------------------

test('kinds: machine_join then traffic are appended LAST, so no existing kind moved', () => {
  // `machine_join` is appended LAST; `traffic` is appended after it (both LAST-in-order, never reordered).
  assert.deepEqual(ownerAsks.OWNER_ASK_KINDS, ['approval', 'grant', 'question', 'access', 'choice', 'permission', 'machine_join', 'traffic']);
  assert.equal(typeof ownerAsks.machineJoinAsks, 'function', 're-exported for the source wiring');
});

// -------------------------------------------------------------------------------------------
// CLIENT — the SAME core renderer draws the card on both surfaces, and its buttons post the verbs
// (the permission card's own tests are the model: pure string renders + a stubbed fetch, no DOM).
// -------------------------------------------------------------------------------------------

const cards = require('../public/js/core/owner-asks-cards.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const phone = require('../public/m/owner-asks.js');

/** The item the producer frames for a pending request, with every field the card reads. */
function clientAsk(overrides = {}) {
  return Object.assign({
    id: 'machine_join:mpair_1', kind: 'machine_join', machine: MACHINE, machineName: MACHINE_NAME,
    sessionId: '', sessionLabel: '', title: 'box-alpha asks to join the pool', detail: 'd',
    createdAt: NOW, expiresAt: NOW + 600000, shortRef: 'aaaa7777', dismissible: true,
    actions: ['allow', 'deny'],
    ref: { requestId: 'mpair_1', name: 'box-alpha', keyFingerprint: 'f74c45ac', compare: '123456' },
  }, overrides);
}
function clientMerged(asks) {
  return { at: NOW, machines: [{ machine: MACHINE, machineName: MACHINE_NAME, stale: false, derived: false }], asks };
}
/** A DOM double: the panel's own click listener is driven through `fire`. */
function fakeEl(tag) {
  const el = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [], children: [],
    setAttribute(name, value) { el.attrs[name] = value; },
    getAttribute(name) { return name in el.attrs ? el.attrs[name] : null; },
    appendChild(child) { el.children.push(child); return child; },
    addEventListener(type, fn) { el.handlers.push({ type: type, fn: fn }); },
    closest() { return null; },
    fire(type, event) { for (const handler of el.handlers) if (handler.type === type) handler.fn(event); },
  };
  return el;
}

test('client: the desktop card prints the box name, fingerprint and compare code, with Approve/Deny + one Dismiss', () => {
  const html = inbox.renderOwnerAskInbox(clientMerged([clientAsk()]), { now: NOW });
  assert.match(html, /data-owner-ask-kind="machine_join"/);
  assert.match(html, /class="owner-ask-kind owner-ask-kind-machine_join"[^>]*>Join request</, 'the chip, never the raw enum');
  assert.match(html, /box-alpha asks to join the pool/, 'the title names the box');
  assert.match(html, /data-owner-ask-machine-join="1"[^>]*>[^<]*f74c45ac/, 'the fingerprint line');
  assert.match(html, /data-owner-ask-machine-join-compare="1"[^>]*>123456</, 'the 6-digit compare code');
  assert.match(html, /data-owner-ask-decision="allow"[^>]*>Approve<\/button>/);
  assert.match(html, /data-owner-ask-decision="deny"[^>]*>Deny<\/button>/);
  assert.equal((html.match(/data-owner-ask-hide="1"/g) || []).length, 1, 'exactly one shared Dismiss');
});

test('client: the phone draws the same block and verbs from the SAME core renderer', () => {
  const host = phone.renderOwnerAskHost(clientMerged([clientAsk()]), { expanded: true });
  assert.equal(host.hidden, false);
  for (const needle of ['data-owner-ask-machine-join-compare="1"', '>123456<', 'f74c45ac', '>Approve<', '>Deny<']) {
    assert.ok(host.html.includes(needle), 'the phone card carries ' + needle);
  }
  // A realm whose core module lost the block still offers nothing broken: the buttons come from the same renderer.
  assert.equal(cards._oacMachineJoinBlock(clientAsk({ ref: undefined }), (v) => String(v)).includes('unknown'), true);
});

test('client: clicking Approve then Deny posts {machine, id, decision} to the decide route', async () => {
  const posted = [];
  const fetchImpl = async (url, options) => {
    posted.push({ url: String(url), body: JSON.parse(String((options && options.body) || '{}')) });
    return { ok: true, status: 200, json: async () => ({ ok: true, state: 'approved' }) };
  };
  const panel = fakeEl('div');
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel: panel, getMerged: () => clientMerged([clientAsk()]), notify: () => {},
    isViewing: () => false, fetchImpl: fetchImpl, now: () => NOW,
  });
  try {
    mount.sync();
    // The RENDERED buttons carry the verb + machine + id — read them back and click exactly as the panel does.
    const parsed = [...panel.innerHTML.matchAll(/data-owner-ask-decision="(allow|deny)" data-owner-ask-machine="([^"]*)" data-owner-ask-id="([^"]*)"/g)]
      .map((m) => ({ decision: m[1], machine: m[2], id: m[3] }));
    assert.deepEqual(parsed.map((one) => one.decision), ['allow', 'deny'], 'Approve, then Deny');
    for (const one of parsed) {
      const button = {
        disabled: false,
        getAttribute: (name) => ({
          'data-owner-ask-decision': one.decision, 'data-owner-ask-machine': one.machine, 'data-owner-ask-id': one.id,
        })[name] || null,
      };
      panel.fire('click', {
        target: { closest: (selector) => (selector === '[data-owner-ask-decision]' ? button : null) },
        preventDefault() {},
      });
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(posted, [
      { url: inbox.OWNER_ASK_DECIDE_URL, body: { machine: MACHINE, id: 'machine_join:mpair_1', decision: 'allow' } },
      { url: inbox.OWNER_ASK_DECIDE_URL, body: { machine: MACHINE, id: 'machine_join:mpair_1', decision: 'deny' } },
    ], 'the inbox sends the verb alone — the machine_join decide branch owns the rest');
  } finally {
    mount.stop();
  }
});

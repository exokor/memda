'use strict';

// The PUSH pin.
//
// The brief says the owner-ask PUSH path is ALREADY ordered by presence and never deferred: an ask
// rides `notifyOwnerAsk` -> `dispatch()` with category `approval` and severity `high`, so the
// `ownerRouteTargets` reorders its subscriptions and `pushDecision` always answers `sendNow`. This
// file pins that and does NOT rebuild it — the card fan-out ordering lives beside the
// outbox seam in tests/owner-asks-outbox.test.js, and the status read in
// tests-integration/owner-asks-status.test.js.
//
// "First, never only": an ACTIVE web surface on the owner's machine changes the ORDER of the
// sends, never their number. Every subscription is reached, now, for every owner-ask kind and both
// reasons — a presence view can never park or hide an owner question.
//
// Pure unit on a fake db / fake web-push / injected clock and presence seam: no port, no brain, no
// wall clock. Ids are invented (laptop-a, box-c3, push.example.test).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createMobileNotificationDispatcher,
  _resetDeferredForTest,
} = require('../lib/mobile-notification-dispatcher');

// --- fakes (the same shape tests/owner-asks-hub.test.js and tests/connection-alerts.test.js use) ---

/** A subscription row + the `settings_*` columns the push store's JOIN projects into `settings`. */
function deviceRow(id, deviceId, endpoint) {
  return {
    id,
    device_token_id: deviceId,
    device_label: `Phone ${deviceId}`,
    device_scopes: '["respond"]',
    endpoint,
    p256dh: `p256dh-${id}`,
    auth: `auth-${id}`,
    settings_enabled: 1,
    settings_include_preview: 1,
    settings_updated_at: 1234,
    settings_quiet_suppresses_high: 0,
  };
}

/** Stateful only where the dispatcher's contract depends on it: `INSERT OR IGNORE` into the dedupe
 *  table reports 0 changes for an id already claimed (one ask = one notification). */
function fakeDb(subscriptionRows) {
  const claimed = new Set();
  return {
    exec() {},
    prepare(sql) {
      const statement = String(sql);
      if (statement.includes('FROM ctm_push_subs')) {
        return { all: () => subscriptionRows, get: () => subscriptionRows[0], run: () => ({ changes: 1 }) };
      }
      if (statement.includes('INSERT OR IGNORE INTO ctm_push_dedupe')) {
        return {
          run: (id) => {
            const fresh = !claimed.has(String(id));
            claimed.add(String(id));
            return { changes: fresh ? 1 : 0 };
          },
        };
      }
      return { all: () => [], get: () => undefined, run: () => ({ changes: 1 }) };
    },
  };
}

function fakeWebPush(sent) {
  return {
    generateVAPIDKeys: () => ({ publicKey: 'public-vapid', privateKey: 'private-vapid' }),
    setVapidDetails: () => {},
    sendNotification: async (subscription, payload, options) => {
      sent.push({ subscription, payload: JSON.parse(payload), options });
    },
  };
}

/** The presence view with the owner ACTIVE on a web surface (the shape lib/owner-presence.js#view()
 *  emits): the reorder this file pins is exactly "this machine first, nothing dropped". */
function activeWebView(machine = 'laptop-a') {
  return {
    at: 1_700_000_000_000,
    self: { instanceId: machine, displayName: machine },
    active: {
      machine: { instanceId: machine, displayName: machine },
      surface: { surfaceId: 'surface-1', kind: 'web', door: 'loopback' },
      state: 'active',
      inputAgeMs: 1000,
      confidence: 'local',
    },
    surfaces: [],
  };
}

const NOW = 1_700_000_000_000;

test('push pin: every owner-ask kind/reason reaches EVERY subscription and sends now (never deferred)', async () => {
  const sent = [];
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-asks-route-'));
  try {
    const subs = [
      deviceRow('sub-1', 'dev-1', 'https://push.example.test/1'),
      deviceRow('sub-2', 'dev-2', 'https://push.example.test/2'),
    ];
    const dispatcher = createMobileNotificationDispatcher({
      db: fakeDb(subs),
      configDir,
      webPush: fakeWebPush(sent),
      now: () => NOW,
      presenceView: () => activeWebView('laptop-a'),
      logger: { warn() {} },
    });
    for (const kind of ['access', 'grant', 'question', 'choice', 'approval']) {
      for (const reason of ['new', 'unseen']) {
        const before = sent.length;
        const result = await dispatcher.notifyOwnerAsk({
          kind, reason, askId: `${kind}-${reason}-1`, title: 'Ship it', machineName: 'box-c3', createdAt: NOW,
        });
        assert.equal(result.deferred, undefined, `${kind}/${reason}: an owner ask is NEVER deferred`);
        assert.equal(result.sent, subs.length, `${kind}/${reason}: every subscription was reached`);
        assert.equal(result.skipped, 0, `${kind}/${reason}: no subscription was skipped (an active web surface does not hide one)`);
        assert.equal(sent.length - before, subs.length, `${kind}/${reason}: one web-push per subscription actually went out`);
        assert.equal(sent[sent.length - 1].payload.severity, 'high', `${kind}/${reason}: the push is high severity`);
      }
    }
  } finally {
    _resetDeferredForTest();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// =============================================================================================
// The relay status defect — `GET /api/owner-asks/status`
//
// Two defects, one read:
//
//   (a) An open EXEC card ABSORBS the open READ row of the same machine × caller session, so
//       the read row's ask id is emitted by nobody. Every refusal names the ask it is about — `"<title>"
//       (#<ref>)` — so a refusal naming the absorbed read row's ref sent the agent to a
//       `ask_not_found` for a card the owner could see. Both refs must answer 200, on the machine the
//       refusal tells the agent to query.
//
//   (b) `?machine=` is what the refusal and the owner's UI NAME a machine with (a display label),
//       while the forward leg dials an INSTANCE ID. Before this, only the local instance id was
//       recognised, so `machine=<display name>` fell straight through to the peer leg and answered
//       `machine_unreachable` (503) for a machine that was reachable all along.
// =============================================================================================

const ownerAskApi = require('../lib/api/owner-asks');
const ownerAskLib = require('../lib/owner-asks');
const { createOwnerAskLedger } = require('../lib/owner-ask-ledger');
const { ownerAskShortRef } = require('../lib/owner-ask-ref');
const { createRelayOp } = require('../lib/hub-bridge-relay-ops');

const SELF_ID = 'ctm-self-3456';
const SELF_NAME = 'hub-one';
const BOX_ID = 'ctm-box-b-3456';
const BOX_NAME = 'box-b';
const ROWS = [{ instanceId: BOX_ID, displayName: BOX_NAME, enabled: true }];

/** A status URL with the given query params. */
function askStatusUrl(params = {}) {
  const url = new URL('http://localhost/api/owner-asks/status');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url;
}

/** Wire lib/api/owner-asks.js for a status read; the response seam is captured, nothing is written. */
function configureAskStatus(deps = {}) {
  const sent = [];
  ownerAskApi.configure({
    selfInstanceId: () => SELF_ID,
    selfDisplayName: () => SELF_NAME,
    sendJsonResponse: (res, statusCode, payload) => {
      res.statusCode = statusCode;
      res.payload = payload;
      sent.push({ statusCode, payload });
    },
    ...deps,
  });
  return sent;
}

/** A ledger with no file at all: every sink is injected, so a read is driven with no disk. */
function localLedger() {
  return createOwnerAskLedger({
    dataDir: '',
    appendLine: () => {},
    readLines: () => [],
    now: () => 1000,
    selfInstanceId: () => SELF_ID,
    log: () => {},
  });
}

test('BOTH refs of a merged exec+read ask answer 200 — the absorbed read ref reports the card', async () => {
  const ledger = localLedger();
  await ledger.ready;
  const readRow = { id: 'p-read', machineId: BOX_ID, callerSessionId: 'cs-9', tier: 'read', op: 'mcp.list', summary: 'read', at: 1 };
  const execRow = { id: 'p-exec', machineId: BOX_ID, callerSessionId: 'cs-9', tier: 'exec', op: 'exec', summary: 'git status', at: 2 };
  let pending = [readRow];
  // The REAL collector: the boot wiring's `access` source is `accessAsks` over the pending store.
  const outbox = ownerAskLib.createOwnerAskOutbox({
    selfInstanceId: () => SELF_ID,
    selfName: () => SELF_NAME,
    sources: {
      access: () => ownerAskLib.accessAsks({
        machine: SELF_ID,
        machineName: SELF_NAME,
        listPending: () => pending,
      }),
    },
    controlSockets: () => [],
    send: () => {},
    randomUUID: () => 'boot-1',
    ledger,
    log: () => {},
  });
  try {
    outbox.snapshot(); // the read ask alone
    pending = [readRow, execRow]; // the exec ask arrives and absorbs the read half
    const frame = outbox.snapshot();
    assert.equal(frame.asks.length, 1, 'one card');
    assert.equal(frame.asks[0].ref.readPendingId, 'p-read', 'the card names the row it absorbed');

    const sent = configureAskStatus({ ledger });
    for (const id of ['access:p-exec', 'access:p-read']) {
      const res = {};
      // eslint-disable-next-line no-await-in-loop
      await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, askStatusUrl({ ref: ownerAskShortRef(id) }));
      assert.equal(res.statusCode, 200, `${id}: the ref a refusal names resolves`);
      assert.equal(res.payload.ok, true);
      assert.equal(res.payload.ask.id, 'access:p-exec', `${id}: it reports the MERGED card`);
      assert.equal(res.payload.ask.state, 'pending', `${id}: and its state`);
    }
  } finally {
    outbox.stop();
  }
});

test('`?machine=<display name>` forwards to that member\'s INSTANCE ID, and 200 comes back', async () => {
  const ledger = localLedger();
  await ledger.ready;
  const forwards = [];
  const sent = configureAskStatus({
    ledger,
    machineRows: () => ROWS,
    decider: {
      forwardGet: async (request) => {
        forwards.push(request);
        return { status: 200, payload: { ok: true, ask: { id: 'access:p-remote' } } };
      },
    },
  });

  const res = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, askStatusUrl({ ref: 'abcd1234', machine: BOX_NAME }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ask.id, 'access:p-remote', 'the member\'s own answer is relayed verbatim');
  assert.equal(forwards.length, 1, 'the read was forwarded, not answered locally');
  assert.equal(forwards[0].machine, BOX_ID, 'the forward dials the INSTANCE ID the label resolved to');
  assert.equal(forwards[0].pathname, '/api/owner-asks/status');
  assert.ok(forwards[0].search.includes('ref=abcd1234'));
  assert.equal(sent.length, 1);
});

test('this machine\'s own display name (or id) answers LOCALLY, never a forward', async () => {
  const ledger = localLedger();
  await ledger.ready;
  ledger.observe([{
    id: 'access:p-local',
    kind: 'access',
    machine: SELF_ID,
    sessionId: '',
    title: 'a session wants to run commands on hub-one',
    createdAt: 1,
  }]);
  const forwards = [];
  configureAskStatus({
    ledger,
    machineRows: () => ROWS,
    // The peer roster answers NOTHING for this machine — which is why the status body falls back to the
    // machine's own published name rather than naming the holder ''.
    machineNameFor: (machineId) => (String(machineId) === BOX_ID ? BOX_NAME : ''),
    decider: { forwardGet: async (request) => { forwards.push(request); return { status: 503, payload: { error: 'machine_unreachable' } }; } },
  });

  for (const machine of [SELF_ID, SELF_NAME]) {
    const res = {};
    // eslint-disable-next-line no-await-in-loop
    await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, askStatusUrl({ ref: ownerAskShortRef('access:p-local'), machine }));
    assert.equal(res.statusCode, 200, `machine=${machine}: answered locally`);
    assert.equal(res.payload.ask.id, 'access:p-local');
    assert.equal(res.payload.ask.machineName, SELF_NAME, `machine=${machine}: the holder is named, never ''`);
  }
  assert.deepEqual(forwards, [], 'nothing was dialled for this machine');
});

test('a name that matches nothing is machine_unknown (404), and one that matches several is machine_ambiguous (409)', async () => {
  const ledger = localLedger();
  await ledger.ready;
  const forwards = [];
  configureAskStatus({
    ledger,
    machineRows: () => [
      { instanceId: 'ctm-a', displayName: 'Box B (ctm-a)', baseDisplayName: 'Box B', enabled: true },
      { instanceId: 'ctm-b', displayName: 'Box B (ctm-b)', baseDisplayName: 'Box B', enabled: true },
      { instanceId: BOX_ID, displayName: BOX_NAME, enabled: true },
    ],
    decider: { forwardGet: async (request) => { forwards.push(request); return { status: 200, payload: { ok: true } }; } },
  });

  const unknown = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, unknown, askStatusUrl({ ref: 'abcd1234', machine: 'No Such Box' }));
  assert.equal(unknown.statusCode, 404, 'no member matches: NOT a phantom machine_unreachable');
  assert.equal(unknown.payload.error, 'machine_unknown');
  assert.ok(unknown.payload.message.includes('Box B'), 'the miss names the members');

  const ambiguous = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, ambiguous, askStatusUrl({ ref: 'abcd1234', machine: 'Box B' }));
  assert.equal(ambiguous.statusCode, 409);
  assert.equal(ambiguous.payload.error, 'machine_ambiguous');
  assert.equal(ambiguous.payload.machine, 'Box B', 'the answer echoes what was asked for');

  // An exact instance id still wins outright (the first rule), and it is resolved, not re-dialled.
  const byId = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, byId, askStatusUrl({ ref: 'abcd1234', machine: BOX_ID }));
  assert.equal(byId.statusCode, 200);
  assert.equal(forwards.length, 1, 'exactly one forward: the by-id read');
  assert.equal(forwards[0].machine, BOX_ID);

  // A boot with NO roster wired keeps the old behaviour: the name is forwarded verbatim.
  configureAskStatus({
    ledger,
    decider: { forwardGet: async () => ({ status: 503, payload: { ok: false, error: 'machine_unreachable' } }) },
  });
  const legacy = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, legacy, askStatusUrl({ ref: 'abcd1234', machine: 'some-name' }));
  assert.equal(legacy.statusCode, 503, 'no roster: the forward-as-given path, byte for byte');
  assert.equal(legacy.payload.machine, 'some-name');
});

test('the ref AND the machine a relay refusal NAMES resolve on the machine that holds it', async () => {
  // The incident, end to end and in one read: a session runs `hub_exec` against another box, the relay
  // op refuses with `hub_grant_required`, and the sentence hands the agent `"<title>" (#<ref>)` plus
  // `memda_owner_ask_status {"ref":…,"machine":"<display name>"}`. Following that sentence VERBATIM —
  // the ref it names, on the machine it names — must answer 200 with the card the owner is looking at.
  // Every single leg of this was wrong before: the title named the requester's own box, the ref
  // of an absorbed row answered `ask_not_found`, and the display name answered `machine_unreachable`.
  // This machine (hub-one) BROKERS box-b's call to box-c, so the pair ask is raised and held HERE. (A
  // self-brokered relay raises none: it forwards to the target's own gate — relay-self-broker-grant.test.js.)
  const C_ID = 'ctm-box-c-3456';
  const C_NAME = 'box-c';
  const rows = [...ROWS, { instanceId: C_ID, displayName: C_NAME, enabled: true }];
  const ledger = localLedger();
  await ledger.ready;
  const pairKey = `${BOX_ID}->${C_ID}`;
  const row = {
    id: 'p-relay-9',
    machineId: pairKey,
    machineName: `${BOX_NAME} → ${C_NAME}`,
    callerSessionId: 'cs-1',
    tier: 'exec',
    op: 'relay.exec',
    summary: 'relay.exec uname -a',
    at: 3,
  };
  const outbox = ownerAskLib.createOwnerAskOutbox({
    selfInstanceId: () => SELF_ID,
    selfName: () => SELF_NAME,
    sources: {
      access: () => ownerAskLib.accessAsks({
        machine: SELF_ID,
        machineName: SELF_NAME,
        machineNameFor: (machineId) => ((rows.find((r) => r.instanceId === String(machineId)) || {}).displayName || ''),
        listPending: () => [row],
      }),
    },
    controlSockets: () => [],
    send: () => {},
    randomUUID: () => 'boot-1',
    ledger,
    log: () => {},
  });
  try {
    outbox.snapshot(); // the pair-keyed row reaches the ledger, exactly as the running boot's round does
    const op = createRelayOp('exec', 'exec', {
      machineRows: () => rows,
      selfInstanceId: () => SELF_ID,
      selfDisplayName: () => SELF_NAME,
      now: () => 1_700_000_000_000,
      forward: async () => { throw new Error('the refusal must never forward'); },
      runLocalOp: async () => { throw new Error('the refusal must never run locally'); },
      access: { decideRelay: () => ({ allow: false, code: 'hub_grant_required', pendingId: 'p-relay-9', tier: 'exec' }) },
    });
    let message = '';
    await assert.rejects(
      () => op.run({ target: C_NAME, args: { command: 'uname -a' } }, { machineInstanceId: BOX_ID, callerSessionId: 'cs-1' }),
      (error) => { message = error.message; return error.code === 'hub_grant_required'; },
    );
    assert.equal(
      (message.match(/"([^"]+)" \(#[0-9a-f]{8}\)/) || [])[1],
      `${BOX_NAME} wants to run commands on ${C_NAME}`,
      `the refusal quotes the card the owner reads: ${message}`,
    );
    const named = JSON.parse((message.match(/memda_owner_ask_status (\{[^}]*\})/) || [])[1]);
    assert.ok(named && named.ref && named.machine, `the sentence names both: ${message}`);

    // Follow the sentence exactly as written: that ref, on that machine.
    configureAskStatus({ ledger, machineRows: () => rows });
    const res = {};
    await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, askStatusUrl({ ref: named.ref, machine: named.machine }));
    assert.equal(res.statusCode, 200, `ask_not_found (or machine_unreachable) here is the incident: ${JSON.stringify(res.payload)}`);
    assert.equal(res.payload.ask.id, 'access:p-relay-9');
    assert.equal(res.payload.ask.state, 'pending');
    assert.equal(res.payload.ask.machineName, SELF_NAME, 'the holder names itself, never the raw instance id');
  } finally {
    outbox.stop();
  }
});

test.after(() => {
  ownerAskApi._resetForTests();
});

// =============================================================================================
// A status
// read IS the proof of life. The holder's own `GET /api/owner-asks/status` local branch names the ask
// it just resolved, so the access store re-stamps that row's idle clock: an agent (or the owner's UI)
// that keeps checking keeps the card open, and one that stops checking lets it close 30 min later.
// Only an `access:` ask has an idle clock, so nothing else is stamped.
// =============================================================================================

test('a LOCAL status read records activity on the access store, for an `access:` ask only', async () => {
  const ledger = localLedger();
  await ledger.ready;
  ledger.observe([
    { id: 'access:p-local', kind: 'access', machine: SELF_ID, sessionId: '', title: 'wants exec', createdAt: 1 },
    { id: 'grant:g-1', kind: 'grant', machine: SELF_ID, sessionId: '', title: 'wants a push', createdAt: 2 },
  ]);
  const seen = [];
  configureAskStatus({
    ledger,
    accessStore: { noteActivity: (id, at) => { seen.push([id, at]); return true; } },
  });

  const res = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, askStatusUrl({ ref: ownerAskShortRef('access:p-local') }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(seen.map(([id]) => id), ['p-local'], 'the access: prefix is stripped before the store sees the id');
  assert.equal(typeof seen[0][1], 'number', 'the read stamps its own instant');

  // A non-access ask resolves locally too, but has no idle clock: the store is never asked about it.
  const grantRes = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, grantRes, askStatusUrl({ ref: ownerAskShortRef('grant:g-1') }));
  assert.equal(grantRes.statusCode, 200);
  assert.equal(grantRes.payload.ask.id, 'grant:g-1');
  assert.deepEqual(seen.map(([id]) => id), ['p-local'], 'a non-access ask records no activity');
});

test('a status read with NO access store wired, or one that throws, still answers 200', async () => {
  const ledger = localLedger();
  await ledger.ready;
  ledger.observe([{ id: 'access:p-local', kind: 'access', machine: SELF_ID, sessionId: '', title: 'wants exec', createdAt: 1 }]);

  // No store at all (an unwired boot): the read is unchanged.
  configureAskStatus({ ledger });
  const bare = {};
  await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, bare, askStatusUrl({ ref: ownerAskShortRef('access:p-local') }));
  assert.equal(bare.statusCode, 200);
  assert.equal(bare.payload.ask.id, 'access:p-local');

  // A throwing store loses only the reprieve (REPORTed), never the answer.
  const warned = [];
  const realWarn = console.warn;
  console.warn = (message) => warned.push(String(message));
  try {
    configureAskStatus({ ledger, accessStore: { noteActivity: () => { throw new Error('stamp-down'); } } });
    const res = {};
    await ownerAskApi.handleOwnerAskStatus({ method: 'GET', headers: {} }, res, askStatusUrl({ ref: ownerAskShortRef('access:p-local') }));
    assert.equal(res.statusCode, 200, 'the status answer is unaffected by a failed stamp');
    assert.equal(res.payload.ask.id, 'access:p-local');
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warned.length, 1, 'the failure is REPORTed once');
  assert.match(warned[0], /status activity stamp failed for access:p-local/);
});

'use strict';

// The HUB-side
// session ops.
//
//   A bare uuid AND `review=<uuid>` both resolve; 'nonsense' -> session_ref_invalid;
//          an unknown id -> session_not_found (naming the machines that were asked).
//   max_messages 500 is clamped to 200 (default 40); `query` filters case-insensitively.
//   session.context answers a hub-owned session locally (location.source 'local') and
//          forwards to the directory's owner when the session lives on another box.
//   session.read for an id owned by another box SUCCEEDS through the resolver — the old
//          `session_on_other_machine` refusal is gone.
//   The box gets role/time/text only, newest last, and a `truncated` flag.
//
// The reader and every transport are INJECTED: nothing here touches a DB, a socket or the
// main loop.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hubBridge = require('../lib/hub-bridge');
const catalog = require('../lib/remote-machine-catalog');
const {
  clampMaxMessages,
  compileNameGlob,
  createExecOp,
  createFsListOp,
  createFsReadOp,
  createSessionContextOp,
  createSessionReadOp,
  createSessionSearchOp,
  createSessionOwnerOp,
  parseSessionRef,
  projectMessages,
  registerHostOps,
  registerSessionOps,
  resolveSessionRef,
} = require('../lib/hub-bridge-ops');

const { findListedSessionsByIdPrefix } = catalog;

const LOCAL_ID = '11111111-2222-3333-4444-555555555555';
const MIRROR_ID = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const UNKNOWN_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

// The two machines of the topology these tests describe: the hub (this process) and one box.
const HUB_MACHINE = { instanceId: 'hub-instance-1', displayName: 'Hub Box' };
const BOX_A = 'box-instance-a';
const BOX_B = 'box-instance-b';

/**
 * The deps every session op takes: the injected reader, NO registry and NO transport (a unit test
 * never opens a socket or a DB), and a fixed hub identity so `location` is deterministic.
 */
function sessionDeps(overrides = {}) {
  return {
    readSessionContext: async (args) => contextFor(args.session_id, THREE_MESSAGES),
    // The hub's own search leg. Injected (never the lazy off-thread read pool) so a unit test
    // never opens a DB or touches the main loop.
    searchSessions: async ({ query }) => ({
      ok: true,
      source: 'ctm-db',
      results: [{
        session_id: 'hub-local', content_hash: 'hub-hash', message_index: 0, snippet: `hub knows ${query}`,
      }],
    }),
    getMirrorSessionMachine: () => null,
    machineRows: () => [],
    localIdentity: () => HUB_MACHINE,
    ...overrides,
  };
}

/** What a member's HTTP answer looks like to the locator's forward leg. */
function forwardOk(body) {
  return { ok: true, status: 200, text: JSON.stringify(body) };
}

/** The shape packages/agent/memory/ctm-session-context.js `getCtmSessionContext({format:'messages'})` returns. */
function contextFor(id, messages) {
  return {
    ok: true,
    source: 'ctm-db',
    session_id: id,
    sessions: [{
      session_id: id,
      ctm_session_id: id,
      title: 'Parser bug repair',
      provider: 'codex',
      cwd: '/repo',
    }],
    messages: messages.map((message, index) => ({
      role: message.role,
      timestamp: message.at,
      content: message.text,
      message_index: index,
      content_hash: `hash-${index}`,
      metadata: { model: 'gpt' },
    })),
    count: messages.length,
  };
}

const THREE_MESSAGES = [
  { role: 'user', at: '2026-04-30T11:00:00.000Z', text: 'Fix the parser regression.' },
  { role: 'assistant', at: '2026-04-30T11:01:00.000Z', text: 'The Parser bug came from stale rows.' },
  { role: 'user', at: '2026-04-30T11:02:00.000Z', text: 'Add a regression test.' },
];

/** A reader spy that records every args object it is called with. */
function readerSpy(handler) {
  const calls = [];
  const readSessionContext = async (args) => {
    calls.push(args);
    return handler(args);
  };
  readSessionContext.calls = calls;
  return readSessionContext;
}

test('a bare uuid and review=<uuid> both resolve to the same hub session', async () => {
  const readSessionContext = readerSpy((args) => contextFor(args.session_id, THREE_MESSAGES));
  const op = createSessionReadOp(sessionDeps({ readSessionContext }));

  const bare = await op.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A });
  assert.equal(bare.session.id, LOCAL_ID);
  assert.equal(bare.session.machine, 'Hub Box', 'the machine that answered is named');
  assert.equal(bare.session.agent, 'codex');
  assert.equal(bare.session.cwd, '/repo');
  assert.equal(bare.session.title, 'Parser bug repair');

  const reviewed = await op.run({ ref: `review=${LOCAL_ID}` }, { machineInstanceId: BOX_A });
  assert.equal(reviewed.session.id, LOCAL_ID);
  assert.deepEqual(readSessionContext.calls.map((c) => c.session_id), [LOCAL_ID, LOCAL_ID]);

  const url = await op.run({ ref: `http://localhost:3456/index.html#session=${LOCAL_ID}` }, { machineInstanceId: BOX_A });
  assert.equal(url.session.id, LOCAL_ID, 'a hub URL link resolves too');

  // The resolver's read params: 512 KiB ceiling (half the bridge's own 1 MiB result cap) and the
  // envelope projection the locator forwards verbatim.
  assert.equal(readSessionContext.calls[0].byte_limit, 512 * 1024);
  assert.equal(readSessionContext.calls[0].format, 'messages');
  assert.equal(readSessionContext.calls[0].projection, 'envelope');
});

test('an unparseable ref is session_ref_invalid, and nothing is read', async () => {
  const readSessionContext = readerSpy((args) => contextFor(args.session_id, []));
  const op = createSessionReadOp(sessionDeps({ readSessionContext }));

  await assert.rejects(() => op.run({ ref: 'nonsense' }), (error) => error.code === 'session_ref_invalid');
  await assert.rejects(() => op.run({}), (error) => error.code === 'session_ref_invalid');
  assert.deepEqual(readSessionContext.calls, [], 'an invalid ref never reaches the reader');
});

test('session.read for an id owned by ANOTHER box succeeds through the resolver (was session_on_other_machine)', async () => {
  const readSessionContext = readerSpy(() => ({ ok: true, source: 'ctm-db', sessions: [], messages: [] }));
  const forwarded = [];
  const op = createSessionReadOp(sessionDeps({
    readSessionContext,
    getMirrorSessionMachine: (id) => (id === MIRROR_ID
      ? { machineInstanceId: BOX_B, machineName: 'Box A' }
      : null),
    forward: async (request) => {
      forwarded.push(request);
      return forwardOk(contextFor(MIRROR_ID, THREE_MESSAGES));
    },
  }));

  const read = await op.run({ ref: MIRROR_ID }, { machineInstanceId: BOX_A });
  assert.equal(forwarded.length, 1, 'exactly one forward, to the directory owner');
  assert.equal(forwarded[0].machine.instanceId, BOX_B);
  assert.match(forwarded[0].search, /scope=local/, 'the receiver never forwards again');
  assert.equal(read.session.id, MIRROR_ID);
  assert.equal(read.session.machine, 'Box A', 'the box that answered is named');
  assert.deepEqual(read.messages.map((message) => message.text), THREE_MESSAGES.map((message) => message.text));
  assert.deepEqual(readSessionContext.calls, [], 'the hub does not read another machine\'s session locally');
});

test('an unknown id (nothing anywhere has it) is session_not_found, naming every machine asked', async () => {
  const op = createSessionReadOp(sessionDeps({
    readSessionContext: async () => ({ ok: true, source: 'ctm-db', sessions: [], messages: [] }),
    machineRows: () => [{ instanceId: BOX_B, displayName: 'Box A', health: 'reachable', enabled: true }],
    forward: async () => ({ ok: false, code: 'machine_unreachable' }),
  }));
  await assert.rejects(
    () => op.run({ ref: UNKNOWN_ID }, { machineInstanceId: BOX_A }),
    (error) => error.code === 'session_not_found' && /Hub Box \(miss\)/.test(error.message) && /Box A \(unreachable\)/.test(error.message),
  );
});

test('a reader that could not run is session_read_unavailable, never session_not_found', async () => {
  const unavailable = createSessionReadOp(sessionDeps({ readSessionContext: async () => null }));
  await assert.rejects(() => unavailable.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A }), (error) => error.code === 'session_read_unavailable');

  const failed = createSessionReadOp(sessionDeps({ readSessionContext: async () => ({ ok: false, reason: 'ctm_db_unavailable' }) }));
  await assert.rejects(() => failed.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A }), (error) => error.code === 'session_read_unavailable');
});

test('max_messages defaults to 40 and is clamped to 200', async () => {
  assert.equal(clampMaxMessages(undefined), 40);
  assert.equal(clampMaxMessages(''), 40);
  assert.equal(clampMaxMessages('nope'), 40);
  assert.equal(clampMaxMessages(500), 200);
  assert.equal(clampMaxMessages(7), 7);

  // The budget is the PROJECTION's, not the read request's — the reader is asked for the
  // resolver's bounded page and `projectMessages` keeps the newest `max_messages` of it.
  const readSessionContext = readerSpy((args) => contextFor(args.session_id, THREE_MESSAGES));
  const op = createSessionReadOp(sessionDeps({ readSessionContext }));

  await op.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A });
  await op.run({ ref: LOCAL_ID, max_messages: 500 }, { machineInstanceId: BOX_A });
  await op.run({ ref: LOCAL_ID, max_messages: 5 }, { machineInstanceId: BOX_A });
  assert.deepEqual(readSessionContext.calls.map((c) => c.session_id), [LOCAL_ID, LOCAL_ID, LOCAL_ID]);
  assert.deepEqual(
    readSessionContext.calls.map((c) => c.byte_limit),
    [512 * 1024, 512 * 1024, 512 * 1024],
    'the reader is bounded by bytes, not by the caller\'s message budget',
  );
});


test('query filters case-insensitively by substring', async () => {
  const op = createSessionReadOp(sessionDeps({
    readSessionContext: async (args) => contextFor(args.session_id, THREE_MESSAGES),
  }));

  const hits = await op.run({ ref: LOCAL_ID, query: 'PARSER' }, { machineInstanceId: BOX_A });
  assert.deepEqual(hits.messages.map((m) => m.role), ['user', 'assistant']);
  assert.match(hits.messages[1].text, /Parser bug/);

  const none = await op.run({ ref: LOCAL_ID, query: 'nothing-matches-this' }, { machineInstanceId: BOX_A });
  assert.deepEqual(none.messages, []);
  assert.equal(none.truncated, false);
});

test('the box gets role/time/kind/text only, newest last, and a truncated flag', async () => {
  const op = createSessionReadOp(sessionDeps({
    readSessionContext: async (args) => contextFor(args.session_id, THREE_MESSAGES),
  }));

  const full = await op.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A });
  assert.deepEqual(Object.keys(full.messages[0]).sort(), ['at', 'kind', 'role', 'text']);
  assert.equal(full.messages[0].text, 'Fix the parser regression.');
  assert.equal(full.messages[0].kind, '', 'a reader row with no kind still carries the field');
  assert.equal(full.messages[2].text, 'Add a regression test.', 'newest is last');
  assert.equal(full.truncated, false);

  const capped = await op.run({ ref: LOCAL_ID, max_messages: 2 }, { machineInstanceId: BOX_A });
  assert.equal(capped.truncated, true, 'dropping messages is reported');
  assert.deepEqual(capped.messages.map((m) => m.text), [
    'The Parser bug came from stale rows.',
    'Add a regression test.',
  ], 'the NEWEST messages are the ones kept');
});

// =============================================================================================
// The projection must not spend the caller's message budget on rows that carry no text.
//   - `kind: 'reasoning_hidden'` is stored with text '' BY DESIGN (an encrypted/hidden reasoning
//     placeholder; conversation-store-v2 admits an empty string only for this kind) — dropped.
//   - an over-cap row is stored WITHOUT its text (`omitted: true`, `payload.raw_bytes`) — reported
//     as `{ omitted: true, bytes }`, never as `text: ''`.
// =============================================================================================

/** 17 hidden reasoning rows + 1 oversized envelope + 22 text rows = 40 input messages. */
function crowdedMessages() {
  const messages = [];
  for (let i = 0; i < 17; i += 1) {
    messages.push({
      kind: 'reasoning_hidden',
      role: 'assistant',
      timestamp: `2026-04-30T10:00:${String(i).padStart(2, '0')}.000Z`,
      content: '', // stored empty, by design
    });
  }
  messages.push({
    kind: 'assistant_final',
    role: 'assistant',
    timestamp: '2026-04-30T10:30:00.000Z',
    omitted: true,
    omission_reason: 'envelope_exceeds_byte_budget',
    payload: { available: false, raw_bytes: 987654, reason: 'not_persisted_in_ctm' },
  });
  for (let i = 0; i < 22; i += 1) {
    messages.push({
      kind: i % 2 === 0 ? 'user_prompt' : 'assistant_final',
      role: i % 2 === 0 ? 'user' : 'assistant',
      timestamp: `2026-04-30T11:00:${String(i).padStart(2, '0')}.000Z`,
      content: `real message ${i}`,
    });
  }
  return messages;
}

test('projectMessages drops reasoning_hidden rows and reports an over-cap row as omitted, not empty text', () => {
  const raw = crowdedMessages();
  assert.equal(raw.length, 40);

  const projected = projectMessages({ messages: raw }, { query: '', maxMessages: 40 });
  assert.equal(projected.messages.length, 23, '40 - 17 hidden reasoning rows = 23 kept');
  assert.equal(projected.truncated, false, 'the hidden rows never consumed the budget');

  assert.ok(!projected.messages.some((m) => m.kind === 'reasoning_hidden'), 'no hidden reasoning row is projected');
  assert.ok(projected.messages.every((m) => typeof m.kind === 'string'), 'every projected message carries its kind');
  assert.ok(
    projected.messages.every((m) => !(m.text === '' && m.omitted !== true)),
    'no projected message carries text:"" without omitted:true',
  );
  assert.ok(
    projected.messages.every((m) => m.omitted !== true || (m.text === undefined && typeof m.bytes === 'number')),
    'an omitted row carries bytes and no text field',
  );

  const overCap = projected.messages.filter((m) => m.omitted === true);
  assert.equal(overCap.length, 1, 'the over-cap row is KEPT (it is a real turn) and flagged');
  assert.deepEqual(overCap[0], {
    role: 'assistant',
    at: '2026-04-30T10:30:00.000Z',
    kind: 'assistant_final',
    omitted: true,
    bytes: 987654,
  });

  // A query cannot match a row whose text was never persisted — it is skipped, not served as ''.
  const queried = projectMessages({ messages: raw }, { query: 'real message 5', maxMessages: 40 });
  assert.deepEqual(queried.messages.map((m) => m.text), ['real message 5']);
});

test('max_messages counts KEPT messages only (hidden rows never consume the budget)', () => {
  const raw = [
    { kind: 'reasoning_hidden', role: 'assistant', content: '' },
    { kind: 'reasoning_hidden', role: 'assistant', content: '' },
    ...Array.from({ length: 6 }, (_, i) => ({ kind: 'user_prompt', role: 'user', content: `kept ${i}` })),
  ];
  const projected = projectMessages({ messages: raw }, { query: '', maxMessages: 4 });
  assert.deepEqual(projected.messages.map((m) => m.text), ['kept 2', 'kept 3', 'kept 4', 'kept 5']);
  assert.equal(projected.truncated, true, '2 of the 6 kept messages were dropped');
});

// =============================================================================================
// `session.context` is the box -> hub read. The hub resolves the id in order and every answer
// says where it came from. When the directory places the ref on the CALLER's own machine, the
// hub answers `found:false` + `status:'caller'` (the caller already read locally) rather than
// probing — and `session.read` keeps its named `session_on_caller` refusal.
// =============================================================================================

test('session.context resolves a hub-owned session locally and says so', async () => {
  const op = createSessionContextOp(sessionDeps());
  const result = await op.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A });

  assert.equal(result.ok, true);
  assert.equal(result.location.source, 'local', 'the hub itself answered');
  assert.equal(result.location.machine_name, 'Hub Box');
  assert.equal(result.location.stale, false);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].ctm_session_id, LOCAL_ID);
  assert.equal(result.messages.length, 3);
});

test('session.context forwards to the directory owner (another box) exactly once', async () => {
  const forwarded = [];
  const op = createSessionContextOp(sessionDeps({
    readSessionContext: async () => { throw new Error('the hub must not read box B locally'); },
    getMirrorSessionMachine: (id) => (id === MIRROR_ID
      ? { machineInstanceId: BOX_B, machineName: 'Box A' }
      : null),
    forward: async (request) => {
      forwarded.push(request);
      return forwardOk(contextFor(MIRROR_ID, THREE_MESSAGES));
    },
  }));

  const result = await op.run({ ref: `http://localhost:3456/index.html#session=${MIRROR_ID}` }, { machineInstanceId: BOX_A });
  assert.equal(forwarded.length, 1, 'one hop, to the owner');
  assert.equal(forwarded[0].machine.instanceId, BOX_B);
  assert.match(forwarded[0].search, new RegExp(MIRROR_ID));
  assert.match(forwarded[0].search, /scope=local/, 'a forwarded request never forwards again');
  assert.equal(result.location.machine_name, 'Box A');
  assert.equal(result.location.source, 'owner');
  assert.equal(result.messages.length, 3);
});

test('session.context answers a ref the directory places on the CALLER as "caller", with no read', async () => {
  const readSessionContext = readerSpy((args) => contextFor(args.session_id, THREE_MESSAGES));
  const op = createSessionContextOp(sessionDeps({
    readSessionContext,
    getMirrorSessionMachine: (id) => (id === LOCAL_ID
      ? { machineInstanceId: BOX_A, machineName: 'Box A' }
      : null),
  }));

  const result = await op.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A });
  assert.equal(result.found, false);
  assert.deepEqual(result.sessions, []);
  assert.deepEqual(result.searched, [{ machine_id: BOX_A, machine_name: '', status: 'caller' }]);
  assert.deepEqual(readSessionContext.calls, [], 'the caller already read locally — no probe, no read');
});

test('session.context with nothing anywhere is found:false plus every machine\'s status', async () => {
  const op = createSessionContextOp(sessionDeps({
    readSessionContext: async () => ({ ok: true, source: 'ctm-db', sessions: [], messages: [] }),
    machineRows: () => [{ instanceId: BOX_B, displayName: 'Box A', health: 'reachable', enabled: true }],
    forward: async () => ({ ok: false, code: 'machine_unreachable' }),
  }));

  const result = await op.run({ ref: UNKNOWN_ID }, { machineInstanceId: BOX_A });
  assert.equal(result.found, false);
  assert.deepEqual(result.searched, [
    { machine_id: HUB_MACHINE.instanceId, machine_name: 'Hub Box', status: 'miss' },
    { machine_id: BOX_B, machine_name: 'Box A', status: 'unreachable' },
  ]);
});

test('a deferred resolver read is session_read_unavailable, never an empty envelope', async () => {
  const op = createSessionContextOp(sessionDeps({ readSessionContext: async () => null }));
  await assert.rejects(
    () => op.run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A }),
    (error) => error.code === 'session_read_unavailable',
  );
  await assert.rejects(
    () => createSessionContextOp({ readSessionContext: null }).run({ ref: LOCAL_ID }, { machineInstanceId: BOX_A }),
    (error) => error.code === 'session_read_unavailable',
  );
});

// =============================================================================================
// `session.search` — the box -> hub pool search. The hub runs its OWN
// search and one `scope=local` GET per dialable member EXCEPT the caller (it already searched
// locally), then answers the RRF-merged rows with their machine labels and a per-machine census.
// =============================================================================================

test('session.search fuses the hub search with every dialable member, minus the caller', async () => {
  const forwarded = [];
  const op = createSessionSearchOp(sessionDeps({
    machineRows: () => [
      { instanceId: BOX_A, displayName: 'Box A', health: 'reachable', enabled: true }, // the CALLER
      { instanceId: BOX_B, displayName: 'Box A', health: 'reachable', enabled: true },
      { instanceId: 'box-off', displayName: 'Box Off', health: 'reachable', enabled: false }, // never dialled
    ],
    forward: async (request) => {
      forwarded.push(request);
      return forwardOk({
        ok: true,
        results: [{
          session_id: 'on-b', content_hash: 'b-hash', message_index: 0, snippet: 'box B only needle',
        }],
      });
    },
  }));

  assert.equal(op.tier, 'none', 'a read op needs no capability tier');
  const result = await op.run({ query: 'parser', limit: 999 }, { machineInstanceId: BOX_A, callerSessionId: 'caller-1' });

  assert.equal(result.ok, true);
  assert.equal(forwarded.length, 1, 'the caller already searched locally — the hub never dials it back');
  assert.equal(forwarded[0].machine.instanceId, BOX_B);
  assert.equal(forwarded[0].pathname, '/api/ctm/session-memory/search');
  assert.match(forwarded[0].search, /q=parser/);
  assert.match(forwarded[0].search, /limit=50/, 'a limit over the ceiling (50) is clamped');
  assert.match(forwarded[0].search, /scope=local/, 'a forwarded search never fans out again');

  // Both the hub's own row and box B's row survive; B's row keeps B's machine label. Each was rank 1
  // in its own list, so the RRF scores tie and the deterministic machine_id tie-break orders them.
  assert.deepEqual(result.results.map((row) => [row.session_id, row.machine_id, row.machine_name, row.rank]), [
    ['on-b', BOX_B, 'Box A', 0],
    ['hub-local', HUB_MACHINE.instanceId, 'Hub Box', 1],
  ]);
  assert.deepEqual(result.machines, [
    { machine_id: HUB_MACHINE.instanceId, machine_name: 'Hub Box', status: 'ok', count: 1 },
    { machine_id: BOX_B, machine_name: 'Box A', status: 'ok', count: 1 },
    { machine_id: 'box-off', machine_name: 'Box Off', status: 'skipped', count: 0, reason: 'disabled', detail: 'disabled' },
  ]);
});

test('session.search defaults the limit to 10 and names each member\'s failure', async () => {
  const seen = [];
  const op = createSessionSearchOp(sessionDeps({
    machineRows: () => [{ instanceId: BOX_B, displayName: 'Box A', health: 'reachable', enabled: true }],
    forward: async (request) => {
      seen.push(request.search);
      return { ok: true, status: 500, text: JSON.stringify({ ok: false, reason: 'boom' }) };
    },
  }));

  const result = await op.run({ query: 'parser' }, { machineInstanceId: BOX_A });
  assert.match(seen[0], /limit=10/, 'an absent limit falls back to the pool default (10)');
  assert.deepEqual(result.machines, [
    { machine_id: HUB_MACHINE.instanceId, machine_name: 'Hub Box', status: 'ok', count: 1 },
    { machine_id: BOX_B, machine_name: 'Box A', status: 'error', count: 0 },
  ]);
  assert.deepEqual(result.results.map((row) => row.session_id), ['hub-local'], 'a failed member never loses the hub rows');
});

test('a hub search that could not run is session_search_unavailable, never "nothing matched"', async () => {
  const failed = createSessionSearchOp(sessionDeps({
    searchSessions: async () => ({ ok: false, source: 'ctm-db', reason: 'ctm_db_unavailable', results: [] }),
  }));
  await assert.rejects(
    () => failed.run({ query: 'parser' }, { machineInstanceId: BOX_A }),
    (error) => error.code === 'session_search_unavailable' && /ctm_db_unavailable/.test(error.message),
  );

  const deferred = createSessionSearchOp(sessionDeps({ searchSessions: async () => null }));
  await assert.rejects(
    () => deferred.run({ query: 'parser' }, { machineInstanceId: BOX_A }),
    (error) => error.code === 'session_search_unavailable',
  );
});

// =============================================================================================
// The op takes the frame's callCtx as its SECOND argument
// (lib/hub-bridge.js passes { machineInstanceId, callerSessionId, … }). A session owned by the
// CALLER's own machine is `session_on_caller` — point the caller at its local read.
// =============================================================================================

test('a mirror owned by the CALLING machine is session_on_caller', async () => {
  const readSessionContext = readerSpy((args) => contextFor(args.session_id, []));
  const op = createSessionReadOp(sessionDeps({
    readSessionContext,
    getMirrorSessionMachine: (id) => (id === MIRROR_ID
      ? { machineInstanceId: BOX_B, machineName: 'Box A' }
      : null),
  }));

  await assert.rejects(
    () => op.run({ ref: MIRROR_ID }, { machineInstanceId: BOX_B, callerSessionId: 'caller-1' }),
    (error) => error.code === 'session_on_caller'
      && error.message === `session ${MIRROR_ID} lives on the calling machine; read it locally with memda_get_session`,
  );
  assert.deepEqual(readSessionContext.calls, [], 'the refusal never reads the session');
});

test('the ops are registered on the bridge and their error codes ride the frame', async () => {
  hubBridge._resetForTests();
  // The ownership check runs first: this caller IS mirrored from the link's machine.
  hubBridge.configure({
    getMirrorSessionMachine: (id) => (id === 'caller-session' ? { machineInstanceId: 'box-1' } : null),
    now: () => 1,
  });
  registerSessionOps(hubBridge, sessionDeps());
  // Adds `session.owner` to the family; the three readers are unchanged.
  assert.deepEqual(hubBridge.listOps().filter((name) => name.startsWith('session.')),
    ['session.context', 'session.owner', 'session.read', 'session.search']);

  const link = { machineInstanceId: 'box-1' };
  const sent = [];
  const call = (frame) => hubBridge.handleRequest(link, frame, (body) => sent.push(body));

  await call({ type: 'hub-bridge-request', v: 1, rid: 'r1', callerSessionId: 'caller-session', op: 'session.read', args: { ref: LOCAL_ID } });
  assert.equal(sent[0].ok, true);
  assert.equal(sent[0].result.session.machine, 'Hub Box');
  assert.equal(sent[0].result.messages.length, 3);

  await call({ type: 'hub-bridge-request', v: 1, rid: 'r2', callerSessionId: 'caller-session', op: 'session.context', args: { ref: LOCAL_ID } });
  assert.equal(sent[1].ok, true);
  assert.equal(sent[1].result.location.source, 'local');
  assert.equal(sent[1].result.messages.length, 3);

  // A NAMED refusal crosses as its own code, not a generic op_failed.
  await call({ type: 'hub-bridge-request', v: 1, rid: 'r3', callerSessionId: 'caller-session', op: 'session.read', args: { ref: 'nonsense' } });
  assert.equal(sent[2].ok, false);
  assert.equal(sent[2].error.code, 'session_ref_invalid');

  // An op that throws with NO code still degrades to op_failed.
  hubBridge.registerOp('explodes', { tier: 'none', run: async () => { throw new Error('kaboom'); } });
  await call({ type: 'hub-bridge-request', v: 1, rid: 'r4', callerSessionId: 'caller-session', op: 'explodes' });
  assert.equal(sent[3].error.code, 'op_failed');

  // `session.search` rides the same lane, and the frame's link identity arrives as callCtx, so
  // the CALLER's machine is never dialled back (it already searched locally).
  await call({ type: 'hub-bridge-request', v: 1, rid: 'r5', callerSessionId: 'caller-session', op: 'session.search', args: { query: 'parser', limit: 5 } });
  assert.equal(sent[4].ok, true);
  assert.deepEqual(sent[4].result.results.map((row) => [row.session_id, row.machine_id, row.rank]), [['hub-local', 'hub-instance-1', 0]]);
  assert.deepEqual(sent[4].result.machines, [{ machine_id: 'hub-instance-1', machine_name: 'Hub Box', status: 'ok', count: 1 }]);

  hubBridge._resetForTests();
});

test('the link identity reaches the op as callCtx, so a caller-owned mirror is session_on_caller', async () => {
  hubBridge._resetForTests();
  // The frame gate needs the CALLER session mirrored from the link's machine; the op's own
  // resolver then reports the same machine as the ref's owner.
  hubBridge.configure({
    getMirrorSessionMachine: (id) => ((id === 'caller-session' || id === MIRROR_ID)
      ? { machineInstanceId: 'box-1', machineName: 'Box A' }
      : null),
    now: () => 1,
  });
  registerSessionOps(hubBridge, sessionDeps({
    getMirrorSessionMachine: (id) => (id === MIRROR_ID
      ? { machineInstanceId: 'box-1', machineName: 'Box A' }
      : null),
  }));

  const sent = [];
  const call = (frame) => hubBridge.handleRequest({ machineInstanceId: 'box-1' }, frame, (body) => sent.push(body));

  await call({ type: 'hub-bridge-request', v: 1, rid: 'c1', callerSessionId: 'caller-session', op: 'session.read', args: { ref: MIRROR_ID } });
  assert.equal(sent[0].ok, false);
  assert.equal(sent[0].error.code, 'session_on_caller', 'callCtx.machineInstanceId rides the frame into the op');
  hubBridge._resetForTests();
});

// =============================================================================================
// The host ops.
//
//   fs.read of a RELATIVE path is a named refusal; a file over 1 MiB comes back truncated.
//   fs.list returns name/type/size entries and applies a simple `*`/`?` NAME glob.
//
// Only the fs ops live here — `exec` spawns a real process, so its tests are
// tests-integration/hub-bridge-exec.test.js (tier-placement-lint). Everything below is a temp dir.
// =============================================================================================

let hostRoot = '';

test.before(() => {
  hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-ops-'));
  fs.mkdirSync(path.join(hostRoot, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(hostRoot, 'a.txt'), 'one\ntwo\nthree\nfour\n');
  fs.writeFileSync(path.join(hostRoot, 'b.log'), 'x\n');
  fs.writeFileSync(path.join(hostRoot, 'big.txt'), `${'y'.repeat(4096)}\n`.repeat(300)); // 1.23 MiB
});

test.after(() => {
  if (hostRoot) fs.rmSync(hostRoot, { recursive: true, force: true });
});

test('fs.read refuses a relative path and a directory by NAME, and never reads them', async () => {
  const op = createFsReadOp();
  await assert.rejects(() => op.run({ path: 'relative/file.txt' }), (error) => error.code === 'path_not_absolute');
  await assert.rejects(() => op.run({}), (error) => error.code === 'path_required');
  await assert.rejects(() => op.run({ path: hostRoot }), (error) => error.code === 'path_is_directory');
  await assert.rejects(() => op.run({ path: path.join(hostRoot, 'nope.txt') }), (error) => error.code === 'path_not_found');
});

test('fs.read returns a line window with total_lines and a truncation flag', async () => {
  const op = createFsReadOp();

  const all = await op.run({ path: path.join(hostRoot, 'a.txt') });
  assert.equal(all.path, path.join(hostRoot, 'a.txt'));
  assert.deepEqual(all.lines, ['one', 'two', 'three', 'four', '']);
  assert.equal(all.total_lines, 5);
  assert.equal(all.truncated, false);

  const window = await op.run({ path: path.join(hostRoot, 'a.txt'), offset: 1, limit: 2 });
  assert.deepEqual(window.lines, ['two', 'three']);
  assert.equal(window.total_lines, 5);
  assert.equal(window.truncated, true, 'a window that stops short of the end is truncated');

  const insideTheEnd = await op.run({ path: path.join(hostRoot, 'a.txt'), offset: 3, limit: 2000 });
  assert.deepEqual(insideTheEnd.lines, ['four', '']);
  assert.equal(insideTheEnd.truncated, false);
});

test('fs.read of a file over 1 MiB is capped and reported truncated', async () => {
  const op = createFsReadOp();
  const stat = fs.statSync(path.join(hostRoot, 'big.txt'));
  assert.ok(stat.size > 1024 * 1024, 'the fixture really is over the cap');

  const result = await op.run({ path: path.join(hostRoot, 'big.txt'), limit: 2000 });
  assert.equal(result.truncated, true);
  const bytes = Buffer.byteLength(result.lines.join('\n'), 'utf8');
  assert.ok(bytes <= 1024 * 1024, `the returned text stays under the 1 MiB cap (${bytes})`);
  assert.equal(result.lines.every((line) => line === 'y'.repeat(4096)), true, 'no half line is returned');
});

test('fs.list names type and size, filters by a NAME glob, and refuses a non-directory', async () => {
  const op = createFsListOp();

  const listed = await op.run({ path: hostRoot });
  const byName = Object.fromEntries(listed.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName['a.txt'].type, 'file');
  assert.equal(byName['a.txt'].size, 19);
  assert.equal(byName.sub.type, 'dir');
  assert.equal(listed.truncated, false);

  const globbed = await op.run({ path: hostRoot, glob: '*.txt' });
  assert.deepEqual(globbed.entries.map((entry) => entry.name).sort(), ['a.txt', 'big.txt']);

  const question = await op.run({ path: hostRoot, glob: '?.log' });
  assert.deepEqual(question.entries.map((entry) => entry.name), ['b.log']);

  await assert.rejects(() => op.run({ path: 'relative' }), (error) => error.code === 'path_not_absolute');
  await assert.rejects(() => op.run({ path: path.join(hostRoot, 'a.txt') }), (error) => error.code === 'path_not_a_directory');
});

test('compileNameGlob is anchored and escapes regex metacharacters', () => {
  assert.equal(compileNameGlob(''), null);
  const star = compileNameGlob('*');
  assert.equal(typeof star, 'function');
  assert.equal(star('anything'), true);
  assert.equal(compileNameGlob('a.txt')('a.txt'), true);
  assert.equal(compileNameGlob('a.txt')('ba.txt'), false, 'anchored, not a substring match');
  assert.equal(compileNameGlob('a.txt')('axtxt'), false, 'a literal dot is not a wildcard');
  assert.equal(compileNameGlob('?.js')('a.js'), true);
  assert.equal(compileNameGlob('?.js')('ab.js'), false);
});

test('the exec op validates its args before it spawns anything (a spy records zero spawns)', async () => {
  const spawnCalls = [];
  const op = createExecOp({ spawn: (...args) => { spawnCalls.push(args); throw new Error('must not spawn'); } });

  await assert.rejects(() => op.run({}), (error) => error.code === 'exec_failed');
  await assert.rejects(() => op.run({ command: '   ' }), (error) => error.code === 'exec_failed');
  await assert.rejects(() => op.run({ command: 'x'.repeat(16 * 1024 + 1) }), (error) => error.code === 'args_too_large');
  await assert.rejects(() => op.run({ command: 'ls', cwd: 'relative/dir' }), (error) => error.code === 'cwd_not_absolute');
  await assert.rejects(() => op.run({ command: 'ls', cwd: path.join(hostRoot, 'gone') }), (error) => error.code === 'cwd_not_found');
  await assert.rejects(() => op.run({ command: 'ls', cwd: path.join(hostRoot, 'a.txt') }), (error) => error.code === 'cwd_not_a_directory');
  assert.deepEqual(spawnCalls, [], 'a rejected arg never reaches spawn');
});

test('the exec child gets the hub USER env without CTM\'s own runtime keys (peer token, bearer, port)', async () => {
  let spawned = null;
  const op = createExecOp({
    env: { PATH: '/usr/bin', HOME: hostRoot, CTM_SYNC_PEER_TOKEN: 'x', CTM_PORT: '1', MEMDA_PORT: '2', MEMDA_API_TOKEN: 'y' },
    spawn: (cmd, args, opts) => { spawned = opts; throw new Error('stop after capture'); },
  });
  await assert.rejects(() => op.run({ command: 'true', cwd: hostRoot }), (error) => error.code === 'exec_failed');
  assert.deepEqual(spawned.env, { PATH: '/usr/bin', HOME: hostRoot });
});

test('registerHostOps registers fs.read, fs.list, exec and fs.put with their tiers', () => {
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null });
  registerHostOps(hubBridge, {});
  assert.deepEqual(
    hubBridge.listOps().filter((name) => ['exec', 'fs.list', 'fs.put', 'fs.read'].includes(name)),
    ['exec', 'fs.list', 'fs.put', 'fs.read'],
  );
  hubBridge._resetForTests();
});

test('fs.put is registered as a tier exec op, and it refuses through the lane\'s named-code contract', async () => {
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null });
  registerHostOps(hubBridge, {});
  // A bad stage is the op's own refusal, carried out of `run` and mapped by the dispatcher — i.e. the
  // op really is reachable on this machine at tier exec (the tier the access layer gates on).
  const refused = await hubBridge.runLocalOp('fs.put', { stage: 'nope' }, { machineInstanceId: 'box-a', callerSessionId: 's1', via: 'relay:hub-1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'stage_invalid');
  hubBridge._resetForTests();
});

// =============================================================================================
// Session refs — unique-PREFIX resolution
// plus "did you mean" on a miss.
//
//   A unique >=8-hex prefix resolves to the one listed session (the read dep gets the FULL id)
//   Two listed ids sharing an 8-hex prefix -> session_ref_ambiguous, naming both candidates
//   A full uuid that is not found (one character off a listed one) -> session_not_found whose
//          message carries "did you mean" + the near id/title/machine
//   A 7-hex ref and a non-hex word keep the unchanged session_ref_invalid text
//   A full-uuid ref takes the EXISTING path (same reader args; byte-identical not-found text
//          when nothing is near)
//   findListedSessionsByIdPrefix: local-first ordering, disabled/missing machine rows skipped,
//          dedupe, limit
//
// Hermetic: every transport is injected (no server boots, no port opens, no db is read). The ref
// resolve/read path is driven through lib/hub-bridge-ops.js; the catalog scan is driven through
// lib/remote-machine-catalog.js with an injected registry/session list.
// =============================================================================================

// A one-hex-character typo of a valid session id must not resolve. The id below ends ...0001 (a
// session on the Box B); the agent passed ...0002 — one hex character wrong.
const REAL_ID = '00000000-0000-4000-8000-000000000001';
const TYPO_ID = '00000000-0000-4000-8000-000000000002';
const SIBLING_ID = '00000000-0000-4000-8000-000000000003';
const UNRELATED_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
const PREFIX = '00000000';

const MACHINE_B = 'ctm-box-b-1';
const MACHINE_A = 'ctm-box-a-1';

// ---------------------------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------------------------

function parityMachineRow(instanceId, displayName, overrides = {}) {
  return {
    instanceId, displayName, url: `http://127.0.0.1:9/${instanceId}`, enabled: true, health: 'reachable', ...overrides,
  };
}

/**
 * Catalog deps for a pure scan: the registry rows plus this hub's own session list. Every ingest-fence
 * peer is wired to a benign value so no row is dropped and no fault is counted.
 */
function parityCatalogDeps({ machines = [], localRows = [], log } = {}) {
  return {
    registry: { listMachines: () => ({ machines }) },
    localSessions: () => localRows,
    localSession: () => false,
    localInstanceId: () => 'hub-instance-1',
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => 1000,
    log: log || { warn() {}, error() {}, log() {} },
  };
}

/** Seed the real catalog module for one test (resets module state first — no global hook). */
function paritySeedCatalogs(rowsByMachine, deps) {
  catalog._resetForTests();
  catalog.configure(deps);
  for (const [machineId, rows] of Object.entries(rowsByMachine)) catalog.recordSessionList(machineId, rows, deps);
}

/** An injectable stand-in for the catalog prefix scan (the op dep `findSessionsByPrefix`). */
function parityListedFinder(rows) {
  const calls = [];
  const fn = (prefix, options = {}) => {
    calls.push({ prefix, options });
    const hits = rows.filter((row) => String(row.id).toLowerCase().startsWith(prefix));
    return options.limit ? hits.slice(0, options.limit) : hits;
  };
  fn.calls = calls;
  return fn;
}

/** The shape the hub resolver answers with for a session it found (the `title`-only variant). */
function parityContextFor(id, title) {
  return {
    ok: true,
    source: 'ctm-db',
    session_id: id,
    sessions: [{ session_id: id, ctm_session_id: id, title: title || 'Parser bug repair', provider: 'codex', cwd: '/repo' }],
    messages: [],
  };
}

// ---------------------------------------------------------------------------------------------
// findListedSessionsByIdPrefix
// ---------------------------------------------------------------------------------------------

test('a local id wins the dedupe and sorts before the remote rows (which sort by machine name, then id)', () => {
  const deps = parityCatalogDeps({
    machines: [parityMachineRow(MACHINE_B, 'Box B'), parityMachineRow(MACHINE_A, 'Box A')],
    // Local rows are insertion-ordered; the two box rows are given in the "wrong" order so the sort
    // is what puts Box A ahead of Box B.
    localRows: [{ id: `${PREFIX}-local-z`, title: 'Local Z' }, { id: `${PREFIX}-aaaa-aaaa`, title: 'Local A wins' }],
  });
  paritySeedCatalogs({
    [MACHINE_B]: [{ id: `${PREFIX}-aaaa-aaaa`, title: 'Box A (shadowed by the local row)' }],
    [MACHINE_A]: [{ id: `${PREFIX}-bbbb-bbbb`, title: 'Box B' }],
  }, deps);

  const rows = findListedSessionsByIdPrefix(PREFIX, {}, deps);
  assert.deepEqual(rows.map((row) => row.id), [`${PREFIX}-local-z`, `${PREFIX}-aaaa-aaaa`, `${PREFIX}-bbbb-bbbb`]);
  assert.equal(rows[0].machineInstanceId, '', 'a local row carries no machine');
  assert.equal(rows[0].machineName, '');
  assert.equal(rows[0].title, 'Local Z');
  assert.equal(rows[1].title, 'Local A wins', 'local wins the dedupe against a box listing the same id');
  assert.equal(rows[2].machineName, 'Box A');
  assert.equal(rows[2].machineInstanceId, MACHINE_A);
});

test('rows from a disabled machine and from a machine with no registry row are skipped', () => {
  const deps = parityCatalogDeps({
    machines: [parityMachineRow(MACHINE_B, 'Box B'), parityMachineRow(MACHINE_A, 'Box A', { enabled: false })],
    localRows: [],
  });
  paritySeedCatalogs({
    [MACHINE_B]: [{ id: `${PREFIX}-aaaa-aaaa`, title: 'kept' }, { id: `${PREFIX}-aaaa-bbbb`, name: 'kept via name' }],
    [MACHINE_A]: [{ id: `${PREFIX}-cccc-cccc`, title: 'disabled machine' }],
    'ghost-machine': [{ id: `${PREFIX}-dddd-dddd`, title: 'unregistered machine' }],
  }, deps);

  const rows = findListedSessionsByIdPrefix(PREFIX, {}, deps);
  assert.deepEqual(rows.map((row) => row.id), [`${PREFIX}-aaaa-aaaa`, `${PREFIX}-aaaa-bbbb`]);
  assert.equal(rows[1].title, 'kept via name', 'a row with only `name` still reports a title');
  assert.equal(rows[0].machineName, 'Box B');
});

test('`limit` caps the answer and only matching prefixes are returned', () => {
  const deps = parityCatalogDeps({ machines: [parityMachineRow(MACHINE_B, 'Box B')], localRows: [{ id: `${PREFIX}-local`, title: 'L' }] });
  paritySeedCatalogs({
    [MACHINE_B]: [
      { id: `${PREFIX}-aaaa-1`, title: 'a1' },
      { id: `${PREFIX}-aaaa-2`, title: 'a2' },
      { id: `${PREFIX}-aaaa-3`, title: 'a3' },
      { id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', title: 'nope' },
    ],
  }, deps);

  assert.deepEqual(
    findListedSessionsByIdPrefix(PREFIX, { limit: 2 }, deps).map((row) => row.id),
    [`${PREFIX}-local`, `${PREFIX}-aaaa-1`],
    'local first, then remote by machine name/id, capped at limit',
  );
  assert.equal(findListedSessionsByIdPrefix(PREFIX, { limit: 0 }, deps).length, 0);
  assert.equal(findListedSessionsByIdPrefix('zzzzzzzz', {}, deps).length, 0);
});

// ---------------------------------------------------------------------------------------------
// Prefix resolution
// ---------------------------------------------------------------------------------------------

test('a unique 8-hex prefix resolves, and the reader is asked for the FULL id', async () => {
  const readSessionContext = readerSpy((args) => parityContextFor(args.session_id, 'parity'));
  const findSessionsByPrefix = parityListedFinder([{ id: REAL_ID, title: 'parity', machineInstanceId: MACHINE_B, machineName: 'Box B' }]);
  const op = createSessionReadOp(sessionDeps({ readSessionContext, findSessionsByPrefix }));

  const read = await op.run({ ref: PREFIX }, { machineInstanceId: 'caller-box' });
  assert.equal(read.session.id, REAL_ID);
  assert.equal(read.session.title, 'parity');
  assert.deepEqual(readSessionContext.calls.map((call) => call.session_id), [REAL_ID], 'the resolver is asked for the whole uuid');
  assert.equal(findSessionsByPrefix.calls[0].prefix, PREFIX);
  assert.equal(findSessionsByPrefix.calls[0].options.limit, 6, 'one more than the candidate cap, so ambiguity is detectable');
});

test('session.context resolves the same prefix through the same dep', async () => {
  const readSessionContext = readerSpy((args) => parityContextFor(args.session_id, 'parity'));
  const findSessionsByPrefix = parityListedFinder([{ id: REAL_ID, title: 'parity', machineInstanceId: MACHINE_B, machineName: 'Box B' }]);
  const op = createSessionContextOp(sessionDeps({ readSessionContext, findSessionsByPrefix }));

  const answer = await op.run({ ref: PREFIX }, {});
  assert.equal(answer.sessions[0].ctm_session_id, REAL_ID);
  assert.deepEqual(readSessionContext.calls.map((call) => call.session_id), [REAL_ID]);
});

test('two listed ids sharing the prefix -> session_ref_ambiguous naming both candidates', async () => {
  const findSessionsByPrefix = parityListedFinder([
    { id: REAL_ID, title: 'parity', machineInstanceId: MACHINE_B, machineName: 'Box B' },
    { id: SIBLING_ID, title: 'box-a work', machineInstanceId: MACHINE_A, machineName: 'Box A' },
  ]);
  const readSessionContext = readerSpy((args) => parityContextFor(args.session_id));
  const op = createSessionReadOp(sessionDeps({ readSessionContext, findSessionsByPrefix }));

  await assert.rejects(() => op.run({ ref: PREFIX }, {}), (error) => {
    assert.equal(error.code, 'session_ref_ambiguous');
    for (const needle of [REAL_ID, 'parity', 'Box B', SIBLING_ID, 'box-a work', 'Box A']) {
      assert.ok(error.message.includes(needle), `message names ${needle}`);
    }
    return true;
  });
  assert.deepEqual(readSessionContext.calls, [], 'an ambiguous ref never reaches the reader');
});

// ---------------------------------------------------------------------------------------------
// not-found with near-misses, and the unchanged invalid ref
// ---------------------------------------------------------------------------------------------

test('a full uuid that misses names its near-miss ("did you mean" + id, title, machine)', async () => {
  const findSessionsByPrefix = parityListedFinder([{ id: REAL_ID, title: 'parity', machineInstanceId: MACHINE_B, machineName: 'Box B' }]);
  const op = createSessionReadOp(sessionDeps({
    readSessionContext: async () => ({
      ok: true, source: 'ctm-db', sessions: [], messages: [],
      searched: [
        { machine_id: 'hub-host-1', machine_name: 'hub-host-1', status: 'miss' },
        { machine_id: MACHINE_B, machine_name: 'Box B', status: 'miss' },
      ],
    }),
    findSessionsByPrefix,
  }));

  await assert.rejects(() => op.run({ ref: TYPO_ID }, {}), (error) => {
    assert.equal(error.code, 'session_not_found');
    for (const needle of ['did you mean', REAL_ID, 'parity', 'Box B']) {
      assert.ok(error.message.includes(needle), `message names ${needle}: ${error.message}`);
    }
    return true;
  });
  assert.equal(findSessionsByPrefix.calls[0].prefix, PREFIX, 'the near scan uses the ref\'s first 8 hex chars');
});

test('a prefix that matches nothing is session_not_found ("no listed session starts with …")', async () => {
  const op = createSessionReadOp(sessionDeps({ findSessionsByPrefix: parityListedFinder([]) }));
  await assert.rejects(() => op.run({ ref: '00000000' }, {}), (error) => {
    assert.equal(error.code, 'session_not_found');
    assert.equal(error.message, "no listed session starts with '00000000'");
    return true;
  });
});

test('a 7-hex ref and a non-hex word keep the unchanged session_ref_invalid text', async () => {
  const readSessionContext = readerSpy((args) => parityContextFor(args.session_id));
  const findSessionsByPrefix = parityListedFinder([{ id: REAL_ID, title: 'parity', machineInstanceId: MACHINE_B, machineName: 'Box B' }]);
  const op = createSessionReadOp(sessionDeps({ readSessionContext, findSessionsByPrefix }));
  const INVALID_TEXT = 'ref must name a session id (a bare id, review=<id>, or a URL containing one)';

  for (const ref of ['0000000', 'parity', 'nonsense', undefined, '']) {
    await assert.rejects(() => op.run({ ref }, {}), (error) => {
      assert.equal(error.code, 'session_ref_invalid', `ref ${JSON.stringify(ref)}`);
      assert.equal(error.message, INVALID_TEXT);
      return true;
    });
  }
  assert.deepEqual(readSessionContext.calls, [], 'an invalid ref never reaches the reader');
  assert.deepEqual(findSessionsByPrefix.calls, [], 'an invalid ref is never scanned for');
});

// ---------------------------------------------------------------------------------------------
// A full uuid keeps the existing path
// ---------------------------------------------------------------------------------------------

test('a full-uuid ref sends the reader exactly the args it always did', async () => {
  const readSessionContext = readerSpy((args) => parityContextFor(args.session_id));
  const findSessionsByPrefix = parityListedFinder([]);
  const op = createSessionReadOp(sessionDeps({ readSessionContext, findSessionsByPrefix }));

  const read = await op.run({ ref: REAL_ID, max_messages: 5 }, {});
  assert.equal(read.session.id, REAL_ID);
  assert.equal(readSessionContext.calls.length, 1);
  assert.deepEqual(readSessionContext.calls[0], {
    session_id: REAL_ID,
    turn_limit: undefined,
    byte_limit: 512 * 1024,
    cursor: undefined,
    direction: undefined,
    format: 'messages',
    projection: 'envelope',
    scope: 'pool',
  });
  assert.deepEqual(findSessionsByPrefix.calls, [], 'an exact uuid never scans the listed index to resolve');
});

test('with nothing near, the not-found message is byte-identical to the legacy text', async () => {
  // The same topology this file's other cases use, so the legacy text is the one already pinned:
  // the hub misses and the one reachable box answers `machine_unreachable`.
  const missDeps = (extra) => sessionDeps({
    readSessionContext: async () => ({ ok: true, source: 'ctm-db', sessions: [], messages: [] }),
    machineRows: () => [{ instanceId: MACHINE_A, displayName: 'Box A', health: 'reachable', enabled: true }],
    forward: async () => ({ ok: false, code: 'machine_unreachable' }),
    ...extra,
  });
  const legacy = `no session ${UNRELATED_ID} on Hub Box (miss), Box A (unreachable)`;

  const withEmptyFinder = createSessionReadOp(missDeps({ findSessionsByPrefix: parityListedFinder([]) }));
  await assert.rejects(() => withEmptyFinder.run({ ref: UNRELATED_ID }, {}), (error) => {
    assert.equal(error.code, 'session_not_found');
    assert.equal(error.message, legacy);
    return true;
  });

  // The default dep (the real catalog scan, nothing listed) must produce the same bytes.
  catalog._resetForTests();
  const withDefault = createSessionReadOp(missDeps());
  await assert.rejects(() => withDefault.run({ ref: UNRELATED_ID }, {}), (error) => {
    assert.equal(error.code, 'session_not_found');
    assert.equal(error.message, legacy);
    return true;
  });
});

// ---------------------------------------------------------------------------------------------
// resolveSessionRef / parseSessionRef — module contract
// ---------------------------------------------------------------------------------------------

test('resolveSessionRef: exact -> prefix -> invalid, and parseSessionRef is the id-only alias', async () => {
  const deps = sessionDeps({ findSessionsByPrefix: parityListedFinder([{ id: REAL_ID, title: 'parity', machineInstanceId: MACHINE_B, machineName: 'Box B' }]) });

  assert.deepEqual(resolveSessionRef(REAL_ID, deps), { sessionId: REAL_ID, via: 'exact' });
  assert.deepEqual(resolveSessionRef(`review=${REAL_ID}`, deps), { sessionId: REAL_ID, via: 'exact' });
  assert.deepEqual(resolveSessionRef(`http://localhost:3456/#session=${REAL_ID}`, deps), { sessionId: REAL_ID, via: 'exact' });
  assert.deepEqual(resolveSessionRef(PREFIX, deps), { sessionId: REAL_ID, via: 'prefix' });
  // A dashed partial uuid group is still uuid-shaped, so it is a prefix too.
  assert.deepEqual(resolveSessionRef(`${PREFIX}-0000`, deps), { sessionId: REAL_ID, via: 'prefix' });
  assert.equal(parseSessionRef(REAL_ID), REAL_ID, 'the alias returns the id alone');

  assert.throws(() => resolveSessionRef('0000000', deps), (error) => error.code === 'session_ref_invalid');
});

// ---------------------------------------------------------------------------------------------
// Integration — the real catalog module backs the default dep
// ---------------------------------------------------------------------------------------------

test('(integration): with no injected finder, the default dep scans the real catalog', async () => {
  const deps = parityCatalogDeps({
    machines: [parityMachineRow(MACHINE_B, 'Box B')],
    localRows: [{ id: 'aaaaaaaa-1111-2222-3333-444444444444', title: 'Local' }],
  });
  paritySeedCatalogs({ [MACHINE_B]: [{ id: REAL_ID, title: 'parity' }] }, deps);

  const readSessionContext = readerSpy((args) => parityContextFor(args.session_id, 'parity'));
  // NOTE: no `findSessionsByPrefix` dep — the op's lazy default reaches us into the catalog module.
  const op = createSessionReadOp(sessionDeps({ readSessionContext }));

  const read = await op.run({ ref: PREFIX }, {});
  assert.equal(read.session.id, REAL_ID);
  assert.equal(read.session.title, 'parity');
  assert.deepEqual(readSessionContext.calls.map((call) => call.session_id), [REAL_ID]);
});

// =============================================================================================
// The HUB relay ops.
//
//   Actor=always, target=always, no pair entry -> forwarded via 'trust', no pending row.
//   Target=never -> hub_bridge_denied, forward never called; both always + pair entry 'ask'
//          -> hub_grant_required.
//   Actor=ask -> hub_grant_required with a pending row whose machineName is
//          'Box A → Box B'; a durable `always` on the pair key lets the retry forward.
//   Unknown name -> machine_unknown listing the members; target = caller -> relay_target_is_caller.
//          (an ambiguous name -> machine_ambiguous) drives the same op from tests/machine-labels.test.js:
//          this file sits exactly on the 1500-line cap (lint/file-size.config.json).
//   A forward failure -> machine_unreachable naming the target, and the inner op NEVER runs on
//          the hub (a spy on the relay's runLocalOp seam AND on the real `exec` op).
//   Forward status 404 -> relay_unsupported naming the target.
//   relay.exec with args.timeout_ms = 100000 -> the forward's deps.timeoutMs is 105000.
//   The target IS the hub -> the inner op runs through runLocalOp with via 'relay:self'.
//
// Hermetic: the access module runs against a temp data dir (no server, no port) and every transport
// is injected. Nothing below opens a socket, a registry, or the live trust file.
// =============================================================================================

const hubBridgeAccess = require('../lib/hub-bridge-access');
const { createRelayOp } = require('../lib/hub-bridge-ops');

const RELAY_ACTOR_ID = 'ctm-box-a';
const RELAY_TARGET_ID = 'ctm-laptop-b-local-3456';
const RELAY_HUB_ID = 'ctm-hub-instance-1';
const RELAY_PAIR = 'ctm-box-a->ctm-laptop-b-local-3456';
const CALL_CTX = { machineInstanceId: RELAY_ACTOR_ID, callerSessionId: 'caller-session-1' };
// The hub's registry, as the relay resolves against it: the caller AND the target are both members.
const RELAY_ROWS = [
  { instanceId: RELAY_ACTOR_ID, displayName: 'Box A', enabled: true },
  { instanceId: RELAY_TARGET_ID, displayName: 'Box B', enabled: true },
];

let relayRoot = '';

/** The relay op's injected deps: a recording forward, a recording local-run seam, a fixed registry. */
function relayDeps(overrides = {}) {
  const forwardCalls = [];
  const runLocalCalls = [];
  const forward = async (request) => {
    forwardCalls.push(request);
    return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ran: 'on-target' } }) };
  };
  forward.calls = forwardCalls;
  const runLocalOp = async (op, args, ctx) => {
    runLocalCalls.push({ op, args, ctx });
    return { ok: true, result: { ran: 'locally' } };
  };
  runLocalOp.calls = runLocalCalls;
  return {
    machineRows: () => RELAY_ROWS,
    selfInstanceId: () => RELAY_HUB_ID,
    forward,
    runLocalOp,
    access: hubBridgeAccess,
    ...overrides,
  };
}

/** Write the trust file the relay decision reads (mode 0600, temp dir). */
function setRelayTrust(machines, def = 'ask') {
  return hubBridgeAccess.writeTrust({ default: def, machines });
}

test.before(() => {
  relayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-relay-'));
});

test.after(() => {
  hubBridgeAccess._resetForTests();
  if (relayRoot) fs.rmSync(relayRoot, { recursive: true, force: true });
});

test.beforeEach(() => {
  fs.rmSync(path.join(relayRoot, hubBridgeAccess.TRUST_FILE), { force: true });
  hubBridgeAccess._resetForTests();
  hubBridgeAccess.configure({ dataDir: relayRoot, now: () => 1_700_000_000_000, randomUUID: () => `pending-${Math.random()}` });
});

test('actor=always + target=always, no pair entry -> forwarded via trust, no pending row', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  assert.deepEqual(hubBridgeAccess.decideRelay({
    actorId: RELAY_ACTOR_ID,
    actorName: 'Box A',
    targetId: RELAY_TARGET_ID,
    targetName: 'Box B',
    callerSessionId: CALL_CTX.callerSessionId,
    tier: 'exec',
    op: 'relay.exec',
    args: {},
  }), { allow: true, via: 'trust' });

  const result = await op.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX);
  assert.deepEqual(result, { ran: 'on-target' });
  assert.equal(deps.forward.calls.length, 1, 'exactly one forward');
  assert.equal(op.tier, 'exec');
  assert.deepEqual(hubBridgeAccess.listPending(), [], 'a trusted pair creates no ask');
});

test('the target resolves by instance id (exact) and by display name (case-insensitive)', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });
  for (const target of [RELAY_TARGET_ID, 'Box B', 'box b', '  Box B  ']) {
    const deps = relayDeps();
    const op = createRelayOp('fs.list', 'read', deps);
    await op.run({ target, args: { path: '/tmp' } }, CALL_CTX);
    assert.equal(deps.forward.calls.length, 1, `target ${JSON.stringify(target)} resolves`);
    assert.equal(deps.forward.calls[0].machine.instanceId, RELAY_TARGET_ID);
  }
});

test('a `never` on the target denies the pair, and the forward is never called', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'never' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'hub_bridge_denied');
    assert.equal(error.tier, 'exec');
    return true;
  });
  assert.equal(deps.forward.calls.length, 0, 'a denied relay is never forwarded');
  assert.deepEqual(hubBridgeAccess.listPending(), [], 'a `never` creates no ask');
});

test('both members always but the pair entry is `ask` -> hub_grant_required', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always', [RELAY_PAIR]: 'ask' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'hub_grant_required');
    assert.equal(error.tier, 'exec');
    assert.ok(error.pendingId, 'the refusal names the pending row');
    return true;
  });
  assert.equal(deps.forward.calls.length, 0);
  assert.equal(hubBridgeAccess.listPending()[0].machineName, 'Box A → Box B');
});

test('actor=ask asks for the PAIR; granting `always` on the pair key lets the retry forward', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'ask', [RELAY_TARGET_ID]: 'ask' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'hub_grant_required');
    assert.equal(error.tier, 'exec');
    return true;
  });
  const pending = hubBridgeAccess.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].machineId, RELAY_PAIR, 'the ask is keyed by the pair');
  assert.equal(pending[0].machineName, 'Box A → Box B');
  assert.equal(pending[0].op, 'relay.exec');
  assert.equal(deps.forward.calls.length, 0);

  // The toolbar's "Always allow" writes the pair key; the retry then forwards with no new ask.
  await setRelayTrust({ [RELAY_PAIR]: 'always' });
  const result = await op.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX);
  assert.deepEqual(result, { ran: 'on-target' });
  assert.equal(deps.forward.calls.length, 1);
  assert.deepEqual(hubBridgeAccess.listPending(), [], 'the pair grant cleared the ask');
});

test('an unknown target is machine_unknown naming every member; the caller is relay_target_is_caller', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });
  const deps = relayDeps();
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: 'No Such Box', args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'machine_unknown');
    assert.ok(error.message.includes("no pool member matches 'No Such Box'"), error.message);
    assert.ok(error.message.includes('Box A') && error.message.includes('Box B'), 'every member is named');
    return true;
  });
  // An empty target is a malformed call, not a lookup miss.
  await assert.rejects(() => op.run({ args: { command: 'hostname' } }, CALL_CTX), (error) => error.code === 'bad_request');
  await assert.rejects(() => op.run({ target: '   ', args: {} }, CALL_CTX), (error) => error.code === 'bad_request');

  await assert.rejects(() => op.run({ target: 'Box A', args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'relay_target_is_caller');
    assert.ok(error.message.includes('Box A'), error.message);
    return true;
  });
  assert.equal(deps.forward.calls.length, 0, 'neither a miss nor the caller is forwarded');
  assert.deepEqual(deps.runLocalOp.calls, [], 'and neither runs locally');
});

test('a forward failure -> machine_unreachable naming the target, and the inner op NEVER runs on the hub', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });
  // Register a spy under the REAL op name, so a wrong local run is caught at the registry, not just
  // at the seam the relay happens to use.
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null });
  const hubExecRuns = [];
  hubBridge.registerOp('exec', { tier: 'exec', run: async (args) => { hubExecRuns.push(args); return { ran: 'on-hub' }; } });
  try {
    const deps = relayDeps({ forward: async () => ({ ok: false, code: 'machine_unreachable', error: 'timeout' }) });
    // The relay's local-run seam DELEGATES to the real registry: a fallback would be observable.
    deps.runLocalOp = async (op, args, ctx) => {
      deps.runLocalOp.calls.push({ op, args, ctx });
      return hubBridge.runLocalOp(op, args, ctx);
    };
    deps.runLocalOp.calls = [];
    const op = createRelayOp('exec', 'exec', deps);

    await assert.rejects(() => op.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX), (error) => {
      assert.equal(error.code, 'machine_unreachable');
      assert.ok(error.message.includes('Box B'), 'the refusal names the target');
      assert.ok(error.message.includes('timeout'), 'and carries the transport reason');
      return true;
    });
    assert.deepEqual(deps.runLocalOp.calls, [], 'the hub never runs the inner op for another machine');
    assert.deepEqual(hubExecRuns, [], 'and the real exec op never ran either');
  } finally {
    hubBridge.registerOp('exec', createExecOp());
  }
});

test('a 404 from the target -> relay_unsupported naming the target', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });
  const deps = relayDeps({ forward: async () => ({ ok: true, status: 404, text: 'not found' }) });
  const op = createRelayOp('exec', 'exec', deps);

  await assert.rejects(() => op.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'relay_unsupported');
    assert.ok(error.message.includes('Box B'), error.message);
    return true;
  });
});

test('any other non-2xx, an unreadable body and a named body error all map to their codes', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });

  const fiveHundred = createRelayOp('exec', 'exec', relayDeps({ forward: async () => ({ ok: true, status: 500, text: 'boom' }) }));
  await assert.rejects(() => fiveHundred.run({ target: 'Box B', args: {} }, CALL_CTX), (error) => {
    assert.equal(error.code, 'machine_unreachable');
    assert.ok(error.message.includes('500'), error.message);
    return true;
  });

  const garbage = createRelayOp('exec', 'exec', relayDeps({ forward: async () => ({ ok: true, status: 200, text: '<html>' }) }));
  await assert.rejects(() => garbage.run({ target: 'Box B', args: {} }, CALL_CTX), (error) => error.code === 'machine_unreachable');

  // The TARGET's own veto rides back as the target's named code, unchanged.
  const vetoed = createRelayOp('exec', 'exec', relayDeps({
    forward: async () => ({ ok: true, status: 200, text: JSON.stringify({ ok: false, error: { code: 'relay_denied_by_target', message: 'denied' } }) }),
  }));
  await assert.rejects(() => vetoed.run({ target: 'Box B', args: {} }, CALL_CTX), (error) => {
    assert.equal(error.code, 'relay_denied_by_target');
    assert.equal(error.message, 'denied');
    return true;
  });
});

test('relay.exec passes the inner deadline (plus slack) to the forward, capped at 122 s', async () => {
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });
  const op = createRelayOp('exec', 'exec', relayDeps());

  const deps = relayDeps();
  const withDeadline = createRelayOp('exec', 'exec', deps);
  await withDeadline.run({ target: 'Box B', args: { command: 'sleep 100', timeout_ms: 100000 } }, CALL_CTX);
  assert.equal(deps.forward.calls[0].deps.timeoutMs, 105000, '100 s inner deadline + 5 s slack');

  const cappedDeps = relayDeps();
  const capped = createRelayOp('exec', 'exec', cappedDeps);
  await capped.run({ target: 'Box B', args: { command: 'sleep 1', timeout_ms: 600000 } }, CALL_CTX);
  assert.equal(cappedDeps.forward.calls[0].deps.timeoutMs, 122000, 'never past the lane ceiling');

  const defaultDeps = relayDeps();
  const noDeadline = createRelayOp('exec', 'exec', defaultDeps);
  await noDeadline.run({ target: 'Box B', args: { command: 'hostname' } }, CALL_CTX);
  assert.equal(defaultDeps.forward.calls[0].deps.timeoutMs, 35000, 'no inner deadline -> the 30 s default + slack');

  // A read op has no deadline of its own: a flat 30 s.
  const readDeps = relayDeps();
  const readOp = createRelayOp('fs.read', 'read', readDeps);
  await readOp.run({ target: 'Box B', args: { path: '/etc/hosts' } }, CALL_CTX);
  assert.equal(readDeps.forward.calls[0].deps.timeoutMs, 30000);

  assert.equal(op.tier, 'exec');

  // The body contract: v/op/args/actor/via, plus `target` and `via.resolvedVia`.
  const call = readDeps.forward.calls[0];
  assert.equal(call.pathname, '/api/hub-bridge/relay');
  assert.equal(call.method, 'POST');
  assert.deepEqual(JSON.parse(call.body), {
    v: 1,
    op: 'fs.read',
    args: { path: '/etc/hosts' },
    actor: { machineInstanceId: RELAY_ACTOR_ID, machineName: 'Box A', callerSessionId: 'caller-session-1' },
    via: { hubInstanceId: RELAY_HUB_ID, resolvedVia: 'display' },
    target: RELAY_TARGET_ID,
  });
});

test('a target that IS the hub (by EXACT id) runs the inner op locally with via relay:self', async () => {
  const deps = relayDeps({
    machineRows: () => [...RELAY_ROWS, { instanceId: RELAY_HUB_ID, displayName: 'Hub Laptop', enabled: true }],
  });
  const op = createRelayOp('exec', 'exec', deps);

  const result = await op.run({ target: RELAY_HUB_ID, args: { command: 'hostname' } }, CALL_CTX);
  assert.deepEqual(result, { ran: 'locally' });
  assert.equal(deps.forward.calls.length, 0, 'the hub never forwards to itself');
  assert.equal(deps.runLocalOp.calls.length, 1);
  assert.equal(deps.runLocalOp.calls[0].op, 'exec');
  assert.deepEqual(deps.runLocalOp.calls[0].args, { command: 'hostname' });
  assert.equal(deps.runLocalOp.calls[0].ctx.via, 'relay:self');
  assert.equal(deps.runLocalOp.calls[0].ctx.machineInstanceId, `${RELAY_ACTOR_ID}#relay-self`, 'a separate in-flight frame');

  // A local refusal rides back as its own named code.
  const refused = createRelayOp('exec', 'exec', relayDeps({
    machineRows: () => [...RELAY_ROWS, { instanceId: RELAY_HUB_ID, displayName: 'Hub Laptop', enabled: true }],
    runLocalOp: async () => ({ ok: false, error: { code: 'cwd_not_found', message: 'cwd does not exist: /nope' } }),
  }));
  await assert.rejects(() => refused.run({ target: RELAY_HUB_ID, args: { command: 'true' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'cwd_not_found');
    assert.equal(error.message, 'cwd does not exist: /nope');
    return true;
  });
});

test('registerRelayOps registers relay.exec (exec), relay.fs.read/relay.fs.list/relay.machine.state (read) and relay.fs.put (exec)', () => {
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null });
  const { registerRelayOps } = require('../lib/hub-bridge-ops');
  registerRelayOps(hubBridge, relayDeps());
  const names = hubBridge.listOps().filter((name) => name.startsWith('relay.'));
  assert.deepEqual(names, ['relay.exec', 'relay.fs.list', 'relay.fs.put', 'relay.fs.read', 'relay.landing.forward', 'relay.machine.diagnostics', 'relay.machine.state', 'relay.population.directory_announce', 'relay.population.directory_read', 'relay.population.interest', 'relay.population.member_read', 'relay.presence.read', 'relay.session.read', 'relay.session_index.transfer', 'relay.setup', 'relay.setup_state']); // + pool-wide-memory (tier none, machine-scoped), session.read (tier none), machine.diagnostics (tier read); session-index (tier none, machine-scoped); owner-presence (tier read)
});

// =============================================================================================
// The hub's
// `session.owner` — "where does this session run, and is it live?" — from the hub's OWN directory
// only: a session of its own first, then the union a box cannot read for itself (forwarded
// create > live catalog > sync mirror). One read, tier 'none', never relayed.
// =============================================================================================

/** The owner op's deps: no DB, no socket — a session map, an identity and the directory readers. */
function ownerDeps(overrides = {}) {
  return { localSession: () => null, localIdentity: () => HUB_MACHINE, ...overrides };
}

test('session.owner answers self for a session this hub holds, live, with no directory read', async () => {
  const mirrorCalls = [];
  const op = createSessionOwnerOp(ownerDeps({
    localSession: (id) => (id === LOCAL_ID ? { id: LOCAL_ID, status: 'live' } : null),
    getMirrorSessionMachine: (id) => { mirrorCalls.push(id); return null; },
  }));
  assert.deepEqual(await op.run({ session_id: LOCAL_ID }), {
    found: true, machine_id: HUB_MACHINE.instanceId, machine_name: 'Hub Box', status: 'live', source: 'self',
  });
  assert.deepEqual(mirrorCalls, [], 'a hub-owned session never consults the directory');
  // An ended own session is 'exited' through the flat spelling and through the projection alike.
  const flat = createSessionOwnerOp(ownerDeps({ localSession: () => ({ id: LOCAL_ID, status: 'closed' }) }));
  assert.equal((await flat.run({ session_id: LOCAL_ID })).status, 'exited');
  const lifecycle = createSessionOwnerOp(ownerDeps({ localSession: () => ({ id: LOCAL_ID, _lifecycleState: 'exited' }) }));
  assert.equal((await lifecycle.run({ session_id: LOCAL_ID })).status, 'exited');
});

test('session.owner maps the directory union — catalog live/exited, create, sync-mirror parked', async () => {
  const opFor = (source, row) => createSessionOwnerOp(ownerDeps({
    getMirrorSessionMachine: () => ({ machineInstanceId: BOX_B, machineName: 'Box A', source }),
    mirrorRowFor: () => row,
  }));
  const statusOf = async (source, row) => (await opFor(source, row).run({ session_id: MIRROR_ID })).status;
  assert.deepEqual(await opFor('catalog', { status: 'live' }).run({ session_id: MIRROR_ID }), {
    found: true, machine_id: BOX_B, machine_name: 'Box A', status: 'live', source: 'catalog',
  });
  // A catalog row that is NOT there is not proof of life; a just-forwarded create that has not
  // listed yet is. An at-rest mirror is parked whatever its row says.
  assert.equal(await statusOf('catalog', { status: 'exited' }), 'exited');
  assert.equal(await statusOf('catalog', { lifecycleState: 'closed' }), 'exited');
  assert.equal(await statusOf('catalog', null), 'exited');
  assert.equal(await statusOf('create', null), 'live');
  assert.equal(await statusOf('sync-mirror', { status: 'live' }), 'parked');
  assert.equal(await statusOf('sync-mirror', null), 'parked');
});

test('session.owner is found:false for an id neither this hub nor any directory knows', async () => {
  assert.deepEqual(await createSessionOwnerOp(ownerDeps({ getMirrorSessionMachine: () => null })).run({ session_id: UNKNOWN_ID }), { found: false });
});

test('session.owner reduces a hub-link URL ref to its id before any directory read', async () => {
  const seen = [];
  const op = createSessionOwnerOp(ownerDeps({
    getMirrorSessionMachine: (id) => { seen.push(id); return { machineInstanceId: BOX_B, machineName: 'Box A', source: 'catalog' }; },
    mirrorRowFor: () => ({ status: 'live' }),
  }));
  const answer = await op.run({ session_id: `http://localhost:3456/index.html#session=${MIRROR_ID}` }, { machineInstanceId: BOX_A });
  assert.equal(answer.machine_id, BOX_B);
  assert.deepEqual(seen, [MIRROR_ID], 'the URL is reduced to the id before any directory read');
});

test('session.owner is a tier-none read, registered beside session.read and never relayed', () => {
  const registry = new Map();
  registerSessionOps({ registerOp: (name, def) => registry.set(name, def) }, { getMirrorSessionMachine: () => null });
  const op = registry.get('session.owner');
  assert.ok(op, 'session.owner is installed by registerSessionOps');
  assert.equal(op.tier, 'none');
  assert.equal(typeof op.run, 'function');
  assert.equal(hubBridge.RELAYABLE_OPS.includes('session.owner'), false, 'asked OF the hub, never forwarded');
});

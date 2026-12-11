'use strict';

// @test-inputs: ../server.js ../server/

//   * Through the REAL fan-out (lib/broadcast-serialize.js `_frameForClient`) with fake
//     sockets: a socket that declared `sessions-delta` gets the delta, a socket that did not (or
//     declared something else) gets the byte-identical full list, and the delta reconstructs the
//     same rows the full list carries.
//   * A stale or cleared cursor (a client that missed a frame, or one whose frame the
//     admission path dropped) gets the full list, and the next frame — its cursor now naming the
//     delivered sequence — resumes as a delta.
//   * Through lib/remote-machine-link.js's real upstream frame handler: the hub's catalog
//     (`_deliverSessionList`) sees FULL rows after a delta, and a gap sends exactly one `list`.
//
// The op stub below is the real worker op (`buildListPayloads` + `encodeResult`); the tests pin the
// fan-out, not the op (tests/session-list-delta.test.js owns the op).

const test = require('node:test');
const assert = require('node:assert/strict');

const { createBroadcastPayloadSerializer, serializeSessionListEnvelope } = require('../lib/broadcast-serialize');
const { buildListPayloads, encodeResult } = require('../lib/session-list-delta');
const client = require('../public/js/core/session-list-delta-client');
const { ADMISSION_RESULTS } = require('../lib/ws-send-admission');

const CAP = 'sessions-delta';
const breaker = () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} });

function fanout(extra = {}) {
  const sent = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({
      __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
    }),
    createBreaker: breaker,
    runSyncProbed: () => { throw new Error('the fan-out path must never touch main'); },
    wsSend: (clientWs, payload) => {
      const result = clientWs.admission === undefined ? ADMISSION_RESULTS.SENT : clientWs.admission;
      sent.push({ client: clientWs, raw: payload, result });
      return result;
    },
    ...extra,
  });
  const received = (clientWs, type, listSeq) => sent
    .filter(entry => entry.client === clientWs && entry.result === ADMISSION_RESULTS.SENT)
    .map(entry => JSON.parse(entry.raw))
    .filter(frame => frame.type === type && (listSeq === undefined || frame.listSeq === listSeq));
  return { serializer, sent, received };
}

const capableSocket = () => ({ readyState: 1, ctmCaps: new Set([CAP]) });
const plainSocket = () => ({ readyState: 1 });
const otherCapsSocket = () => ({ readyState: 1, ctmCaps: new Set(['tunnel-deflate']) });
const options = (key) => ({ fresh: false, elideNoop: true, sourceSessions: [{ _lightPayloadMemo: { key } }], isMemoBypass: () => false });

test('only a socket that declared the capability gets `sessions-delta`; everyone else gets the full list', async () => {
  const h = fanout();
  const capable = capableSocket();
  const plain = plainSocket();
  const other = otherCapsSocket();
  const clients = [capable, plain, other];

  const first = { type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] };
  assert.equal((await h.serializer.broadcast(first, clients, options('one'))).disposition, 'delivered');

  // No base exists yet, so the very first frame is a full list for everybody — that is what seeds
  // each client's cursor.
  for (const socket of clients) {
    const [frame] = h.received(socket, 'sessions');
    assert.ok(frame, 'the first frame is a full list');
    assert.equal(frame.listSeq, 1);
    assert.deepEqual(frame.sessions, first.sessions);
    assert.equal(socket._sessionsListSeq, 1, 'the cursor is set to the sequence the socket was handed');
  }

  const second = { type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A2' }, { id: 'c', title: 'C' }] };
  assert.equal((await h.serializer.broadcast(second, clients, options('two'))).disposition, 'delivered');

  const [delta] = h.received(capable, 'sessions-delta');
  assert.ok(delta, 'the capable socket gets the delta');
  assert.equal(delta.baseSeq, 1);
  assert.equal(delta.listSeq, 2);
  // `a` existed at seq 1 and changed, so it travels as a patch of its changed path; `c`
  // is new, so it travels whole. `upsert` and `patch` never name the same id.
  assert.deepEqual({ patch: delta.patch, upsert: delta.upsert, remove: delta.remove, order: delta.order }, {
    patch: [{ id: 'a', set: [[['title'], 'A2']], unset: [] }],
    upsert: [{ id: 'c', title: 'C' }], remove: ['b'], order: ['a', 'c'],
  });

  for (const socket of [plain, other]) {
    const [frame] = h.received(socket, 'sessions', 2);
    assert.ok(frame, 'a socket without the capability gets the full list');
    assert.equal(frame.type, 'sessions');
    assert.deepEqual(frame.sessions, second.sessions, 'and it is the complete row set');
    assert.equal(frame.listSeq, 2);
    // Byte-identical to the payload plus the appended `listSeq`: that is the whole promise
    // to prompts.html, the phone app, old hubs and old pages.
    const raw = h.sent.find(entry => entry.client === socket && JSON.parse(entry.raw).listSeq === 2).raw;
    assert.equal(raw, serializeSessionListEnvelope({ ...second, listSeq: 2 }),
      'the incapable socket\'s bytes are the serializer\'s own envelope, `listSeq` last');
  }

  // The reconstruction the capable client performs is the same rows the plain client was handed.
  const applied = client.applyDelta(client.createState(h.received(capable, 'sessions')[0]), delta);
  assert.deepEqual(applied.rows, h.received(plain, 'sessions', 2)[0].sessions);
  assert.equal(capable._sessionsListSeq, 2, 'the delta advances the cursor exactly like a full list');

});

test('on a large list, a one-row change travels as a fraction of the full payload', async () => {
  const h = fanout();
  const capable = capableSocket();
  const plain = plainSocket();
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}`, title: `Session ${i}`, state: 'idle' }));
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: rows }, [capable, plain], options('big-1'));
  const changed = rows.map((row, i) => (i === 77 ? { ...row, title: 'Session 77 (renamed)' } : row));
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: changed }, [capable, plain], options('big-2'));

  const deltaRaw = h.sent.find(entry => entry.client === capable && JSON.parse(entry.raw).type === 'sessions-delta').raw;
  const fullRaw = h.sent.find(entry => entry.client === plain && JSON.parse(entry.raw).listSeq === 2).raw;
  // ~5x on 200 rows; the delta's own floor is the `order` id list, which is why the win grows with
  // row size and shrinks with nothing but the count of ids.
  assert.ok(deltaRaw.length * 4 < fullRaw.length, `delta ${deltaRaw.length}B should be a fraction of full ${fullRaw.length}B`);
  // The moved row travels as the single path that moved, not as a whole row.
  assert.deepEqual(JSON.parse(deltaRaw).patch, [{ id: 'row-77', set: [[['title'], 'Session 77 (renamed)']], unset: [] }],
    'and it carries exactly the one path that moved');
  assert.deepEqual(JSON.parse(deltaRaw).upsert, [], 'no row travels whole');
  const applied = client.applyDelta(client.createState(h.received(capable, 'sessions')[0]), JSON.parse(deltaRaw));
  assert.deepEqual(applied.rows, changed, 'still a complete, in-order row set');
});

test('an unchanged frame still produces a legal, empty delta (order only)', async () => {
  const h = fanout();
  const capable = capableSocket();
  const envelope = { type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A' }] };
  await h.serializer.broadcast(envelope, [capable], options('same'));
  // A DIFFERENT elision key with the same rows: the frame is not elided, so the wire sees an
  // unchanged frame — which must still be a legal delta (empty `upsert`/`remove`, complete `order`).
  assert.equal((await h.serializer.broadcast({ ...envelope }, [capable], options('same-again'))).disposition, 'delivered');
  const [delta] = h.received(capable, 'sessions-delta');
  assert.deepEqual({ upsert: delta.upsert, remove: delta.remove, order: delta.order }, { upsert: [], remove: [], order: ['a'] });
  assert.deepEqual(client.applyDelta(client.createState(h.received(capable, 'sessions')[0]), delta).rows, envelope.sessions);
});

// The regression: with the REAL row shape (build-time stamps + ages), a
// broadcast that changed nothing but the clock used to re-send every row — a delta was 18,302 B
// against an 18,436 B full list. Through the real fan-out and the real serializer clock seam, it must
// now travel as `upsert: []`, and the client's re-projected rows must be exactly the rows the server
// rebuilt at that clock.
test('a broadcast that only advanced the clock sends no row body, and the client lands exactly on the rebuilt rows', async () => {
  let clock = 1_700_000_000_000;
  const h = fanout({ now: () => clock });
  const capable = capableSocket();
  const eventAt = { a: clock - 60_000, b: clock - 120_000 };
  const build = (facts = {}) => ['a', 'b'].map((id) => ({
    id,
    title: facts[id] || `Session ${id}`,
    liveStatusAt: clock,
    phaseAt: clock,
    verdictAt: clock,
    runtimeWork: { updatedAt: clock, running: 0 },
    runtime_work: { updatedAt: clock, running: 0 },
    evidenceAges: { agentEvidence: clock - eventAt[id], agentOutput: clock - eventAt[id] - 7 },
  }));

  const first = build();
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: first }, [capable], options('clock-1'));
  const held = h.received(capable, 'sessions')[0];
  assert.equal(held.listSeq, 1);
  assert.equal(held.asOf, undefined, 'the full payload is unchanged: `asOf` rides the delta only');

  // Four seconds later: same facts, new clock, every stamp and age moved.
  clock += 4_000;
  const rebuilt = build();
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: rebuilt }, [capable], options('clock-2'));

  const [delta] = h.received(capable, 'sessions-delta');
  assert.ok(delta, 'the capable socket gets the delta');
  assert.equal(delta.asOf, clock, 'the delta names the serializer\'s own clock');
  assert.deepEqual({ upsert: delta.upsert, remove: delta.remove, order: delta.order }, { upsert: [], remove: [], order: ['a', 'b'] },
    'the clock moved and nothing else did, so no row body is re-sent');
  assert.deepEqual(client.applyDelta(client.createState(held), delta).rows, rebuilt,
    'and the client reconstructs exactly the rows the server built at that clock');
  // The bytes say it too: the whole delta is a fraction of one row, let alone the list.
  const deltaRaw = h.sent.find(entry => entry.client === capable && JSON.parse(entry.raw).type === 'sessions-delta').raw;
  assert.ok(deltaRaw.length < JSON.stringify(rebuilt[0]).length, `delta ${deltaRaw.length}B is smaller than one row`);

  // A real fact change still travels — the projection hides the clock, never the facts.
  // It travels as the one path that moved, and a page that replayed every frame the capable socket
  // was handed lands exactly on the rebuilt rows.
  clock += 1_000;
  const renamed = build({ b: 'Session b (renamed)' });
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: renamed }, [capable], options('clock-3'));
  const [changed] = h.received(capable, 'sessions-delta', 3);
  assert.deepEqual(changed.upsert, [], 'no row travels whole');
  assert.deepEqual(changed.patch, [{ id: 'b', set: [[['title'], 'Session b (renamed)']], unset: [] }],
    'only the row whose facts moved is patched, and only on the path that moved');
  let cursor = null;
  let replayed = null;
  for (const entry of h.sent.filter(item => item.client === capable && item.result === ADMISSION_RESULTS.SENT)) {
    replayed = client.resolveFrame(cursor, JSON.parse(entry.raw), () => { throw new Error('a contiguous fan-out never asks for a resync'); });
    assert.ok(replayed.message, 'a contiguous fan-out never drops a frame');
    cursor = replayed.state;
  }
  assert.deepEqual(replayed.message.sessions, renamed, 'the patched client lands exactly on the rebuilt rows');
});

test('a stale cursor gets the full list, and the client resumes deltas on the next frame', async () => {
  const h = fanout();
  const capable = capableSocket();

  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'v1' }] }, [capable], options('v1'));
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'v2' }] }, [capable], options('v2'));
  assert.equal(capable._sessionsListSeq, 2);
  assert.equal(h.received(capable, 'sessions-delta').length, 1, 'v2 was a delta on top of v1');

  // The client never applied seq 2 (its tab was backgrounded / the frame was lost): its cursor still
  // names seq 1, so the next frame cannot be a delta for it.
  capable._sessionsListSeq = 1;
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'v3' }] }, [capable], options('v3'));
  const full = h.received(capable, 'sessions', 3);
  assert.equal(full.length, 1, 'a stale cursor gets the full list instead of an unappliable delta');
  assert.deepEqual(full[0].sessions, [{ id: 'a', title: 'v3' }]);
  assert.equal(capable._sessionsListSeq, 3, 'and the cursor is re-seeded from that full list');

  // Its cursor now names the delivered sequence again, so the next frame resumes as a delta.
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'v4' }] }, [capable], options('v4'));
  const [delta] = h.received(capable, 'sessions-delta', 4);
  assert.equal(delta.baseSeq, 3);
  assert.deepEqual(client.applyDelta(client.createState(full[0]), delta).rows, [{ id: 'a', title: 'v4' }]);
});

test('a cursor cleared by a dropped admission gets the full list on the retained retry', async () => {
  const h = fanout();
  const capable = capableSocket();
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'v1' }] }, [capable], options('v1'));
  assert.equal(capable._sessionsListSeq, 1);

  capable.admission = ADMISSION_RESULTS.DROPPED_BACKPRESSURE;
  const refused = await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'v2' }] }, [capable], options('v2'));
  assert.equal(refused.disposition, 'undelivered');
  assert.equal(capable._sessionsListSeq, null, 'a dropped frame clears the cursor: this socket holds no sequence');
  assert.equal(h.received(capable, 'sessions-delta').length, 0, 'a dropped delta is never counted as delivered');

  capable.admission = ADMISSION_RESULTS.SENT;
  const retried = await h.serializer.retryRetained([capable]);
  assert.equal(retried.disposition, 'delivered');
  const full = h.received(capable, 'sessions');
  assert.equal(full.length, 2, 'v1 and the retry are the two full lists this socket was handed');
  assert.deepEqual(full[1].sessions, [{ id: 'a', title: 'v2' }]);
  assert.equal(capable._sessionsListSeq, 3, 'the retry advances its own sequence');
  assert.equal(h.received(capable, 'sessions-delta').length, 0, 'the retry is a full list, never a delta on a cursor nobody holds');
  assert.deepEqual(h.serializer.getStats(), { sent: 2, skipped: 1, mainFallback: 0, superseded: 0 });
});

// ---------------------------------------------------------------------------------------------
// The hub link's real upstream frame handler
// ---------------------------------------------------------------------------------------------

const link = require('../lib/remote-machine-link');
const { FakeBoxSocket, makeDeps, readyLink, BOX } = require('./helpers/remote-machine-link-fixtures');

function linkHarness() {
  FakeBoxSocket.reset();
  link._resetForTests();
  const seen = [];
  const h = makeDeps({ onSessionList: (l, rows) => seen.push({ link: l, rows }) });
  const { link: boxLink, socket } = readyLink(h);
  return { h, boxLink, socket, seen, lists: () => socket.sent.filter(frame => frame.type === 'list') };
}

test('the CONTROL peer link declares the capability on the dial; a viewer link does not', () => {
  const h = makeDeps();
  FakeBoxSocket.reset();
  link._resetForTests();
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const ctx = require('./helpers/remote-machine-link-fixtures').fakeCtx('viewer');
  link.interceptRelay(ctx.ctx, { type: 'attach', id: 's1' }, h.deps);
  const viewer = FakeBoxSocket.last();
  assert.equal(viewer.options.headers['x-ctm-peer-link'], 'viewer');
  assert.equal(viewer.options.headers['x-ctm-caps'], undefined, 'a viewer link carries one session, not the catalog');

  const control = link.openLink(BOX, h.deps);
  assert.equal(control.kind, 'control');
  const socket = FakeBoxSocket.last();
  assert.equal(socket.options.headers['x-ctm-peer-link'], 'control');
  assert.equal(socket.options.headers['x-ctm-caps'], 'sessions-delta', 'the catalog link declares the capability');
  assert.deepEqual({ ...socket.options.headers },
    { ...viewer.options.headers, 'x-ctm-peer-link': 'control', 'x-ctm-caps': 'sessions-delta' },
    'the control dial is exactly the viewer dial plus the role and the capability: one dial, one declaration');
  link._resetForTests();
});

test('`_deliverSessionList` sees FULL rows after a delta, and a gap asks for exactly one `list`', () => {
  const { boxLink, socket, seen, lists } = linkHarness();
  const one = { id: 's1', title: 'One', state: 'idle' };
  const two = { id: 's2', title: 'Two', state: 'running' };

  socket.frame({ type: 'sessions', restoring: false, sessions: [one, two], listSeq: 1 });
  assert.deepEqual(seen[0].rows, [one, two], 'the box\'s full list reaches the catalog verbatim');
  assert.equal(boxLink.lastSessions.frame.type, 'sessions');

  // A delta: the catalog must never see a partial row set.
  socket.frame({
    type: 'sessions-delta', restoring: true, listSeq: 2, baseSeq: 1,
    upsert: [{ ...two, title: 'Two (renamed)' }], remove: ['s1'], order: ['s2'],
  });
  assert.equal(seen.length, 2, 'the delta IS delivered — as a full row set');
  assert.deepEqual(seen[1].rows, [{ ...two, title: 'Two (renamed)' }]);
  assert.equal(boxLink.lastSessions.frame.type, 'sessions', 'the catalog records a `sessions` frame, never a delta');
  assert.equal(lists().length, 0, 'a delta that applied asks for nothing');

  // A gap: the delta names a base this link never held.
  socket.frame({ type: 'sessions-delta', restoring: true, listSeq: 9, baseSeq: 8, upsert: [], remove: [], order: [] });
  assert.equal(lists().length, 1, 'a gap sends exactly one `list`');
  assert.deepEqual(lists()[0], { type: 'list' });
  assert.equal(seen.length, 2, 'and nothing reaches the catalog from the gapped frame');
  assert.equal(boxLink.lastSessions.frame.type, 'sessions');

  // The box answers with a full list (a solicited reply is also a full frame): the cursor re-seeds,
  // and the next delta applies again.
  const three = { id: 's3', title: 'Three' };
  socket.frame({ type: 'sessions', restoring: false, sessions: [two, three], listSeq: 10 });
  assert.deepEqual(seen[2].rows, [two, three]);
  socket.frame({
    type: 'sessions-delta', restoring: false, listSeq: 11, baseSeq: 10,
    upsert: [three], remove: [], order: ['s3', 's2'],
  });
  assert.deepEqual(seen[3].rows, [three, two], 'order comes from the delta');
  assert.equal(lists().length, 1, 'no further `list` was needed');
  link._resetForTests();
});

test('a delta arriving before any full frame is a gap, and never a partial catalog', () => {
  const { socket, seen, lists } = linkHarness();
  socket.frame({
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1,
    upsert: [{ id: 's1', title: 'One' }], remove: [], order: ['s1'],
  });
  assert.equal(seen.length, 0, 'a delta with no base reaches no consumer');
  assert.equal(lists().length, 1, 'the link asks for a complete list instead');
  link._resetForTests();
});

// The hub link is the second consumer of the path patch, through the real
// frame handler — a patched row reaches the catalog as a complete row, and a patch for an id the
// link never held is a gap that asks the box for exactly one `list`.
test('the hub link applies a patch, and one unknown-id patch costs exactly one `list`', () => {
  const { socket, seen, lists } = linkHarness();
  const one = { id: 's1', title: 'One', state: 'idle' };
  const two = { id: 's2', title: 'Two', state: 'running' };
  socket.frame({ type: 'sessions', restoring: false, sessions: [one, two], listSeq: 1 });
  assert.deepEqual(seen[0].rows, [one, two]);

  const patched = { ...two, title: 'Two (patched)' };
  socket.frame({
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, asOf: 5_000,
    patch: [{ id: 's2', set: [[['title'], 'Two (patched)']], unset: [] }], upsert: [], remove: [], order: ['s1', 's2'],
  });
  assert.deepEqual(seen[1].rows, [one, patched], 'the catalog sees the patched row as a complete row');
  assert.equal(lists().length, 0, 'a patch that applied asks for nothing');

  // The same burst as the page's: five frames, each patching an id the link never held.
  const unknown = (i) => ({
    type: 'sessions-delta', restoring: false, listSeq: 3 + i, baseSeq: 2 + i, asOf: 6_000,
    patch: [{ id: `nope-${i}`, set: [[['title'], 'x']], unset: [] }], upsert: [], remove: [], order: ['s1', 's2'],
  });
  for (let i = 0; i < 5; i += 1) {
    socket.frame(unknown(i));
    assert.equal(seen.length, 2, `hub patch frame ${i} of the burst reached no consumer`);
  }
  assert.equal(lists().length, 1, 'the whole burst costs the hub exactly one `list`');
  link._resetForTests();
});

// The hub's catalog is the second consumer of the shared core, so a box's delta must
// reach `_deliverSessionList` with its rows projected onto the delta's `asOf` too — a box that
// advanced its clock must not leave the hub rendering stale ages.
test('the hub catalog receives re-projected rows, exactly as a box-side page would', () => {
  const { socket, seen, lists } = linkHarness();
  const projected = (id, clock, event, extra = {}) => ({
    id, title: `Session ${id}`, liveStatusAt: clock, phaseAt: clock, verdictAt: clock,
    runtimeWork: { updatedAt: clock }, runtime_work: { updatedAt: clock },
    evidenceAges: { agentEvidence: clock - event },
    ...extra,
  });
  socket.frame({ type: 'sessions', restoring: false, listSeq: 1, sessions: [projected('s1', 10_000, 1_000), projected('s2', 10_000, 2_000)] });
  assert.deepEqual(seen[0].rows, [projected('s1', 10_000, 1_000), projected('s2', 10_000, 2_000)]);

  socket.frame({
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, asOf: 13_000,
    upsert: [projected('s1', 13_000, 1_000, { title: 'renamed' })], remove: [], order: ['s2', 's1'],
  });
  assert.deepEqual(seen[1].rows,
    [projected('s2', 13_000, 2_000), projected('s1', 13_000, 1_000, { title: 'renamed' })],
    'the hub catalog sees full rows at the delta\'s clock, never a row stuck at the previous frame\'s');
  assert.equal(lists().length, 0, 'a delta that applied asks for nothing');
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The PEER catalog stream is its own serializer instance — its frames carry the
// provider identity on the full payload AND the delta, and its sequence is independent of the
// browser stream (a solicited peer reply never advances the browser stream behind other clients).
// ---------------------------------------------------------------------------------------------
function peerStream() {
  const sent = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({
      __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
    }),
    createBreaker: breaker,
    runSyncProbed: () => { throw new Error('the fan-out path must never touch main'); },
    wsSend: (clientWs, payload) => { sent.push({ client: clientWs, raw: payload }); return ADMISSION_RESULTS.SENT; },
    coalesceKey: 'peer-catalog-broadcast',
  });
  return { serializer, sent };
}

test('owner+epoch ride the full payload AND the delta, and the peer sequence is its own stream', async () => {
  const peer = peerStream();
  const capable = capableSocket();
  const fields = { catalogOwnerInstanceId: 'hub-1', catalogEpoch: 'epoch-abc123' };
  const peerOptions = (key) => ({ fresh: false, elideNoop: true,
    sourceSessions: [{ _lightPayloadMemo: { key } }], isMemoBypass: () => false });

  const first = { type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A' }], ...fields };
  assert.equal((await peer.serializer.broadcast(first, [capable], peerOptions('p1'))).disposition, 'delivered');
  const [full] = peer.sent.map((entry) => JSON.parse(entry.raw));
  assert.equal(full.type, 'sessions');
  assert.equal(full.catalogOwnerInstanceId, 'hub-1', 'the provider identity is on the full payload');
  assert.equal(full.catalogEpoch, 'epoch-abc123');
  assert.equal(full.listSeq, 1, 'the peer stream numbers its own frames');

  const second = { type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A2' }], ...fields };
  assert.equal((await peer.serializer.broadcast(second, [capable], peerOptions('p2'))).disposition, 'delivered');
  const [delta] = peer.sent.map((entry) => JSON.parse(entry.raw)).filter((frame) => frame.type === 'sessions-delta');
  assert.equal(delta.catalogOwnerInstanceId, 'hub-1', 'and on the delta');
  assert.equal(delta.catalogEpoch, 'epoch-abc123');
  assert.equal(delta.baseSeq, 1);
  assert.equal(delta.listSeq, 2);
  assert.deepEqual(client.applyDelta(client.createState(peer.sent.map((entry) => JSON.parse(entry.raw))[0]), delta).rows,
    [{ id: 'a', title: 'A2' }], 'the delta reconstructs the same rows the peer full list carried');

  // Cursor isolation: the browser stream has its own sequence, unaffected by the peer stream.
  const h = fanout();
  const browser = plainSocket();
  await h.serializer.broadcast({ type: 'sessions', restoring: false, sessions: [{ id: 'a' }] }, [browser], options('b1'));
  assert.equal(browser._sessionsListSeq, 1, 'the browser stream keeps its own seq');
  assert.equal(capable._sessionsListSeq, 2, 'and the peer cursor is untouched by the browser frame');
});

// ---------------------------------------------------------------------------------------------
// The owner predicate is STRICT. A padded or over-long id is a different
// identity claim and must REFUSE, never be trimmed into a match; `executionHost*` is not proof of
// CURRENT ownership; every owner/projection fault fails CLOSED without escaping.
// ---------------------------------------------------------------------------------------------
const { createPeerCatalogStream } = require('../lib/peer-catalog-stream');

const strictStream = () => createPeerCatalogStream({
  getInstanceIdentity: () => ({ instanceId: 'hub-1', lineage: new Set() }),
  isSameOwnerLineage: (candidate, current) => candidate === current,
  getOwnershipProjection: (id) => (id === 'own-1' ? { ownerInstanceId: 'hub-1' } : null),
  randomToken: () => 'epoch-abc123',
});

test('a padded/over-long owner refuses; executionHost alone is not current-owner proof', () => {
  const stream = strictStream();
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', currentOwnerInstanceId: 'hub-1' }), true);
  for (const owner of [' hub-1', 'hub-1 ', ' hub-1 ', 'hub\u00a01', 'x'.repeat(161)]) {
    assert.equal(stream.isOwnerLocalRow({ id: 'own-1', currentOwnerInstanceId: owner }), false,
      `refused, not normalised: ${JSON.stringify(owner)}`);
  }
  // executionHost* is deliberately not an owner alias: with no current-owner field, the CACHED
  // ownership projection decides — and a foreign execution host alone is never proof.
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', executionHostInstanceId: 'box-2' }), true,
    'the projection, not the execution host, decides');
  assert.equal(stream.isOwnerLocalRow({ id: 'unknown-9', executionHostInstanceId: 'hub-1' }), false,
    'no projection ⇒ withheld, whatever the execution host says');
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', currentOwnerInstanceId: '' }), true, 'a blank alias falls through to the projection');

  // Faults fail CLOSED and never escape the fan-out.
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', get currentOwnerInstanceId() { throw new Error('boom'); } }), false);
  assert.equal(stream.isOwnerLocalRow({ get id() { throw new Error('boom'); }, executionHostInstanceId: 'hub-1' }), false);
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', currentOwnerInstanceId: { toString: () => 'hub-1' } }), false, 'a non-string is not an id');

  // A padded CURRENT identity refuses every row rather than mapping itself to 'hub-1'.
  const padded = createPeerCatalogStream({
    getInstanceIdentity: () => ({ instanceId: ' hub-1 ', lineage: new Set() }),
    isSameOwnerLineage: () => false, getOwnershipProjection: () => null, randomToken: () => 'epoch-abc123',
  });
  assert.equal(padded.currentOwnerId(), '');
  assert.equal(padded.isOwnerLocalRow({ id: 'own-1', currentOwnerInstanceId: 'hub-1' }), false);
  assert.equal(padded.envelopeFields(), null, 'and nothing may be exported');
});

// ---------------------------------------------------------------------------------------------
// Companion lib/catalog-owner-evidence.js: the PRIVATE raw-owner proof
// decides FIRST. A display-defaulted blank owner is not export proof; an explicit raw owner is; a
// foreign raw owner is refused even when its normalized aliases were rewritten to look local.
// ---------------------------------------------------------------------------------------------
const { rememberCatalogOwnerEvidence, catalogOwnerEvidence } = require('../lib/catalog-owner-evidence');
const Delta = require('../public/js/core/session-list-delta-client');
const Rollup = require('../public/js/client-ws-dispatch-rollup');
const { createClientDiagHandler } = require('../lib/client-diag-handler');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { serverBroadcastSandbox } = require('./helpers/broadcast-serialize-fixtures');
const { peerLinkDropsFrame } = require('../lib/peer-link-frame-policy');
const protocol = require('../protocol/messages');
const parity = require('../lib/broadcast-serialize');
const { projectDirs } = require('../../../tools/lib-repo-layout');

test('tracked raw-owner evidence decides first; an untracked row keeps the strict alias/DI path', () => {
  const displayed = { ownerInstanceId: 'hub-1', currentOwnerInstanceId: 'hub-1' };
  rememberCatalogOwnerEvidence(displayed, { id: 'blank-1' });
  assert.deepEqual(catalogOwnerEvidence(displayed), { ownerInstanceId: null }, 'raw blank ⇒ a KNOWN lack of proof');
  const stream = strictStream();
  assert.equal(stream.isOwnerLocalRow({ id: 'blank-1', ownership: displayed, currentOwnerInstanceId: 'hub-1' }), false,
    'the display default says local; the raw proof says unknown ⇒ withheld');

  const explicit = { ownerInstanceId: 'hub-1' };
  rememberCatalogOwnerEvidence(explicit, { currentOwnerInstanceId: 'hub-1' });
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', ownership: explicit }), true, 'an explicit raw owner is proof');

  const rewritten = { ownerInstanceId: 'hub-1' };
  rememberCatalogOwnerEvidence(rewritten, { currentOwnerInstanceId: 'box-9' });
  assert.equal(stream.isOwnerLocalRow({ id: 'f-1', ownership: rewritten }), false,
    'a foreign raw owner is refused even when the normalized aliases look local');
  assert.equal(stream.isOwnerLocalRow({ id: 'f-1', ownership: rewritten, currentOwnerInstanceId: 'hub-1' }), false,
    'and the row\'s own aliases cannot override tracked evidence');

  // Untracked object ⇒ no record ⇒ the strict alias path decides (then the DI lookup), never a refusal.
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', ownership: { ownerInstanceId: 'hub-1' } }), true);
  assert.equal(stream.isOwnerLocalRow({ id: 'own-1', get ownership() { throw new Error('boom'); } }), false);

  // The DI lookup consults its OWN evidence before its normalized aliases.
  const projected = { ownerInstanceId: 'hub-1' };
  rememberCatalogOwnerEvidence(projected, null);
  const diStream = createPeerCatalogStream({
    getInstanceIdentity: () => ({ instanceId: 'hub-1', lineage: new Set() }),
    isSameOwnerLineage: () => false,
    getOwnershipProjection: () => projected,
    randomToken: () => 'epoch-abc123',
  });
  assert.equal(diStream.isOwnerLocalRow({ id: 'own-1' }), false, 'evidence beats the projection default');
});

// ---------------------------------------------------------------------------------------------
// Moved here wholesale from tests/broadcast-serialize.test.js (the file-size cap): this file already
// owns the real serializer fan-out and the real browser consumer, so the contentless-notification
// regression belongs with it. Only lexical dependencies were rebound — `client` is the consumer the
// block names, `breaker` the same empty breaker — plus the two inventory-options builders it calls,
// kept verbatim (the source test keeps its own copies for its built-row-signature tests).
// ---------------------------------------------------------------------------------------------
const sessionListDeltaClient = client;
const _fanoutBreaker = breaker;

function inventoryOptions(key, fresh = false) {
  return { fresh, elideNoop: true,
    sourceSessions: [{ _lightPayloadMemo: { key } }], isMemoBypass: () => false };
}

function mixedInventoryOptions(bypassRowSignature) {
  const options = {
    fresh: false,
    elideNoop: true,
    sourceSessions: [
      { id: 'memo-1', _lightPayloadMemo: { key: 'memo-1:key' } },
      { id: 'memda-1', type: 'memda' },
    ],
    isMemoBypass: (session) => session.type === 'memda',
  };
  if (bypassRowSignature !== undefined) options.bypassRowSignature = bypassRowSignature;
  return options;
}

// =============================================================================================
// The CONTENTLESS NOTIFICATION.
//
// A flush whose only recipients declared `sessions-poke` must decide "did anything change?" with
// exactly the browser flush's own logic — the same `describeSignature` signature, the same
// no-change elision — but it must never touch the browser frame producer's state. If it shared
// `deliveredSignature`/`listSeq`, or committed a row-hash base, then a phone-only flush with an
// EMPTY catalog (what a phone flush carries: no browser recipient, so no rows) would become the
// base the next browser delta is diffed against — every surviving row would have to travel whole,
// and the frame could no longer name the rows that went away.
// =============================================================================================

function notifySerializer() {
  const sent = [];
  const calls = { offthread: 0, sends: 0 };
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => {
      calls.offthread += 1;
      return onSuccess({ __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)) });
    },
    createBreaker: _fanoutBreaker,
    runSyncProbed: () => { throw new Error('the fan-out path must never touch main'); },
    wsSend: (_client, payload) => { calls.sends += 1; sent.push({ raw: payload }); return ADMISSION_RESULTS.SENT; },
  });
  return { serializer, sent, calls };
}

test('notifyChanged delivers, elides an unchanged repeat, follows extraSignature, and honours reset', () => {
  const { serializer, sent, calls } = notifySerializer();
  const before = { status: serializer.getStatus(), stats: serializer.getStats(), listSeq: serializer.getListSeq() };

  assert.equal(serializer.notifyChanged(inventoryOptions('n-1')).disposition, 'delivered',
    'the first notification has no baseline and is always delivered');
  assert.equal(serializer.notifyChanged(inventoryOptions('n-1')).disposition, 'elided',
    'an unchanged repeat elides against the notification baseline');
  assert.equal(serializer.notifyChanged({ ...inventoryOptions('n-1'), extraSignature: 'box:v2' }).disposition, 'delivered',
    'a moved extraSignature is a real change');
  assert.equal(serializer.notifyChanged({ ...inventoryOptions('n-1'), extraSignature: 'box:v2' }).disposition, 'elided');
  serializer.reset();
  assert.equal(serializer.notifyChanged({ ...inventoryOptions('n-1'), extraSignature: 'box:v2' }).disposition, 'delivered',
    'reset clears the notification baseline, so the next notification is delivered');

  assert.equal(calls.offthread, 0, 'a notification never submits read-pool work');
  assert.equal(calls.sends, 0, 'a notification never sends a frame');
  assert.equal(sent.length, 0);
  assert.deepEqual({ status: serializer.getStatus(), stats: serializer.getStats(), listSeq: serializer.getListSeq() }, before,
    'browser status, stats and listSeq are untouched by every notification');
});

test('a null notification signature (fresh, disabled, unusable bypass row) never false-elides', () => {
  const { serializer, sent, calls } = notifySerializer();

  for (const [label, options] of [
    ['fresh', () => inventoryOptions('a', true)],
    ['elision off', () => ({ fresh: false, elideNoop: false,
      sourceSessions: [{ _lightPayloadMemo: { key: 'a' } }], isMemoBypass: () => false })],
    ['non-array source', () => ({ fresh: false, elideNoop: true, sourceSessions: 'not-an-array', isMemoBypass: () => false })],
    ['unusable bypass row', () => mixedInventoryOptions()],
  ]) {
    assert.equal(serializer.notifyChanged(options()).disposition, 'delivered', `${label}: the first is delivered`);
    assert.equal(serializer.notifyChanged(options()).disposition, 'delivered',
      `${label}: an identical repeat can never false-elide`);
  }

  // A null signature also CLEARS the baseline — it is never "keep the previous one".
  assert.equal(serializer.notifyChanged(inventoryOptions('n')).disposition, 'delivered');
  assert.equal(serializer.notifyChanged(inventoryOptions('n')).disposition, 'elided');
  assert.equal(serializer.notifyChanged(inventoryOptions('n', true)).disposition, 'delivered', 'fresh clears the baseline');
  assert.equal(serializer.notifyChanged(inventoryOptions('n')).disposition, 'delivered',
    'so a comparable notification after it is delivered, never false-elided');

  assert.equal(calls.offthread, 0, 'none of it serialized');
  assert.equal(calls.sends, 0, 'none of it sent');
  assert.equal(sent.length, 0);
});

test('notification-only changes never poison the browser delta base (a deleted row is still removed)', async () => {
  const { serializer, sent, calls } = notifySerializer();
  const capable = { readyState: 1, ctmCaps: new Set(['sessions-delta']) };
  const envelope = (sessions) => ({ type: 'sessions', restoring: false, sessions });
  const rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];

  assert.equal((await serializer.broadcast(envelope(rows), [capable], inventoryOptions('v1'))).disposition, 'delivered');
  const seed = JSON.parse(sent.at(-1).raw);
  assert.equal(seed.type, 'sessions', 'the first browser frame is a full list');
  assert.equal(seed.listSeq, 1, 'and it takes seq 1');
  assert.equal(capable._sessionsListSeq, 1);
  const seqAfterBrowserFrame = serializer.getListSeq();
  const offthreadAfterBrowserFrame = calls.offthread;

  // A burst of phone-only flushes, including one with an EMPTY catalog — exactly what a phone flush
  // carries. Under the old wiring these went through `broadcast` and committed a zero-row base.
  const emptyCatalog = { fresh: false, elideNoop: true, sourceSessions: [], isMemoBypass: () => false };
  assert.equal(serializer.notifyChanged(inventoryOptions('n-1')).disposition, 'delivered');
  assert.equal(serializer.notifyChanged(inventoryOptions('n-1')).disposition, 'elided');
  assert.equal(serializer.notifyChanged(emptyCatalog).disposition, 'delivered');
  assert.equal(serializer.notifyChanged(emptyCatalog).disposition, 'elided');

  assert.equal(serializer.getListSeq(), seqAfterBrowserFrame, 'a notification consumes no listSeq');
  assert.equal(calls.offthread, offthreadAfterBrowserFrame, 'a notification serializes nothing');
  assert.equal(sent.length, 1, 'a notification sends nothing');

  // The browser's own delivered-signature baseline is intact as well: the same inventory still elides.
  assert.equal((await serializer.broadcast(envelope(rows), [capable], inventoryOptions('v1'))).disposition, 'elided',
    'the notifications did not mutate the browser baseline');
  assert.equal(sent.length, 1, 'an elided frame sends nothing');

  // The next REAL browser delta: `b` is gone, and its base is the browser frame (seq 1) — not an
  // empty catalog, which could not have named `b` at all.
  assert.equal((await serializer.broadcast(envelope([{ id: 'a', title: 'A' }]), [capable], inventoryOptions('v2'))).disposition,
    'delivered');
  const delta = JSON.parse(sent.at(-1).raw);
  assert.equal(delta.type, 'sessions-delta');
  assert.equal(delta.baseSeq, 1, 'the delta is diffed against the last browser frame');
  assert.equal(delta.listSeq, 2);
  assert.equal('patch' in delta, false, 'the surviving row is unchanged, so nothing is patched');
  assert.deepEqual({ upsert: delta.upsert, remove: delta.remove, order: delta.order },
    { upsert: [], remove: ['b'], order: ['a'] });

  // And it applies coherently to a real consumer holding exactly the seeded frame: no gap, no resync.
  const applied = sessionListDeltaClient.applyDelta(sessionListDeltaClient.createState(seed), delta);
  assert.ok(applied, 'the delta applies on its base');
  assert.deepEqual(applied.rows, [{ id: 'a', title: 'A' }], 'the consumer ends with exactly the new row set');
});

// =================================================================================================
// The former `hub-parity-list-pass` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
test.describe('hub-parity-list-pass', () => {
  // The PAGE side:
  // The list-pass rollup, the `order` byte count on the ws-dispatch rollup, and the
  // forced stream-status fetch only for a pass that brings a new session id. Drives the REAL page modules
  // (`require`) and the REAL hub sanitizer for the beacon rows.

  function captureSend(t) {
    const beacons = [];
    const priorWindow = global.window;
    global.window = { send: (msg) => beacons.push(msg), _ctmState: { activeTab: 'sess-1' } };
    t.after(() => { if (priorWindow === undefined) delete global.window; else global.window = priorWindow; });
    return beacons;
  }

  test('hub-desktop-parity: two timed list passes beacon one client-list-pass-rollup with passes/totalMs/maxMs/statusFetches', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
    const beacons = captureSend(t);
    Delta._resetListPassRollup();
    // Two passes through the coalescer exactly as the page runs them (a full frame runs inline).
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    const coalescer = Delta.createListPassCoalescer({
      run: (msg) => { clock += msg.cost; if (msg.force !== undefined) Delta.countStatusForce(msg.force); return Promise.resolve('done'); },
      schedule: (fn) => fn(),
    });
    const first = coalescer.offer({ type: 'sessions', sessions: [], cost: 12, force: true }, {});
    assert.equal(await first, 'done', 'the pass result is handed back unchanged');
    t.mock.timers.tick(20_000);
    await coalescer.offer({ type: 'sessions', sessions: [], cost: 30, force: false }, {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(beacons.length, 0, 'nothing is sent while the window is open');

    // The first pass after the window has run its 60 s closes it; that pass opens the next window.
    t.mock.timers.tick(40_000);
    await coalescer.offer({ type: 'sessions', sessions: [], cost: 5 }, {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(beacons.length, 1, 'one beacon per window');
    assert.deepEqual(beacons[0], {
      type: 'client-diag', id: 'sess-1', event: 'list-pass-rollup',
      details: { windowMs: 60_000, passes: 2, totalMs: 42, maxMs: 30, statusFetches: 1 },
    });
    assert.equal(Delta._flushListPassRollup().passes, 1, 'the closing pass belongs to the new window');

    // The hub keeps every field (the generic scalar sanitizer) under `client-list-pass-rollup`.
    const recorded = [];
    const handle = createClientDiagHandler({ getSession: (id) => (id === 'sess-1' ? { id } : null), recordDiagnostic: (...args) => recorded.push(args) });
    handle({}, beacons[0]);
    assert.deepEqual(recorded.map(([id, event, details]) => [id, event, details]),
      [['sess-1', 'client-list-pass-rollup', { windowMs: 60_000, passes: 2, totalMs: 42, maxMs: 30, statusFetches: 1 }]]);
  });

  test('hub-desktop-parity: a rejected or throwing pass is still timed and its error reaches the caller', async (t) => {
    captureSend(t);
    Delta._resetListPassRollup();
    const boom = new Error('pass failed');
    const rejected = Promise.reject(boom);
    assert.equal(Delta.timeListPass(() => rejected, {}, {}), rejected, 'the same promise object is handed back');
    await assert.rejects(rejected, boom);
    assert.throws(() => Delta.timeListPass(() => { throw boom; }, {}, {}), boom);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(Delta._flushListPassRollup().passes, 2);
    assert.equal(Delta._flushListPassRollup(), null, 'an empty window sends nothing');
  });

  test('hub-desktop-parity: sessions-delta dispatch rows carry orderBytes (0 for a lean delta); the hub keeps the field', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const beacons = captureSend(t);
    Rollup._resetWsDispatchRollup();
    const withOrder = { type: 'sessions-delta', order: ['ab', 'cde'] };
    const raw = JSON.stringify(withOrder);
    assert.equal(Delta.orderBytes(withOrder), ',"order":["ab","cde"]'.length, 'the bytes of the `order` field on the wire');
    assert.equal(Delta.orderBytes({ type: 'sessions-delta', orderUnchanged: true }), 0);
    assert.equal(Delta.orderBytes({ type: 'sessions', order: ['a'] }), 0, 'only deltas are counted');
    Rollup.recordWsDispatch('sessions-delta', 3, raw.length, Delta.orderBytes(withOrder));
    Rollup.recordWsDispatch('sessions-delta', 2, 80, Delta.orderBytes({ type: 'sessions-delta', orderUnchanged: true }));
    Rollup.recordWsDispatch('frame', 1, 10);
    const details = Rollup._flushWsDispatchRollup();
    const deltaRow = details.top.find(row => row.type === 'sessions-delta');
    assert.equal(deltaRow.orderBytes, ',"order":["ab","cde"]'.length);
    assert.equal('orderBytes' in details.top.find(row => row.type === 'frame'), false, 'other rows keep their shape');

    const recorded = [];
    const handle = createClientDiagHandler({ getSession: () => ({ id: 'sess-1' }), recordDiagnostic: (...args) => recorded.push(args) });
    handle({}, beacons.at(-1));
    const kept = recorded[0][2].top;
    assert.equal(kept.find(row => row.type === 'sessions-delta').orderBytes, deltaRow.orderBytes, 'the hub sanitizer keeps orderBytes');
    assert.equal('orderBytes' in kept.find(row => row.type === 'frame'), false);
  });

  test('hub-desktop-parity: a pass with no new ids forces 0 status fetches; a pass with a new id forces 1', (t) => {
    captureSend(t);
    Delta._resetListPassRollup();
    const known = new Map([['a', {}], ['b', {}]]);
    const passes = [
      [{ id: 'a' }, { id: 'b' }], // nothing new
      [{ id: 'b' }],              // a removal is not an addition
      [{ id: 'a' }, { id: 'c' }], // c is new
    ];
    const forced = passes.map(rows => Delta.countStatusForce(Delta.listPassAddsSession(known, rows, {})));
    assert.deepEqual(forced, [false, false, true]);
    Delta.noteListPass(1);
    assert.equal(Delta._flushListPassRollup().statusFetches, 1, 'exactly one forced fetch over the three passes');
    // The page flag restores the always-forced pass.
    assert.equal(Delta.listPassAddsSession(known, passes[0], { __CTM_FLAGS: { CTM_HUB_DESKTOP_PARITY: '0' } }), true);
  });
});

// =================================================================================================
// The former `hub-parity-list-stream` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
test.describe('hub-parity-list-stream', () => {
  // The hub's lean BROWSER session-list stream, driven through the REAL server functions sliced out of
  // the logical server source (server.js cannot be required from a test: it boots and binds) over the
  // REAL serializer, view mark, admission primitives and protocol module.
  //
  //   A socket whose last `view` was window-hidden gets no sessions/sessions-delta, then exactly one
  //          full list on its next shown view.
  //   Debounced triggers keep a 250 ms floor after the previous flush; immediate ones are unthrottled.
  //   Env stamping for a session-list string makes no JSON.parse per socket, and its bytes are
  //          exactly what the parse/stamp/stringify path produced.

  const { ADMISSION_RESULTS, classifyWsPayload, normalizePayload, wsSend } = require('../lib/ws-send-admission');

  const CTM_DIR = projectDirs(path.resolve(__dirname, '..', '..', '..')).ctm;
  const serverSource = readLogicalSource(path.join(CTM_DIR, 'server.js'));
  const extract = (name) => extractFunctionSource(serverSource, name, { kind: 'function' }).text;

  function withParityEnv(value, fn) {
    const had = Object.prototype.hasOwnProperty.call(process.env, 'CTM_HUB_DESKTOP_PARITY');
    const prior = process.env.CTM_HUB_DESKTOP_PARITY;
    if (value === undefined) delete process.env.CTM_HUB_DESKTOP_PARITY;
    else process.env.CTM_HUB_DESKTOP_PARITY = value;
    const restore = () => { if (had) process.env.CTM_HUB_DESKTOP_PARITY = prior; else delete process.env.CTM_HUB_DESKTOP_PARITY; };
    let result;
    try { result = fn(); } catch (error) { restore(); throw error; }
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  }

  // ---------------------------------------------------------------------------------------------
  // The real `_finishBroadcast` / `_partitionSessionClients` over the real serializer.
  // ---------------------------------------------------------------------------------------------
  function listStreamCase() {
    const frames = new Map();
    const serializer = parity.createBroadcastPayloadSerializer({
      offthreadRead: async ({ payload, onSuccess }) => onSuccess({
        __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base || null)),
      }),
      createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
      runSyncProbed: (_name, fn) => fn(),
      wsSend: (socket, raw) => { frames.get(socket).push(JSON.parse(raw)); return ADMISSION_RESULTS.SENT; },
    });
    const shown = { readyState: 1, ctmCaps: new Set(['sessions-delta']) };
    const hidden = { readyState: 1, ctmCaps: new Set(['sessions-delta']) };
    frames.set(shown, []);
    frames.set(hidden, []);
    const box = serverBroadcastSandbox(serializer, { wss: { clients: new Set([shown, hidden]) } });
    let step = 0;
    // One session-list change: a new title for row `a`, and a fresh elision key so it is not elided.
    const change = (fresh = false) => {
      step += 1;
      const arr = [{ id: 'a', _lightPayloadMemo: { key: `a:${step}` } }, { id: 'b', _lightPayloadMemo: { key: 'b' } }];
      return box.context._finishBroadcast(arr, [{ id: 'a', title: `A${step}` }, { id: 'b', title: 'B' }], fresh);
    };
    return { shown, hidden, frames, change };
  }

  test('hub-desktop-parity: a hidden socket gets 0 session-list frames for 10 minutes of changes, then one full list on its next shown view', async () => {
    const h = listStreamCase();
    let wakes = 0;
    // The production wake handler is broadcastSessionList(true, { reason: 'view-wake' }) — one immediate,
    // fresh flush (server/parts/46-heartbeat-token.js). Here: the same fresh `_finishBroadcast`.
    parity.onSessionListViewWake(() => { wakes += 1; void h.change(true); });
    try {
      await h.change();
      assert.equal(h.frames.get(h.hidden).length, 1, 'both sockets hold the first full list');
      assert.equal(parity.noteSessionListView(h.hidden, { type: 'view', ids: [], activeId: '', reason: 'window-hidden', shownIds: ['a'] }), 'hidden');
      // 10 simulated minutes at 5 changes per minute.
      for (let i = 0; i < 50; i += 1) await h.change();
      assert.equal(h.frames.get(h.hidden).length, 1, 'the hidden socket received no sessions/sessions-delta at all');
      assert.equal(h.frames.get(h.shown).length, 51, 'the shown socket received every change');
      assert.ok(h.frames.get(h.shown).slice(1).every(f => f.type === 'sessions-delta'), 'as deltas');

      assert.equal(parity.noteSessionListView(h.hidden, { type: 'view', ids: ['a'], activeId: 'a', reason: 'tab-switch' }), 'wake');
      assert.equal(wakes, 1, 'the wake asks for exactly one frame');
      await new Promise(resolve => setImmediate(resolve));
      const after = h.frames.get(h.hidden).slice(1);
      assert.equal(after.length, 1, 'exactly one frame on wake');
      assert.equal(after[0].type, 'sessions', 'and it is the full list (its cursor was stale: the base-mismatch path)');
      assert.equal(after[0].sessions[0].title, 'A52', 'carrying the current rows');
      assert.equal(h.frames.get(h.shown).at(-1).type, 'sessions-delta', 'the shown socket only gets a delta for the wake frame');
      assert.equal(parity.noteSessionListView(h.hidden, { type: 'view', ids: ['b'], activeId: 'b', reason: 'tab-switch' }), null,
        'a second shown view is not a wake');
    } finally {
      parity.onSessionListViewWake(null);
    }
  });

  test('hub-desktop-parity: CTM_HUB_DESKTOP_PARITY=0 keeps streaming to a hidden page (rollback)', async () => {
    await withParityEnv('0', async () => {
      const h = listStreamCase();
      await h.change();
      assert.equal(parity.noteSessionListView(h.hidden, { type: 'view', ids: [], reason: 'window-hidden', shownIds: ['a'] }), null);
      for (let i = 0; i < 3; i += 1) await h.change();
      assert.equal(h.frames.get(h.hidden).length, 4);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // The real `broadcastSessionList` + `_doBroadcastSessionList` on a mocked clock.
  // ---------------------------------------------------------------------------------------------
  function debounceCase(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const flushes = [];
    const context = vm.createContext({
      Date, setTimeout, clearTimeout,
      require: (id) => {
        if (String(id).endsWith('lib/broadcast-serialize')) return parity;
        throw new Error(`unexpected require: ${id}`);
      },
      _broadcastReasonStats: require('../lib/broadcast-reason-stats'),
      _restoreInProgress: false, _deferredRestoreBroadcastDepth: 0, _deferredRestoreBroadcastPending: false,
      _broadcastTimer: null, _broadcastTimerReason: null, _CHUNKED_BROADCAST: false, _broadcastBuildInFlight: false,
      _refreshSessionWorktreeStatusCache: () => Promise.resolve(),
      // No client: every flush ends at the no-client reset, which is where this case counts it.
      wss: { clients: { size: 0 } },
      _broadcastPayload: { reset: () => { flushes.push(Date.now()); } },
      _peerCatalogPayload: null,
    });
    vm.runInContext([extract('broadcastSessionList'), extract('_doBroadcastSessionList')].join('\n'), context);
    return { flushes, context };
  }

  test('hub-desktop-parity: 20 debounced triggers in 1 s cause <= 5 flushes, each >= 250 ms after the previous one', (t) => {
    const { flushes, context } = debounceCase(t);
    // The flush clock is module state: start this case from a flush long ago.
    parity.noteSessionListFlush(0);
    for (let i = 0; i < 20; i += 1) {
      context.broadcastSessionList(false, { reason: 'test-debounced' });
      t.mock.timers.tick(50);
    }
    t.mock.timers.tick(2_000);
    assert.ok(flushes.length <= 5, `20 debounced triggers in 1 s flushed ${flushes.length} times`);
    for (let i = 1; i < flushes.length; i += 1) {
      assert.ok(flushes[i] - flushes[i - 1] >= parity.LIST_DELTA_MIN_INTERVAL_MS, `flush ${i} came ${flushes[i] - flushes[i - 1]} ms after the previous one`);
    }
  });

  test('hub-desktop-parity: a debounced trigger right after an immediate flush waits out the floor; immediate triggers are unthrottled', (t) => {
    const { flushes, context } = debounceCase(t);
    context.broadcastSessionList(true, { reason: 'test-immediate' });
    context.broadcastSessionList(true, { reason: 'test-immediate' });
    context.broadcastSessionList(true, { reason: 'test-immediate' });
    assert.equal(flushes.length, 3, 'three immediate triggers are three flushes, now');
    const immediateAt = flushes.at(-1);
    t.mock.timers.tick(10);
    context.broadcastSessionList(false, { reason: 'test-debounced' });
    t.mock.timers.tick(239);
    assert.equal(flushes.length, 3, 'not before the 250 ms floor (the plain debounce would have fired at +210 ms)');
    t.mock.timers.tick(1);
    assert.equal(flushes.length, 4);
    assert.equal(flushes[3] - immediateAt, parity.LIST_DELTA_MIN_INTERVAL_MS);

    // Flag off: the plain 200 ms debounce.
    withParityEnv('0', () => {
      context.broadcastSessionList(true, { reason: 'test-immediate' });
      context.broadcastSessionList(false, { reason: 'test-debounced' });
      t.mock.timers.tick(200);
    });
    assert.equal(flushes.length, 6);
    assert.equal(flushes[5] - flushes[4], 200);
  });

  // ---------------------------------------------------------------------------------------------
  // The real `_wsSend` choke point (same sandbox shape as tests/ws-outbound-peer-diet.test.js).
  // ---------------------------------------------------------------------------------------------
  function wsSendCase({ wired = true } = {}) {
    const sandbox = {
      console, Buffer, Map, JSON, Date,
      ADMISSION_RESULTS, normalizeWsPayload: normalizePayload, classifyWsPayload, admittedWsSend: wsSend,
      _protocolMessages: protocol,
      devFaultApi: { shouldWithholdInputReady: () => false },
      _tunnelLaneGovernor: { isMobileDroppedChannel: () => false, admit: () => 'admit' },
      CTM_FLOW_SEED_EXEMPT_ENABLED: false, CTM_WS_SEND_ADMISSION_ENABLED: true, CTM_WS_BACKPRESSURE_SUSTAINED_MS: 120_000,
      _WS_ADMISSION_COUNTER_KEY: { [ADMISSION_RESULTS.SENT]: 'sent' },
      _wsAdmissionCounters: { sent: 0 },
      _wsAdmissionByClass: { interactive: { sent: 0 }, stream: { sent: 0 }, bulk: { sent: 0 } },
      _memdaAdmissionBySession: new Map(),
      peerLinkDropsFrame,
      terminalTail: { _markStreamBehind() {} },
      ...(wired ? { _parityListStream: parity } : {}),
    };
    vm.createContext(sandbox);
    const literal = /const _wsOutbound = \{[\s\S]*?\n\};/.exec(serverSource);
    const links = /const WS_OUTBOUND_LINKS = Object\.freeze\(\[[^\]]*\]\);/.exec(serverSource);
    vm.runInContext([literal[0], links[0], ...['_envCtxForSession', '_seedFlowPausedFor', '_wsOutboundBytes',
      '_wsOutboundLinkKey', '_recordWsOutbound', '_recordPeerDietDrop', '_wsSend'].map(extract),
    'this.api = { _wsSend, store: _wsOutbound };'].join('\n'), sandbox);
    const socket = () => {
      const received = [];
      return { readyState: 1, bufferedAmount: 0, clientId: 'c', socketGeneration: 1, received, send: (raw) => received.push(raw) };
    };
    return { send: sandbox.api._wsSend, store: sandbox.api.store, socket };
  }

  test('hub-desktop-parity: env stamping for sessions-delta makes no JSON.parse per socket and is byte-identical', (t) => {
    const first = buildListPayloads({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A "q" é' }], listSeq: 1 }, null, { now: 1 });
    const next = buildListPayloads({ type: 'sessions', restoring: false, sessions: [{ id: 'a', title: 'A2' }], listSeq: 2 },
      { listSeq: 1, rowHashes: first.rowHashes, full: first.full }, { now: 2 });
    const fast = wsSendCase();
    const legacy = wsSendCase({ wired: false });
    const sockets = [fast.socket(), fast.socket(), fast.socket()];
    const parse = t.mock.method(JSON, 'parse');
    for (const ws of sockets) {
      assert.equal(fast.send(ws, next.delta), ADMISSION_RESULTS.SENT);
      assert.equal(fast.send(ws, first.full), ADMISSION_RESULTS.SENT);
    }
    assert.equal(parse.mock.callCount(), 0, 'no JSON.parse for any socket, delta or full list');
    parse.mock.restore();

    // Byte identity against the ordinary parse/stamp/stringify path (a sandbox with no splice binding).
    const reference = legacy.socket();
    legacy.send(reference, next.delta);
    legacy.send(reference, first.full);
    assert.deepEqual(sockets[0].received, reference.received, 'the spliced frames are exactly the parse/stamp/stringify frames');
    assert.deepEqual(JSON.parse(sockets[2].received[0]).env, JSON.parse(reference.received[0]).env);
    assert.equal(JSON.parse(sockets[0].received[1]).env.serial, 2, 'each socket keeps its own monotonic serial');
    // The counters still see the wire type.
    assert.equal(fast.store.byType.get('sessions-delta').messages, 3);
    assert.equal(fast.store.byType.get('sessions').messages, 3);
  });

  test('hub-desktop-parity: a solicited list (a `cause`) clears the socket\'s order lineage; other frames take the ordinary path', () => {
    const fast = wsSendCase();
    const ws = fast.socket();
    ws._sessionsListOrderSeq = 7;
    fast.send(ws, '{"type":"sessions","restoring":false,"sessions":[],"listSeq":7}', { cause: 'list-reply' });
    assert.equal(ws._sessionsListOrderSeq, null, 'the page\'s order now comes from the reply, not the serializer\'s frame 7');
    fast.send(ws, JSON.stringify({ type: 'sessions-changed' }));
    assert.equal(JSON.parse(ws.received.at(-1)).type, 'sessions-changed');
    assert.equal(parity.stampSessionListEnv('{"type":"sessions-changed"}', () => {}), null, 'only the two list types are spliced');
  });
});

// =================================================================================================
// The box CLASSIFIES what it withheld and stamps `complete` on
// every peer `sessions` frame. The split is the whole point: a proof gap (`unproven`) is the incident
// the hub must not read as a deletion, while a provably foreign row is an ordinary fleet row.
// =================================================================================================

test('ownerLocalRows splits withheld into foreign and unproven; withheld === foreign + unproven', () => {
  const OWN = 'hub-1';
  const FOREIGN = 'box-2';
  // The PRIVATE raw-owner proof: an explicit foreign owner, and a KNOWN lack of proof (a blank raw
  // owner the display projection would have defaulted to local).
  const foreignProof = rememberCatalogOwnerEvidence({}, { currentOwnerInstanceId: FOREIGN });
  const blankProof = rememberCatalogOwnerEvidence({}, { currentOwnerInstanceId: '' });
  const stream = createPeerCatalogStream({
    getInstanceIdentity: () => ({ instanceId: OWN, lineage: new Set() }),
    isSameOwnerLineage: (candidate, current) => candidate === current,
    getOwnershipProjection: () => null,
    randomToken: () => 'epoch-abc123',
  });
  const local = { id: 'own-1', currentOwnerInstanceId: OWN };
  const foreign = { id: 'mirror-1', ownership: foreignProof };   // evidence names ANOTHER owner
  const noEvidence = { id: 'mystery-1' };                        // no alias, no projection, no record
  const nullOwner = { id: 'mystery-2', ownership: blankProof };  // a record with NO owner id

  const result = stream.ownerLocalRows([local, foreign, noEvidence, nullOwner]);
  assert.deepEqual(result.rows, [local], 'only the provably owner-local row is exported');
  assert.equal(result.rows.length, 1);
  assert.equal(result.foreign, 1, 'the evidence-named foreign row');
  assert.equal(result.unproven, 2, 'no evidence and a null owner are both PROOF GAPS');
  assert.equal(result.withheld, 3);
  assert.equal(result.withheld, result.foreign + result.unproven, 'withheld is exactly the split');
  const stats = stream.getStats();
  assert.equal(stats.kept, 1);
  assert.equal(stats.foreign, 1);
  assert.equal(stats.unproven, 2);
  assert.equal(stats.withheld, 3);

  // The strict raw alias and the DI projection answer the same way as the evidence record.
  const byAlias = stream.ownerLocalRows([{ id: 'a-1', currentOwnerInstanceId: FOREIGN }, { id: 'a-2' }]);
  assert.equal(byAlias.rows.length, 0);
  assert.equal(byAlias.foreign, 1, 'a strict raw alias naming a non-empty other owner is FOREIGN');
  assert.equal(byAlias.unproven, 1, 'a row with no owner claim at all is UNPROVEN');

  // With no current owner id NOTHING can be proven, so every row is unproven — never "foreign": an
  // identity-less box exports nothing and claims nothing about anyone else's rows.
  const identityless = createPeerCatalogStream({
    getInstanceIdentity: () => null, isSameOwnerLineage: () => false,
    getOwnershipProjection: () => null, randomToken: () => 'e3',
  });
  const all = identityless.ownerLocalRows([local, foreign, noEvidence, nullOwner]);
  assert.equal(all.rows.length, 0);
  assert.equal(all.foreign, 0, 'an unknown identity withholds without attributing');
  assert.equal(all.unproven, 4);
  assert.equal(all.withheld, 4);

  // A non-object row, a row with no id, and a throwing lookup are unproven (never fatal, never foreign).
  const rough = createPeerCatalogStream({
    getInstanceIdentity: () => ({ instanceId: OWN, lineage: new Set() }),
    isSameOwnerLineage: (candidate, current) => candidate === current,
    getOwnershipProjection: () => { throw new Error('projection down'); },
    randomToken: () => 'e4',
  });
  const noise = rough.ownerLocalRows([null, 'nope', 42, { id: 'x-1' }]);
  assert.equal(noise.withheld, 4);
  assert.equal(noise.unproven, 4);
  assert.equal(noise.foreign, 0);
});

test('isOwnerLocalRow is exactly `_classifyRow(row) === "local"` — the export decision', () => {
  const OWN = 'hub-1';
  const FOREIGN = 'box-2';
  const stream = createPeerCatalogStream({
    getInstanceIdentity: () => ({ instanceId: OWN, lineage: new Set() }),
    isSameOwnerLineage: (candidate, current) => candidate === current,
    getOwnershipProjection: (id) => (id === 'own-1' ? { ownerInstanceId: OWN } : null),
    randomToken: () => 'epoch-abc123',
  });
  const rows = [
    { id: 'r', currentOwnerInstanceId: OWN },          // local
    { id: 'r', currentOwnerInstanceId: FOREIGN },      // foreign
    { id: 'r' },                                       // unproven (no alias, no projection)
    null,                                              // unproven
  ];
  const picked = stream.ownerLocalRows(rows);
  assert.equal(picked.rows.length, 1);
  assert.equal(picked.foreign, 1);
  assert.equal(picked.unproven, 2);
  // Every row the split calls local is exactly the row the exported predicate keeps, and vice versa.
  for (const row of rows) {
    assert.equal(stream.isOwnerLocalRow(row), picked.rows.includes(row));
  }
});

test('the withheld line fires on a pair change only, at most once per 10 s, and is counts only', () => {
  const { createWithheldReporter } = require('../lib/peer-catalog-stream');
  const lines = [];
  let clock = 5_000_000;
  const report = createWithheldReporter({ log: (line) => lines.push(line), now: () => clock });

  report({ withheld: 2, kept: 1, foreign: 0, unproven: 2 });
  assert.deepEqual(lines, ['[peer-catalog] withheld unproven=2 foreign=0 kept=1 rescued=0 noIdentity=0 nullEvidence=0 noProof=0'],
    'the first pair is reported at once');

  // The same pair never repeats, however many frames arrive and however long the box runs.
  clock += 60_000;
  report({ withheld: 2, kept: 1, foreign: 0, unproven: 2 });
  clock += 60_000;
  report({ withheld: 2, kept: 1, foreign: 0, unproven: 2 });
  assert.equal(lines.length, 1, 'an unchanged (unproven, foreign) pair is silent');

  // A NEW pair, long past the floor, is reported — and becomes the new baseline.
  report({ withheld: 3, kept: 1, foreign: 1, unproven: 2 });
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '[peer-catalog] withheld unproven=2 foreign=1 kept=1 rescued=0 noIdentity=0 nullEvidence=0 noProof=0');
  const anchor = clock;

  // A change INSIDE the floor is rate-limited ...
  clock = anchor + 1_000;
  report({ withheld: 1, kept: 2, foreign: 0, unproven: 1 });
  assert.equal(lines.length, 2, 'never more than once per 10 s');

  // ... and is NOT forgotten: the same pair reports once the floor has passed.
  clock = anchor + 10_000;
  report({ withheld: 1, kept: 2, foreign: 0, unproven: 1 });
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '[peer-catalog] withheld unproven=1 foreign=0 kept=2 rescued=0 noIdentity=0 nullEvidence=0 noProof=0');

  for (const line of lines) {
    assert.match(line, /^\[peer-catalog\] withheld unproven=\d+ foreign=\d+ kept=\d+ rescued=\d+ noIdentity=\d+ nullEvidence=\d+ noProof=\d+$/,
      'the line is counts only — no row, session id, owner id or error text can reach it');
  }

  // A missing/garbage count is a zero, never "undefined" in the operator's line.
  const ragged = [];
  const raggedClock = { at: 1 };
  createWithheldReporter({ log: (line) => ragged.push(line), now: () => (raggedClock.at += 60_000) })({});
  assert.deepEqual(ragged, ['[peer-catalog] withheld unproven=0 foreign=0 kept=0 rescued=0 noIdentity=0 nullEvidence=0 noProof=0']);
});

test('the peer broadcast payload carries `complete`, and a completeness flip is never elided', async () => {
  const peer = peerStream();
  const stream = createPeerCatalogStream({
    getInstanceIdentity: () => ({ instanceId: 'hub-1', lineage: new Set() }),
    isSameOwnerLineage: (candidate, current) => candidate === current,
    getOwnershipProjection: () => null,
    randomToken: () => 'epoch-abc123',
  });
  // The peer recipient ONLY: the browser build is never entered, so every frame here is the peer stream.
  const peerSocket = { readyState: 1, peerLink: 'control' };
  const seen = [];
  const box = serverBroadcastSandbox(peer.serializer, {
    _peerCatalogStream: stream,
    _peerCatalogPayload: {
      broadcast: (envelope, clients, options) => {
        const done = peer.serializer.broadcast(envelope, clients, options);
        seen.push({ envelope, clients, options, done });
        return done;
      },
      reset: () => peer.serializer.reset(),
      getListSeq: () => peer.serializer.getListSeq(),
    },
    wss: { clients: new Set([peerSocket]) },
  });
  const own = { id: 'own-1', currentOwnerInstanceId: 'hub-1', _lightPayloadMemo: { key: 'own-1:k' } };
  const mystery = { id: 'mystery-1' };

  // Frame 1: `mystery-1` is a PROOF GAP — the frame is incomplete, and the row is NOT exported.
  box.context._finishBroadcast([own, mystery], [own, mystery], false, 'test');
  await seen[0].done;
  // Frame 2: the SAME exported row, no proof gap left. Identical rows, identical elision source — only
  // `complete` moved, so without the completeness signature this frame would be elided away.
  box.context._finishBroadcast([own], [own], false, 'test');
  await seen[1].done;

  assert.equal(seen.length, 2, 'the peer stream was fed both flushes');
  assert.equal(seen[0].envelope.complete, false, 'a withheld-for-lack-of-proof row makes the frame incomplete');
  assert.equal(seen[1].envelope.complete, true, 'and the same rows with no proof gap make it complete');
  assert.equal(seen[0].options.extraSignature, 'r0|c0');
  assert.equal(seen[1].options.extraSignature, 'r0|c1', 'completeness is part of the elision signature');
  for (const { envelope } of seen) {
    assert.deepEqual(envelope.sessions.map((row) => row.id), ['own-1'], 'the exported row set never moved');
    assert.ok(!JSON.stringify(envelope).includes('mystery-1'), 'no withheld id is ever in the frame');
  }
  assert.equal(peer.sent.length, 2,
    'completeness is envelope state the rows do not carry: a flip must not be elided away from a peer');
});

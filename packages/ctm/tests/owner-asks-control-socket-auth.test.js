'use strict';

// @test-inputs: ../lib/owner-asks.js ../lib/owner-ask-decide-tokens.js ../lib/auth-rules.js ../server/init/08.js ../server/parts/27-state-sync.js

// NO owner-ask frame and NO decide token may reach a socket BEFORE it authenticates as a
// peer-control principal.
//   Before this fix the box sent one snapshot from `server/parts/27-state-sync.js` inside the
//   `handleUpgrade` callback — i.e. before `server/init/08.js` resolved the principal — to any client
//   that merely declared the advisory header `x-ctm-peer-link: control`. `peerLink` is not an auth
//   input, so an unauthenticated client was handed ask titles, session labels and bounded command
//   details (and, for an uplink, a `decideToken` too) before being refused 4001. The gate is now `ws.auth`:
//   an authenticated principal whose scopes contain `PEER_CONTROL_SCOPE`, and for a token additionally
//   `ws.auth.source === 'pool-uplink'` agreeing with the connection's own ingress mark.
//
// The token cases below pin that only THIS
//   machine's OWN pool uplink is handed a per-ask `decideToken` (a browser, a phone, a direct dial and a
//   loopback socket never are), and a consumed token is republished with a BUMPED `seq`
//   so the hub is never left holding a dead one.
//
// Tier: UNIT, DI only. No server, no port, no db, no real clock, no real entropy.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerAskOutbox } = require('../lib/owner-asks');
const { createDecideTokenStore } = require('../lib/owner-ask-decide-tokens');
const { PEER_CONTROL_SCOPE } = require('../lib/auth-rules');
const { waitFor } = require('../../../tools/wait-for');

const SELF = 'box-b';
const LINK = 'a'.repeat(32);
const ASK_ID = 'approval:req-1';

function makeClock(start = 1_700_000_000_000) {
  let at = start;
  return { now: () => at, advance: (ms) => { at += ms; return at; } };
}

/** Deterministic entropy: the call counter is written into the token, so two mints never collide. */
function makeEntropy() {
  let calls = 0;
  return (n) => {
    calls += 1;
    const buf = Buffer.alloc(n, 0);
    buf.writeUInt32BE(calls, 0);
    buf.writeUInt32BE(calls + 1, n - 4);
    return buf;
  };
}

function hookParkAsk(overrides = {}) {
  return {
    id: ASK_ID,
    kind: 'approval',
    machine: SELF,
    machineName: 'Box B',
    sessionId: 'sess-1',
    sessionLabel: 'Build',
    title: 'Bash command needs approval',
    detail: 'rm -rf build',
    createdAt: 10,
    expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ref: { approvalId: 'req-1', attentionKind: 'hook_park' },
    ...overrides,
  };
}

/** A control socket as `server/init/08.js` leaves it: the advisory header, then the real principal. */
function controlSocket(tag, over = {}) {
  return { tag, readyState: 1, peerLink: 'control', ...over };
}

/** The principal `lib/auth-context.js` builds for an authenticated peer-control request. `source` is the
 *  transport principal `''` (a DI socket), `'machine-pool'`, `'pool-uplink'`, … — the uplink mints a decide
 *  token only for `'pool-uplink'`. */
function peerAuth(source = '', over = {}) {
  return { authenticated: true, isLoopback: false, scopes: new Set(['sync', PEER_CONTROL_SCOPE]), source, ...over };
}

function makeOutbox({ asks = [hookParkAsk()], decideTokens = null } = {}) {
  const sockets = [];
  const sent = [];
  const outbox = createOwnerAskOutbox({
    selfInstanceId: () => SELF,
    selfName: () => 'Box B',
    sources: { approval: () => asks },
    controlSockets: () => sockets,
    send: (ws, text) => { sent.push({ ws: ws.tag, frame: JSON.parse(text) }); },
    decideTokens,
    debounceMs: 1,
    keepaliveMs: 60_000,
    log: () => {},
  });
  return { outbox, sockets, sent, asks };
}

// =============================================================================================
// An unauthenticated `x-ctm-peer-link: control` client is written NOTHING
// =============================================================================================

test('an UNAUTHENTICATED control socket receives no owner-ask frame — not on open, not on a flush', async (t) => {
  const { outbox, sockets, sent } = makeOutbox();
  t.after(() => outbox.stop());

  // Exactly what a hostile client presents today: the advisory header and nothing else.
  const hostile = controlSocket('hostile');
  const real = controlSocket('real', { auth: peerAuth() });
  sockets.push(hostile, real);

  // The immediate snapshot path — the one `server/init/08.js` now calls AFTER `ws.auth = auth`.
  outbox.sendTo(hostile);
  assert.deepEqual(sent.map((s) => s.ws), [], 'an unauthenticated socket is handed no frame at all');

  // …and the fan-out a producer change triggers must skip it too (the pre-auth window is not the only one).
  outbox.markDirty();
  await waitFor(() => sent.some((s) => s.ws === 'real') || false,
    // Default hang guard, no shorter deadline: the 1 ms debounce settles fast.
    { label: 'the authenticated socket receives the flushed frame' });
  assert.deepEqual(sent.map((s) => s.ws), ['real'], 'only the authenticated control socket was written');
});

// =============================================================================================
// Authenticated WITH the peer-control scope keeps the snapshot (Set and Array)
// =============================================================================================

test('an authenticated peer-control socket (Set scopes) still gets the immediate snapshot', async (t) => {
  const { outbox, sent } = makeOutbox();
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('authed-set', { auth: peerAuth() }));

  assert.equal(sent.length, 1, 'a hub that dialled the box gets its snapshot immediately');
  assert.equal(sent[0].frame.type, 'owner-asks');
  assert.equal(sent[0].frame.asks.length, 1);
  assert.equal(sent[0].frame.asks[0].id, ASK_ID);
});

test('an authenticated peer-control socket (Array scopes) still gets the immediate snapshot', async (t) => {
  const { outbox, sent } = makeOutbox();
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('authed-array', {
    auth: { authenticated: true, isLoopback: false, scopes: ['sync', PEER_CONTROL_SCOPE] },
  }));

  assert.equal(sent.length, 1, 'an Array-scoped principal is admitted the same as a Set-scoped one');
  assert.equal(sent[0].frame.asks.length, 1);
});

test('an authenticated peer-control socket receives later fan-out updates', async (t) => {
  const { outbox, sockets, sent, asks } = makeOutbox();
  t.after(() => outbox.stop());

  const authed = controlSocket('authed', { auth: peerAuth() });
  sockets.push(authed);
  outbox.sendTo(authed);
  assert.equal(sent.length, 1, 'the snapshot on open');
  const firstSeq = sent[0].frame.seq;

  // A producer change (a new ask) moves the content key, so the debounced flush fans a new frame out.
  asks.push(hookParkAsk({ id: 'approval:req-2', ref: { approvalId: 'req-2', attentionKind: 'hook_park' } }));
  outbox.markDirty();
  await waitFor(() => sent.some((s) => s.frame.seq > firstSeq) || false,
    { label: 'the later fan-out frame reaches the authenticated socket' });
});

// =============================================================================================
// An authenticated DIRECT machine-pool control socket keeps the snapshot, no token
// =============================================================================================

test('an authenticated direct machine-pool control socket still gets the immediate snapshot — with NO token', async (t) => {
  const store = createDecideTokenStore({ now: makeClock().now, randomBytes: makeEntropy(), log: () => {} });
  const { outbox, sent } = makeOutbox({ decideTokens: store });
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('direct-dial', {
    reachLinkInstanceId: '',
    auth: peerAuth('machine-pool'),
  }));

  assert.equal(sent.length, 1, 'a hub that dialled the box directly gets its snapshot immediately');
  assert.equal(sent[0].frame.type, 'owner-asks');
  assert.equal(sent[0].frame.asks.length, 1);
  assert.equal(sent[0].frame.asks[0].decideToken, undefined, 'a direct dial is not this box’s own uplink');
  assert.equal(store._size(), 0, 'no token was minted for it');
});

// =============================================================================================
// Authenticated WITHOUT the peer-control scope, or without the peer link, gets nothing
// =============================================================================================

test('a control socket authenticated WITHOUT the peer-control scope is refused a frame', async (t) => {
  const { outbox, sent } = makeOutbox();
  t.after(() => outbox.stop());

  // A browser/owner socket that forges the advisory peer-link header: authenticated, but not a peer.
  outbox.sendTo(controlSocket('owner-forging-peer-link', {
    auth: { authenticated: true, isLoopback: false, scopes: new Set(['read', 'respond']) },
  }));
  assert.deepEqual(sent, [], 'the peer-control scope is required, not just the header');
});

test('a socket with NO peer link receives nothing, however authenticated', async (t) => {
  const { outbox, sent } = makeOutbox();
  t.after(() => outbox.stop());

  outbox.sendTo({ tag: 'browser', readyState: 1, auth: peerAuth() });
  assert.deepEqual(sent, [], 'the advisory peer link is still required to be a control socket');
});

// =============================================================================================
// The mark and the principal must AGREE, and neither alone mints
// =============================================================================================

test('a pool-uplink MARK with a principal that is not pool-uplink mints nothing', async (t) => {
  const store = createDecideTokenStore({ now: makeClock().now, randomBytes: makeEntropy(), log: () => {} });
  const { outbox, sent } = makeOutbox({ decideTokens: store });
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('mark-pool-auth-direct', {
    reachLinkInstanceId: LINK,
    reachSource: 'pool-uplink',
    auth: peerAuth('machine-pool'),
  }));
  assert.equal(sent.length, 1, 'the socket is authenticated and peer-control: it still gets the frame');
  assert.equal(sent[0].frame.asks[0].decideToken, undefined, 'but the mark alone never mints');
  assert.equal(store._size(), 0);
});

test('the reverse disagreement — a pool-uplink principal on a GRANT mark — mints nothing', async (t) => {
  const store = createDecideTokenStore({ now: makeClock().now, randomBytes: makeEntropy(), log: () => {} });
  const { outbox, sent } = makeOutbox({ decideTokens: store });
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('mark-grant-auth-pool', {
    reachLinkInstanceId: LINK,
    reachSource: 'reach-grant',
    auth: peerAuth('pool-uplink'),
  }));
  assert.equal(sent[0].frame.asks[0].decideToken, undefined, 'a disagreement is a refusal, never a mint');
  assert.equal(store._size(), 0);
});

test('a loopback principal never mints, whatever the mark says', async (t) => {
  const store = createDecideTokenStore({ now: makeClock().now, randomBytes: makeEntropy(), log: () => {} });
  const { outbox, sent } = makeOutbox({ decideTokens: store });
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('loopback', {
    reachLinkInstanceId: LINK,
    reachSource: 'pool-uplink',
    auth: peerAuth('pool-uplink', { isLoopback: true }),
  }));
  assert.equal(sent[0].frame.asks[0].decideToken, undefined);
  assert.equal(store._size(), 0);
});

// =============================================================================================
// A consumed token is republished with a NEW seq, so the hub always holds a live one
// =============================================================================================

test('after a REFUSED presentation the outbox republishes a new-seq frame whose token the door accepts', async (t) => {
  const holder = {};
  const store = createDecideTokenStore({
    now: makeClock().now,
    randomBytes: makeEntropy(),
    log: () => {},
    // Wiring as `lib/api/owner-asks.js` does it: every consume (admit or refuse) republishes.
    onConsumed: ({ linkInstanceId }) => { if (holder.outbox) holder.outbox.refreshTokens(linkInstanceId); },
  });
  const { outbox, sockets, sent } = makeOutbox({ decideTokens: store });
  holder.outbox = outbox;
  t.after(() => outbox.stop());

  const uplink = controlSocket('uplink', {
    reachLinkInstanceId: LINK,
    reachSource: 'pool-uplink',
    auth: peerAuth('pool-uplink'),
  });
  sockets.push(uplink);

  outbox.sendTo(uplink);
  const first = sent[0].frame;
  const burned = first.asks[0].decideToken;
  assert.equal(typeof burned, 'string');

  // A garbage presentation from the uplink principal: refused, and the entry is GONE (single-use).
  assert.deepEqual(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: 'not-the-token' }),
    { ok: false, reason: 'token_mismatch' });

  // The box must tell the hub the truth — a NEW seq carrying a NEW token.
  await waitFor(() => sent.some((s) => s.frame.seq > first.seq) || false,
    { label: 'the outbox republishes the frame after the consume' });
  const refreshed = sent.filter((s) => s.frame.seq > first.seq).pop().frame;
  const live = refreshed.asks[0].decideToken;
  assert.equal(typeof live, 'string', 'the refreshed frame carries a token');
  assert.notEqual(live, burned, 'and it is a DIFFERENT token: the burned one is dead');

  // The owner's real Allow, with the token the hub now holds, is admitted.
  assert.deepEqual(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: live }), { ok: true });
});

test('the store reports EVERY consume (admit or refuse) so the outbox can republish', () => {
  const seen = [];
  const store = createDecideTokenStore({
    now: makeClock().now,
    randomBytes: makeEntropy(),
    log: () => {},
    onConsumed: (event) => seen.push(event),
  });

  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  assert.deepEqual(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: 'wrong' }),
    { ok: false, reason: 'token_mismatch' });
  // The first consume burned the entry, so a second presentation with a token finds NOTHING stored —
  // and the event still fires, which is the whole point: a refusal must not leave the hub holding
  // a dead token.
  assert.deepEqual(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: 'anything' }),
    { ok: false, reason: 'no_token_for_ask' });
  const again = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  assert.deepEqual(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: again }), { ok: true });
  assert.notEqual(again, token, 'the re-mint after a consume is a fresh token');

  assert.equal(seen.length, 3, 'one event per consume, refused or admitted');
  assert.deepEqual(seen.map((e) => e.reason), ['token_mismatch', 'no_token_for_ask', '']);
  assert.deepEqual(seen.map((e) => e.ok), [false, false, true]);
  for (const event of seen) {
    assert.equal(event.linkInstanceId, LINK);
    assert.equal(event.askId, ASK_ID);
    assert.equal(event.token, undefined, 'the event never carries the token itself');
  }
});

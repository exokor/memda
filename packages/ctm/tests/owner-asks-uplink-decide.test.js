'use strict';

// @test-inputs: ../lib/owner-ask-decide-tokens.js ../lib/owner-asks-decide.js ../lib/owner-asks.js ../lib/owner-asks-hub.js ../lib/reach-ingress.js

// A hook-park decision that arrives over THIS machine's own pool uplink, bound to the authenticated
// uplink connection it arrived on.
//
// The whole feature is one narrow door: `lib/program/owner-auth.js` keeps refusing a `pool-uplink`
// principal (it is not owner authority), and `lib/owner-asks-decide.js decideUplink` admits the decision
// ONLY when every condition holds — authenticated, `source === 'pool-uplink'`, not loopback, the request's
// own ingress mark names the uplink connection, the item is a pending hook-park approval, the decision
// is allow|deny, and the presented `x-ctm-owner-decide-token` matches (constant-time, single-use) the
// token that connection was handed for that ask, unexpired.
//
// Tier: UNIT, DI only. No server, no port, no db, no real clock, no entropy — every reader/writer the
// three modules use is injected, and the "request" is a plain object carrying the frozen ingress mark
// `lib/reach-ingress.js` would have set on `req.socket`.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createDecideTokenStore,
  hashToken,
  TOKEN_HEADER,
  DECIDE_TOKEN_BYTES,
} = require('../lib/owner-ask-decide-tokens');
const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const { createOwnerAskOutbox } = require('../lib/owner-asks');
const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { REACH_INGRESS, POOL_LINK_ID } = require('../lib/reach-ingress');
const { OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');
const { approvalResolveResultIsTerminal } = require('../lib/runtime-approval-resolve-contract');

const SELF = 'box-b';
const OTHER = 'hub-a';
const LINK = 'a'.repeat(32);
const LINK_2 = 'b'.repeat(32);
const ASK_ID = 'approval:req-1';
const ASK_ID_2 = 'approval:req-2';

// ---- fixtures -------------------------------------------------------------------------------

/** A stopwatch the test drives; `store`/`decider` both read it, so expiry is exact, never timed. */
function makeClock(start = 1_700_000_000_000) {
  let at = start;
  return { now: () => at, advance: (ms) => { at += ms; return at; } };
}

/** Deterministic entropy: byte `n` of every token is the call counter, so two mints never collide. */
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

function makeStore({ clock = makeClock(), randomBytes = makeEntropy() } = {}) {
  return createDecideTokenStore({ now: clock.now, randomBytes, log: () => {} });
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

/**
 * The request the box's own uplink delivers: `req.ctmAuth` is what `lib/auth-context.js` stamped
 * (`source: 'pool-uplink'` derived from the ingress mark), and `req.socket[REACH_INGRESS]` is the
 * frozen mark `lib/reach-ingress.js serveLink` set on the connection that carried it.
 */
function uplinkReq({ linkInstanceId = LINK, source = 'pool-uplink', isLoopback = false, authenticated = true, token, headers = {} } = {}) {
  const h = { ...headers };
  if (token !== undefined) h[TOKEN_HEADER] = token;
  return {
    method: 'POST',
    url: '/api/owner-asks/decide',
    headers: h,
    ctmAuth: { authenticated, isLoopback, source },
    socket: linkInstanceId ? { [REACH_INGRESS]: Object.freeze({ linkId: POOL_LINK_ID, grantId: POOL_LINK_ID, linkInstanceId }) } : {},
  };
}

const BROWSER = () => ({ ok: true, client: 'browser:cors' });
const REFUSE = () => ({ ok: false });

function makeDecider({ asks = [hookParkAsk()], store = makeStore(), overrides = {}, execute } = {}) {
  const calls = { execute: [], forwarded: [], cleared: [] };
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    localSnapshot: () => ({ machine: SELF, asks }),
    merged: () => ({ at: 0, machines: [], asks: [] }),
    execute: execute || (async (input) => { calls.execute.push(input); return { ok: true, state: 'resolved', decision: input.decision }; }),
    approvalRow: () => null,
    attentionFrame: () => ({ seq: 1, state: null }),
    clearAttention: (sessionId, approvalId, reason) => { calls.cleared.push({ sessionId, approvalId, reason }); return { seq: 2, state: null }; },
    isTerminal: approvalResolveResultIsTerminal,
    catalog: null,
    forwardMachineHttp: async (input) => {
      calls.forwarded.push(input);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) };
    },
    decideTokens: store,
    log: () => {},
    ...overrides,
  });
  return { decider, calls, store };
}

const BODY = (over = {}) => ({ machine: SELF, id: ASK_ID, decision: 'allow', ...over });

// =============================================================================================
// The token store itself
// =============================================================================================

test('a minted token is 32 base64url bytes and is REUSED while the entry is live', () => {
  const clock = makeClock();
  const store = makeStore({ clock });
  const first = store.mint({ askId: ASK_ID, linkInstanceId: LINK });

  assert.equal(Buffer.from(first, 'base64url').length, DECIDE_TOKEN_BYTES, '32 random bytes');
  assert.match(first, /^[A-Za-z0-9_-]+$/, 'base64url, URL/header safe');
  assert.equal(store.mint({ askId: ASK_ID, linkInstanceId: LINK }), first,
    'the keepalive re-send presents the SAME token the hub already stored');
  assert.notEqual(store.mint({ askId: ASK_ID, linkInstanceId: LINK_2 }), first,
    'a different uplink connection gets its own token');
  assert.notEqual(store.mint({ askId: ASK_ID_2, linkInstanceId: LINK }), first,
    'a different ask gets its own token');
  assert.equal(store._size(), 3);
});

test('consume admits the right token exactly once — a replay is refused', () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });

  assert.deepEqual(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token }), { ok: true });
  assert.equal(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token }).ok, false, 'single use');
  assert.equal(store._size(), 0, 'the entry is gone whatever the outcome');
});

test('a wrong token is refused, and the entry it tried to use is still burned', () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });

  const wrong = store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: `${token}x` });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, 'token_mismatch');
  assert.equal(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token }).ok, false,
    'the failed attempt consumed the entry, so the real token cannot be replayed after it');
});

test('a token past its ask deadline is refused; a live one is not', () => {
  const clock = makeClock();
  const store = makeStore({ clock });
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK, expiresAt: clock.now() + 1000 });

  clock.advance(1001);
  const expired = store.consume({ askId: ASK_ID, linkInstanceId: LINK, token });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'token_expired');

  // An ask with no deadline of its own still gets one (the store's own TTL floor).
  const fallback = store.mint({ askId: ASK_ID_2, linkInstanceId: LINK, expiresAt: null });
  assert.deepEqual(store.consume({ askId: ASK_ID_2, linkInstanceId: LINK, token: fallback }), { ok: true });
});

test('dropLink kills every token of that connection and leaves the others alone', () => {
  const store = makeStore();
  const a = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const b = store.mint({ askId: ASK_ID_2, linkInstanceId: LINK });
  const other = store.mint({ askId: ASK_ID, linkInstanceId: LINK_2 });

  assert.equal(store.dropLink(LINK), 2, 'both asks held by the closed uplink are dropped');
  assert.equal(store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: a }).ok, false);
  assert.equal(store.consume({ askId: ASK_ID_2, linkInstanceId: LINK, token: b }).ok, false);
  assert.deepEqual(store.consume({ askId: ASK_ID, linkInstanceId: LINK_2, token: other }), { ok: true },
    'a token bound to another (still live) connection is untouched');
});

test('retain drops the tokens of asks that left the set, and keeps the rest', () => {
  const store = makeStore();
  store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const keep = store.mint({ askId: ASK_ID_2, linkInstanceId: LINK });

  assert.equal(store.retain([ASK_ID_2]), 1);
  assert.equal(store._size(), 1);
  assert.deepEqual(store.consume({ askId: ASK_ID_2, linkInstanceId: LINK, token: keep }), { ok: true });
});

test('the stored verifier is sha256(token) — the store never hands one back', () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const api = Object.keys(store);
  // The surface is only ever mint / verify / invalidate / frame: `admit` and `frameForSocket` (the
  // verification and minting) live here with the store, and `_size` is the test seam nothing reads.
  assert.deepEqual(
    api.filter((k) => k !== '_size').sort(),
    ['admit', 'consume', 'dropLink', 'frameForSocket', 'logRefusal', 'mint', 'retain'].sort(),
  );
  assert.equal(api.includes('get'), false, 'no reader: a token is only ever verified in place');
  assert.match(hashToken(token), /^[0-9a-f]{64}$/);
  assert.notEqual(hashToken(token), token);
});

// =============================================================================================
// The route-local admission
// =============================================================================================

test('a decision on this machine’s own uplink, with its token, is admitted and executed', async () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider, calls } = makeDecider({ store });

  const answer = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY() });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, { ok: true, state: 'resolved' });
  assert.equal(calls.execute.length, 1);
  assert.equal(calls.execute[0].approvalId, 'req-1');
  assert.equal(calls.execute[0].decision, 'allow');
  assert.equal(calls.execute[0].source, `owner-asks:${SELF}`, 'the box decided it, so the box is the decider');
});

test('a deny is admitted the same way', async () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider, calls } = makeDecider({ store });

  const answer = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY({ decision: 'deny' }) });
  assert.equal(answer.status, 200);
  assert.equal(calls.execute[0].decision, 'deny');
});

test('the owner gate still refuses a pool-uplink principal — the door is the SIBLING, not the gate', async () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider, calls } = makeDecider({ store, overrides: { ownerAuthOf: REFUSE } });

  const refused = await decider.decide({ req: uplinkReq({ token }), body: BODY() });
  assert.equal(refused.status, 403);
  // The LOCAL gate refusal names this machine as the answering machine.
  assert.deepEqual(refused.payload, { ok: false, error: 'owner_required', code: 'owner_session_required', answeredBy: SELF });
  assert.equal(calls.execute.length, 0, 'a refused gate decides nothing');

  // …and the same request through the uplink door is admitted: the gate is untouched, the door is new.
  const admitted = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY() });
  assert.equal(admitted.status, 200);
});

test('a request whose gate passed never needs the token (browser/hub door unchanged)', async () => {
  const store = makeStore();
  const { decider, calls } = makeDecider({ store });
  const req = { method: 'POST', url: '/api/owner-asks/decide', headers: {}, ctmAuth: { authenticated: true, source: 'browser', isLoopback: true } };

  const answer = await decider.decide({ req, body: BODY() });
  assert.equal(answer.status, 200);
  assert.equal(calls.execute.length, 1);
  assert.equal(store._size(), 0, 'no token was ever minted or consulted');
});

test('every missing condition refuses with the SAME 403 owner_required, and decides nothing', async () => {
  const clock = makeClock();
  const cases = [
    ['no token at all', () => ({ store: makeStore({ clock }), req: uplinkReq({}) })],
    ['empty token header', () => ({ store: makeStore({ clock }), req: uplinkReq({ token: '' }) })],
    ['a wrong token', () => {
      const store = makeStore({ clock });
      store.mint({ askId: ASK_ID, linkInstanceId: LINK });
      return { store, req: uplinkReq({ token: 'not-the-token' }) };
    }],
    ['another ask’s token', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID_2, linkInstanceId: LINK });
      return { store, req: uplinkReq({ token }) };
    }],
    ['a token minted for ANOTHER uplink connection', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK_2 });
      return { store, req: uplinkReq({ token, linkInstanceId: LINK }) };
    }],
    ['a replay (the token was already consumed)', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
      store.consume({ askId: ASK_ID, linkInstanceId: LINK, token });
      return { store, req: uplinkReq({ token }) };
    }],
    ['no ingress mark on the request', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
      return { store, req: uplinkReq({ token, linkInstanceId: '' }) };
    }],
    ['source is machine-pool, not pool-uplink', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
      return { store, req: uplinkReq({ token, source: 'machine-pool' }) };
    }],
    ['a loopback request', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
      return { store, req: uplinkReq({ token, isLoopback: true }) };
    }],
    ['unauthenticated', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
      return { store, req: uplinkReq({ token, authenticated: false }) };
    }],
    ['the uplink connection closed (dropLink)', () => {
      const store = makeStore({ clock });
      const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
      store.dropLink(LINK);
      return { store, req: uplinkReq({ token }) };
    }],
    ['not wired on this machine', () => ({ store: null, req: uplinkReq({ token: 'anything' }) })],
  ];

  for (const [label, build] of cases) {
    const { store, req } = build();
    const { decider, calls } = makeDecider({ store, overrides: { ownerAuthOf: REFUSE } });
    const answer = await decider.decideUplink({ req, body: BODY() });
    assert.equal(answer.status, 403, label);
    assert.deepEqual(answer.payload, { ok: false, error: 'owner_required' }, label);
    assert.equal(calls.execute.length, 0, `${label}: nothing was decided`);
  }
});

test('an expired token is refused by the door (the ask deadline is the token’s deadline)', async () => {
  const clock = makeClock();
  const store = makeStore({ clock });
  const expiresAt = clock.now() + 500;
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK, expiresAt });
  const asks = [hookParkAsk({ expiresAt })];
  const { decider, calls } = makeDecider({ store, asks, overrides: { ownerAuthOf: REFUSE } });

  assert.equal((await decider.decideUplink({ req: uplinkReq({ token }), body: BODY() })).status, 200, 'live before the deadline');
  clock.advance(501);
  const late = await decider.decideUplink({ req: uplinkReq({ token: store.mint({ askId: ASK_ID, linkInstanceId: LINK, expiresAt }) }), body: BODY() });
  assert.equal(late.status, 403);
  assert.equal(calls.execute.length, 1, 'only the live one decided');
});

test('the door is only for a hook-park approval — another kind is refused even with its own token', async () => {
  const store = makeStore();
  const nativeAsk = hookParkAsk({ ref: { approvalId: 'req-1', attentionKind: 'native' } });
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider, calls } = makeDecider({ store, asks: [nativeAsk], overrides: { ownerAuthOf: REFUSE } });

  const answer = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY() });
  assert.equal(answer.status, 403);
  assert.equal(calls.execute.length, 0);
});

test('only allow|deny — dismiss and choose are refused at the door', async () => {
  const store = makeStore();
  const { decider, calls } = makeDecider({ store, overrides: { ownerAuthOf: REFUSE } });

  for (const decision of ['dismiss', 'choose']) {
    const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
    const answer = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY({ decision, fingerprint: 'fp', value: 'v' }) });
    assert.equal(answer.status, 403, decision);
    assert.deepEqual(answer.payload, { ok: false, error: 'owner_required' }, decision);
  }
  assert.equal(calls.execute.length, 0);
});

test('a decide that arrives after the approval was settled is 409 already_decided, not a second answer', async () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider, calls } = makeDecider({
    store,
    overrides: { ownerAuthOf: REFUSE },
    // The executor's OWN already-resolved outcome (lib/runtime-approval-executor.js:41-49).
    execute: async (input) => { calls.execute.push(input); return { ok: true, state: 'already_resolved', decision: 'allow' }; },
  });

  const answer = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY() });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.error, 'already_decided');
  assert.equal(calls.execute.length, 1, 'it reached the one decision path — the door is not a second decider');
});

test('the door decides only THIS machine’s ask — another machine is refused (the uplink is not a proxy)', async () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider, calls } = makeDecider({ store, overrides: { ownerAuthOf: REFUSE } });

  const answer = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY({ machine: OTHER }) });
  assert.equal(answer.status, 403);
  assert.equal(calls.forwarded.length, 0, 'a refused admission never forwards either');
});

test('an ask that is gone from the local set is 409 already_decided — settled or expired, nothing decided', async () => {
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider, calls } = makeDecider({ store, asks: [], overrides: { ownerAuthOf: REFUSE } });

  const answer = await decider.decideUplink({ req: uplinkReq({ token }), body: BODY() });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.error, 'already_decided');
  assert.equal(calls.execute.length, 0, 'nothing was decided');
});

test('the 409 is ONLY for a gone ask — every identity failure in the same shape still gets the uniform 403', async () => {
  // Same empty local set (so `findAsk` yields nothing), but each caller fails an IDENTITY condition
  // that `admit` tests before it looks for the item. These must stay 403: the 409 must not become a
  // way to learn anything, or a way in.
  const cases = [
    ['unauthenticated', () => uplinkReq({ authenticated: false })],
    ['loopback', () => uplinkReq({ isLoopback: true })],
    ['not pool-uplink', () => uplinkReq({ source: 'machine-pool' })],
    ['no ingress mark', () => uplinkReq({ linkInstanceId: '' })],
    ['another machine', () => uplinkReq({})],
  ];
  for (const [label, build] of cases) {
    const store = makeStore();
    const { decider } = makeDecider({ store, asks: [], overrides: { ownerAuthOf: REFUSE } });
    const body = label === 'another machine' ? BODY({ machine: OTHER }) : BODY();
    const answer = await decider.decideUplink({ req: build(), body });
    assert.equal(answer.status, 403, label);
    assert.deepEqual(answer.payload, { ok: false, error: 'owner_required' }, label);
  }
});

// =============================================================================================
// The box's framing side
// =============================================================================================

function makeOutbox({ asks, decideTokens } = {}) {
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
  return { outbox, sockets, sent };
}

// A control socket now carries the AUTHENTICATED principal server/init/08.js
// resolves (`ws.auth`), not just the advisory `x-ctm-peer-link` header — the header alone no longer
// admits a frame, and only `auth.source === 'pool-uplink'` (non-loopback) mints a decide token.
function peerAuth(source, over = {}) {
  return { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), source, ...over };
}

function controlSocket(tag, over = {}) {
  return {
    tag,
    readyState: 1,
    peerLink: 'control',
    reachLinkInstanceId: LINK,
    reachSource: 'pool-uplink',
    auth: peerAuth('pool-uplink'),
    ...over,
  };
}

test('the frame to the box’s OWN uplink control socket carries one decideToken per hook-park ask', (t) => {
  const store = makeStore();
  const asks = [hookParkAsk(), hookParkAsk({ id: ASK_ID_2, ref: { approvalId: 'req-2', attentionKind: 'hook_park' } })];
  const { outbox, sent } = makeOutbox({ asks, decideTokens: store });
  t.after(() => outbox.stop());

  const uplink = controlSocket('uplink');
  outbox.sendTo(uplink);

  assert.equal(sent.length, 1);
  const framed = sent[0].frame.asks;
  assert.equal(framed.length, 2);
  for (const ask of framed) {
    assert.equal(typeof ask.decideToken, 'string');
    assert.ok(ask.decideToken.length > 20, `${ask.id} carries a real token`);
  }
  assert.notEqual(framed[0].decideToken, framed[1].decideToken, 'one token per ask');
  assert.equal(store._size(), 2);

  // …and the token is REALLY the one the door will accept for this connection.
  assert.deepEqual(
    store.consume({ askId: ASK_ID, linkInstanceId: LINK, token: framed[0].decideToken }),
    { ok: true },
  );
});

test('a control socket that is NOT the uplink never sees a decideToken (direct dial / browser)', (t) => {
  const store = makeStore();
  const { outbox, sent } = makeOutbox({ asks: [hookParkAsk()], decideTokens: store });
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('direct-dial', { reachSource: 'reach-grant' }));
  outbox.sendTo(controlSocket('hub-auth', { reachSource: '', auth: peerAuth(`hub:${OTHER}`) }));
  outbox.sendTo(controlSocket('no-link', { reachLinkInstanceId: '' }));

  assert.equal(sent.length, 3);
  for (const { ws, frame } of sent) {
    assert.equal(frame.asks[0].decideToken, undefined, `${ws} got no token`);
  }
  assert.equal(store._size(), 0, 'nothing was minted for a socket that is not the uplink');
});

test('a non-hook-park ask is framed unchanged (the token is minted for the hook park only)', (t) => {
  const store = makeStore();
  const { outbox, sent } = makeOutbox({ asks: [hookParkAsk({ ref: { approvalId: 'req-1', attentionKind: 'native' } })], decideTokens: store });
  t.after(() => outbox.stop());

  outbox.sendTo(controlSocket('uplink'));
  assert.equal(sent[0].frame.asks[0].decideToken, undefined);
  assert.equal(store._size(), 0);
});

test('the token lives only on the socket’s COPY — the base frame the hub fans out is token-free', (t) => {
  const store = makeStore();
  const seen = [];
  const { outbox, sockets, sent } = makeOutbox({ asks: [hookParkAsk()], decideTokens: store });
  t.after(() => outbox.stop());
  sockets.push(controlSocket('uplink'));

  // `onChange` is the hub's own local view (lib/api/owner-asks.js wires it to the hub store).
  outbox.markDirty();
  return new Promise((resolve) => {
    setTimeout(() => {
      const base = outbox.snapshot();
      assert.equal(base.asks[0].decideToken, undefined, 'snapshot() is token-free');
      assert.equal(sent.length, 1, 'the socket got exactly one frame');
      assert.equal(typeof sent[0].frame.asks[0].decideToken, 'string');
      void seen;
      resolve();
    }, 10);
  });
});

// =============================================================================================
// The hub’s side of the same token
// =============================================================================================

test('the hub strips decideToken from everything it serves, and keeps it server-side', () => {
  const hub = createOwnerAskHub({
    selfInstanceId: () => OTHER,
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 0,
    log: () => {},
  });
  hub.noteFrame(SELF, {
    type: 'owner-asks',
    machine: SELF,
    machineName: 'Box B',
    bootId: 'boot-1',
    seq: 1,
    at: 0,
    asks: [{ ...hookParkAsk(), decideToken: 'secret-token' }],
    truncated: false,
  });

  const view = hub.merged();
  const ask = view.asks.find((item) => item.id === ASK_ID);
  assert.ok(ask, 'the ask is served');
  assert.equal('decideToken' in ask, false, 'the served ask carries no token');
  assert.equal(JSON.stringify(view).includes('secret-token'), false, 'nor anywhere in the payload');
  assert.equal(hub.decideTokenFor(SELF, ASK_ID), 'secret-token', 'the server-side reader still has it');
  assert.equal(hub.decideTokenFor(SELF, 'approval:nope'), '');
  assert.equal(hub.decideTokenFor('other-machine', ASK_ID), '');
});

test('the hub forwards the token to the owning box ONLY after its own owner gate admitted', async () => {
  const forwarded = [];
  const store = makeStore();
  const token = store.mint({ askId: ASK_ID, linkInstanceId: LINK });
  const { decider } = makeDecider({
    store,
    overrides: {
      decideTokenFor: (machine, id) => (machine === OTHER && id === ASK_ID ? token : ''),
      catalog: {
        resolveForwardTarget: () => ({ ok: true, machine: OTHER, machineName: 'Hub A', machineRow: {} }),
      },
      forwardMachineHttp: async (input) => {
        forwarded.push(input);
        return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) };
      },
    },
  });

  // The hub's own gate admitted the human: the forward carries the token.
  const answer = await decider.decide({ req: uplinkReq({ token: undefined, source: 'browser', isLoopback: true }), body: BODY({ machine: OTHER }) });
  assert.equal(answer.status, 200);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].extraHeaders[TOKEN_HEADER], token);

  // A request the hub's gate REFUSED forwards nothing at all — so no token can leak out of a refusal.
  const { decider: refused } = makeDecider({
    store,
    overrides: {
      ownerAuthOf: REFUSE,
      decideTokenFor: () => token,
      catalog: { resolveForwardTarget: () => ({ ok: true, machine: OTHER, machineName: 'Hub A', machineRow: {} }) },
      forwardMachineHttp: async (input) => { forwarded.push(input); return { ok: true, status: 200, contentType: 'application/json', text: '{}' }; },
    },
  });
  const denied = await refused.decide({ req: { method: 'POST', url: '/x', headers: {} }, body: BODY({ machine: OTHER }) });
  assert.equal(denied.status, 403);
  assert.equal(forwarded.length, 1, 'the refused request forwarded nothing');
});

test('a machine whose token the hub does not hold is forwarded with no token header (byte-identical)', async () => {
  const forwarded = [];
  const { decider } = makeDecider({
    store: makeStore(),
    overrides: {
      decideTokenFor: () => '',
      catalog: { resolveForwardTarget: () => ({ ok: true, machine: OTHER, machineName: 'Hub A', machineRow: {} }) },
      forwardMachineHttp: async (input) => {
        forwarded.push(input);
        return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) };
      },
    },
  });

  const req = { method: 'POST', url: '/api/owner-asks/decide', headers: { [OWNER_ASSERT_HEADER]: '' } };
  const answer = await decider.decide({ req, body: BODY({ machine: OTHER }) });
  assert.equal(answer.status, 200);
  assert.equal(TOKEN_HEADER in forwarded[0].extraHeaders, false);
});

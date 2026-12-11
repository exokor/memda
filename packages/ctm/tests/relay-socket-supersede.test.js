'use strict';

// The HUB side: a retired box socket is remembered and NAMED on the
// next dial to that machine, so the box can terminate it instead of refusing the reloaded tab's
// keystrokes as a read-only secondary viewer.
//
// Hermetic by construction: the injected clock owns the TTL, the injected WebSocketImpl records what
// the link sent, and makeDeps assembles the whole dependency object the relay reads (the same
// harness tests/remote-machine-link.test.js and tests/relay-socket-generation-per-hop.test.js use).
//
// The box half of the contract (supersedeTargets' truth table, handleClientInfo, _viewGainId) lives
// in tests/relay-socket-supersede-box.test.js.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const link = require('../lib/remote-machine-link');
const remoteMachineCreate = require('../lib/remote-machine-create');
const retirement = require('../lib/relay-socket-retirement');
const { BOX, FakeBoxSocket, makeDeps, fakeCtx } = require('./helpers/remote-machine-link-fixtures');
const { extractFunctionSource } = require('./helpers/source-slice');

const linkSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'remote-machine-link.js'), 'utf8');

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
});

/** A box handshake carrying the box-side connection identity the hub retires and names. */
function helloWithGeneration(generation) {
  return { type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, socketGeneration: generation };
}

/**
 * Register the mirror, open `ctx`'s VIEWER link, complete the handshake with a KNOWN box generation,
 * and return the link plus the fake box socket it relays on.
 */
function viewerLink(h, mirrorId, ctx, generation) {
  h.mirrors.set(mirrorId, { machineInstanceId: BOX, machineName: 'Box Alpha' });
  assert.equal(link.interceptRelay(ctx, { type: 'attach', id: mirrorId }, h.deps), true,
    'the viewer attach opens its own link');
  const socket = FakeBoxSocket.last();
  socket.frame(helloWithGeneration(generation));
  return { link: link.linkFor(BOX, ctx), socket };
}

// =============================================================================================
// The ledger: TTL, cap, ordering, dedupe, exclude.
// =============================================================================================

describe('createRetiredSocketLedger', () => {
  test('pending() is newest-first and the TTL is measured on the injected clock', () => {
    let now = 0;
    const ledger = retirement.createRetiredSocketLedger({ now: () => now });
    assert.equal(ledger.retire('M', 11), true);
    assert.equal(ledger.retire('M', 12), true);
    assert.equal(ledger.retire('M', 13), true);
    assert.deepEqual(ledger.pending('M'), [13, 12, 11], 'newest retirement first');

    now = 119999;
    assert.deepEqual(ledger.pending('M'), [13, 12, 11], 'still inside the 120 s TTL');

    now = 120001;
    assert.deepEqual(ledger.pending('M'), [], 'past the TTL every row is gone');

    assert.deepEqual(ledger.pending('other-machine'), [], 'the ledger is per machine');
  });

  test('the cap keeps the NEWEST 32 rows per machine and evicts the oldest', () => {
    const ledger = retirement.createRetiredSocketLedger({ now: () => 0 });
    for (let generation = 1; generation <= 40; generation += 1) ledger.retire('M', generation);
    const pending = ledger.pending('M');
    assert.equal(pending.length, 32, 'never more than RETIRE_MAX_PER_MACHINE rows');
    assert.equal(pending[0], 40, 'newest first');
    assert.equal(pending[31], 9, 'exactly the oldest 8 (1..8) were evicted');
    assert.equal(pending.includes(8), false, 'the oldest left first');
    // The cap is per machine, not global.
    ledger.retire('N', 500);
    assert.deepEqual(ledger.pending('N'), [500]);
  });

  test('re-retiring a generation dedupes it and refreshes its newest-first position', () => {
    const ledger = retirement.createRetiredSocketLedger({ now: () => 0 });
    ledger.retire('M', 7);
    ledger.retire('M', 8);
    ledger.retire('M', 7);
    assert.deepEqual(ledger.pending('M'), [7, 8], 'one row per generation, newest retirement first');
  });

  test('exclude omits exactly that generation', () => {
    const ledger = retirement.createRetiredSocketLedger({ now: () => 0 });
    ledger.retire('M', 5);
    ledger.retire('M', 6);
    ledger.retire('M', 7);
    assert.deepEqual(ledger.pending('M', { exclude: 6 }), [7, 5]);
    assert.deepEqual(ledger.pending('M'), [7, 6, 5], 'a read never mutates the list');
  });

  test('retire() refuses a zero, negative, non-integer or machine-less generation', () => {
    const ledger = retirement.createRetiredSocketLedger({ now: () => 0 });
    assert.equal(ledger.retire('M', 0), false, 'generation 0 means "no hello yet"');
    assert.equal(ledger.retire('M', -1), false);
    assert.equal(ledger.retire('M', 1.5), false);
    assert.equal(ledger.retire('M', 'abc'), false);
    assert.equal(ledger.retire('', 42), false, 'no machine identity, nothing to name');
    assert.deepEqual(ledger.pending('M'), [], 'nothing was recorded');
  });

  test('clear() empties the ledger (the test seam) and the module exports its own singleton', () => {
    retirement.ledger.retire('M', 3);
    assert.deepEqual(retirement.ledger.pending('M'), [3]);
    retirement.ledger.clear();
    assert.deepEqual(retirement.ledger.pending('M'), []);
    assert.equal(retirement.RETIRE_TTL_MS, 120000);
    assert.equal(retirement.RETIRE_MAX_PER_MACHINE, 32);
    assert.equal(retirement.SUPERSEDE_LIST_MAX, 64);
  });
});

// =============================================================================================
// The reload sequence through the REAL link module: client-info carries the retired
// generation, and it is sent BEFORE this link's first attach.
// =============================================================================================

describe('the next dial names the retired socket', () => {
  test('a released viewer link retires its box generation; the next link names it in client-info', () => {
    const h = makeDeps();
    const a = fakeCtx('a');
    const b = fakeCtx('b');
    const first = viewerLink(h, 'mir-1', a.ctx, 651);

    // The browser tab reloads: the hub socket goes away, so releaseSocket closes ITS viewer link.
    link.releaseSocket(a.ctx, h.deps);
    assert.equal(first.link.closed, true, 'the reloaded tab\'s viewer link is closed outright');
    assert.deepEqual(retirement.ledger.pending(BOX), [651], 'the abandoned box generation is remembered');

    // The reloaded tab dials: a NEW viewer link for another ctx on the SAME machine.
    const second = viewerLink(h, 'mir-1', b.ctx, 654);
    assert.notEqual(second.socket, first.socket, 'the reload dialled a genuinely new box socket');

    const clientInfo = second.socket.sent[0];
    assert.equal(clientInfo.type, 'client-info', 'client-info is the FIRST upstream frame');
    assert.deepEqual(clientInfo.supersedesSocketGenerations, [651],
      'and it names the box socket this hub abandoned');
    const firstAttach = second.socket.sent.findIndex((frame) => frame.type === 'attach');
    assert.ok(firstAttach > 0, 'the link did re-attach the viewed session');
    assert.ok(second.socket.sent.indexOf(clientInfo) < firstAttach,
      'the supersede list is sent BEFORE the attach');
  });

  test('the list is idempotent: a later reconnect on the same machine still names it', () => {
    const h = makeDeps();
    const a = fakeCtx('a');
    const b = fakeCtx('b');
    viewerLink(h, 'mir-1', a.ctx, 651);
    link.releaseSocket(a.ctx, h.deps);
    const second = viewerLink(h, 'mir-1', b.ctx, 654);
    assert.deepEqual(second.socket.sent[0].supersedesSocketGenerations, [651]);

    // A box-initiated close of THIS link (not the hub abandoning it) must not add its own generation
    // to the ledger — only closeLink/_forceReconnect retire.
    second.socket.emit('close', 1006, '');
    assert.deepEqual(retirement.ledger.pending(BOX), [651], 'the death of the current socket is not a retirement');
  });
});

// =============================================================================================
// _forceReconnect retires the generation it abandons, and the reconnect's client-info
// carries it (never the generation the reconnect itself lands on).
// =============================================================================================

describe('_forceReconnect names the generation it abandons', () => {
  test('two missed pings force a reconnect whose client-info carries the old generation', () => {
    const h = makeDeps();
    const a = fakeCtx('a');
    const viewer = viewerLink(h, 'mir-1', a.ctx, 700);
    const dead = viewer.socket;
    assert.equal(viewer.link.ready, true);

    link.heartbeatTick(viewer.link, h.deps);
    link.heartbeatTick(viewer.link, h.deps);
    assert.equal(dead.terminated, false, 'two ticks are pings, not a reconnect');
    link.heartbeatTick(viewer.link, h.deps); // PING_MISS_LIMIT (2) reached -> _forceReconnect

    assert.equal(dead.terminated, true, 'the abandoned box socket is terminated');
    assert.deepEqual(retirement.ledger.pending(BOX), [700], 'abandoning a hello\'d socket retires it');

    assert.equal(h.timers.fireNextTimeout(), true, 'the reconnect timer fires the redial');
    const reconnected = FakeBoxSocket.last();
    assert.notEqual(reconnected, dead, 'the redial is a new box socket');
    reconnected.frame(helloWithGeneration(701));

    const clientInfo = reconnected.sent[0];
    assert.equal(clientInfo.type, 'client-info');
    assert.deepEqual(clientInfo.supersedesSocketGenerations, [700],
      'the reconnect names the abandoned generation and NOT the one it landed on (701)');
  });

  test('closeLink on a link that never completed a hello retires nothing', () => {
    const h = makeDeps();
    const a = fakeCtx('a');
    h.mirrors.set('mir-1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    link.interceptRelay(a.ctx, { type: 'attach', id: 'mir-1' }, h.deps);
    const socket = FakeBoxSocket.last();
    assert.ok(link.linkFor(BOX, a.ctx), 'the viewer link exists while the box has not hello\'d');
    assert.equal(socket.sent.length, 0, 'no hello yet, so no client-info went out');
    link.releaseSocket(a.ctx, h.deps);
    assert.deepEqual(retirement.ledger.pending(BOX), [], 'a socket that never hello\'d has no identity to retire');
  });
});

// =============================================================================================
// Nothing retired: the client-info frame is byte-identical to today's (no empty field).
// =============================================================================================

describe('with nothing retired the client-info frame is unchanged', () => {
  test('no supersedesSocketGenerations field at all', () => {
    const h = makeDeps();
    const a = fakeCtx('a');
    const hello = helloWithGeneration(999);
    const viewer = viewerLink(h, 'mir-1', a.ctx, 999);
    const clientInfo = viewer.socket.sent[0];
    assert.equal(clientInfo.type, 'client-info');
    assert.equal('supersedesSocketGenerations' in clientInfo, false, 'the field is added ONLY when non-empty');
    assert.deepEqual(clientInfo, remoteMachineCreate.peerClientInfoFrame(hello),
      'and the whole frame is deep-equal to the one-argument form');
  });

  test('peerClientInfoFrame ignores an empty / non-array list', () => {
    const hello = helloWithGeneration(999);
    const base = remoteMachineCreate.peerClientInfoFrame(hello);
    assert.deepEqual(remoteMachineCreate.peerClientInfoFrame(hello, { supersedesSocketGenerations: [] }), base);
    assert.deepEqual(remoteMachineCreate.peerClientInfoFrame(hello, { supersedesSocketGenerations: null }), base);
    assert.deepEqual(remoteMachineCreate.peerClientInfoFrame(hello), base);
    const listed = remoteMachineCreate.peerClientInfoFrame(hello, { supersedesSocketGenerations: [4, 5] });
    assert.deepEqual(listed.supersedesSocketGenerations, [4, 5]);
    assert.deepEqual(base, remoteMachineCreate.peerClientInfoFrame(hello), 'the base frame is never mutated');
  });
});

// =============================================================================================
// The box-side truth table (pure decision, no side effects).
// =============================================================================================

describe('supersedeTargets truth table', () => {
  // principalKey is now the ONE
  // relay-peer predicate (lib/remote-command-context.js relayPeerPrincipalKey), so the fixture is
  // the shape lib/auth-context.js really mints — `authenticated` plus the peer-control scope. The
  // pool-member twin (`machine-pool`, the `ctmpool1_` branch) is the SAME principal.
  const PEER_SCOPES = new Set(['sync', 'peer-control']);
  const peer = (instanceId) => ({
    authenticated: true, isLoopback: false, source: 'sync-peer-token', peerInstanceId: instanceId, scopes: PEER_SCOPES,
  });
  const poolPeer = (instanceId) => ({ ...peer(instanceId), source: 'machine-pool' });
  const tokenPeer = (hint) => ({
    authenticated: true, isLoopback: false, source: 'sync-peer-token', peerInstanceId: '', tokenHashPrefix: hint, scopes: PEER_SCOPES,
  });
  const poolTokenPeer = (hint) => ({ ...tokenPeer(hint), source: 'machine-pool' });
  const loopbackAuth = { source: 'loopback', isLoopback: true };
  const sock = (generation, auth, readyState = 1, clientId = `c-${generation}`) => ({ socketGeneration: generation, auth, readyState, clientId });

  test('a same-principal OPEN socket the list names is a target', () => {
    const requester = sock(654, peer('ctm-hub'));
    const listed = sock(651, peer('ctm-hub'));
    const targets = retirement.supersedeTargets({ requester, generations: [651], sockets: [requester, listed] });
    assert.deepEqual(targets, [listed]);
  });

  test('a different peerInstanceId, or an unauthenticated target, is never a target', () => {
    const requester = sock(654, peer('ctm-hub'));
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(651, peer('other-hub'))],
    }), [], 'another hub owns its own socket');
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(651, loopbackAuth)],
    }), [], 'a local loopback tab is never superseded');
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(651, undefined)],
    }), [], 'no auth is no principal');
  });

  test('a non-peer requester (loopback, owner, missing auth) supersedes nothing', () => {
    const listed = sock(651, peer('ctm-hub'));
    for (const auth of [loopbackAuth, { source: 'owner' }, undefined, { source: 'sync-peer-token' }, { source: 'machine-pool' }]) {
      assert.deepEqual(retirement.supersedeTargets({
        requester: sock(654, auth), generations: [651], sockets: [listed],
      }), [], `requester auth ${JSON.stringify(auth)} has no peer principal`);
    }
  });

  // The pool-member credential class behaves EXACTLY like the env peer bearer.
  test('a machine-pool peer is the same principal as the sync-peer bearer (pool member supersede)', () => {
    // Both ends a pool member: identical to the sync-peer case.
    const poolRequester = sock(654, poolPeer('ctm-hub'));
    const poolListed = sock(651, poolPeer('ctm-hub'));
    assert.deepEqual(
      retirement.supersedeTargets({ requester: poolRequester, generations: [651], sockets: [poolRequester, poolListed] }),
      [poolListed],
    );
    // Cross-class: the identity is the HUB, not the bearer, so a hub that switched
    // credential class still supersedes its own abandoned box socket.
    const listedSync = sock(651, peer('ctm-hub'));
    assert.deepEqual(
      retirement.supersedeTargets({ requester: poolRequester, generations: [651], sockets: [listedSync] }),
      [listedSync],
      'the pool bearer and the env bearer are one principal',
    );
    // …and never another hub's, whichever class the other hub used.
    assert.deepEqual(retirement.supersedeTargets({
      requester: poolRequester, generations: [651], sockets: [sock(651, peer('other-hub')), sock(652, poolPeer('other-hub'))],
    }), [], 'another hub owns its own sockets');
  });

  test('the machine-pool tokenHashPrefix form is a principal too, and matches only its own token', () => {
    const requester = sock(654, poolTokenPeer('1f7d89c5'));
    const listed = sock(651, poolTokenPeer('1f7d89c5'));
    assert.deepEqual(retirement.supersedeTargets({ requester, generations: [651], sockets: [listed] }), [listed]);
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(651, poolTokenPeer('a2a45301'))],
    }), [], 'a different pool token is a different principal');
  });

  test('the requester is never in its own target list', () => {
    const requester = sock(654, peer('ctm-hub'));
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [654], sockets: [requester],
    }), []);
  });

  test('the tokenHashPrefix form is a principal, and it matches only its own token', () => {
    const requester = sock(654, tokenPeer('1f7d89c5'));
    const listed = sock(651, tokenPeer('1f7d89c5'));
    assert.deepEqual(retirement.supersedeTargets({ requester, generations: [651], sockets: [listed] }), [listed]);
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(651, tokenPeer('a2a45301'))],
    }), [], 'a different single-token peer is a different principal');
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(651, peer('ctm-hub'))],
    }), [], 'the named-peer form and the token form never collapse');
    assert.equal(retirement.principalKey({ source: 'sync-peer-token' }), '', 'neither id nor hash is no principal');
    assert.equal(retirement.principalKey(peer('ctm-hub')), 'ctm-hub');
    assert.equal(retirement.principalKey(tokenPeer('abc')), 'token:abc');
    assert.equal(retirement.principalKey({ source: 'loopback' }), '');
    assert.equal(retirement.principalKey(null), '');
    // The pool-member class answers identically…
    assert.equal(retirement.principalKey(poolPeer('ctm-hub')), 'ctm-hub');
    assert.equal(retirement.principalKey(poolTokenPeer('abc')), 'token:abc');
    assert.equal(retirement.principalKey({ source: 'machine-pool' }), '', 'unauthenticated is no principal');
    // …and a peer that lacks the peer-control scope is no principal at all.
    assert.equal(retirement.principalKey({ ...peer('ctm-hub'), scopes: new Set(['sync']) }), '');
    assert.equal(retirement.principalKey({ ...poolPeer('ctm-hub'), scopes: new Set(['sync']) }), '');
  });

  test('a malformed list is ignored ENTIRELY', () => {
    const requester = sock(654, peer('ctm-hub'));
    const listed = sock(651, peer('ctm-hub'));
    const sockets = [listed];
    const bad = [
      undefined,
      null,
      '651',
      [],
      651,
      [0],
      [-1],
      [1.5],
      ['651'],
      [Number.MAX_SAFE_INTEGER + 1],
      new Array(65).fill(651),
      [651, 'abc'],
    ];
    for (const generations of bad) {
      assert.deepEqual(retirement.supersedeTargets({ requester, generations, sockets }), [],
        `generations=${JSON.stringify(generations)} must supersede nothing`);
    }
    // 64 entries is the boundary and stays valid.
    const atCap = retirement.supersedeTargets({
      requester, generations: [...new Array(63).fill(1), 651], sockets,
    });
    assert.deepEqual(atCap, [listed]);
  });

  test('only OPEN sockets (readyState 1) are targets', () => {
    const requester = sock(654, peer('ctm-hub'));
    for (const readyState of [0, 2, 3, null, undefined]) {
      const target = { socketGeneration: 651, auth: peer('ctm-hub'), readyState, clientId: 'c-651' };
      assert.deepEqual(retirement.supersedeTargets({
        requester, generations: [651], sockets: [target],
      }), [], `readyState ${readyState} is not OPEN`);
    }
    assert.equal(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(651, peer('ctm-hub'), 1)],
    }).length, 1);
  });

  test('an unlisted open socket of the same principal is untouched', () => {
    const requester = sock(654, peer('ctm-hub'));
    assert.deepEqual(retirement.supersedeTargets({
      requester, generations: [651], sockets: [sock(999, peer('ctm-hub'))],
    }), [], 'a co-viewer the hub did NOT retire keeps its socket');
  });
});

// =============================================================================================
// Caller scan: every hub teardown path that abandons a hello'd socket retires it.
// =============================================================================================

describe('the hub teardown paths call the ledger', () => {
  for (const name of ['closeLink', '_forceReconnect']) {
    test(`${name} retires the abandoned box generation`, () => {
      const source = extractFunctionSource(linkSource, name, { kind: 'function' }).text;
      assert.match(source, /relaySocketRetirement\.retireLinkSocket\(link\)/,
        `${name} must record (machineInstanceId, boxSocketGeneration) before the socket reference is lost`);
    });
  }

  test('retireLinkSocket retires only a socket that COMPLETED a hello', () => {
    retirement.ledger.clear();
    try {
      assert.equal(retirement.retireLinkSocket({ machineInstanceId: 'M', boxSocketGeneration: 0 }), false);
      assert.equal(retirement.retireLinkSocket(null), false);
      assert.equal(retirement.retireLinkSocket({ machineInstanceId: 'M', boxSocketGeneration: 651 }), true);
      assert.deepEqual(retirement.clientInfoSupersedeOptions({ machineInstanceId: 'M', boxSocketGeneration: 654 }),
        { supersedesSocketGenerations: [651] });
      assert.deepEqual(retirement.clientInfoSupersedeOptions({ machineInstanceId: 'M', boxSocketGeneration: 651 }),
        { supersedesSocketGenerations: [] }, 'never names the socket being dialed on now');
    } finally {
      retirement.ledger.clear();
    }
  });

  test('_onSocketGone does NOT retire (the box closed it — nothing was abandoned)', () => {
    const source = extractFunctionSource(linkSource, '_onSocketGone', { kind: 'function' }).text;
    assert.doesNotMatch(source, /retire/i);
  });
});

// =============================================================================================
// 50 reload cycles: one open socket per lineage, and the ledger stays bounded.
// =============================================================================================

describe('the mechanism holds under 50 reload cycles', () => {
  // Run the whole mechanism for EACH peer credential class — the env
  // `sync-peer-token` bearer and the pool member dialled with the shared pool secret
  // (`machine-pool`). The `authenticated`/peer-control shape is what lib/auth-context.js mints and
  // what the ONE predicate reads.
  for (const source of ['sync-peer-token', 'machine-pool']) {
    test(`the real ledger + the real supersedeTargets leave exactly one OPEN socket per lineage (${source})`, () => {
      const principal = {
        authenticated: true, isLoopback: false, source, peerInstanceId: 'ctm-hub', scopes: new Set(['sync', 'peer-control']),
      };
      retirement.ledger.clear(); // the ledger is a module singleton; this test owns it while it runs
      const boxSockets = []; // the BOX's own open-socket table for this peer principal
      const boxSocket = (generation) => ({
        socketGeneration: generation, auth: principal, readyState: 1, clientId: `client-${generation}`,
      });
      let generation = 1000;
      boxSockets.push(boxSocket(generation)); // the lineage's first dial, already hello'd and OPEN
      for (let cycle = 0; cycle < 50; cycle += 1) {
        const previous = generation;
        generation += 1;
        // The reload: the hub abandons `previous` (closeLink) and dials `generation`.
        assert.equal(retirement.ledger.retire(BOX, previous), true, 'the abandoned generation is retired');
        const requester = boxSocket(generation);
        boxSockets.push(requester);
        // The dialing link names what this hub abandoned, newest first, excluding itself.
        const named = retirement.ledger.pending(BOX, { exclude: generation });
        assert.ok(named.includes(previous), `cycle ${cycle}: the abandoned socket is named`);
        assert.equal(named.includes(generation), false, `cycle ${cycle}: the dialing socket never names itself`);
        // The box terminates exactly the listed, same-principal, OPEN sockets.
        const targets = retirement.supersedeTargets({ requester, generations: named, sockets: boxSockets });
        for (const target of targets) target.readyState = 2; // ws.terminate() -> CLOSING synchronously
        assert.equal(targets.length, 1, `cycle ${cycle}: exactly the one stale socket of this lineage was terminated`);

        const open = boxSockets.filter((socket) => socket.readyState === 1);
        assert.deepEqual(open.map((socket) => socket.socketGeneration), [generation],
          `cycle ${cycle}: exactly one OPEN socket remains for the lineage`);
        assert.ok(retirement.ledger.pending(BOX).length <= retirement.RETIRE_MAX_PER_MACHINE,
          `cycle ${cycle}: the ledger never exceeds its cap`);
      }
      assert.equal(boxSockets.length, 51, 'the first dial plus 50 reload dials');
      assert.equal(retirement.ledger.pending(BOX).length, 32, 'and the ledger held the newest 32');
      retirement.ledger.clear();
    });
  }
});

'use strict';

// tests/pool-uplink-boot.test.js — `uplinkSummary`, the projection `GET /api/machines` carries as
// `selfHub.uplink`. Split out of tests/machines-reach.test.js, which is at its 1500-line cap.
//
// @test-inputs: ../lib/pool-uplink-boot.js ../lib/relay-edge-refusal.js ../lib/member-dial-candidates.js ../lib/machine-access-status.js ../lib/pool-uplink.js ../lib/reach-dialer.js ../lib/hub-bridge-mesh.js ../lib/remote-machine-link.js ../lib/remote-machine-link/

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

// ── the uplink projection GET /api/machines carries ─────────────────
// `uplinkSummary` is the ONE reader of "this Mac is away": the live dial loop's status, the uplink's own
// linked signal off this box's hub map, and the coordinator row's PUBLIC origin (its dial list, the
// LAN entries skipped — `selfUrls()` order). Everything is injected here, so no module cache is
// touched and the real classifier is exercised on real addresses.
const { uplinkSummary, startPoolUplinkAtBoot, clearTransportFailVerdicts, _resetOriginVerdictsForTests } = require('../lib/pool-uplink-boot');
const { classifyProbePath } = require('../lib/machine-access-status');
const poolUplinkModule = require('../lib/pool-uplink');
const reachDialerModule = require('../lib/reach-dialer');

/** A boot-state double whose registry answers one coordinator row, plus the two other projections. */
function uplinkRig({ armed = true, state = 'dialing', coordinatorId = 'coord', machines = null, listThrows = false, kinds = { direct: false, uplink: true } } = {}) {
  const rows = machines || [{
    instanceId: 'coord', displayName: 'Hub One',
    urls: ['http://[fd00::a]:3456', 'https://hub-one.example:3456'],
  }];
  return {
    S: {
      machineRegistry: {
        listMachines: () => {
          if (listThrows) throw new Error('no registry');
          return { machines: rows };
        },
      },
      dbModule: {},
    },
    uplinkModule: { status: () => ({ armed, state, coordinatorId }) },
    hubBridgeBox: { hubLinkKinds: () => kinds },
    classifyProbePath,
  };
}

test('an UNARMED (or absent) uplink projects null — the key stays, the fact does not', () => {
  assert.equal(uplinkSummary(uplinkRig({ armed: false, state: 'waiting' })), null);
  assert.equal(uplinkSummary(uplinkRig({ armed: null })), null, 'only `armed === true` is armed');
  assert.equal(uplinkSummary(uplinkRig({ armed: 'true' })), null, 'a truthy string is not the armed flag');
  assert.equal(uplinkSummary({}), null, 'no deps at all');
  assert.equal(uplinkSummary({ S: {} }), null, 'no uplink module on the boot state');
  assert.equal(uplinkSummary({ uplinkModule: null, S: null }), null);
});

test('the uplink rides `S.poolUplink`, and a registry-less call still projects', () => {
  const projected = uplinkSummary({
    S: { poolUplink: { status: () => ({ armed: true, state: 'waiting', coordinatorId: 'coord' }) } },
    hubBridgeBox: { hubLinkKinds: () => ({ direct: false, uplink: true }) },
    classifyProbePath: classifyProbePath,
  });
  assert.deepEqual(projected, { state: 'waiting', coordinatorId: 'coord', coordinatorName: '', linked: true, openUrl: '' },
    'no registry read is "no coordinator row", never a throw');
});

test('an armed, LINKED uplink projects the coordinator, its name and its PUBLIC origin', () => {
  const out = uplinkSummary(uplinkRig());
  assert.deepEqual(out, {
    state: 'dialing',
    coordinatorId: 'coord',
    coordinatorName: 'Hub One',
    linked: true,
    // LAN first in the row's own dial list, so the public origin is the LAST entry — and the LAN url
    // is skipped, never offered as "open them".
    openUrl: 'https://hub-one.example:3456',
  });
  assert.equal(uplinkSummary(uplinkRig({ kinds: { direct: true, uplink: false } })).linked, false,
    'a DIRECT link is not this member’s uplink');
  assert.equal(uplinkSummary(uplinkRig({ kinds: {} })).linked, false, 'an unknown id is never linked');
});

test('openUrl is the LAST non-LAN entry — a LAN url is skipped, never linked', () => {
  // Only LAN urls: nothing to open (a LAN address is not a way in from away).
  const lanOnly = uplinkRig({ machines: [{ instanceId: 'coord', displayName: 'Hub One', urls: ['http://[fd00::a]:3456', 'http://[fd00::b]:3456'] }] });
  assert.equal(uplinkSummary(lanOnly).openUrl, '');
  // LAN entries in EITHER position: the public one is picked, and the row's `url` is the fallback list.
  const lanFirst = uplinkRig({ machines: [{ instanceId: 'coord', displayName: 'Hub One', urls: ['http://[fd00::a]:3456', 'https://hub-one.example:3456', 'http://[fd00::c]:3456'] }] });
  assert.equal(uplinkSummary(lanFirst).openUrl, 'https://hub-one.example:3456');
  const urlOnly = uplinkRig({ machines: [{ instanceId: 'coord', displayName: 'Hub One', url: 'https://hub-one.example:3456' }] });
  assert.equal(uplinkSummary(urlOnly).openUrl, 'https://hub-one.example:3456', '`url` is the fallback list');
  // No coordinator ROW at all (or one with no address): the banner still stands, with no link.
  const noRow = uplinkSummary(uplinkRig({ machines: [{ instanceId: 'other', displayName: 'Other' }] }));
  assert.equal(noRow.openUrl, '');
  assert.equal(noRow.coordinatorName, '');
  assert.equal(noRow.linked, true, 'the link is this box’s own hub map, not the registry row');
});

test('any fault in the projection is null — it never fails /api/machines', () => {
  assert.equal(uplinkSummary(uplinkRig({ listThrows: true })), null, 'an unreadable registry');
  assert.equal(uplinkSummary({ S: { machineRegistry: { listMachines: () => ({ machines: [] }) } }, uplinkModule: { status: () => { throw new Error('boom'); } } }), null, 'a throwing status()');
  const throwingBox = uplinkRig();
  throwingBox.hubBridgeBox = { hubLinkKinds: () => { throw new Error('no hub map'); } };
  assert.equal(uplinkSummary(throwingBox), null, 'a throwing hub map');
  const throwingClassify = uplinkRig();
  throwingClassify.classifyProbePath = () => { throw new Error('no classifier'); };
  assert.equal(uplinkSummary(throwingClassify), null, 'a throwing classifier');
});

// ── the attach's peer header, and a dial loop that ends without a link ────
// The pool uplink dials over the reach transport (lib/reach-dialer.js, unchanged for GRANT links), and
// the coordinator resolves a POOL attach's peer from the `x-ctm-sync-peer` header — lib/reach-links.js
// `_verifyPoolAttach` → lib/auth-context.js `resolveSyncPeerToken`, which falls back to
// `pool-<poolId>` when the header is absent and then matches no link row. So a pool attach that does
// not NAME its peer is refused 401 BEFORE the upgrade, the reach dialer marks its one record orphaned
// and ENDS the loop — and the uplink, whose `dialing` flag gates every start rule, must notice that
// rather than keep reporting a link it never had.

const POOL_TOKEN = 'ctmpool1_poolfix.cG9vbC11cGxpbmstYXR0YWNoLXNlY3JldA';

/** The upgrade `lib/reach-dialer.js` opens, recorded: `last()` is the most recent one. */
function dialRig() {
  const opened = [];
  class FakeWebSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.closed = null;
      opened.push(this);
    }
    close(code, reason) { this.closed = { code, reason }; }
    ping() { /* the fake never answers a pong — this file never reaches a ping tick */ }
  }
  // The two seams the loop would otherwise build itself: an h2 duplex wrapper and a served session.
  // Both are inert — this file is about the upgrade's HEADERS and about who notices the loop ending.
  const inert = () => ({ close() { /* no session to tear down */ } });
  return { opened, FakeWebSocket, inert, last: () => opened[opened.length - 1] };
}

test('the pool uplink’s attach names the peer its announce already sends', () => {
  const rig = dialRig();
  const announces = [];
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => 'box-c',
    selfName: () => 'Box C',
    fetchImpl: async (url, options) => { announces.push({ url, ...options }); return { status: 200 }; },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });
  assert.equal(dialer.start({ urls: ['http://coord:6600'], coordinatorId: 'coord' }), 1,
    'one loop is standing (lib/reach-dialer.js `start()` answers its loop count)');

  const ws = rig.last();
  assert.equal(ws.url, 'ws://coord:6600/api/reach/attach', 'the dial is still the reach attach path');
  const headers = ws.options.headers;
  assert.equal(headers['x-ctm-sync-peer'], 'box-c', 'the upgrade names the peer the coordinator resolves the pool row by');
  assert.equal(headers.authorization, `Bearer ${POOL_TOKEN}`, 'with the same pool credential');
  // The attach also PROVES the peer it names — an RFC 9421 signature over the
  // upgrade's method+path, keyed by the named peer, so the coordinator resolves the row by proof.
  assert.match(headers['signature-input'], /keyid="box-c"/, 'the attach proves the peer it names');
  assert.match(headers['signature-input'], /"@method"\s+"@path"/, 'over the upgrade method+path');
  assert.ok(String(headers['content-digest']).startsWith('sha-256=:'), 'empty-body digest');
  assert.ok(String(headers.signature).startsWith('peer=:'), 'and the signature itself');
  assert.deepEqual(Object.keys(headers).sort(),
    ['authorization', 'content-digest', 'signature', 'signature-input', 'x-ctm-sync-peer']);
  assert.equal(ws.options.perMessageDeflate, false);
  // lib/reach-dialer.js now bounds the opening handshake, so the pool dial carries the same 10 s deadline as every other peer dial.
  assert.equal(ws.options.handshakeTimeout, 10000);

  assert.equal(announces.length, 1, 'the announce landed');
  assert.equal(announces[0].url, 'http://coord:6600/api/reach/links', 'POST /api/reach/links creates the row');
  assert.equal(announces[0].headers['x-ctm-sync-peer'], 'box-c', 'the announce and the attach name the SAME peer');
  assert.equal(announces[0].headers.authorization, `Bearer ${POOL_TOKEN}`, 'with the same pool credential');

  // A dialer with NO usable id no longer dials at all — it announces nothing and opens no socket,
  // naming the wiring fault `no_self_id`. (This replaces an older assertion that an id-less dialer
  // opened a header-less attach: that silent path is exactly how the `ctm-unknown-host-3456`
  // placeholder became an invisible link.) The full matrix lives in tests/pool-uplink-self-id.test.js.
  const anonymous = dialRig();
  const idless = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => '',
    fetchImpl: async () => ({ status: 200 }),
    WebSocketImpl: anonymous.FakeWebSocket,
    createWebSocketStream: anonymous.inert,
    serveLink: anonymous.inert,
  });
  assert.equal(idless.start({ urls: ['http://coord:6600'], coordinatorId: 'coord' }), false,
    'no id ⇒ start() refuses');
  assert.equal(anonymous.opened.length, 0, 'no id ⇒ no attach is opened');
  assert.equal(idless.lastError(), 'no_self_id', 'and the refusal is named');
});

test('a grant-style record without attachHeaders dials with exactly the old headers', () => {
  const rig = dialRig();
  const grantRecord = {
    grantId: 'g-1',
    attachToken: 'ctmattach1_abcd.secret',
    urls: ['http://b.example:6600'],
    revokedAt: null,
    orphanedAt: null,
    expiresAt: null,
  };
  const dialer = reachDialerModule.createReachDialer({
    grants: { get: (id) => (String(id) === grantRecord.grantId ? grantRecord : null), list: () => [grantRecord] },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });
  assert.equal(dialer.kick('g-1'), true);
  assert.deepEqual(rig.last().options, {
    headers: { authorization: 'Bearer ctmattach1_abcd.secret' },
    perMessageDeflate: false,
    handshakeTimeout: 10000, // Every peer dial is bounded now (lib/reach-dialer.js)
  }, 'no attachHeaders, no extra header: the grant link’s headers are unchanged');

  // …and the same for every shape a record could hand over by mistake. Only a plain object of string
  // values is honoured; everything else leaves the bearer alone.
  const giveaways = [
    undefined, null, [], 'x-ctm-sync-peer: box-c', 7,
    { 'x-ctm-sync-peer': 7 },
    { 'x-ctm-sync-peer': null },
    { 'x-ctm-sync-peer': undefined },
    { 'x-ctm-sync-peer': ['box-c'] },
    { '': 'nameless' },
  ];
  for (const attachHeaders of giveaways) {
    const record = { ...grantRecord, grantId: 'g-2', attachHeaders };
    const each = reachDialerModule.createReachDialer({
      grants: { get: () => record, list: () => [record] },
      WebSocketImpl: rig.FakeWebSocket,
      createWebSocketStream: rig.inert,
      serveLink: rig.inert,
    });
    assert.equal(each.kick('g-2'), true, `dialled with ${JSON.stringify(attachHeaders)}`);
    assert.deepEqual(rig.last().options.headers, { authorization: 'Bearer ctmattach1_abcd.secret' },
      `nothing but the bearer for ${JSON.stringify(attachHeaders)}`);
  }
});

test('attachHeaders can never replace the credential the dial attaches with', () => {
  const rig = dialRig();
  const record = {
    grantId: 'g-3',
    attachToken: 'ctmattach1_real.secret',
    urls: ['http://b.example:6600'],
    revokedAt: null,
    orphanedAt: null,
    expiresAt: null,
    attachHeaders: {
      authorization: 'Bearer impostor',
      Authorization: 'Bearer impostor-2',
      AUTHORIZATION: 'Bearer impostor-3',
      'x-ctm-sync-peer': 'box-c',
    },
  };
  const dialer = reachDialerModule.createReachDialer({
    grants: { get: () => record, list: () => [record] },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });
  assert.equal(dialer.kick('g-3'), true);
  const headers = rig.last().options.headers;
  assert.equal(headers.authorization, 'Bearer ctmattach1_real.secret', 'the dialer’s own bearer always wins');
  assert.deepEqual(Object.keys(headers), ['x-ctm-sync-peer', 'authorization'],
    'exactly one authorization, whatever case the record spelled it in');
  assert.equal(headers['x-ctm-sync-peer'], 'box-c', 'and the other header still rides along');
});

test('a dial loop that ended without a link is noticed — the uplink drops to not-dialing', () => {
  const calls = { start: [], stop: 0 };
  let live = true;
  let probe = { reachable: false, lan: false };
  let lanOk = false;
  const uplink = poolUplinkModule.createPoolUplink({
    enabled: true,
    assignment: () => ({ coordinatorId: 'coord', selfId: 'me', urls: ['http://pub.coord'] }),
    probeReader: () => probe,
    lanReader: () => lanOk,
    dialer: {
      start: (args) => { calls.start.push({ ...args }); live = true; },
      stop: () => { calls.stop += 1; },
      isLive: () => live,
    },
  });
  assert.equal(uplink.tick(), 'dialing', 'this member cannot reach the coordinator’s LAN url: it dials');
  assert.equal(calls.start.length, 1);

  // 401: lib/reach-dialer.js marks the record orphaned and ENDS the loop. `dialing` must not survive it.
  live = false;
  probe = { reachable: true, lan: false }; // reached, but not over a LAN url: neither rule fires yet
  lanOk = true;
  assert.equal(uplink.tick(), 'waiting', 'the rules say nothing yet — and the tick says so, honestly');
  assert.equal(uplink.isDialing(), false, 'a loop that ended is not a live link');
  assert.equal(uplink.status().state, 'waiting', 'and the state does not keep claiming a link either');
  assert.equal(uplink.status().lastError, 'attach_refused', 'the tick names WHY it is not dialing');
  assert.equal(calls.stop, 0, 'a loop that already ended is not stopped a second time');

  // A later tick whose rules still say "dial" starts it again — no second timer, no busy retry.
  lanOk = false;
  assert.equal(uplink.tick(), 'dialing');
  assert.equal(calls.start.length, 2, 'the no-LAN rule dialled again');

  // The same drop on a tick whose probe is UNKNOWN (a boot grace, or a degraded reader) is just as
  // honest: no rule runs, and the pipeline is not left reading `dialing` behind a dead loop.
  live = false;
  probe = null;
  calls.start.length = 0;
  assert.equal(uplink.tick(), 'waiting', 'an unknown probe reports the dropped loop, it does not hide it');
  assert.equal(uplink.isDialing(), false);
  assert.equal(uplink.status().lastError, 'attach_refused');
  assert.deepEqual(calls.start, [], 'and it does not dial on an unknown reading');
});

test('a refused (401) attach is dropped on the next tick and re-dialled with a fresh announce', () => {
  const rig = dialRig();
  const announces = [];
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => 'box-c',
    fetchImpl: async (url, options) => { announces.push(options.headers); return { status: 200 }; },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });
  const uplink = poolUplinkModule.createPoolUplink({
    enabled: true,
    assignment: () => ({ coordinatorId: 'coord', selfId: 'box-c', urls: ['http://coord:6600'] }),
    probeReader: () => ({ reachable: true, lan: false }),
    lanReader: () => false,
    dialer,
  });
  assert.equal(dialer.isLive(), false, 'nothing has dialled yet');
  assert.equal(uplink.tick(), 'dialing');
  assert.equal(dialer.isLive(), true, 'the loop stands while it dials');
  assert.equal(announces.length, 1);
  assert.equal(announces[0]['x-ctm-sync-peer'], 'box-c');

  // The coordinator refuses the upgrade before the handshake — the exact 401 path.
  rig.last().emit('unexpected-response', {}, { statusCode: 401 });
  assert.equal(dialer.isLive(), false, 'lib/reach-dialer.js ended the loop');
  assert.ok(dialer._record.orphanedAt, 'and left the mark its own `_dialable()` refuses to dial through');
  assert.deepEqual(dialer.status(), [], 'no loop is left behind');

  // These rules still say "dial" (the member cannot reach the coordinator’s LAN url), so the SAME tick
  // that notices the death starts a fresh loop — preceded by a fresh announce of the row.
  assert.equal(uplink.tick(), 'dialing');
  assert.equal(rig.opened.length, 2, 'a second attach was opened');
  assert.equal(dialer._record.orphanedAt, null, 'the fresh start cleared the orphan mark');
  assert.equal(announces.length, 2, 'and re-announced the link row first');
  assert.equal(announces[1]['x-ctm-sync-peer'], 'box-c');
  assert.equal(dialer.isLive(), true);
  assert.equal(uplink.status().lastError, '', 'a live dial is not an error');
});

// ── the missing logger ────────────
// The defect: `startPoolUplinkAtBoot` passed `uplink.start` no `logger`, so `lib/pool-uplink.js` —
// which only ever logs through an injected logger — wrote no lines while a member dialled a dead
// loopback forward. The seam is the module boundary: the boot calls `uplink.start(deps)`, so a
// test patches that one method and inspects the `deps` production really passes (nothing is injected).

test('the production boot wiring hands the uplink a console logger', () => {
  const realStart = poolUplinkModule.start;
  const realLog = console.log;
  const realWarn = console.warn;
  const captured = [];
  const lines = { log: [], warn: [] };
  poolUplinkModule.start = (deps) => { captured.push(deps); return true; };
  console.log = (...args) => { lines.log.push(args); };
  console.warn = (...args) => { lines.warn.push(args); };
  try {
    const S = {
      populationConfiguration: {
        currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } }),
        activePoolId: () => 'pool-1',
      },
      machineRegistry: { listMachines: () => ({ machines: [{ instanceId: 'coord', url: 'http://coord.example.test:3456' }] }) },
      dbModule: {},
      populationSelfInstanceId: () => 'me',
      _ctmStartTime: 0,
      _listenerServers: [],
      _reachAppServer: null,
    };
    const uplink = startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
      dialer: { start: () => 1, stop: () => {}, isLive: () => true, status: () => [] },
    });

    assert.equal(uplink, poolUplinkModule, 'the module is kept on S for shutdown');
    assert.equal(S.poolUplink, poolUplinkModule);
    assert.equal(captured.length, 1, 'exactly one uplink.start() call');

    const logger = captured[0].logger;
    assert.equal(typeof logger.info, 'function', 'production passes a logger (the wiring that was missing)');
    assert.equal(typeof logger.warn, 'function');
    // The candidate KINDS reader rides along too, on its own dep (never a key on assignment()).
    assert.equal(typeof captured[0].candidateKinds, 'function', 'the kinds reader is wired');
    // `_poolPlan` now reads the APPLICATION dial list, which classifies each candidate by what its URL
    // IS (`classifyDialUrl`), never by the row field it came from. The coordinator's own unpinned
    // `http://…:3456` row url is `other`; only a PINNED LAN url is `lan` and a relay origin/alias stays
    // a bootstrap candidate. This read `row` under the older `memberDialCandidates` spelling.
    assert.deepEqual(captured[0].candidateKinds(), ['other'], 'the coordinator row’s own (unpinned) url classifies as `other`');

    // …and it writes to this box's own console, prefixed like the neighbouring modules.
    logger.info('[pool-uplink] dialing the coordinator', { state: 'dialing' });
    logger.warn('[pool-uplink] dial failed', { state: 'dial_failed' });
    assert.equal(lines.log.length, 1, 'info goes to console.log');
    assert.equal(lines.warn.length, 1, 'warn goes to console.warn');
    assert.equal(lines.log[0][0], '[pool-uplink] dialing the coordinator');
    assert.deepEqual(lines.log[0][1], { state: 'dialing' });
  } finally {
    poolUplinkModule.start = realStart;
    console.log = realLog;
    console.warn = realWarn;
  }
});

test('the logger seam can silence the wiring (null) and a passed logger is used verbatim', () => {
  const realStart = poolUplinkModule.start;
  const captured = [];
  poolUplinkModule.start = (deps) => { captured.push(deps); return true; };
  try {
    const S = {
      populationConfiguration: {
        currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } }),
        activePoolId: () => 'pool-1',
      },
      machineRegistry: { listMachines: () => ({ machines: [] }) },
      dbModule: {},
      populationSelfInstanceId: () => 'me',
      _ctmStartTime: 0,
      _listenerServers: [],
      _reachAppServer: null,
    };
    startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
      dialer: { start: () => 1, stop: () => {}, isLive: () => true, status: () => [] },
      logger: null,
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].logger, null, 'the seam overrides the production logger');
  } finally {
    poolUplinkModule.start = realStart;
  }
});

// ── a hub-side control link to the coordinator ───────────
// On a member that is the coordinator's HUB, `box.hubLinkKinds(coordinatorId)` reads this box's map of
// hubs that dialled IT — empty there — so after every `'lan'` stop the probe read `reachable:false`, the
// uplink re-dialled and never linked. The hub-side term adds the OTHER direction: a READY control link
// this box holds to the coordinator as one of its boxes. That link is member → coordinator, so it counts
// only as CORROBORATION — while this member's own uplink is linked — never on its own: a one-way member
// (its control link ready, the coordinator unable to dial it back) would otherwise never start the uplink
// that is its only way in. `probeReader` is captured off the real `uplink.start(deps)` (the same seam the
// logger tests use), so the production wiring — including the hub map and the uplink-state read — is what
// is exercised.

const MESH_INTERVAL_MS_FOR_GRACE = require('../lib/hub-bridge-mesh').MESH_INTERVAL_MS;

/**
 * Boot `startPoolUplinkAtBoot` with a fake dialer and capture the `deps` it hands `uplink.start`.
 * `linked` (default true) is what this member's OWN uplink reports: the probe reads it (`_isLinked`), and
 * a stubbed `start` never configures the module singleton, so the rig configures it here.
 */
function probeRig({ machineLink, clockStart = 1_000_000, linked = true } = {}) {
  const realStart = poolUplinkModule.start;
  const captured = [];
  poolUplinkModule.start = (deps) => { captured.push(deps); return true; };
  const dialer = {
    start: () => 1, stop: () => {}, isLive: () => true,
    status: () => (linked ? [{ state: 'connected' }] : []),
  };
  poolUplinkModule.configure({ dialer, enabled: false });
  const clock = { t: clockStart };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } }),
      activePoolId: () => 'pool-1',
    },
    machineRegistry: { listMachines: () => ({ machines: [{ instanceId: 'coord', displayName: 'Hub One', url: 'http://192.0.2.10:3456' }] }) },
    dbModule: {},
    populationSelfInstanceId: () => 'me',
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
    dialer,
    logger: null,
    now: () => clock.t,
    machineLink,
  });
  return {
    probe: captured[0].probeReader,
    pastGrace: () => { clock.t += 2 * MESH_INTERVAL_MS_FOR_GRACE; },
    restore: () => { poolUplinkModule.start = realStart; poolUplinkModule._resetForTests(); },
  };
}

test('a READY hub-side control link to the coordinator reads reachable (no hub-map link)', () => {
  const rig = probeRig({ machineLink: { linkFor: (id) => (id === 'coord' ? { ready: true } : null) } });
  try {
    assert.equal(rig.probe(), null, 'inside the boot grace the probe is UNKNOWN, hub link or not');
    rig.pastGrace();
    // The real hub map is empty in this process, so the OLD code read { reachable:false } here.
    assert.deepEqual(rig.probe(), { reachable: true, lan: false },
      'a ready control link to the coordinator is reachability, even with an empty hub map');
  } finally {
    rig.restore();
  }
});

test('the same ready hub-side link with NO standing uplink reads unreachable — it proves only member → coordinator', () => {
  // The one-way member: its control link to the coordinator is ready, but the coordinator cannot dial it
  // back, so the uplink never links. The hub-side term must not hold the probe at reachable by itself.
  const rig = probeRig({ machineLink: { linkFor: (id) => (id === 'coord' ? { ready: true } : null) }, linked: false });
  try {
    rig.pastGrace();
    assert.deepEqual(rig.probe(), { reachable: false, lan: false },
      'a hub-side link alone is not reachability — the coordinator reaches a member over the member’s own url');
  } finally {
    rig.restore();
  }
});

test('a non-ready (or absent) hub-side link still reads unreachable', () => {
  const notReady = probeRig({ machineLink: { linkFor: () => ({ ready: false }) } });
  try {
    notReady.pastGrace();
    assert.deepEqual(notReady.probe(), { reachable: false, lan: false }, 'a dialing/closed link is not reachable');
  } finally {
    notReady.restore();
  }

  const noLink = probeRig({ machineLink: { linkFor: () => null } });
  try {
    noLink.pastGrace();
    assert.deepEqual(noLink.probe(), { reachable: false, lan: false }, 'no link row for the coordinator');
  } finally {
    noLink.restore();
  }

  // A throwing link module (or a tree with none) is simply "no ready control link" — never an escape.
  const throwing = probeRig({ machineLink: { linkFor: () => { throw new Error('no link store'); } } });
  try {
    throwing.pastGrace();
    assert.deepEqual(throwing.probe(), { reachable: false, lan: false }, 'a throwing linkFor degrades to false');
  } finally {
    throwing.restore();
  }
});

// ── a one-way member: a hub-side control link alone is NOT reachability ──────────────────────────
// Member M holds a READY control link to coordinator C (M dialled it) and M reaches C's LAN url, but C
// cannot dial M (every C → M dial times out). That link proves only M → C: C reaches a member over the
// member's OWN url (lib/remote-machine-link-retarget.js dials the member's persisted url, or the
// member's uplink egress), never over a link the member dialled. So the hub-side term must not, on its
// own, hold the probe at reachable — M's uplink is its only way in, and the start rule must dial it
// within CONSECUTIVE_TICKS ticks. The REAL uplink runs here (no `start` stub) so the rule machine
// actually decides; the dialer is a fake and the clock is injected.

/** Boot the real uplink against a coordinator row that IS LAN-reachable, plus a hub-side link reader. */
function oneWayRig({ machineLink, linked = false } = {}) {
  const starts = [];
  let connected = linked;
  const clock = { t: 1_000_000 };
  const dialer = {
    start: (args = {}) => { starts.push({ coordinatorId: args.coordinatorId, urls: [...(args.urls || [])], reason: args.reason }); },
    stop: () => {},
    isLive: () => true,
    status: () => (connected ? [{ state: 'connected' }] : []),
  };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } }),
      activePoolId: () => 'pool-1',
    },
    // C is 'reachable' over a local-network path — i.e. `lanReader()` is true, so the `lan_unknown`
    // start rule is silent and only the `unreachable` rule can dial. This is the incident's shape: M
    // reaches C's LAN url (its own requests succeed) while C cannot dial M.
    machineRegistry: {
      listMachines: () => ({
        machines: [{
          instanceId: 'coord', displayName: 'Hub One', url: 'http://192.0.2.10:3456',
          health: 'reachable', lastProbePath: { kind: 'local_network' },
        }],
      }),
    },
    dbModule: {},
    populationSelfInstanceId: () => 'me',
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
    dialer,
    logger: null,
    now: () => clock.t,
    machineLink,
    mesh: null,
    outboundOnly: () => false,
  });
  return {
    starts,
    setLinked: (v) => { connected = v === true; },
    pastGrace: () => { clock.t += 2 * MESH_INTERVAL_MS_FOR_GRACE; },
  };
}

test('a one-way member (a ready hub-side link, the coordinator cannot dial it) starts its uplink (reason unreachable)', () => {
  const rig = oneWayRig({ machineLink: { linkFor: (id) => (id === 'coord' ? { ready: true } : null) } });
  try {
    assert.equal(poolUplinkModule.status().state, 'waiting', 'inside the boot grace the probe is UNKNOWN — no rule decides');
    assert.equal(rig.starts.length, 0, 'nothing dialled inside the grace');
    rig.pastGrace();
    assert.equal(poolUplinkModule.tick(), 'waiting', 'tick 1: the unreachable rule has not reached CONSECUTIVE_TICKS yet');
    assert.equal(poolUplinkModule.tick(), 'dialing', 'tick 2: the one-way member dials — a hub-side link alone is not reachability');
    assert.equal(rig.starts.length, 1, 'exactly one dial loop');
    assert.equal(rig.starts[0].reason, 'unreachable', 'it dialled from the unreachable rule, not lan_unknown');
  } finally {
    poolUplinkModule.stop();
    poolUplinkModule._resetForTests();
  }
});

test('a two-way LAN member (the coordinator holds a link to it) never dials — unchanged', () => {
  // The coordinator reaches this member over a hub link it dialled itself, so `hubLinkKinds` reports
  // it. The probe reads reachable with no hub-side term involved: the loop waits and never dials. The
  // box's hub map is stubbed by hand (the real one is empty in this process).
  const box = require('../lib/hub-bridge-box');
  const realKinds = box.hubLinkKinds;
  box.hubLinkKinds = () => ({ direct: true, uplink: false });
  const rig = oneWayRig({ machineLink: { linkFor: () => null } });
  try {
    rig.pastGrace();
    assert.equal(poolUplinkModule.tick(), 'waiting', 'a two-way LAN member never dials');
    assert.equal(poolUplinkModule.tick(), 'waiting', 'and stays waiting');
    assert.equal(rig.starts.length, 0, 'no dial loop');
  } finally {
    poolUplinkModule.stop();
    poolUplinkModule._resetForTests();
    box.hubLinkKinds = realKinds;
  }
});

// ── the relay EDGE refusing NEW connections ──────────────────────────────────────────────────────
// A relay account over its data quota makes the edge RESET every new TLS connection, so EVERY
// relay-class proof — the coordinator's `relay` origin AND its `alias` anchor — fails with a
// reset-class cause while the box logs the same origin-proof failure every cycle. lib/relay-edge-refusal.js
// is the pure leaf that names that state (`{state:'refusing_new_connections', since, kinds}`);
// lib/pool-uplink-boot.js reads it off the landed verdicts, exposes it on the uplink status (and so on
// `uplinkSummary`), and prints ONE entry line and ONE exit line per transition — never one per proof.

const EDGE = require('../lib/relay-edge-refusal');

test('relay edge leaf: isResetClassCause names the reset class — and nothing else', () => {
  for (const cause of ['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'SSL_ERROR_SYSCALL', 'machine_tls_handshake_timeout']) {
    assert.equal(EDGE.isResetClassCause(cause), true, cause);
  }
  assert.equal(EDGE.isResetClassCause('read ECONNRESET'), true, 'the errno inside a longer message');
  assert.equal(EDGE.isResetClassCause('socket hang up'), true, 'node’s own wording for a reset before a response');
  assert.equal(EDGE.isResetClassCause('tls: ERR_SSL_PROTOCOL_ERROR'), true, 'a TLS handshake reset, named anywhere in the message');
  for (const cause of ['', '   ', null, undefined, 0, ['ECONNRESET'], { code: 'ECONNRESET' }, 'ETIMEDOUT', 'no_verdict', 'probe_failed', 'http_503', 'machine_tls_pin_missing']) {
    assert.equal(EDGE.isResetClassCause(cause), false, JSON.stringify(cause));
  }
  // ...and only a STRING is read at all: a value that merely stringifies to a reset name (an array) or a
  // wrapper object is not evidence, so it must not put the edge in the refusing state.
  assert.equal(EDGE.relayEdgeState({ relay: { ok: false, cause: ['ECONNRESET'], since: 1 } }, 9), null);
});

test('relay edge leaf: safeRelayEdge never throws, and never invents a refusal', () => {
  const refusal = { state: 'refusing_new_connections', since: 1_700_000_000_000, kinds: ['relay', 'alias'] };
  // the whole point of the seam: a status read reaches this, so a reader FAULT is "no refusal known".
  assert.equal(EDGE.safeRelayEdge(() => { throw new Error('verdict store unreadable'); }), null);
  assert.equal(EDGE.safeRelayEdge(() => refusal), refusal, 'a real refusal passes through by identity');
  for (const junk of [undefined, null, {}, { state: 'accepting' }, 'refusing_new_connections', 0]) {
    assert.equal(EDGE.safeRelayEdge(() => junk), null, JSON.stringify(junk));
  }
  // a reader that is not a function at all (a bare harness with no injection) is "no refusal", not a throw.
  for (const notAReader of [undefined, null, 'nope', 0]) {
    assert.equal(EDGE.safeRelayEdge(notAReader), null, String(notAReader));
  }
});

test('relay edge leaf: refusing only while EVERY relay-class verdict is a reset failure', () => {
  const at = 1_700_000_000_000;
  const reset = (since) => ({ ok: false, cause: 'ECONNRESET', since });
  // BOTH relay-class kinds reset ⇒ refusing, `since` = the EARLIEST failure (not the latest).
  assert.deepEqual(EDGE.relayEdgeState({ relay: reset(at + 5_000), alias: reset(at) }, at + 9_000),
    { state: 'refusing_new_connections', since: at, kinds: ['relay', 'alias'] });
  // One relay-class proof PASSED ⇒ the edge answered someone ⇒ not refusing.
  assert.equal(EDGE.relayEdgeState({ relay: reset(at), alias: { ok: true, cause: '', since: 0 } }, at), null);
  // One reset, one of a DIFFERENT class (a timeout is a different fault, not the edge refusing).
  assert.equal(EDGE.relayEdgeState({ relay: reset(at), alias: { ok: false, cause: 'ETIMEDOUT', since: at } }, at), null);
  // Only DIRECT-path kinds failed: a LAN/row/loopback failure says nothing about the relay edge.
  assert.equal(EDGE.relayEdgeState({ lan: reset(at), row: reset(at) }, at), null);
  // No verdicts at all (or no map): accepting / unknown.
  assert.equal(EDGE.relayEdgeState({}, at), null);
  assert.equal(EDGE.relayEdgeState(null, at), null, 'a missing map is not a refusal');
  // A SINGLE relay-class kind with a reset failure is enough, listed in the canonical order.
  assert.deepEqual(EDGE.relayEdgeState({ alias: reset(at) }, at), { state: 'refusing_new_connections', since: at, kinds: ['alias'] });
  // Several verdicts for one kind (one per origin url): ALL of them must fail.
  assert.equal(EDGE.relayEdgeState({ relay: [reset(at), { ok: true, cause: '', since: 0 }] }, at), null);
  assert.deepEqual(EDGE.relayEdgeState({ relay: [reset(at + 1), reset(at)] }, at + 5),
    { state: 'refusing_new_connections', since: at, kinds: ['relay'] });
  // No usable stamp anywhere ⇒ the caller's clock, never 0.
  assert.deepEqual(EDGE.relayEdgeState({ relay: { ok: false, cause: 'ECONNRESET' } }, at),
    { state: 'refusing_new_connections', since: at, kinds: ['relay'] });
});

const EDGE_COORD = 'ctm-edge-coord-3456';
const EDGE_SELF = 'ctm-edge-member-3456';
// Synthetic relay origins: this box's own advertised one (the alias anchor is derived from it) and the
// coordinator row's remote one. Never a real hostname.
const EDGE_COORD_ORIGIN = 'https://edge-coord.r.example.test';
const EDGE_OWN_ORIGIN = 'https://edge-member.r.example.test';

/** Flush the microtask queue enough for the background identity proof to settle. */
async function settleProofs() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

/** Boot the REAL wiring with a coordinator row that offers a `relay` origin and the alias, a scripted
 * identity proof, and the relay-edge lines captured. The transition line is a WARNING (see
 * `_logRelayEdge`), so this captures `console.warn` — never the per-cycle origin-proof `console.log`
 * channel. Restore with `rig.restore()` in a `finally`. */
function relayEdgeRig({ row, verify }) {
  const logs = [];
  const realWarn = console.warn;
  console.warn = (...args) => { logs.push(args.map((a) => String(a)).join(' ')); };
  const clock = { t: 1_000_000 };
  const dialer = { start: () => 1, stop: () => {}, isLive: () => false, status: () => [] };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: [EDGE_COORD] } }),
      activePoolId: () => 'pool-1',
    },
    machineRegistry: { listMachines: () => ({ machines: [row] }) },
    dbModule: {},
    populationSelfInstanceId: () => EDGE_SELF,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  const uplink = startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Edge Member' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Edge Member' }) },
    now: () => clock.t,
    dialer,
    verifyOriginIdentity: verify,
    upsertMachineRow: async () => 1,
    logger: null, // the production console logger is silent here; the relay-edge lines write console.warn directly
    mesh: null,
    outboundOnly: () => false,
  });
  return {
    uplink,
    edgeLines: () => logs.filter((line) => line.startsWith('[pool-uplink] relay edge')),
    advance: (ms) => { clock.t += ms; },
    restore: () => { console.warn = realWarn; },
  };
}

test('relay edge: the status carries the refusal and the ONE entry/exit line is written per transition', async () => {
  const { coordinatorAliasOrigin } = require('../lib/member-dial-candidates');
  const peerIdentity = require('../lib/peer-identity');
  const realOwn = peerIdentity.ownRelayOrigins;
  peerIdentity.ownRelayOrigins = () => [EDGE_OWN_ORIGIN];
  const alias = coordinatorAliasOrigin({ ownRelayOrigins: [EDGE_OWN_ORIGIN] });
  const row = { instanceId: EDGE_COORD, displayName: 'Coord', urls: ['http://box-a.localhost:3556'], peer: { relayOrigins: [EDGE_COORD_ORIGIN] } };
  const verify = async () => ({ ok: false, code: 'probe_failed', cause: 'ECONNRESET' });
  _resetOriginVerdictsForTests();
  const rig = relayEdgeRig({ row, verify });
  try {
    assert.ok(alias, 'the harness derives an alias anchor from this box’s own relay origin');
    await settleProofs();
    rig.uplink.tick();
    await settleProofs();

    const status = rig.uplink.status();
    const edge = status.relayEdge;
    assert.ok(edge, 'both relay-class proofs failed reset-class ⇒ the status names the edge refusing');
    assert.equal(edge.state, 'refusing_new_connections');
    assert.deepEqual(edge.kinds, ['relay', 'alias'], 'BOTH relay-class kinds are named');
    assert.ok(edge.since > 0, 'the refusal carries the moment it began');
    // `uplinkSummary` (what /api/machines serves) carries the same verdict.
    const summary = uplinkSummary({ S: { poolUplink: { status: () => status } }, uplinkModule: null, hubBridgeBox: { hubLinkKinds: () => ({}) }, classifyProbePath });
    assert.deepEqual(summary.relayEdge, edge, 'the projection carries the edge verdict through');

    const entry = () => rig.edgeLines().filter((line) => line.includes('refusing new connections'));
    const exit = () => rig.edgeLines().filter((line) => line.includes('accepting connections again'));
    assert.equal(entry().length, 1, 'the refusal is announced once');
    assert.match(entry()[0], /^\[pool-uplink\] relay edge refusing new connections kinds=[a-z]+(,[a-z]+)* since=\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    assert.equal(exit().length, 0);

    // Repeated reads and another failing proof cycle: still ONE line — never one per tick.
    rig.uplink.status();
    rig.advance(120_000);
    rig.uplink.tick();
    await settleProofs();
    rig.uplink.status();
    assert.equal(rig.edgeLines().length, 1, 'a long refusal stays one line, however many proof cycles pass');

    // The network-change hook forgets the transport-class failures: the next read is the ONE exit line.
    clearTransportFailVerdicts(EDGE_COORD);
    assert.equal(rig.uplink.status().relayEdge, null, 'accepting again ⇒ no relayEdge on the status');
    assert.equal(exit().length, 1, 'the exit is announced once');
    assert.match(exit()[0], /^\[pool-uplink\] relay edge accepting connections again after=\d+ms$/);
    rig.uplink.status();
    assert.equal(exit().length, 1, 'and it is not repeated');

    // A fresh proof cycle that fails reset-class again re-announces the refusal — once, not per cycle.
    rig.advance(120_000);
    rig.uplink.tick();
    await settleProofs();
    rig.uplink.status();
    assert.equal(entry().length, 2, 'a NEW refusal is announced again — exactly once');
    assert.equal(exit().length, 1, 'with no extra exit line');
  } finally {
    rig.restore();
    peerIdentity.ownRelayOrigins = realOwn;
    poolUplinkModule.stop();
    poolUplinkModule._resetForTests();
    _resetOriginVerdictsForTests();
  }
});

test('relay edge: a passing relay-class proof never names the edge refusing', async () => {
  const { coordinatorAliasOrigin } = require('../lib/member-dial-candidates');
  const peerIdentity = require('../lib/peer-identity');
  const realOwn = peerIdentity.ownRelayOrigins;
  peerIdentity.ownRelayOrigins = () => [EDGE_OWN_ORIGIN];
  assert.ok(coordinatorAliasOrigin({ ownRelayOrigins: [EDGE_OWN_ORIGIN] }), 'an alias anchor exists');
  const row = { instanceId: EDGE_COORD, displayName: 'Coord', urls: ['http://box-a.localhost:3556'], peer: { relayOrigins: [EDGE_COORD_ORIGIN] } };
  const verify = async () => ({ ok: true, code: 'ok' });
  _resetOriginVerdictsForTests();
  const rig = relayEdgeRig({ row, verify });
  try {
    await settleProofs();
    rig.uplink.tick();
    await settleProofs();
    const status = rig.uplink.status();
    // The key is ALWAYS on the status (null = accepting / unknown); only the PROJECTION omits it.
    assert.ok(Object.prototype.hasOwnProperty.call(status, 'relayEdge'), 'the status always carries the key');
    assert.equal(status.relayEdge, null, 'a proven relay-class candidate is not a refusal');
    assert.deepEqual(rig.edgeLines(), [], 'and nothing is announced');
  } finally {
    rig.restore();
    peerIdentity.ownRelayOrigins = realOwn;
    poolUplinkModule.stop();
    poolUplinkModule._resetForTests();
    _resetOriginVerdictsForTests();
  }
});

// ── The "restart would cut the last relay link" warning ─────────────────────────────────────
// `relayLastLinkWarning(facts)` is the pure predicate (lib/relay-edge-refusal.js) and
// `relayLastLinkFacts()` is the reader that builds its three facts off this box's own uplink
// (lib/pool-uplink-boot.js). A planned restart cannot reconnect through a relay that refuses new
// connections, so the restart guard SHOWS this as a dismissable warning — never a block.
const { relayLastLinkWarning, RELAY_LAST_LINK_WARNING } = require('../lib/relay-edge-refusal');
const { relayLastLinkFacts } = require('../lib/pool-uplink-boot');

const RELAY_EDGE_REFUSAL = { state: 'refusing_new_connections', since: 1_700_000_000_000, kinds: ['relay', 'alias'] };

test('predicate: refusing edge + relay-only link on a member ⇒ the warning (exact text)', () => {
  const warning = relayLastLinkWarning({ member: true, relayEdge: RELAY_EDGE_REFUSAL, liveKind: 'relay' });
  assert.deepEqual(warning, {
    code: 'relay_last_link',
    title: 'Restarting may leave this computer offline',
    detail: 'The relay is refusing new connections and this computer reaches the coordinator only through the relay. After a restart it may not reconnect until the relay accepts connections again.',
  });
  // The alias anchor is the SAME relay class (a relay-class proof by another name) ⇒ also a warning.
  assert.equal(relayLastLinkWarning({ member: true, relayEdge: RELAY_EDGE_REFUSAL, liveKind: 'alias' }).code, 'relay_last_link');
  // A fresh copy each call: a caller mutating its warning cannot poison the frozen constant.
  const again = relayLastLinkWarning({ member: true, relayEdge: RELAY_EDGE_REFUSAL, liveKind: 'relay' });
  assert.notEqual(again, RELAY_LAST_LINK_WARNING);
  assert.equal(Object.isFrozen(RELAY_LAST_LINK_WARNING), true);
});

test('predicate: no warning for a LAN/direct live link, an accepting edge, or a coordinator', () => {
  // (2) refusing, but the box holds a LIVE LAN/direct link to the coordinator ⇒ a restart can come back.
  for (const liveKind of ['lan', 'row', 'loopback', 'direct', '']) {
    assert.equal(relayLastLinkWarning({ member: true, relayEdge: RELAY_EDGE_REFUSAL, liveKind }), null, `liveKind=${JSON.stringify(liveKind)}`);
  }
  assert.equal(relayLastLinkWarning({ member: true, relayEdge: RELAY_EDGE_REFUSAL, liveKind: null }), null, 'a missing kind is never relay-class');
  assert.equal(relayLastLinkWarning({ member: true, relayEdge: RELAY_EDGE_REFUSAL, liveKind: ['relay'] }), null, 'only a STRING kind is read');
  // (3) not refusing: a null edge, or a non-refusing state, is not the warning.
  for (const relayEdge of [null, undefined, {}, { state: 'accepting' }, { state: 'refusing_new_connections ' }]) {
    assert.equal(relayLastLinkWarning({ member: true, relayEdge, liveKind: 'relay' }), null, JSON.stringify(relayEdge));
  }
  // (4) the coordinator itself has no coordinator uplink ⇒ member is false, never a warning.
  assert.equal(relayLastLinkWarning({ member: false, relayEdge: RELAY_EDGE_REFUSAL, liveKind: 'relay' }), null);
  // …and garbage facts are "no warning", never a throw.
  for (const facts of [undefined, null, 'x', 0, []]) {
    assert.equal(relayLastLinkWarning(facts), null, String(facts));
  }
});

test('reader: relayLastLinkFacts reads member/relayEdge/liveKind off this box’s uplink', () => {
  // A live socket whose dialer row was attached on the relay origin ⇒ liveKind === 'relay'.
  const relayStatus = {
    armed: true, state: 'linked', hasCoordinator: true, relayEdge: RELAY_EDGE_REFUSAL,
    urls: ['http://box-a.localhost:3556', 'https://edge-member.r.example.test'],
    candidateKinds: ['lan', 'relay'],
    dialer: [{ state: 'connected', url: 'wss://edge-member.r.example.test/api/reach/attach' }],
  };
  assert.deepEqual(relayLastLinkFacts({ status: () => relayStatus }),
    { member: true, relayEdge: RELAY_EDGE_REFUSAL, liveKind: 'relay' });

  // The SAME plan, but the live socket came up on LAN: liveKind names the url actually connected on.
  // The plan holds `http://box-a.localhost:3556`, which lib/reach-dialer.js turns into `ws://…/attach`.
  const lanStatus = {
    ...relayStatus,
    dialer: [{ state: 'connected', url: 'ws://box-a.localhost:3556/api/reach/attach' }],
  };
  assert.equal(relayLastLinkFacts({ status: () => lanStatus }).liveKind, 'lan');

  // A coordinator (its own uplink never has a coordinator) reads member:false; no live dialer ⇒ liveKind ''.
  assert.equal(relayLastLinkFacts({ status: () => ({ ...relayStatus, hasCoordinator: false }) }).member, false);
  assert.equal(relayLastLinkFacts({ status: () => ({ ...relayStatus, relayEdge: null, dialer: [] }) }).liveKind, '');
  // An unparsable dialer url names no kind rather than throwing mid-read.
  assert.equal(relayLastLinkFacts({ status: () => ({ ...relayStatus, dialer: [{ state: 'connected', url: 'not a url' }] }) }).liveKind, '');

  // No uplink / a non-uplink / a status that throws are all "nothing to read" (null), never a throw.
  // (`undefined` is deliberately absent: it means "use the process handle", which an earlier test in
  // this file armed.)
  for (const uplink of [null, {}, { status: 'nope' }, { status: () => null }]) {
    assert.equal(relayLastLinkFacts(uplink), null, JSON.stringify(uplink));
  }
  assert.equal(relayLastLinkFacts({ status: () => { throw new Error('verdict store unreadable'); } }), null);

  // End to end: the reader's facts feed the predicate, and a relay-only refusal warns.
  assert.equal(relayLastLinkWarning(relayLastLinkFacts({ status: () => relayStatus })).code, 'relay_last_link');
  assert.equal(relayLastLinkWarning(relayLastLinkFacts({ status: () => lanStatus })), null);
});

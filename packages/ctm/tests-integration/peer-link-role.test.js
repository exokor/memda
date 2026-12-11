'use strict';

// The peer-link
// role, end to end across the two sides that have to agree on it:
//
//   The dialer says what it is: `x-ctm-peer-link: control|viewer` on every hub→box dial
//          (lib/remote-machine-create.js preparePeerDial + the real link lane at
//          lib/remote-machine-link.js:628), and nothing on any other lane.
//   The header admits permessage-deflate for an upgrade the classifier calls LOCAL — the
//          ssh-forwarded peer shape — on a REAL ws server pair; without it, today's
//          behaviour (offer dropped) is unchanged.
//   A viewer link receives no `sessions` broadcast, in either variant, but keeps the
//          solicited `list` reply; control and untagged sockets are untouched.
//   lib/remote-machine-link.js stays inside the 1500-line cap.
//
// (wsOutbound.byLink) lives in tests/ws-outbound-counters.test.js, beside the counters it
// drives. capsOf is pinned here (this is its first reader, so nothing else exercises it yet).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { WebSocketServer, WebSocket } = require('ws');

const {
  TUNNEL_WS_PER_MESSAGE_DEFLATE,
  admitTunnelCompressionOffer,
  PEER_LINK_HEADER,
  peerLinkOf,
  capsOf,
  wantsSessionList,
  wantsSessionPoke,
} = require('../lib/tunnel-ws-compression');
const remoteMachineCreate = require('../lib/remote-machine-create');
const linkModule = require('../lib/remote-machine-link');
const linkFixtures = require('../tests/helpers/remote-machine-link-fixtures.js');
// Drives the REAL fan-out: the shipped functions are extracted by the shared source-slice
// helper and run against the real serializers, the real peer catalog stream and the real predicate.
const { extractFunctionSource, readLogicalSource } = require('../tests/helpers/source-slice');
const { splitSourceFiles } = require('../lib/split-logical-source');
const { createPeerCatalogStream } = require('../lib/peer-catalog-stream');
const { createBroadcastPayloadSerializer } = require('../lib/broadcast-serialize');
const { buildListPayloads, encodeResult } = require('../lib/session-list-delta');
const { ADMISSION_RESULTS } = require('../lib/ws-send-admission');

const readPart = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const HEARTBEAT_PART = 'server/parts/46-heartbeat-token.js';
const heartbeatSource = readPart(HEARTBEAT_PART);
const stateSyncSource = readPart('server/parts/27-state-sync.js');
const machineCreateSource = require('../tests/helpers/source-slice').readLogicalSource(path.join(__dirname, '..', 'lib', 'remote-machine-create.js'));
const activeSessionSource = readPart('server/parts/42-active-session.js');

// ---------------------------------------------------------------------------------------------
// The dialer's role header
// ---------------------------------------------------------------------------------------------

/** One preparePeerDial with an injected credential (frozen, so a mutation would throw in strict mode). */
function dialWithLinkKind(linkKind) {
  const deps = {
    authHeaders: () => Object.freeze({ Authorization: 'Bearer test-peer-token' }),
    WebSocket: class FakeWebSocket {},
  };
  if (linkKind !== undefined) deps.linkKind = linkKind;
  const dial = remoteMachineCreate.preparePeerDial('http://127.0.0.1:9', deps);
  assert.equal(dial.ok, true, 'the dial prologue resolves with an injected credential');
  return dial;
}

test('preparePeerDial declares control/viewer and stays silent on every other lane', () => {
  for (const kind of ['control', 'viewer']) {
    const dial = dialWithLinkKind(kind);
    assert.equal(dial.headers[PEER_LINK_HEADER], kind, `a ${kind} dial names its role`);
    // The two sides agree on the NAME: the reader is fed exactly the object the dialer built.
    assert.equal(peerLinkOf({ headers: dial.headers }), kind, 'the receiver reads the header the dialer wrote');
    assert.equal(dial.headers.Authorization, 'Bearer test-peer-token', 'the credential is untouched beside it');
  }
  // No role ⇒ no header at all (reach links, the one-shot create forward, a self-probe).
  for (const linkKind of [undefined, '', 'reach', 'CONTROL', 0, null]) {
    const dial = dialWithLinkKind(linkKind);
    assert.equal(Object.hasOwn(dial.headers, PEER_LINK_HEADER), false, `linkKind=${String(linkKind)} adds no header`);
  }
});

test('the dialer copies the caller\'s header object instead of mutating it', () => {
  // The real callers hand preparePeerDial a SHARED object (tests/helpers/remote-machine-link-fixtures.js
  // passes one module constant to every dial), so an in-place write would leak the role onto every
  // later dial — including the browser-less ones that must stay header-free.
  const shared = { Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };
  const dial = remoteMachineCreate.preparePeerDial('http://127.0.0.1:9', {
    authHeaders: () => shared,
    WebSocket: class FakeWebSocket {},
    linkKind: 'viewer',
  });
  assert.equal(dial.ok, true);
  assert.equal(dial.headers[PEER_LINK_HEADER], 'viewer');
  assert.equal(Object.hasOwn(shared, PEER_LINK_HEADER), false, 'the caller-supplied object is left alone');
  assert.notEqual(dial.headers, shared, 'the dial returns its own object');
});

test('a real control link and a real viewer link dial with the role header', () => {
  linkFixtures.FakeBoxSocket.reset();
  linkModule._resetForTests();
  const h = linkFixtures.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: linkFixtures.BOX, machineName: 'Box A' });

  // The catalog lane: openLink → _dial → preparePeerDial with `linkKind: 'control'`.
  const control = linkModule.openLink(linkFixtures.BOX, h.deps);
  assert.ok(control, 'openLink returns a link');
  const controlSocket = linkFixtures.FakeBoxSocket.instances[0];
  assert.equal(controlSocket.options.headers[PEER_LINK_HEADER], 'control');

  // The viewer lane: a hub socket attaching to one session gets its OWN link, and that link is a
  // viewer. Both lanes share the dial prologue, so both must carry the header.
  const hub = linkFixtures.fakeCtx('tab-a');
  assert.equal(linkModule.interceptRelay(hub.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  const viewerSocket = linkFixtures.FakeBoxSocket.instances[1];
  assert.ok(viewerSocket, 'the viewer lane opened its own box socket');
  assert.equal(viewerSocket.options.headers[PEER_LINK_HEADER], 'viewer');
  assert.equal(linkModule.listLinks().map(l => l.kind).sort().join(','), 'control,viewer');
});

test('the dialer and the reader spell the header the same way', () => {
  const declared = /const PEER_LINK_HEADER = '([^']+)';/.exec(machineCreateSource);
  assert.ok(declared, 'lib/remote-machine-create.js declares the role header name');
  assert.equal(declared[1], PEER_LINK_HEADER, 'the dialer writes exactly what lib/tunnel-ws-compression.js reads');
});

// ---------------------------------------------------------------------------------------------
// The offer survives on a peer link the classifier calls local
// ---------------------------------------------------------------------------------------------

// Hermetic harness: a REAL http server + a noServer WebSocketServer whose upgrade path runs the real
// admission function against a classifier stub that answers `{kind:'local'}` — the ssh-forwarded
// shape (an off-LAN hub reaches a box through an ssh LocalForward, so the box sees a loopback
// socket). The three handler lines mirror server/parts/27-state-sync.js (pinned below).
async function withDeflateHarness(run) {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { ...TUNNEL_WS_PER_MESSAGE_DEFLATE } });
  const sockets = new Set();
  // The server-side sockets this harness admitted, in upgrade order. Taken from the 'connection'
  // emit (synchronous, inside handleUpgrade) rather than read off wss.clients after the client's
  // `open`: ws registers a client on the server before the 101 reaches the peer, but the client's
  // `open` and that registration are not ordered for a reader, so a post-open `wss.clients` snapshot
  // races (observed: 1 !== 2 on ~40% of runs).
  const connections = [];
  wss.on('connection', (ws) => connections.push(ws));
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    const tc = { kind: 'local' };
    const peerLink = peerLinkOf(req);
    admitTunnelCompressionOffer(req, () => tc.kind !== 'local' || !!peerLink);
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.tunnelClass = tc;
      ws.peerLink = peerLink;
      ws.ctmCaps = capsOf(req);
      wss.emit('connection', ws, req);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address(); // The bound port is READ, never assumed
  try {
    await run({ port, wss, connections });
  } finally {
    for (const client of wss.clients) {
      try { client.terminate(); } catch { /* expected: the socket is already gone */ }
    }
    for (const socket of sockets) {
      try { socket.destroy(); } catch { /* expected: the socket is already gone */ }
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
}

test('x-ctm-peer-link admits permessage-deflate on a LOCAL-classified upgrade', async () => {
  await withDeflateHarness(async ({ port, connections }) => {
    const tagged = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { [PEER_LINK_HEADER]: 'control' },
      perMessageDeflate: true,
    });
    await once(tagged, 'open');
    assert.equal(tagged.extensions.includes('permessage-deflate'), true,
      'the dialer said this is a peer link, so the offer is kept even though the socket looks local');
    tagged.close();

    // The positive control: exactly today's behaviour. A local, untagged upgrade keeps no offer.
    const untagged = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: true });
    await once(untagged, 'open');
    assert.equal(untagged.extensions, '', 'an untagged local upgrade still refuses compression (today\'s behaviour)');
    untagged.close();

    // The server side carries the same role the client declared, and the caps parse rode along.
    // Read from the harness's own 'connection' record, in upgrade order (never a wss.clients
    // snapshot: see the harness note).
    assert.equal(connections.length, 2, 'both upgrades reached the server');
    assert.equal(connections[0].peerLink, 'control');
    assert.equal(connections[1].peerLink, '');
    assert.equal(connections[0].ctmCaps instanceof Set, true);
  });
});

test('the upgrade handler wires the predicate and stamps both fields', () => {
  assert.match(stateSyncSource, /const peerLink = peerLinkOf\(req\);/);
  assert.match(stateSyncSource, /S\.admitTunnelCompressionOffer\(req, \(\) => tc\.kind !== 'local' \|\| !!peerLink\);/,
    'the predicate is "not local, OR the dialer claimed a peer link"');
  assert.match(stateSyncSource, /ws\.peerLink = peerLink;/);
  assert.match(stateSyncSource, /ws\.ctmCaps = capsOf\(req\);/);
});

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

test('peerLinkOf admits exactly control and viewer', () => {
  assert.equal(peerLinkOf({ headers: { [PEER_LINK_HEADER]: 'control' } }), 'control');
  assert.equal(peerLinkOf({ headers: { [PEER_LINK_HEADER]: 'viewer' } }), 'viewer');
  assert.equal(peerLinkOf({ headers: { [PEER_LINK_HEADER]: 'Control' } }), '', 'exact match only');
  assert.equal(peerLinkOf({ headers: { [PEER_LINK_HEADER]: ' viewer' } }), '');
  assert.equal(peerLinkOf({ headers: { [PEER_LINK_HEADER]: ['viewer', 'viewer'] } }), '', 'a duplicated header is not a claim');
  assert.equal(peerLinkOf({ headers: {} }), '');
  assert.equal(peerLinkOf({}), '');
  assert.equal(peerLinkOf(undefined), '');
});

test('capsOf unions ?caps and x-ctm-caps, keeping only shaped tokens, at most 8', () => {
  assert.deepEqual([...capsOf({ url: '/ws?caps=sessions-delta', headers: {} })], ['sessions-delta']);
  assert.deepEqual([...capsOf({ url: '/ws', headers: { 'x-ctm-caps': 'sessions-delta' } })], ['sessions-delta']);
  assert.deepEqual([...capsOf({ url: '/ws?caps=a,b', headers: { 'x-ctm-caps': 'c' } })], ['a', 'b', 'c'],
    'the two sources are a union');
  assert.deepEqual([...capsOf({ url: '/ws?caps=a', headers: { 'x-ctm-caps': 'a,b' } })], ['a', 'b'], 'deduped');
  assert.equal(capsOf({ url: '/ws?caps=' + encodeURIComponent('SESSIONS-DELTA'), headers: {} }).size, 0, 'UPPER is not a token');
  assert.equal(capsOf({ url: '/ws', headers: { 'x-ctm-caps': 'a'.repeat(33) } }).size, 0, 'over-long token');
  assert.equal(capsOf({ url: '/ws', headers: { 'x-ctm-caps': 'a,,b' } }).size, 2, 'an empty token is dropped, not a member');
  assert.equal(capsOf({ url: '/ws', headers: { 'x-ctm-caps': 'a,b,c,d,e,f,g,h,i,j' } }).size, 8, 'at most 8 survive');
  assert.equal(capsOf({}).size, 0);
  assert.equal(capsOf({ url: '/ws', headers: { 'x-ctm-caps': ['a', 'b'] } }).size, 0, 'a non-string header declares nothing');
});

// ---------------------------------------------------------------------------------------------
// The viewer opt-out
// ---------------------------------------------------------------------------------------------

const fakeSockets = () => ([
  { name: 'browser', peerLink: '', readyState: 1 },
  { name: 'hub-control', peerLink: 'control', readyState: 1 },
  { name: 'hub-viewer', peerLink: 'viewer', readyState: 1 },
  { name: 'hub-viewer-closing', peerLink: 'viewer', readyState: 2 },
]);

test('the predicate skips viewer links only', () => {
  assert.equal(wantsSessionList({ peerLink: '' }), true, 'an untagged browser is unchanged');
  assert.equal(wantsSessionList({}), true, 'a socket that never declared a role is unchanged');
  assert.equal(wantsSessionList({ peerLink: 'control' }), true, 'the control link still carries the catalog');
  assert.equal(wantsSessionList({ peerLink: 'viewer' }), false);
  assert.equal(wantsSessionList(undefined), true);
});

// Both variants now PARTITION the connected sockets (`_partitionSessionClients`, the one place the
// browser/peer split is decided) and hand each bucket to its own stream: the merged catalog to the
// browsers, the owner-local catalog to the peers. The inline `[...S.wss.clients].filter(...)`
// expression the pre-partition fan-out had is gone, so these cases extract the SHIPPED functions and
// run them — with the real `wantsSessionList` and a real peer catalog stream — instead of probing the
// source text for a shape the contract no longer has. Nothing is stubbed: the callers below really
// call the partition, and its result is what the real serializers receive.

const OWNER_INSTANCE_ID = 'hub-1';
const OWNER_ROW = { id: 'own-1', title: 'Own', currentOwnerInstanceId: OWNER_INSTANCE_ID };
const OWNER_ARR = [{ id: 'own-1', _lightPayloadMemo: { key: 'own-1' } }];
const FAN_OUT_FUNCTIONS = ['_partitionSessionClients', '_broadcastPeerCatalog', '_finishBroadcast',
  '_maybePrewarmRestoreBroadcastPayloadCaches', '_broadcastRestoreSessionList'];

/** A real serializer whose per-socket delivery is recorded at the production `wsSend` seam. */
function recordingWire() {
  const delivered = [];
  const receipts = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({
      __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
    }),
    createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    runSyncProbed: (_name, run) => run(),
    wsSend: (client, payload) => { delivered.push({ name: client.name, payload }); return ADMISSION_RESULTS.SENT; },
  });
  return {
    delivered,
    receipts,
    broadcast: (...args) => { const receipt = serializer.broadcast(...args); receipts.push(receipt); return receipt; },
  };
}

/** The real peer catalog stream: `own-1` is this host's row, so the peer side exports exactly it. */
function ownerLocalCatalogStream() {
  return createPeerCatalogStream({
    getInstanceIdentity: () => ({ instanceId: OWNER_INSTANCE_ID }),
    isSameOwnerLineage: (candidate, current) => candidate === current,
    getOwnershipProjection: () => null,
    randomToken: () => 'epoch-abc123',
  });
}

/**
 * The shipped fan-out (`server/parts/46-heartbeat-token.js`) in a vm context whose free identifiers
 * are the real modules, the same way tests/broadcast-serialize.test.js reaches `_finishBroadcast`:
 * `S` is the server state the functions read (`wss`, the peer catalog stream, the two serializers),
 * `deps` adds whatever the case under test needs (the restore pass's timer seam, its list source).
 */
function fanOutContext({ clients, browser, peer, state = {}, deps = {} }) {
  const context = vm.createContext({
    S: {
      wss: { clients: new Set(clients) },
      _peerCatalogStream: ownerLocalCatalogStream(),
      _peerCatalogPayload: peer,
      _broadcastPayload: browser,
      _BROADCAST_ELIDE_NOOP: true,
      _restoreInProgress: false,
      _lightPayloadMemo: { isMemoBypass: () => false },
      _broadcastReasonStats: require('../lib/broadcast-reason-stats'),
      // The machine hub's merge seam before any box is registered: the same rows, no remote signature.
      remoteMachineCatalog: { mergeSessionRows: (rows) => rows, lastMergeSignature: () => '', hasEnabledMachines: () => false },
      ...state,
    },
    wantsSessionList,
    wantsSessionPoke,
    // The contentless `sessions-changed` poke the phone branch calls.
    // Its real fan-out is covered by tests/sessions-poke-fanout.test.js (11 cases); here it is the
    // unrelated send this file's browser/peer assertions must not be re-routed through, so it is an
    // explicit no-op the shipped function can still call.
    _pokeSessionsChanged: () => {},
    console,
    require: (id) => {
      if (id === '../../lib/program/payload-program') return { annotateProgramRows: (rows) => rows };
      if (id === '../../lib/broadcast-serialize') return require('../lib/broadcast-serialize');
      throw new Error(`unexpected require in the sessions fan-out sandbox: ${id}`);
    },
    ...deps,
  });
  vm.runInContext(FAN_OUT_FUNCTIONS
    .map((name) => extractFunctionSource(heartbeatSource, name, {
      kind: 'function', sourcePath: path.join(__dirname, '..', HEARTBEAT_PART),
    }).text)
    .join('\n'), context);
  return context;
}

test('the normal broadcasts reach every socket but a viewer link', async () => {
  const browser = recordingWire();
  const peer = recordingWire();
  const context = fanOutContext({ clients: fakeSockets(), browser, peer });

  const sent = context._finishBroadcast(OWNER_ARR, [OWNER_ROW], false, 'test');
  await Promise.all([...browser.receipts, ...peer.receipts]);
  assert.equal((await sent).disposition, 'delivered', 'the merged browser frame went out');

  // The merged catalog is for browsers only: a peer gets its own owner-local stream, never the merged
  // rows. Both streams together still reach exactly the browser and the control link.
  assert.deepEqual(browser.delivered.map((entry) => entry.name), ['browser']);
  assert.deepEqual(peer.delivered.map((entry) => entry.name), ['hub-control']);
  assert.deepEqual([...browser.delivered, ...peer.delivered].map((entry) => entry.name).sort(),
    ['browser', 'hub-control'], 'the viewer link and the closed viewer socket receive no fan-out at all');
  const peerFrame = JSON.parse(peer.delivered[0].payload);
  assert.equal(peerFrame.catalogOwnerInstanceId, OWNER_INSTANCE_ID, 'and it is the owner-stamped peer frame');
  assert.deepEqual(peerFrame.sessions.map((row) => row.id), ['own-1']);
});

test('the restore broadcasts skip the viewer link too (and a closed socket)', async () => {
  // The fixture's closed socket is a VIEWER, which the predicate alone already excludes. The restore
  // pass has its OWN readiness guard, so its client set also carries a CLOSED browser: the pass must
  // drop that one and still reach the same open browser + control sockets.
  const clients = [...fakeSockets(), { name: 'browser-closed', peerLink: '', readyState: 2 }];
  const browser = recordingWire();
  const peer = recordingWire();
  const browserFrames = [];
  let flush = null;
  let noteBrowserSend;
  const browserSent = new Promise((resolve) => { noteBrowserSend = resolve; });
  const context = fanOutContext({
    clients,
    browser,
    peer,
    state: {
      _restoreInProgress: true,
      _restoreSessionListProgress: { done: 3, total: 9 },
      _restoreSessionListTimer: null,
      _restoreSessionListBuildInFlight: false,
      _restoreSessionListCoalesced: false,
      RESTORE_BROADCAST_PREWARM_MS: 0,
      _restoreBroadcastPrewarmAt: 0,
      RESTORE_SESSION_LIST_BROADCAST_MS: 1,
      _BROADCAST_BUILD_SLICE_MS: 1,
      buildSlicedPayloads: async (list, build) => list.map(build),
      _perfWrap: (_name, run) => run,
      _perfTracker: { runSyncProbed: (_name, run) => run() },
    },
    deps: {
      // The pass arms its timer and builds in a later microtask; this captures the armed callback so
      // the test drives the pass itself (a synchronous capture, never a real wait, never a real timer).
      setTimeout: (run) => { flush = run; return { unref() {} }; },
      pactiveSession: {
        _listableSessions: () => [{ ...OWNER_ARR[0], row: OWNER_ROW }],
        _prewarmBroadcastPayloadCaches: () => {},
      },
      _lightweightSessionPayloadMemoized: (session) => session.row,
      wsOutbound: {
        _wsSend: (client, payload) => { browserFrames.push({ name: client.name, payload }); noteBrowserSend(); },
      },
    },
  });

  context._broadcastRestoreSessionList({ done: 3, total: 9 });
  assert.equal(typeof flush, 'function', 'the restore pass is armed, not run');
  flush();
  await browserSent;                 // causal barrier: the same pass has already issued the peer frame
  await Promise.all(peer.receipts);  // and the peer serializer's own promise settled

  assert.deepEqual(browserFrames.map((entry) => entry.name), ['browser'],
    'the restore frame reaches the open browser socket, not the closed one');
  assert.deepEqual(peer.delivered.map((entry) => entry.name), ['hub-control'],
    'the restore pass feeds the control link through the same owner-local peer stream');
  const browserFrame = JSON.parse(browserFrames[0].payload);
  assert.deepEqual(browserFrame.restoreProgress, { done: 3, total: 9 }, 'the browser keeps the restore progress');
  assert.equal(browserFrame.restoring, true);
  const peerFrame = JSON.parse(peer.delivered[0].payload);
  assert.equal(peerFrame.restoring, true);
  assert.equal(peerFrame.restoreProgress, undefined, 'fleet-wide progress metadata never rides the peer stream');
  assert.equal(peerFrame.catalogOwnerInstanceId, OWNER_INSTANCE_ID);
});

test('the solicited list reply is NOT filtered', () => {
  // A viewer link may still ASK for the catalog — only the unsolicited push is withheld.
  const start = activeSessionSource.indexOf('function handleList(ws) {');
  assert.ok(start > 0, 'the solicited reply lives in handleList');
  const end = activeSessionSource.indexOf('\nfunction ', start + 1);
  const block = activeSessionSource.slice(start, end);
  assert.match(block, /wsOutbound\._wsSend\(ws, listPayload/, 'handleList answers the asking socket');
  assert.doesNotMatch(block, /wantsSessionList|peerLink/, 'and consults no link filter to do it');
  // The same socket really is a viewer: the two halves together are the proof.
  assert.equal(wantsSessionList({ peerLink: 'viewer' }), false);
});

// ---------------------------------------------------------------------------------------------
// The in-place editing constraint
// ---------------------------------------------------------------------------------------------

test('lib/remote-machine-link.js stays within the 1500-line cap', () => {
  // Split (file-size cap): lib/remote-machine-link.js is a LOADER whose body moved
  // into lib/remote-machine-link/{state.js,parts/01-configure.js,init/01.js}. The cap the module still
  // obeys is the cap on EVERY file it emits — the same rule tools/file-size-lint.js enforces over
  // lint/file-size.config.json — so measure each emitted file, and read the composed module for the
  // dial-call assertion (a statement that moved out of the entry). Before the split (an ordinary file)
  // splitSourceFiles is empty and readLogicalSource is a plain read, so this is the original assertion.
  const entry = path.join(__dirname, '..', 'lib', 'remote-machine-link.js');
  const emitted = splitSourceFiles(entry);
  for (const file of (emitted.length ? emitted : [entry])) {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n');
    const count = text.endsWith('\n') ? lines.length - 1 : lines.length;
    assert.ok(count <= 1500, `${path.relative(path.join(__dirname, '..'), file)} is ${count} lines (cap 1500)`);
  }
  const text = readLogicalSource(entry);
  // The role rides the EXISTING dial call: one deps field, no new statement, so the file cannot grow.
  assert.match(text, /remoteMachineCreate\.preparePeerDial\(link\.url, \{ \.\.\.d, machineName: link\.machineName, instanceId: link\.machineInstanceId, linkKind: link\.kind \}\);/);
});


// ---- folded from machine-url-phone-ingress.test.js (test-file-count ceiling: add tests to an existing file) ----
// "The hub refuses to store a machine URL whose host ends with a managed tunnel suffix: 400
// machine_url_is_phone_ingress." The first case below: POST a machine add
// with `https://x.r.memda.sh` -> 400 machine_url_is_phone_ingress. A machine row holding a relay
// origin is what makes every hub->box peer call 401 (`peer_via_ingress` on the box side), because the
// relay is a PHONE INGRESS and not a peer carrier.
//
// ONE helper (`machineUrlIsPhoneIngress`, lib/canonical-origin.js — the module that already owns
// `isRelayOrigin`/`managedTunnelSuffixFor`) is called by EVERY site that persists a machine base URL.
// The suffix is read from the plugin host at CALL TIME, like every other managed-tunnel read, so this
// test registers a fixture suffix through the real host seam rather than hard-coding the relay's own.
//
// The HTTP path is driven through lib/api-router.js with an in-memory machine table and an injected
// global.fetch (the same harness tests-integration/api-machines.test.js uses); no listener is opened
// and the fetch double is installed/removed inside the test.
require('node:test').describe('machine URL on a phone ingress', () => {
  const assert = require('node:assert/strict');
  const { EventEmitter } = require('node:events');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const pluginHost = require('@memda/shared/plugin-host');
  const { machineUrlIsPhoneIngress, managedTunnelSuffixFor, MACHINE_URL_PHONE_INGRESS } = require('../lib/canonical-origin');
  const { dispatchApi } = require('../lib/api-router');
  const machinesApi = require('../lib/api/machines');
  const registry = require('../lib/machine-registry');

  const SILENT = { log() {}, warn() {}, error() {} };
  const T0 = 1_760_000_000_000;
  const SUFFIX = '.r.memda.sh';
  const RELAY_URL = `https://x${SUFFIX}`; // https://x.r.memda.sh — the example
  const LAN_URL = 'http://127.0.0.1:3556';

  let fixtureDir = '';
  test.before(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-phone-ingress-'));
    fs.writeFileSync(path.join(fixtureDir, 'package.json'),
      JSON.stringify({ name: 'fixture-tunnel', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
    fs.writeFileSync(path.join(fixtureDir, 'index.js'), `module.exports = { id: 'fixture-tunnel', apiVersion: 1, activate(api) {
      api.network.addManagedTunnelSuffix(${JSON.stringify(SUFFIX)}, { label: 'fixture' });
    } };`);
    pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: fixtureDir }, home: fixtureDir, repoRoot: fixtureDir, logger: SILENT, force: true });
  });

  test.after(() => {
    pluginHost.resetPluginHost();
    try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  });

  // ---------------------------------------------------------------------------------------------
  // The helper itself
  // ---------------------------------------------------------------------------------------------

  test('machineUrlIsPhoneIngress is true for a managed-tunnel host and false for a LAN URL', () => {
    assert.equal(managedTunnelSuffixFor(RELAY_URL), SUFFIX, 'the fixture registered the suffix this file uses');
    assert.equal(machineUrlIsPhoneIngress(RELAY_URL), true);
    assert.equal(machineUrlIsPhoneIngress(`${RELAY_URL}/`), true, 'a trailing slash does not hide it');
    assert.equal(machineUrlIsPhoneIngress('https://x.r.memda.sh' ), true);
    // The check is on the HOST: a base URL that carries a path (or any scheme) is still a phone-ingress host.
    assert.equal(machineUrlIsPhoneIngress('https://x.r.memda.sh/ctm'), true);
    assert.equal(machineUrlIsPhoneIngress('ws://x.r.memda.sh'), true);
    for (const url of [LAN_URL, 'http://box.example.test:3556', 'https://example.com', '', null, undefined, 'not a url']) {
      assert.equal(machineUrlIsPhoneIngress(url), false, `not a phone ingress: ${JSON.stringify(url)}`);
    }
  });

  // ---------------------------------------------------------------------------------------------
  // The HTTP write site: POST /api/machines (lib/api/machines/parts/02-handle-machine.js)
  // ---------------------------------------------------------------------------------------------

  function createFakeDb(seed = []) {
    const rows = new Map(seed.map((row) => [row.instanceId, { ...row }]));
    return {
      rows,
      listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
      upsertMachineRow(row) {
        const previous = rows.get(row.instanceId) || { health: 'unknown', healthDetail: '', lastSeenAt: 0 };
        rows.set(row.instanceId, {
          instanceId: row.instanceId,
          displayName: row.displayName || '',
          url: row.url,
          memdaUrl: row.memdaUrl || '',
          enabled: Number(row.enabled ?? 1) ? 1 : 0,
          health: previous.health,
          healthDetail: previous.healthDetail,
          lastSeenAt: previous.lastSeenAt,
        });
        return 1;
      },
      recordMachineProbe: () => 1,
      deleteMachineRow: (instanceId) => (rows.delete(instanceId) ? 1 : 0),
    };
  }

  function fakeRes() {
    return {
      status: 0,
      body: null,
      payload: null,
      writeHead(status) { this.status = status; return this; },
      end(payload) { this.payload = payload; this.body = payload ? JSON.parse(payload) : null; return this; },
    };
  }

  function fakeReq(method, body) {
    const req = new EventEmitter();
    req.method = method;
    req.headers = {};
    req.on('error', () => {});
    if (body !== undefined) {
      setImmediate(() => { req.emit('data', Buffer.from(body)); req.emit('end'); });
    } else {
      setImmediate(() => req.emit('end'));
    }
    return req;
  }

  function readJsonRequestBody(req, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { reject(new Error('payload_too_large')); req.resume(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); } catch (err) { reject(new Error('invalid_json')); }
      });
      req.on('error', reject);
    });
  }

  function sendJsonResponse(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  machinesApi.register(); // the route table is process-global; only the injected deps change per test

  function configure(db) {
    machinesApi.configure({
      db, registry, readJsonRequestBody, sendJsonResponse,
      dataDir: path.join(fixtureDir, 'data'), hubHomeDir: path.join(fixtureDir, 'hub-home'), hubEnv: {},
      now: () => T0,
    });
  }

  async function call(method, pathname, body) {
    const url = new URL(`http://localhost${pathname}`);
    const res = fakeRes();
    const handled = await dispatchApi(fakeReq(method, body), res, url, {});
    return { handled, res };
  }

  test('POST /api/machines with a managed-tunnel host answers 400 machine_url_is_phone_ingress', async () => {
    const db = createFakeDb();
    configure(db);
    const savedFetch = global.fetch;
    // Any fetch at all would be a bug: the refusal happens BEFORE the identity probe.
    global.fetch = async (url) => { throw new Error(`must not dial ${String(url)}`); };
    try {
      const { handled, res } = await call('POST', '/api/machines', JSON.stringify({ url: RELAY_URL, displayName: 'phone ingress' }));
      assert.equal(handled, true);
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { ok: false, error: MACHINE_URL_PHONE_INGRESS });
      assert.equal(MACHINE_URL_PHONE_INGRESS, 'machine_url_is_phone_ingress');
      assert.equal(db.rows.size, 0, 'nothing was persisted');
    } finally {
      if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
    }
  });

  test('a plain LAN URL on the SAME route is unchanged (it probes and registers)', async () => {
    const db = createFakeDb();
    configure(db);
    const savedFetch = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-lan' } }) });
    try {
      const { res } = await call('POST', '/api/machines', JSON.stringify({ url: LAN_URL, displayName: 'lan box' }));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.machine.instanceId, 'box-lan');
      assert.equal(db.rows.get('box-lan').url, LAN_URL);
    } finally {
      if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
    }
  });

  // ---------------------------------------------------------------------------------------------
  // The non-HTTP write sites
  // ---------------------------------------------------------------------------------------------

  test('registry.registerMachine refuses a managed-tunnel URL by code, before any probe', async () => {
    const db = createFakeDb();
    const result = await registry.registerMachine({ url: RELAY_URL, displayName: 'phone ingress' }, {
      db,
      fetchImpl: async () => { throw new Error('must not dial'); },
    });
    assert.deepEqual(result, {
      ok: false,
      code: MACHINE_URL_PHONE_INGRESS,
      error: 'a managed tunnel host is a phone ingress, not a peer carrier',
    });
    assert.equal(db.rows.size, 0);
  });

  test('boot seeding from CTM_SYNC_PEERS never persists a managed-tunnel peer', () => {
    const db = createFakeDb();
    const result = registry.seedMachinesFromSyncPeers({ db, peers: [{ url: RELAY_URL, instanceId: 'box-relay' }] });
    assert.deepEqual(result, { seeded: 0, skipped: 1 });
    assert.equal(db.rows.size, 0, 'the relay peer is never written to a machine row');
    // The control: the same seed with a LAN peer does write a row.
    const lan = registry.seedMachinesFromSyncPeers({ db, peers: [{ url: LAN_URL, instanceId: 'box-lan' }] });
    assert.deepEqual(lan, { seeded: 1, skipped: 0 });
    assert.equal(db.rows.get('box-lan').url, LAN_URL);
  });

  test('a roster-sync member upsert with a managed-tunnel URL is refused before any write', async () => {
    const { applyMemberUpsert } = require('../lib/population-directory');
    const writes = [];
    const db = { upsertMachineRow: async (row) => { writes.push(row); } };
    const pool = { addMember: async () => {}, bumpRoster: async () => {} };
    await assert.rejects(
      applyMemberUpsert({ member: { instanceId: 'box-1', displayName: 'Box', urls: [RELAY_URL] }, db, pool }),
      (error) => String(error && (error.code || error.message)).includes(MACHINE_URL_PHONE_INGRESS),
    );
    assert.deepEqual(writes, [], 'nothing persisted for a phone-ingress member');
  });
});

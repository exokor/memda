'use strict';

// The `interceptRelay` integration half of the per-`view` reconcile.
//
// A hub browser socket declares what it shows with a FULL-SET `view` frame on every tab change. The
// relay must (a) release every id this socket stopped declaring and (b) forward ONE full-set `view`
// per machine upstream, so the box's own full-set `handleView` — and therefore park's active-tab
// truth — matches the browser. Before the fix a `view` frame only ever ADDED viewers (and a frame
// naming no mirror returned at the `mirrors.length === 0` early return without releasing anything).
//
// Hermetic by construction, the same way tests/remote-machine-link.test.js is: an injected
// WebSocket, injected timers (NO real sleep) and an injected mirror lookup, so this file never loads
// db.js / server.js and never opens a socket.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const link = require('../lib/remote-machine-link');

const M = 'box-instance-wp1-view';
const M2 = 'box-instance-wp1-view-b';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    FakeBoxSocket.instances.push(this);
  }

  send(raw) { this.sent.push(JSON.parse(raw)); }

  ping() {}

  close() { this.closed = true; this.emit('close'); }

  terminate() {}

  /** Drive the box's own handshake, exactly like a real box does. */
  hello() { this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'e1' } }))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearIntervalFn: (id) => { timeouts.delete(id); },
  };
}

let _ctxSeq = 0;
/**
 * A hub socket ctx. `opts.peerLink` / `opts.auth` stamp the two peer markers a real connection
 * carries (server/parts/27-state-sync.js:599 and lib/auth-context.js) — a browser socket sets
 * neither.
 */
function fakeCtx(id = 'tab-1', opts = {}) {
  _ctxSeq += 1;
  const frames = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.clientId = `client-${id}`;
  ws.socketGeneration = _ctxSeq;
  ws.bufferedAmount = 0;
  if (opts.peerLink) ws.peerLink = opts.peerLink;
  if (opts.auth) ws.auth = opts.auth;
  ws.send = (payload) => { frames.push(JSON.parse(payload)); };
  return { id, frames, ctx: { ws, send: (payload) => frames.push(JSON.parse(payload)) }, ws };
}

/** The `ws.auth` a sync peer token mints: `{sync,'peer-control'}` scopes + the dialer's instance id. */
function peerAuth(peerInstanceId = 'peer-A') {
  return { peerInstanceId, scopes: new Set(['sync', 'peer-control']), source: 'sync-peer-token' };
}

/** `A`/`B`/`E` are mirrors on M; `C` is a mirror on M2; `L` is a LOCAL session (no mirror). */
function makeDeps() {
  const mirrors = new Map([
    ['A', { machineInstanceId: M, machineName: 'Box Alpha' }],
    ['B', { machineInstanceId: M, machineName: 'Box Alpha' }],
    ['E', { machineInstanceId: M, machineName: 'Box Alpha' }],
    ['C', { machineInstanceId: M2, machineName: 'Other Box' }],
  ]);
  return {
    env: { CTM_INSTANCE_TAG: 'ctm-hub' },
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => HUB_PEER,
    machineRow: (id) => ([M, M2].includes(id)
      ? { instanceId: id, displayName: 'Box', url: BOX_URL, enabled: true, health: 'reachable' }
      : null),
    mirrorFor: (id) => mirrors.get(id) || null,
    log: { warn() {} },
    ...timerHarness(),
  };
}

/** `view` frames the box received on `socket`. */
function views(socket) {
  return socket.sent.filter((f) => f.type === 'view');
}

/**
 * Dial this socket's viewer link for `machineId` with a forward-only frame (which registers NO
 * viewer), complete the handshake, then clear what the handshake wrote — so the declaration under
 * test is the only thing observed, on an already-READY link.
 */
function readyLink(ctx, deps, machineId = M, primeId = machineId === M2 ? 'C' : 'E') {
  assert.equal(link.interceptRelay(ctx, { type: 'wake', id: primeId }, deps), true, 'the forward-only frame dials');
  const socket = FakeBoxSocket.last();
  socket.hello();
  socket.sent.length = 0;
  return { socket, link: link.linkFor(machineId, ctx) };
}

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Mirror -> mirror on one machine
// ---------------------------------------------------------------------------------------------

test('view A then view B (both on M) releases A and sends EXACTLY ONE upstream view naming B', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-a');
  const { socket } = readyLink(tab.ctx, deps);

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps), true);
  assert.deepEqual(views(socket), [{ type: 'view', ids: ['A'], activeId: 'A', reason: 'hub-view' }],
    'the first declaration forwards its own full set');
  socket.sent.length = 0;

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['B'], activeId: 'B' }, deps), true);

  const viewerLink = link.linkFor(M, tab.ctx);
  const aViewers = viewerLink.viewers.get('A');
  assert.equal(!aViewers || !aViewers.has(tab.ctx), true, 'ctx is no longer a viewer of A');
  assert.equal(viewerLink.viewers.get('B').has(tab.ctx), true, 'ctx is a viewer of B');

  const frames = views(socket);
  assert.equal(frames.length, 1, 'exactly one upstream view frame for the declaration');
  assert.deepEqual(frames[0], { type: 'view', ids: ['B'], activeId: 'B', reason: 'hub-view' });
});

test('the first declaration of A sends attach + keyframe-req + wake BEFORE the upstream view, in that order', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-order');
  const { socket } = readyLink(tab.ctx, deps);

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps), true);

  assert.deepEqual(socket.sent.map((f) => f.type), ['attach', 'keyframe-req', 'wake', 'view'], 'order pinned');
  assert.equal(socket.sent[0].id, 'A');
  assert.equal(socket.sent[1].id, 'A');
  assert.deepEqual(socket.sent[2], { type: 'wake', id: 'A' }, 'the waking frame sits between the keyframe request and the view');
  assert.deepEqual(socket.sent[3].ids, ['A']);
});

test('a view over TWO machines sends one full-set view per machine, each after its own attach', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-two-machines');
  readyLink(tab.ctx, deps, M);
  const socketB = readyLink(tab.ctx, deps, M2).socket;
  const socketA = FakeBoxSocket.instances.find((s) => s !== socketB);

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A', 'C'], activeId: 'A' }, deps), true);

  assert.deepEqual(views(socketA), [{ type: 'view', ids: ['A'], activeId: 'A', reason: 'hub-view' }]);
  assert.deepEqual(views(socketB), [{ type: 'view', ids: ['C'], activeId: '', reason: 'hub-view' }],
    'C\'s machine gets its own entry, and the activeId (A) stays on A\'s machine');
  for (const socket of [socketA, socketB]) {
    const types = socket.sent.map((f) => f.type);
    assert.deepEqual(types, ['attach', 'keyframe-req', 'wake', 'view'],
      'attach + keyframe-req + wake precede that machine\'s view');
  }
});

// ---------------------------------------------------------------------------------------------
// Mirror -> local still runs the reconcile, then the LOCAL handler runs
// ---------------------------------------------------------------------------------------------

test('view A then view L (L local) releases A, sends one upstream view with ids [], and returns false', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-local');
  const { socket } = readyLink(tab.ctx, deps);

  link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps);
  const before = views(socket).length;

  const handled = link.interceptRelay(tab.ctx, { type: 'view', ids: ['L'], activeId: 'L' }, deps);

  assert.equal(handled, false, 'a frame naming a local id keeps today\'s `false` — the local handler runs');
  const viewerLink = link.linkFor(M, tab.ctx);
  const aViewers = viewerLink.viewers.get('A');
  assert.equal(!aViewers || !aViewers.has(tab.ctx), true, 'A was released');
  const frames = views(socket).slice(before);
  assert.equal(frames.length, 1, 'one upstream view for the machine this socket owns a link to');
  assert.deepEqual(frames[0], { type: 'view', ids: [], activeId: '', reason: 'hub-view' });
});

// ---------------------------------------------------------------------------------------------
// Hidden window
// ---------------------------------------------------------------------------------------------

test('a hidden window view{ids:[], shownIds:[A]} releases A and forwards ids:[] plus shownIds', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-hidden');
  const { socket } = readyLink(tab.ctx, deps);

  link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps);
  const before = views(socket).length;

  const handled = link.interceptRelay(tab.ctx, { type: 'view', ids: [], shownIds: ['A'] }, deps);

  assert.equal(handled, false, 'no ids declared: the local handler still runs');
  const viewerLink = link.linkFor(M, tab.ctx);
  const aViewers = viewerLink.viewers.get('A');
  assert.equal(!aViewers || !aViewers.has(tab.ctx), true, 'frame delivery is released for A');
  const frames = views(socket).slice(before);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], { type: 'view', ids: [], activeId: '', reason: 'hub-view', shownIds: ['A'] });
});

// ---------------------------------------------------------------------------------------------
// One socket dropping an id does not disturb another
// ---------------------------------------------------------------------------------------------

test('two hub sockets view A; when one drops A the other still views it', () => {
  const deps = makeDeps();
  const one = fakeCtx('tab-one');
  const two = fakeCtx('tab-two');
  readyLink(one.ctx, deps);
  readyLink(two.ctx, deps);

  link.interceptRelay(one.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps);
  link.interceptRelay(two.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps);

  const linkOne = link.linkFor(M, one.ctx);
  const linkTwo = link.linkFor(M, two.ctx);
  assert.notEqual(linkOne, linkTwo, 'each hub socket owns its own viewer link');

  assert.equal(link.interceptRelay(one.ctx, { type: 'view', ids: ['B'], activeId: 'B' }, deps), true);

  assert.equal(linkOne.viewers.get('A')?.has(one.ctx) || false, false, 'socket one released A');
  assert.equal(linkTwo.viewers.get('A').has(two.ctx), true, 'socket two still views A');
  assert.equal(linkOne.viewers.get('B').has(one.ctx), true, 'and socket one now views B');
});

// ---------------------------------------------------------------------------------------------
// The mixed / local rules must not move
// ---------------------------------------------------------------------------------------------

test('a view naming ONLY local ids opens no link and returns false when this socket holds no viewer link', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-all-local');

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['L1', 'L2'], activeId: 'L1' }, deps), false);
  assert.equal(link.listLinks().length, 0, 'no mirror named: nothing to dial, nothing to release');
  assert.equal(FakeBoxSocket.instances.length, 0);
});

test('a local-only view on a socket that DOES hold a viewer link still tells that box nothing is shown', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-local-with-link');
  const { socket } = readyLink(tab.ctx, deps);

  link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps);
  socket.sent.length = 0;

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['L'], activeId: 'L' }, deps), false);

  assert.deepEqual(views(socket), [{ type: 'view', ids: [], activeId: '', reason: 'hub-view' }],
    'the switched-away frame is exactly the one that must release the mirror');
  const aViewers = link.linkFor(M, tab.ctx).viewers.get('A');
  assert.equal(!aViewers || !aViewers.has(tab.ctx), true);
});

test('a mixed view (mirror + local) registers the mirror, forwards it, and still returns false', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-mixed');
  const { socket } = readyLink(tab.ctx, deps);

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A', 'L'], activeId: 'A' }, deps), false,
    'the local handler must still run for the local id');
  assert.equal(link.linkFor(M, tab.ctx).viewers.get('A').has(tab.ctx), true);
  const frames = views(socket);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].ids, ['A'], 'the upstream set is the mirror subset for that machine');
  assert.equal(frames[0].activeId, 'A');
});

test('an empty view with no prior viewer allocates nothing and returns false', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-empty');
  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: [], activeId: '' }, deps), false);
  assert.equal(link.listLinks().length, 0, 'no upstream link is opened for a frame with nothing to show');
});

test('a mirror on a machine with no registry row relays nothing and returns true (handled, no local fallback)', () => {
  const deps = makeDeps();
  deps.machineRow = () => null;
  const tab = fakeCtx('tab-no-row');
  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps), true);
  assert.equal(link.listLinks().length, 0, 'no upstream link can be opened without a registry row');
  assert.deepEqual(tab.frames, [], 'a view invents no refusal frame (unlike the lifecycle types)');
});

// ---------------------------------------------------------------------------------------------
// No
// second hop on the live-terminal relay: a PEER socket's frame for a MIRROR id is refused at the
// single relay seam, before anything is dialled.
// ---------------------------------------------------------------------------------------------

const REFUSAL_COPY = 'This session belongs to another machine. Open it on that machine or through the coordinator.';

test('a peer viewer socket gets machine_forward_loop for a mirror (attach and input) and no link is dialled', () => {
  const deps = makeDeps();
  const peer = fakeCtx('peer-attach', { peerLink: 'viewer', auth: peerAuth('peer-A') });

  for (const type of ['attach', 'input']) {
    assert.equal(link.interceptRelay(peer.ctx, { type, id: 'A' }, deps), true, `${type} is handled (refused), not fallen through`);
  }

  assert.equal(FakeBoxSocket.instances.length, 0, 'the dial seam is never reached');
  assert.equal(link.listLinks().length, 0, 'no upstream link exists');
  assert.equal(peer.frames.length, 2);
  for (const frame of peer.frames) {
    assert.equal(frame.type, 'session-lifecycle-result');
    assert.equal(frame.ok, false);
    assert.equal(frame.code, 'machine_forward_loop');
    assert.equal(frame.id, 'A');
    assert.equal(frame.error, REFUSAL_COPY);
  }
  assert.deepEqual(peer.frames.map((f) => f.action), ['attach', 'input'], 'the refusal names the refused type');
});

test('the peer marker alone is enough — peerLink OR the peer-control scope, on a control link too', () => {
  const cases = [
    { peerLink: 'control' },
    { auth: peerAuth('peer-scope-only') },
  ];
  for (const opts of cases) {
    FakeBoxSocket.reset();
    link._resetForTests();
    const deps = makeDeps();
    const peer = fakeCtx(`peer-${JSON.stringify(Object.keys(opts))}`, opts);
    assert.equal(link.interceptRelay(peer.ctx, { type: 'input', id: 'A' }, deps), true);
    assert.equal(FakeBoxSocket.instances.length, 0, 'nothing dialled');
    assert.equal(peer.frames[0]?.code, 'machine_forward_loop');
  }
});

test('a browser socket (no peerLink, no peer-control scope) relaying a mirror is relayed as today', () => {
  const deps = makeDeps();
  const tab = fakeCtx('tab-browser');

  assert.equal(link.interceptRelay(tab.ctx, { type: 'attach', id: 'A' }, deps), true);
  assert.equal(FakeBoxSocket.instances.length, 1, 'the browser frame still dials the box');
  assert.equal(link.linkFor(M, tab.ctx) !== null, true, 'the viewer link exists');
  assert.deepEqual(tab.frames, [], 'a browser frame gets no refusal');
});

test('a peer frame for a session LOCAL to this machine is handled locally (mirror === null)', () => {
  const deps = makeDeps();
  const peer = fakeCtx('peer-local', { peerLink: 'viewer', auth: peerAuth('peer-L') });

  assert.equal(link.interceptRelay(peer.ctx, { type: 'attach', id: 'L' }, deps), false, 'the local handler keeps the frame');
  assert.equal(link.interceptRelay(peer.ctx, { type: 'input', id: 'L' }, deps), false);
  assert.equal(FakeBoxSocket.instances.length, 0, 'nothing dialled for a local id');
  assert.deepEqual(peer.frames, [], 'no refusal frame for a local id');
  assert.deepEqual(link.hopRefusedCounters(), [], 'no hop refusal was counted');
});

test('a reach principal (auth.source=reach-grant / transport=reach) is treated as a peer', () => {
  const cases = [
    { source: 'reach-grant', transport: 'reach', scopes: new Set(['reach:read']) },
    { transport: 'reach', scopes: new Set(['reach:drive']) },
    { source: 'pool-uplink', scopes: new Set(['pool']) },
  ];
  for (const auth of cases) {
    FakeBoxSocket.reset();
    link._resetForTests();
    const deps = makeDeps();
    const reach = fakeCtx(`reach-${auth.source || auth.transport}`, { auth });
    assert.equal(link.interceptRelay(reach.ctx, { type: 'input', id: 'A' }, deps), true);
    assert.equal(FakeBoxSocket.instances.length, 0, `nothing dialled for ${JSON.stringify(auth.source)}`);
    assert.equal(reach.frames[0]?.code, 'machine_forward_loop');
  }
});

test('a peer view mixing local and mirror ids keeps only the local ids and dials nothing', () => {
  const deps = makeDeps();
  const peer = fakeCtx('peer-mixed-view', { peerLink: 'viewer', auth: peerAuth('peer-V') });

  assert.equal(link.interceptRelay(peer.ctx, { type: 'view', ids: ['A', 'L'], activeId: 'A' }, deps), false,
    'a surviving local id keeps today\'s `false` — the local handler runs');
  assert.equal(FakeBoxSocket.instances.length, 0, 'the mirror id was dropped, so nothing was dialled');
  assert.equal(link.listLinks().length, 0);
  assert.deepEqual(peer.frames, [], 'a mixed peer view invents no refusal frame');
  assert.deepEqual(link.hopRefusedCounters(), [], 'and counts no refusal');
});

test('a peer view naming ONLY mirror ids is refused once, for the first id', () => {
  const deps = makeDeps();
  const peer = fakeCtx('peer-mirror-view', { peerLink: 'viewer', auth: peerAuth('peer-V') });

  assert.equal(link.interceptRelay(peer.ctx, { type: 'view', ids: ['A', 'B'], activeId: 'A' }, deps), true);
  assert.equal(FakeBoxSocket.instances.length, 0, 'nothing dialled');
  assert.equal(peer.frames.length, 1, 'exactly one refusal for the whole frame');
  assert.equal(peer.frames[0].id, 'A', 'the FIRST mirror id is the one named');
  assert.equal(peer.frames[0].action, 'view');
  assert.equal(peer.frames[0].code, 'machine_forward_loop');
});

test('a peer view with ids [] and a mirror only in shownIds never dials that mirror', () => {
  const deps = makeDeps();
  const peer = fakeCtx('peer-hidden-view', { peerLink: 'viewer', auth: peerAuth('peer-V') });

  assert.equal(link.interceptRelay(peer.ctx, { type: 'view', ids: [], shownIds: ['A'] }, deps), false);
  assert.equal(FakeBoxSocket.instances.length, 0, 'the shownIds mirror is dropped too: no dial');
  assert.deepEqual(peer.frames, []);
});

test('hop_refused: the counter increments on every refusal; the line is throttled to one per (peer, machine) per 60 s', () => {
  let now = 1000;
  const lines = [];
  const deps = { ...makeDeps(), now: () => now, log: { warn: (m) => lines.push(m) } };
  const peerT = fakeCtx('peer-throttle', { peerLink: 'viewer', auth: peerAuth('peer-T') });
  const peerU = fakeCtx('peer-other', { peerLink: 'control', auth: peerAuth('peer-U') });

  link.interceptRelay(peerT.ctx, { type: 'input', id: 'A' }, deps);   // 1st: logs
  link.interceptRelay(peerT.ctx, { type: 'input', id: 'A' }, deps);   // same pair inside the window
  now += 30000;
  link.interceptRelay(peerT.ctx, { type: 'input', id: 'B' }, deps);   // same pair, still inside
  link.interceptRelay(peerU.ctx, { type: 'input', id: 'A' }, deps);   // a different peer: logs

  assert.deepEqual(lines, [
    `[remote-link] hop_refused peer=peer-T machine=${M} type=input`,
    `[remote-link] hop_refused peer=peer-U machine=${M} type=input`,
  ]);

  now += 60000; // the window has passed for (peer-T, M)
  link.interceptRelay(peerT.ctx, { type: 'attach', id: 'A' }, deps);
  assert.equal(lines.length, 3);
  assert.equal(lines[2], `[remote-link] hop_refused peer=peer-T machine=${M} type=attach`);

  const rows = link.hopRefusedCounters();
  assert.deepEqual(rows.find((r) => r.peer === 'peer-T'), { peer: 'peer-T', machine: M, count: 4, type: 'attach' },
    'the counter counts EVERY refusal, throttled or not');
  assert.deepEqual(rows.find((r) => r.peer === 'peer-U'), { peer: 'peer-U', machine: M, count: 1, type: 'input' });
});

test('hop_refused: two machines from one peer are counted and logged separately', () => {
  const now = 5000;
  const lines = [];
  const deps = { ...makeDeps(), now: () => now, log: { warn: (m) => lines.push(m) } };
  const peer = fakeCtx('peer-two-boxes', { peerLink: 'viewer', auth: peerAuth('peer-X') });

  link.interceptRelay(peer.ctx, { type: 'input', id: 'A' }, deps); // mirror on M
  link.interceptRelay(peer.ctx, { type: 'input', id: 'C' }, deps); // mirror on M2

  assert.deepEqual(lines, [
    `[remote-link] hop_refused peer=peer-X machine=${M} type=input`,
    `[remote-link] hop_refused peer=peer-X machine=${M2} type=input`,
  ]);
  assert.equal(link.hopRefusedCounters().length, 2);
});

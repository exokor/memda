'use strict';

// @test-inputs: ../lib/peer-path-links.js ../lib/relay-upstream-health.js ../lib/peer-path.js

// The LINK-side reactions to the path table — lib/peer-path-links.js.
//
//   - on `path-reset` (a network change / wake) every open, READY machine link is VALIDATED at
//     once with one WS ping — a link that answers its pong is left alone, and only a socket silent
//     for PROBE_DEADLINE_MS (4 s) is force-reconnected, exactly once. A false suspect therefore
//     costs one ping, not a viewer-socket teardown.
//   - on `path-changed` for an origin (the re-promotion probe's `via:*` → `direct` flip) the links
//     whose machine row OWNS that origin are force-reconnected, so a link on a relay tunnel lands
//     back on the LAN.
//
// The path layer and the link module are FAKES: a tiny event hub stands in for `lib/peer-path.js`'s
// `onChange`, a recording stub stands in for `lib/remote-machine-link.js`'s `listLinks` /
// `forceReconnect` (the ONE recovery action), a hand-driven timer pair stands in for the deadline, and
// a FakeSocket (an EventEmitter with `ping()`) stands in for the ws socket. No port, no db, no real
// clock — the whole file is synchronous.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { installPeerPathLinks, _originOfUrl } = require('../lib/peer-path-links');
const { PROBE_DEADLINE_MS } = require('../lib/relay-upstream-health');
const peerPath = require('../lib/peer-path');

/** The two-event hub `lib/peer-path.js` publishes: `path-reset` and `path-changed`. */
function fakePeerPath() {
  const listeners = new Set();
  return {
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event, payload) {
      for (const listener of [...listeners]) listener(event, payload);
    },
    subscribers: () => listeners.size,
  };
}

/** The ONE recovery action of lib/remote-machine-link.js, recorded. */
function fakeLinks(links) {
  const calls = [];
  return {
    calls,
    listLinks: () => links,
    forceReconnect: (link, reason) => calls.push({ id: link.machineInstanceId, reason }),
  };
}

/** A hand-driven timer pair: the validation deadline is fired by the test, never a real clock. */
function fakeTimers() {
  const queue = new Map();
  let seq = 0;
  return {
    setTimeout(fn, ms) {
      seq += 1;
      queue.set(seq, { fn, ms });
      return seq;
    },
    clearTimeout(id) {
      queue.delete(id);
    },
    delays: () => [...queue.values()].map((entry) => entry.ms),
    pending: () => queue.size,
    /** Fire every armed deadline (there is at most one per validated link). */
    runAll() {
      const entries = [...queue.values()];
      queue.clear();
      for (const entry of entries) entry.fn();
    },
  };
}

/** The ws socket surface lib/remote-machine-link.js exposes: an EventEmitter with `ping()`. */
class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.pingCalls = 0;
  }

  ping() {
    this.pingCalls += 1;
  }

  /** The peer answered the probe. */
  pong() {
    this.emit('pong');
  }
}

const openLink = (machineInstanceId, url = `wss://${machineInstanceId}.example.test/ws`) => ({ machineInstanceId, url, closed: false });

/** An OPEN link in the state `remote-machine-link.js` calls READY (a completed upgrade + a live socket). */
const readyLink = (machineInstanceId, socket, url = `wss://${machineInstanceId}.example.test/ws`) => ({
  machineInstanceId, url, closed: false, ready: true, socket,
});

/** Install the reactions with a hand-driven clock; returns the fake link module + timers. */
function install({ links, peerPath: hub = fakePeerPath(), logger = { warn() {} } } = {}) {
  const timers = fakeTimers();
  const handle = installPeerPathLinks({ peerPath: hub, links, logger, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });
  return { peerPath: hub, links, timers, handle };
}

afterEach(() => {
  peerPath._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// A path-reset VALIDATES: one ping per ready link, recycle only a silent deadline
// ---------------------------------------------------------------------------------------------

test('a path-reset pings every ready link ONCE at the shared 4 s deadline', () => {
  const socket = new FakeSocket();
  const { peerPath: hub, links, timers } = install({ links: fakeLinks([readyLink('ctm-a', socket)]) });

  hub.emit('path-reset', { reason: 'network_change', cleared: 1 });

  assert.equal(socket.pingCalls, 1, 'one ping, immediately — no missed-ping wait');
  assert.deepEqual(timers.delays(), [PROBE_DEADLINE_MS], 'the deadline is the ONE exported probe deadline (4000 ms)');
  assert.deepEqual(links.calls, [], 'nothing is recycled while the probe is in flight');
});

test('a link whose socket answers pong before the deadline is NOT force-reconnected', () => {
  const socket = new FakeSocket();
  const { peerPath: hub, links, timers } = install({ links: fakeLinks([readyLink('ctm-a', socket)]) });

  hub.emit('path-reset', { reason: 'wake', cleared: 1 });
  assert.equal(socket.pingCalls, 1);
  socket.pong();

  assert.equal(timers.pending(), 0, 'the pong cleared the deadline');
  assert.equal(socket.listenerCount('pong'), 0, 'and the once-listener was removed on settle');
  timers.runAll();
  assert.deepEqual(links.calls, [], 'a link that answered is left exactly as it was');
});

test('a link whose socket stays silent IS force-reconnected exactly once, at the deadline', () => {
  const socket = new FakeSocket();
  const { peerPath: hub, links, timers } = install({ links: fakeLinks([readyLink('ctm-a', socket)]) });

  hub.emit('path-reset', { reason: 'network_change', cleared: 1 });
  assert.deepEqual(links.calls, [], 'silence before the deadline is not yet a fault');

  timers.runAll();
  assert.deepEqual(links.calls, [{ id: 'ctm-a', reason: 'path-reset' }], 'one recycle — the reason the log line already carries');

  // A late pong (the socket answered after its deadline fired) must not recycle a second time.
  socket.pong();
  timers.runAll();
  assert.equal(links.calls.length, 1, 'exactly once, however late the pong lands');
});

test('a link that is not ready (dialing) is untouched — and a closed one is not pinged either', () => {
  const dialing = new FakeSocket();
  const { peerPath: hub, links, timers } = install({
    links: fakeLinks([
      { machineInstanceId: 'ctm-dialing', url: 'wss://ctm-dialing.example.test/ws', closed: false, ready: false, socket: dialing },
      { machineInstanceId: 'ctm-closed', url: 'wss://ctm-closed.example.test/ws', closed: true, ready: true, socket: new FakeSocket() },
    ]),
  });

  hub.emit('path-reset', { reason: 'network_change', cleared: 2 });

  assert.equal(dialing.pingCalls, 0, 'a link still dialing has no stream to question');
  assert.deepEqual(timers.delays(), [], 'and no deadline is armed for it');
  timers.runAll();
  assert.deepEqual(links.calls, [], 'the next dial measures a link that was not ready');
});

test('a link whose socket was replaced before the deadline is untouched', () => {
  const socket = new FakeSocket();
  const link = readyLink('ctm-a', socket);
  const { peerPath: hub, links, timers } = install({ links: fakeLinks([link]) });

  hub.emit('path-reset', { reason: 'wake', cleared: 1 });
  assert.equal(socket.pingCalls, 1);

  // Someone else already recovered the link: a fresh socket is in place before the deadline fires.
  link.socket = new FakeSocket();
  timers.runAll();

  assert.deepEqual(links.calls, [], 'a validation never reconnects a socket that was already replaced');
  assert.equal(socket.listenerCount('pong'), 0, 'and it left no listener behind on the abandoned socket');
});

test('a link that closed before the deadline is untouched', () => {
  const socket = new FakeSocket();
  const link = readyLink('ctm-a', socket);
  const { peerPath: hub, links, timers } = install({ links: fakeLinks([link]) });

  hub.emit('path-reset', { reason: 'wake', cleared: 1 });
  link.closed = true;
  timers.runAll();

  assert.deepEqual(links.calls, [], 'a link that closed itself is somebody else\'s recovery');
});

test('two path-resets in a row ping a link once and recycle it once', () => {
  const socket = new FakeSocket();
  const { peerPath: hub, links, timers } = install({ links: fakeLinks([readyLink('ctm-a', socket)]) });

  hub.emit('path-reset', { reason: 'wake', cleared: 1 });
  hub.emit('path-reset', { reason: 'network_change', cleared: 0 });

  assert.equal(socket.pingCalls, 1, 'the second reset does not start a second ping for the same link');
  assert.equal(timers.pending(), 1, 'and only the first deadline is armed');

  timers.runAll();
  assert.deepEqual(links.calls, [{ id: 'ctm-a', reason: 'path-reset' }], 'one recycle for the whole burst');
});

test('one reset line naming the reason and how many links it put under validation', () => {
  const warnings = [];
  const socket = new FakeSocket();
  const { peerPath: hub } = install({ links: fakeLinks([readyLink('ctm-a', socket)]), logger: { warn: (m) => warnings.push(m) } });

  hub.emit('path-reset', { reason: 'network_change', cleared: 3 });

  assert.deepEqual(warnings, ['[peer-path-links] path-reset reason=network_change links=1 validating']);
});

// ---------------------------------------------------------------------------------------------
// A re-confirmed path is not a promotion (the real path layer, end to end)
// ---------------------------------------------------------------------------------------------

test('via:x -> reset -> direct still recycles the owning link (the promotion case is kept)', () => {
  // The REAL lib/peer-path.js table drives the reactions here, so this pins the emission contract
  // (a re-measured path emits nothing; a real promotion does) against the actual consumer.
  const ORIGIN = 'https://198.51.100.9:3466';
  const { links } = install({ peerPath, links: fakeLinks([{ machineInstanceId: 'ctm-contoso', url: 'wss://198.51.100.9:3466/ws', closed: false, ready: false }]) });

  peerPath.recordWin(ORIGIN, 'via:ctm-contoso', 'tunnel');
  peerPath.reset('network_change');
  assert.deepEqual(links.calls, [], 'the reset itself recycles nothing — it validates, and this link is not ready');

  peerPath.recordWin(ORIGIN, 'direct', 'promoted');
  assert.deepEqual(links.calls, [{ id: 'ctm-contoso', reason: 'path-promoted' }], 'the LAN re-promotion still recycles the owning link');
});

test('reset -> the SAME path re-measured recycles nothing', () => {
  const ORIGIN = 'https://198.51.100.9:3466';
  const { links } = install({ peerPath, links: fakeLinks([{ machineInstanceId: 'ctm-contoso', url: 'wss://198.51.100.9:3466/ws', closed: false, ready: false }]) });

  peerPath.recordWin(ORIGIN, 'direct', 'direct');
  peerPath.reset('network_change');
  peerPath.recordWin(ORIGIN, 'direct', 'direct'); // the next dial re-measures the SAME path

  assert.deepEqual(links.calls, [], 'a dry suspect must not recycle a healthy link a second time');
});

// ---------------------------------------------------------------------------------------------
// A promotion recycles only the links that own the origin
// ---------------------------------------------------------------------------------------------

test('path-changed recycles the links whose machine row owns the promoted origin (by targetId)', () => {
  const peerPath = fakePeerPath();
  const links = fakeLinks([
    openLink('ctm-contoso', 'wss://198.51.100.9:3466/ws'),
    openLink('ctm-other', 'wss://198.51.100.8:3466/ws'),
  ]);
  installPeerPathLinks({ peerPath, links, logger: { warn() {} } });

  peerPath.emit('path-changed', { origin: 'https://198.51.100.9:3466', targetId: 'ctm-contoso', path: 'direct', reason: 'promoted' });

  assert.deepEqual(links.calls, [{ id: 'ctm-contoso', reason: 'path-promoted' }], 'only the promoting machine\'s link is recycled');
});

test('with no targetId the link whose own url dials the origin is matched (ws/wss folded to http/https)', () => {
  const peerPath = fakePeerPath();
  const links = fakeLinks([
    openLink('ctm-contoso', 'wss://198.51.100.9:3466/ws'),
    openLink('ctm-other', 'wss://198.51.100.8:3466/ws'),
  ]);
  installPeerPathLinks({ peerPath, links, logger: { warn() {} } });

  // The path table recorded the origin from the pinned `https:` dial; the link dials `wss:` — the same
  // endpoint, so `_originOfUrl` must fold them together or the recycle would never fire.
  peerPath.emit('path-changed', { origin: 'https://198.51.100.9:3466', targetId: '', path: 'direct', reason: 'promoted' });

  assert.deepEqual(links.calls, [{ id: 'ctm-contoso', reason: 'path-promoted' }]);
});

test('a path-changed for an origin no open link dials recycles nothing', () => {
  const peerPath = fakePeerPath();
  const links = fakeLinks([openLink('ctm-a', 'wss://198.51.100.9:3466/ws')]);
  installPeerPathLinks({ peerPath, links, logger: { warn() {} } });

  peerPath.emit('path-changed', { origin: 'https://198.51.100.99:3466', targetId: 'ctm-z', path: 'direct', reason: 'promoted' });

  assert.deepEqual(links.calls, [], 'an unrelated origin disturbs no link');
});

// ---------------------------------------------------------------------------------------------
// wiring — laziness, inertness, unsubscribe, fault isolation
// ---------------------------------------------------------------------------------------------

test('the link module is resolved LAZILY — the resolver is never called before the first event', () => {
  const peerPath = fakePeerPath();
  const links = fakeLinks([]);
  let resolutions = 0;
  installPeerPathLinks({
    peerPath,
    links: () => { resolutions += 1; return links; },
    logger: { warn() {} },
  });
  assert.equal(resolutions, 0, 'installing the reactions requires nothing');
  peerPath.emit('path-change-unknown', {});
  assert.equal(resolutions, 0, 'an event this module ignores does not resolve the link module either');
  peerPath.emit('path-reset', { reason: 'network_change', cleared: 1 });
  assert.equal(resolutions, 1, 'the first reaction resolves it — once');
  peerPath.emit('path-reset', { reason: 'wake', cleared: 0 });
  assert.equal(resolutions, 1, '...and only once for the process');
});

test('stop() unsubscribes — no further recycle reaches the link module', () => {
  const peerPath = fakePeerPath();
  const links = fakeLinks([openLink('ctm-a')]);
  const handle = installPeerPathLinks({ peerPath, links, logger: { warn() {} } });
  assert.equal(peerPath.subscribers(), 1);
  handle.stop();
  assert.equal(peerPath.subscribers(), 0);
  peerPath.emit('path-reset', { reason: 'network_change', cleared: 1 });
  assert.deepEqual(links.calls, []);
});

test('a missing path layer or link module is inert (and warned once), never a throw', () => {
  const warnings = [];
  const logger = { warn: (message) => warnings.push(message) };
  assert.equal(typeof installPeerPathLinks({}).stop, 'function', 'no peerPath');
  assert.equal(typeof installPeerPathLinks({ peerPath: {}, links: null, logger }).stop, 'function', 'a peerPath with no onChange');
  const hub = fakePeerPath();
  installPeerPathLinks({ peerPath: hub, links: null, logger });
  hub.emit('path-reset', {});
  assert.equal(warnings.length, 2, 'the absent-link-module case is warned exactly once, beside the one reset line');
  assert.match(warnings[0], /inert/);
  assert.match(warnings[1], /\[peer-path-links\] path-reset reason=reset links=0 validating/, 'nothing was validated — there is no link module');
});

test('a resolver that throws, and a throwing forceReconnect, are REPORTED never rethrown', () => {
  const warnings = [];
  const hub = fakePeerPath();
  installPeerPathLinks({ peerPath: hub, links: () => { throw new Error('no link module'); }, logger: { warn: (m) => warnings.push(m) } });
  assert.doesNotThrow(() => hub.emit('path-reset', {}));
  assert.equal(warnings.length, 2, 'the inert warning, plus the per-reset line');

  const socket = new FakeSocket();
  const throwing = {
    listLinks: () => [readyLink('ctm-a', socket)],
    forceReconnect: () => { throw new Error('retire failed'); },
  };
  const warnings2 = [];
  const timers2 = fakeTimers();
  const hub2 = fakePeerPath();
  installPeerPathLinks({ peerPath: hub2, links: throwing, logger: { warn: (m) => warnings2.push(m) }, setTimeout: timers2.setTimeout, clearTimeout: timers2.clearTimeout });
  hub2.emit('path-reset', {});
  assert.equal(socket.pingCalls, 1);
  assert.doesNotThrow(() => timers2.runAll(), 'the recovery fault never escapes the path layer\'s dispatch');
  assert.equal(warnings2.filter((m) => /force-reconnect failed/.test(m)).length, 1, 'the link fault is reported, not thrown');
});

test('an unreadable listLinks is "nothing to recycle", never a throw', () => {
  const peerPath = fakePeerPath();
  installPeerPathLinks({
    peerPath,
    links: { listLinks: () => { throw new Error('links gone'); }, forceReconnect: () => {} },
    logger: { warn() {} },
  });
  assert.doesNotThrow(() => peerPath.emit('path-reset', {}));
});

// ---------------------------------------------------------------------------------------------
// _originOfUrl — the one folding the match depends on
// ---------------------------------------------------------------------------------------------

test('_originOfUrl folds ws→http and wss→https, lowercases, and drops the path', () => {
  assert.equal(_originOfUrl('wss://198.51.100.9:3466/ws'), 'https://198.51.100.9:3466');
  assert.equal(_originOfUrl('ws://198.51.100.9:3466/ws'), 'http://198.51.100.9:3466');
  assert.equal(_originOfUrl('https://198.51.100.9:3466/api/x'), 'https://198.51.100.9:3466');
  assert.equal(_originOfUrl('WSS://Host.Example.Test:9/ws'), 'https://host.example.test:9');
  assert.equal(_originOfUrl(''), '', 'an empty url names no origin');
  assert.equal(_originOfUrl('not a url'), '', 'an unparsable url names no origin');
});

'use strict';

// The outbound byte counters: the frame's socket-buffer stamp reaching the trace's workload,
// plus `wsOutbound.byLink`.
// `wsOutbound.sessionsFull` (every full `sessions` frame by cause x link), the byType/byLink
// no-regression pin, and the diagnostics endpoint's `catalogWatch` field.
// The fourth
// link bucket `browser-mobile`, the key for a non-peer socket whose `clientBuild.surface` is
// 'mobile' (the phone's client-info frame, public/m/app.js).
//
// Drives the REAL counting functions: server.js cannot be required from a test (it boots the
// server and would bind/migrate), so `_wsOutboundBytes` / `_wsOutboundLinkKey` / `_recordWsOutbound`
// / `_wsOutboundDiagnostics` are sliced out of it with the shared brace-balanced slicer and run in a
// vm sandbox -- the same pattern as tests/api-path-status-route.test.js. The store shape itself is
// read from server.js's own `_wsOutbound` literal, so the class set under test is the one shipped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice.js');
const { createTypingInteractionTraceStore } = require('../lib/typing-interaction-trace.js');
// The real client-info sanitizer, so the `surface` the phone declares is proven to survive
// onto `ws.clientBuild` (the frame handler's own path) rather than being re-typed here.
const { sanitizeClientInfo } = require('../lib/client-build-info.js');

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extractFunction(name) {
  return extractFunctionSource(serverSource, name, { kind: 'function' }).text;
}

// The four class buckets the counters ship with, read off server.js's own literal (not re-typed
// here) -- a fifth class, or a renamed one, must show up in this test.
function loadCounters() {
  const literal = /const _wsOutbound = \{[\s\S]*?\n\};/.exec(serverSource);
  assert.ok(literal, 'server.js must declare the _wsOutbound counter store');
  // The shipped link buckets and the socket→key mapping, sliced the same way. They are read
  // (never re-typed) so a renamed or added link bucket shows up here.
  const links = /const WS_OUTBOUND_LINKS = Object\.freeze\(\[[^\]]*\]\);/.exec(serverSource);
  assert.ok(links, 'server.js must declare the outbound link buckets');
  const sandbox = { Buffer };
  vm.runInNewContext([
    literal[0],
    links[0],
    extractFunction('_wsOutboundBytes'),
    extractFunction('_wsOutboundLinkKey'),
    extractFunction('_recordWsOutbound'),
    extractFunction('_wsOutboundDiagnostics'),
    `this.helpers = {
      _wsOutboundBytes, _wsOutboundLinkKey, _recordWsOutbound, _wsOutboundDiagnostics,
      classNames: Object.keys(_wsOutbound.byClass),
      linkNames: [...WS_OUTBOUND_LINKS],
      makeStore: () => ({
        startedAt: 1_000_000,
        byType: new Map(),
        byClass: Object.fromEntries(Object.entries(_wsOutbound.byClass)
          .map(([name, record]) => [name, { ...record }])),
      }),
    };`,
  ].join('\n'), sandbox);
  return sandbox.helpers;
}

const plain = value => JSON.parse(JSON.stringify(value));

test('N sends of one type yield messages=N, bytes=sum and maxBytes=max', () => {
  // Cross-realm values from the vm sandbox (arrays included) are normalized through JSON.
  const { _recordWsOutbound, classNames, makeStore } = loadCounters();
  assert.deepEqual(plain(classNames), ['interactive', 'stream', 'bulk', 'frame']);
  const store = makeStore();
  const sizes = [120, 1651806, 40];
  for (const bytes of sizes) {
    assert.equal(_recordWsOutbound(store, 'sessions', 'bulk', bytes), 'sessions');
  }
  const entry = store.byType.get('sessions');
  assert.equal(entry.messages, 3);
  assert.equal(entry.bytes, 120 + 1651806 + 40);
  assert.equal(entry.maxBytes, 1651806);
  // The same bytes are accumulated per traffic class.
  assert.deepEqual(plain(store.byClass.bulk), { messages: 3, bytes: 1651966 });
  assert.deepEqual(plain(store.byClass.stream), { messages: 0, bytes: 0 });
  // The frame channel is its own class, counted by the frame fan-out (not by classifyWsPayload).
  _recordWsOutbound(store, 'frame', 'frame', 512);
  assert.deepEqual(plain(store.byClass.frame), { messages: 1, bytes: 512 });
});

test('more than 64 distinct types are counted under other', () => {
  const { _recordWsOutbound, makeStore } = loadCounters();
  const store = makeStore();
  for (let index = 0; index < 80; index += 1) {
    _recordWsOutbound(store, `type-${index}`, 'stream', 10);
  }
  const named = [...store.byType.keys()].filter(key => key !== 'other');
  assert.equal(named.length, 64, 'the cap is 64 NAMED types');
  assert.equal(store.byType.size, 65, '...plus the one terminal other bucket');
  assert.deepEqual(plain(store.byType.get('other')), { messages: 16, bytes: 160, maxBytes: 10 });
  // A type that was already admitted keeps counting, cap or not -- only NEW types overflow.
  _recordWsOutbound(store, 'type-0', 'stream', 10);
  assert.equal(store.byType.get('type-0').messages, 2);
  assert.equal(store.byType.get('other').messages, 16);
  // Totals are conserved: every call landed in exactly one bucket.
  const totals = [...store.byType.values()].reduce(
    (sum, record) => ({ messages: sum.messages + record.messages, bytes: sum.bytes + record.bytes }),
    { messages: 0, bytes: 0 },
  );
  assert.deepEqual(totals, { messages: 81, bytes: 810 });
});

test('a type name too long to be a key falls back to unknown, never grows the map', () => {
  const { _recordWsOutbound, makeStore } = loadCounters();
  const store = makeStore();
  assert.equal(_recordWsOutbound(store, '', 'interactive', 5), 'unknown');
  assert.equal(_recordWsOutbound(store, undefined, 'interactive', 5), 'unknown');
  assert.equal(store.byType.get('unknown').messages, 2);
  // An unknown traffic class contributes to the type tally but to no class bucket.
  const before = plain(store.byClass);
  _recordWsOutbound(store, 'sessions', 'nonsense', 7);
  assert.deepEqual(plain(store.byClass), before);
  // A non-finite / negative size can never poison the sums.
  _recordWsOutbound(store, 'sessions', 'bulk', Number.NaN);
  _recordWsOutbound(store, 'sessions', 'bulk', -5);
  assert.deepEqual(plain(store.byType.get('sessions')), { messages: 3, bytes: 7, maxBytes: 7 });
});

test('byte length is UTF-8 for a string, own length for a Buffer, 0 for an object', () => {
  const { _wsOutboundBytes } = loadCounters();
  assert.equal(_wsOutboundBytes('abc'), 3);
  assert.equal(_wsOutboundBytes('é'), 2);
  assert.equal(_wsOutboundBytes(Buffer.from([1, 2, 3, 4])), 4);
  // An object payload is NOT re-serialized here (that stringify is the hot path being priced).
  assert.equal(_wsOutboundBytes({ type: 'sessions', sessions: [] }), 0);
});

test('the diagnostics view is byClass plus the top 16 types by bytes', () => {
  const { _recordWsOutbound, _wsOutboundDiagnostics, makeStore } = loadCounters();
  const store = makeStore();
  store.startedAt = Date.now() - 1500;
  for (let index = 0; index < 20; index += 1) {
    _recordWsOutbound(store, `t${index}`, index % 2 ? 'interactive' : 'bulk', (index + 1) * 1000);
  }
  const view = plain(_wsOutboundDiagnostics(store));
  assert.equal(view.byType.length, 16);
  assert.deepEqual(view.byType.map(entry => entry.type), [
    't19', 't18', 't17', 't16', 't15', 't14', 't13', 't12',
    't11', 't10', 't9', 't8', 't7', 't6', 't5', 't4',
  ]);
  assert.deepEqual(view.byType[0], { type: 't19', messages: 1, bytes: 20000, maxBytes: 20000 });
  assert.deepEqual(Object.keys(view.byClass), ['interactive', 'stream', 'bulk', 'frame']);
  assert.equal(view.byClass.interactive.messages + view.byClass.bulk.messages, 20);
  assert.ok(view.sinceMs >= 1500 && view.sinceMs < 60000, `sinceMs measured from the counter store: ${view.sinceMs}`);
  // Every link bucket is present even with no traffic, so a consumer diffs the view rather
  // than discovering its keys.
  assert.deepEqual(Object.keys(view.byLink), ['browser', 'browser-mobile', 'peer-control', 'peer-viewer']);
  assert.deepEqual(plain(view.byLink), {
    browser: { messages: 20, bytes: 210000 },
    'browser-mobile': { messages: 0, bytes: 0 },
    'peer-control': { messages: 0, bytes: 0 },
    'peer-viewer': { messages: 0, bytes: 0 },
  }, 'an unattributed caller is a browser; the mobile and peer buckets are zeroed, not absent');
});

// --- (byLink) --------

test('the link key is the declared peer role, and browser is the default', () => {
  const { _wsOutboundLinkKey, linkNames } = loadCounters();
  assert.deepEqual(plain(linkNames), ['browser', 'browser-mobile', 'peer-control', 'peer-viewer']);
  assert.equal(_wsOutboundLinkKey({ peerLink: 'control' }), 'peer-control');
  assert.equal(_wsOutboundLinkKey({ peerLink: 'viewer' }), 'peer-viewer');
  // "browser = no peerLink" — an unclaimed role, an unknown word, or no socket at all.
  assert.equal(_wsOutboundLinkKey({ peerLink: '' }), 'browser');
  assert.equal(_wsOutboundLinkKey({}), 'browser');
  assert.equal(_wsOutboundLinkKey(undefined), 'browser');
  // The upgrade handler only ever stamps control/viewer (lib/tunnel-ws-compression.js peerLinkOf),
  // so any other value is a browser rather than a new key nobody declared.
  assert.equal(_wsOutboundLinkKey({ peerLink: 'peer-control' }), 'browser');
  // A peer link wins over any client build — a hub dial is never a phone.
  assert.equal(_wsOutboundLinkKey({ peerLink: 'control', clientBuild: { surface: 'mobile' } }), 'peer-control');
  assert.equal(_wsOutboundLinkKey({ peerLink: 'viewer', clientBuild: { surface: 'desktop' } }), 'peer-viewer');
});

test('byLink counts bytes per link kind, created on first use', () => {
  const { _recordWsOutbound, makeStore } = loadCounters();
  const store = makeStore();
  assert.equal(Object.hasOwn(store, 'byLink'), false, 'the shipped store literal predates the field');
  _recordWsOutbound(store, 'sessions', 'bulk', 650_000, 'browser');
  _recordWsOutbound(store, 'sessions', 'bulk', 900, 'peer-control');
  _recordWsOutbound(store, 'frame', 'frame', 12_000, 'peer-viewer');
  _recordWsOutbound(store, 'frame', 'frame', 8_000, 'peer-viewer');
  assert.deepEqual(plain(store.byLink), {
    browser: { messages: 1, bytes: 650_000 },
    'peer-control': { messages: 1, bytes: 900 },
    'peer-viewer': { messages: 2, bytes: 20_000 },
  });
  // byLink is a second keying of the SAME bytes: its total equals the byType total.
  const totals = [...store.byType.values()].reduce((sum, record) => sum + record.bytes, 0);
  const byLinkTotal = Object.values(store.byLink).reduce((sum, record) => sum + record.bytes, 0);
  assert.equal(byLinkTotal, totals);
});

test('an unattributed caller lands in browser and never grows byLink', () => {
  const { _recordWsOutbound, _wsOutboundDiagnostics, makeStore } = loadCounters();
  const store = makeStore();
  // The frame fan-out (server/init/09.js) passes no socket today, so it must not invent a bucket.
  _recordWsOutbound(store, 'frame', 'frame', 4096);
  assert.deepEqual(Object.keys(store.byLink), ['browser']);
  assert.deepEqual(plain(_wsOutboundDiagnostics(store).byLink.browser), { messages: 1, bytes: 4096 });
  // A negative / non-finite size can never poison the link sums either.
  _recordWsOutbound(store, 'frame', 'frame', Number.NaN, 'peer-viewer');
  _recordWsOutbound(store, 'frame', 'frame', -5, 'peer-viewer');
  assert.deepEqual(plain(store.byLink['peer-viewer']), { messages: 2, bytes: 0 });
});

test('wiring: _wsSend attributes the send to its own socket', () => {
  const wsSend = extractFunction('_wsSend');
  assert.match(wsSend, /_wsOutboundLinkKey\(ws\),/, 'the send site keys the bytes by the receiving socket');
});


test('wiring: _wsSend counts a SENT payload and the frame fan-out counts its own bytes', () => {
  // The counters are only fed if the two send paths call them; pin both call sites here rather
  // than in a second copy of the counting logic.
  const wsSend = extractFunction('_wsSend');
  assert.match(wsSend, /if \(result === ADMISSION_RESULTS\.SENT\) \{[\s\S]*?_recordWsOutbound\(\s*_wsOutbound,/);
  assert.match(wsSend, /decoded\?\.type \|\| opts\.channel \|\| 'unknown'/);
  assert.match(wsSend, /classifyWsPayload\(decoded \|\| payload, opts\.class\)/);
  assert.match(wsSend, /_wsOutboundBytes\(payload\)/);
  // The frame channel bypasses _wsSend, so it must count itself, and its typing stamp must
  // carry the pre-send socket backlog.
  assert.match(serverSource, /_recordWsOutbound\(_wsOutbound, 'frame', 'frame', frameBytes\)/);
  assert.match(serverSource, /const frameSocketBufferedBytes = Number\(client\.bufferedAmount \|\| 0\);\n\s*const sendFailed = !sendFrame\(/);
  assert.match(serverSource, /socketBufferedBytes: frameSocketBufferedBytes,/);
  // The diagnostics endpoint exposes it next to the admission tallies.
  const diagnostics = extractFunction('apiDiagnosticsEventLoop');
  assert.match(diagnostics, /wsOutbound: _wsOutboundDiagnostics\(_wsOutbound\),/);
  assert.match(diagnostics, /wsAdmission: \{/);
});

test('a frame-sent note carries socketBufferedBytes into workload', () => {
  const store = createTypingInteractionTraceStore({ now: () => 1000 });
  const interactionId = store.begin({
    sessionId: 'session-1', inputSeq: 4, clientId: 'client-1', socketGeneration: 2, at: 1000,
  });
  store.note({
    interactionId,
    stage: 'frame-sent',
    at: 1005,
    frameSeq: 17,
    frameKind: 'keyframe',
    frameBytes: 4096,
    socketBufferedBytes: 4096,
  });
  const row = store.snapshot().interactions.find(entry => entry.interactionId === interactionId);
  assert.ok(row, 'the interaction is still retained');
  assert.equal(row.workload.socketBufferedBytes, 4096);
  assert.equal(row.workload.frameBytes, 4096);
  assert.equal(row.stages['frame-sent'].at, 1005);
});

test('a zero backlog is a real measurement, not an absent one', () => {
  const store = createTypingInteractionTraceStore({ now: () => 1000 });
  const zeroId = store.begin({ sessionId: 's', inputSeq: 1, clientId: 'c', socketGeneration: 1, at: 1000 });
  store.note({ interactionId: zeroId, stage: 'frame-sent', at: 1002, socketBufferedBytes: 0 });
  const absentId = store.begin({ sessionId: 's', inputSeq: 2, clientId: 'c', socketGeneration: 1, at: 1000 });
  store.note({ interactionId: absentId, stage: 'frame-sent', at: 1002 });
  const rows = new Map(store.snapshot().interactions.map(entry => [entry.interactionId, entry]));
  // The decision rule needs "0 = the socket had nothing queued", distinct from "not stamped".
  assert.equal(rows.get(zeroId).workload.socketBufferedBytes, 0);
  assert.equal(Object.hasOwn(rows.get(absentId).workload, 'socketBufferedBytes'), false);
});

// --- (catalog watch) ----------

test('a solicited full list is counted by cause and link, a broadcast separately', () => {
  const { _recordWsOutbound, makeStore } = loadCounters();
  const store = makeStore();
  assert.equal(Object.hasOwn(store, 'sessionsFull'), false, 'the shipped store literal predates the field');
  // The hub's own 15 s probe sweep: `list` -> handleList's reply, on the control link.
  _recordWsOutbound(store, 'sessions', 'interactive', 420_000, 'peer-control', 'list-reply');
  // The box's own broadcast of the same rows, same link: a different cause, same type.
  _recordWsOutbound(store, 'sessions', 'bulk', 4_096, 'peer-control');
  // A restore frame fans out to browsers.
  _recordWsOutbound(store, 'sessions', 'bulk', 900, 'browser', 'restore');
  // A non-sessions frame never touches sessionsFull.
  _recordWsOutbound(store, 'sessions-delta', 'stream', 9_084, 'peer-control');
  _recordWsOutbound(store, 'frame', 'frame', 512, 'peer-viewer');
  assert.deepEqual(plain(store.sessionsFull), {
    'list-reply': { 'peer-control': { messages: 1, bytes: 420_000 } },
    broadcast: { 'peer-control': { messages: 1, bytes: 4_096 } },
    restore: { browser: { messages: 1, bytes: 900 } },
  }, 'exactly one level per cause actually seen -- the VIEW zero-seeds, the store does not');
  // byType still sees all three sessions frames; sessionsFull is a second keying of THAT subset.
  assert.deepEqual(plain(store.byType.get('sessions')), { messages: 3, bytes: 424_996, maxBytes: 420_000 });
  const sessionsBytes = ['list-reply', 'broadcast', 'restore'].reduce(
    (sum, cause) => sum + Object.values(store.sessionsFull[cause]).reduce((inner, record) => inner + record.bytes, 0), 0);
  assert.equal(sessionsBytes, 424_996, 'the cause split conserves the sessions bytes it counts');
});

test('the cause vocabulary -- missing/empty is broadcast, unknown is other', () => {
  const { _recordWsOutbound, makeStore } = loadCounters();
  const store = makeStore();
  // A full `sessions` frame with no declared cause IS the broadcast fan-out; the three named causes
  // keep their own keys; anything else collapses into one bounded `other` bucket.
  for (const [cause, expected] of [
    [undefined, 'broadcast'], [null, 'broadcast'], ['', 'broadcast'], ['broadcast', 'broadcast'],
    ['list-reply', 'list-reply'], ['restore', 'restore'], ['nonsense', 'other'], [7, 'other'],
  ]) {
    const one = makeStore();
    _recordWsOutbound(one, 'sessions', 'bulk', 10, 'browser', cause);
    assert.deepEqual(Object.keys(one.sessionsFull), [expected], `cause ${JSON.stringify(cause)} -> ${expected}`);
  }
  _recordWsOutbound(store, 'sessions', 'bulk', 10, 'browser', 'nonsense');
  _recordWsOutbound(store, 'sessions', 'bulk', 20, 'browser', 'nonsense');
  assert.deepEqual(plain(store.sessionsFull.other), { browser: { messages: 2, bytes: 30 } });
  // The byType type cap never hides a full list from this counter: on a store already at the cap,
  // `sessions` overflows into `other` in byType but is still counted under its own cause here (the
  // counter keys on the NAMED type, not on the capped key).
  const capped = makeStore();
  for (let index = 0; index < 80; index += 1) _recordWsOutbound(capped, `type-${index}`, 'stream', 1);
  assert.equal(_recordWsOutbound(capped, 'sessions', 'interactive', 64, 'peer-control', 'list-reply'), 'other');
  assert.equal(capped.byType.get('sessions'), undefined, 'the type cap swallowed the byType key');
  assert.deepEqual(plain(capped.sessionsFull['list-reply']), { 'peer-control': { messages: 1, bytes: 64 } });
  // A non-sessions type never grows the cause dimension, whatever cause it declared.
  _recordWsOutbound(capped, 'sessions-delta', 'stream', 9_084, 'peer-control', 'list-reply');
  assert.equal(Object.hasOwn(capped.sessionsFull['list-reply'], 'peer-control')
    && capped.sessionsFull['list-reply']['peer-control'].messages, 1, 'still just the one full sessions frame');
});

test('the diagnostics view zero-seeds sessionsFull over every link and cause', () => {
  const { _recordWsOutbound, _wsOutboundDiagnostics, makeStore } = loadCounters();
  const store = makeStore();
  store.startedAt = Date.now() - 1500;
  _recordWsOutbound(store, 'sessions', 'interactive', 650_000, 'peer-control', 'list-reply');
  _recordWsOutbound(store, 'sessions', 'bulk', 900, 'peer-viewer');
  const view = plain(_wsOutboundDiagnostics(store));
  assert.deepEqual(Object.keys(view.sessionsFull), ['list-reply', 'broadcast', 'restore', 'other']);
  for (const cause of Object.keys(view.sessionsFull)) {
    assert.deepEqual(Object.keys(view.sessionsFull[cause]), ['browser', 'browser-mobile', 'peer-control', 'peer-viewer'],
      `${cause} is zero-seeded over the four link buckets, so a consumer never discovers keys`);
  }
  assert.deepEqual(view.sessionsFull['list-reply'], {
    browser: { messages: 0, bytes: 0 },
    'browser-mobile': { messages: 0, bytes: 0 },
    'peer-control': { messages: 1, bytes: 650_000 },
    'peer-viewer': { messages: 0, bytes: 0 },
  });
  assert.deepEqual(view.sessionsFull.broadcast['peer-viewer'], { messages: 1, bytes: 900 });
  // The view is a COPY: mutating it can never reach the store's counters.
  view.sessionsFull['list-reply']['peer-control'].messages = 99;
  view.byLink['peer-viewer'].bytes = 99;
  assert.equal(store.sessionsFull['list-reply']['peer-control'].messages, 1);
  assert.equal(store.byLink['peer-viewer'].bytes, 900);
  // An empty store still yields the full four-cause x four-link shape (server/init/02.js's literal).
  assert.deepEqual(plain(_wsOutboundDiagnostics(makeStore()).sessionsFull), Object.fromEntries(
    ['list-reply', 'broadcast', 'restore', 'other'].map(cause => [cause, {
      browser: { messages: 0, bytes: 0 },
      'browser-mobile': { messages: 0, bytes: 0 },
      'peer-control': { messages: 0, bytes: 0 },
      'peer-viewer': { messages: 0, bytes: 0 },
    }]),
  ));
});

test('byType/byLink are unchanged by the new cause dimension', () => {
  const { _recordWsOutbound, _wsOutboundDiagnostics, makeStore } = loadCounters();
  const store = makeStore();
  // A fixed send sequence with causes... and the same sequence with causes stripped. The byType and
  // byLink views must be identical between the two -- the oracle is computed here, not copied from
  // the implementation.
  const sends = [
    ['sessions', 'interactive', 420_000, 'peer-control', 'list-reply'],
    ['sessions', 'bulk', 4_096, 'peer-control', undefined],
    ['sessions-delta', 'stream', 9_084, 'peer-control', undefined],
    ['sessions', 'bulk', 900, 'browser', 'restore'],
    ['frame', 'frame', 512, undefined, undefined],
  ];
  const flat = makeStore();
  for (const [type, trafficClass, bytes, link, cause] of sends) {
    _recordWsOutbound(store, type, trafficClass, bytes, link, cause);
    _recordWsOutbound(flat, type, trafficClass, bytes, link);
  }
  const withCauses = plain(_wsOutboundDiagnostics(store));
  const withoutCauses = plain(_wsOutboundDiagnostics(flat));
  assert.deepEqual(withCauses.byType, withoutCauses.byType);
  assert.deepEqual(withCauses.byLink, withoutCauses.byLink);
  assert.deepEqual(withCauses.byClass, withoutCauses.byClass);
  // ...and the oracle, computed here from the sequence above rather than copied from the
  // implementation: byType sorted by bytes desc, byLink over the three declared buckets.
  assert.deepEqual(withCauses.byType.map(row => [row.type, row.messages, row.bytes]), [
    ['sessions', 3, 424_996],
    ['sessions-delta', 1, 9_084],
    ['frame', 1, 512],
  ]);
  assert.deepEqual(withCauses.byLink, {
    // The restore frame (900) and the unattributed frame send (512) are both the browser bucket.
    browser: { messages: 2, bytes: 1_412 },
    'browser-mobile': { messages: 0, bytes: 0 },
    'peer-control': { messages: 3, bytes: 433_180 },
    'peer-viewer': { messages: 0, bytes: 0 },
  });
});

// --- (phone wire diet) ------------

test('a phone socket is its own link bucket, and peer links stay peer links', () => {
  const { _wsOutboundLinkKey, linkNames } = loadCounters();
  assert.deepEqual(plain(linkNames), ['browser', 'browser-mobile', 'peer-control', 'peer-viewer']);
  // The phone declares surface:'mobile' in its client-info frame, and that frame's own
  // sanitizer (the one 38-handle-client.js runs) keeps the field on ws.clientBuild.
  assert.equal(_wsOutboundLinkKey({ clientBuild: sanitizeClientInfo({ surface: 'mobile' }) }), 'browser-mobile');
  // The desktop declares surface:'desktop' -- still the plain browser bucket.
  assert.equal(_wsOutboundLinkKey({ clientBuild: sanitizeClientInfo({ surface: 'desktop' }) }), 'browser');
  // No client-info yet (a socket that has not handshaked), a null build, an empty build, an empty
  // surface string, and a non-string surface are all the default bucket -- never a new key.
  assert.equal(_wsOutboundLinkKey({}), 'browser');
  assert.equal(_wsOutboundLinkKey({ clientBuild: null }), 'browser');
  assert.equal(_wsOutboundLinkKey({ clientBuild: {} }), 'browser');
  assert.equal(_wsOutboundLinkKey({ clientBuild: { surface: '' } }), 'browser');
  assert.equal(_wsOutboundLinkKey({ clientBuild: { surface: 7 } }), 'browser');
  assert.equal(_wsOutboundLinkKey(undefined), 'browser');
  // Peer links are unchanged, whatever client build rides on them.
  assert.equal(_wsOutboundLinkKey({ peerLink: 'control', clientBuild: { surface: 'mobile' } }), 'peer-control');
  assert.equal(_wsOutboundLinkKey({ peerLink: 'viewer', clientBuild: { surface: 'mobile' } }), 'peer-viewer');
});

test('mobile bytes are counted apart from desktop bytes in byLink and sessionsFull', () => {
  const { _recordWsOutbound, makeStore } = loadCounters();
  const store = makeStore();
  // The boot-restore fan-out reaches one phone and one desktop tab: same type, same cause, two links.
  _recordWsOutbound(store, 'sessions', 'bulk', 900, 'browser-mobile', 'restore');
  _recordWsOutbound(store, 'sessions', 'bulk', 100, 'browser', 'restore');
  assert.deepEqual(plain(store.byLink), {
    'browser-mobile': { messages: 1, bytes: 900 },
    browser: { messages: 1, bytes: 100 },
  });
  assert.deepEqual(plain(store.sessionsFull.restore), {
    'browser-mobile': { messages: 1, bytes: 900 },
    browser: { messages: 1, bytes: 100 },
  });
  // A link key nobody declared still degrades to the default bucket rather than growing the object.
  _recordWsOutbound(store, 'frame', 'frame', 5, 'browser-tablet');
  assert.equal(Object.hasOwn(store.byLink, 'browser-tablet'), false);
  assert.deepEqual(plain(store.byLink.browser), { messages: 2, bytes: 105 });
});

test('the diagnostics view zero-seeds browser-mobile wherever the other links are seeded', () => {
  const { _recordWsOutbound, _wsOutboundDiagnostics, makeStore } = loadCounters();
  const store = makeStore();
  store.startedAt = Date.now() - 1500;
  _recordWsOutbound(store, 'frame', 'frame', 512, 'browser-mobile');
  const view = plain(_wsOutboundDiagnostics(store));
  assert.deepEqual(Object.keys(view.byLink), ['browser', 'browser-mobile', 'peer-control', 'peer-viewer']);
  assert.deepEqual(view.byLink, {
    browser: { messages: 0, bytes: 0 },
    'browser-mobile': { messages: 1, bytes: 512 },
    'peer-control': { messages: 0, bytes: 0 },
    'peer-viewer': { messages: 0, bytes: 0 },
  });
  for (const cause of Object.keys(view.sessionsFull)) {
    assert.deepEqual(Object.keys(view.sessionsFull[cause]), ['browser', 'browser-mobile', 'peer-control', 'peer-viewer'],
      `sessionsFull.${cause} carries the mobile bucket too`);
  }
});

test('the diagnostics endpoint reports catalogWatch, and null when the module is absent', async () => {
  const source = extractFunction('apiDiagnosticsEventLoop');
  // The composition unaliases cross-part references (`S._perfTracker` -> `_perfTracker`,
  // `wsOutbound._wsOutboundDiagnostics` -> `_wsOutboundDiagnostics`), so the sandbox provides those
  // bare names -- over the minimum the endpoint touches, not a real server.
  const run = async (catalogWatchModule) => {
    const response = { status: 0, body: '' };
    const sandbox = {
      JSON, Date,
      process: { _getActiveHandles: () => [] },
      _perfTracker: { getEventLoopStats: () => ({ blockedMs: 0 }) },
      _ctmReadPool: null, _ctmWorktreeWorker: null, _ctmFileResolverWorker: null, _ctmDbWorker: null,
      _eventLoopIncidents: { list: () => [] },
      _wsAdmissionCounters: {},
      _wsAdmissionByClass: {},
      _memdaAdmissionBySession: new Map(),
      _wsSolicitedReplyCounters: {},
      _wsOutbound: {},
      _wsOutboundDiagnostics: () => ({ byLink: {}, byType: [] }),
      _memdaHistoryReadMissCounters: {},
      // The endpoint also reports the phone socket ledger.
      phoneSocketLedger: { counts: () => ({ hidden: { relay: 1 } }), recent: () => [] },
      httpCompression: { compressionStats: () => ({ compressed: 0 }) },
      // The endpoint requires the module from the composed root; the sandbox decides whether
      // that resolves. Any other require is a bug in this test's fixture, not a fallback.
      require: (id) => {
        if (id !== './lib/remote-machine-catalog-watch') throw new Error(`unexpected require(${id})`);
        if (!catalogWatchModule) {
          const error = new Error(`Cannot find module '${id}'`);
          error.code = 'MODULE_NOT_FOUND';
          throw error;
        }
        return catalogWatchModule;
      },
    };
    const responseShim = {
      writeHead: (status) => { response.status = status; },
      end: (body) => { response.body = String(body); },
    };
    vm.runInNewContext(`${source}\nthis.apiDiagnosticsEventLoop = apiDiagnosticsEventLoop;`, sandbox);
    await sandbox.apiDiagnosticsEventLoop({}, responseShim, new URL('http://127.0.0.1/api/diagnostics/event-loop'));
    return { status: response.status, body: JSON.parse(response.body) };
  };

  // May not have landed its module yet (a tree that predates it, or one where it was removed):
  // the sandbox makes `require` throw MODULE_NOT_FOUND, and the endpoint still answers 200 with null.
  const absent = await run(null);
  assert.equal(absent.status, 200);
  assert.equal(absent.body.catalogWatch, null);
  assert.equal(absent.body.ok, true);
  assert.deepEqual(absent.body.phoneSockets, { counts: { hidden: { relay: 1 } }, recent: [] });

  // Present: the module's own counters object is passed through verbatim.
  const counters = { fetches: { sweep: 3, mesh: 1 }, skipped: { sweep: 2 }, watches: { held: 1 } };
  const present = await run({ counters: () => counters });
  assert.equal(present.status, 200);
  assert.deepEqual(present.body.catalogWatch, counters);

  // A module whose counters() throws is a null, never a failed diagnostics call.
  const throwing = await run({ counters: () => { throw new Error('boom'); } });
  assert.equal(throwing.status, 200);
  assert.equal(throwing.body.catalogWatch, null);
});

test('wiring: the two full-list call sites declare their cause, and _wsSend forwards it', () => {
  const wsSend = extractFunction('_wsSend');
  assert.match(wsSend, /opts\.cause,/);
  assert.match(wsSend, /_wsOutboundLinkKey\(ws\),[\s\S]{0,240}?opts\.cause,/,
    'the cause rides beside the link key into the counter');
  // The solicited reply names itself, and so does the boot-restore variant; an ordinary
  // broadcast sends neither (a missing/empty cause IS the broadcast default). Read from the composed
  // logical source, where a cross-part call is unaliased (`wsOutbound._wsSend` -> `_wsSend`).
  assert.match(serverSource, /_wsSend\(ws, listPayload, \{ class: 'interactive', channel: 'sessions', cause: 'list-reply' \}\);/);
  assert.match(serverSource, /_wsSend\(client, payload, \{ cause: 'restore' \}\);/);
  // The diagnostics endpoint exposes the counters next to wsOutbound, and reads them
  // defensively (a `catch` with an explicit null disposition) -- the composed `./lib/...` is the
  // runtime path rebased from the part file's `../../../tools/lib/remote-machine-catalog-watch`.
  assert.match(
    extractFunction('apiDiagnosticsEventLoop'),
    /catalogWatch: \(\(\) => \{\n\s*try \{\n\s*return require\('\.\/lib\/remote-machine-catalog-watch'\)\.counters\(\);\n\s*\} catch \{[\s\S]*?\/\* expected: [\s\S]*?\*\/\n\s*return null;\n\s*\}\n\s*\}\)\(\),/,
  );
});

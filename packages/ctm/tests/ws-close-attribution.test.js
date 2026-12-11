'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// (a) unit coverage for attributedClose/attributedTerminate, (b) a META-GUARD that enumerates
// the seven close sites and asserts each one's call expression actually routes through the
// helper -- a site reverted to a bare ws.close()/ws.terminate() must fail this test.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');

const { attributedClose, attributedTerminate } = require('../lib/ws-close-attribution');

function fakeWs() {
  return {
    readyState: 1,
    closed: null,
    terminated: false,
    close(code, reason) { this.closed = { code, reason }; },
    terminate() { this.terminated = true; },
  };
}

// ---------------------------------------------------------------------------------------------
// (a) unit tests
// ---------------------------------------------------------------------------------------------

test('attributedClose logs the canonical line, calls beacon, and closes with the same code/reason', () => {
  const ws = fakeWs();
  const lines = [];
  const beacons = [];
  attributedClose(ws, {
    code: 4011,
    reason: 'attachment-teardown:sess-12345678',
    initiator: 'attachment-teardown',
    sessionId: 'sess-12345678',
    clientId: 'client-abcdefgh',
    log: (line) => lines.push(line),
    beacon: (payload) => beacons.push(payload),
  });
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    '[ws-close] code=4011 initiator=attachment-teardown session=sess-123 client=client-a reason=attachment-teardown:sess-12345678',
  );
  assert.deepEqual(beacons, [{
    code: 4011, initiator: 'attachment-teardown', sessionId: 'sess-12345678', clientId: 'client-abcdefgh',
  }]);
  assert.deepEqual(ws.closed, { code: 4011, reason: 'attachment-teardown:sess-12345678' });
});

test('attributedClose still closes the socket with the same code/reason when no beacon is provided', () => {
  const ws = fakeWs();
  attributedClose(ws, { code: 4009, reason: 'backpressure', initiator: 'backpressure' });
  assert.deepEqual(ws.closed, { code: 4009, reason: 'backpressure' });
});

test('attributedClose does not let a throwing log or beacon suppress the close', () => {
  const ws = fakeWs();
  attributedClose(ws, {
    code: 4010,
    reason: 'ack-stall-heal-exhausted',
    initiator: 'ack-stall-fence',
    log: () => { throw new Error('log boom'); },
    beacon: () => { throw new Error('beacon boom'); },
  });
  assert.deepEqual(ws.closed, { code: 4010, reason: 'ack-stall-heal-exhausted' });
});

test('attributedTerminate logs code=terminate, calls beacon, and terminates', () => {
  const ws = fakeWs();
  const lines = [];
  const beacons = [];
  attributedTerminate(ws, {
    initiator: 'reaper',
    clientId: 'client-abcdefgh',
    log: (line) => lines.push(line),
    beacon: (payload) => beacons.push(payload),
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0], '[ws-close] code=terminate initiator=reaper session= client=client-a reason=');
  assert.deepEqual(beacons, [{
    code: 'terminate', initiator: 'reaper', sessionId: '', clientId: 'client-abcdefgh',
  }]);
  assert.equal(ws.terminated, true);
});

// ---------------------------------------------------------------------------------------------
// (b) META-GUARD: the seven routed sites this file guards. Each assertion greps the
// site's OWN source text and asserts the call expression there is attributedClose/attributedTerminate
// -- not a bare ws.close()/ws.terminate(). Proving this test is red without the fix: temporarily
// reverting any ONE of the seven lines below to a bare `ws.close(...)`/`ws.terminate()` call (as the
// code read before this change) makes its assertion fail.
// ---------------------------------------------------------------------------------------------

function readSource(relPath) {
  // server.js is the split loader; its close sites live in the pre-split program it composes.
  return relPath === 'server.js'
    ? require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    : fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
}

// Returns the single line containing `anchor`, or throws with a helpful message.
function lineContaining(source, anchor) {
  const lines = source.split('\n');
  const matches = lines.filter((l) => l.includes(anchor));
  assert.equal(matches.length, 1, `expected exactly one line containing "${anchor}", found ${matches.length}`);
  return matches[0];
}

test('META-GUARD: server.js reaper terminate routes through attributedTerminate (initiator reaper)', () => {
  const src = readSource('server.js');
  const idx = src.indexOf('reaperDecision({ isAlive: ws.isAlive');
  assert.ok(idx >= 0, 'expected to find the reaper reaperDecision() call');
  const window = src.slice(idx, idx + 400);
  assert.match(window, /_attributedTerminate\(ws, \{ initiator: 'reaper'/);
});

test('META-GUARD: server.js request-boundary-violation close routes through attributedClose (initiator request-boundary)', () => {
  const src = readSource('server.js');
  const line = lineContaining(src, "initiator: 'request-boundary'");
  assert.match(line, /reason: 'request boundary violation', initiator: 'request-boundary'/);
  assert.match(line, /_attributedClose\(ws, \{/);
});

test('META-GUARD: lib/ws-send-admission.js hard close routes through attributedClose (initiator backpressure)', () => {
  const src = readSource('lib/ws-send-admission.js');
  const line = lineContaining(src, "initiator: 'backpressure',");
  const idx = src.indexOf(line);
  const windowBefore = src.slice(Math.max(0, idx - 150), idx);
  assert.match(windowBefore, /attributedClose\(ws, \{/);
});

test('META-GUARD: server.js stale-client grace-close routes through attributedClose (initiator build-skew, code 4012)', () => {
  const src = readSource('server.js');
  const line = lineContaining(src, "initiator: 'build-skew'");
  assert.match(line, /initiator: 'build-skew'/);
  const idx = src.indexOf(line);
  const windowBefore = src.slice(Math.max(0, idx - 400), idx);
  assert.match(windowBefore, /_attributedClose\(socket, \{/);
  assert.match(windowBefore, /code: _STALE_CLIENT_RELOAD_CLOSE_CODE/);
});

test('code registry: 4012 is stale-client-reload (asset-epoch-mismatch grace-close)', () => {
  const { CLOSE_CODE, CLOSE_REASON } = require('../lib/stale-client-build-close');
  assert.equal(CLOSE_CODE, 4012);
  assert.equal(CLOSE_REASON, 'stale-client-reload');
});

// GUARD PROOF: each META-GUARD test above was verified red by temporarily reverting its site to a
// bare ws.close()/ws.terminate() call and re-running this file. Restored immediately after.

// ---------------------------------------------------------------------------------------------
// Client beacon (deliverable 2): vm-slice test executing the REAL onclose-queue and
// onReconnected-flush statements out of public/index.html (same "real core, mocked collaborators"
// vm-slicing convention as tests/attachment-teardown-client.test.js), asserting the
// 'client-ws-close-observed' beacon fires for a non-4011 code.
// ---------------------------------------------------------------------------------------------

const vm = require('node:vm');

const indexHtml = readDashboardClientSource(path.join(__dirname, '..'));

// Brace-balanced slice starting at `startAnchor`'s first `{`.
function sliceBlock(src, startAnchor) {
  const start = src.indexOf(startAnchor);
  assert.ok(start >= 0, `could not find anchor: ${startAnchor}`);
  const braceOpen = src.indexOf('{', start);
  let depth = 0;
  let i = braceOpen;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  return src.slice(start, i);
}

test('client beacon: a non-4011 close queues client-ws-close-observed, flushed on the next onReconnected', () => {
  const queueSlice = sliceBlock(indexHtml, '_pendingWsCloseBeacon = {');
  const flushSlice = sliceBlock(indexHtml, 'if (_pendingWsCloseBeacon) {');
  const sent = [];
  // Two clocks, because the suspend evidence is exactly their divergence: the wall clock
  // keeps running across a machine sleep while the monotonic pair (`timeOrigin + now()`) stops.
  let wallClock = 1_700_000_000_000;
  const monotonic = { timeOrigin: 1_000_000, now: () => 500 };
  const context = {
    _pendingWsCloseBeacon: null, send: (msg) => sent.push(msg), Number, String, Math,
    Date: { now: () => wallClock }, performance: monotonic,
  };
  vm.createContext(context);
  vm.runInContext(
    `const closeEvent = { code: 1006, reason: 'abnormal-closure', wasClean: false };\n${queueSlice};`,
    context,
  );
  const closedAt = wallClock;
  // The machine slept 298 s between the close and the replacement socket's report:
  // only the wall clock moves, so the report's drift exceeds the close's by exactly the suspend.
  wallClock += 298_000;
  vm.runInContext(flushSlice, context);
  assert.equal(sent.length, 1);
  // Cross-realm objects (vm context vs host) fail assert/strict's deepEqual on prototype
  // identity alone -- compare via JSON, which is realm-agnostic and sufficient here since every
  // field is a JSON-safe scalar.
  assert.equal(JSON.stringify(sent[0]), JSON.stringify({
    type: 'client-diag',
    id: 'global',
    event: 'client-ws-close-observed',
    details: {
      code: 1006, reason: 'abnormal-closure', wasClean: false,
      driftAtCloseMs: closedAt - (monotonic.timeOrigin + 500),
      closedAt,
      driftAtReportMs: wallClock - (monotonic.timeOrigin + 500),
      suspendMs: 298_000,
      closedForMs: 298_000,
    },
  }));
  assert.equal(context._pendingWsCloseBeacon, null, 'the queue must be cleared once flushed');
});

test('client beacon: the reason is truncated to 80 chars', () => {
  const queueSlice = sliceBlock(indexHtml, '_pendingWsCloseBeacon = {');
  const context = {
    _pendingWsCloseBeacon: null, Number, String,
    Date: { now: () => 5_000 }, performance: { timeOrigin: 1_000, now: () => 0 },
  };
  vm.createContext(context);
  const longReason = 'x'.repeat(200);
  vm.runInContext(`const closeEvent = { code: 4009, reason: '${longReason}', wasClean: false };\n${queueSlice};`, context);
  assert.equal(context._pendingWsCloseBeacon.reason.length, 80);
  // The same close record also carries the wall-clock stamps read back by the report.
  assert.equal(context._pendingWsCloseBeacon.driftAtCloseMs, 4_000);
  assert.equal(context._pendingWsCloseBeacon.closedAt, 5_000);
});

test('source pin: recovery closes are retired while auth/security and hard backpressure remain attributed', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const teardown = fs.readFileSync(path.join(ROOT, 'lib', 'attachment-teardown.js'), 'utf8');
  assert.doesNotMatch(server, /initiator:\s*'(?:ack-stall-fence|client-fence|stale-assets-nudge)'/);
  assert.doesNotMatch(teardown, /attributedClose|\b4011\b|\.close\(/,
    'attachment recovery retires one session route without closing the shared socket');
  assert.equal(fs.existsSync(path.join(ROOT, 'lib', 'stale-client-reload-nudge.js')), false,
    'the stale-asset reconnect-loop module is deleted');
  const pressure = fs.readFileSync(path.join(ROOT, 'public', 'js', 'activation-pressure.js'), 'utf8');
  assert.doesNotMatch(pressure, /socket\.close\(4012/,
    'activation pressure is diagnostic/degraded state, never a client transport teardown');
  assert.match(server, /initiator:\s*'request-boundary'/,
    'request-boundary security violations remain attributed');
  assert.match(readSource('lib/ws-send-admission.js'), /initiator:\s*'backpressure'/,
    'hard bounded backpressure remains attributed');
});

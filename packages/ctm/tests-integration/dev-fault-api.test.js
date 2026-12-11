'use strict';

// End-to-end route-level proof that /api/dev/fault/terminal cannot be reached on a
// primary-tagged instance -- not just a unit test of the underlying module (see
// tests/dev-fault-injection.test.js). Drives lib/api/dev-fault.js through the real
// lib/api-router.js dispatch primitive, exactly the path server.js's HTTP handler uses.

const assert = require('node:assert/strict');
const test = require('node:test');
// server.js is a split loader; the source pins below read the PRE-SPLIT program.
const { readLogicalSource } = require('../tests/helpers/source-slice');

const { dispatchApi } = require('../lib/api-router');
const devFaultApi = require('../lib/api/dev-fault');
const devFaultInjection = require('../lib/dev-fault-injection');

let _instanceTag = 'primary';
// readJsonRequestBody ignores `req` and reads this module-scope var instead -- each test sets
// it to control exactly what body the handler sees.
let _nextBody = {};
devFaultApi.configure({
  getInstanceTag: () => _instanceTag,
  readJsonRequestBody: async () => _nextBody,
  sendJsonResponse: (res, status, payload) => {
    res.statusCode = status;
    res.jsonBody = payload;
  },
  recordDiagnostic: () => {},
});
devFaultApi.register();

function fakeRes() {
  return { statusCode: 0, jsonBody: null };
}

test.beforeEach(() => {
  devFaultInjection._resetForTests();
  _instanceTag = 'primary';
  _nextBody = {};
});

test('POST /api/dev/fault/terminal is REFUSED (403) when the instance tag is "primary"', async () => {
  _nextBody = { sessionId: 'abc123', mode: 'drop-claim-ack' };
  const res = fakeRes();
  const url = new URL('http://localhost/api/dev/fault/terminal');
  const handled = await dispatchApi({ method: 'POST' }, res, url);
  assert.equal(handled, true, 'the route must exist and be dispatched, not 404');
  assert.equal(res.statusCode, 403);
  assert.equal(res.jsonBody.ok, false);
  assert.equal(res.jsonBody.error, 'primary_refused');
  assert.equal(devFaultInjection.shouldDropClaimAck('abc123'), false, 'a refused arm must never take effect');
});

test('POST /api/dev/fault/terminal is REFUSED (403) when the instance tag is empty/unset', async () => {
  _instanceTag = '';
  _nextBody = { sessionId: 'abc123', mode: 'drop-claim-ack' };
  const res = fakeRes();
  const url = new URL('http://localhost/api/dev/fault/terminal');
  await dispatchApi({ method: 'POST' }, res, url);
  assert.equal(res.statusCode, 403);
});

test('DELETE /api/dev/fault/terminal is REFUSED (403) on primary', async () => {
  const res = fakeRes();
  const url = new URL('http://localhost/api/dev/fault/terminal?sessionId=abc123');
  const handled = await dispatchApi({ method: 'DELETE' }, res, url);
  assert.equal(handled, true);
  assert.equal(res.statusCode, 403);
});

test('POST /api/dev/fault/terminal SUCCEEDS (200) on a dev instance tag', async () => {
  _instanceTag = 'dev-4456';
  _nextBody = { sessionId: 'abc123', mode: 'withhold-input-ready', ttlMs: 5000 };
  const res = fakeRes();
  const url = new URL('http://localhost/api/dev/fault/terminal');
  await dispatchApi({ method: 'POST' }, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.jsonBody.ok, true);
  assert.equal(devFaultApi.shouldWithholdInputReady('abc123'), true);
});

test('DELETE /api/dev/fault/terminal clears an armed fault on a dev instance', async () => {
  _instanceTag = 'dev-4456';
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'drop-claim-ack' });
  const res = fakeRes();
  const url = new URL('http://localhost/api/dev/fault/terminal?sessionId=abc123');
  await dispatchApi({ method: 'DELETE' }, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.jsonBody.cleared, true);
  assert.equal(devFaultApi.shouldDropClaimAck('abc123'), false);
});

// Source pin: server.js must wire devFaultApi.configure's getInstanceTag to the real,
// module-level INSTANCE_TAG constant (server.js's canonical dev-vs-primary signal, now
// `resolveInstanceTag({ configDir: CONFIG_DIR, port: PORT })` -- see lib/instance-tag.js,
// which fixed the old unconditional `|| 'primary'` fallback) -- not a hardcoded literal, not
// a copy that could silently drift from the value every other primary-safety gate in
// server.js reads.
test('source pin: server.js wires devFaultApi.configure to the live INSTANCE_TAG, not a stub', () => {
  const src = readLogicalSource('packages/ctm/server.js');
  assert.match(src, /devFaultApi\.configure\(\{\s*getInstanceTag:\s*\(\)\s*=>\s*INSTANCE_TAG/);
  assert.match(src, /const INSTANCE_TAG = resolveInstanceTag\(\{ configDir: CONFIG_DIR, port: PORT \}\);/);
});

// Source pin: the two real send choke points must consult the injector -- this is what makes
// the fault genuine (a real message withheld on the wire) rather than a client-side flag flip.
test('source pin: _sendTerminalGeometryClaimAckV2 consults devFaultApi.shouldDropClaimAck before sending', () => {
  const src = readLogicalSource('packages/ctm/server.js');
  const start = src.indexOf('function _sendTerminalGeometryClaimAckV2');
  assert.ok(start >= 0);
  const end = src.indexOf('\nfunction ', start + 40);
  const body = src.slice(start, end);
  assert.match(body, /devFaultApi\.shouldDropClaimAck\(sessionId\)/);
});

// _sendTerminalActivationMessage was tried first as the withhold-input-ready choke point and
// empirically failed to sustain a wedge (see lib/dev-fault-injection.js's VALID_MODES comment
// and the live-verification report): the rework made raw input establishment
// independent of the activation envelope specifically, so several OTHER per-session sends
// (snapshot pushes, live-frame admission/fanout) could still complete and unlock input even
// with every terminal-activation-* message withheld. _wsSend is the true single choke point
// every one of those sends (98+ call sites) funnels through, so that is where the fault lives.
test('source pin: _wsSend consults devFaultApi.shouldWithholdInputReady before sending anything for a targeted session', () => {
  const src = readLogicalSource('packages/ctm/server.js');
  const start = src.indexOf('function _wsSend(ws, payload, options)');
  assert.ok(start >= 0);
  const end = src.indexOf('\nfunction ', start + 40);
  const body = src.slice(start, end);
  assert.match(body, /devFaultApi\.shouldWithholdInputReady\(sessionId\)/);
});

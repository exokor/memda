'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/peer-transport/parts/01-note-socket.js ../lib/member-dial-candidates.js ../lib/peer-traffic-accounting.js ../lib/peer-transport/
//
// The FALLBACK dial of `peerFetch` counts its bytes.
//
// The pinned LAN branch has always been counted; the branch that actually crosses the relay
// (`const fetchFn = fetchImpl || globalThis.fetch`) was not. These tests inject a
// fetch implementation, so no socket, DNS lookup or certificate is involved, and install a PRIVATE
// ledger through `_setPeerTrafficLedgerForTests`, so nothing writes the real data dir and no timer is
// armed. Every host, peer id, purpose and path below is SYNTHETIC.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const accounting = require('../lib/peer-traffic-accounting');
const peerTransport = require('../lib/peer-transport');
const noteSocket = require('../lib/peer-transport/parts/01-note-socket');
const { relayHostnamesOf } = require('../lib/member-dial-candidates');
const { createRelayBudget, _setRelayBudgetForTests } = require('../lib/relay-budget');

const MiB = 1024 * 1024;
const RELAY_HOST = 'relay.example.test';
const RELAY_URL = `https://${RELAY_HOST}/api/pool/replica/v1/pages`;
const DIRECT_HOST = 'box-d.other.test';
const DIRECT_URL = `https://${DIRECT_HOST}/api/sync/manifest`;
const SYNTHETIC_ROW = Object.freeze({ instanceId: 'ctm-peer-a', peer: { relayOrigins: [`https://${RELAY_HOST}`] } });

/** A private ledger with no file and no timer; the module-level `noteBytes` uses it. */
function privateLedger() {
  const ledger = accounting.createPeerTrafficLedger({ filePath: null, setIntervalFn: () => null, clearIntervalFn: () => {} });
  accounting._setPeerTrafficLedgerForTests(ledger);
  return ledger;
}

function rowsOf(ledger) {
  return ledger.rollup({ by: ['peerId', 'stream', 'direction', 'via'] })
    .map((row) => ({ peerId: row.peerId, stream: row.stream, direction: row.direction, via: row.via, bytes: row.bytes }));
}

/** A fetch implementation answering `body` with 200; the request body is drained and measured. */
function fetchReturning(body, observed = {}) {
  return async (url, init) => {
    observed.url = url;
    observed.init = init;
    observed.sentBytes = init && init.body ? Buffer.byteLength(_flatten(init.body)) : 0;
    return new Response(body, { status: 201, statusText: 'Created', headers: { 'content-type': 'application/octet-stream', 'x-fixture': 'yes' } });
  };
}

function _flatten(body) {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return '';
}

beforeEach(() => {
  // The SENDER guard is switched OFF here: these tests measure the counting path only. A
  // `box-replica` dial would otherwise be refused (`relay_policy_never`) before `fetchImpl` ran. The
  // guard's own behaviour is covered by tests/relay-budget-enforcement.test.js.
  _setRelayBudgetForTests(createRelayBudget({ log: () => {}, enabled: () => false }));
});

afterEach(() => {
  _setRelayBudgetForTests(null);
  accounting._resetPeerTrafficLedgerForTests();
});

describe('classifyVia — how a dial travelled', () => {
  test('lan for the same private-LAN test the pinned branch makes', () => {
    // The LAN test is the transport's own `isLanHost` seam (no address literal in this suite).
    assert.equal(noteSocket.classifyVia('https://box-c.example.test/x', { isLanHost: () => true }), 'lan');
  });

  test('relay for a relay host, matched exactly or under the row base domain', () => {
    assert.equal(noteSocket.classifyVia(RELAY_URL, { relayHosts: [RELAY_HOST] }), 'relay');
    // The member-dial-candidates source: origin hosts plus the base domain derived from them.
    assert.deepEqual(relayHostnamesOf(SYNTHETIC_ROW), [RELAY_HOST, 'example.test']);
    assert.equal(noteSocket.classifyVia('https://a.example.test/x', { relayHosts: relayHostnamesOf(SYNTHETIC_ROW) }), 'relay');
    assert.equal(noteSocket.classifyVia('https://example.test.evil.test/x', { relayHosts: relayHostnamesOf(SYNTHETIC_ROW) }), 'direct',
      'a suffix match must be on a label boundary');
  });

  test('direct for anything else, including a url that names no host', () => {
    assert.equal(noteSocket.classifyVia(DIRECT_URL, { relayHosts: [RELAY_HOST] }), 'direct');
    assert.equal(noteSocket.classifyVia('not a url', {}), 'direct');
    assert.equal(noteSocket.classifyVia('', {}), 'direct');
  });
});

describe('a relay fallback dial counts both directions with its via', () => {
  test('a 1 MiB request body and a 3 MiB response body are noted in/out under the purpose', async () => {
    const ledger = privateLedger();
    const responseBody = Buffer.alloc(3 * MiB, 7);
    const requestBody = Buffer.alloc(1 * MiB, 3);
    const observed = {};

    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'box-replica', body: requestBody },
      { row: SYNTHETIC_ROW, fetchImpl: fetchReturning(responseBody, observed) });

    // The bytes the fetch implementation received are exactly the caller's.
    assert.equal(observed.sentBytes, requestBody.length);
    // The Response handed back is byte-identical: status, statusText, headers and body.
    assert.equal(response.status, 201);
    assert.equal(response.statusText, 'Created');
    assert.equal(response.headers.get('x-fixture'), 'yes');
    const seen = Buffer.from(await response.arrayBuffer());
    assert.equal(seen.length, 3 * MiB);
    assert.ok(seen.equals(responseBody), 'the response body is byte-identical');

    assert.deepEqual(rowsOf(ledger).sort((a, b) => a.direction.localeCompare(b.direction)), [
      { peerId: 'ctm-peer-a', stream: 'box-replica', direction: 'in', via: 'relay', bytes: 3 * MiB },
      { peerId: 'ctm-peer-a', stream: 'box-replica', direction: 'out', via: 'relay', bytes: 1 * MiB },
    ]);
  });

  test('a non-relay host is counted via:direct, with the same byte counts', async () => {
    const ledger = privateLedger();
    const responseBody = Buffer.alloc(2 * MiB, 1);

    const response = await peerTransport.peerFetch(DIRECT_URL, { method: 'POST', purpose: 'sync-manifest', body: Buffer.alloc(MiB, 0) },
      { row: SYNTHETIC_ROW, fetchImpl: fetchReturning(responseBody) });
    await response.arrayBuffer();

    assert.deepEqual(rowsOf(ledger).sort((a, b) => a.direction.localeCompare(b.direction)), [
      { peerId: 'ctm-peer-a', stream: 'sync-manifest', direction: 'in', via: 'direct', bytes: 2 * MiB },
      { peerId: 'ctm-peer-a', stream: 'sync-manifest', direction: 'out', via: 'direct', bytes: MiB },
    ]);
  });

  test('a dial with no request body records the response direction only', async () => {
    const ledger = privateLedger();
    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'GET', purpose: 'box-replica' },
      { row: SYNTHETIC_ROW, fetchImpl: fetchReturning(Buffer.alloc(10, 0)) });
    await response.arrayBuffer();

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'ctm-peer-a', stream: 'box-replica', direction: 'in', via: 'relay', bytes: 10 },
    ]);
  });

  test('a streamed request body is counted through a pass-through, still delivered unchanged', async () => {
    const ledger = privateLedger();
    const chunk = Buffer.alloc(64 * 1024, 9);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(chunk));
        controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });
    const observed = {};
    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'box-replica', body: stream, duplex: 'half' },
      { row: SYNTHETIC_ROW, fetchImpl: async (url, init) => { observed.read = await _drain(init.body); return new Response('ok', { status: 200 }); } });
    await response.text();

    assert.equal(observed.read, 2 * chunk.length, 'the pass-through delivered every request byte');
    assert.deepEqual(rowsOf(ledger).sort((a, b) => a.direction.localeCompare(b.direction)), [
      { peerId: 'ctm-peer-a', stream: 'box-replica', direction: 'in', via: 'relay', bytes: 2 },
      { peerId: 'ctm-peer-a', stream: 'box-replica', direction: 'out', via: 'relay', bytes: 2 * chunk.length },
    ]);
  });

  test('a response body that errors mid-stream still records the bytes delivered before the fault', async () => {
    const ledger = privateLedger();
    let pulled = 0;
    const failing = new ReadableStream({
      pull(controller) {
        pulled += 1;
        if (pulled === 1) {
          controller.enqueue(new Uint8Array(Buffer.alloc(1024, 5)));
          return;
        }
        controller.error(new Error('synthetic_fault'));
      },
    });
    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'GET', purpose: 'box-replica' },
      { row: SYNTHETIC_ROW, fetchImpl: async () => new Response(failing, { status: 200 }) });
    await assert.rejects(() => response.arrayBuffer());

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'ctm-peer-a', stream: 'box-replica', direction: 'in', via: 'relay', bytes: 1024 },
    ]);
  });

  test('a fetch implementation that rejects still records the request bytes it was handed', async () => {
    const ledger = privateLedger();
    await assert.rejects(
      () => peerTransport.peerFetch(RELAY_URL, { method: 'POST', purpose: 'box-replica', body: Buffer.alloc(2048, 2) },
        { row: SYNTHETIC_ROW, fetchImpl: async () => { throw new Error('synthetic_refusal'); } }),
      /synthetic_refusal/,
    );

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'ctm-peer-a', stream: 'box-replica', direction: 'out', via: 'relay', bytes: 2048 },
    ]);
  });

  test('a row-less dial records under the anonymous peer id, and an unnamed purpose as unspecified', async () => {
    const ledger = privateLedger();
    const response = await peerTransport.peerFetch(RELAY_URL, { method: 'GET' }, { fetchImpl: fetchReturning('abc') });
    await response.text();

    assert.deepEqual(rowsOf(ledger), [
      { peerId: '-', stream: 'unspecified', direction: 'in', via: 'direct', bytes: 3 },
    ]);
  });
});

async function _drain(stream) {
  const reader = stream.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return total;
    total += value.byteLength;
  }
}

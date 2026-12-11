'use strict';

// @test-inputs: ../lib/reach-ingress.js

// The per-uplink
// CONNECTION IDENTITY `lib/reach-ingress.js serveLink` mints.
//
// The whole binding rests on one box-local fact: `serveLink` runs ONCE per authenticated
// uplink connection, stamps a fresh `linkInstanceId` into the frozen ingress mark of every CONNECT
// stream that connection carries, and calls `onClosed(linkInstanceId)` exactly once when its `close()`
// runs — so a token bound to this id dies with the connection (a reconnect re-mints). Nothing here
// travels on the wire: the id is minted on the dialing machine and read back off `req.socket`.
//
// Tier: UNIT. No port is bound (the app server is `emit('connection', …)`-fed through an in-memory
// duplex pair, exactly as tests/reach-plain-app-server.test.js does), no child process, no clock wait.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const http2 = require('node:http2');
const { Duplex } = require('node:stream');
const { once } = require('node:events');

const { serveLink, reachIngressOf, onLinkClose, POOL_LINK_ID } = require('../lib/reach-ingress');
const { REACH_ORIGIN, REACH_AUTHORITY } = require('../lib/reach-links');

/** An in-memory duplex pair — the transport a WebSocket-wrapped duplex stands in for (pitfall A is
 *  about WHEN that wrapper is created, which is not what this file measures). */
function createDuplexPair() {
  const half = () => new Duplex({
    read() {
      const release = this._releaseWriter;
      this._releaseWriter = null;
      if (release) release();
      if (this.other && !this.other.destroyed && typeof this.other.resume === 'function') this.other.resume();
    },
    write(chunk, encoding, callback) {
      const other = this.other;
      if (!other || other.destroyed) return callback();
      if (other.push(chunk)) return callback();
      other._releaseWriter = callback;
      return undefined;
    },
    final(callback) {
      const other = this.other;
      if (other && !other.destroyed) other.push(null);
      callback();
    },
    destroy(error, callback) {
      const other = this.other;
      if (other && !other.destroyed) other.destroy();
      callback(error);
    },
  });
  const client = half();
  const server = half();
  client.other = server;
  server.other = client;
  return [client, server];
}

/**
 * Serve ONE reach link over an in-memory pair and return the handle plus a way to open a CONNECT
 * stream (one inbound connection) through it — the same dance lib/reach-links.js `attach()` performs.
 */
async function serveOneLink({ linkId = POOL_LINK_ID, grantId = POOL_LINK_ID, onClosed } = {}) {
  const seen = [];
  const appServer = http.createServer((req, res) => {
    seen.push(reachIngressOf(req));
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const [clientHalf, serverHalf] = createDuplexPair();
  const link = serveLink({ duplex: serverHalf, httpServer: appServer, linkId, grantId, onClosed });
  const session = http2.connect(REACH_ORIGIN, { createConnection: () => clientHalf });
  session.on('error', () => { /* expected: teardown is observed on the stream */ });
  let streamSeq = 0;
  const openStream = async () => {
    streamSeq += 1;
    const stream = session.request({ ':method': 'CONNECT', ':authority': REACH_AUTHORITY });
    stream.on('error', () => { /* expected: a torn-down tunnel aborts the CONNECT stream */ });
    await once(stream, 'response');
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    const ended = once(stream, 'end');
    stream.write(`GET /api/health?n=${streamSeq} HTTP/1.1\r\nHost: reach.invalid\r\nConnection: close\r\n\r\n`);
    await ended;
    return Buffer.concat(chunks).toString('utf8');
  };
  return {
    link,
    seen,
    openStream,
    close: () => {
      try { link.close(); } catch { /* expected: the session may already be gone */ }
      try { session.destroy(); } catch { /* expected: the session may already be gone */ }
      try { appServer.close(); } catch { /* expected: the app server never listened */ }
    },
  };
}

test('every CONNECT stream of ONE link carries the same, freshly-minted linkInstanceId', async (t) => {
  const rig = await serveOneLink();
  t.after(() => rig.close());

  assert.match(rig.link.linkInstanceId, /^[0-9a-f]{32}$/, 'the handle exposes a 16-byte hex id');

  const a = await rig.openStream();
  const b = await rig.openStream();
  assert.match(a, /200 OK/, 'the tunnelled request is answered by the app server');
  assert.match(b, /200 OK/);

  assert.equal(rig.seen.length, 2, 'two inbound connections reached the app server');
  assert.equal(rig.seen[0].linkInstanceId, rig.link.linkInstanceId, 'the mark carries the minted id');
  assert.equal(rig.seen[1].linkInstanceId, rig.link.linkInstanceId, 'and the SAME id for the same link');
  assert.equal(rig.seen[0].linkId, POOL_LINK_ID, 'the mark keeps its existing linkId');
  assert.equal(rig.seen[0].grantId, POOL_LINK_ID, 'and its existing grantId');
});

test('a NEW link (a reconnect) mints a DIFFERENT linkInstanceId', async (t) => {
  const first = await serveOneLink();
  const second = await serveOneLink();
  t.after(() => { first.close(); second.close(); });

  assert.notEqual(first.link.linkInstanceId, second.link.linkInstanceId,
    'a reconnect is a new serveLink, so a token bound to the old id cannot ride the new connection');

  await first.openStream();
  await second.openStream();
  assert.equal(first.seen[0].linkInstanceId, first.link.linkInstanceId);
  assert.equal(second.seen[0].linkInstanceId, second.link.linkInstanceId);
});

test('close() calls onClosed exactly once with this link’s id (a repeat close is inert)', async (t) => {
  const closed = [];
  const rig = await serveOneLink({ onClosed: (id) => closed.push(id) });
  t.after(() => rig.close());

  await rig.openStream();
  assert.deepEqual(closed, [], 'nothing fires while the link is live');

  rig.link.close(1000, 'ws_closed');
  assert.deepEqual(closed, [rig.link.linkInstanceId], 'close() reported this connection once');
  rig.link.close(1000, 'ws_closed');
  rig.link.close(1001, 'again');
  assert.deepEqual(closed, [rig.link.linkInstanceId], 'further closes never re-fire the notification');
});

test('with no onClosed seam, the process-level onLinkClose bus hears the teardown', async (t) => {
  const seen = [];
  const unsubscribe = onLinkClose((id) => seen.push(id));
  t.after(() => unsubscribe());

  const rig = await serveOneLink();
  rig.link.close(1000, 'ws_closed');
  assert.deepEqual(seen, [rig.link.linkInstanceId], 'the bus delivered the closed connection id');

  // The unsubscribe really detaches: a second link's teardown is then silent.
  unsubscribe();
  const other = await serveOneLink();
  other.link.close(1000, 'ws_closed');
  assert.deepEqual(seen, [rig.link.linkInstanceId], 'no delivery after unsubscribe');
});

'use strict';

// The three dial choke points
// (machine-registry `_getJsonBox`, machine-pool `_fetchJson`, hosted-sync-worker `_jsonFetch`) really
// dial the loopback form of a `http://<name>.localhost:<port>` row, against a REAL loopback server
// The pure rewrite table lives in tests/loopback-dial.test.js.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const machineRegistry = require('../lib/machine-registry');
const machinePoolApi = require('../lib/api/machine-pool');
const hostedSyncWorker = require('../lib/hosted-sync-worker');


// The three choke points, against a REAL loopback server. The assertion that matters is the
// Host the server received: it is `127.0.0.1:<port>` only because the choke point rewrote the row
// URL, and it does not depend on whether THIS host happens to resolve `*.localhost`.
const ROW_NAME = 'box';
const MANIFEST = { instanceId: 'box-loopback-1', instance_id: 'box-loopback-1', host: { displayName: 'Loopback box' }, manifest: { instanceId: 'box-loopback-1' } };

let server = null;
let port = 0;
const requests = [];

test.before(async () => {
  server = http.createServer((req, res) => {
    requests.push({ url: req.url, host: req.headers.host });
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const body = pathname === '/api/sync/manifest'
      ? MANIFEST
      : { ok: true, entries: [], delivered: 0 };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

test.after(async () => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('machine-registry registerMachine dials the row\'s loopback form', async () => {
  requests.length = 0;
  const rowUrl = `http://${ROW_NAME}.localhost:${port}`;
  const result = await machineRegistry.registerMachine({ url: rowUrl });
  assert.equal(result.ok, true, `registerMachine should reach the forward through 127.0.0.1: ${JSON.stringify(result)}`);
  assert.equal(result.machine, null, 'no db injected: the row is not persisted, only probed');
  const manifestHit = requests.find((entry) => entry.url.startsWith('/api/sync/manifest'));
  assert.ok(manifestHit, 'the manifest probe reached the server');
  assert.equal(manifestHit.host, `127.0.0.1:${port}`, 'the dial went to loopback, not the unresolvable row name');
});

test('hosted-sync-worker pollSyncPeerOnce dials the peer row\'s loopback form', async () => {
  requests.length = 0;
  const result = await hostedSyncWorker.pollSyncPeerOnce({
    peer: { url: `http://${ROW_NAME}.localhost:${port}` },
    db: {},
    env: { CTM_INSTANCE_ID: 'local-loopback-test', CTM_SYNC_PEER_TOKEN: 'test-peer-token' },
  });
  assert.equal(result.ok, true, `pollSyncPeerOnce should reach the peer through 127.0.0.1: ${JSON.stringify(result)}`);
  assert.equal(result.fetched, 0);
  assert.ok(requests.length > 0, 'the sync feed reached the server');
  for (const entry of requests) {
    assert.equal(entry.host, `127.0.0.1:${port}`, `every sync dial is loopback (${entry.url})`);
  }
});

test('machine-pool adopt-legacy dials the candidate row\'s loopback form', async () => {
  requests.length = 0;
  const adopted = [];
  const rows = [{
    instanceId: 'box-remote-1',
    displayName: 'Remote box',
    url: `http://${ROW_NAME}.localhost:${port}`,
    enabled: 1,
    health: 'reachable',
    lastSeenAt: 1_700_000_000_000,
  }];
  const pool = {
    hasPool: () => false,
    poolId: () => 'pool-loopback-test',
    ensurePool: async () => {},
    bumpRoster: async () => 1,
    token: () => 'ctmpool1_test',
    rosterVersion: () => 1,
    isMember: () => false,
    members: () => [],
    addMember: async (id) => { adopted.push(id); },
  };
  machinePoolApi.configure({
    db: { listMachineRows: () => rows },
    pool,
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); },
  });
  const captured = {};
  // A non-owner, non-peer principal: the handler's own owner gate passes (it only refuses PEERS),
  // and the automatic-main-machine step reads `not_owner` rather than writing anything.
  const req = { ctmAuth: { authenticated: true, source: 'sync' } };
  const res = {
    writeHead(status) { captured.status = status; },
    end(body) { captured.body = JSON.parse(body); },
  };
  await machinePoolApi.handleAdoptLegacy(req, res);
  assert.equal(captured.status, 200);
  assert.deepEqual(captured.body.results, [{ id: 'box-remote-1', adopted: true }], 'the row was adopted through the forward');
  assert.deepEqual(adopted, ['box-remote-1']);
  const invite = requests.find((entry) => entry.url.startsWith('/api/pool/adopt-invite'));
  assert.ok(invite, 'the adoption dial reached the server');
  assert.equal(invite.host, `127.0.0.1:${port}`, 'the dial went to loopback, not the unresolvable row name');
});

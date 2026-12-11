'use strict';

// (peer go-live visibility) coverage, server.js layer only — this file
// does NOT touch lib/golive-plan.js or lib/golive-acceptance.js, which are
// owned elsewhere. It spawns ONE real server.js instance (to exercise the
// unexported _buildInstanceManifest/_golivePlan wiring the only way possible
// — over HTTP) plus a lightweight fake HTTP "peer" (like tests/hosted-sync-
// e2e.test.js's startSyncServer) so the test stays fast and deterministic
// instead of needing a second full CTM process with real CLI probes.
//
// Covers:
//  - After a setup GET acquires the local client lease, GET /api/instance/manifest embeds a
//    secret-free `golive` summary
//    ({verified, total, active_step, failed, updated_at}) computed from a
//    cached snapshot (never a live probe on the manifest hot path).
//  - GET /api/setup/golive's `peers` array reflects a configured sync peer,
//    read via a best-effort GET /api/sync/manifest using the same
//    CTM_SYNC_PEER_TOKEN convention hosted-sync-worker.js uses.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

// DEV_DIR/BASE_URL are set in before() once startServer() picks a real port
// (Never Math.random() a port).
let DEV_DIR;
let BASE_URL;
const SYNC_TOKEN = 'golive-peer-summary-test-token';
const FAKE_PEER_INSTANCE_ID = 'peer-b-test';
const FAKE_PEER_GOLIVE = Object.freeze({
  verified: 5,
  total: 9,
  active_step: 'tunnel_signin',
  failed: ['origin_lock'],
  updated_at: '2026-07-10T00:00:00.000Z',
});

function startFakePeerServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '');
    if (url.pathname === '/api/sync/manifest' && req.method === 'GET') {
      if (auth !== `Bearer ${SYNC_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        manifest: {
          instanceId: FAKE_PEER_INSTANCE_ID,
          executionHost: { hostname: 'peer-b-host', displayName: 'Peer B' },
          golive: FAKE_PEER_GOLIVE,
        },
      }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('peer go-live visibility (server.js)', () => {
  let server = null;
  let fakePeer = null;

  before(async () => {
    fakePeer = await startFakePeerServer();
    DEV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-golive-peer-summary-'));
    try {
      server = await startServer({
        dataDir: DEV_DIR,
        env: {
          HOME: path.join(DEV_DIR, 'home'),
          CODEX_HOME: path.join(DEV_DIR, 'home', '.codex'),
          CLAUDE_CONFIG_DIR: path.join(DEV_DIR, 'home', '.claude'),
          CTM_SYNC_PEERS: `${FAKE_PEER_INSTANCE_ID}=${fakePeer.url}`,
          CTM_SYNC_PEER_TOKEN: SYNC_TOKEN,
          // This test only needs a plain sqlite CTM instance; strip any PG-shadow
          // config inherited from an interactive dev shell (env-guard.js does not
          // strip these — they are orthogonal to storage-migration behavior) so
          // boot never depends on a Postgres instance being reachable.
          CTM_DB_BACKEND: 'sqlite',
          MEMDA_DB_BACKEND: 'sqlite',
          CTM_DB_SHADOW_SAMPLE: '',
          CTM_DB_SHADOW_OPS: '',
          MEMDA_DB_SHADOW_SAMPLE: '',
          MEMDA_DB_SHADOW_OPS: '',
          // Sandbox environments can hit a one-off better-sqlite3 native-load
          // smoke-test flake; the built-in repair path shells out to `npm
          // rebuild` (up to 120s) which just wastes the test's time budget on a
          // machine where the driver already loads fine standalone. Disabling
          // repair makes a real driver problem fail fast instead of hanging.
          CTM_SQLITE_AUTO_REPAIR: '0',
        },
      });
    } catch (err) {
      err.message = `${err.message}\nserver log:\n${server ? server.getLog().slice(-3000) : ''}`;
      throw err;
    }
    BASE_URL = server.url;
  });

  after(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    if (fakePeer) await fakePeer.close();
    fs.rmSync(DEV_DIR, { recursive: true, force: true });
  });

  it('embeds a secret-free go-live summary in the instance manifest', async () => {
    const setupRes = await testFetch(`${BASE_URL}/api/setup/golive`);
    assert.equal(setupRes.status, 200, 'the setup client GET acquires the local refresh lease');
    const golive = await waitFor(async () => {
      const res = await testFetch(`${BASE_URL}/api/instance/manifest`);
      assert.equal(res.status, 200);
      const body = await res.json();
      return body.golive && body.golive.updated_at ? body.golive : null;
    }, { intervalMs: 250, label: 'instance manifest golive summary' }).catch((err) => {
      err.message = `${err.message}\nserver log:\n${server.getLog().slice(-3000)}`;
      throw err;
    });
    assert.equal(typeof golive.verified, 'number');
    assert.equal(golive.total, 9);
    assert.ok(Array.isArray(golive.failed));
    assert.ok(golive.verified >= 0 && golive.verified <= golive.total);
    assert.ok(!('code' in golive), 'manifest golive summary must never carry a device-code secret');
  });

  it('GET /api/setup/golive surfaces a read-only, best-effort peer summary', async () => {
    const peers = await waitFor(async () => {
      const res = await testFetch(`${BASE_URL}/api/setup/golive`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.steps) && body.steps.length === 9, 'still returns the 9-step plan');
      if (Array.isArray(body.peers) && body.peers.length === 1 && body.peers[0].available) return body.peers;
      return null;
    }, { intervalMs: 250, label: 'setup golive peer summary' }).catch((err) => {
      err.message = `${err.message}\nserver log:\n${server.getLog().slice(-3000)}`;
      throw err;
    });
    const peer = peers[0];
    assert.equal(peer.instance_id, FAKE_PEER_INSTANCE_ID);
    assert.equal(peer.url, fakePeer.url);
    assert.equal(peer.address, `${fakePeer.url}/#setup`);
    assert.equal(peer.display_name, 'Peer B');
    assert.deepEqual(peer.golive, FAKE_PEER_GOLIVE);
  });
});

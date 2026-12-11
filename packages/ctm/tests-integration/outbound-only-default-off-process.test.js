'use strict';

// The outbound-only fact off → byte-identical to today: ONE real child CTM booted with the fact unset
// (`machine_self.outbound_only` at its default), asserted over real HTTP and against the process tree's
// real listeners.
//
//   * `GET /api/machine-self` = main's `{ ok, self }` plus exactly the five additive keys;
//   * the manifest carries no `executionHost.reach`;
//   * every TCP listener in the child's process tree is loopback-only — the fixture forces
//     `CTM_HOST=127.0.0.1` and pins the LAN path off (`CTM_LAN_DIRECT=0`), so a default box's listener
//     set IS loopback-only. A non-loopback bind here would be a fact-off regression;
//   * flipping the fact ON via `POST /api/machine-self {outboundOnly:true}` and back to `false` returns
//     `GET /api/machine-self` to the EXACT default shape (the flip is reversible — rollback).
//
// Tier: integration (a real child process, real sockets). Never ports 3456/3457: the fixture leases an
// ephemeral port and refuses the primary numbers.
//
// @test-inputs: ../tests/helpers/server-fixture.js ../bin/outbound-only-check.js ../lib/api/machine-pool.js ../lib/machine-self.js ../lib/outbound-only.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const { startServer } = require('../tests/helpers/server-fixture');
const check = require('../bin/outbound-only-check');

// The default-box `GET /api/machine-self` payload: main's two keys plus exactly the five additive ones.
const DEFAULT_KEYS = ['inForce', 'isolated', 'links', 'ok', 'outboundOnly', 'restart_required', 'self', 'uplinkSuspendedUntil'];

let tmpRoot = '';
let dataDir = '';
let server = null;

test.before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-outbound-only-default-off-'));
  dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  server = await startServer({
    dataDir,
    env: {
      // (see tests-integration/machine-pool-routes.test.js): pin the LAN path OFF so the listener
      // assertion below measures the fact, not whether this host happens to own a private IPv4.
      CTM_LAN_DIRECT: '0',
      // No fact is set: the machine_self row starts at its default (outbound_only = 0).
    },
  });
});

test.after(async () => {
  if (server) await server.stop();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

/** One HTTP call to the child. Loopback ingress, so no credential is needed. */
function request(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method,
      path: pathname,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; /* expected: a non-JSON body is reported via `text` */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(20_000, () => req.destroy(new Error(`timeout: ${method} ${pathname}`)));
    req.end(payload || undefined);
  });
}

test('item 6: a default child CTM serves main’s machine-self payload plus the additive keys only', async () => {
  const res = await request('GET', '/api/machine-self');
  assert.equal(res.status, 200, res.text.slice(0, 300));
  const payload = res.json;
  assert.equal(payload.ok, true);
  assert.deepEqual(
    Object.keys(payload).sort(),
    DEFAULT_KEYS,
    'main’s {ok,self} plus exactly the five additive keys',
  );
  // main's own row, with the read-settled flag (`loaded`) main added: true once the boot read has settled
  assert.deepEqual(payload.self, { displayName: '', favorite: false, hidden: false, outboundOnly: false, updatedAt: 0, loaded: true });
  assert.equal(payload.outboundOnly, false);
  assert.equal(payload.restart_required, false);
  assert.equal(payload.reason, undefined);
  assert.equal(payload.inForce, false);
  assert.deepEqual(payload.links, []);
  assert.equal(payload.isolated, false);
  // (lib/pool-uplink-boot.js outboundLinkStatus): the additive suspension field, null when off.
  assert.equal(payload.uplinkSuspendedUntil, null);
});

test('item 6: the child’s manifest carries no executionHost.reach', async () => {
  const res = await request('GET', '/api/instance/manifest');
  assert.equal(res.status, 200, res.text.slice(0, 300));
  const manifest = res.json;
  assert.ok(manifest.executionHost && typeof manifest.executionHost === 'object', 'the manifest carries executionHost');
  assert.equal('reach' in manifest.executionHost, false, 'no reach key on a fact-off box');
  assert.notEqual(manifest.executionHost.reach, 'link-only');
});

test('item 6: every listener in the child’s process tree is loopback-only', () => {
  const lsofOut = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const psOut = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const tree = check.processTreePids(server.pid, check.parseProcessTable(psOut));
  assert.ok(tree.has(server.pid), 'the child pid is in its own tree');
  const listeners = check.parseLsofListeners(lsofOut).filter((row) => tree.has(row.pid));
  assert.ok(listeners.length >= 1, 'the child holds at least one TCP listener');
  for (const row of listeners) {
    assert.equal(check.listenerIsLoopback(row.name), true, `listener ${row.name} (pid ${row.pid}) is not loopback`);
  }
});

test('item 6: setting the fact ON and back to OFF returns the exact default machine-self shape (rollback)', async () => {
  const on = await request('POST', '/api/machine-self', { outboundOnly: true });
  assert.equal(on.status, 200, on.text.slice(0, 300));
  const onRead = await request('GET', '/api/machine-self');
  assert.equal(onRead.json.outboundOnly, true);
  assert.equal(onRead.json.inForce, true, 'the fact is in force');
  assert.equal(onRead.json.restart_required, false, 'a loopback-bound box needs no restart');
  assert.ok(Array.isArray(onRead.json.links), 'links is a list while in force');
  // Derived from the code's own contract (lib/pool-uplink-boot.js outboundLinkStatus): isolated iff no
  // link is `linked`. A box with no pool uplink plan reports one `no_url` row, so it is isolated.
  assert.equal(onRead.json.isolated, !onRead.json.links.some((link) => link.state === 'linked'));
  assert.deepEqual(onRead.json.self, { displayName: '', favorite: false, hidden: false, outboundOnly: true, updatedAt: onRead.json.self.updatedAt, loaded: true });

  const off = await request('POST', '/api/machine-self', { outboundOnly: false });
  assert.equal(off.status, 200, off.text.slice(0, 300));
  const offRead = await request('GET', '/api/machine-self');
  assert.equal(offRead.status, 200);
  assert.deepEqual(
    Object.keys(offRead.json).sort(),
    DEFAULT_KEYS,
    'the flip is reversible — the default key set is back',
  );
  assert.deepEqual(offRead.json.self, { displayName: '', favorite: false, hidden: false, outboundOnly: false, updatedAt: offRead.json.self.updatedAt, loaded: true });
  assert.equal(offRead.json.outboundOnly, false);
  assert.equal(offRead.json.restart_required, false);
  assert.equal(offRead.json.inForce, false);
  assert.deepEqual(offRead.json.links, []);
  assert.equal(offRead.json.isolated, false);
});

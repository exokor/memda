'use strict';

// The LISTENER GUARD —
// every TCP server an outbound-only process holds binds loopback only.
//
// This lives in the integration tier because the assertion is only worth anything against a REAL
// bound socket: the test builds the listener configs, binds every one of them on port 0, and then
// enumerates the process's own live handles to prove each bound address is loopback. Tier placement
// is what tools/classify-test-tier.js reports for a real bind (`binds-real-port-listen`), so the
// unit file (tests/outbound-only-listeners.test.js) keeps the injected/stubbed cases only.
//
// @test-inputs: ../lib/server-listeners.js ../lib/server-config.js ../lib/transport-security.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const { bindHostClass } = require('../lib/server-config');
const { buildCtmListenerConfigs } = require('../lib/server-listeners');

const TAILNET = '100.101.102.103';
const LOOPBACK = '127.0.0.1';

test('every TCP server an outbound-only process holds is loopback-only', async () => {
  const configs = buildCtmListenerConfigs({ host: TAILNET, port: 0, tlsEnabled: false, outboundOnly: true });
  for (const config of configs) assert.equal(config.host, LOOPBACK, 'the config itself is loopback');

  const servers = configs.map(() => http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }));
  try {
    await Promise.all(servers.map((server, index) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(configs[index].port, configs[index].host, resolve);
    })));

    const activeServers = (typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [])
      .filter((handle) => handle instanceof net.Server);
    const addresses = [];
    for (const server of activeServers) {
      let address = null;
      try {
        address = server.address();
      } catch {
        // expected: a closing handle has no address — it is not a bound listener to police
      }
      if (address && typeof address === 'object' && typeof address.address === 'string') addresses.push(address.address);
    }
    assert.ok(addresses.length >= servers.length, 'the servers this test opened are visible as active handles');
    for (const address of addresses) {
      assert.equal(bindHostClass(address), 'loopback', `bound address ${address} is not loopback`);
    }
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
});

async function plainHttpHealthOnPrimary(hostEnv) {
  // The REAL boot order of server/init/06.js: the bind policy decides the host first, THEN the listener
  // configs are built from the decided host with TLS on. A secure listener is an https.Server (as init/06.js
  // builds it), anything else http.Server; the question is what a plain-HTTP loopback client gets.
  const https = require('node:https');
  const { applyOutboundOnlyBindPolicy } = require('../lib/server-config');
  const decision = applyOutboundOnlyBindPolicy({ host: hostEnv, outboundOnly: true, logger: { log() {} } });
  const configs = buildCtmListenerConfigs({ host: decision.host, port: 0, tlsEnabled: true, outboundOnly: true });
  const handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); };
  const servers = configs.map((config) => (config.secure ? https.createServer({}, handler) : http.createServer(handler)));
  try {
    await Promise.all(servers.map((server, index) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, configs[index].host, resolve);
    })));
    const primary = configs.findIndex((config) => config.id === 'primary');
    const { port } = servers[primary].address();
    return await new Promise((resolve, reject) => {
      http.get({ host: LOOPBACK, port, path: '/api/health', timeout: 5000 }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      }).on('error', reject);
    });
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

test('bind policy then listener build, TLS on, switch on, CTM_HOST a tailnet address: plain HTTP on loopback answers 200', async () => {
  const answer = await plainHttpHealthOnPrimary(TAILNET);
  assert.equal(answer.status, 200);
  assert.match(answer.text, /"ok":true/);
});

test('bind policy then listener build, TLS on, switch on, CTM_HOST unset (loopback default): plain HTTP on loopback answers 200', async () => {
  for (const host of ['', undefined, LOOPBACK]) {
    const answer = await plainHttpHealthOnPrimary(host);
    assert.equal(answer.status, 200, `host ${JSON.stringify(host)}`);
  }
});

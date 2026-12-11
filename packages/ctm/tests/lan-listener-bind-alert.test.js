'use strict';

// @test-inputs: ../lib/lan-listener.js ../lib/lan-tls.js ../lib/lan-direct-flag.js ../lib/env-flags.js ../../shared/platform/net-interfaces.js

// A LAN bind `EADDRINUSE` is not just a skipped log line. The owner gets NO LAN url until
// the port is free and nothing else says why, so the bind-failure path raises ONE dismissible machine
// alert per episode through the injected `raiseMachineAlert({id, title, detail})` dependency (production
// defaults to a POST to Memda's admin alerts door). The alert is best-effort: a throwing or rejecting
// reader can NEVER break the bind loop, and a failure that is not `EADDRINUSE` raises nothing.
//
// Tier: unit. The port is occupied by a FIRST `startLanListeners` on loopback and its real port is read
// back from the returned handle, so this file never opens a socket of its own and no fixed port is
// probed; the alert reader is injected, so no Memda is dialled.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lanListener = require('../lib/lan-listener');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const LAN_10 = ip(10, 99, 99, 10);
const LAN_172 = ip(172, 30, 99, 9);
// TEST-NET-1: a reserved address never assigned to an interface, so a bind to it fails with
// EADDRNOTAVAIL — a NON-EADDRINUSE failure that must raise no alert.
const TEST_NET = ip(192, 0, 2, 1);

const QUIET_LOG = { info() {}, warn() {} };
let dataDir = '';
const open = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-alert-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  for (const handle of open) await handle.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// An `os.networkInterfaces()`-shaped fixture: loopback (ignored) plus one non-internal entry per address.
function interfacesWith(...addresses) {
  return {
    lo: [{ address: LOOPBACK, netmask: ip(255, 0, 0, 0), family: 'IPv4', internal: true }],
    en0: addresses.map((address) => ({
      address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false,
    })),
  };
}

async function startLan(input = {}) {
  const handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => true,
    logger: QUIET_LOG,
    networkInterfaces: interfacesWith(LAN_10),
    port: 0,
    bindHost: LOOPBACK,
    ...input,
  });
  open.push(handle);
  return handle;
}

/** Occupy a loopback port with a real listener and read its port back from the handle. */
async function occupyLoopbackPort() {
  const handle = await startLan();
  assert.equal(handle.listeners.length, 1, 'the occupying listener bound on 127.0.0.1');
  return handle.listeners[0].port;
}

test('an EADDRINUSE bind raises exactly ONE alert per episode, naming the port', async () => {
  const port = await occupyLoopbackPort();
  const calls = [];
  // BOTH injected addresses bind the same occupied loopback port, so both fail — still ONE alert.
  const handle = await startLan({
    networkInterfaces: interfacesWith(LAN_10, LAN_172),
    port,
    raiseMachineAlert: (alert) => { calls.push(alert); },
  });
  assert.deepEqual(handle.listeners, [], 'nothing bound — every address failed');
  assert.equal(calls.length, 1, 'exactly one alert, however many addresses failed');
  assert.equal(calls[0].id, 'lan-listener:addr_in_use', 'the id derives the store\'s dedup service:type');
  assert.equal(typeof calls[0].title, 'string');
  assert.ok(calls[0].title.length > 0, 'the alert has a title');
  assert.match(calls[0].detail, new RegExp(`\\b${port}\\b`), 'the detail names the occupied port');
});

test('a THROWING alert reader never breaks the bind loop', async () => {
  const port = await occupyLoopbackPort();
  const handle = await startLan({
    port,
    raiseMachineAlert: () => { throw new Error('alert reader exploded'); },
  });
  assert.deepEqual(handle.listeners, [], 'the loop finished; the throw was swallowed');
  assert.equal(typeof handle.stop, 'function', 'a handle is still returned');
});

test('a REJECTING alert reader never breaks the bind loop (no unhandled rejection)', async () => {
  const port = await occupyLoopbackPort();
  const handle = await startLan({
    port,
    raiseMachineAlert: async () => { throw new Error('alert post rejected'); },
  });
  assert.deepEqual(handle.listeners, [], 'the loop finished; the rejection was swallowed');
  // Causal barrier: a genuinely unhandled rejection surfaces on the next turn, failing the file.
  await new Promise((resolve) => setImmediate(resolve));
});

test('a bind failure that is NOT EADDRINUSE raises NO alert', async () => {
  const calls = [];
  const handle = await startLan({
    bindHost: TEST_NET, // never assigned to an interface -> EADDRNOTAVAIL, not EADDRINUSE
    raiseMachineAlert: (alert) => { calls.push(alert); },
  });
  assert.deepEqual(handle.listeners, [], 'nothing bound');
  assert.equal(calls.length, 0, 'only EADDRINUSE is worth the owner\'s attention');
});

test('a successful bind raises NO alert', async () => {
  const calls = [];
  const handle = await startLan({ raiseMachineAlert: (alert) => { calls.push(alert); } });
  assert.equal(handle.listeners.length, 1, 'the loopback bind succeeded');
  assert.equal(calls.length, 0, 'no failure -> no alert');
});

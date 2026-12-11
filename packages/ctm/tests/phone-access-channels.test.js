'use strict';

// The meta-test for
// "the orchestrator never opens a socket anywhere but 127.0.0.1".
//
// Two independent halves, because either alone is checkable-by-accident:
//   1. BEHAVIOURAL: 200 seeded-random fleets (LAN IPs, tailnet names, `*.localhost` forwards with
//      random ports, reach rows, a duplicate-self row) are driven through buildPlan() and
//      approve(); EVERY recorded channel call must have connected to 127.0.0.1, and the ports
//      dialled must be exactly the self port plus the forward rows' ports — never a row the
//      classifier called 'none'.
//   2. STRUCTURAL: the module's source contains `fetch(`, `http.request(`, `https.request(` and
//      `net.connect(` only inside `callOverChannel`, so "the one network call" cannot drift.
//
// The PRNG is seeded per test (a mulberry32), so a failure prints the exact fleet that caused it.

// @test-inputs: ../lib/phone-access.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const phoneAccess = require('../lib/phone-access');

const MODULE_PATH = path.join(__dirname, '..', 'lib', 'phone-access.js');
const ANCHOR_URL = 'https://anchor.r.memda.sh';
const NOW = 1_700_000_000_000;

/** Deterministic PRNG (mulberry32): the same seed always draws the same fleet. */
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(random, list) {
  return list[Math.floor(random() * list.length) % list.length];
}

function randomPort(random) {
  return 1024 + Math.floor(random() * (65535 - 1024));
}

/** One random registry row, plus the channel the classifier must give it. */
function randomRow(random, index, selfInstanceId) {
  const kind = pick(random, ['forward', 'forward', 'lan', 'tailnet', 'reach', 'self-dup', 'junk']);
  const label = `box-${index}`;
  const port = randomPort(random);
  const row = { instanceId: `${label}-${Math.floor(random() * 1000)}`, displayName: label, url: '' };
  let expected = 'none';
  switch (kind) {
    case 'forward':
      row.url = `http://${label}.localhost:${port}`;
      expected = 'forward';
      break;
    case 'lan':
      row.url = `http://192.168.${Math.floor(random() * 255)}.${Math.floor(random() * 255)}:${port}`;
      break;
    case 'tailnet':
      row.url = `http://${label}.tail${Math.floor(random() * 9000 + 1000)}.ts.net:${port}`;
      break;
    case 'reach':
      row.url = `http://${label}.localhost:${port}`;
      row.transport = 'reach';
      break;
    case 'self-dup':
      row.instanceId = selfInstanceId;
      row.url = `http://${label}.localhost:${port}`;
      expected = 'none'; // the self row is synthesised separately; a duplicate row is skipped
      break;
    default:
      row.url = pick(random, ['', 'not a url', 'ftp://x.localhost:1', `https://${label}.localhost:${port}`]);
      break;
  }
  return { row, expected, port };
}

function buildFleet(seed) {
  const random = prng(seed);
  const selfInstanceId = `hub-${Math.floor(random() * 1000)}`;
  const selfPort = randomPort(random);
  const count = 1 + Math.floor(random() * 6);
  const rows = [];
  const expected = new Map();
  const forwardPorts = new Set();
  for (let index = 0; index < count; index += 1) {
    const { row, expected: channel, port } = randomRow(random, index, selfInstanceId);
    rows.push(row);
    expected.set(row.instanceId, channel === 'none' && row.instanceId === selfInstanceId ? 'self' : channel);
    if (channel === 'forward') forwardPorts.add(port);
  }
  return { selfInstanceId, selfPort, rows, expected, forwardPorts };
}

/** Drive one fleet through buildPlan + approve, recording every connect host/port. */
async function driveFleet(fleet) {
  const calls = [];
  const logs = [];
  const needs = { anchorFacts: null, grants: null, pairing: null };
  const machines = [{ instanceId: fleet.selfInstanceId, displayName: 'Hub', url: '' }, ...fleet.rows];
  phoneAccess.configure({
    listMachines: () => ({ machines, hubNetworkSuspect: false }),
    selfIdentity: () => ({ instanceId: fleet.selfInstanceId, displayName: 'Hub' }),
    selfPort: () => fleet.selfPort,
    now: () => NOW,
    logger: { warn: (line) => logs.push(String(line)) },
    httpRequest: async (options) => {
      calls.push({ host: options.host, port: options.port, hostHeader: options.hostHeader, method: options.method, path: options.path });
      // The self row is the anchor when its own facts carry a url; otherwise the first forward row is.
      if (options.path === '/api/phone-access/anchor-facts') {
        if (options.port === fleet.selfPort) return { status: 200, json: { instanceId: fleet.selfInstanceId, name: 'Hub', publicUrls: [ANCHOR_URL], pairable: true } };
        return { status: 200, json: { instanceId: 'anchor-x', name: 'Anchor', publicUrls: [ANCHOR_URL], pairable: true } };
      }
      if (options.path === '/api/reach/grants') {
        if (options.method === 'GET') return { status: 200, json: { ok: true, grants: [], dialer: [] } };
        needs.grants = true;
        return { status: 200, json: { ok: true, grant: { grantId: 'g' } } };
      }
      if (options.path === '/api/reach/offers') return { status: 200, json: { ok: true, code: 'BCDF-GHJK' } };
      if (options.path === '/api/auth/pairing-requests') return { status: 200, json: { ok: true, requests: [] } };
      if (options.path.endsWith('/approve')) { needs.pairing = true; return { status: 200, json: { ok: true } }; }
      return { status: 404, json: { error: 'not_found' } };
    },
  });

  const plan = await phoneAccess.buildPlan();
  const outcome = await phoneAccess.approve({
    requestId: 'req-x',
    include: machines.filter((row) => row.instanceId !== fleet.selfInstanceId).map((row) => row.instanceId).concat([fleet.selfInstanceId]),
    scope: 'read',
  });
  return { calls, logs, plan, outcome };
}

test('200 randomized plans never connect anywhere but 127.0.0.1', async () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const fleet = buildFleet(seed);
    const { calls, plan } = await driveFleet(fleet);
    const context = `seed ${seed}: ${JSON.stringify({ selfPort: fleet.selfPort, rows: fleet.rows })}`;

    assert.ok(calls.length > 0, `${context}: the harness really dialled something`);

    const allowedPorts = new Set([fleet.selfPort, ...fleet.forwardPorts]);
    for (const call of calls) {
      assert.equal(call.host, '127.0.0.1', `${context} -> connected to ${call.host}`);
      assert.equal(allowedPorts.has(call.port), true,
        `${context} -> dialled port ${call.port}, which is neither the self port nor a forward row's port`);
      // The Host header is the row's own name (or loopback for self), never a LAN/tailnet name.
      const host = String(call.hostHeader).replace(/:\d+$/, '');
      assert.equal(host === '127.0.0.1' || /^[a-z0-9-]+\.localhost$/i.test(host), true,
        `${context} -> Host ${call.hostHeader}`);
    }

    // The plan's own classification agrees with what was dialled.
    for (const machine of plan.machines) {
      if (machine.channel === 'none') {
        const row = fleet.rows.find((entry) => entry.instanceId === machine.instanceId);
        if (row && row.url) {
          let url = null;
          try { url = new URL(row.url); } catch { url = null; /* expected: a junk row has no dial address */ }
          if (url && url.hostname) {
            assert.equal(calls.some((call) => call.hostHeader === `${url.hostname}:${url.port}`), false,
              `${context}: a 'none' row (${machine.instanceId}) was dialled`);
          }
        }
      }
      assert.equal(machine.channel, fleet.expected.get(machine.instanceId) ?? machine.channel,
        `${context}: channel for ${machine.instanceId}`);
    }
  }
});

test('callOverChannel is the only place a socket can be opened in lib/phone-access.js', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  const start = source.indexOf('function callOverChannel(');
  assert.ok(start > 0, 'callOverChannel is still a named top-level function (the extractor depends on it)');
  const rest = source.slice(start);
  const end = rest.search(/\n\}\n/);
  assert.ok(end > 0, 'callOverChannel has an unambiguous end (a column-0 closing brace)');
  const inside = rest.slice(0, end);
  const outside = source.slice(0, start) + rest.slice(end);

  for (const primitive of ['fetch(', 'http.request(', 'https.request(', 'net.connect(']) {
    assert.ok(inside.includes(primitive), `callOverChannel is where ${primitive} lives`);
    assert.equal(outside.includes(primitive), false,
      `${primitive} appears outside callOverChannel — the module grew a second network path`);
  }

  // ...and the line count says the same thing: the file has no other transport helper.
  assert.equal(source.includes('_defaultHttpRequest'), false, 'no second transport helper was re-introduced');
});

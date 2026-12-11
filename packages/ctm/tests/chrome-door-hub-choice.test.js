'use strict';

// lib/chrome-door/hub-choice.js — which connected hub a chrome-door box-lane call is pinned to.
//
// Unit (not integration): every dependency (the hub roster, the `chrome.status` probe, the clock and
// the cache) is injected, so this binds no port, opens no WebSocket and touches no Chrome.

const test = require('node:test');
const assert = require('node:assert/strict');

const hubChoice = require('../lib/chrome-door/hub-choice');

const HUBS = [
  { hubInstanceId: 'ctm-host-3456', hubDisplayName: 'Hub Alpha' },
  { hubInstanceId: 'ctm-laptop-a-3456', hubDisplayName: 'Hub Beta' },
];

/** A probe stub: `statuses` maps a hub instance id to `{ listening }` (or null = the hub refused). */
function probeFor(statuses, seen = []) {
  return async (hub) => {
    seen.push(hub.hubInstanceId);
    const state = statuses[hub.hubInstanceId];
    if (!state) return { ok: false, error: { code: 'hub_unreachable', message: 'down' } };
    return { ok: true, result: { userEnabled: true, port: 9222, listening: state.listening === true, userDataDir: '/p' } };
  };
}

test.beforeEach(() => hubChoice._resetForTests());

test('with two hubs, the one whose chrome.status says listening is chosen', async () => {
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: probeFor({ 'ctm-host-3456': { listening: true }, 'ctm-laptop-a-3456': { listening: false } }),
    cache: new Map(),
    flagValue: '',
  });
  assert.deepEqual(choice, { ok: true, machine: 'ctm-host-3456', source: 'probe' });
});

test('a hub that answers with an explicit chromeHost:false is not chosen', async () => {
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: async (hub) => (hub.hubInstanceId === 'ctm-laptop-a-3456'
      ? { ok: true, result: { chromeHost: false, listening: true } }
      : { ok: true, result: { chromeHost: true, listening: true } }),
    cache: new Map(),
    flagValue: '',
  });
  assert.equal(choice.ok, true);
  assert.equal(choice.machine, 'ctm-host-3456');
});

test('none qualifying refuses chrome_host_ambiguous, naming both hubs and the fix', async () => {
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: probeFor({ 'ctm-host-3456': { listening: false }, 'ctm-laptop-a-3456': { listening: false } }),
    cache: new Map(),
    flagValue: '',
  });
  assert.equal(choice.ok, false);
  assert.equal(choice.code, 'chrome_host_ambiguous');
  assert.match(choice.message, /ctm-host-3456 \(Hub Alpha\)/);
  assert.match(choice.message, /ctm-laptop-a-3456 \(Hub Beta\)/);
  assert.equal(choice.fix, 'set CTM_CHROME_HUB=<name> on this machine, or disconnect one hub');
});

test('BOTH hubs reporting a listening Chrome also refuses (never pick one arbitrarily)', async () => {
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: probeFor({ 'ctm-host-3456': { listening: true }, 'ctm-laptop-a-3456': { listening: true } }),
    cache: new Map(),
    flagValue: '',
  });
  assert.equal(choice.ok, false);
  assert.equal(choice.code, 'chrome_host_ambiguous');
  assert.match(choice.message, /several hubs report a listening Chrome/);
});

test('a hub that refuses the probe is simply not the host (no throw)', async () => {
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: async () => { throw new Error('socket exploded'); },
    cache: new Map(),
    flagValue: '',
  });
  assert.equal(choice.ok, false);
  assert.equal(choice.code, 'chrome_host_ambiguous');
});

test('CTM_CHROME_HUB wins by display name, over any probe result', async () => {
  const seen = [];
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: probeFor({ 'ctm-host-3456': { listening: true } }, seen),
    cache: new Map(),
    flagValue: 'Hub Beta',
  });
  assert.deepEqual(choice, { ok: true, machine: 'ctm-laptop-a-3456', source: 'flag' });
  assert.deepEqual(seen, [], 'the pin skips probing entirely');
});

test('CTM_CHROME_HUB wins by instance id', async () => {
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: probeFor({ 'ctm-laptop-a-3456': { listening: true } }),
    cache: new Map(),
    flagValue: 'ctm-laptop-a-3456',
  });
  assert.deepEqual(choice, { ok: true, machine: 'ctm-laptop-a-3456', source: 'flag' });
});

test('a pin that names no connected hub refuses chrome_host_ambiguous', async () => {
  const choice = await hubChoice.chooseHub({
    listHubs: () => HUBS,
    probeHub: probeFor({}),
    cache: new Map(),
    flagValue: 'no-such-hub',
  });
  assert.equal(choice.ok, false);
  assert.equal(choice.code, 'chrome_host_ambiguous');
  assert.match(choice.message, /CTM_CHROME_HUB='no-such-hub' names no connected hub/);
});

test('one hub (or none) needs no pinning — today\'s behaviour, byte for byte', async () => {
  const single = await hubChoice.chooseHub({ listHubs: () => [HUBS[0]], probeHub: probeFor({}), cache: new Map() });
  assert.deepEqual(single, { ok: true, machine: null, source: 'single' });
  const none = await hubChoice.chooseHub({ listHubs: () => [], probeHub: probeFor({}), cache: new Map() });
  assert.deepEqual(none, { ok: true, machine: null, source: 'single' });
});

test('the chrome.status probe answer is cached for 60 s, then re-probed', async () => {
  let now = 1_000_000;
  const cache = new Map();
  const seen = [];
  const deps = {
    listHubs: () => HUBS,
    probeHub: probeFor({ 'ctm-host-3456': { listening: true }, 'ctm-laptop-a-3456': { listening: false } }, seen),
    cache,
    now: () => now,
    flagValue: '',
  };
  const first = await hubChoice.chooseHub(deps);
  assert.equal(first.machine, 'ctm-host-3456');
  assert.equal(seen.length, 2, 'both hubs probed on the first call');

  now += hubChoice.CACHE_TTL_MS - 1;
  await hubChoice.chooseHub(deps);
  assert.equal(seen.length, 2, 'inside the TTL the cache is served — no second probe');

  now += 2;
  await hubChoice.chooseHub(deps);
  assert.equal(seen.length, 4, 'past the TTL both hubs are probed again');
});

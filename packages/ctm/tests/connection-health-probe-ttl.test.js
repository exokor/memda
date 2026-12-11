'use strict';

// @test-inputs: ../lib/connection-health.js ../lib/microsoft-dev-tunnel-setup.js ../lib/tailscale-setup.js

// The connection-alerts tick asks for health every 60 s (server/init/05.js:249) and the
// Access page polls the same payload, so the two NATIVE detections behind it ran several times a
// minute — `devtunnel --version`, `devtunnel user show`, `ps`, `pgrep` and `tailscale status
// --json`, each of which forks the whole CTM process on the calling thread.
//
//   Two getConnectionHealth calls 10 s apart run each native probe ONCE.
//   `transitions` are still computed per call: the probe results are cached, the PAYLOAD is
//          not (server/init/05.js:246-249 forbids replaying a consumed-once transitions array).
//   A rejected probe is not cached — the next call probes again.
//
// Tier: unit. The clock is injected (`deps.now`, the file's existing `opts.now` seam), so nothing
// waits on the wall clock. Both detectors are stubbed, so no CLI is launched, no port is
// opened, no network request is made and no session/DB is touched.

const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert');

const ch = require('../lib/connection-health');
const microsoft = require('../lib/microsoft-dev-tunnel-setup');
const tailscale = require('../lib/tailscale-setup');

const T0 = 1_700_000_000_000;

beforeEach(() => {
  ch._stateCache.clear();
});

/** Installs both built-in detectors as counting stubs and returns the call counter + a setter. */
function countingDetectors(t, managed) {
  const calls = { microsoft: 0, tailscale: 0 };
  let tunnel = managed;
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => {
    calls.microsoft += 1;
    return {
      installed: true,
      signed_in: true,
      mobile_url: 'https://ttl-test-3456.usw2.devtunnels.ms/m/',
      managed_tunnel: { ...tunnel },
    };
  });
  t.mock.method(tailscale, 'detectTailscaleSetup', async () => {
    calls.tailscale += 1;
    return { installed: false, available: false };
  });
  return { calls, setTunnel: (next) => { tunnel = next; } };
}

function healthyTunnel() {
  return {
    configured: true,
    running: true,
    access_mode: 'ctm_authenticated',
    // Fresh against the INJECTED clock, so probeMicrosoftHealth reuses it and issues no public probe.
    public_probe: { checked: true, ctm_reachable: true, checked_at: new Date(T0).toISOString() },
  };
}

describe('devtunnel and tailscale probe results are reused for 60 s', () => {
  test('two health calls 10 s apart run each native probe once; past 60 s they probe again', async (t) => {
    const detectors = countingDetectors(t, healthyTunnel());

    const first = await ch.getConnectionHealth({ now: T0 });
    const second = await ch.getConnectionHealth({ now: T0 + 10_000 });

    assert.equal(detectors.calls.microsoft, 1, 'the devtunnel probe ran once for both calls');
    assert.equal(detectors.calls.tailscale, 1, 'the tailscale probe ran once for both calls');
    assert.notStrictEqual(first, second, 'the payload itself is never replayed');
    assert.equal(second.methods.find((m) => m.method === 'microsoft').state, 'ok');

    await ch.getConnectionHealth({ now: T0 + ch.PROBE_TTL_MS + 1 });
    assert.equal(detectors.calls.microsoft, 2, 'past the TTL the probe runs again');
    assert.equal(detectors.calls.tailscale, 2, 'both probes share the TTL');
  });

  test('the TTL is the designed 60 s', () => {
    assert.equal(ch.PROBE_TTL_MS, 60_000);
  });
});

describe('the payload stays uncached, so transitions are computed per call', () => {
  test('a probe result that turns broken after the TTL still raises the broken edge', async (t) => {
    const detectors = countingDetectors(t, healthyTunnel());

    const first = await ch.getConnectionHealth({ now: T0 });
    assert.deepEqual(first.transitions, [], 'first sight of an ok tunnel is not an edge');
    const microsoftRecord = first.methods.find((m) => m.method === 'microsoft');
    assert.equal(microsoftRecord.state, 'ok');

    // The tunnel is told to run but is gone — and the cached result is older than the TTL.
    detectors.setTunnel({ ...healthyTunnel(), desired_running: true, running: false });
    const second = await ch.getConnectionHealth({ now: T0 + ch.PROBE_TTL_MS + 1 });

    assert.deepEqual(second.transitions, [{ method: 'microsoft', from: 'ok', to: 'offline' }],
      'the transition is computed from this call\'s probe result, not replayed');
    assert.equal(microsoftRecord.state, 'ok', 'the earlier payload keeps its own immutable record');
    assert.equal(second.methods.find((m) => m.method === 'microsoft').state, 'offline');
    assert.equal(second.checked_at !== undefined, true, 'every call stamps its own payload');
  });
});

describe('memoProbe caches results, shares an in-flight call, and never caches a rejection', () => {
  test('a fulfilled probe inside the TTL runs once', async () => {
    let runs = 0;
    const detector = () => { runs += 1; return Promise.resolve({ ok: true }); };
    assert.deepEqual(await ch.memoProbe(detector, ch.PROBE_TTL_MS, detector, T0), { ok: true });
    assert.deepEqual(await ch.memoProbe(detector, ch.PROBE_TTL_MS, detector, T0 + 1000), { ok: true });
    assert.equal(runs, 1);
  });

  test('concurrent callers share one in-flight probe', async () => {
    let runs = 0;
    const detector = () => {
      runs += 1;
      return new Promise((resolve) => setImmediate(() => resolve('value')));
    };
    const results = await Promise.all([
      ch.memoProbe(detector, ch.PROBE_TTL_MS, detector, T0),
      ch.memoProbe(detector, ch.PROBE_TTL_MS, detector, T0),
      ch.memoProbe(detector, ch.PROBE_TTL_MS, detector, T0),
    ]);
    assert.equal(runs, 1, 'the in-flight promise is shared');
    assert.deepEqual(results, ['value', 'value', 'value']);
  });

  test('a rejected probe is retried on the next call', async () => {
    let runs = 0;
    const detector = async () => { runs += 1; throw new Error('probe exploded'); };
    await assert.rejects(ch.memoProbe(detector, ch.PROBE_TTL_MS, detector, T0), /probe exploded/);
    assert.equal(runs, 1);
    await assert.rejects(ch.memoProbe(detector, ch.PROBE_TTL_MS, detector, T0 + 1000), /probe exploded/);
    assert.equal(runs, 2, 'the failure was not cached for the TTL');
  });
});

// A last guard: the memo must not be a global name-keyed cache, or one module's record could be
// served to another caller inside the TTL.
test('the memo is keyed per detector function', async () => {
  let first = 0;
  let second = 0;
  const a = () => { first += 1; return Promise.resolve('a'); };
  const b = () => { second += 1; return Promise.resolve('b'); };
  assert.equal(await ch.memoProbe(a, ch.PROBE_TTL_MS, a, T0), 'a');
  assert.equal(await ch.memoProbe(b, ch.PROBE_TTL_MS, b, T0), 'b');
  assert.equal(first, 1);
  assert.equal(second, 1);
});

after(() => {
  ch._stateCache.clear();
});

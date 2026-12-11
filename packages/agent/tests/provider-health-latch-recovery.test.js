'use strict';

/**
 * The down latch gets a clock, and stops starving its own recovery.
 *
 * In short: `llm/health.js`'s `status === 'down'` latch had no time
 * field at all, and `llm/client.js`'s `isDown` consulted it UNCONDITIONALLY
 * before the probe-aware circuit check — so once a candidate hit
 * DOWN_THRESHOLD (5 consecutive failures) it was excluded from
 * `activeChain()` FOREVER. The only thing that could clear the latch
 * (`track(cand.id, true)` inside `runCandidate()`) never ran again, because
 * the candidate never got picked to run. Only a process restart cleared it.
 *
 * `llm/client.js` extracted the health-aware `isDown` closure it wires into
 * `makeResilientClient()` (getDefaultClient()'s full-chain path) into a named,
 * exported function — `_resolveHealthAwareIsDown` — specifically so this
 * suite exercises the REAL production code path, not a hand-copied mirror
 * that could silently drift from client.js and give a false sense of
 * coverage:
 *
 *   function _resolveHealthAwareIsDown(id, cand, callOpts, { health, brain }) {
 *     try {
 *       const h = health?.getProviderHealth?.(id);
 *       if (h?.status === 'down' && !health.isProbeDue(id)) return true;
 *     } catch {}
 *     return _defaultProviderModelCircuitBlocks(id, cand, callOpts, brain);
 *   }
 *
 * We pass `brain: null` below (no `_defaultProviderModelCircuitBlocks` call
 * needed here — it fails closed to `false` without a brain, which is
 * exactly what we want: the health latch is the only thing under test here).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ProviderHealth } = require('../llm/health');
const { makeResilientClient } = require('../llm/default-fallback');
const client = require('../llm/client');

const { _resolveHealthAwareIsDown } = client._internals;

// Wires the REAL client.js isDown function to a given health instance —
// this is what production's getDefaultClient() does at llm/client.js's
// makeResilientClient(chain, { isDown: (id, cand, callOpts) =>
// _resolveHealthAwareIsDown(id, cand, callOpts, { health, brain }) }) call.
function wireIsDown(health) {
  return (id, cand, callOpts) => _resolveHealthAwareIsDown(id, cand, callOpts, { health, brain: null });
}

describe('provider health latch recovery', () => {
  // --------------------------------------------------------
  // isDown blocks only while down AND no probe due
  // --------------------------------------------------------
  it('isDown blocks a down candidate only while !isProbeDue(id); once due, it does not block', () => {
    const realNow = Date.now;
    try {
      let now = 1_700_000_000_000;
      Date.now = () => now;

      const health = new ProviderHealth();
      const isDown = wireIsDown(health);
      const err = new Error('ECONNREFUSED');

      assert.equal(isDown('p', {}, {}), false, 'never-seen provider is never blocked');

      for (let i = 0; i < 5; i++) health.trackCall('p', false, err);
      assert.equal(health.getProviderHealth('p').status, 'down');
      assert.equal(isDown('p', {}, {}), true, 'down + probe not due -> blocked');

      now += 60_000; // base probeIntervalMs
      assert.equal(isDown('p', {}, {}), false, 'down + probe due -> falls through, not blocked');
    } finally {
      Date.now = realNow;
    }
  });

  // --------------------------------------------------------
  // THE INTEGRATION PROOF
  // --------------------------------------------------------
  it('drives a candidate to down through the real default-fallback chain, then back via a real probe success', async () => {
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      const health = new ProviderHealth();
      let shouldFail = true;
      const stubClient = {
        type: 'stub',
        capabilities: { tools: true },
        chat: async () => {
          if (shouldFail) throw new Error('ECONNREFUSED stub down');
          return { ok: true, from: 'stub' };
        },
      };
      const chain = [{ id: 'stub-default', type: 'stub', client: stubClient }];
      const isDown = wireIsDown(health);

      const client = makeResilientClient(chain, {
        health,
        isDown,
        maxRetries: 0, // one attempt per call — we want exactly 5 track() calls to trip DOWN_THRESHOLD
        sleep: async () => {},
      });

      // Drive 5 REAL failing calls through client.chat() — this is what actually
      // trips health.js's DOWN_THRESHOLD via runCandidate()'s track(id, false),
      // not a direct call into health internals.
      for (let i = 0; i < 5; i++) {
        await assert.rejects(() => client.chat({}));
      }
      assert.equal(health.getProviderHealth('stub-default').status, 'down');

      // (1) The candidate has left activeChain(): the wrapper doesn't expose
      // activeChain() directly, so prove it by the only observable it has —
      // callWithFallback's noEligibleProvidersError (AI_PROVIDER_UNAVAILABLE_LOCAL,
      // this path) rather than re-invoking the (still-failing) stub.
      await assert.rejects(
        () => client.chat({}),
        (err) => {
          assert.equal(err.code, 'AI_PROVIDER_UNAVAILABLE_LOCAL');
          return true;
        }
      );

      // (2) Advance now past nextProbeAt — the candidate is back in
      // activeChain(). Prove it landed in runCandidate (not short-circuited)
      // by observing consecutiveFailures actually advance from a real call,
      // and the backoff re-open (doubled interval) rather than a static "still
      // down" no-op.
      const before = health.getProviderHealth('stub-default');
      now += 60_000 + 1; // base probeIntervalMs elapsed
      await assert.rejects(() => client.chat({})); // stub still fails -> real call reached the chain
      const afterFailedProbe = health.getProviderHealth('stub-default');
      assert.equal(afterFailedProbe.status, 'down');
      assert.ok(
        afterFailedProbe.consecutiveFailures > before.consecutiveFailures,
        'the probe call must have actually reached the stub through activeChain(), not been skipped'
      );
      const stateAfterReopen = health._providers.get('stub-default');
      assert.equal(stateAfterReopen.probeIntervalMs, 120_000, 're-open doubles the backoff');

      // (3) Let the stub succeed — clears the latch to 'healthy' because the
      // REAL chain re-admitted the candidate (isProbeDue) and a REAL call
      // through runCandidate()/track(id, true) succeeded. We never call
      // health.trackCall(id, true) ourselves anywhere in this test.
      now += stateAfterReopen.probeIntervalMs + 1;
      shouldFail = false;
      const res = await client.chat({});
      // makeResilientClient stamps providerId/providerType from the
      // candidate that served — the ledger/health truth this change adds.
      assert.deepEqual(res, { ok: true, from: 'stub', providerId: 'stub-default', providerType: 'stub' });
      assert.equal(health.getProviderHealth('stub-default').status, 'healthy');
      const finalState = health._providers.get('stub-default');
      assert.equal(finalState.downSince, null);
      assert.equal(finalState.nextProbeAt, null);
      assert.equal(finalState.probeIntervalMs, 60_000);
    } finally {
      Date.now = realNow;
    }
  });

  // --------------------------------------------------------
  // all-down + no probe due keeps the existing exhaustion error
  // --------------------------------------------------------
  it('with all candidates down and no probe due, noEligibleProvidersError (provider_unavailable_local) is unchanged', async () => {
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      const health = new ProviderHealth();
      const failingClient = (label) => ({
        type: label,
        capabilities: { tools: true },
        chat: async () => { throw new Error(`${label} ECONNREFUSED`); },
      });
      const chain = [
        { id: 'a-default', type: 'a', client: failingClient('a') },
        { id: 'b-default', type: 'b', client: failingClient('b') },
      ];
      const isDown = wireIsDown(health);
      const client = makeResilientClient(chain, {
        health,
        isDown,
        maxRetries: 0,
        sleep: async () => {},
      });

      // Take both candidates down for real, via the chain (5 failures each —
      // fallthrough means each call to client.chat() exercises whichever
      // candidate is still eligible).
      for (let i = 0; i < 5; i++) {
        await assert.rejects(() => client.chat({}));
      }
      // At this point at least one candidate may still be eligible depending on
      // fallthrough order; keep driving real calls until both are down.
      let guard = 0;
      while (
        (health.getProviderHealth('a-default').status !== 'down'
          || health.getProviderHealth('b-default').status !== 'down')
        && guard < 20
      ) {
        await assert.rejects(() => client.chat({}));
        guard += 1;
      }
      assert.equal(health.getProviderHealth('a-default').status, 'down');
      assert.equal(health.getProviderHealth('b-default').status, 'down');
      assert.equal(health.isProbeDue('a-default'), false);
      assert.equal(health.isProbeDue('b-default'), false);

      await assert.rejects(
        () => client.chat({}),
        (err) => {
          assert.equal(err.code, 'AI_PROVIDER_UNAVAILABLE_LOCAL');
          assert.equal(err.providerError?.type, 'provider_unavailable_local');
          return true;
        }
      );
    } finally {
      Date.now = realNow;
    }
  });
});

// --------------------------------------------------------
// Health transitions must be observable
// --------------------------------------------------------
describe('provider health observability', () => {
  it('the singleton logs down/recovered transitions instead of emitting into the void', () => {
    // These events had zero subscribers in either repo, so a down
    // transition left no trace: grep -c provider-down over the run log returned
    // 0. Assert a real line reaches stdout.
    const health = require('../llm/health').default;
    const lines = [];
    const realLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    const id = `observability-probe-${process.pid}`;
    try {
      const err = new Error('ECONNREFUSED');
      for (let i = 0; i < 5; i++) health.trackCall(id, false, err);
      health.trackCall(id, true);
    } finally {
      console.log = realLog;
    }
    const down = lines.filter((l) => l.includes('[provider-health]') && l.includes('DOWN'));
    const recovered = lines.filter((l) => l.includes('[provider-health]') && l.includes('RECOVERED'));
    assert.equal(down.length, 1, `expected one DOWN line, got: ${JSON.stringify(lines)}`);
    assert.equal(recovered.length, 1, `expected one RECOVERED line, got: ${JSON.stringify(lines)}`);
    assert.match(down[0], /after 5 consecutive failures/);
    // Must be a real ISO timestamp, not the 'unknown' fallback. The first version of
    // this assertion only checked for the literal "next probe due" and so passed while
    // the line always read "next probe due unknown" — getProviderHealth() did not
    // expose nextProbeAt at all. An operator reading that log learns nothing.
    assert.match(down[0], /next probe due \d{4}-\d{2}-\d{2}T/);
    assert.doesNotMatch(down[0], /unknown/);
  });
});

// --------------------------------------------------------
// Gate — no latch without a clock
// --------------------------------------------------------
describe('a suppression latch must carry a clock and a reachable probe', () => {
  it('provider state exposes a probe deadline, and the routing gate consults it', () => {
    // The original bug was not that health.js latched — it is that the latch had no
    // expiry field at all, and the gate that read it removed the candidate that would
    // have cleared it. Both halves are asserted structurally so a well-meaning
    // simplification cannot quietly restore either one.
    const { ProviderHealth } = require('../llm/health');
    const health = new ProviderHealth();
    const err = new Error('ECONNREFUSED');
    for (let i = 0; i < 5; i++) health.trackCall('g3-probe', false, err);
    const state = health.getProviderHealth('g3-probe');

    assert.equal(state.status, 'down');
    assert.equal(typeof state.nextProbeAt, 'number', 'a down latch must carry a probe deadline');
    assert.ok(state.nextProbeAt > 0, 'nextProbeAt must be armed when the latch trips');
    assert.equal(typeof health.isProbeDue, 'function', 'the latch must expose a probe-due check');

    // ...and the routing gate must actually consult it, or the clock is decorative.
    const clientSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'llm', 'client.js')));
    assert.match(
      clientSource,
      /isProbeDue/,
      'llm/client.js must consult isProbeDue — without it the latch starves its own reset again'
    );

    // The dead poller must stay dead: a background timer at RPC cadence is an
    // explicit anti-goal for hour-scale work, and its presence previously implied
    // a safety net that did not exist.
    const healthSource = fs.readFileSync(path.join(__dirname, '..', 'llm', 'health.js'), 'utf8');
    assert.doesNotMatch(healthSource, /startPeriodicChecks/, 'the dead periodic poller must not return');
  });
});

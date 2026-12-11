'use strict';
// A PROBE IS NOT A VERDICT, and may not stand in for one for ever.
//
// The problem: a red `main` can stay red for hours with the fence never moving, because repeated
// probes return `hold_probe` at newer tips — each stamping `probeAt` so the next run (a NEWER
// tip) probes again — and the aliveness of the red is the one thing nobody ever decides. Two rules close
// that, and ONLY those two:
//
//   (1) A `still_red` probe older than `LAND_PROBE_ESCALATE_MS` (default 900 000 = 15 min)
//       escalates to a FULL gate at the CURRENT tip. The probe decision is `probeApplies`, so
//       "escalates" means exactly `probeApplies → false` → `holdBeforeGate` returns null.
//   (2) At the CURRENT tip — the tip a probe already measured — the gate runs regardless of that
//       probe. This is the pre-existing `probeAt === due.tip` guard, kept and documented: it is
//       what ACCIDENTALLY ends such a stretch (once a probe has stamped `probeAt` at a tip, a
//       later run at that tip has to run the gate).
//   A FRESH probe at a stale tip is still CONSULTED — rule (1) does not regress `probeApplies`
//   (a still-red probe no longer short-circuits the gate, but it is still run).
//
// The decision is PURE (`probeApplies` reads no repository and no implicit clock), so most cases here are
// table tests against a FROZEN clock; the integration cases drive the real `holdBeforeGate` on a scratch
// world with its census and its probe INJECTED, so nothing spawns this repository's suite.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const holdProbe = require('../lib/landing/verifier-hold-probe');
const fenceStatus = require('../lib/landing/fence-status');
const { mkWorld, advanceTarget, cleanup, killChildren, landingDir } = require('./helpers/landing-world')
  .createWorldRegistry();

const MIN = 60000;
const ESCALATE_MS = 900000;
// A frozen clock: rule (1) is an AGE comparison, and a test that measured its own runtime would flake at the
// boundary. Every pure case passes this `now` to `probeApplies` and stamps `holdAt` against it.
const NOW = 1700000000000;
const VALIDATED = 'a'.repeat(40);
const STALE_TIP = 'b'.repeat(40);
const CURRENT_TIP = 'c'.repeat(40);
const K1 = 'test\u0000phase\u0000tests/a.test.js';

// The switch is read from the environment on every call, so a case saves and restores it itself
// (nothing at module scope).
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// A `still_red` probe the fence recorded at `probeAt`, written `ageMs` before the frozen clock — the exact
// state file `fence-status.js#noteFenceObservation` writes on the still_red arm (`probeAt` set, `holdAt` =
// the observation's ms stamp). `ageMs === null` writes no `holdAt` at all (an older writer).
function probeState({ probeAt = STALE_TIP, ageMs = 16 * MIN, holdReason = 'new_failure' } = {}) {
  return {
    validated: VALIDATED,
    tip: probeAt,
    holdReason,
    holdIdentities: [K1],
    probeAt,
    ...(ageMs === null ? {} : { holdAt: NOW - ageMs }),
  };
}

function applies(state, due = DUE_AT_CURRENT) {
  return holdProbe.probeApplies({ state, due, now: NOW });
}

const DUE_AT_CURRENT = { tip: CURRENT_TIP, validated: VALIDATED, target: 'main' };

describe('a probe older than the bound escalates to a full gate at the current tip', () => {
  test('probeApplies is false once the last still_red probe is older than LAND_PROBE_ESCALATE_MS', () => {
    assert.strictEqual(applies(probeState({ ageMs: 16 * MIN })), false,
      '16 min > 15 min: the run must produce a real verdict, not another measurement');
    assert.strictEqual(applies(probeState({ ageMs: ESCALATE_MS })), false,
      'exactly at the bound escalates (>=)');
    assert.strictEqual(applies(probeState({ ageMs: ESCALATE_MS - 1 })), true,
      'one ms before the bound the cheap measurement is still allowed');
    assert.strictEqual(applies(probeState({ ageMs: 1 * MIN })), true,
      'a fresh probe at a stale tip is exactly the optimisation rule (1) must not throw away');
  });

  test('the default bound is 900 000 ms (15 min) in source, read through lib/env-flags.js', async () => {
    await withEnv('LAND_PROBE_ESCALATE_MS', null, () => {
      assert.strictEqual(holdProbe.probeEscalationMs(), ESCALATE_MS, 'the escalation default is in source');
    });
    await withEnv('LAND_PROBE_ESCALATE_MS', '60000', () => {
      assert.strictEqual(holdProbe.probeEscalationMs(), 60000, 'and the flag is honoured per call');
      // With the bound at 1 min, a 2-min-old probe escalates where it did not before.
      assert.strictEqual(applies(probeState({ ageMs: 2 * MIN })), false);
      assert.strictEqual(applies(probeState({ ageMs: 30 * 1000 })), true);
    });
    await withEnv('LAND_PROBE_ESCALATE_MS', '0', () => {
      assert.strictEqual(holdProbe.probeEscalationMs(), 0, 'a literal 0 is "escalate at once"');
      assert.strictEqual(applies(probeState({ ageMs: 1000 })), false);
    });
    assert.strictEqual(process.env.LAND_PROBE_ESCALATE_MS, undefined, 'and the flag is not left set');
  });

  test('probeEscalated needs a probe observation: a gate-written state is never escalated by age', () => {
    // The gate path writes `holdAt` on EVERY observation but sets `probeAt` only on the still_red arm, so
    // an old `holdAt` with no `probeAt` is a GATE observation, not an overdue probe — escalating it would
    // suppress the probe in exactly the repositories the probe optimisation exists for.
    assert.strictEqual(holdProbe.probeEscalated({ holdAt: NOW - 10 * ESCALATE_MS }, NOW), false);
    assert.strictEqual(holdProbe.probeEscalated({ probeAt: STALE_TIP, holdAt: NOW - 10 * ESCALATE_MS }, NOW), true);
    // An unreadable / absent stamp is "no measurement of age", never a fabricated zero — an OLDER state
    // file with no `holdAt` must stay probeable (the deliberate non-escalation).
    assert.strictEqual(holdProbe.probeEscalated({ probeAt: STALE_TIP }, NOW), false);
    assert.strictEqual(holdProbe.probeEscalated({ probeAt: STALE_TIP, holdAt: 'not-a-stamp' }, NOW), false);
    assert.strictEqual(holdProbe.probeEscalated(null, NOW), false);
    // A hand-written ISO string (an older writer) still reads as an age.
    assert.strictEqual(holdProbe.probeEscalated({ probeAt: STALE_TIP, holdAt: new Date(NOW - 2 * ESCALATE_MS).toISOString() }, NOW), true);
    // An old state file with no `holdAt` stays applicable — the regression this rule deliberately avoids.
    assert.strictEqual(applies(probeState({ ageMs: null })), true);
  });

  test('the module reads no raw env flag for the bound', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'verifier-hold-probe.js'), 'utf8');
    assert.ok(!/process\.env\.LAND_PROBE_ESCALATE/.test(source), 'no raw env read');
    assert.match(source, /intFlag\('LAND_PROBE_ESCALATE_MS'/, 'the bound goes through intFlag');
  });
});

describe('at the current tip the full gate runs even when a probe exists for it', () => {
  test('a probe recorded at THE tip being certified never suppresses the gate, however fresh', () => {
    assert.strictEqual(applies(probeState({ probeAt: CURRENT_TIP, ageMs: 1000 })), false,
      'another replay over the same bytes cannot answer a different question');
  });

  test('the same tip is suppressed by probeAt alone, not by the bound (both arms are false)', () => {
    assert.strictEqual(applies(probeState({ probeAt: CURRENT_TIP, ageMs: 1000 })), false);
    assert.strictEqual(applies(probeState({ probeAt: CURRENT_TIP, ageMs: 10 * ESCALATE_MS })), false);
    // …and the other fence/hold guards still dominate as before.
    assert.strictEqual(holdProbe.probeApplies({
      state: { ...probeState({ probeAt: STALE_TIP, ageMs: 1000 }), validated: 'd'.repeat(40) },
      due: DUE_AT_CURRENT, now: NOW,
    }), false, 'a different validated fence is never probed');
    assert.strictEqual(applies({ ...probeState({ probeAt: STALE_TIP, ageMs: 1000 }), holdReason: null }), false,
      'no probe on a non-hold reason');
    assert.strictEqual(applies({ ...probeState({ probeAt: STALE_TIP, ageMs: 1000 }), holdReason: 'load_attributed' }), false,
      'no probe on a load-attributed hold');
    assert.strictEqual(holdProbe.probeApplies({ state: probeState(), due: { ...DUE_AT_CURRENT, tip: null }, now: NOW }), false,
      'and no probe without a candidate tip');
  });
});

describe('a FRESH probe at a stale tip still short-circuits (no regression)', () => {
  test('a stale-tip probe inside the bound is still applicable', () => {
    assert.strictEqual(applies(probeState({ probeAt: STALE_TIP, ageMs: 0 })), true);
    assert.strictEqual(applies(probeState({ probeAt: STALE_TIP, ageMs: ESCALATE_MS - 1 })), true);
    // An unclassified hold keeps its own switch and is probed on the narrower set — the rule (1)
    // bound applies to it identically.
    assert.strictEqual(applies(probeState({ holdReason: 'unclassified_fail', ageMs: 0 })), true);
    assert.strictEqual(applies(probeState({ holdReason: 'unclassified_fail', ageMs: 16 * MIN })), false);
    // With a stale tip and the switch off, nothing probes — rule (1) does not change the kill switch.
    return withEnv('LAND_VERIFIER_HOLD_PROBE', '0', () => {
      assert.strictEqual(applies(probeState({ probeAt: STALE_TIP, ageMs: 0 })), false);
    });
  });
});

// ── the integration path: `holdBeforeGate` is what "escalates to a full gate" means ──────────────────
//
// `holdBeforeGate` is `runVerifier`'s ONE call: it returns NULL only when the caller must run the full
// gate. So an overdue probe and a current-tip probe both "return null" — and so does a fresh stale-tip one: a
// still-red probe is consulted (probeApplies is unchanged) but never stands in for the verdict, so the
// caller runs the gate either way. The census and the probe are both injected
// (`deps.censusProbe`/`deps.holdProbe`), so no test file and no suite runs.

describe('holdBeforeGate: the decision reaches the real call site', () => {
  afterEach(async () => {
    await killChildren();
  });
  after(async () => {
    await cleanup();
  });

  // A scratch world whose `main` moved two commits past `v`. The caller writes the fence observation it
  // wants (`probeAt` = the stale tip for the overdue and fresh cases, the current tip for the current-tip case).
  function worldPast() {
    const world = mkWorld();
    const root = landingDir(world);
    const staleTip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: one landing past V');
    const tip = advanceTarget(world, 'moved2.txt', 'moved2\n', 'main: two landings past V');
    return { world, root, staleTip, tip, ctx: { root, cwd: world.repo } };
  }

  function observe(root, { base, tip, probeAt, ageMs }) {
    return fenceStatus.noteFenceObservation(root, {
      validated: base, tip, verdict: 'FAIL', identities: [K1], advanced: false,
      holdReason: 'new_failure', holdJobId: 'verify-main-probe', holdIdentities: [K1],
      probeAt, now: Date.now() - ageMs,
    });
  }

  const census = { censusProbe: async () => ({ ephemeral: { total: 1000 }, estab: 1 }) };

  test('an overdue probe returns null (the gate runs) and the probe is never consulted', async () => {
    const { world, root, staleTip, tip, ctx } = worldPast();
    observe(root, { base: world.base, tip: staleTip, probeAt: staleTip, ageMs: 16 * MIN });
    const probeCalls = [];
    const result = await holdProbe.holdBeforeGate({
      ctx,
      due: { target: 'main', tip, validated: world.base, config: {} },
      base: world.base,
      jobId: 'verify-main-escalate',
      deps: {
        ...census,
        holdProbe: async (options) => { probeCalls.push(options); return { verdict: 'still_red', failing: [K1], results: [], unprobed: [], keys: [K1], seconds: 0.1, tip: options.due.tip }; },
      },
    });
    assert.strictEqual(result, null, 'the caller must run the FULL gate at the current tip');
    assert.strictEqual(probeCalls.length, 0, 'the overdue probe is not replayed a sixth time');
  });

  test('a fresh probe at a stale tip is still consulted — then the FULL gate runs', async () => {
    const { world, root, staleTip, tip, ctx } = worldPast();
    observe(root, { base: world.base, tip: staleTip, probeAt: staleTip, ageMs: 1000 });
    const probeCalls = [];
    const result = await holdProbe.holdBeforeGate({
      ctx,
      due: { target: 'main', tip, validated: world.base, config: {} },
      base: world.base,
      jobId: 'verify-main-steady',
      deps: {
        ...census,
        holdProbe: async (options) => {
          probeCalls.push(options);
          return { verdict: 'still_red', failing: [K1], results: [], unprobed: [], keys: [K1], seconds: 0.1, tip: staleTip };
        },
      },
    });
    assert.strictEqual(probeCalls.length, 1, 'the fresh stale-tip probe still runs (probeApplies is unchanged)');
    assert.strictEqual(result, null, 'a still-red probe never stands in for the verdict — the caller runs the gate');
  });

  test('a probe recorded at the CURRENT tip returns null (the gate runs) even when it is fresh', async () => {
    const { world, root, tip, ctx } = worldPast();
    observe(root, { base: world.base, tip, probeAt: tip, ageMs: 1000 });
    const probeCalls = [];
    const result = await holdProbe.holdBeforeGate({
      ctx,
      due: { target: 'main', tip, validated: world.base, config: {} },
      base: world.base,
      jobId: 'verify-main-at-tip',
      deps: {
        ...census,
        holdProbe: async (options) => { probeCalls.push(options); return { verdict: 'still_red', failing: [K1], results: [], unprobed: [], keys: [K1], seconds: 0.1, tip }; },
      },
    });
    assert.strictEqual(result, null, 'the full gate runs at the tip regardless of the prior probe');
    assert.strictEqual(probeCalls.length, 0, 'and the probe is not replayed over the same bytes');
  });
});

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// The probe that should have existed before any of today's freezes were "fixed". Each freeze was
// the server and the client disagreeing about the same fact with nothing detecting it; these tests
// pin that the disagreement is named precisely, that a mid-handshake unknown is not slandered as a
// divergence, and that "locked but agreeing" is reported as a DIFFERENT condition than
// "locked and disagreeing" — because those two point at different bugs.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { diffTerminalAuthority } = require('../lib/terminal-authority-divergence');
const { createWedgeConsecutiveTracker } = require('../lib/wedge-consecutive-tracker');

function server(overrides = {}) {
  return {
    leaseOwnerClientId: 'client-a',
    ownerGeneration: 4,
    measurementId: 7,
    cols: 193,
    rows: 44,
    activationEpoch: 2,
    activationPhase: 'ready',
    ptyAlive: true,
    ...overrides,
  };
}

function client(overrides = {}) {
  return {
    clientId: 'client-a',
    believesOwnsLease: true,
    ownerGeneration: 4,
    measurementId: 7,
    cols: 193,
    rows: 44,
    activationEpoch: 2,
    activationPhase: 'ready',
    inputEnabled: true,
    ...overrides,
  };
}

test('agreement produces no divergence and no wedge', () => {
  const out = diffTerminalAuthority(server(), client());
  assert.deepEqual(out.divergences, []);
  assert.equal(out.wedged, false);
  assert.equal(out.lockedWithoutDivergence, false);
});

test('a stale lease generation is named with both values', () => {
  const out = diffTerminalAuthority(server({ ownerGeneration: 0 }), client({ ownerGeneration: 3 }));
  assert.deepEqual(out.divergences.find((d) => d.field === 'ownerGeneration'),
    { field: 'ownerGeneration', server: 0, client: 3 });
});

// The exact live signature: the lease was revoked, so the server had no owner,
// while the client went on believing it owned generation 3 and had every claim fenced.
test('believing you own a lease nobody holds is reported as no-owner', () => {
  const out = diffTerminalAuthority(
    server({ leaseOwnerClientId: null, ownerGeneration: 0 }),
    client({ ownerGeneration: 3, inputEnabled: false }),
  );
  assert.deepEqual(out.divergences.find((d) => d.field === 'leaseOwner'),
    { field: 'leaseOwner', server: 'no-owner', client: 'believes-owner' });
  assert.equal(out.wedged, true, 'input closed on a live PTY with an ownership disagreement');
});

test('believing you own a lease another client holds is reported as other-client', () => {
  const out = diffTerminalAuthority(server({ leaseOwnerClientId: 'client-b' }), client());
  assert.deepEqual(out.divergences.find((d) => d.field === 'leaseOwner'),
    { field: 'leaseOwner', server: 'other-client', client: 'believes-owner' });
});

test('a client that does not claim ownership is not accused of divergence', () => {
  const out = diffTerminalAuthority(
    server({ leaseOwnerClientId: 'client-b' }),
    client({ believesOwnsLease: false }),
  );
  assert.equal(out.divergences.some((d) => d.field === 'leaseOwner'), false);
});

test('a grid disagreement is named — the 41 vs 39 rows flap signature', () => {
  const out = diffTerminalAuthority(server({ rows: 41 }), client({ rows: 39 }));
  assert.deepEqual(out.divergences, [{ field: 'rows', server: 41, client: 39 }]);
});

test('an activation phase disagreement is named — the buffered-keyframe signature', () => {
  const out = diffTerminalAuthority(
    server({ activationPhase: 'awaiting-live' }),
    client({ activationPhase: 'awaiting-history', inputEnabled: false }),
  );
  assert.deepEqual(out.divergences,
    [{ field: 'activationPhase', server: 'awaiting-live', client: 'awaiting-history' }]);
  assert.equal(out.wedged, true);
});

test('unknown values on either side are not divergences', () => {
  const out = diffTerminalAuthority(
    server({ measurementId: null, cols: undefined }),
    client({ measurementId: 9, cols: 100 }),
  );
  assert.deepEqual(out.divergences, [], 'a client that has not measured yet is not wrong');
});

test('locked while both sides agree is reported as its own condition', () => {
  const out = diffTerminalAuthority(server(), client({ inputEnabled: false }));
  assert.equal(out.wedged, false);
  assert.equal(out.lockedWithoutDivergence, true,
    'both sides agree and the gate still refuses — that points at admission rules, not reconciliation');
});

test('a dead PTY is never called a wedge', () => {
  const out = diffTerminalAuthority(
    server({ ptyAlive: false, leaseOwnerClientId: null }),
    client({ inputEnabled: false, ownerGeneration: 3 }),
  );
  assert.equal(out.wedged, false);
  assert.equal(out.lockedWithoutDivergence, false);
});

test('divergence is reported even while input still works, so drift is visible before a freeze', () => {
  const out = diffTerminalAuthority(server({ ownerGeneration: 5 }), client({ ownerGeneration: 4 }));
  assert.equal(out.divergences.length, 1);
  assert.equal(out.wedged, false, 'not a wedge yet');
  assert.deepEqual(out.fields, ['ownerGeneration'], 'but the drift is already named');
});

// Wiring pins: a probe nobody calls is worse than no probe, because it looks like coverage.
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const clientDiagHandlerSrc = fs.readFileSync(
  path.join(root, 'lib', 'client-diag-handler.js'),
  'utf8',
);
const html = readDashboardClientSource(path.join(__dirname, '..'));

test('the server joins the client report against its own truth', () => {
  assert.match(serverSrc, /diffTerminalAuthority/, 'server must run the diff');
  const handler = serverSrc.slice(
    serverSrc.indexOf('function _recordTerminalAuthorityReport'),
    serverSrc.indexOf('function handleClientDiag'),
  );
  // Server truth must come from the server's own state, never echo the client's numbers.
  assert.match(handler, /_geometryLease\(session, sessionId\)/, 'aggregate lease truth');
  assert.match(handler, /const record = null;/, 'retired activation epochs cannot re-enter authority truth');
  assert.match(handler, /_ptyCols/, 'grid truth');
  assert.match(handler, /terminal-authority-divergence/, 'and it must be recorded');
});

test('the client-diag router dispatches the authority event to the join', () => {
  assert.match(clientDiagHandlerSrc, /event === 'terminal-authority'/);
  assert.match(clientDiagHandlerSrc, /recordAuthority\(ws, session, msg\.id, msg\.details\)/);

  const wiringIdx = serverSrc.indexOf('const _clientDiagHandler = createClientDiagHandler({');
  const wiring = serverSrc.slice(wiringIdx, wiringIdx + 600);
  assert.match(wiring, /recordAuthority: _recordTerminalAuthorityReport/);
  assert.match(serverSrc, /function handleClientDiag\(ws, msg\) \{ return _clientDiagHandler\(ws, msg\); \}/);
});

test('the client reports on the slow sweep AND immediately when input closes', () => {
  // _runReadinessHonestyMonitor was decomposed into named observers.
  assert.match(html, /function _sweepVisibleSessionReadinessAndPaint[\s\S]*?_reportTerminalAuthority\(s, now, false\)/,
    'steady-state drift must be visible before a freeze');
  const sync = html.slice(
    html.indexOf('function _syncTerminalInputOwnership'),
    html.indexOf('function _retryTerminalActivationHandoff'),
  );
  assert.match(sync, /_reportTerminalAuthority\(s, Date\.now\(\), true\)/,
    'the instant input closes is the one snapshot that must not be missed');
});

// Regression: a probe that called a perfectly healthy SECONDARY viewer 'wedged' would cry wolf.
// CTM renders secondaries at their own width via a pushed snapshot, precisely so their resizes do
// not move the shared PTY — so a secondary's measurement and grid differing from the lease is
// normal, not divergence. A probe that cries wolf on every healthy multi-viewer session is worse
// than no probe: the next person debugging a real freeze learns to ignore it.
test('a secondary viewer is not slandered for running at its own measurement and grid', () => {
  const out = diffTerminalAuthority(
    server({ leaseOwnerClientId: 'client-b', ownerGeneration: 3, measurementId: 3, cols: 126, rows: 44 }),
    client({ believesOwnsLease: false, ownerGeneration: 1, measurementId: 0, cols: 97, rows: 39, inputEnabled: false }),
  );
  assert.deepEqual(out.divergences, [], 'lease and PTY facts are not comparable for a non-owner');
  assert.equal(out.wedged, false);
  assert.equal(out.lockedWithoutDivergence, true,
    'it is still locked — but that points at admission rules, not at reconciliation');
});

test('the owner IS held to the lease and PTY facts', () => {
  const out = diffTerminalAuthority(
    server({ leaseOwnerClientId: 'client-a', measurementId: 3, rows: 44 }),
    client({ clientId: 'client-a', measurementId: 0, rows: 39, inputEnabled: false }),
  );
  assert.deepEqual(out.fields.sort(), ['measurementId', 'rows']);
  assert.equal(out.wedged, true);
});

test('a non-owner that wrongly believes it owns the lease is still caught', () => {
  const out = diffTerminalAuthority(
    server({ leaseOwnerClientId: 'client-b', ownerGeneration: 5 }),
    client({ believesOwnsLease: true, ownerGeneration: 3, inputEnabled: false }),
  );
  assert.ok(out.fields.includes('leaseOwner'), 'the false ownership belief is the finding');
  assert.ok(out.fields.includes('ownerGeneration'), 'and its stale generation is comparable');
  assert.equal(out.wedged, true);
});

test('activation state is compared for every client, owner or not', () => {
  const out = diffTerminalAuthority(
    server({ leaseOwnerClientId: 'client-b', activationPhase: 'ready' }),
    client({ believesOwnsLease: false, activationPhase: 'awaiting-live-frame', inputEnabled: false }),
  );
  // Reported using the normalized phase name — 'awaiting-live-frame' is the client's spelling of
  // the server's 'awaiting-live', so the alias is collapsed before comparison.
  assert.deepEqual(out.divergences,
    [{ field: 'activationPhase', server: 'ready', client: 'awaiting-live' }],
    'the activation record is per-client, so it is always comparable');
});

// ROOT CAUSE regression. A rejected geometry claim used to be a dead end: the server refused it
// without reporting the current ownerGeneration, and the client had no handler for the message at
// all, so it re-claimed with the same wrong generation forever while terminal input — which
// requires holding the lease — stayed denied. Live evidence: ownerGeneration server 7 vs
// client 0, activationEpoch server 3 vs client 7.
test('a geometry fence refusal carries the current ownerGeneration', () => {
  const ack = serverSrc.slice(
    serverSrc.indexOf('function _sendTerminalGeometryFenceAck'),
    serverSrc.indexOf('function handleResize'),
  );
  assert.match(ack, /const lease = _geometryLease\(fencedSession, id\)/);
  assert.match(ack, /ownerGeneration: Number\(lease\?\.ownerGeneration \|\| 0\)/,
    'a refusal that teaches nothing leaves the client unable to ever converge');
});

test('the client handles the fence refusal, absorbs the truth, and re-claims', () => {
  assert.match(html, /case 'terminal-geometry-fenced': _onTerminalGeometryFenced\(msg\); break;/,
    'the message was previously sent and silently dropped');
  const handler = html.slice(
    html.indexOf('function _onTerminalGeometryFenced'),
    html.indexOf('function _onTerminalGeometryOwnerRevoked'),
  );
  assert.match(handler, /!Number\.isFinite\(reported\) \|\| reported < 0/,
    'zero means nobody holds the lease and is a real answer');
  assert.match(handler, /_sendTerminalGeometryClaimV2\(s, id, 'activation'\)/, 'and it must re-claim');
  assert.match(handler, /_geometryFenceReclaimAt/, 'bounded so a standoff cannot become a storm');
});

// The two sides spell the same phase differently — server 'awaiting-live', client
// PHASES.AWAITING_LIVE = 'awaiting-live-frame'. On this probe's first live run that alias accounted
// for most findings and buried the one that mattered (ownerGeneration 7 vs 0).
test('the awaiting-live phase alias is not reported as a divergence', () => {
  const out = diffTerminalAuthority(
    server({ activationPhase: 'awaiting-live' }),
    client({ activationPhase: 'awaiting-live-frame', inputEnabled: false }),
  );
  assert.deepEqual(out.divergences, [], 'same phase, different spelling');
  assert.equal(out.lockedWithoutDivergence, true, 'still locked, but the sides agree');
});

test('a genuinely different phase is still reported', () => {
  const out = diffTerminalAuthority(
    server({ activationPhase: 'ready' }),
    client({ activationPhase: 'awaiting-live-frame' }),
  );
  assert.deepEqual(out.divergences,
    [{ field: 'activationPhase', server: 'ready', client: 'awaiting-live' }]);
});


// ─────────────────────────────────────────────────────────────────────────────────────────────
// Server DURATION authority. `wedged:true` above is diagnosed precisely but the earlier
// tracker reset its run to zero on ANY single non-actionable observation -- a stream alternating
// wedged=true / lockedWithoutDivergence-agreeing never reached 3-consecutive (live
// evidence: a session stayed input-locked for many minutes while the server logged divergence
// rows the whole time and never remediated).
// lib/wedge-consecutive-tracker.js now exposes
//   observe(clientId, sessionId, { actionable, lockedSinceMs, now }) -> { fire, tier }
// -- a non-actionable report ends the run ONLY on true recovery (actionable:false AND
// lockedSinceMs:0); `tier` escalates by DURATION (15s/60s/180s) so a probe arriving with a
// multi-minute lockedSinceMs fires immediately instead of waiting for three consecutive reports.
// lib/activation-reseed-actor.js gained `bypassBudget` so a tier-2 wedge is not silently
// starved behind a budget a rejection storm already spent.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('a non-actionable, non-locked report resets the consecutive run (true recovery)', () => {
  let now = 0;
  const tracker = createWedgeConsecutiveTracker({ now: () => now });
  const sequence = [true, true, false, true, true];
  const fires = sequence.map((actionable) => {
    const result = tracker.observe('client-a', 'sess-1', { actionable, lockedSinceMs: 0, now });
    now += 5000;
    return result.fire;
  });
  assert.deepEqual(fires, [false, false, false, false, false],
    'the true-recovery report in the middle means neither run of two ever reaches three consecutive');
});

test('three consecutive reports under 10s apart do not fire until the span reaches 10s (legacy path unchanged)', () => {
  let now = 0;
  const tracker = createWedgeConsecutiveTracker({ now: () => now });
  now = 0; tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); // count 1, firstAt 0
  now = 3000; tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); // count 2, span 3000
  now = 9900;
  const third = tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); // count 3, span 9900 < 10000
  assert.equal(third.fire, false, 'count reached 3 but the span requirement (>=10s) is not yet met');
  now = 10500;
  const fourth = tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); // count 4, span 10500 >= 10000
  assert.equal(fourth.fire, true, 'fires as soon as the span condition is also satisfied');
  assert.equal(fourth.tier, 1, 'a legacy-only fire (zero duration reads) is still reported as the minimum firing tier');
});

// An alternating actionable / (non-actionable-but-still-locked) stream
// must fire, because the OLD tracker deleted the run on ANY non-actionable report.
test('red-first: base tracker logic never fires on an alternating actionable/agreeing-locked stream (the 26-min hole); the new tracker does', () => {
  // RED: base's `observe(clientId, sessionId, actionable) -> boolean` (git-blame: this module
  // before the fix) deleted the run on ANY actionable:false observation, reproduced verbatim here
  // so the RED proof does not depend on git history staying reachable in CI.
  function baseObserve(state, key, actionable, t, requiredConsecutive, minSpanMs) {
    if (!actionable) { state.delete(key); return false; }
    let entry = state.get(key);
    if (!entry) { entry = { count: 0, firstAt: t }; state.set(key, entry); }
    entry.count += 1;
    const fires = entry.count >= requiredConsecutive && (t - entry.firstAt) >= minSpanMs;
    if (fires) state.delete(key);
    return fires;
  }
  const baseState = new Map();
  let now = 0;
  let baseFired = false;
  for (let i = 0; i < 40; i += 1) {
    const actionable = i % 2 === 0; // alternating true / (false, but still locked)
    baseFired = baseObserve(baseState, 'client-a:sess-1', actionable, now, 3, 10000) || baseFired;
    now += 5000;
  }
  assert.equal(baseFired, false, 'RED proof: base never fires on an alternating stream, however long it runs (200s here)');

  // GREEN: the new tracker, fed the SAME alternating actionable stream, but with a nonzero
  // lockedSinceMs on the "non-actionable" reports (the incident shape: the client agrees input
  // is locked even on a report the caller's actionable predicate does not currently name wedged).
  now = 0;
  const tracker = createWedgeConsecutiveTracker({ now: () => now });
  let fired = false;
  let firstFireAt = null;
  for (let i = 0; i < 5; i += 1) {
    const actionable = i % 2 === 0;
    const lockedSinceMs = now + 1; // still locked even on the "agreeing" (non-actionable) reports
    const result = tracker.observe('client-a', 'sess-1', { actionable, lockedSinceMs, now });
    if (result.fire && !fired) { fired = true; firstFireAt = now; }
    now += 5000;
  }
  assert.equal(fired, true, 'GREEN: the alternating stream fires -- it is no longer reset by the non-actionable half');
  assert.ok(firstFireAt <= 20000, `must fire within 20s of stream time (fired at ${firstFireAt}ms)`);
});

// Replay of the incident. Probes every 5s, actionable throughout, lockedSinceMs growing
// 0 -> minutes, exactly like the client-reported lockedMs of a wedged session.
test('incident replay retains bounded diagnostic tier cadence without invoking recovery actors', () => {
  let now = 0;
  const tracker = createWedgeConsecutiveTracker({ now: () => now });
  const fires = [];
  const totalSteps = 40; // 40 * 5s = 200s, past the 180s tier-3 threshold
  for (let i = 0; i <= totalSteps; i += 1) {
    const lockedSinceMs = now; // locked since the run started
    const result = tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs, now });
    if (result.fire) {
      fires.push({ at: now, tier: result.tier });
    }
    now += 5000;
  }
  const tier1Fire = fires.find((f) => f.tier >= 1);
  const tier2Fire = fires.find((f) => f.tier >= 2);
  const tier3Fire = fires.find((f) => f.tier >= 3);
  assert.ok(tier1Fire && tier1Fire.at <= 15000, `tier 1 must fire by ~15s (fired at ${tier1Fire && tier1Fire.at})`);
  assert.ok(tier2Fire && tier2Fire.at <= 65000, `tier 2 must fire by ~60s (fired at ${tier2Fire && tier2Fire.at})`);
  assert.ok(tier3Fire && tier3Fire.at <= 185000, `tier 3 must fire by ~180s (fired at ${tier3Fire && tier3Fire.at})`);

  // Re-arm cadence: a persisting wedge must not fire on every single 5s report once at its
  // ceiling tier -- only every 30s (or on a tier increase, which cannot happen once at tier 3).
  const tier3Fires = fires.filter((f) => f.tier >= 3);
  for (let i = 1; i < tier3Fires.length; i += 1) {
    const gap = tier3Fires[i].at - tier3Fires[i - 1].at;
    assert.ok(gap >= 30000, `tier-3 re-fires must be >=30s apart, got ${gap}ms`);
  }
});

test('true recovery (actionable:false, lockedSinceMs:0) ends the run; a subsequent wedge starts fresh', () => {
  let now = 0;
  const tracker = createWedgeConsecutiveTracker({ now: () => now });
  tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); now += 5000;
  tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); now += 5000;
  const recovered = tracker.observe('client-a', 'sess-1', { actionable: false, lockedSinceMs: 0, now });
  assert.equal(recovered.fire, false);
  now += 5000;
  // A fresh wedge starts a NEW run -- it must not benefit from the count the recovered run had.
  const r1 = tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); now += 5000;
  const r2 = tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now }); now += 4900;
  assert.equal(r1.fire, false);
  assert.equal(r2.fire, false, 'span since the FRESH firstAt is only just under 10s -- not yet 3-over-10s');
});

test('a run that persists after firing does not delete its state -- it re-arms rather than restarting from zero', () => {
  let now = 0;
  const tracker = createWedgeConsecutiveTracker({ now: () => now });
  for (let i = 0; i < 3; i += 1) {
    tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now });
    now += 5000;
  }
  const peekAfterFirstFire = tracker.peek('client-a', 'sess-1');
  assert.ok(peekAfterFirstFire, 'the OLD tracker deleted the entry on fire -- the new one must not, so a repeat wedge can escalate');
  assert.ok(peekAfterFirstFire.count >= 3);
});

test('flag off still tracks the consecutive run without dispatching convergence', () => {
  // Mirrors server.js's gating shape exactly: `if (wedgeObservation.fire && CTM_WEDGE_RECONCILE_ENABLED)`.
  let now = 1_000_000;
  const tracker = createWedgeConsecutiveTracker({ now: () => now });
  const wedgeReconcileEnabled = false; // require('./lib/env-flags').boolFlag('CTM_WEDGE_RECONCILE', ...) === false
  let triggerCalls = 0;
  let lastFired = false;
  for (let i = 0; i < 3; i += 1) {
    const result = tracker.observe('client-a', 'sess-1', { actionable: true, lockedSinceMs: 0, now });
    lastFired = result.fire;
    if (result.fire && wedgeReconcileEnabled) triggerCalls += 1;
    now += 5000;
  }
  assert.equal(lastFired, true, 'the counter logic is always exercised, flag or no flag');
  assert.equal(triggerCalls, 0, 'convergence is never invoked while the flag is off');
});

// Since two fixes were merged, the detector's consumer is now
// the attachment reconciler dispatch. The 3-consecutive tracker is NOT deleted -- it still
// observes every report and owns the duration/tier reads that ride into the reconciler's rung --
// but its `fire` gate no longer decides when remediation happens; the reconciler's episode clock
// does. This pin therefore requires BOTH: the tracker observation and the reconciler dispatch.
test('no-blind-detector scan: the wedge observation has a non-record consumer -- tracker observed, reconciler dispatched', () => {  const fn = serverSrc.slice(
    serverSrc.indexOf('function _recordTerminalAuthorityReport'),
    serverSrc.indexOf('function handleClientDiag'),
  );
  assert.match(fn, /_authorityReportReconcilerDispatch\(\{/,
    'the verdict must be run through the reconciler dispatch, not just recorded');
  assert.match(fn, /_wedgeConsecutiveTracker\.observe\(clientIdStr, sessionId, \{/,
    'the tracker must still observe every report -- it owns the duration/tier reads');
  assert.ok(/actionable:\s*!remediationDeferred && computeWedgeActionable\(details\)/.test(fn),
    'the actionable predicate stays a direct client read once activation is no longer in flight');
  assert.match(fn, /wedgeObservation,\s*lockedSinceMs/,
    'the observation and locked duration must reach the reconciler dispatch');
  assert.match(fn, /wedgeAgeMs:\s*_wedgeAgeMs,/,
    'the dispatch call must carry the divergence-clock age the reconciler needs');
});

// An earlier fix established that
// lockedWithoutDivergence needed the same treatment as wedged. Neither that fix nor the reconciler dispatch touches how
// `verdict` is computed or reported, so the diagnostic-payload shape this pin cares about is
// unchanged.
test('the terminal-authority-divergence diagnostic still carries readOnly for observability', () => {
  const fn = serverSrc.slice(
    serverSrc.indexOf('function _recordTerminalAuthorityReport'),
    serverSrc.indexOf('function handleClientDiag'),
  );
  // readOnly is now the SERVER's own verdict (derived via validateGeometryInputAuthority), with the client's
  // self-report kept alongside as clientReadOnly for observability.
  assert.match(fn, /readOnly:\s*!validateGeometryInputAuthority\(lease,\s*\{/,
    'readOnly must be the server-derived verdict on the terminal-authority-divergence diagnostic');
  assert.match(fn, /clientReadOnly:\s*details\.readOnly\s*===\s*true,/,
    "the client's self-reported readOnly must still be persisted, as clientReadOnly, for observability");
  // Post-extraction: the direct-read predicate lives in lib/wedge-remediation-precondition.js.
  assert.ok(/actionable:\s*!remediationDeferred && computeWedgeActionable\(details\)/.test(fn),
    'server.js must feed the tracker the lib predicate, not a verdict-derived boolean');
  {
    const libSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'wedge-remediation-precondition.js'), 'utf8');
    assert.match(libSrc, /details\.inputEnabled === false\s*\n\s*&& details\.ptyAlive !== false\s*\n\s*&& details\.readOnly !== true\s*\n\s*&& blockerStr !== 'provider_prompt_unverified'\s*\n\s*&& blockerStr !== 'read_only';/,
      'actionable must be the direct client-report predicate, excluding both designed-refusal blockers');
  }
  assert.match(fn, /const lockedSinceMs = Number\(details\.lockedSinceMs\) \|\| 0;/,
    'lockedSinceMs must default to 0 for an old/mixed-version client that has not sent it yet');
  assert.ok(/_wedgeConsecutiveTracker\.observe\(clientIdStr, sessionId, \{\s*\n\s*actionable:\s*!remediationDeferred && computeWedgeActionable\(details\), lockedSinceMs, now: remediationNow,/.test(fn),
    'the tracker call site must defer live activation and otherwise receive the predicate and duration');
  assert.match(fn, /lockedSinceMs,\s*\n\s*\}\);\s*\n\}/,
    'the persisted terminal-authority-divergence row must carry lockedSinceMs');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The client's periodic `terminal-authority` report must carry the route facts so a
// `blocker=route_unavailable` wedge (observed evidence: a Codex session input-locked
// 4h45m after an unattended agent restart, the reconciler logging step=wedge-observed on every
// report with no rung for that shape) is attributable from the server log: which of the two
// route proofs is missing (routeConfirmed vs routeBootstrapped), under which socketGeneration,
// whether a bootstrap attempt is pending/retryable, and whether a reset-ack burned the
// reclaim key while hidden / a claim is outstanding. Telemetry only — no policy change.
// Executable harness: `_reportTerminalAuthority` is lifted from the REAL runtime-13.js and run
// in a vm sandbox with a `send` spy, the same function-slice pattern as
// tests/terminal-input-readiness-beacon-queue.test.js.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const runtime13Src = fs.readFileSync(
  path.join(root, 'public', 'js', 'terminal', 'runtime-13.js'),
  'utf8',
);

function makeAuthorityReportHarness({
  ownership = null,
  socketGeneration = 9,
  session = {},
} = {}) {
  const sent = [];
  const reportSource = extractFunctionSource(runtime13Src, '_reportTerminalAuthority', {
    kind: 'function',
    sourcePath: path.join(root, 'public', 'js', 'terminal', 'runtime-13.js'),
  }).text;
  const harnessSession = {
    _id: 'sess-probe',
    term: { cols: 193, rows: 44 },
    _terminalInputOwnership: ownership,
    ...session,
  };
  const context = {
    Number, String,
    // Fence helper: reports the snapshot's ownerGeneration/measurement the probe reads.
    _sessionGeometrySnapshot: () => ({ ownerGeneration: 0, measurement: null }),
    _isSessionInputLocked: () => ownership ? ownership.rawTerminalInputEnabled !== true : false,
    _terminalReadOnlyActivationProjection: () => false,
    isSessionVisibleInSplit: () => true,
    document: { visibilityState: 'visible' },
    state: {
      _socketGeneration: socketGeneration,
      activeTab: harnessSession._id,
      ws: { readyState: 1 },
    },
    TERMINAL_AUTHORITY_REPORT_MS: 5000,
    _terminalAuthorityJitterMs: () => 0,
    send(message) { sent.push(message); return true; },
  };
  vm.createContext(context);
  vm.runInContext(`${reportSource}\nthis.report = _reportTerminalAuthority;`, context);
  return { context, sent, session: harnessSession };
}

test('the terminal-authority probe carries routeLive, socketGeneration, bootstrapAttempt, resetReclaimKey, and awaitingClaim', () => {
  const { context, sent, session } = makeAuthorityReportHarness({
    ownership: {
      rawTerminalInputEnabled: false,
      blockerCode: 'route_unavailable',
      // The additive route facts runtime-12.js's `_terminalInputOwnershipForSession` now returns.
      routeLive: false,
      routeConfirmed: false,
      routeBootstrapped: false,
      socketGeneration: 9,
    },
    socketGeneration: 9,
    session: {
      // A bootstrap attempt was made on an older socket generation and failed retryably.
      _terminalBootstrapRequestSocketGeneration: 4,
      _terminalBootstrapSocketGeneration: 4,
      _terminalRouteBootstrapSocketGeneration: 0,
      _terminalBootstrapAttemptTimer: { _fake: true },
      _terminalBootstrapRetryable: true,
      _terminalBootstrapFailureReason: 'bootstrap-failed',
      _terminalBootstrapRearmAt: 12345,
      // A reset-ack burned the reclaim key while hidden, and no claim is outstanding.
      _terminalGeometryResetReclaimKeyV2: 'reset-key-7',
      _terminalGeometryClaimAwaitingV2: null,
    },
  });
  context.report(session, 0, true);
  assert.equal(sent.length, 1, 'a forced report must send exactly one client-diag message');
  const message = sent[0];
  assert.equal(message.type, 'client-diag');
  assert.equal(message.id, 'sess-probe');
  assert.equal(message.event, 'terminal-authority');
  const details = message.details;
  assert.equal(details.blocker, 'route_unavailable');
  // Field-by-field (not deepEqual): `details` is built inside the vm context, so cross-realm
  // prototypes make a strict deepEqual against a host literal fail with "same structure but
  // not reference-equal" (same workaround documented in tests/viewer-roles-no-primary.test.js).
  assert.equal(typeof details.bootstrapAttempt, 'object');
  assert.equal(details.bootstrapAttempt.requestSocketGeneration, 4);
  assert.equal(details.bootstrapAttempt.attemptSocketGeneration, 4);
  assert.equal(details.bootstrapAttempt.routeSocketGeneration, 0);
  assert.equal(details.bootstrapAttempt.pending, true);
  assert.equal(details.bootstrapAttempt.retryable, true);
  assert.equal(details.bootstrapAttempt.failureReason, 'bootstrap-failed');
  assert.equal(details.bootstrapAttempt.rearmAt, 12345);
  assert.equal(details.routeLive, false);
  assert.equal(details.routeConfirmed, false);
  assert.equal(details.routeBootstrapped, false);
  assert.equal(details.socketGeneration, 9);
  assert.equal(details.resetReclaimKey, 'reset-key-7');
  assert.equal(details.awaitingClaim, false);
  assert.equal(details.hidden, false);
});

test('a live route and an outstanding claim report true without changing blocker or inputEnabled truth', () => {
  const { context, sent, session } = makeAuthorityReportHarness({
    ownership: {
      rawTerminalInputEnabled: true,
      blockerCode: null,
      routeLive: true,
      routeConfirmed: true,
      routeBootstrapped: false,
      socketGeneration: 11,
    },
    socketGeneration: 11,
    session: {
      _terminalGeometryResetReclaimKeyV2: null,
      _terminalGeometryClaimAwaitingV2: { claim: 'in-flight' },
    },
  });
  context.report(session, 0, true);
  const details = sent[0].details;
  assert.equal(details.inputEnabled, true);
  assert.equal(details.blocker, '');
  assert.equal(details.routeLive, true);
  assert.equal(details.routeConfirmed, true);
  assert.equal(details.routeBootstrapped, false);
  assert.equal(details.socketGeneration, 11);
  assert.equal(typeof details.bootstrapAttempt, 'object');
  assert.equal(details.bootstrapAttempt.requestSocketGeneration, 0);
  assert.equal(details.bootstrapAttempt.attemptSocketGeneration, 0);
  assert.equal(details.bootstrapAttempt.routeSocketGeneration, 0);
  assert.equal(details.bootstrapAttempt.pending, false);
  assert.equal(details.bootstrapAttempt.retryable, false);
  assert.equal(details.bootstrapAttempt.failureReason, '');
  assert.equal(details.bootstrapAttempt.rearmAt, 0);
  assert.equal(details.resetReclaimKey, null);
  assert.equal(details.awaitingClaim, true);
});

// Without an ownership object (mixed-version edge the probe already tolerates via `?`), the
// route facts degrade to null rather than throwing -- the probe must never suppress the rest
// of the report.
test('a missing ownership object reports null route facts, not a thrown probe', () => {
  const { context, sent, session } = makeAuthorityReportHarness({ ownership: null });
  context.report(session, 0, true);
  assert.equal(sent.length, 1);
  const details = sent[0].details;
  assert.equal(details.routeLive, null);
  assert.equal(details.routeConfirmed, null);
  assert.equal(details.routeBootstrapped, null);
  assert.equal(details.socketGeneration, 9);
  assert.equal(details.inputEnabled, true, 'pre-existing default for a missing ownership object');
});

// ── coverTruth on the cover-over-content report ──────────────────
// The live incident left the full-cover overlay mounted over a ready session for ~11 min and the
// durable row recorded only gates=[]. _coverTruthSnapshot names the three candidate holders
// (storeLifecycle null/'active' while an overlay is mounted; storeLifecycle 'resume-blocked';
// lastDismiss null or older than the cover) plus the duplicate-container count. It is a
// client-side snapshot only: no endpoint, no new flag.
const runtime03Src = fs.readFileSync(
  path.join(root, 'public', 'js', 'terminal', 'runtime-03.js'),
  'utf8',
);
const coverTruthSnapshotSrc = extractFunctionSource(runtime03Src, '_coverTruthSnapshot', {
  kind: 'function',
  sourcePath: path.join(root, 'public', 'js', 'terminal', 'runtime-03.js'),
}).text;

function makeCoverTruthHarness({
  storeLifecycle = 'resume-blocked',
  containers = 2,
  overlaysPerContainer = [1, 0],
  labelText = 'Resuming your session… please wait while the provider replays history',
  resumeState = { state: 'live', dismissBlocked: true },
  session = {},
  documentAvailable = true,
  cssEscape = (value) => String(value),
} = {}) {
  const snapshotSource = coverTruthSnapshotSrc;
  const queried = [];
  const elements = Array.from({ length: containers }, (_, index) => ({
    overlayCount: overlaysPerContainer[index] || 0,
    querySelectorAll(selector) {
      assert.equal(selector, ':scope > .snapshot-loading-overlay', 'the overlay count is scoped to the container');
      return Array.from({ length: this.overlayCount }, () => ({}));
    },
  }));
  const context = {
    Number, String, Array, Boolean,
    _presentationStore: { getSessionState: (id) => ({ id, lifecycle: storeLifecycle }) },
    _resumeStateForSession: () => resumeState,
  };
  if (documentAvailable) {
    context.document = {
      querySelectorAll(selector) {
        queried.push(selector);
        return elements;
      },
    };
  }
  if (cssEscape) context.CSS = { escape: cssEscape };
  vm.createContext(context);
  vm.runInContext(`${snapshotSource}\nthis.snapshot = _coverTruthSnapshot;`, context);
  return { context, session, queried };
}

test('coverTruth carries every expected key, counts containers and overlays, and passes lastDismiss through', () => {
  const lastDismiss = { authority: 'reconcile', exit: 'vetoed-dismiss-blocked', lifecycle: 'loading', at: 1770000000000 };
  const harnessSession = {
    _id: 's1',
    resumeLoading: true,
    _restoreDeferred: true,
    _restoreResuming: false,
    _restoreStarting: 1,
    _terminalBootstrapPending: true,
    container: { querySelector: () => ({ textContent: 'x'.repeat(80) }) },
    _lastOverlayDismiss: lastDismiss,
  };
  const { context, queried } = makeCoverTruthHarness({ session: harnessSession });
  const snapshot = context.snapshot(harnessSession);

  assert.deepEqual(Object.keys(snapshot).sort(), [
    'bootstrapPending', 'labelHead', 'lastDismiss', 'overlaysInDom', 'restoreFlags',
    'rsDismissBlocked', 'rsState', 'storeLifecycle', 'termContainers',
  ], 'every expected key must be present');
  assert.equal(snapshot.storeLifecycle, 'resume-blocked', 'the shared resume-blocked shell');
  assert.equal(snapshot.termContainers, 2, 'a duplicate .term-container is counted');
  assert.equal(snapshot.overlaysInDom, 1, 'only the mounted overlay child counts');
  assert.equal(snapshot.labelHead, 'x'.repeat(48), 'the label head is capped at 48 chars');
  assert.equal(snapshot.rsState, 'live');
  assert.equal(snapshot.rsDismissBlocked, true);
  assert.deepEqual({ ...snapshot.restoreFlags }, { resumeLoading: true, deferred: true, resuming: false, starting: true });
  assert.equal(snapshot.bootstrapPending, true);
  assert.equal(snapshot.lastDismiss, lastDismiss, 'lastDismiss is the recorded exit object itself');
  assert.equal(queried.length, 1);
  assert.equal(queried[0], '.term-container[data-session-id="s1"]', 'containers are looked up by session id');
});

test('coverTruth degrades to zeros/empty when the DOM or CSS.escape is missing, never throwing', () => {
  const noDom = makeCoverTruthHarness({ documentAvailable: false, cssEscape: null, session: { _id: 's2' } });
  const snapshot = noDom.context.snapshot(noDom.session);
  assert.equal(snapshot.termContainers, 0);
  assert.equal(snapshot.overlaysInDom, 0);
  assert.equal(snapshot.labelHead, '');
  assert.equal(snapshot.lastDismiss, null);

  const noEscape = makeCoverTruthHarness({ cssEscape: null, session: { _id: 's3' } });
  const escaped = noEscape.context.snapshot(noEscape.session);
  assert.equal(escaped.termContainers, 2, 'a missing CSS.escape must not throw away the container count');

  const throwing = makeCoverTruthHarness({
    cssEscape: () => { throw new TypeError('CSS.escape is unavailable'); },
    session: { _id: 's4' },
  });
  assert.doesNotThrow(() => throwing.context.snapshot(throwing.session));
  const failed = throwing.context.snapshot(throwing.session);
  assert.equal(failed.termContainers, 0, 'a throwing DOM read degrades to 0 rather than breaking the sweep');
  assert.equal(failed.overlaysInDom, 0);
  assert.equal(failed.storeLifecycle, 'resume-blocked', 'the non-DOM keys are still reported');
});

test('the cover-over-content readiness report passes coverTruth: _coverTruthSnapshot(s)', () => {
  assert.match(runtime03Src, /function _coverTruthSnapshot\s*\(/, 'the snapshot helper must live in runtime-03.js');
  assert.match(
    runtime03Src,
    /_reportReadinessViolationOnce\(s, 'cover-over-content', s\._readinessCoverContentSince, blockers, \{\s*predicate: 'cover-over-content',\s*coverTruth: _coverTruthSnapshot\(s\),\s*\}\)/,
    'the cover-over-content call site must attach coverTruth next to its predicate',
  );
  // Guard: the snapshot is instrumentation, never a dismissal.
  assert.doesNotMatch(coverTruthSnapshotSrc, /_dismissLoadingOverlay/, 'the snapshot must not dismiss anything');
});

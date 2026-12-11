'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const { createSessionInputAuthority } = require('../lib/session-runtime/input-authority');
const { explainInputAuthority } = require('../lib/session-runtime/aggregate-obligations');

const SESSION_ID = 'session-1';

function connectViewer(registry, sessionId, clientId, socketGeneration = 1) {
  registry.dispatchSync(sessionId, { type: 'viewer-connected', clientId, socketGeneration });
  registry.dispatchSync(sessionId, {
    type: 'viewer-dimensions-observed', clientId, socketGeneration,
    cols: 120, rows: 40, source: 'measured', observedAtMs: 1,
  });
}

function setVisible(registry, sessionId, client, visible) {
  return registry.dispatchSync(sessionId, {
    type: 'viewer-visibility-changed',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    visibility: visible ? 'visible' : 'hidden',
  });
}

function claimGeometry(registry, sessionId, client, ownerGeneration) {
  return registry.dispatchSync(sessionId, {
    type: 'geometry-claimed',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    cols: 120,
    rows: 40,
    measurementId: ownerGeneration,
    layoutEpoch: 1,
    claimedAtMs: 1,
    lastInteractionAtMs: 1,
    forcedConvergenceEpoch: 0,
  });
}

function startActivation(registry, sessionId, client, { ownerGeneration, epoch }) {
  return registry.dispatchSync(sessionId, {
    type: 'activation-started',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    epoch,
  });
}

function offerBaseline(registry, sessionId, client, {
  ownerGeneration, epoch, previousHistoryGeneration, historyGeneration, receiptToken,
  lineage = 'lineage-1', transcriptHwm = 'rows:thread-1:9', disposition = 'seed',
}) {
  return registry.dispatchSync(sessionId, {
    type: 'baseline-offered',
    sessionId,
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    epoch,
    previousHistoryGeneration,
    historyGeneration,
    processGeneration: 7,
    transcriptHwm,
    lineage,
    seedId: 'seed-1',
    prefixFp: 'prefix-1',
    cols: 120,
    rowHwm: 900,
    sourceRowHwm: 91,
    disposition,
    receiptToken,
  });
}

function acceptBaseline(registry, sessionId, client, {
  ownerGeneration, epoch, receiptToken, decision = 'seed',
}) {
  return registry.dispatchSync(sessionId, {
    type: 'baseline-accepted',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    epoch,
    receiptToken,
    decision,
  });
}

function observePaint(registry, sessionId, client, { ownerGeneration, epoch }) {
  return registry.dispatchSync(sessionId, {
    type: 'paint-observed',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    epoch,
  });
}

// Drives one client all the way to the full `enabled` conjunction: connected, visible,
// geometry/input owner, activation ready+painted, baseline accepted+current. Provider status is
// left to the caller (it's a session-level field, not per-viewer).
function driveToEnabled(registry, sessionId, client, {
  ownerGeneration = 1, epoch = 11, receiptToken = 'a'.repeat(32),
} = {}) {
  connectViewer(registry, sessionId, client.clientId, client.socketGeneration);
  setVisible(registry, sessionId, client, true);
  claimGeometry(registry, sessionId, client, ownerGeneration);
  startActivation(registry, sessionId, client, { ownerGeneration, epoch });
  offerBaseline(registry, sessionId, client, {
    ownerGeneration, epoch, previousHistoryGeneration: 0, historyGeneration: 1, receiptToken,
  });
  const accepted = acceptBaseline(registry, sessionId, client, { ownerGeneration, epoch, receiptToken });
  assert.equal(accepted.status, 'applied');
  const painted = observePaint(registry, sessionId, client, { ownerGeneration, epoch });
  assert.equal(painted.status, 'applied');
  return { ownerGeneration, epoch };
}

function fixture() {
  const registry = createSessionRuntimeRegistry();
  const diagnostics = [];
  const authority = createSessionInputAuthority({
    registry,
    recordDiagnostic: (...args) => diagnostics.push(args),
  });
  return { registry, authority, diagnostics };
}

// Lease facts (gateRequired, terminalInput, leaseGranted) retired --
// resume-input-lease-retirement.
function attemptFacts(overrides = {}) {
  return {
    inputChannel: 'terminal',
    expectedResumeGeneration: 7,
    inputResumeGeneration: 7,
    expectedProcessGeneration: 3,
    inputProcessGeneration: 3,
    ...overrides,
  };
}

test('a ready observation always advances the private generation by one from whatever the aggregate currently holds', () => {
  const { registry, authority } = fixture();
  const receipt = authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  assert.equal(receipt.status, 'applied');
  assert.equal(registry.snapshot(SESSION_ID).provider.status, 'ready');
  assert.equal(registry.snapshot(SESSION_ID).provider.processGeneration, 1);
});

test('an exited observation closes out the generation the last ready observation opened', () => {
  const { registry, authority } = fixture();
  authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  const receipt = authority.observeProvider({ sessionId: SESSION_ID, status: 'exited' });
  assert.equal(receipt.status, 'applied');
  assert.equal(registry.snapshot(SESSION_ID).provider.status, 'exited');
  assert.equal(registry.snapshot(SESSION_ID).provider.processGeneration, 1);
});

// Fix round 2, Minor: an 'exited' observation with no 'ready' ever observed for this session
// must never allocate a generation (there is nothing to close out).
test('an exited observation with no prior ready is skipped, records a diagnostic, and leaves the snapshot untouched', () => {
  const { registry, authority, diagnostics } = fixture();
  const receipt = authority.observeProvider({ sessionId: SESSION_ID, status: 'exited' });
  assert.equal(receipt.status, 'skipped');
  assert.equal(registry.snapshot(SESSION_ID), null, 'no runtime should be created for a skipped observation');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][0], SESSION_ID);
  assert.equal(diagnostics[0][1], 'terminal-input-authority-skipped');
  assert.equal(diagnostics[0][2].reason, 'no-ready-observed');
});

test('observeProvider never throws even when the registry throws', () => {
  const authority = createSessionInputAuthority({
    registry: {
      dispatchSync: () => { throw new Error('boom'); },
      snapshot: () => null,
    },
  });
  let receipt;
  assert.doesNotThrow(() => {
    receipt = authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  });
  assert.equal(receipt.status, 'rejected');
  assert.equal(receipt.violations[0].code, 'dispatch-threw');
});

// Fix round 2, NEW Important: the round-1 fix made `_terminalProcessGeneration(session)` (a
// per-sessionId wire counter that resets to 1 on every relaunch) fall back to a WeakMap-keyed
// authority-private counter -- but BOTH numbering spaces shared the same field
// (`provider.processGeneration`, keyed by sessionId, never reset), so a session relaunched under
// the SAME id could get a "real" generation 1 that collided with, or went stale behind, an
// earlier fallback allocation and got permanently rejected. The fix: `provider.processGeneration`
// is now a private id the authority computes ENTIRELY from its own snapshot read -- it never
// reads any caller-supplied generation at all, so there is nothing left to collide with.

test('adopted session: ready, exit, then a relaunch under the SAME session id keeps advancing (never collides with a "real" generation 1)', () => {
  const { registry, authority } = fixture();
  authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' }); // generation 1
  authority.observeProvider({ sessionId: SESSION_ID, status: 'exited' }); // closes generation 1
  // A relaunch's wire-side `_terminalProcessGeneration` would hand back 1 again here under the
  // old design (a fresh per-sessionId counter) -- observeProvider no longer takes that input at
  // all, so there is nothing to collide with.
  const relaunch = authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  assert.equal(relaunch.status, 'applied');
  assert.equal(registry.snapshot(SESSION_ID).provider.status, 'ready');
  assert.equal(registry.snapshot(SESSION_ID).provider.processGeneration, 2);
});

test('two spawns in a row (no exit dispatched between them) still advance to distinct generations', () => {
  const { registry, authority } = fixture();
  const first = authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  assert.equal(first.status, 'applied');
  assert.equal(registry.snapshot(SESSION_ID).provider.processGeneration, 1);
  const second = authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  assert.equal(second.status, 'applied');
  assert.equal(registry.snapshot(SESSION_ID).provider.processGeneration, 2);
});

// Replaces round 1's "a session with a real launch generation uses it" -- the wire's own
// generation must now be completely ignored, not preferred.
test("wire launch generation is ignored -- a session carrying a real _launchPlanGeneration still gets the authority's own private generation 1", () => {
  const { registry, authority } = fixture();
  // observeProvider's signature no longer accepts a session object or a processGeneration at
  // all; passing session/launch-generation-shaped values here proves they are simply not read.
  authority.observeProvider({
    sessionId: SESSION_ID, status: 'ready', session: { _launchPlanGeneration: 7 }, processGeneration: 7,
  });
  assert.equal(registry.snapshot(SESSION_ID).provider.processGeneration, 1);
});

// Fix round 1, Finding 2 (still true under the round-2 mechanism): liveness also flips false at
// sites outside any `ptyProcess.onExit` callback (the park pgid-audit path, the
// placeholder_create_failed teardown path), which may run AFTER the real onExit callback already
// dispatched 'exited' for the currently-open generation.
test('the reducer itself treats a duplicate provider-observed exited (same generation, already exited) as a noop', () => {
  const registry = createSessionRuntimeRegistry();
  registry.dispatchSync(SESSION_ID, { type: 'provider-observed', processGeneration: 5, status: 'ready' });
  const first = registry.dispatchSync(SESSION_ID, { type: 'provider-observed', processGeneration: 5, status: 'exited' });
  assert.equal(first.status, 'applied');
  const second = registry.dispatchSync(SESSION_ID, { type: 'provider-observed', processGeneration: 5, status: 'exited' });
  assert.equal(second.status, 'noop');
});

// Fix wave, Finding 4: a second 'exited' observation with no fresh 'ready' in between is a
// genuine noop -- the PTY's own onExit already moved the provider to 'exited', and a park site
// re-observing the same exited status is not a real observation. It must NOT be counted as
// skipped or emit the misleading no-ready-observed diagnostic (distinct from the true
// no-prior-ready case above, which still skips-with-diagnostic since there is nothing to close
// out at all).
test('a second observeProvider(exited) after the first already landed is a silent noop, never corrupting state', () => {
  const { registry, authority, diagnostics } = fixture();
  authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  const first = authority.observeProvider({ sessionId: SESSION_ID, status: 'exited' });
  assert.equal(first.status, 'applied');
  const second = authority.observeProvider({ sessionId: SESSION_ID, status: 'exited' });
  assert.equal(second.status, 'noop');
  assert.equal(registry.snapshot(SESSION_ID).provider.status, 'exited', 'state must stay exactly as the first exit left it');
  assert.equal(registry.snapshot(SESSION_ID).provider.processGeneration, 1);
  assert.equal(authority.status().rejected, 0);
  assert.equal(authority.status().skipped, 0, 'a redundant exited-after-exited must not count as skipped');
  assert.equal(diagnostics.length, 0, 'no diagnostic at all for this case');
});

test('enabled() is true only for the full conjunction', () => {
  const { registry, authority } = fixture();
  const client = { clientId: 'desktop', socketGeneration: 1 };
  driveToEnabled(registry, SESSION_ID, client);
  assert.equal(authority.enabled(SESSION_ID, client), false, 'provider is still unknown');

  authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  assert.equal(authority.enabled(SESSION_ID, client), true);
  assert.deepEqual(authority.explain(SESSION_ID, client), []);
});

test('actual input admission allows a ready owner through the full conjunction', () => {
  const { registry, authority } = fixture();
  const client = { clientId: 'desktop', socketGeneration: 1 };
  driveToEnabled(registry, SESSION_ID, client);
  authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });

  assert.deepEqual(authority.admit(SESSION_ID, client, attemptFacts()), {
    outcome: 'allowed', allowed: true, reason: 'lease_granted', reasons: [], complete: true,
  });
  assert.equal(authority.enabled(SESSION_ID, client, attemptFacts()), true);
  assert.deepEqual(authority.explain(SESSION_ID, client, attemptFacts()), []);
});

test('stale message generations are rejected at the aggregate boundary', () => {
  const { registry, authority } = fixture();
  const client = { clientId: 'desktop', socketGeneration: 1 };
  driveToEnabled(registry, SESSION_ID, client);
  authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });

  assert.equal(authority.admit(SESSION_ID, client, attemptFacts({ inputProcessGeneration: 2 })).outcome, 'rejected');
  assert.equal(authority.admit(SESSION_ID, client, attemptFacts({ inputProcessGeneration: 2 })).reason, 'process_generation_mismatch');
  assert.equal(authority.admit(SESSION_ID, client, attemptFacts({ inputResumeGeneration: 6 })).reason, 'resume_generation_mismatch');
});

test('an unknown viewer is incomplete and rejected', () => {
  const { registry, authority } = fixture();
  const owner = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, SESSION_ID, owner.clientId, owner.socketGeneration);
  setVisible(registry, SESSION_ID, owner, true);
  claimGeometry(registry, SESSION_ID, owner, 1);
  startActivation(registry, SESSION_ID, owner, { ownerGeneration: 1, epoch: 11 });

  assert.deepEqual(authority.admit(SESSION_ID, {
    clientId: 'ghost', socketGeneration: 1,
  }, attemptFacts()), {
    outcome: 'rejected', allowed: false, reason: 'unknown_viewer',
    reasons: ['unknown-viewer'], complete: false,
  });
});

test('non-terminal attempts preserve the existing bypass contract', () => {
  const { authority } = fixture();
  const ghost = { clientId: 'ghost', socketGeneration: 1 };
  assert.equal(authority.admit(SESSION_ID, ghost, attemptFacts({ inputChannel: 'resume-prompt' })).reason, 'not_terminal');
});

// Fix round 1, Finding 3: table-driven, one case per conjunct, EXACT expected reason lists
// (not `.includes`). Where the reducer's own transitions couple two conjuncts together (phase
// and painted always change together; see aggregate-reducer.js's `baseline-accepted` and
// `paint-observed` cases -- there is no reachable state with phase='ready' and painted=false or
// vice versa), the case documents and asserts the real coupled outcome instead of pretending
// they're independently reachable.
//
// `stale-authority-generation` is NOT reachable through the reducer at all: every event that
// changes `inputOwner.generation` (a new/rebound `geometry-claimed`) unconditionally resets
// EVERY viewer's activation via `resetActivations`, so a viewer can never be left with a stale
// `authority.authorityGeneration` while still owning input. It is exercised directly against
// `explainInputAuthority` with a hand-built state instead of through the registry.

test('explain() names the exact ordered failing conjuncts for each case', () => {
  const cases = [
    {
      name: 'not-owner: a second viewer independently reaches ready+painted+baseline-accepted without ever claiming geometry',
      expected: ['not-owner'],
      build(registry, authority) {
        const owner = { clientId: 'owner', socketGeneration: 1 };
        const other = { clientId: 'other', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, owner);
        connectViewer(registry, SESSION_ID, other.clientId, other.socketGeneration);
        setVisible(registry, SESSION_ID, other, true);
        const started = startActivation(registry, SESSION_ID, other, { ownerGeneration: 1, epoch: 22 });
        assert.equal(started.status, 'applied');
        const offered = offerBaseline(registry, SESSION_ID, other, {
          ownerGeneration: 1, epoch: 22, previousHistoryGeneration: 1, historyGeneration: 1,
          receiptToken: 'b'.repeat(32),
        });
        assert.equal(offered.status, 'applied');
        const accepted = acceptBaseline(registry, SESSION_ID, other, {
          ownerGeneration: 1, epoch: 22, receiptToken: 'b'.repeat(32),
        });
        assert.equal(accepted.status, 'applied');
        const painted = observePaint(registry, SESSION_ID, other, { ownerGeneration: 1, epoch: 22 });
        assert.equal(painted.status, 'applied');
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return other;
      },
    },
    {
      name: 'hidden: the owner turns invisible after being fully activated',
      expected: ['hidden'],
      build(registry, authority) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, client);
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        setVisible(registry, SESSION_ID, client, false);
        return client;
      },
    },
    {
      name: 'phase-not-ready: baseline never even offered (couples with not-painted and baseline-not-accepted -- the reducer never sets phase=ready without painted=true in the same transition)',
      expected: ['phase-not-ready', 'not-painted', 'baseline-not-accepted'],
      build(registry, authority) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);
        setVisible(registry, SESSION_ID, client, true);
        claimGeometry(registry, SESSION_ID, client, 1);
        startActivation(registry, SESSION_ID, client, { ownerGeneration: 1, epoch: 11 });
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return client;
      },
    },
    {
      name: 'not-painted: baseline offered and accepted but paint-observed never landed (isolates baseline being fine)',
      expected: ['phase-not-ready', 'not-painted'],
      build(registry, authority) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);
        setVisible(registry, SESSION_ID, client, true);
        claimGeometry(registry, SESSION_ID, client, 1);
        startActivation(registry, SESSION_ID, client, { ownerGeneration: 1, epoch: 11 });
        offerBaseline(registry, SESSION_ID, client, {
          ownerGeneration: 1, epoch: 11, previousHistoryGeneration: 0, historyGeneration: 1,
          receiptToken: 'a'.repeat(32),
        });
        acceptBaseline(registry, SESSION_ID, client, { ownerGeneration: 1, epoch: 11, receiptToken: 'a'.repeat(32) });
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return client;
      },
    },
    {
      name: 'baseline-not-accepted: baseline offered but never accepted (still phase=baseline-pending, so it couples the same way)',
      expected: ['phase-not-ready', 'not-painted', 'baseline-not-accepted'],
      build(registry, authority) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);
        setVisible(registry, SESSION_ID, client, true);
        claimGeometry(registry, SESSION_ID, client, 1);
        startActivation(registry, SESSION_ID, client, { ownerGeneration: 1, epoch: 11 });
        offerBaseline(registry, SESSION_ID, client, {
          ownerGeneration: 1, epoch: 11, previousHistoryGeneration: 0, historyGeneration: 1,
          receiptToken: 'a'.repeat(32),
        });
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return client;
      },
    },
    {
      name: 'baseline-stale: a SECOND viewer bumps the session-wide history generation after the owner is already ready+painted',
      expected: ['baseline-stale'],
      build(registry, authority) {
        const owner = { clientId: 'owner', socketGeneration: 1 };
        const other = { clientId: 'other', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, owner); // history generation 1, owner ready+painted
        connectViewer(registry, SESSION_ID, other.clientId, other.socketGeneration);
        setVisible(registry, SESSION_ID, other, true);
        startActivation(registry, SESSION_ID, other, { ownerGeneration: 1, epoch: 33 });
        const offered = offerBaseline(registry, SESSION_ID, other, {
          ownerGeneration: 1, epoch: 33, previousHistoryGeneration: 1, historyGeneration: 2,
          receiptToken: 'c'.repeat(32), lineage: 'lineage-2', transcriptHwm: 'rows:thread-2:1',
        });
        assert.equal(offered.status, 'applied');
        assert.equal(registry.snapshot(SESSION_ID).history.generation, 2, 'the session-wide history must have advanced');
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return owner; // owner's own baseline.historyGeneration is still stuck at 1
      },
    },
    {
      name: 'provider-not-ready: the full activation conjunction holds but the provider was never observed ready',
      expected: ['provider-not-ready'],
      build(registry) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, client);
        return client;
      },
    },
  ];

  for (const testCase of cases) {
    const { registry, authority } = fixture();
    const client = testCase.build(registry, authority);
    const reasons = authority.explain(SESSION_ID, client);
    assert.deepEqual(reasons, testCase.expected, `${testCase.name}: got [${reasons.join(',')}]`);
  }
});

// `stale-authority-generation` is unreachable via the reducer (see the comment above) --
// exercised directly against the pure `explainInputAuthority` function with a hand-built state
// that could never come out of a real event sequence.
test('explain() reports stale-authority-generation in isolation for a state the reducer can never produce', () => {
  const inputOwner = {
    clientId: 'desktop', socketGeneration: 1, viewerKey: 'desktop@1', generation: 2,
  };
  const state = {
    inputOwner,
    history: { generation: 1, identity: null },
    provider: { alive: true, status: 'ready', processGeneration: 1 },
    viewers: {
      desktop: {
        clientId: 'desktop',
        socketGeneration: 1,
        connected: true,
        viewerKey: 'desktop@1',
        visibility: 'visible',
        activation: {
          epoch: 11,
          phase: 'ready',
          authorityGeneration: 1, // stale: inputOwner.generation is 2
          painted: true,
          baseline: { status: 'accepted', authorityGeneration: 2, historyGeneration: 1 },
        },
      },
    },
  };
  assert.deepEqual(explainInputAuthority(state, 'desktop@1'), ['stale-authority-generation']);
});

test('explain() on a session with no runtime returns not-owner', () => {
  const { authority } = fixture();
  const client = { clientId: 'ghost', socketGeneration: 1 };
  assert.deepEqual(authority.explain(SESSION_ID, client), ['not-owner']);
});

// Fix round 1, Finding 4: enabled() and explain() must never disagree -- both now fold over the
// SAME `INPUT_AUTHORITY_CONJUNCTS` table in aggregate-obligations.js. Exercised across every
// registry-reachable case above plus the fully-ready case (the unreachable
// stale-authority-generation state has no registry/authority path to call enabled() through --
// it's covered by the pure-function test above instead).
test('enabled() === (explain().length === 0) across the whole reachable table plus the ready case', () => {
  const scenarios = [
    {
      name: 'ready',
      build(registry, authority) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, client);
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return client;
      },
    },
    {
      name: 'not-owner',
      build(registry, authority) {
        const owner = { clientId: 'owner', socketGeneration: 1 };
        const other = { clientId: 'other', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, owner);
        connectViewer(registry, SESSION_ID, other.clientId, other.socketGeneration);
        setVisible(registry, SESSION_ID, other, true);
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return other;
      },
    },
    {
      name: 'hidden',
      build(registry, authority) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, client);
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        setVisible(registry, SESSION_ID, client, false);
        return client;
      },
    },
    {
      name: 'phase-not-ready',
      build(registry, authority) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);
        setVisible(registry, SESSION_ID, client, true);
        claimGeometry(registry, SESSION_ID, client, 1);
        startActivation(registry, SESSION_ID, client, { ownerGeneration: 1, epoch: 11 });
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return client;
      },
    },
    {
      name: 'baseline-stale',
      build(registry, authority) {
        const owner = { clientId: 'owner', socketGeneration: 1 };
        const other = { clientId: 'other', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, owner);
        connectViewer(registry, SESSION_ID, other.clientId, other.socketGeneration);
        setVisible(registry, SESSION_ID, other, true);
        startActivation(registry, SESSION_ID, other, { ownerGeneration: 1, epoch: 33 });
        offerBaseline(registry, SESSION_ID, other, {
          ownerGeneration: 1, epoch: 33, previousHistoryGeneration: 1, historyGeneration: 2,
          receiptToken: 'c'.repeat(32), lineage: 'lineage-2', transcriptHwm: 'rows:thread-2:1',
        });
        authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
        return owner;
      },
    },
    {
      name: 'provider-not-ready',
      build(registry) {
        const client = { clientId: 'desktop', socketGeneration: 1 };
        driveToEnabled(registry, SESSION_ID, client);
        return client;
      },
    },
  ];

  for (const scenario of scenarios) {
    const { registry, authority } = fixture();
    const client = scenario.build(registry, authority);
    const explained = authority.explain(SESSION_ID, client);
    const enabled = authority.enabled(SESSION_ID, client);
    assert.equal(enabled, explained.length === 0, `${scenario.name}: enabled()=${enabled} but explain()=[${explained.join(',')}]`);
  }
});

test('status() reports observations, rejected, and skipped counters', () => {
  const { authority } = fixture();
  authority.observeProvider({ sessionId: SESSION_ID, status: 'ready' });
  // No prior ready for THIS session id -- skipped (no-ready-observed).
  authority.observeProvider({ sessionId: 'no-such-session', status: 'exited' });
  const status = authority.status();
  assert.equal(status.observations, 2);
  assert.equal(status.skipped, 1);
});

// Already asserts the
// decoupling that follows (no `divergence` classification of any resume-wire field).
test('input authority does not classify terminalInputReady wire differences', () => {
  const { authority } = fixture();
  assert.equal(authority.divergence, undefined);
});

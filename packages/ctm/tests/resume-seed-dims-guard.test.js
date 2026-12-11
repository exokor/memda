'use strict';
// Option B resume scrollback-seed dims guard (resumeSeedApplyDecision).
//
// Bug: after a CTM restart the resumed session's scrollback was seeded from a snapshot serialized
// at the MIRROR's stale width (e.g. 193 cols) while the client viewport was wider. Claude/Codex
// render history with cursor-forward (CSI C) positioning, so a width-mismatched seed scatters every
// wrapped word ("very" / "likely" / "already" stranded at the 193-col wrap columns). The seed
// request passed allowMismatchedCache:true, so the server shipped a stale-width cached snapshot, and
// the corrective fresh serialize was stale-suppressed during the busy turn — so the scatter persisted.
//
// The guard validates the serialized snapshot's dims against the client's BEFORE applying a resume
// seed: APPLY only on a dims match, RETRY (re-request until the mirror reflows to our width) while
// attempts remain, else GIVE-UP (skip rather than scatter; visible health can re-arm later).

const test = require('node:test');
const assert = require('node:assert');
const C = require('../public/js/state-sync-client.js');

test('resumeSeedApplyDecision: matching cols+rows → apply', () => {
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 220, serializedRows: 48, clientCols: 220, clientRows: 48, attempts: 0, maxAttempts: 8,
  }), 'apply');
});

test('resumeSeedApplyDecision: cols mismatch with attempts remaining → retry (never scatter)', () => {
  // The exact reported case: mirror seeded at 193, client at 220.
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 193, serializedRows: 48, clientCols: 220, clientRows: 48, attempts: 0, maxAttempts: 8,
  }), 'retry');
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 193, serializedRows: 48, clientCols: 220, clientRows: 48, attempts: 7, maxAttempts: 8,
  }), 'retry');
});

test('resumeSeedApplyDecision: cols mismatch past max attempts → give-up (skip, not scatter)', () => {
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 193, serializedRows: 48, clientCols: 220, clientRows: 48, attempts: 8, maxAttempts: 8,
  }), 'give-up');
});

test('resumeSeedApplyDecision: rows mismatch (both known) also retries — a vertical clamp misrenders too', () => {
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 220, serializedRows: 65, clientCols: 220, clientRows: 48, attempts: 0, maxAttempts: 8,
  }), 'retry');
});

test('resumeSeedApplyDecision: absent serialized dims → retry then give-up (never seed at unvalidated width)', () => {
  // A width-0 cached snapshot racing into the seed window must NOT be applied — seeding at an
  // unvalidated width scatters wrapped history. Retry until a width-stamped snapshot lands.
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 0, serializedRows: 0, clientCols: 220, clientRows: 48, attempts: 0, maxAttempts: 8,
  }), 'retry');
  assert.strictEqual(C.resumeSeedApplyDecision({
    clientCols: 220, clientRows: 48, attempts: 8, maxAttempts: 8,
  }), 'give-up');
});

test('resumeSeedApplyDecision: absent client dims → retry/give-up (cannot validate → never scatter)', () => {
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 193, serializedRows: 48, clientCols: 0, clientRows: 0, attempts: 0, maxAttempts: 8,
  }), 'retry');
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 193, serializedRows: 48, clientCols: 0, clientRows: 0, attempts: 8, maxAttempts: 8,
  }), 'give-up');
});

test('resumeSeedApplyDecision: rows unknown on one side but cols match → apply (rows-tolerant)', () => {
  assert.strictEqual(C.resumeSeedApplyDecision({
    serializedCols: 220, serializedRows: 0, clientCols: 220, clientRows: 48, attempts: 0, maxAttempts: 8,
  }), 'apply');
});

test('visibleScrollbackSeedDecision: visible ready state-sync terminal with empty scrollback seeds', () => {
  assert.strictEqual(C.visibleScrollbackSeedDecision({
    stateSyncEnabled: true,
    visible: true,
    hasTerm: true,
    bufferType: 'normal',
    baseY: 0,
    emptyBaseYThreshold: 8,
    now: 100000,
    lastSeedRequestAt: 0,
    minIntervalMs: 12000,
  }), 'seed');
});

test('visibleScrollbackSeedDecision: skips while a seed is already pending or timer-active', () => {
  const base = {
    stateSyncEnabled: true,
    visible: true,
    hasTerm: true,
    bufferType: 'normal',
    baseY: 0,
    emptyBaseYThreshold: 8,
  };
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, pending: true }), 'skip');
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, timerActive: true }), 'skip');
});

test('visibleScrollbackSeedDecision: throttles automatic retries but lets user intent force a seed', () => {
  const base = {
    stateSyncEnabled: true,
    visible: true,
    hasTerm: true,
    bufferType: 'normal',
    baseY: 0,
    emptyBaseYThreshold: 8,
    now: 110000,
    lastSeedRequestAt: 100000,
    minIntervalMs: 12000,
  };
  assert.strictEqual(C.visibleScrollbackSeedDecision(base), 'wait');
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, force: true }), 'seed');
});

test('visibleScrollbackSeedDecision: caps automatic health re-arms without blocking user force', () => {
  const base = {
    stateSyncEnabled: true,
    visible: true,
    hasTerm: true,
    bufferType: 'normal',
    baseY: 0,
    emptyBaseYThreshold: 8,
    now: 130000,
    lastSeedRequestAt: 100000,
    minIntervalMs: 12000,
    healthAttempts: 5,
    maxHealthAttempts: 5,
  };
  assert.strictEqual(C.visibleScrollbackSeedDecision(base), 'skip');
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, force: true }), 'seed');
});

test('visibleScrollbackSeedDecision: skips non-empty, hidden, alternate, or loading terminals', () => {
  const base = {
    stateSyncEnabled: true,
    visible: true,
    hasTerm: true,
    bufferType: 'normal',
    baseY: 0,
    emptyBaseYThreshold: 8,
  };
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, baseY: 8 }), 'skip');
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, visible: false }), 'skip');
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, bufferType: 'alternate' }), 'skip');
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, largeResumeLoading: true }), 'skip');
  assert.strictEqual(C.visibleScrollbackSeedDecision({ ...base, restoreDeferred: true }), 'skip');
});

test('visibleScrollbackSeedDecision: provider clear blocks automatic history replay', () => {
  const base = {
    stateSyncEnabled: true,
    visible: true,
    hasTerm: true,
    bufferType: 'normal',
    baseY: 0,
    emptyBaseYThreshold: 8,
    providerScrollbackCleared: true,
    now: 130000,
    lastSeedRequestAt: 0,
    minIntervalMs: 12000,
  };
  assert.strictEqual(C.visibleScrollbackSeedDecision(base), 'skip');
  assert.strictEqual(
    C.visibleScrollbackSeedDecision({ ...base, resumeRecovery: true }),
    'seed',
    'an actual resume can recover missing history'
  );
  assert.strictEqual(
    C.visibleScrollbackSeedDecision({ ...base, force: true }),
    'seed',
    'explicit user scroll-up can still request history'
  );
});

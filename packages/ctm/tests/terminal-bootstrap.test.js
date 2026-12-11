'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  parseTerminalBootstrapRequest,
  parseTerminalBootstrapReady,
  parseTerminalBootstrapFlushComplete,
  composeTerminalBootstrapResult,
  truncateBootstrapAnsi,
  appendBootstrapCursor,
  keyframeBootstrapAnsi,
  MAX_TERMINAL_BOOTSTRAP_BYTES,
} = require('../lib/terminal-bootstrap');
const {
  createTerminalBootstrapClient, terminalBootstrapRetryDelayMs, terminalBootstrapChipState,
  terminalBootstrapAttemptDetails, noteMachineHealth, machineHealthOf, _resetMachineHealth,
} = require('../public/js/terminal-bootstrap-client');

test('bootstrap snapshot is read-only diagnostic state', () => {
  const client = createTerminalBootstrapClient();
  client.request('snapshot-session', 0, 0);
  assert.deepEqual(client.snapshot('snapshot-session'), {
    phase: 'await-result', baseSeq: 0,
  });
});

// Full jitter -- Math.random() * Math.min(30_000, 1_000 * 2 ** attempt). Every
// delay is drawn uniformly from [0, cap), never exponential-with-a-jitter-offset, so a
// thundering herd of tabs retrying the same fence do not cluster near the exponential curve.
test('terminalBootstrapRetryDelayMs: full jitter within [0, min(30_000, 1_000 * 2^attempt))', () => {
  const originalRandom = Math.random;
  try {
    Math.random = () => 0;
    for (const attempt of [0, 1, 2, 3, 4, 5, 10]) {
      assert.equal(terminalBootstrapRetryDelayMs(attempt), 0, `attempt ${attempt} at random()=0`);
    }
    Math.random = () => 0.999999;
    assert.ok(terminalBootstrapRetryDelayMs(0) < 1_000);
    assert.ok(terminalBootstrapRetryDelayMs(1) < 2_000);
    assert.ok(terminalBootstrapRetryDelayMs(2) < 4_000);
    assert.ok(terminalBootstrapRetryDelayMs(3) < 8_000);
    assert.ok(terminalBootstrapRetryDelayMs(4) < 16_000);
    // The budget is 5 (attempts 0..4) -- but the cap itself must still saturate at 30s for any
    // larger attempt number, rather than growing unbounded.
    assert.ok(terminalBootstrapRetryDelayMs(10) < 30_000);
    assert.ok(terminalBootstrapRetryDelayMs(10) >= 29_000);
  } finally {
    Math.random = originalRandom;
  }
});

test('terminalBootstrapRetryDelayMs: negative/non-finite attempt is clamped to 0', () => {
  const originalRandom = Math.random;
  try {
    Math.random = () => 0.5;
    assert.equal(terminalBootstrapRetryDelayMs(-3), 500);
    assert.equal(terminalBootstrapRetryDelayMs(NaN), 500);
    assert.equal(terminalBootstrapRetryDelayMs(undefined), 500);
  } finally {
    Math.random = originalRandom;
  }
});

// runtime-20.js's chip
// render calls this predicate directly -- exercised here in isolation so the exhausted/not-
// exhausted boundary and the missing-budget fallback have a direct, non-vm-loaded test.
test('terminalBootstrapChipState: exhausted only once retryCount reaches budget; text matches runtime-20 exactly', () => {
  assert.deepEqual(
    terminalBootstrapChipState({ retryable: true, retryCount: 4, budget: 5 }),
    { exhausted: false, budget: 5, restarting: false, text: 'Synchronizing terminal…', detail: null },
  );
  assert.deepEqual(
    terminalBootstrapChipState({ retryable: true, retryCount: 5, budget: 5 }),
    { exhausted: true, budget: 5, restarting: false, text: 'Terminal sync unavailable - Retry', detail: null },
  );
  // Not retryable at all (still pending, or a give-up for an unrelated reason) never reports
  // exhausted regardless of retryCount.
  assert.equal(terminalBootstrapChipState({ retryable: false, retryCount: 99, budget: 5 }).exhausted, false);
});

test('terminalBootstrapChipState: an undefined/invalid budget falls back to 5, never 0/NaN', () => {
  // window.TERMINAL_BOOTSTRAP_RETRY_BUDGET not yet set (e.g. a stale bundle, or a test harness
  // that never loaded index.html's top-level assignment) must not report every retryable
  // failure as instantly exhausted -- that is exactly what a fallback of 0 or NaN would do.
  assert.equal(terminalBootstrapChipState({ retryable: true, retryCount: 4, budget: undefined }).exhausted, false);
  assert.equal(terminalBootstrapChipState({ retryable: true, retryCount: 4, budget: undefined }).budget, 5);
  assert.equal(terminalBootstrapChipState({ retryable: true, retryCount: 5, budget: undefined }).exhausted, true);
  for (const invalid of [0, -1, NaN, 'not-a-number', null]) {
    const state = terminalBootstrapChipState({ retryable: true, retryCount: 4, budget: invalid });
    assert.equal(state.budget, 5, `invalid budget ${JSON.stringify(invalid)} falls back to 5`);
    assert.equal(state.exhausted, false, `invalid budget ${JSON.stringify(invalid)} at retryCount 4 is not exhausted`);
  }
});

// The hub
// already knows a box that announced a planned restart, so the terminal sync chip names it instead
// of narrating a generic synchronization. Copy only -- retry timing, budget and visibility are
// untouched, and an EXHAUSTED ladder keeps its own "unavailable - Retry" text: that is a different
// fact (the retry ran out), and the Retry it renders is the only manual action the user has left.
test('a restarting box is named in the chip copy, pending or mid-ladder', () => {
  assert.deepEqual(
    terminalBootstrapChipState({
      retryable: false, retryCount: 0, budget: 5, machineName: 'box-a', machineHealth: 'restarting',
    }),
    { exhausted: false, budget: 5, restarting: true, text: 'box-a is restarting — reconnecting…',
      detail: 'box-a is restarting for an update. The terminal reconnects when it is back.' },
  );
  assert.deepEqual(
    terminalBootstrapChipState({
      retryable: true, retryCount: 1, budget: 5, machineName: 'box-a', machineHealth: 'restarting',
    }),
    { exhausted: false, budget: 5, restarting: true, text: 'box-a is restarting — reconnecting…',
      detail: 'box-a is restarting for an update. The terminal reconnects when it is back.' },
  );
});

test('an exhausted budget keeps its own text and is never reported as restarting', () => {
  assert.deepEqual(
    terminalBootstrapChipState({
      retryable: true, retryCount: 5, budget: 5, machineName: 'box-a', machineHealth: 'restarting',
    }),
    { exhausted: true, budget: 5, restarting: false, text: 'Terminal sync unavailable - Retry', detail: null },
  );
});

test('any other health -- reachable, empty or absent -- is today output, and a nameless box still reads as a sentence', () => {
  for (const machineHealth of ['reachable', 'unknown', 'unreachable', '', undefined, null, 0, {}]) {
    const state = terminalBootstrapChipState({
      retryable: true, retryCount: 1, budget: 5, machineName: 'box-a', machineHealth,
    });
    assert.equal(state.restarting, false, `health ${JSON.stringify(machineHealth)} is not a planned restart`);
    assert.equal(state.text, 'Synchronizing terminal…');
    assert.equal(state.detail, null, 'and there is no restart detail to expand into');
  }
  assert.equal(
    terminalBootstrapChipState({ retryable: true, retryCount: 1, budget: 5, machineHealth: 'restarting' }).text,
    'The box is restarting — reconnecting…',
  );
  assert.equal(
    terminalBootstrapChipState({
      retryable: true, retryCount: 1, budget: 5, machineName: '   ', machineHealth: 'restarting',
    }).text,
    'The box is restarting — reconnecting…',
  );
});

// The hub's machine fact arrives per FRAME, not per call site -- session-commands.js
// records each row's fact as it walks the `sessions` frame (it is size-frozen, so the per-session
// store lives here), and runtime-20.js's two call sites hand the predicate only the session id.
// These pin that read path, its precedence against explicit fields, and the reader's copy semantics.
test('a recorded machine fact is read back by session id, and an unknown id reads null', () => {
  _resetMachineHealth();
  assert.equal(noteMachineHealth('s1', { machine: 'm1', name: 'box-a', health: 'restarting' }), true);
  assert.deepEqual(machineHealthOf('s1'), { name: 'box-a', health: 'restarting' });
  assert.equal(machineHealthOf('other'), null);
  assert.equal(machineHealthOf(undefined), null);
  assert.equal(machineHealthOf(''), null);
});

test('the reader hands back a copy, so a caller cannot rewrite the store', () => {
  _resetMachineHealth();
  noteMachineHealth('s1', { machine: 'm1', name: 'box-a', health: 'restarting' });
  const handed = machineHealthOf('s1');
  handed.name = 'mutated';
  handed.health = 'reachable';
  assert.deepEqual(machineHealthOf('s1'), { name: 'box-a', health: 'restarting' });
});

test('an empty id or a row with no machine records nothing (a local row is not a box)', () => {
  _resetMachineHealth();
  assert.equal(noteMachineHealth('', { machine: 'm1', name: 'box-a', health: 'restarting' }), false);
  assert.equal(noteMachineHealth(null, { machine: 'm1' }), false);
  assert.equal(noteMachineHealth('s1', { name: 'box-a', health: 'restarting' }), false);
  assert.equal(noteMachineHealth('s1', { machine: '   ' }), false);
  assert.equal(machineHealthOf('s1'), null);
});

test('a nameless box is stored under its machine id (the same fallback the chip renders)', () => {
  _resetMachineHealth();
  noteMachineHealth('s1', { machine: 'm9', health: 'restarting' });
  assert.deepEqual(machineHealthOf('s1'), { name: 'm9', health: 'restarting' });
});

test('the predicate reads the recorded fact by sessionId, and explicit fields win', () => {
  _resetMachineHealth();
  noteMachineHealth('s1', { machine: 'm1', name: 'box-a', health: 'restarting' });
  assert.deepEqual(
    terminalBootstrapChipState({ retryable: true, retryCount: 1, budget: 5, sessionId: 's1' }),
    { exhausted: false, budget: 5, restarting: true, text: 'box-a is restarting — reconnecting…',
      detail: 'box-a is restarting for an update. The terminal reconnects when it is back.' },
  );
  // An explicit machineName/machineHealth pair is the caller's own fact and is never looked up.
  assert.deepEqual(
    terminalBootstrapChipState({
      retryable: true, retryCount: 1, budget: 5, sessionId: 's1', machineName: 'Laptop A', machineHealth: 'reachable',
    }),
    { exhausted: false, budget: 5, restarting: false, text: 'Synchronizing terminal…', detail: null },
  );
  // A recorded restart still yields to an exhausted ladder: the retry ran out, which is its own fact.
  assert.equal(
    terminalBootstrapChipState({ retryable: true, retryCount: 5, budget: 5, sessionId: 's1' }).text,
    'Terminal sync unavailable - Retry',
  );
  assert.equal(
    terminalBootstrapChipState({ retryable: true, retryCount: 1, budget: 5, sessionId: 'unknown' }).text,
    'Synchronizing terminal…',
  );
});

// The pre-clear beacon
// recorded nothing about the client's OWN bootstrap state, so the original synchronization
// stall's context was gone the moment the attempt was cleared. This formatter is the pure half
// of that extension: index.html's thin spread calls it, and a unit test can exercise every
// missing/valid combination deterministically because the caller supplies `now` -- there is no
// wall clock and no mutation anywhere in it. Its output is FLAT (four nullable scalars, one
// non-nullable boolean) on purpose: lib/client-diag-handler.js's generic filter keeps bounded
// scalars and drops nested objects/null, so a nested awaiting-live object would vanish before
// persistence.
test('terminalBootstrapAttemptDetails: known phase/baseSeq/pending/wait facts pass through as flat scalars', () => {
  assert.equal(typeof terminalBootstrapAttemptDetails, 'function', 'the pure formatter is exported from the existing module');
  assert.deepEqual(
    terminalBootstrapAttemptDetails({
      snapshot: { phase: 'await-ack', baseSeq: 7 },
      pending: true,
      awaitingLive: { since: 750, socketGeneration: 4 },
      now: 1_000,
    }),
    { phase: 'await-ack', baseSeq: 7, pending: true, awaitingLiveAgeMs: 250, awaitingLiveSocketGeneration: 4 },
  );
  // Exactly five fields, always -- a nested `awaitingLive` object here would be dropped by the
  // real client-diag handler, silently losing the very facts this beacon exists to keep.
  assert.deepEqual(
    Object.keys(terminalBootstrapAttemptDetails({
      snapshot: { phase: 'await-result', baseSeq: 1 },
      pending: false,
      awaitingLive: { since: 0, socketGeneration: 0 },
      now: 0,
    })).sort(),
    ['awaitingLiveAgeMs', 'awaitingLiveSocketGeneration', 'baseSeq', 'pending', 'phase'],
  );
});

test('terminalBootstrapAttemptDetails: a genuine 0 baseSeq, age and generation stay known 0', () => {
  assert.deepEqual(
    terminalBootstrapAttemptDetails({
      snapshot: { phase: 'reserved', baseSeq: 0 },
      pending: false,
      awaitingLive: { since: 1_000, socketGeneration: 0 },
      now: 1_000,
    }),
    { phase: 'reserved', baseSeq: 0, pending: false, awaitingLiveAgeMs: 0, awaitingLiveSocketGeneration: 0 },
  );
  // A `since` in the future (clock skew between the arm and the clear) clamps to 0 rather than
  // reporting a negative age.
  assert.equal(
    terminalBootstrapAttemptDetails({ awaitingLive: { since: 1_500, socketGeneration: 2 }, now: 1_000 }).awaitingLiveAgeMs,
    0,
  );
});

test('terminalBootstrapAttemptDetails: a missing or malformed fact is null, never a manufactured 0/NaN', () => {
  const nulls = { phase: null, baseSeq: null, pending: false, awaitingLiveAgeMs: null, awaitingLiveSocketGeneration: null };
  assert.deepEqual(terminalBootstrapAttemptDetails(), nulls, 'no input at all is all-unknown');
  assert.deepEqual(terminalBootstrapAttemptDetails({ snapshot: null, pending: null, awaitingLive: null, now: null }), nulls,
    'explicit nulls (and the null-coercible `now`) are unknown, not 0');
  // `pending` is strict: only a real boolean true counts, so a truthy string/1 from a malformed
  // caller cannot be reported as an actual pending attempt.
  assert.equal(terminalBootstrapAttemptDetails({ pending: 'true' }).pending, false);
  assert.equal(terminalBootstrapAttemptDetails({ pending: 1 }).pending, false);
  assert.equal(terminalBootstrapAttemptDetails({ pending: true }).pending, true);
  // Snapshot facts: a non-string phase and a non-safe-integer/null baseSeq are unknown. `'7'`
  // and `7.5`/`-1` must NOT be coerced into a valid baseSeq (missing is not 0).
  assert.deepEqual(
    terminalBootstrapAttemptDetails({ snapshot: { phase: 42, baseSeq: '7' }, now: 0 }),
    { ...nulls, baseSeq: null, phase: null },
  );
  for (const baseSeq of ['7', 7.5, -1, NaN, Infinity, null, undefined]) {
    assert.equal(terminalBootstrapAttemptDetails({ snapshot: { baseSeq }, now: 0 }).baseSeq, null,
      `snapshot.baseSeq ${JSON.stringify(baseSeq)} is unknown`);
  }
  for (const phase of ['', 0, null, undefined, {}]) {
    assert.equal(terminalBootstrapAttemptDetails({ snapshot: { phase }, now: 0 }).phase, null,
      `snapshot.phase ${JSON.stringify(phase)} is unknown`);
  }
});

test('terminalBootstrapAttemptDetails: the two awaiting-live scalars are nullable independently', () => {
  const now = 1_000;
  // Only `since` present: the age is known, the generation is not.
  assert.deepEqual(
    terminalBootstrapAttemptDetails({ awaitingLive: { since: 900 }, now }),
    { phase: null, baseSeq: null, pending: false, awaitingLiveAgeMs: 100, awaitingLiveSocketGeneration: null },
  );
  // Only a generation present: the generation is known (including 0), the age is not.
  assert.deepEqual(
    terminalBootstrapAttemptDetails({ awaitingLive: { socketGeneration: 0 }, now }),
    { phase: null, baseSeq: null, pending: false, awaitingLiveAgeMs: null, awaitingLiveSocketGeneration: 0 },
  );
  // A numeric STRING is not a number here -- raw validation, no coercion.
  const stringSince = terminalBootstrapAttemptDetails({ awaitingLive: { since: '900', socketGeneration: '2' }, now });
  assert.equal(stringSince.awaitingLiveAgeMs, null);
  assert.equal(stringSince.awaitingLiveSocketGeneration, null);
  // Malformed individual fields (NaN / negative / fractional) stay unknown without poisoning the
  // other one -- and a missing `now` only costs the age, not the generation.
  const malformed = terminalBootstrapAttemptDetails({ awaitingLive: { since: NaN, socketGeneration: -1 }, now });
  assert.equal(malformed.awaitingLiveAgeMs, null);
  assert.equal(malformed.awaitingLiveSocketGeneration, null);
  const fractionalGen = terminalBootstrapAttemptDetails({ awaitingLive: { since: 400, socketGeneration: 1.5 }, now });
  assert.equal(fractionalGen.awaitingLiveAgeMs, 600);
  assert.equal(fractionalGen.awaitingLiveSocketGeneration, null);
  const noClock = terminalBootstrapAttemptDetails({ awaitingLive: { since: 400, socketGeneration: 1 } });
  assert.equal(noClock.awaitingLiveAgeMs, null);
  assert.equal(noClock.awaitingLiveSocketGeneration, 1);
});

test('terminalBootstrapAttemptDetails: reads only the supplied clock and never mutates its inputs', () => {
  const snapshot = { phase: 'await-result', baseSeq: 12 };
  const awaitingLive = { since: 100, socketGeneration: 2, reason: 'untouched' };
  const originalNow = Date.now;
  let details;
  Date.now = () => { throw new Error('the pure formatter must use the supplied now, not the wall clock'); };
  try {
    details = terminalBootstrapAttemptDetails({ snapshot, pending: true, awaitingLive, now: 500 });
  } finally {
    Date.now = originalNow;
  }
  assert.deepEqual(details, {
    phase: 'await-result', baseSeq: 12, pending: true, awaitingLiveAgeMs: 400, awaitingLiveSocketGeneration: 2,
  });
  assert.deepEqual(snapshot, { phase: 'await-result', baseSeq: 12 }, 'the client snapshot is inspected, never mutated');
  assert.deepEqual(awaitingLive, { since: 100, socketGeneration: 2, reason: 'untouched' },
    'the armed awaiting-live wait is inspected, never mutated');
});

const { getWsAuthRule } = require('../lib/auth-rules');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');

test('cold bootstrap accepts only the stable request shape', () => {
  assert.deepEqual(parseTerminalBootstrapRequest({
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 8, knownProcessGeneration: 3,
  }), {
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 8, knownProcessGeneration: 3,
    focused: false, clientBufferLength: 0,
  });
  assert.throws(() => parseTerminalBootstrapRequest({ type: 'terminal-bootstrap', id: 'session-a' }), /lastAppliedSeq/);
  assert.throws(() => parseTerminalBootstrapRequest({ type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 0, knownProcessGeneration: 1, activationEpoch: 1 }), /unexpected/);
});

// The request's optional `clientBufferLength` -- the client's own
// xterm normal-buffer row count -- is what the server keys its base-vs-keyframe decision on.
test('cold bootstrap request carries an optional `clientBufferLength`', () => {
  assert.equal(parseTerminalBootstrapRequest({
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 0, knownProcessGeneration: 0, clientBufferLength: 12000,
  }).clientBufferLength, 12000);
  assert.equal(parseTerminalBootstrapRequest({
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 0, knownProcessGeneration: 0,
  }).clientBufferLength, 0);
  assert.throws(() => parseTerminalBootstrapRequest({
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 0, knownProcessGeneration: 0, clientBufferLength: -1,
  }), /clientBufferLength/);
  // Client factory: only on the wire when > 0, same absent-otherwise pattern as `focused`.
  const client = createTerminalBootstrapClient();
  assert.deepEqual(client.request('session-a', 4, 2, { clientBufferLength: 500 }),
    { type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 4, knownProcessGeneration: 2, clientBufferLength: 500 });
  assert.deepEqual(Object.keys(client.request('session-b', 0, 0, { clientBufferLength: 0 })),
    ['type', 'id', 'lastAppliedSeq', 'knownProcessGeneration']);
});

test('cold bootstrap request carries an optional in-band `focused` hint', () => {
  // Parser: optional boolean, absent -> false, anything else rejected.
  assert.equal(parseTerminalBootstrapRequest({
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 0, knownProcessGeneration: 0, focused: true,
  }).focused, true);
  assert.equal(parseTerminalBootstrapRequest({
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 0, knownProcessGeneration: 0,
  }).focused, false);
  assert.throws(() => parseTerminalBootstrapRequest({
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 0, knownProcessGeneration: 0, focused: 'yes',
  }), /focused must be a boolean/);
  // Client factory: the hint is on the wire only when true; a background request keeps the
  // exact pre-existing four-key shape.
  const client = createTerminalBootstrapClient();
  assert.deepEqual(client.request('session-a', 4, 2, { focused: true }),
    { type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 4, knownProcessGeneration: 2, focused: true });
  assert.deepEqual(Object.keys(client.request('session-b', 0, 0)),
    ['type', 'id', 'lastAppliedSeq', 'knownProcessGeneration']);
  assert.deepEqual(Object.keys(client.request('session-c', 0, 0, { focused: false })),
    ['type', 'id', 'lastAppliedSeq', 'knownProcessGeneration']);
});

// gridRevision/surfaceEpoch ride every mode now -- the reservation's own
// proof, so the browser can commit a real baseline tuple from the bootstrap seed.
test('cold bootstrap composes exactly one unchanged or base response', () => {
  assert.deepEqual(composeTerminalBootstrapResult({ id: 'session-a', baseSeq: 8, unchanged: true, gridRevision: 5, surfaceEpoch: 1 }), {
    type: 'terminal-bootstrap-result', id: 'session-a', mode: 'unchanged', baseSeq: 8, gridRevision: 5, surfaceEpoch: 1,
  });

  const result = composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, cols: 80, rows: 24, ansi: '\u001b[Hready', gridRevision: 5, surfaceEpoch: 1,
  });
  assert.deepEqual(result, {
    type: 'terminal-bootstrap-result', id: 'session-a', mode: 'base', baseSeq: 8,
    cols: 80, rows: 24, ansi: '\u001b[Hready', gridRevision: 5, surfaceEpoch: 1,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_TERMINAL_BOOTSTRAP_BYTES);
});

test('composeTerminalBootstrapResult requires gridRevision/surfaceEpoch, validated like baseSeq', () => {
  assert.throws(() => composeTerminalBootstrapResult({ id: 'session-a', baseSeq: 8, unchanged: true }), /gridRevision/);
  assert.throws(() => composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, unchanged: true, gridRevision: 5,
  }), /surfaceEpoch/);
  assert.throws(() => composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, unchanged: true, gridRevision: -1, surfaceEpoch: 1,
  }), /gridRevision/);
});

// mode:'keyframe' carries the same id/baseSeq/cols/rows/ansi shape as
// 'base' -- no lazyHistory -- and never carries a serialize()-style RIS/ESC[3J preamble; the
// producer (headless-term-service.js) is what guarantees the ansi itself is RIS/3J-free.
test('cold bootstrap composes a keyframe response with no lazyHistory field', () => {
  const result = composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, cols: 80, rows: 24, ansi: '\u001b[1;1H\u001b[0mready', mode: 'keyframe', gridRevision: 5, surfaceEpoch: 1,
  });
  assert.deepEqual(result, {
    type: 'terminal-bootstrap-result', id: 'session-a', mode: 'keyframe', baseSeq: 8,
    cols: 80, rows: 24, ansi: '\u001b[1;1H\u001b[0mready', gridRevision: 5, surfaceEpoch: 1,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_TERMINAL_BOOTSTRAP_BYTES);
});

test('composeTerminalBootstrapResult rejects an unknown mode', () => {
  assert.throws(() => composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, cols: 80, rows: 24, ansi: '', mode: 'legacy', gridRevision: 5, surfaceEpoch: 1,
  }), /mode must be base or keyframe/);
});

// A fresh page/reload or post-restart
// resume attaches via terminal-bootstrap, which used to carry NO mouse state, so an idle
// session's wheel had nothing to route on until the app next produced output. The bootstrap
// result now carries the mirror's own tracking/encoding from the same serialize() moment.
test('composeTerminalBootstrapResult carries the mirror mouse state on a base result', () => {
  const result = composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, cols: 80, rows: 24, ansi: '\u001b[Hready', gridRevision: 5, surfaceEpoch: 1,
    mouse: { tracking: 'any', encoding: 'sgr' },
  });
  assert.deepEqual(result.mouse, { tracking: 'any', encoding: 'sgr' });
});

test('composeTerminalBootstrapResult reports no mouse tracking honestly', () => {
  const result = composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, cols: 80, rows: 24, ansi: '\u001b[Hready', gridRevision: 5, surfaceEpoch: 1,
    mouse: { tracking: 'none', encoding: 'x10' },
  });
  assert.deepEqual(result.mouse, { tracking: 'none', encoding: 'x10' });
});

test('composeTerminalBootstrapResult normalizes an unrecognized mouse shape to the fail-closed default', () => {
  const result = composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, cols: 80, rows: 24, ansi: '\u001b[Hready', gridRevision: 5, surfaceEpoch: 1,
    mouse: { tracking: 'bogus', encoding: 'bogus' },
  });
  assert.deepEqual(result.mouse, { tracking: 'none', encoding: 'x10' });
});

test('composeTerminalBootstrapResult mouse field is optional and omits the key when absent', () => {
  const result = composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, cols: 80, rows: 24, ansi: '\u001b[Hready', gridRevision: 5, surfaceEpoch: 1,
  });
  assert.equal('mouse' in result, false);
});

test('composeTerminalBootstrapResult carries the mirror mouse state on an unchanged result too', () => {
  const result = composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 8, unchanged: true, gridRevision: 5, surfaceEpoch: 1,
    mouse: { tracking: 'vt200', encoding: 'urxvt' },
  });
  assert.deepEqual(result.mouse, { tracking: 'vt200', encoding: 'urxvt' });
});

// The base bootstrap payload is now the
// mirror's OWN scrollback (up to MIRROR_FOREGROUND_ROWS), not just the viewport, so it can exceed
// the 1 MiB cap. When it does, truncation must keep the TAIL (the live viewport + newest rows) --
// the head is the OLDEST mirror rows, which are exactly the ones the archive can least afford to
// silently gap. The trailing marker proves the kept bytes are the END of the input, not the start.
test('oversized cold serialization truncates to a base that ACKs and readies without a pending gate, keeping the TAIL', () => {
  const enormous = '\u001b[31m' + '😀x'.repeat(400000) + 'TAIL-MARKER';
  const result = truncateBootstrapAnsi(enormous, (ansi) => composeTerminalBootstrapResult({
    id: 'cold-oversized', baseSeq: 41, cols: 120, rows: 30, ansi, gridRevision: 5, surfaceEpoch: 1,
  }));
  assert.equal(result.mode, 'base');
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= MAX_TERMINAL_BOOTSTRAP_BYTES);
  assert.ok(result.ansi.length < enormous.length, 'truncation actually occurred for this oversized input');
  assert.ok(result.ansi.endsWith('TAIL-MARKER'), 'kept bytes are the END (tail) of the input, not the head');
  assert.equal(enormous.endsWith(result.ansi), true, 'the kept bytes are an exact suffix of the input');
  const client = createTerminalBootstrapClient();
  client.request('cold-oversized', 0, 0);
  assert.equal(client.acceptResult(result), 'apply-base');
  assert.deepEqual(client.ackBase('cold-oversized', 41), {
    type: 'terminal-bootstrap-ack', id: 'cold-oversized', baseSeq: 41,
  });
  assert.equal(client.confirmReady('cold-oversized', 41), true);
  assert.equal(client.snapshot('cold-oversized'), null);
});

test('cold bootstrap rejects unstable legacy data, invalid base grids, and oversized UTF-8 output', () => {
  assert.throws(() => composeTerminalBootstrapResult({ id: 'session-a', baseSeq: 1, cols: 0, rows: 24, ansi: '', gridRevision: 5, surfaceEpoch: 1 }), /cols/);
  assert.throws(() => composeTerminalBootstrapResult({ id: 'session-a', baseSeq: 1, cols: 80, rows: Infinity, ansi: '', gridRevision: 5, surfaceEpoch: 1 }), /rows/);
  assert.throws(() => composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 1, cols: 80, rows: 24, ansi: '', gridRevision: 5, surfaceEpoch: 1, grantToken: 'no',
  }), /unexpected/);
  assert.throws(() => composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 1, cols: 80, rows: 24, gridRevision: 5, surfaceEpoch: 1, ansi: '🙂'.repeat(MAX_TERMINAL_BOOTSTRAP_BYTES),
  }), /1 MiB/); // Cap raised 256 KiB -> 1 MiB (a 2000-row x 200-col serialize can exceed 256 KiB)
});

test('cold bootstrap client gates deltas until server-ready and then retires to the normal StateSync owner', () => {
  const client = createTerminalBootstrapClient();
  assert.deepEqual(client.request('session-a', 8, 3), {
    type: 'terminal-bootstrap', id: 'session-a', lastAppliedSeq: 8, knownProcessGeneration: 3,
  });
  assert.equal(client.validateDelta('session-a', { seq: 9, baseSeq: 8 }), 'gate-base');
  assert.equal(client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'session-a', mode: 'base', baseSeq: 8,
    cols: 80, rows: 24, ansi: '\u001b[Hready', gridRevision: 5, surfaceEpoch: 1,
  }), 'apply-base');
  assert.equal(client.validateDelta('session-a', { seq: 9, baseSeq: 8 }), 'gate-ack');
  assert.deepEqual(client.ackBase('session-a', 8), {
    type: 'terminal-bootstrap-ack', id: 'session-a', baseSeq: 8,
  });
  assert.equal(client.validateDelta('session-a', { seq: 10, baseSeq: 8 }), 'gate-ready');
  assert.equal(client.confirmReady('session-a', 8), true);
  assert.equal(client.snapshot('session-a'), null, 'ready retires bootstrap state');
  assert.equal(client.validateDelta('session-a', { seq: 10, baseSeq: 8 }), 'unmanaged',
    'StateSync owns all post-ready sequence, keyframe, and supersession handling');
});

test('bootstrap ACK leaves the client closed to deltas and raw input until its exact server-ready proof arrives', () => {
  const client = createTerminalBootstrapClient();
  client.request('ready-session', 4, 1);
  client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'ready-session', mode: 'base', baseSeq: 4,
    cols: 80, rows: 24, ansi: '', gridRevision: 3, surfaceEpoch: 1,
  });
  assert.deepEqual(client.ackBase('ready-session', 4), {
    type: 'terminal-bootstrap-ack', id: 'ready-session', baseSeq: 4,
  });
  assert.equal(client.snapshot('ready-session').phase, 'await-ready');
  assert.equal(client.validateDelta('ready-session', { seq: 5, baseSeq: 4 }), 'gate-ready');
  assert.equal(client.confirmReady('ready-session', 3), false, 'wrong base cannot unlock the route');
  assert.equal(client.confirmReady('ready-session', 4), true);
  assert.equal(client.snapshot('ready-session'), null);
  assert.equal(client.validateDelta('ready-session', { seq: 5, baseSeq: 4 }), 'unmanaged');
});

test('terminal bootstrap ready accepts exactly its minimal server proof', () => {
  assert.deepEqual(parseTerminalBootstrapReady({
    type: 'terminal-bootstrap-ready', id: 'ready-session', baseSeq: 4,
  }), { type: 'terminal-bootstrap-ready', id: 'ready-session', baseSeq: 4 });
  assert.throws(() => parseTerminalBootstrapReady({
    type: 'terminal-bootstrap-ready', id: 'ready-session', baseSeq: 4, route: 'unsafe',
  }), /unexpected/);
});

test('terminal bootstrap flush completion requires an exact safe monotonic watermark', () => {
  assert.deepEqual(parseTerminalBootstrapFlushComplete({
    type: 'terminal-bootstrap-flush-complete', id: 'ready-session', baseSeq: 4, throughSeq: 4,
  }), { type: 'terminal-bootstrap-flush-complete', id: 'ready-session', baseSeq: 4, throughSeq: 4 });
  assert.throws(() => parseTerminalBootstrapFlushComplete({
    type: 'terminal-bootstrap-flush-complete', id: 'ready-session', baseSeq: 4, throughSeq: 3,
  }), /throughSeq/);
  assert.throws(() => parseTerminalBootstrapFlushComplete({
    type: 'terminal-bootstrap-flush-complete', id: 'ready-session', baseSeq: 4, throughSeq: Number.MAX_SAFE_INTEGER + 1,
  }), /throughSeq/);
  assert.throws(() => parseTerminalBootstrapFlushComplete({
    type: 'terminal-bootstrap-flush-complete', id: 'ready-session', baseSeq: 4, throughSeq: 4, extra: true,
  }), /unexpected/);
});

test('bootstrap has no post-ready frame cursor and leaves normal stream frames unmanaged', () => {
  const client = createTerminalBootstrapClient();
  assert.equal(client.validateDelta('warm-session', { seq: 99, baseSeq: 98 }), 'unmanaged');
  client.request('bootstrap-session', 7, 3);
  client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'bootstrap-session', mode: 'base', baseSeq: 7,
    cols: 80, rows: 24, ansi: '', gridRevision: 3, surfaceEpoch: 1,
  });
  client.ackBase('bootstrap-session', 7);
  client.confirmReady('bootstrap-session', 7);
  assert.equal(client.validateDelta('bootstrap-session', { seq: 2, baseSeq: 7 }), 'unmanaged');
  assert.equal(client.reserveDelta, undefined);
  assert.equal(client.commitDelta, undefined);
  assert.equal(client.rejectDelta, undefined);
});

test('bootstrap cancellation discards a failed base attempt so the same session can retry', () => {
  const client = createTerminalBootstrapClient();
  client.request('retry-session', 4, 2);
  assert.equal(client.cancel('retry-session'), true);
  assert.equal(client.validateDelta('retry-session', { seq: 5, baseSeq: 4 }), 'unmanaged');
  assert.deepEqual(client.request('retry-session', 4, 2), {
    type: 'terminal-bootstrap', id: 'retry-session', lastAppliedSeq: 4, knownProcessGeneration: 2,
  });
});

test('cold bootstrap client rejects result shapes contaminated by legacy activation data', () => {
  const client = createTerminalBootstrapClient();
  client.request('session-a', 8, 3);
  assert.throws(() => client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'session-a', mode: 'base', baseSeq: 8,
    cols: 80, rows: 24, ansi: '', gridRevision: 3, surfaceEpoch: 1, activationEpoch: 99,
  }), /unexpected/);
});

test('cold bootstrap client rejects incomplete base and stale unchanged replies', () => {
  const client = createTerminalBootstrapClient();
  client.request('session-a', 8, 3);
  assert.throws(() => client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'session-a', mode: 'base', baseSeq: 8,
    rows: 24, ansi: '', gridRevision: 3, surfaceEpoch: 1,
  }), /cols must be a positive integer/);
  assert.equal(client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'session-a', mode: 'unchanged', baseSeq: 7, gridRevision: 3, surfaceEpoch: 1,
  }), 'stale-result');
});

test('cold bootstrap request and ACK are remote-readable viewer controls', () => {
  for (const type of ['terminal-bootstrap', 'terminal-bootstrap-ack']) {
    const rule = getWsAuthRule(type);
    assert.equal(rule.scope, 'read');
    assert.equal(rule.mutation, false);
    assert.equal(rule.stepUp, 'never');
  }
});

// truncateBootstrapAnsi now keeps the TAIL (the live viewport + newest scrollback), not the
// head -- a base bootstrap payload can now carry the mirror's own scrollback (up to
// MIRROR_FOREGROUND_ROWS), and the OLDEST rows are the ones the identity anchor can least afford
// to silently gap, so they are what gets dropped on an oversized payload, never the newest.
test('bootstrap ANSI truncation never tears CSI, OSC, UTF-8, or surrogate boundaries, and keeps the TAIL', () => {
  const oversized = `HEAD-MARKER\u001b[38;2;255;0;0m${'🙂'.repeat(400_000)}\u001b]8;;https://example.test/very-long-url\u0007tail-end-marker`;
  const result = truncateBootstrapAnsi(oversized, (ansi) => composeTerminalBootstrapResult({
    id: 'session-a', baseSeq: 0, cols: 80, rows: 24, ansi, gridRevision: 5, surfaceEpoch: 1,
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_TERMINAL_BOOTSTRAP_BYTES);
  assert.equal(/\u001b\[[^@-~]*$/.test(result.ansi), false, 'CSI must be complete');
  assert.equal(/\u001b\][^\u0007\u001b]*$/.test(result.ansi), false, 'OSC must be complete');
  assert.equal(/[\ud800-\udbff]$/.test(result.ansi), false, 'must not end on a high surrogate');
  assert.ok(result.ansi.length < oversized.length, 'truncation actually occurred for this oversized input');
  assert.equal(result.ansi.includes('HEAD-MARKER'), false, 'the OLDEST (head) bytes are the ones dropped');
  assert.ok(result.ansi.endsWith('tail-end-marker'), 'the newest (tail) bytes are kept intact');
  assert.equal(oversized.endsWith(result.ansi), true, 'the kept bytes are an exact suffix of the input');
});

test('bootstrap reservation captures the frame-emitter cursor, never a divergent mirror mutation counter', () => {
  const grid = { cols: 80, rows: 24, rowAnsi: Array(24).fill(''), rowDigests: Array(24).fill('0'.repeat(64)), cursor: { row: 1, col: 1 }, baseRow: 0, bufferType: 'normal' };
  const emitter = createFrameEmitter({ extractGrid: () => grid });
  emitter.reserveBootstrap('session-a', { clientId: 'client-a', socketGeneration: 1, baseSeq: 0 });
  // The reservation draws baseSeq from the session's ONE seq allocator (`nextSeq`,
  // not a per-delivery `seq` -- that field was removed).
  emitter._stateForTest('session-a').nextSeq = 17;
  const reservation = emitter.reserveBootstrap('session-a', {
    clientId: 'client-a', socketGeneration: 1, baseSeq: 9_999,
  });
  assert.equal(reservation.baseSeq, 17);
});

test('idle bootstrap flush returns a receipt through the committed baseline without emitting a frame', () => {
  const grid = {
    cols: 8, rows: 1, rowAnsi: ['base'], rowDigests: ['a'.repeat(64)],
    cursor: { row: 1, col: 4, visible: true }, baseRow: 0, bufferType: 'normal',
  };
  const sent = [];
  const emitter = createFrameEmitter({ extractGrid: () => grid, send: (_id, frame) => sent.push(frame) });
  const reservation = emitter.reserveBootstrap('idle-session', { clientId: 'client-a', socketGeneration: 1 });
  assert.equal(emitter.activateBootstrap('idle-session', {
    clientId: 'client-a', socketGeneration: 1, baseSeq: reservation.baseSeq,
  }), true);
  assert.deepEqual(emitter.flushBootstrap('idle-session', { clientId: 'client-a', socketGeneration: 1 }), {
    accepted: true, throughSeq: reservation.baseSeq,
  });
  assert.equal(sent.length, 0, 'an unchanged bootstrap must not invent a frame');
  assert.deepEqual(emitter.flushBootstrap('idle-session', { clientId: 'missing', socketGeneration: 1 }), {
    accepted: false, throughSeq: 0,
  });
});

test('bootstrap reservation installs the exact truncated-replay grid before releasing the live tail', () => {
  const live = {
    cols: 12, rows: 2,
    rowAnsi: ['prefix-final-marker', ''],
    rowDigests: ['a'.repeat(64), 'b'.repeat(64)],
    cursor: { row: 1, col: 12, visible: true }, baseRow: 0, bufferType: 'normal',
  };
  const replay = {
    cols: 12, rows: 2,
    rowAnsi: ['prefix-', ''],
    rowDigests: ['c'.repeat(64), 'b'.repeat(64)],
    cursor: { row: 1, col: 8, visible: true }, baseRow: 0, bufferType: 'normal',
  };
  const sent = [];
  const emitter = createFrameEmitter({ extractGrid: () => live, send: (_id, frame) => sent.push(frame) });
  const reservation = emitter.reserveBootstrap('session-a', {
    clientId: 'client-a', socketGeneration: 1, gridOverride: replay,
  });
  assert.equal(emitter.activateBootstrap('session-a', {
    clientId: 'client-a', socketGeneration: 1, baseSeq: reservation.baseSeq,
  }), true);
  const delivery = Array.from(emitter._stateForTest('session-a').clients.values())[0];
  assert.equal(delivery.state.ackedGrid.rowAnsi[0], 'prefix-',
    'the browser baseline must match the ANSI prefix actually sent, not the live mirror');
  const receipt = emitter.flushBootstrap('session-a', { clientId: 'client-a', socketGeneration: 1 });
  assert.deepEqual(receipt, { accepted: true, throughSeq: sent.at(-1).seq });
  assert.equal(sent.length, 1, 'the omitted live tail releases in one ordered post-ACK frame');
  assert.equal(sent[0].seq, reservation.baseSeq + 1);
  assert.equal(sent[0].baseSeq, reservation.baseSeq);
  assert.match(sent[0].ansiPatch, /final-marker/);
});

test('bootstrap reservation removes an old delivery and ignores late attach until activation', () => {
  let grid = {
    cols: 8, rows: 1, rowAnsi: ['base'], rowDigests: ['a'.repeat(64)],
    cursor: { row: 1, col: 4, visible: true }, baseRow: 0, bufferType: 'normal',
  };
  const sent = [];
  const emitter = createFrameEmitter({ extractGrid: () => grid, send: (_id, frame) => sent.push(frame) });
  emitter.noteClientAttached('session-a', 'client-a', { socketGeneration: 1 });
  sent.length = 0;
  const reservation = emitter.reserveBootstrap('session-a', { clientId: 'client-a', socketGeneration: 1 });
  grid = { ...grid, rowAnsi: ['changed'], rowDigests: ['b'.repeat(64)] };
  emitter.onMirrorUpdated('session-a');
  emitter.noteClientAttached('session-a', 'client-a', { socketGeneration: 1 });
  emitter.onMirrorUpdated('session-a');
  assert.equal(sent.length, 0, `no delivery may exist while the base is awaiting ACK: ${JSON.stringify(sent)}`);
  assert.equal(emitter.activateBootstrap('session-a', {
    clientId: 'client-a', socketGeneration: 1, baseSeq: reservation.baseSeq,
  }), true);
  const receipt = emitter.flushBootstrap('session-a', { clientId: 'client-a', socketGeneration: 1 });
  assert.deepEqual(receipt, { accepted: true, throughSeq: sent.at(-1).seq });
  assert.equal(sent.length, 1, 'the held tail releases only after activation');
});

// reserve → 5 mirror updates (from an UNRELATED
// live delivery, concurrent output) → ack → activate → flush. reserveBootstrap draws
// baseSeq from the session's one seq allocator; every seq minted by the concurrent deliveries
// while the reservation was pending must be strictly less than the new delivery's first
// post-activation frame's seq (one monotonic allocator, never reused).
//
// This deletes `activateBootstrap`'s `state.baselineInvalid = true` (the earlier deviation) now
// that `terminal-bootstrap-result` carries gridRevision/surfaceEpoch -- the browser can
// verify a real delta against the reserved base, so the first post-activation frame is a plain
// DELTA on the reservation's own base, not a forced keyframe.
test('a bootstrap reservation activated under concurrent output produces a delta on the reservation base, strictly newer than everything minted meanwhile', () => {
  let grid = {
    cols: 8, rows: 1, rowAnsi: ['base'], rowDigests: ['a'.repeat(64)],
    cursor: { row: 1, col: 4, visible: true }, baseRow: 0, bufferType: 'normal',
  };
  const sent = [];
  const emitter = createFrameEmitter({ extractGrid: () => grid, send: (_id, frame) => sent.push(frame) });

  // An unrelated, already-live viewer keeps producing frames while client-a's bootstrap is pending.
  emitter.noteClientAttached('session-a', 'other-viewer', { socketGeneration: 1 });
  const otherFirst = sent.at(-1);
  emitter.onAck('session-a', otherFirst.seq, { clientId: 'other-viewer', socketGeneration: 1 });

  const nextSeqAtReserve = emitter._stateForTest('session-a').nextSeq;
  const reservation = emitter.reserveBootstrap('session-a', { clientId: 'client-a', socketGeneration: 1 });
  assert.equal(reservation.baseSeq, nextSeqAtReserve, 'reserveBootstrap draws baseSeq from session.nextSeq at reserve time');

  const concurrentSeqs = [];
  for (let i = 0; i < 5; i += 1) {
    grid = { ...grid, rowAnsi: [`changed-${i}`], rowDigests: [String(i).repeat(64).slice(0, 64)] };
    emitter.onMirrorUpdated('session-a');
    const frame = sent.at(-1);
    concurrentSeqs.push(frame.seq);
    emitter.onAck('session-a', frame.seq, { clientId: 'other-viewer', socketGeneration: 1 });
  }
  assert.equal(concurrentSeqs.length, 5);

  assert.equal(emitter.activateBootstrap('session-a', {
    clientId: 'client-a', socketGeneration: 1, baseSeq: reservation.baseSeq,
  }), true);
  const receipt = emitter.flushBootstrap('session-a', { clientId: 'client-a', socketGeneration: 1 });
  const firstFrame = sent.filter((f) => f.targetClientId === 'client-a').at(-1);
  assert.deepEqual(receipt, { accepted: true, throughSeq: firstFrame.seq });
  // A plain delta on the reservation's own base -- no forced keyframe now that
  // activateBootstrap no longer marks the delivery baselineInvalid.
  assert.equal(firstFrame.baseSeq, reservation.baseSeq, 'the first post-activation frame is a delta on the reservation base');
  assert.equal(firstFrame.baseGridRevision, reservation.gridRevision, 'the delta\'s base gridRevision matches the reservation');
  for (const concurrentSeq of concurrentSeqs) {
    assert.ok(firstFrame.seq > concurrentSeq, `first frame seq ${firstFrame.seq} must exceed concurrent seq ${concurrentSeq}`);
  }
});

// A repaint is not complete until the cursor is placed. `appendBootstrapCursor` is the server-side
// twin of the client's own frame rule (public/js/state-sync-client.js:938-942): CUP to the mirror's
// 1-based row/col, then DECTCEM ?25h/?25l. It is a pure string append -- no parsing, no re-extract.
test('appendBootstrapCursor appends the cursor tail the client appends for frames', () => {
  assert.equal(appendBootstrapCursor('X', { row: 43, col: 3, visible: true }), 'X\x1b[43;3H\x1b[?25h');
  assert.equal(appendBootstrapCursor('X', { row: 43, col: 3, visible: true }).endsWith('\x1b[?25h'), true);
});

test('appendBootstrapCursor emits ?25l for a hidden cursor', () => {
  assert.equal(appendBootstrapCursor('X', { row: 4, col: 9, visible: false }), 'X\x1b[4;9H\x1b[?25l');
  assert.equal(appendBootstrapCursor('X', { row: 4, col: 9, visible: false }).endsWith('\x1b[?25l'), true);
});

test('appendBootstrapCursor changes nothing without a positive integer row/col', () => {
  assert.equal(appendBootstrapCursor('X', null), 'X');
  assert.equal(appendBootstrapCursor('X', undefined), 'X');
  assert.equal(appendBootstrapCursor('X', { row: 0, col: 3, visible: true }), 'X');
  assert.equal(appendBootstrapCursor('X', { row: 2.5, col: 1, visible: true }), 'X');
  assert.equal(appendBootstrapCursor('X', { row: 3, col: 0, visible: true }), 'X');
  assert.equal(appendBootstrapCursor('X', 'cursor'), 'X');
});

// The keyframe bootstrap ansi is the frame emitter's own repaint (CUP+SGR0+EL2 per row) with the
// cursor tail appended from the SAME grid object -- one extract, one instant, so body and tail can
// never describe two different frames.
test('keyframeBootstrapAnsi repaints every row and ends at the grid cursor', () => {
  const grid = { cols: 5, rows: 2, rowAnsi: ['hello', 'world'], cursor: { row: 2, col: 3, visible: true } };
  const ansi = keyframeBootstrapAnsi(grid);
  // Body: clear+repaint both rows; tail: CUP to (2,3) then ?25h -- the very last bytes.
  assert.match(ansi, /\x1b\[1;1H\x1b\[0m\x1b\[2K/);
  assert.match(ansi, /\x1b\[2;1H\x1b\[0m\x1b\[2K/);
  assert.equal(ansi.endsWith('\x1b[2;3H\x1b[?25h'), true);
  assert.equal(ansi.includes('\x1bc'), false, 'no RIS');
  assert.equal(ansi.includes('\x1b[3J'), false, 'no scrollback clear');
});

test('keyframeBootstrapAnsi of a cursorless grid is the bare repaint', () => {
  const grid = { cols: 5, rows: 1, rowAnsi: ['hi'] };
  const ansi = keyframeBootstrapAnsi(grid);
  assert.equal(ansi, '\x1b[?2026h\x1b[1;1H\x1b[0m\x1b[2K\x1b[1;1H\x1b[0mhi\x1b[?2026l');
});

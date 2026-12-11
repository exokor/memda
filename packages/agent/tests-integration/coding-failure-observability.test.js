'use strict';

// Observability for coding-agent failures that
// previously produced ZERO durable signal.
//
// Three independent gaps, three fixes:
// - coding-orchestrator.js's finalizeDeferredProviderFailure/direct-
//   appendPart choke point (~:6431-6480) used to skip BOTH writes whenever a
//   deferredFailureTurn existed but carried a null providerError (its own
//   decline guard). Now the orchestrator checks the deferred path's ACTUAL
//   return value and always writes directly when it declined.
// - stream-processor.js's slow_provider warning ladder skipped any
//   rung >= the stall bound, silently dropping the boundary rung for the
//   common case where a threshold equals the stall bound (e.g. the default
//   300s idle bound with SLOW_PROVIDER_WARNINGS_MS's 300_000 entry). Now a
//   synthetic boundary warning always fires exactly at the stall bound.
// - A single '[coding-failure]' console.warn line at the turn-result
//   choke point makes every failed turn greppable in crash-<tag>.log even
//   when the durable transcript is unavailable.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');

// CLAUDE.md test-hygiene rule: never set process.env at module top level -- set
// in before(), restore in after(). brain.js asserts
// MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM and captures MEMDA_DATA_DIR at require()
// time, and coding-orchestrator transitively loads brain.js, so the env writes
// (including the temp sessions dir) and the module requires happen inside
// before() (bound to these module-scope lets).
let runAgentLoop;
let nextStreamEvent;
let sessionsDir;
let previousAllowEmbeddedBrain;

test.before(() => {
  previousAllowEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  sessionsDir = useTempMemdaSessionsDir();
  ({ runAgentLoop } = require('../coding-orchestrator'));
  ({ nextStreamEvent } = require('../coding/stream-processor'));
});

test.after(() => {
  if (previousAllowEmbeddedBrain == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbeddedBrain;
  sessionsDir?.cleanup();
});

function makeCwd(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A minimal transcript stub matching the shape existing coding-orchestrator
// tests use (see 'falls back to claude-code runner...'). `onAppendPart` may
// throw to simulate a persistence failure for a specific record.
function makeTranscript(onAppendPart) {
  const records = [];
  return {
    records,
    ensureSession() {},
    appendUserMessage() {},
    appendRuntimeEvent() {},
    appendLaneEvent() {},
    appendPart(record) {
      onAppendPart?.(record);
      records.push(record);
      return record;
    },
  };
}

// A provider whose chatStream is a real async generator (never iterated in
// these tests — every scenario here fails BEFORE the provider stream is
// consumed, via a transcript write that throws during turn setup). This
// deterministically produces stream-processor's `failureKind: 'local'`
// classification (not 'provider'), so `turn.providerError` is null/absent —
// the incident shape ("A null-providerError failure writes
// NEITHER frame").
function makeNeverIteratedProvider() {
  return {
    type: 'fake-provider',
    capabilities: { streaming: true },
    async *chatStream() { /* never reached */ },
  };
}

test('a null-providerError deferred failure writes exactly ONE durable error part, carrying failureKind', async () => {
  const cwd = makeCwd('coding-failure-ac7a-');
  try {
    // Simulate the exact seam coding-orchestrator.js ~:6431-6480 must handle:
    // stream-processor.js's own step_start write throws, forcing a
    // failureKind:'local' turn with providerError null all the way up.
    // stream-processor.js's OWN local-runtime-failure branch (~:1004) already
    // best-effort-persists an 'error' part with `localRuntimeError: true` (no
    // failureKind) — simulate THAT specific write also transiently failing
    // (its own pre-existing silent catch swallows it), so the only 'error'
    // part that survives is the NEW orchestrator fallback write this fix adds.
    const transcript = makeTranscript((record) => {
      if (record.partType === 'step_start') throw new Error('boom: step_start write failed');
      if (record.partType === 'error' && record.data?.localRuntimeError === true) {
        throw new Error('transient: pre-existing local-failure persistence write failed');
      }
    });

    const result = await runAgentLoop('do the task', {
      cwd,
      provider: makeNeverIteratedProvider(),
      model: 'fake-model',
      maxTurns: 1,
      transcript,
    });

    assert.equal(result.success, false);
    assert.equal(result.status, 'error');

    const errorParts = transcript.records.filter((row) => row.partType === 'error');
    assert.equal(errorParts.length, 1, `expected exactly one durable error part, got ${errorParts.length}`);
    assert.ok(errorParts[0].data?.failureKind, 'the surviving error part must carry failureKind');
    assert.deepEqual(errorParts[0].data?.errors, result.errors);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('guard: appendPart throwing on the orchestrator fallback write logs and never throws', async () => {
  const cwd = makeCwd('coding-failure-ac7a-guard-');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const transcript = makeTranscript((record) => {
      if (record.partType === 'step_start') throw new Error('boom: step_start write failed');
      // Every 'error' part write fails (both stream-processor's own
      // best-effort local write AND the orchestrator's direct fallback).
      if (record.partType === 'error') throw new Error('persistence backend unavailable');
    });

    const result = await runAgentLoop('do the task', {
      cwd,
      provider: makeNeverIteratedProvider(),
      model: 'fake-model',
      maxTurns: 1,
      transcript,
    });

    assert.equal(result.success, false, 'a persistence failure must never surface as a thrown exception');
    assert.equal(transcript.records.filter((row) => row.partType === 'error').length, 0);
    assert.ok(
      warnings.some((line) => line.includes('[coding-failure] error-part persistence failed')),
      `expected a [coding-failure] error-part persistence failed line, got: ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = originalWarn;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('exactly one [coding-failure] log line per failed turn, with kind and a 200-char-capped detail', async () => {
  const cwd = makeCwd('coding-failure-ac7c-');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const bigMessage = `boom: ${'x'.repeat(400)}`;
    const transcript = makeTranscript((record) => {
      if (record.partType === 'step_start') throw new Error(bigMessage);
    });

    const result = await runAgentLoop('do the task', {
      cwd,
      provider: makeNeverIteratedProvider(),
      model: 'fake-model',
      maxTurns: 1,
      transcript,
    });

    assert.equal(result.success, false);
    const failureLines = warnings.filter((line) => line.startsWith('[coding-failure] kind='));
    assert.equal(failureLines.length, 1, `expected exactly one finalization line, got: ${JSON.stringify(warnings)}`);
    assert.match(failureLines[0], /kind=internal_error/);
    assert.ok(failureLines[0].includes('turn='), 'line must identify the turn');
    const detailMatch = failureLines[0].match(/detail=([\s\S]*)$/);
    assert.ok(detailMatch, 'line must carry a detail= segment');
    assert.ok(detailMatch[1].length <= 200, `detail segment must be capped at 200 chars, got ${detailMatch[1].length}`);
  } finally {
    console.warn = originalWarn;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('warning-rung scheduler emits all 4 rungs for a 300s stall bound, including the boundary rung', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings = [];
  const neverResolvingIterator = { next: () => new Promise(() => {}) };
  const pending = nextStreamEvent(neverResolvingIterator, {
    timeoutMs: 300_000,
    kind: 'idle',
    onSlow: (detail) => warnings.push(detail.elapsedMs),
    onStall: () => {},
  });
  const rejection = assert.rejects(pending);
  t.mock.timers.tick(300_000);
  await rejection;
  assert.deepEqual(warnings, [30_000, 60_000, 120_000, 300_000]);
});

test('warning-rung scheduler emits the 30s ladder rung plus a boundary warning at a 45s stall bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings = [];
  const neverResolvingIterator = { next: () => new Promise(() => {}) };
  const pending = nextStreamEvent(neverResolvingIterator, {
    timeoutMs: 45_000,
    kind: 'idle',
    onSlow: (detail) => warnings.push(detail.elapsedMs),
    onStall: () => {},
  });
  const rejection = assert.rejects(pending);
  t.mock.timers.tick(45_000);
  await rejection;
  assert.deepEqual(warnings, [30_000, 45_000]);
});

// The `stopped_early` verdict (success:false, exitCode 2) has
// six writers (finalize-legacy-exchange.js's cap/finalization paths,
// run-step.js's deadline path, on-error-policy.js's step_ceiling/deadline
// paths) and nothing recorded WHICH fired. Force one deterministically — the
// no-tool "about to do it" monologue that trips the no_progress_redrive
// loop-mechanism writer — and assert the single greppable
// `[coding-stopped-early] reason=<non-empty>` line names that reason.
test('a stopped_early run logs its reason exactly once', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-stopped-early-log-'));
  const warnLines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnLines.push(args.map((value) => String(value)).join(' ')); };
  try {
    const provider = {
      type: 'fake',
      // Same no-tool promise every turn; the redrive breaker stops the run
      // early (streamStatus='stopped_early', exitCode 2) instead of looping on.
      async chat() {
        return { content: 'Let me apply the changes now.', toolCalls: [], stopReason: 'end_turn', model: 'fake-1', provider: 'fake' };
      },
    };
    const result = await runAgentLoop('implement everything and test it well', {
      cwd,
      provider,
      model: 'fake-1',
      tools: [],
      maxTurns: 50,
    });

    assert.equal(result.status, 'stopped_early', JSON.stringify({ status: result.status, exitCode: result.exitCode, stopReason: result.stopReason }));
    assert.equal(result.exitCode, 2);
    const logged = warnLines.filter((line) => line.startsWith('[coding-stopped-early]'));
    assert.equal(logged.length, 1, `expected exactly one [coding-stopped-early] line, got ${JSON.stringify(logged)}`);
    assert.match(logged[0], /^\[coding-stopped-early\] reason=\S+ exit=2$/);
    assert.equal(logged[0], `[coding-stopped-early] reason=${result.stoppedEarly?.reason} exit=2`);
  } finally {
    console.warn = originalWarn;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

'use strict';

// Coverage for the phase-
// attribution fields (admitMs..postPaintMs, classifyFails/lastClassifyReason) appended to the
// [resume] line by _resumePhaseFields/_resumeClassifyFields in server.js.
//
// _logResumeOutcome and its dependent block live inline in server.js (a huge file with process-
// level side effects on require), so — matching this repo's established pattern (see
// tests/resume-span-coverage.test.js, tests/reflow-timeout-cache-fallback.test.js) — we extract
// the real function bodies via anchors and eval them into a sandboxed module with minimal stubs,
// rather than re-implementing the logic or requiring server.js directly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function slice(startAnchor, endAnchor) {
  const start = src.indexOf(startAnchor);
  assert.ok(start >= 0, `anchor not found: ${startAnchor}`);
  const end = src.indexOf(endAnchor, start);
  assert.ok(end > start, `end anchor not found after start: ${endAnchor}`);
  return src.slice(start, end);
}

// Same extraction window as tests/resume-span-coverage.test.js — it now also covers
// _resumePhaseFields/_resumeClassifyFields, which live between WARM_ACTIVATION_OUTCOMES and
// _logResumeOutcome inside this same anchored range.
function buildSandbox({ telemetryEnv, attemptState } = {}) {
  const body = slice(
    'function _resumeAttemptTimings(state, endedAt) {',
    '\n// Clear the authoritative flag.',
  );
  const consoleLines = [];
  const diagnostics = [];
  const sandbox = {
    process: { env: { CTM_RESUME_SPAN_TELEMETRY: telemetryEnv } },
    serverConfig: { CTM_RESUME_SPAN_TELEMETRY: telemetryEnv },
    console: { log: (line) => consoleLines.push(line) },
    normalizeAgentType: (t) => t || 'shell',
    detectAgentType: () => 'shell',
    recordSessionDiagnostic: (id, event, fields) => diagnostics.push({ id, event, fields }),
    _resumeAttemptTracker: { get: () => attemptState || null },
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${body}\nmodule.exports = { _logResumeOutcome, _resumePhaseFields, _resumeClassifyFields, _resumePreSpawnFields };`,
    sandbox,
  );
  return { ...sandbox.module.exports, consoleLines, diagnostics };
}

const PHASE_FIELDS = ['admitMs', 'spawnMs', 'ptyMs', 'firstOutMs', 'paintMs', 'postPaintMs', 'classifyFails', 'lastClassifyReason'];

function parseFields(line) {
  const out = {};
  for (const key of PHASE_FIELDS) {
    const m = new RegExp(`\\b${key}=(-?[^\\s]+)`).exec(line);
    out[key] = m ? m[1] : undefined;
  }
  return out;
}

test('a full cold resume carries all phase + classify-attribution fields on the [resume] line', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({});
  const activationRequestedAt = 1_000_000;
  const session = {
    id: 'phase0001-aaaa',
    cmd: ['claude'],
    _wakeStartedAt: activationRequestedAt,
    _wakePhases: {
      activationRequestedAt,
      gateAdmittedAt: activationRequestedAt + 10,
      spawnStartedAt: activationRequestedAt + 20,
      ptyStartedAt: activationRequestedAt + 40,
      firstOutputAt: activationRequestedAt + 300,
      tuiPaintedAt: activationRequestedAt + 800,
      promptReadyAt: activationRequestedAt + 5800,
    },
  };
  _logResumeOutcome(session, 'ready', { path: 'cold', endedAt: activationRequestedAt + 5800 });
  const line = consoleLines[0];
  assert.ok(line, 'expected a [resume] line');
  for (const key of PHASE_FIELDS) {
    assert.match(line, new RegExp(`\\b${key}=`), `missing field ${key}`);
  }
  const fields = parseFields(line);
  assert.equal(Number(fields.admitMs), 10);
  assert.equal(Number(fields.spawnMs), 20);
  assert.equal(Number(fields.ptyMs), 40);
  assert.equal(Number(fields.firstOutMs), 300);
  assert.equal(Number(fields.paintMs), 800);
  // postPaintMs is the headline metric: promptReady (5800) - tuiPainted (800) = 5000.
  assert.equal(Number(fields.postPaintMs), 5000);
});

test('phase values are monotonic and anchored at the click (admitMs <= spawnMs <= ptyMs <= firstOutMs <= paintMs)', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({});
  const activationRequestedAt = 2_000_000;
  const session = {
    id: 'phase0002-bbbb',
    cmd: ['codex'],
    _wakeStartedAt: activationRequestedAt,
    _wakePhases: {
      activationRequestedAt,
      gateAdmittedAt: activationRequestedAt + 5,
      spawnStartedAt: activationRequestedAt + 15,
      ptyStartedAt: activationRequestedAt + 35,
      firstOutputAt: activationRequestedAt + 1200,
      tuiPaintedAt: activationRequestedAt + 3800,
      promptReadyAt: activationRequestedAt + 163_000,
    },
  };
  _logResumeOutcome(session, 'ready', { path: 'cold', endedAt: activationRequestedAt + 163_000 });
  const fields = parseFields(consoleLines[0]);
  const order = ['admitMs', 'spawnMs', 'ptyMs', 'firstOutMs', 'paintMs'].map((k) => Number(fields[k]));
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i - 1] <= order[i], `expected ${order[i - 1]} <= ${order[i]} (${order.join(',')})`);
  }
});

test('a resume that exits before ready still emits phase fields, with readyMs=-1 and a correct postPaintMs', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({});
  const activationRequestedAt = 3_000_000;
  // TUI painted, but the process exited before promptReadyAt was ever stamped — the case
  // most needs to see (the 41.8-minute session that ran and exited without ever becoming ready).
  const session = {
    id: 'phase0003-cccc',
    cmd: ['claude'],
    _wakeStartedAt: activationRequestedAt,
    _wakePhases: {
      activationRequestedAt,
      gateAdmittedAt: activationRequestedAt + 8,
      spawnStartedAt: activationRequestedAt + 18,
      ptyStartedAt: activationRequestedAt + 44,
      firstOutputAt: activationRequestedAt + 400,
      tuiPaintedAt: activationRequestedAt + 900,
      // promptReadyAt intentionally absent.
    },
  };
  _logResumeOutcome(session, 'exit-before-ready', { path: 'cold', endedAt: activationRequestedAt + 2_508_000, exitCode: 1 });
  const line = consoleLines[0];
  assert.match(line, /\breadyMs=-1\b/);
  const fields = parseFields(line);
  assert.equal(Number(fields.paintMs), 900);
  // No promptReadyAt => postPaintMs cannot be computed => -1, never a bogus negative/garbage value.
  assert.equal(Number(fields.postPaintMs), -1);
});

test('a resume with no wake-phase data at all (e.g. never went through the lazy-wake/activation-gate path) emits -1 for every phase field, not a crash', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({});
  const session = { id: 'phase0004-dddd', cmd: ['claude'] };
  _logResumeOutcome(session, 'ready', { path: 'cold', endedAt: 1000 });
  const fields = parseFields(consoleLines[0]);
  for (const key of ['admitMs', 'spawnMs', 'ptyMs', 'firstOutMs', 'paintMs', 'postPaintMs']) {
    assert.equal(Number(fields[key]), -1, `expected ${key}=-1`);
  }
  assert.equal(Number(fields.classifyFails), 0);
  assert.equal(fields.lastClassifyReason, '-');
});

test('_resumePhaseFields is a pure reader: it never mutates session._wakePhases', () => {
  const { _resumePhaseFields } = buildSandbox({});
  const activationRequestedAt = 4_000_000;
  const phases = {
    activationRequestedAt,
    gateAdmittedAt: activationRequestedAt + 12,
    tuiPaintedAt: activationRequestedAt + 900,
    promptReadyAt: activationRequestedAt + 4000,
  };
  const before = JSON.stringify(phases);
  const session = { id: 'phase0005', _wakeStartedAt: activationRequestedAt, _wakePhases: phases };
  const result = _resumePhaseFields(session);
  assert.equal(JSON.stringify(phases), before, 'session._wakePhases must be unchanged');
  assert.equal(result.postPaintMs, 3100);
});

// --- Coverage for the three
// codex-only pre-spawn suspect durations (rollout-index lookup, config.toml parse, SKILL.md
// walk) appended to the [resume] line via _resumePreSpawnFields / session._preSpawnTimings. ----
test('a codex resume with measured pre-spawn timings carries rolloutIdxMs/codexCfgMs/skillWalkMs on the [resume] line', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({});
  const session = {
    id: 'presp0001-aaaa',
    cmd: ['codex'],
    _preSpawnTimings: { rolloutIdxMs: 3, codexCfgMs: 1, skillWalkMs: 11800 },
  };
  _logResumeOutcome(session, 'ready', { path: 'cold', endedAt: 1000 });
  const line = consoleLines[0];
  assert.match(line, /\brolloutIdxMs=3\b/);
  assert.match(line, /\bcodexCfgMs=1\b/);
  assert.match(line, /\bskillWalkMs=11800\b/);
});

test('-1 distinguishes "did not run" from "ran in 0ms" for each pre-spawn field, and a session with no timings at all emits -1 for all three', () => {
  const { _resumePreSpawnFields } = buildSandbox({});
  // NB: the sandboxed function runs in a separate vm realm, so its returned plain object is not
  // deepStrictEqual-comparable to an outer-realm object literal (Node treats cross-realm objects
  // as structurally-equal-but-not-reference-equal and throws) — assert per-field instead, same
  // approach as parseFields() above.
  const noTimings = _resumePreSpawnFields({ id: 'presp0002', cmd: ['claude'] });
  assert.equal(noTimings.rolloutIdxMs, -1, 'no _preSpawnTimings at all (e.g. a non-codex launch) must emit -1, not 0 or a crash');
  assert.equal(noTimings.codexCfgMs, -1);
  assert.equal(noTimings.skillWalkMs, -1);

  const zeroCfg = _resumePreSpawnFields({ id: 'presp0003', _preSpawnTimings: { rolloutIdxMs: -1, codexCfgMs: 0, skillWalkMs: -1 } });
  assert.equal(zeroCfg.rolloutIdxMs, -1);
  assert.equal(zeroCfg.codexCfgMs, 0, 'a step that genuinely ran in 0ms must stay 0, not collapse into -1');
  assert.equal(zeroCfg.skillWalkMs, -1);
});

test('_resumePreSpawnFields is a pure reader: it never mutates session._preSpawnTimings', () => {
  const { _resumePreSpawnFields } = buildSandbox({});
  const timings = { rolloutIdxMs: 2, codexCfgMs: 1, skillWalkMs: -1 };
  const before = JSON.stringify(timings);
  const result = _resumePreSpawnFields({ id: 'presp0004', _preSpawnTimings: timings });
  assert.equal(JSON.stringify(timings), before, 'session._preSpawnTimings must be unchanged');
  assert.equal(result.rolloutIdxMs, 2);
  assert.equal(result.codexCfgMs, 1);
  assert.equal(result.skillWalkMs, -1);
});

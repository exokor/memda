'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inputReadinessDecision } = require('../lib/input-readiness');
const ResumeState = require('../public/js/resume-state');

const SIZES = [1024, 64 * 1024 * 1024, 1024 * 1024 * 1024];

test('input admission API has no transcript-size or elapsed-time inputs', () => {
  const results = SIZES.map(() => inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: null,
    dialogKind: null,
  }));
  assert.deepEqual(results, results.map(() => ({
    inputReady: true,
    reason: 'optimistic-surface-ready',
    holdInput: false,
  })));
});

test('non-surface and dialog states remain blocked', () => {
  for (const _unused of SIZES) {
    assert.deepEqual(inputReadinessDecision({ phase: 'loading' }), {
      inputReady: false, reason: 'surface-not-ready', holdInput: true,
    });
    assert.deepEqual(inputReadinessDecision({
      phase: 'streaming', dialogKind: 'trust', liveComposerSeenAt: 20,
    }), {
      inputReady: false, reason: 'dialog-blocked', holdInput: true,
    });
  }
});

test('client input gate is driven by explicit server readiness, never transcript size', () => {
  const base = {
    resuming: true,
    serverResumeLoading: true,
    firstLiveByteAt: 100,
    meaningfulContent: true,
    honestProgress: true,
    elapsedMs: 2000,
  };
  for (const fileSize of SIZES) {
    const unknown = ResumeState.deriveResumeState({ ...base, fileSize });
    assert.equal(unknown.inputEnabled, true, `size ${fileSize} must not manufacture a gate`);
    const held = ResumeState.deriveResumeState({
      ...base,
      fileSize,
      resume: { schemaVersion: 2, generation: 1, revision: 1, phase: 'streaming', inputReady: false },
    });
    assert.equal(held.inputEnabled, false, 'an explicit server hold remains authoritative');
  }
});

test('input readiness implementation cannot reintroduce a size expression', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'input-readiness.js'), 'utf8');
  const start = source.indexOf('function inputReadinessDecision(');
  const end = source.indexOf('\n}\n\nmodule.exports', start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.doesNotMatch(body, /provider|fileSizeBytes|sizeGateBytes|sinceSpawnMs/);
});

'use strict';

// Claude Code emits `compact_boundary` records with `compactMetadata.trigger === 'auto'` for two
// very different events: a context-limit (threshold) compaction — which measures the window — and
// an IDLE compaction (~54 min after the last activity, any conversation ≥ 200K) — which does not.
// Before the fix CTM sized the window from any auto boundary's preTokens, so an idle compaction
// made the session read as a full smaller window (e.g. "225,298 · 100%") instead of its 1M tier.
// idle gap: an auto boundary ≥ IDLE_COMPACT_GAP_MS after the previous timestamped record is idle.
// evidence is per model; a compaction sizes the window only when it snaps to a standard
// tier and is not contradicted by a larger accepted prompt for the same model.
// the resolver is fed the CURRENT model's evidence (claude-usage-scan.currentWindowEvidence).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  computeSessionTokenUsage,
  _resetCacheForTests,
} = require('../lib/session-token-usage');
const {
  scanChunk,
  newAccumulator,
  IDLE_COMPACT_GAP_MS,
  modelEvidence,
  currentWindowEvidence,
} = require('../lib/claude-usage-scan');

const FIXTURE = path.join(__dirname, 'fixtures', 'claude-ctx-window-idle-compact.jsonl');
const MODEL_A = 'claude-fable-5-1';
const MODEL_B = 'claude-sonnet-4-6';
const MODEL_OPUS = 'claude-opus-5-5';

// --- synthetic transcript builders (counters + timestamps only, never real text) ---

function assistantLine({ ts, id, model, prompt, output = 100 }) {
  return JSON.stringify({ type: 'assistant', timestamp: ts,
    message: { id, role: 'assistant', model,
      usage: { input_tokens: prompt, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
}

function autoBoundaryLine({ ts, preTokens, postTokens }) {
  return JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: ts,
    compactMetadata: { trigger: 'auto', preTokens, postTokens } });
}

function turnDurationLine(ts) {
  return JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: ts });
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ctx-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTranscript(t, name, text) {
  const p = path.join(tmpDir(t), name);
  fs.writeFileSync(p, text);
  return p;
}

// --- meta: the OLD rule, copied inline, still yields 225,298 for the fixture's boundary ---
// This is deliberately a copy of the pre-resolver (session-token-usage.js:86-88 +
// _snapToCtxTier): "autoAt > 0 → _snapToCtxTier(autoAt)". If a future change reinstates that rule
// while the fixture stays as it is, the assertions below fail — that is the point of the copy.

const CTX_TIERS_INLINE = [200000, 1000000, 2000000, 5000000, 10000000];
const CTX_TOLERANCE_INLINE = 1.05;

function snapToTierInline(observed) {
  const obs = Math.max(0, Number(observed) || 0);
  if (obs <= CTX_TIERS_INLINE[0] * CTX_TOLERANCE_INLINE) return CTX_TIERS_INLINE[0];
  let bestTier = 0;
  let bestDiff = Infinity;
  for (const tier of CTX_TIERS_INLINE.slice(1)) {
    const diff = Math.abs(obs - tier) / tier;
    if (diff < bestDiff) { bestDiff = diff; bestTier = tier; }
  }
  return bestDiff <= (CTX_TOLERANCE_INLINE - 1) ? bestTier : Math.round(obs);
}

function oldRuleWindow({ autoCompactAt = 0 } = {}) {
  const autoAt = Math.max(0, Number(autoCompactAt) || 0);
  if (autoAt > 0) return { window: snapToTierInline(autoAt), source: 'compact-boundary' };
  return { window: 0, source: 'unknown' };
}

test('an idle auto compaction never sizes the window', () => {
  _resetCacheForTests();
  const text = fs.readFileSync(FIXTURE, 'utf8');
  const p = writeTranscript(test, 'idle-compact.jsonl', text);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p });

  // Fixture evidence: fable-5-1 prompts reach 514,842, then a model switch to opus-5-5 has prompts
  // up to 292,584 and a final prompt of 245,051 → the window is 1M, not the idle 225,298.
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.windowSource, 'prompt-evidence');
  assert.equal(s.ctx, 245051);
  assert.equal(s.ctxPct, 25);

  // Meta: the pre-rule applied to the fixture's idle boundary would say 225,298 (100%) —
  // so this fixture does catch a regression to "any auto boundary is the window".
  assert.deepEqual(oldRuleWindow({ autoCompactAt: 225298 }), { window: 225298, source: 'compact-boundary' });
  assert.notEqual(oldRuleWindow({ autoCompactAt: 225298 }).window, s.ctxWindow);

  // Mechanism: the scanner classifies that boundary as idle and never records it as evidence.
  const acc = newAccumulator();
  scanChunk(text, acc, null);
  assert.equal(acc.idleCompacts, 1);
  assert.equal(acc.autoCompactAt, 0);
  assert.equal(currentWindowEvidence(acc).autoCompactAt, 0);
  assert.equal(currentWindowEvidence(acc).maxPrompt, 292584, 'current model (opus-5-5) evidence only');
});

test('a threshold auto boundary 1 min after the last record still sizes the window', () => {
  _resetCacheForTests();
  const lines = [
    assistantLine({ ts: '2026-11-04T10:00:00.000Z', id: 'tb-1', model: MODEL_B, prompt: 1000 }),
    autoBoundaryLine({ ts: '2026-11-04T10:01:00.000Z', preTokens: 167000, postTokens: 16000 }),
  ].join('\n') + '\n';
  const p = writeTranscript(test, 'threshold.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: MODEL_B,
    factsWindow: 1000000, context1m: true });
  assert.equal(s.ctxWindow, 200000);
  assert.equal(s.windowSource, 'compact-boundary');
  assert.equal(s.ctx, 16000, 'compact postTokens still reset the current context');
});

test('the same boundary 55 min later is idle: no window evidence, context still reset', () => {
  _resetCacheForTests();
  const lines = [
    assistantLine({ ts: '2026-11-04T10:00:00.000Z', id: 'idle-1', model: MODEL_B, prompt: 1000 }),
    autoBoundaryLine({ ts: '2026-11-04T10:55:00.000Z', preTokens: 167000, postTokens: 16084 }),
  ].join('\n') + '\n';
  const p = writeTranscript(test, 'idle-threshold.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: MODEL_B,
    factsWindow: 1000000, context1m: true });
  assert.notEqual(s.windowSource, 'compact-boundary');
  assert.equal(s.windowSource, 'model-selected-1m');
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.ctx, 16084, 'the context reset from postTokens is kept');

  const acc = newAccumulator();
  scanChunk(lines, acc, null);
  assert.equal(acc.idleCompacts, 1);
  assert.equal(acc.autoCompactAt, 0);
});

test('an off-tier auto boundary (520,000) is not a window', () => {
  _resetCacheForTests();
  const lines = [
    assistantLine({ ts: '2026-11-04T10:00:00.000Z', id: 'off-1', model: MODEL_B, prompt: 1000 }),
    autoBoundaryLine({ ts: '2026-11-04T10:01:00.000Z', preTokens: 520000, postTokens: 1000 }),
  ].join('\n') + '\n';
  const p = writeTranscript(test, 'off-tier.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: MODEL_B });
  assert.notEqual(s.windowSource, 'compact-boundary');
  assert.equal(s.windowSource, 'prompt-evidence');
  assert.equal(s.ctxWindow, 200000);
});

test('a 200K-tier auto boundary contradicted by a 400,000 prompt is ignored', () => {
  _resetCacheForTests();
  const lines = [
    assistantLine({ ts: '2026-11-04T10:00:00.000Z', id: 'floor-1', model: MODEL_B, prompt: 400000 }),
    autoBoundaryLine({ ts: '2026-11-04T10:01:00.000Z', preTokens: 205000, postTokens: 5000 }),
  ].join('\n') + '\n';
  const p = writeTranscript(test, 'prompt-floor.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: MODEL_B });
  assert.equal(s.windowSource, 'prompt-evidence');
  assert.equal(s.ctxWindow, 1000000);
});

test('evidence is per model: model A\'s 600,000 prompt does not size model B\'s window', () => {
  _resetCacheForTests();
  const lines = [
    assistantLine({ ts: '2026-11-04T10:00:00.000Z', id: 'pm-1', model: MODEL_A, prompt: 600000 }),
    assistantLine({ ts: '2026-11-04T10:10:00.000Z', id: 'pm-2', model: MODEL_B, prompt: 150000 }),
  ].join('\n') + '\n';
  const p = writeTranscript(test, 'per-model.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: MODEL_B });
  assert.equal(s.ctxWindow, 200000);
  assert.equal(s.windowSource, 'prompt-evidence');
  assert.equal(s.ctx, 150000);

  const acc = newAccumulator();
  scanChunk(lines, acc, null);
  assert.equal(acc.lastUsageModel, MODEL_B);
  assert.equal(modelEvidence(acc, MODEL_A).maxPrompt, 600000);
  assert.deepEqual(currentWindowEvidence(acc), { maxPrompt: 150000, autoCompactAt: 0 });
});

test('appending the fixture in 3 chunks matches a single full scan', () => {
  _resetCacheForTests();
  const full = fs.readFileSync(FIXTURE);
  assert.ok(full.length > 32);
  const cuts = [Math.floor(full.length / 3), Math.floor((2 * full.length) / 3)];

  const dir = tmpDir(test);
  const growing = path.join(dir, 'growing.jsonl');
  fs.writeFileSync(growing, full.subarray(0, cuts[0]));
  const first = computeSessionTokenUsage({ provider: 'claude', jsonlPath: growing });
  assert.ok(first, 'partially written transcript still computes');

  fs.appendFileSync(growing, full.subarray(cuts[0], cuts[1]));
  computeSessionTokenUsage({ provider: 'claude', jsonlPath: growing });

  fs.appendFileSync(growing, full.subarray(cuts[1]));
  const incremental = computeSessionTokenUsage({ provider: 'claude', jsonlPath: growing });

  const single = path.join(dir, 'single.jsonl');
  fs.writeFileSync(single, full);
  _resetCacheForTests();
  const oneShot = computeSessionTokenUsage({ provider: 'claude', jsonlPath: single });

  for (const field of ['ctxWindow', 'ctxPct', 'windowSource', 'ctx', 'total']) {
    assert.equal(incremental[field], oneShot[field], `${field} must match the single full scan`);
  }
  assert.equal(incremental.ctxWindow, 1000000);
  assert.equal(incremental.windowSource, 'prompt-evidence');
  assert.equal(incremental.ctxPct, 25);
});

test('boundary: IDLE_COMPACT_GAP_MS is 30 min and boundary timestamps advance lastRecordAt', () => {
  assert.equal(IDLE_COMPACT_GAP_MS, 30 * 60 * 1000);
  const lines = [
    assistantLine({ ts: '2026-11-04T10:00:00.000Z', id: 'lr-1', model: MODEL_B, prompt: 1000 }),
    autoBoundaryLine({ ts: '2026-11-04T10:29:59.000Z', preTokens: 167000, postTokens: 1000 }),
    autoBoundaryLine({ ts: '2026-11-04T10:30:00.000Z', preTokens: 168000, postTokens: 1000 }),
  ].join('\n') + '\n';
  const acc = newAccumulator();
  scanChunk(lines, acc, null);
  // 29:59 after the record -> threshold; the second boundary is 1 s after the first -> threshold too.
  assert.equal(acc.idleCompacts, 0);
  assert.equal(acc.autoCompactAt, 168000);
  assert.equal(acc.lastRecordAt, '2026-11-04T10:30:00.000Z');
});

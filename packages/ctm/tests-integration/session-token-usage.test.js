'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const pricingFixture = require('@memda/shared/model-pricing-fixture.json');
const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const { canonicalModelFactsId } = require('../lib/model-facts-id');
const { readBrainModelFacts } = require('../lib/model-overview-brain-fallback');
const { requestMemdaAllPages } = require('../lib/memda-paged-read');
const { classifyClaudeSelection } = require('../lib/claude-model-truth');
const { readCanonicalUsage } = require('@memda/shared/usage-canonical-read');
const { ensureUsageSchema } = require('@memda/shared/usage-store');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');

const {
  computeSessionTokenUsage,
  exactUsageFromMessages,
  estimateFromMessages,
  formatTokens,
  _claudeCtxWindow,
  _resetCacheForTests,
  _cacheSizeForTests,
  _setClaudeMaxRescanObserverForTests,
  hasTokenBreakdown,
  shouldEnrichFileBackedTokenSummary,
  _CACHE_MAX,
} = require('../lib/session-token-usage');

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tok-'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

function tmpFixture(t, name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

test('formatTokens is compact and rounds sensibly', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(980), '980');
  assert.equal(formatTokens(1234), '1.2k');
  assert.equal(formatTokens(45678), '46k');
  assert.equal(formatTokens(1_200_000), '1.2M');
  assert.equal(formatTokens(45_000_000), '45M');
});

test('_claudeCtxWindow: rule (a) AUTO compact_boundary preTokens is authoritative up or down', () => {
  // Claude Code auto-compacted at ~1.0M → that's its own near-limit measurement → 1M tier
  // (even though it slightly overshoots a round 1M — tolerance keeps it off the 2M tier).
  // Authoritative: wins even when factsWindow/context1m disagree.
  assert.deepEqual(_claudeCtxWindow({ autoCompactAt: 1008316, factsWindow: 200000 }),
    { window: 1000000, source: 'compact-boundary' });
  assert.deepEqual(_claudeCtxWindow({ autoCompactAt: 1000025 }), { window: 1000000, source: 'compact-boundary' });
  // A 200K-mode session auto-compacts near ~167k → the authoritative signal pulls a
  // too-high factsWindow/1m signal back DOWN to 200k.
  assert.deepEqual(_claudeCtxWindow({ autoCompactAt: 167000, factsWindow: 1000000, context1m: true }),
    { window: 200000, source: 'compact-boundary' });
});

test('_claudeCtxWindow: rule (b) max(prompt-evidence, model-selected-1m, model-facts), tie-break in that order', () => {
  // Prompt evidence alone.
  assert.deepEqual(_claudeCtxWindow({ maxPrompt: 543000 }), { window: 1000000, source: 'prompt-evidence' });
  assert.deepEqual(_claudeCtxWindow({ maxPrompt: 150000 }), { window: 200000, source: 'prompt-evidence' });
  // context1m alone.
  assert.deepEqual(_claudeCtxWindow({ context1m: true, maxPrompt: 100000 }),
    { window: 1000000, source: 'model-selected-1m' });
  // factsWindow alone.
  assert.deepEqual(_claudeCtxWindow({ factsWindow: 1000000 }), { window: 1000000, source: 'model-facts' });
  // factsWindow raises the window even without any prompt/1m evidence.
  assert.deepEqual(_claudeCtxWindow({ factsWindow: 500000 }), { window: 500000, source: 'model-facts' });
  // Tie: prompt-evidence beats model-selected-1m beats model-facts when all three are equal.
  assert.deepEqual(_claudeCtxWindow({ maxPrompt: 543000, context1m: true, factsWindow: 1000000 }),
    { window: 1000000, source: 'prompt-evidence' });
  assert.deepEqual(_claudeCtxWindow({ context1m: true, factsWindow: 1000000 }),
    { window: 1000000, source: 'model-selected-1m' });
  // The larger term wins even out of tie-break order.
  assert.deepEqual(_claudeCtxWindow({ maxPrompt: 150000, factsWindow: 1000000 }),
    { window: 1000000, source: 'model-facts' });
});

test('_claudeCtxWindow: rule (c) all zero -> window 0, source unknown', () => {
  assert.deepEqual(_claudeCtxWindow({}), { window: 0, source: 'unknown' });
  assert.deepEqual(_claudeCtxWindow(), { window: 0, source: 'unknown' });
});

test('Claude: AUTO compact_boundary sets the window authoritatively (ctx% not clamped)', () => {
  _resetCacheForTests();
  // A session whose transcript carries an AUTO compact at ~1M proves the 1M window even
  // though the latest turn is small — ctx% reflects the real 1M denominator.
  const turn = (cr, out) => JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 100, output_tokens: out, cache_read_input_tokens: cr, cache_creation_input_tokens: 1000 } } });
  const autoCompact = JSON.stringify({ type: 'system', subtype: 'compact_boundary',
    compactMetadata: { trigger: 'auto', preTokens: 1008316 } });
  const manualCompact = JSON.stringify({ type: 'system', subtype: 'compact_boundary',
    compactMetadata: { trigger: 'manual', preTokens: 480000 } }); // must be ignored
  const lines = [manualCompact, turn(180000, 500), autoCompact, turn(542333, 411)].join('\n') + '\n';
  const p = tmpFile('autocompact.jsonl', lines);
  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-sonnet-4-6' });
  assert.equal(s.ctxWindow, 1000000, 'window read from the AUTO compact preTokens, not the manual one');
  // ctx = latest main-chain input-side prompt = 100 + 542333 + 1000 = 543433 → 54% of 1M.
  assert.equal(s.ctx, 543433);
  assert.equal(s.ctxPct, 54);
  assert.ok(s.ctxPct < 100, 'no longer clamped to 100%');
});

test('Claude: manual compact_boundary postTokens resets current context without changing lifetime total', () => {
  _resetCacheForTests();
  const hugeTurn = JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: {
      input_tokens: 2,
      output_tokens: 879,
      cache_read_input_tokens: 490228,
      cache_creation_input_tokens: 1192,
    } } }) + '\n';
  const p = tmpFile('manual-compact-posttokens.jsonl', hugeTurn);

  let s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 2073);
  assert.equal(s.ctx, 491422);
  assert.equal(s.ctxPct, 49);

  fs.appendFileSync(p, JSON.stringify({ type: 'system', subtype: 'compact_boundary',
    compactMetadata: { trigger: 'manual', preTokens: 492526, postTokens: 16084 } }) + '\n');

  s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 2073, 'compact metadata does not add lifetime tokens');
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.ctx, 16084);
  assert.equal(s.ctxPct, 2);
});

test('Claude: sums genuinely-new tokens, excludes cache_read from total', () => {
  _resetCacheForTests();
  // Two assistant turns. cache_read is huge (re-read context) and must NOT
  // inflate the displayed total; ctx reflects the LAST turn's occupancy.
  const lines = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }],
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10000, cache_creation_input_tokens: 200 } } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'b' }],
      usage: { input_tokens: 80, output_tokens: 40, cache_read_input_tokens: 20000, cache_creation_input_tokens: 100 } } }),
  ].join('\n') + '\n';
  const p = tmpFile('x.jsonl', lines);

  // This test is about total/ctx cache-read exclusion, not window resolution — pass an
  // explicit factsWindow (opus-4-8's real model-facts row) so ctxPct is deterministic.
  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8', factsWindow: 1000000 });
  // total = (100+80) input + (200+100) cacheCreate + (50+40) output = 570
  assert.equal(s.total, 570);
  assert.equal(s.exact, true);
  // ctx = latest main-chain input-side prompt = 80 + 20000 + 100 = 20180.
  assert.equal(s.ctx, 20180);
  assert.equal(s.ctxWindow, 1000000); // opus-4-8's model-facts row: 1M context
  assert.equal(s.ctxPct, 2);          // 20220 / 1M ≈ 2% (was a misleading 10% under 200k)
  // breakdown keeps the real cache_read for the tooltip
  assert.equal(s.breakdown.cacheRead, 30000);
});

// Claude precedence matrix: a session owns its context window —
// AUTO compact_boundary is authoritative up or down; otherwise
// max(ceil-tier(maxPrompt), context1m ? 1M : 0, factsWindow) with the winning term labeling
// the source (ties resolve prompt-evidence > model-selected-1m > model-facts); all zero ->
// window 0, ctxPct null, 'unknown'. factsWindow/context1m are resolved by server.js and passed
// in — this file never looks either up itself.
test('Claude precedence: prompt evidence sizes the window with no facts/1m signal', () => {
  _resetCacheForTests();
  // First (larger) turn proves the window is at least 504,850 -> 1M tier. The LAST turn is
  // smaller (430,000) -> ctx% reflects the smaller current occupancy against the 1M window.
  const lines = [
    JSON.stringify({ type: 'assistant', message: { role: 'assistant',
      usage: { input_tokens: 500000, output_tokens: 10, cache_read_input_tokens: 4850, cache_creation_input_tokens: 0 } } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant',
      usage: { input_tokens: 430000, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
  ].join('\n') + '\n';
  const p = tmpFile('precedence-prompt-evidence.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-fable-5-1' });
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.ctx, 430000);
  assert.equal(s.ctxPct, 43);
  assert.equal(s.windowSource, 'prompt-evidence');
});

test('Claude precedence: context1m selection wins over a smaller prompt-evidence tier', () => {
  _resetCacheForTests();
  const lines = [JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 100000, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })].join('\n') + '\n';
  const p = tmpFile('precedence-model-selected-1m.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-sonnet-4-6', context1m: true });
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.windowSource, 'model-selected-1m');
});

test('Claude precedence: AUTO compact_boundary is authoritative even over a larger factsWindow', () => {
  _resetCacheForTests();
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary',
      compactMetadata: { trigger: 'auto', preTokens: 167000 } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant',
      usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
  ].join('\n') + '\n';
  const p = tmpFile('precedence-compact-boundary.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-sonnet-4-6', factsWindow: 1000000 });
  assert.equal(s.ctxWindow, 200000);
  assert.equal(s.windowSource, 'compact-boundary');
});

test('Claude precedence: model-facts is the fallback when there is no compact/1m/large-prompt evidence', () => {
  _resetCacheForTests();
  const lines = [JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })].join('\n') + '\n';
  const p = tmpFile('precedence-model-facts.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-fable-5-1', factsWindow: 1000000 });
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.windowSource, 'model-facts');
});

test('Claude precedence: all evidence zero -> window 0, ctxPct null, unknown', () => {
  _resetCacheForTests();
  // input/cache are zero (no prompt evidence) and no factsWindow/context1m/compact boundary.
  const lines = [JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 0, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })].join('\n') + '\n';
  const p = tmpFile('precedence-unknown.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-fable-5-1' });
  assert.equal(s.ctxWindow, 0);
  assert.equal(s.ctxPct, null);
  assert.equal(s.windowSource, 'unknown');
});

test('Claude precedence: a non-catalog family (claude-fable-5) sizes purely from evidence, no static map', () => {
  _resetCacheForTests();
  const lines = [JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 300000, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })].join('\n') + '\n';
  const p = tmpFile('precedence-fable-5.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-fable-5' });
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.windowSource, 'prompt-evidence');
});

test('Claude: ignores sidechain/subagent usage for main context gauge', () => {
  _resetCacheForTests();
  const lines = [
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant',
      usage: { input_tokens: 9000, output_tokens: 9000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 9000 } } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 10 } } }),
  ].join('\n') + '\n';
  const p = tmpFile('sidechain.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 130);
  assert.equal(s.ctx, 410);
  assert.equal(s.breakdown.cacheRead, 300);
});

test('Claude: incremental append-scan accumulates across appends', () => {
  _resetCacheForTests();
  const first = JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n';
  const p = tmpFile('grow.jsonl', first);
  let s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 150);

  // Append a second turn; the scan must add only the new bytes.
  fs.appendFileSync(p, JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n');
  s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 165);
});

test('Claude: counts only complete structured assistant usage and revises identified responses', () => {
  _resetCacheForTests();
  const response = (id, input, output, cacheRead, cacheCreate) => JSON.stringify({
    type: 'assistant',
    message: { id, role: 'assistant', usage: {
      input_tokens: input, output_tokens: output,
      cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate,
    } },
  });
  const spoofed = JSON.stringify({ type: 'assistant', message: {
    role: 'assistant', content: [{ type: 'tool_result', usage: {
      input_tokens: 9000, output_tokens: 9000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 9000,
    } }],
  } });
  const wrongRole = JSON.stringify({ type: 'user', message: { role: 'user', usage: {
    input_tokens: 8000, output_tokens: 8000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 8000,
  } } });
  const invalid = JSON.stringify({ type: 'assistant', message: { id: 'invalid', role: 'assistant', usage: {
    input_tokens: -1, output_tokens: 'Infinity', cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  } } });
  const p = tmpFile('dedupe-structured.jsonl', [response('msg-1', 100, 50, 1000, 200), spoofed, wrongRole, invalid].join('\n') + '\n');

  let s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 350, 'only message.usage on an assistant record is counted');
  assert.equal(s.breakdown.cacheRead, 1000);

  fs.appendFileSync(p, [response('msg-1', 100, 50, 1000, 200), response('msg-1', 110, 60, 1100, 210)].join('\n') + '\n');
  s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 380, 'a repeated response is ignored and a later final response revises its buckets');
  assert.equal(s.breakdown.cacheRead, 1100);
  assert.equal(s.ctx, 1420);
});

test('Claude: response revisions preserve a newer context and zero usage removes provisional counters', () => {
  _resetCacheForTests();
  const response = (id, input, output, cacheRead = 0, cacheCreate = 0) => JSON.stringify({ type: 'assistant', message: {
    id, role: 'assistant', usage: { input_tokens: input, output_tokens: output,
      cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate },
  } });
  const compact = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: {
    trigger: 'manual', preTokens: 1000, postTokens: 77,
  } });
  const p = tmpFile('revision-context.jsonl', [response('old', 100, 50), response('new', 400, 20), compact].join('\n') + '\n');
  let s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.ctx, 77);
  fs.appendFileSync(p, [response('old', 0, 0, 0, 0), JSON.stringify({ type: 'user', subtype: 'compact_boundary', compactMetadata: { postTokens: 9999 } })].join('\n') + '\n');
  s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 420, 'the explicit-zero revision removes old provisional input/output');
  assert.equal(s.ctx, 77, 'an older response revision and non-system compact-like record do not replace current context');
});

test('Claude: a genuine latest zero-valued response revision remains eligible', (t) => {
  const response = (id, input, output) => JSON.stringify({ type: 'assistant', message: {
    id, role: 'assistant', model: 'claude-opus-4-8', usage: {
      input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    },
  } });
  const p = tmpFixture(t, 'latest-zero-revision.jsonl', [response('older', 100, 50), response('latest', 400, 20)].join('\n') + '\n');

  _resetCacheForTests();
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' }).total, 570);
  fs.appendFileSync(p, response('latest', 0, 0) + '\n');
  const summary = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(summary.total, 150, 'the zero revision removes its provisional counters');
  assert.equal(summary.ctx, 0, 'the latest eligible response owns current context without a compact boundary');
});

test('Claude: synthetic API-error records preserve native usage on cold and incremental scans', (t) => {
  const response = (id, input, output, cacheRead = 0, cacheCreate = 0) => JSON.stringify({ type: 'assistant', message: {
    id, role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: input, output_tokens: output,
      cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate },
  } });
  const compact = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: {
    trigger: 'manual', preTokens: 2400000, postTokens: 266412,
  } });
  const syntheticError = JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: {
    role: 'assistant', model: '<synthetic>', usage: {
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    },
  } });
  const p = tmpFixture(t, 'synthetic-error-append.jsonl', [
    response('lifetime', 2160000, 0), response('latest', 266412, 3000, 1000, 500), compact,
  ].join('\n') + '\n');

  _resetCacheForTests();
  const beforeError = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  const nativeFields = (summary) => ({
    ctx: summary.ctx, ctxPct: summary.ctxPct, ctxWindow: summary.ctxWindow, windowSource: summary.windowSource,
    total: summary.total, breakdown: summary.breakdown, compactBoundary: summary.compactBoundary, autoCompact: summary.autoCompact,
  });
  const expected = nativeFields(beforeError);
  fs.appendFileSync(p, syntheticError + '\n');

  assert.deepEqual(nativeFields(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' })), expected,
    'warm incremental append does not let a local error replace provider usage');
  _resetCacheForTests();
  assert.deepEqual(nativeFields(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' })), expected,
    'cold scan derives the same native summary from eligible provider responses only');
});

test('Claude: rejects flagged and synthetic diagnostics while accepting later provider usage', (t) => {
  const diagnostic = (isApiErrorMessage, model) => JSON.stringify({ type: 'assistant', isApiErrorMessage, message: {
    role: 'assistant', model, usage: {
      input_tokens: 9000, output_tokens: 8000, cache_read_input_tokens: 7000, cache_creation_input_tokens: 6000,
    },
  } });
  const p = tmpFixture(t, 'diagnostic-only.jsonl', [
    diagnostic(true, 'claude-opus-4-8'), diagnostic(undefined, '<synthetic>'),
  ].join('\n') + '\n');

  _resetCacheForTests();
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' }), null,
    'diagnostic-only transcripts have no native usage summary');
  fs.appendFileSync(p, JSON.stringify({ type: 'assistant', message: { id: 'provider-response', role: 'assistant',
    model: 'claude-opus-4-8', usage: {
      input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 10,
    },
  } }) + '\n');
  const summary = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(summary.total, 130);
  assert.equal(summary.ctx, 410);
  assert.deepEqual({
    input: summary.breakdown.input, output: summary.breakdown.output,
    cacheRead: summary.breakdown.cacheRead, cacheCreate: summary.breakdown.cacheCreate,
  }, { input: 100, output: 20, cacheRead: 300, cacheCreate: 10 });
});

test('Claude: revising a non-maximum response avoids a max rescan; lowering the maximum rescans once', () => {
  _resetCacheForTests();
  const response = (id, input) => JSON.stringify({ type: 'assistant', message: { id, role: 'assistant', usage: {
    input_tokens: input, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  } } });
  const p = tmpFile('revision-max-work.jsonl', [response('small', 10), response('large', 100)].join('\n') + '\n');
  computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  let rescans = 0;
  _setClaudeMaxRescanObserverForTests(() => { rescans += 1; });
  fs.appendFileSync(p, response('small', 20) + '\n');
  computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(rescans, 0);
  fs.appendFileSync(p, response('large', 30) + '\n');
  computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(rescans, 1);
  _setClaudeMaxRescanObserverForTests(null);
});

test('Claude: retains incomplete and UTF-8-split records until their newline arrives', () => {
  _resetCacheForTests();
  const complete = JSON.stringify({ type: 'assistant', message: { id: 'complete', role: 'assistant', usage: {
    input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200,
  } } });
  const p = tmpFile('partial-append.jsonl', complete.slice(0, complete.indexOf('"output_tokens"')));

  let s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s, null, 'a partial record is not consumed or counted');
  fs.appendFileSync(p, complete.slice(complete.indexOf('"output_tokens"')) + '\n');
  s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 350);

  const unicode = JSON.stringify({ type: 'assistant', message: { id: 'utf8', role: 'assistant', content: '€', usage: {
    input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  } } }) + '\n';
  const bytes = Buffer.from(unicode);
  const split = bytes.indexOf(Buffer.from('€')) + 1;
  fs.appendFileSync(p, bytes.subarray(0, split));
  s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 350, 'a split UTF-8 sequence is not decoded as a record');
  fs.appendFileSync(p, bytes.subarray(split));
  s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 365);
});

test('Claude: counts a valid EOF record once and replays it safely when newline-terminated', () => {
  _resetCacheForTests();
  const record = JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: {
    input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 200,
  } } });
  const p = tmpFile('valid-eof.jsonl', record);
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' }).total, 350);
  _resetCacheForTests();
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' }).total, 350,
    'a cold rescan has the same result');
  fs.appendFileSync(p, '  ');
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' }).total, 350,
    'trailing whitespace does not replay an anonymous EOF record');
  fs.appendFileSync(p, '\n');
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' }).total, 350,
    'the record is not counted again when its newline arrives');
});

test('Claude: detects a same-size same-mtime rewritten transcript from checkpoint evidence', () => {
  _resetCacheForTests();
  const line = (id, input, output) => JSON.stringify({ type: 'assistant', message: { id, role: 'assistant', usage: {
    input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  } } }) + '\n';
  const first = line('first', 100, 50);
  const second = line('other', 200, 50);
  assert.equal(Buffer.byteLength(first), Buffer.byteLength(second), 'fixture preserves file size');
  const p = tmpFile('rewrite.jsonl', first);
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' }).total, 150);
  const originalStat = fs.statSync(p);
  fs.writeFileSync(p, second);
  fs.utimesSync(p, originalStat.atime, originalStat.mtime);
  const s = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  assert.equal(s.total, 250);
});

test('Codex: reads the LAST cumulative token_count event + its context window', () => {
  _resetCacheForTests();
  const evt = (inTok, cached, out, reasoning, total) => JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: inTok, cached_input_tokens: cached, output_tokens: out, reasoning_output_tokens: reasoning, total_tokens: total },
        last_token_usage: { input_tokens: 24414, cached_input_tokens: 23680, output_tokens: 97, reasoning_output_tokens: 0, total_tokens: 24511 },
        model_context_window: 258400,
      },
    },
  });
  const lines = [evt(1000, 800, 50, 10, 1060), evt(5000, 4000, 200, 30, 5230)].join('\n') + '\n';
  const p = tmpFile('rollout-x.jsonl', lines);

  const s = computeSessionTokenUsage({ provider: 'codex', jsonlPath: p, model: 'gpt-5' });
  // Codex reasoning is already included in output: 1000 + (170 regular + 30 reasoning).
  assert.equal(s.total, 1200);
  assert.equal(s.exact, true);
  assert.equal(s.ctxWindow, 258400);
  // ctx from last_token_usage.total_tokens, the current provider-side context.
  assert.equal(s.ctx, 24511);
  assert.equal(s.ctxPct, 100 - Math.round(((258400 - 12000 - (24511 - 12000)) / (258400 - 12000)) * 100), 'Codex native footer percent');
});

test('the breakdown carries lastUsageAt: the last usage RECORD time for Claude and Codex, not the scan time', () => {
  _resetCacheForTests();
  const claudeLine = (id, ts, out) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, role: 'assistant', usage: { input_tokens: 10, output_tokens: out } } });
  const claude = computeSessionTokenUsage({ provider: 'claude', jsonlPath: tmpFile('c.jsonl', [claudeLine('m1', '2026-10-01T08:00:00.000Z', 5), claudeLine('m2', '2026-10-01T09:30:00.000Z', 7), JSON.stringify({ type: 'user', timestamp: '2026-10-02T00:00:00.000Z' })].join('\n') + '\n'), model: 'claude-opus-4-8' });
  assert.equal(claude.breakdown.lastUsageAt, '2026-10-01T09:30:00.000Z');
  assert.equal(Object.hasOwn(claude.breakdown, 'reasoning'), false, 'Claude does not report reasoning: absent, not 0');
  const codexLine = (ts, total) => JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: total + 1 }, last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 6 }, model_context_window: 100000 } } });
  const codex = computeSessionTokenUsage({ provider: 'codex', jsonlPath: tmpFile('rollout-s4.jsonl', [codexLine('2026-10-01T10:00:00.000Z', 10), codexLine('2026-10-01T11:00:00.000Z', 20)].join('\n') + '\n'), model: 'gpt-5' });
  assert.equal(codex.breakdown.lastUsageAt, '2026-10-01T11:00:00.000Z');
  assert.equal(codex.breakdown.cacheCreate, 0);
});

test('a Codex summary carries the rollout turn_context model as servedModel, never the tab model', () => {
  _resetCacheForTests();
  const tc = (model) => JSON.stringify({ type: 'turn_context', payload: { turn_id: 't', model } });
  const count = JSON.stringify({ type: 'event_msg', timestamp: '2026-10-01T10:00:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 11 }, last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 6 }, model_context_window: 100000 } } });
  const withModel = computeSessionTokenUsage({ provider: 'codex', jsonlPath: tmpFile('rollout-s23a.jsonl', [tc('gpt-old'), tc('gpt-6.1-sol'), count].join('\n') + '\n'), model: 'tab-model' });
  assert.equal(withModel.servedModel, 'gpt-6.1-sol');
  const without = computeSessionTokenUsage({ provider: 'codex', jsonlPath: tmpFile('rollout-s23b.jsonl', count + '\n'), model: 'tab-model' });
  assert.equal(without.servedModel, null, 'no turn_context in the rollout: empty, not the tab model');
});

test('Codex ctxPct is the native footer percent (100 - pct left); null below the baseline window', () => {
  const countLine = (ctx, window) => JSON.stringify({ type: 'event_msg', timestamp: '2026-10-01T10:00:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: ctx, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: ctx + 1 }, last_token_usage: { input_tokens: ctx, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: ctx }, model_context_window: window } } });
  const left = (ctx, w) => Math.max(0, Math.min(100, Math.round(((w - 12000 - Math.max(0, ctx - 12000)) / (w - 12000)) * 100)));
  const vectors = [[458235, 828400], [249000, 828400], [12000, 828400], [5000, 828400], [900000, 828400], [1000, 12000]];
  const pins = new Map([['12000/828400', [0, 100]], ['5000/828400', [0, 100]], ['900000/828400', [100, 0]], ['1000/12000', [null, null]]]);
  for (const [ctx, w] of vectors) {
    _resetCacheForTests();
    const sum = computeSessionTokenUsage({ provider: 'codex', jsonlPath: tmpFile(`rollout-t2-${ctx}.jsonl`, countLine(ctx, w) + '\n'), model: 'gpt-5' });
    const l = w <= 12000 ? null : left(ctx, w);
    assert.equal(sum.pctLeftNative, l, `pctLeftNative ${ctx}/${w}`);
    assert.equal(sum.ctxPct, l == null ? null : 100 - l, `ctxPct ${ctx}/${w}`);
    if (pins.has(`${ctx}/${w}`)) assert.deepEqual([sum.ctxPct, sum.pctLeftNative], pins.get(`${ctx}/${w}`));
  }
  _resetCacheForTests();
  const first = computeSessionTokenUsage({ provider: 'codex', jsonlPath: tmpFile('rollout-t2-pin.jsonl', countLine(458235, 828400) + '\n'), model: 'gpt-5' });
  assert.equal(first.ctxPct, 55);
  assert.equal(first.pctLeftNative, 45);
});

test('a rollout tail without turn_context falls back to the bound thread state-DB model', () => {
  _resetCacheForTests();
  const Database = require('better-sqlite3');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-t4-home-'));
  const codexDir = path.join(home, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const sdb = new Database(path.join(codexDir, 'state_5.sqlite'));
  sdb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, first_user_message TEXT, model TEXT, cwd TEXT, git_branch TEXT, created_at INTEGER, updated_at INTEGER, rollout_path TEXT)');
  sdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('5e555558-5e55-7d53-8faf-7f77b7fa86eb', 't', 't', 't', 'gpt-6.1-sol', '/repo', 'main', 1, 2, '');
  sdb.close();
  const tc = JSON.stringify({ type: 'turn_context', payload: { turn_id: 't', model: 'gpt-old' } });
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'x'.repeat(200) } });
  const count = JSON.stringify({ type: 'event_msg', timestamp: '2026-10-01T10:00:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 11 }, last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 6 }, model_context_window: 100000 } } });
  const body = [tc, ...Array(600).fill(filler), count].join('\n') + '\n';
  assert.ok(body.length > 64 * 1024 * 1.5);
  const jsonlPath = tmpFile('rollout-t4.jsonl', body);
  try {
    const bound = computeSessionTokenUsage({ provider: 'codex', jsonlPath, model: 'tab', codexThreadId: '5e555558-5e55-7d53-8faf-7f77b7fa86eb', homeDir: home });
    assert.equal(bound.servedModel, 'gpt-6.1-sol');
    assert.equal(bound.diagnostics.servedModelSource, 'bound-thread');
    _resetCacheForTests();
    const unbound = computeSessionTokenUsage({ provider: 'codex', jsonlPath, model: 'tab' });
    assert.equal(unbound.servedModel, null);
    assert.equal(unbound.diagnostics.servedModelSource, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the token backfill skips a child thread with no ctm session of its own; the root is still backfilled and its row untouched by the child', () => {
  const Database = require('better-sqlite3');
  const { runRecentSessionReconciliation } = require('../lib/token-reconciliation');
  const conn = new Database(':memory:');
  try {
    conn.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, model TEXT, jsonl_path TEXT, parent_agent_session_id TEXT,
        tokens_total INTEGER, tokens_ctx INTEGER, tokens_window INTEGER, tokens_exact INTEGER, tokens_breakdown TEXT, modified_at TEXT, updated_at TEXT, created_at TEXT)`);
    const counts = (input) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: input + 10 }, last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 6 }, model_context_window: 100000 } } });
    conn.prepare("INSERT INTO ctm_sessions (id) VALUES ('ctm-root')").run();
    const add = conn.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, model, jsonl_path, parent_agent_session_id, modified_at) VALUES (?, ?, 'codex', 'gpt-5', ?, ?, ?)");
    add.run('agent-root', 'ctm-root', tmpFile('rollout-root.jsonl', counts(100) + '\n'), '', '2026-10-01 03:00:00');
    add.run('agent-child', '', tmpFile('rollout-child.jsonl', counts(9000) + '\n'), 'agent-root', '2026-10-01 02:00:00');
    add.run('agent-orphan', '', tmpFile('rollout-orphan.jsonl', counts(7000) + '\n'), 'agent-gone', '2026-10-01 01:00:00');
    const writes = [];
    const report = runRecentSessionReconciliation({ dbModule: { getDb: () => conn, getDomainDb: () => conn, updateSessionTokens: (id, summary) => { writes.push([id, summary.total]); } }, backfill: true });
    assert.equal(report.checked, 3, 'the report still includes the children');
    assert.deepEqual(writes.map(([id]) => id), ['ctm-root'], 'only the root, under its own ctm session; nothing for children');
    assert.equal(writes[0][1], 110, "the root's own counters, not a child's");
    assert.equal(report.backfilled, 1);
  } finally { conn.close(); }
});

test('Codex: reasoning is a subset of output and is normalized into disjoint buckets', () => {
  _resetCacheForTests();
  const fixture = pricingFixture.codexSubsetUsage;
  const raw = fixture.raw;
  const evt = JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: raw.inputTokens,
          cached_input_tokens: raw.cachedInputTokens,
          output_tokens: raw.outputTokens,
          reasoning_output_tokens: raw.reasoningOutputTokens,
          total_tokens: raw.inputTokens + raw.outputTokens,
        },
        last_token_usage: {
          input_tokens: raw.inputTokens,
          cached_input_tokens: raw.cachedInputTokens,
          output_tokens: raw.outputTokens,
          reasoning_output_tokens: raw.reasoningOutputTokens,
          total_tokens: raw.inputTokens + raw.outputTokens,
        },
        model_context_window: 353400,
      },
    },
  });
  const p = tmpFile('rollout-reasoning-subset.jsonl', evt + '\n');

  const s = computeSessionTokenUsage({
    provider: 'codex',
    jsonlPath: p,
    model: fixture.model,
    pricingRows: [{
      id: `openai-default:${fixture.model}`,
      provider_type: fixture.provider,
      model_id: fixture.model,
      ...fixture.rates,
    }],
  });

  assert.equal(s.total, fixture.expectedCountedTotal);
  assert.equal(s.breakdown.output, fixture.normalized.outputTokens);
  assert.equal(s.breakdown.reasoning, fixture.normalized.reasoningOutputTokens);
  assert.equal(s.breakdown.output + s.breakdown.reasoning, raw.outputTokens);
  assert.ok(Math.abs(s.costUsd - fixture.expectedCostUsd) < 1e-12);
});

test('Codex: exact token summaries can price from live registry rows', () => {
  _resetCacheForTests();
  const evt = JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 5000,
          cached_input_tokens: 4000,
          output_tokens: 200,
          reasoning_output_tokens: 30,
          total_tokens: 5230,
        },
        last_token_usage: {
          input_tokens: 5000,
          cached_input_tokens: 4000,
          output_tokens: 200,
          reasoning_output_tokens: 30,
          total_tokens: 5230,
        },
        model_context_window: 258400,
      },
    },
  });
  const p = tmpFile('rollout-registry-priced.jsonl', evt + '\n');

  const s = computeSessionTokenUsage({
    provider: 'codex',
    jsonlPath: p,
    model: 'gpt-5.5',
    pricingRows: [{
      id: 'openai-default:gpt-5.5',
      provider_type: 'openai',
      model_id: 'gpt-5.5',
      cost_per_1m_input: 5,
      cost_per_1m_output: 30,
      cost_per_1m_cache_read: 0.5,
      cost_per_1m_cache_write: 6.25,
      source: 'model_registry',
    }],
  });

  assert.equal(s.exact, true);
  assert.equal(s.total, 1200);
  assert.equal(s.costSource, 'model_registry');
  assert.ok(Math.abs(s.costUsd - 0.013) < 1e-12);
  assert.match(s.costFormula, /cache_read\*0\.5\/1M/);
});

test('OpenCode: exact usage is computed from message metadata, with cost and kill switch', () => {
  const messages = [
    { role: 'user', text: 'prompt', provider: 'opencode', metadata: { provider: 'opencode' } },
    { role: 'assistant', text: 'answer', provider: 'opencode', metadata: {
      provider: 'opencode',
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 10,
        reasoning_output_tokens: 5,
      },
      costUsd: 0.125,
    } },
    { role: 'assistant', text: 'answer two', provider: 'opencode', metadata: {
      provider: 'opencode',
      usage: {
        input_tokens: 50,
        output_tokens: 7,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 3,
      },
      costUsd: 0.25,
    } },
    { role: 'assistant', text: 'older opencode without usage', provider: 'opencode', metadata: { provider: 'opencode' } },
  ];

  // This test is about the message-metadata usage math, not window resolution — pass an
  // explicit factsWindow so ctxWindow is deterministic (this file no longer resolves a window
  // from the model id itself).
  const s = exactUsageFromMessages(messages, 'claude-opus-4-8', { factsWindow: 1000000 });
  assert.ok(s);
  assert.equal(s.exact, true);
  assert.equal(s.total, 195, 'cache-read is excluded from cumulative total');
  assert.equal(s.ctx, 50, 'context occupancy comes from the latest input-side usage-bearing assistant message');
  assert.equal(s.ctxWindow, 1000000);
  assert.deepEqual(s.breakdown, {
    input: 150,
    output: 27,
    cacheRead: 300,
    cacheCreate: 10,
    reasoning: 8,
    costUsd: 0.375,
    costSource: 'provider_reported',
  });
  assert.equal(s.cost, 0.375);
  assert.equal(computeSessionTokenUsage({ provider: 'opencode', messages, model: 'claude-opus-4-8', factsWindow: 1000000 }).exact, true);

  const prev = process.env.CTM_OPENCODE_EXACT_TOKENS;
  process.env.CTM_OPENCODE_EXACT_TOKENS = '0';
  try {
    const fallback = computeSessionTokenUsage({ provider: 'opencode', messages, model: 'claude-opus-4-8', factsWindow: 1000000 });
    assert.equal(fallback.exact, false, 'kill switch reverts OpenCode to estimate tier');
  } finally {
    if (prev === undefined) delete process.env.CTM_OPENCODE_EXACT_TOKENS;
    else process.env.CTM_OPENCODE_EXACT_TOKENS = prev;
  }
});

test('Gemini: exact usage can be read from imported message metadata', () => {
  const messages = [
    { role: 'assistant', provider: 'gemini', metadata: {
      provider: 'gemini',
      usageMetadata: {
        promptTokenCount: 1000,
        candidatesTokenCount: 200,
        cachedContentTokenCount: 300,
        thoughtsTokenCount: 50,
        totalTokenCount: 1550,
      },
    } },
  ];

  const s = computeSessionTokenUsage({
    provider: 'gemini',
    messages,
    model: 'gemini-2.5-pro',
    factsWindow: 1000000,
  });
  assert.equal(s.exact, true);
  assert.equal(s.source, 'gemini-message-metadata');
  assert.equal(s.total, 1250);
  assert.equal(s.ctx, 1300);
  assert.equal(s.ctxWindow, 1000000);
  assert.equal(s.ctxPct, 0);
});

test('OpenAI message metadata treats cached input as an input subset', () => {
  const summary = exactUsageFromMessages([{
    role: 'assistant',
    metadata: {
      provider: 'openai',
      usage: { input_tokens: 5000, output_tokens: 800, input_tokens_details: { cached_tokens: 4000 } },
    },
  }], 'gpt-route', { provider: 'openai', factsWindow: 200000 });
  assert.equal(summary.ctx, 5000);
  assert.equal(summary.total, 5800);
});

test('Codex: post-compaction zero input does not fall back to cumulative usage', () => {
  _resetCacheForTests();
  const evt = JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 793177980,
          cached_input_tokens: 733939200,
          output_tokens: 1660028,
          reasoning_output_tokens: 647122,
          total_tokens: 794838008,
        },
        last_token_usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 109119,
        },
        model_context_window: 258400,
      },
    },
  });
  const embeddedOldTokenCount = JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 200000, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 200001 },
        last_token_usage: { input_tokens: 200000, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 200001 },
        model_context_window: 258400,
      },
    },
  });
  const compactedLineWithHistoryText = JSON.stringify({
    type: 'compacted',
    payload: { replacement_history: [{ role: 'assistant', content: [{ type: 'output_text', text: embeddedOldTokenCount }] }] },
  });
  const p = tmpFile('rollout-compacted.jsonl', evt + '\n' + compactedLineWithHistoryText + '\n');

  const s = computeSessionTokenUsage({ provider: 'codex', jsonlPath: p, model: 'gpt-5.5' });
  assert.equal(s.totalLabel, '61M');
  assert.equal(s.ctx, 109119);
  assert.equal(s.ctxWindow, 258400);
  assert.equal(s.ctxPct, 100 - Math.round(((258400 - 12000 - (109119 - 12000)) / (258400 - 12000)) * 100), 'Codex native footer percent');
  assert.equal(s.source, 'codex-post-compact-token-count');
  assert.deepEqual(s.diagnostics, { compacted: true, servedModelSource: null });
  assert.ok(s.ctxPct < 100);
});

test('file-backed exact summaries without breakdown must be enriched from transcript', () => {
  assert.equal(hasTokenBreakdown({
    exact: true,
    breakdown: { input: 100, output: 20, cacheRead: 5000, cacheCreate: 0, reasoning: 0 },
  }), true);
  assert.equal(hasTokenBreakdown({ exact: true, breakdown: null }), false);
  assert.equal(shouldEnrichFileBackedTokenSummary({
    total: 73784893,
    ctx: 158919,
    ctxWindow: 258400,
    ctxPct: 62,
    exact: true,
    source: 'codex-post-compact-token-count',
    breakdown: null,
  }, true), true);
  assert.equal(shouldEnrichFileBackedTokenSummary({
    total: 73784893,
    exact: true,
    breakdown: { input: 473780864, output: 1003078, cacheRead: 401303552, reasoning: 304503 },
  }, true), false);
  assert.equal(shouldEnrichFileBackedTokenSummary({
    total: 21000,
    exact: false,
    breakdown: null,
  }, true), false);
  assert.equal(shouldEnrichFileBackedTokenSummary({
    total: 21000,
    exact: true,
    breakdown: null,
  }, false), false);
});

test('Codex: grows the tail window to find a token_count far from EOF', () => {
  _resetCacheForTests();
  const evt = JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 200, reasoning_output_tokens: 30, total_tokens: 5230 },
      last_token_usage: { input_tokens: 1234, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 1239 },
      model_context_window: 258400,
    } },
  });
  // A big trailing blob (no token_count) pushes the event >64KB from EOF, past the
  // initial tail window — the grow-and-retry must still find it.
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: 'x'.repeat(200000) } });
  const p = tmpFile('rollout-far.jsonl', evt + '\n' + filler + '\n');

  const s = computeSessionTokenUsage({ provider: 'codex', jsonlPath: p, model: 'gpt-5' });
  assert.ok(s, 'should find the token_count by growing the window');
  assert.equal(s.total, 1200); // nonCached(1000) + raw output(200, including reasoning)
  assert.equal(s.ctxWindow, 258400);
  assert.equal(s.ctx, 1239);
});

test('Codex: token_count beyond bounded tail is diagnostic, explicit full scan recovers exact', () => {
  _resetCacheForTests();
  const evt = JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 9000, cached_input_tokens: 8000, output_tokens: 700, reasoning_output_tokens: 40, total_tokens: 9740 },
      last_token_usage: { input_tokens: 2222, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 2232 },
      model_context_window: 258400,
    } },
  });
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: 'x'.repeat(4 * 1024 * 1024 + 100000) } });
  const p = tmpFile('rollout-buried.jsonl', evt + '\n' + filler + '\n');

  const miss = computeSessionTokenUsage({ provider: 'codex', jsonlPath: p, model: 'gpt-5' });
  assert.ok(miss);
  assert.equal(miss.source, 'codex-token-count-tail-miss');
  assert.equal(miss.exact, true, 'does not silently fall through to estimate');
  assert.equal(miss.total, 0);
  assert.equal(miss.diagnostics.tailMiss, true);
  assert.equal(miss.diagnostics.fullScanAvailable, true);

  const recovered = computeSessionTokenUsage({ provider: 'codex', jsonlPath: p, model: 'gpt-5', codexFullScan: true });
  assert.equal(recovered.total, 1700);
  assert.equal(recovered.ctx, 2232);
  assert.equal(recovered.source, 'codex-token-count');
  assert.deepEqual(recovered.diagnostics, { fullScan: true, servedModelSource: null });
});

test('Codex: cached_input greater than input is flagged, not subtracted negative', () => {
  _resetCacheForTests();
  const evt = JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 100, cached_input_tokens: 500, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 625 },
      last_token_usage: { input_tokens: 100, cached_input_tokens: 500, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 625 },
      model_context_window: 1000,
    } },
  });
  const p = tmpFile('rollout-cache-convention.jsonl', evt + '\n');
  const s = computeSessionTokenUsage({ provider: 'codex', jsonlPath: p, model: 'gpt-5' });
  assert.equal(s.total, 120, 'input is treated as non-nested cached input');
  assert.equal(s.breakdown.input, 100);
  assert.equal(s.breakdown.cacheRead, 500);
  assert.equal(s.diagnostics.cachedConvention, 'cached_exceeds_input_not_nested');
});

test('Context overflow is exposed while ctxPct display remains clamped', () => {
  _resetCacheForTests();
  const evt = JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 1500, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 25010 },
      last_token_usage: { input_tokens: 25000, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 25010 },
      model_context_window: 20000,
    } },
  });
  const p = tmpFile('overflow.jsonl', evt + '\n');
  const s = computeSessionTokenUsage({ provider: 'codex', jsonlPath: p, model: 'gpt-5' });
  assert.equal(s.ctx, 25010);
  assert.equal(s.ctxPct, 100);
  assert.equal(s.diagnostics.overflowTokens, 5010);
});

test('stat hint: reusing a fresh stat yields the same summary (no re-stat path)', () => {
  _resetCacheForTests();
  const line = (i, o) => JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: i, output_tokens: o, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  const p = tmpFile('hint.jsonl', line(100, 50) + '\n');

  const noHint = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  _resetCacheForTests();
  const st = fs.statSync(p);
  const withHint = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8',
    stat: { size: st.size, mtimeMs: st.mtimeMs } });
  assert.deepEqual(withHint, noHint);
  assert.equal(withHint.total, 150);

  // A stale (too-small) hint size must not corrupt a later real recompute.
  fs.appendFileSync(p, line(10, 5) + '\n');
  const fresh = fs.statSync(p);
  const grown = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8',
    stat: { size: fresh.size, mtimeMs: fresh.mtimeMs } });
  assert.equal(grown.total, 165);
});

test('Estimate tier: non-exact, marked for the ~ prefix', () => {
  _resetCacheForTests();
  const s = computeSessionTokenUsage({
    provider: 'cursor',
    messages: [{ role: 'user', text: 'hello world '.repeat(50) }, { role: 'assistant', text: 'reply '.repeat(80) }],
    model: 'gpt-5',
  });
  assert.equal(s.exact, false);
  assert.ok(s.total > 0);
  assert.ok(s.totalLabel.length > 0);
  assert.equal(s.ctxPct, null);
  assert.equal(s.suppressPct, true);
  assert.equal(s.fidelity, 'estimate');
  assert.ok(s.breakdown.input > 0);
  assert.ok(s.breakdown.output > 0);
  assert.equal(s.breakdown.estimated, s.total);
  assert.equal(s.costUsd, null);
});

test('estimateFromMessages handles empty input', () => {
  const s = estimateFromMessages([], 'gpt-5');
  assert.equal(s.total, 0);
  assert.equal(s.exact, false);
  assert.deepEqual(s.breakdown, { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, estimated: 0 });
});

test('per-file cache is bounded (LRU evicts oldest, never grows unbounded)', () => {
  _resetCacheForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tok-lru-'));
  const line = JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n';
  // More distinct transcript paths than the cap → size must clamp at _CACHE_MAX.
  const n = _CACHE_MAX + 50;
  for (let i = 0; i < n; i++) {
    const p = path.join(dir, `s${i}.jsonl`);
    fs.writeFileSync(p, line);
    computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-opus-4-8' });
  }
  assert.ok(_cacheSizeForTests() <= _CACHE_MAX,
    `cache size ${_cacheSizeForTests()} should be <= ${_CACHE_MAX}`);
});

test('returns null when nothing is computable', () => {
  _resetCacheForTests();
  assert.equal(computeSessionTokenUsage({ provider: 'claude', jsonlPath: '/no/such/file.jsonl' }), null);
  assert.equal(computeSessionTokenUsage({ provider: 'cursor' }), null);
});

// Folded in here per tests-integration/'s file-count ceiling: db.js's
// updateSessionTokens/upsert conflict rules must never let a later
// ctxWindow of 0 (or null — the adjacent db.js contract: 0 is now stored as NULL,
// never 0) regress a previously-persisted positive tokens_window.
test('updateSessionTokens: a later window of 0/null never regresses a persisted positive tokens_window', async () => {
  // withClonedDb's callback arg is the raw better-sqlite3 handle (cloneDb's return value); the
  // db.js MODULE (updateSessionTokens/getSessionTokens) is the shared singleton mutated by
  // dbModule.initDb() underneath, so the test uses it directly (matches
  // tests-integration/coding-agent-models.test.js's pattern).
  await tempDb.withClonedDb(async () => {
    const sessionId = 'ctm-tokens-persist-1';
    db.updateSessionTokens(sessionId, { total: 500, ctx: 400, ctxWindow: 1000000, exact: true, breakdown: null, cost: null });
    let row = db.getSessionTokens(sessionId);
    assert.equal(row.tokens_window, 1000000);

    // A later exact summary whose window resolved to 'unknown' (ctxWindow 0) must never blank
    // the previously-persisted 1,000,000 window.
    db.updateSessionTokens(sessionId, { total: 520, ctx: 420, ctxWindow: 0, exact: true, breakdown: null, cost: null });
    row = db.getSessionTokens(sessionId);
    assert.equal(row.tokens_window, 1000000, 'ctxWindow 0 must not regress a persisted positive tokens_window');
    assert.equal(row.tokens_total, 520, 'total/ctx still update normally');

    // Same for an explicit null.
    db.updateSessionTokens(sessionId, { total: 540, ctx: 430, ctxWindow: null, exact: true, breakdown: null, cost: null });
    row = db.getSessionTokens(sessionId);
    assert.equal(row.tokens_window, 1000000, 'ctxWindow null must not regress a persisted positive tokens_window');
  }, { dbModule: db });
});

// --- model-facts-cache tests (folded in here — a standalone
// tests-integration/model-facts-cache.test.js would breach
// lint/test-file-count-baseline.json's tests-integration ceiling) -------------------------------
//
// Covers:
//  (a) canonical lookup — lib/model-facts-id.js's canonicalModelFactsId, ported from Memda's
//      packages/agent/lib/model-facts-core.js (CTM must not require memda code).
//  (b) the brain-fallback read path over a REAL read-only better-sqlite3 handle against a
//      synthetic model_facts table (lib/model-overview-brain-fallback.js's readBrainModelFacts).
//  (c) server.js's `_modelFactsCache`/`_scheduleModelFactsRefresh`/`_sessionFactsWindow`,
//      extracted via vm with `requestMemdaData`/`readBrainModelFacts`/`telemetry` injected —
//      same technique as tests-integration/memda-usage-runtime-truth.test.js's
//      loadMemdaUsageRecorder (server.js can't be required directly without side effects): a
//      failed HTTP refresh falls back to the brain read, and once warm, a later failed refresh
//      (both HTTP and brain empty) never blanks the cache.

test('canonicalModelFactsId: lower-cases, strips [1m]/@tags/dated suffix retry input, and provider prefixes', () => {
  const table = [
    ['claude-fable-5-1[1m]', 'claude-fable-5-1'],
    ['Claude-Fable-5-1', 'claude-fable-5-1'],
    ['claude-opus-4-8@default', 'claude-opus-4-8'],
    ['claude-opus-4-8@latest', 'claude-opus-4-8'],
    ['us.anthropic.claude-opus-4-8', 'claude-opus-4-8'],
    ['us-gov.anthropic.claude-opus-4-8', 'claude-opus-4-8'],
    ['anthropic.claude-opus-4-8', 'claude-opus-4-8'],
    ['anthropic/claude-opus-4-8', 'claude-opus-4-8'],
    ['bedrock/anthropic/claude-opus-4-8', 'claude-opus-4-8'],
    ['  claude-sonnet-4-6  ', 'claude-sonnet-4-6'],
    ['', ''],
    [null, ''],
  ];
  for (const [input, expected] of table) {
    assert.equal(canonicalModelFactsId(input), expected, `canonicalModelFactsId(${JSON.stringify(input)})`);
  }
  // Does NOT strip a trailing -YYYYMMDD dated suffix — that is the caller's own retry.
  assert.equal(canonicalModelFactsId('claude-opus-4-8-20260115'), 'claude-opus-4-8-20260115');
});

function tmpBrainDb(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-facts-brain-'));
  const dbPath = path.join(dir, 'memda-brain.db');
  let Database;
  try { Database = require('better-sqlite3'); } catch { return null; }
  const brainDb = new Database(dbPath);
  brainDb.exec(`
    CREATE TABLE model_facts (
      model_id TEXT PRIMARY KEY,
      vendor TEXT NOT NULL DEFAULT '',
      context_window INTEGER,
      max_output_tokens INTEGER,
      cost_per_1m_input REAL,
      cost_per_1m_output REAL,
      cost_per_1m_cache_read REAL,
      cost_per_1m_cache_write REAL,
      source TEXT NOT NULL,
      source_key TEXT NOT NULL DEFAULT '',
      fetched_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const insert = brainDb.prepare(`
    INSERT INTO model_facts (model_id, vendor, context_window, source, fetched_at)
    VALUES (@model_id, @vendor, @context_window, @source, @fetched_at)
  `);
  for (const row of rows) insert.run(row);
  brainDb.close();
  return { dir, dbPath };
}

test('readBrainModelFacts: reads the model_facts table through a read-only handle', () => {
  const brain = tmpBrainDb([
    { model_id: 'claude-opus-4-8', vendor: 'anthropic', context_window: 1000000, source: 'provider-api', fetched_at: new Date().toISOString() },
  ]);
  if (!brain) return; // better-sqlite3 unavailable in this environment — skip, not fail
  try {
    const result = readBrainModelFacts({ dbPath: brain.dbPath });
    assert.ok(result);
    assert.equal(result.count, 1);
    assert.equal(result.facts[0].model_id, 'claude-opus-4-8');
    assert.equal(result.facts[0].context_window, 1000000);
  } finally {
    fs.rmSync(brain.dir, { recursive: true, force: true });
  }
});

test('readBrainModelFacts: a missing db file or missing table is null, never a throw', () => {
  assert.equal(readBrainModelFacts({ dbPath: '/no/such/memda-brain.db' }), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-facts-brain-empty-'));
  const dbPath = path.join(dir, 'memda-brain.db');
  try {
    let Database;
    try { Database = require('better-sqlite3'); } catch { return; }
    const brainDb = new Database(dbPath);
    brainDb.exec('CREATE TABLE unrelated (id INTEGER)');
    brainDb.close();
    assert.equal(readBrainModelFacts({ dbPath }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- server.js's _modelFactsCache, sliced via vm (server.js can't be required directly) -------

function loadModelFactsCache({ requestMemdaData, readBrainModelFacts: brainRead }) {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSource.indexOf('const _modelFactsCache = {');
  const end = serverSource.indexOf('\nfunction _indexModelPricingRows', start);
  assert.ok(start > 0 && end > start, 'server.js _modelFactsCache source anchors must exist');
  const source = serverSource.slice(start, end);
  const telemetryCalls = [];
  const sandbox = {
    canonicalModelFactsId,
    requestMemdaData,
    requestMemdaAllPages,
    readBrainModelFacts: brainRead,
    telemetry: { track: (name, detail) => telemetryCalls.push({ name, detail }) },
    MODEL_FACTS_CACHE_TTL_MS: 5 * 60 * 1000,
    MODEL_FACTS_CACHE_RETRY_MS: 30 * 1000,
    console,
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${source}\nmodule.exports = { _modelFactsCache, _sessionFactsWindow, _scheduleModelFactsRefresh, _indexBrainModelFacts };`,
    sandbox,
  );
  return { ...sandbox.module.exports, telemetryCalls };
}

test('_sessionFactsWindow: HTTP refresh success indexes /api/models/facts by canonical id', async () => {
  const { _sessionFactsWindow, _scheduleModelFactsRefresh, _modelFactsCache } = loadModelFactsCache({
    requestMemdaData: async () => ({ facts: [{ model_id: 'claude-opus-4-8', context_window: 1000000 }], next_page_token: '' }),
    readBrainModelFacts: () => null,
  });
  _scheduleModelFactsRefresh('token-summary');
  assert.ok(_modelFactsCache.refreshing, 'a refresh must be in flight');
  await _modelFactsCache.refreshing;
  assert.equal(_sessionFactsWindow(null, 'claude-opus-4-8[1m]'), 1000000, 'resolves through canonicalization ([1m] stripped)');
  assert.equal(_sessionFactsWindow(null, 'us.anthropic.claude-opus-4-8'), 1000000, 'resolves through provider-prefix stripping');
});

test('_sessionFactsWindow: a rejected HTTP fetch falls back to the brain read', async () => {
  const { _sessionFactsWindow, _scheduleModelFactsRefresh, _modelFactsCache } = loadModelFactsCache({
    requestMemdaData: async () => { throw new Error('ECONNREFUSED'); },
    readBrainModelFacts: () => ({ facts: [{ model_id: 'claude-sonnet-4-6', context_window: 200000 }] }),
  });
  _scheduleModelFactsRefresh('token-summary');
  await _modelFactsCache.refreshing.catch(() => {});
  assert.equal(_sessionFactsWindow(null, 'claude-sonnet-4-6'), 200000);
});

test('_sessionFactsWindow: a failed refresh never blanks an already-warm cache', async () => {
  let httpCall = 0;
  const { _sessionFactsWindow, _scheduleModelFactsRefresh, _modelFactsCache } = loadModelFactsCache({
    requestMemdaData: async () => {
      httpCall += 1;
      if (httpCall === 1) return { facts: [{ model_id: 'claude-opus-4-8', context_window: 1000000 }], next_page_token: '' };
      throw new Error('ECONNREFUSED');
    },
    readBrainModelFacts: () => null, // brain fallback also empty on the second (failing) refresh
  });

  // First refresh warms the cache.
  _scheduleModelFactsRefresh('token-summary');
  await _modelFactsCache.refreshing;
  assert.equal(_sessionFactsWindow(null, 'claude-opus-4-8'), 1000000);

  // Force a second refresh (bypass the TTL gate) that fails end-to-end (HTTP throws, brain
  // fallback returns null) — the previously-warm byModelId map must survive untouched.
  _modelFactsCache.nextRefreshAt = 0;
  _scheduleModelFactsRefresh('token-summary');
  await _modelFactsCache.refreshing.catch(() => {});
  assert.equal(_sessionFactsWindow(null, 'claude-opus-4-8'), 1000000, 'a failed refresh must never blank a warm cache');
});

// --- context1m derivation -----------------------------------------------------------------
// server.js's _sessionTokenSummary derives context1m from the session's model_selected via
// classifyClaudeSelection (NOT normalizeClaudeModelId, which refuses alias/policy literals like
// 'sonnet'/'opusplan' outright and would silently read context1m:false for 'sonnet[1m]' /
// 'opus[1m]' / 'opusplan[1m]'). Sliced directly from server.js (no re-implementation) with the
// real classifyClaudeSelection injected, so this exercises the ACTUAL derivation line, not a
// copy of it.
function deriveContext1mFromServerSource(modelSelected, agentType = 'claude') {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSource.indexOf('const claudeSelectionCls = agentType === \'claude\'');
  const end = serverSource.indexOf('\n', serverSource.indexOf('const context1m = !!(claudeSelectionCls', start));
  assert.ok(start > 0 && end > start, 'server.js context1m derivation source anchors must exist');
  const source = serverSource.slice(start, end);
  const sandbox = { classifyClaudeSelection, agentType, s: { model_selected: modelSelected }, module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(`${source}\nmodule.exports = { context1m };`, sandbox);
  return sandbox.module.exports.context1m;
}

test('context1m derivation: alias/policy [1m] selections resolve true, not just concrete ids', () => {
  assert.equal(deriveContext1mFromServerSource('sonnet[1m]'), true, "alias 'sonnet[1m]' must set context1m");
  assert.equal(deriveContext1mFromServerSource('opus[1m]'), true, "alias 'opus[1m]' must set context1m");
  assert.equal(deriveContext1mFromServerSource('opusplan[1m]'), true, "policy 'opusplan[1m]' must set context1m");
  assert.equal(deriveContext1mFromServerSource('claude-sonnet-4-6[1m]'), true, 'concrete id with [1m] still works');
  assert.equal(deriveContext1mFromServerSource('sonnet'), false, 'no [1m] tag -> false');
  assert.equal(deriveContext1mFromServerSource('sonnet[1m]', 'codex'), false, 'non-claude agentType never reads context1m');
});

test('_sessionFactsWindow: a dated-suffix model id retries the bare canonical id', async () => {
  const { _sessionFactsWindow, _scheduleModelFactsRefresh, _modelFactsCache } = loadModelFactsCache({
    requestMemdaData: async () => ({ facts: [{ model_id: 'claude-opus-4-8', context_window: 1000000 }], next_page_token: '' }),
    readBrainModelFacts: () => null,
  });
  _scheduleModelFactsRefresh('token-summary');
  await _modelFactsCache.refreshing;
  assert.equal(
    _sessionFactsWindow(null, 'claude-opus-4-8-20260115'),
    1000000,
    'a dated model id must retry the bare canonical id on a miss, mirroring lookupFactRowCore',
  );
});

// --- Paged catalog reads: requestMemdaAllPages + the facts/pricing refreshes ---------

function pagedStub(listKey, pages, { failOnPage, extra } = {}) {
  const calls = [];
  const fn = async (pathname, options, timeoutMs) => {
    calls.push({ pathname, timeoutMs });
    const q = new URL(pathname, 'http://x').searchParams;
    const idx = q.get('page_token') ? Number(q.get('page_token')) : 0;
    if (failOnPage === idx + 1) throw new Error('ECONNRESET');
    const rows = pages[idx];
    return {
      [listKey]: rows,
      next_page_token: idx + 1 < pages.length ? String(idx + 1) : '',
      total_size: pages.flat().length,
      ...(idx === 0 ? (extra || {}) : {}),
    };
  };
  return { fn, calls };
}

test('requestMemdaAllPages: complete list across 3 pages, timeout passed to every page call', async () => {
  const { fn, calls } = pagedStub('models', [[{ id: 'a' }, { id: 'b' }], [{ id: 'c' }], [{ id: 'd' }]], { extra: { fallbacks: [{ x: 1 }] } });
  const out = await requestMemdaAllPages(fn, '/api/models/pricing', { listKey: 'models', timeoutMs: 1234, pageSize: 2 });
  assert.deepEqual(out.items.map((r) => r.id), ['a', 'b', 'c', 'd']);
  assert.equal(out.total_size, 4);
  assert.deepEqual(out.first.fallbacks, [{ x: 1 }]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.timeoutMs === 1234), 'per-page timeout');
  assert.match(calls[0].pathname, /^\/api\/models\/pricing\?page_size=2$/);
  assert.match(calls[1].pathname, /page_size=2&page_token=1$/);
});

test('requestMemdaAllPages: throws on repeated token, missing list key, {} body, non-string token, maxPages, and transport error', async () => {
  const loop = async () => ({ models: [{ id: 'a' }], next_page_token: 'same' });
  await assert.rejects(requestMemdaAllPages(loop, '/p', {}), /repeated next_page_token/);
  await assert.rejects(requestMemdaAllPages(async () => ({ next_page_token: '' }), '/p', {}), /no "models" array/);
  await assert.rejects(requestMemdaAllPages(async () => ({}), '/p', {}), /no "models" array/);
  await assert.rejects(requestMemdaAllPages(async () => ({ models: [], next_page_token: 7 }), '/p', {}), /no next_page_token string/);
  let n = 0;
  await assert.rejects(requestMemdaAllPages(async () => ({ models: [], next_page_token: `t${n++}` }), '/p', { maxPages: 3 }), /within 3 pages/);
  assert.equal(n, 3);
  const { fn } = pagedStub('models', [[{ id: 'a' }], [{ id: 'b' }]], { failOnPage: 2 });
  await assert.rejects(requestMemdaAllPages(fn, '/p', {}), /ECONNRESET/);
});

test('_scheduleModelFactsRefresh: reads every page; a page-2 failure leaves a warm cache untouched', async () => {
  const pages = [[{ model_id: 'claude-opus-4-8', context_window: 1000000 }], [{ model_id: 'claude-sonnet-4-6', context_window: 200000 }], [{ model_id: 'gpt-5.5', context_window: 400000 }]];
  const ok = pagedStub('facts', pages);
  let brainCalls = 0;
  const loaded = loadModelFactsCache({ requestMemdaData: ok.fn, readBrainModelFacts: () => { brainCalls += 1; return null; } });
  loaded._scheduleModelFactsRefresh('token-summary');
  await loaded._modelFactsCache.refreshing;
  assert.equal(loaded._modelFactsCache.byModelId.size, 3, 'all three pages indexed');
  assert.equal(ok.calls.length, 3);
  assert.equal(brainCalls, 0, 'no brain fallback on a complete read');
  assert.ok(ok.calls.every((c) => c.timeoutMs === 2500));

  const bad = pagedStub('facts', pages, { failOnPage: 2 });
  const warm = loadModelFactsCache({ requestMemdaData: bad.fn, readBrainModelFacts: () => null });
  warm._modelFactsCache.byModelId = new Map([['claude-opus-4-8', 1000000]]);
  warm._scheduleModelFactsRefresh('token-summary');
  await warm._modelFactsCache.refreshing;
  assert.deepEqual([...warm._modelFactsCache.byModelId.entries()], [['claude-opus-4-8', 1000000]], 'partial prefix is never indexed');
});

function loadModelPricingRefresh({ requestMemdaData, brainModels, now = null }) {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const cacheStart = serverSource.indexOf('const _modelPricingCache = {');
  const cacheEnd = serverSource.indexOf('\nconst _memdaTokenSummaryCache', cacheStart);
  const fnStart = serverSource.indexOf('function _indexModelPricingRows');
  const fnEnd = serverSource.indexOf('\nfunction _sessionTokenPricingRows', fnStart);
  assert.ok(cacheStart > 0 && cacheEnd > cacheStart && fnStart > 0 && fnEnd > fnStart, 'pricing source anchors must exist');
  const sandbox = {
    requestMemdaData,
    requestMemdaAllPages,
    readBrainModelOverview: () => ({ models: brainModels || [] }),
    serverConfig: {},
    telemetry: { track() {} },
    MODEL_PRICING_CACHE_TTL_MS: 300000,
    MODEL_PRICING_CACHE_RETRY_MS: 30000,
    module: { exports: {} },
    ...(now === null ? {} : { Date: { now: () => now } }),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${serverSource.slice(cacheStart, cacheEnd)}\n${serverSource.slice(fnStart, fnEnd)}\nmodule.exports = { _modelPricingCache, _scheduleModelPricingRefresh };`, sandbox);
  return sandbox.module.exports;
}

test('_scheduleModelPricingRefresh: holds every page, no brain fallback; a page-2 failure keeps a warm cache', async () => {
  const pages = [[{ id: 'a' }], [{ id: 'b' }], [{ id: 'c' }]];
  const ok = pagedStub('models', pages, { extra: { fallbacks: [] } });
  const full = loadModelPricingRefresh({ requestMemdaData: ok.fn, brainModels: [{ id: 'brain' }] });
  full._scheduleModelPricingRefresh('token-summary');
  await full._modelPricingCache.refreshing;
  assert.deepEqual(full._modelPricingCache.rows.map((r) => r.id), ['a', 'b', 'c']);
  assert.equal(ok.calls.length, 3);

  const bad = pagedStub('models', pages, { failOnPage: 2 });
  const warm = loadModelPricingRefresh({ requestMemdaData: bad.fn });
  warm._modelPricingCache.rows = [{ id: 'warm' }];
  warm._scheduleModelPricingRefresh('token-summary');
  await warm._modelPricingCache.refreshing;
  assert.deepEqual(warm._modelPricingCache.rows.map((r) => r.id), ['warm'], 'failed refresh never blanks a warm cache');
});

test('the pricing cache records its source; a fallback index retries Memda within 30 s, a Memda index keeps the TTL', async () => {
  const pages = [[{ id: 'a' }]];
  const ok = loadModelPricingRefresh({ requestMemdaData: pagedStub('models', pages, { extra: { fallbacks: [] } }).fn, brainModels: [{ id: 'brain' }], now: 1000 });
  assert.equal(ok._modelPricingCache.source, null);
  ok._scheduleModelPricingRefresh('token-summary');
  await ok._modelPricingCache.refreshing;
  assert.equal(ok._modelPricingCache.source, 'memda');
  assert.equal(ok._modelPricingCache.nextRefreshAt, 1000 + 300000, 'Memda catalog keeps the TTL');
  assert.deepEqual(
    { source: ok._modelPricingCache.source, loaded_at: ok._modelPricingCache.loadedAt || null, rows: ok._modelPricingCache.rows.length, next_refresh_at: ok._modelPricingCache.nextRefreshAt || null },
    { source: 'memda', loaded_at: 1000, rows: 1, next_refresh_at: 301000 },
  );

  const bad = loadModelPricingRefresh({ requestMemdaData: pagedStub('models', [[{ id: 'a' }], [{ id: 'b' }]], { failOnPage: 2 }).fn, brainModels: [{ id: 'brain' }], now: 1000 });
  bad._scheduleModelPricingRefresh('token-summary');
  await bad._modelPricingCache.refreshing;
  assert.equal(bad._modelPricingCache.source, 'brain_fallback');
  assert.deepEqual(bad._modelPricingCache.rows.map((r) => r.id), ['brain']);
  assert.equal(bad._modelPricingCache.nextRefreshAt, 1000 + 30000, 'fallback catalog is retried after the retry window');
  assert.deepEqual(
    { source: bad._modelPricingCache.source, loaded_at: bad._modelPricingCache.loadedAt || null, rows: bad._modelPricingCache.rows.length, next_refresh_at: bad._modelPricingCache.nextRefreshAt || null },
    { source: 'brain_fallback', loaded_at: 1000, rows: 1, next_refresh_at: 31000 },
  );
});

test('canonical read selects scoped latest source usage and exact immutable price evidence', () => {
  const Database = require('better-sqlite3');
  const conn = new Database(':memory:');
  try {
    ensureUsageSchema(conn); ensureUsageReportingSchema(conn);
    const insert = conn.prepare(`INSERT INTO usage_observations (owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,session_id,origin_prompt_id,agent_run_id,provider,requested_model,served_model,occurred_at,observed_at,usage_json,canonical_call_id,source_revision,event_kind,agent_role,served_model_source,currency)
      VALUES (@owner,@observation_id,@source_record_id,@source,'attempt',@revision,@attempt_id,@session_id,@origin_prompt_id,@agent_run_id,@provider,@requested_model,@served_model,@occurred_at,@occurred_at,@usage_json,@canonical_call_id,@source_revision,@event_kind,@agent_role,@served_model_source,@currency)`);
    const usage = JSON.stringify({ normalization_version: '1', valid: true, input_total: 10, output_total: 2, cache_read_input: 0, cache_write_input: 0, cache_write_5m_input: null, cache_write_1h_input: null, reasoning_output: 0 });
    const row = { owner: 'ctm', revision: 1, session_id: 's', origin_prompt_id: 'p', agent_run_id: 'a', provider: 'anthropic', requested_model: 'fable', served_model: 'fable', occurred_at: '2026-10-07T00:00:00.000Z', usage_json: usage, source_revision: 1, event_kind: 'source_usage', agent_role: 'primary', served_model_source: 'response_record', currency: 'USD' };
    insert.run({ ...row, observation_id: 'old', source_record_id: 'r', source: 'x', attempt_id: 'a-old', canonical_call_id: 'cid-old' });
    insert.run({ ...row, observation_id: 'new', source_record_id: 'r', source: 'x', attempt_id: 'a-new', canonical_call_id: 'cid-new', source_revision: 2, revision: 2, served_model: 'sonnet' });
    insert.run({ ...row, observation_id: 'other', source_record_id: 'z', source: 'x', attempt_id: 'a-other', canonical_call_id: 'cid-other', origin_prompt_id: 'other', agent_role: 'unknown' });
    conn.prepare(`INSERT INTO usage_price_evidence(owner,observation_id,attempt_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id,currency,complete,known_estimate_decimal,evidence_schema_version) VALUES ('ctm','new','a-new','original_estimate','t',?,'2026-10-07T00:00:01.000Z','cid-new','USD',1,'0.000012',2)`).run(JSON.stringify({ known_estimate_decimal: '0.000012', complete: true, billing_basis: 'api_equivalent_estimate', currency: 'USD' }));
    const result = readCanonicalUsage({ db: conn, filters: { sessionId: 's', scope: 'prompt_tree', promptId: 'p' } });
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].served_model, 'sonnet');
    assert.equal(result.totals.known_estimate_decimal, '0.000012');
    assert.equal(result.totals.legacy_estimate_usd, null);
  } finally { conn.close(); }
});

test('canonical read keeps grand totals outside a bounded page and selects exact current price evidence', () => {
  const Database = require('better-sqlite3');
  const conn = new Database(':memory:');
  try {
    ensureUsageSchema(conn); ensureUsageReportingSchema(conn);
    const insert = conn.prepare(`INSERT INTO usage_observations (owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,session_id,origin_prompt_id,agent_run_id,provider,served_model,occurred_at,observed_at,usage_json,source_revision,event_kind,agent_role)
      VALUES ('ctm',@id,@id,'fixture','attempt',1,@id,'canonical-sql','prompt','run','anthropic','model',@at,@at,@usage,1,'source_usage','unknown')`);
    const usage = JSON.stringify({ normalization_version: '1', valid: true, input_total: 1, output_total: 2, cache_read_input: 0, cache_write_input: 0, cache_write_5m_input: null, cache_write_1h_input: null, reasoning_output: 0 });
    for (let index = 0; index < 3; index += 1) {
      const id = `record-${index}`;
      insert.run({ id, at: `2026-10-07T00:00:0${index}.000Z`, usage });
      conn.prepare(`INSERT INTO usage_price_evidence(owner,observation_id,attempt_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id,currency,complete,known_estimate_decimal,evidence_schema_version)
        VALUES ('ctm',? ,?,'original_estimate','tariff',?,'2026-10-07T00:00:10.000Z',?,'USD',1,'0.1',2)`).run(id, id, JSON.stringify({ known_estimate_decimal: '0.1', complete: true, billing_basis: 'api_equivalent_estimate', currency: 'USD' }), id);
    }
    const result = readCanonicalUsage({ db: conn, filters: { sessionId: 'canonical-sql' }, limit: 2 });
    assert.equal(result.price_view, 'latest_recorded');
    assert.equal(result.calls.length, 2);
    assert.equal(result.has_more, true);
    assert.equal(result.totals.attempts, 3);
    assert.equal(result.totals.known_estimate_decimal, '0.3');
  } finally { conn.close(); }
});

test('canonical SQL groups rank keys before currency buckets and prompt scope excludes resumed runs', () => {
  const Database = require('better-sqlite3');
  const conn = new Database(':memory:');
  try {
    ensureUsageSchema(conn); ensureUsageReportingSchema(conn);
    const insert = conn.prepare(`INSERT INTO usage_observations (owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,session_id,origin_prompt_id,agent_run_id,provider,requested_model,requested_model_source,served_model,occurred_at,observed_at,usage_json,source_revision,event_kind,agent_role)
      VALUES ('ctm',@id,@id,'fixture','attempt',1,@id,'sql-groups',@prompt,'resumed','anthropic','configured','turn_configuration',NULL,@at,@at,@usage,1,'source_usage','unknown')`);
    const usage = JSON.stringify({ normalization_version: '1', valid: true, input_total: 1, output_total: 1, cache_read_input: 0, cache_write_input: 0, cache_write_5m_input: null, cache_write_1h_input: null, reasoning_output: 0 });
    for (let index = 0; index < 502; index += 1) {
      const id = `many-${index}`; const prompt = index === 501 ? 'prompt-b' : 'prompt-a';
      insert.run({ id, prompt, at: `2026-10-07T00:00:${String(index % 60).padStart(2, '0')}.000Z`, usage });
      const currency = index % 2 ? 'EUR' : 'USD';
      conn.prepare(`INSERT INTO usage_price_evidence(owner,observation_id,attempt_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id,currency,complete,known_estimate_decimal,evidence_schema_version) VALUES ('ctm',? ,?,'original_estimate','tariff',?,'2026-10-07T00:00:10.000Z',?, ?,1,'0.1',2)`).run(id, id, JSON.stringify({ known_estimate_decimal: '0.1', complete: true, billing_basis: 'api_equivalent_estimate', currency }), id, currency);
    }
    const result = readCanonicalUsage({ db: conn, filters: { sessionId: 'sql-groups', scope: 'prompt_tree', promptId: 'prompt-a' }, limit: 2, groupLimit: 1 });
    assert.equal(result.calls.length, 2);
    assert.equal(result.totals.attempts, 501);
    assert.equal(result.byAgent.length, 1, 'one agent key is not split by its two money buckets');
    assert.equal(result.byAgent[0].attempts, 501);
    assert.deepEqual(JSON.parse(result.byModel[0].id), ['configured', 'turn_configuration']);
    assert.equal(result.byModel[0].attempts, 501);
  } finally { conn.close(); }
});

test('canonical SQL quality counters reject malformed token evidence and remainder retains every omitted key and currency', () => {
  const Database = require('better-sqlite3'); const conn = new Database(':memory:');
  try {
    ensureUsageSchema(conn); ensureUsageReportingSchema(conn);
    const insert = conn.prepare(`INSERT INTO usage_observations (owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,session_id,origin_prompt_id,agent_run_id,occurred_at,observed_at,usage_json,source_revision,event_kind)
      VALUES ('ctm',@id,@id,'fixture','attempt',1,@id,'quality','prompt',@agent,@at,@at,@usage,1,'source_usage')`);
    const evidence = conn.prepare(`INSERT INTO usage_price_evidence(owner,observation_id,attempt_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id,currency,complete,known_estimate_decimal,evidence_schema_version) VALUES ('ctm',? ,?,'original_estimate','tariff',?,'2026-10-07T00:00:10.000Z',? ,?,1,'0.1',2)`);
    const valid = JSON.stringify({ valid: true, input_total: 2, output_total: 1 });
    for (const [index, agent, usage, currency] of [[0, 'kept', valid, 'USD'], [1, 'omitted-a', valid, 'EUR'], [2, 'omitted-b', '{not-json', 'USD']]) {
      const id = `quality-${index}`; const at = `2026-10-07T00:00:0${index}.000Z`;
      insert.run({ id, agent, at, usage }); evidence.run(id, id, JSON.stringify({ billing_basis: 'estimate' }), id, currency);
    }
    const result = readCanonicalUsage({ db: conn, filters: { sessionId: 'quality' }, groupLimit: 1 });
    const remainder = result.byAgent.find((row) => row.remainder);
    assert.equal(result.coverage.invalid_usage_evidence, 1);
    assert.equal(remainder.attempts, 2);
    assert.deepEqual(JSON.parse(remainder.id), ['__remainder__', { kind: 'remainder' }]);
    assert.deepEqual(Object.keys(remainder.money_by_currency).sort(), ['EUR', 'USD']);
  } finally { conn.close(); }
});

test('canonical SQL exposes null aggregate token fields when exact aggregate exceeds JS capacity', () => {
  const Database = require('better-sqlite3'); const conn = new Database(':memory:');
  try {
    ensureUsageSchema(conn); ensureUsageReportingSchema(conn);
    const insert = conn.prepare(`INSERT INTO usage_observations(owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,session_id,occurred_at,observed_at,usage_json,source_revision,event_kind)
      VALUES ('ctm',@id,@id,'fixture','attempt',1,@id,'overflow',@at,@at,@usage,1,'source_usage')`);
    const usage = JSON.stringify({ valid: true, input_total: 9007199254740991, output_total: 0 });
    insert.run({ id: 'one', at: '2026-10-07T00:00:00.000Z', usage }); insert.run({ id: 'two', at: '2026-10-07T00:00:01.000Z', usage });
    const result = readCanonicalUsage({ db: conn, filters: { sessionId: 'overflow' } });
    assert.equal(result.totals.input_total, null);
    assert.equal(result.totals.known_subtotals.input_total, null);
    assert.ok(result.totals.diagnostics.some((entry) => entry.code === 'numeric_capacity_exceeded' && entry.field === 'input_total'));
  } finally { conn.close(); }
});

test('canonical SQL keyset pages same-timestamp calls without duplicates or skips', () => {
  const Database = require('better-sqlite3'); const conn = new Database(':memory:');
  try {
    ensureUsageSchema(conn); ensureUsageReportingSchema(conn);
    const insert = conn.prepare(`INSERT INTO usage_observations(owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,session_id,occurred_at,observed_at,usage_json,source_revision,event_kind)
      VALUES ('ctm',@id,@id,'fixture','attempt',1,@id,'same-time','2026-10-07T00:00:00.000Z','2026-10-07T00:00:00.000Z',@usage,1,'source_usage')`);
    const usage = JSON.stringify({ valid: true, input_total: 1, output_total: 1 });
    for (const id of ['a', 'b', 'c']) insert.run({ id, usage });
    let after = null; const seen = [];
    do { const page = readCanonicalUsage({ db: conn, filters: { sessionId: 'same-time' }, limit: 1, after }); seen.push(...page.calls.map((call) => call.observation_id)); after = page.next_key; } while (after);
    assert.equal(new Set(seen).size, 3); assert.deepEqual(seen.sort(), ['a', 'b', 'c']);
  } finally { conn.close(); }
});

test('canonical SQL selects only the new source revision original evidence after a prior correction', () => {
  const Database = require('better-sqlite3'); const conn = new Database(':memory:');
  try {
    ensureUsageSchema(conn); ensureUsageReportingSchema(conn);
    const insert = conn.prepare(`INSERT INTO usage_observations(owner,observation_id,source_record_id,source,observation_type,revision,attempt_id,session_id,occurred_at,observed_at,usage_json,source_revision,event_kind,usage_source_observation_id,price_view)
      VALUES ('ctm',@id,'record','fixture','attempt',@revision,@id,'prices','2026-10-07T00:00:00.000Z','2026-10-07T00:00:00.000Z',@usage,@sourceRevision,@kind,@sourceObservation,@view)`);
    const addPrice = conn.prepare(`INSERT INTO usage_price_evidence(owner,observation_id,attempt_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id,currency,complete,known_estimate_decimal,evidence_schema_version) VALUES ('ctm',? ,? ,? ,? ,'{}','2026-10-07T00:00:01.000Z',? ,'USD',1,?,2)`);
    const usage = JSON.stringify({ valid: true, input_total: 1, output_total: 1 });
    insert.run({ id: 'source-v1', revision: 1, sourceRevision: 1, kind: 'source_usage', sourceObservation: null, view: null, usage });
    addPrice.run('source-v1', 'source-v1', 'original_estimate', 'original-v1', 'cid', '0.1');
    insert.run({ id: 'correction-v1', revision: 2, sourceRevision: 1, kind: 'price_correction', sourceObservation: 'source-v1', view: 'explicit_reprice', usage });
    addPrice.run('correction-v1', 'correction-v1', 'explicit_reprice', 'corrected-v1', 'cid', '0.2');
    insert.run({ id: 'source-v2', revision: 3, sourceRevision: 2, kind: 'source_usage', sourceObservation: null, view: null, usage });
    addPrice.run('source-v2', 'source-v2', 'original_estimate', 'original-v1', 'cid', '0.1');
    const result = readCanonicalUsage({ db: conn, filters: { sessionId: 'prices' } });
    assert.equal(result.calls.length, 1); assert.equal(result.calls[0].observation_id, 'source-v2');
    assert.equal(result.calls[0].price.tariff_snapshot_id, 'original-v1'); assert.equal(result.calls[0].price.amount, '0.1');
  } finally { conn.close(); }
});

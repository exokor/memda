// Unit coverage for the consolidated model-chip tooltip (_tokenChipTitleSuffix in
// public/index.html). Previously the chip had TWO near-duplicate tooltips and only
// the token-number badge's carried the "Cost:" line — so hovering the model name
// (e.g. on a codex GPT-5.5 session) showed no price. The badge tooltip was removed
// and the cost folded into the single chip tooltip; this test pins that the one
// tooltip carries the cost (for codex AND claude) and that estimated sessions omit it.
//
// Slice-and-eval the relevant pure functions (rates table + cost + breakdown +
// suffix) so the logic is regression-tested without a browser.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const pricingFixture = require('@memda/shared/model-pricing-fixture.json');
const { nativeModelChipDecoration, presentLeadModel } = require('../public/js/coding-session-model-presentation');
const sessionModelPicker = require('../public/js/session-model-picker');
const vm = require('node:vm');
const codingSessionModelPresentation = require('../public/js/coding-session-model-presentation');

// The owner-scoped request paths (request-state GET, frames, reset) need the private-model lifetime,
// which the picker reads from its browser root. Load both sources into one sandbox the way
// memda-session-model-catalog.test.js does, so `root.CtmPrivateModelLifetime` is the real module.
function loadOwnedSessionModelPicker() {
  const publicJs = path.join(__dirname, '..', 'public', 'js');
  const sandbox = { AbortController, setTimeout, clearTimeout, CTMCodingModelPresentation: codingSessionModelPresentation };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(publicJs, 'private-model-lifetime.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(publicJs, 'session-model-picker.js'), 'utf8'), sandbox);
  return sandbox.CtmSessionModelPicker;
}

// A Root private access whose one lease stays current for the whole test.
function fakePrivateAccess() {
  const lease = { id: 'token-chip-test-lease' };
  return {
    capture: () => lease,
    isCurrent: (candidate) => candidate === lease,
    verifyCurrent: async (candidate) => candidate === lease,
    registerDisposer: () => true,
  };
}

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const coreUtil = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');

// Block A: rates table → end of _tokenBreakdownLines (stops at _applySessionTokens).
const aStart = html.indexOf('var _FALLBACK_MODEL_RATES');
const aEnd = html.indexOf('function _applySessionTokens');
// Block B: _tokenChipTitleSuffix + _compactNum (stops at populateModelSwitcher).
const bStart = html.indexOf('function _tokenChipTitleSuffix');
const bEnd = html.indexOf('function populateModelSwitcher');
assert.ok(aStart > 0 && aEnd > aStart, 'rates/cost source anchors must be present');
assert.ok(bStart > 0 && bEnd > bStart, 'suffix/compactNum source anchors must be present');

// A `window.CTMModelTokenBadge = {...}` registration sits BETWEEN _tokenChipTitleSuffix and
// _compactNum — an impure side-effect that references `window` + _renderModelTokenBadgeInto (both
// outside these pure slices), so eval'ing it under `new Function` throws "window is not defined".
// Exclude just that registration; keep the two pure function declarations that bracket it (both are
// `function` declarations, so they hoist regardless of order). Tolerate its absence (future refactor).
const bRegStart = html.indexOf('window.CTMModelTokenBadge', bStart);
const bCompact = html.indexOf('function _compactNum', bStart);
const blockB = (bRegStart > bStart && bRegStart < bEnd && bCompact > bRegStart && bCompact < bEnd)
  ? html.slice(bStart, bRegStart) + '\n' + html.slice(bCompact, bEnd)
  : html.slice(bStart, bEnd);

const src =
  coreUtil + '\n' +
  'var _pricingRows = null;\n' +                 // null = force the built-in fallback rates
  'function _scheduleModelPricingFetch() {}\n' +
  // The pricing-endpoint rows are the only served price source now (the registry branch of
  // _modelRatesFor is gone): stand in for _modelPricingCacheRatesFor over injected rows.
  'function _modelPricingCacheRatesFor(id) {\n' +
  '  var hit = (_pricingRows || []).find(function(r) { return r.model_id === id; });\n' +
  '  return hit ? { rin: hit.cost_per_1m_input, rout: hit.cost_per_1m_output, rCacheRead: hit.cost_per_1m_cache_read, rCacheWrite: hit.cost_per_1m_cache_write, source: "pricing_endpoint" } : null;\n' +
  '}\n' +
  html.slice(aStart, aEnd) + '\n' +
  blockB + '\n' +
  '; return { suffix: _tokenChipTitleSuffix, cost: _estimateSessionCostUSD, setRegistry: function(rows) { _pricingRows = rows; } };';
// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
const M = new Function(src)();

function codexTokens() {
  return {
    total: 128000000,
    cumulativeTotal: 128000000,
    exact: true,
    window: 258000,
    ctx: 183000,
    ctxPct: 71,
    pctLeftNative: 29,
    label: '183k',
    contextLabel: '183k',
    totalLabel: '128M',
    breakdown: { input: 124000000, output: 3200000, reasoning: 1200000, cacheRead: 1313000000, cacheCreate: 0 },
  };
}

test('codex GPT-5.5 without registry pricing omits Cost instead of implying free', () => {
  const t = codexTokens();
  M.setRegistry(null);
  assert.equal(M.cost(t, 'gpt-5.5', 'codex'), null);
  const tip = M.suffix(t, 'gpt-5.5', 'codex');
  assert.doesNotMatch(tip, /Cost:/);
  assert.match(tip, /Context: 183,000 tokens · 71% of 258k ctx · 29% left/);
  assert.match(tip, /Lifetime: 128,000,000 tokens/);
  assert.match(tip, /= 128M total/, 'tooltip keeps the counted-bucket total');
  assert.match(tip, /cache-read 1313M — excluded/, 'cache-read shown as excluded');
});

test('codex GPT-5.5 with registry pricing gets the Cost line', () => {
  const t = codexTokens();
  M.setRegistry([{
    model_id: 'gpt-5.5',
    cost_per_1m_input: 5,
    cost_per_1m_output: 30,
    cost_per_1m_cache_read: 0.5,
    cost_per_1m_cache_write: 6.25,
  }]);
  assert.ok(M.cost(t, 'gpt-5.5', 'codex') > 0);
  assert.match(M.suffix(t, 'gpt-5.5', 'codex'), /Cost: ~\$/);
  M.setRegistry(null);
});

test('browser cost formula matches the shared cache-aware fixture', () => {
  M.setRegistry(null);
  const tokens = {
    total: pricingFixture.usage.inputTokens + pricingFixture.usage.cacheWriteInputTokens
      + pricingFixture.usage.outputTokens + pricingFixture.usage.reasoningOutputTokens,
    exact: true,
    breakdown: {
      input: pricingFixture.usage.inputTokens,
      output: pricingFixture.usage.outputTokens,
      reasoning: pricingFixture.usage.reasoningOutputTokens,
      cacheRead: pricingFixture.usage.cachedInputTokens,
      cacheCreate: pricingFixture.usage.cacheWriteInputTokens,
    },
  };
  assert.ok(Math.abs(M.cost(tokens, pricingFixture.model, pricingFixture.provider) - pricingFixture.expectedCostUsd) < 1e-12);
});

test('browser cost formula prices disjoint Codex reasoning without double count', () => {
  const fixture = pricingFixture.codexSubsetUsage;
  M.setRegistry([{
    model_id: fixture.model,
    ...fixture.rates,
  }]);
  const tokens = {
    total: fixture.expectedCountedTotal,
    exact: true,
    breakdown: {
      input: fixture.normalized.inputTokens,
      output: fixture.normalized.outputTokens,
      reasoning: fixture.normalized.reasoningOutputTokens,
      cacheRead: fixture.normalized.cachedInputTokens,
      cacheCreate: fixture.normalized.cacheWriteInputTokens,
    },
  };
  assert.ok(Math.abs(M.cost(tokens, fixture.model, fixture.provider) - fixture.expectedCostUsd) < 1e-12);
  M.setRegistry(null);
});

test('not codex-specific: claude session also gets the Cost line in the same tooltip', () => {
  const t = codexTokens();
  M.setRegistry(null);
  const tip = M.suffix(t, 'claude-opus-4-8', 'anthropic');
  assert.ok(M.cost(t, 'claude-opus-4-8', 'anthropic') > 0);
  assert.match(tip, /Cost: ~\$/);
});

test('estimated (non-exact) session: no Cost line, marked (estimated)', () => {
  const t = { total: 50000, cumulativeTotal: 50000, ctx: 50000, exact: false, window: 200000, ctxPct: null, suppressPct: true, label: '50k', breakdown: {} };
  const tip = M.suffix(t, 'some-unpriced-model', 'other');
  assert.doesNotMatch(tip, /Cost:/);
  assert.match(tip, /\(estimated; percent hidden until native usage is available\)/);
});

test('estimate/null-context tooltip does not show fake 0% context occupancy', () => {
  const t = { total: 50000, cumulativeTotal: 50000, exact: false, window: 200000, ctx: null, ctxPct: 0, suppressPct: true, label: '50k', breakdown: {} };
  const tip = M.suffix(t, 'some-unpriced-model', 'other');
  assert.doesNotMatch(tip, /0% of/);
  assert.match(tip, /Context: ~50k tokens/);
});

test('unknown/unpriced model on an exact session: tooltip still renders, just no Cost', () => {
  const t = codexTokens();
  M.setRegistry(null);
  assert.equal(M.cost(t, 'totally-unknown-model-xyz', 'other'), null);
  const tip = M.suffix(t, 'totally-unknown-model-xyz', 'other');
  assert.doesNotMatch(tip, /Cost:/);
  assert.match(tip, /= 128M total/);   // breakdown still present
});

// ---- The browser pricing walk is gated by cache freshness, an in-flight guard and a failure backoff ----
function pricingFetchHarness() {
  const start = html.indexOf('var _MODEL_PRICING_CACHE_KEY');
  const end = html.indexOf('function _modelPricingCacheRatesFor');
  assert.ok(start > 0 && end > start, 'pricing cache/fetch source anchors must be present');
  const store = {};
  const h = { calls: 0, now: 1_000_000, outcome: 'ok', updates: 0, pending: null };
  const stubs = {
    state: { token: 'tok', sessions: new Map() },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    Date: { now: () => h.now },
    fetchAllModelPages: () => {
      h.calls += 1;
      return h.outcome === 'ok'
        ? Promise.resolve({ first: { schema_version: 1 }, items: [{ model_id: 'm', cost_per_1m_input: 1, cost_per_1m_output: 2 }] })
        : Promise.reject(new Error('boom'));
    },
    updateAllModelSwitchers: () => { h.updates += 1; },
  };
  const names = Object.keys(stubs);
  // eslint-disable-next-line no-new-func -- evaluating our OWN trusted source slice
  const api = new Function(...names, html.slice(start, end) + '\n; return { schedule: _scheduleModelPricingFetch, write: _writeModelPricingCache, clear: _clearModelPricingCache };')(...names.map((n) => stubs[n]));
  return Object.assign(h, api);
}
const settle = () => new Promise((r) => setImmediate(r));

test('a fresh pricing cache issues no fetch', () => {
  const h = pricingFetchHarness();
  h.write({ models: [{ model_id: 'm' }] });
  h.schedule();
  assert.equal(h.calls, 0);
});

test('after a successful walk a second call issues no fetch and does not re-render chips', async () => {
  const h = pricingFetchHarness();
  h.schedule();
  h.schedule(); // in flight
  assert.equal(h.calls, 1);
  await settle();
  assert.equal(h.updates, 1);
  h.schedule(); // what updateAllModelSwitchers -> _modelRatesFor does
  assert.equal(h.calls, 1);
});

test('after a failed walk nothing is retried within 60 s, and one retry is allowed after it', async () => {
  const h = pricingFetchHarness();
  h.outcome = 'fail';
  h.schedule();
  await settle();
  assert.equal(h.calls, 1);
  h.now += 59_000;
  h.schedule();
  assert.equal(h.calls, 1, 'inside the backoff');
  h.now += 2_000;
  h.schedule();
  assert.equal(h.calls, 2, 'after the backoff');
  await settle();
  h.clear(); // the WS models invalidation clears the cache and the backoff
  h.schedule();
  assert.equal(h.calls, 3, 'an invalidation allows an immediate refetch');
});

test('a WS models invalidation causes exactly one refetch, and none while a walk is in flight', async () => {
  const h = pricingFetchHarness();
  h.schedule();
  await settle();
  assert.equal(h.calls, 1);
  h.schedule();
  assert.equal(h.calls, 1, 'fresh cache: no fetch');
  h.clear(); // what onDataChanged does for models / model-registry / providers
  h.clear(); // repeated events
  h.schedule();
  h.schedule(); // second chip render while the walk is in flight
  assert.equal(h.calls, 2, 'one refetch for the invalidation');
  h.clear(); // an invalidation mid-walk
  h.schedule();
  assert.equal(h.calls, 2, 'the in-flight guard blocks a second walk');
  await settle();
  h.schedule();
  assert.equal(h.calls, 2, 'the finished walk is fresh again');
});

test('the chip renders the percent whenever it is a finite number, including 0', () => {
  assert.doesNotMatch(html, /tokens\.ctxPct > 0/);
  assert.match(html, /Number\.isFinite\(Number\(tokens\.ctxPct\)\)/);
});

// ---------------------------------------------------------------------------
// A summary
// the server marked stale (`tokens.stale === true`) renders `?` in place of the percent with the
// ctx-stale dim class, and the tooltip says when it was last measured instead of a `% of` line.
// ---------------------------------------------------------------------------
const cStart = html.indexOf('function _renderModelTokenBadgeInto');
const cEnd = html.indexOf('var _MODEL_PRICING_CACHE_KEY');
assert.ok(cStart > 0 && cEnd > cStart, 'badge renderer source anchors must be present');

// A tiny DOM stub: _renderModelTokenBadgeInto only needs createElement + classList + appendChild.
function makeDomStub() {
  function makeEl(tag) {
    const classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      childNodes: [],
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      appendChild(child) { node.childNodes.push(child); return child; },
      querySelector() { return null; },
      remove() {},
    };
    return node;
  }
  return { createElement: makeEl };
}

// Block C: the badge renderer + blockB (_tokenChipTitleSuffix + _compactNum); `_compactStaleAge`
// comes from public/js/core/01-util.js (coreUtil).
const badgeSrc =
  'var document = __document;\n' +
  coreUtil + '\n' +
  html.slice(cStart, cEnd) + '\n' +
  blockB + '\n' +
  '; return { render: _renderModelTokenBadgeInto, age: _compactStaleAge };';
const badgeDom = makeDomStub();
// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
const B = new Function('__document', badgeSrc)(badgeDom);

function renderTokenBadge(tokens, opts) {
  const host = badgeDom.createElement('div');
  B.render(host, tokens, opts);
  return host.childNodes[0];
}

test('a stale token summary renders `?` (no %) with the ctx-stale class and no ctx-full', () => {
  const stale = Object.assign(codexTokens(), { stale: true, staleSinceMs: Date.now() - 45_000 });
  const badge = renderTokenBadge(stale, { prefix: ' · ' });
  assert.ok(badge, 'a badge is rendered');
  assert.match(badge.textContent, /\?/, 'the badge shows the stale marker');
  assert.doesNotMatch(badge.textContent, /%/, 'no percent is shown for a stale summary');
  assert.equal(badge.classList.contains('ctx-stale'), true);
  assert.equal(badge.classList.contains('ctx-full'), false);
  assert.equal(badge.classList.contains('ctx-warn'), false);
});

test('a fresh token summary renders exactly as before', () => {
  const badge = renderTokenBadge(codexTokens(), { prefix: ' · ' });
  assert.ok(badge);
  assert.match(badge.textContent, /71%/);
  assert.equal(badge.classList.contains('ctx-stale'), false);
});

test('the stale tooltip says "last measured … ago" and carries no "% of"', () => {
  const stale = Object.assign(codexTokens(), { stale: true, staleSinceMs: Date.now() - 12 * 60_000 });
  const tip = M.suffix(stale, 'gpt-5.5', 'codex');
  assert.match(tip, /Context: 183,000 tokens · last measured 12m ago; the transcript has changed since/);
  assert.doesNotMatch(tip, /% of/);
});

test('the compact stale age renders 45s / 12m / 3h', () => {
  assert.equal(B.age(45_000), '45s');
  assert.equal(B.age(12 * 60_000), '12m');
  assert.equal(B.age(3 * 60 * 60_000), '3h');
});

function fact(value, extra) {
  return Object.assign({ value, providerId: null, selectionKind: null, effort: null, source: 'native', observedAtMs: 10, sourceRevision: 1 }, extra || {});
}

test('CTM pending Claude and Codex requests headline the requested model and retain observed model', () => {
  for (const [providerId, modelId] of [['claude', 'claude-sonnet-4'], ['codex', 'gpt-5.5']]) {
    const state = { selection: fact('old'), resolved: fact('served'), lastCompletedTurn: fact('last-turn', { observedAtMs: 11 }) };
    const result = presentLeadModel(state, { state: 'awaiting_turn', effort_only: false, model_id: modelId, effort: ' high ', providerId }, null);
    assert.equal(result.modelId, modelId);
    assert.equal(result.observedModelId, 'last-turn');
    assert.equal(result.lastUsedValue, 'last-turn');
    assert.equal(result.selectedValue, modelId);
    assert.equal(result.state, 'selected-awaiting-turn');
    assert.equal(result.source, 'ctm:request');
    assert.equal(result.providerId, providerId);
    assert.equal(result.effort, 'high');
  }
});

test('native selection awaits a matching completed turn for Claude and Codex', () => {
  for (const model of ['claude-opus-5', 'gpt-5.5']) {
    const state = { selection: fact(model, { selectionKind: 'concrete', observedAtMs: 20 }), resolved: fact(model, { observedAtMs: 21 }), lastCompletedTurn: null };
    assert.equal(presentLeadModel(state).state, 'selected-awaiting-turn');
    state.lastCompletedTurn = fact(model, { observedAtMs: 21 });
    assert.equal(presentLeadModel(state).state, 'confirmed');
    assert.equal(presentLeadModel(state).modelId, model);
  }
});

test('policy selection stays the headline while a differing served model remains last-used', () => {
  for (const policy of ['Auto', 'opusplan', 'Policy: route through the account default']) {
    const result = presentLeadModel({ selection: fact(policy, { selectionKind: 'policy' }), resolved: fact('claude-opus-5'), lastCompletedTurn: fact('claude-opus-5', { observedAtMs: 12 }) });
    assert.equal(result.modelId, policy);
    assert.equal(result.selectedValue, policy);
    assert.equal(result.lastUsedValue, 'claude-opus-5');
    assert.equal(result.state, 'confirmed');
  }
  const restoredPolicy = presentLeadModel({ selection: fact('Automatic route', { selectionKind: 'policy', source: 'db:restore' }), resolved: null, lastCompletedTurn: null });
  assert.equal(restoredPolicy.state, 'last-observed');
  const textOnly = presentLeadModel({ selection: fact('Auto'), resolved: null, lastCompletedTurn: null });
  assert.equal(textOnly.state, 'selected-awaiting-turn');
  assert.equal(textOnly.modelId, 'Auto');
});

test('completed-only facts, restore-only facts, and legacy fallback keep their provenance', () => {
  const completed = presentLeadModel({ selection: null, resolved: null, lastCompletedTurn: fact('gemini-2.5-pro') });
  assert.equal(completed.state, 'last-used');
  assert.equal(completed.modelId, 'gemini-2.5-pro');
  const restore = presentLeadModel({ selection: fact('gpt-5.5', { source: 'db:restore' }), resolved: null, lastCompletedTurn: null });
  assert.equal(restore.state, 'last-observed');
  assert.equal(restore.lastUsedValue, null);
  const resolvedRestore = presentLeadModel({ selection: null, resolved: fact('restored-resolved', { source: 'db:restore' }), lastCompletedTurn: null });
  assert.equal(resolvedRestore.state, 'last-observed');
  assert.equal(resolvedRestore.lastUsedValue, null);
  const resolvedOnly = presentLeadModel({ selection: null, resolved: fact('served-only'), lastCompletedTurn: null });
  assert.equal(resolvedOnly.state, 'selected-awaiting-turn');
  assert.equal(resolvedOnly.lastUsedValue, null);
  const legacy = presentLeadModel({}, null, 'legacy-model');
  assert.equal(legacy.modelId, 'legacy-model');
  assert.equal(legacy.source, 'legacy:model-id');
  assert.equal(legacy.observedAtMs, null);
  assert.equal(legacy.state, 'last-observed');
  assert.equal(legacy.lastUsedValue, null);
});

test('an empty durable ledger suppresses a legacy launch-model fallback but explicit requests still display', () => {
  const emptyLedger = {
    ctmSessionId: 'gemini-session', agentType: 'gemini', providerSessionId: 'provider-session',
    processGeneration: 1, revision: 3, selection: null, resolved: null, lastCompletedTurn: null,
  };
  const unknown = presentLeadModel(emptyLedger, null, 'gemini-launch-guess');
  assert.equal(unknown.modelId, null);
  assert.equal(unknown.observedModelId, null);
  assert.equal(unknown.lastUsedValue, null);
  assert.equal(unknown.state, 'unknown');
  assert.equal(presentLeadModel(null, null, 'legacy-model').modelId, 'legacy-model');
  const pending = presentLeadModel(emptyLedger, { state: 'awaiting_turn', model_id: 'requested-model' }, 'gemini-launch-guess');
  assert.equal(pending.modelId, 'requested-model');
  assert.equal(pending.observedModelId, null);
});

test('provider identity is preserved and failed, queued, relaunching, and effort-only requests do not override', () => {
  const resolved = fact('served-model', { providerId: 'open-code-provider' });
  const state = { selection: null, resolved, lastCompletedTurn: null };
  assert.equal(presentLeadModel(state).providerId, 'open-code-provider');
  for (const request of [
    { state: 'failed', model_id: 'request-model' }, { state: 'queued', model_id: 'request-model' },
    { state: 'relaunching', model_id: 'request-model' }, { state: 'awaiting_turn', effort_only: true, model_id: 'request-model' },
  ]) assert.equal(presentLeadModel(state, request).modelId, 'served-model');
});

test('malformed, synthetic, and oversized Unicode values are rejected safely', () => {
  assert.equal(presentLeadModel({ resolved: fact('<synthetic>') }).state, 'unknown');
  assert.equal(presentLeadModel({ resolved: { value: 'oops' } }).state, 'unknown');
  const long = '🙂'.repeat(100);
  assert.equal(presentLeadModel({ lastCompletedTurn: fact(long) }).state, 'unknown');
  assert.equal(presentLeadModel({ lastCompletedTurn: fact(long) }, null, 'safe-fallback').modelId, 'safe-fallback');
  assert.equal(presentLeadModel({ resolved: fact('valid', { observedAtMs: -1 }) }).state, 'unknown');
  assert.equal(presentLeadModel({ resolved: fact('valid', { source: '' }) }).state, 'unknown');
  assert.equal(presentLeadModel({ resolved: fact('alias-value', { selectionKind: 'alias' }) }).state, 'unknown');
  assert.equal(presentLeadModel({ lastCompletedTurn: fact('policy-value', { selectionKind: 'policy' }) }).state, 'unknown');
});

test('frozen state and request objects are never mutated', () => {
  const state = Object.freeze({ selection: Object.freeze(fact('gpt-5.5')), resolved: null, lastCompletedTurn: null });
  const request = Object.freeze({ state: 'awaiting_turn', model_id: 'gpt-5.5', effort: 'medium' });
  assert.doesNotThrow(() => presentLeadModel(state, request));
});

test('native model chip decoration accepts a null presentation', () => {
  const view = nativeModelChipDecoration(null, {
    selection: { value: 'custom/model', selectionKind: 'concrete' },
    resolved: null,
    lastCompletedTurn: null,
  }, null, false);
  assert.equal(view.modelId, null);
  assert.deepEqual(view.tags, []);
});

function modelFact(value, extra) {
  return Object.assign({ value, providerId: 'provider-x', selectionKind: null, effort: 'medium', source: 'native:observation', observedAtMs: 10, sourceRevision: 1 }, extra || {});
}

test('picker lead presentation consumes native Claude aliases, typed policies, and selected model state', () => {
  const aliasState = { selection: modelFact('sonnet', { selectionKind: 'alias' }), resolved: modelFact('claude-sonnet-4'), lastCompletedTurn: null };
  const presentation = sessionModelPicker.leadPresentation('claude-opus-4', null, aliasState);
  assert.equal(presentation.modelId, 'claude-sonnet-4');
  assert.equal(presentation.selectedValue, 'sonnet');
  const built = sessionModelPicker.buildLeadRows({ agent: 'claude', rows: [
    { value: 'sonnet', label: 'Sonnet alias', kind: 'alias' },
    { value: 'claude-sonnet-4', label: 'Sonnet 4', kind: 'model' },
    { value: 'custom/route-v7', label: 'Custom route', kind: 'model' },
  ] }, 'claude-opus-4', null, aliasState);
  const rows = built.groups.flatMap((g) => g.rows);
  assert.equal(rows.find((r) => r.data.value === 'sonnet').current, true, 'raw alias is highlighted independently');
  assert.equal(rows.find((r) => r.data.value === 'claude-sonnet-4').current, true, 'resolved model is highlighted');

  const policy = sessionModelPicker.leadPresentation('', null, {
    selection: modelFact('Account policy: standard', { selectionKind: 'policy' }),
    resolved: modelFact('claude-opus-4'), lastCompletedTurn: null,
  });
  assert.equal(policy.modelId, 'Account policy: standard');
  assert.equal(policy.state, 'confirmed');
  const textOnlyAuto = sessionModelPicker.leadPresentation('', null, {
    selection: modelFact('Auto'), resolved: null, lastCompletedTurn: null,
  });
  assert.equal(textOnlyAuto.modelId, 'Auto');
  assert.equal(textOnlyAuto.state, 'selected-awaiting-turn');
});

test('picker presents Codex, Gemini, and OpenCode native facts without hardcoded model names', () => {
  const codex = sessionModelPicker.leadPresentation('gpt-5.4', null, {
    selection: modelFact('gpt-5.5', { selectionKind: 'concrete' }), resolved: modelFact('gpt-5.5'), lastCompletedTurn: null,
  });
  assert.equal(codex.modelId, 'gpt-5.5');
  assert.equal(codex.state, 'selected-awaiting-turn');

  const gemini = sessionModelPicker.leadPresentation('', null, {
    selection: null, resolved: null, lastCompletedTurn: modelFact('gemini-3-flash'),
  });
  assert.equal(gemini.modelId, 'gemini-3-flash');
  assert.equal(gemini.state, 'last-used');
  assert.equal(gemini.lastUsedValue, 'gemini-3-flash');

  const openCode = sessionModelPicker.leadPresentation('', null, {
    selection: modelFact('acme/private-model:2026-10', { selectionKind: 'concrete', providerId: 'open-code-provider' }),
    resolved: modelFact('acme/private-model:2026-10', { providerId: 'open-code-provider' }), lastCompletedTurn: null,
  });
  assert.equal(openCode.modelId, 'acme/private-model:2026-10');
  assert.equal(openCode.providerId, 'open-code-provider');

  const restored = sessionModelPicker.leadPresentation('', null, {
    selection: modelFact('gpt-5.5', { selectionKind: 'concrete', source: 'db:restore' }), resolved: null, lastCompletedTurn: null,
  });
  assert.equal(restored.state, 'last-observed');
  assert.equal(restored.lastUsedValue, null);
});

test('native state presentation preserves CTM awaiting request precedence and effort', () => {
  const selected = { selection: modelFact('gpt-5.5', { selectionKind: 'concrete' }), resolved: modelFact('gpt-5.5'), lastCompletedTurn: null };
  const pending = sessionModelPicker.leadPresentation('gpt-5.4', { state: 'awaiting_turn', effort: 'high', model_id: 'gpt-5.6' }, selected);
  assert.equal(pending.modelId, 'gpt-5.6');
  assert.equal(pending.state, 'selected-awaiting-turn');
  assert.equal(pending.effort, 'high');
  assert.equal(pending.observedModelId, 'gpt-5.5');
  const queued = sessionModelPicker.leadPresentation('gpt-5.4', { state: 'queued', model_id: 'gpt-5.6' }, selected);
  assert.equal(queued.modelId, 'gpt-5.5');
});

test('the Gemini picker tab is read-only and exposes no delegate or lead actions', async () => {
  // OpenCode left this builder read-only; its three Lead-tab modes are pinned in
  // tests/memda-session-model-catalog.test.js.
  const built = sessionModelPicker.buildTabs('read-only-gemini', 'gemini');
  assert.equal(built.tabs.length, 1);
  assert.equal(built.tabs[0].readOnly, true);
  assert.deepEqual(built.tabs[0].actions, []);
  assert.match(built.title, /Gemini/);
  const rows = await built.tabs[0].loadRows();
  assert.deepEqual(rows.groups, []);
});

test('session picker reads model_state and camelCase modelState from session snapshots', () => {
  const previous = global.state;
  global.state = { sessions: new Map([
    ['snake', { meta: { model_state: { selection: modelFact('gemini-3-pro', { selectionKind: 'concrete' }) } } }],
    ['camel', { modelState: { selection: modelFact('opencode/custom:beta', { selectionKind: 'concrete' }) } }],
    ['live-meta-wins', {
      model_state: { selection: modelFact('stale-top-level', { selectionKind: 'concrete', observedAtMs: 1 }) },
      meta: { model_state: { selection: modelFact('fresh-live-meta', { selectionKind: 'concrete', observedAtMs: 20 }) } },
    }],
  ]) };
  sessionModelPicker.configureHost(null);
  try {
    assert.equal(sessionModelPicker.leadPresentationForSession('snake', '').modelId, 'gemini-3-pro');
    assert.equal(sessionModelPicker.leadPresentationForSession('camel', '').modelId, 'opencode/custom:beta');
    assert.equal(sessionModelPicker.leadPresentationForSession('live-meta-wins', '').modelId, 'fresh-live-meta');
  } finally {
    sessionModelPicker.configureHost(null);
    if (previous === undefined) delete global.state;
    else global.state = previous;
  }
});

test('read-only native chip details use presenter effort/provider without delegate reads', () => {
  // Gemini is the ONE agent left on the read-only native chip: OpenCode joined the lead+delegate
  // controls, so its chip is pinned in tests/memda-session-model-catalog.test.js instead.
  let calls = 0;
  let agent = 'gemini';
  const session = { meta: { model_id: 'old-model', model_state: {
    selection: modelFact('custom/provider:model', { selectionKind: 'concrete', providerId: 'custom-provider', effort: 'high' }),
    resolved: modelFact('custom/provider:model', { providerId: 'custom-provider', effort: 'high' }),
    lastCompletedTurn: null,
  } } };
  sessionModelPicker.configureHost({
    session: () => session,
    agentOf: () => agent,
    currentModelOf: (value) => value.meta.model_id,
    modelStateOf: (value) => value.meta.model_state,
    labelFor: (value) => value,
    isOnScreen: () => true,
    request: () => { calls += 1; return Promise.resolve({ ok: true, body: {} }); },
    fetchAllModelPages: () => { calls += 1; return Promise.resolve({ items: [] }); },
  });
  try {
    const model = sessionModelPicker.chipModel('open-code-session');
    assert.equal(model.lead.modelId, 'custom/provider:model');
    assert.equal(model.lead.effort, 'high');
    assert.equal(model.lead.providerId, 'custom-provider');
    assert.match(model.lead.title, /verifying on the next completed turn/);
    assert.equal(model.request, null);
    assert.equal(model.delegate.label, '');
    assert.equal(calls, 0);

    session.meta.model_state = {
      selection: modelFact('account-policy', { selectionKind: 'policy' }),
      resolved: modelFact('custom/provider:model'),
      lastCompletedTurn: null,
    };
    const policy = sessionModelPicker.chipModel('open-code-session');
    assert.match(policy.lead.title, /Policy: account-policy/);
    assert.doesNotMatch(policy.lead.title, /Confirmed:/);
    assert.equal(calls, 0);

    session.meta.model_id = 'gemini-launch-guess';
    agent = 'gemini';
    session.meta.model_state = {
      ctmSessionId: 'open-code-session', agentType: 'gemini', providerSessionId: 'provider-session',
      processGeneration: 1, revision: 2, selection: null, resolved: null, lastCompletedTurn: null,
    };
    const unknown = sessionModelPicker.chipModel('open-code-session');
    assert.equal(unknown.lead.modelId, null);
    assert.equal(unknown.lead.state, 'unknown');
    assert.equal(unknown.lead.label, 'Model unavailable');
    assert.match(unknown.lead.title, /Model state unknown/);
    assert.equal(calls, 0);
  } finally {
    sessionModelPicker.configureHost(null);
  }
});

test('a request frame that arrives during the request-state GET wins over its delayed response', async () => {
  const sessionModelPicker = loadOwnedSessionModelPicker();
  const sessionId = 'request-frame-race-session';
  let finishRead;
  const session = { meta: { model_id: 'gpt-current' } };
  sessionModelPicker.resetRequestCache();
  sessionModelPicker.configureHost({
    privateAccess: fakePrivateAccess(),
    session: () => session,
    agentOf: () => 'codex',
    currentModelOf: (value) => value.meta.model_id,
    modelStateOf: () => null,
    labelFor: (value) => value,
    isOnScreen: () => true,
    repopulate: () => {},
    request: (method, path) => path.endsWith('/lead-model/request')
      ? new Promise((resolve) => { finishRead = resolve; })
      : Promise.resolve({ ok: true, body: { effective: { lane: 'inherit', source: 'vendor' }, ladder: [] } }),
    fetchAllModelPages: () => Promise.resolve({ items: [] }),
  });
  try {
    sessionModelPicker.chipModel(sessionId);
    await settle(); // the owner-scoped GET starts after its async lease verification
    const fresh = { id: 'fresh-frame', ctm_session_id: sessionId, agent: 'codex', model_id: 'gpt-next', state: 'awaiting_turn' };
    sessionModelPicker.handleRequestFrame({ request: fresh });
    finishRead({ ok: true, body: { request: { id: 'stale-read', state: 'failed', model_id: 'gpt-old' } } });
    await settle();
    assert.equal(sessionModelPicker.chipModel(sessionId).request.state, 'awaiting_turn');
  } finally {
    sessionModelPicker.resetRequestCache();
    sessionModelPicker.configureHost(null);
  }
});

test('request-cache reset clears reconnect state and invalidates an older in-flight read', async () => {
  const sessionModelPicker = loadOwnedSessionModelPicker();
  const sessionId = 'request-cache-reset-session';
  const reads = [];
  const session = { meta: { model_id: 'gpt-current' } };
  sessionModelPicker.resetRequestCache();
  sessionModelPicker.configureHost({
    privateAccess: fakePrivateAccess(),
    session: () => session,
    agentOf: () => 'codex',
    currentModelOf: (value) => value.meta.model_id,
    modelStateOf: () => null,
    labelFor: (value) => value,
    isOnScreen: () => true,
    repopulate: () => {},
    request: (method, path) => path.endsWith('/lead-model/request')
      ? new Promise((resolve) => { reads.push(resolve); })
      : Promise.resolve({ ok: true, body: { effective: { lane: 'inherit', source: 'vendor' }, ladder: [] } }),
    fetchAllModelPages: () => Promise.resolve({ items: [] }),
  });
  try {
    sessionModelPicker.chipModel(sessionId); // read 1 starts
    await settle(); // the owner-scoped GET starts after its async lease verification
    sessionModelPicker.handleRequestFrame({ request: {
      id: 'old-connection', ctm_session_id: sessionId, agent: 'codex', model_id: 'gpt-old', state: 'awaiting_turn',
    } });
    assert.equal(sessionModelPicker.hasActiveRequest(sessionId), true);

    sessionModelPicker.resetRequestCache(); // new server connection: durable model_state is left intact
    assert.equal(sessionModelPicker.hasActiveRequest(sessionId), false);
    sessionModelPicker.chipModel(sessionId); // read 2 starts against the new connection
    await settle();
    assert.equal(reads.length, 2);
    reads[1]({ ok: true, body: { request: null } });
    await settle();
    assert.equal(sessionModelPicker.hasActiveRequest(sessionId), false);

    reads[0]({ ok: true, body: { request: {
      id: 'stale-connection-read', ctm_session_id: sessionId, agent: 'codex', model_id: 'gpt-old', state: 'awaiting_turn',
    } } });
    await settle();
    assert.equal(sessionModelPicker.hasActiveRequest(sessionId), false);
    assert.equal(sessionModelPicker.chipModel(sessionId).lead.modelId, 'gpt-current');
  } finally {
    sessionModelPicker.resetRequestCache();
    sessionModelPicker.configureHost(null);
  }
});

test('a newer completed turn supersedes an older mismatched concrete selection without erasing it', () => {
  const state = {
    selection: modelFact('claude-opus-5', { selectionKind: 'concrete', observedAtMs: 10 }),
    resolved: modelFact('claude-opus-5', { observedAtMs: 12 }),
    lastCompletedTurn: modelFact('gpt-5.5', { observedAtMs: 13, effort: null, providerId: null }),
  };
  const presentation = presentLeadModel(state);
  assert.equal(presentation.modelId, 'gpt-5.5');
  assert.equal(presentation.selectedValue, 'claude-opus-5');
  assert.equal(presentation.lastUsedValue, 'gpt-5.5');
  assert.equal(presentation.state, 'last-used');
  assert.equal(presentation.effort, null);
  assert.equal(presentation.providerId, null);
  const rows = sessionModelPicker.buildLeadRows({ agent: 'codex', rows: [
    { value: 'claude-opus-5', label: 'Old selection', kind: 'model' },
    { value: 'gpt-5.5', label: 'New turn', kind: 'model' },
  ] }, '', null, state).groups.flatMap((group) => group.rows);
  assert.equal(rows.find((row) => row.data.value === 'gpt-5.5').current, true);
  assert.equal(rows.find((row) => row.data.value === 'claude-opus-5').current, false);
  assert.ok(rows.find((row) => row.data.value === 'claude-opus-5').badges.some((badge) => badge.text === 'Previous'));
});

test('a newer concrete or alias selection is not masked by an older resolution', () => {
  const concrete = presentLeadModel({
    selection: modelFact('custom/new-model', { selectionKind: 'concrete', observedAtMs: 20 }),
    resolved: modelFact('custom/old-model', { observedAtMs: 10 }),
    lastCompletedTurn: null,
  });
  assert.equal(concrete.modelId, 'custom/new-model');
  assert.equal(concrete.state, 'selected-awaiting-turn');

  const sameConcrete = presentLeadModel({
    selection: modelFact('custom/same-model', { selectionKind: 'concrete', effort: null, providerId: null, observedAtMs: 20 }),
    resolved: modelFact('custom/same-model', { effort: 'high', providerId: 'same-provider', observedAtMs: 10 }),
    lastCompletedTurn: null,
  });
  assert.equal(sameConcrete.effort, 'high');
  assert.equal(sameConcrete.providerId, 'same-provider');

  const alias = presentLeadModel({
    selection: modelFact('sonnet', { selectionKind: 'alias', observedAtMs: 20 }),
    resolved: modelFact('claude-opus-5', { observedAtMs: 10 }),
    lastCompletedTurn: null,
  });
  assert.equal(alias.modelId, 'sonnet');
  assert.equal(alias.state, 'selected-awaiting-turn');
});

test('an older mismatched turn does not replace a newer selection', () => {
  const presentation = presentLeadModel({
    selection: modelFact('claude-sonnet-5', { selectionKind: 'concrete', observedAtMs: 20 }),
    resolved: modelFact('claude-sonnet-5', { observedAtMs: 22 }),
    lastCompletedTurn: modelFact('gpt-5.5', { observedAtMs: 21 }),
  });
  assert.equal(presentation.modelId, 'claude-sonnet-5');
  assert.equal(presentation.lastUsedValue, 'gpt-5.5');
  assert.equal(presentation.state, 'selected-awaiting-turn');
});

test('a newer differing completed turn remains last-used while typed policy stays the headline', () => {
  const presentation = presentLeadModel({
    selection: modelFact('Account routing policy', { selectionKind: 'policy', observedAtMs: 10 }),
    resolved: modelFact('claude-opus-5', { observedAtMs: 12 }),
    lastCompletedTurn: modelFact('gemini-3-pro', { observedAtMs: 13 }),
  });
  assert.equal(presentation.modelId, 'Account routing policy');
  assert.equal(presentation.lastUsedValue, 'gemini-3-pro');
  assert.equal(presentation.state, 'confirmed');
});

// ===================================================================
// The agreed client
// envelope. `model_owner`, `model_observation_health` and `model_switch_event` are OPTIONAL public
// fields. A key that is PRESENT is authoritative — an explicit `model_owner: null` says "the
// producer cannot establish a current owner" and must not fall through to a stored model id — while
// an ABSENT key keeps the legacy payload behavior. Top-level own authority properties win over the
// desktop `meta.*` representation, per field, including explicit null.
//
// The presentation result keeps its existing vocabulary (modelId / observedModelId / lastUsedValue /
// state) and adds the display fields a caller needs to explain itself:
//   authorityKnown  — a typed owner was present AND equals the ledger's own owner tuple
//   healthStatus / healthReason — the bounded observation health ('current'|'restored'|'partial'|'unavailable')
//   historical      — the rejected ledger evidence, detail only ({ modelId, providerId, source, observedAtMs })
//   switchEvent     — the current-owner switch receipt, or null
// Display strings: 'Model unavailable' for an authoritative unknown, 'Historical: <model>' for
// rejected ledger evidence, 'Health: <status>' for a health annotation, and
// 'Last recorded switch: <from> → <to>' for a current-owner receipt.
// ===================================================================
const CHIP_OWNER = Object.freeze({ ctmSessionId: 'chip-session', agentType: 'codex', providerSessionId: 'thread-current', processGeneration: 41 });
const CHIP_FOREIGN = Object.freeze({ ctmSessionId: 'chip-session', agentType: 'codex', providerSessionId: 'thread-old', processGeneration: 41 });
function chipOwner(over) { return Object.assign({}, CHIP_OWNER, over || {}); }
function chipHealth(status, reason, owner, lastSuccessRevision) {
  return { status, reason, owner: owner === undefined ? null : owner, lastSuccessRevision: lastSuccessRevision === undefined ? null : lastSuccessRevision };
}
function chipAuthority(owner, health, event) {
  return { model_owner: owner, model_observation_health: health === undefined ? null : health, model_switch_event: event === undefined ? null : event };
}
// The durable ledger carries its OWN owner tuple at the top level of model_state (the same four
// fields the producer's snapshot() builds) — never a nested `.owner` object.
function chipLedger(owner, facts) {
  return Object.assign({
    ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
    providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration, revision: 7,
  }, facts || {});
}

test('a typed current owner makes a foreign-thread ledger historical, never the current headline', () => {
  const owner = chipOwner();
  const authority = chipAuthority(owner, chipHealth('current', null, owner, 7));
  const state = chipLedger(CHIP_FOREIGN, {
    selection: modelFact('deepseek-v3', { selectionKind: 'concrete' }),
    resolved: modelFact('deepseek-v3'),
    lastCompletedTurn: modelFact('deepseek-v3', { observedAtMs: 11 }),
  });
  const result = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3', null, state, authority);
  assert.equal(result.modelId, null, 'the old provider thread cannot headline');
  assert.equal(result.observedModelId, null);
  assert.equal(result.lastUsedValue, null);
  assert.equal(result.state, 'unknown');
  assert.equal(result.authorityKnown, false);
  assert.equal(result.historical.modelId, 'deepseek-v3', 'the rejected ledger stays available as historical detail');
  const view = nativeModelChipDecoration(result, state, 'deepseek-v3', false, authority);
  assert.ok(view, 'a typed unknown still produces a native view');
  assert.equal(view.modelId, null);
  assert.equal(view.unknown, true);
  assert.equal(view.tokenModelId, null, 'no rejected historical model reaches token pricing');
  assert.match(view.title, /Historical: deepseek-v3/);
  const chip = codingSessionModelPresentation.sessionModelChipView(result, state, 'deepseek-v3', false,
    { labelFor: (value) => value }, { id: 'chip-session', model_owner: owner, model_observation_health: authority.model_observation_health });
  assert.equal(chip.text, 'Model unavailable');
  assert.equal(chip.stale, true);
});

test('the same provider thread at a different process generation is a foreign owner too', () => {
  const owner = chipOwner({ processGeneration: 42 });
  const authority = chipAuthority(owner, chipHealth('current', null, owner, 7));
  const state = chipLedger(chipOwner({ processGeneration: 41 }), {
    selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }),
    resolved: null,
    lastCompletedTurn: null,
  });
  const result = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, authority);
  assert.equal(result.modelId, null, 'a generation mismatch is not the current owner');
  assert.equal(result.state, 'unknown');
  assert.equal(result.historical.modelId, 'gpt-6.1-sol');
});

test('an explicit model_owner:null is authoritative and suppresses the raw legacy model', () => {
  const authority = chipAuthority(null, chipHealth('unavailable', 'owner_unavailable', null, null));
  const result = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3', null, null, authority);
  assert.equal(result.modelId, null);
  assert.equal(result.observedModelId, null);
  assert.equal(result.state, 'unknown');
  assert.equal(result.authorityKnown, false);
  assert.equal(result.healthStatus, 'unavailable');
  assert.equal(result.healthReason, 'owner_unavailable');
  const view = nativeModelChipDecoration(result, null, 'deepseek-v3', false, authority);
  assert.ok(view, 'a typed unknown view is explicit even when model_state is absent');
  assert.equal(view.unknown, true);
  assert.equal(view.modelId, null);
  assert.equal(view.tokenModelId, null);
  const chip = codingSessionModelPresentation.sessionModelChipView(result, null, 'deepseek-v3', false,
    { labelFor: (value) => value }, { id: 'chip-session', model_owner: null, model_observation_health: authority.model_observation_health });
  assert.equal(chip.text, 'Model unavailable');
});

test('an omitted authority key keeps the legacy payload path, resolved per field', () => {
  const legacy = codingSessionModelPresentation.presentLeadModelCompat('gpt-5.5', null, null);
  assert.equal(legacy.modelId, 'gpt-5.5', 'no authority key at all keeps today’s compatibility behavior');
  assert.equal(legacy.state, 'observed');

  const owner = chipOwner();
  const state = chipLedger(owner, {
    selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null,
  });
  // The desktop representation: every authority property lives under meta.
  const metaCarrier = { id: 'chip-session', meta: {
    model_owner: owner, model_observation_health: chipHealth('partial', 'scan_partial', owner, 3), model_state: state,
  } };
  const fromMeta = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, metaCarrier);
  assert.equal(fromMeta.authorityKnown, true);
  assert.equal(fromMeta.healthStatus, 'partial');
  assert.equal(fromMeta.modelId, 'gpt-6.1-sol', 'a matching owner keeps a clearly labelled last-known selection');
  // The top level owns ONLY the health: the owner still falls back to meta, and the top-level health wins.
  const perField = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state,
    { model_observation_health: chipHealth('unavailable', 'provider_read_failed', owner, 3), meta: metaCarrier.meta });
  assert.equal(perField.healthStatus, 'unavailable');
  assert.equal(perField.healthReason, 'provider_read_failed');
  assert.equal(perField.modelId, 'gpt-6.1-sol', 'the owner still comes from the meta fallback');
});

test('a matching owner keeps current behavior and never confirms a stale health annotation', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, {
    selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }),
    resolved: modelFact('gpt-6.1-sol'),
    lastCompletedTurn: null,
  });
  const current = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, chipAuthority(owner, chipHealth('current', null, owner, 9)));
  assert.equal(current.modelId, 'gpt-6.1-sol');
  assert.equal(current.state, 'selected-awaiting-turn');
  assert.equal(current.authorityKnown, true);
  assert.equal(current.healthStatus, 'current');
  assert.equal(current.healthReason, null);

  const policy = codingSessionModelPresentation.presentLeadModelCompat('', null,
    chipLedger(owner, { selection: modelFact('opusplan', { selectionKind: 'policy' }), resolved: null, lastCompletedTurn: null }),
    chipAuthority(owner, chipHealth('current', null, owner, 9)));
  assert.equal(policy.modelId, 'opusplan', 'a typed policy keeps its current headline');
  assert.equal(policy.state, 'confirmed');

  for (const [status, reason] of [['partial', 'scan_partial'], ['restored', 'restored'], ['unavailable', 'model_store_unavailable']]) {
    const authority = chipAuthority(owner, chipHealth(status, reason, owner, 9));
    const held = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, authority);
    assert.equal(held.modelId, 'gpt-6.1-sol', status + ': a matching owner keeps a clearly labelled last-known selection');
    assert.equal(held.state, 'last-observed', status + ': never labelled current/confirmed');
    assert.equal(held.healthStatus, status);
    assert.equal(held.healthReason, reason);
    assert.match(nativeModelChipDecoration(held, state, 'gpt-6.1-sol', false, authority).title, new RegExp('Health: ' + status),
      status + ': the detail names the health');
  }
});

test('a health-only recovery with an unchanged ledger revision repaints as current', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, {
    selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }),
    resolved: modelFact('gpt-6.1-sol'),
    lastCompletedTurn: null,
  });
  const revision = state.revision;
  const partial = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, chipAuthority(owner, chipHealth('partial', 'scan_partial', owner, 9)));
  const recovered = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, chipAuthority(owner, chipHealth('current', null, owner, 10)));
  assert.equal(recovered.modelId, partial.modelId, 'the model id is unchanged');
  assert.equal(state.revision, revision, 'the ledger revision is unchanged — only the health moved');
  assert.equal(partial.state, 'last-observed');
  assert.notEqual(recovered.state, 'last-observed');
  assert.equal(recovered.healthStatus, 'current');
});

test('a phone top-level own authority field overrides the meta fallback, including explicit null', () => {
  const owner = chipOwner();
  const metaState = chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  // The meta representation claims a healthy current owner …
  const meta = { model_owner: owner, model_state: metaState, model_observation_health: chipHealth('current', null, owner, 3) };
  // … while the top level declares that no owner can be established. The only health an unknown
  // owner may carry is unavailable/owner_unavailable with no success revision and no receipt.
  const unknownHealth = chipHealth('unavailable', 'owner_unavailable', null, null);
  const card = { id: 'chip-session', model_owner: null, model_observation_health: unknownHealth, model_switch_event: null, meta };
  const result = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, metaState, card);
  assert.equal(result.modelId, null, 'the explicit top-level null wins over the meta owner');
  assert.equal(result.state, 'unknown');
  assert.equal(result.authorityKnown, false);
  assert.equal(result.healthStatus, 'unavailable');
  assert.equal(result.healthReason, 'owner_unavailable');
  const chip = codingSessionModelPresentation.sessionModelChipView(null, metaState, 'gpt-6.1-sol', false, { labelFor: (value) => value }, card);
  assert.equal(chip.text, 'Model unavailable');
  // With the top-level owner key absent the meta representation is used instead.
  const viaMeta = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, metaState, { id: 'chip-session', meta });
  assert.equal(viaMeta.modelId, 'gpt-6.1-sol');
  assert.equal(viaMeta.authorityKnown, true);
});

test('a typed owner that contradicts the surface it arrived on cannot claim a current model', () => {
  // The same four fields on the owner AND the ledger — but the card/session id belongs to another
  // session, so the owner was never this surface's. An owner is never invented or borrowed.
  const otherSession = { ctmSessionId: 'chip-session-other', agentType: 'codex', providerSessionId: 'thread-current', processGeneration: 41 };
  const ledger = chipLedger(otherSession, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const envelope = chipAuthority(otherSession, chipHealth('current', null, otherSession, 5));
  // A bare envelope carries no surface id: all four fields are still compared against the ledger.
  const bare = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, ledger, envelope);
  assert.equal(bare.modelId, 'gpt-6.1-sol');
  assert.equal(bare.authorityKnown, true);
  const crossSession = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, ledger, Object.assign({ id: 'chip-session' }, envelope));
  assert.equal(crossSession.modelId, null, 'a cross-session owner cannot headline this surface');
  assert.equal(crossSession.authorityKnown, false);
  assert.equal(crossSession.state, 'unknown');
  assert.equal(crossSession.historical.modelId, 'gpt-6.1-sol', 'the ledger stays historical detail only');
});

test('only a phase-qualified pending target owner may headline a request', () => {
  const owner = chipOwner();
  const authority = chipAuthority(owner, chipHealth('current', null, owner, 4));
  const state = chipLedger(CHIP_FOREIGN, { selection: modelFact('deepseek-v3', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const unbound = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3',
    { state: 'awaiting_turn', model_id: 'gpt-5.6-terra', expected_owner: CHIP_FOREIGN }, state, authority);
  assert.equal(unbound.modelId, null, 'a legacy unbound request cannot replace a foreign current owner');
  const wrongTarget = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3',
    { state: 'awaiting_turn', model_id: 'gpt-5.6-terra', source_owner: owner, target_owner: CHIP_FOREIGN }, state, authority);
  assert.equal(wrongTarget.modelId, null, 'a mismatched target owner is not current evidence');
  const qualified = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3',
    { state: 'awaiting_turn', model_id: 'gpt-5.6-terra', source_owner: CHIP_FOREIGN, target_owner: owner, expected_owner: CHIP_FOREIGN }, state, authority);
  assert.equal(qualified.modelId, 'gpt-5.6-terra', 'a valid qualified target is presented');
  assert.equal(qualified.state, 'selected-awaiting-turn', 'never confirmed before evidence');
  const queued = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3',
    { state: 'queued', model_id: 'gpt-5.6-terra', source_owner: owner }, state, authority);
  assert.equal(queued.modelId, null, 'a source-side phase never headlines the target');
  const unmapped = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3',
    { state: 'teleporting', model_id: 'gpt-5.6-terra', target_owner: owner }, state, authority);
  assert.equal(unmapped.modelId, null, 'an unmapped phase fails closed');
});

test('only a current-owner switch receipt is displayed, and it never clears partial health', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const event = {
    id: 42, owner, hook: 'PostModelSwitch', providerSource: 'codex:thread-settings',
    fromModel: 'gpt-5.6-terra', toModel: 'gpt-6.1-sol', requestedModel: null,
    receivedAtMs: 1700000000000, observationRevision: 7, evidenceId: 'ev-1',
  };
  const authority = chipAuthority(owner, chipHealth('partial', 'scan_partial', owner, 7), event);
  const withEvent = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, authority);
  assert.ok(withEvent.switchEvent, 'a current-owner receipt is surfaced');
  assert.equal(withEvent.switchEvent.toModel, 'gpt-6.1-sol');
  assert.equal(withEvent.switchEvent.requestedModel, null, 'the receipt is evidence, never an approval');
  assert.equal(withEvent.healthStatus, 'partial', 'an event-only change does not clear a partial health annotation');
  assert.equal(withEvent.modelId, 'gpt-6.1-sol');
  assert.match(nativeModelChipDecoration(withEvent, state, 'gpt-6.1-sol', false, authority).title,
    /Last recorded switch: gpt-5\.6-terra → gpt-6\.1-sol/);

  const foreignAuthority = chipAuthority(owner, chipHealth('current', null, owner, 7), Object.assign({}, event, { owner: CHIP_FOREIGN }));
  const rejected = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, foreignAuthority);
  assert.equal(rejected.switchEvent, null, 'a foreign-owner receipt is not current evidence');
  assert.doesNotMatch(nativeModelChipDecoration(rejected, state, 'gpt-6.1-sol', false, foreignAuthority).title, /Last recorded switch/);
});

test('a rejected historical model never reaches token pricing or the provider tooltip', () => {
  const owner = chipOwner();
  const health = chipHealth('current', null, owner, 7);
  const state = chipLedger(CHIP_FOREIGN, { selection: modelFact('deepseek-v3', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const presentation = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3', null, state, chipAuthority(owner, health));
  const calls = [];
  const chip = codingSessionModelPresentation.sessionModelChipView(presentation, state, 'deepseek-v3', false, {
    tokens: { total: 100, ctx: 10, exact: true },
    labelFor: (value) => value,
    tokenTitle: (tokens, modelId, providerId) => { calls.push([modelId, providerId]); return ' · tokens'; },
    modelProviderId: 'deepseek',
    modelProvider: 'deepseek',
  }, { id: 'chip-session', model_owner: owner, model_observation_health: health });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], null, 'the token title is never handed the rejected model');
  assert.equal(calls[0][1], null, 'the token title is never handed the rejected provider');
  assert.equal(chip.providerId, null, 'no rejected provider is attributed to the chip');
  assert.equal(chip.showTokens, true, 'the token counts stay visible');
});

test('an invalid or unknown health reason becomes bounded unavailable, never raw error text', () => {
  const raw = { status: 'unavailable', reason: 'TypeError: boom at /Users/' + 'secret' + '/core.db', owner: null, lastSuccessRevision: null };
  const result = codingSessionModelPresentation.presentLeadModelCompat('gpt-5.5', null, null, chipAuthority(null, raw));
  assert.equal(result.healthStatus, 'unavailable');
  assert.equal(result.healthReason, 'invalid_observation');
  assert.doesNotMatch(JSON.stringify(result), /TypeError|core\.db|\/Users\//);
  const badStatus = codingSessionModelPresentation.presentLeadModelCompat('gpt-5.5', null, null,
    chipAuthority(null, { status: 'wat', reason: 'no_model_evidence', owner: null, lastSuccessRevision: null }));
  assert.equal(badStatus.healthStatus, 'unavailable');
});

test('the picker reads the typed owner from the session and never badges a foreign ledger row Current', () => {
  const owner = chipOwner({ ctmSessionId: 'chip-session-picker', agentType: 'claude' });
  const health = chipHealth('current', null, owner, 5);
  const session = {
    id: 'chip-session-picker', agentType: 'claude', model_id: 'deepseek-v3',
    model_owner: owner, model_observation_health: health, model_switch_event: null,
    meta: { model_state: chipLedger(Object.assign({}, owner, { providerSessionId: 'thread-old' }), {
      selection: modelFact('deepseek-v3', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null,
    }) },
  };
  const previous = global.state;
  global.state = { sessions: new Map([['chip-session-picker', session]]) };
  sessionModelPicker.configureHost({
    session: () => session,
    agentOf: () => 'claude',
    currentModelOf: () => 'deepseek-v3',
    modelStateOf: () => session.meta.model_state,
    labelFor: (value) => value,
    isOnScreen: () => false,
  });
  try {
    const presentation = sessionModelPicker.leadPresentationForSession('chip-session-picker', 'deepseek-v3');
    assert.equal(presentation.modelId, null, 'the session-level presenter rejects the foreign ledger');
    const built = sessionModelPicker.buildLeadRows(
      { agent: 'claude', rows: [{ value: 'deepseek-v3', label: 'DeepSeek V3', kind: 'model' }] },
      'deepseek-v3', null, session.meta.model_state,
      { labelFor: (value) => value, authority: { model_owner: owner, model_observation_health: health, model_switch_event: null } });
    const rows = built.groups.flatMap((group) => group.rows);
    assert.equal(rows.filter((row) => row.current).length, 0, 'no rejected row is marked current');
    assert.equal(rows.every((row) => !row.badges.some((badge) => badge.text === 'Current')), true, 'no Current badge survives');
  } finally {
    sessionModelPicker.configureHost(null);
    if (previous === undefined) delete global.state;
    else global.state = previous;
  }
});

test('the 4-argument compat entry forwards the authority even with no durable ledger', () => {
  const owner = chipOwner();
  // No model_state at all: an explicit null owner is an authoritative unknown, never the raw id.
  const unknown = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3', null, null,
    chipAuthority(null, chipHealth('unavailable', 'owner_unavailable', null, null)));
  assert.equal(unknown.modelId, null, 'the raw observed id is never the fallback under an explicit null owner');
  assert.equal(unknown.observedModelId, null);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.typed, true);
  assert.equal(unknown.authorityKnown, false);
  // The same entry with a matching ledger keeps the current-model behavior.
  const state = chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const matched = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, chipAuthority(owner, chipHealth('current', null, owner, 7)));
  assert.equal(matched.modelId, 'gpt-6.1-sol');
  assert.equal(matched.authorityKnown, true);
  // Completely omitted authority keys still take the legacy path.
  const legacy = codingSessionModelPresentation.presentLeadModelCompat('gpt-5.5', null, null);
  assert.equal(legacy.modelId, 'gpt-5.5');
  assert.equal(legacy.state, 'observed');
  assert.equal(legacy.typed, undefined);
});

test('a switch receipt keeps its bounded requestedModel and rejects a malformed one', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const event = {
    id: 42, owner, hook: 'PostModelSwitch', providerSource: 'codex:thread-settings',
    fromModel: 'gpt-5.6-terra', toModel: 'gpt-6.1-sol', requestedModel: 'opus',
    receivedAtMs: 1700000000000, observationRevision: 7, evidenceId: 'ev-1', private: 'nope',
  };
  const authority = chipAuthority(owner, chipHealth('current', null, owner, 7), event);
  const shown = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, authority);
  assert.equal(shown.switchEvent.requestedModel, 'opus', 'a real requested alias is evidence and is preserved');
  assert.equal(shown.switchEvent.fromModel, 'gpt-5.6-terra');
  assert.equal(shown.switchEvent.toModel, 'gpt-6.1-sol');
  assert.equal(shown.switchEvent.hook, 'PostModelSwitch');
  assert.equal(shown.switchEvent.receivedAtMs, 1700000000000);
  assert.equal(Object.hasOwn(shown.switchEvent, 'private'), false, 'only the whitelisted fields are copied');
  assert.match(nativeModelChipDecoration(shown, state, 'gpt-6.1-sol', false, authority).title, /Last recorded switch/);
  const malformedCases = {
    'toModel null': { toModel: null },
    'evidenceId null': { evidenceId: null },
    'id zero': { id: 0 },
    'receivedAtMs not a number': { receivedAtMs: 'now' },
    'wrong hook': { hook: 'PreModelSwitch' },
    'unknown owner': { owner: CHIP_FOREIGN },
  };
  for (const [name, patch] of Object.entries(malformedCases)) {
    const rejected = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state,
      chipAuthority(owner, chipHealth('current', null, owner, 7), Object.assign({}, event, patch)));
    assert.equal(rejected.switchEvent, null, name + ': a malformed receipt never looks valid');
    assert.doesNotMatch(nativeModelChipDecoration(rejected, state, 'gpt-6.1-sol', false, authority).title, /Last recorded switch/);
  }
});

test('an unknown health reason is invalid, never a silent current claim', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const bad = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state,
    chipAuthority(owner, { status: 'current', reason: 'ENV=/Users/example-dev token=abc', owner, lastSuccessRevision: 7 }));
  assert.equal(bad.healthStatus, 'unavailable');
  assert.equal(bad.healthReason, 'invalid_observation');
  assert.equal(bad.state, 'last-observed', 'an invalid schema is never fresh verification');
  assert.doesNotMatch(JSON.stringify(bad), /ENV=|\/Users\/|token=/, 'no raw diagnostic text survives');
  // An owner mismatch must not wash the schema diagnostic away.
  const mismatched = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state,
    chipAuthority(owner, { status: 'nonsense', reason: null, owner: CHIP_FOREIGN, lastSuccessRevision: 7 }));
  assert.equal(mismatched.healthReason, 'invalid_observation');
  assert.equal(mismatched.healthStatus, 'unavailable');
});

test('a typed owner without a current health annotation can only hold its ledger as last-known', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  for (const health of [undefined, null]) {
    const held = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, chipAuthority(owner, health));
    assert.equal(held.modelId, 'gpt-6.1-sol', 'the matching ledger is still shown');
    assert.equal(held.state, 'last-observed', 'but never as fresh verification');
    assert.equal(held.healthStatus, 'unavailable');
    assert.equal(held.healthReason, 'invalid_observation');
    assert.equal(held.authorityKnown, true);
  }
  // A completely omitted authority key keeps the legacy path untouched.
  assert.equal(codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state).state, 'selected-awaiting-turn');
});

test('a non-current health makes the matching model last-known whatever the legacy state was', () => {
  const owner = chipOwner();
  const partial = chipHealth('partial', 'scan_partial', owner, 9);
  const turnState = chipLedger(owner, {
    selection: modelFact('claude-opus-5', { selectionKind: 'concrete', observedAtMs: 10 }),
    resolved: modelFact('claude-opus-5', { observedAtMs: 12 }),
    lastCompletedTurn: modelFact('gpt-5.5', { observedAtMs: 13 }),
  });
  const held = codingSessionModelPresentation.presentLeadModelCompat('gpt-5.5', null, turnState, chipAuthority(owner, partial));
  assert.equal(held.modelId, 'gpt-5.5');
  assert.equal(held.state, 'last-observed');
  assert.equal(held.selectedValue, 'claude-opus-5', 'the selection and last-used fields keep their meaning');
  assert.equal(held.lastUsedValue, 'gpt-5.5');
  assert.match(codingSessionModelPresentation.leadDetailText(held, turnState, (value) => value), /prior selection: claude-opus-5/);

  const policyState = chipLedger(owner, {
    selection: modelFact('opusplan', { selectionKind: 'policy' }),
    resolved: modelFact('claude-opus-5'),
    lastCompletedTurn: null,
  });
  const policy = codingSessionModelPresentation.presentLeadModelCompat('', null, policyState, chipAuthority(owner, partial));
  assert.equal(policy.modelId, 'opusplan');
  assert.equal(policy.state, 'last-observed', 'a policy headline never reads as confirmed while stale');
  const policyTitle = nativeModelChipDecoration(policy, policyState, '', false, chipAuthority(owner, partial)).title;
  assert.match(policyTitle, /Health: partial/);
  assert.doesNotMatch(policyTitle, /Confirmed/);
});

test('a generic card label comes from the shared projection, never the raw card.model', () => {
  const owner = chipOwner();
  const health = chipHealth('current', null, owner, 3);
  const label = (value) => 'L:' + value;
  const current = {
    id: 'chip-session', model: 'deepseek-v3', model_owner: owner, model_observation_health: health, model_switch_event: null,
    model_state: chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null }),
  };
  assert.equal(codingSessionModelPresentation.cardModelLabel(current, 'DeepSeek V3', label), 'L:gpt-6.1-sol',
    'the known owner\u2019s own ledger wins over a wrong raw model');
  assert.equal(codingSessionModelPresentation.cardModelLabel(Object.assign({}, current, { model: '' }), '', label), 'L:gpt-6.1-sol',
    'an absent raw model still renders the known ledger model');
  const foreign = Object.assign({}, current, {
    model_state: chipLedger(CHIP_FOREIGN, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null }),
  });
  assert.equal(codingSessionModelPresentation.cardModelLabel(foreign, 'DeepSeek V3', label), '', 'a foreign ledger renders nothing');
  assert.equal(codingSessionModelPresentation.cardModelLabel(Object.assign({}, current, { model_state: null }), 'DeepSeek V3', label), '',
    'a missing ledger renders nothing');
  assert.equal(codingSessionModelPresentation.cardModelLabel({ id: 'chip-session', model_owner: null, model_observation_health: null, model_switch_event: null }, 'DeepSeek V3', label), '',
    'an authoritative null owner renders nothing');
  const stale = Object.assign({}, current, { model_observation_health: chipHealth('partial', 'scan_partial', owner, 3) });
  assert.equal(codingSessionModelPresentation.cardModelLabel(stale, 'DeepSeek V3', label), 'L:gpt-6.1-sol · last observed');
  assert.equal(codingSessionModelPresentation.cardModelLabel({ id: 'chip-session', model: 'gpt-5.5' }, 'GPT-5.5', label), 'GPT-5.5',
    'a legacy card keeps its raw label');
});

test('an out-of-range historical as-of is reported as unknown instead of throwing', () => {
  const owner = chipOwner();
  const state = chipLedger(CHIP_FOREIGN, {
    selection: modelFact('deepseek-v3', { selectionKind: 'concrete', observedAtMs: 1e21 }), resolved: null, lastCompletedTurn: null,
  });
  const presentation = codingSessionModelPresentation.presentLeadModelCompat('deepseek-v3', null, state,
    chipAuthority(owner, chipHealth('current', null, owner, 5)));
  assert.equal(presentation.historical.modelId, 'deepseek-v3');
  let notes = null;
  assert.doesNotThrow(() => { notes = codingSessionModelPresentation.authorityDetailNotes(presentation); });
  assert.equal(notes.includes('Historical as-of: unknown'), true, 'no clock guess, no throw');
  assert.equal(notes.includes('Historical: deepseek-v3'), true, 'the bounded historical model survives');
});

test('malformed SUPPLIED switch-receipt optionals reject the receipt; contract nulls stay valid', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }), resolved: null, lastCompletedTurn: null });
  const event = {
    id: 42, owner, hook: 'PostModelSwitch', providerSource: 'codex:thread-settings',
    fromModel: 'gpt-5.6-terra', toModel: 'gpt-6.1-sol', requestedModel: null,
    receivedAtMs: 1700000000000, observationRevision: null, evidenceId: 'ev-1',
  };
  const show = (patch) => codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state,
    chipAuthority(owner, chipHealth('current', null, owner, 7), Object.assign({}, event, patch))).switchEvent;
  assert.ok(show({}), 'a receipt with contract-null optional fields is valid');
  assert.equal(show({}).requestedModel, null);
  assert.equal(show({}).observationRevision, null);
  assert.equal(show({ requestedModel: 'opus' }).requestedModel, 'opus', 'a supplied alias is kept as evidence');
  assert.equal(show({ observationRevision: 4 }).observationRevision, 4);
  const malformedSupplied = {
    'requestedModel number': { requestedModel: 42 },
    'requestedModel synthetic': { requestedModel: '<synthetic>' },
    'requestedModel oversized': { requestedModel: 'x'.repeat(300) },
    'fromModel object': { fromModel: { model: 'x' } },
    'providerSource oversized': { providerSource: 'y'.repeat(300) },
    'observationRevision negative': { observationRevision: -1 },
    'observationRevision string': { observationRevision: 'seven' },
  };
  for (const [name, patch] of Object.entries(malformedSupplied)) {
    assert.equal(show(patch), null, name + ': a supplied malformed value rejects the receipt instead of laundering it');
  }
});

test('a typed authority is attributed only by its own fact, never by the raw context provider', () => {
  const owner = chipOwner();
  const state = chipLedger(owner, {
    selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete', providerId: null }), resolved: null, lastCompletedTurn: null,
  });
  const authority = chipAuthority(owner, chipHealth('current', null, owner, 4));
  const presentation = codingSessionModelPresentation.presentLeadModelCompat('gpt-6.1-sol', null, state, authority);
  const calls = [];
  const tokenTitle = (tokens, modelId, providerId) => { calls.push([modelId, providerId]); return ''; };
  const chip = codingSessionModelPresentation.sessionModelChipView(presentation, state, 'gpt-6.1-sol', false, {
    tokens: { total: 10, ctx: 2, exact: true }, labelFor: (value) => value, tokenTitle,
    modelProviderId: 'deepseek', modelProvider: 'deepseek',
  }, { id: 'chip-session', model_owner: owner, model_observation_health: authority.model_observation_health });
  assert.equal(chip.providerId, null, 'the raw provider is never borrowed for a typed owner');
  assert.equal(calls[0][0], 'gpt-6.1-sol', 'the model itself is still attributed');
  assert.equal(calls[0][1], null, 'and the rejected provider never reaches token pricing/tooltips');
  // The legacy path keeps the raw provider fallback untouched.
  const legacyChip = codingSessionModelPresentation.sessionModelChipView(
    { modelId: 'gpt-6.1-sol', state: 'confirmed', observedModelId: null, lastUsedValue: null },
    { selection: modelFact('gpt-6.1-sol', { selectionKind: 'concrete' }) }, 'gpt-6.1-sol', false,
    { tokens: {}, labelFor: (value) => value, tokenTitle, modelProviderId: 'deepseek' }, { id: 'chip-session', meta: {} });
  assert.equal(legacyChip.providerId, 'deepseek', 'a legacy payload keeps the raw provider fallback');
});

test('the bounded copy resolves the owner before saving, so it cannot store a bogus current claim', () => {
  const metaOwner = chipOwner({ providerSessionId: 'thread-meta' });
  const topNull = codingSessionModelPresentation.boundedAuthorityFields({
    id: 'chip-session', model_owner: null,
    meta: { model_owner: metaOwner, model_observation_health: { status: 'current', reason: null, owner: metaOwner, lastSuccessRevision: 5 } },
  });
  assert.equal(topNull.model_owner, null, 'the top-level own null wins');
  assert.equal(topNull.model_observation_health.status, 'unavailable', 'an unknown owner cannot be stored as current');
  assert.equal(topNull.model_observation_health.reason, 'owner_unavailable');
  assert.equal(topNull.model_observation_health.owner, null);
  assert.equal(topNull.model_observation_health.lastSuccessRevision, null);
  // A diagnostic invalid schema is preserved rather than rewritten as an owner mismatch.
  const invalid = codingSessionModelPresentation.boundedAuthorityFields({
    id: 'chip-session', model_owner: metaOwner,
    model_observation_health: { status: 'current', reason: 'junk', owner: metaOwner, lastSuccessRevision: 5 },
    model_switch_event: null,
  });
  assert.equal(invalid.model_observation_health.status, 'unavailable');
  assert.equal(invalid.model_observation_health.reason, 'invalid_observation');
  // A live VALID current claim for the card's own owner is stored as current, unchanged.
  const liveCard = {
    id: 'chip-session', model_owner: metaOwner,
    model_observation_health: { status: 'current', reason: null, owner: metaOwner, lastSuccessRevision: 5 },
    model_switch_event: null,
  };
  const kept = codingSessionModelPresentation.boundedAuthorityFields(liveCard);
  assert.equal(kept.model_observation_health.status, 'current');
  assert.equal(kept.model_observation_health.lastSuccessRevision, 5);
  assert.equal(kept.model_observation_health.owner.providerSessionId, 'thread-meta');
  assert.notEqual(kept.model_observation_health, liveCard.model_observation_health, 'the copy is its own object');
  assert.notEqual(kept.model_owner, liveCard.model_owner, 'the owner copy is its own object');
  // The health carries the canonical owner as ITS OWN bounded copy — that is what makes a save -> load
  // round trip lossless — and re-normalizing the bounded copy is idempotent.
  assert.notEqual(kept.model_observation_health.owner, liveCard.model_owner, 'the health owner is its own bounded copy');
  const again = codingSessionModelPresentation.boundedAuthorityFields(kept);
  assert.deepEqual(again.model_observation_health, kept.model_observation_health, 're-normalizing a bounded copy is idempotent');
  assert.deepEqual(again.model_owner, kept.model_owner);
});

test('a diagnostic health normalizes idempotently for a known and an unknown owner', () => {
  const owner = chipOwner({ providerSessionId: 'thread-meta' });
  const diagnosticCases = [
    { name: 'known owner, missing health', card: { id: 'chip-session', model_owner: owner, model_observation_health: null, model_switch_event: null }, owner },
    { name: 'known owner, invalid reason', card: { id: 'chip-session', model_owner: owner, model_observation_health: { status: 'current', reason: 'ENV=/Users/example-dev token=abc', owner, lastSuccessRevision: 9 }, model_switch_event: null }, owner },
    { name: 'known owner, invalid status', card: { id: 'chip-session', model_owner: owner, model_observation_health: { status: 'nonsense', reason: null, owner, lastSuccessRevision: 9 }, model_switch_event: null }, owner },
    { name: 'unknown owner, invalid status', card: { id: 'chip-session', model_owner: null, model_observation_health: { status: 'nonsense', reason: null, owner: null, lastSuccessRevision: 4 }, model_switch_event: null }, owner: null },
  ];
  for (const item of diagnosticCases) {
    const first = codingSessionModelPresentation.boundedAuthorityFields(item.card);
    const health = first.model_observation_health;
    assert.equal(health.status, 'unavailable', item.name + ': a diagnostic is never fresh evidence');
    assert.equal(health.reason, 'invalid_observation', item.name + ': the bounded diagnostic is preserved, never laundered');
    assert.equal(health.lastSuccessRevision, null, item.name + ': no success revision is invented');
    assert.deepEqual(health.owner, item.owner, item.name + ': the canonical owner rides the copy, or null when unknown');
    assert.deepEqual(Object.keys(health).sort(), ['lastSuccessRevision', 'owner', 'reason', 'status'], item.name + ': only the contract keys');
    assert.doesNotMatch(JSON.stringify(first), /ENV=|\/Users\/|token=/, item.name + ': no raw diagnostic text survives');
    const twice = codingSessionModelPresentation.boundedAuthorityFields(first);
    assert.deepEqual(twice, first, item.name + ': re-normalizing the bounded copy is idempotent');
  }
  // An unknown owner with an own-null health keeps the declaration itself: null stays null, and that is
  // idempotent too.
  const unknownNull = codingSessionModelPresentation.boundedAuthorityFields(
    { id: 'chip-session', model_owner: null, model_observation_health: null, model_switch_event: null });
  assert.equal(unknownNull.model_owner, null);
  assert.equal(unknownNull.model_observation_health, null);
  assert.deepEqual(codingSessionModelPresentation.boundedAuthorityFields(unknownNull), unknownNull);
  // A valid CURRENT claim for a FOREIGN health owner is still an owner mismatch: no fresh claim.
  const foreignHealth = codingSessionModelPresentation.boundedAuthorityFields({
    id: 'chip-session', model_owner: owner,
    model_observation_health: { status: 'current', reason: null, owner: CHIP_FOREIGN, lastSuccessRevision: 7 },
    model_switch_event: null,
  });
  assert.equal(foreignHealth.model_observation_health.status, 'unavailable');
  assert.equal(foreignHealth.model_observation_health.reason, 'owner_unavailable');
  assert.equal(foreignHealth.model_observation_health.lastSuccessRevision, null);
  assert.equal(foreignHealth.model_observation_health.owner, null);
});

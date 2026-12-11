'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const reportingView = require('../public/js/usage-reporting-view.js');
const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');
let modelsTabProgram;
test.before(async () => { modelsTabProgram = await captureFrontendProgram('js/app/models-tab.js'); });

function loadModelsTabProgram(context) {
  const fixtures = { ...context };
  context.localStorage = context.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };
  runFrontendProgram(modelsTabProgram, context);
  Object.assign(context, fixtures); // same unit collaborators, installed after one complete Script
  return context;
}


test('usage reporting formats decimal money without Number rounding and escapes report labels', () => {
  assert.equal(reportingView.formatMoneyDecimal('0.0000000000000001', 'USD'), '&lt;$0.01'); // HTML-safe: the result is inserted into report markup
  assert.equal(reportingView.formatMoneyDecimal('-1200000.50', 'USD'), '-$1,200,000.50');
  const html = reportingView.renderBudgetReport({
    target: { name: '<img src=x>', target_amount: '0', currency: 'USD' },
    report: { known_spend: '0.0000000000000001', remaining_on_known_spend: '-0.0000000000000001', variance_on_known_spend: '0.0000000000000001', utilization_on_known_spend: null, unpriced_attempts: 2, active_descendants: 1, coverage_complete: false },
    coverage: { complete: false },
  });
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /Undefined \(zero target or unknown evidence\)/);
  assert.match(html, /2 unpriced calls; 1 active descendants/);
  assert.match(html, /coverage is incomplete/);
});

test('usage reporting controller uses GET for reads and POST with the exact save CAS body', async () => {
  const calls = [];
  const element = () => ({ textContent: '', innerHTML: '', addEventListener() {}, querySelectorAll() { return []; } });
  const form = element();
  const nodes = {
    '#budget-form': form,
    '#budget-status': element(),
    '#budget-reports': element(),
    '#export-status': element(),
    '#import-status': element(),
    '#usage-import': element(),
  };
  const root = {
    querySelector(selector) { return nodes[selector]; },
    querySelectorAll() { return []; },
  };
  const controller = reportingView.createReportingController({
    root,
    uuid: () => 'budget-1',
    fetcher: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, json: async () => ({ result: { targets: [] } }) };
    },
  });
  await controller.read('ctm', 'listUsageBudgetTargets', [{ sessionId: 's1' }]);
  await controller.write('ctm', 'saveUsageBudgetTarget', [{ budget_id: 'b1' }, { expectedVersion: 3 }]);
  assert.match(calls[0].url, /^\/api\/usage\/reporting\?owner=ctm&op=listUsageBudgetTargets&args=/);
  assert.equal(calls[0].init, undefined);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    owner: 'ctm',
    op: 'saveUsageBudgetTarget',
    args: [{ budget_id: 'b1' }, { expectedVersion: 3 }],
  });
});

test('usage reporting prepares canonical import groups without changing nullable stream or generation', () => {
  const observation = { observation_type: 'attempt', owner: 'memda', session_id: 's1', source: 'native', source_stream_id: null, content_generation: null };
  const prepared = reportingView.prepareImport({ rows: [{ observation }] }, 's1');
  assert.equal(prepared.error, undefined);
  assert.equal(prepared.groups[0].sourceStreamId, null);
  assert.equal(prepared.groups[0].contentGeneration, null);
  assert.equal(reportingView.prepareImport({ rows: [{ observation: { ...observation, session_id: 'other' } }] }, 's1').error.includes('selected session'), true);
});

test('usage reporting ignores a stale target-list response after session changes', async () => {
  const deferred = [];
  const element = () => ({ textContent: '', innerHTML: '', addEventListener() {}, querySelectorAll() { return []; } });
  const nodes = {
    '#budget-form': element(),
    '#budget-status': element(),
    '#budget-reports': element(),
    '#export-status': element(),
    '#import-status': element(),
    '#usage-import': element(),
  };
  const controller = reportingView.createReportingController({
    root: { querySelector: (selector) => nodes[selector], querySelectorAll: () => [] },
    fetcher: (url) => new Promise((resolve) => deferred.push({ url, resolve })),
  });
  const first = controller.load('first');
  const second = controller.load('second');
  assert.match(deferred[0].url, /sessionId%22%3A%22first/);
  assert.match(deferred[1].url, /sessionId%22%3A%22second/);
  deferred[1].resolve({ ok: true, json: async () => ({ result: { targets: [] } }) });
  await second;
  deferred[0].resolve({ ok: true, json: async () => ({ result: { targets: [{ name: 'stale' }] } }) });
  await first;
  assert.equal(controller.state.sessionId, 'second');
  assert.equal(nodes['#budget-status'].textContent, 'No budget targets for this session.');
});

test('usage reporting resumes a canonical 600-row import from its saved cursor', async () => {
  const element = () => ({ textContent: '', innerHTML: '', addEventListener() {}, querySelectorAll() { return []; } });
  const nodes = { '#budget-form': element(), '#budget-status': element(), '#budget-reports': element(), '#export-status': element(), '#import-status': element(), '#usage-import': element() };
  const writes = [];
  const rows = Array.from({ length: 600 }, (_, index) => ({ observation: {
    observation_type: 'attempt', owner: 'ctm', session_id: 's1', source: 'cli',
    source_stream_id: 'stream-1', content_generation: 4, id: 'obs-' + index,
    attempt_id: 'attempt-' + index, served_model: '模型-é', occurred_at: '2026-09-27T00:00:00.000Z',
    usage: { input_total: 1, output_total: 1 },
  } }));
  const text = JSON.stringify({ rows });
  const fingerprint = 'a'.repeat(64);
  const controller = reportingView.createReportingController({
    root: { querySelector: (selector) => nodes[selector], querySelectorAll: () => [] },
    hash: async () => fingerprint,
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      writes.push(body);
      if (body.op === 'beginUsageBackfill') {
        return { ok: true, json: async () => ({
          result: { status: 'running', payload: { cursor: { record_index: 500, source_incarnation: fingerprint + '-0' } } },
        }) };
      }
      if (body.op === 'appendUsageBackfill') return { ok: true, json: async () => ({ result: { inserted: 100, duplicates: 0, conflicts: [] } }) };
      return { ok: true, json: async () => ({ result: { status: 'complete_with_gaps' } }) };
    },
  });
  controller.state.sessionId = 's1';
  await controller.importFile({ size: new TextEncoder().encode(text).length, text: async () => text });
  const begins = writes.filter((body) => body.op === 'beginUsageBackfill');
  const appends = writes.filter((body) => body.op === 'appendUsageBackfill');
  assert.equal(begins.length, 1);
  assert.equal(appends.length, 1);
  assert.equal(appends[0].args[0].observations[0].id, 'obs-500');
  assert.equal(appends[0].args[0].observations.length, 100);
  assert.equal(appends[0].args[0].cursor.byte_offset, new TextEncoder().encode(text).length);
  assert.match(nodes['#import-status'].textContent, /100 accepted.*resumed after 500 saved rows/);
});

test('usage reporting does not append an already-completed import or an invalid cursor', async () => {
  const element = () => ({ textContent: '', innerHTML: '', addEventListener() {}, querySelectorAll() { return []; } });
  const nodes = { '#budget-form': element(), '#budget-status': element(), '#budget-reports': element(), '#export-status': element(), '#import-status': element(), '#usage-import': element() };
  const manifest = { rows: [{ observation: { observation_type: 'attempt', owner: 'ctm', session_id: 's1', source: 'cli', source_stream_id: 'stream', content_generation: 1 } }] };
  const text = JSON.stringify(manifest);
  async function run(status, recordIndex) {
    const calls = [];
    const controller = reportingView.createReportingController({
      root: { querySelector: (selector) => nodes[selector], querySelectorAll: () => [] },
      hash: async () => 'b'.repeat(64),
      fetcher: async (_url, init) => {
        const body = JSON.parse(init.body); calls.push(body);
        if (body.op === 'beginUsageBackfill') return { ok: true, json: async () => ({ result: { status, payload: { cursor: { record_index: recordIndex, source_incarnation: 'b'.repeat(64) + '-0' } } } }) };
        return { ok: true, json: async () => ({ result: {} }) };
      },
    });
    controller.state.sessionId = 's1';
    await controller.importFile({ size: new TextEncoder().encode(text).length, text: async () => text });
    return calls;
  }
  const completed = await run('complete_with_gaps', 1);
  assert.equal(completed.some((body) => body.op === 'appendUsageBackfill'), false);
  assert.equal(completed.some((body) => body.op === 'setUsageBackfillState'), false);
  assert.match(nodes['#import-status'].textContent, /already complete/);
  const invalid = await run('running', 2);
  assert.equal(invalid.some((body) => body.op === 'appendUsageBackfill'), false);
  assert.match(nodes['#import-status'].textContent, /saved cursor is invalid/);
});

test('usage reporting resumes a paused import by setting it running before append', async () => {
  const element = () => ({ textContent: '', innerHTML: '', addEventListener() {}, querySelectorAll() { return []; } });
  const nodes = { '#budget-form': element(), '#budget-status': element(), '#budget-reports': element(), '#export-status': element(), '#import-status': element(), '#usage-import': element() };
  const text = JSON.stringify({ rows: [{ observation: { observation_type: 'attempt', owner: 'memda', session_id: 's1', source: 'native', source_stream_id: null, content_generation: null } }] });
  const calls = [];
  const fingerprint = 'c'.repeat(64);
  const controller = reportingView.createReportingController({
    root: { querySelector: (selector) => nodes[selector], querySelectorAll: () => [] },
    hash: async () => fingerprint,
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body); calls.push(body);
      if (body.op === 'beginUsageBackfill') return { ok: true, json: async () => ({ result: { status: 'paused', payload: { cursor: null } } }) };
      if (body.op === 'appendUsageBackfill') return { ok: true, json: async () => ({ result: { inserted: 1, duplicates: 0, conflicts: [] } }) };
      return { ok: true, json: async () => ({ result: {} }) };
    },
  });
  controller.state.sessionId = 's1';
  await controller.importFile({ size: new TextEncoder().encode(text).length, text: async () => text });
  assert.deepEqual(calls.slice(0, 3).map((body) => body.op), ['beginUsageBackfill', 'setUsageBackfillState', 'appendUsageBackfill']);
  assert.deepEqual(calls[1].args, ['backfill-' + fingerprint.slice(0, 24) + '-0', 'running']);
});

const plain = (html) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const chipText = (html, name) => (html.match(new RegExp('data-chip="' + name + '">([^<]*)<')) || [])[1];
const taskTexts = (html) => [...html.matchAll(/data-task="([^"]+)" aria-expanded/g)].map((m) => m[1]);

test('models Usage tab fetches usage summary on initial panel load', async () => {

  const fetches = [];
  let usageLoads = 0;
  let startRefreshes = 0;
  let stopRefreshes = 0;
  const context = {
    console,
    _modelsLoadSeq: 0,
    _modelsRetryCount: 0,
    _modelsHasRenderedCatalog: true,
    _modelsCatalogLoading: false,
    _modelsScorecardLoading: false,
    _modelsSectionTab: 'usage',
    _modelsLastGateways: [],
    _modelsLastHealth: {},
    _modelsLastTierData: {},
    _modelsLastTaskDefaults: { defaults: [] },
    _modelsLastShadowConfig: { shadow: { enabled: false }, counts: {} },
    _modelsOverviewState: { stale: false, refreshing: false, memda: { reachable: true } },
    _clearModelsRetry: () => {},
    _modelsOverviewUrl: () => '/api/models/overview?summary=1',
    _fetchModelsJson: async (url) => {
      fetches.push(url);
      if (url.startsWith('/api/models/overview')) {
        return { providers: [], memda: { reachable: true }, stale: false, refreshing: false };
      }
      return {};
    },
    _modelsLoadIsCurrent: () => true,
    _modelsApplyOverviewPayload: (payload) => {
      context._modelsOverviewState = {
        stale: !!payload.stale,
        refreshing: !!payload.refreshing,
        memda: payload.memda || null,
      };
      return { providers: [], models: [], gateways: [] };
    },
    _modelsRenderFromCurrentState: () => {},
    _modelsRefreshSetupProvidersState: () => {},
    _modelsCanUseLiveMemda: () => true,
    _modelsPayloadList: (payload, key) => {
      if (!payload || typeof payload !== 'object') return [];
      return Array.isArray(payload[key]) ? payload[key] : [];
    },
    _modelsApplyProviderRoutePolicyOverrides: () => {},
    _ensureModelsUsageLoaded: (loadSeq, force) => {
      usageLoads += 1;
      assert.equal(loadSeq, 1);
      assert.equal(force, false);
      return Promise.resolve({});
    },
    _modelsUsageStartAutoRefresh: () => { startRefreshes += 1; },
    _modelsUsageStopAutoRefresh: () => { stopRefreshes += 1; },
    _modelsRefreshOverviewInBackground: () => {
      throw new Error('fresh overview should not require background refresh for this test');
    },
    _ensureModelsRegistryLoaded: () => Promise.resolve([]),
    _ensureModelsRoutingPolicyLoaded: () => Promise.resolve({}),
    _ensureModelsOperationsLoaded: () => Promise.resolve({}),
    _modelsRetryDelayMs: () => 0,
    renderModelsLoadState: () => {},
    _scheduleModelsRetry: () => {},
  };

  loadModelsTabProgram(context);

  await context._loadModelsPanel({});

  assert.equal(usageLoads, 1);
  assert.equal(startRefreshes, 1);
  assert.equal(stopRefreshes, 0);
  assert.ok(fetches.includes('/api/models/overview?summary=1'));
});

async function loadPanelWithCachedOverview(memda) {

  const fetches = [];
  let usageLoads = 0;
  let startRefreshes = 0;
  let stopRefreshes = 0;
  let backgroundRefreshes = 0;
  const context = {
    console,
    _modelsLoadSeq: 0,
    _modelsRetryCount: 0,
    _modelsHasRenderedCatalog: true,
    _modelsCatalogLoading: false,
    _modelsScorecardLoading: false,
    _modelsSectionTab: 'usage',
    _modelsLastGateways: [],
    _modelsLastHealth: {},
    _modelsLastTierData: {},
    _modelsLastTaskDefaults: { defaults: [] },
    _modelsLastShadowConfig: { shadow: { enabled: false }, counts: {} },
    _modelsOverviewState: { stale: true, refreshing: true, memda: memda },
    _clearModelsRetry: () => {},
    _modelsOverviewUrl: () => '/api/models/overview?summary=1',
    _fetchModelsJson: async (url) => {
      fetches.push(url);
      if (url.startsWith('/api/models/overview')) {
        return { providers: [], memda: memda, stale: true, refreshing: true };
      }
      return {};
    },
    _modelsLoadIsCurrent: () => true,
    _modelsApplyOverviewPayload: (payload) => {
      context._modelsOverviewState = {
        stale: !!payload.stale,
        refreshing: !!payload.refreshing,
        memda: payload.memda || null,
      };
      return { providers: [], models: [], gateways: [] };
    },
    _modelsRenderFromCurrentState: () => {},
    _modelsRefreshSetupProvidersState: () => {},
    _modelsCanUseLiveMemda: () => false,
    _modelsPayloadList: (payload, key) => {
      if (!payload || typeof payload !== 'object') return [];
      return Array.isArray(payload[key]) ? payload[key] : [];
    },
    _modelsApplyProviderRoutePolicyOverrides: () => {},
    _ensureModelsUsageLoaded: (loadSeq, force) => {
      usageLoads += 1;
      assert.equal(loadSeq, 1);
      assert.equal(force, false);
      return Promise.resolve({});
    },
    _modelsUsageStartAutoRefresh: () => { startRefreshes += 1; },
    _modelsUsageStopAutoRefresh: () => { stopRefreshes += 1; },
    _modelsRefreshOverviewInBackground: () => { backgroundRefreshes += 1; },
    _ensureModelsRegistryLoaded: () => Promise.resolve([]),
    _ensureModelsRoutingPolicyLoaded: () => Promise.resolve({}),
    _ensureModelsOperationsLoaded: () => Promise.resolve({}),
    _modelsRetryDelayMs: () => 0,
    renderModelsLoadState: () => {},
    _scheduleModelsRetry: () => {},
  };

  loadModelsTabProgram(context);

  await context._loadModelsPanel({});
  return { fetches, usageLoads, startRefreshes, stopRefreshes, backgroundRefreshes };
}

test('models Usage tab still fetches usage summary while Memda overview is refreshing, and follows the cached answer with one live refresh', async () => {
  const r = await loadPanelWithCachedOverview({ reachable: null, status: 'refreshing' });
  assert.equal(r.usageLoads, 1);
  assert.equal(r.startRefreshes, 1);
  assert.equal(r.stopRefreshes, 0);
  assert.equal(r.backgroundRefreshes, 1);
  assert.ok(r.fetches.includes('/api/models/overview?summary=1'));
  assert.ok(!r.fetches.includes('/api/models/gateways'));
});

test('models panel does not ask for a live overview when the cached answer says Memda is unreachable', async () => {
  const r = await loadPanelWithCachedOverview({ reachable: false, error: 'connect ECONNREFUSED' });
  assert.equal(r.usageLoads, 1);
  assert.equal(r.backgroundRefreshes, 0);
  assert.ok(!r.fetches.includes('/api/models/gateways'));
});

test('a live overview with no warnings replaces the warnings the cached overview carried', async () => {
  const ctx = loadModelsTabWithFixtures(
    ['_modelCatalogHealthFromPayloads', '_modelsSetCatalogHealth', '_modelsMergedCatalogHealth', '_modelsApplyOverviewPayload', '_modelsRefreshOverviewInBackground'],
    {
      _modelsCatalogHealthBySource: { overview: null, registry: null },
      _modelsOverviewState: {},
      _modelsLastModels: [],
      _modelsCatalogLoading: false,
      _modelsLoadIsCurrent: () => true,
      _modelsRenderFromCurrentState: () => {},
      _modelsApplyProviderRoutePolicyOverrides: () => {},
      _ensureModelsUsageLoaded: () => Promise.resolve({}),
      _modelsPayloadList: (payload, key) => (payload && Array.isArray(payload[key]) ? payload[key] : []),
      _fetchModelsJson: async () => ({ source: 'live', providers: [], gateways: [], catalog_status: 'ok', catalog_warnings: [], memda: { reachable: true } }),
    },
  );
  ctx._modelsApplyOverviewPayload({
    source: 'cache', stale: true, refreshing: true, providers: [], gateways: [],
    catalog_status: 'partial', catalog_warnings: [{ code: 'obsolete', message: 'saved before the upgrade' }],
    memda: { reachable: null, status: 'refreshing' },
  });
  assert.equal(ctx._modelsMergedCatalogHealth().status, 'partial');
  assert.equal(ctx._modelsOverviewState.stale, true);
  ctx._modelsRefreshOverviewInBackground(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx._modelsMergedCatalogHealth().status, 'ok');
  assert.equal(ctx._modelsOverviewState.stale, false);
  assert.equal(ctx._modelsOverviewState.refreshing, false);
});

test('models Usage tab renders source model rows, current defaults, and cost gaps', () => {
  const section = {
    innerHTML: '',
    querySelectorAll: () => [],
  };
  const context = {
    _modelsUsageWindow: '30d',
    _modelsUsageError: '',
    _modelsUsageLoading: false,
    _MODELS_USAGE_WINDOWS: [
      { id: 'today', label: 'Today' },
      { id: '7d', label: '7d' },
      { id: '30d', label: '30d' },
      { id: 'all', label: 'All' },
    ],
    _modelsUsageSummary: {
      totals: {
        calls: 3,
        input_tokens: 52000,
        output_tokens: 440,
        total_tokens: 52440,
        cached_input_tokens: 0,
        reasoning_output_tokens: 0,
        cost_usd: 0.12,
        missing_cost_rows: 2,
        first_seen_at: '2026-06-14T00:00:00.000Z',
        last_seen_at: '2026-07-03T00:00:00.000Z',
      },
      costConfidence: { missing_rows: 2, estimated_rows: 1, explicit_rows: 0, priced_rows: 1 },
      currentDefaults: {
        routes: {
          memda_chat: { provider_type: 'anthropic', model_id: 'claude-current', model_name: 'Claude Current' },
          ctm_background: null,
          memda_coding: { provider_type: 'openai', model_id: 'gpt-5.5', model_name: 'GPT 5.5' },
        },
      },
      defaultModel: {
        memda: { source: 'memda.chat', calls: 1, input_tokens: 1200, output_tokens: 100, total_tokens: 1300, cost_usd: 0, missing_cost_rows: 1, last_seen_at: '2026-06-28T00:00:00.000Z' },
        ctm: { source: 'ctm', calls: 1, input_tokens: 800, output_tokens: 40, total_tokens: 840, cost_usd: 0, missing_cost_rows: 1, last_seen_at: '2026-07-03T00:00:00.000Z' },
      },
      coding: { source: 'memda.coding', calls: 1, input_tokens: 50000, output_tokens: 300, total_tokens: 50300, cost_usd: 0.12, missing_cost_rows: 0, last_seen_at: '2026-06-28T00:00:00.000Z' },
      bySourceModel: [
        { source: 'memda.coding', provider_type: 'openai', model_id: 'gpt-5.5', calls: 1, input_tokens: 50000, output_tokens: 300, total_tokens: 50300, cached_input_tokens: 0, cost_usd: 0.12, missing_cost_rows: 0, last_seen_at: '2026-06-28T00:00:00.000Z' },
        { source: 'memda.chat', provider_type: 'anthropic', model_id: 'claude-haiku-4-5-20251001', calls: 1, input_tokens: 1200, output_tokens: 100, total_tokens: 1300, cached_input_tokens: 0, cost_usd: null, missing_cost_rows: 1, last_seen_at: '2026-06-28T00:00:00.000Z' },
        { source: 'ctm', provider_type: 'anthropic', model_id: 'claude-haiku-4-5-20251001', calls: 1, input_tokens: 800, output_tokens: 40, total_tokens: 840, cached_input_tokens: 0, cost_usd: null, missing_cost_rows: 1, last_seen_at: '2026-07-03T00:00:00.000Z' },
      ],
      byFeature: [{ source: 'ctm', feature: 'session-summary', calls: 1, total_tokens: 840, cost_usd: null, missing_cost_rows: 1 }],
      bySession: [{ session_id: 'ctm-sess-1', calls: 1, total_tokens: 840, cost_usd: null, missing_cost_rows: 1 }],
      byRoute: [{ route_label: 'coding-default', source: 'memda.coding', calls: 1, total_tokens: 50300, cost_usd: 0.12, missing_cost_rows: 0 }],
      byProvider: [{ provider_type: 'openai', calls: 1, total_tokens: 50300, cost_usd: 0.12, missing_cost_rows: 0 }],
      agentUsage: {
        totals: {
          sessions: 2,
          adapters: 2,
          models: 2,
          events: 4,
          latest_total_tokens: 5500,
          latest_context_tokens: 2600,
          observed_delta_tokens: 2500,
          exact_sessions: 2,
          estimated_sessions: 0,
          first_seen_at: '2026-07-03T00:00:00.000Z',
          last_seen_at: '2026-07-03T01:00:00.000Z',
        },
        byAdapter: [
          { adapter: 'codex', provider: 'openai', model: 'gpt-5.5', sessions: 1, events: 2, latest_total_tokens: 3500, latest_context_tokens: 1600, observed_delta_tokens: 2500, last_seen_at: '2026-07-03T01:00:00.000Z' },
          { adapter: 'claude', provider: 'anthropic', model: 'claude-opus-4-8', sessions: 1, events: 2, latest_total_tokens: 2000, latest_context_tokens: 1000, observed_delta_tokens: 0, last_seen_at: '2026-07-03T00:30:00.000Z' },
        ],
        bySession: [
          { ctm_session_id: 'ctm-codex-session', adapter: 'codex', provider: 'openai', model: 'gpt-5.5', total_tokens: 3500 },
          { ctm_session_id: 'ctm-claude-session', adapter: 'claude', provider: 'anthropic', model: 'claude-opus-4-8', total_tokens: 2000 },
        ],
      },
      trend: [{ day: '2026-07-03', total_tokens: 52440 }],
    },
    document: {
      getElementById: (id) => (id === 'models-usage-section' ? section : null),
    },
    DOMPurify: { sanitize: (value) => value },
    escHtml: (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;'),
    _compactNum: (value) => String(Math.round(Number(value) || 0)),
    _fmtCostUSD: (value) => '$' + Number(value || 0).toFixed(2),
  };
  loadModelsTabProgram(context);

  context.renderModelsUsage();

  assert.match(section.innerHTML, /AI Usage/);
  assert.match(section.innerHTML, /Coding agent session usage/);
  assert.match(section.innerHTML, /CTM runtime token snapshots/);
  assert.match(section.innerHTML, /Claude Code/);
  assert.match(section.innerHTML, /Codex/);
  assert.match(section.innerHTML, /Window delta lower-bound/);
  assert.match(section.innerHTML, /Unknown estimated cost/);
  assert.match(section.innerHTML, /0\/2 priced/);
  assert.match(section.innerHTML, /Current routing vs observed usage/);
  assert.match(section.innerHTML, /Model and source breakdown/);
  assert.match(section.innerHTML, /Memda coding ledger/);
  assert.match(section.innerHTML, /gpt-5\.5/);
  assert.match(section.innerHTML, /claude-haiku-4-5-20251001/);
  assert.match(section.innerHTML, /2 ledger rows have unknown pricing/);
  assert.match(section.innerHTML, /Local\/free rows are counted separately/);
  assert.doesNotMatch(section.innerHTML, /page total may be fresher because other sources wrote later rows/);
  assert.match(section.innerHTML, /Unknown/);
  assert.match(section.innerHTML, /coding-default/);
  assert.match(section.innerHTML, /Ledger totals count only rows written to the Memda model usage ledger/);
  assert.match(section.innerHTML, /Coding-agent session usage comes from CTM runtime token snapshots/);
  assert.match(section.innerHTML, /cache-read-excluded total/);
});

  test('budget utilization converts exact decimal ratios into percentages', () => {
  const ui = require('../public/js/usage-reporting-view');
  for (const [ratio, expected] of [['0.5','50%'],['1.23456','123.456%'],['-0.005','-0.5%'],['0','0%'],['12','1200%']]) assert.equal(ui.decimalPercent(ratio), expected);
});

// ---- paged model list loader --------------------------------------------------------
function loadPagedClient(extra) {
  const source = fs.readFileSync(path.resolve(__dirname, '../public/js/app/models-paged-client.js'), 'utf8');
  const context = Object.assign({ console, setTimeout, clearTimeout, state: { token: 'tok' } }, extra || {});
  vm.runInNewContext(`${source}\nthis.fetchAllModelPages = fetchAllModelPages; this.fetchModelsByIds = fetchModelsByIds; this.modelsCappedOptionsHtml = modelsCappedOptionsHtml; this.modelsCapCatalogGroups = modelsCapCatalogGroups; this.MODELS_CATALOG_SEARCH_CAP = MODELS_CATALOG_SEARCH_CAP;`, context, { filename: 'models-paged-client.js' });
  return context;
}

function pagedFetchMock(pages, calls) {
  // pages: array of { status?, body } served in request order.
  return async (url) => {
    calls.push(url);
    const page = pages[calls.length - 1] || pages[pages.length - 1];
    const status = page.status || 200;
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(page.body) };
  };
}

function modelPage(rows, next, extra) {
  return { body: Object.assign({ models: rows, next_page_token: next, total_size: 6, catalog_status: 'ok', catalog_warnings: [] }, extra || {}) };
}

test('paged loader returns the complete list across 3 pages, merges status and warnings, reports progress', async () => {
  const { fetchAllModelPages } = loadPagedClient();
  const calls = [];
  const progress = [];
  const warn = { code: 'w1', message: 'one' };
  const res = await fetchAllModelPages('/api/models/registry', {
    pageSize: 2,
    params: { provider_id: 'p 1' },
    onProgress: (n, total) => progress.push([n, total]),
    fetchImpl: pagedFetchMock([
      modelPage([{ id: 'a' }, { id: 'b' }], 't1', { catalog_warnings: [warn] }),
      modelPage([{ id: 'c' }, { id: 'd' }], 't2', { catalog_status: 'partial', catalog_warnings: [warn] }),
      modelPage([{ id: 'e' }, { id: 'f' }], '', { catalog_warnings: [{ code: 'w2', message: 'two' }] }),
    ], calls),
  });
  assert.deepEqual(Array.from(res.items, (m) => m.id), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(res.total_size, 6);
  assert.equal(res.catalog_status, 'partial');
  assert.deepEqual(Array.from(res.catalog_warnings, (w) => w.code), ['w1', 'w2']);
  assert.equal(res.first.next_page_token, 't1');
  assert.deepEqual(JSON.parse(JSON.stringify(progress)), [[2, 6], [4, 6], [6, 6]]);
  assert.equal(calls.length, 3);
  assert.equal(calls[0], '/api/models/registry?page_size=2&provider_id=p%201&token=tok');
  assert.equal(calls[1], '/api/models/registry?page_size=2&page_token=t1&provider_id=p%201&token=tok');
});

test('paged loader throws instead of returning a partial list', async () => {
  const { fetchAllModelPages } = loadPagedClient();
  const run = (pages, options) => fetchAllModelPages('/api/models/registry', Object.assign({ fetchImpl: pagedFetchMock(pages, []) }, options || {}));
  await assert.rejects(run([modelPage([{ id: 'a' }], 't1'), modelPage([{ id: 'b' }], 't1')]), /repeated a page token/);
  await assert.rejects(
    run([modelPage([{ id: 'a' }], 't1'), modelPage([{ id: 'b' }], 't2'), { status: 500, body: { error: 'boom' } }]),
    (e) => e.status === 500 && e.message === 'boom' && e.payload.error === 'boom' && e.retryable === true,
  );
  await assert.rejects(run([modelPage([{ id: 'a' }], 't1'), modelPage([{ id: 'b' }], 't2'), modelPage([{ id: 'c' }], 't3')], { maxPages: 3 }), /within 3 pages/);
  await assert.rejects(run([{ body: { items: [], next_page_token: '' } }]), /missing models/);
  await assert.rejects(run([{ body: { models: [] } }]), /next_page_token/);
});

test('paged loader page GETs are cache: no-store and keep the abort signal', async () => {
  const { fetchAllModelPages } = loadPagedClient({ AbortController });
  const seen = [];
  await fetchAllModelPages('/x', { timeoutMs: 1000, fetchImpl: async (url, opts) => { seen.push(opts); return { ok: true, status: 200, text: async () => JSON.stringify({ models: [], next_page_token: '' }) }; } });
  await fetchAllModelPages('/x', { timeoutMs: 0, fetchImpl: async (url, opts) => { seen.push(opts); return { ok: true, status: 200, text: async () => JSON.stringify({ models: [], next_page_token: '' }) }; } });
  assert.equal(seen[0].cache, 'no-store');
  assert.ok(seen[0].signal);
  assert.equal(seen[1].cache, 'no-store');
});

test('fetchModelsByIds chunks 250 ids into 3 requests of at most 100', async () => {
  const { fetchModelsByIds } = loadPagedClient();
  const calls = [];
  const ids = Array.from({ length: 250 }, (_, i) => 'm' + i);
  const rows = await fetchModelsByIds(ids, { fetchImpl: async (url) => {
    calls.push(url);
    const got = decodeURIComponent(url.split('ids=')[1].split('&')[0]).split(',');
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: got.map((id) => ({ id })), catalog_status: 'ok', catalog_warnings: [] }) };
  } });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((u) => decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',').length), [100, 100, 50]);
  assert.equal(rows.length, 250);
});

function ensureRegistryContext(fetchImpl) {
  const loader = loadPagedClient({ fetch: fetchImpl });
  const loading = [];
  const context = Object.assign(loader, {
    _modelsRegistryLoaded: false,
    _modelsRegistryLoadInFlight: null,
    _modelsCatalogLoading: false,
    _modelsLastModels: [],
    _modelsCatalogHealthBySource: { overview: null, registry: null },
    _modelsCatalogProgress: '',
    _modelsLoadSeq: 1,
    _modelsLoadIsCurrent: () => true,
    _isModelsRouteActive: () => true,
    renders: [],
    _modelsRenderFromCurrentState() { context.renders.push(1); },
    renderModelsSectionLoading: (id, title, text) => loading.push(text),
    loading,
  });
  loadModelsTabProgram(context);
  return context;
}

test('models Catalog load: 4,019 rows in 9 pages sort by provider then name, no degraded health, progress text', async () => {
  const total = 4019;
  const rows = Array.from({ length: total }, (_, i) => ({
    id: 'id-' + String(i).padStart(5, '0'),
    provider_name: 'P' + (i % 7),
    display_name: 'Model ' + String(total - i).padStart(5, '0'),
    cost_per_1m_input: 1,
    context_window: 1000,
  }));
  const calls = [];
  const context = ensureRegistryContext(async (url) => {
    calls.push(url);
    const u = new URL(url, 'http://x');
    const offset = Number((u.searchParams.get('page_token') || 'o0').slice(1));
    const end = Math.min(total, offset + 500);
    const body = { models: rows.slice(offset, end), next_page_token: end < total ? 'o' + end : '', total_size: total, catalog_status: 'ok', catalog_warnings: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  });
  const first = context._ensureModelsRegistryLoaded(1);
  assert.equal(context.loading[0], 'Loading model catalog...');
  assert.equal(context._ensureModelsRegistryLoaded(1), first, 'a second request while loading is deduped');
  await first;
  assert.equal(calls.length, 9);
  assert.ok(context.loading.includes('Loading model catalog… 500 of 4019'));
  assert.equal(context._modelsLastModels.length, total);
  assert.equal(context._modelsRegistryLoaded, true);
  assert.equal(context._modelsMergedCatalogHealth().status, 'ok');
  const sorted = Array.from(context._modelsLastModels);
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1];
    const b = sorted[i];
    assert.ok(a.provider_name.localeCompare(b.provider_name) || a.display_name.localeCompare(b.display_name) <= 0, 'ordered by provider_name then display_name');
  }
  await context._ensureModelsRegistryLoaded(1);
  assert.equal(calls.length, 9, 'a loaded list is not fetched again');
});

test('models Catalog load keeps no partial list when a later page fails', async () => {
  let n = 0;
  const context = ensureRegistryContext(async () => {
    n += 1;
    if (n === 3) return { ok: false, status: 500, text: async () => JSON.stringify({ error: 'page 3 failed' }) };
    const body = { models: [{ id: 'm' + n, provider_name: 'P', display_name: 'M' }], next_page_token: 't' + n, total_size: 9, catalog_status: 'ok', catalog_warnings: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  });
  const result = await context._ensureModelsRegistryLoaded(1);
  assert.deepEqual(Array.from(result), []);
  assert.deepEqual(Array.from(context._modelsLastModels), []);
  assert.equal(context._modelsRegistryLoaded, false);
  assert.equal(context._modelsMergedCatalogHealth().status, 'partial');
  assert.match(context._modelsMergedCatalogHealth().warnings[0].message, /page 3 failed/);
  assert.equal(context._modelsRegistryLoadInFlight, null);
});

function gatedRegistryFetch(gates, rowsByWalk) {
  // Each registry walk (one page) waits on its own gate; walk N serves rowsByWalk[N].
  let walk = -1;
  return async () => {
    walk += 1;
    const n = walk;
    await gates[n];
    const body = { models: rowsByWalk[n], next_page_token: '', total_size: rowsByWalk[n].length, catalog_status: 'ok', catalog_warnings: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
}

test('a page-load sequence bump during the walk does not discard the result', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const context = ensureRegistryContext(gatedRegistryFetch([gate], [[{ id: 'a', provider_name: 'P', display_name: 'A' }]]));
  context._modelsLoadIsCurrent = () => false; // a non-forced showModelsPanel() moved the sequence on
  const walk = context._ensureModelsRegistryLoaded(1);
  context._modelsLoadSeq = 2;
  assert.equal(context._ensureModelsRegistryLoaded(2), walk, 'the same in-flight promise comes back');
  release();
  const models = await walk;
  assert.equal(models.length, 1);
  assert.equal(context._modelsLastModels.length, 1);
  assert.equal(context._modelsRegistryLoaded, true);
  assert.equal(context._modelsCatalogLoading, false);
  assert.equal(context._modelsCatalogProgress, '');
  assert.ok(context.renders.length >= 1, 'the panel re-rendered from the stored list');
});

test('a forced refresh during a walk discards the old walk and the new walk lands', async () => {
  let releaseOld;
  let releaseNew;
  const gates = [new Promise((r) => { releaseOld = r; }), new Promise((r) => { releaseNew = r; })];
  const context = ensureRegistryContext(gatedRegistryFetch(gates, [[{ id: 'old', provider_name: 'P', display_name: 'Old' }], [{ id: 'new', provider_name: 'P', display_name: 'New' }]]));
  const oldWalk = context._ensureModelsRegistryLoaded(1);
  context._modelsRegistryLoaded = false; // what a forced _loadModelsPanel does
  context._modelsRegistryLoadInFlight = null;
  const newWalk = context._ensureModelsRegistryLoaded(1);
  assert.notEqual(newWalk, oldWalk);
  releaseOld();
  assert.deepEqual(Array.from(await oldWalk), []);
  assert.equal(context._modelsRegistryLoaded, false, 'the old walk stored nothing');
  assert.equal(context._modelsRegistryLoadInFlight, newWalk, 'the old walk did not clear the new slot');
  releaseNew();
  await newWalk;
  assert.deepEqual(Array.from(context._modelsLastModels).map((m) => m.id), ['new']);
  assert.equal(context._modelsRegistryLoaded, true);
});

// ---- coding catalog through the shared loader -------------------------------------------------------
function sessionCatalogContext(fetchImpl) {
  const context = Object.assign(loadPagedClient({ fetch: fetchImpl }), {
    _modelsSessionCatalogLoaded: false,
    _modelsSessionCatalogAttempted: false,
    _modelsSessionCatalogLoadInFlight: null,
    _modelsLastSessionCatalog: null,
    _modelsLoadSeq: 1,
    _modelsLoadIsCurrent: () => true,
    _modelsPayloadList: (payload, key) => (Array.isArray(payload && payload[key]) ? payload[key] : null),
  });
  loadModelsTabProgram(context);
  return context;
}

function catalogPageFetch(calls, hooks) {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  return async (url) => {
    calls.push(url);
    const u = new URL(url, 'http://x');
    const offset = Number((u.searchParams.get('page_token') || 'o0').slice(1));
    const bad = hooks && hooks.invalid && hooks.invalid(u, calls.length);
    if (bad) return { ok: false, status: 400, text: async () => JSON.stringify({ error: 'stale token', code: 'invalid_page_token' }) };
    const end = Math.min(rows.length, offset + 2);
    const body = { source: 'catalog', generated_at: 'g1', providers: [{ id: 'p' }], counts: { models: 3 }, models: rows.slice(offset, end), next_page_token: end < rows.length ? 'o' + end : '', total_size: 3 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
}

test('coding catalog session load: every page is applied, whole-catalog fields come from the first page, a second call does not re-walk', async () => {
  const calls = [];
  const context = sessionCatalogContext(catalogPageFetch(calls));
  const first = context._ensureModelsSessionCatalogLoaded(1);
  await context._ensureModelsSessionCatalogLoaded(1); // attempted flag: a second call while loading issues no second walk
  const catalog = await first;
  assert.deepEqual(Array.from(catalog.models, (m) => m.id), ['a', 'b', 'c']);
  assert.equal(catalog.source, 'catalog');
  assert.equal(catalog.generated_at, 'g1');
  assert.equal(catalog.providers.length, 1);
  assert.equal(catalog.counts.models, 3);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((u) => u.startsWith('/api/models/coding-catalog?page_size=500')));
  assert.equal(context._modelsSessionCatalogLoaded, true);
  assert.equal(context._modelsSessionCatalogLoadInFlight, null);
});

test('coding catalog session load: one invalid_page_token is re-walked from page 1, a second leaves it unloaded', async () => {
  let calls = [];
  let context = sessionCatalogContext(catalogPageFetch(calls, { invalid: (u, n) => n === 2 }));
  const catalog = await context._ensureModelsSessionCatalogLoaded(1);
  assert.equal(calls.length, 4);
  assert.equal(new URL(calls[2], 'http://x').searchParams.get('page_token'), null, 'the re-walk starts at page 1');
  assert.deepEqual(Array.from(catalog.models, (m) => m.id), ['a', 'b', 'c']);

  calls = [];
  context = sessionCatalogContext(catalogPageFetch(calls, { invalid: (u) => !!u.searchParams.get('page_token') }));
  const failed = await context._ensureModelsSessionCatalogLoaded(1);
  assert.equal(calls.length, 4, 'exactly one re-walk');
  assert.deepEqual(Array.from(failed.models), [], 'no partial list is applied');
  assert.equal(context._modelsSessionCatalogLoaded, false);
});

test('paged loader: restartOnInvalidToken is opt-in and only for invalid_page_token', async () => {
  const { fetchAllModelPages } = loadPagedClient();
  const invalid = { status: 400, body: { error: 'stale', code: 'invalid_page_token' } };
  const run = (pages, options) => { const calls = []; return fetchAllModelPages('/x', Object.assign({ fetchImpl: pagedFetchMock(pages, calls) }, options || {})).then((r) => [r, calls], (e) => { e.calls = calls; throw e; }); };
  await assert.rejects(run([modelPage([{ id: 'a' }], 't1'), invalid]), (e) => e.calls.length === 2 && e.payload.code === 'invalid_page_token');
  const [res, calls] = await run([modelPage([{ id: 'a' }], 't1'), invalid, modelPage([{ id: 'a' }], 't1'), modelPage([{ id: 'b' }], '')], { restartOnInvalidToken: true });
  assert.equal(calls.length, 4);
  assert.deepEqual(Array.from(res.items, (m) => m.id), ['a', 'b']);
  await assert.rejects(run([{ status: 400, body: { error: 'bad size', code: 'invalid_page_size' } }, modelPage([{ id: 'a' }], '')], { restartOnInvalidToken: true }), (e) => e.calls.length === 1);
});

test('memda-session and the phone app read the coding catalog only through the shared loader', () => {
  const read = (rel) => readFrontendSource(path.resolve(__dirname, rel));
  for (const rel of ['../public/js/memda-session.js', '../public/js/app/models-tab.js', '../public/m/app.js']) {
    const src = read(rel);
    assert.ok(/fetchAllModelPages\('\/api\/models\/coding-catalog', \{[^}]*restartOnInvalidToken: true[^}]*\}\)/s.test(src), rel);
    assert.ok(!/(fetch|api|_fetchModelsJson)\(\s*['"`]\/api\/models\/coding-catalog/.test(src), rel + ' must not read the catalog unpaged');
  }
  assert.ok(/models-paged-client\.js/.test(read('../public/m/index.html')), 'the phone page loads the loader');
});

test('models overview force-refresh URL no longer asks for the model list', () => {
  const context = {};
  loadModelsTabProgram(context);
  assert.equal(context._modelsOverviewUrl({ force: true }), '/api/models/overview?refresh=1');
  assert.equal(context._modelsOverviewUrl({}), '/api/models/overview?summary=1');
});

test('Training Review refresh and the models panel never fetch the registry as a list outside the shared loader', () => {
  const dir = path.resolve(__dirname, '../public/js/app');
  const training = fs.readFileSync(path.join(dir, 'training-review.js'), 'utf8');
  assert.ok(!/api\/models\/registry/.test(training), 'training-review.js must not fetch the registry');
  const tab = readFrontendSource('js/app/models-tab.js');
  assert.ok(!/fetch\(['"`]\/api\/models\/registry/.test(tab));
  assert.ok(/fetchAllModelPages\('\/api\/models\/registry'/.test(tab));
});

// ---- banner, render cost, call-site check -------------------------------------------------------------

test('renderShadowConfig loads stats through the same-origin CTM API', async () => {
  const calls = [];
  let rendered;
  const context = {
    document: { getElementById: () => ({}) },
    fetch: async (url) => {
      calls.push(url);
      return { json: async () => ({ data: { totalResults: 7 } }) };
    },
    _renderShadowConfigPanel: (...args) => { rendered = args; },
  };
  loadModelsTabProgram(context);
  context.renderShadowConfig({ shadow: { enabled: true }, counts: {} }, []);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['/api/memda/shadow/stats']);
  assert.equal(rendered[2].totalResults, 7);
});

function loadModelsTabWithFixtures(names, context) {
  loadModelsTabProgram(context);
  for (const name of names) assert.equal(typeof context[name], 'function', name);
  return context;
}

function bannerContext() {
  return loadModelsTabWithFixtures(
    ['_modelCatalogHealthFromPayloads', '_modelsSetCatalogHealth', '_modelsMergedCatalogHealth', '_modelsCatalogWarningsText'],
    { _modelsCatalogHealthBySource: { overview: null, registry: null }, escHtml: (v) => String(v).replace(/</g, '&lt;') },
  );
}

test('catalog health: both sources show, a clean overview removes only its own warning, 5 warnings show 3 and +2 more', () => {
  const ctx = bannerContext();
  ctx._modelsSetCatalogHealth('overview', [{ catalog_warnings: [{ code: 'o1', message: 'overview slow' }] }]);
  ctx._modelsSetCatalogHealth('registry', [{ catalog_warnings: [{ code: 'r1', message: 'registry <partial>' }] }]);
  const merged = ctx._modelsMergedCatalogHealth();
  assert.equal(merged.status, 'partial');
  assert.deepEqual(Array.from(merged.warnings, (w) => w.message), ['overview slow', 'registry <partial>']);
  assert.equal(ctx._modelsCatalogWarningsText(merged.warnings), 'overview slow registry &lt;partial>');
  ctx._modelsSetCatalogHealth('overview', [{ catalog_status: 'ok', catalog_warnings: [] }]);
  assert.deepEqual(Array.from(ctx._modelsMergedCatalogHealth().warnings, (w) => w.message), ['registry <partial>']);
  ctx._modelsSetCatalogHealth('registry', null);
  assert.equal(ctx._modelsMergedCatalogHealth().status, 'ok');
  const five = [1, 2, 3, 4, 5].map((n) => ({ code: 'c' + n, message: 'w' + n }));
  ctx._modelsSetCatalogHealth('registry', [{ catalog_warnings: five }]);
  assert.equal(ctx._modelsCatalogWarningsText(ctx._modelsMergedCatalogHealth().warnings), 'w1 w2 w3 +2 more');
});

test('catalog health: the same warning from both sources shows once, and a degraded status with no warnings gets the generic one', () => {
  const ctx = bannerContext();
  const same = { code: 'x', message: 'same' };
  ctx._modelsSetCatalogHealth('overview', [{ catalog_warnings: [same] }]);
  ctx._modelsSetCatalogHealth('registry', [{ catalog_warnings: [same] }]);
  assert.equal(ctx._modelsMergedCatalogHealth().warnings.length, 1);
  ctx._modelsSetCatalogHealth('registry', [{ catalog_status: 'partial', catalog_warnings: [] }]);
  const warnings = Array.from(ctx._modelsMergedCatalogHealth().warnings, (w) => w.message);
  assert.ok(warnings.includes('Model registry returned a degraded catalog response.'));
});

test('catalog loading text keeps the last N of M until the load ends', () => {
  const ctx = loadModelsTabWithFixtures(['_modelsCatalogLoadingText'], { _modelsCatalogProgress: '' });
  assert.equal(ctx._modelsCatalogLoadingText(), 'Loading model catalog...');
  ctx._modelsCatalogProgress = '500 of 4019';
  assert.equal(ctx._modelsCatalogLoadingText(), 'Loading model catalog… 500 of 4019');
});

test('typing 5 characters within 100 ms re-renders the catalog exactly once, 150 ms after the last key', () => {
  const timers = [];
  let renders = 0;
  let others = 0;
  const ctx = loadModelsTabWithFixtures(['_applyModelsSearchFilter', '_modelsScheduleSearchFilter'], {
    _modelsSearchTimer: null,
    _modelsSectionTab: 'catalog',
    _modelsLastModels: [{ id: 'a' }],
    _modelsApplySectionTabs: () => {},
    _filterModelCards: () => {},
    renderModelRegistry: () => { renders += 1; },
    renderModelProviders: () => { others += 1; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].live = false; },
  });
  for (let i = 0; i < 5; i++) ctx._modelsScheduleSearchFilter();
  const live = timers.filter((t) => t.live);
  assert.equal(live.length, 1);
  assert.equal(live[0].ms, 150);
  live[0].fn();
  assert.equal(renders, 1);
  assert.equal(others, 0, 'typing does not re-render the non-catalog sections');
});

test('capped picker: at most 50 options plus the selected one plus the N more line, typing narrows across every row', () => {
  const rows = Array.from({ length: 4019 }, (_, i) => ({ value: 'v' + i, label: (i % 2 ? 'Odd ' : 'Even ') + i, selected: i === 3000 }));
  const ctx = loadPagedClient({ escHtml: (v) => String(v) });
  const count = (html) => (html.match(/<option /g) || []).length;
  const unfiltered = ctx.modelsCappedOptionsHtml(rows, '');
  assert.equal(count(unfiltered), 50 + 1 + 1);
  assert.match(unfiltered, /<option value="v3000" selected>/);
  assert.match(unfiltered, /<option value="" disabled>3968 more\. Type to narrow\.<\/option>/);
  const narrowed = ctx.modelsCappedOptionsHtml(rows, 'odd 3999');
  assert.match(narrowed, /Odd 3999/, 'the filter reaches rows far beyond the first 50');
  assert.ok(count(narrowed) <= 50 + 1 + 1);
  const few = ctx.modelsCappedOptionsHtml(rows, 'Even 3998');
  assert.equal(count(few), 2, 'one match plus the selected row, and no more line');
});

test('capped picker keeps a row picked beyond the first 50 listed after the next re-render', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ value: 'v' + i, label: 'Model ' + i, selected: false }));
  const ctx = loadPagedClient({ escHtml: (v) => String(v) });
  assert.ok(!/value="v150"/.test(ctx.modelsCappedOptionsHtml(rows, '')));
  const found = ctx.modelsCappedOptionsHtml(rows, 'Model 150');
  assert.match(found, /<option value="v150">/);
  rows[150].selected = true;
  assert.match(ctx.modelsCappedOptionsHtml(rows, ''), /<option value="v150" selected>/);
});

// A one-letter search builds at most 200 rows, and nothing while the Catalog tab is not showing.
function catalogRenderContext(filter, rowCount) {
  const el = { innerHTML: '', querySelectorAll: () => [] };
  const rows = Array.from({ length: rowCount }, (_, i) => ({ model_id: 'm' + i, display_name: 'Model ' + i, provider_name: i % 2 ? 'Beta' : 'Alpha' }));
  const ctx = loadModelsTabWithFixtures(
    ['renderModelRegistry'],
    Object.assign(loadPagedClient({ escHtml: (v) => String(v) }), {
      document: { getElementById: () => el },
      DOMPurify: { sanitize: (h) => h },
      _modelsMergedCatalogHealth: () => ({ status: 'ok' }),
      _modelsRegistryFilter: filter,
      _modelsExpandedProviders: new Set(),
      _modelsCatalogExpanded: false,
      _localEngine: '',
      MODELS_CATALOG_SANITIZE: {},
      _costExact: () => '-', _speedBar: () => '', _capBadge: () => '',
      _modelsToggleCatalogGroup: () => {},
      _filterModelCards: () => {},
      modelsCatalogAddModelHtml: () => '', modelsCatalogWireAddModel: () => {},
    }),
  );
  return { ctx, el, rows };
}

test('a query matching 1,000 rows builds 200 rows and an "800 more" line, headers keep their match counts', () => {
  const { ctx, el, rows } = catalogRenderContext('model', 1000);
  ctx.renderModelRegistry(rows);
  assert.equal((el.innerHTML.match(/<tr class="model-row"/g) || []).length, 200);
  assert.match(el.innerHTML, /800 more matches\. Keep typing to narrow\./);
  assert.match(el.innerHTML, /\(500\)<\/span>/, 'each group header still shows its own 500 matches');
});

test('a query under the cap shows no more line, and no query keeps collapsed groups empty', () => {
  const small = catalogRenderContext('model 1', 1000);
  small.ctx.renderModelRegistry(small.rows);
  assert.doesNotMatch(small.el.innerHTML, /more matches/);
  const none = catalogRenderContext('', 1000);
  none.ctx.renderModelRegistry(none.rows);
  assert.equal((none.el.innerHTML.match(/<tr class="model-row"/g) || []).length, 0);
});

test('with the Catalog section hidden a search does not render the catalog; showing the tab renders it once', () => {
  let renders = 0;
  const ctx = loadModelsTabWithFixtures(['_applyModelsSearchFilter', '_modelsSetSectionTab'], {
    _modelsSectionTab: 'providers',
    _modelsCatalogDirty: false,
    _modelsLastModels: [{ id: 'a' }],
    _modelsLoadSeq: 1,
    _modelsApplySectionTabs: () => {},
    _filterModelCards: () => {},
    _modelsValidSectionTab: (t) => t,
    _ensureModelsRegistryLoaded: () => Promise.resolve([]),
    _ensureModelsOperationsLoaded: () => {},
    _loadRoutingWorkflows: () => {}, _loadRouteGroups: () => {},
    _ensureModelsUsageLoaded: () => {}, _modelsUsageStartAutoRefresh: () => {}, _modelsUsageStopAutoRefresh: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    renderModelRegistry: () => { renders += 1; },
  });
  ctx._applyModelsSearchFilter();
  ctx._applyModelsSearchFilter();
  assert.equal(renders, 0);
  ctx._modelsSetSectionTab('catalog', false);
  assert.equal(renders, 1);
  ctx._modelsSetSectionTab('catalog', false);
  assert.equal(renders, 1, 'the dirty mark is consumed');
  ctx._applyModelsSearchFilter();
  assert.equal(renders, 2, 'with the Catalog tab showing a search renders it');
});

// A saved routing arm survives a sync triggered by editing a sibling arm.
function routingArmContext(models) {
  return loadModelsTabWithFixtures(['_routingArmEditor', '_routingArmModelOptions', '_routingReadArm', '_routingModelRows'],
    Object.assign(loadPagedClient({ escHtml: (v) => String(v) }), { _modelsLastModels: models, _routingArmEffortOptions: () => '' }));
}

// Parse the editor's own markup the way a browser would: the selected option is the select's value.
function fieldsetOf(html, effort) {
  const selected = /<option value="([^"]*)" selected>/.exec(html);
  const saved = /data-arm-saved="([^"]*)"/.exec(html);
  const controls = {
    mode: { value: 'model' },
    model: { value: selected ? selected[1] : '' },
    effort: { value: effort || '' },
  };
  return { dataset: { armSaved: saved ? saved[1] : '' }, querySelector: (sel) => controls[/arm-field="([a-z]+)"/.exec(sel)[1]] || null };
}

test('an arm whose model is not in the loaded list round-trips unchanged through a sibling-arm sync', () => {
  const ctx = routingArmContext([{ model_id: 'other', provider_type: 'openai', display_name: 'Other' }]);
  const saved = { provider: 'anthropic', model: 'gone-model' };
  const html = ctx._routingArmEditor(saved, 'arms', 0, { label: 'Fallback 1' });
  assert.match(html, /<option value="anthropic\|gone-model" selected>gone-model \u00b7 anthropic<\/option>/);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx._routingReadArm(fieldsetOf(html)))), saved);
});

test('with an empty list the saved arm round-trips, and a select value with no pipe keeps the saved arm', () => {
  const ctx = routingArmContext([]);
  const saved = { provider: 'openai', model: 'gpt-x', effort: 'high' };
  const html = ctx._routingArmEditor(saved, 'arm', 0, { label: 'Pinned model' });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx._routingReadArm(fieldsetOf(html, 'high')))), saved);
  const blank = fieldsetOf(html);
  blank.querySelector = ((orig) => (sel) => (/"model"/.test(sel) ? { value: '' } : orig(sel)))(blank.querySelector);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx._routingReadArm(blank))), { provider: 'openai', model: 'gpt-x' });
});

test('a saved arm that matches a loaded row is not duplicated by a pinned option', () => {
  const ctx = routingArmContext([{ model_id: 'm1', provider_type: 'openai', display_name: 'M1' }]);
  const options = ctx._routingArmModelOptions({ provider: 'openai', model: 'm1' });
  assert.equal(options.length, 1);
  assert.equal(options[0].selected, true);
});

test('the server loader de-duplicates a warning repeated on every page by code and message', async () => {
  const { requestMemdaAllPages } = require('../lib/memda-paged-read');
  const pages = [
    { models: [{ id: 1 }], next_page_token: 't1', total_size: 3, catalog_warnings: [{ code: 'slow', message: 'one' }, { code: 'x', message: 'two' }] },
    { models: [{ id: 2 }], next_page_token: 't2', total_size: 3, catalog_warnings: [{ code: 'slow', message: 'one' }] },
    { models: [{ id: 3 }], next_page_token: '', total_size: 3, catalog_warnings: [{ code: 'slow', message: 'one' }, { code: 'x', message: 'three' }] },
  ];
  let n = 0;
  const result = await requestMemdaAllPages(async () => pages[n++], '/api/models/registry');
  assert.equal(result.items.length, 3);
  assert.deepEqual(result.catalog_warnings.map((w) => w.code + '|' + w.message), ['slow|one', 'x|two', 'x|three']);
});

// The phone's catalog load runs auth handling for any failed response, JSON body or not.
async function phoneCatalogLoad(status, bodyText, { transportFailure = false } = {}) {
  const appSource = fs.readFileSync(path.resolve(__dirname, '../public/m/app.js'), 'utf8');
  const loadSource = extractFunctionSource(appSource, 'loadMemdaPhoneModels', { kind: 'function' }).text;
  const viewSource = extractFunctionSource(appSource, 'captureMemdaModelView', { kind: 'function' }).text;
  const currentSource = extractFunctionSource(appSource, 'memdaModelViewCurrent', { kind: 'function' }).text;
  const { webcrypto } = require('node:crypto');
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const origin = 'https://phone-model-catalog.test';
  const auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'phone-model-catalog-owner', ownerGeneration: 3, isLoopback: false,
  };
  const storage = new Map();
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  const handled = [];
  const attempts = { catalog: 0 };
  const fetchImpl = async (url, options) => {
    if (url === '/api/auth/identity') return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, instanceId: 'phone-model-catalog-instance', identity: { instanceId: 'phone-model-catalog-instance' } } }) };
    if (url.startsWith('/api/models/coding-catalog')) {
      attempts.catalog += 1;
      if (transportFailure) throw new Error('catalog transport offline');
    }
    return { ok: false, status, text: async () => bodyText, options };
  };
  const win = { location: { origin }, crypto: webcrypto, localStorage, fetch: fetchImpl };
  const runtime = createMobilePrivateStateRuntime({
    window: win,
    principalAccess: { getRawFetch: () => fetchImpl },
    scopeFactory: createPrivateStateScope,
  });
  const lease = await runtime.prepare();
  assert.ok(lease, 'the phone model request uses a lease prepared by the actual private-state scope runtime');
  const state = {
    modelPicker: { loaded: false, requestSeq: 0, models: [], error: '', loading: false, open: true, mode: 'memda', sessionId: 'phone-memda-session', view: null, controller: null },
    sessions: [{ id: 'phone-memda-session', agent: 'memda' }],
  };
  const context = Object.assign(loadPagedClient({ AbortController }), {
    AbortController,
    URL,
    window: win,
    state,
    mobilePrivateLease: lease,
    mobilePrivateStateRuntime: runtime,
    privateLeaseCurrent: (candidate) => candidate === lease && runtime.isCurrent(candidate),
    findSession: (id) => state.sessions.find((item) => item.id === id),
    isMemdaCodingSession: (card) => card?.agent === 'memda',
    phoneModelRequestControllers: new Set(),
    renderModelPickerSheet() {},
    handleMobileAuthError: (err) => handled.push(err),
    normalizeMemdaPhoneModels: (rows) => rows,
    api: async () => ({ models: [{ id: 'fallback' }] }),
    handled,
  });
  vm.runInNewContext(`${currentSource}\n${viewSource}\n${loadSource}\nthis.capture = captureMemdaModelView; this.loadMemdaPhoneModels = loadMemdaPhoneModels;`, context, { filename: 'm/app.js#loadMemdaPhoneModels' });
  state.modelPicker.view = context.capture('phone-memda-session');
  assert.ok(state.modelPicker.view, 'the original view capture accepts the prepared private lease and real session');
  return { context, runtime, handled, attempts };
}

test('a non-JSON 401 from the phone catalog load reaches handleMobileAuthError with no payload', async () => {
  const { context: ctx, runtime, handled } = await phoneCatalogLoad(401, '<html>Unauthorized</html>');
  try {
    await ctx.loadMemdaPhoneModels(true);
    assert.equal(handled.length, 1);
    assert.equal(handled[0].status, 401);
    assert.equal(handled[0].payload, undefined);
  } finally {
    runtime.invalidate();
  }
});

test('a JSON 401 still reaches it, a 404 falls back, and a transport failure (no status) does not', async () => {
  const { context: json, runtime: jsonRuntime, handled: jsonHandled } = await phoneCatalogLoad(401, JSON.stringify({ error: 'unauthorized', auth_error: 'token_revoked' }));
  try {
    await json.loadMemdaPhoneModels(true);
    assert.equal(jsonHandled.length, 1);
  } finally {
    jsonRuntime.invalidate();
  }
  const { context: missing, runtime: missingRuntime, handled: missingHandled } = await phoneCatalogLoad(404, JSON.stringify({ error: 'not_found' }));
  try {
    await assert.doesNotReject(missing.loadMemdaPhoneModels(true));
    assert.equal(missingHandled.length, 0, 'a 404 is the fallback path, not an auth error');
    assert.equal(missing.state.modelPicker.loaded, true, 'the real view and verified lease allow the fallback result to load');
  } finally {
    missingRuntime.invalidate();
  }
  const { context: transport, runtime: transportRuntime, handled: transportHandled, attempts } = await phoneCatalogLoad(0, '', { transportFailure: true });
  try {
    await transport.loadMemdaPhoneModels(true);
    assert.equal(attempts.catalog, 1, 'the catalog request reached the controlled fetch before its transport rejected');
    assert.equal(transportHandled.length, 0, 'an actual thrown transport error has no HTTP status and does not invoke auth handling');
    assert.match(transport.state.modelPicker.error, /catalog transport offline/);
  } finally {
    transportRuntime.invalidate();
  }
});

// Phone: search text, the tools_unverified label, and the hidden-count line.
function phonePicker() {
  const appSource = fs.readFileSync(path.resolve(__dirname, '../public/m/app.js'), 'utf8');
  const names = ['memdaModelSearchText', 'memdaModelCountLine', 'normalizeMemdaPhoneModels'];
  const body = names.map((n) => extractFunctionSource(appSource, n, { kind: 'function' }).text).join('\n');
  const ctx = {
    providerKey: (v) => String(v || ''),
    providerLabel: (v) => String(v || ''),
    modelDisplayLabel: (v) => String(v || ''),
    memdaModelProviderSort: () => 0,
  };
  vm.runInNewContext(`${body}\n${names.map((n) => `this.${n} = ${n};`).join(' ')}`, ctx, { filename: 'm/app.js#picker' });
  return ctx;
}

test('phone: "deepseek" finds a Fireworks-hosted model and tools_unverified stays selectable with its label', () => {
  const rows = phonePicker().normalizeMemdaPhoneModels([{
    model_id: 'deepseek-v4-pro',
    display_name: 'DeepSeek V4 Pro',
    provider_type: 'deepseek',
    selectable: true,
    coding_capable: false,
    coding_reason: 'tools_unverified',
    routes: [{ model_id: 'accounts/fireworks/models/deepseek-v4-pro', provider_name: 'Fireworks (Portkey)' }],
  }]);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].search.includes('deepseek'));
  assert.ok(rows[0].search.includes('fireworks (portkey)'));
  assert.equal(rows[0].reason, 'tools unverified');
});

test('phone: the count line reads from counts and drops the hidden part at zero', () => {
  const { memdaModelCountLine } = phonePicker();
  assert.equal(memdaModelCountLine({ models: 3, hidden_non_chat: 2 }, 9), '3 models \u00b7 2 non-chat hidden');
  assert.equal(memdaModelCountLine({ models: 3, hidden_non_chat: 0 }, 9), '3 models');
  assert.equal(memdaModelCountLine(null, 4), '4 models');
});

// Paged routes are read only through the shared loaders.
const PAGED_ROUTE_RE = /\/api\/models\/(registry|pricing|facts|coding-catalog)/;
const PAGED_LOADER_CALL_RE = /(fetchAllModelPages|fetchModelsByIds|requestMemdaAllPages)\(/;
const PAGED_LOADER_FILES = ['public/js/app/models-paged-client.js', 'lib/memda-paged-read.js'];
// Exact `file: substring` pairs: scoped or non-list uses that exist today.
const PAGED_ROUTE_ALLOWED = [
  // the POST that registers one discovered model, not a list read
  ['public/js/app/models-providers.js', "fetch('/api/models/registry?token=' + state.token, {"],
  // the POST that adds one manual model to an integration (Model Catalog "Add model")
  ['public/js/app/models-makers.js', "_modelsMakersJson('/api/models/registry', {"],
  // comments that name the endpoint
  ['public/index.html', 'The served /api/models/pricing endpoint is authoritative'],
  ['lib/model-overview-brain-fallback.js', 'fallback for GET /api/models/facts'],
];

function findPagedRouteBypasses(rel, text) {
  if (PAGED_LOADER_FILES.includes(rel)) return [];
  const found = [];
  text.split('\n').forEach((line, index) => {
    if (!PAGED_ROUTE_RE.test(line) || PAGED_LOADER_CALL_RE.test(line)) return;
    if (PAGED_ROUTE_ALLOWED.some(([file, substring]) => file === rel && line.includes(substring))) return;
    found.push(`${rel}:${index + 1}: ${line.trim()}`);
  });
  return found;
}

function collectPagedRouteSources(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|html)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(root, 'public'));
  walk(path.join(root, 'lib'));
  files.push(path.join(root, 'server.js'));
  const members = new Set();
  const { ownerForEntry } = require('../../../tools/split-file/browser-consumer-roles');
  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8');
    if (!code.startsWith('// @split-classic-entry')) continue;
    const owner = ownerForEntry(file, { projectRoot: root, code });
    for (const member of owner.manifest.sourceMembers) {
      const physical = path.resolve(owner.root, member);
      assert.equal(members.has(physical), false, `duplicate paged-route source owner: ${member}`);
      members.add(physical);
    }
  }
  return files.filter(file => !members.has(file));
}

test('no code reads a paged catalog route outside the shared loaders', () => {
  const synthetic = findPagedRouteBypasses('public/js/synthetic.js', "fetch('/api/models/registry?token=' + state.token).then(r => r.json())");
  assert.equal(synthetic.length, 1, 'a raw fetch of a paged route is reported');
  assert.equal(findPagedRouteBypasses('public/js/app/models-providers/parts/unclaimed.js',
    "fetch('/api/models/registry?token=' + state.token, {").length, 1,
  'an unclaimed physical file does not inherit the original program allowance');
  assert.equal(findPagedRouteBypasses('public/js/synthetic.js', "fetchAllModelPages('/api/models/registry')").length, 0);
  const root = path.resolve(__dirname, '..');
  const bypasses = [];
  for (const file of collectPagedRouteSources(root)) {
    bypasses.push(...findPagedRouteBypasses(path.relative(root, file), readFrontendSource(file)));
  }
  assert.deepEqual(bypasses, []);
  for (const [file, substring] of PAGED_ROUTE_ALLOWED) {
    assert.ok(readFrontendSource(path.join(root, file)).includes(substring), `stale allow-list entry ${file}`);
  }
});

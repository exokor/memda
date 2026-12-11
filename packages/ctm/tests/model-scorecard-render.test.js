'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

test('model scorecard benchmark renderer shows trust, CI, and provenance', async () => {
  const html = readFrontendSource('js/app/models-tab.js'); // inspection only
  const start = html.indexOf('function _qualityZoneColor');
  const end = html.indexOf('function renderPromotionLog', start);
  assert.ok(start > 0 && end > start, 'scorecard renderer source should be extractable');

  let expandBenchmark = null;
  let rangeReloaded = false;
  const detailCell = { innerHTML: '', textContent: '' };
  const detailRow = {
    style: { display: 'none' },
    querySelector: () => detailCell,
  };
  const benchmarkRow = {
    dataset: { benchIdx: '0' },
    addEventListener: (_event, callback) => { expandBenchmark = callback; },
  };
  let selectAllRange = null;
  const allRangeButton = {
    dataset: { scDays: 'all' },
    addEventListener: (_event, callback) => { selectAllRange = callback; },
  };
  const el = {
    innerHTML: '',
    querySelectorAll: (selector) => {
      if (selector === '[data-bench-idx]') return [benchmarkRow];
      if (selector === '[data-sc-days]') return [allRangeButton];
      return [];
    },
    querySelector: (selector) => selector === '[data-bench-detail="0"]' ? detailRow : null,
  };
  const context = {
    document: { getElementById: () => el },
    DOMPurify: { sanitize: (value) => value },
    _scorecardDays: 30,
    state: { token: 'test-token' },
    fetch: () => Promise.reject(new Error('fetch should not run for benchmark-only render')),
    escHtml,
    console,
  };
  context.showModelsPanel = () => { rangeReloaded = true; };
  context._scorecardRangeLabel = (value) => value === 'all' ? 'All' : String(parseInt(value, 10) || 7) + 'd';
  context._setScorecardRange = (value) => {
    context._scorecardDays = value === 'all' ? 'all' : (parseInt(value, 10) || 7);
    context.showModelsPanel();
  };
  const fixtures = { ...context };
  context.localStorage = { getItem: () => null };
  runFrontendProgram(await captureFrontendProgram('js/app/models-tab.js'), context);
  Object.assign(context, fixtures); // install the original unit collaborators after full initialization

  context.renderScorecardDashboard([], [], [{
    provider: 'openai',
    model: 'gpt-fixture',
    avg_score: 0.75,
    trusted_avg_score: 0.82,
    score_confidence_low: 0.70,
    score_confidence_high: 0.86,
    trusted_score_confidence_low: 0.72,
    trusted_score_confidence_high: 0.92,
    total_evals: 12,
    successful_evals: 12,
    trusted_evals: 10,
    min_trusted_evals: 10,
    trust_status: 'trusted',
    sample_count: 10,
    errors: 0,
    avg_latency_ms: 1200,
    avg_tok_per_sec: 40,
    dataset_versions: ['humaneval-plus:evalplus-master'],
    scorer_versions: ['eval-scorer-v1'],
    evaluator_versions: ['adapter-v1'],
    scoring_methods: ['executable-tests'],
    artifact_count: 2,
    last_eval_at: '2026-04-29T10:00:00Z',
    categories: { codeGen: 0.9, toolUse: 0.6, planning: 0.7, efficiency: 0.8 },
    dimensions: {
      correctness: 0.9,
      codeQuality: 0.8,
      diffAccuracy: 0.9,
      partialProgress: 0.8,
      toolEfficiency: 0.6,
      contextManagement: 0.6,
      errorHandling: 0.6,
      planQuality: 0.7,
      turnEconomy: 0.7,
      iterativeRefinement: 0.7,
      costEfficiency: 0.8,
    },
  }], null);

  assert.match(el.innerHTML, /Benchmark Evaluations/);
  assert.match(el.innerHTML, /data-sc-days="all"/);
  assert.match(el.innerHTML, />All<\/button>/);
  assert.match(el.innerHTML, /Trust coverage:/);
  assert.match(el.innerHTML, /TRUSTED/);
  assert.match(el.innerHTML, /10\/10 trusted/);
  assert.match(el.innerHTML, /0\.72-0\.92/);
  assert.match(el.innerHTML, /gpt-fixture/);
  assert.equal(typeof expandBenchmark, 'function');

  expandBenchmark();
  assert.match(detailCell.innerHTML, /Score Source/);
  assert.match(detailCell.innerHTML, /trusted mean/);
  assert.match(detailCell.innerHTML, /humaneval-plus:evalplus-master/);
  assert.match(detailCell.innerHTML, /eval-scorer-v1/);
  assert.match(detailCell.innerHTML, /executable-tests/);
  assert.match(detailCell.innerHTML, /adapter-v1/);

  assert.equal(typeof selectAllRange, 'function');
  selectAllRange();
  assert.equal(context._scorecardDays, 'all');
  assert.equal(rangeReloaded, true);
});

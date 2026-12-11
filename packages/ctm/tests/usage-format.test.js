'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../public/js/usage-format.js');

const T = (v, o) => F.formatMoney(v, o);

test('table precision', () => {
  assert.equal(T('2.2200216').text, '$2.22');
  assert.equal(T('26.05').text, '$26.05');
  assert.equal(T('1234.5').text, '$1,234.50');
  assert.equal(T('0').text, '$0.00');
  const small = T('0.004');
  assert.equal(small.text, '<$0.01');
  assert.equal(small.sub, true);
  assert.match(small.title, /0\.004/);
  const edge = T('0.005');
  assert.equal(edge.text, '$0.01');
  assert.equal(edge.sub, false);
  assert.equal(T('-0.004').text, '-<$0.01');
});

test('call precision', () => {
  assert.equal(T('0.07', { precision: 'call' }).text, '$0.0700');
  assert.equal(T('0.00004', { precision: 'call' }).text, '<$0.0001');
  assert.equal(T('0.00005', { precision: 'call' }).text, '$0.0001');
  assert.equal(T('0', { precision: 'call' }).text, '$0.0000');
});

test('title is the exact decimal', () => {
  assert.equal(T('2.2200216').title, '$2.2200216 USD exact');
});

test('missing or non-decimal values', () => {
  for (const v of [null, undefined, '', 'abc']) {
    const r = T(v);
    assert.equal(r.text, '—');
    assert.equal(r.title, 'no amount');
    assert.equal(r.sub, false);
  }
});

test('other currencies', () => {
  const eur = T('1.5', { currency: 'EUR' });
  assert.match(eur.text, /1\.50/);
  assert.match(eur.text, /€/);
  assert.equal(T('1.5', { currency: 'ZZZ' }).text, '1.5 ZZZ');
});

test('huge amounts keep the exact string', () => {
  assert.equal(T('123456789012345678901').text, '123456789012345678901');
  assert.match(F.moneyHtml('123456789012345678901'), />123456789012345678901 USD<\/span>/);
});

test('moneyHtml escapes the title and text', () => {
  const html = F.moneyHtml('1.5', { currency: '<b>' });
  assert.ok(!html.includes('<b>'));
  assert.match(F.moneyHtml('0.004'), /class="money money-sub"/);
  assert.match(F.moneyHtml('2.2200216'), /^<span class="money" title="\$2\.2200216 USD exact" aria-label="Exact amount \$2\.2200216 USD">\$2\.22<\/span>$/);
  assert.match(F.moneyHtml('2.2200216'), /aria-label="Exact amount \$2\.2200216 USD"/);
  assert.match(F.moneyHtml('2.2200216'), /class="money"[^>]*>\$2\.22<\/span>/);
});

test('formatCount and formatWhen', () => {
  assert.equal(F.formatCount(1234567), '1,234,567');
  assert.equal(F.formatCount(null), '—');
  assert.equal(F.formatCount(NaN), '—');
  const w = F.formatWhen(Date.UTC(2026, 9, 9, 20, 19));
  assert.ok(w.date.length > 0 && w.clock.length > 0);
  assert.deepEqual(F.formatWhen(null), { date: '—', clock: '' });
});

test('source lint: usage views format money only through usage-format', () => {
  const dir = path.join(__dirname, '..', 'public', 'js');
  const session = fs.readFileSync(path.join(dir, 'session-usage-view.js'), 'utf8');
  const reporting = fs.readFileSync(path.join(dir, 'usage-reporting-view.js'), 'utf8');
  const count = (s, needle) => s.split(needle).length - 1;
  for (const src of [session, reporting]) {
    assert.equal(count(src, "'$' +"), 0);
    assert.equal(count(src, '"$" +'), 0);
    assert.ok(!/function (money|moneyDecimal|componentMoney)\(/.test(src));
  }
  assert.equal(count(session, '.toFixed('), 0, 'the schema-3 view formats every number through usage-format');
  assert.equal(count(reporting, '.toFixed('), 0);
});

const reportingView = require('../public/js/usage-reporting-view');
function reportingHarness() {
  const nodes = new Map();
  for (const name of ['budget-form', 'budget-status', 'budget-reports', 'export-status', 'export-prompt-text', 'import-status', 'usage-import']) {
    nodes.set('#' + name, { innerHTML: '', textContent: '', checked: false, addEventListener() {}, reset() {} });
  }
  nodes.get('#budget-form').values = { name: 'Model estimate', amount: '2', scope: 'model', model: 'exact-served-model',
    period: 'month', timezone: 'UTC', budgetId: '', version: '', expectedVersion: '' };
  return { nodes, root: { querySelector(selector) { return nodes.get(selector); }, querySelectorAll() { return []; } } };
}
function reportingReply(body) { return { ok: true, status: 200, json: async () => body }; }

test('reporting form exposes current exact-model targets, explicit overview opt-in and legacy import boundary', () => {
  const html = reportingView.renderReportingForm('UTC');
  assert.match(html, /value="session">Selected session/); assert.match(html, /value="model">Exact model/);
  assert.doesNotMatch(html, /value="prompt_tree"/);
  assert.match(html, /id="export-prompt-text" type="checkbox">/);
  assert.doesNotMatch(html, /id="export-prompt-text"[^>]*checked/);
  assert.match(html, /Legacy evidence import/); assert.match(html, /do not populate the current usage ledger/);
  assert.match(reportingView.prepareImport({ evidence_kind: 'session_usage_ledger', schema_version: 3, calls: [] }, 'ctm-one').error, /read-only evidence/);
  assert.match(reportingView.renderBudgetReport({ target: { name: 'Old target', budget_id: 'old' }, status: 'unsupported', reason: 'unsupported_ledger_cost_basis' }), /Update its scope and estimate basis/);
});

test('CLI export links use current session ledger endpoint, omit text by default and never create legacy snapshots', async () => {
  const h = reportingHarness(), requests = [];
  const controller = reportingView.createReportingController({ root: h.root, fetcher: async (url, options) => {
    requests.push({ url, options }); return reportingReply({ result: { targets: [] } });
  } });
  await controller.load({ sessionId: 'ctm-one', owner: 'ctm', priceView: 'latest_recorded' });
  await controller.exportEvidence('json');
  assert.match(h.nodes.get('#export-status').innerHTML, /\/api\/sessions\/ctm-one\/usage\/export\?format=json&amp;include_prompt_text=0/);
  assert.match(h.nodes.get('#export-status').innerHTML, /Prompt text excluded/);
  h.nodes.get('#export-prompt-text').checked = true;
  await controller.exportEvidence('csv');
  assert.match(h.nodes.get('#export-status').innerHTML, /include_prompt_text=1/);
  assert.equal(requests.some((request) => request.options && request.options.method === 'POST'), false);
  await controller.load({ sessionId: 'ctm-two' });
  assert.equal(h.nodes.get('#export-status').innerHTML, '', 'old-session download is removed immediately');
  assert.equal(h.nodes.get('#export-prompt-text').checked, false);
});

test('new observational model targets keep owning session and durable version CAS with current estimate basis', async () => {
  const h = reportingHarness(), writes = [], previousFormData = global.FormData;
  global.FormData = class { constructor(form) { this.form = form; } get(key) { return this.form.values[key]; } };
  const controller = reportingView.createReportingController({ root: h.root, uuid: () => 'new-target', fetcher: async (_url, options) => {
    if (options && options.method === 'POST') writes.push(JSON.parse(options.body));
    return reportingReply({ result: { targets: [] } });
  } });
  try {
    await controller.load({ sessionId: 'ctm-one', priceView: 'original_estimate', billingBasis: 'api_equivalent_estimate' });
    await controller.save(h.nodes.get('#budget-form'));
    const saved = writes[0].args;
    assert.equal(saved[0].cost_basis, 'model_estimate'); assert.equal(saved[0].price_view, 'latest_recorded');
    assert.equal(saved[0].scope_kind, 'model'); assert.equal(saved[0].scope_identity, 'exact-served-model');
    assert.equal(saved[0].session_id, 'ctm-one'); assert.deepEqual(saved[1], { expectedVersion: 0 });
  } finally { global.FormData = previousFormData; }
});

test('reporting late JSON never paints a previous session report', async () => {
  const h = reportingHarness(); let release, decoding;
  const body = new Promise((resolve) => { release = resolve; }), started = new Promise((resolve) => { decoding = resolve; });
  const controller = reportingView.createReportingController({ root: h.root, fetcher: async (url) => {
    if (url.includes('/budget-report?')) return { ok: true, status: 200, json: () => { decoding(); return body; } };
    const query = new URL('http://test' + url), args = JSON.parse(query.searchParams.get('args'));
    return reportingReply({ result: { targets: args[0].sessionId === 'old' ? [{ budget_id: 'old-budget', name: 'Old report' }] : [] } });
  } });
  const old = controller.load({ sessionId: 'old' }); await started;
  await controller.load({ sessionId: 'new' });
  release({ target: { name: 'OLD SESSION SECRET', budget_id: 'old-budget' }, report: { currency: 'USD', known_spend: '1' } }); await old;
  assert.equal(controller.state.sessionId, 'new');
  assert.doesNotMatch(h.nodes.get('#budget-reports').innerHTML, /OLD SESSION SECRET/);
});

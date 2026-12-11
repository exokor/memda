'use strict';

// The "Delegated Workers" group grows a DeepSeek Harness (dsh) row, and that row offers ROUTED
// routes ONLY. CTM cannot pin the model of dsh's own sub-agent tool, so a dsh lead never runs a
// native worker -- the shared select's empty "Vendor default" option is exactly the answer that must
// not exist for it. What this file pins:
//
//   1. the group renders a `data-delegate-lead-row="dsh"` row labelled "DeepSeek Harness leads:";
//   2. its own picker (`data-delegate-lead-picker="dsh"`) has NO enabled native/vendor option --
//      the empty value is a DISABLED explanation, every selectable option is a routed route, and the
//      reason travels with the control (title);
//   3. a stored routed `default:dsh` pick is what the picker shows, and choosing a route writes that
//      ONE scope (`default:dsh`) -- the shared select and its two writes are untouched;
//   4. claude/codex rows and the shared select read exactly what they read before dsh existed.
//
// Complete captured programs preserve the helper isolation of delegated-workers-ui.test.js.
// The DOMPurify allowlist is pinned at the END of this file, the same
// source-then-self-consistency way: every data-* attribute the group emits must be in the
// sanitize call's ADD_ATTR, or the browser would strip the row's anchor.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');

const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');
const modelsTabSource = readFrontendSource('js/app/models-tab.js'); // Static assertions only.
let modelsTabProgram;
let pagedProgram;
// The "New Claude sessions start with" card is its own client module (loaded by
// index.html before the models tab); the tab only appends its markup, so the module is captured and
// run here too, exactly as the page loads it.
let leadUiProgram;
before(async () => {
  [modelsTabProgram, pagedProgram, leadUiProgram] = await Promise.all([
    captureFrontendProgram('js/app/models-tab.js'),
    captureFrontendProgram('js/app/models-paged-client.js'),
    captureFrontendProgram('js/lead-default-model-ui.js'),
  ]);
});

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function loadDelegatedWorkerHelpers() {
  // Retained source assertions; execution below always uses the complete captured program.
  const start = modelsTabSource.indexOf('var _DELEGATE_LEAD_AGENTS');
  const end = modelsTabSource.indexOf('async function installCodingAgentHooks', start);
  assert.notEqual(start, -1, '_DELEGATE_LEAD_AGENTS must exist in models-tab.js');
  assert.notEqual(end, -1, 'slice must end before installCodingAgentHooks');
  const helpers = {
    escHtml,
    _modelsFindModelById(models, id) {
      if (!id) return null;
      return (models || []).find((m) => m && m.id === id) || null;
    },
    _modelsProviderEnabled(provider) {
      provider = provider || {};
      if (provider.enabled === false || provider.enabled === 0 || provider.disabled === true) return false;
      if (String(provider.status || '').toLowerCase() === 'inactive') return false;
      return true;
    },
    _modelsProviderType(provider) {
      provider = provider || {};
      return String(provider.type || provider.provider_type || provider.providerType || '').toLowerCase();
    },
    _providerTypeName(type) {
      return String(type || '').replace(/-/g, ' ');
    },
    _modelsCodingAgentMeta(label, value) {
      return '<div><div>' + escHtml(label) + '</div><div>' + escHtml(value || '-') + '</div></div>';
    },
    _modelsCodingAgentStatusPill(agentStatus) {
      return '<span class="pill">' + escHtml(agentStatus.label) + '</span>';
    },
    _modelsCodingAgentPresets() {
      return [
        { id: 'claude-code', cli: 'claude', name: 'Claude Code' },
        { id: 'codex', cli: 'codex', name: 'Codex' },
      ];
    },
    _timeAgo(dateStr) {
      return 'just now (' + dateStr + ')';
    },
  };
  // The control's paint path is DOM-backed like every other Models-tab control, so the
  // vm carries the two elements by id the way a rendered card would. `document.addEventListener` is
  // deliberately absent: the section's one delegated click listener is installed by the real page, not
  // by this stub, so a stray listener can never hide behind the test.
  const elements = new Map();
  const elementById = (id) => {
    if (!elements.has(id)) elements.set(id, { id, textContent: '', style: {}, disabled: false });
    return elements.get(id);
  };
  const context = {
    localStorage: { getItem() { return null; } },
    document: {
      getElementById: (id) => (id === 'models-lead-default-open' || id === 'models-lead-default-error' ? elementById(id) : null),
      createElement: (tag) => ({ tagName: String(tag).toUpperCase(), className: '', textContent: '' }),
    },
    elements,
  };
  runFrontendProgram(modelsTabProgram, context);
  runFrontendProgram(pagedProgram, context);
  runFrontendProgram(leadUiProgram, context);
  Object.assign(context, helpers);
  context.state = { token: 'test-token' };
  context._modelsApiUrl = (pathname) => pathname + (pathname.indexOf('?') >= 0 ? '&' : '?') + 'token=test-token';
  return context;
}

const PROVIDERS = [
  { id: 'prov-anthropic-1', name: 'Anthropic Direct', type: 'anthropic', enabled: true },
  { id: 'prov-zai-1', name: 'Z.ai', type: 'zai', enabled: true, upstream_apis: ['anthropic-messages', 'openai-chat'] },
];

const MODELS = [
  { id: 'reg-1', provider_id: 'prov-anthropic-1', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', enabled: true },
  { id: 'reg-2', provider_id: 'prov-zai-1', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: true },
];

const VENDOR_CLAUDE = { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' };
const VENDOR_CODEX = { lane: 'native', model: 'gpt-5.6-terra', route_id: '', identity_id: '', display: '', source: 'vendor' };
const routedDefault = (model, routeId, display, source = 'default') => ({ lane: 'routed', model, route_id: routeId, identity_id: '', display, source });

// The exact `<div data-delegate-lead-row="...">…</div>` of one lead row.
function leadRow(html, agent) {
  const at = html.indexOf('data-delegate-lead-row="' + agent + '"');
  assert.notEqual(at, -1, 'no row for ' + agent + ' in ' + html);
  const open = html.lastIndexOf('<div', at);
  const close = html.indexOf('</div>', at);
  return html.slice(open, close + 6);
}

test('the group renders a DeepSeek Harness lead row beside Claude and Codex, and dsh is a lead agent', () => {
  const ctx = loadDelegatedWorkerHelpers();
  assert.deepEqual(Array.from(ctx._DELEGATE_LEAD_AGENTS), ['claude', 'codex', 'dsh'], 'dsh joins the lead list, last');
  assert.equal(ctx._delegateLeadAgentLabel('dsh'), 'DeepSeek Harness');
  assert.equal(ctx._delegateLeadIsRoutedOnly('dsh'), true);
  for (const agent of ['claude', 'codex']) assert.equal(ctx._delegateLeadIsRoutedOnly(agent), false, agent);

  const html = ctx._delegatedWorkersGroupMarkup(PROVIDERS, MODELS, {
    proxy: { running: true, health: { ok: true, routes: 2 } },
    skills: null,
    prefs: { claude: VENDOR_CLAUDE, codex: VENDOR_CODEX, dsh: routedDefault('glm-5.2', 'prov-zai-1', 'GLM-5.2') },
    loadedAt: Date.parse('2026-10-30T00:00:00Z'),
  });
  assert.match(html, /data-delegate-lead-row="claude"/);
  assert.match(html, /data-delegate-lead-row="codex"/);
  assert.match(html, /data-delegate-lead-row="dsh"/);
  assert.match(html, /DeepSeek Harness leads:/);
  // The shared select is still the ONLY element the existing render spec's `select[data-delegated-
  // worker-route]` locator may match (strict mode) -- the dsh row uses its own attribute.
  assert.equal((html.match(/data-delegated-worker-route[\s>]/g) || []).length, 1);
  assert.equal((html.match(/data-delegate-lead-picker=/g) || []).length, 1);
});

test('the DeepSeek Harness picker offers routed routes only -- no vendor/native option exists at all', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._delegatedWorkerEffectiveLinesMarkup(PROVIDERS, {
    claude: VENDOR_CLAUDE, codex: VENDOR_CODEX, dsh: routedDefault('glm-5.2', 'prov-zai-1', 'GLM-5.2'),
  }, MODELS);
  const row = leadRow(html, 'dsh');

  // Every option in the dsh row: exactly one empty value, and it is DISABLED (an explanation, not a
  // choice); every other option names a routed route and is selectable.
  const options = Array.from(row.matchAll(/<option\b[^>]*>/g)).map((m) => m[0]);
  assert.ok(options.length >= 2, 'the dsh picker lists the routed routes: ' + row);
  const empty = options.filter((o) => /value=""/.test(o));
  assert.equal(empty.length, 1, 'exactly one empty-valued option: ' + row);
  assert.match(empty[0], /disabled/, 'the empty value must not be selectable -- it means "vendor default" for a native lead');
  assert.match(row, /<option value="" disabled( selected)?>Routed worker only<\/option>/);
  for (const option of options) {
    if (/value=""/.test(option)) continue;
    assert.match(option, /value="prov-[a-z0-9-]+\|reg-[0-9]+"/, 'a selectable option is a routed route: ' + option);
  }
  // Nothing anywhere in the row names the vendor/native answer, and the reason travels with
  // the control.
  assert.doesNotMatch(row, /Vendor default/);
  assert.match(row, /data-delegate-lead-picker="dsh"/);
  assert.match(row, /routed workers only/);
  // The stored routed pick is the selection.
  assert.match(row, /<option value="prov-zai-1\|reg-2" selected>Z\.ai · glm-5\.2<\/option>/);

  // Nothing stored: the disabled placeholder is the shown value, and the reason is still on the
  // control. The vendor rung a native lead would fall through to is never displayed for dsh.
  const emptyHtml = ctx._delegatedWorkerEffectiveLinesMarkup(PROVIDERS, { claude: VENDOR_CLAUDE, codex: VENDOR_CODEX }, MODELS);
  const emptyRow = leadRow(emptyHtml, 'dsh');
  assert.match(emptyRow, /<option value="" disabled selected>Routed worker only<\/option>/);
  assert.doesNotMatch(emptyRow, /Vendor default/);
  assert.match(emptyRow, /title="A DeepSeek Harness lead delegates through routed workers only/);
});

test('the Claude and Codex rows are unchanged -- they still name their native answer and have no picker', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._delegatedWorkerEffectiveLinesMarkup(PROVIDERS, {
    claude: routedDefault('glm-5.2', 'prov-zai-1', 'GLM-5.2'), codex: VENDOR_CODEX,
  }, MODELS);
  assert.match(html, /Claude leads: Default · Z\.ai · GLM-5\.2/);
  assert.match(html, /Codex leads: Vendor default · gpt-5\.6-terra/);
  assert.doesNotMatch(leadRow(html, 'claude'), /<select/);
  assert.doesNotMatch(leadRow(html, 'codex'), /<select/);

  // _delegatedWorkerDefaultRouteLabel (the per-card meta row): a routed-only lead never names a
  // native model, and its stored routed pick is named when there is one.
  const prefs = { claude: VENDOR_CLAUDE, codex: VENDOR_CODEX, dsh: routedDefault('glm-5.2', 'prov-zai-1', 'GLM-5.2') };
  assert.equal(ctx._delegatedWorkerDefaultRouteLabel(PROVIDERS, MODELS, prefs, 'dsh'), 'Default · Z.ai · GLM-5.2');
  assert.equal(ctx._delegatedWorkerDefaultRouteLabel(PROVIDERS, MODELS, { claude: VENDOR_CLAUDE }, 'dsh'), 'Routed workers only');
  assert.equal(ctx._delegatedWorkerDefaultRouteLabel(PROVIDERS, MODELS, prefs, 'gemini'), '-');
});

test('choosing a route in the DeepSeek Harness picker writes default:dsh only; the shared select is untouched', async () => {
  const ctx = loadDelegatedWorkerHelpers();

  // The dsh picker's own write: exactly one scope, routed, on the provider row that serves a worker
  // harness (claude/codex) -- a dsh lead's worker IS one of those.
  const dshWrite = ctx._delegatedWorkerDefaultWrites(MODELS[1], PROVIDERS[1], ['dsh']);
  assert.deepEqual(JSON.parse(JSON.stringify(dshWrite)), [{
    method: 'PUT',
    scope_key: 'default:dsh',
    body: { scope_key: 'default:dsh', lane: 'routed', model: 'glm-5.2', identity_id: '', route_id: 'prov-zai-1', display: 'GLM-5.2' },
  }]);
  const calls = [];
  ctx.fetch = async (url, init) => { calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, json: async () => ({}) }; };
  await ctx._saveDelegateDefaults(MODELS[1], PROVIDERS[1], ['dsh']);
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [['PUT', '/api/models/delegate-prefs?token=test-token']]);
  assert.equal(calls[0].body.scope_key, 'default:dsh');
  calls.length = 0;
  await ctx._saveDelegateDefaults(null, null, ['dsh']);
  assert.deepEqual(calls.map((c) => c.url), ['/api/models/delegate-prefs/default%3Adsh?token=test-token']);

  // The shared select's contract is unchanged: two scopes, no dsh, and dsh is never a servable
  // worker harness.
  assert.deepEqual(
    Array.from(ctx._delegatedWorkerDefaultWrites(MODELS[1], PROVIDERS[1]), (w) => `${w.method} ${w.scope_key}`),
    ['PUT default:claude', 'PUT default:codex']);
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents(PROVIDERS[1])), ['claude', 'codex']);
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents(null)), ['claude', 'codex'], 'a row without upstream_apis still serves the two workers, never dsh');
  // A dsh-only routed default does not drive the shared select's value (that select writes the two
  // native scopes), so it must not be what the select shows as "the" default.
  assert.equal(ctx._delegatedWorkerResolvedRoute({ dsh: routedDefault('glm-5.2', 'prov-zai-1', 'GLM-5.2') }, MODELS).modelRegistryId, '');
  assert.equal(ctx._delegatedWorkerResolvedRoute({ dsh: null, claude: VENDOR_CLAUDE, codex: VENDOR_CODEX }, MODELS).unset, true);
});

test('the no-argument prefs read is still the two native scopes; the group asks for all three rows', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  const urls = [];
  ctx.fetch = async (url) => { urls.push(url); return { ok: true, status: 200, json: async () => ({ effective: VENDOR_CLAUDE }) }; };
  const two = await ctx._fetchDelegatePrefs();
  assert.deepEqual(urls.sort(), ['/api/models/delegate-prefs?agent=claude&token=test-token', '/api/models/delegate-prefs?agent=codex&token=test-token']);
  assert.deepEqual(Object.keys(two).sort(), ['claude', 'codex']);
  urls.length = 0;
  await ctx._fetchDelegatePrefs(Array.from(ctx._DELEGATE_LEAD_AGENTS));
  assert.deepEqual(urls.sort(), [
    '/api/models/delegate-prefs?agent=claude&token=test-token',
    '/api/models/delegate-prefs?agent=codex&token=test-token',
    '/api/models/delegate-prefs?agent=dsh&token=test-token',
  ], 'the group reads the dsh row too -- default:dsh is a real scope in the store');
});

// The sanitize call's ADD_ATTR must carry the row's anchors, or DOMPurify would strip them in the
// browser (same source-then-self-consistency pattern as tests/delegated-workers-ui.test.js).
test('the render call\'s ADD_ATTR carries every data-* attribute the lead rows emit', () => {
  const start = modelsTabSource.indexOf('function renderModelsCodingAgentRoutes');
  assert.notEqual(start, -1);
  const sanitizeAt = modelsTabSource.indexOf('el.innerHTML = DOMPurify.sanitize(h, {', start);
  assert.notEqual(sanitizeAt, -1);
  const sanitizeCall = modelsTabSource.slice(sanitizeAt, modelsTabSource.indexOf('});', sanitizeAt) + 3);
  const addAttr = /ADD_ATTR:\s*\[([^\]]*)\]/.exec(sanitizeCall)[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.ok(addAttr.includes('data-delegate-lead-row'), 'data-delegate-lead-row must be allowed');
  assert.ok(addAttr.includes('data-delegate-lead-picker'), 'data-delegate-lead-picker must be allowed');

  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._delegatedWorkersGroupMarkup(PROVIDERS, MODELS, {
    proxy: null, skills: null, prefs: { claude: VENDOR_CLAUDE, codex: VENDOR_CODEX, dsh: routedDefault('glm-5.2', 'prov-zai-1', 'GLM-5.2') }, loadedAt: Date.now(),
  });
  const emitted = new Set(Array.from(html.matchAll(/\s(data-[a-z-]+)=/g)).map((m) => m[1]));
  emitted.forEach((attr) => assert.ok(addAttr.includes(attr), attr + ' emitted by the group but missing from ADD_ATTR'));
  // The dsh picker is wired by the ONE change handler through its own attribute, so the markup and
  // the binding cannot drift apart.
  assert.match(modelsTabSource, /querySelectorAll\('\[data-delegated-worker-route\], \[data-delegate-lead-picker\]'\)/);
});

// ── "New Claude sessions start with" ────────────────────────────────────────────────
// The Settings control
// reads GET /api/models/lead-default (the stored CTM default, Claude Code's own default, the Claude
// rows) and writes PUT /api/models/lead-default { model } — null for the first ("Claude Code
// default") entry. The choice is the ONE model widget (no <select> lists models).
const LEAD_DEFAULT_STATUS = {
  ok: true,
  agent: 'claude',
  default: { model: 'opus-4-9', set_at: '2026-11-21T00:00:00.000Z' },
  cli_default: { value: 'sonnet', source: 'global' },
  options: [{ value: 'opus-4-9', label: 'Opus 4.9' }, { value: 'sonnet', label: 'Sonnet' }],
};

test('the control names the stored default, and its popover preselects that row', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  ctx.LeadDefaultModelUi._setStatus(LEAD_DEFAULT_STATUS);

  const html = ctx.LeadDefaultModelUi.groupMarkup();
  assert.match(html, /New Claude sessions start with/);
  assert.match(html, /Opus 4\.9/, 'the stored default is the shown value: ' + html);
  assert.doesNotMatch(html, /<select/, 'no <select> lists models');

  const tab = ctx.LeadDefaultModelUi.tab(LEAD_DEFAULT_STATUS);
  const loaded = await tab.loadRows();
  assert.equal(loaded.groups.length, 1);
  const rows = loaded.groups[0].rows;
  assert.equal(rows[0].label, 'Claude Code default (sonnet)', 'the first entry is the clear row');
  assert.deepEqual(Array.from(rows, (r) => r.data.value), [null, 'opus-4-9', 'sonnet']);
  const current = rows.filter((r) => r.current);
  assert.equal(current.length, 1, 'exactly one row is current');
  assert.equal(current[0].data.value, 'opus-4-9');
});

test('with no CTM default the first entry is current, and it is labelled after cli_default', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  const unset = { ok: true, agent: 'claude', default: null, cli_default: { value: 'sonnet' }, options: [{ value: 'opus-4-9', label: 'Opus 4.9' }] };

  const tab = ctx.LeadDefaultModelUi.tab(unset);
  const rows = (await tab.loadRows()).groups[0].rows;
  assert.equal(rows.filter((r) => r.current)[0].data.value, null, 'unset preselects the clear row');
  // A null cli_default is never invented: the label says "unknown".
  const unknown = await ctx.LeadDefaultModelUi
    .tab({ ok: true, default: null, cli_default: null, options: [] })
    .loadRows();
  assert.equal(unknown.groups[0].rows[0].label, 'Claude Code default (unknown)');
});

test('choosing a row PUTs its value; the first entry PUTs {model:null}', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  ctx.LeadDefaultModelUi._setStatus(LEAD_DEFAULT_STATUS);
  const calls = [];
  ctx.fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, default: { model: 'sonnet' } }) };
  };

  const tab = ctx.LeadDefaultModelUi.tab(LEAD_DEFAULT_STATUS);
  const chosen = await tab.onApply({ data: { value: 'sonnet' } });
  assert.equal(chosen.ok, true);
  assert.deepEqual(calls[0], { url: '/api/models/lead-default?token=test-token', method: 'PUT', body: { model: 'sonnet' } });

  await tab.onApply({ data: { value: null } });
  assert.deepEqual(calls[1].body, { model: null }, 'the clear row writes null, never ""');
  assert.equal(calls.length, 2);
});

test('a 400 refusal shows the server code, and nothing is stored', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  ctx.LeadDefaultModelUi._setStatus(LEAD_DEFAULT_STATUS);
  ctx.fetch = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, code: 'model_not_offered' }) });

  const tab = ctx.LeadDefaultModelUi.tab(LEAD_DEFAULT_STATUS);
  const verdict = await tab.onApply({ data: { value: 'not-a-real-model' } });
  assert.equal(verdict.ok, false);
  assert.match(verdict.message, /not offered/i);
  assert.match(verdict.message, /model_not_offered/, 'the refusal names the server code');
  // The card's own alert line is what the owner reads, and nothing was stored.
  assert.equal(ctx.elements.get('models-lead-default-error').textContent, verdict.message);
  assert.notEqual(ctx.elements.get('models-lead-default-error').style.display, 'none');
  assert.equal(ctx.LeadDefaultModelUi._statusValue().default.model, 'opus-4-9', 'a refused write never moves the stored default');
});

test('the read is the same machine-scoped URL the delegate reads use', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  const urls = [];
  ctx.fetch = async (url) => { urls.push(url); return { ok: true, status: 200, json: async () => LEAD_DEFAULT_STATUS }; };
  await ctx.LeadDefaultModelUi.read(true);
  assert.deepEqual(urls, ['/api/models/lead-default?token=test-token']);
  assert.equal(ctx.LeadDefaultModelUi._statusValue().default.model, 'opus-4-9');
});

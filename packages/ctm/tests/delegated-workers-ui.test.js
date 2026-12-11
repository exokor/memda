'use strict';

// unit coverage for the "Delegated Workers" group's pure builders in
// public/js/app/models-tab.js — the option-list builder, the select
// value<->{providerId,modelRegistryId} round-trip, and the default-route
// resolution that mirrors packages/agent/mcp-server.js's buildWorkerRoutesResult() so
// the client and memda_list_worker_routes agree on what "Default" means.
// Complete captured programs preserve the helper isolation of the route-groups and
// Portkey tests; models-tab.js remains a classic script.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');
const modelsTabSource = readFrontendSource('js/app/models-tab.js'); // Static assertions only.
let modelsTabProgram;
let pagedProgram;
before(async () => {
  [modelsTabProgram, pagedProgram] = await Promise.all([
    captureFrontendProgram('js/app/models-tab.js'),
    captureFrontendProgram('js/app/models-paged-client.js'),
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
    // Existing collaborator doubles, installed only after the complete program runs.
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
    // Mirrors the real models-tab.js _modelsCodingAgentMeta shape: plain
    // <div>s, no data-* attributes (matches production so the self-consistency
    // check below reflects what production actually emits).
    _modelsCodingAgentMeta(label, value) {
      return '<div><div>' + escHtml(label) + '</div><div>' + escHtml(value || '-') + '</div></div>';
    },
    _modelsCodingAgentStatusPill(agentStatus) {
      return '<span class="pill">' + escHtml(agentStatus.label) + '</span>';
    },
    _modelsCodingAgentPresets() {
      return [
        { id: 'claude-code', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' },
      ];
    },
    _timeAgo(dateStr) {
      return 'just now (' + dateStr + ')';
    },
    _modelsPayloadList(payload, key) {
      if (Array.isArray(payload)) return payload;
      if (payload && Array.isArray(payload[key])) return payload[key];
      return null;
    },
  };
  const context = { localStorage: { getItem() { return null; } } };
  runFrontendProgram(modelsTabProgram, context);
  runFrontendProgram(pagedProgram, context);
  Object.assign(context, helpers);
  context.state = { token: 'test-token' };
  context._modelsApiUrl = (pathname) => pathname + (pathname.indexOf('?') >= 0 ? '&' : '?') + 'token=test-token';
  return context;
}

const PROVIDERS = [
  { id: 'prov-anthropic-1', name: 'Anthropic Direct', type: 'anthropic', enabled: true },
  { id: 'prov-openai-1', name: 'OpenAI', type: 'openai', enabled: true },
  { id: 'prov-disabled-1', name: 'Disabled Provider', type: 'openai', enabled: false },
];

const MODELS = [
  { id: 'reg-1', provider_id: 'prov-anthropic-1', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', enabled: true },
  { id: 'reg-2', provider_id: 'prov-openai-1', model_id: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol', enabled: true },
  { id: 'reg-3', provider_id: 'prov-openai-1', model_id: 'gpt-disabled', display_name: 'Disabled model', enabled: false },
  { id: 'reg-4', provider_id: 'prov-disabled-1', model_id: 'should-not-appear', display_name: 'x', enabled: true },
];

// `prefs` is { claude: effective, codex: effective } -- the `effective` object of each
// GET /api/models/delegate-prefs?agent= answer (packages/agent/brain/delegate-model-prefs-store.js).
const VENDOR_CLAUDE = { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' };
const VENDOR_CODEX = { lane: 'native', model: 'gpt-5.6-terra', route_id: '', identity_id: '', display: '', source: 'vendor' };
const routedDefault = (model, routeId, display) => ({ lane: 'routed', model, route_id: routeId, identity_id: '', display, source: 'default' });

test('_delegatedWorkerVendorOption labels the empty option as the lead\'s own sub-agent model', () => {
  const ctx = loadDelegatedWorkerHelpers();
  assert.match(ctx._delegatedWorkerVendorOption().label, /^Vendor default/);
});

test('_delegatedWorkerResolvedRoute is unset when only the vendor default answers', () => {
  const ctx = loadDelegatedWorkerHelpers();
  for (const prefs of [{}, null, { claude: VENDOR_CLAUDE, codex: VENDOR_CODEX }, { claude: null, codex: null }]) {
    const resolved = ctx._delegatedWorkerResolvedRoute(prefs, MODELS);
    assert.equal(resolved.unset, true);
    assert.equal(resolved.modelRegistryId, '');
    assert.equal(resolved.providerId, '');
  }
});

test('_delegatedWorkerResolvedRoute resolves a stored routed default to the registry row of that route and model', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const prefs = { claude: routedDefault('gpt-5.6-sol', 'prov-openai-1', 'GPT-5.6 Sol'), codex: routedDefault('gpt-5.6-sol', 'prov-openai-1', 'GPT-5.6 Sol') };
  const resolved = ctx._delegatedWorkerResolvedRoute(prefs, MODELS);
  assert.equal(resolved.unset, false);
  assert.equal(resolved.providerId, 'prov-openai-1');
  assert.equal(resolved.modelId, 'gpt-5.6-sol');
  assert.equal(resolved.modelRegistryId, 'reg-2');
});

test('_delegatedWorkerResolvedRoute reads the codex default when only codex has one, and ignores a session pick', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const codexOnly = ctx._delegatedWorkerResolvedRoute({ claude: VENDOR_CLAUDE, codex: routedDefault('gpt-5.6-sol', 'prov-openai-1', 'x') }, MODELS);
  assert.equal(codexOnly.modelRegistryId, 'reg-2');
  const session = { ...routedDefault('gpt-5.6-sol', 'prov-openai-1', 'x'), source: 'session' };
  assert.equal(ctx._delegatedWorkerResolvedRoute({ claude: session, codex: VENDOR_CODEX }, MODELS).unset, true);
});

test('_delegatedWorkerResolvedRoute surfaces a stored model that left the registry as stale, without guessing a registry row', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const resolved = ctx._delegatedWorkerResolvedRoute({ claude: routedDefault('ghost-model', 'prov-openai-1', 'Ghost'), codex: null }, MODELS);
  assert.equal(resolved.unset, true);
  assert.equal(resolved.stale, true);
  assert.equal(resolved.modelId, 'ghost-model');
  assert.equal(resolved.modelRegistryId, '');
});

test('_delegatedWorkerServableAgents follows upstream_apis; a row without the field serves both', () => {
  const ctx = loadDelegatedWorkerHelpers();
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents({ upstream_apis: ['anthropic-messages'] })), ['claude']);
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents({ upstream_apis: ['openai-responses'] })), ['codex']);
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents({ upstream_apis: ['openai-responses', 'openai-chat'] })), ['claude', 'codex']);
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents({ upstream_apis: [] })), []);
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents({ id: 'x' })), ['claude', 'codex']);
  assert.deepEqual(Array.from(ctx._delegatedWorkerServableAgents(null)), ['claude', 'codex']);
});

test('_delegatedWorkerDefaultWrites: a model becomes the routed default of every agent its provider serves; the others are cleared; null clears both', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const both = ctx._delegatedWorkerDefaultWrites({ id: 'reg-2', provider_id: 'prov-openai-1', model_id: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol', identity_id: 'openai/gpt-5.6-sol' }, { upstream_apis: ['openai-responses', 'openai-chat'] });
  assert.deepEqual(JSON.parse(JSON.stringify(both)), [
    { method: 'PUT', scope_key: 'default:claude', body: { scope_key: 'default:claude', lane: 'routed', model: 'gpt-5.6-sol', identity_id: 'openai/gpt-5.6-sol', route_id: 'prov-openai-1', display: 'GPT-5.6 Sol' } },
    { method: 'PUT', scope_key: 'default:codex', body: { scope_key: 'default:codex', lane: 'routed', model: 'gpt-5.6-sol', identity_id: 'openai/gpt-5.6-sol', route_id: 'prov-openai-1', display: 'GPT-5.6 Sol' } },
  ]);
  const claudeOnly = ctx._delegatedWorkerDefaultWrites(MODELS[0], { upstream_apis: ['anthropic-messages'] });
  assert.deepEqual(Array.from(claudeOnly, (w) => `${w.method} ${w.scope_key}`), ['PUT default:claude', 'DELETE default:codex']);
  const cleared = ctx._delegatedWorkerDefaultWrites(null, null);
  assert.deepEqual(Array.from(cleared, (w) => `${w.method} ${w.scope_key}`), ['DELETE default:claude', 'DELETE default:codex']);
});

test('_saveDelegateDefaults sends the PUT/DELETE requests to /api/models/delegate-prefs and fails loudly on a refused write', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  const calls = [];
  ctx.fetch = async (url, init) => { calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, json: async () => ({}) }; };
  await ctx._saveDelegateDefaults(MODELS[1], { upstream_apis: ['openai-responses', 'openai-chat'] });
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ['PUT', '/api/models/delegate-prefs?token=test-token'],
    ['PUT', '/api/models/delegate-prefs?token=test-token'],
  ]);
  assert.equal(calls[0].body.scope_key, 'default:claude');
  calls.length = 0;
  await ctx._saveDelegateDefaults(null, null);
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ['DELETE', '/api/models/delegate-prefs/default%3Aclaude?token=test-token'],
    ['DELETE', '/api/models/delegate-prefs/default%3Acodex?token=test-token'],
  ]);
  ctx.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'delegate_pref_invalid', message: 'model: is required for lane routed' }) });
  await assert.rejects(() => ctx._saveDelegateDefaults(MODELS[1], null), /model: is required for lane routed/);
});

test('_fetchDelegatePrefs reads the effective pick of both lead agents; a failed read is null for that agent', async () => {
  const ctx = loadDelegatedWorkerHelpers();
  const urls = [];
  ctx.fetch = async (url) => {
    urls.push(url);
    if (/agent=codex/.test(url)) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ effective: VENDOR_CLAUDE, ladder: [] }) };
  };
  const prefs = await ctx._fetchDelegatePrefs();
  assert.deepEqual(urls.sort(), ['/api/models/delegate-prefs?agent=claude&token=test-token', '/api/models/delegate-prefs?agent=codex&token=test-token']);
  assert.equal(prefs.claude.source, 'vendor');
  assert.equal(prefs.codex, null);
});

test('_delegatedWorkerRouteOptionValue / _delegatedWorkerParseRouteValue round-trip', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const value = ctx._delegatedWorkerRouteOptionValue('prov-openai-1', 'reg-2');
  assert.equal(value, 'prov-openai-1|reg-2');
  const parsed = ctx._delegatedWorkerParseRouteValue(value);
  // Cross-realm objects (returned from a vm.runInContext'd function) fail
  // deepStrictEqual on prototype identity even with identical own properties
  // -- compare fields individually instead.
  assert.equal(parsed.providerId, 'prov-openai-1');
  assert.equal(parsed.modelRegistryId, 'reg-2');
});

test('_delegatedWorkerParseRouteValue on the vendor-default (empty) option round-trips to empty ids', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const parsed = ctx._delegatedWorkerParseRouteValue('');
  assert.equal(parsed.providerId, '');
  assert.equal(parsed.modelRegistryId, '');
});

test('_delegatedWorkerRouteOptions: every enabled provider row x its enabled models, disabled provider/model excluded, vendor-default option first', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const options = ctx._delegatedWorkerRouteOptions(PROVIDERS, MODELS, '');
  assert.equal(options[0].value, '', 'vendor-default option is first');
  assert.equal(options[0].selected, true, 'vendor-default selected when no registry id is resolved');
  const values = options.map((o) => o.value);
  assert.ok(values.includes('prov-anthropic-1|reg-1'));
  assert.ok(values.includes('prov-openai-1|reg-2'));
  assert.ok(!values.includes('prov-openai-1|reg-3'), 'disabled model excluded');
  assert.ok(!values.some((v) => v.indexOf('prov-disabled-1') === 0), 'disabled provider excluded entirely');
  const anthropicOpt = options.find((o) => o.value === 'prov-anthropic-1|reg-1');
  assert.equal(anthropicOpt.label, 'Anthropic Direct · claude-sonnet-5');
});

test('_delegatedWorkerRouteOptions marks the resolved model_registry_id as selected, not the vendor default', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const options = ctx._delegatedWorkerRouteOptions(PROVIDERS, MODELS, 'reg-2');
  assert.equal(options[0].selected, false);
  const selected = options.filter((o) => o.selected);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].value, 'prov-openai-1|reg-2');
});

test('_delegatedWorkerRouteOptionsHtml renders one <option> per option with the selected one marked', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._delegatedWorkerRouteOptionsHtml(PROVIDERS, MODELS, 'reg-1');
  assert.match(html, /<option value="prov-anthropic-1\|reg-1" selected>Anthropic Direct · claude-sonnet-5<\/option>/);
  assert.match(html, /<option value="prov-openai-1\|reg-2">OpenAI · gpt-5\.6-sol<\/option>/);
  assert.match(html, /^<option value="">Vendor default/, 'vendor-default option renders without `selected` when a real route is selected');
});

test('_delegatedWorkerEffectiveLabel says where the pick comes from, then what it is', () => {
  const ctx = loadDelegatedWorkerHelpers();
  assert.equal(ctx._delegatedWorkerEffectiveLabel(PROVIDERS, routedDefault('gpt-5.6-sol', 'prov-openai-1', 'GPT-5.6 Sol')), 'Default · OpenAI · GPT-5.6 Sol');
  assert.equal(ctx._delegatedWorkerEffectiveLabel(PROVIDERS, VENDOR_CLAUDE), 'Vendor default · sonnet');
  assert.equal(ctx._delegatedWorkerEffectiveLabel(PROVIDERS, { ...VENDOR_CODEX, source: 'session', display: 'Terra' }), 'Session · Terra');
  assert.equal(ctx._delegatedWorkerEffectiveLabel(PROVIDERS, { lane: 'inherit', model: '', source: 'default' }), 'Default · same as the lead');
  assert.equal(ctx._delegatedWorkerEffectiveLabel(PROVIDERS, null), 'unavailable');
});

test('_delegatedWorkerDefaultRouteLabel is per lead agent; CLIs that do not delegate show a dash', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const prefs = { claude: routedDefault('gpt-5.6-sol', 'prov-openai-1', 'GPT-5.6 Sol'), codex: VENDOR_CODEX };
  assert.equal(ctx._delegatedWorkerDefaultRouteLabel(PROVIDERS, MODELS, prefs, 'claude'), 'Default · OpenAI · GPT-5.6 Sol');
  assert.equal(ctx._delegatedWorkerDefaultRouteLabel(PROVIDERS, MODELS, prefs, 'codex'), 'Vendor default · gpt-5.6-terra');
  assert.equal(ctx._delegatedWorkerDefaultRouteLabel(PROVIDERS, MODELS, prefs, 'gemini'), '-');
  assert.equal(ctx._delegatedWorkerDefaultRouteLabel(PROVIDERS, MODELS, null, 'claude'), 'unavailable');
});

test('_delegatedWorkerEffectiveLinesMarkup shows "Claude leads" and "Codex leads" from the effective picks', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._delegatedWorkerEffectiveLinesMarkup(PROVIDERS, { claude: routedDefault('gpt-5.6-sol', 'prov-openai-1', 'GPT-5.6 Sol'), codex: VENDOR_CODEX });
  assert.match(html, /data-delegated-worker-effective/);
  assert.match(html, /Claude leads: Default · OpenAI · GPT-5\.6 Sol/);
  assert.match(html, /Codex leads: Vendor default · gpt-5\.6-terra/);
});

test('_delegatedWorkerProxyPillMarkup: not-running, running-unhealthy, and connected-with-route-count states', () => {
  const ctx = loadDelegatedWorkerHelpers();
  assert.match(ctx._delegatedWorkerProxyPillMarkup(null), /Checking/);
  assert.match(ctx._delegatedWorkerProxyPillMarkup({ running: false }), /Proxy not running/);
  assert.match(ctx._delegatedWorkerProxyPillMarkup({ running: true, health: null }), /health unknown/);
  assert.match(ctx._delegatedWorkerProxyPillMarkup({ running: true, health: { ok: true, routes: 3 } }), /Connected · 3 routes/);
  assert.match(ctx._delegatedWorkerProxyPillMarkup({ running: true, health: { ok: true, routes: 1 } }), /Connected · 1 route</);
});

// The "CTM skills" card is a READ-ONLY
// explanation of every CTM skill × harness — the canonical invocation it answers to, a failed lane's
// command, and which copy shadows it. No install/retire buttons. skillsStatus is
// GET /api/skills/ctm-plugin/status's body; see the comment above _ctmSkillShadowLine.

// The status fixture the card renders from: the two skills the `ctm` plugin ships -- moved
// fleet-sync out to a tools-repo skill, so it is no longer a card row -- both plugin lanes active,
// each agent naming its canonical invocation (/ctm:<name> in Claude Code, $ctm:<name> in
// Codex), a claude shadow on delegate and a codex shadow on sa. `failure` is null on a lane that did
// not fail; the failure case is built in its own test below.
function ctmStatusFixture(overrides) {
  const base = {
    ok: true,
    enabled: true,
    version: '0.10.0+abcdef123456',
    skills: ['delegate', 'sa'],
    agents: {
      claude: {
        lane: 'plugin-dir',
        invocation: { delegate: '/ctm:delegate', sa: '/ctm:sa' },
        failure: null,
        shadows: [{ name: 'delegate', source: 'user', path: '/home/example-user/.claude/skills/delegate' }],
      },
      codex: {
        lane: 'plugin',
        installedVersion: '0.10.0+abcdef123456',
        sync: { action: 'noop', reason: null },
        invocation: { delegate: '$ctm:delegate', sa: '$ctm:sa' },
        failure: null,
        shadows: [{ name: 'sa', source: 'legacy', path: '/home/example-user/.codex/skills/super-agent' }],
      },
    },
  };
  if (!overrides) return base;
  return Object.assign({}, base, overrides, {
    agents: Object.assign({}, base.agents, overrides.agents),
  });
}

test('the CTM skills card renders one data-ctm-skill-row per skill, with no buttons', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._ctmSkillsCardMarkup(ctmStatusFixture());
  assert.equal((html.match(/data-ctm-skill-row="/g) || []).length, 2, 'one row per skill');
  for (const name of ['delegate', 'sa']) {
    assert.match(html, new RegExp('data-ctm-skill-row="' + name + '"'));
  }
  assert.doesNotMatch(html, /data-ctm-skill-row="fleet-sync"/, 'fleet-sync left the plugin for the tools repo');
  assert.doesNotMatch(html, /<button/, 'the card is read-only');
  assert.match(html, /CTM skills · plugin ctm 0\.10\.0\+abcdef123456/);
});

test('every row names its canonical /ctm: invocation, shadowed or not', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._ctmSkillsCardMarkup(ctmStatusFixture());
  // The card always shows the namespaced form -- a shadow no longer demotes the row.
  assert.match(html, /Claude Code: \/ctm:delegate/);
  assert.match(html, /Claude Code: \/ctm:sa/);
  assert.match(html, /Codex: \$ctm:delegate/);
  assert.match(html, /Codex: \$ctm:sa/);
  assert.doesNotMatch(html, /Claude Code: \/delegate/, 'the bare name is never the invocation');
  assert.doesNotMatch(html, /Codex: \$delegate/);
  assert.doesNotMatch(html, /not installed/, 'both lanes are active in this fixture');
  // A status too old to carry the maps still falls back to the qualified form, never a bare name.
  const bare = ctx._ctmSkillsCardMarkup(ctmStatusFixture({
    agents: { claude: { lane: 'plugin-dir', shadows: [] }, codex: { lane: 'plugin', installedVersion: null, sync: null, shadows: [] } },
  }));
  assert.match(bare, /Claude Code: \/ctm:delegate/);
  assert.match(bare, /Codex: \$ctm:sa/);
  assert.doesNotMatch(bare, /Claude Code: \/delegate/);
});

test('an inactive codex lane reads "Codex: $ctm:<name> · not installed (<reason>)"', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._ctmSkillsCardMarkup(ctmStatusFixture({
    agents: { codex: { lane: 'legacy', installedVersion: null, sync: { action: 'skipped', reason: 'mcp_not_configured' }, invocation: { delegate: '$ctm:delegate', sa: '$ctm:sa' }, failure: null, shadows: [] } },
  }));
  assert.equal((html.match(/Codex: \$ctm:[a-z-]+ · not installed \(mcp_not_configured\)/g) || []).length, 2, 'one per skill row');
  // No sync outcome at all yet -> the invocation alone, never a made-up reason.
  const noSync = ctx._ctmSkillsCardMarkup(ctmStatusFixture({ agents: { codex: { lane: 'legacy', installedVersion: null, sync: null, shadows: [] } } }));
  assert.doesNotMatch(noSync, /not installed/);
  assert.match(noSync, /Codex: \$ctm:delegate/);
});

test('a failed lane names the command that failed and its exit code', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const failure = { agent: 'codex', args: ['plugin', 'marketplace', 'list'], code: 1, stdout: '', stderr: 'boom' };
  const html = ctx._ctmSkillsCardMarkup(ctmStatusFixture({
    agents: { codex: { lane: 'legacy', installedVersion: null, sync: null, invocation: { delegate: '$ctm:delegate', sa: '$ctm:sa' }, failure, shadows: [] } },
  }));
  assert.match(html, /Codex lane failed: plugin marketplace list exit 1/, 'the failure line names the command and the exit code');
  assert.doesNotMatch(html, /Claude Code lane failed/, 'the claude lane did not fail in this fixture');
  assert.doesNotMatch(html, /boom/, 'stderr is not copied into the card');
  // A failure with no args still names the code, and never invents a command.
  const noArgs = ctx._ctmSkillsCardMarkup(ctmStatusFixture({ agents: { claude: { lane: 'plugin-dir', invocation: { delegate: '/ctm:delegate', sa: '/ctm:sa' }, failure: { code: null }, shadows: [] } } }));
  assert.match(noArgs, /Claude Code lane failed \(exit \?\)/);
});

test('under a shadowed row the card names the shadowing copy and what it costs', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._ctmSkillsCardMarkup(ctmStatusFixture());
  assert.match(html, /your own copy at \/home\/example-user\/\.claude\/skills\/delegate stays; \/ctm:delegate is the current one/);
  assert.match(html, /an older CTM copy at \/home\/example-user\/\.codex\/skills\/super-agent — retired at the next CTM start/);
  assert.equal(
    ctx._ctmSkillShadowLine('delegate', { name: 'delegate', source: 'legacy-edited', path: '/x/delegate' }),
    'your edited copy at /x/delegate stays; /ctm:delegate is the current one',
  );
  // A shadow belongs to its own row only: sa's codex shadow is not reported on the delegate row.
  const delegateRow = html.slice(html.indexOf('data-ctm-skill-row="delegate"'), html.indexOf('data-ctm-skill-row="sa"'));
  assert.doesNotMatch(delegateRow, /super-agent/);
});

test('the header reports the lane/version state, and escaping holds for a path containing <', () => {
  const ctx = loadDelegatedWorkerHelpers();
  assert.match(ctx._ctmSkillsCardMarkup(ctmStatusFixture({ enabled: false })), /CTM skills · plugin off/);
  assert.match(ctx._ctmSkillsCardMarkup(ctmStatusFixture({ version: null })), /CTM skills · not built yet/);
  assert.match(ctx._ctmSkillsCardMarkup(null), /CTM skills · not built yet/, 'no status at all degrades to the header alone');

  const nasty = '/home/example-user/<script>/delegate';
  const html = ctx._ctmSkillsCardMarkup(ctmStatusFixture({
    agents: { claude: { lane: 'plugin-dir', shadows: [{ name: 'delegate', source: 'user', path: nasty }] } },
  }));
  assert.doesNotMatch(html, /<script>/, 'the path must be escaped');
  assert.match(html, /&lt;script&gt;\/delegate/);
});

test('the card reads its rows from status.skills, so an empty/unavailable status renders no row', () => {
  const ctx = loadDelegatedWorkerHelpers();
  for (const status of [null, {}, { skills: [] }, { skills: null }]) {
    const html = ctx._ctmSkillsCardMarkup(status);
    assert.doesNotMatch(html, /data-ctm-skill-row/, JSON.stringify(status));
    assert.doesNotMatch(html, /<button/);
  }
});

test('models-tab.js no longer references currentVersion and adds no window.confirm', () => {
  assert.doesNotMatch(modelsTabSource, /currentVersion/);
  assert.doesNotMatch(modelsTabSource, /\bconfirm\(/);
});

// ── The coding-agent card's Account row
//    An unanswered probe shows "Account: unknown" ─────────────
// The probe's machine reason (lib/coding-agent-auth.js: 'probe_unavailable',
// 'cli_missing', 'probe_timeout', 'probe_error') is a diagnostic, never user
// copy: it belongs on the value's title, the same place the status pill's title
// carries it. Before this the row rendered "Unknown (probe_unavailable)".
function loadCodingAgentAccountHelpers() {
  const start = modelsTabSource.indexOf('function _modelsProviderIdForPreset');
  const end = modelsTabSource.indexOf('function _modelsCodingAgentAccountColor', start);
  assert.notEqual(start, -1, '_modelsProviderIdForPreset must exist in models-tab.js');
  assert.notEqual(end, -1, 'slice must end before _modelsCodingAgentAccountColor');
  const context = loadDelegatedWorkerHelpers();
  context.setLogin = (value) => { context._modelsProviderLogin = value; };
  return context;
}

test('the Account row shows human copy, never the probe\'s raw reason code', () => {
  const ctx = loadCodingAgentAccountHelpers();
  const claude = { id: 'claude-code' };
  const entryWith = (account) => ({ providers: { claude: { id: 'claude', account } } });

  // No login-state payload at all (the route 404s / never answered).
  ctx.setLogin(null);
  assert.equal(ctx._modelsCodingAgentAccountText(claude), 'Unknown');
  assert.equal(ctx._modelsCodingAgentAccountTitle(claude), 'Login probe: unavailable');

  // The exact state the render harness lands in: a non-primary instance refuses
  // the probe, so the reason is 'probe_unavailable' -- title only, never the text.
  ctx.setLogin(entryWith({ signedIn: null, reason: 'probe_unavailable' }));
  assert.equal(ctx._modelsCodingAgentAccountText(claude), 'Unknown');
  assert.equal(ctx._modelsCodingAgentAccountTitle(claude), 'Login probe: probe_unavailable');

  // Every sibling reason renders the same human copy; only the diagnostic differs.
  for (const reason of ['cli_missing', 'probe_timeout', 'probe_error']) {
    ctx.setLogin(entryWith({ signedIn: null, reason }));
    assert.equal(ctx._modelsCodingAgentAccountText(claude), 'Unknown', reason);
    assert.equal(ctx._modelsCodingAgentAccountTitle(claude), 'Login probe: ' + reason);
  }
  ctx.setLogin(entryWith({ signedIn: null, reason: 'probe_error', detail: 'spawn claude ENOENT' }));
  assert.equal(ctx._modelsCodingAgentAccountTitle(claude), 'Login probe: probe_error — spawn claude ENOENT');

  // A probe that ANSWERED carries no diagnostic at all.
  ctx.setLogin(entryWith({ signedIn: true, email: 'dev@example.com', plan: 'max' }));
  assert.equal(ctx._modelsCodingAgentAccountText(claude), 'dev@example.com · max');
  assert.equal(ctx._modelsCodingAgentAccountTitle(claude), '');
  ctx.setLogin(entryWith({ signedIn: false }));
  assert.equal(ctx._modelsCodingAgentAccountText(claude), 'Not signed in');
  assert.equal(ctx._modelsCodingAgentAccountTitle(claude), '');
});

// modelsOnManagedSkillsChanged refetches only while the Agents tab shows the row.
function managedSkillsChangeHarness({ status, routeActive, tab }) {
  const ctx = loadDelegatedWorkerHelpers();
  const calls = [];
  ctx._delegatedWorkerStatus = status;
  ctx._isModelsRouteActive = () => routeActive;
  ctx._modelsSectionTab = tab;
  ctx._ensureDelegatedWorkerStatus = (force) => { calls.push(force); return Promise.resolve(); };
  return { ctx, calls };
}

test('modelsOnManagedSkillsChanged: never fetched -> no fetch, status stays null', () => {
  const { ctx, calls } = managedSkillsChangeHarness({ status: null, routeActive: true, tab: 'agents' });
  ctx.modelsOnManagedSkillsChanged();
  assert.deepEqual(calls, []);
  assert.equal(ctx._delegatedWorkerStatus, null);
});

test('modelsOnManagedSkillsChanged: status present and Agents tab active -> exactly one forced refetch', () => {
  const { ctx, calls } = managedSkillsChangeHarness({ status: { skills: {} }, routeActive: true, tab: 'agents' });
  ctx.modelsOnManagedSkillsChanged();
  assert.deepEqual(calls, [true]);
});

test('modelsOnManagedSkillsChanged: tab inactive (other section or other route) -> status cleared, no fetch', () => {
  for (const [routeActive, tab] of [[true, 'providers'], [false, 'agents']]) {
    const { ctx, calls } = managedSkillsChangeHarness({ status: { skills: {} }, routeActive, tab });
    ctx.modelsOnManagedSkillsChanged();
    assert.deepEqual(calls, []);
    assert.equal(ctx._delegatedWorkerStatus, null, 'stale status is dropped so the next open refetches');
  }
});

test('index.html data-changed switch routes resource managed-skills to modelsOnManagedSkillsChanged', () => {
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /r === 'managed-skills' && typeof modelsOnManagedSkillsChanged === 'function'\) modelsOnManagedSkillsChanged\(\)/);
});

test('_ctmSkillsCardMarkup: null/empty status renders the header alone, never a bare text fallback', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._ctmSkillsCardMarkup(null);
  assert.match(html, /CTM skills · not built yet/);
  assert.doesNotMatch(html, /data-ctm-skill-row/);
});

test('_delegatedWorkersGroupMarkup renders the select with its data attribute, the keys line, and the CTM skills card', () => {
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._delegatedWorkersGroupMarkup(PROVIDERS, MODELS, { proxy: { running: true, health: { ok: true, routes: 2 } }, skills: null, prefs: { claude: VENDOR_CLAUDE, codex: VENDOR_CODEX }, loadedAt: Date.parse('2026-09-25T00:00:00Z') });
  assert.match(html, /^<div data-delegated-workers-group /, 'the group\'s outer container carries a scroll/screenshot anchor attribute');
  assert.match(html, /<h2[^>]*>Delegated Workers<\/h2>/);
  assert.match(html, /<select data-delegated-worker-route id="models-delegated-worker-route"/);
  assert.match(html, /Held by CTM\. Workers receive a per-launch token that expires with the session\./);
  assert.match(html, /CTM skills · not built yet/, 'the card degrades to its header with no status route');
  assert.doesNotMatch(html, /<button/, 'the card is read-only');
  assert.match(html, /Connected · 2 routes/);
  assert.match(html, /Claude leads: Vendor default · sonnet/);
  assert.match(html, /Codex leads: Vendor default · gpt-5\.6-terra/);
});

test('the Models tab no longer reads or writes the retired delegated_worker default', () => {
  assert.equal(modelsTabSource.includes('delegated_worker'), false);
  assert.equal(modelsTabSource.includes("saveModelDefault('delegated"), false);
});

// ── DOMPurify allowlist ──────────────────────────────────────────
// No jsdom/DOMPurify available in this unit tier (see tests/message-renderer-
// turns.test.js's REVIEW_SAFE_HTML_ATTRS test for the same constraint), so
// this pins the ALLOWLIST SOURCE directly, then cross-checks it against every
// tag and data-* attribute the group's own markup actually emits — proving
// nothing the group renders would be stripped by the file's exact
// ADD_TAGS/ADD_ATTR (a real DOMPurify sanitize is out of scope for a unit
// test here; the render-test suite / tests-e2e spec cover browser-visible
// sanitized output).
test('renderModelsCodingAgentRoutes ADD_TAGS/ADD_ATTR allow the Delegated Workers group\'s select and its data attribute through', () => {
  const start = modelsTabSource.indexOf('function renderModelsCodingAgentRoutes');
  assert.notEqual(start, -1);
  const sanitizeAt = modelsTabSource.indexOf('el.innerHTML = DOMPurify.sanitize(h, {', start);
  assert.notEqual(sanitizeAt, -1);
  const sanitizeEnd = modelsTabSource.indexOf('});', sanitizeAt);
  const sanitizeCall = modelsTabSource.slice(sanitizeAt, sanitizeEnd + 3);

  const addTagsMatch = /ADD_TAGS:\s*\[([^\]]*)\]/.exec(sanitizeCall);
  const addAttrMatch = /ADD_ATTR:\s*\[([^\]]*)\]/.exec(sanitizeCall);
  assert.ok(addTagsMatch, 'ADD_TAGS must be present on the coding-agent-routes sanitize call');
  assert.ok(addAttrMatch, 'ADD_ATTR must be present on the coding-agent-routes sanitize call');
  const addTags = addTagsMatch[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
  const addAttr = addAttrMatch[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);

  assert.ok(addTags.includes('select'), 'select must be allowed');
  assert.ok(addTags.includes('option'), 'option must be allowed');
  assert.ok(addAttr.includes('data-delegated-worker-route'), 'data-delegated-worker-route must be allowed');
  assert.ok(addAttr.includes('data-delegated-workers-group'), 'data-delegated-workers-group must be allowed (the group\'s scroll/screenshot anchor)');
  assert.ok(addAttr.includes('selected'), 'selected must be allowed (round-trips the current default)');
  assert.ok(addAttr.includes('value'), 'value must be allowed (each <option value=...>)');
  assert.ok(addAttr.includes('for'), 'for must be allowed (the route <label for=...>)');
  assert.ok(!addAttr.includes('data-install-cli-skill'), 'the install/retire buttons are gone (the card is read-only)');
  assert.ok(!addAttr.includes('data-install-cli-overwrite'));
  assert.ok(!addAttr.includes('data-delegated-worker-skill-row'), 'the delegate-only rows were replaced by data-ctm-skill-row');
  assert.ok(addAttr.includes('data-ctm-skill-row'), 'data-ctm-skill-row must be allowed (one row per CTM skill)');

  // Self-consistency: render the group and confirm every tag / data-* attribute
  // it actually emits is covered by the allowlist above (so DOMPurify, run for
  // real in a browser, would not strip it).
  const ctx = loadDelegatedWorkerHelpers();
  const html = ctx._delegatedWorkersGroupMarkup(PROVIDERS, MODELS, { proxy: { running: true, health: { ok: true, routes: 1 } }, prefs: { claude: routedDefault('claude-sonnet-5', 'prov-anthropic-1', 'Claude Sonnet 5'), codex: VENDOR_CODEX }, skills: ctmStatusFixture(), loadedAt: Date.now() });

  // 'select'/'option' are non-default DOMPurify tags -- they must be in
  // ADD_TAGS or the browser would strip them; 'div'/'span'/'h2'/'label' are
  // DOMPurify-default-allowed and need no entry.
  const emittedTags = new Set(Array.from(html.matchAll(/<([a-z][a-z0-9]*)\b/g)).map((m) => m[1]));
  assert.ok(emittedTags.has('select') && emittedTags.has('option'), 'fixture render must actually emit <select>/<option>');
  ['select', 'option'].forEach((tag) => {
    assert.ok(addTags.includes(tag), tag + ' emitted by the group but not in ADD_TAGS');
  });

  const emittedDataAttrs = new Set(Array.from(html.matchAll(/\s(data-[a-z-]+)=/g)).map((m) => m[1]));
  emittedDataAttrs.forEach((attr) => {
    assert.ok(addAttr.includes(attr), attr + ' emitted by the group but missing from ADD_ATTR — DOMPurify would strip it');
  });
});

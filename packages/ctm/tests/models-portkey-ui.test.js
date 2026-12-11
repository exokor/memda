'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');

const {
  _escHtmlStub, makeHolder, makeCard, stripHiddenBlocks, visibleInputIds,
} = require('./helpers/models-portkey-ui-fixtures');
let tabProgram;
let providersProgram;
let gatewaysProgram;
test.before(async () => {
  [tabProgram, providersProgram, gatewaysProgram] = await Promise.all([
    captureFrontendProgram('js/app/models-tab.js'), captureFrontendProgram('js/app/models-providers.js'),
    captureFrontendProgram('js/app/models-gateways.js'),
  ]);
});

function runModelsPrograms(context, programs) {
  const fixtures = { ...context };
  context.localStorage = context.localStorage || { getItem: () => null };
  for (const program of programs) runFrontendProgram(program, context);
  Object.assign(context, fixtures); // preserve the original collaborators after full Script initialization
}


// Slice 1: the Models tab lives in js/app/models-tab.js (moved out of the inline blob).
const modelsTabSource = readFrontendSource('js/app/models-tab.js');
const modelsProvidersSource = readFrontendSource('js/app/models-providers.js');
// The Gateways
// section moved out of models-tab.js into its own module.
const modelsGatewaysSource = readFrontendSource('js/app/models-gateways.js');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8') + '\n'
  + modelsTabSource + '\n'
  + modelsProvidersSource; // Slice 2

function loadProviderTypeHelpers() {
  const start = html.indexOf('function _providerTypeName');
  const end = html.indexOf('function _modelsProviderEnabled', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const context = {};
  runModelsPrograms(context, [tabProgram]);
  return context;
}

function loadProviderDirectHelpers() {
  const providerStart = html.indexOf('function _providerTypeName');
  const providerEnd = html.indexOf('function _rerenderModelProviderSection', providerStart);
  const directStart = html.indexOf('function _modelsSetupProviderForType');
  const directEnd = html.indexOf('function _modelsProviderEditHints', directStart);
  assert.notEqual(providerStart, -1);
  assert.notEqual(providerEnd, -1);
  assert.notEqual(directStart, -1);
  assert.notEqual(directEnd, -1);
  const context = {
    _modelsLastProviders: [],
    _modelsSetupProviderRows() {
      return [];
    },
  };
  runModelsPrograms(context, [tabProgram, providersProgram]);
  return context;
}

// The pure-markup text checks that used to live here (add-provider dialog copy,
// header add-provider wiring, connection-chip markup) were deleted --
// literal UI copy/id-attribute existence with no behaviour coverage gap worth pinning.

test('models page groups legacy Zhipu provider rows under Z.AI', () => {
  const context = loadProviderTypeHelpers();
  assert.equal(context._modelsProviderType({ type: 'zhipu' }), 'zai');
  assert.equal(context._modelsProviderType({ type: 'z-ai' }), 'zai');
  assert.equal(context._modelsProviderType({ id: 'zhipu-portkey-example' }), 'zai');
  assert.equal(context._providerTypeName('zhipu'), 'Z.AI');
});

test('models page keeps gateway rows out of direct provider editing state (by the server connection_kind)', () => {
  const context = loadProviderDirectHelpers();
  const gatewayRow = {
    id: 'zai-gateway-team',
    name: 'Z.AI via gateway',
    type: 'zai',
    connection_kind: 'portkey',
    base_url: 'https://gateway.example.test/v1',
    has_key: true,
    has_stored_key: true,
  };
  const direct = {
    id: 'zai-default',
    name: 'Z.AI',
    type: 'zai',
    connection_kind: 'direct',
    base_url: null,
    has_key: true,
    has_stored_key: true,
  };

  assert.equal(context._providerConnectionKind(gatewayRow), 'portkey');
  assert.equal(context._modelProviderIsManualDirectConnection(gatewayRow), false);
  assert.equal(context._modelProviderIsManualDirectConnection(direct), true);
  assert.equal(context._modelsDirectProviderForType('zai', [gatewayRow, direct]).id, 'zai-default');

  const gatewayOnlyCredential = context._modelsProviderCredentialStateForType('zai', [gatewayRow], null, null);
  assert.equal(gatewayOnlyCredential.hasCredential, false);

  const directCredential = context._modelsProviderCredentialStateForType('zai', [gatewayRow, direct], null, direct);
  assert.equal(directCredential.hasCredential, true);
  assert.equal(directCredential.hasStoredCredential, true);
  assert.equal(directCredential.source, 'stored');
});

test('_providerConnectionKind returns the server connection_kind and never reads a URL or a header', () => {
  const context = loadProviderDirectHelpers();
  assert.equal(context._providerConnectionKind({ id: 'a', type: 'openai', connection_kind: 'portkey' }), 'portkey');
  assert.equal(context._providerConnectionKind({ id: 'b', type: 'openai', connection_kind: 'codex_cli' }), 'codex_cli');
  assert.equal(context._providerConnectionKind({ id: 'c', type: 'anthropic', connection_kind: 'direct' }), 'direct');
  // A row the server stamped direct stays direct even if its URL and headers look like a gateway.
  assert.equal(context._providerConnectionKind({
    id: 'd', type: 'openai', connection_kind: 'direct',
    base_url: 'https://gateway.example.test/v1', custom_headers: { 'x-portkey-api-key': 'k' },
  }), 'direct');
  // No server field: the default is direct, never a guess from the row.
  assert.equal(context._providerConnectionKind({ id: 'e', type: 'openai', auth_method: 'codex_cli', base_url: 'https://gateway.example.test/v1' }), 'direct');
});

// Three source-text-only checks moved to lint/source-pins.json --
// b4-models-portkey-connection-kind-order (server modelOverviewProviderConnectionKind
// ordering), b4-models-portkey-save-new-provider-no-route-policy (saveNewProvider
// regression guard), and five b4-models-portkey-no-company-leak-* pins:
// no private vendor string in the Portkey UI or its backing runtime code. The
// "renders exactly two canonical provider ownership groups" markup-existence test was
// deleted outright.

// ---------------------------------------------------------------------------
// The Gateways card + dialog, models first.
// The whole section now lives in public/js/app/models-gateways.js; these tests
// run the PRODUCTION renderer and the PRODUCTION action runner in a vm with a
// fake DOM + fake fetch, so the face copy, the request shapes and the
// no-panel-reload rule are all asserted against the shipped source.
// ---------------------------------------------------------------------------

function loadGatewaysModule(overrides = {}) {
  const calls = [];
  const toasts = [];
  const context = {
    URL,
    Response,
    Headers,
    calls,
    toasts,
    state: { token: 'unit-token' },
    escHtml: _escHtmlStub,
    _providerTypeName(type) { return String(type || ''); },
    _modelsProviderType(row) { return String((row && (row.type || row.provider_type)) || '').toLowerCase(); },
    _formatModelSyncTime(value) { return value ? '2m ago' : 'Not synced yet'; },
    toast(message, opts) { toasts.push({ message, opts }); },
    showAddProviderDialog() {},
    // No card action may reload the whole panel. Any call fails the test
    // where it happens, not three asserts later.
    showModelsPanel() { throw new Error('showModelsPanel must never be called from a card action'); },
    confirm() { return true; },
    navigator: {},
    DOMPurify: { sanitize(html) { return html; } },
    CSS: { escape(value) { return String(value); } },
    setTimeout(fn) { Promise.resolve().then(fn); return 0; },
    document: {
      getElementById() { return null; },
      createElement() { return makeHolder(); },
    },
    async fetch(url, options) {
      calls.push({ url: String(url), method: (options && options.method) || 'GET', options });
      throw new Error('unexpected fetch: ' + url);
    },
  };
  Object.assign(context, overrides);
  runFrontendProgram(gatewaysProgram, context);
  return context;
}

// A section stub so _portkeyCardById finds the one card under test.
function loadGatewaysModuleWithCard(gw, fetchImpl) {
  const card = makeCard(gw.id);
  const calls = [];
  const context = loadGatewaysModule({
    document: {
      getElementById(id) {
        if (id !== 'models-gateways-section') return null;
        return { querySelector(sel) { return sel.indexOf(gw.id) >= 0 ? card : null; }, querySelectorAll() { return []; } };
      },
      createElement() { return makeHolder(); },
    },
    calls,
    async fetch(url, options) {
      calls.push({ url: String(url), method: (options && options.method) || 'GET', body: options && options.body ? JSON.parse(options.body) : null });
      return fetchImpl(String(url), options, calls.length);
    },
  });
  context._portkeyRenderedGateways = [gw];
  return { context, card, calls };
}

// Same fake section, but with the clock in the test's hands: the poll's
// `setTimeout` sleeps are queued instead of run, and `Date.now` only moves
// when the test says so. That is what makes a poll "in flight" observable.
function loadGatewaysModuleWithClock(gw, fetchImpl) {
  const card = makeCard(gw.id);
  const calls = [];
  const timers = [];
  let now = 0;
  const context = loadGatewaysModule({
    document: {
      getElementById(id) {
        if (id !== 'models-gateways-section') return null;
        return { querySelector(sel) { return sel.indexOf(gw.id) >= 0 ? card : null; }, querySelectorAll() { return []; } };
      },
      createElement() { return makeHolder(); },
    },
    calls,
    Date: { now() { return now; } },
    setTimeout(fn, ms) { timers.push({ fn, ms: ms || 0 }); return timers.length; },
    async fetch(url, options) {
      calls.push({ url: String(url), method: (options && options.method) || 'GET', body: options && options.body ? JSON.parse(options.body) : null });
      return fetchImpl(String(url), options, calls.length);
    },
  });
  context._portkeyRenderedGateways = [gw];
  // Let every already-resolved promise settle without advancing the clock.
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };
  // Fire the one queued sleep and move the clock by exactly its delay.
  const tick = async () => {
    const timer = timers.shift();
    if (!timer) return false;
    now += timer.ms;
    timer.fn();
    await flush();
    return true;
  };
  return { context, card, calls, flush, tick, timers, clock: () => now };
}

function gatewayFixture(state, extra) {
  return Object.assign({
    id: 'portkey-gateway-team',
    name: 'portkey-gateway-team',
    label: 'team-prod',
    host: 'gw.example.internal',
    base_url: 'https://gw.example.internal/v1',
    control_plane_url: 'https://api.portkey.ai/v1',
    enabled: 1,
    state,
    last_checked_at: '2026-09-19T12:00:00Z',
    key_masked: '••••cdef',
    last_error: { plane: 'control', status: 403, code: 'AB03', message: 'no provider list permission', at: '2026-09-19T11:59:00Z' },
    resolution: {
      status: 'needs_data_plane_url',
      reason: 'check',
      started_at: '2026-09-19T11:58:00Z',
      attempts: [
        { host: 'api.portkey.ai', verdict: 'wrong_host', status: 403, code: '033', ms: 120, at: '2026-09-19T11:58:01Z' },
        { host: 'gw.example.internal', verdict: 'win', status: 200, code: '', ms: 88, at: '2026-09-19T11:58:03Z' },
      ],
    },
    integrations: [
      { row_id: 'portkey-int-1', slug: 'openai-marketplace', type: 'openai', gateway_model_count: 12, last_success_at: null, last_error: null, route_policy: 'auto' },
    ],
    providers: [
      { row_id: 'portkey-int-1', slug: 'anthropic-prod', name: 'Anthropic', type: 'anthropic', enabled: true, model_count: 11, models_preview: ['claude-opus-5', 'claude-sonnet-5'], truncated: true },
      { row_id: 'portkey-int-2', slug: 'openai-marketplace', name: 'OpenAI', type: 'openai', enabled: true, model_count: 96, models_preview: ['gpt-5.5', 'o4-mini'], truncated: false },
    ],
  }, extra || {});
}

// Strip the one <details data-gateway-details> subtree, then the tags, leaving
// exactly the text a user reads on the card face.
function faceTextOf(cardHtml) {
  const start = cardHtml.indexOf('<details data-gateway-details');
  assert.notEqual(start, -1, 'every card must carry one Details disclosure');
  const end = cardHtml.indexOf('</details>', start);
  assert.notEqual(end, -1);
  const face = cardHtml.slice(0, start) + cardHtml.slice(end + '</details>'.length);
  return face.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

const PORTKEY_STATES = [
  'disabled', 'resolving', 'unchecked', 'needs_data_plane_url', 'credential_rejected',
  'unreachable', 'scope_limited', 'no_models', 'connected', 'unknown',
];

// One fixed problem+remedy sentence per state — all ten of them,
// including the brain-fallback 'unknown'.
test('the gateway status line is one fixed sentence per state', () => {
  const h = loadGatewaysModule();
  const sentence = (state, extra) => h._portkeyStateSentence(gatewayFixture(state, extra));
  assert.equal(sentence('disabled'), 'Paused · Enable to use these models');
  assert.equal(sentence('resolving'), 'Checking the gateway…');
  assert.equal(sentence('unchecked'), 'Not checked yet · Check');
  assert.equal(sentence('needs_data_plane_url'), 'Which gateway URL does your team use?');
  assert.equal(sentence('credential_rejected'), 'Key rejected by the gateway · check the key in Portkey');
  assert.equal(sentence('unreachable'), "Can't reach gw.example.internal · check the URL or your VPN");
  assert.equal(sentence('scope_limited'), "This key can't list providers · models below are what it could reach; add a provider under Details if one is missing");
  assert.equal(sentence('no_models'), 'Connected, no models yet · Refresh under Details');
  // 11 + 96 registry rows across the two linked providers.
  assert.equal(sentence('connected'), 'Connected · 107 models · checked 2m ago');
  assert.equal(sentence('unknown'), 'Memda offline · showing last known models');
  // A state the server has not taught this client reads as unknown, never blank.
  assert.equal(sentence('quota_exhausted'), 'Memda offline · showing last known models');
  assert.equal(h._portkeyStateSentence({}), 'Memda offline · showing last known models');
});

// The face-vocabulary guard. Renders every state with the real
// renderer and asserts the plumbing never leaks out of Details.
test('the card face carries no plumbing vocabulary in any state', () => {
  const h = loadGatewaysModule();
  const banned = [
    'control plane', 'control-plane', 'data-plane', 'data_plane', 'control_plane', 'plane',
    'integration', 'slug', 'openai-marketplace', 'vendor', 'route policy', 'virtual key',
    'config id', 'pcfg_', 'key scope', 'discover',
  ];
  // "Gateway URL" is banned as a FIELD LABEL (plumbing); the sentence
  // "Which gateway URL does your team use?" is the one sanctioned use of the
  // words, so this term is matched case-sensitively.
  const bannedCased = ['Gateway URL'];
  for (const state of PORTKEY_STATES) {
    const gw = gatewayFixture(state);
    const face = faceTextOf(h._renderPortkeyGatewayCard(gw, [gw]));
    const lower = face.toLowerCase();
    for (const term of banned) {
      assert.equal(lower.includes(term), false, `state ${state}: face must not say "${term}" — face was: ${face}`);
    }
    for (const term of bannedCased) {
      assert.equal(face.includes(term), false, `state ${state}: face must not say "${term}" — face was: ${face}`);
    }
    assert.doesNotMatch(face, /\b(033|AB03|4\d\d)\b/, `state ${state}: raw codes belong in Diagnostics, not the face`);
  }
  // The banned terms are not simply missing from the card: they live in Details.
  const limited = gatewayFixture('scope_limited');
  const whole = h._renderPortkeyGatewayCard(limited, [limited]);
  assert.match(whole, /Route policy/);
  assert.match(whole, /Slug/);
  assert.match(whole, /AB03/);
  assert.match(whole, /033/);
});

// Exactly one serving sentence per card, one per the four shapes,
// and none at all when the offline payload carries serving: null.
test('the face renders exactly one serving sentence per serving shape', () => {
  const h = loadGatewaysModule();
  const primary = gatewayFixture('connected', { serving: { primary: true, types: ['anthropic'], fallback_for: [] } });
  assert.equal(h._portkeyServingSentence(primary), 'Serving sessions: anthropic (default)');
  const reachable = gatewayFixture('connected', { serving: { primary: false, types: ['anthropic', 'openai'], fallback_for: [] } });
  assert.equal(h._portkeyServingSentence(reachable), 'Serving sessions: anthropic, openai');
  const fallback = gatewayFixture('connected', { serving: { primary: false, types: [], fallback_for: ['openai'] } });
  assert.equal(h._portkeyServingSentence(fallback), 'Fallback for: openai');
  const unused = gatewayFixture('connected', { serving: { primary: false, types: [], fallback_for: [] } });
  assert.equal(h._portkeyServingSentence(unused), 'Not used by sessions');
  const offline = gatewayFixture('unknown', { serving: null });
  assert.equal(h._portkeyServingSentence(offline), '');

  for (const gw of [primary, reachable, fallback, unused]) {
    const face = faceTextOf(h._renderPortkeyGatewayCard(gw, [gw]));
    const matches = face.match(/Serving sessions:|Fallback for:|Not used by sessions/g) || [];
    assert.equal(matches.length, 1, `expected exactly one serving sentence, face was: ${face}`);
  }
  const offlineFace = faceTextOf(h._renderPortkeyGatewayCard(offline, [offline]));
  assert.doesNotMatch(offlineFace, /Serving sessions:|Fallback for:|Not used by sessions/);
});

// The key-kind phrase on the host line — present for scoped and
// workspace, absent for unknown (never a probe just to answer this).
test('key-kind phrase — scoped/workspace present, unknown absent', () => {
  const h = loadGatewaysModule();
  const scoped = gatewayFixture('connected', { key_kind: 'scoped', providers: [{ row_id: 'r1', slug: 's', name: 'Anthropic', type: 'anthropic', enabled: true, model_count: 1, models_preview: [], truncated: false }] });
  assert.equal(h._portkeyKeyKindPhrase(scoped, 1), 'scoped key · 1 provider');
  const workspace = gatewayFixture('connected', { key_kind: 'workspace' });
  assert.equal(h._portkeyKeyKindPhrase(workspace, 7), 'workspace key · 7 providers');
  const unknown = gatewayFixture('connected', { key_kind: 'unknown' });
  assert.equal(h._portkeyKeyKindPhrase(unknown, 1), '');
  assert.match(faceTextOf(h._renderPortkeyGatewayCard(scoped, [scoped])), /scoped key · 1 provider/);
  assert.doesNotMatch(faceTextOf(h._renderPortkeyGatewayCard(unknown, [unknown])), /key ·/);
});

// The dead probe_result Diagnostics render is gone.
test('no probe_result markup anywhere in the card', () => {
  const h = loadGatewaysModule();
  const gw = gatewayFixture('scope_limited');
  const whole = h._renderPortkeyGatewayCard(gw, [gw]);
  assert.doesNotMatch(whole, /probe_result/);
  assert.doesNotMatch(modelsGatewaysSource, /probe_result/);
});

// The face lists provider display names, counts and model ids.
test('providers render as name (count) + model ids on the face; slugs only inside Details', () => {
  const h = loadGatewaysModule();
  const gw = gatewayFixture('connected', {
    providers: [
      { row_id: 'r1', slug: 'anthropic-prod', name: 'Anthropic', type: 'anthropic', enabled: true, model_count: 5, models_preview: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5', 'claude-opus-4-1', 'claude-sonnet-3-7'], truncated: true },
      { row_id: 'r2', slug: 'openai-marketplace', name: 'OpenAI', type: 'openai', enabled: true, model_count: 5, models_preview: ['gpt-5.5', 'gpt-5.4', 'o4-mini', 'o3', 'gpt-5.1'], truncated: false },
      { row_id: 'r3', slug: 'google-vertex', name: 'Google Gemini', type: 'google', enabled: false, model_count: 5, models_preview: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-pro', 'gemini-2.0-flash', 'gemini-1.5-pro'], truncated: false },
    ],
    integrations: [],
  });
  const card = h._renderPortkeyGatewayCard(gw, [gw]);
  const face = faceTextOf(card);
  assert.match(face, /Anthropic \(5\)/);
  assert.match(face, /OpenAI \(5\)/);
  assert.match(face, /Google Gemini \(5\) \(off\)/);
  assert.match(face, /claude-opus-5 · claude-sonnet-5/);
  assert.match(face, /gemini-2\.5-pro · gemini-2\.5-flash/);
  // Only the truncated group offers to expand.
  assert.equal((face.match(/show all/g) || []).length, 1);
  assert.match(card, /data-portkey-show-all="anthropic-prod"/);
  // The slug itself is never read out on the face.
  assert.equal(face.includes('anthropic-prod'), false);
  assert.equal(face.includes('google-vertex'), false);
});

// A hashed-twin pair (same type+name) renders as ONE face
// line — the MAX of the members' counts, never the sum — with an "N slugs"
// chip; the card total uses the same grouped max.
test('hashed-twin providers group into one face line with max, not summed, model count', () => {
  const h = loadGatewaysModule();
  const gw = gatewayFixture('connected', {
    integrations: [],
    providers: [
      { row_id: 'r1', slug: 'aws-bedrock', name: 'AWS Bedrock', type: 'bedrock', enabled: true, model_count: 282, models_preview: ['claude-opus-5'], truncated: false },
      { row_id: 'r2', slug: 'aws-bedrock-5ddb02', name: 'AWS Bedrock', type: 'bedrock', enabled: true, model_count: 283, models_preview: ['claude-sonnet-5'], truncated: false },
    ],
  });
  const card = h._renderPortkeyGatewayCard(gw, [gw]);
  const face = faceTextOf(card);
  // One grouped line, not two "AWS Bedrock" lines.
  assert.equal((face.match(/AWS Bedrock/g) || []).length, 1);
  assert.match(face, /AWS Bedrock · 2 slugs · 283 models/);
  assert.equal(face.includes('565'), false, 'count must be the max, not the sum');
  // Both slugs are reachable (attribute values are stripped from `face`).
  assert.match(card, /aws-bedrock-5ddb02/);
  assert.match(card, /data-gateway-provider="aws-bedrock"/);
  // The card's grouped total uses the same max-per-group sum.
  assert.equal(h._portkeyGatewayModelCount(gw), 283);
});

// Check is hidden when there is nothing to talk to; Discover and
// Test no longer exist at all.
test('Check is hidden on disabled and unknown; Discover and Test no longer exist', () => {
  const h = loadGatewaysModule();
  assert.equal(h._portkeyGatewayOpsHidden({ state: 'disabled' }), true);
  assert.equal(h._portkeyGatewayOpsHidden({ state: 'unknown' }), true);
  assert.equal(h._portkeyGatewayOpsHidden({ state: 'connected' }), false);
  assert.equal(h._portkeyGatewayOpsHidden({ state: 'needs_data_plane_url' }), false);
  // A state this client cannot name reads as unknown — Check would be fired blind.
  assert.equal(h._portkeyGatewayOpsHidden({ state: 'quota_exhausted' }), true);
  assert.equal(h._portkeyGatewayOpsHidden({}), true);

  const disabled = gatewayFixture('disabled');
  assert.equal(h._renderPortkeyGatewayCard(disabled, [disabled]).includes('data-portkey-action="check"'), false);
  const connected = gatewayFixture('connected');
  assert.match(h._renderPortkeyGatewayCard(connected, [connected]), /data-portkey-action="check"/);
  assert.equal(modelsGatewaysSource.includes('data-discover-portkey'), false, 'the Discover button is deleted');
  assert.equal(modelsGatewaysSource.includes('discoverPortkeyGateway'), false, 'the Discover handler is deleted');
  assert.equal(modelsGatewaysSource.includes('data-test-portkey'), false, 'Test is replaced by Check');
  // The read-only candidate-host payload field the old "Use <host>"
  // buttons read from is deleted server-side entirely (never emitted), so
  // there is no field name left for the client to reference.
  assert.equal(/Use\s+<host>|saveGatewayDataPlaneUrl/.test(modelsGatewaysSource), false,
    'the Use <host> buttons and their candidate list are deleted');
});

test('last_error renders verbatim as "<plane> <status> <code> — <message>"', () => {
  const h = loadGatewaysModule();
  assert.equal(
    h._portkeyLastErrorText({ plane: 'data', status: 401, code: '033', message: 'wrong plane', at: '2026-09-17T00:00:00Z' }),
    'data 401 033 — wrong plane'
  );
  // An unreachable host has no status/code — no stray separators.
  assert.equal(h._portkeyLastErrorText({ plane: 'data', status: null, code: '', message: 'fetch failed' }), 'data — fetch failed');
  assert.equal(h._portkeyLastErrorText(null), '');
});

// A connected gateway's AB03 is a scope fact, not a plane failure.
test('AB03 on a connected gateway is not rendered as a last_error', () => {
  const h = loadGatewaysModule();
  const ab03 = { plane: 'control', status: 403, code: 'AB03', message: 'no provider list permission', at: '2026-09-17T00:00:00Z' };
  assert.equal(h._portkeyVisibleLastErrorText({ state: 'connected', last_error: ab03 }), '');
  assert.equal(
    h._portkeyVisibleLastErrorText({ state: 'connected', last_error: { plane: 'data', status: 500, code: '', message: 'boom' } }),
    'data 500 — boom'
  );
  assert.equal(
    h._portkeyVisibleLastErrorText({ state: 'scope_limited', last_error: ab03 }),
    'control 403 AB03 — no provider list permission'
  );
  assert.equal(h._portkeyVisibleLastErrorText({ state: 'connected' }), '');
});

// A row-level last_error may be an object — it must render through the
// same formatter, never through `.slice` on a non-string.
test('an object-valued row last_error renders through _portkeyLastErrorText instead of throwing', () => {
  const h = loadGatewaysModule();
  const gw = gatewayFixture('scope_limited', {
    integrations: [{ row_id: 'portkey-int-1', slug: 'openai-marketplace', type: 'openai', gateway_model_count: 0, last_success_at: null, route_policy: 'auto', last_error: { plane: 'data', status: 500, code: '', message: 'boom' } }],
  });
  const card = h._renderPortkeyGatewayCard(gw, [gw]);
  assert.match(card, /data 500 — boom/);
  // ...and the face stays clean.
  assert.equal(faceTextOf(card).includes('boom'), false);
});

// Source guard: the old always-true "Not connected" copy is gone.
// Fix : the Live-models cell is the only number interpolated
// into the table unescaped — it has to BE a number.
test('the integrations Live-models cell coerces its count to a number', () => {
  const h = loadGatewaysModule();
  const cellsFor = (count) => h._renderPortkeyIntegrationsTable({
    integrations: [{ row_id: 'r1', slug: 'openai-marketplace', type: 'openai', gateway_model_count: count }],
  });
  assert.match(cellsFor(12), />12</);
  assert.match(cellsFor('12'), />12</, 'a numeric string still reads as its count');
  assert.match(cellsFor(undefined), />0</);
  const hostile = cellsFor('<img src=x onerror=alert(1)>');
  assert.match(hostile, />0</);
  assert.equal(hostile.includes('<img'), false, 'a non-numeric count can never reach the markup');
});

test('the Gateways UI no longer contains the literal "Not connected"', () => {
  assert.equal(modelsTabSource.includes('Not connected'), false);
  assert.equal(modelsGatewaysSource.includes('Not connected'), false);
});

// Source guards: the POST-to-create base-URL save path is deleted.
test('the saveGatewayDataPlaneUrl POST path is deleted in favour of PATCH', () => {
  assert.equal(modelsTabSource.includes('saveGatewayDataPlaneUrl'), false, 'saveGatewayDataPlaneUrl must be deleted');
  assert.equal(modelsGatewaysSource.includes('saveGatewayDataPlaneUrl'), false);
  // The bare create route survives for exactly one thing — the bulk DELETE.
  const createRoute = "'/api/models/gateways/portkey?token='";
  for (let at = modelsGatewaysSource.indexOf(createRoute); at !== -1; at = modelsGatewaysSource.indexOf(createRoute, at + 1)) {
    assert.match(modelsGatewaysSource.slice(at, at + 140), /method: 'DELETE'/, 'the create route may only be used for the bulk DELETE');
  }
  assert.ok(modelsGatewaysSource.includes('function patchPortkeyGateway'), 'patchPortkeyGateway must exist');
  // The module may only ever name a reserved `example` host — any other
  // host name in its source is a private/company leak. (The per-file vendor list stays in
  // lint/source-pins.json; this keeps the guard in the file that renders the surface.)
  const hosts = [...modelsGatewaysSource.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)].map((m) => m[1]);
  assert.ok(hosts.every((host) => /(^|\.)example$/.test(host)), `only reserved example hosts may appear, saw ${hosts.join(', ')}`);
  assert.doesNotMatch(modelsGatewaysSource, /\b[a-z0-9-]+\.(?:internal|corp|lan)\b/i);
});

// Every gateway mutation is ONE PATCH on the identity route, and
// it re-renders ONLY its own card.
test('patchPortkeyGateway PATCHes the gateway by id and re-renders only its card', async () => {
  const gw = gatewayFixture('connected');
  const ok = loadGatewaysModuleWithCard(gw, (url, options) => {
    if (options && options.method === 'PATCH') {
      return new Response(JSON.stringify({ ok: true, gatewayId: gw.id, changed: ['label'], state: 'connected', resolution_started: false }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, gateway: gatewayFixture('connected', { label: 'renamed' }) }), { status: 200 });
  });
  await ok.context.runPortkeyCardAction(ok.card, gw, 'save', function() {
    return ok.context.patchPortkeyGateway(gw.id, { label: 'renamed' });
  });
  assert.equal(ok.calls[0].method, 'PATCH');
  assert.match(ok.calls[0].url, /\/api\/models\/gateways\/portkey\/portkey-gateway-team\?token=/);
  assert.deepEqual(ok.calls[0].body, { label: 'renamed' }, 'only the changed field is sent');
  // The PATCH carried no gateway payload, so the card refetches its own row.
  assert.equal(ok.calls.length, 2);
  assert.equal(ok.calls[1].method, 'GET');
  assert.equal(ok.card.__renders.length, 1, 'exactly one card re-render, and no panel reload');
  assert.match(ok.card.__renders[0], /renamed/);
  assert.equal(ok.card.dataset.busy, undefined, 'busy is always cleared');

  const bad = loadGatewaysModuleWithCard(gw, () => new Response(JSON.stringify({ error: 'baseUrl must be https' }), { status: 400 }));
  await bad.context.runPortkeyCardAction(bad.card, gw, 'save', function() {
    return bad.context.patchPortkeyGateway(gw.id, { baseUrl: 'http://nope' });
  });
  assert.equal(bad.calls.length, 1, 'a failed write is not followed by a refetch');
  assert.equal(bad.card.__renders.length, 1);
  assert.match(bad.card.__renders[0], /Save failed · baseUrl must be https/);
});

// Check starts a server-side resolution and the card polls ITSELF
// until the resolution settles. No panel reload, ever.
test('Check starts a resolution and polls its own card', async () => {
  const gw = gatewayFixture('unchecked');
  const states = ['resolving', 'resolving', 'connected'];
  let gets = 0;
  const run = loadGatewaysModuleWithCard(gw, (url, options) => {
    if (options && options.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, gatewayId: gw.id, state: 'resolving', resolution_started: true }), { status: 200 });
    }
    const state = states[Math.min(gets++, states.length - 1)];
    return new Response(JSON.stringify({ ok: true, gateway: gatewayFixture(state) }), { status: 200 });
  });
  await run.context.runPortkeyCardAction(run.card, gw, 'check', function() {
    return run.context.probePortkeyGateway(gw.id);
  });
  assert.match(run.calls[0].url, /\/api\/models\/gateways\/portkey\/portkey-gateway-team\/probe\?token=/);
  assert.equal(run.calls[0].method, 'POST');
  assert.equal(gets, 3, 'the card polls GET …/:id until the state leaves resolving');
  assert.equal(run.card.__renders.length, 3, 'one render per payload — the card, never the panel');
  assert.match(run.card.__renders[0], /Checking the gateway/);
  assert.match(run.card.__renders[2], /Connected · 107 models/);

  // A probe answered with an error renders inline on the card instead of
  // disappearing into a toast.
  const errored = loadGatewaysModuleWithCard(gw, () => new Response(JSON.stringify({ error: 'gateway not found' }), { status: 200 }));
  await errored.context.runPortkeyCardAction(errored.card, gw, 'check', function() {
    return errored.context.probePortkeyGateway(gw.id);
  });
  assert.equal(errored.card.__renders.length, 1);
  assert.match(errored.card.__renders[0], /Check failed · gateway not found/);
  assert.equal(errored.context.toasts.length, 0);
});

// The poll's per-answer re-render used to hand
// the buttons back while the card still read data-busy, so a second Check
// could start a second runner on top of the running poll.
test('a card that is busy stays disabled across poll re-renders and refuses a second action', async () => {
  const gw = gatewayFixture('unchecked');
  let settleNow = false;
  const run = loadGatewaysModuleWithClock(gw, (url, options) => {
    if (options && options.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, gatewayId: gw.id, state: 'resolving', resolution_started: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, gateway: gatewayFixture(settleNow ? 'connected' : 'resolving') }), { status: 200 });
  });
  const inFlight = run.context.runPortkeyCardAction(run.card, gw, 'check', function() {
    return run.context.probePortkeyGateway(gw.id);
  });
  await run.flush();
  assert.equal(run.card.dataset.busy, 'check', 'the card is busy for the whole poll window');
  assert.deepEqual(run.card.__buttons.map((b) => b.disabled), [true, true], 'the first render must not hand the buttons back');

  // One poll answer, still resolving: the card re-renders and stays disabled.
  await run.tick();
  assert.equal(run.card.dataset.busy, 'check');
  assert.deepEqual(run.card.__buttons.map((b) => b.disabled), [true, true]);

  // A second Check while the poll runs is a no-op — no request, no runner.
  const callsBefore = run.calls.length;
  // Not awaited on purpose: an unguarded second runner would start its own
  // poll and never settle on this test's clock. The assert is that it never
  // gets that far.
  const second = run.context.runPortkeyCardAction(run.card, gw, 'check', function() {
    return run.context.probePortkeyGateway(gw.id);
  });
  await run.flush();
  assert.equal(run.calls.length, callsBefore, 'the second action issues no request');
  assert.equal(run.timers.length, 1, 'and queues no second poll');
  assert.equal(run.card.dataset.busy, 'check', 'and does not clear the running action’s busy flag');
  assert.deepEqual(run.card.__buttons.map((b) => b.disabled), [true, true]);

  settleNow = true;
  await run.tick();
  await inFlight;
  await second;
  assert.equal(run.card.dataset.busy, undefined, 'busy clears when the poll settles');
  assert.deepEqual(run.card.__buttons.map((b) => b.disabled), [false, false], 'and the buttons come back');
  assert.match(run.card.__renders[run.card.__renders.length - 1], /Connected · 107 models/);
});

// `data-busy` lived only on the card ELEMENT, so a
// whole-section re-render (reloadPortkeyGatewaysSection after a create, a
// remove-all, a Memda list refresh) replaced that element mid-action with a
// fresh, ENABLED set of buttons — and the one-runner-per-card guard above
// stopped seeing the running action at all.
test('renderModelGateways re-applies busy to a card whose action is still running', async () => {
  const gw = gatewayFixture('unchecked');
  const run = loadGatewaysModuleWithClock(gw, (url, options) => {
    if (options && options.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, gatewayId: gw.id, state: 'resolving', resolution_started: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, gateway: gatewayFixture('resolving') }), { status: 200 });
  });
  const inFlight = run.context.runPortkeyCardAction(run.card, gw, 'check', function() {
    return run.context.probePortkeyGateway(gw.id);
  });
  await run.flush();
  assert.equal(run.card.dataset.busy, 'check');

  // What a whole-section re-render does to this card: a brand-new element
  // with no data-busy and a fresh, ENABLED set of buttons.
  delete run.card.dataset.busy;
  run.card.innerHTML = '<div>re-rendered by the section</div>';
  assert.deepEqual(run.card.__buttons.map((b) => b.disabled), [false, false], 'the fresh element really does hand the buttons back');

  run.context.renderModelGateways([gw]);
  assert.equal(run.card.dataset.busy, 'check', 'the section re-render restores data-busy from the module-level map');
  assert.deepEqual(run.card.__buttons.map((b) => b.disabled), [true, true], 'and the buttons stay disabled');

  // A second action on the re-rendered card is still refused.
  const callsBefore = run.calls.length;
  const second = run.context.runPortkeyCardAction(run.card, gw, 'check', function() {
    return run.context.probePortkeyGateway(gw.id);
  });
  await run.flush();
  assert.equal(run.calls.length, callsBefore, 'the second action issues no request');

  // Drain the poll so the action settles and the busy entry is released.
  for (let i = 0; i < 40 && run.card.dataset.busy; i += 1) await run.tick();
  await inFlight;
  await second;
  assert.equal(run.card.dataset.busy, undefined, 'busy clears when the action ends');
});

// A resolution that never settles left the card
// saying 'Checking the gateway…' forever.
test('a poll that outlives its 60 s budget says so on the card', async () => {
  const gw = gatewayFixture('unchecked');
  const run = loadGatewaysModuleWithClock(gw, (url, options) => {
    if (options && options.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, gatewayId: gw.id, state: 'resolving', resolution_started: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, gateway: gatewayFixture('resolving') }), { status: 200 });
  });
  const inFlight = run.context.runPortkeyCardAction(run.card, gw, 'check', function() {
    return run.context.probePortkeyGateway(gw.id);
  });
  await run.flush();
  let ticks = 0;
  while (await run.tick()) {
    ticks += 1;
    assert.ok(ticks < 60, 'the poll must not run forever');
  }
  await inFlight;
  assert.equal(run.clock(), 60000, 'the budget is 60 s of 2 s polls');
  assert.equal(ticks, 30);
  assert.match(run.card.__renders[run.card.__renders.length - 1], /Check failed · Still checking after 60 s · press Check to retry/);
  assert.equal(run.card.dataset.busy, undefined);
  assert.equal(run.context.toasts.length, 0, 'the timeout is inline on the card, not a toast');
});

// Fix renderModelGateways REASSIGNS _portkeyRenderedGateways,
// so a poll that outlives a section re-render must not write into the array it
// captured when it started.
test('a poll that outlives a section re-render writes into the CURRENT gateway list', async () => {
  const gw = gatewayFixture('unchecked');
  const states = ['resolving', 'connected'];
  let gets = 0;
  const run = loadGatewaysModuleWithClock(gw, (url, options) => {
    if (options && options.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, gatewayId: gw.id, state: 'resolving', resolution_started: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, gateway: gatewayFixture(states[Math.min(gets++, states.length - 1)]) }), { status: 200 });
  });
  const inFlight = run.context.runPortkeyCardAction(run.card, gw, 'check', function() {
    return run.context.probePortkeyGateway(gw.id);
  });
  await run.flush();
  // A section re-render lands mid-poll: a brand-new array replaces the one the
  // runner started with.
  const rerendered = [gatewayFixture('unchecked')];
  run.context._portkeyRenderedGateways = rerendered;
  while (await run.tick()) { /* drive the poll to its settled answer */ }
  await inFlight;
  assert.equal(rerendered[0].state, 'connected', 'the settled payload lands in the live list');
  assert.equal(run.context._portkeyGatewayById(gw.id).state, 'connected', 'so the card lookup is not stale');
});

// A failed Remove keeps the card and shows the inline error.
test('a failed Remove keeps the card and shows the inline error', async () => {
  const gw = gatewayFixture('connected');
  const run = loadGatewaysModuleWithCard(gw, () => new Response(JSON.stringify({ error: 'delete failed' }), { status: 500 }));
  await run.context.runPortkeyCardAction(run.card, gw, 'remove', function() {
    return run.context.removeOnePortkeyGateway(gw.id);
  }, { onSuccess: function() { run.card.remove(); } });
  assert.equal(run.calls[0].method, 'DELETE');
  assert.equal(run.card.removed, false, 'the card survives a failed Remove');
  assert.equal(run.card.__renders.length, 1);
  assert.match(run.card.__renders[0], /Remove failed · delete failed/);

  // ...and a successful Remove takes the card away without a panel reload.
  const okRun = loadGatewaysModuleWithCard(gw, () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  await okRun.context.runPortkeyCardAction(okRun.card, gw, 'remove', function() {
    return okRun.context.removeOnePortkeyGateway(gw.id);
  }, { onSuccess: function() { okRun.card.remove(); } });
  assert.equal(okRun.card.removed, true);
  assert.equal(okRun.card.__renders.length, 0);
});

// After a successful dialog Save the card refreshes
// itself. Only THAT GET failing is a "Refresh failed"; whatever happens inside
// the server's own resolution is reported as Check, the button that retries it.
test('refreshPortkeyGatewayCard says "Refresh failed" only when its own GET failed', async () => {
  const gw = gatewayFixture('connected');
  const bad = loadGatewaysModuleWithCard(gw, () => new Response(JSON.stringify({ error: 'gateway is gone' }), { status: 404 }));
  await bad.context.refreshPortkeyGatewayCard(gw.id);
  assert.equal(bad.calls.length, 1);
  assert.equal(bad.calls[0].method, 'GET');
  assert.match(bad.card.__renders[0], /Refresh failed · gateway is gone/);

  // The GET succeeds and the server is still resolving; the poll's GET then
  // fails. The save and the refresh both worked — the resolution did not.
  let gets = 0;
  const polled = loadGatewaysModuleWithCard(gw, () => {
    gets += 1;
    if (gets === 1) return new Response(JSON.stringify({ ok: true, gateway: gatewayFixture('resolving') }), { status: 200 });
    return new Response(JSON.stringify({ error: 'gateway unreachable' }), { status: 502 });
  });
  await polled.context.refreshPortkeyGatewayCard(gw.id);
  const last = polled.card.__renders[polled.card.__renders.length - 1];
  assert.match(last, /Check failed · gateway unreachable/);
  assert.equal(last.includes('Refresh failed'), false, 'the refresh itself did not fail');
  assert.equal(polled.card.dataset.busy, undefined);
});

// A shared API key names the OTHER gateway by its label.
test('duplicate_of renders "Same API key as <label>"', () => {
  const h = loadGatewaysModule();
  const list = [
    { id: 'portkey-gateway-prod', label: 'prod' },
    { id: 'portkey-gateway-team', label: 'team', duplicate_of: 'portkey-gateway-prod' },
  ];
  assert.equal(h._portkeyDuplicateNote(list[1], list), 'Same API key as prod');
  assert.equal(h._portkeyDuplicateNote(list[0], list), '');
  assert.equal(h._portkeyDuplicateNote({ id: 'a', duplicate_of: 'portkey-gateway-ghost' }, list), 'Same API key as portkey-gateway-ghost');
});

// Rows 3–4: the two source guards.
test('source guards — no showModelsPanel between the card-action markers; every await fetch( is followed by a res.ok check within 6 lines', () => {
  const begin = modelsGatewaysSource.indexOf('// -- card actions begin --');
  const end = modelsGatewaysSource.indexOf('// -- card actions end --');
  assert.notEqual(begin, -1, 'the card-action region must be marked');
  assert.ok(end > begin, 'the card-action region must be closed');
  assert.equal(modelsGatewaysSource.slice(begin, end).includes('showModelsPanel('), false,
    'no card action may reload the whole panel');
  assert.equal(modelsGatewaysSource.includes('showModelsPanel('), false,
    'the Gateways module never reloads the panel at all');

  const lines = modelsGatewaysSource.split('\n');
  let seen = 0;
  lines.forEach((line, index) => {
    if (!line.includes('await fetch(')) return;
    seen += 1;
    const window = lines.slice(index, index + 7).join('\n');
    assert.match(window, /res\.ok/, `unchecked fetch at models-gateways.js:${index + 1}`);
  });
  assert.ok(seen >= 1, 'the module must still make requests');
});

// A detected credential imports through the ONE
// generic route — a server-side POST that reloads the section from the fresh
// list; no dialog, nothing round-trips a key.
test('importDetectedCredential POSTs the generic import route and reloads the section (no dialog)', async () => {
  const gw = gatewayFixture('connected', { id: 'portkey-gateway-demo' });
  const calls = [];
  const section = { querySelector() { return null; }, querySelectorAll() { return []; } };
  const context = loadGatewaysModule({
    document: {
      getElementById(id) { return id === 'models-gateways-section' ? section : null; },
      createElement() { return makeHolder(); },
    },
    showAddProviderDialog() { throw new Error('importDetectedCredential must never open a dialog'); },
    async fetch(url, options) {
      calls.push({ url: String(url), method: (options && options.method) || 'GET' });
      if (String(url).indexOf('/api/setup/detected-credentials') >= 0) {
        return new Response(JSON.stringify({ detectors: [] }), { status: 200 });
      }
      if (String(url).indexOf('/import/') >= 0) {
        return new Response(JSON.stringify({ gateway: gw }), { status: 200 });
      }
      return new Response(JSON.stringify({ gateways: [gw] }), { status: 200 });
    },
  });
  await context.importDetectedCredential('example-gateway');
  // The import POST, the gateway-list reload, and the ONE detector-list fetch
  // the reload's section render asks for — never a second one.
  assert.equal(calls.length, 3);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\/api\/models\/gateways\/import\/example-gateway\?token=unit-token$/);
  assert.match(calls[1].url, /\/api\/models\/gateways\?/);
  assert.match(calls[2].url, /\/api\/setup\/detected-credentials\?/);
  assert.equal(context.toasts.length, 0);
});

// A 404 (nothing detected for that id any more) lands on the section's
// own inline error — the existing action-error pattern, never a toast-only
// failure.
test('importDetectedCredential shows the inline section error on 404', async () => {
  const errorNode = { textContent: '', style: {} };
  const context = loadGatewaysModule({
    document: {
      getElementById(id) {
        if (id !== 'models-gateways-section') return null;
        return { querySelector(sel) { return sel === '[data-gateways-section-error]' ? errorNode : null; } };
      },
    },
    showAddProviderDialog() { throw new Error('importDetectedCredential must never open a dialog'); },
    async fetch() {
      return new Response(JSON.stringify({ error: 'detected credential not found: example-gateway' }), { status: 404 });
    },
  });
  await context.importDetectedCredential('example-gateway');
  assert.match(errorNode.textContent, /detected credential not found: example-gateway/);
});

// The button reads what it does and takes its label from the
// DETECTOR (never a company literal), and only DETECTED credentials get one —
// the section wrapper, not the per-card renderer, owns this markup.
test('one generic Import button per DETECTED credential, labelled from the detector', () => {
  const context = loadGatewaysModule();
  const html = context._renderPortkeyGatewaysSectionHtml([], [
    { id: 'example-gateway', label: 'Example gateway', gateway: 'portkey', detected: true },
    { id: 'example-absent', label: 'Example absent', gateway: 'portkey', detected: false },
  ]);
  assert.match(html, /data-import-detector-id="example-gateway"[^>]*>Import Example gateway</);
  assert.equal(html.includes('example-absent'), false, 'a detector that found nothing gets no button');
  assert.equal(context._renderPortkeyGatewaysSectionHtml([], []).includes('data-import-detector-id'), false);
  assert.doesNotMatch(modelsGatewaysSource, /Import from Claude Code config/);
});

// ---------------------------------------------------------------------------
// The dialog — models-providers.js
// ---------------------------------------------------------------------------

// Call the production dialog entry point after its complete response executes.
// The DOM fixture captures the actual dialog markup; no body slice is evaluated.
async function buildPortkeyDialogHtml(editingGateway) {
  const start = modelsProvidersSource.indexOf('  var typeSelectHidden =');
  const end = modelsProvidersSource.indexOf('  inner.innerHTML = DOMPurify.sanitize(dialogHtml');
  assert.notEqual(start, -1, 'the dialog markup block moved');
  assert.ok(end > start, 'the dialog markup block moved');
  const advancedStart = modelsProvidersSource.indexOf('function _portkeyDialogAdvancedHtml');
  assert.notEqual(advancedStart, -1, '_portkeyDialogAdvancedHtml not found');
  const { createElement, parseHtmlFragment } = require('./helpers/mr-dom-shim');
  const body = createElement('body');
  const fields = new Map();
  let actualHtml = '';
  const document = {
    body,
    createElement(tag) {
      const element = createElement(tag);
      Object.defineProperty(element, 'innerHTML', {
        configurable: true,
        get: () => actualHtml,
        set(html) {
          actualHtml = html;
          const collect = node => {
            const id = node.getAttribute && node.getAttribute('id');
            if (id) fields.set(id, node);
            node.value = node.value || node.getAttribute && node.getAttribute('value') || '';
            for (const child of node.children || []) collect(child);
          };
          for (const node of parseHtmlFragment(html)) collect(node);
        },
      });
      return element;
    },
    getElementById: id => fields.get(id) || null,
    querySelector: () => null,
  };
  const context = {
    document, escHtml: _escHtmlStub, DOMPurify: { sanitize: value => value },
    _providerTypeName: type => String(type || ''),
    scanForProviderKeys() {}, // detection is a collaborator, not part of this markup fixture
  };
  runModelsPrograms(context, [providersProgram]);
  await context.showAddProviderDialog('', 'portkey', { existing: editingGateway || null });
  return actualHtml;
}

// The Portkey kind asks for a label, a key and an optional URL —
// nothing else. Asserted on the dialog's own markup, not on a flags object.
test('the Portkey dialog renders label, key and URL only in create mode, plus Advanced in edit mode', async () => {
  const create = await buildPortkeyDialogHtml(null);
  assert.deepEqual(visibleInputIds(create), ['new-provider-label', 'new-provider-key', 'new-provider-url'],
    'create mode shows exactly three inputs');
  assert.equal(create.includes('<details'), false, 'no Advanced disclosure on create');
  assert.equal(create.includes('new-provider-control-plane-url'), false);

  const edit = await buildPortkeyDialogHtml({ id: 'portkey-gateway-team' });
  assert.deepEqual(visibleInputIds(edit),
    ['new-provider-label', 'new-provider-key', 'new-provider-url', 'new-provider-control-plane-url'],
    'edit mode adds the control-plane row and nothing else');
  assert.equal((edit.match(/<details/g) || []).length, 1, 'exactly one Advanced disclosure');
  assert.match(edit, /<details id="new-provider-advanced"[\s\S]*<summary[^>]*>Advanced<\/summary>[\s\S]*id="new-provider-control-plane-url"[\s\S]*<\/details>/);

  // Config ID and Virtual key are off the Portkey path in BOTH modes —
  // the markup is gone, so nothing invisible can still be sent.
  for (const html of [create, edit]) {
    assert.equal(html.includes('new-provider-portkey-config'), false);
    assert.equal(html.includes('new-provider-portkey-virtual-key'), false);
    assert.equal(html.includes('Virtual key'), false);
    assert.equal(html.includes('Config ID'), false);
  }
  assert.equal(modelsProvidersSource.includes('_portkeyDialogRows'), false,
    'the dead row-flags object is gone; the markup is the single source of truth');

  // The three visible fields carry the copy.
  assert.match(modelsProvidersSource, /isPortkey \? 'Portkey API Key' : 'API Key'/);
  assert.match(modelsProvidersSource, /isPortkey \? 'Gateway URL \(optional\)' : 'Base URL \(optional\)'/);
  assert.match(modelsProvidersSource, /'Leave blank if your team uses api\.portkey\.ai'/);
});

// Fix Test Connection used to send an
// x-portkey-virtual-key the saved gateway never carries.
test('Test Connection on the Portkey kind sends the gateway key and no virtual key', () => {
  const collectStart = modelsProvidersSource.indexOf('function _collectNewProviderPayload');
  const collectEnd = modelsProvidersSource.indexOf('\n}', collectStart) + 2;
  assert.notEqual(collectStart, -1);
  const fields = {
    'add-provider-dialog': { dataset: { portkeyGateway: '1', pendingProviderType: 'openai' } },
    'new-provider-label': { value: 'team-prod' },
    'new-provider-name': { value: '' },
    'new-provider-key': { value: 'pk-live-123' },
    'new-provider-url': { value: 'https://gw.example.internal/v1' },
  };
  const context = {
    document: { getElementById(id) { return fields[id] || null; } },
    _providerTypeName(type) { return String(type || ''); },
    _portkeyDefaultBaseUrl() { return 'https://api.portkey.ai/v1'; },
  };
  runModelsPrograms(context, [providersProgram]);
  context.__collect = context._collectNewProviderPayload;
  const payload = context.__collect();
  assert.deepEqual(JSON.parse(payload.customHeaders), { 'x-portkey-api-key': 'pk-live-123' },
    'the key is the only Portkey header Test Connection can send');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'virtualKey'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'configId'), false);
  assert.equal(modelsProvidersSource.includes('x-portkey-virtual-key'), false,
    'no code path may attach a virtual key to a Portkey request');
  assert.equal(modelsProvidersSource.includes('x-portkey-config'), false);
});

// A blank Gateway URL must reach the server blank — the create
// body must carry no baseUrl key at all, so the server-side resolver
// gets its chance to run and fingerprint-alone dedupe applies.
test('a blank Gateway URL leaves baseUrl unset — the create body has no baseUrl key', () => {
  const collectStart = modelsProvidersSource.indexOf('function _collectNewProviderPayload');
  const collectEnd = modelsProvidersSource.indexOf('\n}', collectStart) + 2;
  assert.notEqual(collectStart, -1);
  const fields = {
    'add-provider-dialog': { dataset: { portkeyGateway: '1', pendingProviderType: 'openai' } },
    'new-provider-label': { value: 'team-prod' },
    'new-provider-name': { value: '' },
    'new-provider-key': { value: 'pk-live-123' },
    'new-provider-url': { value: '' },
  };
  const context = {
    document: { getElementById(id) { return fields[id] || null; } },
    _providerTypeName(type) { return String(type || ''); },
    _portkeyDefaultBaseUrl() {
      assert.fail('the gateway dialog must never fall back to a default base URL when left blank');
    },
  };
  runModelsPrograms(context, [providersProgram]);
  context.__collect = context._collectNewProviderPayload;
  const payload = context.__collect();
  assert.equal(payload.baseUrl, '');
  // What saveNewProvider actually sends: `baseUrl: payload.baseUrl || undefined`
  // — JSON.stringify drops an `undefined`-valued key entirely.
  const body = JSON.stringify({ label: payload.label, apiKey: payload.apiKey, baseUrl: payload.baseUrl || undefined });
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(body), 'baseUrl'), false,
    'a blank URL must not send baseUrl at all');
});

function loadPortkeyGatewayEditSave(fields, fetchImpl) {
  const patchStart = modelsProvidersSource.indexOf('function _portkeyGatewayPatchBody');
  const patchEnd = modelsProvidersSource.indexOf('\n}', patchStart) + 2;
  const statusStart = modelsProvidersSource.indexOf('function _setNewProviderStatusError');
  const statusEnd = modelsProvidersSource.indexOf('\n}', statusStart) + 2;
  const saveStart = modelsProvidersSource.indexOf('async function savePortkeyGatewayEdit');
  const saveEnd = modelsProvidersSource.indexOf('\n}', saveStart) + 2;
  assert.ok(patchStart >= 0 && statusStart >= 0 && saveStart >= 0);
  const status = { textContent: '', children: [], appendChild(node) { this.children.push(node); } };
  const cardErrors = [];
  const refreshes = [];
  const calls = [];
  const context = {
    Response,
    state: { token: 'unit-token' },
    status,
    cardErrors,
    refreshes,
    calls,
    document: {
      getElementById(id) { return id === 'new-provider-status' ? status : (fields[id] || null); },
      createElement() { return { style: {}, textContent: '' }; },
    },
    setPortkeyCardActionError(gatewayId, action, message) { cardErrors.push({ gatewayId, action, message }); },
    async refreshPortkeyGatewayCard(gatewayId) { refreshes.push(gatewayId); },
    async fetch(url, options) {
      calls.push({ url: String(url), method: options.method, body: JSON.parse(options.body) });
      return fetchImpl();
    },
  };
  runModelsPrograms(context, [providersProgram]);
  context.__run = context.savePortkeyGatewayEdit;
  return context;
}

const PORTKEY_EDIT_BASELINE = { label: 'team', baseUrl: 'https://gw.example/v1', controlPlaneUrl: 'https://api.portkey.ai/v1' };

function portkeyEditDialogStub() {
  const dlg = {
    removed: false,
    dataset: {
      portkeyEditGatewayId: 'portkey-gateway-team',
      portkeyEditBaseline: JSON.stringify(PORTKEY_EDIT_BASELINE),
    },
    remove() { this.removed = true; },
  };
  return dlg;
}

// An empty diff is not a save.
test('dialog Save with an empty diff shows "Nothing changed" and keeps the dialog open', async () => {
  const fields = {
    'new-provider-label': { value: 'team' },
    'new-provider-url': { value: 'https://gw.example/v1' },
    'new-provider-control-plane-url': { value: 'https://api.portkey.ai/v1' },
    'new-provider-key': { value: '' },
  };
  const context = loadPortkeyGatewayEditSave(fields, () => { throw new Error('no request may be sent for an empty diff'); });
  const dlg = portkeyEditDialogStub();
  await context.__run(dlg);
  assert.equal(context.calls.length, 0, 'an empty diff sends nothing');
  assert.equal(dlg.removed, false, 'the dialog stays open');
  assert.equal(context.status.children.length, 1);
  assert.equal(context.status.children[0].textContent, 'Nothing changed');
});

// A PATCH failure from the dialog lands on the card too.
test('a failed dialog Save keeps the inline status error and marks the card', async () => {
  const fields = {
    'new-provider-label': { value: 'renamed' },
    'new-provider-url': { value: 'https://gw.example/v1' },
    'new-provider-control-plane-url': { value: 'https://api.portkey.ai/v1' },
    'new-provider-key': { value: '' },
  };
  const bad = loadPortkeyGatewayEditSave(fields, () => new Response(JSON.stringify({ error: 'label already in use' }), { status: 409 }));
  const badDlg = portkeyEditDialogStub();
  await bad.__run(badDlg);
  assert.deepEqual(bad.calls[0].body, { label: 'renamed' }, 'only the changed field is sent');
  assert.equal(badDlg.removed, false);
  assert.equal(bad.status.children[0].textContent, 'label already in use');
  assert.deepEqual(bad.cardErrors, [{ gatewayId: 'portkey-gateway-team', action: 'edit', message: 'label already in use' }]);
  assert.equal(bad.refreshes.length, 0);

  const ok = loadPortkeyGatewayEditSave(fields, () => new Response(JSON.stringify({ ok: true, gatewayId: 'portkey-gateway-team', changed: ['label'], resolution_started: false }), { status: 200 }));
  const okDlg = portkeyEditDialogStub();
  await ok.__run(okDlg);
  assert.equal(okDlg.removed, true, 'a successful Save closes the dialog');
  assert.deepEqual(ok.refreshes, ['portkey-gateway-team'], 'the card refreshes itself — never the panel');
  assert.equal(ok.cardErrors.length, 0);
});

// The Ollama toggle used to optimistically patch _modelsLastProviders[].enabled
// right before calling showModelsPanel({force:true}) — a patch _modelsApplyOverviewPayload
// (the refetch's own handler) always overwrites with a brand-new array before any render
// reads it, so the patch was dead. Run wireLocalRuntimePanel for real (vm + stubbed DOM/fetch)
// and assert the toggle click leaves _modelsLastProviders' entry untouched — the refetch
// (showModelsPanel) is the only writer.
test('Ollama toggle click does not mutate _modelsLastProviders before the refetch', async () => {
  const start = html.indexOf('async function wireLocalRuntimePanel');
  const end = html.indexOf('function renderModelsHeader', start);
  assert.notEqual(start, -1, 'wireLocalRuntimePanel not found');
  assert.notEqual(end, -1, 'slice end for wireLocalRuntimePanel not found');

  const ollamaProvider = { type: 'ollama', enabled: 1 };
  const panelCalls = [];
  const detail = { textContent: '', style: {} };
  const toggleBtn = {
    dataset: { enabled: '1', reachable: '1' },
    style: {},
    disabled: false,
    textContent: '',
    _handlers: {},
    addEventListener(type, fn) { this._handlers[type] = fn; },
  };
  const retryBtn = { style: {}, disabled: false, addEventListener() {} };
  const panel = {
    dataset: {},
    querySelector(sel) {
      if (sel === '[data-local-runtime-detail]') return detail;
      if (sel === '[data-local-runtime-toggle]') return toggleBtn;
      if (sel === '[data-local-runtime-retry]') return retryBtn;
      return null;
    },
  };
  const context = {
    state: { token: 'unit-token' },
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    _fmtGB() { return '1.0 GB'; },
    showToast() {},
    _modelsLastProviders: [ollamaProvider],
    showModelsPanel(opts) { panelCalls.push(opts); },
    async fetch(url) {
      const u = String(url);
      if (u.includes('/api/models/local-runtime/toggle')) {
        return new Response(JSON.stringify({ ok: true, freedBytes: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({ enabled: true, available: true, residentBytes: 0, loaded: [] }), { status: 200 });
    },
  };
  runModelsPrograms(context, [tabProgram]);
  context.__run = context.wireLocalRuntimePanel;

  await context.__run(panel);
  assert.equal(typeof toggleBtn._handlers.click, 'function', 'toggle click handler not wired');
  await toggleBtn._handlers.click();

  assert.equal(panelCalls.length, 1, 'the toggle click must trigger exactly one showModelsPanel refetch');
  assert.equal(panelCalls[0].force, true);
  // The refetch (stubbed as a no-op here) is the only would-be writer of
  // _modelsLastProviders — the click handler itself must not have mutated it.
  assert.equal(ollamaProvider.enabled, 1, '_modelsLastProviders entry must not be mutated before the refetch');
});

// A provider save waits for the Memda restart it triggers instead of failing after 5 s.
test('memdaOwnerWrite waits for the restart to settle and allows 15 s', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const fn = server.slice(server.indexOf('async function memdaOwnerWrite('), server.indexOf('function createMemdaOwnerApiRequiredError'));
  const wait = fn.indexOf('memdaSupervisor.whenRestartSettled(');
  const req = fn.indexOf('requestMemdaJsonWithTimeout(');
  assert.ok(wait > 0 && wait < req, 'must await whenRestartSettled before the request');
  assert.match(fn, /requestMemdaJsonWithTimeout\(pathname, \{ method, body \}, 15000\)/);
});

test('provider save shows the restart text after 5 s and clears its timer on every exit', () => {
  const start = modelsProvidersSource.indexOf("getElementById('btn-save-edit-provider').addEventListener");
  const handler = modelsProvidersSource.slice(start, modelsProvidersSource.indexOf('deleteModelProvider', start));
  assert.match(handler, /setTimeout\(function\(\) \{ _modelsProviderEditStatus\('Saving ' \+ typeName \+ '\.\.\. Memda is restarting, this can take up to a minute\.', 'info'\); \}, 5000\)/);
  assert.equal((handler.match(/clearTimeout\(slowSaveTimer\)/g) || []).length, 2, 'cleared on success path and in catch');
});

// ---------------------------------------------------------------------------
// model-management maker cards (models-makers.js) and the Defaults panel (models-defaults.js).
// ---------------------------------------------------------------------------
function loadMakersAndDefaults(extra = {}) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const direct = loadProviderDirectHelpers();
  const calls = [];
  const context = {
    escHtml: esc,
    DOMPurify: { sanitize: (h) => h },
    state: { token: 'tok' },
    console,
    _modelsApiUrl: (p) => p + (p.includes('?') ? '&' : '?') + 'token=tok',
    _providerConnectionKind: direct._providerConnectionKind,
    _modelProviderIsManualDirectConnection: direct._modelProviderIsManualDirectConnection,
    _modelsProviderEnabled: () => true,
    _modelsProviderType: (p) => String(p.type || ''),
    _providerTypeName: (t) => String(t),
    _providerRoutePolicyLabel: (p) => String(p),
    _modelsSetupDefaultSelection: () => ({ type: '' }),
    fetchCalls: calls,
    ...extra,
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'models-makers.js'), 'utf8') + '\n'
    + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'models-defaults.js'), 'utf8'),
    context,
  );
  return context;
}

const JSON_RES = (status, body) => ({ ok: status < 400, status, json: async () => body });

test('the DeepSeek card shows 16 models and expanded routes carry Direct / Portkey labels', () => {
  const ctx = loadMakersAndDefaults();
  const maker = { maker: 'deepseek', display: 'DeepSeek', identity_count: 16, route_count: 54, direct_provider_types: ['deepseek'], has_direct: true, has_gateway: true, route_policy: 'auto' };
  ctx.MODELS_MAKERS.list = [maker];
  ctx.MODELS_MAKERS.expanded.deepseek = true;
  ctx.MODELS_MAKERS.detail.deepseek = Array.from({ length: 16 }, (_, i) => ({
    identity_id: 'deepseek/m' + i, display_name: 'Model ' + i,
    routes: [
      { registry_id: 'd' + i, connection_kind: 'direct', provider_name: 'DeepSeek', preferred: true },
      { registry_id: 'f' + i, connection_kind: 'portkey', provider_name: 'Fireworks', preferred: false },
      { registry_id: 'b' + i, connection_kind: 'portkey', provider_name: 'Bedrock', preferred: false },
    ],
  }));
  const card = ctx.modelsMakersCardHtml(maker, { byType: {}, shown: {}, health: {} });
  assert.match(card, /16 models/);
  assert.match(card, /Direct \+ Portkey/);
  assert.match(card, /data-maker-policy/);
  assert.match(card, /Portkey · Fireworks/);
  assert.match(card, /Portkey · Bedrock/);
  assert.equal((card.match(/data-route-label[^>]*>Direct</g) || []).length, 16);
  const noGateway = ctx.modelsMakersCardHtml({ ...maker, has_gateway: false }, { byType: {}, shown: {}, health: {} });
  assert.doesNotMatch(noGateway, /data-maker-policy/, 'U-f: no Access Route without a gateway route');
});

test('the header reads server counts and counts gateway rows by connection_kind', () => {
  const ctx = loadMakersAndDefaults();
  ctx.MODELS_MAKERS.list = [{ maker: 'a', identity_count: 3 }, { maker: 'b', identity_count: 4 }];
  const providers = [
    { id: 'p1', connection_kind: 'direct' },
    { id: 'g1', connection_kind: 'portkey', base_url: 'https://gateway.example.test/v1' },
    { id: 'g2', connection_kind: 'portkey', base_url: 'https://gateway.example.test/v1' },
  ];
  assert.equal(ctx.modelsMakersHeaderText(providers), '7 models · 2 makers · 1 connection · 2 gateways');
});

test('the Defaults panel renders three role rows; changing Background issues one PUT and re-renders that row', async () => {
  const roles = (bgModel) => ({
    roles: ['chat', 'coding', 'background'].map((role) => ({
      role, model_id: role === 'background' ? bgModel : 'model-chat', identity_id: 'id-' + role, registry_id: null, route_mode: 'auto', provider_type: 'anthropic', source: 'default', stale: false,
      price: { input_per_1m: 1, output_per_1m: 5, source: 'model-facts' }, tasks: [{ task: 't-' + role, override_registry_id: null, stale: false }],
      usage_7d: { requests: 12, cost_usd: 1.5, unpriced: 0 },
    })),
    strict_tasks: [], embeddings: { model: 'nomic' }, window: {},
  });
  const requests = [];
  let current = roles('haiku-old');
  const rowNode = { outerHTML: '', getAttribute: () => 'background', querySelectorAll: () => [], querySelector: () => null };
  const ctx = loadMakersAndDefaults({
    fetch: async (url, opts) => {
      requests.push({ url, method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : null });
      if (opts && opts.method === 'PUT') { current = roles('haiku-new'); return JSON_RES(200, { task_type: 'background' }); }
      return JSON_RES(200, current);
    },
  });
  ctx.MODELS_DEFAULTS.data = current;
  ctx.MODELS_DEFAULTS.host = { querySelector: () => rowNode, };
  const panel = ctx.modelsDefaultsPanelHtml();
  assert.equal((panel.match(/data-role-row="/g) || []).length, 3);
  assert.match(panel, /\$1\.00 in \/ \$5\.00 out per 1M/);
  assert.match(panel, /12 requests · \$1\.50 \(7d\)/);
  const row = { querySelector: () => null };
  // One choose = one PUT of the helper body — identity + route mode, and no registry id for an auto row.
  assert.equal((await ctx.modelsDefaultsApply('background', 'background', { identity_id: 'id-background', route: 'auto' }, row, {})).ok, true);
  const puts = requests.filter((r) => r.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.equal(puts[0].url.split('?')[0], '/api/models/defaults');
  assert.deepEqual(puts[0].body, { taskType: 'background', identityId: 'id-background', routeMode: 'auto' });
  assert.match(rowNode.outerHTML, /haiku-new/, 'that row is re-rendered from the re-read roles');
});

// ---------------------------------------------------------------------------
// unified-model-picker: the Defaults rows are CtmModelPicker.field mounts.
// ---------------------------------------------------------------------------
function defaultsRolesFixture(modelId = 'haiku-old') {
  return {
    roles: ['chat', 'coding', 'background'].map((role) => ({
      role, model_id: modelId, identity_id: 'id-' + role, registry_id: null, route_mode: 'auto', provider_type: 'anthropic',
      source: 'default', stale: false, price: { input_per_1m: 1, output_per_1m: 5 }, usage_7d: { requests: 0, cost_usd: 0, unpriced: 0 },
      tasks: [{ task: 't-' + role, override_registry_id: null, stale: false }],
    })),
    strict_tasks: [], embeddings: { model: 'nomic' }, window: {},
  };
}

test('every Defaults role and task row is a field mount — no <select> and no capped option list anywhere', () => {
  const ctx = loadMakersAndDefaults();
  ctx.MODELS_DEFAULTS.data = defaultsRolesFixture();
  const panel = ctx.modelsDefaultsPanelHtml();
  assert.equal((panel.match(/data-model-field/g) || []).length, 6, '3 role rows + 3 task rows, each one field host');
  assert.doesNotMatch(panel, /<select/, 'no surface lists models in a select');
  assert.match(panel, /data-role-purpose="role:coding"/);
  assert.match(panel, /data-role-purpose="role:chat"/);
  assert.match(panel, /data-role-purpose="task:t-coding"/);
  // The capped-select helpers deletes are gone from this file.
  assert.equal(typeof ctx.modelsDefaultsOptionList, 'undefined');
  assert.equal(typeof ctx._modelsDefaultsCtx, 'undefined');
  assert.equal(typeof ctx.modelsDefaultsAckHtml, 'undefined', 'the field owns the paid-route acknowledgement');
  assert.equal(typeof ctx._modelsDefaultsPickerHtml, 'undefined');
});

test('a row with the row\'s stored identity feeds {identity_id, route} to CtmModelPicker.field with its purpose', () => {
  const mounted = [];
  const ctx = loadMakersAndDefaults({
    CtmModelPicker: { field: (host, spec) => { mounted.push({ host, spec }); return { setValue: () => {}, setDisabled: () => {}, destroy: () => {} }; } },
  });
  ctx.MODELS_DEFAULTS.data = defaultsRolesFixture();
  const hosts = [];
  const rowEl = {
    getAttribute: () => 'coding',
    querySelector: (sel) => (sel === '[data-role-field]' ? hosts[0] : null),
    querySelectorAll: () => hosts.slice(1),
  };
  hosts.push({ appendChild: () => {} }, { appendChild: () => {} });
  hosts[1].getAttribute = () => 't-coding';
  ctx.modelsDefaultsWireRow(rowEl);
  assert.equal(mounted.length, 2, 'the role field and its task field');
  assert.equal(mounted[0].spec.purpose, 'role:coding');
  assert.deepEqual({ ...mounted[0].spec.value }, { identity_id: 'id-coding', route: 'auto' });
  assert.deepEqual({ ...mounted[0].spec.empty }, { label: 'Same as Chat' });
  assert.equal(mounted[1].spec.purpose, 'task:t-coding');
  assert.deepEqual({ ...mounted[1].spec.empty }, { label: 'Role default' });
});

test('a pinned route writes routeMode "pinned" plus the registry id, and a chat row writes taskType "chat"', async () => {
  const requests = [];
  const ctx = loadMakersAndDefaults({
    fetch: async (url, opts) => {
      requests.push({ url, method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : null });
      return opts && opts.method === 'PUT' ? JSON_RES(200, { ok: true }) : JSON_RES(200, defaultsRolesFixture());
    },
  });
  ctx.MODELS_DEFAULTS.data = defaultsRolesFixture();
  ctx.MODELS_DEFAULTS.host = { querySelector: () => null };
  const row = { querySelector: () => null };
  await ctx.modelsDefaultsApply('coding', null, { identity_id: 'id-coding', route: 'reg-pinned' }, row, {});
  await ctx.modelsDefaultsApply('chat', null, { identity_id: 'anthropic/claude-haiku-4-5', route: 'auto' }, row, {});
  const puts = requests.filter((r) => r.method === 'PUT');
  assert.deepEqual(puts[0].body, { taskType: 'coding', identityId: 'id-coding', routeMode: 'pinned', modelRegistryId: 'reg-pinned' });
  assert.equal(puts[1].body.taskType, 'chat', 'chat is a real model_defaults task');
  assert.equal(puts[1].body.identityId, 'anthropic/claude-haiku-4-5');
  assert.equal(puts[1].body.routeMode, 'auto');
  assert.equal(requests.filter((r) => r.url.includes('/api/setup/set-default')).length, 0, 'chat no longer uses the old default-provider route');
});

test('the paid-route 409 maps to {ok:false,needsAck:true,message} and the retry carries acknowledge_paid:true', async () => {
  const requests = [];
  const ctx = loadMakersAndDefaults({
    fetch: async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      requests.push({ method: (opts && opts.method) || 'GET', body });
      if (opts && opts.method === 'PUT') {
        return body.acknowledge_paid ? JSON_RES(200, { task_type: 'model_identity' }) : JSON_RES(409, { error: 'paid_route_needs_ack', estimated_calls: 12 });
      }
      return JSON_RES(200, defaultsRolesFixture());
    },
  });
  ctx.MODELS_DEFAULTS.data = defaultsRolesFixture();
  ctx.MODELS_DEFAULTS.host = { querySelector: () => null };
  const row = { querySelector: () => null };
  const first = await ctx.modelsDefaultsApply('model_identity', null, { identity_id: 'id-model_identity', route: 'auto' }, row, {});
  assert.equal(first.ok, false);
  assert.equal(first.needsAck, true);
  assert.match(first.message, /paid/i);
  assert.equal((await ctx.modelsDefaultsApply('model_identity', null, { identity_id: 'id-model_identity', route: 'auto' }, row, { acknowledgePaid: true })).ok, true);
  const retried = requests.filter((r) => r.method === 'PUT')[1];
  assert.equal(retried.body.acknowledge_paid, true);
  assert.equal(retried.body.taskType, 'model_identity');
});

test('the removed strings no longer exist anywhere under public/', () => {
  const banned = ['Manual + gateway', 'Tier Fallbacks', 'Make this provider the CTM / Memda default'];
  const walk = (dir, out) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (/\.(js|html|css)$/.test(entry.name)) out.push(full);
    }
    return out;
  };
  for (const file of walk(path.join(__dirname, '..', 'public'), [])) {
    const text = fs.readFileSync(file, 'utf8');
    for (const s of banned) assert.ok(!text.includes(s), `${s} still in ${path.relative(path.join(__dirname, '..'), file)}`);
  }
});

test('a failed route-pref PUT shows its error on the clicked row', async () => {
  const errEl = { textContent: '', style: {} };
  const btn = {
    disabled: false,
    getAttribute: (n) => ({ 'data-route-pref-identity': 'deepseek/m1', 'data-route-pref-registry': 'f1' }[n]),
    parentElement: { querySelector: (sel) => (sel === '[data-route-pref-error]' ? errEl : null) },
  };
  const ctx = loadMakersAndDefaults({ fetch: async () => JSON_RES(500, { error: 'boom' }) });
  await ctx.modelsMakersUseRoute(btn, {});
  assert.equal(errEl.textContent, 'Could not use this route: boom');
  assert.equal(errEl.style.display, 'block');
  assert.equal(btn.disabled, false);
});

test('U-l: Add model posts a manual registry row for the filtered integration and shows a failure inline', async () => {
  const errEl = { textContent: '', style: {} };
  const form = {
    getAttribute: () => 'prov-1',
    querySelector: (sel) => (sel === '[data-add-model-id]' ? { value: ' my-model ' } : errEl),
  };
  const sent = [];
  const ctx = loadMakersAndDefaults({
    _modelsLoadSeq: 1, _modelsRegistryLoaded: true, _ensureModelsRegistryLoaded: () => {},
    fetch: async (url, opts) => { sent.push(JSON.parse(opts.body)); return sent.length === 1 ? JSON_RES(200, { ok: true }) : JSON_RES(400, { error: 'unknown field' }); },
  });
  assert.equal(await ctx.modelsCatalogAddModel(form), true);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), { id: 'prov-1:my-model', providerId: 'prov-1', modelId: 'my-model', displayName: 'my-model', capabilities: ['chat'], enabled: true, source: 'manual' });
  assert.equal(await ctx.modelsCatalogAddModel(form), false);
  assert.match(errEl.textContent, /unknown field/);
});

// A Chat row with no stored identity of its own runs the provider default, so the field's
// empty label names the model the row header prints — never a bare "Choose a model" that hides it.
// Coding keeps the relative "Same as Chat" (plain while it is its own choice), and
// Background's empty row is the truthful "Not set" (it never follows chat).
test('the Chat field\'s empty label names the provider default the row header shows', () => {
  const mounted = [];
  const ctx = loadMakersAndDefaults({ CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } } });
  const row = { model_id: 'claude-haiku-4-5-20251001', identity_id: null, registry_id: null, route_mode: null };
  ['chat', 'coding', 'background'].forEach((role) => ctx._modelsDefaultsMountField({}, role, null, { ...row, role }, { querySelector: () => null }));
  assert.equal(mounted[0].value, null, 'no stored identity: the empty label is what the button shows');
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Provider default · claude-haiku-4-5-20251001' });
  assert.deepEqual({ ...mounted[1].empty }, { label: 'Same as Chat' });
  assert.deepEqual({ ...mounted[2].empty }, { label: 'Not set' });
});

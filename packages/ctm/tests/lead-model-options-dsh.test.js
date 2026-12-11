'use strict';

// The Lead tab's OPTIONS read for a DeepSeek Harness (`dsh`) session.
//
//   * `dsh` is a SUPPORTED agent, so the read answers 200 instead of `lead_switch_unsupported`.
//   * its rows are the Memda routes that can carry an ACP child — one `gateway` row per (route,
//     model), `route_id` always set — and nothing else is invented;
//   * when the live child is running, the models IT advertises come FIRST as `kind:'model'` rows with
//     NO `route_id` (an in-place `session/set_config_option`, never a relaunch), plus the child's own
//     effort levels as the body's `efforts`;
//   * dsh has no CLI config file, so its configured-global record is the state-only `absent` one and
//     neither reader is called;
//   * claude/codex/opencode answers are untouched.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createLeadModelOptions } = require('../lib/lead-model-options');

const CATALOG = [
  { model_id: 'claude-sonnet-5-5', display_name: 'Sonnet 5.5', provider_type: 'anthropic', enabled: 1, selectable: true, coding_capable: true },
];

const SESSIONS = {
  d1: { type: 'acp', agent: 'dsh' },
  c1: { type: 'pty', agent: 'claude' },
};

// The bridge's own `configOptions` (the shape tests/dsh-model-switch.test.js replays): the model
// option's values are JSON PAIRS `["<group>","<model>"]`, the effort option a flat select.
function pairFor(model) { return JSON.stringify(['anthropic', model]); }
function optionsFor(currentModel, effort = 'off') {
  return [
    {
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: pairFor(currentModel),
      options: [{
        group: 'anthropic', name: 'anthropic',
        options: [
          { value: pairFor('deepseek-v4p1-flash'), name: 'deepseek-v4p1-flash' },
          { value: pairFor('deepseek-v4p1-pro'), name: 'deepseek-v4p1-pro' },
        ],
      }],
    },
    {
      id: 'reasoning_effort', name: 'Reasoning effort', category: 'reasoning_effort', type: 'select', currentValue: effort,
      options: [{ value: 'off', name: 'off' }, { value: 'low', name: 'low' }, { value: 'high', name: 'high' }],
    },
  ];
}

const ROUTES = [
  { routeAlias: 'portkey-deepseek', name: 'Portkey DeepSeek', models: ['deepseek-v4p1-flash', 'deepseek-v4p1-pro'] },
  { routeAlias: 'anthropic-oauth', name: 'Anthropic OAuth', models: ['claude-sonnet-5-5'] },
];

function harness(over = {}) {
  const calls = { dshRoutes: 0, configOptions: 0, claudeSettings: 0, codexToml: 0, catalog: 0 };
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => { calls.catalog += 1; return Promise.resolve(CATALOG); },
    listCodexModels: () => Promise.resolve({ state: 'listed', models: [] }),
    readClaudeSettings: () => { calls.claudeSettings += 1; return null; },
    readCodexConfigToml: () => { calls.codexToml += 1; return null; },
    ...(Object.hasOwn(over, 'listDshRoutes') ? { listDshRoutes: over.listDshRoutes } : {
      listDshRoutes: () => { calls.dshRoutes += 1; return Promise.resolve(ROUTES); },
    }),
    ...(Object.hasOwn(over, 'getDshConfigOptions') ? { getDshConfigOptions: over.getDshConfigOptions } : {
      getDshConfigOptions: () => { calls.configOptions += 1; return over.configOptions || null; },
    }),
    now: () => 1_000,
  });
  return { svc, calls };
}

test('a dsh session is supported and answers one gateway row per (route, model)', async () => {
  const h = harness();
  const res = await h.svc.get('d1');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.agent, 'dsh');
  assert.equal(res.body.source, 'dsh-routes');
  assert.equal(res.body.not_switchable_count, null, 'no honest "hidden" count for dsh');
  assert.deepEqual(res.body.rows, [
    { kind: 'gateway', value: 'deepseek-v4p1-flash', route_id: 'portkey-deepseek', label: 'deepseek-v4p1-flash', sublabel: 'Portkey DeepSeek' },
    { kind: 'gateway', value: 'deepseek-v4p1-pro', route_id: 'portkey-deepseek', label: 'deepseek-v4p1-pro', sublabel: 'Portkey DeepSeek' },
    { kind: 'gateway', value: 'claude-sonnet-5-5', route_id: 'anthropic-oauth', label: 'claude-sonnet-5-5', sublabel: 'Anthropic OAuth' },
  ]);
  // dsh never takes the coding-catalog path: the rows are routes, not catalog rows.
  assert.equal(h.calls.catalog, 0);
});

test('the live child\'s own models come FIRST, with no route_id, plus its effort levels', async () => {
  const h = harness({ configOptions: optionsFor('deepseek-v4p1-flash') });
  const res = await h.svc.get('d1');
  assert.equal(res.status, 200);
  const inRoute = res.body.rows.filter((r) => r.kind === 'model');
  assert.deepEqual(inRoute, [
    { kind: 'model', value: 'deepseek-v4p1-flash', label: 'deepseek-v4p1-flash' },
    { kind: 'model', value: 'deepseek-v4p1-pro', label: 'deepseek-v4p1-pro' },
  ]);
  for (const row of inRoute) assert.equal(Object.hasOwn(row, 'route_id'), false, 'an in-route row never carries route_id');
  assert.deepEqual(res.body.rows.slice(0, 2), inRoute, 'the in-route rows lead the answer');
  assert.equal(res.body.rows.length, 5, 'the gateway rows follow');
  assert.deepEqual(res.body.efforts, { values: ['off', 'low', 'high'], model_default: null });
});

test('a dsh session with no running child gets gateway rows only', async () => {
  const h = harness({ getDshConfigOptions: () => null });
  const res = await h.svc.get('d1');
  assert.equal(res.status, 200);
  assert.ok(res.body.rows.every((r) => r.kind === 'gateway'));
  assert.equal(Object.hasOwn(res.body, 'efforts'), false, 'no effort block without a live child');
});

test('dsh publishes the state-only ABSENT config record and reads no file', async () => {
  const h = harness();
  const res = await h.svc.get('d1');
  assert.equal(res.body.cli_default, null, 'dsh has no configured global CTM may read');
  assert.match(res.body.config_revision, /^[a-f0-9]{64}$/);
  assert.equal(h.calls.claudeSettings, 0);
  assert.equal(h.calls.codexToml, 0);
});

test('a failing route reader is reported as list_error, never thrown', async () => {
  const h = harness({ listDshRoutes: () => Promise.reject(new Error('memda unreachable')) });
  const res = await h.svc.get('d1');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.rows, []);
  assert.match(res.body.list_error, /memda unreachable/);
});

test('the claude answer keeps its previous shape (aliases + catalog rows)', async () => {
  const h = harness();
  const res = await h.svc.get('c1');
  assert.equal(res.status, 200);
  assert.equal(res.body.agent, 'claude');
  assert.equal(res.body.source, 'aliases+catalog');
  assert.deepEqual(res.body.rows.slice(0, 4).map((r) => r.value), ['opus', 'sonnet', 'haiku', 'fable']);
  assert.equal(res.body.rows[0].kind, 'alias');
  assert.equal(res.body.rows.filter((r) => r.kind === 'alias').length, 4);
  assert.equal(res.body.rows[4].kind, 'model');
  assert.equal(res.body.rows[4].value, 'claude-sonnet-5-5');
  assert.equal(res.body.not_switchable_count, 0);
  assert.equal(h.calls.claudeSettings, 1, 'the claude reader still runs');
});

test('the route feed keeps only routable anthropic-messages routes with such deployments', () => {
  const { dshRoutesFromFeed } = require('../lib/lead-model-options');
  const feed = [
    {
      id: 'portkey-deepseek', upstream_apis: ['anthropic-messages'],
      model_deployments: [
        { wireModelId: 'deepseek-v4p1-flash', protocol: 'anthropic-messages', routeId: 'portkey-deepseek' },
        { wireModelId: 'deepseek-v4p1-flash', protocol: 'anthropic-messages', routeId: 'portkey-deepseek' },
      ],
    },
    // OpenAI-only route: not servable for an ACP child, so it is not offered.
    { id: 'openai-only', upstream_apis: ['openai-chat'], model_deployments: [{ wireModelId: 'gpt-5.6', protocol: 'openai-chat', routeId: 'openai-only' }] },
    // Right wire, no anthropic deployment: nothing to pick.
    { id: 'empty-anthropic', upstream_apis: ['anthropic-messages'], model_deployments: [] },
    // Not routable: never offered.
    { id: 'dead-route', routable: false, upstream_apis: ['anthropic-messages'], model_deployments: [{ wireModelId: 'x', protocol: 'anthropic-messages' }] },
  ];
  assert.deepEqual(dshRoutesFromFeed(feed), [
    { routeAlias: 'portkey-deepseek', name: 'portkey-deepseek', models: ['deepseek-v4p1-flash'] },
  ]);
  // The worker-route feed carries no display name, so the alias stands in for it.
  assert.deepEqual(dshRoutesFromFeed([{ id: 'r', name: 'Route R', upstream_apis: ['anthropic-messages'], model_deployments: [{ wireModelId: 'm', protocol: 'anthropic-messages' }] }]),
    [{ routeAlias: 'r', name: 'Route R', models: ['m'] }]);
});

test('an OPENCODE answer is untouched by the dsh branch', async () => {
  const svc = createLeadModelOptions({
    getSessionInfo: () => ({ type: 'pty', agent: 'opencode' }),
    loadCatalog: () => Promise.resolve([]),
    listCodexModels: () => Promise.resolve({ state: 'listed', models: [] }),
    listOpencodeModels: () => Promise.resolve([{ value: 'zai/glm-5.3', label: 'GLM 5.3' }]),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
  });
  const res = await svc.get('oc1');
  assert.equal(res.status, 200);
  assert.equal(res.body.source, 'opencode-cli');
  assert.deepEqual(res.body.rows, [{ value: 'zai/glm-5.3', label: 'GLM 5.3' }]);
  assert.equal(Object.hasOwn(res.body, 'efforts'), false);
});

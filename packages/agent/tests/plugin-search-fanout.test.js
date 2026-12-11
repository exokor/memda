'use strict';

// Unit half of the plugin search fan-out tests: deadline, failure isolation, row
// normalization, filters, fusion and the routing/mcp-tool helpers.
// All of it runs against a stub plugin host, so no plugin is ever loaded here.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  PLUGIN_SEARCH_DEADLINE_MS,
  searchPluginProviders,
  fusePluginResults,
  pluginRouteHits,
  pluginEmptyHints,
  pluginMcpTools,
} = require('../lib/plugin-search-fanout');

function row(overrides = {}) {
  return {
    id: 'p:1',
    source: 'prov',
    memory_type: 'note',
    content: 'hello world',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function host({ providers = [], rules = [], mcpTools = [] } = {}) {
  return {
    listSearchProviders: () => providers,
    listRouteRules: () => rules,
    listMcpTools: () => mcpTools,
  };
}

function provider(overrides = {}) {
  return {
    id: 'prov',
    label: 'Prov',
    memoryTypes: ['note'],
    pluginId: 'seam-fixture',
    search: async () => [row()],
    ...overrides,
  };
}

test('no providers ⇒ empty result without touching the host search', async () => {
  assert.deepEqual(await searchPluginProviders({ query: 'x', pluginHost: host() }), { results: [], sources: {}, gaps: [] });
});

test('a provider result is normalized and reported per source', async () => {
  const out = await searchPluginProviders({
    query: 'zebra',
    limit: 20,
    pluginHost: host({ providers: [provider()] }),
  });
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].id, 'p:1');
  assert.deepEqual(out.sources.prov, { searched: true, ok: true, count: 1, timed_out: false });
  assert.deepEqual(out.gaps, []);
});

test('rows missing id/source/content/timestamp are dropped and content is capped at 2000', async () => {
  const long = 'x'.repeat(5000);
  const out = await searchPluginProviders({
    query: 'q',
    pluginHost: host({
      providers: [provider({
        search: async () => [
          row(),
          row({ id: undefined }),
          row({ id: 'p:2', source: undefined }),
          row({ id: 'p:3', content: undefined }),
          row({ id: 'p:4', timestamp: undefined }),
          row({ id: 'p:5', content: long }),
        ],
      })],
    }),
  });
  assert.deepEqual(out.results.map((r) => r.id), ['p:1', 'p:5']);
  assert.equal(out.results[1].content.length, 2000);
});

test('filters.source skips a different provider without searching it', async () => {
  let searched = false;
  const out = await searchPluginProviders({
    query: 'q',
    filters: { source: 'other' },
    pluginHost: host({ providers: [provider({ search: async () => { searched = true; return [row()]; } })] }),
  });
  assert.equal(searched, false);
  assert.deepEqual(out.sources.prov, { searched: false, ok: false, count: 0, timed_out: false });
  assert.deepEqual(out.results, []);
});

test('filters.memory_type skips a provider that does not carry that type', async () => {
  let searched = false;
  const out = await searchPluginProviders({
    query: 'q',
    filters: { memory_type: 'message' },
    pluginHost: host({ providers: [provider({ search: async () => { searched = true; return [row()]; } })] }),
  });
  assert.equal(searched, false);
  assert.equal(out.sources.prov.searched, false);
});

test('filters.memory_type matching the provider searches it', async () => {
  const out = await searchPluginProviders({
    query: 'q',
    filters: { memory_type: 'note' },
    pluginHost: host({ providers: [provider()] }),
  });
  assert.equal(out.sources.prov.ok, true);
  assert.equal(out.results.length, 1);
});

test('a provider past deadlineMs times out: searched, ok:false, timed_out, one gap', async () => {
  // The never-resolving provider records the abort, so "the deadline won the race" is proven by
  // the signal state rather than by a wall-clock measurement.
  let aborted = null;
  const out = await searchPluginProviders({
    query: 'q',
    deadlineMs: 40,
    pluginHost: host({
      providers: [provider({
        search: ({ signal }) => new Promise(() => {
          signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        }),
      })],
    }),
  });
  assert.equal(aborted, true, 'the fan-out must abort the provider on the deadline');
  assert.deepEqual(out.sources.prov, { searched: true, ok: false, count: 0, timed_out: true });
  assert.deepEqual(out.gaps, [{ code: 'plugin_provider_timeout', provider: 'prov' }]);
  assert.deepEqual(out.results, []);
});

test('a rejecting provider is isolated: ok:false, truncated error, plugin_provider_failed gap', async () => {
  const out = await searchPluginProviders({
    query: 'q',
    pluginHost: host({ providers: [provider({ search: async () => { throw new Error('y'.repeat(500)); } })] }),
  });
  assert.equal(out.sources.prov.ok, false);
  assert.equal(out.sources.prov.searched, true);
  assert.equal(out.sources.prov.timed_out, false);
  assert.equal(out.sources.prov.error.length, 200);
  assert.deepEqual(out.gaps, [{ code: 'plugin_provider_failed', provider: 'prov' }]);
});

test('one failing provider does not stop the others', async () => {
  const out = await searchPluginProviders({
    query: 'q',
    pluginHost: host({
      providers: [
        provider({ id: 'bad', search: async () => { throw new Error('boom'); } }),
        provider({ id: 'good', search: async () => [row({ id: 'g:1', source: 'good' })] }),
      ],
    }),
  });
  assert.equal(out.sources.bad.ok, false);
  assert.equal(out.sources.good.ok, true);
  assert.equal(out.results.length, 1);
});

test('provider coverage.gaps are appended with the provider id', async () => {
  const out = await searchPluginProviders({
    query: 'q',
    pluginHost: host({
      providers: [provider({ search: async () => ({ results: [row()], coverage: { gaps: [{ code: 'truncated', next: 'cursor-1' }] } }) })],
    }),
  });
  assert.deepEqual(out.gaps, [{ code: 'truncated', next: 'cursor-1', provider: 'prov' }]);
  assert.equal(out.results.length, 1);
});

test('a host that throws on listSearchProviders degrades to an empty fan-out', async () => {
  const out = await searchPluginProviders({
    query: 'q',
    pluginHost: { listSearchProviders: () => { throw new Error('no host'); } },
  });
  assert.deepEqual(out, { results: [], sources: {}, gaps: [] });
});

test('fusePluginResults returns the brain array untouched when there is nothing to add', () => {
  const brain = [row({ id: 'b:1', source: 'brain' })];
  assert.equal(fusePluginResults(brain, [], 10), brain);
  const out = fusePluginResults(brain, [], 10);
  assert.deepEqual(out.map((r) => r.id), ['b:1']);
});

test('fusePluginResults fuses brain and plugin rows and dedupes by id', () => {
  const brain = [row({ id: 'shared' }), row({ id: 'b:2' })];
  const plugin = [row({ id: 'shared', source: 'prov' }), row({ id: 'p:9', source: 'prov' })];
  const out = fusePluginResults(brain, plugin, 10);
  const ids = out.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are deduped');
  assert.ok(ids.includes('p:9'), 'the plugin-only row survives');
  assert.ok(out.every((r) => typeof r._rrf_score === 'number'));
});

test('pluginRouteHits reports matched patterns and tools, lower-cased query', () => {
  const rules = [
    { name: 'seam_fixture_rule', patterns: [/\bzebra-quartz\b/], tools: ['seam_fixture_echo'], pluginId: 'seam-fixture' },
    { name: 'other_rule', patterns: [/\bnope\b/], tools: ['x'], pluginId: 'other' },
  ];
  assert.deepEqual(pluginRouteHits('what was the zebra-quartz thing', { pluginHost: host({ rules }) }), [
    { name: 'seam_fixture_rule', hits: ['\\bzebra-quartz\\b'], tools: ['seam_fixture_echo'] },
  ]);
  assert.deepEqual(pluginRouteHits('nothing here', { pluginHost: host({ rules }) }), []);
});

test('pluginEmptyHints names the plugin tool for empty or failed providers, and omits the rest', () => {
  const rules = [
    { name: 'seam_fixture_rule', patterns: [/\bzebra-quartz\b/], tools: ['seam_fixture_echo'], pluginId: 'seam-fixture' },
  ];
  const providers = [
    { id: 'seam-fixture', label: 'Seam fixture', memoryTypes: ['fixture_note'], pluginId: 'seam-fixture' },
    { id: 'tool-less', label: 'Tool less', memoryTypes: [], pluginId: 'no-rules' },
  ];
  const hints = pluginEmptyHints({
    'seam-fixture': { searched: true, ok: false, count: 0, timed_out: true },
    'tool-less': { searched: true, ok: true, count: 0, timed_out: false },
  }, { pluginHost: host({ providers, rules }) });
  assert.deepEqual(hints, ['Search Seam fixture directly with seam_fixture_echo']);

  const noHints = pluginEmptyHints({
    'seam-fixture': { searched: true, ok: true, count: 3, timed_out: false },
    'tool-less': { searched: false, ok: false, count: 0, timed_out: false },
  }, { pluginHost: host({ providers, rules }) });
  assert.deepEqual(noHints, []);
});

test('pluginMcpTools shapes exposed tools as registry tools with titles', () => {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const tools = pluginMcpTools({
    pluginHost: host({
      mcpTools: [
        { name: 'seam_fixture_echo', description: 'Echo', input_schema: { type: 'object' }, mcp: { expose: true, annotation: 'read_only' } },
      ],
    }),
    annotations: { read_only: readOnly, idempotent_write: { readOnlyHint: false } },
  });
  assert.deepEqual(tools, [{
    name: 'seam_fixture_echo',
    description: 'Echo',
    inputSchema: { type: 'object' },
    _annotation: readOnly,
    annotations: { title: 'Seam Fixture Echo', ...readOnly },
  }]);
});

test('pluginMcpTools degrades to [] when the host throws', () => {
  assert.deepEqual(pluginMcpTools({ pluginHost: { listMcpTools: () => { throw new Error('nope'); } } }), []);
});

test('PLUGIN_SEARCH_DEADLINE_MS is the documented 1500 ms default', () => {
  assert.equal(PLUGIN_SEARCH_DEADLINE_MS, 1500);
});

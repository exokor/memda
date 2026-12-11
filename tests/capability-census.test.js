'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  censusDigest,
  discoverEntrypoints,
  loadLiveRouteTable,
  presentUiFiles,
  selectContractScenarios,
} = require('../tools/capability-census');

function fixtureSources() {
  return {
    routeGolden: {
      table: [
        { group: 'sessions', method: 'POST', kind: 'exact', spec: '/api/sessions' },
        { group: 'diagnostics', method: 'GET', kind: 'prefix', spec: '/api/diagnostics/' },
      ],
    },
    wsGolden: { registry: ['input', 'memda-message'] },
    cliSource: `
      if (command === 'install') install(argv[1]);
      else if (command === 'update' || command === 'upgrade') update();
      else if (command === '--help' || command === '-h' || command === 'help') usage();
    `,
    mcpTools: [{ name: 'search_memories' }, { name: 'memda_context_pack' }],
    uiFiles: {
      'packages/ctm/public/index.html': '<button id="new-session">New session</button>',
      'packages/ctm/public/m/index.html': '<a data-tab="memda" href="#memda">Memda</a>',
    },
    appBundleSource: `
      const APP_BUNDLES = [
        { app: 'Coding Task Manager.app', bundleId: 'com.memda.ctm' },
      ];
      items.push({ path: launcher, id: 'com.memda.launcher', deep: true });
    `,
  };
}

test('discovers every registered entry-point class with stable IDs and source evidence', () => {
  const entries = discoverEntrypoints(fixtureSources());
  const ids = entries.map(entry => entry.id);
  // Ids come back sorted; the expected set is compared order-free because a brand rename of an id
  // (an exported tree) changes where it sorts, not whether it is discovered.
  assert.deepEqual(ids, [...ids].sort());
  assert.deepEqual([...ids].sort(), [
    'app:com.memda.ctm',
    'app:com.memda.launcher',
    'cli:help',
    'cli:install',
    'cli:update',
    'cli:upgrade',
    'http:GET:prefix:/api/diagnostics/',
    'http:POST:exact:/api/sessions',
    'mcp:search_memories',
    'mcp:memda_context_pack',
    'ui:packages/ctm/public/index.html#id:new-session',
    'ui:packages/ctm/public/m/index.html#data-tab:memda',
    'ws:input',
    'ws:memda-message',
  ].sort());
  assert.ok(entries.every(entry => entry.kind && entry.source && entry.locator));
});

test('census ordering and digest are deterministic', () => {
  const sources = fixtureSources();
  const first = discoverEntrypoints(sources);
  sources.routeGolden.table.reverse();
  sources.wsGolden.registry.reverse();
  sources.mcpTools.reverse();
  const second = discoverEntrypoints(sources);
  assert.deepEqual(second, first);
  assert.match(censusDigest(first), /^[a-f0-9]{64}$/);
  assert.equal(censusDigest(second), censusDigest(first));
});

test('repository HTTP discovery uses the live route table, not the checked-in golden', () => {
  let calls = 0;
  const table = [{ group: 'health', method: 'GET', kind: 'exact', spec: '/api/health' }];
  assert.equal(loadLiveRouteTable('/fixture', { buildTable: () => { calls += 1; return table; } }), table);
  assert.equal(calls, 1);
  const source = fs.readFileSync(path.join(__dirname, '..', 'tools', 'capability-census.js'), 'utf8');
  assert.match(source, /generate-route-golden\.js/);
  assert.doesNotMatch(source, /readJson\('packages\/ctm\/lint\/route-golden\.json'\)/);
});

test('repository UI discovery composes extracted modules into the logical dashboard surface', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'tools', 'capability-census.js'), 'utf8');
  assert.match(source, /readDashboardClientSource/);
  assert.match(source, /uiFiles\['packages\/ctm\/public\/index\.html'\]/);
});

test('a UI file the tree does not ship is not an input', () => {
  // The export does not carry one of the declared UI files, so the
  // exported tree keeps the declaration and carries no such file. The census must then simply not read
  // it -- by the tree's own existence rule, never by name. The fixture's paths are renames no layout
  // applies, so the rule this pins is the general one.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capability-census-ui-'));
  try {
    fs.mkdirSync(path.join(root, 'public'), { recursive: true });
    fs.writeFileSync(path.join(root, 'public', 'present.html'), '<button id="go">go</button>');
    assert.deepEqual(
      presentUiFiles(['public/present.html', 'public/absent.html'], root),
      ['public/present.html'],
    );
    assert.deepEqual(presentUiFiles(['public/absent.html'], root), [], 'no listed file present is an empty input set');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('contract selection covers named capability IDs in source, install, rollback, and canary lanes', () => {
  const capabilities = {
    capabilities: [
      { id: 'sessions.manage', acceptanceScenarios: ['session-create', 'session-reconnect'] },
      { id: 'install.lifecycle', acceptanceScenarios: ['install-fresh', 'install-rollback'] },
    ],
  };
  const contracts = {
    lanes: ['source', 'fresh-install', 'upgraded-install', 'rollback', 'canary'],
    scenarios: [
      { id: 'session-create', capabilityIds: ['sessions.manage'], lanes: ['source', 'fresh-install'] },
      { id: 'session-reconnect', capabilityIds: ['sessions.manage'], lanes: ['source', 'upgraded-install', 'canary'] },
      { id: 'install-fresh', capabilityIds: ['install.lifecycle'], lanes: ['fresh-install'] },
      { id: 'install-rollback', capabilityIds: ['install.lifecycle'], lanes: ['rollback'] },
    ],
  };
  assert.deepEqual(
    selectContractScenarios({ capabilities, contracts, lane: 'source', capabilityIds: ['sessions.manage'] }).map(x => x.id),
    ['session-create', 'session-reconnect'],
  );
  assert.deepEqual(
    selectContractScenarios({ capabilities, contracts, lane: 'rollback', capabilityIds: ['install.lifecycle'] }).map(x => x.id),
    ['install-rollback'],
  );
  assert.throws(
    () => selectContractScenarios({ capabilities, contracts, lane: 'unknown', capabilityIds: ['sessions.manage'] }),
    /unknown lane/,
  );
});

test('repository installer CLI and app identities survive canonical physical extraction', () => {
  const { loadRepositorySources } = require('../tools/capability-census');
  const expected = require('./fixtures/capability-entrypoints.json').entrypoints
    .filter(row => row.kind === 'cli' || row.kind === 'app');
  const actual = discoverEntrypoints(loadRepositorySources())
    .filter(row => row.kind === 'cli' || row.kind === 'app');
  assert.ok(expected.length > 0);
  assert.deepEqual(actual, expected, 'logical installer discovery preserves every identity and locator');
});

#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readDashboardClientSource } = require('../packages/ctm/bin/dashboard-client-source');
const { binScript } = require('../packages/shared/repo-root');
const { manifestFor, readLogicalSource } = require('./logical-source');

const REPO_ROOT = path.resolve(__dirname, '..');
const routeTableCache = new Map();
// The dashboard's DECLARATIVE UI surface: content paths, not proof of presence. The export routes
// some of them `personal` / `absent-at-base`, so the exported
// tree names an entry here and does not ship the file. The input set is therefore the tree's, decided
// by presentUiFiles() below, so an entry a layout omits is simply not read -- in either layout, for any
// file, and never by a per-file exception.
const UI_FILES = Object.freeze([
  'packages/ctm/public/index.html',
  'packages/ctm/public/ipad.html',
  'packages/ctm/public/prompts.html',
  'packages/ctm/public/setup.html',
  'packages/ctm/public/sr-diagnostic.html',
  'packages/ctm/public/m/index.html',
  'packages/ctm/public/m/claim.html',
]);

// The listed UI files this tree actually carries. A file the tree does not have is not an input, so the
// census never requires one -- the same "is it there?" rule the file's optional inputs use. In the
// source checkout every listed file exists, so the census reads exactly the declarative set.
function presentUiFiles(files = UI_FILES, repoRoot = REPO_ROOT) {
  return files.filter(file => fs.existsSync(path.join(repoRoot, file)));
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function entry(id, kind, source, locator, metadata = {}) {
  return { id, kind, source, locator, ...metadata };
}

function attrMap(text) {
  const attrs = {};
  const pattern = /([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of text.matchAll(pattern)) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function shortHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function uiLocator(tag, attrs, openingTag) {
  const named = [
    ['id', attrs.id],
    ['data-action', attrs['data-action']],
    ['data-tab', attrs['data-tab']],
    ['data-view', attrs['data-view']],
    ['name', attrs.name],
  ].find(([, value]) => value);
  if (named) return named[0] + ':' + named[1];
  if (attrs.onclick) {
    const call = attrs.onclick.match(/^\s*([A-Za-z_$][\w$]*)\s*\(/);
    return 'onclick:' + (call ? call[1] : shortHash(attrs.onclick));
  }
  if (tag === 'a' && attrs.href) return 'href:' + attrs.href;
  const normalized = openingTag.replace(/\s+/g, ' ').trim();
  return 'tag:' + tag + ':' + shortHash(normalized);
}

function discoverUiEntries(uiFiles) {
  const results = [];
  for (const file of Object.keys(uiFiles || {}).sort()) {
    const html = String(uiFiles[file] || '');
    const counts = new Map();
    const pattern = /<(button|a|input|select|textarea|form)\b([^>]*)>/gi;
    for (const match of html.matchAll(pattern)) {
      const tag = match[1].toLowerCase();
      const attrs = attrMap(match[2]);
      if (attrs.type === 'hidden' || attrs['aria-hidden'] === 'true') continue;
      const base = uiLocator(tag, attrs, match[0]);
      const count = (counts.get(base) || 0) + 1;
      counts.set(base, count);
      const locator = count === 1 ? base : base + '@' + count;
      results.push(entry('ui:' + file + '#' + locator, 'ui', file, locator, { element: tag }));
    }
  }
  return results;
}

function discoverCliEntries(source) {
  const names = new Set();
  const pattern = /command\s*===\s*(['"])([^'"]+)\1/g;
  for (const match of String(source || '').matchAll(pattern)) {
    const value = match[2];
    if (value.startsWith('-')) continue;
    names.add(value);
  }
  return [...names].map(name => entry(
    'cli:' + name,
    'cli',
    'packages/installer/bin/create-memda.js',
    name,
    { lifecycle: ['install', 'update', 'upgrade', 'uninstall'].includes(name) },
  ));
}

function discoverAppEntries(source) {
  const ids = new Set();
  for (const match of String(source || '').matchAll(/\bbundleId:\s*(['"])([^'"]+)\1/g)) ids.add(match[2]);
  for (const line of String(source || '').split('\n')) {
    if (!/items\.push\s*\(/.test(line)) continue;
    const match = line.match(/\bid:\s*(['"])([^'"]+)\1/);
    if (match) ids.add(match[2]);
  }
  return [...ids].map(id => entry('app:' + id, 'app', 'packages/installer/bin/create-memda.js', id));
}

function discoverEntrypoints({ routeGolden, wsGolden, cliSource, mcpTools, uiFiles, appBundleSource }) {
  const results = [];
  for (const route of routeGolden?.table || []) {
    const method = String(route.method || '').toUpperCase();
    results.push(entry(
      ['http', method, route.kind, route.spec].join(':'),
      'http',
      'packages/ctm/lint/route-golden.json',
      [route.group, method, route.kind, route.spec].join(' '),
      { group: route.group, method, routeKind: route.kind, spec: route.spec },
    ));
  }
  for (const type of wsGolden?.registry || []) {
    results.push(entry('ws:' + type, 'ws', 'packages/ctm/lint/ws-golden.json', type));
  }
  results.push(...discoverCliEntries(cliSource));
  for (const tool of mcpTools || []) {
    if (tool && tool.name) results.push(entry('mcp:' + tool.name, 'mcp', 'packages/agent/mcp-contract.js', tool.name));
  }
  results.push(...discoverUiEntries(uiFiles));
  results.push(...discoverAppEntries(appBundleSource));

  const byId = new Map();
  for (const row of results) {
    if (byId.has(row.id)) throw new Error('duplicate discovered entry point: ' + row.id);
    byId.set(row.id, row);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function loadLiveRouteTable(repoRoot = REPO_ROOT, options = {}) {
  if (typeof options.buildTable === 'function') return options.buildTable();
  const key = path.resolve(repoRoot);
  if (!routeTableCache.has(key)) {
    // The generator is a bin entry script, and the export renames that directory (`tools/` -> `tools/`),
    // so name it through packages/shared/repo-root's bin-dir probe instead of a `'bin'` literal that is true
    // only in tools (tools/layout-literal-lint.js; parity ratchet path literals).
    const generator = require(binScript('generate-route-golden.js', __dirname, { root: key }));
    routeTableCache.set(key, generator.buildTable());
  }
  return routeTableCache.get(key);
}

function loadRepositorySources(repoRoot = REPO_ROOT) {
  const readJson = relative => JSON.parse(fs.readFileSync(path.join(repoRoot, relative), 'utf8'));
  const readText = relative => fs.readFileSync(path.join(repoRoot, relative), 'utf8');
  const contractPath = path.join(repoRoot, 'packages/agent/mcp-contract.js');
  delete require.cache[require.resolve(contractPath)];
  const previousSlack = process.env.MEMDA_MCP_SLACK_READ;
  const previousNoPlugins = process.env.MEMDA_NO_PLUGINS;
  process.env.MEMDA_MCP_SLACK_READ = '1';
  // This is a CORE-surface census — plugin tools are owned by their plugins (plugins/ is
  // absent from the OSS export), so load the contract with plugins disabled and read the core
  // MCP_TOOLS. Mirrors the Slack-toggle save/restore above.
  process.env.MEMDA_NO_PLUGINS = '1';
  let mcpTools;
  try {
    mcpTools = require(contractPath).MCP_TOOLS;
  } finally {
    if (previousSlack === undefined) delete process.env.MEMDA_MCP_SLACK_READ;
    else process.env.MEMDA_MCP_SLACK_READ = previousSlack;
    if (previousNoPlugins === undefined) delete process.env.MEMDA_NO_PLUGINS;
    else process.env.MEMDA_NO_PLUGINS = previousNoPlugins;
  }
  const uiFiles = Object.fromEntries(presentUiFiles(UI_FILES, repoRoot).map(file => [file, readText(file)]));
  // index.html is composed from the dashboard's emitted client modules instead of read raw, so it is
  // composed only when the tree carries it -- the same presence rule as every other listed UI file.
  if (uiFiles['packages/ctm/public/index.html'] !== undefined) {
    uiFiles['packages/ctm/public/index.html'] = readDashboardClientSource(
      path.join(repoRoot, 'packages/ctm'),
    );
  }
  const installerEntry = 'packages/installer/bin/create-memda.js';
  const installerSource = manifestFor(installerEntry, { root: repoRoot })
    ? readLogicalSource(installerEntry, { root: repoRoot }) : readText(installerEntry);
  return {
    routeGolden: { table: loadLiveRouteTable(repoRoot) },
    wsGolden: readJson('packages/ctm/lint/ws-golden.json'),
    cliSource: installerSource,
    mcpTools,
    uiFiles,
    appBundleSource: installerSource,
  };
}

function discoverRepositoryEntrypoints(repoRoot = REPO_ROOT) {
  return discoverEntrypoints(loadRepositorySources(repoRoot));
}

function censusDigest(entrypoints) {
  const normalized = [...entrypoints]
    .map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)))
    .sort((a, b) => a.id.localeCompare(b.id));
  return crypto.createHash('sha256').update(stableJson(normalized)).digest('hex');
}

function selectContractScenarios({ capabilities, contracts, lane, capabilityIds }) {
  if (!Array.isArray(contracts?.lanes) || !contracts.lanes.includes(lane)) {
    throw new Error('unknown lane: ' + lane);
  }
  const known = new Set((capabilities?.capabilities || []).map(row => row.id));
  for (const id of capabilityIds || []) {
    if (!known.has(id)) throw new Error('unknown capability ID: ' + id);
  }
  const wanted = new Set(capabilityIds || []);
  return (contracts.scenarios || [])
    .filter(row => row.lanes.includes(lane) && row.capabilityIds.some(id => wanted.has(id)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function writeCensus(repoRoot = REPO_ROOT) {
  const entrypoints = discoverRepositoryEntrypoints(repoRoot);
  const payload = {
    schemaVersion: 1,
    digest: censusDigest(entrypoints),
    entrypoints,
  };
  const target = path.join(repoRoot, 'tests/fixtures/capability-entrypoints.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(payload, null, 2) + '\n');
  return { target, ...payload };
}

if (require.main === module) {
  const command = process.argv[2] || 'print';
  if (command === '--write' || command === 'write') {
    const result = writeCensus();
    console.log('[capability-census] wrote ' + result.entrypoints.length + ' entry points to ' + path.relative(REPO_ROOT, result.target));
    console.log('[capability-census] digest ' + result.digest);
  } else if (command === '--check' || command === 'check') {
    const expected = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tests/fixtures/capability-entrypoints.json'), 'utf8'));
    const actual = discoverRepositoryEntrypoints();
    const digest = censusDigest(actual);
    if (expected.digest !== digest || stableJson(expected.entrypoints) !== stableJson(actual)) {
      throw new Error('capability entry-point census is stale; run node tools/capability-census.js --write and classify every change');
    }
    console.log('[capability-census] PASS ' + actual.length + ' entry points ' + digest);
  } else {
    console.log(JSON.stringify({ schemaVersion: 1, entrypoints: discoverRepositoryEntrypoints() }, null, 2));
  }
}

module.exports = {
  UI_FILES,
  censusDigest,
  discoverEntrypoints,
  discoverRepositoryEntrypoints,
  loadLiveRouteTable,
  loadRepositorySources,
  presentUiFiles,
  selectContractScenarios,
  stableJson,
  writeCensus,
};

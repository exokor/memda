'use strict';

// packages/installer/tests/legacy-brand-unavailable.test.js — the EMPTY-brand behaviour.
//
// With no legacy-brand data file (a public tree) — or an unusable one — every consumer must still LOAD
// and expose "no legacy values": `available:false`, every string null, every list/object empty, every
// regex source the never-matching `(?!)`. Each case runs in its own child node process, because
// legacy-names.js reads the file ONCE at module load and node's require cache is per process. This file
// never requires a product module itself, so it never pins a brand.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const LEGACY_NAMES = path.join(REPO_ROOT, 'packages', 'installer', 'lib', 'legacy-names.js');
const SHARED = path.join(REPO_ROOT, 'packages', 'shared');
const LAUNCH_AGENTS = path.join(REPO_ROOT, 'packages', 'ctm', 'lib', 'access-methods', 'launch-agents.js');
const CREATE_MEMDA = path.join(REPO_ROOT, 'packages', 'installer', 'bin', 'create-memda.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-no-brand-'));
const ABSENT = path.join(TMP, 'does-not-exist.json');
const MALFORMED = path.join(TMP, 'malformed.json');
fs.writeFileSync(MALFORMED, '{ not json');

function runNode(script, { envValue } = {}) {
  return spawnSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    env: { ...process.env, MEMDA_LEGACY_BRAND_FILE: envValue },
    encoding: 'utf8',
  });
}

const EMPTY_SHAPE_SCRIPT = `
const ln = require(${JSON.stringify(LEGACY_NAMES)});
process.stdout.write(JSON.stringify({
  available: ln.available, loadError: ln.loadError, bare: ln.BARE_WORD,
  spellings: ln.SPELLINGS, relay: ln.RELAY_ORIGINS, keep: ln.KEEP_SPAN_SOURCES,
  identityPrefix: ln.IDENTITY_PREFIX, tools: ln.TOOLS_LAYOUT, toolsKeys: Object.keys(ln.TOOLS_LAYOUT),
  dev: ln.DEV_SESSION_ID_SOURCE, repo: ln.REPO_NAME_SOURCE,
  legacyKeys: Object.keys(ln.legacy), legacy: ln.legacy,
  env: ln.envName('API_TOKEN', true), tool: ln.toolName('fact'),
  emptyExport: ln.EMPTY_LEGACY && ln.EMPTY_LEGACY.available,
}));
`;

function assertEmptyShape(shape, { loadErrorSet }) {
  assert.equal(shape.available, false);
  if (loadErrorSet) assert.equal(typeof shape.loadError, 'string');
  else assert.equal(shape.loadError, null);
  assert.equal(shape.bare, null);
  assert.deepEqual(shape.spellings, []);
  assert.deepEqual(shape.relay, []);
  assert.deepEqual(shape.keep, []);
  assert.equal(shape.identityPrefix, null);
  assert.deepEqual(shape.tools, {});
  assert.deepEqual(shape.toolsKeys, []);
  assert.equal(shape.dev, '(?!)');
  assert.equal(shape.repo, '(?!)');
  assert.equal(shape.env, null);
  assert.equal(shape.tool, null);
  assert.equal(shape.emptyExport, false);
  // the legacy table keeps the same keys, with null/empty values
  assert.deepEqual(shape.legacyKeys, [
    'retiredEnvNames', 'homeDirName', 'spellings', 'ossBrandSpellings', 'brainDbFile',
    'brainIdentityFile', 'brainDataDirEnv', 'identityPrefix', 'sessionAgentKinds',
    'generatedSessionTitle', 'stateDirId', 'projectEntryLabel', 'routingMarkers', 'serviceLabel',
    'hotkeyLabel', 'hotkeyBundleId', 'relayClientLabel', 'serviceUnit', 'checkoutServiceUnit',
    'dataDirEnvKeys', 'ownsProcessEnvKeys', 'binDirName', 'slackTokenFileName', 'mcpTokensDirName',
    'mcpServerName', 'pluginManifestKey', 'pluginsManifestName', 'mcpToolNames', 'pluginMcpToolNames',
  ]);
  assert.equal(shape.legacy.homeDirName, null);
  assert.equal(shape.legacy.identityPrefix, null);
  assert.deepEqual(shape.legacy.spellings, []);
  assert.deepEqual(shape.legacy.mcpToolNames, []);
  assert.deepEqual(shape.legacy.pluginMcpToolNames, {});
}

test('an absent data file yields the empty shape', () => {
  const r = runNode(EMPTY_SHAPE_SCRIPT, { envValue: ABSENT });
  assert.equal(r.status, 0, r.stderr);
  assertEmptyShape(JSON.parse(r.stdout), { loadErrorSet: false });
});

test('a malformed data file yields the empty shape with loadError set (no throw)', () => {
  const r = runNode(EMPTY_SHAPE_SCRIPT, { envValue: MALFORMED });
  assert.equal(r.status, 0, r.stderr);
  assertEmptyShape(JSON.parse(r.stdout), { loadErrorSet: true });
});

test('every consumer still loads with no brand configured', () => {
  const script = [
    `require(${JSON.stringify(path.join(SHARED, 'session-id.js'))});`,
    `require(${JSON.stringify(path.join(SHARED, 'transcript-record-type.js'))});`,
    `require(${JSON.stringify(path.join(SHARED, 'repo-root.js'))});`,
    `require(${JSON.stringify(LAUNCH_AGENTS)});`,
    'process.stdout.write("loaded");',
  ].join('\n');
  const r = runNode(script, { envValue: ABSENT });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'loaded');
});

test('with no brand configured the service names fall back to the public ones and a darwin plan renders', () => {
  const brand = path.join(REPO_ROOT, 'packages', 'installer', 'lib', 'brand.js');
  const unit = path.join(REPO_ROOT, 'packages', 'installer', 'lib', 'service-unit.js');
  const script = `
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { CURRENT } = require(${JSON.stringify(brand)});
const SU = require(${JSON.stringify(unit)});
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-no-brand-svc-'));
const ctm = path.join(home, 'checkout', 'packages', 'ctm');
fs.mkdirSync(ctm, { recursive: true });
fs.writeFileSync(path.join(ctm, 'server.js'), '');
const plan = SU.planServiceInstall({ platform: 'darwin', home, checkout: path.join(home, 'checkout'), nodeBin: '/opt/node/bin/node', port: 3456, uid: 501 });
fs.rmSync(home, { recursive: true, force: true });
process.stdout.write(JSON.stringify({ label: CURRENT.serviceLabel, unit: CURRENT.checkoutServiceUnit, bin: CURRENT.binDirName,
  serviceName: plan.serviceName, launcher: path.relative(home, plan.manifest.launcher) }));`;
  const r = runNode(script, { envValue: ABSENT });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    label: 'com.memda.server', unit: 'memda.service', bin: 'bin',
    serviceName: 'com.memda.server', launcher: path.join('.memda', 'bin', 'ctm-service.sh'),
  });
});

test('homeDirCandidates lists only the current home with no brand configured', () => {
  const brand = path.join(REPO_ROOT, 'packages', 'installer', 'lib', 'brand.js');
  const script = `process.stdout.write(JSON.stringify(require(${JSON.stringify(brand)}).homeDirCandidates('/h')));`;
  const r = runNode(script, { envValue: ABSENT });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [path.join('/h', '.memda')]);
});

test('the protected-label regex does not match an arbitrary label with no brand configured', () => {
  const script = `
    const { PROTECTED_LABEL_RE, LEGACY_LABEL_DOMAIN } = require(${JSON.stringify(LAUNCH_AGENTS)});
    process.stdout.write(JSON.stringify({
      domain: LEGACY_LABEL_DOMAIN,
      matchesEmptyBranch: PROTECTED_LABEL_RE.test('com..x'),
      matchesArbitrary: PROTECTED_LABEL_RE.test('com.example.agent'),
      matchesCtm: PROTECTED_LABEL_RE.test('com.ctm.server'),
      matchesMemda: PROTECTED_LABEL_RE.test('com.memda.server'),
      source: PROTECTED_LABEL_RE.source,
    }));
  `;
  const r = runNode(script, { envValue: ABSENT });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.domain, null);
  assert.equal(out.matchesEmptyBranch, false, 'the regex became com\\.(ctm||memda)\\. and matches everything');
  assert.equal(out.matchesArbitrary, false);
  assert.equal(out.matchesCtm, true);
  assert.equal(out.matchesMemda, true);
  assert.equal(out.source.includes('||'), false);
});

test('the migrate CLI refuses with exit 2 and the documented message', () => {
  const r = spawnSync(process.execPath, [CREATE_MEMDA, 'migrate', '--from', '/nonexistent/.memda', '--home', path.join(TMP, 'home')], {
    cwd: REPO_ROOT,
    env: { ...process.env, MEMDA_LEGACY_BRAND_FILE: ABSENT },
    encoding: 'utf8',
  });
  assert.equal(r.status, 2, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.match(r.stderr, /no legacy brand configured \(set MEMDA_LEGACY_BRAND_FILE or write ~\/\.memda\/overlays\/personal\/legacy-brand\.json\)/);
});

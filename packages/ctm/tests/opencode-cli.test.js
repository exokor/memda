'use strict';

// Tests for lib/opencode-cli.js. No network, no real `opencode` binary, no
// top-level process.env mutation: version/catalog calls inject a fake `execFile`
// and the bin name `opencode-test-fake` (which resolves to nothing, so cache keys
// stay plain strings); the line tests build a throwaway tree under os.tmpdir()
// and discover the binary through an injected `env.PATH`. The `injectNativeAgentModelArgs`
// cases live here too (they used to be a separate file), with `lineOf` injected so
// no real binary is consulted.

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  opencodeVersion,
  opencodeCatalog,
  opencodeLine,
  primeOpencodeLine,
  peekOpencodeLine,
  opencodeRow,
  parseModelsVerbose,
  parseModelsList,
  _resetOpencodeCliCache,
  VERSION_TIMEOUT_MS,
  CATALOG_TIMEOUT_MS,
  CATALOG_CACHE_MS,
} = require('../lib/opencode-cli');
const { injectNativeAgentModelArgs } = require('../lib/native-agent-model-args');

const FIXTURE = path.join(__dirname, 'fixtures', 'opencode-models-verbose-1.19.5.txt');
const FAKE_BIN = 'opencode-test-fake';
const FIXTURE_STDOUT = fs.readFileSync(FIXTURE, 'utf8');

// The injected `execFile` stand-in. Deliberately NOT named `execFile(` so this
// file keeps classifying as a unit test (see tools/classify-test-tier.js).
function fakeRun(plan, calls) {
  return (bin, argv, options, cb) => {
    if (calls) calls.push({ bin, argv, options });
    if (plan.hang) return; // never calls back — the module's own timer must settle
    if (plan.error) { cb(plan.error); return; }
    cb(null, plan.stdout == null ? '' : plan.stdout, plan.stderr || '');
  };
}

beforeEach(() => { _resetOpencodeCliCache(); });

// ---------------------------------------------------------------- Version

test('opencodeVersion parses `1.19.5` as a v1 version', async () => {
  const calls = [];
  const version = await opencodeVersion({
    bin: FAKE_BIN,
    env: {},
    execFile: fakeRun({ stdout: '1.19.5\n' }, calls),
  });
  assert.deepEqual(version, { major: 1, minor: 19, patch: 5, raw: '1.19.5', line: 'v1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, FAKE_BIN);
  assert.deepEqual(calls[0].argv, ['--version']);
  assert.equal(calls[0].options.timeout, VERSION_TIMEOUT_MS);
  assert.equal(calls[0].options.maxBuffer, 8 * 1024 * 1024);
  assert.equal(calls[0].options.windowsHide, true);
  assert.deepEqual(calls[0].options.env, {});
});

test('opencodeVersion parses `opencode v2.2.0` as a v2 version', async () => {
  const version = await opencodeVersion({
    bin: FAKE_BIN,
    env: {},
    execFile: fakeRun({ stdout: 'opencode v2.2.0\n' }),
  });
  assert.deepEqual(version, { major: 2, minor: 2, patch: 0, raw: '2.2.0', line: 'v2' });
});

test('opencodeVersion treats major 0 as v1 and picks the first x.y.z', async () => {
  const version = await opencodeVersion({
    bin: FAKE_BIN,
    env: {},
    execFile: fakeRun({ stdout: 'warning: 0.9.3-beta\ninstalled 0.9.3\n' }),
  });
  assert.deepEqual(version, { major: 0, minor: 9, patch: 3, raw: '0.9.3', line: 'v1' });
});

test('opencodeVersion resolves null for empty, garbage, and erroring output', async () => {
  const empty = await opencodeVersion({ bin: FAKE_BIN, env: {}, execFile: fakeRun({ stdout: '' }) });
  assert.equal(empty, null);

  const garbage = await opencodeVersion({ bin: FAKE_BIN, env: {}, execFile: fakeRun({ stdout: 'opencode: command not found\n' }) });
  assert.equal(garbage, null);

  const failed = await opencodeVersion({
    bin: FAKE_BIN,
    env: {},
    execFile: fakeRun({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }),
  });
  assert.equal(failed, null);
});

// ------------------------------------------------------------ Timeouts

test('opencodeVersion resolves null when execFile never calls back', async () => {
  const version = await opencodeVersion({
    bin: FAKE_BIN,
    env: {},
    execFile: fakeRun({ hang: true }),
    timeoutMs: 20,
  });
  assert.equal(version, null);
});

test('opencodeCatalog rejects with opencode_catalog_unavailable when execFile never calls back', async () => {
  await assert.rejects(
    opencodeCatalog({ bin: FAKE_BIN, env: {}, execFile: fakeRun({ hang: true }), timeoutMs: 20 }),
    (err) => {
      assert.equal(err.code, 'opencode_catalog_unavailable');
      assert.ok(err.cause, 'the timeout error is preserved as .cause');
      return true;
    },
  );
});

test('opencodeCatalog rejects with opencode_catalog_unavailable on execFile error and on empty output', async () => {
  await assert.rejects(
    opencodeCatalog({
      bin: FAKE_BIN,
      env: {},
      execFile: fakeRun({ error: Object.assign(new Error('boom'), { code: 'ENOENT' }) }),
    }),
    (err) => {
      assert.equal(err.code, 'opencode_catalog_unavailable');
      assert.equal(err.cause.message, 'boom');
      return true;
    },
  );
  await assert.rejects(
    opencodeCatalog({ bin: FAKE_BIN, env: {}, execFile: fakeRun({ stdout: 'not a catalog\n' }) }),
    (err) => err.code === 'opencode_catalog_unavailable',
  );
});

// ------------------------------------------------------------- Catalog

test('opencodeCatalog parses the captured 1.19.5 fixture: 6 rows, deprecated dropped, sorted by label', async () => {
  const calls = [];
  const rows = await opencodeCatalog({
    bin: FAKE_BIN,
    env: {},
    execFile: fakeRun({ stdout: FIXTURE_STDOUT }, calls),
  });
  assert.deepEqual(calls[0].argv, ['models', '--verbose']);
  assert.equal(calls[0].options.timeout, CATALOG_TIMEOUT_MS);

  assert.equal(rows.length, 6);
  assert.ok(!rows.some((row) => row.value === 'deepseek/legacy-deprecated-model'), 'deprecated row is dropped');
  assert.deepEqual(rows.map((row) => row.label), [
    'Deep Research Max Preview (Apr-21-2026)',
    'Deep Research Preview (Apr-21-2026)',
    'DeepSeek V4 Pro',
    'DeepSeek V4.1 Flash 1017',
    'Kimi K2.6',
    'Kimi K2.7 Code',
  ]);
  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(rows[i - 1].label.localeCompare(rows[i].label) <= 0, 'labels are non-decreasing under localeCompare');
  }

  const flash = rows.find((row) => row.value === 'deepseek/deepseek-flash');
  assert.deepEqual(flash, {
    value: 'deepseek/deepseek-flash',
    label: 'DeepSeek V4.1 Flash 1017',
    sublabel: 'deepseek/deepseek-flash',
    kind: 'model',
    provider: 'deepseek',
    status: 'active',
    variants: ['low', 'high', 'max'],
    efforts: { values: [], model_default: null },
  });

  const research = rows.find((row) => row.value === 'google/deep-research-max-preview-04-2026');
  assert.deepEqual(research.variants, []);
  assert.equal(research.sublabel, 'google/deep-research-max-preview-04-2026');
});

// 2.x has no `models --verbose`
// ("Unrecognized flag: --verbose"); `models --standalone` prints one provider/model id per line.
const V2_MODELS_STDOUT = [
  'deepseek/deepseek-flash',
  'exampleco/@fireworks/accounts/fireworks/models/glm-5p2',
  '',
  'ERROR something',
  'probe/m2',
  'probe/m1',
  'probe/m1',
  '',
].join('\n');

test('opencodeCatalog on a v2 line runs `models --standalone` and lists every provider/model id', async () => {
  const calls = [];
  const rows = await opencodeCatalog({ bin: FAKE_BIN, env: {}, line: 'v2', execFile: fakeRun({ stdout: V2_MODELS_STDOUT }, calls) });
  assert.deepEqual(calls[0].argv, ['models', '--standalone']);
  assert.deepEqual(rows.map((row) => row.value), [
    'deepseek/deepseek-flash',
    'exampleco/@fireworks/accounts/fireworks/models/glm-5p2',
    'probe/m1',
    'probe/m2',
  ], 'one row per id, the repeat and the junk line dropped, sorted by label');
  for (const row of rows) assert.equal(row.label, row.value, '2.x prints no names, so the label is the id');
  assert.equal(rows[1].provider, 'exampleco', 'the provider is the text before the FIRST /');
});

test('opencodeCatalog on a v2 line with no model line rejects opencode_catalog_unavailable', async () => {
  await assert.rejects(
    opencodeCatalog({ bin: FAKE_BIN, env: {}, line: 'v2', execFile: fakeRun({ stdout: 'ERROR\n  Unrecognized flag\n' }) }),
    (err) => err.code === 'opencode_catalog_unavailable',
  );
});

test('opencodeCatalog on a v1 or unknown line keeps `models --verbose`', async () => {
  for (const line of ['v1', null, undefined]) {
    _resetOpencodeCliCache();
    const calls = [];
    const rows = await opencodeCatalog({ bin: FAKE_BIN, env: {}, line, execFile: fakeRun({ stdout: FIXTURE_STDOUT }, calls) });
    assert.deepEqual(calls[0].argv, ['models', '--verbose'], `line ${line}`);
    assert.equal(rows.length, 6, `line ${line}`);
  }
});

test('parseModelsList keeps provider/model ids only, first occurrence wins', () => {
  assert.deepEqual(parseModelsList('a/b\n a/b \nno-slash\nhas space/x\nc/d@e/f\n/x\ny/\n'), [
    { value: 'a/b', row: {} },
    { value: 'c/d@e/f', row: {} },
  ]);
  assert.deepEqual(parseModelsList(null), []);
});

test('parseModelsVerbose keeps a provider/model line with extra slashes and @, and skips garbage', () => {
  const stdout = [
    'opencode models --verbose',
    '',
    'exampleco/@fireworks/accounts/fireworks/models/glm-5p2',
    '{',
    '  "id": "glm-5p2",',
    '  "providerID": "exampleco",',
    '  "name": "GLM \\u007b5p2\\u007d \\"bold\\" {not json}",',
    '  "status": "active",',
    '  "variants": {}',
    '}',
    'this line is garbage',
    'moonshotai/kimi-k3',
    '   {',
    '  "id": "kimi-k3",',
    '  "providerID": "moonshotai",',
    '  "name": "Kimi K3",',
    '  "status": "active"',
    '}',
  ].join('\n');
  const parsed = parseModelsVerbose(stdout);
  assert.deepEqual(parsed.map((entry) => entry.value), [
    'exampleco/@fireworks/accounts/fireworks/models/glm-5p2',
    'moonshotai/kimi-k3',
  ]);
  assert.equal(parsed[0].row.name, 'GLM {5p2} "bold" {not json}');
  assert.equal(parsed[1].row.id, 'kimi-k3');

  assert.deepEqual(parseModelsVerbose(''), []);
  assert.deepEqual(parseModelsVerbose(null), []);
  assert.deepEqual(parseModelsVerbose('provider/model\n{ "id": "broken"'), []);
});

test('opencodeRow is pure and defaults label/provider/status/variants', () => {
  assert.deepEqual(opencodeRow('acme/widget-1', { id: 'widget-1' }), {
    value: 'acme/widget-1',
    label: 'acme/widget-1',
    sublabel: 'acme/widget-1',
    kind: 'model',
    provider: 'acme',
    status: 'active',
    variants: [],
    efforts: { values: [], model_default: null },
  });
  assert.equal(opencodeRow('acme/widget-1', null).label, 'acme/widget-1');
  assert.equal(opencodeRow('acme/widget-1', { name: 'Widget One', status: 'deprecated' }).status, 'deprecated');
});

// -------------------------------------------------------------- Cache

test('opencodeCatalog spawns once for sequential calls inside the cache life', async () => {
  const calls = [];
  const plan = { stdout: FIXTURE_STDOUT };
  const opts = { bin: FAKE_BIN, env: {}, execFile: fakeRun(plan, calls) };
  const first = await opencodeCatalog(opts);
  const second = await opencodeCatalog(opts);
  assert.equal(calls.length, 1);
  assert.equal(first.length, 6);
  assert.equal(second, first, 'the cached array is returned, not a copy');
});

test('opencodeCatalog spawns once for two concurrent calls', async () => {
  const calls = [];
  const opts = { bin: FAKE_BIN, env: {}, execFile: fakeRun({ stdout: FIXTURE_STDOUT }, calls) };
  const [a, b] = await Promise.all([opencodeCatalog(opts), opencodeCatalog(opts)]);
  assert.equal(calls.length, 1);
  assert.equal(a, b);
});

test('opencodeCatalog re-spawns once now() advances past CATALOG_CACHE_MS', async () => {
  const calls = [];
  let clock = 1000;
  const opts = {
    bin: FAKE_BIN,
    env: {},
    execFile: fakeRun({ stdout: FIXTURE_STDOUT }, calls),
    now: () => clock,
  };
  await opencodeCatalog(opts);
  assert.equal(calls.length, 1);

  clock += CATALOG_CACHE_MS - 1;
  await opencodeCatalog(opts);
  assert.equal(calls.length, 1, 'still inside the TTL');

  clock += 1;
  await opencodeCatalog(opts);
  assert.equal(calls.length, 2, 'TTL elapsed');
});

test('opencodeCatalog does not cache a failed call: the next call retries and succeeds', async () => {
  const calls = [];
  let failNext = true;
  const execFile = (bin, argv, options, cb) => {
    calls.push({ bin, argv, options });
    if (failNext) { failNext = false; cb(new Error('transient')); return; }
    cb(null, FIXTURE_STDOUT, '');
  };
  const opts = { bin: FAKE_BIN, env: {}, execFile };
  await assert.rejects(opencodeCatalog(opts), (err) => err.code === 'opencode_catalog_unavailable');
  const rows = await opencodeCatalog(opts);
  assert.equal(calls.length, 2);
  assert.equal(rows.length, 6);
});

test('opencodeVersion caches a successful lookup forever and never caches a failure', async () => {
  const calls = [];
  const opts = { bin: FAKE_BIN, env: {}, execFile: fakeRun({ stdout: '1.19.5\n' }, calls) };
  await opencodeVersion(opts);
  await opencodeVersion(opts);
  assert.equal(calls.length, 1);

  _resetOpencodeCliCache();
  let failNext = true;
  const flakyCalls = [];
  const flaky = {
    bin: FAKE_BIN,
    env: {},
    execFile: (bin, argv, options, cb) => {
      flakyCalls.push({ bin, argv, options });
      if (failNext) { failNext = false; cb(new Error('transient')); return; }
      cb(null, '2.2.0\n', '');
    },
  };
  assert.equal(await opencodeVersion(flaky), null);
  assert.deepEqual(await opencodeVersion(flaky), { major: 2, minor: 2, patch: 0, raw: '2.2.0', line: 'v2' });
  assert.equal(flakyCalls.length, 2);
});

test('caches are keyed per bin, and _resetOpencodeCliCache empties them', async () => {
  const callsA = [];
  const callsB = [];
  await opencodeVersion({ bin: FAKE_BIN, env: {}, execFile: fakeRun({ stdout: '1.19.5\n' }, callsA) });
  await opencodeVersion({ bin: 'opencode-test-other', env: {}, execFile: fakeRun({ stdout: '2.2.0\n' }, callsB) });
  assert.equal(callsA.length, 1);
  assert.equal(callsB.length, 1);

  _resetOpencodeCliCache();
  await opencodeVersion({ bin: FAKE_BIN, env: {}, execFile: fakeRun({ stdout: '1.19.5\n' }, callsA) });
  assert.equal(callsA.length, 2);
});

test('cache key resolves a bare bin through env.PATH and follows the file mtime', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-cli-key-'));
  const binPath = path.join(dir, FAKE_BIN);
  fs.writeFileSync(binPath, '#!/bin/sh\necho 1.19.5\n');
  try {
    const calls = [];
    const opts = { bin: FAKE_BIN, env: { PATH: dir }, execFile: fakeRun({ stdout: '1.19.5\n' }, calls) };
    await opencodeVersion(opts);
    await opencodeVersion(opts);
    assert.equal(calls.length, 1, 'the PATH-resolved file is one cache key');

    // A different mtime is a different binary as far as the cache is concerned.
    fs.utimesSync(binPath, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    await opencodeVersion(opts);
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------ the line

const tempRoots = [];

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-line-'));
  tempRoots.push(root);
  return root;
}

// A `<root>/node_modules/<name>/package.json` install with a
// `<root>/node_modules/<name>/bin/opencode.exe` payload and a `<root>/bin/opencode`
// symlink pointing at it. Returns the env the binary is discovered through.
function installPackage(root, { name, version }) {
  const pkgDir = name.startsWith('@')
    ? path.join(root, 'node_modules', ...name.split('/'))
    : path.join(root, 'node_modules', name);
  fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version }));
  const exe = path.join(pkgDir, 'bin', 'opencode.exe');
  fs.writeFileSync(exe, '');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.symlinkSync(exe, path.join(binDir, 'opencode'));
  return { PATH: binDir };
}

after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

test("a scoped `@opencode/cli` 2.2.0 install reports 'v2'", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.0' });
  assert.equal(await opencodeLine({ env }), 'v2');
});

test("an `opencode-ai` 1.19.5 install reports 'v1'", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: 'opencode-ai', version: '1.19.5' });
  assert.equal(await opencodeLine({ env }), 'v1');
});

test("an `opencode-ai` 2.0.1 install reports 'v2'", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: 'opencode-ai', version: '2.0.1' });
  assert.equal(await opencodeLine({ env }), 'v2');
});

test('a binary with no package.json and no cached version is null', async () => {
  const root = makeTempRoot();
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'opencode'), '');
  assert.equal(await opencodeLine({ env: { PATH: binDir } }), null);
});

test('a missing binary is null', async () => {
  const root = makeTempRoot();
  assert.equal(await opencodeLine({ bin: 'opencode-line-absent', env: { PATH: root } }), null);
});

test('an explicit path bin is resolved the same way as a PATH lookup', async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.0' });
  const exe = path.join(root, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  assert.equal(await opencodeLine({ bin: exe, env }), 'v2');
});

test('an unrecognised package name falls through to null', async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: 'some-other-cli', version: '9.9.9' });
  assert.equal(await opencodeLine({ env }), null);
});

test("peekOpencodeLine is null before an opencodeLine() and 'v2' after it found @opencode/cli", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.0' });
  assert.equal(peekOpencodeLine(), null, 'nothing detected yet');
  assert.equal(await opencodeLine({ env }), 'v2');
  assert.equal(peekOpencodeLine(), 'v2');
  assert.equal(peekOpencodeLine({ bin: 'opencode' }), 'v2');
  _resetOpencodeCliCache();
  assert.equal(peekOpencodeLine(), null, 'the reset empties the recorded line');
});

// ---------------------------------------------------- the v2 gate

test('opencode on v2: `--model` is not injected', () => {
  const args = ['--continue'];
  const result = injectNativeAgentModelArgs({
    agentType: 'opencode',
    args,
    modelId: 'zai/glm-5.2',
    lineOf: () => 'v2',
  });
  assert.deepEqual(result, {
    args: ['--continue'],
    injected: false,
    reason: 'opencode-v2-no-tui-model-flag',
  });
  // the caller's array is never mutated
  assert.deepEqual(args, ['--continue']);
});

test('opencode on v1 or an undetermined line keeps the injection', () => {
  for (const line of ['v1', null]) {
    const result = injectNativeAgentModelArgs({
      agentType: 'opencode',
      args: ['--continue'],
      modelId: 'zai/glm-5.2',
      lineOf: () => line,
    });
    assert.deepEqual(result, {
      args: ['--model', 'zai/glm-5.2', '--continue'],
      injected: true,
      reason: 'injected',
    });
  }
});

test('a non-opencode agent never consults lineOf', () => {
  let calls = 0;
  const lineOf = () => { calls += 1; return 'v2'; };
  const result = injectNativeAgentModelArgs({
    agentType: 'gemini',
    args: [],
    modelId: 'gemini-2.5-pro',
    lineOf,
  });
  assert.deepEqual(result, {
    args: ['--model', 'gemini-2.5-pro'],
    injected: true,
    reason: 'injected',
  });
  assert.equal(calls, 0);
});

test('the default lineOf resolves nothing on an empty PATH and injects', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-noop-'));
  tempRoots.push(empty);
  _resetOpencodeCliCache();
  const result = injectNativeAgentModelArgs({
    agentType: 'opencode',
    args: ['--continue'],
    modelId: 'zai/glm-5.2',
    env: { PATH: empty },
  });
  assert.deepEqual(result, {
    args: ['--model', 'zai/glm-5.2', '--continue'],
    injected: true,
    reason: 'injected',
  });
});

test("the default lineOf skips the injection once peekOpencodeLine recorded 'v2'", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.0' });
  _resetOpencodeCliCache();
  await opencodeLine({ env });
  const result = injectNativeAgentModelArgs({
    agentType: 'opencode',
    args: ['--continue'],
    modelId: 'zai/glm-5.2',
  });
  assert.deepEqual(result, {
    args: ['--continue'],
    injected: false,
    reason: 'opencode-v2-no-tui-model-flag',
  });
});

// ------------------------------------------ The PRIMED line read
// The launch path
// must never build argv on an unknown line. server.js's handleCreate awaits primeOpencodeLine()
// once, before any OpenCode launch argv is built; the prime does the async package.json read and
// records the answer in the same `lineByBin` map peekOpencodeLine() then reads with no fs at all.

test("primeOpencodeLine reads a scoped `@opencode/cli` 2.2.4 install as 'v2' and records it for peekOpencodeLine", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.4' });
  _resetOpencodeCliCache();
  assert.equal(peekOpencodeLine(), null, 'nothing detected yet');
  assert.equal(await primeOpencodeLine({ env }), 'v2');
  assert.equal(peekOpencodeLine(), 'v2', 'the prime records into the map the sync peek reads');
});

test("primeOpencodeLine returns the peeked line without re-reading once one is known", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.4' });
  _resetOpencodeCliCache();
  assert.equal(await primeOpencodeLine({ env }), 'v2');
  // A different (empty) env must not be consulted: the known line short-circuits.
  assert.equal(await primeOpencodeLine({ env: { PATH: path.join(root, 'nowhere') } }), 'v2');
});

test('primeOpencodeLine walks past a PATH dir that has no opencode', async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.4' });
  const empty = path.join(root, 'empty-bin');
  fs.mkdirSync(empty, { recursive: true });
  _resetOpencodeCliCache();
  assert.equal(await primeOpencodeLine({ env: { ...env, PATH: `${empty}${path.delimiter}${env.PATH}` } }), 'v2');
});

test("primeOpencodeLine reads an `opencode-ai` 1.19.5 install as 'v1'", async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: 'opencode-ai', version: '1.19.5' });
  _resetOpencodeCliCache();
  assert.equal(await primeOpencodeLine({ env }), 'v1');
  assert.equal(peekOpencodeLine(), 'v1');
});

test('primeOpencodeLine is null (never rejects) for a bin that is not on PATH', async () => {
  const root = makeTempRoot();
  assert.equal(await primeOpencodeLine({ bin: 'opencode-sync-absent', env: { PATH: root } }), null);
  assert.equal(peekOpencodeLine({ bin: 'opencode-sync-absent' }), null, 'a null read is never recorded');
  // A PATH entry that is a FILE, not a directory: the candidate stat throws ENOTDIR inside.
  assert.equal(await primeOpencodeLine({ bin: 'opencode', env: { PATH: '/dev/null' } }), null);
});

test('primeOpencodeLine is null (never rejects) for an unreadable or invalid package.json', async () => {
  const root = makeTempRoot();
  // `package.json` as a DIRECTORY: readFileSync throws EISDIR -- the unreadable-file shape.
  const dirPkg = path.join(root, 'node_modules', 'opencode-ai');
  fs.mkdirSync(path.join(dirPkg, 'package.json'), { recursive: true });
  fs.mkdirSync(path.join(dirPkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dirPkg, 'bin', 'opencode.exe'), '');
  const dirBin = path.join(root, 'dirbin');
  fs.mkdirSync(dirBin, { recursive: true });
  fs.symlinkSync(path.join(dirPkg, 'bin', 'opencode.exe'), path.join(dirBin, 'opencode'));
  assert.equal(await primeOpencodeLine({ env: { PATH: dirBin } }), null);
  assert.equal(peekOpencodeLine(), null, 'no line was recorded');

  // Unparseable JSON in a readable file is the same "not a match".
  const badPkg = path.join(root, 'node_modules', 'opencode-bad');
  fs.mkdirSync(path.join(badPkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(badPkg, 'package.json'), '{ not json');
  fs.writeFileSync(path.join(badPkg, 'bin', 'opencode.exe'), '');
  const badBin = path.join(root, 'badbin');
  fs.mkdirSync(badBin, { recursive: true });
  fs.symlinkSync(path.join(badPkg, 'bin', 'opencode.exe'), path.join(badBin, 'opencode'));
  assert.equal(await primeOpencodeLine({ env: { PATH: badBin } }), null);
});

test('primeOpencodeLine is null for a package.json whose name CTM has not measured', async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: 'some-other-cli', version: '9.9.9' });
  _resetOpencodeCliCache();
  assert.equal(await primeOpencodeLine({ env }), null);
  assert.equal(peekOpencodeLine(), null);
});

test('after primeOpencodeLine the empty line cache + a v2 bin on PATH means `--model` is NOT injected', async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: '@opencode/cli', version: '2.2.4' });
  _resetOpencodeCliCache();
  assert.equal(peekOpencodeLine(), null, 'the cache starts empty');
  // The async prime is the only thing that may read the fs, and it runs BEFORE argv is built.
  assert.equal(await primeOpencodeLine({ env }), 'v2');
  const result = injectNativeAgentModelArgs({
    agentType: 'opencode',
    args: [],
    modelId: 'zai/glm-5.2',
    env,
  });
  assert.deepEqual(result, { args: [], injected: false, reason: 'opencode-v2-no-tui-model-flag' });
  assert.equal(peekOpencodeLine(), 'v2', 'the sync launch path never had to read the fs');
});

test('after primeOpencodeLine an empty line cache + a v1 bin on PATH still injects `--model`', async () => {
  const root = makeTempRoot();
  const env = installPackage(root, { name: 'opencode-ai', version: '1.19.5' });
  _resetOpencodeCliCache();
  assert.equal(await primeOpencodeLine({ env }), 'v1');
  const result = injectNativeAgentModelArgs({
    agentType: 'opencode',
    args: [],
    modelId: 'zai/glm-5.2',
    env,
  });
  assert.deepEqual(result, { args: ['--model', 'zai/glm-5.2'], injected: true, reason: 'injected' });
});

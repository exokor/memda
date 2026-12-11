'use strict';

// @test-inputs: ../lib/plugin-parity/report.js ../lib/api/plugin-inventory.js ../lib/plugin-parity/runtime.js

// The box-local
// plugin report (`lib/plugin-parity/report.js`) and its CTM read surface (`lib/api/plugin-inventory.js`).
//
//   The report carries `plugins.ctm`, `plugins.configHash` and `plugins.pins`, and `plugins.memda`
//          is the Memda inventory when the loopback read answers — or `memda: null` with
//          `errors.plugins_memda` (`timeout` | `unreachable` | `bad_response`) when it does not. The
//          deadline is proved with an INJECTED fetch that answers late, never a real 1.5 s sleep.
//   `GET /api/plugins/inventory` answers `{ ok, ctm, memda }` — the Inventory shape, no `path`
//          key — for the very value `machine.state` embeds.
//   Pins   a credential-URL or unpinned spec is dropped; a pinned spec maps to the right inventory id.
//   Every fixture id is `example-*` and every spec is on example.invalid or an exact semver.
//
// Tier: UNIT. All four collector dependencies are injected, so no socket, no real config file and no
// child process is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { stripComments } = require('../../../tools/lib/lint-mask');
const report = require('../lib/plugin-parity/report');
const api = require('../lib/api/plugin-inventory');
const parityRuntime = require('../lib/plugin-parity/runtime');

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const GIT_SPEC_A = `git+https://example.invalid/example-alpha.git#${SHA_A}`;

function inv(host, plugins) {
  return { host, bootedAt: 1700000000000, plugins };
}

function record(id, extra = {}) {
  return { id, name: id, version: '1.2.3', commit: SHA_A, dirty: false, status: 'active', source: 'git', ...extra };
}

/** A plugin host whose `pluginInventory` answers the given records, recording the host it was asked for. */
function fakeHost(records, seen) {
  return {
    pluginInventory({ host } = {}) {
      if (seen) seen.host = host;
      return inv(host, records);
    },
  };
}

/** Collect with every dependency injected; `over` wins.
 *  The harness reader is a fifth dependency (`readHarnessInventory`); it reads the box's real `~/.claude`/`~/.codex`
 *  by default, so it is injected empty here — a unit test must never touch a real harness config. The
 *  The readiness reader is injected empty for the same reason. */
function collect(over = {}) {
  return report.collectLocalPluginReport({
    pluginHost: fakeHost([]),
    fetchMemdaInventory: async () => inv('memda', []),
    readPins: () => [],
    readConfigSpecs: () => [],
    readHarnessInventory: () => [],
    readHarnessReadiness: () => [],
    ...over,
  });
}

function hashOf(specs) {
  return crypto.createHash('sha256').update([...specs].sort().join('\n')).digest('hex');
}

function fakeRes() {
  return { statusCode: 0, headers: null, body: null };
}

// ==================================================================================================
// The report itself
// ==================================================================================================

test('the report carries the CTM inventory, the Memda inventory, a config hash and pins', async () => {
  const seen = {};
  const out = await collect({
    pluginHost: fakeHost([record('example-alpha')], seen),
    fetchMemdaInventory: async () => inv('memda', [record('example-memda')]),
    readConfigSpecs: () => [{ spec: 'example-beta@2.0.0' }, { spec: 'example-alpha@1.0.0' }],
  });

  assert.equal(seen.host, 'ctm', 'the CTM inventory is asked for host ctm');
  assert.deepEqual(out.plugins.ctm, inv('ctm', [record('example-alpha')]));
  assert.deepEqual(out.plugins.memda, inv('memda', [record('example-memda')]));
  assert.equal(out.plugins.configHash, hashOf(['example-alpha@1.0.0', 'example-beta@2.0.0']));
  assert.deepEqual(out.plugins.pins, []);
  assert.deepEqual(out.errors, {});
});

test('configHash is the sha256 of the SORTED configured specs, and is order-independent', async () => {
  const viaStrings = await collect({ readConfigSpecs: () => ['example-zeta@3.0.0', 'example-alpha@1.0.0'] });
  const viaObjects = await collect({ readConfigSpecs: () => [{ spec: 'example-alpha@1.0.0' }, { spec: 'example-zeta@3.0.0' }] });

  assert.equal(viaStrings.plugins.configHash, viaObjects.plugins.configHash, 'raw strings and reader objects hash the same');
  assert.equal(viaStrings.plugins.configHash, hashOf(['example-zeta@3.0.0', 'example-alpha@1.0.0']));
  assert.match(viaStrings.plugins.configHash, /^[0-9a-f]{64}$/);
  assert.equal((await collect()).plugins.configHash, hashOf([]), 'no configured specs hashes the empty list');
});

test('a fetch that answers past the deadline is memda:null + errors.plugins_memda:timeout', async (t) => {
  assert.equal(report.DEFAULT_TIMEOUT_MS, 1500, 'the production deadline is the documented 1500 ms');

  // Mock timers, so the collector's own deadline is fired deterministically and the late answer never
  // runs: this proves the deadline rules without any real wall-clock wait (the linter's
  // fake-clock exemption covers this site, and the test is not sync-by-sleep either way).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = () => new Promise((resolve) => setTimeout(() => resolve(inv('memda', [])), 80));
  const pending = report.collectLocalPluginReport({
    pluginHost: fakeHost([record('example-alpha')]),
    fetchMemdaInventory: late,
    readPins: () => [],
    readConfigSpecs: () => [],
    timeoutMs: 5,
  });
  t.mock.timers.tick(5); // the collector's (injected, tiny) deadline; the 80 ms answer never fires
  const out = await pending;

  assert.equal(out.plugins.memda, null, 'a late answer is not the report');
  assert.equal(out.errors.plugins_memda, 'timeout');
  assert.deepEqual(out.plugins.ctm, inv('ctm', [record('example-alpha')]), 'the CTM half is unaffected');
  assert.equal(out.plugins.configHash, hashOf([]));
  t.mock.timers.reset();
});

test('a refused transport is unreachable, an abort is timeout, and a non-Inventory is bad_response', async () => {
  const refused = await collect({
    fetchMemdaInventory: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }); },
  });
  assert.equal(refused.plugins.memda, null);
  assert.equal(refused.errors.plugins_memda, 'unreachable');

  for (const thrown of [
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    Object.assign(new Error('upstream'), { code: 'ABORT_ERR' }),
    Object.assign(new Error('upstream'), { code: 'CTM_MEMDA_UPSTREAM_TIMEOUT' }),
  ]) {
    const out = await collect({ fetchMemdaInventory: async () => { throw thrown; } });
    assert.equal(out.errors.plugins_memda, 'timeout', `${thrown.name}/${thrown.code} is a deadline, not a refusal`);
  }

  for (const value of [{ nope: true }, [], { plugins: 'not-an-array' }, null]) {
    const out = await collect({ fetchMemdaInventory: async () => value });
    assert.equal(out.plugins.memda, null, `${JSON.stringify(value)} is not the Inventory shape`);
    assert.equal(out.errors.plugins_memda, 'bad_response');
  }

  const missing = await collect({ fetchMemdaInventory: null });
  assert.equal(missing.errors.plugins_memda, 'unreachable', 'no fetch function at all is unreachable');
});

test('Pins: a credential URL or an unpinned spec is dropped; a pinned spec maps to the right id', async () => {
  const records = ['example-alpha', 'example-beta', 'example-gamma', 'example-delta'].map((id) => record(id));
  const rawPins = [
    { name: 'example-alpha', spec: GIT_SPEC_A },                                                          // pinned sha -> kept
    { name: 'example-gamma', spec: 'example-gamma@1.2.3' },                                               // exact semver -> kept
    { name: 'example-beta', spec: `git+https://user:pass@example.invalid/example-beta.git#${SHA_B}` },    // credential -> dropped
    { name: 'example-delta', spec: 'git+https://example.invalid/example-delta.git#main' },                // movable ref -> dropped
    { name: 'example-delta', spec: 'example-delta@^1.2.0' },                                             // range -> dropped
    { name: 'example-nope', spec: GIT_SPEC_A },                                                           // no inventory record -> dropped
    { name: 'example-alpha', spec: 'example-alpha@9.9.9' },                                               // duplicate id -> first wins
  ];

  const out = await collect({ pluginHost: fakeHost(records), readPins: () => rawPins });
  assert.deepEqual(out.plugins.pins, [
    { id: 'example-alpha', spec: GIT_SPEC_A },
    { id: 'example-gamma', spec: 'example-gamma@1.2.3' },
  ]);
});

test('the collector never throws: a broken dependency degrades to an empty/omitted field', async () => {
  const out = await report.collectLocalPluginReport({
    pluginHost: { pluginInventory() { throw new Error('host exploded'); } },
    fetchMemdaInventory: async () => { throw new Error('boom'); },
    readPins: () => { throw new Error('manifest unreadable'); },
    readConfigSpecs: () => { throw new Error('config unreadable'); },
    // A harness reader that throws must degrade to an empty harness block + a per-host error
    // code, never a thrown report — and must never reach a real `~/.claude`/`~/.codex`. A
    // readiness reader that throws degrades the same way.
    readHarnessInventory: () => { throw Object.assign(new Error('harness unreadable'), { code: 'harness_inventory_unreadable' }); },
    readHarnessReadiness: () => { throw Object.assign(new Error('readiness unreadable'), { code: 'harness_readiness_unreadable' }); },
  });

  assert.equal(out.plugins.ctm, null);
  assert.equal(out.plugins.memda, null);
  assert.equal(out.plugins.configHash, hashOf([]));
  assert.deepEqual(out.plugins.pins, []);
  assert.equal(out.errors.plugins_memda, 'unreachable');
  assert.deepEqual(out.plugins.harness, { claude: [], codex: [], readiness: [] }, 'an unreadable harness config degrades to empty');
  assert.equal(out.errors.plugins_harness_claude, 'harness_inventory_unreadable');
  assert.equal(out.errors.plugins_harness_codex, 'harness_inventory_unreadable');
  assert.equal(out.errors.plugins_harness_readiness, 'harness_readiness_unreadable');

  const noHost = await collect({ pluginHost: {} });
  assert.equal(noHost.plugins.ctm, null, 'a host with no inventory reader is "nothing loaded", never a throw');
});

// ==================================================================================================
// The CTM route serves the same value
// ==================================================================================================

test('GET /api/plugins/inventory answers { ok, ctm, memda } and no record carries a path', async () => {
  api._resetForTests();
  const ctm = inv('ctm', [record('example-alpha')]);
  const memda = inv('memda', [record('example-memda')]);
  api.configure({
    collectReport: async () => ({ plugins: { ctm, memda, configHash: hashOf([]), pins: [] }, errors: {} }),
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
  });

  const res = fakeRes();
  await api.handlePluginInventory({ method: 'GET', url: '/api/plugins/inventory' }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, ctm, memda });
  assert.equal(JSON.stringify(res.body).includes('"path"'), false, 'no record carries a filesystem path');
  api._resetForTests();
});

test('an absent half answers null, never a missing key', async () => {
  api._resetForTests();
  api.configure({
    collectReport: async () => ({ plugins: { ctm: null, memda: null }, errors: { plugins_memda: 'timeout' } }),
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
  });

  const res = fakeRes();
  await api.handlePluginInventory({}, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, ctm: null, memda: null }, 'the route serves the two halves, present-or-null');
  api._resetForTests();
});

// ==================================================================================================
// The report folds in the box's reconcile state
// ==================================================================================================

/** A minimal runtime stand-in: only the two readers `report.js` touches. */
function fakeRuntime({ pendingRestart = false, summary = null } = {}) {
  return {
    run: async () => summary,
    fix: async () => ({ summary, restart: null }),
    lastSummary: () => summary,
    pendingRestart: () => pendingRestart,
  };
}

test('with no runtime published the report carries pendingRestart:false and reconcile:null', async () => {
  parityRuntime._resetSharedForTests();
  const out = await collect();
  assert.equal(out.plugins.pendingRestart, false, 'no runtime is no restart-pending claim');
  assert.equal(out.plugins.reconcile, null, 'no runtime is no last summary');
  assert.ok(Object.prototype.hasOwnProperty.call(out.plugins, 'pendingRestart'));
  assert.ok(Object.prototype.hasOwnProperty.call(out.plugins, 'reconcile'));
  parityRuntime._resetSharedForTests();
});

test('a published runtime surfaces its sticky restart bit and its last summary', async () => {
  const summary = { at: 7, trigger: 'fix', installed: ['example-alpha'], failed: [], needsSource: [], disabledExtras: [], pendingRestart: true };
  parityRuntime._resetSharedForTests();
  parityRuntime.setSharedRuntime(fakeRuntime({ pendingRestart: true, summary }));
  try {
    const out = await collect();
    assert.equal(out.plugins.pendingRestart, true, 'the sticky bit is read from the process runtime');
    assert.deepEqual(out.plugins.reconcile, summary, 'the last reconcile summary is embedded verbatim');
  } finally {
    parityRuntime._resetSharedForTests();
  }
});

test('a runtime whose readers throw never fails the report — false/null, never a throw', async () => {
  const hostile = {
    run: async () => null,
    fix: async () => ({ summary: null, restart: null }),
    lastSummary: () => { throw new Error('no summary'); },
    pendingRestart: () => { throw new Error('no bit'); },
  };
  parityRuntime._resetSharedForTests();
  parityRuntime.setSharedRuntime(hostile);
  try {
    const out = await collect();
    assert.equal(out.plugins.pendingRestart, false);
    assert.equal(out.plugins.reconcile, null);
    assert.deepEqual(out.plugins.ctm, inv('ctm', []), 'the rest of the report is unaffected');
  } finally {
    parityRuntime._resetSharedForTests();
  }
});

test('the module registers exactly the one route, and requires shared code by package name', () => {
  const apiSrc = stripComments(fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'plugin-inventory.js'), 'utf8'));
  assert.match(apiSrc, /registerApiRoutes\(\s*'plugin-inventory'/, 'the module registers its own router group');
  assert.match(apiSrc, /method:\s*'GET'/);
  assert.match(apiSrc, /path:\s*'\/api\/plugins\/inventory'/);

  const reportSrc = stripComments(fs.readFileSync(path.join(__dirname, '..', 'lib', 'plugin-parity', 'report.js'), 'utf8'));
  assert.match(reportSrc, /require\('@memda\/shared\/plugin-install\/git-pin'\)/, 'shared code is required as @memda/shared/...');
  assert.equal(reportSrc.includes('require(\'../shared'), false, 'never a relative climb out of the package');
  assert.equal(apiSrc.includes('require(\'../shared'), false, 'never a relative climb out of the package');
  assert.equal(report.MEMDA_INVENTORY_PATH, '/api/memda/plugins/inventory', 'the loopback route the report reads');

  for (const rel of [['lib', 'plugin-parity', 'report.js'], ['lib', 'api', 'plugin-inventory.js']]) {
    const lines = fs.readFileSync(path.join(__dirname, '..', ...rel), 'utf8').split('\n').length;
    assert.ok(lines <= 1500, `${rel.join('/')} is ${lines} lines (cap 1500)`);
  }
});

'use strict';

// @test-inputs: ../lib/plugin-parity/reconcile.js ../lib/plugin-parity/drift.js

// The reconcile function — install every missing/mismatched expected entry that has a spec, report the
// rest, disable extras only under strictExtras, and never block past the deadline.
//
// Tier: UNIT. The install engine is a STUB (no child process, no npm, no git, no network, no disk
// outside this file's own objects), which is exactly why `options.engine` exists. The drift math and
// the deadline race are the real modules. Ids are neutral placeholders (`example-alpha`…), hosts are
// `example.invalid` — never a real plugin, repo, box or company.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { reconcile, FAILURE_CODES } = require('../lib/plugin-parity/reconcile');

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SPEC_ALPHA = `git+https://example.invalid/example-alpha.git#${SHA_A}`;

// ---- fixtures ------------------------------------------------------------------------------------

// `spec` defaults to the pinned alpha spec; pass `{ spec: null }` for an entry with NO install source.
function entry(id, extra = {}) {
  const out = { id, version: extra.version ?? '1.0.0' };
  const spec = 'spec' in extra ? extra.spec : SPEC_ALPHA;
  if (spec !== null && spec !== undefined) out.spec = spec;
  if (extra.commit) out.commit = extra.commit;
  return out;
}

function record(id, extra = {}) {
  return {
    id,
    name: id,
    version: extra.version ?? '1.0.0',
    commit: extra.commit ?? null,
    dirty: extra.dirty ?? false,
    status: extra.status ?? 'active',
    source: extra.source ?? 'npm',
  };
}

function inventory(plugins) {
  return { host: 'ctm', bootedAt: 1, plugins };
}

function expectedValue(plugins, strictExtras = false) {
  return { v: 1, plugins, setBy: 'owner', setAt: 1, strictExtras };
}

// A stub engine: records every call and returns whatever the test wires in. The real engine is
// synchronous, so `installOne` is too unless a test makes it return a promise (the stall case).
function stubEngine({ installOne, writeManifestFails = false } = {}) {
  const calls = { installOne: [], writeManifest: 0, syncConfig: 0 };
  const manifest = { schema: 2, plugins: [] };
  return {
    calls,
    manifest,
    readManifest: () => manifest,
    writeManifest: () => {
      calls.writeManifest += 1;
      if (writeManifestFails) throw new Error('EACCES: config not writable');
    },
    syncConfig: () => { calls.syncConfig += 1; },
    installOne: (...args) => {
      calls.installOne.push(args);
      if (typeof installOne === 'function') return installOne(...args);
      const spec = args[2];
      return { spec, name: 'example-alpha', version: '1.0.0', integrity: 'sha512-x', status: 'installed', at: 't' };
    },
  };
}

const CTX = { layout: { root: '/tmp/none', pluginsDir: '/tmp/none/plugins' }, deps: { fs: require('node:fs') } };

// ---- What to install, what to report ---------------------------------------------

describe('reconcile — install, needsSource, failure codes', () => {
  test('a missing entry with a spec installs through installOne and marks pendingRestart', async () => {
    const engine = stubEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha')]),
      inventory: inventory([]),
      engine,
      trigger: 'register',
    });
    assert.deepEqual(summary.installed, ['example-alpha']);
    assert.deepEqual(summary.failed, []);
    assert.deepEqual(summary.needsSource, []);
    assert.equal(summary.pendingRestart, true);
    assert.equal(summary.trigger, 'register');
    // The install ran with the entry's spec, and the config was rewritten so the next load sees it.
    assert.equal(engine.calls.installOne.length, 1);
    assert.equal(engine.calls.installOne[0][2], SPEC_ALPHA);
    assert.equal(engine.calls.writeManifest, 1);
    assert.equal(engine.calls.syncConfig, 1);
    assert.equal(engine.manifest.plugins.length, 1);
    assert.equal(engine.manifest.plugins[0].name, 'example-alpha');
  });

  test('an entry without a spec is needsSource and never reaches the engine', async () => {
    const engine = stubEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha', { spec: null })]),
      inventory: inventory([]),
      engine,
    });
    assert.deepEqual(summary.needsSource, ['example-alpha']);
    assert.deepEqual(summary.installed, []);
    assert.deepEqual(summary.failed, []);
    assert.equal(summary.pendingRestart, false);
    assert.equal(engine.calls.installOne.length, 0);
  });

  test('a thrown engine error with plugin_pack_failed is source_unreachable', async () => {
    // The real engine's shape: an InstallError with the pack-failure code (unreachable verify remote).
    const engine = stubEngine({
      installOne: () => {
        const error = new Error('npm pack git+file:///nonexistent/example-alpha.git#' + SHA_A + ' exited with 128');
        error.name = 'InstallError';
        error.code = 'plugin_pack_failed';
        throw error;
      },
    });
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha')]),
      inventory: inventory([]),
      engine,
    });
    assert.deepEqual(summary.installed, []);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0].id, 'example-alpha');
    assert.equal(summary.failed[0].code, FAILURE_CODES.SOURCE_UNREACHABLE);
    assert.equal(summary.pendingRestart, false);
  });

  test('a returned failed entry with plugin_pack_failed is source_unreachable too', async () => {
    // The engine does not throw for an unreachable remote — installOne RETURNS the failed entry — so
    // both shapes must classify the same way.
    const engine = stubEngine({
      installOne: (deps, layout, spec) => ({ spec, name: null, status: 'failed', code: 'plugin_pack_failed', error: 'npm pack exited with 254' }),
    });
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha')]),
      inventory: inventory([]),
      engine,
    });
    assert.equal(summary.failed[0].code, FAILURE_CODES.SOURCE_UNREACHABLE);
  });

  test('a trust refusal maps to trust_refused', async () => {
    const engine = stubEngine({
      installOne: (deps, layout, spec) => ({ spec, name: 'example-alpha', status: 'failed', code: 'trust_integrity_missing', error: 'no integrity hash' }),
    });
    const summary = await reconcile({ ...CTX, expected: expectedValue([entry('example-alpha')]), inventory: inventory([]), engine });
    assert.equal(summary.failed[0].code, FAILURE_CODES.TRUST_REFUSED);
  });

  test('any other engine failure maps to install_failed', async () => {
    const engine = stubEngine({
      installOne: (deps, layout, spec) => ({ spec, name: 'example-alpha', status: 'failed', code: 'plugin_manifest_unreadable', error: 'package.json is not valid JSON' }),
    });
    const summary = await reconcile({ ...CTX, expected: expectedValue([entry('example-alpha')]), inventory: inventory([]), engine });
    assert.equal(summary.failed[0].code, FAILURE_CODES.INSTALL_FAILED);
    assert.match(String(summary.failed[0].detail), /not valid JSON/);
  });

  test('a config write that fails is reported as install_failed, not as installed', async () => {
    const engine = stubEngine({ writeManifestFails: true });
    const summary = await reconcile({ ...CTX, expected: expectedValue([entry('example-alpha')]), inventory: inventory([]), engine });
    assert.deepEqual(summary.installed, []);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0].code, FAILURE_CODES.INSTALL_FAILED);
    assert.match(summary.failed[0].detail, /config_not_updated/);
  });

  test('an engine without installOne reports install_failed rather than throwing', async () => {
    const summary = await reconcile({ ...CTX, expected: expectedValue([entry('example-alpha')]), inventory: inventory([]), engine: {} });
    assert.equal(summary.failed[0].code, FAILURE_CODES.INSTALL_FAILED);
    assert.equal(summary.failed[0].detail, 'engine_unavailable');
  });

  test('a commit mismatch is work too (installs the pinned spec)', async () => {
    const engine = stubEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([{ id: 'example-alpha', commit: SHA_A, spec: SPEC_ALPHA }]),
      inventory: inventory([record('example-alpha', { commit: SHA_B })]),
      engine,
    });
    assert.deepEqual(summary.installed, ['example-alpha']);
    assert.equal(engine.calls.installOne.length, 1);
  });
});

// ---- Never block, never run when there is nothing to do ---------------------------------

describe('reconcile — parity, absence, boot', () => {
  test('parity (expected == inventory) installs nothing and fails nothing', async () => {
    const engine = stubEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([{ id: 'example-alpha', commit: SHA_A, spec: SPEC_ALPHA }]),
      inventory: inventory([record('example-alpha', { commit: SHA_A })]),
      engine,
    });
    assert.deepEqual(summary.installed, []);
    assert.deepEqual(summary.failed, []);
    assert.deepEqual(summary.needsSource, []);
    assert.equal(summary.pendingRestart, false);
    assert.equal(engine.calls.installOne.length, 0);
  });

  test('an absent expectation does nothing (and is not an error)', async () => {
    const engine = stubEngine();
    for (const expected of [null, undefined, {}]) {
      const summary = await reconcile({ ...CTX, expected, inventory: inventory([]), engine, trigger: 'boot', now: 7 });
      assert.deepEqual(summary.installed, []);
      assert.deepEqual(summary.failed, []);
      assert.deepEqual(summary.needsSource, []);
      assert.equal(summary.pendingRestart, false);
      assert.equal(summary.at, 7);
    }
    assert.equal(engine.calls.installOne.length, 0);
  });

  test('a bare entries array is accepted in place of the register value', async () => {
    const engine = stubEngine();
    const summary = await reconcile({ ...CTX, expected: [entry('example-alpha')], inventory: inventory([]), engine });
    assert.deepEqual(summary.installed, ['example-alpha']);
  });

  test("trigger 'boot' installs but never sets pendingRestart", async () => {
    const engine = stubEngine();
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha')]),
      inventory: inventory([]),
      engine,
      trigger: 'boot',
    });
    assert.deepEqual(summary.installed, ['example-alpha']);
    assert.equal(summary.pendingRestart, false);
  });

  test('a malformed inventory is "nothing to compare", never a throw', async () => {
    const engine = stubEngine();
    const summary = await reconcile({ ...CTX, expected: expectedValue([entry('example-alpha')]), inventory: null, engine });
    // computeBoxDrift treats a missing `plugins` block as `unreported`; there is no CTM diff, so no work.
    assert.deepEqual(summary.installed, []);
    assert.deepEqual(summary.failed, []);
  });
});

// ---- The deadline bounds the whole run ----------------------------------------------------

describe('reconcile — deadline', () => {
  // The stalled install NEVER resolves, so the tier's own per-file budget is the bound: if reconcile
  // waited for it instead of racing the deadline, this test would hang and fail instead of reaching the
  // assertions. That is the causal proof — no wall-clock budget, no per-test cap.
  test('a stalled install yields deadline and returns instead of waiting', async () => {
    const engine = stubEngine({ installOne: () => new Promise(() => {}) });
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha')]),
      inventory: inventory([]),
      engine,
      deadlineMs: 200,
    });
    assert.deepEqual(summary.installed, []);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0].id, 'example-alpha');
    assert.equal(summary.failed[0].code, FAILURE_CODES.DEADLINE);
  });

  test('entries that finished before the deadline are kept; the rest are deadline failures', async () => {
    const engine = stubEngine({
      installOne: (deps, layout, spec) => (spec === SPEC_ALPHA
        ? { spec, name: 'example-alpha', status: 'installed', integrity: 'sha512-x', at: 't' }
        : new Promise(() => {})),
    });
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha'), { id: 'example-beta', version: '2.0.0', spec: `git+https://example.invalid/example-beta.git#${SHA_B}` }]),
      inventory: inventory([]),
      engine,
      deadlineMs: 200,
    });
    assert.deepEqual(summary.installed, ['example-alpha']);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0].id, 'example-beta');
    assert.equal(summary.failed[0].code, FAILURE_CODES.DEADLINE);
  });

  test('a stalled install does not keep mutating the returned summary', async () => {
    let release = null;
    const engine = stubEngine({ installOne: () => new Promise((resolve) => { release = resolve; }) });
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([entry('example-alpha')]),
      inventory: inventory([]),
      engine,
      deadlineMs: 100,
    });
    assert.equal(summary.failed[0].code, FAILURE_CODES.DEADLINE);
    // Let the stalled promise finish in the background; the summary must not change after it returned.
    release({ spec: SPEC_ALPHA, name: 'example-alpha', status: 'installed', at: 't' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(summary.installed, []);
    assert.equal(summary.failed.length, 1);
  });
});

// ---- Extras ----------------------------------------------------------------------

describe('reconcile — extras', () => {
  const echoInventory = () => inventory([
    record('example-alpha', { commit: SHA_A }),
    record('example-gamma', { version: '9.9.9', commit: 'c'.repeat(40) }),
  ]);
  const expectedAlpha = () => expectedValue([{ id: 'example-alpha', commit: SHA_A, spec: SPEC_ALPHA }]);

  test('extras are untouched when strictExtras is not true', async () => {
    let added = null;
    const summary = await reconcile({
      ...CTX,
      expected: expectedAlpha(),
      inventory: echoInventory(),
      engine: stubEngine(),
      disabledList: { add: (ids) => { added = ids; } },
    });
    assert.deepEqual(summary.disabledExtras, []);
    assert.equal(added, null);
    assert.equal(summary.pendingRestart, false);
  });

  test('strictExtras adds the extra ids to the disabled list and reports them', async () => {
    let added = null;
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([{ id: 'example-alpha', commit: SHA_A, spec: SPEC_ALPHA }], true),
      inventory: echoInventory(),
      engine: stubEngine(),
      disabledList: { add: (ids) => { added = ids; } },
      trigger: 'register',
    });
    assert.deepEqual(summary.disabledExtras, ['example-gamma']);
    assert.deepEqual(added, ['example-gamma']);
    assert.equal(summary.pendingRestart, true);
  });

  test('strictExtras with no writer still reports the extras and does not throw', async () => {
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([{ id: 'example-alpha', commit: SHA_A, spec: SPEC_ALPHA }], true),
      inventory: echoInventory(),
      engine: stubEngine(),
    });
    assert.deepEqual(summary.disabledExtras, ['example-gamma']);
  });

  test('a disabled-list writer that throws does not fail the reconcile', async () => {
    const summary = await reconcile({
      ...CTX,
      expected: expectedValue([{ id: 'example-alpha', commit: SHA_A, spec: SPEC_ALPHA }], true),
      inventory: echoInventory(),
      engine: stubEngine(),
      disabledList: { add: () => { throw new Error('config locked'); } },
    });
    assert.deepEqual(summary.disabledExtras, ['example-gamma']);
  });

  test('the failure-code vocabulary is exactly the four codes', () => {
    assert.deepEqual(
      Object.values(FAILURE_CODES).sort(),
      ['deadline', 'install_failed', 'source_unreachable', 'trust_refused'],
    );
  });
});

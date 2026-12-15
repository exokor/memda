'use strict';

// @test-inputs: ../../shared/managed-runtime.js ../../shared/release-runtime-policy.json ../../shared/release-runtime-policy.js ../../../package.json

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  _NATIVE_CHECK_SCRIPT,
  MEMDA_NATIVE_DEPENDENCIES,
  NATIVE_CHECK_TIMEOUT_MS,
  checkMemdaNativeDeps,
  classifyNativeDependencyError,
  inspectMemdaNodeModules,
  resolveRepairTarget,
  resolveNpmRunner,
  rebuildMemdaNativeDeps,
  runNpmForNode,
  shouldRebuildNativeDeps,
} = require('../lib/memda-native-health');
const { BOOT_NATIVE_CHECK_RETRY_DELAYS_MS, retryNativeCheckTimeouts } = require('../lib/memda-native-boot-retry');
const liveNativeHealth = require('../lib/memda-native-health');
const { INSTALLED_METADATA_LIMIT } = require('@memda/shared/managed-runtime.js');

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const POLICY_SOURCE_PATH = path.join(APP_ROOT, 'packages', 'shared', 'release-runtime-policy.json');
const MANAGED_RUNTIME_MODULE_PATH = require.resolve('@memda/shared/managed-runtime.js');
const NATIVE_HEALTH_MODULE_PATH = require.resolve('../lib/memda-native-health');

test('classifies Node native-module ABI mismatch as rebuildable', () => {
  const code = classifyNativeDependencyError(
    'The module was compiled against a different Node.js version using NODE_MODULE_VERSION 147. This version of Node.js requires NODE_MODULE_VERSION 141.'
  );
  assert.equal(code, 'native_dependency_abi_mismatch');
  assert.equal(shouldRebuildNativeDeps({ ok: false, code }), true);
});

test('checkMemdaNativeDeps parses child-process JSON failure payload', async () => {
  const health = await checkMemdaNativeDeps({
    memdaDir: '/tmp/fake-memda',
    nodePath: '/usr/bin/node',
    execFileImpl(file, args, options, cb) {
      assert.equal(file, '/usr/bin/node');
      assert.equal(args[0], '-e');
      assert.equal(options.cwd, '/tmp/fake-memda');
      const err = new Error('native check failed');
      err.code = 42;
      cb(err, JSON.stringify({
        ok: false,
        node: { version: 'v25.2.1', modules: '141' },
        checked: MEMDA_NATIVE_DEPENDENCIES,
        error: {
          code: 'ERR_DLOPEN_FAILED',
          message: 'better_sqlite3.node was compiled against a different Node.js version using NODE_MODULE_VERSION 147',
        },
      }), '');
    },
  });

  assert.equal(health.ok, false);
  assert.equal(health.code, 'native_dependency_abi_mismatch');
  assert.equal(health.node.modules, '141');
  assert.equal(health.rebuild_hint, `npm rebuild ${MEMDA_NATIVE_DEPENDENCIES.join(' ')} --loglevel=warn`);
});

test('a preflight killed by its timeout is classified native_dependency_check_timeout, never rebuildable', async () => {
  let seenTimeout = null;
  const health = await checkMemdaNativeDeps({
    memdaDir: '/tmp/fake-memda',
    nodePath: '/usr/bin/node',
    depsDoctorCheckDeps: null,
    execFileImpl(file, args, options, cb) {
      seenTimeout = options.timeout;
      // The shape execFile really gives a child it killed at `timeout`: no "timed out" text.
      const err = new Error(`Command failed: ${file} -e <script>`);
      err.killed = true;
      err.signal = 'SIGTERM';
      err.code = null;
      cb(err, '', '');
    },
  });
  assert.equal(seenTimeout, NATIVE_CHECK_TIMEOUT_MS);
  assert.ok(NATIVE_CHECK_TIMEOUT_MS >= 30000, 'a cold, loaded machine needs well over 5 s');
  assert.equal(health.ok, false);
  assert.equal(health.code, 'native_dependency_check_timeout');
  assert.match(health.message, /timed out after 30000ms/);
  assert.equal(shouldRebuildNativeDeps(health), false);
});

test('retryNativeCheckTimeouts re-runs only a timed-out preflight, with backoff, until it passes', async () => {
  const timeout = { ok: false, health: { code: 'native_dependency_check_timeout' } };
  const ok = { ok: true, health: { code: 'ok' } };
  const results = [timeout, timeout, ok];
  const slept = [];
  const ready = await retryNativeCheckTimeouts(async () => results.shift(), {
    sleep: async (ms) => { slept.push(ms); }, log: () => {},
  });
  assert.equal(ready, ok);
  assert.deepEqual(slept, BOOT_NATIVE_CHECK_RETRY_DELAYS_MS.slice(0, 2));

  // A real failure (an ABI mismatch) is not retried.
  const abi = { ok: false, health: { code: 'native_dependency_abi_mismatch' } };
  let calls = 0;
  assert.equal(await retryNativeCheckTimeouts(async () => { calls += 1; return abi; }, { sleep: async () => {}, log: () => {} }), abi);
  assert.equal(calls, 1);

  // Every attempt times out: the last result comes back after the bounded retries.
  calls = 0;
  const last = await retryNativeCheckTimeouts(async () => { calls += 1; return timeout; }, { sleep: async () => {}, log: () => {} });
  assert.equal(last, timeout);
  assert.equal(calls, BOOT_NATIVE_CHECK_RETRY_DELAYS_MS.length + 1);

  // A start cancelled during the wait resolves null without another check.
  calls = 0;
  const cancelled = await retryNativeCheckTimeouts(async () => { calls += 1; return timeout; }, {
    sleep: async () => {}, aborted: () => true, log: () => {},
  });
  assert.equal(cancelled, null);
  assert.equal(calls, 1);
});

test('shared Memda node_modules symlinks make ABI mismatch non-rebuildable', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-shared-native-'));
  try {
    const owner = path.join(tmp, 'primary-memda');
    const worktree = path.join(tmp, 'worktree-memda');
    fs.mkdirSync(path.join(owner, 'node_modules'), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.symlinkSync(path.join(owner, 'node_modules'), path.join(worktree, 'node_modules'), 'dir');

    const health = await checkMemdaNativeDeps({
      memdaDir: worktree,
      nodePath: '/usr/local/bin/node',
      execFileImpl(file, args, options, cb) {
        assert.equal(file, '/usr/local/bin/node');
        assert.equal(options.cwd, worktree);
        const err = new Error('native check failed');
        err.code = 42;
        cb(err, JSON.stringify({
          ok: false,
          node: { execPath: '/usr/local/bin/node', version: 'v26.2.0', modules: '147' },
          checked: MEMDA_NATIVE_DEPENDENCIES,
          error: {
            code: 'ERR_DLOPEN_FAILED',
            message: 'better_sqlite3.node was compiled against a different Node.js version using NODE_MODULE_VERSION 141',
          },
        }), '');
      },
    });

    assert.equal(health.ok, false);
    assert.equal(health.code, 'native_dependency_abi_mismatch');
    assert.equal(health.node_modules.shared, true);
    assert.equal(health.node_modules.ownedByMemdaDir, false);
    assert.equal(shouldRebuildNativeDeps(health), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rebuildMemdaNativeDeps refuses to mutate shared Memda node_modules', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-shared-rebuild-'));
  try {
    const owner = path.join(tmp, 'primary-memda');
    const worktree = path.join(tmp, 'worktree-memda');
    fs.mkdirSync(path.join(owner, 'node_modules'), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.symlinkSync(path.join(owner, 'node_modules'), path.join(worktree, 'node_modules'), 'dir');

    const info = inspectMemdaNodeModules(worktree);
    assert.equal(info.shared, true);

    const result = await rebuildMemdaNativeDeps({
      memdaDir: worktree,
      nodePath: '/usr/local/bin/node',
      execFileImpl() {
        throw new Error('npm should not run for shared node_modules');
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'native_dependency_shared_node_modules');
    assert.match(result.message, /Refusing to rebuild/);
    assert.equal(result.node_modules.shared, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createFakeInstalledNativeDeps(root) {
  for (const dep of MEMDA_NATIVE_DEPENDENCIES) {
    const packagePath = path.join(root, 'node_modules', ...dep.split('/'), 'package.json');
    fs.mkdirSync(path.dirname(packagePath), { recursive: true });
    fs.writeFileSync(packagePath, JSON.stringify({ name: dep }) + '\n');
  }
}

test('resolveNpmRunner prefers the npm CLI that belongs to the active Node path', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-npm-'));
  try {
    const nodePath = path.join(tmp, 'bin', 'node');
    const npmCli = path.join(tmp, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    fs.mkdirSync(path.dirname(nodePath), { recursive: true });
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(nodePath, '');
    fs.writeFileSync(npmCli, '');

    assert.deepEqual(resolveNpmRunner({ env: {}, nodePath }), {
      type: 'node-cli',
      path: npmCli,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rebuildMemdaNativeDeps runs rebuild through the active Node npm CLI', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-native-'));
  try {
    const nodePath = path.join(tmp, 'bin', 'node');
    const npmCli = path.join(tmp, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    fs.mkdirSync(path.dirname(nodePath), { recursive: true });
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(nodePath, '');
    fs.writeFileSync(npmCli, '');
    createFakeInstalledNativeDeps(tmp);

    const result = await rebuildMemdaNativeDeps({
      memdaDir: tmp,
      nodePath,
      execFileImpl(file, args, options, cb) {
        assert.equal(file, nodePath);
        // The forced `--ignore-scripts=false` is GONE from every repair lane. This is a
        // SOURCE target, so the command keeps its historical spelling and never receives the
        // PUBLIC-only script-policy flag either.
        assert.deepEqual(args, [npmCli, 'rebuild', ...MEMDA_NATIVE_DEPENDENCIES, '--loglevel=warn']);
        assert.equal(args.some((arg) => arg.startsWith('--ignore-scripts')), false,
          'no forced --ignore-scripts value is generated');
        assert.equal(args.includes('--strict-allow-scripts'), false,
          'the PUBLIC-only script-policy flag never reaches a SOURCE command');
        assert.equal(options.cwd, tmp);
        cb(null, 'rebuilt dependencies successfully\n', '');
      },
    });

    assert.equal(result.ok, true);
    assert.match(result.command, /npm-cli\.js rebuild better-sqlite3 sqlite-vec tree-sitter-bash --loglevel=warn/);
    assert.equal(result.command.includes('--ignore-scripts'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rebuildMemdaNativeDeps installs first when Memda node_modules are incomplete', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-native-missing-'));
  try {
    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: tmp,
      nodePath: '/usr/bin/node',
      execFileImpl(file, args, options, cb) {
        calls.push({ file, args, cwd: options.cwd });
        assert.equal(options.cwd, tmp);
        cb(null, `${args.join(' ')} ok\n`, '');
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(calls.map(call => call.args), [
      ['install', '--omit=dev', '--loglevel=warn'],
      // Neither command forces --ignore-scripts; the effective script policy decides.
      ['rebuild', ...MEMDA_NATIVE_DEPENDENCIES, '--loglevel=warn'],
    ]);
    assert.deepEqual(result.missing, MEMDA_NATIVE_DEPENDENCIES);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
// --------------------------------------------------------------------
// `parse5` was declared in packages/agent/package.json but never installed in the live
// checkout. The native LOAD probe passed; the deps-doctor dimension correctly
// reported `deps_incomplete` — and then no automatic repair ran at all, because
// shouldRebuildNativeDeps() didn't list that code, and even when
// invoked, rebuildMemdaNativeDeps() only ran `npm install` if a NATIVE package
// dir was missing. The fix was a plain `npm install`.

test('shouldRebuildNativeDeps treats deps_incomplete as repairable', () => {
  assert.equal(shouldRebuildNativeDeps({ ok: false, code: 'deps_incomplete' }), true);

  // Unchanged: shared node_modules are never mutated, whatever the code.
  assert.equal(
    shouldRebuildNativeDeps({ ok: false, code: 'deps_incomplete', node_modules: { shared: true } }),
    false
  );
  // Unchanged: the three legacy native codes, and healthy verdicts.
  for (const code of ['native_dependency_abi_mismatch', 'native_dependency_load_failed', 'native_dependency_missing']) {
    assert.equal(shouldRebuildNativeDeps({ ok: false, code }), true);
  }
  assert.equal(shouldRebuildNativeDeps({ ok: true, code: 'ok' }), false);
  assert.equal(shouldRebuildNativeDeps({ ok: false, code: 'native_dependency_check_timeout' }), false);
});

test('rebuildMemdaNativeDeps installs for a missing DECLARED dep even when all native deps are present', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-incomplete-'));
  try {
    createFakeInstalledNativeDeps(tmp); // no NATIVE package is missing
    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: tmp,
      nodePath: '/usr/bin/node',
      // The real incident: doctor reports a pure-JS dep missing.
      depsDoctorCheckDeps: () => ({ ok: false, missing: [{ name: 'parse5', wanted: '^7.3.0' }], invalid: [] }),
      execFileImpl(file, args, options, cb) {
        calls.push(args);
        cb(null, `${args.join(' ')} ok\n`, '');
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.installReason, 'deps_incomplete');
    assert.deepEqual(calls[0], ['install', '--omit=dev', '--loglevel=warn'],
      'an npm install must run for a missing declared dependency');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rebuildMemdaNativeDeps does not install when the doctor is satisfied', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-ok-'));
  try {
    createFakeInstalledNativeDeps(tmp);
    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: tmp,
      nodePath: '/usr/bin/node',
      depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
      execFileImpl(file, args, options, cb) {
        calls.push(args);
        cb(null, `${args.join(' ')} ok\n`, '');
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.installReason, null);
    assert.ok(!calls.some(args => args[0] === 'install'), 'no install should run when nothing is missing');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unavailable deps-doctor is never a reason to skip a native install', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-nodoctor-'));
  try {
    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: tmp, // native deps genuinely missing
      nodePath: '/usr/bin/node',
      depsDoctorCheckDeps: null, // doctor unavailable -> {ok:true, note}
      execFileImpl(file, args, options, cb) {
        calls.push(args);
        cb(null, `${args.join(' ')} ok\n`, '');
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.installReason, 'native_missing');
    assert.deepEqual(calls[0], ['install', '--omit=dev', '--loglevel=warn']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── The ONE repair runtime LANE ──────────────────────────────────────────────────────────
//
// The lane is decided by the TARGET code root's OWN declared `memdaRuntime` role, read as bounded
// DATA through the shared managed-runtime reader — never by a caller-provided `nodePath`, an
// environment npm entry point, a version label or an ancestor walk.
//
// These are filesystem/DATA cases. Nothing here builds, downloads, probes or qualifies a runtime, and
// nothing here claims native/platform/release qualification. The QUALIFIED PUBLIC positive path — a
// genuine Node 24.22.0 distribution with its co-located npm 11.19.1 and a real retained receipt — is
// the owner's copied-runtime case, not this file's: a fixture cannot honestly manufacture a
// full proof, and faking one would be exactly the overclaim this lane exists to prevent. What IS
// proved here is the other half of the same contract: every managed target whose own role/receipt
// DATA is unusable refuses BEFORE any npm or native effect, whatever runtime the caller offers.

const ROLE_REFUSED_CODE = 'native_dependency_runtime_role_refused';
const HOSTILE_NODE = '/nonexistent/hostile-node-that-must-never-be-executed';

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// A managed target: `<root>/package.json` carries the declared role, `<root>/shared/` carries (or
// deliberately does not carry) the canonical policy DATA, and `<root>/memda` is the package
// directory a repair would write into.
function writeManagedTarget(root, { role = undefined, writePolicy = true, malformedManifest = false } = {}) {
  fs.mkdirSync(path.join(root, 'packages', 'agent'), { recursive: true });
  const bytes = fs.readFileSync(POLICY_SOURCE_PATH);
  if (writePolicy) {
    fs.mkdirSync(path.join(root, 'packages', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages', 'shared', 'release-runtime-policy.json'), bytes);
  }
  const manifestPath = path.join(root, 'package.json');
  if (malformedManifest) {
    fs.writeFileSync(manifestPath, '{ this is not json\n');
    return path.join(root, 'packages', 'agent');
  }
  const manifest = { name: 'memda-native-health-fixture', version: '0.0.0' };
  if (role === undefined) {
    manifest.memdaRuntime = { schemaVersion: 1, role: 'public', policySha256: sha256Hex(bytes) };
  } else if (role !== null) {
    manifest.memdaRuntime = role;
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return path.join(root, 'packages', 'agent');
}

test('the owner checkout and a bare scratch directory both resolve to the SOURCE lane', async () => {
  const own = await resolveRepairTarget(path.join(APP_ROOT, 'packages/agent'));
  assert.equal(own.lane, 'source');
  assert.equal(own.codeRoot, fs.realpathSync(APP_ROOT));
  assert.equal(own.memdaDir, fs.realpathSync(path.join(APP_ROOT, 'packages/agent')));
  assert.equal(own.context.role, 'source', 'the own role was read as bounded DATA');
  assert.equal(own.context.capture, null, 'a SOURCE context is deliberately unmanaged');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lane-scratch-'));
  try {
    const scratch = await resolveRepairTarget(tmp);
    assert.equal(scratch.lane, 'source',
      'a bare fixture directory declares no managed role, so a SOURCE checkout keeps its legacy contract');
    assert.equal(scratch.context, null, 'no managed context exists to admit for a bare directory');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const ROLE_REFUSAL_CASES = [
  { name: 'a public role whose retained receipt is missing', options: {} },
  {
    name: 'a public role whose digest does not match the policy bytes',
    options: { role: { schemaVersion: 1, role: 'public', policySha256: 'f'.repeat(64) } },
  },
  {
    name: 'a public role with no policy DATA',
    options: { writePolicy: false },
  },
  {
    name: 'a source role with no policy DATA',
    options: { role: { schemaVersion: 1, role: 'source' }, writePolicy: false },
  },
  {
    name: 'an unrecognised role name',
    options: { role: { schemaVersion: 1, role: 'developer' } },
  },
  { name: 'a malformed manifest', options: { malformedManifest: true } },
];

for (const testCase of ROLE_REFUSAL_CASES) {
  test(`a target declaring ${testCase.name} refuses in the role lane with zero commands`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lane-'));
    try {
      const memdaDir = writeManagedTarget(tmp, testCase.options);
      const calls = [];
      const forbidden = (file, args) => {
        calls.push({ file, args });
        throw new Error('a refused target must not run npm or a native probe');
      };

      const rebuilt = await rebuildMemdaNativeDeps({
        memdaDir,
        nodePath: HOSTILE_NODE,
        execFileImpl: forbidden,
      });
      assert.equal(rebuilt.ok, false);
      assert.equal(rebuilt.code, ROLE_REFUSED_CODE);
      assert.match(rebuilt.message, /^Refusing to rebuild Memda native dependencies/);
      assert.doesNotMatch(rebuilt.message, /\/private\/|\/var\/|tmp/,
        'the refusal is a fixed label, not a host path');

      const npm = await runNpmForNode({
        cwd: memdaDir,
        nodePath: HOSTILE_NODE,
        args: ['install', '--omit=dev'],
        execFileImpl: forbidden,
      });
      assert.ok(npm.err instanceof Error);
      assert.equal(npm.code, ROLE_REFUSED_CODE);
      assert.equal(npm.runner, null);
      assert.equal(npm.command, '');

      assert.deepEqual(calls, [],
        'no caller-provided nodePath, no env npm entry point and no native probe may run for a refused target');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test('runNpmForNode keeps the caller Node/npm resolution for a SOURCE target', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-npm-source-'));
  try {
    const nodePath = path.join(tmp, 'bin', 'node');
    const npmCli = path.join(tmp, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    fs.mkdirSync(path.dirname(nodePath), { recursive: true });
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(nodePath, '');
    fs.writeFileSync(npmCli, '');

    const result = await runNpmForNode({
      cwd: tmp,
      nodePath,
      args: ['install', '--omit=dev', '--loglevel=warn'],
      execFileImpl(file, args, options, cb) {
        assert.equal(file, nodePath, 'the SOURCE lane runs the caller-named runtime');
        assert.deepEqual(args, [npmCli, 'install', '--omit=dev', '--loglevel=warn']);
        assert.equal(options.cwd, tmp);
        assert.equal(options.env.PATH.startsWith(path.dirname(nodePath)), true);
        assert.equal(args.includes('--strict-allow-scripts'), false,
          'a PUBLIC-only flag never reaches a SOURCE command');
        assert.equal(args.some((arg) => arg.startsWith('--ignore-scripts')), false);
        cb(null, 'ok\n', '');
      },
    });

    assert.equal(result.err, null);
    assert.match(result.command, /npm-cli\.js install --omit=dev --loglevel=warn$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveRepairTarget never reads a managed role above the target and never borrows an ancestor pin', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lane-nested-'));
  try {
    // The ENCLOSING directory looks exactly like a managed public payload; the target itself declares
    // no role at all. The enclosing role must not be adopted as the target's.
    writeManagedTarget(tmp, {});
    const nested = path.join(tmp, 'nested', 'packages', 'agent');
    fs.mkdirSync(nested, { recursive: true });
    const resolved = await resolveRepairTarget(nested);
    assert.equal(resolved.lane, 'source', 'the enclosing role is not inherited by the target');
    assert.equal(resolved.context, null, 'no enclosing role was admitted for the target');
    assert.notEqual(resolved.lane, 'public');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── A PRESENT manifest the bounded reader refuses ─────────────────────────
//
// The canonical reader reports ONE fixed failure for every shape it cannot admit, so presence can
// never be inferred from the reader's failure alone. The fixed leaf is therefore proved independently:
// ONLY a demonstrable ENOENT on `<codeRoot>/package.json`, inside a real code root, licenses "this
// root declares nothing". A manifest that exists in ANY other form -- oversized past the reader's own
// bound, a directory, a dangling symlink, any unreadable or unknown-error case -- is a DECLARATION,
// and a declared root that cannot be admitted refuses BEFORE any npm or native-probe effect instead of
// being silently repaired as an unmanaged checkout.

const PRESENT_UNREADABLE_MANIFEST_CASES = [
  {
    name: 'an oversized manifest (past the reader own input bound)',
    prepare(root) {
      fs.writeFileSync(path.join(root, 'package.json'), 'x'.repeat(INSTALLED_METADATA_LIMIT + 1));
    },
  },
  {
    name: 'a directory manifest',
    prepare(root) {
      fs.mkdirSync(path.join(root, 'package.json'));
    },
  },
  {
    name: 'a dangling manifest symlink',
    prepare(root) {
      fs.symlinkSync(path.join(root, 'no-such-manifest.json'), path.join(root, 'package.json'));
    },
  },
];

for (const testCase of PRESENT_UNREADABLE_MANIFEST_CASES) {
  test(`${testCase.name} refuses as a declaration with zero npm/probe effects`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-manifest-shape-'));
    try {
      const memdaDir = path.join(tmp, 'packages', 'agent');
      fs.mkdirSync(memdaDir, { recursive: true });
      testCase.prepare(tmp);
      const calls = [];
      const forbidden = (file, args) => {
        calls.push({ file, args });
        throw new Error('a declared-but-unadmitted root must not run npm or a native probe');
      };

      const target = await resolveRepairTarget(memdaDir);
      assert.equal(target.lane, 'refused', testCase.name);

      const rebuilt = await rebuildMemdaNativeDeps({ memdaDir, nodePath: HOSTILE_NODE, execFileImpl: forbidden });
      assert.equal(rebuilt.ok, false, testCase.name);
      assert.equal(rebuilt.code, ROLE_REFUSED_CODE, testCase.name);

      const npm = await runNpmForNode({
        cwd: memdaDir,
        nodePath: HOSTILE_NODE,
        args: ['install', '--omit=dev'],
        execFileImpl: forbidden,
      });
      assert.equal(npm.code, ROLE_REFUSED_CODE, testCase.name);
      assert.deepEqual(calls, [], `${testCase.name}: nothing may execute for a declared-but-unadmitted root`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test('a readable roleless manifest keeps the legacy SOURCE compatibility (control)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-manifest-roleless-'));
  try {
    // A perfectly ordinary, readable manifest that simply declares no role: the legacy shape this
    // resolver must keep supporting. It is NOT the reader-refusal path at all.
    fs.writeFileSync(path.join(tmp, 'package.json'), `${JSON.stringify({ name: 'roleless-fixture', version: '0.0.0' }, null, 2)}\n`);
    const memdaDir = path.join(tmp, 'packages', 'agent');
    const nodePath = path.join(tmp, 'bin', 'node');
    const npmCli = path.join(tmp, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    fs.mkdirSync(path.dirname(nodePath), { recursive: true });
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(nodePath, '');
    fs.writeFileSync(npmCli, '');
    createFakeInstalledNativeDeps(memdaDir);

    const target = await resolveRepairTarget(memdaDir);
    assert.equal(target.lane, 'source', 'a roleless object is the legacy no-declaration case');
    assert.equal(target.context, null);

    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir,
      nodePath,
      depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
      execFileImpl(file, args, options, cb) {
        calls.push({ file, args });
        cb(null, 'rebuilt dependencies successfully\n', '');
      },
    });

    assert.equal(result.ok, true);
    assert.equal(calls.length, 1, 'exactly the SOURCE rebuild runs');
    assert.equal(calls[0].file, nodePath, 'the SOURCE lane keeps the caller runtime');
    assert.deepEqual(calls[0].args, [npmCli, 'rebuild', ...MEMDA_NATIVE_DEPENDENCIES, '--loglevel=warn']);
    assert.equal(calls[0].args.includes('--strict-allow-scripts'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── The PUBLIC post-repair proof, through the REAL repair owner ───────────
//
// A genuine PUBLIC proof needs a real qualified runtime distribution, which this file cannot
// manufacture -- and must never fake. So the canonical managed-runtime module is MAPPED to a test
// double for the duration of ONE `require` (a module require mapping,
// with no production authority/verification override and no production flag), while everything that
// actually decides the outcome stays real: the repair owner, the command spelling, the PUBLIC child
// environment, the exact adapter (`execFileImpl` DI), the whole-stdout JSON law and the
// admitted-capture comparison. Nothing here claims native, platform or release qualification.

const PUBLIC_CAPTURE = Object.freeze({
  schemaVersion: 1,
  selectedPath: '/fixture/public-runtime/bin/node',
  execPath: '/fixture/public-runtime/bin/node',
  binarySha256: 'a'.repeat(64),
  selectionSha256: 'b'.repeat(64),
  version: 'v24.22.0',
  modules: '137',
  napi: '10',
  platform: process.platform,
  arch: process.arch,
});
const PUBLIC_RUNNER = Object.freeze({
  type: 'node-cli',
  path: '/fixture/public-runtime/lib/node_modules/npm/bin/npm-cli.js',
  version: '11.19.1',
  sha256: 'c'.repeat(64),
  root: '/fixture/public-runtime',
  source: 'verified-public-distribution',
  runtimeDigest: 'd'.repeat(64),
});

/** The canonical probe's own report shape, with one field deliberately perturbed per case. */
function nativeProbeReport({ node = {}, sqlite = {}, sqliteVec = 'loaded', treeSitterBash = 'loaded', ok = true } = {}) {
  return `${JSON.stringify({
    ok,
    checked: MEMDA_NATIVE_DEPENDENCIES,
    node: {
      execPath: PUBLIC_CAPTURE.execPath,
      version: PUBLIC_CAPTURE.version,
      modules: PUBLIC_CAPTURE.modules,
      platform: PUBLIC_CAPTURE.platform,
      arch: PUBLIC_CAPTURE.arch,
      ...node,
    },
    sqlite: { quick_check: 'ok', ...sqlite },
    sqlite_vec: sqliteVec,
    tree_sitter_bash: treeSitterBash,
  })}\n`;
}

/**
 * Map the canonical managed-runtime module to a double for ONE `require` of the repair owner, run
 * `fn` against the MAPPED instance, and restore the module cache exactly afterwards (the restore is
 * awaited until `fn` settles, so no later case can observe a half-restored cache). The mapped instance
 * is asserted to be FRESH, so a silently unmapped require cannot be mistaken for a successful mapping.
 */
async function withManagedRuntimeDouble(doubleExports, fn) {
  const hadCacheEntry = Object.prototype.hasOwnProperty.call(require.cache, MANAGED_RUNTIME_MODULE_PATH);
  const savedManagedRuntime = require.cache[MANAGED_RUNTIME_MODULE_PATH];
  const savedNativeHealth = require.cache[NATIVE_HEALTH_MODULE_PATH];
  try {
    require.cache[MANAGED_RUNTIME_MODULE_PATH] = {
      id: MANAGED_RUNTIME_MODULE_PATH,
      filename: MANAGED_RUNTIME_MODULE_PATH,
      path: path.dirname(MANAGED_RUNTIME_MODULE_PATH),
      loaded: true,
      exports: doubleExports,
      children: [],
      paths: [],
    };
    delete require.cache[NATIVE_HEALTH_MODULE_PATH];
    const mapped = require('../lib/memda-native-health.js');
    if (typeof mapped.rebuildMemdaNativeDeps !== 'function'
        || mapped.rebuildMemdaNativeDeps === liveNativeHealth.rebuildMemdaNativeDeps) {
      throw new Error('managed-runtime mapping failed to load a fresh repair owner');
    }
    return await fn(mapped);
  } finally {
    if (hadCacheEntry) require.cache[MANAGED_RUNTIME_MODULE_PATH] = savedManagedRuntime;
    else delete require.cache[MANAGED_RUNTIME_MODULE_PATH];
    if (savedNativeHealth === undefined) delete require.cache[NATIVE_HEALTH_MODULE_PATH];
    else require.cache[NATIVE_HEALTH_MODULE_PATH] = savedNativeHealth;
  }
}

/**
 * A PUBLIC repair target whose code root is `dir` and whose ADMITTED context is the synthetic tuple
 * above. `driftAfter` makes the mapped context bookend start refusing once it has been called that
 * many times (1 = after the rebuild command, 2 = after the post-repair probe).
 */
function publicRepairWorld({ driftAfter = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-public-repair-'));
  const memdaDir = path.join(dir, 'packages', 'agent');
  fs.mkdirSync(memdaDir, { recursive: true });
  createFakeInstalledNativeDeps(memdaDir);
  const codeRoot = fs.realpathSync(dir);
  const ownRoots = new Set([APP_ROOT, fs.realpathSync(APP_ROOT)]);
  const calls = { contextSelections: 0 };
  const exports = {
    readExpectedManagedRuntimeContext: (root) => (ownRoots.has(root)
      ? { role: 'source', capture: null, npmRunner: null }
      : { role: 'public', capture: PUBLIC_CAPTURE, npmRunner: PUBLIC_RUNNER, codeRoot }),
    readInstalledRuntimeMetadata: () => { throw new Error('the mapped double does not read metadata'); },
    verifyManagedRuntimeContextAsync: async () => ({
      schemaVersion: 1, role: 'public', codeRoot, capture: PUBLIC_CAPTURE, npmRunner: PUBLIC_RUNNER,
    }),
    assertContextSelection: () => {
      calls.contextSelections += 1;
      if (driftAfter !== null && calls.contextSelections > driftAfter) throw new Error('managed runtime drifted');
      return true;
    },
  };
  return { dir, memdaDir, codeRoot, calls, exports };
}

/** The `execFileImpl` adapter: answer the rebuild cleanly, and answer the probe from `postcheck`. */
function publicRepairExec(postcheck) {
  const calls = [];
  const impl = (file, args, options, cb) => {
    calls.push({ file, args, options });
    if (args.length === 2 && args[0] === '-e' && args[1] === _NATIVE_CHECK_SCRIPT) {
      const report = postcheck(calls.length);
      cb(report.err === undefined ? null : report.err, report.stdout === undefined ? '' : report.stdout, report.stderr === undefined ? '' : report.stderr);
      return;
    }
    cb(null, 'rebuilt dependencies successfully\n', '');
  };
  impl.calls = calls;
  impl.probeCalls = () => calls.filter((call) => call.args[0] === '-e');
  return impl;
}

function signalError(signal) {
  const error = new Error(`terminated by ${signal}`);
  error.code = undefined;
  error.signal = signal;
  return error;
}

const PUBLIC_FALSE_SUCCESS_CASES = [
  {
    name: 'a well-formed report from a probe that exited nonzero',
    postcheck: () => ({ err: Object.assign(new Error('exit 3'), { code: 3 }), stdout: nativeProbeReport() }),
  },
  {
    name: 'a well-formed report from a probe terminated by a signal',
    postcheck: () => ({ err: signalError('SIGKILL'), stdout: nativeProbeReport() }),
  },
  {
    name: 'a passing report followed by trailing output',
    postcheck: () => ({ stdout: `${nativeProbeReport()}extra diagnostic line\n` }),
  },
  {
    name: 'a report whose SQLite quick_check is not ok',
    postcheck: () => ({ stdout: nativeProbeReport({ sqlite: { quick_check: 'malformed' } }) }),
  },
  {
    name: 'a report that never loaded sqlite-vec',
    postcheck: () => ({ stdout: nativeProbeReport({ sqliteVec: 'not_checked' }) }),
  },
  {
    name: 'a report that never loaded tree-sitter-bash',
    postcheck: () => ({ stdout: nativeProbeReport({ treeSitterBash: 'not_checked' }) }),
  },
  {
    name: 'a report from a foreign runtime executable',
    postcheck: () => ({ stdout: nativeProbeReport({ node: { execPath: '/somewhere/else/bin/node' } }) }),
  },
  {
    name: 'a report from a foreign runtime version',
    postcheck: () => ({ stdout: nativeProbeReport({ node: { version: 'v25.2.1' } }) }),
  },
  {
    name: 'a report from a foreign runtime ABI',
    postcheck: () => ({ stdout: nativeProbeReport({ node: { modules: '141' } }) }),
  },
];

for (const testCase of PUBLIC_FALSE_SUCCESS_CASES) {
  test(`PUBLIC repair rejects ${testCase.name}`, async () => {
    const world = publicRepairWorld();
    try {
      const exec = publicRepairExec(testCase.postcheck);
      const result = await withManagedRuntimeDouble(world.exports, (mapped) => mapped.rebuildMemdaNativeDeps({
        memdaDir: world.memdaDir,
        nodePath: HOSTILE_NODE,
        depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
        execFileImpl: exec,
      }));

      assert.equal(result.ok, false, testCase.name);
      assert.equal(result.code, 'native_dependency_repair_unverified', testCase.name);
      assert.match(result.message, /did not verify after the repair/u, testCase.name);
      assert.equal(exec.probeCalls().length, 1, `${testCase.name}: the real probe ran exactly once`);
      assert.equal(exec.calls.length, 2, `${testCase.name}: no further command ran after the probe`);
      assert.equal(exec.calls[0].file, PUBLIC_CAPTURE.execPath, `${testCase.name}: the admitted raw runtime ran npm`);
      assert.equal(exec.calls[0].options.env.NODE_OPTIONS, '', `${testCase.name}: PUBLIC env is the qualified one`);
      assert.equal(exec.calls[0].options.env.PYTHONDONTWRITEBYTECODE, '1');
    } finally {
      fs.rmSync(world.dir, { recursive: true, force: true });
    }
  });
}

test('PUBLIC repair accepts only a clean, complete probe of the admitted runtime tuple', async () => {
  const world = publicRepairWorld();
  try {
    const exec = publicRepairExec(() => ({ stdout: nativeProbeReport() }));
    const result = await withManagedRuntimeDouble(world.exports, (mapped) => mapped.rebuildMemdaNativeDeps({
      memdaDir: world.memdaDir,
      nodePath: HOSTILE_NODE,
      depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
      execFileImpl: exec,
    }));

    assert.equal(result.ok, true, result.message);
    assert.equal(exec.calls.length, 2, 'one rebuild command, then one native probe');
    const [rebuild, probe] = exec.calls;
    assert.equal(rebuild.file, PUBLIC_CAPTURE.execPath, 'the EXACT admitted raw runtime runs npm');
    assert.deepEqual(rebuild.args, [
      PUBLIC_RUNNER.path, 'rebuild', ...MEMDA_NATIVE_DEPENDENCIES, '--loglevel=warn', '--strict-allow-scripts',
    ], 'the bound co-located npm runner, the reviewed PUBLIC script policy, no forced ignore-scripts');
    assert.equal(rebuild.args.some((arg) => arg.startsWith('--ignore-scripts')), false);
    assert.equal(rebuild.options.env.NODE_OPTIONS, '');
    assert.equal(rebuild.options.env.NODE_PATH, '');
    assert.equal(rebuild.options.env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(rebuild.options.env.npm_execpath, undefined, 'no ambient npm entry point can be injected');
    assert.equal(rebuild.options.env.PATH.startsWith(`${PUBLIC_RUNNER.root}/bin`), true);
    assert.deepEqual(probe.args, ['-e', _NATIVE_CHECK_SCRIPT]);
    assert.equal(probe.file, PUBLIC_CAPTURE.execPath, 'the probe runs under the captured RAW runtime');
    assert.equal(result.runtime.execPath, PUBLIC_CAPTURE.execPath, 'the measured runtime is reported');
    assert.equal(result.runtime.version, PUBLIC_CAPTURE.version);
    assert.equal(result.runtime.modules, PUBLIC_CAPTURE.modules);
    assert.equal(result.runtime.sqliteVec, 'loaded');
    assert.equal(result.runtime.treeSitterBash, 'loaded');
  } finally {
    fs.rmSync(world.dir, { recursive: true, force: true });
  }
});

test('PUBLIC repair refuses as changed when the runtime drifts around the rebuild, with no probe', async () => {
  const world = publicRepairWorld({ driftAfter: 1 });
  try {
    const exec = publicRepairExec(() => ({ stdout: nativeProbeReport() }));
    const result = await withManagedRuntimeDouble(world.exports, (mapped) => mapped.rebuildMemdaNativeDeps({
      memdaDir: world.memdaDir,
      nodePath: HOSTILE_NODE,
      depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
      execFileImpl: exec,
    }));

    assert.equal(result.ok, false);
    assert.equal(result.code, 'native_dependency_runtime_changed');
    assert.equal(exec.calls.length, 1, 'the rebuild ran once and nothing followed it');
    assert.equal(exec.probeCalls().length, 0, 'no post-repair probe runs against a drifted runtime');
  } finally {
    fs.rmSync(world.dir, { recursive: true, force: true });
  }
});

test('PUBLIC repair refuses as changed when the runtime drifts under the post-repair probe', async () => {
  const world = publicRepairWorld({ driftAfter: 2 });
  try {
    const exec = publicRepairExec(() => ({ stdout: nativeProbeReport() }));
    const result = await withManagedRuntimeDouble(world.exports, (mapped) => mapped.rebuildMemdaNativeDeps({
      memdaDir: world.memdaDir,
      nodePath: HOSTILE_NODE,
      depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
      execFileImpl: exec,
    }));

    assert.equal(result.ok, false);
    assert.equal(result.code, 'native_dependency_runtime_changed');
    assert.match(result.message, /changed while the post-repair native probe ran/u);
    assert.equal(exec.calls.length, 2, 'the probe ran, and no further command followed');
    assert.equal(exec.probeCalls().length, 1);
  } finally {
    fs.rmSync(world.dir, { recursive: true, force: true });
  }
});

test('the managed-runtime module cache is restored after every mapped case', () => {
  // A leaked mapping would silently change every later case in this file, so the restore is asserted
  // rather than assumed.
  assert.equal(require('../lib/memda-native-health.js'), liveNativeHealth,
    'the repair owner in the cache is the SAME live instance this file imported');
  const managedRuntime = require('@memda/shared/managed-runtime.js');
  assert.equal(typeof managedRuntime.readExpectedManagedRuntimeContext, 'function');
  assert.equal(typeof managedRuntime.verifyManagedRuntimeContextAsync, 'function');
  assert.equal(typeof managedRuntime.assertContextSelection, 'function');
  assert.equal(managedRuntime.INSTALLED_METADATA_LIMIT, INSTALLED_METADATA_LIMIT,
    'the canonical reader bound is back in place, not a double');
  assert.equal(typeof rebuildMemdaNativeDeps, 'function');
});

// ── The WORKSPACE-ROOT node_modules guard ───────────────────────────────────────────────────────
//
// `npm install`/`npm rebuild` run with a workspace MEMBER as cwd do not write `<cwd>/node_modules`:
// npm walks up to the nearest ancestor whose `package.json` declares a `workspaces` glob matching cwd
// and reifies THAT root's `node_modules` instead ("Removing non-directory <root>/node_modules"). When
// that root's node_modules is a symlink into a shared install, npm deletes the symlink and writes a
// real tree — and writes through the link's target — so every later `require` in this and every other
// checkout that shared it fails. The guard must inspect EVERY node_modules npm could write.
//
// Synthetic names only (examplecorp / example.com): a throwaway workspace under a temp dir whose root
// node_modules is a symlink to a separate temp "shared" directory.

/**
 * A synthetic npm workspace under a fresh temp dir:
 *   <tmp>/package.json            workspaces (defaults to ["packages/*"])
 *   <tmp>/packages/app/            a workspace member (the repair target)
 *   <tmp>/node_modules            a symlink to <tmp>/shared-install (when symlinked)
 *   <tmp>/shared-install/         the "shared" tree the symlink points into
 */
function makeWorkspace({ workspaces = ['packages/*'], symlinkRoot = true, member = ['packages', 'app'] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-ws-'));
  const shared = path.join(tmp, 'shared-install');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'SENTINEL.txt'), 'shared tree\n');
  fs.writeFileSync(path.join(tmp, 'package.json'), `${JSON.stringify({
    name: 'examplecorp-example-workspace', version: '0.0.0', private: true, workspaces,
  }, null, 2)}\n`);
  const memberDir = path.join(tmp, ...member);
  fs.mkdirSync(memberDir, { recursive: true });
  fs.writeFileSync(path.join(memberDir, 'package.json'), `${JSON.stringify({
    name: '@example/example-app', version: '0.0.0', private: true,
  }, null, 2)}\n`);
  const nodeModules = path.join(tmp, 'node_modules');
  if (symlinkRoot) fs.symlinkSync(shared, nodeModules, 'dir');
  else fs.mkdirSync(nodeModules, { recursive: true });
  return { tmp, shared, memberDir, nodeModules };
}

function recordingExec(calls) {
  return (file, args, options, cb) => {
    calls.push({ file, args, cwd: options.cwd });
    cb(null, `${args.join(' ')} ok\n`, '');
  };
}

test('rebuildMemdaNativeDeps refuses a symlinked workspace-root node_modules with zero npm calls', async () => {
  const ws = makeWorkspace();
  try {
    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: ws.memberDir,
      nodePath: '/usr/local/bin/node',
      execFileImpl(...args) {
        calls.push(args);
        throw new Error('npm must never run for a shared workspace-root node_modules');
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'native_dependency_shared_node_modules');
    assert.match(result.message, /Refusing to rebuild/);
    // The refusal names the OFFENDING root (the workspace root), not the member's own (absent) one.
    assert.match(result.message, new RegExp(ws.nodeModules.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(result.node_modules.shared, true);
    assert.deepEqual(calls, [], 'no npm command may run before the guard refuses');

    // The symlink survived, still points at the same shared target, and the target is intact.
    const after = fs.lstatSync(ws.nodeModules);
    assert.equal(after.isSymbolicLink(), true, 'the workspace-root node_modules symlink must survive the refusal');
    assert.equal(fs.readlinkSync(ws.nodeModules), ws.shared);
    assert.equal(fs.existsSync(path.join(ws.shared, 'SENTINEL.txt')), true, 'the shared tree must be untouched');
  } finally {
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

test('inspectMemdaNodeModules reports the enclosing workspace root and marks it shared', () => {
  const ws = makeWorkspace();
  try {
    const info = inspectMemdaNodeModules(ws.memberDir);

    assert.equal(info.workspace_root, path.resolve(ws.tmp));
    assert.equal(info.roots.length, 2, 'the member own root AND the workspace root are inspected');
    assert.equal(info.shared, true, 'a shared workspace root makes the whole inspection shared');

    // The member's own node_modules does not exist, so the historical top-level fields stay false.
    assert.equal(info.exists, false);
    assert.equal(info.symlink, false);
    assert.equal(info.ownedByMemdaDir, true);

    const workspaceEntry = info.roots.find((entry) => entry.path === ws.nodeModules);
    assert.equal(workspaceEntry.shared, true);
    assert.equal(workspaceEntry.symlink, true);
    assert.equal(workspaceEntry.ownedByMemdaDir, false);
  } finally {
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

test('shouldRebuildNativeDeps declines when only the workspace-root node_modules is shared', () => {
  const ws = makeWorkspace();
  try {
    const node_modules = inspectMemdaNodeModules(ws.memberDir);
    assert.equal(
      shouldRebuildNativeDeps({ ok: false, code: 'native_dependency_missing', node_modules }),
      false,
      'the supervisor must not even attempt a rebuild for a shared workspace-root node_modules',
    );
  } finally {
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

test('a real, owned workspace-root node_modules keeps the legacy repair path (control)', async () => {
  const ws = makeWorkspace({ symlinkRoot: false });
  try {
    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: ws.memberDir,
      nodePath: '/usr/local/bin/node',
      depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
      execFileImpl: recordingExec(calls),
    });

    assert.equal(result.ok, true, result.message);
    assert.equal(result.code, 'ok');
    assert.ok(calls.length >= 1, 'the SOURCE rebuild still runs for a plain, owned workspace root');
    assert.equal(calls[0].cwd, ws.memberDir);
    assert.equal(inspectMemdaNodeModules(ws.memberDir).shared, false);
    assert.equal(inspectMemdaNodeModules(ws.memberDir).workspace_root, path.resolve(ws.tmp));
  } finally {
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

test('a directory the workspaces glob does not match is not treated as a workspace member', async () => {
  const ws = makeWorkspace();
  try {
    const outside = path.join(ws.tmp, 'not-a-member');
    fs.mkdirSync(outside, { recursive: true });

    // The outer workspace root's node_modules is a symlink, but `not-a-member` is not covered by
    // `packages/*`, so npm would write `<outside>/node_modules` — not the shared root — and the walk
    // does not reach it.
    const info = inspectMemdaNodeModules(outside);
    assert.equal(info.workspace_root, null);
    assert.equal(info.shared, false);

    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: outside,
      nodePath: '/usr/local/bin/node',
      depsDoctorCheckDeps: () => ({ ok: true, missing: [], invalid: [] }),
      execFileImpl: recordingExec(calls),
    });
    assert.equal(result.ok, true, 'an unmapped directory keeps the legacy contract');
    assert.equal(calls[0].cwd, outside);
  } finally {
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

test('the workspaces object form and ** globs resolve the same workspace root', async () => {
  const ws = makeWorkspace({ workspaces: { packages: ['apps/**'] }, member: ['apps', 'team', 'app'] });
  try {
    const info = inspectMemdaNodeModules(ws.memberDir);
    assert.equal(info.workspace_root, path.resolve(ws.tmp));
    assert.equal(info.shared, true);

    const calls = [];
    const result = await rebuildMemdaNativeDeps({
      memdaDir: ws.memberDir,
      nodePath: '/usr/local/bin/node',
      execFileImpl(...args) {
        calls.push(args);
        throw new Error('npm must never run for a shared ** workspace root');
      },
    });
    assert.equal(result.code, 'native_dependency_shared_node_modules');
    assert.deepEqual(calls, []);
  } finally {
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

test('the workspace walk stops at the enclosing .git boundary', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-git-'));
  try {
    // An ancestor ABOVE the git boundary declares a glob that would match, but the walk must stop at
    // the boundary and never consult it.
    fs.writeFileSync(path.join(tmp, 'package.json'), `${JSON.stringify({
      name: 'examplecorp-outer', version: '0.0.0', private: true, workspaces: ['repo/packages/*'],
    })}\n`);
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify({
      name: 'examplecorp-repo', version: '0.0.0', private: true,
    })}\n`);
    const memberDir = path.join(repo, 'packages', 'app');
    fs.mkdirSync(memberDir, { recursive: true });

    const info = inspectMemdaNodeModules(memberDir);
    assert.equal(info.workspace_root, null, 'the ancestor above the .git boundary is never adopted');
    assert.equal(info.roots.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the sqlite-driver repair guard refuses a workspace member with a symlinked root node_modules', () => {
  const ws = makeWorkspace();
  try {
    // The member's OWN node_modules exists as a plain, owned directory; only the enclosing workspace
    // ROOT's is a symlink. That is the exact blind spot this change closes: pre-fix the guard saw an
    // owned member node_modules and let npm run (which would then reify the symlinked root).
    fs.mkdirSync(path.join(ws.memberDir, 'node_modules'), { recursive: true });
    // Strip the test-process signals from a COPY of env so this exercises the shared-tree guard
    // specifically, then load lib/sqlite-driver.js fresh with execFileSync stubbed BEFORE its
    // top-level destructure runs — so a guard regression cannot spawn real npm.
    const strippedEnv = { ...process.env };
    delete strippedEnv.NODE_TEST_CONTEXT;
    delete strippedEnv.CTM_TEST_HERMETIC;

    const calls = [];
    const original = childProcess.execFileSync;
    childProcess.execFileSync = (...args) => {
      calls.push(args);
      throw new Error('TEST GUARD: execFileSync must never be called from this test');
    };
    try {
      delete require.cache[require.resolve('../lib/sqlite-driver')];
      const sqliteDriver = require('../lib/sqlite-driver');
      const missingModuleError = Object.assign(
        new Error("Cannot find module 'better-sqlite3'"),
        { code: 'MODULE_NOT_FOUND' },
      );

      const result = sqliteDriver.defaultRepairRunner(missingModuleError, {
        env: strippedEnv,
        projectRoot: ws.memberDir,
      });

      assert.equal(result.ok, false);
      assert.ok(
        result.attempts.some((attempt) => /repair refused: shared node_modules/.test(attempt.label)),
        `expected a shared-node_modules refusal, got ${JSON.stringify(result.attempts)}`,
      );
      assert.deepEqual(calls, [], 'npm must never be spawned when the workspace-aware guard refuses');
    } finally {
      childProcess.execFileSync = original;
      delete require.cache[require.resolve('../lib/sqlite-driver')];
    }
  } finally {
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

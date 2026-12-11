'use strict';
// Acceptance:
// lib/landing/config.js — the `.ctm.json#landing` object, its typed validation errors, gate
// autodetect per ecosystem, gatesHash, and the project-config `_normalize` passthrough.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { resolveRepoRoot } = require('@memda/shared/repo-root');
const { findProjectConfig, _clearCache } = require('../lib/project-config');
const trustedRepos = require('../lib/trusted-repos');
const { loadLandingConfig, loadTargetLandingConfig, gatesHash, autodetectGates, landingTargetAndPublish } = require('../lib/landing/config');

// The shipped installer package's directory, from the layout table (`packages/installer/` here,
// `packages/installer/` in the OSS export), for the closure-policy pin below: a tree-derived path the
// fixture repo does not track.
const INSTALLER_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/installer')];
const CLOSURE_POLICY_PIN = `${INSTALLER_DIR}/lib/runtime-closure-policy.json`;

let tmpDirs = [];

function run(cwd, args) {
  // Host /etc/gitconfig may install hooks for every repo on the machine, so fixtures never read
  // system/global config; the env is sanitized inline (tools/git-test-env.js) at the spawn site.
  return execFileSync('git', args, {
    cwd,
    env: {
      ...sanitizedGitEnv({ ...process.env }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf8',
  });
}

// A scratch git repo (so the cachePaths/regenerate checks are exercised) with the given
// `.ctm.json` body; files listed in `tracked` are committed. The directory is realpath'd up
// front: `loadLandingConfig` resolves the repo toplevel through git (which reports physical
// paths, e.g. /private/var/... on macOS), and every expectation is written against that form.
function mkRepo(config, opts = {}) {
  const created = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'landing-config-'));
  fs.mkdirSync(created, { recursive: true });
  const dir = fs.realpathSync(created);
  tmpDirs.push(dir);
  run(dir, ['init', '-q', '-b', 'main', '.']);
  run(dir, ['config', 'user.name', 'Landing Test']);
  run(dir, ['config', 'user.email', 'landing-test@example.com']);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\nbuild/\n');
  for (const [name, content] of Object.entries(opts.files || { 'src/index.js': '// tracked\n' })) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'base']);
  if (config !== undefined) {
    fs.writeFileSync(path.join(dir, '.ctm.json'), typeof config === 'string' ? config : JSON.stringify(config));
  }
  _clearCache();
  return dir;
}

// The repo-local `.ctm.json` a landing loader reads is trusted only when its directory
// is on the machine's trust list, so every scratch repo THIS file makes is trusted for it — the subject
// here is the POLICY (validation, autodetect, gatesHash), and the trust list has its own file
// (`landing-repo-trust.test.js`). The reader is live, so a repo created inside a test body is trusted by
// the time that test loads it.
beforeEach(() => {
  _clearCache();
  trustedRepos.configure({
    // `resolveRepoRoot` is in the list because one case below reads THIS repository's own checked-in
    // policy (`<repo>/.ctm.json`), which is a config file like any other.
    getSetting: (key, fallback) => (key === trustedRepos.SETTING_KEY ? [...tmpDirs, resolveRepoRoot(__dirname)] : fallback),
  });
});

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
  _clearCache();
  trustedRepos._reset();
});

describe('loadLandingConfig defaults', () => {
  test('a repo without .ctm.json still resolves: toplevel + autodetected gates', () => {
    const dir = mkRepo(undefined, { files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) } });
    // Autodetect and the target resolver run against the toplevel, so an unconfigured repo works
    // exactly like a configured one instead of refusing.
    assert.strictEqual(findProjectConfig(dir), null, 'sanity: nothing above the scratch dir');
    const config = loadLandingConfig(dir);
    assert.strictEqual(config.configDir, dir);
    assert.strictEqual(config.gatesSource, 'autodetect');
    assert.deepStrictEqual(config.gates, [{ name: 'npm-test', run: 'npm test', timeoutSeconds: 3600 }]);
    assert.strictEqual(config.target, 'main');
    assert.strictEqual(config.mode, 'serial');
    assert.strictEqual(config.guard, false);
  });

  test('an empty config yields serial mode, the main branch, and no gates', () => {
    const dir = mkRepo({});
    const config = loadLandingConfig(dir);
    assert.strictEqual(config.target, 'main');
    assert.strictEqual(config.mode, 'serial');
    assert.deepStrictEqual(config.gates, []);
    assert.strictEqual(config.gatesSource, 'none');
    assert.deepStrictEqual(config.regenerate, []);
    assert.deepStrictEqual(config.refresh, [], 'refresh defaults to no entries');
    assert.deepStrictEqual(config.registries, []);
    assert.deepStrictEqual(config.cachePaths, []);
    assert.strictEqual(config.guard, false);
    assert.strictEqual(config.configDir, dir);
  });

  test('a subdirectory cwd resolves to the same config as the toplevel', () => {
    const dir = mkRepo({ landing: { target: 'main', cachePaths: ['node_modules'] } });
    const sub = path.join(dir, 'deep', 'nested');
    fs.mkdirSync(sub, { recursive: true });
    const fromSub = loadLandingConfig(sub);
    // The git-backed checks (check-ignore, ls-files) and autodetect all run relative to
    // configDir, so a submit from a subdirectory is the same submit as one from the root.
    assert.strictEqual(fromSub.configDir, dir);
    assert.deepStrictEqual(fromSub, loadLandingConfig(dir));
  });

  test('a .ctm.json ABOVE the repo is not inherited', () => {
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-above-')));
    tmpDirs.push(parent);
    fs.writeFileSync(path.join(parent, '.ctm.json'), JSON.stringify({ landing: { target: 'from-parent', guard: true } }));
    _clearCache();
    const dir = mkRepo(undefined, { dir: path.join(parent, 'repo') });
    // Sanity: the walker really does find the parent's file — the loader must ignore it anyway.
    assert.strictEqual(findProjectConfig(dir).dir, parent);
    const config = loadLandingConfig(dir);
    assert.strictEqual(config.configDir, dir);
    assert.strictEqual(config.target, 'main');
    assert.strictEqual(config.guard, false);
    // ...and a config INSIDE the repo still wins over the one above it.
    fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({ landing: { target: 'inside' } }));
    _clearCache();
    assert.strictEqual(loadLandingConfig(dir).target, 'inside');
  });

  test('outside a git repository the loader refuses with not_a_repo', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-norepo-'));
    tmpDirs.push(dir);
    assert.throws(() => loadLandingConfig(dir), (error) => {
      assert.strictEqual(error.code, 'not_a_repo');
      return true;
    });
  });

  test('target defaults to master when the repo has no main branch', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-config-')));
    tmpDirs.push(dir);
    run(dir, ['init', '-q', '-b', 'trunk', '.']);
    run(dir, ['config', 'user.name', 'Landing Test']);
    run(dir, ['config', 'user.email', 'landing-test@example.com']);
    fs.writeFileSync(path.join(dir, 'file.txt'), 'x\n');
    run(dir, ['add', '-A']);
    run(dir, ['commit', '-qm', 'base']);
    fs.writeFileSync(path.join(dir, '.ctm.json'), '{}');
    _clearCache();
    assert.strictEqual(loadLandingConfig(dir).target, 'main');
    run(dir, ['branch', '-m', 'master']);
    _clearCache();
    assert.strictEqual(loadLandingConfig(dir).target, 'master');
  });
});

describe('gate autodetect', () => {
  test('package.json with a test script', () => {
    const dir = mkRepo({}, { files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) } });
    const config = loadLandingConfig(dir);
    assert.deepStrictEqual(config.gates, [{ name: 'npm-test', run: 'npm test', timeoutSeconds: 3600 }]);
    assert.strictEqual(config.gatesSource, 'autodetect');
  });

  test('package.json without a test script falls through to none', () => {
    const dir = mkRepo({}, { files: { 'package.json': JSON.stringify({ scripts: { build: 'x' } }) } });
    const config = loadLandingConfig(dir);
    assert.deepStrictEqual(config.gates, []);
    assert.strictEqual(config.gatesSource, 'none');
  });

  test('Makefile test target', () => {
    const dir = mkRepo({}, { files: { Makefile: 'all:\n\techo hi\ntest:\n\tnode --test\n' } });
    assert.deepStrictEqual(autodetectGates(dir), {
      gates: [{ name: 'make-test', run: 'make test', timeoutSeconds: 3600 }],
      gatesSource: 'autodetect',
    });
  });

  test('pyproject.toml, Cargo.toml and go.mod', () => {
    const py = mkRepo({}, { files: { 'pyproject.toml': '[project]\nname = "x"\n' } });
    assert.strictEqual(autodetectGates(py).gates[0].run, 'python -m pytest');
    const cargo = mkRepo({}, { files: { 'Cargo.toml': '[package]\nname = "x"\n' } });
    assert.strictEqual(autodetectGates(cargo).gates[0].run, 'cargo test');
    const go = mkRepo({}, { files: { 'go.mod': 'module example.com/x\n' } });
    assert.strictEqual(autodetectGates(go).gates[0].run, 'go test ./...');
  });

  test('an explicit gates array wins over autodetect and is normalized', () => {
    const dir = mkRepo({
      landing: { gates: [{ name: 'tests', run: 'npm test' }, { name: 'lint', run: 'npm run lint', timeoutSeconds: 60 }] },
    }, { files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) } });
    const config = loadLandingConfig(dir);
    assert.deepStrictEqual(config.gates, [
      { name: 'tests', run: 'npm test', timeoutSeconds: 3600 },
      { name: 'lint', run: 'npm run lint', timeoutSeconds: 60 },
    ]);
    assert.strictEqual(config.gatesSource, 'config');
  });
});

describe('typed validation errors', () => {
  test('config_unknown_key names the offending key', () => {
    const dir = mkRepo({ landing: { targt: 'main' } });
    assert.throws(() => loadLandingConfig(dir), (error) => {
      assert.strictEqual(error.code, 'config_unknown_key');
      assert.strictEqual(error.key, 'targt');
      return true;
    });
  });

  test('config_mode_unsupported rejects anything but serial', () => {
    const dir = mkRepo({ landing: { mode: 'batch' } });
    assert.throws(() => loadLandingConfig(dir), (error) => {
      assert.strictEqual(error.code, 'config_mode_unsupported');
      assert.strictEqual(error.mode, 'batch');
      return true;
    });
    const ok = mkRepo({ landing: { mode: 'serial' } });
    assert.strictEqual(loadLandingConfig(ok).mode, 'serial');
  });

  test('config_cache_path_not_ignored requires git-ignored cachePaths', () => {
    const bad = mkRepo({ landing: { cachePaths: ['node_modules'] } });
    assert.strictEqual(loadLandingConfig(bad).cachePaths[0], 'node_modules');
    const dirOnly = mkRepo({ landing: { cachePaths: ['build'] } });
    assert.ok(!fs.existsSync(path.join(dirOnly, 'build')), 'the cache directory does not exist yet');
    assert.strictEqual(loadLandingConfig(dirOnly).cachePaths[0], 'build', 'a `build/` ignore covers an absent build cache');
    const unignored = mkRepo({ landing: { cachePaths: ['src'] } });
    assert.throws(() => loadLandingConfig(unignored), (error) => {
      assert.strictEqual(error.code, 'config_cache_path_not_ignored');
      assert.strictEqual(error.path, 'src');
      return true;
    });
  });

  test('config_regenerate_unmatched requires every glob to match a tracked file', () => {
    const dir = mkRepo({
      landing: { regenerate: [{ paths: ['docs/INDEX.html', 'src/**/*.js'], run: 'node bin/gen.js' }], cachePaths: [] },
    });
    assert.throws(() => loadLandingConfig(dir), (error) => {
      assert.strictEqual(error.code, 'config_regenerate_unmatched');
      assert.strictEqual(error.path, 'docs/INDEX.html');
      return true;
    });
    const matched = mkRepo({ landing: { regenerate: [{ paths: ['src/**/*.js'], run: 'node bin/gen.js' }] } });
    assert.deepStrictEqual(loadLandingConfig(matched).regenerate, [{ paths: ['src/**/*.js'], run: 'node bin/gen.js' }]);
  });

  // `landing.refresh` — the entries that regenerate a tree-derived pin
  // (the closure policy's digests) on every train. Validated exactly like `regenerate`, because it
  // is the same shape with a different trigger; an unknown KEY is still refused by ALLOWED_KEYS.
  test('config_refresh_unmatched requires every refresh glob to match a tracked file', () => {
    const unmatched = mkRepo({ landing: { refresh: [{ paths: [CLOSURE_POLICY_PIN], run: 'node tools/closure-policy-rebind.js' }] } });
    assert.throws(() => loadLandingConfig(unmatched), (error) => {
      assert.strictEqual(error.code, 'config_refresh_unmatched');
      assert.strictEqual(error.path, CLOSURE_POLICY_PIN);
      return true;
    });
  });

  test('a valid refresh entry is accepted and exposed as config.refresh', () => {
    const dir = mkRepo({
      landing: { refresh: [{ paths: ['src/**/*.js'], run: 'node tools/closure-policy-rebind.js' }] },
    });
    assert.deepStrictEqual(loadLandingConfig(dir).refresh, [
      { paths: ['src/**/*.js'], run: 'node tools/closure-policy-rebind.js' },
    ]);
  });

  test('config_invalid covers structurally wrong values', () => {
    const cases = [
      { landing: { gates: 'npm test' } },
      { landing: { gates: [{ run: 'npm test' }] } },
      { landing: { gates: [{ name: 'x' }] } },
      { landing: { gates: [{ name: 'x', run: 'npm test', timeoutSeconds: 0 }] } },
      { landing: { regenerate: [{ paths: [], run: 'x' }] } },
      { landing: { refresh: [{ paths: [], run: 'x' }] } },
      { landing: { refresh: [{ paths: ['src/**/*.js'] }] } },
      { landing: { refresh: 'src/**/*.js' } },
      { landing: { registries: [1] } },
      { landing: { cachePaths: 'node_modules' } },
      { landing: { guard: 'yes' } },
      { landing: { target: '' } },
    ];
    for (const body of cases) {
      const dir = mkRepo(body);
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `${JSON.stringify(body)} -> ${error.code}`);
        return true;
      });
    }
  });

  // `landing.batch` — the window ceiling and how long a
  // lone job waits for company. Both are normalized to integers with code defaults, so the runner
  // never has to ask whether batching is configured.
  test('batch normalizes to {max, waitSeconds} with the defaults', () => {
    const absent = mkRepo({ landing: { target: 'main' } });
    assert.deepStrictEqual(loadLandingConfig(absent).batch, { max: 8, waitSeconds: 0 });
    const empty = mkRepo({ landing: { batch: {} } });
    assert.deepStrictEqual(loadLandingConfig(empty).batch, { max: 8, waitSeconds: 0 });
    const explicit = mkRepo({ landing: { batch: { max: 3, waitSeconds: 10 } } });
    assert.deepStrictEqual(loadLandingConfig(explicit).batch, { max: 3, waitSeconds: 10 });
    // A window of 1 and "wait 0" ARE values, not "unset".
    const serial = mkRepo({ landing: { batch: { max: 1, waitSeconds: 0 } } });
    assert.deepStrictEqual(loadLandingConfig(serial).batch, { max: 1, waitSeconds: 0 });
  });

  test('a malformed landing.batch is config_invalid and names the field', () => {
    const cases = [
      [{ batch: 'batch' }, 'batch'],
      [{ batch: { max: 0 } }, 'batch.max'],
      [{ batch: { max: 1.5 } }, 'batch.max'],
      [{ batch: { max: '4' } }, 'batch.max'],
      [{ batch: { waitSeconds: -1 } }, 'batch.waitSeconds'],
      [{ batch: { waitSeconds: 2.5 } }, 'batch.waitSeconds'],
    ];
    for (const [body, field] of cases) {
      const dir = mkRepo({ landing: body });
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `${JSON.stringify(body)} -> ${error.code}`);
        assert.strictEqual(error.field, field, `${JSON.stringify(body)} -> field ${error.field}`);
        return true;
      });
    }
    const unknown = mkRepo({ landing: { batch: { size: 4 } } });
    assert.throws(() => loadLandingConfig(unknown), (error) => {
      assert.strictEqual(error.code, 'config_unknown_key');
      assert.strictEqual(error.key, 'size');
      return true;
    });
  });

  // `landing.admission` — the merge-first switch. The SOURCE
  // default is merge-first, so an unconfigured repo takes the new path unless it says otherwise; the
  // other mode, and the env kill switch, live in lib/landing/merge-first.js.
  test('admission normalizes to merge-first by default and accepts gate-first', () => {
    const absent = mkRepo({ landing: { target: 'main' } });
    assert.strictEqual(loadLandingConfig(absent).admission, 'merge-first', 'the source default');
    const empty = mkRepo({ landing: { admission: undefined } });
    assert.strictEqual(loadLandingConfig(empty).admission, 'merge-first');
    const explicit = mkRepo({ landing: { admission: 'gate-first' } });
    assert.strictEqual(loadLandingConfig(explicit).admission, 'gate-first');
    const again = mkRepo({ landing: { admission: 'merge-first' } });
    assert.strictEqual(loadLandingConfig(again).admission, 'merge-first');
  });

  test('a malformed landing.admission is config_invalid and names the field', () => {
    for (const body of [{ admission: 'gated-first' }, { admission: true }, { admission: '' }, { admission: 1 }]) {
      const dir = mkRepo({ landing: body });
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `${JSON.stringify(body)} -> ${error.code}`);
        assert.strictEqual(error.field, 'admission', `${JSON.stringify(body)} -> field ${error.field}`);
        return true;
      });
    }
  });

  // The base-rerun budget. It is ALWAYS normalized to an object, so the
  // runner never has to ask whether triage was configured; `false` is the documented "off" spelling
  // (`maxFiles: 0`, which the runner reads as "never rerun"), not an error.
  test('triage normalizes to {maxFiles}, defaulting to 8 and to 0 when turned off', () => {
    const absent = mkRepo({ landing: { target: 'main' } });
    assert.deepStrictEqual(loadLandingConfig(absent).triage, { maxFiles: 8 });
    const empty = mkRepo({ landing: { triage: {} } });
    assert.deepStrictEqual(loadLandingConfig(empty).triage, { maxFiles: 8 });
    const explicit = mkRepo({ landing: { triage: { maxFiles: 3 } } });
    assert.deepStrictEqual(loadLandingConfig(explicit).triage, { maxFiles: 3 });
    const zero = mkRepo({ landing: { triage: { maxFiles: 0 } } });
    assert.deepStrictEqual(loadLandingConfig(zero).triage, { maxFiles: 0 }, '0 is a value, not "unset"');
    const off = mkRepo({ landing: { triage: false } });
    assert.deepStrictEqual(loadLandingConfig(off).triage, { maxFiles: 0 });
  });

  test('triage refuses a non-integer or negative maxFiles, and unknown triage keys', () => {
    for (const maxFiles of [-1, 1.5, 'x', null, true]) {
      const dir = mkRepo({ landing: { triage: { maxFiles } } });
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `triage.maxFiles=${JSON.stringify(maxFiles)} -> ${error.code}`);
        return true;
      });
    }
    const notObject = mkRepo({ landing: { triage: 'on' } });
    assert.throws(() => loadLandingConfig(notObject), (error) => error.code === 'config_invalid');
    const unknownKey = mkRepo({ landing: { triage: { maxFiles: 1, maxRuns: 2 } } });
    assert.throws(() => loadLandingConfig(unknownKey), (error) => {
      assert.strictEqual(error.code, 'config_unknown_key');
      assert.strictEqual(error.key, 'maxRuns');
      return true;
    });
  });

  test('triage.lintTimeoutMs is accepted as a positive integer and refused otherwise', () => {
    assert.deepStrictEqual(loadLandingConfig(mkRepo({ landing: { triage: { lintTimeoutMs: 600000 } } })).triage,
      { maxFiles: 8, lintTimeoutMs: 600000 });
    for (const lintTimeoutMs of [0, -1, 1.5, 'x', null]) {
      const dir = mkRepo({ landing: { triage: { lintTimeoutMs } } });
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `triage.lintTimeoutMs=${JSON.stringify(lintTimeoutMs)} -> ${error.code}`);
        return true;
      });
    }
  });

  test('triage.admissionLintTimeoutMs is accepted as a positive integer and refused otherwise', () => {
    assert.deepStrictEqual(loadLandingConfig(mkRepo({ landing: { triage: { admissionLintTimeoutMs: 600000 } } })).triage,
      { maxFiles: 8, admissionLintTimeoutMs: 600000 });
    assert.deepStrictEqual(loadLandingConfig(mkRepo({ landing: { triage: { lintTimeoutMs: 400000, admissionLintTimeoutMs: 900000 } } })).triage,
      { maxFiles: 8, lintTimeoutMs: 400000, admissionLintTimeoutMs: 900000 });
    for (const admissionLintTimeoutMs of [0, -1, 1.5, 'x', null]) {
      const dir = mkRepo({ landing: { triage: { admissionLintTimeoutMs } } });
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `triage.admissionLintTimeoutMs=${JSON.stringify(admissionLintTimeoutMs)} -> ${error.code}`);
        return true;
      });
    }
  });

  test('guard and registries pass through', () => {
    const dir = mkRepo({ landing: { guard: true, registries: ['routes/**', '.env.example'], target: 'develop' } });
    const config = loadLandingConfig(dir);
    assert.strictEqual(config.guard, true);
    assert.deepStrictEqual(config.registries, ['routes/**', '.env.example']);
    assert.strictEqual(config.target, 'develop');
  });
});

describe('gatesHash', () => {
  test('is the sha256 of the gate array and changes with the gates', () => {
    const gates = [{ name: 'tests', run: 'npm test', timeoutSeconds: 3600 }];
    assert.strictEqual(gatesHash(gates), crypto.createHash('sha256').update(JSON.stringify(gates)).digest('hex'));
    assert.notStrictEqual(gatesHash(gates), gatesHash([{ name: 'tests', run: 'npm test', timeoutSeconds: 3601 }]));
    assert.strictEqual(gatesHash([]), crypto.createHash('sha256').update('[]').digest('hex'));
  });
});

describe('project-config _normalize passthrough', () => {
  test('the landing object survives the walker untouched', () => {
    const landing = { target: 'main', gates: [{ name: 'tests', run: 'npm test' }], unknownKeyInside: true };
    const dir = mkRepo({ landing, provider: 'claude-code' });
    const found = findProjectConfig(dir);
    assert.deepStrictEqual(found.data.landing, landing);
    assert.strictEqual(found.data.provider, 'claude-code');
    // The landing validator, not _normalize, owns the rejection of unknown keys.
    assert.throws(() => loadLandingConfig(dir), (error) => error.code === 'config_unknown_key');
  });

  test('a non-object landing is dropped by _normalize and read as "not configured"', () => {
    for (const value of ['nope', ['nope'], 7]) {
      const dir = mkRepo({ landing: value });
      assert.strictEqual(findProjectConfig(dir).data.landing, undefined);
      const config = loadLandingConfig(dir);
      assert.strictEqual(config.mode, 'serial');
      assert.strictEqual(config.gatesSource, 'none');
    }
  });
});

describe('loadTargetLandingConfig (the policy comes from the target commit)', () => {
  const strict = { landing: { gates: [{ name: 'tests', run: 'npm test' }] } };

  test('a branch that weakens its own .ctm.json is still gated by the target policy', () => {
    const dir = mkRepo(strict);
    run(dir, ['add', '.ctm.json']);
    run(dir, ['commit', '-qm', 'policy']);
    run(dir, ['checkout', '-qb', 'feature']);
    fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({ landing: { gates: [{ name: 'tests', run: 'echo ok' }] } }));
    run(dir, ['commit', '-qam', 'weaken the gate']);
    _clearCache();
    assert.strictEqual(loadLandingConfig(dir).gates[0].run, 'echo ok');
    const config = loadTargetLandingConfig(dir);
    assert.strictEqual(config.gates[0].run, 'npm test');
    assert.strictEqual(config.policySource, 'refs/heads/main');
  });

  test('gate autodetect reads the target commit, not the working tree', () => {
    const dir = mkRepo(undefined, { files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) } });
    run(dir, ['checkout', '-qb', 'feature']);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: {} }));
    run(dir, ['commit', '-qam', 'drop the test script']);
    assert.strictEqual(loadLandingConfig(dir).gatesSource, 'none');
    const config = loadTargetLandingConfig(dir);
    assert.strictEqual(config.gatesSource, 'autodetect');
    assert.strictEqual(config.gates[0].run, 'npm test');
  });

  test('a missing target branch and a target disagreement are typed refusals', () => {
    const dir = mkRepo({ landing: { target: 'trunk' } });
    assert.throws(() => loadTargetLandingConfig(dir), (error) => error.code === 'target_missing');
    const other = mkRepo({ landing: { target: 'release' } });
    run(other, ['add', '.ctm.json']);
    run(other, ['commit', '-qm', 'policy names release']);
    run(other, ['branch', 'release']);
    fs.writeFileSync(path.join(other, '.ctm.json'), JSON.stringify({ landing: { target: 'main' } }));
    _clearCache();
    assert.throws(() => loadTargetLandingConfig(other), (error) => error.code === 'config_target_mismatch');
  });
});

// `landing.publish`'s resolver half — `resolve`, `resolveAgent`, `resolveMaxMinutes` and
// `resolveFastGate`. Every default lives in SOURCE, so a repository that never mentions them gets the
// behaviour and a normalized publish block that is always complete.
describe('landing.publish resolver policy', () => {
  test('the four resolver keys default in SOURCE, with the fast gate as a full gate entry', () => {
    const dir = mkRepo({ landing: { publish: {} } });
    const publish = loadLandingConfig(dir).publish;
    assert.strictEqual(publish.resolve, 'session');
    assert.strictEqual(publish.resolveAgent, 'claude');
    assert.strictEqual(publish.resolveMaxMinutes, 120);
    assert.deepStrictEqual(publish.resolveFastGate, {
      name: 'resolve-fast-gate',
      run: 'bash tools/resolve-fast-gate.sh',
      timeoutSeconds: 2400,
    });
    // The pre-existing keys are untouched by the addition.
    assert.strictEqual(publish.remote, 'origin');
    assert.strictEqual(publish.branch, 'main');
    assert.strictEqual(publish.auto, true);
    assert.strictEqual(publish.follow, true);
    assert.strictEqual(publish.followIntervalMs, 900000);
    assert.strictEqual(publish.maxRetrains, 3);
  });

  test('an absent publish block is still "off" (null), resolver keys included', () => {
    const dir = mkRepo({ landing: { target: 'main' } });
    assert.strictEqual(loadLandingConfig(dir).publish, null);
  });

  test('explicit resolver values are accepted and exposed', () => {
    const dir = mkRepo({
      landing: {
        publish: {
          resolve: 'off',
          resolveAgent: 'codex',
          resolveMaxMinutes: 1440,
          resolveFastGate: { name: 'fast', run: 'bash bin/fast.sh', timeoutSeconds: 30 },
        },
      },
    });
    const publish = loadLandingConfig(dir).publish;
    assert.strictEqual(publish.resolve, 'off');
    assert.strictEqual(publish.resolveAgent, 'codex');
    assert.strictEqual(publish.resolveMaxMinutes, 1440);
    assert.deepStrictEqual(publish.resolveFastGate, { name: 'fast', run: 'bash bin/fast.sh', timeoutSeconds: 30 });
  });

  test('each invalid resolver value is config_invalid and names its field', () => {
    const cases = [
      [{ resolve: 'auto' }, 'publish.resolve'],
      [{ resolveAgent: 'gpt' }, 'publish.resolveAgent'],
      [{ resolveMaxMinutes: 9 }, 'publish.resolveMaxMinutes'],
      [{ resolveMaxMinutes: 1441 }, 'publish.resolveMaxMinutes'],
      [{ resolveMaxMinutes: 12.5 }, 'publish.resolveMaxMinutes'],
    ];
    for (const [publish, field] of cases) {
      const dir = mkRepo({ landing: { publish } });
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `${JSON.stringify(publish)} -> ${error.code}`);
        assert.strictEqual(error.field, field, `${JSON.stringify(publish)} -> ${error.field}`);
        return true;
      });
    }
  });

  test('a malformed resolveFastGate is config_invalid and is validated like a landing.gates entry', () => {
    const cases = [{ name: 'fast' }, { name: 'fast', run: '' }, { name: 'fast', run: 'bash x', timeoutSeconds: 0 }, 'bash bin/fast.sh'];
    for (const resolveFastGate of cases) {
      const dir = mkRepo({ landing: { publish: { resolveFastGate } } });
      assert.throws(() => loadLandingConfig(dir), (error) => {
        assert.strictEqual(error.code, 'config_invalid', `${JSON.stringify(resolveFastGate)} -> ${error.code}`);
        assert.match(error.message, /landing\.publish\.resolveFastGate/, 'the refusal names the key');
        return true;
      });
    }
  });

  test('an unknown publish key is still config_unknown_key', () => {
    const dir = mkRepo({ landing: { publish: { resolveAgentt: 'claude' } } });
    assert.throws(() => loadLandingConfig(dir), (error) => {
      assert.strictEqual(error.code, 'config_unknown_key');
      assert.strictEqual(error.key, 'resolveAgentt');
      return true;
    });
  });
});

// The landing gate COLLECTS failures by default, so this repository's own policy must
// not opt the landing train into the diagnostic cut. The assertions read the normalized policy the
// production loader hands `land` — the checked-in `.ctm.json` through the real walker/validator,
// never the file's text and never a second, hand-written copy of the policy.
//
// This case SKIPS when `.ctm.json` is absent: the published export routes it to a private
// destination, so the public export ships this test without the file, and a `// @test-inputs:`
// declaration for it would be an unmatched declaration there. The ALWAYS-RUN configuration guard is the
// `landing-gate-fail-fast` source pin (packages/ctm/lint/source-pins.json), which reads the same
// gate command and forbids `--fail-fast`; this case is the runtime half that also proves the loader
// normalizes it, and it is not by itself what keeps the result cache honest.
describe('the checked-in landing policy collects failures', () => {
  test('no configured gate opts into --fail-fast, and the commit gate keeps its other arguments', (t) => {
    // The repository root by the shared marker walk (`packages/shared/repo-root.js`), the same resolver the
    // runtime uses; `loadLandingConfig` resolves the git toplevel from it itself. Resolved HERE so a
    // tree that cannot resolve a root reports its own case instead of failing the whole file at load.
    const repoRoot = resolveRepoRoot(__dirname);
    const ctmJson = path.join(repoRoot, '.ctm.json');
    if (!fs.existsSync(ctmJson)) {
      t.skip('<repo>/.ctm.json is not present (routed out of the public export)');
      return;
    }
    const config = loadLandingConfig(repoRoot);
    assert.strictEqual(config.gatesSource, 'config', 'this repository configures its own gates');
    assert.ok(config.gates.length > 0, 'the repository must keep at least one gate');
    for (const gate of config.gates) {
      assert.doesNotMatch(
        gate.run,
        /--fail-fast(?:\s|$)/,
        `${gate.name} must not opt the landing gate into the diagnostic cut: ${gate.run}`,
      );
    }
    // The flag is the only argument that went -- the named commit gate still runs the
    // staged-snapshot commit gate with its train/evidence/selection/plan-base transport intact.
    const commitGate = config.gates.find((gate) => gate.name === 'commit-gate');
    assert.ok(commitGate, `the commit gate must still be configured: ${JSON.stringify(config.gates)}`);
    assert.match(commitGate.run, /(?:^|\s)--commit(?:\s|$)/, commitGate.run);
    assert.match(commitGate.run, /(?:^|\s)--staged-snapshot(?:\s|$)/, commitGate.run);
    for (const flag of ['--root', '--evidence-root', '--selection-out', '--plan-base']) {
      assert.ok(commitGate.run.includes(`${flag} `), `${flag} must survive the edit: ${commitGate.run}`);
    }
  });
});

// The pure part of the
// policy — no filesystem, no git, no `.ctm.json` — the watchdog's reader and the owner-merge door
// share. `validateLanding` is refactored onto it, so these three cases are also the guarantee that the
// refactor did not move a single error code or default.
describe('landingTargetAndPublish: the pure landing policy', () => {
  test('an absent landing block is {target:null, publish:null} — not a throw, not a default', () => {
    assert.deepStrictEqual(landingTargetAndPublish(undefined, '/x'), { target: null, publish: null });
    assert.deepStrictEqual(landingTargetAndPublish(null, '/x'), { target: null, publish: null });
    assert.deepStrictEqual(landingTargetAndPublish({}, '/x'), { target: null, publish: null });
  });

  test('an empty target is config_invalid (a branch name cannot be the empty string)', () => {
    assert.throws(() => landingTargetAndPublish({ target: '' }, '/x'), (error) => {
      assert.strictEqual(error.code, 'config_invalid');
      return true;
    });
  });

  test('an unknown publish key is config_unknown_key and names it', () => {
    assert.throws(() => landingTargetAndPublish({ publish: { bogus: 1 } }, '/x'), (error) => {
      assert.strictEqual(error.code, 'config_unknown_key');
      assert.strictEqual(error.key, 'bogus');
      return true;
    });
  });

  test('a named target and a publish block come back verbatim', () => {
    const policy = landingTargetAndPublish({ target: 'trunk', publish: { remote: 'upstream', branch: 'develop' } }, '/x');
    assert.strictEqual(policy.target, 'trunk');
    assert.strictEqual(policy.publish.remote, 'upstream');
    assert.strictEqual(policy.publish.branch, 'develop');
  });

  test('a non-object landing block is config_invalid (the same code validateLanding reports)', () => {
    assert.throws(() => landingTargetAndPublish('main', '/x'), (error) => {
      assert.strictEqual(error.code, 'config_invalid');
      return true;
    });
  });
});

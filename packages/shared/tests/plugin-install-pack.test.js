'use strict';

// `plugin pack`
// builds the installable artifact for a plugin directory and REFUSES one that cannot be installed on
// another machine — a package that is not a plugin, one the host's own manifest rule rejects, one
// whose settings schema does not validate, one with an unbundled `file:`/`link:` dependency, and one
// depending on a core native module.
//
// Everything here is hermetic: the refusal cases never reach npm at all (their runner throws), the
// pass cases run the real npm against a LOCAL directory only, and the two install cases run
// `npm install` with `npm_config_offline=true` — so a run that succeeds proves the tarball supplied
// what the plugin needed, not the network.
//
// That real `npm install` is why this FILE carries a PER_FILE_TIMEOUT_MS row in tools/lib-test-env.js
// (300 000 ms, the integration budget): its cost tracks the host, not the code, and the deps built
// below already grant npm `timeout: 120_000` per call, so a 60 000 ms unit budget sits beneath the one
// call it must accommodate. Same shape as tests/ctm-lazy-requires.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../plugin-install');
const pack = require('../plugin-install/pack');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CLI = path.join(__dirname, '..', 'plugin-install', 'cli.js');
const RELAY_DIR = path.join(REPO_ROOT, 'plugins', 'relay');
const RELAY_RUNTIME = path.join(RELAY_DIR, 'node_modules', '@memda', 'relay-runtime');

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-pack-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A plugin fixture: package.json + the entry the packed manifest points at.
function writePlugin(dir, pkg = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture-plugin', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 }, ...pkg }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = { id: "fixture", apiVersion: 1, activate() {} };\n');
  return dir;
}

// The refusal cases must be decided BEFORE npm is reached: a runner that throws makes that a test
// failure rather than a silent extra pack.
function refusalDeps(base) {
  const never = () => { throw new Error('npm was invoked for a plugin `pack` must refuse'); };
  return { fs, env: {}, cwd: base, home: path.join(base, 'home'), execPath: process.execPath, now: () => 0, log: () => {}, warn: () => {}, run: never, runLive: never };
}

// The real runner, with npm forced OFF the network. `npm_config_offline=true` is the
// mechanism: npm resolves from its cache only, so an install that succeeds is one the tarball paid
// for.
const OFFLINE_ENV = { ...process.env, npm_config_offline: 'true' };

function realDeps(base) {
  // Every npm call this run made, so an assertion failure carries npm's own words instead of just an
  // exit code (the engine reports the code; the reason is in the stderr it does not keep).
  const npmLog = [];
  const spawn = (cmd, args, opts = {}) => {
    const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, ...opts, env: opts.env || OFFLINE_ENV });
    const out = { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
    if (cmd === 'npm') npmLog.push({ args, status: out.status, stderr: out.stderr.slice(-2000) });
    return out;
  };
  return {
    fs,
    env: OFFLINE_ENV,
    cwd: base,
    home: path.join(base, 'home'),
    execPath: process.execPath,
    now: () => Date.now(),
    log: () => {},
    warn: () => {},
    run: spawn,
    runLive: (cmd, args, opts = {}) => {
      const r = spawn(cmd, args, opts);
      return { status: r.status, stderr: r.stderr, error: r.error };
    },
    npmLog,
  };
}

// npm's failed calls, for an assertion message. Empty string when nothing failed.
function npmDetail(deps) {
  const failed = deps.npmLog.filter((call) => call.status !== 0);
  if (failed.length === 0) return '';
  return `\n${failed.map((call) => `npm ${call.args.join(' ')} exited ${call.status}:\n${call.stderr}`).join('\n')}`;
}

// What a tarball actually contains (no shell interpolation: the path is an argv element).
function tarMembers(tarball) {
  const r = childProcess.spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
  assert.equal(r.status, 0, `could not list ${tarball}: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean);
}

function layoutFor(home) {
  return { root: home, pluginsDir: path.join(home, 'plugins'), source: path.join(home, 'source'), dataDir: path.join(home, 'data') };
}

// Run a function expected to refuse, and return the thrown error (fails loudly if it did not).
function refusal(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new assert.AssertionError({ message: 'expected a refusal, but the call succeeded' });
}

test('pack: the core-native list is the DERIVED one (evidence, not a guess)', () => {
  // The names core itself links natively: every dependency of packages/agent/package.json and
  // packages/ctm/package.json whose installed copy carries a native build step (binding.gyp /
  // prebuilds/ / an install script that compiles). Asserted so the list cannot quietly grow or lose a
  // name: `better-sqlite3` is one such native dependency.
  assert.deepEqual([...pack.CORE_NATIVE_MODULES], ['better-sqlite3', 'koffi', 'node-pty', 'tree-sitter-bash']);
  assert.ok(pack.CORE_NATIVE_MODULES.includes('better-sqlite3'));
  assert.ok(Object.isFrozen(pack.CORE_NATIVE_MODULES));
});

test('a dependency on a core native module is refused core_native_dependency, before npm runs', (t) => {
  const base = tmpDir(t);
  const fixture = writePlugin(path.join(base, 'native'), { dependencies: { 'better-sqlite3': '^12.11.1' } });
  const out = path.join(base, 'out');
  const err = refusal(() => engine.pack(refusalDeps(base), { dir: fixture, outDir: out }));
  assert.equal(err.name, 'InstallError');
  assert.equal(err.code, 'core_native_dependency');
  assert.match(err.message, /dependencies\.better-sqlite3 is a native module of the core install/);
  // A refusal writes nothing: no tarball, and the fixture is still exactly the two files it was.
  assert.equal(fs.existsSync(out), false);
  assert.deepEqual(fs.readdirSync(fixture).sort(), ['index.js', 'package.json']);

  // Bundling does not launder it: the self-containedness rule forbids the dependency, and bundling says nothing about the
  // plugin being loadable against core's own build.
  const bundled = writePlugin(path.join(base, 'native-bundled'), {
    dependencies: { 'better-sqlite3': '^12.11.1' },
    bundleDependencies: ['better-sqlite3'],
  });
  assert.equal(refusal(() => engine.pack(refusalDeps(base), { dir: bundled, outDir: out })).code, 'core_native_dependency');

  // `optionalDependencies` counts too: npm installs it when it can.
  const optional = writePlugin(path.join(base, 'native-optional'), { optionalDependencies: { 'node-pty': '^1.2.0' } });
  assert.equal(refusal(() => engine.pack(refusalDeps(base), { dir: optional, outDir: out })).code, 'core_native_dependency');
});

test('an unbundled file:/link: dependency is refused file_dependency; a bundled one packs and installs', (t) => {
  const base = tmpDir(t);
  const out = path.join(base, 'out');

  // The fixture's local paths are FICTIONS, and they must name nothing this tree carries: the
  // export rewrites a path token it can RESOLVE in the tools tree, and it rewrites one inside a REGEX
  // literal while leaving the `../`-leading string beside it alone. Spelling a real directory here
  // (e.g. `packages/shared/example-runtime`) would make the fixture's declared range and the
  // assertion disagree in the EXPORTED layout only: the assertion carried
  // `\(file:\.\.\/\.\.\/packages\/shared\/example-runtime\)` while the engine reported the range the
  // fixture declared, `file:../../shared/example-runtime`. One constant feeds BOTH the fixture and the
  // expectation, so the assertion can never restate the path differently from the package.json the
  // engine reads — in either layout, whatever the export moves.
  const localDep = 'file:../../local-deps/example-runtime';
  const linkedDep = 'link:../linked';

  const unbundled = writePlugin(path.join(base, 'local-dep'), {
    dependencies: { 'example-runtime': localDep },
    optionalDependencies: { linked: linkedDep },
  });
  const err = refusal(() => engine.pack(refusalDeps(base), { dir: unbundled, outDir: out }));
  assert.equal(err.code, 'file_dependency');
  assert.ok(err.message.includes(`dependencies.example-runtime is a local path (${localDep})`), err.message);
  assert.ok(err.message.includes(`optionalDependencies.linked is a local path (${linkedDep})`), err.message);
  assert.equal(fs.existsSync(out), false, 'a refused pack wrote a tarball');

  // The fix the rule asks for: BUNDLE it. npm copies the dependency into the tarball, so the install
  // needs neither the path it came from nor the registry — and the packed manifest must therefore not
  // be refused by `add` either ("add refuses a packed manifest with an ESCAPING file: dep").
  const runtime = path.join(base, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ name: 'example-runtime', version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(runtime, 'index.js'), 'module.exports = { protocol: 1 };\n');
  const bundled = writePlugin(path.join(base, 'bundled-dep'), {
    name: 'bundled-dep',
    dependencies: { 'example-runtime': 'file:../runtime' },
    bundleDependencies: ['example-runtime'],
  });
  fs.mkdirSync(path.join(bundled, 'node_modules'), { recursive: true });
  fs.symlinkSync(runtime, path.join(bundled, 'node_modules', 'example-runtime'));

  const deps = realDeps(base);
  const result = engine.pack(deps, { dir: bundled, outDir: out });
  assert.equal(result.name, 'bundled-dep');
  assert.equal(result.version, '1.0.0');
  assert.match(String(result.integrity), /^sha512-/);
  assert.equal(result.tarball, path.join(out, 'bundled-dep-1.0.0.tgz'));
  assert.ok(fs.existsSync(result.tarball));
  // npm's own report of what it copied in — the evidence that the local path is now inside the file.
  assert.deepEqual(result.bundled, ['example-runtime']);
  const members = tarMembers(result.tarball);
  assert.ok(members.includes('package/node_modules/example-runtime/index.js'), `the bundled dependency is not in the tarball: ${members.join(', ')}`);
  // pack reads the directory and writes into --out; the fixture is untouched.
  assert.deepEqual(fs.readdirSync(bundled).sort(), ['index.js', 'node_modules', 'package.json']);

  // ...and the tarball really installs, with no network (npm_config_offline): the bundled path is
  // never resolved on the installing machine.
  const home = path.join(base, 'home-install');
  const entries = engine.addPlugins(deps, { layout: layoutFor(home), specs: [result.tarball], cwd: base });
  assert.equal(entries[0].status, 'installed', entries[0].error);
  assert.equal(entries[0].name, 'bundled-dep');
  assert.ok(fs.existsSync(path.join(home, 'plugins', 'node_modules', 'bundled-dep', 'node_modules', 'example-runtime', 'package.json')));
});

test('pack refuses a directory that is not a plugin, a manifest the host rejects, and invalid settings', (t) => {
  const base = tmpDir(t);
  const out = path.join(base, 'out');

  // Not declared as a plugin at all.
  const plain = path.join(base, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, 'package.json'), JSON.stringify({ name: 'plain-lib', version: '1.0.0' }));
  const notAPlugin = refusal(() => engine.pack(refusalDeps(base), { dir: plain, outDir: out }));
  assert.equal(notAPlugin.code, 'not_a_plugin');
  assert.equal(notAPlugin.name, 'InstallError');

  // The host's own rule, reported with the host's own code (already covered for `add`; pack must not
  // translate it either).
  const tooNew = writePlugin(path.join(base, 'too-new'), { memda: { plugin: true, apiVersion: 2 } });
  assert.equal(refusal(() => engine.pack(refusalDeps(base), { dir: tooNew, outDir: out })).code, 'plugin_api_version_too_new');

  // A settings schema that does not validate.
  const badSettings = writePlugin(path.join(base, 'bad-settings'), {
    memda: { plugin: true, apiVersion: 1, settings: { omiKey: { type: 'string' } } },
  });
  const settings = refusal(() => engine.pack(refusalDeps(base), { dir: badSettings, outDir: out }));
  assert.equal(settings.code, 'settings_invalid');
  assert.match(settings.message, /"title" is required/);

  // An unreadable manifest is a refusal with a code too, never a raw throw.
  const empty = path.join(base, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  assert.equal(refusal(() => engine.pack(refusalDeps(base), { dir: empty, outDir: out })).code, 'plugin_manifest_unreadable');

  assert.equal(fs.existsSync(out), false);
});

test('the CLI packs a fixture end to end: human text, --json, refusal and usage exits', (t) => {
  const base = tmpDir(t);
  const run = (args, cwd = base) => childProcess.spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd, timeout: 120_000, env: OFFLINE_ENV });
  const fixture = writePlugin(path.join(base, 'cli-plugin'), { name: 'cli-packing-plugin' });
  const out = path.join(base, 'out');

  const human = run(['pack', fixture, '--out', out]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /packed cli-packing-plugin@1\.0\.0/);
  assert.match(human.stdout, /tarball: .*cli-packing-plugin-1\.0\.0\.tgz/);
  assert.ok(fs.existsSync(path.join(out, 'cli-packing-plugin-1.0.0.tgz')));

  const json = run(['pack', fixture, '--out', path.join(base, 'out-json'), '--json']);
  assert.equal(json.status, 0, json.stderr);
  const document = JSON.parse(json.stdout);
  assert.equal(document.ok, true);
  assert.equal(document.results.length, 1);
  assert.equal(document.results[0].name, 'cli-packing-plugin');
  assert.match(String(document.results[0].integrity), /^sha512-/);
  // `--json` keeps stdout machine-readable: the human lines went to stderr.
  assert.match(json.stderr, /packed cli-packing-plugin@1\.0\.0/);

  // A refusal: exit 1, the machine code on stderr, and a `{ ok: false, code }` document on stdout.
  const refused = run(['pack', writePlugin(path.join(base, 'cli-native'), { dependencies: { 'better-sqlite3': '^12.11.1' } }), '--out', out, '--json']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /core_native_dependency/);
  assert.equal(JSON.parse(refused.stdout).code, 'core_native_dependency');

  // Usage errors: exit 2, and none of them needs a --root (pack is not an install-root verb).
  for (const args of [['pack'], ['pack', fixture, 'extra'], ['pack', fixture, '--out'], ['pack', fixture, '--out=--json'], ['list', '--out', out]]) {
    assert.equal(run(args).status, 2, `expected a usage error for: ${args.join(' ')}`);
  }
  assert.equal(run(['list']).status, 2, '--root is still required for the verbs that need it');
});

test('plugins/relay packs into a tarball the engine installs into an EMPTY plugin home, offline', (t) => {
  // The linked plugin's `file:../../shared/example-runtime` dependency is exactly what the self-containedness rule forbids;
  // `bundleDependencies` is what makes it installable as an artifact. Packing it needs that
  // dependency present in the working copy — a checkout that was never `npm install`ed cannot produce
  // a self-contained tarball, so this is reported as a skip with the reason rather than a false pass.
  if (!fs.existsSync(path.join(RELAY_RUNTIME, 'package.json'))) {
    t.skip(`plugins/relay has no installed dependencies at ${RELAY_RUNTIME}; run \`npm install\` in plugins/relay`);
    return;
  }
  const base = tmpDir(t);
  const deps = realDeps(base);
  const out = path.join(base, 'out');
  const result = engine.pack(deps, { dir: RELAY_DIR, outDir: out });
  assert.equal(result.name, '@memda/plugin-relay');
  assert.match(String(result.integrity), /^sha512-/);
  assert.ok(fs.existsSync(result.tarball), `no tarball at ${result.tarball}`);
  assert.deepEqual(result.bundled, ['@memda/relay-runtime']);
  // The bundling holds deterministically: the local dependency is INSIDE the artifact, so the machine that
  // installs it resolves no path outside the tarball.
  const members = tarMembers(result.tarball);
  for (const file of ['package.json', 'protocol.js', 'acme.js']) {
    assert.ok(members.includes(`package/node_modules/@memda/relay-runtime/${file}`), `the bundled runtime is not in the tarball: ${members.join(', ')}`);
  }

  // An EMPTY plugin home, and npm forced offline (`npm_config_offline=true`). Every hermetic run gets
  // a faked `$HOME` (tools/lib-test-env.js), so npm's cache is empty there and the one thing the
  // tarball cannot supply — `ws`, a REGISTRY dependency relay declares and does not bundle — has no
  // cached copy to come from: npm says ENOTCACHED. That is an environment limit, not a verdict on the
  // artifact (asserted above), so it is reported as a skip naming npm's own words; anything else that
  // breaks the install still fails this test.
  const home = path.join(base, 'empty-home');
  const layout = layoutFor(home);
  const [entry] = engine.addPlugins(deps, { layout, specs: [result.tarball], cwd: base });
  const detail = npmDetail(deps);
  if (entry.status !== 'installed' && /ENOTCACHED/.test(detail) && !result.bundled.some((name) => detail.includes(name))) {
    t.diagnostic(`npm install could not run offline in this run:\n${detail}`);
    t.skip('this run has a hermetic $HOME, so npm\'s cache holds no copy of relay\'s registry dependency (ws); the artifact itself — its bundled file: dependency included — is asserted above');
    return;
  }
  assert.equal(entry.status, 'installed', `${entry.error} (code ${entry.code})${detail}`);
  assert.equal(entry.name, '@memda/plugin-relay');
  assert.equal(entry.apiVersion, 1);
  assert.ok(fs.existsSync(path.join(layout.pluginsDir, 'node_modules', '@memda', 'plugin-relay', 'package.json')));
  // The bundled runtime really landed inside the installed package, not beside it.
  assert.ok(fs.existsSync(path.join(layout.pluginsDir, 'node_modules', '@memda', 'plugin-relay', 'node_modules', '@memda', 'relay-runtime', 'protocol.js')));
  // ...and the manifest records the artifact, so a later update re-packs the same tarball.
  assert.equal(entry.integrity, result.integrity);
});

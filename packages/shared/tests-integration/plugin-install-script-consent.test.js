'use strict';

// Lifecycle-script consent coverage for packages/shared/plugin-install/index.js
// Lifecycle-script consent for third-party plugins.
//
// `npm pack` of a git/directory spec runs the package's `prepare`, and `npm install` runs
// preinstall/install/postinstall of the plugin AND of every transitive dependency. Neither call has a
// consent step, so both now ALWAYS run with `--ignore-scripts`, and a plugin whose own manifest
// declares install scripts is installed files-only until its EXACT `<name>@<version>` is approved —
// through `allowScripts` on the engine (`--allow-scripts` on the CLI, the Plugins tab's tick) or
// through the approval a previous manifest entry recorded for the same identity.
//
// Everything here is LOCAL and OFFLINE: the fixtures are built in a temp dir (`npm pack` of a
// directory; the dependency is a local `git init` repo reached by a `git+file:` URL, npm's own way to
// install a dependency with no registry and no network), the npm cache is a temp dir, and npm runs
// with `npm_config_offline=true` — so a run that succeeds proves nothing was fetched.
//
// `npm rebuild <name>@<version> --prefix <pluginsDir>` runs THAT package's install scripts only, which
// is what makes "the plugin is approved, its dependency is not" observable as two markers.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../plugin-install');

const CLI = path.join(__dirname, '..', 'plugin-install', 'cli.js');

function tmpDir(t, prefix = 'plugin-script-consent-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

// A lifecycle script is run through `sh`, so the marker write goes through a tiny helper FILE and two
// quoted absolute paths — nested double quotes inside `node -e "…"` are re-quoted by the shell and
// do not survive.
const MARKER_HELPER = "require('node:fs').writeFileSync(process.argv[2], 'ran');\n";

/** The `node "<helper>" "<marker>"` command a postinstall/prepare runs — the observable side effect. */
function markerCommand(base, marker) {
  const helper = path.join(base, 'write-marker.cjs');
  if (!fs.existsSync(helper)) fs.writeFileSync(helper, MARKER_HELPER);
  return `node "${helper}" "${marker}"`;
}

function run(cmd, args, opts = {}) {
  const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, ...opts });
  return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

function gitInit(dir) {
  const init = run('git', ['init', '-q'], { cwd: dir });
  assert.equal(init.status, 0, `git init failed in ${dir}: ${init.stderr}`);
  run('git', ['add', '-A'], { cwd: dir });
  const commit = run('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', 'commit', '-qm', 'init'], { cwd: dir });
  assert.equal(commit.status, 0, `git commit failed in ${dir}: ${commit.stderr}`);
  return dir;
}

/**
 * The fixture: a synthetic dependency (a local git repo with a postinstall marker) and a synthetic
 * plugin that depends on it by `git+file:` and declares its own postinstall marker.
 */
function fixture(t, options = {}) {
  const base = tmpDir(t);
  const markers = path.join(base, 'markers');
  fs.mkdirSync(markers, { recursive: true });
  const depMarker = path.join(markers, 'dependency.marker');
  const pluginMarker = path.join(markers, 'plugin.marker');

  const depRepo = path.join(base, 'dependency-repo');
  writeJson(path.join(depRepo, 'package.json'), {
    name: 'synthetic-dep',
    version: '1.0.0',
    main: 'index.js',
    scripts: { postinstall: markerCommand(base, depMarker) },
  });
  fs.writeFileSync(path.join(depRepo, 'index.js'), 'module.exports = {};\n');
  gitInit(depRepo);

  const pluginDir = path.join(base, 'plugin');
  writeJson(path.join(pluginDir, 'package.json'), {
    name: 'synthetic-plugin',
    version: options.version || '1.0.0',
    main: 'index.js',
    memda: { apiVersion: 1 },
    scripts: { postinstall: markerCommand(base, pluginMarker), ...(options.scripts || {}) },
    dependencies: { 'synthetic-dep': `git+file://${depRepo}` },
  });
  fs.writeFileSync(path.join(pluginDir, 'index.js'), options.entry || 'module.exports = {};\n');

  const root = path.join(base, 'install');
  return {
    base,
    markers,
    depRepo,
    depMarker,
    pluginDir,
    pluginMarker,
    layout: { root, pluginsDir: path.join(root, 'plugins'), source: path.join(root, 'source') },
    // A fresh approval run must start from an empty marker set, or the assertions prove nothing.
    clearMarkers() {
      fs.rmSync(depMarker, { force: true });
      fs.rmSync(pluginMarker, { force: true });
    },
  };
}

/** Real deps (fs, spawnSync npm/tar/git) with every npm call forced off the network. */
function realDeps(base) {
  const calls = [];
  const warnLines = [];
  const env = {
    ...process.env,
    // No registry is contacted — a temp cache plus offline mode makes that a failure, not a
    // silent fetch. A temp `HOME`/`npm_config_prefix` keeps the run away from the developer's own npm.
    npm_config_cache: path.join(base, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_prefix: path.join(base, 'npm-prefix'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
  const spawn = (cmd, args, opts = {}) => {
    calls.push([cmd, ...args]);
    return run(cmd, args, { ...opts, env: { ...env, ...(opts.env || {}) } });
  };
  const deps = {
    fs,
    env,
    cwd: base,
    home: base,
    execPath: process.execPath,
    now: () => Date.now(),
    log: () => {},
    warn: (message) => { warnLines.push(String(message)); },
    run: spawn,
    runLive: spawn,
  };
  return { deps, calls, warnLines };
}

const hasCall = (calls, cmd, first) => calls.some((call) => call[0] === cmd && call[1] === first);

test('an unapproved plugin runs neither its own nor its dependency\'s scripts', (t) => {
  const s = fixture(t);
  const { deps, calls, warnLines } = realDeps(s.base);

  const [entry] = engine.addPlugins(deps, { layout: s.layout, specs: [s.pluginDir] });

  assert.equal(entry.status, 'installed', JSON.stringify(entry));
  assert.equal(entry.name, 'synthetic-plugin');
  assert.equal(entry.version, '1.0.0');
  // The declared script TEXT is recorded, and the entry says it was not approved/run.
  assert.deepEqual(Object.keys(entry.scripts), ['postinstall']);
  assert.equal(entry.scripts.postinstall, markerCommand(s.base, s.pluginMarker));
  assert.equal(entry.scriptsApproved, false);
  // Neither marker: npm pack and npm install both ran with --ignore-scripts.
  assert.equal(fs.existsSync(s.pluginMarker), false, 'the plugin\'s postinstall ran without consent');
  assert.equal(fs.existsSync(s.depMarker), false, 'a dependency\'s postinstall ran without consent');
  const packCall = calls.find((call) => call[0] === 'npm' && call[1] === 'pack');
  const installCall = calls.find((call) => call[0] === 'npm' && call[1] === 'install');
  assert.ok(packCall.includes('--ignore-scripts'), `npm pack ran without --ignore-scripts: ${packCall.join(' ')}`);
  assert.ok(installCall.includes('--ignore-scripts'), `npm install ran without --ignore-scripts: ${installCall.join(' ')}`);
  // ... and the warning says what was NOT run and how to approve it.
  const warning = warnLines.find((line) => line.includes('synthetic-plugin@1.0.0'));
  assert.ok(warning, `no warning about the unrun scripts: ${JSON.stringify(warnLines)}`);
  assert.match(warning, /--allow-scripts synthetic-plugin@1\.0\.0/);
  // The manifest records the same thing, so a later `update` can re-apply an approval.
  const manifest = JSON.parse(fs.readFileSync(path.join(s.layout.pluginsDir, 'memda-plugins.json'), 'utf8'));
  assert.equal(manifest.plugins[0].scriptsApproved, false);
  assert.equal(manifest.plugins[0].scripts.postinstall, markerCommand(s.base, s.pluginMarker));
});

test('approving the plugin runs its scripts only — the dependency stays files-only', (t) => {
  const s = fixture(t);
  const { deps, calls } = realDeps(s.base);

  const [entry] = engine.addPlugins(deps, { layout: s.layout, specs: [s.pluginDir], allowScripts: ['synthetic-plugin@1.0.0'] });

  assert.equal(entry.status, 'installed', JSON.stringify(entry));
  assert.equal(entry.scriptsApproved, true);
  assert.deepEqual(entry.scriptsApprovedFor, ['synthetic-plugin@1.0.0']);
  assert.equal(fs.existsSync(s.pluginMarker), true, 'the approved plugin\'s postinstall did not run');
  assert.equal(fs.existsSync(s.depMarker), false, 'an unapproved dependency\'s postinstall ran');
  // The approved identity is rebuilt, in the plugins dir — never a bare `npm rebuild`.
  const rebuild = calls.find((call) => call[0] === 'npm' && call[1] === 'rebuild');
  assert.deepEqual(rebuild, ['npm', 'rebuild', 'synthetic-plugin@1.0.0', '--prefix', s.layout.pluginsDir]);
});

test('approving the dependency too runs both, and only those two', (t) => {
  const s = fixture(t);
  const { deps, calls } = realDeps(s.base);

  const [entry] = engine.addPlugins(deps, {
    layout: s.layout,
    specs: [s.pluginDir],
    allowScripts: ['synthetic-plugin@1.0.0', 'synthetic-dep@1.0.0'],
  });

  assert.equal(entry.status, 'installed', JSON.stringify(entry));
  assert.equal(entry.scriptsApproved, true);
  assert.deepEqual(entry.scriptsApprovedFor, ['synthetic-plugin@1.0.0', 'synthetic-dep@1.0.0']);
  assert.equal(fs.existsSync(s.pluginMarker), true, 'the approved plugin\'s postinstall did not run');
  assert.equal(fs.existsSync(s.depMarker), true, 'the approved dependency\'s postinstall did not run');
  assert.equal(calls.filter((call) => call[0] === 'npm' && call[1] === 'rebuild').length, 2);
});

test('the CLI shows the script text, --yes does not approve it, --allow-scripts does', (t) => {
  const s = fixture(t);
  const { deps } = realDeps(s.base);
  const cli = (args) => {
    const r = run(process.execPath, [CLI, ...args], { cwd: s.base, env: deps.env });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  // `--yes` is the trust acknowledgement only: the plugin is installed, files-only.
  const trusted = cli(['add', s.pluginDir, '--root', s.layout.root, '--yes']);
  assert.equal(trusted.status, 0, trusted.stderr);
  assert.equal(fs.existsSync(s.pluginMarker), false, '--yes approved the install scripts');
  assert.equal(fs.existsSync(s.depMarker), false, '--yes approved a dependency\'s install scripts');
  assert.match(trusted.stderr, /postinstall:/, 'the CLI must show the script text');
  assert.match(trusted.stderr, /--allow-scripts synthetic-plugin@1\.0\.0/, 'and how to approve it');
  assert.match(trusted.stderr, /--yes does NOT approve scripts/);

  // A malformed identity is a usage error (exit 2), never a quiet no-op.
  const malformed = cli(['add', s.pluginDir, '--root', s.layout.root, '--allow-scripts', 'synthetic-plugin']);
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /--allow-scripts needs <name@version>/);

  // The explicit approval runs that identity's scripts.
  s.clearMarkers();
  const approved = cli(['add', s.pluginDir, '--root', s.layout.root, '--yes', '--allow-scripts', 'synthetic-plugin@1.0.0']);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(fs.existsSync(s.pluginMarker), true, 'the approved identity\'s scripts did not run');
  assert.equal(fs.existsSync(s.depMarker), false, 'an unapproved dependency ran');
});

test('a git-spec plugin\'s prepare never runs at pack time (--ignore-scripts is the mechanism)', (t) => {
  const base = tmpDir(t);
  const marker = path.join(base, 'prepare.marker');
  const repo = path.join(base, 'git-plugin');
  writeJson(path.join(repo, 'package.json'), {
    name: 'synthetic-git-plugin',
    version: '1.0.0',
    main: 'index.js',
    memda: { apiVersion: 1 },
    scripts: { prepare: markerCommand(base, marker) },
  });
  fs.writeFileSync(path.join(repo, 'index.js'), 'module.exports = {};\n');
  gitInit(repo);
  fs.mkdirSync(path.join(base, 'raw'), { recursive: true });

  // The npm behaviour this fix is about: `npm pack` of a git spec runs `prepare`. Pinned npm 11.6.2
  // here; if this ever stops being true the flag below is defence in depth, not the mechanism.
  const withoutFlag = run('npm', ['pack', `git+file://${repo}`, '--json', '--pack-destination', path.join(base, 'raw')], {
    cwd: base,
    env: { ...process.env, npm_config_cache: path.join(base, 'raw-cache') },
  });
  assert.equal(withoutFlag.status, 0, withoutFlag.stderr);
  assert.equal(fs.existsSync(marker), true, 'npm pack of a git spec no longer runs `prepare` — re-check this assertion');
  fs.rmSync(marker, { force: true });

  // Through the engine: `inspect()` packs the same git spec with --ignore-scripts, so `prepare` is
  // never run for a preview, and the tarball it produces is the one that gets installed.
  const { deps, calls } = realDeps(base);
  const layout = { root: path.join(base, 'install'), pluginsDir: path.join(base, 'install', 'plugins'), source: path.join(base, 'install', 'source') };
  const info = engine.inspect(deps, { spec: `git+file://${repo}`, cwd: base, layout });
  assert.equal(info.name, 'synthetic-git-plugin');
  assert.equal(fs.existsSync(marker), false, 'prepare ran at pack time');
  const packCall = calls.find((call) => call[0] === 'npm' && call[1] === 'pack');
  assert.ok(packCall && packCall.includes('--ignore-scripts'), `npm pack ran without --ignore-scripts: ${packCall && packCall.join(' ')}`);
  fs.rmSync(path.dirname(info.tarball), { recursive: true, force: true });
});

test('update re-applies an approval for the same identity and not for a bumped version', (t) => {
  const s = fixture(t);
  const { deps, warnLines } = realDeps(s.base);

  const [first] = engine.addPlugins(deps, { layout: s.layout, specs: [s.pluginDir], allowScripts: ['synthetic-plugin@1.0.0'] });
  assert.equal(first.scriptsApproved, true);
  assert.equal(fs.existsSync(s.pluginMarker), true);

  // The content moves but the VERSION does not: the recorded approval is re-applied, with no fresh
  // --allow-scripts for this run.
  s.clearMarkers();
  writeJson(path.join(s.pluginDir, 'package.json'), {
    name: 'synthetic-plugin',
    version: '1.0.0',
    main: 'index.js',
    memda: { apiVersion: 1 },
    scripts: { postinstall: markerCommand(s.base, s.pluginMarker) },
    dependencies: { 'synthetic-dep': `git+file://${s.depRepo}` },
  });
  fs.writeFileSync(path.join(s.pluginDir, 'index.js'), 'module.exports = { moved: true };\n');
  const [sameVersion] = engine.updatePlugins(deps, { layout: s.layout });
  assert.equal(sameVersion.status, 'installed', JSON.stringify(sameVersion));
  assert.equal(sameVersion.scriptsApproved, true, 'an approval for the same identity was not re-applied');
  assert.equal(fs.existsSync(s.pluginMarker), true, 'the re-applied approval did not run the scripts');
  assert.equal(fs.existsSync(s.depMarker), false);

  // A BUMPED version is a different identity: the recorded approval does not carry, and the warning
  // says how to approve the new one.
  s.clearMarkers();
  writeJson(path.join(s.pluginDir, 'package.json'), {
    name: 'synthetic-plugin',
    version: '2.0.0',
    main: 'index.js',
    memda: { apiVersion: 1 },
    scripts: { postinstall: markerCommand(s.base, s.pluginMarker) },
    dependencies: { 'synthetic-dep': `git+file://${s.depRepo}` },
  });
  const [bumped] = engine.updatePlugins(deps, { layout: s.layout });
  assert.equal(bumped.status, 'installed', JSON.stringify(bumped));
  assert.equal(bumped.version, '2.0.0');
  assert.equal(bumped.scriptsApproved, false, 'a version change inherited the old approval');
  assert.equal(fs.existsSync(s.pluginMarker), false, 'a bumped version ran scripts approved for 1.0.0');
  assert.ok(warnLines.some((line) => line.includes('--allow-scripts synthetic-plugin@2.0.0')), JSON.stringify(warnLines));

  // ... and approving the NEW identity with the same verb works.
  const [reapproved] = engine.updatePlugins(deps, { layout: s.layout, allowScripts: ['synthetic-plugin@2.0.0'] });
  assert.equal(reapproved.scriptsApproved, true, 'approving the new identity did not run its scripts');
  assert.equal(fs.existsSync(s.pluginMarker), true);
});

test('a binding.gyp is install-script code too, and is never run without approval', (t) => {
  const s = fixture(t);
  // No declared scripts at all: npm would still run `node-gyp rebuild` for a package that ships a
  // binding.gyp, so the entry records it and stays unapproved.
  writeJson(path.join(s.pluginDir, 'package.json'), {
    name: 'synthetic-plugin',
    version: '1.0.0',
    main: 'index.js',
    memda: { apiVersion: 1 },
    dependencies: { 'synthetic-dep': `git+file://${s.depRepo}` },
  });
  fs.writeFileSync(path.join(s.pluginDir, 'binding.gyp'), '{"targets": [{"target_name": "nothing"}]}\n');
  const { deps, calls, warnLines } = realDeps(s.base);

  const [entry] = engine.addPlugins(deps, { layout: s.layout, specs: [s.pluginDir] });

  assert.equal(entry.status, 'installed', JSON.stringify(entry));
  assert.equal(entry.bindingGyp, true);
  assert.deepEqual(entry.scripts, {});
  assert.equal(entry.scriptsApproved, false);
  assert.equal(hasCall(calls, 'npm', 'rebuild'), false, 'npm rebuild ran without an approval');
  assert.equal(fs.existsSync(s.depMarker), false);
  assert.ok(warnLines.some((line) => line.includes('node-gyp rebuild')), JSON.stringify(warnLines));
});

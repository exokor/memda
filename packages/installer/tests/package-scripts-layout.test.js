'use strict';

// The installer's npm scripts must reach the repo's tool scripts in BOTH layouts it ships in:
//
//   * the tools checkout — the installer is `<repo>/installer/`, the tool scripts are `<repo>/bin/`;
//   * the OSS export     — the installer is `<repo>/packages/installer/`, the tool scripts are
//                          `<repo>/tools/` (routing.json pathMap `bin/` -> `tools/`).
//
// The old scripts said `node ../../tools/lint-parallel.js …`: correct only in the export, where
// `../../tools` is the repo's own tools dir — in the tools checkout it names `<repo-parent>/tools`,
// which exists in neither layout, so `cd installer && npm run lint` / `npm test` died with
// `Cannot find module …/tools/lint-parallel.js` everywhere.
//
// `packages/installer/bin/run-tools.js` resolves the repo root by MARKER (packages/shared/repo-root.js when it is
// reachable, else an inline walk), probes `<root>/bin/bounded.js` then `<root>/tools/bounded.js`,
// and spawns the named tool with the installer directory as cwd. This file pins that contract in a
// simulated layout of each shape, plus the repo's own script lines.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { tmpDir } = require('./helpers');

const INSTALLER_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(INSTALLER_DIR, '../..');
const RUNNER_SOURCE = path.join(INSTALLER_DIR, 'bin', 'run-tools.js');
const PACKAGE_JSON = path.join(INSTALLER_DIR, 'package.json');
const LINT_CHAIN = path.join(INSTALLER_DIR, 'lint', 'lint-chain.json');
// The installer package's own repo-relative directory (`installer` here, `packages/installer` in the
// OSS export), so the test NAMES below spell this layout's directory in neither tree.
const INSTALLER_REL = path.relative(REPO_ROOT, INSTALLER_DIR).split(path.sep).join('/');

// Stand-in for the real tool scripts: prints exactly what it was handed, then exits with
// STUB_EXIT (default 0) so the runner's exit-code forwarding is observable.
const STUB = `'use strict';
process.stdout.write('stub argv ' + JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('stub cwd ' + process.cwd() + '\\n');
process.exit(Number(process.env.STUB_EXIT || 0));
`;

// The two shipped shapes. `markerKey` is the root manifest's runtime-marker property: this tree's
// own key, and the key the export's text rename produces (tests/repo-root.test.js pins the rename).
const LAYOUTS = [
  { name: 'tools', installerRel: 'installer', toolsRel: 'bin', markerKey: 'memdaRuntime' },
  { name: 'oss export', installerRel: path.join('packages', 'installer'), toolsRel: 'tools', markerKey: 'memdaRuntime' },
];

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// One simulated layout: the root manifest carries the runtime marker, the tools dir holds the probe
// script (`bounded.js`) plus the tool stubs, and the runner under test is copied to
// `<installer>/bin/run-tools.js` — the same bytes in both shapes, which is the point.
function makeLayout(t, layout, { withSharedResolver = false, toolsRel = null } = {}) {
  const root = tmpDir(t, `cw-scripts-${layout.name.replace(/\W+/g, '-')}-`);
  const installerDir = path.join(root, layout.installerRel);
  const toolsDir = path.join(root, toolsRel || layout.toolsRel);
  write(path.join(root, 'package.json'), `${JSON.stringify({
    name: 'cw-fake-root',
    version: '0.0.0',
    [layout.markerKey]: { schemaVersion: 1, role: 'source' },
  }, null, 2)}\n`);
  write(path.join(toolsDir, 'bounded.js'), '// the tools-dir probe script\n');
  write(path.join(toolsDir, 'lint-parallel.js'), STUB);
  write(path.join(toolsDir, 'with-test-slots.js'), STUB);
  const runner = path.join(installerDir, 'bin', 'run-tools.js');
  write(runner, fs.readFileSync(RUNNER_SOURCE));
  // Proof that the runner loaded the shared copy instead of its own inline marker walk (both resolve
  // the same root, so the exit status cannot tell them apart on its own).
  const sentinel = path.join(root, 'shared-repo-root-was-required');
  if (withSharedResolver) {
    // packages/shared/repo-root.js ships one level above the installer in both layouts, which is exactly where
    // the runner's own `require('@memda/shared/repo-root.js')` looks for it (`<installer>/bin` ->
    // `<dirname(installerRel)>/shared`): `<root>/shared` in the tools row, `<root>/packages/shared` in
    // the export row. Derived from the row, never hard-coded to one of them.
    write(path.join(root, path.dirname(layout.installerRel), 'shared', 'repo-root.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, '');\n`
        + fs.readFileSync(path.join(REPO_ROOT, 'packages', 'shared', 'repo-root.js'), 'utf8'));
  }
  return { root, installerDir, toolsDir, runner, sentinel };
}

function runRunner(layout, args, env = {}) {
  return spawnSync(process.execPath, [layout.runner, ...args], {
    cwd: layout.installerDir,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

// ── the runner in each shipped layout ────────────────────────────────────────

for (const layout of LAYOUTS) {
  test(`run-tools: spawns the tool script with the forwarded args (${layout.name} layout)`, (t) => {
    const built = makeLayout(t, layout);
    const toolArgs = ['--config', 'lint/lint-chain.json', '--phase', 'create-memda-unit'];
    const result = runRunner(built, ['lint-parallel.js', ...toolArgs]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(result.stdout.includes(`stub argv ${JSON.stringify(toolArgs)}`), result.stdout);
    assert.match(result.stdout, new RegExp(`stub cwd ${escapeRe(built.installerDir)}\\b`), result.stdout);
  });

  test(`run-tools: forwards the -- passthrough verbatim (${layout.name} layout)`, (t) => {
    const built = makeLayout(t, layout);
    const toolArgs = ['--phase', 'create-memda-unit', '--', 'node', '--test', 'tests/cli.test.js'];
    const result = runRunner(built, ['with-test-slots.js', ...toolArgs]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(result.stdout.includes(`stub argv ${JSON.stringify(toolArgs)}`), result.stdout);
  });

  test(`run-tools: exits with the tool's own status (${layout.name} layout)`, (t) => {
    const built = makeLayout(t, layout);
    const result = runRunner(built, ['lint-parallel.js'], { STUB_EXIT: '7' });
    assert.equal(result.status, 7, `${result.stdout}\n${result.stderr}`);
  });
}

for (const layout of LAYOUTS) {
  test(`run-tools: the shared repo-root resolver is used when it is reachable (${layout.name} layout)`, (t) => {
    const built = makeLayout(t, layout, { withSharedResolver: true });
    const result = runRunner(built, ['lint-parallel.js', '--config', 'lint/lint-chain.json']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /stub argv \["--config","lint\/lint-chain\.json"\]/, result.stdout);
    // ...and it is the SHARED copy that resolved the root: the sentinel the copy writes on load is
    // the only signal that distinguishes it from the runner's own inline marker walk.
    assert.equal(fs.existsSync(built.sentinel), true, `the shared resolver at ${path.join(built.root, path.dirname(layout.installerRel), 'shared')} was not required`);
  });
}

// ── fail closed ──────────────────────────────────────────────────────────────

test('run-tools: names both tools-dir candidates when neither layout is present', (t) => {
  const built = makeLayout(t, LAYOUTS[0], { toolsRel: path.join('no-such-tools-dir') });
  const result = runRunner(built, ['lint-parallel.js']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bounded\.js/, result.stderr);
  assert.ok(result.stderr.includes(path.join(built.root, 'bin')), result.stderr);
  assert.ok(result.stderr.includes(path.join(built.root, 'tools')), result.stderr);
});

test('run-tools: names the missing tool script and the resolved tools dir', (t) => {
  const built = makeLayout(t, LAYOUTS[0]);
  const result = runRunner(built, ['no-such-tool.js']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no-such-tool\.js/, result.stderr);
  assert.ok(result.stderr.includes(built.toolsDir), result.stderr);
});

test('run-tools: no arguments prints usage and fails', (t) => {
  const built = makeLayout(t, LAYOUTS[0]);
  const result = runRunner(built, []);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /usage/i, result.stderr);
});

// ── the repo's own script lines ──────────────────────────────────────────────

test(`${INSTALLER_REL}/package.json scripts reach the tools through the runner, never ../../tools`, () => {
  const manifest = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  const scripts = manifest.scripts || {};
  for (const [name, line] of Object.entries(scripts)) {
    assert.doesNotMatch(line, /\.\.\/\.\.\/tools\//, `script ${name} still reaches outside the repo: ${line}`);
    assert.doesNotMatch(line, /(^|\s)\.\.\//, `script ${name} climbs out of the installer dir: ${line}`);
  }
  for (const name of ['lint', 'test']) {
    assert.match(scripts[name] || '', /^node bin\/run-tools\.js \S+/, `script ${name} must go through bin/run-tools.js`);
  }
});

test(`${INSTALLER_REL}/lint/lint-chain.json entries name tool scripts that exist in this layout`, () => {
  const chain = JSON.parse(fs.readFileSync(LINT_CHAIN, 'utf8'));
  assert.ok(Array.isArray(chain.scripts) && chain.scripts.length > 0, 'the chain must keep at least one entry');
  // This file also runs inside the exported tree, so "this layout" is probed the same way the runner
  // probes it — `<repo>/bin` in the tools checkout, `<repo>/tools` in the export.
  const toolsDir = ['bin', 'tools']
    .map((candidate) => path.join(REPO_ROOT, candidate))
    .find((dir) => fs.existsSync(path.join(dir, 'bounded.js')));
  assert.ok(toolsDir, `no tools dir under ${REPO_ROOT}: neither bin/ nor tools/ carries bounded.js`);
  for (const entry of chain.scripts) {
    assert.ok(Array.isArray(entry) && entry.length >= 2, `malformed entry: ${JSON.stringify(entry)}`);
    // Each entry runs the installer's own runner (present in both layouts) with the tool script as
    // its first argument; that script must exist in the resolved tools dir.
    assert.deepEqual(entry.slice(0, 2), ['node', 'bin/run-tools.js'], `entry must go through the runner: ${JSON.stringify(entry)}`);
    const script = entry[2];
    assert.equal(path.isAbsolute(script), false, `the entry must name a tool script, not an absolute path: ${script}`);
    assert.doesNotMatch(script, /(^|[/\\])\.\.([/\\]|$)/, `the entry must stay inside the tools dir: ${script}`);
    assert.equal(fs.existsSync(path.join(toolsDir, script)), true, `no such tool script: ${path.relative(REPO_ROOT, toolsDir)}/${script}`);
  }
});

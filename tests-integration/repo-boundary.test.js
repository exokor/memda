'use strict';

// @test-inputs: ../tools/pre-commit-hook.sh ../tools/commit-msg-hook.sh ../tools/test-gate.sh ../tools/repo-boundary-check.js ../tools/privacy/cli.js

// Integration tier for the mix-up guards and the installed policy.
//
// Two fixture git repositories (`core`, `plug`) live under one scratch root, and a scratch data dir
// holds the workspace manifest (fleet-sync.json) that names both. Every test drives the REAL tools
// (tools/repo-boundary-check.js, tools/privacy/cli.js) through node, with a scratch HOME /
// XDG_CONFIG_HOME / XDG_CACHE_HOME so nothing here reads the owner's real ~/.memda, ~/.config or
// ~/.codex. The gitleaks-dependent cases skip loudly when the pinned binary is absent,
// the same contract the other pinned-gitleaks tests use.
//
// Driving the REAL tools/pre-commit-hook.sh is NOT done here: the hook runs the repository's whole
// pre-commit chain (the lint broker, split-file verification, the node-PATH guard) against $ROOT, so
// it cannot run inside a throwaway fixture. The last test instead pins the exact invocation lines the
// hooks and the gate run, so a later edit that drops or weakens them goes red.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binScript } = require('../packages/shared/repo-root');
const { resolveGitleaks, GITLEAKS_VERSION } = require('../tools/privacy/scan');

const CHECK = binScript('repo-boundary-check.js', __dirname);
const PRIVACY_CLI = binScript('privacy/cli.js', __dirname);
const FOO = ['packages', 'shared', 'foo.js'].join('/');
const PLUGIN_INDEX = ['plugins', 'x', 'index.js'].join('/');
const STAGED_PLUGIN_MANIFEST = ['plugins', 'x', 'package.json'].join('/');

const PRIVACY_PARTS = ['ctm-memda', 'privacy'];
// A distinctive term value that must never appear in any test output.
const TERM = 'ZebraWidgetCanary';
const PINNED_GITLEAKS_CACHE = process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim() !== ''
  ? process.env.XDG_CACHE_HOME
  : path.join(os.homedir(), '.cache');

function writeFile(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Byte-identical copy into `<root>/<rel>`, creating the directory it lands in. */
function copyInto(root, rel, source) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(source, file);
  return file;
}

/** The scratch machine: a root with core/, plug/, home/ and data/, all under one temp dir. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const config = path.join(home, '.config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  const core = path.join(root, 'core');
  const plug = path.join(root, 'plug');
  const env = {
    ...sanitizedGitEnv(),
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: PINNED_GITLEAKS_CACHE,
    // The workspace manifest lives here, so the tools (which read CTM_DATA_DIR first) find the
    // fixture workspace and never the real ~/.memda.
    CTM_DATA_DIR: dataDir,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  return { root, home, dataDir, config, core, plug, env };
}

function git(cwd, args, env) {
  return cp.execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

function makeRepo(dir, files, env) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main'], env);
  for (const [rel, content] of Object.entries(files)) writeFile(dir, rel, content);
  git(dir, ['add', '-A'], env);
  git(dir, ['commit', '--no-verify', '-m', 'init'], env);
  return git(dir, ['rev-parse', 'HEAD'], env).trim();
}

/** The two fixture repos, with content long enough (>= 64 bytes) to be real copy evidence. */
function repos(fx) {
  const coreBase = makeRepo(fx.core, {
    'README.md': 'core readme, unique to core\n',
    [FOO]: `// core shared helper\n${'export const shared = 1;\n'.repeat(12)}`,
    'src/app.js': `console.log('core app');\n${'// core only\n'.repeat(12)}`,
  }, fx.env);
  const plugBase = makeRepo(fx.plug, {
    'package.json': `${JSON.stringify({ name: 'acme-plugin', version: '1.0.0', memda: { id: 'x' } }, null, 2)}\n`,
    [PLUGIN_INDEX]: `// acme plugin entry\nexport function run() {\n${'  return 42;\n'.repeat(8)}}\n`,
    'lib/other.js': `export const other = ${'1 + '.repeat(10)}0;\n`,
  }, fx.env);
  return { coreBase, plugBase };
}

function workspace(fx, repos_ = [{ path: fx.core, role: 'core', id: 'core' }, { path: fx.plug, role: 'plugins', id: 'plug' }]) {
  fs.writeFileSync(path.join(fx.dataDir, 'fleet-sync.json'), JSON.stringify({ repos: repos_ }));
}

function runTool(fx, args) {
  return cp.spawnSync(process.execPath, [CHECK, ...args], { env: fx.env, encoding: 'utf8' });
}

function runScan(fx, extra) {
  return cp.spawnSync(process.execPath, [PRIVACY_CLI, 'scan', ...extra], { env: fx.env, encoding: 'utf8' });
}

function pinnedBinary(t) {
  const resolved = resolveGitleaks();
  if (resolved.version !== GITLEAKS_VERSION) {
    t.skip(`the user-level cache has no gitleaks ${GITLEAKS_VERSION}: ${resolved.reason}`);
    return false;
  }
  return true;
}

test('a staged copy of another repo\'s file is refused and names the source', (t) => {
  const fx = scratch(t);
  repos(fx);
  workspace(fx);
  copyInto(fx.core, PLUGIN_INDEX, path.join(fx.plug, PLUGIN_INDEX));
  git(fx.core, ['add', '-A'], fx.env);
  const r = runTool(fx, ['--staged', '--repo', fx.core]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, new RegExp(`${PLUGIN_INDEX}: blob tracked in plug at ${PLUGIN_INDEX}`));
});

test('a core file edited from the plugin checkout is refused under --repo <plug>', (t) => {
  const fx = scratch(t);
  repos(fx);
  workspace(fx);
  copyInto(fx.plug, 'lib/foo.js', path.join(fx.core, FOO));
  git(fx.plug, ['add', '-A'], fx.env);
  const r = runTool(fx, ['--staged', '--repo', fx.plug]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, new RegExp(`lib/foo\\.js: blob tracked in core at ${FOO.replace(/\./g, '\\.')}`));
});

test('a staged package.json re-declaring another repo\'s plugin id is refused', (t) => {
  const fx = scratch(t);
  repos(fx);
  workspace(fx);
  writeFile(fx.core, STAGED_PLUGIN_MANIFEST,
    `${JSON.stringify({ name: 'acme-plugin-fork', version: '0.0.1', memda: { id: 'x' } }, null, 2)}\n`);
  git(fx.core, ['add', '-A'], fx.env);
  const r = runTool(fx, ['--staged', '--repo', fx.core]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /foreign plugin id x owned by plug/);
});

test('a --no-verify mix-up commit is still caught by --range <base>..HEAD', (t) => {
  const fx = scratch(t);
  const { coreBase } = repos(fx);
  workspace(fx);
  copyInto(fx.core, PLUGIN_INDEX, path.join(fx.plug, PLUGIN_INDEX));
  git(fx.core, ['add', '-A'], fx.env);
  git(fx.core, ['commit', '--no-verify', '-m', 'mix-up'], fx.env);
  const r = runTool(fx, ['--range', `${coreBase}..HEAD`, '--repo', fx.core]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, new RegExp(`${PLUGIN_INDEX}: blob tracked in plug at ${PLUGIN_INDEX}`));
});

test('control: a legitimate commit in each repo passes, and no manifest is no other repo', (t) => {
  const fx = scratch(t);
  repos(fx);
  workspace(fx);
  writeFile(fx.core, 'src/legit.js', `export const legit = ${'7 + '.repeat(10)}0;\n`);
  git(fx.core, ['add', '-A'], fx.env);
  const coreRun = runTool(fx, ['--staged', '--repo', fx.core]);
  assert.equal(coreRun.status, 0, `${coreRun.stdout}${coreRun.stderr}`);

  writeFile(fx.plug, 'lib/legit.js', `export const legit = ${'9 + '.repeat(10)}0;\n`);
  git(fx.plug, ['add', '-A'], fx.env);
  const plugRun = runTool(fx, ['--staged', '--repo', fx.plug]);
  assert.equal(plugRun.status, 0, `${plugRun.stdout}${plugRun.stderr}`);

  // No manifest at all: today's behaviour, exit 0 with the note.
  fs.rmSync(path.join(fx.dataDir, 'fleet-sync.json'));
  const none = runTool(fx, ['--staged', '--repo', fx.core]);
  assert.equal(none.status, 0);
  assert.match(none.stdout, /no other workspace repo/);
});

test('unmeasured: a listed repo that is not a git repository refuses with exit 2', (t) => {
  const fx = scratch(t);
  repos(fx);
  const notGit = path.join(fx.root, 'not-a-repo');
  fs.mkdirSync(notGit, { recursive: true });
  workspace(fx, [
    { path: fx.core, role: 'core', id: 'core' },
    { path: fx.plug, role: 'plugins', id: 'plug' },
    { path: notGit, role: 'plugins', id: 'broken' },
  ]);
  const r = runTool(fx, ['--staged', '--repo', fx.core]);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /unmeasured/);
  assert.match(r.stderr, /broken/);
});

test('a staged line carrying an installed policy term is refused, and the value is never printed', (t) => {
  if (!pinnedBinary(t)) return;
  const fx = scratch(t);
  repos(fx);
  workspace(fx, [{ path: fx.core, role: 'core', policy: 'acme-check' }]);
  fs.mkdirSync(path.join(fx.config, ...PRIVACY_PARTS), { recursive: true });
  fs.writeFileSync(path.join(fx.config, ...PRIVACY_PARTS, 'acme-policy.json'), JSON.stringify({
    schema: 1, source: 'core', terms: [{ id: 't1', literal: TERM }],
  }));
  writeFile(fx.core, 'src/carrier.js', `export const note = '${TERM}';\n`);
  git(fx.core, ['add', '-A'], fx.env);
  const r = runScan(fx, ['--staged', '--repo', fx.core, '--source', 'dest', '--dest', 'oss',
    '--generic-only', '--toolsRoot', fx.core, '--homeDir', fx.home, '--data-dir', fx.dataDir,
    '--checks', 'names,terms,pii,secrets,binaries,gitleaks']);
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.ok(!r.stdout.includes(TERM), 'the term value is never printed');
  assert.ok(!r.stderr.includes(TERM), 'the term value is never printed (stderr)');
  assert.match(r.stdout, /term:installed:acme-policy\.json#t1/);
});

test('a workspace that declares a policy with nothing installed is refused as unmeasured (exit 2)', (t) => {
  if (!pinnedBinary(t)) return;
  const fx = scratch(t);
  repos(fx);
  workspace(fx, [{ path: fx.core, role: 'core', policy: 'acme-check' }]);
  writeFile(fx.core, 'src/carrier.js', `export const note = '${TERM}';\n`);
  git(fx.core, ['add', '-A'], fx.env);
  const r = runScan(fx, ['--staged', '--repo', fx.core, '--source', 'dest', '--dest', 'oss',
    '--generic-only', '--toolsRoot', fx.core, '--homeDir', fx.home, '--data-dir', fx.dataDir,
    '--checks', 'names,terms,pii,secrets,binaries,gitleaks']);
  assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
  assert.ok(!r.stdout.includes(TERM) && !r.stderr.includes(TERM), 'the term value is never printed');
});

test('structural: every commit path and the gate invoke the repo-boundary check', () => {
  const preCommit = fs.readFileSync(binScript('pre-commit-hook.sh', __dirname), 'utf8');
  assert.match(preCommit, /tools\/repo-boundary-check\.js/);
  assert.match(preCommit, /"\$REPO_BOUNDARY_CHECK" --staged --repo "\$ROOT"/);

  const commitMsg = fs.readFileSync(binScript('commit-msg-hook.sh', __dirname), 'utf8');
  assert.match(commitMsg, /"\$ROOT\/tools\/repo-boundary-check\.js" --staged --repo "\$ROOT"/);

  const gate = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
  assert.match(gate, /tools\/repo-boundary-check\.js' --range '\$REPO_BOUNDARY_RANGE\.\.HEAD' --repo '\$ROOT'/);
});

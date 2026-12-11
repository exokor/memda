'use strict';

/**
 * tools/session-prefix-lint.js — a session id's brand prefix is decided in ONE place.
 *
 * Fixtures are throwaway git repos under os.tmpdir(): the lint reads `git ls-files` from `--root`,
 * so a real (index-backed) tree is the only honest input.
 *
 * The test must pass in tools AND in the oss export, where the lint's own literals and this file's
 * are renamed together. It therefore never spells a brand: the prefix comes from the module
 * (`SESSION_ID_PREFIX`), the scanned roots are spelled WITH their trailing slash (the form the
 * export's path map rewrites), and the assertions match on basenames.
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');

// Every layout name comes from the tree's own resolvers (tools/lib-repo-layout.js, packages/shared/repo-root.js),
// never a literal: a test that spells 'bin'/'packages/ctm' fails layout-literal-lint, and the
// export spells them differently (tools/ -> tools/, packages/ctm/ -> packages/ctm/).
const { binScript } = require('../packages/shared/repo-root');
const { projectDirs, REPO_ROOT } = require('../tools/lib-repo-layout');

const LINT = binScript('session-prefix-lint.js', __dirname, { root: REPO_ROOT });
const DIRS = projectDirs(REPO_ROOT);
// Fixtures live under the CTM and shared roots only: this lint is project-agnostic, and naming a
// second project directory here would need its literal (which is exactly what this lint forbids in a
// test). Both roots come from the tree's resolvers, so they move with the layout.
const CTM = DIRS.ctm; // tools checkout / export: from the layout table
const SHARED = path.dirname(path.relative(REPO_ROOT, require.resolve('../packages/shared/session-id.js'))).split(path.sep).join('/');
const P = require('../packages/shared/session-id.js').SESSION_ID_PREFIX; // this build's own prefix
// The one file the lint exempts as the prefix's owner, derived from its real location this layout.
const OWNER_REL = path.relative(REPO_ROOT, require.resolve('../packages/shared/session-id.js')).split(path.sep).join('/');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function makeRepo(t, files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-prefix-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'fixture']);
  return root;
}

function runLint(root) {
  const res = spawnSync(process.execPath, [LINT, '--root', root], { encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

test('a hard-coded session-prefix construction fails, naming path:line', (t) => {
  const root = makeRepo(t, {
    [path.join(CTM, 'lib', 'x.js')]: 'const id = `' + P + '${ctmSessionId}`;\n',
  });
  const res = runLint(root);
  assert.equal(res.status, 1, `expected exit 1, got ${res.status}\n${res.stdout}${res.stderr}`);
  assert.match(res.stderr, /x\.js:1/);
});

test('startsWith/slice/LIKE/(?:…) forms are all caught', (t) => {
  const root = makeRepo(t, {
    [path.join(CTM, 'a.js')]: `if (id.startsWith('${P}')) bare = id.slice('${P}'.length);\n`,
    [path.join(CTM, 'b.js')]: `const q = "SELECT id FROM t WHERE id LIKE '${P}%'";\n`,
    [path.join(SHARED, 'c.js')]: `const re = /^(?:${P})?(?:waiting|reconcile):(.*)$/;\n`,
  });
  const res = runLint(root);
  assert.equal(res.status, 1, `expected exit 1, got ${res.status}\n${res.stdout}${res.stderr}`);
  assert.match(res.stderr, /a\.js:1/);
  assert.match(res.stderr, /b\.js:1/);
  assert.match(res.stderr, /c\.js:1/);
});

test('the prefix OWNER file and test files are not scanned', (t) => {
  const root = makeRepo(t, {
    [OWNER_REL]: `const SESSION_ID_PREFIX = '${P}';\nconst x = \`${P}\${id}\`;\n`,
    [path.join(CTM, 'tests', 'fixture.test.js')]: 'const id = `' + P + '${ctmSessionId}`;\n',
  });
  const res = runLint(root);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\n${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /\[session-prefix-lint\] ok \(/);
});

test('an allow-listed NON-session-id site (WS channel) passes', (t) => {
  const root = makeRepo(t, {
    [path.join(CTM, 'lib', 'ws-send-admission.js')]: `if (c === 'bulk' || channel.startsWith('${P}')) return 'bulk';\n`,
  });
  const res = runLint(root);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\n${res.stdout}${res.stderr}`);
});

test('an untracked new file is scanned (pre-add run is honest)', (t) => {
  const root = makeRepo(t, { 'ok.js': 'module.exports = 1;\n' });
  const dir = path.join(root, CTM);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'new.js'), 'const id = `' + P + '${x}`;\n');
  const res = runLint(root);
  assert.equal(res.status, 1, `expected exit 1, got ${res.status}\n${res.stdout}${res.stderr}`);
  assert.match(res.stderr, /new\.js:1/);
});

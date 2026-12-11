'use strict';

/**
 * tools/kv-key-literal-lint.js — every brand-spelled brain kv KEY literal is accounted for
 * (a position-0 token the migrator's kv-key rule rewrites, or a reasoned suffix family).
 *
 * The lint requires the brand table + migrator maps from THIS repo (`../packages/installer...`), so a
 * fixture tree only needs the .js files it scans; the `--root` tree is a throwaway git repo.
 *
 * Brand spellings in the fixtures come from the brand table, so this test passes in tools AND in
 * the oss export (where the code's own literal is renamed but the table's LEGACY spelling is kept).
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const brand = require('../packages/installer/lib/brand.js');

// Layout names from the tree's resolvers, never literals (layout-literal-lint; the export renames
// both the bin dir and the project dirs).
const { binScript } = require('../packages/shared/repo-root');
const { projectDirs, REPO_ROOT } = require('../tools/lib-repo-layout');

const LINT = binScript('kv-key-literal-lint.js', __dirname, { root: REPO_ROOT });
const DIRS = projectDirs(REPO_ROOT);
// Fixtures live under the CTM root only (see the sibling lint test: a second project directory name
// would be the literal this repo's layout-literal-lint forbids in a test).
const CTM = DIRS.ctm; // tools checkout / export: from the layout table
// The bare brand token (`memda`), from the table, never spelt here.
const TOKEN = brand.LEGACY.spellings.filter((s) => /^[a-z]+$/.test(s))[0];

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function makeRepo(t, files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kv-key-')));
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

test('a position-0 brand key the migrator rewrites passes', (t) => {
  const root = makeRepo(t, {
    [path.join(CTM, 'agent.js')]: `brain.setKv('${TOKEN}_provider', value);\nconst x = brain.getKv('${TOKEN}_session_head:' + sid);\n`,
  });
  const res = runLint(root);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\n${res.stdout}${res.stderr}`);
});

test('an allow-listed suffix family (session id after the colon) passes', (t) => {
  const root = makeRepo(t, {
    [path.join(CTM, 'coding', 'snapshot-service.js')]: "const BOUNDARY_KV_PREFIX = 'coding:boundaries:';\n",
    [path.join(CTM, 'coding', 'session-plan.js')]: "const KEY_PREFIX = 'coding_session_plan:';\n",
  });
  const res = runLint(root);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\n${res.stdout}${res.stderr}`);
});

test('a brand-spelled key literal in NEITHER class fails with path:line', (t) => {
  const root = makeRepo(t, {
    [path.join(CTM, 'bad.js')]: `brain.getKv('my_${TOKEN}_setting');\n`,
  });
  const res = runLint(root);
  assert.equal(res.status, 1, `expected exit 1, got ${res.status}\n${res.stdout}${res.stderr}`);
  assert.match(res.stderr, /bad\.js:1/);
});

test('a non-kv brand literal (a path, a model name) is not a kv key and passes', (t) => {
  const root = makeRepo(t, {
    [path.join(CTM, 'lib', 'rotating-cpu-profiler.js')]: `const PROFILE_PREFIX = '${TOKEN}cpu-v1-';\n`,
    [path.join(CTM, 'http', 'github-api.js')]: `const P = '/api/${TOKEN}/github';\n`,
  });
  const res = runLint(root);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\n${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /\[kv-key-literal-lint\] ok \(/);
});

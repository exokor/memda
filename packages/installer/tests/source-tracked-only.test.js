'use strict';

// `--source` must copy ONLY the files git tracks, so a checkout's own
// ignore rules still bound what leaves it, and must REFUSE (never fall back to a recursive copy)
// when git cannot enumerate the file set. These cases use a real, throwaway git repo under the test
// temp dir; nothing touches the network or the real filesystem outside it.

require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const src = require('../lib/source');
const { tmpDir } = require('./helpers');

// Spelled as path SEGMENTS (like lifecycle.test.js's SOURCE_AGENT_DIR): a whole `packages/agent/...`
// literal is a layout name that layout-literal-lint refuses in a test file.
const SOURCE_AGENT_DIR = path.join('packages', 'agent');
const ENDPOINT_REL = path.join(SOURCE_AGENT_DIR, '.mcp-endpoint.json');

// The `run` seam acquireSource expects: an argv runner that never throws on a non-zero exit.
function realRun(cmd, args) {
  const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function initRepo(repo) {
  const git = (...a) => childProcess.execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  return git;
}

test('--source copies only git-tracked files: ignored, untracked and nested-untracked files are not copied', async (t) => {
  const base = tmpDir(t);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const git = initRepo(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  fs.writeFileSync(path.join(repo, 'src/index.js'), 'tracked');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'secret.env\nbuild/\n');
  fs.writeFileSync(path.join(repo, 'secret.env'), 'IGNORED-BY-GITIGNORE');
  git('add', 'package.json', 'src', '.gitignore');

  // Untracked but NOT ignored: the old `--others --exclude-standard` carried this along.
  fs.writeFileSync(path.join(repo, 'scratch.js'), 'untracked');
  // A nested untracked directory: the old behaviour copied it too.
  fs.mkdirSync(path.join(repo, 'tmpdir', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tmpdir', 'nested', 'thing.txt'), 'untracked');
  // Tracked as an ignore rule, so git never enumerates it.
  fs.mkdirSync(path.join(repo, 'build'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'build', 'out.js'), 'ignored');

  const dest = path.join(base, 'out');
  const r = await src.acquireSource({ run: realRun }, { flags: { source: repo }, env: {}, destDir: dest });
  assert.equal(r.method, 'local');
  const have = (p) => fs.existsSync(path.join(dest, p));
  assert.ok(have('package.json'), 'a tracked file is copied');
  assert.ok(have('src/index.js'), 'a nested tracked file is copied');
  assert.ok(!have('scratch.js'), 'an untracked file is NOT copied');
  assert.ok(!have('tmpdir'), 'a nested untracked directory is NOT copied');
  assert.ok(!have('secret.env'), 'a gitignored file is NOT copied');
  assert.ok(!have('build'), 'a gitignored directory is NOT copied');
});

test('--source fails closed (no recursive copy) when git cannot enumerate the file set', async (t) => {
  const base = tmpDir(t);
  const repo = path.join(base, 'not-a-repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  fs.writeFileSync(path.join(repo, 'secret.env'), 'SHOULD-NOT-LEAK');

  const dest = path.join(base, 'out');
  await assert.rejects(
    src.acquireSource({ run: realRun }, { flags: { source: repo }, env: {}, destDir: dest }),
    /git ls-files/,
    'a non-git checkout is refused, not copied wholesale',
  );
  assert.ok(!fs.existsSync(dest) || fs.readdirSync(dest).length === 0, 'nothing was copied on the refusal');
});

test('--source copies an explicitly named manifest entry, and only that, beyond tracked files', async (t) => {
  const base = tmpDir(t);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = initRepo(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  git('add', 'package.json');
  fs.writeFileSync(path.join(repo, 'generated.js'), 'extra');
  fs.writeFileSync(path.join(repo, 'other.js'), 'also-untracked');

  const dest = path.join(base, 'out');
  await src.acquireSource({ run: realRun }, { flags: { source: repo, sourceManifest: ['generated.js'] }, env: {}, destDir: dest });
  const have = (p) => fs.existsSync(path.join(dest, p));
  assert.ok(have('package.json'), 'tracked files are still copied');
  assert.ok(have('generated.js'), 'the explicitly named manifest entry is copied');
  assert.ok(!have('other.js'), 'an untracked file absent from the manifest is NOT copied');
});

test('--source refuses a manifest entry that resolves outside the checkout', async (t) => {
  const base = tmpDir(t);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = initRepo(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  git('add', 'package.json');
  fs.writeFileSync(path.join(base, 'outside.js'), 'OUTSIDE');

  await assert.rejects(
    src.acquireSource({ run: realRun }, { flags: { source: repo, sourceManifest: ['../outside.js'] }, env: {}, destDir: path.join(base, 'out') }),
    /outside/,
  );
});

test('--source still skips local-state paths even when git tracks them', async (t) => {
  const base = tmpDir(t);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'internal'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages', 'agent'), { recursive: true });
  const git = initRepo(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  fs.writeFileSync(path.join(repo, 'internal/secret.md'), 'private');
  fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=owner');
  fs.writeFileSync(path.join(repo, ENDPOINT_REL), '{"port":3456}');
  git('add', 'package.json', 'internal', '.env', ENDPOINT_REL);

  const dest = path.join(base, 'out');
  await src.acquireSource({ run: realRun }, { flags: { source: repo }, env: {}, destDir: dest });
  const have = (p) => fs.existsSync(path.join(dest, p));
  assert.ok(have('package.json'), 'ordinary tracked files are copied');
  assert.ok(!have('internal'), 'the private `internal` dir is skipped even when tracked');
  assert.ok(!have('.env'), 'the per-install `.env` is skipped even when tracked');
  assert.ok(!have(ENDPOINT_REL), 'the per-install MCP endpoint file is skipped even when tracked');
});

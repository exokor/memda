'use strict';
// @test-inputs: ../bin/container-entry.js ../../shared/ ../../../lint/cross-package-requires.allow.json

// container-entry.js BUILD mode (`--install-dependencies`) runs in a Docker layer that holds only the
// guard, the runtime policy and the manifests: `npm ci` has NOT run yet, so there are no
// node_modules/@memda workspace links. The entry therefore has to import from a bare payload root and
// resolve its shared owners against THAT root (never an enclosing tree). This test builds such a root
// (root package.json + packages/shared + the entry, no node_modules anywhere) under os.tmpdir() and
// imports the entry in a child process, then checks that every loaded module file lives inside the
// bare root. A `require('@memda/shared/...')` in the entry fails here with MODULE_NOT_FOUND (or, when
// an ancestor of the temp dir happens to hold @memda links, with a module loaded from outside the root).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveAgentDir } = require('@memda/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const AGENT_DIR = resolveAgentDir(__dirname, { root: REPO_ROOT });

function copyTree(src, dst) {
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => !p.split(path.sep).includes('node_modules'),
  });
}

test('container-entry.js imports from a payload root with no node_modules and loads only that root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'container-entry-preinstall-'));
  try {
    const root = fs.realpathSync(tmp);
    const sharedDst = path.join(root, 'packages', 'shared');
    const binDst = path.join(root, 'packages', 'agent', 'bin');
    fs.mkdirSync(binDst, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
    copyTree(path.join(REPO_ROOT, 'packages', 'shared'), sharedDst);
    fs.copyFileSync(path.join(AGENT_DIR, 'bin', 'container-entry.js'), path.join(binDst, 'container-entry.js'));
    assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);

    const entry = path.join(binDst, 'container-entry.js');
    const probe = [
      `const m = require(${JSON.stringify(entry)});`,
      'const files = Object.keys(require.cache).filter((f) => f !== "[eval]");',
      'process.stdout.write(JSON.stringify({ exports: Object.keys(m).sort(), codeRoot: m.CODE_ROOT, files }));',
    ].join('\n');
    const env = { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' };
    const out = execFileSync(process.execPath, ['-e', probe], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const report = JSON.parse(out);
    assert.ok(report.exports.includes('prepare') && report.exports.includes('main'), `exports: ${report.exports}`);
    assert.equal(report.codeRoot, root);
    const outside = report.files.filter((f) => !f.startsWith(`${root}${path.sep}`));
    assert.deepEqual(outside, [], 'every module the entry loads must come from its own payload root');
    assert.ok(report.files.some((f) => f === path.join(sharedDst, 'public-runtime.js')), 'shared owner loaded from the payload root');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

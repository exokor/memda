'use strict';
// @test-inputs: ../tools/egress-proxy-lint.js ../lint/egress-proxy-baseline.json
//
// The egress-proxy ratchet lint
// passes on this tree and FAILS on a fixture that carries the two shapes it exists to catch — an
// `agent: false` and an `https.Agent({...})` with no `proxyEnv` — while a fixture that pins direct
// the sanctioned way (`directAgent`, `proxyEnv`) is left alone.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { projectDirs } = require('../tools/lib-repo-layout');
const { binScript } = require('../packages/shared/repo-root');
const { scanFile } = require('../tools/egress-proxy-lint.js');

const REPO_ROOT = path.resolve(__dirname, '..');
// The bin directory and the ctm project's directory both move in the OSS export (`tools/` -> `tools/`,
// `packages/ctm/` -> `packages/ctm`), so neither is written as a literal here (tools/repo-root-join-lint.js,
// tools/layout-literal-lint.js): the probe and the layout table name them.
const LINT_BIN = binScript('egress-proxy-lint.js', __dirname, { root: REPO_ROOT });
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const REAL_BASELINE = path.join(REPO_ROOT, 'lint', 'egress-proxy-baseline.json');
const ctmPath = (...parts) => path.posix.join(CTM_DIR, ...parts);

// Keep every scratch write OUT of the tree (test hygiene). Each case removes its own root too.
const scratchRoots = [];
test.after(() => {
  for (const dir of scratchRoots) fs.rmSync(dir, { recursive: true, force: true });
});

// A throwaway git repo whose only content is the fixture files handed in; `git ls-files` is how the
// lint enumerates the tree, so a real repo is the honest input. `files` maps a repo-relative path to
// its source text.
function makeFixtureRepo(files) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-proxy-lint-'));
  scratchRoots.push(tmpRoot);
  spawnSync('git', ['init', '-q'], { cwd: tmpRoot });
  for (const [rel, src] of Object.entries(files)) {
    const full = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, src);
  }
  return { tmpRoot, baselinePath: path.join(tmpRoot, 'lint', 'egress-proxy-baseline.json') };
}

function run(args) {
  return spawnSync(process.execPath, [LINT_BIN, ...args], { encoding: 'utf8' });
}

test('the lint passes on this tree against its baseline', () => {
  const result = run(['--root', REPO_ROOT, '--baseline', REAL_BASELINE]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[egress-proxy\] ok \(/);
});

test('a fixture with `agent: false` and a proxyEnv-less Agent fails', () => {
  const leakyRel = ctmPath('lib', 'leaky.js');
  const { tmpRoot, baselinePath } = makeFixtureRepo({
    [leakyRel]: [
      "'use strict';",
      "const http = require('node:http');",
      'function dial(url) {',
      '  return http.request({ host: "peer.example", port: 443, agent: false });',
      '}',
      'const keepAlive = new http.Agent({ keepAlive: true });',
      'module.exports = { dial, keepAlive };',
      '',
    ].join('\n'),
  });
  const result = run(['--root', tmpRoot, '--baseline', baselinePath]);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.stderr.includes(`${leakyRel}: 1 x agent-false`), result.stderr);
  assert.ok(result.stderr.includes(`${leakyRel}: 1 x agent-no-proxy-env`), result.stderr);
  assert.match(result.stderr, /undeclared site group/);
});

test('a fixture that pins direct the sanctioned way is left alone', () => {
  const { tmpRoot, baselinePath } = makeFixtureRepo({
    [ctmPath('lib', 'clean.js')]: [
      "'use strict';",
      "const http = require('node:http');",
      "const { directAgent } = require('../../shared/network/egress-proxy');",
      'function dial() {',
      '  return http.request({ host: "peer.example", agent: directAgent("https:") });',
      '}',
      "const pinned = new http.Agent({ keepAlive: true, proxyEnv: process.env });",
      "const fixed = fetch('https://api.anthropic.com/cdn-cgi/trace');",
      'module.exports = { dial, pinned, fixed };',
      '',
    ].join('\n'),
  });
  const result = run(['--root', tmpRoot, '--baseline', baselinePath]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[egress-proxy\] ok \(/);
});

test('a commented-out `agent: false` is never flagged (masked scan)', () => {
  const { tmpRoot, baselinePath } = makeFixtureRepo({
    [ctmPath('lib', 'commented.js')]: [
      "'use strict';",
      '// legacy: request({ host: "peer.example", agent: false })',
      '/* const a = new http.Agent({ keepAlive: true }) */',
      'module.exports = {};',
      '',
    ].join('\n'),
  });
  const result = run(['--root', tmpRoot, '--baseline', baselinePath]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test('scanFile flags the raw sites and exempts the primitive', () => {
  const leaky = "const r = http.request({ agent: false });\nconst a = new https.Agent({ keepAlive: true });\n";
  const rules = scanFile(ctmPath('lib', 'x.js'), leaky).map((s) => s.rule).sort();
  assert.deepEqual(rules, ['agent-false', 'agent-no-proxy-env']);
 // The primitive builds `new Agent({ proxyEnv })` by design — the escape hatch, never a leak.
  assert.deepEqual(scanFile('packages/shared/network/egress-proxy.js', leaky), []);
});

test('the fetch rule only fires in a file that already reaches a mesh/peer module', () => {
  const withPeer = "const { peerFetch } = require('./peer-transport');\nconst url = base + '/x';\nfetch(url);\n";
  const bare = "const url = base + '/x';\nfetch(url);\n";
  assert.equal(scanFile(ctmPath('lib', 'peerish.js'), withPeer).filter((s) => s.rule === 'fetch-mesh').length, 1);
  assert.equal(scanFile(ctmPath('lib', 'plain.js'), bare).filter((s) => s.rule === 'fetch-mesh').length, 0);
});

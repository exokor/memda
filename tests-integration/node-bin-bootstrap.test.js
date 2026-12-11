'use strict';

// tools/node-bin.sh's metadata-bootstrap candidates
// must reach a Node installed by nvm/fnm on a Linux box where the manager is never sourced
// (non-interactive ssh), so no `node` is on PATH and none of the macOS Memda paths exist.
//
// Every assertion runs the REAL script against a throwaway HOME and a PATH with no node on
// it, so nothing here can be satisfied by the developer's own runtime. The pinned ladder is
// untouched: a version-globbed bootstrap candidate only RUNS the fixed helper, and the path
// the script prints is still the pin-resolved one.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const { binScript } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
// The real script, from this tree's own entry-script directory ('bin' here, 'tools' in the export).
const SCRIPT = binScript('node-bin.sh', __dirname);

// Read the pin exactly as tools/node-bin.sh does (`tr -d 'v[:space:]'` on .node-version).
const PIN = fs.readFileSync(path.join(REPO_ROOT, '.node-version'), 'utf8').replace(/[v\s]/g, '');

// The running Node's version, without a leading `v`, compared against the pin.
const RUNNING_VERSION = process.version.replace(/^v/, '');

const tempDirs = [];

// A PATH that deliberately cannot resolve `node` on any host (macOS or Linux). `/usr/bin:/bin`
// alone is not that: a distro package (Ubuntu's `nodejs`) installs /usr/bin/node, and the script
// then bootstraps from it (exit 1 "Pinned Node not found" instead of 78). So the PATH is one
// throwaway directory of symlinks to every /usr/bin and /bin tool EXCEPT node/nodejs.
const NODE_FREE_PATH = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-bin-bootstrap-path-'));
  tempDirs.push(dir);
  for (const source of ['/usr/bin', '/bin']) {
    let names = [];
    try { names = fs.readdirSync(source); } catch { continue; }
    for (const name of names) {
      if (name === 'node' || name === 'nodejs') continue;
      const link = path.join(dir, name);
      if (fs.existsSync(link)) continue; // /usr/bin wins, as it did in the PATH order
      try { fs.symlinkSync(path.join(source, name), link); } catch { /* unreadable entry */ }
    }
  }
  return dir;
})();

function makeTempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-bin-bootstrap-'));
  tempDirs.push(dir);
  return dir;
}

// A fake HOME holding exactly one bootstrap Node at `relative`, as a symlink to the running
// runtime. Only truthful when that runtime's version equals the pin.
function makeFakeHomeWithNode(relative) {
  const home = makeTempHome();
  const nodePath = path.join(home, relative);
  fs.mkdirSync(path.dirname(nodePath), { recursive: true });
  fs.symlinkSync(process.execPath, nodePath);
  return { home, nodePath };
}

// Run the real resolver with HOME pointed at `home`, no node on PATH, and no
// MEMDA_NOTARIZED_NODE leak from the developer's environment.
function runNodeBin(home) {
  return spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { HOME: home, PATH: NODE_FREE_PATH } });
}

// The pin ladder (`tools/node-bin.sh`, SOURCE branch) also lists these absolute Homebrew
// Cellars. On a host that has one of them the ladder answers with THAT path, because it is
// tried before the manager paths -- the pin is a host property and this work does not touch
// the ladder. Recorded here only so the exact-output assertion below can be stated honestly
// on a Mac (present) and on Linux (absent) alike.
const EARLIER_ABSOLUTE_CANDIDATE = [`/opt/homebrew/Cellar/node/${PIN}/bin/node`, `/usr/local/Cellar/node/${PIN}/bin/node`]
  .find(candidate => fs.existsSync(candidate));

function assertResolvedPinnedNode(result, expected) {
  // The regression witness: before the fix this run exited 78 (no bootstrap candidate at
  // all, whatever the ladder would have answered).
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(result.stdout.trim()), `resolved path should exist: ${result.stdout}`);
  const version = spawnSync(result.stdout.trim(), ['--version'], { encoding: 'utf8' }).stdout.trim().replace(/^v/, '');
  assert.equal(version, PIN, 'the resolved runtime must be the pin');
  assert.equal(result.stdout.trim(), expected);
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Skip rather than fake when the local runtime is not the pin: a symlink to it would be a
// wrong version, which is exactly what the ladder must refuse.
const pinMismatchReason =
  RUNNING_VERSION === PIN
    ? false
    : `running Node v${RUNNING_VERSION} is not the pin v${PIN}; cannot build a truthful bootstrap`;

for (const [label, relative] of [
  ['nvm', path.join('.nvm', 'versions', 'node', `v${PIN}`, 'bin', 'node')],
  ['fnm (.local/share)', path.join('.local', 'share', 'fnm', 'node-versions', `v${PIN}`, 'installation', 'bin', 'node')],
  ['fnm (~/.fnm)', path.join('.fnm', 'node-versions', `v${PIN}`, 'installation', 'bin', 'node')],
]) {
  test(`a ${label} Node in HOME bootstraps the resolver when no node is on PATH`, (t) => {
    if (pinMismatchReason) {
      t.skip(pinMismatchReason);
      return;
    }
    const { home, nodePath } = makeFakeHomeWithNode(relative);
    assertResolvedPinnedNode(runNodeBin(home), EARLIER_ABSOLUTE_CANDIDATE || nodePath);
  });
}

test('a HOME with no bootstrap Node at all still exits 78', () => {
  const result = runNodeBin(makeTempHome());
  assert.equal(result.status, 78, result.stderr);
  assert.equal(result.stdout.trim(), '');
  assert.match(result.stderr, /cannot establish the runtime role/);
});

// The instructions the agents actually read must not hard-code one host's home
// paths. Every bootstrap location is resolved by tools/node-bin.sh instead. The prefix is
// asserted generically (no host user name appears in this test source).
const HOST_HOME_ROOT = '/Users/';

test('the agent-facing instruction files carry no absolute /Users path', () => {
  for (const relative of ['AGENTS.md', 'packages/ctm/CLAUDE.md', 'packages/agent/CLAUDE.md']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
    assert.equal(text.includes(HOST_HOME_ROOT), false, `${relative} must not hard-code ${HOST_HOME_ROOT}`);
  }
});

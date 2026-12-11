'use strict';

// tests/oss-instance-link-dirs.test.js — tools/oss-instance.sh's OSS_SANDBOX_LINK_DIRS list (the
// directories under the real home it symlinks into the sandbox home) and the plugin config it
// writes: the checkout's private plugin dir when that directory is there, an EMPTY list when it is
// not.
//
// The list's entries are plain directory NAMES: an empty one, `.`, `..` or anything with a `/` in it
// is refused by name, so a list can never name a path outside the real home.
//
// NOTHING REAL IS STARTED, READ OR WRITTEN. The script is COPIED into a temp dir that models this
// checkout beside stub `dev.sh`, `node-bin.sh`, `curl`, `lsof` and `id`, so `start` runs end to end
// with no server, no bound port and no real data home (the stub curl answers 200, the readiness loop
// ends at once). OSS_DIR is a temp dir.
//
// The one seam worth naming: the script resolves the REAL home from the passwd database
// (`REAL_HOME="$(eval echo "~$REAL_USER")"`, never $HOME -- it may run inside a sandbox HOME), so
// the fixture's `id` stub answers `+`, bash's spelling for the current directory, and the child is
// spawned with its cwd set to the fixture's own home dir. The "real home" every assertion works
// against is therefore a temp dir: the machine's real home is never linked, listed or written.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, it } = require('node:test');
const { spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root.js');

const SCRIPT = binScript('oss-instance.sh', __dirname);
const PORT = 7100; // a free, non-primary base port: the +4 block is 7100..7104

const tmpRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

// A child gets a GIT_*-free environment: a leaked GIT_DIR would retarget the copied script's
// `git rev-parse` at the real checkout.
function gitEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  return env;
}

function writeScript(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

// The fixture: <root>/<bin>/oss-instance.sh (+ stubs) and <root>/<bin>/stub/ for curl, lsof and id.
// The child's cwd -- and so, through the `id` stub, its REAL home -- is <root>/home, and its OSS_DIR
// is <root>/oss.
function makeFixture() {
  const root = tempDir('oss-instance-link-');
  const binDir = path.join(root, path.basename(path.dirname(SCRIPT)));
  const stubDir = path.join(binDir, 'stub');
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(binDir, path.basename(SCRIPT)));

  // The dev.sh stub: records nothing the assertions need, and stays alive long enough for the
  // launcher liveness check (bounded, so no process is left behind).
  writeScript(path.join(binDir, 'dev.sh'), '#!/bin/bash\nsleep 2\n');
  // node-bin.sh: the pinned Node the script runs its one inline write with.
  writeScript(path.join(binDir, 'node-bin.sh'), `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(process.execPath)}\n`);
  // curl: 200 at once, so `start`'s readiness loop does not wait.
  writeScript(path.join(stubDir, 'curl'), '#!/bin/bash\necho 200\n');
  // lsof: no listeners, so the pre-start port check sees every port free.
  writeScript(path.join(stubDir, 'lsof'), '#!/bin/bash\nexit 1\n');
  // id: `+` -- bash expands `~+` to the child's cwd, which is the fixture's home dir (see header).
  writeScript(path.join(stubDir, 'id'), '#!/bin/bash\necho +\n');

  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { root, binDir, stubDir, home, ossDir: path.join(root, 'oss'), sandboxHome: path.join(root, 'oss', 'home') };
}

function runInstance(fixture, args, extraEnv = {}) {
  return spawnSync('bash', [path.join(fixture.binDir, path.basename(SCRIPT)), ...args], {
    encoding: 'utf8',
    timeout: 30000,
    cwd: fixture.home,
    env: {
      ...gitEnv(),
      PWD: fixture.home,
      PATH: `${fixture.stubDir}:${process.env.PATH}`,
      OSS_DIR: fixture.ossDir,
      OSS_CTM_PORT: String(PORT),
      ...extraEnv,
    },
  });
}

/** The names in the sandbox home, and which of them are symlinks (to where). */
function sandboxEntries(fixture) {
  const out = {};
  for (const name of fs.readdirSync(fixture.sandboxHome).sort()) {
    const abs = path.join(fixture.sandboxHome, name);
    out[name] = fs.lstatSync(abs).isSymbolicLink() ? fs.readlinkSync(abs) : '(not a link)';
  }
  return out;
}

function readConfig(fixture) {
  return JSON.parse(fs.readFileSync(path.join(fixture.ossDir, 'config.json'), 'utf8'));
}

after(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// OSS_SANDBOX_LINK_DIRS
// ---------------------------------------------------------------------------

describe('oss-instance OSS_SANDBOX_LINK_DIRS', () => {
  it('is empty by default: the sandbox home links nothing (and copies .gitconfig)', () => {
    const fixture = makeFixture();
    fs.writeFileSync(path.join(fixture.home, '.gitconfig'), '[user]\n\tname = example\n');
    for (const name of ['alpha', 'beta']) fs.mkdirSync(path.join(fixture.home, name), { recursive: true });

    const run = runInstance(fixture, ['start']);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(sandboxEntries(fixture), { '.gitconfig': '(not a link)' },
      'with no list, nothing is linked -- .gitconfig stays a COPY, never a link');
  });

  it('links each named directory into the sandbox home and skips a name that is not there', () => {
    const fixture = makeFixture();
    for (const name of ['alpha', 'beta', 'gamma']) fs.mkdirSync(path.join(fixture.home, name), { recursive: true });

    const run = runInstance(fixture, ['start'], { OSS_SANDBOX_LINK_DIRS: 'alpha beta missing' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(sandboxEntries(fixture), {
      alpha: path.join(fixture.home, 'alpha'),
      beta: path.join(fixture.home, 'beta'),
    }, 'the two names that exist are linked to the real home; a missing one and an unlisted dir are not');
  });

  it('never replaces something already in the sandbox home', () => {
    const fixture = makeFixture();
    fs.mkdirSync(path.join(fixture.home, 'alpha'));
    const existing = path.join(fixture.sandboxHome, 'alpha');
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'keep.txt'), 'mine\n');

    const run = runInstance(fixture, ['start'], { OSS_SANDBOX_LINK_DIRS: 'alpha' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(sandboxEntries(fixture), { alpha: '(not a link)' }, 'the sandbox home keeps its own alpha');
    assert.equal(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8'), 'mine\n');
  });

  it('refuses an entry that is not a plain directory name, linking nothing', () => {
    for (const bad of ['/etc', '.', '..', 'alpha/../beta', 'sub/dir', '*', 'al?ha']) {
      const fixture = makeFixture();
      for (const name of ['alpha', 'beta']) fs.mkdirSync(path.join(fixture.home, name), { recursive: true });

      const run = runInstance(fixture, ['start'], { OSS_SANDBOX_LINK_DIRS: bad });
      assert.notEqual(run.status, 0, `OSS_SANDBOX_LINK_DIRS=${bad} must be refused`);
      assert.match(run.stderr, new RegExp(`refusing '${bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
      assert.deepEqual(sandboxEntries(fixture), {}, 'a refused entry leaves the sandbox home unlinked');
      assert.equal(fs.existsSync(path.join(fixture.ossDir, 'oss-instance.pid')), false, 'a refused entry starts nothing');
    }
  });
});

// ---------------------------------------------------------------------------
// the plugin config
// ---------------------------------------------------------------------------

describe('oss-instance plugin config', () => {
  it('writes an EMPTY plugin list when the checkout carries no private plugin dir', () => {
    const fixture = makeFixture();
    assert.equal(fs.existsSync(path.join(fixture.root, 'internal')), false, 'the fixture models a tree with no private plugin dir');

    const run = runInstance(fixture, ['start']);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readConfig(fixture), { plugins: [] }, 'no plugin -- never a path to a dir that is not there');
    assert.match(run.stdout, /wrote .*config\.json \(plugins: none\)/);
  });

  it('writes an EMPTY plugin list when the override names a dir that is not there', () => {
    const fixture = makeFixture();
    const run = runInstance(fixture, ['start'], { OSS_INTERNAL_PLUGIN: path.join(fixture.root, 'not-a-plugin-dir') });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readConfig(fixture), { plugins: [] });
  });

  it('names the checkout private plugin dir when it is there', () => {
    const fixture = makeFixture();
    const dir = path.join(fixture.root, 'internal');
    fs.mkdirSync(dir, { recursive: true });

    const run = runInstance(fixture, ['start']);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readConfig(fixture), { plugins: [dir] }, 'the checkout\'s own dir, by its absolute path');
  });

  it('lets the override pick the plugin dir, whether or not the default dir exists', () => {
    const fixture = makeFixture();
    fs.mkdirSync(path.join(fixture.root, 'internal'), { recursive: true });
    const dir = path.join(fixture.root, 'elsewhere', 'plugin');
    fs.mkdirSync(dir, { recursive: true });

    const run = runInstance(fixture, ['start'], { OSS_INTERNAL_PLUGIN: dir });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readConfig(fixture), { plugins: [dir] });
  });

  it('regenerates an untouched config for the checkout it is started from', () => {
    const fixture = makeFixture();
    const dir = path.join(fixture.root, 'internal');
    fs.mkdirSync(dir, { recursive: true });
    // What an earlier start from ANOTHER checkout left behind: its own path, still autogen-identical.
    const stale = `${JSON.stringify({ plugins: [path.join(fixture.root, 'other-checkout', 'internal')] }, null, 2)}\n`;
    fs.mkdirSync(fixture.ossDir, { recursive: true });
    fs.writeFileSync(path.join(fixture.ossDir, 'config.json'), stale);
    fs.writeFileSync(path.join(fixture.ossDir, '.config-autogen'), stale);

    const run = runInstance(fixture, ['start']);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readConfig(fixture), { plugins: [dir] }, 'an untouched autogen config follows this checkout');
  });

  it('never touches a hand-edited config', () => {
    const fixture = makeFixture();
    fs.mkdirSync(path.join(fixture.root, 'internal'), { recursive: true });
    const handEdited = `${JSON.stringify({ plugins: ['/custom/plugin'], note: 'mine' }, null, 2)}\n`;
    fs.mkdirSync(fixture.ossDir, { recursive: true });
    fs.writeFileSync(path.join(fixture.ossDir, 'config.json'), handEdited);
    fs.writeFileSync(path.join(fixture.ossDir, '.config-autogen'), `${JSON.stringify({ plugins: [] }, null, 2)}\n`);

    const run = runInstance(fixture, ['start']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(path.join(fixture.ossDir, 'config.json'), 'utf8'), handEdited, 'a hand-edited config is left exactly as it is');
  });
});

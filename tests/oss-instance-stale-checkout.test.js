'use strict';

// tests/oss-instance-stale-checkout.test.js — tools/oss-instance.sh's target-revision check.
//
// The trial/soak instance must not build from a STALE checkout: an instance whose checkout sits
// behind its destination ref can lack required fixes, so no trial/soak instance builds from one.
//
// NOTHING REAL IS STARTED. The script is COPIED into a temp git repository beside stub `dev.sh`,
// `node-bin.sh`, `curl`, `lsof` and (when a case needs it) a stub `tools/audit/security-parity.js`, so
// `start` runs end to end with no server, no real data home and no bound port. OSS_DIR is a temp dir,
// so ~/.memda-oss, every real data home and ports 3456-3460 stay untouched. The synthetic repository
// has a LOCAL remote-tracking ref only: no remote is contacted, no ref is fetched or moved by the
// script, and `git update-ref` in the fixture is the test's own setup, not the script's.
//
// The lesson this file pins: the parity checker is invoked with `--ref` = the DESTINATION ref
// (the checkout's upstream ref), NEVER the tree's own HEAD — with `--ref` at the tree's own sha the
// checker answers a different question and reads 0 for a tree that is missing fixes.
//
// LAYOUT (the export RENAMES the bin directory: `tools/` here, `tools/` in the destination): the
// refusals bind the OSS DESTINATION layout (`<root>/tools/oss-instance.sh`) — the tree the rule is
// about. In this TOOLS repository (`<root>/bin/oss-instance.sh`) the same evidence is INFORMATIONAL:
// a diverged tools development checkout is not a stale OSS destination, so the local tools trial
// workflow is unchanged and nothing blocks. Both layouts are exercised below.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, it } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

// The two bin-directory names come from the repository's own resolver, never a literal here: the tools
// checkout's own and the destination's renamed one (BIN_DIR_CANDIDATES is the probe order the layout
// rules in tools/oss-instance.sh itself uses).
const { binScript, BIN_DIR_CANDIDATES } = require('../packages/shared/repo-root.js');

const TOOLS_LAYOUT_DIR = BIN_DIR_CANDIDATES[0];
const DEST_LAYOUT_DIR = BIN_DIR_CANDIDATES[BIN_DIR_CANDIDATES.length - 1];

const SCRIPT = binScript('oss-instance.sh', __dirname);

const tmpRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

// A child gets a GIT_*-free environment: a leaked GIT_DIR/GIT_WORK_TREE would retarget the copied
// script's `git -C "$ROOT"` calls at the real checkout.
function gitEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  return env;
}

// A local git fixture. `git update-ref` writes the remote-tracking ref the script reads as `@{u}`
// (branch.<n>.remote/merge plus remote.<n>.fetch is exactly what makes `@{u}` resolve); nothing here
// contacts a remote or runs `git fetch`.
function gitInit(dir) {
  const run = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv() });
  run('init', '--quiet', '-b', 'main');
  run('config', 'user.email', 'stale-checkout-test@example.invalid');
  run('config', 'user.name', 'Stale Checkout Test');
  run('config', 'commit.gpgsign', 'false');
  return run;
}

function writeFile(root, rel, body, mode) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, { mode: mode || 0o644 });
  return abs;
}

// The fixture: <root>/<layout dir>/oss-instance.sh (+ stubs), where the layout dir is `tools` for the
// exported OSS destination layout (the export renames the bin directory) and `bin` for this tools
// repository's own. The script copies itself under `<root>/<dir>`, so a repo at <root> is what `$ROOT`
// resolves to and `git -C "$ROOT" rev-parse --show-toplevel` answers <root>.
function makeFixture({ withParity = null, layout = 'tools' } = {}) {
  const root = tempDir('oss-instance-stale-');
  const binDir = path.join(root, layout === 'destination' ? DEST_LAYOUT_DIR : TOOLS_LAYOUT_DIR);
  const stubDir = path.join(binDir, 'stub');
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(binDir, path.basename(SCRIPT)));

 // dev.sh: records nothing the assertions need, but must stay alive long enough for the launcher
 // liveness check (bounded, so no process is left behind).
  writeFile(binDir, 'dev.sh', '#!/bin/bash\nsleep 1\n', 0o755);
  writeFile(binDir, 'node-bin.sh', `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(process.execPath)}\n`, 0o755);
 // curl answers 200 so the readiness loop ends at once; lsof reports no listeners.
  writeFile(stubDir, 'curl', '#!/bin/bash\necho 200\n', 0o755);
  writeFile(stubDir, 'lsof', '#!/bin/bash\nexit 1\n', 0o755);

 // The stub checker: records the argv it was handed and exits with the requested code. Only
 // present when a case asks for it — its absence models the exported destination tree, where
 // tools/audit/** routes to `personal`.
  if (withParity) {
    writeFile(binDir, 'audit/security-parity.js', [
      "'use strict';",
      'const fs = require("node:fs");',
      `if (process.env.PARITY_RECORD) fs.writeFileSync(process.env.PARITY_RECORD, process.argv.slice(2).join(" ") + "\\n");`,
      `process.exit(Number(${JSON.stringify(String(withParity.exit))}));`,
      '',
    ].join('\n'), 0o755);
  }
  return { root, binDir, stubDir, ossDir: path.join(root, 'oss') };
}

function runInstance(fixture, args, extraEnv = {}) {
  return spawnSync('bash', [path.join(fixture.binDir, path.basename(SCRIPT)), ...args], {
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...gitEnv(),
      PATH: `${fixture.stubDir}:${process.env.PATH}`,
      OSS_DIR: fixture.ossDir,
      ...extraEnv,
    },
  });
}

// The repo: one commit (`base`) and a second (`ahead`) that only the upstream ref names — i.e. the
// checkout is one commit behind the locally-known upstream. `reset: false` leaves HEAD AT the
// upstream tip (the not-stale case).
function makeRepo(fixture, { reset = true } = {}) {
  const run = gitInit(fixture.root);
  writeFile(fixture.root, 'README.md', 'a checkout\n');
  run('add', '-A');
  run('commit', '--quiet', '-m', 'base');
  const base = run('rev-parse', 'HEAD').trim();
  writeFile(fixture.root, 'ahead.txt', 'the destination moved on\n');
  run('add', '-A');
  run('commit', '--quiet', '-m', 'ahead');
  const ahead = run('rev-parse', 'HEAD').trim();
  run('config', 'remote.origin.url', path.join(fixture.root, '..', 'origin.git'));
  run('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  run('update-ref', 'refs/remotes/origin/main', ahead);
  if (reset) run('reset', '--quiet', '--hard', base);
  run('config', 'branch.main.remote', 'origin');
  run('config', 'branch.main.merge', 'refs/heads/main');
  return { run, base, ahead };
}

after(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

describe('oss-instance target revision: in the OSS DESTINATION layout a stale checkout is refused before anything starts', () => {
  it('refuses (exit 2) and names the checkout, HEAD, upstream ref/sha, lag and the fast-forward', () => {
    const fixture = makeFixture({ layout: 'destination' });
    const repo = makeRepo(fixture);
    const run = runInstance(fixture, ['start', '--routed-only'], { OSS_CTM_PORT: '6900' });
    assert.equal(run.status, 2, `${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /refusing to start: the target checkout does not contain its upstream ref/);
    assert.match(run.stderr, new RegExp(`checkout:\\s+${fixture.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(run.stderr, new RegExp(`HEAD:\\s+${repo.base}`));
    assert.match(run.stderr, new RegExp(`upstream ref:\\s+origin/main \\(${repo.ahead}\\)`));
    assert.match(run.stderr, /commits behind: 1/);
    assert.match(run.stderr, /Fast-forward it to its upstream \(git -C .* merge --ff-only origin\/main\)/);
    assert.match(run.stderr, /Compared against the LAST FETCHED upstream; this script never fetches\./);
    assert.match(run.stderr, /To start anyway, pass --allow-stale-checkout\./);
 // Nothing was created and nothing was started.
    assert.equal(fs.existsSync(fixture.ossDir), false, 'a refusal creates nothing');
  });

  it('passes when HEAD contains the upstream ref', () => {
    const fixture = makeFixture({ layout: 'destination' });
    makeRepo(fixture, { reset: false });
    const run = runInstance(fixture, ['start', '--routed-only'], { OSS_CTM_PORT: '6901' });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /target revision: HEAD \w+ contains origin\/main \(/);
    assert.match(run.stdout, /checkout is not stale/);
  });

  it('--allow-stale-checkout prints the evidence as a warning and proceeds', () => {
    const fixture = makeFixture({ layout: 'destination' });
    makeRepo(fixture);
    const run = runInstance(fixture, ['start', '--routed-only', '--allow-stale-checkout'], { OSS_CTM_PORT: '6902' });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /refusing to start: the target checkout does not contain its upstream ref/);
    assert.match(run.stderr, /--allow-stale-checkout: proceeding despite the stale checkout above/);
    assert.equal(fs.existsSync(fixture.ossDir), true, 'the override does start the instance');
  });

  it('a detached HEAD and a non-checkout each warn and continue', () => {
    const detached = makeFixture();
    makeRepo(detached);
    execFileSync('git', ['-C', detached.root, 'checkout', '--quiet', '--detach', 'HEAD'], { env: gitEnv() });
    const d = runInstance(detached, ['start', '--routed-only'], { OSS_CTM_PORT: '6903' });
    assert.equal(d.status, 0, `${d.stdout}${d.stderr}`);
    assert.match(d.stderr, /target revision NOT VERIFIED: HEAD \(\w+\) is detached or its branch has no upstream ref; starting anyway/);

 // A plain directory that is not a git checkout at all: same warning, same start.
    const plain = makeFixture();
    const p = runInstance(plain, ['start', '--routed-only'], { OSS_CTM_PORT: '6904' });
    assert.equal(p.status, 0, `${p.stdout}${p.stderr}`);
    assert.match(p.stderr, /target revision NOT VERIFIED: .* is not a git checkout; starting anyway/);
  });
});

describe('oss-instance target revision: the security-parity leg is bound to the DESTINATION ref', () => {
  it('invokes the checker with --tree/--repo at the checkout and --ref at the upstream ref', () => {
    const fixture = makeFixture({ layout: 'destination', withParity: { exit: 0 } });
    const repo = makeRepo(fixture, { reset: false });
    const record = path.join(fixture.root, 'parity-argv.txt');
    const run = runInstance(fixture, ['start', '--routed-only'], { OSS_CTM_PORT: '6905', PARITY_RECORD: record });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    const argv = fs.readFileSync(record, 'utf8').trim();
    assert.equal(argv, `--tree ${fixture.root} --repo ${fixture.root} --ref origin/main`);
 // The ref is the DESTINATION ref and never the tree's own sha: with HEAD == the upstream tip here,
 // an implementation that passed HEAD would be indistinguishable -- so pin the shape too.
    assert.doesNotMatch(argv, new RegExp(`--ref ${repo.ahead}`));
    assert.match(run.stdout, /security parity: the checkout carries every expected marker at origin\/main/);
  });

  it('says so in one line, and starts, when the layout carries no checker', () => {
    const fixture = makeFixture({ layout: 'destination' });
    makeRepo(fixture, { reset: false });
    const run = runInstance(fixture, ['start', '--routed-only'], { OSS_CTM_PORT: '6911' });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /\[oss\] security parity: checker not present in this layout; skipped/);
  });

  it('refuses (exit 2) on the checker\'s exit 1, printing its rows', () => {
    const fixture = makeFixture({ layout: 'destination', withParity: { exit: 1 } });
    makeRepo(fixture, { reset: false });
 // A checker that prints evidence and exits 1: the same shape tools/audit/security-parity.js has.
 // The row carries no layout spelling of its own (`<path>`), so this fixture stays export-safe.
    fs.writeFileSync(path.join(fixture.binDir, 'audit/security-parity.js'), [
      "'use strict';",
      'process.stdout.write("MISSING SEC-04 <path> marker=file (path not present) -- note\\n");',
      'process.exit(1);',
      '',
    ].join('\n'));
    const run = runInstance(fixture, ['start', '--routed-only'], { OSS_CTM_PORT: '6906' });
    assert.equal(run.status, 2, `${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /MISSING SEC-04 <path> marker=file/);
    assert.match(run.stderr, /refusing to start: the checkout is missing security markers the destination ref origin\/main carries/);
    assert.equal(fs.existsSync(fixture.ossDir), false, 'a refusal creates nothing');
  });

  it('warns only on the checker\'s exit 2 (unmeasured), and on --allow-stale-checkout', () => {
    const unmeasured = makeFixture({ layout: 'destination', withParity: { exit: 2 } });
    makeRepo(unmeasured, { reset: false });
    const u = runInstance(unmeasured, ['start', '--routed-only'], { OSS_CTM_PORT: '6907' });
    assert.equal(u.status, 0, `${u.stdout}${u.stderr}`);
    assert.match(u.stderr, /target revision NOT VERIFIED: security parity could not be measured at origin\/main \(exit 2\); starting anyway/);

    const overridden = makeFixture({ layout: 'destination', withParity: { exit: 1 } });
    makeRepo(overridden, { reset: false });
    const o = runInstance(overridden, ['start', '--routed-only', '--allow-stale-checkout'], { OSS_CTM_PORT: '6908' });
    assert.equal(o.status, 0, `${o.stdout}${o.stderr}`);
    assert.match(o.stderr, /--allow-stale-checkout: proceeding despite the missing marker row\(s\) at origin\/main/);
  });
});

describe('oss-instance target revision: in THIS tools repository the same evidence is informational', () => {
  it('a diverged/behind tools checkout starts, with one informational line and no refusal', () => {
    const fixture = makeFixture({ layout: 'tools' });
    const repo = makeRepo(fixture);
    const run = runInstance(fixture, ['start', '--routed-only'], { OSS_CTM_PORT: '6909' });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
 // The evidence is printed, but as information: a tools development checkout that has diverged from
 // its own upstream is not a stale OSS destination (that destination is a separate checkout).
    assert.match(run.stdout, new RegExp(`target revision: HEAD ${repo.base} is 1 commit\\(s\\) behind origin/main \\(${repo.ahead}\\) -- informational in a tools checkout`));
    assert.doesNotMatch(run.stderr, /refusing to start/);
    assert.equal(fs.existsSync(fixture.ossDir), true, 'the tools-layout start proceeds');
  });

  it('a failing parity leg is informational in the tools layout (one line, no row dump, no refusal)', () => {
    const fixture = makeFixture({ layout: 'tools', withParity: { exit: 1 } });
    makeRepo(fixture, { reset: false });
 // The checker prints a row and exits 1; in the tools layout that must not block a start.
    fs.writeFileSync(path.join(fixture.binDir, 'audit/security-parity.js'), [
      "'use strict';",
      'process.stdout.write("MISSING SEC-04 <path> marker=file (path not present) -- note\\n");',
      'process.exit(1);',
      '',
    ].join('\n'));
    const run = runInstance(fixture, ['start', '--routed-only'], { OSS_CTM_PORT: '6910' });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /security parity: this tools checkout is missing 1 marker row\(s\) at origin\/main \(informational: the OSS destination is a separate checkout\)/);
    assert.doesNotMatch(run.stderr, /MISSING SEC-04/, 'no row dump in the tools layout');
    assert.doesNotMatch(run.stderr, /refusing to start/);
    assert.equal(fs.existsSync(fixture.ossDir), true, 'the tools-layout start proceeds');
  });
});

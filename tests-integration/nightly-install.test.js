'use strict';

// The nightly gate's durable schedule:
// for the nightly-gate plist TEMPLATE
// (tools/launchd/local.ctm-memda-nightly-gate.plist) and its installer
// (tools/install-nightly-schedule.sh), plus a meta-test proving the checks below
// actually discriminate (a template that regains StartCalendarInterval, or hard-codes
// an owner home path, is reported).
//
// The real launchctl is NEVER called: the acceptance paths under test are --print and
// --no-load, and the PATH stub used here exits 99 and records the call it would have
// made -- so a regression that calls launchctl on the install path is a test failure,
// not a restart of the user's live workbench (root CLAUDE.md).
//
// Hermetic: every case builds a throwaway git checkout (tools/install-nightly-schedule.sh
// and tools/launchd/ copied in) and a throwaway HOME, so @ROOT@ resolves to the fixture
// and nothing outside the temp world is read or written. The env handed to the script
// carries poisoned GIT_DIR/GIT_WORK_TREE (the repo's standard guard: see
// tools/git-test-env.js) and the script is expected to unset them.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { sanitizedGitEnv } = require('../tools/git-test-env');
// The repository's entry-script directory NAME, from the tree's own resolver: 'bin' in the tools
// checkout, 'tools' in the memda-oss export (packages/shared/repo-root.js binDirName). Every fixture below
// lays out `<fixture>/<BIN_DIR_NAME>/...`, so the installer it copies finds its siblings and the
// templates it renders name a directory that exists, in either layout.
const { binDirName } = require('../packages/shared/repo-root.js');

const REPO = path.resolve(__dirname, '..');
const BIN_DIR_NAME = binDirName(__dirname);
const PLUTIL = '/usr/bin/plutil';
const HAS_PLUTIL = fs.existsSync(PLUTIL);
const SKIP_PLUTIL = HAS_PLUTIL ? false : 'requires macOS plutil';
// An owner home path, spelled so THIS file itself carries no macOS or Linux home-root token: the
// export is grepped for exactly those, and a test that proves they are refused must not be the
// thing that ships one.
const OWNER_HOME_PATH = ['', 'Users', 'someone', 'Library', 'Logs', 'ctm-memda-nightly', 'launchd.out.log'].join('/');
const OWNER_HOME_RE = /\/(?:Users|home)\//;
// Design: the nightly Linux-host portability contract: on Linux the installer renders a
// systemd user timer instead, so every launchd-path case is darwin-only and is DECLARED in
// tests/platform-skips.json with exactly this reason (release mode refuses undeclared skips).
const DARWIN_ONLY_REASON = 'darwin-only: the launchd installer path (Linux installs a systemd user timer)';
const DARWIN_ONLY = { skip: process.platform !== 'darwin' ? DARWIN_ONLY_REASON : SKIP_PLUTIL };
const LINUX_ONLY = { skip: process.platform !== 'linux' && 'linux-only: the systemd user timer installer path' };

const LABEL = 'local.ctm-memda-nightly-gate';
// The nightly full-tier green contract: the ONE declared nightly
// PATH. /opt/homebrew/bin is Homebrew's arm64 prefix -- `zstd` is there and only there,
// and its absence is why a transcript-archiver test failed on a nightly run.
const NIGHTLY_PATH = '@NODE_BIN@:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
const TEMPLATE_REL = path.join(BIN_DIR_NAME, 'launchd', `${LABEL}.plist`);
const INSTALLER_REL = path.join(BIN_DIR_NAME, 'install-nightly-schedule.sh');
const REAL_TEMPLATE = path.join(REPO, TEMPLATE_REL);

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: sanitizedGitEnv() }).trim();
}

function plutil(args) {
  return spawnSync(PLUTIL, args, { encoding: 'utf8' });
}

// A hermetic world: a temp git checkout carrying this repo's installer + template, a
// temp HOME, and a PATH stub dir whose `launchctl` appends its argv to a marker file
// and then exits `launchctlExit` (99 by default: loud failure, so a regression that
// calls launchctl on the --no-load/--print paths is caught instead of restarting the
// user's live workbench).
// A real executable: `systemd-analyze --user verify` checks that ExecStart exists.
const FIXTURE_NODE = process.execPath;
// The user manager's runtime dir, which `systemd-analyze --user` needs and the hermetic test env
// does not carry; only set when the host has one.
const USER_RUNTIME_DIR = typeof process.getuid === 'function' && fs.existsSync(`/run/user/${process.getuid()}`)
  ? `/run/user/${process.getuid()}` : undefined;

function fixture(t, { launchctlExit = 99, launchctlPrintFails = false, systemctlExit = 99, isActiveFails = false } = {}) {
  // realpath: on macOS os.tmpdir() is /var/folders/... while the installer's `pwd -P`
  // resolves /var -> /private/var; canonicalizing here keeps the two comparable.
  const world = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-install-')));
  t.after(() => fs.rmSync(world, { recursive: true, force: true }));

  const repo = path.join(world, 'repo');
  const binDir = path.join(repo, BIN_DIR_NAME);
  fs.mkdirSync(binDir, { recursive: true });
  fs.cpSync(path.join(REPO, BIN_DIR_NAME, 'launchd'), path.join(binDir, 'launchd'), { recursive: true });
  fs.cpSync(path.join(REPO, BIN_DIR_NAME, 'systemd'), path.join(binDir, 'systemd'), { recursive: true });
  // The installer resolves the pinned node through node-bin.sh; the fixture's prints a fixed path.
  fs.writeFileSync(path.join(binDir, 'node-bin.sh'), `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(FIXTURE_NODE)}\n`, { mode: 0o755 });
  // The script the rendered unit must execute: --dry-run proves the unit and this file agree.
  fs.writeFileSync(path.join(binDir, 'nightly-schedule.js'), '// fixture tick: never run by these tests\n', { mode: 0o644 });
  fs.writeFileSync(path.join(binDir, 'nightly-gate.sh'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  fs.copyFileSync(path.join(REPO, INSTALLER_REL), path.join(repo, INSTALLER_REL));
  fs.chmodSync(path.join(repo, INSTALLER_REL), 0o755);
  git(repo, ['init', '--quiet', '-b', 'main']);
  git(repo, ['config', 'user.email', 'nightly-install@example.test']);
  git(repo, ['config', 'user.name', 'nightly-install']);
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'fixture']);

  const home = path.join(world, 'home');
  fs.mkdirSync(home);
  const stubDir = path.join(world, 'stub-bin');
  fs.mkdirSync(stubDir);
  const marker = path.join(world, 'launchctl-called');
  fs.writeFileSync(path.join(stubDir, 'launchctl'), [
    '#!/bin/bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(marker)}`,
    `if [ "\${1:-}" = print ] && [ "${launchctlPrintFails ? 1 : 0}" = 1 ]; then exit 7; fi`,
    `exit ${launchctlExit}`,
    '',
  ].join('\n'), { mode: 0o755 });

  const systemctlMarker = path.join(world, 'systemctl-called');
  fs.writeFileSync(path.join(stubDir, 'systemctl'), [
    '#!/bin/bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(systemctlMarker)}`,
    `if [ "\${2:-}" = is-active ] && [ "${isActiveFails ? 1 : 0}" = 1 ]; then exit 3; fi`,
    `if [ "${systemctlExit}" = 0 ] || [ "\${2:-}" = is-active ]; then exit 0; fi`,
    `exit ${systemctlExit}`,
    '',
  ].join('\n'), { mode: 0o755 });

  return {
    world,
    repo,
    binDir,
    home,
    stubDir,
    marker,
    systemctlMarker,
    unitDir: path.join(home, '.config', 'systemd', 'user'),
    script: path.join(repo, INSTALLER_REL),
    template: path.join(repo, TEMPLATE_REL),
    nightlySchedule: path.join(binDir, 'nightly-schedule.js'),
    installed: path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
    logDir: path.join(home, 'Library', 'Logs', 'ctm-memda-nightly'),
  };
}

function runInstaller(world, args, { home = world.home, cwd = world.repo } = {}) {
  return spawnSync('bash', [world.script, ...args], {
    cwd,
    encoding: 'utf8',
    env: sanitizedGitEnv({
      ...process.env,
      HOME: home,
      PATH: `${world.stubDir}:${process.env.PATH}`,
      ...(USER_RUNTIME_DIR ? { XDG_RUNTIME_DIR: USER_RUNTIME_DIR } : {}),
      GIT_DIR: path.join(world.world, 'poison-git-dir'),
      GIT_WORK_TREE: path.join(world.world, 'poison-work-tree'),
    }),
  });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Template side. Returns the list of problems ([] = clean) so the meta-test can
// prove a mutated template is caught by the SAME function the committed one passes.
function templateProblems(text) {
  const problems = [];
  if (OWNER_HOME_RE.test(text)) problems.push('template hard-codes an owner home path');
  for (const placeholder of ['@ROOT@', '@BIN_DIR@', '@HOME@', '@NODE_BIN@']) {
    if (!text.includes(placeholder)) problems.push(`template is missing ${placeholder}`);
  }
  return problems;
}

// Rendered side: lint the text, parse it, and check every contract field.
// Returns the list of problems ([] = clean).
function renderedProblems(text, { home, root }) {
  const problems = [];
  if (/@[A-Z_]+@/.test(text)) problems.push('rendered plist still contains an @PLACEHOLDER@');

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-install-render-'));
  try {
    const file = path.join(scratch, 'rendered.plist');
    fs.writeFileSync(file, text);

    const lint = plutil(['-lint', file]);
    if (lint.status !== 0) problems.push(`plutil -lint failed: ${lint.stdout}${lint.stderr}`);

    const convert = plutil(['-convert', 'json', '-o', '-', file]);
    if (convert.status !== 0) {
      problems.push(`plutil -convert json failed: ${convert.stdout}${convert.stderr}`);
      return problems;
    }
    let plist;
    try {
      plist = JSON.parse(convert.stdout);
    } catch (err) {
      problems.push(`rendered plist did not parse as JSON: ${err.message}`);
      return problems;
    }

    const nodeBin = `${home}/.memda/notarized-node/bin`;
    if (plist.Label !== LABEL) problems.push(`Label is ${JSON.stringify(plist.Label)}`);
    // @BIN_DIR@ is the main checkout's entry-script directory: <root>/<binDirName>/ in this
    // layout. The template must NOT spell it, or the OSS export (which renames the directory and
    // does not rewrite `@ROOT@/bin/...`) would ship a unit that points at a directory it lacks.
    const expectedArgv = [path.join(nodeBin, 'node'), path.join(root, BIN_DIR_NAME, 'nightly-schedule.js'), 'tick'];
    if (JSON.stringify(plist.ProgramArguments) !== JSON.stringify(expectedArgv)) {
      problems.push(`ProgramArguments is ${JSON.stringify(plist.ProgramArguments)}`);
    }
    if (plist.EnvironmentVariables?.PATH !== NIGHTLY_PATH.replace('@NODE_BIN@', nodeBin)) {
      problems.push(`EnvironmentVariables.PATH is ${JSON.stringify(plist.EnvironmentVariables?.PATH)}`);
    }
    if ('StartCalendarInterval' in plist) problems.push('StartCalendarInterval is present');
    if (plist.StartInterval !== 1800) problems.push(`StartInterval is ${JSON.stringify(plist.StartInterval)}`);
    if (plist.RunAtLoad !== true) problems.push(`RunAtLoad is ${JSON.stringify(plist.RunAtLoad)}`);
    if (plist.Nice !== 10) problems.push(`Nice is ${JSON.stringify(plist.Nice)}`);
    if (plist.WorkingDirectory !== root) problems.push(`WorkingDirectory is ${JSON.stringify(plist.WorkingDirectory)}`);
    const outLog = path.join(home, 'Library', 'Logs', 'ctm-memda-nightly', 'launchd.out.log');
    const errLog = path.join(home, 'Library', 'Logs', 'ctm-memda-nightly', 'launchd.err.log');
    if (plist.StandardOutPath !== outLog) problems.push(`StandardOutPath is ${JSON.stringify(plist.StandardOutPath)}`);
    if (plist.StandardErrorPath !== errLog) problems.push(`StandardErrorPath is ${JSON.stringify(plist.StandardErrorPath)}`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

test('the committed template is a template (placeholders present, no hard-coded user path)', () => {
  const text = fs.readFileSync(REAL_TEMPLATE, 'utf8');
  assert.deepEqual(templateProblems(text), []);
  assert.match(text, /local\.ctm-memda-nightly-gate/);
});

test('--print renders a plutil-valid plist with the tick contract', DARWIN_ONLY, (t) => {
  const world = fixture(t);
  const run = runInstaller(world, ['--print']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.deepEqual(renderedProblems(run.stdout, { home: world.home, root: world.repo }), []);
  // --print touches nothing: no LaunchAgents directory, no log directory, and the
  // PATH stub launchctl was never reached.
  assert.equal(fs.existsSync(path.join(world.home, 'Library')), false);
  assert.equal(fs.existsSync(world.marker), false);
});

test('the rendered PATH is exactly as specified, with /opt/homebrew/bin before /usr/local/bin', DARWIN_ONLY, (t) => {
  // The nightly LaunchAgent is a hermetic test host: its PATH is the whole
  // declared environment, so it must be pinned here, not inherited.
  const world = fixture(t);
  const run = runInstaller(world, ['--print']);
  assert.equal(run.status, 0, run.stderr);

  // Exact-string first: a right prefix with the wrong tail is still a failure.
  const expected = NIGHTLY_PATH.replace('@NODE_BIN@', `${world.home}/.memda/notarized-node/bin`);
  const scratch = path.join(world.world, 'rendered.plist');
  fs.writeFileSync(scratch, run.stdout);
  const convert = plutil(['-convert', 'json', '-o', '-', scratch]);
  assert.equal(convert.status, 0, convert.stdout + convert.stderr);
  assert.equal(JSON.parse(convert.stdout).EnvironmentVariables.PATH, expected);

  // And the specific ordering the fix is about: Homebrew's arm64 prefix comes before
  // /usr/local/bin, so `zstd` resolves (arm64 Homebrew) rather than silently hitting an
  // Intel-prefix miss or falling through to nothing.
  const rendered = run.stdout.match(/<key>PATH<\/key>\s*<string>([^<]*)<\/string>/);
  assert.ok(rendered, 'rendered plist carries a PATH string');
  const homebrew = rendered[1].indexOf('/opt/homebrew/bin');
  const local = rendered[1].indexOf('/usr/local/bin');
  assert.notEqual(homebrew, -1, '/opt/homebrew/bin is in the rendered PATH');
  assert.ok(homebrew < local, `/opt/homebrew/bin must precede /usr/local/bin in ${rendered[1]}`);

  // The committed TEMPLATE is what the installer renders from: pin it too, so the
  // check above cannot be satisfied by an installer-side concatenation instead.
  assert.ok(fs.readFileSync(world.template, 'utf8').includes(`<string>${NIGHTLY_PATH}</string>`),
    'template PATH line is the pinned string');
  assert.equal(fs.existsSync(world.marker), false, 'launchctl must never be invoked by --print');
});

test('--print resolves @ROOT@ from the checkout, not from the caller cwd', DARWIN_ONLY, (t) => {
  const world = fixture(t);
  // cwd is a directory outside the checkout: a `pwd`-derived ROOT would render the
  // scratch dir as WorkingDirectory and fail the contract check.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-install-cwd-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const run = runInstaller(world, ['--print'], { cwd: elsewhere });
  assert.equal(run.status, 0, run.stderr);
  // renderedProblems pins WorkingDirectory and ProgramArguments to the fixture
  // checkout; the cwd must not appear anywhere in the rendered plist.
  assert.deepEqual(renderedProblems(run.stdout, { home: world.home, root: world.repo }), []);
  assert.doesNotMatch(run.stdout, new RegExp(fs.realpathSync(elsewhere).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('--no-load installs the plist and log dir, never calls launchctl, and is byte-identical on rerun', DARWIN_ONLY, (t) => {
  const world = fixture(t);

  const first = runInstaller(world, ['--no-load']);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.existsSync(world.installed), 'installed plist should exist');
  assert.equal(fs.statSync(world.installed).mode & 0o777, 0o644, 'installed plist mode should be 644');
  assert.ok(fs.statSync(world.logDir).isDirectory(), 'log dir should exist');
  assert.equal(fs.existsSync(world.marker), false, 'launchctl must never be invoked with --no-load');
  assert.equal(fs.existsSync(world.stubDir) && fs.existsSync(path.join(world.stubDir, 'launchctl')), true, 'stub launchctl is on PATH');

  const installedText = fs.readFileSync(world.installed, 'utf8');
  assert.deepEqual(renderedProblems(installedText, { home: world.home, root: world.repo }), []);
  assert.doesNotMatch(installedText, /@[A-Z_]+@/);
  const firstSha = sha256(world.installed);
  const firstBytes = fs.readFileSync(world.installed);

  const second = runInstaller(world, ['--no-load']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(sha256(world.installed), firstSha, 'second install must be byte-identical');
  assert.ok(fs.readFileSync(world.installed).equals(firstBytes), 'second install must be byte-identical');
  assert.equal(fs.existsSync(world.marker), false);
});

test('the PATH stub launchctl fails loudly and records its call', (t) => {
  // Guard-test: without this, the "launchctl was never called" assertion above could
  // pass because the stub is unreachable rather than because nothing calls launchctl.
  const world = fixture(t);
  const stub = spawnSync('bash', ['-c', 'launchctl bootout gui/501/probe'], {
    encoding: 'utf8',
    env: sanitizedGitEnv({ ...process.env, PATH: `${world.stubDir}:${process.env.PATH}` }),
  });
  assert.equal(stub.status, 99);
  assert.equal(fs.readFileSync(world.marker, 'utf8').trim(), 'bootout gui/501/probe');
});

test('installer load path: launchctl is touched for this one label only, in the documented order', DARWIN_ONLY, (t) => {
  const world = fixture(t, { launchctlExit: 0 });
  const run = runInstaller(world, []);
  assert.equal(run.status, 0, run.stderr);
  const uid = process.getuid();
  const calls = fs.readFileSync(world.marker, 'utf8').trim().split('\n');
  assert.deepEqual(calls, [
    `enable gui/${uid}/${LABEL}`,
    `bootout gui/${uid}/${LABEL}`,
    `bootstrap gui/${uid} ${world.installed}`,
    `print gui/${uid}/${LABEL}`,
  ]);
  // Root CLAUDE.md: com.ctm.*/com.memda.* name the live primary jobs; this installer
  // may never name one.
  for (const call of calls) assert.doesNotMatch(call, /com\.(ctm|memda)\./);
});

test('installer load path: a launchctl print failure exits nonzero', DARWIN_ONLY, (t) => {
  const world = fixture(t, { launchctlExit: 0, launchctlPrintFails: true });
  const run = runInstaller(world, []);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /did not load/);
});

test('render: a HOME containing XML/sed metacharacters still yields a valid plist', DARWIN_ONLY, (t) => {
  // `&`, `|`, `<` and spaces are all legal in a macOS path; the renderer must escape
  // them for XML and for sed rather than emit a broken plist (or silently truncate).
  const world = fixture(t);
  const home = path.join(world.world, 'home & | <weird>');
  fs.mkdirSync(home);
  const run = runInstaller(world, ['--no-load'], { home });
  assert.equal(run.status, 0, run.stderr);
  const installed = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  assert.ok(fs.existsSync(installed));
  assert.deepEqual(renderedProblems(fs.readFileSync(installed, 'utf8'), { home, root: world.repo }), []);
  assert.equal(fs.existsSync(world.marker), false);
});

test('the installer refuses com.memda.*, com.ctm.* and any other label, writing nothing', (t) => {
  const world = fixture(t);
  for (const label of ['com.memda.server', 'com.ctm.x', 'other.x', 'local.ctm-memda-nightly-gate-2']) {
    const home = path.join(world.world, `home-${label}`);
    fs.mkdirSync(home);
    const run = runInstaller(world, ['--label', label, '--no-load'], { home });
    assert.notEqual(run.status, 0, `label ${label} must be refused`);
    assert.match(run.stderr, /refusing label/);
    assert.deepEqual(fs.readdirSync(home), [], `label ${label} must write nothing`);
  }
  assert.equal(fs.existsSync(world.marker), false);
});

test('an explicit --label for the fixed nightly label is accepted', DARWIN_ONLY, (t) => {
  const world = fixture(t);
  const run = runInstaller(world, ['--label', LABEL, '--no-load']);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.existsSync(world.installed));
});

test('meta: a template regaining StartCalendarInterval, or hard-coding an owner home path, fails the checks', DARWIN_ONLY, (t) => {
  const world = fixture(t);
  const original = fs.readFileSync(world.template, 'utf8');

  // Baseline: the fixture template is clean under both checks.
  assert.deepEqual(templateProblems(original), []);
  const clean = runInstaller(world, ['--print']);
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(renderedProblems(clean.stdout, { home: world.home, root: world.repo }), []);

  // (a) StartCalendarInterval returns.
  fs.writeFileSync(world.template, original.replace(
    '  <key>Nice</key>',
    '  <key>StartCalendarInterval</key>\n  <dict>\n    <key>Hour</key>\n    <integer>3</integer>\n    <key>Minute</key>\n    <integer>30</integer>\n  </dict>\n\n  <key>Nice</key>',
  ));
  const withCalendar = runInstaller(world, ['--print']);
  assert.equal(withCalendar.status, 0, withCalendar.stderr);
  const calendarProblems = renderedProblems(withCalendar.stdout, { home: world.home, root: world.repo });
  assert.ok(calendarProblems.some((problem) => problem.includes('StartCalendarInterval')), calendarProblems.join('; '));

  // (b) a hard-coded owner home path is substituted for the log path.
  const hardCoded = original.replace('@HOME@/Library/Logs/ctm-memda-nightly/launchd.out.log', OWNER_HOME_PATH);
  assert.notEqual(hardCoded, original, 'the owner-home-path mutation must apply');
  fs.writeFileSync(world.template, hardCoded);
  assert.ok(templateProblems(hardCoded).some((problem) => problem.includes('owner home path')), 'templateProblems must report the hard-coded path');
  const renderHardCoded = runInstaller(world, ['--print']);
  assert.equal(renderHardCoded.status, 0, renderHardCoded.stderr);
  const hardCodedProblems = renderedProblems(renderHardCoded.stdout, { home: world.home, root: world.repo });
  assert.ok(hardCodedProblems.some((problem) => problem.includes('StandardOutPath')), hardCodedProblems.join('; '));

  // (c) RunAtLoad true -> false.
  fs.writeFileSync(world.template, original.replace('<key>RunAtLoad</key>\n  <true/>', '<key>RunAtLoad</key>\n  <false/>'));
  const noRunAtLoad = runInstaller(world, ['--print']);
  assert.equal(noRunAtLoad.status, 0, noRunAtLoad.stderr);
  const runAtLoadProblems = renderedProblems(noRunAtLoad.stdout, { home: world.home, root: world.repo });
  assert.ok(runAtLoadProblems.some((problem) => problem.includes('RunAtLoad')), runAtLoadProblems.join('; '));
});

test('an unrenderable placeholder is refused, not installed', DARWIN_ONLY, (t) => {
  // The installer lints and greps the rendered output before installing; a template
  // that gains a new placeholder must not reach ~/Library/LaunchAgents half-rendered.
  const world = fixture(t);
  fs.writeFileSync(world.template, fs.readFileSync(world.template, 'utf8')
    .replace('@BIN_DIR@/nightly-schedule.js', '@BIN_DIR@/@UNRENDERED@.js'));
  const run = runInstaller(world, ['--no-load']);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /unrendered @PLACEHOLDER@/);
  assert.equal(fs.existsSync(world.installed), false);
});

// --- Linux: the systemd user timer path (the nightly Linux-host portability contract) ---

test('linux: --print renders the tick service and its 30-minute timer, touching nothing', LINUX_ONLY, (t) => {
  const world = fixture(t);
  const result = runInstaller(world, ['--print']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`ExecStart="${FIXTURE_NODE}" "${world.binDir}/nightly-schedule.js" tick`), result.stdout);
  assert.match(result.stdout, /^OnUnitActiveSec=30min$/m);
  assert.match(result.stdout, /^Unit=local\.ctm-memda-nightly-gate\.service$/m);
  assert.doesNotMatch(result.stdout, /@[A-Z_]+@/);
  assert.equal(fs.existsSync(world.unitDir), false, '--print writes nothing');
  assert.equal(fs.existsSync(world.systemctlMarker), false, '--print never calls systemctl');
});

test('linux: --no-load installs both units 0644, never calls systemctl, and is byte-identical on rerun', LINUX_ONLY, (t) => {
  const world = fixture(t);
  const first = runInstaller(world, ['--no-load']);
  assert.equal(first.status, 0, first.stderr);
  const files = ['service', 'timer'].map((suffix) => path.join(world.unitDir, `${LABEL}.${suffix}`));
  const digests = files.map((file) => { assert.equal(fs.statSync(file).mode & 0o777, 0o644); return sha256(file); });
  assert.equal(runInstaller(world, ['--no-load']).status, 0);
  assert.deepEqual(files.map(sha256), digests);
  assert.equal(fs.existsSync(world.systemctlMarker), false);
});

test('linux: the load path is daemon-reload, enable --now <label>.timer, is-active -- for this label only', LINUX_ONLY, (t) => {
  const world = fixture(t, { systemctlExit: 0 });
  const result = runInstaller(world, []);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(world.systemctlMarker, 'utf8').trim().split('\n'), [
    '--user daemon-reload',
    `--user enable --now ${LABEL}.timer`,
    `--user is-active --quiet ${LABEL}.timer`,
  ]);
  assert.equal(fs.existsSync(world.marker), false, 'launchctl is never called on Linux');
});

test('linux: a timer that does not become active exits nonzero', LINUX_ONLY, (t) => {
  const world = fixture(t, { systemctlExit: 0, isActiveFails: true });
  const result = runInstaller(world, []);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not load/);
});

// --- --dry-run: the unit and the script it executes must agree (no install, no run) ---------
//
// These four run on BOTH platforms (no platform-skips entry needed): the renderer's own platform is
// the host's, and `--platform` covers the other one explicitly.

const HOST_RENDERER = process.platform === 'linux' ? 'linux' : 'darwin';
const OTHER_RENDERER = HOST_RENDERER === 'linux' ? 'darwin' : 'linux';

test('dry-run: --dry-run renders the unit AND proves the script it executes exists', (t) => {
  const world = fixture(t);
  const result = runInstaller(world, ['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  // stdout carries the unit exactly as --print renders it; the verdict is on stderr.
  if (HOST_RENDERER === 'linux') {
    assert.ok(result.stdout.includes(`ExecStart="${FIXTURE_NODE}" "${world.nightlySchedule}" tick`), result.stdout);
  } else {
    assert.ok(result.stdout.includes(`<string>${world.nightlySchedule}</string>`), result.stdout);
  }
  assert.match(result.stderr, new RegExp(`--dry-run: ${HOST_RENDERER} unit executes .*nightly-schedule\\.js \\(exists\\)`));
  assert.equal(fs.existsSync(world.unitDir), false, '--dry-run writes nothing');
  assert.equal(fs.existsSync(path.join(world.home, 'Library')), false, '--dry-run writes nothing');
  assert.equal(fs.existsSync(world.systemctlMarker), false, '--dry-run never calls systemctl');
  assert.equal(fs.existsSync(world.marker), false, '--dry-run never calls launchctl');
});

test('dry-run: a rendered unit whose executed script is absent exits 1 and names the path', (t) => {
  const world = fixture(t);
  fs.rmSync(world.nightlySchedule);
  const result = runInstaller(world, ['--dry-run']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, new RegExp(`--dry-run: the rendered ${HOST_RENDERER} unit executes .*nightly-schedule\\.js, which does not exist`));
  assert.equal(fs.existsSync(world.unitDir), false, 'a failed dry run still writes nothing');
  assert.equal(fs.existsSync(world.marker), false);
});

test('dry-run: --platform renders the OTHER platform unit and verifies its executed script too', (t) => {
  // The exported tree's contributors can never produce the other platform's unit natively;
  // --platform exists so its rendered path can still be proved to exist.
  const world = fixture(t);
  const result = runInstaller(world, ['--dry-run', '--platform', OTHER_RENDERER]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, new RegExp(`--dry-run: ${OTHER_RENDERER} unit executes .*nightly-schedule\\.js \\(exists\\)`));
  if (OTHER_RENDERER === 'linux') {
    assert.ok(result.stdout.includes(`ExecStart="${FIXTURE_NODE}" "${world.nightlySchedule}" tick`), result.stdout);
  } else {
    assert.match(result.stdout, /<key>Label<\/key>/);
    assert.ok(result.stdout.includes(`<string>${world.nightlySchedule}</string>`), result.stdout);
  }
  assert.equal(fs.existsSync(world.unitDir), false, '--dry-run writes nothing');
  assert.equal(fs.existsSync(path.join(world.home, 'Library')), false, '--dry-run writes nothing');
});

test('dry-run: --platform renders only (never installs), and an unknown platform is refused', (t) => {
  const world = fixture(t);
  const install = runInstaller(world, ['--platform', OTHER_RENDERER, '--no-load']);
  assert.equal(install.status, 2, install.stdout + install.stderr);
  assert.match(install.stderr, /renders only; it cannot install on this host/);
  const bogus = runInstaller(world, ['--print', '--platform', 'plan9']);
  assert.equal(bogus.status, 2, bogus.stdout + bogus.stderr);
  assert.match(bogus.stderr, /--platform must be darwin or linux/);
  assert.equal(fs.existsSync(path.join(world.home, 'Library')), false);
  assert.equal(fs.existsSync(world.unitDir), false);
});

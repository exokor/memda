'use strict';

// Tests for tools/deploy-box.sh box-hygiene guards:
//   * the dependency install is FROZEN (`npm ci`), so a deploy no longer
//     rewrites packages/ctm/package-lock.json on the box and leaves
//     the checkout dirty;
//   * a box checkout carrying TRACKED edits refuses the deploy (exit 4)
//     before the push and the `git reset --hard` can discard them;
//   * every target is injected through the environment under its canonical
//     BOX_* name, and the script carries no owner-path default — so nothing
//     here names an owner host, user or path.
//
// Every external command (ssh) is stubbed by a temp dir placed first on PATH;
// no test opens a real ssh connection or touches a real box host.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const { binScript } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
// The repo's entry-script directory is `tools/` here and `tools/` in the memda-oss
// export, so its NAME comes from the tree's own resolver (tools/repo-root-join-lint.js)
// rather than from a literal this file would have to keep in step.
const DEPLOY = binScript('deploy-box.sh', __dirname, { root: REPO_ROOT });

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStub(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -u\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The remote URL and ssh target are RFC 5737 / fictional placeholders: no owner
// host, user or path appears in this file.
const REMOTE = 'tester@192.0.2.10:src/project';
const IDLE = '{"sessions":[]}';

// The canonical injection: one BOX_* value per target the script resolves.
const BOX_ENV = {
  BOX_REMOTE: 'box',
  BOX_SSH: 'tester@192.0.2.10',
  BOX_REPO: 'src/project',
  BOX_PORT: '3456',
  BOX_SERVICE: 'ctm.service',
};

// The five canonical targets the config row must carry.
const CANONICAL_TARGETS = {
  BOX_REMOTE: BOX_ENV.BOX_REMOTE,
  BOX_SSH: BOX_ENV.BOX_SSH,
  BOX_REPO: BOX_ENV.BOX_REPO,
  BOX_PORT: BOX_ENV.BOX_PORT,
  BOX_SERVICE: BOX_ENV.BOX_SERVICE,
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The resolved-target surface `--dry-run` prints: ONE `config:` row naming all
// five BOX_* values. Every resolved-target assertion belongs on THAT row — the
// rest of the plan is diagnostics (the local ref's own short SHA, the ssh
// commands), and a random hex SHA is not a target value.
function resolvedConfigRow(stdout) {
  const row = stdout.match(/^\s*config: .*$/m);
  assert.ok(row, '--dry-run must print a `config:` row naming the resolved targets');
  return row[0];
}

// The resolved row carries every canonical BOX_* value.
function assertCanonicalConfigRow(stdout, expected = CANONICAL_TARGETS) {
  const row = resolvedConfigRow(stdout);
  for (const [name, value] of Object.entries(expected)) {
    assert.match(
      row,
      new RegExp(`${name}=${escapeRegExp(value)}(?=\\s|$)`),
      `${name} must resolve to ${value} in the config row (row: ${row.trim()})`,
    );
  }
  return row;
}

// The install command is frozen. `npm install` rewrites the lock on
// the box's npm 11.6.2; `npm ci` never writes package.json or the lock.
test('deploy-box.sh installs with npm ci exactly three times and never npm install', () => {
  const text = fs.readFileSync(DEPLOY, 'utf8');
  assert.doesNotMatch(text, /npm install/);
  assert.equal(
    (text.match(/npm ci --no-audit --no-fund/g) || []).length,
    3,
    'root + packages/*',
  );
  assert.match(text, /\(cd packages\/ctm && npm ci --no-audit --no-fund\)/);
  assert.match(text, /\(cd packages\/agent && npm ci --no-audit --no-fund\)/);
});

// The script is publishable to memda-oss. No owner path may be a default,
// every target is the canonical BOX_* name, and the operator-facing labels read
// "Box".
test('no owner-path default, BOX_* targets, Box labels', () => {
  const text = fs.readFileSync(DEPLOY, 'utf8');
  assert.doesNotMatch(text, /~\/src\/project/, 'the box repo must not default to an owner path');

  for (const name of ['BOX_REMOTE', 'BOX_SSH', 'BOX_REPO', 'BOX_PORT', 'BOX_SERVICE']) {
    assert.match(
      text,
      new RegExp(`${name}="\\$\\{${name}:-`),
      `${name} must be resolved from its own environment value`,
    );
  }

  assert.match(text, /Box host/);
});

// Static ordering: the guard must be reached before the push/reset
// pair so a dirty tree can never be clobbered.
test('the dirty-checkout guard precedes receive.denyCurrentBranch, push and reset', () => {
  const text = fs.readFileSync(DEPLOY, 'utf8');
  const guardAt = text.indexOf("ssh_repo 'git status --porcelain --untracked-files=no'");
  const configAt = text.indexOf('receive.denyCurrentBranch ignore');
  const pushAt = text.indexOf('git push "$BOX_REMOTE" "$REF:main"');
  const resetAt = text.indexOf('git reset --hard $NEW_SHA');

  assert.notEqual(guardAt, -1, 'guard line must exist');
  assert.notEqual(configAt, -1, 'config line must exist');
  assert.notEqual(pushAt, -1, 'push line must exist');
  assert.notEqual(resetAt, -1, 'reset line must exist');
  assert.ok(guardAt < configAt, 'guard must run before receive.denyCurrentBranch');
  assert.ok(guardAt < pushAt, 'guard must run before the push');
  assert.ok(guardAt < resetAt, 'guard must run before the reset');
});

// Run deploy-box.sh --dry-run in a throwaway repo whose remotes are `remotes`
// (name -> URL), with an ssh stub that answers the guard's `git status`, HEAD and
// /api/stream/status. `dirty` is the porcelain line the guard sees ('' = clean).
// Every target the script resolves is passed in through `env`.
//
// `shortSha`, when given, is the 12-hex display SHA the script's own
// `git rev-parse --short=12` reports: a real temp-repo hash is random hex, and
// those digits can accidentally spell an unrelated string a case asserts against,
// so a case that needs the collision names it instead of waiting for it.
function deployDryRun({ remotes = { box: REMOTE }, streamStatus, dirty = '', env = {}, shortSha }) {
  if (shortSha !== undefined) {
    assert.match(shortSha, /^[0-9a-f]{12}$/, 'shortSha fixture must be 12 lowercase hex characters');
  }
  const repo = makeTempDir('deploy-box-repo-');
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Test User', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
  for (const [name, url] of Object.entries(remotes)) git('remote', 'add', name, url);

  const stubDir = makeTempDir('deploy-box-stub-');
  const statusFile = path.join(stubDir, 'stream-status.json');
  fs.writeFileSync(statusFile, streamStatus);
  // Only `git rev-parse --short=12` is stubbed (the display SHA); every other
  // invocation is delegated to the REAL git through the original PATH, so the
  // temp repo, its remotes and the script's own git plumbing stay real.
  if (shortSha !== undefined) {
    writeStub(stubDir, 'git', [
      'case "$*" in',
      `  "rev-parse --short=12 "*) printf '%s\\n' ${shortSha} ;;`,
      '  *) PATH="$DEPLOY_TEST_GIT_PATH" exec git "$@" ;;',
      'esac',
    ].join('\n'));
  }
  writeStub(stubDir, 'ssh', [
    'printf "%s\\n" "$@" >> "$(dirname "$0")/ssh.log"',
    'case "$*" in',
    `  *"git status --porcelain"*) ${dirty ? `printf '%s\\n' ${JSON.stringify(dirty)}` : 'true'} ;;`,
    '  *"git rev-parse HEAD"*) echo 0123456789abcdef0123456789abcdef01234567 ;;',
    `  *stream/status*) cat ${JSON.stringify(statusFile)} ;;`,
    'esac',
    'exit 0',
  ].join('\n'));

  const result = spawnSync('bash', [DEPLOY, '--dry-run'], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...BOX_ENV,
      ...env,
      // The stub git's own escape hatch: the unstubbed PATH it delegates to.
      ...(shortSha === undefined ? {} : { DEPLOY_TEST_GIT_PATH: process.env.PATH }),
      PATH: `${stubDir}:${process.env.PATH}`,
    },
  });
  const sshLog = fs.existsSync(path.join(stubDir, 'ssh.log'))
    ? fs.readFileSync(path.join(stubDir, 'ssh.log'), 'utf8')
    : '';
  return { ...result, sshLog };
}

// Behavior. A tracked edit refuses the deploy with exit 4 and the
// offending path on stderr — and the sync step never runs.
test('a box checkout with tracked edits refuses the deploy with exit 4', () => {
  const dirtyPath = ['packages', 'ctm', 'package-lock.json'].join('/');
  const run = deployDryRun({ streamStatus: IDLE, dirty: ` M ${dirtyPath}` });

  assert.equal(run.status, 4, run.stderr);
  assert.match(run.stderr, new RegExp(dirtyPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(run.stderr, /tracked edits/);
  assert.doesNotMatch(run.sshLog, /receive\.denyCurrentBranch/, 'the sync step must not run');
  assert.doesNotMatch(run.stdout, /git push/, 'the plan must not be reached');
});

test('a clean checkout still dry-runs to exit 0', () => {
  const run = deployDryRun({ streamStatus: IDLE });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /tracked edits/);
  assert.match(run.stdout, /Dry run — planned actions/);
});

// The dry run names the whole BOX_* surface it resolved, and the labels
// the operator reads say "Box".
test('--dry-run prints the resolved BOX_* configuration and Box labels', () => {
  const run = deployDryRun({ streamStatus: IDLE });
  assert.equal(run.status, 0, run.stderr);

  assertCanonicalConfigRow(run.stdout);
  assert.match(run.stdout, /^Box host +: tester@192\.0\.2\.10$/m);
  assert.match(run.stdout, /^Box repo +: src\/project \(branch main\)$/m);
});

// With no injected target the ssh host and repo come from the remote URL
// path — the script carries no owner-path default to fall back on.
test('BOX_SSH and BOX_REPO default to the remote URL, not an owner path', () => {
  const run = deployDryRun({
    remotes: { box: 'tester@192.0.2.30:srv/app' },
    streamStatus: IDLE,
    env: { BOX_SSH: '', BOX_REPO: '' },
  });
  assert.equal(run.status, 0, run.stderr);

  assert.match(run.stdout, /^Box host +: tester@192\.0\.2\.30$/m);
  assert.match(run.stdout, /^Box repo +: srv\/app \(branch main\)$/m);
  assert.doesNotMatch(run.stdout, /~\/src\/project/);
});

// A remote URL with no path proves nothing, so the script asks for
// BOX_REPO instead of quietly using an owner path.
test('a remote with no path is refused with a BOX_REPO message', () => {
  const run = deployDryRun({
    remotes: { box: 'ssh://tester@192.0.2.30' },
    streamStatus: IDLE,
    env: { BOX_SSH: '', BOX_REPO: '' },
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /no box repo: set BOX_REPO/);
});

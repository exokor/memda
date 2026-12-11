'use strict';

// For
// packages/shared/sandbox-cli-env.js.
//
// No test here runs the real `gh`, `claude` or `codex`: every executable is a script in a
// fs.mkdtempSync dir removed in after().
//
// NOTE (reported to the lead, not fixed here): this file spawns child processes, so
// tools/tier-placement-lint.js classifies tests/ files that spawn as integration; the unit-tier
// placement for this file needs either a tests-integration/ move or a
// lint/test-tier-baseline.json entry -- both outside this change's owned files.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Resolve `gh` through env.PATH exactly as a CLI child would. A bare spawnSync('gh') is refused
// by the hermetic launch guard armed in this test process (`gh` is one of its aliases);
// `/usr/bin/env /bin/sh -c` keeps the PATH lookup under test while the only `gh` binaries that can
// be found are this file's fake and the sandbox shim -- never a real installed gh.
function spawnGhByPathName(args, env) {
  return spawnSync('/usr/bin/env', ['/bin/sh', '-c', 'exec gh "$@"', 'sh', ...args], { env, encoding: 'utf8' });
}

const {
  SHIM_DIR,
  CREDENTIAL_ENV_KEYS,
  sandboxGuardEnabled,
  sandboxPath,
  buildSandboxCliEnv,
} = require('@memda/shared/sandbox-cli-env');
const { buildGithubSessionEnv } = require('@memda/shared/github-session-env');
const { resolveGithubPaths } = require('@memda/shared/github-paths');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');

const tempDirs = [];

function mktemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// A stand-in for the real `gh`: if it is ever reached it drops a marker file and prints a token.
// The marker uses a redirection (a shell builtin) rather than `touch`, because a guard-off PATH
// contains only the fixture dir -- no /usr/bin to find `touch` in.
function writeFakeGh(dir, marker) {
  const file = path.join(dir, 'gh');
  fs.writeFileSync(file, `#!/bin/sh\n: > '${marker}'\necho 'gho_fake_sandbox_token'\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// PATH is rebuilt from the allow-list, shim dir first
// ---------------------------------------------------------------------------

test('sandboxPath() puts SHIM_DIR first, drops plugin dirs and duplicates', () => {
  const pluginDir = '/Users/example-x/.claude/plugins/cache/y/bin';
  const value = sandboxPath({
    prepend: [pluginDir, '/tmp/extra-bin'],
    keep: ['/opt/homebrew/bin', pluginDir, '/opt/homebrew/bin', '', pluginDir],
    realHome: '/Users/example-x',
  });

  const entries = value.split(path.delimiter);
  assert.equal(entries[0], SHIM_DIR, 'the shim dir must be PATH entry 1');
  assert.equal(entries.filter((entry) => entry.includes('/.claude/plugins/')).length, 0);
  assert.equal(new Set(entries).size, entries.length, 'no duplicates');
  assert.equal(entries.filter((entry) => entry === '/opt/homebrew/bin').length, 1);
  assert.ok(entries.includes('/tmp/extra-bin'));
  assert.equal(entries[entries.length - 1], '/sbin');
});

test('sandboxPath() default tail is the system dirs and drops empty entries', () => {
  const entries = sandboxPath({ keep: ['/opt/homebrew/bin', ''] }).split(path.delimiter);
  assert.deepEqual(entries.slice(-4), ['/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  assert.ok(entries.includes('/opt/homebrew/bin'));
  assert.equal(entries.filter((entry) => entry === '').length, 0);
});

test('sandboxPath() never reads the inherited PATH', () => {
  // The plugin cache bin that led to the incident is PATH entry 1 of an agent shell; a rebuilt
  // PATH cannot contain it even when the caller's env does.
  const inherited = process.env.PATH || '';
  const entries = sandboxPath({ keep: ['/opt/homebrew/bin'] }).split(path.delimiter);
  for (const entry of inherited.split(path.delimiter).filter((dir) => dir && dir.includes('/.claude/plugins/'))) {
    assert.ok(!entries.includes(entry), `${entry} must not survive the rebuild`);
  }
  assert.ok(entries.includes(SHIM_DIR));
});

// ---------------------------------------------------------------------------
// The shim shadows gh, exits 97, logs one JSONL line
// ---------------------------------------------------------------------------

test('buildSandboxCliEnv shadows gh with the fail-closed shim and never reaches the inherited gh', () => {
  const home = mktemp('ctm-sandbox-home-');
  const fakeBin = mktemp('ctm-fake-path-');
  const marker = path.join(fakeBin, 'fake-gh-ran');
  writeFakeGh(fakeBin, marker);

  const env = buildSandboxCliEnv({
    baseEnv: {
      HOME: home,
      PATH: fakeBin,
      GH_TOKEN: 'gho_leaked',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-' + 'oat01-leaked',
      CTM_KEEP_ME: '1',
    },
  });

  assert.equal(env.PATH.split(path.delimiter)[0], SHIM_DIR);
  assert.ok(!env.PATH.split(path.delimiter).includes(fakeBin), 'the inherited PATH dir is not carried over');
  for (const key of CREDENTIAL_ENV_KEYS) assert.equal(env[key], undefined, `${key} must be deleted`);
  assert.equal(env.CTM_KEEP_ME, '1', 'unrelated base env vars are preserved');

  const result = spawnGhByPathName(['auth', 'token'], env);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 97, 'the shim exits 97');
  assert.match(result.stderr, /sandbox-cli: gh is disabled in sandboxed runs/);
  assert.equal(fs.existsSync(marker), false, 'the inherited fake gh must never be reached');

  const logLines = fs.readFileSync(env.CTM_SANDBOX_TRIPWIRE_LOG, 'utf8').trim().split('\n');
  assert.equal(logLines.length, 1);
  const record = JSON.parse(logLines[0]);
  assert.equal(record.shim, 'gh');
  assert.match(record.argv, /auth token/);
  assert.ok(Number(record.pid) > 0);
});

test('the env knobs and the gh-disabled state dir are set', () => {
  const home = mktemp('ctm-sandbox-home-');
  const env = buildSandboxCliEnv({ baseEnv: { HOME: home, PATH: '/nonexistent' } });

  assert.equal(env.GH_PROMPT_DISABLED, '1');
  assert.equal(env.GH_NO_UPDATE_NOTIFIER, '1');
  assert.equal(env.GH_BROWSER, path.join(SHIM_DIR, 'open'));
  assert.equal(env.BROWSER, path.join(SHIM_DIR, 'open'));
  assert.equal(env.GH_CONFIG_DIR, path.join(home, 'gh-disabled'));
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_ASKPASS, '');
  assert.equal(env.SSH_ASKPASS_REQUIRE, 'never');
  assert.equal(env.GCM_INTERACTIVE, 'never');
  assert.equal(env.CTM_SANDBOX_TRIPWIRE_LOG, path.join(home, 'sandbox-tripwire.jsonl'));
  assert.equal(fs.existsSync(env.GH_CONFIG_DIR), false, 'GH_CONFIG_DIR is never created: no dir means no gh credentials');
});

test('an existing CTM_SANDBOX_TRIPWIRE_LOG is never overwritten', () => {
  const home = mktemp('ctm-sandbox-home-');
  const explicit = path.join(home, 'explicit-tripwire.jsonl');
  const env = buildSandboxCliEnv({ baseEnv: { HOME: home, PATH: '/nonexistent', CTM_SANDBOX_TRIPWIRE_LOG: explicit } });
  assert.equal(env.CTM_SANDBOX_TRIPWIRE_LOG, explicit);
});

test('the open/xdg-open shims exit 97 and record their own name', () => {
  const home = mktemp('ctm-sandbox-home-');
  const env = buildSandboxCliEnv({ baseEnv: { HOME: home, PATH: '/nonexistent' } });

  for (const name of ['open', 'xdg-open']) {
    const result = spawnSync(name, ['https://github.com/login/device'], { env, encoding: 'utf8' });
    assert.equal(result.status, 97, `${name} exits 97`);
    assert.match(result.stderr, new RegExp(`sandbox-cli: ${name} is disabled in sandboxed runs`));
  }
  const records = fs.readFileSync(env.CTM_SANDBOX_TRIPWIRE_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records.map((record) => record.shim), ['open', 'xdg-open']);
});

// ---------------------------------------------------------------------------
// Negative control: with the guard off the inherited gh IS reached
// ---------------------------------------------------------------------------

test('sandboxGuardEnabled() is default-ON and only CTM_SANDBOX_CLI_GUARD=0 disarms it', () => {
  assert.equal(sandboxGuardEnabled({}), true);
  assert.equal(sandboxGuardEnabled({ CTM_SANDBOX_CLI_GUARD: '1' }), true);
  assert.equal(sandboxGuardEnabled({ CTM_SANDBOX_CLI_GUARD: 'true' }), true);
  assert.equal(sandboxGuardEnabled({ CTM_SANDBOX_CLI_GUARD: '0' }), false);
});

test('with the guard off buildSandboxCliEnv returns baseEnv unchanged and the fake gh on the inherited PATH runs', () => {
  const home = mktemp('ctm-sandbox-home-');
  const fakeBin = mktemp('ctm-fake-path-');
  const marker = path.join(fakeBin, 'fake-gh-ran');
  writeFakeGh(fakeBin, marker);

  const baseEnv = {
    HOME: home,
    PATH: fakeBin,
    CTM_SANDBOX_CLI_GUARD: '0',
    GH_TOKEN: 'gho_kept',
  };
  const env = buildSandboxCliEnv({ baseEnv });

  assert.deepEqual(env, baseEnv, 'the guard-off env is the base env, unchanged');
  assert.notEqual(env, baseEnv, 'a copy is still returned, never the caller object');
  assert.equal(fs.existsSync(path.join(home, 'gh-disabled')), false, 'the guard-off path creates nothing');

  const result = spawnGhByPathName(['auth', 'token'], env);
  assert.equal(result.status, 0, 'the negative control proves the shim is what stops the gh call');
  assert.match(result.stdout, /gho_fake_sandbox_token/);
  assert.equal(fs.existsSync(marker), true, 'with the guard off the inherited gh IS reached');
});

// ---------------------------------------------------------------------------
// A sandboxed child loses the managed GitHub binding, whatever a later step prepends to PATH.
//
// The child is a real /bin/sh process built from buildSandboxCliEnv; the only `gh`
// reachable is the fail-closed shim. No GitHub account, metadata file or credential
// is involved.
// ---------------------------------------------------------------------------

const MANAGED_PARENT_ENV = Object.freeze({
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'user.name',
  GIT_CONFIG_VALUE_0: 'Example User',
  GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
  GIT_CONFIG_VALUE_1: '',
  GIT_CONFIG_KEY_2: 'credential.https://github.com.username',
  GIT_CONFIG_VALUE_2: 'example-user',
  GIT_CONFIG_PARAMETERS: "'user.name=Someone'",
  MEMDA_GITHUB_ACCOUNT_ID: '11111111-2222-3333-4444-555555555555',
  MEMDA_GITHUB_OWNER_MACHINE_ID: 'machine-abc',
  MEMDA_GITHUB_BINDING_REVISION: '7',
});

test('a guarded child reports no managed selector and no github.com helper entry', () => {
  const home = mktemp('ctm-sandbox-home-');
  const appBin = mktemp('ctm-app-bin-');
  const marker = path.join(appBin, 'app-gh-ran');
  writeFakeGh(appBin, marker);

  const env = buildSandboxCliEnv({
    baseEnv: { HOME: home, PATH: '/usr/bin', ...MANAGED_PARENT_ENV },
    prepend: [appBin],
  });

  const script = [
    'printf "account=%s\\n" "${MEMDA_GITHUB_ACCOUNT_ID-<unset>}"',
    'printf "machine=%s\\n" "${MEMDA_GITHUB_OWNER_MACHINE_ID-<unset>}"',
    'printf "revision=%s\\n" "${MEMDA_GITHUB_BINDING_REVISION-<unset>}"',
    'printf "count=%s\\n" "${GIT_CONFIG_COUNT-<unset>}"',
    'printf "parameters=%s\\n" "${GIT_CONFIG_PARAMETERS-<unset>}"',
    'printf "key0=%s\\n" "${GIT_CONFIG_KEY_0-<unset>}"',
    'printf "value0=%s\\n" "${GIT_CONFIG_VALUE_0-<unset>}"',
    'command -v gh',
  ].join('\n');
  const result = spawnSync('/bin/sh', ['-c', script], { env, encoding: 'utf8' });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);

  const lines = result.stdout.trim().split('\n');
  assert.deepEqual(lines.slice(0, 7), [
    'account=<unset>',
    'machine=<unset>',
    'revision=<unset>',
    'count=1',
    'parameters=<unset>',
    'key0=user.name',
    'value0=Example User',
  ]);
  assert.equal(lines[7], path.join(SHIM_DIR, 'gh'), 'the shim dir is still PATH entry 1');
  assert.equal(fs.existsSync(marker), false, 'the prepended app bin gh is never reached');

  // The retained entry is the caller's own; the managed one is gone, not merely re-indexed.
  assert.equal(env.GIT_CONFIG_KEY_1, undefined);
  assert.equal(env.GIT_CONFIG_KEY_2, undefined);
});

test('an inherited multiline Git config value survives the session transport, read back by real git', () => {
  // Git accepts a multiline config value, so the session transport must preserve an embedded LF
  // exactly: the pure builder carries it, and this is the real `git config --get` that proves it.
  const home = mktemp('ctm-session-env-home-');
  const globalConfig = path.join(home, 'gitconfig');
  fs.writeFileSync(globalConfig, '');
  const multiline = 'line one\nline two\nline three';
  const env = buildGithubSessionEnv({
    baseEnv: {
      HOME: home,
      PATH: process.env.PATH || '/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'memda.multiline',
      GIT_CONFIG_VALUE_0: multiline,
    },
    selection: {
      accountId: '11111111-2222-3333-4444-555555555555',
      machineId: 'machine-abc',
      revision: 7,
      login: 'example-user',
    },
    // The launcher directory and helper name are production contract data (packages/shared/github-paths.js),
    // never a directory this test names itself.
    helperPath: resolveGithubPaths({ env: {}, homeDir: home }).credentialHelper,
  });

  const readBack = spawnSync('git', ['config', '--get', 'memda.multiline'], { env: sanitizedGitEnv(env), encoding: 'utf8' });
  assert.equal(readBack.error, undefined);
  assert.equal(readBack.status, 0, readBack.stderr);
  assert.equal(readBack.stdout, `${multiline}\n`, 'git prints the inherited value byte for byte');
});

test('a guarded child sees a malformed indexed transport cleared entirely, and unrelated env kept', () => {
  const home = mktemp('ctm-sandbox-home-');
  const env = buildSandboxCliEnv({
    baseEnv: {
      HOME: home,
      PATH: '/usr/bin',
      KEEP_ME: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Example User',
      GIT_CONFIG_KEY_bad: 'stray-key',
      'GIT_CONFIG_VALUE_-1': 'stray-value',
    },
  });

  for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_bad', 'GIT_CONFIG_VALUE_-1']) {
    assert.equal(env[key], undefined, `${key} must not reach the child`);
  }
  assert.equal(env.KEEP_ME, '1', 'unrelated env is retained');
  assert.equal(env.PATH.split(path.delimiter)[0], SHIM_DIR, 'the shim stays PATH entry 1');

  const script = 'printf "keep=%s\\n" "${KEEP_ME-<unset>}"; printf "count=%s\\n" "${GIT_CONFIG_COUNT-<unset>}"';
  const result = spawnSync('/bin/sh', ['-c', script], { env, encoding: 'utf8' });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'keep=1\ncount=<unset>\n');
});

// ---------------------------------------------------------------------------
// The LIVE probe-sandbox chain, moved here from the unit file (a later round)
// because it spawns the real `with-test-slots --max 1 -- node bounded.js -- bwrap
// …` chain and a real probe process, which is integration-tier work.
//
// The argv pin itself (argv shape, refusals, cleanup, the --clearenv variable set)
// stays a pure unit test in tests/lane-probe.test.js; nothing here is imported by
// it, and the unit file imports no child_process.
//
// Two skip reasons, both "prove it or say why": no working bwrap on this host, and
// the nested `with-test-slots` claim failing to admit a host slot on a saturated
// host (a saturated run logged `[test-suite] admission expired … usedCpu 15/15`).
// A real sandbox regression never looks like either: bwrap's own message ("Can't
// chdir", EROFS, a non-zero exit with no broker line) is what a broken pin
// produces, and it still fails here.
// ---------------------------------------------------------------------------

const { probeArgv } = require('../lib/lane-probe/sandbox');
const { REVIEW_SHELL_BWRAP_ARGS } = require('../lib/session-create/worker-launch-sandbox');

/** True when a plain bwrap read-only root + no-network run succeeds on this host. */
function bwrapAvailable() {
  const probe = spawnSync('bwrap', [...REVIEW_SHELL_BWRAP_ARGS], { timeout: 10_000, encoding: 'utf8' });
  if (probe.error) return { ok: false, reason: `bwrap did not start: ${probe.error.code || probe.error.message}` };
  if (probe.status !== 0) return { ok: false, reason: `bwrap probe exited ${probe.status}` };
  return { ok: true };
}

/** The reason the sandbox chain never reached bwrap on this host, or null when it really ran. */
function nestedRunnerAbort(result) {
  if (result.error && result.error.code === 'ETIMEDOUT') {
    return 'the nested slot broker did not admit inside the live-case budget';
  }
  const stderr = result.stderr || '';
  if (/\[test-suite\] admission expired|\[slot-broker\] waiting for a host slot/.test(stderr)) {
    return 'the nested slot broker could not admit a host slot';
  }
  return null;
}

describe('live: the probe sandbox chain', () => {
  test('runs a probe, refuses an escape, and leaks no caller env', async (t) => {
    const availability = bwrapAvailable();
    if (!availability.ok) {
      t.skip(`sandbox unavailable on this host: ${availability.reason}`);
      return;
    }
    // The live case spawns the chain with the CALLER's env — deliberately poisoned with the two
    // things the sandbox must not pass through: the test runner's `NODE_OPTIONS --require` guard
    // (which exits 75 inside a fresh PID namespace when the wrapper env reaches the probe) and a
    // credential-shaped variable. Nothing filters the environment: `--clearenv` is what closes it.
    const poisonedEnv = {
      ...process.env,
      NODE_OPTIONS: `--require=${path.join(__dirname, '..', 'tests', 'env-guard.js')}`,
      CTM_WORKER_TOKEN: 'secret-x',
    };
    const runProbe = async (script) => {
      const worktreeDir = path.join(mktemp('ctm-probe-live-'), 'worktree');
      fs.mkdirSync(worktreeDir, { recursive: true });
      const { argv, cleanup } = await probeArgv({
        worktreeDir,
        interpreter: 'node',
        script,
        privateTmpRoot: mktemp('ctm-probe-live-tmp-'),
        nodePath: process.execPath,
      });
      try {
        // Spawn EXACTLY like production: tools/fast-precommit.js's runCheck (the door's spawnBounded)
        // execs argv[0] with argv.slice(1), no shell. A test that supplied its own interpreter
        // (`spawnSync(process.execPath, argv, …)`) would mask a non-executable or misspelled argv[0] —
        // the earlier defect, where argv[0] was a bare `…/bin/with-test-slots.js` (mode 100644) and
        // every real probe died EACCES.
        // Bounded well inside the file's budget: an ETIMEDOUT here is a host-contention skip,
        // never a red file (the nested `with-test-slots --max 1` claim is the slow part).
        return spawnSync(argv[0], argv.slice(1), { timeout: 25_000, encoding: 'utf8', env: poisonedEnv });
      } finally {
        await cleanup();
      }
    };

    // The env-leak probe first: it fails loudly (exit 75 on the guard, or a printed token) if the
    // caller's environment ever reaches model-written code again.
    const envProbe = await runProbe("console.log(process.env.NODE_OPTIONS || '');\nconsole.log(process.env.CTM_WORKER_TOKEN || 'none');\n");
    const envAbort = nestedRunnerAbort(envProbe);
    if (envAbort) {
      t.skip(`nested runner chain, not the sandbox: ${envAbort}`);
      return;
    }
    assert.equal(envProbe.status, 0, `the env probe exits 0 under a poisoned caller env (stderr: ${envProbe.stderr})`);
    assert.equal(envProbe.stdout, '\nnone\n', 'the sandboxed child sees neither NODE_OPTIONS nor CTM_WORKER_TOKEN');

    const ok = await runProbe('console.log(1);\n');
    const okAbort = nestedRunnerAbort(ok);
    if (okAbort) {
      t.skip(`nested runner chain, not the sandbox: ${okAbort}`);
      return;
    }
    assert.equal(ok.status, 0, `a plain node probe exits 0 (stderr: ${ok.stderr})`);
    assert.equal(ok.stdout, '1\n', 'the probe ran inside the sandbox and printed 1');

    const escape = await runProbe("require('node:fs').writeFileSync('/probe-escape.txt', 'x');\n");
    const escapeAbort = nestedRunnerAbort(escape);
    if (escapeAbort) {
      t.skip(`nested runner chain, not the sandbox: ${escapeAbort}`);
      return;
    }
    assert.notEqual(escape.status, 0, 'a write outside the two binds is refused');
  });
});

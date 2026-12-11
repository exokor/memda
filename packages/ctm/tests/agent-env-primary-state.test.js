//
// Two guarantees for every CTM-launched agent process:
//   It is never told where live data is -- every PRIMARY_STATE_ENV key is deleted;
//   Any Node process it starts loads the live-data shield, so a marked directory cannot be
//        destroyed however that process was started.
//
// This file never touches the real ~/.memda. The shield path/home and the existence probe are
// always injected explicitly.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sanitizeInheritedAgentEnv,
  liveDataShieldPath,
  resolveLiveDataShieldPath,
  REPO_SHIELD_PATH,
  appendNodeRequire,
} = require('../lib/agent-presets');
const { PRIMARY_STATE_ENV } = require('@memda/shared/primary-state-env');
const githubLaunchContext = require('../lib/github-launch-context');

const INSTANCE_ID_FILENAME = 'instance-id.json';

// Mirrors the GitHub-launch fixtures in tests-integration/session-create-restore-seed-ordering.test.js.
const GH_MACHINE = 'MINTED-1';
const GH_A = '11111111-1111-4111-8111-111111111111';
const GH_HELPER = '/Users/x/.memda/bin/ctm-gh-credential';

function ghSelection(overrides = {}) {
  return {
    accountId: GH_A, machineId: GH_MACHINE, login: 'acme-a', revision: 7, source: 'machine',
    helperPath: GH_HELPER, binDir: '/Users/x/.memda/bin', ...overrides,
  };
}

function everyPrimaryStateKey() {
  const env = {};
  for (const key of PRIMARY_STATE_ENV) env[key] = `/live/${key.toLowerCase()}`;
  return env;
}

// ── the inherited env is sanitized ────────────────────────────────────────
for (const explicitWorkerAgent of [undefined, 'claude']) {
  test(`sanitizeInheritedAgentEnv removes every PRIMARY_STATE_ENV key (worker=${String(explicitWorkerAgent)})`, () => {
    const env = { ...everyPrimaryStateKey(), PATH: '/usr/bin', CTM_PORT: '3456' };
    const returned = sanitizeInheritedAgentEnv(env, explicitWorkerAgent, {
      shieldPath: null, exists: () => false,
    });
    assert.equal(returned, env, 'the caller env object is sanitized in place and returned');
    for (const key of PRIMARY_STATE_ENV) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(env, key), false,
        `${key} must not reach an agent process`,
      );
    }
    assert.equal(env.PATH, '/usr/bin', 'unrelated env survives');
    assert.equal(env.CTM_PORT, '3456', 'unrelated env survives');
  });
}

test('the shared PRIMARY_STATE_ENV list still carries the eight live-state keys', () => {
  assert.deepEqual([...PRIMARY_STATE_ENV].sort(), [
    'CTM_BACKUP_DIR', 'CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_PRIMARY_DATA_DIR',
    'CTM_PRODUCTION_DATA_DIR', 'MEMDA_BACKUP_DIR', 'MEMDA_DATA_DIR', 'MEMDA_PRIMARY_DATA_DIR',
  ].sort());
});

// ── the shield --require ──────────────────────────────────────────────────
test('sanitizeInheritedAgentEnv adds exactly one shield --require, preserving existing NODE_OPTIONS', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-shield-probe-'));
  try {
    const shieldPath = path.join(root, 'live-data-shield.cjs');
    fs.writeFileSync(shieldPath, '// probe\n', 'utf8');
    const flag = `--require=${JSON.stringify(shieldPath)}`;

    const env = { NODE_OPTIONS: '--max-old-space-size=4096' };
    sanitizeInheritedAgentEnv(env, undefined, { shieldPath });
    assert.equal(env.NODE_OPTIONS, `--max-old-space-size=4096 ${flag}`);

    // Calling twice does not duplicate the flag.
    sanitizeInheritedAgentEnv(env, undefined, { shieldPath });
    assert.equal(env.NODE_OPTIONS, `--max-old-space-size=4096 ${flag}`);
    assert.equal(env.NODE_OPTIONS.split(flag).length - 1, 1, 'exactly one --require for the shield');

    // No prior NODE_OPTIONS: the flag is added without a leading space.
    const bare = {};
    sanitizeInheritedAgentEnv(bare, undefined, { shieldPath });
    assert.equal(bare.NODE_OPTIONS, flag);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sanitizeInheritedAgentEnv leaves NODE_OPTIONS untouched when the shield is not installed', () => {
  const env = { NODE_OPTIONS: '--max-old-space-size=4096', MEMDA_DATA_DIR: '/live' };
  sanitizeInheritedAgentEnv(env, undefined, { shieldPath: '/no/such/shield.cjs', exists: () => false });
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096');
  assert.equal(env.MEMDA_DATA_DIR, undefined);

  // A falsy shieldPath is skipped entirely.
  const noPath = { NODE_OPTIONS: '--trace-warnings' };
  sanitizeInheritedAgentEnv(noPath, undefined, { shieldPath: null });
  assert.equal(noPath.NODE_OPTIONS, '--trace-warnings');
});

test('appendNodeRequire recognizes both spellings and never duplicates', () => {
  assert.equal(appendNodeRequire('', '/x/s.cjs'), '--require="/x/s.cjs"');
  assert.equal(appendNodeRequire(undefined, '/x/s.cjs'), '--require="/x/s.cjs"');
  assert.equal(appendNodeRequire('--foo', '/x/s.cjs'), '--foo --require="/x/s.cjs"');
  assert.equal(appendNodeRequire('--require="/x/s.cjs"', '/x/s.cjs'), '--require="/x/s.cjs"');
  assert.equal(appendNodeRequire('--require /x/s.cjs', '/x/s.cjs'), '--require /x/s.cjs');
  assert.equal(appendNodeRequire('--foo --require="/x/s.cjs"', '/x/s.cjs'), '--foo --require="/x/s.cjs"');
});

test('liveDataShieldPath derives the install location from an explicit home', () => {
  assert.equal(
    liveDataShieldPath({ homeDir: '/Users/x' }),
    '/Users/x/.memda/bin/live-data-shield/live-data-shield.cjs',
  );
});

// ── the GitHub identity export ────────────────────────────────────────────
test('a selected owner launch exports CTM_GITHUB_IDENTITY_FILE, not CTM_DATA_DIR', () => {
  const identityFile = path.join('/Users/x/.memda/data', INSTANCE_ID_FILENAME);
  const next = githubLaunchContext.applyGithubLaunchEnv({
    baseEnv: { PATH: '/usr/bin', HOME: '/Users/x' },
    plan: {
      githubLaunchEnabled: true,
      githubLaunchInputs: { remote: 'acme/repo', helperPath: GH_HELPER },
      githubSelection: ghSelection(),
    },
    agentRole: '',
    instanceRole: 'primary',
    ctmDataDir: '/Users/x/.memda/data',
  });
  assert.equal(next.CTM_GITHUB_IDENTITY_FILE, identityFile);
  assert.equal(Object.prototype.hasOwnProperty.call(next, 'CTM_DATA_DIR'), false,
    'the agent env must not carry the live data dir');

  // An empty trusted data dir writes neither key (the server never invents one).
  const noDir = githubLaunchContext.applyGithubLaunchEnv({
    baseEnv: { PATH: '/usr/bin' },
    plan: {
      githubLaunchEnabled: true,
      githubLaunchInputs: { remote: 'acme/repo' },
      githubSelection: ghSelection(),
    },
    instanceRole: 'primary',
    ctmDataDir: '',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(noDir, 'CTM_GITHUB_IDENTITY_FILE'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(noDir, 'CTM_DATA_DIR'), false);
});

// A sandboxed PRIMARY (its own HOME, not a linked worktree) must not write its shield install into
// the real home: the install dir used to come from the passwd home, so the install and the
// `--require` now share shieldHome() — the real home only when HOME is it.
test('shieldHome: the real home for a real primary, the own HOME for a sandboxed one', () => {
  const { shieldHome, defaultLiveRoots } = require('@memda/shared/live-data-guard');
  const { defaultBinDir } = require('../lib/live-data-boot');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-home-'));
  try {
    const real = path.join(root, 'real-home');
    const sandbox = path.join(root, 'sandbox-home');
    fs.mkdirSync(real);
    fs.mkdirSync(sandbox);
    const userInfo = () => ({ homedir: real });
    const homedir = () => real;
    assert.equal(shieldHome({ env: { HOME: real }, userInfo, homedir }), real);
    assert.equal(shieldHome({ env: {}, userInfo, homedir }), real, 'no HOME: the passwd home');
    assert.equal(shieldHome({ env: { HOME: sandbox }, userInfo, homedir }), sandbox);
    // A HOME that is a symlink to the real home IS the real home.
    const alias = path.join(root, 'alias-home');
    fs.symlinkSync(real, alias);
    assert.equal(shieldHome({ env: { HOME: alias }, userInfo, homedir }), real);
    assert.equal(shieldHome({ env: { HOME: sandbox }, userInfo: () => { throw new Error('no passwd'); }, homedir }), sandbox);

    // The two consumers follow it: the install dir and the path sessions `--require`.
    const realProcessHome = os.userInfo().homedir;
    assert.notEqual(path.resolve(sandbox), path.resolve(realProcessHome));
    assert.ok(defaultBinDir({ HOME: sandbox }).startsWith(sandbox + path.sep), 'a sandboxed primary installs under its own HOME');
    assert.ok(!defaultBinDir({ HOME: sandbox }).startsWith(realProcessHome + path.sep));
    assert.equal(path.dirname(liveDataShieldPath({ homeDir: shieldHome({ env: { HOME: sandbox }, userInfo, homedir }) })),
      path.join(sandbox, path.relative(realProcessHome, path.dirname(liveDataShieldPath({ homeDir: realProcessHome })))));

    // The PROTECTED roots do not follow HOME: a test that fakes HOME is still kept off the real data.
    const previous = process.env.HOME;
    process.env.HOME = sandbox;
    try {
      for (const rootDir of defaultLiveRoots()) assert.ok(!rootDir.startsWith(sandbox), `${rootDir} must stay on the passwd home`);
    } finally {
      if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A process that fakes HOME and spawns an agent without having run the install must
// never start the session unprotected: the --require falls back to the passwd-home copy, then the repo's.
test('resolveLiveDataShieldPath falls back: own HOME install, then the passwd-home install, then the repo copy', () => {
  const sandbox = '/sandbox-home';
  const real = '/real-home';
  const userInfo = () => ({ homedir: real });
  const own = liveDataShieldPath({ homeDir: sandbox });
  const passwd = liveDataShieldPath({ homeDir: real });
  const repoCopy = '/repo/shared/live-data-shield.cjs';
  const resolve = (present) => resolveLiveDataShieldPath({ exists: (file) => present.includes(file), home: sandbox, userInfo, repoCopy });
  assert.equal(resolve([own, passwd, repoCopy]), own);
  assert.equal(resolve([passwd, repoCopy]), passwd, 'no sandbox install: the real install, read-only');
  assert.equal(resolve([repoCopy]), repoCopy, 'no install anywhere: the repo copy');
  assert.equal(resolve([]), null);
  assert.equal(resolveLiveDataShieldPath({ exists: (file) => file === repoCopy, home: sandbox, userInfo: () => { throw new Error('no passwd'); }, repoCopy }), repoCopy);

  // The real repo copy exists, so an agent env is never left without the preload.
  const env = { NODE_OPTIONS: '' };
  assert.ok(fs.existsSync(REPO_SHIELD_PATH), REPO_SHIELD_PATH);
  sanitizeInheritedAgentEnv(env, undefined, { exists: (file) => file === REPO_SHIELD_PATH });
  assert.match(env.NODE_OPTIONS, /--require=".*live-data-shield\.cjs"/);
});

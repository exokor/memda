'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { _spawnClaude } = require('../llm/claude-cli');

const MODULE = require.resolve('../coding/agent-shell-env');
const githubPaths = require('@memda/shared/github-paths');

// The owned wrapper dir by the one install-root policy: <MEMDA_INSTALL_ROOT>/bin, else <home>/.memda/bin.
function ownedBinDir(env) {
  return githubPaths.resolveGithubPaths({ env }).binDir;
}

// The wrapper dir follows MEMDA_INSTALL_ROOT (<root>/bin; installer instances only). The cases below that plant
// the router under a fake HOME exercise the primary layout, so they run without it.
let previousInstallRoot;
test.before(() => { previousInstallRoot = process.env.MEMDA_INSTALL_ROOT; delete process.env.MEMDA_INSTALL_ROOT; });
test.after(() => { if (previousInstallRoot !== undefined) process.env.MEMDA_INSTALL_ROOT = previousInstallRoot; });

function withFakeHome(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-env-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  delete require.cache[MODULE];
  try {
    return fn({ root, home, module: require(MODULE) });
  } finally {
    delete require.cache[MODULE];
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('buildAgentShellEnv prepends Memda bin and preserves override precedence', () => {
  withFakeHome(({ home, module }) => {
    const memdaBin = path.join(home, '.memda', 'bin');
    fs.mkdirSync(memdaBin, { recursive: true });
    const env = module.buildAgentShellEnv({ HOME: home, TERM: 'dumb' }, {
      baseEnv: { PATH: '/usr/bin:/bin', HOME: '/wrong', TERM: 'xterm' },
    });
    assert.equal(env.PATH, `${memdaBin}:/usr/bin:/bin`);
    assert.equal(env.HOME, home);
    assert.equal(env.TERM, 'dumb');
  });
});

test('a primary with a migrated MEMDA_DATA_DIR keeps ~/.memda/bin on PATH', () => {
  withFakeHome(({ root, home, module }) => {
    const primaryBin = ownedBinDir({ HOME: home });
    fs.mkdirSync(primaryBin, { recursive: true });
    fs.mkdirSync(ownedBinDir({ HOME: home, MEMDA_INSTALL_ROOT: path.join(root, 'migrated') }), { recursive: true });
    const env = module.buildAgentShellEnv({ HOME: home }, {
      baseEnv: { PATH: '/usr/bin', MEMDA_DATA_DIR: path.join(root, 'migrated', 'data') },
    });
    assert.equal(env.PATH, `${primaryBin}:/usr/bin`);
  });
});

test('an installer instance (MEMDA_INSTALL_ROOT) puts ITS <root>/bin on PATH, not ~/.memda/bin', () => {
  withFakeHome(({ root, home, module }) => {
    const primaryBin = ownedBinDir({ HOME: home });
    const instBin = ownedBinDir({ HOME: home, MEMDA_INSTALL_ROOT: path.join(root, 'inst') });
    fs.mkdirSync(primaryBin, { recursive: true });
    fs.mkdirSync(instBin, { recursive: true });
    const env = module.buildAgentShellEnv({ HOME: home }, {
      baseEnv: { PATH: '/usr/bin', MEMDA_INSTALL_ROOT: path.join(root, 'inst'), MEMDA_DATA_DIR: path.join(root, 'inst', 'data') },
    });
    assert.equal(env.PATH, `${instBin}:/usr/bin`);
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'MEMDA_DATA_DIR'), false, 'still scrubbed');
  });
});

test('MEMDA_INSTALL_ROOT is read from the daemon env but never reaches the agent shell child', () => {
  withFakeHome(({ root, home, module }) => {
    const inst = path.join(root, 'inst');
    const instBin = ownedBinDir({ HOME: home, MEMDA_INSTALL_ROOT: inst });
    fs.mkdirSync(instBin, { recursive: true });
    const baseEnv = { PATH: '/usr/bin', MEMDA_INSTALL_ROOT: inst };
    const env = module.buildAgentShellEnv({ HOME: home }, { baseEnv });
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'MEMDA_INSTALL_ROOT'), false);
    assert.equal(baseEnv.MEMDA_INSTALL_ROOT, inst, 'the daemon env is untouched');
    assert.equal(env.PATH, `${instBin}:/usr/bin`, "the install's wrapper dir is still on the child PATH");
  });
});

test('buildAgentShellEnv is idempotent and defaults on', () => {
  withFakeHome(({ home, module }) => {
    const memdaBin = path.join(home, '.memda', 'bin');
    fs.mkdirSync(memdaBin, { recursive: true });
    const once = module.buildAgentShellEnv({}, { baseEnv: { PATH: '/usr/bin' } });
    const twice = module.buildAgentShellEnv({}, { baseEnv: once });
    assert.equal(twice.PATH, `${memdaBin}:/usr/bin`);
  });
});

test('buildAgentShellEnv does not prepend when disabled or the directory is absent', () => {
  withFakeHome(({ home, module }) => {
    const memdaBin = path.join(home, '.memda', 'bin');
    fs.mkdirSync(memdaBin, { recursive: true });
    const disabled = module.buildAgentShellEnv({}, {
      baseEnv: { PATH: '/usr/bin', MEMDA_AGENT_SHELL_MEMDA_BIN: '0' },
    });
    assert.equal(disabled.PATH, '/usr/bin');
    fs.rmSync(memdaBin, { recursive: true, force: true });
    const absent = module.buildAgentShellEnv({}, { baseEnv: { PATH: '/usr/bin' } });
    assert.equal(absent.PATH, '/usr/bin');
  });
});

test('a real child resolves the Memda router ahead of a later gws', () => {
  withFakeHome(({ root, home, module }) => {
    const memdaBin = path.join(home, '.memda', 'bin');
    const decoyBin = path.join(root, 'decoy');
    fs.mkdirSync(memdaBin, { recursive: true });
    fs.mkdirSync(decoyBin, { recursive: true });
    for (const [dir, label] of [[memdaBin, 'router'], [decoyBin, 'decoy']]) {
      const file = path.join(dir, 'gws');
      fs.writeFileSync(file, `#!/bin/sh\necho ${label}\n`, { mode: 0o755 });
    }
    const env = module.buildAgentShellEnv({ HOME: home }, {
      baseEnv: { PATH: `${decoyBin}:/usr/bin:/bin` },
    });
    const output = execFileSync('/bin/sh', ['-c', 'gws'], { env, encoding: 'utf8' }).trim();
    assert.equal(output, 'router');
  });
});

test('Claude CLI provider inherits the Memda agent shell path', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-cli-env-'));
  const home = path.join(root, 'home');
  const binDir = path.join(home, '.memda', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const gws = path.join(binDir, 'gws');
  const claude = path.join(root, 'claude');
  const pluginBin = path.join(root, 'plugin-bin');
  fs.mkdirSync(pluginBin, { recursive: true });
  fs.writeFileSync(gws, '#!/bin/sh\necho routed-gws\n', { mode: 0o755 });
  fs.writeFileSync(path.join(pluginBin, 'gws'), '#!/bin/sh\necho raw-plugin-gws\n', { mode: 0o755 });
  fs.writeFileSync(claude, [
    `#!${process.execPath}`,
    "const { execFileSync } = require('node:child_process');",
    "const env = { ...process.env, PATH: process.env.FAKE_CLAUDE_PLUGIN_BIN + ':' + process.env.PATH };",
    "const command = `export PATH=\"$FAKE_CLAUDE_PLUGIN_BIN:$PATH\" && eval 'command -v gws'`;",
    "const resolved = execFileSync(process.env.CLAUDE_CODE_SHELL_PREFIX, [command], { env, encoding: 'utf8' }).trim();",
    "process.stdout.write(JSON.stringify({ result: resolved, usage: { input_tokens: 1, output_tokens: 1 } }));",
  ].join('\n'), { mode: 0o755 });

  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    process.env.FAKE_CLAUDE_PLUGIN_BIN = pluginBin;
    const result = await _spawnClaude('check gws', { binaryPath: claude });
    assert.equal(result.result, gws);
  } finally {
    delete process.env.FAKE_CLAUDE_PLUGIN_BIN;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude CLI provider gets the install layout\'s router (MEMDA_INSTALL_ROOT=<inst> -> <inst>/bin/gws)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-cli-inst-'));
  const home = path.join(root, 'home');
  const primaryBin = ownedBinDir({ HOME: home });
  const instBin = ownedBinDir({ HOME: home, MEMDA_INSTALL_ROOT: path.join(root, 'inst') });
  fs.mkdirSync(primaryBin, { recursive: true });
  fs.mkdirSync(instBin, { recursive: true });
  fs.writeFileSync(path.join(primaryBin, 'gws'), '#!/bin/sh\necho primary-gws\n', { mode: 0o755 });
  const gws = path.join(instBin, 'gws');
  fs.writeFileSync(gws, '#!/bin/sh\necho inst-gws\n', { mode: 0o755 });
  const claude = path.join(root, 'claude');
  fs.writeFileSync(claude, [
    `#!${process.execPath}`,
    "const { execFileSync } = require('node:child_process');",
    "const resolved = execFileSync(process.env.CLAUDE_CODE_SHELL_PREFIX, ['command -v gws'], { env: process.env, encoding: 'utf8' }).trim();",
    "process.stdout.write(JSON.stringify({ result: resolved, usage: { input_tokens: 1, output_tokens: 1 } }));",
  ].join('\n'), { mode: 0o755 });
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    process.env.MEMDA_INSTALL_ROOT = path.join(root, 'inst');
    const result = await _spawnClaude('check gws', { binaryPath: claude });
    assert.equal(result.result, gws);
  } finally {
    delete process.env.MEMDA_INSTALL_ROOT;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude shell prefix runs after plugin PATH changes and cleans up', () => {
  withFakeHome(({ root, home, module }) => {
    const memdaBin = path.join(home, '.memda', 'bin');
    fs.mkdirSync(memdaBin, { recursive: true });
    const prepared = module.prepareClaudeAgentShellEnv({}, {
      baseEnv: { HOME: home, PATH: '/usr/bin:/bin' },
      tmpDir: root,
    });
    const output = execFileSync(prepared.wrapperFile, ['printf "%s" "$PATH"'], {
      env: { ...prepared.env, PATH: `/plugin/bin:${prepared.env.PATH}` },
      encoding: 'utf8',
    });
    assert.equal(output, `${memdaBin}:/plugin/bin:${memdaBin}:/usr/bin:/bin`);
    const wrapperFile = prepared.wrapperFile;
    prepared.cleanup();
    prepared.cleanup();
    assert.equal(fs.existsSync(wrapperFile), false);
  });
});

test('Claude shell prefix composes with an inherited prefix', () => {
  withFakeHome(({ root, home, module }) => {
    const memdaBin = path.join(home, '.memda', 'bin');
    fs.mkdirSync(memdaBin, { recursive: true });
    const marker = path.join(root, 'inherited-ran');
    const inherited = path.join(root, 'inherited-prefix.sh');
    fs.writeFileSync(inherited, [
      '#!/bin/sh',
      `printf inherited > ${JSON.stringify(marker)}`,
      'exec "${SHELL:-/bin/sh}" -c "$1"',
    ].join('\n'), { mode: 0o700 });
    const prepared = module.prepareClaudeAgentShellEnv({}, {
      baseEnv: { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh', CLAUDE_CODE_SHELL_PREFIX: inherited },
      tmpDir: root,
    });
    const output = execFileSync(prepared.wrapperFile, ['printf "%s" "$PATH"'], {
      env: prepared.env,
      encoding: 'utf8',
    });
    assert.equal(output, `${memdaBin}:${memdaBin}:/usr/bin:/bin`);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'inherited');
    prepared.cleanup();
  });
});

test('buildAgentShellEnv scrubs primary-state env vars by default', () => {
  withFakeHome(({ home, module }) => {
    const dirty = {
      PATH: '/usr/bin',
      MEMDA_DATA_DIR: '/Users/example/.memda/live-data',
      MEMDA_BACKUP_DIR: '/Users/example/.memda/backups',
      CTM_PRIMARY_DATA_DIR: '/primary/data',
      CTM_PRODUCTION_DATA_DIR: '/prod/data',
      MEMDA_PRIMARY_DATA_DIR: '/primary2/data',
      CTM_INSTANCE_ID: 'primary-instance',
    };
    const env = module.buildAgentShellEnv({ HOME: home }, { baseEnv: dirty });
    for (const key of module.PRIMARY_STATE_ENV) {
      assert.equal(Object.prototype.hasOwnProperty.call(env, key), false, `${key} must be scrubbed`);
    }
  });
});

test('buildAgentShellEnv lets an explicit override survive the scrub', () => {
  withFakeHome(({ home, module }) => {
    const dirty = { PATH: '/usr/bin', MEMDA_DATA_DIR: '/Users/example/.memda/live-data' };
    const env = module.buildAgentShellEnv({ HOME: home, MEMDA_DATA_DIR: '/explicit/override' }, {
      baseEnv: dirty,
    });
    assert.equal(env.MEMDA_DATA_DIR, '/explicit/override');
  });
});

test('MEMDA_AGENT_SHELL_SCRUB_DATA_DIR=0 reproduces the old passthrough', () => {
  withFakeHome(({ home, module }) => {
    const dirty = { PATH: '/usr/bin', MEMDA_DATA_DIR: '/Users/example/.memda/live-data' };
    const previous = process.env.MEMDA_AGENT_SHELL_SCRUB_DATA_DIR;
    process.env.MEMDA_AGENT_SHELL_SCRUB_DATA_DIR = '0';
    try {
      const env = module.buildAgentShellEnv({ HOME: home }, { baseEnv: dirty });
      assert.equal(env.MEMDA_DATA_DIR, '/Users/example/.memda/live-data');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_AGENT_SHELL_SCRUB_DATA_DIR;
      else process.env.MEMDA_AGENT_SHELL_SCRUB_DATA_DIR = previous;
    }
  });
});

test('source literally guards the scrub with !== \'0\' (flag default-ON rule)', () => {
  const src = fs.readFileSync(MODULE, 'utf8');
  assert.match(src, /MEMDA_AGENT_SHELL_SCRUB_DATA_DIR\s*!==\s*'0'/);
});

test('prepareClaudeAgentShellEnv inherits the scrub via buildAgentShellEnv', () => {
  withFakeHome(({ root, home, module }) => {
    const dirty = { HOME: home, PATH: '/usr/bin:/bin', MEMDA_DATA_DIR: '/Users/example/.memda/live-data' };
    const prepared = module.prepareClaudeAgentShellEnv({}, { baseEnv: dirty, tmpDir: root });
    assert.equal(Object.prototype.hasOwnProperty.call(prepared.env, 'MEMDA_DATA_DIR'), false);
    prepared.cleanup();
  });
});

test('all named agent shell spawn sites use buildAgentShellEnv', () => {
  const root = path.join(__dirname, '..');
  const files = [
    'tools/local-tools.js',
    'coding/user-hooks.js',
    'coding/capability-broker.js',
    'coding/codex-child-env.js',
    'agent-runners/claude-code.js',
    'llm/claude-cli.js',
    'llm/codex-cli.js',
  ];
  const text = files.map(file => fs.readFileSync(path.join(root, file), 'utf8')).join('\n');
  assert.doesNotMatch(text, /env:\s*\{\s*\.\.\.process\.env,\s*HOME(?:,\s*TERM:\s*'dumb')?\s*\}/);
  assert.doesNotMatch(text, /env:\s*\{\s*\.\.\.this\.env,\s*MEMDA_HOOK_EVENT/);
  assert.doesNotMatch(text, /env:\s*\{\s*\.\.\.process\.env,\s*\.\.\.\(skill\._env/);
  const convertedSites = (text.match(/buildAgentShellEnv\(/g) || []).length
    + (text.match(/prepareClaudeAgentShellEnv\(/g) || []).length;
  assert.ok(convertedSites >= 10, 'all agent shell sites are converted');
});

// ---------------------------------------------------------------------------
// The native GitHub access
// modules -- gh-launcher.js, credential-helper.js and install.js -- plus the owned-bin
// PATH reuse in agent-shell-env.js.
//
// Everything is a temp world: a fake provider/native boundary is injected (no real gh,
// no installed CLI, no account, no network, no metadata file), and the one real child
// is `git credential fill`, driven through the generated OWNED wrapper.
// ---------------------------------------------------------------------------

const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { resolveGithubPaths } = require('@memda/shared/github-paths');
const { buildGithubSessionEnv, posixSingleQuote } = require('@memda/shared/github-session-env');
const { ensureGithubLaunchers, wrapperScript, OWNED_MARKER } = require('../github/install');
const { runGithubLauncher } = require('../github/gh-launcher');

const NATIVE_PATH = '/nonexistent/native/bin/gh';
const ACCOUNT_A = '11111111-2222-3333-4444-555555555555';
const ACCOUNT_B = '22222222-3333-4444-5555-666666666666';
const MACHINE_ID = 'machine-abc';
const MODULE_DIR = path.dirname(require.resolve('../github/install'));
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..');
const MODULE_REL = path.relative(PACKAGE_ROOT, MODULE_DIR);

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function boundEnv(accountId) {
  return {
    PATH: '/usr/bin:/bin',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_0: "!'/opt/memda/bin/ctm-gh-credential'",
    MEMDA_GITHUB_ACCOUNT_ID: accountId,
    MEMDA_GITHUB_OWNER_MACHINE_ID: MACHINE_ID,
    MEMDA_GITHUB_BINDING_REVISION: '7',
  };
}

function accountRecord(accountId, login) {
  return {
    accountId,
    login,
    enabled: true,
    machineId: MACHINE_ID,
    configDir: `/synthetic/profiles/${login}`,
    nativeGh: { path: NATIVE_PATH, version: '2.0.0' },
  };
}

function fakeProvider({ accounts = {}, nativePath = NATIVE_PATH, tokenFor = () => 'gho_token' } = {}) {
  const calls = { accounts: [], snapshots: 0, credentials: [], resolve: [], writes: [] };
  const native = {
    calls,
    async resolveNativeGh({ configuredPath } = {}) {
      calls.resolve.push(configuredPath);
      if (typeof configuredPath !== 'string' || configuredPath === '') throw Object.assign(new Error('cli_missing'), { code: 'cli_missing' });
      return { path: configuredPath, version: '2.0.0' };
    },
    async withGithubCredential({ accountId, operation } = {}, consume) {
      calls.credentials.push({ accountId, operation });
      return consume(tokenFor(accountId));
    },
  };
  const store = {
    calls,
    async getAccount(accountId) {
      calls.accounts.push(accountId);
      return accounts[accountId] ? { ...accounts[accountId] } : null;
    },
    async getSnapshot() {
      calls.snapshots += 1;
      return { nativeGh: nativePath ? { path: nativePath, version: '2.0.0' } : null };
    },
    // Any mutation the launcher should never make is recorded so the test can see it.
    async setGithubBinding(...args) { calls.writes.push(['setGithubBinding', ...args]); },
    async disconnectGithubAccount(...args) { calls.writes.push(['disconnectGithubAccount', ...args]); },
  };
  return { machineId: MACHINE_ID, store, native, calls };
}

/**
 * A spawn that records the child spec and completes it deterministically. The launcher attaches its
 * `close` listener synchronously after the spawn returns, so the event is queued on the microtask
 * queue: it fires only once the launcher is actually awaiting this child. No timer, no sleep.
 */
function recordingSpawn(specs, label) {
  return (file, args, options) => {
    const child = new EventEmitter();
    const spec = { label, file, args: [...args], env: { ...options.env }, stdio: options.stdio };
    specs.push(spec);
    queueMicrotask(() => child.emit('close', 0, null));
    return child;
  };
}

test('two interleaved bound launcher calls each use their OWN token and write nothing', async () => {
  const specs = [];
  let releaseA = null;
  const provider = fakeProvider({
    accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha'), [ACCOUNT_B]: accountRecord(ACCOUNT_B, 'beta') },
    tokenFor: (accountId) => (accountId === ACCOUNT_A ? 'gho_token_alpha' : 'gho_token_beta'),
  });
  // A is released explicitly, after B has already finished: the two calls overlap.
  const spawnA = (file, args, options) => {
    const child = new EventEmitter();
    specs.push({ label: 'A', file, args: [...args], env: { ...options.env }, stdio: options.stdio });
    releaseA = () => child.emit('close', 0, null);
    return child;
  };
  let sawSpawnA = null;
  const spawnedA = new Promise((resolve) => { sawSpawnA = resolve; });

  const envA = boundEnv(ACCOUNT_A);
  const envB = boundEnv(ACCOUNT_B);
  const promiseA = runGithubLauncher({
    argv: ['repo', 'view', '--repo', 'example/repo'],
    env: envA,
    provider,
    spawn: (file, args, options) => { sawSpawnA(); return spawnA(file, args, options); },
    readLocalMachineId: async () => MACHINE_ID,
  });
  await spawnedA; // causal barrier: A is at its spawn and has not exited

  const codeB = await runGithubLauncher({
    argv: ['pr', 'list'],
    env: envB,
    provider,
    spawn: recordingSpawn(specs, 'B'),
    readLocalMachineId: async () => MACHINE_ID,
  });
  releaseA();
  const codeA = await promiseA;

  assert.equal(codeA, 0);
  assert.equal(codeB, 0);
  assert.deepEqual(specs.map((spec) => spec.file), [NATIVE_PATH, NATIVE_PATH], 'only the retained absolute binary');
  assert.deepEqual(specs[0].args, ['repo', 'view', '--repo', 'example/repo'], 'argv is preserved exactly');
  assert.deepEqual(specs[1].args, ['pr', 'list']);
  assert.equal(specs[0].env.GH_TOKEN, 'gho_token_alpha');
  assert.equal(specs[1].env.GH_TOKEN, 'gho_token_beta');
  assert.equal(specs[0].env.GH_TOKEN === specs[1].env.GH_TOKEN, false);
  assert.equal(specs[0].env.GH_HOST, 'github.com');
  assert.equal(specs[0].env.GH_CONFIG_DIR, '/synthetic/profiles/alpha');
  assert.equal(specs[1].env.GH_CONFIG_DIR, '/synthetic/profiles/beta');
  assert.deepEqual(provider.calls.credentials, [
    { accountId: ACCOUNT_A, operation: 'git' },
    { accountId: ACCOUNT_B, operation: 'git' },
  ]);
  assert.deepEqual(provider.calls.writes, [], 'no account switch, no global write');
  // The token lives in the child env clone only: neither caller env gained one.
  assert.equal(Object.prototype.hasOwnProperty.call(envA, 'GH_TOKEN'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(envB, 'GH_TOKEN'), false);
  assert.deepEqual(provider.calls.resolve, [NATIVE_PATH, NATIVE_PATH], 'the retained path is re-qualified before each spawn');
  assert.equal(specs.flatMap((spec) => spec.args).includes('gho_token_alpha'), false);
});

test('the managed child is spawned and awaited INSIDE the credential callback', async () => {
  const specs = [];
  const events = [];
  let callbackActive = false;
  let activeAtSpawn = null;
  const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
  const innerResolve = provider.native.resolveNativeGh.bind(provider.native);
  provider.native.resolveNativeGh = async (options) => {
    events.push('resolve');
    return innerResolve(options);
  };
  provider.native.withGithubCredential = async (request, consume) => {
    events.push('credential:enter');
    provider.calls.credentials.push({ accountId: request.accountId, operation: request.operation });
    callbackActive = true;
    try {
      return await consume('gho_callback_token');
    } finally {
      callbackActive = false;
      events.push('credential:exit');
    }
  };
  const spawn = (file, args, options) => {
    events.push('spawn');
    activeAtSpawn = callbackActive;
    const child = new EventEmitter();
    specs.push({ file, args: [...args], env: { ...options.env } });
    queueMicrotask(() => child.emit('close', 7, null));
    return child;
  };
  const env = boundEnv(ACCOUNT_A);
  const before = JSON.stringify(env);

  const code = await runGithubLauncher({
    argv: ['repo', 'view'], env, provider, spawn, readLocalMachineId: async () => MACHINE_ID,
  });

  assert.equal(code, 7, 'the child exit code is preserved');
  assert.equal(activeAtSpawn, true, 'the spawn happens WHILE the consume callback is still active');
  assert.deepEqual(events, ['credential:enter', 'resolve', 'spawn', 'credential:exit'],
    'the receipt is re-qualified immediately before the spawn, inside the callback');
  assert.equal(specs[0].file, NATIVE_PATH);
  assert.equal(specs[0].env.GH_TOKEN, 'gho_callback_token', 'the secret lives in the child env only');
  assert.equal(specs[0].args.includes('gho_callback_token'), false);
  assert.equal(JSON.stringify(env), before, 'the caller env never gains the token');
  assert.deepEqual(provider.calls.credentials, [{ accountId: ACCOUNT_A, operation: 'git' }],
    'the lookup request names the account, never a secret');
  assert.deepEqual(provider.calls.writes, [], 'no account switch, no global write');

  // A spawn failure INSIDE the callback surfaces the fixed code and still never the secret.
  const failing = () => { throw new Error('ENOENT'); };
  await assert.rejects(
    () => runGithubLauncher({
      argv: ['pr', 'list'], env: boundEnv(ACCOUNT_A), provider, spawn: failing, readLocalMachineId: async () => MACHINE_ID,
    }),
    (error) => {
      assert.equal(error.code, 'cli_unqualified');
      assert.equal(`${error.message} ${JSON.stringify(error)}`.includes('gho_callback_token'), false);
      return true;
    },
  );
});

test('a hostile provider error never carries the token out of the launcher', async () => {
  const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
  provider.native.withGithubCredential = async () => {
    throw Object.assign(new Error('leaked gho_token_alpha'), { code: 'reconnect_required', stdout: 'gho_token_alpha' });
  };
  await assert.rejects(
    () => runGithubLauncher({
      argv: ['repo', 'view'],
      env: boundEnv(ACCOUNT_A),
      provider,
      spawn: recordingSpawn([], 'A'),
      readLocalMachineId: async () => MACHINE_ID,
    }),
    (error) => {
      assert.equal(error.code, 'reconnect_required');
      const text = `${error.message} ${error.stdout || ''} ${JSON.stringify(error)}`;
      assert.equal(text.includes('gho_token_alpha'), false, 'no token in the returned error');
      return true;
    },
  );
});

test('the managed path refuses before any lookup: mismatch, disabled, unknown, partial binding', async () => {
  const cases = [
    {
      name: 'other machine',
      env: { ...boundEnv(ACCOUNT_A), MEMDA_GITHUB_OWNER_MACHINE_ID: 'other-machine' },
      accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') },
      expected: 'account_machine_mismatch',
    },
    {
      name: 'disabled account',
      env: boundEnv(ACCOUNT_A),
      accounts: { [ACCOUNT_A]: { ...accountRecord(ACCOUNT_A, 'alpha'), enabled: false } },
      expected: 'account_disabled',
    },
    {
      name: 'unknown account',
      env: boundEnv(ACCOUNT_A),
      accounts: {},
      expected: 'account_unknown',
    },
    {
      name: 'partial binding',
      env: { MEMDA_GITHUB_ACCOUNT_ID: ACCOUNT_A },
      accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') },
      expected: 'account_required',
    },
    {
      name: 'revision past the safe-integer range',
      env: { ...boundEnv(ACCOUNT_A), MEMDA_GITHUB_BINDING_REVISION: '99999999999999999999' },
      accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') },
      expected: 'account_required',
    },
    {
      // Not representable exactly: `Number('9007199254740993')` is 9007199254740992, so accepting it
      // would silently name a different revision than the one the session wrote.
      name: 'revision past MAX_SAFE_INTEGER',
      env: { ...boundEnv(ACCOUNT_A), MEMDA_GITHUB_BINDING_REVISION: '9007199254740993' },
      accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') },
      expected: 'account_required',
    },
    {
      name: 'revision with a leading zero',
      env: { ...boundEnv(ACCOUNT_A), MEMDA_GITHUB_BINDING_REVISION: '07' },
      accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') },
      expected: 'account_required',
    },
    {
      name: 'empty revision',
      env: { ...boundEnv(ACCOUNT_A), MEMDA_GITHUB_BINDING_REVISION: '' },
      accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') },
      expected: 'account_required',
    },
  ];
  for (const testCase of cases) {
    const specs = [];
    const provider = fakeProvider({ accounts: testCase.accounts });
    await assert.rejects(
      () => runGithubLauncher({
        argv: ['repo', 'view'],
        env: testCase.env,
        provider,
        spawn: recordingSpawn(specs, testCase.name),
        readLocalMachineId: async () => MACHINE_ID,
      }),
      (error) => error.code === testCase.expected,
      testCase.name,
    );
    assert.deepEqual(provider.calls.credentials, [], `${testCase.name}: no credential lookup`);
    assert.deepEqual(specs, [], `${testCase.name}: no child`);
  }
});

test('a non-github.com target takes the native passthrough with zero lookup', async () => {
  const foreignArgvs = [
    ['repo', 'view', '--repo', 'gitlab.com/owner/repo'],
    ['repo', 'view', '--repo=gitlab.com/owner/repo'],
    ['repo', 'view', '-R', 'ghe.example.com/owner/repo'],
    ['repo', 'view', '-Rgitlab.com/owner/repo'],
    ['auth', 'status', '--hostname', 'ghe.example.com'],
    ['repo', 'clone', 'https://gitlab.com/owner/repo.git'],
  ];
  for (const argv of foreignArgvs) {
    const specs = [];
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    const code = await runGithubLauncher({
      argv, env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn(specs, 'foreign'), readLocalMachineId: async () => MACHINE_ID,
    });
    assert.equal(code, 0, argv.join(' '));
    assert.deepEqual(provider.calls.credentials, [], `${argv.join(' ')}: no credential lookup`);
    assert.deepEqual(specs[0].args, argv, 'unrelated native args are preserved exactly');
    assert.equal(specs[0].env.GH_TOKEN, undefined, 'no managed token');
    assert.equal(specs[0].env.MEMDA_GITHUB_ACCOUNT_ID, ACCOUNT_A, 'the caller env is passed through, not rewritten');
  }

  // GH_HOST / GH_REPO name the destination too.
  for (const extra of [{ GH_HOST: 'ghe.example.com' }, { GH_REPO: 'gitlab.com/owner/repo' }]) {
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    await runGithubLauncher({
      argv: ['repo', 'view'], env: { ...boundEnv(ACCOUNT_A), ...extra }, provider, spawn: recordingSpawn([], 'env'), readLocalMachineId: async () => MACHINE_ID,
    });
    assert.deepEqual(provider.calls.credentials, [], JSON.stringify(extra));
  }

  // A plain owner/repo IS the managed target (and a github.com hostname is normalized).
  for (const argv of [['repo', 'view', '--repo', 'owner/repo'], ['auth', 'status', '--hostname', 'GitHub.com:443']]) {
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    await runGithubLauncher({
      argv, env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn([], 'managed'), readLocalMachineId: async () => MACHINE_ID,
    });
    if (argv[0] === 'repo') {
      assert.deepEqual(provider.calls.credentials, [{ accountId: ACCOUNT_A, operation: 'git' }], argv.join(' '));
    } else {
      assert.deepEqual(provider.calls.credentials, [], 'explicit auth is never an internal lookup');
    }
  }
});

test('a `-H`/`--header` value is skipped, never mistaken for the target host', async () => {
  // The value that follows the option is a HEADER, so a URL or an scp-like string in it must not
  // turn a github.com invocation into a foreign-target passthrough.
  const headerArgvs = [
    ['api', '/user', '-H', 'https://foreign.invalid/value'],
    ['api', '/user', '--header', 'https://foreign.invalid/value'],
    ['api', '/user', '-H', 'gitlab.com/owner/repo'],
    ['api', '/user', '--header', 'git@foreign.invalid:owner/repo.git'],
  ];
  for (const argv of headerArgvs) {
    const specs = [];
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    const code = await runGithubLauncher({
      argv, env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn(specs, 'header'), readLocalMachineId: async () => MACHINE_ID,
    });
    assert.equal(code, 0, argv.join(' '));
    assert.deepEqual(provider.calls.credentials, [{ accountId: ACCOUNT_A, operation: 'git' }],
      `${argv.join(' ')}: the managed github.com command still runs`);
    assert.deepEqual(specs[0].args, argv, 'argv is preserved exactly');
    assert.equal(specs[0].env.GH_TOKEN, 'gho_token');
  }

  // Negative control: a REAL destination flag still selects the native passthrough with zero lookup.
  for (const argv of [['api', '/user', '--hostname', 'foreign.invalid'], ['api', 'https://foreign.invalid/user']]) {
    const specs = [];
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    await runGithubLauncher({
      argv, env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn(specs, 'foreign'), readLocalMachineId: async () => MACHINE_ID,
    });
    assert.deepEqual(provider.calls.credentials, [], `${argv.join(' ')}: zero managed lookup`);
    assert.deepEqual(specs[0].args, argv);
    assert.equal(specs[0].env.GH_TOKEN, undefined, 'no selected token is injected');
  }
});

test('help/version, an explicit caller token and an unbound env never take a managed token', async () => {
  for (const argv of [[], ['--version'], ['--help'], ['help'], ['version']]) {
    const specs = [];
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    await runGithubLauncher({ argv, env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn(specs, 'help'), readLocalMachineId: async () => MACHINE_ID });
    assert.deepEqual(provider.calls.credentials, [], JSON.stringify(argv));
    assert.equal(specs[0].env.GH_TOKEN, undefined);
  }

  const callerTokenEnv = { ...boundEnv(ACCOUNT_A), GH_TOKEN: 'gho_caller_override' };
  const callerSpecs = [];
  const callerProvider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
  await runGithubLauncher({ argv: ['repo', 'view'], env: callerTokenEnv, provider: callerProvider, spawn: recordingSpawn(callerSpecs, 'caller'), readLocalMachineId: async () => MACHINE_ID });
  assert.deepEqual(callerProvider.calls.credentials, [], 'an explicit caller token is never relabelled');
  assert.equal(callerSpecs[0].env.GH_TOKEN, 'gho_caller_override');
  assert.equal(callerSpecs[0].env.MEMDA_GITHUB_ACCOUNT_ID, ACCOUNT_A, 'the app binding stays unchanged');

  const unboundSpecs = [];
  const unboundProvider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
  await runGithubLauncher({ argv: ['repo', 'view'], env: { PATH: '/usr/bin' }, provider: unboundProvider, spawn: recordingSpawn(unboundSpecs, 'unbound'), readLocalMachineId: async () => MACHINE_ID });
  assert.deepEqual(unboundProvider.calls.credentials, [], 'zero selected account performs no credential lookup');
  assert.equal(unboundSpecs[0].file, NATIVE_PATH, 'the retained native reference is still used');
  assert.deepEqual(unboundSpecs[0].env, { PATH: '/usr/bin' }, 'and its env is untouched');
});

test('a bound `auth token` is pinned to the selected login and profile, without a token lookup', async () => {
  const specs = [];
  const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
  const code = await runGithubLauncher({
    argv: ['auth', 'token'], env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn(specs, 'auth'), readLocalMachineId: async () => MACHINE_ID,
  });
  assert.equal(code, 0);
  assert.deepEqual(specs[0].args, ['auth', 'token', '--hostname', 'github.com', '--user', 'alpha']);
  assert.equal(specs[0].env.GH_CONFIG_DIR, '/synthetic/profiles/alpha');
  assert.equal(specs[0].env.GH_TOKEN, undefined, 'the native CLI reads its own store');
  assert.deepEqual(provider.calls.credentials, []);

  const overrideSpecs = [];
  await runGithubLauncher({
    argv: ['auth', 'token', '--user', 'someone-else'], env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn(overrideSpecs, 'auth-override'), readLocalMachineId: async () => MACHINE_ID,
  });
  assert.deepEqual(overrideSpecs[0].args, ['auth', 'token', '--user', 'someone-else'], 'an explicit user is the caller override');

  const loginSpecs = [];
  await runGithubLauncher({
    argv: ['auth', 'login', '--web'], env: boundEnv(ACCOUNT_A), provider, spawn: recordingSpawn(loginSpecs, 'auth-login'), readLocalMachineId: async () => MACHINE_ID,
  });
  assert.deepEqual(loginSpecs[0].args, ['auth', 'login', '--web'], 'no app auth switch is injected');
  assert.deepEqual(provider.calls.credentials, []);
});

test('every explicit-user form is a caller override: caller profile kept, zero account lookup', async () => {
  const variants = [
    ['auth', 'token', '--user', 'someone-else'],
    ['auth', 'token', '--user=someone-else'],
    ['auth', 'token', '-u', 'someone-else'],
    ['auth', 'token', '-usomeone-else'],
  ];
  for (const argv of variants) {
    const specs = [];
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    // The caller's own root differs from the selected private profile: it must be kept as-is, because
    // the named user may not exist in the selected profile at all.
    const env = { ...boundEnv(ACCOUNT_A), GH_CONFIG_DIR: '/caller/own/gh' };
    const before = JSON.stringify(env);
    const code = await runGithubLauncher({
      argv, env, provider, spawn: recordingSpawn(specs, 'explicit-user'), readLocalMachineId: async () => MACHINE_ID,
    });

    assert.equal(code, 0, argv.join(' '));
    assert.deepEqual(specs[0].args, argv, `${argv.join(' ')}: argv is preserved exactly`);
    assert.equal(specs[0].env.GH_CONFIG_DIR, '/caller/own/gh', `${argv.join(' ')}: the caller profile root is kept`);
    assert.equal(Object.prototype.hasOwnProperty.call(specs[0].env, 'GH_HOST'), false, 'no selected host is injected');
    assert.equal(specs[0].env.MEMDA_GITHUB_ACCOUNT_ID, ACCOUNT_A, 'the caller env is passed through, not rewritten');
    assert.deepEqual(provider.calls.credentials, [], 'no credential lookup');
    assert.deepEqual(provider.calls.accounts, [], 'and no account lookup either');
    assert.equal(JSON.stringify(env), before, 'the caller env is never mutated');
  }
});

test('non-token auth commands stay native: caller env and args, no selected profile, host or token', async () => {
  const argvs = [
    ['auth', 'status'],
    ['auth', 'status', '--hostname', 'github.com'],
    ['auth', 'login', '--web'],
    ['auth', 'switch'],
  ];
  for (const argv of argvs) {
    const specs = [];
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    const env = { ...boundEnv(ACCOUNT_A), GH_CONFIG_DIR: '/caller/own/gh' };
    await runGithubLauncher({
      argv, env, provider, spawn: recordingSpawn(specs, 'auth-native'), readLocalMachineId: async () => MACHINE_ID,
    });

    assert.deepEqual(specs[0].args, argv, `${argv.join(' ')}: no app argument is injected`);
    assert.equal(specs[0].env.GH_CONFIG_DIR, '/caller/own/gh', `${argv.join(' ')}: the caller config root is untouched`);
    assert.equal(Object.prototype.hasOwnProperty.call(specs[0].env, 'GH_HOST'), false);
    assert.equal(specs[0].env.GH_TOKEN, undefined);
    assert.deepEqual(provider.calls.credentials, [], `${argv.join(' ')}: zero managed lookup`);
    assert.deepEqual(provider.calls.accounts, [], `${argv.join(' ')}: zero account lookup`);
  }

  // An UNBOUND env keeps the same native contract for every auth verb, including `auth token`.
  for (const argv of [['auth', 'token'], ['auth', 'status']]) {
    const specs = [];
    const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
    await runGithubLauncher({
      argv, env: { PATH: '/usr/bin' }, provider, spawn: recordingSpawn(specs, 'auth-unbound'), readLocalMachineId: async () => MACHINE_ID,
    });
    assert.deepEqual(specs[0].args, argv, `${argv.join(' ')}: unbound argv is untouched`);
    assert.deepEqual(specs[0].env, { PATH: '/usr/bin' }, 'the unbound env is copied, not rewritten');
    assert.deepEqual(provider.calls.credentials, [], `${argv.join(' ')}: zero managed lookup`);
    assert.deepEqual(provider.calls.accounts, [], `${argv.join(' ')}: zero account lookup`);
  }
});

test('a pinned `auth token` refuses a conflicting caller root and scrubs the caller token/debug env', async () => {
  const pinnedSpecs = [];
  const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
  // The caller's root AGREES with the selected profile, so the pin is allowed; the caller's
  // enterprise token and debug switch are scrubbed from the child env (the app's own switch wins).
  const env = {
    ...boundEnv(ACCOUNT_A),
    GH_CONFIG_DIR: '/synthetic/profiles/alpha',
    GH_ENTERPRISE_TOKEN: 'gho_enterprise_caller',
    GH_DEBUG: '1',
  };
  const code = await runGithubLauncher({
    argv: ['auth', 'token'], env, provider, spawn: recordingSpawn(pinnedSpecs, 'pinned'), readLocalMachineId: async () => MACHINE_ID,
  });
  assert.equal(code, 0);
  assert.deepEqual(pinnedSpecs[0].args, ['auth', 'token', '--hostname', 'github.com', '--user', 'alpha']);
  assert.equal(pinnedSpecs[0].env.GH_CONFIG_DIR, '/synthetic/profiles/alpha', 'the selected private profile');
  assert.equal(pinnedSpecs[0].env.GH_HOST, 'github.com');
  assert.equal(pinnedSpecs[0].env.GH_TOKEN, undefined);
  assert.equal(pinnedSpecs[0].env.GH_ENTERPRISE_TOKEN, undefined, 'the caller credential is scrubbed');
  assert.equal(pinnedSpecs[0].env.GH_DEBUG, undefined, 'the caller debug switch is scrubbed');
  assert.equal(pinnedSpecs[0].env.GIT_TERMINAL_PROMPT, '0');
  assert.deepEqual(provider.calls.credentials, [], 'the native CLI reads its own store');

  // An already-explicit hostname is not appended a second time.
  const explicitHost = [];
  await runGithubLauncher({
    argv: ['auth', 'token', '--hostname', 'github.com'],
    env: boundEnv(ACCOUNT_A),
    provider,
    spawn: recordingSpawn(explicitHost, 'pinned-host'),
    readLocalMachineId: async () => MACHINE_ID,
  });
  assert.deepEqual(explicitHost[0].args, ['auth', 'token', '--hostname', 'github.com', '--user', 'alpha']);

  // A DIFFERENT caller root is a conflict, never a silent re-root; nothing is spawned.
  const conflictSpecs = [];
  await assert.rejects(
    () => runGithubLauncher({
      argv: ['auth', 'token'],
      env: { ...boundEnv(ACCOUNT_A), GH_CONFIG_DIR: '/caller/own/gh' },
      provider,
      spawn: recordingSpawn(conflictSpecs, 'pinned-conflict'),
      readLocalMachineId: async () => MACHINE_ID,
    }),
    (error) => error.code === 'github_config_conflict',
  );
  assert.deepEqual(conflictSpecs, [], 'a conflicting root spawns nothing');
});

test('a nonzero child exit is returned and an unspawnable binary is a fixed refusal', async () => {
  const provider = fakeProvider({ accounts: { [ACCOUNT_A]: accountRecord(ACCOUNT_A, 'alpha') } });
  const nonzero = (file, args, options) => {
    const child = new EventEmitter();
    void file; void args; void options;
    process.nextTick(() => child.emit('close', 3, null));
    return child;
  };
  assert.equal(
    await runGithubLauncher({ argv: ['repo', 'view'], env: boundEnv(ACCOUNT_A), provider, spawn: nonzero, readLocalMachineId: async () => MACHINE_ID }),
    3,
  );

  // A signal-terminated child keeps its 128 + N convention.
  const signalled = (file, args, options) => {
    const child = new EventEmitter();
    void file; void args; void options;
    queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
    return child;
  };
  assert.equal(
    await runGithubLauncher({ argv: ['repo', 'view'], env: boundEnv(ACCOUNT_A), provider, spawn: signalled, readLocalMachineId: async () => MACHINE_ID }),
    143,
  );

  const failing = () => { throw new Error('ENOENT'); };
  await assert.rejects(
    () => runGithubLauncher({ argv: ['repo', 'view'], env: boundEnv(ACCOUNT_A), provider, spawn: failing, readLocalMachineId: async () => MACHINE_ID }),
    (error) => error.code === 'cli_unqualified',
  );

  const inheritedConfig = { ...boundEnv(ACCOUNT_A), GH_CONFIG_DIR: '/other/root' };
  await assert.rejects(
    () => runGithubLauncher({ argv: ['repo', 'view'], env: inheritedConfig, provider, spawn: recordingSpawn([], 'conflict'), readLocalMachineId: async () => MACHINE_ID }),
    (error) => error.code === 'github_config_conflict',
  );

  const noReference = fakeProvider({ accounts: { [ACCOUNT_A]: { ...accountRecord(ACCOUNT_A, 'alpha'), nativeGh: null } } });
  await assert.rejects(
    () => runGithubLauncher({ argv: ['repo', 'view'], env: boundEnv(ACCOUNT_A), provider: noReference, spawn: recordingSpawn([], 'missing'), readLocalMachineId: async () => MACHINE_ID }),
    (error) => error.code === 'cli_missing',
  );
});

test('the installer writes both wrappers, is idempotent and refuses unsafe targets', async () => {
  const root = tempDir('memda-gh-install-');
  const home = path.join(root, "ho me'x");
  const fixtureRoot = path.join(root, 'src');
  const fixtureDir = path.join(fixtureRoot, MODULE_REL);
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, 'gh-launcher.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  fs.writeFileSync(path.join(fixtureDir, 'credential-helper.js'), 'process.stdout.write("");\n');

  const paths = resolveGithubPaths({ env: { HOME: home } });
  const result = await ensureGithubLaunchers({ paths, nodePath: process.execPath, sourceRoot: fixtureRoot });
  assert.equal(result.ghBin, paths.ghBin);
  assert.equal(result.credentialHelper, paths.credentialHelper);

  const expected = wrapperScript(process.execPath, path.join(fixtureDir, 'gh-launcher.js'));
  assert.equal(fs.readFileSync(paths.ghBin, 'utf8'), expected);
  assert.ok(expected.includes(OWNED_MARKER));
  assert.equal(fs.statSync(paths.ghBin).mode & 0o777, 0o755);
  assert.equal(fs.statSync(paths.binDir).mode & 0o777, 0o700);
  assert.equal(expected.includes('gho_'), false, 'no credential text in the generated wrapper');

  // Exactly argv, through a path that carries a space and an apostrophe.
  const out = execFileSync(paths.ghBin, ['repo', 'view', 'a b', "c'd", '$HOME'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), ['repo', 'view', 'a b', "c'd", '$HOME']);

  // Idempotent: a second install leaves the same bytes.
  const before = fs.readFileSync(paths.ghBin, 'utf8');
  await ensureGithubLaunchers({ paths, nodePath: process.execPath, sourceRoot: fixtureRoot });
  assert.equal(fs.readFileSync(paths.ghBin, 'utf8'), before);

  // A file this app does not own is never overwritten.
  fs.writeFileSync(paths.ghBin, '#!/bin/sh\necho native\n', { mode: 0o755 });
  await assert.rejects(
    () => ensureGithubLaunchers({ paths, nodePath: process.execPath, sourceRoot: fixtureRoot }),
    (error) => error.code === 'github_config_conflict',
  );
  assert.equal(fs.readFileSync(paths.ghBin, 'utf8'), '#!/bin/sh\necho native\n');

  // A symlinked leaf target is refused too.
  fs.rmSync(paths.ghBin);
  fs.symlinkSync('/bin/true', paths.ghBin);
  await assert.rejects(
    () => ensureGithubLaunchers({ paths, nodePath: process.execPath, sourceRoot: fixtureRoot }),
    (error) => error.code === 'github_config_conflict',
  );

  // A symlinked ancestor directory is refused rather than followed out of the owned root.
  const elsewhere = tempDir('memda-gh-elsewhere-');
  const linkedHome = path.join(root, 'linked-home');
  fs.mkdirSync(linkedHome, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(linkedHome, '.memda'));
  await assert.rejects(
    () => ensureGithubLaunchers({
      paths: resolveGithubPaths({ env: { HOME: linkedHome } }),
      nodePath: process.execPath,
      sourceRoot: fixtureRoot,
    }),
    (error) => error.code === 'github_config_conflict',
  );

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(elsewhere, { recursive: true, force: true });
});

test('the installer requires the fixed header, repairs a non-executable wrapper and never adopts a collision', async () => {
  const root = tempDir('memda-gh-install-guards-');
  const home = path.join(root, 'home');
  const fixtureRoot = path.join(root, 'src');
  const fixtureDir = path.join(fixtureRoot, MODULE_REL);
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, 'gh-launcher.js'), 'process.stdout.write("");\n');
  fs.writeFileSync(path.join(fixtureDir, 'credential-helper.js'), 'process.stdout.write("");\n');

  const paths = resolveGithubPaths({ env: { HOME: home } });
  const install = (options = {}) => ensureGithubLaunchers({
    paths, nodePath: process.execPath, sourceRoot: fixtureRoot, ...options,
  });
  await install();
  const expectedGh = wrapperScript(process.execPath, path.join(fixtureDir, 'gh-launcher.js'));
  assert.equal(fs.readFileSync(paths.ghBin, 'utf8'), expectedGh);

  // A file that merely CONTAINS the marker is not an owned wrapper: the marker must be the header's
  // second line, so arbitrary foreign content is never rewritten.
  const foreign = `#!/bin/sh\necho foreign\n${OWNED_MARKER}\n`;
  fs.writeFileSync(paths.ghBin, foreign, { mode: 0o755 });
  await assert.rejects(install, (error) => error.code === 'github_config_conflict');
  assert.equal(fs.readFileSync(paths.ghBin, 'utf8'), foreign, 'the foreign file is left untouched');

  // The same content with a non-executable mode is repaired, so "installed" never means "unusable".
  fs.rmSync(paths.ghBin);
  await install();
  fs.chmodSync(paths.ghBin, 0o644);
  await install();
  assert.equal(fs.readFileSync(paths.ghBin, 'utf8'), expectedGh, 'the content is unchanged');
  assert.equal(fs.statSync(paths.ghBin).mode & 0o777, 0o755, 'and the wrapper is executable again');

  // A temp name that ALREADY exists is somebody else's file: the install refuses and never unlinks it.
  fs.rmSync(paths.ghBin);
  const collision = path.join(paths.binDir, `.gh.tmp-${process.pid}-deadbe`);
  fs.writeFileSync(collision, 'not ours\n');
  await assert.rejects(
    () => install({ randomBytes: () => Buffer.from([0xde, 0xad, 0xbe]) }),
    (error) => error.code === 'github_config_conflict',
  );
  assert.equal(fs.readFileSync(collision, 'utf8'), 'not ours\n', 'the pre-existing collision survives');

  // A wrapper path that is not exactly <binDir>/gh is refused before anything is created.
  const elsewhere = path.join(root, 'elsewhere');
  await assert.rejects(
    () => ensureGithubLaunchers({
      paths: { ...paths, ghBin: path.join(elsewhere, 'gh') },
      nodePath: process.execPath,
      sourceRoot: fixtureRoot,
    }),
    (error) => error.code === 'github_config_conflict',
  );
  assert.equal(fs.existsSync(elsewhere), false, 'no outside-root directory is created');

  // The referenced modules must exist (fixed cli_missing) and node must be executable (cli_unqualified).
  const emptyRoot = path.join(root, 'empty-src');
  fs.mkdirSync(path.join(emptyRoot, MODULE_REL), { recursive: true });
  await assert.rejects(
    () => ensureGithubLaunchers({ paths, nodePath: process.execPath, sourceRoot: emptyRoot }),
    (error) => error.code === 'cli_missing',
  );
  const notExecutable = path.join(root, 'node-not-executable');
  fs.writeFileSync(notExecutable, '#!/bin/sh\n', { mode: 0o644 });
  await assert.rejects(
    () => ensureGithubLaunchers({ paths, nodePath: notExecutable, sourceRoot: fixtureRoot }),
    (error) => error.code === 'cli_unqualified',
  );
  assert.equal(fs.existsSync(paths.ghBin), false, 'a refused install writes no wrapper');

  fs.rmSync(root, { recursive: true, force: true });
});

test('the owned wrapper delivers the credential protocol through real `git credential fill`', async () => {
  const root = tempDir('memda-gh-credential-');
  const home = path.join(root, "ho me'x");
  const fixtureRoot = path.join(root, 'src');
  const fixtureDir = path.join(fixtureRoot, MODULE_REL);
  fs.mkdirSync(fixtureDir, { recursive: true });
  // The installer now confirms BOTH referenced modules exist before writing, so the synthetic world
  // carries the launcher module too (this test only ever execs the credential helper).
  fs.writeFileSync(path.join(fixtureDir, 'gh-launcher.js'), "'use strict';\n");
  const helperModule = require.resolve('../github/credential-helper');
  fs.writeFileSync(path.join(fixtureDir, 'credential-helper.js'), [
    "'use strict';",
    `const helper = require(${JSON.stringify(helperModule)});`,
    `const ACCOUNT_ID = ${JSON.stringify(ACCOUNT_A)};`,
    `const MACHINE_ID = ${JSON.stringify(MACHINE_ID)};`,
    "const TOKEN = 'gho_di_fixture_sentinel';",
    'const provider = {',
    '  machineId: MACHINE_ID,',
    '  store: {',
    '    async getAccount(accountId) {',
    '      if (accountId !== ACCOUNT_ID) return null;',
    "      return { accountId, login: 'example-user', enabled: true, machineId: MACHINE_ID, configDir: '/synthetic/profile' };",
    '    },',
    '  },',
    '  native: { async withGithubCredential(_request, consume) { return consume(TOKEN); } },',
    '};',
    'helper.main({',
    '  argv: process.argv.slice(2),',
    '  provider,',
    '  readLocalMachineId: async () => MACHINE_ID,',
    '}).then((code) => { process.exitCode = code; });',
    '',
  ].join('\n'));

  const paths = resolveGithubPaths({ env: { HOME: home } });
  const installed = await ensureGithubLaunchers({ paths, nodePath: process.execPath, sourceRoot: fixtureRoot });

  const globalConfig = path.join(root, 'gitconfig');
  fs.writeFileSync(globalConfig, '');
  const baseEnv = {
    HOME: home,
    PATH: [process.env.PATH, '/usr/bin', '/bin'].filter(Boolean).join(':'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
  };
  const env = buildGithubSessionEnv({
    baseEnv,
    selection: { accountId: ACCOUNT_A, machineId: MACHINE_ID, revision: 7, login: 'example-user' },
    helperPath: installed.credentialHelper,
  });

  const filled = spawnSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\nusername=example-user\n\n',
    // The REAL `git credential fill` still runs, but with the managed Git context stripped
    // (GIT_DIR/GIT_WORK_TREE/...) so an ambient git invocation can never redirect it: the
    // GIT_CONFIG indexed helper selection built above (GIT_CONFIG_COUNT/KEY_n/VALUE_n) survives.
    env: sanitizedGitEnv(env),
    encoding: 'utf8',
  });
  assert.equal(filled.status, 0, filled.stderr);
  assert.match(filled.stdout, /username=example-user/);
  assert.match(filled.stdout, /password=gho_di_fixture_sentinel/);

  // Git runs a helper through the shell (`sh -c "<value> <verb>"`); mirror that exactly.
  const runHelper = (verb, input, helperEnv) => spawnSync(
    '/bin/sh',
    ['-c', `exec ${posixSingleQuote(installed.credentialHelper)} "$@"`, 'sh', verb],
    { input, env: helperEnv, encoding: 'utf8' },
  );

  // A foreign host gets an empty answer (and this fixture would print its sentinel otherwise).
  const foreign = runHelper('get', 'protocol=https\nhost=gitlab.com\n\n', env);
  assert.equal(foreign.status, 0, foreign.stderr);
  assert.equal(foreign.stdout, '');

  // A login that is not the selected one gets nothing.
  const wrongLogin = runHelper('get', 'protocol=https\nhost=github.com\nusername=someone-else\n\n', env);
  assert.equal(wrongLogin.status, 0, wrongLogin.stderr);
  assert.equal(wrongLogin.stdout, '');

  // No binding at all: a refusal, never a fallback to a default account.
  const unbound = runHelper('get', 'protocol=https\nhost=github.com\n\n', { ...baseEnv });
  assert.equal(unbound.status, 1);
  assert.equal(unbound.stdout, '');
  assert.match(unbound.stderr, /account_required/);

  // A binding that names another machine is refused before any lookup.
  const mismatched = runHelper('get', 'protocol=https\nhost=github.com\n\n', { ...env, MEMDA_GITHUB_OWNER_MACHINE_ID: 'other-machine' });
  assert.equal(mismatched.status, 1);
  assert.equal(mismatched.stdout, '');
  assert.match(mismatched.stderr, /account_machine_mismatch/);

  // A revision that is not the canonical decimal of a safe integer is refused, never rounded and
  // never defaulted: an empty value, a leading zero, or anything past 2^53-1 (the fixture WOULD
  // print its sentinel token if the lookup ran, so the empty stdout proves no lookup happened).
  for (const revision of ['', '07', '9007199254740993', '99999999999999999999', '1e3', '-1', '1.0']) {
    const badRevision = runHelper('get', 'protocol=https\nhost=github.com\n\n', { ...env, MEMDA_GITHUB_BINDING_REVISION: revision });
    assert.equal(badRevision.status, 1, `revision ${JSON.stringify(revision)}`);
    assert.equal(badRevision.stdout, '');
    assert.match(badRevision.stderr, /account_required/, `revision ${JSON.stringify(revision)}`);
  }

  // store/erase never mutate anything.
  for (const verb of ['store', 'erase']) {
    const result = runHelper(verb, 'protocol=https\nhost=github.com\nusername=example-user\npassword=gho_x\n\n', env);
    assert.equal(result.status, 0, verb);
    assert.equal(result.stdout, '');
  }

  fs.rmSync(root, { recursive: true, force: true });
});

test('buildAgentShellEnv resolves the owned bin through the install-root policy', () => {
  withFakeHome(({ root, home, module }) => {
    const installRoot = path.join(root, 'instance');
    // The expectation comes from the ONE install-root policy, never a re-spelled layout: the same
    // resolver `buildAgentShellEnv` itself calls decides where the owned bin lives.
    const { binDir } = resolveGithubPaths({ env: { HOME: home, MEMDA_INSTALL_ROOT: installRoot } });
    fs.mkdirSync(binDir, { recursive: true });
    const env = module.buildAgentShellEnv(
      { HOME: home, MEMDA_INSTALL_ROOT: installRoot },
      { baseEnv: { PATH: '/usr/bin' } },
    );
    assert.equal(env.PATH, `${binDir}:/usr/bin`);
  });
});

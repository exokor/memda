'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const credentials = require('../lib/credential-snapshot');

test('credential snapshot refreshes asynchronously and exposes immutable cached state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-credentials-'));
  const slackPath = path.join(dir, 'slack.json');
  const geminiPath = path.join(dir, 'gemini.json');
  fs.writeFileSync(slackPath, JSON.stringify({ access_token: 'slack-test' }));
  fs.writeFileSync(geminiPath, JSON.stringify({ access_token: 'gemini-test', expiry_date: Date.now() + 1000 }));
  try {
    await credentials.refreshCredentialSnapshot({ slackPath, geminiPath });
    const snapshot = credentials.getCredentialSnapshot();
    assert.equal(snapshot.slack.access_token, 'slack-test');
    assert.equal(snapshot.gemini.access_token, 'gemini-test');
    assert.equal(Object.isFrozen(snapshot), true);
  } finally {
    credentials.stopCredentialSnapshot();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('credential snapshot retains last-known-good data when JSON is malformed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-credentials-malformed-'));
  const slackPath = path.join(dir, 'slack.json');
  const geminiPath = path.join(dir, 'gemini.json');
  fs.writeFileSync(slackPath, JSON.stringify({ access_token: 'known-slack' }));
  fs.writeFileSync(geminiPath, JSON.stringify({ access_token: 'known-gemini' }));
  try {
    await credentials.refreshCredentialSnapshot({ slackPath, geminiPath });
    const knownGood = credentials.getCredentialSnapshot();
    fs.writeFileSync(slackPath, '{"access_token":');

    await assert.rejects(
      credentials.refreshCredentialSnapshot({ slackPath, geminiPath }),
      SyntaxError,
    );
    assert.strictEqual(credentials.getCredentialSnapshot(), knownGood);
  } finally {
    credentials.stopCredentialSnapshot();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('credential snapshot retains last-known-good data on non-ENOENT read failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-credentials-io-'));
  const slackPath = path.join(dir, 'slack.json');
  const geminiPath = path.join(dir, 'gemini.json');
  fs.writeFileSync(slackPath, JSON.stringify({ access_token: 'known-slack' }));
  fs.writeFileSync(geminiPath, JSON.stringify({ access_token: 'known-gemini' }));
  const originalReadFile = fsPromises.readFile;
  try {
    await credentials.refreshCredentialSnapshot({ slackPath, geminiPath });
    const knownGood = credentials.getCredentialSnapshot();
    fsPromises.readFile = async (filePath, ...args) => {
      if (filePath === slackPath) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return originalReadFile.call(fsPromises, filePath, ...args);
    };

    await assert.rejects(
      credentials.refreshCredentialSnapshot({ slackPath, geminiPath }),
      (error) => error.code === 'EACCES',
    );
    assert.strictEqual(credentials.getCredentialSnapshot(), knownGood);
  } finally {
    fsPromises.readFile = originalReadFile;
    credentials.stopCredentialSnapshot();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('credential snapshot treats missing optional credential files as absent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-credentials-missing-'));
  try {
    await credentials.refreshCredentialSnapshot({
      slackPath: path.join(dir, 'missing-slack.json'),
      geminiPath: path.join(dir, 'missing-gemini.json'),
      pathValue: '',
    });
    const snapshot = credentials.getCredentialSnapshot();
    assert.equal(snapshot.slack, null);
    assert.equal(snapshot.gemini, null);
  } finally {
    credentials.stopCredentialSnapshot();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The provider-owned
// GitHub account store and native credential boundary, exercised entirely with an
// injected child process. No real account, CLI, network or HOME file is touched --
// every fixture lives under os.tmpdir() and never reads the host's gh config.
require('node:test').describe('GitHub account store (integration)', () => {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { resolveGithubPaths } = require('@memda/shared/github-paths');
  const { createGithubNative } = require('../github/native');
  const { createGithubAccountStore } = require('../github/accounts');

  const VERSION_STDOUT = 'gh version 2.103.3 (2026-10-26)\nhttps://github.com/cli/cli/releases/tag/v2.103.3\n';
  const TOKEN_SENTINEL = 'ghp_wp0_private_token_sentinel';
  const IDS = { alpha: 12345, beta: 67890 };

  function deferred() {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  }

  // A synthetic machine: a temp HOME with a gh config root, a fake native gh file and
  // an injected child executor. Never a real gh, never the host's ~/.config/gh.
  function makeWorld({ onVerify = null } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-github-store-'));
    const home = path.join(tmp, 'home');
    const configDir = path.join(home, '.config', 'gh');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'hosts.yml'), [
      'github.com:',
      '    user: alpha',
      `    oauth_token: ${TOKEN_SENTINEL}`,
      '    users:',
      '        alpha:',
      `            oauth_token: ${TOKEN_SENTINEL}`,
      '        beta:',
      `            oauth_token: ${TOKEN_SENTINEL}`,
      '',
    ].join('\n'));
    // `native-cli` is an arbitrary fixture folder name, never a real project layout segment.
    const nativeCliDir = path.join(tmp, 'native-cli');
    fs.mkdirSync(nativeCliDir, { recursive: true });
    const ghPath = path.join(nativeCliDir, 'gh');
    // A compiled binary magic: a `#!` script would (correctly) be rejected as a wrapper.
    fs.writeFileSync(ghPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
    fs.chmodSync(ghPath, 0o755);

    const calls = [];
    const env = { HOME: home, PATH: nativeCliDir };
    let lastLogin = null;
    const execFile = async (file, args, options) => {
      calls.push({ file, args, env: options && options.env });
      if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
      if (args[0] === 'auth') {
        lastLogin = args[args.indexOf('--user') + 1];
        return { stdout: `${TOKEN_SENTINEL}\n`, stderr: '' };
      }
      if (args[0] === 'api') {
        if (args[1] === '/user') {
          if (onVerify) await onVerify();
          return { stdout: JSON.stringify({ id: IDS[lastLogin] || 1, login: lastLogin }), stderr: '' };
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      throw new Error(`unexpected child: ${args[0]}`);
    };
    const paths = resolveGithubPaths({ env });
    return { tmp, home, configDir, ghPath, env, calls, paths, execFile, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
  }

  function makeNative(world, overrides = {}) {
    return createGithubNative({ env: world.env, paths: world.paths, execFile: world.execFile, ...overrides });
  }

  // native <- injected account lookup: the store is created with a native whose lookup
  // closes over the store (the same wiring the provider will use), keeping the module
  // dependency acyclic (native never requires the store).
  function makeWired(world, overrides = {}) {
    let store = null;
    const native = createGithubNative({
      env: world.env,
      paths: world.paths,
      execFile: world.execFile,
      lookupAccount: (id) => store.getAccount(id),
      ...overrides,
    });
    store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native, clock: () => new Date(0), randomUUID: () => 'acct-1' });
    return { store, native };
  }

  test('list is read-only: it discovers the effective native root and never writes or logs in', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date('2026-01-01T00:00:00Z') });
      const list = await store.listGithubAccounts();
      assert.equal(list.machineId, 'MACHINE-1');
      assert.equal(list.revision, 0);
      assert.deepEqual(list.candidates.map((c) => c.login).sort(), ['alpha', 'beta']);
      for (const candidate of list.candidates) {
        assert.equal(candidate.host, 'github.com');
        assert.match(candidate.nativeProfileId, /^ghp_[0-9a-f]{32}$/);
        assert.equal(candidate.configDir, undefined, 'a candidate never exposes a raw path');
      }
      assert.equal(JSON.stringify(list).includes(TOKEN_SENTINEL), false, 'no credential in the public list');
      assert.equal(fs.existsSync(world.paths.accountFile), false, 'listing never writes metadata');
      assert.deepEqual(world.calls, [], 'listing never runs the CLI (no auth status, no network)');
    } finally {
      world.cleanup();
    }
  });

  test('adopt qualifies the binary, verifies /user and stores only immutable token-free facts', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date('2026-01-01T00:00:00Z'), randomUUID: () => 'acct-1' });
      const list = await store.listGithubAccounts();
      const adopted = await store.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 });
      assert.equal(adopted.accountId, 'acct-1');
      assert.equal(adopted.login, 'alpha');
      assert.equal(adopted.githubUserId, '12345', 'the immutable numeric identity is stored');
      assert.equal(adopted.enabled, true);

      // No login was ever started: only `--version`, `auth token` and `api /user`.
      for (const call of world.calls) assert.notDeepEqual(call.args.slice(0, 2), ['auth', 'login']);
      assert.equal(world.calls.some((c) => c.args[0] === '--version'), true);
      assert.equal(world.calls.some((c) => c.args[0] === 'auth' && c.args[1] === 'token'), true);

      // The public projection strips the private config root and never carries a token.
      const projected = JSON.stringify(await store.listGithubAccounts());
      assert.equal(projected.includes(TOKEN_SENTINEL), false);
      assert.equal(projected.includes(world.configDir), false);
      assert.equal(projected.includes('"configDir"'), false);

      // The on-disk metadata holds the root reference but never the credential.
      const onDisk = fs.readFileSync(world.paths.accountFile, 'utf8');
      assert.equal(onDisk.includes(TOKEN_SENTINEL), false);
      assert.equal(onDisk.includes(world.configDir), true, 'the private root reference is stored');
      assert.equal((fs.statSync(world.paths.accountFile).mode & 0o777), 0o600, 'metadata is 0600');
      assert.equal((fs.statSync(world.paths.stateDir).mode & 0o777), 0o700, 'state dir is 0700');
    } finally {
      world.cleanup();
    }
  });

  test('adopt rejects a wrong identity and an unknown reference with fixed structured errors', async () => {
    const world = makeWorld();
    try {
      const native = createGithubNative({
        env: world.env,
        paths: world.paths,
        execFile: async (file, args, options) => {
          if (args[0] === 'api' && args[1] === '/user') return { stdout: JSON.stringify({ id: 12345, login: 'somebody-else' }), stderr: '' };
          return world.execFile(file, args, options);
        },
      });
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native, clock: () => new Date(0), randomUUID: () => 'acct-x' });
      const list = await store.listGithubAccounts();
      await assert.rejects(
        store.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 }),
        (error) => error.code === 'account_mismatch' && error.message === 'The GitHub identity does not match the selected account.',
      );
      // An unknown enumerated reference is rejected without touching the CLI.
      const before = world.calls.length;
      await assert.rejects(
        store.adoptGithubAccount({ nativeProfileId: 'ghp_00000000000000000000000000000000', login: 'alpha', expectedRevision: 0 }),
        (error) => error.code === 'account_unknown',
      );
      assert.equal(world.calls.length, before, 'an unknown reference never runs the CLI');
    } finally {
      world.cleanup();
    }
  });

  test('a failed credential lookup is projected as a structured error with no child output', async () => {
    const world = makeWorld();
    try {
      const { store, native } = makeWired(world);
      const list = await store.listGithubAccounts();
      await store.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 });
      await assert.rejects(
        native.withGithubCredential({ accountId: 'acct-1' }, async () => {
          // A failing consumer must never surface raw child output or the token.
          throw Object.assign(new Error('boom'), { stdout: 'SECRET-CHILD-OUTPUT', stderr: `SECRET ${TOKEN_SENTINEL}` });
        }),
        (error) => error.code === 'network_unavailable'
          && !JSON.stringify(error).includes('SECRET')
          && !error.message.includes(TOKEN_SENTINEL),
      );
      await assert.rejects(
        native.withGithubCredential({ accountId: 'acct-1' }, async () => {
          // A code that is NOT in the allowlist -- and a token riding on the error -- must
          // be discarded, never passed through.
          const e = new Error(`leak ${TOKEN_SENTINEL}`);
          e.code = 'made_up_code';
          e.token = TOKEN_SENTINEL;
          throw e;
        }),
        (error) => error.code === 'network_unavailable'
          && !JSON.stringify(error).includes(TOKEN_SENTINEL)
          && !error.message.includes(TOKEN_SENTINEL),
      );
      await assert.rejects(
        native.withGithubCredential({ accountId: 'acct-1' }, async () => {
          // An ALLOWLISTED code still travels alone: the fresh error is rebuilt from the code,
          // so the hostile message/stdout/stderr/token fields never survive.
          const e = new Error(`leak ${TOKEN_SENTINEL}`);
          e.code = 'reconnect_required';
          e.stdout = TOKEN_SENTINEL;
          e.stderr = TOKEN_SENTINEL;
          e.token = TOKEN_SENTINEL;
          throw e;
        }),
        (error) => error.code === 'reconnect_required'
          && error.message === 'Reconnect the GitHub account.'
          && !JSON.stringify(error).includes(TOKEN_SENTINEL),
      );
      await assert.rejects(native.withGithubCredential({ accountId: 'missing' }, async () => 'never'), (error) => error.code === 'account_unknown');
    } finally {
      world.cleanup();
    }
  });

  test('disconnect tombstones the account and clears every binding that pointed at it', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0), randomUUID: () => 'acct-1' });
      const list = await store.listGithubAccounts();
      const adopted = await store.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 });
      let current = await store.setGithubBinding({ scope: 'machine', accountId: adopted.accountId, expectedRevision: 1 });
      // The project scope key is an origin remote; only the canonical key is persisted.
      current = await store.setGithubBinding({ scope: 'project', scopeKey: 'git@github.com:Example/Repo.git', accountId: adopted.accountId, expectedRevision: current.revision });
      assert.equal(current.bindings.machine, 'acct-1');
      assert.equal(current.bindings.projects['github.com/example/repo'], 'acct-1');

      // A non-GitHub or credential-bearing remote is never accepted as a project key.
      await assert.rejects(
        store.setGithubBinding({ scope: 'project', scopeKey: 'https://user:pass@github.com/Example/Repo.git', accountId: adopted.accountId, expectedRevision: current.revision }),
        (error) => error.code === 'invalid_argument',
      );
      await assert.rejects(
        store.setGithubBinding({ scope: 'project', scopeKey: 'https://gitlab.com/Example/Repo.git', accountId: adopted.accountId, expectedRevision: current.revision }),
        (error) => error.code === 'invalid_argument',
      );

      const after = await store.disconnectGithubAccount({ accountId: adopted.accountId, expectedRevision: current.revision });
      assert.equal(after.bindings.machine, null);
      assert.deepEqual(after.bindings.projects, {});
      assert.equal(after.accounts.length, 1, 'the row survives as a tombstone');
      assert.equal(after.accounts[0].enabled, false);

      // A stale write against the pre-disconnect revision is rejected.
      await assert.rejects(
        store.setGithubBinding({ scope: 'machine', accountId: 'acct-1', expectedRevision: current.revision }),
        (error) => error.code === 'revision_conflict',
      );
      // A tombstoned account is never re-bound.
      await assert.rejects(
        store.setGithubBinding({ scope: 'machine', accountId: 'acct-1', expectedRevision: after.revision }),
        (error) => error.code === 'account_disabled',
      );
    } finally {
      world.cleanup();
    }
  });

  test('two store instances share one file, and a stale completion cannot overwrite a disconnect', async () => {
    const world = makeWorld();
    try {
      let counter = 0;
      const mkStore = () => createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0), randomUUID: () => `acct-${++counter}` });
      const storeA = mkStore();
      const storeB = mkStore();
      const list = await storeA.listGithubAccounts();
      const adopted = await storeA.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 });

      // Both instances serialized on the SAME file see one consistent world.
      const [a, b] = await Promise.all([storeA.listGithubAccounts(), storeB.listGithubAccounts()]);
      assert.equal(a.revision, b.revision);
      assert.deepEqual(a.accounts.map((x) => x.accountId), b.accounts.map((x) => x.accountId));

      // Two store instances in ONE process serialize on the shared per-file queue, and a
      // network verification is deliberately run OUTSIDE it, so a real disconnect on a
      // second store is never blocked behind the verification. A reconnect that is still
      // verifying must not resurrect the account that disconnect tombstoned: the writer
      // re-enters the queue, re-reads and re-checks the revision before writing.
      const entered = deferred();
      const gate = deferred();
      const reconnectingNative = createGithubNative({
        env: world.env,
        paths: world.paths,
        execFile: async (file, args, options) => {
          if (args[0] === 'api' && args[1] === '/user') {
            entered.resolve();
            await gate.promise;
            return { stdout: JSON.stringify({ id: 12345, login: 'alpha' }), stderr: '' };
          }
          return world.execFile(file, args, options);
        },
      });
      const storeC = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: reconnectingNative, clock: () => new Date(0), randomUUID: () => 'acct-reconnect' });
      const reconnect = storeC.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 1 });
      await entered.promise; // causal barrier: verification has begun

      // A REAL second store disconnects at revision 1 while the reconnect is verifying.
      // (If the verification still held the queue this await would deadlock.)
      const afterDisconnect = await storeB.disconnectGithubAccount({ accountId: adopted.accountId, expectedRevision: 1 });
      assert.equal(afterDisconnect.accounts[0].enabled, false);

      gate.resolve();
      await assert.rejects(reconnect, (error) => error.code === 'revision_conflict');

      const finalSnapshot = await storeA.getSnapshot();
      assert.equal(finalSnapshot.accounts[0].enabled, false, 'the tombstone survives the stale completion');
      assert.equal(finalSnapshot.bindings.machine, null);
      assert.equal(finalSnapshot.revision, afterDisconnect.revision, 'the stale completion wrote nothing');
      assert.equal(adopted.accountId, 'acct-1');
    } finally {
      world.cleanup();
    }
  });

  test('a malformed or wrong-machine metadata file is a structured error, never a silent empty world', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0) });
      fs.mkdirSync(world.paths.stateDir, { recursive: true });
      fs.writeFileSync(world.paths.accountFile, '{ not json');
      await assert.rejects(store.listGithubAccounts(), (error) => error.code === 'github_config_conflict');

      fs.writeFileSync(world.paths.accountFile, JSON.stringify({ version: 1, revision: 3, ownerMachineId: 'OTHER-MACHINE', accounts: [], bindings: {} }));
      await assert.rejects(store.listGithubAccounts(), (error) => error.code === 'account_machine_mismatch');
    } finally {
      world.cleanup();
    }
  });

  test('an unknown or credential-shaped field in the world fails closed instead of being reserialized', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0) });
      const listed = await store.listGithubAccounts();
      const profileId = listed.candidates[0].nativeProfileId;
      const base = {
        version: 1,
        revision: 1,
        ownerMachineId: 'MACHINE-1',
        nativeGh: { path: '/synthetic/native/gh', version: '2.103.3' },
        nativeProfiles: { [profileId]: { configDir: world.configDir, source: 'native' } },
        accounts: [{
          accountId: 'acct-1', profileId, provider: 'github', host: 'github.com', githubUserId: '12345',
          login: 'alpha', enabled: true, verifiedAt: null, lastApiOutcome: 'ok', storage: 'unknown',
        }],
        bindings: { machine: null, projects: {} },
      };

      // A valid world round-trips.
      fs.mkdirSync(world.paths.stateDir, { recursive: true });
      fs.writeFileSync(world.paths.accountFile, JSON.stringify(base));
      assert.equal((await store.listGithubAccounts()).accounts.length, 1);

      const cases = {
        'credential key on an account': { ...base, accounts: [{ ...base.accounts[0], oauth_token: 'ghp_injected' }] },
        'unknown account field': { ...base, accounts: [{ ...base.accounts[0], extra: 1 }] },
        'negative revision': { ...base, revision: -1 },
        'float revision': { ...base, revision: 1.5 },
        'duplicate account id': { ...base, accounts: [base.accounts[0], { ...base.accounts[0] }] },
        'non-numeric user id': { ...base, accounts: [{ ...base.accounts[0], githubUserId: 'abc' }] },
        'unknown profile reference': { ...base, accounts: [{ ...base.accounts[0], profileId: 'ghp_00000000000000000000000000000000' }] },
        'unknown profile field': { ...base, nativeProfiles: { [profileId]: { configDir: world.configDir, source: 'native', token: 'x' } } },
        'non-canonical project key': { ...base, bindings: { machine: null, projects: { 'github.com/Example/Repo': 'acct-1' } } },
        'project binding to an unknown account': { ...base, bindings: { machine: null, projects: { 'github.com/example/repo': 'acct-missing' } } },
      };
      for (const [name, value] of Object.entries(cases)) {
        fs.writeFileSync(world.paths.accountFile, JSON.stringify(value));
        await assert.rejects(store.listGithubAccounts(), (error) => error.code === 'github_config_conflict', name);
      }
    } finally {
      world.cleanup();
    }
  });

  test('the state dir is enforced to 0700 even when it already exists looser', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0), randomUUID: () => 'acct-1' });
      fs.mkdirSync(world.paths.stateDir, { recursive: true, mode: 0o755 });
      fs.chmodSync(world.paths.stateDir, 0o755);
      assert.equal(fs.statSync(world.paths.stateDir).mode & 0o777, 0o755, 'precondition: a loose dir');
      const list = await store.listGithubAccounts();
      await store.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 });
      assert.equal(fs.statSync(world.paths.stateDir).mode & 0o777, 0o700, 'a write tightens the owned dir');
    } finally {
      world.cleanup();
    }
  });

  test('a symlinked metadata file is refused', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0) });
      fs.mkdirSync(world.paths.stateDir, { recursive: true });
      const real = path.join(world.tmp, 'real.json');
      fs.writeFileSync(real, JSON.stringify({ version: 1, revision: 0, ownerMachineId: 'MACHINE-1', accounts: [], bindings: {} }));
      fs.symlinkSync(real, world.paths.accountFile);
      await assert.rejects(store.listGithubAccounts(), (error) => error.code === 'github_config_conflict');
    } finally {
      world.cleanup();
    }
  });

  test('every metadata write REQUIRES a non-negative integer expectedRevision', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0), randomUUID: () => 'acct-1' });
      const list = await store.listGithubAccounts();
      const nativeProfileId = list.candidates[0].nativeProfileId;
      const adopted = await store.adoptGithubAccount({ nativeProfileId, login: 'alpha', expectedRevision: 0 });

      // Omission cannot switch the optimistic guard off: a missing / non-integer / negative
      // revision is a malformed request, and it is rejected before anything is read or written.
      for (const bad of [undefined, null, 1.5, -1, '1', '0', {}, true, NaN]) {
        const label = String(bad);
        await assert.rejects(
          store.adoptGithubAccount({ nativeProfileId, login: 'alpha', expectedRevision: bad }),
          (error) => error.code === 'invalid_argument', `adopt ${label}`,
        );
        await assert.rejects(
          store.setGithubBinding({ scope: 'machine', accountId: adopted.accountId, expectedRevision: bad }),
          (error) => error.code === 'invalid_argument', `set ${label}`,
        );
        await assert.rejects(
          store.disconnectGithubAccount({ accountId: adopted.accountId, expectedRevision: bad }),
          (error) => error.code === 'invalid_argument', `disconnect ${label}`,
        );
      }
      // None of the rejected calls mutated the world, and a stale-but-well-formed revision is
      // still reported as a conflict rather than a malformed request.
      const snapshot = await store.getSnapshot();
      assert.equal(snapshot.revision, 1, 'no rejected call wrote anything');
      assert.equal(snapshot.accounts[0].enabled, true, 'no rejected call tombstoned the account');
      await assert.rejects(
        store.setGithubBinding({ scope: 'machine', accountId: adopted.accountId, expectedRevision: 0 }),
        (error) => error.code === 'revision_conflict',
      );
    } finally {
      world.cleanup();
    }
  });

  test('a fresh native instance runs the persisted binary reference, never PATH discovery', async () => {
    const world = makeWorld();
    try {
      const first = createGithubNative({ env: world.env, paths: world.paths, execFile: world.execFile });
      const storeA = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: first, clock: () => new Date(0), randomUUID: () => 'acct-1' });
      const list = await storeA.listGithubAccounts();
      await storeA.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 });
      const persistedPath = fs.realpathSync(world.ghPath);
      assert.equal((await storeA.getSnapshot()).nativeGh.path, persistedPath);
      // The internal lookup result carries the private native reference (never a public field).
      assert.deepEqual((await storeA.getAccount('acct-1')).nativeGh, { path: persistedPath, version: '2.103.3' });

      // A HOSTILE PATH offering a different, perfectly qualifiable `gh` must never be selected:
      // a process with no in-memory receipt qualifies the persisted reference and nothing else.
      const decoyDir = path.join(world.tmp, 'hostile-bin');
      fs.mkdirSync(decoyDir, { recursive: true });
      const decoyGh = path.join(decoyDir, 'gh');
      fs.writeFileSync(decoyGh, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
      fs.chmodSync(decoyGh, 0o755);

      const calls2 = [];
      const exec2 = async (file, args) => {
        calls2.push({ file, args });
        if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
        if (args[0] === 'auth') return { stdout: `${TOKEN_SENTINEL}\n`, stderr: '' };
        if (args[0] === 'api') return { stdout: JSON.stringify({ ok: true }), stderr: '' };
        throw new Error(`unexpected child: ${args[0]}`);
      };
      let storeB = null;
      const nativeB = createGithubNative({
        env: { HOME: world.home, PATH: decoyDir },
        paths: world.paths,
        execFile: exec2,
        lookupAccount: (id) => storeB.getAccount(id),
      });
      storeB = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: nativeB, clock: () => new Date(0) });

      const read = await nativeB.runGithubRead({ accountId: 'acct-1', resource: 'repo', owner: 'O', repo: 'R' });
      assert.equal(read.stdout, '{"ok":true}');
      assert.equal(calls2.length > 0, true, 'the retained binary was invoked');
      assert.equal(calls2.every((call) => call.file === persistedPath), true, 'every child ran the persisted reference');
      assert.equal(calls2.some((call) => call.file === decoyGh), false, 'the decoy on PATH was never executed');
    } finally {
      world.cleanup();
    }
  });

  test('a managed profile is registered by its canonical UUID and round-trips through the file', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0) });
      // crypto.randomUUID() mints exactly this shape; the managed Connect flow registers it as-is.
      const profileId = '5e55479d-5e55-4279-8aea-b829fd2779ce';
      const configDir = path.join(world.paths.profileDir, profileId);

      assert.equal(
        await store.registerNativeProfile({ profileId, configDir, source: 'managed', expectedRevision: 0 }),
        1,
        'registration returns the new revision',
      );

      // The written world is one the reader accepts: a fresh read returns the same row.
      const snapshot = await store.getSnapshot();
      assert.equal(snapshot.revision, 1);
      assert.deepEqual(snapshot.nativeProfiles[profileId], { configDir, source: 'managed' });
      assert.deepEqual((await store.listGithubAccounts()).revision, 1, 'the reader accepts the written world');
      assert.equal((fs.statSync(configDir).mode & 0o777), 0o700, 'the managed profile root is private');
      assert.equal((fs.statSync(world.paths.profileDir).mode & 0o777), 0o700, 'the owned profile root is private');
      assert.equal(JSON.stringify(await store.listGithubAccounts()).includes(configDir), false,
        'no raw profile path reaches the public list');

      // The on-disk id is the canonical UUID, and a second write must present the current revision.
      assert.equal(JSON.parse(fs.readFileSync(world.paths.accountFile, 'utf8')).nativeProfiles[profileId].source, 'managed');
      const secondId = '5e5508ec-5e55-44b0-876f-e8513be108eb';
      await assert.rejects(
        store.registerNativeProfile({
          profileId: secondId, configDir: path.join(world.paths.profileDir, secondId), source: 'managed', expectedRevision: 0,
        }),
        (error) => error.code === 'revision_conflict',
      );
      assert.equal((await store.getSnapshot()).revision, 1, 'the stale registration wrote nothing');
    } finally {
      world.cleanup();
    }
  });

  test('an unsafe id, an outside managed root or a mismatched leaf is refused and leaves the file unchanged', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0) });
      const profileRoot = world.paths.profileDir;
      const uuid = '5e55479d-5e55-4279-8aea-b829fd2779ce';
      assert.equal(fs.existsSync(world.paths.accountFile), false, 'precondition: no world yet');

      // An arbitrary / prototype-unsafe / non-canonical id would poison the metadata file -- the
      // reader rejects it, so the writer must reject it first.
      const badIds = {
        'prototype key': '__proto__',
        'constructor key': 'constructor',
        'arbitrary string': 'not-a-profile-id',
        'short hash': 'ghp_abc',
        'uppercase hash': 'ghp_0123456789ABCDEF0123456789ABCDEF',
        'uppercase uuid': '5E55479D-5E55-4279-8AEA-B829FD2779CE',
        'non-rfc variant': '5e55a2e2-5e55-4d97-012a-d85fd4848044',
        'non-string id': 42,
      };
      for (const [name, profileId] of Object.entries(badIds)) {
        await assert.rejects(
          store.registerNativeProfile({
            profileId, configDir: path.join(profileRoot, String(profileId)), source: 'managed', expectedRevision: 0,
          }),
          (error) => error.code === 'invalid_argument', name,
        );
      }

      // A managed root outside the owned profile dir, a mismatched leaf, an unsanctioned source
      // and an omitted revision are all refused.
      const refused = [
        { configDir: path.join(world.tmp, 'outside', uuid) },
        { configDir: path.join(profileRoot, 'someone-elses-dir') },
        { configDir: path.join(profileRoot, uuid), source: 'bogus' },
        { configDir: path.join(profileRoot, uuid), expectedRevision: undefined },
      ];
      for (const overrides of refused) {
        await assert.rejects(
          store.registerNativeProfile({
            profileId: uuid, configDir: path.join(profileRoot, uuid), source: 'managed', expectedRevision: 0, ...overrides,
          }),
          (error) => error.code === 'invalid_argument', JSON.stringify(overrides),
        );
      }

      assert.equal(fs.existsSync(world.paths.accountFile), false, 'a refused registration never writes metadata');
      assert.equal(fs.existsSync(path.join(profileRoot, uuid)), false, 'a refused registration never creates a managed root');
      assert.equal(fs.existsSync(path.join(world.tmp, 'outside')), false, 'an outside path is never created');

      // A symlinked managed root is refused, and the symlink's target is never touched.
      const linkTarget = path.join(world.tmp, 'link-target');
      fs.mkdirSync(linkTarget, { recursive: true });
      fs.mkdirSync(profileRoot, { recursive: true });
      fs.symlinkSync(linkTarget, path.join(profileRoot, uuid));
      await assert.rejects(
        store.registerNativeProfile({
          profileId: uuid, configDir: path.join(profileRoot, uuid), source: 'managed', expectedRevision: 0,
        }),
        (error) => error.code === 'github_config_conflict',
      );
      assert.deepEqual(fs.readdirSync(linkTarget), [], 'the symlink target is never written through');
      assert.equal(fs.existsSync(world.paths.accountFile), false, 'a symlinked managed root writes nothing');
    } finally {
      world.cleanup();
    }
  });

  test('a symlinked INTERMEDIATE owned directory is refused and nothing outside the owned root is created or chmod-ed', async () => {
    const world = makeWorld();
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0) });
      const profileId = '5e55479d-5e55-4279-8aea-b829fd2779ce';
      const outside = path.join(world.tmp, 'outside-root');
      fs.mkdirSync(outside, { recursive: true, mode: 0o755 });
      fs.chmodSync(outside, 0o755);

      // `<stateDir>/github` is a symlink out of the owned root. The leaf below it still lstat's as a
      // plain directory, so only a walk over EVERY owned-root-relative component can catch it -- and
      // it must run BEFORE the profile dir is created or tightened.
      fs.mkdirSync(world.paths.stateDir, { recursive: true });
      fs.symlinkSync(outside, path.join(world.paths.stateDir, 'github'));
      const configDir = path.join(world.paths.profileDir, profileId);
      fs.mkdirSync(configDir, { recursive: true });
      fs.chmodSync(configDir, 0o777); // deliberately loose: the guard must never tighten it

      await assert.rejects(
        store.registerNativeProfile({ profileId, configDir, source: 'managed', expectedRevision: 0 }),
        (error) => error.code === 'github_config_conflict',
      );
      assert.equal(fs.statSync(configDir).mode & 0o777, 0o777, 'a directory outside the owned root is never chmod-ed');
      assert.equal(fs.statSync(outside).mode & 0o777, 0o755, 'the outside folder mode is unchanged');
      assert.equal(fs.existsSync(world.paths.accountFile), false, 'no metadata was written');
    } finally {
      world.cleanup();
    }
  });

  test('a storage IO failure is projected as a static conflict error, never a raw fs error with a private path', async () => {
    const world = makeWorld();
    const originalChmod = fsPromises.chmod;
    const originalRename = fsPromises.rename;
    try {
      const store = createGithubAccountStore({ paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world), clock: () => new Date(0) });
      const profileId = '5e55479d-5e55-4279-8aea-b829fd2779ce';
      const configDir = path.join(world.paths.profileDir, profileId);

      // An unwritable / chmod-refusing filesystem: the raw error names a private absolute path.
      fsPromises.chmod = async (target, ...rest) => {
        if (target === world.paths.profileDir) {
          throw Object.assign(new Error(`EACCES: permission denied, chmod '${world.paths.profileDir}'`), { code: 'EACCES' });
        }
        return originalChmod.call(fsPromises, target, ...rest);
      };
      await assert.rejects(
        store.registerNativeProfile({ profileId, configDir, source: 'managed', expectedRevision: 0 }),
        (error) => error.name === 'GithubError' && error.code === 'github_config_conflict'
          && !error.message.includes('EACCES')
          && !JSON.stringify(error).includes(world.paths.profileDir),
      );
      assert.equal(fs.existsSync(world.paths.accountFile), false, 'a refused registration wrote no partial world');

      // ...and a failing atomic write is projected exactly the same way.
      fsPromises.chmod = originalChmod;
      fsPromises.rename = async (from, to) => {
        throw Object.assign(new Error(`ENOSPC: no space left on device, rename '${from}' -> '${to}'`), { code: 'ENOSPC' });
      };
      await assert.rejects(
        store.registerNativeProfile({ profileId, configDir, source: 'managed', expectedRevision: 0 }),
        (error) => error.name === 'GithubError' && error.code === 'github_config_conflict'
          && !error.message.includes('ENOSPC')
          && !JSON.stringify(error).includes(world.paths.profileDir),
      );
      fsPromises.rename = originalRename;
      assert.equal(fs.existsSync(world.paths.accountFile), false, 'a failed atomic write leaves no metadata');
    } finally {
      fsPromises.chmod = originalChmod;
      fsPromises.rename = originalRename;
      world.cleanup();
    }
  });

  test('a failing atomic write still closes the handle and removes its temp file (existing metadata untouched)', async () => {
    const world = makeWorld();
    const originalOpen = fsPromises.open;
    try {
      let counter = 0;
      const store = createGithubAccountStore({
        paths: world.paths, machineId: 'MACHINE-1', native: makeNative(world),
        clock: () => new Date(0), randomUUID: () => `acct-${++counter}`,
      });
      const list = await store.listGithubAccounts();
      await store.adoptGithubAccount({ nativeProfileId: list.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: 0 });
      assert.equal((await store.getSnapshot()).revision, 1, 'precondition: a metadata file already exists');

      const tempNames = () => fs.readdirSync(world.paths.stateDir).filter((name) => name.includes('.tmp-'));
      const spy = { closed: 0 };
      let stage = null;
      fsPromises.open = async (target, flags, mode) => {
        const handle = await originalOpen.call(fsPromises, target, flags, mode);
        if (flags !== 'wx' || stage === null) return handle;
        return {
          writeFile: async (...args) => {
            if (stage === 'writeFile') throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
            return handle.writeFile(...args);
          },
          sync: async (...args) => {
            if (stage === 'sync') throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
            return handle.sync(...args);
          },
          close: async () => {
            spy.closed += 1;
            if (stage === 'close') {
              // The descriptor IS closed, and then close() still reports a failure.
              await handle.close();
              throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
            }
            return handle.close();
          },
        };
      };

      for (const current of ['writeFile', 'sync', 'close']) {
        stage = current;
        spy.closed = 0;
        await assert.rejects(
          store.disconnectGithubAccount({ accountId: 'acct-1', expectedRevision: 1 }),
          (error) => error.name === 'GithubError' && error.code === 'github_config_conflict'
            && !error.message.includes('EIO'),
          current,
        );
        assert.equal(spy.closed, 1, `${current}: the file handle was closed`);
        assert.deepEqual(tempNames(), [], `${current}: no temp file is left behind`);
      }

      // The pre-existing metadata survives every failed replacement, and the world still reads.
      stage = null;
      const snapshot = await store.getSnapshot();
      assert.equal(snapshot.revision, 1);
      assert.equal(snapshot.accounts[0].enabled, true, 'the failed disconnect wrote nothing');
    } finally {
      fsPromises.open = originalOpen;
      world.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// The native GitHub CLI boundary,
// moved here from the CTM pure-contract suite -- it requires this project's own module and
// builds filesystem fixtures, so it belongs in the integration tier. Every fixture is
// synthetic and lives under os.tmpdir(); the child executor is always injected, so no real
// gh, no real account, no network and no host HOME file is ever touched.
require('node:test').describe('GitHub native boundary (integration)', () => {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { resolveGithubPaths } = require('@memda/shared/github-paths');
  const { createGithubNative } = require('../github/native');

  const VERSION_STDOUT = 'gh version 2.103.3 (2026-10-26)\nhttps://github.com/cli/cli/releases/tag/v2.103.3\n';
  // A compiled binary magic (ELF) so the executable check accepts the fixture; exec is injected.
  const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
  // A sentinel that must never appear in a projected error or a public discovery result.
  const TOKEN_SENTINEL = 'ghp_wp0_private_token_sentinel';

  test('native read API validates enums, encodes paths and clamps limits without a real CLI or network', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-native-'));
    const execFile = async (file, args, options) => {
      calls.push({ file, args, env: options && options.env });
      if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
      if (args[0] === 'auth') return { stdout: 'private-token-value\n', stderr: '' };
      if (args[0] === 'api') return { stdout: '{"ok":true}', stderr: '' };
      throw new Error(`unexpected child: ${args[0]}`);
    };
    try {
      const ghPath = path.join(tempDir, 'gh');
      fs.writeFileSync(ghPath, ELF_MAGIC);
      fs.chmodSync(ghPath, 0o755);
      const profileDir = path.join(tempDir, 'profile');
      fs.mkdirSync(profileDir, { recursive: true });
      const native = createGithubNative({
        // A HOSTILE inherited GH_HOST/GH_TOKEN/GH_DEBUG must not reach a child unscrubbed/pinned.
        env: { PATH: tempDir, GH_HOST: 'evil.example.com', GH_TOKEN: 'inherited-token', GH_DEBUG: 'api' },
        paths: resolveGithubPaths({ env: { HOME: path.join(tempDir, 'home') } }),
        execFile,
        machineId: 'M1',
        lookupAccount: async (id) => (id === 'acct-alpha'
          ? { configDir: profileDir, login: 'alpha', enabled: true, machineId: 'M1' }
          : null),
      });
      const receipt = await native.resolveNativeGh({ configuredPath: ghPath });
      assert.equal(receipt.version, '2.103.3');
      assert.equal(receipt.path, fs.realpathSync(ghPath));

      const read = await native.runGithubRead({ accountId: 'acct-alpha', resource: 'file', owner: 'Example', repo: 'Repo', path: 'src/a b.ts', ref: 'feat/x' });
      assert.equal(read.stdout, '{"ok":true}');
      assert.equal('stderr' in read, false, 'the read result carries stdout only');
      const apiCall = calls.filter((call) => call.args[0] === 'api').pop();
      assert.equal(apiCall.args[1], '/repos/Example/Repo/contents/src/a%20b.ts?ref=feat%2Fx');

      // Every internal child is pinned to github.com: hostile GH_HOST is overwritten and
      // an explicit --hostname github.com is passed on the API argv.
      assert.equal(apiCall.args.includes('--hostname'), true);
      assert.equal(apiCall.args[apiCall.args.indexOf('--hostname') + 1], 'github.com');
      assert.equal(apiCall.env.GH_HOST, 'github.com');

      // The token reaches ONLY the immediate api child; the lookup child is scrubbed.
      const authCall = calls.find((call) => call.args[0] === 'auth');
      assert.deepEqual(authCall.args, ['auth', 'token', '--hostname', 'github.com', '--user', 'alpha']);
      assert.equal(authCall.env.GH_TOKEN, undefined);
      assert.equal(authCall.env.GH_DEBUG, undefined);
      assert.equal(authCall.env.GH_HOST, 'github.com');
      assert.equal(authCall.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(apiCall.env.GH_TOKEN, 'private-token-value');
      assert.equal(apiCall.env.GH_CONFIG_DIR, profileDir);

      await native.searchGithub({ accountId: 'acct-alpha', kind: 'repositories', query: 'a b', limit: 999 });
      assert.equal(calls.filter((call) => call.args[0] === 'api').pop().args[1], '/search/repositories?q=a%20b&per_page=100');
      // Issues and pull requests are disambiguated with a type qualifier.
      await native.searchGithub({ accountId: 'acct-alpha', kind: 'pull_requests', query: 'bug', limit: 5 });
      assert.equal(calls.filter((call) => call.args[0] === 'api').pop().args[1], '/search/issues?q=bug%20type%3Apr&per_page=5');
      await native.searchGithub({ accountId: 'acct-alpha', kind: 'issues', query: 'bug', limit: 5 });
      assert.equal(calls.filter((call) => call.args[0] === 'api').pop().args[1], '/search/issues?q=bug%20type%3Aissue&per_page=5');
      // checks carries a clamped per_page.
      await native.runGithubRead({ accountId: 'acct-alpha', resource: 'checks', owner: 'O', repo: 'R', ref: 'main', limit: 999 });
      assert.equal(calls.filter((call) => call.args[0] === 'api').pop().args[1], '/repos/O/R/commits/main/check-runs?per_page=100');

      await assert.rejects(native.runGithubRead({ accountId: 'acct-alpha', resource: 'nope', owner: 'O', repo: 'R' }), (e) => e.code === 'invalid_argument');
      await assert.rejects(native.runGithubRead({ accountId: 'acct-alpha', resource: 'file', owner: 'O', repo: 'R', path: '../etc/passwd' }), (e) => e.code === 'invalid_argument');
      await assert.rejects(native.runGithubRead({ accountId: 'acct-alpha', resource: 'issue', owner: 'O', repo: 'R' }), (e) => e.code === 'invalid_argument');
      await assert.rejects(native.runGithubRead({ accountId: 'nobody', resource: 'repo', owner: 'O', repo: 'R' }), (e) => e.code === 'account_unknown');
      await assert.rejects(native.searchGithub({ accountId: 'acct-alpha', kind: 'nope', query: 'q' }), (e) => e.code === 'invalid_argument');

      // A changed binary invalidates the retained receipt (dev/ino/size/mtime).
      fs.appendFileSync(ghPath, Buffer.from([0x00, 0x01]));
      await assert.rejects(native.runGithubRead({ accountId: 'acct-alpha', resource: 'repo', owner: 'O', repo: 'R' }), (e) => e.code === 'cli_unqualified');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('native qualification rejects owned/plugin/script wrappers, self symlinks and disabled or missing profiles', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-wrapper-'));
    const launches = [];
    const execFile = async (file, args) => {
      launches.push(args[0]);
      return args[0] === '--version' ? { stdout: VERSION_STDOUT, stderr: '' } : { stdout: '', stderr: '' };
    };
    try {
      const env = { HOME: path.join(tempDir, 'home') };
      const paths = resolveGithubPaths({ env });
      fs.mkdirSync(paths.binDir, { recursive: true });
      fs.writeFileSync(paths.ghBin, ELF_MAGIC);
      fs.chmodSync(paths.ghBin, 0o755);
      const native = createGithubNative({ env: { ...env, PATH: paths.binDir }, paths, execFile });
      const before = launches.length;
      // The app's own launcher is never accepted as the native gh.
      await assert.rejects(native.resolveNativeGh({ configuredPath: paths.ghBin }), (e) => e.code === 'cli_unqualified');
      // ...and it is skipped during PATH discovery too.
      await assert.rejects(native.resolveNativeGh(), (e) => e.code === 'cli_missing');
      await assert.rejects(native.resolveNativeGh({ configuredPath: 'relative/gh' }), (e) => e.code === 'cli_unqualified');

      // A known plugin-wrapper path is rejected even when it is an executable binary.
      const pluginDir = path.join(tempDir, '.claude', 'plugins', 'cache', 'native-cli');
      fs.mkdirSync(pluginDir, { recursive: true });
      const pluginGh = path.join(pluginDir, 'gh');
      fs.writeFileSync(pluginGh, ELF_MAGIC);
      fs.chmodSync(pluginGh, 0o755);
      await assert.rejects(native.resolveNativeGh({ configuredPath: pluginGh }), (e) => e.code === 'cli_unqualified');

      // A `#!` script that only delegates --version is a wrapper, not the native binary.
      const scriptDir = path.join(tempDir, 'scripts');
      fs.mkdirSync(scriptDir, { recursive: true });
      const scriptGh = path.join(scriptDir, 'gh');
      fs.writeFileSync(scriptGh, '#!/bin/sh\nexec /usr/local/bin/gh "$@"\n');
      fs.chmodSync(scriptGh, 0o755);
      await assert.rejects(native.resolveNativeGh({ configuredPath: scriptGh }), (e) => e.code === 'cli_unqualified');

      // A self-referential symlink can never be resolved to a qualified binary.
      const selfLink = path.join(tempDir, 'self-gh');
      fs.symlinkSync(selfLink, selfLink);
      await assert.rejects(native.resolveNativeGh({ configuredPath: selfLink }), (e) => e.code === 'cli_unqualified');
      // Not one of those was launched: rejection happens before the binary is executed.
      assert.equal(launches.length, before, 'no wrapper/self candidate was ever executed');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('a credential lookup runs no subprocess for a disabled account or a missing/symlinked profile root', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-disabled-'));
    const calls = [];
    const execFile = async (file, args) => { calls.push(args[0]); return { stdout: VERSION_STDOUT, stderr: '' }; };
    try {
      const ghPath = path.join(tempDir, 'gh');
      fs.writeFileSync(ghPath, ELF_MAGIC);
      fs.chmodSync(ghPath, 0o755);
      const profileDir = path.join(tempDir, 'profile');
      fs.mkdirSync(profileDir, { recursive: true });
      const accounts = {
        'acct-off': { configDir: profileDir, login: 'alpha', enabled: false, machineId: 'M1' },
        'acct-missing': { configDir: path.join(tempDir, 'nope'), login: 'alpha', enabled: true, machineId: 'M1' },
        'acct-other': { configDir: profileDir, login: 'alpha', enabled: true, machineId: 'OTHER' },
      };
      const native = createGithubNative({
        env: { PATH: tempDir, HOME: path.join(tempDir, 'home') },
        paths: resolveGithubPaths({ env: { HOME: path.join(tempDir, 'home') } }),
        execFile,
        machineId: 'M1',
        lookupAccount: async (id) => accounts[id] || null,
      });
      await native.resolveNativeGh({ configuredPath: ghPath });
      const before = calls.length;

      await assert.rejects(native.withGithubCredential({ accountId: 'acct-off' }, async () => 'never'), (e) => e.code === 'account_disabled');
      await assert.rejects(native.withGithubCredential({ accountId: 'acct-missing' }, async () => 'never'), (e) => e.code === 'credential_unavailable');
      await assert.rejects(native.withGithubCredential({ accountId: 'acct-other' }, async () => 'never'), (e) => e.code === 'account_machine_mismatch');
      await assert.rejects(native.withGithubCredential({ accountId: 'nope' }, async () => 'never'), (e) => e.code === 'account_unknown');
      assert.equal(calls.length, before, 'no subprocess runs for a rejected account');

      // A symlinked profile root is refused before any lookup.
      const linkDir = path.join(tempDir, 'link-profile');
      fs.symlinkSync(profileDir, linkDir);
      await assert.rejects(
        native.withGithubCredential({ accountId: 'acct-off' }, async () => 'never'),
        (e) => e.code === 'account_disabled',
      );
      const linkedNative = createGithubNative({
        env: { PATH: tempDir, HOME: path.join(tempDir, 'home') },
        paths: resolveGithubPaths({ env: { HOME: path.join(tempDir, 'home') } }),
        execFile,
        machineId: 'M1',
        lookupAccount: async () => ({ configDir: linkDir, login: 'alpha', enabled: true, machineId: 'M1' }),
      });
      await linkedNative.resolveNativeGh({ configuredPath: ghPath });
      await assert.rejects(linkedNative.withGithubCredential({ accountId: 'acct-x' }, async () => 'never'), (e) => e.code === 'credential_unavailable');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('discovery reads only the effective gh root and only github.com logins', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-discovery-'));
    const home = path.join(tempDir, 'home');
    const paths = resolveGithubPaths({ env: { HOME: home } });
    const mk = (env) => createGithubNative({
      env: { HOME: home, PATH: '', ...env },
      paths,
      execFile: async () => { throw new Error('discovery must never run a child'); },
    });
    try {
      // HOME/.config/gh is the default root.
      const homeRoot = path.join(home, '.config', 'gh');
      fs.mkdirSync(homeRoot, { recursive: true });
      fs.writeFileSync(path.join(homeRoot, 'hosts.yml'), 'github.com:\n    user: from-home\n');
      assert.deepEqual((await mk({}).discoverNativeProfiles()).logins, ['from-home']);

      // XDG_CONFIG_HOME/gh replaces the HOME default.
      const xdgRoot = path.join(tempDir, 'xdg', 'gh');
      fs.mkdirSync(xdgRoot, { recursive: true });
      fs.writeFileSync(path.join(xdgRoot, 'hosts.yml'), 'github.com:\n    user: from-xdg\n');
      const xdg = await mk({ XDG_CONFIG_HOME: path.join(tempDir, 'xdg') }).discoverNativeProfiles();
      assert.equal(xdg.configDir, xdgRoot);
      assert.deepEqual(xdg.logins, ['from-xdg']);

      // GH_CONFIG_DIR wins over XDG_CONFIG_HOME, and a non-GitHub host is never enumerated.
      const explicitRoot = path.join(tempDir, 'explicit-gh');
      fs.mkdirSync(explicitRoot, { recursive: true });
      fs.writeFileSync(path.join(explicitRoot, 'hosts.yml'), [
        'github.com:',
        '    user: alpha',
        '    users:',
        '        beta:',
        `            oauth_token: ${TOKEN_SENTINEL}`,
        'ghe.example.com:',
        '    user: evil',
        `    oauth_token: ${TOKEN_SENTINEL}`,
        '',
      ].join('\n'));
      const explicit = await mk({
        XDG_CONFIG_HOME: path.join(tempDir, 'xdg'),
        GH_CONFIG_DIR: explicitRoot,
      }).discoverNativeProfiles();
      assert.equal(explicit.configDir, path.resolve(explicitRoot), 'GH_CONFIG_DIR wins over XDG_CONFIG_HOME');
      assert.deepEqual(explicit.logins.slice().sort(), ['alpha', 'beta'], 'only github.com logins are projected');
      assert.equal(JSON.stringify(explicit).includes(TOKEN_SENTINEL), false, 'no credential value leaves discovery');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('a GitHub identity must be a safe positive integer id, never a rounded number or a string', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-identity-'));
    const home = path.join(tempDir, 'home');
    const profileDir = path.join(tempDir, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const ghPath = path.join(tempDir, 'gh');
    fs.writeFileSync(ghPath, ELF_MAGIC);
    fs.chmodSync(ghPath, 0o755);
    const mk = (userBody) => createGithubNative({
      env: { HOME: home, PATH: tempDir },
      paths: resolveGithubPaths({ env: { HOME: home } }),
      execFile: async (file, args) => {
        if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
        if (args[0] === 'auth') return { stdout: 'private-token\n', stderr: '' };
        return { stdout: userBody, stderr: '' };
      },
    });
    try {
      const ok = mk('{"id":12345,"login":"alpha"}');
      await ok.resolveNativeGh({ configuredPath: ghPath });
      assert.deepEqual(
        await ok.verifyGithubLogin({ configDir: profileDir, login: 'alpha' }),
        { githubUserId: '12345', login: 'alpha' },
      );

      // 9007199254740993 is past Number.MAX_SAFE_INTEGER: JSON.parse has already rounded it,
      // so it can never be trusted as the immutable identity. Neither can a string/fraction
      // or a missing id.
      for (const body of [
        '{"id":9007199254740993,"login":"alpha"}',
        '{"id":"12345","login":"alpha"}',
        '{"id":12345.5,"login":"alpha"}',
        '{"id":0,"login":"alpha"}',
        '{"id":-5,"login":"alpha"}',
        '{"id":12345}',
        '[]',
        'not json',
      ]) {
        const native = mk(body);
        await native.resolveNativeGh({ configuredPath: ghPath });
        await assert.rejects(
          native.verifyGithubLogin({ configDir: profileDir, login: 'alpha' }),
          (error) => error.code === 'account_mismatch',
          body,
        );
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('a failed GitHub API read maps upstream status codes and never leaks child output', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-status-'));
    const home = path.join(tempDir, 'home');
    const profileDir = path.join(tempDir, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const ghPath = path.join(tempDir, 'gh');
    fs.writeFileSync(ghPath, ELF_MAGIC);
    fs.chmodSync(ghPath, 0o755);
    // A fresh native with NO in-memory receipt: the persisted native reference is the only
    // binary it may qualify.
    const mk = (stderrText) => createGithubNative({
      env: { HOME: home, PATH: tempDir },
      paths: resolveGithubPaths({ env: { HOME: home } }),
      machineId: 'M1',
      lookupAccount: async () => ({
        configDir: profileDir, login: 'alpha', enabled: true, machineId: 'M1',
        nativeGh: { path: ghPath, version: '2.103.3' },
      }),
      execFile: async (file, args) => {
        if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
        if (args[0] === 'auth') return { stdout: 'private-token\n', stderr: '' };
        throw Object.assign(new Error(`HTTP failure ${TOKEN_SENTINEL}`), {
          stdout: `child stdout ${TOKEN_SENTINEL}`,
          stderr: stderrText,
        });
      },
    });
    try {
      for (const [stderrText, code] of [
        [`HTTP 401: Unauthorized ${TOKEN_SENTINEL}`, 'reconnect_required'],
        [`HTTP 403: Forbidden ${TOKEN_SENTINEL}`, 'repo_forbidden'],
        [`HTTP 404: Not Found ${TOKEN_SENTINEL}`, 'repo_forbidden'],
        [`HTTP 429: API rate limit exceeded ${TOKEN_SENTINEL}`, 'network_unavailable'],
        [`HTTP 502: Bad gateway ${TOKEN_SENTINEL}`, 'network_unavailable'],
      ]) {
        await assert.rejects(
          mk(stderrText).runGithubRead({ accountId: 'acct', resource: 'repo', owner: 'O', repo: 'R' }),
          (error) => error.code === code
            && !error.message.includes(TOKEN_SENTINEL)
            && !JSON.stringify(error).includes(TOKEN_SENTINEL),
          stderrText,
        );
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('a managed lookup refuses a conflicting GH_CONFIG_DIR, a symlinked root and any PATH fallback', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-managed-'));
    const home = path.join(tempDir, 'home');
    const paths = resolveGithubPaths({ env: { HOME: home } });
    const profileDir = path.join(tempDir, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const ghPath = path.join(tempDir, 'gh');
    fs.writeFileSync(ghPath, ELF_MAGIC);
    fs.chmodSync(ghPath, 0o755);
    const calls = [];
    const execFile = async (file, args) => {
      calls.push(args[0]);
      if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
      if (args[0] === 'auth') return { stdout: 'private-token\n', stderr: '' };
      return { stdout: '{"ok":true}', stderr: '' };
    };
    const accountFor = (configDir, nativeGh) => async () => ({
      configDir, login: 'alpha', enabled: true, machineId: 'M1', nativeGh,
    });
    try {
      // An inherited GH_CONFIG_DIR naming another root must never silently route a lookup.
      const conflicting = createGithubNative({
        env: { HOME: home, PATH: tempDir, GH_CONFIG_DIR: path.join(tempDir, 'other-gh') },
        paths, machineId: 'M1', execFile, lookupAccount: accountFor(profileDir, { path: ghPath, version: '2.103.3' }),
      });
      const before = calls.length;
      await assert.rejects(
        conflicting.withGithubCredential({ accountId: 'acct' }, async () => 'never'),
        (e) => e.code === 'github_config_conflict',
      );
      assert.equal(calls.length, before, 'the conflict is detected before any child runs');

      // A symlinked profile root is refused before any lookup child runs.
      const link = path.join(tempDir, 'profile-link');
      fs.symlinkSync(profileDir, link);
      const symlinked = createGithubNative({
        env: { HOME: home, PATH: tempDir },
        paths, machineId: 'M1', execFile, lookupAccount: accountFor(link, { path: ghPath, version: '2.103.3' }),
      });
      const afterConflict = calls.length;
      await assert.rejects(
        symlinked.withGithubCredential({ accountId: 'acct' }, async () => 'never'),
        (e) => e.code === 'credential_unavailable',
      );
      assert.equal(calls.length, afterConflict, 'a symlinked root is refused before any child runs');

      // A fresh native with NO persisted reference never falls back to PATH discovery, even
      // when PATH offers a perfectly qualifiable `gh`.
      const decoyDir = path.join(tempDir, 'decoy-cli');
      fs.mkdirSync(decoyDir, { recursive: true });
      const decoyGh = path.join(decoyDir, 'gh');
      fs.writeFileSync(decoyGh, ELF_MAGIC);
      fs.chmodSync(decoyGh, 0o755);
      const noRef = createGithubNative({
        env: { HOME: home, PATH: decoyDir },
        paths, machineId: 'M1', execFile, lookupAccount: accountFor(profileDir, null),
      });
      const beforeNoRef = calls.length;
      await assert.rejects(
        noRef.withGithubCredential({ accountId: 'acct' }, async () => 'never'),
        (e) => e.code === 'cli_missing',
      );
      assert.equal(calls.length, beforeNoRef, 'no persisted reference means no PATH search and no child');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('a managed profile reached through a symlinked intermediate is refused with zero subprocesses', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-managed-link-'));
    const calls = [];
    const execFile = async (file, args) => { calls.push(args[0]); return { stdout: VERSION_STDOUT, stderr: '' }; };
    try {
      const home = path.join(tempDir, 'home');
      const paths = resolveGithubPaths({ env: { HOME: home } });
      const profileId = '5e55479d-5e55-4279-8aea-b829fd2779ce';
      const outside = path.join(tempDir, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      // `<stateDir>/github` is a symlink to a directory OUTSIDE the owned root. The leaf below it
      // still lstat's as a directory, so only an ancestor walk can catch it.
      fs.mkdirSync(paths.stateDir, { recursive: true });
      fs.symlinkSync(outside, path.join(paths.stateDir, 'github'));
      const managedRoot = path.join(paths.profileDir, profileId);
      fs.mkdirSync(managedRoot, { recursive: true });

      const native = createGithubNative({
        env: { HOME: home, PATH: tempDir },
        paths,
        execFile,
        machineId: 'M1',
        lookupAccount: async () => ({
          configDir: managedRoot, login: 'alpha', enabled: true, machineId: 'M1', profileSource: 'managed',
        }),
      });
      await assert.rejects(
        native.withGithubCredential({ accountId: 'acct' }, async () => 'never'),
        (e) => e.code === 'credential_unavailable',
      );
      assert.equal(calls.length, 0, 'a symlinked managed ancestor is refused before any child process');

      // The same profile reached WITHOUT the symlink is accepted (the guard is not a blanket deny).
      const cleanHome = path.join(tempDir, 'clean-home');
      const cleanPaths = resolveGithubPaths({ env: { HOME: cleanHome } });
      fs.mkdirSync(path.join(cleanPaths.profileDir, profileId), { recursive: true });
      const cleanCalls = [];
      const cleanNative = createGithubNative({
        env: { HOME: cleanHome, PATH: tempDir },
        paths: cleanPaths,
        execFile: async (file, args) => {
          cleanCalls.push(args[0]);
          if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
          if (args[0] === 'auth') return { stdout: 'private-token\n', stderr: '' };
          return { stdout: '{"ok":true}', stderr: '' };
        },
        machineId: 'M1',
        lookupAccount: async () => ({
          configDir: path.join(cleanPaths.profileDir, profileId),
          login: 'alpha', enabled: true, machineId: 'M1', profileSource: 'managed',
          nativeGh: { path: path.join(tempDir, 'gh'), version: '2.103.3' },
        }),
      });
      const ghPath = path.join(tempDir, 'gh');
      fs.writeFileSync(ghPath, ELF_MAGIC);
      fs.chmodSync(ghPath, 0o755);
      const read = await cleanNative.runGithubRead({ accountId: 'acct', resource: 'repo', owner: 'O', repo: 'R' });
      assert.equal(read.stdout, '{"ok":true}');
      assert.equal(cleanCalls.includes('auth'), true, 'a clean managed root reaches the credential lookup');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

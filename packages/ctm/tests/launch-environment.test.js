'use strict';

// The launch-environment primitive
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  LAUNCH_ENV_RULE,
  PROJECTED_LAUNCH_CONTEXT_KEYS,
  MAX_SOURCE_ENV_ENTRIES,
  MAX_SOURCE_ENV_BYTES,
  MAX_SOURCE_ENV_VALUE_BYTES,
  CREDENTIAL_KEY_RE,
  LAUNCH_ENV_STATES,
  LAUNCH_ENV_REASONS,
  privateOverridesFromEnv,
  captureLaunchEnvironment,
  launchEnvironmentMetadata,
  launchEnvironmentRuleDigest,
} = require('../lib/launch-environment');
const hostHandoff = require('../lib/host-handoff');
const { capturePrivateSourceEnvironment } = require('../lib/lead-model-restore-reconciliation');

const KIB = 1024;
function sizedEntries(prefix, count, valueBytes) {
  const env = {};
  for (let i = 0; i < count; i += 1) env[`${prefix}${i}`] = 'v'.repeat(valueBytes);
  return env;
}

test('rule constants are frozen and carry the rule-2 values', () => {
  assert.equal(LAUNCH_ENV_RULE, 2);
  assert.deepEqual([...PROJECTED_LAUNCH_CONTEXT_KEYS], ['HOME', 'CODEX_HOME', 'TMPDIR']);
  assert.deepEqual([...LAUNCH_ENV_STATES], ['captured', 'captured-empty', 'unavailable']);
  assert.deepEqual([...LAUNCH_ENV_REASONS], ['not_object', 'too_many_entries', 'bad_key', 'bad_value',
    'too_many_bytes', 'credential_keys', 'legacy_worker_private_env', 'legacy_no_receipt']);
  assert.equal(MAX_SOURCE_ENV_ENTRIES, 64);
  assert.equal(MAX_SOURCE_ENV_BYTES, 32 * 1024);
  assert.equal(MAX_SOURCE_ENV_VALUE_BYTES, 8 * 1024);
  assert.ok(Object.isFrozen(PROJECTED_LAUNCH_CONTEXT_KEYS));
  assert.ok(Object.isFrozen(LAUNCH_ENV_STATES));
  assert.ok(Object.isFrozen(LAUNCH_ENV_REASONS));
});

test('captureLaunchEnvironment bounds table', () => {
  const cases = [
    { name: 'empty object', env: {}, state: 'captured-empty', values: {}, reason: null },
    { name: 'one key', env: { FOO: 'x' }, state: 'captured', values: { FOO: 'x' }, reason: null },
    { name: 'exactly 64 entries', env: sizedEntries('K', 64, 1), state: 'captured', reason: null },
    { name: '65 entries', env: sizedEntries('K', 65, 1), state: 'unavailable', values: null, reason: 'too_many_entries' },
    { name: '8192-byte value', env: { A: 'v'.repeat(8 * KIB) }, state: 'captured', reason: null },
    { name: '8193-byte value', env: { A: 'v'.repeat(8 * KIB + 1) }, state: 'unavailable', values: null, reason: 'bad_value' },
    { name: 'NUL in value', env: { A: 'x\0y' }, state: 'unavailable', values: null, reason: 'bad_value' },
    { name: 'non-string value', env: { A: 1 }, state: 'unavailable', values: null, reason: 'bad_value' },
    { name: 'null value', env: { A: null }, state: 'unavailable', values: null, reason: 'bad_value' },
    { name: 'key starting with a digit', env: { '1BAD': 'x' }, state: 'unavailable', values: null, reason: 'bad_key' },
    { name: '129-char key', env: { [`K${'a'.repeat(128)}`]: 'x' }, state: 'unavailable', values: null, reason: 'bad_key' },
    { name: '128-char key', env: { [`K${'a'.repeat(127)}`]: 'x' }, state: 'captured', reason: null },
    // 5 * (4-byte key + 7000-byte value) = 35020 bytes > 32768, with every value <= 8 KiB and 5 <= 64 entries.
    { name: 'just over 32 KiB total', env: sizedEntries('K00', 5, 7000), state: 'unavailable', values: null, reason: 'too_many_bytes' },
    { name: 'just under 32 KiB total', env: sizedEntries('K00', 4, 8000), state: 'captured', reason: null },
    { name: 'null', env: null, state: 'unavailable', values: null, reason: 'not_object' },
    { name: 'array', env: [], state: 'unavailable', values: null, reason: 'not_object' },
    { name: 'string', env: 'x', state: 'unavailable', values: null, reason: 'not_object' },
    { name: 'undefined', env: undefined, state: 'unavailable', values: null, reason: 'not_object' },
  ];
  assert.equal(sizedEntries('K00', 5, 7000).K000.length, 7000); // guard: the boundary case is what it claims
  for (const c of cases) {
    const result = captureLaunchEnvironment(c.env);
    assert.equal(result.rule, 2, c.name);
    assert.equal(result.state, c.state, c.name);
    assert.equal(result.reason, c.reason, c.name);
    assert.ok(Object.isFrozen(result), `${c.name}: result frozen`);
    if (c.state === 'unavailable') {
      assert.equal(result.values, null, c.name);
      assert.ok(LAUNCH_ENV_REASONS.includes(result.reason), c.name);
    } else {
      assert.ok(Object.isFrozen(result.values), `${c.name}: values frozen`);
      assert.equal(result.reason, null, c.name);
      if (c.values) assert.deepEqual(result.values, c.values, c.name);
    }
    assert.equal(result.reason === null, result.state !== 'unavailable', `${c.name}: reason null iff not unavailable`);
  }
  const captured = captureLaunchEnvironment({ FOO: 'x', BAR: 'y' });
  assert.deepEqual(Object.keys(captured), ['rule', 'state', 'values', 'reason']);
  assert.deepEqual(captured.values, { FOO: 'x', BAR: 'y' });
  assert.notEqual(captured.values, captureLaunchEnvironment({ FOO: 'x', BAR: 'y' }).values);
});

test('captureLaunchEnvironment copies its input and never throws', () => {
  const env = { FOO: 'x' };
  const result = captureLaunchEnvironment(env);
  assert.notEqual(result.values, env);
  env.FOO = 'changed';
  assert.deepEqual(result.values, { FOO: 'x' });
  assert.equal(captureLaunchEnvironment(Object.create(null)).state, 'captured-empty');
  // A single read of an enumerable getter is enough: the capture must not touch a value twice.
  let reads = 0;
  const doc = {};
  Object.defineProperty(doc, 'A', { enumerable: true, get() { reads += 1; return 'x'; } });
  assert.doesNotThrow(() => captureLaunchEnvironment(doc));
  assert.equal(reads, 1);
});

test('privateOverridesFromEnv drops the projected launch-context keys', () => {
  const env = { HOME: '/h', CODEX_HOME: '/c', TMPDIR: '/t', FOO: 'x' };
  const out = privateOverridesFromEnv(env);
  assert.deepEqual(out, { FOO: 'x' });
  assert.notEqual(out, env);
  assert.equal(env.HOME, '/h');
  for (const bad of [null, undefined, 'x', 7, []]) assert.deepEqual(privateOverridesFromEnv(bad), {});
});

test('launchEnvironmentMetadata accepts only well-formed rule-2 records', () => {
  const valid = { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null };
  const rejected = [
    ['undefined', undefined],
    ['null', null],
    ['array', []],
    ['string', 'x'],
    ['rule 1', { ...valid, rule: 1 }],
    ['rule as string', { ...valid, rule: '2' }],
    ['missing rule', { state: 'captured', values: { FOO: 'x' }, reason: null }],
    ['unlisted state', { ...valid, state: 'weird' }],
    ['unlisted reason', { rule: 2, state: 'unavailable', values: null, reason: 'nope' }],
    ['unavailable with non-null values', { rule: 2, state: 'unavailable', values: {}, reason: 'bad_key' }],
    ['unavailable with no reason', { rule: 2, state: 'unavailable', values: null, reason: null }],
    ['captured with empty values', { rule: 2, state: 'captured', values: {}, reason: null }],
    ['captured with null values', { rule: 2, state: 'captured', values: null, reason: null }],
    ['captured-empty with non-empty values', { rule: 2, state: 'captured-empty', values: { FOO: 'x' }, reason: null }],
    ['captured with a listed reason', { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: 'bad_value' }],
    ['captured with an oversize value', { rule: 2, state: 'captured', values: { A: 'v'.repeat(8 * KIB + 1) }, reason: null }],
    ['captured with too many entries', { rule: 2, state: 'captured', values: sizedEntries('K', 65, 1), reason: null }],
    ['captured with a bad key', { rule: 2, state: 'captured', values: { '1BAD': 'x' }, reason: null }],
  ];
  for (const [name, value] of rejected) {
    assert.deepEqual(launchEnvironmentMetadata(value), {}, name);
    assert.deepEqual(launchEnvironmentMetadata(value, { manifest: true }), {}, `${name} (manifest)`);
  }

  for (const value of [valid, { rule: 2, state: 'captured-empty', values: {}, reason: null },
    { rule: 2, state: 'unavailable', values: null, reason: 'too_many_bytes' },
    { rule: 2, state: 'unavailable', values: null, reason: 'credential_keys' }]) {
    const meta = launchEnvironmentMetadata(value);
    const record = meta.launchEnvironment;
    assert.ok(record, JSON.stringify(value));
    assert.notEqual(record, value, 'new object');
    assert.ok(Object.isFrozen(record), 'frozen record');
    assert.deepEqual(record, value);
    if (record.values && typeof record.values === 'object') assert.ok(Object.isFrozen(record.values), 'frozen values');
    const again = launchEnvironmentMetadata(value).launchEnvironment;
    assert.notEqual(again, record, 'each call returns a fresh object');
  }
  // A tampered record cannot smuggle a value past the bounds: the recapture disagrees => {}.
  assert.deepEqual(launchEnvironmentMetadata({ rule: 2, state: 'captured', values: { A: 'x\0y' }, reason: null }), {});
});

test('launchEnvironmentMetadata refuses credential-shaped keys only for manifests', () => {
  for (const key of ['ANTHROPIC_AUTH_TOKEN', 'MY_API_KEY', 'FOO_SECRET']) {
    const record = { rule: 2, state: 'captured', values: { [key]: 'x' }, reason: null };
    assert.deepEqual(launchEnvironmentMetadata(record, { manifest: true }), {
      launchEnvironment: { rule: 2, state: 'unavailable', values: null, reason: 'credential_keys' },
    }, key);
    assert.equal(launchEnvironmentMetadata(record, { manifest: true }).launchEnvironment.values, null, key);
    assert.deepEqual(launchEnvironmentMetadata(record), { launchEnvironment: record }, `${key} (non-manifest kept)`);
  }
  const harmless = { rule: 2, state: 'captured', values: { FOO: 'x', HOME: '/h' }, reason: null };
  assert.deepEqual(launchEnvironmentMetadata(harmless, { manifest: true }),
    { launchEnvironment: harmless });
  assert.ok(CREDENTIAL_KEY_RE.test('ANTHROPIC_AUTH_TOKEN'));
  assert.equal(CREDENTIAL_KEY_RE.test('FOO'), false);
});

test('launchEnvironmentRuleDigest pins the rule inputs', () => {
  // Computed from the formula: sha256(JSON.stringify({ rule, projected, limits, credentialRe }))
  // Rule digest for LAUNCH_ENV_RULE = 2. Bump LAUNCH_ENV_RULE and add a converter case in
  // lib/adopted-launch-environment.js when this changes.
  assert.equal(launchEnvironmentRuleDigest(),
    'e6a82b35c29d18dae731c724a3c5c39620a1892e6a67c1f2952ddc0cb337072b');
  const other = crypto.createHash('sha256').update(JSON.stringify({
    rule: LAUNCH_ENV_RULE, projected: ['HOME'], limits: [MAX_SOURCE_ENV_ENTRIES, MAX_SOURCE_ENV_BYTES, MAX_SOURCE_ENV_VALUE_BYTES],
    credentialRe: CREDENTIAL_KEY_RE.source,
  })).digest('hex');
  assert.notEqual(launchEnvironmentRuleDigest(), other, 'digest is sensitive to the projected keys');
});

test('capturePrivateSourceEnvironment keeps its rule-1 caller contract', () => {
  const unknown = capturePrivateSourceEnvironment(null);
  assert.deepEqual(unknown, { state: 'unknown', values: null });
  assert.ok(Object.isFrozen(unknown));

  const empty = capturePrivateSourceEnvironment({});
  assert.deepEqual(empty, { state: 'captured', values: {} });
  assert.ok(Object.isFrozen(empty) && Object.isFrozen(empty.values));

  const tooMany = capturePrivateSourceEnvironment(sizedEntries('K', 65, 1));
  assert.deepEqual(tooMany, { state: 'unavailable', values: null });
  assert.ok(Object.isFrozen(tooMany));

  const one = capturePrivateSourceEnvironment({ FOO: 'x' });
  assert.deepEqual(one, { state: 'captured', values: { FOO: 'x' } });
  assert.ok(Object.isFrozen(one) && Object.isFrozen(one.values));
  assert.deepEqual(Object.keys(one), ['state', 'values']);
});

test('host-handoff re-exports the same primitive objects', () => {
  assert.equal(hostHandoff.PROJECTED_LAUNCH_CONTEXT_KEYS, PROJECTED_LAUNCH_CONTEXT_KEYS);
  assert.equal(hostHandoff.privateOverridesFromEnv, privateOverridesFromEnv);
  assert.equal(hostHandoff.launchEnvironmentMetadata, launchEnvironmentMetadata);
});

// ---------------------------------------------------------------------------
// The PURE launch-environment contracts of
// resolveCreateLaunchParams. These add no behaviour of their own -- they pin what the
// existing resolver already does around the sandbox CLI guard (packages/shared/sandbox-cli-env.js,
// PATH and knobs) so a later change cannot quietly widen or narrow it:
//
// An OWNER instance (primary/installed) hands its PTY the caller's own
// HOME / XDG_CONFIG_HOME / GH_CONFIG_DIR / SSH_AUTH_SOCK, byte for byte.
// Every non-owner role (dev/test/unknown/undefined) is sandboxed -- shim-first
// PATH (a `/.claude/plugins/` wrapper never survives) plus the
// gh-disabled/no-prompt knobs -- and the legacy `isPrimaryInstance` boolean can
// never override the role in EITHER direction.
// A variable that is ABSENT for an owner role stays absent (the guard never
// invents a HOME), the merge order is process.env < project env < session env,
// and no caller-supplied object is mutated.
//
// This suite is self-contained -- it requires the real resolveCreateLaunchParams itself, carries its
// own copy of the launch ctx the resolver tests use, and owns its own scoped hooks -- so it
// depends on no module global of another test file.
//
// Every fixture path below is synthetic (/synthetic/...) and every process.env write is
// made and restored by this suite's own scoped hooks -- nothing here reads the host's
// real GitHub config, SSH agent or home directory, and no server or CLI is started.
require('node:test').describe('launch-env contracts', () => {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const { resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');
  const { SHIM_DIR } = require('@memda/shared/sandbox-cli-env');

  const OWNER_ROLES = ['primary', 'installed'];
  const SANDBOX_ROLES = ['dev', 'test', 'unknown', undefined];

  // Synthetic, credential-free values. Never a real home, config dir or socket path.
  const SYNTHETIC = Object.freeze({
    HOME: '/synthetic/app-home',
    XDG_CONFIG_HOME: '/synthetic/app-home/.config',
    GH_CONFIG_DIR: '/synthetic/app-home/.config/gh',
    SSH_AUTH_SOCK: '/synthetic/app-run/ssh-agent.sock',
  });

  // The incident's PATH shape (a managed plugin wrapper dir FIRST, then a fake-CLI dir, then a
  // system dir) plus one sentinel per knob, so the owner cases below can prove nothing
  // overwrote the inherited value.
  const FAKE_INSTANCE_PATH = '/Users/x/.claude/plugins/cache/y/bin:/opt/fake/bin:/usr/bin';
  const INHERITED_SENTINELS = Object.freeze({
    PATH: FAKE_INSTANCE_PATH,
    GH_TOKEN: 'fake-inherited-gh-token',
    GH_PROMPT_DISABLED: 'inherited-gh-prompt-disabled',
    GH_BROWSER: '/usr/bin/inherited-open',
    BROWSER: '/usr/bin/inherited-open',
    GIT_TERMINAL_PROMPT: 'inherited-terminal-prompt',
  });

  // Hooks scoped to THIS suite, never module top level. Every field the suite touches is
  // saved and restored, so no case leaks a sentinel into another test or into the host env.
  let envBackup = null;
  test.before(() => {
    envBackup = {};
    for (const [key, value] of Object.entries({ ...INHERITED_SENTINELS, ...SYNTHETIC })) {
      envBackup[key] = process.env[key];
      process.env[key] = value;
    }
  });
  test.after(() => {
    if (!envBackup) return;
    for (const key of Object.keys(envBackup)) {
      const prior = envBackup[key];
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    }
    envBackup = null;
  });

  // The ctx shape the other resolveCreateLaunchParams tests use. server.js injects both
  // `isPrimaryInstance` and `instanceRole` (the role, not isPrimaryInstance, decides).
  function launchCtx(overrides = {}) {
    return {
      msg: { title: '', label: '', cmd: 'sh', args: [], cwd: '/tmp/proj', env: {} },
      ws: null, id: '5e55efc0-5e55-4359-83af-25bacb2127fb', preparedLaunchPlan: {},
      serverConfig: { SHELL: '/bin/sh', HOME: '/tmp' }, cwd: '/tmp/proj', PORT: 3456,
      codexResumeCwdGuardEnabled: false, nativeAgentModelArgsEnabled: false,
      nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
      approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
      recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args,
      isResumeLaunchFn: () => false, prependMemdaBinToSessionPath: () => {},
      executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {},
      ...overrides,
    };
  }

  const snapshot = (value) => JSON.stringify(value);

  for (const role of OWNER_ROLES) {
    test(` ${role} hands the PTY the caller's exact HOME/XDG_CONFIG_HOME/GH_CONFIG_DIR/SSH_AUTH_SOCK`, () => {
      const projectEnv = { APP_PROJECT_MARKER: 'project' };
      const sessionEnv = { APP_SESSION_MARKER: 'session' };
      const ctx = launchCtx({
        instanceRole: role,
        isPrimaryInstance: role === 'primary',
        msg: { title: '', label: '', cmd: 'sh', args: [], cwd: '/tmp/proj', env: sessionEnv, _projectEnv: projectEnv },
      });
      const before = snapshot({ msg: ctx.msg, projectEnv, sessionEnv });

      const env = resolveCreateLaunchParams(ctx).env;
      for (const [key, value] of Object.entries(SYNTHETIC)) {
        assert.equal(env[key], value, `${role}: ${key} must reach the PTY unmodified`);
      }
      assert.deepEqual(snapshot({ msg: ctx.msg, projectEnv, sessionEnv }), before,
        `${role}: the caller's msg / project env / session env objects are not mutated`);
    });
  }

  test('a legacy isPrimaryInstance=false does NOT sandbox instanceRole=primary', () => {
    const ctx = launchCtx({ instanceRole: 'primary', isPrimaryInstance: false });
    const env = resolveCreateLaunchParams(ctx).env;
    const entries = env.PATH.split(path.delimiter);
    assert.equal(entries[0], FAKE_INSTANCE_PATH.split(path.delimiter)[0],
      'primary: the inherited PATH is untouched -- the shim dir is not prepended');
    assert.equal(entries.includes(SHIM_DIR), false, 'primary: no shim dir at all');
    assert.equal(env.GH_PROMPT_DISABLED, INHERITED_SENTINELS.GH_PROMPT_DISABLED,
      'primary: the inherited no-prompt knob is untouched');
    assert.equal(env.GH_CONFIG_DIR, SYNTHETIC.GH_CONFIG_DIR, "primary: the caller's own GH config dir is kept");
    assert.equal(env.CTM_SANDBOX_TRIPWIRE_LOG, process.env.CTM_SANDBOX_TRIPWIRE_LOG,
      'primary: whatever the process already had, unmodified');
  });

  for (const role of SANDBOX_ROLES) {
    const label = role === undefined ? 'undefined' : role;
    test(` ${label} is sandboxed (shim-first PATH + gh-disabled knobs) despite a conflicting isPrimaryInstance=true`, () => {
      const ctx = launchCtx({ instanceRole: role, isPrimaryInstance: true });
      const env = resolveCreateLaunchParams(ctx).env;

      const entries = env.PATH.split(path.delimiter);
      assert.equal(entries[0], SHIM_DIR, `${label}: the shim dir is PATH entry 0`);
      assert.equal(entries.filter((entry) => entry.includes('/.claude/plugins/')).length, 0,
        `${label}: no managed-plugin wrapper dir survives (the incident PATH entry)`);
      assert.equal(env.GH_PROMPT_DISABLED, '1');
      assert.equal(env.GH_NO_UPDATE_NOTIFIER, '1');
      assert.equal(env.GH_BROWSER, path.join(SHIM_DIR, 'open'));
      assert.equal(env.BROWSER, path.join(SHIM_DIR, 'open'));
      assert.equal(env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(env.GH_TOKEN, undefined, `${label}: no GitHub credential reaches a sandboxed PTY`);
      assert.ok(env.CTM_SANDBOX_TRIPWIRE_LOG, `${label}: the tripwire log is armed`);
      assert.equal(env.GH_CONFIG_DIR, path.join(SYNTHETIC.HOME, 'gh-disabled'),
        `${label}: GH_CONFIG_DIR is repointed at the credential-free dir, never the caller's`);

      // The guard's CONTRACT is the PATH/knobs above -- it is not a HOME wipe: HOME, the
      // XDG config root and the SSH agent socket stay exactly as the caller gave them. These
      // environment controls are separate from the native OS sandbox and do not isolate all
      // Git/SSH credentials.
      assert.equal(env.HOME, SYNTHETIC.HOME, `${label}: HOME is retained`);
      assert.equal(env.XDG_CONFIG_HOME, SYNTHETIC.XDG_CONFIG_HOME, `${label}: XDG_CONFIG_HOME is retained`);
      assert.equal(env.SSH_AUTH_SOCK, SYNTHETIC.SSH_AUTH_SOCK, `${label}: SSH_AUTH_SOCK is retained`);
    });
  }

  test('an absent HOME/XDG_CONFIG_HOME/GH_CONFIG_DIR/SSH_AUTH_SOCK stays absent for an owner role', () => {
    const saved = {};
    for (const key of Object.keys(SYNTHETIC)) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    try {
      for (const role of OWNER_ROLES) {
        const env = resolveCreateLaunchParams(launchCtx({ instanceRole: role })).env;
        for (const key of Object.keys(SYNTHETIC)) {
          assert.equal(env[key], undefined, `${role}: ${key} must stay absent -- the resolver never invents one`);
        }
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('merge order is process.env < project env < session env, and no caller input is mutated', () => {
    for (const role of ['primary', 'test']) {
      const projectEnv = { XDG_CONFIG_HOME: '/synthetic/project/config', APP_PRECEDENCE: 'project' };
      const sessionEnv = { GH_CONFIG_DIR: '/synthetic/session/gh', APP_PRECEDENCE: 'session' };
      const msg = { title: '', label: '', cmd: 'sh', args: [], cwd: '/tmp/proj', env: sessionEnv, _projectEnv: projectEnv };
      const ctx = launchCtx({ instanceRole: role, msg });
      const before = snapshot({ msg, projectEnv, sessionEnv });

      const env = resolveCreateLaunchParams(ctx).env;
      assert.equal(env.XDG_CONFIG_HOME, '/synthetic/project/config',
        `${role}: the project env overrides the inherited value`);
      assert.equal(env.APP_PRECEDENCE, 'session', `${role}: the session env overrides the project env`);
      assert.equal(env.PWD, '/tmp/proj', `${role}: PWD is pinned to the launch cwd`);
      if (role === 'primary') {
        assert.equal(env.GH_CONFIG_DIR, '/synthetic/session/gh', 'owner role: the session override wins');
      } else {
        // A sandboxed role merges identically and THEN the guard owns GH_CONFIG_DIR -- the
        // merge above is the caller's input, the sandbox value is the launch contract.
        assert.equal(env.GH_CONFIG_DIR, path.join(SYNTHETIC.HOME, 'gh-disabled'),
          'sandboxed role: the guard owns GH_CONFIG_DIR after the merge');
      }
      assert.deepEqual(snapshot({ msg, projectEnv, sessionEnv }), before, `${role}: caller inputs are unchanged`);
    }
  });
});

// ---------------------------------------------------------------------------
// The PURE contracts of
// the machine-owned GitHub account feature.
//
// packages/shared/github-paths.js             -- install-root policy for the metadata/roots
// packages/shared/github-account-selection.js -- pure selector + normalizer + error vocabulary
//
// Everything here is pure: no filesystem, no spawned process, no cross-project import.
// The native GitHub boundary (qualification, credential lookup, typed reads, discovery)
// is exercised by the agent project's integration credential-snapshot suite, which owns
// that module's fixtures; this suite pins behaviour a later change must not widen or narrow.
require('node:test').describe('(pure contracts)', () => {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { resolveGithubPaths } = require('@memda/shared/github-paths');
  const {
    selectGithubAccount,
    normalizeGitRemote,
    githubError,
    redactGithubError,
  } = require('@memda/shared/github-account-selection');
  const ACCOUNTS = Object.freeze([
    { accountId: 'acct-alpha', login: 'alpha', enabled: true, machineId: 'M1' },
    { accountId: 'acct-beta', login: 'beta', enabled: true, machineId: 'M1' },
  ]);

  test('resolveGithubPaths follows the install-root policy and keeps the contract paths', () => {
    const plain = resolveGithubPaths({ env: { HOME: '/synthetic/home' } });
    assert.equal(plain.stateDir, '/synthetic/home/.memda/data');
    assert.equal(plain.accountFile, '/synthetic/home/.memda/data/github-accounts.json');
    assert.equal(plain.profileDir, '/synthetic/home/.memda/data/github/profiles');
    assert.equal(plain.binDir, '/synthetic/home/.memda/bin');
    assert.equal(plain.ghBin, '/synthetic/home/.memda/bin/gh');
    assert.equal(plain.credentialHelper, '/synthetic/home/.memda/bin/ctm-gh-credential');

    const installed = resolveGithubPaths({ env: { HOME: '/synthetic/home', MEMDA_INSTALL_ROOT: '/opt/memda/instance' } });
    assert.equal(installed.accountFile, '/opt/memda/instance/data/github-accounts.json');
    assert.equal(installed.profileDir, '/opt/memda/instance/data/github/profiles');
    assert.equal(installed.binDir, '/opt/memda/instance/bin');

    // homeDir wins over env.HOME, matching packages/shared/gws-paths.js.
    assert.equal(resolveGithubPaths({ env: { HOME: '/a' }, homeDir: '/b' }).stateDir, '/b/.memda/data');
  });

  test('selection precedence is explicit > project > machine > sole enabled account', () => {
    const bindings = { machine: 'acct-beta', projects: { 'github.com/Example/Repo': 'acct-alpha' } };
    assert.deepEqual(
      selectGithubAccount({ machineId: 'M1', explicitAccountId: 'acct-beta', projectKey: 'github.com/Example/Repo', accounts: ACCOUNTS, bindings, revision: 7 }),
      { accountId: 'acct-beta', revision: 7, source: 'session' },
    );
    assert.deepEqual(
      selectGithubAccount({ machineId: 'M1', projectKey: 'github.com/Example/Repo', accounts: ACCOUNTS, bindings, revision: 7 }),
      { accountId: 'acct-alpha', revision: 7, source: 'project' },
    );
    assert.deepEqual(
      selectGithubAccount({ machineId: 'M1', accounts: ACCOUNTS, bindings, revision: 7 }),
      { accountId: 'acct-beta', revision: 7, source: 'machine' },
    );
    // Two enabled accounts and no binding: an explicit choice is required, never a guess.
    assert.equal(selectGithubAccount({ machineId: 'M1', accounts: ACCOUNTS, bindings: {} }).error.code, 'account_required');
    // Exactly one enabled account is unambiguous.
    assert.deepEqual(selectGithubAccount({ machineId: 'M1', accounts: [ACCOUNTS[0]], bindings: {}, revision: 3 }),
      { accountId: 'acct-alpha', revision: 3, source: 'sole' });
    // Zero accounts and unbound preserves native behaviour.
    assert.equal(selectGithubAccount({ machineId: 'M1', accounts: [], bindings: {} }), null);
    assert.equal(selectGithubAccount({ machineId: 'M1', accounts: [{ accountId: 'x', login: 'x', enabled: false, machineId: 'M1' }], bindings: {} }), null);
  });

  test('a stale explicit/project/machine reference errors instead of falling back', () => {
    const disabled = [{ accountId: 'acct-dis', login: 'dis', enabled: false, machineId: 'M1' }, ACCOUNTS[0]];
    const otherMachine = [{ accountId: 'acct-other', login: 'other', enabled: true, machineId: 'M2' }, ACCOUNTS[0]];
    // A live machine binding must not rescue a stale explicit id.
    assert.equal(selectGithubAccount({ machineId: 'M1', explicitAccountId: 'gone', accounts: ACCOUNTS, bindings: { machine: 'acct-alpha' } }).error.code, 'account_unknown');
    // A live machine binding must not rescue a stale project binding either.
    assert.equal(selectGithubAccount({ machineId: 'M1', projectKey: 'github.com/O/R', accounts: ACCOUNTS, bindings: { machine: 'acct-alpha', projects: { 'github.com/O/R': 'gone' } } }).error.code, 'account_unknown');
    assert.equal(selectGithubAccount({ machineId: 'M1', accounts: ACCOUNTS, bindings: { machine: 'gone' } }).error.code, 'account_unknown');
    assert.equal(selectGithubAccount({ machineId: 'M1', explicitAccountId: 'acct-dis', accounts: disabled, bindings: { machine: 'acct-alpha' } }).error.code, 'account_disabled');
    assert.equal(selectGithubAccount({ machineId: 'M1', explicitAccountId: 'acct-other', accounts: otherMachine, bindings: {} }).error.code, 'account_machine_mismatch');
  });

  test('normalizeGitRemote accepts only canonical GitHub.com HTTPS/SSH remotes (case-stable)', () => {
    const accepted = [
      ['https://github.com/Owner/Repo.git', 'github.com/owner/repo'],
      ['https://github.com/Owner/Repo', 'github.com/owner/repo'],
      ['https://github.com/Owner/Repo/', 'github.com/owner/repo'],
      ['ssh://git@github.com/Owner/Repo.git', 'github.com/owner/repo'],
      ['ssh://git@github.com:22/Owner/Repo.git', 'github.com/owner/repo'],
      ['git@github.com:Owner/Repo.git', 'github.com/owner/repo'],
      ['git@github.com:Owner/Repo', 'github.com/owner/repo'],
      ['https://GitHub.COM/Owner/Repo.git', 'github.com/owner/repo'],
      // The owner is validated as a GitHub login and the repo by its own safe-character rule,
      // so a dotted/underscored or trailing-punctuation repo name is NOT a rejection and a
      // canonical key whose repo segment is `constructor`/`.github` stays valid.
      ['https://github.com/example/.github', 'github.com/example/.github'],
      ['git@github.com:Example/.github.git', 'github.com/example/.github'],
      ['https://github.com/Owner/Repo.', 'github.com/owner/repo.'],
      ['https://github.com/Owner/Repo-', 'github.com/owner/repo-'],
      ['https://github.com/Owner/repo_name', 'github.com/owner/repo_name'],
      ['github.com/Example/.github', 'github.com/example/.github'],
      ['https://github.com/Owner/constructor', 'github.com/owner/constructor'],
    ];
    for (const [input, expected] of accepted) {
      assert.equal(normalizeGitRemote(input), expected, input);
      // Normalization is idempotent: the canonical key round-trips unchanged.
      assert.equal(normalizeGitRemote(expected), expected, `${input} (idempotent)`);
    }
    const rejected = [
      '', 'not a remote', '/local/path', 'C:\\path\\repo',
      'https://user:pass@github.com/Owner/Repo.git',   // embedded credentials
      'https://token@github.com/Owner/Repo.git',       // embedded credential (bare token userinfo)
      'ssh://root@github.com/Owner/Repo.git',          // non-git ssh user
      'https://gitlab.com/Owner/Repo.git',             // non-GitHub host
      'git@github.example.com:Owner/Repo.git',         // non-GitHub host
      'https://github.com/Owner/Repo.git?x=1',         // query
      'https://github.com/Owner/Repo.git#frag',        // fragment
      'https://github.com:8443/Owner/Repo.git',        // non-GitHub port
      'https://github.com/Owner',                      // missing repo segment
      'https://github.com/Owner/Repo/extra',           // extra segment
      'https://github.com/../Repo',                    // traversal
      'https://github.com/Owner/..',                   // traversal
      'https://github.com/__proto__/Repo',             // owner is not a valid login
      'https://github.com/-bad/Repo',                  // login cannot start with a hyphen
      'https://github.com/bad-/Repo',                  // login cannot end with a hyphen
      'https://github.com/Owner/Repo git',             // whitespace
    ];
    for (const input of rejected) {
      assert.equal(normalizeGitRemote(input), '', input);
    }
    assert.equal(normalizeGitRemote(null), '');
    assert.equal(normalizeGitRemote(undefined), '');
  });

  test('redactGithubError rebuilds from an allowlisted code and drops every other field', () => {
    const hostile = Object.assign(new Error('leaked-token-ghp_sentinel'), {
      code: 'cli_unqualified',
      stdout: 'ghp_sentinel stdout',
      stderr: 'ghp_sentinel stderr',
      token: 'ghp_sentinel',
      configDir: '/private/root',
    });
    const redacted = redactGithubError(hostile, 'network_unavailable');
    assert.equal(redacted.code, 'cli_unqualified', 'an allowlisted code is preserved');
    assert.equal(JSON.stringify(redacted).includes('sentinel'), false);
    assert.equal(redacted.message, 'The configured GitHub CLI is not usable.');
    assert.equal(redacted.stdout, undefined);
    assert.equal(redacted.stderr, undefined);
    assert.equal(redacted.token, undefined);
    assert.equal(redacted.configDir, undefined);
    // An unrecognized code is replaced by the fallback, never passed through.
    assert.equal(redactGithubError(Object.assign(new Error('x'), { code: 'totally_made_up' }), 'reconnect_required').code, 'reconnect_required');
    assert.equal(redactGithubError(null, 'network_unavailable').code, 'network_unavailable');
    // githubError never lets an unknown code through and never interpolates input.
    assert.equal(githubError('made_up').code, 'invalid_argument');
    assert.equal(githubError('account_unknown').message, 'The selected GitHub account is unknown.');
  });

});

// ---------------------------------------------------------------------------
// The PURE session-env
// builder/stripper (packages/shared/github-session-env.js) and its one consumer on the
// non-owner sandbox path (packages/shared/sandbox-cli-env.js).
//
// Everything here is pure: no filesystem, no spawned process and no credential. The
// process-level behaviour (a guarded child, a real `git credential fill`, the launcher,
// the installer) lives in the integration tiers, which own those fixtures.
require('node:test').describe('GitHub session environment (pure contracts)', () => {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const {
    buildGithubSessionEnv,
    stripGithubSessionEnv,
    ACCOUNT_ID_ENV,
    MACHINE_ID_ENV,
    REVISION_ENV,
    CONFIG_COUNT_KEY,
    CREDENTIAL_HELPER_KEY,
    CREDENTIAL_USERNAME_KEY,
    MAX_CONFIG_COUNT,
  } = require('@memda/shared/github-session-env');
  const { SHIM_DIR, buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');

  const ACCOUNT_ID = '11111111-2222-3333-4444-555555555555';
  // A UUID that actually carries hex letters: `ACCOUNT_ID` is all digits, so its upper-case form is
  // byte-identical and would prove nothing about the canonical lower-case contract.
  const HEX_ACCOUNT_ID = '5e55f177-5e55-48ce-8df1-52462921bfe4';
  const MACHINE_ID = 'machine-abc';
  const HELPER_PATH = '/opt/memda/bin/ctm-gh-credential';
  const SELECTION = Object.freeze({
    accountId: ACCOUNT_ID, machineId: MACHINE_ID, revision: 7, login: 'example-user',
  });

  test('the zero-account path copies the base env byte-for-byte and adds nothing', () => {
    const baseEnv = { PATH: '/usr/bin', GH_TOKEN: 'gho_explicit', MEMDA_GITHUB_ACCOUNT_ID: ACCOUNT_ID };
    const before = JSON.stringify(baseEnv);
    const env = buildGithubSessionEnv({ baseEnv, selection: null, helperPath: HELPER_PATH });
    assert.deepEqual(env, baseEnv);
    assert.notEqual(env, baseEnv, 'a copy is returned, never the caller object');
    assert.equal(JSON.stringify(baseEnv), before, 'the caller env is untouched');
  });

  test('a selection appends exactly three host-scoped entries after the preserved ones', () => {
    const baseEnv = {
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Example User',
      GH_TOKEN: 'gho_explicit_override',
      GITHUB_TOKEN: 'gho_second_override',
    };
    const env = buildGithubSessionEnv({ baseEnv, selection: SELECTION, helperPath: HELPER_PATH });

    assert.equal(env.GIT_CONFIG_COUNT, '4');
    assert.equal(env.GIT_CONFIG_KEY_0, 'user.name', 'an existing entry keeps its index and value');
    assert.equal(env.GIT_CONFIG_VALUE_0, 'Example User');
    assert.equal(env.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
    assert.equal(env.GIT_CONFIG_VALUE_1, '', 'the first helper entry resets any inherited list');
    assert.equal(env.GIT_CONFIG_KEY_2, 'credential.https://github.com.helper');
    assert.equal(env.GIT_CONFIG_VALUE_2, `!'${HELPER_PATH}'`);
    assert.equal(env.GIT_CONFIG_KEY_3, 'credential.https://github.com.username');
    assert.equal(env.GIT_CONFIG_VALUE_3, 'example-user');

    assert.equal(env[ACCOUNT_ID_ENV], ACCOUNT_ID);
    assert.equal(env[MACHINE_ID_ENV], MACHINE_ID);
    assert.equal(env[REVISION_ENV], '7');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    // The caller's explicit overrides survive exactly; no token is ever invented here.
    assert.equal(env.GH_TOKEN, 'gho_explicit_override');
    assert.equal(env.GITHUB_TOKEN, 'gho_second_override');
    assert.equal(env.GIT_CONFIG_PARAMETERS, undefined, 'no legacy parameters transport is added');
    // Nothing beyond the three selectors and the knob names this feature.
    assert.deepEqual(
      Object.keys(env).filter((key) => key.startsWith('MEMDA_GITHUB_')).sort(),
      [ACCOUNT_ID_ENV, MACHINE_ID_ENV, REVISION_ENV].sort(),
    );
  });

  test('the helper value is POSIX-quoted, so a path with a space and an apostrophe survives sh', () => {
    const helperPath = "/opt/memda dir/it's here/ctm-gh-credential";
    const env = buildGithubSessionEnv({ baseEnv: { PATH: '/usr/bin' }, selection: SELECTION, helperPath });
    // base count 0: the helper entry is index 1 (index 0 is the reset, index 2 the username).
    assert.equal(env.GIT_CONFIG_KEY_1, CREDENTIAL_HELPER_KEY, 'the quoted value belongs to the helper entry');
    assert.equal(env.GIT_CONFIG_VALUE_1, "!'/opt/memda dir/it'\\''s here/ctm-gh-credential'");
    assert.equal(env.GIT_CONFIG_KEY_2, CREDENTIAL_USERNAME_KEY);
    assert.equal(env.GIT_CONFIG_VALUE_2, 'example-user', 'the username entry is not the quoted helper');
  });

  test('build never mutates its inputs', () => {
    const baseEnv = {
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: 'osxkeychain',
    };
    const selection = { accountId: ACCOUNT_ID, machineId: MACHINE_ID, revision: 3, login: 'example-user' };
    const before = JSON.stringify({ baseEnv, selection });
    buildGithubSessionEnv({ baseEnv, selection, helperPath: HELPER_PATH });
    assert.equal(JSON.stringify({ baseEnv, selection }), before);
  });

  test('a multiline inherited Git config value is carried through byte for byte', () => {
    // Git accepts a multiline config value, so the transport must preserve an embedded LF/CR exactly
    // rather than refusing (or normalising) the caller's own entry.
    const multiline = 'first line\nsecond line\r\nthird line';
    const baseEnv = {
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.signingkey',
      GIT_CONFIG_VALUE_0: multiline,
    };
    const before = JSON.stringify(baseEnv);
    const env = buildGithubSessionEnv({ baseEnv, selection: SELECTION, helperPath: HELPER_PATH });

    assert.equal(env.GIT_CONFIG_VALUE_0, multiline, 'the inherited value survives exactly');
    assert.equal(env.GIT_CONFIG_COUNT, '4');
    assert.equal(env.GIT_CONFIG_KEY_1, CREDENTIAL_HELPER_KEY);
    assert.equal(env.GIT_CONFIG_KEY_3, CREDENTIAL_USERNAME_KEY);
    assert.equal(env.GIT_CONFIG_VALUE_3, 'example-user');
    assert.equal(JSON.stringify(baseEnv), before, 'the caller env is untouched');
    // The non-owner strip re-indexes the same value: a multiline entry is not "malformed transport".
    assert.equal(stripGithubSessionEnv(baseEnv).GIT_CONFIG_VALUE_0, multiline);
  });

  test('the count bound is enforced before anything is written', () => {
    // The last count that still leaves room for the three owned entries.
    const full = {};
    for (let index = 0; index < MAX_CONFIG_COUNT - 3; index += 1) {
      full[`GIT_CONFIG_KEY_${index}`] = `user.key${index}`;
      full[`GIT_CONFIG_VALUE_${index}`] = `value-${index}`;
    }
    full[CONFIG_COUNT_KEY] = String(MAX_CONFIG_COUNT - 3);
    const fullBefore = JSON.stringify(full);
    const atBound = buildGithubSessionEnv({ baseEnv: full, selection: SELECTION, helperPath: HELPER_PATH });
    assert.equal(atBound[CONFIG_COUNT_KEY], String(MAX_CONFIG_COUNT), 'n = max - 3 still fits');
    assert.equal(atBound[`GIT_CONFIG_KEY_${MAX_CONFIG_COUNT - 3}`], CREDENTIAL_HELPER_KEY);
    assert.equal(atBound[`GIT_CONFIG_VALUE_${MAX_CONFIG_COUNT - 1}`], 'example-user');
    assert.equal(JSON.stringify(full), fullBefore, 'a successful build never mutates its input');

    // One entry more makes n + 3 exceed the declared bound: refused, and nothing is published.
    const over = {
      ...full,
      [`GIT_CONFIG_KEY_${MAX_CONFIG_COUNT - 3}`]: 'user.one-too-many',
      [`GIT_CONFIG_VALUE_${MAX_CONFIG_COUNT - 3}`]: 'value-one-too-many',
      [CONFIG_COUNT_KEY]: String(MAX_CONFIG_COUNT - 2),
    };
    const overBefore = JSON.stringify(over);
    assert.throws(
      () => buildGithubSessionEnv({ baseEnv: over, selection: SELECTION, helperPath: HELPER_PATH }),
      (error) => error.code === 'github_config_conflict',
    );
    assert.equal(JSON.stringify(over), overBefore, 'a refused build publishes no partial copy');
  });

  test('an incomplete or malformed selection is a fixed invalid_argument failure', () => {
    const cases = [
      { name: 'missing accountId', selection: { machineId: MACHINE_ID, revision: 1, login: 'u' } },
      { name: 'non-canonical accountId', selection: { accountId: 'acct-alpha', machineId: MACHINE_ID, revision: 1, login: 'u' } },
      { name: 'uppercase uuid', selection: { accountId: HEX_ACCOUNT_ID.toUpperCase(), machineId: MACHINE_ID, revision: 1, login: 'u' } },
      { name: 'empty machineId', selection: { accountId: ACCOUNT_ID, machineId: '', revision: 1, login: 'u' } },
      { name: 'machineId with a newline', selection: { accountId: ACCOUNT_ID, machineId: 'm\n1', revision: 1, login: 'u' } },
      { name: 'non-integer revision', selection: { accountId: ACCOUNT_ID, machineId: MACHINE_ID, revision: '1', login: 'u' } },
      { name: 'negative revision', selection: { accountId: ACCOUNT_ID, machineId: MACHINE_ID, revision: -1, login: 'u' } },
      { name: 'login with a slash', selection: { accountId: ACCOUNT_ID, machineId: MACHINE_ID, revision: 1, login: 'a/b' } },
      { name: 'missing login', selection: { accountId: ACCOUNT_ID, machineId: MACHINE_ID, revision: 1 } },
    ];
    for (const testCase of cases) {
      assert.throws(
        () => buildGithubSessionEnv({ baseEnv: {}, selection: testCase.selection, helperPath: HELPER_PATH }),
        (error) => error.code === 'invalid_argument' && !String(error.message).includes('acct-alpha'),
        testCase.name,
      );
    }
    for (const helperPath of [null, '', 'relative/path', '/opt/memda\n/helper', '/opt/memda\0helper']) {
      assert.throws(
        () => buildGithubSessionEnv({ baseEnv: {}, selection: SELECTION, helperPath }),
        (error) => error.code === 'invalid_argument',
        String(helperPath),
      );
    }
  });

  test('a malformed OWNER transport fails the build instead of being discarded', () => {
    const malformed = [
      { name: 'count without entries', env: { GIT_CONFIG_COUNT: '1' } },
      { name: 'entry without count', env: { GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'x' } },
      { name: 'non-decimal count', env: { GIT_CONFIG_COUNT: '01' } },
      { name: 'count and entries disagree', env: { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a', GIT_CONFIG_VALUE_0: '1' } },
      { name: 'key without value', env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name' } },
      { name: 'non-canonical index', env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_00: 'user.name', GIT_CONFIG_VALUE_00: 'x' } },
      { name: 'non-string value', env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 7 } },
      { name: 'value with a NUL', env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'a\0b' } },
      // A key that merely LOOKS like the transport is not ignorable: `GIT_CONFIG_KEY_bad` must not be
      // copied through as though the environment were understood.
      {
        name: 'stray key prefix',
        env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'x', GIT_CONFIG_KEY_bad: 'y' },
      },
      {
        name: 'stray value prefix',
        env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'x', 'GIT_CONFIG_VALUE_-1': 'y' },
      },
    ];
    for (const testCase of malformed) {
      assert.throws(
        () => buildGithubSessionEnv({ baseEnv: testCase.env, selection: SELECTION, helperPath: HELPER_PATH }),
        (error) => error.code === 'github_config_conflict',
        testCase.name,
      );
    }
  });

  test('strip removes the selectors, the legacy transport and the host-scoped entries', () => {
    const parentEnv = {
      PATH: '/usr/bin',
      KEEP_ME: '1',
      GIT_CONFIG_PARAMETERS: "'user.name=Someone'",
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Example User',
      GIT_CONFIG_KEY_1: 'credential.https://GitHub.com.helper',
      GIT_CONFIG_VALUE_1: "!'/opt/memda/bin/ctm-gh-credential'",
      GIT_CONFIG_KEY_2: 'credential.https://github.com.username',
      GIT_CONFIG_VALUE_2: 'example-user',
      MEMDA_GITHUB_ACCOUNT_ID: ACCOUNT_ID,
      MEMDA_GITHUB_OWNER_MACHINE_ID: MACHINE_ID,
      MEMDA_GITHUB_BINDING_REVISION: '7',
      MEMDA_GITHUB_SOMETHING_ELSE: '1',
    };
    const before = JSON.stringify(parentEnv);
    const env = stripGithubSessionEnv(parentEnv);

    assert.equal(env.KEEP_ME, '1');
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
    for (const key of Object.keys(env)) assert.equal(key.startsWith('MEMDA_GITHUB_'), false, key);
    assert.equal(env.GIT_CONFIG_COUNT, '1');
    assert.equal(env.GIT_CONFIG_KEY_0, 'user.name', 'a retained entry keeps its value and order');
    assert.equal(env.GIT_CONFIG_VALUE_0, 'Example User');
    assert.equal(env.GIT_CONFIG_KEY_1, undefined, 'no stale higher index survives');
    assert.equal(env.GIT_CONFIG_VALUE_1, undefined);
    assert.equal(JSON.stringify(parentEnv), before, 'the caller env is untouched');

    // A transport that only ever carried the managed entries leaves no count behind.
    const onlyManaged = stripGithubSessionEnv({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_0: "!'/opt/memda/bin/ctm-gh-credential'",
    });
    assert.equal(onlyManaged.GIT_CONFIG_COUNT, undefined);
    assert.equal(onlyManaged.GIT_CONFIG_KEY_0, undefined);
  });

  test('strip clears a MALFORMED indexed transport without touching unrelated env', () => {
    const env = stripGithubSessionEnv({
      PATH: '/usr/bin',
      KEEP_ME: '1',
      GIT_CONFIG_COUNT: 'nonsense',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Example User',
      GIT_CONFIG_KEY_bad: 'stray-key',
      'GIT_CONFIG_VALUE_-1': 'stray-value',
      MEMDA_GITHUB_ACCOUNT_ID: ACCOUNT_ID,
    });
    assert.equal(env.KEEP_ME, '1');
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.GIT_CONFIG_COUNT, undefined);
    assert.equal(env.GIT_CONFIG_KEY_0, undefined);
    assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
    assert.equal(env.GIT_CONFIG_KEY_bad, undefined, 'a stray prefixed key never survives the strip');
    assert.equal(env['GIT_CONFIG_VALUE_-1'], undefined);
    assert.equal(env.MEMDA_GITHUB_ACCOUNT_ID, undefined);
  });

  test('buildSandboxCliEnv strips the managed binding on the guarded path only', () => {
    const managed = {
      HOME: '/synthetic/home',
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Example User',
      GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'credential.https://github.com.username',
      GIT_CONFIG_VALUE_2: 'example-user',
      GIT_CONFIG_PARAMETERS: "'user.name=Someone'",
      MEMDA_GITHUB_ACCOUNT_ID: ACCOUNT_ID,
      MEMDA_GITHUB_OWNER_MACHINE_ID: MACHINE_ID,
      MEMDA_GITHUB_BINDING_REVISION: '7',
    };

    const guarded = buildSandboxCliEnv({
      baseEnv: managed,
      prepend: ['/opt/app/bin'],
      stateDir: '/synthetic/state',
    });
    assert.equal(guarded.GIT_CONFIG_COUNT, '1');
    assert.equal(guarded.GIT_CONFIG_KEY_0, 'user.name');
    assert.equal(guarded.GIT_CONFIG_VALUE_0, 'Example User');
    assert.equal(guarded.GIT_CONFIG_PARAMETERS, undefined);
    assert.equal(guarded.MEMDA_GITHUB_ACCOUNT_ID, undefined);
    assert.equal(guarded.MEMDA_GITHUB_OWNER_MACHINE_ID, undefined);
    assert.equal(guarded.MEMDA_GITHUB_BINDING_REVISION, undefined);
    assert.equal(guarded.PATH.split(path.delimiter)[0], SHIM_DIR, 'the shim stays PATH entry 1');
    assert.ok(guarded.PATH.split(path.delimiter).includes('/opt/app/bin'), 'a later prepend still lands after the shim');

    // The negative control keeps its contract: the guard-off env is the base env, unchanged.
    const guardOff = buildSandboxCliEnv({ baseEnv: { ...managed, CTM_SANDBOX_CLI_GUARD: '0' } });
    assert.deepEqual(guardOff, { ...managed, CTM_SANDBOX_CLI_GUARD: '0' });
  });
});

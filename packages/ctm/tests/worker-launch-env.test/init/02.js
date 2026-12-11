'use strict';
const S = require('../state');
const assertNo = require('../parts/01-assert-no');
const assert = require('node:assert/strict');
const path = require('node:path');
const FAKE_INSTANCE_PATH = '/Users/example-x/.claude/plugins/cache/y/bin:/opt/fake/bin:/usr/bin';
const FAKE_GH_TOKEN = 'ghp_fake_token_value';



S.test('Codex: line-break and bare date/time config controls', () => {
  const codex = (args) => S.projectNativeModelArguments({ agentType: 'codex', args });
  const assignment = (value) => codex(['-c', value]);
  // A raw CR/LF anywhere in a MODEL/EFFORT assignment is refused BEFORE trimming — whether it sits
  // before the key, between the key and `=`, or after `=`.
  for (const value of ['model=\n"gpt-5"', 'model="gpt-5"\n', '\nmodel="gpt-5"',
    'model\r\n=gpt-5', 'model_reasoning_effort=\nhigh']) {
    assert.equal(assignment(value).status, 'invalid', JSON.stringify(value));
    assert.equal(assignment(value).code, 'native_model_arguments_invalid', JSON.stringify(value));
  }
  // Unrelated keys keep their bytes: a line break in an unrelated assignment stays opaque, and the
  // remaining real model option is still found.
  assert.equal(codex(['-c', 'approval_policy=\nnever', '-m', 'gpt-5']).models[0].value, 'gpt-5');
  // A QUOTED date/time is a bounded string and stays valid under the model grammar …
  for (const [value, model] of [
    ['model="2026-10-16"', '2026-10-16'],
    ['model="1979-05-27T07:32:00Z"', '1979-05-27T07:32:00Z'],
    ["model='07:32:00'", '07:32:00'],
  ]) {
    assert.equal(assignment(value).models[0].value, model, value);
  }
  // … while the bare TOML date/time literals (which also satisfy the identifier shape) are refused.
  for (const value of ['model=2026-10-16', 'model=1979-05-27T07:32:00Z',
    'model=1979-05-27T07:32:00.999999-07:00', 'model=2026-10-16T07:32:00',
    'model=07:32:00', 'model=07:32:00.5']) {
    assert.equal(assignment(value).status, 'invalid', value);
  }
});

S.test('Codex: options after an ordinary prompt stay options, and a real -- still ends them', () => {
  const projected = (args) => S.projectNativeModelArguments({ agentType: 'codex', args });
  const promptFirst = ['ordinary prompt', '-m', 'gpt-5'];
  assert.equal(projected(promptFirst).command, null, 'a prompt positional is never a command');
  assert.equal(projected(promptFirst).interactive, true);
  assert.deepEqual(projected(promptFirst).models, [{ start: 1, end: 3, value: 'gpt-5', form: 'short-separate' }]);
  // a trailing CONFIG model assignment is parsed too …
  assert.deepEqual(projected(['ordinary prompt', '-c', 'model=gpt-5']).models,
    [{ start: 1, end: 3, value: 'gpt-5', form: 'short-separate' }]);
  // Only the REAL terminator ends option recognition: post-`--` text remains an operand.
  const terminated = ['ordinary prompt', '--', '-m', 'gpt-5'];
  assert.deepEqual(projected(terminated).models, []);
  assert.equal(projected(terminated).terminatorIndex, 1, 'the real `--` is the terminator');
});

S.test('the 4096-byte descriptor cap is separate from the 1 MiB argv cap', () => {
  const prompt = 'p'.repeat(8192);
  const descriptor = S.projectNativeModelArguments({ agentType: 'claude', args: [prompt] });
  assert.equal(descriptor.status, 'ready', 'an ordinary prompt is not descriptor-capped');
  assert.equal(descriptor.interactive, true);
  assert.deepEqual(descriptor.models, []);
  assert.deepEqual(descriptor.efforts, []);
  assert.ok(JSON.stringify(descriptor).length < 4096, 'the descriptor stays far below its own cap');
  const withModel = S.projectNativeModelArguments({ agentType: 'claude', args: [prompt, '--model', 'opus'] });
  assert.equal(withModel.status, 'ready');
  assert.deepEqual(withModel.models, [{ start: 1, end: 3, value: 'opus', form: 'long-separate' }]);
  assert.equal(S.projectNativeModelArguments({ agentType: 'claude', args: ['q'.repeat(1024 * 1024 + 1)] }).status, 'invalid');
});

// ---- Follow-up controls (the corrections + the independent review's remaining cases).

S.test('Codex does not hide quoted model config keys as unrelated configuration', () => {
  for (const value of ['"model"="o3"', "'model'='o3'", '"model_reasoning_effort"="high"', '"model".variant="o3"']) {
    const input = { agentType: 'codex', args: ['-m', 'gpt-5', '-c', value] };
    assert.equal(S.projectNativeModelArguments(input).status, 'invalid', value);
  }
  assert.equal(S.projectNativeModelArguments({ agentType: 'codex', args: ['-m', 'gpt-5', '-c', '"approval_policy"="never"'] }).status, 'ready', 'unrelated quoted key remains opaque');
});

// ---------------------------------------------------------------------------
// A NON-primary CTM launches its PTY with the sandbox CLI env; the PRIMARY is untouched.
//
// The PATH below is the incident's shape: a managed plugin wrapper dir FIRST (its `gh` auto-runs
// `gh auth login --web`, and the real `claude` runs `gh auth token` at startup), then a fake-CLI
// dir a test server prepends, then a system dir.
// ---------------------------------------------------------------------------


{ const __split_t = require('@memda/shared/sandbox-cli-env'); S.SHIM_DIR = __split_t.SHIM_DIR; }



// The knobs already exist in THIS test process (tools/lib-test-env.js builds every hermetic
// test env with buildSandboxCliEnv), so the primary assertions below need a distinctive inherited
// value to prove nothing overwrote it.
S.INHERITED_SENTINELS = Object.freeze({
  PATH: FAKE_INSTANCE_PATH,
  GH_TOKEN: FAKE_GH_TOKEN,
  GH_PROMPT_DISABLED: 'inherited-gh-prompt-disabled',
  GH_BROWSER: '/usr/bin/inherited-open',
  BROWSER: '/usr/bin/inherited-open',
  GIT_TERMINAL_PROMPT: 'inherited-terminal-prompt',
});
S.launchEnvBackup = null;

S.before(() => {
  S.launchEnvBackup = {};
  for (const [key, value] of Object.entries(S.INHERITED_SENTINELS)) {
    S.launchEnvBackup[key] = process.env[key];
    process.env[key] = value;
  }
});

S.after(() => {
  if (!S.launchEnvBackup) return;
  for (const key of Object.keys(S.INHERITED_SENTINELS)) {
    const prior = S.launchEnvBackup[key];
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  S.launchEnvBackup = null;
});

S.test('a NON-primary launch gets the sandbox CLI env (shim dir first, no plugin dir, token deleted)', () => {
  // Both spellings of "not the primary" must sandbox: an explicit false and an omitted field
  // (a caller that forgets to thread it fails CLOSED, never open).
  for (const ctx of [assertNo.launchCtx({ isPrimaryInstance: false, instanceRole: 'unknown' }), assertNo.launchCtx()]) {
    const env = S.resolveCreateLaunchParams(ctx).env;
    const entries = env.PATH.split(path.delimiter);
    assert.equal(entries[0], S.SHIM_DIR, 'the shim dir is PATH entry 0');
    assert.equal(entries.filter((entry) => entry.includes('/.claude/plugins/')).length, 0,
      'no managed-plugin wrapper dir survives (the incident PATH entry 0/1)');
    assert.ok(entries.includes('/opt/fake/bin'), 'the instance\'s own prepended dirs survive');
    assert.ok(entries.indexOf('/opt/fake/bin') < entries.indexOf('/usr/bin'),
      'the instance\'s PATH ORDER is preserved after the shim dir');
    assert.equal(env.GH_TOKEN, undefined, 'no GitHub credential reaches a non-primary PTY');
    assert.equal(env.GH_PROMPT_DISABLED, '1');
    assert.equal(env.GH_NO_UPDATE_NOTIFIER, '1');
    assert.equal(env.GH_BROWSER, path.join(S.SHIM_DIR, 'open'));
    assert.equal(env.BROWSER, path.join(S.SHIM_DIR, 'open'));
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.ok(env.CTM_SANDBOX_TRIPWIRE_LOG, 'the tripwire log is set -- this is what arms the PTY tripwire');
  }
});

S.test('a PRIMARY launch env is byte-identical to today', () => {
  const env = S.resolveCreateLaunchParams(assertNo.launchCtx({ isPrimaryInstance: true, instanceRole: 'primary' })).env;
  for (const [key, value] of Object.entries(S.INHERITED_SENTINELS)) {
    assert.equal(env[key], value, `primary: ${key} is the inherited value, unmodified`);
  }
  assert.equal(env.CTM_SANDBOX_TRIPWIRE_LOG, process.env.CTM_SANDBOX_TRIPWIRE_LOG,
    'whatever the process already had, unmodified');

  // Differential proof that the primary path is the PRE-CHANGE env: with the guard disarmed the
  // non-primary branch degenerates to `{...env}` reassigned in place, so the primary result and the
  // guard-off result must be the same object content (modulo the guard key itself).
  const priorGuard = process.env.CTM_SANDBOX_CLI_GUARD;
  try {
    process.env.CTM_SANDBOX_CLI_GUARD = '0';
    const guardOffEnv = S.resolveCreateLaunchParams(assertNo.launchCtx({ isPrimaryInstance: false, instanceRole: 'unknown' })).env;
    const withoutGuardKey = (source) => { const copy = { ...source }; delete copy.CTM_SANDBOX_CLI_GUARD; return copy; };
    assert.deepEqual(withoutGuardKey(guardOffEnv), withoutGuardKey(env));
  } finally {
    if (priorGuard === undefined) delete process.env.CTM_SANDBOX_CLI_GUARD;
    else process.env.CTM_SANDBOX_CLI_GUARD = priorGuard;
  }
});

S.test('Codex: an escaped quoted model key cannot bypass the conservative refusal', () => {
  // Runtime text is `"model"="o3"`, which decodes to the `model` key.
  const escaped = '"\\u006dodel"="o3"';
  const input = { agentType: 'codex', args: ['-m', 'gpt-5', '-c', escaped] };
  assert.equal(S.projectNativeModelArguments(input).status, 'invalid');
  // A quoted literal in the VALUE is never read as a key, and an unrelated key stays opaque.
  assert.equal(S.projectNativeModelArguments({ agentType: 'codex', args: ['-m', 'gpt-5', '-c', 'approval_policy="model"'] }).status, 'ready');
  assert.equal(S.projectNativeModelArguments({ agentType: 'codex', args: ['-m', 'gpt-5', '-c', 'note=model'] }).models[0].value, 'gpt-5');
});

// The instance-role truth
// table. A describe() so its helpers and its before/after hooks stay scoped to these cases; it lives here
// because CTM's unit tier is at its test-file ceiling.
require('node:test').describe('instance role', () => {

  // The instance-role truth table, plus the ONE launch-path behaviour change (shouldSandboxCli).
  //
  // Every case injects `env` and `configDir` — nothing here reads or writes the real environment —
  // and every install root / marker / data dir lives under a freshly made temp dir.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const { resolveInstanceRole, shouldSandboxCli } = require('../../../lib/instance-role');
  const { resolveCreateLaunchParams } = require('../../../lib/create/resolve-launch-params');
  const { SHIM_DIR } = require('@memda/shared/sandbox-cli-env');

  const MARKER = '.create-memda.json';
  const tmpRoots = [];

  function makeTmp(prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpRoots.push(dir);
    return dir;
  }

  function writeMarker(root, value) {
    fs.writeFileSync(path.join(root, MARKER), typeof value === 'string' ? value : JSON.stringify(value));
  }

  function makeDataDir(root, name = 'data') {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  test.after(() => {
    for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  // ── Test ────────────────────────────────────────────────────────────────

  test('test: NODE_TEST_CONTEXT wins over a canonical dir AND an install root', () => {
    const home = makeTmp('ctm-role-home-');
    const installRoot = makeTmp('ctm-role-install-');
    const dataDir = makeDataDir(installRoot);
    writeMarker(installRoot, { status: 'installed', dataDir });
    const env = { HOME: home, NODE_TEST_CONTEXT: '1', MEMDA_INSTALL_ROOT: installRoot };
    assert.deepEqual(resolveInstanceRole({ env, configDir: path.join(home, '.memda', 'data') }),
      { role: 'test', reason: 'node-test-context' });
    assert.deepEqual(resolveInstanceRole({ env, configDir: dataDir }),
      { role: 'test', reason: 'node-test-context' });
  });

  test('test: CTM_TEST_HERMETIC=1 (the existing isHermeticTestEnv predicate)', () => {
    const home = makeTmp('ctm-role-home-');
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: home, CTM_TEST_HERMETIC: '1' }, configDir: path.join(home, '.memda', 'data') }),
      { role: 'test', reason: 'hermetic' },
    );
    // Only the exact '1' is hermetic — the predicate is not a truthiness test.
    assert.equal(resolveInstanceRole({ env: { HOME: home, CTM_TEST_HERMETIC: '0' }, configDir: path.join(home, '.memda', 'data') }).role,
      'primary');
  });

  // ── Dev ─────────────────────────────────────────────────────────────────

  test('dev: DEV_CTM_PORT wins over a canonical data dir', () => {
    const home = makeTmp('ctm-role-home-');
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: home, DEV_CTM_PORT: '3499' }, configDir: path.join(home, '.memda', 'data') }),
      { role: 'dev', reason: 'dev-port' },
    );
  });

  // ── Primary ─────────────────────────────────────────────────────────────

  test('primary: configDir resolves to the canonical ~/.memda/data', () => {
    const home = makeTmp('ctm-role-home-');
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: home }, configDir: path.join(home, '.memda', 'data') }),
      { role: 'primary', reason: 'canonical-data-dir' },
    );
    // ...and the default (no configDir, no CTM_DATA_DIR) resolves to the same canonical dir.
    assert.deepEqual(resolveInstanceRole({ env: { HOME: home } }), { role: 'primary', reason: 'canonical-data-dir' });
  });

  test('primary: canonical dir + an install root is still primary (order wins)', () => {
    const home = makeTmp('ctm-role-home-');
    const installRoot = makeTmp('ctm-role-install-');
    writeMarker(installRoot, { status: 'installed', dataDir: makeDataDir(installRoot) });
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: home, MEMDA_INSTALL_ROOT: installRoot }, configDir: path.join(home, '.memda', 'data') }),
      { role: 'primary', reason: 'canonical-data-dir' },
    );
  });

  // ── Installed ───────────────────────────────────────────────────────────

  test('installed: install root + status:installed marker + matching data dir', () => {
    const installRoot = makeTmp('ctm-role-install-');
    const dataDir = makeDataDir(installRoot);
    writeMarker(installRoot, { status: 'installed', dataDir });
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: dataDir }),
      { role: 'installed', reason: 'install-marker' },
    );
  });

  test('installed: a marker without dataDir falls back to <root>/data', () => {
    const installRoot = makeTmp('ctm-role-install-');
    const dataDir = makeDataDir(installRoot);
    writeMarker(installRoot, { status: 'installed' });
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: dataDir }),
      { role: 'installed', reason: 'install-marker' },
    );
  });

  test('installed: a symlinked data dir compares through realpath', () => {
    const installRoot = makeTmp('ctm-role-install-');
    const physical = makeDataDir(installRoot, 'data-real');
    fs.symlinkSync(physical, path.join(installRoot, 'data'));
    writeMarker(installRoot, { status: 'installed', dataDir: path.join(installRoot, 'data') });
    // The declared path is the LINK, the effective dir is the physical target.
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: physical }),
      { role: 'installed', reason: 'install-marker' },
    );
    // ...and the other way round: declared physical, effective the link.
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: path.join(installRoot, 'data') }),
      { role: 'installed', reason: 'install-marker' },
    );
  });

  // ── Everything else fails closed ───────────────────────────────────────

  test('unknown: an install root with no marker file', () => {
    const installRoot = makeTmp('ctm-role-install-');
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: makeDataDir(installRoot) }),
      { role: 'unknown', reason: 'install-root-without-marker' },
    );
  });

  test('unknown: a marker whose status is not "installed"', () => {
    const installRoot = makeTmp('ctm-role-install-');
    const dataDir = makeDataDir(installRoot);
    writeMarker(installRoot, { status: 'installing', dataDir });
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: dataDir }),
      { role: 'unknown', reason: 'install-root-without-marker' },
    );
  });

  test('unknown: data dir mismatch — a test server spawned INSIDE an installed instance', () => {
    const installRoot = makeTmp('ctm-role-install-');
    const dataDir = makeDataDir(installRoot);
    writeMarker(installRoot, { status: 'installed', dataDir });
    const scratch = makeTmp('ctm-role-scratch-');
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: scratch }),
      { role: 'unknown', reason: 'install-marker-datadir-mismatch' },
    );
  });

  test('unknown: a marker that is not valid JSON', () => {
    const installRoot = makeTmp('ctm-role-install-');
    writeMarker(installRoot, '{ not json');
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: makeTmp('ctm-role-home-'), MEMDA_INSTALL_ROOT: installRoot }, configDir: makeDataDir(installRoot) }),
      { role: 'unknown', reason: 'install-marker-unreadable' },
    );
  });

  test('unknown: no install root and no canonical dir (a scratch/worktree CTM)', () => {
    const home = makeTmp('ctm-role-home-');
    assert.deepEqual(
      resolveInstanceRole({ env: { HOME: home }, configDir: makeTmp('ctm-role-scratch-') }),
      { role: 'unknown', reason: 'non-canonical' },
    );
  });

  // ── The sandbox predicate ───────────────────────────────────────────────

  test('shouldSandboxCli: un-sandboxed for primary/installed only; undefined fails closed', () => {
    assert.equal(shouldSandboxCli('primary'), false);
    assert.equal(shouldSandboxCli('installed'), false);
    for (const role of ['test', 'dev', 'unknown', undefined, null, '', 'PRIMARY', 0]) {
      assert.equal(shouldSandboxCli(role), true, `${String(role)} must sandbox`);
    }
  });

  // ── The one launch-path behaviour change ────────────────────────────────

  // The launch env must be readable from a known, non-sandboxed starting point: the runner builds
  // the test process env with buildSandboxCliEnv (tools/lib-test-env.js), so both the path sentinel
  // and a cleared tripwire key are set here and restored in after() (never at module top level).
  const SENTINEL_PATH = '/opt/inherited/bin:/usr/bin';
  let envBackup = null;

  test.before(() => {
    envBackup = { PATH: process.env.PATH, CTM_SANDBOX_TRIPWIRE_LOG: process.env.CTM_SANDBOX_TRIPWIRE_LOG };
    process.env.PATH = SENTINEL_PATH;
    delete process.env.CTM_SANDBOX_TRIPWIRE_LOG;
  });

  test.after(() => {
    if (!envBackup) return;
    if (envBackup.PATH === undefined) delete process.env.PATH; else process.env.PATH = envBackup.PATH;
    if (envBackup.CTM_SANDBOX_TRIPWIRE_LOG === undefined) delete process.env.CTM_SANDBOX_TRIPWIRE_LOG;
    else process.env.CTM_SANDBOX_TRIPWIRE_LOG = envBackup.CTM_SANDBOX_TRIPWIRE_LOG;
    envBackup = null;
  });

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

  test('launch env: installed is NOT sandboxed; unknown and undefined still are', () => {
    const installed = resolveCreateLaunchParams(launchCtx({ instanceRole: 'installed' })).env;
    assert.equal(installed.PATH, SENTINEL_PATH, 'installed: the inherited PATH is handed to the PTY unchanged');
    assert.equal(installed.CTM_SANDBOX_TRIPWIRE_LOG, undefined, 'installed: no tripwire is armed');

    for (const role of ['unknown', undefined]) {
      const env = resolveCreateLaunchParams(launchCtx({ instanceRole: role })).env;
      const label = role === undefined ? 'undefined' : role;
      assert.equal(env.PATH.split(path.delimiter)[0], SHIM_DIR, `${label}: the shim dir is PATH entry 0`);
      assert.ok(env.CTM_SANDBOX_TRIPWIRE_LOG, `${label}: the tripwire log is armed`);
    }

    // The primary stays byte-identical too (the safety invariant).
    const primary = resolveCreateLaunchParams(launchCtx({ instanceRole: 'primary' })).env;
    assert.equal(primary.PATH, SENTINEL_PATH);
    assert.equal(primary.CTM_SANDBOX_TRIPWIRE_LOG, undefined);
  });
});

// ---------------------------------------------------------------------------
// Follow-up: a worker's model endpoint and token must come
// only from the LAUNCHING CTM's own route resolution (the `msg.env` resolveWorkerLaunchParams /
// buildWorkerClaudeEnv produced), never from the ambient `process.env` a dev CTM inherits when it
// is started from inside a worker or lane shell -- an inherited pair reaches the OUTER proxy and is
// refused with 403 `worker_token_binding_mismatch`. These drive the real seam every worker launch
// uses (resolveCreateLaunchParams), with `process.env` poisoned in before() and restored in after()
// (never at module top level).
// ---------------------------------------------------------------------------

const AMBIENT_TOKEN = 'ctmw_' + 'a'.repeat(32);
const AMBIENT_BASE_URL = 'http://127.0.0.1:3999/r/outer-alias';
const MINTED_TOKEN = 'ctmw_' + 'b'.repeat(32);
const MINTED_BASE_URL = 'http://127.0.0.1:3459/r/worker-route';
let ambientAnthropicBackup = null;

S.before(() => {
  ambientAnthropicBackup = {
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  };
  process.env.ANTHROPIC_AUTH_TOKEN = AMBIENT_TOKEN;
  process.env.ANTHROPIC_BASE_URL = AMBIENT_BASE_URL;
});

S.after(() => {
  if (!ambientAnthropicBackup) return;
  for (const key of Object.keys(ambientAnthropicBackup)) {
    if (ambientAnthropicBackup[key] === undefined) delete process.env[key];
    else process.env[key] = ambientAnthropicBackup[key];
  }
  ambientAnthropicBackup = null;
});

// The launch-supplied env threaded as `msg.env`, exactly as delegate-worker.js / worker-continuation.js
// pass it into handleCreate (the same ctx shape assertNo.launchCtx builds for the sibling tests).
function launchEnvCtx(cmd, launchEnv) {
  return assertNo.launchCtx({ msg: { title: '', label: '', cmd, args: [], cwd: '/tmp/proj', env: launchEnv } });
}

S.test('follow-up: a built-in-alias worker never inherits the ambient ctmw_ pair', () => {
  // The anthropic-oauth alias deliberately omits the pair (Claude uses its own CLI auth), so the
  // ambient pair must not survive the merge as if the launch had minted it.
  const env = S.resolveCreateLaunchParams(launchEnvCtx('claude', {
    CTM_WORKER_AGENT: 'claude', ANTHROPIC_MODEL: 'claude-sonnet-5',
  })).env;
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_MODEL, 'claude-sonnet-5');
});

S.test('follow-up: a routed worker carries its OWN minted pair, never the ambient one', () => {
  const env = S.resolveCreateLaunchParams(launchEnvCtx('claude', {
    CTM_WORKER_AGENT: 'claude', ANTHROPIC_MODEL: 'claude-sonnet-5',
    ANTHROPIC_AUTH_TOKEN: MINTED_TOKEN, ANTHROPIC_BASE_URL: MINTED_BASE_URL,
  })).env;
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, MINTED_TOKEN);
  assert.equal(env.ANTHROPIC_BASE_URL, MINTED_BASE_URL);
  assert.notEqual(env.ANTHROPIC_AUTH_TOKEN, AMBIENT_TOKEN);
});

S.test('follow-up: an interactive claude lead under the same ambient env is stripped too', () => {
  // The identical early return used to fire for a non-worker interactive `claude` spawned by such a
  // CTM; with no launch-supplied pair, pass 2's blanket strip applies as for any other session.
  const env = S.resolveCreateLaunchParams(launchEnvCtx('claude', {})).env;
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

S.test('follow-up: a codex worker keeps its OWN CTM_WORKER_TOKEN and drops cross-provider keys', () => {
  // A Codex worker carries no ANTHROPIC_* pair; its CTM_WORKER_TOKEN is trusted only because the
  // launch supplied it, and the cross-provider strip still runs on that trusted spawn.
  const env = S.resolveCreateLaunchParams(launchEnvCtx('codex', {
    CTM_WORKER_AGENT: 'codex', CTM_WORKER_TOKEN: MINTED_TOKEN,
    VLLM_API_KEY: 'vllm-ambient', PORTKEY_API_KEY: 'pk-ambient',
  })).env;
  assert.equal(env.CTM_WORKER_TOKEN, MINTED_TOKEN);
  assert.equal(env.VLLM_API_KEY, undefined);
  assert.equal(env.PORTKEY_API_KEY, undefined);
});
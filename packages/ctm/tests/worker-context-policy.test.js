'use strict';
// The worker prompt diet and the per-harness compaction policy, plus the three wiring points
// that carry them (Claude env / Codex argv / the routed Codex catalog). Every probe-proven
// value is pinned here; the probe evidence itself is in the module header and the report.

const test = require('node:test');
const { describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  WORKER_CONTEXT_POLICY, PROMPT_DIET_FLAG, CLAUDE_AUTOCOMPACT_PCT_FLAG, CODEX_AUTOCOMPACT_TOKENS_FLAG,
  workerPromptDietArgs, workerCompactionArgs,
} = require('../lib/worker-context-policy');
const { resolveWorkerLaunchParams, resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');
const { buildRoutedCodexModelCatalog, writeRoutedCodexCatalogIfNeeded } = require('../lib/codex-worker-model-catalog');
// The worker secret-read guard lands in the SAME --settings JSON this module feeds (see
// worker-launch-sandbox.js); the wiring assertions below expect it there. The guard's own cases
// live at the bottom of this file (moved out of a dedicated test file so the tests/ file count
// stays under its ratchet ceiling).
const {
  WORKER_SECRET_READ_MESSAGE, WORKER_SECRET_READ_COMMANDS,
  workerSecretReadPaths, workerSecretReadDenyRules, workerClaudeSettingsArgs,
} = require('../lib/session-create/worker-launch-sandbox');
const { parseRule, commandMatchesSpec } = require('../lib/permission-match');
const GUARD_SETTINGS = { permissions: { deny: workerSecretReadDenyRules() } };

// Never touch process.env at module top level -- capture and restore inside the file's
// own before/after, so a sibling test file sharing this process never sees the flag.
// Knobs are cleared too, so the default-path assertions run against unset flags.
const MANAGED_FLAGS = [PROMPT_DIET_FLAG, CLAUDE_AUTOCOMPACT_PCT_FLAG, CODEX_AUTOCOMPACT_TOKENS_FLAG];
let savedFlag;
let savedKnobs;
before(() => {
  savedFlag = process.env[PROMPT_DIET_FLAG];
  savedKnobs = MANAGED_FLAGS.map((name) => [name, process.env[name]]);
  for (const name of MANAGED_FLAGS) delete process.env[name];
});
after(() => {
  if (savedFlag === undefined) delete process.env[PROMPT_DIET_FLAG];
  else process.env[PROMPT_DIET_FLAG] = savedFlag;
  for (const [name, value] of savedKnobs) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function withFlag(value, fn) {
  if (value === undefined) delete process.env[PROMPT_DIET_FLAG];
  else process.env[PROMPT_DIET_FLAG] = value;
  try {
    return fn();
  } finally {
    if (savedFlag === undefined) delete process.env[PROMPT_DIET_FLAG];
    else process.env[PROMPT_DIET_FLAG] = savedFlag;
  }
}

// The window env var the CLI itself reads, set here to stand in for a lead's inherited
// value (lib/lead-session-policy.js gives a lead 400000/600000).
const WINDOW_ENV_KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';

/** set/clear the parent/lead window env var only for the duration of one case. */
function withParentWindow(value, fn) {
  const saved = process.env[WINDOW_ENV_KEY];
  if (value === undefined) delete process.env[WINDOW_ENV_KEY];
  else process.env[WINDOW_ENV_KEY] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[WINDOW_ENV_KEY];
    else process.env[WINDOW_ENV_KEY] = saved;
  }
}

/** set/clear the knob env vars only for the duration of one case. */
function withKnobs(values, fn) {
  for (const name of MANAGED_FLAGS) delete process.env[name];
  for (const [name, value] of Object.entries(values || {})) process.env[name] = value;
  try {
    return fn();
  } finally {
    for (const name of MANAGED_FLAGS) delete process.env[name];
  }
}

/** The async twin of withKnobs: the knob must stay set across an awaited call, not just a sync one. */
async function withKnobsAsync(values, fn) {
  for (const name of MANAGED_FLAGS) delete process.env[name];
  for (const [name, value] of Object.entries(values || {})) process.env[name] = value;
  try {
    return await fn();
  } finally {
    for (const name of MANAGED_FLAGS) delete process.env[name];
  }
}

function fakeToken() {
  return 'ctmw_' + '5'.repeat(32);
}
const CLAUDE_OPTS = {
  agent: 'claude', alias: 'route-x', model: 'claude-sonnet-5', token: fakeToken(), proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
};
const CODEX_OPTS = {
  agent: 'codex', alias: 'route-x', model: 'gpt-5', token: fakeToken(), proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/abc-123.md',
};

// The LEAD fixture. A lead runs the other builder (`resolveCreateLaunchParams`), and
// the worker pin must not move a single byte of it. Only the deterministic half is frozen (cmd +
// argv); the lead env is `{ ...process.env, ... }`, so a host value can only ever be carried
// through verbatim -- asserted separately as "this module adds nothing".
const LEAD_UUID = '5e55efc0-5e55-4359-83af-25bacb2127fb';
const LEAD_FIXTURE = { cmd: 'claude', args: ['--session-id', LEAD_UUID] };
function LEAD_CTX() {
  return {
    msg: { title: '', label: '', cmd: 'claude', args: [], cwd: '/tmp/proj' },
    ws: null,
    id: LEAD_UUID,
    preparedLaunchPlan: {},
    serverConfig: { SHELL: '/bin/zsh', HOME: '/Users/x' },
    cwd: '/tmp/proj',
    PORT: 3456,
    codexResumeCwdGuardEnabled: false,
    nativeAgentModelArgsEnabled: false,
    nativeModelArgsTraceEnabled: false,
    codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false,
    wsSend: () => {},
    detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {},
    withCodexResumeCd: (args) => args,
    isResumeLaunchFn: () => false,
    prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}),
    recordSessionDiagnostic: () => {},
  };
}

describe('WORKER_CONTEXT_POLICY', () => {
  test('is frozen with the exact values (244,800 = floor(272,000 * 0.9); Claude pinned 200,000)', () => {
    assert.deepEqual(WORKER_CONTEXT_POLICY.codex, { autoCompactTokenLimit: 244800 });
    assert.deepEqual(WORKER_CONTEXT_POLICY.claude, { autoCompactPct: null, autoCompactWindow: 200000 });
    assert.ok(Object.isFrozen(WORKER_CONTEXT_POLICY));
    assert.ok(Object.isFrozen(WORKER_CONTEXT_POLICY.codex));
    assert.ok(Object.isFrozen(WORKER_CONTEXT_POLICY.claude));
    assert.equal(Math.floor(272000 * 0.9), WORKER_CONTEXT_POLICY.codex.autoCompactTokenLimit);
  });
});

describe('workerPromptDietArgs', () => {
  test('claude: the auto-memory env by default, no settings key (unproven key omitted)', () => {
    assert.deepEqual(workerPromptDietArgs('claude', {}), {
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
      settings: {},
      codexConfig: [],
    });
  });
  test('codex: the proven skills.include_instructions=false pair by default', () => {
    assert.deepEqual(workerPromptDietArgs('codex', {}), {
      env: {},
      settings: {},
      codexConfig: ['-c', 'skills.include_instructions=false'],
    });
  });
  test(`both harnesses are empty with ${PROMPT_DIET_FLAG}=0`, () => {
    assert.deepEqual(workerPromptDietArgs('claude', { [PROMPT_DIET_FLAG]: '0' }), { env: {}, settings: {}, codexConfig: [] });
    assert.deepEqual(workerPromptDietArgs('codex', { [PROMPT_DIET_FLAG]: '0' }), { env: {}, settings: {}, codexConfig: [] });
  });
  test('an explicit env object wins over process.env, and each call returns fresh objects', () => {
    process.env[PROMPT_DIET_FLAG] = '1';
    try {
      assert.deepEqual(workerPromptDietArgs('codex', { [PROMPT_DIET_FLAG]: '0' }).codexConfig, []);
      assert.deepEqual(workerPromptDietArgs('codex').codexConfig, ['-c', 'skills.include_instructions=false']);
    } finally {
      delete process.env[PROMPT_DIET_FLAG];
    }
    const a = workerPromptDietArgs('claude');
    const b = workerPromptDietArgs('claude');
    assert.notEqual(a.env, b.env, 'a caller may merge into the result without touching a constant');
  });
  test('an unknown agent gets the empty result', () => {
    assert.deepEqual(workerPromptDietArgs('dsh', {}), { env: {}, settings: {}, codexConfig: [] });
  });
});

describe('workerCompactionArgs', () => {
  test('codex yields the catalog field; claude yields the pinned window in env', () => {
    assert.deepEqual(workerCompactionArgs('codex'), { env: {}, catalog: { auto_compact_token_limit: 244800 } });
    assert.deepEqual(workerCompactionArgs('claude'), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' }, catalog: {} });
  });
  test('a caller-supplied policy is honoured', () => {
    const policy = { codex: { autoCompactTokenLimit: 100000 }, claude: { autoCompactPct: 0.8, autoCompactWindow: 200000 } };
    assert.deepEqual(workerCompactionArgs('codex', policy).catalog, { auto_compact_token_limit: 100000 });
    assert.deepEqual(workerCompactionArgs('claude', policy).env, {
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '0.8',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
    });
  });
});

describe('compaction-threshold knobs', () => {
  test('unset: every output is byte-identical to today (no knob keys anywhere)', () => {
    withKnobs({}, () => {
      assert.deepEqual(workerPromptDietArgs('claude', process.env).env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
      assert.deepEqual(workerCompactionArgs('codex', undefined, process.env).catalog, { auto_compact_token_limit: 244800 });
    });
  });
  test(`${CLAUDE_AUTOCOMPACT_PCT_FLAG}=60 adds exactly CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=60 to the claude env`, () => {
    assert.deepEqual(
      workerPromptDietArgs('claude', { [CLAUDE_AUTOCOMPACT_PCT_FLAG]: '60' }).env,
      { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' },
    );
  });
  test('the claude knob is a separate experiment flag: it survives CTM_WORKER_PROMPT_DIET2=0', () => {
    assert.deepEqual(
      workerPromptDietArgs('claude', { [PROMPT_DIET_FLAG]: '0', [CLAUDE_AUTOCOMPACT_PCT_FLAG]: '60' }).env,
      { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' },
    );
  });
  test('the claude knob never leaks into the codex branch or an unknown agent', () => {
    const env = { [CLAUDE_AUTOCOMPACT_PCT_FLAG]: '60' };
    assert.deepEqual(workerPromptDietArgs('codex', env).env, {});
    assert.deepEqual(workerPromptDietArgs('dsh', env), { env: {}, settings: {}, codexConfig: [] });
  });
  test(`${CODEX_AUTOCOMPACT_TOKENS_FLAG}=160000 replaces the catalog limit`, () => {
    assert.deepEqual(
      workerCompactionArgs('codex', undefined, { [CODEX_AUTOCOMPACT_TOKENS_FLAG]: '160000' }).catalog,
      { auto_compact_token_limit: 160000 },
    );
  });
  test('invalid values are ignored, never passed on', () => {
    for (const bad of ['0', '-5', 'abc', '101', '1.5', '']) {
      assert.equal(workerPromptDietArgs('claude', { [CLAUDE_AUTOCOMPACT_PCT_FLAG]: bad }).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined, `pct ${bad}`);
    }
    for (const bad of ['0', '-5', 'abc', '19999', '1.5', '']) {
      assert.deepEqual(workerCompactionArgs('codex', undefined, { [CODEX_AUTOCOMPACT_TOKENS_FLAG]: bad }).catalog, { auto_compact_token_limit: 244800 }, `tokens ${bad}`);
    }
    // Boundary values that ARE in range are honoured.
    assert.equal(workerPromptDietArgs('claude', { [CLAUDE_AUTOCOMPACT_PCT_FLAG]: '1' }).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '1');
    assert.equal(workerPromptDietArgs('claude', { [CLAUDE_AUTOCOMPACT_PCT_FLAG]: '100' }).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '100');
    assert.equal(workerCompactionArgs('codex', undefined, { [CODEX_AUTOCOMPACT_TOKENS_FLAG]: '20000' }).catalog.auto_compact_token_limit, 20000);
  });
  test('a valid knob wins over a caller-supplied policy', () => {
    const policy = { codex: { autoCompactTokenLimit: 100000 }, claude: {} };
    assert.equal(workerCompactionArgs('codex', policy, { [CODEX_AUTOCOMPACT_TOKENS_FLAG]: '160000' }).catalog.auto_compact_token_limit, 160000);
  });
});

describe('resolveWorkerLaunchParams wiring', () => {
  test('claude: diet env present by default and absent with the flag off; --settings stays ONE pair', () => {
    withFlag(undefined, () => {
      const launch = resolveWorkerLaunchParams(CLAUDE_OPTS);
      assert.equal(launch.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
      assert.equal(launch.args.filter((a) => a === '--settings').length, 1);
      assert.deepEqual(JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]), GUARD_SETTINGS);
    });
    withFlag('0', () => {
      const launch = resolveWorkerLaunchParams(CLAUDE_OPTS);
      assert.equal(launch.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined);
      assert.equal(launch.args.filter((a) => a === '--settings').length, 1);
      assert.deepEqual(JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]), GUARD_SETTINGS);
    });
  });
  test('claude: the pct knob rides the worker env (end-to-end wiring)', () => {
    withKnobs({ [CLAUDE_AUTOCOMPACT_PCT_FLAG]: '60' }, () => {
      const launch = resolveWorkerLaunchParams(CLAUDE_OPTS);
      assert.equal(launch.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '60');
    });
    withKnobs({}, () => {
      assert.equal(resolveWorkerLaunchParams(CLAUDE_OPTS).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined);
    });
  });
  test('codex: the diet -c pair rides the argv by default and is absent with the flag off', () => {
    withFlag(undefined, () => {
      const launch = resolveWorkerLaunchParams(CODEX_OPTS);
      const at = launch.args.indexOf('skills.include_instructions=false');
      assert.ok(at > -1, 'the diet value is present');
      assert.equal(launch.args[at - 1], '-c', 'the diet value is preceded by -c');
      assert.equal(launch.args.filter((a) => a === 'skills.include_instructions=false').length, 1);
    });
    withFlag('0', () => {
      const launch = resolveWorkerLaunchParams(CODEX_OPTS);
      assert.ok(!launch.args.includes('skills.include_instructions=false'));
    });
  });
});

// Since Claude Code 2.1.323 delegated workers stopped compacting -- the CLI
// derives the window for the unrecognized `deepseek-v4p1-flash` model id itself and never reached
// the trigger. CTM now pins the window on the worker's own env. These cases pin the wiring: the
// pin is always present, it beats an inherited lead value, it rides create AND resume, it never
// touches a lead or a Codex worker, and the pct knob still works next to it.
describe('pinned worker auto-compact window', () => {
  const PIN = String(WORKER_CONTEXT_POLICY.claude.autoCompactWindow);

  test('the policy pins the pre-cutoff effective window (200000, not null)', () => {
    assert.equal(WORKER_CONTEXT_POLICY.claude.autoCompactWindow, 200000);
    assert.equal(PIN, '200000');
  });

  test('a Claude worker launch resolves CLAUDE_CODE_AUTO_COMPACT_WINDOW=<policy value>', () => {
    withParentWindow(undefined, () => {
      const launch = resolveWorkerLaunchParams(CLAUDE_OPTS);
      assert.equal(launch.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, PIN);
    });
  });

  test('an inherited parent/lead window of 600000 is overridden for the worker', () => {
    withParentWindow('600000', () => {
      const launch = resolveWorkerLaunchParams(CLAUDE_OPTS);
      assert.equal(launch.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
      assert.notEqual(launch.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, process.env[WINDOW_ENV_KEY]);
    });
  });

  test('a resumed generation carries the pin too', () => {
    withParentWindow('600000', () => {
      const resumed = resolveWorkerLaunchParams({ ...CLAUDE_OPTS, resumeSessionId: 'sess-prior-generation' });
      assert.ok(resumed.args.includes('--resume'), 'the resume argv is built');
      assert.equal(resumed.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
    });
  });

  test('the pct knob still rides the same env next to the pin', () => {
    withKnobs({ [CLAUDE_AUTOCOMPACT_PCT_FLAG]: '60' }, () => {
      const launch = resolveWorkerLaunchParams(CLAUDE_OPTS);
      assert.equal(launch.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '60');
      assert.equal(launch.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
    });
    withKnobs({}, () => {
      assert.equal(resolveWorkerLaunchParams(CLAUDE_OPTS).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined);
      assert.equal(resolveWorkerLaunchParams(CLAUDE_OPTS).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
    });
  });

  test('a Codex worker launch never gets the Claude window key', () => {
    withParentWindow('600000', () => {
      assert.equal(resolveWorkerLaunchParams(CODEX_OPTS).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
    });
  });

  test('a lead launch is byte-identical to the lead fixture (the pin never reaches a lead)', () => {
    const savedHook = process.env.CTM_APPROVAL_HOOK;
    process.env.CTM_APPROVAL_HOOK = '0';
    const dbModule = require('../db-owner-client');
    const savedTitle = dbModule.getSessionTitleNew;
    dbModule.getSessionTitleNew = () => ({ title: '', userRenamed: false });
    try {
      withParentWindow(undefined, () => {
        const lead = resolveCreateLaunchParams(LEAD_CTX());
        assert.deepEqual({ cmd: lead.cmd, args: lead.args }, LEAD_FIXTURE);
        assert.equal(Object.hasOwn(lead.env, WINDOW_ENV_KEY), false, 'a lead carries no pin');
      });
      withParentWindow('600000', () => {
        // A lead's own env value is its parent's, carried through verbatim: this module adds
        // nothing to a lead, so the WORKER pin can never be what changes lead behaviour.
        assert.equal(resolveCreateLaunchParams(LEAD_CTX()).env[WINDOW_ENV_KEY], '600000');
      });
    } finally {
      dbModule.getSessionTitleNew = savedTitle;
      if (savedHook === undefined) delete process.env.CTM_APPROVAL_HOOK;
      else process.env.CTM_APPROVAL_HOOK = savedHook;
    }
  });
});

describe('workerClaudeSettingsArgs extra-settings merge', () => {
  const { workerClaudeSettingsArgs } = require('../lib/session-create/worker-launch-sandbox');
  test('extra settings join the ONE --settings JSON, never a second pair', () => {
    const args = workerClaudeSettingsArgs({ settingSources: ['project', 'local'], cleanupPeriodDays: 7, extraSettings: { autoCompactWindow: 5 } });
    assert.equal(args[0], '--settings');
    assert.equal(args.length, 2, 'exactly one --settings pair');
    assert.deepEqual(JSON.parse(args[1]), { cleanupPeriodDays: 7, autoCompactWindow: 5, ...GUARD_SETTINGS });
  });
  test('a non-object extraSettings is ignored (today: {} from the diet)', () => {
    for (const extraSettings of [undefined, null, [], 'nope']) {
      const args = workerClaudeSettingsArgs({ settingSources: ['project', 'local'], extraSettings });
      assert.deepEqual(JSON.parse(args[1]), GUARD_SETTINGS);
    }
  });
});

describe('buildRoutedCodexModelCatalog', () => {
  test('the routed catalog carries the profile window and compaction threshold verbatim', () => {
    const catalog = buildRoutedCodexModelCatalog({ model: 'deepseek-v4p1-flash', baseInstructions: 'BASE', profile: { contextTokens: 272000, compactAt: 244800 } });
    assert.equal(catalog.models.length, 1);
    assert.equal(catalog.models[0].auto_compact_token_limit, 244800);
    assert.equal(catalog.models[0].context_window, 272000);
    assert.equal(catalog.models[0].max_context_window, 272000);
    assert.equal(catalog.models[0].slug, 'deepseek-v4p1-flash');
  });
  test('the codex knob moves the routed catalog limit (end-to-end wiring through the writer)', async () => {
    // The knob no longer reaches the builder directly -- it flows through
    // writeRoutedCodexCatalogIfNeeded's `compactAt` (workerCompactionArgs), clamped by the profile
    // to min(knob, floor(0.9 * window)). This test drives the real writer, so the wiring stays proven.
    const deployment = {
      version: 1, providerId: 'x', routeId: 'x', wireModelId: 'deepseek-v4p1-flash', identityId: 'deepseek-v4p1-flash',
      factsRevision: 'a'.repeat(64), protocol: 'openai-chat', contextTokens: 272000, inputTokens: null,
      maxOutputTokens: null, limitsSource: 'vendor', sourceKey: 'test-fixture', observedAt: '2026-11-12T00:00:00.000Z',
      inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium', 'xhigh'],
    };
    const resolved = { alias: 'x', model: 'deepseek-v4p1-flash', upstreamApis: ['openai-chat'], workerCapabilities: [], deployment };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-knob-'));
    try {
      const raised = await withKnobsAsync({ [CODEX_AUTOCOMPACT_TOKENS_FLAG]: '160000' }, () =>
        writeRoutedCodexCatalogIfNeeded({ harness: 'codex-cli', resolved, reportPath: path.join(dir, 'a.md') }));
      assert.equal(JSON.parse(fs.readFileSync(raised, 'utf8')).models[0].auto_compact_token_limit, 160000);
      assert.equal(JSON.parse(fs.readFileSync(raised, 'utf8')).models[0].context_window, 272000, 'context_window is unchanged');
      const policy = await withKnobsAsync({}, () =>
        writeRoutedCodexCatalogIfNeeded({ harness: 'codex-cli', resolved, reportPath: path.join(dir, 'b.md') }));
      assert.equal(JSON.parse(fs.readFileSync(policy, 'utf8')).models[0].auto_compact_token_limit, 244800);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The worker secret-read guard (lib/session-create/worker-launch-sandbox.js).
//
// A delegated worker's Bash/Read tools can print the CTM `token` and the Memda `memdaToken` out
// of `~/.memda/data/config.json` (the incident this guard answers), `~/.memda/config-cache.json`
// or `<data dir>/.env`. A worker never loads the user's CTM PreToolUse approval hook (it carries
// `--setting-sources project,local` and exactly one `--settings`), so the ONE worker-scoped refusal
// is `permissions.deny` in that `--settings` JSON. These cases pin the rules the guard emits and
// the settings object it lands in.
//
// Tier: unit. Pure: no process, no port, no database -- the guard never reads or writes a path, and
// every path here is SYNTHETIC (built under the OS temp dir; no real home, data directory, session
// id or token is ever named). Commands are matched with CTM's own rule engine
// (lib/permission-match.js), not a private re-implementation, so the assertions exercise the prefix
// semantics Claude Code's deny list uses.
describe('worker secret-read guard', () => {
  // A synthetic home and (default-layout) data dir. Nothing is created: the guard is pure, so these
  // strings are only ever compared, never opened.
  const HOME = path.join(os.tmpdir(), 'ctm-ssr-guard-synthetic', 'home');
  const DATADIR = path.join(HOME, '.memda', 'data');
  const OPTS = { dataDir: DATADIR, homedir: HOME };

  // The three secret files, each with the literal spellings a worker may use. The `~/` and `$HOME/`
  // forms only exist for a file under the home directory.
  const FILES = [
    { label: 'data dir config.json', abs: path.join(DATADIR, 'config.json') },
    { label: 'config-cache.json', abs: path.join(HOME, '.memda', 'config-cache.json') },
    { label: 'data dir .env', abs: path.join(DATADIR, '.env') },
  ];

  function formsOf(abs) {
    const rel = path.relative(HOME, abs);
    const forms = [abs];
    if (rel !== '' && rel[0] !== '.') forms.push(`~/${rel}`, `$HOME/${rel}`);
    return forms;
  }

  /** Is `command` refused by the guard's rules, using CTM's own Bash prefix matcher? */
  function bashRefused(command, rules = workerSecretReadDenyRules(OPTS)) {
    return rules.some((rule) => {
      const parsed = parseRule(rule);
      return parsed && parsed.tool === 'Bash' && commandMatchesSpec(command, parsed);
    });
  }

  /** The exact Read rule Claude needs for a literal form (`//abs/path` for absolute, `~/path`). */
  function readRuleFor(form) {
    return `Read(${form[0] === '/' ? `/${form}` : form})`;
  }

  describe('the rules', () => {
    test('the refusal message is the exact briefed wording', () => {
      assert.equal(WORKER_SECRET_READ_MESSAGE, "key names only: use jq 'keys' on the file from the lead session");
    });

    test('workerSecretReadPaths names the three secret files under the injected dirs', () => {
      const { files } = workerSecretReadPaths(OPTS);
      assert.deepEqual(files, [
        path.join(DATADIR, 'config.json'),
        path.join(HOME, '.memda', 'config-cache.json'),
        path.join(DATADIR, '.env'),
      ]);
    });

    test('every rule is a well-formed Read(...) or Bash(... spec', () => {
      for (const rule of workerSecretReadDenyRules(OPTS)) {
        const parsed = parseRule(rule);
        assert.ok(parsed, `rule must parse: ${rule}`);
        assert.ok(parsed.tool === 'Read' || parsed.tool === 'Bash', `unexpected tool in ${rule}`);
      }
    });

    test('rules are de-duplicated and deterministic across calls', () => {
      const a = workerSecretReadDenyRules(OPTS);
      const b = workerSecretReadDenyRules(OPTS);
      assert.deepEqual(a, b);
      assert.equal(new Set(a).size, a.length, 'no duplicate rules');
    });

    test('a home-layout data dir yields 3 files x 3 forms x (1 Read + 6 Bash) = 63 rules', () => {
      assert.equal(WORKER_SECRET_READ_COMMANDS.length, 6);
      assert.equal(workerSecretReadDenyRules(OPTS).length, 63);
    });

    test('a non-home data dir drops the ~/$HOME forms for the data-dir files', () => {
      const rules = workerSecretReadDenyRules({ dataDir: '/srv/memda-data', homedir: HOME });
      // 2 data-dir files x 1 absolute form x 7 + config-cache x 3 forms x 7 = 14 + 21 = 35.
      assert.equal(rules.length, 35);
      assert.ok(rules.includes('Read(//srv/memda-data/config.json)'));
      assert.ok(!rules.some((r) => r.includes('/srv/memda-data/config.json') && r.includes('~')));
    });
  });

  describe('the refusal', () => {
    const rules = workerSecretReadDenyRules(OPTS);

    for (const { label, abs } of FILES) {
      for (const form of formsOf(abs)) {
        for (const cmd of WORKER_SECRET_READ_COMMANDS) {
          test(`${cmd} ${form} is refused (${label})`, () => {
            assert.ok(bashRefused(`${cmd} ${form}`, rules), `expected refusal for: ${cmd} ${form}`);
          });
        }
        test(`the incident shape (cat ${form} | head -30) is refused (${label})`, () => {
          assert.ok(bashRefused(`cat ${form} | head -30`, rules));
        });
        test(`a Read of the ${form} literal is denied (${label})`, () => {
          assert.ok(rules.includes(readRuleFor(form)), `missing ${readRuleFor(form)}`);
        });
      }
    }

    test('the guard uses prefix rules: a flag before the path escapes it (DOCUMENTED LIMIT)', () => {
      // Claude Code Bash deny rules match a command PREFIX, so `sed -n 1p <path>` (the path is not
      // the first argument) is NOT caught. The guard is honest about this in its header; the refusal
      // only covers the plain `cmd <path>` shape and the Read tool's exact literal.
      assert.equal(bashRefused(`sed -n 1p ${path.join(DATADIR, 'config.json')}`, rules), false);
      assert.equal(bashRefused(`python -c "open('${path.join(DATADIR, 'config.json')}').read()"`, rules), false);
    });
  });

  describe('what stays allowed', () => {
    const rules = workerSecretReadDenyRules(OPTS);

    test('ordinary commands are not refused', () => {
      for (const cmd of ['ls -la', 'git status', 'npm test', 'cat README.md', 'grep -rn TODO lib/']) {
        assert.equal(bashRefused(cmd, rules), false, `must not refuse: ${cmd}`);
      }
    });

    test('a repo config.json (packages/x/config.json) is not refused', () => {
      for (const cmd of [
        'cat packages/x/config.json',
        'cat ./packages/x/config.json',
        "jq 'keys' packages/x/config.json",
        'head -5 packages/x/config.json',
      ]) {
        assert.equal(bashRefused(cmd, rules), false, `must not refuse: ${cmd}`);
      }
    });

    test('a path that merely shares a name (config.json in a worktree) is not refused', () => {
      assert.equal(bashRefused(`cat /Users/example/project/config.json`, rules), false);
    });
  });

  describe('the settings merge', () => {
    test('the guard lands in permissions.deny of the ONE --settings pair', () => {
      const args = workerClaudeSettingsArgs({ settingSources: ['project', 'local'] });
      assert.equal(args.length, 2, 'exactly one --settings pair');
      assert.equal(args[0], '--settings');
      const settings = JSON.parse(args[1]);
      assert.deepEqual(settings, { permissions: { deny: workerSecretReadDenyRules() } });
    });

    test('a caller permissions.deny is PRESERVED and comes first, never overwritten', () => {
      const args = workerClaudeSettingsArgs({
        settingSources: ['project', 'local'],
        extraSettings: { permissions: { deny: ['Bash(custom:*)'], allow: ['Read'] } },
      });
      const settings = JSON.parse(args[1]);
      assert.deepEqual(settings.permissions.deny, ['Bash(custom:*)', ...workerSecretReadDenyRules()]);
      assert.deepEqual(settings.permissions.allow, ['Read'], 'other permission keys survive');
    });

    test('other extraSettings keys survive beside the guard', () => {
      const args = workerClaudeSettingsArgs({ extraSettings: { cleanupPeriodDays: 7, autoCompactWindow: 5 } });
      assert.deepEqual(JSON.parse(args[1]), {
        cleanupPeriodDays: 7,
        autoCompactWindow: 5,
        permissions: { deny: workerSecretReadDenyRules() },
      });
    });
  });
});

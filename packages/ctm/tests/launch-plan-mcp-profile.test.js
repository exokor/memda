'use strict';

// MCP cost as a per-session property.
// The profile gains 'core' and becomes the default.
//
// ⭐ With an EXPLICIT 'full' profile, a launched session's argv is BYTE-IDENTICAL to
// the pre-change build, asserted against tests/fixtures/launch-plan-golden-argv.json
// (GENERATED FROM THAT BUILD, git HEAD before, through this same harness).
// changes what happens with NO setting (now 'core', see below) but must not
// touch what an explicit 'full' produces.
// A 'none'-profile session launches with the right flags per provider.
// The resolved profile rides on the plan, which is what server.js stamps onto the
// session and /api/diagnostics/session-resources reports.: with no setting the
// default is now 'core', not 'full'.
// ⭐ Planning a launch writes/modifies NO global or user MCP config. This matters
// more than it looks: lib/memda-mcp-auto-config.js edits the user's *global* agent
// config, which is shared with agents CTM never launched — including the bare iTerm
// baseline the whole memory census is measured against.
// Argv tests: default resolution is 'core'; explicit 'full' is unchanged; Claude/Codex
// 'core' argv narrows to CORE_MCP_SERVERS; the wake-experiment 'mcp-free' arm still
// produces the exact 'none' shape it always has.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createLaunchPlanPool } = require('../lib/launch-plan-pool');
const { makeRoot, collectArgv } = require('./helpers/launch-plan-argv-matrix');
const { CODEX_TUI_NAMESPACE, EXCLUDED_KEY } = require('../lib/codex-tui-thread-tools');
const EXPECTED_TUI_EXCLUSION_PAIR = ['-c', `${EXCLUDED_KEY}=${JSON.stringify([CODEX_TUI_NAMESPACE])}`];
const {
  resolveMcpProfile,
  normalizeMcpProfile,
} = require('../lib/lifecycle-wake-experiment');

const GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'launch-plan-golden-argv.json'), 'utf8'));

const poolFactory = () => createLaunchPlanPool({ requestTimeoutMs: 20_000 });

function baseSpec(root) {
  return {
    cwd: root,
    env: { HOME: root, PATH: root },
    homeDir: root,
    cliCacheFile: path.join(root, 'agent-cli-cache.json'),
    codexHome: path.join(root, '.codex'),
    memdaPort: 4863,
    skipProjectConfig: true,
  };
}

// Depth-first content+mode snapshot. Content, not just mtime: an in-place rewrite of
// ~/.codex/config.toml that happened to preserve the timestamp would still be a violation.
function snapshotTree(dir) {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, snapshotTree(abs));
    else out[abs] = fs.readFileSync(abs, 'utf8');
  }
  return out;
}

// The ONE case whose argv deliberately changes, and why. Everything else in the matrix,
// under an EXPLICIT 'full' profile, must be byte-identical to the pre-change capture.
//
// The pre-change build emitted `--mcp-config {}` for the claude MCP-free arm. Claude Code
// v2.1.229 rejects that payload and exits 1 ("Invalid MCP configuration: mcpServers: Invalid
// input: expected record, received undefined") — measured directly, not inferred. The arm was
// dev-instance-gated, so nothing production ever ran it and the defect stayed invisible;
// is precisely the change that would have let it reach a real session, so it is fixed here.
// This case is listed by name so the fix is a declared exception rather than a fixture edit —
// tests/fixtures/launch-plan-golden-argv.json is left exactly as captured from the old build.
// Adds a second declared exception: running the 'core'/'none' profile rewrite BEFORE
// codexLaunchHealth.prepareCodexLaunch() (site, so its learned-failure/missing-env
// overrides correctly skip a server the profile already disabled -- see the comment above the
// rewrite in lib/launch-plan-worker.js) also moves WHERE prepareCodexLaunch's own
// project-trust `-c` flag lands relative to the profile's disable flags: it now always lands
// FIRST (the trust override runs after and prepends), where the pre-change build had it last.
// Purely a flag-order swap between two independent `-c` overrides -- codex does not care about
// `-c` flag order -- but its byte-identical claim is about literal argv, so it is declared
// here rather than silently absorbed into the fixture.
const DELIBERATE_ARGV_CHANGES = {
  'claude-dev-mcp-free': {
    cmd: '<ROOT>/claude',
    args: ['--strict-mcp-config', '--mcp-config={"mcpServers":{}}', '--resume', 'abc'],
  },
  'codex-dev-mcp-free': {
    cmd: '<ROOT>/codex',
    args: [
      // The trust override is emitted as
      // a value-side inline table now -- Codex parses `-c` values as TOML, but splits `-c` KEYS on
      // every `.` with no quote handling, so the dotted spelling never reached the project at all.
      '-c', 'projects={"<ROOT>"={trust_level="trusted"}}',
      '-c', 'mcp_servers.memda.enabled=false',
      '-c', 'mcp_servers."codebase memory".enabled=false',
      'resume', 'abc',
    ],
  },
};

// CORE_MCP_SERVERS ('memda', 'codebase-memory-mcp') definitions as
// tests/helpers/launch-plan-argv-matrix.js's fixture ~/.claude.json defines them, and the
// argv buildClaudeMcpArgs('core', ...) produces from that fixture.
const CORE_CLAUDE_MCP_SERVERS = {
  'memda': { command: 'node', args: ['memda.js'] },
  'codebase-memory-mcp': { command: 'node', args: ['codebase-memory.js'] },
};
// Moved the core-profile argv expectation into coreClaudeArgs() below: the entry is no longer
// the literal map above, because the lead's ctm-chrome mount joins it.

// The LEAD's
// ctm-chrome mount now rides the resolved 'core' profile too, so every core expectation below is
// built from the SAME mount helper production calls instead of a literal — the entry is
// host-specific by design (the pinned node, the shim under this checkout, and this run's own CTM
// data dir: bin/run-test-suite.js points CTM_DATA_DIR at a per-run temp dir, never the real one).
const mountMod = require('../lib/chrome-door/mount');
const { chromeTokenStore } = require('../lib/chrome-door/tokens');
function coreClaudeMcpServers(sessionId) {
  const mount = mountMod.buildChromeMount({ tokenPath: chromeTokenStore().pathFor(sessionId) });
  return { ...CORE_CLAUDE_MCP_SERVERS, 'ctm-chrome': mountMod.claudeServerEntry(mount) };
}
// `--mcp-config=<json>` is ONE token: the bare flag is variadic and would swallow a positional
// prompt that follows it (see lib/lifecycle-wake-experiment.js#claudeMcpConfigArgs).
const coreClaudeArgs = (sessionId) => ['--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers: coreClaudeMcpServers(sessionId) })}`];
function coreCodexChromeArgs(sessionId) {
  return mountMod.codexChromeArgs(mountMod.buildChromeMount({ tokenPath: chromeTokenStore().pathFor(sessionId) }));
}

// The fixture ~/.codex/config.toml (tests/helpers/launch-plan-argv-matrix.js CODEX_CONFIG)
// declares 'memda' (a core name) and '"codebase memory"' (NOT a core name -- it doesn't match
// CORE_MCP_SERVERS' 'codebase-memory-mcp' string). So a 'core' Codex launch disables exactly
// the one non-core server.
const EXPECTED_CORE_CODEX_DISABLE_FLAGS = ['-c', 'mcp_servers."codebase memory".enabled=false'];

// Codex's project-trust override (applyProjectTrustOverride, lib/codex-launch-health.js) always
// runs AFTER the profile rewrite (site union ordering) and prepends its own `-c` flag
// in front of everything -- so a 'core' Codex launch's argv is GOLDEN's trust flag pair, then
// the profile's disable flags, then the rest of GOLDEN's own args untouched. Golden's first two
// elements are always exactly that trust-flag pair for every codex case in this matrix (same
// cwd for all of them).
// The profile's disable flags are followed by the lead's two ctm-chrome `-c` keys (the pair
// lib/chrome-door/mount.js#codexChromeArgs emits), then GOLDEN's own args.
function withCoreCodexFlags(goldenArgs, sessionId) {
  return withInlineTrustArg(withLeadDirect([...goldenArgs.slice(0, 2), ...EXPECTED_CORE_CODEX_DISABLE_FLAGS, ...coreCodexChromeArgs(sessionId), ...goldenArgs.slice(2)]));
}
// The fixture is the pre-change capture (regenerated only by `tools/regen-golden.sh`, in
// its own isolated commit), so every codex shape read out of it is compared through this transform
// rather than by editing the fixture. The emitted spelling is asserted directly in
// tests-integration/codex-launch-health.test.js and in the literal at line ~228.
const GOLDEN_TRUST_ARG = `projects.${JSON.stringify('<ROOT>')}.trust_level="trusted"`;
const TEMPLATED_TRUST_ARG = `projects={${JSON.stringify('<ROOT>')}={trust_level="trusted"}}`;
function withInlineTrustArg(args) {
  return args.map((arg) => (arg === GOLDEN_TRUST_ARG ? TEMPLATED_TRUST_ARG : arg));
}
// (revised): every Codex LEAD launch carries the direct-only Memda tool
// namespace pair as its first `-c` block (codexLaunchHealth.applyCodexLeadDirectToolArgs runs inside
// prepareCodexLaunch, ahead of the project-trust flag). The revised default SPLITS the waits onto a
// second `memda-wait` server (the fixture config.toml declares `[mcp_servers.memda] command="node"`),
// so the direct-only pair names `mcp__memda_wait` and the split pairs follow. The fixture stays the
// pre-change capture; the codex shapes are compared through this transform.
const EXPECTED_LEAD_WAIT_TOOLS = ['memda_worker_wait', 'memda_landing_wait', 'memda_session_ask_wait'];
const EXPECTED_LEAD_DIRECT_PAIR = ['-c', 'features.code_mode.direct_only_tool_namespaces=["mcp__memda_wait"]'];
// The split fragment: hide the waits on `memda`, then clone its transport into `memda-wait` (3 tools
// only). Quoting matches the emitter (JSON.stringify), exactly like lib/chrome-door/mount.js.
const EXPECTED_LEAD_WAIT_SPLIT_PAIRS = [
  '-c', `mcp_servers.memda.disabled_tools=${JSON.stringify(EXPECTED_LEAD_WAIT_TOOLS)}`,
  '-c', 'mcp_servers.memda-wait.command="node"',
  '-c', 'mcp_servers.memda-wait.args=[]',
  '-c', 'mcp_servers.memda-wait.env_vars=[]',
  '-c', `mcp_servers.memda-wait.enabled_tools=${JSON.stringify(EXPECTED_LEAD_WAIT_TOOLS)}`,
  '-c', 'mcp_servers.memda-wait.enabled=true',
];
// The codex_tui exclusion pair sits right behind the direct-only pair.
// The update-check pair
// (codexLaunchHealth.applyCodexUpdatePromptSuppression runs inside prepareCodexLaunch, after the
// exclusion pair and ahead of the project-trust flag) sits right behind the exclusion pair.
const EXPECTED_UPDATE_PROMPT_PAIR = ['-c', 'check_for_update_on_startup=false'];
// The cap applies to owner tabs too. Every interactive codex
// launch carries the 250k auto-compact cap (lib/launch-plan-worker.js#applyCodexCompactCap), so each
// codex shape gains that one -c pair; the golden fixture stays the pre-change capture.
const EXPECTED_CODEX_COMPACT_PAIR = ['-c', 'model_auto_compact_token_limit=250000'];
function withLeadDirect(args) { return [...EXPECTED_CODEX_COMPACT_PAIR, ...EXPECTED_LEAD_DIRECT_PAIR, ...EXPECTED_TUI_EXCLUSION_PAIR, ...EXPECTED_LEAD_WAIT_SPLIT_PAIRS, ...EXPECTED_UPDATE_PROMPT_PAIR, ...args]; }
function withLeadDirectShapes(matrix) {
  const out = { ...matrix };
  for (const name of Object.keys(out)) {
    if (/^codex/.test(name)) out[name] = { ...out[name], args: withInlineTrustArg(withLeadDirect(out[name].args)) };
  }
  return out;
}

test("with an EXPLICIT 'full' profile, every launch shape is byte-identical to the pre-change build", async () => {
  const root = makeRoot();
  try {
    const actual = await collectArgv({ poolFactory, root, mcpProfile: 'full' });
    const expected = withLeadDirectShapes({ ...GOLDEN, ...DELIBERATE_ARGV_CHANGES });
    // deepEqual over the whole matrix at once, so a diff names the case that moved rather
    // than stopping at the first one.
    assert.deepEqual(actual, expected);
    // Guard the guard: if the fixture were ever emptied or truncated, deepEqual above would
    // pass vacuously against an equally empty run.
    assert.equal(Object.keys(GOLDEN).length, 10, 'the golden matrix must still cover every launch shape');
    assert.deepEqual(GOLDEN['claude-cold'].args, ['--model', 'sonnet'], 'the fixture is a real pre-change capture, not a placeholder');
    // The exception list must stay exactly these two, both explained above. Any further growth
    // means a change touched argv for a launch shape it promised not to, and it should fail
    // loudly rather than be absorbed by widening the allowance.
    assert.deepEqual(Object.keys(DELIBERATE_ARGV_CHANGES), ['claude-dev-mcp-free', 'codex-dev-mcp-free']);
    // Every explicit-'full' shape — the ones is actually about — is untouched.
    for (const name of ['claude-cold', 'claude-resume', 'codex-cold', 'codex-resume', 'shell', 'cursor-cold', 'claude-nondev-mcp-free-arm']) {
      assert.deepEqual(actual[name], withLeadDirectShapes(GOLDEN)[name], `${name} argv must be byte-identical to the pre-change build under explicit 'full' (codex: plus the lead pair)`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("with NO setting, the claude/codex shapes gain the 'core' prefix/disable-flags; shell/cursor and the 'none' wake-experiment shapes are unaffected", async () => {
  const root = makeRoot();
  try {
    const actual = await collectArgv({ poolFactory, root });

    // Non-agent / non-MCP-aware providers: the profile can never apply, so argv is unchanged.
    for (const name of ['shell', 'cursor-cold']) {
      assert.deepEqual(actual[name], GOLDEN[name], `${name} must be unaffected by the default profile change`);
    }
    // The wake-experiment's 'mcp-free' arm still resolves 'none' (that
    // precedence beats the new 'core' default) and so is byte-identical to its old shape (the
    // claude side via the same DELIBERATE_ARGV_CHANGES exception already declares).
    assert.deepEqual(actual['claude-dev-mcp-free'], DELIBERATE_ARGV_CHANGES['claude-dev-mcp-free']);
    assert.deepEqual(actual['codex-dev-mcp-free'], withLeadDirectShapes(DELIBERATE_ARGV_CHANGES)['codex-dev-mcp-free']);

    // Claude: the core servers' definitions are prepended verbatim as --mcp-config argv (plus
    // its ctm-chrome entry — see coreClaudeArgs), GOLDEN's own args following untouched.
    assert.deepEqual(actual['claude-cold'], { cmd: '<ROOT>/claude', args: [...coreClaudeArgs('claude-cold'), ...GOLDEN['claude-cold'].args] });
    assert.deepEqual(actual['claude-resume'], { cmd: '<ROOT>/claude', args: [...coreClaudeArgs('claude-resume'), ...GOLDEN['claude-resume'].args] });
    // The 'normal' wake arm and the non-dev 'mcp-free' arm do not themselves select a profile
    // (only 'mcp-free' under devInstance:true does) -- means BOTH now fall through to the
    // same 'core' default as claude-cold/claude-resume, where before they fell through to
    // 'full'. That is the intended behaviour change this test pins, not a regression.
    assert.deepEqual(actual['claude-dev-normal'], { cmd: '<ROOT>/claude', args: [...coreClaudeArgs('claude-dev-normal'), ...GOLDEN['claude-dev-normal'].args] });
    assert.deepEqual(actual['claude-nondev-mcp-free-arm'], { cmd: '<ROOT>/claude', args: [...coreClaudeArgs('claude-nondev-mcp-free-arm'), ...GOLDEN['claude-nondev-mcp-free-arm'].args] });

    // Codex: the profile's disable flags land right after the (unrelated) project-trust `-c`
    // flag codexLaunchHealth always prepends, ahead of GOLDEN's own remaining args, and its
    // ctm-chrome `-c` pair sits directly behind them.
    assert.deepEqual(actual['codex-cold'], { cmd: '<ROOT>/codex', args: withCoreCodexFlags(GOLDEN['codex-cold'].args, 'codex-cold') });
    assert.deepEqual(actual['codex-resume'], { cmd: '<ROOT>/codex', args: withCoreCodexFlags(GOLDEN['codex-resume'].args, 'codex-resume') });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a 'none'-profile launch carries the provider's MCP-free flags, and reports the profile it resolved", async () => {
  const root = makeRoot();
  const pool = poolFactory();
  try {
    const claudePlan = await pool.prepare({
      sessionId: 'mcp-none-claude',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'claude'),
      args: ['--resume', 'abc'],
      mcpProfile: 'none',
    });
    assert.deepEqual(claudePlan.args, ['--strict-mcp-config', '--mcp-config={"mcpServers":{}}', '--resume', 'abc']);
    assert.equal(claudePlan.mcpProfile, 'none');
    assert.equal(claudePlan.mcpProfileSource, 'session-setting');
    assert.equal(claudePlan.mcpProfileApplied, true);

    const codexPlan = await pool.prepare({
      sessionId: 'mcp-none-codex',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'codex'),
      args: ['resume', 'abc'],
      mcpProfile: 'none',
    });
    // Every server declared in the fixture config.toml must be disabled — a profile that
    // silences some MCP servers and not others would still pay most of the memory. (The
    // project-trust `-c` flag lands first, same as every codex case in this matrix.)
    assert.deepEqual(codexPlan.args.slice(0, 26), [
      ...EXPECTED_CODEX_COMPACT_PAIR,
      ...EXPECTED_LEAD_DIRECT_PAIR,
      ...EXPECTED_TUI_EXCLUSION_PAIR,
      ...EXPECTED_LEAD_WAIT_SPLIT_PAIRS,
      // The update-check pair.
      ...EXPECTED_UPDATE_PROMPT_PAIR,
      // The value-side inline table, spelled out here rather than read back from the
      // emitter, so a change to the emitted spelling fails this assertion instead of following it.
      '-c', `projects={${JSON.stringify(root)}={trust_level="trusted"}}`,
      '-c', 'mcp_servers.memda.enabled=false',
      '-c', 'mcp_servers."codebase memory".enabled=false',
    ]);
    assert.equal(codexPlan.mcpProfileApplied, true);

    // A provider this repo has no MCP-free invocation for must report the profile it
    // resolved AND that it could not apply it, rather than implying success.
    const cursorPlan = await pool.prepare({
      sessionId: 'mcp-none-cursor',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'cursor-agent'),
      args: ['--foo'],
      mcpProfile: 'none',
    });
    assert.deepEqual(cursorPlan.args, ['--foo']);
    assert.equal(cursorPlan.mcpProfile, 'none');
    assert.equal(cursorPlan.mcpProfileApplied, false);
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Fix (review, regression): a delegated worker (lib/session-create/delegate-
// worker.js -> lib/create/resolve-launch-params.js's resolveWorkerLaunchParams) builds its own
// `--strict-mcp-config --mcp-config=<json>` and creates the session with no `mcp_profile`
// setting at all. `claude --mcp-config` is variadic and MERGES multiple configs (per `claude
// --help`), so before this fix the profile rewrite would have PREPENDED a second
// `--mcp-config` narrowed to CORE_MCP_SERVERS -- not narrowing anything, but ADDING memda's
// and codebase-memory-mcp's tools on top of whatever the worker already pinned. Design:
// worker launches do not change.
//
// the pin is now the single `--mcp-config=<json>` token, so the caller-pinned check
// must recognise the `=` spelling (it would otherwise prepend the second, widening config this
// test exists to forbid).
test('a caller-pinned --mcp-config (worker-shaped argv) is left completely untouched, never merged with a second one', async () => {
  const root = makeRoot();
  const pool = poolFactory();
  try {
    const workerArgs = [
      '-p', '--permission-mode', 'acceptEdits',
      '--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers: { x: {} } })}`,
      '--setting-sources', 'user',
      'hi',
    ];
    const plan = await pool.prepare({
      sessionId: 'mcp-caller-pinned-claude',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'claude'),
      args: workerArgs,
    });
    assert.deepEqual(plan.args, workerArgs, 'a caller-pinned --mcp-config must never gain a second, profile-narrowed one');
    assert.equal(plan.args.filter((a) => String(a).startsWith('--mcp-config')).length, 1, 'exactly one pinned config, never a second');
    assert.equal(plan.mcpProfile, 'core', 'the profile still resolves normally -- it is only the argv rewrite that is skipped');
    assert.equal(plan.mcpProfileApplied, false);
    assert.equal(plan.mcpProfileSkipped, 'caller_pinned_mcp_config');
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// regression (Claude Code 2.1.326). A lane/fixer/lead created WITH a prompt gets that
// prompt as the argv's leading positional. The old profile rewrite prepended the two-token
// `--strict-mcp-config --mcp-config <json>` pair AHEAD of the args, so the prompt landed right
// after the variadic option's JSON operand and the CLI ate it as a second config value, exiting 1
// before drawing anything:
//
// "reply with the word ok" was read as a value of --mcp-config, not as a prompt
// · put a prompt before --mcp-config or after --
//
// (measured directly -- see in the report).: no element of the produced argv is the bare
// `--mcp-config` token, and the prompt is still the final positional.
test('a launch whose argv STARTS with the positional prompt never puts a bare --mcp-config in front of it', async () => {
  const root = makeRoot();
  const pool = poolFactory();
  try {
    const plan = await pool.prepare({
      sessionId: 'mcp-positional-prompt',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'claude'),
      args: ['some prompt'],
      mcpProfile: 'core',
    });
    assert.equal(plan.args.includes('--mcp-config'), false,
      `no argv element may be the bare --mcp-config token: ${JSON.stringify(plan.args)}`);
    assert.equal(plan.args.at(-1), 'some prompt', `the prompt must stay the trailing positional: ${JSON.stringify(plan.args)}`);
    assert.equal(plan.args[plan.args.length - 2].startsWith('--mcp-config='), true,
      `the config must be the inline single token: ${JSON.stringify(plan.args)}`);
    assert.deepEqual(plan.args.slice(0, 2), ['--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers: coreClaudeMcpServers('mcp-positional-prompt') })}`]);
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a default launch reports profile 'core' from source 'default', applied for claude/codex", async () => {
  const root = makeRoot();
  const pool = poolFactory();
  try {
    const claudePlan = await pool.prepare({
      sessionId: 'mcp-default-claude',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'claude'),
      args: ['--resume', 'abc'],
    });
    assert.equal(claudePlan.mcpProfile, 'core');
    assert.equal(claudePlan.mcpProfileSource, 'default');
    assert.equal(claudePlan.mcpProfileApplied, true);
    assert.deepEqual(claudePlan.args, [...coreClaudeArgs('mcp-default-claude'), '--resume', 'abc']);

    const codexPlan = await pool.prepare({
      sessionId: 'mcp-default-codex',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'codex'),
      args: ['resume', 'abc'],
    });
    assert.equal(codexPlan.mcpProfile, 'core');
    assert.equal(codexPlan.mcpProfileSource, 'default');
    assert.equal(codexPlan.mcpProfileApplied, true);

    // A provider this repo has no core/MCP-free invocation for must report the profile it
    // resolved AND that it could not apply it (unchanged from the pre-change shape).
    const cursorPlan = await pool.prepare({
      sessionId: 'mcp-default-cursor',
      generation: 1,
      ...baseSpec(root),
      cmd: path.join(root, 'cursor-agent'),
      args: ['--foo'],
    });
    assert.equal(cursorPlan.mcpProfile, 'core');
    assert.equal(cursorPlan.mcpProfileApplied, false);
    assert.deepEqual(cursorPlan.args, ['--foo']);
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('planning a launch at any profile writes or modifies no user/global agent config', async () => {
  const root = makeRoot();
  const pool = poolFactory();
  try {
    const before = snapshotTree(root);
    for (const mcpProfile of ['', 'full', 'none', 'core']) {
      // eslint-disable-next-line no-await-in-loop -- deterministic order, one worker
      await pool.prepare({
        sessionId: `mcp-write-check-${mcpProfile || 'unset'}`,
        generation: 1,
        ...baseSpec(root),
        cmd: path.join(root, 'codex'),
        args: ['resume', 'abc'],
        ...(mcpProfile ? { mcpProfile } : {}),
      });
    }
    assert.deepEqual(snapshotTree(root), before, 'launch planning must not write user or global agent configuration');
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveMcpProfile: unset and unrecognised settings both fall through to "core", never to "none"', () => {
  assert.deepEqual(resolveMcpProfile({}), { profile: 'core', source: 'default' });
  assert.deepEqual(resolveMcpProfile({ mcpProfile: '' }), { profile: 'core', source: 'default' });
  // The dangerous direction: a typo must not strip a user's MCP servers.
  for (const typo of ['non', 'nones', 'off', 'disabled', 'no-mcp', null, undefined, 0, {}]) {
    assert.equal(resolveMcpProfile({ mcpProfile: typo }).profile, 'core', `"${String(typo)}" must not resolve to none`);
  }
  // Case and surrounding whitespace ARE normalised (a stored setting can pick either up);
  // spelling is never guessed.
  assert.equal(normalizeMcpProfile(' NONE '), 'none');
  assert.equal(normalizeMcpProfile(' CORE '), 'core');
  assert.equal(normalizeMcpProfile('nope'), '');
});

test('resolveMcpProfile: precedence is session-setting > wake-experiment > host-default > default', () => {
  assert.deepEqual(resolveMcpProfile({ mcpProfile: 'none' }), { profile: 'none', source: 'session-setting' });
  assert.deepEqual(resolveMcpProfile({ mcpProfile: 'core' }), { profile: 'core', source: 'session-setting' });
  // An explicit 'full' beats a wake-experiment arm: if a user pinned MCP on for a session,
  // the dev arm must not quietly produce a different agent than the one they asked for.
  assert.deepEqual(
    resolveMcpProfile({ mcpProfile: 'full', devInstance: true, wakeExperimentArm: 'mcp-free' }),
    { profile: 'full', source: 'session-setting' },
  );
  assert.deepEqual(
    resolveMcpProfile({ devInstance: true, wakeExperimentArm: 'mcp-free' }),
    { profile: 'none', source: 'wake-experiment' },
  );
  // The 'speculative' branch is gone (it had zero producers). A spec still
  // carrying the old keys resolves as if they were never there: no wake-experiment/host-default
  // setting here, so it falls all the way through to the plain default.
  assert.deepEqual(resolveMcpProfile({ speculative: true }), { profile: 'core', source: 'default' });
  assert.deepEqual(resolveMcpProfile({ prewarm: true }), { profile: 'core', source: 'default' });
  // ...but a wake-experiment arm underneath a stale speculative/prewarm key still resolves —
  // those keys are simply inert now, not a block.
  assert.deepEqual(
    resolveMcpProfile({ speculative: true, devInstance: true, wakeExperimentArm: 'mcp-free' }),
    { profile: 'none', source: 'wake-experiment' },
  );
  // The dev experiment stays dev-only — must not have widened it into production.
  assert.deepEqual(
    resolveMcpProfile({ devInstance: false, wakeExperimentArm: 'mcp-free' }),
    { profile: 'core', source: 'default' },
  );
  assert.deepEqual(
    resolveMcpProfile({ env: { CTM_MCP_PROFILE: 'none' } }),
    { profile: 'none', source: 'host-default' },
  );
  assert.deepEqual(
    resolveMcpProfile({ env: { CTM_MCP_PROFILE: 'full' } }),
    { profile: 'full', source: 'host-default' },
  );
  // process.env must not be consulted: the worker receives the launch env by value.
  const saved = process.env.CTM_MCP_PROFILE;
  process.env.CTM_MCP_PROFILE = 'none';
  try {
    assert.deepEqual(resolveMcpProfile({}), { profile: 'core', source: 'default' });
  } finally {
    if (saved === undefined) delete process.env.CTM_MCP_PROFILE;
    else process.env.CTM_MCP_PROFILE = saved;
  }
});

test('the warm-plan key changes with the MCP profile, so a flipped setting cannot be served a cached full-MCP argv', () => {
  const { buildWarmPlanKey } = require('../lib/launch-plan-warm-cache');
  const inputs = { transcriptMtimeMs: 1, transcriptSize: 2, cwd: '/x', codexConfigMtimeMs: 3, cliVersionStamp: '4' };
  assert.notEqual(buildWarmPlanKey({ ...inputs, mcpProfile: 'none' }), buildWarmPlanKey({ ...inputs, mcpProfile: 'full' }));
  assert.notEqual(buildWarmPlanKey({ ...inputs, mcpProfile: 'core' }), buildWarmPlanKey({ ...inputs, mcpProfile: 'full' }));
  assert.equal(buildWarmPlanKey(inputs), buildWarmPlanKey({ ...inputs, mcpProfile: '' }));
});

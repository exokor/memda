'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  assertTestAgentLaunchAllowed,
  classifyTestAgentLaunch,
  shouldDisableAutonomousServices,
  SHIM_DIR: GUARD_SHIM_DIR,
  resolveShimDir: GUARD_RESOLVE_SHIM_DIR,
} = require('../lib/hermetic-agent-launch-guard');
const { hostIdentityAccessAllowed, missingBinaryChild } = require('../lib/host-identity-access');
const { SHIM_DIR } = require('@memda/shared/sandbox-cli-env');
const { binScript } = require('@memda/shared/repo-root');

const hermetic = { CTM_TEST_AGENT_LAUNCH_DISABLED: '1' };

// ── PATH-resolution fixtures (written, never executed) ───────────────────────────────
// A bare command is classified by what the spawn's own PATH resolves it to, so these tests
// hand classifyTestAgentLaunch an explicit env rather than mutating process.env.
const fixtureDirs = [];
test.after(() => {
  for (const dir of fixtureDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// The upstream worktree-api fixture shape: mkdtemp under os.tmpdir() (a trusted fixture
// root) with an executable `gh` in it, prepended to PATH. Never run.
function makeFakeGhDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gh-bin-'));
  fixtureDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  return dir;
}

// The suite-child-egress-guard fixture shape for CODING AGENTS: an executable fake `codex` in
// a mkdtemp dir (a trusted fixture root) prepended to PATH. It must never be executed -- a
// coding agent is refused by name, so its resolved target is irrelevant.
function makeFakeCodexDir(marker) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bin-'));
  fixtureDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'codex'), `#!/bin/sh\nprintf reached > ${JSON.stringify(marker)}\nexit 97\n`, { mode: 0o755 });
  return dir;
}

test('hermetic tests reject bare and installed coding-agent commands', () => {
  for (const launch of [
    { cmd: 'codex', args: [] },
    { cmd: 'claude', args: ['--resume', 'abc'] },
    { cmd: '/opt/homebrew/bin/codex', args: [] },
    { cmd: '/Users/example-tester/.local/bin/claude', args: [] },
    { cmd: '/bin/bash', args: ['-lc', 'exec opencode'] },
    { cmd: 'printf ok; codex --help', args: [] },
  ]) {
    const result = classifyTestAgentLaunch({ ...launch, env: hermetic });
    assert.equal(result.allowed, false, JSON.stringify(launch));
    assert.equal(result.reason, 'live_agent_launch_disabled');
    assert.throws(
      () => assertTestAgentLaunchAllowed({ ...launch, env: hermetic }),
      (error) => error && error.code === 'CTM_TEST_AGENT_LAUNCH_DISABLED'
    );
  }
});

test('hermetic tests reject the real gh and allow only the sandbox shim', () => {
  // A managed plugin
  // wrapper around gh auto-starts `gh auth login --web` whenever gh is not logged in --
  // always true under a test's fake HOME -- so `gh` is a coding-agent-class launch here.
  for (const launch of [
    { cmd: '/usr/local/bin/gh', args: ['auth', 'token'], env: hermetic },
    { cmd: '/opt/homebrew/bin/gh', args: ['pr', 'view'], env: hermetic },
    // A bare name is judged by what the SPAWN's PATH resolves it to. This env's PATH holds
    // no gh at all, so the name stays bare and is refused -- the real-CLI case this guard
    // exists for (a test PATH whose tail is the host's real installs).
    { cmd: 'gh', args: ['auth', 'token'], env: { ...hermetic, PATH: '/nonexistent-dir' } },
  ]) {
    const result = classifyTestAgentLaunch({ cmd: launch.cmd, args: launch.args, env: launch.env });
    assert.equal(result.allowed, false, JSON.stringify(launch));
    assert.equal(result.reason, 'live_agent_launch_disabled', JSON.stringify(launch));
    assert.equal(result.agentType, 'gh', JSON.stringify(launch));
    assert.throws(
      () => assertTestAgentLaunchAllowed({ cmd: launch.cmd, args: launch.args, env: launch.env }),
      (error) => error && error.code === 'CTM_TEST_AGENT_LAUNCH_DISABLED'
        && /cannot launch a live gh process/.test(error.message),
      JSON.stringify(launch)
    );
  }

  // The sandbox shim IS the sanctioned gh (`packages/shared/sandbox-shims/gh`, fail-closed, exit 97):
  // allowed as an absolute trusted fixture, never by bare name.
  const shim = path.join(SHIM_DIR, 'gh');
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: shim, args: ['auth', 'token'], env: hermetic }),
    { allowed: true, reason: 'trusted_fixture', agentType: 'gh' }
  );
  assert.equal(assertTestAgentLaunchAllowed({ cmd: shim, args: ['auth', 'token'], env: hermetic }).allowed, true);
});

// 'a bare gh resolving to a real install outside the fixture roots stays refused' lives in
// tests-integration/hermetic-agent-launch-guard-real-gh.test.js: it writes outside tmpdir.

test('a bare gh resolving into a temporary fixture dir on PATH is a trusted fixture', () => {
  const fakeBin = makeFakeGhDir();
  const env = { ...hermetic, PATH: `${fakeBin}${path.delimiter}/usr/local/bin` };
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: 'gh', args: ['auth', 'token'], env }),
    { allowed: true, reason: 'trusted_fixture', agentType: 'gh' }
  );
  assert.equal(assertTestAgentLaunchAllowed({ cmd: 'gh', args: ['auth', 'token'], env }).allowed, true);
});

test('a bare coding agent resolving into a temporary fixture dir on PATH stays refused', () => {
  // The mirror image of the gh case above: resolution is gh-only, because a coding agent is
  // refused BY NAME. A fixture `codex` earlier on PATH must not launder the launch into
  // `trusted_fixture` -- PATH resolution here would defeat suite-child-egress-guard.
  const marker = path.join(os.tmpdir(), `ctm-agent-ran-${process.pid}-${Date.now()}`);
  const fakeBin = makeFakeCodexDir(marker);
  const env = { ...hermetic, PATH: `${fakeBin}${path.delimiter}/usr/local/bin` };
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: 'codex', args: ['exec', 'noop'], env }),
    { allowed: false, reason: 'live_agent_launch_disabled', agentType: 'codex' }
  );
  assert.throws(
    () => assertTestAgentLaunchAllowed({ cmd: 'codex', args: ['exec', 'noop'], env }),
    (error) => error && error.code === 'CTM_TEST_AGENT_LAUNCH_DISABLED'
  );
  assert.equal(fs.existsSync(marker), false, 'the fixture coding agent must never be executed');
});

test('a bare gh resolving into SHIM_DIR on PATH is allowed (fail-closed shim)', () => {
  const env = { ...hermetic, PATH: `${SHIM_DIR}${path.delimiter}/usr/local/bin` };
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: 'gh', args: ['pr', 'create'], env }),
    { allowed: true, reason: 'trusted_fixture', agentType: 'gh' }
  );
  assert.equal(assertTestAgentLaunchAllowed({ cmd: 'gh', args: ['pr', 'create'], env }).allowed, true);
});

test('the guard trusts exactly the shim dir the sandbox env builder prepends to PATH', () => {
  // The guard DERIVES its trusted SHIM_DIR (Node's own lookup list + realpath, no load of
  // sandbox-cli-env.js, so no impact-graph edge) rather than the sibling `SHARED_PKG_DIR` walk,
  // because the two name DIFFERENT directories whenever node_modules is a symlink -- and that is the
  // deflake source-snapshot case, where the borrowed install is the origin's. Pin the derived value
  // against the value buildSandboxCliEnv really prepends (sandbox-cli-env.js's own SHIM_DIR), so a
  // revert to the walk copy fails here.
  assert.equal(GUARD_SHIM_DIR, SHIM_DIR);
  // The exported resolver returns that same directory (it is what produced GUARD_SHIM_DIR).
  assert.equal(GUARD_RESOLVE_SHIM_DIR(), SHIM_DIR);
});

test("the guard shim-dir derivation throws a clear Error when the package is not on Node's lookup list", () => {
  assert.throws(
    () => GUARD_RESOLVE_SHIM_DIR('@memda/definitely-not-installed-xyz'),
    /cannot locate @memda\/definitely-not-installed-xyz on Node's require\.resolve\.paths lookup list/
  );
});

test('the guard shim-dir derivation returns the given fallback when the package is not on the lookup list', () => {
  // The packed create-memda payload vendors this guard with no node_modules/@memda/shared beside it;
  // the module-top derivation must still load there, naming the sibling-walk shim dir instead.
  const fallback = path.join(os.tmpdir(), 'example-shared', 'sandbox-shims');
  assert.equal(GUARD_RESOLVE_SHIM_DIR('@memda/definitely-not-installed-xyz', fallback), fallback);
  assert.equal(GUARD_RESOLVE_SHIM_DIR('@memda/shared', fallback), SHIM_DIR, 'a found package ignores the fallback');
});

// ── the production entrypoints, spelled once and derived from ─────────────────────────
// This is the ONE place the file names the agent project's directory. Every other spelling the guard
// has to judge -- another module extension, a case variant, the repository-relative form, a
// neighbouring file, a sibling directory -- is derived from these two paths below, so the test tree
// keeps a single layout literal instead of one per case (tools/layout-literal-lint.js) and its
// repo-root joins stay at the recorded pair (tools/repo-root-join-lint.js).
const worktreeRoot = path.resolve(__dirname, '..', '..', '..');
const PRODUCTION_ENTRYPOINTS = [
  path.join(worktreeRoot, 'packages', 'agent', 'agent.js'),
  path.join(worktreeRoot, 'packages', 'agent', 'bin', 'memda-mcp-stdio.js'),
];
const [PRODUCTION_AGENT_ENTRY, PRODUCTION_MCP_ENTRY] = PRODUCTION_ENTRYPOINTS;

// `<entry>` with a different module extension ('' drops it): the guard accepts .cjs/.js/.mjs only.
function entryWithExtension(entry, extension) {
  return entry.replace(/\.js$/, extension);
}

// The same path with its FILE name upper-cased: the guard normalizes case, so this is refused too.
function entryUpperCaseName(entry) {
  return entry.replace(/[^/\\]+$/, (name) => name.toUpperCase());
}

// The repository-relative spelling: the canonical SOURCE form the export transform's path map reads
// (the export-fixes test pins the mapped form).
function entryRelative(entry) {
  return path.relative(worktreeRoot, entry);
}

// A different file in the entry's own directory.
function entryNeighbour(entry, name) {
  return path.join(path.dirname(entry), name);
}

// One directory up, under a sibling directory whose name merely ENDS in the same letters (`my-<dir>`).
function entrySibling(entry) {
  const dir = path.dirname(entry);
  return path.join(path.dirname(dir), `my-${path.basename(dir)}`, path.basename(entry));
}

test('hermetic tests reject production Memda Node entrypoints inside the repository', () => {
  for (const script of PRODUCTION_ENTRYPOINTS) {
    assert.throws(
      () => assertTestAgentLaunchAllowed({ cmd: process.execPath, args: [script], env: hermetic }),
      (error) => error && error.code === 'CTM_TEST_AGENT_LAUNCH_DISABLED',
      `production entrypoint stays blocked even when the checkout is under a temporary fixture root: ${script}`
    );
  }
});

// The production-entrypoint decision is lexical and shared by every site that makes it (the direct
// executable, the `node <script>` form, and the below-/tmp repository check), so it has to hold for
// BOTH trees' spelling of the same file: `packages/agent/agent.js` here, `packages/agent/agent.js` in the OSS
// export (pinned through the real transform in the export-fixes test). A regex
// literal could not survive that rename; these plain-string decisions can, and these cases pin the
// normalization the regexes used to provide.
test('production entrypoints match lexically: extension equivalence, case, and the relative spelling', () => {
  for (const script of [
    // Extension equivalence: the guard has always accepted .cjs/.js/.mjs on both entrypoints.
    entryWithExtension(PRODUCTION_AGENT_ENTRY, '.cjs'),
    entryWithExtension(PRODUCTION_AGENT_ENTRY, '.mjs'),
    entryWithExtension(PRODUCTION_MCP_ENTRY, '.cjs'),
    entryWithExtension(PRODUCTION_MCP_ENTRY, '.mjs'),
    // Case normalization, exactly as the alias/regex guards it replaces: a spelling is not an
    // escape hatch.
    entryUpperCaseName(PRODUCTION_AGENT_ENTRY),
    entryUpperCaseName(PRODUCTION_MCP_ENTRY),
    // ... and the exact canonical SOURCE spelling, repository-relative (the reason the decision is a
    // string rather than a pattern).
    entryRelative(PRODUCTION_AGENT_ENTRY),
    entryRelative(PRODUCTION_MCP_ENTRY),
  ]) {
    assert.deepEqual(
      classifyTestAgentLaunch({ cmd: process.execPath, args: [script], env: hermetic }),
      { allowed: false, reason: 'live_agent_launch_disabled', agentType: 'memda' },
      script
    );
  }
});

test('a sibling of a production entrypoint is not one: the match needs a path boundary', () => {
  for (const script of [
    // A directory whose name merely ends in the same letters (`my-<dir>`), for each entrypoint.
    entrySibling(PRODUCTION_AGENT_ENTRY),
    entrySibling(PRODUCTION_MCP_ENTRY),
    // Same directory, different file (`agent-helper.js` is not `agent.js`).
    entryNeighbour(PRODUCTION_AGENT_ENTRY, 'agent-helper.js'),
    entryNeighbour(PRODUCTION_MCP_ENTRY, 'mcp-stdio.js'),
    // Only the three module extensions count: an unrelated extension, or none at all, is not an
    // entrypoint (the old pattern required one of the three, and this keeps that strictness).
    `${PRODUCTION_AGENT_ENTRY}.bak`,
    entryWithExtension(PRODUCTION_AGENT_ENTRY, ''),
  ]) {
    assert.deepEqual(
      classifyTestAgentLaunch({ cmd: process.execPath, args: [script], env: hermetic }),
      { allowed: true, reason: 'not_agent', agentType: null },
      script
    );
  }
});

test('hermetic tests refuse the real DeepSeek Harness by name and by its node entrypoint', () => {
  // Dsh with DEEPSEEK_API_KEY in the environment makes billable model calls, so a test must
  // never reach the real CLI — neither bare nor behind `node <realpath>`.
  for (const launch of [
    { cmd: 'dsh', args: ['--profile', 'acp'] },
    { cmd: '/usr/local/bin/dsh', args: ['--profile', 'acp'] },
    { cmd: process.execPath, args: ['/opt/x/node_modules/@deepseek-ai/dsh/lib/bin.js', '--profile', 'acp'] },
  ]) {
    assert.deepEqual(
      classifyTestAgentLaunch({ ...launch, env: hermetic }),
      { allowed: false, reason: 'live_agent_launch_disabled', agentType: 'dsh' },
      JSON.stringify(launch)
    );
    assert.throws(
      () => assertTestAgentLaunchAllowed({ ...launch, env: hermetic }),
      (error) => error && error.code === 'CTM_TEST_AGENT_LAUNCH_DISABLED' && error.agentType === 'dsh',
      JSON.stringify(launch)
    );
  }
  // An unrelated maintenance script whose NAME contains `dsh` is not the agent (`dsh-report.js`
  // basename is not the exact alias), so it stays a normal node invocation.
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: process.execPath, args: ['scripts/dsh-report.js'], env: hermetic }),
    { allowed: true, reason: 'not_agent', agentType: null }
  );
});

test('hermetic tests allow repository and temporary fixture agents', () => {
  const repoFixture = path.join(__dirname, 'fixtures', 'fake-codex.js');
  const tempFixture = path.join(os.tmpdir(), 'ctm-tests', 'fake-claude');
  for (const launch of [
    { cmd: process.execPath, args: [repoFixture] },
    { cmd: tempFixture, args: [] },
    { cmd: '/bin/bash', args: ['-lc', `exec ${tempFixture}`] },
    { cmd: '/bin/sh', args: [] },
  ]) {
    assert.equal(
      classifyTestAgentLaunch({ ...launch, env: hermetic }).allowed,
      true,
      JSON.stringify(launch)
    );
  }
});

test('module paths containing agent names are not treated as agent executables', () => {
  const modulePath = '/tmp/codex-worktree/memda/brain.js';
  assert.deepEqual(
    classifyTestAgentLaunch({
      cmd: process.execPath,
      args: ['-e', `require(${JSON.stringify(modulePath)})`],
      env: hermetic,
    }),
    { allowed: true, reason: 'not_agent', agentType: null }
  );
});

test('quoted shell data containing agent names is not treated as an executable', () => {
  const script = [
    "_ENV_FILTER_BASE='^(CTM_PORT|MEMDA_PORT|MEMDA_SESSIONS_DIR|CODEX_HOME)='",
    'ENV_FILTER_PATTERN="${_ENV_FILTER_BASE}|${_ENV_FILTER_LOCAL_ONLY_EXTRA}"',
    'printf %s "$ENV_FILTER_PATTERN"',
  ].join('\n');
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
    { allowed: true, reason: 'not_agent', agentType: null }
  );
});

test('Node maintenance scripts containing agent names are not treated as agent executables', () => {
  const script = path.resolve(__dirname, '..', 'bin', 'migrate-memda-coding-history-v2.js');
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: process.execPath, args: [script, '--status'], env: hermetic }),
    { allowed: true, reason: 'not_agent', agentType: null }
  );
});

// A shell comment is not command text (POSIX `2.10.1`: a word beginning with `#` is discarded
// through the end of the line), and the skip has to happen BEFORE quote handling, because
// ordinary prose carries apostrophes. When it did not, `# it's the real HOME's Keychains; …`
// paired its two apostrophes, left `Keychains; claude …` in "code" state, and the `;`/`|`
// inside the comment manufactured a `claude` executable out of prose.
test('a comment is skipped before quote handling, so prose cannot manufacture an executable', () => {
  const scripts = [
    "# it's the real HOME's Keychains; claude is only prose",
    "# it's the real HOME's Keychains | codex is only prose",
  ].map((comment) => ['set -e', comment, "printf '%s\\n' ok"].join('\n'));
  for (const script of scripts) {
    assert.deepEqual(
      classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
      { allowed: true, reason: 'not_agent', agentType: null },
      script
    );
  }
});

test('a comment cannot hide a real agent launch on a later line', () => {
  for (const agent of ['claude', 'codex']) {
    const script = [
      "# it's the real HOME's Keychains; nothing on this line is launched",
      "printf '%s\\n' ok",
      `${agent} exec noop`,
    ].join('\n');
    assert.deepEqual(
      classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
      { allowed: false, reason: 'live_agent_launch_disabled', agentType: agent },
      script
    );
    assert.throws(
      () => assertTestAgentLaunchAllowed({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
      new RegExp(`cannot launch a live ${agent} process`),
      script
    );
  }
});

test('an inline comment after a command adds no executable', () => {
  const script = [
    "printf '%s\\n' ok # claude codex gemini are named here, never run",
    "printf '%s\\n' done",
  ].join('\n');
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
    { allowed: true, reason: 'not_agent', agentType: null }
  );
});

// The comment rule is suspended inside a braced parameter expansion, so it cannot swallow the
// command that follows the expansion. Measured on this host: `printf '%s' ${x:- #}; printf ' Y\n'`
// prints `# Y` with status 0 — the `#` after the space is DATA, and what follows the `;` really
// runs. A skip keyed on "a space preceded the `#`" would swallow `claude --version`/`codex --version`.
test('a # inside a braced parameter expansion is data, so a command after it is still classified', () => {
  const cases = [
    ["printf '%s' ${memory_guard_absent:- #}; claude --version", 'claude'],
    ["printf '%s' ${memory_guard_absent:-${other_guard:- #}}; codex --version", 'codex'],
  ];
  for (const [script, agent] of cases) {
    assert.deepEqual(
      classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
      { allowed: false, reason: 'live_agent_launch_disabled', agentType: agent },
      script
    );
    assert.throws(
      () => assertTestAgentLaunchAllowed({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
      new RegExp(`cannot launch a live ${agent} process`),
      script
    );
  }
});

test('an expansion ends the comment rule it suspends, and comment prose is still prose', () => {
  // A real comment after the closing brace is still a comment, and the agent on the next line
  // is still refused.
  const commented = [
    "printf '%s' ${memory_guard_absent:- #} # claude is named in prose, never run",
    'claude --version',
  ].join('\n');
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', commented], env: hermetic }),
    { allowed: false, reason: 'live_agent_launch_disabled', agentType: 'claude' },
    commented
  );
  // And the prose-comment case the comment rule exists for is unchanged: an apostrophe in a
  // comment still cannot manufacture an executable.
  const prose = [
    "# the real HOME's Keychains is linked; claude codex gemini are only prose",
    "printf '%s\\n' ok",
  ].join('\n');
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', prose], env: hermetic }),
    { allowed: true, reason: 'not_agent', agentType: null },
    prose
  );
});

// The other half of the rule: a `#` that is NOT at the start of a word is data, so it must not
// swallow the command after it on the same line.
test('a quoted, escaped, or word-internal # is data, never a comment', () => {
  const prefixes = ["printf a#b", "printf '%s' '#c'", 'printf a\\#b', 'printf "%s" "$PATH#tail"'];
  for (const prefix of prefixes) {
    const script = `${prefix} && claude exec noop`;
    assert.deepEqual(
      classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', script], env: hermetic }),
      { allowed: false, reason: 'live_agent_launch_disabled', agentType: 'claude' },
      script
    );
  }
});

// The exact input that failed on HOST: the `--sandbox-home` preparation driver the launcher
// fixture spawns (`ctm-dev-launcher.test.js`), sliced verbatim out of dev.sh. Its prose comment
// and its quoted Node program must both stay data — the driver runs no coding agent at all.
test('dev.sh --sandbox-home preparation classifies as not_agent', () => {
  const devSh = fs.readFileSync(binScript('dev.sh', __dirname), 'utf8');
  const start = devSh.indexOf('if [[ -n "$SANDBOX_HOME" ]]; then');
  const end = devSh.indexOf('  # preflight: run the real CLI');
  assert.ok(start >= 0 && end > start, 'tools/dev.sh must still contain the --sandbox-home preparation block');
  const driver = [
    'set -e',
    'REAL_HOME=/tmp/guard-fixture/real-home',
    'SANDBOX_HOME=/tmp/guard-fixture/sandbox-home',
    `NODE_BIN=${JSON.stringify(process.execPath)}`,
    'ROOT=/repo/root',
    devSh.slice(start, end),
    'fi',
    '',
  ].join('\n');
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: '/bin/bash', args: ['-c', driver], env: hermetic }),
    { allowed: true, reason: 'not_agent', agentType: null }
  );
});

test('production launches are unchanged when the hermetic test flag is absent', () => {
  assert.deepEqual(
    classifyTestAgentLaunch({ cmd: 'codex', args: [], env: {} }),
    { allowed: true, reason: 'guard_disabled', agentType: 'codex' }
  );
});

test('hermetic server boots disable autonomous services even if inherited flags say otherwise', () => {
  assert.equal(shouldDisableAutonomousServices({
    CTM_TEST_HERMETIC: '1',
    MEMDA_DISABLED: '0',
    MEMDA_SUPERVISOR_DISABLED: '0',
  }), true);
  assert.equal(shouldDisableAutonomousServices({ MEMDA_DISABLED: '1' }), true);
  assert.equal(shouldDisableAutonomousServices({ MEMDA_SUPERVISOR_DISABLED: '1' }), true);
  assert.equal(shouldDisableAutonomousServices({}), false);
});

// ── host-identity access: only the primary instance may touch real identity ──
const HOME = '/Users/example-someone';
const primaryEnv = { HOME };
const primaryDir = path.join(HOME, '.memda', 'data');

test('hostIdentityAccessAllowed: true only for a primary-shaped env', () => {
  assert.equal(hostIdentityAccessAllowed({ env: primaryEnv }), true);
  assert.equal(hostIdentityAccessAllowed({ env: primaryEnv, configDir: primaryDir }), true);
});

test('hostIdentityAccessAllowed: false under test/dev/hermetic/non-primary dir', () => {
  assert.equal(hostIdentityAccessAllowed({ env: { ...primaryEnv, NODE_TEST_CONTEXT: 'child-v8' } }), false);
  assert.equal(hostIdentityAccessAllowed({ env: { ...primaryEnv, DEV_CTM_PORT: '4567' } }), false);
  assert.equal(hostIdentityAccessAllowed({ env: { ...primaryEnv, CTM_TEST_HERMETIC: '1' } }), false);
  assert.equal(hostIdentityAccessAllowed({ env: primaryEnv, configDir: path.join(os.tmpdir(), 'other-data') }), false);
  assert.equal(hostIdentityAccessAllowed({ env: { ...primaryEnv, CTM_DATA_DIR: '/tmp/x' } }), false);
});

test('missingBinaryChild emits async ENOENT error with no pid', async () => {
  const child = missingBinaryChild('devtunnel');
  assert.equal(child.pid, undefined);
  assert.equal(typeof child.stdout.on, 'function');
  assert.equal(typeof child.stderr.on, 'function');
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  const err = await new Promise((resolve) => child.once('error', resolve));
  assert.equal(err.code, 'ENOENT');
});

test('tailscale default exec path reports not installed (no real process)', async () => {
  const ts = require('../lib/tailscale-setup');
  const r = await ts.detectTailscaleSetup({});
  assert.equal(r.installed, false);
  assert.equal(r.error_code, 'tailscale_cli_missing');
});

test('microsoft devtunnel default exec path reports not installed', async () => {
  const ms = require('../lib/microsoft-dev-tunnel-setup');
  const r = await ms.detectMicrosoftDevTunnelSetup({});
  assert.equal(r.installed, false);
});

test('cloudflared default exec path reports not installed', async () => {
  const cf = require('../lib/cloudflare-setup');
  const r = await cf.detectCloudflaredSetup({ homeDir: os.tmpdir() });
  assert.equal(r.installed, false);
});

test('oauth-proxy keychain read resolves null when non-primary', async () => {
  const proxy = require('../oauth-proxy');
  assert.equal(await proxy._readOauthFromKeychain(), null);
});

test('connection-health origin probe opens no socket when non-primary and no fetch injected', async () => {
  const ch = require('../lib/connection-health');
  const orig = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called++; return { status: 200 }; };
  try {
    const out = await ch._internal._probeOriginReachable('https://m.memda.sh', {});
    assert.equal(out, null);
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = orig;
  }
});

test('resource sampler: default (non-injected) exec never runs the footprint reader when non-primary', async () => {
  const { SessionResourceSampler } = require('../lib/session-resource-sampler');
  const sampler = new SessionResourceSampler({ platform: 'darwin', env: { HOME, NODE_TEST_CONTEXT: '1' } });
  // Real default exec, own pid: on macOS a real `/usr/bin/footprint` of our own pid returns a
  // number, so a null here (cached as null) shows the gate returned before any process was
  // spawned (the host-process inspection gate is unchanged, only the reader moved).
  assert.equal(await sampler.sampleFootprintMB(process.pid), null);
  assert.equal(sampler._footprintCache.get(process.pid).mb, null);
});

test('resource sampler: an injected exec is unaffected by the gate', async () => {
  const { SessionResourceSampler } = require('../lib/session-resource-sampler');
  const fs = require('node:fs');
  let calls = 0;
  const sampler = new SessionResourceSampler({
    platform: 'darwin', env: { HOME, NODE_TEST_CONTEXT: '1' },
    exec: async (command, args) => {
      calls++;
      fs.writeFileSync(args[2], JSON.stringify({ unit: 'byte', 'bytes per unit': 1, processes: [{ pid: process.pid, footprint: 10 * 1048576 }] }));
      return { stdout: '' };
    },
  });
  assert.equal(await sampler.sampleFootprintMB(process.pid), 10);
  assert.equal(calls, 1);
});

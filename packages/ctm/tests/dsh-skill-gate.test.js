'use strict';

// The managed-skill gate for the DeepSeek Harness (`dsh`).
//
// `dsh` has NO client MCP config file: CTM mounts the `memda` server into each dsh session over ACP,
// per session (lib/acp/dsh-mcp-servers.js; lib/session-create/dsh-session.js). The installer's
// create gate (`isMcpConfigured(agent)`) reads a client config, so it could never answer for dsh and
// the dsh copies of /delegate and /sa were skipped with `mcp_not_configured` forever.
//
// The replacement, pinned here, lives in lib/memda-mcp-auto-config.js:
//
//   isDshSkillGateOpen = (is the harness INSTALLED on this host?) && (does the default dsh session
//   profile mount `memda`?)
//
//   * installed: CTM's own discovery (lib/agent-cli-cache.js `discoverAgent`, a PATH scan) plus the
//     agent-definitions `installIdentity` rule — the name `dsh` is NOT unique (homebrew ships the
//     unrelated "Dancer's shell"), so only a realpath inside `@deepseek-ai/dsh` counts;
//   * profile: `resolveMcpProfile({})` falls through to 'core', whose server list is CORE_MCP_SERVERS
//     (`memda` first). `CTM_MCP_PROFILE=none` is the one host setting that mounts nothing, so a copy
//     would be dead text.
//
// The installer narrows its INSTALL sweep through that predicate (a harness that is not installed is
// not planned at all, so nothing prints a misleading "skipped" line for it); the create gate itself is
// the same answer. `boot` (update-only) and `user` (an explicit request) sweeps keep their shape.
//
// Hygiene: every test injects `env` + a temp homeDir/realHome, so nothing here can touch the real
// ~/.claude, ~/.codex or ~/.dsh, and no test mutates the process environment.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withTestHome, tempDataDir } = require('./helpers/lib-test-home');
// Layout names come from the one repository layout owner, never from literals (layout-literal-lint).
const { resolveRepoRoot, resolveAgentDir } = require('@memda/shared/repo-root.js');
const memdaMcp = require('../lib/memda-mcp-auto-config');
const installer = require('../lib/coding-cli-skill-installer');
const { CORE_MCP_SERVERS } = require('../lib/lifecycle-wake-experiment');
const { MEMDA_SERVER_NAME } = require('../lib/acp/dsh-mcp-servers');

const AGENT_DIR = resolveAgentDir(resolveRepoRoot(__dirname));
const TEMPLATE_DIR = path.join(AGENT_DIR, 'skills', '_templates', 'delegate-worker');
const BUNDLED_VERSION = fs.readFileSync(path.join(TEMPLATE_DIR, 'VERSION'), 'utf8').trim();

/** A per-test world: a fake HOME (the skills roots resolve under it) and a separate fake "real home"
 *  (`realHome`, so the write gate is never about this machine's own home). `env: {}` keeps a
 *  caller's CLAUDE_CONFIG_DIR / CODEX_HOME / DSH_HOME out of the run. */
function world(t) {
  const { home, dataDir } = withTestHome(t);
  return { home, realHome: dataDir, base: { homeDir: home, env: {}, realHome: dataDir } };
}

const dshRoot = (home) => path.join(home, '.dsh', 'skills');

// ---- the install fact (lib/agent-cli-cache.js discovery + the installIdentity rule) ----------------

test('isDshInstalledOnHost: only a real @deepseek-ai/dsh install counts', (t) => {
  const binDir = tempDataDir(t, 'dsh-path-scan-');
  // Homebrew's "Dancer's shell" is also called `dsh`: executable, on PATH, and NOT this harness.
  fs.writeFileSync(path.join(binDir, 'dsh'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(binDir, 'dsh'), 0o755);
  assert.equal(
    memdaMcp.isDshInstalledOnHost({ env: { PATH: binDir }, extraBinDirs: [] }),
    false,
    'a same-named foreign binary must not read as the DeepSeek Harness',
  );

  // ...and the real thing: the PATH entry resolves into the package's own tree.
  const pkgBin = path.join(binDir, 'node_modules/@deepseek-ai/dsh/bin');
  fs.mkdirSync(pkgBin, { recursive: true });
  fs.writeFileSync(path.join(pkgBin, 'dsh.js'), '#!/usr/bin/env node\n');
  fs.chmodSync(path.join(pkgBin, 'dsh.js'), 0o755);
  fs.rmSync(path.join(binDir, 'dsh'));
  fs.symlinkSync(path.join(pkgBin, 'dsh.js'), path.join(binDir, 'dsh'));
  assert.equal(
    memdaMcp.isDshInstalledOnHost({ env: { PATH: binDir }, extraBinDirs: [] }),
    true,
    'a bin whose realpath is inside @deepseek-ai/dsh IS the harness',
  );

  // A PATH with no `dsh` at all is simply "not installed" -- never a throw.
  assert.equal(memdaMcp.isDshInstalledOnHost({ env: { PATH: path.join(binDir, 'absent') }, extraBinDirs: [] }), false);
});

// ---- the profile half + the composed gate ---------------------------------------------------------

test('dshDefaultProfileMountsMemda: the default profile is `core`, and `core` mounts memda', () => {
  assert.ok(
    CORE_MCP_SERVERS.includes(MEMDA_SERVER_NAME),
    `CORE_MCP_SERVERS must carry the memda server name (${MEMDA_SERVER_NAME})`,
  );
  assert.equal(memdaMcp.dshDefaultProfileMountsMemda({}), true, 'no setting anywhere == the core profile');
  assert.equal(memdaMcp.dshDefaultProfileMountsMemda({ CTM_MCP_PROFILE: 'full' }), true);
  assert.equal(memdaMcp.dshDefaultProfileMountsMemda({ CTM_MCP_PROFILE: 'none' }), false, '`none` mounts no server');
});

test('isDshSkillGateOpen: installed AND the profile mounts memda, never a throw', () => {
  assert.equal(memdaMcp.isDshSkillGateOpen({ env: {}, isInstalled: () => true }), true);
  assert.equal(memdaMcp.isDshSkillGateOpen({ env: {}, isInstalled: () => false }), false);
  assert.equal(
    memdaMcp.isDshSkillGateOpen({ env: { CTM_MCP_PROFILE: 'none' }, isInstalled: () => true }),
    false,
    'a copy the default session would never read is not installed',
  );
  assert.equal(
    memdaMcp.isDshSkillGateOpen({ env: {}, isInstalled: () => { throw new Error('probe failed'); } }),
    false,
    'a throwing detector closes the gate instead of failing the install',
  );
});

// ---- the predicate's dsh arm ------------------------------------------------------------------

test('isMemdaMcpConfiguredFor: dsh answers from the install gate, never from a client config read', () => {
  let detectorCalls = 0;
  const loadIntegration = () => {
    detectorCalls += 1;
    return { detectMcpIntegrations: () => [{ kind: 'mcp_config', tool: 'Codex', status: 'configured' }] };
  };
  assert.equal(
    memdaMcp.isMemdaMcpConfiguredFor('dsh', { memdaPort: 3457, loadIntegration, isDshInstalled: () => true }),
    true,
  );
  assert.equal(
    memdaMcp.isMemdaMcpConfiguredFor('dsh', { memdaPort: 3457, loadIntegration, isDshInstalled: () => false }),
    false,
  );
  assert.equal(detectorCalls, 0, 'a dsh answer never reads a client MCP config file');
});

test('isMemdaMcpConfiguredFor: claude/codex keep the config-detector answer', () => {
  const loadIntegration = () => ({
    detectMcpIntegrations: () => [{ kind: 'mcp_config', tool: 'Codex', status: 'configured' }],
  });
  assert.equal(memdaMcp.isMemdaMcpConfiguredFor('codex', { memdaPort: 3457, loadIntegration }), true);
  assert.equal(memdaMcp.isMemdaMcpConfiguredFor('claude', { memdaPort: 3457, loadIntegration }), false);
  assert.equal(memdaMcp.isMemdaMcpConfiguredFor('gemini', { memdaPort: 3457, loadIntegration }), false);
});

// ---- the install sweep ----------------------------------------------------

test('mode `install` + dsh installed writes /delegate and /sa under $DSH_HOME/skills', async (t) => {
  const w = world(t);
  const out = await installer.syncManagedSkills({
    mode: 'install', isPrimary: true, ...w.base,
    isAgentInstalled: () => true, isMcpConfigured: () => true,
  });
  const dsh = out.results.filter((r) => r.plan.agent === 'dsh');
  assert.deepEqual(
    dsh.map((r) => r.plan.name),
    ['delegate', 'sa', 'fleet-sync'],
    'every managed skill gets a dsh copy once the gate is open',
  );
  // The two config-gated agents are untouched by the dsh arm.
  assert.deepEqual(
    out.results.filter((r) => r.plan.agent === 'claude').map((r) => r.plan.name),
    ['delegate', 'sa', 'fleet-sync'],
  );
  for (const entry of dsh) {
    assert.equal(entry.error, null);
    assert.equal(entry.plan.action, 'create');
    assert.equal(entry.result.written, true);
  }
  for (const name of ['delegate', 'sa']) {
    const file = path.join(dshRoot(w.home), name, 'SKILL.md');
    assert.ok(fs.existsSync(file), `${name} copy written for dsh`);
    assert.equal(
      fs.readFileSync(file, 'utf8'),
      fs.readFileSync(path.join(AGENT_DIR, 'skills', '_templates',
        name === 'delegate' ? 'delegate-worker' : 'super-agent', 'templates', 'claude', 'SKILL.md'), 'utf8'),
      'a dsh copy carries the Claude Code text (dsh ships no template of its own yet)',
    );
  }
  assert.equal(
    dsh.find((r) => r.plan.name === 'delegate').plan.bundledVersion,
    BUNDLED_VERSION,
    'the dsh delegate copy is classified against the same release as every other agent',
  );
});

test('dsh absent plans no dsh entry at all in the install sweep', async (t) => {
  const w = world(t);
  const out = await installer.syncManagedSkills({
    mode: 'install', isPrimary: true, ...w.base,
    isAgentInstalled: (agent) => agent !== 'dsh', isMcpConfigured: () => true,
  });
  assert.equal(out.results.some((r) => r.plan.agent === 'dsh'), false, 'no dsh row, so no dsh line');
  assert.equal(fs.existsSync(path.join(w.home, '.dsh')), false, 'not even the dsh skills root is created');
  assert.equal(out.results.length, 6, 'claude and codex still sweep all three managed skills');
});

test('the dsh gate never speaks for claude/codex in the install sweep', async (t) => {
  const w = world(t);
  const out = await installer.syncManagedSkills({
    mode: 'install', isPrimary: true, ...w.base,
    isAgentInstalled: () => true,
    isMcpConfigured: (agent) => agent !== 'codex',
  });
  const byAgent = (agent) => out.results.filter((r) => r.plan.agent === agent);
  for (const entry of byAgent('claude')) assert.equal(entry.result.written, true);
  for (const entry of byAgent('codex')) {
    assert.equal(entry.result.skipped, 'mcp_not_configured');
    assert.equal(entry.result.written, false);
  }
  for (const entry of byAgent('dsh')) assert.equal(entry.result.written, true, 'dsh is answered by its own gate');
  assert.equal(fs.existsSync(path.join(w.home, '.codex')), false, 'a skipped Codex copy writes nothing');
});

test('the install sweep narrows through CTM\'s own predicate when no detector is injected', async (t) => {
  const w = world(t);
  // The same two facts the default detector reads, evaluated here on this host: the sweep must agree
  // with them (there is no second copy of the rule and no second answer).
  const expected = memdaMcp.isDshInstalledOnHost({ env: {} }) && memdaMcp.dshDefaultProfileMountsMemda({});
  const out = await installer.syncManagedSkills({
    mode: 'install', isPrimary: false, ...w.base, isMcpConfigured: () => true,
  });
  const dshRows = out.results.filter((r) => r.plan.agent === 'dsh');
  assert.equal(dshRows.length > 0, expected, `dsh rows (${dshRows.length}) must follow the real detector`);
});

test('the narrowing is scoped to `install`: boot/user sweeps keep their shape', async (t) => {
  const w = world(t);
  const names = (out) => out.results.map((r) => [r.plan.name, r.plan.agent]);
  const user = await installer.syncManagedSkills({ mode: 'user', isPrimary: false, agents: ['dsh'], ...w.base });
  assert.deepEqual(names(user), [['delegate', 'dsh'], ['sa', 'dsh'], ['fleet-sync', 'dsh']],
    'mode `user` is an explicit request: it is not narrowed by the install gate');
  // A SECOND world: the `user` sweep above already created the copies, and boot may only update.
  const bootWorld = world(t);
  const boot = await installer.syncManagedSkills({ mode: 'boot', isPrimary: false, agents: ['dsh'], ...bootWorld.base });
  assert.deepEqual(names(boot), [['delegate', 'dsh'], ['sa', 'dsh'], ['fleet-sync', 'dsh']],
    'mode `boot` still plans dsh (it may only UPDATE, so nothing is created for an absent harness)');
  for (const entry of boot.results) {
    assert.equal(entry.error, null);
    assert.equal(entry.result.skipped, 'not_allowed_in_mode');
  }
  assert.equal(fs.existsSync(path.join(bootWorld.home, '.dsh')), false, 'boot created nothing');
});

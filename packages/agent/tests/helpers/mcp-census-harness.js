'use strict';
// Native-only census helper, explicitly registered by the slow gateway owner.
// Loading this module never reads user files, starts a CLI or registers tests.
// The fast owner tests only repository-authored fixtures and fake CLIs.
// This is NOT a hermetic integration gate. Original provenance follows:
// Native version of packages/agent/bin/mcp-plugin-probe.js's
// Finding — the shared MCP gateway's disable+shadow write
// (applyPluginOverrides()) must actually suppress the real `claude` CLI's
// stdio spawn of the context7/playwright plugin-bundled MCP servers, not
// just produce config that LOOKS right. This is a live-binary gate: it
// invokes the real user's local Claude executable against a fixture
// CLAUDE_CONFIG_DIR built from a copy of the two ACTUALLY-installed plugins'
// cache content (never a synthetic .mcp.json), and watches `ps` for the
// real npx-spawned stdio descendants that prove suppression worked (or, in
// the negative control, prove the gate can still detect the failure it
// guards against).
//
// SAFETY (mirrors mcp-plugin-probe.js's header):
//  - Applied gateway shadows use closed port 1. This asserts suppression,
//    not connectivity. The unmodified negative control may contact endpoints
//    in the installed plugins; it needs separately qualified native isolation.
//    Never run this native suite on primary or provision credentials for it.
//  - Every fixture path write goes through the mkdtemp'd FIXTURE_ROOT below;
//    the real ~/.claude/**, ~/.claude.json are only ever READ (to copy the
//    two plugins' currently-installed cache dirs), never written.
//  - Cleanup signals only the detached group created by this invocation,
//    awaits native close, and never uses a global PID/name reaping sweep.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { applyPluginOverrides } = require('../../lib/mcp-gateway-migrate');
const { waitFor } = require('../../../../tools/wait-for');
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { assertClaudeAuthenticated } = require('@memda/ctm/lib/sandbox-cli-preflight');
const { createLoginTripwire } = require('@memda/ctm/lib/login-tripwire');

// The hermetic runner replaces $HOME with a fake one; this gate needs the REAL ~/.claude (read-only), which
// the env builder hands back via CTM_TEST_REAL_HOME / MEMDA_REAL_HOME (tools/lib-test-env.js). Neither is set on
// the memda runner path today (its fixture builder drops HOME from the base env), so fall back to the OS user
// record, which $HOME cannot shadow — hence os.userInfo().homedir rather than os.homedir().
const REAL_HOME = process.env.MEMDA_REAL_HOME || process.env.CTM_TEST_REAL_HOME || os.userInfo().homedir;
const REAL_CLAUDE_DIR = path.join(REAL_HOME, '.claude');
const CLAUDE_BIN = path.join(REAL_HOME, '.local', 'bin', 'claude');
const GATEWAY_PORT = 1; // closed port on purpose — see file header.

const STDIO_CHILD_RE = /context7-mcp|playwright-mcp|@upstash\/context7|@playwright\/mcp/;

// ---------------------------------------------------------------------------
// Native prerequisites are explicit. Missing prerequisites refuse qualification.
// ---------------------------------------------------------------------------

function checkAvailability() {
  if (!fs.existsSync(CLAUDE_BIN)) {
    return { ok: false, reason: `claude binary not found at ${CLAUDE_BIN}` };
  }
  const installedPath = path.join(REAL_CLAUDE_DIR, 'plugins', 'installed_plugins.json');
  let installed;
  try {
    installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
  } catch {
    return { ok: false, reason: `cannot read/parse ${installedPath}` };
  }
  for (const pluginId of ['context7@claude-plugins-official', 'playwright@claude-plugins-official']) {
    const entries = installed.plugins && installed.plugins[pluginId];
    if (!Array.isArray(entries) || !entries.length || !entries[0].installPath) {
      return { ok: false, reason: `plugin not installed: ${pluginId}` };
    }
  }
  return { ok: true };
}

function findRealInstallPath(pluginId) {
  const installedPath = path.join(REAL_CLAUDE_DIR, 'plugins', 'installed_plugins.json');
  const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
  return installed.plugins[pluginId][0].installPath;
}

// ---------------------------------------------------------------------------
// Fixture construction — mirrors the REAL layout applyPluginOverrides()/
// discoverPluginProvidedServers() expect: <home>/.claude/plugins/**,
// <home>/.claude/settings.json, <home>/.claude.json (top-level, sibling of
// .claude/). `claude` itself is pointed at CLAUDE_CONFIG_DIR=<home>/.claude,
// which needs its OWN .claude.json — copied there after apply (bridge layout,
// per the brief).
// ---------------------------------------------------------------------------

function buildFixture({ versionDirName = 'fixture' } = {}) {
  const fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-census-gate-')));
  const claudeDir = path.join(fixtureRoot, '.claude');
  const cwdDir = path.join(fixtureRoot, 'cwd');
  const pluginsDir = path.join(claudeDir, 'plugins');
  const cacheDir = path.join(pluginsDir, 'cache', 'claude-plugins-official');
  const marketDir = path.join(pluginsDir, 'marketplaces', 'claude-plugins-official');

  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(cwdDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(marketDir, { recursive: true });

  const context7RealPath = findRealInstallPath('context7@claude-plugins-official');
  const playwrightRealPath = findRealInstallPath('playwright@claude-plugins-official');
  const context7Path = path.join(cacheDir, 'context7', versionDirName);
  const playwrightPath = path.join(cacheDir, 'playwright', versionDirName);
  fs.cpSync(context7RealPath, context7Path, { recursive: true, dereference: true });
  fs.cpSync(playwrightRealPath, playwrightPath, { recursive: true, dereference: true });

  // Belt-and-suspenders (mcp-plugin-probe.js's own finding): claude also
  // consults marketplace.json/external_plugins/* for plugin recognition —
  // without this, `claude mcp list` silently treats the plugins as absent
  // ("No MCP servers configured") even with a correct installed_plugins.json,
  // which would make BOTH the positive test's suppression assertion AND the
  // negative control's spawn assertion pass for the wrong reason.
  const realMarketRoot = path.join(REAL_CLAUDE_DIR, 'plugins', 'marketplaces', 'claude-plugins-official');
  fs.mkdirSync(path.join(marketDir, '.claude-plugin'), { recursive: true });
  fs.cpSync(path.join(realMarketRoot, '.claude-plugin', 'marketplace.json'), path.join(marketDir, '.claude-plugin', 'marketplace.json'));
  fs.cpSync(path.join(realMarketRoot, 'external_plugins', 'context7'), path.join(marketDir, 'external_plugins', 'context7'), {
    recursive: true,
    dereference: true,
  });
  fs.cpSync(path.join(realMarketRoot, 'external_plugins', 'playwright'), path.join(marketDir, 'external_plugins', 'playwright'), {
    recursive: true,
    dereference: true,
  });
  fs.writeFileSync(
    path.join(pluginsDir, 'known_marketplaces.json'),
    JSON.stringify({
      'claude-plugins-official': {
        source: { source: 'github', repo: 'anthropics/claude-plugins-official' },
        installLocation: marketDir,
        lastUpdated: new Date().toISOString(),
      },
    })
  );

  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({
      enabledPlugins: {
        'context7@claude-plugins-official': true,
        'playwright@claude-plugins-official': true,
      },
    })
  );

  fs.writeFileSync(
    path.join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'context7@claude-plugins-official': [
          { scope: 'user', installPath: context7Path, version: versionDirName, installedAt: new Date().toISOString(), lastUpdated: new Date().toISOString() },
        ],
        'playwright@claude-plugins-official': [
          { scope: 'user', installPath: playwrightPath, version: versionDirName, installedAt: new Date().toISOString(), lastUpdated: new Date().toISOString() },
        ],
      },
    })
  );

  const cwdRealpath = fs.realpathSync(cwdDir);
  const claudeJson = {
    numStartups: 1,
    installMethod: 'unknown',
    hasCompletedOnboarding: true,
    hasTrustDialogAccepted: true,
    // Deliberately no memda/CTM entry — HARD RULE, never contacted here.
    mcpServers: {},
    projects: {
      [cwdRealpath]: {},
    },
  };
  fs.writeFileSync(path.join(fixtureRoot, '.claude.json'), JSON.stringify(claudeJson, null, 2));

  return { fixtureRoot, claudeDir, cwdDir, cwdRealpath };
}

// Bridge: `claude` reads CLAUDE_CONFIG_DIR/.claude.json; the production
// writer (applyPluginOverrides) writes homeDir/.claude.json. Copy the
// (possibly just-migrated) file into place for the CLI to see.
function bridgeClaudeJson(fixture) {
  fs.copyFileSync(path.join(fixture.fixtureRoot, '.claude.json'), path.join(fixture.claudeDir, '.claude.json'));
}

function removeFixture(fixture) {
  fs.rmSync(fixture.fixtureRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Process evidence collection (identical algorithm to mcp-plugin-probe.js)
// ---------------------------------------------------------------------------

function psSnapshot() {
  const out = execFileSync('ps', ['-axo', 'pid,ppid,command'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return out
    .split('\n')
    .slice(1)
    .map((line) => {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) return null;
      return { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] };
    })
    .filter(Boolean);
}

function descendantsOf(rootPid, snapshot) {
  const byPpid = new Map();
  for (const p of snapshot) {
    if (!byPpid.has(p.ppid)) byPpid.set(p.ppid, []);
    byPpid.get(p.ppid).push(p);
  }
  const out = [];
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of byPpid.get(pid) || []) {
      out.push(child);
      stack.push(child.pid);
    }
  }
  return out;
}

// stopOnMatch ends observation on the first matching descendant, then still
// joins native close. It does not promise a wall-clock completion time or prove
// which transport caused a historical zero. The Node network preload cannot
// establish network confinement for an external native executable.
function censusError(code) {
  return Object.assign(new Error(code), { code });
}

async function runMcpList(env, cwd, {
  timeoutMs = 25000, stopOnMatch = false, claudeBin = CLAUDE_BIN, psSnapshotImpl = psSnapshot,
} = {}) {
  const childEnv = buildSandboxCliEnv({ baseEnv: env, stateDir: cwd });
  await assertClaudeAuthenticated({ env: childEnv, claudeBin });
  const child = spawn(claudeBin, ['mcp', 'list'], {
    env: childEnv, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let closed = false, code = null, signal = null, spawnFailed = false, blocked = false;
  let cleanupFailure = null;
  let stdout = '', stderr = '', timedOut = false;
  const close = new Promise((resolve) => {
    child.once('error', () => { spawnFailed = true; });
    child.once('close', (exitCode, exitSignal) => {
      closed = true; code = exitCode; signal = exitSignal; resolve();
    });
  });
  // The detached group was created by THIS spawn, not selected by name/age.
  // Never unref or destroy pipes to fabricate completion; await native close.
  function stopOwnedGroup() {
    if (closed || !child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) {
      if (error.code !== 'ESRCH') {
        cleanupFailure = Object.assign(censusError('mcp_census_cleanup_failed'), {
          signalCode: ['EPERM', 'EACCES', 'EINVAL'].includes(error.code) ? error.code : 'unknown',
        });
        // The exact ChildProcess handle remains ours; a refused group signal
        // must not throw from a stream callback or abandon native close.
        try { child.kill('SIGKILL'); } catch { /* retained cleanup failure below */ }
      }
    }
  }
  const tripwire = createLoginTripwire({ onTrip() { blocked = true; stopOwnedGroup(); } });
  child.stdout.on('data', (chunk) => { if (!tripwire.feed(chunk)) stdout += chunk; });
  child.stderr.on('data', (chunk) => { if (!tripwire.feed(chunk)) stderr += chunk; });
  const matched = new Set();
  function sweep() {
    let snapshot;
    try { snapshot = psSnapshotImpl(); }
    catch { throw censusError('mcp_census_observation_failed'); }
    for (const descendant of descendantsOf(child.pid, snapshot)) {
      if (STDIO_CHILD_RE.test(descendant.command)) matched.add(descendant.pid);
    }
  }
  let failure = null;
  try {
    await waitFor(() => {
      if (blocked || spawnFailed) return true;
      sweep();
      return closed || (stopOnMatch && matched.size > 0);
    }, { timeoutMs, intervalMs: 200, label: 'native MCP census completion' });
  } catch (error) {
    if (error.code === 'mcp_census_observation_failed') failure = error;
    else timedOut = true;
  } finally {
    stopOwnedGroup();
    await close;
  }
  if (cleanupFailure) throw cleanupFailure;
  if (blocked) throw censusError('sandbox_cli_login_blocked');
  if (spawnFailed) throw censusError('mcp_census_spawn_failed');
  if (failure) throw failure;
  return { stdout, stderr, matchedLines: [...matched], timedOut, code, signal, closed };
}

function buildNativeCensusEnv({ fixtureRoot, claudeDir }, baseEnv = process.env) {
  // A missing HOME is not isolation: native tools can fall back to the real
  // account's home. The sanctioned builder also excludes credential wrappers.
  return buildSandboxCliEnv({
    baseEnv: { ...baseEnv, HOME: fixtureRoot, CLAUDE_CONFIG_DIR: claudeDir },
    stateDir: fixtureRoot,
  });
}

function registerNativeCensusTests(test) {
  test('applyPluginOverrides suppresses the real stdio spawn (positive)', async (t) => {
    const avail = checkAvailability();
    assert.equal(avail.ok, true, 'native qualification prerequisites unavailable');

    const fixture = buildFixture();
    try {
      const result = await applyPluginOverrides({ homeDir: fixture.fixtureRoot, port: GATEWAY_PORT, lockDir: path.join(fixture.fixtureRoot, 'locks') });
      assert.equal(result.skipped.length, 0, 'unexpected skipped plugin override');
      bridgeClaudeJson(fixture);

      const env = buildNativeCensusEnv(fixture);
      const evidence = await runMcpList(env, fixture.cwdDir);

      assert.equal(evidence.timedOut, false, 'incomplete CLI observation is not native proof');
      assert.deepEqual(
        evidence.matchedLines,
        [],
        'expected zero matching stdio descendants'
      );
      assert.equal(/context7:\s*http:\/\/127\.0\.0\.1:1\/mcp\/context7/.test(evidence.stdout), true, 'missing context7 gateway entry');
      assert.equal(/playwright:\s*http:\/\/127\.0\.0\.1:1\/mcp\/playwright/.test(evidence.stdout), true, 'missing playwright gateway entry');
    } finally {
      removeFixture(fixture);
    }
  });

  test('NEGATIVE CONTROL — without applyPluginOverrides the stdio pair spawns', async (t) => {
    const avail = checkAvailability();
    assert.equal(avail.ok, true, 'native qualification prerequisites unavailable');

    const fixture = buildFixture();
    try {
      // Deliberately skip applyPluginOverrides — this is the "gate can detect
      // the failure it guards against" control. If this ever spawns ZERO
      // matching descendants, the gate itself has gone stale (its own
      // staleness failure mode) and needs re-deriving, not loosening.
      bridgeClaudeJson(fixture);

      const env = buildNativeCensusEnv(fixture);
      // The observed spawn is this control's evidence. Observation and native
      // close remain subject to the enclosing test's existing hang guard.
      const evidence = await runMcpList(env, fixture.cwdDir, { stopOnMatch: true, timeoutMs: 15000 });

      assert.ok(
        evidence.matchedLines.length >= 1,
        'negative control expected >=1 matching stdio descendant (context7-mcp/playwright-mcp) — ' +
          'if this is 0, the baseline no longer spawns and the gate is STALE, not passing'
      );
    } finally {
      removeFixture(fixture);
    }
  });

  test('plugin cache version churn does not break suppression', async (t) => {
    const avail = checkAvailability();
    assert.equal(avail.ok, true, 'native qualification prerequisites unavailable');

    // Different-from-real version dirname — nothing in the gate or
    // the production writer may pin the real hash-style version dirname.
    const fixture = buildFixture({ versionDirName: 'fixture-v2' });
    try {
      const result = await applyPluginOverrides({ homeDir: fixture.fixtureRoot, port: GATEWAY_PORT, lockDir: path.join(fixture.fixtureRoot, 'locks') });
      assert.equal(result.skipped.length, 0, 'unexpected skipped plugin override');
      bridgeClaudeJson(fixture);

      const env = buildNativeCensusEnv(fixture);
      const evidence = await runMcpList(env, fixture.cwdDir);

      assert.equal(evidence.timedOut, false, 'incomplete CLI observation is not native proof');
      assert.deepEqual(
        evidence.matchedLines,
        [],
        'expected zero matching stdio descendants under version churn'
      );
      assert.equal(/context7:\s*http:\/\/127\.0\.0\.1:1\/mcp\/context7/.test(evidence.stdout), true, 'missing context7 gateway entry');
      assert.equal(/playwright:\s*http:\/\/127\.0\.0\.1:1\/mcp\/playwright/.test(evidence.stdout), true, 'missing playwright gateway entry');
    } finally {
      removeFixture(fixture);
    }
  });
}

module.exports = { runMcpList, registerNativeCensusTests, buildNativeCensusEnv };

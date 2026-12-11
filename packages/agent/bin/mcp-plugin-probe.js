#!/usr/bin/env node
'use strict';

/**
 * mcp-plugin-probe.js — empirical probe.
 *
 * Question: which mechanism actually suppresses the stdio spawn of the
 * context7/playwright plugin-bundled MCP servers — a user-scope mcpServers
 * name-shadow (P2), or a name-shadow PLUS a disable entry (P3)?
 *
 * Docs are not evidence here (a doc-plausible `--mcp-config '{}'` lever was
 * rejected by the real CLI). This
 * script's OWN first pass also got the "disable" mechanism wrong by trusting
 * the doc-plausible spelling (`settings.json` top-level `disabledMcpServers`)
 * — that key is a complete no-op. The real, binary-string-confirmed mechanism
 * (see `docs/mcp disable` help text embedded in the claude binary) is:
 *   `.claude.json` → `projects[<realpath(cwd)>].disabledMcpServers` →
 *   an array of the *plugin-qualified* server name `plugin:<plugin>:<server>`
 * — keyed by the REALPATH-resolved cwd (macOS /var is a symlink to
 * /private/var; using the unresolved path silently no-ops the whole thing).
 *
 * SAFETY:
 *  - Every filesystem write this script performs is routed through
 *    `assertInsideFixture()` / the `fx*()` helpers below, which throw if the
 *    resolved path is not inside the mkdtemp'd FIXTURE_ROOT. No exceptions.
 *  - Never touches ports 3456/3457 (the real primary CTM/Memda). The
 *    fixture's .claude.json deliberately omits any memda / CTM MCP entry,
 *    and the P2/P3 shadow entries point at 127.0.0.1:1 (a closed port),
 *    never at :3458 or any real endpoint. Detection step below explicitly
 *    checks the real memda entry is ABSENT from fixture-driven `mcp list`
 *    output, as a second-layer confirmation this rule was not violated.
 *  - Real ~/.claude/** and ~/.claude.json are only ever READ (to copy the
 *    two plugins' currently-in-use cache dirs) or invoked as
 *    `claude --version` — never written.
 *  - Any process spawned by this script that is still alive after its
 *    permutation run is only killed if it was observed as a descendant
 *    (by pid, via the ppid chain) of the actual `claude` invocation pid the
 *    script itself launched — never a broad pkill/kill-by-name sweep.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const CLAUDE_BIN = require('../llm/cli-binary').resolveCliBinary('claude') || 'claude';
const REAL_HOME = os.homedir();
const REAL_CLAUDE_DIR = path.join(REAL_HOME, '.claude');
const NODE_BIN_DIR = path.join(REAL_HOME, '.memda', 'notarized-node', 'bin');

const STDIO_CHILD_RE = /context7-mcp|playwright-mcp|@upstash\/context7|@playwright\/mcp/;

// ---------------------------------------------------------------------------
// Fixture safety plumbing
// ---------------------------------------------------------------------------

let FIXTURE_ROOT = null;

function assertInsideFixture(p) {
  if (!FIXTURE_ROOT) throw new Error('FIXTURE_ROOT not initialized yet');
  const resolved = path.resolve(p);
  const base = path.resolve(FIXTURE_ROOT) + path.sep;
  if (resolved !== path.resolve(FIXTURE_ROOT) && !resolved.startsWith(base)) {
    throw new Error(`REFUSED: write path "${resolved}" is outside fixture root "${FIXTURE_ROOT}"`);
  }
  return resolved;
}

function fxMkdirp(p) {
  const safe = assertInsideFixture(p);
  fs.mkdirSync(safe, { recursive: true });
}

function fxWriteFile(p, contents) {
  const safe = assertInsideFixture(p);
  fs.mkdirSync(path.dirname(safe), { recursive: true });
  fs.writeFileSync(safe, contents);
}

function fxCopyDir(src, dest) {
  const safeDest = assertInsideFixture(dest);
  fs.mkdirSync(path.dirname(safeDest), { recursive: true });
  fs.cpSync(src, safeDest, { recursive: true, dereference: true });
}

function fxRemove(p) {
  const safe = assertInsideFixture(p);
  fs.rmSync(safe, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Fixture construction
// ---------------------------------------------------------------------------

/**
 * Which real cache dir is ACTUALLY in use for a plugin, per
 * installed_plugins.json's installPath — as opposed to whichever sibling
 * cache dir happens to exist. This matters: a plugin's MARKETPLACE source
 * may already have migrated upstream to a remote-HTTP
 * `.mcp.json`, while the *installed* cache dir still has the old
 * stdio npx `.mcp.json` (a plugin update is pending, "restart required to
 * apply"). So the stdio pair that matters is this installPath's content, not
 * whatever the marketplace would hand you on a fresh `claude plugin install`.
 */
function findRealInstallPath(pluginId) {
  const installedPath = path.join(REAL_CLAUDE_DIR, 'plugins', 'installed_plugins.json');
  const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
  const entries = installed.plugins && installed.plugins[pluginId];
  if (!entries || !entries.length) throw new Error(`no installed entry for ${pluginId}`);
  return entries[0].installPath;
}

function buildFixture() {
  FIXTURE_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-plugin-probe-')));

  const configDir = path.join(FIXTURE_ROOT, 'config');
  const cwdDir = path.join(FIXTURE_ROOT, 'cwd'); // neutral project dir used for claude invocations
  const pluginsDir = path.join(configDir, 'plugins');
  const cacheDir = path.join(pluginsDir, 'cache', 'claude-plugins-official');
  const marketDir = path.join(pluginsDir, 'marketplaces', 'claude-plugins-official');

  fxMkdirp(configDir);
  fxMkdirp(cwdDir);
  fxMkdirp(pluginsDir);
  fxMkdirp(cacheDir);
  fxMkdirp(marketDir);

  // Copy ONLY the two plugins' currently-in-use cache dirs (real, live
  // fs.readFileSync/fs.cpSync READS from ~/.claude/**, never a write there).
  const context7RealPath = findRealInstallPath('context7@claude-plugins-official');
  const playwrightRealPath = findRealInstallPath('playwright@claude-plugins-official');
  fxCopyDir(context7RealPath, path.join(cacheDir, 'context7', 'fixture'));
  fxCopyDir(playwrightRealPath, path.join(cacheDir, 'playwright', 'fixture'));

  // Copy marketplace metadata too (belt-and-suspenders — some claude builds
  // consult marketplace.json/external_plugins/* alongside installed_plugins.json
  // for display/validation purposes even when not re-fetching).
  const realMarketRoot = path.join(REAL_CLAUDE_DIR, 'plugins', 'marketplaces', 'claude-plugins-official');
  fxCopyDir(
    path.join(realMarketRoot, '.claude-plugin', 'marketplace.json'),
    path.join(marketDir, '.claude-plugin', 'marketplace.json')
  );
  fxCopyDir(path.join(realMarketRoot, 'external_plugins', 'context7'), path.join(marketDir, 'external_plugins', 'context7'));
  fxCopyDir(path.join(realMarketRoot, 'external_plugins', 'playwright'), path.join(marketDir, 'external_plugins', 'playwright'));

  fxWriteFile(
    path.join(pluginsDir, 'known_marketplaces.json'),
    JSON.stringify(
      {
        'claude-plugins-official': {
          source: { source: 'github', repo: 'anthropics/claude-plugins-official' },
          installLocation: marketDir,
          lastUpdated: new Date().toISOString(),
        },
      },
      null,
      2
    )
  );

  // installed_plugins.json — EMPIRICAL FINDING: this file needs a top-level
  // "version": 2 key, or claude silently treats it as "no plugins installed"
  // (this was a first false-negative: it failed until this was
  // discovered). installPath points at the "fixture" copies (the real,
  // currently-stale, stdio-npx content) — NOT at a fresh `claude plugin
  // install`, which would silently pick up context7's already-migrated
  // upstream HTTP definition and defeat the whole point of this probe.
  fxWriteFile(
    path.join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify(
      {
        version: 2,
        plugins: {
          'context7@claude-plugins-official': [
            {
              scope: 'user',
              installPath: path.join(cacheDir, 'context7', 'fixture'),
              version: 'fixture',
              installedAt: new Date().toISOString(),
              lastUpdated: new Date().toISOString(),
            },
          ],
          'playwright@claude-plugins-official': [
            {
              scope: 'user',
              installPath: path.join(cacheDir, 'playwright', 'fixture'),
              version: 'fixture',
              installedAt: new Date().toISOString(),
              lastUpdated: new Date().toISOString(),
            },
          ],
        },
      },
      null,
      2
    )
  );

  return { FIXTURE_ROOT, configDir, cwdDir };
}

/**
 * Rewrite the two mutable fixture files (settings.json, .claude.json) for a
 * given permutation. Everything else in the fixture is left untouched.
 */
function writePermutationConfig({ configDir, cwdDir }, perm) {
  const settings = {
    enabledPlugins: {
      'context7@claude-plugins-official': true,
      'playwright@claude-plugins-official': true,
    },
  };
  fxWriteFile(path.join(configDir, 'settings.json'), JSON.stringify(settings, null, 2));

  const projects = {};
  if (perm.disabledMcpServers) {
    projects[cwdDir] = { disabledMcpServers: perm.disabledMcpServers, mcpServers: {} };
  }

  const claudeJson = {
    numStartups: 1,
    installMethod: 'unknown',
    hasCompletedOnboarding: true,
    hasTrustDialogAccepted: true,
    // Deliberately NO memda / CTM entry, ever — HARD RULE. Detection step
    // below double-checks this by asserting "memda" never appears in output.
    mcpServers: perm.mcpServers || {},
    projects,
  };
  fxWriteFile(path.join(configDir, '.claude.json'), JSON.stringify(claudeJson, null, 2));
}

// ---------------------------------------------------------------------------
// Process evidence collection
// ---------------------------------------------------------------------------

function psSnapshot() {
  const out = execFileSync('ps', ['-axo', 'pid,ppid,command'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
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

/**
 * Runs `claude mcp list` under the given env/cwd, polling `ps` for stdio MCP
 * children the whole time. `claude mcp list` was confirmed to spawn
 * `npx @upstash/context7-mcp` / `npx @playwright/mcp@latest` as real
 * descendants when the plugin servers are NOT suppressed — so it is
 * sufficient evidence of "attempts MCP server startup" without ever calling
 * the model.
 */
function runMcpList(env, cwd, { timeoutMs = 25000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(CLAUDE_BIN, ['mcp', 'list'], {
      env,
      cwd, // must be the SAME path (post-realpath) used as the projects[] key
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));

    const matchedLines = new Map(); // pid -> command line
    const allObservedDescendantPids = new Set();

    const sweep = () => {
      try {
        const snap = psSnapshot();
        const descendants = descendantsOf(child.pid, snap);
        for (const d of descendants) {
          allObservedDescendantPids.add(d.pid);
          if (STDIO_CHILD_RE.test(d.command)) {
            matchedLines.set(d.pid, `${d.pid} ${d.ppid} ${d.command}`);
          }
        }
      } catch {
        /* expected: ps can fail mid-poll; next 400ms tick retries */
      }
    };

    const pollInterval = setInterval(sweep, 400);

    const finish = (timedOut) => {
      clearInterval(pollInterval);
      sweep();
      // Cleanup: kill only pids we ourselves observed as descendants of
      // THIS claude invocation's pid, and only if still alive.
      for (const pid of allObservedDescendantPids) {
        try {
          process.kill(pid, 0); // alive check
          process.kill(pid, 'SIGTERM');
        } catch {
          /* expected: pid already exited between alive-check and signal */
        }
      }
      if (!child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          /* expected: pid already exited between alive-check and signal */
        }
      }
      resolve({
        stdout,
        stderr,
        matchedLines: [...matchedLines.values()],
        allObservedDescendantPids: [...allObservedDescendantPids],
        timedOut,
      });
    };

    const timer = setTimeout(() => finish(true), timeoutMs);
    child.on('exit', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

function buildEnv(configDir) {
  const env = { ...process.env };
  env.PATH = `${NODE_BIN_DIR}:${env.PATH}`;
  env.CLAUDE_CONFIG_DIR = configDir;
  delete env.HOME; // proven unnecessary below by detectHonoredEnvVar(); real $HOME left untouched
  return env;
}

/**
 * Confirms CLAUDE_CONFIG_DIR alone (no HOME override) is honored, by two
 * independent signals:
 *  1. the real user-scope "memda" MCP entry (http://localhost:3457/mcp,
 *     from the REAL ~/.claude.json) must be ABSENT from `mcp list` output —
 *     this doubles as a live assertion that this run never touched
 *     ports 3456/3457.
 *  2. the fixture's own P1-shaped enabledPlugins must be visible (context7 /
 *     playwright resolving under the "plugin:" namespace).
 * If CLAUDE_CONFIG_DIR were ignored, claude would fall back to the REAL
 * ~/.claude.json and (1) would fail (memda would show up) while the plugin
 * set would be the real ~25-plugin set, not just these two.
 */
async function detectHonoredEnvVar(fixture) {
  writePermutationConfig(fixture, { name: 'detect' });
  const env = buildEnv(fixture.configDir);
  const evidence = await runMcpList(env, fixture.cwdDir, { timeoutMs: 20000 });
  const touchedRealMemda = /memda:\s*http:\/\/localhost:3457/.test(evidence.stdout);
  const sawFixturePlugins = /plugin:context7:context7/.test(evidence.stdout) && /plugin:playwright:playwright/.test(evidence.stdout);
  return {
    configDirHonored: !touchedRealMemda && sawFixturePlugins,
    touchedRealMemda,
    sawFixturePlugins,
    rawExcerpt: evidence.stdout.slice(0, 800),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const PERMUTATIONS = [
  {
    key: 'P1',
    name: 'baseline',
    mcpServers: {},
    disabledMcpServers: undefined,
    expect: 'stdio pair SPAWNS',
  },
  {
    key: 'P2',
    name: 'name-shadow',
    mcpServers: {
      context7: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
      playwright: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
    },
    disabledMcpServers: undefined,
    expect: 'stdio pair suppressed IF name-shadow alone works',
  },
  {
    key: 'P3',
    name: 'disable+shadow',
    mcpServers: {
      context7: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
      playwright: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
    },
    // Plugin-qualified names, keyed by projects[realpath(cwd)] in .claude.json
    // — the empirically-verified location/spelling (see file header).
    disabledMcpServers: ['plugin:context7:context7', 'plugin:playwright:playwright'],
    expect: 'stdio pair suppressed',
  },
];

async function main() {
  console.log(`[probe] pwd=${process.cwd()}`);
  const claudeVersion = execFileSync(CLAUDE_BIN, ['--version'], { encoding: 'utf8' }).trim();
  console.log(`[probe] claude --version => ${claudeVersion}`);
  console.log('[probe] NOTE: --version is recorded for the report only, never used as evidence a config was accepted.');

  const fixture = buildFixture();
  console.log(`[probe] fixture root: ${fixture.FIXTURE_ROOT}`);
  console.log(`[probe] CLAUDE_CONFIG_DIR: ${fixture.configDir}`);
  console.log(`[probe] neutral cwd (also the projects[] key): ${fixture.cwdDir}`);

  console.log('[probe] confirming CLAUDE_CONFIG_DIR is honored (and that the real memda:3457 entry is never touched)...');
  const detection = await detectHonoredEnvVar(fixture);
  console.log('[probe] detection result:', detection);
  if (detection.touchedRealMemda) {
    console.error('[probe] FATAL: fixture run observed the real memda:3457 entry — aborting, this must never happen.');
    fxRemove(fixture.FIXTURE_ROOT);
    process.exitCode = 1;
    return;
  }

  const env = buildEnv(fixture.configDir);

  const results = [];
  for (const perm of PERMUTATIONS) {
    writePermutationConfig(fixture, perm);
    console.log(`\n[probe] === ${perm.key} (${perm.name}) === expect: ${perm.expect}`);
    const evidence = await runMcpList(env, fixture.cwdDir);
    const verdict = {
      permutation: perm.key,
      name: perm.name,
      stdioChildren: evidence.matchedLines,
      mechanismSuppressesSpawn: evidence.matchedLines.length === 0,
      cliOutputExcerpt: evidence.stdout.slice(0, 1500),
      stderrExcerpt: evidence.stderr.slice(0, 500),
      timedOut: evidence.timedOut,
    };
    results.push(verdict);
    console.log(`[probe] ${perm.key} stdioChildren:`, verdict.stdioChildren);
    console.log(`[probe] ${perm.key} mechanismSuppressesSpawn: ${verdict.mechanismSuppressesSpawn}`);
    console.log(`[probe] ${perm.key} cliOutput:\n${verdict.cliOutputExcerpt}`);
  }

  if (process.env.PROBE_KEEP_FIXTURE === '1') {
    console.log(`[probe] PROBE_KEEP_FIXTURE=1 set — leaving fixture at ${fixture.FIXTURE_ROOT}`);
  } else {
    fxRemove(fixture.FIXTURE_ROOT);
  }

  console.log('\n[probe] ===== VERDICT BLOCK =====');
  for (const r of results) console.log(JSON.stringify(r, null, 2));

  const p1 = results.find((r) => r.permutation === 'P1');
  const p2 = results.find((r) => r.permutation === 'P2');
  const p3 = results.find((r) => r.permutation === 'P3');

  console.log('\n[probe] ===== SUMMARY =====');
  const ac0a = p1 && !p1.mechanismSuppressesSpawn;
  console.log(`(P1 reproduces stdio pair): ${ac0a ? 'PASS' : 'FAIL'}`);
  console.log(`P2 (name-shadow alone) suppresses: ${p2 && p2.mechanismSuppressesSpawn}`);
  console.log(`P3 (disable+shadow, correct key/location) suppresses: ${p3 && p3.mechanismSuppressesSpawn}`);

  let winner = 'INCONCLUSIVE';
  if (ac0a) {
    if (p2 && p2.mechanismSuppressesSpawn) winner = 'name-shadow';
    else if (p3 && p3.mechanismSuppressesSpawn) winner = 'disable+shadow';
  }
  console.log(`WINNING MECHANISM: ${winner}`);
  console.log(
    'NOTE: if winner is disable+shadow, the *documented* key/location ' +
      '("disabledMcpServers" in settings.json) is a no-op in this claude ' +
      'build. The working key is .claude.json -> projects[realpath(cwd)].disabledMcpServers, ' +
      'with plugin-qualified server names "plugin:<plugin>:<server>".'
  );
}

main().catch((err) => {
  console.error('[probe] FATAL:', err);
  if (FIXTURE_ROOT) {
    try {
      fxRemove(FIXTURE_ROOT);
    } catch {
      /* expected: fixture cleanup is best-effort on the fatal path; tmpdir reaps leftovers */
    }
  }
  process.exitCode = 1;
});

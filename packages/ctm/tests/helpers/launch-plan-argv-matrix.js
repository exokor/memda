'use strict';

//
// The golden-argv harness. It builds a hermetic fake HOME (fake agent binaries, a codex
// config.toml with two MCP servers), runs a fixed matrix of launch specs through the REAL
// launch-plan worker pool, and returns the resulting `cmd`/`args` with the temp root
// substituted out so two runs on two different machines produce identical text.
//
// Both the committed golden fixture (tests/fixtures/launch-plan-golden-argv.json, generated
// from the pre-change build) and the live assertion in tests/launch-plan-mcp-profile.test.js
// run through this one function, so the comparison is argv-vs-argv and nothing else.
//
// Deliberately does NOT call the pool with `maintenanceOnly: true` first: that path runs
// ensureMemdaMcpForAgentSession(), which WRITES the user's global codex config. Planning a
// launch must never write config, and this harness is also the instrument that
// proves it — see the snapshot assertions in the test file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODEX_CONFIG = `
[mcp_servers.memda]
command = "node"

[mcp_servers."codebase memory"]
url = "http://localhost:3000"
`;

// buildClaudeMcpArgs('core', ...) reads
// this file to find CORE_MCP_SERVERS ('memda', 'codebase-memory-mcp') definitions -- without
// it 'core' would have nothing to select and degenerate to the same argv as 'none'. Only the
// two core names plus one non-core name (sample-mcp), so a test can assert the profile actually
// narrows the set rather than passing vacuously.
const CLAUDE_JSON = {
  mcpServers: {
    'memda': { command: 'node', args: ['memda.js'] },
    'codebase-memory-mcp': { command: 'node', args: ['codebase-memory.js'] },
    'sample-mcp': { command: 'node', args: ['sample-mcp.js'] },
  },
};

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-golden-argv-'));
  for (const name of ['claude', 'codex', 'cursor-agent']) {
    const file = path.join(root, name);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }
  fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(root, '.codex', 'config.toml'), CODEX_CONFIG);
  fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify(CLAUDE_JSON));
  return root;
}

// Every case is named so a diff against the fixture says WHICH launch shape moved.
// `extra` carries only fields the pre-change worker already understood, so the fixture can be
// generated from that build without modification.
function specMatrix(root) {
  const base = {
    cwd: root,
    env: { HOME: root, PATH: root },
    homeDir: root,
    cliCacheFile: path.join(root, 'agent-cli-cache.json'),
    codexHome: path.join(root, '.codex'),
    memdaPort: 4863,
    skipProjectConfig: true,
  };
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  return [
    { name: 'claude-cold', spec: { ...base, cmd: claude, args: ['--model', 'sonnet'] } },
    { name: 'claude-resume', spec: { ...base, cmd: claude, args: ['--resume', 'abc123'] } },
    { name: 'codex-cold', spec: { ...base, cmd: codex, args: [] } },
    { name: 'codex-resume', spec: { ...base, cmd: codex, args: ['resume', 'rollout-1'] } },
    { name: 'shell', spec: { ...base, cmd: '/bin/sh', args: ['-l'] } },
    { name: 'cursor-cold', spec: { ...base, cmd: path.join(root, 'cursor-agent'), args: ['--foo'] } },
    // The dev-instance wake experiment, which the fix must preserve exactly: 'mcp-free' still
    // rewrites, 'normal' still does not.
    {
      name: 'claude-dev-mcp-free',
      spec: { ...base, cmd: claude, args: ['--resume', 'abc'], devInstance: true, wakeExperimentArm: 'mcp-free' },
    },
    {
      name: 'codex-dev-mcp-free',
      spec: { ...base, cmd: codex, args: ['resume', 'abc'], devInstance: true, wakeExperimentArm: 'mcp-free' },
    },
    {
      name: 'claude-dev-normal',
      spec: { ...base, cmd: claude, args: ['--resume', 'abc'], devInstance: true, wakeExperimentArm: 'normal' },
    },
    // The arm is dev-gated today; a non-dev instance asking for 'mcp-free' must still be
    // ignored, or the fix would have widened the dev experiment into production by accident.
    {
      name: 'claude-nondev-mcp-free-arm',
      spec: { ...base, cmd: claude, args: ['--resume', 'abc'], devInstance: false, wakeExperimentArm: 'mcp-free' },
    },
  ];
}

function normalize(value, root) {
  return String(value).split(root).join('<ROOT>');
}

// `poolFactory` lets the fixture generator point at a pre-change copy of lib/ while the test
// uses the current tree. Returns { [caseName]: { cmd, args } } — argv and nothing else,
// because argv is the entire claim.
//
// `mcpProfile`, when given, is applied to every case EXCEPT the two that pin the
// wake-experiment's 'mcp-free' arm (claude-dev-mcp-free, codex-dev-mcp-free) -- those already
// resolve 'none' through devInstance:true + wakeExperimentArm:'mcp-free', which the test requires
// to stay exactly as it was; a session-setting override would beat (and so silently change)
// that resolution. Every other case (including claude-dev-normal / claude-nondev-mcp-free-arm,
// which carry `devInstance` but do NOT actually trigger the wake-experiment branch) has no
// resolution of its own to protect, so the override applies normally.
async function collectArgv({ poolFactory, root, mcpProfile } = {}) {
  const pool = poolFactory();
  const out = {};
  try {
    for (const { name, spec } of specMatrix(root)) {
      const isWakeMcpFreeCase = spec.devInstance === true && spec.wakeExperimentArm === 'mcp-free';
      const finalSpec = (mcpProfile && !isWakeMcpFreeCase)
        ? { ...spec, mcpProfile }
        : spec;
      // eslint-disable-next-line no-await-in-loop -- one worker, deterministic order
      const plan = await pool.prepare({ sessionId: name, generation: 1, ...finalSpec });
      out[name] = {
        cmd: normalize(plan.cmd, root),
        args: plan.args.map(arg => normalize(arg, root)),
      };
    }
  } finally {
    await pool.close();
  }
  return out;
}

// The Codex
// LEAD argv a codex launch carries BEFORE its own args — the 250k auto-compact cap, the lead
// tool-namespace pairs, the project-trust flag, then the resolved core profile's disable flags and
// the lead's two `ctm-chrome` `-c` keys. Lives here (and not in the test that asserts it) because
// tests-integration/launch-plan-resume-target.test.js is a size-frozen file: its expectation moves
// out whole rather than being compacted in place.
function codexLeadPrefixArgs(dir, sessionId = '') {
  const codexLaunchHealth = require('../../lib/codex-launch-health');
  const mountMod = require('../../lib/chrome-door/mount');
  const { chromeTokenStore } = require('../../lib/chrome-door/tokens');
  const chromeMount = sessionId ? mountMod.buildChromeMount({ tokenPath: chromeTokenStore().pathFor(sessionId) }) : null;
  return [
    '-c', 'model_auto_compact_token_limit=250000', // Codex 250k cap (launch-plan-worker.js#applyCodexCompactCap)
    ...codexLaunchHealth.CODEX_LEAD_DIRECT_TOOL_ARGS, '-c', 'features.code_mode.excluded_tool_namespaces=["mcp__codex_tui"]',
    '-c', 'check_for_update_on_startup=false',
    '-c', codexLaunchHealth._internals.codexProjectTrustConfigArg(dir),
    ...mountMod.codexChromeArgs(chromeMount),
  ];
}

module.exports = { makeRoot, specMatrix, collectArgv, CODEX_CONFIG, codexLeadPrefixArgs };

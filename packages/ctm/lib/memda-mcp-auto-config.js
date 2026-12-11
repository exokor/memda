'use strict';

const path = require('path');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

let lastEnsureAt = 0;
let ownershipRefusalLogged = false;

function isMcpAutoConfigDisabled(env = process.env) {
  return getMcpAutoConfigSkipReason(env) === 'disabled';
}

function isMcpCapableAgentCommand(cmd) {
  const base = path.basename(String(cmd || '')).toLowerCase();
  return base === 'claude' || base === 'codex';
}

// Deliberately the RELATIVE sibling of THIS code root (lint/cross-package-requires.allow.json):
// mcp-integration registers the memda MCP script next to ITS OWN file into the user's global agent
// configs, so a package-name lookup that walked up to an enclosing checkout (no agent in this root)
// would register THAT tree's MCP server.
function loadMcpIntegration() {
  return require('../../agent/lib/mcp-integration');
}

// Same own-root rule as loadMcpIntegration: the ownership decision must be THIS code root's.
function loadMcpClientOwnership() {
  return require('../../agent/lib/mcp-client-ownership');
}

function getMcpAutoConfigSkipReason(env = process.env) {
  try {
    const { getMcpAutoConfigSkipReason: getReason } = loadMcpIntegration();
    if (typeof getReason === 'function') return getReason(env);
  } catch (e) {
    if (env.MEMDA_MCP_AUTO_CONFIG_DEBUG === '1') {
      console.warn('[memda-mcp-auto-config] failed to load Memda MCP integration:', e.message);
    }
  }
  const value = String(env.MEMDA_MCP_AUTO_CONFIG || '').trim().toLowerCase();
  if (value === '0' || value === 'false' || value === 'no' || value === 'off') return 'disabled';
  // Fallback mirror of the memda lib's transient-instance guard: a test-run
  // process must never rewrite the user's real global configs even when the
  // memda lib failed to load.
  if (env.NODE_TEST_CONTEXT && value !== '1' && value !== 'true' && value !== 'yes' && value !== 'on' && value !== 'force') {
    return 'transient_instance';
  }
  return '';
}

// The entry
// an OpenCode LEAD's inline runtime config needs for the Memda MCP server.
//
// This is deliberately NOT the global client-config writer below: CTM is forbidden to write anything
// under ~/.config/opencode, and OpenCode's inline `OPENCODE_CONFIG_CONTENT` is a per-process carrier,
// so there is no file to write and no lock to take. The caller (session-create/provider-process.js)
// merges the returned entry into that inline document for THIS launch only.
//
// Only an explicit OPT-OUT (`getMcpAutoConfigSkipReason(env) === 'disabled'`) suppresses the entry.
// A `transient_instance` (test/dev) does NOT: an inline value writes no file, so suppressing it would
// only make the test/dev instance -- the one this feature is verified on -- unable to see its own
// MCP server. The command is the canonical stdio-proxy tuple from Memda's own mcp-integration
// (resolved real node + memda-mcp-stdio.js); CTM never hand-builds the path.
//
// NEVER throws: a module that fails to load or a config generator that refuses leaves the launch
// exactly as it was (null), and the failure is REPORTED to stderr ONCE per process.
let _opencodeMemdaMcpEntryReported = false;
function _reportOpencodeMemdaMcpEntryFailure(detail) {
  if (_opencodeMemdaMcpEntryReported) return;
  _opencodeMemdaMcpEntryReported = true;
  process.stderr.write('[memda-mcp-auto-config] OpenCode Memda MCP entry unavailable: ' + detail + '\n');
}

function opencodeMemdaMcpEntry(env = process.env) {
  if (getMcpAutoConfigSkipReason(env) === 'disabled') return null;
  let integration;
  try {
    integration = loadMcpIntegration();
  } catch (err) {
    _reportOpencodeMemdaMcpEntryFailure(String((err && err.message) || err).slice(0, 200));
    return null;
  }
  if (!integration || typeof integration.memdaMcpStdioConfig !== 'function') {
    _reportOpencodeMemdaMcpEntryFailure('memdaMcpStdioConfig is not exported by memda/lib/mcp-integration');
    return null;
  }
  let config;
  try {
    config = integration.memdaMcpStdioConfig();
  } catch (err) {
    _reportOpencodeMemdaMcpEntryFailure(String((err && err.message) || err).slice(0, 200));
    return null;
  }
  const command = config && config.command;
  if (typeof command !== 'string' || !command) {
    _reportOpencodeMemdaMcpEntryFailure('memdaMcpStdioConfig returned no command');
    return null;
  }
  return { command, args: Array.isArray(config.args) ? config.args : [] };
}

// The READ-ONLY counterpart
// of the auto-config writer above — "is the Memda MCP entry for this agent exactly configured?" —
// used as the managed-skill installer's gate on a box (the installer only CREATES a managed copy
// where Memda MCP is configured, so a box without it is never given a skill whose text needs it).
//
// It is deliberately the DETECTOR (packages/agent/lib/mcp-integration.js's `detectMcpIntegrations`), never
// `ensureMcpIntegrations`: presence is a read, and a read has no business rewriting a user's config.
// This module already owns the lazy loader (`loadMcpIntegration`), so the tool-name mapping is the
// only new knowledge — and it is the SAME map create-memda uses (packages/installer/bin/create-memda.js:596),
// where the write path's `already_configured` is this read path's `configured`.
const SKILL_MCP_TOOL = Object.freeze({ claude: 'Claude Code User', codex: 'Codex' });

// The dsh copy lane's gate lives in its own module (lib/dsh-skill-gate.js) so the managed-skill
// installer can read it without loading this module's Memda MCP integration stack — that edge put
// ~45 files into db.js's forward closure (tools/test-reach-lint.js). Re-exported below unchanged.
const { DSH_AGENT, isDshInstalledOnHost, dshDefaultProfileMountsMemda, isDshSkillGateOpen } = require('./dsh-skill-gate');

/**
 * Read-only "is `agent`'s Memda MCP entry exactly configured?".
 *
 * NEVER throws: a module that fails to load, a detector that throws, or an unknown agent all answer
 * `false` (an unknown agent is not an error — it simply has no managed install). A fault is passed to
 * `report` when one is given; a throwing `report` is swallowed so the caller still gets its `false`.
 *
 * `dsh` answers from `isDshSkillGateOpen` instead of the config detector (it has no config file
 * to read, and the detector is never consulted for it).
 *
 * @param {'claude'|'codex'|'dsh'} agent
 * @param {{ memdaPort?: number, homeDir?: string, report?: (err: Error) => void,
 *           loadIntegration?: () => { detectMcpIntegrations: Function }, env?: object,
 *           isDshInstalled?: (opts: { env: object }) => boolean }} [opts]
 *   `loadIntegration` is injectable for tests (default: this module's own lazy loader); `env` and
 *   `isDshInstalled` are the dsh half.
 * @returns {boolean}
 */
function isMemdaMcpConfiguredFor(agent, {
  memdaPort, homeDir, report, loadIntegration = loadMcpIntegration, env = process.env,
  isDshInstalled = isDshInstalledOnHost,
} = {}) {
  if (agent === DSH_AGENT) return isDshSkillGateOpen({ env, isInstalled: isDshInstalled });
  const tool = SKILL_MCP_TOOL[agent];
  if (typeof tool !== 'string') return false; // an unknown agent has no managed install (no fault to report)
  try {
    const integration = loadIntegration();
    if (!integration || typeof integration.detectMcpIntegrations !== 'function') return false;
    const rows = integration.detectMcpIntegrations(memdaPort, homeDir ? { homeDir } : {});
    return Array.isArray(rows) && rows.some(
      (row) => row && row.kind === 'mcp_config' && row.tool === tool && row.status === 'configured',
    );
  } catch (err) {
    if (typeof report === 'function') {
      try {
        report(err);
      } catch {
        /* expected: the report sink is best-effort telemetry; its own failure must not become the answer */
      }
    }
    return false;
  }
}

async function ensureMemdaMcpForAgentSession({
  cmd,
  memdaPort,
  homeDir,
  env = process.env,
  logger = console,
  now = Date.now(),
  minIntervalMs = 30000,
} = {}) {
  if (!isMcpCapableAgentCommand(cmd)) return { skipped: 'not_mcp_capable_agent' };
  const skipReason = getMcpAutoConfigSkipReason(env);
  if (skipReason) return { skipped: skipReason };
  if (lastEnsureAt && now - lastEnsureAt < minIntervalMs) return { skipped: 'throttled' };
  lastEnsureAt = now;

  let failureMessage = (err) => err.message;
  try {
    // One owner per HOME (the same decision Memda's boot uses): a CTM whose Memda does not own this
    // user's `memda` client registrations must not write agent instructions, plugin routing or its
    // own bridge into the shared client configs.
    const { memdaMcpUrl } = loadMcpIntegration();
    const ownership = loadMcpClientOwnership().getMcpClientOwnership({
      homeDir: homeDir || env.HOME || homeDirectory(),
      ownHttpUrl: memdaMcpUrl(memdaPort),
      log: () => {},
    });
    if (!ownership.owner) {
      if (!ownershipRefusalLogged) {
        ownershipRefusalLogged = true;
        logger.log(`[ctm] Memda MCP auto-config skipped: another instance owns this user's MCP client registrations (${ownership.conflictPath})`);
      }
      return { skipped: 'not_owner' };
    }
    // ensureMcpIntegrations is async — it holds the SAME
    // client-config lock (memda/lib/client-config-lock.js) that Memda's own
    // boot-time writer uses, because this call reaches straight into
    // packages/agent/lib/mcp-integration.js's exported function (see
    // loadMcpIntegration() above) rather than re-implementing the write path.
    // A single shared module means a single lock protects both processes —
    // no separate lock protocol needed here.
    const { ensureMcpIntegrations, ensureFailureMessage } = loadMcpIntegration();
    failureMessage = ensureFailureMessage;
    const results = await ensureMcpIntegrations(memdaPort, { homeDir: homeDir || env.HOME || homeDirectory() });
    const changed = results.filter(r => r.kind === 'mcp_config' && (r.action === 'added' || r.action === 'updated'));
    const instructionChanged = results.filter(r => r.kind === 'agent_instructions' && (r.action === 'added' || r.action === 'updated'));
    const errors = results.filter(r => r.action === 'error');
    if (changed.length) {
      logger.log(`[ctm] Auto-configured Memda MCP for ${changed.length} AI tool(s) before agent launch`);
    }
    if (instructionChanged.length) {
      logger.log(`[ctm] Updated Memda memory-routing instructions for ${instructionChanged.length} AI agent(s) before launch`);
    }
    if (errors.length) {
      logger.warn(`[ctm] Memda MCP auto-config skipped ${errors.length} invalid config file(s): ${errors.map(r => r.tool).join(', ')}`);
    }
    return { results, changed: changed.length, instructionChanged: instructionChanged.length, errors: errors.length };
  } catch (err) {
    logger.warn(`[ctm] Memda MCP auto-config failed: ${failureMessage(err)}`);
    return { error: err.message };
  }
}

function _resetMemdaMcpAutoConfigState() {
  lastEnsureAt = 0;
  ownershipRefusalLogged = false;
}

module.exports = {
  ensureMemdaMcpForAgentSession,
  opencodeMemdaMcpEntry,
  // The read-only predicate the box's managed-skill step passes to the installer.
  isMemdaMcpConfiguredFor,
  // The dsh copy lane's gate and its two halves.
  isDshSkillGateOpen,
  isDshInstalledOnHost,
  dshDefaultProfileMountsMemda,
  getMcpAutoConfigSkipReason,
  isMcpAutoConfigDisabled,
  isMcpCapableAgentCommand,
  _resetMemdaMcpAutoConfigState,
};

'use strict';
const { execFileSync } = require('child_process');
// The platform seam's PATH lookup replaces the spawned `which`.
const { where: whereOnPath } = require('@memda/shared/platform/shell.js');
let _recoveryLogger;
try { _recoveryLogger = require('../lib/recovery-logger'); } catch { _recoveryLogger = null; }

/**
 * Validate a skill's `requires` field before execution.
 * Checks: bins (command availability), env (environment variables), mcp (MCP server configs).
 * Returns { valid: boolean, missing: [{ type, name, suggestion }] }
 */
function validateSkillRequirements(skill, dependencies = {}) {
  const requires = skill.requires || {};
  const missing = [];
  const commandExists = dependencies.commandExists || ((bin) => {
    try {
      return !!whereOnPath(bin);
    } catch {
      return false;
    }
  });
  const env = dependencies.env || process.env;

  // Check required binaries
  if (requires.bins) {
    const bins = Array.isArray(requires.bins) ? requires.bins : [requires.bins];
    for (const bin of bins) {
      if (!commandExists(bin)) {
        missing.push({ type: 'bin', name: bin, suggestion: `Install ${bin} or add it to PATH` });
      }
    }
  }

  // Check required environment variables
  if (requires.env) {
    const envVars = Array.isArray(requires.env) ? requires.env : [requires.env];
    for (const envVar of envVars) {
      if (!env[envVar]) {
        missing.push({ type: 'env', name: envVar, suggestion: `Set ${envVar} in .env or environment` });
      }
    }
  }

  // Check required MCP servers
  if (requires.mcp) {
    const mcpServers = Array.isArray(requires.mcp) ? requires.mcp : [requires.mcp];
    const availableMcp = getAvailableMcpServers(dependencies.loadMcpConfigs);
    for (const server of mcpServers) {
      if (!mcpRequirementSatisfied(server, availableMcp)) {
        missing.push({ type: 'mcp', name: server, suggestion: `Configure MCP server "${server}" in Claude Code settings` });
      }
    }
  }

  return { valid: missing.length === 0, missing };
}

function applyDetectedRequirementsAtInstall(row, skill, dependencies = {}) {
  const requires = skill?.requires || {};
  const gated = ['bins', 'env', 'mcp'].some(key => {
    const value = requires[key];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
  if (!gated || skill?.enabled === false) return row;
  return {
    ...row,
    enabled: validateSkillRequirements(skill, dependencies).valid ? 1 : 0,
  };
}

/**
 * Get configured MCP server names from the same provider-native loader used
 * by execution. Keeping discovery in one place prevents preflight from
 * drifting to obsolete config paths.
 */
function getAvailableMcpServers(loadConfigs) {
  try {
    const readConfigs = loadConfigs || require('./mcp-client').loadMcpConfigs;
    return new Set(Object.keys(readConfigs() || {}));
  } catch {}
  return new Set();
}

function mcpRequirementSatisfied(required, available) {
  const name = String(required || '').trim().toLowerCase();
  if (!name) return true;
  for (const configured of available || []) {
    const candidate = String(configured || '').trim().toLowerCase();
    if (
      candidate === name
      || candidate.startsWith(`${name}_`)
      || candidate.startsWith(`${name}-`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Runtime tool degradation check.
 *
 * Borrowed concept from OpenClaw's exec-runtime fallback (pty fallback,
 * systemd-unavailable detection). Memda's adaptation: when a skill is
 * about to invoke a binary that DID pass preflight but might have
 * disappeared mid-run (PATH change, brew uninstall, package manager
 * cleanup), check ONE more time at the actual call site and degrade
 * gracefully instead of crashing.
 *
 * Returns { ok: boolean, missing?: string, suggestion?: string }.
 *
 * Logs via recovery-logger so disappeared-mid-run can be diagnosed
 * without console.log spelunking.
 */
function checkBinAvailable(binName, opts = {}) {
  if (!binName || typeof binName !== 'string') {
    return { ok: false, missing: '<empty>', suggestion: 'binName is required' };
  }
  let found = false;
  try {
    found = !!whereOnPath(binName);
  } catch {
    /* expected: an unreadable PATH is "missing at runtime", handled below */
  }
  if (found) return { ok: true };
  const result = {
    ok: false,
    missing: binName,
    suggestion: `Binary "${binName}" not on PATH at call time. Was it preflight-validated then removed/uninstalled?`,
  };
  if (_recoveryLogger) {
    try {
      _recoveryLogger.warn('tool-degradation', 'binary_missing_at_runtime', {
        skill: opts.skill || null,
        details: {
          bin: binName,
          context: opts.context || 'unspecified',
        },
      });
    } catch {}
  }
  return result;
}

/**
 * Run a binary with graceful degradation. Combines availability check +
 * exec into one helper that callers can use as a drop-in replacement
 * for execFileSync where appropriate.
 *
 * Returns { ok, stdout?, stderr?, status?, missing?, error? }.
 *
 * On binary-missing: returns ok=false WITHOUT throwing. Caller decides
 * whether to surface a service alert, skip the operation, or fall back
 * to a different tool.
 *
 * On exec failure (non-zero exit): returns ok=false with stderr/status
 * set; caller can decide how to react.
 */
function runWithDegradation(binName, args = [], opts = {}) {
  const check = checkBinAvailable(binName, opts);
  if (!check.ok) {
    return Object.assign({ ok: false }, check);
  }
  try {
    const stdout = execFileSync(binName, args, {
      encoding: opts.encoding || 'utf8',
      stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeout || 30_000,
      env: opts.env || process.env,
    });
    return { ok: true, stdout };
  } catch (err) {
    if (_recoveryLogger) {
      try {
        _recoveryLogger.warn('tool-degradation', 'binary_exec_failure', {
          skill: opts.skill || null,
          details: {
            bin: binName,
            args: args.slice(0, 10),
            status: err.status,
            stderr: (err.stderr || '').toString().slice(0, 500),
            error: (err.message || '').slice(0, 200),
            context: opts.context || 'unspecified',
          },
        });
      } catch {}
    }
    return {
      ok: false,
      missing: null,
      error: err.message,
      status: err.status,
      stderr: err.stderr ? err.stderr.toString() : null,
    };
  }
}

module.exports = {
  validateSkillRequirements,
  applyDetectedRequirementsAtInstall,
  getAvailableMcpServers,
  mcpRequirementSatisfied,
  checkBinAvailable,
  runWithDegradation,
};

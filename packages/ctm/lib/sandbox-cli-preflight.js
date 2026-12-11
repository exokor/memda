'use strict';

// A real `claude` may run sandboxed only if it is ALREADY logged in. `claude auth
// status --json` runs under the sandbox env with stdin ignored and a bounded timeout;
// anything but loggedIn === true refuses the run. No code path here may create
// credentials -- a missing credential is the correct, fail-closed outcome.
//
// Measured output shape:
//   {"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty",...}
//
// The 20 s default is a hang ceiling so a stalled CLI cannot block a launch; it is not
// a latency expectation (the call's latency was not measured).

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { SHIM_DIR } = require('@memda/shared/sandbox-cli-env');

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_BUFFER_BYTES = 1024 * 1024;

class SandboxCliUnauthenticatedError extends Error {
  constructor(message, { reason = 'unauthenticated', claudeBin = null, status = null, signal = null } = {}) {
    super(message);
    this.name = 'SandboxCliUnauthenticatedError';
    this.code = 'sandbox_cli_unauthenticated';
    this.reason = reason;
    this.claudeBin = claudeBin;
    this.status = status;
    this.signal = signal;
  }
}

/** First executable `claude` on env.PATH -- never the sandbox shim dir (gh/open/xdg-open only). */
function findClaudeOnPath(env) {
  const dirs = String(env?.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (path.resolve(dir) === SHIM_DIR) continue;
    const candidate = path.join(dir, 'claude');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // expected: no executable claude in this PATH entry; keep looking
    }
  }
  return null;
}

/**
 * Runs `<claudeBin> auth status --json` with { env, stdio: ['ignore','pipe','pipe'], timeout }.
 * Resolves { loggedIn: true, authMethod } only when JSON.parse(stdout).loggedIn === true.
 * Throws SandboxCliUnauthenticatedError on non-JSON, loggedIn !== true, non-zero exit, or timeout.
 */
async function assertClaudeAuthenticated({ env, claudeBin, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const childEnv = env || process.env;
  const bin = claudeBin || findClaudeOnPath(childEnv);
  if (!bin) {
    throw new SandboxCliUnauthenticatedError(
      'claude auth status preflight refused: no claude binary on the sandbox PATH',
      { reason: 'claude_binary_not_found' },
    );
  }

  const result = await new Promise((resolve) => {
    execFile(bin, ['auth', 'status', '--json'], {
      env: childEnv,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER_BYTES,
    }, (error, stdout) => {
      resolve({
        error: error && typeof error.code === 'string' ? error : null,
        killed: Boolean(error && error.killed),
        status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        signal: error ? error.signal || null : null,
        stdout,
      });
    });
  });

  if (result.killed) {
    throw new SandboxCliUnauthenticatedError(
      'claude auth status preflight refused (timeout: ETIMEDOUT)',
      { reason: 'timeout', claudeBin: bin, status: result.status, signal: result.signal },
    );
  }
  if (result.error) {
    throw new SandboxCliUnauthenticatedError(
      `claude auth status preflight refused (spawn_failed: ${result.error.code || result.error.message})`,
      { reason: 'spawn_failed', claudeBin: bin, status: result.status, signal: result.signal },
    );
  }
  if (result.status !== 0) {
    throw new SandboxCliUnauthenticatedError(
      `claude auth status preflight refused (exit ${result.status}${result.signal ? `, signal ${result.signal}` : ''})`,
      { reason: 'exit_status', claudeBin: bin, status: result.status, signal: result.signal },
    );
  }

  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(String(result.stdout || ''));
  } catch (error) {
    // REPORT: a CLI that does not print JSON cannot vouch for the login state.
    parseError = error;
    process.stderr.write(`[sandbox-cli-preflight] claude auth status printed non-JSON output: ${error?.message || error}\n`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.loggedIn !== true) {
    throw new SandboxCliUnauthenticatedError(
      parseError
        ? `claude auth status preflight refused: non-JSON output (${parseError.message})`
        : 'claude auth status preflight refused: not logged in',
      { reason: parseError ? 'non_json' : 'not_logged_in', claudeBin: bin, status: result.status },
    );
  }

  return { loggedIn: true, authMethod: parsed.authMethod ?? null };
}

module.exports = {
  SandboxCliUnauthenticatedError,
  assertClaudeAuthenticated,
};

'use strict';

// The Memda
// half of "CTM mints, Memda mounts".
//
// CTM puts `chrome_door: { token_path }` on a CODING turn body. This module is the ONE place
// that (a) VALIDATES that path and (b) turns it into the `ctm-chrome` stdio server config Memda
// spawns. Memda owns the command and argv — a loopback caller can never choose what Memda runs
// ("path-only on the wire").
//
// Validation is structural and never reads the token BYTES: only the path shape is
// trusted, so a caller cannot point Memda at an arbitrary file. The path must be
//   <ctm data dir>/chrome-door/tokens/<ctmSessionId>
// — absolute, its basename exactly the turn's own `ctmSessionId`, its parent dir `tokens`, and its
// grandparent dir `chrome-door`. Anything else is refused (and logged) and the run mounts no door
// — which is exactly the intended behaviour.
//
// The spawn itself is the stdio shim `packages/ctm/bin/ctm-chrome-mcp.js`, run with the
// PINNED node (`process.execPath`) and the loopback CTM base URL from lib/ctm-endpoint.js.

const path = require('node:path');
const { ctmBaseUrl } = require('../lib/ctm-endpoint');

// The named server every harness (and now the coding loop) sees.
const CHROME_SERVER_NAME = 'ctm-chrome';
// The repo-relative shim path; the mounted command is always the pinned node abs path.
const SHIM_REL = path.join('packages', 'ctm', 'bin', 'ctm-chrome-mcp.js');
// This module lives at <repo>/memda/coding/, so two levels up is the repo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * Validate a coding-turn `chrome_door` descriptor. Returns `{ tokenPath }` for a well-formed
 * descriptor, or `null` (with the reason logged) for anything else. The token FILE is never opened.
 *
 * @param {any} raw the `chrome_door` body value
 * @param {string} ctmSessionId the turn's `ctmSessionId`
 * @returns {{ tokenPath: string }|null}
 */
function validateChromeDoor(raw, ctmSessionId) {
  const reject = (reason) => {
    // REPORT: an invalid door descriptor is a degraded capability, never a failed turn.
    console.warn(`[chrome-door] ignoring door descriptor: ${reason}`);
    return null;
  };
  const tokenPath = raw && typeof raw === 'object' ? String(raw.token_path || '') : '';
  const sessionId = String(ctmSessionId == null ? '' : ctmSessionId);
  if (!tokenPath) return reject('no token_path');
  if (!sessionId) return reject('no ctmSessionId to key the token on');
  if (!path.isAbsolute(tokenPath)) return reject(`token_path is not absolute: ${tokenPath}`);
  const normalized = path.normalize(tokenPath);
  if (path.basename(normalized) !== sessionId) return reject(`token_path basename is not the session id: ${normalized}`);
  const tokensDir = path.dirname(normalized);
  if (path.basename(tokensDir) !== 'tokens') return reject(`token_path parent is not a "tokens" dir: ${normalized}`);
  if (path.basename(path.dirname(tokensDir)) !== 'chrome-door') return reject(`token_path is not under a "chrome-door/tokens" dir: ${normalized}`);
  return { tokenPath: normalized };
}

/**
 * The `ctm-chrome` stdio server config for a validated door. The argv carries the token PATH
 * only — never the token bytes.
 *
 * @param {{ tokenPath: string }} door
 * @returns {{ command: string, args: string[] }}
 */
function chromeServerConfig({ tokenPath } = {}) {
  return {
    command: process.execPath,
    args: [path.join(REPO_ROOT, SHIM_REL), '--token-file', String(tokenPath), '--ctm-url', ctmBaseUrl()],
  };
}

// The capabilities this process built for a run, keyed by connection scope (the CTM session
// id). A module-level map — not a field on `opts` — because the capabilities are built one level
// down, on a spread copy of `opts`, so the run boundary could not see them there.
const chromeDoorRuns = new Map();

/** Remember the run's capabilities so its end can tear the door down. */
function registerChromeDoorRun(scope, capabilities) {
  chromeDoorRuns.set(String(scope || ''), capabilities);
}

/**
 * The run boundary (coding-run-controller.js#runTurn) tears down this run's door connection.
 * Errors are REPORTED — a door that will not close is a degraded capability, not a failed turn.
 */
async function closeChromeDoorRun(sessionId) {
  const scope = String(sessionId || '');
  const capabilities = chromeDoorRuns.get(scope);
  if (!capabilities) return;
  chromeDoorRuns.delete(scope);
  try {
    await capabilities.close();
  } catch (error) {
    // REPORT: teardown must never mask the turn's own outcome.
    console.warn(`[chrome-door] MCP connection close failed session=${scope}: ${error?.message || error}`);
  }
}

/** Test seam: drop every registered run (no sockets are closed). */
function _resetChromeDoorRunsForTests() {
  chromeDoorRuns.clear();
}

module.exports = {
  CHROME_SERVER_NAME,
  SHIM_REL,
  REPO_ROOT,
  validateChromeDoor,
  chromeServerConfig,
  registerChromeDoorRun,
  closeChromeDoorRun,
  _resetChromeDoorRunsForTests,
};

'use strict';

// Pruning the codex session store must
// go through codex's OWN subcommands (`codex archive <id>` / `codex delete <id>`, verified via
// `codex archive --help` / `codex delete --help` — both take a bare session UUID positional
// argument, no other required flags). CTM must NEVER unlink files under ~/.codex/ itself.
//
// This module is deliberately the ONLY place that shells out for pruning, and it deliberately
// does not import fs.unlink/fs.rm/fs.rmSync/fs.unlinkSync anywhere — see
// tests/codex-session-prune-never-unlinks.test.js, which asserts on the source text of this
// file (and of server.js's session-store endpoints) so a future edit can't silently reintroduce
// a raw unlink.

// Access execFile via the module object (not a destructured local) so tests can mock
// cp.execFile in place with node:test's t.mock.method — a destructured binding would capture
// the original function at require time and silently bypass the mock, letting a test invoke
// the real codex CLI.
const cp = require('child_process');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_ACTIONS = new Set(['archive', 'delete']);
const DEFAULT_TIMEOUT_MS = 15000;

function _resolveCodexBin(options = {}) {
  return options.codexBin || process.env.CTM_CODEX_CLI_BIN || 'codex';
}

// Run `codex archive <sessionId>` or `codex delete <sessionId>`. Never automatic — every caller
// must pass an explicit, user-confirmed `{ sessionId, action }`; the HTTP layer (server.js) is
// responsible for requiring an explicit confirm flag in the request before calling this at all.
// Resolves to { ok, action, sessionId, stdout, stderr, exitCode } — never throws for a normal
// non-zero CLI exit, only for a setup failure (spawn error), which also resolves ok:false rather
// than throwing, so a caller never needs a try/catch around this to stay safe.
function pruneCodexSession({ sessionId, action } = {}, options = {}) {
  const cleanId = String(sessionId || '').trim().toLowerCase();
  const cleanAction = String(action || '').trim().toLowerCase();
  if (!UUID_RE.test(cleanId)) {
    return Promise.resolve({
      ok: false, action: cleanAction, sessionId: cleanId,
      error: 'invalid_session_id', message: 'sessionId must be a codex rollout UUID',
    });
  }
  if (!ALLOWED_ACTIONS.has(cleanAction)) {
    return Promise.resolve({
      ok: false, action: cleanAction, sessionId: cleanId,
      error: 'invalid_action', message: `action must be one of: ${[...ALLOWED_ACTIONS].join(', ')}`,
    });
  }
  const bin = _resolveCodexBin(options);
  const timeout = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  return new Promise((resolve) => {
    cp.execFile(bin, [cleanAction, cleanId], { timeout, env: options.env || process.env }, (error, stdout, stderr) => {
      if (error) {
        resolve({
          ok: false,
          action: cleanAction,
          sessionId: cleanId,
          exitCode: Number.isFinite(error.code) ? error.code : -1,
          stdout: String(stdout || ''),
          stderr: String(stderr || error.message || ''),
          error: error.killed ? 'timeout' : 'cli_error',
        });
        return;
      }
      resolve({
        ok: true,
        action: cleanAction,
        sessionId: cleanId,
        exitCode: 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

module.exports = {
  pruneCodexSession,
  UUID_RE,
  ALLOWED_ACTIONS,
  _resolveCodexBin,
};

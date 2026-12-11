'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildAgentShellEnv } = require('./agent-shell-env');

// The codex
// child ALWAYS gets a CODEX_HOME, even when the caller never set one. Before
// this fix, an absent CODEX_HOME left the codex CLI looking for auth.json in
// the empty scratch $HOME/.codex, which failed every call with ten 401s
// (agent-runners/codex.js:126-128 said "keep the real CODEX_HOME" but the
// code never set it). `options.homeDir` (default `os.homedir()`) is test
// injection only — production callers never pass it.
function resolveCodexHome(baseEnv, options) {
  if (baseEnv.CODEX_HOME) return baseEnv.CODEX_HOME;
  const homeDir = options.homeDir || os.homedir();
  const joined = path.join(homeDir, '.codex');
  try {
    return fs.realpathSync(joined);
  } catch {
    // expected: no ~/.codex directory yet (fresh machine, never logged in) or
    // a broken symlink target — fall back to the unresolved joined path so
    // the pre-flight check below can report a precise "no auth.json at <dir>"
    // instead of this function throwing.
    return joined;
  }
}

function buildCodexChildEnv(homeDir, baseEnv = process.env, options = {}) {
  const childEnv = buildAgentShellEnv({
    HOME: homeDir,
    // Managed interactive plugins can materialize BASH_ENV support files.
    // Nested coding backends must not create those files inside the target cwd.
    BASH_ENV: '/dev/null',
  }, { baseEnv });
  childEnv.CODEX_HOME = resolveCodexHome(baseEnv, options);
  if (options.useApiKeyAuth !== true) {
    // Default to ChatGPT subscription auth without accidentally spending an
    // OPENAI_API_KEY inherited by the long-lived Memda service.
    delete childEnv.OPENAI_API_KEY;
  }
  return childEnv;
}

module.exports = { buildCodexChildEnv };

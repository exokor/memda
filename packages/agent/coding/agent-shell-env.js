'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveGithubPaths } = require('@memda/shared/github-paths');

// Variables that point a child process at the PRIMARY's state. A test or tool the agent
// runs must never inherit them. Denylist, not allowlist: an allowlist would break the many
// legitimate vars tools need. `overrides` still wins, so a caller that genuinely needs one
// can pass it explicitly.
//
// The list is
// no longer private to this file -- it is THE one shared list, imported from
// packages/shared/primary-state-env.js and used by CTM's agent env sanitizer too. It also now carries
// CTM_DATA_DIR/CTM_BACKUP_DIR, which this private copy missed. Re-exported below so existing
// callers/tests keep working.
const { PRIMARY_STATE_ENV } = require('@memda/shared/primary-state-env');

// The app-owned bin directory reuses the ONE install-root policy
// (MEMDA_INSTALL_ROOT, else <home>/.memda/bin, else os.homedir()). This is PATH reuse only -- no
// GitHub account, metadata file or helper is resolved here, and no owner binding is invented.
function resolveOwnedBinDir(env) {
  return resolveGithubPaths({ env }).binDir;
}

// The install root the wrapper dir is resolved from: an explicit override, else the daemon's env.
function installRootEnv(overrides, baseEnv) {
  const value = Object.prototype.hasOwnProperty.call(overrides, 'MEMDA_INSTALL_ROOT')
    ? overrides.MEMDA_INSTALL_ROOT : (baseEnv || {}).MEMDA_INSTALL_ROOT;
  return value === undefined ? {} : { MEMDA_INSTALL_ROOT: value };
}

function buildAgentShellEnv(overrides = {}, { baseEnv = process.env } = {}) {
  const env = { ...baseEnv };
  if (process.env.MEMDA_AGENT_SHELL_SCRUB_DATA_DIR !== '0') {   // Default ON in source
    for (const key of PRIMARY_STATE_ENV) delete env[key];
  }
  Object.assign(env, overrides);                                 // explicit overrides still win
  env.MEMDA_BRAIN_OPEN = 'readonly';                             // An agent shell child never migrates the live brain
  // MEMDA_INSTALL_ROOT names the daemon's own install: it picks the wrapper bin dir below, then is
  // scrubbed so a test or tool the agent runs cannot resolve that install as its own (an explicit
  // override still wins). The daemon's own env (baseEnv) is never touched.
  const memdaBin = resolveOwnedBinDir(env);
  if (!Object.prototype.hasOwnProperty.call(overrides, 'MEMDA_INSTALL_ROOT')) delete env.MEMDA_INSTALL_ROOT;
  if (String(env.MEMDA_AGENT_SHELL_MEMDA_BIN || '') === '0') return env;
  if (!fs.existsSync(memdaBin)) return env;

  const currentPath = env.PATH || '';
  if (currentPath.split(path.delimiter)[0] !== memdaBin) {
    env.PATH = memdaBin + (currentPath ? path.delimiter + currentPath : '');
  }
  return env;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function prepareClaudeAgentShellEnv(overrides = {}, { baseEnv = process.env, tmpDir = os.tmpdir() } = {}) {
  const env = buildAgentShellEnv(overrides, { baseEnv });
  // The child env no longer carries MEMDA_INSTALL_ROOT (scrubbed above): resolve the wrapper dir from
  // the daemon's own install root, exactly as buildAgentShellEnv did.
  const memdaBin = resolveOwnedBinDir({ ...env, ...installRootEnv(overrides, baseEnv) });
  if (String(env.MEMDA_AGENT_SHELL_MEMDA_BIN || '') === '0' || !fs.existsSync(memdaBin)) {
    return { env, cleanup() {} };
  }

  const dir = fs.mkdtempSync(path.join(tmpDir, 'memda-claude-env-'));
  const wrapperFile = path.join(dir, 'agent-shell-prefix.sh');
  const inheritedPrefix = env.CLAUDE_CODE_SHELL_PREFIX || '';
  // Plugins add their bin directories after Claude starts. Its documented shell
  // prefix runs at the final Bash execution boundary, after that plugin setup.
  // The re-exec'd text overrides `eval()` and calls `builtin` (bash/zsh, not POSIX
  // sh), so it runs in the user's SHELL only when that is bash or zsh, else bash:
  // /bin/sh is dash on Debian/Ubuntu ("Syntax error: Bad function name"), and a
  // service-launched process commonly has SHELL=/bin/sh.
  fs.writeFileSync(wrapperFile, [
    '#!/bin/sh',
    'case "${SHELL:-}" in */bash|*/zsh) MEMDA_AGENT_EVAL_SHELL="$SHELL" ;; *) MEMDA_AGENT_EVAL_SHELL=/bin/bash ;; esac',
    'if [ "${1:-}" = "--memda-run-original" ]; then',
    `  exec "$MEMDA_AGENT_EVAL_SHELL" -c ${shellQuote([
      `export PATH=${shellQuote(memdaBin)}:"$PATH"`,
      `eval() { export PATH=${shellQuote(memdaBin)}:"$PATH"; builtin eval "$@"; }`,
      'builtin eval "$MEMDA_CLAUDE_ORIGINAL_COMMAND"',
    ].join('; '))}`,
    'fi',
    '[ "$#" -eq 1 ] || exit 64',
    'export MEMDA_CLAUDE_ORIGINAL_COMMAND="$1"',
    'if [ -n "${MEMDA_INHERITED_CLAUDE_SHELL_PREFIX:-}" ]; then',
    `  exec "$MEMDA_AGENT_EVAL_SHELL" -c ${shellQuote('builtin eval "$MEMDA_INHERITED_CLAUDE_SHELL_PREFIX \\"$1\\""')} memda-shell-prefix ${shellQuote(`${wrapperFile} --memda-run-original`)}`,
    'fi',
    `exec ${shellQuote(wrapperFile)} --memda-run-original`,
    '',
  ].join('\n'), { mode: 0o700 });
  if (inheritedPrefix) env.MEMDA_INHERITED_CLAUDE_SHELL_PREFIX = inheritedPrefix;
  env.CLAUDE_CODE_SHELL_PREFIX = wrapperFile;

  let cleaned = false;
  return {
    env,
    wrapperFile,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { buildAgentShellEnv, prepareClaudeAgentShellEnv, PRIMARY_STATE_ENV };

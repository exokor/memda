'use strict';

// The sandbox CLI environment every test runner, non-primary CTM launch, dev.sh run and
// sanctioned probe builds its child env from.
//
// PATH is rebuilt from an allow-list -- the inherited PATH is never read. The observed
//     incident chain started with a `~/.claude/plugins/cache/<vendor>-<plugin>/core/<ver>/bin`
//     entry as PATH entry 1, whose `gh` wrapper auto-runs `gh auth login --web`; a rebuilt PATH
//     cannot contain that directory (any `/.claude/plugins/` entry is dropped).
// `gh`, `open` and `xdg-open` are shadowed by fail-closed shims in SHIM_DIR (first PATH
//     entry), and the env carries the no-prompt/no-browser knobs plus the credential-key deletes.
// The guard is ON in source; only CTM_SANDBOX_CLI_GUARD=0 (the negative-control test) disarms it.
//
// Flag reads deliberately go through the passed `env` object, never `process.env.X` member
// syntax: the repo's flag-lint ratchet routes raw process.env.CTM_* reads through lib/env-flags.js.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripGithubSessionEnv } = require('./github-session-env');

// gh, open, xdg-open live here (mode 0755). First PATH entry for every sandboxed child.
const SHIM_DIR = path.resolve(__dirname, 'sandbox-shims');

// The tail every rebuilt PATH ends with: the system dirs that hold sh, git's helpers and the
// OS tooling. `/usr/local/bin` and `/opt/homebrew/bin` are contribution dirs, not system ones,
// so they are part of the `keep` default instead.
const DEFAULT_PATH_TAIL = Object.freeze(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);

// Never let a sandboxed child see a credential handed down from the caller's shell. A missing
// credential is the correct outcome (do not provision tokens).
const CREDENTIAL_ENV_KEYS = Object.freeze([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
]);

const SHIM_OPEN = path.join(SHIM_DIR, 'open');

// Any PATH entry that would re-admit a managed plugin wrapper (the incident's PATH entry 1).
const PLUGIN_PATH_RE = /\/\.claude\/plugins\//;

/** True unless CTM_SANDBOX_CLI_GUARD === '0' (the guard's own negative-control test). */
function sandboxGuardEnabled(env = process.env) {
  return String(env.CTM_SANDBOX_CLI_GUARD ?? '') !== '0';
}

/**
 * Rebuild PATH. Order: SHIM_DIR, ...prepend (as given), then each dir of `keep` (as given),
 * then DEFAULT_PATH_TAIL. Drops empty entries, entries containing '/.claude/plugins/', and
 * duplicates (first wins). The inherited PATH is not read at all -- that is the point.
 *
 * `keep` defaults to [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin',
 * <realHome>/.local/bin] -- the dirs that hold node, git, claude and codex today.
 * realHome = opts.realHome || os.userInfo().homedir (NOT env.HOME, which may be a sandbox).
 */
function sandboxPath({ prepend = [], keep, realHome } = {}) {
  const home = realHome || os.userInfo().homedir;
  const keepDirs = keep || [
    path.dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
  ];
  const candidates = [SHIM_DIR, ...prepend, ...keepDirs, ...DEFAULT_PATH_TAIL];
  const seen = new Set();
  const entries = [];
  for (const candidate of candidates) {
    const entry = String(candidate ?? '').trim();
    if (!entry) continue;
    if (PLUGIN_PATH_RE.test(entry)) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    entries.push(entry);
  }
  return entries.join(path.delimiter);
}

/**
 * Returns a NEW env object: { ...baseEnv }, with PATH = sandboxPath(opts), the
 * CREDENTIAL_ENV_KEYS deleted, and the sandbox variables set:
 *   GH_PROMPT_DISABLED=1, GH_NO_UPDATE_NOTIFIER=1, GH_BROWSER=BROWSER=<SHIM_DIR>/open,
 *   GH_CONFIG_DIR=<stateDir>/gh-disabled (never created: no dir == no credentials), GIT_TERMINAL_PROMPT=0,
 *   GIT_ASKPASS='', SSH_ASKPASS_REQUIRE=never, GCM_INTERACTIVE=never,
 *   CTM_SANDBOX_TRIPWIRE_LOG=<stateDir>/sandbox-tripwire.jsonl (unless already set).
 *
 * stateDir defaults to baseEnv.HOME when that is not the real home (a sandbox home), else a
 * fresh mkdtemp under os.tmpdir(). Everything written is rooted in stateDir.
 * When the guard is disabled (CTM_SANDBOX_CLI_GUARD=0) the copy is returned unchanged.
 */
function buildSandboxCliEnv({ baseEnv = process.env, prepend, keep, realHome, stateDir } = {}) {
  if (!sandboxGuardEnabled(baseEnv)) return { ...baseEnv };
  // A sandboxed child loses the
  // managed GitHub binding entirely -- the MEMDA_GITHUB_* selectors, the legacy
  // GIT_CONFIG_PARAMETERS transport and the host-scoped github.com helper/username entries -- with
  // the retained Git config entries re-indexed. Nothing a later step prepends to PATH re-admits
  // them, and the final shim-first PATH below still shadows gh.
  const next = stripGithubSessionEnv(baseEnv);

  const home = realHome || os.userInfo().homedir;
  const sandboxHome = typeof next.HOME === 'string' && next.HOME
    && path.resolve(next.HOME) !== path.resolve(home)
    ? next.HOME
    : null;
  const resolvedStateDir = stateDir || sandboxHome || fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sandbox-cli-'));

  next.PATH = sandboxPath({ prepend, keep, realHome: home });
  for (const key of CREDENTIAL_ENV_KEYS) delete next[key];

  next.GH_PROMPT_DISABLED = '1';
  next.GH_NO_UPDATE_NOTIFIER = '1';
  next.GH_BROWSER = SHIM_OPEN;
  next.BROWSER = SHIM_OPEN;
  next.GH_CONFIG_DIR = path.join(resolvedStateDir, 'gh-disabled');
  next.GIT_TERMINAL_PROMPT = '0';
  next.GIT_ASKPASS = '';
  next.SSH_ASKPASS_REQUIRE = 'never';
  next.GCM_INTERACTIVE = 'never';
  if (!next.CTM_SANDBOX_TRIPWIRE_LOG) {
    next.CTM_SANDBOX_TRIPWIRE_LOG = path.join(resolvedStateDir, 'sandbox-tripwire.jsonl');
  }

  // GH_CONFIG_DIR is deliberately NOT created: a nonexistent config dir means gh holds no
  // credentials, which is the point (and keeps this builder free of sync fs on the server path).
  return next;
}

module.exports = {
  SHIM_DIR,
  CREDENTIAL_ENV_KEYS,
  sandboxGuardEnabled,
  sandboxPath,
  buildSandboxCliEnv,
};

'use strict';

// ONE predicate that answers "can Codex run shell commands under the CODEX_HOME a Codex
// child spawned by THIS process inherits?".
//
// Codex's exec sandbox refuses a writable root that contains a symlinked path component
// (codex-rs/sandboxing/src/seatbelt.rs). The org's MDM-managed config names
// `~/.codex/<org-plugin-dir>` as a writable root, so on a host where ~/.codex is a symlink every
// command fails -- unless the opt-in `allow_symlinked_codex_home = true` is at the top level of
// `$CODEX_HOME/config.toml` (read ONLY from the base user layer,
// codex-rs/config/src/codex_home_symlink.rs) AND the symlinked ~/.codex is at or beneath
// `$CODEX_HOME` (seatbelt.rs:436-456).
//
// The previous check (delegate-worker.js's deleted real-home symlink pre-check) read the REAL
// ~/.codex, so a relocated CODEX_HOME (tools/dev.sh) got a false "allowed" and launched workers
// whose every command failed. This predicate judges the EFFECTIVE home instead.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { codexHome } = require('./codex-paths');

// Moved verbatim from delegate-worker.js. "Top level" = before the first
// [section] header; a value inside e.g. [profiles.x] must not satisfy this.
const ALLOW_SYMLINKED_CODEX_HOME_RE = /^\s*allow_symlinked_codex_home\s*=\s*true\s*$/m;

// "At or beneath": rel === '' (same path) or a relative path that does not escape upward.
function _atOrBeneath(base, p) {
  const rel = path.relative(base, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Codex's exec-sandbox symlink rule (codex-rs/sandboxing/src/seatbelt.rs:436-456 +
 * config/src/codex_home_symlink.rs:8-28), judged for the CODEX_HOME a Codex child
 * spawned by THIS process inherits.
 * @param {object} [opts]
 * @param {() => string} [opts.homedir]    default os.homedir (tests inject a temp HOME)
 * @param {string} [opts.codexHomeDir]     default codexHome(home) -- process.env.CODEX_HOME || home/.codex
 * @returns {{
 *   usable: boolean,
 *   reason: 'not_symlinked' | 'allowed' | 'no_opt_in' | 'home_relocated',
 *   userCodexDir: string,      // HOME/.codex as written
 *   userCodexTarget: string,   // realpath(userCodexDir), or '' when not a symlink
 *   codexHome: string,         // effective CODEX_HOME as written
 *   optIn: boolean,            // opt-in at top level of codexHome/config.toml
 *   relocated: boolean,        // userCodexDir not at/beneath codexHome (raw or realpath)
 *   message: string            // '' when usable; else the operator-facing sentence
 * }}
 */
function assessCodexSandboxHome({ homedir, codexHomeDir } = {}) {
  // No caching: each call is two lstat/realpath calls plus one small file read.
  const home = (typeof homedir === 'function' ? homedir() : '') || os.homedir();
  const userCodexDir = path.join(home, '.codex');
  // The injected home is passed through so tests stay hermetic when CODEX_HOME is unset.
  const effectiveCodexHome = codexHomeDir || codexHome(home);

  const result = {
    usable: false,
    reason: 'not_symlinked',
    userCodexDir,
    userCodexTarget: '',
    codexHome: effectiveCodexHome,
    optIn: false,
    relocated: false,
    message: '',
  };

  let lst = null;
  try {
    lst = fs.lstatSync(userCodexDir);
  } catch {
    /* expected: no ~/.codex at all (Codex never run on this host) -- nothing to be a symlink */
  }
  // 1. Not a symlink (missing dir, real dir, or a plain file) -> Codex's rule cannot apply.
  if (!(lst && lst.isSymbolicLink())) {
    result.usable = true;
    result.reason = 'not_symlinked';
    return result;
  }

  try {
    result.userCodexTarget = fs.realpathSync(userCodexDir);
  } catch {
    /* expected: a dangling symlink has no target to name; the refusal still applies */
  }

  // 2. relocated: U must be at or beneath C, compared raw and with both sides realpath'd.
  const rawBeneath = _atOrBeneath(effectiveCodexHome, userCodexDir);
  let realBeneath = false;
  try {
    realBeneath = _atOrBeneath(fs.realpathSync(effectiveCodexHome), fs.realpathSync(userCodexDir));
  } catch {
    /* expected: missing CODEX_HOME dir means it cannot contain U */
  }
  result.relocated = !(rawBeneath || realBeneath);

  // 3. opt-in, top level only (before the first [section]).
  let configText = '';
  try {
    configText = fs.readFileSync(path.join(effectiveCodexHome, 'config.toml'), 'utf8');
  } catch {
    /* expected: an unreadable or absent config.toml under the effective home just means the opt-in is not set */
  }
  const firstSectionIndex = configText.search(/^\s*\[/m);
  const topLevel = firstSectionIndex === -1 ? configText : configText.slice(0, firstSectionIndex);
  result.optIn = ALLOW_SYMLINKED_CODEX_HOME_RE.test(topLevel);

  // 4. A relocated home can never be trusted, even with the opt-in.
  if (result.relocated) {
    result.usable = false;
    result.reason = 'home_relocated';
    result.message = `Codex cannot run commands in this CTM instance: ~/.codex is a symlink (to ${result.userCodexTarget}) and Codex only trusts a symlinked ~/.codex when it IS the CODEX_HOME, but this instance runs Codex with CODEX_HOME=${effectiveCodexHome}. Use a claude-code worker here, run the Codex worker on the primary instance, or make ~/.codex a real directory.`;
    return result;
  }
  // 5. Beneath C, but the opt-in is absent/not top-level.
  if (!result.optIn) {
    result.usable = false;
    result.reason = 'no_opt_in';
    result.message = `Codex refuses to run commands when ~/.codex is a symlink; add \`allow_symlinked_codex_home = true\` at the top level of ${effectiveCodexHome}/config.toml on this host, then retry`;
    return result;
  }
  // 6. At or beneath C with the top-level opt-in.
  result.usable = true;
  result.reason = 'allowed';
  result.message = '';
  return result;
}

module.exports = { assessCodexSandboxHome, ALLOW_SYMLINKED_CODEX_HOME_RE };

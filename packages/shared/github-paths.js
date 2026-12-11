'use strict';

// The ONE resolver for where the machine-owned GitHub account metadata, native
// profile roots and owned launcher binaries live.
//
// Install-root policy mirrors packages/shared/gws-paths.js: MEMDA_INSTALL_ROOT is set ONLY
// by the installer; every other invocation (primary, hand-run, dev) roots under
// <home>/.memda. MEMDA_DATA_DIR / CTM_DATA_DIR are deliberately NOT consulted --
// a hand-run primary whose storage was migrated must keep its GitHub metadata
// where it has always been.
//
//   MEMDA_INSTALL_ROOT unset:  <home>/.memda/data/github-accounts.json
//                             <home>/.memda/data/github/profiles/<uuid>
//                             <home>/.memda/bin/gh
//                             <home>/.memda/bin/ctm-gh-credential
//   MEMDA_INSTALL_ROOT set:    <root>/data/... and <root>/bin/...
//
// Pure: no filesystem access, no mutation of the caller's env.

const os = require('node:os');
const path = require('node:path');

/**
 * Resolve the GitHub provider paths for this machine.
 *
 * @param {{env?: object, homeDir?: string}} [options]
 * @returns {{root: string, installRoot: string|null, stateDir: string, binDir: string,
 *            accountFile: string, profileDir: string, ghBin: string, credentialHelper: string}}
 */
function resolveGithubPaths({ env = process.env, homeDir } = {}) {
  const home = homeDir || (env && env.HOME) || os.homedir();
  const installRoot = env && env.MEMDA_INSTALL_ROOT ? path.resolve(env.MEMDA_INSTALL_ROOT) : null;
  const root = installRoot || path.join(home, '.memda');
  const stateDir = path.join(root, 'data');
  const binDir = path.join(root, 'bin');
  return {
    root,
    installRoot,
    stateDir,
    binDir,
    accountFile: path.join(stateDir, 'github-accounts.json'),
    profileDir: path.join(stateDir, 'github', 'profiles'),
    // The launcher/helper this app owns; native qualification rejects these so the
    // resolver can never select our own wrapper as "the native gh" (re-entry guard).
    ghBin: path.join(binDir, 'gh'),
    credentialHelper: path.join(binDir, 'ctm-gh-credential'),
  };
}

module.exports = { resolveGithubPaths };

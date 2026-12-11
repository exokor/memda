'use strict';

// Shared engines/ABI preflight for both projects' top-level test RUNNER processes
// (packages/ctm/bin/run-test-suite.js, packages/agent/tests/run-hermetic.js).
//
// Incident this closes: a runner invoked
// under the WRONG node (e.g. system v26/ABI 147) resolves better-sqlite3 fine at
// require.resolve() time (PREFLIGHT_DEPENDENCIES above only checks presence, not
// ABI), but the moment a spawned test FILE actually `require('better-sqlite3')`s
// under that node, npm's bindings loader sees an ABI mismatch and triggers
// better-sqlite3's own auto-rebuild. That rebuild DELETES build/Release/ first,
// then fails against this repo's outbound-network guard (no network in test
// children) -- leaving node_modules binary-less for every session sharing the
// checkout, not just the one that ran under the wrong node.
//
// checkEnginesPreflight() is a pure function (no fs/child_process) so it is cheap
// to unit-test with fabricated ABI strings. resolvePinnedAbi()/runEnginesPreflight()
// do the real-machine resolution and are what the two runners actually call, BEFORE
// spawning anything.
//
// The expectation is NOT a pinned Node version (any Node >= engines.node is supported). It is the
// ABI the INSTALLED native modules were built for: resolvePinnedAbi() dlopens the built
// better-sqlite3 binary under the running node in a throwaway child (dlopen only maps the library;
// it never triggers better-sqlite3's rebuild) and reads NODE_MODULE_VERSION out of a mismatch error.
// If the tree matches the running node the expected ABI equals the running ABI.
//
// No flag proliferation: no new env var. The fix is always "run under the node you ran
// `npm ci` with, or `npm rebuild` under this one".

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const NOTARIZED_NODE_BIN_DIR = path.join(os.homedir(), '.memda', 'notarized-node', 'bin');

/**
 * Pure comparison: does the running node's ABI (`process.versions.modules`)
 * match the ABI the installed native modules were built for? No I/O -- callers
 * resolve both values first.
 *
 * @param {{abi: string, expectedAbi: string}} args
 * @returns {{ok: boolean, message: string}}
 */
function checkEnginesPreflight({ abi, expectedAbi } = {}) {
  const runningAbi = String(abi);
  const builtAbi = String(expectedAbi);
  if (runningAbi === builtAbi) {
    return { ok: true, message: `node ABI ${runningAbi} matches installed native modules ABI ${builtAbi}` };
  }
  return {
    ok: false,
    message:
      `[engines-preflight] refusing to spawn sqlite-touching tests under node ABI ${runningAbi}; ` +
      `the installed native modules were built for node ABI ${builtAbi}. Running under a different ABI triggers ` +
      'better-sqlite3\'s auto-rebuild, which DELETES build/Release/ and then fails against ' +
      'the network guard -- leaving node_modules binary-less for every session sharing this ' +
      'checkout. Fix: run under the same node you ran `npm ci` with (nvm use / PATH), or run ' +
      '`npm rebuild` under this node.',
  };
}

const NATIVE_PROBE_RELATIVE_PATHS = [
  ['node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
  ['packages', 'ctm', 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
  ['packages', 'agent', 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
];
const NATIVE_PROBE_SCRIPT =
  'try{process.dlopen({exports:{}},process.argv[1]);console.log("OK")}catch(e){console.log(String(e&&e.message))}';

/**
 * Resolve the ABI the installed better-sqlite3 binary was built for (see header). Returns the
 * running ABI when the binary loads, the binary's ABI when dlopen reports a NODE_MODULE_VERSION
 * mismatch. Throws if no built binary exists or the probe is inconclusive.
 */
function resolvePinnedAbi(repoRoot) {
  const binary = NATIVE_PROBE_RELATIVE_PATHS
    .map((segments) => path.join(repoRoot, ...segments))
    .find((candidate) => fs.existsSync(candidate));
  if (!binary) throw new Error('no built better-sqlite3 binary');
  const output = execFileSync(process.execPath, ['-e', NATIVE_PROBE_SCRIPT, binary], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
  }).trim();
  if (output === 'OK') return String(process.versions.modules);
  const mismatch = /compiled against a different Node\.js version using\s+NODE_MODULE_VERSION (\d+)/u.exec(output);
  if (mismatch) return mismatch[1];
  throw new Error('inconclusive native probe');
}

/**
 * Real-machine entry point: resolve the installed native ABI, then compare it against the
 * currently-running node. Returns {ok:true, message:'...'} (never throws) when it cannot be
 * resolved (no install yet / inconclusive probe) -- the dependency preflight owns "not installed",
 * and this preflight must never become a NEW hard failure mode there.
 *
 * @param {{repoRoot: string, abi?: string}} args
 * @returns {{ok: boolean, message: string}}
 */
function runEnginesPreflight({ repoRoot, abi = process.versions.modules } = {}) {
  let expectedAbi;
  try {
    expectedAbi = resolvePinnedAbi(repoRoot);
  } catch (err) {
    return {
      ok: true,
      message: `[engines-preflight] no resolvable native ABI at ${repoRoot} (${err.message}); skipping ABI check`,
    };
  }
  return checkEnginesPreflight({ abi, expectedAbi });
}

module.exports = {
  NOTARIZED_NODE_BIN_DIR,
  checkEnginesPreflight,
  resolvePinnedAbi,
  runEnginesPreflight,
};

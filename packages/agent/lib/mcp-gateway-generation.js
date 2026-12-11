'use strict';

// Shared generation-hash + config-hash helpers used by BOTH the
// gateway worker (workers/mcp-gateway-process.js, computed once at boot) and
// the supervising client (lib/mcp-gateway-client.js, computed on every
// probe-and-adopt attempt). Both sides MUST compute the identical value from
// the identical inputs for adoption to ever match — hence this single shared
// module instead of two parallel implementations that could drift.
//
// `generation` used to hash ONLY the worker file's own bytes plus the
// resolved config PATH, so a change to any packages/agent/lib module the gateway loads
// — or an MCP SDK bump in packages/agent/package-lock.json — left it equal and a
// surviving gateway kept serving old code. It is now derived
// from the gateway's CLOSURE HASH: a content hash of every repo file the
// process actually loaded, plus the packaging lockfiles. That is how the
// requirement that an MCP code update also restarts the MCP process is met.
// computeGeneration() was DELETED by that change; its two callers moved to
// generationFor/computeGatewayIdentity below.
//
// `generation` answers "is the process currently bound to this port running
// the SAME code against the SAME config path I would spawn?" — it is
// deliberately NOT a hash of the config file's CONTENTS (that's
// `computeConfigHash` below, surfaced separately as /_status's `configHash`
// so a config edit is independently observable without invalidating
// adoption eligibility). Generation only changes when a file the gateway
// loaded changes, a lockfile changes, or the resolved config PATH changes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { computeClosure, hashClosureFiles } = require('@memda/ctm/lib/host-closure-hash');
const { lockfilesFor } = require('@memda/shared/lockfiles');

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.memda', 'mcp-gateway.json');

// The checkout root both sides hash against — the parent of packages/agent/, which
// also holds packages/ctm/ and the repo-root package-lock.json.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// The gateway is spawned from memda and runs memda's own
// node_modules, so packages/agent/package-lock.json (the MCP SDK pin) is part of its
// identity; the repo-root lockfile covers the packages/shared/ workspace.
// The list comes from the TREE (packages/shared/lockfiles.js): this module's own directory is the
// package whose lockfile pins the SDK, and the root lockfile is always second. In the OSS
// export (a workspace) there is only the root lockfile — no per-package lockfile exists there.
const GATEWAY_LOCKFILES = Object.freeze(lockfilesFor(REPO_ROOT, path.resolve(__dirname, '..')));

function toPosix(p) { return String(p).split(path.sep).join('/'); }

// Mirrors workers/mcp-gateway-process.js's resolveConfigPath(): explicit
// argv/config-path wins, then MEMDA_MCP_GATEWAY_CONFIG, then the default
// path. The client passes `explicitConfigPath` = its own `this.configPath`
// (falsy when unset, matching "no argv[2] passed to fork").
function resolveConfigPathFor(explicitConfigPath, env = {}) {
  if (explicitConfigPath) return explicitConfigPath;
  const envPath = env && env.MEMDA_MCP_GATEWAY_CONFIG;
  if (envPath) return envPath;
  return DEFAULT_CONFIG_PATH;
}

// sha256 of the closure hash concatenated with the resolved
// config path. Pure and cheap — the closure hash is the expensive part, and
// it is computed once at listen by the worker and once per adopt probe by the
// client.
function generationFor(closureHash, configPath) {
  return crypto.createHash('sha256')
    .update(String(closureHash || ''))
    .update('\0')
    .update(String(configPath || ''))
    .digest('hex');
}

// Runs IN the gateway worker, from the listen callback — by then
// every module this process will run has been loaded, so require.cache is the
// honest closure. (A module required lazily later can only UNDER-replace; see
// the risk table.)
function computeGatewayIdentity(configPath, { cache = require.cache, repoRoot = REPO_ROOT } = {}) {
  const { closureHash, closureFiles, computedMs } = computeClosure({ repoRoot, cache, lockfiles: GATEWAY_LOCKFILES });
  return { generation: generationFor(closureHash, configPath), closureHash, closureFiles, computedMs };
}

// Upper bound on a survivor-reported closure. The real gateway's closure is a
// few dozen files; a list orders of magnitude larger is hostile by definition
// (unbounded disk work from an unauthenticated HTTP reply).
const MAX_CLOSURE_FILES = 2000;

// Review fix (SECURITY): /_status is UNAUTHENTICATED, so `closureFiles`
// is attacker-controlled input, and expectedGenerationFor() feeds it straight
// into fs.readFileSync. Accept only plain repo-relative posix paths:
//   * a non-string has no path semantics at all;
//   * an absolute path escapes the repo root entirely;
//   * a backslash is a Windows separator that `path.join` would treat as an
//     ordinary filename character here, so the two sides could disagree;
//   * a NUL byte would truncate the path inside native fs calls;
//   * a `..` segment walks out of the root.
// Anything else is refused (=> replace) BEFORE hashClosureFiles reads a byte.
function isSafeClosureEntry(entry) {
  return typeof entry === 'string'
    && !path.isAbsolute(entry)
    && !entry.includes('\\')
    && !entry.includes('\0')
    && !entry.split('/').includes('..');
}

// The client's adopt-or-replace oracle. Rehashes the SURVIVOR's
// own reported closure file list from DISK (never trusting its hash) and
// returns the generation a FRESH spawn from `workerPath` would produce — or
// null, which every caller reads as "replace it", when:
//   * the status has no non-empty closureFiles array (a gateway built before
//     this change cannot be compared),
//   * the list is oversized or holds any entry isSafeClosureEntry rejects
//     (an unauthenticated reply must never steer the probe's file reads), or
//   * the closure does not name `workerPath` itself — a gateway running a
//     DIFFERENT worker file (e.g. a stale .gen-test-*.js copy) is a mismatch
//     even when the files it did load all hash identically.
function expectedGenerationFor(status, workerPath, configPath, { repoRoot = REPO_ROOT } = {}) {
  const files = status && status.closureFiles;
  if (!Array.isArray(files) || files.length === 0) return null;
  if (files.length > MAX_CLOSURE_FILES) return null;
  for (const entry of files) {
    if (!isSafeClosureEntry(entry)) return null;
  }
  const relWorker = toPosix(path.relative(path.resolve(repoRoot), path.resolve(workerPath)));
  if (!files.includes(relWorker)) return null;
  return generationFor(hashClosureFiles(files, { repoRoot }), configPath);
}

// sha256 of the CURRENT config file's content, or '' when the file is
// missing/unreadable — deliberately loud-but-safe (never throws) so a
// missing config never blocks /_status or a generation comparison.
function computeConfigHash(configPath) {
  if (!configPath) return '';
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(configPath)).digest('hex');
  } catch {
    return '';
  }
}

module.exports = {
  generationFor,
  computeGatewayIdentity,
  expectedGenerationFor,
  computeConfigHash,
  resolveConfigPathFor,
  DEFAULT_CONFIG_PATH,
  REPO_ROOT,
  GATEWAY_LOCKFILES,
};

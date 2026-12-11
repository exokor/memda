'use strict';

// The launch path needs the
// version of the Codex binary it is ABOUT TO SPAWN, to decide whether that binary knows
// `--no-daemon` (CODEX_NO_DAEMON_MIN_VERSION, lib/codex-harness-qualification.js). The existing
// probe (lib/harness-model-profile.js:_probeVersion) spawns the binary on every call, and a
// launch storm or a boot-time restore fan-out would pay for that repeatedly.
//
// So this leaf caches the answer per BINARY IDENTITY — (realpath, mtimeMs, size) — which means:
//   * two launches of the same installed CLI probe once;
//   * an upgrade/reinstall (new inode content) is a cache MISS, so the answer is never stale;
//   * a probe FAILURE is remembered as "unknown" ('') for that identity rather than retried on
//     every launch, and it never throws into the caller — the launch must not depend on it.
//
// Leaf on purpose (dependency-lint holds cycles at 0): nothing from lib/ is required at module
// load; the probe implementation is resolved lazily inside the default probe.

const fsp = require('fs').promises;
const path = require('path');

// The documented "unknown" version. A caller that reads '' must not pass a version-gated flag.
const UNKNOWN_VERSION = '';

// Every distinct (path, mtime, size) identity is a separate entry, so a machine that rewrites the
// CLI in a loop (a dev build, an install loop) could otherwise grow the map without limit. Oldest
// first; a re-probe after eviction costs one `--version` spawn.
const MAX_CACHE_ENTRIES = 64;

const versionCache = new Map(); // cacheKey -> Promise<string> (never rejects)

function defaultProbe(binary, signal) {
  return require('./harness-model-profile')._probeVersion(binary, signal);
}

// The absolute path a launch would execute for `command`: an explicit path as-is, a bare name
// through PATH (process.env.PATH — the PATH the spawned CLI itself inherits). '' when nothing
// resolves, which keys the cache by the command string instead.
// Async fs only: provider-process.js calls this on the main CTM thread (bin/main-thread-lint.js).
async function isFile(candidate) {
  try {
    return (await fsp.stat(candidate)).isFile();
  } catch {
    return false; // HANDLE: no such binary here (or it vanished mid-scan)
  }
}

async function resolveBinaryOnPath(command, env = process.env, cwd = process.cwd()) {
  if (!command) return '';
  if (command.includes('/') || command.includes(path.sep)) {
    return (await isFile(command)) ? path.resolve(cwd, command) : '';
  }
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.resolve(cwd, dir, command);
    if (await isFile(candidate)) return candidate;
  }
  return '';
}

async function cacheKeyFor(command) {
  const resolved = await resolveBinaryOnPath(command);
  if (!resolved) return `cmd:${command}`;
  try {
    const real = await fsp.realpath(resolved);
    const stat = await fsp.stat(real);
    return `${real}\u0000${stat.mtimeMs}\u0000${stat.size}`;
  } catch {
    return `cmd:${command}`; // HANDLE: realpath/stat raced a removal -> the command-string key
  }
}

function remember(key, value) {
  versionCache.set(key, value);
  if (versionCache.size <= MAX_CACHE_ENTRIES) return;
  for (const oldest of [...versionCache.keys()]) {
    versionCache.delete(oldest);
    if (versionCache.size <= MAX_CACHE_ENTRIES) break;
  }
}

// The version of the Codex CLI a launch would spawn, as a `major.minor.patch` string, or '' when
// it could not be determined. Never rejects: an unprobeable binary is UNKNOWN, not a failed launch.
async function codexCliVersionCached(binary, options = {}) {
  const command = String(binary || '');
  const probe = typeof options.probe === 'function' ? options.probe : defaultProbe;
  const key = await cacheKeyFor(command);
  const cached = versionCache.get(key);
  if (cached) return cached;
  const pending = (async () => {
    try {
      const raw = await probe(command, options.signal);
      return String(raw == null ? '' : raw).trim();
    } catch {
      // HANDLE: unknown version. Cached like a real answer, so a broken/absent CLI is not
      // respawned once per launch; an unknown version already means "no flag".
      return UNKNOWN_VERSION;
    }
  })();
  remember(key, pending);
  return pending;
}

// The BINARY IDENTITY a
// Codex launch would execute — `(realpath, mtimeMs, size)` — as the same opaque string `cacheKeyFor`
// already keys the version cache by. The updater-exit test compares the identity recorded at spawn
// with the one observed at exit, so a replacement (a new inode content) is visible without a spawn.
// Never rejects: an unresolvable command degrades to the `cmd:<command>` key.
async function codexBinaryIdentity(command) {
  return cacheKeyFor(command);
}

function _clearCodexCliVersionCache() {
  versionCache.clear();
}

const launchProofs = new WeakSet();

// Queue-only evidence for the actual effective executable, not a message version claim.
async function resolveCodexLaunchVersion(binary, options = {}) {
  const resolved = await resolveBinaryOnPath(binary, options.env, options.cwd);
  if (!resolved) return null;
  try {
    const real = await fsp.realpath(resolved);
    await fsp.access(real, require('fs').constants.X_OK);
    const stat = await fsp.stat(real);
    const version = await codexCliVersionCached(real, options);
    const { CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION } = require('./codex-harness-qualification');
    const rank = require('./semver-compare').compareSemver(version, CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION);
    if (rank === null || rank < 0) return null;
    const proof = Object.freeze({ binary: real, command: binary, searchPath: String(options.env?.PATH ?? process.env.PATH ?? ''),
      cwd: options.cwd || process.cwd(), version, mtimeMs: stat.mtimeMs, size: stat.size });
    launchProofs.add(proof);
    return proof;
  } catch {
    return null; // HANDLE: queue admission treats missing executable evidence as a refusal.
  }
}

function isCodexLaunchVersionProof(proof, command = null, env = null, cwd = null) {
  if (!proof || !launchProofs.has(proof)) return false;
  if (command === null) return true;
  if (proof.command !== command) return false;
  return path.isAbsolute(command) || (proof.cwd === (cwd || process.cwd())
    && proof.searchPath === String(env?.PATH ?? process.env.PATH ?? ''));
}

module.exports = { codexCliVersionCached, codexBinaryIdentity, _clearCodexCliVersionCache,
  resolveCodexLaunchVersion, isCodexLaunchVersionProof };

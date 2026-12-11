'use strict';

// OS sandbox for the coding agent's run_shell. Memda runs shell commands itself
// (execAsync/spawn '/bin/bash' in tools/local-tools.js), so to run a command CONTAINED
// — instead of dead-ending an unlisted command at the headless-deny gate — we wrap the
// spawn with the host's OS sandbox: macOS Seatbelt (`sandbox-exec`) or Linux bubblewrap
// (`bwrap`). The containment is "auto-allow contained" (Claude Code model): reads,
// process-exec, and NETWORK are allowed; filesystem WRITES are bounded to the workspace
// roots. Unlike Codex, which keeps linked-worktree gitdirs read-only and escalates each
// commit, Memda deliberately allows the validated per-worktree + shared metadata roots:
// autonomous /tl-commit is part of the product contract. Hooks, config, and topology
// anchor files remain denied,
// and a degraded topology exposes only the narrow per-worktree gitdir. The agent already
// controls the whole working tree, which bounds the incremental object/ref corruption risk.
// The truly destructive denylist (sudo/dd/mkfs/…) is still hard-denied upstream —
// a filesystem sandbox can't neutralize privilege/device/system ops.
//
// Pure + dependency-free (system binaries only); detection accepts injected platform/probe
// so it is unit-testable. Returns null when no sandbox backend exists → callers fall back
// to today's behavior (no false safety).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { where } = require('@memda/shared/platform/shell');
const { tmpRoot } = require('@memda/shared/platform/fs-path.js');
const { isWindows } = require('@memda/shared/platform/secure-fs.js');
const { getDataDir } = require('../lib/ctm-data-dir.js');
const { gitSandboxTopology } = require('./output-boundary');

// PATH lookup through the seam (replaces `which`). Both sandbox backends are POSIX-only,
// so on win32 this simply never finds one and `detectBackend` returns null — the correct result.
function _hasBin(bin) {
  if (bin === 'sandbox-exec' && fs.existsSync('/usr/bin/sandbox-exec')) return true;
  return where(bin) !== null;
}

function detectBackend({ platform = process.platform, hasBin = _hasBin } = {}) {
  if (platform === 'darwin') return hasBin('sandbox-exec') ? 'seatbelt' : null;
  if (platform === 'linux') return hasBin('bwrap') ? 'bubblewrap' : null;
  return null;
}

function sandboxAvailable(opts = {}) {
  const backend = detectBackend(opts);
  if (!backend) return false;
  // Unit tests pass injected platform/hasBin probes to exercise pure detection. In the
  // real host, prove the backend can actually apply a tiny sandbox profile before
  // advertising availability; managed sandboxes can expose sandbox-exec but reject use.
  if (opts.probe === false || ((opts.platform || opts.hasBin) && !opts.probeBackend)) return true;
  return backendExecutable(backend, opts);
}

const BACKEND_PROBE_CACHE = new Map();
const BACKEND_PROBE_TTL_MS = 5 * 60 * 1000;

function backendExecutable(backend, { now = Date.now, probeBackend = null } = {}) {
  const checkedAt = now();
  const cached = BACKEND_PROBE_CACHE.get(backend);
  if (cached?.ok && checkedAt - cached.checkedAt < BACKEND_PROBE_TTL_MS) return true;
  let ok = false;
  try {
    if (typeof probeBackend === 'function') {
      ok = Boolean(probeBackend(backend));
    } else if (backend === 'seatbelt') {
      const probePath = path.join(os.tmpdir(), `memda-seatbelt-probe-${process.pid}`);
      try {
        fs.rmSync(probePath, { force: true });
        let denied = false;
        try {
          execFileSync('sandbox-exec', ['-p', '(version 1)\n(allow default)\n(deny file-write*)', '/usr/bin/touch', probePath], { stdio: 'ignore', timeout: 2000 });
        } catch { denied = true; }
        ok = denied && !fs.existsSync(probePath);
      } finally {
        fs.rmSync(probePath, { force: true });
      }
    } else if (backend === 'bubblewrap') {
      execFileSync('bwrap', [
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--share-net',
        '--die-with-parent',
        '/bin/echo',
        'ok',
      ], { stdio: 'ignore', timeout: 2000 });
      ok = true;
    }
  } catch {
    ok = false;
  }
  BACKEND_PROBE_CACHE.set(backend, { ok, checkedAt });
  return ok;
}

function clearBackendProbeCache() {
  BACKEND_PROBE_CACHE.clear();
}

// Opt-in kill switch (default OFF). When on AND a backend is available, run_shell
// commands run contained instead of dead-ending at the headless-deny gate.
function shellSandboxEnabled(env = process.env) {
  const v = String((env && env.MEMDA_SHELL_SANDBOX) || '').toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

// Seatbelt string literals are double-quoted; escape backslash and quote so a path can
// never break out of the profile.
function _seatbeltQuote(p) {
  return String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Deliberate Codex divergence: callers include validated Git metadata roots so Memda can
// complete /tl-commit autonomously. This profile's final hook/config/topology-anchor
// denies keep that narrow write capability from becoming an execution or root-widening escape.
function buildSeatbeltProfile({ writableRoots = [], protectedPaths = [] } = {}) {
  const roots = (Array.isArray(writableRoots) ? writableRoots : [])
    .filter(Boolean)
    .map((r) => path.resolve(String(r)));
  const writeAllows = roots.map((r) => `(allow file-write* (subpath "${_seatbeltQuote(r)}"))`);
  const writeDenies = (Array.isArray(protectedPaths) ? protectedPaths : [])
    .filter(Boolean)
    .map((entry) => path.resolve(String(entry)))
    .map((entry) => path.basename(entry) === 'hooks'
      ? `(deny file-write* (subpath "${_seatbeltQuote(entry)}"))`
      : `(deny file-write* (literal "${_seatbeltQuote(entry)}"))`);
  return [
    '(version 1)',
    '(allow default)',                         // reads, process-exec, network all allowed
    '(deny file-write*)',                       // ...writes denied by default
    ...writeAllows,                             // ...except under the workspace roots
    '(allow file-write* (regex #"^/dev/"))',    // tty / null / stdout / stderr
    ...writeDenies,                              // hooks/config stay protected (last match wins)
  ].join('\n');
}

function defaultWritableRoots(cwd) {
  const roots = [];
  if (cwd) roots.push(path.resolve(String(cwd)));
  roots.push(tmpRoot({ dataDir: getDataDir() }));
  // POSIX keeps both macOS spellings of the temp directory: os.tmpdir() is
  // /var/folders/... there, while /tmp and /private/tmp are the same directory through
  // a symlink and Seatbelt matches the REAL path. win32 has neither (tmpRoot() is that
  // platform's private temp root), so the literals stay POSIX-only.
  if (!isWindows()) roots.push('/tmp', '/private/tmp');
  return roots;
}

// Add the canonical (realpath) form of each root. macOS symlinks /var -> /private/var
// and /tmp -> /private/tmp; Seatbelt matches the REAL path, so a subpath of /var/folders
// would deny a write whose canonical path is /private/var/folders. Include both.
function _expandRootsWithRealpath(roots) {
  const out = [];
  const seen = new Set();
  for (const r of roots) {
    const abs = path.resolve(String(r));
    if (!seen.has(abs)) { seen.add(abs); out.push(abs); }
    try {
      const real = fs.realpathSync(abs);
      if (real && real !== abs && !seen.has(real)) { seen.add(real); out.push(real); }
    } catch { /* root may not exist yet — keep the resolved form */ }
  }
  return out;
}

function effectiveWritableRoots(cwd, writableRoots, options = {}) {
  const requested = Array.isArray(writableRoots) && writableRoots.length
    ? [...writableRoots.filter(Boolean)]
    : defaultWritableRoots(cwd);
  const topology = Object.prototype.hasOwnProperty.call(options, 'topology')
    ? options.topology
    : gitSandboxTopology(cwd, options);
  if (topology?.gitDir) requested.push(topology.gitDir);
  if (topology?.commonDir) requested.push(topology.commonDir);
  return _expandRootsWithRealpath(requested);
}

function resolveSandboxFilesystemPolicy(cwd, writableRoots, options = {}) {
  const topology = gitSandboxTopology(cwd, options);
  return {
    topology,
    writableRoots: effectiveWritableRoots(cwd, writableRoots, { topology }),
    protectedPaths: _expandRootsWithRealpath(topology?.protectedPaths || []),
  };
}

// A protected anchor whose basename is one of git's topology pointers and which is an
// EMPTY regular file is never a legitimate repo state (git refuses to read it) — it is a
// 0-byte mount point bubblewrap left behind when a previous sandboxed run was killed
// before its release ran. Treat it as reapable so the next release cleans it up.
function _isStaleTopologyPlaceholder(p) {
  const base = path.basename(p);
  if (base !== 'commondir' && base !== 'gitdir') return false;
  const stat = fs.lstatSync(p, { throwIfNoEntry: false });
  return Boolean(stat && stat.isFile() && stat.size === 0);
}

// Build the argv that runs `command` (a /bin/bash -c string) inside the sandbox. Returns
// null when no backend is available so the caller can fall back to an unsandboxed spawn.
// The bubblewrap argv carries a non-enumerable `placeholders` array (see below) — a plain
// array otherwise, so existing deepEqual assertions and argv.slice() spreading are unchanged.
function wrapShellArgv({
  command,
  cwd,
  writableRoots,
  platform = process.platform,
  hasBin = _hasBin,
  env = process.env,
  onTopologyEvent,
  telemetry,
  sandboxPolicy,
} = {}) {
  const backend = detectBackend({ platform, hasBin });
  if (!backend) return null;
  const policy = sandboxPolicy || resolveSandboxFilesystemPolicy(cwd, writableRoots, {
    env,
    onEvent: onTopologyEvent,
    telemetry,
  });
  const roots = policy.writableRoots;
  const protectedPaths = policy.protectedPaths;
  const cmd = String(command || '');

  if (backend === 'seatbelt') {
    const profile = buildSeatbeltProfile({ writableRoots: roots, protectedPaths });
    return ['sandbox-exec', '-p', profile, '/bin/bash', '-c', cmd];
  }

  // bubblewrap: read-only root, the workspace roots bound read-write, /dev + /proc, and
  // a shared network namespace (writes contained, network allowed).
  const argv = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
  const placeholders = [];
  for (const r of roots) argv.push('--bind', r, r);
  for (const protectedPath of protectedPaths) {
    if (fs.existsSync(protectedPath)) {
      argv.push('--ro-bind', protectedPath, protectedPath);
      // Leftover 0-byte commondir/gitdir from a killed run: git cannot read it, and
      // release is the only chance to reap it.
      if (_isStaleTopologyPlaceholder(protectedPath)) placeholders.push(protectedPath);
    } else if (path.basename(protectedPath) === 'hooks') {
      // Applied after the writable Git-root bind. Bubblewrap creates mountpoint parents
      // only in its private namespace; the empty read-only tmpfs prevents hook creation.
      argv.push('--tmpfs', protectedPath, '--remount-ro', protectedPath);
    } else {
      // A read-only /dev/null file mount protects absent config/topology anchors. The
      // anchor's parent is a HOST-backed writable bind, so bubblewrap creates the mount
      // point as a real 0-byte file on the host and it OUTLIVES the command — an empty
      // .git/commondir or .git/gitdir then breaks every later git command in that repo.
      // Callers must therefore hand this argv to acquireSandboxArgv/releaseSandboxArgv
      // (or runReleasing); the placeholder paths are recorded below.
      argv.push('--ro-bind', '/dev/null', protectedPath);
      placeholders.push(protectedPath);
    }
  }
  argv.push('--share-net', '--die-with-parent', '/bin/bash', '-c', cmd);
  Object.defineProperty(argv, 'placeholders', { value: Object.freeze(placeholders), enumerable: false });
  return argv;
}

// In-process refcount of the placeholder paths a live sandbox argv still has mounted.
// Unlinking a mount point while another in-flight run in THIS process still needs it would
// silently drop that run's protection, so the file is only reaped when the last holder
// releases. RESIDUAL GAP (deliberate, documented): the count is per-process, so two
// Memda/CTM processes sandboxing the same repo concurrently can still reap each other's
// placeholder. On Linux >= 3.18 unlinking a mount point that another mount namespace still
// uses detaches that mount, so the OTHER run loses this anchor's protection for the rest of
// its command; closing that needs a cross-process lock (follow-up).
const _sandboxPlaceholderRefs = new Map();

function _argvPlaceholders(argv) {
  const value = argv && argv.placeholders;
  return Array.isArray(value) && value.length ? value : null;
}

// Null-safe: returns its input unchanged so call sites stay conditional-free.
function acquireSandboxArgv(argv) {
  const placeholders = _argvPlaceholders(argv);
  if (!placeholders) return argv;
  for (const p of placeholders) {
    _sandboxPlaceholderRefs.set(p, (_sandboxPlaceholderRefs.get(p) || 0) + 1);
  }
  return argv;
}

// Null-safe. Decrements each placeholder and, once no holder is left, removes the file ONLY
// when it is still an empty regular file (never a directory, never real content).
function releaseSandboxArgv(argv) {
  const placeholders = _argvPlaceholders(argv);
  if (!placeholders) return argv;
  for (const p of placeholders) {
    const current = _sandboxPlaceholderRefs.get(p) || 0;
    if (current > 1) {
      _sandboxPlaceholderRefs.set(p, current - 1);
      continue;
    }
    if (current === 0) continue; // unmatched release: nothing was acquired in this process
    _sandboxPlaceholderRefs.delete(p);
    const stat = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!stat) continue; // /* expected: already gone */
    if (!stat.isFile() || stat.size !== 0) continue; // real content (or a directory) — leave it
    try {
      fs.unlinkSync(p);
    } catch (err) {
      // A release sits on the spawn/exit path and must never throw; report instead. ENOENT
      // is expected (a concurrent releaser won the race), everything else names the path.
      if (!err || err.code !== 'ENOENT') {
        console.warn(`[shell-sandbox] could not remove sandbox placeholder ${p}: ${err && err.message}`);
      }
    }
  }
  return argv;
}

// Acquire around an async operation so the placeholder outlives the sandboxed command.
async function runReleasing(argv, fn) {
  acquireSandboxArgv(argv);
  try {
    return await fn();
  } finally {
    releaseSandboxArgv(argv);
  }
}

module.exports = {
  detectBackend,
  sandboxAvailable,
  shellSandboxEnabled,
  buildSeatbeltProfile,
  defaultWritableRoots,
  effectiveWritableRoots,
  resolveSandboxFilesystemPolicy,
  wrapShellArgv,
  acquireSandboxArgv,
  releaseSandboxArgv,
  runReleasing,
  backendExecutable,
  clearBackendProbeCache,
  BACKEND_PROBE_TTL_MS,
};

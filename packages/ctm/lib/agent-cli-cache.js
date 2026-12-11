'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { definitionForCli } = require('./agent-definitions');
const { canAutoUpgrade } = require('./agent-upgrade-planner');
const agentCliPrefs = require('./agent-cli-prefs');
const { envValue, isLaunchableWin32File, win32PathExtensions } = require('@memda/shared/platform/shell.js');

// v3 rejects a win32 cache entry whose path is an extension-less non-PE file (npm's POSIX sh
// shim). Bumping the version forces a one-time re-scan of any v2 cache, so an install that already
// published `…\npm\codex` is re-resolved to its launchable `…\npm\codex.cmd` instead of being served
// from the cache until that file's mtime happens to change.
const CACHE_VERSION = 3;
// The `dsh` CLI joins discovery so an install is found on PATH;
// _cliBinForAgentType maps agentType 'dsh' to the same binary name through its default fallback.
const DEFAULT_AGENTS = Object.freeze(['claude', 'codex', 'gemini', 'opencode', 'cursor-agent', 'dsh']);

function _pathHash(envPath) {
  return crypto.createHash('sha256').update(String(envPath || '')).digest('hex');
}

function _splitPath(envPath) {
  return String(envPath || '')
    .split(path.delimiter)
    .map((entry) => entry || process.cwd())
    .filter(Boolean);
}

// Windows environment names are case-insensitive, but a caller may
// hand discovery a plain COPY of the process env (`{ ...process.env }`) whose win32 keys are `Path`
// and `PathExt`, not `PATH`/`PATHEXT` — so `env.PATH` reads undefined. Read the scanning env the way
// Windows does (`envValue` in packages/shared/platform/shell.js), keeping the existing `process.env` fallback.
// POSIX stays case-sensitive and unchanged.
function _envPath(env, platform = process.platform) {
  return envValue(env, 'PATH', platform) || process.env.PATH || '';
}

// GUI-launched processes (e.g. the packaged desktop app) inherit
// a minimal PATH that often omits user-local install dirs. cursor-agent (and
// the cursor/claude/codex installers) drop binaries in ~/.local/bin, so a CLI
// installed only there would read as "not detected on PATH" even though it
// works in a normal shell. Always probe these well-known dirs in addition to
// the process PATH so detection — and the absolute-path resolution that powers
// spawning — are independent of how CTM was launched.
//
// Also covers the Linux/systemd case: a systemd unit's PATH is the bare
// default (/usr/local/sbin:...:/snap/bin), which omits every one of these —
// so a correctly-installed agent CLI on a Linux host
// still fails to resolve for any child CTM spawns. opts are for tests only
// (real callers rely on the live-environment defaults).
function _extraBinDirs(opts = {}) {
  const home = opts.homeDir || os.homedir();
  const execPath = opts.execPath || process.execPath;
  const npmPrefix = opts.npmPrefix || process.env.npm_config_prefix || '';

  const dirs = [];
  const add = (dir) => { if (dir) dirs.push(dir); };

  if (home) {
    add(path.join(home, '.local', 'bin'));
    add(path.join(home, 'bin'));
  }
  add('/opt/homebrew/bin');
  add('/usr/local/bin');

  // nvm (and other bundled node distributions) run agent CLIs installed
  // alongside the running node: the process executing this code IS the
  // "nvm current" node, so its own bin dir is a reliable, zero-cost probe —
  // no need to shell out to `nvm which current` or parse .nvmrc.
  try {
    if (execPath) add(path.dirname(execPath));
  } catch { /* best effort */ }

  add('/usr/bin');

  // Cheap to derive when running under npm (npm sets this env var for any
  // child/lifecycle script); skipped otherwise rather than shelling out to
  // `npm bin -g` or `npm prefix`.
  if (npmPrefix) {
    try { add(path.join(npmPrefix, 'bin')); } catch { /* best effort */ }
  }

  return dirs;
}

function _candidateBinDirs(envPath, extraDirs) {
  const extras = Array.isArray(extraDirs) ? extraDirs : _extraBinDirs();
  const seen = new Set();
  const dirs = [];
  for (const dir of [..._splitPath(envPath), ...extras]) {
    if (dir && !seen.has(dir)) { seen.add(dir); dirs.push(dir); }
  }
  return dirs;
}

// The candidate bin dirs this process
// would scan, exposed so the async presence checker (lib/agent-cli-update-wait.js) walks the
// EXACT same list the synchronous discovery does — one list, two readers.
function candidateBinDirsForEnv({ env = process.env, extraBinDirs, platform = process.platform } = {}) {
  const envPath = env ? _envPath(env, platform) : process.env.PATH || '';
  return _candidateBinDirs(envPath, extraBinDirs);
}

function _escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// On win32 npm's reify retires the current binary aside as
// `.<name>-<8 chars of [A-Za-z0-9]>` for EACH file it replaces, so an in-flight `codex` install leaves
// `.codex-…` (the sh launcher) AND `.codex.cmd-…` / `.codex.exe-…` beside it — a global install
// leaves `codex`, `codex.cmd` and `codex.ps1` next to each other. The bare-name regex missed the
// extension siblings, so an install in flight was misread as a missing CLI. The candidate names come
// from the same PATHEXT rule `_findOnPath` already uses (`_win32CandidateNames`), and the match is
// case-insensitive on win32 because the retired name carries the on-disk extension spelling. POSIX
// keeps the single bare name, byte for byte.
function _inFlightNamePattern(bin, { platform, pathext } = {}) {
  const bases = platform === 'win32' ? _win32CandidateNames(bin, pathext) : [String(bin)];
  const alternation = bases.map((base) => _escapeRegExp(base)).join('|');
  return new RegExp(`^\\.(?:${alternation})-[A-Za-z0-9]{8}$`, platform === 'win32' ? 'i' : '');
}

// Npm's reify retires the current binary aside while it writes the new one, as
// `<prefix>/bin/.<bin>-<8 chars of [A-Za-z0-9]>` (e.g. `.claude-a1b2C3d4`). The binary is
// genuinely missing for the 3-7 s of the install, and the sibling is the only evidence that the
// absence is an in-flight reinstall rather than an uninstall. Synchronous by design: its caller
// (isAgentCliAvailable) is on the launch-plan worker, never the main thread.
function findAgentCliInstallInFlight(bin, { env = process.env, extraBinDirs, platform = process.platform, pathext } = {}) {
  const name = String(bin || '');
  if (!name) return null;
  const pattern = _inFlightNamePattern(name, { platform, pathext });
  for (const dir of candidateBinDirsForEnv({ env, extraBinDirs, platform })) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      // expected: a PATH entry that is absent, unreadable or not a directory is skipped, never fatal
      continue;
    }
    for (const entry of entries) {
      if (pattern.test(entry)) return { dir, name: entry, path: path.resolve(dir, entry) };
    }
  }
  return null;
}

function _isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function _statFingerprint(filePath) {
  try {
    if (!_isExecutable(filePath)) return null;
    const stat = fs.statSync(filePath);
    const lstat = fs.lstatSync(filePath);
    return {
      path: filePath,
      realpath: fs.realpathSync.native ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath),
      stat: {
        dev: stat.dev,
        ino: stat.ino,
        mode: stat.mode,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      },
      lstat: {
        dev: lstat.dev,
        ino: lstat.ino,
        mode: lstat.mode,
        size: lstat.size,
        mtimeMs: lstat.mtimeMs,
        ctimeMs: lstat.ctimeMs,
      },
    };
  } catch {
    return null;
  }
}

function _sameFingerprint(a, b) {
  if (!a || !b) return false;
  return a.path === b.path &&
    a.realpath === b.realpath &&
    a.stat?.dev === b.stat?.dev &&
    a.stat?.ino === b.stat?.ino &&
    a.stat?.mode === b.stat?.mode &&
    a.stat?.size === b.stat?.size &&
    a.stat?.mtimeMs === b.stat?.mtimeMs &&
    a.stat?.ctimeMs === b.stat?.ctimeMs &&
    a.lstat?.dev === b.lstat?.dev &&
    a.lstat?.ino === b.lstat?.ino &&
    a.lstat?.mode === b.lstat?.mode &&
    a.lstat?.size === b.lstat?.size &&
    a.lstat?.mtimeMs === b.lstat?.mtimeMs &&
    a.lstat?.ctimeMs === b.lstat?.ctimeMs;
}

// Among all PATH candidates, the first one CTM can upgrade automatically wins; otherwise the first.
// A CLI with no definition keeps first-match behaviour.
function _defaultPreferCandidate(bin, candidate) {
  const def = definitionForCli(bin);
  return def ? canAutoUpgrade(def, candidate) : true;
}

// An installed CLI showed "(not found)" on win32 while `where claude`
// printed `…\.local\bin\claude.exe`. Node's fs does NOT apply PATHEXT, so statting the bare name
// `<dir>\claude` misses `<dir>\claude.exe` — the extension is a SEPARATE PATH category on Windows,
// exactly as `where`/`cmd` treat it. The probe below is the missing half: on win32 the bare name is
// tried first (a file literally named `claude` still wins, so POSIX-style launchers keep working),
// then each PATHEXT entry in order (the default, cmd.exe's own, is the seam's `win32PathExtensions`).
// "wins" now means "can be launched" — an extension-less non-PE file (npm's POSIX sh shim) is
// skipped by the seam's `isLaunchableWin32File`, so its `.cmd` sibling wins instead.

// The candidate file NAMES for one bin on win32, bare name first, then one per PATHEXT entry,
// de-duplicated case-insensitively (`.EXE` and `.exe` are one probe). The PATHEXT split is the
// platform seam's (`win32PathExtensions`), so this file carries no second copy of the rule.
function _win32CandidateNames(bin, pathext) {
  const names = [String(bin)];
  const seen = new Set([String(bin).toLowerCase()]);
  for (const ext of win32PathExtensions(pathext)) {
    const name = `${bin}${ext}`;
    const lower = name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    names.push(name);
  }
  return names;
}

// win32 resolution is CASE-INSENSITIVE: NTFS is, and a volume that is not must still find
// `claude.exe` for a `.EXE` probe (the same reason `where` matches case-insensitively). The
// directory listing is the one authority for the entry's REAL spelling — the same readdir the
// in-flight detector below already performs — so no guessed-case path is ever handed to a caller.
//
// A candidate counts only when Windows can actually launch it (the seam's own rule:
// `isLaunchableWin32File`). npm's global install leaves `codex` — a POSIX `#!/bin/sh` shim, not a PE
// image — beside `codex.cmd`; the shim matched the bare-name probe first and was published, then
// died in CreateProcess with 193. The bare name still wins when it IS a real PE executable (a real
// extension-less launcher), so the original bare-name-first intent is kept for genuine images.
// Returns the resolved absolute path, or null when a candidate is genuinely absent.
function _resolveWin32Candidate(dir, names) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    // expected: an absent, unreadable or non-directory PATH entry names no candidate, never fatal
    return null;
  }
  const byLower = new Map();
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, entry);
  }
  for (const name of names) {
    const hit = byLower.get(name.toLowerCase());
    if (!hit) continue;
    const resolved = path.resolve(dir, hit);
    if (isLaunchableWin32File(resolved)) return resolved;
  }
  return null;
}

function _findOnPath(bin, envPath, extraDirs, preferCandidate = _defaultPreferCandidate, { platform = process.platform, pathext } = {}) {
  // The platform is a seam (an injected 'win32' reaches the extension probe from any host);
  // POSIX keeps today's exact single bare-name stat.
  const win32 = platform === 'win32';
  const names = win32 ? _win32CandidateNames(bin, pathext) : null;
  const found = [];
  const seen = new Set();
  for (const dir of _candidateBinDirs(envPath, extraDirs)) {
    const candidate = win32 ? _resolveWin32Candidate(dir, names) : path.resolve(dir, bin);
    if (!candidate) continue;
    const fingerprint = _statFingerprint(candidate);
    if (!fingerprint || seen.has(fingerprint.realpath)) continue;
    seen.add(fingerprint.realpath);
    found.push(fingerprint);
  }
  if (!found.length) return null;
  const chosen = found.length === 1
    ? found[0]
    : found.find((c) => preferCandidate(bin, { path: c.path, realpath: c.realpath })) || found[0];
  return { chosen, candidates: found.map((c) => ({ path: c.path, realpath: c.realpath, preferred: c === chosen })) };
}

function _readCache(cacheFile) {
  try {
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cache && cache.version === CACHE_VERSION && cache.agents && typeof cache.agents === 'object') return cache;
  } catch {}
  return { version: CACHE_VERSION, generatedAt: 0, agents: {} };
}

function _writeCache(cacheFile, cache) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
    try { fs.chmodSync(cacheFile, 0o600); } catch {}
  } catch (e) {
    console.error('[agent-cli-cache] failed to write cache:', e.message);
  }
}

function _entryFromFingerprint(agent, found, envPath, now, source) {
  const fingerprint = found ? found.chosen : null;
  return {
    agent,
    bin: agent,
    available: !!fingerprint,
    path: fingerprint?.path || null,
    realpath: fingerprint?.realpath || null,
    pathHash: _pathHash(envPath),
    detectedAt: now,
    source,
    fingerprint: fingerprint || null,
    candidates: found ? found.candidates : [],
  };
}

function _isCachedEntryFresh(entry, envPath) {
  if (!entry || !entry.available || !entry.path || entry.pathHash !== _pathHash(envPath)) return false;
  return _sameFingerprint(entry.fingerprint, _statFingerprint(entry.path));
}

function _publicEntry(entry, envPath) {
  if (!entry) return { available: false, path: null, realpath: null, source: 'missing-cache' };
  const fresh = entry.available ? _isCachedEntryFresh(entry, envPath) : false;
  return {
    available: !!entry.available,
    path: entry.path || null,
    realpath: entry.realpath || null,
    detectedAt: entry.detectedAt || null,
    source: entry.source || 'cache',
    candidates: Array.isArray(entry.candidates) ? entry.candidates : [],
    stale: !!entry.available && !fresh,
  };
}

/**
 * The definition's `installIdentity` (agent-definitions.js, the `dsh` entry) is the same
 * rule lib/agent-version-service.js applies at version-check time (_installIdentityHolds), and it
 * exists because the NAME is not unique on this host: homebrew ships the unrelated "Dancer's shell"
 * as `dsh`, so a bare PATH hit would report `dsh` as installed when it is not.
 *
 * An agent whose definition carries no `installIdentity` is untouched (claude/codex/opencode/gemini/
 * cursor read exactly as before). An entry that is not `available` at all is also untouched — there
 * is no path to judge, and "not found" stays "not found".
 */
function _installIdentityHolds(def, entry) {
  if (!def || !def.installIdentity || !entry || !entry.available) return true;
  // The realpath decides when discovery resolved one: a symlink's own path proves nothing.
  return def.installIdentity.test(String(entry.realpath || entry.path || ''));
}

/** `_publicEntry`, plus the install-identity gate: a wrong-named binary is surfaced as unavailable. */
function _publicEntryForAgent(agent, entry, envPath) {
  const pub = _publicEntry(entry, envPath);
  if (_installIdentityHolds(definitionForCli(agent), entry)) return pub;
  return { ...pub, available: false };
}

// The owner's per-host
// enable switch is a PREFERENCE layer over the host detection FACT, never a replacement for it.
//   * `present`   -- the raw detection verdict (what the PATH scan / detection cache found);
//   * `disabled`  -- the switch (lib/agent-cli-prefs.js: the prefs file ∪ CTM_DISABLED_AGENTS), and
//                    it is only ever true for an agent the host FOUND: "installed but turned off";
//   * `available` -- present ∧ ¬disabled, i.e. what every launch gate acts on.
// The switch only ever SUBTRACTS from what the scan found. An agent the host does not have is
// byte-identical whether or not the switch names it (present/available stay false, disabled stays
// false), so the two states stay distinct and a genuine miss is never masked. The detection
// cache is never consulted for this and never rewritten because of it.
function _applyDisabled(pub, disabledSet, agent) {
  const present = !!pub.available;
  const disabled = present && disabledSet.has(agent);
  return { ...pub, present, available: present && !disabled, disabled };
}

function discoverAgent(agent, { env = process.env, now = Date.now(), extraBinDirs, preferCandidate, platform = process.platform } = {}) {
  const envPath = _envPath(env, platform);
  // PATHEXT comes from the SAME env the PATH scan uses; the platform is an injectable seam.
  // Read by folded name too, so a copied win32 env spelled `PathExt` is honoured.
  const hints = { platform, pathext: envValue(env, 'PATHEXT', platform) };
  return _entryFromFingerprint(agent, _findOnPath(agent, envPath, extraBinDirs, preferCandidate, hints), envPath, now, 'path-scan');
}

function getAvailableAgents({
  cacheFile = path.join(require('./data-dir').getDataDir(), 'agent-cli-cache.json'),
  agents = DEFAULT_AGENTS,
  env = process.env,
  now = Date.now(),
  extraBinDirs,
  preferCandidate,
  platform = process.platform,
  rescan = false,
  // The per-host enable switch. Both are DI seams; production callers set
  // neither, and the defaults read the prefs file beside the cache file (`<dataDir>/agent-cli-prefs.json`)
  // unioned with `CTM_DISABLED_AGENTS`.
  prefsFile,
  disabledAgents,
} = {}) {
  const envPath = _envPath(env, platform);
  const cache = _readCache(cacheFile);
  const disabled = new Set(agentCliPrefs.getDisabledAgents({ file: prefsFile, cacheFile, disabledAgents }));
  let changed = false;
  const result = {
    ok: true,
    cacheFile,
    generatedAt: now,
    agents: {},
  };

  for (const agent of agents) {
    const cached = cache.agents[agent];
    let entry = cached;
    if (rescan || !_isCachedEntryFresh(cached, envPath)) {
      entry = discoverAgent(agent, { env, now, extraBinDirs, preferCandidate, platform });
      cache.agents[agent] = entry;
      changed = true;
    }
    result.agents[agent] = _applyDisabled(_publicEntryForAgent(agent, entry, envPath), disabled, agent);
    result[agent] = !!result.agents[agent].available;
  }

  if (changed || !cache.generatedAt) {
    cache.version = CACHE_VERSION;
    cache.generatedAt = now;
    _writeCache(cacheFile, cache);
  }
  return result;
}

function getCachedAvailableAgents({
  cacheFile = path.join(require('./data-dir').getDataDir(), 'agent-cli-cache.json'),
  agents = DEFAULT_AGENTS,
  env = process.env,
  prefsFile,
  disabledAgents,
  platform = process.platform,
} = {}) {
  const envPath = _envPath(env, platform);
  const cache = _readCache(cacheFile);
  const disabled = new Set(agentCliPrefs.getDisabledAgents({ file: prefsFile, cacheFile, disabledAgents }));
  const result = { ok: true, cacheFile, generatedAt: cache.generatedAt || 0, agents: {} };
  for (const agent of agents) {
    const entry = cache.agents[agent];
    result.agents[agent] = _applyDisabled(_publicEntryForAgent(agent, entry, envPath), disabled, agent);
    result[agent] = !!result.agents[agent].available && !result.agents[agent].stale;
  }
  return result;
}

// True when `cmd` is an absolute path to a known agent CLI that the cache itself
// discovered (its chosen path or any candidate). Such a stored path is a launch
// the cache owns, so restore resolves it by name again instead of pinning it.
function isCachedAgentPath(cmd, {
  cacheFile = path.join(require('./data-dir').getDataDir(), 'agent-cli-cache.json'),
  agents = DEFAULT_AGENTS,
} = {}) {
  if (!cmd || typeof cmd !== 'string' || !cmd.includes('/')) return false;
  const base = path.basename(cmd);
  if (!agents.includes(base)) return false;
  const entry = _readCache(cacheFile).agents[base];
  if (!entry) return false;
  if (entry.path === cmd) return true;
  return Array.isArray(entry.candidates) && entry.candidates.some((c) => c && c.path === cmd);
}

function resolveCliCommand(cmd, {
  cacheFile = path.join(require('./data-dir').getDataDir(), 'agent-cli-cache.json'),
  agents = DEFAULT_AGENTS,
  env = process.env,
  now = Date.now(),
  extraBinDirs,
  preferCandidate,
  platform = process.platform,
} = {}) {
  if (!cmd || typeof cmd !== 'string') return cmd;
  const base = path.basename(cmd);
  if (!agents.includes(base)) return cmd;

  // Absolute or relative paths are already explicit. Use them when valid; if
  // a persisted CTM task points at a removed CLI path, recover via PATH.
  if (cmd.includes('/') && _statFingerprint(cmd) && !isCachedAgentPath(cmd, { cacheFile, agents })) return cmd;

  const available = getAvailableAgents({ cacheFile, agents, env, now, extraBinDirs, preferCandidate, platform });
  const entry = available.agents[base];
  return entry?.available && entry.path ? entry.path : cmd;
}

// Map a CTM agentType to the CLI binary name the cache discovers under. Kept
// self-contained (no dependency on lib/agent-capabilities.js) since this is a
// low-level discovery primitive; the mapping only needs to track the small,
// stable set of provider CLI names.
function _cliBinForAgentType(agentType) {
  const type = String(agentType || '').trim().toLowerCase().replace(/_/g, '-');
  if (!type) return null;
  if (type === 'claude' || type === 'claude-code') return 'claude';
  if (type === 'codex') return 'codex';
  if (type === 'gemini' || type === 'gemini-cli') return 'gemini';
  if (type === 'opencode' || type === 'open-code' || type === 'opencode-cli') return 'opencode';
  if (type === 'cursor' || type === 'cursor-agent' || type === 'cursor-cli') return 'cursor-agent';
  return type;
}

// Provider-agnostic resolvability check consumed by lib/resume-preflight.js.
// Reuses the existing discovery (getAvailableAgents / PATH scan +
// _extraBinDirs fallbacks) — never spawns, never rewrites discovery.
function isAgentCliAvailable(agentType, opts = {}) {
  const bin = _cliBinForAgentType(agentType);
  const label = String(agentType || '').trim() || 'agent';
  if (!bin) {
    return {
      ok: false,
      code: 'agent_cli_not_found',
      message: `Cannot resolve a CLI for unknown agent type "${label}".`,
    };
  }

  const {
    cacheFile = path.join(require('./data-dir').getDataDir(), 'agent-cli-cache.json'),
    agents = DEFAULT_AGENTS.includes(bin) ? DEFAULT_AGENTS : DEFAULT_AGENTS.concat(bin),
    env = process.env,
    now = Date.now(),
    extraBinDirs,
    preferCandidate,
    platform = process.platform,
    prefsFile,
    disabledAgents,
  } = opts || {};

  const available = getAvailableAgents({ cacheFile, agents, env, now, extraBinDirs, preferCandidate, platform, prefsFile, disabledAgents });
  const entry = available.agents[bin];
  // The owner turned this INSTALLED agent off (`entry.disabled`
  // implies `entry.present` — see _applyDisabled). Deterministic — a re-plan never changes the answer —
  // and DISTINCT from `agent_cli_not_found`/`agent_cli_updating`, so a resume refuses with
  // `agent_disabled` and never retries or offers the "install it" card.
  if (entry && entry.disabled) {
    return {
      ok: false,
      code: 'agent_disabled',
      deterministic: true,
      message: `The ${label} CLI ("${bin}") is turned off on this host. Re-enable it in Settings, or clear it from CTM_DISABLED_AGENTS, to launch or resume it.`,
    };
  }
  if (entry && entry.available && entry.path) {
    return { ok: true, path: entry.path };
  }

  // Before calling this a genuine miss, look for npm's retired sibling beside where
  // the binary should be. A miss WITH that evidence is a reinstall in flight — a transient,
  // non-deterministic condition — never the "install it" card.
  const inFlight = findAgentCliInstallInFlight(bin, { env, extraBinDirs, platform, pathext: opts?.pathext });
  if (inFlight) {
    return {
      ok: false,
      code: 'agent_cli_updating',
      retiredSibling: inFlight.path,
      message:
        `The ${label} CLI ("${bin}") is being reinstalled on this host ` +
        `(${inFlight.path} is npm's in-flight copy).`,
    };
  }

  return {
    ok: false,
    code: 'agent_cli_not_found',
    message:
      `The ${label} CLI ("${bin}") was not found on this host. Install it, or make sure it is on ` +
      `PATH (or one of CTM's standard fallback bin dirs), then retry.`,
  };
}

module.exports = {
  CACHE_VERSION,
  DEFAULT_AGENTS,
  discoverAgent,
  getAvailableAgents,
  getCachedAvailableAgents,
  resolveCliCommand,
  isCachedAgentPath,
  isAgentCliAvailable,
  // The detector, the shared candidate-dir list and the agentType → bin mapping.
  findAgentCliInstallInFlight,
  candidateBinDirsForEnv,
  cliBinForAgentType: _cliBinForAgentType,
  _pathHash,
  _findOnPath,
  _statFingerprint,
  _extraBinDirs,
  _cliBinForAgentType,
};

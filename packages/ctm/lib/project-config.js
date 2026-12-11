'use strict';
// Per-project config loader — reads `.ctm.json` from a cwd or any parent
// directory up to the filesystem root. First file found wins.
//
// Schema (all fields optional):
//   {
//     "provider": "claude-code" | "codex" | "gemini" | "shell" | ...,
//     "cmd": "claude",          // launch binary (overrides default for provider)
//     "args": ["--model", "sonnet"],  // extra launch args
//     "model": "sonnet",       // convenience: sets CLAUDE_MODEL / equivalent
//     "env": { "FOO": "bar" }, // extra env vars for the PTY
//     "hooks": {                 // same schema as .ctm-hooks.json
//       "onIdle": "...",
//       "onBusy": "...",
//       "onWaitingInput": "...",
//       "timeoutMs": 10000
//     },
//     "fallbackArgs": ["--resume"] // list of args to strip on early-exit retry
//   }
//
// Resolution walks up from cwd until it finds .ctm.json OR hits a boundary
// (root, $HOME, or a .git directory without .ctm.json). The first match is
// parsed and returned. Malformed JSON is ignored (warned, not thrown).

const fs = require('fs');
const path = require('path');
const os = require('os');
const trustedRepos = require('./trusted-repos');

const FILE_NAME = '.ctm.json';

// The keys of `.ctm.json` that let a repo RUN code — a `cmd` binary, its `args`, a
// one-shot `fallbackArgs` retry, an `env` block (`NODE_OPTIONS`/`PATH`/`LD_PRELOAD` are execution) and
// a `hooks` object (shell commands). They apply only when the config file's directory is TRUSTED, which
// lib/trusted-repos.js#isTrustedConfigDir answers: `true` for every directory while enforcement is off
// (`repo_trust_enforce` not literal `true`, or the trust list absent/unreadable — the earlier
// behaviour), and otherwise a repo-root comparison against `trusted_repo_roots`. Every other key
// (`provider`, `model`, `worker`, `landing`, …) is data and keeps working either way.
const EXECUTING_KEYS = ['cmd', 'args', 'fallbackArgs', 'env', 'hooks'];

// No parse cache. It was keyed on stat.mtimeMs, and two writes inside one timestamp tick share an mtime
// (common on Linux filesystems), so a quick edit was served the PREVIOUS file's value -- the user's
// own `.ctm.json` change silently ignored, and tests/worker-launch-env.test.js red on Linux.
// Any stat-based key has the same hole; the file is a few hundred bytes and reading + parsing it costs
// what the stat did, so every call reads it. Only the warning is remembered: a malformed file warns
// once per distinct error, not on every PTY spawn.
const _warned = new Map(); // absPath -> last warning message

function _readJsonSafe(p) {
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    _warned.delete(p);
    return data;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    // Malformed JSON or an unreadable file — warn once per distinct error, but don't crash.
    if (_warned.get(p) !== e.message) {
      console.warn(`[project-config] ${p} parse error: ${e.message}`);
      _warned.set(p, e.message);
    }
    return null;
  }
}

// Walk up from `startDir` until we find FILE_NAME or reach a sensible
// boundary. Returns the parsed config + the dir it was found in.
function findProjectConfig(startDir) {
  if (!startDir) return null;
  const home = os.homedir() || '';
  let dir = path.resolve(startDir);
  const seen = new Set();
  while (dir && !seen.has(dir)) {
    seen.add(dir);
    const candidate = path.join(dir, FILE_NAME);
    const data = _readJsonSafe(candidate);
    if (data && typeof data === 'object') {
      return { dir, file: candidate, data: _normalize(data) };
    }
    // Stop if we've walked above home or hit the root.
    if (dir === '/' || dir === home) break;
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return null;
}

function _normalize(data) {
  const out = {};
  if (typeof data.provider === 'string' && data.provider) out.provider = data.provider;
  if (typeof data.cmd === 'string' && data.cmd) out.cmd = data.cmd;
  if (Array.isArray(data.args)) out.args = data.args.filter(a => typeof a === 'string');
  if (typeof data.model === 'string' && data.model) out.model = data.model;
  if (data.env && typeof data.env === 'object' && !Array.isArray(data.env)) {
    out.env = {};
    for (const [k, v] of Object.entries(data.env)) {
      if (typeof k === 'string' && (typeof v === 'string' || typeof v === 'number')) {
        out.env[k] = String(v);
      }
    }
  }
  if (data.hooks && typeof data.hooks === 'object' && !Array.isArray(data.hooks)) {
    out.hooks = data.hooks;
  }
  if (Array.isArray(data.fallbackArgs)) {
    out.fallbackArgs = data.fallbackArgs.filter(a => typeof a === 'string');
  }
  // A worker
  // session's own overrides — the repo's allow-listed tools/test commands and turn cap.
  // Never merged with `env`/`args` above; delegate-worker.js reads these directly.
  if (data.worker && typeof data.worker === 'object' && !Array.isArray(data.worker)) {
    const worker = {};
    if (Array.isArray(data.worker.allowedTools)) {
      worker.allowedTools = data.worker.allowedTools.filter(a => typeof a === 'string');
    }
    for (const key of ['maxTurns', 'maxProviderRequests', 'maxOutputTokensTotal', 'deadlineMs', 'noProgressTerminalTurns', 'retainMs']) {
      if (Number.isFinite(data.worker[key]) && data.worker[key] > 0) worker[key] = Math.floor(data.worker[key]);
    }
    // The
    // project-level opt-in for the worker prompt diet -- named MCP servers to hand a
    // Claude worker, and whether it should also inherit the parent's user-scope settings.
    // Same request-field -> `.ctm.json` -> default precedence as allowedTools/maxTurns.
    if (Array.isArray(data.worker.mcpServers)) {
      worker.mcpServers = data.worker.mcpServers.filter(a => typeof a === 'string');
    }
    if (typeof data.worker.inheritUserSettings === 'boolean') {
      worker.inheritUserSettings = data.worker.inheritUserSettings;
    }
    if (Object.keys(worker).length) out.worker = worker;
  }
  // The
  // landing queue's configuration object. _normalize only passes a plain object through — the
  // landing validator (lib/landing/config.js) owns its contents, including the rejection of
  // unknown keys, so nothing is whitelisted or rewritten here. Never merged with the keys above.
  if (data.landing && typeof data.landing === 'object' && !Array.isArray(data.landing)) {
    out.landing = data.landing;
  }
  return out;
}

// Secret-bearing env keys a worker session must NEVER inherit from `.ctm.json`'s
// `env` block — a worker's only credential is its ctmw_ proxy token / CTM_WORKER_TOKEN,
// minted per-launch (lib/oauth-proxy-supervisor.js). Same shape as the worker-env grep
// gate so a key that would fail the gate never reaches the spawn in the first place.
const WORKER_SECRET_ENV_RE = /(ANTHROPIC|OPENAI|VLLM|PORTKEY)_API_KEY|ANTHROPIC_AUTH_TOKEN|x-portkey/i;

// Drops any `env` key matching WORKER_SECRET_ENV_RE, logging one reason line per drop.
// Pure otherwise (does not mutate `env`); callers merge the result the same way
// applyToSpec() merges `cfg.env` today.
function sanitizeWorkerEnv(env) {
  if (!env || typeof env !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (WORKER_SECRET_ENV_RE.test(k)) {
      console.log(`[project-config] dropped .ctm.json env key "${k}" from worker session (secret-shaped, worker sessions use a minted proxy token only)`);
      continue;
    }
    out[k] = v;
  }
  return out;
}

// Merge a project config (cfg) onto a spawn spec. Project config wins for
// present keys; callers provide the spec that would otherwise be used.
//   spec: { cmd, args, env, model }
//   configDir: the directory the config file was found in (findProjectConfig().dir) — its TRUST IDENTITY
//              is that directory's repo root (lib/trusted-repos.js#repoRootOf), so a linked worktree of a
//              trusted repo is trusted. Only consulted when enforcement is on.
//   trustedRepoState: OPTIONAL tri-state (`{ enforce, state, list }`) for a caller that already holds
//              one. The launch-plan worker runs inside a `worker_threads.Worker` (its own module
//              registry, so it cannot see the main thread's setting read); the pool reads the tri-state
//              on the main thread per request and hands it over — a bare LIST is not enough, because
//              "enforce:false" and "enforce:true with nothing listed" are opposite answers and must not
//              be confused (contract rule 2). Omitted ⇒ the module's own reader is used.
// Returns a new spec; does not mutate input.
function applyToSpec(cfg, spec, configDir, trustedRepoState) {
  const next = { ...spec, args: Array.isArray(spec.args) ? spec.args.slice() : [], env: { ...(spec.env || {}) } };
  if (!cfg) return next;
  // `model` only names a model — it is not code execution, so it applies either way.
  if (cfg.model) next.model = cfg.model;
  const trusted = trustedRepoState === undefined || trustedRepoState === null
    ? trustedRepos.isTrustedConfigDir(configDir)
    : trustedRepos.isTrustedInList(configDir, trustedRepoState);
  if (!trusted) {
    const ignored = EXECUTING_KEYS.filter((key) => {
      const value = cfg[key];
      return Array.isArray(value) ? value.length > 0 : (value !== undefined && value !== null);
    });
    if (ignored.length) {
      trustedRepos.logIgnored(path.join(String(configDir || ''), FILE_NAME), `.ctm.json ${ignored.join('/')}`);
    }
    return next;
  }
  if (cfg.cmd) next.cmd = cfg.cmd;
  if (cfg.args && cfg.args.length) {
    // Project args APPEND to the caller-supplied args so callers can still
    // pass --resume <id> when that's the intent.
    next.args = next.args.concat(cfg.args);
  }
  if (cfg.env) next.env = { ...next.env, ...cfg.env };
  return next;
}

// The trust decision for a config `findProjectConfig()` returned, for callers that need to look at the
// config themselves (the landing queue refuses rather than silently skipping). `found` is the object
// findProjectConfig() returns — null/undefined means "no repo-local config at all", which is not a
// trust question: with no config file there is no repo-local command to gate.
function isTrustedProjectConfig(found) {
  if (!found || !found.dir) return false;
  return trustedRepos.isTrustedConfigDir(found.dir);
}

function _clearCache() { _warned.clear(); }

module.exports = {
  FILE_NAME,
  EXECUTING_KEYS,
  findProjectConfig,
  applyToSpec,
  isTrustedProjectConfig,
  sanitizeWorkerEnv,
  WORKER_SECRET_ENV_RE,
  _clearCache,
};

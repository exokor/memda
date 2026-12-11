'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { execFile } = require('child_process');
// The win32 launch seam -- a `.cmd`/`.bat` agent shim is wrapped for %ComSpec% here, the
// same rule lib/ctm-plugin.js#defaultRunCli applies.
const { resolveCommand } = require('@memda/shared/platform/shell.js');
const agentCliCache = require('./agent-cli-cache');
const { detectInstallSource, classifyInstall, resolveUpgrade } = require('./agent-upgrade-planner');
const { AGENT_DEFINITIONS, DEFAULT_AGENT_IDS } = require('./agent-definitions');
// The live-sensitive install modes, shared with the automatic-update tick.
const { LIVE_SENSITIVE_MODES } = require('./agent-auto-update');
const jobs = require('./agent-upgrade-jobs');
const { redactOutput, getUpgradeJob, listUpgradeJobs, _upgradeJobs, _upgradeEnv } = jobs;

// History: 4 added per-row qualification fields, 5 added a qualification-table revision stamp so a
// moved table recomputed a cached row. 6 removes both (
// a row carries no per-version approval state, so a schema-4/5 cache -- including one
// still holding qualification rows -- is recomputed and can never be served.
const CACHE_VERSION = 6;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_REGISTRY_BASE_URL = 'https://registry.npmjs.org';
const DEFAULT_VERSION_TIMEOUT_MS = 2500;
const DEFAULT_REGISTRY_TIMEOUT_MS = 3000;
const DEFAULT_UPGRADE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_LATEST_TEXT_BYTES = 512 * 1024;
const SAFE_BREW_NAME = /^[A-Za-z0-9@._+-]+$/;

function _readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function _writeJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n');
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

// normalizeSemver/compareSemver live in the leaf module lib/semver-compare.js.
const { normalizeSemver, compareSemver } = require('./semver-compare');

function parseVersionText(stdout, stderr) {
  const primary = String(stdout || '');
  const primaryMatch = primary.match(/v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  if (primaryMatch) return primaryMatch[1].replace(/^v/, '');
  const combined = `${primary}\n${String(stderr || '')}`;
  const semverMatch = combined.match(/v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  if (semverMatch) return semverMatch[1].replace(/^v/, '');
  const buildMatch = combined.match(/\b(\d{4}\.\d{2}\.\d{2}-[0-9A-Za-z.-]+)\b/);
  return buildMatch ? buildMatch[1] : '';
}

function _trimOutput(text) {
  const value = String(text || '');
  if (Buffer.byteLength(value) <= MAX_OUTPUT_BYTES) return value;
  return value.slice(0, MAX_OUTPUT_BYTES) + '\n[output truncated]';
}

function runCommand(command, args, opts = {}) {
  const execFileImpl = opts.execFileImpl || execFile;
  const timeout = Number(opts.timeoutMs) || DEFAULT_VERSION_TIMEOUT_MS;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  let verbatim = false;
  if (platform === 'win32') {
    // A `.cmd`/`.bat` agent shim cannot be CreateProcess'ed directly -- Node refuses it with
    // EINVAL -- so the launch goes through the platform seam exactly as lib/ctm-plugin.js#defaultRunCli
    // does: a `.cmd` goes out through `%ComSpec% /d /s /c …` with windowsVerbatimArguments. The
    // parameters are REASSIGNED (not re-declared) so the execFile call below stays this module's one
    // launch site. POSIX never enters this branch, so its launch is byte-identical to before.
    try {
      const resolved = resolveCommand(command, args || [], { platform, env });
      command = resolved.file;
      args = resolved.args;
      verbatim = resolved.verbatim === true;
    } catch (error) {
      // HANDLE: an unresolvable CLI is reported as THIS command's failure, never as a rejection.
      return Promise.resolve({ ok: false, error: (error && error.message) || String(error), code: (error && error.code) || 'COMMAND_NOT_FOUND', signal: '', stdout: '', stderr: '' });
    }
  }
  return new Promise((resolve) => {
    const child = execFileImpl(command, args || [], {
      encoding: 'utf8',
      timeout,
      maxBuffer: MAX_OUTPUT_BYTES,
      env,
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        error: error ? (error.message || String(error)) : '',
        code: error && typeof error.code !== 'undefined' ? error.code : 0,
        signal: error && error.signal ? error.signal : '',
        stdout: _trimOutput(stdout),
        stderr: _trimOutput(stderr),
      });
    });
    // An updater that reads stdin must see EOF, not wait on a pipe nobody writes to.
    if (opts.closeStdin && child && child.stdin && typeof child.stdin.end === 'function') child.stdin.end();
  });
}

function _registryPackageUrl(packageName, registryBaseUrl) {
  const base = String(registryBaseUrl || DEFAULT_REGISTRY_BASE_URL).replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(packageName)}/latest`;
}

function _fetchBody(url, opts, accept, maxBytes) {
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_REGISTRY_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    const parsed = new URL(url);
    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.get(parsed, {
      headers: {
        Accept: accept,
        'User-Agent': 'ctm-agent-version-service',
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, parsed).toString();
        _fetchBody(next, opts, accept, maxBytes).then(resolve, reject);
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`registry_http_${res.statusCode}`));
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        if (Buffer.byteLength(raw) > maxBytes) {
          req.destroy(new Error('registry_response_too_large'));
        }
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(raw);
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('registry_timeout'));
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

async function fetchJson(url, opts = {}) {
  const raw = await _fetchBody(url, opts, 'application/json', MAX_OUTPUT_BYTES);
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`registry_json_parse_failed: ${e.message}`);
  }
}

function fetchText(url, opts = {}) {
  return _fetchBody(url, opts, 'text/plain, */*', MAX_LATEST_TEXT_BYTES);
}

// Resolves where "latest" comes from for the channel that owns the install. Returns null
// when this channel has no source (the row is then latest_unknown by design).
function _latestSpec(def, info) {
  const source = info && info.source;
  const spec = source && def.latest ? def.latest[source] : null;
  if (!spec) return null;
  if (spec.kind === 'brew-cask' || spec.kind === 'brew-formula') {
    const name = spec.kind === 'brew-cask' ? info.token : info.formula;
    if (!SAFE_BREW_NAME.test(String(name || ''))) return null;
    const api = spec.kind === 'brew-cask' ? 'cask' : 'formula';
    return { ...spec, url: `https://formulae.brew.sh/api/${api}/${encodeURIComponent(name)}.json`, label: `brew:${name}` };
  }
  if (spec.kind === 'npm') return { ...spec, label: `npm:${spec.package}` };
  if (spec.kind === 'install-script') return { ...spec, label: `script:${spec.url}` };
  return null;
}

async function _latestVersion(def, info, opts) {
  const spec = _latestSpec(def, info);
  if (!spec) return { version: '', source: 'none', channel: '', error: '' };
  const channel = info.source;
  const timeoutMs = opts.registryTimeoutMs || DEFAULT_REGISTRY_TIMEOUT_MS;
  const fetchJsonImpl = opts.fetchJsonImpl || fetchJson;
  const fetchTextImpl = opts.fetchTextImpl || fetchText;
  let url = spec.url || '';
  try {
    let version = '';
    if (spec.kind === 'npm') {
      url = _registryPackageUrl(spec.package, opts.registryBaseUrl);
      const body = await fetchJsonImpl(url, { timeoutMs });
      version = body && body.version;
    } else if (spec.kind === 'brew-cask') {
      const body = await fetchJsonImpl(url, { timeoutMs });
      version = body && body.version;
    } else if (spec.kind === 'brew-formula') {
      const body = await fetchJsonImpl(url, { timeoutMs });
      version = body && body.versions && body.versions.stable;
    } else {
      const text = await fetchTextImpl(url, { timeoutMs });
      const match = String(text || '').match(spec.pattern);
      version = match && match[1];
    }
    // A cask version can carry a build suffix ("0.158.0,abc"); keep the part before the comma.
    version = String(version || '').split(',')[0].replace(/^v/, '');
    return { version, source: spec.label, channel, url, error: version ? '' : 'latest_parse_failed' };
  } catch (e) {
    return { version: '', source: spec.label, channel, url, error: e && e.message ? e.message : String(e) };
  }
}

function _deriveStatus(installedVersion, latestVersion, available) {
  if (!available) return { status: 'missing', hasUpdate: false };
  if (!installedVersion) return { status: 'version_unknown', hasUpdate: false };
  if (!latestVersion) return { status: 'latest_unknown', hasUpdate: false };
  const comparison = compareSemver(installedVersion, latestVersion);
  if (comparison === null) return { status: 'latest_unknown', hasUpdate: false };
  if (comparison < 0) return { status: 'update_available', hasUpdate: true };
  if (comparison > 0) return { status: 'ahead', hasUpdate: false };
  return { status: 'current', hasUpdate: false };
}

// A definition may name the install it owns (`def.installIdentity`). Path discovery is
// name-based, and one of these names is not unique on this host -- homebrew/core's `dsh` is the
// unrelated "Dancer's shell" -- so an entry whose realpath (or path) is outside the owning package is
// NOT this CLI. Such an entry reads as not installed, which also keeps its `--version` unprobed: the
// wrong tool's version must never render as this agent's row. The rule is the one
// lib/hermetic-agent-launch-guard.js applies to the dsh entrypoint.
function _installIdentityHolds(def, entry) {
  if (!def.installIdentity || !entry || !entry.available) return true;
  // The realpath decides when discovery resolved one: a symlink's own path proves nothing.
  return def.installIdentity.test(String(entry.realpath || entry.path || ''));
}

async function _checkAgent(def, availability, opts) {
  const discovered = availability && availability.agents ? availability.agents[def.cli] : null;
  const entry = _installIdentityHolds(def, discovered) ? discovered : null;
  const available = !!(entry && entry.available && !entry.stale);
  let versionResult = { ok: false, stdout: '', stderr: '', error: '' };
  let installedVersion = '';
  if (available) {
    try {
      versionResult = await runCommand(entry.path || def.cli, def.versionArgs || ['--version'], {
        execFileImpl: opts.execFileImpl,
        timeoutMs: opts.versionTimeoutMs || DEFAULT_VERSION_TIMEOUT_MS,
        env: opts.env || process.env,
        platform: opts.platform,
      });
      installedVersion = parseVersionText(versionResult.stdout, versionResult.stderr);
    } catch (error) {
      // HANDLE: a probe that throws or rejects -- a synchronous win32 `.cmd` EINVAL before
      // the seam fix, or any unexpected fault -- is THIS row's error. The row is still built and the
      // endpoint still answers 200; `runCommand` resolves its own reported failures, so this is a backstop.
      versionResult = { ok: false, stdout: '', stderr: '', error: (error && error.message) || String(error) };
    }
  }
  const info = classifyInstall(entry, def);
  const latest = await _latestVersion(def, info, opts);
  const derived = _deriveStatus(installedVersion, latest.version, available);
  const upgrade = await resolveUpgrade(def, entry, latest.version, opts, runCommand);
  const canUpgrade = available && !!upgrade.upgradeExec;
  return {
    id: def.id,
    cli: def.cli,
    name: def.name,
    available,
    path: entry && entry.path ? entry.path : null,
    realpath: entry && entry.realpath ? entry.realpath : null,
    otherInstalls: ((entry && entry.candidates) || []).filter((c) => !c.preferred).map((c) => ({ path: c.path, realpath: c.realpath })),
    installSource: upgrade.installSource,
    installedVersion,
    latestVersion: latest.version || '',
    latestSource: latest.source || '',
    latestUrl: latest.url || '',
    latestChannel: latest.channel || '',
    status: derived.status,
    hasUpdate: derived.hasUpdate,
    canUpgrade,
    upgradeMode: upgrade.upgradeMode,
    upgradeCommand: upgrade.upgradeCommand,
    upgradeExec: upgrade.upgradeExec,
    manual: upgrade.manual,
    versionError: available && !installedVersion ? (versionResult.error || 'version_parse_failed') : '',
    latestError: latest.error || '',
  };
}


/** The row ONE agent's unexpected failure produces, so the per-agent `Promise.all` can
 *  never fail the whole endpoint. Same keys as `_checkAgent`'s row; the error rides on `versionError`
 *  and the status is `error` because the agent's real state could not be established at all. */
function _agentFailureRow(def, error) {
  return {
    id: def.id,
    cli: def.cli,
    name: def.name,
    available: false,
    path: null,
    realpath: null,
    otherInstalls: [],
    installSource: '',
    installedVersion: '',
    latestVersion: '',
    latestSource: '',
    latestUrl: '',
    latestChannel: '',
    status: 'error',
    hasUpdate: false,
    canUpgrade: false,
    upgradeMode: '',
    upgradeCommand: '',
    upgradeExec: null,
    manual: null,
    versionError: (error && error.message) || String(error),
    latestError: '',
  };
}

function _statusMap(rows) {
  const map = {};
  for (const row of rows || []) {
    if (row && row.id) map[row.id] = row;
  }
  return map;
}

async function checkAgentVersions(opts = {}) {
  const now = Number(opts.now) || Date.now();
  const agentIds = Array.isArray(opts.agentIds) && opts.agentIds.length ? opts.agentIds : DEFAULT_AGENT_IDS;
  const defs = agentIds.map((id) => AGENT_DEFINITIONS[id]).filter(Boolean);
  const cliBins = defs.map((def) => def.cli);
  const availability = (opts.availabilityImpl || agentCliCache.getAvailableAgents)({
    cacheFile: opts.cliCacheFile,
    agents: cliBins,
    env: opts.env || process.env,
    now,
    extraBinDirs: opts.extraBinDirs,
    rescan: !!opts.force,
  });
  // `Promise.all` over a per-agent guard -- ONE agent's unexpected failure is that row's
  // error, never the whole endpoint's (before this, a single `.cmd` probe's EINVAL returned 400 for
  // every agent). `_checkAgent` already absorbs a probe failure, so this catch is the last backstop.
  const agents = await Promise.all(defs.map(async (def) => {
    try {
      return await _checkAgent(def, availability, opts);
    } catch (error) {
      // HANDLE: reported on the row itself; the response stays 200 with the other agents intact.
      return _agentFailureRow(def, error);
    }
  }));
  const updateCount = agents.filter((agent) => agent.hasUpdate).length;
  return {
    ok: true,
    version: CACHE_VERSION,
    generatedAt: now,
    cached: false,
    updateCount,
    agents: _statusMap(agents),
  };
}

/**
 * The six-hour versions cache is only trustworthy while it still agrees with the
 * CLI cache — `checkAgentVersions` derives every row's `available`/`path` from `agent-cli-cache.json`
 * (the authority on what is installed), so a report written before a CLI was installed, or after one
 * was removed, disagrees with it. Serving that report would be wrong: a just-installed Claude Code
 * read as `missing` (`path:null`, `status:"missing"`) until the TTL expired, while `available-agents`
 * and the CLI cache itself already had it. Reads exactly what `checkAgentVersions` reads (the same
 * `availabilityImpl` DI seam, `agent-cli-cache.js#getAvailableAgents` by default) and derives each
 * verdict the same way `_checkAgent` does — one rule, so there is nothing to disagree with. `false`
 * means "recompute"; the caller then serves a fresh report and rewrites the cache.
 */
function _cachedReportAgreesWithCliCache(cached, agentIds, opts, now) {
  const defs = agentIds.map((id) => AGENT_DEFINITIONS[id]).filter(Boolean);
  const readAvailability = opts.availabilityImpl || agentCliCache.getAvailableAgents;
  const availability = readAvailability({
    cacheFile: opts.cliCacheFile,
    agents: defs.map((def) => def.cli),
    env: opts.env || process.env,
    now,
    extraBinDirs: opts.extraBinDirs,
    rescan: false,
  });
  return defs.every((def) => {
    const row = cached.agents[def.id];
    // A row the cache no longer carries (a newly requested agent) is not "in agreement" — recompute.
    if (!row) return false;
    const discovered = availability && availability.agents ? availability.agents[def.cli] : null;
    const entry = _installIdentityHolds(def, discovered) ? discovered : null;
    return row.available === !!(entry && entry.available && !entry.stale)
      && (row.path || null) === (entry && entry.path ? entry.path : null);
  });
}

async function getAgentVersionStatus(opts = {}) {
  const now = Number(opts.now) || Date.now();
  const ttlMs = Number(opts.ttlMs) || DEFAULT_TTL_MS;
  const agentIds = Array.isArray(opts.agentIds) && opts.agentIds.length ? opts.agentIds : DEFAULT_AGENT_IDS;
  if (!opts.force && opts.cacheFile) {
    const cached = _readJson(opts.cacheFile);
    // A hit is schema + TTL + agents, and agreement with the CLI cache: nothing in this status
    // is pinned to a build-time table, so there is no second stamp to compare (a schema-5 row
    // recomputes below on `version`). The CLI-cache read is the same one `checkAgentVersions` makes
    // and is cache-file + per-agent stat only, so a plain hit stays cheap.
    if (cached && cached.version === CACHE_VERSION && cached.generatedAt && now - cached.generatedAt < ttlMs && cached.agents
      && _cachedReportAgreesWithCliCache(cached, agentIds, opts, now)) {
      return { ...cached, cached: true };
    }
  }
  const status = await checkAgentVersions({ ...opts, now });
  if (opts.cacheFile) {
    try { _writeJson(opts.cacheFile, status); } catch (e) {
      return { ...status, cacheError: e && e.message ? e.message : String(e) };
    }
  }
  return status;
}

function _getDefinition(agentId) {
  const def = AGENT_DEFINITIONS[String(agentId || '')];
  if (!def) throw new Error('unknown_agent');
  return def;
}

// The live-session predicate the auto tick already uses, injected by server.js from the
// same derivation (lib/agent-auto-update.js liveAgentIds/liveSessionsFor). Uninjected (a dev
// instance, a unit test) reads as "no live sessions", which is the pre- plan exactly.
let _liveSessions = {
  liveSessionAgents: () => new Set(),
  liveSessionsFor: () => [],
};

/** server.js injects `{ liveSessionAgents, liveSessionsFor }`; no argument restores the no-op default. */
function configureLiveSessions(deps) {
  _liveSessions = {
    liveSessionAgents: typeof (deps && deps.liveSessionAgents) === 'function' ? deps.liveSessionAgents : () => new Set(),
    liveSessionsFor: typeof (deps && deps.liveSessionsFor) === 'function' ? deps.liveSessionsFor : () => [],
  };
}

/** `[{ id, title, agent }]` for the live sessions of this agent; `[]` when nothing is live. */
function _liveSessionsFor(def, deps) {
  const live = deps || _liveSessions;
  let agents;
  // HANDLE: naming the sessions is advisory — a broken session reader must never fail the plan.
  try { agents = live.liveSessionAgents(); } catch (e) { return []; }
  if (!agents || typeof agents.has !== 'function' || !agents.has(def.id)) return [];
  try {
    const sessions = live.liveSessionsFor(def.id);
    return Array.isArray(sessions) ? sessions : [];
  } catch (e) {
    // HANDLE: same — an unreadable session list degrades to "nothing to name".
    return [];
  }
}

function buildUpgradePlan(agentId, statusPayload, liveDeps) {
  const def = _getDefinition(agentId);
  const row = statusPayload && statusPayload.agents ? statusPayload.agents[def.id] : null;
  if (!row || !row.available) throw new Error('agent_not_available');
  if (row.manual) {
    const error = new Error('upgrade_requires_manual_step');
    error.manual = row.manual;
    throw error;
  }
  const exec = row.upgradeExec;
  if (!exec || !exec.command || !Array.isArray(exec.args)) throw new Error('upgrade_not_supported_for_install_source');
  const command = exec.command;
  const args = exec.args.slice();
  const commandKind = row.upgradeMode || '';
  const commandLabel = row.upgradeCommand || '';
  // An install mode whose upgrade replaces files a running session executes from.
  const liveSensitive = LIVE_SENSITIVE_MODES.has(commandKind);
  const liveSessions = liveSensitive ? _liveSessionsFor(def, liveDeps) : [];
  return {
    ok: true,
    agent: def.id,
    name: def.name,
    currentVersion: row.installedVersion || '',
    latestVersion: row.latestVersion || '',
    status: row.status || '',
    hasUpdate: !!row.hasUpdate,
    installSource: row.installSource || '',
    binaryPath: row.path || '',
    command,
    args,
    commandKind,
    commandLabel,
    liveSensitive,
    liveSessions,
    changes: [
      { description: row.latestVersion ? `Upgrade ${def.name} from ${row.installedVersion || 'unknown'} to ${row.latestVersion}` : `Run ${def.name}'s updater to check for the latest version` },
      { description: `Command: ${commandLabel || [path.basename(command)].concat(args).join(' ')}` },
    ],
  };
}

/** The shared refusal shape for a live-sensitive upgrade the caller has not confirmed. */
function _liveSessionsRefusal(plan) {
  const liveSessions = Array.isArray(plan.liveSessions) ? plan.liveSessions : [];
  if (!liveSessions.length) return null;
  return { ok: false, error: 'upgrade_live_sessions', liveSessions };
}

async function upgradeAgentVersion(agentId, opts = {}) {
  const status = opts.statusPayload || await getAgentVersionStatus({ ...opts, force: false });
  const plan = buildUpgradePlan(agentId, status);
  if (opts.confirmLive !== true) {
    const refusal = _liveSessionsRefusal(plan);
    if (refusal) return refusal;
  }
  const result = await runCommand(plan.command, plan.args, {
    execFileImpl: opts.execFileImpl,
    timeoutMs: opts.upgradeTimeoutMs || DEFAULT_UPGRADE_TIMEOUT_MS,
    env: _upgradeEnv(opts.env, plan.commandKind),
    platform: opts.platform,
    closeStdin: true,
  });
  if (!result.ok) {
    const error = new Error(result.error || 'upgrade_failed');
    error.result = result;
    error.plan = plan;
    throw error;
  }
  const refreshed = opts.skipRefresh
    ? null
    : await getAgentVersionStatus({ ...opts, force: true });
  return {
    ok: true,
    plan,
    result,
    refreshed,
  };
}

let _onJobEnd = null;
/** server.js registers one callback, invoked with the job snapshot when any upgrade job ends. */
function setUpgradeJobEndHandler(fn) { _onJobEnd = typeof fn === 'function' ? fn : null; }
const { startUpgradeJob } = jobs.createJobRunner({
  getAgentVersionStatus, buildUpgradePlan, onJobEnd: (job) => { if (_onJobEnd) _onJobEnd(job); },
});

module.exports = {
  AGENT_DEFINITIONS,
  CACHE_VERSION,
  DEFAULT_AGENT_IDS,
  compareSemver,
  normalizeSemver,
  parseVersionText,
  redactOutput,
  looksLikePrompt: jobs.looksLikePrompt,
  detectInstallSource,
  checkAgentVersions,
  getAgentVersionStatus,
  buildUpgradePlan,
  configureLiveSessions,
  upgradeAgentVersion,
  startUpgradeJob,
  setUpgradeJobEndHandler,
  getUpgradeJob,
  listUpgradeJobs,
  _registryPackageUrl,
  fetchText,
  _upgradeJobs,
};

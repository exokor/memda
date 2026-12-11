'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function _dedupe(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const item = String(value || '').trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function _isExecutable(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() && !stat.isSymbolicLink()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function cliSearchDirs(env = process.env) {
  const home = env.HOME || os.homedir() || '';
  return _dedupe([
    ...(String(env.PATH || '').split(path.delimiter)),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    home && path.join(home, '.local', 'bin'),
    home && path.join(home, '.npm-global', 'bin'),
    home && path.join(home, '.yarn', 'bin'),
    home && path.join(home, '.bun', 'bin'),
    home && path.join(home, '.local', 'share', 'pnpm'),
  ]);
}

function cliSearchCandidates(name, options = {}) {
  const bin = String(name || '').trim();
  if (!bin) return [];
  const env = options.env || process.env;
  const explicit = String(options.explicitPath || '').trim();
  const fallbackOnMissingExplicit = options.fallbackOnMissingExplicit === true;
  const extraCandidates = Array.isArray(options.extraCandidates) ? options.extraCandidates : [];

  const candidates = [];
  if (explicit) {
    if (_isExecutable(explicit)) candidates.push(explicit);
    else if (!fallbackOnMissingExplicit) return [];
  }
  if (path.isAbsolute(bin) || bin.includes(path.sep)) candidates.push(bin);
  else {
    for (const dir of cliSearchDirs(env)) candidates.push(path.join(dir, bin));
    if (process.platform === 'win32') {
      for (const dir of cliSearchDirs(env)) {
        candidates.push(path.join(dir, `${bin}.cmd`), path.join(dir, `${bin}.exe`));
      }
    }
  }
  for (const extra of extraCandidates) {
    if (String(extra || '').trim()) candidates.push(extra);
  }
  return _dedupe(candidates).filter(_isExecutable);
}

// CTM keeps one chosen install per agent CLI in <data dir>/agent-cli-cache.json. Read it
// (small, sync, never throws) so Memda launches the same install CTM does.
function _cachedCliPath(name, options = {}) {
  const bin = String(name || '').trim();
  if (!bin || bin.includes(path.sep) || String(options.explicitPath || '').trim()) return null;
  try {
    const env = options.env || process.env;
    const dataDir = env.CTM_DATA_DIR || env.MEMDA_DATA_DIR || path.join(os.homedir(), '.memda', 'data');
    const cacheFile = options.cacheFile || path.join(path.resolve(dataDir), 'agent-cli-cache.json');
    const entry = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))?.agents?.[bin];
    if (entry && entry.available && typeof entry.path === 'string' && path.isAbsolute(entry.path) && _isExecutable(entry.path)) {
      return entry.path;
    }
  } catch { /* expected: cache absent or unparsable -- fall back to the search */ }
  return null;
}

function resolveCliBinary(name, options = {}) {
  return _cachedCliPath(name, options) || cliSearchCandidates(name, options)[0] || null;
}

function cliNotFoundMessage(name, installHint, envVar) {
  return `${name} CLI not found. ${installHint} Set ${envVar} to the absolute binary path if it is installed in a custom location. Searched PATH plus standard macOS user binary directories.`;
}

// One-shot CLI completions (summaries, titles, graders) run with only what the caller
// sent: no user/project settings, no MCP servers, no inherited cwd. Default ON in source;
// off only with MEMDA_CLI_ONESHOT_ISOLATED=0. Read through a parameter so the value is
// injectable in tests and does not add a raw process.env read site.
function oneShotIsolationEnabled(env = process.env) {
  return env.MEMDA_CLI_ONESHOT_ISOLATED !== '0';
}

module.exports = {
  cliSearchCandidates,
  cliSearchDirs,
  cliNotFoundMessage,
  oneShotIsolationEnabled,
  resolveCliBinary,
};

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function _string(value, max = 500) {
  return String(value || '').trim().slice(0, max);
}

function _readJson(filePath) {
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function buildInfoCandidateFiles(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const files = [
    env.CTM_BUILD_INFO_FILE,
    path.join(cwd, 'build-info.json'),
    path.resolve(__dirname, '..', '..', 'build-info.json'),
    path.resolve(__dirname, '..', 'build-info.json'),
  ].filter(Boolean);
  return Array.from(new Set(files.map((file) => path.resolve(String(file)))));
}

let _memoizedDefaultBuildInfo = null;

function readBuildInfo(options = {}) {
  const cacheable = options.cache !== false
    && options.noCache !== true
    && (!options.env || options.env === process.env)
    && !options.cwd
    && !options.repoRoot
    && !options.version
    && options.gitFallback === undefined;
  if (cacheable && _memoizedDefaultBuildInfo) return { ..._memoizedDefaultBuildInfo };
  const env = options.env || process.env;
  const files = buildInfoCandidateFiles(options);
  const fileInfo = files.map(_readJson).find(Boolean) || {};
  let version = _string(options.version || fileInfo.version || env.CTM_VERSION);
  if (!version) {
    try { version = _string(require('../package.json').version); } catch {}
  }
  let sha = _string(fileInfo.sha || fileInfo.gitSha || env.CTM_BUILD_SHA || env.GIT_SHA, 80);
  if (!sha && options.gitFallback !== false) {
    try {
      sha = _string(execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
        cwd: options.repoRoot || path.resolve(__dirname, '..', '..', '..'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      }), 80);
    } catch {}
  }
  const info = {
    version,
    sha,
    builtAt: _string(fileInfo.builtAt || fileInfo.built_at || env.CTM_BUILD_AT, 120),
    release: _string(fileInfo.release || fileInfo.releaseId || env.CTM_RELEASE_ID || env.CTM_RELEASE, 160),
    source: fileInfo && Object.keys(fileInfo).length ? 'build-info.json' : (sha ? 'git' : 'env'),
  };
  if (cacheable) _memoizedDefaultBuildInfo = { ...info };
  return info;
}

function resetBuildInfoCache() {
  _memoizedDefaultBuildInfo = null;
}

// The boot-time
// `[boot] build=<sha> node=<version>` banner line needs a single, narrowly-scoped sha lookup —
// deliberately NOT routed through readBuildInfo() above, whose build-info.json/env-var fallbacks
// and process-wide memoization make it a poor fit for "resolve once, fail closed to 'unknown'".
// Wrapped so ANY failure (no git binary, cwd outside a repo, detached HEAD, timeout,...) yields
// 'unknown' rather than throwing — this must never block or delay boot.
// `full: true` returns the 40-hex commit: fleet status compares the RUNNING commit against a full
// target sha (lib/fleet-hub.js), so an abbreviation there reads as "never restarted onto it".
function resolveBootBuildSha(repoRoot, execFileSyncImpl, { full = false } = {}) {
  try {
    const run = typeof execFileSyncImpl === 'function' ? execFileSyncImpl : execFileSync;
    const out = run('git', full ? ['rev-parse', 'HEAD'] : ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot || path.resolve(__dirname, '..', '..', '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const sha = _string(out, 40);
    return /^[0-9a-f]{4,40}$/i.test(sha) ? sha : 'unknown';
  } catch {
    return 'unknown';
  }
}

function writeBuildInfo(filePath, input = {}) {
  const target = path.resolve(String(filePath || 'build-info.json'));
  const payload = {
    version: _string(input.version),
    sha: _string(input.sha, 80),
    builtAt: _string(input.builtAt || new Date().toISOString(), 120),
    release: _string(input.release, 160),
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 });
  return { path: target, ...payload };
}

module.exports = {
  buildInfoCandidateFiles,
  readBuildInfo,
  resetBuildInfoCache,
  resolveBootBuildSha,
  writeBuildInfo,
};

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const _cache = new Map();
const CACHE_MAX_ENTRIES = 256;
const _cacheMetrics = { hits: 0, misses: 0, evictions: 0 };

function canonicalRepoKey(cwd, options = {}) {
  const requested = path.resolve(String(cwd || process.cwd()));
  const useCache = options.cache !== false && !options.execFileSync;
  if (useCache && _cache.has(requested)) {
    const cached = _cache.get(requested);
    _cache.delete(requested);
    _cache.set(requested, cached);
    _cacheMetrics.hits += 1;
    return cached;
  }
  _cacheMetrics.misses += 1;
  const run = options.execFileSync || execFileSync;
  const realpath = options.realpathSync || fs.realpathSync;
  let key;
  try {
    const output = String(run('git', [
      '-C', requested, 'rev-parse', '--show-toplevel', '--git-common-dir',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || '');
    const [topLevelText = '', commonDirText = ''] = output.trim().split(/\r?\n/);
    const topLevel = realpath(path.resolve(topLevelText || requested));
    const commonDir = realpath(path.resolve(requested, commonDirText || '.git'));
    // Ordinary repositories and all of their linked worktrees share the main
    // checkout's `<root>/.git`; retain the historical root-path repo key while
    // collapsing every linked worktree onto it. Unusual layouts (submodules,
    // bare repositories) use the canonical common metadata directory itself.
    key = path.basename(commonDir) === '.git'
      ? realpath(path.dirname(commonDir))
      : `git-common:${commonDir}`;
    if (!key) key = topLevel;
  } catch {
    try { key = realpath(requested); }
    catch { key = requested; }
  }
  if (useCache) {
    _cache.set(requested, key);
    while (_cache.size > CACHE_MAX_ENTRIES) {
      _cache.delete(_cache.keys().next().value);
      _cacheMetrics.evictions += 1;
    }
  }
  return key;
}

function clearRepoIdentityCache() {
  _cache.clear();
}

require('../lib/memory-inventory').registerCache('coding.repo-identity', {
  owner: 'coding/repo-identity',
  maxBytes: CACHE_MAX_ENTRIES * 4096,
  pressurePolicy: 'clear',
  getStats: () => ({
    entries: _cache.size,
    currentBytes: require('../lib/memory-inventory').estimateBytes(_cache),
    ..._cacheMetrics,
  }),
  clear: clearRepoIdentityCache,
});

module.exports = { canonicalRepoKey, clearRepoIdentityCache };

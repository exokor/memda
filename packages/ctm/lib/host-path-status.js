'use strict';

const fs = require('fs');
const path = require('path');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const DEFAULT_LIMIT = 250;
const DEFAULT_CONCURRENCY = 12;

function expandHostPath(value, home = homeDir() || '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return path.join(home, raw.slice(2));
  return raw;
}

function normalizeCandidatePaths(values, limit = DEFAULT_LIMIT) {
  if (!Array.isArray(values)) return [];
  const unique = [];
  const seen = new Set();
  for (const value of values) {
    const candidate = String(value || '').trim();
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    unique.push(candidate);
    if (unique.length >= limit) break;
  }
  return unique;
}

async function inspectHostPaths(values, options = {}) {
  const limit = Math.max(1, Number(options.limit) || DEFAULT_LIMIT);
  const concurrency = Math.max(1, Math.min(32, Number(options.concurrency) || DEFAULT_CONCURRENCY));
  const home = Object.prototype.hasOwnProperty.call(options, 'home') ? options.home : (homeDir() || '');
  const stat = options.stat || fs.promises.stat.bind(fs.promises);
  const candidates = normalizeCandidatePaths(values, limit);
  const results = new Array(candidates.length);
  let cursor = 0;

  async function worker() {
    for (;;) {
      const index = cursor++;
      if (index >= candidates.length) return;
      const candidate = candidates[index];
      let exists = false;
      let directory = false;
      try {
        const info = await stat(expandHostPath(candidate, home));
        exists = true;
        directory = !!(info && typeof info.isDirectory === 'function' && info.isDirectory());
      } catch {}
      results[index] = { path: candidate, exists, directory };
    }
  }

  const workers = [];
  const workerCount = Math.min(concurrency, candidates.length);
  for (let i = 0; i < workerCount; i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

module.exports = {
  DEFAULT_LIMIT,
  expandHostPath,
  normalizeCandidatePaths,
  inspectHostPaths,
};

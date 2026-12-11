'use strict';

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) result[key] = canonicalize(value[key]);
  }
  return result;
}

function canonicalListKey(namespace, options) {
  return `${String(namespace || 'list')}|${JSON.stringify(canonicalize(options || {}))}`;
}

function cloneRows(rows) {
  return structuredClone(rows);
}

function createListLastGoodCache(options = {}) {
  const enabled = options.enabled !== false;
  const maxEntries = Math.max(1, Number(options.maxEntries) || 32);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const entries = new Map();
  const probes = new Map();

  function trim(map) {
    while (map.size > maxEntries) map.delete(map.keys().next().value);
  }

  function set(namespace, query, rows) {
    if (!enabled || !Array.isArray(rows)) return;
    const key = canonicalListKey(namespace, query);
    entries.delete(key);
    entries.set(key, { rows: cloneRows(rows), atMs: now() });
    trim(entries);
  }

  function get(namespace, query) {
    if (!enabled) return null;
    const key = canonicalListKey(namespace, query);
    const entry = entries.get(key);
    if (!entry) return null;
    entries.delete(key);
    entries.set(key, entry);
    return { rows: cloneRows(entry.rows), atMs: entry.atMs };
  }

  function probeOnce(key, episode, loader) {
    if (!enabled || typeof loader !== 'function') return null;
    const prior = probes.get(key);
    if (prior && prior.episode === episode) return prior.promise;

    const record = { episode, promise: null };
    try {
      record.promise = Promise.resolve(loader());
    } catch (error) {
      record.promise = Promise.reject(error);
    }
    probes.delete(key);
    probes.set(key, record);
    trim(probes);
    record.promise = record.promise.finally(() => {
      const current = probes.get(key);
      if (current === record) current.promise = null;
    });
    return record.promise;
  }

  return {
    get,
    set,
    probeOnce,
    size: () => entries.size,
  };
}

module.exports = {
  canonicalListKey,
  createListLastGoodCache,
};

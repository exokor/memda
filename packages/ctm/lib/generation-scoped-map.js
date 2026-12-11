'use strict';

function normalizeSessionId(value) {
  return String(value || '');
}

function normalizeGeneration(value) {
  const generation = Number(value);
  return Number.isInteger(generation) && generation > 0 ? generation : 0;
}

function keyFor(sessionId, generation) {
  const id = normalizeSessionId(sessionId);
  const gen = normalizeGeneration(generation);
  if (!id || !gen) return '';
  return `${id}\u0000${gen}`;
}

function createGenerationScopedMap() {
  const entries = new Map();

  function get(sessionId, generation) {
    const key = keyFor(sessionId, generation);
    return key ? entries.get(key) : undefined;
  }

  function set(sessionId, generation, value) {
    const key = keyFor(sessionId, generation);
    if (!key) throw new TypeError('session id and generation must identify a positive integer generation');
    entries.set(key, value);
    return value;
  }

  function has(sessionId, generation) {
    const key = keyFor(sessionId, generation);
    return key ? entries.has(key) : false;
  }

  function deleteGeneration(sessionId, generation) {
    const key = keyFor(sessionId, generation);
    return key ? entries.delete(key) : false;
  }

  function deleteSession(sessionId) {
    const prefix = `${normalizeSessionId(sessionId)}\u0000`;
    if (prefix.length === 1) return 0;
    let removed = 0;
    for (const key of entries.keys()) {
      if (!key.startsWith(prefix)) continue;
      entries.delete(key);
      removed += 1;
    }
    return removed;
  }

  return {
    deleteGeneration,
    deleteSession,
    get,
    has,
    set,
    get size() { return entries.size; },
  };
}

module.exports = { createGenerationScopedMap };

'use strict';

function createSingleFlight({ ttlMs = 0, now = Date.now, name = '' } = {}) {
  const inFlight = new Map();
  const recent = new Map();
  const stats = {
    name,
    runs: 0,
    joins: 0,
    hits: 0,
    rejects: 0,
  };

  const keyOf = (key) => String(key || '');

  function fresh(key) {
    if (!(ttlMs > 0)) return null;
    const k = keyOf(key);
    const hit = recent.get(k);
    if (!hit) return null;
    if (now() - hit.at > ttlMs) {
      recent.delete(k);
      return null;
    }
    stats.hits += 1;
    return hit.value;
  }

  function remember(key, value) {
    if (!(ttlMs > 0)) return;
    recent.set(keyOf(key), { at: now(), value });
    if (recent.size > 1024) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  }

  function run(key, fn) {
    const cached = fresh(key);
    if (cached !== null) return Promise.resolve(cached);
    const k = keyOf(key);
    const existing = inFlight.get(k);
    if (existing) {
      stats.joins += 1;
      return existing;
    }
    stats.runs += 1;
    const p = Promise.resolve()
      .then(fn)
      .then(
        (value) => {
          remember(k, value);
          return value;
        },
        (err) => {
          stats.rejects += 1;
          throw err;
        },
      )
      .finally(() => {
        inFlight.delete(k);
      });
    inFlight.set(k, p);
    return p;
  }

  function runSync(key, fn) {
    const cached = fresh(key);
    if (cached !== null) return cached;
    stats.runs += 1;
    try {
      const value = fn();
      remember(key, value);
      return value;
    } catch (err) {
      stats.rejects += 1;
      throw err;
    }
  }

  return {
    run,
    runSync,
    inFlightCount: () => inFlight.size,
    recentCount: () => recent.size,
    stats: () => ({ ...stats, inFlight: inFlight.size, recent: recent.size }),
    clear: () => { inFlight.clear(); recent.clear(); },
  };
}

module.exports = { createSingleFlight };

'use strict';

// brain.getBrainStats() TTL-caches its 5 COUNT(*) scans, mirroring
// chat.js's _searchTotals pattern. MEMDA_BRAIN_STATS_CACHE_MS (default
// 5000ms; 0 disables caching, matching the pre-change always-fresh
// behaviour). Each test gets a fresh brain module + isolated DB so the
// module-level cache never leaks across tests.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function freshBrain() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-stats-cache-'));
  const dbPath = path.join(dataDir, 'brain.db');
  const previousDataDir = process.env.MEMDA_DATA_DIR;
  const previousAllowEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[require.resolve('../brain.js')];
  const brain = require('../brain.js');
  brain.initDb(dbPath);
  return {
    brain,
    close() {
      try { brain.closeDb(true); } catch {}
      delete require.cache[require.resolve('../brain.js')];
      if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
      else process.env.MEMDA_DATA_DIR = previousDataDir;
      if (previousAllowEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
      else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbedded;
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function insertFixtureMemory(brain, n) {
  for (let i = 0; i < n; i++) {
    brain.insertMemory({
      source: 'unit-test',
      source_id: `brain-stats-cache-${i}-${Date.now()}-${Math.random()}`,
      memory_type: 'fact',
      content: `fixture memory ${i}`,
      timestamp: new Date().toISOString(),
      importance: 0.5,
    });
  }
}

test('second call within TTL returns the cached stats without re-scanning', () => {
  const { brain, close } = freshBrain();
  const previousCacheMs = process.env.MEMDA_BRAIN_STATS_CACHE_MS;
  delete process.env.MEMDA_BRAIN_STATS_CACHE_MS; // default 5000ms
  try {
    insertFixtureMemory(brain, 3);
    const first = brain.getBrainStats();
    assert.equal(first.memory_count, 3);

    insertFixtureMemory(brain, 5);
    const second = brain.getBrainStats();
    assert.equal(second.memory_count, 3, 'cached value must not reflect the just-inserted rows');
    assert.deepEqual(second, first, 'same cached object contents while within TTL');
  } finally {
    if (previousCacheMs === undefined) delete process.env.MEMDA_BRAIN_STATS_CACHE_MS;
    else process.env.MEMDA_BRAIN_STATS_CACHE_MS = previousCacheMs;
    close();
  }
});

test('MEMDA_BRAIN_STATS_CACHE_MS=0 disables caching (always live)', () => {
  const { brain, close } = freshBrain();
  const previousCacheMs = process.env.MEMDA_BRAIN_STATS_CACHE_MS;
  process.env.MEMDA_BRAIN_STATS_CACHE_MS = '0';
  try {
    insertFixtureMemory(brain, 2);
    const first = brain.getBrainStats();
    assert.equal(first.memory_count, 2);

    insertFixtureMemory(brain, 4);
    const second = brain.getBrainStats();
    assert.equal(second.memory_count, 6, 'uncached mode must reflect the live count on every call');
  } finally {
    if (previousCacheMs === undefined) delete process.env.MEMDA_BRAIN_STATS_CACHE_MS;
    else process.env.MEMDA_BRAIN_STATS_CACHE_MS = previousCacheMs;
    close();
  }
});

test('cache expires after the configured TTL', async (t) => {
  const { brain, close } = freshBrain();
  const previousCacheMs = process.env.MEMDA_BRAIN_STATS_CACHE_MS;
  process.env.MEMDA_BRAIN_STATS_CACHE_MS = '20';
  // The TTL is production arithmetic over two clock reads
  // (brain.js:3517 `Date.now() - _brainStatsCache.at < ttlMs`, :3529 stores
  // `at: Date.now()`), so freeze Date and advance it exactly — a real sleep
  // would make the boundary depend on host load.
  const startedAt = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: startedAt });
  try {
    insertFixtureMemory(brain, 1);
    const first = brain.getBrainStats();
    assert.equal(first.memory_count, 1);

    insertFixtureMemory(brain, 2);
    t.mock.timers.setTime(startedAt + 20);
    const second = brain.getBrainStats();
    assert.equal(second.memory_count, 3, 'stats must refresh once the TTL has elapsed');
  } finally {
    if (previousCacheMs === undefined) delete process.env.MEMDA_BRAIN_STATS_CACHE_MS;
    else process.env.MEMDA_BRAIN_STATS_CACHE_MS = previousCacheMs;
    close();
  }
});

'use strict';

// Test preload (loaded in a spawned child with `node --require`) for the spawned-binary collector
// cases in tests-integration/server.test.js.
//
// bin/telemetry-server.js answers 507 {error:'storage_full'} on ingest while the volume holding
// MEMDA_DATA_DIR has under 5% free (MIN_FREE_RATIO=0.05). A test that spawns the real binary
// must not pass or fail on the host's disk occupancy, so this preload reports ample free space for
// the test's own data directory only and delegates every other path to the real statfs. The 507
// path itself keeps its in-process createStorageGuard coverage in the same test file.
//
// This is not a production seam: only the spawned child loads this file, and it pulls in no module
// the collector's "loads no brain/scheduler/workers/skills/embeddings" assertion forbids.

const fs = require('node:fs');
const path = require('node:path');

const dataDir = process.env.MEMDA_DATA_DIR || '';
const realStatfsSync = fs.statfsSync;

function isTestDataDir(target) {
  if (!dataDir || typeof target !== 'string') return false;
  const resolved = path.resolve(target);
  const root = path.resolve(dataDir);
  return resolved === root || resolved.startsWith(root + path.sep);
}

fs.statfsSync = function patchedStatfsSync(target, ...rest) {
  const stats = realStatfsSync.call(fs, target, ...rest);
  // 50% free: comfortably above MIN_FREE_RATIO, so the guard stays open on any host disk.
  if (isTestDataDir(target)) return { ...stats, blocks: 1000, bavail: 500 };
  return stats;
};

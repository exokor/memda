'use strict';

// server.js's _loadConversationTimelineProjection
// (the standup timeline-summary rebuild's degrade path, reached when the read pool is
// unavailable) used to stat every candidate session file with a synchronous fs.statSync loop
// on the main thread -- one of the census's named residues (readFileSync/existsSync inside
// _standupSnapshotForRequest's materialization). fs.promises.stat, bounded via mapLimit so the
// I/O overlaps instead of serializing one file at a time. Kept out of server.js itself
// (lint/file-size-baseline.json has zero headroom there).

const fs = require('fs');
const { mapLimit } = require('./map-limit');

async function statSessionFilesInlineAsync(filePaths) {
  const stats = new Map();
  await mapLimit(filePaths || [], 16, async (filePath) => {
    try {
      const stat = await fs.promises.stat(filePath);
      stats.set(filePath, { path: filePath, exists: true, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      stats.set(filePath, { path: filePath, exists: false, size: 0, mtimeMs: 0 });
    }
  });
  return stats;
}

module.exports = { statSessionFilesInlineAsync };

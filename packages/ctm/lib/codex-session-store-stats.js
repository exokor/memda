'use strict';

// Report codex's session-store
// size as a first-class operational input. A store can grow to many GB across hundreds of files
// (with individual rollouts over 1 GB) which is what makes codex's own resume/parse
// slow — this is upstream (openai/codex#18839), not something CTM's resume path can fix. The
// real lever is surfacing the store so the user can prune it (via lib/codex-session-prune.js,
// never by CTM unlinking files itself).
//
// A synchronous readdirSync/statSync walk of a large, deep,
// date-sharded tree would block the single-threaded main loop for its full duration. This walk
// is therefore fully async (fs.promises) and yields back to the event loop periodically — same
// technique as lib/session-history.js's restore-index walk (search `yieldAfterMs`) — so a status
// poll never contends with live session I/O.

const fs = require('fs');
const path = require('path');
const codexPaths = require('./codex-paths');

const DEFAULT_TOP_N = 10;
const DEFAULT_YIELD_AFTER_MS = 25;

async function maybeYield(state, yieldAfterMs) {
  if (Date.now() - state.lastYieldAt < yieldAfterMs) return;
  await new Promise((resolve) => setImmediate(resolve));
  state.lastYieldAt = Date.now();
}

// Walk every root in `roots`, async and yielding, returning { totalBytes, fileCount, files }
// where `files` is every regular file's { path, sizeBytes, mtimeMs } — the caller reduces that
// to top-N so this module has exactly one walk implementation to keep correct.
async function _walkCodexSessionRoots(roots, options = {}) {
  const yieldAfterMs = Math.max(5, Number(options.yieldAfterMs) || DEFAULT_YIELD_AFTER_MS);
  const fsp = fs.promises;
  const state = { lastYieldAt: Date.now() };
  const files = [];
  let totalBytes = 0;
  let fileCount = 0;
  let dirCount = 0;
  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    dirCount += 1;
    await maybeYield(state, yieldAfterMs);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      let stat;
      try { stat = await fsp.stat(fullPath); } catch { continue; }
      if (!stat.isFile()) continue;
      const sizeBytes = Number(stat.size) || 0;
      totalBytes += sizeBytes;
      fileCount += 1;
      files.push({ path: fullPath, sizeBytes, mtimeMs: Number(stat.mtimeMs) || 0 });
      await maybeYield(state, yieldAfterMs);
    }
  }
  return { totalBytes, fileCount, dirCount, files };
}

// Derive a codex session id (UUID, per rollout-<timestamp>-<uuid>.jsonl[.bak][.zst]) from a
// rollout file path, for pruning callers to hand straight to `codex archive`/`codex delete`.
// Mirrors lib/session-history.js's codexRolloutIdFromPath without importing that module (this
// file must stay a leaf: no dependency on the heavy session-history require graph).
const CODEX_ROLLOUT_BASENAME_RE = /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.bak)?(?:\.zst)?$/i;
function codexSessionIdFromRolloutPath(filePath) {
  const match = path.basename(String(filePath || '')).match(CODEX_ROLLOUT_BASENAME_RE);
  return match ? match[2].toLowerCase() : '';
}

// Compute size/count/largest-files stats for the codex session store (sessions/ +
// archived_sessions/, per lib/codex-paths.js#codexSessionSearchRoots). Never mutates anything —
// read-only stat walk.
async function computeCodexSessionStoreStats(options = {}) {
  const homeDir = options.homeDir;
  const roots = codexPaths.codexSessionSearchRoots(homeDir, { existingOnly: true });
  const topN = Math.max(0, Number(options.topN) || DEFAULT_TOP_N);
  if (!roots.length) {
    return {
      ok: true,
      roots,
      totalBytes: 0,
      fileCount: 0,
      dirCount: 0,
      largestFiles: [],
      computedAt: Date.now(),
    };
  }
  const { totalBytes, fileCount, dirCount, files } = await _walkCodexSessionRoots(roots, options);
  const largestFiles = files
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, topN)
    .map((file) => ({
      path: file.path,
      sizeBytes: file.sizeBytes,
      mtimeMs: file.mtimeMs,
      sessionId: codexSessionIdFromRolloutPath(file.path),
    }));
  return {
    ok: true,
    roots,
    totalBytes,
    fileCount,
    dirCount,
    largestFiles,
    computedAt: Date.now(),
  };
}

module.exports = {
  computeCodexSessionStoreStats,
  codexSessionIdFromRolloutPath,
  _walkCodexSessionRoots,
};

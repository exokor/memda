'use strict';

const crypto = require('node:crypto');
const transcriptSource = require('./transcript-source');

// Inlined from the former lib/agent-file-size.js (deleted): that module's only significant importer
// was this one, so hosting its content here removes a hub from the test-reach graph (it was reached
// by ~1188 tests). Pure code motion — the functions below are verbatim.
const DEFAULT_BAK_STAT_TTL_MS = 5000;

function compactBakPathFor(jsonlPath) {
  const s = String(jsonlPath || '');
  if (!s) return '';
  return s.endsWith('.jsonl.bak') ? s : `${s}.bak`;
}

function createCompactBakSizeCache(opts = {}) {
  const ttlMs = Math.max(0, Number(opts.ttlMs ?? process.env.CTM_COMPACT_BAK_STAT_TTL_MS ?? DEFAULT_BAK_STAT_TTL_MS));
  const entries = new Map();

  function now() { return Date.now(); }

  function get(jsonlPath, statPath = jsonlPath, options = {}) {
    const bakPath = compactBakPathFor(statPath);
    if (!bakPath) return 0;
    const key = bakPath;
    const force = !!options.force;
    const t = now();
    if (!force && ttlMs > 0) {
      const cached = entries.get(key);
      if (cached && (t - cached.at) < ttlMs) return cached.size;
    }
    if (options.offlineOnly) {
      const cached = entries.get(key);
      return cached ? cached.size : 0;
    }
    let size = 0;
    const st = transcriptSource.statTranscriptSync(bakPath);
    size = st.exists ? Math.max(0, Number(st.size) || 0) : 0;
    entries.set(key, { size, at: t });
    return size;
  }

  function clear(jsonlPath, statPath = jsonlPath) {
    const bakPath = compactBakPathFor(statPath);
    if (bakPath) entries.delete(bakPath);
  }

  function peekFresh(jsonlPath, statPath = jsonlPath) {
    const cached = entries.get(compactBakPathFor(statPath));
    return ttlMs > 0 && cached && now() - cached.at < ttlMs ? cached.size : undefined;
  }

  function seed(statMap) {
    if (!statMap) return;
    const t = now();
    for (const [bakPath, info] of statMap) {
      if (!bakPath) continue;
      const size = info && info.exists ? Math.max(0, Number(info.size) || 0) : 0;
      entries.set(bakPath, { size, at: t });
    }
  }

  return { get, peekFresh, clear, seed, _entries: entries };
}

function effectiveAgentFileSize(row, jsonlStatSize, statBak, opts = {}) {
  const jsonl = Math.max(0, Number(jsonlStatSize) || 0);
  const shouldCheckBak = Number(row && row.compact_bak_size) > 0 || !!opts.includeBakIfPresent;
  if (!shouldCheckBak) return jsonl;
  const bak = typeof statBak === 'function' ? Math.max(0, Number(statBak()) || 0) : 0;
  return jsonl + bak;
}

function previousJsonlSizeForShrink(row) {
  const combined = Math.max(0, Number(row && row.file_size) || 0);
  const bak = Math.max(0, Number(row && row.compact_bak_size) || 0);
  if (combined > 0 && bak > 0 && combined >= bak) return combined - bak;
  return combined;
}

// Cursor contract: agent_sessions.file_size is the effective transcript source
// size for freshness. For Claude compact pairs this means live .jsonl + .jsonl.bak,
// with compact_bak_size storing the bak component. extracted_source_len is the
// message-row high-water mark and must converge with the row writer, not with
// filesystem byte counts.

function effectiveFileMeta(filePath, liveSize, opts = {}) {
  const statPath = opts.statPath || filePath;
  const cache = opts.compactBakSizeCache;
  const bakSize = filePath && cache && typeof cache.get === 'function'
    ? cache.get(filePath, statPath, opts.offlineOnly === true
      ? { force: !!opts.forceBakStat, offlineOnly: true }
      : { force: !!opts.forceBakStat })
    : 0;
  return {
    fileSize: Math.max(0, Number(liveSize) || 0) + Math.max(0, Number(bakSize) || 0),
    compactBakSize: Math.max(0, Number(bakSize) || 0),
  };
}

function effectiveSourceSize(row, jsonlStatSize, statBak, opts = {}) {
  return effectiveAgentFileSize(row, jsonlStatSize, statBak, opts);
}

function prefixHash(filePath, bytes = 4096) {
  if (!filePath) return '';
  try {
    return crypto.createHash('sha1').update(transcriptSource.readTranscriptRangeSync(filePath, 0, Math.max(1, Number(bytes) || 4096))).digest('hex');
  } catch {
    return '';
  }
}

function fileIdentity(filePath, stat = null) {
  if (!filePath) return null;
  let st = stat;
  if (!st) {
    st = transcriptSource.statTranscriptSync(filePath);
    if (!st.exists) return null;
  }
  // A file served from an archive has no inode: its fence is the manifest's sha256:size (dev === 'content').
  const content = st.dev === 'content' ? String(st.ino) : '';
  return {
    dev: Number(st.dev || 0) || 0,
    ino: Number(st.ino || 0) || 0,
    size: Number(st.size || 0),
    prefixHash: prefixHash(filePath),
    ...(content ? { content } : {}),
  };
}

module.exports = {
  DEFAULT_BAK_STAT_TTL_MS,
  compactBakPathFor,
  createCompactBakSizeCache,
  effectiveAgentFileSize: effectiveSourceSize,
  effectiveSourceSize,
  effectiveFileMeta,
  previousJsonlSizeForShrink,
  prefixHash,
  fileIdentity,
};

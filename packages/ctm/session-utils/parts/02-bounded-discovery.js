const S = require('../state');
const pushMemda = require('./01-push-memda');
const path = require('path');
const { homeDir } = require('@memda/shared/platform/fs-path.js');



// maxFiles > 0: one bounded page across the ordered segment sequence. Per-entry cost (Memda stat +
// isFile filter, Codex metadata resolve) is paid only for the entries this page EMITS; a Memda entry
// dropped by the stat filter simply is not emitted (a page may then hold < maxFiles entries).
async function boundedDiscoveryWalk(maxFiles, cursor, opts) {
  const claudeProjectsDir = path.join(homeDir(), '.claude', 'projects');
  let projectEntries;
  try { projectEntries = await S.fsp.readdir(claudeProjectsDir); } catch { projectEntries = []; }
  projectEntries = [...projectEntries].sort();
  const segments = [...projectEntries, S.memdaTranscript.MEMDA_PROJECT_ENTRY, 'codex', S.claudeDesktopSessions.DESKTOP_PROJECT_ENTRY];

  const startIdx = cursor && typeof cursor.projectEntry === 'string'
    ? Math.max(0, segments.indexOf(cursor.projectEntry)) : 0;
  const startAfter = cursor && typeof cursor.afterFile === 'string' ? cursor.afterFile : null;

  const results = [];
  let truncated = false;
  let nextCursor = null;
  let lastProcessed = null; // the last key this page considered, as a resumable cursor position
  const codexPending = [];
  let codexStartIndex = -1;

  walk:
  for (let si = startIdx; si < segments.length; si++) {
    const segment = segments[si];
    // Apply afterFile only when the cursor's own segment still exists (a stale cursor restarts clean).
    const afterFile = si === startIdx && segment === cursor?.projectEntry ? startAfter : null;
    const plan = await pushMemda.listBoundedSegmentKeys(claudeProjectsDir, segment, opts);
    if (!plan) continue;
    for (const key of plan.keys) {
      if (afterFile && key <= afterFile) continue;
      if (results.length >= maxFiles) { truncated = true; nextCursor = lastProcessed; break walk; }
      lastProcessed = { projectEntry: segment, afterFile: key };
      const entry = plan.build(key);
      if (!entry) continue;
      if (plan.statFile) {
        let stat;
        try { stat = await S.fsp.stat(entry.filePath); } catch { continue; }
        if (!stat.isFile()) continue;
      }
      if (segment === 'codex') {
        if (codexStartIndex < 0) codexStartIndex = results.length;
        codexPending.push({ filePath: entry.filePath, sessionIdFromName: plan.codexKeys.get(entry.filePath) });
      }
      results.push(entry);
    }
  }

  if (codexPending.length > 0) {
    const codexRolloutMetadataBatch = opts.codexRolloutMetadataBatch
      || (S.isMainThread ? undefined : localCodexRolloutMetadataBatch);
    await S.resolveCodexRolloutMetadataForPending(results, codexStartIndex, codexPending, codexRolloutMetadataBatch);
  }

  Object.defineProperty(results, 'truncated', { value: truncated, enumerable: false });
  Object.defineProperty(results, 'cursor', { value: truncated ? nextCursor : null, enumerable: false });
  return results;
}

// Unbounded tail (maxFiles absent/0): today's append order -- all Memda, then all Codex (metadata
// via the batch), then all Desktop entries -- byte-for-byte the earlier contract.
async function appendUnboundedTail(results, opts) {
  await pushMemda.pushMemdaSessionFilesAsync(results);
  // A caller that
  // omits codexRolloutMetadataBatch on the MAIN thread stays degraded by design (every real
  // main-thread production caller must pass the off-thread batch instead -- a sync read there is
  // exactly the main-loop block this whole design closes). A caller running off the main thread (a
  // worker) has no such hazard -- a sync read there never blocks the event loop that matters -- so
  // default to the in-process localCodexRolloutMetadataBatch there.
  const codexRolloutMetadataBatch = opts.codexRolloutMetadataBatch
    || (S.isMainThread ? undefined : localCodexRolloutMetadataBatch);
  await pushMemda.pushCodexSessionFilesAsync(results, { codexRolloutMetadataBatch });
  for (const entry of S.claudeDesktopSessions.listSessionFileEntries()) results.push(entry);
}

async function getAllSessionFilesAsync(opts = {}) {
  const maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0 ? Math.floor(opts.maxFiles) : 0;
  if (maxFiles > 0) {
    const cursor = opts.cursor && typeof opts.cursor === 'object' ? opts.cursor : null;
    const results = await boundedDiscoveryWalk(maxFiles, cursor, opts);
    return S.applyPreparedProjectEntries(results, opts);
  }
  const results = [];
  const projectEntries = await listAllClaudeProjectEntries(opts);
  for (const { filePath, projectPath, projectEntry, sessionId } of projectEntries) {
    results.push({ filePath, projectPath, projectEntry, sessionId });
  }
  await appendUnboundedTail(results, opts);
  return S.applyPreparedProjectEntries(results, opts);
}


// Unbounded Claude walk: today's exact output set/order (readdir order, unsorted; each project dir
// stat'd and skipped if not a directory; the `.jsonl`/`.jsonl.bak` sibling rule).
async function listAllClaudeProjectEntries(opts) {
  const claudeProjectsDir = path.join(homeDir(), '.claude', 'projects');
  const out = [];
  let projectEntries;
  try { projectEntries = await S.fsp.readdir(claudeProjectsDir); } catch { return out; }
  for (const projectEntry of projectEntries) {
    const projectDir = path.join(claudeProjectsDir, projectEntry);
    let stat;
    try { stat = await S.fsp.stat(projectDir); } catch { continue; }
    if (!stat.isDirectory()) continue;
    const projectPath = typeof opts.projectEntriesBatch === 'function' ? '' : S.decodeProjectEntry(projectEntry);
    let files;
    try { files = await S.fsp.readdir(projectDir); } catch { continue; }
    const fileSet = new Set(files);
    for (const file of files) {
      if (!file.endsWith('.jsonl') && !file.endsWith('.jsonl.bak')) continue;
      if (file.endsWith('.jsonl.bak') && fileSet.has(file.replace(/\.bak$/, ''))) continue;
      out.push({ filePath: path.join(projectDir, file), projectPath, projectEntry, sessionId: file.replace(/\.jsonl(\.bak)?$/, '') });
    }
  }
  return out;
}

// For non-main-thread callers (a sync read there never blocks the main loop).
async function localCodexRolloutMetadataBatch(paths) { return new Map(paths.map((p) => [p, S.readCodexRolloutMetadata(p)])); }
exports.boundedDiscoveryWalk = boundedDiscoveryWalk;
exports.appendUnboundedTail = appendUnboundedTail;
exports.getAllSessionFilesAsync = getAllSessionFilesAsync;
exports.listAllClaudeProjectEntries = listAllClaudeProjectEntries;
exports.localCodexRolloutMetadataBatch = localCodexRolloutMetadataBatch;

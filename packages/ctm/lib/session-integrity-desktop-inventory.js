'use strict';
// session-integrity
// detection scan runs in the read-pool WORKER thread, whose copy of lib/claude-desktop-sessions
// carries an EMPTY published snapshot — only the main thread installs one (server.js, the
// index client's onSnapshot). With no snapshot, getAllSessionFiles() contributes no Claude
// Desktop entries, `file` is null for every Desktop row, and session-integrity check 1 raises
// `missing_file` on every one of them every 30-minute scan; recovery then zeroes their file_size,
// jsonl-reconciliation restores it ~10 minutes later, forever.
//
// This module loads the same published snapshot file the analysis worker already loads for the
// same reason (lib/session-analysis-candidates.js) so detection resolves Desktop rows to their
// cache file. It returns an explicit inventory state so check 1 can tell "file absent from a
// loaded inventory" (real deletion) from "inventory never read" (not evidence of deletion).

const claudeDesktopSessions = require('./claude-desktop-sessions');

/**
 * Load the published Claude Desktop inventory into THIS thread's module copy.
 *
 * `loadPublishedSnapshotFile` both parses the snapshot file and installs it: on success it
 * returns `installPublishedSnapshot(snapshot)` (true), so a `true` result means the snapshot is
 * already published here and no separate install call is needed. It returns false for an empty
 * path or a missing/empty file, and throws for malformed or oversized content.
 *
 * @param {{ desktopSnapshotPath?: string, desktopProviderDisabled?: boolean }} [options]
 * @returns {Promise<{ desktopInventory: 'loaded' | 'unavailable' }>}
 */
async function prepareDesktopInventory({ desktopSnapshotPath, desktopProviderDisabled } = {}) {
  if (desktopProviderDisabled) return { desktopInventory: 'unavailable' };
  const snapshotPath = String(desktopSnapshotPath || '');
  if (!snapshotPath) return { desktopInventory: 'unavailable' };
  try {
    const loaded = await claudeDesktopSessions.loadPublishedSnapshotFile(snapshotPath);
    return { desktopInventory: loaded ? 'loaded' : 'unavailable' };
  } catch (error) {
    // REPORT: an unreadable Desktop inventory is not evidence that a Desktop row was deleted.
    // Check 1 suppresses `missing_file` for Desktop rows when this reports 'unavailable'.
    console.warn('[session-integrity] desktop inventory unavailable: ' + (error && error.message));
    return { desktopInventory: 'unavailable' };
  }
}

module.exports = { prepareDesktopInventory };

'use strict';

// classify the
// transcript-source roots (claude projects dir, codex sessions dir, memda sessions dir) as
// cloud-backed or local, once at boot. A cloud-backed root (Dropbox/CloudStorage) is the
// reason a "cheap" fs op against it can legitimately block for hundreds of ms -- this makes
// that fact visible in logs/diagnostics instead of only showing up as an unexplained stall.
// Async only -- never called on a hot path, but never worth a synchronous realpath either.

const fs = require('fs');
const os = require('os');
const path = require('path');

async function classifyTranscriptRoot(configuredPath, { realpath = fs.promises.realpath, home = os.homedir() } = {}) {
  const result = { configuredPath, realPath: '', cloud: false, provider: '' };
  let realPath;
  try {
    realPath = await realpath(configuredPath);
  } catch {
    // Missing/unreadable root: nothing to classify yet (first boot, not-yet-created dir).
    return result;
  }
  result.realPath = realPath;
  const homeDir = home || '';
  const dropboxPrefix = homeDir ? path.join(homeDir, 'Dropbox') + path.sep : null;
  const cloudStoragePrefix = homeDir ? path.join(homeDir, 'Library', 'CloudStorage') + path.sep : null;
  const withSep = realPath.endsWith(path.sep) ? realPath : realPath + path.sep;
  if (dropboxPrefix && withSep.startsWith(dropboxPrefix)) {
    result.cloud = true;
    result.provider = 'dropbox';
  } else if (cloudStoragePrefix && withSep.startsWith(cloudStoragePrefix)) {
    result.cloud = true;
    result.provider = 'cloudstorage';
  }
  return result;
}

// Classifies every root and logs the cloud-backed ones; returns the classified array (used to
// populate server.js's module-level _transcriptRoots for the perf-summary payload). Kept here,
// not in server.js, so the boot 'listening' handler that calls this stays a one-liner.
async function classifyAndLogBootRoots(roots, { log = console.log } = {}) {
  const classified = [];
  for (const root of roots) {
    const result = await classifyTranscriptRoot(root.configuredPath);
    classified.push({ name: root.name, ...result });
    if (result.cloud) log(`[transcript-roots] ${root.name} sessions root is cloud-backed (${result.provider}): ${result.configuredPath} → ${result.realPath}`);
  }
  return classified;
}

module.exports = { classifyTranscriptRoot, classifyAndLogBootRoots };

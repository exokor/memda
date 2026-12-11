'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DRAFT_FILENAME_RE = /^([0-9a-f-]{36})-r(\d+)\.(png|jpe?g|gif|webp)$/i;

function draftRequestIdentity(filename) {
  const match = path.basename(String(filename || '')).match(DRAFT_FILENAME_RE);
  return match ? { attachmentId: match[1], revision: Number(match[2]) } : null;
}

function _inside(filePath, root) {
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function _usable(filePath) {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

async function resolveDraftImageFallbackPath(options = {}) {
  const requestedFilename = path.basename(String(options.requestedFilename || ''));
  const requestedIdentity = draftRequestIdentity(requestedFilename);
  if (!requestedIdentity || !options.draft) return '';
  const imagesDir = path.resolve(options.imagesDir || '');
  const draftsDir = path.resolve(options.draftsDir || '');
  const isUsable = typeof options.isUsable === 'function' ? options.isUsable : _usable;
  const draft = options.draft;

  const currentFilename = path.basename(String(draft.current_filename || ''));
  if (Number(draft.revision) === requestedIdentity.revision) {
    const durableCandidates = [
      currentFilename ? path.join(imagesDir, currentFilename) : '',
      draft.image_file_path ? path.resolve(draft.image_file_path) : '',
    ].filter((candidate, index, all) => candidate && all.indexOf(candidate) === index);
    for (const durablePath of durableCandidates) {
      if (currentFilename
          && path.basename(durablePath) === currentFilename
          && _inside(durablePath, imagesDir)
          && await isUsable(durablePath)) {
        return durablePath;
      }
    }
  }

  if (draft.working_path) {
    const workingPath = path.resolve(draft.working_path);
    if (path.basename(workingPath) === requestedFilename
        && _inside(workingPath, draftsDir)
        && await isUsable(workingPath)) {
      return workingPath;
    }
  }
  return '';
}

module.exports = {
  DRAFT_FILENAME_RE,
  draftRequestIdentity,
  resolveDraftImageFallbackPath,
};

'use strict';
//
// Disk extraction for chat attachments. Frontend ships base64 data URLs in
// the request body; once validated we extract the binary to disk under the
// chat-message id and store relative paths in the DB. This keeps the brain
// SQLite database lean (no multi-MB blobs in rows) and makes attachments
// browseable from the filesystem.
//
// Layout:
//   ${dataDir}/chat-attachments/<chat_message_id>/<sanitized-name>
//
// Where `${dataDir}` resolves to `process.env.MEMDA_DATA_DIR` (see
// brain.js for the canonical resolver). One directory per message; multiple
// files when a single turn carries multiple attachments.

const fsp = require('node:fs/promises');
const path = require('path');

const { strFlag } = require('../lib/env-flags');
const { getDataDir } = require('../lib/ctm-data-dir.js');

const SUBDIR = 'chat-attachments';

function getRoot(dataDir) {
  // MEMDA_DATA_DIR first (memda's own override), then the canonical resolver
  // for the HOME-based default.
  const base = dataDir
    || strFlag('MEMDA_DATA_DIR', '')
    || getDataDir();
  return path.join(base, SUBDIR);
}

function _resolveManagedPath(relativePath, opts = {}) {
  const root = path.resolve(getRoot(opts.dataDir));
  const dataDir = path.dirname(root);
  const abs = path.resolve(dataDir, String(relativePath || ''));
  if (!abs.startsWith(root + path.sep)) {
    throw new Error(`attachment path traversal: ${relativePath}`);
  }
  return { abs, root };
}

function _resolveMessageDir(messageId, opts = {}) {
  const id = String(messageId || '').trim();
  if (!id || path.basename(id) !== id || id === '.' || id === '..') {
    throw new Error('invalid attachment message id');
  }
  const root = path.resolve(getRoot(opts.dataDir));
  const dir = path.resolve(root, id);
  if (!dir.startsWith(root + path.sep)) throw new Error('invalid attachment message id');
  return dir;
}

function isManagedAttachmentPath(relativePath, opts = {}) {
  try {
    const { abs } = _resolveManagedPath(relativePath, opts);
    if (opts.messageId) {
      const dir = _resolveMessageDir(opts.messageId, opts);
      return abs.startsWith(dir + path.sep);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Make a name filesystem-safe: keep alnum + dash/underscore/dot, replace
 * everything else with `_`. Bound length so absurd names don't blow path
 * limits.
 */
function sanitizeName(name, fallback = 'attachment') {
  const base = (name || fallback).normalize('NFKD').replace(/[^A-Za-z0-9._-]/g, '_');
  return base.slice(0, 120) || fallback;
}

/**
 * Persist a parsed attachment array to disk. Returns the array of stored
 * descriptors (no base64; the disk path replaces it). Writes are awaited so
 * failure surfaces before the chat reply lands without blocking the daemon.
 *
 * @param {string} messageId - chat_messages.id (UUID)
 * @param {ParsedAttachment[]} parsed - from parseAndValidateAttachments()
 * @param {{ dataDir?: string }} [opts]
 * @returns {Array<{type, name, mediaType, byteSize, path}>}
 */
async function persistAttachments(messageId, parsed, opts = {}) {
  if (!messageId) throw new Error('persistAttachments requires messageId');
  if (!Array.isArray(parsed) || parsed.length === 0) return [];

  const root = getRoot(opts.dataDir);
  const dir = path.join(root, messageId);
  await fsp.mkdir(dir, { recursive: true });

  const out = [];
  const usedNames = new Set();
  for (const a of parsed) {
    let name = sanitizeName(a.name);
    // Prevent collisions when two attachments arrive with the same sanitized
    // name. Append `-2`, `-3`, etc. before the extension.
    let unique = name;
    let n = 2;
    while (usedNames.has(unique)) {
      const ext = path.extname(name);
      const stem = ext ? name.slice(0, -ext.length) : name;
      unique = `${stem}-${n}${ext}`;
      n++;
    }
    usedNames.add(unique);

    const filePath = path.join(dir, unique);
    await fsp.writeFile(filePath, Buffer.from(a.base64, 'base64'), { mode: 0o600 });

    out.push({
      type: a.type,
      name: unique,
      mediaType: a.mediaType,
      byteSize: a.byteSize,
      // Path relative to the data dir root — same convention used elsewhere
      // (e.g. listening recordings). Absolute path can be reconstructed via
      // resolveAttachmentPath() below.
      path: path.join(SUBDIR, messageId, unique),
    });
  }
  return out;
}

/**
 * Read a stored attachment back as a Buffer.
 * Validates that the resolved path stays under chat-attachments/ to prevent
 * traversal via a tampered DB row.
 */
async function readAttachment(relativePath, opts = {}) {
  const { abs } = _resolveManagedPath(relativePath, opts);
  return fsp.readFile(abs);
}

async function removeAttachmentPath(relativePath, opts = {}) {
  const { abs } = _resolveManagedPath(relativePath, opts);
  try {
    await fsp.unlink(abs);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function attachmentPathExists(relativePath, opts = {}) {
  const { abs } = _resolveManagedPath(relativePath, opts);
  try {
    await fsp.lstat(abs);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Remove all attachments for a given message id (used when a chat row is
 * deleted). No-ops if the dir doesn't exist.
 */
async function removeAttachmentsForMessage(messageId, opts = {}) {
  if (!messageId) return;
  const dir = _resolveMessageDir(messageId, opts);
  try { await fsp.rm(dir, { recursive: true, force: true }); } catch {}
}

async function removeAttachmentsForMessageAsync(messageId, opts = {}) {
  return removeAttachmentsForMessage(messageId, opts);
}

async function attachmentsForMessageExist(messageId, opts = {}) {
  const dir = _resolveMessageDir(messageId, opts);
  try {
    await fsp.lstat(dir);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

module.exports = {
  SUBDIR,
  getRoot,
  attachmentPathExists,
  attachmentsForMessageExist,
  isManagedAttachmentPath,
  persistAttachments,
  readAttachment,
  removeAttachmentPath,
  removeAttachmentsForMessage,
  removeAttachmentsForMessageAsync,
  sanitizeName,
};

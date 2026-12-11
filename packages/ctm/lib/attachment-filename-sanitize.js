'use strict';
// Moved VERBATIM out of
// api-prompts.js so the mirror-queue guard's offset stays inside the file-size freeze. The three
// functions below are byte-identical to the block that used to sit at api-prompts.js:763-782.
const path = require('path');

function sanitizeAttachmentFilename(name, fallback = 'phone-attachment.bin') {
  const clean = String(name || fallback)
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
  const base = path.basename(clean || fallback);
  return base && !/^\.+$/.test(base) ? base : fallback;
}

function sanitizeAttachmentMimeType(value) {
  const raw = String(value || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(raw) ? raw : 'application/octet-stream';
}

function safeStoredAttachmentFilename(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.svg') return `${filename.slice(0, -ext.length) || 'phone-attachment'}.bin`;
  return filename;
}
module.exports = {
  sanitizeAttachmentFilename,
  sanitizeAttachmentMimeType,
  safeStoredAttachmentFilename,
};

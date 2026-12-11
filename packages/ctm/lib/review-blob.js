'use strict';

// Git blob SHA-1: identical to `git hash-object` for a blob —
// sha1("blob " + byteLength + "\0" + content) — computed in-process with `crypto`, no git
// spawn. Used to anchor a File-pane line comment to the exact bytes it was made against, so
// editing the file on disk marks the comment stale (block_id: 'blob:' + blobSha1(content))
// rather than silently re-anchoring or hiding it.
const crypto = require('crypto');

function blobSha1(content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content == null ? '' : content), 'utf8');
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([header, buf])).digest('hex');
}

module.exports = { blobSha1 };

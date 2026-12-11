'use strict';

/*
 * The EXACT source-content revision helper (also reused by Memda).
 *
 * Why a second hash exists at all: `packages/shared/conversation-admission.js#contentHash(kind, text)` is the
 * store's own content hash — it commits to the ROW KIND as well as the text, so it changes when a row
 * is reclassified and it cannot be recomputed from text alone by a reader that does not know the kind.
 * Source authority needs the opposite property: one hash over the exact source text, recomputable by
 * any producer or consumer that holds only that text, so a journal row and a re-read of the source can
 * be compared without either side guessing a classification.
 *
 * COMPATIBILITY (blocking correction): this is the SAME digest as the production evidence revision —
 * `packages/agent/brain/agent-memory-evidence.js#hashSourceContent` — namely plain
 * `sha256(utf8 text)` with NO version prefix and NO normalization. There is exactly ONE source-content
 * revision space; a version-tagged input would silently reinterpret every existing revision, so no
 * prefix may be reintroduced here. The two hashes above are separate on purpose; neither is derived
 * from the other, and nothing here replaces `contentHash` anywhere. PURE: node:crypto only, no
 * application import.
 */

const crypto = require('node:crypto');

/** The exact source-content revision of one text: 64 lowercase hex characters. */
function sourceTextSha256(text) {
  if (typeof text !== 'string') throw new TypeError('source text must be a string');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** True for a value shaped like a source revision this module produces. */
function isSourceTextSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

module.exports = { sourceTextSha256, isSourceTextSha256 };

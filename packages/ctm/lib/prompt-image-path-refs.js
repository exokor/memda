'use strict';

// Server-side reader for the
// PATH-CARRYING image token the phone composer writes into a prompt's text.
//
// The phone (public/m/app.js:11690 `mobileAttachmentReference`) sends `[Image #N: "<absolute
// path>"]` through `session.send_message` -> lib/api/remote-sessions.js `sendSessionMessage`. That
// lane wrote NO session-image manifest, so the conversation row arrived at the hub with no
// `image_refs`, the hub client fell back to the host-relative `/api/images/file/<name>`, and the
// card stuck on "Restoring image…".
//
// This module is the grammar twin of the renderer's token regex (public/js/message-renderer.js:229
// double-quoted, single-quoted and bare forms, `\"` escapes and applies CONTAINMENT: only a
// token whose path resolves (after the quote unescape) to a REGULAR FILE DIRECTLY INSIDE this
// host's images directory is returned. Everything else is ignored silently — no manifest entry, no
// error to the phone — so the session-scoped GET (lib/api/session-images.js) keeps serving exactly
// the names some prompt put in this session and never widens peer scope.
//
// ASYNC on purpose (main-thread lint): the delivery handler runs on the server's main thread, so the
// containment check may not block it on a syscall. The injected probe is `lstat` — NOT `stat` — so a
// SYMLINK sitting inside the images dir is rejected rather than followed: `lstat().isFile()` is
// false for a symlink, which is exactly the "point at a real file outside the dir" bypass.
//
// Async like the rest of the module, and pure apart from the injected `lstat` (defaults to
// `fs.promises.lstat` wrapped to null on any error), so it is unit-testable without touching the
// filesystem.

const path = require('node:path');
const fs = require('node:fs');
const { boundedMatch } = require('./regex-scan-bound');

// Same grammar as public/js/message-renderer.js:229 (double-quoted, single-quoted, bare).
const IMAGE_PATH_TOKEN_RE = /\[(Image #\d+)\s*:\s*(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\]]+))\]/gi;

// Non-global twin of IMAGE_PATH_TOKEN_RE, built from the same source so the two can never drift:
// `String.match` with /g returns full matches only, so each token has to be re-read for captures.
const IMAGE_PATH_TOKEN_CAPTURE_RE = new RegExp(IMAGE_PATH_TOKEN_RE.source, 'i');

async function _lstatOrNull(filePath) {
  try {
    return await fs.promises.lstat(filePath);
  } catch {
    return null; // HANDLE: an unreadable/absent candidate is simply not an image reference
  }
}

// The phone escapes backslashes then quotes (app.js:11691-11692); only the quote escape is undone
// here, exactly like the renderer's `_stripWrappingQuotes`.
function _unescapeQuotes(value) {
  return String(value).replace(/\\"/g, '"').replace(/\\'/g, "'");
}

/**
 * Extract the in-store host image paths a prompt's text references.
 *
 * @param {string} text                     prompt text as delivered/stored
 * @param {object} opts
 * @param {string} opts.imagesDir           absolute images dir of THIS host (DEFAULT_IMAGES_DIR)
 * @param {(p:string)=>Promise<object|null>} [opts.lstat]  default: fs.promises.lstat, null on error
 * @returns {Promise<Array<{label:string, path:string}>>}  label normalized to `[Image #N]`,
 *          de-duplicated by resolved path, in token order; only regular files directly inside
 *          `imagesDir` (a symlink there is not one, and is dropped).
 */
async function extractHostImagePathRefs(text, opts = {}) {
  const imagesDir = path.resolve(String((opts && opts.imagesDir) || ''));
  const lstat = opts && typeof opts.lstat === 'function' ? opts.lstat : _lstatOrNull;
  const out = [];
  // Bounded scan (lib/regex-scan-bound.js): a prompt can be a multi-hundred-MB paste, and any
  // regex op over it would flatten the whole string first. Tokens only ever live in the prompt's
  // own text, so the pathological case degrades to "no refs" instead of an OOM.
  const matches = boundedMatch(text, IMAGE_PATH_TOKEN_RE);
  if (!matches || !matches.length) return out;
  const seen = new Set();
  for (const token of matches) {
    const captured = IMAGE_PATH_TOKEN_CAPTURE_RE.exec(String(token));
    if (!captured) continue;
    const raw = captured[2] !== undefined ? captured[2] : (captured[3] !== undefined ? captured[3] : captured[4]);
    const value = _unescapeQuotes(raw === undefined || raw === null ? '' : raw);
    if (!value) continue;
    const resolved = path.resolve(value);
    // containment: EXACTLY the images dir — `images./x.png` and `images/sub/x.png` are out.
    // Checked (and de-duplicated) BEFORE any probe, so nothing outside the dir is ever touched.
    if (path.dirname(resolved) !== imagesDir) continue;
    if (seen.has(resolved)) continue;
    const stat = await lstat(resolved);
    if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) continue;
    seen.add(resolved);
    out.push({ label: '[' + captured[1] + ']', path: resolved });
  }
  return out;
}

// The image-attachment filter the queue planner already uses (same predicate as
// server/parts/28-terminal-tail.js `_terminalInputPlanForSession`), kept here so a submission-image
// reader can never disagree with the planner about what counts as an image attachment.
function _isImageAttachment(att) {
  const kind = String(att && att.kind || '').toLowerCase();
  const mime = String(att && (att.mimeType || att.mediaType || att.type) || '').toLowerCase();
  const name = String(att && (att.filename || att.name || att.path || att.file_path) || '');
  return kind === 'image' || mime.startsWith('image/') || /\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i.test(name);
}

// The short human name of a token: `[Image #2: "/p/a.png"]` -> `Image #2`.
function _tokenDisplayName(token) {
  const captured = IMAGE_PATH_TOKEN_CAPTURE_RE.exec(String(token || ''));
  return captured ? captured[1] : String(token || '');
}

/**
 * Resolve the images a submission asks CTM to place, WITHOUT writing anything.
 *
 * The two carriers are the structured `attachments` the composer sends beside the prompt text and
 * the phone's PATH-CARRYING tokens inside the text itself. Every requested image must end up as a
 * regular file directly inside this host's images dir; an image that cannot is reported as
 * undeliverable (labeled and reasoned) rather than silently dropped, so the caller can refuse the
 * whole submission instead of typing a bare `[Image #N]` label the agent can never turn into a
 * picture.
 *
 * @param {string} text            prompt text as submitted
 * @param {Array}  attachments     `options.body.attachments` (structured composer attachments)
 * @param {object} opts
 * @param {string} opts.imagesDir  absolute images dir of THIS host (DEFAULT_IMAGES_DIR)
 * @param {(p:string)=>Promise<object|null>} [opts.lstat]  default fs.promises.lstat, null on error
 * @returns {Promise<{images:Array<{label:string,path:string}>, undeliverable:Array<{label:string,name:string,reason:string}>}>}
 *   `images` is the planner list (label = the exact token text for a path token, else the attachment
 *   label; path = the resolved absolute file), in attachment-then-token order, de-duplicated by
 *   label. `undeliverable` names every requested image that could not be placed.
 */
async function resolveSubmissionImages(text, attachments, opts = {}) {
  const source = String(text || '');
  const imagesDir = path.resolve(String((opts && opts.imagesDir) || ''));
  const lstat = opts && typeof opts.lstat === 'function' ? opts.lstat : _lstatOrNull;
  const images = [];
  const undeliverable = [];
  const seenLabels = new Set();

  const contained = async (candidate) => {
    if (!imagesDir) return '';
    const resolved = path.resolve(String(candidate || ''));
    // containment: EXACTLY the images dir -- `images./x.png` and `images/sub/x.png` are out.
    if (path.dirname(resolved) !== imagesDir) return '';
    const stat = await lstat(resolved);
    if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) return '';
    return resolved;
  };

  const list = Array.isArray(attachments) ? attachments : [];
  for (let idx = 0; idx < list.length; idx += 1) {
    const att = list[idx];
    if (!_isImageAttachment(att)) continue;
    const label = String((att && att.label) || `[Image #${idx + 1}]`);
    if (!label) continue;
    if (seenLabels.has(label)) continue;
    if (!source.includes(label)) {
      undeliverable.push({ label, name: label.replace(/^\[|\]$/g, ''), reason: 'label_missing' });
      continue;
    }
    const resolved = await contained(att && (att.path || att.file_path));
    if (!resolved) {
      undeliverable.push({ label, name: label.replace(/^\[|\]$/g, ''), reason: 'not_on_host' });
      continue;
    }
    seenLabels.add(label);
    images.push({ label, path: resolved });
  }

  const tokens = boundedMatch(source, IMAGE_PATH_TOKEN_RE) || [];
  for (const token of tokens) {
    const tokenText = String(token);
    if (seenLabels.has(tokenText)) continue;
    const captured = IMAGE_PATH_TOKEN_CAPTURE_RE.exec(tokenText);
    const raw = captured
      ? (captured[2] !== undefined ? captured[2] : (captured[3] !== undefined ? captured[3] : captured[4]))
      : '';
    const value = _unescapeQuotes(raw === undefined || raw === null ? '' : raw);
    const resolved = value ? await contained(value) : '';
    if (!resolved) {
      undeliverable.push({ label: tokenText, name: _tokenDisplayName(tokenText), reason: 'not_on_host' });
      continue;
    }
    seenLabels.add(tokenText);
    images.push({ label: tokenText, path: resolved });
  }

  return { images, undeliverable };
}

module.exports = {
  extractHostImagePathRefs,
  resolveSubmissionImages,
  IMAGE_PATH_TOKEN_RE,
};

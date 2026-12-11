'use strict';

// The
// session-scoped, content-addressed image store route.
//
//   POST /api/sessions/:id/images?filename=<basename>[&sha256=<64 hex>]
//     body: raw image bytes; Content-Type: image/*; optional X-CTM-Upload-Request-Id
//     201 { ok: true, filename, path, sha256, bytes, mimeType }   path = THIS host's absolute path
//     400 { ok: false, code: 'CTM_SESSION_IMAGE_BAD_REQUEST' }      bad id / empty body / bad sha256 param
//     400 { ok: false, code: 'CTM_SESSION_IMAGE_DIGEST_MISMATCH' }  sha256 param != sha256(body)
//     400 media-store image validation error (not an image type)
//     404 { ok: false, code: 'session_not_found' }                  id not in this host's live sessions Map
//     413 readRawBody's payload_too_large                           body > SESSION_IMAGE_MAX_BYTES
//     503 (hub only) the forwarder's machine_unreachable / machine_restarting refusal for a mirror id
//
// The GET sibling, the
// one a conversation thumbnail's session-scoped `image_refs[].url` names:
//
//   GET|HEAD /api/sessions/:id/images/:name
//     200 raw raster bytes (HEAD: headers only); Content-Type by ext, Content-Length, ETag + a
//         one-year `immutable` Cache-Control for a content-addressed name, else `private, max-age=86400`,
//         always `X-Content-Type-Options: nosniff`
//     400 { ok:false, code:'CTM_SESSION_IMAGE_BAD_REQUEST' }   id fails sessionIdRe
//     404 { ok:false, code:'session_image_not_found' }         name not a raster basename, or not referenced
//                                                              by this session's own manifests
//     404 { ok:false, code:'session_image_missing' }           listed, but the file is absent/empty
//     503 (hub only) the forwarder's machine_unreachable / machine_restarting refusal for a mirror id
//   Never the placeholder SVG, and never a cached copy on the hub.
//
// WHY a session-scoped route and not the image-draft family: a draft is DELIVERED into the CLI by the
// box's reconciler right after create, so it cannot wait in a Queue item. This route only
// stores bytes on the host that RUNS the session; the caller pastes the returned path.
//
// (owner-routed, closed set): the route is a member of lib/remote-session-forward.js's
// FORWARDED_SESSION_ROUTES with a paired `peerControl` row in lib/auth-rules.js, so a hub browser
// asking for a MIRROR session is answered by the owning box — never stored on the hub.
// (not a general upload endpoint): only a session id in this host's live sessions Map, only image
// types (`allowNonImage: false`), only up to 10 MiB.
//
// Like lib/api/host-stats.js (and unlike the lib/api/*.js extraction slices) this is NEW surface: the
// handler body lives here, so there is no legacy handleApi branch to delete and
// tests-integration/api-router-parity.test.js's no-dual-dispatch rule is satisfied by construction.

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { registerApiRoutes } = require('../api-router');
const remoteSessionForward = require('../remote-session-forward');
const { sessionImageServedNames } = require('../session-image-ref-reader');

// The Queue panel's own upload cap, so every image the panel already accepts fits here —
// MOBILE_ATTACHMENT_MAX_BYTES in api-prompts.js:222 is the same 10 MiB number.
const SESSION_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_FILENAME = 'session-image.png';
const BAD_REQUEST = 'CTM_SESSION_IMAGE_BAD_REQUEST';

// The GET sibling.
// RASTER ONLY — an SVG (or anything else) is refused, so the peer scope can never hand back
// scriptable content; the response always carries `nosniff`.
const IMAGE_NAME_RE = /^[A-Za-z0-9._-]{1,200}\.(png|jpe?g|gif|webp)$/i;
// A `[a-f0-9]{64}` stem is the content address the uploader computed, so the bytes are
// immutable for that name and may be cached for a year.
const CONTENT_ADDRESSED_RE = /^[a-f0-9]{64}\./;
const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

let _deps = null;

/**
 * @param {{
 *   saveImage: (input: object) => Promise<{ filename: string, path: string }>,
 *   readRawBody: (req: import('http').IncomingMessage, limit: number) => Promise<Buffer>,
 *   hasLocalSession: (id: string) => boolean,
 *   sessionIdRe: RegExp,
 *   imagesDir: string,          // db.DEFAULT_IMAGES_DIR — where the served bytes live
 *   sessionImagesDir: string,   // db.SESSION_IMAGES_DIR — the per-session manifests the GET authorises against
 * }} deps
 */
function configure(deps = {}) {
  _deps = deps || {};
}

function _json(res, status, payload) {
  const body = JSON.stringify(payload);
  if (res.headersSent || res.writableEnded) return undefined;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    // Every answer here is per-request and never cacheable — a stale 201 would name a path the
    // caller may no longer be allowed to reference.
    'Cache-Control': 'no-store',
  });
  res.end(body);
  return undefined;
}

function _badRequest(res, error) {
  return _json(res, 400, { ok: false, code: BAD_REQUEST, error });
}

// The failure mapping, in one place: a thrown read/store error keeps its own 4xx/5xx when it names
// one, an oversized body is 413 (api-prompts.js readRawBody tags it PAYLOAD_TOO_LARGE), everything
// else is the caller's fault: 400.
function _storeFailure(res, error) {
  const failure = error || {};
  const status = Number(failure.status);
  const resolved = Number.isFinite(status) && status >= 400 && status <= 599
    ? Math.trunc(status)
    : (failure.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400);
  return _json(res, resolved, {
    ok: false,
    code: failure.code || 'CTM_SESSION_IMAGE_STORE_FAILED',
    error: failure.message || 'Image store failed',
  });
}

/** `path.basename` only, then reject `..`/NUL — the media store names the stored file itself. */
function _safeFilename(raw) {
  const supplied = String(raw == null ? '' : raw);
  if (supplied.includes('\0')) return DEFAULT_FILENAME;
  const basename = path.basename(supplied);
  if (!basename || basename === '.' || basename === '..' || basename.includes('\0')) return DEFAULT_FILENAME;
  return basename;
}

// ONE line per stored
// session image on the box, so a slow remote Queue send can be split into "the body arrived late" (readMs)
// and "the store was slow" (writeMs). `dedup=1` when the content already existed (the media store skipped
// the blob write) or the same upload request id was replayed (the store handed back its first result).
// No path, filename or digest is logged — only an 8-char session id prefix.
const _loggedResults = new WeakSet();
let _imgUploadLog = (line) => console.log(line);

function _logStored(sessionId, bytes, readMs, hashMs, writeMs, result) {
  try {
    const timing = result && typeof result === 'object' ? result._timing : null;
    const replayed = !!result && typeof result === 'object' && _loggedResults.has(result);
    if (result && typeof result === 'object') _loggedResults.add(result);
    const dedup = replayed || (timing && timing.wrote === false) ? 1 : 0;
    _imgUploadLog(`[img-upload] session id=${String(sessionId).slice(0, 8)} bytes=${Number(bytes) || 0} readMs=${Math.max(0, readMs)}`
      + ` hashMs=${Math.max(0, hashMs)} writeMs=${Math.max(0, writeMs)} dedup=${dedup}`);
  } catch {
    /* expected: a logging fault must never fail the store it describes */
  }
}

/** Test seam: capture the [img-upload] session lines. A non-function restores console.log. */
function _setImgUploadLogForTests(fn) {
  _imgUploadLog = typeof fn === 'function' ? fn : (line) => console.log(line);
}

/**
 * The LOCAL handler (the fall-through for a local or unclaimed id). Order is the contract:
 * decode+shape the id → hasLocalSession (404 BEFORE any body read) → readRawBody → empty check →
 * sha256 → optional digest check → saveImage → 201.
 */
async function handleSessionImageStore(req, res, url, encodedSessionId) {
  const deps = _deps || {};
  let sessionId = '';
  try {
    sessionId = decodeURIComponent(String(encodedSessionId == null ? '' : encodedSessionId));
  } catch {
    return _badRequest(res, 'Session id is not a valid percent-encoded path segment'); // REPORT: a malformed escape is the caller's 400, never a 5xx
  }
  const sessionIdRe = deps.sessionIdRe;
  if (!sessionIdRe || typeof sessionIdRe.test !== 'function' || !sessionIdRe.test(sessionId)) {
    return _badRequest(res, 'Session id is not valid');
  }

  // Only a session this host actually runs. Checked BEFORE the body is read, and the socket is
  // drained so a client that is still uploading is not left hanging on a response it already has.
  if (typeof deps.hasLocalSession !== 'function' || !deps.hasLocalSession(sessionId)) {
    if (typeof req.resume === 'function') req.resume();
    return _json(res, 404, { ok: false, code: 'session_not_found', error: 'Session is not running on this machine' });
  }

  let buffer;
  const readStartedAt = Date.now(); // the [img-upload] session line's readMs
  try {
    buffer = await deps.readRawBody(req, SESSION_IMAGE_MAX_BYTES);
  } catch (error) {
    return _storeFailure(res, error); // HANDLE: readRawBody's own status/code carries the 413 vs 400 decision
  }
  if (!buffer || buffer.length === 0) return _badRequest(res, 'Image body is empty');

  const readMs = Date.now() - readStartedAt;
  const hashStartedAt = Date.now();
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const hashMs = Date.now() - hashStartedAt;
  const searchParams = url && url.searchParams ? url.searchParams : null;
  if (searchParams && searchParams.has('sha256')) {
    const supplied = String(searchParams.get('sha256') || '');
    if (!SHA256_RE.test(supplied)) return _badRequest(res, 'sha256 must be 64 lowercase hex characters');
    // The digest is checked BEFORE the write — a mismatch stores nothing.
    if (supplied !== sha256) {
      return _json(res, 400, {
        ok: false,
        code: 'CTM_SESSION_IMAGE_DIGEST_MISMATCH',
        error: 'Body does not match the supplied sha256',
      });
    }
  }

  const filename = _safeFilename(searchParams ? searchParams.get('filename') : '');
  const mimeType = req.headers['content-type'] || 'image/png';
  let result;
  const writeStartedAt = Date.now();
  try {
    result = await deps.saveImage({
      promptId: 0,
      buffer,
      filename,
      mimeType,
      deferRow: true,
      requestId: req.headers['x-ctm-upload-request-id'] || '',
      allowNonImage: false,
    });
  } catch (error) {
    return _storeFailure(res, error); // HANDLE: the media store's CTM_DRAFT_IMAGE_INVALID / journal errors map through one mapper
  }
  _logStored(sessionId, buffer.length, readMs, hashMs, Date.now() - writeStartedAt, result);

  return _json(res, 201, {
    ok: true,
    filename: result && result.filename,
    path: result && result.path,
    sha256,
    bytes: buffer.length,
    mimeType,
  });
}

function _notFound(res, code, error) {
  return _json(res, 404, { ok: false, code, error });
}

/**
 * The LOCAL handler for `GET|HEAD /api/sessions/:id/images/:name`. Order is the contract: decode+shape the id → decode and
 * shape the name → manifest-membership → missing/empty file → stream. A miss is 404 JSON and
 * never the placeholder SVG; an unreachable owner is the forwarder's own 503, decided before
 * this handler runs.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} encodedSessionId  the raw path segment (route param '1'), decoded here — the same
 *   contract as handleSessionImageStore.
 * @param {string} encodedName       the raw path segment (route param '2')
 */
async function handleSessionImageServe(req, res, encodedSessionId, encodedName) {
  const deps = _deps || {};
  let sessionId = '';
  try {
    sessionId = decodeURIComponent(String(encodedSessionId == null ? '' : encodedSessionId));
  } catch {
    return _badRequest(res, 'Session id is not a valid percent-encoded path segment'); // REPORT: a malformed escape is the caller's 400, never a 5xx
  }
  const sessionIdRe = deps.sessionIdRe;
  if (!sessionIdRe || typeof sessionIdRe.test !== 'function' || !sessionIdRe.test(sessionId)) {
    return _badRequest(res, 'Session id is not valid');
  }

  // Decode, then require the segment to be a plain basename AND a raster image name. A traversal
  // (`..%2Fx.png`), an SVG, or any other extension is a 404 — never a filesystem lookup outside the
  // images dir.
  let name = '';
  try {
    name = decodeURIComponent(String(encodedName == null ? '' : encodedName));
  } catch {
    return _notFound(res, 'session_image_not_found', 'Image name is not a valid percent-encoded path segment');
  }
  if (name !== path.basename(name) || !IMAGE_NAME_RE.test(name)) {
    return _notFound(res, 'session_image_not_found', 'Image name is not a servable raster image');
  }

  // Only a name this session's OWN manifests reference. Anything else — including a file
  // that exists in images/ — is a 404, so the peer scope stays exactly what the conversation shows.
  let served;
  try {
    served = await sessionImageServedNames(deps.sessionImagesDir, sessionId);
  } catch {
    served = new Set(); // HANDLE: an unreadable manifest dir fails closed (404 below), never a 5xx
  }
  if (!served.has(name)) {
    return _notFound(res, 'session_image_not_found', 'Image is not referenced by this session');
  }

  const filePath = path.join(String(deps.imagesDir || ''), name);
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return _notFound(res, 'session_image_missing', 'Image file is missing on this machine'); // REPORT: a listed name whose bytes were pruned is a final 404, not a retry
  }
  if (!stat.isFile() || stat.size <= 0) {
    return _notFound(res, 'session_image_missing', 'Image file is missing on this machine');
  }

  const ext = path.extname(name).toLowerCase();
  const immutable = CONTENT_ADDRESSED_RE.test(name);
  const headers = {
    'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': immutable ? 'private, max-age=31536000, immutable' : 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  };
  if (immutable) headers.ETag = '"' + name.slice(0, 64) + '"';
  res.writeHead(200, headers);
  if (req && req.method === 'HEAD') return res.end();

  // Stream the bytes; never buffer the whole file. `pipeline` closes the read stream on both
  // success and client abort, so a failed probe cannot leak an fd.
  try {
    await pipeline(fs.createReadStream(filePath), res);
  } catch {
    /* expected: the client hung up (or the file was pruned mid-stream) AFTER the response was committed — there is nothing left to report and no retry starts */
  }
  return undefined;
}

function register() {
  registerApiRoutes('session-images', [{
    method: 'POST',
    regex: /^\/api\/sessions\/([^/]+)\/images$/,
    // A local or unclaimed id runs the handler in the same tick; a mirror id is answered by the
    // box that owns the session (or refused 503 when that box is down).
    handler: (req, res, url, params) => remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'], handleSessionImageStore),
  }, {
    // The session-scoped
    // image GET the conversation's `image_refs[].url` names. Registered for BOTH GET and HEAD because
    // the client probe sends HEAD and neither lib/auth-rules.js nor lib/api-router.js aliases HEAD to
    // GET (measured: getHttpAuthRule('HEAD', …) is null for a GET row; api-router dispatch skips a
    // `route.method !== method`). A local/unclaimed id serves its own bytes; a mirror id is streamed
    // from the owning box.
    method: 'GET',
    regex: /^\/api\/sessions\/([^/]+)\/images\/([^/]+)$/,
    handler: (req, res, url, params) => remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'], (rq, rs, u, sid) => handleSessionImageServe(rq, rs, sid, params['2'])),
  }, {
    method: 'HEAD',
    regex: /^\/api\/sessions\/([^/]+)\/images\/([^/]+)$/,
    handler: (req, res, url, params) => remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'], (rq, rs, u, sid) => handleSessionImageServe(rq, rs, sid, params['2'])),
  }]);
}

/** configure + register in one call — server.js wires this route with a single line (file-size freeze). */
function install(deps) {
  configure(deps);
  register();
}

module.exports = { configure, register, install, handleSessionImageStore, handleSessionImageServe, SESSION_IMAGE_MAX_BYTES, _setImgUploadLogForTests };

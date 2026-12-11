'use strict';

// One remote
// Queue send in one trip. The machine that RUNS the session answers; a hub forwards it there through
// lib/remote-session-forward.js's allow-list (one row) and never answers it itself.
//
//   POST /api/sessions/:id/queue-send     body JSON ≤ 96 KiB:
//     { txnId: 'qs:<itemId>:<n>', text, images: [{ sha256, ext, label }], includeEnter,
//       ownerAskId?, ownerAskVia? }
//   200 { ok:true, txnId, delivered:true, deliveredAt, duplicate }   only after the LAST PTY write returned
//   200 { ok:true, delivered:true, duplicate:true, txnId }           (ownerAskId) same answer already recorded
//   409 { ok:false, code:'question_settled', state, closeKind, answerText }  (ownerAskId) row already closed
//   409 { ok:false, code:'in_flight', txnId }                        the same txnId — or the same ownerAskId — is running
//   409 { ok:false, code:'image_missing', missing:[sha256…] }        nothing written
//   409 { ok:false, code:'target_not_ready', reason[, maybeWritten] } maybeWritten:true = the sequenced
//                                                                    write failed part-way (never retried)
//   404 { ok:false, code:'session_not_found' }
//   400 { ok:false, code:'bad_request', field }
//
// The owner resolves each image by sha256 in ITS content-addressed store (lib/media-store.js names a
// stored image `${sha256}${ext}`), so the Send path carries no image bytes. The write path is the queue
// engine's own: `sendQueueItemToTerminal` (server/parts/28-terminal-tail.js), so the route and the local
// queue engine share one byte sequence and one set of server-side holds.
// A PTY paste is not idempotent, so the owner dedupes by txnId (512 entries, 24 h TTL). A repeat
// returns the stored answer with duplicate:true and writes nothing; a txnId still running is 409 in_flight.
//
// A send that answers an owner ask carries the ask's own row id (`ownerAskId: 'oq_…'`) and the surface it came from (`ownerAskVia`).
// The two are OPTIONAL — a plain Queue send omits them and behaves exactly as before — and, when present
// and the write DELIVERED, the same handler records the delivered answer on the ask's row (which stays
// `open`: the asker closes it). The record is deliberately AFTER the PTY write and never fails the send:
// the answer already reached the terminal, so a store fault is reported and the 200 stands.
//
// NEW surface like lib/api/session-images.js: the handler lives here, there is no legacy handleApi branch.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { registerApiRoutes } = require('../api-router');
const { equalToken, resolveRuntimeGoalToken } = require('../runtime-goal-api');

// The two boot-time singletons this route needs — the mirror forwarder (lib/remote-session-forward.js)
// and the owner-question store (lib/api/programs.js#ownerQuestions) — are read LAZILY off their shared
// state leaf `lib/api/programs/state.js` instead of being required statically here. The leaf has no
// requires of its own, so this module's own import closure stays small: a static `require` of either
// heavy module would put every test that drives this route into the reach of
// lib/native-lead-settings-argv.js (tools/test-reach-lint.js hubFilesOver25Pct) for no behavioural gain,
// because the leaf carries the SAME objects lib/api/programs.js installs at boot.
function _programsState() {
  try {
    return require('./programs/state');
  } catch {
    return null; // expected: a bare harness with no program store loaded — the caller falls back
  }
}

const QUEUE_SEND_MAX_BODY_BYTES = 96 * 1024;
const QUEUE_SEND_MAX_TEXT_BYTES = 64 * 1024;
const QUEUE_SEND_MAX_IMAGES = 8;
const TXN_CAP = 512;
const TXN_TTL_MS = 24 * 60 * 60 * 1000;
const TXN_ID_RE = /^[A-Za-z0-9:_-]{1,80}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
// The owner-ask row id the send answers, and the surface it came from. Bounded, not
// format-pinned — a store lookup that finds nothing is `changed:false`, never a route refusal.
const OWNER_ASK_ID_MAX = 80;
const OWNER_ASK_VIA_MAX = 32;
// The stored extension follows the MIME type (media-store imageExtension: image/jpeg -> .jpg), so a
// `jpeg` request also looks for `.jpg` and vice versa.
const EXT_CANDIDATES = { png: ['.png'], jpg: ['.jpg', '.jpeg'], jpeg: ['.jpeg', '.jpg'], webp: ['.webp'], gif: ['.gif'] };

let _deps = null;
// `${sessionId}\n${txnId}` -> { state: 'running'|'done', at, status, body }. Insertion-ordered, so the
// first key is the oldest when the cap evicts.
const _txns = new Map();

// The db module the drive-link writer needs is an INJECTED seam, never a `require('../db')` (the
// lib/api/lane-probe.js precedent — tools/test-impact-graph.js counts every static require call site, and
// that fallback is a test-reach hub edge). server/init/03.js supplies it at boot; it is a SEPARATE seam
// from `configure`'s route deps because the route is installed later (server/init/13.js) and `install()`
// must not drop it. A missing seam makes lib/session-links.js#recordSessionLinkRouted THROW, which
// _recordDriveLink reports and swallows — the delivered send is never affected.
let _dbModule = null;

/** Inject the db module the drive-link writer needs (the boot wiring's one call). */
function setDbModule(dbModule) {
  _dbModule = dbModule || null;
}

/**
 * @param {{
 *   readRawBody: (req: import('http').IncomingMessage, limit: number) => Promise<Buffer>,
 *   hasLocalSession: (id: string) => boolean,
 *   getSession: (id: string) => object|null,
 *   sessionIdRe: RegExp,
 *   imagesDir: string,
 *   sendQueueItemToTerminal: (sessionId: string, text: string, options: object) => unknown,
 *   now?: () => number,
 *   log?: (line: string) => void,   // the one [queue-send] line per answered send (default console.log)
 * }} deps
 */
function configure(deps = {}) {
  _deps = deps || {};
}

function _now() {
  return typeof (_deps && _deps.now) === 'function' ? _deps.now() : Date.now();
}

function _json(res, status, payload) {
  const body = JSON.stringify(payload);
  if (res.headersSent || res.writableEnded) return undefined;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
  return undefined;
}

function _bad(res, field) {
  return _json(res, 400, { ok: false, code: 'bad_request', field });
}

/** Oldest first: drop expired entries, and make room so the map never holds more than TXN_CAP. */
function _pruneTxns(now) {
  for (const [key, entry] of _txns) {
    if (_txns.size < TXN_CAP && now - entry.at <= TXN_TTL_MS) break; // insertion order: the rest is newer
    _txns.delete(key);
  }
}

/** Validates the parsed body; returns { request } or { field } naming the first bad field. */
function _validate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { field: 'body' };
  const txnId = body.txnId;
  if (typeof txnId !== 'string' || !TXN_ID_RE.test(txnId)) return { field: 'txnId' };
  const text = body.text;
  if (typeof text !== 'string' || Buffer.byteLength(text) > QUEUE_SEND_MAX_TEXT_BYTES) return { field: 'text' };
  const rawImages = body.images == null ? [] : body.images;
  if (!Array.isArray(rawImages) || rawImages.length > QUEUE_SEND_MAX_IMAGES) return { field: 'images' };
  const images = [];
  for (let idx = 0; idx < rawImages.length; idx++) {
    const img = rawImages[idx];
    if (!img || typeof img !== 'object') return { field: `images[${idx}]` };
    if (typeof img.sha256 !== 'string' || !SHA256_RE.test(img.sha256)) return { field: `images[${idx}].sha256` };
    const ext = String(img.ext || '').toLowerCase().replace(/^\./, '');
    if (!EXT_CANDIDATES[ext]) return { field: `images[${idx}].ext` };
    if (img.label != null && (typeof img.label !== 'string' || img.label.length > 64)) return { field: `images[${idx}].label` };
    images.push({ sha256: img.sha256, ext, label: img.label || `[Image #${idx + 1}]` });
  }
  if (body.includeEnter != null && typeof body.includeEnter !== 'boolean') return { field: 'includeEnter' };
  // The OPTIONAL owner-ask fields. Absent is the pre-owner-ask shape; a present but
  // malformed value is the caller's 400 naming the field rather than a silent no-record.
  const ownerAskId = body.ownerAskId == null ? '' : body.ownerAskId;
  if (typeof ownerAskId !== 'string' || ownerAskId.length > OWNER_ASK_ID_MAX) return { field: 'ownerAskId' };
  const ownerAskVia = body.ownerAskVia == null ? '' : body.ownerAskVia;
  if (typeof ownerAskVia !== 'string' || ownerAskVia.length > OWNER_ASK_VIA_MAX) return { field: 'ownerAskVia' };
  return { request: { txnId, text, images, includeEnter: body.includeEnter === true, ownerAskId, ownerAskVia } };
}

/** The owner-question store the two owner-ask seams read (lib/api/programs.js#ownerQuestions), or null. */
function _ownerQuestionStore() {
  const S = _programsState();
  return (S && S._deps && S._deps.ownerQuestions) || null;
}

/**
 * The PRE-WRITE verdict for a send that names an owner question.
 * The store is read off the program state leaf at call time (see `_programsState`) and is skippable
 * through deps for a unit test. NEVER throws: a store fault answers `{verdict:'deliver'}`, which is
 * today's behaviour — the send stands.
 * @returns {Promise<{verdict:'deliver'|'duplicate'|'settled', row?:object}>}
 */
async function _deliveryVerdict(request) {
  const fn = typeof (_deps && _deps.deliveryVerdict) === 'function'
    ? _deps.deliveryVerdict
    : (args) => {
      const store = _ownerQuestionStore();
      return store && typeof store.deliveryVerdict === 'function' ? store.deliveryVerdict(args) : null;
    };
  try {
    const verdict = await fn({ id: request.ownerAskId, sessionId: '', text: request.text });
    if (verdict && (verdict.verdict === 'settled' || verdict.verdict === 'duplicate')) {
      return { verdict: verdict.verdict, row: verdict.row || null };
    }
    return { verdict: 'deliver' };
  } catch (error) {
    // REPORT: a store fault must never turn a would-be delivery into a refusal.
    console.error('[queue-send] owner-ask delivery verdict failed:', (error && error.message) || error);
    return { verdict: 'deliver' };
  }
}

/**
 * Record the DELIVERED answer on the ask's row. `recordDelivery`
 * records the answer and, when the text is one of the question's own option labels, closes the row
 * `answered` (so the 200 body carries `settled:true`). The store is read off the program state leaf at
 * call time and is skippable through deps for a unit test. NEVER throws: the answer already reached the
 * PTY, so a store fault is reported and the send stands.
 * `sessionId` is the session the text was DELIVERED to; the store refuses a row belonging to another
 * asker, so a body naming someone else's ask id can never write a "Sent to …" that never happened.
 * @returns {Promise<object|null>} the store result ({ok, changed, settled, code?, question?}) or null
 */
async function _recordOwnerAskDelivery(request, sessionId) {
  if (!request || !request.ownerAskId) return null;
  const recorder = typeof (_deps && _deps.recordDelivery) === 'function'
    ? _deps.recordDelivery
    : (args) => {
      const store = _ownerQuestionStore();
      return store && typeof store.recordDelivery === 'function' ? store.recordDelivery(args) : null;
    };
  try {
    const result = await recorder({
      id: request.ownerAskId,
      sessionId: String(sessionId || ''),
      answerText: request.text,
      answeredVia: request.ownerAskVia || '',
      answeredAtMs: _now(),
    });
    if (result && result.changed === false && result.code === 'wrong_session') {
      // REPORT: the ask id belongs to another asker — the text still went to the session it was sent
      // to, but this card is never given an answer it did not receive.
      console.error('[queue-send] owner-ask answer refused: the ask belongs to another session');
    }
    return result || null;
  } catch (error) {
    // REPORT: a store fault must never turn a delivered answer into a failed send.
    console.error('[queue-send] owner-ask answer record failed:', (error && error.message) || error);
    return null;
  }
}

/** Each image's absolute path in THIS host's store, or its sha256 in `missing`. */
async function _resolveImages(images, imagesDir) {
  const resolved = [];
  const missing = [];
  for (const img of images) {
    let found = '';
    for (const ext of EXT_CANDIDATES[img.ext]) {
      const filename = img.sha256 + ext;
      const candidate = path.join(String(imagesDir || ''), filename);
      try {
        const stat = await fsp.stat(candidate);
        if (stat.isFile() && stat.size > 0) { found = candidate; break; }
      } catch {
        /* expected: not stored under this extension — try the next candidate, else report missing */
      }
    }
    if (found) resolved.push({ label: img.label, path: found, filename: path.basename(found), kind: 'image' });
    else if (!missing.includes(img.sha256)) missing.push(img.sha256);
  }
  return { resolved, missing };
}

/** Nothing written yet: may this session take a PTY write right now? */
function _readiness(session) {
  if (!session) return { ok: false, reason: 'session_gone' };
  if (session._restoreDeferred || !session.ptyProcess) return { ok: false, reason: 'session_asleep' };
  return { ok: true };
}

// A queue send that arrives from ANOTHER session
// bearing the CTM runtime token is that session DRIVING this one, so the session-links ledger gets its
// `drive`/`queue_send` row (the seam the listener hangs promotion off). A local UI send carries no
// bearer and records nothing; a caller naming its own session as the target records nothing either.
function _recordDriveLink(req, targetSessionId, deps) {
  const headers = (req && req.headers) || {};
  const bearer = String(headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!equalToken(bearer, resolveRuntimeGoalToken(process.env))) return undefined;
  const callerSessionId = String(headers['x-ctm-session-id'] || '').trim();
  if (!callerSessionId || callerSessionId === targetSessionId) return undefined;
  const link = { callerSessionId, targetSessionId, kind: 'drive', via: 'queue_send', attribution: 'door' };
  const record = typeof deps.recordSessionLink === 'function'
    ? deps.recordSessionLink
    : (row) => require('../session-links').recordSessionLinkRouted(row, { dbModule: deps.dbModule || _dbModule, label: 'recordQueueSendLink' });
  return Promise.resolve()
    .then(() => record(link))
    // REPORT: the row is a side record — a store fault must never turn a DELIVERED send into an error,
    // and it must never reach the PTY path. The send's own result is already decided above.
    .catch((error) => (typeof deps.log === 'function' ? deps.log : console.log)(`[queue-send] drive link record failed: ${(error && error.message) || error}`));
}

/** Answers from the txn map when this txnId is running (409 in_flight) or done (its stored answer). */
function _answerPrior(res, key, txnId) {
  const prior = _txns.get(key);
  if (!prior) return false;
  if (prior.state === 'running') _json(res, 409, { ok: false, code: 'in_flight', txnId });
  else _json(res, prior.status, prior.status === 200 ? { ...prior.body, duplicate: true } : prior.body);
  return true;
}

async function handleQueueSend(req, res, url, encodedSessionId) {
  const deps = _deps || {};
  let sessionId = '';
  try {
    sessionId = decodeURIComponent(String(encodedSessionId == null ? '' : encodedSessionId));
  } catch {
    return _bad(res, 'sessionId'); // REPORT: a malformed escape is the caller's 400, never a 5xx
  }
  if (!deps.sessionIdRe || typeof deps.sessionIdRe.test !== 'function' || !deps.sessionIdRe.test(sessionId)) return _bad(res, 'sessionId');
  if (typeof deps.hasLocalSession !== 'function' || !deps.hasLocalSession(sessionId)) {
    if (typeof req.resume === 'function') req.resume();
    return _json(res, 404, { ok: false, code: 'session_not_found', error: 'Session is not running on this machine' });
  }

  let parsed;
  try {
    const buffer = await deps.readRawBody(req, QUEUE_SEND_MAX_BODY_BYTES);
    parsed = JSON.parse(buffer && buffer.length ? buffer.toString('utf8') : '');
  } catch (error) {
    if (error && error.code === 'PAYLOAD_TOO_LARGE') return _json(res, 413, { ok: false, code: 'payload_too_large' });
    return _bad(res, 'body'); // HANDLE: an unreadable or non-JSON body is the caller's 400
  }
  const { request, field } = _validate(parsed);
  if (!request) return _bad(res, field);

  const now = _now();
  _pruneTxns(now);
  const key = sessionId + '\n' + request.txnId;
  if (_answerPrior(res, key, request.txnId)) return undefined;

  // A send that NAMES an owner question is guarded per
  // QUESTION id, after the txn check and before any PTY write. The in-flight key is reserved
  // SYNCHRONOUSLY so two racing sends for one question cannot both write; the verdict is a read of the
  // question row itself (settled, same-answer duplicate). `oq\n` is its own map namespace, so it
  // never collides with a `${sessionId}\n${txnId}` key.
  const questionKey = request.ownerAskId ? 'oq\n' + request.ownerAskId : '';
  if (questionKey) {
    const prior = _txns.get(questionKey);
    if (prior && prior.state === 'running') return _json(res, 409, { ok: false, code: 'in_flight', txnId: request.txnId });
    _txns.set(questionKey, { state: 'running', at: now });
    const verdict = await _deliveryVerdict(request);
    if (verdict.verdict === 'settled') {
      _txns.delete(questionKey);
      const row = verdict.row || {};
      return _json(res, 409, {
        ok: false, code: 'question_settled',
        state: String(row.state || ''),
        closeKind: row.close_kind === undefined || row.close_kind === null ? String(row.state || '') : String(row.close_kind),
        answerText: String(row.answer_text || ''),
      });
    }
    if (verdict.verdict === 'duplicate') {
      _txns.delete(questionKey);
      return _json(res, 200, { ok: true, delivered: true, duplicate: true, txnId: request.txnId });
    }
  }

  try {
    const { resolved, missing } = await _resolveImages(request.images, deps.imagesDir);
    if (missing.length) return _json(res, 409, { ok: false, code: 'image_missing', missing });
    // Re-check after the async stat: a concurrent request with the same txnId may have started meanwhile.
    if (_answerPrior(res, key, request.txnId)) return undefined;
    const ready = _readiness(typeof deps.getSession === 'function' ? deps.getSession(sessionId) : null);
    if (!ready.ok) return _json(res, 409, { ok: false, code: 'target_not_ready', reason: ready.reason });

    _txns.set(key, { state: 'running', at: now });
    const startedAt = _now();
    let delivery;
    try {
      delivery = deps.sendQueueItemToTerminal(sessionId, request.text, {
        item: { text: request.text, images: resolved },
        includeEnter: request.includeEnter,
        awaitDelivery: true,
      });
    } catch (error) {
      // HANDLE: a synchronous throw happens before any byte reaches the PTY (owner decision refused or
      // the single write rejected), so nothing is recorded and the client may send this item again.
      _txns.delete(key);
      return _json(res, 409, { ok: false, code: 'target_not_ready', reason: String((error && error.message) || error) });
    }
    let status = 200;
    let body;
    try {
      await delivery;
      body = { ok: true, txnId: request.txnId, delivered: true, deliveredAt: _now(), duplicate: false };
    } catch (error) {
      // REPORT: the sequenced write failed part-way, so some bytes may be on the PTY. Recorded under the
      // txnId so a repeat can never paste again, and never retried here.
      status = 409;
      body = { ok: false, code: 'target_not_ready', reason: String((error && error.message) || error), maybeWritten: true };
    }
    // A DELIVERED send that answers an owner ask records the
    // answer, and CTM's own delivery settles the row when the text is one of its options (`settled:true`).
    // A repeat with the same txnId is `duplicate:true` and records nothing new.
    let settled = false;
    if (status === 200) {
      const record = await _recordOwnerAskDelivery(request, sessionId);
      settled = Boolean(record && record.settled);
    }
    if (settled) body.settled = true;
    _txns.delete(key); // re-insert so the finished entry is the newest in eviction order
    _txns.set(key, { state: 'done', at: _now(), status, body });
    if (status === 200) await _recordDriveLink(req, sessionId, deps); // Only a DELIVERED send is a drive; the helper never rejects
    (typeof deps.log === 'function' ? deps.log : console.log)(`[queue-send] session=${sessionId.slice(0, 8)} txn=${request.txnId} images=${resolved.length} status=${status} ms=${_now() - startedAt}`);
    return _json(res, status, body);
  } finally {
    // Release the per-question in-flight reservation on EVERY path (a success, an image miss, a not-ready
    // session, a synchronous write throw) so the question can be sent to again once this attempt ended.
    if (questionKey) _txns.delete(questionKey);
  }
}

function register() {
  registerApiRoutes('session-queue-send', [{
    method: 'POST',
    regex: /^\/api\/sessions\/([^/]+)\/queue-send$/,
    // A local id runs the handler; a mirror id is answered by the box that owns the session (or the
    // forwarder's own 503 when that box is down) — the hub never writes to a PTY it does not hold.
    // The forwarder is read at request time off the program state leaf (see `_programsState`), so the
    // boot order between this route and lib/api/programs.js does not matter.
    handler: (req, res, url, params) => {
      const S = _programsState();
      const forward = (_deps && _deps.serveMirrorOrLocal) || (S && S.serveMirrorOrLocal);
      if (typeof forward === 'function') return forward(req, res, url, params['1'], handleQueueSend);
      // REPORT: lib/api/programs.js never booted in this process, so the mirror seam is absent — the
      // honest answer is the forwarder's own "box unavailable" 503, never a TypeError.
      return _json(res, 503, { ok: false, code: 'forward_unavailable', error: 'remote forwarder not installed' });
    },
  }]);
}

/** configure + register in one call — server/init/13.js wires this route with a single line. */
function install(deps) {
  configure(deps);
  register();
}

function _resetForTests() {
  _txns.clear();
}

module.exports = {
  configure, register, install, setDbModule, handleQueueSend, _resetForTests,
  QUEUE_SEND_MAX_BODY_BYTES, TXN_CAP, TXN_TTL_MS,
};

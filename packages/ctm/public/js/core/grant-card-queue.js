//@provides: CtmGrantCardQueue, GRANT_QUEUE_TRANSPORT_CODES, GRANT_QUEUE_POLL_MS, GRANT_QUEUE_RETRY_BASE_MS, GRANT_QUEUE_RETRY_MAX_MS, grantQueueUrlFor, grantQueuedUrlFor, grantQueueTransportCode, grantQueueRetryDelayMs, grantQueuePendingText, grantQueueOutcomeText, grantQueueLastAttemptText, grantQueueRestartLine, queueGrantDecision, cancelGrantQueuedDecision, readGrantQueue
// The CLIENT half of the hub's grant decision queue. When the owning machine is in a transport state
// (restarting / unreachable / link down) an Approve/Deny click is queued ON THE HUB, and this module
// owns the three calls that speak to it plus the fixed copy the card renders:
//
//   POST /api/programs/grants/:gid/queue?session=<EM>  {verb, fingerprint, expires_at, pending_until}
//   POST /api/programs/grants/:gid/queue?session=<EM>  {cancel:true}
//   GET  /api/programs/grants/queued?session=<EM>
//
// DUAL MODE, exactly like public/js/core/grant-failure-text.js and js/core/grant-card-util.js: the
// top-level declarations become browser globals (public/index.html and public/m/index.html load this
// file just before grant-card.js, and public/m/sw.js precaches it) and `module.exports` serves the Node
// tests plus grant-card.js's own `_grantQueue` require. `_gqText` is this module's OWN private copy of
// `_text` (classic scripts share one top-level scope; a moved helper takes its own copy).
//
// This file holds NO DOM and NO module-private state: every helper is pure or a thin fetch wrapper, and
// every fetch is the caller's own injected `fetchImpl` (the desktop's bearer fetch, the phone's
// authenticated `api` adapter) — never a global fetch.

const GRANT_QUEUE_TRANSPORT_CODES = Object.freeze(['machine_restarting', 'machine_unreachable', 'machine_link_down']);
// How often the queued read runs while a decision waits, and the self-healing re-read of the
// pending list after a transport refusal — max(Retry-After, 3 s), doubling to 15 s.
const GRANT_QUEUE_POLL_MS = 3000;
const GRANT_QUEUE_RETRY_BASE_MS = 3000;
const GRANT_QUEUE_RETRY_MAX_MS = 15000;

function _gqText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _gqEnc(value) {
  return encodeURIComponent(_gqText(value));
}

/** The queue route for one grant on one EM session (the hub-local route, never forwarded). */
function grantQueueUrlFor(grantId, sessionId) {
  return '/api/programs/grants/' + _gqEnc(grantId) + '/queue?session=' + _gqEnc(sessionId);
}

/** The queued/settled read for one EM session (the hub-local route, never forwarded). */
function grantQueuedUrlFor(sessionId) {
  return '/api/programs/grants/queued?session=' + _gqEnc(sessionId);
}

/**
 * The transport code a refusal carries, or ''. Both `code` and `error` are read (the hub's own
 * refusal writes `code`; an older/relayed body may only carry the word in `error`). A code outside the
 * three transport states is not a queue trigger.
 */
function grantQueueTransportCode(body) {
  const code = _gqText(body && (body.code || body.error)).trim();
  return GRANT_QUEUE_TRANSPORT_CODES.includes(code) ? code : '';
}

/** The re-read wait after `attempt` consecutive transport refusals — max(Retry-After, 3 s) doubling to 15 s. */
function grantQueueRetryDelayMs(retryAfterMs, attempt) {
  const base = Math.max(0, Number(retryAfterMs) || 0);
  const start = Math.max(base, GRANT_QUEUE_RETRY_BASE_MS);
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(GRANT_QUEUE_RETRY_MAX_MS, start * Math.pow(2, Math.min(n, 20)));
}

/** The machine display name a sentence names, or a plain fallback. */
function _gqMachine(machineName) {
  return _gqText(machineName).trim() || 'the machine';
}

/** The pending line — "Approved — will send when M is back" / "Denied — …". */
function grantQueuePendingText(verb, machineName) {
  return (_gqText(verb) === 'deny' ? 'Denied' : 'Approved') + ' — will send when ' + _gqMachine(machineName) + ' is back';
}

/** The ONE neutral line a read refused with a transport code paints — never "try again". */
function grantQueueRestartLine(machineName, code) {
  const name = _gqText(machineName).trim() || 'The machine';
  return name + (_gqText(code) === 'machine_restarting' ? ' is restarting' : ' is not answering')
    + ' — the card will refresh when it is back';
}

/** "last try HH:MM: M is restarting" for a queued entry the hub has already tried, else ''. */
function grantQueueLastAttemptText(entry, machineName) {
  const raw = entry && entry.lastAttempt;
  if (raw === null || raw === undefined || raw === '') return '';
  const ms = typeof raw === 'number' ? raw : Date.parse(_gqText(raw));
  if (!Number.isFinite(ms)) return '';
  const hhmm = new Date(ms).toISOString().slice(11, 16);
  return 'last try ' + hhmm + ': ' + _gqMachine(machineName) + ' is restarting';
}

// The settled outcome words. `detail` is the hub's own code; a code outside the table is
// rendered as written, so a new outcome is never silently dropped.
const GRANT_QUEUE_SETTLED_WORDS = Object.freeze({
  active: 'approved', approved: 'approved', consumed: 'used', used: 'used', denied: 'denied', revoked: 'revoked',
});

/**
 * The sentence one settled queued entry leaves on its card. `delivered` and `cancelled` are
 * the caller's own paths (today's decided line / no line), so they answer ''. Every other outcome names
 * what happened to the click — never a bare code and never "try again".
 */
function grantQueueOutcomeText(entry, machineName) {
  const outcome = _gqText(entry && entry.outcome).trim();
  const detail = _gqText(entry && entry.detail).trim();
  const machine = _gqMachine(machineName);
  if (outcome === 'settled_elsewhere') {
    return 'Not sent — this card was already ' + (GRANT_QUEUE_SETTLED_WORDS[detail] || detail || 'decided') + ' elsewhere';
  }
  if (outcome === 'refused') {
    return detail === 'card_changed'
      ? 'Not sent — the card changed while ' + machine + ' was away. Review it again.'
      : 'Not sent — the card was refused';
  }
  if (outcome === 'expired_undelivered') return 'Not sent — the card expired before ' + machine + ' came back';
  if (outcome === 'moot') return 'Not sent — the card is gone from ' + machine;
  return '';
}

/** The response's status plus its PARSED body ({} when missing/unreadable). Never throws. */
async function _gqReadBody(response) {
  const status = Number(response && response.status) || 0;
  if (!response || typeof response.json !== 'function') return { status: status, body: {} };
  try {
    const body = await response.json();
    return { status: status, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return { status: status, body: {} }; // expected: a non-JSON body carries no code — the status is still read
  }
}

/**
 * Queue one approve/deny on the hub. Never throws (a network failure is a result). The caller
 * passes the values the BOX served on the card, so the hub caps expiry at the card's own window.
 * @returns {Promise<{ok:boolean, queued:boolean, machineLive:boolean, forbidden:boolean, status:number,
 *   machine?:string, machineName?:string, id?:string, verb?:string, expiresAt?:string}>}
 */
async function queueGrantDecision(grantId, verb, sessionId, fetchImpl, opts) {
  const o = opts || {};
  const body = { verb: _gqText(verb), fingerprint: _gqText(o.fingerprint) };
  if (_gqText(o.expiresAt)) body.expires_at = _gqText(o.expiresAt);
  if (_gqText(o.pendingUntil)) body.pending_until = _gqText(o.pendingUntil);
  let response;
  try {
    response = await fetchImpl(grantQueueUrlFor(grantId, sessionId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, queued: false, machineLive: false, forbidden: false, status: 0 }; // expected: a failed queue POST is reported as "not queued"; the caller keeps today's line
  }
  const failure = await _gqReadBody(response);
  const payload = failure.body;
  const status = failure.status;
  // The hub answers 202 `{ok:true, queued:true, …}`, but the STATUS is read as "any 2xx whose
  // body says queued" — never as the literal 202. The phone's authenticated `api()` resolves the PARSED
  // body for a 2xx and exposes no status at all (public/m/private-api.js `performRequest` returns `json`),
  // so its Response-shaped adapter (grant-card/parts/03.js) can only report a generic 200: a literal-202
  // test made the phone drop a queue the hub had really stored.
  if (status >= 200 && status < 300 && payload.queued === true) {
    return {
      ok: true, queued: true, machineLive: false, forbidden: false, status: status,
      machine: _gqText(payload.machine), machineName: _gqText(payload.machineName),
      id: _gqText(payload.id), verb: _gqText(payload.verb) || _gqText(verb), expiresAt: _gqText(payload.expiresAt),
    };
  }
  return {
    ok: false, queued: false, status: status,
    machineLive: status === 409 && _gqText(payload.code) === 'machine_live',
    forbidden: status === 403,
  };
}

/** Undo — cancel a queued entry before hand-over. 404 `not_queued` means it was already sent. */
async function cancelGrantQueuedDecision(grantId, sessionId, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(grantQueueUrlFor(grantId, sessionId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ cancel: true }),
    });
  } catch {
    return { ok: false, cancelled: false, notQueued: false, status: 0 }; // expected: a failed Undo is reported as "not cancelled"; the card keeps its Undo
  }
  const failure = await _gqReadBody(response);
  const status = failure.status;
  // The same rule as `queueGrantDecision` — a 2xx whose body says `cancelled`, never the
  // literal status the phone's adapter cannot see.
  if (status >= 200 && status < 300 && failure.body.cancelled === true) {
    return { ok: true, cancelled: true, notQueued: false, status: status };
  }
  return {
    ok: false, cancelled: false, status: status,
    notQueued: status === 404 && _gqText(failure.body.code) === 'not_queued',
  };
}

/**
 * The queued/settled read for one EM session. Never throws.
 * @returns {Promise<{ok:boolean, status:number, machineName:string, health:string,
 *   queued:Array<object>, settled:Array<object>}>}
 */
async function readGrantQueue(sessionId, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(grantQueuedUrlFor(sessionId), { headers: { Accept: 'application/json' } });
  } catch {
    return { ok: false, status: 0, machineName: '', health: '', queued: [], settled: [] }; // expected: a failed queued read leaves the pending cards as they were
  }
  if (!response || response.ok !== true) {
    const failure = await _gqReadBody(response);
    return { ok: false, status: failure.status, machineName: _gqText(failure.body.machineName), health: '', queued: [], settled: [] };
  }
  const failure = await _gqReadBody(response);
  const body = failure.body;
  return {
    ok: true, status: failure.status,
    machineName: _gqText(body.machineName), health: _gqText(body.health),
    queued: Array.isArray(body.queued) ? body.queued : [],
    settled: Array.isArray(body.settled) ? body.settled : [],
  };
}

if (typeof window !== 'undefined' && window) {
  // The desktop/phone page's own handle (grant-card.js resolves it global-first at CALL time).
  window.CtmGrantCardQueue = {
    GRANT_QUEUE_TRANSPORT_CODES, GRANT_QUEUE_POLL_MS, GRANT_QUEUE_RETRY_BASE_MS, GRANT_QUEUE_RETRY_MAX_MS,
    grantQueueUrlFor, grantQueuedUrlFor, grantQueueTransportCode, grantQueueRetryDelayMs,
    grantQueuePendingText, grantQueueOutcomeText, grantQueueLastAttemptText, grantQueueRestartLine,
    queueGrantDecision, cancelGrantQueuedDecision, readGrantQueue,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    GRANT_QUEUE_TRANSPORT_CODES, GRANT_QUEUE_POLL_MS, GRANT_QUEUE_RETRY_BASE_MS, GRANT_QUEUE_RETRY_MAX_MS,
    grantQueueUrlFor, grantQueuedUrlFor, grantQueueTransportCode, grantQueueRetryDelayMs,
    grantQueuePendingText, grantQueueOutcomeText, grantQueueLastAttemptText, grantQueueRestartLine,
    queueGrantDecision, cancelGrantQueuedDecision, readGrantQueue,
  };
}

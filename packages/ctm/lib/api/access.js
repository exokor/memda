'use strict';

const { registerApiRoutes } = require('../api-router');
const { sendConditionalJson } = require('./conditional-json');
const { manifestEtagBody } = require('../instance-manifest-runtime');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

async function handleStorageShadowStats(req, res) {
  void req;
  try {
    _deps.sendJsonResponse(res, 200, await _deps.getStorageShadowStatsPayload());
  } catch (error) {
    _deps.sendJsonResponse(res, 500, {
      ok: false,
      error: error?.message || String(error),
    });
  }
}

async function handleDomainSplit(req, res) {
  void req;
  try {
    const payload = await _deps.runDomainSplitHealthProbe({
      dbPath: _deps.getDbPath(),
      backupDir: _deps.getBackupDir(),
    });
    _deps.sendJsonResponse(res, 200, payload);
  } catch (error) {
    _deps.sendJsonResponse(res, 503, {
      ok: false,
      error: error?.message || String(error),
    });
  }
}

function handleWsTicket(req, res) {
  const ticket = _deps.createWsAuthTicket(req, req.ctmAuth);
  res.writeHead(200, {
    'Content-Type': 'application/json',
    ...(req.ctmAuth?.principal?.kind === 'owner'
      ? { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }
      : {}),
  });
  res.end(JSON.stringify({ ok: true, ...ticket }));
}

function handleAuthMe(req, res) {
  // No Content-Type here — a 304 must carry none, and the 200 branch below supplies it.
  const headers = {
    'Cache-Control': 'no-store',
    ...(req.ctmAuth?.principal?.kind === 'owner'
      ? { 'Referrer-Policy': 'no-referrer' }
      : {}),
  };
  const cookieToken = _deps.getTokenFromCookie(req);
  if (cookieToken && req.ctmAuth?.authenticated
    && !req.ctmAuth?.isLoopback && req.ctmAuth?.source === 'device-token') {
    headers['Set-Cookie'] = _deps.tokenCookie(
      cookieToken,
      _deps.requestIsHttpsForMobileAuth(req),
    );
  }
  const payload = { auth: _deps.publicAuthContext(req.ctmAuth) };
  // A minted cookie is a state change: it never rides a 304.
  if (headers['Set-Cookie']) {
    res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
    return;
  }
  sendConditionalJson(req, res, 200, payload, headers);
}

// One atomic identity read. The auth context and the instance
// manifest are computed inside this single handler, from the same req.ctmAuth,
// so a principal change between the two is impossible — the client's second
// bracketing /api/auth/me read is no longer needed. It is conditional exactly
// like the two reads it replaces (Dev Tunnel egress): the tag hashes the auth
// context plus the manifest minus its per-read noise, so a 304 means the caller
// already holds these exact bytes — as fresh as a 200, revalidated on every read.
// Unlike /api/auth/me it never mints the device cookie (that stays its duty).
async function handleAuthIdentity(req, res) {
  const headers = {
    ...(req.ctmAuth?.principal?.kind === 'owner'
      ? { 'Referrer-Policy': 'no-referrer' }
      : {}),
  };
  const manifest = await _deps.instanceManifestPayload();
  const auth = _deps.publicAuthContext(req.ctmAuth);
  sendConditionalJson(req, res, 200, { ok: true, auth, manifest }, headers,
    { etagBody: { ok: true, auth, manifest: manifestEtagBody(manifest) } });
}

async function handlePhoneHealth(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(await _deps.phoneAccessHealthPayload(req)));
}

// The phone's return receipt door.
// The phone records each return (hidden duration, every request's timing and outcome, when the list
// became current) and posts it here, so the OWNER'S real phone — not an emulator — says which return
// fault it hits. Same auth class as /api/phone/health, one row per receipt, written
// through lib/runtime-event-buffer.js (never raw SQL).
// The field allow-list is the WHOLE shape — an unknown caller key can never ride along, and
// no session title, email or account name is among the fields this rebuilds.
const RETURN_RECEIPT_EVENT_TYPE = 'phone-return-receipt';
// The adapter column is an enum (lib/runtime-contract.js:7 ADAPTERS), and this receipt is not
// produced by an agent adapter at all — so it takes the same 'unknown' a CTM-internal event does
// (lib/db-integrity-probe.js:84). Anything else (e.g. 'ctm') normalizes to 'unknown' anyway.
const RETURN_RECEIPT_ADAPTER = 'unknown';
// The buffer's writer requires a non-empty ctm_session_id (lib/runtime-event-buffer.js:93), and the
// reader (lib/runtime-events-read.js:87-89) returns [] for an empty one, so the receipt carries this
// constant family id instead of ''. NOT a session id: it names the phone-status receipt family.
const RETURN_RECEIPT_SESSION_ID = 'phone-status-receipt';
const RETURN_RECEIPT_MAX_BYTES = 8192;
const RETURN_RECEIPT_MAX_REQUESTS = 16;
const RETURN_RECEIPT_MAX_PILL = 8;
const RETURN_RECEIPT_TRIGGERS = new Set(['visibilitychange', 'pageshow', 'focus', 'online']);
const RETURN_RECEIPT_GATES = new Set(['', 'not_ready', 'offline', 'not_foreground', 'edge_blocked']);

function _receiptInt(value, max) {
  // `null`/`undefined`/`''` mean "not measured" and must stay null: `Number(null)` is 0, so a plain
  // coercion would turn "the list never became current" into "it was current at 0 ms".
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.round(n), max);
}

function sanitizeReturnReceipt(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const epoch = _receiptInt(raw.epoch, 1e9);
  if (epoch === null) return null;
  const requests = Array.isArray(raw.requests)
    ? raw.requests.slice(0, RETURN_RECEIPT_MAX_REQUESTS).map((r) => {
      if (!r || typeof r !== 'object') return null;
      const startMs = _receiptInt(r.startMs, 1e12);
      const endMs = _receiptInt(r.endMs, 1e12);
      return {
        path: String(r.path == null ? '' : r.path).split('?')[0].split('#')[0].slice(0, 200),
        startMs: startMs === null ? 0 : startMs,
        endMs: endMs === null ? 0 : endMs,
        status: r.status === null || r.status === undefined || !Number.isFinite(Number(r.status)) ? null : Math.round(Number(r.status)),
        error: typeof r.error === 'string' ? r.error.slice(0, 120) : null,
      };
    }).filter(Boolean)
    : [];
  const pillTimeline = Array.isArray(raw.pillTimeline)
    ? raw.pillTimeline.slice(0, RETURN_RECEIPT_MAX_PILL).map((p) => {
      if (!p || typeof p !== 'object') return null;
      const t = _receiptInt(p.t, 1e12);
      return { t: t === null ? 0 : t, text: String(p.text == null ? '' : p.text).slice(0, 40) };
    }).filter(Boolean)
    : [];
  const appliedMs = _receiptInt(raw.appliedMs, 1e12);
  const timeToCurrentMs = _receiptInt(raw.timeToCurrentMs, 1e12);
  return {
    v: 1,
    epoch,
    trigger: RETURN_RECEIPT_TRIGGERS.has(raw.trigger) ? raw.trigger : 'focus',
    persisted: raw.persisted === true,
    hiddenMs: _receiptInt(raw.hiddenMs, 1e12) || 0,
    gatedBy: RETURN_RECEIPT_GATES.has(raw.gatedBy) ? raw.gatedBy : '',
    requests,
    appliedMs,
    timeToCurrentMs,
    pillTimeline,
    sessionsCount: _receiptInt(raw.sessionsCount, 1e6) || 0,
  };
}

// Bounded body read: the door's own 8 KiB cap, so an oversized post is refused with 413 before the
// JSON is ever parsed.
function readBoundedJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const fail = (code) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(code), { code }));
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) { fail('payload_too_large'); req.destroy?.(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) { resolve({}); return; }
      try { resolve(JSON.parse(text)); } catch { reject(Object.assign(new Error('invalid_json'), { code: 'invalid_json' })); }
    });
    req.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
  });
}

function runtimeEventBuffer() {
  const source = _deps.runtimeEventBuffer || _deps._runtimeEventBuffer;
  if (typeof source === 'function') return source();
  return source || null;
}

async function handlePhoneReturnReceipt(req, res) {
  let raw;
  try {
    raw = await readBoundedJsonBody(req, RETURN_RECEIPT_MAX_BYTES);
  } catch (error) {
    const tooLarge = error?.code === 'payload_too_large';
    res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: tooLarge ? 'payload_too_large' : 'invalid_json' }));
    return;
  }
  const receipt = sanitizeReturnReceipt(raw);
  if (!receipt) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'invalid_receipt' }));
    return;
  }
  const buffer = runtimeEventBuffer();
  if (buffer && typeof buffer.enqueue === 'function') {
    try {
      // Best-effort telemetry: the buffer's own flush/retry owns persistence, so the door never
      // waits on the DB and a buffer rejection (closed/overflowed) must not fail the phone's return.
      const pending = buffer.enqueue({
        ctmSessionId: RETURN_RECEIPT_SESSION_ID,
        type: RETURN_RECEIPT_EVENT_TYPE,
        adapter: RETURN_RECEIPT_ADAPTER,
        payload: receipt,
      });
      if (pending && typeof pending.catch === 'function') pending.catch(/* expected: the buffer's own flush/retry owns persistence, so a rejected enqueue must never fail the phone's return */ () => {});
    } catch { /* expected: a closed buffer drops the receipt; the phone's return must not fail on telemetry */ }
  }
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

async function handlePhoneAdminHealth(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(await _deps.phoneAccessAdminHealthPayload(req)));
}

function handleAuthRules(req, res) {
  void req;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    http: _deps.listHttpAuthRules(),
    ws: _deps.listWsAuthRules(),
  }));
}

async function handleDelegated(req, res, url, handler, context, errorCode) {
  try {
    const handled = await handler(req, res, url, context(req));
    if (!handled && !res.writableEnded) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    }
  } catch (error) {
    _deps.endApiDispatchError(res, error, errorCode);
  }
}

function register() {
  registerApiRoutes('storage-shadow', [
    {
      // This route used to sit
      // in the pre-auth `api-cloudflare` phase, i.e. behind only the Cloudflare-Access check (a
      // no-op off-Cloudflare) and with no credential check of its own. `api-authorized-early` is
      // the phase its own module-mates below use: it is dispatched by
      // `_dispatchAuthorizedApiRequest` (server/parts/11-authorize-ws.js:730-732) strictly AFTER
      // `_authorizeHttpRequest` (:848), so the handler now requires a CTM credential.
      phase: 'api-authorized-early',
      method: 'GET',
      path: '/api/storage/shadow-stats',
      handler: handleStorageShadowStats,
    },
  ]);
  registerApiRoutes('access', [
    { phase: 'api-authorized-early', method: 'GET', path: '/api/diagnostics/domain-split', handler: handleDomainSplit },
    { phase: 'api-authorized-early', method: 'POST', path: '/api/auth/ws-ticket', handler: handleWsTicket },
    { phase: 'api-authorized-early', method: 'GET', path: '/api/auth/me', handler: handleAuthMe },
    { phase: 'api-authorized-early', method: 'GET', path: '/api/auth/identity', handler: handleAuthIdentity },
    { phase: 'api-authorized-early', method: 'GET', path: '/api/phone/health', handler: handlePhoneHealth },
    { phase: 'api-authorized-early', method: 'GET', path: '/api/phone/admin-health', handler: handlePhoneAdminHealth },
    { phase: 'api-authorized-early', method: 'POST', path: '/api/phone/return-receipt', handler: handlePhoneReturnReceipt },
    { phase: 'api-authorized-early', method: 'GET', path: '/api/auth/rules', handler: handleAuthRules },
    {
      phase: 'api-authorized-early', method: '*', prefix: '/api/auth/',
      handler: (req, res, url) => handleDelegated(
        req, res, url, _deps.handleMobileAuthApi, _deps.mobileAuthContext, 'auth_error',
      ),
    },
    {
      phase: 'api-authorized-early', method: '*', prefix: '/api/push/',
      handler: (req, res, url) => handleDelegated(
        req, res, url, _deps.handleMobilePushApi, _deps.mobilePushContext, 'push_error',
      ),
    },
    {
      phase: 'api-authorized-early', method: '*', prefix: '/api/remote/',
      handler: (req, res, url) => handleDelegated(
        req, res, url, _deps.handleRemoteApi, () => undefined, 'remote_error',
      ),
    },
  ]);
}

module.exports = {
  configure,
  handleStorageShadowStats,
  handleDomainSplit,
  handleWsTicket,
  handleAuthMe,
  handleAuthIdentity,
  handlePhoneHealth,
  handlePhoneAdminHealth,
  handlePhoneReturnReceipt,
  sanitizeReturnReceipt,
  RETURN_RECEIPT_EVENT_TYPE,
  RETURN_RECEIPT_SESSION_ID,
  RETURN_RECEIPT_ADAPTER,
  RETURN_RECEIPT_MAX_BYTES,
  handleAuthRules,
  register,
};

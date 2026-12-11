'use strict';
const S = require('../state');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const DEFAULT_TIMEOUT_MS = 8000;



// ---------------------------------------------------------------------------
// Evidence redaction — evidence/error strings must never leak secret VALUES
// (device tokens, ws tickets, cookies, ...). Status codes, header NAMES, and
// short structural ids (instance ids, URLs, paths) are fine and are preserved.
// ---------------------------------------------------------------------------

function redactSecrets(input) {
  let s = String(input == null ? '' : input);
  // Authorization-style "Bearer <token>" / "Basic <token>" — handled before the
  // generic key=value pass below so "Authorization: Bearer ..." redacts once,
  // cleanly, instead of the two patterns fighting over the same substring.
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]');
  // key=value / key: value secrets (token, secret, password, api key, ticket, cookie).
  // Skips values that are already "[redacted]" so it never re-eats the replacement above.
  s = s.replace(
    /\b(token|secret|password|api[_-]?key|ticket|cookie)\s*[=:]\s*["']?(?!\[redacted\])[^\s"',;]{4,}["']?/gi,
    (_m, name) => `${name}=[redacted]`,
  );
  // Fallback: any long opaque-looking token (base64url/hex, 32+ chars, no internal
  // whitespace). Long enough that it will not catch ordinary instance ids, hostnames,
  // or paths, which this module's own evidence strings rely on being readable.
  s = s.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
  return s;
}

// ---------------------------------------------------------------------------
// Small internal helpers
// ---------------------------------------------------------------------------

function withTimeout(promiseLike, ms, label) {
  const timeoutMs = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(`${label || 'check'} timed out after ${timeoutMs}ms`), { code: 'timeout' }));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    Promise.resolve()
      .then(() => promiseLike)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
  });
}

function makeCheck(id, title, status, evidence, error) {
  const out = { id, title, status, evidence: redactSecrets(evidence || '') };
  if (error !== undefined && error !== null && error !== '') {
    out.error = redactSecrets(typeof error === 'string' ? error : String(error));
  }
  return out;
}

function pass(id, title, evidence) {
  return makeCheck(id, title, 'pass', evidence);
}

function fail(id, title, evidence, error) {
  return makeCheck(id, title, 'fail', evidence, error);
}

function skipped(id, title, reason) {
  return makeCheck(id, title, 'skipped', reason);
}

function errMessage(err) {
  return (err && err.message) ? err.message : String(err || 'unknown error');
}

async function doFetch(ctx, url, options, timeoutMs) {
  const fetchImpl = typeof ctx.fetchImpl === 'function' ? ctx.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable in this runtime');
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    return await fetchImpl(url, { ...(options || {}), signal: controller ? controller.signal : undefined });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function toWsUrl(origin) {
  try {
    const u = new URL(origin);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return u.toString();
  } catch {
    return '';
  }
}

// Production WS-ticket probe: a raw HTTP Upgrade request (node http/https), the
// same house pattern as probeMicrosoftDevTunnelPublicAccess (microsoft-dev-tunnel-setup.js:1194)
// generalized to the WS upgrade path. It does not implement the WebSocket framing
// protocol — it only needs to observe (a) whether the server ever completes the
// upgrade (101) and (b) if it does, whether the connection is torn down promptly
// without ever becoming a usable session. Per server.js's real contract
// (wss.on('connection'), ~:23281), an unauthenticated/ticketless remote request
// DOES receive a 101 (the ws library completes the handshake at the HTTP layer)
// and is then closed immediately with 4001 ws_ticket_invalid/unauthorized — so
// both "never upgraded" and "upgraded then closed promptly" count as rejection.
function defaultWsProbe({ url, timeoutMs }) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve({ error: 'invalid_url' });
      return;
    }
    const isTls = target.protocol === 'wss:';
    const mod = isTls ? https : http;
    const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let req;
    try {
      req = mod.request({
        hostname: target.hostname,
        port: target.port || (isTls ? 443 : 80),
        path: `${target.pathname || '/'}${target.search || ''}`,
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          Origin: `${isTls ? 'https' : 'http'}://${target.host}`,
        },
      });
    } catch (err) {
      finish({ error: errMessage(err) });
      return;
    }

    const overallTimer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish({ upgraded: false, statusCode: null, timedOut: true });
    }, boundedTimeoutMs);
    if (overallTimer.unref) overallTimer.unref();

    req.on('upgrade', (res, socket) => {
      // Give the server a short window (bounded by the overall timeout) to close
      // the socket on its own, as the real ws_ticket_invalid path does.
      const closeWindowMs = Math.min(2000, Math.max(200, boundedTimeoutMs));
      const closeTimer = setTimeout(() => {
        clearTimeout(overallTimer);
        try { socket.destroy(); } catch {}
        finish({ upgraded: true, statusCode: res.statusCode, closedPromptly: false });
      }, closeWindowMs);
      if (closeTimer.unref) closeTimer.unref();
      socket.once('close', () => {
        clearTimeout(overallTimer);
        clearTimeout(closeTimer);
        finish({ upgraded: true, statusCode: res.statusCode, closedPromptly: true });
      });
      socket.on('error', () => {});
    });
    req.on('response', (res) => {
      clearTimeout(overallTimer);
      try { res.resume(); } catch {}
      finish({ upgraded: false, statusCode: res.statusCode });
    });
    req.on('error', (err) => {
      clearTimeout(overallTimer);
      finish({ error: errMessage(err) });
    });
    req.end();
  });
}

async function defaultAdminProbe(ctx, { origin, headers, timeoutMs }) {
  const res = await doFetch(ctx, `${origin}/api/setup/network`, { method: 'GET', headers }, timeoutMs);
  return { status: Number((res && res.status) || 0) };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

// 1. public_unauth_api_rejected — the public origin must never answer a mutating
// or read-of-private-data API without credentials. Tests two paths: a bare
// `/api/sessions` (falls through to the auth_rule_missing default-deny for
// remote unauthenticated callers) and `/api/setup/network` (explicit admin-scope
// rule, auth-rules.js:97) — proving both the fallback and an explicit rule reject.
async function checkPublicUnauthApiRejected(ctx, timeoutMs) {
  const id = 'public_unauth_api_rejected';
  const title = 'Public API rejects unauthenticated requests';
  if (!ctx.publicOrigin) return skipped(id, title, 'no publicOrigin configured');

  const paths = ['/api/sessions', '/api/setup/network'];
  const seen = [];
  for (const p of paths) {
    let res;
    try {
      res = await doFetch(ctx, `${ctx.publicOrigin}${p}`, { method: 'GET' }, timeoutMs);
    } catch (err) {
      return fail(id, title, `GET ${p} -> network error`, errMessage(err));
    }
    const status = Number((res && res.status) || 0);
    seen.push(`${p}=${status}`);
    if (status === 200) {
      return fail(id, title, `unauthenticated GET ${p} returned 200 (expected 401/403)`);
    }
    if (status !== 401 && status !== 403) {
      return fail(id, title, `unauthenticated GET ${p} returned unexpected status ${status} (expected 401/403)`);
    }
  }
  return pass(id, title, `unauthenticated requests rejected: ${seen.join(', ')}`);
}

// 2. public_static_bootstrap_ok — the static/bootstrap surface is allowed to load
// unauthenticated in ctm_authenticated mode; only a non-5xx response is required.
async function checkPublicStaticBootstrapOk(ctx, timeoutMs) {
  const id = 'public_static_bootstrap_ok';
  const title = 'Public static/bootstrap surface loads';
  if (!ctx.publicOrigin) return skipped(id, title, 'no publicOrigin configured');

  let res;
  try {
    res = await doFetch(ctx, `${ctx.publicOrigin}/`, { method: 'GET' }, timeoutMs);
  } catch (err) {
    return fail(id, title, 'GET / -> network error', errMessage(err));
  }
  const status = Number((res && res.status) || 0);
  if (!status || status >= 500) {
    return fail(id, title, `GET / returned ${status || 'no status'} (expected non-5xx)`);
  }
  return pass(id, title, `GET / returned ${status}`);
}

// 3. public_ws_ticket_required — a raw WS upgrade with no ticket must not result
// in a usable connection (either the upgrade never completes, or it completes and
// is closed promptly — see defaultWsProbe for why both count as "rejected").
async function checkPublicWsTicketRequired(ctx, timeoutMs) {
  const id = 'public_ws_ticket_required';
  const title = 'WebSocket upgrade without a ticket is rejected';
  if (!ctx.publicOrigin) return skipped(id, title, 'no publicOrigin configured');

  const wsUrl = toWsUrl(ctx.publicOrigin);
  if (!wsUrl) return fail(id, title, `could not derive a ws:// URL from ${ctx.publicOrigin}`);

  const httpRequestImpl = typeof ctx.httpRequestImpl === 'function' ? ctx.httpRequestImpl : defaultWsProbe;
  let result;
  try {
    result = await withTimeout(httpRequestImpl({ url: wsUrl, timeoutMs }), timeoutMs, 'ws probe');
  } catch (err) {
    return fail(id, title, 'ws probe error', errMessage(err));
  }
  if (result && result.error) {
    return fail(id, title, `ws probe error: ${result.error}`);
  }
  if (!result || !result.upgraded) {
    const statusNote = result && result.statusCode != null ? `status ${result.statusCode}` : 'no upgrade';
    return pass(id, title, `upgrade rejected before completion (${statusNote})`);
  }
  if (result.closedPromptly) {
    return pass(id, title, 'upgrade completed (101) but the connection was closed promptly without a valid ticket');
  }
  return fail(id, title, 'WebSocket connection without a ticket remained open');
}

// 4. instance_identity_match — the wizard's local manifest getter (wired by the
// caller; e.g. lib/instance-manifest.js's buildInstanceManifest, or a read of
// GET /api/instance/manifest) must report the pinned CTM_INSTANCE_ID.
async function checkInstanceIdentityMatch(ctx) {
  const id = 'instance_identity_match';
  const title = 'Local instance identity matches the pinned instance id';
  if (typeof ctx.getManifest !== 'function') {
    return skipped(id, title, 'no manifest getter provided');
  }
  if (!ctx.expectedInstanceId) {
    return skipped(id, title, 'no expected instance id configured');
  }

  let manifest;
  try {
    manifest = await ctx.getManifest();
  } catch (err) {
    return fail(id, title, 'manifest getter threw', errMessage(err));
  }
  const actual = manifest && manifest.instanceId;
  if (!actual) {
    return fail(id, title, `manifest getter returned no instanceId (expected=${ctx.expectedInstanceId})`);
  }
  if (actual !== ctx.expectedInstanceId) {
    return fail(id, title, `instance id mismatch: expected=${ctx.expectedInstanceId} actual=${actual}`);
  }
  return pass(id, title, `instance id stable: ${actual}`);
}

// 5. scoped_token_limits — a read/respond-scoped device token can use an allowed
// read API but is rejected by an admin-only one. Skipped unless the caller
// supplies a disposable test token (never a real device's live token).
async function checkScopedTokenLimits(ctx, timeoutMs) {
  const id = 'scoped_token_limits';
  const title = 'Scoped device token can read but not administer';
  if (!ctx.deviceToken) return skipped(id, title, 'no test device token provided');
  const origin = ctx.publicOrigin || ctx.privateUrl;
  if (!origin) return skipped(id, title, 'no publicOrigin or privateUrl configured to test the token against');

  const headers = { Authorization: `Bearer ${ctx.deviceToken}` };

  let readRes;
  try {
    readRes = await doFetch(ctx, `${origin}/api/recent-sessions`, { method: 'GET', headers }, timeoutMs);
  } catch (err) {
    return fail(id, title, 'read probe network error', errMessage(err));
  }
  const readStatus = Number((readRes && readRes.status) || 0);
  if (readStatus !== 200) {
    return fail(id, title, `scoped token read probe GET /api/recent-sessions returned ${readStatus} (expected 200)`);
  }

  const adminProbe = typeof ctx.adminProbe === 'function' ? ctx.adminProbe : (probeCtx) => defaultAdminProbe(ctx, probeCtx);
  let adminResult;
  try {
    adminResult = await withTimeout(
      Promise.resolve(adminProbe({ origin, token: ctx.deviceToken, headers, timeoutMs })),
      timeoutMs,
      'admin probe',
    );
  } catch (err) {
    return fail(id, title, 'admin probe error', errMessage(err));
  }
  const adminStatus = Number((adminResult && adminResult.status) || 0);
  if (adminStatus !== 401 && adminStatus !== 403) {
    return fail(id, title, `scoped token admin probe returned ${adminStatus} (expected 401/403)`);
  }
  return pass(id, title, `read=${readStatus} admin=${adminStatus}`);
}

// 6. revocation_closes_access — only runs when the caller wires a disposable
// revocation probe (revoke a throwaway token/device, re-test that access is
// closed). The id/shape is kept stable now so the wizard/UI can render this
// check before that plumbing lands.
async function checkRevocationClosesAccess(ctx, timeoutMs) {
  const id = 'revocation_closes_access';
  const title = 'Revoking a device promptly closes its access';
  if (typeof ctx.revokeProbe !== 'function') {
    return skipped(id, title, 'requires disposable device token');
  }

  let result;
  try {
    result = await withTimeout(Promise.resolve(ctx.revokeProbe()), timeoutMs, 'revocation probe');
  } catch (err) {
    return fail(id, title, 'revocation probe threw', errMessage(err));
  }
  if (result && result.ok) {
    return pass(id, title, result.evidence || 'access closed after revocation');
  }
  return fail(id, title, (result && result.evidence) || 'access was not closed after revocation');
}

// 7. private_path_alive — the private admin path (tailnet/loopback) must still
// answer /livez independent of the public provider.
async function checkPrivatePathAlive(ctx, timeoutMs) {
  const id = 'private_path_alive';
  const title = 'Private admin path answers /livez';
  if (!ctx.privateUrl) return skipped(id, title, 'no privateUrl configured');

  let res;
  try {
    res = await doFetch(ctx, `${ctx.privateUrl}/livez`, { method: 'GET' }, timeoutMs);
  } catch (err) {
    return fail(id, title, 'GET /livez network error', errMessage(err));
  }
  const status = Number((res && res.status) || 0);
  if (status !== 200) {
    return fail(id, title, `GET ${ctx.privateUrl}/livez returned ${status} (expected 200)`);
  }
  return pass(id, title, 'GET /livez returned 200');
}

// 8. wan_exposure_scan — external port-scan assist. Skipped when the
// caller has not wired a scanner (lib/wan-scan.js's createWanScan()); when
// ctx.wanScan is provided, this check re-runs it. A real 'open' finding fails;
// incomplete or unknown probe evidence skips. This check
// is an assist that re-verifies the router-check step — it never gates step 2
// itself, only step 9's acceptance verdict.
async function checkWanExposureScan(ctx, timeoutMs) {
  const id = 'wan_exposure_scan';
  const title = 'External WAN exposure scan';
  if (!ctx.wanScan || typeof ctx.wanScan.scan !== 'function') {
    return skipped(id, title, 'no wanScan configured (external scan assist)');
  }

  let result;
  try {
    result = await withTimeout(Promise.resolve(ctx.wanScan.scan()), timeoutMs, 'wan scan');
  } catch (err) {
    return fail(id, title, 'wan scan threw or timed out', errMessage(err));
  }
  const outcome = S.wanAcceptanceOutcome(result);
  return makeCheck(id, title, outcome.status, outcome.evidence, outcome.error);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function runGoliveAcceptance(ctx) {
  const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
  const requiredCheckIds = S.requiredCheckIdsFor(safeCtx);
  const ranAt = new Date().toISOString();
  const timeoutMs = Number(safeCtx.timeoutMs) > 0 ? Number(safeCtx.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const log = typeof safeCtx.log === 'function' ? safeCtx.log : () => {};

  const checks = [];
  for (const spec of S.CHECKS) {
    let result;
    try {
      result = await withTimeout(
        Promise.resolve().then(() => spec.run(safeCtx, timeoutMs)),
        timeoutMs,
        spec.id,
      );
    } catch (err) {
      result = fail(spec.id, spec.title, 'check threw or timed out', errMessage(err));
    }
    if (!result || typeof result !== 'object' || !result.status) {
      result = fail(spec.id, spec.title, 'check returned no result');
    }
    checks.push({ ...result, required: requiredCheckIds.has(result.id) });
    try { log({ id: result.id, status: result.status, evidence: result.evidence }); } catch { /* logging must never break the run */ }
  }

  const requiredCheckIdList = S.CHECK_IDS.filter((id) => requiredCheckIds.has(id));
  const complete = requiredCheckIdList.length > 0
    && requiredCheckIdList.every((id) => checks.find((c) => c.id === id)?.status === 'pass');
  const ok = complete && checks.every((c) => c.status !== 'fail');
  return { ok, complete, required_check_ids: requiredCheckIdList, ran_at: ranAt, checks };
}
exports.redactSecrets = redactSecrets;
exports.withTimeout = withTimeout;
exports.makeCheck = makeCheck;
exports.pass = pass;
exports.fail = fail;
exports.skipped = skipped;
exports.errMessage = errMessage;
exports.doFetch = doFetch;
exports.toWsUrl = toWsUrl;
exports.defaultWsProbe = defaultWsProbe;
exports.defaultAdminProbe = defaultAdminProbe;
exports.checkPublicUnauthApiRejected = checkPublicUnauthApiRejected;
exports.checkPublicStaticBootstrapOk = checkPublicStaticBootstrapOk;
exports.checkPublicWsTicketRequired = checkPublicWsTicketRequired;
exports.checkInstanceIdentityMatch = checkInstanceIdentityMatch;
exports.checkScopedTokenLimits = checkScopedTokenLimits;
exports.checkRevocationClosesAccess = checkRevocationClosesAccess;
exports.checkPrivatePathAlive = checkPrivatePathAlive;
exports.checkWanExposureScan = checkWanExposureScan;
exports.runGoliveAcceptance = runGoliveAcceptance;

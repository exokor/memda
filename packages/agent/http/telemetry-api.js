'use strict';

// Verbatim-moved out of handleMemdaApi
// (api-memda.js) — telemetry ingest/summary/storage/cleanup/feedback/events
// routes. Deps (getTelemetryDb, telemetryClientIp, observeFeedbackIp,
// feedbackIdentityKey, cleanTelemetryText, telemetrySinceDateTime,
// parseTelemetryDays, parseTelemetryLimit, parseTelemetryOffset,
// telemetryParamEnabled, telemetryEventsByTypeSince, telemetryErrorGroupsSince,
// telemetryEmbeddingFeatureAdoption, telemetryPrefixUpperBound,
// telemetrySetIntersectionSize, telemetrySetDifferenceSize, telemetryAdminAuth,
// getTelemetryStorageStatus, runTelemetryCleanup, parseFeedbackReport,
// errorSink) are injected per-call from api-memda.js's module state — those
// helpers are shared with the separate POST /api/memda/feedback/submit route
// (still in api-memda.js) so they stay defined there rather than moving, same
// pattern as handleListeningApi's { brain, ensureBrainInit } — no circular
// require back onto api-memda.js. `handleTelemetryApi._rlState`/`_rlTimer` are
// module-state rate-limit bookkeeping (renamed from handleMemdaApi._rlMap/
// _rlTimer, moved verbatim): one sweep timer and one counter map per limit —
// per-IP ingest, per-token ingest, per-IP register and the global per-day
// register count.
const crypto = require('node:crypto');
const { jsonResponse, readBody } = require('./api-utils');
const { boolFlag, strFlag } = require('../lib/env-flags');

// OSS telemetry endpoint: a Memda build posts to the same hosted ingest app under
// the renamed `/api/memda/...` path family (telemetry/* and feedback/submit). The
// app keeps ONE route table: an alias path is rewritten onto its canonical path
// before auth and dispatch, so both families reach the same handlers.
const INGEST_PATH_ALIASES = Object.freeze([
  ['/api/memda/telemetry/', '/api/memda/telemetry/'],
  ['/api/memda/feedback/submit', '/api/memda/feedback/submit'],
]);

// The telemetry route table: every route handleTelemetryApi() answers, with who may call it.
// `public` routes are open at the outer gate (http/auth.js PUBLIC_ROUTES) and do their own
// validation and rate limiting; `secret` routes answer 401 unless the `key` query parameter matches the telemetry secret
// when one is set; `admin` routes additionally answer 503 when none is set. The real-listener
// gate test walks THIS table and
// greps this file for every route-path comparison literal, so a route added to the handler
// without a row here fails that test.
const TELEMETRY_ROUTES = Object.freeze([
  Object.freeze({ method: 'POST', path: '/api/memda/telemetry/register', access: 'public' }),
  Object.freeze({ method: 'POST', path: '/api/memda/telemetry/ingest', access: 'public' }),
  Object.freeze({ method: 'GET', path: '/api/memda/telemetry/summary', access: 'secret' }),
  Object.freeze({ method: 'GET', path: '/api/memda/telemetry/storage', access: 'admin' }),
  Object.freeze({ method: 'POST', path: '/api/memda/telemetry/cleanup', access: 'admin' }),
  Object.freeze({ method: 'GET', path: '/api/memda/telemetry/feedback', access: 'secret' }),
  Object.freeze({ method: 'GET', path: '/api/memda/telemetry/events', access: 'secret' }),
]);

function canonicalIngestPath(pathname) {
  const p = String(pathname || '');
  for (const [alias, canonical] of INGEST_PATH_ALIASES) {
    // Kept deliberately: the export's mechanical rename rewrites BOTH sides of an alias to the
    // same /api/memda/... spelling, and this guard then no-ops instead of rewriting a path onto
    // itself (which would still be correct, but this keeps the intent explicit).
    if (alias === canonical) continue;
    if (alias.endsWith('/') ? p.startsWith(alias) : p === alias) return canonical + p.slice(alias.length);
  }
  return p;
}

// Rewrites `url.pathname` in place when it is an ingest alias; returns the URL.
function canonicalizeIngestUrl(url) {
  if (url && typeof url.pathname === 'string') {
    const canonical = canonicalIngestPath(url.pathname);
    if (canonical !== url.pathname) url.pathname = canonical;
  }
  return url;
}

// ---------------------------------------------------------------------------
// Ingest authorization
//
// The hosted app is Memda in telemetry-server mode and both it and every client
// that posts to it are open source, so a shared secret / HMAC key would be public
// the moment it shipped. Instead an install registers ONCE
// (POST /api/memda/telemetry/register, /api/memda/... alias included) and gets
// back 32 random bytes; the server keeps only sha256(token), so a database leak
// hands out no working token, and re-registering rotates it per install.
//
// Unsigned ingest is REJECTED by default in the OSS build: a token shipped
// in an open-source client is attribution, not access control, so an unsigned post is refused
// unless the collector role explicitly opts in with MEMDA_TELEMETRY_LEGACY_UNSIGNED=1/true
// (the older 'reject'/'0' spellings keep refusing). An accepted unsigned post is counted in
// the `legacy` bucket and answered with `auth: 'legacy'`. A wrong token is ALWAYS 401 —
// never legacy.
// ---------------------------------------------------------------------------
const TELEMETRY_INGEST_MAX_PER_IP_PER_MIN = 60; // pre-existing behaviour, unchanged
const TELEMETRY_INGEST_MAX_PER_TOKEN_PER_MIN = 120;
const TELEMETRY_REGISTER_MAX_PER_IP_PER_HOUR = 10;
const TELEMETRY_REGISTER_MAX_PER_DAY = 5000;
const TELEMETRY_INSTALL_ID_RE = /^[A-Za-z0-9_.:-]{8,160}$/;
const TELEMETRY_RL_WINDOW_MS = 60000;
// Machines that any install reported as the owner's own (profile 'owner').
const OWNER_MACHINES_SQL = "SELECT machine_bucket FROM telemetry_installs WHERE profile = 'owner' AND machine_bucket IS NOT NULL AND machine_bucket != ''";

// The client's build profile. Anything but the two known values is unknown (null), and the
// install upsert never lets an unknown overwrite a known one.
function telemetryPayloadProfile(body) {
  return body.profile === 'owner' || body.profile === 'core' ? body.profile : null;
}

// The active counts without owner machines. A machine is an owner machine once any of its
// installs reported profile 'owner'; a null profile (an older client) is unknown and stays in. The
// summary's existing totals are unchanged.
function telemetryCoreActiveCounts(tdb, since, stableIdentitySql) {
  return {
    active_installs_core: tdb.prepare(
      `SELECT count(DISTINCT ${stableIdentitySql}) as cnt FROM telemetry_installs
       WHERE last_seen >= ? AND COALESCE(profile, '') != 'owner'
         AND (machine_bucket IS NULL OR machine_bucket = '' OR machine_bucket NOT IN (${OWNER_MACHINES_SQL}))`
    ).get(since).cnt,
    active_machines_core: tdb.prepare(
      `SELECT count(DISTINCT machine_bucket) as cnt FROM telemetry_installs
       WHERE last_seen >= ? AND machine_bucket IS NOT NULL AND machine_bucket != ''
         AND machine_bucket NOT IN (${OWNER_MACHINES_SQL})`
    ).get(since).cnt,
  };
}
const TELEMETRY_REGISTER_WINDOW_MS = 3600000;

function telemetrySha256Hex(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex');
}

// The only identifier a reject line may carry: sha256(install_id)[:12]. Never the
// request body, never the token (or any prefix of it).
function telemetryInstallTag(installId) {
  return telemetrySha256Hex(installId).slice(0, 12);
}

// deps.telemetryNow is the clock seam: production passes nothing and reads the
// real clock, a test injects a fixed timestamp instead of waiting for a day.
function telemetryNowMs(deps) {
  const supplied = typeof deps?.telemetryNow === 'function' ? Number(deps.telemetryNow()) : NaN;
  return Number.isFinite(supplied) ? supplied : Date.now();
}

function telemetryUtcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

// Every 401/429 this module emits: COUNTS plus, when the install is known, the
// truncated sha256(install_id) — nothing else. Never the request body, never the
// token (or any part of it), never the client address: where no install is known
// the line carries no identifier at all.
function logTelemetryAuthEvent(event, fields) {
  const parts = [];
  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${key}=${value}`);
  }
  console.warn(`[memda] telemetry ${event}${parts.length ? ` ${parts.join(' ')}` : ''}`);
}

// Fixed-window counter: `limit` hits are allowed per `windowMs` per key.
function countTelemetryRateLimit(map, key, limit, nowMs, windowMs) {
  const prior = map.get(key);
  const withinWindow = Boolean(prior) && nowMs - prior.windowStart < windowMs;
  const count = (withinWindow ? prior.count : 0) + 1;
  map.set(key, { count, windowStart: withinWindow ? prior.windowStart : nowMs });
  return { count, limited: count > limit };
}

// Module-state counters (one process = one server), all swept by the same 60 s
// timer so none of them can grow without bound: the per-minute maps drop expired
// entries, the per-hour register map drops closed windows, and the per-day
// register counter rolls over when the UTC day changes.
function telemetryRateLimitState() {
  if (!handleTelemetryApi._rlState) {
    handleTelemetryApi._rlState = {
      ingestIp: new Map(),
      ingestToken: new Map(),
      registerIp: new Map(),
      registerDay: { day: '', count: 0 },
    };
    handleTelemetryApi._rlTimer = setInterval(() => sweepTelemetryRateLimits(), TELEMETRY_RL_WINDOW_MS);
    if (typeof handleTelemetryApi._rlTimer.unref === 'function') handleTelemetryApi._rlTimer.unref();
  }
  return handleTelemetryApi._rlState;
}

function sweepTelemetryRateLimits(nowMs = Date.now()) {
  const state = handleTelemetryApi._rlState;
  if (!state) return;
  for (const [key, entry] of state.ingestIp) {
    if (nowMs - entry.windowStart >= TELEMETRY_RL_WINDOW_MS) state.ingestIp.delete(key);
  }
  for (const [key, entry] of state.ingestToken) {
    if (nowMs - entry.windowStart >= TELEMETRY_RL_WINDOW_MS) state.ingestToken.delete(key);
  }
  for (const [key, entry] of state.registerIp) {
    if (nowMs - entry.windowStart >= TELEMETRY_REGISTER_WINDOW_MS) state.registerIp.delete(key);
  }
  const day = telemetryUtcDay(nowMs);
  if (state.registerDay.day !== day) state.registerDay = { day, count: 0 };
}

// Constant-time equality over the two hex digests (length-checked first, because
// timingSafeEqual throws on a length mismatch).
function telemetryHashEquals(stored, computed) {
  const a = Buffer.from(String(stored || ''), 'utf8');
  const b = Buffer.from(String(computed || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Resolves the bearer token on an ingest request. Exactly one of
// { unsigned } / { reason } / { installId, tokenHash } comes back.
function resolveIngestToken(tdb, req, errorSink) {
  const headers = (req && req.headers) || {};
  const header = headers.authorization || headers.Authorization;
  const raw = typeof header === 'string' ? header.trim() : '';
  if (!raw) return { unsigned: true };
  const match = /^Bearer[ \t]+(\S+)$/i.exec(raw);
  if (!match) return { reason: 'malformed_authorization' };
  const tokenHash = telemetrySha256Hex(match[1]);
  let row = null;
  try {
    row = tdb.prepare('SELECT install_id, token_hash FROM telemetry_install_tokens WHERE token_hash = ?').get(tokenHash);
  } catch (error) {
    errorSink.report('api-memda', 'telemetry_token_lookup', error);
    return { reason: 'token_lookup_failed' };
  }
  if (!row || !telemetryHashEquals(row.token_hash, tokenHash)) return { reason: 'unknown_token' };
  return { installId: row.install_id, tokenHash };
}

// The legacy rule: an unsigned request is REJECTED unless MEMDA_TELEMETRY_LEGACY_UNSIGNED
// opens the window -- default OFF in source; any env-flags true token ('1'/'true'/...) opts in,
// and '0' (or the older 'reject') keeps refusing. No date is consulted: only an explicit opt-in
// admits unsigned telemetry.
function legacyUnsignedAllowed() {
  if (strFlag('MEMDA_TELEMETRY_LEGACY_UNSIGNED', '').trim().toLowerCase() === 'reject') return false;
  return boolFlag('MEMDA_TELEMETRY_LEGACY_UNSIGNED', false);
}

// Counts an accepted unsigned request in its own daily bucket. Returns the running
// request count for the day, or null when the write failed (the ingest itself still
// succeeds — counting is observability, not the contract).
function recordLegacyUnsignedRequest(tdb, nowMs, eventCount, errorSink) {
  const day = telemetryUtcDay(nowMs);
  try {
    tdb.prepare(`
      INSERT INTO telemetry_legacy_unsigned_daily (day, request_count, event_count)
      VALUES (?, 1, ?)
      ON CONFLICT(day) DO UPDATE SET
        request_count = telemetry_legacy_unsigned_daily.request_count + 1,
        event_count = telemetry_legacy_unsigned_daily.event_count + excluded.event_count,
        updated_at = datetime('now')
    `).run(day, eventCount);
    const row = tdb.prepare('SELECT request_count FROM telemetry_legacy_unsigned_daily WHERE day = ?').get(day);
    return row ? row.request_count : null;
  } catch (error) {
    errorSink.report('api-memda', 'telemetry_legacy_unsigned_count', error);
    return null;
  }
}

function handleTelemetryApi(req, res, url, deps) {
  const {
    cleanTelemetryText,
    errorSink,
    feedbackIdentityKey,
    getTelemetryDb,
    getTelemetryStorageStatus,
    observeFeedbackIp,
    parseFeedbackReport,
    parseTelemetryDays,
    parseTelemetryLimit,
    parseTelemetryOffset,
    runTelemetryCleanup,
    telemetryAdminAuth,
    telemetryAggregateArchivedEvents,
    telemetryClientIp,
    telemetryEmbeddingFeatureAdoption,
    telemetryErrorGroupsSince,
    telemetryEventsByTypeSince,
    telemetryParamEnabled,
    telemetryPrefixUpperBound,
    telemetrySetDifferenceSize,
    telemetrySetIntersectionSize,
    telemetrySinceDateTime,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // --- Telemetry endpoints (server mode only) ---
  // (A plugin-owned public route no longer lives here — it mounts
  // under /api/plugins/<pluginId>/... and is dispatched by http/plugin-routes.js.)

  // POST /api/memda/telemetry/register — mint (or rotate) this install's token
  if (p === '/api/memda/telemetry/register' && m === 'POST') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { error: 'Telemetry not enabled' }, 404), true;
    const nowMs = telemetryNowMs(deps);
    const clientIp = telemetryClientIp(req) || 'unknown';
    const rlState = telemetryRateLimitState();
    const perIp = countTelemetryRateLimit(
      rlState.registerIp, clientIp, TELEMETRY_REGISTER_MAX_PER_IP_PER_HOUR, nowMs, TELEMETRY_REGISTER_WINDOW_MS
    );
    if (perIp.limited) {
      logTelemetryAuthEvent('register_reject', { reason: 'ip_rate_limited', status: 429, count: perIp.count });
      return jsonResponse(res, { error: 'Rate limited' }, 429), true;
    }
    // Global per-day cap: an in-memory counter, so it resets on deploy (accepted).
    const dailyCap = Number.isFinite(Number(deps.telemetryRegisterDailyCap))
      ? Number(deps.telemetryRegisterDailyCap)
      : TELEMETRY_REGISTER_MAX_PER_DAY;
    const day = telemetryUtcDay(nowMs);
    if (rlState.registerDay.day !== day) rlState.registerDay = { day, count: 0 };
    rlState.registerDay.count += 1;
    if (rlState.registerDay.count > dailyCap) {
      logTelemetryAuthEvent('register_reject', { reason: 'daily_cap_reached', status: 429, count: rlState.registerDay.count, day });
      return jsonResponse(res, { error: 'Rate limited' }, 429), true;
    }
    readBody(req).then(body => {
      const installId = cleanTelemetryText((body && (body.install_id || body.id)) || '', 160).trim();
      if (!TELEMETRY_INSTALL_ID_RE.test(installId)) {
        return jsonResponse(res, { error: 'Invalid payload' }, 400);
      }
      const token = crypto.randomBytes(32).toString('base64url');
      try {
        // Rotation: the row is keyed by install_id, so the previous token's hash is
        // replaced and every earlier token for this install stops resolving.
        tdb.prepare(`
          INSERT INTO telemetry_install_tokens (install_id, token_hash, created_at, last_seen)
          VALUES (?, ?, datetime('now'), datetime('now'))
          ON CONFLICT(install_id) DO UPDATE SET
            token_hash = excluded.token_hash,
            created_at = datetime('now'),
            last_seen = datetime('now')
        `).run(installId, telemetrySha256Hex(token));
      } catch (error) {
        errorSink.report('api-memda', 'telemetry_register_store', error);
        return jsonResponse(res, { error: 'Registration failed' }, 500);
      }
      // The one response in this file that carries a token value.
      jsonResponse(res, { token });
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // POST /api/memda/telemetry/ingest — receive anonymous telemetry from users
  if (p === '/api/memda/telemetry/ingest' && m === 'POST') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { error: 'Telemetry not enabled' }, 404), true;
    // Basic rate limiting: max 60 requests per minute per IP
    const nowMs = telemetryNowMs(deps);
    const clientIpRL = telemetryClientIp(req) || 'unknown';
    const rlState = telemetryRateLimitState();
    const ipLimit = countTelemetryRateLimit(
      rlState.ingestIp, clientIpRL, TELEMETRY_INGEST_MAX_PER_IP_PER_MIN, nowMs, TELEMETRY_RL_WINDOW_MS
    );
    if (ipLimit.limited) {
      logTelemetryAuthEvent('ingest_reject', { reason: 'ip_rate_limited', status: 429, count: ipLimit.count });
      return jsonResponse(res, { error: 'Rate limited' }, 429), true;
    }
    // Authorization: a registered install's bearer token, or the legacy unsigned
    // path (closed unless MEMDA_TELEMETRY_LEGACY_UNSIGNED opts in). A wrong token is
    // 401 — never legacy.
    const auth = resolveIngestToken(tdb, req, errorSink);
    let legacyUnsigned = false;
    let tokenRequestCount = null;
    if (auth.installId) {
      const tokenLimit = countTelemetryRateLimit(
        rlState.ingestToken, auth.tokenHash, TELEMETRY_INGEST_MAX_PER_TOKEN_PER_MIN, nowMs, TELEMETRY_RL_WINDOW_MS
      );
      tokenRequestCount = tokenLimit.count;
      if (tokenLimit.limited) {
        logTelemetryAuthEvent('ingest_reject', {
          reason: 'token_rate_limited', status: 429, count: tokenLimit.count, install: telemetryInstallTag(auth.installId),
        });
        return jsonResponse(res, { error: 'Rate limited' }, 429), true;
      }
    } else if (auth.unsigned) {
      if (!legacyUnsignedAllowed()) {
        logTelemetryAuthEvent('ingest_reject', { reason: 'unsigned_not_allowed', status: 401 });
        return jsonResponse(res, { error: 'Unauthorized' }, 401), true;
      }
      legacyUnsigned = true;
    } else {
      logTelemetryAuthEvent('ingest_reject', { reason: auth.reason, status: 401 });
      return jsonResponse(res, { error: 'Unauthorized' }, 401), true;
    }
    readBody(req).then(body => {
      if (!body || !body.id || !Array.isArray(body.events)) {
        return jsonResponse(res, { error: 'Invalid payload' }, 400);
      }
      // A token authorizes exactly one install: the batch may not claim another
      // install's id. Checked before any write (including the IP observation).
      if (auth.installId && body.id !== auth.installId) {
        logTelemetryAuthEvent('ingest_reject', {
          reason: 'install_mismatch', status: 401, count: tokenRequestCount, install: telemetryInstallTag(auth.installId),
        });
        return jsonResponse(res, { error: 'Unauthorized' }, 401);
      }
      // Capture client IP from request (supports reverse proxy headers)
      const clientIp = telemetryClientIp(req);
      const machineBucket = typeof body.machine === 'string' && /^[a-f0-9]{12,64}$/i.test(body.machine)
        ? body.machine.toLowerCase().slice(0, 64)
        : null;
      if (machineBucket && typeof body.id === 'string') {
        try { observeFeedbackIp(tdb, feedbackIdentityKey(body.id, machineBucket), clientIp); } catch (error) { errorSink.report('api-memda', 'telemetry_feedback_ip', error); }
      }
      const user = body.user && typeof body.user === 'object' ? body.user : {};
      const ownerNameHash = typeof user.owner_name_hash === 'string' && /^[a-f0-9]{12,64}$/i.test(user.owner_name_hash)
        ? user.owner_name_hash.toLowerCase().slice(0, 64)
        : null;
      const ownerName = typeof user.owner_name === 'string'
        ? user.owner_name.replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
        : null;
      const insertEvent = tdb.prepare(
        'INSERT INTO telemetry_events (install_id, version, os, node_version, event, meta, client_ts, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      );
      const upsertInstall = tdb.prepare(`
        INSERT INTO telemetry_installs (install_id, version, os, node_version, ip, machine_bucket, owner_name_hash, owner_name, event_count, profile)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(install_id) DO UPDATE SET
          last_seen = datetime('now'),
          version = excluded.version,
          os = excluded.os,
          node_version = excluded.node_version,
          ip = excluded.ip,
          machine_bucket = COALESCE(excluded.machine_bucket, telemetry_installs.machine_bucket),
          owner_name_hash = COALESCE(excluded.owner_name_hash, telemetry_installs.owner_name_hash),
          owner_name = COALESCE(excluded.owner_name, telemetry_installs.owner_name),
          event_count = telemetry_installs.event_count + excluded.event_count,
          profile = COALESCE(excluded.profile, telemetry_installs.profile)
      `);
      const runBatch = tdb.transaction((events) => {
        for (const ev of events) {
          insertEvent.run(body.id, body.v, body.os, body.node, ev.e, JSON.stringify(ev.m || {}), ev.t, clientIp);
        }
        upsertInstall.run(body.id, body.v, body.os, body.node, clientIp, machineBucket, ownerNameHash, ownerName || null, events.length, telemetryPayloadProfile(body));
      });
      runBatch(body.events.slice(0, 500)); // cap at 500 events per request
      if (legacyUnsigned) {
        const received = Math.min(body.events.length, 500);
        const legacyCount = recordLegacyUnsignedRequest(tdb, nowMs, received, errorSink);
        logTelemetryAuthEvent('ingest_legacy_unsigned', {
          status: 200, count: legacyCount === null ? 'unrecorded' : legacyCount, events: received,
        });
      }
      const accepted = { ok: true, received: Math.min(body.events.length, 500) };
      jsonResponse(res, legacyUnsigned ? { ...accepted, auth: 'legacy' } : accepted);
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // GET /api/memda/telemetry/summary — aggregated telemetry stats (authenticated)
  if (p === '/api/memda/telemetry/summary' && m === 'GET') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { error: 'Telemetry not enabled' }, 404), true;
    const auth = telemetryAdminAuth(params); // fails closed: 503 with no secret configured, 401 on a wrong key
    if (!auth.ok) {
      return jsonResponse(res, { error: auth.error }, auth.status), true;
    }
    const days = parseTelemetryDays(params.get('days'), 30);
    const since = telemetrySinceDateTime(days);
    const includeIdentifiers = telemetryParamEnabled(params, ['full', 'include_identifiers', 'identifiers', 'debug']);
    const dailyActivityDays = Math.min(days, 7);
    const dailyActivitySince = telemetrySinceDateTime(dailyActivityDays);
    const stableIdentitySql = "CASE WHEN machine_bucket IS NOT NULL AND machine_bucket != '' THEN 'm:' || machine_bucket ELSE 'i:' || install_id END";
    const eventStableIdentitySql = "CASE WHEN ti.machine_bucket IS NOT NULL AND ti.machine_bucket != '' THEN 'm:' || ti.machine_bucket ELSE 'i:' || te.install_id END";
    const summary = {
      days,
      daily_activity_days: dailyActivityDays,
      generated_at: new Date().toISOString(),
      total_installs: tdb.prepare(`SELECT count(DISTINCT ${stableIdentitySql}) as cnt FROM telemetry_installs`).get().cnt,
      active_installs: tdb.prepare(`SELECT count(DISTINCT ${stableIdentitySql}) as cnt FROM telemetry_installs WHERE last_seen >= ?`).get(since).cnt,
      total_install_ids: tdb.prepare('SELECT count(*) as cnt FROM telemetry_installs').get().cnt,
      active_install_ids: tdb.prepare('SELECT count(*) as cnt FROM telemetry_installs WHERE last_seen >= ?').get(since).cnt,
      unique_machines: tdb.prepare(
        "SELECT count(DISTINCT machine_bucket) as cnt FROM telemetry_installs WHERE machine_bucket IS NOT NULL AND machine_bucket != ''"
      ).get().cnt,
      active_machines: tdb.prepare(
        "SELECT count(DISTINCT machine_bucket) as cnt FROM telemetry_installs WHERE last_seen >= ? AND machine_bucket IS NOT NULL AND machine_bucket != ''"
      ).get(since).cnt,
      ...telemetryCoreActiveCounts(tdb, since, stableIdentitySql),
      total_events: tdb.prepare('SELECT count(*) as cnt FROM telemetry_events WHERE received_at >= ?').get(since).cnt
        + telemetryAggregateArchivedEvents(tdb, since),
      events_by_type: telemetryEventsByTypeSince(tdb, since),
      versions: tdb.prepare(
        'SELECT version, count(*) as cnt FROM telemetry_installs GROUP BY version ORDER BY cnt DESC'
      ).all(),
      os_breakdown: tdb.prepare(
        'SELECT os, count(*) as cnt FROM telemetry_installs GROUP BY os ORDER BY cnt DESC'
      ).all(),
      unique_ips: tdb.prepare(
        "SELECT count(DISTINCT ip) as cnt FROM telemetry_installs WHERE ip IS NOT NULL AND ip != ''"
      ).get().cnt,
      unique_owner_hashes: tdb.prepare(
        "SELECT count(DISTINCT owner_name_hash) as cnt FROM telemetry_installs WHERE owner_name_hash IS NOT NULL AND owner_name_hash != ''"
      ).get().cnt,
      error_groups: telemetryErrorGroupsSince(tdb, since),
      daily_activity: tdb.prepare(
        `SELECT date(te.received_at) as day, count(DISTINCT ${eventStableIdentitySql}) as users, count(*) as events
         FROM telemetry_events te
         LEFT JOIN telemetry_installs ti ON ti.install_id = te.install_id
         WHERE te.received_at >= ?
         GROUP BY day ORDER BY day DESC LIMIT ?`
      ).all(dailyActivitySince, dailyActivityDays),
      privacy: {
        identifiers: includeIdentifiers ? 'included' : 'omitted',
        full: includeIdentifiers,
      },
    };
    if (includeIdentifiers) {
      summary.ip_breakdown = tdb.prepare(
        "SELECT ip, count(*) as installs, group_concat(install_id) as install_ids FROM telemetry_installs WHERE ip IS NOT NULL AND ip != '' GROUP BY ip ORDER BY installs DESC LIMIT 100"
      ).all();
      summary.owner_hash_breakdown = tdb.prepare(
        "SELECT owner_name_hash, count(*) as installs, max(last_seen) as last_seen FROM telemetry_installs WHERE owner_name_hash IS NOT NULL AND owner_name_hash != '' GROUP BY owner_name_hash ORDER BY installs DESC LIMIT 100"
      ).all();
      summary.recent_errors = tdb.prepare(
        "SELECT install_id, version, meta, received_at FROM telemetry_events WHERE event = 'error' AND received_at >= ? ORDER BY received_at DESC LIMIT 50"
      ).all(since);
    }
    summary.install_machine_ratio = summary.unique_machines > 0
      ? Math.round(summary.total_install_ids / summary.unique_machines * 100) / 100
      : null;

    try {
      summary.feedback_count = tdb.prepare('SELECT count(*) as cnt FROM feedback_reports WHERE received_at >= ?').get(since).cnt;
      summary.feedback_by_type = tdb.prepare(
        'SELECT type, count(*) as cnt FROM feedback_reports WHERE received_at >= ? GROUP BY type ORDER BY cnt DESC'
      ).all(since);
      summary.feedback_by_status = tdb.prepare(
        'SELECT status, count(*) as cnt FROM feedback_reports WHERE received_at >= ? GROUP BY status ORDER BY cnt DESC'
      ).all(since);
      if (includeIdentifiers) {
        summary.recent_feedback = tdb.prepare(`
          SELECT feedback_id, type, status, severity, title, consent_level, version, received_at
          FROM feedback_reports
          WHERE received_at >= ?
          ORDER BY received_at DESC
          LIMIT 20
        `).all(since);
      } else {
        summary.recent_feedback_omitted = true;
      }
    } catch {
      summary.feedback_count = 0;
      summary.feedback_by_type = [];
      summary.feedback_by_status = [];
      if (includeIdentifiers) summary.recent_feedback = [];
      else summary.recent_feedback_omitted = true;
    }

    try {
      summary.feature_adoption = {
        memory_search: telemetryEmbeddingFeatureAdoption(tdb, since, summary.active_installs || 0),
      };
    } catch {
      summary.feature_adoption = {
        memory_search: {
          reporting_installs: 0,
          enabled_installs: 0,
          usage_installs: 0,
          setup_view_installs: 0,
          switch_success_installs: 0,
          switch_failed_installs: 0,
          enabled_pct_active: null,
          usage_pct_active: null,
          latest_state: [],
          enabled_by_provider: [],
          usage_by_operation: [],
        },
      };
    }

    // Compat lifecycle data
    try {
      decorateTelemetrySummaryCompat(summary, tdb, since, deps);
    } catch (error) { errorSink.report('api-memda', 'telemetry_upgrade_funnel', error); }

    jsonResponse(res, { data: summary });
    return true;
  }

  // GET /api/memda/telemetry/storage — storage/retention status (authenticated)
  if (p === '/api/memda/telemetry/storage' && m === 'GET') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { error: 'Telemetry not enabled' }, 404), true;
    const auth = telemetryAdminAuth(params);
    if (!auth.ok) {
      return jsonResponse(res, { error: auth.error }, auth.status), true;
    }
    try {
      return jsonResponse(res, { data: getTelemetryStorageStatus({ db: tdb }) }), true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    }
  }

  // POST /api/memda/telemetry/cleanup — dry-run or confirmed cleanup (authenticated)
  if (p === '/api/memda/telemetry/cleanup' && m === 'POST') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { error: 'Telemetry not enabled' }, 404), true;
    const auth = telemetryAdminAuth(params);
    if (!auth.ok) {
      return jsonResponse(res, { error: auth.error }, auth.status), true;
    }
    readBody(req).then(body => {
      const dryRunParam = params.get('dry_run');
      const dryRun = body?.dry_run === false || dryRunParam === '0' || dryRunParam === 'false'
        ? false
        : true;
      const confirm = cleanTelemetryText(body?.confirm || params.get('confirm') || '', 40);
      try {
        const result = runTelemetryCleanup({
          db: tdb,
          dryRun,
          confirm,
          source: 'api',
          batchSize: body?.batch_size || params.get('batch_size'),
        });
        jsonResponse(res, { data: result });
      } catch (e) {
        jsonResponse(res, { error: e.message }, e.statusCode || 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // GET /api/memda/telemetry/feedback — submitted CTM feedback reports (authenticated)
  if (p === '/api/memda/telemetry/feedback' && m === 'GET') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { error: 'Telemetry not enabled' }, 404), true;
    const auth = telemetryAdminAuth(params); // fails closed: 503 with no secret configured, 401 on a wrong key
    if (!auth.ok) {
      return jsonResponse(res, { error: auth.error }, auth.status), true;
    }
    const limit = parseTelemetryLimit(params.get('limit'), 50, 500);
    const offset = parseTelemetryOffset(params.get('offset'));
    const days = parseTelemetryDays(params.get('days'), 30);
    const full = params.get('full') === '1' || params.get('full') === 'true';
    const type = params.get('type');
    const status = params.get('status');
    const severity = params.get('severity');
    const q = params.get('q');
    const conditions = ['received_at >= ?'];
    const bindings = [telemetrySinceDateTime(days)];
    if (type) { conditions.push('type = ?'); bindings.push(cleanTelemetryText(type, 80)); }
    if (status) { conditions.push('status = ?'); bindings.push(cleanTelemetryText(status, 80)); }
    if (severity) { conditions.push('severity = ?'); bindings.push(cleanTelemetryText(severity, 80)); }
    if (q) {
      const like = `%${cleanTelemetryText(q, 200).replace(/[%_]/g, '')}%`;
      conditions.push('(title LIKE ? OR description_text LIKE ? OR triage_summary LIKE ? OR feedback_id LIKE ?)');
      bindings.push(like, like, like, like);
    }
    const where = conditions.join(' AND ');
    const columns = full
      ? '*'
      : [
        'feedback_id', 'install_id', 'machine_bucket', 'version', 'os', 'node_version',
        'source', 'type', 'status', 'severity', 'title', 'consent_level',
        'ctm_session_id', 'agent_session_id', 'project_path', 'git_branch',
        'model_provider', 'model_id', 'actionable_score', 'triage_summary',
        'client_created_at', 'submitted_at', 'received_at', 'updated_at',
      ].join(', ');
    const rows = tdb.prepare(`
      SELECT ${columns}
      FROM feedback_reports
      WHERE ${where}
      ORDER BY received_at DESC
      LIMIT ? OFFSET ?
    `).all(...bindings, limit, offset).map(parseFeedbackReport);
    const count = tdb.prepare(`SELECT count(*) as cnt FROM feedback_reports WHERE ${where}`).get(...bindings).cnt;
    jsonResponse(res, { data: rows, count, limit, offset, days, full });
    return true;
  }

  // GET /api/memda/telemetry/events — raw event search (authenticated)
  if (p === '/api/memda/telemetry/events' && m === 'GET') {
    const tdb = getTelemetryDb();
    if (!tdb) return jsonResponse(res, { error: 'Telemetry not enabled' }, 404), true;
    const auth = telemetryAdminAuth(params); // fails closed: 503 with no secret configured, 401 on a wrong key
    if (!auth.ok) {
      return jsonResponse(res, { error: auth.error }, auth.status), true;
    }
    const event = cleanTelemetryText(params.get('event') || '', 120).trim();
    const installId = cleanTelemetryText(params.get('install_id') || '', 160).trim();
    const limit = parseTelemetryLimit(params.get('limit'), 100, 500);
    const offset = parseTelemetryOffset(params.get('offset'));
    const days = parseTelemetryDays(params.get('days'), 30);
    const full = params.get('full') === '1' || params.get('full') === 'true';
    const includeMeta = full
      || params.get('include_meta') === '1'
      || params.get('include_meta') === 'true'
      || event === 'error';

    const conditions = ['received_at >= ?'];
    const bindings = [telemetrySinceDateTime(days)];
    if (event) { conditions.push('event = ?'); bindings.push(event); }
    if (installId) { conditions.push('install_id = ?'); bindings.push(installId); }
    const where = conditions.join(' AND ');
    const columns = full
      ? '*'
      : [
        'id', 'install_id', 'version', 'os', 'node_version',
        'event', includeMeta ? 'meta' : null, 'client_ts', 'received_at',
      ].filter(Boolean).join(', ');

    const rows = tdb.prepare(`
      SELECT ${columns}
      FROM telemetry_events
      WHERE ${where}
      ORDER BY received_at DESC
      LIMIT ? OFFSET ?
    `).all(...bindings, limit, offset);
    jsonResponse(res, {
      data: rows,
      count: rows.length,
      limit,
      offset,
      days,
      full,
      include_meta: includeMeta,
      has_more: rows.length === limit,
    });
    return true;
  }
  return false;
}

// Extracted verbatim from handleTelemetryApi (function-length ratchet,
// tools/function-size-lint.js): the compat lifecycle block — version
// distribution, compat-feature adoption, the safe-to-remove registry projection and
// the upgrade funnel. Pure read-and-aggregate over the telemetry DB; it writes only
// onto the caller's `summary` object, and its caller keeps the single try/catch that
// used to wrap the block, so a failure here is reported exactly as before.
function decorateTelemetrySummaryCompat(summary, tdb, since, deps) {
  const {
    errorSink,
    telemetryPrefixUpperBound,
    telemetrySetDifferenceSize,
    telemetrySetIntersectionSize,
  } = deps;

  // Version distribution with last_seen
  summary.version_distribution = tdb.prepare(
    'SELECT version, count(*) as active_count, max(last_seen) as last_seen FROM telemetry_installs WHERE last_seen >= ? GROUP BY version ORDER BY active_count DESC'
  ).all(since);

  // Compat features in use — aggregate from compat_usage events
  const compatEvents = tdb.prepare(
    "SELECT te.install_id, ti.machine_bucket, te.meta FROM telemetry_events te LEFT JOIN telemetry_installs ti ON ti.install_id = te.install_id WHERE te.event = 'compat_usage' AND te.received_at >= ?"
  ).all(since);
  const featureCounts = {};
  const seenInstalls = {};
  for (const row of compatEvents) {
    try {
      const meta = typeof row.meta === 'string' ? JSON.parse(row.meta) : row.meta;
      const identity = row.machine_bucket ? `m:${row.machine_bucket}` : `i:${row.install_id}`;
      for (const [feature, used] of Object.entries(meta)) {
        if (!used) continue;
        const installKey = `${identity}:${feature}`;
        if (seenInstalls[installKey]) continue;
        seenInstalls[installKey] = true;
        featureCounts[feature] = (featureCounts[feature] || 0) + 1;
      }
    } catch { /* expected: JSON.parse of a compat_usage telemetry meta row — malformed meta from an older client skips that row; featureCounts still aggregates the rest */ }
  }
  const totalActive = summary.active_installs || 1;
  summary.compat_features_in_use = Object.entries(featureCounts).map(([feature, count]) => ({
    feature, install_count: count, pct: Math.round(count / totalActive * 100),
  }));

  // Safe to remove: deprecated features with 0 usage
  try {
    const compat = require('../compat');
    const registry = typeof compat.getRegistry === 'function' ? compat.getRegistry() : {};
    summary.compat_removal_status = Object.entries(registry).map(([key, info]) => {
      const telemetryKey = info.telemetryKey || key;
      const activeInstalls = featureCounts[telemetryKey] || 0;
      const deprecated = Boolean(info.deprecatedIn);
      const safeToRemove = deprecated && activeInstalls === 0;
      const blockedReason = safeToRemove
        ? ''
        : (!deprecated ? 'not_deprecated' : (activeInstalls > 0 ? 'active_usage' : 'not_scheduled'));
      return {
        key,
        telemetry_key: telemetryKey,
        deprecated,
        deprecated_in: info.deprecatedIn || null,
        remove_after: info.removeAfter || null,
        active_installs: activeInstalls,
        safe_to_remove: safeToRemove,
        blocked_reason: blockedReason,
      };
    });
    summary.safe_to_remove = summary.compat_removal_status
      .filter(c => c.safe_to_remove)
      .map(c => c.key);
  } catch { /* expected: require('../compat').getRegistry — absent when this build ships no compat registry; the summary omits compat_removal_status and safe_to_remove */ }

  // Upgrade success rate
  const upgradeInstalls = tdb.prepare(
    "SELECT count(DISTINCT install_id) as cnt FROM telemetry_events WHERE event = 'upgrade' AND received_at >= ?"
  ).get(since)?.cnt || 0;
  const stillActiveAfterUpgrade = tdb.prepare(
    "SELECT count(DISTINCT te.install_id) as cnt FROM telemetry_events te JOIN telemetry_installs ti ON te.install_id = ti.install_id WHERE te.event = 'upgrade' AND te.received_at >= ? AND ti.last_seen >= datetime(te.received_at, '+1 day')"
  ).get(since)?.cnt || 0;
  summary.upgrade_success_rate = upgradeInstalls > 0 ? Math.round(stillActiveAfterUpgrade / upgradeInstalls * 100) / 100 : null;

  const pct = (num, den) => den > 0 ? Math.round(num / den * 100) / 100 : null;
  const ctmUpdatePrefix = 'ctm_update_';
  const ctmUpdateUpperBound = telemetryPrefixUpperBound(ctmUpdatePrefix);
  const upgradeRows = tdb.prepare(
    `SELECT te.event, te.install_id, ti.machine_bucket, te.meta
     FROM telemetry_events te
     LEFT JOIN telemetry_installs ti ON ti.install_id = te.install_id
     WHERE te.event IN ('funnel', 'upgrade', 'upgrade_check', 'upgrade_prompt', 'cli_update_started', 'cli_update_completed')
       AND te.received_at >= ?
     UNION ALL
     SELECT te.event, te.install_id, ti.machine_bucket, te.meta
     FROM telemetry_events te
     LEFT JOIN telemetry_installs ti ON ti.install_id = te.install_id
     WHERE te.event >= ?
       AND te.event < ?
       AND te.received_at >= ?`
  ).all(since, ctmUpdatePrefix, ctmUpdateUpperBound, since);
  const upgradeSets = {
    available: new Set(),
    prompted: new Set(),
    dismissed: new Set(),
    apply_clicked: new Set(),
    apply_inferred: new Set(),
    apply_started: new Set(),
    apply_failed: new Set(),
    already_current: new Set(),
    completed: new Set(),
    first_tracked_completed: new Set(),
  };
  for (const row of upgradeRows) {
    const identity = row.machine_bucket ? `m:${row.machine_bucket}` : `i:${row.install_id}`;
    let meta = {};
    try { meta = row.meta ? JSON.parse(row.meta) : {}; } catch { /* expected: JSON.parse of an upgrade telemetry meta row — malformed meta from an older client leaves meta={} so the row still counts by event */ }
    if (row.event === 'upgrade') {
      upgradeSets.completed.add(identity);
      if (meta.first_tracked) upgradeSets.first_tracked_completed.add(identity);
      continue;
    }
    // The agent's own version check is the "available" source too (union with the funnel
    // step). Every set is keyed by install identity, so repeated rows -- one per check, or one per
    // `latest` version now that the client funnel dedups by it -- count that install once.
    if (row.event === 'upgrade_check') {
      if (meta.status === 'available') upgradeSets.available.add(identity);
      continue;
    }
    if (row.event === 'funnel') {
      if (meta.step === 'upgrade_available') upgradeSets.available.add(identity);
      if (meta.step === 'upgrade_prompt_shown') upgradeSets.prompted.add(identity);
      if (meta.step === 'upgrade_prompt_dismissed') upgradeSets.dismissed.add(identity);
      if (meta.step === 'upgrade_apply_clicked') upgradeSets.apply_clicked.add(identity);
      if (meta.step === 'upgrade_apply_started') upgradeSets.apply_started.add(identity);
      if (meta.step === 'upgrade_completed') upgradeSets.completed.add(identity);
      continue;
    }
    if (row.event === 'upgrade_prompt') {
      if (meta.action === 'shown') upgradeSets.prompted.add(identity);
      if (meta.action === 'dismissed' || meta.action === 'later') upgradeSets.dismissed.add(identity);
      if (meta.action === 'apply') upgradeSets.apply_clicked.add(identity);
      continue;
    }
    if (row.event === 'cli_update_started') {
      upgradeSets.apply_started.add(identity);
      continue;
    }
    if (row.event === 'cli_update_completed') {
      upgradeSets.completed.add(identity);
      continue;
    }
    if (row.event === 'ctm_update_update_available') upgradeSets.available.add(identity);
    if (row.event === 'ctm_update_ui_prompt_shown') upgradeSets.prompted.add(identity);
    if (row.event === 'ctm_update_ui_action') {
      if (meta.action === 'apply') upgradeSets.apply_clicked.add(identity);
      if (meta.action === 'apply_started') upgradeSets.apply_started.add(identity);
      if (meta.action === 'apply_failed') upgradeSets.apply_failed.add(identity);
      if (meta.action === 'already_up_to_date') upgradeSets.already_current.add(identity);
      if (meta.action === 'later' || meta.action === 'skip') upgradeSets.dismissed.add(identity);
    }
    if (row.event === 'ctm_update_apply_requested') upgradeSets.apply_clicked.add(identity);
    if (row.event === 'ctm_update_apply_started') upgradeSets.apply_started.add(identity);
    if (row.event === 'ctm_update_apply_spawn_error') upgradeSets.apply_failed.add(identity);
    if (row.event === 'ctm_update_apply_ignored') upgradeSets.already_current.add(identity);
  }
  for (const identity of upgradeSets.apply_started) {
    if (!upgradeSets.apply_clicked.has(identity)) {
      upgradeSets.apply_clicked.add(identity);
      upgradeSets.apply_inferred.add(identity);
    }
  }
  const completedAfterApply = telemetrySetIntersectionSize(upgradeSets.completed, upgradeSets.apply_started);
  const externalCompleted = telemetrySetDifferenceSize(upgradeSets.completed, upgradeSets.apply_started);
  summary.upgrade_funnel = {
    available: upgradeSets.available.size,
    prompted: upgradeSets.prompted.size,
    dismissed: upgradeSets.dismissed.size,
    apply_clicked: upgradeSets.apply_clicked.size,
    apply_intent_inferred: upgradeSets.apply_inferred.size,
    apply_started: upgradeSets.apply_started.size,
    apply_failed: upgradeSets.apply_failed.size,
    already_current: upgradeSets.already_current.size,
    completed: completedAfterApply,
    completed_after_apply: completedAfterApply,
    completed_observed: upgradeSets.completed.size,
    external_completed: externalCompleted,
    first_tracked_completed: upgradeSets.first_tracked_completed.size,
    prompt_rate: pct(upgradeSets.prompted.size, upgradeSets.available.size),
    apply_rate: pct(upgradeSets.apply_clicked.size, upgradeSets.prompted.size),
    start_rate: pct(upgradeSets.apply_started.size, upgradeSets.apply_clicked.size),
    completion_rate: pct(completedAfterApply, upgradeSets.apply_started.size),
  };
}

module.exports = {
  INGEST_PATH_ALIASES,
  TELEMETRY_ROUTES,
  canonicalIngestPath,
  canonicalizeIngestUrl,
  handleTelemetryApi,
};

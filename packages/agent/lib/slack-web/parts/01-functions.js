'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const DEFAULT_TEAM_ID_CACHE_MAX_ENTRIES = 32;
const MAX_RETRY_AFTER_MS = 10_000;



function teamIdCacheNow(opts) {
  return typeof opts.now === 'function' ? Number(opts.now()) : Date.now();
}

function teamIdFingerprint(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 24);
}

function getCachedTeamId(token, opts) {
  const key = teamIdFingerprint(token);
  const entry = S._teamIdByFingerprint.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= teamIdCacheNow(opts)) {
    S._teamIdByFingerprint.delete(key);
    return null;
  }
  S._teamIdByFingerprint.delete(key);
  S._teamIdByFingerprint.set(key, entry);
  return entry.teamId;
}

function cacheTeamId(token, teamId, opts) {
  const key = teamIdFingerprint(token);
  const ttlMs = Math.max(1, Number(opts.teamIdCacheTtlMs) || S.DEFAULT_TEAM_ID_CACHE_TTL_MS);
  const maxEntries = Math.max(1, Number(opts.teamIdCacheMaxEntries) || DEFAULT_TEAM_ID_CACHE_MAX_ENTRIES);
  S._teamIdByFingerprint.delete(key);
  S._teamIdByFingerprint.set(key, { teamId, expiresAt: teamIdCacheNow(opts) + ttlMs });
  while (S._teamIdByFingerprint.size > maxEntries) {
    S._teamIdByFingerprint.delete(S._teamIdByFingerprint.keys().next().value);
  }
}

async function resolveTeamId(token, opts = {}) {
  const cached = getCachedTeamId(token, opts);
  if (cached) return cached;
  const stored = storedTeamIdForToken(token);
  if (stored) {
    cacheTeamId(token, stored, opts);
    return stored;
  }
  const key = teamIdFingerprint(token);
  if (S._teamIdAuthInFlight.has(key)) return S._teamIdAuthInFlight.get(key);
  const flight = slackWebApi('auth.test', {}, { ...opts, token, skipTeamIdRetry: true })
    .then((auth) => {
      const teamId = auth.team_id || null;
      if (teamId) cacheTeamId(token, teamId, opts);
      return teamId;
    })
    .finally(() => S._teamIdAuthInFlight.delete(key));
  S._teamIdAuthInFlight.set(key, flight);
  return flight;
}

function resetTeamIdCacheForTests() {
  S._teamIdByFingerprint.clear();
  S._teamIdAuthInFlight.clear();
}

function getTeamIdCacheStatsForTests() {
  return {
    size: S._teamIdByFingerprint.size,
    inFlight: S._teamIdAuthInFlight.size,
    keys: [...S._teamIdByFingerprint.keys()],
  };
}

function redactSlackCredentials(value, secrets = []) {
  let text = String(value == null ? '' : value);
  for (const secret of secrets) {
    if (!secret) continue;
    text = text.replace(new RegExp(escapeRegExp(String(secret)), 'g'), '[REDACTED]');
  }
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bxox[a-z]-[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizedSlackError(err, token) {
  const safe = new Error(redactSlackCredentials(err?.message || err || 'Slack request failed', [token]));
  safe.slackError = redactSlackCredentials(err?.slackError || '', [token]);
  return safe;
}

function resolveToken(explicit) {
  if (explicit) return explicit;
  try { if (S.getIngestToken) { const t = S.getIngestToken(); if (t) return t; } } catch {}
  try { const t = S.slackMcp && S.slackMcp.loadToken && S.slackMcp.loadToken(); if (t && t.access_token) return t.access_token; } catch {}
  return process.env.SLACK_TOKEN || null;
}

async function slackWebApi(method, params = {}, opts = {}) {
  const token = Object.prototype.hasOwnProperty.call(opts, 'token')
    ? opts.token
    : resolveToken();
  if (!token) {
    const err = new Error('No Slack token available');
    err.slackError = 'not_connected';
    throw err;
  }
  const doFetch = opts.fetchImpl || globalThis.fetch;
  let requestParams = { ...params };
  const request = () => {
    const url = new URL(`https://slack.com/api/${method}`);
    const signal = AbortSignal.timeout(opts.timeoutMs || 15000);
    if (S.GET_METHODS.has(method)) {
      Object.entries(requestParams).forEach(([k, v]) => { if (v != null) url.searchParams.set(k, String(v)); });
      return doFetch(url.toString(), { headers: { Authorization: `Bearer ${token}` }, signal });
    }
    return doFetch(url.toString(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestParams),
      signal,
    });
  };
  let res;
  try {
    res = await request();
  } catch (err) {
    // No HTTP response at all (DNS, reset, offline, the 15 s timeout): tag it so
    // a caller can tell a transport outage from a Slack API refusal.
    const safe = sanitizedSlackError(err, token);
    safe.transport = true;
    throw safe;
  }
  if (res.status === 429) {
    // Rate limited — honor Retry-After once (bounded) instead of failing the call.
    const retryAfterSec = Number.parseInt(res.headers?.get?.('retry-after') || '1', 10) || 1;
    if (opts.onRateLimit === 'throw') {
      // The sleep-and-retry below hides the 429
      // from a caller that wants to govern the lane itself (slack/inbound/governor.js).
      // The opt is per-call and additive: the DEFAULT path stays byte-for-byte
      // what every existing caller already gets. The reported wait is the RAW
      // Retry-After (not the 10 s sleep bound): the governor blocks the class for
      // exactly what Slack advertised and yields — it never sleeps.
      const err = new Error(`Slack API ${method}: ratelimited`);
      err.slackError = 'ratelimited';
      err.retryAfterMs = Math.max(0, retryAfterSec * 1000);
      throw err;
    }
    const waitMs = Math.min(retryAfterSec * 1000, MAX_RETRY_AFTER_MS);
    await new Promise((r) => setTimeout(r, waitMs));
    try {
      res = await request();
    } catch (err) {
      throw sanitizedSlackError(err, token);
    }
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw sanitizedSlackError(err, token);
  }
  if (!data || typeof data !== 'object') {
    const err = new Error('Slack API returned a malformed response');
    err.slackError = 'malformed_response';
    throw err;
  }
  if (
    !data.ok
    && data.error === 'missing_argument'
    && data.needed === 'team_id'
    && method !== 'auth.test'
    && !requestParams.team_id
    && !opts.skipTeamIdRetry
  ) {
    const teamId = await resolveTeamId(token, opts);
    if (teamId) {
      requestParams = { ...requestParams, team_id: teamId };
      try {
        res = await request();
        data = await res.json();
      } catch (err) {
        throw sanitizedSlackError(err, token);
      }
    }
  }
  if (!data.ok) {
    const slackError = redactSlackCredentials(data.error || 'unknown_error', [token]);
    const err = new Error(`Slack API ${method}: ${slackError}`);
    err.slackError = slackError;
    err.needed = data.needed; // Slack's `needed` hint survives so slack-search can name the scope
    throw err;
  }
  return data;
}

function storedTeamIdForToken(token) {
  try {
    const stored = S.slackMcp?.loadToken?.();
    if (stored?.access_token === token && stored.team_id) return stored.team_id;
  } catch {
    return null;
  }
  return null;
}

function slackReadError(err, opts = {}) {
  const secrets = [opts.token];
  const slackError = redactSlackCredentials(err?.slackError || '', secrets);
  if (slackError === 'not_connected' || /No Slack token available/i.test(String(err?.message || ''))) {
    return { error: { code: 'not_connected', detail: 'Slack is not connected. Connect Slack in Setup.' } };
  }
  if (slackError === 'invalid_auth' || slackError === 'token_expired') {
    return { error: { code: 'token_expired', detail: 'The Slack connection expired. Reconnect Slack in Setup.' } };
  }
  if (slackError === 'not_allowed_token_type') {
    return { error: { code: 'needs_user_token', detail: 'This Slack read requires a user token. Connect Slack in Setup.' } };
  }
  return {
    error: {
      code: 'slack_api',
      detail: `Slack API request failed: ${slackError || redactSlackCredentials(err?.message || 'unknown_error', secrets)}`,
    },
  };
}

async function readSlackPermalink(url, opts = {}) {
  const ref = S.parseSlackPermalink(url);
  if (!ref) return { error: { code: 'slack_api', detail: 'Slack permalink is invalid.' } };
  try {
    const message = await fetchMessageByRef({
      channelId: ref.channelId,
      ts: ref.ts,
      threadTs: ref.threadTs,
    }, opts);
    const rawMessage = stripMessageContext(message);
    return {
      channel: ref.channelId,
      ts: ref.ts,
      messages: rawMessage ? [rawMessage] : [],
      ...(ref.threadTs ? { threadTs: ref.threadTs } : {}),
    };
  } catch (err) {
    return slackReadError(err, opts);
  }
}

function stripMessageContext(message) {
  if (!message) return null;
  const { channelId: _channelId, threadTs: _threadTs, ...raw } = message;
  return raw;
}

/** Refresh the U→D alias map from the IM list; persists each pair into the brain. */
async function refreshDmAliasMap(opts = {}) {
  if (S._refreshInFlight && !opts.force) return S._refreshInFlight;
  const run = (async () => {
    let cursor = null;
    let count = 0;
    do {
      const params = { types: 'im', limit: 200 };
      if (cursor) params.cursor = cursor;
      const data = await slackWebApi('conversations.list', params, opts);
      for (const ch of (data.channels || [])) {
        if (ch && ch.id && ch.user) { S.brain.setSlackDmAlias(ch.user, ch.id); count += 1; }
      }
      cursor = (data.response_metadata && data.response_metadata.next_cursor) || null;
    } while (cursor);
    return count;
  })();
  S._refreshInFlight = run;
  try { return await run; } finally { S._refreshInFlight = null; }
}

/**
 * Resolve a user id (U…/W…) to its canonical 1:1 DM channel id (D…).
 * Cache-first → refresh the IM list → conversations.open fallback. Returns null
 * if it cannot be resolved (e.g. missing scope) so callers degrade gracefully.
 */
async function resolveDmChannelForUser(userId, opts = {}) {
  if (!userId) return null;
  const cached = S.brain.getSlackDmChannelForUser(userId);
  if (cached) return cached;
  if (!opts.noRefresh) {
    try { await refreshDmAliasMap(opts); } catch {}
    const afterRefresh = S.brain.getSlackDmChannelForUser(userId);
    if (afterRefresh) return afterRefresh;
  }
  try {
    const data = await slackWebApi('conversations.open', { users: userId }, opts);
    const id = data.channel && data.channel.id;
    if (id) { S.brain.setSlackDmAlias(userId, id); return id; }
  } catch {
    // missing_scope / not_allowed — degrade to null
  }
  return null;
}

/** Build the async resolver the identity layer expects: (userId) => channelId|null. */
function makeDmResolver(opts = {}) {
  return (userId) => resolveDmChannelForUser(userId, opts);
}

/** Fetch a single message by (channelId, ts[, threadTs]). Returns the message or null. */
async function fetchMessageByRef({ channelId, ts, threadTs } = {}, opts = {}) {
  if (!channelId || !ts) return null;
  if (threadTs && threadTs !== ts) {
    const data = await slackWebApi('conversations.replies', {
      channel: channelId, ts: threadTs, oldest: ts, latest: ts, inclusive: true, limit: 1,
    }, opts);
    const msgs = data.messages || [];
    const msg = msgs.find((m) => m.ts === ts) || msgs[0] || null;
    return msg ? { ...msg, channelId, threadTs } : null;
  }
  const data = await slackWebApi('conversations.history', {
    channel: channelId, latest: ts, oldest: ts, inclusive: true, limit: 1,
  }, opts);
  const msgs = data.messages || [];
  const msg = msgs.find((m) => m.ts === ts) || msgs[0] || null;
  return msg ? { ...msg, channelId } : null;
}

/** Resolve a Slack archive permalink to its single message. */
async function fetchMessageByPermalink(url, opts = {}) {
  const ref = S.parseSlackPermalink(url);
  if (!ref) return null;
  const msg = await fetchMessageByRef({ channelId: ref.channelId, ts: ref.ts, threadTs: ref.threadTs }, opts);
  return msg ? { ...msg, permalink: url, ref } : null;
}

/** Resolve a Slack archive permalink to its full thread (root + replies). */
async function fetchThreadByPermalink(url, opts = {}) {
  const ref = S.parseSlackPermalink(url);
  if (!ref) return null;
  const root = ref.threadTs || ref.ts;
  const data = await slackWebApi('conversations.replies', { channel: ref.channelId, ts: root, limit: opts.limit || 50 }, opts);
  return { channelId: ref.channelId, threadTs: root, messages: data.messages || [], ref };
}

/** Reverse: channel + ts → archive permalink via chat.getPermalink. */
async function getPermalink({ channelId, ts } = {}, opts = {}) {
  if (!channelId || !ts) return null;
  const data = await slackWebApi('chat.getPermalink', { channel: channelId, message_ts: ts }, opts);
  return data.permalink || null;
}
exports.teamIdCacheNow = teamIdCacheNow;
exports.teamIdFingerprint = teamIdFingerprint;
exports.getCachedTeamId = getCachedTeamId;
exports.cacheTeamId = cacheTeamId;
exports.resolveTeamId = resolveTeamId;
exports.resetTeamIdCacheForTests = resetTeamIdCacheForTests;
exports.getTeamIdCacheStatsForTests = getTeamIdCacheStatsForTests;
exports.redactSlackCredentials = redactSlackCredentials;
exports.escapeRegExp = escapeRegExp;
exports.sanitizedSlackError = sanitizedSlackError;
exports.resolveToken = resolveToken;
exports.slackWebApi = slackWebApi;
exports.storedTeamIdForToken = storedTeamIdForToken;
exports.slackReadError = slackReadError;
exports.readSlackPermalink = readSlackPermalink;
exports.stripMessageContext = stripMessageContext;
exports.refreshDmAliasMap = refreshDmAliasMap;
exports.resolveDmChannelForUser = resolveDmChannelForUser;
exports.makeDmResolver = makeDmResolver;
exports.fetchMessageByRef = fetchMessageByRef;
exports.fetchMessageByPermalink = fetchMessageByPermalink;
exports.fetchThreadByPermalink = fetchThreadByPermalink;
exports.getPermalink = getPermalink;

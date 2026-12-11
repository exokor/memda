'use strict';

/**
 * Slack search that works with the token Memda actually holds.
 *
 * The token may be a USER token
 * on an ORG-level install (`auth.test` → `is_enterprise_install: true`) whose `x-oauth-scopes` are the GRANULAR
 * `search:read.public, search:read.private, search:read.mpim, search:read.im,
 * search:read.files, search:read.users` — with no classic `search:read`. `search.messages`
 * therefore always fails for it: `missing_argument` (with no `needed`, so slack-web's team_id
 * retry never fires), then `team_access_not_granted`, then `missing_scope`. A raw
 * `missing_argument` used to reach the agent as `slack_api`.
 *
 * The SAME token serves `assistant.search.context` (the Slack Real-time Search API; POST JSON;
 * a user token needs no `action_token`) — so this module routes by the scopes the token really
 * carries and maps every Slack refusal to a typed error code.
 *
 * Everything this module adds lives here (scope detection + cache, routing, the RTS result mapping,
 * the coverage envelope, the typed error map). `lib/slack-web.js` sits at its file-size
 * baseline ceiling and only delegates `searchSlack` here.
 */

const crypto = require('node:crypto');

const {
  slackWebApi,
  slackReadError,
  redactSlackCredentials,
  resolveToken,
  sanitizedSlackError,
  cacheTeamId,
  DEFAULT_TEAM_ID_CACHE_TTL_MS,
  DEFAULT_TEAM_ID_CACHE_MAX_ENTRIES,
} = require('./slack-web');
const { buildCoverage } = require('./linked-coverage');

const SEARCH_TOOL = 'memda_slack_search';
const AUTH_METHOD = 'auth.test';
const RTS_METHOD = 'assistant.search.context';
const CLASSIC_METHOD = 'search.messages';
const RTS_LIMIT_MAX = 20; // Slack's own maximum for assistant.search.context
const CLASSIC_COUNT_MAX = 100;
const DEFAULT_COUNT = 20;
const CLASSIC_SCOPE = 'search:read';
const GRANULAR_SCOPE_PREFIX = 'search:read.';

// Each granular scope unlocks exactly one RTS channel type. The requested
// `channel_types` is the subset the token's scopes allow; Slack rejects types it cannot serve.
const CHANNEL_TYPE_BY_SCOPE = Object.freeze({
  'search:read.public': 'public_channel',
  'search:read.private': 'private_channel',
  'search:read.mpim': 'mpim',
  'search:read.im': 'im',
});

// Fingerprint-keyed TTL cache for the auth.test result: the scope Set plus the org-install
// flags. Same style, TTL and bound as slack-web's team-id cache. ONE auth.test
// populates both caches (it also calls slack-web's cacheTeamId), so slack-web's own team_id
// retry never spends a second call. The token itself is never stored or logged.
const _authByFingerprint = new Map();
const _authInFlight = new Map();

function cacheNow(opts) {
  return typeof opts.now === 'function' ? Number(opts.now()) : Date.now();
}

function tokenFingerprint(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 24);
}

function cacheTtlMs(opts) {
  return Math.max(1, Number(opts.teamIdCacheTtlMs) || DEFAULT_TEAM_ID_CACHE_TTL_MS);
}

function cacheMaxEntries(opts) {
  return Math.max(1, Number(opts.teamIdCacheMaxEntries) || DEFAULT_TEAM_ID_CACHE_MAX_ENTRIES);
}

function getCachedAuth(token, opts) {
  const key = tokenFingerprint(token);
  const entry = _authByFingerprint.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= cacheNow(opts)) {
    _authByFingerprint.delete(key);
    return null;
  }
  _authByFingerprint.delete(key);
  _authByFingerprint.set(key, entry); // LRU touch
  return entry;
}

function cacheAuth(token, scopes, auth, opts) {
  const key = tokenFingerprint(token);
  _authByFingerprint.delete(key);
  _authByFingerprint.set(key, { scopes, auth, expiresAt: cacheNow(opts) + cacheTtlMs(opts) });
  const max = cacheMaxEntries(opts);
  while (_authByFingerprint.size > max) {
    _authByFingerprint.delete(_authByFingerprint.keys().next().value);
  }
}

function resetScopesCacheForTests() {
  _authByFingerprint.clear();
  _authInFlight.clear();
}

function getScopesCacheStatsForTests() {
  return {
    size: _authByFingerprint.size,
    inFlight: _authInFlight.size,
    keys: [..._authByFingerprint.keys()],
  };
}

/**
 * `auth.test` plus its `x-oauth-scopes` response header — the scope list lives on the HTTP
 * response, not the JSON body, so this cannot go through slack-web's `slackWebApi` (which
 * returns the parsed body only). Token resolution, credential redaction and the transport
 * tagging are slack-web's, reused here rather than re-implemented.
 *
 * @returns {Promise<{data: object, scopes: Set<string>}>}
 */
async function fetchAuthTest(token, opts = {}) {
  const doFetch = opts.fetchImpl || globalThis.fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs || 15000);
  let res;
  try {
    res = await doFetch(`https://slack.com/api/${AUTH_METHOD}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
  } catch (err) {
    const safe = sanitizedSlackError(err, token);
    safe.transport = true;
    throw safe;
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw sanitizedSlackError(err, token);
  }
  if (!data || typeof data !== 'object' || !data.ok) {
    const slackError = redactSlackCredentials(data?.error || 'malformed_response', [token]);
    const err = new Error(`Slack API ${AUTH_METHOD}: ${slackError}`);
    err.slackError = slackError;
    throw err;
  }
  const header = res.headers && typeof res.headers.get === 'function'
    ? res.headers.get('x-oauth-scopes')
    : '';
  const scopes = new Set(String(header || '').split(',').map((scope) => scope.trim()).filter(Boolean));
  return { data, scopes };
}

async function loadAuth(token, opts) {
  const key = tokenFingerprint(token);
  if (_authInFlight.has(key)) return _authInFlight.get(key);
  const flight = fetchAuthTest(token, opts)
    .then(({ data, scopes }) => {
      cacheAuth(token, scopes, data, opts);
      if (data.team_id) cacheTeamId(token, data.team_id, opts); // one auth.test feeds both caches
      return { scopes, auth: data };
    })
    .finally(() => _authInFlight.delete(key));
  _authInFlight.set(key, flight);
  return flight;
}

/** The cached `auth.test` record: the scope Set plus the parsed body (org-install flags). */
async function getAuthInfo(token, opts = {}) {
  const cached = getCachedAuth(token, opts);
  if (cached) return { scopes: cached.scopes, auth: cached.auth };
  return loadAuth(token, opts);
}

/**
 * The token's scope Set, read once from the `x-oauth-scopes` header of `auth.test` and cached
 * with the team-id cache's TTL/bound. Never logs or returns the token.
 *
 * @returns {Promise<Set<string>>}
 */
async function getTokenScopes(token, opts = {}) {
  const { scopes } = await getAuthInfo(token, opts);
  return scopes;
}

/** Granular `search:read.*` (and no classic `search:read`) → the RTS route. */
function usesGranularSearch(scopes) {
  if (scopes.has(CLASSIC_SCOPE)) return false;
  for (const scope of scopes) {
    if (scope.startsWith(GRANULAR_SCOPE_PREFIX)) return true;
  }
  return false;
}

function rtsChannelTypes(scopes) {
  const types = [];
  for (const scope of scopes) {
    const type = CHANNEL_TYPE_BY_SCOPE[scope];
    if (type && !types.includes(type)) types.push(type);
  }
  return types;
}

function clampCount(count, max) {
  return Math.max(1, Math.min(max, Number(count) || DEFAULT_COUNT));
}

/** Drop undefined members so a mapped message is exactly the fields Slack returned. */
function compact(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** RTS hit → today's per-message shape (never `author_email` — no PII was asked for). */
function mapRtsMessage(message) {
  const mapped = compact({
    ts: message.message_ts,
    text: message.content,
    user: message.author_user_id,
    user_name: message.author_name,
    channel_id: message.channel_id,
    channel_name: message.channel_name,
    permalink: message.permalink,
    reply_count: message.reply_count,
  });
  // Neighbors are re-projected field by field, so no author_email survives inside context either.
  const ctx = message.context_messages;
  if (ctx && typeof ctx === 'object') {
    mapped.context_messages = {};
    for (const side of ['before', 'after']) {
      // Neighbor items are { text, user_id, ts, author_name, author_email }.
      if (Array.isArray(ctx[side])) mapped.context_messages[side] = ctx[side].map((item) => compact({ ts: item.ts, text: item.text, user: item.user_id, user_name: item.author_name }));
    }
  }
  return mapped;
}

function searchCoverage(query, messages, gaps) {
  return buildCoverage({
    anchor: { kind: 'slack_search', id: String(query) },
    shape: 'ranked',
    fetched: { count: messages.length },
    gaps,
  });
}

/**
 * Slack refusal → typed error code. Extends slack-web's `slackReadError` — which keeps its
 * existing codes (`token_expired`, `needs_user_token`, `not_connected`, `slack_api`) — with the
 * three search-specific ones, so a raw `missing_argument` never reaches the caller.
 *
 * @param {Error} err a slack-web-shaped error (`slackError`, optional `needed`)
 * @param {{token?: string}} [opts]
 * @returns {{error: {code: string, detail: string}}}
 */
function searchReadError(err, opts = {}) {
  const secrets = [opts.token];
  const slackError = redactSlackCredentials(err?.slackError || '', secrets);
  if (slackError === 'missing_scope') {
    const needed = redactSlackCredentials(err?.needed || '', secrets);
    return {
      error: {
        code: 'needs_scope',
        detail: needed
          ? `Slack search needs the ${needed} scope, which this connection does not hold. Reconnect Slack in Setup.`
          : 'Slack search needs a search scope this connection does not hold. Reconnect Slack in Setup.',
      },
    };
  }
  if (slackError === 'missing_argument' || slackError === 'team_access_not_granted') {
    return {
      error: {
        code: 'org_token_needs_team',
        detail: 'Slack search on an org-level token needs a workspace team id, which this token does not carry. Reconnect Slack for a single workspace, or search in the Slack app.',
      },
    };
  }
  if (slackError === 'feature_not_enabled' || slackError === 'not_allowed') {
    return {
      error: {
        code: 'search_unavailable',
        detail: 'Slack search is not available for this workspace or plan.',
      },
    };
  }
  return slackReadError(err, opts);
}

/** Granular scopes → `assistant.search.context` (POST JSON). */
async function runRtsSearch({ query, count, cursor }, opts, token, scopes) {
  const limit = Math.max(1, Math.min(RTS_LIMIT_MAX, count));
  const channelTypes = rtsChannelTypes(scopes);
  const params = { query, limit, include_context_messages: true };
  if (channelTypes.length > 0) params.channel_types = channelTypes.join(',');
  if (cursor) params.cursor = cursor;
  let data;
  try {
    data = await slackWebApi(RTS_METHOD, params, { ...opts, token, skipTeamIdRetry: true });
  } catch (err) {
    return searchReadError(err, { ...opts, token });
  }
  const messages = (data?.results?.messages || []).map(mapRtsMessage);
  const nextCursor = data?.response_metadata?.next_cursor || null;
  const gaps = nextCursor
    ? [{
      code: 'more_results',
      detail: `more Slack results exist beyond the ${messages.length} returned`,
      next: { tool: SEARCH_TOOL, args: { query, count, cursor: nextCursor } },
    }]
    : [];
  return { query, messages, coverage: searchCoverage(query, messages, gaps) };
}

/** Classic `search:read` → `search.messages` (team_id only for an org install). */
async function runClassicSearch({ query, count, cursor }, opts, token, auth) {
  const params = { query, count };
  if (cursor) params.cursor = cursor;
  if (auth && auth.is_enterprise_install) {
    const workspaceId = opts.workspaceId || null;
    if (!workspaceId) {
      return {
        error: {
          code: 'org_token_needs_team',
          detail: 'search.messages on an org-level token needs a workspace team id, which is not known here. Reconnect Slack for a single workspace, or search in the Slack app.',
        },
      };
    }
    params.team_id = workspaceId;
  }
  let data;
  try {
    data = await slackWebApi(CLASSIC_METHOD, params, { ...opts, token });
  } catch (err) {
    return searchReadError(err, { ...opts, token });
  }
  const messages = data?.messages?.matches || [];
  const paging = (data && data.messages && data.messages.paging) || {};
  const nextCursor = data?.response_metadata?.next_cursor || null;
  const pages = Number(paging.pages) || 0;
  const page = Number(paging.page) || 1;
  const total = Number(paging.total) || messages.length;
  const gaps = [];
  if (pages > page) {
    gaps.push({
      code: 'more_results',
      detail: nextCursor
        ? `more Slack results exist beyond page ${page} of ${pages}`
        : `${total} Slack results match; page ${page} of ${pages} was returned and Slack offered no continuation cursor`,
      next: nextCursor ? { tool: SEARCH_TOOL, args: { query, count, cursor: nextCursor } } : null,
    });
  }
  return { query, messages, coverage: searchCoverage(query, messages, gaps) };
}

/**
 * Search Slack messages. Routes by the token's real scopes: granular `search:read.*`
 * (no classic `search:read`) → `assistant.search.context`; classic → `search.messages`.
 *
 * @param {{query: string, count?: number, cursor?: string}} args
 * @param {object} [opts] slack-web options (token, fetchImpl, now, teamIdCache*, workspaceId, …)
 * @returns {Promise<{query: string, messages: Array<object>, coverage: object}|{error: {code: string, detail: string}}>}
 */
async function searchSlack({ query, count = DEFAULT_COUNT, cursor } = {}, opts = {}) {
  if (!query) return { error: { code: 'slack_api', detail: 'Slack search requires query.' } };
  const token = Object.prototype.hasOwnProperty.call(opts, 'token') ? opts.token : resolveToken();
  if (!token) {
    return { error: { code: 'not_connected', detail: 'Slack is not connected. Connect Slack in Setup.' } };
  }
  let info;
  try {
    info = await getAuthInfo(token, opts);
  } catch (err) {
    return searchReadError(err, { ...opts, token });
  }
  const requested = clampCount(count, CLASSIC_COUNT_MAX);
  const args = { query, count: requested, cursor };
  return usesGranularSearch(info.scopes)
    ? runRtsSearch(args, opts, token, info.scopes)
    : runClassicSearch(args, opts, token, info.auth);
}

module.exports = {
  searchSlack,
  searchReadError, // the search-refusal → typed error-code map (the extension of slack-web's slackReadError)
  getTokenScopes,
  resetScopesCacheForTests,
  getScopesCacheStatsForTests,
};

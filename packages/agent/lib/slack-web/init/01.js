'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const DEFAULT_TEAM_ID_CACHE_MAX_ENTRIES = 32;



/**
 * Thin Slack Web API helper (reuses Memda's existing user OAuth token; no SDK).
 *
 * Adds the capabilities the canonical-identity redesign needs but that the Slack
 * MCP layer doesn't expose:
 *   - resolveDmChannelForUser(U…) → D…   (user id → canonical DM channel id)
 *   - fetchMessageByRef / fetchMessageByPermalink / fetchThreadByPermalink
 *     (deep-link resolution — there is no single-message MCP tool)
 *   - getPermalink (reverse: channel+ts → archive URL)
 *
 * Network and token access are injectable (opts.fetchImpl / opts.token) so the
 * pure logic is unit-testable without hitting Slack.
 */

S.brain = require('../../../brain');

{ const __split_t = require('../../slack-permalink'); S.parseSlackPermalink = __split_t.parseSlackPermalink; }

S.getIngestToken = null;
try { ({ getSlackToken: S.getIngestToken } = require('../../../skills/slack-ingest')); } catch { S.getIngestToken = null; }
S.slackMcp = null;
try { S.slackMcp = require('../../../tools/slack-mcp'); } catch { S.slackMcp = null; }

S.GET_METHODS = new Set([
  'conversations.list',
  'conversations.history',
  'conversations.replies',
  'conversations.info',
  'users.info',
  'auth.test',
  'chat.getPermalink',
  'search.messages',
]);

S.DEFAULT_TEAM_ID_CACHE_TTL_MS = 15 * 60 * 1000;

S._teamIdByFingerprint = new Map();
S._teamIdAuthInFlight = new Map();



// readSlackThread moved to lib/slack-context.js and searchSlack to lib/slack-search.js
// both add coverage, and this module must not require them back
// (dependency-lint cycle ceiling 0).

// In-flight de-dupe so concurrent cache-misses share a single IM-list refresh.
S._refreshInFlight = null;

S.__module.exports = {
  slackWebApi: functions1.slackWebApi,
  refreshDmAliasMap: functions1.refreshDmAliasMap,
  resolveDmChannelForUser: functions1.resolveDmChannelForUser,
  makeDmResolver: functions1.makeDmResolver,
  fetchMessageByRef: functions1.fetchMessageByRef,
  fetchMessageByPermalink: functions1.fetchMessageByPermalink,
  fetchThreadByPermalink: functions1.fetchThreadByPermalink,
  getPermalink: functions1.getPermalink,
  readSlackPermalink: functions1.readSlackPermalink,
  redactSlackCredentials: functions1.redactSlackCredentials, slackReadError: functions1.slackReadError, stripMessageContext: functions1.stripMessageContext, // lib/slack-context.js reuses these (net-zero under the file-size ceiling)
  // The three helpers slack/inbound owns are the SAME ones the module
  // already uses internally (token resolution, team-id resolution, credential
  // redaction of a thrown error) — exported so the inbound run never grows a
  // second copy of the token/redaction logic.
  resolveToken: functions1.resolveToken,
  resolveTeamId: functions1.resolveTeamId,
  sanitizedSlackError: functions1.sanitizedSlackError,
  resetTeamIdCacheForTests: functions1.resetTeamIdCacheForTests,
  getTeamIdCacheStatsForTests: functions1.getTeamIdCacheStatsForTests,
  cacheTeamId: functions1.cacheTeamId, DEFAULT_TEAM_ID_CACHE_TTL_MS: S.DEFAULT_TEAM_ID_CACHE_TTL_MS, DEFAULT_TEAM_ID_CACHE_MAX_ENTRIES, // lib/slack-search.js feeds one auth.test into both caches with the same TTL/bound
};
'use strict';

/**
 * A Slack permalink read returns its NEIGHBORHOOD, not one message — the anchor, the
 * surrounding channel window, and the anchor's thread — each with the shared
 * coverage envelope (lib/linked-coverage.js).
 *
 * Measured against the live API:
 *   a permalink's follow-ups are usually ordinary channel messages with no
 *        thread_ts; a thread-only read is structurally blind to them.
 *   conversations.history with `oldest` alone returns the messages CLOSEST to
 *        oldest (the "after" window); with `latest` it returns the newest in range.
 *        So the before window uses `latest` and the after window uses `oldest` only.
 *
 * The anchor itself is unchanged: same fields, same meaning, run through slack-web's
 * own stripMessageContext so `messages[]` is byte-for-byte what the single-message read
 * returned before this module existed.
 *
 * All Slack I/O goes through slack-web's `slackWebApi` (token/retry/redaction live
 * there); the require is lazy-safe because slack-web requires THIS module only inside
 * readSlackThread, at call time.
 */

const { parseSlackPermalink } = require('./slack-permalink');
const {
  slackWebApi,
  slackReadError,
  stripMessageContext,
  fetchMessageByRef,
  redactSlackCredentials,
} = require('./slack-web');
const { buildCoverage } = require('./linked-coverage');

const WINDOW_BEFORE = 5; // messages before the anchor
const WINDOW_AFTER = 20; // messages after the anchor
const WINDOW_AFTER_MAX_MS = 24 * 3600 * 1000;
const THREAD_LIMIT = 50; // existing readSlackThread default (slack-web.js)
const BEFORE_LIMIT_MAX = 50;
const AFTER_LIMIT_MAX = 100;
const MAX_USER_LOOKUPS = 25;
const NAME_CACHE_TTL_MS = 15 * 60 * 1000; // same TTL as slack-web's team-id cache
const NAME_CACHE_MAX_ENTRIES = 500;
const PERMALINK_TOOL = 'memda_slack_read_permalink';
const THREAD_TOOL = 'memda_slack_read_thread';

// Per-process display-name cache: user id -> { name, at }. LRU (delete+set on touch),
// bounded at NAME_CACHE_MAX_ENTRIES. A miss costs one users.info (≤ 25 per read).
const _nameByUser = new Map();

function resetUserNameCacheForTests() {
  _nameByUser.clear();
}

function clampLimit(value, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(max, Math.trunc(n)));
}

function tsNumber(ts) {
  const n = Number(ts);
  return Number.isFinite(n) ? n : 0;
}

/** Oldest-first copy of a Slack page (history/replies arrive newest-first). */
function oldestFirst(messages) {
  return [...messages].sort((a, b) => tsNumber(a.ts) - tsNumber(b.ts));
}

/** One-line, token-free reason for a partial failure (this module never logs the raw error). */
function errorDetail(err, opts) {
  return redactSlackCredentials(err?.slackError || err?.message || 'unknown_error', [opts.token]);
}

function cacheName(userId, name, now) {
  _nameByUser.delete(userId);
  _nameByUser.set(userId, { name, at: now });
  while (_nameByUser.size > NAME_CACHE_MAX_ENTRIES) {
    _nameByUser.delete(_nameByUser.keys().next().value);
  }
}

function viewName(info) {
  const user = (info && info.user) || {};
  const profile = user.profile || {};
  return profile.display_name || profile.real_name || user.name || '';
}

/**
 * Resolve user ids to display names (cached, ≤ MAX_USER_LOOKUPS network calls).
 * @returns {Promise<{names: Map<string,string>, unresolved: boolean}>}
 */
async function resolveUserNames(userIds, opts, now) {
  const names = new Map();
  let unresolved = false;
  let lookups = 0;
  for (const userId of userIds) {
    if (!userId) continue;
    const cached = _nameByUser.get(userId);
    if (cached && now - cached.at < NAME_CACHE_TTL_MS) {
      _nameByUser.delete(userId);
      _nameByUser.set(userId, cached); // LRU touch
      if (cached.name) names.set(userId, cached.name);
      else unresolved = true;
      continue;
    }
    if (lookups >= MAX_USER_LOOKUPS) { unresolved = true; continue; }
    lookups += 1;
    try {
      const info = await slackWebApi('users.info', { user: userId }, opts);
      const name = viewName(info);
      cacheName(userId, name, now);
      if (name) names.set(userId, name);
      else unresolved = true;
    } catch {
      /* expected: users.info fails on a missing scope or deactivated user — the read
         still succeeds and reports names_unresolved instead of throwing away context. */
      unresolved = true;
    }
  }
  return { names, unresolved };
}

/** Copies with `user_name` added; the raw Slack objects are never mutated. */
function decorateMessages(messages, names) {
  return messages.map((message) => {
    const copy = { ...message };
    const name = names.get(copy.user);
    if (name) copy.user_name = name;
    return copy;
  });
}

function fetchedRange(anchor, before, after, thread) {
  const stamps = [anchor, ...before, ...after, ...thread]
    .filter((message) => message && typeof message.ts === 'string')
    .map((message) => message.ts)
    .sort((a, b) => tsNumber(a) - tsNumber(b));
  const fetched = { count: (anchor ? 1 : 0) + before.length + after.length + thread.length };
  if (stamps.length > 0) {
    fetched.first = stamps[0];
    fetched.last = stamps[stamps.length - 1];
  }
  return fetched;
}

/**
 * Read a Slack permalink with its neighborhood.
 *
 * @param {string} url archive permalink (standard or Enterprise Grid, thread links too)
 * @param {{before?: number, after?: number, before_ts?: string, after_ts?: string}} [window]
 *   before/after are clamped to 0..50 / 0..100; *_ts are the continuation cursors a
 *   coverage.gaps[].next hands back verbatim.
 * @param {object} [opts] slack-web options (token, fetchImpl, now, …)
 * @returns {Promise<object>} the anchor fields plus before/after/thread/coverage, or the
 *   error union when the anchor read itself fails
 */
async function readSlackPermalinkContext(url, { before = WINDOW_BEFORE, after = WINDOW_AFTER, before_ts: beforeTs, after_ts: afterTs } = {}, opts = {}) {
  const ref = parseSlackPermalink(url);
  if (!ref) return { error: { code: 'slack_api', detail: 'Slack permalink is invalid.' } };
  const channel = ref.channelId;
  const anchorTs = ref.ts;
  const isReply = Boolean(ref.threadTs && ref.threadTs !== ref.ts);
  const windowTs = isReply ? ref.threadTs : ref.ts; // a thread reply is not in channel history
  const beforeLimit = clampLimit(before, BEFORE_LIMIT_MAX, WINDOW_BEFORE);
  const afterLimit = clampLimit(after, AFTER_LIMIT_MAX, WINDOW_AFTER);
  const windowEnd = tsNumber(windowTs) + WINDOW_AFTER_MAX_MS / 1000;
  const gaps = [];

  // (a) the window anchor + the messages before it. A failure here is a total failure:
  // without the anchor there is nothing to report.
  let anchorRaw = null;
  let beforeRaw = [];
  try {
    if (beforeTs) {
      // Continuation: the caller already has the anchor's neighborhood and wants the
      // page BEFORE `beforeTs`; the anchor itself comes from today's single-message call.
      if (beforeLimit > 0) {
        const page = await slackWebApi('conversations.history', {
          channel, latest: beforeTs, inclusive: false, limit: beforeLimit,
        }, opts);
        beforeRaw = oldestFirst(page.messages || []);
        if (page.has_more && beforeRaw.length > 0) {
          gaps.push({
            code: 'more_before',
            detail: `older channel messages exist before ${beforeRaw[0].ts}`,
            next: { tool: PERMALINK_TOOL, args: { url, before: BEFORE_LIMIT_MAX, after: 0, before_ts: beforeRaw[0].ts } },
          });
        }
      }
      anchorRaw = await fetchMessageByRef({ channelId: channel, ts: anchorTs, threadTs: ref.threadTs }, opts);
    } else {
      const page = await slackWebApi('conversations.history', {
        channel, latest: windowTs, inclusive: true, limit: beforeLimit + 1,
      }, opts);
      const all = page.messages || [];
      anchorRaw = all.find((message) => message.ts === windowTs) || null;
      beforeRaw = oldestFirst(all.filter((message) => message.ts !== windowTs));
      if (page.has_more && beforeRaw.length > 0) {
        gaps.push({
          code: 'more_before',
          detail: `older channel messages exist before ${beforeRaw[0].ts}`,
          next: { tool: PERMALINK_TOOL, args: { url, before: BEFORE_LIMIT_MAX, after: 0, before_ts: beforeRaw[0].ts } },
        });
      }
    }
  } catch (err) {
    return slackReadError(err, opts);
  }

  // (b) the messages after the window anchor. `oldest` only — with `latest` Slack
  // returns the newest messages in range instead of the ones next to the anchor.
  let afterRaw = [];
  if (afterLimit > 0) {
    try {
      const page = await slackWebApi('conversations.history', {
        channel, oldest: afterTs || windowTs, inclusive: false, limit: afterLimit,
      }, opts);
      const raw = page.messages || [];
      const withinCap = raw.filter((message) => tsNumber(message.ts) <= windowEnd);
      afterRaw = oldestFirst(withinCap.filter((message) => tsNumber(message.ts) > tsNumber(windowTs)));
      if (raw.length > withinCap.length) {
        gaps.push({ code: 'more_after', detail: 'messages more than 24 h after the anchor were not read', next: null });
      } else if (page.has_more && afterRaw.length > 0) {
        gaps.push({
          code: 'more_after',
          detail: `more channel messages exist after ${afterRaw[afterRaw.length - 1].ts}`,
          next: { tool: PERMALINK_TOOL, args: { url, before: 0, after: AFTER_LIMIT_MAX, after_ts: afterRaw[afterRaw.length - 1].ts } },
        });
      }
    } catch (err) {
      gaps.push({
        code: 'source_unavailable',
        detail: `the channel messages after the anchor could not be read: ${errorDetail(err, opts)}`,
        next: { tool: PERMALINK_TOOL, args: { url, before: beforeLimit, after: afterLimit } },
      });
    }
  }

  // (c) the thread, when the anchor is a reply or has replies. Thread replies are
  // excluded from the `thread` array — the root is reported as the window anchor.
  let threadRaw = [];
  const threadTs = isReply ? ref.threadTs : anchorTs;
  const needsThread = isReply || Number(anchorRaw && anchorRaw.reply_count) > 0;
  if (needsThread) {
    try {
      const page = await slackWebApi('conversations.replies', { channel, ts: threadTs, limit: THREAD_LIMIT }, opts);
      threadRaw = oldestFirst((page.messages || []).filter((message) => message.ts !== threadTs));
      if (page.has_more) {
        gaps.push({
          code: 'more_replies',
          detail: `the thread has more than ${THREAD_LIMIT} messages`,
          next: { tool: THREAD_TOOL, args: { channel, ts: threadTs, limit: 100 } },
        });
      }
    } catch (err) {
      gaps.push({
        code: 'source_unavailable',
        detail: `the thread could not be read: ${errorDetail(err, opts)}`,
        next: { tool: THREAD_TOOL, args: { channel, ts: threadTs, limit: THREAD_LIMIT } },
      });
    }
  }
  // A reply permalink's anchor is not the window anchor (that is the root), so it can
  // only come from the thread page — never from (a).
  if (isReply) anchorRaw = threadRaw.find((message) => message.ts === anchorTs) || null;
  if (!anchorRaw) {
    try {
      anchorRaw = await fetchMessageByRef({ channelId: channel, ts: anchorTs, threadTs: ref.threadTs }, opts);
    } catch {
      /* expected: (a) and (c) already failed and reported their own gaps; the anchor
         stays null and the caller still gets the coverage envelope instead of a throw. */
    }
  }

  // (d) display names for every user the result mentions.
  if (!anchorRaw) {
    // A read that could not return the linked message itself is never complete.
    gaps.push({ code: 'source_unavailable', detail: 'the linked message itself could not be read (deleted, or not visible to this token)', next: null });
  }
  const userIds = new Set();
  for (const message of [anchorRaw, ...beforeRaw, ...afterRaw, ...threadRaw]) {
    if (message && message.user) userIds.add(message.user);
  }
  const now = typeof opts.now === 'function' ? Number(opts.now()) : Date.now();
  const { names, unresolved } = await resolveUserNames(userIds, opts, now);
  const beforeList = decorateMessages(beforeRaw, names);
  const afterList = decorateMessages(afterRaw, names);
  const threadList = decorateMessages(threadRaw, names);
  const missingName = [...beforeRaw, ...afterRaw, ...threadRaw]
    .some((message) => message.user && !names.has(message.user));
  if (unresolved || missingName) {
    gaps.push({ code: 'names_unresolved', detail: 'one or more user ids could not be resolved to display names', next: null });
  }

  const coverage = buildCoverage({
    anchor: { kind: 'slack_message', id: `${channel}:${anchorTs}`, url },
    shape: 'composite',
    fetched: fetchedRange(anchorRaw, beforeList, afterList, threadList),
    gaps,
  });

  return {
    channel,
    ts: anchorTs,
    messages: anchorRaw ? [stripMessageContext(anchorRaw)] : [],
    ...(ref.threadTs ? { threadTs: ref.threadTs } : {}),
    before: beforeList,
    after: afterList,
    thread: threadList,
    coverage,
  };
}

/**
 * The coverage envelope for `readSlackThread` (slack-web.js). Kept here so
 * slack-web.js stays inside its file-size baseline ceiling; slack-web passes its raw
 * `conversations.replies` response plus the requested limit.
 *
 * @param {{channel: string, ts: string, limit?: number, data: object}} p
 * @returns {{coverage: object}}
 */
function threadCoverage({ channel, ts, limit, data } = {}) {
  const messages = (data && data.messages) || [];
  const effectiveLimit = clampLimit(limit, 100, THREAD_LIMIT) || THREAD_LIMIT;
  const gaps = [];
  if (data && data.has_more) {
    gaps.push({
      code: 'more_replies',
      detail: effectiveLimit >= 100
        ? 'the thread exceeds 100 messages'
        : `more replies exist than the ${effectiveLimit} read`,
      next: { tool: THREAD_TOOL, args: { channel, ts, limit: 100 } },
    });
  }
  return {
    coverage: buildCoverage({
      anchor: { kind: 'slack_thread', id: `${channel}:${ts}` },
      shape: 'thread',
      fetched: fetchedRange(null, messages, [], []),
      gaps,
    }),
  };
}

/**
 * The thread read behind memda_slack_read_thread (moved here from slack-web.js so slack-web
 * never requires this module): same fields as before, plus the coverage envelope.
 */
async function readSlackThread({ channel, ts, limit = 50 } = {}, opts = {}) {
  if (!channel || !ts) {
    return { error: { code: 'slack_api', detail: 'Slack thread requires channel and ts.' } };
  }
  try {
    const data = await slackWebApi('conversations.replies', {
      channel,
      ts,
      limit: Math.max(1, Math.min(100, Number(limit) || 50)),
    }, opts);
    return { channel, ts, messages: data.messages || [], ...threadCoverage({ channel, ts, limit, data }) };
  } catch (err) {
    return slackReadError(err, opts);
  }
}

module.exports = {
  readSlackPermalinkContext,
  readSlackThread,
  threadCoverage,
  resetUserNameCacheForTests,
  WINDOW_BEFORE,
  WINDOW_AFTER,
  WINDOW_AFTER_MAX_MS,
  THREAD_LIMIT,
};

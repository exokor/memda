'use strict';

/**
 * Slack permalink / deep-link parsing and building.
 *
 * Archive permalink format (https://docs.slack.dev/reference/methods/chat.getPermalink/):
 *   https://<workspace>.slack.com/archives/<CHANNEL_ID>/p<TS-without-the-dot>
 * Threaded links append query params:
 *   ?thread_ts=<ROOT_TS>&cid=<CHANNEL_ID>
 * Enterprise/grid workspaces use <workspace>.enterprise.slack.com.
 *
 * The p-timestamp is the message ts with the decimal point removed; the last 6
 * digits are the microseconds. e.g. p1782003051755479 -> 1782003051.755479.
 */

const ARCHIVE_RE = /\/archives\/([A-Z0-9]+)?\/p(\d{7,})/i;
const HOST_RE = /^([a-z0-9-]+)\.(enterprise\.)?slack\.com$/i;

/** Convert a permalink p-timestamp (with or without leading 'p') to a Slack ts. */
function permalinkTsToSlackTs(pts) {
  const digits = String(pts || '').replace(/^p/i, '').replace(/\D/g, '');
  if (digits.length < 7) return '';
  return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

/** Convert a Slack ts to a permalink p-timestamp (no leading 'p'); micros padded to 6. */
function slackTsToPermalinkTs(ts) {
  const s = String(ts || '').trim();
  if (!s) return '';
  const [secs, micros = ''] = s.split('.');
  const sec = secs.replace(/\D/g, '');
  if (!sec) return '';
  const micro = (micros.replace(/\D/g, '') + '000000').slice(0, 6);
  return `${sec}${micro}`;
}

function parseQuery(search) {
  const out = {};
  const q = String(search || '').replace(/^\?/, '');
  if (!q) return out;
  for (const pair of q.split('&')) {
    if (!pair) continue;
    const idx = pair.indexOf('=');
    const k = idx === -1 ? pair : pair.slice(0, idx);
    const v = idx === -1 ? '' : pair.slice(idx + 1);
    try { out[decodeURIComponent(k)] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

/**
 * Parse a Slack archive permalink/deep-link.
 * Returns { channelId, ts, threadTs, workspace, isEnterprise } or null if not a Slack permalink.
 */
function parseSlackPermalink(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const hostMatch = parsed.hostname.match(HOST_RE);
  if (!hostMatch) return null;

  const archive = parsed.pathname.match(ARCHIVE_RE);
  if (!archive) return null;

  const query = parseQuery(parsed.search);
  const channelId = archive[1] || query.cid || null;
  if (!channelId) return null;

  const ts = permalinkTsToSlackTs(archive[2]);
  if (!ts) return null;

  return {
    channelId,
    ts,
    threadTs: query.thread_ts ? String(query.thread_ts) : null,
    workspace: hostMatch[1],
    isEnterprise: Boolean(hostMatch[2]),
  };
}

/**
 * Build an archive permalink from { channelId, ts, threadTs?, workspace? }.
 */
function buildSlackPermalink({ channelId, ts, threadTs, workspace } = {}) {
  const cid = String(channelId || '').trim();
  const pts = slackTsToPermalinkTs(ts);
  if (!cid || !pts) return '';
  const host = `${String(workspace || 'app').trim()}.slack.com`;
  let url = `https://${host}/archives/${cid}/p${pts}`;
  if (threadTs) {
    const qs = new URLSearchParams({ thread_ts: String(threadTs), cid });
    url += `?${qs.toString()}`;
  }
  return url;
}

module.exports = {
  permalinkTsToSlackTs,
  slackTsToPermalinkTs,
  parseSlackPermalink,
  buildSlackPermalink,
};

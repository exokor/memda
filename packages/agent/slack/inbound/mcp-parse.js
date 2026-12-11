'use strict';

// Slack MCP result parsers for the inbound builtin.
//
// Moved every READ lane off the Slack Web API and onto Slack's hosted MCP
// server (`tools/slack-mcp.js`). The installed token is an Enterprise GRID
// org-level user token, so the Web API's search and conversation-read methods are
// unusable for this workspace — they answer `missing_argument`, `missing_scope`
// (with a team_id) or `team_access_not_granted` (with auth.test's team) — while
// the same token drives the MCP tools. The MCP tools answer in MARKDOWN inside a
// JSON envelope:
//
//   slack_search_public_and_private → {content:[{type:'text', text}]}, text =
//     {"results": "<markdown>", "pagination_info": "<string>"}
//     markdown = "# Search Results for: <query>\n\n## Messages (N results)\n"
//       + "### Result 1 of N\nChannel: <name> (ID: C…)\nParticipants: …\n"
//       + "From: <name> <email> (ID: U…) \nTime: <YYYY-MM-DD HH:MM:SS TZ>\n"
//       + "Message_ts: <ts>\n[Reply count: n\n]Permalink: [link](url)\n"
//       + "Text: \n<message text>\n---\n\n### Result 2 of N\n…"
//     The measured label set for one result block is exactly Channel / Participants
//     / From / Time / Message_ts / Reply count / Permalink / Text, and its permalink
//     carries `?thread_ts=<root>` when the hit is itself inside a thread (a minority of
//     blocks, the only place the thread is stated) — see `threadTsFromPermalink`.
//     A block may also carry `Context before:` / `Context after:` sections holding
//     NEIGHBOURING messages (`- From: …` + a 2-space-indented `Message_ts:` + text).
//     Those are deliberately NOT harvested: measured against 20 blocks they do not
//     correspond to `Reply count:` (a block with `Reply count: 3` carried none, a
//     block with `Reply count: 0` carried four) and they appear on unthreaded hits
//     too, so treating them as replies would file unrelated channel neighbours under
//     the wrong thread. Thread replies reach a lane as their own search hits, each
//     carrying its own `?thread_ts=` permalink. A `Thread replies:` section is still
//     parsed (accepted variant) but was NOT observed in that sample.
//
//   slack_read_channel → {"messages": "<markdown>", "pagination_info": "<string>"}
//     markdown = "Channel: <name> (<id>)\n\n"
//       + "=== Message from <name> <<email>> (<U…>) at <date> TZ === \n"
//       + "Message TS: <ts>\n<message text>\n\n=== …"
//
//   slack_list_user_channels was used by the earlier dms lane (list every
//   im/mpim conversation, then read them round-robin). That lane now uses the
//   search walk above, so the list parser was deleted with the round-robin — no lane
//   calls the tool any more.
//
// Every function here is PURE: it turns a tool result (or its markdown) into the
// raw message objects the lanes already take — `{ts, thread_ts, user, text,
// channel: {id}, permalink}` — plus the next-page token. Nothing is logged: the
// markdown carries message text, names and emails, and none of it may reach a log.
// A malformed block is SKIPPED rather than thrown, because one bad result must not
// lose the rest of the page.
//
// All fixtures in tools/tests for this module are SYNTHESIZED (fake C0FAKE…/U0FAKE…
// ids and fake text) — no captured workspace content.

// ── Labels observed on the MCP server (structure only) ──

const SEARCH_ITEM_RE = /^### Result \d+ of \d+\s*$/;
const SEARCH_CHANNEL_RE = /^Channel: (.*) \(ID: ([A-Z0-9]+)\)\s*$/;
const SEARCH_FROM_RE = /^From: (.*?) <([^>]*)> \(ID: ([A-Z0-9]+)\)\s*$/;
const SEARCH_TS_RE = /^Message_ts: (\d+\.\d+)\s*$/;
const SEARCH_PERMALINK_RE = /^Permalink: \[[^\]]*\]\((\S+)\)\s*$/;
const SEARCH_TEXT_RE = /^Text: *$/;
const SEARCH_THREAD_REPLIES_RE = /^Thread replies: *$/;
const SEARCH_REPLY_FROM_RE = /^- From: (.*?) <([^>]*)> \(ID: ([A-Z0-9]+)\)\s*$/;
const SEARCH_LABEL_RE = /^(?:Channel|Participants|From|Time|Message_ts|Reply count|Permalink|Text|Thread replies|Context[^:]*):/;

const CHANNEL_HEADER_RE = /^Channel: (.*) \(([A-Z0-9]+)\)\s*$/;
const CHANNEL_BLOCK_RE = /^=== Message from (.*?) <([^>]*)> \(([A-Z0-9]+)\) at (.*?) ===\s*$/;
const CHANNEL_TS_RE = /^Message[ _]TS: (\d+\.\d+)\s*$/;
const CHANNEL_THREAD_TS_RE = /^Thread[ _]TS: (\d+\.\d+)\s*$/;
const CHANNEL_PERMALINK_RE = /^Permalink: \[[^\]]*\]\((\S+)\)\s*$/;
const CHANNEL_META_RE = /^(?:Message[ _]TS|Thread[ _]TS|Reactions|Permalink|Channel):/;

// A pagination footer names its token in backticks (search + read_channel) or in
// double quotes (list_user_channels). The floor keeps an ordinary short word from
// being mistaken for a cursor.
const CURSOR_RE = /[`"]([A-Za-z0-9+/=_-]{10,})[`"]/;
const NO_MORE_PAGES_RE = /\bno more\b/i;

/** The text content of an MCP tool result ('' when it carries none). */
function contentText(result) {
  const content = result && result.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text')
    .map((part) => String(part.text == null ? '' : part.text))
    .join('\n');
}

/** The JSON envelope of an MCP tool result, or null when the text is not JSON. */
function mcpPayload(result) {
  const text = contentText(result);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // expected: the tool answers plain prose for some failures ("missing_argument"),
    // which is not an envelope; the caller then treats the text itself as the body.
    return null;
  }
}

/**
 * The next-page token out of a `pagination_info` string (or a markdown footer).
 * Returns null for the "no more pages" wording and for anything that carries no
 * token, which is what makes a walk commit instead of looping.
 */
function nextCursor(paginationInfo) {
  const text = String(paginationInfo == null ? '' : paginationInfo);
  if (!text || NO_MORE_PAGES_RE.test(text)) return null;
  const match = text.match(CURSOR_RE);
  return match ? match[1] : null;
}

/**
 * The Slack error code inside an MCP client message: `MCP error: "invalid_auth"`
 * (a JSON-RPC error object) or `Slack MCP error (429): …` (an HTTP status). ''
 * when the message carries neither.
 */
function slackErrorCode(value) {
  const message = String(value == null ? '' : value);
  const jsonRpc = message.match(/MCP error:\s*"?([a-z][a-z0-9_]{2,})/i);
  if (jsonRpc) return jsonRpc[1];
  const http = message.match(/Slack MCP error \((\d{3})\)/);
  if (http) return `http_${http[1]}`;
  // Slack rate-limits the MCP server too; whichever way the refusal is worded it
  // is the same signal the lanes' applyRateLimit acts on.
  return /ratelimit|rate limit|too many requests/i.test(message) ? 'ratelimited' : '';
}

/**
 * A tool-level failure (`isError: true`) as a throwable carrying the Slack error
 * code the result text starts with, so the lanes' `applyRateLimit` — which reads
 * `err.slackError` — sees the same signal the Web API path produced. Only the CODE
 * is copied into the message: the tool prose can quote workspace content.
 */
function slackErrorFromResult(result) {
  const text = contentText(result);
  const code = (text.match(/^\s*([a-z][a-z0-9_]{2,})\b/i) || [])[1] || '';
  const err = new Error(`Slack MCP tool error: ${code || 'unknown_error'}`);
  if (code) err.slackError = code;
  return err;
}

/**
 * The thread a message belongs to, read out of its permalink. Measured on a
 * sample of mention results: only a minority carried `…/p<ts>?thread_ts=<ts>&cid=<channel>`
 * — the ONLY place a search result states its thread, since the block labels are
 * only Channel/From/Time/Message_ts/Reply count/Permalink/Text. Returns null for a
 * top-level message.
 */
function threadTsFromPermalink(permalink) {
  const match = /[?&]thread_ts=(\d+\.\d+)/.exec(String(permalink == null ? '' : permalink));
  return match ? match[1] : null;
}

/** The message text of a search result block: everything under `Text:`. */
function searchItemText(lines) {
  const start = lines.findIndex((line) => SEARCH_TEXT_RE.test(line));
  if (start < 0) return '';
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (SEARCH_LABEL_RE.test(line) || line.startsWith('---') || line.startsWith('### ') || line.startsWith('- From:')) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** One `### Result i of N` block → a raw message, or null when it is malformed. */
function parseSearchItem(block) {
  const lines = block.split('\n');
  const channel = (lines.find((line) => SEARCH_CHANNEL_RE.test(line)) || '').match(SEARCH_CHANNEL_RE);
  const from = (lines.find((line) => SEARCH_FROM_RE.test(line)) || '').match(SEARCH_FROM_RE);
  const ts = (lines.find((line) => SEARCH_TS_RE.test(line)) || '').match(SEARCH_TS_RE);
  const permalink = (lines.find((line) => SEARCH_PERMALINK_RE.test(line)) || '').match(SEARCH_PERMALINK_RE);
  // A block without a channel id or a ts cannot be deduped on (team, channel, ts);
  // skipping it keeps the rest of the page usable.
  if (!channel || !ts) return null;
  const url = permalink ? permalink[1] : null;
  return {
    ts: ts[1],
    // A threaded result must keep its thread identity — the lane threads
    // the ledger row, the slack_threads row and any draft reply on it.
    thread_ts: threadTsFromPermalink(url),
    user: from ? from[3] : null,
    username: from ? from[1].trim() : null,
    text: searchItemText(lines),
    channel: { id: channel[2], name: channel[1].trim() },
    permalink: url,
    block,
  };
}

/**
 * The `Thread replies:` section of a result block → raw replies, each carrying
 * `thread_ts` = the parent message's ts (a thread reply reaches the lanes as a
 * normal raw message).
 *
 * An accepted VARIANT, not the live shape (see the header):
 * the server answered `Context before:` / `Context after:` sections instead, which
 * are neighbours rather than replies and are therefore skipped. Harvesting them here
 * is a no-op today and costs nothing the day the label does appear.
 */
function parseSearchReplies(block, item) {
  const lines = block.split('\n');
  const start = lines.findIndex((line) => SEARCH_THREAD_REPLIES_RE.test(line));
  if (start < 0) return [];
  const replies = [];
  let current = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const from = line.match(SEARCH_REPLY_FROM_RE);
    if (from) {
      current = {
        ts: null,
        thread_ts: item.ts,
        user: from[3],
        username: from[1].trim(),
        text: '',
        channel: { ...item.channel },
        permalink: null,
      };
      replies.push(current);
      continue;
    }
    if (!current) continue;
    const ts = line.match(/^ {2}Message_ts: (\d+\.\d+)\s*$/);
    if (ts) { current.ts = ts[1]; continue; }
    if (line.startsWith('  ')) {
      const text = line.slice(2);
      current.text = current.text ? `${current.text}\n${text}` : text;
    }
  }
  // A reply without a ts cannot be deduped or written; drop it rather than throw.
  return replies.filter((reply) => reply.ts != null);
}

/**
 * A `slack_search_public_and_private` / `slack_search_public` result page.
 * `messages` are the top-level results (newest first, as Slack sorts them) and
 * `replies` their thread replies; malformed blocks are skipped and counted.
 */
function parseSearchPage(result) {
  const payload = mcpPayload(result);
  const markdown = payload && typeof payload.results === 'string' ? payload.results : contentText(result);
  const messages = [];
  const replies = [];
  let malformed = 0;
  for (const block of String(markdown).split(/(?=^### Result \d)/m)) {
    if (!SEARCH_ITEM_RE.test(block.split('\n')[0] || '')) continue;
    const item = parseSearchItem(block);
    if (!item) { malformed += 1; continue; }
    messages.push(item);
    for (const reply of parseSearchReplies(block, item)) replies.push(reply);
  }
  return { messages, replies, malformed, nextCursor: nextCursor(payload && payload.pagination_info) };
}

/**
 * A `slack_read_channel` / `slack_read_thread` result page → raw messages. The
 * markdown starts with a `Channel: <name> (<id>)` header and then one
 * `=== Message from <name> <<email>> (<U…>) at <date> === ` block per message,
 * each followed by `Message TS: <ts>` and the message text.
 */
function parseChannelPage(result, channelId) {
  const payload = mcpPayload(result);
  const markdown = payload && typeof payload.messages === 'string' ? payload.messages : contentText(result);
  const lines = String(markdown).split('\n');
  const header = (lines.find((line) => CHANNEL_HEADER_RE.test(line)) || '').match(CHANNEL_HEADER_RE);
  const channel = { id: channelId || (header ? header[2] : null), name: header ? header[1].trim() : null };

  const messages = [];
  let current = null;
  let malformed = 0;
  for (const line of lines) {
    const block = line.match(CHANNEL_BLOCK_RE);
    if (block) {
      current = {
        ts: null,
        thread_ts: null,
        user: block[3],
        username: block[1].trim(),
        text: '',
        channel: { ...channel },
        permalink: null,
      };
      messages.push(current);
      continue;
    }
    if (!current) continue;
    const ts = line.match(CHANNEL_TS_RE);
    if (ts) { current.ts = ts[1]; continue; }
    const threadTs = line.match(CHANNEL_THREAD_TS_RE);
    if (threadTs) { current.thread_ts = threadTs[1]; continue; }
    const permalink = line.match(CHANNEL_PERMALINK_RE);
    if (permalink) { current.permalink = permalink[1]; continue; }
    if (CHANNEL_META_RE.test(line)) continue;
    current.text = current.text ? `${current.text}\n${line}` : line;
  }
  const kept = [];
  for (const message of messages) {
    if (message.ts == null) { malformed += 1; continue; }
    message.text = message.text.trim();
    kept.push(message);
  }
  return { messages: kept, malformed, nextCursor: nextCursor(payload && payload.pagination_info) };
}

module.exports = {
  contentText,
  mcpPayload,
  nextCursor,
  threadTsFromPermalink,
  slackErrorCode,
  slackErrorFromResult,
  parseSearchItem,
  parseSearchReplies,
  parseSearchPage,
  parseChannelPage,
  // exported for tests
  CURSOR_RE,
  NO_MORE_PAGES_RE,
};

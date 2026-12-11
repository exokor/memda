'use strict';

// The three Slack inbound lanes.
//
//   mentionsLane  slack_search_public_and_private <@SELF>   → slack_message inbox items
//   dmsLane       slack_search_public_and_private is:dm     → slack_message inbox items
//   historyLane   slack_read_channel (owner-chosen ids)     → memories source='slack'
//   sentLane      slack_search_public_and_private from:<@SELF> → memories, the OWNER's
//                 own messages as memory_type='message_sent' (owner-voice loop)
//
// Both search lanes are the SAME cursor-paged walk (`searchWalkLane`), each with its
// own cursors row on channel `*`; only the scope differs. A later fix moved the
// DMs lane onto that walk: the previous round-robin (list every im/mpim conversation,
// then read one per run) does not scale — a mailbox of thousands of IM/MPIM conversations
// means a new DM can reach the inbox hours late. The Slack search index (structure only): with
// `filters: 'is:dm'` a query-less search returns IM/MPIM messages newest-first and
// cursor-pages them (a 20-result page, strictly descending, zero overlap with the next
// page, page size capped at 20 even when `limit: 100` is asked for). The one thing the
// walk cannot do is ask for "everything": an empty query with no `filters` is rejected
// (`execution_failed: parameter_validation_failed`), so the SCOPE argument is what the
// dms lane searches by, not a term — see DM_SEARCH_FILTER below.
//
// Every READ goes through Slack's hosted MCP server, never the Web API. The
// installed token is an Enterprise Grid ORG-level user token, on which the Web API
// read methods this file used to call answer `missing_argument` /
// `missing_scope` / `team_access_not_granted`; the
// same token drives the MCP tools. The MCP answers are markdown-in-JSON, so every
// response is turned into the raw message objects the writers below already take by
// `./mcp-parse` — this file holds no markdown knowledge of its own.
//
// Every lane is a plain async function over a `ctx` the caller (run.js) builds:
//
//   ctx = {
//     team, self, config,              // identity + the job's config_json
//     mcp(tool, args),                 // the Slack MCP call (fake in tests)
//     gov,                             // slack/inbound/governor.js
//     cursors,                         // slack/inbound/cursors.js
//     read(method, args), write(method, args),   // the two brain seams
//     now(), signal, stats, hooks,
//   }
//
// None of these functions touches the brain directly: writes go through
// `ctx.write` (the owner seam) and reads through `ctx.read` (the worker-local
// handle) — the scheduler-worker direct-write gate (tests/worker-job-direct-write-gate.test.js)
// scans this file, and there must be no `brain.<verb>(...)` here.
//
// Lanes never wait: a governor block (429 / bucket empty) makes the lane RETURN a
// `partial` string and leaves its worksheet open, so the run finishes `succeeded`
// with `partial:` in resultText and the next run resumes exactly where it stopped.
//
// An observer-mode claim refusal THROWS
// `ResponderObserverError` instead of counting as a skip, so a lane aborts before its
// next savePage/commitWalk and the walk does not move past a message it never processed.

const ALLOWED_SUBTYPES = new Set(['thread_broadcast', 'file_share']);

const { rateLimitedReason } = require('./governor');
const {
  parseSearchPage,
  parseChannelPage,
  slackErrorFromResult,
} = require('./mcp-parse');

/**
 * A claim refused because THIS process is in
 * responder observer mode must not be recorded as "seen".
 *
 * `claimChannelMessageEvent` answers `{claimed:false, code:'RESPONDER_OBSERVER'}` in
 * observer mode (brain.js, `_observerClaimResult`), and treating that like an ordinary
 * "already claimed" skip would let the lane carry on, save its page and commit the
 * walk — so every message the observer window covered was never processed. An observer
 * refusal now aborts the lane
 * BEFORE its next savePage/commitWalk — the run ends `skipped` with the text below and no
 * cursor moves.
 */
class ResponderObserverError extends Error {
  constructor(text, claim = null) {
    super(text);
    this.name = 'ResponderObserverError';
    this.code = 'RESPONDER_OBSERVER';
    this.observer = true;
    this.responder = (claim && claim.responder) || null;
  }
}

/** The one observer-skip sentence run.js and the lanes share. */
function responderObserverText(responder) {
  const source = String((responder && responder.source) || 'unknown');
  const reason = String((responder && responder.reason) || 'observer');
  return `observer: responder in observer mode (${source}: ${reason}) — no cursor moved`;
}

// Defensive cap on a single walk's page chain: a Slack response that keeps handing
// back a cursor must not spin the run past its timeout budget.
const MAX_PAGES_PER_WALK = 200;

// Results per SEARCH page. Measured: the tool caps a page at 20
// results whatever `limit` asks for — `limit: 100` still answered 20 — and its
// `pagination_info` names the next cursor, so the walk is cursor-driven and this
// constant only records the page size the bucket is charged for.
const SEARCH_PAGE_SIZE = 20;

// The DMs lane's search scope, measured against the live API
// (structure only, probe calls):
//
//   natural_language_query: ''  (no scope arg)   → PROSE `execution_failed:
//                                                  parameter_validation_failed`
//   natural_language_query: '', keywords: []     → same prose validation failure
//   natural_language_query: '', channel_types: 'im,mpim' (no filters) → same failure
//   filters: 'is:dm', empty query                → 20 IM/MPIM results, newest first
//   filters: 'is:dm' + channel_types: 'im,mpim'  → byte-identical result set
//   filters: 'in:dm'                             → 0 results, no next page
//   filters: 'is:mpim' / a nonsense filter       → NOT applied: the server answers its
//                                                  default recent set (identical page to
//                                                  `query: '*'`), so nothing may rely on
//                                                  them to scope a walk
//
// So `is:dm` is the ONE declared filter that scopes a query-less search; `channel_types`
// is passed alongside it because the combination was measured identical and it states
// the conversation types the lane means. `in:dm` is a trap worth naming: it is accepted
// and answers an EMPTY page, which a walk would read as "finished" and commit.
const DM_SEARCH_FILTER = 'is:dm';
const DM_SEARCH_CHANNEL_TYPES = 'im,mpim';

// The SENT lane — the owner's OWN Slack
// messages, which the deleted slack-sync writer used to store (`source='slack'`,
// `memory_type='message_sent'`). It writes memories exactly like the history lane,
// so it ALSO stores its walk on lane `'history'` (the DB CHECK on
// `slack_cursors.lane` allows mentions/dms/history only — no schema change here);
// the CHANNEL column is what tells the two walks apart, and `'from:self'` is a
// search SCOPE rather than a channel id, so it can never collide with a real one.
const SENT_CURSOR_CHANNEL = 'from:self';

// How far back a FIRST-EVER sent walk reaches when the brain holds no owner
// message to anchor on. The first walk backfills 120 days of the owner's own
// Slack history — that corpus is what the writing pack reads for voice.
const SENT_BACKFILL_DAYS = 120;

const DAY_MS = 24 * 60 * 60 * 1000;

// A search walk's gap —
// the range a previous walk's chain ended ABOVE, so nothing in it was ever read.
//
// The search tool has no time-range arguments, but it HONOURS date modifiers inside the
// query (`after:` / `before:`, the form scripts/slack-backfill.js already uses), so a
// gap is walked as one bounded SLICE at a time: the newest 7 days of the gap, queried
// with `after:<slice start - 1d> before:<slice end + 1d>` (a superset — the modifiers
// are day-granular) and then filtered to the EXACT ts range in code. Each completed
// slice shrinks the gap by its own span, so a wide gap is drained newest-first over
// successive runs instead of never.
const GAP_SLICE_DAYS = 7;
const GAP_SLICE_MS = GAP_SLICE_DAYS * DAY_MS;

/**
 * The single Slack MCP call site for the read lanes.
 *
 * `ctx.mcp` (run.js) already throws for transport and JSON-RPC failures. A tool
 * that ANSWERED with `isError: true` — the MCP-level failure shape, e.g.
 * `missing_argument` — is turned into a throw here as well: handing that result to
 * the parser would produce an empty page, and an empty page is how a walk learns it
 * is finished, so a silent tool failure would commit the watermark and drop every
 * message in the window.
 */
async function mcpCall(ctx, tool, args) {
  const result = await ctx.mcp(tool, args);
  if (result && result.isError) throw slackErrorFromResult(result);
  return result;
}

// First-ever watermark: one hour back, so a first run does not flood the inbox
// with the whole channel history.
const FIRST_WATERMARK_LOOKBACK_MS = 60 * 60 * 1000;

// Slack search is an eventually consistent index: a message can become searchable
// some time after its `ts`. A search walk that filtered strictly above the last
// committed window top would skip, forever, a message posted just before that top
// but indexed after the walk read it. So every search walk re-reads this much below
// the watermark; the ledger claim on (team, channel, ts) makes a re-read message a
// no-op, so the overlap costs reads, never duplicates. (Channel reads are not indexed
// and keep the exact watermark.)
const SEARCH_INDEX_OVERLAP_S = 10 * 60;

/** A Slack ts string (seconds.microseconds) for an epoch-ms instant. */
function tsString(ms) {
  return (Number(ms) / 1000).toFixed(6);
}

function truncate(value, max) {
  const text = value == null ? '' : String(value);
  return text.length <= max ? text : text.slice(0, max);
}

function isRateLimitError(err) {
  return !!(err && err.slackError === 'ratelimited');
}

/**
 * A 429 blocks its class for the advertised Retry-After and yields the lane.
 * Returns the `partial` reason string when `err` is a rate limit, else null so the
 * caller rethrows.
 */
function applyRateLimit(gov, cls, err) {
  if (!isRateLimitError(err)) return null;
  const retryAfterMs = Number.isFinite(Number(err.retryAfterMs)) ? Number(err.retryAfterMs) : 1000;
  gov.noteRateLimit(cls, retryAfterMs);
  return rateLimitedReason(retryAfterMs);
}

/** Self / bot / excluded-subtype messages are never processed. */
function shouldSkipMessage(raw, self) {
  if (!raw || raw.ts == null) return true;
  if (self && raw.user === self) return true;
  if (raw.bot_id) return true;
  if (raw.subtype && !ALLOWED_SUBTYPES.has(raw.subtype)) return true;
  return false;
}

function messageChannelId(raw, fallback) {
  return (raw && raw.channel && raw.channel.id) || (raw && raw.channel_id) || fallback || null;
}

function inboxTitle(raw) {
  const user = raw.username || raw.user || 'unknown';
  return `Slack DM from ${user}`;
}

function mentionTitle(raw, channelId) {
  const name = (raw.channel && (raw.channel.name || raw.channel.id)) || raw.channel_name || channelId;
  return `Slack mention in ${name}`;
}

/**
 * The identity + dedupe + inbox path shared by the mentions and DMs
 * lanes. The ledger key and the inbox dedupe key are both (team, channel, ts) —
 * never the lane — so the same message seen by two lanes is processed once.
 */
async function processInboundMessage(ctx, raw, { lane, channelId }) {
  if (shouldSkipMessage(raw, ctx.self)) return { added: false, skipped: true };
  const ts = String(raw.ts);
  const threadTs = raw.thread_ts ? String(raw.thread_ts) : null;
  const ch = messageChannelId(raw, channelId);
  if (!ch) return { added: false, skipped: true };

  const claim = await ctx.write('claimChannelMessageEvent', [{
    channel: 'slack',
    accountId: ctx.team,
    conversationId: ch,
    threadId: threadTs,
    messageId: ts,
    direction: 'inbound',
    origin: 'user',
    source: 'slack.inbound',
    metadata: JSON.stringify({ lane }),
  }]);
  if (!claim || !claim.claimed) {
    // An OBSERVER refusal is not "someone else already claimed it" — it means this
    // process may not claim anything at all, so the walk must not advance past this
    // message (thrown here, before the lane's next savePage/commitWalk).
    if (claim && claim.code === 'RESPONDER_OBSERVER') {
      throw new ResponderObserverError(responderObserverText(claim.responder), claim);
    }
    return { added: false, skipped: true };
  }

  // A DM CHANNEL is one conversation, so its top-level messages
  // share one chat thread (`slack-<team>-<ch>`). Threaded replies keep the
  // per-thread id (the reply belongs with its thread), and mentions keep the
  // per-message id — both exactly as before.
  const isTopLevelDm = lane === 'dms' && !threadTs;
  const sessionId = isTopLevelDm
    ? `slack-${ctx.team}-${ch}`
    : `slack-${ctx.team}-${ch}-${threadTs || ts}`;
  // The INBOX title is unchanged (`Slack DM from …` / `Slack mention in …`); the
  // chat THREAD of a top-level DM is titled by its sender, because the channel is
  // the conversation. No Slack Web API lookup is added.
  const senderName = raw.username || null;
  const title = lane === 'dms' ? inboxTitle(raw) : mentionTitle(raw, ch);
  const threadTitle = isTopLevelDm ? (senderName || raw.user || 'unknown') : title;
  await ctx.write('upsertSlackThread', [{ channelId: ch, threadTs: threadTs || ts, sessionId }]);
  // The chat thread is titled from the message itself BEFORE any draft turn writes
  // into it — otherwise the thread would take the internal draft prompt as its title.
  await ctx.write('ensureChatThread', [{ id: sessionId, title: threadTitle, kind: 'slack' }]);
  await ctx.write('addInboxItem', [{
    kind: 'slack_message',
    title,
    body: truncate(raw.text, 8000),
    sourceRef: raw.permalink || `slack:${ctx.team}:${ch}:${ts}`,
    threadId: sessionId,
    dedupeKey: `slack:${ctx.team}:${ch}:${ts}`,
    payload: {
      team_id: ctx.team,
      channel_id: ch,
      ts,
      thread_ts: threadTs,
      user: raw.user || null,
      // The sender's display name, when the MCP read carried one.
      // No Slack Web API lookup is added (it is dead on the owner's Grid token).
      sender_name: senderName,
      lane,
      permalink: raw.permalink || null,
    },
  }]);
  // Order matters: the inbox item exists BEFORE the claim is completed, so a crash
  // in between is re-claimed by the lease and the inbox dedupe key absorbs the retry.
  //
  // With `auto_draft` on the row is NOT finished here — it is handed to
  // slack/inbound/draft.js as `awaiting_draft`, which drains it after the lanes.
  // The status is the only thing `auto_draft` changes: delivery, dedupe and the
  // ledger claim are identical either way, so turning drafting off can never
  // re-deliver or lose a message.
  const status = ctx.config && ctx.config.auto_draft ? 'awaiting_draft' : 'completed';
  await ctx.write('completeChannelMessageEvent', [claim.id, { status }]);
  return { added: true };
}

/**
 * The history lane's writer. No ledger claim — dedupe is insertMemory's
 * own source+source_id, so a mention in a history channel still becomes a memory.
 *
 * `lane` is the caller's own label, so the SENT lane can reuse this writer
 * (its rows are `message_sent` like an owner-authored history row, and its
 * `metadata.lane` must say `'sent'`). The two extra refusals below are the sent
 * lane's, not the history lane's: a search result may carry NO channel (nothing to
 * dedupe on) and `from:<@SELF>` can still return someone else's message.
 */
async function writeHistoryMemory(ctx, raw, { channelId, lane = 'history' }) {
  if (!raw || raw.ts == null) return { added: false, skipped: true };
  if (raw.bot_id) return { added: false, skipped: true };
  if (raw.subtype && !ALLOWED_SUBTYPES.has(raw.subtype)) return { added: false, skipped: true };
  if (!channelId) return { added: false, skipped: true };
  if (lane === 'sent' && (!ctx.self || raw.user !== ctx.self)) return { added: false, skipped: true };
  const text = truncate(raw.text, 8000);
  if (!text) return { added: false, skipped: true };
  const ts = String(raw.ts);
  const fromSelf = !!(ctx.self && raw.user === ctx.self);
  const written = await ctx.write('insertMemory', [{
    source: 'slack',
    source_id: `slack-${channelId}-${ts}`,
    memory_type: fromSelf ? 'message_sent' : 'message_received',
    direction: fromSelf ? 'outbound' : 'inbound',
    content: text,
    source_channel: channelId,
    // insertMemory passes `participants` straight to better-sqlite3, so it must be a
    // JSON string (matching the retiring scripts/slack-channel-history.js writer).
    participants: JSON.stringify([raw.user || null]),
    timestamp: new Date(Number(ts) * 1000).toISOString(),
    metadata: JSON.stringify({
      team_id: ctx.team,
      channel_id: channelId,
      ts,
      thread_ts: raw.thread_ts || null,
      user: raw.user || null,
      lane,
    }),
  }]);
  return { added: written != null };
}

/**
 * The crash-safe page walk shared by the DMs and history lanes.
 * `handler(raw, meta)` writes one message idempotently.
 *
 * Resume rules: an open walk (window_latest_ts IS NOT NULL) is resumed EXACTLY as
 * frozen, from `in_progress_cursor`. Otherwise the window is frozen at `now()`,
 * with `oldest` = the stored watermark (or now − 1 h on the first-ever walk).
 */
async function walkHistoryChannel(ctx, channelId, lane, handler) {
  const { team, cursors, gov, now, signal, hooks } = ctx;
  let row = await cursors.get(team, channelId, lane);
  if (!row || row.window_latest_ts == null) {
    const latest = tsString(now());
    const oldest = row ? row.watermark_ts : tsString(now() - FIRST_WATERMARK_LOOKBACK_MS);
    row = await cursors.begin(team, channelId, lane, { windowLatestTs: latest, initialWatermarkTs: oldest });
    if (hooks.onWalkStart) await hooks.onWalkStart({ lane, channelId, row });
  }
  const watermark = Number(row.watermark_ts);
  const windowLatest = Number(row.window_latest_ts);
  let cursor = row.in_progress_cursor || null;
  let added = 0;

  for (let page = 0; page < MAX_PAGES_PER_WALK; page += 1) {
    if (signal && signal.aborted) return { added, partial: 'aborted' };
    const gate = gov.tryAcquire('history');
    if (!gate.ok) return { added, partial: gate.reason === 'blocked' ? rateLimitText(gate) : 'budget-exhausted' };
    let data;
    try {
      data = await mcpCall(ctx, 'slack_read_channel', {
        channel_id: channelId,
        oldest: row.watermark_ts,
        latest: row.window_latest_ts,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
    } catch (err) {
      const partial = applyRateLimit(gov, 'history', err);
      if (partial) return { added, partial };
      throw err;
    }
    ctx.stats.slackCalls += 1;
    const parsed = parseChannelPage(data, channelId);
    for (const raw of parsed.messages) {
      const tsNumber = Number(raw.ts);
      // Exclusive lower bound, inclusive upper: watermark < ts <= window_latest.
      // Measured: MCP `oldest`/`latest` are BOTH exclusive, while the window
      // top is `tsString(now())` — always above any real message ts — so nothing
      // inside the window is lost; the watermark stays exclusive in code.
      if (!(tsNumber > watermark && tsNumber <= windowLatest)) continue;
      const result = await handler(raw, { lane, channelId });
      if (result && result.added) added += 1;
    }
    const next = parsed.nextCursor;
    if (!next) {
      await cursors.commit(team, channelId, lane);
      return { added, partial: null };
    }
    await cursors.savePage(team, channelId, lane, { inProgressCursor: next });
    if (hooks.onPageSaved) await hooks.onPageSaved({ lane, channelId, page: page + 1, cursor: next });
    cursor = next;
  }
  return { added, partial: 'page-limit' };
}

function rateLimitText(gate) {
  return rateLimitedReason(gate.retryAfterMs);
}

/** The `YYYY-MM-DD` (UTC) day Slack's date modifiers take, for an epoch-ms instant. */
function slackDateString(ms) {
  return new Date(Number(ms)).toISOString().slice(0, 10);
}

/**
 * The newest 7-day slice of a gap, in epoch SECONDS — `{from, to}`. The slice
 * always ends at the gap's newer edge, so gaps drain newest-first.
 */
function gapSliceOf(gap) {
  const to = Number(gap.to_ts);
  return { from: Math.max(Number(gap.from_ts), to - GAP_SLICE_MS / 1000), to };
}

/**
 * The search query for one slice. `after:`/`before:` are DAY-granular in Slack's
 * grammar, so the query is deliberately a superset (one day wider on each side) and the
 * walk filters to the exact ts range — the pattern scripts/slack-backfill.js uses.
 */
function gapSliceQuery(query, slice) {
  return `${query} after:${slackDateString((slice.from - 24 * 60 * 60) * 1000)}`
    + ` before:${slackDateString((slice.to + 24 * 60 * 60) * 1000)}`;
}

/** Does `gap` name this exact unread range? */
function isSameGap(gap, other) {
  return !!gap && !!other && gap.from_ts === other.from_ts && gap.to_ts === other.to_ts;
}

/**
 * Walk ONE slice of one gap and return `{added, partial}`. The slice's page
 * cursor lives on the gap entry itself (`saveSlackCursorPage`'s `gaps` argument), so a
 * budget stop or a crash mid-slice resumes at the same page instead of re-reading it.
 *
 * The walk ends when Slack hands back no next page, when a page is empty, or once the
 * page's oldest result has reached the slice's floor — then the gap is SHRUNK by the
 * slice it just read (and removed when nothing is left). Every message it writes goes
 * through the same `onMessage` writer as the window walk, so the lane's own dedupe
 * (ledger claim / insertMemory) absorbs the deliberate overlap with what the window
 * walk later re-reads.
 */
async function walkGapSlice(ctx, {
  lane, query, filters, channelTypes, fallbackChannelId, onMessage,
  cursorChannelId, cursorLane, gap, gaps,
}) {
  const { team, gov, signal } = ctx;
  const slice = gapSliceOf(gap);
  const sliceQuery = gapSliceQuery(query, slice);
  let cursor = gap.cursor == null || gap.cursor === '' ? null : String(gap.cursor);
  let added = 0;

  const persist = async (nextGaps) => ctx.write('saveSlackCursorPage', [
    team, cursorChannelId, cursorLane, { inProgressCursor: null, gaps: nextGaps },
  ]);

  for (let n = 0; n < MAX_PAGES_PER_WALK; n += 1) {
    if (signal && signal.aborted) return { added, partial: 'aborted' };
    const gate = gov.tryAcquire('search');
    if (!gate.ok) return { added, partial: gate.reason === 'blocked' ? rateLimitText(gate) : 'budget-exhausted' };
    let data;
    try {
      data = await mcpCall(ctx, 'slack_search_public_and_private', {
        natural_language_query: sliceQuery,
        ...(filters ? { filters } : {}),
        ...(channelTypes ? { channel_types: channelTypes } : {}),
        sort: 'timestamp',
        sort_dir: 'desc',
        limit: SEARCH_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
    } catch (err) {
      const partial = applyRateLimit(gov, 'search', err);
      if (partial) return { added, partial };
      throw err;
    }
    ctx.stats.slackCalls += 1;
    const parsed = parseSearchPage(data);
    const raws = [...parsed.messages, ...parsed.replies];
    let oldest = Infinity;
    for (const raw of raws) {
      const tsNumber = Number(raw.ts);
      if (!Number.isFinite(tsNumber)) continue;
      if (tsNumber < oldest) oldest = tsNumber;
      // The EXACT range, not the query's day-granular approximation.
      if (!(tsNumber > slice.from && tsNumber <= slice.to)) continue;
      const result = await onMessage(ctx, raw, { lane, channelId: messageChannelId(raw, fallbackChannelId) });
      if (result.added) added += 1;
    }
    const next = parsed.nextCursor;
    // The slice is fully read: no page left, an empty page, or a page that already
    // reached below the slice's floor.
    if (!next || !raws.length || !(oldest > slice.from)) break;
    cursor = next;
    // Crash-safe: the slice cursor is on the gap entry BEFORE the next page is asked for.
    await persist(gaps.map((entry) => (isSameGap(entry, gap) ? { ...entry, cursor: next } : entry)));
    if (n === MAX_PAGES_PER_WALK - 1) return { added, partial: 'page-limit' };
  }

  // Slice complete: shrink the gap by exactly what this slice covered.
  const remaining = Number(gap.from_ts) < slice.from
    ? [{ from_ts: gap.from_ts, to_ts: tsString(Math.round(slice.from * 1000)), cursor: null }]
    : [];
  await persist([...gaps.filter((entry) => !isSameGap(entry, gap)), ...remaining]);
  return { added, partial: null };
}

/**
 * The one-time repair for rows written BEFORE the gap record existed.
 *
 * The failure this repairs: a sent lane's first walk can freeze a 120-day window, while
 * the search index answers only the newest ~6 days of it, and the walk commits — so the
 * rest of that window is claimed as read and never will be. The repair
 * reconstructs that hole from the data instead of hard-coding a date: everything above
 * the newest owner row the sent lane did NOT write (`getNewestSlackNonSentMemoryTs`,
 * i.e. the retired slack-sync corpus) and below the oldest row it DID write
 * (`getOldestSlackSentMemoryTs`) was never read, capped at the same 120-day floor the
 * first walk uses. It runs only while the lane has no gap record at all, and it always
 * writes one (even an empty list), so it can never run twice.
 */
async function repairSentLaneGaps(ctx) {
  const { team, cursors, read, write, now } = ctx;
  const row = await cursors.get(team, SENT_CURSOR_CHANNEL, 'history');
  // No row yet (the walk will create one, already gap-checked), a record already
  // present (post-upgrade), or a walk in flight (it commits its own gap).
  if (!row || row.gaps_json != null || row.window_latest_ts != null) return row;
  const newestOlder = epochSecondsFromIso(await read('getNewestSlackNonSentMemoryTs', []));
  const oldestSent = epochSecondsFromIso(await read('getOldestSlackSentMemoryTs', []));
  const floorSeconds = (now() - SENT_BACKFILL_DAYS * DAY_MS) / 1000;
  const gaps = (newestOlder != null && oldestSent != null && oldestSent > newestOlder)
    ? [{
      from_ts: tsString(Math.round(Math.max(newestOlder, floorSeconds) * 1000)),
      to_ts: tsString(Math.round(oldestSent * 1000)),
      cursor: null,
    }]
    : [];
  await write('saveSlackCursorPage', [team, SENT_CURSOR_CHANNEL, 'history', { inProgressCursor: null, gaps }]);
  return cursors.get(team, SENT_CURSOR_CHANNEL, 'history');
}

/**
 * The cursor-paged SEARCH walk shared by the mentions and DMs lanes.
 *
 * The MCP search tool has no `oldest`, so the walk pages by its own opaque
 * `pagination_info` cursor (stored as `in_progress_cursor` on the lane's own row for
 * channel `*`) and filters matches by the FROZEN window in code. Paging stops once a
 * page's oldest match is at or below the watermark, and the watermark only advances on
 * a commit — so a rate limit or a crash resumes exactly where this run stopped.
 *
 * `query`/`filters`/`channelTypes` are the only per-lane difference:
 *
 *   mentions  natural_language_query `<@SELF>`, no scope  (the term is the scope)
 *   dms       natural_language_query '', filters `is:dm`  (the scope is the term)
 *
 * The DM lane is this walk rather than a per-conversation round-robin, so a new
 * DM is found by ONE search page instead of after thousands of channel reads.
 *
 * The walk is per-lane only in its SCOPE. `onMessage` replaces the hard-wired
 * `processInboundMessage`, `cursorChannelId`/`cursorLane` name the row it pages in
 * (`slack_cursors` is keyed by (team, channel, lane), and the sent lane reuses the
 * `'history'` lane with the `'from:self'` scope — see SENT_CURSOR_CHANNEL), and
 * `initialWatermarkTs` overrides the first-ever window's lower bound. Every default
 * reproduces today's mentions/DMs behaviour byte for byte.
 */
async function searchWalkLane(ctx, {
  lane,
  query,
  filters,
  channelTypes,
  fallbackChannelId = null,
  onMessage = processInboundMessage,
  initialWatermarkTs = null,
  cursorChannelId = '*',
  cursorLane = lane,
}) {
  const { team, cursors, gov, now, signal, hooks } = ctx;
  const channelId = cursorChannelId;
  let row = await cursors.get(team, channelId, cursorLane);
  let added = 0;

  // A gap is drained BEFORE the window walk, and only while no walk is open — an
  // open window still owns its own page cursor (in_progress_cursor), and resuming it is
  // what keeps a crash-safe walk crash-safe. The gap walk's own cursor lives on the gap
  // entry, so the two can never collide.
  if (row && row.window_latest_ts == null && row.gaps.length > 0) {
    const gap = row.gaps[0];
    const slice = await walkGapSlice(ctx, {
      lane, query, filters, channelTypes, fallbackChannelId, onMessage,
      cursorChannelId: channelId, cursorLane, gap, gaps: row.gaps,
    });
    added += slice.added;
    // A governor/abort stop leaves the slice cursor on the gap: this run yields, and
    // the next one resumes the same slice instead of starting it over.
    if (slice.partial) return { added, partial: slice.partial };
    row = await cursors.get(team, channelId, cursorLane);
  }

  if (!row || row.window_latest_ts == null) {
    const latest = tsString(now());
    const first = initialWatermarkTs == null ? tsString(now() - FIRST_WATERMARK_LOOKBACK_MS) : initialWatermarkTs;
    const oldest = row ? row.watermark_ts : first;
    row = await cursors.begin(team, channelId, cursorLane, { windowLatestTs: latest, initialWatermarkTs: oldest });
    if (hooks.onWalkStart) await hooks.onWalkStart({ lane, channelId, row });
  }
  // The STORED watermark is the exclusive lower bound this walk owes: anything older it
  // never reached is a gap. The overlap below it is a re-read, not a claim.
  const storedWatermark = Number(row.watermark_ts);
  const watermark = storedWatermark - SEARCH_INDEX_OVERLAP_S;
  const windowLatest = Number(row.window_latest_ts);
  // A cursor left by the pre-MCP walk is a page NUMBER; the MCP tool would reject
  // it and fail the lane, so it is dropped and the walk restarts at the top of the
  // window (the ledger's (team, channel, ts) key absorbs the re-read).
  const stored = row.in_progress_cursor == null ? null : String(row.in_progress_cursor);
  let cursor = stored && !/^\d+$/.test(stored) ? stored : null;
  // The OLDEST message this walk saw, across every page — the boundary between
  // what this walk read and what it did not.
  let oldestRead = Infinity;

  for (let n = 0; n < MAX_PAGES_PER_WALK; n += 1) {
    if (signal && signal.aborted) return { added, partial: 'aborted' };
    const gate = gov.tryAcquire('search');
    if (!gate.ok) return { added, partial: gate.reason === 'blocked' ? rateLimitText(gate) : 'budget-exhausted' };
    let data;
    try {
      data = await mcpCall(ctx, 'slack_search_public_and_private', {
        natural_language_query: query,
        ...(filters ? { filters } : {}),
        ...(channelTypes ? { channel_types: channelTypes } : {}),
        sort: 'timestamp',
        sort_dir: 'desc',
        limit: SEARCH_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
    } catch (err) {
      const partial = applyRateLimit(gov, 'search', err);
      if (partial) return { added, partial };
      throw err;
    }
    ctx.stats.slackCalls += 1;
    const parsed = parseSearchPage(data);
    // Top-level results AND any thread replies the tool returned: a reply inside the
    // scope is in scope too, and the ledger key latches it either way.
    const raws = [...parsed.messages, ...parsed.replies];
    if (!raws.length) break;
    let oldestMatch = Infinity;
    for (const raw of raws) {
      const tsNumber = Number(raw.ts);
      if (Number.isFinite(tsNumber) && tsNumber < oldestMatch) oldestMatch = tsNumber;
      if (!(tsNumber > watermark && tsNumber <= windowLatest)) continue;
      const result = await onMessage(ctx, raw, { lane, channelId: messageChannelId(raw, fallbackChannelId) });
      if (result.added) added += 1;
    }
    if (oldestMatch < oldestRead) oldestRead = oldestMatch;
    if (!(oldestMatch > watermark)) break;
    if (!parsed.nextCursor) break;
    await cursors.savePage(team, channelId, cursorLane, { inProgressCursor: parsed.nextCursor });
    if (hooks.onPageSaved) await hooks.onPageSaved({ lane, channelId, page: n + 1, cursor: parsed.nextCursor });
    cursor = parsed.nextCursor;
    // The page cap leaves the walk OPEN: committing here would move the
    // watermark past matches on not-yet-read pages, so it is not a commit and NOT a
    // gap either — nothing was skipped, the walk simply has not finished.
    if (n === MAX_PAGES_PER_WALK - 1) return { added, partial: 'page-limit' };
  }
  // The chain ENDED here (no further page, or an empty one) while the oldest
  // message this walk saw is still above the watermark it was walking down to. Slack's
  // index stopped handing back pages, so the range in between was never read: record it
  // as a gap instead of claiming it. `readDownTo` is null — and this is a plain
  // commit — whenever the walk actually reached its floor, or read nothing at all.
  const readDownTo = Number.isFinite(oldestRead) && oldestRead > storedWatermark
    ? tsString(Math.round(oldestRead * 1000))
    : null;
  // Not `cursors.commit(…)`: the thin client (slack/inbound/cursors.js) cannot carry
  // those options, and the walk's own writes already go through `ctx.write`.
  await ctx.write('commitSlackCursorWalk', [team, channelId, cursorLane, { readDownTo }]);
  return { added, partial: null };
}

/** mentions: `<@SELF>` in any conversation the owner is in. */
async function mentionsLane(ctx) {
  // Without the owner's user id there is no `<@SELF>` query to run.
  if (!ctx.self) return { added: 0, partial: 'no-self-user-id' };
  return searchWalkLane(ctx, {
    lane: 'mentions',
    query: `<@${ctx.self}>`,
    // A malformed result with no channel falls back to `*`, which is the mentions
    // row's own id — the ledger key stays stable.
    fallbackChannelId: '*',
  });
}

/** DMs: every IM/MPIM the owner can see, newest first (one search walk). */
async function dmsLane(ctx) {
  return searchWalkLane(ctx, {
    lane: 'dms',
    query: '',
    filters: DM_SEARCH_FILTER,
    channelTypes: DM_SEARCH_CHANNEL_TYPES,
  });
}

/** owner-chosen channels → memories, no ledger claim. */
async function historyLane(ctx) {
  const channels = (ctx.config && ctx.config.history_channels) || [];
  let memories = 0;
  let partial = null;
  for (const channelId of channels) {
    if (ctx.signal && ctx.signal.aborted) { partial = 'aborted'; break; }
    const peek = ctx.gov.peek('history');
    if (!peek.ok) { partial = peek.reason === 'blocked' ? rateLimitText(peek) : 'budget-exhausted'; break; }
    const result = await walkHistoryChannel(ctx, channelId, 'history', (raw, meta) => writeHistoryMemory(ctx, raw, meta));
    memories += result.added;
    if (result.partial) { partial = result.partial; break; }
  }
  return { memories, partial };
}

/** An ISO timestamp (the `memories.timestamp` column) as epoch seconds, or null. */
function epochSecondsFromIso(value) {
  if (!value) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/**
 * The owner's OWN messages → memories (`source='slack'`,
 * `memory_type='message_sent'`). The deleted slack-sync writer used to be the only
 * producer of those rows, so the writing pack saw the owner's Slack voice go stale.
 *
 * The walk is the same cursor-paged SEARCH walk the mentions and DMs lanes use —
 * `from:<@SELF>` instead of a mention — paged on the HISTORY lane's row under the
 * `'from:self'` scope (SENT_CURSOR_CHANNEL), because `slack_cursors.lane` has a DB
 * CHECK and this lane writes memories exactly like the history lane.
 *
 * The first walk is anchored on the newest owner-sent row the brain already holds
 * (`getNewestSlackSentTs`) and never reaches further back than 120 days: a fresh
 * install backfills its corpus once, and a walk that resumes late (a laptop that was
 * asleep for weeks) picks up where it stopped instead of re-reading two years of
 * history. `max(..., floor)` also keeps a WINDOW bounded when the newest row is
 * newer than the floor — the cursor's frozen window is what the walk filters on.
 */
async function sentLane(ctx) {
  // Without the owner's user id there is no `from:<@SELF>` query to run.
  if (!ctx.self) return { added: 0, partial: 'no-self-user-id' };
  // A row written before the gap record existed may have claimed a window it
  // never read; the repair reconstructs that hole from the two memory corpora once,
  // before the anchor below is even considered.
  const repaired = await repairSentLaneGaps(ctx);
  // The anchor only matters for a FIRST-ever walk (searchWalkLane ignores it once a cursor row
  // exists), so the MAX() over memories runs once per install, not once a minute.
  const existing = repaired || await ctx.cursors.get(ctx.team, SENT_CURSOR_CHANNEL, 'history');
  const floorSeconds = (ctx.now() - SENT_BACKFILL_DAYS * DAY_MS) / 1000;
  const newestSeconds = existing ? null : epochSecondsFromIso(await ctx.read('getNewestSlackSentTs', []));
  const startSeconds = Math.max(newestSeconds == null ? floorSeconds : newestSeconds, floorSeconds);
  const result = await searchWalkLane(ctx, {
    lane: 'sent',
    query: `from:<@${ctx.self}>`,
    cursorLane: 'history',
    cursorChannelId: SENT_CURSOR_CHANNEL,
    initialWatermarkTs: tsString(Math.round(startSeconds * 1000)),
    // The sent lane writes ONLY the owner's own messages and labels them `'sent'`;
    // a result with no channel cannot be deduped on (team, channel, ts) and is
    // skipped by the writer rather than stored as `slack-null-<ts>`.
    onMessage: (c, raw, meta) => writeHistoryMemory(c, raw, { channelId: meta.channelId, lane: 'sent' }),
  });
  return { memories: result.added, partial: result.partial };
}

module.exports = {
  mentionsLane,
  dmsLane,
  historyLane,
  sentLane,
  processInboundMessage,
  writeHistoryMemory,
  walkHistoryChannel,
  ResponderObserverError,
  responderObserverText,
  // exported for tests
  ALLOWED_SUBTYPES,
  FIRST_WATERMARK_LOOKBACK_MS,
  SENT_CURSOR_CHANNEL,
  SENT_BACKFILL_DAYS,
  GAP_SLICE_DAYS,
  gapSliceOf,
  gapSliceQuery,
  repairSentLaneGaps,
  tsString,
};

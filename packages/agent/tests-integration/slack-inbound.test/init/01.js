'use strict';
const S = require('../state');
const pcaptureConsole = require('../parts/01-capture-console');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const TEAM = 'T0FIXTURE';
const SELF = 'U0FIXTURE';
const OTHER = 'U1FIXTURE';
const CHANNEL = 'C0FIXTURE';
const DM = 'D0FIXTURE';
const NOW_MS = 1_800_000_000_000;
const TS_A = '1799999000.000001';
const TS_B = '1799999100.000001';
const TS_C = '1799999200.000001';
const TS_D = '1799999300.000001';
const TS_E = '1799999400.000001';
const TS_F = '1799999500.000001';
const SEARCH_TOOL = 'slack_search_public_and_private';
const READ_TOOL = 'slack_read_channel';
const SEARCH_CURSOR_2 = 'CURSOR-SEARCH-PAGE-2';
const DM_CURSOR_2 = 'CURSOR-DM-PAGE-2';



// Slack inbound builtin.
//
// Same message in two lanes → one ledger row + one inbox item
// Crash between savePage and commit → resume, no dup, no skip
// Nothing under slack/inbound reads `tasks` (and no
//        production module under packages/agent/ reads tasks by the legacy slack source
//        or parses a channel out of a source_ref permalink)
// The token never reaches any sink
// Migration 94 on both the migration and the fresh-install path
// self/bot/excluded subtypes produce no item; history writes memories
// An unknown builtin ref still fails `unknown_builtin`
//
// The reads move to Slack MCP:
//
// The read cases run against a FAKE `ctx.mcp` (deps.mcp) instead of
//        a fake slackWebApi
// Lane isolation: one lane's failure is reported as partial text and the
//        next lane still runs; the run fails only when every enabled lane failed
//
// The DMs lane is now a SEARCH walk scoped with
// `filters: 'is:dm'` — the same cursor-paged walk as mentions — instead of the
// per-conversation round-robin that took ~4 850 reads to reach a new DM. So the
// fixtures route the ONE search tool on that filter (`searchRoutes`) and the dms
// walk's page cursor lives on the `(team, '*', 'dms')` cursors row.
//
// The auto-draft drain lives in the
// last describe blocks.
//
// auto_draft on, no rule  → one pending approval, 0 sends
// allow                   → exactly one threaded send; a crash before the
//                                  completion write still sends exactly once
// deny                    → 0 sends, 0 approvals
// the draft turn          → no tools, the message's own session, quoted data
// auto_draft off          → no chat call at all
// the run budget          → 1 drafted, the rest deferred to the next run
// a throwing draft turn   → draft_failed, redacted
//
// Every chat turn in this file is a FAKE (`deps.chat`): the real engine is never
// reachable from a test, and `makeDeps` injects an empty-reply stub by default so
// the auto_draft default (true) cannot reach it by accident either.
//
// Every Slack call in this file is a FAKE MCP CLIENT (`deps.mcp`): the network is
// never touched, the real token file is never read, and the fixtures are
// SYNTHESIZED in the markdown shape measured from the live MCP server with
// fake ids (T0FIXTURE / U0FIXTURE / C0FIXTURE / D0FIXTURE) and fake text.

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; S.beforeEach = __split_t.beforeEach; S.afterEach = __split_t.afterEach; }






S.brain = require('../../../brain');
{ const __split_t = require('../../../tests/helpers/temp-brain-db'); S.cloneDb = __split_t.cloneDb; }
S.createMigrationsModule = require('../../../brain/migrations.js');
{ const __split_t = require('../../../slack/inbound/run'); S.runSlackInbound = __split_t.runSlackInbound; S.normalizeMcpError = __split_t.normalizeMcpError; }
{ const __split_t = require('../../../slack/inbound/lanes'); S.processInboundMessage = __split_t.processInboundMessage; S.tsString = __split_t.tsString; }
{ const __split_t = require('../../../slack/inbound/draft'); S.drainDrafts = __split_t.drainDrafts; }
{ const __split_t = require('../../../jobs/job-runner'); S.runBuiltinJob = __split_t.runBuiltinJob; }






S.TOKEN = 'xoxp-' + 'FIXTURE-SECRET';

S.ONE_HOUR_MS = 60 * 60 * 1000;

// Every fixture ts below sits inside the first walk's window (now−1h, now].











// The dms lane is a SEARCH walk too, so its page cursor lives on
// the `(team, '*', 'dms')` cursors row — the same * channel the mentions walk uses,
// a different lane.

// The scope argument that tells the two search walks apart (`dmsLane` sets it).


S.noop = () => {};
S.migrations = S.createMigrationsModule({
  backfillChatMessageParents: S.noop,
  backfillDefaultBenchmarkProvidersForDb: S.noop,
  backfillOllamaCodingModelCapabilitiesForDb: S.noop,
  detectRuleHostHygiene: () => null,
  pruneUnsupportedCloudModelRegistryRowsForDb: S.noop,
  sweepModelRegistryAnomalies: S.noop,
  ensureMemorySourceUniqueIndex: S.noop,
});

S.tempDir = null;
S.logLines = [];
// A mutable clock. `runSlackInbound` reads it through `deps.now`, and the budget test needs
// the run to LOSE budget while it works, which a wall clock cannot do deterministically.
S.clock = { t: NOW_MS };
S.realConsole = { log: console.log, warn: console.warn, error: console.error };

S.db = () => S.brain.getDb();
S.count = (sql, ...params) => S.db().prepare(sql).get(...params).n;

S.approvalRows = () => S.db().prepare('SELECT * FROM approvals ORDER BY created_at_ms, id').all();
S.approvalItems = () => S.db().prepare("SELECT * FROM inbox_items WHERE kind = 'approval'").all();
S.ledgerRows = () => S.db().prepare('SELECT * FROM channel_message_events ORDER BY created_at').all();
S.ledgerRow = (conversationId, messageId) => S.db()
  .prepare('SELECT * FROM channel_message_events WHERE conversation_id = ? AND message_id = ?')
  .get(conversationId, messageId);
S.ledgerMetadata = (row) => (row && row.metadata ? JSON.parse(row.metadata) : null);

S.before(() => {
  S.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-inbound-'));
  S.cloneDb(S.tempDir);
  // Deterministic responder mode: `claimChannelMessageEvent` returns claimed:false
  // in observer mode, which is not what these tests assert.
  S.brain.configureResponderMode('active');
});

S.after(() => {
  pcaptureConsole.restoreConsole();
  try { S.brain.closeDb(); } catch { /* expected: closeDb on an already-closed handle must not fail teardown */ }
  if (S.tempDir) fs.rmSync(S.tempDir, { recursive: true, force: true });
  S.tempDir = null;
});

S.beforeEach(() => {
  S.clock.t = NOW_MS;
  for (const table of ['channel_message_events', 'inbox_items', 'slack_threads', 'slack_cursors', 'connections', 'memories', 'job_runs', 'approvals', 'action_policies']) {
    S.db().exec(`DELETE FROM ${table}`);
  }
  // Keep the migration-94 seed: a test asserts exactly one `system-slack-inbound`
  // row on the fresh-install path, which this shared fixture database IS.
  S.db().exec("DELETE FROM jobs WHERE id <> 'system-slack-inbound'");
  S.logLines.length = 0;
  pcaptureConsole.captureConsole();
  // The governor's buckets are module state (the dms lane's own cache was removed,
  // so this is the only module-level state left to clear).
  require('../../../slack/inbound/governor').resetDefaultGovernorForTests();
});

S.describe('slack.inbound — identity and dedupe', () => {
  S.it('the same message from the mentions and DMs lanes produces ONE ledger row and ONE inbox item', async () => {
    // Both lanes are search walks over the SAME tool; the mention arrives as
    // `<@SELF>` in a DM, and the dms walk finds the very same message.
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: pcaptureConsole.searchRoutes({
        mentions: () => pcaptureConsole.searchPage([{ ts: TS_A, channel: { id: DM, name: 'direct message' }, user: OTHER, text: 'hello both lanes' }]),
        dms: () => pcaptureConsole.dmSearchPage([{ ts: TS_A, user: OTHER, text: 'hello both lanes' }]),
      }),
    });
    const result = await S.runSlackInbound(
      pcaptureConsole.makeJob({ mention_lane: true, dm_lane: true, history_channels: [] }),
      {},
      pcaptureConsole.makeDeps({ mcp }),
    );

    assert.equal(S.count('SELECT COUNT(*) AS n FROM channel_message_events'), 1, 'one ledger row for the shared (team, channel, ts)');
    const items = pcaptureConsole.inboxRows();
    assert.equal(items.length, 1, 'one slack_message item for the shared dedupe key');
    assert.equal(items[0].dedupe_key, `slack:${TEAM}:${DM}:${TS_A}`);
    // The session id is the Slack thread id, and slack_threads maps it.
    const thread = S.db().prepare('SELECT * FROM slack_threads WHERE channel_id = ? AND thread_ts = ?').get(DM, TS_A);
    assert.equal(thread.session_id, `slack-${TEAM}-${DM}-${TS_A}`);
    assert.equal(thread.id, `${DM}:${TS_A}`);
    assert.match(result.resultText, /mentions: 1 new/);
    // The DMs lane reached the same message through the SEARCH walk — the run
    // never calls a channel-listing tool — and its second sighting dedupes to 0.
    assert.match(result.resultText, /dms: 0 new/);
    assert.deepEqual([...new Set(mcp.calls.map((call) => call.tool))], [SEARCH_TOOL]);
  });

  S.it('writes the inbox item, keeps its ledger claim completed, and reports the connection ok', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: () => pcaptureConsole.searchPage([{ ts: TS_B, channel: { id: CHANNEL, name: 'general' }, user: OTHER, text: 'ping' }]),
    });
    await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] }), {}, pcaptureConsole.makeDeps({ mcp }));
    const row = S.db().prepare("SELECT * FROM channel_message_events WHERE conversation_id = ?").get(CHANNEL);
    assert.equal(row.status, 'completed');
    const item = pcaptureConsole.inboxRows()[0];
    assert.equal(item.title, 'Slack mention in general');
    assert.equal(item.body, 'ping');
    assert.equal(item.thread_id, `slack-${TEAM}-${CHANNEL}-${TS_B}`);
    assert.equal(item.state, 'unread');
    assert.deepEqual(JSON.parse(item.payload_json).lane, 'mentions');
    assert.equal(S.db().prepare("SELECT state FROM connections WHERE kind = 'slack'").get().state, 'ok');
    // The chat thread is titled from the message before any draft turn writes into it.
    const thread = S.db().prepare('SELECT title, kind FROM chat_threads WHERE id = ?').get(item.thread_id);
    assert.deepEqual({ ...thread }, { title: 'Slack mention in general', kind: 'slack' });
  });

  S.it('a threaded search result keeps its thread identity (permalink ?thread_ts=) through the ledger and inbox', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: () => pcaptureConsole.searchPage([
        { ts: TS_B, threadTs: TS_A, channel: { id: CHANNEL, name: 'general' }, user: OTHER, text: 'a threaded mention' },
      ]),
    });
    await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] }), {}, pcaptureConsole.makeDeps({ mcp }));

    const row = S.db().prepare('SELECT * FROM channel_message_events WHERE message_id = ?').get(TS_B);
    assert.equal(row.thread_id, TS_A, 'the reply is filed under its thread root');
    assert.equal(pcaptureConsole.inboxRows()[0].thread_id, `slack-${TEAM}-${CHANNEL}-${TS_A}`);
  });
});

S.describe('slack.inbound — search index lag overlap', () => {
  S.it('a message indexed after its walk committed is still found by the next walk, exactly once', async () => {
    const mentionsOnly = pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] });
    // Run 1: nothing searchable yet; the walk commits its window top (= now).
    const empty = pcaptureConsole.makeFakeMcp({ [SEARCH_TOOL]: () => pcaptureConsole.searchPage([]) });
    await S.runSlackInbound(mentionsOnly, {}, pcaptureConsole.makeDeps({ mcp: empty }));
    const committed = S.db().prepare("SELECT watermark_ts FROM slack_cursors WHERE lane = 'mentions'").get();
    assert.equal(Number(committed.watermark_ts), NOW_MS / 1000, 'run 1 committed the window top');

    // The message was posted 30 s BEFORE that commit but only became searchable after it.
    const lateTs = `${NOW_MS / 1000 - 30}.000001`;
    const late = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: () => pcaptureConsole.searchPage([{ ts: lateTs, channel: { id: CHANNEL, name: 'general' }, user: OTHER, text: 'late index' }]),
    });
    S.clock.t = NOW_MS + 60_000;
    const run2 = await S.runSlackInbound(mentionsOnly, {}, pcaptureConsole.makeDeps({ mcp: late }));
    assert.match(run2.resultText, /mentions: 1 new/, 'the overlap below the watermark re-reads the late-indexed message');

    // Run 3 sees it again inside the overlap: the ledger claim makes it a no-op.
    S.clock.t = NOW_MS + 120_000;
    const run3 = await S.runSlackInbound(mentionsOnly, {}, pcaptureConsole.makeDeps({ mcp: late }));
    assert.match(run3.resultText, /mentions: 0 new/);
    assert.equal(pcaptureConsole.inboxRows().length, 1, 'one inbox item, never a duplicate');
  });
});

S.describe('slack.inbound — crash-safe page walk', () => {
  S.it('resumes from in_progress_cursor with the frozen window, duplicates nothing and skips nothing', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      // The dms walk pages its SEARCH results with the tool's own cursor.
      [SEARCH_TOOL]: pcaptureConsole.searchRoutes({
        dms: (args) => (args.cursor
          ? pcaptureConsole.dmSearchPage([{ ts: TS_C, user: OTHER, text: 'third' }])
          : pcaptureConsole.dmSearchPage(
            [{ ts: TS_A, user: OTHER, text: 'first' }, { ts: TS_B, user: OTHER, text: 'second' }],
            { nextCursor: DM_CURSOR_2 },
          )),
      }),
    });
    const job = pcaptureConsole.makeJob({ mention_lane: false, dm_lane: true, history_channels: [], sent_lane: false });
    const deps = pcaptureConsole.makeDeps({
      mcp,
      hooks: { onPageSaved: () => { throw new Error('simulated crash between savePage and commit'); } },
    });

    await assert.rejects(() => S.runSlackInbound(job, {}, deps), /simulated crash/);

    const open = S.db().prepare('SELECT * FROM slack_cursors WHERE team_id = ? AND channel_id = ? AND lane = ?').get(TEAM, '*', 'dms');
    assert.ok(open, 'the cursor row was created by begin()');
    assert.equal(open.in_progress_cursor, DM_CURSOR_2, 'the page cursor Slack returned was persisted');
    assert.ok(open.window_latest_ts, 'the window is frozen (an open walk)');
    const frozenWindow = open.window_latest_ts;
    assert.equal(S.count('SELECT COUNT(*) AS n FROM inbox_items'), 2, 'page 1 was written before the crash');

    // Rerun without the crash hook: it must resume with the STORED cursor.
    const rerun = await S.runSlackInbound(job, {}, pcaptureConsole.makeDeps({ mcp }));
    assert.equal(S.count('SELECT COUNT(*) AS n FROM inbox_items'), 3, 'page 2 added exactly one item');
    const tsValues = S.db().prepare("SELECT json_extract(payload_json, '$.ts') AS ts FROM inbox_items ORDER BY ts").all().map((r) => r.ts);
    assert.deepEqual(tsValues, [TS_A, TS_B, TS_C], 'no duplicate, no skipped message');
    const committed = S.db().prepare('SELECT * FROM slack_cursors WHERE team_id = ? AND channel_id = ? AND lane = ?').get(TEAM, '*', 'dms');
    assert.equal(committed.watermark_ts, frozenWindow, 'the watermark advanced to the frozen window');
    assert.equal(committed.in_progress_cursor, null);
    assert.equal(committed.window_latest_ts, null);
    assert.equal(rerun.resultText.includes('partial:'), false, 'a normal resume is not partial');
  });
});

S.describe('slack.inbound — lane isolation', () => {
  S.it('a mentions-lane failure is reported as partial text and the DMs lane still runs', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: pcaptureConsole.searchRoutes({
        mentions: () => { throw new Error('MCP error: "team_access_not_granted"'); },
        dms: () => pcaptureConsole.dmSearchPage([{ ts: TS_A, user: OTHER, text: 'dm ping' }]),
      }),
    });
    const result = await S.runSlackInbound(
      pcaptureConsole.makeJob({ mention_lane: true, dm_lane: true, history_channels: [] }),
      {},
      pcaptureConsole.makeDeps({ mcp }),
    );

    assert.match(result.resultText, /partial: mentions failed: team_access_not_granted/);
    assert.match(result.resultText, /dms: 1 new/);
    assert.equal(S.count('SELECT COUNT(*) AS n FROM inbox_items'), 1, 'the surviving lane still delivered');
    assert.equal(S.logLines.join('\n').includes(S.TOKEN), false);
  });

  S.it('a tool that ANSWERS with isError is a lane failure, not a silent empty page', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: pcaptureConsole.searchRoutes({
        mentions: () => ({ content: [{ type: 'text', text: 'missing_argument' }], isError: true }),
        dms: () => pcaptureConsole.dmSearchPage([{ ts: TS_B, user: OTHER, text: 'dm ping' }]),
      }),
    });
    const result = await S.runSlackInbound(
      pcaptureConsole.makeJob({ mention_lane: true, dm_lane: true, history_channels: [] }),
      {},
      pcaptureConsole.makeDeps({ mcp }),
    );

    assert.match(result.resultText, /partial: mentions failed: missing_argument/);
    assert.match(result.resultText, /dms: 1 new/);
    // The failed page must not have advanced the mentions watermark: the walk stays
    // OPEN (no commit), so the next run resumes it from the frozen window.
    const cursor = S.db().prepare("SELECT * FROM slack_cursors WHERE channel_id = '*' AND lane = 'mentions'").get();
    assert.ok(cursor, 'begin() opened the walk');
    assert.equal(cursor.in_progress_cursor, null, 'no page of a failed fetch is ever recorded as read');
    assert.ok(cursor.window_latest_ts, 'the window stays frozen for the retry');
    assert.equal(cursor.watermark_ts, ((NOW_MS - S.ONE_HOUR_MS) / 1000).toFixed(6), 'the watermark never advanced');
  });

  S.it('the run fails only when EVERY enabled lane failed', async () => {
    // Both lanes are the same search tool, so both walks fail (the dms lane
    // has no separate list call left to fail on its own).
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: pcaptureConsole.searchRoutes({
        mentions: () => { throw new Error('MCP error: "team_access_not_granted"'); },
        dms: () => { throw new Error('MCP error: "team_access_not_granted"'); },
      }),
    });
    let thrown = null;
    try {
      await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: true, dm_lane: true, history_channels: [] }), {}, pcaptureConsole.makeDeps({ mcp }));
    } catch (err) { thrown = err; }

    assert.ok(thrown, 'every enabled lane failed, so the run fails');
    assert.match(String(thrown.message), /team_access_not_granted/);
    assert.equal(String(thrown.message).includes(S.TOKEN), false);
    assert.equal(S.count('SELECT COUNT(*) AS n FROM inbox_items'), 0);
  });

  S.it('one failed lane among three still reports the other two and keeps the run succeeded', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      // A failure SCOPE-LOCAL to the mentions walk. A 429 would instead block the
      // shared `search` class and yield the dms walk too — see the next test.
      [SEARCH_TOOL]: pcaptureConsole.searchRoutes({
        mentions: () => ({ content: [{ type: 'text', text: 'missing_argument' }], isError: true }),
        dms: () => pcaptureConsole.dmSearchPage([{ ts: TS_C, user: OTHER, text: 'dm one' }]),
      }),
      [READ_TOOL]: (args) => pcaptureConsole.readChannelPage(
        [{ ts: TS_C, user: OTHER, text: 'dm one' }],
        { channelId: args.channel_id || DM, channelName: 'general' },
      ),
    });
    const result = await S.runSlackInbound(
      pcaptureConsole.makeJob({ mention_lane: true, dm_lane: true, history_channels: [CHANNEL] }),
      {},
      pcaptureConsole.makeDeps({ mcp }),
    );

    assert.match(result.resultText, /partial: mentions failed: missing_argument/);
    assert.match(result.resultText, /dms: 1 new/);
    assert.match(result.resultText, /history: 1 memories/);
  });

  // Consequence worth pinning: the two search walks spend the SAME governor
  // class, so one 429 yields both of them (each with its own partial note) and the
  // run still finishes `succeeded` — the next run resumes both walks from their own
  // frozen windows.
  S.it('a search 429 yields BOTH search walks, and the run is still succeeded', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: pcaptureConsole.searchRoutes({
        mentions: () => { throw new Error('MCP error: "ratelimited"'); },
        dms: () => pcaptureConsole.dmSearchPage([{ ts: TS_D, user: OTHER, text: 'dm two' }]),
      }),
    });
    const result = await S.runSlackInbound(
      pcaptureConsole.makeJob({ mention_lane: true, dm_lane: true, history_channels: [] }),
      {},
      pcaptureConsole.makeDeps({ mcp }),
    );

    // Only the FIRST partial carries the `partial: ` prefix; the second is a list item.
    assert.match(result.resultText, /partial: mentions rate-limited 1s/);
    assert.match(result.resultText, /, dms rate-limited 1s/);
    assert.match(result.resultText, /dms: 0 new/);
    // A rate-limited partial is NOT a skip — the run reached its lanes and may
    // already have claimed something, so the job runner must record it `succeeded`.
    assert.equal(result.status, undefined);
    assert.equal(S.count('SELECT COUNT(*) AS n FROM inbox_items'), 0, 'nothing was claimed under the block');
  });
});

// `tools/slack-mcp.js` throws plain Errors whose MESSAGE is the only signal, so
// the run rewrites them onto the `.slackError` / `.transport` shape the lanes and the
// RECONNECT_ERRORS set already key on. The message shapes below are the ones the MCP
// client actually throws (read from tools/slack-mcp.js: `Slack MCP error (<status>): …`
// for an HTTP failure, `MCP error: <json>` for a JSON-RPC error, and node fetch's own
// `TypeError: fetch failed` when no response arrives at all).
S.describe('slack.inbound MCP error normalization', () => {
  S.it('maps an HTTP 429 onto the rate-limit signal the governor uses', () => {
    const err = S.normalizeMcpError(
      new Error('Slack MCP error (429): {"ok":false,"error":"ratelimited"}'),
      S.TOKEN,
    );
    assert.equal(err.slackError, 'ratelimited');
    assert.equal(err.transport, undefined, 'a refusal that arrived is not a transport outage');
  });

  S.it('keeps a 429s Retry-After hint when the refusal body carries one, clamped', () => {
    const err = S.normalizeMcpError(
      new Error('Slack MCP error (429): {"ok":false,"error":"ratelimited","retry_after":7}'),
      S.TOKEN,
    );
    assert.equal(err.retryAfterMs, 7000);
    const wild = S.normalizeMcpError(
      new Error('Slack MCP error (429): {"ok":false,"retry_after":99999}'),
      S.TOKEN,
    );
    assert.ok(wild.retryAfterMs <= 60000, 'a unit mix-up cannot block a class for hours');
  });

  S.it('reads a JSON-RPC failure code out of its message, but never a JSON object', () => {
    assert.equal(S.normalizeMcpError(new Error('MCP error: "invalid_auth"'), S.TOKEN).slackError, 'invalid_auth');
    // A JSON-RPC error object carries no Slack code: the sanitizer's own '' survives
    // (falsy, so RECONNECT_ERRORS cannot match it by accident).
    assert.equal(S.normalizeMcpError(new Error('MCP error: {"code":-32001,"message":"nope"}'), S.TOKEN).slackError, '');
  });

  S.it('tags a no-response failure as transport, so the run yields instead of failing', () => {
    // `AbortSignal.timeout` (the client's own 20 s cap) and a refused/reset socket
    // both surface as node fetch's `TypeError: fetch failed` (measured).
    assert.equal(S.normalizeMcpError(new TypeError('fetch failed'), S.TOKEN).transport, true);
    assert.equal(S.normalizeMcpError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), S.TOKEN).transport, true);
    assert.equal(S.normalizeMcpError(new TypeError('fetch failed'), S.TOKEN).slackError, '', 'no Slack code, so the transport flag is what carries the signal');
  });

  S.it('redacts the token out of the message it keeps', () => {
    const err = S.normalizeMcpError(new Error(`Slack MCP error (500): boom (Bearer ${S.TOKEN})`), S.TOKEN);
    assert.equal(String(err.message).includes(S.TOKEN), false);
    assert.equal(err.slackError, 'http_500');
  });

  S.it('maps a rejected credential (SLACK_AUTH_REJECTED) onto the reconnect signal', async () => {
    // tools/slack-mcp.js no longer deletes the token on a 401; it throws an Error
    // tagged `SLACK_AUTH_REJECTED`. That is a dead connection, not a lane failure:
    // the run must report `reconnect_required` and throw the coded error.
    assert.equal(S.normalizeMcpError(Object.assign(new Error('nope'), { code: 'SLACK_AUTH_REJECTED' }), S.TOKEN).slackError, 'invalid_auth');

    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: () => {
        const err = new Error('Slack rejected the token and auto-refresh failed. Reconnect Slack from Settings.');
        err.code = 'SLACK_AUTH_REJECTED';
        throw err;
      },
    });
    let thrown = null;
    try {
      await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] }), {}, pcaptureConsole.makeDeps({ mcp }));
    } catch (err) { thrown = err; }

    assert.ok(thrown, 'a rejected credential ends the run');
    assert.equal(thrown.code, 'slack_reconnect_required');
    const connection = S.db().prepare("SELECT * FROM connections WHERE kind = 'slack'").get();
    assert.equal(connection.state, 'reconnect_required');
  });
});

S.describe('slack.inbound — skips and the history lane', () => {
  S.it('a message the owner authored is skipped, and the writers still refuse bot / excluded-subtype raws', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: () => pcaptureConsole.searchPage([
        { ts: TS_A, channel: { id: CHANNEL, name: 'general' }, user: SELF, text: 'from me' },
        { ts: TS_D, channel: { id: CHANNEL, name: 'general' }, user: OTHER, text: 'please look' },
      ]),
    });
    await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] }), {}, pcaptureConsole.makeDeps({ mcp }));

    const items = pcaptureConsole.inboxRows();
    assert.equal(items.length, 1, 'only the plain mention becomes an item');
    assert.equal(JSON.parse(items[0].payload_json).ts, TS_D);
    assert.equal(S.count('SELECT COUNT(*) AS n FROM channel_message_events'), 1);

    // Defense in depth: the MCP markdown carries no bot_id / subtype, so the
    // guard is exercised on the raw shape the writers take — an unexpected raw is
    // still refused rather than delivered.
    const ctx = { team: TEAM, self: SELF, config: {}, write: (method, args = []) => S.brain[method](...args) };
    const bot = await S.processInboundMessage(ctx, { ts: TS_B, user: 'U2FIXTURE', bot_id: 'B0FIXTURE', text: 'a bot', channel: { id: CHANNEL } }, { lane: 'mentions', channelId: CHANNEL });
    assert.deepEqual(bot, { added: false, skipped: true });
    const joined = await S.processInboundMessage(ctx, { ts: TS_C, user: OTHER, subtype: 'channel_join', text: 'joined', channel: { id: CHANNEL } }, { lane: 'mentions', channelId: CHANNEL });
    assert.deepEqual(joined, { added: false, skipped: true });
    assert.equal(S.count('SELECT COUNT(*) AS n FROM channel_message_events'), 1, 'a refused raw claims nothing');
  });

  S.it('the history lane writes memories with occurred_at_ms and never claims the ledger', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [READ_TOOL]: () => pcaptureConsole.readChannelPage(
        [{ ts: TS_E, user: SELF, text: 'I said this' }, { ts: TS_F, user: OTHER, text: 'they said that' }],
        { channelId: CHANNEL, channelName: 'general' },
      ),
    });
    const result = await S.runSlackInbound(
      pcaptureConsole.makeJob({ mention_lane: false, dm_lane: false, history_channels: [CHANNEL] }),
      {},
      pcaptureConsole.makeDeps({ mcp }),
    );

    const rows = S.db().prepare("SELECT * FROM memories WHERE source = 'slack' ORDER BY timestamp").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].source_id, `slack-${CHANNEL}-${TS_E}`);
    assert.equal(rows[0].memory_type, 'message_sent');
    assert.equal(rows[0].direction, 'outbound');
    assert.equal(rows[1].memory_type, 'message_received');
    assert.equal(rows[1].direction, 'inbound');
    for (const row of rows) {
      assert.ok(row.occurred_at_ms != null, 'occurred_at_ms must be backfilled from timestamp');
      assert.equal(JSON.parse(row.participants).length, 1);
    }
    assert.equal(S.count('SELECT COUNT(*) AS n FROM channel_message_events'), 0, 'the history lane does not claim the ledger');
    assert.equal(S.count('SELECT COUNT(*) AS n FROM inbox_items'), 0);
    assert.match(result.resultText, /history: 2 memories/);

    // Rerun: insertMemory dedupes on source+source_id, so nothing is duplicated.
    await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: false, dm_lane: false, history_channels: [CHANNEL] }), {}, pcaptureConsole.makeDeps({ mcp }));
    assert.equal(S.count("SELECT COUNT(*) AS n FROM memories WHERE source = 'slack'"), 2);
  });
});

S.describe('slack.inbound — secrets', () => {
  function allText(table) {
    const columns = S.db().prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    const rows = S.db().prepare(`SELECT * FROM ${table}`).all();
    return rows.map((row) => columns.map((c) => String(row[c] == null ? '' : row[c])).join('\u0000')).join('\u0000');
  }

  S.it('the token is absent from console output, resultText, inbox rows, the ledger, cursors and the connection detail', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: (args) => {
        if (args.cursor) {
          // The MCP client's rate-limit refusal, with the token embedded in the body.
          throw new Error(`Slack MCP error (429): {"ok":false,"retry_after":7,"note":"Bearer ${S.TOKEN}"}`);
        }
        return pcaptureConsole.searchPage([{ ts: TS_A, channel: { id: CHANNEL, name: 'general' }, user: OTHER, text: 'hi' }], { nextCursor: SEARCH_CURSOR_2 });
      },
    });
    const result = await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] }), {}, pcaptureConsole.makeDeps({ mcp }));
    assert.match(result.resultText, /partial: mentions rate-limited 7s/);

    const haystack = [
      S.logLines.join('\n'),
      result.resultText,
      allText('inbox_items'),
      allText('channel_message_events'),
      allText('slack_cursors'),
      allText('connections'),
    ].join('\n');
    assert.equal(haystack.includes(S.TOKEN), false, `the token leaked into: ${haystack.slice(0, 400)}`);
    assert.equal(haystack.includes('xoxp-'), false, 'no Slack token shape is written anywhere');
  });

  S.it('a thrown Slack error whose message embeds the token is redacted before it is reported or re-thrown', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [READ_TOOL]: () => {
        throw new Error(`Authorization: Bearer ${S.TOKEN} — MCP error: "invalid_auth"`);
      },
    });
    let thrown = null;
    try {
      await S.runSlackInbound(
        pcaptureConsole.makeJob({ mention_lane: false, dm_lane: false, history_channels: [CHANNEL] }),
        {},
        pcaptureConsole.makeDeps({ mcp }),
      );
    } catch (err) { thrown = err; }

    assert.ok(thrown, 'an invalid_auth run throws');
    assert.equal(thrown.code, 'slack_reconnect_required');
    assert.equal(String(thrown.message).includes(S.TOKEN), false);
    assert.equal(S.logLines.join('\n').includes(S.TOKEN), false);
    const connection = S.db().prepare("SELECT * FROM connections WHERE kind = 'slack'").get();
    assert.equal(connection.state, 'reconnect_required');
    assert.equal(String(connection.detail_json).includes(S.TOKEN), false);
    // Also pins the inbox: the dead run writes no slack_message item.
    // (The ONE item present is the connection store's own `connection` notice for
    // the reconnect_required transition — it must exist, and must be clean.)
    assert.equal(S.count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'slack_message'"), 0);
    const notice = S.db().prepare("SELECT * FROM inbox_items WHERE kind = 'connection'").all();
    assert.equal(notice.length, 1);
    assert.equal(String(notice[0].body).includes(S.TOKEN), false);
  });

  S.it('a transport failure yields the run as partial (no reconnect, no failure) and never leaks the token', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({
      [SEARCH_TOOL]: () => {
        const err = new Error(`fetch failed (Bearer ${S.TOKEN})`);
        err.code = 'ECONNRESET';
        throw err;
      },
    });
    const result = await S.runSlackInbound(pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] }), {}, pcaptureConsole.makeDeps({ mcp }));

    // The partial names the lane that hit the outage (`mentions network unavailable`),
    // exactly as the rate-limited partial does (`mentions rate-limited 7s`).
    assert.match(result.resultText, /partial: mentions network unavailable$/);
    // The lane RAN (and consumed its page window) before the outage, so this run
    // is a partial success, not a skip — only a run that never reached a lane is one.
    assert.equal(result.status, undefined);
    const detail = S.db().prepare("SELECT * FROM connections WHERE kind = 'slack'").get();
    assert.equal(detail.state, 'degraded');
    assert.equal(String(detail.detail_json).includes(S.TOKEN), false);
    assert.equal(S.logLines.join('\n').includes(S.TOKEN), false);
  });
});

S.describe('migration 94', () => {
  const jobsDdl = 'CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, action_kind TEXT, action_ref TEXT, config_json TEXT, trigger_kind TEXT, trigger_spec TEXT, delivery TEXT, requires_connection TEXT, enabled INTEGER, timeout_ms INTEGER, next_run_at_ms INTEGER, source TEXT, created_at_ms INTEGER, updated_at_ms INTEGER)';

  S.it('the fresh-install path has slack_cursors and exactly one system-slack-inbound job', () => {
    const table = S.db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'slack_cursors'").get();
    assert.ok(table, 'slack_cursors exists on a fresh install (brain/schema.js twin + schema-ensures seed)');
    const jobs = S.db().prepare("SELECT * FROM jobs WHERE id = 'system-slack-inbound'").all();
    assert.equal(jobs.length, 1, 'exactly one seeded system job');

    const job = jobs[0];
    assert.equal(job.name, 'Slack inbound');
    assert.equal(job.action_kind, 'builtin');
    assert.equal(job.action_ref, 'slack.inbound');
    assert.equal(job.config_json, '{"auto_draft":true,"history_channels":[],"mention_lane":true,"dm_lane":true}');
    assert.equal(job.trigger_kind, 'interval');
    assert.equal(job.delivery, 'silent');
    assert.equal(job.requires_connection, 'slack');
    assert.equal(job.source, 'system');
    assert.equal(job.enabled, 1);
    assert.equal(job.timeout_ms, 55000);

    // `trigger_spec` is parsed by the shared schedule grammar to a 60 s interval.
    const { normalizeSkillSchedule } = require('../../../skills/skill-schedule');
    assert.equal(normalizeSkillSchedule({ schedule: job.trigger_spec }).intervalMs, 60000);
    // next_run_at_ms = seed time + 15 s (needs a clock; assert the shape instead).
    assert.ok(Number.isFinite(job.next_run_at_ms));
  });

  S.it('the migration path creates the table, seeds the job once, and is idempotent', () => {
    const legacy = new Database(':memory:');
    try {
      legacy.exec(jobsDdl);
      S.migrations.MIGRATIONS[94](legacy);
      assert.ok(legacy.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'slack_cursors'").get());
      assert.equal(legacy.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'system-slack-inbound'").get().n, 1);
      S.migrations.MIGRATIONS[94](legacy);
      assert.equal(legacy.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'system-slack-inbound'").get().n, 1, 'a rerun adds no second job');
      assert.throws(
        () => legacy.prepare("INSERT INTO slack_cursors (team_id, channel_id, lane, watermark_ts, updated_at_ms) VALUES ('T0FIXTURE','*','nope','1',1)").run(),
        /CHECK constraint failed/,
      );
      assert.throws(
        () => legacy.prepare("INSERT INTO slack_cursors (team_id, channel_id, lane, watermark_ts, updated_at_ms) VALUES ('T0FIXTURE','*','mentions','1',1)").run()
          && legacy.prepare("INSERT INTO slack_cursors (team_id, channel_id, lane, watermark_ts, updated_at_ms) VALUES ('T0FIXTURE','*','mentions','2',2)").run(),
        /UNIQUE constraint failed/,
      );
    } finally { legacy.close(); }
  });

  S.it('migration 94 (the slack.inbound job seed) is registered on the ladder', () => {
    assert.equal(typeof S.migrations.MIGRATIONS[94], 'function');
    assert.ok(S.migrations.SCHEMA_VERSION >= 94);
  });
});

S.describe('source pins', () => {
  S.it('nothing under slack/inbound reads tasks rows or calls listTasks', () => {
    const dir = path.join(S.__dirname, '..', 'slack', 'inbound');
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
    assert.ok(files.length >= 4, `expected the four inbound modules, saw ${files.join(', ')}`);
    for (const name of files) {
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      assert.doesNotMatch(source, /listTasks/, `${name} must not call listTasks`);
      assert.doesNotMatch(source, /FROM\s+tasks\b/i, `${name} must not read the tasks table`);
      assert.doesNotMatch(source, /['"]tasks['"]/, `${name} must not name the tasks table`);
    }
  });

  // Every read lane goes through Slack MCP. The Web API method names
  // the lanes used to call must not survive anywhere under slack/inbound — not even
  // in a comment — so a future edit cannot quietly reintroduce the dead path.
  S.it('no Slack Web API read method is named under slack/inbound', () => {
    const dir = path.join(S.__dirname, '..', 'slack', 'inbound');
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
    assert.ok(files.length >= 4, `expected the inbound modules, saw ${files.join(', ')}`);
    const webApiReads = /search\.messages|conversations\.list|conversations\.history/;
    const offences = files.filter((name) => webApiReads.test(fs.readFileSync(path.join(dir, name), 'utf8')));
    assert.deepEqual(offences, [], `these modules still name a Web API read: ${offences.join(', ')}`);
    // …and the modules that DO exist name exactly the MCP tools they call.
    // The DMs lane's round-robin was deleted, so its list tool must be gone too: the two
    // search walks share `slack_search_public_and_private` and the history lane keeps
    // `slack_read_channel`.
    const lanes = fs.readFileSync(path.join(dir, 'lanes.js'), 'utf8');
    for (const tool of ['slack_search_public_and_private', 'slack_read_channel']) {
      assert.match(lanes, new RegExp(tool), `lanes.js must call ${tool}`);
    }
    assert.doesNotMatch(lanes, /slack_list_user_channels/, 'no lane lists DM conversations any more');
    assert.doesNotMatch(lanes, /ctx\.api\(/, 'lanes.js must not keep a Web API seam');
  });

  // Widened the pin: the legacy Slack inbound paths are gone from the
  // whole tree, so this scans every production module under packages/agent/ (not just
  // slack/inbound/) for the two shapes the deleted skills owned — a tasks read
  // scoped to the legacy slack source, and a channel id parsed out of a task's
  // source_ref permalink. Test trees and docs are skipped, as is
  // brain/job-store.js, whose migration-91 history names the retired skills.
  S.it('no memda production module reads tasks by the legacy slack source or parses a channel out of source_ref', () => {
    const root = path.join(S.__dirname, '..');
    const EXCLUDED_FILES = new Set([path.join(root, 'brain', 'job-store.js')]);
    const files = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'docs' || entry.name.startsWith('tests')) continue;
          walk(path.join(dir, entry.name));
        } else if (entry.isFile() && entry.name.endsWith('.js') && !EXCLUDED_FILES.has(path.join(dir, entry.name))) {
          files.push(path.join(dir, entry.name));
        }
      }
    })(root);
    assert.ok(files.length > 100, `expected the production module tree, saw ${files.length} files`);

    // brain.listTasks({ source: 'slack' }) — the legacy task-ledger read.
    const LIST_TASKS_SLACK = /listTasks\s*\([\s\S]{0,400}?source\s*:\s*['"]slack['"]/;
    // source_ref.match(/\/archives\/([A-Z0-9]+)\//) — legacy channel parsing.
    const SOURCE_REF_ARCHIVES = /source_ref[\s\S]{0,200}?\/archives\//;
    for (const file of files) {
      const rel = path.relative(root, file);
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(source, LIST_TASKS_SLACK, `${rel} must not read tasks with the legacy slack source`);
      assert.doesNotMatch(source, SOURCE_REF_ARCHIVES, `${rel} must not parse a channel out of a source_ref /archives/ path`);
    }
  });
});

S.describe('builtin dispatch', () => {
  S.it('an unknown action_ref still fails with unknown_builtin', async () => {
    await assert.rejects(
      () => S.runBuiltinJob({ id: 'job_x', action_ref: 'not.a.builtin' }),
      (err) => {
        assert.equal(err.code, 'unknown_builtin');
        assert.match(err.message, /Unknown builtin: not\.a\.builtin/);
        return true;
      },
    );
  });

  S.it('dispatches slack.inbound through the same table', async () => {
    const mcp = pcaptureConsole.makeFakeMcp({ [SEARCH_TOOL]: () => pcaptureConsole.searchPage([]) });
    const result = await S.runBuiltinJob(
      pcaptureConsole.makeJob({ mention_lane: true, dm_lane: false, history_channels: [] }),
      {},
      pcaptureConsole.makeDeps({ mcp }),
    );
    assert.match(result.resultText, /^mentions: 0 new/);
  });
});

// ---------------------------------------------------------------------------
// The inbound auto-draft drain.
//
// Every test here drives the REAL run (and the real door) with a FAKE chat turn
// and FAKE senders. The properties under test are three:
// a draft never posts by itself, the inbound text is data and never an
// instruction, and no event can be drafted into two sends.
// ---------------------------------------------------------------------------



S.DM_CONFIG = { auto_draft: true, mention_lane: false, dm_lane: true, history_channels: [] };
S.MENTION_CONFIG = { auto_draft: true, mention_lane: true, dm_lane: false, history_channels: [] };
// Job SHAPES, not configs: `runSlackInbound` reads `config_json` (or `config`) off
// the job, so handing it a bare config object would silently fall back to
// DEFAULT_CONFIG — both lanes on — and the fake MCP client would then be asked for
// a tool this test never stubbed.
S.DM_JOB = pcaptureConsole.makeJob(S.DM_CONFIG);
S.MENTION_JOB = pcaptureConsole.makeJob(S.MENTION_CONFIG);
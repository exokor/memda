'use strict';

// The
// Slack SENT lane — the owner's OWN messages become memories again.
//
// Why this lane exists: the surface redesign deleted the old slack-sync writer,
// so nothing wrote the owner's own Slack messages as
// `source='slack'`, `memory_type='message_sent'` any more; `slack.inbound` writes
// memories only from `config.history_channels`, and its DM lane deliberately skips
// the owner. The writing pack therefore learned the owner's voice from a corpus that
// stopped moving.
//
// Two stubbed pages (owner + other-user hits, with channel ids and ts) →
//        only the owner's rows written, as `message_sent`, `source_id
//        slack-<channel>-<ts>`, `metadata.lane='sent'`; the walk commits its cursor
//        on (team, 'from:self', 'history'); a rerun writes 0 new.
// With no cursor row, the first walk is anchored on the newest stored owner
//        row (30 days ago) — and on `now − 120 d` when that row is 400 days old or
//        missing. A walk cut by MAX_PAGES_PER_WALK returns `partial:'page-limit'`
//        and the next run resumes from the saved cursor.
// The shared writer keeps its history-lane behaviour (this file pins the
//        default `metadata.lane`; the mentions/DMs/history suites pin the rest).
// The lane's config key (`sent_lane`, default true) and the
//        MEMDA_SLACK_SENT_LANE kill switch decide whether it runs.
//
// Tiers/hygiene: the brain is the shared fixture (tests/helpers/temp-brain-db.js
// `cloneDb`, the same pattern the writing-pairs suite uses) and the ONE impure seam —
// Slack — is a FAKE `mcp` client. No network, no real Slack, no live brain: every id
// is a `*FIXTURE` id and the token is never read.
//
// LOCATION (open): this file belongs in `tests-integration/`, next to its
// slack-inbound siblings — tools/tier-placement-lint.js classifies it as integration
// (`requires-heavy-module`) and fails the lint while it sits under `tests/`. The
// path-dependent requires are already written so that a bare
// `git mv tests/slack-inbound-sent-lane.test.js tests-integration/` needs no edit.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
// `../tests/...` rather than `./helpers/...`: the same specifier resolves from BOTH
// `tests/` and `tests-integration/` (the tier lint classifies this file as
// integration — see the header), so relocating it needs no edit here.
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const governor = require('../slack/inbound/governor');
const { createCursors } = require('../slack/inbound/cursors');
const lanes = require('../slack/inbound/lanes');
const run = require('../slack/inbound/run');

const TEAM = 'T0FIXTURE';
const SELF = 'U0FIXTURE';
const OTHER = 'U1FIXTURE';
const CHANNEL = 'C0FIXTURE';
const DM = 'D0FIXTURE';
const TOKEN = 'xoxp-' + 'FIXTURE-SECRET';
const NOW_MS = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SEARCH_TOOL = 'slack_search_public_and_private';

/** A Slack ts string (seconds.microseconds) for an epoch-ms instant. */
const ts = (ms) => (ms / 1000).toFixed(6);

let tempDir = null;
const clock = { t: NOW_MS };

// ── fixtures ────────────────────────────────────────────────────────────────────

/** The measured `slack_search_public_and_private` markdown shape (stub-parse.js). */
function searchPage(matches, { nextCursor = null } = {}) {
  const blocks = matches.map((m, i) => [
    `### Result ${i + 1} of ${matches.length}`,
    `Channel: ${m.channel.name} (ID: ${m.channel.id})`,
    `From: Fixture Person <fixture@example.com> (ID: ${m.user}) `,
    'Time: 2026-11-15 09:59:59 PST',
    `Message_ts: ${m.ts}`,
    `Permalink: [link](https://fixture.slack.com/archives/${m.channel.id}/p${String(m.ts).replace('.', '')})`,
    'Text: ',
    m.text,
    '',
    '---',
    '',
  ].join('\n'));
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        results: `# Search Results for: \n\n## Messages (${matches.length} results)\n\n${blocks.join('\n')}`,
        pagination_info: nextCursor
          ? `More pages are available for this search. Use cursor: \`${nextCursor}\``
          : 'No more results are available for this search.',
      }),
    }],
  };
}

/** An owner hit in `channelId`. */
const selfHit = (ms, text, channelId = CHANNEL, name = 'general') => ({
  ts: ts(ms), channel: { id: channelId, name }, user: SELF, text,
});

/** Somebody else's hit — the sent lane must never write one of these. */
const otherHit = (ms, text, channelId = CHANNEL, name = 'general') => ({
  ts: ts(ms), channel: { id: channelId, name }, user: OTHER, text,
});

/** A fake Slack MCP client: records calls, never touches the network. */
function makeFakeMcp(handler) {
  const calls = [];
  const mcp = async (tool, args = {}) => {
    calls.push({ tool, args });
    return handler(tool, args, calls.length);
  };
  mcp.calls = calls;
  return mcp;
}

/** An mcp stub that fails loudly — proof the lane was NOT run. */
function explosiveMcp() {
  return makeFakeMcp((tool) => { throw new Error(`the sent lane must not call ${tool}`); });
}

/** The lane context run.js builds, with the brain standing in for both seams. */
function makeCtx(overrides = {}) {
  const read = (method, args = []) => brain[method](...args);
  const write = (method, args = []) => brain[method](...args);
  return {
    team: TEAM,
    self: SELF,
    config: {},
    gov: governor.createGovernor({ now: () => clock.t }),
    cursors: createCursors({ read, write }),
    read,
    write,
    now: () => clock.t,
    hooks: {},
    stats: { slackCalls: 0 },
    ...overrides,
  };
}

/** The sent lane's cursor row: the HISTORY lane under the `from:self` scope. */
const cursorRow = () => brain.getDb().prepare(
  'SELECT * FROM slack_cursors WHERE team_id = ? AND channel_id = ? AND lane = ?'
).get(TEAM, lanes.SENT_CURSOR_CHANNEL, 'history');

const memoryRows = () => brain.getDb()
  .prepare("SELECT * FROM memories WHERE source = 'slack' ORDER BY timestamp").all();

/**
 * The sent lane's unread ranges, newest first (the store's own reader).
 */
const gapRows = () => brain.listGaps(TEAM, lanes.SENT_CURSOR_CHANNEL, 'history');

/**
 * The raw gap record off the cursor row itself (`slack_cursors.gaps_json`,
 * migration 112) — null = a row that predates the column, the one-time repair's signal.
 */
const gapRecordRaw = () => cursorRow()?.gaps_json ?? null;

/** One row of `memories`, from the outside: what the writing pack will read. */
function storeOwnerMemory({ ms, text = 'stored owner words', sourceId = 'slack-C0STORED-1.000000', type = 'message_sent' }) {
  return brain.insertMemory({
    source: 'slack',
    source_id: sourceId,
    memory_type: type,
    direction: type === 'message_sent' ? 'outbound' : 'inbound',
    content: text,
    timestamp: new Date(ms).toISOString(),
  });
}

/** The job row runSlackInbound reads its config from (a raw `config_json` row). */
const inboundJob = (config) => ({
  id: 'job_sent_fixture',
  name: 'Slack inbound',
  action_kind: 'builtin',
  action_ref: 'slack.inbound',
  config_json: JSON.stringify(config),
  trigger_kind: 'interval',
  trigger_spec: 'every 1m',
  delivery: 'silent',
  timeout_ms: 55000,
});

function makeRunDeps(overrides = {}) {
  return {
    token: TOKEN,
    resolveToken: () => TOKEN,
    loadToken: () => ({ access_token: TOKEN, user_id: SELF, team_id: TEAM }),
    ensureValidToken: async () => true,
    resolveTeamId: async () => TEAM,
    read: (method, args = []) => brain[method](...args),
    write: (method, args = []) => brain[method](...args),
    now: () => clock.t,
    ...overrides,
  };
}

// Every lane except `sent` is off in the run-level tests, so the sent lane's own
// behaviour is the only thing a stubbed Slack call can be.
const SENT_ONLY = Object.freeze({
  auto_draft: false, mention_lane: false, dm_lane: false, history_channels: [],
});

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-sent-lane-'));
  cloneDb(tempDir);
  // Clone detection can start a brain in observer mode; the lanes then refuse every
  // claim. This file is about the sent lane's walk, not about that mode.
  brain.configureResponderMode('active');
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: closeDb on an already-closed handle must not fail teardown */ }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

beforeEach(() => {
  clock.t = NOW_MS;
  for (const table of ['memories', 'slack_cursors', 'connections', 'inbox_items',
    'channel_message_events', 'slack_threads', 'jobs', 'job_runs']) {
    brain.getDb().exec(`DELETE FROM ${table}`);
  }
  governor.resetDefaultGovernorForTests();
});

// ─────────────────────── Owner messages to memories ──────────────────────

describe('slack sent lane: owner messages → memories, cursor on (team, from:self, history)', () => {
  it('writes only the owner rows as message_sent/source_id/lane sent, then commits the walk', async () => {
    const pageOne = [selfHit(NOW_MS - 100_000, 'my own words'), otherHit(NOW_MS - 90_000, 'someone else')];
    const pageTwo = [selfHit(NOW_MS - 80_000, 'a dm from me', DM, 'direct message')];
    const mcp = makeFakeMcp((tool, args) => {
      assert.equal(tool, SEARCH_TOOL);
      assert.equal(args.natural_language_query, `from:<@${SELF}>`, 'the scope is the owner, as `from:<@SELF>`');
      assert.equal(args.sort, 'timestamp');
      assert.equal(args.sort_dir, 'desc');
      return args.cursor ? searchPage(pageTwo) : searchPage(pageOne, { nextCursor: 'FIXTURE-CURSOR-2' });
    });

    const result = await lanes.sentLane(makeCtx({ mcp }));

    assert.equal(result.memories, 2);
    assert.equal(result.partial, null);
    assert.equal(mcp.calls.length, 2, 'two pages were walked');

    const rows = memoryRows();
    assert.deepEqual(
      rows.map((row) => row.source_id),
      [`slack-${CHANNEL}-${pageOne[0].ts}`, `slack-${DM}-${pageTwo[0].ts}`],
      'the owner rows of BOTH pages, each keyed by its own channel',
    );
    for (const row of rows) {
      assert.equal(row.memory_type, 'message_sent');
      assert.equal(row.direction, 'outbound');
      const metadata = JSON.parse(row.metadata);
      assert.equal(metadata.lane, 'sent');
      assert.equal(metadata.user, SELF);
      assert.equal(metadata.channel_id, row.source_channel);
      assert.equal(row.participants, JSON.stringify([SELF]));
    }
    assert.equal(
      rows.some((row) => row.source_id.includes(pageOne[1].ts)),
      false,
      "someone else's hit is not written at all — not even as message_received",
    );

    const cursor = cursorRow();
    assert.ok(cursor, 'the walk stores its row on the history lane under the from:self scope');
    assert.equal(cursor.watermark_ts, ts(NOW_MS), 'the committed watermark is the frozen window top');
    assert.equal(cursor.window_latest_ts, null, 'a finished walk clears its window');
    assert.equal(cursor.in_progress_cursor, null);
    // The chain ended at page 2, so the walk stopped ABOVE the window
    // bottom it was walking down to (now − 120 d). Everything between that floor and the
    // oldest message it actually read was never read, so the commit records exactly that
    // range — the watermark still moves to the window top (what it DID read is claimed),
    // and nothing older is claimed.
    assert.deepEqual(
      gapRows(),
      [{
        from_ts: ts(NOW_MS - lanes.SENT_BACKFILL_DAYS * DAY_MS),
        to_ts: ts(NOW_MS - 100_000),
        cursor: null,
      }],
      'the never-read range [watermark, oldestRead] is recorded, and nothing below it is claimed',
    );
    assert.equal(
      brain.getDb().prepare("SELECT COUNT(*) AS n FROM slack_cursors WHERE channel_id = '*'").get().n,
      0,
      'the mentions/DMs `*` rows are untouched',
    );
  });

  it('a rerun writes 0 new rows (the walk moved, insertMemory dedupes the rest)', async () => {
    const mcp = makeFakeMcp((tool, args) => (args.cursor
      ? searchPage([selfHit(NOW_MS - 80_000, 'a dm from me', DM, 'direct message')])
      : searchPage([selfHit(NOW_MS - 100_000, 'my own words'), otherHit(NOW_MS - 90_000, 'someone else')],
        { nextCursor: 'FIXTURE-CURSOR-2' })));
    const first = await lanes.sentLane(makeCtx({ mcp }));
    assert.equal(first.memories, 2);

    clock.t = NOW_MS + 60_000;
    const rerun = await lanes.sentLane(makeCtx({ mcp }));
    assert.equal(rerun.memories, 0, 'nothing new above the committed watermark');
    assert.equal(rerun.partial, null);
    assert.equal(memoryRows().length, 2, 'and no duplicate');
  });

  it('yields `no-self-user-id` without a call when the owner user id is unknown', async () => {
    const mcp = explosiveMcp();
    const result = await lanes.sentLane(makeCtx({ mcp, self: null }));
    assert.deepEqual(result, { added: 0, partial: 'no-self-user-id' });
    assert.equal(mcp.calls.length, 0);
  });
});

// ────────────────────────── Anchored first walk ──────────────────────────

describe('slack sent lane: the first walk is anchored, and a page-capped walk resumes', () => {
  it('anchors on the newest stored owner message — a 60-day-old hit is already covered', async () => {
    const storedMs = NOW_MS - 30 * DAY_MS;
    storeOwnerMemory({ ms: storedMs });

    const starts = [];
    const mcp = makeFakeMcp(() => searchPage([
      selfHit(NOW_MS - 10 * DAY_MS, 'recent owner words'),
      selfHit(NOW_MS - 60 * DAY_MS, 'older than the anchor'),
    ]));
    const result = await lanes.sentLane(makeCtx({ mcp, hooks: { onWalkStart: ({ row }) => starts.push(row) } }));

    assert.equal(starts.length, 1, 'the walk opened once');
    assert.equal(starts[0].watermark_ts, ts(storedMs), 'the first watermark IS the newest stored owner row');
    assert.equal(starts[0].channel_id, lanes.SENT_CURSOR_CHANNEL);
    assert.equal(starts[0].lane, 'history', 'the sent lane walks on the history lane under its own scope');

    assert.equal(result.memories, 1, 'only the hit above the anchor is new');
    const ids = memoryRows().map((row) => row.source_id);
    assert.ok(ids.includes(`slack-${CHANNEL}-${ts(NOW_MS - 10 * DAY_MS)}`));
    assert.equal(
      ids.includes(`slack-${CHANNEL}-${ts(NOW_MS - 60 * DAY_MS)}`),
      false,
      'a hit OLDER than the newest stored row is below the watermark — the anchor is the stored row, not now-120d',
    );
  });

  it('floors the first walk at now-120d when the newest stored owner row is 400 days old', async () => {
    storeOwnerMemory({ ms: NOW_MS - 400 * DAY_MS });

    const starts = [];
    const mcp = makeFakeMcp(() => searchPage([
      selfHit(NOW_MS - 100 * DAY_MS, 'inside the backfill window'),
      selfHit(NOW_MS - 200 * DAY_MS, 'outside the backfill window'),
    ]));
    const result = await lanes.sentLane(makeCtx({ mcp, hooks: { onWalkStart: ({ row }) => starts.push(row) } }));

    assert.equal(starts[0].watermark_ts, ts(NOW_MS - 120 * DAY_MS));
    assert.equal(result.memories, 1);
    const ids = memoryRows().map((row) => row.source_id);
    assert.ok(ids.includes(`slack-${CHANNEL}-${ts(NOW_MS - 100 * DAY_MS)}`));
    assert.equal(ids.includes(`slack-${CHANNEL}-${ts(NOW_MS - 200 * DAY_MS)}`), false);
  });

  it('floors the first walk at now-120d on a brain that holds no owner message at all', async () => {
    const starts = [];
    const mcp = makeFakeMcp(() => searchPage([]));
    const result = await lanes.sentLane(makeCtx({ mcp, hooks: { onWalkStart: ({ row }) => starts.push(row) } }));

    assert.equal(result.memories, 0);
    assert.equal(starts[0].watermark_ts, ts(NOW_MS - 120 * DAY_MS), 'an empty brain still gets a bounded first window');
  });

  it('anchors on `message_sent` only — a newer inbound row does not drag the watermark forward', async () => {
    storeOwnerMemory({ ms: NOW_MS - 30 * DAY_MS });
    storeOwnerMemory({ ms: NOW_MS - 1 * DAY_MS, sourceId: 'slack-C0STORED-2.000000', type: 'message_received' });

    const starts = [];
    const mcp = makeFakeMcp(() => searchPage([]));
    await lanes.sentLane(makeCtx({ mcp, hooks: { onWalkStart: ({ row }) => starts.push(row) } }));
    assert.equal(starts[0].watermark_ts, ts(NOW_MS - 30 * DAY_MS));
  });

  it('is cut by MAX_PAGES_PER_WALK with partial page-limit, and the next run resumes from the saved cursor', async () => {
    const filler = () => searchPage([selfHit(NOW_MS - 5_000, 'page filler')], { nextCursor: 'FIXTURE-CURSOR-NEXT' });
    // The walk shares the SEARCH governor with mentions/DMs (18 tokens per minute), so
    // the injected clock moves on with each page: the page CAP, not the bucket, is what
    // ends this walk.
    const cursorsSeen = [];
    const mcp = makeFakeMcp((tool, args) => {
      cursorsSeen.push(args.cursor == null ? null : args.cursor);
      clock.t += 5_000;
      return filler();
    });

    const first = await lanes.sentLane(makeCtx({ mcp }));
    assert.equal(first.partial, 'page-limit');
    assert.equal(first.memories, 1, 'the same message on every page is written once (insertMemory dedupes)');
    assert.equal(cursorsSeen.length, 200, 'MAX_PAGES_PER_WALK pages, no more');
    assert.equal(cursorsSeen[0], null, 'page 1 starts at the top of the window');

    const opened = cursorRow();
    assert.equal(opened.in_progress_cursor, 'FIXTURE-CURSOR-NEXT', 'the page cursor is persisted');
    assert.ok(opened.window_latest_ts, 'the walk stays OPEN — a page cap must not move the watermark');

    clock.t += 60_000;
    const resumedSeen = [];
    const resumed = await lanes.sentLane(makeCtx({
      mcp: makeFakeMcp((tool, args) => {
        resumedSeen.push(args.cursor == null ? null : args.cursor);
        clock.t += 5_000;
        return filler();
      }),
    }));
    assert.equal(resumedSeen[0], 'FIXTURE-CURSOR-NEXT', 'the next run resumes exactly where the walk stopped');
    assert.equal(resumed.partial, 'page-limit');
    assert.equal(memoryRows().length, 1, 'the resumed window re-reads, but nothing is duplicated');
  });
});

// ── Gap walking ───────────────────────────────────────────────────

describe('slack sent lane: the next run drains the gap newest-first', () => {
  const GAP_FROM = NOW_MS - 30 * DAY_MS;
  const GAP_TO = NOW_MS - 6 * DAY_MS;
  const SLICE_FROM = GAP_TO - 7 * DAY_MS;

  /** A lane row whose last walk ended above its own floor — i.e. one real gap. */
  function openRowWithGap() {
    brain.beginSlackCursorWalk(TEAM, lanes.SENT_CURSOR_CHANNEL, 'history', {
      windowLatestTs: ts(NOW_MS),
      initialWatermarkTs: ts(GAP_FROM),
    });
    brain.commitSlackCursorWalk(TEAM, lanes.SENT_CURSOR_CHANNEL, 'history', { readDownTo: ts(GAP_TO) });
    return gapRows();
  }

  it('records the gap through the production commit path, then queries it as a 7-day slice', async () => {
    assert.deepEqual(openRowWithGap(), [{ from_ts: ts(GAP_FROM), to_ts: ts(GAP_TO), cursor: null }]);

    const queries = [];
    const inSlice = selfHit(SLICE_FROM + 60_000, 'inside the newest slice');
    const belowSlice = selfHit(GAP_FROM + 60_000, 'older than this slice');
    const mcp = makeFakeMcp((tool, args) => {
      queries.push(args.natural_language_query);
      return searchPage([inSlice, belowSlice], { nextCursor: null });
    });

    const result = await lanes.sentLane(makeCtx({ mcp }));

    // The gap slice is walked FIRST; the run then does its normal window walk, so the
    // date-modified query is the first call and the plain lane query is the second.
    const gapQueries = queries.filter((q) => q.includes(' after:'));
    assert.equal(gapQueries.length, 1, 'the slice took one page');
    assert.equal(queries[0], gapQueries[0], 'the gap is walked before the window');
    // The query carries BOTH date modifiers, one day wider than the slice on each
    // side (Slack's modifiers are day-granular; the exact ts filter below is what makes
    // the walk's claim precise).
    assert.match(
      gapQueries[0],
      new RegExp(`^from:<@${SELF}> after:\\d{4}-\\d{2}-\\d{2} before:\\d{4}-\\d{2}-\\d{2}$`),
      'the gap query is the lane query plus after:/before:',
    );
    const [, after, before] = /after:(\S+) before:(\S+)/.exec(gapQueries[0]);
    assert.equal(after, new Date(SLICE_FROM - DAY_MS).toISOString().slice(0, 10));
    assert.equal(before, new Date(GAP_TO + DAY_MS).toISOString().slice(0, 10));

    // Only the message INSIDE the exact slice range is written — the day-granular query
    // returned one that is outside it.
    assert.equal(result.memories, 1);
    const ids = memoryRows().map((row) => row.source_id);
    assert.ok(ids.includes(`slack-${CHANNEL}-${inSlice.ts}`));
    assert.equal(ids.includes(`slack-${CHANNEL}-${belowSlice.ts}`), false);

    // The slice is done, so the gap shrinks by exactly its span (nothing is left of the
    // newest 7 days) and the rest is still owed.
    assert.deepEqual(gapRows(), [{ from_ts: ts(GAP_FROM), to_ts: ts(SLICE_FROM), cursor: null }]);
  });

  it('removes the gap once its last slice is read', async () => {
    // A gap narrower than one slice: the first slice covers all of it.
    brain.beginSlackCursorWalk(TEAM, lanes.SENT_CURSOR_CHANNEL, 'history', {
      windowLatestTs: ts(NOW_MS),
      initialWatermarkTs: ts(GAP_FROM),
    });
    brain.commitSlackCursorWalk(TEAM, lanes.SENT_CURSOR_CHANNEL, 'history', { readDownTo: ts(GAP_FROM + 3 * DAY_MS) });
    assert.equal(gapRows().length, 1);

    const mcp = makeFakeMcp(() => searchPage([selfHit(GAP_FROM + DAY_MS, 'the only message in the gap')]));
    const result = await lanes.sentLane(makeCtx({ mcp }));

    assert.equal(result.memories, 1);
    assert.deepEqual(gapRows(), [], 'a drained gap is removed, not left as an empty range');
    assert.equal(gapRecordRaw(), '[]', 'and the record itself stays, so the repair never re-runs');
  });

  it('stores the slice cursor on the gap when the governor stops the walk, and resumes it', async () => {
    const ctx = () => makeCtx({
      mcp: makeFakeMcp((tool, args) => searchPage(
        [selfHit(GAP_TO - 1_000, 'slice page filler')],
        { nextCursor: args.cursor ? `FIXTURE-NEXT-${Number(args.cursor.split('-').pop()) + 1}` : 'FIXTURE-NEXT-1' },
      )),
      // The search bucket is 18/min and the injected clock does NOT advance, so the
      // governor — not the page cap — is what ends this walk.
    });
    assert.deepEqual(openRowWithGap(), [{ from_ts: ts(GAP_FROM), to_ts: ts(GAP_TO), cursor: null }]);

    const stopped = await lanes.sentLane(ctx());
    assert.equal(stopped.partial, 'budget-exhausted');
    const [held] = gapRows();
    assert.equal(held.from_ts, ts(GAP_FROM));
    assert.equal(held.to_ts, ts(GAP_TO), 'a budget stop shrinks nothing — the slice is not finished');
    assert.match(String(held.cursor), /^FIXTURE-NEXT-/, 'the in-progress slice cursor is on the gap entry');

    // A later run (bucket refilled) resumes the SAME slice from that cursor.
    clock.t = NOW_MS + 120_000;
    const seen = [];
    const mcp = makeFakeMcp((tool, args) => {
      seen.push(args.cursor == null ? null : args.cursor);
      // Ends the slice on the first page, so the run then does its normal window walk.
      return searchPage([selfHit(GAP_TO - 2_000, 'resumed slice page')], { nextCursor: null });
    });
    const resumed = await lanes.sentLane(makeCtx({ mcp }));
    assert.equal(seen[0], held.cursor, 'the resumed slice starts at the stored cursor');
    assert.equal(resumed.memories, 1);
    assert.deepEqual(gapRows(), [{ from_ts: ts(GAP_FROM), to_ts: ts(SLICE_FROM), cursor: null }]);
  });
});

// ── The one-time repair for pre-upgrade rows ──────────────────────

describe('slack sent lane: the pre-upgrade row is repaired exactly once', () => {
  const T1 = NOW_MS - 60 * DAY_MS; // newest owner row the sent lane did NOT write
  const T2 = NOW_MS - 20 * DAY_MS; // oldest row the sent lane DID write

  function preUpgradeRow() {
    brain.getDb().prepare(`
      INSERT INTO slack_cursors (team_id, channel_id, lane, watermark_ts, in_progress_cursor, window_latest_ts, updated_at_ms)
      VALUES (?, ?, ?, ?, NULL, NULL, ?)
    `).run(TEAM, lanes.SENT_CURSOR_CHANNEL, 'history', ts(NOW_MS), NOW_MS);
    assert.equal(gapRecordRaw(), null, 'a pre-upgrade row has no gap record at all');
  }

  it('derives [newest non-sent row, oldest sent row] from the corpus, and only once', async () => {
    storeOwnerMemory({ ms: T1, sourceId: 'slack-C0SYNC-1.000000' });
    brain.insertMemory({
      source: 'slack',
      source_id: 'slack-C0SENT-1.000000',
      memory_type: 'message_sent',
      direction: 'outbound',
      content: 'mine, written by the lane',
      timestamp: new Date(T2).toISOString(),
      metadata: JSON.stringify({ lane: 'sent' }),
    });
    preUpgradeRow();

    const ctx = makeCtx({ mcp: explosiveMcp() });
    await lanes.repairSentLaneGaps(ctx);
    assert.deepEqual(
      gapRows(),
      [{ from_ts: ts(T1), to_ts: ts(T2), cursor: null }],
      'the hole between the two corpora is the gap',
    );

    // The second pass is a no-op — the record is now present, so the repair stops.
    await lanes.repairSentLaneGaps(ctx);
    assert.deepEqual(gapRows(), [{ from_ts: ts(T1), to_ts: ts(T2), cursor: null }]);
  });

  it('caps the reconstructed gap at the same 120-day floor the first walk uses', async () => {
    storeOwnerMemory({ ms: NOW_MS - 300 * DAY_MS, sourceId: 'slack-C0SYNC-1.000000' });
    brain.insertMemory({
      source: 'slack',
      source_id: 'slack-C0SENT-1.000000',
      memory_type: 'message_sent',
      direction: 'outbound',
      content: 'mine',
      timestamp: new Date(NOW_MS - 10 * DAY_MS).toISOString(),
      metadata: JSON.stringify({ lane: 'sent' }),
    });
    preUpgradeRow();

    await lanes.repairSentLaneGaps(makeCtx({ mcp: explosiveMcp() }));
    assert.deepEqual(gapRows(), [{
      from_ts: ts(NOW_MS - lanes.SENT_BACKFILL_DAYS * DAY_MS),
      to_ts: ts(NOW_MS - 10 * DAY_MS),
      cursor: null,
    }]);
  });

  it('records an EMPTY gap (not none) when the corpus shows no hole, so it never re-runs', async () => {
    storeOwnerMemory({ ms: T2, sourceId: 'slack-C0SYNC-1.000000' }); // newer than any sent row ⇒ no hole
    preUpgradeRow();

    await lanes.repairSentLaneGaps(makeCtx({ mcp: explosiveMcp() }));
    assert.deepEqual(gapRows(), []);
    assert.equal(gapRecordRaw(), '[]', 'the record exists, so a later run sees a gap-checked row');
  });
});

// ── the shared writer's defaults ────────────────────────────────────────

describe('writeHistoryMemory: the history lane\'s behaviour is unchanged', () => {
  it('keeps lane history by default and still writes a non-self row as message_received', async () => {
    const raw = { ts: ts(NOW_MS - 1_000), user: OTHER, text: 'they said that', channel: { id: CHANNEL } };
    const written = await lanes.writeHistoryMemory(makeCtx(), raw, { channelId: CHANNEL });
    assert.equal(written.added, true);

    const row = brain.getDb().prepare("SELECT * FROM memories WHERE source_id = ?").get(`slack-${CHANNEL}-${raw.ts}`);
    assert.equal(row.memory_type, 'message_received');
    assert.equal(row.direction, 'inbound');
    assert.equal(JSON.parse(row.metadata).lane, 'history', 'the default label is still history');
  });

  it('refuses a result with no channel instead of storing slack-null-<ts>', async () => {
    const result = await lanes.writeHistoryMemory(
      makeCtx(),
      { ts: ts(NOW_MS - 2_000), user: SELF, text: 'orphan hit' },
      { channelId: null, lane: 'sent' },
    );
    assert.equal(result.added, false);
    assert.equal(
      brain.getDb().prepare("SELECT COUNT(*) AS n FROM memories WHERE source_id LIKE 'slack-null-%'").get().n,
      0,
    );
    assert.equal(memoryRows().length, 0);
  });

  it('the sent label never writes a non-self author', async () => {
    const result = await lanes.writeHistoryMemory(
      makeCtx(),
      { ts: ts(NOW_MS - 3_000), user: OTHER, text: 'not mine' },
      { channelId: CHANNEL, lane: 'sent' },
    );
    assert.equal(result.added, false);
    assert.equal(memoryRows().length, 0);
  });
});

// ─────────────────────── Config key and kill switch ──────────────────────

describe('slack sent lane: the config key and the kill switch', () => {
  it('parseConfig defaults sent_lane to true and honours an explicit false', () => {
    assert.equal(run.DEFAULT_CONFIG.sent_lane, true);
    assert.equal(run.parseConfig({ config_json: '{}' }).sent_lane, true, 'a row seeded before the key existed still runs the lane');
    assert.equal(run.parseConfig({ config_json: JSON.stringify({ sent_lane: false }) }).sent_lane, false);
    assert.equal(run.parseConfig({ config: { sent_lane: false } }).sent_lane, false);
  });

  it('a config without the key runs the lane (and reports it in resultText)', async () => {
    const mcp = makeFakeMcp((tool, args) => {
      assert.equal(tool, SEARCH_TOOL);
      assert.equal(args.natural_language_query, `from:<@${SELF}>`);
      return searchPage([selfHit(NOW_MS - 4_000, 'hello from me')]);
    });
    const result = await run.runSlackInbound(inboundJob(SENT_ONLY), {}, makeRunDeps({ mcp }));

    assert.equal(mcp.calls.length, 1);
    assert.match(result.resultText, /sent: 1 memories/);
    assert.equal(cursorRow().watermark_ts, ts(NOW_MS));
    assert.equal(memoryRows().length, 1, 'the run writes the owner memory like the history lane does');
  });

  it('{"sent_lane": false} skips the lane entirely', async () => {
    const mcp = explosiveMcp();
    const result = await run.runSlackInbound(inboundJob({ ...SENT_ONLY, sent_lane: false }), {}, makeRunDeps({ mcp }));

    assert.equal(mcp.calls.length, 0);
    assert.equal(cursorRow(), undefined, 'no cursor row is opened either');
    assert.match(result.resultText, /sent: 0 memories/);
  });

  it('MEMDA_SLACK_SENT_LANE=0 skips the lane even when the row enables it', async () => {
    process.env.MEMDA_SLACK_SENT_LANE = '0';
    try {
      const mcp = explosiveMcp();
      const result = await run.runSlackInbound(inboundJob(SENT_ONLY), {}, makeRunDeps({ mcp }));
      assert.equal(mcp.calls.length, 0);
      assert.equal(cursorRow(), undefined);
      assert.match(result.resultText, /sent: 0 memories/);
    } finally {
      delete process.env.MEMDA_SLACK_SENT_LANE;
    }
  });

  it('a run whose only enabled lane is sent and which fails reports the lane error', async () => {
    const mcp = makeFakeMcp(() => { throw new Error('MCP error: "team_access_not_granted"'); });
    await assert.rejects(
      () => run.runSlackInbound(inboundJob(SENT_ONLY), {}, makeRunDeps({ mcp })),
      (err) => {
        assert.equal(err.slackError, 'team_access_not_granted', 'the sanitized Slack error is the run failure');
        return true;
      },
    );
  });
});

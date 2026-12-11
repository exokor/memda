'use strict';

// The Slack inbound rate governor.
//
// A fake 429 with `Retry-After: 7` blocks the class for >= 7 s on an
//         INJECTED clock, the lane yields, the run still returns normally with
//         `partial:` in resultText, and its `job_runs` row is `succeeded`
//         (driven through jobs/job-runner.js's real builtin dispatch).
//
// The unit half pins the two buckets (search 18/min, history 40/min), the
// refill curve, and the "a 429 only ever moves the block later" rule.
//
// The dms lane moved onto the search walk, so the 429 in the
// fixtures is raised on the DM-scoped search call and blocks the SEARCH class
// — which both search lanes spend. That is asserted, not worked around: the run
// still succeeds, and the mentions lane has already delivered by then.
//
// Fixture ids only (T0FIXTURE / U0FIXTURE / C0FIXTURE / D0FIXTURE) and a FAKE
// token; the real token file is never read and no test calls the Slack API.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { runJob } = require('../jobs/job-runner');
const governor = require('../slack/inbound/governor');

const TEAM = 'T0FIXTURE';
const SELF = 'U0FIXTURE';
const OTHER = 'U1FIXTURE';
const DM = 'D0FIXTURE';
const TOKEN = 'xoxp-' + 'FIXTURE-SECRET';
const NOW_MS = 1_800_000_000_000;
const TS_A = '1799999000.000001';

const SEARCH_TOOL = 'slack_search_public_and_private';
// The dms lane is a SEARCH walk scoped with `filters: 'is:dm'`, so this file
// tells the two search lanes apart by that argument (and nothing uses a list tool).
const DM_FILTER = 'is:dm';

let tempDir = null;
const clock = { t: NOW_MS };

/** A fake Slack MCP client: routes by TOOL name, records calls, never touches the network. */
function makeFakeMcp(routes) {
  const calls = [];
  const mcp = async (tool, args = {}) => {
    calls.push({ tool, args });
    const route = routes[tool];
    if (typeof route === 'function') return route(args, calls.length);
    if (route === undefined) throw new Error(`unstubbed Slack MCP tool: ${tool}`);
    return route;
  };
  mcp.calls = calls;
  return mcp;
}

// Synthesized MCP fixtures: the measured markdown shapes, fake ids/text.
const mcpText = (text) => ({ content: [{ type: 'text', text }] });

function searchPage(matches) {
  const blocks = matches.map((m, i) => [
    `### Result ${i + 1} of ${matches.length}`,
    `Channel: ${m.channel.name} (ID: ${m.channel.id})`,
    `From: Fixture Person <fixture@example.com> (ID: ${m.user}) `,
    'Time: 2026-10-18 09:59:59 PDT',
    `Message_ts: ${m.ts}`,
    `Permalink: [link](https://fixture.slack.com/archives/${m.channel.id}/p${String(m.ts).replace('.', '')})`,
    'Text: ',
    m.text,
    '',
    '---',
    '',
  ].join('\n'));
  return mcpText(JSON.stringify({
    results: `# Search Results for: \n\n## Messages (${matches.length} results)\n\n${blocks.join('\n')}`,
    pagination_info: 'No more results are available for this search.',
  }));
}

function readChannelPage(messages, { channelId = DM } = {}) {
  const blocks = messages.map((m) => [
    `=== Message from Fixture Person <fixture@example.com> (${m.user}) at 2026-10-18 09:59:59 PDT === `,
    `Message TS: ${m.ts}`,
    m.text,
    '',
  ].join('\n'));
  return mcpText(JSON.stringify({
    messages: `Channel: direct message (${channelId})\n\n${blocks.join('\n')}`,
    pagination_info: 'No more messages are available.',
  }));
}

/**
 * The MCP client's rate-limit refusal. `tools/slack-mcp.js` waits out a 429
 * once internally and rethrows the second one as a plain Error; the retry hint is
 * carried on the error here exactly like the Web API path's `retryAfterMs`, which is
 * what `run.normalizeMcpError` preserves for the lanes' own governor.
 */
function rateLimited(retryAfterMs) {
  return () => {
    throw Object.assign(new Error('Slack MCP error (429): {"ok":false,"error":"ratelimited"}'), { retryAfterMs });
  };
}

/** How many DM-scoped search calls the fake client has served. */
const dmSearchCalls = (mcp) => mcp.calls
  .filter((call) => call.tool === SEARCH_TOOL && call.args && call.args.filters === DM_FILTER)
  .length;

function makeDeps(overrides = {}) {
  return {
    token: TOKEN,
    resolveToken: () => TOKEN,
    loadToken: () => ({ access_token: TOKEN, user_id: SELF, team_id: TEAM }),
    ensureValidToken: async () => true,
    resolveTeamId: async () => TEAM,
    read: (method, args = []) => brain[method](...args),
    write: (method, args = []) => brain[method](...args),
    now: () => clock.t,
    // `DEFAULT_CONFIG.auto_draft` is true, so every run below reaches the
    // draft drain. This test is about the governor, never about a draft, so the
    // chat turn is a stub that politely declines to answer ('' ⇒ no door call, no
    // send, no approval) — a real chat engine must never be reached from a test.
    chat: async () => ({ reply: '' }),
    ...overrides,
  };
}

const access = {
  read: (method, args = []) => brain[method](...args),
  write: (method, args = []) => brain[method](...args),
};

// The seeded job's shape, created through the real store so the runner's
// own `timeout_ms` / `delivery` / `requires_connection` handling is exercised.
function createInboundJob(config) {
  return brain.createJob({
    name: 'Slack inbound',
    action_kind: 'builtin',
    action_ref: 'slack.inbound',
    config,
    trigger_kind: 'interval',
    trigger_spec: 'every 1m',
    delivery: 'silent',
    requires_connection: 'slack',
    source: 'system',
    timeout_ms: 55000,
  }, { now: () => clock.t });
}

// One match, no further page (so the walk commits). The `mentions` half answers it;
// the `dms` half is where these tests put the rate limit (same tool, scoped by
// `filters: 'is:dm'`).
const MENTION_MATCH = { ts: TS_A, channel: { id: DM, name: 'direct message' }, user: OTHER, text: 'ping' };
const MENTION_ROUTES = {
  [SEARCH_TOOL]: (args) => (args && args.filters === DM_FILTER ? rateLimited(7000)() : searchPage([MENTION_MATCH])),
};

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-governor-'));
  cloneDb(tempDir);
  // Clone detection can start a brain in observer mode; `claimChannelMessageEvent`
  // then refuses every claim, which is not what these tests exercise.
  brain.configureResponderMode('active');
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: closeDb on an already-closed handle must not fail teardown */ }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

beforeEach(() => {
  clock.t = NOW_MS;
  brain.getDb().exec('DELETE FROM job_runs');
  brain.getDb().exec('DELETE FROM jobs');
  brain.getDb().exec('DELETE FROM inbox_items');
  brain.getDb().exec('DELETE FROM channel_message_events');
  brain.getDb().exec('DELETE FROM slack_threads');
  brain.getDb().exec('DELETE FROM slack_cursors');
  brain.getDb().exec('DELETE FROM connections');
  governor.resetDefaultGovernorForTests();
});

describe('slack inbound governor unit', () => {
  it('exposes the two classes and their per-minute capacities', () => {
    assert.deepEqual(governor.CLASS_LIMITS, { search: 18, history: 40 });
    assert.equal(governor.WINDOW_MS, 60000);
    const gov = governor.createGovernor({ now: () => clock.t });
    assert.equal(gov.capacity('search'), 18);
    assert.equal(gov.capacity('history'), 40);
    assert.throws(() => gov.peek('nope'), /unknown governor class/);
  });

  it('spends tokens, reports exhaustion with a wait, and refills linearly', () => {
    const gov = governor.createGovernor({ now: () => clock.t });
    for (let i = 0; i < 18; i += 1) assert.equal(gov.tryAcquire('search').ok, true, `token ${i + 1}`);
    assert.equal(gov.remaining('search'), 0);
    const spent = gov.tryAcquire('search');
    assert.equal(spent.ok, false);
    assert.equal(spent.reason, 'exhausted');
    assert.ok(spent.retryAfterMs > 0 && spent.retryAfterMs <= 60000);

    // Half a window refills half the bucket (9 tokens at 18/min).
    clock.t = NOW_MS + 30000;
    assert.equal(gov.remaining('search'), 9);
    // A full window restores the cap, never more.
    clock.t = NOW_MS + 60000;
    assert.equal(gov.remaining('search'), 18);
    assert.equal(gov.remaining('history'), 40);
  });

  it('a 429 blocks the class until now + Retry-After and only ever moves the block later', () => {
    const gov = governor.createGovernor({ now: () => clock.t });
    assert.equal(gov.noteRateLimit('history', 7000), 7000);
    let peek = gov.peek('history');
    assert.equal(peek.ok, false);
    assert.equal(peek.reason, 'blocked');
    assert.equal(peek.retryAfterMs, 7000);
    assert.equal(gov.snapshot().history.blockedUntilMs, NOW_MS + 7000);

    // A shorter advertisement cannot shorten the block.
    assert.equal(gov.noteRateLimit('history', 1000), 7000);
    assert.equal(gov.peek('history').retryAfterMs, 7000);
    // A longer one extends it.
    assert.equal(gov.noteRateLimit('history', 9000), 9000);

    clock.t = NOW_MS + 8999;
    assert.equal(gov.peek('history').ok, false);
    clock.t = NOW_MS + 9000;
    assert.equal(gov.peek('history').ok, true);
    assert.equal(gov.peek('history').retryAfterMs, 0);

    // The block is per class: search is untouched by a history 429.
    assert.equal(gov.peek('search').ok, true);
    // A malformed Retry-After degrades to "block for zero extra ms", never NaN.
    gov.noteRateLimit('search', 'not-a-number');
    assert.equal(gov.peek('search').ok, true);
  });

  it('renders the partial reason phrase the run text uses', () => {
    assert.equal(governor.rateLimitedReason(7000), 'rate-limited 7s');
    assert.equal(governor.rateLimitedReason(6500), 'rate-limited 7s');
    assert.equal(governor.rateLimitedReason(0), 'rate-limited 1s');
    assert.equal(governor.rateLimitedReason(undefined), 'rate-limited 1s');
  });

  it('the process-wide governor is one instance, and the test reset clears it', () => {
    const first = governor.getDefaultGovernor();
    assert.equal(governor.getDefaultGovernor(), first);
    governor.resetDefaultGovernorForTests();
    assert.notEqual(governor.getDefaultGovernor(), first);
    governor.resetDefaultGovernorForTests();
  });
});

describe('slack.inbound 429 → partial run', () => {
  it('blocks the class for Retry-After on the injected clock, yields the lane, and still succeeds', async () => {
    const job = createInboundJob({ mention_lane: true, dm_lane: true, history_channels: [] });
    // The dms walk is the rate-limited one, and it spends the SEARCH class (the
    // mentions walk already took its own token and delivered).
    const mcp = makeFakeMcp(MENTION_ROUTES);
    const gov = governor.createGovernor({ now: () => clock.t });

    const result = await runJob(job, {
      now: () => clock.t,
      access,
      deps: makeDeps({ mcp, governor: gov }),
    });

    // The run row is `succeeded` — a rate limit is not a failure.
    assert.equal(result.status, 'succeeded');
    const row = brain.getDb().prepare('SELECT * FROM job_runs WHERE id = ?').get(result.run.id);
    assert.equal(row.status, 'succeeded');
    assert.equal(
      row.result_text,
      'mentions: 1 new, dms: 0 new, sent: 0 memories, history: 0 memories, drafts: 0; partial: dms rate-limited 7s, sent rate-limited 7s',
    );

    // The class is blocked for the full Retry-After, measured on the INJECTED clock.
    const blocked = gov.peek('search');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'blocked');
    assert.equal(blocked.retryAfterMs, 7000);
    assert.equal(gov.snapshot().search.blockedUntilMs, NOW_MS + 7000);
    clock.t = NOW_MS + 6999;
    assert.equal(gov.peek('search').ok, false, 'still blocked one ms before Retry-After elapses');
    clock.t = NOW_MS + 7000;
    assert.equal(gov.peek('search').ok, true, 'unblocked once Retry-After has elapsed');

    // The walk stayed open, so the next run resumes it rather than losing the page.
    const cursor = brain.getDb()
      .prepare('SELECT * FROM slack_cursors WHERE team_id = ? AND channel_id = ? AND lane = ?')
      .get(TEAM, '*', 'dms');
    assert.ok(cursor.window_latest_ts, 'the dms walk is still open');
    assert.equal(cursor.in_progress_cursor, null);

    // The mentions lane already delivered before the DM lane hit the wall.
    const items = brain.getDb().prepare("SELECT * FROM inbox_items WHERE kind = 'slack_message'").all();
    assert.equal(items.length, 1);
    assert.equal(JSON.parse(items[0].payload_json).lane, 'mentions');
  });

  it('the block survives into the next run, which yields without spending another Slack call', async () => {
    const job = createInboundJob({ mention_lane: true, dm_lane: true, history_channels: [] });
    const mcp = makeFakeMcp(MENTION_ROUTES);
    const gov = governor.createGovernor({ now: () => clock.t });
    const deps = makeDeps({ mcp, governor: gov });

    const first = await runJob(job, { now: () => clock.t, access, deps });
    assert.equal(first.status, 'succeeded');
    const dmCallsAfterFirst = dmSearchCalls(mcp);
    assert.equal(dmCallsAfterFirst, 1, 'the dms walk made its one refused search call');

    // One second later the class is still blocked (module-memory buckets).
    clock.t = NOW_MS + 1000;
    const second = await runJob(job, { now: () => clock.t, access, deps });
    assert.equal(second.status, 'succeeded');
    // The block is CLASS-wide, so the mentions walk yields too — both lanes report it.
    assert.match(second.run.result_text, /partial: mentions rate-limited [67]s/);
    assert.match(second.run.result_text, /dms rate-limited [67]s/);
    assert.equal(
      dmSearchCalls(mcp),
      dmCallsAfterFirst,
      'a blocked class must not be called again inside the block window',
    );
    assert.equal(
      brain.getDb().prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'slack_message'").get().n,
      1,
      'the rerun neither duplicates the mention nor invents a DM item',
    );
  });

  it('uses the process-wide governor when no governor is injected', async () => {    const job = createInboundJob({ mention_lane: true, dm_lane: false, history_channels: [] });
    const mcp = makeFakeMcp({ [SEARCH_TOOL]: rateLimited(7000) });
    const result = await runJob(job, { now: () => clock.t, access, deps: makeDeps({ mcp }) });

    assert.equal(result.status, 'succeeded', 'a governor-blocked run is a succeeded run, not a failure');
    assert.match(result.run.result_text, /partial: mentions rate-limited 7s/);
    const shared = governor.getDefaultGovernor();
    assert.equal(shared.peek('search').ok, false);
    assert.equal(shared.snapshot().search.blockedUntilMs, NOW_MS + 7000);
  });

  // A walk that stops because the BUDGET ran out has not skipped anything
  // — it simply has not finished — so it must leave no gap behind (it stays open, and
  // the next run resumes it). Only a chain that ends EARLY, while the search index is
  // still above the walk's floor, records a gap.
  it('a budget-exhausted search walk stays open and records no gap', async () => {
    const job = createInboundJob({ mention_lane: true, dm_lane: false, history_channels: [], sent_lane: false });
    const mcp = makeFakeMcp({ [SEARCH_TOOL]: () => searchPage([MENTION_MATCH]) });
    const gov = governor.createGovernor({ now: () => clock.t });
    // Spend the whole search bucket first, so the walk yields on its first page.
    for (let i = 0; i < 18; i += 1) assert.equal(gov.tryAcquire('search').ok, true);

    const result = await runJob(job, { now: () => clock.t, access, deps: makeDeps({ mcp, governor: gov }) });

    assert.equal(result.status, 'succeeded');
    assert.match(result.run.result_text, /partial: mentions budget-exhausted/);
    assert.equal(mcp.calls.length, 0, 'a budget-exhausted walk makes no Slack call at all');
    const cursor = brain.getDb()
      .prepare('SELECT * FROM slack_cursors WHERE team_id = ? AND channel_id = ? AND lane = ?')
      .get(TEAM, '*', 'mentions');
    assert.ok(cursor.window_latest_ts, 'the walk stays open for the next run');
    assert.deepEqual(brain.listGaps(TEAM, '*', 'mentions'), [], 'and claims nothing as unread');
  });
});

describe('slack.inbound transport outage → partial run, never a failure', () => {
  // A no-HTTP-response error (fetch failure, the MCP client's own 20 s timeout) is
  // tagged `transport: true` by run.normalizeMcpError. A 60 s job auto-disables
  // after 10 consecutive failures, so an offline laptop must yield the run as
  // partial (connection degraded), not fail it.
  it('a transport error succeeds as partial, skips later lanes and reports slack degraded', async () => {
    const job = createInboundJob({ mention_lane: true, dm_lane: true, history_channels: [] });
    const mcp = makeFakeMcp({
      [SEARCH_TOOL]: () => { throw Object.assign(new Error('fetch failed'), { transport: true }); },
    });
    const result = await runJob(job, {
      now: () => clock.t,
      access,
      deps: makeDeps({ mcp, governor: governor.createGovernor({ now: () => clock.t }) }),
    });
    assert.equal(result.status, 'succeeded');
    const row = brain.getDb().prepare('SELECT * FROM job_runs WHERE id = ?').get(result.run.id);
    assert.match(row.result_text, /partial: mentions network unavailable$/);
    assert.deepEqual(mcp.calls.map((c) => c.tool), [SEARCH_TOOL], 'the DM lane is skipped once the network is down');
    const conn = brain.getDb().prepare("SELECT state, last_error FROM connections WHERE kind = 'slack'").get();
    assert.equal(conn.state, 'degraded');
    assert.equal(conn.last_error, 'network_unavailable');
    const jobRow = brain.getDb().prepare('SELECT consecutive_failures FROM jobs WHERE id = ?').get(job.id);
    assert.equal(jobRow.consecutive_failures, 0);
  });
});

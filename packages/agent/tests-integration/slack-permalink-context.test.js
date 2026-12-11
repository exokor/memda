'use strict';

// The Slack permalink read returns the anchor's NEIGHBORHOOD — thread + channel window —
// with the coverage envelope. The failure mode is replayed here:
// the follow-ups were ordinary channel messages with no thread_ts, so a thread-only read
// never saw them.
//
// Synthetic ids, ts values and text only — no real Slack data, no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const { readSlackPermalinkContext, resetUserNameCacheForTests } = require('../lib/slack-context');

const CHANNEL = 'C0SYNTH001';
const ANCHOR_TS = '1782003051.755479';
const ROOT_TS = '1782003050.000001';
const WORKSPACE = 'synthetic';

function permalink(ts, { threadTs } = {}) {
  const p = String(ts).replace('.', '');
  const query = threadTs ? `?thread_ts=${threadTs}&cid=${CHANNEL}` : '';
  return `https://${WORKSPACE}.slack.com/archives/${CHANNEL}/p${p}${query}`;
}

function msg(ts, text, user, extra = {}) {
  return { ts, text, user, ...extra };
}

/** A channel ts `offset` seconds after `base`. */
function at(base, offset) {
  return `${Number(base.split('.')[0]) + offset}.${base.split('.')[1]}`;
}

/**
 * The measured Slack transport:
 *   - `latest` (or latest+oldest) → the NEWEST messages in range, newest-first;
 *   - `oldest` alone             → the messages CLOSEST to oldest, newest-first;
 *   - `has_more`                 → the page was cut by `limit`.
 * `firstAfterLimit` truncates ONLY the first after-window page (oldest === the anchor),
 * to replay the "2 later messages with has_more: true" shape.
 */
function fakeSlack({ messages = [], users = {}, threads = {}, firstAfterLimit = null, failMethods = [] } = {}) {
  const calls = [];
  // GET methods arrive as query strings, so `inclusive` is the string 'true'/'false'.
  const inclusive = (params) => params.inclusive === true || params.inclusive === 'true';
  const respond = (method, params) => {
    if (method === 'users.info') {
      const user = users[params.user];
      return user ? { ok: true, user } : { ok: false, error: 'user_not_found' };
    }
    if (method === 'conversations.history') {
      const limit = Math.max(0, Number(params.limit) || 0);
      if (params.latest != null) {
        const matching = messages
          .filter((m) => (inclusive(params) ? Number(m.ts) <= Number(params.latest) : Number(m.ts) < Number(params.latest)))
          .sort((a, b) => Number(b.ts) - Number(a.ts));
        const page = matching.slice(0, limit);
        return { ok: true, messages: page, has_more: matching.length > page.length };
      }
      const ascending = messages
        .filter((m) => Number(m.ts) > Number(params.oldest))
        .sort((a, b) => Number(a.ts) - Number(b.ts));
      const effective = firstAfterLimit != null && params.oldest === ANCHOR_TS
        ? Math.min(limit, firstAfterLimit)
        : limit;
      const page = ascending.slice(0, effective);
      return { ok: true, messages: [...page].reverse(), has_more: ascending.length > page.length };
    }
    if (method === 'conversations.replies') {
      const thread = threads[params.ts] || [];
      const limit = Math.max(0, Number(params.limit) || 0);
      const page = thread.slice(0, limit);
      return { ok: true, messages: page, has_more: thread.length > page.length };
    }
    return { ok: false, error: 'not_stubbed' };
  };
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = parsed.pathname.replace('/api/', '');
    const params = init.body
      ? JSON.parse(init.body)
      : Object.fromEntries(parsed.searchParams.entries());
    calls.push({ method, params });
    const failure = failMethods.find((f) => f.method === method && (!f.when || f.when(params)));
    const payload = failure ? { ok: false, error: failure.error || 'synthetic_error' } : respond(method, params);
    return { status: 200, headers: { get: () => null }, json: async () => payload };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function run(url, overrides = {}, fetchImpl, extraOpts = {}) {
  resetUserNameCacheForTests();
  return readSlackPermalinkContext(url, overrides, { token: 'xoxp-' + 'synthetic-permalink', fetchImpl, ...extraOpts });
}

// The incident replay — the anchor has no thread; the follow-ups are plain channel
// messages. They must come back in `after`, oldest-first, and the read is complete.
test('a permalink with no thread returns the later channel messages oldest-first', async () => {
  const anchor = msg(ANCHOR_TS, 'anchor: can the person who replied use this from npm?', 'U-ASKER');
  const later = [
    msg(at(ANCHOR_TS, 1), 'follow-up 1', 'U-REPLIER'),
    msg(at(ANCHOR_TS, 2), 'follow-up 2', 'U-OTHER'),
    msg(at(ANCHOR_TS, 3), 'follow-up 3', 'U-REPLIER'),
    msg(at(ANCHOR_TS, 4), 'follow-up 4', 'U-OTHER'),
    msg(at(ANCHOR_TS, 5), 'follow-up 5', 'U-REPLIER'),
    msg(at(ANCHOR_TS, 6), 'follow-up 6', 'U-OTHER'),
    msg(at(ANCHOR_TS, 7), 'follow-up 7', 'U-REPLIER'),
    msg(at(ANCHOR_TS, 8), 'follow-up 8', 'U-OTHER'),
    msg(at(ANCHOR_TS, 9), 'follow-up 9', 'U-REPLIER'),
    msg(at(ANCHOR_TS, 10), 'follow-up 10', 'U-OTHER'),
  ];
  const fetchImpl = fakeSlack({
    messages: [anchor, ...later],
    users: {
      'U-ASKER': { id: 'U-ASKER', profile: { display_name: 'Synthetic Asker' } },
      'U-REPLIER': { id: 'U-REPLIER', profile: { real_name: 'Synthetic Replier' } },
      'U-OTHER': { id: 'U-OTHER', name: 'synthetic-other' },
    },
  });

  const result = await run(permalink(ANCHOR_TS), {}, fetchImpl);

  assert.equal(result.error, undefined);
  assert.equal(result.channel, CHANNEL);
  assert.equal(result.ts, ANCHOR_TS);
  // the anchor keeps exactly today's single-message shape — no channelId, no user_name
  assert.deepEqual(result.messages, [anchor]);
  assert.deepEqual(result.before, []);
  assert.deepEqual(result.after.map((m) => m.ts), later.map((m) => m.ts));
  assert.deepEqual(result.thread, []);
  assert.deepEqual(result.after.map((m) => m.user_name), [
    'Synthetic Replier', 'synthetic-other', 'Synthetic Replier', 'synthetic-other',
    'Synthetic Replier', 'synthetic-other', 'Synthetic Replier', 'synthetic-other',
    'Synthetic Replier', 'synthetic-other',
  ]);
  assert.deepEqual(result.coverage, {
    anchor: { kind: 'slack_message', id: `${CHANNEL}:${ANCHOR_TS}`, url: permalink(ANCHOR_TS) },
    shape: 'composite',
    fetched: { count: 11, first: ANCHOR_TS, last: at(ANCHOR_TS, 10) },
    complete: true,
    gaps: [],
  });
  // one history call for the anchor+before window, one for the after window, no replies call
  assert.deepEqual(fetchImpl.calls.map((call) => call.method), [
    'conversations.history',
    'conversations.history',
    'users.info',
    'users.info',
    'users.info',
  ]);
});

// Truncated: the transport cut the after window at 2 with has_more: true — the
// more_after gap's `next` call (run verbatim) returns the remaining 8.
test('a truncated after window yields a more_after gap whose next call returns the rest', async () => {
  const anchor = msg(ANCHOR_TS, 'anchor', 'U-ASKER');
  const later = Array.from({ length: 10 }, (_, index) => msg(at(ANCHOR_TS, index + 1), `later ${index + 1}`, 'U-ASKER'));
  const fetchImpl = fakeSlack({
    messages: [anchor, ...later],
    users: { 'U-ASKER': { id: 'U-ASKER', profile: { display_name: 'Synthetic Asker' } } },
    firstAfterLimit: 2,
  });

  const truncated = await run(permalink(ANCHOR_TS), {}, fetchImpl);

  assert.equal(truncated.after.length, 2);
  assert.equal(truncated.coverage.complete, false);
  const gap = truncated.coverage.gaps.find((entry) => entry.code === 'more_after');
  assert.ok(gap, 'a truncated page must not report completeness');
  assert.deepEqual(gap.next, {
    tool: 'memda_slack_read_permalink',
    args: { url: permalink(ANCHOR_TS), before: 0, after: 100, after_ts: later[1].ts },
  });

  const rest = await readSlackPermalinkContext(gap.next.args.url, gap.next.args, { token: 'xoxp-' + 'synthetic-permalink', fetchImpl });
  assert.deepEqual(rest.after.map((m) => m.ts), later.slice(2).map((m) => m.ts));
  assert.equal(rest.coverage.complete, true);
});

// Thread reply permalink: the anchor is a reply, so the window is around the ROOT
// and the anchor itself comes from conversations.replies.
test('a thread-reply permalink returns the anchor from the thread and the window around the root', async () => {
  const root = msg(ROOT_TS, 'root', 'U-ROOT');
  const anchorReply = msg(ANCHOR_TS, 'the reply the permalink points at', 'U-REPLIER', { thread_ts: ROOT_TS });
  const reply2 = msg(at(ROOT_TS, 20), 'second reply', 'U-OTHER', { thread_ts: ROOT_TS });
  const earlier = [msg(at(ROOT_TS, -2), 'before 1', 'U-ROOT'), msg(at(ROOT_TS, -1), 'before 2', 'U-ROOT')];
  const fetchImpl = fakeSlack({
    messages: [...earlier, root, anchorReply, reply2],
    threads: { [ROOT_TS]: [root, anchorReply, reply2] },
    users: {
      'U-ROOT': { id: 'U-ROOT', profile: { display_name: 'Synthetic Root' } },
      'U-REPLIER': { id: 'U-REPLIER', profile: { display_name: 'Synthetic Replier' } },
      'U-OTHER': { id: 'U-OTHER', profile: { display_name: 'Synthetic Other' } },
    },
  });

  const result = await run(permalink(ANCHOR_TS, { threadTs: ROOT_TS }), {}, fetchImpl);

  assert.equal(result.ts, ANCHOR_TS);
  assert.equal(result.threadTs, ROOT_TS);
  assert.deepEqual(result.messages, [anchorReply]);
  assert.deepEqual(result.before.map((m) => m.ts), earlier.map((m) => m.ts));
  // thread excludes the root but keeps every reply, the anchor's included
  assert.deepEqual(result.thread.map((m) => m.ts), [ANCHOR_TS, reply2.ts]);
  assert.deepEqual(result.after.map((m) => m.ts), [ANCHOR_TS, reply2.ts]);
  assert.equal(result.coverage.complete, true);
  assert.equal(fetchImpl.calls.some((call) => call.method === 'conversations.replies'), true);
});

// Nothing more than 24 h after the anchor is read; the gap says so with next: null.
test('messages more than 24 h after the anchor are dropped and reported as a non-actionable gap', async () => {
  const anchor = msg(ANCHOR_TS, 'anchor', 'U-ASKER');
  const soon = msg(at(ANCHOR_TS, 3600), 'an hour later', 'U-ASKER');
  const late = msg(at(ANCHOR_TS, 25 * 3600), 'a day and an hour later', 'U-ASKER');
  const fetchImpl = fakeSlack({
    messages: [anchor, soon, late],
    users: { 'U-ASKER': { id: 'U-ASKER', profile: { display_name: 'Synthetic Asker' } } },
  });

  const result = await run(permalink(ANCHOR_TS), {}, fetchImpl);

  assert.deepEqual(result.after.map((m) => m.ts), [soon.ts]);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.coverage.gaps, [{
    code: 'more_after',
    detail: 'messages more than 24 h after the anchor were not read',
    next: null,
  }]);
});

// A failed users.info never fails the read — the context is still returned.
test('unresolvable users produce a names_unresolved gap and the read still succeeds', async () => {
  const anchor = msg(ANCHOR_TS, 'anchor', 'U-ASKER');
  const later = [msg(at(ANCHOR_TS, 1), 'follow-up', 'U-GHOST')];
  const fetchImpl = fakeSlack({ messages: [anchor, ...later] }); // no users map -> users.info errors

  const result = await run(permalink(ANCHOR_TS), {}, fetchImpl);

  assert.equal(result.error, undefined);
  assert.deepEqual(result.messages, [anchor]);
  assert.equal(result.after.length, 1);
  assert.equal(result.after[0].user_name, undefined);
  assert.deepEqual(result.coverage.gaps, [{
    code: 'names_unresolved',
    detail: 'one or more user ids could not be resolved to display names',
    next: null,
  }]);
});

// A failed after window is a PARTIAL failure — the anchor and the gap come back.
test('a failed after-window call yields source_unavailable and still returns the anchor', async () => {
  const anchor = msg(ANCHOR_TS, 'anchor', 'U-ASKER');
  const fetchImpl = fakeSlack({
    messages: [anchor],
    users: { 'U-ASKER': { id: 'U-ASKER', profile: { display_name: 'Synthetic Asker' } } },
    failMethods: [{ method: 'conversations.history', when: (params) => params.oldest != null }],
  });

  const result = await run(permalink(ANCHOR_TS), {}, fetchImpl);

  assert.equal(result.error, undefined);
  assert.deepEqual(result.messages, [anchor]);
  assert.equal(result.coverage.complete, false);
  const gap = result.coverage.gaps.find((entry) => entry.code === 'source_unavailable');
  assert.ok(gap, 'the failed window must be visible in coverage');
  assert.equal(gap.next.tool, 'memda_slack_read_permalink');
  assert.deepEqual(gap.next.args, { url: permalink(ANCHOR_TS), before: 5, after: 20 });
  assert.doesNotMatch(JSON.stringify(result), new RegExp('xoxp-' + 'synthetic-permalink'));
});

// When the linked message itself is gone (deleted / not visible), the result has no
// anchor and must never claim to be complete, even though the window read fine.
test('a permalink whose message cannot be read is never complete', async () => {
  const later = msg(at(ANCHOR_TS, 60), 'later reply', 'U-REPLIER');
  const fetchImpl = fakeSlack({
    messages: [later],
    users: { 'U-REPLIER': { id: 'U-REPLIER', profile: { display_name: 'Synthetic Replier' } } },
  });

  const result = await run(permalink(ANCHOR_TS), {}, fetchImpl);

  assert.equal(result.error, undefined);
  assert.deepEqual(result.messages, []);
  assert.equal(result.after.length, 1);
  assert.equal(result.coverage.complete, false);
  const gap = result.coverage.gaps.find((entry) => entry.code === 'source_unavailable');
  assert.ok(gap, 'a missing anchor must be reported');
  assert.equal(gap.next, null);
});

// Following `next` over a 1,000-message channel terminates inside the
// documented budget and never repeats an identical call.
test('following next over a 1,000-message channel terminates and never repeats args', async () => {
  const anchor = msg(ANCHOR_TS, 'anchor', 'U-ASKER');
  const later = Array.from({ length: 1000 }, (_, index) => msg(at(ANCHOR_TS, index + 1), `later ${index + 1}`, 'U-ASKER'));
  const fetchImpl = fakeSlack({
    messages: [anchor, ...later],
    users: { 'U-ASKER': { id: 'U-ASKER', profile: { display_name: 'Synthetic Asker' } } },
  });
  resetUserNameCacheForTests();

  const seen = new Set();
  const collected = new Set();
  const budget = Math.ceil(1000 / 20) + 2;
  let call = { url: permalink(ANCHOR_TS) };
  let calls = 0;
  let complete = false;
  while (calls < budget) {
    calls += 1;
    const key = JSON.stringify(call);
    assert.equal(seen.has(key), false, `call ${calls} repeated identical args: ${key}`);
    seen.add(key);
    const result = await readSlackPermalinkContext(call.url, call, { token: 'xoxp-' + 'synthetic-permalink', fetchImpl });
    for (const message of result.after) collected.add(message.ts);
    const gap = result.coverage.gaps.find((entry) => entry.code === 'more_after');
    if (!gap) { complete = true; break; }
    assert.ok(gap.next, 'every actionable more_after gap must carry a next call');
    call = gap.next.args;
  }

  assert.equal(complete, true, `the window must be exhausted within ${budget} calls (used ${calls})`);
  assert.equal(collected.size, 1000);
  assert.ok(calls <= Math.ceil(1000 / 100) + 2, `continuations use after: 100 (used ${calls})`);
});

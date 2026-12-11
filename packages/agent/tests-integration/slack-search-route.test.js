'use strict';

// `memda_slack_search` routes by the scopes the token REALLY holds and maps every
// Slack refusal to a typed error code.
//
// The install's token is a USER token on an Enterprise Grid
// org-level install whose `x-oauth-scopes` are the granular `search:read.*` scopes — never the
// classic `search:read` that `search.messages` needs. With that token `search.messages` fails
// with a bare `missing_argument` (no `needed`, so slack-web's team_id retry never fires) and the
// agent used to see `slack_api`. `assistant.search.context` (Real-time Search API, POST JSON,
// no `action_token` for a user token) works with the same token.
//
// Synthetic ids, ts values and text only — no real Slack data, no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  searchSlack,
  getTokenScopes,
  resetScopesCacheForTests,
  getScopesCacheStatsForTests,
} = require('../lib/slack-search');

const TOKEN = 'xoxp-synthetic-search-token';
const GRANULAR_SCOPES = [
  'search:read.public',
  'search:read.private',
  'search:read.mpim',
  'search:read.im',
  'search:read.files',
  'search:read.users',
].join(',');

/**
 * A Slack transport keyed by method. `auth.test` always answers `team_id` and carries the
 * scope list in its `x-oauth-scopes` response header (the header, not the JSON body). Every
 * other method answers the caller's `routes` map (a payload or a params→payload function).
 * Records `{ method, params, httpMethod, authorization }` per call.
 */
function fakeSlack({ scopes = '', auth = { ok: true, team_id: 'T-SYNTH' }, routes = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = parsed.pathname.replace('/api/', '');
    const params = init.body
      ? JSON.parse(init.body)
      : Object.fromEntries(parsed.searchParams.entries());
    calls.push({ method, params, httpMethod: init.method || 'GET', authorization: init.headers?.Authorization });
    if (method === 'auth.test') {
      return {
        status: 200,
        headers: { get: (name) => (name === 'x-oauth-scopes' ? scopes : null) },
        json: async () => auth,
      };
    }
    const route = routes[method];
    const payload = typeof route === 'function' ? route(params, calls) : route;
    return {
      status: 200,
      headers: { get: () => null },
      json: async () => payload || { ok: false, error: 'not_stubbed' },
    };
  };
  fetchImpl.calls = calls;
  fetchImpl.methods = () => calls.map((call) => call.method);
  return fetchImpl;
}

function opts(fetchImpl, extra = {}) {
  return { fetchImpl, token: TOKEN, ...extra };
}

function rtsMessage(overrides = {}) {
  return {
    author_name: 'Synthetic Asker',
    // Slack returns an email on every RTS hit; the mapping must never carry it through.
    author_email: 'synthetic-asker@example.invalid',
    author_user_id: 'U-SYNTH-ASK',
    team_id: 'E-SYNTH',
    channel_id: 'C-SYNTH-ROOM',
    channel_name: 'synthetic-room',
    message_ts: '1782003000.000001',
    content: 'deploy notes for the synthetic release',
    is_author_bot: false,
    permalink: 'https://synthetic.slack.com/archives/C-SYNTH-ROOM/p1782003000000001',
    reply_count: 2,
    ...overrides,
  };
}

test('granular scopes route search to assistant.search.context (POST JSON, limit ≤ 20, scoped channel_types)', async () => {
  resetScopesCacheForTests();
  const fetchImpl = fakeSlack({
    scopes: GRANULAR_SCOPES,
    auth: { ok: true, team_id: 'E-SYNTH', enterprise_id: 'E-SYNTH', is_enterprise_install: true },
    routes: {
      'assistant.search.context': {
        ok: true,
        results: {
          messages: [
            rtsMessage({
              context_messages: {
                before: [{ ts: '1782002999.000001', text: 'earlier' }],
                // real neighbors carry author_email too (measured); it must not survive the mapping
                after: [{ ts: '1782003001.000001', text: 'later', author_email: 'synthetic-neighbor@example.invalid' }],
              },
            }),
            rtsMessage({ message_ts: '1782003002.000001', content: 'second hit', reply_count: 0 }),
          ],
        },
        response_metadata: { next_cursor: 'CUR-2' },
      },
    },
  });

  const result = await searchSlack({ query: 'deploy notes', count: 50 }, opts(fetchImpl));

  // route: auth.test (for scopes) then the RTS method — never search.messages
  assert.deepEqual(fetchImpl.methods(), ['auth.test', 'assistant.search.context']);
  const rtsCall = fetchImpl.calls[1];
  assert.equal(rtsCall.httpMethod, 'POST');
  assert.equal(rtsCall.params.limit, 20, 'RTS limit is clamped to Slack’s maximum of 20');
  assert.equal(rtsCall.params.include_context_messages, true);
  assert.equal(
    rtsCall.params.channel_types,
    'public_channel,private_channel,mpim,im',
    'channel_types is exactly the subset the granular scopes allow',
  );
  assert.equal(rtsCall.params.cursor, undefined, 'no cursor on a first page');

  // the mapped hit keeps today’s per-message shape and NEVER carries author_email
  assert.deepEqual(result.messages[0], {
    ts: '1782003000.000001',
    text: 'deploy notes for the synthetic release',
    user: 'U-SYNTH-ASK',
    user_name: 'Synthetic Asker',
    channel_id: 'C-SYNTH-ROOM',
    channel_name: 'synthetic-room',
    permalink: 'https://synthetic.slack.com/archives/C-SYNTH-ROOM/p1782003000000001',
    reply_count: 2,
    context_messages: {
      before: [{ ts: '1782002999.000001', text: 'earlier' }],
      after: [{ ts: '1782003001.000001', text: 'later' }],
    },
  });
  assert.doesNotMatch(JSON.stringify(result), /author_email|example\.invalid/);
  assert.deepEqual(result.messages[1], {
    ts: '1782003002.000001',
    text: 'second hit',
    user: 'U-SYNTH-ASK',
    user_name: 'Synthetic Asker',
    channel_id: 'C-SYNTH-ROOM',
    channel_name: 'synthetic-room',
    permalink: 'https://synthetic.slack.com/archives/C-SYNTH-ROOM/p1782003000000001',
    reply_count: 0,
  });

  // coverage: ranked, anchored on the query, with an actionable more_results gap
  assert.equal(result.query, 'deploy notes');
  assert.equal(result.coverage.shape, 'ranked');
  assert.deepEqual(result.coverage.anchor, { kind: 'slack_search', id: 'deploy notes' });
  assert.deepEqual(result.coverage.fetched, { count: 2 });
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.coverage.gaps, [{
    code: 'more_results',
    detail: 'more Slack results exist beyond the 2 returned',
    next: { tool: 'memda_slack_search', args: { query: 'deploy notes', count: 50, cursor: 'CUR-2' } },
  }]);

  // running the gap’s next call verbatim passes the cursor straight through
  fetchImpl.calls.length = 0;
  await searchSlack(result.coverage.gaps[0].next.args, opts(fetchImpl));
  assert.deepEqual(fetchImpl.methods(), ['assistant.search.context'], 'the scopes are cached — no second auth.test');
  assert.equal(fetchImpl.calls[0].params.cursor, 'CUR-2');
});

test('granular scopes ask for only the channel types the token can serve', async () => {
  resetScopesCacheForTests();
  const fetchImpl = fakeSlack({
    scopes: 'search:read.private,search:read.im',
    auth: { ok: true, team_id: 'E-SYNTH', is_enterprise_install: true },
    routes: { 'assistant.search.context': { ok: true, results: { messages: [] }, response_metadata: { next_cursor: '' } } },
  });

  const result = await searchSlack({ query: 'private only' }, opts(fetchImpl));

  assert.equal(fetchImpl.calls[1].params.channel_types, 'private_channel,im');
  assert.equal(result.coverage.complete, true, 'no next_cursor means the page is the whole result set');
  assert.deepEqual(result.coverage.gaps, []);
});

test('classic search:read routes to search.messages and keeps messages.matches', async () => {
  resetScopesCacheForTests();
  const fetchImpl = fakeSlack({
    scopes: 'search:read',
    auth: { ok: true, team_id: 'T-WORKSPACE' },
    routes: {
      'search.messages': {
        ok: true,
        messages: {
          matches: [{ ts: '1782004000.000001', text: 'classic hit', channel_id: 'C-CLASSIC' }],
          paging: { page: 1, pages: 1, total: 1 },
        },
      },
    },
  });

  const result = await searchSlack({ query: 'classic', count: 7 }, opts(fetchImpl));

  assert.deepEqual(fetchImpl.methods(), ['auth.test', 'search.messages']);
  assert.equal(fetchImpl.calls[1].params.count, '7', 'search.messages is a GET: count arrives as a query param');
  assert.equal(fetchImpl.calls[1].params.team_id, undefined, 'a non-org token needs no team_id');
  assert.deepEqual(result, {
    query: 'classic',
    messages: [{ ts: '1782004000.000001', text: 'classic hit', channel_id: 'C-CLASSIC' }],
    coverage: {
      anchor: { kind: 'slack_search', id: 'classic' },
      shape: 'ranked',
      fetched: { count: 1 },
      complete: true,
      gaps: [],
    },
  });
});

test('classic pagination beyond page 1 reports more_results (next when a cursor exists, else a named total)', async () => {
  resetScopesCacheForTests();
  const paging = { page: 1, pages: 3, total: 61 };
  const withCursor = fakeSlack({
    scopes: 'search:read',
    routes: {
      'search.messages': {
        ok: true,
        messages: { matches: [{ ts: '1782005000.000001', text: 'page one', channel_id: 'C-PAGE' }], paging },
        response_metadata: { next_cursor: 'CUR-NEXT' },
      },
    },
  });
  const cursorResult = await searchSlack({ query: 'paged', count: 20 }, opts(withCursor));
  assert.equal(cursorResult.coverage.complete, false);
  assert.deepEqual(cursorResult.coverage.gaps, [{
    code: 'more_results',
    detail: 'more Slack results exist beyond page 1 of 3',
    next: { tool: 'memda_slack_search', args: { query: 'paged', count: 20, cursor: 'CUR-NEXT' } },
  }]);

  resetScopesCacheForTests();
  const noCursor = fakeSlack({
    scopes: 'search:read',
    routes: { 'search.messages': { ok: true, messages: { matches: [], paging } } },
  });
  const totalResult = await searchSlack({ query: 'paged', count: 20 }, opts(noCursor));
  assert.equal(totalResult.coverage.complete, false);
  assert.deepEqual(totalResult.coverage.gaps, [{
    code: 'more_results',
    detail: '61 Slack results match; page 1 of 3 was returned and Slack offered no continuation cursor',
    next: null,
  }]);
});

test('an org install with classic search:read returns org_token_needs_team without calling search', async () => {
  resetScopesCacheForTests();
  const fetchImpl = fakeSlack({
    scopes: 'search:read',
    auth: { ok: true, team_id: 'E-ORG', enterprise_id: 'E-ORG', is_enterprise_install: true },
    routes: { 'search.messages': { ok: true, messages: { matches: [] } } },
  });

  const result = await searchSlack({ query: 'org query' }, opts(fetchImpl));

  assert.equal(result.error.code, 'org_token_needs_team');
  assert.ok(result.error.detail);
  assert.deepEqual(fetchImpl.methods(), ['auth.test'], 'search.messages must not be called');

  // ...but an org install WITH a known workspace id passes it as team_id and calls search.
  resetScopesCacheForTests();
  const known = fakeSlack({
    scopes: 'search:read',
    auth: { ok: true, team_id: 'E-ORG', is_enterprise_install: true },
    routes: { 'search.messages': { ok: true, messages: { matches: [] } } },
  });
  const found = await searchSlack({ query: 'org query' }, opts(known, { workspaceId: 'T-WORKSPACE' }));
  assert.equal(found.error, undefined);
  assert.deepEqual(known.methods(), ['auth.test', 'search.messages']);
  assert.equal(known.calls[1].params.team_id, 'T-WORKSPACE');
});

test('every measured Slack refusal maps to its typed code (never a raw missing_argument)', async () => {
  const cases = [
    // [route scopes, fake Slack error, extra response fields, expected code]
    ['search:read', 'missing_argument', {}, 'org_token_needs_team'],
    ['search:read', 'team_access_not_granted', {}, 'org_token_needs_team'],
    ['search:read', 'missing_scope', { needed: 'search:read' }, 'needs_scope'],
    [GRANULAR_SCOPES, 'missing_scope', { needed: 'search:read.public' }, 'needs_scope'],
    [GRANULAR_SCOPES, 'feature_not_enabled', {}, 'search_unavailable'],
    [GRANULAR_SCOPES, 'not_allowed', {}, 'search_unavailable'],
  ];
  for (const [scopes, slackError, extra, code] of cases) {
    resetScopesCacheForTests();
    const isRts = scopes !== 'search:read';
    const payload = { ok: false, error: slackError, ...extra };
    const fetchImpl = fakeSlack({
      scopes,
      routes: isRts ? { 'assistant.search.context': payload } : { 'search.messages': payload },
    });

    const result = await searchSlack({ query: `probe ${slackError}` }, opts(fetchImpl));

    assert.equal(result.error.code, code, `${slackError} → ${code}`);
    assert.ok(result.error.detail, `${slackError}: the detail must be non-empty`);
    assert.notEqual(result.error.code, 'slack_api', `${slackError}: a raw Slack error must never reach the caller`);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(TOKEN));
    if (slackError === 'missing_scope') {
      assert.match(result.error.detail, new RegExp(extra.needed.replace('.', '\\.')), 'needs_scope names the missing scope');
    }
  }
});

test('the scopes fetch is cached per token: repeated searches spend one auth.test', async () => {
  resetScopesCacheForTests();
  let authTests = 0;
  const base = fakeSlack({
    scopes: 'search:read',
    routes: { 'search.messages': { ok: true, messages: { matches: [] } } },
  });
  const fetchImpl = async (url, init) => {
    if (String(url).includes('auth.test')) authTests += 1;
    return base(url, init);
  };

  await searchSlack({ query: 'one' }, opts(fetchImpl));
  await searchSlack({ query: 'two' }, opts(fetchImpl));

  assert.equal(authTests, 1);
  assert.equal((await getTokenScopes(TOKEN, opts(fetchImpl))).has('search:read'), true);
  assert.equal(authTests, 1, 'getTokenScopes reads the same cache');
  const stats = getScopesCacheStatsForTests();
  assert.equal(stats.size, 1);
  assert.equal(stats.inFlight, 0);
  assert.ok(stats.keys.every((key) => /^[a-f0-9]+$/.test(key)));
  assert.doesNotMatch(JSON.stringify(stats), /xoxp-synthetic/, 'the cache is keyed by fingerprint, never the token');
});

test('a disconnected search is a typed not_connected error, not a fetch', async () => {
  resetScopesCacheForTests();
  let fetches = 0;
  const fetchImpl = async () => { fetches += 1; throw new Error('must not be called'); };

  const result = await searchSlack({ query: 'anything' }, { fetchImpl, token: '' });

  assert.equal(result.error.code, 'not_connected');
  assert.match(result.error.detail, /Setup/);
  assert.equal(fetches, 0);
});

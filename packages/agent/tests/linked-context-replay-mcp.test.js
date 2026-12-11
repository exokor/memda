'use strict';

// The
// replay harness serves Memda's three REAL Slack readers over stdio, so a fresh
// `claude -p --mcp-config …` can be asked the original incident question and observed
// reading the surrounding messages. This file pins the wire contract the harness serves
// (initialize / tools/list / tools/call) in-process; the stdio subprocess smoke test lives in
// tests-integration/linked-context-replay-mcp.test.js (child processes are integration tier).
//
// Synthetic channel/user/ts values and text only, and no network: slack-web's transport
// is injected as a fake `fetchImpl` (same shape as tests-integration/slack-permalink-context.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');

const { MCP_TOOLS, SUPPORTED_PROTOCOL_VERSIONS } = require('../mcp-contract');
const { SERVER_INSTRUCTIONS } = require('../mcp-protocol-contract');
const { toolResultContent, coverageNoticeLines } = require('../lib/linked-coverage');
const { resetUserNameCacheForTests } = require('../lib/slack-context');
const { REPLAY_TOOL_NAMES, createReplayServer } = require('../scripts/linked-context-replay-mcp');

const CHANNEL = 'C0REPLAY01';
const ANCHOR_TS = '1782003051.755479';
const TOKEN = 'xoxp-' + 'synthetic-replay';
const EXPECTED_TOOL_NAMES = ['memda_slack_read_permalink', 'memda_slack_read_thread', 'memda_slack_search'];

function permalink(ts) {
  return `https://synthetic.slack.com/archives/${CHANNEL}/p${String(ts).replace('.', '')}`;
}

function msg(ts, text, user, extra = {}) {
  return { ts, text, user, ...extra };
}

/** A channel ts `offset` seconds after `base`. */
function at(base, offset) {
  const [seconds, fraction] = base.split('.');
  return `${Number(seconds) + offset}.${fraction}`;
}

/**
 * The measured Slack transport: `latest` (or latest+oldest)
 * returns the NEWEST messages in range, newest-first; `oldest` alone returns the
 * messages CLOSEST to oldest, newest-first. It also answers users.info.
 */
function fakeSlack({ messages = [], users = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = parsed.pathname.replace('/api/', '');
    const params = init.body ? JSON.parse(init.body) : Object.fromEntries(parsed.searchParams.entries());
    calls.push({ method, params });
    const sorted = (list) => [...list].sort((a, b) => Number(a.ts) - Number(b.ts));
    const respond = () => {
      if (method === 'users.info') {
        const user = users[params.user];
        return user ? { ok: true, user } : { ok: false, error: 'user_not_found' };
      }
      if (method === 'conversations.history' && params.latest != null) {
        const limit = Math.max(0, Number(params.limit) || 0);
        const inclusive = params.inclusive === true || params.inclusive === 'true';
        const matching = messages
          .filter((m) => (inclusive ? Number(m.ts) <= Number(params.latest) : Number(m.ts) < Number(params.latest)))
          .sort((a, b) => Number(b.ts) - Number(a.ts));
        const page = matching.slice(0, limit);
        return { ok: true, messages: page, has_more: matching.length > page.length };
      }
      if (method === 'conversations.history') {
        const limit = Math.max(0, Number(params.limit) || 0);
        const ascending = sorted(messages.filter((m) => Number(m.ts) > Number(params.oldest)));
        const page = ascending.slice(0, limit);
        return { ok: true, messages: [...page].reverse(), has_more: ascending.length > page.length };
      }
      if (method === 'conversations.replies') {
        const thread = messages.filter((m) => m.ts === params.ts);
        return { ok: true, messages: thread, has_more: false };
      }
      return { ok: false, error: 'not_stubbed' };
    };
    return { status: 200, headers: { get: () => null }, json: async () => respond() };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** The incident question answered over a permalink whose follow-ups are plain channel messages. */
function incidentChannel() {
  const anchor = msg(ANCHOR_TS, 'anchor: can the person who replied use this from npm?', 'U-ASKER');
  const later = [
    msg(at(ANCHOR_TS, 1), 'follow-up 1: no, the package is not published yet', 'U-REPLIER'),
    msg(at(ANCHOR_TS, 2), 'follow-up 2: the pairing flow needs SSH', 'U-OTHER'),
  ];
  const users = {
    'U-ASKER': { id: 'U-ASKER', profile: { display_name: 'Synthetic Asker' } },
    'U-REPLIER': { id: 'U-REPLIER', profile: { real_name: 'Synthetic Replier' } },
    'U-OTHER': { id: 'U-OTHER', name: 'synthetic-other' },
  };
  return { anchor, later, fetchImpl: fakeSlack({ messages: [anchor, ...later], users }) };
}

test.beforeEach(() => {
  resetUserNameCacheForTests();
});

// The initialize result is the shared guidance, byte-for-byte, under this server's name.
test('initialize serves SERVER_INSTRUCTIONS byte-for-byte and negotiates the protocol version', async () => {
  const { handle } = createReplayServer();

  const response = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[1] },
  });

  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, 1);
  assert.equal(response.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[1]);
  assert.deepEqual(response.result.capabilities, { tools: {} });
  assert.deepEqual(response.result.serverInfo, { name: 'memda-linked-context-replay', version: '1' });
  assert.equal(response.result.instructions, SERVER_INSTRUCTIONS);

  const fallback = await handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(fallback.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
  const missing = await handle({ jsonrpc: '2.0', id: 3, method: 'initialize' });
  assert.equal(missing.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
});

// tools/list is the three MCP_TOOLS entries, unchanged (same objects, same fields).
test('tools/list deep-equals the three MCP_TOOLS Slack entries', async () => {
  const { handle } = createReplayServer();

  const response = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' });

  assert.deepEqual(response.result.tools.map((tool) => tool.name), EXPECTED_TOOL_NAMES);
  assert.deepEqual(response.result.tools, EXPECTED_TOOL_NAMES.map((name) => MCP_TOOLS.find((tool) => tool.name === name)));
  // "unchanged" means the very entries the contract serves — not copies that could drift.
  assert.equal(response.result.tools.length, REPLAY_TOOL_NAMES.length);
  for (const tool of response.result.tools) {
    assert.equal(tool, MCP_TOOLS.find((entry) => entry.name === tool.name));
  }
});

// A permalink read runs the real reader and returns its neighborhood, with
// `content` derived from the same result the harness puts on `structuredContent`.
test('tools/call memda_slack_read_permalink returns the later messages and matching content', async () => {
  const { anchor, later, fetchImpl } = incidentChannel();
  const { handle } = createReplayServer({ slackOpts: { token: TOKEN, fetchImpl } });

  const response = await handle({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'memda_slack_read_permalink', arguments: { url: permalink(ANCHOR_TS) } },
  });

  assert.equal(response.result.isError, undefined);
  const result = response.result.structuredContent;
  assert.equal(result.error, undefined);
  assert.deepEqual(result.messages, [anchor]);
  assert.deepEqual(result.after.map((message) => message.ts), later.map((message) => message.ts));
  assert.deepEqual(result.after.map((message) => message.user_name), ['Synthetic Replier', 'synthetic-other']);
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(response.result.content, toolResultContent(result, []));
  // the injected token must never appear in the served content
  assert.doesNotMatch(JSON.stringify(response.result), new RegExp(TOKEN));
});

// What this harness serves is what mcp-server.js serves — the notice
// rides inside the result (so `structuredContent` carries it, and Claude Code sees it), and the
// `content[]` item is derived from that same decorated object.
test('a gapped read puts coverage_notice first in structuredContent, and content deep-equals toolResultContent', async () => {
  const { anchor, later, fetchImpl } = incidentChannel();
  const { handle } = createReplayServer({ slackOpts: { token: TOKEN, fetchImpl } });

  const response = await handle({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'memda_slack_read_permalink', arguments: { url: permalink(ANCHOR_TS), after: 1 } },
  });

  const result = response.result.structuredContent;
  assert.equal(response.result.isError, undefined);
  assert.equal(result.error, undefined);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.coverage.gaps.map((gap) => gap.code), ['more_after'], 'the after window is truncated at 1');

  // the notice is the first key of the served result, byte-equal to the notice lines joined
  assert.equal(Object.keys(result)[0], 'coverage_notice');
  assert.equal(result.coverage_notice, coverageNoticeLines(result.coverage).join('\n'));
  assert.match(result.coverage_notice, /^Context incomplete: more_after — /);
  // ...and the anchor/after fields are untouched
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].ts, anchor.ts);
  assert.deepEqual(result.after.map((message) => message.ts), [later[0].ts]);

  // The content[] notice line stays, and the JSON item is the same decorated object
  assert.deepEqual(response.result.content, toolResultContent(result, []));
  assert.equal(response.result.content[0].text, result.coverage_notice);
  assert.equal(response.result.content[1].text, JSON.stringify(result));
  assert.match(response.result.content[1].text, /"coverage_notice":/);
});

// The other two readers dispatch to their real implementations too.
test('tools/call routes memda_slack_read_thread and memda_slack_search', async () => {
  const fetchImpl = fakeSlack({
    messages: [msg(ANCHOR_TS, 'a root', 'U-ASKER'), msg(at(ANCHOR_TS, 1), 'a reply', 'U-REPLIER')],
    users: { 'U-ASKER': { id: 'U-ASKER', profile: { display_name: 'Synthetic Asker' } } },
  });
  const { handle } = createReplayServer({ slackOpts: { token: TOKEN, fetchImpl } });

  const thread = await handle({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'memda_slack_read_thread', arguments: { channel: CHANNEL, ts: ANCHOR_TS } },
  });
  assert.equal(thread.result.structuredContent.channel, CHANNEL);
  assert.equal(thread.result.structuredContent.ts, ANCHOR_TS);
  assert.deepEqual(thread.result.content, toolResultContent(thread.result.structuredContent, []));

  const search = await handle({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'memda_slack_search', arguments: { query: 'npm' } },
  });
  // slack-search returns its error union when the search transport is not stubbed —
  // what matters here is that the harness routed to it and stamped no `isError`.
  assert.equal(search.result.isError, undefined);
  assert.ok(search.result.structuredContent, 'the search reader must answer with a result object');
  assert.deepEqual(search.result.content, toolResultContent(search.result.structuredContent, []));
});

// Notifications are never answered, and an unknown method/tool is a clear error.
test('notifications return null, an unknown method is -32601, a malformed line is -32700', async () => {
  const { handle } = createReplayServer();

  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handle({ jsonrpc: '2.0', id: null, method: 'tools/list' }), null);
  assert.equal(await handle('   '), null);

  const unknownMethod = await handle({ jsonrpc: '2.0', id: 8, method: 'resources/list' });
  assert.equal(unknownMethod.error.code, -32601);
  assert.equal(unknownMethod.result, undefined);

  const malformed = await handle('{"jsonrpc": "2.0", "id": 9, "method": "tools/list"');
  assert.equal(malformed.error.code, -32700);
  assert.equal(malformed.id, null);

  const unknownTool = await handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'memda_nope', arguments: {} } });
  assert.equal(unknownTool.result.isError, true);
  assert.deepEqual(unknownTool.result.content, [{ type: 'text', text: 'Unknown tool: memda_nope' }]);
});

// The script itself speaks newline-delimited JSON-RPC over stdio, stdio only —
// no port, no network call (these two methods read nothing).

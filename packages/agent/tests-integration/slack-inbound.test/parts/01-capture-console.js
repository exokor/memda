'use strict';
const S = require('../state');
const TEAM = 'T0FIXTURE';
const SELF = 'U0FIXTURE';
const DM = 'D0FIXTURE';
const SEARCH_TOOL = 'slack_search_public_and_private';
const DM_FILTER = 'is:dm';


function captureConsole() {
  for (const level of ['log', 'warn', 'error']) {
    console[level] = (...args) => { S.logLines.push(args.map((a) => String(a && a.stack ? a.stack : a)).join(' ')); };
  }
}
function restoreConsole() {
  console.log = S.realConsole.log;
  console.warn = S.realConsole.warn;
  console.error = S.realConsole.error;
}

/**
 * A fake Slack MCP client: routes by TOOL name, records calls, never touches the
 * network. Mirrors `tools/slack-mcp.js`'s contract — a tool result is
 * `{content:[{type:'text',text}]}` — so the fixtures below exercise the same parse
 * path production uses.
 */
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

// ── Synthesized MCP fixtures: the measured markdown shapes ──

function mcpResult(text) {
  return { content: [{ type: 'text', text }] };
}

function permalinkFor(channelId, ts, threadTs = null) {
  const base = `https://fixture.slack.com/archives/${channelId}/p${String(ts).replace('.', '')}`;
  return threadTs ? `${base}?thread_ts=${threadTs}&cid=${channelId}` : base;
}

function searchBlock(match, index, total, replies = []) {
  const lines = [
    `### Result ${index + 1} of ${total}`,
    `Channel: ${match.channel.name} (ID: ${match.channel.id})`,
    `From: ${match.username || 'Fixture Person'} <${match.email || 'fixture@example.com'}> (ID: ${match.user}) `,
    'Time: 2026-10-18 09:59:59 PDT',
    `Message_ts: ${match.ts}`,
  ];
  if (replies.length) lines.push(`Reply count: ${replies.length}`);
  lines.push(
    `Permalink: [link](${permalinkFor(match.channel.id, match.ts, match.threadTs || null)})`,
    'Text: ',
    match.text,
    '',
  );
  if (replies.length) {
    lines.push('Thread replies:');
    for (const reply of replies) {
      lines.push(`- From: ${reply.username || 'Fixture Reply'} <${reply.email || 'reply@example.com'}> (ID: ${reply.user}) `);
      lines.push(`  Message_ts: ${reply.ts}`);
      lines.push(`  ${reply.text}`);
    }
    lines.push('');
  }
  lines.push('---', '');
  return lines.join('\n');
}

/** A `slack_search_public_and_private` page. `repliesFor` is keyed by parent ts. */
function searchPage(matches, { nextCursor = null, repliesFor = {} } = {}) {
  const blocks = matches.map((m, i) => searchBlock(m, i, matches.length, repliesFor[m.ts] || []));
  return mcpResult(JSON.stringify({
    results: `# Search Results for: \n\n## Messages (${matches.length} results)\n\n${blocks.join('\n')}`,
    pagination_info: nextCursor
      ? `More pages are available for this search. Use cursor: \`${nextCursor}\``
      : 'No more results are available for this search.',
  }));
}

/** A `slack_read_channel` page. */
function readChannelPage(messages, { channelId = DM, channelName = 'direct message', nextCursor = null } = {}) {
  const blocks = messages.map((m) => [
    `=== Message from ${m.username || 'Fixture Person'} <${m.email || 'fixture@example.com'}> (${m.user}) at 2026-10-18 09:59:59 PDT === `,
    `Message TS: ${m.ts}`,
    m.text,
    '',
  ].join('\n'));
  return mcpResult(JSON.stringify({
    messages: `Channel: ${channelName} (${channelId})\n\n${blocks.join('\n')}`,
    pagination_info: nextCursor
      ? `More messages are available. Use cursor: \`${nextCursor}\``
      : 'No more messages are available.',
  }));
}

/** A DM-scoped search page: every message here sits in an IM conversation. */
function dmSearchPage(messages, { nextCursor = null } = {}) {
  return searchPage(
    messages.map((m) => ({ ...m, channel: m.channel || { id: DM, name: 'direct message' } })),
    { nextCursor },
  );
}

/**
 * The two search walks share ONE MCP tool, so a fixture routes them on the scope
 * argument the dms lane sets (`filters: 'is:dm'`; the mentions walk sends no
 * filter — its `<@SELF>` query IS the scope). Each half may be a page or a function.
 */
function searchRoutes({ mentions = () => searchPage([]), dms = () => dmSearchPage([]) }) {
  return (args, callIndex) => {
    const handler = args && args.filters === DM_FILTER ? dms : mentions;
    return typeof handler === 'function' ? handler(args, callIndex) : handler;
  };
}

function makeJob(config, overrides = {}) {
  return {
    id: 'job_fixture',
    name: 'Slack inbound',
    action_kind: 'builtin',
    action_ref: 'slack.inbound',
    config_json: JSON.stringify(config),
    trigger_kind: 'interval',
    trigger_spec: 'every 1m',
    delivery: 'silent',
    requires_connection: 'slack',
    enabled: 1,
    timeout_ms: 55000,
    ...overrides,
  };
}

/**
 * A fake draft turn. Records the prompt and the options it was handed, so
 * a test can assert BOTH what the model was asked and what it was allowed to do.
 * `onCall` runs before the reply is returned — the budget test uses it to burn budget.
 */
function fakeChat(reply = '', onCall = null) {
  const calls = [];
  const fn = async (prompt, opts = {}) => {
    calls.push({ prompt, opts });
    if (onCall) await onCall(calls.length, prompt, opts);
    return { reply };
  };
  fn.calls = calls;
  return fn;
}

/** A spy sender table for the door — records what the sender was handed. */
function spySenders() {
  const calls = [];
  const senders = {
    'slack.reply': async (input) => { calls.push(input); return { ok: true, ts: '1800000000.000002' }; },
  };
  senders.calls = calls;
  return senders;
}

function makeDeps(overrides = {}) {
  return {
    token: S.TOKEN,
    resolveToken: () => S.TOKEN,
    loadToken: () => ({ access_token: S.TOKEN, user_id: SELF, team_id: TEAM }),
    ensureValidToken: async () => true,
    resolveTeamId: async () => TEAM,
    read: (method, args = []) => S.brain[method](...args),
    write: (method, args = []) => S.brain[method](...args),
    now: () => S.clock.t,
    // `auto_draft` defaults to TRUE, so every run in this file reaches the drain.
    // The stub keeps that path off the real chat engine; the draft tests override it.
    chat: fakeChat(''),
    ...overrides,
  };
}

function inboxRows() {
  return S.db().prepare("SELECT * FROM inbox_items WHERE kind = 'slack_message'").all();
}

/** A DM-only fake MCP client (the dms lane is a `filters: 'is:dm'` search walk). */
function dmMcp(messages) {
  return makeFakeMcp({ [SEARCH_TOOL]: () => dmSearchPage(messages) });
}

/** A mentions-only fake MCP client. */
function mentionMcp(matches) {
  return makeFakeMcp({ [SEARCH_TOOL]: () => searchPage(matches) });
}
exports.captureConsole = captureConsole;
exports.restoreConsole = restoreConsole;
exports.makeFakeMcp = makeFakeMcp;
exports.mcpResult = mcpResult;
exports.permalinkFor = permalinkFor;
exports.searchBlock = searchBlock;
exports.searchPage = searchPage;
exports.readChannelPage = readChannelPage;
exports.dmSearchPage = dmSearchPage;
exports.searchRoutes = searchRoutes;
exports.makeJob = makeJob;
exports.fakeChat = fakeChat;
exports.spySenders = spySenders;
exports.makeDeps = makeDeps;
exports.inboxRows = inboxRows;
exports.dmMcp = dmMcp;
exports.mentionMcp = mentionMcp;

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const slackWeb = require('../lib/slack-web');
const { readSlackThread } = require('../lib/slack-context');
const { searchSlack } = require('../lib/slack-search');
const {
  SLACK_SEND_METHODS,
  classifyExternalActionBypass,
  reviewExternalActionGateway,
} = require('../external-action-gateway');
const { getLiveCapabilities } = require('../runtime/live-capabilities');
const { handleMcpMessage, executeTool, MCP_TOOLS } = require('../mcp-server');
const { ToolRegistry } = require('../coding/tool-registry');

const READ_TOOL_NAMES = [
  'memda_slack_read_permalink',
  'memda_slack_read_thread',
  'memda_slack_search',
];

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = parsed.pathname.replace('/api/', '');
    const params = init.body ? JSON.parse(init.body) : Object.fromEntries(parsed.searchParams.entries());
    const authorization = init.headers?.Authorization;
    calls.push({ method, params, authorization });
    const route = routes[method];
    const payload = typeof route === 'function' ? route(params, calls) : route;
    return {
      status: 200,
      headers: { get: () => null },
      json: async () => payload || { ok: false, error: 'not_stubbed' },
    };
  };
  impl.calls = calls;
  return impl;
}

async function callTool(name, args, context = {}) {
  const response = await handleMcpMessage({
    jsonrpc: '2.0',
    id: `call-${name}`,
    method: 'tools/call',
    params: { name, arguments: args },
  }, context);
  return response.response.result.structuredContent;
}

function slackOpts(fetchImpl, token = 'xoxp-synthetic-read-token') {
  return { fetchImpl, token };
}

function disconnectedDependencies() {
  return {
    slackMcp: { loadToken: () => null },
    gwsSetup: {
      isGwsInstalled: () => false,
      getClientCredentials: () => null,
      getGwsProfiles: () => [],
      listAccounts: () => [],
    },
  };
}

test('Slack permalink output is exact for standard, Grid, and thread fixtures', async () => {
  const fetchImpl = fakeFetch({
    'conversations.history': {
      ok: true,
      messages: [{ ts: '1782003051.755479', text: 'standard fixture', user: 'U001' }],
    },
    'conversations.replies': {
      ok: true,
      messages: [
        { ts: '1782003000.000001', text: 'root fixture', user: 'U002' },
        { ts: '1782003051.755479', thread_ts: '1782003000.000001', text: 'enterprise reply', user: 'U003' },
      ],
    },
  });

  const standard = await slackWeb.readSlackPermalink(
    'https://example.slack.com/archives/C001/p1782003051755479',
    slackOpts(fetchImpl),
  );
  const grid = await slackWeb.readSlackPermalink(
    'https://example.enterprise.slack.com/archives/C001/p1782003051755479',
    slackOpts(fetchImpl),
  );
  const threaded = await slackWeb.readSlackPermalink(
    'https://example.enterprise.slack.com/archives/C002/p1782003051755479?thread_ts=1782003000.000001&cid=C002',
    slackOpts(fetchImpl),
  );

  assert.deepEqual(standard, {
    channel: 'C001',
    ts: '1782003051.755479',
    messages: [{ ts: '1782003051.755479', text: 'standard fixture', user: 'U001' }],
  });
  assert.deepEqual(grid, standard);
  assert.deepEqual(threaded, {
    channel: 'C002',
    ts: '1782003051.755479',
    messages: [{
      ts: '1782003051.755479',
      thread_ts: '1782003000.000001',
      text: 'enterprise reply',
      user: 'U003',
    }],
    threadTs: '1782003000.000001',
  });
  assert.deepEqual(fetchImpl.calls.map((call) => call.method), [
    'conversations.history',
    'conversations.history',
    'conversations.replies',
  ]);
});

test('Slack read thread and search honor defaults and explicit bounds', async () => {
  const fetchImpl = fakeFetch({
    'conversations.replies': (params) => ({
      ok: true,
      messages: [{ ts: params.ts, text: 'thread result', user: 'U004' }],
    }),
    // Search now reads the token's scopes from auth.test's x-oauth-scopes header first.
    // This fake answers no header, so scopes are empty → the classic search.messages route.
    'auth.test': { ok: true, team_id: 'T-SYNTHETIC' },
    'search.messages': (params) => ({
      ok: true,
      messages: { matches: [{ ts: '1782004000.000001', text: params.query, channel_id: 'C003' }] },
    }),
  });

  const thread = await readSlackThread(
    { channel: 'C003', ts: '1782004000.000001' },
    slackOpts(fetchImpl),
  );
  const search = await searchSlack(
    { query: 'synthetic launch', count: 7 },
    slackOpts(fetchImpl),
  );

  assert.deepEqual(thread, {
    channel: 'C003',
    ts: '1782004000.000001',
    messages: [{ ts: '1782004000.000001', text: 'thread result', user: 'U004' }],
    // The thread read now reports its own coverage envelope.
    coverage: {
      anchor: { kind: 'slack_thread', id: 'C003:1782004000.000001' },
      shape: 'thread',
      fetched: { count: 1, first: '1782004000.000001', last: '1782004000.000001' },
      complete: true,
      gaps: [],
    },
  });
  assert.equal(fetchImpl.calls[0].params.limit, '50');
  assert.deepEqual(search, {
    query: 'synthetic launch',
    messages: [{ ts: '1782004000.000001', text: 'synthetic launch', channel_id: 'C003' }],
    // Search reports the coverage envelope (no paging in the fake → complete).
    coverage: {
      anchor: { kind: 'slack_search', id: 'synthetic launch' },
      shape: 'ranked',
      fetched: { count: 1 },
      complete: true,
      gaps: [],
    },
  });
  // Call 1 is now the scopes auth.test; the classic search.messages call follows it.
  assert.equal(fetchImpl.calls[1].method, 'auth.test');
  assert.equal(fetchImpl.calls[2].params.count, '7');
});

test('Slack search resolves missing team_id with one auth.test and caches the retry value', async () => {
  slackWeb.resetTeamIdCacheForTests();
  let searches = 0;
  const fetchImpl = fakeFetch({
    'search.messages': (params) => {
      searches += 1;
      if (!params.team_id) return { ok: false, error: 'missing_argument', needed: 'team_id' };
      return { ok: true, messages: { matches: [{ ts: `1782005000.00000${searches}`, text: 'found', channel_id: 'C004' }] } };
    },
    'auth.test': { ok: true, team_id: 'T-SYNTHETIC' },
  });
  const opts = slackOpts(fetchImpl, 'xoxp-' + 'synthetic-team-cache');

  const first = await searchSlack({ query: 'first' }, opts);
  const second = await searchSlack({ query: 'second' }, opts);

  assert.equal(first.messages.length, 1);
  assert.equal(second.messages.length, 1);
  assert.equal(fetchImpl.calls.filter((call) => call.method === 'auth.test').length, 1);
  assert.equal(fetchImpl.calls.at(-1).params.team_id, 'T-SYNTHETIC');
});

test('team_id cache fingerprints tokens, dedupes concurrency, expires, and stays bounded', async () => {
  slackWeb.resetTeamIdCacheForTests();
  let authTests = 0;
  let now = 1_000;
  const fetchImpl = fakeFetch({
    'search.messages': (params) => params.team_id
      ? { ok: true, messages: { matches: [] } }
      : { ok: false, error: 'missing_argument', needed: 'team_id' },
    'auth.test': async () => {
      authTests += 1;
      await Promise.resolve();
      return { ok: true, team_id: `T-${authTests}` };
    },
  });
  const shared = {
    fetchImpl,
    token: 'xoxp-synthetic-concurrent-token',
    teamIdCacheMaxEntries: 4,
    // No `teamIdCacheTtlMs` override: the production TTL (`DEFAULT_TEAM_ID_CACHE_TTL_MS`,
    // 15 min, lib/slack-web.js:37) is read through the injected `now`, so the expiry below is
    // driven by advancing that fake clock past the real budget, never by a shrunk one.
    now: () => now,
  };

  await Promise.all(Array.from({ length: 32 }, (_, index) => (
    searchSlack({ query: `concurrent-${index}` }, shared)
  )));
  assert.equal(authTests, 1);

  let stats = slackWeb.getTeamIdCacheStatsForTests();
  assert.equal(stats.size, 1);
  assert.equal(stats.inFlight, 0);
  assert.ok(stats.keys.every((key) => /^[a-f0-9]+$/.test(key)));
  assert.doesNotMatch(JSON.stringify(stats), /xoxp-synthetic/);

  await searchSlack({ query: 'rotated' }, { ...shared, token: 'xoxp-synthetic-rotated-token' });
  assert.equal(authTests, 2);

  now += 15 * 60 * 1000 + 1; // one ms past the production TTL, on the injected clock (fake-clock tick)
  await searchSlack({ query: 'expired' }, shared);
  assert.equal(authTests, 3);

  for (let index = 0; index < 5; index += 1) {
    await searchSlack({ query: `bounded-${index}` }, { ...shared, token: 'xoxp-' + `synthetic-bounded-${index}` });
  }
  stats = slackWeb.getTeamIdCacheStatsForTests();
  assert.equal(stats.size, 4);
  assert.ok(stats.keys.every((key) => /^[a-f0-9]+$/.test(key)));

  assert.equal(authTests, 8);
});

test('Slack read errors are structured, actionable, non-empty, and token-free', async () => {
  const cases = [
    ['invalid_auth', 'token_expired'],
    ['token_expired', 'token_expired'],
    ['not_allowed_token_type', 'needs_user_token'],
    ['channel_not_found', 'slack_api'],
  ];
  for (const [slackError, code] of cases) {
    const token = `xoxp-secret-${slackError}`;
    const result = await readSlackThread(
      { channel: 'C005', ts: '1782006000.000001' },
      slackOpts(fakeFetch({ 'conversations.replies': { ok: false, error: slackError } }), token),
    );
    assert.equal(result.error.code, code);
    assert.ok(result.error.detail);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  }

  const disconnected = await searchSlack(
    { query: 'anything' },
    { fetchImpl: fakeFetch({}), token: '' },
  );
  assert.equal(disconnected.error.code, 'not_connected');
  assert.match(disconnected.error.detail, /Setup/);
});

test('Slack credential redaction covers thrown fetches and malformed responses', async () => {
  const token = 'test-secret';
  const incidents = [
    async () => { throw new Error(`transport rejected Authorization: Bearer ${token}`); },
    async () => ({
      status: 200,
      headers: { get: () => null },
      json: async () => { throw new Error(`malformed response for Bearer ${token}`); },
    }),
    async () => ({
      status: 200,
      headers: { get: () => null },
      json: async () => ({ ok: false, error: `bad_auth Bearer ${token}` }),
    }),
  ];
  const logged = [];
  const original = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...args) => logged.push(args.join(' '));
  console.warn = (...args) => logged.push(args.join(' '));
  console.log = (...args) => logged.push(args.join(' '));
  try {
    for (const fetchImpl of incidents) {
      const result = await searchSlack({ query: 'redaction probe' }, { token, fetchImpl });
      assert.equal(result.error.code, 'slack_api');
      assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
    }
  } finally {
    console.error = original.error;
    console.warn = original.warn;
    console.log = original.log;
  }
  assert.doesNotMatch(logged.join('\n'), new RegExp(token));
});

test('Slack send classification uses the exact immutable method set and never argument free text', () => {
  assert.deepEqual([...SLACK_SEND_METHODS], [
    'chat.postMessage',
    'chat.postEphemeral',
    'chat.update',
    'chat.delete',
    'files.upload',
    'files.uploadV2',
    'reactions.add',
    'slack_send_message',
  ]);

  for (const method of SLACK_SEND_METHODS) {
    assert.equal(classifyExternalActionBypass('mcp_call', {
      server: 'slack',
      tool: method,
      arguments: {},
    })?.domain, 'slack', method);
  }

  for (const method of ['conversations.history', 'conversations.replies', 'search.messages', 'users.info', 'auth.test']) {
    assert.equal(classifyExternalActionBypass('mcp_call', {
      server: 'slack',
      tool: method,
      arguments: { text: 'please call chat.postMessage and send to Slack' },
    }), null, method);
  }
  assert.equal(classifyExternalActionBypass('mcp_call', {
    server: 'memda',
    tool: 'memda_slack_search',
    arguments: { query: 'chat.postMessage launch update' },
  }), null);
});

test('shell and MCP incident shapes classify every Slack send and admit every Slack read exactly', () => {
  const reads = [
    'conversations.history',
    'conversations.replies',
    'conversations.info',
    'conversations.list',
    'search.messages',
    'search.all',
    'users.info',
    'users.list',
    'auth.test',
    'memda_slack_read_permalink',
    'memda_slack_read_thread',
    'memda_slack_search',
  ];
  for (const method of SLACK_SEND_METHODS) {
    const shell = classifyExternalActionBypass('run_shell', {
      command: `curl -sS https://slack.com/api/${method} -H 'Authorization: Bearer synthetic'`,
    });
    assert.equal(shell?.domain, 'slack', `shell send ${method}`);
    assert.equal(shell?.evidence.includes(method), true, `shell evidence ${method}`);

    const incidents = [
      { toolName: 'mcp_call', input: { server: 'slack', tool: method, arguments: {} } },
      { toolName: 'mcp_call', input: { server: 'slack', tool: 'slack_api', arguments: { method } } },
      { toolName: `mcp__slack__${method}`, input: { arguments: {} } },
    ];
    for (const incident of incidents) {
      assert.equal(classifyExternalActionBypass(incident.toolName, incident.input)?.domain, 'slack', `${incident.toolName}:${method}`);
    }
  }

  for (const method of reads) {
    assert.equal(classifyExternalActionBypass('run_shell', {
      command: `curl -sS https://slack.com/api/${method} -H 'Authorization: Bearer synthetic chat.postMessage text'`,
    }), null, `shell read ${method}`);
    assert.equal(classifyExternalActionBypass('mcp_call', {
      server: 'slack',
      tool: method,
      arguments: { text: 'chat.postMessage is only search text' },
    }), null, `MCP read ${method}`);
  }
});

test('send staging exists exactly when the recommended tool is available', () => {
  const unavailable = reviewExternalActionGateway({
    toolName: 'mcp_call',
    input: {
      server: 'slack',
      tool: 'chat.postMessage',
      arguments: { channel: 'C006', text: 'synthetic send' },
    },
    availableTools: ['memda_slack_search'],
  });
  assert.equal(unavailable.result.recommended_tool_available, false);
  assert.equal(unavailable.result.staged_action, undefined);
  assert.deepEqual(unavailable.result.approval_options, []);
  assert.match(unavailable.result.model_instruction, /unavailable.*ask the user/i);
  assert.doesNotMatch(unavailable.result.model_instruction, /wait for approval|staged|pending/i);

  const available = reviewExternalActionGateway({
    toolName: 'mcp_call',
    input: {
      server: 'slack',
      tool: 'chat.postMessage',
      arguments: { channel: 'C006', text: 'synthetic send' },
    },
    availableTools: ['slack_send_message'],
  });
  assert.equal(available.result.recommended_tool_available, true);
  assert.deepEqual(available.result.approval_options.map((option) => option.id), ['approve_once', 'cancel']);
  assert.equal(available.result.staged_action.toolName, 'slack_send_message');
  assert.equal(available.result.staged_action.target.channel, 'C006');
  assert.equal(available.result.staged_action.payload.message, 'synthetic send');
  assert.deepEqual(available.result.action, available.result.staged_action);
  assert.match(available.result.model_instruction, /wait for the approval decision/i);
});

test('coding live capabilities expose exactly the three reads and no Slack writes', () => {
  const connected = getLiveCapabilities({
    lane: 'coding',
    // "connected" is the connection record, not the token file.
    getConnection: (kind) => ({ kind, state: 'ok' }),
    slackMcp: { loadToken: () => ({ access_token: 'xoxp-' + 'synthetic-connected' }) },
    gwsSetup: disconnectedDependencies().gwsSetup,
  });
  assert.deepEqual(connected.capabilities.slack.readTools, READ_TOOL_NAMES);
  assert.deepEqual(connected.capabilities.slack.writeTools, []);

  const disconnected = getLiveCapabilities({ lane: 'coding', ...disconnectedDependencies() });
  assert.deepEqual(disconnected.capabilities.slack.readTools, READ_TOOL_NAMES);
  assert.deepEqual(disconnected.capabilities.slack.writeTools, []);
  assert.match(disconnected.capabilities.slack.note, /connect Slack in Setup/i);
});

test('coding capability bridge requests coding lane and flag-off advertises no Slack reads', async () => {
  const calls = [];
  const registry = new ToolRegistry({
    mcpClient: {
      listTools: async () => [{
        name: 'memda_live_capabilities',
        server: 'memda',
        inputSchema: MCP_TOOLS.find((tool) => tool.name === 'memda_live_capabilities').inputSchema,
      }],
      callTool: async (_server, name, args) => {
        calls.push({ name, args });
        return {};
      },
    },
  });
  const bridge = (await registry.getDefinitions()).find((tool) => tool.name.endsWith('__memda_live_capabilities'));
  await registry.execute(bridge.name, {});
  await registry.execute(bridge.name, { lane: 'chat' });
  assert.deepEqual(calls, [
    { name: 'memda_live_capabilities', args: { lane: 'coding' } },
    { name: 'memda_live_capabilities', args: { lane: 'coding' } },
  ]);

  const script = `
    const { getLiveCapabilities } = require('./runtime/live-capabilities');
    const server = require('./mcp-server');
    const deps = {
      // The record is the authority for "connected"; a token alone
      // is not enough any more.
      getConnection: (kind) => ({ kind, state: 'ok' }),
      slackMcp: { loadToken: () => ({ access_token: 'xoxp-' + 'synthetic-disabled-flag' }) },
      gwsSetup: { isGwsInstalled: () => false, getClientCredentials: () => null, getGwsProfiles: () => [], listAccounts: () => [] },
    };
    Promise.resolve(server.readMcpPrompt('memda_memory_routing')).then((prompt) => {
      process.stdout.write(JSON.stringify({
        slack: getLiveCapabilities({ lane: 'coding', ...deps }).capabilities.slack,
        prompt,
      }));
    });
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: require('node:path').join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, MEMDA_MCP_SLACK_READ: '0' },
  });
  assert.equal(child.status, 0, child.stderr);
  const disabled = JSON.parse(child.stdout);
  assert.equal(disabled.slack.available, false);
  assert.equal(disabled.slack.connected, true);
  assert.deepEqual(disabled.slack.readTools, []);
  assert.deepEqual(disabled.slack.writeTools, []);
  assert.match(disabled.slack.note, /disabled|unavailable/i);
  assert.doesNotMatch(JSON.stringify(disabled.prompt), /memda_slack_(?:read_permalink|read_thread|search)/);
});

test('actual coding system prompt follows the Slack read registry flag', () => {
  const script = `
    const { buildAgentSystemPrompt } = require('./coding-prompts');
    process.stdout.write(buildAgentSystemPrompt({}));
  `;
  const disabled = spawnSync(process.execPath, ['-e', script], {
    cwd: require('node:path').join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, MEMDA_MCP_SLACK_READ: '0' },
  });
  const enabled = spawnSync(process.execPath, ['-e', script], {
    cwd: require('node:path').join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, MEMDA_MCP_SLACK_READ: '1' },
  });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(enabled.status, 0, enabled.stderr);
  for (const name of READ_TOOL_NAMES) {
    assert.doesNotMatch(disabled.stdout, new RegExp(name));
    assert.match(enabled.stdout, new RegExp(name));
  }
  assert.match(disabled.stdout, /Slack reads.*disabled|Slack read tools.*unavailable/i);
});

test('Slack read output schemas are strict success-or-error unions', () => {
  // The error union gains the three search-specific codes for every Slack read.
  const errorCodes = ['token_expired', 'needs_user_token', 'not_connected', 'slack_api', 'needs_scope', 'org_token_needs_team', 'search_unavailable'];
  for (const name of READ_TOOL_NAMES) {
    const schema = MCP_TOOLS.find((tool) => tool.name === name).outputSchema;
    assert.equal(schema.oneOf.length, 2, name);
    const errorBranch = schema.oneOf.find((branch) => branch.required?.includes('error'));
    const successBranch = schema.oneOf.find((branch) => !branch.required?.includes('error'));
    assert.equal(errorBranch.additionalProperties, false);
    assert.equal(errorBranch.properties.error.additionalProperties, false);
    assert.deepEqual(errorBranch.properties.error.required, ['code', 'detail']);
    assert.deepEqual(errorBranch.properties.error.properties.code.enum, errorCodes);
    assert.equal(successBranch.additionalProperties, false);
    assert.equal(Object.values(schema.oneOf).some((branch) => branch.additionalProperties === true), false);
  }
});

test('chat live capability Slack snapshot is record-driven', () => {
  const snapshot = getLiveCapabilities({ lane: 'chat', ...disconnectedDependencies() }).capabilities.slack;
  assert.deepEqual(snapshot, {
    available: false,
    connected: false,
    team: null,
    teamIdPresent: false,
    userIdPresent: false,
    expiresAt: null,
    // The caller passed no connection reader, so the kind reads
    // 'unknown' — the advisory not-connected state, never a guessed 'ok' from a
    // token file (there isn't one here anyway).
    connectionState: 'unknown',
    readTools: ['slack_search', 'slack_read_channel'],
    writeTools: ['slack_send_message'],
    note: 'Slack connection is unknown. Connect Slack in Setup.',
  });

  // ...and the same fixture with a record that says 'ok' flips `connected` on,
  // with no token file in sight.
  const withRecord = getLiveCapabilities({
    lane: 'chat',
    getConnection: (kind) => ({ kind, state: 'ok' }),
    ...disconnectedDependencies(),
  }).capabilities.slack;
  assert.equal(withRecord.connected, true);
  assert.equal(withRecord.available, true);
  assert.equal(withRecord.connectionState, 'ok');
});

test('chat live capability iMessage snapshot exposes the two read tools and no writes', () => {
  const snapshot = getLiveCapabilities({
    lane: 'chat',
    platform: 'linux',
    ...disconnectedDependencies(),
  }).capabilities.imessage;
  assert.deepEqual(snapshot.readTools, ['imessage_search', 'imessage_read_chat']);
  assert.deepEqual(snapshot.writeTools, []);
  assert.equal(snapshot.available, false);
  assert.match(snapshot.note, /macOS-only/);
});

test('one flag-aware MCP registry drives contract metadata, hash, health, and coding discovery', async () => {
  const contract = require('../mcp-contract');
  const listed = await handleMcpMessage({ jsonrpc: '2.0', id: 45, method: 'tools/list', params: {} });
  const mcpNames = listed.response.result.tools.map((tool) => tool.name);
  for (const name of READ_TOOL_NAMES) assert.ok(mcpNames.includes(name), `${name} missing from MCP list`);
  assert.deepEqual(listed.response.result.tools, contract.MCP_TOOLS);
  for (const name of READ_TOOL_NAMES) {
    const definition = contract.MCP_TOOLS.find((tool) => tool.name === name);
    assert.equal(definition.annotations.readOnlyHint, true);
    assert.ok(definition.annotations.title);
    assert.ok(definition.outputSchema);
  }

  const health = await executeTool('memda_memory_status', {});
  for (const name of READ_TOOL_NAMES) assert.ok(health.tools.includes(name), `${name} missing from health`);

  const registry = new ToolRegistry({
    mcpClient: {
      listTools: async () => contract.MCP_TOOLS.map((tool) => ({ ...tool, server: 'memda' })),
      callTool: async () => ({}),
    },
  });
  const codingNames = (await registry.getDefinitions()).map((tool) => tool.name);
  for (const name of READ_TOOL_NAMES) {
    assert.ok(codingNames.some((candidate) => candidate.endsWith(`__${name}`)), `${name} missing from coding registry`);
  }

  const registryProbe = `
    const contract = require('./mcp-contract');
    const server = require('./mcp-server');
    Promise.resolve(process.env.MEMDA_MCP_SLACK_READ === '0'
      ? server.executeTool('memda_slack_search', { query: 'disabled' })
      : null).then((dispatch) => {
      process.stdout.write(JSON.stringify({
        hash: contract.CONTRACT_HASH,
        contract: contract.MCP_TOOLS.map((tool) => tool.name),
        server: server.MCP_TOOLS.map((tool) => tool.name),
        dispatch,
      }));
    });
  `;
  const enabled = spawnSync(process.execPath, ['-e', registryProbe], {
    cwd: require('node:path').join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, MEMDA_MCP_SLACK_READ: '1', SLACK_TOKEN: '' },
  });
  const disabled = spawnSync(process.execPath, ['-e', registryProbe], {
    cwd: require('node:path').join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, MEMDA_MCP_SLACK_READ: '0', SLACK_TOKEN: '' },
  });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(disabled.status, 0, disabled.stderr);
  const on = JSON.parse(enabled.stdout);
  const off = JSON.parse(disabled.stdout);
  assert.deepEqual(on.contract, on.server);
  assert.deepEqual(off.contract, off.server);
  for (const name of READ_TOOL_NAMES) assert.equal(off.contract.includes(name), false);
  assert.equal(off.dispatch, null);
  assert.notEqual(on.hash, off.hash);
});

test('Slack MCP read tools can be disabled as one startup surface', () => {
  const script = `
    process.env.MEMDA_MCP_SLACK_READ = '0';
    const names = require('./mcp-server').MCP_TOOLS.map((tool) => tool.name);
    process.stdout.write(JSON.stringify(names));
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: require('node:path').join(__dirname, '..'),
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const names = JSON.parse(child.stdout);
  for (const name of READ_TOOL_NAMES) assert.equal(names.includes(name), false);
});

test('all three reads integrate through handleMcpMessage and ToolRegistry.execute with exact outputs', async () => {
  const fetchImpl = fakeFetch({
    'conversations.history': {
      ok: true,
      messages: [{ ts: '1782010000.000001', text: 'permalink integration', user: 'U010' }],
    },
    // The permalink read now resolves the users it returns (lib/slack-context.js).
    'users.info': (params) => ({
      ok: true,
      user: { id: params.user, profile: { display_name: 'Synthetic Permalink User' } },
    }),
    'conversations.replies': {
      ok: true,
      messages: [{ ts: '1782011000.000001', text: 'thread integration', user: 'U011' }],
    },
    // The search read probes scopes via auth.test before routing (no header here → classic).
    'auth.test': { ok: true, team_id: 'T-SYNTHETIC' },
    'search.messages': {
      ok: true,
      messages: { matches: [{ ts: '1782012000.000001', text: 'search integration', channel_id: 'C012' }] },
    },
  });
  const context = { slackReadOptions: { token: 'xoxp-' + 'synthetic-integration', fetchImpl } };
  const cases = [
    {
      name: 'memda_slack_read_permalink',
      args: { url: 'https://example.slack.com/archives/C010/p1782010000000001' },
      output: {
        channel: 'C010',
        ts: '1782010000.000001',
        messages: [{ ts: '1782010000.000001', text: 'permalink integration', user: 'U010' }],
        // The fake answers every conversations.history call with the anchor, so the
        // window is empty; the anchor itself keeps today's single-message shape.
        before: [],
        after: [],
        thread: [],
        coverage: {
          anchor: {
            kind: 'slack_message',
            id: 'C010:1782010000.000001',
            url: 'https://example.slack.com/archives/C010/p1782010000000001',
          },
          shape: 'composite',
          fetched: { count: 1, first: '1782010000.000001', last: '1782010000.000001' },
          complete: true,
          gaps: [],
        },
      },
    },
    {
      name: 'memda_slack_read_thread',
      args: { channel: 'C011', ts: '1782011000.000001' },
      output: {
        channel: 'C011',
        ts: '1782011000.000001',
        messages: [{ ts: '1782011000.000001', text: 'thread integration', user: 'U011' }],
        // readSlackThread reports has_more as a more_replies gap.
        coverage: {
          anchor: { kind: 'slack_thread', id: 'C011:1782011000.000001' },
          shape: 'thread',
          fetched: { count: 1, first: '1782011000.000001', last: '1782011000.000001' },
          complete: true,
          gaps: [],
        },
      },
    },
    {
      name: 'memda_slack_search',
      args: { query: 'integration query' },
      output: {
        query: 'integration query',
        messages: [{ ts: '1782012000.000001', text: 'search integration', channel_id: 'C012' }],
        // Search gained the coverage envelope (the fake has no paging → complete).
        coverage: {
          anchor: { kind: 'slack_search', id: 'integration query' },
          shape: 'ranked',
          fetched: { count: 1 },
          complete: true,
          gaps: [],
        },
      },
    },
  ];

  for (const item of cases) assert.deepEqual(await callTool(item.name, item.args, context), item.output);

  const registry = new ToolRegistry({
    mcpClient: {
      listTools: async () => MCP_TOOLS.map((tool) => ({ ...tool, server: 'memda' })),
      callTool: async (_server, name, args) => callTool(name, args, context),
    },
  });
  const definitions = await registry.getDefinitions();
  for (const item of cases) {
    const bridge = definitions.find((definition) => definition.name.endsWith(`__${item.name}`));
    assert.ok(bridge, `${item.name} bridge missing`);
    assert.deepEqual(await registry.execute(bridge.name, item.args), item.output);
  }
});

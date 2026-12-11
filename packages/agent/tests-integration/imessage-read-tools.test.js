'use strict';

/*
 * The three `memda_imessage_*` MCP read
 * tools over the brain. Modeled on tests-integration/wp45-slack-read-capabilities.test.js
 * (the flag-aware-registry + handleMcpMessage/ToolRegistry-integration template).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain.js');
const { handleMcpMessage, executeTool, MCP_TOOLS } = require('../mcp-server');
const { ToolRegistry } = require('../coding/tool-registry');

const READ_TOOL_NAMES = [
  'memda_imessage_search',
  'memda_imessage_read_chat',
  'memda_imessage_list_chats',
];

const DM_LABEL = '+15555550100';
const GROUP_LABEL = '+15555550100, friend@example.com';
const FAMILY_LABEL = 'Family';
const DM_COUNT = 25;
const GROUP_COUNT = 3;
const FAMILY_COUNT = 2;
const UNDERSCORE_CHAT_LABEL = 'a_b';
const WILDCARD_CHAT_LABEL = 'aXb';

let tmpDir;

function isoAt(baseMs, offsetSeconds) {
  return new Date(baseMs + offsetSeconds * 1000).toISOString();
}

function seedIMessageFixtures() {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  let seq = 0;

  // DM chat: 25 plain messages, alternating direction, distinct ascending timestamps.
  // "banana" appears in a few so search/participant filters have something to match.
  for (let i = 0; i < DM_COUNT; i += 1) {
    seq += 1;
    const outbound = i % 2 === 0;
    const text = i === 5 || i === 15 ? `banana update ${i}` : `dm chatter ${i}`;
    brain.insertMemory({
      source: 'imessage',
      source_id: `dm-guid-${i}`,
      source_channel: DM_LABEL,
      memory_type: outbound ? 'message_sent' : 'message_received',
      direction: outbound ? 'outbound' : 'inbound',
      participants: JSON.stringify(outbound ? ['me'] : [DM_LABEL]),
      subject: null,
      content: text,
      metadata: JSON.stringify({
        chat_guid: 'iMessage;-;+15555550100',
        chat_identifier: '+15555550100',
        is_group: false,
        participants: [DM_LABEL],
        service: 'iMessage',
        handle: DM_LABEL,
        rowid: seq,
        reply_to_guid: null,
        has_attachments: false,
        decode: 'plain',
        edited: false,
      }),
      timestamp: isoAt(base, seq),
    });
  }

  // Group chat (unnamed, label = joined participants): 3 messages, one with "banana".
  for (let i = 0; i < GROUP_COUNT; i += 1) {
    seq += 1;
    const outbound = i === 0;
    const text = i === 1 ? 'banana in the group chat' : `group chatter ${i}`;
    brain.insertMemory({
      source: 'imessage',
      source_id: `group-guid-${i}`,
      source_channel: GROUP_LABEL,
      memory_type: outbound ? 'message_sent' : 'message_received',
      direction: outbound ? 'outbound' : 'inbound',
      participants: JSON.stringify(outbound ? ['me'] : ['friend@example.com']),
      subject: null,
      content: text,
      metadata: JSON.stringify({
        chat_guid: 'iMessage;+;chat-group-1',
        chat_identifier: 'chat-group-1',
        is_group: true,
        participants: [DM_LABEL, 'friend@example.com'],
        service: 'iMessage',
        handle: outbound ? null : 'friend@example.com',
        rowid: seq,
        reply_to_guid: null,
        has_attachments: false,
        decode: 'plain',
        edited: false,
      }),
      timestamp: isoAt(base, seq),
    });
  }

  // Named group chat: 2 messages, one with "banana" and one reply.
  for (let i = 0; i < FAMILY_COUNT; i += 1) {
    seq += 1;
    const outbound = i === 0;
    brain.insertMemory({
      source: 'imessage',
      source_id: `family-guid-${i}`,
      source_channel: FAMILY_LABEL,
      memory_type: outbound ? 'message_sent' : 'message_received',
      direction: outbound ? 'outbound' : 'inbound',
      participants: JSON.stringify(outbound ? ['me'] : ['friend@example.com']),
      subject: i === 1 ? 'reply:family-guid-0' : null,
      content: i === 0 ? 'banana for the family chat' : 'family reply message',
      metadata: JSON.stringify({
        chat_guid: 'iMessage;+;chat-family-1',
        chat_identifier: 'chat-family-1',
        is_group: true,
        participants: [DM_LABEL, 'friend@example.com', 'other@example.com'],
        service: 'iMessage',
        handle: outbound ? null : 'friend@example.com',
        rowid: seq,
        reply_to_guid: i === 1 ? 'family-guid-0' : null,
        has_attachments: false,
        decode: 'plain',
        edited: i === 1,
      }),
      timestamp: isoAt(base, seq),
    });
  }

  // Two more single-message chats whose labels differ only by a literal underscore
  // vs. any-single-char -- these exist purely to prove the LIKE ESCAPE fix: without
  // an ESCAPE clause, SQLite treats an escaped "_" as the wildcard anyway, so a
  // lookup for UNDERSCORE_CHAT_LABEL would ambiguously also match WILDCARD_CHAT_LABEL.
  for (const label of [UNDERSCORE_CHAT_LABEL, WILDCARD_CHAT_LABEL]) {
    seq += 1;
    brain.insertMemory({
      source: 'imessage',
      source_id: `escape-guid-${label}`,
      source_channel: label,
      memory_type: 'message_sent',
      direction: 'outbound',
      participants: JSON.stringify(['me']),
      subject: null,
      content: `escape fixture for ${label}`,
      metadata: JSON.stringify({
        chat_guid: null,
        chat_identifier: null,
        is_group: false,
        participants: [],
        service: 'iMessage',
        handle: null,
        rowid: seq,
        reply_to_guid: null,
        has_attachments: false,
        decode: 'plain',
        edited: false,
      }),
      timestamp: isoAt(base, seq),
    });
  }

  // Exchange rows under source=imessage that must never surface through these tools.
  for (let i = 0; i < 2; i += 1) {
    seq += 1;
    brain.insertMemory({
      source: 'imessage',
      source_id: `exchange-guid-${i}`,
      source_channel: DM_LABEL,
      memory_type: 'exchange',
      direction: 'outbound',
      participants: JSON.stringify(['me', DM_LABEL]),
      subject: null,
      content: `exchange summary ${i} banana`,
      metadata: JSON.stringify({ chat_guid: 'iMessage;-;+15555550100', chat_identifier: '+15555550100', is_group: false }),
      timestamp: isoAt(base, seq),
    });
  }

  // A slack-sourced memory that must never surface through these tools.
  seq += 1;
  brain.insertMemory({
    source: 'slack',
    source_id: 'slack-guid-0',
    source_channel: 'general',
    memory_type: 'message_received',
    direction: 'inbound',
    content: 'slack row should not appear banana',
    metadata: JSON.stringify({}),
    timestamp: isoAt(base, seq),
  });
}

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-read-tools-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
  seedIMessageFixtures();
});

test.after(() => {
  try { brain.closeDb(); } catch { /* expected: db may already be closed by a prior test */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function callTool(name, args, context = {}) {
  const response = await handleMcpMessage({
    jsonrpc: '2.0',
    id: `call-${name}`,
    method: 'tools/call',
    params: { name, arguments: args },
  }, context);
  return response.response.result.structuredContent;
}

test('registry flag gates all three tool names and changes the contract hash', () => {
  const registryProbe = `
    const contract = require('./mcp-contract');
    const server = require('./mcp-server');
    Promise.resolve(process.env.MEMDA_MCP_IMESSAGE_READ === '0'
      ? server.executeTool('memda_imessage_list_chats', {})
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
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, MEMDA_MCP_IMESSAGE_READ: '1' },
  });
  const disabled = spawnSync(process.execPath, ['-e', registryProbe], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, MEMDA_MCP_IMESSAGE_READ: '0' },
  });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(disabled.status, 0, disabled.stderr);
  const on = JSON.parse(enabled.stdout);
  const off = JSON.parse(disabled.stdout);
  assert.deepEqual(on.contract, on.server);
  assert.deepEqual(off.contract, off.server);
  for (const name of READ_TOOL_NAMES) {
    assert.ok(on.contract.includes(name), `${name} missing when enabled`);
    assert.equal(off.contract.includes(name), false, `${name} present when disabled`);
  }
  assert.equal(off.dispatch, null);
  assert.notEqual(on.hash, off.hash);
});

test('annotations and output-schema union shape', () => {
  for (const name of READ_TOOL_NAMES) {
    const tool = MCP_TOOLS.find((t) => t.name === name);
    assert.ok(tool, `${name} missing from MCP_TOOLS`);
    assert.equal(tool.annotations.readOnlyHint, true, name);
    assert.equal(tool.annotations.openWorldHint, false, name);
    assert.equal(tool.outputSchema.oneOf.length, 2, name);
  }
});

test('search hits, limit clamp, since/until, bad chat, participant filter, source exclusion', async () => {
  const hits = await callTool('memda_imessage_search', { query: 'chatter', limit: 5 });
  assert.equal(hits.error, undefined);
  assert.equal(hits.query, 'chatter');
  assert.ok(hits.messages.length > 0 && hits.messages.length <= 5);
  for (const m of hits.messages) {
    assert.ok('guid' in m && 'chat' in m && 'sender' in m && 'is_from_me' in m && 'timestamp' in m && 'text' in m);
  }

  const clamped = await callTool('memda_imessage_search', { query: 'banana', limit: 500 });
  assert.ok(clamped.messages.length <= 100);

  const bounded = await callTool('memda_imessage_search', {
    query: 'dm chatter',
    since: isoAt(Date.parse('2026-01-01T00:00:00.000Z'), 1),
    until: isoAt(Date.parse('2026-01-01T00:00:00.000Z'), 3),
  });
  assert.ok(bounded.messages.every((m) => m.timestamp >= isoAt(Date.parse('2026-01-01T00:00:00.000Z'), 1)
    && m.timestamp <= isoAt(Date.parse('2026-01-01T00:00:00.000Z'), 3)));

  const badChat = await callTool('memda_imessage_search', { query: 'banana', chat: 'nope' });
  assert.equal(badChat.error?.code, 'bad_argument');

  const byParticipant = await callTool('memda_imessage_search', { query: 'banana', participant: 'friend@example.com' });
  assert.ok(byParticipant.messages.length > 0);
  assert.ok(byParticipant.messages.every((m) => m.chat === GROUP_LABEL || m.chat === FAMILY_LABEL));

  const allBanana = await callTool('memda_imessage_search', { query: 'banana', limit: 100 });
  assert.ok(allBanana.messages.every((m) => !/exchange summary/.test(m.text) && !/slack row/.test(m.text)));
});

test('read_chat pages a 25-row chat in 3 calls, oldest-first, no duplicates', async () => {
  const seen = [];
  let cursor;
  for (let page = 0; page < 3; page += 1) {
    const result = await callTool('memda_imessage_read_chat', { chat: DM_LABEL, limit: 10, cursor });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.chat, DM_LABEL);
    seen.push(...result.messages.map((m) => m.guid));
    cursor = result.next_cursor;
    if (page < 2) assert.ok(cursor, `page ${page} should have a next_cursor`);
  }
  assert.equal(cursor, null);
  assert.equal(seen.length, DM_COUNT);
  assert.equal(new Set(seen).size, DM_COUNT);

  const full = await callTool('memda_imessage_read_chat', { chat: DM_LABEL, limit: 200 });
  const timestamps = full.messages.map((m) => m.timestamp);
  const sorted = [...timestamps].sort();
  assert.deepEqual(timestamps, sorted);

  const badCursor = await callTool('memda_imessage_read_chat', { chat: DM_LABEL, cursor: 'not-a-real-cursor' });
  assert.equal(badCursor.error?.code, 'bad_argument');
});

test('list_chats returns 5 chats with correct shape, DESC order, and query filter', async () => {
  const all = await callTool('memda_imessage_list_chats', {});
  assert.equal(all.error, undefined);
  assert.equal(all.chats.length, 5);
  const byLabel = Object.fromEntries(all.chats.map((c) => [c.chat, c]));
  assert.equal(byLabel[DM_LABEL].messages, DM_COUNT);
  assert.equal(byLabel[DM_LABEL].is_group, false);
  assert.equal(byLabel[GROUP_LABEL].messages, GROUP_COUNT);
  assert.equal(byLabel[GROUP_LABEL].is_group, true);
  assert.equal(byLabel[FAMILY_LABEL].messages, FAMILY_COUNT);
  assert.equal(byLabel[FAMILY_LABEL].is_group, true);
  assert.equal(byLabel[UNDERSCORE_CHAT_LABEL].messages, 1);
  assert.equal(byLabel[WILDCARD_CHAT_LABEL].messages, 1);

  const lastAts = all.chats.map((c) => c.last_at);
  const sortedDesc = [...lastAts].sort().reverse();
  assert.deepEqual(lastAts, sortedDesc);

  const famOnly = await callTool('memda_imessage_list_chats', { query: 'fam' });
  assert.equal(famOnly.chats.length, 1);
  assert.equal(famOnly.chats[0].chat, FAMILY_LABEL);
});

test('LIKE ESCAPE treats an escaped "_" as literal, not a single-char wildcard', async () => {
  // list_chats: a query with no wildcard metacharacters ("axb") must never match
  // a chat labelled with a literal underscore ("a_b") -- sanity for the plain
  // substring-match path (unaffected by the escaping bug either way).
  const byQuery = await callTool('memda_imessage_list_chats', { query: 'axb' });
  assert.equal(byQuery.error, undefined);
  assert.equal(byQuery.chats.some((c) => c.chat === UNDERSCORE_CHAT_LABEL), false);
  // "aXb" case-insensitively contains the literal substring "axb", so it's expected
  // to match -- this is the legitimate hit the escaping fix must not break.
  assert.ok(byQuery.chats.some((c) => c.chat === WILDCARD_CHAT_LABEL));

  // read_chat: resolveChat's LIKE fallback for chat:'a_b' must resolve to exactly
  // that chat. Before the ESCAPE fix, SQLite silently drops the backslash and
  // treats the escaped "_" as the single-char wildcard, so the pattern would also
  // match "aXb" -- two distinct labels -> ambiguous bad_argument instead of a
  // clean resolve.
  const resolved = await callTool('memda_imessage_read_chat', { chat: UNDERSCORE_CHAT_LABEL, limit: 5 });
  assert.equal(resolved.error, undefined, JSON.stringify(resolved));
  assert.equal(resolved.chat, UNDERSCORE_CHAT_LABEL);
});

// A brain double with an empty `memories` table, used only for the not_ingested
// path below -- avoids a second initDb()/cloneDb() in this file (test-hygiene
// permits exactly one initDb() call per file, in test.before only) and is faster
// than spinning up a real second sqlite file for a single COUNT(*) check.
function emptyBrainDouble() {
  const emptyStatement = { get: () => ({ c: 0 }), all: () => [] };
  return { getDb: () => ({ prepare: () => emptyStatement }) };
}

test('empty brain returns not_ingested for all three tools with no isError', async () => {
  const context = { imessageReadOptions: { brain: emptyBrainDouble() } };
  const searchResp = await handleMcpMessage({
    jsonrpc: '2.0', id: 'empty-search', method: 'tools/call',
    params: { name: 'memda_imessage_search', arguments: { query: 'anything' } },
  }, context);
  const readResp = await handleMcpMessage({
    jsonrpc: '2.0', id: 'empty-read', method: 'tools/call',
    params: { name: 'memda_imessage_read_chat', arguments: { chat: 'anything' } },
  }, context);
  const listResp = await handleMcpMessage({
    jsonrpc: '2.0', id: 'empty-list', method: 'tools/call',
    params: { name: 'memda_imessage_list_chats', arguments: {} },
  }, context);

  for (const resp of [searchResp, readResp, listResp]) {
    assert.equal(resp.response.result.isError, undefined);
    assert.equal(resp.response.result.structuredContent.error.code, 'not_ingested');
  }
});

test('memda_memory_status.tools lists all three names', async () => {
  const status = await executeTool('memda_memory_status', {});
  for (const name of READ_TOOL_NAMES) {
    assert.ok(status.tools.includes(name), `${name} missing from memda_memory_status.tools`);
  }
});

test('handlers never open chat.db directly, even if the reader would throw', async () => {
  const readerPath = require.resolve('../lib/imessage/chat-db-reader');
  const original = require.cache[readerPath];
  require.cache[readerPath] = {
    id: readerPath,
    filename: readerPath,
    loaded: true,
    exports: {
      openChatDb() { throw new Error('must not open chat.db'); },
      probeChatDb() { throw new Error('must not probe chat.db'); },
    },
  };
  try {
    const search = await callTool('memda_imessage_search', { query: 'chatter' });
    const readChat = await callTool('memda_imessage_read_chat', { chat: DM_LABEL, limit: 5 });
    const listChats = await callTool('memda_imessage_list_chats', {});
    assert.equal(search.error, undefined);
    assert.equal(readChat.error, undefined);
    assert.equal(listChats.error, undefined);
  } finally {
    if (original) require.cache[readerPath] = original;
    else delete require.cache[readerPath];
  }

  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'imessage-read.js'), 'utf8');
  assert.equal(/better-sqlite3/.test(source), false);
  assert.equal(/chat-db-reader/.test(source), false);
});

test('end-to-end: handleMcpMessage and ToolRegistry.execute agree with the handler result', async () => {
  const direct = await callTool('memda_imessage_list_chats', {});
  const response = await handleMcpMessage({
    jsonrpc: '2.0',
    id: 'e2e-list',
    method: 'tools/call',
    params: { name: 'memda_imessage_list_chats', arguments: {} },
  });
  assert.deepEqual(response.response.result.structuredContent, direct);
  assert.deepEqual(JSON.parse(response.response.result.content[0].text), direct);

  const registry = new ToolRegistry({
    mcpClient: {
      listTools: async () => MCP_TOOLS.map((tool) => ({ ...tool, server: 'memda' })),
      callTool: async (_server, name, args) => callTool(name, args),
    },
  });
  const definitions = await registry.getDefinitions();
  const bridge = definitions.find((d) => d.name.endsWith('__memda_imessage_list_chats'));
  assert.ok(bridge, 'memda_imessage_list_chats bridge missing');
  assert.deepEqual(await registry.execute(bridge.name, {}), direct);
});

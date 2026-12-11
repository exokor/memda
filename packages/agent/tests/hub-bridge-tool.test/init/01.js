'use strict';
// @test-inputs: ../../../bin/memda-mcp-stdio.js
const S = require('../state');
const pcallTool = require('../parts/01-call-tool');
const test = require('node:test');
const assert = require('node:assert/strict');
const SESSION_ID = '11111111-2222-3333-4444-555555555555';
const CALLER = 'caller-session-1';
const HUB_SESSION_ID = '99999999-8888-7777-6666-555555555555';



// The Memda MCP
// surface of the CTM hub-bridge lane.
//
//   tools/list hides `hub_session_read` when `hideTools` names it and shows it otherwise;
//          the tool POSTs the right body with the caller id; a bridge error maps to isError.
//   The pool probe hides every `hub_*` tool only when CTM answers poolMembers === 0; an
//          unreachable or older CTM lists them (a call then answers hub_unreachable by name).
//
// The HTTP client is stubbed at the module object (mcp-server.js looks `callHubBridge` up at call
// time), so nothing here touches a socket.




{ const __split_t = require('../../../mcp-contract'); S.handleControlMessage = __split_t.handleControlMessage; S.MCP_TOOLS = __split_t.MCP_TOOLS; }
S.mcpServer = require('../../../mcp-server');
S.hubBridgeClient = require('../../../memory/hub-bridge-client');
S.ctmContextClient = require('../../../memory/ctm-context-client');


S.REF = `http://localhost:3456/index.html#session=${SESSION_ID}`;


test('tools/list hides hub_session_read when told to, and shows it otherwise', () => {
  const shown = pcallTool.listToolNames({});
  assert.ok(shown.includes('hub_session_read'), 'the tool is listed by default');

  const hidden = pcallTool.listToolNames({ hideTools: new Set(['hub_session_read']) });
  assert.ok(!hidden.includes('hub_session_read'), 'hideTools removes it from the served list');
  assert.equal(hidden.length, shown.length - 1, 'and nothing else moves');

  // An empty/absent set is a no-op (the filter never reorders or drops unrelated tools).
  assert.deepEqual(pcallTool.listToolNames({ hideTools: new Set() }), shown);
});

test('the contract entry carries the documented schema and read-only hints', () => {
  const tool = S.MCP_TOOLS.find((entry) => entry.name === 'hub_session_read');
  assert.ok(tool, 'hub_session_read is in MCP_TOOLS');
  assert.deepEqual(tool.inputSchema.required, ['ref']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['force', 'machine', 'max_messages', 'query', 'ref']);
  // The description names no machine as the owner's — a localhost link points at whichever
  // machine's browser showed it — and points the location question at the presence tool.
  assert.equal(
    tool.description,
    'Read a CTM session on another pool machine (machine=<name>). A localhost:3456 link points at the machine '
    + 'whose browser showed it; to learn where the owner is, call memda_owner_presence.',
  );
  assert.equal(/hub machine|driving this session/.test(tool.description), false, 'no machine is named as the owner\'s');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.idempotentHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
});

test('the tool POSTs session.read with the caller id and relays the bridge result', async () => {
  const { calls, result } = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: { session: { id: SESSION_ID, machine: 'hub' }, messages: [], truncated: false } }),
    () => pcallTool.callTool({ ref: S.REF, query: 'parser', max_messages: 5 }, { parentAgentSessionId: CALLER }),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].callerSessionId, CALLER, 'the caller id is the landing tools\' identity');
  assert.equal(calls[0].op, 'session.read');
  assert.equal(calls[0].args.ref, S.REF);
  assert.equal(calls[0].args.query, 'parser');
  assert.equal(calls[0].args.max_messages, 5);
  assert.equal(calls[0].deadlineMs, 20000, 'a 20 s bridge deadline stays inside the stdio proxy default');

  const text = result.response.result.content[0].text;
  // The relayed body is unchanged and gains the derived coverage envelope
  const parsed = JSON.parse(text);
  assert.deepEqual({ ok: parsed.ok, result: parsed.result }, { ok: true, result: { session: { id: SESSION_ID, machine: 'hub' }, messages: [], truncated: false } });
  assert.equal(parsed.coverage.complete, true, 'an untruncated hub session read is complete');
  assert.equal(result.response.result.isError, undefined, 'a successful read is not an error');
});

test('a bridge refusal is a normal tool result with isError and the code in the message', async () => {
  // The op's real refusals are session_ref_invalid / session_not_found /
  // session_read_unavailable — `session_on_other_machine` is gone, so the stub names a live code.
  await pcallTool.withStubbedBridge(
    () => ({ ok: false, error: { code: 'session_not_found', message: 'no session on Box A (miss), Hub B (miss)' } }),
    async () => {
      const result = await pcallTool.callTool({ ref: S.REF }, { parentAgentSessionId: CALLER });
      assert.equal(result.response.result.isError, true);
      assert.match(result.response.result.content[0].text, /session_not_found/);
      assert.match(result.response.result.content[0].text, /Box A/);
    },
  );

  await pcallTool.withStubbedBridge(
    () => ({ ok: false, error: { code: 'hub_unreachable', message: 'deadline' } }),
    async () => {
      const result = await pcallTool.callTool({ ref: S.REF }, { parentAgentSessionId: CALLER });
      assert.equal(result.response.result.isError, true);
      assert.match(result.response.result.content[0].text, /hub_unreachable/);
    },
  );
});

test('without a caller session the tool refuses with caller_unresolved and never calls the bridge', async () => {
  const { calls, result } = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: {} }),
    () => pcallTool.callTool({ ref: S.REF }, {}),
  );
  assert.deepEqual(calls, [], 'nothing is posted without a caller');
  assert.equal(result.response.result.isError, true);
  assert.match(result.response.result.content[0].text, /caller_unresolved/);
});

// =============================================================================================
// The three
// HOST tools — read a file, list a directory, run a command on another pool machine.
// The target is no longer described as "normally the hub machine".
// =============================================================================================

S.BRIDGE_TOOLS = ['hub_read_file', 'hub_list', 'hub_exec'];

test('the three host tools are served and hidden by the same pool probe', () => {
  const shown = pcallTool.listToolNames({});
  for (const name of S.BRIDGE_TOOLS) assert.ok(shown.includes(name), `${name} is listed`);
  assert.ok(shown.includes('hub_session_read'), 'and so is the reader');

  const hidden = pcallTool.listToolNames({ hideTools: new Set([...S.BRIDGE_TOOLS, 'hub_session_read']) });
  assert.equal(hidden.length, shown.length - 4, 'the whole hub_* family goes together');
  assert.ok(!hidden.includes('hub_exec'));
});

test('each host tool carries the documented schema and hints', () => {
  const byName = Object.fromEntries(S.MCP_TOOLS.map((tool) => [tool.name, tool]));

  assert.deepEqual(byName.hub_read_file.inputSchema.required, ['path']);
  assert.deepEqual(Object.keys(byName.hub_read_file.inputSchema.properties).sort(), ['force', 'limit', 'machine', 'offset', 'path']);
  assert.equal(byName.hub_read_file.annotations.readOnlyHint, true);
  assert.equal(byName.hub_read_file.annotations.destructiveHint, false);
  // "normally the hub machine" is gone — the machine is the one `machine` names — while the
  // default-target sentence stays verbatim.
  assert.equal(/hub machine/.test(byName.hub_read_file.description), false, 'no machine is named as the owner\'s');
  assert.ok(byName.hub_read_file.description.includes('A box session defaults to the hub that created it; a session on a hub must pass machine.'),
    'the default-target sentence is kept verbatim');
  assert.match(byName.hub_read_file.description, /approve 'read'/);

  assert.deepEqual(byName.hub_list.inputSchema.required, ['path']);
  assert.deepEqual(Object.keys(byName.hub_list.inputSchema.properties).sort(), ['force', 'glob', 'machine', 'path']);
  assert.equal(byName.hub_list.annotations.readOnlyHint, true);
  assert.equal(byName.hub_list.annotations.destructiveHint, false);
  assert.match(byName.hub_list.description, /approve 'read'/);

  assert.deepEqual(byName.hub_exec.inputSchema.required, ['command']);
  assert.deepEqual(Object.keys(byName.hub_exec.inputSchema.properties).sort(), ['command', 'cwd', 'force', 'machine', 'timeout_ms']);
  assert.equal(byName.hub_exec.annotations.readOnlyHint, false);
  assert.equal(byName.hub_exec.annotations.destructiveHint, true);
  assert.equal(byName.hub_exec.annotations.idempotentHint, false);
  // The same drop on the destructive tool.
  assert.equal(/hub machine/.test(byName.hub_exec.description), false, 'no machine is named as the owner\'s');
  assert.match(byName.hub_exec.description, /approve 'exec'/);
});

test('hub_read_file / hub_list post their op with the caller id and relay the result', async () => {
  const read = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: { path: '/etc/hosts', lines: ['127.0.0.1 localhost'], total_lines: 1, truncated: false } }),
    () => pcallTool.callToolNamed('hub_read_file', { path: '/etc/hosts', offset: 2, limit: 10 }, { parentAgentSessionId: CALLER }),
  );
  assert.equal(read.calls.length, 1);
  assert.equal(read.calls[0].callerSessionId, CALLER);
  assert.equal(read.calls[0].op, 'fs.read');
  assert.deepEqual(read.calls[0].args, { path: '/etc/hosts', offset: 2, limit: 10 }, 'machine is not an op arg');
  assert.equal(read.calls[0].machine, undefined, 'and it is omitted entirely when unnamed');
  assert.equal(read.calls[0].deadlineMs, 30000, 'a 30 s bridge deadline stays inside the stdio proxy default');
  assert.equal(read.result.response.result.isError, undefined, 'a successful read is not an error');

  const listed = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: { path: '/tmp', entries: [], truncated: false } }),
    () => pcallTool.callToolNamed('hub_list', { path: '/tmp', glob: '*.txt' }, { parentAgentSessionId: CALLER }),
  );
  assert.equal(listed.calls[0].op, 'fs.list');
  assert.deepEqual(listed.calls[0].args, { path: '/tmp', glob: '*.txt' });
});

test('hub_exec clamps its timeout and asks the bridge for 2 s more than CTM may run', async () => {
  const cases = [
    [undefined, 30000],
    [1000, 1000],
    [10_000_000, 120000],
    ['nope', 30000],
  ];
  for (const [requested, expected] of cases) {
    const { calls } = await pcallTool.withStubbedBridge(
      () => ({ ok: true, result: { exit_code: 0, stdout: '', stderr: '', timed_out: false, truncated: false, ms: 1 } }),
      () => pcallTool.callToolNamed('hub_exec', { command: 'hostname', cwd: '/tmp', timeout_ms: requested }, { parentAgentSessionId: CALLER }),
    );
    assert.equal(calls[0].op, 'exec');
    assert.equal(calls[0].args.command, 'hostname');
    assert.equal(calls[0].args.cwd, '/tmp');
    assert.equal(calls[0].args.timeout_ms, expected, `timeout_ms ${requested} -> ${expected}`);
    assert.equal(calls[0].deadlineMs, expected + 2000, 'the client waits 2 s longer than CTM may run');
  }
});

test('a hub_grant_required refusal tells the agent exactly what to ask the user for', async () => {
  await pcallTool.withStubbedBridge(
    () => ({ ok: false, error: { code: 'hub_grant_required', message: 'exec is not granted for session s1', tier: 'exec', pendingId: 'p1', servingName: 'Box A' } }),
    async () => {
      const result = await pcallTool.callToolNamed('hub_exec', { command: 'hostname' }, { parentAgentSessionId: CALLER });
      assert.equal(result.response.result.isError, true);
      const text = result.response.result.content[0].text;
      assert.match(text, /hub_grant_required/);
      // The hint names the SERVING machine and its ask id, and points at the need-you inbox.
      // The ask is named the way the card names it and the agent is told to
      // call memda_owner_ask_status (with wait_s) instead of re-calling — never a bare UUID.
      assert.match(text, /The ask is waiting on Box A: ask #p1 in the CTM need-you inbox\. Do not re-call before the owner approves — call memda_owner_ask_status \{"ref":"p1","machine":"Box A","wait_s":60\} with wait_s instead of re-calling\./);
      assert.equal(/session toolbar or Machines page/.test(text), false, 'the old pointer is gone');
      assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(text), false, 'no 36-char UUID');
    },
  );

  // A `read`-tier refusal names its own ask, whatever op the agent used.
  await pcallTool.withStubbedBridge(
    () => ({ ok: false, error: { code: 'hub_grant_required', message: 'read is not granted', tier: 'read', pendingId: 'p2', servingName: 'Box A' } }),
    async () => {
      const result = await pcallTool.callToolNamed('hub_read_file', { path: '/etc/hosts' }, { parentAgentSessionId: CALLER });
      assert.match(result.response.result.content[0].text, /The ask is waiting on Box A: ask #p2/);
    },
  );

  // Every other refusal keeps the plain `code: message` shape — no approval hint is invented.
  await pcallTool.withStubbedBridge(
    () => ({ ok: false, error: { code: 'hub_bridge_denied', message: 'never for this machine' } }),
    async () => {
      const result = await pcallTool.callToolNamed('hub_list', { path: '/tmp' }, { parentAgentSessionId: CALLER });
      assert.match(result.response.result.content[0].text, /hub_bridge_denied/);
      assert.equal(/memda_owner_ask_status/.test(result.response.result.content[0].text), false, 'no status-tool hint is invented');
    },
  );
});

test('a host tool without a caller session refuses with caller_unresolved and never calls the bridge', async () => {
  for (const name of S.BRIDGE_TOOLS) {
    const args = name === 'hub_exec' ? { command: 'hostname' } : { path: '/etc/hosts' };
    const { calls, result } = await pcallTool.withStubbedBridge(() => ({ ok: true, result: {} }), () => pcallTool.callToolNamed(name, args, {}));
    assert.deepEqual(calls, [], `${name} posts nothing without a caller`);
    assert.equal(result.response.result.isError, true);
    assert.match(result.response.result.content[0].text, /caller_unresolved/);
  }
});

// =============================================================================================
// The two
// browser MCP tools — list a hub MCP server's tools, and call one of them.
// =============================================================================================

S.MCP_CALL_TOOLS = ['hub_mcp_list_tools', 'hub_mcp_call'];

test('the two browser MCP tools are served and hidden by the same pool probe', () => {
  const shown = pcallTool.listToolNames({});
  for (const name of S.MCP_CALL_TOOLS) assert.ok(shown.includes(name), `${name} is listed`);
  assert.ok(shown.includes('hub_exec'), 'and so is the exec tool');

  const hidden = pcallTool.listToolNames({ hideTools: new Set([...S.MCP_CALL_TOOLS]) });
  assert.equal(hidden.length, shown.length - 2, 'exactly the two named tools go');
  assert.ok(!hidden.includes('hub_mcp_call'));
});

test('each browser MCP tool carries the documented schema and hints', () => {
  const byName = Object.fromEntries(S.MCP_TOOLS.map((tool) => [tool.name, tool]));
  // The blurbs name the machine that HOSTS the owner's Chrome — a fact about the
  // browser's machine — never the hub, and never a machine the owner is said to be sitting at.
  const HUB_BROWSER_BLURB = 'Use that machine\'s browser. Server \'playwright\' is a separate automation browser '
    + '(good for localhost pages). Server \'chrome-devtools\' attaches to the user\'s real Chrome, and Chrome asks '
    + 'the user to allow it the first time. Claude leads signed in with claude.ai may prefer native Claude in Chrome '
    + 'if it lists the hub browser.';
  assert.equal(/hub machine|driving this session/.test(HUB_BROWSER_BLURB), false, 'no machine is named as the owner\'s');

  assert.deepEqual(byName.hub_mcp_list_tools.inputSchema.required, ['server']);
  assert.deepEqual(Object.keys(byName.hub_mcp_list_tools.inputSchema.properties).sort(), ['force', 'machine', 'server']);
  assert.equal(byName.hub_mcp_list_tools.annotations.readOnlyHint, true);
  assert.equal(byName.hub_mcp_list_tools.annotations.destructiveHint, false);
  assert.ok(byName.hub_mcp_list_tools.description.includes(HUB_BROWSER_BLURB));

  assert.deepEqual(byName.hub_mcp_call.inputSchema.required, ['server', 'tool']);
  assert.deepEqual(Object.keys(byName.hub_mcp_call.inputSchema.properties).sort(), ['arguments', 'force', 'machine', 'server', 'tool']);
  assert.equal(byName.hub_mcp_call.annotations.readOnlyHint, false);
  assert.equal(byName.hub_mcp_call.annotations.destructiveHint, true, 'driving a real browser is destructive');
  assert.equal(byName.hub_mcp_call.annotations.idempotentHint, false);
  assert.ok(byName.hub_mcp_call.description.includes(HUB_BROWSER_BLURB));
  assert.match(byName.hub_mcp_call.description, /approve 'browser'/);
});

test('the browser MCP tools post their op with the caller id and relay the result', async () => {
  const listed = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: { server: 'playwright', tools: [{ name: 'browser_navigate', inputSchema: { type: 'object' } }] } }),
    () => pcallTool.callToolNamed('hub_mcp_list_tools', { server: 'playwright' }, { parentAgentSessionId: CALLER }),
  );
  assert.equal(listed.calls.length, 1);
  assert.equal(listed.calls[0].callerSessionId, CALLER);
  assert.equal(listed.calls[0].op, 'mcp.list');
  assert.deepEqual(listed.calls[0].args, { server: 'playwright' });
  assert.equal(listed.calls[0].deadlineMs, 25000, 'a 25 s bridge deadline + the 2 s grace stays under 30 s');
  assert.match(listed.result.response.result.content[0].text, /browser_navigate/);

  const called = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: { content: [{ type: 'text', text: 'http://localhost:3456/' }], isError: false } }),
    () => pcallTool.callToolNamed('hub_mcp_call', { server: 'playwright', tool: 'browser_navigate', arguments: { url: 'http://localhost:3456/' } }, { parentAgentSessionId: CALLER }),
  );
  assert.equal(called.calls[0].op, 'mcp.call');
  assert.deepEqual(called.calls[0].args, {
    server: 'playwright',
    tool: 'browser_navigate',
    arguments: { url: 'http://localhost:3456/' },
  });
  assert.equal(called.calls[0].deadlineMs, 25000);
  assert.equal(called.result.response.result.isError, undefined, 'a successful call is not an error');
});

test('a browser-tier refusal tells the agent to ask the user for the browser grant', async () => {
  await pcallTool.withStubbedBridge(
    () => ({ ok: false, error: { code: 'hub_grant_required', message: 'browser is not granted for session s1', tier: 'browser', pendingId: 'p-browser', servingName: 'Box A' } }),
    async () => {
      const result = await pcallTool.callToolNamed('hub_mcp_call', { server: 'playwright', tool: 'browser_navigate' }, { parentAgentSessionId: CALLER });
      assert.equal(result.response.result.isError, true);
      const text = result.response.result.content[0].text;
      assert.match(text, /hub_grant_required/);
      // The hint names the serving machine + the ask id and never the Machines page.
      // The ask is named the card's way and the agent is pointed at memda_owner_ask_status.
      assert.match(text, /The ask is waiting on Box A: ask #p-browser in the CTM need-you inbox\. Do not re-call before the owner approves — call memda_owner_ask_status \{"ref":"p-browser","machine":"Box A","wait_s":60\} with wait_s instead of re-calling\./);
      assert.equal(/session toolbar or Machines page/.test(text), false, 'the old pointer is gone');
    },
  );
});

test('an unknown hub MCP server surfaces mcp_server_not_allowed from CTM', async () => {
  await pcallTool.withStubbedBridge(
    () => ({ ok: false, error: { code: 'mcp_server_not_allowed', message: "MCP server 'shell' is not in the hub allowlist" } }),
    async () => {
      const result = await pcallTool.callToolNamed('hub_mcp_list_tools', { server: 'shell' }, { parentAgentSessionId: CALLER });
      assert.equal(result.response.result.isError, true);
      assert.match(result.response.result.content[0].text, /mcp_server_not_allowed/);
    },
  );
});

test('tools/list serves hub_put_file with the documented schema and the DESTRUCTIVE hints', async () => {
  const shown = pcallTool.listToolNames({});
  assert.ok(shown.includes('hub_put_file'), 'the tool is served by default');

  const tool = S.MCP_TOOLS.find((entry) => entry.name === 'hub_put_file');
  assert.ok(tool, 'hub_put_file is in MCP_TOOLS');
  assert.deepEqual(tool.inputSchema.required, ['path']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['force', 'machine', 'name', 'overwrite', 'path']);
  assert.equal(tool.inputSchema.properties.overwrite.type, 'boolean');
  // The SAME DESTRUCTIVE hints `hub_exec` carries: a put writes on the target machine (the title is
  // derived per name, so only the four hints are compared).
  const hintsOf = (entry) => ({
    readOnlyHint: entry.annotations.readOnlyHint,
    destructiveHint: entry.annotations.destructiveHint,
    idempotentHint: entry.annotations.idempotentHint,
    openWorldHint: entry.annotations.openWorldHint,
  });
  assert.deepEqual(hintsOf(tool), hintsOf(S.MCP_TOOLS.find((entry) => entry.name === 'hub_exec')));
  assert.equal(tool.annotations.destructiveHint, true);
  assert.equal(tool.annotations.readOnlyHint, false);

  // The `hub_` prefix covers it — hiding the family hides hub_put_file too, and nothing else.
  const hidden = pcallTool.listToolNames({ hideTools: new Set(S.HUB_NAMES) });
  assert.ok(!hidden.includes('hub_put_file'), 'hub_put_file is hidden with the other hub_* tools');
  assert.equal(hidden.length, shown.length - S.HUB_NAMES.length, 'exactly the hub_* family goes');

  // ...and the real probe (a machine that shares a pool with nobody) produces that same hidden set.
  const stub = pcallTool.withStatusStub({ role: 'none', hubs: [], poolMembers: 0, session: null });
  try {
    const { hide } = await S.hubBridgeClient.resolveHideTools({ tools: S.MCP_TOOLS, env: {}, sessionId: 'sess-put' });
    assert.ok(hide.has('hub_put_file'), 'resolveHideTools hides hub_put_file');
    assert.equal(hide.size, S.HUB_NAMES.length, 'the whole hub_* family, and nothing else');
  } finally { stub.restore(); }
});

test('one /put body reaches the bridge, with the caller id and the machine top-level', async () => {
  const { calls, result } = await pcallTool.withStubbedPut(
    () => ({
      ok: true,
      result: { path: '/Users/example/.memda/data/hub-inbox/sess-1/a.tgz', bytes: 12, sha256: 'ab', machine: 'box-b', chunks: 1 },
    }),
    () => pcallTool.callToolNamed('hub_put_file', { path: '/tmp/a.tgz', name: 'a.tgz', machine: 'box-b', overwrite: true },
      { parentAgentSessionId: CALLER }),
  );

  assert.equal(calls.length, 1, 'exactly one request');
  assert.deepEqual(calls[0], {
    callerSessionId: CALLER,
    sourcePath: '/tmp/a.tgz',
    name: 'a.tgz',
    machine: 'box-b',
    overwrite: true,
  });

  const parsed = JSON.parse(result.response.result.content[0].text);
  assert.equal(parsed.result.path, '/Users/example/.memda/data/hub-inbox/sess-1/a.tgz');
  assert.equal(result.response.result.isError, undefined, 'a successful put is not an error');
});

test('overwrite defaults to false and `name`/`machine` stay optional', async () => {
  const { calls } = await pcallTool.withStubbedPut(
    () => ({ ok: true, result: { path: '/tmp/x', bytes: 0, sha256: 'e3b0', machine: 'box-b', chunks: 1 } }),
    () => pcallTool.callToolNamed('hub_put_file', { path: '/tmp/a.tgz' }, { parentAgentSessionId: CALLER }),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].overwrite, false, 'overwrite is opt-in');
  assert.equal(calls[0].name, undefined);
  assert.equal(calls[0].machine, undefined, 'undefined machine is dropped by JSON.stringify -> the bridge default');
});

test('a hub_grant_required refusal names the code and asks for the exec grant once', async () => {
  const refusal = { ok: false, error: { code: 'hub_grant_required', message: 'no exec grant for this session', tier: 'exec', pendingId: 'p-put', servingName: 'Box A' } };
  await pcallTool.withStubbedPut(() => refusal, async () => {
    const result = await pcallTool.callToolNamed('hub_put_file', { path: '/tmp/a.tgz' }, { parentAgentSessionId: CALLER });
    assert.equal(result.response.result.isError, true);
    const text = result.response.result.content[0].text;
    assert.match(text, /hub_grant_required/);
    // The hint names the serving machine + the ask id, never the Machines page.
    // The ask is named the card's way and the agent is pointed at memda_owner_ask_status.
    assert.match(text, /The ask is waiting on Box A: ask #p-put in the CTM need-you inbox\. Do not re-call before the owner approves — call memda_owner_ask_status \{"ref":"p-put","machine":"Box A","wait_s":60\} with wait_s instead of re-calling\./);
    assert.equal(/session toolbar or Machines page/.test(text), false, 'the old pointer is gone');

    // The thrown error itself carries CTM's code and the whole bridge body (never a local fallback).
    await assert.rejects(
      () => S.hubBridgeClient.putHubFile({ path: '/tmp/a.tgz' }, 'sess-1'),
      (error) => {
        assert.equal(error.code, 'hub_grant_required');
        assert.equal(error.body.error.tier, 'exec');
        assert.match(error.message, /The ask is waiting on Box A: ask #p-put/);
        return true;
      },
    );
  });
});

test('without a caller session hub_put_file refuses with caller_unresolved and never posts', async () => {
  const { calls, result } = await pcallTool.withStubbedPut(
    () => ({ ok: true, result: {} }),
    () => pcallTool.callToolNamed('hub_put_file', { path: '/tmp/a.tgz' }, {}),
  );
  assert.deepEqual(calls, [], 'nothing is posted without a caller');
  assert.equal(result.response.result.isError, true);
  assert.match(result.response.result.content[0].text, /caller_unresolved/);
});

test('callHubPut POSTs /api/hub-bridge/put through the shared transport and never throws', async () => {
  const calls = [];
  const original = globalThis.fetch;
  const env = { CTM_API_BASE_URL: 'http://ctm.test:9999', CTM_TOKEN: 'tok' };
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, text: async () => JSON.stringify({ ok: true, result: { path: '/tmp/x', bytes: 1, sha256: 'a', machine: 'm', chunks: 1 } }) };
  };
  const put = { callerSessionId: 'sess-1', sourcePath: '/tmp/a.tgz', name: 'a.tgz', machine: 'box-b', overwrite: true };
  try {
    const bridge = await S.hubBridgeClient.callHubPut(put, env);
    assert.equal(bridge.ok, true, 'the bridge body is resolved verbatim');
    assert.equal(calls.length, 1, 'exactly one HTTP request');
    assert.equal(calls[0].url, 'http://ctm.test:9999/api/hub-bridge/put');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer tok');
    assert.deepEqual(JSON.parse(calls[0].options.body), put);

    // A transport fault is the named `hub_unreachable`, never a throw.
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const failed = await S.hubBridgeClient.callHubPut(put, env);
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'hub_unreachable');
    assert.match(failed.error.message, /ECONNREFUSED/);
  } finally { globalThis.fetch = original; }
});

test('a transport-level hub_unreachable reaches the tool as its own code', async () => {
  await pcallTool.withStubbedPut(
    () => ({ ok: false, error: { code: 'hub_unreachable', message: 'deadline' } }),
    async () => {
      const result = await pcallTool.callToolNamed('hub_put_file', { path: '/tmp/a.tgz' }, { parentAgentSessionId: CALLER });
      assert.equal(result.response.result.isError, true);
      assert.match(result.response.result.content[0].text, /hub_unreachable: deadline/);
    },
  );
});

test('the stdio proxy table gives hub_put_file 605000 ms', () => {
  const fs = require('node:fs');
  // The table is a frozen-file constant inside the stdio executable, so the wiring is pinned at the
  // source: 600000 box-driver deadline + 2000 client grace + 3000 HTTP grace. require.resolve names
  // the module the way the code does, so no directory layout is spelled here.
  const source = require('../../helpers/source-slice').readLogicalSource(S.__require.resolve('../bin/memda-mcp-stdio.js'));
  assert.match(source, /hub_put_file: 605000,/, 'hub_put_file is in TOOL_PROXY_TIMEOUTS_MS at 605000');
});

test('the box-context block names the hub_* tool family, stays within the cap and keeps the down-link line', () => {
  const block = S.PROTOCOL.buildBoxContextBlock({ boxName: 'x'.repeat(20), hubName: 'y'.repeat(20), hubConnected: false });
  assert.ok(block.length <= S.PROTOCOL.BOX_CONTEXT_MAX_CHARS, `block is ${block.length} chars (cap 600)`);
  // The block no longer enumerates the host tools by name (the 36 chars that bought the
  // down-state sentence went there); it names the `hub_* tools` family instead.
  assert.ok(block.includes('hub_* tools'), 'the block names the hub_* tool family');
  // The connect-time clause is appended after
  // the down sentence, so the block ENDS with the down sentence followed by the clause. Their 20-char
  // names still fit (the block is 568 chars), so nothing yields here -- both are on the exact tail.
  assert.ok(block.endsWith(S.PROTOCOL.BOX_LIVE_STATE_CLAUSE), `the connect-time clause is the tail: ${JSON.stringify(block.slice(-40))}`);
  assert.ok(
    block.endsWith(' Hub down; members still go direct (else peer_unreachable).' + S.PROTOCOL.BOX_LIVE_STATE_CLAUSE),
    `the down sentence immediately precedes the clause: ${JSON.stringify(block.slice(-40))}`,
  );
});

test('the description steers agents away from Taildrop, scp and hub_exec heredocs', () => {
  const tool = S.MCP_TOOLS.find((entry) => entry.name === 'hub_put_file');
  assert.ok(tool.description.includes('never Taildrop'), 'the description says "never Taildrop"');
  assert.match(tool.description, /tailscale file cp/);
  assert.match(tool.description, /writing files through hub_exec/);
  assert.match(tool.description, /approve 'exec'/);
});

// =============================================================================================
// The `machine` target is a
// TOP-LEVEL field of the bridge body (never an op arg), so a box that holds links to several hubs —
// a trusted pool — can name the one that must answer.
// =============================================================================================

test('every hub_* tool sends `machine` top-level, and never inside the op args', async () => {
  const cases = [
    ['hub_session_read', { ref: S.REF, machine: 'Box A' }, 'session.read'],
    ['hub_read_file', { path: '/etc/hosts', machine: 'box a' }, 'fs.read'],
    ['hub_list', { path: '/tmp', machine: 'box-a-id' }, 'fs.list'],
    ['hub_exec', { command: 'hostname', machine: 'Box A' }, 'exec'],
    ['hub_machine_state', { machine: 'Box A' }, 'machine.state'],
    ['hub_mcp_list_tools', { server: 'playwright', machine: 'Box A' }, 'mcp.list'],
    ['hub_mcp_call', { server: 'playwright', tool: 'browser_navigate', machine: 'Box A' }, 'mcp.call'],
  ];
  for (const [name, args, op] of cases) {
    const { calls } = await pcallTool.withStubbedBridge(
      () => ({ ok: true, result: {} }),
      () => pcallTool.callToolNamed(name, args, { parentAgentSessionId: CALLER }),
    );
    assert.equal(calls.length, 1, `${name} calls the bridge once`);
    assert.equal(calls[0].op, op);
    assert.equal(calls[0].machine, args.machine, `${name} names the target machine on the body`);
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0].args, 'machine'), false,
      `${name} must not smuggle the routing field into the op args`);
  }
});

test('hub_machine_state maps include:["diagnostics"] to machine.diagnostics and nothing else', () => {
  const map = (args) => S.hubBridgeClient.HUB_TOOL_OPS.hub_machine_state(args);
  assert.deepEqual(map({ machine: 'M' }), { op: 'machine.state', opArgs: {}, deadlineMs: 30000 });
  assert.deepEqual(map({ machine: 'M', include: ['diagnostics'] }), { op: 'machine.diagnostics', opArgs: {}, deadlineMs: 30000 });
  assert.deepEqual(map({ machine: 'M', include: ['diagnostics'], deadline_ms: 1234 }), { op: 'machine.diagnostics', opArgs: {}, deadlineMs: 1234 });
  for (const include of [['other'], [], 'diagnostics', undefined]) {
    assert.equal(map({ machine: 'M', include }).op, 'machine.state', `include=${JSON.stringify(include)} stays machine.state`);
  }
});

test('the machine parameter is documented on every hub_* tool', () => {
  const hubTools = S.MCP_TOOLS.filter((tool) => tool.name.startsWith('hub_'));
  assert.equal(hubTools.length, 8, 'the hub_* family is exactly the eight tools');
  const DOC = "Target machine (instance id, display name, relay name or 'coordinator'). Default: the hub "
    + 'that created this session; pass it to choose another connected machine.';
  // On the three RELAYABLE tools `machine` may name ANY pool member, reached
  // through the hub — the text must say so plainly. The three hub-only tools keep the same text.
  // The
  // four host tools' `machine` now spells out the hub case (a session on a hub MUST pass it) and
  // rejects ssh outright ("never ssh"), instead of "do not ssh through the hub".
  // The two
  // INVENTED example names are gone — they read as a real pool this
  // machine may not have, and a reader could take them as the whole set. The one true source of
  // names is the session's own Machine context line, so the text points there instead.
  const RELAY_DOC = 'Which machine runs this. Required on a hub session (a machine with no hub of its own '
    + "that dials pool members): name any pool member (instance id, display name, relay name or 'coordinator', "
    + 'as listed in the Machine context line). Default on a box session: the hub that created it. A member '
    + 'that is not your hub is reached directly (its LAN address or relay) and through the hub only as a '
    + "fallback; the command runs ON that member as that member's user. Use this instead of ssh -- never "
    + 'ssh to a pool member.';
  // The read-tier
  // `machine.state` op is relayable too, so `hub_machine_state` joins the relay-DOC set.
  const RELAY_TOOLS = new Set(['hub_exec', 'hub_read_file', 'hub_list', 'hub_put_file', 'hub_machine_state']);
  for (const tool of hubTools) {
    const machine = tool.inputSchema.properties.machine;
    assert.ok(machine, `${tool.name} documents a machine parameter`);
    assert.equal(machine.type, 'string');
    assert.equal(machine.description, RELAY_TOOLS.has(tool.name) ? RELAY_DOC : DOC,
      `${tool.name}'s machine description is ${RELAY_TOOLS.has(tool.name) ? 'the relay' : 'the direct'} one`);
  }
  // `ref`/`path`/`command`/`server` stay the only REQUIRED fields — machine is always optional.
  for (const tool of hubTools) {
    assert.equal(tool.inputSchema.required.includes('machine'), false, `${tool.name}: machine is optional`);
  }
});

// =============================================================================================
// `hub_machine_state` — the read-tier `machine.state` op. It takes NO argument (an argument would
// make it exec again), so the op's args are always `{}`; the target machine rides the body's
// top-level `machine`, exactly like every other hub_* tool.
// =============================================================================================

test('hub_machine_state posts machine.state with {} args and the top-level machine', async () => {
  const state = { instanceId: 'i', displayName: 'D', at: 1, ctm: { build: null, version: null }, repo: {}, errors: {} };
  const { calls, result } = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: state }),
    () => pcallTool.callToolNamed('hub_machine_state', { machine: 'M' }, { parentAgentSessionId: CALLER }),
  );
  assert.equal(calls.length, 1, 'one bridge call');
  assert.equal(calls[0].op, 'machine.state', 'the op is machine.state');
  assert.deepEqual(calls[0].args, {}, 'the op takes no arguments at all');
  assert.equal(calls[0].machine, 'M', 'machine is a TOP-LEVEL routing field, as on every hub_* tool');
  assert.equal(calls[0].callerSessionId, CALLER, 'the caller identity is the landing tools\' one');
  assert.equal(calls[0].deadlineMs, 30000, 'the read-family deadline, the same hub_read_file / hub_list use');

  const parsed = JSON.parse(result.response.result.content[0].text);
  assert.deepEqual(parsed.result, state, 'the MachineState body is relayed unchanged');
  assert.equal(parsed.coverage, undefined, 'a fixed snapshot carries no coverage envelope (NON_READER_TOOLS)');
  assert.equal(result.response.result.isError, undefined, 'a successful read is not an error');
});

test('with no argument object the op still gets {} (never undefined args)', async () => {
  const { calls } = await pcallTool.withStubbedBridge(
    () => ({ ok: true, result: {} }),
    () => pcallTool.callToolNamed('hub_machine_state', undefined, { parentAgentSessionId: CALLER }),
  );
  assert.equal(calls.length, 1, 'one bridge call');
  assert.deepEqual(calls[0].args, {});
  assert.equal(calls[0].machine, undefined, 'no machine means the hub that created this session');
});

test('the contract entry is a read-only closed-world read, and its stdio deadline outlasts the grace', () => {
  const tool = S.MCP_TOOLS.find((entry) => entry.name === 'hub_machine_state');
  assert.ok(tool, 'hub_machine_state is in MCP_TOOLS');
  assert.deepEqual(tool.inputSchema.required, [], 'it takes no required argument');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['force', 'include', 'machine']);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.idempotentHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
  assert.match(tool.description, /Read-only; no exec grant needed/, 'the description says it needs no grant');
  assert.match(tool.description, /Never ssh to a pool member/);

  const fs = require('node:fs');
  // Same source pin as above: `require.resolve` names the stdio executable the way the code
  // does, so no directory layout is spelled in the test.
  const source = require('../../helpers/source-slice').readLogicalSource(S.__require.resolve('../bin/memda-mcp-stdio.js'));
  assert.match(source, /hub_machine_state: 34000,/, 'the stdio proxy deadline is in the timeout table');
});

// =============================================================================================
// `memda_owner_presence` acts as the caller. Its behaviour lives in its own lib
// module (lib/owner-presence-mcp-tools.js), but the session it reads for — and relays for — is the
// one the stdio proxy injects, so the gate entry below is load-bearing: without it the tool would
// answer `caller_unresolved` in production and never pay the relay round trip at all.
// =============================================================================================

test('the stdio proxy injects the caller identity for memda_owner_presence', () => {
  const { CALLER_IDENTITY_TOOLS, attachDelegateCallerContext } = require('../../../llm/worker-mcp-routing');
  assert.ok(CALLER_IDENTITY_TOOLS.has('memda_owner_presence'),
    'CALLER_IDENTITY_TOOLS (the injection gate) names memda_owner_presence');
  const call = (args) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'memda_owner_presence', arguments: args } });
  // The proxy-resolved identity wins over one supplied in the args — the source message is untouched.
  const spoofed = call({ parent_agent_session_id: 'spoofed', machine: 'M' });
  assert.equal(attachDelegateCallerContext(spoofed, CALLER).params.arguments.parent_agent_session_id, CALLER,
    'the proxy identity wins over a supplied one');
  assert.equal(spoofed.params.arguments.parent_agent_session_id, 'spoofed', 'the source message is untouched');
  // No argument object at all still gets one, exactly as the hub_* tools do.
  assert.equal(attachDelegateCallerContext(call(undefined), CALLER).params.arguments.parent_agent_session_id, CALLER);
  // A non-string claim is never rewritten into an identity, and an unresolved caller injects nothing
  // (the tool names the refusal itself rather than inventing a session).
  const nonString = call({ parent_agent_session_id: 42 });
  assert.equal(attachDelegateCallerContext(nonString, CALLER), nonString, 'a non-string claim is left alone');
  const blank = call({ machine: 'M' });
  assert.equal(attachDelegateCallerContext(blank, ''), blank, 'no resolved caller means no injected field');
});

// =============================================================================================
// The visibility gate is PER SESSION. It lists every hub_* tool when the box CTM reports a
// creator-hub record for this session or role:'box', and hides them only for a session CTM says is
// not a box session. `poolMembers` gates NOTHING (the old rule hid every tool on a real box, which
// reports poolMembers: 0 while connected).
// =============================================================================================

S.PROTOCOL = require('../../../mcp-protocol-contract');

S.HUB_NAMES = S.MCP_TOOLS.filter((tool) => tool.name.startsWith('hub_')).map((tool) => tool.name);

test.beforeEach(() => S.hubBridgeClient._resetForTests());

test('role "box" with poolMembers 0 lists all eight hub_* tools', async () => {
  const stub = pcallTool.withStatusStub({ role: 'box', hubs: [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub B', connected: true }], poolMembers: 0 });
  try {
    const hide = await S.hubBridgeClient.hideTools({ sessionId: 'sess-1', env: {} });
    assert.equal(hide.size, 0, 'a box session lists every hub_* tool even at poolMembers 0');
    assert.equal(stub.calls.length, 1, 'exactly one probe');
    assert.match(stub.calls[0], /\?session=sess-1$/, 'the probe names this session');
    const listed = pcallTool.listToolNames({ hideTools: hide });
    for (const name of S.HUB_NAMES) assert.ok(listed.includes(name), `${name} is listed`);
  } finally { stub.restore(); }
});

test('a creator-hub record lists them even when role is "none" and the hub is down', async () => {
  const stub = pcallTool.withStatusStub({
    role: 'none',
    hubs: [],
    poolMembers: 0,
    session: { hubInstanceId: 'h', hubDisplayName: 'H', connected: false },
  });
  try {
    const hide = await S.hubBridgeClient.hideTools({ sessionId: 'sess-2', env: {} });
    assert.equal(hide.size, 0, 'session.hubInstanceId is the per-session fact');
  } finally { stub.restore(); }
});

test('no record hides them, and a hidden answer is re-probed only after HIDE_RECHECK_MS', async () => {
  const stub = pcallTool.withStatusStub({ role: 'none', hubs: [], poolMembers: 3, session: null });
  try {
    let clock = 0;
    const now = () => clock;
    const options = { sessionId: 'sess-3', env: {}, now };
    const hidden = await S.hubBridgeClient.hideTools(options);
    assert.equal(hidden.size, 8, 'a non-box session with no record hides the whole hub_* family');
    assert.equal(S.hubBridgeClient.HIDE_RECHECK_MS, 30000, 'the re-check interval is the mesh tick');

    stub.state.body = { role: 'box', hubs: [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub B', connected: true }], poolMembers: 3 };
    clock = 29000;
    const stillHidden = await S.hubBridgeClient.hideTools(options);
    assert.equal(stillHidden.size, 8, 'at +29 s the memoised hidden answer stands');
    assert.equal(stub.calls.length, 1, '...and no second probe was made');

    clock = 30000;
    const visible = await S.hubBridgeClient.hideTools(options);
    assert.equal(visible.size, 0, 'at +30 s the next call re-probes and lists them');
    assert.equal(stub.calls.length, 2, 'exactly one re-probe');
  } finally { stub.restore(); }
});

test('CTM unreachable (status null) lists them, and a call then fails by name', async () => {
  const stub = pcallTool.withStatusStub(null);
  try {
    const hide = await S.hubBridgeClient.hideTools({ sessionId: 'sess-4', env: {} });
    assert.equal(hide.size, 0, 'an unreachable CTM lists the tools');
  } finally { stub.restore(); }
  assert.equal(await S.hubBridgeClient.isBoxSession(undefined), true);
  assert.equal(S.hubBridgeClient.isBoxSession(null), true, 'null status is the unknown case, which lists');
  assert.equal(S.hubBridgeClient.isBoxSession('nope'), true, 'a non-object status lists');
  assert.equal(S.hubBridgeClient.isBoxSession({ hubs: [] }), true, 'no `role` key lists');
  assert.equal(S.hubBridgeClient.isBoxSession({ role: 'none', session: null }), false, 'role none + no record hides');
});

test('a 16-row role x session x null-status x poolMembers matrix — poolMembers never decides', async () => {
  const hub = { hubInstanceId: 'hub-1', hubDisplayName: 'Hub B', connected: true };
  const rows = [];
  for (const role of ['box', 'none']) {
    for (const session of [hub, null]) {
      for (const nullStatus of [false, true]) {
        for (const poolMembers of [0, 3]) rows.push({ role, session, nullStatus, poolMembers });
      }
    }
  }
  assert.equal(rows.length, 16);
  const seen = new Map();
  for (const row of rows) {
    const stub = pcallTool.withStatusStub(row.nullStatus
      ? null
      : { role: row.role, hubs: row.session ? [hub] : [], poolMembers: row.poolMembers, session: row.session });
    try {
      const { hide, status } = await S.hubBridgeClient.resolveHideTools({
        tools: S.MCP_TOOLS,
        env: {},
        sessionId: 'sess-matrix',
      });
      const expectedListed = row.nullStatus || row.role === 'box' || Boolean(row.session);
      assert.equal(hide.size === 0, expectedListed,
        `role=${row.role} session=${row.session ? 'record' : 'null'} null=${row.nullStatus} pool=${row.poolMembers}`);
      assert.equal(status === null, row.nullStatus, 'the raw status is passed through');
      // Pool size must not move the outcome: same role/session/null, both pool sizes agree.
      const key = `${row.role}|${row.session ? 1 : 0}|${row.nullStatus}`;
      if (seen.has(key)) assert.equal(seen.get(key), hide.size === 0, 'poolMembers changed the outcome');
      seen.set(key, hide.size === 0);
    } finally { stub.restore(); }
  }
});

test('200 concurrent hidden probes make exactly one status call', async () => {
  const stub = pcallTool.withStatusStub({ role: 'none', hubs: [], poolMembers: 0, session: null });
  try {
    const results = await Promise.all(Array.from({ length: 200 }, () => S.hubBridgeClient.hideTools({ sessionId: 'sess-conc', env: {} })));
    assert.equal(stub.calls.length, 1, 'one in-flight probe is shared by every caller');
    for (const hide of results) assert.equal(hide.size, 8, 'every caller sees the same hidden set');
  } finally { stub.restore(); }
});

test('the gate never reads poolMembers (contract pin)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(S.__dirname, '..', 'memory', 'hub-bridge-client.js'), 'utf8');
  const gate = source.slice(source.indexOf('function isBoxSession'), source.indexOf('function _probe'));
  assert.ok(gate.includes('isBoxSession'), 'the gate region was located');
  assert.equal(/poolMembers/.test(gate), false, 'the visibility gate must never read poolMembers');
});

// =============================================================================================
// "where you run". A box session's initialize instructions start with one
// block of at most BOX_CONTEXT_MAX_CHARS characters naming the box and the hub. The cap grew from 560
// to 600 when the presence pointer was added to the tail; every
// other session is byte-identical to today's output.
// =============================================================================================

S.INITIALIZE = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };

test('a box status prepends the <=600-char machine-context block, naming both display names', () => {
  const hubContext = { boxName: "Box One", hubName: 'Hub B', hubConnected: true };
  const instructions = pcallTool.instructionsFor({ leadGuidance: { explore: 'on' }, hubContext });
  const block = instructions.split('\n\n')[0];
  assert.ok(instructions.startsWith("Machine context: this session runs on the box '"), instructions.slice(0, 60));
  assert.ok(block.includes("Box One"), 'the box display name is named');
  assert.ok(block.includes('Hub B'), 'the hub display name is named');
  assert.ok(block.length <= S.PROTOCOL.BOX_CONTEXT_MAX_CHARS, `block is ${block.length} chars`);
  assert.equal(instructions, `${block}\n\n${S.PROTOCOL.buildServerInstructions({ explore: 'on' })}`);
  // Naming `hub_put_file` costs 36 characters, so the cap moved 512 -> 560.
  // The tail's presence pointer takes a gap + down-link block to 572 characters, so
  // the cap moves 560 -> 600 and the direct sentence stays whole there (the direct-sentence pin).
  assert.equal(S.PROTOCOL.BOX_CONTEXT_MAX_CHARS, 600);
  // A box session is told its own reader spans the pool, before the hub tools.
  assert.match(block, /memda_get_session takes a session link or id from any machine;/);
  assert.ok(block.indexOf('memda_get_session') < block.indexOf('hub_session_read'), 'the pool fact comes first');

  // The block is capped even with 200-character names (length pin).
  const long = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b'.repeat(200), hubName: 'h'.repeat(200), hubConnected: false });
  assert.ok(long.length <= 600, `200-char names still cap at 600 (got ${long.length})`);
  assert.ok(long.startsWith("Machine context: this session runs on the box '"));
  // With names this long the head CLIPS them to make room for the reserved
  // tail, so the names stay bounded by BOX_CONTEXT_NAME_MAX_CHARS and the final cap never cuts the tail.
  const names = long.match(/the box '([^']*)'; the hub is '([^']*)'/);
  assert.ok(names && names[1].length <= 48 && names[2].length <= 48,
    `names stay bounded by 48 characters (got ${names && names[1].length}/${names && names[2].length})`);
  assert.ok(long.endsWith(S.PROTOCOL.BOX_LIVE_STATE_CLAUSE), 'the connect-time clause survives the name bound');

  // A down link is said plainly; a connected one is not mentioned.
  assert.match(S.PROTOCOL.buildBoxContextBlock({ boxName: 'B', hubName: 'H', hubConnected: false }), /Hub down; members still go direct/);
  assert.equal(/hub link is down/.test(S.PROTOCOL.buildBoxContextBlock({ boxName: 'B', hubName: 'H', hubConnected: true })), false);
});

// =============================================================================================
// The MCP `initialize` instructions are sent ONCE per connection, so the machine state they name
// is connect-time. The header says so and points at the per-prompt `Situation` notice CTM delivers.
// The clause is RESERVED like the other fixed prose (it is part of the block's tail / hub tail), so the
// member list -- already able to collapse to `+N more` -- is what yields at BOX_CONTEXT_MAX_CHARS.
// =============================================================================================

test('the box block and the hub block both END with the connect-time clause', () => {
  const CLAUSE = S.PROTOCOL.BOX_LIVE_STATE_CLAUSE;
  assert.equal(typeof CLAUSE, 'string', 'the clause is an exported string constant');
  assert.equal(CLAUSE, ' This is connect-time; live state: the "Situation" notice.');

  const box = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: ['M'] });
  assert.ok(box.endsWith(CLAUSE), `box block must end with the clause: ${JSON.stringify(box.slice(-120))}`);

  const hub = S.PROTOCOL.buildBoxContextBlock({ kind: 'hub', selfName: 'Hub', members: ['box-a'] });
  assert.ok(hub.endsWith(CLAUSE), `hub block must end with the clause: ${JSON.stringify(hub.slice(-120))}`);
});

test('a 12-member roster at the cap keeps the clause and stays within BOX_CONTEXT_MAX_CHARS', () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  // A 12-member decorated roster (aliases long enough that the list must shrink): the
  // member list is the part that yields, so the reserved clause is still present and complete.
  const members = Array.from({ length: 12 }, (_, i) => ({
    name: `member-${i}-${'z'.repeat(11)}`, aliases: [`alias-${i}-${'y'.repeat(18)}`], coordinator: i === 0,
  }));
  const block = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: members });
  assert.ok(block.length <= MAX, `block is ${block.length} chars (max ${MAX})`);
  assert.ok(block.includes(S.PROTOCOL.BOX_LIVE_STATE_CLAUSE), 'the clause survives at the cap (the member list collapses first)');
  assert.ok(block.endsWith(S.PROTOCOL.BOX_LIVE_STATE_CLAUSE), 'and it is the last thing in the block');
});

test('the hub-down block still contains the down sentence', () => {
  const block = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', hubConnected: false, relayMembers: ['M'] });
  assert.ok(block.includes('Hub down; members still go direct (else peer_unreachable).'),
    `the down sentence survives: ${JSON.stringify(block.slice(-160))}`);
  assert.ok(block.endsWith(S.PROTOCOL.BOX_LIVE_STATE_CLAUSE), 'and the connect-time clause still closes the block');
});

test('a reach-gap + hub-fact + down block stays within the cap and still ends with the clause', () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  // The pathological case: the fixed head prose alone (~276 chars) plus a reach-gap
  // clause plus a hub-fact clause plus the down tail exceeds the cap even at zero-length names, so the
  // clauses yield to the reserved tail (a clause is dropped whole, never cut). The two hard promises
  // hold: the block is <= BOX_CONTEXT_MAX_CHARS, and it ends with the connect-time clause.
  const block = S.PROTOCOL.buildBoxContextBlock({
    boxName: 'b',
    hubName: 'h',
    hubConnected: false,
    relayMembers: Array.from({ length: 30 }, (unused, i) => `member-with-a-long-name-${i}`),
    reachGaps: [{ name: 'box-c', fix: 'enroll box-c' }],
    hubFact: { subject: { display: 'box-a' }, state: 'down', expected_until: '2026-11-28T12:00:00.000Z' },
  });
  assert.ok(block.length <= MAX, `block is ${block.length} chars (max ${MAX})`);
  assert.ok(block.endsWith(S.PROTOCOL.BOX_LIVE_STATE_CLAUSE),
    `the connect-time clause survives the pathological case: ${JSON.stringify(block.slice(-90))}`);
});

test('a non-box session serves today\'s bytes on both the explore-on and no-leadGuidance paths', () => {
  assert.equal(pcallTool.instructionsFor({}), S.PROTOCOL.SERVER_INSTRUCTIONS);
  assert.equal(pcallTool.instructionsFor({ hubContext: null }), S.PROTOCOL.SERVER_INSTRUCTIONS);
  assert.equal(pcallTool.instructionsFor({ leadGuidance: { explore: 'on' } }),
    `${S.PROTOCOL.SERVER_INSTRUCTIONS}\n\n${S.PROTOCOL.EXPLORE_GUIDANCE}`);
  assert.equal(pcallTool.instructionsFor({ leadGuidance: { explore: 'off' } }), S.PROTOCOL.SERVER_INSTRUCTIONS);
});

test('only a transport that asks for it advertises capabilities.tools.listChanged', () => {
  const proxy = S.PROTOCOL.handleProtocolMessage(S.INITIALIZE, { listChanged: true }).result.response.result;
  assert.equal(proxy.capabilities.tools.listChanged, true, 'the stdio proxy advertises the capability');

  const daemon = S.PROTOCOL.handleProtocolMessage(S.INITIALIZE, {}).result.response.result;
  assert.deepEqual(daemon.capabilities, S.PROTOCOL.CAPABILITIES, 'the daemon keeps today\'s capabilities');
  assert.equal(daemon.capabilities.tools.listChanged, undefined);

  const falsy = S.PROTOCOL.handleProtocolMessage(S.INITIALIZE, { listChanged: false }).result.response.result;
  assert.deepEqual(falsy.capabilities, S.PROTOCOL.CAPABILITIES, 'only === true flips it');
});

test('hidden -> visible writes one list_changed line and clears the timer', async () => {
  const stub = pcallTool.withStatusStub({ role: 'none', hubs: [], poolMembers: 0, session: null });
  const timers = pcallTool.fakeTimers();
  const writes = [];
  let clock = 0;
  try {
    const options = await S.hubBridgeClient.proxyInitializeOptions({
      writeMessage: (message) => writes.push(message),
      env: {},
      sessionId: 'sess-push',
      now: () => clock,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });
    assert.equal(options.listChanged, true, 'the proxy advertises the capability');
    assert.equal(options.hubContext, null, 'a hidden session has no hub context');
    assert.equal(timers.timers.length, 1, 'exactly one re-probe timer while hidden');
    assert.equal(timers.timers[0].ms, S.hubBridgeClient.HIDE_RECHECK_MS);
    assert.equal(timers.timers[0].unrefCalled, true, 'the timer never keeps the process alive');
    assert.deepEqual(writes, [], 'nothing is pushed while still hidden');

    stub.state.body = { role: 'box', hubs: [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub B', connected: true }], poolMembers: 0 };
    clock = 30000;
    await timers.timers[0].fn();
    assert.deepEqual(writes, [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }]);
    assert.equal(timers.timers[0].cleared, true, 'the interval is cleared after the one notification');

    // Nothing more after another 60 s — even a stale fire of the cleared interval writes nothing.
    clock = 90000;
    await timers.timers[0].fn();
    assert.equal(writes.length, 1, 'never a second notification');
    assert.equal(stub.calls.length, 2, 'and no probe after the visible answer (it is final)');
  } finally { stub.restore(); }
});

test('a session that is visible from the start arms no timer', async () => {
  const stub = pcallTool.withStatusStub({ role: 'box', hubs: [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub B', connected: true }], poolMembers: 0 });
  const timers = pcallTool.fakeTimers();
  const writes = [];
  try {
    const options = await S.hubBridgeClient.proxyInitializeOptions({
      writeMessage: (message) => writes.push(message),
      env: {},
      sessionId: 'sess-visible',
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });
    assert.equal(timers.timers.length, 0, 'no re-probe timer for a visible session');
    assert.deepEqual(writes, []);
    assert.equal(options.listChanged, true);
    assert.equal(options.hubContext.hubName, 'Hub B', 'the box context rides the same probe');
  } finally { stub.restore(); }
});

test('initialize probes status exactly once for both hubContext and the gate', async () => {
  const stub = pcallTool.withStatusStub({
    role: 'box',
    hubs: [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub B', connected: true }],
    poolMembers: 0,
    self: { instanceId: 'box-1', displayName: "Box One" },
  });
  try {
    const options = await S.hubBridgeClient.proxyInitializeOptions({ writeMessage: () => {}, env: {}, sessionId: 'sess-one' });
    assert.equal(stub.calls.length, 1, 'hubContext and hideTools share the one memoised probe');
    assert.deepEqual(options.hubContext, {
      boxName: "Box One", hubName: 'Hub B', hubConnected: true, relayMembers: [],
    });
  } finally { stub.restore(); }
});

test('boxContext is null when CTM names no hub, and the daemon path stays role-only', async () => {
  const stub = pcallTool.withStatusStub({ role: 'box', hubs: [{ hubInstanceId: 'hub-1', connected: true }], poolMembers: 0 });
  try {
    S.hubBridgeClient._resetForTests();
    assert.equal(await S.hubBridgeClient.boxContext({ sessionId: 'sess-noname', env: {} }), null,
      'a box with no reported display name yields no context block');
  } finally { stub.restore(); }

  const down = pcallTool.withStatusStub(null);
  try {
    S.hubBridgeClient._resetForTests();
    assert.equal(await S.hubBridgeClient.boxContext({ sessionId: 'sess-down', env: {} }), null,
      'the unknown case (CTM down) lists the tools but carries no names, so there is no block');
  } finally { down.restore(); }

  const second = pcallTool.withStatusStub({ role: 'none', hubs: [], poolMembers: 0, session: null });
  try {
    S.hubBridgeClient._resetForTests();
    const hide = await S.hubBridgeClient.hideTools({ tools: S.MCP_TOOLS, sessionId: '', env: {} });
    assert.equal(hide.size, 8, 'the daemon (sessionId "") gates on role alone');
  } finally { second.restore(); }
});


// =============================================================================================
// Cross-machine session context -- `memda_get_session`
// on a BOX session names a session it does not have. The local CTM read is the first answer; only
// its `found:false` miss asks the hub over the bridge (`session.context`), and the hub's answer —
// with its own `location`/`searched` — becomes the tool result. `ref` alone is enough: a session
// link from the hub needs no session_id. Nothing here opens a socket: mcp-server.js resolves the
// local reader, the status probe and the bridge transport on their module objects at call time.
// =============================================================================================


S.HUB_SESSION_REF = `http://localhost:3456/index.html#session=${HUB_SESSION_ID}`;
S.BOX_STATUS = { role: 'box', session: { hubInstanceId: 'hub-1', hubDisplayName: 'Hub B' } };

test('a box caller whose local CTM has the session never touches the bridge', async () => {
  const local = { ok: true, found: true, sessions: [{ ctm_session_id: SESSION_ID }], messages: [{ role: 'user', content: 'hi' }] };
  const { reads, probes, bridgeCalls, result } = await pcallTool.withBoxCaller({ local },
    () => pcallTool.callToolNamed('memda_get_session', { session_id: SESSION_ID }, { parentAgentSessionId: CALLER }));

  assert.equal(reads.length, 1, 'the local CTM read is the first and only answer');
  assert.equal(reads[0].session_id, SESSION_ID);
  assert.equal(probes.length, 0, 'a hit never even asks for the caller status');
  assert.equal(bridgeCalls.length, 0, 'and never opens the bridge');
  // The linked-source coverage envelope rides EVERY
  // memda_get_session answer — this local, no-bridge one included — so a complete read is classified
  // ok/empty instead of unknown. The envelope is additive: the CTM answer passes through
  // unchanged and `coverage` is added on top, which is precisely "the CTM answer, no bridge" — the
  // field is not the bridge and nothing here dials out. Pin the whole object, envelope included, so
  // any other change is still caught.
  assert.deepEqual(pcallTool.toolJson(result), {
    ...local,
    coverage: {
      anchor: { kind: 'memda_get_session', id: SESSION_ID },
      shape: 'page',
      fetched: { count: 1 },
      complete: true,
      gaps: [],
    },
  });
});
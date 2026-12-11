const S = require('../state');
const psetup = require('../parts/01-setup');
const assert = require('node:assert/strict');

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; S.beforeEach = __split_t.beforeEach; S.afterEach = __split_t.afterEach; }

{ const __split_t = require('../../../tests/helpers/reserved-ports'); S.pickPortNumber = __split_t.pickPortNumber; }




{ const __split_t = require('node:child_process'); S.spawnSync = __split_t.spawnSync; }
S.brain = require('../../../brain');
S.ctmSessionContext = require('../../../memory/ctm-session-context');
S.ctmContextClient = require('../../../memory/ctm-context-client');
{ const __split_t = require('../../../tests/helpers/stalled-embedder'); S.withStalledEmbedder = __split_t.withStalledEmbedder; }
S.conversationStoreV2 = require('@memda/ctm/lib/conversation-store-v2');
{ const __split_t = require('../../../tests/helpers/ctm-context-seed'); S.seedCtmContextDb = __split_t.seedCtmContextDb; }

S.testDir = undefined;

// --- Task 1: brain.searchMemories ---

S.describe('brain.searchMemories', () => {
  S.before(psetup.setup);
  S.after(psetup.teardown);

  S.it('returns memories matching query terms (AND logic)', () => {
    S.brain.insertMemory({ source: 'slack', source_id: 's1', memory_type: 'message', content: 'Meeting with Alice about the project notes', timestamp: new Date().toISOString() });
    S.brain.insertMemory({ source: 'slack', source_id: 's2', memory_type: 'message', content: 'Lunch plans for Friday', timestamp: new Date().toISOString() });
    S.brain.insertMemory({ source: 'email', source_id: 'e1', memory_type: 'email', content: 'Alice sent the project update', timestamp: new Date().toISOString() });

    const results = S.brain.searchMemories({ query: 'Alice project' });
    assert.equal(results.length, 2, 'should match 2 memories containing both Alice AND project');
    assert.ok(results.every(r => r.content.includes('Alice') && r.content.includes('project')));
  });

  S.it('returns empty array for no matches', () => {
    const results = S.brain.searchMemories({ query: 'nonexistent-term-xyz' });
    assert.deepStrictEqual(results, []);
  });

  S.it('respects limit parameter', () => {
    const results = S.brain.searchMemories({ query: 'Alice', limit: 1 });
    assert.ok(results.length <= 1);
  });

  S.it('filters by source, type, and timestamp range', () => {
    const results = S.brain.searchMemories({
      query: 'Alice',
      source: 'slack',
      memory_type: 'message',
      since: '2000-01-01T00:00:00.000Z',
      until: '2999-01-01T00:00:00.000Z',
    });
    assert.ok(results.length >= 1);
    assert.ok(results.every(r => r.source === 'slack' && r.memory_type === 'message'));
  });

  S.it('returns empty for empty/null query', () => {
    assert.deepStrictEqual(S.brain.searchMemories({ query: '' }), []);
    assert.deepStrictEqual(S.brain.searchMemories({ query: null }), []);
    assert.deepStrictEqual(S.brain.searchMemories({}), []);
  });
});

// --- Task 2: MCP Server handler ---

{ const __split_t = require('../../../mcp-server'); S.MCP_TOOLS = __split_t.MCP_TOOLS; S.executeTool = __split_t.executeTool; }

{ const __split_t = require('../../../tests/helpers/mcp-call'); S.callMcp = __split_t.callMcp; }

S.describe('MCP Server: initialize', () => {
  S.before(psetup.setup);
  S.after(psetup.teardown);

  S.it('responds to initialize with server info', async () => {
    const { status, body } = await S.callMcp({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    assert.equal(status, 200);
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, 1);
    assert.ok(body.result.serverInfo);
    assert.equal(body.result.serverInfo.name, 'memda');
    assert.ok(body.result.capabilities.tools);
    assert.ok(body.result.capabilities.resources);
    assert.ok(body.result.capabilities.prompts);
  });
});

S.describe('MCP Server: tools/list', () => {
  S.before(psetup.setup);
  S.after(psetup.teardown);

  S.it('returns tool definitions', async () => {
    const { body } = await S.callMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.ok(Array.isArray(body.result.tools));
    assert.ok(body.result.tools.length >= 5);
    const names = body.result.tools.map(t => t.name);
    assert.ok(names.includes('memda_route_query'));
    assert.ok(names.includes('memda_lookup_context'));
    assert.ok(names.includes('memda_context_hint'));
    assert.ok(names.includes('memda_user_profile'));
    assert.ok(names.includes('memda_postflight_check'));
    assert.ok(names.includes('memda_live_capabilities'));
    assert.ok(names.includes('memda_ctm_context'));
    assert.ok(names.includes('memda_ctm_remote_access_status'));
    assert.ok(names.includes('search_memories'));
    assert.ok(names.includes('remember'));
    assert.ok(names.includes('list_people'));
    assert.ok(names.includes('get_brief'));
    assert.ok(names.includes('ask_memda'));
    // The four delegated-worker tools, present with annotations and output schemas.
    assert.ok(names.includes('memda_list_worker_routes'));
    assert.ok(names.includes('memda_delegate_implementation'));
    assert.ok(names.includes('memda_worker_status'));
    assert.ok(names.includes('memda_resume_worker'));
    const searchMemories = body.result.tools.find(t => t.name === 'search_memories');
    const contextPack = body.result.tools.find(t => t.name === 'memda_context_pack');
    const lookupContext = body.result.tools.find(t => t.name === 'memda_lookup_context');
    const contextHint = body.result.tools.find(t => t.name === 'memda_context_hint');
    const liveCapabilities = body.result.tools.find(t => t.name === 'memda_live_capabilities');
    const listWorkerRoutes = body.result.tools.find(t => t.name === 'memda_list_worker_routes');
    const delegateImplementation = body.result.tools.find(t => t.name === 'memda_delegate_implementation');
    const workerStatus = body.result.tools.find(t => t.name === 'memda_worker_status');
    const resumeWorker = body.result.tools.find(t => t.name === 'memda_resume_worker');
    assert.match(searchMemories.description, /private\/user memory/);
    assert.match(searchMemories.description, /before public web search/);
    assert.match(contextPack.description, /prior attempts/);
    assert.equal(searchMemories.annotations.readOnlyHint, true);
    assert.ok(lookupContext.outputSchema);
    assert.ok(contextHint.outputSchema);
    assert.ok(liveCapabilities.outputSchema);
    assert.ok(searchMemories.outputSchema);

    // Annotations: list/status read-only, delegate/resume writes that
    // are neither destructive nor idempotent, none open-world.
    assert.equal(listWorkerRoutes.annotations.readOnlyHint, true);
    assert.equal(workerStatus.annotations.readOnlyHint, true);
    for (const tool of [delegateImplementation, resumeWorker]) {
      assert.equal(tool.annotations.readOnlyHint, false, `${tool.name} readOnlyHint`);
      assert.equal(tool.annotations.destructiveHint, false, `${tool.name} destructiveHint`);
      assert.equal(tool.annotations.idempotentHint, false, `${tool.name} idempotentHint`);
      assert.equal(tool.annotations.openWorldHint, false, `${tool.name} openWorldHint`);
    }
    for (const tool of [listWorkerRoutes, delegateImplementation, workerStatus, resumeWorker]) {
      assert.ok(tool.outputSchema, `${tool.name} missing outputSchema`);
      assert.equal(tool.outputSchema.type, 'object', `${tool.name} outputSchema.type`);
    }
    // Descriptions carry the contract: brief in, report out, no worker commits, the
    // lead reviews the diff; route/model are optional and Memda, not CTM, resolves them
    // (a phrase that fails to resolve is reported back, never guessed).
    assert.match(delegateImplementation.description, /report/i);
    assert.match(delegateImplementation.description, /never commits/i);
    assert.match(delegateImplementation.description, /both optional/i);
    assert.match(delegateImplementation.description, /Memda fills in/);
    assert.match(delegateImplementation.description, /never guessed/);
    assert.deepStrictEqual(delegateImplementation.inputSchema.required, ['brief_path', 'cwd']);
    assert.deepStrictEqual(workerStatus.inputSchema.required, ['ctm_session_id']);
    assert.deepStrictEqual(resumeWorker.inputSchema.required, ['ctm_session_id', 'message']);
    // The caller identity is no longer a public tool argument —
    // the stdio proxy injects it, the server still accepts it.
    assert.equal(delegateImplementation.inputSchema.properties.parent_agent_session_id, undefined);
    assert.deepStrictEqual(delegateImplementation.inputSchema.required, ['brief_path', 'cwd']);

    // The four landing tools are served with annotations and output schemas.
    const landingNames = ['memda_landing_status', 'memda_landing_submit', 'memda_landing_wait', 'memda_landing_conflicts'];
    for (const name of landingNames) {
      const tool = body.result.tools.find((t) => t.name === name);
      assert.ok(tool, `${name} is served`);
      assert.ok(tool.outputSchema && typeof tool.outputSchema === 'object', `${name} outputSchema`);
      assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', `${name} readOnlyHint`);
      assert.equal('parent_agent_session_id' in tool.inputSchema.properties, false, `${name} does not expose the injected session`);
    }
    const landingStatus = body.result.tools.find((t) => t.name === 'memda_landing_status');
    const landingSubmit = body.result.tools.find((t) => t.name === 'memda_landing_submit');
    const landingWait = body.result.tools.find((t) => t.name === 'memda_landing_wait');
    const landingConflicts = body.result.tools.find((t) => t.name === 'memda_landing_conflicts');
    assert.equal(landingStatus.annotations.readOnlyHint, true);
    assert.equal(landingWait.annotations.readOnlyHint, true);
    assert.equal(landingConflicts.annotations.readOnlyHint, true);
    assert.equal(landingSubmit.annotations.readOnlyHint, false);
    assert.equal(landingSubmit.annotations.destructiveHint, false);
    assert.equal(landingSubmit.annotations.idempotentHint, true);
    assert.deepStrictEqual(landingWait.inputSchema.required, ['jobId']);
    assert.deepStrictEqual(landingWait.outputSchema.properties.woke_on.enum, ['terminal', 'timeout']);

    for (const tool of body.result.tools) {
      assert.ok(tool.inputSchema, `${tool.name} missing inputSchema`);
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(tool.annotations, `${tool.name} missing annotations`);
    }
  });

  // The served surface is the sum of every tool family this module has grown since the split; the
  // count is asserted exactly so an accidental addition or removal fails here. None of the removed
  // names below is served, and every served tool carries all four MCP annotation hints explicitly as
  // booleans (no read-only fallback).
  S.it('serves exactly 109 tools, none removed, every tool with all four annotation hints', async () => {
    const { body } = await S.callMcp({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} });
    const { core: coreTools } = require('../../../tests/helpers/mcp-plugin-surface').partitionServedTools(body.result.tools); // the CORE partition; plugin MCP tools are checked in the helper
    assert.equal(coreTools.length, 109, `tools/list served ${coreTools.length} core tools (${body.result.tools.length} total)`);
    const removed = [
      'list_knowledge',
      'memda_route_workflow',
      'memda_rebuild_ctm_message_index',
      'memda_rebuild_source_index',
      'memda_source_ingest',
      'dedup_scan',
      'export_brain',
      'memda_repair_status',
    ];
    const names = new Set(coreTools.map((tool) => tool.name));
    for (const name of removed) assert.equal(names.has(name), false, `${name} must not be served`);
    for (const name of ['memda_github_accounts', 'memda_github_read', 'memda_github_search']) assert.equal(names.has(name), true, `${name} is served`);
    const hints = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
    for (const tool of coreTools) {
      for (const hint of hints) {
        assert.equal(typeof tool.annotations?.[hint], 'boolean', `${tool.name}.annotations.${hint}`);
      }
      assert.match(tool.annotations.title, /\S/, `${tool.name}.annotations.title`);
    }
  });
});

// The 8 removed tools are answered with the server's existing unknown-tool
// error. The server has no JSON-RPC error code for an unknown tool name — tools/call
// answers a normal result with `isError: true` and `Unknown tool: <name>` (only an unknown
// METHOD gets JSON-RPC -32601). This test pins that existing behavior; it does NOT invent
// -32602.
S.describe('MCP Server: removed tools', () => {
  S.before(psetup.setup);
  S.after(psetup.teardown);

  const REMOVED_TOOLS = [
    'list_knowledge',
    'memda_route_workflow',
    'memda_rebuild_ctm_message_index',
    'memda_rebuild_source_index',
    'memda_source_ingest',
    'dedup_scan',
    'export_brain',
    'memda_repair_status',
  ];

  S.it('answers every removed tool name with the unknown-tool error', async () => {
    for (const [index, name] of REMOVED_TOOLS.entries()) {
      const { status, body } = await S.callMcp({
        jsonrpc: '2.0', id: 900 + index, method: 'tools/call',
        params: { name, arguments: {} },
      });
      assert.equal(status, 200, name);
      assert.equal(body.error, undefined, `${name} must not return a JSON-RPC error object`);
      assert.equal(body.result.isError, true, `${name} isError`);
      assert.equal(body.result.content[0].text, `Unknown tool: ${name}`);
    }
  });
});

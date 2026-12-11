const S = require('../state');
const psetup = require('../parts/01-setup');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
// The model-facing bound's REAL tools/call contracts live in the project's
// own helper file (the host entry is at its file-size freeze); this suite registers them, exactly as
// the pre-split `resources` case did, with the state object's own `it` and the shared MCP caller.
const { registerMcpContextPackBoundaryContracts } = require('../../helpers/mcp-context-pack-boundary-contracts');



S.describe('MCP Server: tools/call', () => {
  // Several tool handlers in this block (search_memories, memda_memory_status,
  // memda_lookup_context, ...) also query CTM sessions / context as one of their
  // sources (mcp-server.js safeCtmSearchSessions/safeCtmContextPack ->
  // ctm-context-client.js searchSessions/buildContextPack -> apiFirst -> fetch)
  // even when the test isn't exercising that path at all. With no CTM_PORT set in
  // the test env, that fetch would otherwise reach the developer's live primary
  // CTM (3456), so give the whole block a benign default for both entry points --
  // matching the per-test stub pattern already used below for the tests that
  // specifically exercise the CTM-search/context-pack path (they override this
  // default for their own scope and it is restored afterward).
  let originalCtmSearchSessions;
  let originalCtmBuildContextPack;
  S.before(() => {
    psetup.setup();
    originalCtmSearchSessions = S.ctmContextClient.searchSessions;
    originalCtmBuildContextPack = S.ctmContextClient.buildContextPack;
    S.ctmContextClient.searchSessions = async () => ({ ok: true, results: [], source: 'ctm-api' });
    S.ctmContextClient.buildContextPack = async () => ({ ok: true, messages: [], source: 'ctm-api' });
    S.brain.insertMemory({ source: 'test', source_id: 't1', memory_type: 'message', content: 'Remember to buy milk', timestamp: new Date().toISOString() });
    S.brain.insertMemory({ source: 'slack', source_id: 's-alex', memory_type: 'message', content: 'Alex Example is the fake test owner for routing coverage', timestamp: new Date().toISOString() });
    S.brain.insertMemory({ source: 'ctm', source_id: 'style-1', memory_type: 'message', content: 'The user communication style is direct, evidence based, and expects thorough verification.', timestamp: new Date().toISOString() });
    S.brain.insertMemory({ source: 'ctm', source_id: 'work-1', memory_type: 'message', content: 'For focus-mode work patterns, the user asks agents to fix issues, test well, and commit after verification.', timestamp: new Date().toISOString() });
    S.brain.insertKnowledge({ category: 'preference', subject: 'user', predicate: 'likes', object: 'coffee' });
    S.brain.insertPerson({ name: 'Bob', relationship: 'friend' });
    S.brain.insertEntity({ canonical_name: 'Alex Example', entity_type: 'person', aliases: JSON.stringify(['Alex']) });
  });
  S.after(() => {
    S.ctmContextClient.searchSessions = originalCtmSearchSessions;
    S.ctmContextClient.buildContextPack = originalCtmBuildContextPack;
    psetup.teardown();
  });

  S.it('search_memories returns matching results', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'search_memories', arguments: { query: 'milk' } },
    });
    assert.ok(body.result.content);
    assert.ok(body.result.structuredContent);
    assert.equal(body.result.structuredContent.results.length >= 1, true);
    assert.equal(body.result.content[0].type, 'text');
    const data = JSON.parse(body.result.content[0].text);
    assert.ok(data.results.length >= 1);
  });

  S.it('search_memories initializes the configured brain DB when MCP starts uninitialized', () => {
    const data = psetup.runToolAfterBrainClose();
    assert.equal(data.isError, undefined);
    assert.equal(data.source.ok, true);
    assert.notEqual(data.source.reason, 'sqlite_not_initialized');
    assert.ok(data.results.some(result => /Graphite telemetry queue/.test(result.content)));
  });

  S.it('search_memories initializes the configured brain DB inside runtime-worker MCP execution', () => {
    const data = psetup.runToolAfterBrainClose({ role: 'memda-runtime-worker' });
    assert.equal(data.isError, undefined);
    assert.equal(data.source.ok, true);
    assert.notEqual(data.source.reason, 'sqlite_not_initialized');
    assert.ok(data.results.some(result => /Graphite telemetry queue/.test(result.content)));
  });

  S.it('memda_memory_status initializes its lazy runtime-worker brain connection', () => {
    const data = psetup.runToolAfterBrainClose({
      role: 'memda-runtime-worker',
      name: 'memda_memory_status',
      args: {},
    });
    assert.equal(data.ok, true);
    assert.ok(data.stats);
  });

  S.it('search_memories returns lexical results when embedding lookup stalls', async () => {
    await S.withStalledEmbedder(require('../../../embeddings'), async () => {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 303, method: 'tools/call',
        params: { name: 'search_memories', arguments: { query: 'Alex Example', limit: 5 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.ok(data.results.some(result => /Alex Example/.test(result.content)));
      assert.equal(data.vector_search_used, false);
      assert.equal(data.source.vector.timed_out, true);
      assert.equal(data.source.vector.reason, 'memda_vector_search_timeout');
    });
  });

  S.it('memda_live_capabilities reports read-only live source status', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 45, method: 'tools/call',
      params: { name: 'memda_live_capabilities', arguments: {} },
    });
    const data = body.result.structuredContent;
    assert.ok(data.capabilities);
    assert.ok(data.capabilities.slack);
    assert.ok(data.capabilities.gmail);
    assert.ok(data.capabilities.googleWorkspace);
    assert.ok(data.summary);
    assert.equal(body.result.content[0].type, 'text');
  });

  S.it('search_memories supports MCP source filters', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 34, method: 'tools/call',
      params: { name: 'search_memories', arguments: { query: 'milk', source: 'test', limit: 5 } },
    });
    assert.equal(body.result.structuredContent.filters_applied.source, 'test');
    assert.ok(body.result.structuredContent.results.every(result => result.source === 'test'));
  });

  S.it('search_memories isolates corrupted memory storage as source diagnostics', async () => {
    const originalSearchMemories = S.brain.searchMemories;
    S.brain.searchMemories = () => {
      const err = new Error('database disk image is malformed');
      err.code = 'SQLITE_CORRUPT';
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 46, method: 'tools/call',
        params: { name: 'search_memories', arguments: { query: 'Alice recent email', limit: 5 } },
      });
      assert.equal(body.result.isError, undefined);
      assert.deepStrictEqual(body.result.structuredContent.results, []);
      assert.equal(body.result.structuredContent.source.ok, false);
      assert.equal(body.result.structuredContent.source.reason, 'sqlite_structural_corruption');
      assert.match(body.result.structuredContent.source.error, /database disk image is malformed/);
      assert.equal(body.result.structuredContent.warnings[0].reason, 'sqlite_structural_corruption');
    } finally {
      S.brain.searchMemories = originalSearchMemories;
    }
  });

  S.it('memda_lookup_context still returns entity context when memory storage is corrupt', async () => {
    const originalSearchMemories = S.brain.searchMemories;
    S.brain.searchMemories = () => {
      const err = new Error('database disk image is malformed');
      err.code = 'SQLITE_CORRUPT';
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 47, method: 'tools/call',
        params: { name: 'memda_lookup_context', arguments: { query: 'Do you know Alex Example?', limit: 5 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.equal(data.route.route, 'memda_private_memory');
      assert.deepStrictEqual(data.memory_results, []);
      assert.equal(data.sources.memories.ok, false);
      assert.equal(data.sources.memories.reason, 'sqlite_structural_corruption');
      assert.ok(data.entity_results.some(entity => entity.name === 'Alex Example'));
      assert.equal(data.sources.entities.ok, true);
    } finally {
      S.brain.searchMemories = originalSearchMemories;
    }
  });

  S.it('memda_context_hint returns a usable hint when memory lookup is corrupt', async () => {
    const originalSearchMemories = S.brain.searchMemories;
    S.brain.searchMemories = () => {
      const err = new Error('database disk image is malformed');
      err.code = 'SQLITE_CORRUPT';
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 49, method: 'tools/call',
        params: { name: 'memda_context_hint', arguments: { query: 'Do you know Alex Example?', mode: 'preflight', limit: 5 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.equal(data.must_use_memda_before_answer, true);
      assert.equal(data.lookup.sources.memories.ok, false);
      assert.equal(data.lookup.sources.memories.reason, 'sqlite_structural_corruption');
      assert.match(data.prompt_context, /Alex Example/);
    } finally {
      S.brain.searchMemories = originalSearchMemories;
    }
  });

  S.it('memda_search_sessions keeps CTM/session search usable when memory fallback is corrupt', async () => {
    const originalSearchMemories = S.brain.searchMemories;
    S.brain.searchMemories = () => {
      const err = new Error('database disk image is malformed');
      err.code = 'SQLITE_CORRUPT';
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 48, method: 'tools/call',
        params: { name: 'memda_search_sessions', arguments: { query: 'parser regression', prefer_db: false, limit: 5 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.deepStrictEqual(data.results, []);
      assert.equal(data.sources.ctm_db.reason, 'prefer_db_false');
      assert.equal(data.sources.memda_memory.ok, false);
      assert.equal(data.sources.memda_memory.reason, 'sqlite_structural_corruption');
    } finally {
      S.brain.searchMemories = originalSearchMemories;
    }
  });

  S.it('memda_route_query separates private memory, session context, live actions, and public facts', async () => {
    const privateMemory = await S.callMcp({
      jsonrpc: '2.0', id: 30, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'Do you know Alex Example?' } },
    });
    assert.equal(privateMemory.body.result.structuredContent.route, 'memda_private_memory');
    assert.equal(privateMemory.body.result.structuredContent.should_use_memda, true);

    const session = await S.callMcp({
      jsonrpc: '2.0', id: 31, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'What did we decide last time about the MCP bug?' } },
    });
    assert.equal(session.body.result.structuredContent.route, 'memda_session_context');
    assert.ok(session.body.result.structuredContent.primary_tools.includes('memda_context_pack'));

    // A reply the owner sends as themselves is owner prose first (the writing
    // pack, then the live send tool), so it routes draft_as_owner; a live read with no prose stays live.
    const reply = await S.callMcp({
      jsonrpc: '2.0', id: 32, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'Send a Slack reply to Alex' } },
    });
    assert.equal(reply.body.result.structuredContent.route, 'draft_as_owner');
    assert.ok(reply.body.result.structuredContent.primary_tools.includes('memda_writing_pack'));
    const live = await S.callMcp({
      jsonrpc: '2.0', id: 3201, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'Check my unread inbox' } },
    });
    assert.equal(live.body.result.structuredContent.route, 'live_source_or_action');
    assert.equal(live.body.result.structuredContent.should_use_memda, false);

    const web = await S.callMcp({
      jsonrpc: '2.0', id: 33, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'What is the latest OpenAI model price?' } },
    });
    assert.equal(web.body.result.structuredContent.route, 'public_or_current_fact');
  });

  S.it('memda_route_query routes an iMessage memory question the same as a Slack memory question', async () => {
    const imessage = await S.callMcp({
      jsonrpc: '2.0', id: 51, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: "what did my wife's texts say about Saturday" } },
    });
    const slack = await S.callMcp({
      jsonrpc: '2.0', id: 52, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'what did my colleague say on slack about Saturday' } },
    });
    assert.equal(imessage.body.result.structuredContent.route, slack.body.result.structuredContent.route);
    assert.equal(imessage.body.result.structuredContent.route, 'memda_private_memory');
    assert.equal(imessage.body.result.structuredContent.should_use_memda, true);
  });

  S.it('memda_route_query routes "text Alex that I\'m late" as a live source/action, not stored memory', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 53, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: "text Alex that I'm late" } },
    });
    assert.equal(body.result.structuredContent.route, 'live_source_or_action');
    assert.equal(body.result.structuredContent.should_use_memda, false);
  });

  S.it('memda_route_query does not route a bare "text" coding/doc query to work_memory', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 54, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'open the text file in the editor' } },
    });
    assert.ok(!body.result.structuredContent.matched.some(match => match.name === 'work_memory'));
  });

  S.it('memda_route_query routes CTM phone URL questions to operational context tools', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 50, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'what is the url for my mobile to access the CTM primary' } },
    });
    const data = body.result.structuredContent;
    assert.equal(data.route, 'ctm_operational_context');
    assert.equal(data.should_use_memda, true);
    assert.ok(data.primary_tools.includes('memda_ctm_context'));
    assert.ok(data.primary_tools.includes('memda_ctm_remote_access_status'));
    assert.ok(data.matched.some(match => match.name === 'ctm_operational_context'));
  });

  S.it('memda_route_query treats user self-analysis as private memory context', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 38, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'Can you analyze my writing style, tone, and personality?' } },
    });
    assert.equal(body.result.structuredContent.route, 'memda_private_memory');
    assert.equal(body.result.structuredContent.should_use_memda, true);
    assert.ok(body.result.structuredContent.primary_tools.includes('memda_lookup_context'));
    assert.ok(body.result.structuredContent.matched.some(match => match.name === 'self_profile'));
  });

  S.it('memda_route_query treats prior playbook prompts as private Memda context', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 380, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'Use my prior cascade playbook and past examples to rewrite this note.' } },
    });
    const data = body.result.structuredContent;
    assert.equal(data.should_use_memda, true);
    // Rewriting a note as the owner is owner prose; the route still carries
    // the private-memory lookup alongside the owner's writing pack and check.
    assert.equal(data.route, 'draft_as_owner');
    assert.ok(data.primary_tools.includes('memda_lookup_context'));
    assert.ok(data.primary_tools.includes('memda_writing_pack'));
  });
  S.it('memda_route_query keeps a non-prose prior-context prompt on private memory', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 381, method: 'tools/call',
      params: { name: 'memda_route_query', arguments: { query: 'What did we decide last time about the cascade playbook?' } },
    });
    const data = body.result.structuredContent;
    assert.equal(data.should_use_memda, true);
    assert.notEqual(data.route, 'draft_as_owner');
    assert.ok(data.matched.some(match => match.name === 'prior_context'));
  });

  S.it('memda_lookup_context routes and gathers private memory plus entity context', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 35, method: 'tools/call',
      params: { name: 'memda_lookup_context', arguments: { query: 'Do you know Alex Example?', limit: 5 } },
    });
    const data = body.result.structuredContent;
    assert.equal(data.route.route, 'memda_private_memory');
    assert.ok(data.memory_results.some(result => /Alex Example/.test(result.content)));
    assert.ok(data.entity_results.some(entity => entity.name === 'Alex Example'));
    assert.equal(data.sources.memories.searched, true);
    assert.ok(Array.isArray(data.knowledge), 'lookup result carries a knowledge array');
    assert.equal(data.sources.knowledge.searched, true);
  });

  S.it('memda_lookup_context returns ranked knowledge facts and records the recall', async (t) => {
    // This contract covers lexical facts and recall writes, independent of a host embedding provider.
    t.mock.method(require('../../../embeddings'), 'isAvailable', () => false);
    const searchKnowledge = S.brain.searchKnowledge;
    t.mock.method(S.brain, 'searchKnowledge', args => {
      assert.ok(Number.isFinite(args.embeddingTimeoutMs) && args.embeddingTimeoutMs > 0, 'lookup supplies its embedding budget');
      return searchKnowledge(args);
    });
    const row = S.brain.insertKnowledge({ category: 'technical', subject: 'Examplecorp service', predicate: 'rolls out through', object: 'the staged canary pipeline', confidence: 0.9 });
    // This test pins ranking + recall, not latency: the 2000 ms default source deadline timed the knowledge
    // leg out on a loaded gate host (observed 2708 ms at load ~35, flake 5x in 14 days), returning an empty
    // `knowledge` list. The deadline path has its own tests; give this one the maximum budget (10 s).
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 36, method: 'tools/call',
      params: { name: 'memda_lookup_context', arguments: { query: 'what did we decide about the Examplecorp rollout', force_memory: true, limit: 5, source_timeout_ms: 10_000 } },
    });
    const data = body.result.structuredContent;
    assert.ok(data.knowledge.some(k => k.id === row.id && k.times_confirmed >= 1 && k.object === 'the staged canary pipeline'));
    const logged = S.brain.getDb().prepare("SELECT COUNT(*) AS n FROM knowledge_recall WHERE knowledge_id = ? AND surface = 'mcp'").get(row.id).n;
    assert.equal(logged, 1);
  });

  S.it('memda_lookup_context keeps the knowledge fact when the query embedder stalls', async () => {
    // Regression: a 2 s source net equal to the search's own 2 s embed cap dropped already-found lexical facts.
    const row = S.brain.insertKnowledge({ category: 'technical', subject: 'Stalled embedder canary', predicate: 'is answered by', object: 'the lexical knowledge leg', confidence: 0.9 });
    await S.withStalledEmbedder(require('../../../embeddings'), async () => {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 361, method: 'tools/call',
        params: { name: 'memda_lookup_context', arguments: { query: 'what is the stalled embedder canary answered by', force_memory: true, limit: 5 } },
      });
      const data = body.result.structuredContent;
      assert.equal(data.sources.knowledge.timed_out, undefined, 'a stalled provider never times out the knowledge leg');
      assert.ok(data.knowledge.some(k => k.id === row.id && k.object === 'the lexical knowledge leg'), 'the lexical fact survives a stalled embedder');
    });
  });

  S.it('memda_lookup_context does not report daemon unavailable when embeddings stall', async () => {
    await S.withStalledEmbedder(require('../../../embeddings'), async () => {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 353, method: 'tools/call',
        params: { name: 'memda_lookup_context', arguments: { query: 'Do you know Alex Example?', limit: 5 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.ok(data.memory_results.some(result => /Alex Example/.test(result.content)));
      assert.ok(data.entity_results.some(entity => entity.name === 'Alex Example'));
      assert.equal(data.sources.memories.vector.attempted, false);
      assert.equal(data.sources.memories.vector.reason, '');
    });
  });

  S.it('memda_lookup_context returns degraded context instead of falling back to daemon-local work when the worker is busy', async () => {
    const runtimePool = require('../../../lib/runtime-worker-pool');
    const originalRole = process.env.MEMDA_PROCESS_ROLE;
    const originalRequest = runtimePool.requestRuntimeWorker;
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    runtimePool.requestRuntimeWorker = async () => {
      const err = new Error('runtime worker timed out waiting for SQLite write lock');
      err.code = 'MEMDA_WORKER_REQUEST_TIMEOUT';
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 354, method: 'tools/call',
        params: { name: 'memda_lookup_context', arguments: { query: 'Use my prior playbook', limit: 5 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.equal(data.ok, false);
      assert.equal(data.degraded, true);
      assert.equal(data.code, 'memda_context_degraded');
      assert.equal(data.reason, 'memda_mcp_worker_timeout');
      assert.equal(data.route.should_use_memda, true);
      assert.equal(data.sources.memories.searched, false);
      assert.match(data.recommendation, /Retry Memda lookup/);
    } finally {
      runtimePool.requestRuntimeWorker = originalRequest;
      if (originalRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
      else process.env.MEMDA_PROCESS_ROLE = originalRole;
    }
  });

  S.it('memda_context_hint injects degraded guidance when daemon worker lookup is unavailable', async () => {
    const runtimePool = require('../../../lib/runtime-worker-pool');
    const originalRole = process.env.MEMDA_PROCESS_ROLE;
    const originalRequest = runtimePool.requestRuntimeWorker;
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    runtimePool.requestRuntimeWorker = async () => {
      const err = new Error('runtime worker unavailable');
      err.code = 'MEMDA_RUNTIME_WORKER_UNAVAILABLE';
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 355, method: 'tools/call',
        params: { name: 'memda_context_hint', arguments: { query: 'Use my past playbook', mode: 'preflight', budget: 2000 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.equal(data.must_use_memda_before_answer, true);
      assert.equal(data.lookup.degraded, true);
      assert.match(data.prompt_context, /Memda context status/);
      assert.match(data.prompt_context, /Retry Memda lookup/);
    } finally {
      runtimePool.requestRuntimeWorker = originalRequest;
      if (originalRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
      else process.env.MEMDA_PROCESS_ROLE = originalRole;
    }
  });

  S.it('memda_lookup_context reports deferred CTM memory as unavailable instead of empty', async () => {
    const ctmClient = require('../../../memory/ctm-context-client');
    const originalSearch = ctmClient.searchSessions;
    const originalPack = ctmClient.buildContextPack;
    ctmClient.searchSessions = async () => ({
      ok: false,
      deferred: true,
      retry: true,
      reason: 'ctm_session_context_deferred',
      source: 'ctm-api',
      results: [],
    });
    ctmClient.buildContextPack = async () => ({
      ok: false,
      deferred: true,
      retry: true,
      reason: 'ctm_session_context_deferred',
      source: 'ctm-api',
      messages: [],
    });
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 356, method: 'tools/call',
        params: {
          name: 'memda_lookup_context',
          arguments: {
            query: 'What did we decide last time about the parser?',
            limit: 3,
            include_sessions: true,
          },
        },
      });
      const data = body.result.structuredContent;
      assert.equal(data.sources.ctm_sessions.ok, false);
      assert.equal(data.sources.ctm_sessions.reason, 'ctm_session_context_deferred');
      assert.equal(data.sources.ctm_context_pack.ok, false);
      assert.equal(data.sources.ctm_context_pack.reason, 'ctm_session_context_deferred');
    } finally {
      ctmClient.searchSessions = originalSearch;
      ctmClient.buildContextPack = originalPack;
    }
  });

  S.it('memda_lookup_context expands self-analysis into memory and session searches', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 39, method: 'tools/call',
      params: { name: 'memda_lookup_context', arguments: { query: 'Can you analyze my writing style and tone?', limit: 5 } },
    });
    const data = body.result.structuredContent;
    assert.equal(data.route.route, 'memda_private_memory');
    assert.equal(data.sources.memories.query, 'communication style tone personality leadership style');
    assert.equal(data.sources.ctm_sessions.searched, true);
  });

  S.it('memda_user_profile returns compact profile evidence', async () => {
    // Communication_style evidence is the owner's OWN writing. A third-person
    // description of the owner ("The user communication style is ...", seeded above as an unattributed
    // memory) is never voice evidence, so the aspect is backed by an owner message_sent.
    S.brain.insertMemory({ source: 'slack', source_id: 'style-owner-1', memory_type: 'message_sent', direction: 'outbound', content: 'Keeping the tone of the launch note warm and direct. Thanks all for the quick reviews.', timestamp: new Date().toISOString() });
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 42, method: 'tools/call',
      params: { name: 'memda_user_profile', arguments: { aspects: ['communication_style', 'work_patterns'], limit: 4 } },
    });
    const data = body.result.structuredContent;
    assert.ok(data.aspects.communication_style.evidence_count >= 1);
    const styleEvidence = data.evidence.filter(item => item.aspect === 'communication_style' && item.kind === 'memory');
    assert.ok(styleEvidence.length >= 1);
    assert.ok(styleEvidence.every(item => item.author === 'owner'), 'communication_style memory evidence is owner-authored only');
    assert.ok(!styleEvidence.some(item => /The user communication style is/i.test(item.snippet || '')), 'a description of the owner is not voice evidence');
  });

  S.it('ask_memda runs through a runtime worker in daemon mode', async () => {
    const runtimePool = require('../../../lib/runtime-worker-pool');
    const originalRole = process.env.MEMDA_PROCESS_ROLE;
    const originalRequest = runtimePool.requestRuntimeWorker;
    let captured = null;
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    runtimePool.requestRuntimeWorker = async (op, payload, options) => {
      captured = { op, payload, options };
      return { reply: 'from worker', model: 'test-model', timeout_ms: 5000 };
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 421, method: 'tools/call',
        params: { name: 'ask_memda', arguments: { question: 'summarize memory', timeout_ms: 5000 } },
      });
      assert.equal(body.result.isError, undefined);
      assert.equal(body.result.structuredContent.reply, 'from worker');
      assert.equal(captured.op, 'mcp.executeTool');
      assert.equal(captured.payload.name, 'ask_memda');
      assert.equal(captured.payload.args.timeout_ms, 5000);
      assert.equal(captured.options.poolName, 'foreground');
      assert.equal(captured.options.heavy, true);
      assert.equal(captured.options.criticality, 'interactive');
      assert.ok(captured.options.timeoutMs >= 20000);
    } finally {
      runtimePool.requestRuntimeWorker = originalRequest;
      if (originalRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
      else process.env.MEMDA_PROCESS_ROLE = originalRole;
    }
  });

  S.it('memda_memory_status stays local and cannot be shed by runtime admission', async () => {
    const runtimePool = require('../../../lib/runtime-worker-pool');
    const originalRole = process.env.MEMDA_PROCESS_ROLE;
    const originalRequest = runtimePool.requestRuntimeWorker;
    let captured = null;
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    runtimePool.requestRuntimeWorker = async (...call) => {
      captured = call;
      throw new Error('status must not enter the runtime worker pool');
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 420, method: 'tools/call',
        params: { name: 'memda_memory_status', arguments: {} },
      });
      assert.equal(body.result.isError, undefined);
      assert.equal(body.result.structuredContent.ok, true);
      assert.equal(captured, null);
    } finally {
      runtimePool.requestRuntimeWorker = originalRequest;
      if (originalRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
      else process.env.MEMDA_PROCESS_ROLE = originalRole;
    }
  });

  S.it('ask_memda reports resource deferral separately from execution timeout', async () => {
    const runtimePool = require('../../../lib/runtime-worker-pool');
    const originalRole = process.env.MEMDA_PROCESS_ROLE;
    const originalRequest = runtimePool.requestRuntimeWorker;
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    runtimePool.requestRuntimeWorker = async () => {
      const err = new Error('host memory is critical');
      err.code = 'MEMDA_RESOURCE_DEFERRED';
      err.reason = 'host-critical';
      err.retryAfterMs = 5000;
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 423, method: 'tools/call',
        params: { name: 'ask_memda', arguments: { question: 'slow research', timeout_ms: 5000 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.equal(data.ok, false);
      assert.equal(data.code, 'memda_ask_deferred');
      assert.equal(data.reason, 'host-critical');
      assert.equal(data.retry_after_ms, 5000);
    } finally {
      runtimePool.requestRuntimeWorker = originalRequest;
      if (originalRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
      else process.env.MEMDA_PROCESS_ROLE = originalRole;
    }
  });

  S.it('daemon memory reads use interactive workers and never fall back onto the MCP loop', async () => {
    const runtimePool = require('../../../lib/runtime-worker-pool');
    const originalRole = process.env.MEMDA_PROCESS_ROLE;
    const originalRequest = runtimePool.requestRuntimeWorker;
    const captured = [];
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    runtimePool.requestRuntimeWorker = async (op, payload, options) => {
      captured.push({ op, payload, options });
      return payload.name === 'search_memories'
        ? { results: [], count: 0 }
        : { aspects: {}, evidence: [] };
    };
    try {
      await S.callMcp({
        jsonrpc: '2.0', id: 424, method: 'tools/call',
        params: { name: 'search_memories', arguments: { query: 'work context' } },
      });
      await S.callMcp({
        jsonrpc: '2.0', id: 425, method: 'tools/call',
        params: { name: 'memda_user_profile', arguments: { aspects: ['work_patterns'] } },
      });
      assert.equal(captured.length, 2);
      for (const call of captured) {
        assert.equal(call.options.criticality, 'interactive');
        assert.equal(call.options.heavy, true);
        assert.equal(call.options.fallbackLocal, false);
      }
    } finally {
      runtimePool.requestRuntimeWorker = originalRequest;
      if (originalRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
      else process.env.MEMDA_PROCESS_ROLE = originalRole;
    }
  });

  S.it('ask_memda returns a structured timeout when the runtime worker cannot finish', async () => {
    const runtimePool = require('../../../lib/runtime-worker-pool');
    const originalRole = process.env.MEMDA_PROCESS_ROLE;
    const originalRequest = runtimePool.requestRuntimeWorker;
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    runtimePool.requestRuntimeWorker = async () => {
      const err = new Error('runtime worker timed out');
      err.code = 'MEMDA_RUNTIME_WORKER_TIMEOUT';
      throw err;
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 422, method: 'tools/call',
        params: { name: 'ask_memda', arguments: { question: 'slow research', timeout_ms: 5000 } },
      });
      const data = body.result.structuredContent;
      assert.equal(body.result.isError, undefined);
      assert.equal(data.ok, false);
      assert.equal(data.code, 'memda_ask_memda_timeout');
      assert.equal(data.timeout_ms, 5000);
      assert.match(data.error, /runtime worker timed out/);
    } finally {
      runtimePool.requestRuntimeWorker = originalRequest;
      if (originalRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
      else process.env.MEMDA_PROCESS_ROLE = originalRole;
    }
  });

  S.it('memda_context_hint produces injectable preflight context for private user questions', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 43, method: 'tools/call',
      params: { name: 'memda_context_hint', arguments: { query: 'Can you analyze my writing style and tone?', mode: 'preflight', budget: 2000 } },
    });
    const data = body.result.structuredContent;
    assert.equal(data.must_use_memda_before_answer, true);
    assert.equal(data.should_inject_context, true);
    assert.match(data.prompt_context, /memda-context/);
    assert.match(data.prompt_context, /communication style/i);
  });

  S.it('memda_postflight_check flags private-context answers that skipped Memda', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 44, method: 'tools/call',
      params: {
        name: 'memda_postflight_check',
        arguments: {
          query: 'Do you know Alex Example?',
          answer: 'I only have the current chat, so I searched online.',
          used_tools: [],
        },
      },
    });
    const data = body.result.structuredContent;
    assert.equal(data.missed_memda, true);
    assert.equal(data.should_flag, true);
    assert.ok(data.warnings.length >= 1);
  });

  S.it('state-changing repair and ingest tools are gone from the MCP surface', async () => {
    // memda_source_ingest / memda_rebuild_source_index used to answer the
    // write-confirmation prompt here; both tools are removed, so their names are unknown
    // to the server. The write gate itself still exists on the System → Maintenance route
    // (covered by tests-integration/system-api.test.js).
    for (const name of ['memda_source_ingest', 'memda_rebuild_source_index']) {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 36, method: 'tools/call',
        params: { name, arguments: {} },
      });
      assert.equal(body.result.isError, true, name);
      assert.equal(body.result.content[0].text, `Unknown tool: ${name}`);
    }
  });

  S.it('remember stores knowledge', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'remember', arguments: { subject: 'user', predicate: 'prefers', object: 'vim' } },
    });
    assert.ok(body.result.content[0].text.includes('id'));
  });

  S.it('remember with a legacy category (rule) stores a preference row', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'remember', arguments: { category: 'rule', subject: 'user', predicate: 'always uses', object: 'tabs over spaces' } },
    });
    const { id } = JSON.parse(body.result.content[0].text);
    assert.equal(S.brain.getDb().prepare('SELECT category FROM knowledge WHERE id = ?').get(id).category, 'preference');
  });

  S.it('knowledge_query({query}) returns the ranked seeded row and is the only knowledge reader', async () => {
    const seeded = S.brain.insertKnowledge({ category: 'technical', subject: 'Cloud platform', predicate: 'deploys via', object: 'blue green cloud deploy', confidence: 0.9 });
    const call = async (name, args) => JSON.parse((await S.callMcp({
      jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name, arguments: args },
    })).body.result.content[0].text);
    const searched = await call('knowledge_query', { query: 'cloud deploy' });
    const hit = searched.entries.find(k => k.id === seeded.id);
    assert.ok(hit, 'seeded row is returned');
    assert.equal(typeof hit.score, 'number');
    assert.ok(hit.times_confirmed >= 1);
    const exact = await call('knowledge_query', { subject: 'user' });
    assert.ok(exact.entries.length >= 1 && exact.entries.every(k => k.subject === 'user' && k.score === undefined));
    // The deprecated `list_knowledge` alias is removed; the unknown-tool
    // error is asserted in the "removed tools" describe above.
    const gone = await S.callMcp({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'list_knowledge', arguments: { query: 'cloud deploy', limit: 1 } },
    });
    assert.equal(gone.body.result.isError, true);
    assert.equal(gone.body.result.content[0].text, 'Unknown tool: list_knowledge');
  });

  S.it('list_people returns people', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'list_people', arguments: {} },
    });
    const data = JSON.parse(body.result.content[0].text);
    assert.ok(data.people.length >= 1);
  });

  S.it('get_brief returns owner and stats', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'get_brief', arguments: {} },
    });
    const data = JSON.parse(body.result.content[0].text);
    assert.equal(data.owner, 'Test User');
    assert.ok(data.stats);
    assert.ok(Array.isArray(data.recent_memories));
    assert.ok(Array.isArray(data.pending_questions));
  });

  S.it('brain_stats exposes tool-pair repair telemetry by shape', async () => {
    const { repairToolPairing, getContextValidationStats } = require('../../../conversation/turn-context');
    const missingBefore = getContextValidationStats().memda_pair_repairs.missing_result;
    repairToolPairing([{
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'brain-stats-missing', name: 'read_file', input: {} }],
    }]);

    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 81, method: 'tools/call',
      params: { name: 'brain_stats', arguments: {} },
    });
    const data = body.result.structuredContent;
    assert.equal(data.memda_pair_repairs.missing_result, missingBefore + 1);
    assert.equal(typeof data.memda_pair_repairs.orphan_result, 'number');
    assert.equal(typeof data.memda_pair_repairs.interleaved, 'number');
    assert.equal(typeof data.memda_compaction_shrink_aborts, 'number');
    assert.equal(typeof data.memda_step_retries, 'number');
    assert.equal(typeof data.knowledge.active, 'number', 'the MCP brain_stats serves the knowledge figures itself');
  });

  S.it('returns error for unknown tool', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });
    assert.ok(body.result.isError);
  });
});

S.describe('MCP Server: prompts', () => {
  S.before(psetup.setup);
  S.after(psetup.teardown);

  S.it('lists and returns Memda routing prompts', async () => {
    const list = await S.callMcp({ jsonrpc: '2.0', id: 40, method: 'prompts/list', params: {} });
    const names = list.body.result.prompts.map(prompt => prompt.name);
    assert.ok(names.includes('memda_memory_routing'));
    assert.ok(names.includes('memda_coding_resume'));

    const routing = await S.callMcp({
      jsonrpc: '2.0',
      id: 41,
      method: 'prompts/get',
      params: { name: 'memda_memory_routing', arguments: { memda_port: 4567 } },
    });
    const text = routing.body.result.messages[0].content.text;
    assert.match(text, /Memda MCP Memory Routing/);
    assert.match(text, /memda_route_query/);
    assert.match(text, /live host tools/);
    assert.match(text, /http:\/\/localhost:4567\/mcp/);

    const resume = await S.callMcp({
      jsonrpc: '2.0',
      id: 42,
      method: 'prompts/get',
      params: { name: 'memda_coding_resume', arguments: { task: 'fix parser bug', session_id: 'ctm-r' } },
    });
    const resumeText = resume.body.result.messages[0].content.text;
    assert.match(resumeText, /memda_context_pack/);
    assert.match(resumeText, /fix parser bug/);
    assert.match(resumeText, /ctm-r/);
  });
});

S.describe('MCP Server: resources', () => {
  let ctmDir;
  let oldCtmDbPath;
  let oldCtmSessionMemoryApi;
  let oldCtmDirectReadFallback;
  let oldCtmAllowDirectRead;

  S.before(() => {
    psetup.setup();
    ctmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-ctm-'));
    oldCtmDbPath = process.env.CTM_DB_PATH;
    oldCtmSessionMemoryApi = process.env.CTM_SESSION_MEMORY_API;
    oldCtmDirectReadFallback = process.env.MEMDA_CTM_DIRECT_READ_FALLBACK;
    oldCtmAllowDirectRead = process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB;
    process.env.CTM_DB_PATH = S.seedCtmContextDb(ctmDir, S.conversationStoreV2);
    process.env.CTM_SESSION_MEMORY_API = '0';
    process.env.MEMDA_CTM_DIRECT_READ_FALLBACK = '1';
    process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB = '1';
    S.ctmContextClient.resetApiState();
  });

  S.after(() => {
    if (oldCtmDbPath === undefined) delete process.env.CTM_DB_PATH;
    else process.env.CTM_DB_PATH = oldCtmDbPath;
    if (oldCtmSessionMemoryApi === undefined) delete process.env.CTM_SESSION_MEMORY_API;
    else process.env.CTM_SESSION_MEMORY_API = oldCtmSessionMemoryApi;
    if (oldCtmDirectReadFallback === undefined) delete process.env.MEMDA_CTM_DIRECT_READ_FALLBACK;
    else process.env.MEMDA_CTM_DIRECT_READ_FALLBACK = oldCtmDirectReadFallback;
    if (oldCtmAllowDirectRead === undefined) delete process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB;
    else process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB = oldCtmAllowDirectRead;
    S.ctmContextClient.resetApiState();
    psetup.teardown();
    if (ctmDir) fs.rmSync(ctmDir, { recursive: true, force: true });
  });

  S.it('lists static resources and dynamic session context templates', async () => {
    const resources = await S.callMcp({ jsonrpc: '2.0', id: 20, method: 'resources/list', params: {} });
    assert.ok(resources.body.result.resources.some((resource) => resource.uri === 'memda://status/session-memory'));
    assert.ok(resources.body.result.resources.some((resource) => resource.uri === 'memda://profile/compact'));

    const templates = await S.callMcp({ jsonrpc: '2.0', id: 21, method: 'resources/templates/list', params: {} });
    const uris = templates.body.result.resourceTemplates.map((template) => template.uriTemplate);
    assert.ok(uris.includes('memda-session://ctm/{session_id}/full'));
    assert.ok(uris.includes('memda-context://task/{query}'));
  });

  S.it('reads compact user profile as a resource', async () => {
    S.brain.insertMemory({ source: 'ctm', source_id: 'style-resource', memory_type: 'message', content: 'The user communication style is concise and direct.', timestamp: new Date().toISOString() });
    const { body } = await S.callMcp({
      jsonrpc: '2.0',
      id: 24,
      method: 'resources/read',
      params: { uri: 'memda://profile/compact' },
    });
    assert.equal(body.result.contents[0].mimeType, 'application/json');
    const data = JSON.parse(body.result.contents[0].text);
    assert.ok(data.aspects.communication_style);
  });

  S.it('reads bounded cached CTM session context as a resource', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0',
      id: 22,
      method: 'resources/read',
      params: { uri: 'memda-session://ctm/ctm-r/full' },
    });
    assert.equal(body.result.contents[0].mimeType, 'application/json');
    const data = JSON.parse(body.result.contents[0].text);
    assert.equal(data.source, 'ctm-db');
    assert.equal(data.transfer.served_from, 'conversation_text_items_v2');
    assert.equal(data.transfer.full_context_supported, false);
    assert.ok(data.encoded_bytes <= 512 * 1024);
    assert.ok(data.messages.some((message) => /parser regression/i.test(message.content)));
  });

  S.it('reads task-scoped context packs as markdown resources', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0',
      id: 23,
      method: 'resources/read',
      params: { uri: 'memda-context://task/parser%20regression' },
    });
    assert.equal(body.result.contents[0].mimeType, 'text/markdown');
    assert.match(body.result.contents[0].text, /Parser bug repair/);
  });

  registerMcpContextPackBoundaryContracts({ it: S.it, assert, callMcp: S.callMcp });

  S.it('opens direct CTM fallback connections in SQLite query-only mode', () => {
    const handle = S.ctmSessionContext.openCtmDb({ dbPath: process.env.CTM_DB_PATH });
    try {
      assert.equal(handle.readonly, true);
      assert.equal(handle.db.pragma('query_only', { simple: true }), 1);
      assert.throws(
        () => handle.db.prepare("INSERT INTO ctm_sessions (id, title) VALUES ('write-blocked', 'should fail')").run(),
        /readonly|attempt to write|query only/i
      );
    } finally {
      handle.close();
    }
  });
});

S.describe('MCP Server: notifications', () => {
  S.before(psetup.setup);
  S.after(psetup.teardown);

  S.it('accepts notifications/initialized without response', async () => {
    const { status, body } = await S.callMcp({
      jsonrpc: '2.0', method: 'notifications/initialized',
    });
    assert.equal(status, 202);
    assert.equal(body, null);
  });

  S.it('accepts future notification methods without a response at the terminal daemon', async () => {
    const { status, body } = await S.callMcp({
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 },
    });
    assert.equal(status, 202);
    assert.equal(body, null);
  });
});

S.describe('MCP Server: error handling', () => {
  S.before(psetup.setup);
  S.after(psetup.teardown);

  S.it('returns method not found for unknown methods', async () => {
    const { body } = await S.callMcp({ jsonrpc: '2.0', id: 99, method: 'unknown/method', params: {} });
    assert.ok(body.error);
    assert.equal(body.error.code, -32601);
  });
});

// ── Owner profile facts: the INCIDENT replay through the real MCP tools over a seeded brain, the
// router, the kill switch and the leg's typed status/failure path. Every value is SYNTHETIC (example
// street, 555-01xx phone) — no real personal value, session id or home path appears here.
S.describe('MCP Server: owner profile facts', () => {
  const OWNER = 'Test User';
  const ENTITY = 'ent-owner-synthetic';
  const HOME = '1 Example Street, Springfield';
  const OLD_HOME = '2 Old Example Road, Springfield';
  const MOBILE = '+1 555 010 0100';
  const SPOUSE = 'Synthetic Spouse';
  // A request that names several profile slot words at once, so the leg resolves each
  // contact field from the profile facts rather than the generic index.
  const INCIDENT_QUERY = 'add my mailing address and mobile number to the form';

  S.before(() => {
    psetup.setup();
    const db = S.brain.getDb();
    const insert = db.prepare(`INSERT INTO knowledge
        (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
      VALUES (?, ?, ?, ?, ?, 0.8, ?, ?, 'active', ?)`);
    const seed = (id, category, subject, predicate, object, entity, confirmed) =>
      insert.run(id, category, subject, predicate, object, '2026-01-01T00:00:00.000Z', confirmed || '2026-01-01T00:00:00.000Z', entity);
    seed('op-adr-new', 'personal', OWNER, 'home address', HOME, ENTITY, '2026-10-16T00:00:00.000Z');
    seed('op-adr-old', 'personal', OWNER, 'has home address', OLD_HOME, ENTITY, '2026-09-30T00:00:00.000Z');
    seed('op-tel', 'personal', 'User personal info', 'has mobile number', MOBILE, null, '2026-06-23T00:00:00.000Z');
    seed('op-spouse', 'relationship', OWNER, 'spouse_name', SPOUSE, ENTITY, '2026-04-21T00:00:00.000Z');
    // The incident's own meta-facts ("filled_fields", "includes fields", ...) are decoys that must
    // never become slots, alongside 2,000 unrelated owner facts the bounded read must ignore.
    const decoys = ['filled_fields', 'includes fields', 'is filled from', 'is set to'];
    db.transaction(() => {
      for (let i = 0; i < 2000; i += 1) {
        seed(`op-fill-${i}`, 'personal', `Synthetic Person ${i % 97}`,
          i % 50 === 0 ? decoys[i % decoys.length] : `note ${i} about work`, `value ${i}`, null);
      }
    })();
  });
  S.after(psetup.teardown);

  const slotOf = (slots, name) => (slots || []).find(slot => slot.slot === name);

  S.it('the incident query returns route self_facts and the profile slots through memda_lookup_context', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 5101, method: 'tools/call',
      params: { name: 'memda_lookup_context', arguments: { query: INCIDENT_QUERY, limit: 5 } },
    });
    const data = body.result.structuredContent;
    assert.equal(data.route.route, 'self_facts');
    assert.equal(data.route.should_use_memda, true);
    for (const slot of ['adr.home', 'tel.mobile', 'related.spouse.name']) {
      assert.ok(slotOf(data.owner_profile.slots, slot), `owner_profile has no ${slot}`);
      assert.ok(data.sources.owner_profile.slots.includes(slot), `sources.owner_profile has no ${slot}`);
    }
    assert.equal(slotOf(data.owner_profile.slots, 'adr.home').value, HOME);
    assert.equal(slotOf(data.owner_profile.slots, 'tel.mobile').value, MOBILE);
    assert.equal(slotOf(data.owner_profile.slots, 'related.spouse.name').value, SPOUSE);
    // The spouse's employer is not stored, so the read names the gap instead of inventing a value.
    assert.ok(data.owner_profile.missing.includes('related.spouse.org'));
    assert.equal(data.sources.owner_profile.ok, true);
    assert.equal(data.sources.owner_profile.count, data.owner_profile.slots.length);
    assert.equal(data.sources.owner_profile.timeout_ms, 300);
    // The SOURCE status carries slot NAMES and counts only — never a value.
    assert.equal(JSON.stringify(data.sources.owner_profile).includes(HOME), false);
    assert.equal(JSON.stringify(data.sources.owner_profile).includes(MOBILE), false);
    // The incident's meta-facts are never slots.
    assert.ok(!data.owner_profile.slots.some(slot => String(slot.value).includes('eligibility id')));
  });

  S.it('memda_user_profile serves personal_facts by default, with the same values', async () => {
    const { body } = await S.callMcp({
      jsonrpc: '2.0', id: 5102, method: 'tools/call',
      params: { name: 'memda_user_profile', arguments: {} },
    });
    const profile = body.result.structuredContent;
    assert.ok(profile.personal_facts, 'personal_facts is part of the default aspect set');
    assert.equal(profile.aspects.personal_facts.slots.length, profile.personal_facts.slots.length);
    assert.equal(slotOf(profile.personal_facts.slots, 'adr.home').value, HOME);
    assert.equal(slotOf(profile.personal_facts.slots, 'tel.mobile').value, MOBILE);
    assert.ok(profile.personal_facts.missing.includes('related.spouse.org'));
    assert.ok(!profile.evidence.some(item => item.aspect === 'personal_facts'),
      'personal_facts is a bounded slot read, never keyword evidence');
  });

  S.it('MEMDA_PROFILE_PERSONAL_FACTS=0 removes the aspect, even when it is named', async () => {
    const saved = process.env.MEMDA_PROFILE_PERSONAL_FACTS;
    process.env.MEMDA_PROFILE_PERSONAL_FACTS = '0';
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 5103, method: 'tools/call',
        params: { name: 'memda_user_profile', arguments: { aspects: ['personal_facts', 'preferences'] } },
      });
      const profile = body.result.structuredContent;
      assert.equal(profile.personal_facts, undefined, 'the kill switch removes the aspect from the default set');
      assert.equal(profile.aspects.personal_facts, undefined);
      assert.equal(JSON.stringify(profile).includes(HOME), false, 'no profile value survives the kill switch');
      assert.ok(profile.aspects.preferences, 'the other requested aspects are unaffected');
    } finally {
      if (saved === undefined) delete process.env.MEMDA_PROFILE_PERSONAL_FACTS;
      else process.env.MEMDA_PROFILE_PERSONAL_FACTS = saved;
    }
  });

  S.it('the router sends first-person slot-word questions to self_facts and leaves others alone', async () => {
    const route = async (query) => {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 5110, method: 'tools/call',
        params: { name: 'memda_route_query', arguments: { query } },
      });
      return body.result.structuredContent;
    };
    for (const query of ['what is my home address', 'email me my member id', INCIDENT_QUERY, "what is the user's phone number"]) {
      const r = await route(query);
      assert.equal(r.route, 'self_facts', `expected self_facts for ${JSON.stringify(query)}`);
      assert.equal(r.should_use_memda, true);
      assert.deepEqual(r.primary_tools, ['memda_user_profile', 'memda_lookup_context']);
    }
    // Negatives: the style/self-analysis route keeps its own answer, and a bare slot word with no
    // first-person subject never reaches self_facts.
    const style = await route('Can you analyze my writing style, tone, and personality?');
    assert.equal(style.route, 'memda_private_memory');
    assert.ok((style.matched || []).some(match => match.name === 'self_profile'));
    assert.ok(!(style.matched || []).some(match => match.name === 'self_facts'));
    for (const query of ['fix the phone send menu', 'check the phone dialer logs',
      // A memory question about the spouse's MESSAGES is not a profile-slot question (the existing
      // iMessage/Slack routing parity test below is the authority for this shape).
      "what did my wife's texts say about Saturday",
      'what did my wife say about the launch']) {
      const r = await route(query);
      assert.notEqual(r.route, 'self_facts', `unexpected self_facts for ${JSON.stringify(query)}`);
      assert.ok(!(r.matched || []).some(match => match.name === 'self_facts'));
    }
  });

  S.it('the leg is gated on route+slot word and reports a typed 300 ms status', async () => {
    const leg = require('../../../mcp-server/parts/owner-profile-leg');
    const selfFacts = { matched: [{ name: 'self_facts' }] };
    assert.equal(leg.shouldSearchOwnerProfile({ route: selfFacts, query: 'my home address' }), true);
    assert.equal(leg.shouldSearchOwnerProfile({ route: selfFacts, query: 'my writing style' }), false,
      'a self_facts route without a slot word does not read the profile');
    assert.equal(leg.shouldSearchOwnerProfile({ route: { matched: [] }, forceMemory: true, query: 'my phone number' }), true);
    assert.equal(leg.shouldSearchOwnerProfile({ route: { matched: [] }, forceMemory: true, query: 'why did the build fail' }), false);

    // A normal run: the caller supplies the deadline, the leg reports its own budget in the status.
    let seenBudget = null;
    const okRun = await leg.searchOwnerProfileLeg({
      query: INCIDENT_QUERY,
      withDeadline: async (fn, ms) => { seenBudget = ms; return fn(); },
    });
    assert.equal(seenBudget, 300);
    assert.equal(okRun.source.ok, true);
    assert.equal(okRun.source.searched, true);
    assert.equal(okRun.source.timeout_ms, 300);
    assert.deepEqual(okRun.source.slots, okRun.slots.map(slot => slot.slot));
    assert.equal(okRun.source.missing.includes('related.spouse.org'), true);
    // The deadline-expiry path is a TYPED status, never a throw.
    const expired = await leg.searchOwnerProfileLeg({
      query: INCIDENT_QUERY,
      withDeadline: async () => ({ timed_out: true, reason: 'owner_profile_timeout', duration_ms: 301, timeout_ms: 300, slots: [], missing: [] }),
    });
    assert.equal(expired.source.ok, false);
    assert.equal(expired.source.timed_out, true);
    assert.equal(expired.source.reason, 'owner_profile_timeout');
    assert.deepEqual(expired.slots, []);
  });

  S.it('the leg failure path is typed on the tool result, never a thrown tool error', async () => {
    const original = S.brain.readOwnerProfile;
    S.brain.readOwnerProfile = () => { throw new Error('synthetic profile read failure'); };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 5104, method: 'tools/call',
        params: { name: 'memda_lookup_context', arguments: { query: INCIDENT_QUERY, limit: 3 } },
      });
      assert.equal(body.result.isError, undefined, 'a failed profile leg must not fail the whole tool');
      const data = body.result.structuredContent;
      assert.deepEqual(data.owner_profile, { slots: [], missing: [] });
      assert.equal(data.sources.owner_profile.ok, false);
      assert.equal(data.sources.owner_profile.reason, 'owner_profile_failed');
    } finally {
      S.brain.readOwnerProfile = original;
    }
  });

  S.it('the automatic-injection profile leg never asks for or renders personal_facts', async () => {
    // memda_context_hint is the turn's automatic preflight: its profile leg is the only surface that
    // reaches prompt_context. Profile facts are pull-only, so the aspect list it builds must
    // never name personal_facts — asserted on the argument the leg is actually called with, not on
    // prompt_context (the pre-existing knowledge leg legitimately renders an owner knowledge row).
    // The module is required directly: this split entry's own `state.js` carries no
    // `populationReadthrough` binding, but the module instance is the same singleton the server uses.
    const populationReadthrough = require('../../../memory/population-readthrough');
    const original = populationReadthrough.profileLeg;
    const seen = [];
    populationReadthrough.profileLeg = async (args, local) => {
      seen.push(args);
      return { profile: local(args), readThrough: null };
    };
    try {
      const { body } = await S.callMcp({
        jsonrpc: '2.0', id: 5105, method: 'tools/call',
        params: { name: 'memda_context_hint', arguments: { query: 'what did my team decide about the project doc' } },
      });
      const hint = body.result.structuredContent;
      assert.equal(hint.route.route, 'memda_private_memory');
      assert.ok(seen.length >= 1, 'the hint ran its profile leg for a work-memory route');
      for (const args of seen) {
        assert.ok(!(args.aspects || []).includes('personal_facts'),
          `the automatic profile leg asked for personal_facts: ${JSON.stringify(args.aspects)}`);
      }
      assert.ok(!hint.compact_profile || hint.compact_profile.personal_facts === undefined);
    } finally {
      populationReadthrough.profileLeg = original;
    }
  });
});
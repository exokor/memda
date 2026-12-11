const { describe, it } = require('node:test');
const assert = require('node:assert');
const { CodingMiddleware } = require('../tools/coding-middleware');

describe('CodingMiddleware', () => {
  it('should register and run hooks in order', async () => {
    const mw = new CodingMiddleware();
    const order = [];
    mw.use('llm.before', async () => { order.push(1); });
    mw.use('llm.before', async () => { order.push(2); });
    await mw.run('llm.before', {});
    assert.deepStrictEqual(order, [1, 2]);
  });

  it('should pass modified context through pipeline', async () => {
    const mw = new CodingMiddleware();
    mw.use('llm.before', async (ctx) => { ctx.params.maxTokens = 2048; });
    mw.use('llm.before', async (ctx) => { ctx.params.temperature = 0; });
    const ctx = { params: { maxTokens: 4096, temperature: 0.7 } };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.maxTokens, 2048);
    assert.strictEqual(ctx.params.temperature, 0);
  });

  it('should return modified value from tool.before', async () => {
    const mw = new CodingMiddleware();
    mw.use('tool.before', async (ctx, name, args) => {
      return { ...args, sanitized: true };
    });
    const result = await mw.run('tool.before', {}, 'edit_file', { file_path: '/a' });
    assert.strictEqual(result.sanitized, true);
  });

  it('should isolate errors in hooks', async () => {
    const mw = new CodingMiddleware();
    mw.use('llm.before', async () => { throw new Error('boom'); });
    mw.use('llm.before', async (ctx) => { ctx.reached = true; });
    const ctx = { reached: false };
    await mw.run('llm.before', ctx);
    // Error logged but second hook still runs
    assert.strictEqual(ctx.reached, true);
  });

  it('should support all 7 hook types', () => {
    const mw = new CodingMiddleware();
    const hooks = ['llm.before', 'llm.after', 'tool.before', 'tool.after', 'shell.env', 'tool.definitions', 'tool.register'];
    assert.strictEqual(hooks.length, 7);
    for (const hook of hooks) {
      const before = mw._hooks[hook].length;
      const fn = async () => {};
      mw.use(hook, fn);
      assert.strictEqual(mw._hooks[hook].length, before + 1, `${hook} must be registered in its own bucket`);
      assert.strictEqual(mw._hooks[hook][mw._hooks[hook].length - 1], fn, `${hook} must retrieve the exact registered fn`);
    }
    // An unrecognized hook type is rejected outright, proving the 7 above are an allowlist, not
    // an accident of "any string works".
    assert.throws(() => mw.use('not.a.real.hook', async () => {}), /Unknown hook/);
  });

  it('should fire tool.register hook when registering a tool', async () => {
    const mw = new CodingMiddleware();
    let hookCalled = false;
    mw.use('tool.register', async (toolDef) => {
      hookCalled = true;
      return toolDef;
    });
    await mw.registerTool('myTool', { description: 'test', execute: async () => 'ok' });
    assert.strictEqual(hookCalled, true);
    const tools = mw.getRegisteredTools();
    assert.ok(tools.myTool);
  });

  it('should allow tool.register hook to reject registration', async () => {
    const mw = new CodingMiddleware();
    mw.use('tool.register', async () => false);
    const result = await mw.registerTool('blocked', { description: 'nope', execute: async () => {} });
    assert.strictEqual(result, false);
    const tools = mw.getRegisteredTools();
    assert.strictEqual(tools.blocked, undefined);
  });

  it('should allow tool.register hook to modify the definition', async () => {
    const mw = new CodingMiddleware();
    mw.use('tool.register', async (toolDef) => {
      return { ...toolDef, description: 'modified' };
    });
    await mw.registerTool('modTool', { description: 'original', execute: async () => {} });
    const tools = mw.getRegisteredTools();
    assert.strictEqual(tools.modTool.description, 'modified');
  });

  it('should throw on unknown hook type', () => {
    const mw = new CodingMiddleware();
    assert.throws(() => mw.use('unknown.hook', async () => {}), /Unknown hook/);
  });

  it('should clear all hooks', async () => {
    const mw = new CodingMiddleware();
    let called = false;
    mw.use('llm.before', async () => { called = true; });
    mw.clear();
    await mw.run('llm.before', {});
    assert.strictEqual(called, false);
  });
});

const { registerBuiltinMiddleware } = require('../tools/builtin-middleware');
const { CODING_TOOLS } = require('../coding-orchestrator');

describe('builtin middleware', () => {
  it('should set temperature to 0 for coding tasks', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'anthropic', model: 'claude-3' });
    const ctx = { params: {}, provider: 'anthropic', model: 'claude-3' };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.temperature, 0);
  });

  it('should omit temperature for reasoning-enabled OpenAI and Anthropic coding routes', async () => {
    for (const route of [
      { provider: 'openai', model: '@openai/gpt-5.6-sol' },
      { provider: 'anthropic', model: 'claude-opus-5' },
    ]) {
      const mw = new CodingMiddleware();
      registerBuiltinMiddleware(mw, { cwd: '/tmp', ...route });
      const ctx = {
        params: { reasoningEffort: 'xhigh' },
        ...route,
      };

      await mw.run('llm.before', ctx);

      assert.strictEqual(
        Object.hasOwn(ctx.params, 'temperature'),
        false,
        `${route.provider} reasoning requests must use the provider's sampling default`,
      );
    }
  });

  it('should cap maxTokens for ollama', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma' });
    const ctx = { params: { maxTokens: 4096 }, provider: 'ollama', model: 'gemma' };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.maxTokens, 2048);
  });

  it('should enable Gemma4 thinking with a larger output budget', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b' });
    const ctx = { params: { maxTokens: 4096 }, provider: 'ollama', model: 'gemma4:e4b', toolsAvailable: false };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.temperature, 0);
    assert.strictEqual(ctx.params.thinking, true);
    assert.strictEqual(ctx.params.reasoningEffort, 'max');
    assert.strictEqual(ctx.params.maxTokens, 8192);
    assert.strictEqual(ctx.params.options.num_ctx, 16384);
  });

  it('should keep Gemma4 thinking disabled during active tool turns', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b' });
    const ctx = { params: { maxTokens: 4096 }, provider: 'ollama', model: 'gemma4:e4b', toolsAvailable: true };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.thinking, false);
    assert.strictEqual(ctx.params.maxTokens, 8192);
    assert.strictEqual(ctx.params.options.num_ctx, 16384);
  });

  it('should keep Gemma4 26B thinking budget lower than the fast tag', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:26b' });
    const ctx = { params: { maxTokens: 4096 }, provider: 'ollama', model: 'gemma4:26b', toolsAvailable: false };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.thinking, true);
    assert.strictEqual(ctx.params.maxTokens, 6144);
  });

  it('should enable max thinking for DeepSeek V4 Pro coding turns', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'deepseek', model: 'deepseek-v4-pro' });
    const ctx = { params: { maxTokens: 4096 }, provider: 'deepseek', model: 'deepseek-v4-pro', toolsAvailable: true };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.temperature, 0);
    assert.strictEqual(ctx.params.thinking, 'enabled');
    assert.strictEqual(ctx.params.reasoningEffort, 'max');
    assert.strictEqual(ctx.params.maxTokens, 8192);
  });

  it('should disable Gemma4 thinking on benchmark no-tool turns', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b', benchmark: true });
    const ctx = { params: { maxTokens: 4096 }, provider: 'ollama', model: 'gemma4:e4b', toolsAvailable: false };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.params.thinking, false);
    assert.strictEqual(ctx.params.maxTokens, 1024);
    assert.strictEqual(ctx.params.options.num_ctx, 16384);
  });

  it('should build rich system prompt', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp/project', claudeMd: '# Rules\nUse tabs.' });
    const ctx = { params: {}, system: '', cwd: '/tmp/project', mode: 'build' };
    await mw.run('llm.before', ctx);
    assert.ok(ctx.system.includes('/tmp/project'), 'system prompt should include cwd');
    assert.ok(ctx.system.includes('Use tabs'), 'system prompt should include CLAUDE.md');
    assert.ok(ctx.system.includes('NEVER assume'), 'system prompt should include convention discovery');
    assert.ok(ctx.system.includes('minimize output'), 'system prompt should include token efficiency');
  });

  it('should preserve a pre-built rich system prompt as the base', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp/project', claudeMd: '# Rules\nUse tabs.' });
    const richBase = '# Workflow\n1. Explore first.\n# Quality compass\n- Correctness.';
    const ctx = { params: {}, system: richBase, cwd: '/tmp/project', mode: 'build' };
    await mw.run('llm.before', ctx);
    assert.ok(ctx.system.startsWith(richBase), 'rich base prompt must survive llm.before');
    assert.ok(ctx.system.includes('Use tabs'), 'CLAUDE.md still appended');
    assert.ok(ctx.system.includes('NEVER assume'), 'execution rules still appended');
    // Deterministic across turns (prompt-cache prefix stability)
    const ctx2 = { params: {}, system: richBase, cwd: '/tmp/project', mode: 'build' };
    await mw.run('llm.before', ctx2);
    assert.strictEqual(ctx.system, ctx2.system);
  });

  it('should not duplicate CLAUDE.md when the base prompt already contains it', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp/project', claudeMd: 'Use tabs everywhere.' });
    const richBase = '# Conventions\nUse tabs everywhere.';
    const ctx = { params: {}, system: richBase, cwd: '/tmp/project', mode: 'build' };
    await mw.run('llm.before', ctx);
    assert.strictEqual(ctx.system.split('Use tabs everywhere.').length - 1, 1);
  });

  it('should add Gemma4 active-tool edit guardrails', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp/project', provider: 'ollama', model: 'gemma4:e4b' });
    const ctx = { params: {}, system: '', cwd: '/tmp/project', provider: 'ollama', model: 'gemma4:e4b' };
    await mw.run('llm.before', ctx);
    assert.ok(ctx.system.includes('Gemma4 Coding Guardrails'));
    assert.ok(ctx.system.includes('complete syntactic unit'));
    assert.ok(ctx.system.includes('preserve existing behavior'));
    assert.ok(ctx.system.includes('long-lived servers'));
    assert.ok(ctx.system.includes('old_string'));
  });

  it('should separate reasoning from content', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp' });
    const ctx = { log: {} };
    const response = { content: 'answer', reasoning: 'I thought about it' };
    await mw.run('llm.after', ctx, response);
    assert.strictEqual(ctx.log.reasoning, 'I thought about it');
  });

  it('should inject task env vars into shell', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', taskEnv: { API_KEY: 'secret' } });
    const ctx = { taskEnv: { API_KEY: 'secret' } };
    const env = { HOME: '/home/user' };
    const result = await mw.run('shell.env', ctx, env);
    assert.strictEqual(result.API_KEY, 'secret');
    assert.strictEqual(result.HOME, '/home/user');
  });

  it('should block unbounded Gemma4 foreground servers in benchmarks', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b', benchmark: true });
    const ctx = { provider: 'ollama', model: 'gemma4:e4b' };
    const result = await mw.run('tool.before', ctx, 'run_shell', { command: 'node server.js' });
    assert.match(result.command, /Blocked foreground server command/);
    assert.strictEqual(result.timeout_ms, 5000);

    const bounded = await mw.run('tool.before', ctx, 'run_shell', { command: 'node server.js &' });
    assert.strictEqual(bounded.command, 'node server.js &');
  });

  it('should shorten tool descriptions for ollama', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma' });
    const ctx = { provider: 'ollama' };
    const tools = [{ name: 'edit_file', description: 'Make a targeted edit. More details here.' }];
    const result = await mw.run('tool.definitions', ctx, tools);
    assert.ok(result[0].description.length < tools[0].description.length);
  });

  it('should compact Gemma4 Ollama tool catalogs to built-in coding tools when explicitly opted in', async () => {
    // Polarity flip: MEMDA_OLLAMA_FULL_TOOL_CATALOG
    // is now default-ON stable (compaction is opt-in via "0"), so this test
    // exercises compaction the way an operator would still reach it.
    const previous = process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG;
    process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG = '0';
    try {
      const mw = new CodingMiddleware();
      registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b' });
      const ctx = { provider: 'ollama', model: 'gemma4:e4b', promptCapabilities: { skills: [], mcp: { servers: [], tools: [] } } };
      const tools = [
        { name: 'read_file', description: 'Read a file. More details.', input_schema: { type: 'object' } },
        { name: 'edit_file', description: 'Edit a file. More details.', input_schema: { type: 'object' } },
        { name: 'skill__frontend_design', description: 'Large skill bridge. More details.', input_schema: { type: 'object' } },
        { name: 'mcp__memda__memda_search_sessions', description: 'Large MCP bridge. More details.', input_schema: { type: 'object' } },
        { name: 'load_skill', description: 'Load a skill. More details.', input_schema: { type: 'object' } },
        { name: 'mcp_call', description: 'Call MCP. More details.', input_schema: { type: 'object' } },
      ];
      const result = await mw.run('tool.definitions', ctx, tools);
      assert.deepStrictEqual(result.map((tool) => tool.name), ['read_file', 'edit_file']);
      assert.ok(result.every((tool) => tool.description.endsWith('.')));
    } finally {
      if (previous === undefined) delete process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG;
      else process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG = previous;
    }
  });

  it('should serve the full tool catalog by default (MEMDA_OLLAMA_FULL_TOOL_CATALOG default-ON)', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b' });
    const ctx = { provider: 'ollama', model: 'gemma4:e4b', promptCapabilities: { skills: [], mcp: { servers: [], tools: [] } } };
    const tools = [
      { name: 'read_file', description: 'Read a file. More details.', input_schema: { type: 'object' } },
      { name: 'edit_file', description: 'Edit a file. More details.', input_schema: { type: 'object' } },
      { name: 'skill__frontend_design', description: 'Large skill bridge. More details.', input_schema: { type: 'object' } },
    ];
    const result = await mw.run('tool.definitions', ctx, tools);
    assert.deepStrictEqual(result.map((tool) => tool.name), tools.map((tool) => tool.name));
  });

  it('should keep generic skill and MCP tools for explicit Gemma4 requests when opted into compaction', async () => {
    const previous = process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG;
    process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG = '0';
    try {
      const mw = new CodingMiddleware();
      registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b' });
      const ctx = {
        provider: 'ollama',
        model: 'gemma4:e4b',
        promptCapabilities: {
          skills: [{ name: 'frontend-design' }],
          mcp: { servers: ['memda'], tools: [{ server: 'memda', tool: 'memda_search_sessions' }] },
        },
      };
      const tools = [
        { name: 'read_file', description: 'Read a file. More details.', input_schema: { type: 'object' } },
        { name: 'load_skill', description: 'Load a skill. More details.', input_schema: { type: 'object' } },
        { name: 'skill', description: 'Run a skill. More details.', input_schema: { type: 'object' } },
        { name: 'mcp_call', description: 'Call MCP. More details.', input_schema: { type: 'object' } },
        { name: 'skill__frontend_design', description: 'Large direct skill bridge. More details.', input_schema: { type: 'object' } },
      ];
      const result = await mw.run('tool.definitions', ctx, tools);
      assert.deepStrictEqual(result.map((tool) => tool.name), ['read_file', 'load_skill', 'skill', 'mcp_call']);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG;
      else process.env.MEMDA_OLLAMA_FULL_TOOL_CATALOG = previous;
    }
  });

  it('should keep additive edit guidance in the compact Gemma4 edit_file description', async () => {
    const mw = new CodingMiddleware();
    registerBuiltinMiddleware(mw, { cwd: '/tmp', provider: 'ollama', model: 'gemma4:e4b' });
    const ctx = { provider: { type: 'ollama' }, model: 'gemma4:e4b' };
    const editTool = CODING_TOOLS.find((tool) => tool.name === 'edit_file');
    const result = await mw.run('tool.definitions', ctx, [editTool]);
    assert.match(result[0].description, /for additive changes/);
    assert.match(result[0].description, /unrelated code is preserved/);
    assert.doesNotMatch(result[0].description, /fuzzy matching/);
  });
});

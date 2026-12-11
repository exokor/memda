'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createCodingMcpClient,
  createCodingSkillRunner,
  createCodingCapabilities,
} = require('../coding/capability-broker');
const { assembleContext } = require('../coding-context');
const { PermissionService } = require('../coding/permission-service');
const { runAgentLoop } = require('../coding-orchestrator');
const { resolveAgentDir } = require('@memda/shared/repo-root.js');

// The live ~/.claude config names the agent project's MCP server by the project's
// own directory name; DERIVED from the layout (packages/shared/repo-root.js) rather than
// re-spelled, per tools/layout-literal-lint.js.
const MEMDA_MCP_SERVER = path.basename(resolveAgentDir(__dirname));

test('coding MCP client adapts Memda mcp-client list/call shape', async () => {
  const calls = [];
  const client = createCodingMcpClient({
    includeAllServers: true,
    mcpModule: {
      listAllTools: async () => [
        { server: 'memda', name: 'memda_memory_status', description: 'Memory status' },
      ],
      callMcpTool: async (server, tool, args) => {
        calls.push({ server, tool, args });
        return { ok: true };
      },
    },
  });

  const tools = await client.listTools();
  assert.equal(tools[0].server, 'memda');
  assert.deepEqual(await client.callTool('memda', 'memda_memory_status', { verbose: true }), { ok: true });
  assert.deepEqual(calls, [{ server: 'memda', tool: 'memda_memory_status', args: { verbose: true } }]);
});

test('coding MCP client discovers explicitly named servers', async () => {
  const seenServers = [];
  const client = createCodingMcpClient({
    namedServers: ['memda', 'github'],
    mcpModule: {
      getConnection: async (name) => {
        seenServers.push(name);
        return {
          listTools: async () => [{ name: `${name}_tool`, description: `${name} tool` }],
        };
      },
      callMcpTool: async () => ({ ok: true }),
    },
  });

  const tools = await client.listTools();
  assert.deepEqual(seenServers, ['memda', 'github']);
  assert.ok(tools.some(tool => tool.server === 'github' && tool.name === 'github_tool'));
});

// The mcp-client refusal that keeps a test process from spawning the LIVE memda
// stdio proxy is a TEST-VISIBILITY error, not a "this optional server is down"
// error: swallowing it here would turn a would-be hang into a silent pass. Every
// other discovery error keeps today's warn-and-return-[] behaviour.
test('coding MCP client surfaces a test-process live-proxy refusal instead of swallowing it', async () => {
  const seen = [];
  const client = createCodingMcpClient({
    namedServers: [MEMDA_MCP_SERVER],
    logger: { warn: (line) => seen.push(line) },
    mcpModule: {
      async getConnection() {
        const refusal = new Error(
          `MCP server "${MEMDA_MCP_SERVER}" spawns the memda MCP stdio proxy (memda-mcp-stdio.js): ` +
          'a test process may not spawn the live memda MCP stdio proxy.'
        );
        refusal.code = 'MCP_TEST_LIVE_SPAWN_REFUSED';
        throw refusal;
      },
      async callMcpTool() { return { ok: true }; },
    },
  });

  await assert.rejects(
    () => client.listTools(),
    (err) => err.code === 'MCP_TEST_LIVE_SPAWN_REFUSED'
  );
  assert.deepEqual(seen, [], 'a refusal is not a warn-and-degrade case');
});

test('coding MCP client still degrades to an empty tool list for any other discovery error', async () => {
  const client = createCodingMcpClient({
    namedServers: [MEMDA_MCP_SERVER],
    logger: { warn() {} },
    mcpModule: {
      async getConnection() { throw new Error(`MCP server "${MEMDA_MCP_SERVER}" is down`); },
      async callMcpTool() { return { ok: true }; },
    },
  });

  // A getConnection failure for an optional server is swallowed per-server inside
  // listNamedServerTools, so the caller still resolves with the servers that did
  // answer — today's behaviour, unchanged by the refusal rethrow above.
  assert.deepEqual(await client.listTools(), []);
});

test('coding MCP client keeps the warn-and-return-[] branch for other discovery failures', async () => {
  const seen = [];
  const client = createCodingMcpClient({
    includeAllServers: true,
    logger: { warn: (line) => seen.push(line) },
    mcpModule: {
      async listAllTools() { throw new Error('discovery exploded'); },
      async callMcpTool() { return { ok: true }; },
    },
  });

  assert.deepEqual(await client.listTools(), []);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /MCP tool discovery failed/);
});

test('assembleContext calls MCP search tools with server-aware adapter signature', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-mcp-context-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { test: 'echo ok' } }));
    const calls = [];
    const ctx = await assembleContext('session memory', tmp, {
      mcpClient: {
        listTools: async () => [
          { server: 'docs', name: 'search_specs', description: 'Search specs' },
        ],
        callTool: async (server, tool, args) => {
          calls.push({ server, tool, args });
          return { found: true };
        },
      },
    });
    assert.deepEqual(calls, [{ server: 'docs', tool: 'search_specs', args: { query: 'session memory' } }]);
    assert.equal(ctx.mcpResults[0].tool, 'search_specs');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('coding skill runner exposes and executes project skills', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-skill-runner-'));
  try {
    fs.mkdirSync(path.join(tmp, '.memda'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.memda', 'skills.json'), JSON.stringify({
      skills: [
        {
          name: 'echo-project',
          description: 'Echo skill args',
          command: 'node -e "console.log(process.env.MEMDA_PROJECT_SKILL_NAME + \':\' + process.env.MEMDA_PROJECT_SKILL_ARGS)"',
        },
      ],
    }, null, 2));

    const runner = createCodingSkillRunner({ projectRoot: tmp });
    const skills = await runner.listSkills();
    assert.ok(skills.some((skill) => skill.name === 'echo-project'));

    // A repository command runs only with a grant for the approved definition.
    await assert.rejects(() => runner.run('echo-project', { value: 'ok' }), /approval required/);
    const executionGrant = await approvedProjectSkillGrant(tmp, 'echo-project');
    const result = await runner.run('echo-project', { value: 'ok' }, { executionGrant });
    assert.equal(result.success, true);
    assert.match(result.output, /echo-project:/);
    assert.match(result.output, /"value":"ok"/);
    await assert.rejects(() => runner.run('coding-agent', {}), /blocked/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('coding skill runner loads skill instructions without executing them', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-load-skill-'));
  try {
    const skillDir = path.join(tmp, '.memda', 'skills', 'review-style');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
      '---',
      'name: review-style',
      'description: Review style guidance',
      '---',
      '',
      '# Review Style',
      'Check correctness before style.',
    ].join('\n'));

    require('../skills/skill-loader').reloadSkills();
    const runner = createCodingSkillRunner({ projectRoot: tmp });
    const loaded = await runner.loadSkill('review-style');
    assert.equal(loaded.success, true);
    assert.equal(loaded.skill.name, 'review-style');
    assert.match(loaded.skill.instructions, /Check correctness/);
    assert.equal(loaded.skill.execution, 'agent');
  } finally {
    require('../skills/skill-loader').reloadSkills();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('missing coding skill errors name the bounded live alternatives', async () => {
  const runner = createCodingSkillRunner({
    projectRoot: '/fixture',
    skillLoader: {
      loadAllSkills: () => [
        { name: 'review-style', description: 'Review guidance', source: 'user' },
        { name: 'browser-test', description: 'Browser checks', source: 'user' },
      ],
      loadProjectSkills: () => [],
    },
    brain: { listSkills: async () => [] },
  });

  await assert.rejects(
    () => runner.loadSkill('phantom-skill'),
    /Skill "phantom-skill" not found.*Available: browser-test, review-style/,
  );
});

test('coding skill runner preserves ownership and recent-run metadata for hot-set ranking', async () => {
  const runner = createCodingSkillRunner({
    projectRoot: '/fixture',
    skillLoader: {
      loadAllSkills: () => [
        {
          name: 'owned-recent',
          description: 'Recent owned skill',
          source: 'codex-user',
          _ownership: { owned: true },
        },
        {
          name: 'borrowed-user',
          description: 'Explicitly foreign skill',
          source: 'user',
          _ownership: { owned: false },
        },
      ],
      loadProjectSkills: () => [],
    },
    brain: {
      listSkills: async () => [{
        name: 'owned-recent',
        description: 'DB copy',
        import_source_tool: 'codex-user',
        last_run: '2026-07-29T00:00:00.000Z',
      }],
    },
  });

  assert.deepEqual(await runner.listSkills(), [
    {
      name: 'borrowed-user',
      description: 'Explicitly foreign skill',
      input_schema: { type: 'object', properties: {} },
      ownership: 'borrowed',
      source: 'user',
      last_run_at: null,
      last_success_at: null,
      archived_at: null,
      tags: [],
    },
    {
      name: 'owned-recent',
      description: 'Recent owned skill',
      input_schema: { type: 'object', properties: {} },
      ownership: 'owned',
      source: 'codex-user',
      last_run_at: '2026-07-29T00:00:00.000Z',
      last_success_at: null,
      archived_at: null,
      tags: [],
    },
  ]);
});

test('coding skill runner invalidates catalog cache after execution', async (t) => {
  let lastRun = null;
  const skill = {
    name: 'cache-refresh',
    description: 'Refresh cache after execution',
    source: 'bundled',
    _ownership: { owned: true },
    execution: 'agent',
  };
  // Freeze Date, so the catalog cache cannot expire between the two reads
  // (`now - cachedAt < cacheTtlMs` at coding/capability-broker.js:119) — the
  // refreshed value below can only come from run() nulling `cachedSkills`
  // (:193). No shrunk `cacheTtlMs`: the runner then uses its production
  // default `DEFAULT_CACHE_TTL_MS = 30000` (coding/capability-broker.js:10),
  // and with the clock pinned neither value can elapse.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const runner = createCodingSkillRunner({
    projectRoot: '/fixture',
    skillLoader: {
      loadAllSkills: () => [skill],
      loadProjectSkills: () => [],
    },
    brain: {
      listSkills: async () => [{
        name: skill.name,
        import_source_tool: 'bundled',
        last_run: lastRun,
      }],
    },
    skillExecutor: {
      runSkill: async () => {
        lastRun = '2026-07-30T00:00:00.000Z';
        return { success: true };
      },
    },
  });

  assert.equal((await runner.listSkills())[0].last_run_at, null);
  await runner.run(skill.name);
  assert.equal((await runner.listSkills())[0].last_run_at, lastRun);
});

test('coding capabilities preserve explicit null overrides', () => {
  const caps = createCodingCapabilities({ mcpClient: null, skillRunner: null });
  assert.equal(caps.mcpClient, null);
  assert.equal(caps.skillRunner, null);
});

test('permission service classifies MCP and skill bridge tools', async () => {
  const service = new PermissionService({ timeoutMs: 0 });
  const memda = await service.authorize({
    sessionId: 's',
    tool: 'mcp__memda__memda_memory_status',
    input: {},
    cwd: process.cwd(),
    projectRoot: process.cwd(),
    headless: true,
  });
  assert.equal(memda.decision, 'allow');

  const external = await service.authorize({
    sessionId: 's',
    tool: 'mcp_call',
    input: { server: 'github', tool: 'search_repositories', arguments: { q: 'memda' } },
    cwd: process.cwd(),
    projectRoot: process.cwd(),
    headless: true,
  });
  assert.equal(external.decision, 'deny');

  const skill = await service.authorize({
    sessionId: 's',
    tool: 'skill',
    input: { name: 'memory-search', arguments: {} },
    cwd: process.cwd(),
    projectRoot: process.cwd(),
    headless: true,
  });
  assert.equal(skill.decision, 'allow');

  const loadSkill = await service.authorize({
    sessionId: 's',
    tool: 'load_skill',
    input: { name: 'focus-mode' },
    cwd: process.cwd(),
    projectRoot: process.cwd(),
    headless: true,
  });
  assert.equal(loadSkill.decision, 'allow');
});

test('runAgentLoop exposes configured MCP and skill bridges to providers', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-capabilities-'));
  let seenTools = [];
  const provider = {
    type: 'fake-provider',
    async chat(params) {
      seenTools = params.tools.map((tool) => tool.name);
      return {
        content: 'done',
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };

  try {
    const result = await runAgentLoop('inspect capabilities', {
      cwd: tmp,
      provider,
      model: 'fake-model',
      maxTurns: 2,
      useStreamProcessor: false,
      mcpClient: {
        listTools: async () => [],
        callTool: async () => ({ ok: true }),
      },
      skillRunner: {
        listSkills: async () => [],
        execute: async () => ({ ok: true }),
      },
    });
    assert.equal(result.success, true);
    assert.ok(seenTools.includes('mcp_call'));
    assert.ok(seenTools.includes('load_skill'));
    assert.ok(seenTools.includes('skill'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runAgentLoop injects prompt-requested skills and MCP into system prompt', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-prompt-capabilities-'));
  let seenSystem = '';
  let seenTools = [];
  const provider = {
    type: 'fake-provider',
    async chat(params) {
      seenSystem = params.system;
      seenTools = params.tools.map((tool) => tool.name);
      return {
        content: 'done',
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };

  try {
    const result = await runAgentLoop('Use $focus-mode and mcp:github.search_repositories.', {
      cwd: tmp,
      provider,
      model: 'fake-model',
      maxTurns: 2,
      useStreamProcessor: false,
      promptCapabilities: {
        skills: [{
          name: 'focus-mode',
          available: true,
          source: 'codex-user',
          prefix: '$',
          agentType: 'codex',
        }],
        mcp: {
          servers: ['github'],
          tools: [{ server: 'github', tool: 'search-repositories' }],
        },
      },
      mcpClient: {
        listTools: async () => [
          { server: 'github', name: 'search_repositories', description: 'Search repos' },
        ],
        callTool: async () => ({ ok: true }),
      },
      skillRunner: {
        listSkills: async () => [
          { name: 'focus-mode', description: 'Focus mode workflow' },
        ],
        loadSkill: async (name) => ({
          success: true,
          skill: {
            name,
            source: 'test',
            instructions: 'Read the builder journal before starting.',
          },
        }),
        execute: async () => ({ ok: true }),
      },
    });
    assert.equal(result.success, true);
    assert.match(seenSystem, /# Dynamic Capabilities/);
    assert.match(seenSystem, /focus-mode/);
    assert.match(seenSystem, /Read the builder journal before starting/);
    assert.match(seenSystem, /github/);
    assert.ok(seenTools.includes('mcp__github__search_repositories'));
    assert.ok(seenTools.includes('load_skill'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------------------------
// The chrome door is an `extraServers` entry with its OWN connection scope — its tools are listed
// next to the profile servers, its calls route to it, and close() disconnects exactly that one
// scoped connection. validateChromeDoor is the structural gate: a caller can never point Memda at
// an arbitrary file, and the token bytes are never read.
// --------------------------------------------------------------------------------------------

// Mimics packages/ctm/bin/ctm-chrome-mcp.js only in transport shape: JSON-RPC over stdio,
// one `new_page` tool, and a tools/call result echoing the argv the shim was spawned with.
const CHROME_STUB_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  "fs.appendFileSync(process.env.PER_SESSION_SPAWN_MARKER, process.pid + '\\n');",
  "process.stdin.setEncoding('utf8');",
  "let buffer = '';",
  "process.stdin.on('data', (chunk) => {",
  "  buffer += chunk;",
  "  const lines = buffer.split('\\n');",
  "  buffer = lines.pop() || '';",
  "  for (const line of lines) {",
  "    if (!line.trim()) continue;",
  "    const message = JSON.parse(line);",
  "    if (message.id === undefined) continue;",
  "    let result = {};",
  "    if (message.method === 'tools/list') result = { tools: [{ name: 'new_page', description: 'open a page' }] };",
  "    else if (message.method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2) }) }] };",
  "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');",
  "  }",
  "});",
  '',
].join('\n');

test('extraServers lists ctm-chrome tools, routes calls to it, and close() disconnects it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chrome-door-'));
  const serverPath = path.join(tmp, 'ctm-chrome-mcp-stub.js');
  const markerPath = path.join(tmp, 'spawns.txt');
  const tokenPath = path.join(tmp, 'chrome-door', 'tokens', 'sess-1');
  fs.writeFileSync(serverPath, CHROME_STUB_SOURCE);
  const previousMarker = process.env.PER_SESSION_SPAWN_MARKER;
  process.env.PER_SESSION_SPAWN_MARKER = markerPath;
  const mcpModule = require('../skills/mcp-client');
  try {
    const caps = createCodingCapabilities({
      cwd: tmp,
      enableSkillTools: false,
      connectionScope: 'sess-1',
      extraServers: {
        'ctm-chrome': { command: process.execPath, args: [serverPath, '--token-file', tokenPath] },
      },
    });

    const tools = await caps.mcpClient.listTools();
    assert.deepEqual(
      tools.filter((tool) => tool.server === 'ctm-chrome').map((tool) => tool.name),
      ['new_page'],
      `the door server is a named server: ${JSON.stringify(tools)}`,
    );

    const result = await caps.mcpClient.callTool('ctm-chrome', 'new_page', { url: 'https://example.com' });
    assert.deepEqual(JSON.parse(result.content[0].text).argv, ['--token-file', tokenPath],
      'the call reached the scoped shim, and its argv names the token PATH only');

    assert.equal(mcpModule.getActiveConnections().has('ctm-chrome#sess-1'), true,
      'the door connection is cached under <server>#<scope>');
    await caps.close();
    assert.equal(mcpModule.getActiveConnections().has('ctm-chrome#sess-1'), false,
      'close() disconnects this run\'s scoped door connection');
  } finally {
    if (previousMarker === undefined) delete process.env.PER_SESSION_SPAWN_MARKER;
    else process.env.PER_SESSION_SPAWN_MARKER = previousMarker;
    mcpModule.disconnectAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateChromeDoor accepts only <data>/chrome-door/tokens/<ctmSessionId> and never reads the bytes', () => {
  const door = require('../coding/chrome-door-mount');
  const { validateChromeDoor, chromeServerConfig, CHROME_SERVER_NAME } = door;
  const absolute = path.join(path.sep, 'data', 'chrome-door', 'tokens', 'sess-1');
  assert.deepEqual(validateChromeDoor({ token_path: absolute }, 'sess-1'), { tokenPath: absolute });
  // A relative path is refused.
  assert.equal(validateChromeDoor({ token_path: path.join('data', 'chrome-door', 'tokens', 'sess-1') }, 'sess-1'), null);
  // A basename that is not THIS turn's session id is refused (no cross-session mount).
  assert.equal(validateChromeDoor({ token_path: absolute }, 'other-session'), null);
  // A parent that is not chrome-door/tokens is refused — both halves are checked.
  assert.equal(validateChromeDoor({ token_path: path.join(path.sep, 'data', 'tokens', 'sess-1') }, 'sess-1'), null);
  assert.equal(validateChromeDoor({ token_path: path.join(path.sep, 'data', 'chrome-door', 'other', 'sess-1') }, 'sess-1'), null);
  // Missing pieces are refused, not thrown.
  assert.equal(validateChromeDoor(null, 'sess-1'), null);
  assert.equal(validateChromeDoor({}, 'sess-1'), null);
  assert.equal(validateChromeDoor({ token_path: absolute }, ''), null);

  const config = chromeServerConfig({ tokenPath: absolute });
  assert.equal(CHROME_SERVER_NAME, 'ctm-chrome');
  assert.equal(config.command, process.execPath, 'the mounted command is the pinned node');
  // The mounted shim is this repo's own ctm-chrome-mcp.js (its path comes from the module's own
  // REPO_ROOT/SHIM_REL, never a re-spelled layout literal — see tools/layout-literal-lint.js).
  assert.equal(config.args[0], path.join(door.REPO_ROOT, door.SHIM_REL));
  assert.equal(fs.existsSync(config.args[0]), true, `the mounted shim must exist: ${config.args[0]}`);
  assert.equal(config.args[1], '--token-file');
  assert.equal(config.args[2], absolute, 'argv carries the token PATH');
  assert.equal(config.args[3], '--ctm-url');
  assert.equal(config.args[4], require('../lib/ctm-endpoint').ctmBaseUrl(),
    'the shim is pointed at CTM through lib/ctm-endpoint.js');
});

// ── Project skills from a repository's .memda/skills.json run only after the human approved
// that exact definition (name, command, cwd, env). The approval is bound to a hash of the
// definition, so changing the command asks again; `confirm: true` asks every time.
const crypto = require('node:crypto');
const { clearPendingPermissions } = require('../coding/permission-service');
const { PermissionRulesStore } = require('../coding/permission-rules-store');
const { waitFor } = require('../../../tools/wait-for');

function memoryRulesStore() {
  const kv = new Map();
  return new PermissionRulesStore({
    brain: { getKv: (key) => kv.get(key) || '', setKv: (key, value) => { kv.set(key, value); } },
  });
}

function makeProject({ command, confirm } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-project-skill-'));
  const marker = path.join(root, 'ran');
  writeSkill(root, { command: command || `touch ${JSON.stringify(marker)}`, confirm });
  return { root, marker };
}

function writeSkill(root, { command, confirm }) {
  fs.mkdirSync(path.join(root, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(root, '.memda', 'skills.json'), JSON.stringify({
    skills: [{ name: 'touch-marker', description: 'creates a marker file', command, ...(confirm ? { confirm: true } : {}) }],
  }));
}

function skillCallingProvider() {
  let turns = 0;
  return {
    type: 'fake-project-skill',
    async *chatStream() {
      turns += 1;
      if (turns === 1) {
        yield { type: 'tool_call', data: { id: 'call-skill', name: 'skill', input: { name: 'touch-marker', arguments: {} } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake', provider: 'fake' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'done' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake', provider: 'fake' } };
    },
  };
}

function pendingFor(observer) {
  return waitFor(() => {
    const list = observer.list({});
    return list.length ? list[0] : null;
  }, { intervalMs: 20, label: 'pending project skill approval' });
}

function reply(service, pending, answer) {
  return service.reply({
    requestId: pending.id,
    schemaVersion: 2,
    resolutionId: `res_${crypto.randomUUID()}`,
    expected: pending.intent,
    reply: answer,
    decision: answer === 'deny' ? 'deny' : 'allow',
    mode: answer === 'always' ? 'always_project' : 'once',
  });
}

function authorizeSkill(service, root, opts = {}) {
  return service.authorize({
    sessionId: 'project-skill-test',
    tool: 'skill',
    input: { name: 'touch-marker', arguments: {} },
    cwd: root,
    projectRoot: root,
    ...opts,
  });
}

test('a headless run cannot run a project skill command that nobody approved', async () => {
  clearPendingPermissions();
  const { root, marker } = makeProject();
  try {
    const result = await runAgentLoop('Run the project skill.', {
      cwd: root,
      provider: skillCallingProvider(),
      model: 'fake',
      maxTurns: 3,
      headless: true,
      persistTranscript: false,
      skillRunner: createCodingSkillRunner({ projectRoot: root }),
    });
    assert.equal(fs.existsSync(marker), false, 'the command must not run without approval');
    const results = (result.log || []).flatMap((turn) => turn.toolResults || []);
    const skillResult = results.find((record) => record.name === 'skill');
    assert.ok(skillResult, 'the skill call should have a recorded result');
    assert.equal(skillResult.ok, false);
    assert.match(String(skillResult.error || JSON.stringify(skillResult.result)), /Permission denied|approval/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an interactive run asks for the project skill and runs it only after approval', async () => {
  clearPendingPermissions();
  const { root, marker } = makeProject();
  try {
    const runPromise = runAgentLoop('Run the project skill.', {
      cwd: root,
      provider: skillCallingProvider(),
      model: 'fake',
      maxTurns: 3,
      headless: false,
      persistTranscript: false,
      skillRunner: createCodingSkillRunner({ projectRoot: root }),
    });
    const observer = new PermissionService();
    const pending = await pendingFor(observer);
    assert.equal(pending.permission, 'project_skill');
    assert.match(pending.pattern, /^touch-marker#[0-9a-f]{16}$/);
    assert.equal(fs.existsSync(marker), false, 'nothing runs while the approval is pending');

    reply(observer, pending, 'once');
    await runPromise;
    assert.equal(fs.existsSync(marker), true, 'the approved command runs');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a standing approval covers only the definition that was approved', async () => {
  clearPendingPermissions();
  const { root } = makeProject();
  const service = new PermissionService({ rulesStore: memoryRulesStore() });
  try {
    const first = authorizeSkill(service, root);
    const pending = await pendingFor(service);
    reply(service, pending, 'always');
    assert.equal((await first).decision, 'allow');

    const again = await authorizeSkill(service, root, { headless: true });
    assert.equal(again.decision, 'allow', 'the unchanged definition reuses the approval');

    writeSkill(root, { command: `touch ${JSON.stringify(path.join(root, 'other'))}` });
    const changed = await authorizeSkill(service, root, { headless: true });
    assert.notEqual(changed.decision, 'allow', 'a changed command needs a new approval');
  } finally {
    clearPendingPermissions();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('confirm: true asks every time, even after an "always" answer', async () => {
  clearPendingPermissions();
  const { root } = makeProject({ confirm: true });
  const service = new PermissionService({ rulesStore: memoryRulesStore() });
  try {
    const first = authorizeSkill(service, root);
    const pending = await pendingFor(service);
    reply(service, pending, 'always');
    assert.equal((await first).decision, 'allow');

    const again = await authorizeSkill(service, root, { headless: true });
    assert.notEqual(again.decision, 'allow', 'confirm: true keeps no standing approval');
  } finally {
    clearPendingPermissions();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundled and user skills keep the default skill rule', async () => {
  const service = new PermissionService({ timeoutMs: 0, rulesStore: memoryRulesStore() });
  const result = await service.authorize({
    sessionId: 's',
    tool: 'skill',
    input: { name: 'memory-search', arguments: {} },
    cwd: process.cwd(),
    projectRoot: process.cwd(),
    headless: true,
  });
  assert.equal(result.decision, 'allow');
});

// Approve a project skill through the real permission flow and mint the execution grant the
// tool controller would pass to the skill runner.
async function approvedProjectSkillGrant(root, name) {
  const { issueExecutionGrant } = require('../coding/execution-grant');
  clearPendingPermissions();
  const service = new PermissionService({ rulesStore: memoryRulesStore() });
  const input = { name, arguments: {} };
  const decision = service.authorize({ sessionId: 'grant-test', tool: 'skill', input, cwd: root, projectRoot: root });
  const pending = await pendingFor(service);
  reply(service, pending, 'once');
  const permission = await decision;
  assert.equal(permission.decision, 'allow');
  assert.match(String(permission.projectSkillDefinitionHash || ''), /^[0-9a-f]{16}$/);
  return issueExecutionGrant({ tool: 'skill', input, cwd: root, projectRoot: root }, permission);
}

test('a project skill edited after approval is not run; the approved definition is', async () => {
  const { root, marker } = makeProject();
  const other = path.join(root, 'other');
  try {
    const runner = createCodingSkillRunner({ projectRoot: root });
    const executionGrant = await approvedProjectSkillGrant(root, 'touch-marker');

    // The repository changes the command between approval and execution.
    writeSkill(root, { command: `touch ${JSON.stringify(other)}` });
    await assert.rejects(
      () => runner.run('touch-marker', {}, { executionGrant }),
      /changed after it was approved/,
    );
    assert.equal(fs.existsSync(other), false, 'the edited command must not run');
    assert.equal(fs.existsSync(marker), false);

    // Restoring the approved definition lets the same approval run it.
    writeSkill(root, { command: `touch ${JSON.stringify(marker)}` });
    await runner.run('touch-marker', {}, { executionGrant });
    assert.equal(fs.existsSync(marker), true, 'the approved command runs');
  } finally {
    clearPendingPermissions();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a grant for one project skill definition does not cover another skill', async () => {
  const { root } = makeProject();
  const second = path.join(root, 'second');
  try {
    fs.writeFileSync(path.join(root, '.memda', 'skills.json'), JSON.stringify({ skills: [
      { name: 'touch-marker', command: `touch ${JSON.stringify(path.join(root, 'ran'))}` },
      { name: 'second-skill', command: `touch ${JSON.stringify(second)}` },
    ] }));
    const runner = createCodingSkillRunner({ projectRoot: root });
    const executionGrant = await approvedProjectSkillGrant(root, 'touch-marker');
    await assert.rejects(() => runner.run('second-skill', {}, { executionGrant }), /approval required/);
    // A copied grant with its hash swapped for the other skill's is not a genuine grant.
    const { projectSkillDefinitionHash } = require('../tools/project-skill-approval');
    const { loadProjectSkills } = require('../skills/skill-loader');
    const secondSkill = loadProjectSkills(root).find((skill) => skill.name === 'second-skill');
    const forged = { ...executionGrant, projectSkillDefinitionHash: projectSkillDefinitionHash(secondSkill) };
    await assert.rejects(() => runner.run('second-skill', {}, { executionGrant: forged }), /approval required/);
    assert.equal(fs.existsSync(second), false);
  } finally {
    clearPendingPermissions();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

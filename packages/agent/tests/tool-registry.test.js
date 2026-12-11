'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ToolRegistry } = require('../coding/tool-registry');
const { CodingMiddleware } = require('../tools/coding-middleware');

test('ToolRegistry merges built-in and middleware registered tools', async () => {
  const middleware = new CodingMiddleware();
  await middleware.registerTool('middleware_echo', {
    description: 'Echo a value',
    parameters: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    execute: async (args) => ({ echoed: args.value }),
  });

  const registry = new ToolRegistry({
    builtinTools: [{ name: 'read_file', description: 'Read', input_schema: { type: 'object', properties: {} } }],
    middleware,
    localTools: { executeLocalTool: async () => null },
  });
  const defs = await registry.getDefinitions({});
  const names = defs.map((tool) => tool.name).sort();

  assert.deepEqual(names, ['middleware_echo', 'read_file']);
  assert.equal(defs.find((tool) => tool.name === 'middleware_echo').input_schema.required[0], 'value');
  assert.deepEqual(await registry.execute('middleware_echo', { value: 'ok' }), { echoed: 'ok' });
});

test('ToolRegistry runs tool.definitions middleware on the final list', async () => {
  const middleware = new CodingMiddleware();
  middleware.use('tool.definitions', async (_ctx, tools) => tools.map((tool) => ({
    ...tool,
    description: `${tool.description} adapted`,
  })));
  const registry = new ToolRegistry({
    builtinTools: [{ name: 'run_shell', description: 'Run shell.', input_schema: { type: 'object', properties: {} } }],
    middleware,
  });

  const defs = await registry.getDefinitions({ provider: 'ollama' });
  assert.equal(defs[0].description, 'Run shell. adapted');
});

test('ToolRegistry exposes stable metadata-rich ToolSpecs without changing public definitions', async () => {
  const registry = new ToolRegistry({
    builtinTools: [
      {
        name: 'write_file',
        description: 'Write',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
          helper: () => 'not public',
        },
      },
      {
        name: 'read_file',
        description: 'Read',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
  });

  const defs = await registry.getDefinitions({});
  assert.deepEqual(defs.map((tool) => tool.name), ['read_file', 'write_file']);
  assert.deepEqual(Object.keys(defs[0]).sort(), ['description', 'input_schema', 'name']);

  const specs = await registry.getToolSpecs({});
  assert.deepEqual(specs.map((tool) => tool.name), ['read_file', 'write_file']);
  assert.equal(specs[0].readOnly, true);
  assert.equal(specs[0].sideEffect, 'read');
  assert.equal(specs[0].approval, 'never');
  assert.equal(specs[0].supportsParallel, true);
  assert.equal(specs[0].interruptBehavior, 'cancel');
  assert.equal(specs[0].telemetryPolicy, 'safe-summary');
  assert.equal(specs[0].renderHint, 'collapsed-read');
  assert.equal(specs[0].sandboxProfile, 'readonly');
  assert.equal(specs[1].readOnly, false);
  assert.equal(specs[1].sideEffect, 'write');
  assert.equal(specs[1].approval, 'required');
  assert.equal(specs[1].interruptBehavior, 'block');
  assert.equal(specs[1].renderHint, 'expanded-action');
  assert.equal(specs[1].sandboxProfile, 'workspace');
  assert.equal(specs[1].input_schema.helper, undefined);
});

test('ToolRegistry returns invalid tool results instead of throwing on unknown tools', async () => {
  const registry = new ToolRegistry({ localTools: { executeLocalTool: async () => null } });
  const result = await registry.execute('missing_tool', {});

  assert.equal(result.invalid, true);
  assert.match(result.error, /Unknown tool/);
});

test('ToolRegistry sanitizes schemas and validates required arguments', async () => {
  const calls = [];
  const registry = new ToolRegistry();
  registry.register('needs_value', {
    description: 'Needs a value',
    input_schema: {
      type: 'object',
      properties: {
        value: { type: 'string' },
        mode: { type: 'string', default: 'fast' },
      },
      required: ['value', 'missing_from_properties'],
      helper: () => 'not public',
    },
    execute: async (args) => {
      calls.push(args);
      return { ok: true };
    },
  });

  const [definition] = await registry.getDefinitions({});
  assert.deepEqual(definition.input_schema.required, ['value']);
  assert.equal(definition.input_schema.helper, undefined);

  const missing = await registry.execute('needs_value', {});
  assert.equal(missing.invalid, true);
  assert.match(missing.error, /Missing required argument: value/);

  assert.deepEqual(await registry.execute('needs_value', { value: 'x' }), { ok: true });
  assert.deepEqual(calls[0], { value: 'x', mode: 'fast' });
});

test('ToolRegistry filters by toolset and availability before exposure and execution', async () => {
  const registry = new ToolRegistry();
  registry.register('always_on', {
    description: 'Generic',
    execute: async () => ({ ok: true }),
  });
  registry.register('mcp_only', {
    description: 'MCP scoped',
    toolsets: ['mcp'],
    execute: async () => ({ ok: true }),
  });
  registry.register('coding_only', {
    description: 'Coding scoped',
    toolsets: ['coding'],
    available: () => ({ available: false, reason: 'workspace unavailable' }),
    execute: async () => ({ ok: true }),
  });

  assert.deepEqual((await registry.getDefinitions({ toolsets: ['mcp'] })).map((tool) => tool.name), ['always_on', 'mcp_only']);
  assert.deepEqual((await registry.getDefinitions({ toolsets: ['coding'] })).map((tool) => tool.name), ['always_on']);

  const unavailable = await registry.execute('coding_only', {});
  assert.equal(unavailable.invalid, true);
  assert.match(unavailable.error, /workspace unavailable/);
});

test('ToolRegistry exposes generic MCP and skill bridges when configured', async () => {
  const calls = [];
  const registry = new ToolRegistry({
    mcpClient: {
      callTool: async (server, tool, args) => {
        calls.push({ server, tool, args });
        return { ok: true };
      },
    },
    skillRunner: async (args) => ({ skill: args.name }),
  });

  const defs = await registry.getDefinitions({});
  assert.ok(defs.some((tool) => tool.name === 'mcp_call'));
  assert.ok(defs.some((tool) => tool.name === 'skill'));
  assert.deepEqual(await registry.execute('mcp_call', { server: 's', tool: 't', arguments: { a: 1 } }), { ok: true });
  assert.deepEqual(calls, [{ server: 's', tool: 't', args: { a: 1 } }]);
  assert.deepEqual(await registry.execute('skill', { name: 'demo' }), { skill: 'demo' });
});

test('ToolRegistry exposes load_skill and read_skill_file bridges', async () => {
  const registry = new ToolRegistry({
    skillRunner: {
      listSkills: async () => [{ name: 'debugger', description: 'Debug', allowed_tools: ['read_file'] }],
      loadSkill: async (name) => ({ success: true, skill: { name, instructions: 'Use carefully.' } }),
      readSkillFile: async (name, filePath) => ({ success: true, skill: name, path: filePath, content: 'details' }),
    },
  });

  const defs = await registry.getDefinitions({});
  assert.ok(defs.some((tool) => tool.name === 'load_skill'));
  assert.ok(defs.some((tool) => tool.name === 'read_skill_file'));

  assert.deepEqual(await registry.execute('load_skill', { name: 'debugger' }), {
    success: true,
    skill: { name: 'debugger', instructions: 'Use carefully.' },
  });
  assert.deepEqual(await registry.execute('read_skill_file', { name: 'debugger', path: 'references/a.md' }), {
    success: true,
    skill: 'debugger',
    path: 'references/a.md',
    content: 'details',
  });
});

test('ToolRegistry exposes MCP listTools entries as named bridge tools', async () => {
  const calls = [];
  const registry = new ToolRegistry({
    mcpClient: {
      listTools: async () => [
        {
          server: 'github-main',
          name: 'search/repositories',
          description: 'Search repositories',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
      ],
      callTool: async (server, tool, args) => {
        calls.push({ server, tool, args });
        return { results: ['repo'] };
      },
    },
  });

  const defs = await registry.getDefinitions({});
  const named = defs.find((tool) => tool.name === 'mcp__github_main__search_repositories');
  assert.ok(named);
  assert.equal(named.input_schema.required[0], 'query');

  assert.deepEqual(await registry.execute(named.name, { query: 'example-repo' }), { results: ['repo'] });
  assert.deepEqual(calls, [{ server: 'github-main', tool: 'search/repositories', args: { query: 'example-repo' } }]);
});

test('ToolRegistry exposes skill catalogs as named bridge tools', async () => {
  const calls = [];
  const skillRunner = async (args) => {
    calls.push(args);
    return { ok: true, skill: args.name };
  };
  skillRunner.listSkills = async () => [
    {
      name: 'review-pr',
      description: 'Review a pull request',
      input_schema: {
        type: 'object',
        properties: { pr: { type: 'number' } },
        required: ['pr'],
      },
    },
  ];
  skillRunner.loadSkill = async (name) => ({ success: true, skill: { name, instructions: 'Review carefully.' } });
  const registry = new ToolRegistry({ skillRunner });

  const defs = await registry.getDefinitions({});
  assert.ok(defs.some((tool) => tool.name === 'load_skill'));
  const named = defs.find((tool) => tool.name === 'skill__review_pr');
  assert.ok(named);
  assert.equal(named.input_schema.required[0], 'pr');

  assert.deepEqual(await registry.execute('load_skill', { name: 'review-pr' }), {
    success: true,
    skill: { name: 'review-pr', instructions: 'Review carefully.' },
  });
  assert.deepEqual(await registry.execute(named.name, { pr: 42 }), { ok: true, skill: 'review-pr' });
  assert.deepEqual(calls, [{ name: 'review-pr', arguments: { pr: 42 } }]);
});

// ─────────────────────────────────────────────────────────────────────────────
// The three read-only GitHub tools.
// Pure unit tier: one fake world with two accounts and a fake native boundary, no
// filesystem, no network, no real account and no CTM (the binding lookup is a stub whose answer is
// parsed exactly as CTM's own route answers).
// ─────────────────────────────────────────────────────────────────────────────

const { createGithubTools, callerIdentity } = require('../github/tools');
const {
  TOOL_NAMES: GITHUB_MCP_NAMES,
  LOCAL_TOOL_NAMES: GITHUB_LOCAL_NAMES,
  TOOLS: GITHUB_MCP_TOOLS,
  LOCAL_TOOLS: GITHUB_LOCAL_TOOLS,
  ANNOTATIONS: GITHUB_ANNOTATIONS,
  OUTPUT_SCHEMAS: GITHUB_OUTPUT_SCHEMAS,
  executeLocal: githubExecuteLocal,
} = require('../lib/github-mcp-tools');
const {
  GITHUB_CALLER_TOOLS, CALLER_IDENTITY_TOOLS, attachDelegateCallerContext,
} = require('../llm/worker-mcp-routing');
const { ASSISTANT_SAFE_ALLOW_TOOLS } = require('../coding/permission-service');

const ACCOUNT_A = {
  accountId: '11111111-1111-4111-8111-111111111111', login: 'acme-a', enabled: true, machineId: 'machine-a',
  checkedAt: '2026-11-09T00:00:00.000Z', verifiedAt: '2026-11-09T00:00:00.000Z', lastApiOutcome: 'ok', storage: 'managed',
};
const ACCOUNT_B = { ...ACCOUNT_A, accountId: '22222222-2222-4222-8222-222222222222', login: 'acme-b', storage: 'keyring' };
// A NEGATIVE account-id fixture: a valid-shape UUID that is genuinely upper-case. `ACCOUNT_A`'s id is
// all digits, so `.toUpperCase()` on IT is a no-op — the production rule (canonical lower-case only)
// would accept it, and a test built on it would be asserting the opposite of what it reads.
const UPPER_CASE_ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase();
// The caller identities CTM resolves (provider thread ids / CTM session ids are opaque strings; the
// fixtures use UUIDs because that is the shape the routes carry).
const CTM_SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CTM_SESSION_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CLOCK_ISO = '2026-11-09T12:00:00.000Z';
const SENTINEL = 'ghp_SYNTHETIC_SENTINEL_do_not_leak';

// A well-formed CTM binding answer: every field the route contracts for, and nothing else.
function bound(accountId, extra = {}) {
  return { ctmSessionId: CTM_SESSION_ID, machineId: 'machine-a', accountId, source: 'session', revision: 1, ...extra };
}

// The EXACT canonical "no account is bound" tuple CTM answers for a valid captured generation the
// owner never selected an account for: session and machine resolved, and `accountId`, `source` and
// `revision` all exactly null. It is the ONLY unbound shape this service recognizes.
function unbound(extra = {}) {
  return { ctmSessionId: CTM_SESSION_ID, machineId: 'machine-a', accountId: null, source: null, revision: null, ...extra };
}

function fakeWorld({
  machineId = 'machine-a', ownerMachineId = null, accounts = [ACCOUNT_A, ACCOUNT_B],
  bindings = { machine: null, projects: {} }, read = null, search = null,
} = {}) {
  const calls = { reads: [], searches: [], snapshots: 0, writes: 0 };
  const provider = {
    machineId,
    store: {
      getSnapshot: async () => {
        calls.snapshots += 1;
        return {
          version: 1, revision: 7, ownerMachineId: ownerMachineId === null ? machineId : ownerMachineId,
          accounts, bindings,
          nativeProfiles: { '33333333-3333-4333-8333-333333333333': { configDir: '/private/gh', source: 'managed' } },
          nativeGh: { path: '/private/bin/gh', version: '2.0.0' },
        };
      },
      recordGithubApiOutcome: async () => {
        calls.writes += 1;
        throw new Error('read-only tools must never write account metadata');
      },
    },
    native: {
      runGithubRead: async (args) => {
        calls.reads.push(args);
        if (read) return read(args);
        return { stdout: JSON.stringify({ full_name: `${args.owner}/${args.repo}`, resource: args.resource }) };
      },
      searchGithub: async (args) => {
        calls.searches.push(args);
        if (search) return search(args);
        return { stdout: JSON.stringify({ total_count: 1, kind: args.kind }) };
      },
    },
  };
  return { provider, calls };
}

function bindingLookup(result) {
  const fn = async (args) => {
    fn.calls.push(args);
    if (result instanceof Error) throw result;
    return result;
  };
  fn.calls = [];
  return fn;
}

function serviceFor(world, lookup = null, overrides = {}) {
  return createGithubTools({
    getProvider: async () => world.provider,
    getGithubSessionBinding: lookup,
    clock: () => new Date(CLOCK_ISO),
    ...overrides,
  });
}

test('github tools: the caller CTM binding decides the account; an explicit valid local account overrides honestly', async () => {
  const world = fakeWorld();
  const lookup = bindingLookup(bound(ACCOUNT_A.accountId, { source: 'machine', revision: 4 }));
  const service = serviceFor(world, lookup);

  const read = await service.read({ resource: 'repo', owner: 'acme', repo: 'example-repo' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(read.ok, true);
  assert.equal(read.accountId, ACCOUNT_A.accountId);
  assert.equal(read.login, 'acme-a');
  assert.equal(read.source, 'machine');
  assert.equal(read.revision, 4);
  assert.equal(read.machineId, 'machine-a');
  assert.equal(read.ownerMachineId, 'machine-a');
  assert.equal(read.checkedAt, CLOCK_ISO);
  assert.deepEqual(read.data, { full_name: 'acme/example-repo', resource: 'repo' });
  assert.deepEqual(lookup.calls, [{ agentSessionId: CTM_SESSION_ID, timeoutMs: 6000 }]);
  assert.equal(world.calls.reads.length, 1);
  assert.equal(world.calls.reads[0].accountId, ACCOUNT_A.accountId);

  // The binding is consulted on EVERY call, even when the caller names an explicit account.
  const override = await service.read({ account_id: ACCOUNT_B.accountId, resource: 'repo', owner: 'acme', repo: 'example-repo' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(override.ok, true);
  assert.equal(override.accountId, ACCOUNT_B.accountId);
  assert.equal(override.login, 'acme-b');
  assert.equal(override.source, 'session');
  assert.equal(lookup.calls.length, 2);
  assert.equal(world.calls.reads[1].accountId, ACCOUNT_B.accountId);

  // A trusted context identity wins over a proxy argument, and the proxy argument is only consulted
  // when the context carried none.
  const fromContext = await service.read({ resource: 'repo', owner: 'acme', repo: 'w', parent_agent_session_id: CTM_SESSION_B }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(fromContext.accountId, ACCOUNT_A.accountId);
  assert.equal(lookup.calls[2].agentSessionId, CTM_SESSION_ID);
});

test('github tools: interleaved callers each read with their own account and never switch', async () => {
  const world = fakeWorld();
  const serviceA = serviceFor(world, bindingLookup(bound(ACCOUNT_A.accountId, { revision: 1 })));
  const serviceB = serviceFor(world, bindingLookup(bound(ACCOUNT_B.accountId, { source: 'project', revision: 2, ctmSessionId: CTM_SESSION_B })));
  const [a, b] = await Promise.all([
    serviceA.read({ resource: 'repo', owner: 'acme', repo: 'a' }, { ctmSessionId: CTM_SESSION_ID }),
    serviceB.search({ kind: 'code', query: 'needle' }, { ctmSessionId: CTM_SESSION_B }),
  ]);
  assert.equal(a.accountId, ACCOUNT_A.accountId);
  assert.equal(b.accountId, ACCOUNT_B.accountId);
  assert.equal(world.calls.reads[0].accountId, ACCOUNT_A.accountId);
  assert.equal(world.calls.searches[0].accountId, ACCOUNT_B.accountId);
  assert.equal(world.calls.writes, 0, 'a repository read never rewrites account metadata');
});

test('github tools: CTM refusals and malformed answers refuse BEFORE any local read or credential', async () => {
  const cases = [
    ['nested 503', { error: { code: 'service_unavailable', message: SENTINEL } }, 'context_unavailable'],
    ['nested 401 auth refusal', { error: { code: 'unauthorized', message: SENTINEL } }, 'context_unavailable'],
    ['unknown caller', { error: { code: 'session_unknown', message: SENTINEL } }, 'account_required'],
    ['unresolved caller', { error: { code: 'caller_unresolved', message: SENTINEL } }, 'account_required'],
    ['explicit account_required', { ok: false, error: { code: 'account_required' } }, 'account_required'],
    ['typed machine mismatch', { ok: false, error: { code: 'account_machine_mismatch', message: SENTINEL } }, 'account_machine_mismatch'],
    ['typed account unknown', { ok: false, error: { code: 'account_unknown' } }, 'account_unknown'],
    ['typed account disabled', { ok: false, error: { code: 'account_disabled' } }, 'account_disabled'],
    ['typed config conflict', { ok: false, error: { code: 'github_config_conflict', message: SENTINEL } }, 'github_config_conflict'],
    ['canonical unbound tuple', unbound(), 'account_required'],
    ['partial null: null account beside a real source', unbound({ source: 'session' }), 'context_unavailable'],
    ['partial null: null account beside a real revision', unbound({ revision: 1 }), 'context_unavailable'],
    ['partial null: real account beside a null source', bound(ACCOUNT_A.accountId, { source: null }), 'context_unavailable'],
    ['partial null: real account beside a null revision', bound(ACCOUNT_A.accountId, { revision: null }), 'context_unavailable'],
    ['binding names another machine', bound(ACCOUNT_A.accountId, { machineId: 'machine-z' }), 'account_machine_mismatch'],
    ['no ctmSessionId', { machineId: 'machine-a', accountId: ACCOUNT_A.accountId, source: 'session', revision: 1 }, 'context_unavailable'],
    ['no accountId property', { ctmSessionId: CTM_SESSION_ID, machineId: 'machine-a', source: 'session', revision: 1 }, 'context_unavailable'],
    ['non-UUID account id', bound('not-a-uuid'), 'context_unavailable'],
    ['upper-case account id', bound(UPPER_CASE_ACCOUNT_ID), 'context_unavailable'],
    ['negative revision', bound(ACCOUNT_A.accountId, { revision: -1 }), 'context_unavailable'],
    ['non-integer revision', bound(ACCOUNT_A.accountId, { revision: 1.5 }), 'context_unavailable'],
    ['missing revision', bound(ACCOUNT_A.accountId, { revision: undefined }), 'context_unavailable'],
    ['unknown source', bound(ACCOUNT_A.accountId, { source: 'guess' }), 'context_unavailable'],
    ['missing machine', bound(ACCOUNT_A.accountId, { machineId: '' }), 'context_unavailable'],
    ['not an object', 'nope', 'context_unavailable'],
    ['null answer', null, 'context_unavailable'],
    ['transport throw', new Error(`socket hang up ${SENTINEL}`), 'context_unavailable'],
  ];
  for (const [label, answer, code] of cases) {
    const world = fakeWorld();
    const result = await serviceFor(world, bindingLookup(answer)).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID });
    assert.equal(result.ok, false, `${label}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, code, label);
    assert.equal(world.calls.snapshots, 0, `${label}: no metadata read`);
    assert.equal(world.calls.reads.length + world.calls.searches.length, 0, `${label}: no API child`);
    assert.equal(JSON.stringify(result).includes(SENTINEL), false, `${label}: no raw CTM/transport text may ride out`);
  }
});

test('github tools: a bound account is validated LOCALLY and strictly, before any override', async () => {
  const accounts = [ACCOUNT_A, { ...ACCOUNT_B, enabled: false }];
  const cases = [
    ['unknown', bound('99999999-9999-4999-8999-999999999999'), 'account_unknown'],
    ['disabled', bound(ACCOUNT_B.accountId), 'account_disabled'],
  ];
  for (const [label, answer, code] of cases) {
    const world = fakeWorld({ accounts });
    const result = await serviceFor(world, bindingLookup(answer)).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID });
    assert.equal(result.error.code, code, label);
    assert.equal(world.calls.reads.length, 0, `${label}: no API child`);
  }
  // A LOCAL row stamped for another machine is refused even when the binding names this machine.
  const foreign = fakeWorld({ accounts: [{ ...ACCOUNT_A, machineId: 'machine-z' }] });
  const foreignResult = await serviceFor(foreign, bindingLookup(bound(ACCOUNT_A.accountId)))
    .read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(foreignResult.error.code, 'account_machine_mismatch');
  assert.equal(foreign.calls.reads.length, 0);

  // The binding's OWN account is validated FIRST: a disabled bound A is refused even when the caller
  // names a perfectly valid local B — an override may choose among connections, never rescue a bad one.
  const both = fakeWorld({ accounts });
  const refused = await serviceFor(both, bindingLookup(bound(ACCOUNT_B.accountId)))
    .read({ account_id: ACCOUNT_A.accountId, resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(refused.error.code, 'account_disabled');
  assert.equal(both.calls.reads.length, 0, 'the invalid binding is never worked around');
});

test('github tools: a metadata world whose owner is another machine is unreadable, never empty', async () => {
  const world = fakeWorld({ ownerMachineId: 'machine-z' });
  const result = await serviceFor(world).read({ resource: 'repo', owner: 'acme', repo: 'w' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'context_unavailable');
  assert.equal(world.calls.reads.length + world.calls.searches.length, 0);
  const listed = await serviceFor(world).accounts({}, {});
  assert.equal(listed.ok, false);
  assert.equal(listed.error.code, 'context_unavailable');
});

test('github tools: a malformed caller identity is refused, never treated as callerless', async () => {
  const cases = [
    ['non-string parentAgentSessionId', { parentAgentSessionId: 1234567890 }],
    ['object ctmSessionId', { ctmSessionId: { id: CTM_SESSION_ID } }],
    ['blank parentAgentSessionId', { parentAgentSessionId: '   ' }],
    ['blank ctmSessionId', { ctmSessionId: '' }],
    ['over-long parentAgentSessionId', { parentAgentSessionId: 'x'.repeat(161) }],
    ['control characters', { ctmSessionId: `bad\u0000id` }],
    ['array identity', { parentAgentSessionId: [CTM_SESSION_ID] }],
  ];
  for (const [label, context] of cases) {
    const world = fakeWorld();
    const lookup = bindingLookup(bound(ACCOUNT_A.accountId));
    const result = await serviceFor(world, lookup).read({ resource: 'repo', owner: 'acme', repo: 'w' }, context);
    assert.equal(result.error.code, 'context_unavailable', label);
    assert.equal(lookup.calls.length, 0, `${label}: no CTM lookup for a malformed identity`);
    assert.equal(world.calls.snapshots, 0, `${label}: and no local default`);
  }
  assert.deepEqual(callerIdentity({}, {}), { caller: '', invalid: false });
  // `undefined`/`null` are the ONLY genuinely-absent shapes — and the only callerless path.
  assert.deepEqual(callerIdentity({ parent_agent_session_id: undefined }, { ctmSessionId: null }), { caller: '', invalid: false });
  assert.equal(callerIdentity({ parent_agent_session_id: 42 }, {}).invalid, true);
  // A SUPPLIED blank is malformed, not absent: the MCP proxy writes the blank string to mark a caller
  // it could NOT resolve, and that must refuse rather than fall through to the local default.
  assert.deepEqual(callerIdentity({}, { ctmSessionId: '   ' }), { caller: '', invalid: true });
  assert.deepEqual(callerIdentity({ parent_agent_session_id: '' }, {}), { caller: '', invalid: true });
  assert.deepEqual(callerIdentity({ parent_agent_session_id: CTM_SESSION_B }, { ctmSessionId: '' }), { caller: '', invalid: true });
});

test('github tools: a callerless client may use the local machine binding, a sole account, or an explicit local account', async () => {
  const machineBound = fakeWorld({ bindings: { machine: ACCOUNT_B.accountId, projects: {} } });
  const local = await serviceFor(machineBound).read({ resource: 'repo', owner: 'acme', repo: 'w' }, {});
  assert.equal(local.accountId, ACCOUNT_B.accountId);
  assert.equal(local.source, 'machine');
  assert.equal(machineBound.calls.reads[0].accountId, ACCOUNT_B.accountId);

  const sole = fakeWorld({ accounts: [ACCOUNT_B] });
  const soleResult = await serviceFor(sole).search({ kind: 'repositories', query: 'example-repo' }, {});
  assert.equal(soleResult.ok, true);
  assert.equal(soleResult.source, 'sole');
  assert.equal(sole.calls.searches[0].accountId, ACCOUNT_B.accountId);

  const ambiguous = fakeWorld();
  const refused = await serviceFor(ambiguous).search({ kind: 'issues', query: 'bug' }, {});
  assert.equal(refused.error.code, 'account_required');
  assert.equal(ambiguous.calls.searches.length, 0, 'an ambiguous local default never guesses');

  const explicit = await serviceFor(ambiguous).search({ account_id: ACCOUNT_A.accountId, kind: 'code', query: 'x' }, {});
  assert.equal(explicit.accountId, ACCOUNT_A.accountId);
  assert.equal(explicit.source, 'session');
});

test('github tools: a CTM caller with no stored binding never falls back to the local machine default', async () => {
  const world = fakeWorld({ bindings: { machine: ACCOUNT_B.accountId, projects: {} } });
  const lookup = bindingLookup(unbound());
  const result = await serviceFor(world, lookup).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(result.error.code, 'account_required');
  assert.equal(world.calls.reads.length, 0);
  assert.equal(world.calls.snapshots, 0, 'an unbound caller is refused without reading this machine\'s roster');
});

test('github tools: accounts lists METADATA for a contextless client, refuses every CTM caller it cannot resolve', async () => {
  const empty = fakeWorld({ accounts: [] });
  const emptyResult = await serviceFor(empty).accounts({}, {});
  assert.equal(emptyResult.ok, true);
  assert.deepEqual(emptyResult.accounts, []);
  assert.equal(emptyResult.selected, null);
  assert.equal(emptyResult.selectionError, 'account_required');
  assert.equal(empty.calls.snapshots, 1, 'listing reads the snapshot once');
  assert.equal(empty.calls.reads.length + empty.calls.searches.length, 0, 'listing never reaches the API');
  assert.equal(empty.calls.writes, 0);

  const world = fakeWorld({ bindings: { machine: ACCOUNT_B.accountId, projects: {} } });
  const listed = await serviceFor(world).accounts({}, {});
  assert.equal(listed.ok, true);
  assert.equal(listed.accounts.length, 2);
  assert.equal(listed.selected.accountId, ACCOUNT_B.accountId);
  assert.equal(listed.selected.login, 'acme-b');
  assert.equal(listed.accounts[0].machineId, 'machine-a');
  assert.equal(listed.accounts[0].lastApiOutcome, 'ok');
  assert.equal(listed.accounts[1].lastApiOutcome, 'ok');
  const serialized = JSON.stringify(listed);
  for (const secret of ['/private/gh', '/private/bin/gh', 'nativeGh', 'nativeProfiles', 'configDir', 'bindings', 'githubUserId', 'profileId']) {
    assert.equal(serialized.includes(secret), false, `accounts must not expose ${secret}`);
  }

  // A bound caller: metadata plus its own selection — and a failure to validate that selection is a
  // REFUSAL, never a roster with `selected: null`.
  const boundWorld = fakeWorld();
  const boundLookup = bindingLookup(bound(ACCOUNT_A.accountId, { revision: 3 }));
  const boundResult = await serviceFor(boundWorld, boundLookup).accounts({}, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(boundResult.selected.accountId, ACCOUNT_A.accountId);
  assert.equal(boundResult.selected.source, 'session');
  assert.equal(boundResult.selected.revision, 3);

  const refusals = [
    ['unbound caller', unbound(), 'account_required'],
    ['unknown caller', { error: { code: 'session_unknown', message: SENTINEL } }, 'account_required'],
    ['nested 503', { error: { code: 'service_unavailable', message: SENTINEL } }, 'context_unavailable'],
    ['auth refusal', { error: { code: 'unauthorized' } }, 'context_unavailable'],
    ['transport failure', new Error('down'), 'context_unavailable'],
    ['malformed answer', { machineId: 'machine-a' }, 'context_unavailable'],
    ['foreign machine binding', bound(ACCOUNT_A.accountId, { machineId: 'machine-z' }), 'account_machine_mismatch'],
    ['unknown local account', bound('99999999-9999-4999-8999-999999999999'), 'account_unknown'],
    ['disabled local account', bound(ACCOUNT_B.accountId), 'account_disabled'],
  ];
  for (const [label, answer, code] of refusals) {
    const refusedWorld = fakeWorld({ accounts: [ACCOUNT_A, { ...ACCOUNT_B, enabled: false }] });
    const refused = await serviceFor(refusedWorld, bindingLookup(answer)).accounts({}, { ctmSessionId: CTM_SESSION_ID });
    assert.equal(refused.ok, false, `${label}: ${JSON.stringify(refused)}`);
    assert.equal(refused.error.code, code, label);
    assert.equal('accounts' in refused, false, `${label}: no roster rides on a refusal`);
    assert.equal(JSON.stringify(refused).includes(SENTINEL), false, `${label}: no raw text rides out`);
    assert.equal(refusedWorld.calls.writes, 0);
  }
  // A CTM caller that cannot be resolved at all never even reads this machine's metadata.
  for (const answer of [unbound(), { error: { code: 'service_unavailable' } }, new Error('down')]) {
    const refusedWorld = fakeWorld();
    await serviceFor(refusedWorld, bindingLookup(answer)).accounts({}, { ctmSessionId: CTM_SESSION_ID });
    assert.equal(refusedWorld.calls.snapshots, 0, 'no roster read for an unresolvable caller');
  }
});

test('github tools: the published metadata projection is a fixed vocabulary, never arbitrary file text', async () => {
  const hostile = {
    ...ACCOUNT_A,
    checkedAt: SENTINEL, verifiedAt: 17, login: `acme-${SENTINEL}`,
    lastApiOutcome: `${SENTINEL}_outcome`, storage: `${SENTINEL}_storage`, enabled: 'yes',
    profileId: '33333333-3333-4333-8333-333333333333',
  };
  const world = fakeWorld({ accounts: [hostile] });
  const listed = await serviceFor(world).accounts({}, {});
  assert.equal(listed.ok, true);
  const [row] = listed.accounts;
  assert.equal(row.checkedAt, 'unknown');
  assert.equal(row.verifiedAt, 'unknown');
  assert.equal(row.lastApiOutcome, 'network_unavailable', 'an unknown outcome collapses to a fixed code');
  assert.equal(row.storage, 'unknown');
  assert.equal(row.enabled, false, 'only a literal true enables an account');
  assert.equal(row.profileSource, 'managed', 'a known profile source still publishes');
  assert.equal(JSON.stringify(listed).includes(SENTINEL), false, 'no arbitrary metadata string may leak');
});

test('github tools: the typed surface rejects unknown fields, operations, hosts, URLs and traversal before any credential', async () => {
  const world = fakeWorld();
  const lookup = bindingLookup(bound(ACCOUNT_A.accountId));
  const service = serviceFor(world, lookup);
  const badReads = [
    { resource: 'repo', owner: 'acme', repo: 'w', method: 'POST' },
    { resource: 'repo', owner: 'acme', repo: 'w', url: 'https://evil.example/repos' },
    { resource: 'repo', owner: 'acme', repo: 'w', host: 'ghe.example' },
    { resource: 'repo', owner: 'acme', repo: 'w', token: 'x' },
    { resource: 'repo', owner: 'acme', repo: 'w', auth: 'pat' },
    { resource: 'login', owner: 'acme', repo: 'w' },
    { resource: 'repo', owner: 'acme', repo: 'w', account_id: 'not-a-uuid' },
    { resource: 'repo', owner: 'acme', repo: 'w', account_id: UPPER_CASE_ACCOUNT_ID },
    { resource: 'repo', owner: 'acme', repo: 'w', account_id: 5 },
    { resource: 'repo', owner: 'acme', repo: 'w', path: 'a/b' },
    { resource: 'file', owner: 'acme', repo: 'w', path: '/etc/passwd' },
    { resource: 'file', owner: 'acme', repo: 'w', path: '../../secrets' },
    { resource: 'file', owner: 'acme', repo: 'w' },
    { resource: 'issue', owner: 'acme', repo: 'w' },
    { resource: 'issue', owner: 'acme', repo: 'w', number: 0 },
    { resource: 'issue', owner: 'acme', repo: 'w', number: 2.5 },
    { resource: 'checks', owner: 'acme', repo: 'w' },
    { resource: 'repo', owner: '', repo: 'w' },
    { resource: 'repo', owner: 'acme', repo: '..' },
    { resource: 'repo', owner: 'acme', repo: 'w', limit: 'x' },
  ];
  for (const args of badReads) {
    const result = await service.read(args, { ctmSessionId: CTM_SESSION_ID });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, 'invalid_argument', JSON.stringify(args));
  }
  for (const args of [
    { kind: 'users', query: 'x' },
    { kind: 'code', query: '' },
    { kind: 'code', query: 'x'.repeat(4097) },
    { kind: 'code', query: 'x', extra: 1 },
    { kind: 'code' },
    { kind: 'code', query: 'x', account_id: 'nope' },
  ]) {
    assert.equal((await service.search(args, { ctmSessionId: CTM_SESSION_ID })).error.code, 'invalid_argument', JSON.stringify(args));
  }
  assert.equal(world.calls.reads.length + world.calls.searches.length, 0, 'nothing reached the native boundary');
  assert.equal(lookup.calls.length, 0, 'a malformed request never even asks CTM');
  await assert.rejects(() => service.execute('memda_github_write', {}), /unknown github tool/);

  const clamped = await service.search({ kind: 'code', query: 'x', limit: 500 }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(clamped.ok, true);
  assert.equal(world.calls.searches[0].limit, 100);
  const floor = await service.search({ kind: 'code', query: 'x', limit: 0 }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(floor.ok, true);
  assert.equal(world.calls.searches[1].limit, 1);
});

test('github tools: native failures are rebuilt from the allowlisted code and never echo raw output', async () => {
  const world = fakeWorld({
    read: async () => {
      const error = new Error(`child failed: ${SENTINEL}`);
      error.stdout = SENTINEL;
      error.stderr = SENTINEL;
      error.code = 'reconnect_required';
      throw error;
    },
    search: async () => { throw new Error(`unexpected ${SENTINEL}`); },
  });
  const lookup = bindingLookup(bound(ACCOUNT_A.accountId));
  const service = serviceFor(world, lookup);
  const refused = await service.read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'reconnect_required');
  assert.equal('failure_class' in refused, false, 'a reconnect is not a host capability gap');
  const unknown = await service.search({ kind: 'code', query: 'x' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(unknown.error.code, 'network_unavailable');
  assert.equal(unknown.failure_class, 'host_capability_unavailable');
  for (const result of [refused, unknown]) {
    assert.equal(JSON.stringify(result).includes(SENTINEL), false, 'no raw child output or token may ride out');
  }

  const cli = fakeWorld({ read: async () => { const error = new Error('no gh'); error.code = 'cli_missing'; throw error; } });
  const cliResult = await serviceFor(cli, lookup).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(cliResult.error.code, 'cli_missing');
  assert.equal(cliResult.failure_class, 'host_capability_unavailable');

  const forbidden = fakeWorld({ search: async () => { const error = new Error('403'); error.code = 'repo_forbidden'; throw error; } });
  const forbiddenResult = await serviceFor(forbidden, lookup).search({ kind: 'code', query: 'x' }, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(forbiddenResult.error.code, 'repo_forbidden');
  assert.equal('failure_class' in forbiddenResult, false, 'a scope refusal must not invalidate the account identity');
  assert.equal(forbidden.calls.writes, 0);
});

test('github tools: a rolled or impossible timestamp is unknown, never echoed', async () => {
  // Date.parse ROLLS `2026-02-31` to 3 March and `T24:00:00` to the next day, so a canonical string
  // must round-trip through toISOString() unchanged to be published.
  const rolled = { ...ACCOUNT_A, checkedAt: '2026-02-31T00:00:00.000Z', verifiedAt: '2026-11-09T24:00:00.000Z' };
  const world = fakeWorld({ accounts: [rolled] });
  const listed = await serviceFor(world).accounts({}, {});
  assert.equal(listed.accounts[0].checkedAt, 'unknown');
  assert.equal(listed.accounts[0].verifiedAt, 'unknown');
  const canonical = fakeWorld({ accounts: [{ ...ACCOUNT_A, checkedAt: '2026-11-09T12:00:00.000Z' }] });
  const ok = await serviceFor(canonical).accounts({}, {});
  assert.equal(ok.accounts[0].checkedAt, '2026-11-09T12:00:00.000Z');
});

test('github tools: every failure envelope is bounded, fixed-vocabulary and never throws', async () => {
  const HOST_CODES = ['cli_missing', 'cli_unqualified', 'credential_unavailable', 'network_unavailable', 'context_unavailable'];
  const lookup = bindingLookup(bound(ACCOUNT_A.accountId));
  const hostile = `${SENTINEL}_code_with_control\u0000chars_and_a_very_long_tail_${'x'.repeat(400)}`;

  const hostileNative = () => {
    const error = new Error(`raw child output ${SENTINEL}`);
    error.code = hostile;
    error.stdout = SENTINEL;
    error.stderr = SENTINEL;
    return error;
  };
  const paths = [
    ['malformed request', () => serviceFor(fakeWorld(), lookup).read({ resource: 'repo', owner: '', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID })],
    ['CTM unavailable', () => serviceFor(fakeWorld(), bindingLookup(new Error(`down ${SENTINEL}`))).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID })],
    ['CTM hostile refusal code', () => serviceFor(fakeWorld(), bindingLookup({ error: { code: hostile, message: SENTINEL } })).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID })],
    ['unbound caller', () => serviceFor(fakeWorld(), bindingLookup(unbound())).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID })],
    ['unknown local account', () => serviceFor(fakeWorld(), bindingLookup(bound('99999999-9999-4999-8999-999999999999'))).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID })],
    ['disabled local account', () => serviceFor(fakeWorld({ accounts: [ACCOUNT_A, { ...ACCOUNT_B, enabled: false }] }), bindingLookup(bound(ACCOUNT_B.accountId))).search({ kind: 'code', query: 'x' }, { ctmSessionId: CTM_SESSION_ID })],
    ['hostile native code', () => serviceFor(fakeWorld({ read: async () => { throw hostileNative(); } }), lookup).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID })],
    ['hostile native code on search', () => serviceFor(fakeWorld({ search: async () => { throw hostileNative(); } }), lookup).search({ kind: 'code', query: 'x' }, { ctmSessionId: CTM_SESSION_ID })],
    ['cli missing', () => serviceFor(fakeWorld({ read: async () => { const error = new Error('no gh'); error.code = 'cli_missing'; throw error; } }), lookup).read({ resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID })],
    ['accounts, hostile CTM answer', () => serviceFor(fakeWorld(), bindingLookup({ error: { code: hostile, message: SENTINEL } })).accounts({}, { ctmSessionId: CTM_SESSION_ID })],
    ['accounts, no metadata owner match', () => serviceFor(fakeWorld({ ownerMachineId: 'machine-z' })).accounts({}, {})],
  ];
  for (const [label, run] of paths) {
    const result = await run();
    const serialized = JSON.stringify(result);
    assert.equal(result.ok, false, `${label}: ${serialized}`);
    assert.deepEqual(Object.keys(result).sort(), 'failure_class' in result ? ['error', 'failure_class', 'ok'] : ['error', 'ok'], `${label} top-level shape`);
    assert.deepEqual(Object.keys(result.error).sort(), ['code', 'message'], `${label} error shape`);
    assert.equal(typeof result.error.code, 'string');
    assert.equal(typeof result.error.message, 'string');
    assert.equal(result.error.message.length > 0, true, `${label} has a fixed message`);
    // The message is the SHARED fixed vocabulary entry for that code -- never a raw error/CTM string.
    assert.equal(result.error.message.includes(SENTINEL), false, `${label} leaks raw text`);
    assert.equal(serialized.includes(SENTINEL), false, `${label} leaks raw text`);
    assert.equal(serialized.includes('x'.repeat(50)), false, `${label} leaks a hostile code`);
    if ('failure_class' in result) {
      assert.equal(result.failure_class, 'host_capability_unavailable', label);
      assert.equal(HOST_CODES.includes(result.error.code), true, `${label}: failure_class only for host capability codes`);
    }
  }
});

test('github tools: caller arguments are never mutated and the local twin shares the same factory', async () => {
  const world = fakeWorld();
  const lookup = bindingLookup(bound(ACCOUNT_A.accountId));
  const service = serviceFor(world, lookup);
  const args = { resource: 'repo', owner: 'acme', repo: 'w' };
  const before = JSON.stringify(args);
  const first = await service.read(args, { ctmSessionId: CTM_SESSION_ID });
  const second = await service.execute('github_read', args, { ctmSessionId: CTM_SESSION_ID });
  assert.equal(JSON.stringify(args), before, 'the caller\'s object is untouched');
  assert.deepEqual(first, second, 'the chat twin reaches the same behaviour factory');
  assert.equal(world.calls.reads[0].accountId, world.calls.reads[1].accountId);
  assert.deepEqual(GITHUB_MCP_NAMES, ['memda_github_accounts', 'memda_github_read', 'memda_github_search']);
  assert.deepEqual(GITHUB_LOCAL_NAMES, ['github_accounts', 'github_read', 'github_search']);
  for (const local of GITHUB_LOCAL_NAMES) {
    assert.equal(`memda_${local}` in GITHUB_ANNOTATIONS, true, `${local} has an MCP twin`);
    assert.equal(ASSISTANT_SAFE_ALLOW_TOOLS.has(local), true, `${local} is assistant-safe (read-only)`);
  }
});

test('github tools: the chat lane has NO identity field — a model-supplied one is stripped and can never act', async () => {
  // The local schemas declare no identity field at all (there is no proxy on that lane)...
  for (const tool of GITHUB_LOCAL_TOOLS) {
    assert.equal('parent_agent_session_id' in tool.input_schema.properties, false, `${tool.name} exposes no proxy identity`);
    assert.equal(tool.input_schema.additionalProperties, false, `${tool.name} is closed`);
  }
  // ...while the MCP surface keeps the internal, proxy-owned field.
  for (const tool of GITHUB_MCP_TOOLS) {
    assert.ok(tool.inputSchema.properties.parent_agent_session_id, `${tool.name} declares the internal proxy identity`);
  }

  // A model that sends the identity anyway is stripped by the adapter: the spoofed session is never
  // looked up, and the call falls back to the authorized local default.
  const world = fakeWorld({ bindings: { machine: ACCOUNT_B.accountId, projects: {} } });
  const lookup = bindingLookup(bound(ACCOUNT_A.accountId));
  // One fake world for the whole lane: the adapter is handed the SAME provider/CTM collaborators the
  // MCP lane gets, so nothing here can reach a real metadata file.
  const deps = { githubTools: require('../github/tools'), getProvider: async () => world.provider, ctmContextClient: { getGithubSessionBinding: lookup } };
  const spoofed = { resource: 'repo', owner: 'acme', repo: 'w', parent_agent_session_id: CTM_SESSION_B };
  const result = await githubExecuteLocal('github_read', spoofed, {}, deps);
  assert.equal(result.ok, true);
  assert.equal(result.accountId, ACCOUNT_B.accountId, 'the spoofed identity never resolved a binding');
  assert.equal(lookup.calls.length, 0, 'zero CTM lookups for a spoofed chat identity');
  assert.equal(spoofed.parent_agent_session_id, CTM_SESSION_B, 'the caller\'s object is not mutated, only not trusted');
  assert.equal(world.calls.snapshots >= 1, true, 'the local default came from the injected fake world');
  // A SUPPLIED blank ctx identity is malformed, not "no identity": it is refused with zero CTM
  // lookups and zero local reads, never the default.
  const snapshotsBefore = world.calls.snapshots;
  const blank = await githubExecuteLocal('github_read', { resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: '   ' }, deps);
  assert.equal(blank.ok, false);
  assert.equal(blank.error.code, 'context_unavailable');
  assert.equal(lookup.calls.length, 0, 'a blank ctx identity is never looked up');
  assert.equal(world.calls.snapshots, snapshotsBefore, 'a blank ctx identity never reads the local default');
  // And no ctx.sessionId is ever an identity: a Memda conversation id selects the local default.
  const asConversation = await githubExecuteLocal('github_read', { resource: 'repo', owner: 'acme', repo: 'w' }, { sessionId: CTM_SESSION_B }, deps);
  assert.equal(asConversation.accountId, ACCOUNT_B.accountId);
  assert.equal(lookup.calls.length, 0, 'a conversation id is never looked up as a caller');
  // A TRUSTED ctx identity is the only thing that reaches CTM on this lane.
  const trusted = await githubExecuteLocal('github_read', { resource: 'repo', owner: 'acme', repo: 'w' }, { ctmSessionId: CTM_SESSION_ID }, deps);
  assert.equal(trusted.accountId, ACCOUNT_A.accountId);
  assert.deepEqual(lookup.calls, [{ agentSessionId: CTM_SESSION_ID, timeoutMs: 6000 }]);
});

test('github tools: the contract declares three closed, bounded schemas with explicit hints', () => {
  const readOnlyClosed = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const readOnlyOpenWorld = { ...readOnlyClosed, openWorldHint: true };
  assert.deepEqual(GITHUB_ANNOTATIONS.memda_github_accounts, readOnlyClosed);
  assert.deepEqual(GITHUB_ANNOTATIONS.memda_github_read, readOnlyOpenWorld);
  assert.deepEqual(GITHUB_ANNOTATIONS.memda_github_search, readOnlyOpenWorld);
  assert.deepEqual(Object.keys(GITHUB_OUTPUT_SCHEMAS).sort(), [...GITHUB_MCP_NAMES].sort());
  for (const tool of [...GITHUB_MCP_TOOLS, ...GITHUB_LOCAL_TOOLS]) {
    const schema = tool.inputSchema || tool.input_schema;
    assert.equal(schema.additionalProperties, false, `${tool.name} is closed`);
    assert.equal(schema.type, 'object');
    for (const forbidden of ['host', 'url', 'command', 'method', 'body', 'token', 'login', 'root']) {
      assert.equal(forbidden in schema.properties, false, `${tool.name} exposes no ${forbidden}`);
    }
    assert.match(tool.description, /GitHub\.com only/, `${tool.name} says GitHub.com only`);
    assert.match(tool.description, /Read-only/, `${tool.name} says read-only`);
    assert.match(tool.description, /owner action/, `${tool.name} names the explicit owner reconnect`);
    assert.equal(GITHUB_OUTPUT_SCHEMAS[tool.name.startsWith('memda_') ? tool.name : `memda_${tool.name}`].type, 'object');
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof GITHUB_ANNOTATIONS[`memda_${tool.name.replace(/^memda_/, '')}`][hint], 'boolean');
    }
  }
  const readTool = GITHUB_MCP_TOOLS.find((tool) => tool.name === 'memda_github_read');
  assert.deepEqual(readTool.inputSchema.properties.resource.enum, ['repo', 'file', 'issue', 'pull_request', 'checks']);
  assert.deepEqual(readTool.inputSchema.required, ['resource', 'owner', 'repo']);
  assert.equal(readTool.inputSchema.properties.account_id.maxLength, 36);
  assert.equal(readTool.inputSchema.properties.account_id.pattern, '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
  const searchTool = GITHUB_MCP_TOOLS.find((tool) => tool.name === 'memda_github_search');
  assert.deepEqual(searchTool.inputSchema.properties.kind.enum, ['repositories', 'issues', 'pull_requests', 'code']);
  assert.deepEqual(searchTool.inputSchema.required, ['kind', 'query']);
});

test('github tools: the coding registry infers a READ-only posture for the three local twins', async () => {
  const registry = new ToolRegistry({
    builtinTools: GITHUB_LOCAL_NAMES.map((name) => ({ name, description: 'github reader', input_schema: { type: 'object', properties: {} } })),
  });
  const specs = await registry.getToolSpecs({});
  assert.deepEqual(specs.map((spec) => spec.name), [...GITHUB_LOCAL_NAMES].sort());
  for (const spec of specs) {
    assert.equal(spec.sideEffect, 'read', `${spec.name} is a read`);
    assert.equal(spec.readOnly, true);
    assert.equal(spec.approval, 'never');
    assert.equal(spec.sandboxProfile, 'readonly');
  }
});

test('github tools: the proxy OWNS the caller identity — it overwrites a spoof, and an unresolved caller is an explicit blank', async () => {
  assert.deepEqual([...GITHUB_CALLER_TOOLS], ['memda_github_accounts', 'memda_github_read', 'memda_github_search']);
  for (const name of GITHUB_CALLER_TOOLS) assert.equal(CALLER_IDENTITY_TOOLS.has(name), true, `${name} carries caller identity`);

  const call = (args, name = 'memda_github_read') => ({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { resource: 'repo', owner: 'acme', repo: 'w', ...args } },
  });
  const overwritten = attachDelegateCallerContext(call({ parent_agent_session_id: 'spoofed-session' }), CTM_SESSION_B);
  assert.equal(overwritten.params.arguments.parent_agent_session_id, CTM_SESSION_B);
  // An UNRESOLVED caller is an EXPLICIT blank — never a missing field (which would read as a
  // contextless client and take the local default), and never a value the model supplied.
  const unresolved = attachDelegateCallerContext(call({ parent_agent_session_id: CTM_SESSION_B }), '   ');
  assert.equal(unresolved.params.arguments.parent_agent_session_id, '');
  const bare = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memda_github_read' } };
  assert.equal(attachDelegateCallerContext(bare, '').params.arguments.parent_agent_session_id, '');
  const arrayArgs = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memda_github_read', arguments: ['nope'] } };
  assert.deepEqual(attachDelegateCallerContext(arrayArgs, '').params.arguments, { parent_agent_session_id: '' });
  const batch = attachDelegateCallerContext([
    call({ parent_agent_session_id: 'spoofed' }),
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { parent_agent_session_id: 'keep-me' } } },
  ], CTM_SESSION_B);
  assert.equal(batch[0].params.arguments.parent_agent_session_id, CTM_SESSION_B);
  assert.equal(batch[1].params.arguments.parent_agent_session_id, 'keep-me');

  // The real composed path: the proxy's ACTUAL output, fed to the real factory against a machine-a
  // fixture. An unresolved caller refuses with ZERO CTM/provider/native reads for all three tools —
  // even when the model spoofed a parent and named an explicit local account.
  const world = fakeWorld({ accounts: [ACCOUNT_A] });
  const lookup = bindingLookup(bound(ACCOUNT_A.accountId));
  const service = serviceFor(world, lookup);
  const proxied = (name, extra) => attachDelegateCallerContext({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name, arguments: { ...extra } },
  }, '').params.arguments;
  const unresolvedCalls = [
    ['memda_github_accounts', proxied('memda_github_accounts', {})],
    ['memda_github_read', proxied('memda_github_read', { resource: 'repo', owner: 'acme', repo: 'w', parent_agent_session_id: CTM_SESSION_B })],
    ['memda_github_read', proxied('memda_github_read', { resource: 'repo', owner: 'acme', repo: 'w', account_id: ACCOUNT_B.accountId })],
    ['memda_github_search', proxied('memda_github_search', { kind: 'repositories', query: 'example-repo' })],
  ];
  for (const [name, args] of unresolvedCalls) {
    const result = await service.execute(name, args, {});
    assert.equal(result.ok, false, `${name} refuses an unresolved caller`);
    assert.equal(result.error.code, 'context_unavailable', `${name} refuses an unresolved caller`);
  }
  assert.equal(lookup.calls.length, 0, 'no CTM binding read for an unresolved proxy caller');
  assert.equal(world.calls.snapshots, 0, 'no provider snapshot for an unresolved proxy caller');
  assert.equal(world.calls.reads.length + world.calls.searches.length, 0, 'no native API call for an unresolved proxy caller');
  assert.equal(world.calls.writes, 0, 'and no metadata write');

  // A proxy that DID resolve the caller overwrites the claim and works through CTM.
  const resolved = attachDelegateCallerContext({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'memda_github_read', arguments: { resource: 'repo', owner: 'acme', repo: 'w', parent_agent_session_id: CTM_SESSION_B } },
  }, CTM_SESSION_ID).params.arguments;
  const ok = await service.execute('memda_github_read', resolved, {});
  assert.equal(ok.ok, true);
  assert.equal(ok.accountId, ACCOUNT_A.accountId);
  assert.deepEqual(lookup.calls, [{ agentSessionId: CTM_SESSION_ID, timeoutMs: 6000 }]);
});

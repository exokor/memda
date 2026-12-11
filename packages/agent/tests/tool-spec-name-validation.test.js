'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ToolRegistry,
  auditToolNames,
  compactToolName,
  PROVIDER_TOOL_NAME_RE,
} = require('../coding/tool-registry');

let savedEnv;

test.before(() => {
  savedEnv = process.env.MEMDA_TOOL_SPEC_VALIDATION;
});

test.after(() => {
  if (savedEnv === undefined) delete process.env.MEMDA_TOOL_SPEC_VALIDATION;
  else process.env.MEMDA_TOOL_SPEC_VALIDATION = savedEnv;
});

function bridgeRegistry() {
  return new ToolRegistry({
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
      callTool: async () => ({ ok: true }),
    },
    skillRunner: (() => {
      const runner = async () => ({ ok: true });
      runner.listSkills = async () => [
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
      runner.loadSkill = async (name) => ({ success: true, skill: { name, instructions: 'Review carefully.' } });
      return runner;
    })(),
  });
}

function captureWarnings(fn) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  return Promise.resolve()
    .then(fn)
    .then(
      (value) => { console.warn = originalWarn; return { value, warnings }; },
      (err) => { console.warn = originalWarn; throw err; },
    );
}

test('auditToolNames exists with the documented signature', () => {
  assert.equal(typeof auditToolNames, 'function');
  const result = auditToolNames([{ name: 'fine_name' }]);
  assert.ok(Array.isArray(result.list));
  assert.ok(Array.isArray(result.violations));
});

// The core contract change. The previous implementation RENAMED the spec, which
// broke execute() dispatch (this.tools is keyed by the original name) and had no
// map back from the name the model would then call. Wire naming belongs to the
// bijective codec at the provider boundary; this layer only reports.
test('audit never rewrites a name — the malformed name survives verbatim', () => {
  const specs = [{ name: 'bad.tool/name', source: 'native' }];
  const { list, violations } = auditToolNames(specs);
  assert.equal(list[0].name, 'bad.tool/name', 'audit must not mutate the registered name');
  assert.equal(list[0], specs[0], 'audit must not clone the spec either');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].index, 0);
  assert.equal(violations[0].name, 'bad.tool/name');
});

test('a malformed native tool stays executable under its registered name', async () => {
  const registry = new ToolRegistry({
    builtinTools: [
      {
        name: 'bad.tool/name',
        description: 'A native tool with a bad name',
        execute: async () => ({ ok: true, ran: true }),
      },
    ],
  });

  const { value: specs } = await captureWarnings(() => registry.getToolSpecs({}));
  const advertised = specs.find((s) => s.name === 'bad.tool/name');
  assert.ok(advertised, 'the registered name must be the advertised name');

  // The regression the rename introduced: the model calls the advertised name,
  // and execute() must find it. A renamed spec advertised a tool that could not
  // be dispatched — a silent failure worse than the visible 400.
  const result = await registry.execute(advertised.name, {}, {});
  assert.equal(result.ran, true, 'advertised name must be dispatchable');
});

// A coverage hole: the coding orchestrator builds its catalog from
// getDefinitions(), which was never audited.
test('getDefinitions is audited, not just getToolSpecs', async () => {
  const registry = new ToolRegistry({
    builtinTools: [
      { name: 'bad.definition/name', description: 'd', execute: async () => ({ ok: true }) },
    ],
  });

  const { warnings } = await captureWarnings(() => registry.getDefinitions({}));
  const joined = warnings.join('\n');
  assert.match(joined, /bad\.definition\/name/, 'getDefinitions must report the malformed name');
  assert.match(joined, /getDefinitions/, 'the warning must name the accessor that produced it');
});

test('the warning reports the index, so it maps to the provider ordinal', () => {
  const { warnings } = (() => {
    const captured = [];
    const originalWarn = console.warn;
    console.warn = (...args) => captured.push(args.join(' '));
    try {
      auditToolNames([
        { name: 'aaa' }, { name: 'bbb' }, { name: 'ccc' },
        { name: 'ddd' }, { name: 'eee' }, { name: 'fff' },
        { name: 'seventh.tool', source: 'mcp' },
      ]);
    } finally {
      console.warn = originalWarn;
    }
    return { warnings: captured };
  })();
  const joined = warnings.join('\n');
  assert.match(joined, /index 6/, 'index must match the ordinal the provider quotes (tools.6)');
  assert.match(joined, /seventh\.tool/);
  assert.match(joined, /mcp/);
});

test('MCP and skill bridge specs pass through unchanged and report no violations', async () => {
  const registry = bridgeRegistry();
  const specs = await registry.getToolSpecs({});

  for (const spec of specs) {
    assert.match(spec.name, PROVIDER_TOOL_NAME_RE);
  }

  const reaudited = auditToolNames(specs);
  assert.deepEqual(reaudited.list, specs);
  assert.deepEqual(reaudited.violations, []);

  for (const spec of specs) {
    assert.equal(compactToolName(spec.name), spec.name, `compactToolName not idempotent for ${spec.name}`);
  }
});

test('MEMDA_TOOL_SPEC_VALIDATION=0 disables the audit; unset (default) reports', async (t) => {
  // A name no other test has used: the warn-once ledger is module-global, so a
  // shared name would make this assertion order-dependent.
  const registry = new ToolRegistry({
    builtinTools: [
      { name: 'bad.envcheck/name', description: 'd', execute: async () => ({ ok: true }) },
    ],
  });

  t.after(() => {
    delete process.env.MEMDA_TOOL_SPEC_VALIDATION;
  });

  process.env.MEMDA_TOOL_SPEC_VALIDATION = '0';
  const { warnings: silenced } = await captureWarnings(() => registry.getToolSpecs({}));
  assert.deepEqual(silenced, [], 'audit must be fully silent when disabled');

  delete process.env.MEMDA_TOOL_SPEC_VALIDATION;
  const { warnings: reported } = await captureWarnings(() => registry.getToolSpecs({}));
  assert.ok(reported.length >= 1, 'default (unset) must report the malformed name');
});

test('gate: registry with both bridges populated emits only provider-conformant names', async () => {
  const registry = bridgeRegistry();
  const specs = await registry.getToolSpecs({});

  assert.ok(specs.length >= 5, `expected a realistic minimum spec count, got ${specs.length}`);
  assert.ok(specs.some((s) => s.name === 'mcp__github_main__search_repositories'), 'expected MCP bridge tool present');
  assert.ok(specs.some((s) => s.source === 'skill'), 'expected at least one skill-sourced spec present');

  for (const spec of specs) {
    assert.match(spec.name, PROVIDER_TOOL_NAME_RE, `spec "${spec.name}" violates provider name pattern`);
  }

  assert.doesNotThrow(() => auditToolNames(specs, { mode: 'throw' }));
});

test('a persistent bad registration warns once, not every turn', () => {
  const captured = [];
  const originalWarn = console.warn;
  console.warn = (...args) => captured.push(args.join(' '));
  try {
    const specs = [{ name: 'repeat.offender/name', source: 'native' }];
    auditToolNames(specs);
    auditToolNames(specs);
    auditToolNames(specs);
  } finally {
    console.warn = originalWarn;
  }
  // Both accessors run on every provider turn; an undeduped warning would make
  // one malformed registration unreadable in the log within minutes.
  assert.equal(captured.length, 1, `expected exactly one warning, got ${captured.length}`);
});

// A direct regression guard, at the accessor the coding orchestrator actually
// calls: a malformed name at a fixed catalog position must be caught before it
// reaches the provider, which rejects it by ordinal ("tools.6.custom.name").
test('gate: the real coding catalog from getDefinitions() is provider-conformant', async () => {
  const { CODING_TOOLS } = require('../coding-orchestrator');
  const { createBrowserToolDefinitions } = require('../coding/browser/browser-tools');

  const registry = new ToolRegistry({
    builtinTools: [...CODING_TOOLS, ...createBrowserToolDefinitions({ client: {} })],
  });
  const definitions = await registry.getDefinitions({});

  assert.ok(definitions.length >= 40, `expected the full catalog, got ${definitions.length}`);
  const offenders = definitions
    .map((definition, index) => ({ index, name: definition.name }))
    .filter((entry) => !PROVIDER_TOOL_NAME_RE.test(entry.name));
  assert.deepEqual(offenders, [],
    'every registered coding tool name must satisfy the provider constraint on its own');
});

test('audit throw mode names every offender', () => {
  assert.throws(
    () => auditToolNames([{ name: 'ok_name' }, { name: 'bad name!' }, { name: 'also.bad' }], { mode: 'throw' }),
    (err) => {
      assert.match(err.message, /bad name!/);
      assert.match(err.message, /also\.bad/);
      assert.match(err.message, /index 1/);
      assert.match(err.message, /index 2/);
      return true;
    }
  );
});

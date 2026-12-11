'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  toolRequiredFields,
  validateToolCall,
  validateToolCalls,
  buildToolRepairMessage,
  planToolCallRepair,
  snapshotToolNames,
  snapshotOfferedTools,
  toolNotOfferedResult,
} = require('../llm/tool-call-validator');

const TOOLS = [
  { name: 'read_file', input_schema: { properties: { file_path: {} }, required: ['file_path'] } },
  {
    name: 'edit_file',
    input_schema: { properties: { file_path: {}, old_string: {}, new_string: {} }, required: ['file_path', 'old_string', 'new_string'] },
  },
  { name: 'run_shell', input_schema: { properties: { command: {} }, required: ['command'] } },
  { name: 'list_directory', input_schema: { properties: { directory: {} }, required: [] } },
];

describe('tool-call-validator: required fields', () => {
  test('toolRequiredFields reads input_schema.required', () => {
    assert.deepEqual(toolRequiredFields(TOOLS, 'edit_file'), ['file_path', 'old_string', 'new_string']);
    assert.deepEqual(toolRequiredFields(TOOLS, 'list_directory'), []);
    assert.deepEqual(toolRequiredFields(TOOLS, 'unknown'), null);
  });
});

describe('tool-call-validator: single call', () => {
  test('valid call passes', () => {
    const v = validateToolCall({ name: 'read_file', input: { file_path: 'server.js' } }, TOOLS);
    assert.equal(v.ok, true);
    assert.equal(v.problem, null);
  });

  test('unknown tool name', () => {
    const v = validateToolCall({ name: 'frobnicate', input: { x: 1 } }, TOOLS);
    assert.equal(v.ok, false);
    assert.equal(v.problem, 'unknown_tool');
  });

  test('empty args when required fields exist', () => {
    const v = validateToolCall({ name: 'run_shell', input: {} }, TOOLS);
    assert.equal(v.ok, false);
    assert.equal(v.problem, 'empty_args');
    assert.deepEqual(v.missing, ['command']);
  });

  test('empty args is OK when no required fields', () => {
    const v = validateToolCall({ name: 'list_directory', input: {} }, TOOLS);
    assert.equal(v.ok, true);
  });

  test('missing some required fields', () => {
    const v = validateToolCall({ name: 'edit_file', input: { file_path: 'a.js' } }, TOOLS);
    assert.equal(v.ok, false);
    assert.equal(v.problem, 'missing_required');
    assert.deepEqual(v.missing, ['old_string', 'new_string']);
  });

  test('blank-string required field counts as missing', () => {
    const v = validateToolCall({ name: 'run_shell', input: { command: '   ' } }, TOOLS);
    assert.equal(v.ok, false);
    assert.equal(v.problem, 'empty_args');
  });

  test('no-op edit (old_string === new_string) is rejected', () => {
    const v = validateToolCall(
      { name: 'edit_file', input: { file_path: 'a.js', old_string: 'x', new_string: 'x' } },
      TOOLS,
    );
    assert.equal(v.ok, false);
    assert.equal(v.problem, 'noop_edit');
  });
});

describe('tool-call-validator: batch + repair', () => {
  test('validateToolCalls summarizes valid/invalid and proseOnly', () => {
    const empty = validateToolCalls([], TOOLS);
    assert.equal(empty.proseOnly, true);
    assert.equal(empty.allInvalid, false);

    const mixed = validateToolCalls([
      { name: 'read_file', input: { file_path: 'a.js' } },
      { name: 'run_shell', input: {} },
    ], TOOLS);
    assert.equal(mixed.proseOnly, false);
    assert.equal(mixed.valid.length, 1);
    assert.equal(mixed.invalid.length, 1);
    assert.equal(mixed.allInvalid, false);

    const allBad = validateToolCalls([{ name: 'run_shell', input: {} }], TOOLS);
    assert.equal(allBad.allInvalid, true);
    assert.equal(allBad.malformedCount, 1);
  });

  test('buildToolRepairMessage names the tool and required fields', () => {
    const v = validateToolCalls([{ name: 'edit_file', input: { file_path: 'a.js' } }], TOOLS);
    const msg = buildToolRepairMessage(v, TOOLS);
    assert.match(msg, /edit_file/);
    assert.match(msg, /old_string/);
    assert.match(msg, /new_string/);
  });

  test('repair message for prose-only asks for a tool call', () => {
    const v = validateToolCalls([], TOOLS);
    const msg = buildToolRepairMessage(v, TOOLS);
    assert.match(msg, /tool call/i);
  });
});

describe('tool-call-validator: planToolCallRepair (orchestrator decision)', () => {
  test('triggers repair when every call is invalid and budget remains', () => {
    const plan = planToolCallRepair({ toolCalls: [{ name: 'run_shell', input: {} }], tools: TOOLS, repairs: 0, maxRepairs: 2 });
    assert.equal(plan.shouldRepair, true);
    assert.equal(plan.reason, 'all_invalid');
    assert.match(plan.message, /run_shell/);
  });

  test('does NOT repair when at least one call is valid', () => {
    const plan = planToolCallRepair({
      toolCalls: [{ name: 'read_file', input: { file_path: 'a.js' } }, { name: 'run_shell', input: {} }],
      tools: TOOLS, repairs: 0, maxRepairs: 2,
    });
    assert.equal(plan.shouldRepair, false);
    assert.equal(plan.reason, 'has_valid_call');
  });

  test('does NOT repair past the budget', () => {
    const plan = planToolCallRepair({ toolCalls: [{ name: 'run_shell', input: {} }], tools: TOOLS, repairs: 2, maxRepairs: 2 });
    assert.equal(plan.shouldRepair, false);
    assert.equal(plan.reason, 'budget_exhausted');
  });

  test('no calls (prose-only) is left to the no-action guard', () => {
    const plan = planToolCallRepair({ toolCalls: [], tools: TOOLS });
    assert.equal(plan.shouldRepair, false);
    assert.equal(plan.reason, 'no_calls');
  });

  test('disabled flag short-circuits', () => {
    const plan = planToolCallRepair({ toolCalls: [{ name: 'run_shell', input: {} }], tools: TOOLS, enabled: false });
    assert.equal(plan.shouldRepair, false);
    assert.equal(plan.reason, 'disabled');
  });
});

describe('tool-call-validator: request-scoped offered tools', () => {
  test('snapshots owned transformed specs for the original-name intersection', () => {
    const original = [{ name: 'read_file' }, { name: 'read_file' }, { name: 'list_directory' }];
    const transformed = [{ name: 'read_file', input_schema: { type: 'object' }, runtime: { source: 'transform' } }, { name: 'run_shell' }];
    const originalNames = snapshotToolNames(original);
    const admitted = snapshotOfferedTools(originalNames, transformed);
    original[0].name = 'run_shell';
    original.push({ name: 'run_shell' });
    transformed[0].name = 'list_directory';

    assert.deepEqual([...originalNames], ['read_file', 'list_directory']);
    assert.deepEqual(admitted, [{ name: 'read_file', input_schema: { type: 'object' }, runtime: { source: 'transform' } }]);
    assert.ok(Object.isFrozen(admitted));
    assert.ok(Object.isFrozen(admitted[0]));
  });

  test('captures a changing tool name once and preserves it on the frozen transformed spec', () => {
    let originalReads = 0;
    const originalTool = {
      get name() {
        originalReads += 1;
        return originalReads === 1 ? 'read_file' : 'run_shell';
      },
    };
    let transformedReads = 0;
    const transformedTool = {
      get name() {
        transformedReads += 1;
        return transformedReads === 1 ? 'read_file' : 'run_shell';
      },
      input_schema: { type: 'object' },
    };
    const originalNames = snapshotToolNames([originalTool]);
    const admitted = snapshotOfferedTools(originalNames, [transformedTool]);

    assert.deepEqual([...originalNames], ['read_file']);
    assert.deepEqual(admitted.map((tool) => tool.name), ['read_file']);
  });

  test('denies malformed or empty request tool lists and returns a typed refusal', () => {
    assert.deepEqual([...snapshotToolNames([])], []);
    assert.deepEqual([...snapshotToolNames([{ name: '' }, null, { tool: 'read_file' }])], []);
    assert.deepEqual(snapshotOfferedTools(new Set(['read_file']), []), []);
    assert.deepEqual(toolNotOfferedResult('list_directory'), {
      error: 'Tool "list_directory" was not offered for this request.',
      code: 'MEMDA_TOOL_NOT_OFFERED',
      blocked: true,
    });
  });

  test('uses exact untrimmed names and freezes only its owned shallow snapshots', () => {
    const nested = { required: ['file_path'] };
    const original = [{ name: ' read_file ', metadata: nested }];
    const final = [{ name: ' read_file ', metadata: nested, input_schema: nested }];
    const names = snapshotToolNames(original);
    const offered = snapshotOfferedTools(names, final);

    assert.deepEqual([...names], [' read_file ']);
    assert.equal(snapshotOfferedTools(new Set(['read_file']), final).length, 0, 'names are exact, not trimmed');
    assert.equal(offered.length, 1);
    assert.equal(offered[0].metadata, nested, 'metadata is preserved without a lossy clone');
    assert.equal(offered[0].input_schema, nested);
    assert.ok(Object.isFrozen(offered));
    assert.ok(Object.isFrozen(offered[0]));
    assert.equal(Object.isFrozen(final[0]), false, 'caller spec remains owned by caller');
    assert.equal(Object.isFrozen(nested), false, 'nested caller metadata is not frozen');
    nested.required.push('encoding');
    assert.deepEqual(offered[0].input_schema.required, ['file_path', 'encoding']);
  });
});

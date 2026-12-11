'use strict';

// (the lead-delegation-default feature, "Classifier parity"):
// `packages/shared/lead-work-class.js` is the ONE lead-work classifier — the census, the per-prompt notice and
// the scorecard all import it, so a class must mean the same thing in every surface.
//
// This file and its twin under the CTM project's tests/ read the SAME fixture and assert the same
// rows, from both projects (a fixture of >= 40 tool calls with expected classes is tested
// from both projects). Pure: no database, no transcript, no file written.

const test = require('node:test');
const assert = require('node:assert/strict');

const classifier = require('@memda/shared/lead-work-class.js');
const fixture = require('@memda/shared/fixtures/lead-work-class-fixture.json');

test('the module exports exactly the documented API', () => {
  assert.deepEqual(
    Object.keys(classifier).sort(),
    ['LEAD_DOC_PATH_RE', 'WORKER_CLASSES', 'WORK_CLASSES', 'classifyResponse', 'classifyToolCall'],
  );
  assert.equal(typeof classifier.classifyToolCall, 'function');
  assert.equal(typeof classifier.classifyResponse, 'function');
  assert.ok(classifier.LEAD_DOC_PATH_RE instanceof RegExp);
});

test('the class lists are the canonical lists, in precedence order', () => {
  assert.deepEqual([...classifier.WORK_CLASSES], ['delegate', 'wait', 'edit', 'test', 'git-write', 'read', 'shell-other', 'talk']);
  assert.deepEqual([...classifier.WORKER_CLASSES].sort(), ['edit', 'read', 'shell-other', 'test']);
  // 'git-write' is lead work (commit/land): it must never be a worker class.
  assert.equal(classifier.WORKER_CLASSES.has('git-write'), false);
  assert.equal(classifier.WORKER_CLASSES.has('delegate'), false);
});

test(`the fixture carries at least 40 tool-call rows (${fixture.cases.length})`, () => {
  assert.ok(fixture.cases.length >= 40, `fixture has ${fixture.cases.length} tool-call rows`);
  assert.ok(fixture.responses.length >= 5, `fixture has ${fixture.responses.length} response rows`);
});

test(`every fixture tool call classifies as expected (${fixture.cases.length} rows)`, () => {
  for (const [index, row] of fixture.cases.entries()) {
    assert.equal(
      classifier.classifyToolCall({ tool_name: row.tool_name, tool_input: row.tool_input }),
      row.expected,
      `row ${index}: ${row.tool_name} ${JSON.stringify(row.tool_input)}`,
    );
  }
});

test(`every fixture response classifies as expected (${fixture.responses.length} rows)`, () => {
  for (const row of fixture.responses) {
    assert.equal(classifier.classifyResponse(row.tool_calls), row.expected, `response: ${row.name}`);
  }
});

test('every class is covered by the fixture, and no row invents one', () => {
  const covered = new Set(fixture.cases.map((row) => row.expected));
  for (const cls of classifier.WORK_CLASSES) {
    assert.ok(covered.has(cls), `the fixture has no ${cls} row`);
  }
  // The lead-doc exemption is its own return value; it is lead work, not a worker class.
  assert.ok(covered.has('lead-doc'), 'the fixture has no lead-doc row');
  for (const row of fixture.cases) {
    assert.ok(classifier.WORK_CLASSES.includes(row.expected) || row.expected === 'lead-doc', `row expects the unknown class ${row.expected}`);
  }
});

test('both harnesses are represented by their own tool names', () => {
  const names = new Set(fixture.cases.map((row) => row.tool_name));
  // Claude-side spellings.
  for (const name of ['Bash', 'Read', 'Edit', 'Monitor', 'TaskOutput']) assert.ok(names.has(name), `no ${name} row`);
  // Codex-side spellings.
  for (const name of ['exec_command', 'apply_patch', 'write_stdin', 'wait_agent', 'list_agents', 'spawn_agent']) assert.ok(names.has(name), `no ${name} row`);
  // The MCP prefix, in both separator spellings.
  for (const name of ['mcp__memda__memda_worker_wait', 'mcp__memda__memda_delegate_implementation']) assert.ok(names.has(name), `no ${name} row`);
});

test('an MCP-prefixed tool normalises to its bare name', () => {
  assert.equal(classifier.classifyToolCall({ tool_name: 'mcp__memda__memda_worker_wait', tool_input: {} }), 'wait');
  assert.equal(classifier.classifyToolCall({ tool_name: 'mcp__memda__Bash', tool_input: { command: 'cat src/a.js' } }), 'read');
});

test('the lead-doc exemption covers docs/*.html, .superpowers/, project memory, scratchpad and any .md', () => {
  const exemption = [
    'docs/design.html',
    '.superpowers/notes/plan',
    '.claude/projects/proj/memory/decision.md',
    'scratchpad/probe.js',
    'AGENTS.md',
  ];
  for (const filePath of exemption) {
    assert.ok(classifier.LEAD_DOC_PATH_RE.test(filePath), `${filePath} must match the lead-doc exemption`);
    assert.equal(classifier.classifyToolCall({ tool_name: 'Edit', tool_input: { file_path: filePath } }), 'lead-doc', filePath);
  }
  // A source file is not exempt, and a non-edit tool is never exempted by its path.
  assert.equal(classifier.classifyToolCall({ tool_name: 'Edit', tool_input: { file_path: 'src/a.js' } }), 'edit');
  assert.equal(classifier.classifyToolCall({ tool_name: 'Read', tool_input: { file_path: 'AGENTS.md' } }), 'read');
  assert.equal(classifier.LEAD_DOC_PATH_RE.test('notes.md.bak'), false);
});

test('a multi-segment shell command is a read only when every segment is neutral or a read', () => {
  const read = (command) => classifier.classifyToolCall({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(read('cd app && rg -n delegate bin'), 'read');
  assert.equal(read('cat a.js; true; ls src'), 'read');
  assert.equal(read('cat a.js | wc -l'), 'read');
  assert.equal(read('cat a.js | node bin/build.js'), 'shell-other');
  assert.equal(read('cd app && node bin/build.js'), 'shell-other');
  assert.equal(read('sed -i s/a/b/ src/a.js'), 'edit');
  assert.equal(read('sed -n 1,40p src/a.js'), 'read');
  assert.equal(read('node bin/build.js > /dev/null'), 'shell-other');
});

test('classifyResponse takes the highest-precedence class and is talk only when empty', () => {
  assert.equal(classifier.classifyResponse([]), 'talk');
  assert.equal(classifier.classifyResponse([{ tool_name: 'SendMessage', tool_input: {} }]), 'talk');
  assert.equal(classifier.classifyResponse([
    { tool_name: 'Bash', tool_input: { command: 'npm test' } },
    { tool_name: 'Edit', tool_input: { file_path: 'src/a.js' } },
  ]), 'edit');
  assert.equal(classifier.classifyResponse([
    { tool_name: 'Edit', tool_input: { file_path: 'src/a.js' } },
    { tool_name: 'memda_delegate_implementation', tool_input: {} },
  ]), 'delegate');
  // A lead-doc edit is an edit response (its raw 'lead-doc' class belongs to the per-call caller).
  assert.equal(classifier.classifyResponse([{ tool_name: 'Write', tool_input: { file_path: 'notes.md' } }]), 'edit');
});

test('classifyToolCall tolerates a missing or empty call', () => {
  assert.equal(classifier.classifyToolCall(), 'talk');
  assert.equal(classifier.classifyToolCall({}), 'talk');
  assert.equal(classifier.classifyToolCall({ tool_name: null, tool_input: null }), 'talk');
});

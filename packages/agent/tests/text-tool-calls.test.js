'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  extractTextToolCalls,
  hasTextToolCallMarkup,
  normalizeToolCall,
} = require('../llm/text-tool-calls');

describe('text tool call parsing', () => {
  it('normalizes OpenCode/camelCase aliases into Memda tool schema', () => {
    const normalized = normalizeToolCall({
      id: 'read1',
      name: 'read_file',
      input: {
        filePath: 'site/index.html',
        maxBytes: 4096,
      },
    });

    assert.equal(normalized.name, 'read_file');
    assert.equal(normalized.input.file_path, 'site/index.html');
    assert.equal(normalized.input.max_bytes, 4096);
  });

  it('normalizes edit aliases and nested multi_edit aliases', () => {
    const normalized = normalizeToolCall({
      id: 'edit1',
      name: 'multi_edit',
      input: {
        filePath: 'site/main.js',
        edits: [
          { oldString: 'old', newString: 'new', replaceAll: true },
        ],
      },
    });

    assert.equal(normalized.input.file_path, 'site/main.js');
    assert.deepEqual(normalized.input.edits, [
      {
        oldString: 'old',
        newString: 'new',
        replaceAll: true,
        old_string: 'old',
        new_string: 'new',
        replace_all: true,
      },
    ]);
  });

  it('normalizes shell -c wrappers to the underlying shell command', () => {
    const normalized = normalizeToolCall({
      id: 'shell1',
      name: 'run_shell',
      input: {
        command: 'bash',
        args: ['-c', 'cd app && npm test'],
      },
    });

    assert.equal(normalized.input.command, 'cd app && npm test');
    assert.equal(normalized.input.args, undefined);
  });

  it('recovers shell heredocs emitted under interpreter -c args', () => {
    const script = "cat > /tmp/site/index.html << 'EOF'\n<main>ok</main>\nEOF";
    const normalized = normalizeToolCall({
      id: 'shell2',
      name: 'run_shell',
      input: {
        command: 'python3',
        args: ['-c', script],
      },
    });

    assert.equal(normalized.input.command, script);
    assert.equal(normalized.input.args, undefined);
  });

  it('detects and strips incomplete DSML instead of leaking protocol text', () => {
    const raw = 'Now I have the complete picture. Let me apply the fixes.\n\n'
      + '<｜｜DSML｜｜tool_calls>\n'
      + '<｜｜DSML｜｜invoke name="run_shell">\n'
      + "<｜｜DSML｜｜parameter name=\"command\" string=\"true\">cat > /tmp/apply.py << 'PYEOF'\n"
      + 'print("truncated")';

    assert.equal(hasTextToolCallMarkup(raw), true);
    const parsed = extractTextToolCalls({
      content: raw,
      toolCalls: [],
      stopReason: 'end_turn',
    });

    assert.equal(parsed.textToolCallFormat, 'dsml_incomplete');
    assert.equal(parsed.incompleteTextToolCallMarkup, true);
    assert.equal(parsed.toolCalls.length, 0);
    assert.equal(parsed.content, 'Now I have the complete picture. Let me apply the fixes.');
    assert.doesNotMatch(parsed.content, /DSML|tool_calls|invoke name|run_shell/);
  });

  it('treats Markdown-contained DSML as literal while recovering only eligible blocks', () => {
    const complete = '<｜｜DSML｜｜tool_calls>\n'
      + '<｜｜DSML｜｜invoke name="run_shell">\n'
      + '<｜｜DSML｜｜parameter name="command" string="true">echo literal</｜｜DSML｜｜parameter>\n'
      + '</｜｜DSML｜｜invoke>\n'
      + '</｜｜DSML｜｜tool_calls>';
    const incomplete = '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="run_shell">';
    const real = '<｜｜DSML｜｜tool_calls>\n'
      + '<｜｜DSML｜｜invoke name="read_file">\n'
      + '<｜｜DSML｜｜parameter name="file_path" string="true">/tmp/real</｜｜DSML｜｜parameter>\n'
      + '</｜｜DSML｜｜invoke>\n'
      + '</｜｜DSML｜｜tool_calls>';
    const native = [{ id: 'native', name: 'think', input: {} }];

    const literalCases = [
      ['backtick fence', `\`\`\`xml\n${complete}\n\`\`\``],
      ['tilde fence', `~~~xml\n${complete}\n~~~`],
      ['long fence', `\`\`\`\`xml\n${complete}\n\`\`\`\``],
      ['unclosed fence', `\`\`\`\`xml\n${incomplete}`],
      ['unclosed backtick fence', `\`\`\`xml\n${incomplete}`],
      ['unclosed tilde fence', `~~~xml\n${incomplete}`],
      ['unclosed long fence', `\`\`\`\`xml\n${incomplete}`],
      ['quoted block', `> ${complete.replace(/\n/g, '\n> ')}`],
      ['inline code', `Show \`${complete}\` as an example.`],
    ];

    for (const [name, content] of literalCases) {
      const result = extractTextToolCalls({ content, toolCalls: native, stopReason: 'end_turn' });
      assert.equal(result.content, content, name);
      assert.equal(result.stopReason, 'end_turn', name);
      assert.deepEqual(result.toolCalls, native, name);
      assert.equal(result.textToolCallFormat, undefined, name);
      assert.equal(result.incompleteTextToolCallMarkup, undefined, name);
      assert.equal(hasTextToolCallMarkup(content), false, name);
    }

    const mixed = extractTextToolCalls({
      content: `Example:\n\`\`\`\n${complete}\n\`\`\`\nActual:\n${real}`,
      toolCalls: native,
      stopReason: 'end_turn',
    });
    assert.equal(mixed.content, `Example:\n\`\`\`\n${complete}\n\`\`\`\nActual:`);
    assert.equal(mixed.textToolCallFormat, 'dsml');
    assert.equal(mixed.incompleteTextToolCallMarkup, undefined);
    assert.equal(mixed.stopReason, 'tool_use');
    assert.deepEqual(mixed.toolCalls.map((call) => call.name), ['think', 'read_file']);

    const bare = extractTextToolCalls({ content: real, toolCalls: [], stopReason: 'end_turn' });
    assert.equal(bare.content, null);
    assert.equal(bare.textToolCallFormat, 'dsml');
    assert.equal(bare.toolCalls[0].name, 'read_file');

    const genuinelyIncomplete = extractTextToolCalls({ content: `Before\n${incomplete}`, toolCalls: [], stopReason: 'end_turn' });
    assert.equal(genuinelyIncomplete.content, 'Before');
    assert.equal(genuinelyIncomplete.textToolCallFormat, 'dsml_incomplete');
    assert.equal(genuinelyIncomplete.incompleteTextToolCallMarkup, true);

    const parameterWithFence = extractTextToolCalls({
      content: '<｜｜DSML｜｜tool_calls>\n'
        + '<｜｜DSML｜｜invoke name="write_file">\n'
        + '<｜｜DSML｜｜parameter name="content" string="true">```sh\necho real\n```</｜｜DSML｜｜parameter>\n'
        + '</｜｜DSML｜｜invoke>\n'
        + '</｜｜DSML｜｜tool_calls>',
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(parameterWithFence.textToolCallFormat, 'dsml');
    assert.equal(parameterWithFence.content, null);
    assert.deepEqual(parameterWithFence.toolCalls[0].input, { content: '```sh\necho real\n```' });

    const stillFenced = `\`\`\`xml\n${complete}\n\`\`\`not-a-closer\n${complete}\n\`\`\``;
    const fencedResult = extractTextToolCalls({ content: stillFenced, toolCalls: [], stopReason: 'end_turn' });
    assert.equal(fencedResult.content, stillFenced);
    assert.equal(fencedResult.textToolCallFormat, undefined);
    assert.deepEqual(fencedResult.toolCalls, []);

    const realWithUnclosedFenceThenReal = '<｜｜DSML｜｜tool_calls>\n'
      + '<｜｜DSML｜｜invoke name="write_file">\n'
      + '<｜｜DSML｜｜parameter name="content" string="true">```sh\necho raw</｜｜DSML｜｜parameter>\n'
      + '</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>\n'
      + real;
    const consecutive = extractTextToolCalls({ content: realWithUnclosedFenceThenReal, toolCalls: [], stopReason: 'end_turn' });
    assert.equal(consecutive.content, null);
    assert.deepEqual(consecutive.toolCalls.map((call) => call.name), ['write_file', 'read_file']);

    const unmatchedInlineThenReal = extractTextToolCalls({
      content: `Use \`this notation before the actual request.\n${real}`,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(unmatchedInlineThenReal.content, 'Use `this notation before the actual request.');
    assert.equal(unmatchedInlineThenReal.textToolCallFormat, 'dsml');
    assert.deepEqual(unmatchedInlineThenReal.toolCalls.map((call) => call.name), ['read_file']);

    const invalidFenceThenReal = extractTextToolCalls({
      content: `\`\`\`xml\`invalid\n${real}`,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(invalidFenceThenReal.content, '```xml`invalid');
    assert.equal(invalidFenceThenReal.textToolCallFormat, 'dsml');
    assert.deepEqual(invalidFenceThenReal.toolCalls.map((call) => call.name), ['read_file']);

    const fenceDoesNotCloseProseInline = extractTextToolCalls({
      content: `Unmatched prose \` opener.\n\`\`\`text\n\`\n\`\`\`\n${real}`,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(fenceDoesNotCloseProseInline.content, 'Unmatched prose ` opener.\n```text\n`\n```');
    assert.equal(fenceDoesNotCloseProseInline.textToolCallFormat, 'dsml');
    assert.deepEqual(fenceDoesNotCloseProseInline.toolCalls.map((call) => call.name), ['read_file']);

    const nestedInlineRuns = extractTextToolCalls({
      content: `\`outer \`\`literal\`\` ${real}\``,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(nestedInlineRuns.content, `\`outer \`\`literal\`\` ${real}\``);
    assert.equal(nestedInlineRuns.textToolCallFormat, undefined);
    assert.deepEqual(nestedInlineRuns.toolCalls, []);

    const fenceBreaksPendingInline = extractTextToolCalls({
      content: `Unmatched prose \` before request.\n${real}\n\`\`\`text\nexample\n\`\`\`\n\``,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(fenceBreaksPendingInline.content, 'Unmatched prose ` before request.\n\n\`\`\`text\nexample\n\`\`\`\n`');
    assert.equal(fenceBreaksPendingInline.textToolCallFormat, 'dsml');
    assert.deepEqual(fenceBreaksPendingInline.toolCalls.map((call) => call.name), ['read_file']);

    const rawBacktickThenInlineLiteral = extractTextToolCalls({
      content: '<｜｜DSML｜｜tool_calls>\n'
        + '<｜｜DSML｜｜invoke name="write_file">\n'
        + '<｜｜DSML｜｜parameter name="content" string="true">`</｜｜DSML｜｜parameter>\n'
        + '</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>\n'
        + `Example \`${complete}\``,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(rawBacktickThenInlineLiteral.content, `Example \`${complete}\``);
    assert.equal(rawBacktickThenInlineLiteral.textToolCallFormat, 'dsml');
    assert.deepEqual(rawBacktickThenInlineLiteral.toolCalls.map((call) => call.name), ['write_file']);

    const rawFenceThenInlineLiteral = extractTextToolCalls({
      content: '<｜｜DSML｜｜tool_calls>\n'
        + '<｜｜DSML｜｜invoke name="write_file">\n'
        + '<｜｜DSML｜｜parameter name="content" string="true">\n```sh\necho raw</｜｜DSML｜｜parameter>\n'
        + '</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>\n'
        + `Example \`${complete}\``,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(rawFenceThenInlineLiteral.content, `Example \`${complete}\``);
    assert.equal(rawFenceThenInlineLiteral.textToolCallFormat, 'dsml');
    assert.deepEqual(rawFenceThenInlineLiteral.toolCalls.map((call) => call.name), ['write_file']);

    const quoteDoesNotOpenInline = extractTextToolCalls({
      content: `> quoted \` unmatched\n\nExample \`${complete}\``,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(quoteDoesNotOpenInline.content, `> quoted \` unmatched\n\nExample \`${complete}\``);
    assert.equal(quoteDoesNotOpenInline.textToolCallFormat, undefined);
    assert.deepEqual(quoteDoesNotOpenInline.toolCalls, []);

    const compactLiteral = '<｜｜DSML｜｜tool_calls>`<｜｜DSML｜｜invoke name="run_shell">'
      + '<｜｜DSML｜｜parameter name="command" string="true">echo literal</｜｜DSML｜｜parameter>'
      + '</｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>';
    for (const [name, content] of [
      ['quoted cursor split', `> ${compactLiteral}\n\nExample \`${complete}\``],
      ['fenced cursor split', `\`\`\`xml\n${compactLiteral}\n\`\`\`\n\nExample \`${complete}\``],
    ]) {
      const result = extractTextToolCalls({ content, toolCalls: [], stopReason: 'end_turn' });
      assert.equal(result.content, content, name);
      assert.equal(result.textToolCallFormat, undefined, name);
      assert.deepEqual(result.toolCalls, [], name);
    }

    const manyMarkers = compactLiteral.repeat(32);
    for (const [name, content] of [
      ['long quoted literal', `> ${manyMarkers}`],
      ['long fenced literal', `\`\`\`xml\n${manyMarkers}\n\`\`\``],
    ]) {
      const result = extractTextToolCalls({ content, toolCalls: [], stopReason: 'end_turn' });
      assert.equal(result.content, content, name);
      assert.deepEqual(result.toolCalls, [], name);
    }

    const crlfFenceThenReal = extractTextToolCalls({
      content: `\`\`\`xml\r\n${complete.replace(/\n/g, '\r\n')}\r\n\`\`\`\r\n${real}`,
      toolCalls: [],
      stopReason: 'end_turn',
    });
    assert.equal(crlfFenceThenReal.content, `\`\`\`xml\r\n${complete.replace(/\n/g, '\r\n')}\r\n\`\`\``);
    assert.equal(crlfFenceThenReal.textToolCallFormat, 'dsml');
    assert.deepEqual(crlfFenceThenReal.toolCalls.map((call) => call.name), ['read_file']);

    const manyUnmatchedRuns = Array.from({ length: 96 }, (_, index) => `x${'`'.repeat(index + 1)} prose\n`).join('');
    const boundedLookup = extractTextToolCalls({ content: `${manyUnmatchedRuns}${real}`, toolCalls: [], stopReason: 'end_turn' });
    assert.equal(boundedLookup.content, manyUnmatchedRuns.trim());
    assert.deepEqual(boundedLookup.toolCalls.map((call) => call.name), ['read_file']);
  });

  it('retains incomplete handling for malformed unfenced DSML fragments', () => {
    const raw = '<｜｜DSML｜｜invoke name="run_shell">echo malformed';
    assert.equal(hasTextToolCallMarkup(raw), true);
    const result = extractTextToolCalls({ content: raw, toolCalls: [], stopReason: 'end_turn' });
    assert.equal(result.content, raw);
    assert.equal(result.textToolCallFormat, 'dsml_incomplete');
    assert.equal(result.incompleteTextToolCallMarkup, true);
  });
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readRawHistoryBlock, readCodexLane, readCodexSessionHeader } = require('../lib/raw-history-block');
const { renderCodexHistoryAnsi } = require('../lib/codex-history-terminal-renderer');

function fixture(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-history-block-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, text, 'utf8');
  const fd = fs.openSync(file, 'r');
  return {
    fd,
    bytes: Buffer.byteLength(text),
    close() { fs.closeSync(fd); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('adjacent fixed blocks faithfully reconstruct a huge unicode line without unbounded reads', () => {
  const line = `not-json ${'雪🙂'.repeat(20_000)}\n`;
  const fx = fixture(line);
  const reads = [];
  const fileOps = { ...fs, readSync(fd, buffer, offset, length, position) {
    reads.push({ length, position });
    return fs.readSync(fd, buffer, offset, length, position);
  } };
  try {
    const blockBytes = 257;
    const count = Math.ceil(fx.bytes / blockBytes);
    const blocks = Array.from({ length: count }, (_, blockIndex) => readRawHistoryBlock(fx.fd, {
      blockIndex, snapshotEnd: fx.bytes, blockBytes, fileOps,
    }));
    assert.equal(blocks.map(block => block.units.map(unit => unit.text).join('')).join(''), line);
    assert.equal(blocks[0].start, 0);
    assert.equal(blocks.at(-1).end, fx.bytes);
    for (let index = 1; index < blocks.length; index += 1) assert.equal(blocks[index - 1].end, blocks[index].start);
    // Oversized JSON discovery uses the projector's fixed 8 KiB reader chunk;
    // ordinary descriptor reads remain proportional to the logical block.
    assert.ok(reads.every(read => read.length <= Math.max(3 * blockBytes + 16, 8192)), 'each descriptor read stays bounded');
    assert.ok(reads.every(read => read.position >= 0 && read.position + read.length <= fx.bytes));
  } finally { fx.close(); }
});

test('complete tool records retain args metadata and tool output', () => {
  const entries = [
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":"printf hello"}', call_id: 'call-1' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'hello', call_id: 'call-1' } },
  ];
  const fx = fixture(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  try {
    const block = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: 32_768 });
    assert.equal(block.units.length, 2);
    assert.equal(block.units[0].text, '[Shell] printf hello');
    assert.equal(block.units[0].metadata.argsPreview, '{"command":"printf hello"}');
    assert.match(block.units[1].text, /hello/);
    assert.equal(block.units[0].ordinal, 0);
    assert.equal(block.units[1].ordinal, block.units[1].start);
  } finally { fx.close(); }
});

test('a small tool record crossing a block seam is rendered once by its start block', () => {
  const prefix = `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'x'.repeat(160) } })}\n`;
  const tool = `${JSON.stringify({ type: 'response_item', payload: {
    type: 'function_call', name: 'lookup', arguments: '{"query":"seam-safe"}', call_id: 'call-seam',
  } })}\n`;
  const blockBytes = Buffer.byteLength(prefix) + 20;
  const fx = fixture(prefix + tool);
  const reads = [];
  const fileOps = { ...fs, readSync(fd, buffer, offset, length, position) {
    reads.push(length);
    return fs.readSync(fd, buffer, offset, length, position);
  } };
  try {
    const first = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes, fileOps });
    const second = readRawHistoryBlock(fx.fd, { blockIndex: 1, snapshotEnd: fx.bytes, blockBytes, fileOps });
    const all = [...first.units, ...second.units];
    const seamTool = all.filter(unit => unit.metadata?.callId === 'call-seam');
    assert.equal(seamTool.length, 1);
    assert.equal(seamTool[0].representation, 'semantic');
    assert.equal(seamTool[0].metadata.argsPreview, '{"query":"seam-safe"}');
    assert.equal(all.some(unit => unit.text.includes('"call-seam"')), false);
    assert.ok(first.units.some(unit => unit.metadata?.callId === 'call-seam'));
    assert.ok(reads.every(length => length <= 3 * blockBytes + 16));
    assert.ok(first.bytesRead <= 3 * blockBytes + 16);
    assert.ok(second.bytesRead <= 3 * blockBytes + 16);
  } finally { fx.close(); }
});

test('large complete tool output stays semantic while malformed records remain truthful raw units', () => {
  const giantOutput = 'x'.repeat(5_000);
  const nonDisplay = JSON.stringify({ type: 'session_meta', payload: { id: 'quiet' } });
  const malformed = '{not json}';
  const text = [
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: giantOutput } }),
    malformed,
    nonDisplay,
    '',
  ].join('\n');
  const fx = fixture(text);
  try {
    const block = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: 32_768 });
    assert.equal(block.units[0].representation, 'semantic');
    assert.match(block.units[0].text, new RegExp(giantOutput.slice(0, 100)));
    assert.equal(block.units[1].representation, 'raw-provider-record');
    assert.equal(block.units[1].text, `${malformed}\n`);
    assert.equal(block.units.some(unit => unit.text.includes('quiet')), false);
    assert.equal(block.start, 0);
    assert.equal(block.end, fx.bytes);
  } finally { fx.close(); }
});

test('projects modern Codex envelopes without leaking developer context or transport JSON', () => {
  const visibleToolOutput = 'tool output visible to the user';
  const entries = [
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'private developer context' }] } },
    { type: 'turn_context', payload: { cwd: '/private' } },
    { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', id: 'user-1', content: [{ type: 'text', text: 'visible user prompt' }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'agent-1', content: [{ type: 'text', text: 'visible assistant answer' }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', raw_content: 'private chain of thought', summary_text: 'visible reasoning summary' } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd-1', command: ['npm', 'test'], stdout: visibleToolOutput, stderr: '', exit_code: 0, duration: 12 } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'mcp-1', server: 'memda', tool: 'search', arguments: { q: 'needle' }, output: 'mcp result' } } },
    { type: 'event_msg', payload: { type: 'agent_message', message: { content: [{ type: 'text', text: 'legacy agent event' }] } } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'final event fallback' } },
    { type: 'token_usage_record', payload: { total: 99 } },
    { type: 'world_state', payload: { secret: 'transport-only' } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'SubAgentActivity', detail: 'transport-only' } } },
  ];
  const fx = fixture(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  try {
    const block = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: 32_768 });
    const shown = block.units.map(unit => unit.text).join('\n');
    assert.match(shown, /visible user prompt/);
    assert.match(shown, /visible assistant answer/);
    assert.match(shown, /visible reasoning summary/);
    assert.match(shown, /npm test/);
    assert.match(shown, new RegExp(visibleToolOutput));
    assert.match(shown, /mcp result/);
    assert.match(shown, /memda:search/);
    assert.match(shown, /legacy agent event/);
    assert.equal(shown.includes('final event fallback'), false);
    assert.equal(block.units.every(unit => unit.representation === 'semantic'), true);
    for (const hidden of ['private developer context', 'private chain of thought', 'transport-only', '"payload"']) {
      assert.equal(shown.includes(hidden), false, hidden);
    }
  } finally { fx.close(); }
});

test('keeps complete tool output beyond the structured-capture cap as semantic text', () => {
  const output = `OVERSIZED_TOOL_OUTPUT_${'x'.repeat(12_000)}`;
  const fx = fixture(`${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'big-1', output } })}\n`);
  try {
    const block = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: 32_768 });
    assert.equal(block.units.length, 1);
    assert.equal(block.units[0].representation, 'semantic');
    assert.match(block.units[0].text, new RegExp(output.slice(-128)));
    assert.equal(block.units[0].text.includes('"payload"'), false);
  } finally { fx.close(); }
});

test('projects native modern reasoning, command, and MCP error schemas without fabricated metadata', () => {
  const entries = [
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', summary_text: ['first summary', ' second summary '] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['echo', 'ok'], stdout: 'ok', exit_code: null, duration: { secs: 2, nanos: 500000000 } } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'remote', tool: 'lookup', error: { message: 'selected MCP failure' } } } },
  ];
  const fx = fixture(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  try {
    const block = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: 32_768 });
    const reasoning = block.units.find(unit => unit.metadata?.kind === 'reasoning');
    const commandResult = block.units.find(unit => unit.metadata?.kind === 'tool_result' && unit.text.includes('ok'));
    const mcpResult = block.units.find(unit => unit.metadata?.kind === 'tool_result' && unit.text.includes('selected MCP failure'));
    assert.match(reasoning.text, /first summary\n second summary /);
    assert.equal(commandResult.metadata.durationMs, 2500);
    assert.equal(commandResult.metadata.exitCode, undefined);
    assert.match(mcpResult.text, /selected MCP failure/);
  } finally { fx.close(); }
});

test('restores complete selected legacy fields when structured capture truncates them', () => {
  const long = 'x'.repeat(12_000);
  const entries = [
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: `reason-${long}` }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: `echo ${long}` }) } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'custom', input: `input-${long}` } },
    { type: 'compacted', payload: { message: `compact-${long}` } },
  ];
  const fx = fixture(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  try {
    const units = Array.from({ length: Math.ceil(fx.bytes / 32_768) }, (_, blockIndex) =>
      readRawHistoryBlock(fx.fd, { blockIndex, snapshotEnd: fx.bytes, blockBytes: 32_768 }).units).flat();
    const text = units.map(unit => unit.text).join('\n');
    assert.match(text, /reason-x{100}/);
    assert.match(text, /echo x{100}/);
    assert.match(text, /input-x{100}/);
    assert.match(text, /compact-x{100}/);
    assert.equal(units.some(unit => unit.metadata?.truncated), false);
  } finally { fx.close(); }
});

test('stable byte addresses are deterministic across requests', () => {
  const text = `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'hello' } })}\n`;
  const fx = fixture(text);
  try {
    const first = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: 64 });
    const second = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: 64 });
    assert.deepEqual({ start: second.start, end: second.end, units: second.units }, { start: first.start, end: first.end, units: first.units });
    assert.ok(second.bytesRead <= first.bytesRead, `warm=${second.bytesRead} cold=${first.bytesRead}`);
    const remaining = readRawHistoryBlock(fx.fd, { blockIndex: 1, snapshotEnd: fx.bytes, blockBytes: 64 });
    assert.equal([...first.units, ...remaining.units].map(unit => unit.text).join(''), 'hello');
    assert.ok([...first.units, ...remaining.units].every(unit => unit.start >= 0 && unit.end <= fx.bytes));
  } finally { fx.close(); }
});

test('response-item reasoning projects public summaries, never raw content blocks', () => {
  const fx=fixture(JSON.stringify({type:'response_item',payload:{type:'reasoning',summary:[],content:[{type:'reasoning_text',text:'PRIVATE_REASONING_SENTINEL'}]}})+'\n');
  try {
    const block=readRawHistoryBlock(fx.fd,{blockIndex:0,snapshotEnd:fx.bytes});
    assert.equal(block.units.some(unit=>unit.text.includes('PRIVATE_REASONING_SENTINEL')),false);
  } finally { fx.close(); }
});

test('small-record custom patches and local shell calls preserve their full selected input', () => {
  const tail='TAIL_PRESERVED';
  for (const entry of [
    {type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',input:'*** Begin Patch\n*** Add File: fixture.txt\n+'+'x'.repeat(12000)+tail+'\n*** End Patch'}},
    {type:'response_item',payload:{type:'local_shell_call',action:{command:['sh','-c','echo '+'x'.repeat(12000)+tail]}}},
  ]) {
    const fx=fixture(JSON.stringify(entry)+'\n');
    try {
      const block=readRawHistoryBlock(fx.fd,{blockIndex:0,snapshotEnd:fx.bytes});
      assert.ok(block.units.some(unit=>unit.text.includes(tail)));
      assert.equal(block.units.some(unit=>unit.metadata?.truncated),false);
    } finally { fx.close(); }
  }
});

test('unwraps typed transport without dropping plain siblings, omits encrypted reasoning, and excludes task completion aliases', () => {
  const legitimateJson = '{"type":"result","items":[1,2]}';
  const typed = JSON.stringify([
    { type: 'input_text', text: 'Script completed successfully.' },
    { type: 'input_text', text: JSON.stringify({ chunk_id: 'fixture', wall_time_seconds: 0.1, exit_code: 0, output: 'readable output' }) },
  ]);
  const nested = JSON.stringify([{ type: 'input_text', text: typed }]);
  const entries = [
    { type: 'response_item', payload: { type: 'function_call_output', output: nested } },
    { type: 'response_item', payload: { type: 'function_call_output', output: legitimateJson } },
    { type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'private encrypted reasoning' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'first legitimate answer' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second legitimate answer' }] } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'duplicate final answer' } },
  ];
  const fx = fixture(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  try {
    const shown = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes }).units.map(unit => unit.text).join('\n');
    assert.equal(shown.includes('Script completed successfully.'), true, 'plain typed-array sibling remains visible');
    assert.match(shown, /readable output/);
    assert.equal(shown.includes('chunk_id'), false, 'bridge envelope metadata remains hidden');
    assert.equal(shown.includes(legitimateJson), true);
    assert.equal(shown.includes('private encrypted reasoning'), false);
    assert.equal(shown.includes('[Reasoning (encrypted)]'), false);
    assert.match(shown, /first legitimate answer/);
    assert.match(shown, /second legitimate answer/);
    assert.equal(shown.includes('duplicate final answer'), false);
  } finally { fx.close(); }
});

test('preserves literal metadata objects, header-looking plaintext, and bridge output payloads', () => {
  const literalHeader = 'Chunk ID: literal\nExit code: 0\nOutput:\nkeep exactly';
  const literalMetadata = JSON.stringify({ output: 'keep metadata literal', metadata: { arbitrary: true } });
  const bridgePayload = JSON.stringify([{ type: 'input_text', text: JSON.stringify({ chunk_id: 'id', wall_time_seconds: 1, exit_code: 0, output: JSON.stringify([{ type: 'input_text', text: 'user payload' }]) }) }]);
  const fx = fixture([literalHeader, literalMetadata, bridgePayload].map(output => JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } }) + '\n').join(''));
  try { const shown = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes }).units.map(unit => unit.text).join('\n'); assert.match(shown, /keep exactly/); assert.match(shown, /keep metadata literal/); assert.match(shown, /"user payload"/); }
  finally { fx.close(); }
});

// ---- neighbour-aware blank rows between display units ----
const RENDER = { cols: 80, cliVersion: '' };
const plainText = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, '');
const assistantLine = (message) => JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message } }) + '\n';
const userLine = (message) => JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } }) + '\n';
// The rows the window shows for a unit: one per '\n', the unterminated tail dropped.
const unitRows = (unit) => { const rows = plainText(unit.text).split('\n'); if (rows.at(-1) === '') rows.pop(); return rows; };
const trailingBlanks = (rows) => { let n = 0; while (n < rows.length && rows[rows.length - 1 - n] === '') n += 1; return n; };
const readWhole = (fx) => readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, render: RENDER });

test('an assistant block followed by a user prompt is separated by exactly two blank rows, and the prompt row is `› text`', () => {
  const fx = fixture(assistantLine('the answer') + userLine('next question'));
  try {
    const [assistant, user] = readWhole(fx).units;
    const rows = unitRows(assistant);
    assert.equal(trailingBlanks(rows), 2, 'assistant owns the two blank rows live Codex draws before a prompt');
    assert.ok(rows.slice(0, -2).some(row => row.includes('the answer')));
    assert.equal(unitRows(user)[0], '› next question');
  } finally { fx.close(); }
});

test('a user prompt followed by an assistant block keeps exactly two blank rows after the prompt', () => {
  const fx = fixture(userLine('question') + assistantLine('the answer'));
  try {
    const [user, assistant] = readWhole(fx).units;
    assert.deepEqual(unitRows(user), ['› question', '', '']);
    assert.equal(trailingBlanks(unitRows(assistant)), 1, 'no successor: the assistant keeps its own blankAfter');
  } finally { fx.close(); }
});

test('a unit whose successor lies beyond the block end gets the same blank rows as when the successor is inside the block', () => {
  const a = assistantLine(`a long answer ${'x'.repeat(200)}`);
  const b = userLine('q');
  const fx = fixture(a + b);
  try {
    const inside = readWhole(fx).units[0];
    const width = Buffer.byteLength(a); // block 0 ends exactly at the assistant record; the prompt is in block 1
    const block0 = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: width, render: RENDER });
    assert.equal(block0.end, width);
    assert.equal(block0.units.length, 1);
    assert.equal(trailingBlanks(unitRows(block0.units[0])), 2);
    assert.equal(block0.units[0].text, inside.text, 'identical rows wherever the block seam falls');
    const block1 = readRawHistoryBlock(fx.fd, { blockIndex: 1, snapshotEnd: fx.bytes, blockBytes: width, render: RENDER });
    assert.equal(unitRows(block1.units[0])[0], '› q');
  } finally { fx.close(); }
});

test('the peek skips non-display records between the units and stops at the snapshot tail', () => {
  const a = assistantLine(`answer ${'y'.repeat(200)}`);
  const hidden = JSON.stringify({ type: 'turn_context', payload: {} }) + '\n';
  const b = userLine('q');
  const fx = fixture(a + hidden + hidden + b);
  try {
    const width = Buffer.byteLength(a);
    const block0 = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, blockBytes: width, render: RENDER });
    assert.equal(trailingBlanks(unitRows(block0.units[0])), 2, 'two hidden records later, the prompt still pads the assistant');
    // Snapshot ends before the prompt: no successor is visible, so the unit keeps its own blankAfter (1 for assistant).
    const cut = Buffer.byteLength(a + hidden + hidden);
    const tail = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: cut, blockBytes: width, render: RENDER });
    assert.equal(trailingBlanks(unitRows(tail.units[0])), 1);
  } finally { fx.close(); }
});

test('no successor at the snapshot tail: the unit keeps its own blankAfter', () => {
  const fx = fixture(userLine('only prompt'));
  try {
    assert.deepEqual(unitRows(readWhole(fx).units[0]), ['› only prompt', '', '']);
    const solo = fixture(assistantLine('only answer'));
    try { assert.equal(trailingBlanks(unitRows(readWhole(solo).units[0])), 1); } finally { solo.close(); }
  } finally { fx.close(); }
});

// ---- an oversized record's tool output folds like a small record's ----
const FOLD_RENDER = { cols: 120, cliVersion: '' };
const outputLines = (count, sentinelAt = 300) => Array.from({ length: count }, (_, i) =>
  (i === sentinelAt ? `SENTINEL_${i} ` : `line ${i} `).padEnd(100, 'o'));
const commandLine = (output, extra = {}) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: {
  type: 'CommandExecution', command: ['bash', '-lc', 'cat big.txt'], formatted_output: output, ...extra } } }) + '\n';
const readAllBlocks = (fx, { blockBytes = 32_768, render, fileOps } = {}) => Array.from({ length: Math.ceil(fx.bytes / blockBytes) },
  (_, blockIndex) => readRawHistoryBlock(fx.fd, { blockIndex, snapshotEnd: fx.bytes, blockBytes, render, fileOps }));
const isToolOutput = (unit) => unit.metadata?.kind === 'tool_result';
// The rows the renderer draws for a whole tool result of this text: the small-record path, uncapped by block size.
const referenceRows = (output) => {
  const out = renderCodexHistoryAnsi([{ role: 'system', text: `[Tool result]\n${output}`, metadata: { kind: 'tool_result' } }],
    { cols: FOLD_RENDER.cols, cliVersion: '', fidelity: true });
  return out.ansi.split('\r\n').filter((row, at, rows) => at < rows.length - 1);
};
const markerOf = (rows) => rows.map(plainText).map(row => /… (\+|more than )(\d+) lines \(full output in Conversation\)$/.exec(row)).find(Boolean);

test('an oversized tool output yields one folded rendered unit and no text beyond its head', () => {
  const lines = outputLines(700);
  const output = lines.join('\n');
  const fx = fixture(userLine('before') + commandLine(output) + userLine('after'));
  try {
    assert.ok(Buffer.byteLength(commandLine(output)) > 2 * 32_768, 'the record spans more than two blocks');
    const units = readAllBlocks(fx, { render: FOLD_RENDER }).flatMap(block => block.units);
    const tool = units.filter(isToolOutput);
    assert.equal(tool.length, 1);
    assert.equal(tool[0].representation, 'rendered');
    assert.equal(tool[0].fold, undefined);
    const rows = unitRows(tool[0]);
    const expected = referenceRows(output);
    // Same rows as the renderer draws for the whole output (lines fit the width, so the marker count agrees too),
    // then the two blank rows the following prompt asks for.
    assert.deepEqual(rows.slice(0, expected.length).map(String), expected.map(plainText));
    assert.equal(trailingBlanks(rows), 2);
    assert.equal(rows.length - 2, 6, 'five dim body rows and the marker');
    for (const row of tool[0].text.split('\n').slice(0, 5)) assert.match(row, /^\u001b\[2m(  ⎿ \u001b\[0m\u001b\[2m|    )/, 'dim, hanging prefix');
    const marker = markerOf(rows);
    assert.equal(marker[1], '+');
    // documented formula: rows past the cap in the head + the newlines after the head
    assert.equal(Number(marker[2]), lines.length - 5);
    // the small-record path draws the same first rows and a marker of the same shape
    const smallOutput = lines.slice(0, 30).join('\n');
    const small = fixture(commandLine(smallOutput));
    try {
      const smallRows = unitRows(readRawHistoryBlock(small.fd, { blockIndex: 0, snapshotEnd: small.bytes, render: FOLD_RENDER }).units.find(isToolOutput));
      assert.deepEqual(smallRows.slice(0, 5), rows.slice(0, 5));
      assert.match(plainText(smallRows[5]), /^ {4}… \+25 lines \(full output in Conversation\)$/);
      assert.equal(plainText(rows[5]).replace(/\d+/, '25'), plainText(smallRows[5]));
    } finally { small.close(); }
    // The sentinel (line 300) is beyond the head, so no unit anywhere carries it
    assert.equal(units.some(unit => unit.text.includes('SENTINEL_300')), false);
    assert.equal(units.some(unit => unit.representation === 'raw-provider-record'), false);
    assert.equal(units.some(unit => unit.representation === 'semantic' && unit.text.includes('line 250')), false);
    assert.ok(units.some(unit => plainText(unit.text).includes('› before')) && units.some(unit => plainText(unit.text).includes('› after')));
  } finally { fx.close(); }
});

test('the folded rows do not depend on where the block boundary falls', () => {
  const output = outputLines(700).join('\n');
  const record = commandLine(output);
  const fieldAt = Buffer.byteLength(record.slice(0, record.indexOf('"formatted_output":"') + '"formatted_output":"'.length));
  const padRecord = (bytes) => userLine('p'.repeat(bytes - Buffer.byteLength(userLine(''))));
  const target = (offset) => offset - fieldAt; // padding bytes that put the field start at `offset`
  const layouts = [
    padRecord(200),
    padRecord(target(32_768 - 10)),
    padRecord(32_000) + padRecord(target(32_768 + 10) - 32_000),
  ];
  const starts = layouts.map(pad => Buffer.byteLength(pad) + fieldAt);
  assert.deepEqual(starts.slice(1), [32_768 - 10, 32_768 + 10], 'the field starts 10 bytes before / after a block end');
  const folded = layouts.map((pad) => {
    const fx = fixture(pad + record + userLine('after'));
    try {
      const units = readAllBlocks(fx, { render: FOLD_RENDER }).flatMap(block => block.units);
      assert.equal(units.filter(isToolOutput).length, 1);
      return units.find(isToolOutput).text;
    } finally { fx.close(); }
  });
  assert.equal(folded[1], folded[0]);
  assert.equal(folded[2], folded[0]);
});

test('without render an oversized tool output is still full semantic fragments, one per block', () => {
  const output = outputLines(700).join('\n');
  const fx = fixture(userLine('before') + commandLine(output) + userLine('after'));
  try {
    const blocks = readAllBlocks(fx);
    const fragments = blocks.flatMap(block => block.units).filter(unit => unit.role === 'system' && unit.text.length > 100);
    assert.equal(fragments.map(unit => unit.text).join(''), output);
    assert.equal(fragments.length, 3, 'one fragment per block the field intersects');
    for (const unit of blocks.flatMap(block => block.units)) {
      assert.deepEqual(Object.keys(unit).sort(), unit.role === 'user' ? ['end', 'metadata', 'ordinal', 'representation', 'role', 'start', 'text'] : ['end', 'ordinal', 'representation', 'role', 'start', 'text']);
      assert.equal(unit.representation, 'semantic');
    }
  } finally { fx.close(); }
});

test('a field longer than the scan cap reads "more than N lines" and the scan stays bounded', () => {
  const lineCount = 53_000; // ~5.3 MiB of 100-byte lines, past the 4 MiB scan cap
  const output = outputLines(lineCount, 0).join('\n');
  const fx = fixture(userLine('before') + commandLine(output));
  try {
    const blockCount = Math.ceil(fx.bytes / 32_768);
    assert.ok(fx.bytes > 5 * 1024 * 1024);
    // The record index is built (and cached) by the first read of any block of the record.
    readRawHistoryBlock(fx.fd, { blockIndex: blockCount - 1, snapshotEnd: fx.bytes, render: FOLD_RENDER });
    const owner = readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, render: FOLD_RENDER });
    const tool = owner.units.find(isToolOutput);
    const marker = markerOf(unitRows(tool));
    assert.equal(marker[1], 'more than ');
    const counted = Number(marker[2]);
    assert.ok(counted > 40_000 && counted < lineCount - 5, `a floor, not the full count (${counted})`);
    assert.ok(owner.bytesRead < 4 * 1024 * 1024 + 512 * 1024, `owner block read ${owner.bytesRead} bytes, under the scan cap plus its own span`);
    assert.ok(owner.bytesRead < Buffer.byteLength(output), 'never reads the whole field');
  } finally { fx.close(); }
});

test('an oversized assistant or user message is not folded or rendered differently', () => {
  const big = outputLines(700).join('\n');
  const fx = fixture(assistantLine(big) + userLine('x'.repeat(40_000)) + assistantLine('tail'));
  try {
    const plainBlocks = readAllBlocks(fx).map(block => block.units);
    const renderedBlocks = readAllBlocks(fx, { render: FOLD_RENDER }).map(block => block.units);
    const sizeable = (units) => units.filter(unit => unit.text.length > 1000);
    assert.deepEqual(renderedBlocks.map(sizeable), plainBlocks.map(sizeable));
    assert.ok(plainBlocks.flat().some(unit => unit.role === 'assistant' && unit.text.length > 1000));
    assert.equal(renderedBlocks.flat().some(unit => unit.metadata?.elidedLines !== undefined || unit.fold), false);
  } finally { fx.close(); }
});

test('an oversized typed-transport tool output folds its unwrapped text, wherever the seam falls', () => {
  const lines = outputLines(500, 400);
  const wrapped = JSON.stringify([{ type: 'input_text', text: lines.join('\n') }]);
  const record = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: wrapped } }) + '\n';
  assert.ok(Buffer.byteLength(record) > 32_768);
  const results = [0, 17_000].map((padding) => {
    const fx = fixture(userLine('p'.repeat(padding)) + record + userLine('after'));
    try {
      const units = readAllBlocks(fx, { render: FOLD_RENDER }).flatMap(block => block.units);
      assert.equal(units.filter(isToolOutput).length, 1);
      assert.equal(units.some(unit => unit.text.includes('input_text') || unit.text.includes('SENTINEL')), false);
      return unitRows(units.find(isToolOutput));
    } finally { fx.close(); }
  });
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[0].slice(0, 5), referenceRows(lines.join('\n')).slice(0, 5).map(plainText));
  assert.equal(Number(markerOf(results[0])[2]), lines.length - 5);
});

// ---- an oversized CommandExecution draws ONE shell row ----
const isShell = (unit) => unit.metadata?.kind === 'shell';

test('an oversized CommandExecution renders one shell row equal to the small record\'s, before the folded output', () => {
  const output = outputLines(700).join('\n');
  const fx = fixture(userLine('before') + commandLine(output) + userLine('after'));
  const small = fixture(commandLine('ok'));
  try {
    const units = readAllBlocks(fx, { render: FOLD_RENDER }).flatMap(block => block.units);
    const shell = units.filter(isShell);
    assert.equal(shell.length, 1);
    assert.equal(shell[0].representation, 'rendered');
    assert.equal(shell[0].fold, undefined);
    const smallShell = readRawHistoryBlock(small.fd, { blockIndex: 0, snapshotEnd: small.bytes, render: FOLD_RENDER }).units.find(isShell);
    assert.deepEqual(unitRows(shell[0]), unitRows(smallShell));
    assert.equal(plainText(shell[0].text), '$ bash -lc cat big.txt');
    assert.ok(units.indexOf(shell[0]) < units.findIndex(isToolOutput));
    assert.equal(units.some(unit => unit.representation === 'semantic' && ['bash', '-lc', 'cat big.txt'].includes(unit.text)), false);
  } finally { fx.close(); small.close(); }
});

test('a command array straddling a block end gives the same single shell row', () => {
  const record = commandLine(outputLines(700).join('\n'));
  const commandAt = Buffer.byteLength(record.slice(0, record.indexOf('"command":[') + '"command":['.length));
  const padRecord = (bytes) => userLine('p'.repeat(bytes - Buffer.byteLength(userLine(''))));
  const shells = [padRecord(200), padRecord(32_768 - 5 - commandAt), padRecord(32_768 - 12 - commandAt)].map((pad) => {
    const fx = fixture(pad + record);
    try {
      const blocks = readAllBlocks(fx, { render: FOLD_RENDER });
      const found = blocks.flatMap(block => block.units).filter(isShell);
      assert.equal(found.length, 1);
      return unitRows(found[0]);
    } finally { fx.close(); }
  });
  assert.deepEqual(shells[1], shells[0]);
  assert.deepEqual(shells[2], shells[0]);
});

test('without render the command elements stay plain semantic units', () => {
  const fx = fixture(commandLine(outputLines(700).join('\n')));
  try {
    const units = readAllBlocks(fx).flatMap(block => block.units);
    assert.deepEqual(units.slice(0, 3).map(unit => unit.text), ['bash', '-lc', 'cat big.txt']);
    for (const unit of units.slice(0, 3)) {
      assert.equal(unit.representation, 'semantic');
      assert.equal(unit.metadata, undefined);
      assert.equal(unit.fold, undefined);
    }
  } finally { fx.close(); }
});

// ---- small-record parity for the remaining oversized shapes ----
const itemLine = (item) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item } }) + '\n';
const smallRowsOf = (text, predicate) => {
  const fx = fixture(text);
  try { return unitRows(readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, render: FOLD_RENDER }).units.find(predicate)); } finally { fx.close(); }
};
const renderedUnits = (text, options = {}) => {
  const fx = fixture(text);
  try { return readAllBlocks(fx, { render: FOLD_RENDER, ...options }).flatMap(block => block.units); } finally { fx.close(); }
};
const numberedLines = (prefix, count, sentinelAt = -1) => Array.from({ length: count }, (_, i) => (i === sentinelAt ? `SENTINEL_${i} ` : `${prefix} ${i} `).padEnd(100, 'o'));

test('an oversized CommandExecution draws the small record\'s status row, in the same row order', () => {
  const lines = outputLines(700);
  const status = { exit_code: 1, duration: { secs: 2, nanos: 500_000_000 } };
  const big = itemLine({ type: 'CommandExecution', command: ['bash', '-lc', 'cat big.txt'], formatted_output: lines.join('\n'), ...status });
  assert.ok(Buffer.byteLength(big) > 2 * 32_768);
  const units = renderedUnits(userLine('before') + big + userLine('after'));
  const tool = units.filter(isToolOutput);
  assert.equal(tool.length, 1);
  assert.equal(tool[0].metadata.exitCode, 1);
  assert.equal(tool[0].metadata.durationMs, 2500);
  const rows = unitRows(tool[0]);
  const small = smallRowsOf(itemLine({ type: 'CommandExecution', command: ['bash', '-lc', 'cat big.txt'], formatted_output: lines.slice(0, 30).join('\n'), ...status }), isToolOutput);
  assert.equal(rows[5], '  exit 1 · 2.5s', 'the status row follows the marker');
  assert.equal(small[5], '  exit 1 · 2.5s');
  assert.deepEqual(rows.slice(0, 4), small.slice(0, 4), 'body rows');
  assert.match(rows[4], /^ {4}… \+696 lines \(full output in Conversation\)$/);
  assert.equal(rows[4].replace(/\d+/, '26'), small[4]);
  assert.equal(trailingBlanks(rows), 2, 'the two blank rows the following prompt asks for');
  // a number-typed duration and a string exit code take the small path's conversion too
  const typed = renderedUnits(itemLine({ type: 'CommandExecution', command: 'x', formatted_output: lines.join('\n'), exit_code: '2', duration: 1500 })).find(isToolOutput);
  assert.equal(typed.metadata.exitCode, 2);
  assert.equal(typed.metadata.durationMs, 1500);
  // no exit code, no duration: no status row, like the small record
  const bare = renderedUnits(itemLine({ type: 'CommandExecution', command: 'x', formatted_output: lines.join('\n') })).find(isToolOutput);
  assert.equal(plainText(bare.text).includes('exit'), false);
  assert.equal(bare.metadata.exitCode, undefined);
});

test('an oversized CommandExecution with a string command renders one shell row, wherever the block end falls', () => {
  const lines = outputLines(700);
  const record = itemLine({ type: 'CommandExecution', command: 'bash -lc "cat big.txt"', formatted_output: lines.join('\n') });
  const commandAt = Buffer.byteLength(record.slice(0, record.indexOf('"command":"') + '"command":"'.length));
  const padRecord = (bytes) => userLine('p'.repeat(bytes - Buffer.byteLength(userLine(''))));
  const small = smallRowsOf(itemLine({ type: 'CommandExecution', command: 'bash -lc "cat big.txt"', formatted_output: 'ok' }), isShell);
  assert.deepEqual(small, ['$ bash -lc "cat big.txt"']);
  for (const pad of [padRecord(200), padRecord(32_768 - 5 - commandAt), padRecord(32_768 - 12 - commandAt)]) {
    const units = renderedUnits(pad + record);
    const shell = units.filter(isShell);
    assert.equal(shell.length, 1);
    assert.equal(shell[0].representation, 'rendered');
    assert.equal(shell[0].fold, undefined);
    assert.deepEqual(unitRows(shell[0]), small);
    assert.ok(units.indexOf(shell[0]) < units.findIndex(isToolOutput));
    assert.equal(units.some(unit => unit.representation === 'semantic' && unit.text.includes('cat big.txt')), false);
  }
  // `command` wins over `parsed_cmd`; an empty command falls back to it, as the small path does
  const pick = (extra) => renderedUnits(itemLine({ type: 'CommandExecution', formatted_output: lines.join('\n'), ...extra })).filter(isShell);
  assert.deepEqual(pick({ command: 'one', parsed_cmd: 'two' }).map(unit => unitRows(unit)[0]), ['$ one']);
  assert.deepEqual(pick({ command: '', parsed_cmd: 'two' }).map(unit => unitRows(unit)[0]), ['$ two']);
  assert.deepEqual(pick({ parsed_cmd: ['git', 'status'] }).map(unit => unitRows(unit)[0]), ['$ git status']);
  assert.deepEqual(pick({ command: [], parsed_cmd: 'two' }), [], 'an empty command array is truthy: nothing is drawn');
});

test('an oversized record with only stdout and stderr folds ONE tool result of the joined text', () => {
  const stdout = numberedLines('out', 2).join('\n');
  const stderr = numberedLines('err', 600, 300).join('\n');
  const record = itemLine({ type: 'CommandExecution', command: ['sh', '-c', 'x'], stdout, stderr });
  assert.ok(Buffer.byteLength(record) > 32_768);
  for (const pad of [0, 17_000]) {
    const units = renderedUnits(userLine('p'.repeat(pad)) + record + userLine('after'));
    const tool = units.filter(isToolOutput);
    assert.equal(tool.length, 1);
    assert.equal(units.some(unit => unit.text.includes('SENTINEL_300') || unit.representation === 'raw-provider-record'), false);
    const rows = unitRows(tool[0]);
    const small = smallRowsOf(itemLine({ type: 'CommandExecution', command: ['sh', '-c', 'x'], stdout, stderr: numberedLines('err', 30).join('\n') }), isToolOutput);
    assert.deepEqual(rows.slice(0, 5), small.slice(0, 5), 'out 0, out 1, err 0, err 1, err 2');
    assert.match(plainText(rows[2]), /^ {4}err 0 /);
    assert.equal(Number(markerOf(rows)[2]), 602 - 5, 'lines of both fields are counted');
  }
  // a head that fills from stdout alone still counts stderr's lines
  const bigOut = numberedLines('out', 400).join('\n');
  const both = renderedUnits(itemLine({ type: 'CommandExecution', command: 'x', stdout: bigOut, stderr: numberedLines('err', 400).join('\n') })).filter(isToolOutput);
  assert.equal(both.length, 1);
  assert.equal(Number(markerOf(unitRows(both[0]))[2]), 800 - 5);
});

const arrayOutputRecord = (type, first, second, extra = {}) => JSON.stringify({ type: 'response_item', payload: {
  type, call_id: 'c', output: [{ type: 'input_text', text: first }, { type: 'input_text', text: second }], ...extra } }) + '\n';

test('an oversized array-valued tool output folds its visible text; no JSON fragment appears', () => {
  const first = 'first element\nsecond line';
  const second = numberedLines('el', 600, 300).join('\n');
  for (const [type, header] of [['custom_tool_call_output', ''], ['function_call_output', '']]) {
    const record = arrayOutputRecord(type, first, second);
    assert.ok(Buffer.byteLength(record) > 32_768, header);
    for (const pad of [0, 17_000]) {
      const units = renderedUnits(userLine('p'.repeat(pad)) + record + userLine('after'));
      assert.equal(units.filter(isToolOutput).length, 1, type);
      assert.equal(units.some(unit => unit.text.includes('{"type":"input_text"') || unit.text.includes('SENTINEL_300')), false, type);
      assert.equal(units.some(unit => unit.representation === 'raw-provider-record'), false);
      const rows = unitRows(units.find(isToolOutput));
      const smallText = [first, ...second.split('\n').slice(0, 30)].join('\n');
      const small = smallRowsOf(JSON.stringify({ type: 'response_item', payload: { type, call_id: 'c', output: smallText } }) + '\n', isToolOutput);
      assert.deepEqual(rows.slice(0, 5), small.slice(0, 5), 'head rows');
      assert.equal(Number(markerOf(rows)[2]), 602 - 5);
    }
  }
  // an McpToolCall whose output is such an array folds the same way
  const mcp = renderedUnits(itemLine({ type: 'McpToolCall', server: 's', tool: 't', output: [{ type: 'input_text', text: first }, { type: 'input_text', text: second }] }));
  assert.equal(mcp.filter(isToolOutput).length, 1);
  assert.equal(mcp.some(unit => unit.text.includes('input_text') || unit.text.includes('SENTINEL_300')), false);
  // any other array shape is untouched: still raw fragments of the container
  const other = renderedUnits(arrayOutputRecord('custom_tool_call_output', first, second).replace('"input_text"', '"image"'));
  assert.equal(other.some(unit => unit.text.includes('"type":"image"')), true);
});

test('without render the fixtures stay plain semantic fragments, byte for byte', () => {
  const lines = outputLines(700);
  const cases = [
    { text: itemLine({ type: 'CommandExecution', command: ['a', 'b'], formatted_output: lines.join('\n'), exit_code: 1, duration: { secs: 2, nanos: 0 } }), output: lines.join('\n'), commands: ['a', 'b'] },
    { text: itemLine({ type: 'CommandExecution', command: 'bash -lc x', formatted_output: lines.join('\n') }), output: lines.join('\n'), commands: [] },
    { text: itemLine({ type: 'CommandExecution', command: 'x', stdout: 'out', stderr: lines.join('\n') }), output: `out${lines.join('\n')}`, commands: [] },
    { text: arrayOutputRecord('custom_tool_call_output', 'first', lines.join('\n')), output: JSON.stringify([{ type: 'input_text', text: 'first' }, { type: 'input_text', text: lines.join('\n') }]), commands: [] },
  ];
  for (const { text, output, commands } of cases) {
    const fx = fixture(text);
    try {
      const units = readAllBlocks(fx).flatMap(block => block.units);
      for (const unit of units) {
        assert.equal(unit.representation, 'semantic');
        assert.equal(unit.fold, undefined);
        assert.deepEqual(unit.metadata ?? { kind: 'tool_result' }, { kind: 'tool_result' }, 'no folded-record metadata');
      }
      assert.deepEqual(units.slice(0, commands.length).map(unit => unit.text), commands);
      assert.equal(units.slice(commands.length).map(unit => unit.text).join(''), output);
    } finally { fx.close(); }
  }
});

// ---- One display lane per Codex rollout ----
const LANE_RENDER = { cols: 80, cliVersion: '' };
const jsonl = (...entries) => entries.map(entry => JSON.stringify(entry) + '\n').join('');
const sessionMeta = (extra = {}, pad = 0) => ({ type: 'session_meta', payload: { id: 'lane', ...(pad ? { instructions: 'i'.repeat(pad) } : {}), ...extra } });
const PROMPT = 'lane prompt text';
const promptTriple = () => [
  { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'input_text', text: PROMPT }] } } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] } },
  { type: 'event_msg', payload: { type: 'user_message', message: PROMPT } },
];
const commandTriple = () => [
  { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'ls -la' } },
  { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution', id: 'k1', command: 'ls -la', formatted_output: 'lane-out', exit_code: 0 } } },
  { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'lane-out' } },
];
const laneBlock = (fx, options = {}) => {
  const lane = readCodexLane(fx.fd, { snapshotEnd: fx.bytes });
  return { lane, block: readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, lane, ...options }) };
};
// The units without their byte offsets, so rollouts that differ only by a first record compare equal.
const shape = units => units.map(({ start, end, ordinal, ...rest }) => rest);

test('a prompt present as item, response_item echo and event_msg draws exactly one prompt unit under render', () => {
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), ...promptTriple()));
  try {
    const { lane, block } = laneBlock(fx, { render: LANE_RENDER });
    assert.equal(lane, 'items');
    const prompts = block.units.filter(unit => unit.role === 'user');
    assert.equal(prompts.length, 1);
    assert.equal(block.units.length, 1);
    assert.match(prompts[0].text, /lane prompt text/);
  } finally { fx.close(); }
});

test('an exec custom_tool_call, its CommandExecution item and its output draw only the item\'s units', () => {
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), ...commandTriple()));
  try {
    const { block } = laneBlock(fx);
    assert.deepEqual(block.units.map(unit => unit.text), ['[Shell] ls -la', '[Tool result]\nlane-out']);
    assert.ok(block.units.every(unit => unit.metadata.callId === 'k1'));
  } finally { fx.close(); }
});

test('without history_mode (or with "legacy") the same fixtures draw exactly what the legacy lane draws', () => {
  for (const [name, entries, expected] of [
    ['prompt', promptTriple(), [['user', PROMPT], ['user', PROMPT], ['user', PROMPT]]],
    ['command', commandTriple(), [['system', '[Tool: exec]\nls -la'], ['system', '[Shell] ls -la'], ['system', '[Tool result]\nlane-out'], ['system', '[Tool result]\nlane-out']]],
  ]) {
    const bare = fixture(jsonl(...entries));
    const variants = [fixture(jsonl(sessionMeta(), ...entries)), fixture(jsonl(sessionMeta({ history_mode: 'legacy' }), ...entries))];
    try {
      for (const render of [undefined, LANE_RENDER]) {
        const reference = readRawHistoryBlock(bare.fd, { blockIndex: 0, snapshotEnd: bare.bytes, render });
        if (!render) assert.deepEqual(reference.units.map(unit => [unit.role, unit.text]), expected, name);
        for (const variant of variants) {
          const { lane, block } = laneBlock(variant, { render });
          assert.equal(lane, 'legacy');
          assert.deepEqual(shape(block.units), shape(reference.units), `${name} ${render ? 'rendered' : 'semantic'}`);
        }
      }
    } finally { bare.close(); variants.forEach(variant => variant.close()); }
  }
});

test('a 40 KB paginated session_meta is the items lane through a read bounded by its own size plus two blocks', () => {
  const first = JSON.stringify(sessionMeta({ history_mode: 'paginated' }, 40 * 1024)) + '\n';
  const fx = fixture(first + jsonl(...promptTriple()));
  let read = 0;
  const fileOps = { ...fs, readSync(...args) { const n = fs.readSync(...args); read += n; return n; } };
  try {
    assert.ok(Buffer.byteLength(first) > 32_768);
    assert.equal(readCodexLane(fx.fd, { snapshotEnd: fx.bytes, fileOps }), 'items');
    assert.ok(read <= Buffer.byteLength(first) + 2 * 32_768, `read ${read} bytes for a ${Buffer.byteLength(first)}-byte first record`);
  } finally { fx.close(); }
});

test('an empty file, a malformed first line and a first record that is not session_meta are the legacy lane', () => {
  for (const text of ['', 'not json at all\n' + jsonl(sessionMeta({ history_mode: 'paginated' })), jsonl(promptTriple()[0], sessionMeta({ history_mode: 'paginated' })),
    '{"type":"session_meta","payload":{"history_mode":"paginated"', jsonl({ type: 'session_meta', payload: { history_mode: 'paginated', pad: 'z'.repeat(40_000) } }).slice(0, -2)]) {
    const fx = fixture(text);
    try { assert.equal(readCodexLane(fx.fd, { snapshotEnd: fx.bytes }), 'legacy'); } finally { fx.close(); }
  }
});

test('an oversized response_item emits no unit of any representation in the items lane, at two block alignments', () => {
  const blob = 'B'.repeat(60 * 1024);
  const sentinel = (text) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: text, content: [{ type: 'output_text', text }] } } });
  for (const pad of [0, 4_001]) {
    const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), sentinel('SENT-BEFORE ' + 'p'.repeat(pad)),
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'big', output: blob } }, sentinel('SENT-AFTER')));
    try {
      const lane = readCodexLane(fx.fd, { snapshotEnd: fx.bytes });
      for (const render of [undefined, LANE_RENDER]) {
        const units = Array.from({ length: Math.ceil(fx.bytes / 32_768) }, (_, blockIndex) => readRawHistoryBlock(fx.fd, { blockIndex, snapshotEnd: fx.bytes, lane, render }))
          .flatMap(block => block.units);
        assert.ok(units.every(unit => !/B{50}/.test(unit.text) && unit.representation !== 'raw-provider-record'), `no blob unit (pad ${pad})`);
        assert.equal(units.filter(unit => /SENT-BEFORE/.test(unit.text)).length, 1);
        assert.equal(units.filter(unit => /SENT-AFTER/.test(unit.text)).length, 1);
      }
    } finally { fx.close(); }
  }
});

// ---- A record the reader cannot read is one placeholder unit, never an error ----
const agentRecord = (text) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: { type: 'AgentMessage', id: text, content: [{ type: 'output_text', text }] } } });
// An McpToolCall whose array output has 3,000 elements: 9,000 admitted fields, over MAX_FIELDS even under the selective rule.
const overLimitToolRecord = (elements = 3000) => ({ type: 'event_msg', payload: { type: 'item_completed', item: {
  type: 'McpToolCall', server: 's', tool: 't', output: Array.from({ length: elements }, () => ({ type: 'input_text', text: 'x' })) } } });
const recordBytes = (entry) => Buffer.byteLength(JSON.stringify(entry) + '\n');
const placeholders = (units) => units.filter(unit => /record not shown/.test(unit.text));

test('an oversized drawn record over the field limit is one placeholder unit, the same at two block alignments, rendered dim or plain', () => {
  const big = overLimitToolRecord();
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), agentRecord('SENT-A'), big, agentRecord('SENT-Z')));
  try {
    const exact = `· record not shown (${Math.ceil(recordBytes(big) / 1024)} KB)`;
    for (const render of [LANE_RENDER, undefined]) {
      const seen = [4096, 8192].map((blockBytes) => {
        const units = readAllBlocks(fx, { blockBytes, render }).flatMap(block => block.units);
        assert.equal(placeholders(units).length, 1, `blockBytes ${blockBytes}`);
        assert.equal(units.some(unit => /"type":|input_text/.test(unit.text)), false, 'no raw fragment of the record');
        assert.equal(units.filter(unit => /SENT-A/.test(unit.text)).length, 1);
        assert.equal(units.filter(unit => /SENT-Z/.test(unit.text)).length, 1);
        return placeholders(units)[0];
      });
      assert.deepEqual(seen[0], seen[1]);
      assert.equal(seen[0].text.replace(/\u001b\[[0-9;]*m/g, '').replace(/\n+$/, ''), exact);
      assert.equal(seen[0].role, 'system');
      if (render) { assert.equal(seen[0].representation, 'rendered'); assert.match(seen[0].text, /^\u001b\[2m/); }
      else { assert.equal(seen[0].representation, 'semantic'); assert.equal(seen[0].text, exact); }
    }
  } finally { fx.close(); }
});

test('a malformed 50 KB record draws nothing (HEAD behaviour kept: the malformed branch yields no unit) and the blocks around it still read', () => {
  const broken = '{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","content":[{"type":"output_text","text":"' + 'm'.repeat(50_000) + '\n';
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), agentRecord('SENT-A')) + broken + jsonl(agentRecord('SENT-Z')));
  try {
    const units = readAllBlocks(fx, { blockBytes: 8192, render: LANE_RENDER }).flatMap(block => block.units);
    assert.equal(units.some(unit => /mmmm/.test(unit.text)), false, 'no raw fragment of the record');
    assert.equal(placeholders(units).length, 0);
    assert.equal(units.filter(unit => /SENT-A/.test(unit.text)).length, 1);
    assert.equal(units.filter(unit => /SENT-Z/.test(unit.text)).length, 1);
  } finally { fx.close(); }
});

test('a small record nested past the depth limit is one placeholder unit, and the records around it are read', () => {
  const nested = '{"type":"response_item","payload":{"type":"function_call_output","output":' + '['.repeat(100) + '0' + ']'.repeat(100) + '}}\n';
  const text = jsonl({ type: 'event_msg', payload: { type: 'agent_message', message: 'SENT-A' } }) + nested
    + jsonl({ type: 'event_msg', payload: { type: 'agent_message', message: 'SENT-Z' } });
  const fx = fixture(text);
  try {
    assert.ok(Buffer.byteLength(nested) < 32 * 1024);
    for (const render of [LANE_RENDER, undefined]) {
      const units = readAllBlocks(fx, { render }).flatMap(block => block.units);
      assert.equal(placeholders(units).length, 1);
      assert.equal(plainText(placeholders(units)[0].text).replace(/\n+$/, ''), `· record not shown (${Math.ceil(Buffer.byteLength(nested) / 1024)} KB)`);
      assert.equal(units.filter(unit => /SENT-A/.test(unit.text)).length, 1);
      assert.equal(units.filter(unit => /SENT-Z/.test(unit.text)).length, 1);
    }
  } finally { fx.close(); }
});

test('cancellation and a source that changed still propagate; only the three unreadable codes are absorbed', () => {
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), overLimitToolRecord(), agentRecord('SENT-Z')));
  try {
    assert.throws(() => readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, lane: 'items', render: LANE_RENDER, shouldCancel: () => true }),
      error => error.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    const short = { ...fs, readSync(fd, buffer, offset, length, position) { return fs.readSync(fd, buffer, offset, Math.max(0, length - 1), position); } };
    assert.throws(() => readRawHistoryBlock(fx.fd, { blockIndex: 0, snapshotEnd: fx.bytes, lane: 'items', render: LANE_RENDER, fileOps: short }),
      error => error.code === 'CTM_HISTORY_SOURCE_CHANGED');
  } finally { fx.close(); }
});

// ---- The items lane draws item records in Codex's own cell shapes ----
const OWN_RENDER = { cols: 80, cliVersion: '' };
const { classifyCodexEntry } = require('../lib/raw-history-block');
const { projectCodexSpan } = require('../lib/raw-codex-semantic-projection');
const itemEntry = (item) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item } });
const ownBlocks = (fx, { lane, render, blockBytes = 32_768, fileOps } = {}) => Array.from({ length: Math.ceil(fx.bytes / blockBytes) },
  (_, blockIndex) => readRawHistoryBlock(fx.fd, { blockIndex, snapshotEnd: fx.bytes, blockBytes, lane, render, fileOps }));
const ownUnits = (fx, options) => ownBlocks(fx, options).flatMap(block => block.units).sort((a, b) => a.start - b.start || a.ordinal - b.ordinal);
// Rows of the units in file order, the blank rows between them included (what the reader shows).
const ownRows = (units) => units.flatMap(unitRows);
// The rows the owned renderer draws for the same records read whole: the small-record path, whatever the block size.
const ownReference = (...items) => {
  const messages = items.flatMap(item => classifyCodexEntry(itemEntry(item), { lane: 'items', owned: true }).messages);
  return plainText(renderCodexHistoryAnsi(messages, { cols: OWN_RENDER.cols, cliVersion: '', fidelity: true, shape: 'owned' }).ansi).split('\r\n').slice(0, -1);
};
const ownAgent = (text) => ({ type: 'AgentMessage', id: text, phase: 'commentary', content: [{ type: 'Text', text }] });
const ownTail = (rows) => { const copy = rows.slice(); while (copy.length && copy.at(-1) === '') copy.pop(); return copy; };

test('small items-lane records are one owned cell each, with one blank row between cells and none for a hidden item', () => {
  const items = [
    { type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'run it', text_elements: [] }] },
    ownAgent('Starting now'),
    { type: 'CommandExecution', id: 'c1', command: ['/bin/zsh', '-lc', 'ls'], exit_code: 0, status: 'completed', formatted_output: 'a.txt\n' },
    { type: 'Reasoning', id: 'r', summary_text: ['hidden'], raw_content: [] },
    { type: 'CommandExecution', id: 'c2', command: ['/bin/zsh', '-lc', 'false'], exit_code: 2, status: 'failed', formatted_output: 'l1\nl2\nl3\nl4\nl5\n' },
    { type: 'McpToolCall', id: 'm', server: 'srv', tool: 'do', status: 'completed', result: { content: [{ type: 'text', text: 'done' }] } },
  ];
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), ...items.map(itemEntry)));
  try {
    const lane = readCodexLane(fx.fd, { snapshotEnd: fx.bytes });
    assert.equal(lane, 'items');
    const units = ownUnits(fx, { lane, render: OWN_RENDER });
    assert.deepEqual(ownTail(ownRows(units)), [
      '› run it', '', '',
      '• Starting now', '',
      '• Ran ls', '  └ a.txt', '',
      '• Failed (exit 2) false', '  └ l3', '    l4', '    l5', '    + 2 lines (ctrl+t to expand)', '',
      '• Called srv.do', '  └ done', '    + Show details',
    ]);
    assert.deepEqual(units.map(unit => unit.metadata?.kind || unit.role), ['user', 'assistant', 'exec', 'exec', 'mcp']);
    assert.equal(units.filter(unit => unit.metadata.kind === 'exec').length, 2, 'one unit per command');
    assert.deepEqual(ownTail(ownRows(units)), ownTail(ownReference(...items)));
  } finally { fx.close(); }
});

test('the same records without history_mode draw the rows the classic renderer draws; classic callers are untouched', () => {
  const items = [
    { type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'run it', text_elements: [] }] },
    { type: 'AgentMessage', id: 'a', content: [{ type: 'output_text', text: 'Starting now' }] },
    { type: 'CommandExecution', id: 'c1', command: 'ls', exit_code: 0, formatted_output: 'a.txt' },
    { type: 'McpToolCall', id: 'm', server: 'srv', tool: 'do', output: 'done' },
  ];
  const fx = fixture(jsonl(...items.map(itemEntry)));
  try {
    const lane = readCodexLane(fx.fd, { snapshotEnd: fx.bytes });
    assert.equal(lane, 'legacy');
    const rows = ownRows(ownUnits(fx, { lane, render: OWN_RENDER }));
    const messages = items.flatMap(item => classifyCodexEntry(itemEntry(item), { lane: 'legacy' }).messages);
    const classic = renderCodexHistoryAnsi(messages, { cols: 80, cliVersion: '', fidelity: true });
    assert.ok(plainText(classic.ansi).includes('$ ls'), 'the classic shell row');
    assert.deepEqual(ownTail(rows), plainText(classic.ansi).split('\r\n').slice(0, -1));
    assert.ok(rows.every(row => !/^• (Ran|Called) /.test(row)), 'no owned cell in the legacy lane');
  } finally { fx.close(); }
});

test('the items lane without render is plain semantic text and never throws', () => {
  const items = [
    { type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'run it', text_elements: [] }] },
    ownAgent('Text part'),
    { type: 'Reasoning', id: 'r', summary_text: [], raw_content: [] },
    { type: 'CommandExecution', id: 'c', command: ['/bin/zsh', '-lc', 'ls'], exit_code: 1, formatted_output: 'a\nb\n' },
    { type: 'McpToolCall', id: 'm', server: 'srv', tool: 'do', status: 'completed', result: { content: [{ type: 'text', text: 'done' }] } },
    { type: 'Extension', kind: 'web.search', query: 'q' }, { type: 'SubAgentActivity', kind: 'started', agent_path: 'p' },
    { type: 'ImageView', path: '/a.png' }, { type: 'ContextCompaction', id: 'x' }, { type: 'CollabAgentToolCall' }, { type: 'FileChange' },
    { type: 'Extension', kind: 'clock.sleep' },
  ];
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), ...items.map(itemEntry), { type: 'compacted', payload: { message: 'summary' } }));
  try {
    const units = ownUnits(fx, { lane: 'items' });
    assert.ok(units.every(unit => unit.representation === 'semantic' && typeof unit.text === 'string'));
    assert.deepEqual(units.map(unit => unit.text), ['run it', 'Text part', '[Shell] /bin/zsh -lc ls', '[Tool result]\na\nb\n', '[Tool: srv:do]']);
  } finally { fx.close(); }
});

const ownBigLines = (count, label = 'line') => Array.from({ length: count }, (_, i) => `${label} ${i + 1} ${'o'.repeat(90)}`);
test('an oversized command draws the rows of the same record read whole, at two block alignments', () => {
  const lines = ownBigLines(700);
  const big = { type: 'CommandExecution', id: 'big', command: ['bash', '-lc', 'cat big.txt'], exit_code: 0, status: 'completed', formatted_output: lines.join('\n') + '\n' };
  const failed = { ...big, id: 'big2', exit_code: 2, status: 'failed' };
  assert.ok(JSON.stringify(big).length > 70_000);
  for (const item of [big, failed]) {
    const reference = ownReference(item);
    assert.deepEqual(reference.slice(0, 1), [item.exit_code ? '• Failed (exit 2) cat big.txt' : '• Ran cat big.txt']);
    assert.equal(reference.length, 5);
    assert.ok(reference[1].startsWith('  └ line 698 ') && reference[3].startsWith('    line 700 '));
    assert.equal(reference[4], '    + 697 lines (ctrl+t to expand)');
    for (const pad of [0, 4_001, 32_768 - 200]) {
      const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), itemEntry(ownAgent('SENT-A ' + 'p'.repeat(pad))), itemEntry(item), itemEntry(ownAgent('SENT-Z'))));
      try {
        const units = ownUnits(fx, { lane: 'items', render: OWN_RENDER });
        assert.equal(units.filter(unit => unit.metadata?.kind === 'exec').length, 1, `pad ${pad}`);
        const rows = ownRows(units.filter(unit => unit.metadata?.kind === 'exec'));
        assert.deepEqual(ownTail(rows), reference, `pad ${pad}`);
        assert.equal(rows.length - ownTail(rows).length, 1, 'one blank row before the next cell');
        assert.equal(ownRows(units).filter(row => row.includes('SENT-')).length, 2);
      } finally { fx.close(); }
    }
  }
});

test('an oversized MCP result and an oversized error draw the rows of the same record read whole, at two block alignments', () => {
  const lines = ownBigLines(700, 'r');
  const mcp = (extra) => ({ type: 'McpToolCall', id: 'm', server: 'srv', tool: 'do', status: 'completed', ...extra });
  const text = lines.join('\n') + '\n';
  const items = [
    mcp({ result: { content: [{ type: 'text', text }] } }),
    mcp({ result: { content: [{ type: 'text', text: lines.slice(0, 350).join('\n') }, { type: 'image', data: 'z'.repeat(10) }, { type: 'text', text: lines.slice(350).join('\n') }] } }),
    mcp({ status: 'failed', error: { message: text }, result: { content: [{ type: 'text', text: 'ignored' }] } }),
    mcp({ status: 'failed', result: { isError: true, content: [{ type: 'text', text }] } }),
    mcp({ result: { content: [{ type: 'text', text: 'short' }] }, arguments: { blob: 'a'.repeat(70_000) } }),
  ];
  for (const item of items) {
    const reference = ownReference(item);
    assert.equal(reference.length > 1, true);
    for (const pad of [0, 4_001]) {
      const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), itemEntry(ownAgent('SENT-A ' + 'p'.repeat(pad))), itemEntry(item), itemEntry(ownAgent('SENT-Z'))));
      try {
        const units = ownUnits(fx, { lane: 'items', render: OWN_RENDER });
        const cells = units.filter(unit => unit.metadata?.kind === 'mcp');
        assert.equal(cells.length, 1, `pad ${pad}`);
        assert.deepEqual(ownTail(ownRows(cells)), reference, `pad ${pad}`);
      } finally { fx.close(); }
    }
  }
});

test('an oversized command with only stdout and stderr, a string command and an absent output draw the small record\'s rows', () => {
  const lines = ownBigLines(300);
  const items = [
    { type: 'CommandExecution', command: 'bash -lc "cat x"', exit_code: 0, stdout: lines.join('\n') + '\n', stderr: 'warn 1\nwarn 2\n' },
    { type: 'CommandExecution', command: ['sh', '-c', 'x'], exit_code: 0, stdout: lines.join('\n') },
    { type: 'CommandExecution', command: ['x'], exit_code: 1, status: 'failed', formatted_output: 'a\nb', aggregated_output: lines.join('\n') },
    { type: 'CommandExecution', command: ['printf', 'x'.repeat(50_000)], exit_code: 0, formatted_output: '' },
    { type: 'CommandExecution', command: ['echo', 'hi'], exit_code: 0, formatted_output: '\n\n', stdout: 'x'.repeat(40_000) },
  ];
  for (const item of items) {
    const reference = ownReference(item);
    for (const pad of [0, 4_001]) {
      const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), itemEntry(ownAgent('SENT-A ' + 'p'.repeat(pad))), itemEntry(item)));
      try {
        const cells = ownUnits(fx, { lane: 'items', render: OWN_RENDER }).filter(unit => unit.metadata?.kind === 'exec');
        assert.equal(cells.length, 1, `${JSON.stringify(item).slice(0, 60)} pad ${pad}`);
        assert.deepEqual(ownTail(ownRows(cells)), reference, `${JSON.stringify(item).slice(0, 60)} pad ${pad}`);
      } finally { fx.close(); }
    }
  }
});

test('the output tail of an oversized command is read from the field end; reads stay within the record plus the scan bound', () => {
  const lines = ownBigLines(700);
  const entry = itemEntry({ type: 'CommandExecution', command: ['bash', '-lc', 'cat big.txt'], exit_code: 0, formatted_output: lines.join('\n') + '\n' });
  const text = jsonl(sessionMeta({ history_mode: 'paginated' }), entry);
  const recordStart = Buffer.byteLength(jsonl(sessionMeta({ history_mode: 'paginated' })));
  const recordBytes = Buffer.byteLength(JSON.stringify(entry) + '\n');
  const fx = fixture(text);
  let read = 0;
  const fileOps = { ...fs, readSync(...args) { const n = fs.readSync(...args); read += n; return n; } };
  try {
    const span = projectCodexSpan(fx.fd, { start: recordStart, end: recordStart + 32_768, snapshotEnd: fx.bytes, fileOps, fold: true, lane: 'items' });
    assert.equal(span.units.length, 1);
    assert.equal(span.units[0].metadata.output, lines.slice(-3).join('\n') + '\n', 'the last three lines, with the newline the line split drops');
    assert.equal(span.units[0].metadata.outputLines, 700);
    // three passes at most: the record's end, its field index and the line scan of the output; then the tail
    assert.ok(span.bytesRead <= 3 * recordBytes + 16 * 1024 + 8 * 1024, `read ${span.bytesRead} of a ${recordBytes}-byte record`);
    assert.ok(read >= span.bytesRead);
  } finally { fx.close(); }
});

test('an output past the scan bound keeps its last lines, an unknown count and the details hint', () => {
  const tail = ['tail-1', 'tail-2', 'tail-3'];
  const bulk = ('xx\\n').repeat(1_800_000); // 7.2 MB of source, past the 4 MiB scan bound
  const head = jsonl(sessionMeta({ history_mode: 'paginated' }));
  const line = '{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","command":["ls"],"exit_code":0,"formatted_output":"' + bulk + tail.join('\\n') + '\\n"}}}\n';
  const fx = fixture(head + line);
  let read = 0;
  const fileOps = { ...fs, readSync(...args) { const n = fs.readSync(...args); read += n; return n; } };
  try {
    const cells = ownUnits(fx, { lane: 'items', render: OWN_RENDER }).filter(unit => unit.metadata?.kind === 'exec');
    assert.equal(cells.length, 1);
    assert.equal(cells[0].metadata.outputLinesOpen, true);
    assert.equal(cells[0].metadata.outputLines, undefined);
    assert.deepEqual(ownTail(ownRows(cells)), ['• Ran ls', '  └ tail-1', '    tail-2', '    tail-3', HINT_DETAILS]);
    // the span that owns the output: the record's end and its field index (one pass each), the line scan (the 4 MiB bound), the tail window
    const span = projectCodexSpan(fx.fd, { start: Buffer.byteLength(head), end: Buffer.byteLength(head) + 32_768, snapshotEnd: fx.bytes, fileOps, fold: true, lane: 'items' });
    assert.equal(span.units.length, 1);
    assert.ok(span.bytesRead <= 2 * Buffer.byteLength(line) + 4 * 1024 * 1024 + 16 * 1024 + 16 * 1024, `read ${span.bytesRead} bytes`);
    // a block that does not own the output reads no scan of it
    read = 0;
    const other = projectCodexSpan(fx.fd, { start: Buffer.byteLength(head) + 65_536, end: Buffer.byteLength(head) + 98_304, snapshotEnd: fx.bytes, fileOps, fold: true, lane: 'items' });
    assert.deepEqual(other.units, []);
    assert.ok(read <= 64 * 1024, `a non-owner span read ${read} bytes`);
  } finally { fx.close(); }
});
const HINT_DETAILS = '    + Show details';

test('an oversized AgentMessage with Text parts keeps drawing its full text in the items lane, and still draws nothing in the legacy lane', () => {
  const text = 'word '.repeat(20_000);
  const record = jsonl(itemEntry({ type: 'AgentMessage', id: 'a', content: [{ type: 'Text', text }] }));
  const meta = jsonl(sessionMeta({ history_mode: 'paginated' }));
  const items = fixture(meta + record);
  const legacy = fixture(record);
  try {
    for (const render of [undefined, OWN_RENDER]) {
      const units = ownUnits(items, { lane: 'items', render });
      assert.equal(units.map(unit => unit.text).join(''), text, 'every fragment of the text, once');
      assert.ok(units.every(unit => unit.role === 'assistant'));
    }
    assert.deepEqual(ownUnits(legacy, { lane: 'legacy' }).filter(unit => unit.role === 'assistant'), []);
  } finally { items.close(); legacy.close(); }
});

// ---- The file change cell, the turn separator and the session cwd ----
const AT3 = (hour, minute) => Date.UTC(2024, 0, 15, hour, minute) / 1000;
const FC_RENDER = { cols: 80, cliVersion: '', cwd: '/w', tzOffsetMinutes: -420 };
const fileChange = (changes, extra = {}) => ({ type: 'FileChange', id: 'fc', changes, status: 'completed', stdout: '', stderr: '', ...extra });
const taskComplete = (extra = {}) => ({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'done', started_at: 1, completed_at: AT3(14, 38), duration_ms: 2_414_000, time_to_first_token_ms: 5, ...extra } });
// The rows the owned renderer draws for whole records read through the small-record path.
const fcReference = (records, render = FC_RENDER) => {
  const messages = records.flatMap(record => classifyCodexEntry(record, { lane: 'items', owned: true }).messages);
  return plainText(renderCodexHistoryAnsi(messages, { cols: render.cols, cliVersion: '', fidelity: true, shape: 'owned', cwd: render.cwd, tzOffsetMinutes: render.tzOffsetMinutes }).ansi).split('\r\n').slice(0, -1);
};
const fcRows = (fx, options = {}) => ownTail(ownRows(ownUnits(fx, { lane: 'items', render: FC_RENDER, ...options })));
const bigContent = (lines) => Array.from({ length: lines }, (_, i) => `line ${i + 1} ${'c'.repeat(40)}`).join('\n') + '\n';

test('small records: a completed FileChange is one cell, a status other than completed or no changes is none, task_complete is the separator', () => {
  const records = [
    itemEntry(fileChange({ '/w/a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-one\n+two\n' } })),
    itemEntry(fileChange({ '/w/b.txt': { type: 'add', content: 'x\n' } }, { status: 'in_progress' })),
    itemEntry(fileChange({})),
    itemEntry(fileChange({ '/w/c.txt': { type: 'delete', content: 'y\n' } })),
    taskComplete(),
    taskComplete({ completed_at: undefined, duration_ms: 10_000 }),
  ];
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), ...records));
  try {
    const units = ownUnits(fx, { lane: 'items', render: FC_RENDER });
    // The Codex TUI prints `Worked for Ns` for any turn of 1 s or more
    // (codex-rs tui/src/history_cell/separators.rs), so the 10 s turn with no completed_at is a separator too.
    assert.deepEqual(units.map(unit => unit.metadata.kind), ['file_change', 'file_change', 'turn_separator', 'turn_separator']);
    assert.deepEqual(ownTail(ownRows(units)), [
      '• Edited a.txt (+1 -1)', '    1 -one', '    1 +two', '    + Show details', '',
      '• Deleted c.txt (+0 -1)', '    1 -y', '    + Show details', '',
      '  Worked for 40m 14s • 7:38 AM', '',
      '  Worked for 10s',
    ]);
    assert.deepEqual(ownTail(ownRows(units)), fcReference(records));
    // without render (no rows are drawn) neither record is a unit, and the legacy lane never draws them
    assert.deepEqual(ownUnits(fx, { lane: 'items' }), []);
    assert.deepEqual(ownUnits(fx, { lane: 'legacy', render: FC_RENDER }).filter(unit => ['file_change', 'turn_separator'].includes(unit.metadata?.kind)), []);
  } finally { fx.close(); }
});

test('readCodexSessionHeader gives the lane and the first record\'s cwd (small or larger than a block); readCodexLane still answers the lane alone', () => {
  const read = (text) => { const fx = fixture(text); try { return { header: readCodexSessionHeader(fx.fd, { snapshotEnd: fx.bytes }), lane: readCodexLane(fx.fd, { snapshotEnd: fx.bytes }) }; } finally { fx.close(); } };
  assert.deepEqual(read(jsonl(sessionMeta({ history_mode: 'paginated', cwd: '/w/project' }))), { header: { lane: 'items', cwd: '/w/project' }, lane: 'items' });
  assert.deepEqual(read(jsonl(sessionMeta({ history_mode: 'paginated', cwd: '/w/project' }, 70_000))), { header: { lane: 'items', cwd: '/w/project' }, lane: 'items' }, 'a first record past one block');
  assert.deepEqual(read(jsonl(sessionMeta({ cwd: '/w/project' }))), { header: { lane: 'legacy', cwd: '/w/project' }, lane: 'legacy' });
  assert.deepEqual(read(jsonl(sessionMeta({ history_mode: 'paginated' }))), { header: { lane: 'items', cwd: undefined }, lane: 'items' }, 'no cwd');
  assert.deepEqual(read(jsonl(sessionMeta({ history_mode: 'paginated', cwd: '' }))).header.cwd, undefined);
  assert.deepEqual(read(jsonl({ type: 'turn_context', payload: { cwd: '/w' } })).header, { lane: 'legacy', cwd: undefined }, 'only a session_meta carries the session cwd');
  assert.deepEqual(read('not json\n').header, { lane: 'legacy', cwd: undefined });
});

test('an oversized added file (60 KB) draws the rows of the small record, at two block alignments', () => {
  const content = bigContent(1200);
  const record = itemEntry(fileChange({ '/w/big.txt': { type: 'add', content } }));
  assert.ok(Buffer.byteLength(JSON.stringify(record)) > 60_000);
  const reference = fcReference([itemEntry(fileChange({ '/w/big.txt': { type: 'add', content: bigContent(1200) } }))]);
  assert.deepEqual(reference.slice(0, 5), ['• Added big.txt (+1200 -0)', `       1 +line 1 ${'c'.repeat(40)}`, `       2 +line 2 ${'c'.repeat(40)}`, `       3 +line 3 ${'c'.repeat(40)}`, '    + Show details']);
  for (const pad of [10, 4_001]) {
    const agent = itemEntry(ownAgent('pad '.repeat(pad)));
    const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), agent, record, agent));
    const reads = [];
    const fileOps = { ...fs, readSync(...args) { const n = fs.readSync(...args); reads.push(n); return n; } };
    try {
      const rows = fcRows(fx, { fileOps });
      assert.deepEqual(rows, fcReference([agent, record, agent]), `pad ${pad}`);
      assert.ok(rows.includes('• Added big.txt (+1200 -0)'));
      // one pass for the record's end, one for its index and one for the line scan, per block that touches it
      assert.ok(reads.reduce((sum, n) => sum + n, 0) <= 12 * Buffer.byteLength(JSON.stringify(record)), 'a bounded read');
    } finally { fx.close(); }
  }
});

test('an oversized update, a delete, a move and several files draw the rows of the small record; dotted and tilde keys survive the index', () => {
  const diff = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -400,3 +400,3 @@\n' + Array.from({ length: 1500 }, (_, i) => ` context ${i} ${'x'.repeat(40)}`).join('\n') + '\n-last\n+LAST\n';
  const changes = {
    '/w/src/a.b.c.txt': { type: 'update', unified_diff: diff, move_path: '/w/src/moved~name.txt' },
    '/w/zz/old.txt': { type: 'delete', content: bigContent(900) },
    '/w/zz/small.txt': { type: 'add', content: 'tiny\n' },
  };
  const record = itemEntry(fileChange(changes));
  assert.ok(Buffer.byteLength(JSON.stringify(record)) > 70_000);
  const reference = fcReference([record]);
  assert.equal(reference[0], '• Edited 3 files (+3 -902)');
  assert.deepEqual(reference.slice(1, 6), ['  └ src/a.b.c.txt → src/moved~name.txt (+2 -2)', '       2 -b', '       2 +B', '         ⋮', ''], 'the gutter is as wide as the largest line number of the whole diff (1902)');
  for (const pad of [5, 3_003]) {
    const agent = itemEntry(ownAgent('pad '.repeat(pad)));
    const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), agent, record));
    try {
      assert.deepEqual(fcRows(fx), fcReference([agent, record]), `pad ${pad}`);
    } finally { fx.close(); }
  }
});

test('an oversized FileChange that is not completed, or has no change, draws nothing; one past the scan bound draws no counts', () => {
  const content = bigContent(1200);
  for (const record of [itemEntry(fileChange({ '/w/big.txt': { type: 'add', content } }, { status: 'failed' })), itemEntry(fileChange({}, { stdout: 'o'.repeat(70_000) }))]) {
    const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), record));
    try { assert.deepEqual(fcRows(fx), []); } finally { fx.close(); }
  }
  const bulk = 'x\\n'.repeat(1_500_000); // 4.5 MB of source: past the 4 MiB scan bound
  const line = '{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"FileChange","id":"f","status":"completed","changes":{"/w/huge.txt":{"type":"add","content":"' + bulk + '"}}}}}\n';
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' })) + line);
  try {
    const rows = fcRows(fx);
    assert.equal(rows[0], '• Added huge.txt', 'no (+A -R) when the count is not known');
    assert.equal(rows.length, 5);
    assert.match(rows[1], /^ +1 \+x$/);
    assert.match(rows[3], /^ +3 \+x$/);
    assert.equal(rows[4], HINT_DETAILS);
  } finally { fx.close(); }
});

test('an oversized task_complete (a long last message) is the same separator row as a small one', () => {
  const big = taskComplete({ last_agent_message: 'm'.repeat(70_000) });
  const small = taskComplete();
  const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), big));
  try {
    assert.deepEqual(fcRows(fx), ['  Worked for 40m 14s • 7:38 AM']);
    assert.deepEqual(fcRows(fx), fcReference([small]));
    const none = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), taskComplete({ last_agent_message: 'm'.repeat(70_000), completed_at: undefined, duration_ms: 5 })));
    try { assert.deepEqual(fcRows(none), []); } finally { none.close(); }
  } finally { fx.close(); }
});

// ---- The interrupt and error notices, small and larger than one block ----
const abortedRecord = (extra = {}) => ({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted', ...extra } });
const NOTICE_ROW = '■ Conversation interrupted - use /feedback if something went wrong';
const ERROR_TEXT = 'stream disconnected before completion '.repeat(4).slice(0, 150);
const ERROR_ROWS = ['■ stream disconnected before completion stream disconnected before completion', 'stream disconnected before completion stream disconnected before completio'];

test('a turn_aborted and an error task_complete larger than one block draw the same rows as small ones', () => {
  const padded = { padding: 'p'.repeat(70_000) };
  const small = [abortedRecord(), taskComplete({ last_agent_message: null, error: { message: ERROR_TEXT, codex_error_info: 'other' }, completed_at: undefined, duration_ms: 90_000 })];
  const big = [abortedRecord(padded), taskComplete({ last_agent_message: null, error: { message: ERROR_TEXT, codex_error_info: 'other' }, completed_at: undefined, duration_ms: 90_000, ...padded })];
  for (const [records, rows] of [[small, [NOTICE_ROW, '', ...ERROR_ROWS]], [big, [NOTICE_ROW, '', ...ERROR_ROWS]]]) {
    const fx = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), ...records));
    try {
      assert.equal(fx.bytes > 65_536, records === big, 'the padded records span more than one block');
      assert.deepEqual(fcRows(fx), rows);
      assert.deepEqual(fcRows(fx), fcReference(records));
      assert.ok(!fcRows(fx).some(row => row.includes('Worked for')));
      assert.deepEqual(ownUnits(fx, { lane: 'legacy', render: FC_RENDER }).filter(unit => unit.metadata?.kind === 'turn_notice'), [], 'the legacy lane draws nothing');
    } finally { fx.close(); }
  }
  // an oversized record of another reason draws nothing; an oversized task_complete without an error is still the separator
  const other = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), abortedRecord({ reason: 'replaced', ...padded })));
  try { assert.deepEqual(fcRows(other), []); } finally { other.close(); }
  const plain = fixture(jsonl(sessionMeta({ history_mode: 'paginated' }), taskComplete({ last_agent_message: 'm'.repeat(70_000), error: null })));
  try { assert.deepEqual(fcRows(plain), ['  Worked for 40m 14s • 7:38 AM']); } finally { plain.close(); }
});

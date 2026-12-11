'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readRawHistoryBlock } = require('../lib/raw-history-block');
const { projectCodexSpan, firstRecordHeader, _internal } = require('../lib/raw-codex-semantic-projection');
const { normalizeTypedTransportFile, getNormalizedToolSource, disposeNormalizedToolSources, _internal: spoolInternal } = require('../workers/history/codex-typed-transport-spool');

test('dotted object keys cannot spoof trusted nested role or item fields', () => {
  for (const entry of [
    {type:'response_item','payload.role':'user',payload:{type:'message',role:'developer',content:[{type:'input_text',text:'hidden '+ 'x'.repeat(40000)}]}},
    {type:'event_msg',payload:{type:'item_completed','item.type':'AgentMessage','item.content.0.type':'text','item.content.0.text':'hidden '+ 'x'.repeat(40000),item:{type:'SubAgentActivity'}}},
  ]) {
    const fx=fixture(JSON.stringify(entry)+'\n');
    try {
      assert.deepEqual(projectCodexSpan(fx.fd,{start:0,end:4096,snapshotEnd:fx.bytes}).units, []);
    } finally { fx.close(); }
  }
});

test('oversized records retain both sides of seams adjacent to another record', () => {
  // SHRINK_CORPUS: 8,000 is the smallest repeat count where EACH record (not
  // just the combined file) still spans multiple 4096-byte logical blocks on its own
  // (record bytes 8,079 -> 2 blocks); 50,000 produced ~12 blocks per record, far more than
  // needed to exercise the seam-retention path this test asserts.
  const a='A'.repeat(8_000), b='B'.repeat(8_000);
  const text=[
    {type:'response_item',payload:{type:'function_call_output',output:a}},
    {type:'event_msg',payload:{type:'user_message',message:'middle'}},
    {type:'response_item',payload:{type:'function_call_output',output:b}},
  ].map(e=>JSON.stringify(e)+'\n').join('');
  const fx=fixture(text);
  try {
    const units=Array.from({length:Math.ceil(fx.bytes/4096)},(_,blockIndex)=>readRawHistoryBlock(fx.fd,{blockIndex,blockBytes:4096,snapshotEnd:fx.bytes}).units).flat();
    assert.equal(units.map(u=>u.text).join(''), a+'middle'+b);
  } finally { fx.close(); }
});

test('cached complete records cannot interpret a smaller pinned incomplete snapshot', () => {
  const fx=fixture(JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'human '+ 'x'.repeat(50_000)}]}})+'\n');
  try {
    assert.ok(projectCodexSpan(fx.fd,{start:0,end:4096,snapshotEnd:fx.bytes}).units.length);
    assert.deepEqual(projectCodexSpan(fx.fd,{start:0,end:4096,snapshotEnd:5000}).units, []);
  } finally { fx.close(); }
});

test('oversized primitive tokens cannot allocate a whole-record buffer', () => {
  const fx = fixture('{"type":"response_item","payload":{"type":"function_call_output","output":' + '9'.repeat(100_000) + '}}\n');
  try {
    assert.throws(() => projectCodexSpan(fx.fd, { start: 0, end: 1024, snapshotEnd: fx.bytes }),
      error => error.code === 'CTM_CODEX_METADATA_LIMIT' && error.retryable);
  } finally { fx.close(); }
});

test('adjacent long human prompt pages reuse admission and never scan nonintersecting fields', () => {
  const text = JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[
    {type:'input_text',text:'human prompt '+ 'z'.repeat(1_000_000)},
    {type:'input_text',text:'other field '+ 'q'.repeat(1_000_000)},
  ]}})+'\n';
  const fx = fixture(text); let bytes = 0;
  const fileOps = {...fs,readSync(...args){const n=fs.readSync(...args);bytes+=n;return n;}};
  try {
    projectCodexSpan(fx.fd,{start:400_000,end:408_192,snapshotEnd:fx.bytes,fileOps});
    bytes=0;
    const warm=projectCodexSpan(fx.fd,{start:408_192,end:416_384,snapshotEnd:fx.bytes,fileOps});
    assert.ok(warm.units.length);
    assert.ok(bytes<64*1024, `warm adjacent reads ${bytes} bytes`);
  } finally { fx.close(); }
});

function fixture(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-semantic-projection-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, text);
  const fd = fs.openSync(file, 'r');
  return { fd, bytes: Buffer.byteLength(text), close() { fs.closeSync(fd); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('projects a giant escaped tool output across logical blocks without raw transport JSON', () => {
  // SHRINK_CORPUS: 250 repeats is the smallest that still spans several
  // (4) 4096-byte logical blocks (record bytes 12,329); 2,400 produced 29 blocks, far more
  // than needed to exercise the cross-block seam path this test asserts.
  const output = ('quote: \\"; slash: \\\\; snow: 雪; emoji: 🙂\\n').repeat(250);
  const record = `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } })}\n`;
  const fx = fixture(record);
  try {
    const blocks = Array.from({ length: Math.ceil(fx.bytes / 4096) }, (_, blockIndex) =>
      readRawHistoryBlock(fx.fd, { blockIndex, snapshotEnd: fx.bytes, blockBytes: 4096 }));
    const units = blocks.flatMap(block => block.units);
    assert.equal(units.every(unit => unit.representation === 'semantic'), true);
    assert.equal(units.map(unit => unit.text).join(''), output);
    assert.equal(units.some(unit => unit.text.includes('"payload"')), false);
    assert.equal(units.every(unit => unit.role === 'system'), true);
    assert.ok(units.every(unit => Number.isSafeInteger(unit.ordinal)));
  } finally { fx.close(); }
});

test('suppresses giant developer and reasoning raw_content fields while retaining summary text', () => {
  const hidden = 'SECRET_TRANSPORT_'.repeat(8000);
  const text = [
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'text', text: hidden }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', raw_content: hidden, summary_text: ['safe ', 'summary'] } } }),
    '',
  ].join('\n');
  const fx = fixture(text);
  try {
    const units = Array.from({ length: Math.ceil(fx.bytes / 4096) }, (_, blockIndex) =>
      readRawHistoryBlock(fx.fd, { blockIndex, snapshotEnd: fx.bytes, blockBytes: 4096 }).units).flat();
    assert.equal(units.map(unit => unit.text).join(''), 'safe summary');
    assert.equal(units.some(unit => unit.text.includes('SECRET_TRANSPORT_')), false);
  } finally { fx.close(); }
});

test('cancels a cold scan and keeps the bounded descriptor cache within its caps', () => {
  const output = 'x'.repeat(200_000);
  const fx = fixture(`${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } })}\n`);
  try {
    assert.throws(() => projectCodexSpan(fx.fd, { start: 0, end: 1024, snapshotEnd: fx.bytes, shouldCancel: () => true }),
      error => error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    for (let n = 0; n < 40; n += 1) projectCodexSpan(fx.fd, { start: 0, end: 1024, snapshotEnd: fx.bytes });
    const stats = _internal.cacheStats();
    assert.ok(stats.entries <= stats.entryCap);
    assert.ok(stats.bytes <= stats.byteCap);
  } finally { fx.close(); }
});

test('rejects malformed JSON envelopes without falling back to raw transport text', () => {
  const malformed = [
    '{"type" "response_item"}',
    '{"type":"response_item" "payload":{}}',
    '{"type":"response_item",}',
    '{"type":"response_item"',
    '{"type":wat}',
    '{"ty\\u0070e":"response_item","type":"event_msg"}',
    '{"type":"response_item","payload":{"role":"user","r\\u006fle":"assistant"}}',
  ];
  for (const record of malformed) {
    const fx = fixture(`${record}\n`);
    try {
      const result = projectCodexSpan(fx.fd, { start: 0, end: fx.bytes, snapshotEnd: fx.bytes });
      assert.equal(result.malformed, true, record);
      assert.equal(result.raw, undefined, record);
      assert.deepEqual(result.units, [], record);
    } finally { fx.close(); }
  }
});

test('accepts escaped JSON keys when they are unique', () => {
  const record = '{"ty\\u0070e":"response_item","payload":{"ty\\u0070e":"function_call_output","output":"visible"}}\n';
  const fx = fixture(record);
  try {
    const result = projectCodexSpan(fx.fd, { start: 0, end: fx.bytes, snapshotEnd: fx.bytes });
    assert.deepEqual(result.units.map(unit => unit.text), ['visible']);
  } finally { fx.close(); }
});

test('decodes a real escaped surrogate pair as one token owned by its first byte', () => {
  const record = '{"type":"response_item","payload":{"type":"function_call_output","output":"a\\uD83D\\uDE42b"}}\n';
  const fx = fixture(record);
  try {
    const result = projectCodexSpan(fx.fd, { start: 0, end: fx.bytes, snapshotEnd: fx.bytes });
    assert.deepEqual(result.units.map(unit => unit.text), ['a🙂b']);
  } finally { fx.close(); }
});

test('uses a bounded lexical checkpoint for adjacent spans of a multi-megabyte escaped output', () => {
  const output = ('\\\\\\\\\\\"snow🙂\\n').repeat(90_000);
  const fx = fixture(`${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } })}\n`);
  let bytes = 0;
  const fileOps = { ...fs, readSync(fd, buffer, offset, length, position) {
    const count = fs.readSync(fd, buffer, offset, length, position); bytes += count; return count;
  } };
  try {
    const first = projectCodexSpan(fx.fd, { start: 0, end: 4096, snapshotEnd: fx.bytes, fileOps });
    const cold = bytes; bytes = 0;
    const second = projectCodexSpan(fx.fd, { start: 4096, end: 8192, snapshotEnd: fx.bytes, fileOps });
    assert.ok(first.units.length + second.units.length > 0);
    assert.ok(cold > 1_000_000, `cold=${cold}`);
    const stats = _internal.cacheStats();
    assert.ok(bytes < 32 * 1024, `warm=${bytes} stats=${JSON.stringify(stats)}`);
    assert.ok(stats.checkpoints <= stats.checkpointCap);
  } finally { fx.close(); }
});

test('invalidates cached record bounds when the file identity changes and disables cache without fstat', () => {
  const output = 'x'.repeat(100_000);
  const fx = fixture(`${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } })}\n`);
  let bytes = 0; let version = 0;
  const fileOps = { ...fs, readSync(fd, buffer, offset, length, position) { const count = fs.readSync(fd, buffer, offset, length, position); bytes += count; return count; }, fstatSync(fd) { const stat = fs.fstatSync(fd); return { ...stat, mtimeMs: stat.mtimeMs + version, ctimeMs: stat.ctimeMs + version }; } };
  try {
    projectCodexSpan(fx.fd, { start: 0, end: 4096, snapshotEnd: fx.bytes, fileOps });
    bytes = 0; version += 1;
    projectCodexSpan(fx.fd, { start: 4096, end: 8192, snapshotEnd: fx.bytes, fileOps });
    assert.ok(bytes > 100_000, `identity-change bytes=${bytes}`);
    bytes = 0;
    const noStat = { readSync: fileOps.readSync };
    projectCodexSpan(fx.fd, { start: 0, end: 4096, snapshotEnd: fx.bytes, fileOps: noStat });
    bytes = 0;
    projectCodexSpan(fx.fd, { start: 4096, end: 8192, snapshotEnd: fx.bytes, fileOps: noStat });
    assert.ok(bytes > 100_000, `no-fstat bytes=${bytes}`);
  } finally { fx.close(); }
});

test('cancels while scanning a large selected field', () => {
  const fx = fixture(`${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(200_000) } })}\n`);
  let polls = 0;
  try {
    assert.throws(() => projectCodexSpan(fx.fd, { start: 0, end: 4096, snapshotEnd: fx.bytes, shouldCancel: () => ++polls > 20 }),
      error => error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
  } finally { fx.close(); }
});

test('projects approved legacy event messages and exactly one command output alias', () => {
  const entries = [
    { type: 'event_msg', payload: { type: 'user_message', message: 'legacy user prompt' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: { content: [{ type: 'text', text: 'legacy answer' }] } } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'legacy completion' } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['echo', 'ok'], formatted_output: 'preferred', aggregated_output: 'duplicate', stdout: 'duplicate', stderr: 'duplicate' } } },
  ];
  const text = entries.map(entry => {
    const fx = fixture(`${JSON.stringify(entry)}\n`);
    try { return projectCodexSpan(fx.fd, { start: 0, end: fx.bytes, snapshotEnd: fx.bytes }).units.map(unit => unit.text).join('\n'); }
    finally { fx.close(); }
  }).join('\n');
  {
    assert.match(text, /legacy user prompt/);
    assert.match(text, /legacy answer/);
    assert.equal(text.includes('legacy completion'), false);
    assert.match(text, /preferred/);
    assert.equal(text.includes('duplicate'), false);
  }
});

test('suppresses every fragment of oversized injected user context but retains a human prompt', () => {
  const injected = `# AGENTS.md instructions\n${'environment context secret\n'.repeat(4000)}`;
  const records = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: injected }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Please summarize this file.' }] } },
  ];
  for (const [index, entry] of records.entries()) {
    const fx = fixture(`${JSON.stringify(entry)}\n`);
    try {
      const units = Array.from({ length: Math.ceil(fx.bytes / 4096) }, (_, blockIndex) =>
        projectCodexSpan(fx.fd, { start: blockIndex * 4096, end: Math.min(fx.bytes, (blockIndex + 1) * 4096), snapshotEnd: fx.bytes }).units).flat();
      const text = units.map(unit => unit.text).join('');
      if (index === 0) assert.equal(text, '');
      else assert.equal(text, 'Please summarize this file.');
    } finally { fx.close(); }
  }
});

test('projects a giant MCP arguments subtree exactly without outer transport and selects error.message', () => {
  const args = { query: '雪 "quoted"', nested: [{ value: ('🙂\\path').repeat(12_000) }] };
  const entry = { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', arguments: args, error: { message: 'selected MCP error', private: 'do-not-show' } } } };
  const raw = `${JSON.stringify(entry)}\n`; const expected = JSON.stringify(args); const fx = fixture(raw);
  try {
    const units = Array.from({ length: Math.ceil(fx.bytes / 4096) }, (_, blockIndex) =>
      projectCodexSpan(fx.fd, { start: blockIndex * 4096, end: Math.min(fx.bytes, (blockIndex + 1) * 4096), snapshotEnd: fx.bytes }).units).flat();
    const text = units.map(unit => unit.text).join('');
    assert.equal(text.includes(expected), true);
    assert.match(text, /selected MCP error/);
    assert.equal(text.includes('"payload"'), false);
    assert.equal(text.includes('do-not-show'), false);
  } finally { fx.close(); }
});

test('projects complete selected custom, reasoning, shell, and compacted fields beyond 32KiB', () => {
  const giant = `TAIL_${'x'.repeat(40_000)}`;
  const entries = [
    { type: 'response_item', payload: { type: 'custom_tool_call', input: giant } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: giant }] } },
    { type: 'response_item', payload: { type: 'local_shell_call', action: { command: ['echo', giant] } } },
    { type: 'compacted', payload: { message: giant } },
  ];
  for (const entry of entries) {
    const fx = fixture(`${JSON.stringify(entry)}\n`);
    try {
      const text = Array.from({ length: Math.ceil(fx.bytes / 4096) }, (_, blockIndex) => projectCodexSpan(fx.fd, { start: blockIndex * 4096, end: Math.min(fx.bytes, (blockIndex + 1) * 4096), snapshotEnd: fx.bytes }).units).flat().map(unit => unit.text).join('');
      assert.match(text, /TAIL_x{100}/);
      assert.equal(text.includes('"payload"'), false);
    } finally { fx.close(); }
  }
});

test('cold deep seek skips a multi-megabyte prefix without per-token allocations', () => {
  const output = 'x'.repeat(4 * 1024 * 1024);
  const fx = fixture(`${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } })}\n`);
  const originalAlloc = Buffer.alloc; let smallAllocations = 0;
  Buffer.alloc = function counted(size, ...rest) { if (size <= 12) smallAllocations += 1; return originalAlloc.call(Buffer, size, ...rest); };
  try {
    const start = 3 * 1024 * 1024; const end = start + 4096;
    const result = projectCodexSpan(fx.fd, { start, end, snapshotEnd: fx.bytes });
    assert.equal(result.units.map(unit => unit.text).join(''), 'x'.repeat(4096));
    assert.ok(smallAllocations <= 9000, `small Buffer.alloc calls=${smallAllocations}`);
  } finally { Buffer.alloc = originalAlloc; fx.close(); }
});

test('projects bounded nested typed transport with plain siblings and without task completion aliases', () => {
  // SHRINK_CORPUS: 5,000 is the smallest repeat count that still spans 2
  // logical 4096-byte blocks (record bytes 5,543); the assertion below only ever needs
  // 100 x's, so 70,000 (3 blocks) was far larger than the cross-block path requires.
  const readable = `READABLE_TYPED_OUTPUT_${'x'.repeat(5_000)}`;
  const transport = JSON.stringify([
    { type: 'input_text', text: 'Script completed successfully.' },
    { type: 'input_text', text: JSON.stringify({ chunk_id: 'fixture', wall_time_seconds: 0.1, exit_code: 0, output: readable }) },
  ]);
  const entries = [
    { type: 'response_item', payload: { type: 'function_call_output', output: JSON.stringify([{ type: 'input_text', text: transport }]) } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'duplicate final answer' } },
  ];
  const fx = fixture(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  try {
    const units = Array.from({ length: Math.ceil(fx.bytes / 4096) }, (_, blockIndex) =>
      readRawHistoryBlock(fx.fd, { blockIndex, snapshotEnd: fx.bytes, blockBytes: 4096 }).units).flat();
    const shown = units.map(unit => unit.text).join('');
    assert.equal(shown.includes('Script completed successfully.'), true, 'plain typed-array sibling is content, not an envelope');
    assert.match(shown, /READABLE_TYPED_OUTPUT_x{100}/);
    assert.equal(shown.includes('chunk_id'), false, 'bridge envelope remains absent');
    assert.equal(shown.includes('duplicate final answer'), false);
    assert.equal(units.some(unit => unit.text.includes('"payload"')), false);
  } finally { fx.close(); }
});

test('spools a one-megabyte nested typed envelope without materializing its final text', () => {
  const readable = `FINAL_MARKER_${'雪🙂'.repeat(180_000)}`;
  const typed = JSON.stringify([{ type: 'input_text', text: JSON.stringify({ chunk_id: 'fixture', wall_time_seconds: 0.1, exit_code: 0, output: readable }) }]);
  const fx = fixture(JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: typed } }));
  try {
    const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs);
    const reader = new _internal.Reader(fx.fd, 0, fx.bytes, fs);
    const field = index.fields.find(candidate => candidate.path === 'payload.output');
    const result = normalizeTypedTransportFile({ reader, field, fileOps: fs });
    try {
      assert.equal(result.recognized, true);
      assert.ok(result.bytes > 1_000_000);
      const output = fs.readFileSync(result.file, 'utf8');
      assert.equal(output, readable);
    } finally { result.cleanup?.(); }
  } finally { fx.close(); }
});

test('exposes recognized large output as bounded normalized-byte reads', () => {
  const output = `SOURCE_MARKER_${'雪🙂'.repeat(90_000)}`;
  const typed = JSON.stringify([{ type: 'input_text', text: JSON.stringify({ chunk_id: 'id', wall_time_seconds: 1, exit_code: 0, output }) }]);
  const fx = fixture(JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: typed } }));
  try {
    const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs); const reader = new _internal.Reader(fx.fd, 0, fx.bytes, fs);
    const field = index.fields.find(candidate => candidate.path === 'payload.output'); const source = getNormalizedToolSource({ reader, field, sourceId: 'fixture' });
    try {
      const chunks = []; for (let at = 0; at < source.bytes;) { const part = source.read(at, 8192); chunks.push(part.buffer); at = part.end; }
      assert.equal(Buffer.concat(chunks).toString('utf8'), output);
      assert.equal(source.sourceFieldStart, field.start);
    } finally { source.release(); }
  } finally { fx.close(); }
});

test('typed transport spool cancels without retaining owned files and release is idempotent', () => {
  // Observe ONLY this process's spool dirs by spying on the shared `fs.mkdtempSync` the
  // spool module uses -- never by scanning os.tmpdir(): other worktrees' gates spool
  // ctm-typed-transport-* dirs into the same shared tmpdir concurrently, which made the
  // old "no new dirs appeared" scan fail 3x in 14 days under load (flaky-ledger).
  const created = [];
  const realMkdtempSync = fs.mkdtempSync;
  fs.mkdtempSync = function spiedMkdtempSync(prefix, ...rest) {
    const dir = realMkdtempSync.call(fs, prefix, ...rest);
    if (String(prefix).includes('ctm-typed-transport-')) created.push(dir);
    return dir;
  };
  const typed = JSON.stringify([{ type: 'input_text', text: JSON.stringify({ chunk_id: 'id', wall_time_seconds: 1, exit_code: 0, output: 'x'.repeat(100_000) }) }]);
  const fx = fixture(JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: typed } }));
  try {
    const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs); const reader = new _internal.Reader(fx.fd, 0, fx.bytes, fs);
    const field = index.fields.find(candidate => candidate.path === 'payload.output');
    assert.throws(() => normalizeTypedTransportFile({ reader, field, shouldCancel: () => true }), error => error.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    // Only our own effect is asserted: whatever spool dir THIS cancelled call minted must
    // be gone again (a cancel never leaves a spool dir behind).
    const leftBehind = created.filter(dir => fs.existsSync(dir));
    assert.deepEqual(leftBehind, [], `cancelled spool left its dirs behind: ${leftBehind.join(', ')}`);
    const source = getNormalizedToolSource({ reader, field, sourceId: 'lease' });
    source.release(); source.release();
    const stats = spoolInternal.cacheStats();
    assert.ok(stats.entries <= stats.entryCap && stats.bytes <= stats.byteCap);
  } finally { fs.mkdtempSync = realMkdtempSync; fx.close(); }
});

test('typed transport preserves arbitrary JSON and fences same-id replacement sources', () => {
  const arbitrary = JSON.stringify({ output: 'literal', chunk_id: 'not-a-bridge' });
  const make = output => JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: JSON.stringify([{ type: 'input_text', text: JSON.stringify({ chunk_id: 'id', wall_time_seconds: 1, exit_code: 0, output }) }]) } });
  const first = fixture(make('first')); const second = fixture(make('second'));
  try {
    const firstIndex = _internal.scanRecord(first.fd, 0, first.bytes, fs); const firstReader = new _internal.Reader(first.fd, 0, first.bytes, fs); const firstField = firstIndex.fields.find(field => field.path === 'payload.output');
    const secondIndex = _internal.scanRecord(second.fd, 0, second.bytes, fs); const secondReader = new _internal.Reader(second.fd, 0, second.bytes, fs); const secondField = secondIndex.fields.find(field => field.path === 'payload.output');
    const a = getNormalizedToolSource({ reader: firstReader, field: firstField, sourceId: 'same' }); const b = getNormalizedToolSource({ reader: secondReader, field: secondField, sourceId: 'same' });
    try { assert.equal(a.read(0, 64).buffer.toString(), 'first'); assert.equal(b.read(0, 64).buffer.toString(), 'second'); }
    finally { a.release(); b.release(); }
    const plain = fixture(JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: arbitrary } }));
    try { const i = _internal.scanRecord(plain.fd, 0, plain.bytes, fs); const r = new _internal.Reader(plain.fd, 0, plain.bytes, fs); assert.equal(getNormalizedToolSource({ reader: r, field: i.fields.find(field => field.path === 'payload.output'), retainLiteral: false }), null); }
    finally { plain.close(); }
  } finally { first.close(); second.close(); }
});

test('leases unrecognized large plaintext and JSON output without dropping literal bytes', () => {
  for (const output of [`PLAIN_${'x'.repeat(1_100_000)}`, JSON.stringify({ output: 'literal', nested: ['arbitrary', 7] })]) {
    const fx = fixture(JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } }));
    try {
      const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs); const reader = new _internal.Reader(fx.fd, 0, fx.bytes, fs); const field = index.fields.find(item => item.path === 'payload.output');
      const source = getNormalizedToolSource({ reader, field, sourceId: `literal-${Buffer.byteLength(output)}` });
      try { const chunks = []; for (let at = 0; at < source.bytes;) { const part = source.read(at, 8192); chunks.push(part.buffer); at = part.end; } assert.equal(Buffer.concat(chunks).toString('utf8'), output); }
      finally { source.release(); }
    } finally { fx.close(); }
  }
});

test('rejects typed arrays with extra members and disposes only owned cached sources', () => {
  const output = JSON.stringify([{ type: 'input_text', text: 'visible' }, 'extra']);
  const fx = fixture(JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } }));
  try {
    const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs); const reader = new _internal.Reader(fx.fd, 0, fx.bytes, fs); const field = index.fields.find(item => item.path === 'payload.output');
    const source = getNormalizedToolSource({ reader, field, sourceId: 'extra-array' });
    try { assert.equal(source.read(0, 4096).buffer.toString('utf8'), output); } finally { source.release(); }
    disposeNormalizedToolSources(); assert.equal(spoolInternal.cacheStats().entries, 0);
  } finally { fx.close(); }
});

test('in the items lane an oversized response_item, user_message or agent_message selects nothing; the legacy lane still projects them', () => {
  const big = 'x'.repeat(40_000);
  for (const entry of [
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: big }] } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: big } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'a prompt ' + big } },
    { type: 'event_msg', payload: { type: 'agent_message', message: big } },
  ]) {
    const fx = fixture(JSON.stringify(entry) + '\n');
    try {
      const span = { start: 0, end: 4096, snapshotEnd: fx.bytes };
      assert.ok(projectCodexSpan(fx.fd, span).units.length > 0, `legacy projects ${entry.type}/${entry.payload.type}`);
      assert.deepEqual(projectCodexSpan(fx.fd, { ...span, lane: 'items' }).units, []);
      assert.deepEqual(projectCodexSpan(fx.fd, { ...span, lane: 'items', fold: true }).units, []);
    } finally { fx.close(); }
  }
  const item = { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'output_text', text: big }] } } };
  const fx = fixture(JSON.stringify(item) + '\n');
  try {
    const span = { start: 0, end: 4096, snapshotEnd: fx.bytes };
    assert.deepEqual(projectCodexSpan(fx.fd, { ...span, lane: 'items' }).units, projectCodexSpan(fx.fd, span).units);
  } finally { fx.close(); }
});

// ---- the index of an oversized record admits only the paths selected() can read ----
test('the index of an oversized hidden record stores no field outside the admitted table, however many fields it has', () => {
  const hidden = Array.from({ length: 10_000 }, (_, i) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `h${i}` }] }));
  const keyed = Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`k${i}`, i]));
  // The discriminators come AFTER the large fields: the rule cannot depend on the record type.
  const fx = fixture(JSON.stringify({ payload: { replacement_history: hidden, extra: keyed, message: 'KEEP', type: 'compacted' }, type: 'compacted', other: [1, 2, 3] }) + '\n');
  try {
    const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs, undefined, _internal.admission);
    assert.deepEqual(index.fields.map(field => field.path).sort(), ['payload.message', 'payload.type', 'type']);
    assert.ok(index.bytes < 1024, 'nothing hidden is counted');
    const fields = _internal.projectRecordFields(fx.fd, { recordStart: 0, recordEnd: fx.bytes });
    assert.equal(fields.length, 1, 'the compacted message is still selected');
    // Without the admission rule (the typed-transport spool's indexing of decoded output) every field is stored.
    assert.throws(() => _internal.scanRecord(fx.fd, 0, fx.bytes, fs), error => error.code === 'CTM_CODEX_METADATA_LIMIT');
    for (const [path, store, descend] of [['payload.item.output', true, true], ['payload.item.output.7.type', true, false], ['payload.item.output.7.x.y', false, false],
      ['payload.replacement_history', false, false], ['payload.item', false, true], ['payload.item.arguments', true, false], ['payload.item.arguments.k', false, false]]) {
      assert.deepEqual(_internal.admission(path.split('.')), { store, descend }, path);
    }
  } finally { fx.close(); }
});

test('projectCodexSpan keeps throwing for an unreadable record; with absorb the owning span lists it once and later spans say nothing', () => {
  const big = { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', output: Array.from({ length: 3000 }, () => ({ type: 'input_text', text: 'x' })) } } };
  const fx = fixture(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'before' } }) + '\n' + JSON.stringify(big) + '\n');
  try {
    const first = fx.bytes - Buffer.byteLength(JSON.stringify(big) + '\n');
    const span = { start: first, end: first + 4096, snapshotEnd: fx.bytes };
    assert.throws(() => projectCodexSpan(fx.fd, span), error => error.code === 'CTM_CODEX_METADATA_LIMIT');
    const owner = projectCodexSpan(fx.fd, { ...span, absorb: true });
    assert.deepEqual(owner.unreadable, [{ recordStart: first, recordEnd: fx.bytes }]);
    assert.deepEqual(owner.units, []);
    const later = projectCodexSpan(fx.fd, { start: first + 4096, end: first + 8192, snapshotEnd: fx.bytes, absorb: true });
    assert.equal(later.unreadable, undefined);
    assert.deepEqual(later.units, []);
  } finally { fx.close(); }
});

test('an oversized AgentMessage with Text parts is selected in the items lane (full text, every span once) and not in the legacy lane', () => {
  const text = 'word '.repeat(20_000);
  const item = { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'a', phase: 'final_answer', content: [{ type: 'Text', text }] } } };
  const fx = fixture(JSON.stringify(item) + '\n');
  try {
    const spans = [];
    for (let start = 0; start < fx.bytes; start += 32_768) spans.push({ start, end: Math.min(fx.bytes, start + 32_768), snapshotEnd: fx.bytes });
    for (const fold of [false, true]) {
      const items = spans.flatMap(span => projectCodexSpan(fx.fd, { ...span, lane: 'items', fold }).units);
      assert.equal(items.map(unit => unit.text).join(''), text);
      assert.ok(items.every(unit => unit.role === 'assistant'));
      assert.deepEqual(spans.flatMap(span => projectCodexSpan(fx.fd, { ...span, fold }).units), [], 'legacy: Text is not a text type');
    }
  } finally { fx.close(); }
});

test('an oversized items-lane McpToolCall selects its result text blocks and error message, nothing of its arguments or other fields', () => {
  const big = 'r'.repeat(40_000);
  const item = { type: 'McpToolCall', server: 's', tool: 't', status: 'failed', arguments: { blob: 'a'.repeat(1000) },
    result: { content: [{ type: 'text', text: big }, { type: 'image', data: 'i'.repeat(100) }], structuredContent: { deep: [1, 2, 3] } }, error: { message: 'bad' } };
  const fx = fixture(JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item } }) + '\n');
  try {
    const span = { start: 0, end: 32_768, snapshotEnd: fx.bytes, lane: 'items' };
    const first = projectCodexSpan(fx.fd, span).units;
    assert.equal(first.length, 1);
    assert.equal(first[0].text, big.slice(0, first[0].text.length));
    assert.ok(first.every(unit => !/aaaa|iiii/.test(unit.text)));
    const rest = projectCodexSpan(fx.fd, { ...span, start: 32_768, end: fx.bytes }).units;
    assert.equal(first.concat(rest).map(unit => unit.text).filter(text => text !== 'bad').join(''), big);
    assert.ok(first.concat(rest).some(unit => unit.text === 'bad'), 'the error message is selected');
    // one cell, owned by the span holding the first byte of the failure message the cell draws
    const cell = [span, { ...span, start: 32_768, end: fx.bytes }].flatMap(each => projectCodexSpan(fx.fd, { ...each, fold: true }).units);
    assert.equal(cell.length, 1);
    assert.deepEqual([cell[0].metadata.kind, cell[0].metadata.failed, cell[0].metadata.fromError, cell[0].metadata.output], ['mcp', true, true, 'bad\n']);
  } finally { fx.close(); }
});

// ---- an oversized FileChange is indexed down to the fields its preview reads ----
test('the index of an oversized FileChange stores the keys of changes and only the fields of each file the preview reads (dots and tildes in a key escaped)', () => {
  const content = 'row\n'.repeat(20_000);
  const record = { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: { type: 'FileChange', id: 'f', status: 'completed', stdout: 'o'.repeat(50),
    changes: { '/w/a.b.txt': { type: 'add', content, mode: 33188, extra: { deep: [1, 2, 3] } }, '/w/c~d.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n', move_path: '/w/e.txt', hunks: [1] } } } } };
  const fx = fixture(JSON.stringify(record) + '\n');
  try {
    const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs, undefined, _internal.admission);
    assert.deepEqual(index.fields.map(field => field.path).sort(), [
      'payload.item.changes', 'payload.item.changes./w/a~1b~1txt', 'payload.item.changes./w/a~1b~1txt.content', 'payload.item.changes./w/a~1b~1txt.type',
      'payload.item.changes./w/c~0d~1txt', 'payload.item.changes./w/c~0d~1txt.move_path', 'payload.item.changes./w/c~0d~1txt.type', 'payload.item.changes./w/c~0d~1txt.unified_diff',
      'payload.item.status', 'payload.item.stdout', 'payload.item.type', 'payload.type', 'type', // stdout: already admitted for a CommandExecution
    ].sort());
    const span = projectCodexSpan(fx.fd, { start: 0, end: 32_768, snapshotEnd: fx.bytes, fold: true, lane: 'items' });
    assert.equal(span.units.length, 1);
    assert.deepEqual(span.units[0].metadata.files.map(file => [file.path, file.kind, file.added, file.removed, file.movePath]),
      [['/w/a.b.txt', 'add', 20_000, 0, undefined], ['/w/c~d.txt', 'update', 1, 1, '/w/e.txt']]);
    assert.deepEqual(span.units[0].metadata.files[0].entries, [1, 2, 3].map(ln => ({ ln, sign: '+', text: 'row' })));
    // the other spans of the record hold no cell
    assert.deepEqual(projectCodexSpan(fx.fd, { start: 32_768, end: Math.min(fx.bytes, 65_536), snapshotEnd: fx.bytes, fold: true, lane: 'items' }).units, []);
    // the legacy lane, and a read that does not render, draw nothing for it
    assert.deepEqual(projectCodexSpan(fx.fd, { start: 0, end: 32_768, snapshotEnd: fx.bytes, fold: true }).units, []);
    assert.deepEqual(projectCodexSpan(fx.fd, { start: 0, end: 32_768, snapshotEnd: fx.bytes, lane: 'items' }).units, []);
  } finally { fx.close(); }
});

test('the index of an oversized task_complete stores its time and duration; the first record\'s header carries its cwd', () => {
  const done = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', last_agent_message: 'm'.repeat(40_000), completed_at: 1_705_304_280, duration_ms: 61_500, time_to_first_token_ms: 4 } };
  const fx = fixture(JSON.stringify(done) + '\n');
  try {
    const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs, undefined, _internal.admission);
    assert.deepEqual(index.fields.map(field => field.path).sort(), ['payload.completed_at', 'payload.duration_ms', 'payload.type', 'type']);
    const [cell] = projectCodexSpan(fx.fd, { start: 0, end: 32_768, snapshotEnd: fx.bytes, fold: true, lane: 'items' }).units;
    assert.deepEqual([cell.metadata.kind, cell.metadata.completedAt, cell.metadata.durationMs], ['turn_separator', 1_705_304_280, 61_500]);
  } finally { fx.close(); }
  const meta = fixture(JSON.stringify({ type: 'session_meta', payload: { instructions: 'i'.repeat(50_000), cwd: '/w/p', history_mode: 'paginated' } }) + '\n');
  try { assert.deepEqual(firstRecordHeader(meta.fd, { from: 32_768, snapshotEnd: meta.bytes }), { type: 'session_meta', historyMode: 'paginated', cwd: '/w/p' }); } finally { meta.close(); }
});

test('the index of an oversized turn_aborted and error task_complete stores the reason and the error message only', () => {
  const aborted = { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't', reason: 'interrupted', padding: 'p'.repeat(40_000) } };
  const failed = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', last_agent_message: null, error: { message: 'boom', codex_error_info: { kind: 'other' } }, padding: 'p'.repeat(40_000) } };
  for (const [record, paths, kind] of [[aborted, ['payload.reason', 'payload.type', 'type'], 'turn_notice'], [failed, ['payload.error.message', 'payload.type', 'type'], 'turn_notice']]) {
    const fx = fixture(JSON.stringify(record) + '\n');
    try {
      const index = _internal.scanRecord(fx.fd, 0, fx.bytes, fs, undefined, _internal.admission);
      assert.deepEqual(index.fields.map(field => field.path).sort(), paths);
      const [cell] = projectCodexSpan(fx.fd, { start: 0, end: 32_768, snapshotEnd: fx.bytes, fold: true, lane: 'items' }).units;
      assert.equal(cell.metadata.kind, kind);
      assert.equal(cell.metadata.error, record === failed ? 'boom' : undefined);
    } finally { fx.close(); }
  }
});

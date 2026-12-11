'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { _internal } = require('../lib/raw-codex-semantic-projection');
const { getNormalizedToolSource, disposeNormalizedToolSources } = require('../workers/history/codex-typed-transport-spool');
const { normalizeVisibleToolOutput } = require('../lib/codex-visible-tool-output');

test('spooled output preserves unrecognized JSON and typed blocks with extra fields', () => {
  for (const value of ['{incomplete JSON', JSON.stringify([{type:'input_text',text:'visible',extra:'keep me'}])]) {
    withFixture(JSON.stringify(value), file => {
      const fd = fs.openSync(file, 'r');
      let source;
      try {
        const size = fs.fstatSync(fd).size;
        source = getNormalizedToolSource({reader:new _internal.Reader(fd,0,size,fs),field:{start:1,end:size-1},sourceId:file});
        assert.equal(source.read(0,65536).buffer.toString(), normalizeVisibleToolOutput(value).text);
      } finally { source?.release(); fs.closeSync(fd); disposeNormalizedToolSources(); }
    });
  }
});

test('typed transport preserves plain siblings beside a recognized bridge in order', () => {
  const bridge = JSON.stringify({ chunk_id: 'fixture', wall_time_seconds: 1, exit_code: 0, output: 'BRIDGE_OUTPUT' });
  const value = JSON.stringify([{ type: 'input_text', text: bridge }, { type: 'input_text', text: 'PLAIN_SIBLING' }]);
  assert.equal(normalizeVisibleToolOutput(value).text, 'BRIDGE_OUTPUT\nPLAIN_SIBLING');
  withFixture(JSON.stringify(value), file => {
    const fd = fs.openSync(file, 'r'); let source;
    try { const size = fs.fstatSync(fd).size; source = getNormalizedToolSource({ reader: new _internal.Reader(fd, 0, size, fs), field: { start: 1, end: size - 1 }, sourceId: file }); assert.equal(source.read(0, 65536).buffer.toString(), 'BRIDGE_OUTPUT\nPLAIN_SIBLING'); }
    finally { source?.release(); fs.closeSync(fd); disposeNormalizedToolSources(); }
  });
});

test('bridge output preserves header-like literal content', () => {
  const output = 'Chunk ID: literal\nExit code: 9\nBODY'; const value = JSON.stringify({ chunk_id: 'fixture', wall_time_seconds: 1, exit_code: 0, output });
  assert.equal(normalizeVisibleToolOutput(value).text, output);
});

test('strict bridge accepts documented completed and running result metadata only', () => {
  const completed = { chunk_id: 'completed', wall_time_seconds: 1, exit_code: 0, original_token_count: 42, output: 'COMPLETE' };
  const running = { chunk_id: 'running', wall_time_seconds: 1, session_id: 7, output: 'RUNNING' };
  const extra = { ...completed, unexpected: true };
  assert.equal(normalizeVisibleToolOutput(JSON.stringify(completed)).text, 'COMPLETE');
  assert.equal(normalizeVisibleToolOutput(JSON.stringify(running)).text, 'RUNNING');
  assert.equal(normalizeVisibleToolOutput(JSON.stringify(extra)).text, JSON.stringify(extra), 'arbitrary JSON is never unwrapped');
  const invalid = [{ ...completed, original_token_count: {} }, { ...running, exit_code: {} }, { ...completed, session_id: null }];
  for (const [value, expected] of [[completed, 'COMPLETE'], [running, 'RUNNING'], [{ ...running, exit_code: null }, 'RUNNING'], [extra, JSON.stringify(extra)], ...invalid.map(value => [value, JSON.stringify(value)])]) {
    assert.equal(normalizeVisibleToolOutput(JSON.stringify(value)).text, expected);
    withFixture(JSON.stringify(JSON.stringify(value)), file => {
      const fd = fs.openSync(file, 'r'); let source;
      try { const size = fs.fstatSync(fd).size; source = getNormalizedToolSource({ reader: new _internal.Reader(fd, 0, size, fs), field: { start: 1, end: size - 1 }, sourceId: `${file}-${expected}` }); assert.equal(source.read(0, 65536).buffer.toString(), expected); }
      finally { source?.release(); fs.closeSync(fd); disposeNormalizedToolSources(); }
    });
  }
});

function withFixture(text, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-typed-transport-test-'));
  const file = path.join(dir, 'source.json');
  fs.writeFileSync(file, text, 'utf8');
  try { return run(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('typed transport stream decodes escaped unicode at every source-token seam', () => {
  // The 8KiB seam lands repeatedly inside the JSON representation, including
  // between the two escapes that represent a surrogate pair.
  const expected = '😀é\\n';
  const encoded = JSON.stringify(expected.repeat(4097)).slice(1, -1).replace(/😀/g, '\\ud83d\\ude00').replace(/é/g, '\\u00e9');
  withFixture(encoded, file => {
    const fd = fs.openSync(file, 'r');
    try {
      const reader = new _internal.Reader(fd, 0, Buffer.byteLength(encoded), fs);
      const field = { start: 0, end: Buffer.byteLength(encoded) };
      let offset = field.start; let actual = '';
      while (offset < field.end) {
        const chunk = _internal.decodeStringChunk(reader, field, offset, 8192);
        assert.ok(chunk.nextSourceOffset > offset);
        actual += chunk.text;
        offset = chunk.nextSourceOffset;
      }
      assert.equal(actual, expected.repeat(4097));
    } finally { fs.closeSync(fd); }
  });
});

test('normalized tool source retains large derived files for sequential leases', () => {
  const payload = 'x'.repeat(20 * 1024 * 1024);
  const wire = JSON.stringify([{ type: 'input_text', text: payload }]);
  withFixture(JSON.stringify(wire), file => {
    const fd = fs.openSync(file, 'r');
    try {
      const reader = new _internal.Reader(fd, 0, fs.statSync(file).size, fs);
      const field = { start: 1, end: fs.statSync(file).size - 1 };
      const first = getNormalizedToolSource({ reader, field, sourceId: 'fixture' });
      const firstFile = first.file;
      assert.equal(first.read(0, 64).buffer.toString('utf8'), payload.slice(0, 64));
      first.release();
      const second = getNormalizedToolSource({ reader, field, sourceId: 'fixture' });
      assert.equal(second.file, firstFile);
      second.release();
    } finally { fs.closeSync(fd); disposeNormalizedToolSources(); }
  });
});

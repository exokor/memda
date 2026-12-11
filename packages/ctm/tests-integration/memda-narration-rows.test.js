'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const historyModule = require('../lib/memda-ctm-history');

function withJournal(rows, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-narration-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  try { return run(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function fixtureRows() {
  return [
    { type: 'user', uuid: 'u1', timestamp: '2026-08-03T01:00:00Z', content: 'do the work' },
    { type: 'memda_part', partType: 'text', uuid: 'n1a', parentUuid: 'u1', timestamp: '2026-08-03T01:00:01Z', data: { messageId: 'msg-a', text: 'First ' } },
    { type: 'memda_part', partType: 'text', uuid: 'n1b', parentUuid: 'u1', timestamp: '2026-08-03T01:00:02Z', data: { messageId: 'msg-a', text: 'narration.' } },
    { type: 'tool_call', id: 'tool-1', tool: 'read_file', timestamp: '2026-08-03T01:00:03Z' },
    { type: 'tool_result', id: 'tool-1', tool: 'read_file', result: 'ok', timestamp: '2026-08-03T01:00:04Z' },
    { type: 'memda_part', partType: 'text', uuid: 'n2', parentUuid: 'u1', timestamp: '2026-08-03T01:00:05Z', data: { messageId: 'msg-b', text: 'Second narration.' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-08-03T01:00:06Z', content: 'Final answer.' },
  ];
}

test('every completed narration message becomes one ordered durable partial row', () => {
  withJournal(fixtureRows(), (file) => {
    const rows = historyModule.readMemdaCtmHistory(file);
    const notes = rows.filter((row) => row.metadata?.source === 'memda-text-part');
    assert.deepEqual(notes.map((row) => row.content), ['First narration.', 'Second narration.']);
    assert.ok(notes.every((row) => row.metadata.partial === true));
    assert.equal(notes[0].metadata.boundary, 'step');
    assert.equal(notes[1].metadata.boundary, 'assistant-final');
    assert.ok(rows.indexOf(notes[0]) < rows.findIndex((row) => row.liveActivity), 'preamble precedes its tool activity');
    assert.equal(rows.filter((row) => row.role === 'assistant' && row.content === 'Final answer.').length, 1);
  });
});

test('only trailing narration equal to the final answer is deduplicated', () => {
  const base = [
    { type: 'user', uuid: 'u1', content: 'go', timestamp: '2026-08-03T01:00:00Z' },
    { type: 'memda_part', partType: 'text', uuid: 'n1', parentUuid: 'u1', data: { messageId: 'm1', text: 'Same text.' } },
    { type: 'tool_call', id: 't1', tool: 'read_file' },
    { type: 'tool_result', id: 't1', tool: 'read_file', result: 'ok' },
  ];
  withJournal([...base,
    { type: 'memda_part', partType: 'text', uuid: 'n2', parentUuid: 'u1', data: { messageId: 'm2', text: 'Different note.' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: 'Same text.' },
  ], (file) => {
    const rows = historyModule.readMemdaCtmHistory(file);
    assert.equal(rows.filter((row) => row.content === 'Same text.').length, 2, 'earlier equal narration survives');
  });
  withJournal([...base,
    { type: 'memda_part', partType: 'text', uuid: 'n2', parentUuid: 'u1', data: { messageId: 'm2', text: 'Same text.' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: 'Same text.' },
  ], (file) => {
    const rows = historyModule.readMemdaCtmHistory(file);
    assert.equal(rows.filter((row) => row.content === 'Same text.').length, 2, 'only the trailing copy is removed');
    assert.equal(rows.filter((row) => row.metadata?.source === 'memda-text-part').length, 1);
  });
});

test('narration-only turns remain visible and the kill switch preserves legacy projection', () => {
  const rows = [
    { type: 'user', uuid: 'u1', content: 'go' },
    { type: 'memda_part', partType: 'text', uuid: 'n1', parentUuid: 'u1', data: { messageId: 'm1', text: 'Narration only.' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: '' },
  ];
  withJournal(rows, (file) => {
    assert.ok(historyModule.readMemdaCtmHistory(file).some((row) => row.content === 'Narration only.'));
    const script = `const h=require(${JSON.stringify(path.join(__dirname, '../lib/memda-ctm-history'))});process.stdout.write(JSON.stringify(h.readMemdaCtmHistory(process.argv[1])))`;
    const child = spawnSync(process.execPath, ['-e', script, file], {
      env: { ...process.env, CTM_MEMDA_NARRATION_ROWS: '0' }, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const legacy = JSON.parse(child.stdout);
    assert.equal(legacy.some((row) => row.metadata?.source === 'memda-text-part'), false);
  });
});

test('large incremental fold stays resumable and finishing does not mutate fold state', () => {
  const { _newMemdaParseStateForTest, _memdaFoldLineForTest, _memdaFinishHistoryForTest } = historyModule;
  assert.equal(typeof _newMemdaParseStateForTest, 'function');
  const state = _newMemdaParseStateForTest();
  _memdaFoldLineForTest(state, JSON.stringify({ type: 'user', uuid: 'u1', content: 'load' }));
  for (let i = 0; i < 1000; i++) {
    const messageId = `m${Math.floor(i / 25)}`;
    _memdaFoldLineForTest(state, JSON.stringify({ type: 'memda_part', partType: 'text', data: { messageId, text: `part-${i} ` } }));
  }
  const repeatedFailure = JSON.stringify({
    type: 'memda_part', partType: 'runtime_event',
    data: { type: 'tool_failed', data: { name: 'read_file', error: 'same failure' } },
  });
  for (let i = 0; i < 199; i++) {
    _memdaFoldLineForTest(state, JSON.stringify({
      type: 'memda_part', partType: 'runtime_event',
      data: { type: 'tool_failed', data: { name: 'read_file', error: 'same failure' } },
    }));
  }
  state.partialTail = Buffer.from(repeatedFailure);
  const before = structuredClone({ ...state, partialTail: Array.from(state.partialTail), permissionCards: Array.from(state.permissionCards) });
  const finished = _memdaFinishHistoryForTest(state);
  const after = structuredClone({ ...state, partialTail: Array.from(state.partialTail), permissionCards: Array.from(state.permissionCards) });
  assert.deepEqual(after, before);
  assert.equal(finished.filter((row) => row.metadata?.source === 'memda-text-part').length, 40);
  const diagnostics = finished.filter((row) => row.runtimeDiagnostic);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].metadata.repeatCount, 200);
});

test('captured reasoning remains a typed activity segment without leaking redacted content', () => {
  withJournal([
    { type: 'user', uuid: 'u1', content: 'reason' },
    { type: 'memda_part', partType: 'reasoning', data: { messageId: 'r1', text: 'visible reasoning' } },
    { type: 'memda_part', partType: 'reasoning', data: { messageId: 'r2', text: '', redacted: true } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: 'answer' },
  ], (file) => {
    const rows = historyModule.readMemdaCtmHistory(file);
    const activity = rows.find((row) => row.liveActivity);
    assert.ok(activity);
    const reasoning = activity.metadata.turnSegments.filter((segment) => segment.kind === 'reasoning');
    assert.equal(reasoning[0].text, 'visible reasoning');
    assert.doesNotMatch(JSON.stringify(rows), /redacted_thinking|must-not-leak/);
  });
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readMemdaCtmHistory, memdaHistoryForReview } = require('../lib/memda-ctm-history');

function fold(events) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-runtime-'));
  const file = path.join(dir, 'session.jsonl');
  const rows = [{ type: 'user', uuid: 'prompt-1', content: 'run it', timestamp: '2026-08-03T01:00:00Z' }, ...events];
  fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  try { return readMemdaCtmHistory(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function runtime(type, data, timestamp) {
  return { type: 'memda_part', partType: 'runtime_event', timestamp, data: { type, data } };
}

test('identical runtime failures coalesce with their actual bounded cause', () => {
  const rows = fold(Array.from({ length: 4 }, (_, i) => runtime(
    'tool_failed', { name: 'read_skill_file', result: { error: 'missing skill file' } }, `2026-08-03T01:00:0${i + 1}Z`
  )));
  const diagnostics = rows.filter((row) => row.runtimeDiagnostic);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].content, 'Memda runtime: Tool failed: read_skill_file — missing skill file.');
  assert.equal(diagnostics[0].metadata.repeatCount, 4);
  assert.equal(diagnostics[0].timestamp, '2026-08-03T01:00:01Z');
  assert.equal(diagnostics[0].displayParentUuid, 'prompt-1');
});

test('error fallback works, distinct failures remain distinct, and info stays filtered', () => {
  const longError = 'x'.repeat(500);
  const rows = fold([
    runtime('tool_failed', { name: 'one', error: longError }, '2026-08-03T01:00:01Z'),
    runtime('tool_failed', { name: 'two', reason: 'different' }, '2026-08-03T01:00:02Z'),
    runtime('tool_finished', { name: 'three' }, '2026-08-03T01:00:03Z'),
  ]);
  const diagnostics = rows.filter((row) => row.runtimeDiagnostic);
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics[0].content, /Tool failed: one — x+/);
  assert.ok(diagnostics[0].content.length < 300, 'runtime cause is bounded');
  assert.match(diagnostics[1].content, /Tool failed: two — different/);
});

test('review projection preserves diagnostic identity for grouping and counters', () => {
  const history = fold([
    runtime('tool_failed', { name: 'read_skill_file', error: 'permission denied' }, '2026-08-03T01:00:01Z'),
  ]);
  const diagnostic = memdaHistoryForReview(history).find((row) => row.runtimeDiagnostic);
  assert.ok(diagnostic);
  assert.match(diagnostic.text, /permission denied/);
});

test('runtime failures preserve source order after timestamp-less narration', () => {
  const history = fold([
    { type: 'memda_part', partType: 'text', data: { messageId: 'note-1', text: 'I will check it.' } },
    runtime('tool_failed', { name: 'read_skill_file', error: 'permission denied' }, ''),
    { type: 'assistant', uuid: 'answer-1', parentUuid: 'prompt-1', content: 'Done.' },
  ]);
  assert.deepEqual(history.map((row) => row.content), [
    'run it',
    'I will check it.',
    'Memda runtime: Tool failed: read_skill_file — permission denied.',
    'Done.',
  ]);
});

test('an unstamped runtime failure after turn teardown inherits the prior journal event time', () => {
  const history = fold([
    { type: 'assistant', uuid: 'answer-1', parentUuid: 'prompt-1', content: 'Done.', timestamp: '2026-08-03T01:00:05Z' },
    runtime('task_failed', { error: 'provider unavailable' }, ''),
  ]);
  const diagnostic = history.find((row) => row.runtimeDiagnostic);
  assert.ok(diagnostic);
  assert.equal(diagnostic.timestamp, '2026-08-03T01:00:05Z');
});

test('runtime fallback identity is stable without a record uuid or event id', () => {
  const rows = [
    { type: 'user', uuid: 'prompt-1', content: 'run it', timestamp: '2026-08-03T01:00:00Z' },
    { type: 'assistant', uuid: 'answer-1', content: 'Done.', timestamp: '2026-08-03T01:00:05Z' },
    { type: 'memda_part', seq: 42, partType: 'runtime_event', data: { type: 'task_failed', data: { error: 'provider unavailable' } } },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-runtime-id-'));
  try {
    const firstPath = path.join(dir, 'first.jsonl');
    const secondPath = path.join(dir, 'second.jsonl');
    const body = rows.map(JSON.stringify).join('\n') + '\n';
    fs.writeFileSync(firstPath, body);
    fs.writeFileSync(secondPath, body);
    const first = readMemdaCtmHistory(firstPath).find((row) => row.runtimeDiagnostic);
    const second = readMemdaCtmHistory(secondPath).find((row) => row.runtimeDiagnostic);
    assert.ok(first?.uuid);
    assert.equal(first.uuid, second.uuid);
    assert.doesNotMatch(first.uuid, /memda-runtime-\d+$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('event-time fidelity kill switch preserves the legacy wall-clock fallback', () => {
  const previous = process.env.CTM_MEMDA_EVENT_TIME_FIDELITY;
  process.env.CTM_MEMDA_EVENT_TIME_FIDELITY = '0';
  try {
    const before = Date.now();
    const history = fold([
      { type: 'assistant', uuid: 'answer-1', content: 'Done.', timestamp: '2026-08-03T01:00:05Z' },
      runtime('task_failed', { error: 'provider unavailable' }, ''),
    ]);
    const timestampMs = Date.parse(history.find((row) => row.runtimeDiagnostic)?.timestamp || '');
    assert.ok(timestampMs >= before && timestampMs <= Date.now());
  } finally {
    if (previous === undefined) delete process.env.CTM_MEMDA_EVENT_TIME_FIDELITY;
    else process.env.CTM_MEMDA_EVENT_TIME_FIDELITY = previous;
  }
});

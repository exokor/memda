'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const history = require('../lib/memda-ctm-history');

const fixture = [
  { type: 'user', uuid: 'u1', content: 'go' },
  { type: 'memda_part', partType: 'text', uuid: 'n1', parentUuid: 'u1', data: { messageId: 'm1', text: 'First narration.' } },
  { type: 'tool_call', id: 't1', tool: 'read_file' },
  { type: 'tool_result', id: 't1', tool: 'read_file', result: 'ok' },
  { type: 'memda_part', partType: 'text', uuid: 'n2', parentUuid: 'u1', data: { messageId: 'm2', text: 'Second narration.' } },
  { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: 'Final answer.' },
];

function withFixture(run, rows = fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-single-source-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  try { return run(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('narration is projected only as flat durable rows and one activity owns all tools', () => {
  withFixture((file) => {
    const rows = history.readMemdaCtmHistory(file);
    const narration = rows.filter((row) => row.metadata?.source === 'memda-text-part');
    const activities = rows.filter((row) => row.liveActivity && row.metadata?.completed);
    assert.deepEqual(narration.map((row) => row.content), ['First narration.', 'Second narration.']);
    assert.deepEqual(narration.map((row) => row.metadata.messageId), ['m1', 'm2']);
    assert.equal(activities.length, 1);
    assert.equal(activities[0].metadata.ownerMessageUuid, 'u1');
    assert.equal(activities[0].toolCalls.length, 1);
    assert.equal(activities[0].metadata.turnSegments.some((segment) => segment.kind === 'narration'), false);
  });
});

test('single-source kill switch preserves the legacy duplicate projection', () => {
  withFixture((file) => {
    const script = `const h=require(${JSON.stringify(path.join(__dirname, '../lib/memda-ctm-history'))});process.stdout.write(JSON.stringify(h.readMemdaCtmHistory(process.argv[1])))`;
    const child = spawnSync(process.execPath, ['-e', script, file], {
      env: { ...process.env, CTM_MEMDA_NARRATION_SINGLE_SOURCE: '0', CTM_TEST_ENV_GUARD_QUIET: '1' }, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const rows = JSON.parse(child.stdout);
    const activities = rows.filter((row) => row.liveActivity && row.metadata?.completed);
    assert.equal(activities.length, 1);
    assert.ok(activities[0].metadata.turnSegments.some((segment) => segment.kind === 'narration'));
  });
});

test('narration-row kill switch removes every final-answer-contained legacy segment', () => {
  const rowsWithContainedNarration = fixture.map((row, index) => index === fixture.length - 1
    ? { ...row, content: 'First narration. Final answer. Second narration.' }
    : row);
  withFixture((file) => {
    const script = `const h=require(${JSON.stringify(path.join(__dirname, '../lib/memda-ctm-history'))});process.stdout.write(JSON.stringify(h.readMemdaCtmHistory(process.argv[1])))`;
    const child = spawnSync(process.execPath, ['-e', script, file], {
      env: { ...process.env, CTM_MEMDA_NARRATION_ROWS: '0', CTM_TEST_ENV_GUARD_QUIET: '1' }, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const rows = JSON.parse(child.stdout);
    assert.equal(rows.some((row) => row.metadata?.source === 'memda-text-part'), false);
    const activity = rows.find((row) => row.liveActivity && row.metadata?.completed);
    assert.equal(activity.metadata.turnSegments.some((segment) => segment.kind === 'narration'), false);
  }, rowsWithContainedNarration);
});

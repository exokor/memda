'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  projectAssistantResponseParts,
  projectMemdaMessagesToTurns,
  memdaTurnResponseFields,
} = require('../lib/memda-turn-projection');

test('classifies legacy progress narration as missing summary without fabricating facts', () => {
  const messages = [
    { role: 'user', content: 'The client responded. Update the site.', timestamp: '2026-07-03T16:42:00.000Z', id: 'u1' },
    {
      role: 'assistant',
      id: 'a1',
      timestamp: '2026-07-03T16:43:00.000Z',
      content: [
        "I need to find the client's responses to the questions. Let me first understand the current state.",
        'The user says they responded on the questions. I need to find their responses.',
        '',
        'Bio/About:',
        '- Bio: Photographer focused on wildlife documentation.',
        '',
        'Gallery corrections:',
        '- The sunrise photo won first place in the regional contest.',
      ].join('\n'),
    },
  ];

  const [turn] = projectMemdaMessagesToTurns(messages, { scope: 'test' });

  assert.equal(turn.summary.state, 'missing');
  assert.equal(turn.summary.missingReason, 'agent_work_narration_without_coding_summary');
  assert.equal(turn.answer.state, 'present');
  assert.match(turn.answer.text, /Bio\/About/);
  assert.doesNotMatch(turn.answer.text, /I need to find/);
  assert.equal(turn.rawNarration.state, 'present');
  assert.match(turn.rawNarration.text, /I need to find/);
  assert.equal(turn.summary.data, undefined, 'no structured summary is invented from prose');
  assert.ok(turn.diagnostics.some((d) => d.code === 'summary_missing'));
});

test('activity evidence without coding summary produces explicit summaryMissingReason', () => {
  const parts = projectAssistantResponseParts({
    role: 'assistant',
    content: 'Fixed / Done\n- Updated the page.',
    metadata: { activityLogged: true },
    toolCalls: [{ name: 'read_file', status: 'done', args: { path: 'index.html' } }],
  });

  assert.equal(parts.needsSummaryState, true);
  assert.equal(parts.summaryMissingReason, 'activity_without_coding_summary');
  assert.equal(parts.hasCodingSummary, false);
});

test('final-answer projection keeps review body when answer ends with Next section', () => {
  const text = [
    'The example read path is implemented.',
    '',
    '## Session review: example-project form rendering',
    '',
    'The implementation mostly matches the plan.',
    '',
    '### What shipped',
    '- Added the design item read path.',
    '',
    '### What can be improved',
    '- The cron test still needs one fixture update.',
    '',
    '## Next',
    '',
    'Two quick fixes before merging: update the fixture expectation and fix the Jest ignore pattern.',
  ].join('\n');

  const parts = projectAssistantResponseParts({
    role: 'assistant',
    content: text,
    metadata: { activityLogged: true },
    toolCalls: [{ name: 'read_file', status: 'done' }],
  });

  assert.equal(parts.narration, '');
  assert.match(parts.answer, /Session review: example-project form rendering/);
  assert.match(parts.answer, /What shipped/);
  assert.match(parts.answer, /## Next/);
});

test('structured coding summary wins over missing-summary classification', () => {
  const summary = {
    status: 'completed_with_changes',
    changedFiles: [{ path: 'index.html' }],
    verified: true,
  };
  const turns = projectMemdaMessagesToTurns([
    { role: 'user', content: 'Create the page.', uuid: 'u1', timestamp: '2026-07-03T17:00:00.000Z' },
    {
      role: 'assistant',
      content: 'Fixed / Done\n- Created the page.',
      uuid: 'a1',
      timestamp: '2026-07-03T17:01:00.000Z',
      metadata: { codingSummary: summary },
      toolCalls: [{ name: 'run_shell', status: 'done' }],
    },
  ]);

  assert.equal(turns[0].summary.state, 'present');
  assert.deepEqual(turns[0].summary.data, summary);
  assert.equal(turns[0].diagnostics.some((d) => d.code === 'summary_missing'), false);
  assert.equal(turns[0].activity.state, 'completed');
  assert.equal(turns[0].activity.stepCount, 1);
});

test('stopped activity card is represented separately from final summary', () => {
  const turns = projectMemdaMessagesToTurns([
    { role: 'user', content: 'Run this task.', id: 'u1' },
    {
      role: 'system',
      content: 'Stopped before a final response.',
      id: 's1',
      liveActivity: true,
      metadata: { stopped: true },
      toolCalls: [{ name: 'run_shell', status: 'done' }, { name: 'edit_file', status: 'stopped' }],
    },
  ]);

  assert.equal(turns[0].activity.state, 'stopped');
  assert.equal(turns[0].activity.stepCount, 2);
  assert.equal(turns[0].summary.state, 'stopped');
  assert.equal(turns[0].summary.missingReason, 'turn_stopped_before_coding_summary');
  assert.equal(turns[0].answer.state, 'empty');
});

test('response fields are additive and expose versioned turn projection', () => {
  const fields = memdaTurnResponseFields([
    { role: 'user', content: 'Prompt', id: 'u1' },
    { role: 'assistant', content: 'Done', id: 'a1' },
  ], { scope: 'page' });

  assert.equal(fields.memdaTurnProjectionVersion, 1);
  assert.equal(fields.memdaTurnProjectionScope, 'page');
  assert.equal(fields.memdaTurns.length, 1);
  assert.equal(fields.memdaTurns[0].prompt.messageKey, 'id:u1');
  assert.equal(fields.memdaTurns[0].responses[0].messageKey, 'id:a1');
});

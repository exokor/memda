'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { workflowSuggestionPart } = require('../chat');

test('workflow suggestions have an ephemeral response projection without becoming durable chat parts', () => {
  const part = workflowSuggestionPart({
    workflowId: 'wf-design',
    workflowName: 'Design first',
    confidence: 0.78,
    decisionId: 'decision-1',
  }, {
    sessionId: 'session-1',
    messageId: 'assistant-1',
    parentMessageId: 'user-1',
  });

  assert.equal(part.session_id, 'session-1');
  assert.equal(part.message_id, 'assistant-1');
  assert.equal(part.parent_message_id, 'user-1');
  assert.equal(part.turn_id, 'user-1');
  assert.equal(part.role, 'assistant');
  assert.equal(part.part_type, 'workflow_suggestion');
  assert.equal(part.status, 'pending');
  assert.equal(part.title, 'Design first');
  assert.equal(part.data.decisionId, 'decision-1');
  assert.match(part.model_projection, /Design first/);
});

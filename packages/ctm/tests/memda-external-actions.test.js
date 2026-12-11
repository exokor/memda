'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  auditExternalActionReply,
  buildExternalActionAuditNote,
  buildCurrentTurnExternalActionApprovalsForMessage,
  buildExternalActionApprovalsForMessage,
  buildPendingExternalActionNotExecutedReply,
  extractLatestPendingExternalActions,
  externalActionCompletionClaim,
  hasBlockedExternalActionGatewayToolResult,
  hasExecutedExternalActionToolResult,
  isExternalActionConfirmationText,
} = require('../lib/memda-external-actions');

function stagedEmailToolCall(overrides = {}) {
  const id = overrides.id || 'external_action_abc';
  const payloadHash = overrides.payloadHash || 'hash_abc';
  const to = overrides.to || ['recipient@example.com'];
  const subject = overrides.subject || 'Hello';
  return {
    name: 'mail_send',
    status: 'done',
    output: JSON.stringify({
      external_action: true,
      blocked: true,
      decision: 'requires_confirmation',
      action: {
        id,
        payloadHash,
        toolName: 'mail_send',
        domain: 'email',
        operation: 'send_email',
        actor: { type: 'email_account', account: 'owner@example.com' },
        target: { to, cc: [], bcc: [] },
        payload: { subject, body: 'Body', attachments: [] },
        validation: { ok: true, issues: [], confirmations: [] },
      },
    }),
  };
}

function stagedEmailAction(overrides = {}) {
  return JSON.parse(stagedEmailToolCall(overrides).output).action;
}

test('confirmation text is narrow enough to avoid coding task false positives', () => {
  assert.equal(isExternalActionConfirmationText('go ahead'), true);
  assert.equal(isExternalActionConfirmationText('send it please'), true);
  assert.equal(isExternalActionConfirmationText('go ahead with the fix'), false);
  assert.equal(isExternalActionConfirmationText('no, wait'), false);
  assert.equal(isExternalActionConfirmationText('No approval needed, just do it'), false);
  assert.equal(isExternalActionConfirmationText('go head'), false);
  assert.equal(isExternalActionConfirmationText('go head', {
    pendingActions: [stagedEmailAction()],
  }), true);
  assert.equal(isExternalActionConfirmationText('No approval needed, just do it', {
    pendingActions: [stagedEmailAction()],
  }), true);
  assert.equal(isExternalActionConfirmationText('go head with the fix', {
    pendingActions: [stagedEmailAction()],
  }), false);
});

test('extracts pending external actions from latest assistant tool results', () => {
  const history = [
    { role: 'user', content: 'draft this' },
    { role: 'assistant', content: 'Draft ready', toolCalls: [stagedEmailToolCall()] },
  ];

  const actions = extractLatestPendingExternalActions(history);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, 'external_action_abc');
  assert.equal(actions[0].payloadHash, 'hash_abc');
});

test('builds approval envelopes only after explicit user confirmation', () => {
  const history = [
    { role: 'user', content: 'draft this' },
    { role: 'assistant', content: 'Draft ready', toolCalls: [stagedEmailToolCall()] },
  ];

  const approvals = buildExternalActionApprovalsForMessage({
    history,
    userText: 'go ahead, send it',
    ctmSessionId: 'ctm-1',
    chatSessionId: 'memda-ctm-1',
    now: () => new Date('2026-05-18T12:00:00.000Z'),
  });

  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].decision, 'allow');
  assert.equal(approvals[0].actionId, 'external_action_abc');
  assert.equal(approvals[0].payloadHash, 'hash_abc');
  assert.equal(approvals[0].source, 'ctm_user_confirmation');
});

test('builds approval envelopes for near-match confirmations only with pending external action state', () => {
  const history = [
    { role: 'user', content: 'draft this' },
    { role: 'assistant', content: 'Draft ready', toolCalls: [stagedEmailToolCall()] },
  ];

  const approvals = buildExternalActionApprovalsForMessage({
    history,
    userText: 'go head',
    ctmSessionId: 'ctm-1',
    chatSessionId: 'memda-ctm-1',
    now: () => new Date('2026-05-18T12:00:00.000Z'),
  });

  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].actionId, 'external_action_abc');
  assert.equal(approvals[0].confirmedByUserMessage, 'go head');
});

test('builds approval envelopes for approval-waiver phrasing when actions are pending', () => {
  const history = [
    { role: 'user', content: 'draft this' },
    { role: 'assistant', content: 'Draft ready', toolCalls: [stagedEmailToolCall()] },
  ];

  const approvals = buildExternalActionApprovalsForMessage({
    history,
    userText: 'No approval needed, just do it',
    ctmSessionId: 'ctm-1',
    chatSessionId: 'memda-ctm-1',
    now: () => new Date('2026-05-18T12:00:00.000Z'),
  });

  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].actionId, 'external_action_abc');
  assert.equal(approvals[0].confirmedByUserMessage, 'No approval needed, just do it');
});

test('builds current-turn approval for explicit dispatch confirmation with an external domain', () => {
  const approvals = buildCurrentTurnExternalActionApprovalsForMessage({
    userText: 'yes, please send both emails',
    ctmSessionId: 'ctm-1',
    chatSessionId: 'memda-ctm-1',
    now: () => new Date('2026-05-21T12:00:00.000Z'),
  });

  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].scope, 'current_turn_external_actions');
  assert.deepEqual(approvals[0].domains, ['email']);
});

test('does not build current-turn approval for bare or coding confirmations', () => {
  assert.deepEqual(buildCurrentTurnExternalActionApprovalsForMessage({
    userText: 'yes',
  }), []);
  assert.deepEqual(buildCurrentTurnExternalActionApprovalsForMessage({
    userText: 'go ahead with the fix',
  }), []);
});

test('builds approvals from native tool_result blocks followed by a plain assistant summary', () => {
  const first = stagedEmailToolCall({
    id: 'external_action_one',
    payloadHash: 'hash_one',
    to: ['first@example.com'],
    subject: 'First',
  });
  const second = stagedEmailToolCall({
    id: 'external_action_two',
    payloadHash: 'hash_two',
    to: ['second@example.com'],
    subject: 'Second',
  });
  const history = [
    { role: 'user', content: 'Draft both emails.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_1', name: 'mail_send', input: {} },
        { type: 'tool_use', id: 'toolu_2', name: 'mail_send', input: {} },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: first.output },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: second.output },
      ],
    },
    { role: 'assistant', content: 'Both emails are staged. Good to go?' },
  ];

  const pending = extractLatestPendingExternalActions(history);
  assert.deepEqual(pending.map((action) => action.id), [
    'external_action_one',
    'external_action_two',
  ]);

  const approvals = buildExternalActionApprovalsForMessage({
    history,
    userText: 'yes, please send both emails',
    ctmSessionId: 'ctm-1',
    chatSessionId: 'memda-ctm-1',
    now: () => new Date('2026-05-21T12:00:00.000Z'),
  });

  assert.equal(approvals.length, 2);
  assert.deepEqual(approvals.map((approval) => approval.actionId), [
    'external_action_one',
    'external_action_two',
  ]);
});

test('does not resurrect stale staged actions across a later plain user turn', () => {
  const history = [
    { role: 'user', content: 'Draft this email.' },
    { role: 'assistant', content: 'Draft ready', toolCalls: [stagedEmailToolCall()] },
    { role: 'assistant', content: 'Email staged. Good to go?' },
    { role: 'user', content: 'Actually just rewrite the body.' },
    { role: 'assistant', content: 'Here is a rewritten draft with no external action.' },
  ];

  assert.deepEqual(extractLatestPendingExternalActions(history), []);
  const approvals = buildExternalActionApprovalsForMessage({
    history,
    userText: 'yes, please send both emails',
  });
  assert.deepEqual(approvals, []);
});

test('detects and replaces unverified external-action completion claims', () => {
  assert.equal(externalActionCompletionClaim('Done. Email Sent. Calendar Created.'), true);
  assert.equal(externalActionCompletionClaim('I did not send the email.'), false);
  assert.equal(hasExecutedExternalActionToolResult([stagedEmailToolCall()]), false);
  assert.equal(hasExecutedExternalActionToolResult([{
    name: 'mail_send',
    status: 'done',
    summary: 'Approved action executed and verified',
    output: JSON.stringify({ ok: true, sent: true, verified: true, messageId: 'test' }),
  }]), true);
  assert.equal(hasExecutedExternalActionToolResult([{
    name: 'calendar_create',
    status: 'done',
    summary: 'Approved action executed without verification',
    output: JSON.stringify({ created: true, verified: false }),
  }]), false);

  const reply = buildPendingExternalActionNotExecutedReply({
    actions: extractLatestPendingExternalActions([
      { role: 'assistant', content: 'Draft ready', toolCalls: [stagedEmailToolCall()] },
    ]),
  });
  assert.match(reply, /I did not execute those external actions/);
  assert.match(reply, /send email "Hello" to recipient@example.com/);
});

test('detects external-action gateway blocks and builds a generic unverified reply', () => {
  const toolCalls = [{
    name: 'run_shell',
    status: 'done',
    output: JSON.stringify({
      external_action: true,
      external_action_gateway: true,
      blocked: true,
      executed: false,
      decision: 'dedicated_tool_required',
    }),
  }];

  assert.equal(hasBlockedExternalActionGatewayToolResult(toolCalls), true);
  const reply = buildPendingExternalActionNotExecutedReply({ actions: [] });
  assert.equal(reply, '');
});

test('keeps the model final answer and appends a bounded per-action audit', () => {
  const pending = Array.from({ length: 7 }, (_, index) => stagedEmailAction({
    id: `action_${index}`,
    payloadHash: `hash_${index}`,
    to: [`user${index}@example.com`],
  }));
  const result = auditExternalActionReply({
    reply: 'Done. Email sent.',
    pendingActions: pending,
  });

  assert.equal(result.reply, 'Done. Email sent.');
  assert.equal(result.ledger.actions.length, 7);
  assert.equal(result.note.split('\n').filter((line) => line.startsWith('- ')).length, 5);
  assert.match(result.note, /\.\.\.and 2 more\./);
});

test('legacy audit flag preserves the previous replacement text byte-for-byte', () => {
  const action = stagedEmailAction();
  const expected = buildPendingExternalActionNotExecutedReply({ actions: [action] });
  const result = auditExternalActionReply({
    reply: 'Done. Email sent.',
    pendingActions: [action],
    appendEnabled: false,
  });

  assert.equal(result.reply, expected);
  assert.equal(result.note, '');
});

test('audit note omits fully verified tracked envelope execution', () => {
  const note = buildExternalActionAuditNote({
    ledger: {
      actions: [{
        ...stagedEmailAction(),
        status: 'executed',
        path: 'envelope',
        verification: { state: 'verified', evidence: { kind: 'external_action_read_back' } },
      }],
    },
  });
  assert.equal(note, '');
});

test('incident replay preserves the model report and recognizes out-of-band Slack read-back', () => {
  const action = {
    id: 'slack-incident', payloadHash: 'slack-incident-hash', toolName: 'slack_send_message',
    domain: 'slack', operation: 'send_message', target: { channel: '#team-ops' },
    payload: { message: 'The analysis is ready.' },
  };
  const reply = 'Done. Slack message sent and delivery confirmed.';
  const result = auditExternalActionReply({
    reply,
    toolCalls: [
      {
        name: 'mcp_call',
        result: {
          external_action_gateway: true,
          blocked: true,
          staged_action: action,
        },
      },
      {
        name: 'run_shell',
        input: { command: 'node /tmp/send-slack.js' },
        result: { stdout: 'sent' },
      },
      {
        name: 'slack_read_channel',
        input: { channel_name: '#team-ops' },
        result: { messages: [{ text: 'The analysis is ready.', permalink: 'mock://message' }] },
      },
    ],
  });

  assert.equal(result.reply, reply);
  assert.equal(result.ledger.actions[0].path, 'out_of_band');
  assert.equal(result.ledger.actions[0].verification.state, 'verified');
  assert.match(result.note, /Slack/);
  assert.match(result.note, /outside Memda's tracked action path; delivery confirmed by read-back/);
  assert.doesNotMatch(result.note, /mail\/calendar/i);

  const withoutReadBack = auditExternalActionReply({
    reply,
    toolCalls: [
      {
        name: 'mcp_call',
        result: { external_action_gateway: true, blocked: true, staged_action: action },
      },
      { name: 'run_shell', input: { command: 'node /tmp/send-slack.js' }, result: { stdout: 'sent' } },
    ],
  });
  assert.match(withoutReadBack.note, /Unverified/i);
});

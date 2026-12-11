'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  deriveExternalActionLedger,
  hasUnverifiedExternalActions,
} = require('../lib/external-action-ledger');

function blockedSlack({ channel = 'project-alpha', message = 'Deployment completed successfully.' } = {}) {
  return {
    name: 'mcp_call',
    input: {
      server: 'slack',
      tool: 'slack_send_message',
      arguments: { channel_name: channel, message },
    },
    result: {
      external_action: true,
      external_action_gateway: true,
      blocked: true,
      domain: 'slack',
      operation: 'send_message',
      recommended_tool: 'slack_send_message',
      staged_action: {
        id: 'external_action_slack',
        payloadHash: 'hash-slack',
        toolName: 'slack_send_message',
        domain: 'slack',
        operation: 'send_message',
        target: { channel },
        payload: { message },
      },
    },
  };
}

function slackRead(channel, text) {
  return {
    name: 'slack_read_channel',
    input: { channel_name: channel, limit: 1 },
    result: { messages: text },
  };
}

test('derives staged, executed, failed, and verified envelope states', () => {
  const staged = deriveExternalActionLedger({ toolCalls: [blockedSlack()] });
  assert.equal(staged.actions[0].status, 'staged');
  assert.equal(staged.actions[0].path, 'envelope');
  assert.equal(hasUnverifiedExternalActions(staged), true);

  const executed = deriveExternalActionLedger({ toolCalls: [{
    name: 'slack_send_message',
    input: { channel_name: 'project-alpha', message: 'Hello team' },
    result: { sent: true, verified: true, verification: { ok: true, evidence: { summary: 'message matched' } } },
  }] });
  assert.equal(executed.actions[0].status, 'executed');
  assert.equal(executed.actions[0].verification.state, 'verified');
  assert.equal(hasUnverifiedExternalActions(executed), false);

  const failed = deriveExternalActionLedger({ toolCalls: [{
    name: 'slack_send_message',
    input: { channel_name: 'project-alpha', message: 'Hello team' },
    result: { error: 'send rejected' },
  }] });
  assert.equal(failed.actions[0].status, 'failed');
  assert.equal(failed.actions[0].verification.state, 'failed');
});

test('recognizes an out-of-band completion only after matching target and content read-back', () => {
  const verified = deriveExternalActionLedger({
    toolCalls: [
      blockedSlack(),
      { name: 'run_shell', input: { command: 'node temporary-send-script.js' }, result: { exitCode: 0 } },
      slackRead('project-alpha', 'Deployment completed successfully.'),
    ],
  });
  assert.equal(verified.actions[0].status, 'executed');
  assert.equal(verified.actions[0].path, 'out_of_band');
  assert.equal(verified.actions[0].verification.state, 'verified');

  const wrongChannel = deriveExternalActionLedger({
    toolCalls: [blockedSlack(), slackRead('different-channel', 'Deployment completed successfully.')],
  });
  assert.equal(wrongChannel.actions[0].status, 'staged');

  const wrongContent = deriveExternalActionLedger({
    toolCalls: [blockedSlack(), slackRead('project-alpha', 'A different message')],
  });
  assert.equal(wrongContent.actions[0].status, 'staged');
});

test('an MCP error result cannot serve as read-back evidence', () => {
  const ledger = deriveExternalActionLedger({
    toolCalls: [
      blockedSlack({ channel: 'project-alpha', message: 'Release complete.' }),
      {
        name: 'slack_read_channel',
        input: { channel_name: 'project-alpha' },
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Release complete.' }],
        },
      },
    ],
  });

  assert.equal(ledger.actions[0].status, 'staged');
  assert.equal(ledger.actions[0].verification.state, 'unverified');
});

test('keeps mixed actions independent and deduplicates repeated payload hashes', () => {
  const calls = [];
  const domainSpecs = [
    {
      domain: 'slack', operation: 'send_message', toolName: 'slack_send_message',
      target: (i) => ({ channel: `channel-${i}` }), payload: (i) => ({ message: `message-${i}` }),
    },
    {
      domain: 'email', operation: 'send_email', toolName: 'mail_send',
      target: (i) => ({ to: [`user-${i}@example.com`] }), payload: (i) => ({ body: `email-${i}` }),
    },
    {
      domain: 'calendar', operation: 'create_event', toolName: 'calendar_create',
      target: (i) => ({ calendar: `calendar-${i}` }), payload: (i) => ({ title: `event-${i}` }),
    },
  ];
  for (let i = 0; i < 50; i += 1) {
    const identity = i % 10;
    const spec = domainSpecs[identity % domainSpecs.length];
    calls.push({
      name: 'mcp_call',
      result: {
        external_action: true,
        external_action_gateway: true,
        blocked: true,
        domain: spec.domain,
        operation: spec.operation,
        recommended_tool: spec.toolName,
        staged_action: {
          id: `action-${identity}`,
          payloadHash: `hash-${identity}`,
          toolName: spec.toolName,
          domain: spec.domain,
          operation: spec.operation,
          target: spec.target(identity),
          payload: spec.payload(identity),
        },
      },
    });
  }
  calls.splice(12, 0, slackRead('channel-0', 'message-0'));
  calls.splice(25, 0, {
    name: 'mail_search', input: { to: ['user-1@example.com'] }, result: { messages: [{ body: 'email-1' }] },
  });
  calls.push({
    name: 'calendar_list', input: { calendar: 'calendar-2' }, result: { events: [{ title: 'event-2' }] },
  });

  const ledger = deriveExternalActionLedger({ toolCalls: calls });
  assert.equal(ledger.actions.length, 10);
  assert.equal(ledger.actions.filter((action) => action.verification.state === 'verified').length, 3);
  assert.equal(ledger.actions.filter((action) => action.status === 'staged').length, 7);
  assert.deepEqual(new Set(ledger.actions.map((action) => action.domain)), new Set(['slack', 'email', 'calendar']));
});

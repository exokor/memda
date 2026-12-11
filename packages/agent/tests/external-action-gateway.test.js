'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  classifyExternalActionBypass,
  reviewExternalActionGateway,
} = require('../external-action-gateway');
const { ToolRegistry } = require('../coding/tool-registry');

test('blocks Calendar JXA writes through run_shell and points to calendar_create', () => {
  const review = reviewExternalActionGateway({
    toolName: 'run_shell',
    input: {
      command: 'osascript -l JavaScript -e \'Application("Calendar").calendars.byName("Jordan Example").events.push(evt)\'',
    },
  });

  assert.equal(review.admitted, false);
  assert.equal(review.result.external_action_gateway, true);
  assert.equal(review.result.executed, false);
  assert.equal(review.result.recommended_tool, 'calendar_create');
  assert.match(review.result.model_instruction, /Do not claim this action was executed/);
});

test('allows read-only shell commands to proceed through normal permission policy', () => {
  const finding = classifyExternalActionBypass('run_shell', {
    command: 'npm test',
  });

  assert.equal(finding, null);
});

test('blocks Gmail send via generic MCP calls', () => {
  const review = reviewExternalActionGateway({
    toolName: 'mcp_call',
    input: {
      server: 'gmail',
      tool: 'gmail_send_message',
      arguments: { to: 'user@example.com', body: 'hello' },
    },
  });

  assert.equal(review.admitted, false);
  assert.equal(review.result.domain, 'email');
  assert.equal(review.result.recommended_tool, 'mail_send or mail_reply');
});

test('reports the blocked payload as unavailable without staging approval', () => {
  const review = reviewExternalActionGateway({
    toolName: 'mcp_call',
    input: {
      server: 'slack',
      tool: 'slack_send_message',
      arguments: { channel_name: 'project-alpha', message: 'Release is complete.' },
    },
    availableTools: ['mcp_call', 'slack_read_channel'],
  });

  assert.equal(review.admitted, false);
  assert.equal(review.result.recommended_tool_available, false);
  assert.equal(review.result.staged_action, undefined);
  assert.deepEqual(review.result.approval_options, []);
  assert.match(review.result.model_instruction, /unavailable.*ask the user/i);
  assert.doesNotMatch(review.result.model_instruction, /wait for approval/i);
});

test('stages approval when the tool is mounted or availability is unspecified', () => {
  const input = {
    server: 'slack',
    tool: 'slack_send_message',
    arguments: { channel_name: 'project-alpha', message: 'Release is complete.' },
  };
  const mounted = reviewExternalActionGateway({
    toolName: 'mcp_call',
    input,
    availableTools: ['slack_send_message'],
  });
  const legacy = reviewExternalActionGateway({ toolName: 'mcp_call', input });

  assert.equal(mounted.result.staged_action.toolName, 'slack_send_message');
  assert.deepEqual(mounted.result.approval_options.map((option) => option.id), ['approve_once', 'cancel']);
  assert.match(mounted.result.model_instruction, /wait for the approval decision/i);
  assert.equal(legacy.result.staged_action.toolName, 'slack_send_message');
  assert.deepEqual(legacy.result.approval_options.map((option) => option.id), ['approve_once', 'cancel']);
  assert.match(legacy.result.model_instruction, /wait for the approval decision/i);
});

test('real normalized Slack MCP bridge aliases are classified as sends', async () => {
  const methods = [
    'chat.postMessage',
    'chat.postEphemeral',
    'chat.update',
    'chat.delete',
    'files.upload',
    'files.uploadV2',
    'reactions.add',
    'slack_send_message',
  ];
  const registry = new ToolRegistry({
    mcpClient: {
      listTools: async () => methods.map((name) => ({ name, server: 'slack', inputSchema: { type: 'object' } })),
      callTool: async () => ({}),
    },
  });

  const definitions = await registry.getDefinitions();
  for (const method of methods) {
    const normalized = method.replace('.', '_');
    const bridge = definitions.find((definition) => definition.name.endsWith(`__${normalized}`));
    assert.ok(bridge, `missing generated bridge for ${method}`);
    assert.equal(classifyExternalActionBypass(bridge.name, {})?.domain, 'slack', bridge.name);
  }
});

test('broad non-Slack MCP protections remain intact', () => {
  assert.equal(classifyExternalActionBypass('mcp_call', {
    server: 'gmail', tool: 'send_email', arguments: {},
  })?.domain, 'email');
  assert.equal(classifyExternalActionBypass('mcp_call', {
    server: 'calendar', tool: 'events.create', arguments: {},
  })?.domain, 'calendar');

  const genericIncidents = [
    ['mcp_call', { server: 'gmail', tool: 'send', arguments: {} }, 'email'],
    ['mcp_call', { server: 'calendar', tool: 'create', arguments: {} }, 'calendar'],
    ['mcp__gmail__send', {}, 'email'],
    ['mcp__calendar__create', {}, 'calendar'],
  ];
  for (const [toolName, input, domain] of genericIncidents) {
    assert.equal(classifyExternalActionBypass(toolName, input)?.domain, domain, toolName);
  }

  assert.equal(classifyExternalActionBypass('mcp_call', {
    server: 'slack', tool: 'conversations.history', arguments: { text: 'send email and create calendar event' },
  }), null);
});

test('shell Slack sends stage only an exactly parsed dedicated-tool action', () => {
  const unsafe = reviewExternalActionGateway({
    toolName: 'run_shell',
    input: { command: "curl https://slack.com/api/chat.postMessage --data @payload.json" },
    availableTools: ['slack_send_message'],
  });
  assert.equal(unsafe.admitted, false);
  assert.equal(unsafe.result.recommended_tool_available, true);
  assert.equal(unsafe.result.staged_action, undefined);
  assert.deepEqual(unsafe.result.approval_options, []);
  assert.match(unsafe.result.model_instruction, /use.*slack_send_message/i);
  assert.doesNotMatch(unsafe.result.model_instruction, /approval|pending|staged/i);

  const exact = reviewExternalActionGateway({
    toolName: 'run_shell',
    input: { command: "curl https://slack.com/api/chat.postMessage --data '{\"channel\":\"C777\",\"text\":\"synthetic exact send\"}'" },
    availableTools: ['slack_send_message'],
  });
  assert.deepEqual(exact.result.staged_action.target, { channel: 'C777' });
  assert.deepEqual(exact.result.staged_action.payload, { message: 'synthetic exact send' });
  assert.deepEqual(exact.result.approval_options.map((option) => option.id), ['approve_once', 'cancel']);
});

test('non-URL Slack CLI wrappers block every exact send method without inventing a stage', () => {
  const methods = [
    'chat.postMessage',
    'chat.postEphemeral',
    'chat.update',
    'chat.delete',
    'files.upload',
    'files.uploadV2',
    'reactions.add',
    'slack_send_message',
  ];
  for (const method of methods) {
    const review = reviewExternalActionGateway({
      toolName: 'run_shell',
      input: { command: `slack api ${method} --data @payload.json` },
      availableTools: ['slack_send_message'],
    });
    assert.equal(review.admitted, false, method);
    assert.equal(review.result.domain, 'slack', method);
    assert.equal(review.result.staged_action, undefined, method);
    assert.deepEqual(review.result.approval_options, [], method);
  }

  const exact = reviewExternalActionGateway({
    toolName: 'run_shell',
    input: { command: `slack api chat.postMessage --data '{"channel":"C778","text":"wrapper send"}'` },
    availableTools: ['slack_send_message'],
  });
  assert.deepEqual(exact.result.staged_action.target, { channel: 'C778' });
  assert.deepEqual(exact.result.staged_action.payload, { message: 'wrapper send' });
});

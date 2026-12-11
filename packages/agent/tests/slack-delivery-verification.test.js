'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { executeLocalTool } = require('../tools/local-tools');
const {
  sendSlackMessageWithVerification,
  verifySlackDelivery,
} = require('../lib/slack-delivery-verification');

test('approved Slack execution sends and verifies by matching read-back', async () => {
  const calls = [];
  const callSlackMcp = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'slack_send_message') return { content: [{ type: 'text', text: JSON.stringify({ ts: '123.456' }) }] };
    return { content: [{ type: 'text', text: 'Release complete. ts=123.456' }] };
  };

  const result = await sendSlackMessageWithVerification({
    channel_name: 'project-alpha',
    message: 'Release complete.',
  }, { callSlackMcp, retryDelayMs: 0 });

  assert.equal(result.sent, true);
  assert.equal(result.verified, true);
  assert.equal(result.verification.evidence.target, 'project-alpha');
  assert.deepEqual(calls.map((call) => call.tool), ['slack_send_message', 'slack_read_channel']);
});

// Threading is additive. A threaded reply CANNOT be confirmed by the
// channel read-back (it lists top-level messages), so the read-back switches to the
// thread read the legacy Slack skill used. The unthreaded path above must be
// byte-for-byte unchanged — the second test pins that the `thread_ts` key is simply
// absent from the send args when no thread is given.
test('a threaded Slack send threads the reply and verifies via the thread read', async () => {
  const calls = [];
  const callSlackMcp = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'slack_send_message') return { content: [{ type: 'text', text: JSON.stringify({ ts: '1799999000.000009' }) }] };
    return { content: [{ type: 'text', text: 'Drafted reply. ts=1799999000.000009' }] };
  };

  const result = await sendSlackMessageWithVerification({
    channel_id: 'C0FIXTURE',
    thread_ts: '1799998000.000001',
    message: 'Drafted reply.',
  }, { callSlackMcp, retryDelayMs: 0 });

  assert.equal(result.sent, true);
  assert.equal(result.verified, true);
  assert.equal(result.verification.evidence.tool, 'slack_read_thread');
  assert.equal(result.verification.evidence.target, 'C0FIXTURE');
  assert.deepEqual(calls.map((call) => call.tool), ['slack_send_message', 'slack_read_thread']);
  assert.deepEqual(calls[0].args, {
    channel_id: 'C0FIXTURE',
    thread_ts: '1799998000.000001',
    message: 'Drafted reply.',
  });
  assert.deepEqual(calls[1].args, { channel_id: 'C0FIXTURE', message_ts: '1799998000.000001', limit: 50 });
});

test('an unthreaded Slack send keeps the earlier args and channel read-back', async () => {
  const calls = [];
  const callSlackMcp = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'slack_send_message') return { content: [{ type: 'text', text: JSON.stringify({ ts: '123.456' }) }] };
    return { content: [{ type: 'text', text: 'Release complete. ts=123.456' }] };
  };

  const result = await sendSlackMessageWithVerification({
    channel_name: 'project-alpha',
    message: 'Release complete.',
  }, { callSlackMcp, retryDelayMs: 0 });

  assert.equal(result.verified, true);
  assert.equal(result.verification.evidence.tool, 'slack_read_channel');
  assert.deepEqual(calls[0].args, { channel_name: 'project-alpha', message: 'Release complete.' });
  assert.deepEqual(calls[1].args, { channel_name: 'project-alpha', limit: 10 });
});

test('read-back miss remains executed but explicitly unverified after one retry', async () => {
  let reads = 0;
  const verification = await verifySlackDelivery({
    channel_name: 'project-alpha',
    message: 'Release complete.',
  }, {}, {
    callSlackMcp: async () => {
      reads += 1;
      return { content: [{ type: 'text', text: 'Different message' }] };
    },
    retryDelayMs: 0,
  });

  assert.equal(verification.ok, false);
  assert.equal(reads, 2);
  assert.match(verification.reason, /did not contain/);
});

test('a returned message timestamp must match instead of accepting older duplicate content', async () => {
  const verification = await verifySlackDelivery({
    channel_name: 'project-alpha',
    message: 'Release complete.',
  }, { content: [{ type: 'text', text: JSON.stringify({ ts: 'new.456' }) }] }, {
    callSlackMcp: async () => ({
      content: [{ type: 'text', text: 'Release complete. ts=old.123' }],
    }),
    retryDelayMs: 0,
  });

  assert.equal(verification.ok, false);
});

test('an MCP send error fails before read-back can match an older message', async () => {
  const calls = [];
  await assert.rejects(
    sendSlackMessageWithVerification({
      channel_name: 'project-alpha',
      message: 'Release complete.',
    }, {
      callSlackMcp: async (tool) => {
        calls.push(tool);
        return { isError: true, content: [{ type: 'text', text: 'channel_not_found' }] };
      },
      retryDelayMs: 0,
    }),
    /Slack send failed: channel_not_found/,
  );
  assert.deepEqual(calls, ['slack_send_message']);
});

test('local approved-action executor uses the Slack MCP adapter, not a null fallback', async () => {
  const tools = [];
  const result = await executeLocalTool('slack_send_message', {
    channel_name: 'project-alpha',
    message: 'Release complete.',
  }, {
    slackMcp: {
      async callSlackMcp(tool) {
        tools.push(tool);
        return tool === 'slack_send_message'
          ? { content: [{ type: 'text', text: 'sent ts=123.456' }] }
          : { content: [{ type: 'text', text: 'Release complete. ts=123.456' }] };
      },
    },
    slackVerificationRetryDelayMs: 0,
  });

  assert.equal(result.verified, true);
  assert.deepEqual(tools, ['slack_send_message', 'slack_read_channel']);
});

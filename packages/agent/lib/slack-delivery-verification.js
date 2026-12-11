'use strict';

const { hashValue } = require('./external-action-ledger');

function resultText(result) {
  if (typeof result === 'string') return result;
  const parts = Array.isArray(result?.content) ? result.content : [];
  const text = parts.filter((part) => part?.type === 'text').map((part) => part.text || '').join('\n');
  if (text) return text;
  try { return JSON.stringify(result || {}); } catch { return String(result || ''); }
}

function normalizeSlackSend(result) {
  const text = resultText(result);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return {
    response: text.slice(0, 2000),
    messageTs: result?.ts || result?.message_ts || parsed?.ts || parsed?.message?.ts || null,
    channelId: result?.channel || result?.channel_id || parsed?.channel || parsed?.channel_id || null,
    permalink: result?.permalink || parsed?.permalink || null,
  };
}

function slackMcpError(result) {
  if (result?.isError === true) return resultText(result) || 'Slack MCP returned an error';
  if (result?.error) return typeof result.error === 'string' ? result.error : resultText(result);
  return '';
}

// A threaded reply CANNOT be confirmed with `slack_read_channel` —
// the channel read-back lists top-level messages and never shows a thread reply,
// so a threaded send would report "not verified" forever. When the caller threads,
// the read-back is a thread read (`slack_read_thread`
// {channel_id, message_ts, limit}).
function slackReadBackCall(args = {}, channel = '', threadTs = null) {
  if (threadTs) {
    return { tool: 'slack_read_thread', args: { channel_id: args.channel_id || channel, message_ts: threadTs, limit: 50 } };
  }
  return { tool: 'slack_read_channel', args: { channel_name: channel, limit: 10 } };
}

async function verifySlackDelivery(args = {}, sendResult = {}, {
  callSlackMcp,
  retryDelayMs = 100,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof callSlackMcp !== 'function') {
    return { ok: false, reason: 'Slack read-back client is unavailable' };
  }
  // `channel_id` joins the fallback chain only because a threaded send is
  // identified by id, not by name; an unthreaded caller that never passes one
  // resolves exactly as before.
  const channel = String(args.channel_name || args.channel || args.channel_id || '').trim();
  const message = String(args.message || args.text || '').trim();
  const threadTs = args.thread_ts == null || args.thread_ts === '' ? null : String(args.thread_ts);
  if (!channel || !message) return { ok: false, reason: 'Slack target or message is missing' };
  const normalizedSend = normalizeSlackSend(sendResult);
  const readBack = slackReadBackCall(args, channel, threadTs);

  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt > 1 && retryDelayMs > 0) await sleep(retryDelayMs);
    try {
      const read = await callSlackMcp(readBack.tool, readBack.args);
      const text = resultText(read);
      const matchedContent = text.includes(message);
      const matchedTs = normalizedSend.messageTs ? text.includes(String(normalizedSend.messageTs)) : false;
      if (normalizedSend.messageTs ? matchedTs : matchedContent) {
        return {
          ok: true,
          evidence: {
            kind: 'external_action_read_back',
            tool: readBack.tool,
            target: channel,
            contentHash: hashValue(message),
            messageTs: normalizedSend.messageTs,
            permalink: normalizedSend.permalink,
            attempt,
            summary: 'Slack read-back matched the sent message and target',
          },
        };
      }
      lastError = 'Slack read-back did not contain the sent message';
    } catch (error) {
      lastError = error?.message || String(error);
    }
  }
  return { ok: false, reason: lastError || 'Slack delivery could not be confirmed' };
}

async function sendSlackMessageWithVerification(args = {}, {
  callSlackMcp,
  retryDelayMs,
  sleep,
  } = {}) {
  if (typeof callSlackMcp !== 'function') throw new Error('Slack MCP client is unavailable');
  const threadTs = args.thread_ts == null || args.thread_ts === '' ? null : String(args.thread_ts);
  // Threading is additive. With no `thread_ts` this is the same
  // `{channel_name, message}` call as before; with one, the send names the
  // channel by id and the thread explicitly, the shape the legacy skill posts.
  const slackArgs = {
    ...(threadTs
      ? { channel_id: args.channel_id || args.channel_name || args.channel, thread_ts: threadTs }
      : { channel_name: args.channel_name || args.channel }),
    message: args.message || args.text,
  };
  const sendResult = await callSlackMcp('slack_send_message', slackArgs);
  const sendError = slackMcpError(sendResult);
  if (sendError) throw new Error(`Slack send failed: ${sendError}`);
  const normalized = normalizeSlackSend(sendResult);
  const verification = await verifySlackDelivery(slackArgs, sendResult, {
    callSlackMcp,
    retryDelayMs,
    sleep,
  });
  return {
    sent: true,
    ...normalized,
    verified: verification.ok === true,
    verification,
  };
}

module.exports = {
  normalizeSlackSend,
  resultText,
  sendSlackMessageWithVerification,
  slackMcpError,
  verifySlackDelivery,
};

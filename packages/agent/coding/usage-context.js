'use strict';
const { withUsageAccounting, withUsageContext, getUsageContext } = require('../llm/usage-accounting');
function withCodingUsageContext(prompt, opts, operation) {
  const originPromptId = opts.originPromptId || opts.origin_prompt_id || opts.currentMessageId || opts.sourceMessageId || opts.clientMessageId || null;
  const agentRunId = opts.executionId || opts.execution_id || opts.runId || opts._journalRunId || require('node:crypto').randomUUID();
  const parent = getUsageContext() || {};
  const sessionId = opts.chatSessionId || opts.session_id || parent.session_id || opts.runSessionId || agentRunId;
  const wrappedOpts = { ...opts, chatSessionId: sessionId, runId: opts.runId || agentRunId, ...(opts.provider ? { provider: withUsageAccounting(opts.provider) } : {}) };
  return withUsageContext({ session_id: sessionId, origin_prompt_id: originPromptId,
    execution_id: opts.executionId || opts.execution_id || agentRunId, agent_run_id: agentRunId,
    parent_agent_run_id: opts.parentAgentRunId || opts.parentRunId, feature: 'coding', rootPrompt: !originPromptId }, () => operation(prompt, wrappedOpts));
}
module.exports = { withCodingUsageContext };

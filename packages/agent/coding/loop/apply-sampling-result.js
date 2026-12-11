'use strict';

function applySamplingResult(ctx, { turn, turnIndex }) {
  ctx.runBudgetController.reset('consecutiveStepCeilings');
  ctx.runAccounting.recordTurn(turn, turnIndex);

  ctx.streamStatus = turn.status;
  ctx.streamStopReason = turn.stopReason || ctx.streamStopReason;
  ctx.streamWaitState = turn.status === 'waiting' ? (turn.waitState || null) : null;
  ctx.streamModel = turn.model || ctx.streamModel;
  if (turn.errors?.length) ctx.streamErrors.push(...turn.errors);
  if (turn.providerError) ctx.streamProviderError = turn.providerError;

  const streamToolCalls = (turn.toolCalls || []).map((call) => ({
    id: call.id || call.toolCallId || call.tool_call_id,
    name: call.name,
    input: call.input,
    status: call.status,
    inputTruncated: call.inputTruncated === true,
  }));
  const finalOutputBeforeTurn = ctx.finalOutput;
  const assistantText = ctx.contentToText(turn.text).trim();
  if (assistantText) ctx.lastAssistantText = assistantText;
  if (turn.text && streamToolCalls.length === 0) {
    ctx.finalOutput += turn.text;
    if (ctx.completionReportRequested) ctx.finalAnswerSolicited = true;
  }

  const streamToolResults = turn.toolResults || [];
  ctx.appendAttemptToolFacts(turn.toolCalls || [], streamToolResults, turnIndex);
  ctx.recordCompletionEvidence(streamToolCalls, streamToolResults, turnIndex);
  const noProgressBlocks = streamToolResults.filter((record) => {
    const result = record?.result || record;
    return result?.noProgressGuard === true;
  });
  ctx.toolCallHistory.push(...streamToolCalls.map((call, index) => {
    const resultRecord = streamToolResults[index] || {};
    return ctx.normalizeToolCallEvidence(call, resultRecord.result || resultRecord);
  }));
  ctx.log.push({
    turn: turnIndex,
    model: turn.model || ctx.modelId,
    provider: turn.provider || ctx.llm.type,
    toolCalls: streamToolCalls,
    toolResults: streamToolResults.map((record) => ({
      name: record.name,
      ok: ctx.normalizeToolCallEvidence(record, record.result || record).ok === true,
      error: record.error || record.result?.error || null,
      result: record.result || null,
    })),
    content: turn.text,
    stopReason: turn.stopReason,
  });
  if (turn.hadEdit) ctx.streamHadEdit = true;

  return { finalOutputBeforeTurn, noProgressBlocks, streamToolCalls, streamToolResults };
}

module.exports = { applySamplingResult };

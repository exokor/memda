'use strict';

const PROJECTION_VERSION = 1;

function textFromContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (typeof content === 'number' || typeof content === 'boolean') return String(content);
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part == null) return '';
      if (typeof part === 'string') return part;
      if (typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
}

function messageText(msg) {
  if (!msg) return '';
  if (msg.content != null) return textFromContent(msg.content);
  if (msg.text != null) return textFromContent(msg.text);
  return '';
}

function messageTimestamp(msg) {
  return (msg && (msg.timestamp || msg.created_at || msg.createdAt)) || '';
}

function messageKey(msg, index) {
  if (!msg) return `idx:${index}`;
  if (msg.id) return `id:${msg.id}`;
  if (msg.message_id) return `id:${msg.message_id}`;
  if (msg.messageId) return `id:${msg.messageId}`;
  if (msg.uuid) return `uuid:${msg.uuid}`;
  const timestamp = messageTimestamp(msg);
  if (timestamp) return `ts:${msg.role || ''}:${timestamp}:${index}`;
  return `idx:${index}`;
}

function codingSummaryForMessage(msg) {
  return (msg && (msg.codingSummary || (msg.metadata && msg.metadata.codingSummary))) || null;
}

function normalizedFinalAnswerHeading(line) {
  let heading = String(line || '').trim();
  heading = heading.replace(/^#{1,6}\s*/, '');
  heading = heading.replace(/^[>*\-\s]+/, '');
  heading = heading.replace(/\s*[：:]\s*$/, '');
  heading = heading.replace(/^\*\*/, '').replace(/\*\*$/, '');
  heading = heading.replace(/^__/, '').replace(/__$/, '');
  return heading.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isStructuredFinalAnswerHeading(line) {
  const heading = normalizedFinalAnswerHeading(line);
  return heading === 'fixed / done'
    || heading === 'fixed/done'
    || heading === 'fixed done'
    || heading === 'done'
    || heading === 'what changed'
    || heading === 'validation'
    || heading === 'unsolved / blocked'
    || heading === 'unsolved/blocked'
    || heading === 'blocked';
}

function looksLikeAgentWorkNarration(text) {
  const lines = String(text || '').split('\n');
  let checked = 0;
  for (let i = 0; i < lines.length && checked < 5; i++) {
    const line = String(lines[i] || '').trim();
    if (!line) continue;
    checked += 1;
    if (/^(i('|’)ll|i will|i need to|i have to|let me|first let me|now i need to|i('|’)m going to|i am going to|i('|’)ll start|i will start|i('|’)ll investigate)\b/i.test(line)) return true;
    if (/^(the user says|the user asked|this is the .* doc|no local response file|auth works)\b/i.test(line)) return true;
  }
  return false;
}

function isLikelyAnswerSectionHeading(line) {
  const raw = String(line || '').trim();
  if (!raw || raw.length > 72) return false;
  if (/^#{1,6}\s+\S/.test(raw)) return true;
  if (/^\*\*[^*]{2,64}\*\*:?\s*$/.test(raw)) return true;
  if (/^[A-Z][A-Za-z0-9 /&()'’.-]{1,52}:\s*$/.test(raw)) return true;
  const heading = normalizedFinalAnswerHeading(raw);
  return heading === 'bio/about'
    || heading === 'artwork corrections'
    || heading === 'music'
    || heading === 'note'
    || heading === 'notes'
    || heading === 'remaining'
    || heading === 'open items';
}

function splitStructuredFinalAnswer(text, enabled) {
  const fullText = typeof text === 'string' ? text : String(text || '');
  if (!enabled || !fullText.trim()) return { answer: fullText, narration: '' };
  const lines = fullText.split('\n');
  let offset = 0;
  const hasWorkNarration = looksLikeAgentWorkNarration(fullText);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const isAnswerBoundary = isStructuredFinalAnswerHeading(line)
      || (hasWorkNarration && isLikelyAnswerSectionHeading(line));
    if (offset > 0 && isAnswerBoundary) {
      const narration = fullText.slice(0, offset).trim();
      const answer = fullText.slice(offset).trim();
      if (narration && answer) return { answer, narration };
    }
    offset += line.length + 1;
  }
  return { answer: fullText, narration: '' };
}

function isRenderableToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  if (toolCall.hidden === true || toolCall.render === false) return false;
  return !!(
    toolCall.name || toolCall.tool || toolCall.summary || toolCall.result_summary
    || toolCall.args || toolCall.input || toolCall.output || toolCall.status
  );
}

function visibleToolCalls(msg) {
  const toolCalls = Array.isArray(msg && msg.toolCalls) ? msg.toolCalls : [];
  return toolCalls.filter(isRenderableToolCall);
}

function toolCallName(toolCall) {
  return String((toolCall && (toolCall.name || toolCall.tool)) || '').toLowerCase();
}

function projectAssistantResponseParts(msg, codingSummary = codingSummaryForMessage(msg)) {
  const toolCalls = visibleToolCalls(msg);
  const hasActivityEvidence = !!(msg && msg.metadata && msg.metadata.activityLogged)
    || !!(msg && msg.liveActivity)
    || toolCalls.length > 0;
  const text = messageText(msg);
  const hasWorkNarration = looksLikeAgentWorkNarration(text);
  const shouldSplit = !!(msg && msg.role === 'assistant' && text.trim() && (hasActivityEvidence || hasWorkNarration || codingSummary));
  const split = splitStructuredFinalAnswer(text, shouldSplit);
  let answer = split.answer;
  let narration = split.narration;
  let rawOnly = false;
  if (!narration && !answer && text.trim()) answer = text;
  const firstAnswerLine = String(answer || '').split('\n').find((line) => String(line || '').trim()) || '';
  if (!narration && hasWorkNarration && !isLikelyAnswerSectionHeading(firstAnswerLine)) {
    narration = text;
    answer = '';
    rawOnly = true;
  }
  const needsSummaryState = !!(codingSummary || hasActivityEvidence || narration || hasWorkNarration);
  const summaryMissingReason = codingSummary
    ? ''
    : hasActivityEvidence
      ? 'activity_without_coding_summary'
      : hasWorkNarration || narration
        ? 'agent_work_narration_without_coding_summary'
        : '';
  return {
    answer,
    narration,
    rawOnly,
    hasActivityEvidence,
    needsSummaryState,
    hasCodingSummary: !!codingSummary,
    summaryMissingReason,
    toolStepCount: toolCalls.length,
    sawThinking: toolCalls.some((toolCall) => {
      const name = toolCallName(toolCall);
      return name === 'think' || name === 'thinking' || name === 'thought';
    }),
  };
}

function messageRef(msg, index, extra = {}) {
  return {
    messageIndex: index,
    messageKey: messageKey(msg, index),
    id: (msg && (msg.id || msg.message_id || msg.messageId)) || undefined,
    uuid: (msg && msg.uuid) || undefined,
    role: (msg && msg.role) || undefined,
    timestamp: messageTimestamp(msg) || undefined,
    ...extra,
  };
}

function emptyActivity() {
  return {
    state: 'none',
    messageIndexes: [],
    stepCount: 0,
    sawThinking: false,
    diagnostics: [],
  };
}

function emptySummary() {
  return { state: 'none' };
}

function emptyAnswer() {
  return { state: 'empty' };
}

function emptyRawNarration() {
  return { state: 'none' };
}

function finalizeTurn(turn) {
  if (!turn) return turn;
  if (!turn.activity) turn.activity = emptyActivity();
  if (!turn.summary) turn.summary = emptySummary();
  if (!turn.answer) turn.answer = emptyAnswer();
  if (!turn.rawNarration) turn.rawNarration = emptyRawNarration();
  if (!Array.isArray(turn.diagnostics)) turn.diagnostics = [];
  return turn;
}

function projectMemdaMessagesToTurns(messages, options = {}) {
  const input = Array.isArray(messages) ? messages : [];
  const turns = [];
  let current = null;
  let setup = null;
  let promptIndex = 0;

  const ensureSetup = () => {
    if (!setup) {
      setup = finalizeTurn({
        version: PROJECTION_VERSION,
        scope: options.scope || 'messages',
        kind: 'setup',
        turnIndex: turns.length,
        prompt: null,
        responses: [],
        promptIndex: -1,
        activity: emptyActivity(),
        summary: emptySummary(),
        answer: emptyAnswer(),
        rawNarration: emptyRawNarration(),
        diagnostics: [],
      });
      turns.push(setup);
    }
    return setup;
  };

  for (let index = 0; index < input.length; index++) {
    const msg = input[index];
    if (msg && msg.role === 'user') {
      current = finalizeTurn({
        version: PROJECTION_VERSION,
        scope: options.scope || 'messages',
        kind: 'prompt',
        turnIndex: turns.length,
        prompt: messageRef(msg, index, { textLength: messageText(msg).length }),
        responses: [],
        promptIndex: promptIndex++,
        activity: emptyActivity(),
        summary: emptySummary(),
        answer: emptyAnswer(),
        rawNarration: emptyRawNarration(),
        diagnostics: [],
      });
      turns.push(current);
      continue;
    }

    const turn = current || ensureSetup();
    const ref = messageRef(msg, index);
    if (msg && msg.role === 'assistant') {
      const codingSummary = codingSummaryForMessage(msg);
      const parts = projectAssistantResponseParts(msg, codingSummary);
      ref.parts = {
        answer: parts.answer,
        narration: parts.narration,
        rawOnly: parts.rawOnly,
        hasActivityEvidence: parts.hasActivityEvidence,
        needsSummaryState: parts.needsSummaryState,
        hasCodingSummary: parts.hasCodingSummary,
        summaryMissingReason: parts.summaryMissingReason,
      };

      if (parts.hasActivityEvidence) {
        turn.activity.state = (msg.metadata && msg.metadata.stopped) ? 'stopped' : 'completed';
        turn.activity.messageIndexes.push(index);
        turn.activity.stepCount += parts.toolStepCount || 1;
        turn.activity.sawThinking = turn.activity.sawThinking || parts.sawThinking;
      }

      if (codingSummary && turn.summary.state !== 'present') {
        turn.summary = {
          state: 'present',
          messageIndex: index,
          messageKey: ref.messageKey,
          timestamp: ref.timestamp,
          data: codingSummary,
        };
      } else if (!codingSummary && parts.needsSummaryState && turn.summary.state !== 'present') {
        const missingReason = parts.summaryMissingReason || 'structured_summary_absent';
        turn.summary = {
          state: 'missing',
          messageIndex: index,
          messageKey: ref.messageKey,
          timestamp: ref.timestamp,
          missingReason,
        };
        turn.diagnostics.push({ code: 'summary_missing', messageIndex: index, reason: missingReason });
      }

      if (parts.answer) {
        turn.answer = {
          state: parts.rawOnly ? 'raw' : 'present',
          messageIndex: index,
          messageKey: ref.messageKey,
          timestamp: ref.timestamp,
          text: parts.answer,
          rawOnly: parts.rawOnly,
        };
      } else if (parts.rawOnly) {
        turn.answer = {
          state: 'raw',
          messageIndex: index,
          messageKey: ref.messageKey,
          timestamp: ref.timestamp,
          text: '',
          rawOnly: true,
        };
        turn.diagnostics.push({ code: 'final_answer_boundary_missing', messageIndex: index });
      }
      if (parts.narration) {
        turn.rawNarration = {
          state: 'present',
          messageIndex: index,
          messageKey: ref.messageKey,
          timestamp: ref.timestamp,
          text: parts.narration,
        };
      }
    } else if (msg && (msg.liveActivity || Array.isArray(msg.toolCalls))) {
      const tools = visibleToolCalls(msg);
      const stopped = !!(msg.metadata && msg.metadata.stopped);
      const completed = !!(msg.metadata && msg.metadata.completed);
      turn.activity.state = stopped ? 'stopped' : completed ? 'completed' : 'running';
      turn.activity.messageIndexes.push(index);
      turn.activity.stepCount += tools.length || 1;
      turn.activity.sawThinking = turn.activity.sawThinking || tools.some((toolCall) => {
        const name = toolCallName(toolCall);
        return name === 'think' || name === 'thinking' || name === 'thought';
      });
      if (stopped && turn.summary.state !== 'present') {
        turn.summary = {
          state: 'stopped',
          messageIndex: index,
          messageKey: ref.messageKey,
          timestamp: ref.timestamp,
          missingReason: 'turn_stopped_before_coding_summary',
        };
      }
    }
    turn.responses.push(ref);
  }

  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].prompt) {
      turns[i].isLatestPrompt = true;
      break;
    }
  }
  return turns.map(finalizeTurn);
}

function memdaTurnResponseFields(messages, options = {}) {
  const turns = projectMemdaMessagesToTurns(messages, options);
  return {
    memdaTurnProjectionVersion: PROJECTION_VERSION,
    memdaTurnProjectionScope: options.scope || 'messages',
    memdaTurns: turns,
  };
}

module.exports = {
  PROJECTION_VERSION,
  messageText,
  messageKey,
  looksLikeAgentWorkNarration,
  isLikelyAnswerSectionHeading,
  splitStructuredFinalAnswer,
  projectAssistantResponseParts,
  projectMemdaMessagesToTurns,
  memdaTurnResponseFields,
};

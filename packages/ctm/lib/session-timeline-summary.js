'use strict';

const { createStreamingByteBound } = require('./read-pool-output-bound');
// `latestPrompt` / `displayPrompt` / `currentTask` are the owner's prompts, so the
// user rows they are chosen from go through the ONE origin predicate first.
const { isOwnerPrompt } = require('../public/js/core/message-origin');

const MESSAGE_ROLES = new Set(['user', 'assistant']);
const RECENT_TURN_LIMIT = 6;

function _text(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function _messageText(message) {
  return _text(message?.text ?? message?.content ?? message?.message ?? '');
}

function _timestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function _timestampIso(value) {
  const ms = _timestampMs(value);
  return ms ? new Date(ms).toISOString() : '';
}

function _cleanUserPrompt(text) {
  const cleaned = _text(text)
    .replace(/<image\b[\s\S]*?<\/image>\s*/gi, '')
    .replace(/\[input_image\]\s*/g, '')
    .trim();
  if (!cleaned) return '';
  if (/^this session is being continued from a previous conversation/i.test(cleaned)) return '';
  return cleaned;
}

function _isAckOnlyPrompt(text) {
  const normalized = _text(text).toLowerCase();
  return /^(ok|okay|yes|yep|go ahead|continue|thanks|thank you|done|sounds good|looks good)$/i.test(normalized);
}

function _isContentRichPrompt(text) {
  const cleaned = _cleanUserPrompt(text);
  if (!cleaned || _isAckOnlyPrompt(cleaned)) return false;
  if (cleaned.length >= 24) return true;
  if (/[$/@#]|https?:\/\/|\b(fix|debug|review|implement|test|commit|merge|explain|why|how|what|where|find|update|design|use)\b/i.test(cleaned)) return true;
  return false;
}

function _promptPayload(entry, source, freshness) {
  if (!entry?.text) return null;
  return {
    text: entry.text,
    source,
    freshness,
    confidence: _isContentRichPrompt(entry.text) ? 'medium' : 'low',
    timestamp: entry.timestamp,
    updatedAt: entry.timestamp,
    isContentRich: _isContentRichPrompt(entry.text),
  };
}

function _summaryActivityMs(summary) {
  if (!summary || typeof summary !== 'object') return 0;
  const values = [
    summary.lastActivity,
    summary.progress?.updatedAt,
    summary.currentTask?.updatedAt,
    summary.currentTask?.timestamp,
    summary.currentTask?.promptTimestamp,
    summary.intent?.updatedAt,
    summary.latestPrompt?.updatedAt,
    summary.latestPrompt?.timestamp,
    summary.displayPrompt?.updatedAt,
    summary.displayPrompt?.timestamp,
    summary.aiSummary?.updatedAt,
  ];
  return values.reduce((latest, value) => Math.max(latest, _timestampMs(value)), 0);
}

function _summaryPromptMs(summary) {
  if (!summary || typeof summary !== 'object') return 0;
  return Math.max(
    _timestampMs(summary.latestPrompt?.timestamp || summary.latestPrompt?.updatedAt),
    _timestampMs(summary.displayPrompt?.timestamp || summary.displayPrompt?.updatedAt),
    _timestampMs(summary.currentTask?.promptTimestamp || summary.currentTask?.timestamp),
    _timestampMs(summary.intent?.timestamp || summary.intent?.updatedAt)
  );
}

function _summaryProgressMs(summary) {
  if (!summary || typeof summary !== 'object') return 0;
  return Math.max(
    _timestampMs(summary.progress?.updatedAt),
    _timestampMs(summary.lastActivity)
  );
}

function _hasPrompt(summary) {
  return !!_text(summary?.latestPrompt?.text || summary?.displayPrompt?.text || summary?.lastPrompt || summary?.currentTask?.text);
}

function _hasProgress(summary) {
  return !!_text(summary?.progress?.summary || summary?.progress?.text || summary?.progress || summary?.summary);
}

function summarizeMessagesForTimeline(messages, options = {}) {
  const source = options.source || 'conversation-timeline';
  const freshness = options.freshness || 'durable';
  const sessionId = String(options.sessionId || '').trim();
  const ctmSessionId = String(options.ctmSessionId || sessionId || '').trim();
  const agentSessionId = String(options.agentSessionId || '').trim() || null;
  const turns = [];

  const all = Array.isArray(messages) ? messages : [];
  // turnCount needs the WHOLE conversation, but it's only a role check — no text normalization.
  let turnCount = 0;
  for (const message of all) {
    if (MESSAGE_ROLES.has(String(message?.role || '').trim())) turnCount++;
  }
  // The expensive part (per-message _text/_cleanUserPrompt regexes) only feeds latest/display/recent
  // turns — all near the end. Re-normalizing a 16k-message history on every standup/broadcast poll was
  // the profiled `_text` main-loop freeze. Bound it to a recent window so the cost is O(window), not
  // O(conversation). CTM_TIMELINE_SUMMARY_WINDOW overrides (0 = no bound / old behavior).
  const rawWindow = Number(process.env.CTM_TIMELINE_SUMMARY_WINDOW);
  const WINDOW = Number.isFinite(rawWindow) ? rawWindow : 256;
  const scanned = (WINDOW > 0 && all.length > WINDOW) ? all.slice(-WINDOW) : all;

  for (const message of scanned) {
    const role = String(message?.role || '').trim();
    if (!MESSAGE_ROLES.has(role)) continue;
    const text = role === 'user' ? _cleanUserPrompt(_messageText(message)) : _messageText(message);
    if (!text) continue;
    const timestamp = _timestampMs(message?.timestamp || message?.created_at || message?.createdAt || message?.time);
    const turn = {
      role,
      text,
      timestamp,
      source: message?.source || source,
    };
    turns.push(turn);
  }

  turns.sort((a, b) => {
    if (a.timestamp && b.timestamp && a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    if (a.timestamp && !b.timestamp) return -1;
    if (!a.timestamp && b.timestamp) return 1;
    return 0;
  });
  const userEntries = turns.filter(turn => turn.role === 'user' && isOwnerPrompt(turn)); // A session-origin row (CTM delivery / peer relay) is not the owner's latest prompt
  const assistantEntries = turns.filter(turn => turn.role === 'assistant');

  const latestUser = userEntries[userEntries.length - 1] || null;
  const displayUser = [...userEntries].reverse().find(entry => _isContentRichPrompt(entry.text)) || latestUser;
  const taskUser = latestUser && _isContentRichPrompt(latestUser.text) ? latestUser : displayUser;
  const latestAssistantAfterTask = [...assistantEntries]
    .reverse()
    .find(entry => !taskUser?.timestamp || !entry.timestamp || entry.timestamp >= taskUser.timestamp)
    || assistantEntries[assistantEntries.length - 1]
    || null;
  const latestActivity = turns.reduce((latest, turn) => Math.max(latest, turn.timestamp || 0), 0);
  const latestPrompt = _promptPayload(latestUser, source, freshness);
  const displayPrompt = _promptPayload(displayUser, source, freshness);
  const currentTask = _promptPayload(taskUser, source, freshness) || {
    text: null,
    source,
    freshness: 'missing',
    confidence: 'low',
    timestamp: 0,
    updatedAt: 0,
    promptTimestamp: 0,
  };
  if (currentTask?.text) {
    currentTask.prompt = currentTask.text;
    currentTask.fullPrompt = currentTask.text;
    currentTask.promptTimestamp = currentTask.timestamp || 0;
  }

  const progress = latestAssistantAfterTask ? {
    phase: '',
    summary: latestAssistantAfterTask.text,
    bullets: [latestAssistantAfterTask.text],
    next: null,
    source,
    updatedAt: latestAssistantAfterTask.timestamp || latestActivity || 0,
  } : {
    phase: '',
    summary: null,
    bullets: [],
    next: null,
    source: 'none',
    updatedAt: 0,
  };

  return {
    sessionId: agentSessionId || sessionId,
    ctmSessionId,
    agentSessionId,
    summary: null,
    summarySource: null,
    lastPrompt: latestPrompt?.text || '',
    displayPrompt: displayPrompt?.text || '',
    latestPrompt,
    currentTask,
    intent: currentTask?.text ? {
      text: currentTask.text,
      source: currentTask.source,
      freshness: currentTask.freshness,
      confidence: currentTask.confidence,
      prompt: currentTask.text,
      fullPrompt: currentTask.text,
      timestamp: currentTask.timestamp || 0,
      updatedAt: currentTask.updatedAt || 0,
    } : null,
    progress,
    recentTurns: turns.slice(-RECENT_TURN_LIMIT).map(turn => ({
      role: turn.role,
      text: turn.text,
      timestamp: turn.timestamp ? _timestampIso(turn.timestamp) : '',
      source: turn.source,
    })),
    turnCount,
    lastActivity: latestActivity,
    timelineSource: source,
    timelineFreshness: freshness,
  };
}

function buildStandupTimelineSummary(db, options = {}) {
  const sessionId = String(options.sessionId || '').trim();
  if (!db || !sessionId) return null;
  const { getMessagesRecent } = require('./session-messages-page');
  const explicitSourceIds = Array.isArray(options.sourceIds)
    ? options.sourceIds.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  let resolved = null;
  if (explicitSourceIds.length === 0) {
    const { resolveCanonicalRowSources } = require('./session-row-source-resolver');
    resolved = resolveCanonicalRowSources(db, sessionId);
  }
  const canonicalSessionId = String(
    options.canonicalSessionId || resolved?.canonicalSessionId || sessionId,
  ).trim();
  const sourceIds = [...new Set(explicitSourceIds.length > 0
    ? explicitSourceIds
    : (resolved?.sources || [])
      .filter((source) => Number(source?.rowCount || 0) > 0)
      .map((source) => String(source.id || '').trim())
      .filter(Boolean))];
  if (sourceIds.length === 0) return null;

  const recentLimit = Math.max(8, Math.min(512, Number(options.recentLimit) || 256));
  // Charge the declared byte bound as raw messages accumulate ACROSS sources, before
  // the final sort+slice(-recentLimit) narrows them down. A session with many populated sources
  // (each contributing up to recentLimit full-text messages) can hold far more in memory here
  // than the eventual bounded output — bail on the raw accumulation, not the trimmed result.
  const bound = createStreamingByteBound('getSessionTimelineSummary', options.maxOutputBytes);
  const messages = [];
  for (const sourceId of sourceIds) {
    const recent = getMessagesRecent(db, { sessionId: sourceId, limit: recentLimit });
    for (const message of recent.messages || []) messages.push(bound.charge(message));
  }
  if (messages.length === 0) return null;
  messages.sort((a, b) => {
    const aTime = _timestampMs(a?.timestamp || a?.created_at || a?.createdAt);
    const bTime = _timestampMs(b?.timestamp || b?.created_at || b?.createdAt);
    return aTime - bTime;
  });
  const boundedMessages = messages.length > recentLimit ? messages.slice(-recentLimit) : messages;
  const placeholders = sourceIds.map(() => '?').join(',');
  let turnCount = Number.isFinite(Number(options.turnCount))
    ? Math.max(0, Number(options.turnCount))
    : 0;
  if (!Number.isFinite(Number(options.turnCount))) {
    try {
      const hasV2 = !!db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_item_placement_v2'",
      ).get();
      turnCount = Math.max(0, Number(db.prepare(hasV2 ? `
        SELECT COUNT(*) AS n
          FROM conversation_item_placement_v2
         WHERE session_id IN (${placeholders}) AND visible=1
      ` : `
        SELECT COUNT(*) AS n
          FROM session_message_rows
         WHERE ctm_session_id IN (${placeholders})
           AND role IN ('user','assistant')
      `).get(...sourceIds)?.n) || 0);
    } catch {}
  }
  const primarySourceId = sourceIds[0];
  const summary = summarizeMessagesForTimeline(boundedMessages, {
    source: 'session-rows-bounded',
    freshness: 'durable',
    sessionId,
    ctmSessionId: canonicalSessionId,
    agentSessionId: primarySourceId === canonicalSessionId ? null : primarySourceId,
  });
  summary.turnCount = turnCount;
  return summary;
}

function mergeTimelineSummaries(primary, timeline) {
  if (!primary) return timeline || null;
  if (!timeline) return primary || null;

  const merged = { ...primary };
  const primaryPromptMs = _summaryPromptMs(primary);
  const timelinePromptMs = _summaryPromptMs(timeline);
  const timelinePromptWins = timelinePromptMs && (!primaryPromptMs || timelinePromptMs >= primaryPromptMs || !_hasPrompt(primary));
  const primaryAiFresh = primary?.aiSummary?.status === 'fresh'
    && _timestampMs(primary.aiSummary.updatedAt) >= timelinePromptMs;

  if (timelinePromptWins) {
    merged.lastPrompt = timeline.lastPrompt || merged.lastPrompt;
    merged.displayPrompt = timeline.displayPrompt || merged.displayPrompt;
    merged.latestPrompt = timeline.latestPrompt || merged.latestPrompt;
    if (!primaryAiFresh) {
      merged.currentTask = timeline.currentTask || merged.currentTask;
      merged.intent = timeline.intent || merged.intent;
    }
  }

  const primaryProgressMs = _summaryProgressMs(primary);
  const timelineProgressMs = _summaryProgressMs(timeline);
  if (timelineProgressMs && (!primaryProgressMs || timelineProgressMs >= primaryProgressMs || !_hasProgress(primary))) {
    merged.progress = timeline.progress || merged.progress;
  }

  if ((!Array.isArray(primary.recentTurns) || primary.recentTurns.length === 0) && Array.isArray(timeline.recentTurns)) {
    merged.recentTurns = timeline.recentTurns;
  }
  const latestActivity = Math.max(_summaryActivityMs(primary), _summaryActivityMs(timeline));
  if (latestActivity) merged.lastActivity = latestActivity;
  merged.timelineSource = timeline.timelineSource || merged.timelineSource;
  merged.timelineFreshness = timeline.timelineFreshness || merged.timelineFreshness;
  return merged;
}

module.exports = {
  summarizeMessagesForTimeline,
  buildStandupTimelineSummary,
  mergeTimelineSummaries,
  _private: {
    _cleanUserPrompt,
    _isContentRichPrompt,
    _summaryActivityMs,
    _summaryPromptMs,
    _summaryProgressMs,
  },
};

'use strict';

const { normalizeAttention } = require('./standup-attention');
const { waitProjection, standupActionForWait, waitKindFromReason } = require('./session-wait-projection');
const {
  latestObservedTimeMs,
  normalizeObservedTimeMs,
  parseTimeMs,
} = require('./activity-time');
const { APPROVAL_REASON } = require('./approval-reason-codes');
// The null-preserving count readers live in their
// own module so this file stays inside its size ceiling.
const { worktreeCounts } = require('./git-count-values');
const SessionHomeBuckets = require('../public/js/session-home-buckets.js');
const { resolvePayloadTitleView } = require('./session-title/policy');
// The typed model transport (native CLI identity, the ONE declared-authority ledger, the card's
// bounded own/null fields, the native placeholder envelope) is the SAME pure leaf the server uses.
const {
  applyStandupModelAuthority, decorateNativePlaceholderModelAuthority,
  declaredNativeAgentType, resolveStandupModelPresentation,
} = require('./coding-session-model-public');

// last_heartbeat is rewritten for every live session on every maintenance
// tick (server.js _heartbeatStartupTasksOnDbOwner -> db.js updateStartupTaskHeartbeat) — it is
// a liveness poll, not a recency signal. Reading it back as `lastActivity` here made every
// live session look freshly touched. Keep the WRITE (liveness depends on it); stop reading it
// as activity. Default ON in source, matching the house `!== '0'` convention.
const SIDEBAR_ACTIVITY_TRUTH_ENABLED = process.env.CTM_SIDEBAR_ACTIVITY_TRUTH !== '0';

const LANE_DEFS = [
  {
    id: 'running',
    title: 'Running',
    description: 'Active sessions that are still producing work.',
  },
  {
    id: 'ready_review',
    title: 'Ready Review',
    description: 'Sessions with reviewable work, finished changes, or worktree cleanup to handle.',
  },
  {
    id: 'needs_user',
    title: 'Needs You',
    description: 'Approvals, questions, blockers, or failed work that need operator attention.',
  },
  {
    id: 'continue_later',
    title: 'Ready',
    description: 'Idle sessions ready to resume when this preserved context is useful.',
  },
];

const LANE_ORDER = new Map(LANE_DEFS.map((lane, index) => [lane.id, index]));
const STALE_AFTER_MS = 30 * 60 * 1000;
const SEARCH_TEXT_LIMIT = 8000;
const SEARCH_SNIPPET_LIMIT = 12;
const SEARCH_SNIPPET_TEXT_LIMIT = 240;
const SEARCH_RECENT_TURN_LIMIT = 6;

function truncateText(value, max = 180) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trim()}...`;
}

// The label, else the first non-empty prompt line minus any hyphenated provider tag spans (generic <a-b>..</a-b> shape; no provider marker is named here).
const TAG_SPAN = /<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)>[\s\S]*?<\/\1>|<\/?[a-z][a-z0-9]*(?:-[a-z0-9]+)+>/g;
function cardTitleText(label, prompts, fallback) {
  const firstLine = (text) => String(valueText(text) || '').replace(TAG_SPAN, '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return truncateText(String(label || '').trim() || prompts.map(firstLine).find(Boolean) || fallback || 'Session', 90);
}

function valueText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    return value.text || value.summary || value.phase || value.next || '';
  }
  return String(value);
}

function cleanGoalText(value) {
  return String(value || '')
    .replace(/^\s*(?:please\s+)?summari[sz]e\s+(?:(?:the|this|current)\s+)?tasks?\s*:\s*/i, '')
    .trim();
}

function progressText(progress) {
  if (!progress) return '';
  if (typeof progress === 'string') return progress;
  if (typeof progress === 'object') {
    if (progress.summary) return progress.summary;
    if (Array.isArray(progress.bullets) && progress.bullets.length) {
      return progress.bullets.filter(Boolean).slice(-1)[0] || '';
    }
    return progress.next || progress.phase || '';
  }
  return String(progress);
}

function sourceForValue(value, fallback = '') {
  return value && typeof value === 'object' && value.source
    ? String(value.source)
    : fallback;
}

function freshnessForValue(value, fallback = '') {
  return value && typeof value === 'object' && value.freshness
    ? String(value.freshness)
    : fallback;
}

function confidenceForValue(value, fallback = '') {
  return value && typeof value === 'object' && value.confidence
    ? String(value.confidence)
    : fallback;
}

function timestampForValue(value) {
  if (!value || typeof value !== 'object') return 0;
  return value.updatedAt || value.timestamp || value.promptTimestamp || value.aiUpdatedAt || 0;
}

function goalForSummary(session, summary = {}) {
  const candidates = [
    {
      value: summary?.currentTask,
      source: sourceForValue(summary?.currentTask, 'current-task'),
      freshness: freshnessForValue(summary?.currentTask, ''),
      confidence: confidenceForValue(summary?.currentTask, ''),
      updatedAt: timestampForValue(summary?.currentTask),
    },
    {
      value: summary?.intent,
      source: sourceForValue(summary?.intent, 'intent'),
      freshness: freshnessForValue(summary?.intent, ''),
      confidence: confidenceForValue(summary?.intent, ''),
      updatedAt: timestampForValue(summary?.intent),
    },
    {
      value: summary?.summary,
      source: summary?.aiSummary?.source || (summary?.summary ? 'ai-summary' : ''),
      freshness: summary?.aiSummary?.status || '',
      confidence: summary?.summary ? 'medium' : '',
      updatedAt: summary?.aiSummary?.updatedAt || 0,
    },
    {
      value: summary?.displayPrompt,
      source: 'prompt-fallback',
      freshness: 'fallback',
      confidence: 'medium',
      updatedAt: summary?.displayPrompt?.timestamp || summary?.displayPrompt?.updatedAt || 0,
    },
    {
      value: summary?.lastPrompt,
      source: 'prompt-fallback',
      freshness: 'fallback',
      confidence: 'medium',
      updatedAt: summary?.lastPrompt?.timestamp || summary?.lastPrompt?.updatedAt || 0,
    },
    {
      value: session?.label,
      source: 'title-fallback',
      freshness: 'fallback',
      confidence: 'low',
      updatedAt: session?.lastActivity || session?.modifiedAt || session?.createdAt || 0,
    },
  ];

  for (const candidate of candidates) {
    const text = truncateText(cleanGoalText(valueText(candidate.value)), 170);
    if (!text) continue;
    return {
      text,
      source: candidate.source || 'unknown',
      freshness: candidate.freshness || '',
      confidence: candidate.confidence || '',
      updatedAt: candidate.updatedAt || 0,
    };
  }

  return {
    text: '',
    source: 'missing',
    freshness: 'missing',
    confidence: 'low',
    updatedAt: 0,
  };
}

function progressForSummary(summary = {}) {
  const progress = summary?.progress || '';
  const text = truncateText(progressText(progress), 190);
  if (!progress || typeof progress !== 'object') {
    return {
      text,
      source: progress ? 'text' : 'missing',
      phase: '',
      next: '',
      updatedAt: 0,
    };
  }

  return {
    text,
    source: progress.source || (Array.isArray(progress.bullets) && progress.bullets.length ? 'assistant-events' : 'progress'),
    phase: progress.phase || '',
    next: truncateText(progress.next || '', 160),
    updatedAt: progress.updatedAt || 0,
  };
}

function toMs(value) {
  return parseTimeMs(value);
}

function toIso(value, now = Date.now()) {
  const ms = normalizeObservedTimeMs(value, now);
  return ms ? new Date(ms).toISOString() : null;
}

function ageLabel(now, value) {
  const ms = normalizeObservedTimeMs(value, now);
  if (!ms) return '';
  const age = Math.max(0, now - ms);
  if (age < 60 * 1000) return 'just now';
  const minutes = Math.round(age / (60 * 1000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

function normalizeStatus(status) {
  const text = String(status || '').toLowerCase().replace(/[-\s]+/g, '_');
  if (!text) return 'unknown';
  if (text === 'busy' || text === 'active' || text === 'working' || text === 'thinking') return 'running';
  if (text === 'restoring' || text === 'resuming' || text === 'restore_starting' || text === 'restarting') return 'resuming';
  if (text === 'waiting_input') return 'waiting_input';
  if (text === 'waiting_for_input') return 'waiting_input';
  if (['running', 'resuming', 'waiting', 'idle', 'exited', 'unknown'].includes(text)) return text;
  return text;
}

function normalizeProvider(provider) {
  const text = String(provider || '').trim().toLowerCase().replace(/_/g, '-');
  if (!text) return '';
  if (['anthropic', 'claude', 'claude-code'].includes(text)) return 'anthropic';
  if (['openai', 'codex', 'chatgpt'].includes(text)) return 'openai';
  if (['google', 'gemini', 'gemini-cli', 'vertex', 'vertex-ai'].includes(text)) return 'google';
  if (['deepseek', 'deep-seek'].includes(text)) return 'deepseek';
  if (['moonshot', 'moonshot-ai', 'kimi', 'kimi-k2'].includes(text)) return 'moonshot';
  if (['zai', 'z-ai', 'zhipu', 'zhipu-ai'].includes(text)) return 'zai';
  if (['ollama', 'mlx', 'openrouter', 'xai'].includes(text)) return text;
  if (['memda', 'memda'].includes(text)) return 'memda';
  if (['shell', 'terminal', 'local'].includes(text)) return 'shell';
  return text.replace(/[^a-z0-9-]/g, '');
}

function inferProviderFromModel(model) {
  const text = String(model || '').trim().toLowerCase();
  if (!text) return '';
  const prefix = text.match(/^([a-z][a-z0-9_-]+)[/:]/);
  if (prefix) {
    const normalizedPrefix = normalizeProvider(prefix[1]);
    if (normalizedPrefix) return normalizedPrefix;
  }
  if (/^(claude-|opus\b|sonnet\b|haiku\b)/.test(text)) return 'anthropic';
  if (/^(gpt-|o[1-9]|chatgpt|codex)/.test(text)) return 'openai';
  if (/^(gemini-|text-embedding-)/.test(text)) return 'google';
  if (/^deepseek-/.test(text)) return 'deepseek';
  if (/^(kimi-|moonshot-)/.test(text)) return 'moonshot';
  if (/^glm-/.test(text)) return 'zai';
  if (/^(ollama:|llama|mistral|qwen|phi|gemma)/.test(text)) return 'ollama';
  if (/^mlx[:/-]/.test(text)) return 'mlx';
  if (/^grok[-/]/.test(text)) return 'xai';
  return '';
}

function inferProviderFromAgent(agent) {
  const text = String(agent || '').trim().toLowerCase().replace(/_/g, '-');
  if (!text) return '';
  if (text === 'codex') return 'openai';
  if (text === 'claude' || text === 'claude-code' || text === 'claude-desktop') return 'anthropic';
  if (text === 'gemini' || text === 'gemini-cli') return 'google';
  if (text === 'memda' || text === 'memda') return 'memda';
  if (text === 'shell') return 'shell';
  return normalizeProvider(text);
}

function isMemdaOwnedSession(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.memda_owned === true || session.memdaOwned === true) return true;
  if (session.native_memda_session === true || session.nativeMemdaSession === true) return true;
  const explicitProvider = normalizeProvider(session.provider || session.providerId || session._providerId);
  if (explicitProvider === 'memda') return true;
  const explicitAgent = inferProviderFromAgent(session.agentType || session.agent || session.type);
  if (explicitAgent === 'memda') return true;

  // Labels, branches, and worktree names describe the task, not the runtime owner.
  const cmd = String(session.cmd || '').trim().toLowerCase();
  if (cmd === 'memda' || cmd === 'memda coding' || cmd.startsWith('memda coding ')) return true;
  return false;
}

function inferSessionModelProvider(session) {
  if (isMemdaOwnedSession(session)) {
    const memdaProvider = normalizeProvider(session?.memda_model_provider || session?.memdaModelProvider);
    if (memdaProvider) return memdaProvider;
  }
  const explicitModelProvider = normalizeProvider(session?.model_provider || session?.modelProvider);
  if (explicitModelProvider) return explicitModelProvider;
  return inferProviderFromModel(session?.model_id || session?.model);
}

function inferSessionModel(session) {
  if (isMemdaOwnedSession(session)) {
    const memdaModel = session?.memda_model_id || session?.memdaModelId || session?.memda_model || session?.memdaModel;
    if (memdaModel) return memdaModel;
  }
  return session?.model_id || session?.model || '';
}

function inferSessionProvider(session) {
  if (isMemdaOwnedSession(session)) return 'memda';
  /*
   * A session that DECLARES a typed native authority is grouped by its actual CLI agent
   * identity, never by a model-id guess — a codex session that happens to run a claude-looking model
   * is still grouped with codex, and a foreign/unknown authority cannot move the phone's lane
   * grouping either. A payload that omits the typed keys keeps the legacy inference below verbatim.
   */
  const typedNativeAgentType = declaredNativeAgentType(session);
  if (typedNativeAgentType) {
    const fromAgent = inferProviderFromAgent(typedNativeAgentType);
    if (fromAgent) return fromAgent;
  }
  const explicitModelProvider = normalizeProvider(session?.model_provider || session?.modelProvider);
  if (explicitModelProvider) return explicitModelProvider;
  const explicitProvider = normalizeProvider(session?.provider);
  if (explicitProvider && !['memda', 'shell'].includes(explicitProvider)) return explicitProvider;
  const fromModel = inferProviderFromModel(session?.model_id || session?.model);
  if (fromModel) return fromModel;
  if (explicitProvider) return explicitProvider;
  const providerId = normalizeProvider(session?.providerId || session?._providerId);
  if (providerId) return providerId;
  return inferProviderFromAgent(session?.agentType || session?.agent || session?.type);
}

function addIndexEntries(map, item) {
  if (!item || typeof item !== 'object') return;
  for (const key of ['id', 'sessionId', 'ctmSessionId', 'agentSessionId', 'claudeSessionId']) {
    const value = item[key];
    if (value) map.set(String(value), item);
  }
}

function buildIndex(items) {
  const map = new Map();
  for (const item of items || []) addIndexEntries(map, item);
  return map;
}

function lookupForSession(index, session) {
  if (!index || !session) return null;
  const ids = [
    session.id,
    session.sessionId,
    session.ctmSessionId,
    session.agentSessionId,
    session.claudeSessionId,
  ];
  for (const id of ids) {
    if (id && index.has(String(id))) return index.get(String(id));
  }
  return null;
}

function attentionDismissalForSession(session, now = Date.now()) {
  const dismissedAt = normalizeObservedTimeMs(
    session?.attentionDismissedAt ?? session?.attention_dismissed_at,
    now
  );
  const dismissedInputAt = normalizeObservedTimeMs(
    session?.attentionDismissedInputAt ?? session?.attention_dismissed_input_at,
    now
  );
  const lastUserPromptInputAt = normalizeObservedTimeMs(
    session?.lastUserPromptInputAt ?? session?.last_user_prompt_input_at,
    now
  );
  const active = dismissedAt > 0 && (!lastUserPromptInputAt || lastUserPromptInputAt <= dismissedInputAt);
  return { dismissedAt, dismissedInputAt, lastUserPromptInputAt, active };
}

function standupStatusForSession(session) {
  // The status ledger verdict is the only status source. An `unknown`/empty verdict stays `unknown`.
  for (const candidate of [session?.standupStatus, session?.liveStatus]) {
    const normalized = normalizeStatus(candidate);
    if (normalized && normalized !== 'unknown') return normalized;
  }
  return 'unknown';
}

// An unknown count renders no digit (the count readers live in lib/git-count-values.js).
function worktreeEvidence(worktree) {
  if (!worktree) return '';
  const { untrackedFiles, trackedDirtyFiles, localCommits } = worktreeCounts(worktree);
  const parts = [];
  if (trackedDirtyFiles) parts.push(`${trackedDirtyFiles} dirty`);
  if (untrackedFiles) parts.push(`${untrackedFiles} untracked`);
  if (localCommits) parts.push(worktree.isMain ? `${localCommits} local` : `${localCommits} unmerged`);
  if (!parts.length && worktree.summary) parts.push(worktree.summary);
  return parts.length ? `worktree ${parts.join(', ')}` : '';
}

function hasReviewableWork(session, summaryText, progress) {
  const worktree = session?.worktreeStatus || session?.worktree || null;
  if (worktree) {
    if (worktree.needsAttention) return true;
    const trackedDirtyFiles = worktree.trackedDirtyFiles != null
      ? Number(worktree.trackedDirtyFiles || 0)
      : Math.max(0, Number(worktree.dirtyFiles || 0) - Number(worktree.untrackedFiles || 0));
    if (trackedDirtyFiles > 0) return true;
    if (Number(worktree.unmergedCommits || 0) > 0) return true;
    if (Number(worktree.unpushedCommits || 0) > 0) return true;
  }
  const text = `${summaryText || ''} ${progressText(progress)}`.toLowerCase();
  return /\b(done|completed|complete|verified|passed|ready for review|all work done)\b/.test(text);
}

function hasFailureSignal(summaryText, progress) {
  const text = `${summaryText || ''} ${progressText(progress)}`.toLowerCase();
  return /\b(cannot proceed|blocked|blocker|stuck|permission denied|fatal|panic|segmentation fault|uncaught|unhandled exception|traceback|command failed|build failed|tests? failed|npm err!)\b/.test(text);
}

function attentionForSession(session, summary) {
  return normalizeAttention(summary?.attention || session?.attention || null);
}

function prependEvidence(evidence, items) {
  const out = [];
  for (const item of items || []) {
    const text = truncateText(item, 90);
    if (text && !out.some(existing => existing.toLowerCase() === text.toLowerCase())) out.push(text);
  }
  for (const item of evidence || []) {
    const text = truncateText(item, 90);
    if (text && !out.some(existing => existing.toLowerCase() === text.toLowerCase())) out.push(text);
  }
  return out.slice(0, 5);
}

function compactSearchText(value, max = SEARCH_SNIPPET_TEXT_LIMIT) {
  if (value == null) return '';
  const raw = Array.isArray(value)
    ? value.filter(Boolean).join(' ')
    : (typeof value === 'object' ? valueText(value) : String(value));
  const text = truncateText(raw, max);
  if (!max || text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3)).trimEnd()}...`;
}

function addSearchPart(parts, value, max = SEARCH_SNIPPET_TEXT_LIMIT) {
  const text = compactSearchText(value, max);
  if (!text) return;
  const lower = text.toLowerCase();
  if (parts.some(item => item.toLowerCase() === lower)) return;
  parts.push(text);
}

function addSearchSnippet(snippets, field, value, max = SEARCH_SNIPPET_TEXT_LIMIT) {
  const text = compactSearchText(value, max);
  if (!text) return;
  const lowerField = String(field || '').toLowerCase();
  const lowerText = text.toLowerCase();
  if (snippets.some(item => item.field.toLowerCase() === lowerField && item.text.toLowerCase() === lowerText)) return;
  snippets.push({ field: String(field || 'Match'), text });
}

function buildCardSearchPayload({ session, summary = {}, card }) {
  const parts = [];
  const snippets = [];
  const add = (value, max) => addSearchPart(parts, value, max);
  const snippet = (field, value, max) => addSearchSnippet(snippets, field, value, max);

  [
    card.title,
    card.agent,
    card.provider,
    card.model,
    card.cwd,
    card.project,
    card.branch,
    card.status,
    card.lane,
    card.actionKind,
    card.actionLabel,
    card.recommendation,
    card.goal,
    card.intent,
    card.progressSummary,
    card.progressNext,
    card.progressPhase,
    session?.label,
    session?.cmd,
    summary?.summary,
    summary?.currentTask,
    summary?.intent,
    summary?.displayPrompt,
    summary?.lastPrompt,
    summary?.latestPrompt,
    summary?.aiSummary,
    summary?.progress?.summary,
    summary?.progress?.next,
    ...(card.evidence || []),
  ].forEach(value => add(value));

  snippet('Title', card.title);
  snippet('Goal', card.goal || card.intent);
  snippet('Progress', card.progressSummary || card.progress);
  snippet('Next', card.progressNext);
  snippet('Recommendation', card.recommendation);

  const recentTurns = Array.isArray(summary?.recentTurns)
    ? summary.recentTurns.slice(-SEARCH_RECENT_TURN_LIMIT)
    : [];
  for (const turn of recentTurns) {
    const role = turn?.role === 'assistant' ? 'Assistant' : turn?.role === 'user' ? 'User' : '';
    if (!role) continue;
    snippet(role, turn.text);
    add(`${role}: ${compactSearchText(turn.text, 500)}`, 560);
  }

  const searchText = compactSearchText(parts.join(' '), SEARCH_TEXT_LIMIT);
  return {
    searchText,
    searchSnippets: snippets.slice(0, SEARCH_SNIPPET_LIMIT),
  };
}

function baseEvidence({ session, status, summary, now, intentText, progress, goalSource }) {
  const evidence = [];
  if (status === 'waiting_input') evidence.push('waiting input');
  else if (status === 'waiting') evidence.push('waiting');
  else if (status === 'resuming') evidence.push('resuming');
  else if (status === 'running') evidence.push('running');
  const branch = session?.branch || session?.gitBranch || session?.worktreeStatus?.branch || '';
  if (branch) evidence.push(`branch ${branch}`);
  const wtEvidence = worktreeEvidence(session?.worktreeStatus || session?.worktree);
  if (wtEvidence) evidence.push(wtEvidence);
  const age = ageLabel(now, latestActivity(session, summary, now));
  if (age) evidence.push(`last activity ${age}`);
  const promptBacked = [goalSource, summary?.currentTask?.source, summary?.intent?.source]
    .some(source => ['latest-prompt', 'prompt-fallback'].includes(source));
  if (intentText && promptBacked) {
    evidence.push(`prompt: ${truncateText(intentText, 80)}`);
  }
  const progressPhase = progress && typeof progress === 'object' ? progress.phase : '';
  if (progressPhase && !['unknown', status].includes(String(progressPhase))) {
    evidence.push(`phase ${progressPhase}`);
  }
  return evidence.slice(0, 5);
}

function latestActivity(session, summary, now = Date.now()) {
  const values = [
    summary?.lastActivity,
    summary?.progress?.updatedAt,
    summary?.currentTask?.updatedAt,
    summary?.currentTask?.timestamp,
    summary?.currentTask?.promptTimestamp,
    summary?.intent?.updatedAt,
    summary?.aiSummary?.updatedAt,
    session?.lastPtyActivity,
    session?.lastActivity,
    session?.modifiedAt,
    session?.fileModifiedAt,
    session?.createdAt,
  ];
  return latestObservedTimeMs(values, now);
}

function latestAgentOutput(session, summary, status, now = Date.now()) {
  const recentAssistantTurns = Array.isArray(summary?.recentTurns)
    ? summary.recentTurns
        .filter(turn => turn?.role === 'assistant')
        .map(turn => turn.timestamp || turn.updatedAt || turn.createdAt)
    : [];
  const values = [
    summary?.progress?.updatedAt,
    summary?.progress?.timestamp,
    session?.lastAgentOutputAt,
    session?.lastPtyActivity,
    status?.lastAgentOutputAt,
    status?.lastPtyActivity,
    ...(String(status?.status || '').toLowerCase() === 'running' ? [status?.lastActivity] : []),
    ...recentAssistantTurns,
  ];
  return latestObservedTimeMs(values, now);
}

function classifySessionStandup(session, signals = {}, now = Date.now()) {
  const summary = signals.summary || {};
  const streamStatus = signals.status || {};
  let status = standupStatusForSession(session);
  const goal = goalForSummary(session, summary);
  const intentString = goal.text;
  const progress = summary.progress || '';
  const progressInfo = progressForSummary(summary);
  const progressString = progressInfo.text;
  const summaryText = valueText(summary.summary) || intentString;
  const lastActivityMs = latestActivity(session, summary, now);
  const lastAgentOutputMs = latestAgentOutput(session, summary, streamStatus, now);
  const ageMs = lastActivityMs ? Math.max(0, now - lastActivityMs) : null;
  const resumePrompt = session?.resume?.schemaVersion === 2 && session.resume.phase === 'awaiting_user'
    ? session.resume.prompt
    : null;
  const waitingReason = session?.waitingReason
    || (resumePrompt ? (resumePrompt.kind || 'input') : '')
    || streamStatus?.reason
    || summary?.statusEvidence?.[0]
    || '';
  const waitingForInputMs = normalizeObservedTimeMs(
    session?.waitingForInputAt
      || session?.waitingAt
      || streamStatus?.waitingForInputAt
      || streamStatus?.waitingAt,
    now
  );
  const reviewable = hasReviewableWork(session, summaryText, progress);
  const attention = attentionForSession(session, summary);
  const hasStructuredAttention = !!(summary?.attention || session?.attention);
  const attentionSeverity = attention?.severity || 'none';
  const failed = attentionSeverity === 'failure'
    || (!hasStructuredAttention && hasFailureSignal(summaryText, progress));
  const warning = attentionSeverity === 'warning';
  const isWaiting = status === 'waiting_input' || status === 'waiting';
  const isRunning = status === 'running' || status === 'busy';
  const isResuming = status === 'resuming';

  const wait = session?.wait !== undefined ? (session.wait && typeof session.wait === 'object' ? session.wait : null) : waitProjection({
    waitingForInput: !!session?.waitingForInput || !!resumePrompt || isWaiting,
    waitingReason: session?.waitingReason || (resumePrompt ? (resumePrompt.kind || 'input') : ''),
    waitingMessage: session?.waitingMessage || (resumePrompt ? String(resumePrompt.title || resumePrompt.text || resumePrompt.question || resumePrompt.label || '') : ''),
    waitingForInputAt: session?.waitingForInputAt || session?.waitingAt || null, waitingLiveConfirmed: null,
    restoreInterrupted: !!(session?.restoreInterrupted || session?.restore_interrupted), approvalAttention: session?.approvalAttention || null,
  });

  let lane = 'continue_later';
  let actionKind = 'resume';
  let actionLabel = 'Continue';
  let recommendation = 'Session is idle; reuse this context when you have the next instruction.';
  let confidence = 'medium';

  if (isWaiting) {
    lane = 'needs_user';
    actionLabel = 'Respond';
    confidence = 'high';
    ({ actionKind, recommendation } = standupActionForWait(wait));
    // The Needs-You lane otherwise carries no CTM-attempt info
    // when auto-approve failed to deliver — a delivery_blocked attention
    // frame means CTM already tried and could not, not merely "no input yet".
    // The real standup pipeline (server.js ~:22879 standupSession = {...payload}
    // built from _sessionPayload) exposes the attention frame as the PUBLIC
    // payload shape `session.approvalAttention.state` (server.js ~:56048
    // `approvalAttention: _approvalAttentionFrame(s.id)` -> {seq, state}) —
    // `session._approvalAttentionState` is the private field
    // lib/approval-attention-state.js sets on the live Session object itself,
    // which the standup snapshot never forwards. Read the payload shape
    // first; fall back to the live-session field only for a caller that
    // hands classifySessionStandup a raw Session object directly.
    const deliveryBlocked = session?.approvalAttention?.state || session?._approvalAttentionState;
    if (wait?.kind === 'approval' && deliveryBlocked && deliveryBlocked.kind === 'delivery_blocked') {
      actionKind = 'approval_undelivered';
      const reasonText = APPROVAL_REASON[deliveryBlocked.reasonCode]?.text || '';
      recommendation = reasonText
        ? `Auto-approve could not deliver: ${reasonText}`
        : 'Auto-approve could not deliver this approval — it needs your review.';
    }
  } else if (isRunning) {
    lane = 'running';
    actionKind = 'watch';
    actionLabel = 'Open';
    recommendation = 'Work is still running; no operator action is needed yet.';
    confidence = 'high';
  } else if (isResuming) {
    lane = 'continue_later';
    actionKind = 'watch';
    actionLabel = 'Open';
    recommendation = 'CTM is restoring this session after restart; it will return to idle unless new provider output arrives.';
    confidence = 'medium';
  } else if (reviewable) {
    lane = 'ready_review';
    actionKind = 'review';
    actionLabel = 'Review';
    recommendation = 'Review the session output or finish the worktree changes.';
    confidence = session?.worktreeStatus ? 'high' : 'medium';
  } else if (ageMs != null && ageMs > STALE_AFTER_MS) {
    lane = 'continue_later';
    actionKind = 'resume';
    actionLabel = 'Resume';
    recommendation = 'Session is quiet; resume it only if this preserved context is still useful.';
    confidence = 'medium';
  }

  let evidence = baseEvidence({ session, status, summary, now, intentText: intentString, progress, goalSource: goal.source });
  if ((failed || warning) && attention?.evidence?.length) {
    evidence = prependEvidence(evidence, attention.evidence);
  }
  if (failed && !isRunning && !evidence.some(item => /failed|blocked|blocker|error|failure/i.test(item))) {
    evidence.unshift('possible blocker');
  }
  if (warning && !isRunning && !evidence.some(item => /warn|caution|risk|attention/i.test(item))) {
    evidence.unshift('warning');
  }

  const dismissal = attentionDismissalForSession(session, now);
  let dismissedToIdle = false;
  if (dismissal.active && lane === 'needs_user') {
    dismissedToIdle = true;
    lane = 'continue_later';
    status = 'idle';
    actionKind = 'resume';
    actionLabel = 'Open';
    recommendation = 'Dismissed from Needs You; open when ready or send a new prompt to continue.';
    confidence = confidence === 'high' ? 'medium' : confidence;
    if (!evidence.some(item => String(item || '').toLowerCase() === 'dismissed')) {
      evidence.unshift('dismissed');
    }
  }

  const title = cardTitleText(session?.label, [summary?.displayPrompt, summary?.lastPrompt, intentString], session?.id);
  const provider = inferSessionProvider(session);
  /*
   * The card's model text and provider come from the SAME shared presentation the desktop chip
   * and phone sheet use. A typed authority that cannot establish a model for THIS owner yields no
   * current attribution at all (empty text, null provider) — never a raw historical id — while a
   * matching partial/restored/unavailable ledger stays as a clearly qualified last-observed value.
   * A payload with no typed authority keeps the previous inference untouched.
   *
   * `typedAuthority` is non-null exactly when a declared authority exists (the bounded projection
   * returns null only for a payload that declares none), so the provider branch below is the original
   * `declaredAuthority ? ... : inferSessionModelProvider(session)`.
   */
  const { typedAuthority, cardLedger, presentedModel } = resolveStandupModelPresentation(session);
  const rawModel = inferSessionModel(session);
  const modelProvider = typedAuthority
    ? ((presentedModel && presentedModel.providerId) || null)
    : inferSessionModelProvider(session);
  const nativeMemdaSession = session?.native_memda_session === true
    || session?.nativeMemdaSession === true
    || session?.type === 'memda';
  const memdaOwned = session?.memda_owned === true
    || session?.memdaOwned === true
    || isMemdaOwnedSession(session);
  const sessionType = session?.session_type || session?.sessionType || session?.runtime_type || session?.runtimeType || session?.type || '';
  const activeCtmSession = session?.activeCtmSession === true
    || session?.active_ctm_session === true
    || session?.runtimeActive === true
    || session?.runtime_active === true;
  // Deferred placeholder = present in the CTM map but with no live PTY yet (post-restart,
  // awaiting on-demand resume). The phone offers "Activate on Mac" for these. terminalLive
  // is the authoritative PTY-presence signal; restoreDeferred narrows it to the resumable case.
  const terminalLive = session?.terminalLive === true
    || session?.terminal_live === true
    || (activeCtmSession && session?.restoreDeferred !== true && session?.restore_deferred !== true);
  const restoreDeferred = (session?.restoreDeferred === true || session?.restore_deferred === true) && !terminalLive;
  const activationPending = (session?.activationPending === true || session?.activation_pending === true) && !terminalLive;
  const lifecycleState = String(session?.lifecycleState || session?.lifecycle_state || (restoreDeferred ? 'deferred' : 'live')).toLowerCase();
  const lifecyclePinned = session?.lifecyclePinned === true || session?.lifecycle_pinned === true;
  const wakeQueued = session?.wakeQueued === true || session?.wake_queued === true;
  const wakeQueuePosition = Math.max(0, Number(session?.wakeQueuePosition ?? session?.wake_queue_position) || 0);
  const rawIdleMin = session?.idleMin ?? session?.idle_min;
  const idleMin = rawIdleMin == null ? null : Math.max(0, Math.floor(Number(rawIdleMin) || 0));
  const rssMB = lifecycleState === 'exited'
    ? 0
    : Math.max(0, Number(session?.rssMB ?? session?.rss_mb) || 0);
  const attentionAtMs = attention && attention.severity !== 'none'
    ? normalizeObservedTimeMs(attention.updatedAt || attention.createdAt || summary?.attention?.updatedAt || summary?.attention?.createdAt, now)
    : 0;
  const needsUserAtMs = lane === 'needs_user'
    ? ((status === 'waiting_input' || status === 'waiting') ? (waitingForInputMs || lastActivityMs) : (attentionAtMs || lastActivityMs))
    : 0;

  const card = {
    id: session?.id || session?.sessionId || '',
    agentSessionId: session?.agentSessionId || session?.claudeSessionId || null,
    title,
    titleView: resolvePayloadTitleView(session, session),
    agent: session?.agentType || session?.agent || session?.type || 'session',
    provider,
    type: session?.type || sessionType || '',
    session_type: sessionType || '',
    runtime_type: session?.runtime_type || session?.runtimeType || session?.type || '',
    activeCtmSession,
    active_ctm_session: activeCtmSession,
    runtimeActive: activeCtmSession,
    runtime_active: activeCtmSession,
    terminalLive,
    terminal_live: terminalLive,
    restoreDeferred,
    restore_deferred: restoreDeferred,
    activationPending,
    activation_pending: activationPending,
    lifecycleState,
    lifecycle_state: lifecycleState,
    lifecyclePinned,
    lifecycle_pinned: lifecyclePinned, wakeFailure: session?.wakeFailure ?? session?._wakeFailure ?? null, wakeEpoch: Number(session?.wakeEpoch ?? session?._wakeEpoch ?? 0) || 0,
    wakeQueued,
    wake_queued: wakeQueued,
    wakeQueuePosition,
    wake_queue_position: wakeQueuePosition,
    idleMin,
    idle_min: idleMin,
    rssMB,
    rss_mb: rssMB,
    memda_owned: !!memdaOwned,
    memdaOwned: !!memdaOwned,
    native_memda_session: !!nativeMemdaSession,
    nativeMemdaSession: !!nativeMemdaSession,
    agentMode: session?.agentMode || session?.agent_mode || null,
    // One worker tree, two screens: the phone home list nests
    // workers under their lead with the same rule as the desktop sidebar.
    agentRole: String(session?.agentRole || session?.agent_role || '').trim(),
    parentAgentSessionId: String(session?.parentAgentSessionId || session?.parent_agent_session_id || '').trim(),
    workerFailure: session?.worker_failure && typeof session.worker_failure === 'object' ? session.worker_failure : null,
    // Phone parity: the derived native list rides
    // the standup card so the phone nests native rows under the same lead as the desktop.
    nativeSubagents: session?.native_subagents && typeof session.native_subagents === 'object' ? session.native_subagents : null,
    // _sessionPayload output (not the raw session): workers only, so non-worker cards stay unchanged. The worker-only spread carries `worker_route_decision` — the snake_case key _sessionPayload itself emits (server/parts/44-session-payload.js:433) — so the phone card can wear the off-pick chip and a non-worker card keeps exactly its previous keys. Line-count-neutral: lib/session-standup.js is at its frozen 1151-line ceiling.
    ...(String(session?.agentRole || session?.agent_role || '') === 'worker' ? { workerTerminal: session?.workerTerminal === true, worker_route_decision: session?.worker_route_decision || session?.meta?.worker_route_decision || null } : {}),
    agentKind: session?.agentKind || session?.agent_kind || (memdaOwned && !nativeMemdaSession ? 'memda-coding' : null),
    taskType: session?.taskType || session?.task_type || (memdaOwned && !nativeMemdaSession ? 'coding' : null),
    modelProvider,
    model: rawModel,
    model_state: cardLedger,
    // Phone parity: the desktop chip reads session.meta.lead_route and shows
    // "… via gateway"; the phone card carries the same { route_id, model } so model-sheet.js can render it.
    lead_route: session?.meta?.lead_route || session?.lead_route || null,
    // Phone parity: the Delegate detail's "Subagents:" line reads this launch-time pick.
    subagent_pick: session?.meta?.subagent_pick || session?.subagent_pick || null,
    cwd: session?.cwd || '',
    project: session?.project || session?.cwd || '',
    branch: session?.branch || session?.gitBranch || session?.worktreeStatus?.branch || '',
    status,
    lane,
    actionKind,
    actionLabel,
    recommendation,
    confidence,
    evidence,
    wait, approvalAttention: session?.approvalAttention && typeof session.approvalAttention === 'object' ? session.approvalAttention : null,
    attention: attention && attention.severity !== 'none' ? attention : null,
    goal: goal.text,
    goalSource: goal.source,
    goalFreshness: goal.freshness,
    goalConfidence: goal.confidence,
    intent: intentString,
    progressSummary: progressString,
    progressSource: progressInfo.source,
    progressPhase: progressInfo.phase,
    progressNext: progressInfo.next,
    progress: progressString,
    createdAt: toIso(session?.createdAt, now),
    lastActivity: toIso(lastActivityMs, now),
    lastAgentOutputAt: toIso(lastAgentOutputMs, now),
    waitingForInputAt: toIso(waitingForInputMs, now),
    needsUserAt: toIso(needsUserAtMs, now),
    attentionDismissedAt: toIso(dismissal.dismissedAt, now),
    attentionDismissedInputAt: toIso(dismissal.dismissedInputAt, now),
    lastUserPromptInputAt: toIso(dismissal.lastUserPromptInputAt, now),
    attentionDismissedActive: dismissal.active,
    dismissedToIdle,
    dismissedToReady: dismissedToIdle,
    ageMs,
    worktree: session?.worktreeStatus || session?.worktree || null,
    worktreeStatus: session?.worktreeStatus || session?.worktree || null,
    capabilities: session?.agentCapabilities || session?.capabilities || {},
    resume: session?.resume?.schemaVersion === 2 ? session.resume : null, program: session?.program || null, // A fanned-in box row keeps its own stamp
    priority: LANE_ORDER.get(lane) ?? 99, backgroundWork: session?.backgroundWork || null, statusReason: session?.statusReason || '',
    verdictAt: Number(session?.verdictAt) || Number(session?.liveStatusAt) || 0,
    // The machine tag rides the card IFF the input session carries
    // it. `_buildStandupSnapshot` stamps local standup sessions EMPTY and remote (box) sessions with
    // the registry values, but ONLY when at least one machine is registered — so a zero-machine hub
    // adds no key here and its snapshot stays byte-identical to the earlier output.
    ...(session && Object.prototype.hasOwnProperty.call(session, 'machine') ? {
      machine: String(session.machine == null ? '' : session.machine).trim(),
      machineName: String(session.machineName == null ? '' : session.machineName).trim(),
      machineHealth: String(session.machineHealth == null ? '' : session.machineHealth).trim(), machineSelf: !!(session && session.machineSelf), // The self flag rides WITH its machine tag (public/m/box-self.js reads it); absent -- not `false` -- on a machine-less hub, whose bytes stay unchanged
    } : {}),
  };
  // The card's bounded own/null authority fields and its shared model label, applied to THIS card
  // object after it is built (see applyStandupModelAuthority in ./coding-session-model-public).
  applyStandupModelAuthority(card, typedAuthority, rawModel);
  return {
    ...card,
    bucket: SessionHomeBuckets.bucketForRow(card, now).bucket,
    ...buildCardSearchPayload({ session, summary, card }),
  };
}

const ACTION_ORDER = {
  approval_needed: 0,
  choice_needed: 0,
  needs_input: 1,
  investigate: 2,
  warning: 3,
  review: 4,
  watch: 5,
  resume: 6,
  archive: 7,
};

function compareActionKind(a, b) {
  const ao = ACTION_ORDER[a.actionKind] ?? 99;
  const bo = ACTION_ORDER[b.actionKind] ?? 99;
  return ao - bo;
}

function compareCreatedAt(a, b) {
  const createdA = toMs(a.createdAt);
  const createdB = toMs(b.createdAt);
  if (createdA || createdB) {
    if (createdA !== createdB) return (createdA || Number.MAX_SAFE_INTEGER) - (createdB || Number.MAX_SAFE_INTEGER);
  }
  return 0;
}

function compareTitle(a, b) {
  const titleCmp = String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' });
  if (titleCmp) return titleCmp;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

function compareAgentOutput(a, b) {
  const agentA = toMs(a.lastAgentOutputAt);
  const agentB = toMs(b.lastAgentOutputAt);
  return agentA !== agentB ? (agentB || 0) - (agentA || 0) : 0;
}

function compareNeedsUserFreshness(a, b) {
  const visibleA = toMs(a.needsUserAt) || toMs(a.waitingForInputAt) || toMs(a.lastActivity);
  const visibleB = toMs(b.needsUserAt) || toMs(b.waitingForInputAt) || toMs(b.lastActivity);
  return visibleA !== visibleB ? (visibleB || 0) - (visibleA || 0) : 0;
}

function sortCards(a, b) {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.lane === 'needs_user' && b.lane === 'needs_user') {
    return compareNeedsUserFreshness(a, b)
      || compareActionKind(a, b)
      || compareAgentOutput(a, b)
      || compareCreatedAt(a, b)
      || compareTitle(a, b);
  }
  return compareAgentOutput(a, b)
    || compareActionKind(a, b)
    || compareCreatedAt(a, b)
    || compareTitle(a, b);
}

// Flag gate. Default ON (`!== '0'` — a missing/unset var is enabled, matching this
// repo's house convention for shipped-default-on flags). Takes an env-like object rather than
// reading process.env directly so the gate itself is unit-testable without mutating real
// process.env (test hygiene: never set process.env at module top level) and so the caller can
// read it fresh on every call — no value is cached at module load.
function isStandupStartupTaskSeedEnabled(env = process.env) {
  return env?.CTM_OVERVIEW_STANDUP_SEED_DB !== '0';
}

// The Overview's corpus is otherwise limited to whatever has already registered
// in the in-memory sessions map — during a boot restore window,
// or for any session the DB knows about but the process hasn't (re)registered, that map
// under-represents the durable catalog. A startup-task row is the same durable record boot
// restore itself iterates (db.listStartupTasks()); turn it into a session-shaped object the
// existing classifier can run through unmodified, so a "seeded" card gets exactly the same
// lane/priority logic as a live one — just starting from persisted metadata instead of a
// live stream.
function startupTaskPlaceholderSession(task, titleInfo) {
  if (!task) return null;
  const id = String(task.session_id || task.ctm_session_id || '').trim();
  if (!id) return null;
  const placeholder = {
    id,
    label: String(titleInfo?.title || '').trim() || task.label || '', // Durable ctm_sessions title; echo only if no row
    cmd: task.cmd || '',
    cwd: task.cwd || '',
    project: task.cwd || '',
    branch: task.branch || '',
    type: task.type || 'pty',
    agentType: task.type || 'pty',
    agentSessionId: task.agent_session_id || task.claude_session_id || null,
    createdAt: task.created_at || null,
    // latestActivity() falls back through these in order; a DB row only has coarse
    // heartbeat/activity timestamps, never a live PTY signal. last_heartbeat is a liveness
    // poll rewritten every maintenance tick for every live session — it is deliberately NOT
    // read here: it would make every live session read as freshly touched.
    lastActivity: SIDEBAR_ACTIVITY_TRUTH_ENABLED
      ? (task.last_meaningful_activity_at || task.created_at || null)
      : (task.last_meaningful_activity_at || task.last_heartbeat || task.created_at || null),
    // Deferred placeholder = present in the DB catalog but not (yet) a live PTY. Mirrors the
    // exact restoreDeferred/terminalLive contract classifySessionStandup already applies to
    // in-memory sessions still awaiting on-demand resume (see lib/session-standup.js:770-773).
    terminalLive: false,
    terminal_live: false,
    restoreDeferred: true,
    restore_deferred: true,
    activeCtmSession: false,
    active_ctm_session: false,
    runtimeActive: false,
    runtime_active: false,
  };
  // The native-only placeholder envelope (see decorateNativePlaceholderModelAuthority in
  // ./coding-session-model-public: a shell or Memda placeholder still receives no envelope at all).
  decorateNativePlaceholderModelAuthority(placeholder);
  return placeholder;
}

// Returns only the NEW placeholder cards a set of startup-task rows would add — i.e. rows
// whose session_id isn't already covered by `existingSessions` (a live in-memory session, or
// a startup task appearing more than once). Callers union the result onto their live session
// list; kept separate (rather than mutating/returning a merged array) so the server can push
// each placeholder through the same standupPairs/attention wiring live sessions use.
function selectUnmatchedStartupTaskPlaceholders(existingSessions, startupTasks, titlesForIds) {
  const seen = new Set();
  for (const session of existingSessions || []) {
    const id = String(session?.id || session?.sessionId || '').trim();
    if (id) seen.add(id);
  }
  const titlesById = typeof titlesForIds === 'function' ? titlesForIds((startupTasks || []).map((t) => t?.session_id || t?.ctm_session_id).filter(Boolean)) : null; // ONE batched read, never per row
  const placeholders = [];
  for (const task of startupTasks || []) {
    const placeholder = startupTaskPlaceholderSession(task, titlesById?.get?.(task?.session_id || task?.ctm_session_id));
    if (!placeholder || seen.has(placeholder.id)) continue;
    seen.add(placeholder.id);
    placeholders.push(placeholder);
  }
  return placeholders;
}

// The statuses a REMOTE (box) session row can carry that mean its PTY is live. A row
// whose box reports a parked/exited/stopped look (the sync-mirror or last-good degradation) is not
// live. The hub never consults a LOCAL PTY helper for these rows — they are not on this host.
const REMOTE_ROW_LIVE_STATUSES = new Set([
  'running', 'busy', 'active', 'working', 'thinking',
  'waiting_input', 'waiting_for_input', 'waiting',
  'resuming', 'restoring', 'restarting',
]);

/** The box's own liveness for a remote catalog row (never a local PTY check). */
function remoteRowTerminalLive(row) {
  // The row's OWN status decides when it carries one (a live reachable box row, or the at-rest
  // mirror's 'parked'); the boolean flags are only a fallback for a row that has no status.
  const status = String(row?.standupStatus || row?.liveStatus || row?.status || row?.lifecycleState || '')
    .trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (status) return REMOTE_ROW_LIVE_STATUSES.has(status);
  return row?.terminalLive === true || row?.terminal_live === true
    || row?.activeCtmSession === true || row?.active_ctm_session === true
    || row?.runtimeActive === true || row?.runtime_active === true;
}

/**
 * A session-shaped object for one row of `remoteMachineCatalog.remoteRows()`, ready for
 * the same `classifySessionStandup` the local sessions map goes through (`summary: null` — a box row
 * has no local stream summary). Liveness comes from the row's OWN status; no local PTY helper runs.
 *
 * @param {object} row a remote catalog row (already machine-tagged by remoteRows())
 * @param {{instanceId?: string, displayName?: string, health?: string}} [machineFacts] fallback tag
 */
function remoteStandupSession(row, machineFacts = {}) {
  const source = row && typeof row === 'object' ? row : {};
  const terminalLive = remoteRowTerminalLive(source);
  const rawStatus = String(source.standupStatus || source.liveStatus || source.status || '').trim();
  const standupStatus = rawStatus
    ? rawStatus.toLowerCase().replace(/[-\s]+/g, '_')
    : (terminalLive ? 'running' : 'parked');
  return {
    ...source,
    machine: String(source.machine || machineFacts.instanceId || '').trim(),
    machineName: String(source.machineName || machineFacts.displayName || '').trim(),
    machineHealth: String(source.machineHealth || machineFacts.health || '').trim(),
    terminalLive,
    terminal_live: terminalLive,
    activeCtmSession: terminalLive,
    active_ctm_session: terminalLive,
    runtimeActive: terminalLive,
    runtime_active: terminalLive,
    standupStatus,
  };
}

function buildSessionStandupSnapshot({ sessions = [], summaries = [], statuses = [], now = Date.now() } = {}) {
  const summaryIndex = buildIndex(summaries);
  const statusIndex = buildIndex(statuses);
  const cards = sessions
    .map(session => classifySessionStandup(session, {
      summary: lookupForSession(summaryIndex, session),
      status: lookupForSession(statusIndex, session),
    }, now))
    .filter(card => card.id)
    .sort(sortCards);

  const counts = { total: cards.length };
  for (const lane of LANE_DEFS) counts[lane.id] = 0;
  for (const card of cards) counts[card.lane] = (counts[card.lane] || 0) + 1;

  const lanes = LANE_DEFS.map(lane => ({
    ...lane,
    count: counts[lane.id] || 0,
    sessions: cards.filter(card => card.lane === lane.id),
  }));

  return {
    generatedAt: new Date(now).toISOString(),
    counts,
    bucketCounts: SessionHomeBuckets.countBuckets(cards, now),
    lanes,
    sessions: require('./program/payload-program').annotateProgramRows(cards, {}), // Phone standup cards carry `program` (`null` for a non-member). The lanes above share these very objects, and lib/standup-incremental.js hashes every non-volatile card key, so a card whose only change is `program` is re-sent.
  };
}

module.exports = {
  LANE_DEFS,
  classifySessionStandup,
  buildSessionStandupSnapshot,
  cardTitleText,
  isMemdaOwnedSession,
  startupTaskPlaceholderSession,
  selectUnmatchedStartupTaskPlaceholders,
  isStandupStartupTaskSeedEnabled,
  remoteRowTerminalLive,
  remoteStandupSession,
  _private: {
    normalizeStatus,
    normalizeProvider,
    inferProviderFromModel,
    inferSessionModel,
    inferSessionModelProvider,
    inferSessionProvider,
    isMemdaOwnedSession,
    standupStatusForSession,
    latestActivity,
    latestAgentOutput,
    truncateText,
    hasFailureSignal,
    attentionDismissalForSession,
  },
};

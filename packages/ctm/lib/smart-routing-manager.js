'use strict';

const AUTO_ROUTING_MODES = Object.freeze({
  MODELS: 'models',
  AGENTS: 'agents',
  MIXED: 'mixed',
  MANAGER: 'manager',
});

const MODE_ALIASES = Object.freeze({
  auto: AUTO_ROUTING_MODES.MODELS,
  model: AUTO_ROUTING_MODES.MODELS,
  models: AUTO_ROUTING_MODES.MODELS,
  'session-models': AUTO_ROUTING_MODES.MODELS,
  'in-session-models': AUTO_ROUTING_MODES.MODELS,
  agent: AUTO_ROUTING_MODES.AGENTS,
  agents: AUTO_ROUTING_MODES.AGENTS,
  'session-agents': AUTO_ROUTING_MODES.AGENTS,
  'in-session-agents': AUTO_ROUTING_MODES.AGENTS,
  mix: AUTO_ROUTING_MODES.MIXED,
  mixed: AUTO_ROUTING_MODES.MIXED,
  'models-agents': AUTO_ROUTING_MODES.MIXED,
  'agents-models': AUTO_ROUTING_MODES.MIXED,
  manager: AUTO_ROUTING_MODES.MANAGER,
  'session-manager': AUTO_ROUTING_MODES.MANAGER,
  'active-session-manager': AUTO_ROUTING_MODES.MANAGER,
  'option-1': AUTO_ROUTING_MODES.MODELS,
  option1: AUTO_ROUTING_MODES.MODELS,
  'option-2': AUTO_ROUTING_MODES.AGENTS,
  option2: AUTO_ROUTING_MODES.AGENTS,
  'option-3': AUTO_ROUTING_MODES.MIXED,
  option3: AUTO_ROUTING_MODES.MIXED,
  'option-4': AUTO_ROUTING_MODES.MANAGER,
  option4: AUTO_ROUTING_MODES.MANAGER,
});

const AGENT_ALIASES = Object.freeze({
  any: '',
  all: '',
  auto: '',
  '': '',
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  openai: 'codex',
  memda: 'memda',
  'memda': 'memda',
  memda: 'memda',
});

const STOP_WORDS = new Set([
  'about', 'after', 'again', 'agent', 'agents', 'also', 'and', 'are', 'ask',
  'best', 'but', 'can', 'code', 'coding', 'current', 'debug', 'different',
  'does', 'done', 'fix', 'for', 'from', 'get', 'give', 'go', 'has', 'have',
  'how', 'into', 'issue', 'latest', 'make', 'manager', 'need', 'now', 'option',
  'please', 'prompt', 'continue', 'route', 'routing', 'send', 'session', 'smart', 'tell',
  'test', 'that', 'the', 'this', 'through', 'use', 'using', 'what', 'when',
  'where', 'with', 'work', 'working', 'would', 'you',
]);

const STICKY_ROUTE_TTL_MS = 15 * 60 * 1000;

function normalizeAutoRoutingMode(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  return MODE_ALIASES[raw] || AUTO_ROUTING_MODES.MODELS;
}

function normalizeAgentFilter(value) {
  const raw = String(value || '').trim().toLowerCase();
  return AGENT_ALIASES[raw] !== undefined ? AGENT_ALIASES[raw] : '';
}

function normalizeSmartRoutingIntent(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    enabled: raw.enabled !== false,
    mode: normalizeAutoRoutingMode(raw.mode || raw.routingMode || raw.smartRoutingMode || raw.option),
    agentType: normalizeAgentFilter(raw.agentType || raw.agent || raw.agentFilter || raw.agent_filter),
    source: String(raw.source || '').trim(),
  };
}

function extractPromptAgentFilter(text) {
  const prompt = String(text || '').trim().toLowerCase();
  if (!prompt) return '';
  const direct = prompt.match(/^(?:@|\/)?(codex|claude|memda)\b\s*[:,-]?/);
  if (direct) return normalizeAgentFilter(direct[1]);
  const phrase = prompt.match(/\b(?:ask|route|send|use|handoff|hand\s+off)\s+(?:to\s+)?(codex|claude|memda)\b/);
  return phrase ? normalizeAgentFilter(phrase[1]) : '';
}

function effectiveAgentFilter(intent, prompt) {
  const normalized = normalizeSmartRoutingIntent(intent);
  return normalized.agentType || extractPromptAgentFilter(prompt);
}

function tokenize(value) {
  const seen = new Set();
  const out = [];
  const normalized = String(value || '').toLowerCase().replace(/[^a-z0-9_./-]+/g, ' ');
  for (const raw of normalized.split(/\s+/)) {
    const token = raw.replace(/^[./_-]+|[./_-]+$/g, '');
    if (token.length < 3 || STOP_WORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function isShortFollowUpPrompt(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return false;
  if (/^(?:continue|go on|go ahead|yes|yep|yeah|ok|okay|do it|try again|retry|why|why did that fail|fix it|ship it|proceed)[.!?\s]*$/.test(text)) {
    return true;
  }
  return tokenize(text).length <= 2 && text.split(/\s+/).filter(Boolean).length <= 5;
}

function scoreField(promptTokens, text, weight) {
  if (!text || promptTokens.length === 0) return 0;
  let matches = 0;
  for (const token of promptTokens) {
    if (tokenMatchesText(token, text)) matches += 1;
  }
  if (!matches) return 0;
  return Math.round((matches / promptTokens.length) * weight);
}

function tokenMatchesText(token, text) {
  const variants = tokenVariants(token);
  const haystack = String(text || '').toLowerCase();
  for (const variant of variants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i');
    if (pattern.test(haystack)) return true;
  }
  return false;
}

function tokenVariants(token) {
  const value = String(token || '').toLowerCase();
  const variants = new Set([value]);
  if (value.endsWith('ies') && value.length > 4) variants.add(`${value.slice(0, -3)}y`);
  if (value.endsWith('ses') && value.length > 4) variants.add(value.slice(0, -2));
  if (value.endsWith('s') && value.length > 4) variants.add(value.slice(0, -1));
  if (value.endsWith('ing') && value.length > 6) variants.add(value.slice(0, -3));
  return [...variants].filter(Boolean);
}

function recencyScore(lastActivityMs, nowMs) {
  const ts = Number(lastActivityMs || 0);
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  const ageMs = Math.max(0, Number(nowMs || Date.now()) - ts);
  if (ageMs < 15 * 60 * 1000) return 6;
  if (ageMs < 2 * 60 * 60 * 1000) return 4;
  if (ageMs < 24 * 60 * 60 * 1000) return 2;
  return 0;
}

function normalizeSessionRow(row = {}) {
  const agentType = normalizeAgentFilter(row.agentType || row.agent_type || row.provider || '');
  const id = String(row.id || row.sessionId || row.session_id || row.ctmSessionId || row.ctm_session_id || '').trim();
  return {
    ...row,
    id,
    sessionId: id,
    agentType,
    title: String(row.title || row.label || row.displayTitle || '').trim(),
    summary: String(row.summary || row.currentTask || row.current_task || row.aiSummary || row.ai_summary || '').trim(),
    latestPrompt: String(row.latestPrompt || row.latest_prompt || row.lastPrompt || row.last_prompt || '').trim(),
    latestOutcome: String(row.latestOutcome || row.latest_outcome || row.lastOutcome || row.last_outcome || '').trim(),
    routingText: String(row.routingText || row.routing_text || '').trim(),
    cwd: String(row.cwd || row.projectPath || row.project_path || '').trim(),
    branch: String(row.branch || row.gitBranch || row.git_branch || '').trim(),
    status: String(row.status || row.liveStatus || row.live_status || '').trim(),
    available: row.available === true || row.dispatchable === true,
    dispatchable: row.dispatchable === true || row.available === true,
    lastActivity: Number(row.lastActivity || row.last_activity || row.lastActivityMs || row.last_activity_ms || 0) || 0,
    unavailableReason: String(row.unavailableReason || row.unavailable_reason || row.reason || '').trim(),
  };
}

function scoreSmartRoutingSession(prompt, row, options = {}) {
  const session = normalizeSessionRow(row);
  const tokens = tokenize(prompt);
  let score = 0;
  score += scoreField(tokens, session.title, 30);
  score += scoreField(tokens, session.summary, 26);
  score += scoreField(tokens, session.latestPrompt, 18);
  score += scoreField(tokens, session.latestOutcome, 14);
  score += scoreField(tokens, session.routingText, 12);
  score += scoreField(tokens, session.cwd, 8);
  score += scoreField(tokens, session.branch, 8);
  score += scoreField(tokens, session.agentType, 6);
  score += recencyScore(session.lastActivity, options.nowMs);
  return score;
}

function confidenceForScore(score) {
  if (score >= 36) return 'high';
  if (score >= 18) return 'medium';
  return 'low';
}

function selectSmartRoutingSession({
  prompt = '',
  sessions = [],
  intent = {},
  currentSessionId = '',
  nowMs = Date.now(),
  lastRoutedTarget = null,
} = {}) {
  const normalizedIntent = normalizeSmartRoutingIntent(intent);
  const agentFilter = effectiveAgentFilter(normalizedIntent, prompt);
  const rows = (Array.isArray(sessions) ? sessions : []).map(normalizeSessionRow).filter(row => row.id);
  const scoped = rows.filter((row) => {
    if (currentSessionId && row.id === currentSessionId) return false;
    if (agentFilter && row.agentType !== agentFilter) return false;
    return true;
  });
  const available = scoped.filter(row => row.dispatchable);
  if (available.length === 0) {
    return {
      ok: false,
      routed: false,
      code: agentFilter ? 'no_available_session_for_agent' : 'no_available_session',
      agentType: agentFilter,
      reason: agentFilter
        ? `No available ${agentFilter} session can accept this prompt.`
        : 'No available session can accept this prompt.',
      candidates: scoped.slice(0, 8),
    };
  }

  const stickyId = String(
    (lastRoutedTarget && (lastRoutedTarget.sessionId || lastRoutedTarget.id))
    || lastRoutedTarget
    || ''
  ).trim();
  const stickyAt = Number(lastRoutedTarget && (lastRoutedTarget.at || lastRoutedTarget.updatedAt || lastRoutedTarget.updated_at) || 0) || 0;
  const stickyFresh = !!stickyId && (!stickyAt || (Number(nowMs || Date.now()) - stickyAt) <= STICKY_ROUTE_TTL_MS);
  const stickyRow = stickyFresh ? available.find(row => row.id === stickyId) : null;
  if (stickyRow && isShortFollowUpPrompt(prompt)) {
    return {
      ok: true,
      routed: true,
      code: 'route_selected_sticky',
      mode: normalizedIntent.mode,
      agentType: agentFilter,
      targetSession: stickyRow,
      score: 999,
      confidence: 'high',
      reason: `Continued the previous routed session: ${stickyRow.title || stickyRow.id}.`,
      sticky: true,
      candidates: [stickyRow],
    };
  }

  const ranked = available.map((row) => ({
    row,
    score: scoreSmartRoutingSession(prompt, row, { nowMs }),
  })).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.row.lastActivity || 0) - (a.row.lastActivity || 0);
  });

  const best = ranked[0];
  const confidence = confidenceForScore(best.score);
  const candidates = ranked.slice(0, 5).map(item => ({ ...item.row, score: item.score }));
  if (confidence === 'low') {
    return {
      ok: true,
      routed: false,
      code: 'route_needs_confirmation',
      mode: normalizedIntent.mode,
      agentType: agentFilter,
      score: best.score,
      confidence,
      reason: 'Routing confidence is low. Pick a target session before CTM dispatches the prompt.',
      candidates,
    };
  }
  return {
    ok: true,
    routed: true,
    code: 'route_selected',
    mode: normalizedIntent.mode,
    agentType: agentFilter,
    targetSession: best.row,
    score: best.score,
    confidence,
    reason: best.score > 0
      ? `Matched ${best.row.title || best.row.id} by session context.`
      : `Selected the most recent available ${best.row.agentType || 'agent'} session.`,
    candidates,
  };
}

module.exports = {
  AUTO_ROUTING_MODES,
  normalizeAutoRoutingMode,
  normalizeAgentFilter,
  normalizeSmartRoutingIntent,
  extractPromptAgentFilter,
  effectiveAgentFilter,
  tokenize,
  isShortFollowUpPrompt,
  scoreSmartRoutingSession,
  selectSmartRoutingSession,
  normalizeSessionRow,
};

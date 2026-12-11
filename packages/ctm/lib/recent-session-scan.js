'use strict';

const transcriptSource = require('./transcript-source');
const { normalizeSessionTitle } = require('./session-title-signals');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

function rolloutInfo(row) {
  const rolloutPath = String(row?.rollout_path || row?._jsonlPath || '').trim();
  if (!rolloutPath) return {};
  const stat = transcriptSource.statTranscriptSync(rolloutPath);
  if (!stat.exists) return { rolloutPath };
  return {
    rolloutPath,
    fileSize: stat.size || 0,
    modifiedAt: stat.mtimeMs ? new Date(stat.mtimeMs).toISOString() : '',
  };
}

function codexThreadToRecentSession(thread) {
  // A provider custom-title signal is tier 2
  // ('provider_title'), never tier 1 ('user') — CTM user renames never touch provider state.
  // Real Codex rollouts never carry custom_title (see lib/session-title-signals.js), so
  // thread.custom_title is a defensive no-op today, kept in parity with parseSessionFile.
  const title = normalizeSessionTitle(thread.custom_title || thread.provider_title || thread.title || '');
  const modifiedAt = thread._modifiedAt || new Date(Number(thread.updated_at || 0) * 1000).toISOString();
  return {
    sessionId: thread.id,
    providerResumeId: thread.providerResumeId || '',
    providerResumeIds: thread.providerResumeIds || [],
    project: thread.cwd || '',
    projectEntry: '',
    cwd: thread.cwd || '',
    firstMessage: thread.first_user_message || '',
    title,
    titleSource: title ? 'provider_title' : '',
    titleStatus: title ? 'imported' : '',
    titleStatusReason: title ? (thread.custom_title ? 'provider_custom_title' : 'provider_native_title') : '',
    aiTitle: undefined,
    isEmpty: !thread.first_user_message,
    userMsgCount: thread.first_user_message ? 1 : 0,
    modifiedAt,
    fileModifiedAt: thread._modifiedAt || '',
    timestamp: new Date(Number(thread.created_at || 0) * 1000).toISOString(),
    version: '',
    gitBranch: thread.git_branch || '',
    fileSize: thread._fileSize || 0,
    agent: 'codex',
    model: thread.model || '',
    jsonlPath: thread._jsonlPath || '',
    threadSource: thread.thread_source || '',
    parentAgentSessionId: thread.parent_agent_session_id || thread.parent_thread_id || '',
    agentNickname: thread.agent_nickname || '',
    agentRole: thread.agent_role || '',
  };
}

function isProviderChild(row) {
  return String(row?.threadSource || '').toLowerCase() === 'subagent'
    && !!String(row?.parentAgentSessionId || '').trim();
}

function scanRecentSessions(options = {}) {
  const sessionUtils = options.sessionUtils || require('../session-utils');
  const sessionHistory = options.sessionHistory || require('./session-history');
  const homeDir = options.homeDir || homeDirectory();
  const limit = Math.max(1, Math.min(5000, Number(options.limit) || 500));
  const recentSessions = [];
  for (const { filePath, projectPath, projectEntry } of sessionUtils.getAllSessionFiles()) {
    try { recentSessions.push(sessionUtils.parseSessionFile(filePath, projectPath, projectEntry)); }
    catch { /* unreadable/incomplete transcript */ }
  }

  const existingIds = new Set(recentSessions.map((session) => session.sessionId));
  const childSessions = [];
  const threads = sessionHistory.normalizeCodexRecentThreadRows(
    sessionHistory.listCodexSessionsFromRollouts(homeDir, limit),
    rolloutInfo,
  );
  for (const thread of threads) {
    if (existingIds.has(thread.id)) continue;
    const session = codexThreadToRecentSession(thread);
    if (isProviderChild(session)) childSessions.push(session);
    else recentSessions.push(session);
    existingIds.add(thread.id);
  }
  return { recentSessions, childSessions };
}

module.exports = { codexThreadToRecentSession, scanRecentSessions };

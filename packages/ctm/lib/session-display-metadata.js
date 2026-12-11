'use strict';

// Exact server display-metadata policy extracted for read workers. The legacy
// session-utils 16 KiB parser remains a separate compatibility profile.
const path = require('node:path');
const transcriptSource = require('./transcript-source');
const claudeDesktopSessions = require('./claude-desktop-sessions');
const memdaTranscript = require('./memda-transcript');
const { codexRolloutIdFromPath, readCodexRolloutMetadataAsync } = require('./session-history');
const { normalizeClaudeModelId } = require('./claude-model-truth');
const { extractTitleSignalFromRecord, normalizeSessionTitle } = require('./session-title-signals');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');
const { isMemdaProvider, isMemdaEntry } = require('@memda/shared/transcript-record-type');

function isSyntheticModelName(model) {
  return typeof model === 'string' && /^<[^>]+>$/.test(model.trim());
}

function inferModelProviderFromId(model) {
  if (!model || isSyntheticModelName(model)) return '';
  if (model.startsWith('claude-')) return 'anthropic';
  if (model.startsWith('codex-')) return 'openai';
  if (model.startsWith('gemini-')) return 'google';
  if (model.startsWith('deepseek-')) return 'deepseek';
  if (model.startsWith('kimi-') || model.startsWith('moonshot-')) return 'moonshot';
  if (model.startsWith('glm-')) return 'zai';
  if (model.startsWith('gpt-') || model.startsWith('o1-') || model.startsWith('o3-') || model.startsWith('o4-')) return 'openai';
  return 'unknown';
}

function sessionMessageText(messageOrContent) {
  if (!messageOrContent) return '';
  const content = messageOrContent.content !== undefined ? messageOrContent.content : messageOrContent;
  return memdaTranscript.extractText(content);
}

/**
/**
 * the import-side mirror of
 * server/boot.js's `isHumanPromptCandidate` — the SAME predicate packages/shared/conversation-provenance.js
 * exposes, so the first message CTM imports and the first message the AI title generator accepts can
 * never disagree (one predicate). A harness/provider envelope Claude Code persists as a bare
 * `role="user"` row (`<recommended_plugins>`, a task-notification envelope, a compaction summary, …)
 * is not a user prompt, so it must not become the session's imported first message — that is how
 * `<recommended_plugins>` could become the display title of many sessions.
 *
 * Provider is normalized exactly as boot.js: the classifier's only provider-dependent rule is
 * openai-only, and agent_sessions.provider is durably 'claude' | 'openai'.
 */
function isHumanPromptText(provider, text) {
  const value = String(text || '');
  if (!value) return false;
  const normalized = String(provider || '').toLowerCase() === 'openai' ? 'openai' : 'claude';
  return classifyUserProvenance({ provider: normalized, text: value }).provenance === 'human';
}

/** The harness artefact prefixes the first-message scan skips (moved out of the loop verbatim). */
const ARTIFACT_PREFIX_RE = /^\[(?:Request interrupted|Tool use|Error|Retrying)/;

/**
 * The 200-char importable first-message text of a user row, or '' when the row is not the
 * owner's first prompt — a harness artefact (`[Request interrupted …]`, `[Tool use …]`, `[Error …]`,
 * `[Retrying …]`) or a machine envelope (`isHumanPromptText` rates it anything but `human`). One
 * predicate, asked by all three user-row branches of parseSessionDisplayMetadata; extracted here so
 * that frozen function's own-line budget is unchanged.
 */
function firstHumanUserText(provider, text) {
  const value = String(text || '');
  if (!value) return '';
  if (ARTIFACT_PREFIX_RE.test(value)) return '';
  if (!isHumanPromptText(provider, value)) return '';
  return value.slice(0, 200);
}

function _claudeTranscriptEntryModels(entry) {
  if (!entry) return { identity: '', turn: '' };
  if (entry.type === 'attachment' && entry.attachment && entry.attachment.type === 'model') {
    const norm = normalizeClaudeModelId(entry.attachment.identity && entry.attachment.identity.modelId);
    return { identity: norm ? norm.id : '', turn: '' };
  }
  if (entry.type === 'assistant' && entry.isSidechain !== true) {
    const norm = normalizeClaudeModelId(entry.message?.model || entry.model || entry.modelId || '');
    return { identity: '', turn: norm ? norm.id : '' };
  }
  return { identity: '', turn: '' };
}

async function parseSessionDisplayMetadata(filePath, projectPath, projectEntry, { db, assertLive = () => {} } = {}) {
  assertLive();
  if (projectEntry === claudeDesktopSessions.DESKTOP_PROJECT_ENTRY ||
      claudeDesktopSessions.isVirtualSessionPath(filePath)) {
    const parsed = claudeDesktopSessions.parseSessionFile(filePath, projectPath, projectEntry);
    assertLive();
    return parsed;
  }

  const fileStat = await transcriptSource.statTranscriptOrThrow(filePath, { db });
  assertLive();
  const modifiedAt = fileStat.mtime.toISOString();
  const sessionId = path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '');
  const codexSessionId = codexRolloutIdFromPath(filePath);
  if (codexSessionId) {
    assertLive();
    const meta = await readCodexRolloutMetadataAsync(filePath, { db }) || {};
    assertLive();
    const canonicalSessionId = meta.id || codexSessionId;
    const cwd = meta.cwd || projectPath || path.dirname(filePath);
    const firstMessage = meta.first_user_message || '';
    // A provider-side custom title — CTM user renames
    // never touch provider state (Global Constraints) — is tier 2, never tier 1 ('user'). Real
    // Codex rollouts never carry a custom_title signal (see
    // lib/session-title-signals.js), so this is a defensive no-op today, kept in parity with
    // the Claude branch below.
    const title = normalizeSessionTitle(meta.custom_title || meta.provider_title || meta.title || '');
    const timestamp = meta.created_at
      ? new Date(Number(meta.created_at) * 1000).toISOString()
      : modifiedAt;
    assertLive();
    return {
      sessionId: canonicalSessionId,
      project: cwd,
      projectEntry: 'codex',
      cwd,
      firstMessage,
      title,
      titleSource: title ? 'provider_title' : '',
      titleStatus: title ? 'imported' : '',
      titleStatusReason: title ? (meta.custom_title ? 'provider_custom_title' : 'provider_native_title') : '',
      isEmpty: false,
      userMsgCount: firstMessage ? 1 : 0,
      modifiedAt,
      fileModifiedAt: modifiedAt,
      timestamp,
      version: meta.cli_version || '',
      gitBranch: meta.git_branch || '',
      fileSize: fileStat.size,
      model: meta.model || '',
      modelId: meta.model || '',
      modelProvider: meta.model_provider || 'openai',
      agent: 'codex',
      jsonlPath: filePath,
      threadSource: meta.thread_source || '',
      parentAgentSessionId: meta.parent_agent_session_id || meta.parent_thread_id || '',
      parentThreadId: meta.parent_thread_id || meta.parent_agent_session_id || '',
      agentNickname: meta.agent_nickname || '',
      agentRole: meta.agent_role || '',
    };
  }

  // Read first 128KB to get session info (file-history-snapshots can be huge)
  // Also read last 32KB for more recent messages
  const headSize = Math.min(fileStat.size, 131072);
  assertLive();
  let chunk = (await transcriptSource.readTranscriptPrefix(filePath, headSize, { db })).toString('utf8');
  assertLive();

  // Also read tail if file is larger than head buffer
  if (fileStat.size > headSize) {
    const tailSize = Math.min(32768, fileStat.size - headSize);
    assertLive();
    chunk += '\n' + (await transcriptSource.readTranscriptRange(filePath, fileStat.size - tailSize, fileStat.size, { db })).toString('utf8');
    assertLive();
  }

  const lines = chunk.split('\n').filter(Boolean);

  let firstUserMessage = '';
  let sessionCwd = projectPath;
  let timestamp = modifiedAt;
  let version = '';
  let gitBranch = '';
  let sessionModel = '';
  let modelProvider = '';
  let latestIdentityModel = ''; // LAST one wins (a mid-session /model switch is the newest truth)
  let latestTurnModel = '';
  let agent = 'claude';
  let userMsgCount = 0;
  let allUserMessages = [];
  let providerTitle = '';
  let customTitle = '';

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const titleSignal = extractTitleSignalFromRecord(entry);
      // A Claude `custom-title` record is the AGENT's
      // own name for the session, not a CTM user rename — CTM user renames never touch
      // provider state (Global Constraints). Tier 2 (provider_title), never tier 1 ('user').
      if (titleSignal.userTitle) {
        customTitle = titleSignal.userTitle;
      } else if (titleSignal.providerTitle && !customTitle) {
        providerTitle = titleSignal.providerTitle;
      }
      const isMemda = isMemdaEntry(entry);
      if (isMemda) agent = 'memda';
      if (entry.type === 'session_meta' && isMemda) {
        sessionCwd = entry.cwd || sessionCwd;
        timestamp = entry.timestamp || timestamp;
        version = entry.version || version;
        gitBranch = entry.gitBranch || gitBranch;
        if (!sessionModel && entry.modelId && !isSyntheticModelName(entry.modelId)) {
          sessionModel = entry.modelId;
          modelProvider = entry.modelProvider || inferModelProviderFromId(entry.modelId);
        } else if (!modelProvider && entry.modelProvider) {
          modelProvider = entry.modelProvider;
        }
        continue;
      }
      // Extract model from assistant messages (stored in message.model)
      if (entry.cwd && (!sessionCwd || sessionCwd === projectPath)) sessionCwd = entry.cwd;
      if (!gitBranch && entry.gitBranch) gitBranch = entry.gitBranch;
      const entryModels = _claudeTranscriptEntryModels(entry);
      if (entryModels.identity) latestIdentityModel = entryModels.identity;
      if (entryModels.turn) latestTurnModel = entryModels.turn;
      if (entry.type === 'user' && entry.message?.role === 'user') {
        userMsgCount++;
        const humanText = firstHumanUserText(entry.provider, sessionMessageText(entry.message));
        if (humanText) allUserMessages.push(humanText);
        if (!firstUserMessage && humanText) {
          firstUserMessage = humanText;
          sessionCwd = entry.cwd || sessionCwd;
          timestamp = entry.timestamp || timestamp;
          version = entry.version || version;
          gitBranch = entry.gitBranch || gitBranch;
        }
      } else if (entry.type === 'user' && isMemdaProvider(entry.provider) && typeof entry.content === 'string') {
        userMsgCount++;
        const humanText = firstHumanUserText(entry.provider, entry.content);
        if (humanText) allUserMessages.push(humanText);
        if (!firstUserMessage && humanText) {
          firstUserMessage = humanText;
          sessionCwd = entry.cwd || sessionCwd;
          timestamp = entry.timestamp || timestamp;
          version = entry.version || version;
          gitBranch = entry.gitBranch || gitBranch;
        }
      }
    } catch {
      // JSON.parse failed — line may be truncated (e.g. 1MB+ image block cut off
      // by the 128KB head buffer). Try regex extraction for user messages.
      // Extract model from assistant lines via regex fallback
      if (!sessionModel && line.includes('"type":"assistant"') && line.includes('"model"')) {
        const modelMatch = line.match(/"model":"((?:[^"\\]|\\.)*)"/);
        if (modelMatch && !isSyntheticModelName(modelMatch[1])) sessionModel = modelMatch[1];
      }
      if (!firstUserMessage && line.includes('"type":"user"') && line.includes('"role":"user"')) {
        userMsgCount++;
        const textMatch = line.match(/"type":"text","text":"((?:[^"\\]|\\.)*)"/);
        if (textMatch) {
          const text = textMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
          // A truncated harness-envelope line is not the owner's first prompt either.
          const humanText = firstHumanUserText('claude', text);
          if (humanText) {
            firstUserMessage = humanText;
            allUserMessages.push(firstUserMessage);
          }
        }
        const cwdMatch = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
        if (cwdMatch) sessionCwd = cwdMatch[1];
        const tsMatch = line.match(/"timestamp":"((?:[^"\\]|\\.)*)"/);
        if (tsMatch) timestamp = tsMatch[1];
        const verMatch = line.match(/"version":"((?:[^"\\]|\\.)*)"/);
        if (verMatch) version = verMatch[1];
        const brMatch = line.match(/"gitBranch":"((?:[^"\\]|\\.)*)"/);
        if (brMatch) gitBranch = brMatch[1];
      }
    }
  }

  const transcriptModel = latestIdentityModel || latestTurnModel;
  if (transcriptModel) {
    sessionModel = transcriptModel;
    if (!modelProvider) modelProvider = inferModelProviderFromId(transcriptModel);
  }

  const title = normalizeSessionTitle(customTitle || providerTitle);

  // Estimate if "empty" — no user messages found
  const isEmpty = userMsgCount === 0;

  assertLive();
  return {
    sessionId,
    project: projectPath,
    projectEntry,
    cwd: sessionCwd,
    firstMessage: firstUserMessage,
    title,
    titleSource: title ? 'provider_title' : '',
    titleStatus: title ? 'imported' : '',
    titleStatusReason: title ? (customTitle ? 'provider_custom_title' : 'provider_native_title') : '',
    isEmpty,
    userMsgCount,
    modifiedAt,
    fileModifiedAt: modifiedAt,
    timestamp,
    version,
    gitBranch,
    fileSize: fileStat.size,
    model: sessionModel,
    modelProvider,
    agent,
    jsonlPath: filePath,
  };
}

module.exports = { parseSessionDisplayMetadata };

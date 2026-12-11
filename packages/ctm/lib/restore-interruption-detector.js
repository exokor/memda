'use strict';

const fs = require('fs');
const transcriptSource = require('./transcript-source');
const path = require('path');
// the ONE parser of the
// task-notification envelope (packages/shared/conversation-provenance.js owns the marker text).
const { parseTaskNotification } = require('./claude-task-notification');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const DEFAULT_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_PARSED_LINES = 400;

// the three statuses that mean the background task died with the previous process. A
// `completed` notification is a different thing (the work finished; the assistant simply never
// processed the wake) and keeps its own kind below.
const LOST_TASK_STATUSES = Object.freeze(['stopped', 'killed', 'failed']);

/** the `<summary>…</summary>` text of a notification envelope, '' when absent. */
function _taskNotificationSummary(text) {
  const match = /<summary>([\s\S]*?)<\/summary>/i.exec(_asString(text));
  return match ? _asString(match[1]) : '';
}

function _asString(value) {
  return String(value || '').trim();
}

function _safeJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function _readJsonlTail(filePath, opts = {}) {
  const target = _asString(filePath);
  if (!target) return { entries: [], error: 'missing_path' };
  try {
    const stat = transcriptSource.statTranscriptOrThrowSync(target);
    if (stat.size <= 0) return { entries: [], error: 'empty_file' };
    const tailBytes = Math.max(64 * 1024, Number(opts.tailBytes) || DEFAULT_TAIL_BYTES);
    const start = Math.max(0, stat.size - tailBytes);
    let raw = transcriptSource.readTranscriptSpanSync(target, start, stat.size).toString('utf8');
    if (start > 0) {
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    }
    const lines = raw.split('\n').filter(Boolean).slice(-MAX_PARSED_LINES);
    const entries = [];
    for (const line of lines) {
      const parsed = _safeJson(line);
      if (parsed && typeof parsed === 'object') entries.push(parsed);
    }
    return { entries, size: stat.size, mtimeMs: stat.mtimeMs || 0 };
  } catch (e) {
    return { entries: [], error: e.message || 'read_failed' };
  }
}

function _entryText(entry) {
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (!block || typeof block !== 'object') return '';
      if (typeof block.text === 'string') return block.text;
      if (typeof block.content === 'string') return block.content;
      if (block.type === 'tool_result') return `[tool_result:${block.tool_use_id || block.name || ''}]`;
      if (block.type === 'tool_use') return `[tool_use:${block.name || ''}]`;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof entry?.text === 'string') return entry.text;
  if (typeof entry?.summary === 'string') return entry.summary;
  if (typeof entry?.content === 'string') return entry.content;
  return '';
}

function _codexContentText(content, wantedTypes) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const types = new Set(Array.isArray(wantedTypes) ? wantedTypes : []);
  return content.map((block) => {
    if (!block || typeof block !== 'object') return '';
    if (types.size && !types.has(block.type)) return '';
    if (typeof block.text === 'string') return block.text;
    if (typeof block.content === 'string') return block.content;
    return '';
  }).filter(Boolean).join('\n').trim();
}

function _codexUserText(entry) {
  const payload = entry?.payload || {};
  if (payload.type === 'user_message') return _asString(payload.message);
  if (payload.type === 'message' && payload.role === 'user') {
    return _codexContentText(payload.content, ['input_text', 'text']);
  }
  return '';
}

function _isCodexProviderContextUserText(text) {
  const cleaned = _asString(text);
  if (!cleaned) return true;
  return /^<environment_context>/i.test(cleaned) ||
    /^<permissions instructions>/i.test(cleaned) ||
    /^<collaboration_mode>/i.test(cleaned) ||
    /^<skills_instructions>/i.test(cleaned) ||
    /^<plugins_instructions>/i.test(cleaned) ||
    /^<skill>\s*<name>/i.test(cleaned) ||
    /^# AGENTS\.md instructions for\b/i.test(cleaned);
}

function _isCodexTurnAbortedText(text) {
  return /^<turn_aborted>\s*[\s\S]*?<\/turn_aborted>\s*$/i.test(_asString(text));
}

function _codexToolPreview(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (payload.name) return `[tool:${payload.name}]`;
  if (payload.call_id) return `[tool:${payload.call_id}]`;
  return '';
}

function _contentBlocks(entry) {
  const content = entry?.message?.content ?? entry?.content;
  return Array.isArray(content) ? content : [];
}

function _hasToolResult(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'tool_result') return true;
  return _contentBlocks(entry).some((block) => block && block.type === 'tool_result');
}

function _hasToolUse(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'tool_use') return true;
  return _contentBlocks(entry).some((block) => block && block.type === 'tool_use');
}

function _isClaudeLocalCommandCompletionText(text) {
  return /^\s*<local-command-(stdout|stderr)>[\s\S]*<\/local-command-\1>\s*$/i.test(String(text || ''));
}

function _isMetadataNoise(entry) {
  const type = _asString(entry?.type).toLowerCase();
  return !type ||
    type === 'summary' ||
    type === 'metadata' ||
    type === 'last-prompt' ||
    type === 'ai-title' ||
    type === 'title' ||
    type === 'message-stat' ||
    type === 'session-meta' ||
    type === 'model';
}

function _semanticEvent(entry) {
  const type = _asString(entry?.type).toLowerCase();
  const timestamp = _asString(entry?.timestamp);
  const payload = entry?.payload || {};
  const payloadType = _asString(payload?.type).toLowerCase();

  if (type === 'event_msg') {
    if (payloadType === 'user_message') {
      const text = _codexUserText(entry);
      if (!text || _isCodexProviderContextUserText(text)) return null;
      if (_isCodexTurnAbortedText(text)) return { kind: 'codex_turn_aborted', timestamp, text };
      return { kind: 'user', timestamp, text };
    }
    if (payloadType === 'agent_message') {
      const text = _asString(payload.message);
      const phase = _asString(payload.phase).toLowerCase();
      if (!text) return null;
      return {
        kind: phase === 'commentary' ? 'codex_assistant_commentary' : 'assistant',
        timestamp,
        text,
        phase,
      };
    }
    if (payloadType === 'task_complete') {
      const text = _asString(payload.last_agent_message);
      return { kind: 'assistant', timestamp, text, phase: 'task_complete' };
    }
    if (payloadType === 'turn_aborted') {
      return { kind: 'codex_turn_aborted', timestamp, text: payload.reason || payload.message || 'turn_aborted' };
    }
    if (payloadType === 'patch_apply_end') {
      return { kind: 'tool_result', timestamp, text: payload.stdout || payload.stderr || 'patch_apply_end' };
    }
  }

  if (type === 'response_item') {
    if (payloadType === 'message' && payload.role === 'user') {
      const text = _codexUserText(entry);
      if (!text || _isCodexProviderContextUserText(text)) return null;
      if (_isCodexTurnAbortedText(text)) return { kind: 'codex_turn_aborted', timestamp, text };
      return { kind: 'user', timestamp, text };
    }
    if (payloadType === 'message' && payload.role === 'assistant') {
      const text = _codexContentText(payload.content, ['output_text', 'text']);
      if (!text) return null;
      const phase = _asString(payload.phase).toLowerCase();
      return {
        kind: phase === 'commentary' ? 'codex_assistant_commentary' : 'assistant',
        timestamp,
        text,
        phase,
      };
    }
    if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
      return { kind: 'assistant_tool_use', timestamp, text: _codexToolPreview(payload), stopReason: 'tool_use' };
    }
    if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
      return { kind: 'tool_result', timestamp, text: payload.output || _codexToolPreview(payload) };
    }
  }

  if (type === 'assistant' || entry?.message?.role === 'assistant') {
    const stopReason = _asString(entry?.message?.stop_reason || entry?.stop_reason).toLowerCase();
    return {
      kind: _hasToolUse(entry) || stopReason === 'tool_use' ? 'assistant_tool_use' : 'assistant',
      timestamp,
      stopReason,
      text: _entryText(entry),
    };
  }
  if (type === 'user' || entry?.message?.role === 'user') {
    if (_hasToolResult(entry)) {
      return { kind: 'tool_result', timestamp, text: _entryText(entry) };
    }
    const text = _entryText(entry);
    if (!text) return null;
    // Claude Code records a `<task-notification>` user row on resume for a background
    // task the PREVIOUS process killed -- and sends no request behind it. Reading that row as a human
    // prompt misclassifies it as
    // `user_prompt_without_assistant_response`, so the gate then suppresses it and nothing ever
    // tells the session its background work was gone.
    if (type === 'user') {
      const notification = parseTaskNotification(text);
      if (notification && LOST_TASK_STATUSES.includes(notification.status)) {
        return {
          kind: 'background_task_lost',
          timestamp,
          text,
          taskId: notification.id,
          status: notification.status,
          summary: _taskNotificationSummary(text),
        };
      }
    }
    if (_isClaudeLocalCommandCompletionText(text)) {
      return { kind: 'local_command_completed', timestamp, text };
    }
    return { kind: 'user', timestamp, text };
  }
  if (type === 'tool_result') {
    return { kind: 'tool_result', timestamp, text: _entryText(entry) };
  }
  if (type === 'queue-operation') {
    const operation = _asString(entry.operation).toLowerCase();
    const content = _entryText(entry);
    if (operation === 'enqueue' && /<status>\s*completed\s*<\/status>|completed/i.test(content)) {
      return { kind: 'background_task_completed', timestamp, text: content };
    }
    return null;
  }
  if (_isMetadataNoise(entry)) return null;
  return null;
}

function _lastSemanticEvent(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const semantic = _semanticEvent(entries[i]);
    if (semantic) return semantic;
  }
  return null;
}

// a user abort is a completed outcome, not a restart interruption.
function _isUserAbortSemantic(semantic) {
  const text = _asString(semantic && semantic.text);
  if (semantic.kind === 'codex_turn_aborted') return true;
  if (semantic.kind === 'user') return text.startsWith('[Request interrupted by user');
  if (semantic.kind === 'tool_result') {
    return text.includes('[Request interrupted by user for tool use]')
      || text.includes("The user doesn't want to proceed with this tool use");
  }
  return false;
}

function _reasonForSemantic(semantic) {
  if (!semantic) return null;
  if (_isUserAbortSemantic(semantic)) return null;
  if (semantic.kind === 'tool_result') {
    return {
      interrupted: true,
      reason: 'tool_result_without_assistant_continuation',
      label: 'Interrupted after a tool result',
      detail: 'The last transcript event is a tool result, but no assistant message followed it.',
    };
  }
  if (semantic.kind === 'background_task_completed') {
    return {
      interrupted: true,
      reason: 'background_task_completed_without_assistant_continuation',
      label: 'Interrupted after background work completed',
      detail: 'A background task completion notification was written, but the assistant never processed it.',
    };
  }
  // a background task the previous process killed. The provider wrote the record on
  // resume and ran no turn after it, so this IS a restart interruption -- and the one whose whole
  // point is that CTM tells the session (lib/program/lost-task-attention.js) instead of silently
  // reading it as a human prompt.
  if (semantic.kind === 'background_task_lost') {
    return {
      interrupted: true,
      reason: 'background_task_lost_without_continuation',
      label: 'Background task lost with the previous process',
      detail: 'A background task was stopped when the previous process exited and nothing has run since.',
      taskId: semantic.taskId,
      status: semantic.status,
      summary: semantic.summary,
    };
  }
  if (semantic.kind === 'assistant_tool_use') {
    return {
      interrupted: true,
      reason: 'assistant_tool_use_without_result',
      label: 'Interrupted while a tool was pending',
      detail: 'The assistant requested a tool and CTM restored before a later continuation was recorded.',
    };
  }
  if (semantic.kind === 'codex_assistant_commentary') {
    return {
      interrupted: true,
      reason: 'codex_commentary_without_final_response',
      label: 'Interrupted after a progress update',
      detail: 'Codex recorded an assistant commentary/progress message, but no final answer or task completion followed it.',
    };
  }
  if (semantic.kind === 'user') {
    return {
      interrupted: true,
      reason: 'user_prompt_without_assistant_response',
      label: 'Interrupted before the assistant responded',
      detail: 'The last transcript event is a user prompt with no later assistant response.',
    };
  }
  return null;
}

function detectRestoreInterruptionFromEntries(entries, opts = {}) {
  const semantic = _lastSemanticEvent(Array.isArray(entries) ? entries : []);
  const reason = _reasonForSemantic(semantic);
  if (!reason) {
    return {
      interrupted: false,
      lastEventKind: semantic?.kind || '',
      lastEventTimestamp: semantic?.timestamp || '',
    };
  }
  const observedAt = Date.parse(semantic.timestamp || '') || Number(opts.now) || Date.now();
  return {
    ...reason,
    lastEventKind: semantic.kind,
    lastEventTimestamp: semantic.timestamp || '',
    observedAt,
    preview: _asString(semantic.text).replace(/\s+/g, ' ').slice(0, 240),
  };
}

function _selectAgentRow(db, ctmSessionId, provider) {
  if (!db || !ctmSessionId) return null;
  try {
    const rows = db.prepare(`
      SELECT *
      FROM agent_sessions
      WHERE ctm_session_id = ?
      ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
        updated_at DESC,
        created_at DESC
    `).all(ctmSessionId);
    const wanted = _asString(provider).toLowerCase();
    return rows.find((row) => {
      if (!row?.jsonl_path) return false;
      if (!wanted) return true;
      const rowProvider = _asString(row.provider).toLowerCase();
      return !rowProvider || rowProvider === wanted;
    }) || rows.find((row) => row?.jsonl_path) || null;
  } catch {
    return null;
  }
}

function _normalizeArgs(value) {
  if (Array.isArray(value)) return value.map((item) => String(item || ''));
  if (typeof value === 'string') {
    const parsed = _safeJson(value);
    if (Array.isArray(parsed)) return parsed.map((item) => String(item || ''));
  }
  return [];
}

function _resumeIdFromArgs(args) {
  const list = _normalizeArgs(args);
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if ((arg === '--resume' || arg === '-r' || arg === '--session' || arg === '--session-id') && list[i + 1]) {
      return _asString(list[i + 1]);
    }
    const eq = arg.match(/^--(?:resume|session|session-id)=(.+)$/);
    if (eq) return _asString(eq[1]);
  }
  return '';
}

function _encodeProjectEntry(cwd) {
  return String(cwd || '').replace(/\/\./g, '/-').replace(/\//g, '-');
}

function _canonicalClaudeCwd(cwd) {
  const resolved = path.resolve(cwd || homeDir() || '.');
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

function _existingTranscriptPath(basePath) {
  if (!basePath) return '';
  if (transcriptSource.statTranscriptSync(basePath).exists) return basePath;
  const bakPath = `${basePath}.bak`;
  if (transcriptSource.statTranscriptSync(bakPath).exists) return bakPath;
  return '';
}

function _fallbackTranscriptPathFromTask(task, provider, opts = {}) {
  if (!task || typeof task !== 'object') return '';
  const agentId =
    _asString(task.agent_session_id) ||
    _asString(task.claude_session_id) ||
    _asString(task.resume_session_id) ||
    _resumeIdFromArgs(task.args);
  if (!agentId) return '';

  const explicitProjectDir = _asString(task.agent_project_dir || task.claude_project_dir || task.project_dir);
  if (explicitProjectDir) {
    const explicit = _existingTranscriptPath(path.resolve(explicitProjectDir, `${agentId}.jsonl`));
    if (explicit) return explicit;
  }

  if (provider === 'claude') {
    const cwd = _asString(task.worktree_path || task.cwd);
    if (!cwd) return '';
    const resolvedHome = path.resolve(opts.homeDir || homeDir() || '');
    if (!resolvedHome) return '';
    const projectEntry = _encodeProjectEntry(_canonicalClaudeCwd(cwd));
    return _existingTranscriptPath(path.join(resolvedHome, '.claude', 'projects', projectEntry, `${agentId}.jsonl`));
  }

  return '';
}

// R4-3(a): the path-resolution half of detectRestoreInterruption — a cheap indexed DB SELECT +
// string ops, NOT the heavy tail read. Split out so the off-thread caller (server.js) can resolve
// the target on main (cheap) and dispatch only the 2MB tail read to the read-pool worker, while
// still sharing this exact resolution logic with the synchronous path below (parity by
// construction — no separate codepath to drift).
function resolveRestoreInterruptionTarget({ db, task, agentType, jsonlPath, homeDir } = {}) {
  const provider = _asString(agentType || task?.type || task?.cmd).toLowerCase();
  if (!['claude', 'codex'].includes(provider)) {
    return { skip: true, reason: 'unsupported_provider' };
  }
  const ctmSessionId = _asString(task?.ctm_session_id || task?.session_id);
  const row = jsonlPath ? null : _selectAgentRow(db, ctmSessionId, provider);
  const filePath = _asString(jsonlPath || row?.jsonl_path || _fallbackTranscriptPathFromTask(task, provider, { homeDir }));
  if (!filePath) return { skip: true, reason: 'missing_transcript_path' };
  return { skip: false, provider, filePath: path.resolve(filePath), agentSessionId: row?.agent_session_id || '' };
}

function detectRestoreInterruption({ db, task, agentType, jsonlPath, now, homeDir } = {}) {
  const target = resolveRestoreInterruptionTarget({ db, task, agentType, jsonlPath, homeDir });
  if (target.skip) return { interrupted: false, reason: target.reason };
  const tail = _readJsonlTail(target.filePath);
  if (tail.error) return { interrupted: false, reason: tail.error, jsonlPath: target.filePath };
  const result = detectRestoreInterruptionFromEntries(tail.entries, { now });
  return {
    ...result,
    jsonlPath: target.filePath,
    fileSize: tail.size || 0,
    fileMtimeMs: tail.mtimeMs || 0,
    agentSessionId: target.agentSessionId,
  };
}

// R4-3(a): given entries ALREADY fetched off-thread (same _readJsonlTail shape: {entries, size,
// mtimeMs, error}) plus the resolved target, apply the pure decision function. Used by the
// off-thread caller so the heavy read and the trivial decide stay cleanly separated.
function detectRestoreInterruptionFromTail(target, tail, now) {
  if (tail.error) return { interrupted: false, reason: tail.error, jsonlPath: target.filePath };
  const result = detectRestoreInterruptionFromEntries(tail.entries, { now });
  return {
    ...result,
    jsonlPath: target.filePath,
    fileSize: tail.size || 0,
    fileMtimeMs: tail.mtimeMs || 0,
    agentSessionId: target.agentSessionId,
  };
}

// a detector verdict is only a restart interruption if the turn was in flight when the
// previous process shut down (marker.inFlight), or -- with no usable marker -- is recent.
function gateRestoreInterruption(verdict, { marker = null, sessionId = '', now = Date.now(), staleMs } = {}) {
  if (!verdict || !verdict.interrupted) return verdict;
  // a lost background task is never a user turn, so neither "was the session in flight
  // at shutdown?" nor "is the observed event recent?" may suppress it -- the provider writes that
  // record ON RESUME (observed 270 ms before INPUT_READY), and the work is gone whatever the marker
  // says. Returning the verdict unchanged is what makes the holder raise its attention.
  if (verdict.reason === 'background_task_lost_without_continuation') return verdict;
  if (marker && Array.isArray(marker.inFlight)) {
    if (marker.inFlight.some((e) => e && e.id === sessionId)) return verdict;
    return { ...verdict, interrupted: false, suppressedBy: 'not-in-flight' };
  }
  if (Number.isFinite(verdict.observedAt) && (now - verdict.observedAt) < staleMs) return verdict;
  return { ...verdict, interrupted: false, suppressedBy: 'stale' };
}

module.exports = {
  gateRestoreInterruption,
  detectRestoreInterruption,
  detectRestoreInterruptionFromEntries,
  resolveRestoreInterruptionTarget,
  detectRestoreInterruptionFromTail,
  _private: {
    _readJsonlTail,
    _semanticEvent,
    _lastSemanticEvent,
  },
};

'use strict';

const fs = require('fs');
const path = require('path');
const transcriptSource = require('./transcript-source');
const {
  canResumeAgent,
  resumesWithoutTranscript,
  getResumeSpec: defaultGetResumeSpec,
  normalizeAgentType,
} = require('./agent-capabilities');
const { resolveClaudeResumeCwd } = require('./resume-preflight');
const { normalizeCwd, samePath } = require('./resume-cwd');
const { classifyCodexThreadOwner } = require('./codex-thread-ownership');

function normalizeArgs(args) {
  if (Array.isArray(args)) return args;
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

// One predicate for both kinds of path restore checks: a working directory exists on disk, and a
// transcript exists when the resolver finds it (plain, pinned, archived or trashed) - an archived
// transcript is not a missing one.
function existsOrArchived(p, sourceOptions = {}) {
  return fs.existsSync(p) || transcriptSource.statTranscriptSync(p, sourceOptions).exists;
}

function statOrArchived(p, sourceOptions = {}) {
  try {
    return fs.statSync(p);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
    return transcriptSource.statTranscriptOrThrowSync(p, sourceOptions);
  }
}

function existingDirectoryCwd(value, fsExists, fsStat) {
  const cwd = normalizeCwd(value || '');
  if (!cwd) return '';
  try {
    if (!fsExists(cwd)) return '';
    const stat = fsStat(cwd);
    if (stat && typeof stat.isDirectory === 'function' && !stat.isDirectory()) return '';
    return cwd;
  } catch {
    return '';
  }
}

function rowProviderMatches(row, agentType) {
  const wanted = normalizeAgentType(agentType);
  if (!wanted) return true;
  const rowType = normalizeAgentType(row?.provider || '');
  return !rowType || rowType === wanted;
}

function rowHasTranscript(row, fsExists, fsStat) {
  if (!row) return false;
  if (Number(row.file_size || 0) > 0) return true;
  const jsonlPath = String(row.jsonl_path || '').trim();
  if (!jsonlPath) return false;
  try {
    if (!fsExists(jsonlPath)) return false;
    return fsStat(jsonlPath).size > 0;
  } catch {
    return false;
  }
}

function orderedAgentRows(db, ctmSessionId) {
  if (!db || !ctmSessionId) return [];
  return db.prepare(`
    SELECT *
    FROM agent_sessions
    WHERE ctm_session_id = ?
      AND agent_session_id IS NOT NULL
      AND agent_session_id != ''
    ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
      updated_at DESC,
      created_at DESC
  `).all(ctmSessionId);
}

function providerResumeIdBelongsToOtherCtm(db, providerResumeId, ctmSessionId) {
  const resumeId = String(providerResumeId || '').trim();
  const ctmId = String(ctmSessionId || '').trim();
  if (!db || !resumeId || !ctmId) return false;
  try {
    return classifyCodexThreadOwner(db, { agentSessionId: resumeId, requestingCtmSessionId: ctmId }).state === 'owned_by_other';
  } catch {
    return false;
  }
}

function providerResumeIdPointsToSiblingAgent(db, providerResumeId, ctmSessionId, agentSessionId) {
  const resumeId = String(providerResumeId || '').trim();
  const ctmId = String(ctmSessionId || '').trim();
  const agentId = String(agentSessionId || '').trim();
  if (!db || !resumeId || !ctmId || !agentId || resumeId === agentId) return false;
  try {
    const owner = db.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(resumeId);
    return owner?.ctm_session_id === ctmId;
  } catch {
    return false;
  }
}

function resumeSessionIdForRow(row, agentType, opts = {}) {
  const normalizedAgentType = normalizeAgentType(agentType);
  const agentSessionId = String(row?.agent_session_id || '').trim();
  if (normalizedAgentType === 'codex') {
    const providerResumeId = String(row?.provider_resume_id || '').trim();
    if (
      providerResumeId
      && providerResumeId !== agentSessionId
      && !providerResumeIdBelongsToOtherCtm(opts.db, providerResumeId, opts.ctmSessionId)
    ) {
      return providerResumeId;
    }
    return agentSessionId;
  }
  return agentSessionId;
}

function selectRestoreAgentSession({
  db,
  ctmSessionId,
  agentType,
  fsExists = existsOrArchived,
  fsStat = statOrArchived,
  isKnownCodexThreadId = () => true,
} = {}) {
  const normalizedAgentType = normalizeAgentType(agentType);
  const invalidAgentSessionIds = [];
  if (!ctmSessionId || !normalizedAgentType || !canResumeAgent(normalizedAgentType)) {
    return { row: null, invalidAgentSessionIds };
  }

  for (const row of orderedAgentRows(db, ctmSessionId)) {
    const agentSessionId = String(row.agent_session_id || '').trim();
    const resumeSessionId = resumeSessionIdForRow(row, normalizedAgentType, { db, ctmSessionId });
    if (!agentSessionId) continue;
    if (!rowProviderMatches(row, normalizedAgentType)) continue;
    if (
      normalizedAgentType === 'codex'
      && providerResumeIdPointsToSiblingAgent(db, row.provider_resume_id, ctmSessionId, agentSessionId)
    ) {
      continue;
    }
    if (normalizedAgentType === 'codex' && !isKnownCodexThreadId(resumeSessionId)) {
      invalidAgentSessionIds.push(agentSessionId);
      continue;
    }

    // Gemini and OpenCode resume from a provider-owned session id (and replay their own history)
    // rather than a CTM JSONL transcript, so they must not be gated on a transcript row. Claude/Codex
    // still need an actual transcript to avoid resuming an empty stub created before the agent wrote state.
    if (!resumesWithoutTranscript(normalizedAgentType) && !rowHasTranscript(row, fsExists, fsStat)) {
      continue;
    }

    const jsonlPath = String(row.jsonl_path || '').trim();
    if (jsonlPath && !fsExists(jsonlPath)) continue;

    return { row, invalidAgentSessionIds };
  }

  return { row: null, invalidAgentSessionIds };
}

function resolveRestoreArgsFromAgentSessions({
  db,
  task,
  agentType,
  fsExists = existsOrArchived,
  fsStat = statOrArchived,
  getResumeSpec = defaultGetResumeSpec,
  isKnownCodexThreadId = () => true,
} = {}) {
  const restoreArgs = normalizeArgs(task?.args);
  const normalizedAgentType = normalizeAgentType(agentType || task?.type || task?.cmd);
  const ctmSessionId = String(task?.ctm_session_id || task?.session_id || '').trim();
  const selected = selectRestoreAgentSession({
    db,
    ctmSessionId,
    agentType: normalizedAgentType,
    fsExists,
    fsStat,
    isKnownCodexThreadId,
  });

  if (!selected.row?.agent_session_id) {
    return {
      args: restoreArgs,
      source: 'startup_args',
      agentSessionId: '',
      row: null,
      invalidAgentSessionIds: selected.invalidAgentSessionIds,
    };
  }

  const resumeSessionId = resumeSessionIdForRow(selected.row, normalizedAgentType, { db, ctmSessionId });
  const resumeSpec = getResumeSpec(normalizedAgentType, resumeSessionId);
  // A program lane's brief now
  // rides the CREATE argv as the CLI's positional prompt, so "does a restore replay the brief?" is
  // answered at THIS one line. With an `agent_sessions` row the argv IS the provider resume spec
  // (`--resume <id>` / `resume <id>`), which cannot carry that positional —
  // tests/lane-launch-brief-argv.test.js pins it for claude and codex. The `restoreArgs` fallback is
  // reached only when there is nothing to resume (a fresh launch of a NEW provider session), and
  // lib/park-fresh-relaunch.js#freshRelaunchArgs — the park-side twin — refuses outright once the
  // stored argv already names a conversation. That branch must keep the stored positional: the
  // relaunched process has no context, so dropping it would relaunch the lane with no brief at all.
  return {
    args: resumeSpec ? resumeSpec.args.slice() : restoreArgs,
    source: 'agent_sessions',
    agentSessionId: selected.row.agent_session_id,
    resumeSessionId,
    row: selected.row,
    invalidAgentSessionIds: selected.invalidAgentSessionIds,
  };
}

function resolveRestoreCwdFromAgentSession({
  task,
  row,
  agentType,
  fsExists = existsOrArchived,
  fsStat = statOrArchived,
  homeDir,
  claudeConfigDir,
} = {}) {
  const normalizedAgentType = normalizeAgentType(agentType || task?.type || task?.cmd);
  const fallbackCwd = normalizeCwd(task?.cwd || '');
  if (!row) {
    return {
      cwd: fallbackCwd,
      changed: false,
      reason: '',
    };
  }

  if (normalizedAgentType !== 'claude') {
    const mappedCwd = existingDirectoryCwd(row.project_path || task?.project_path || '', fsExists, fsStat);
    if (mappedCwd) {
      return {
        cwd: mappedCwd,
        changed: !samePath(mappedCwd, fallbackCwd),
        reason: 'agent_session_project_path',
      };
    }
    return {
      cwd: fallbackCwd,
      changed: false,
      reason: '',
    };
  }

  const jsonlPath = String(row.jsonl_path || '').trim();
  const transcriptPath = jsonlPath || (
    row.agent_project_dir && row.agent_session_id
      ? path.join(row.agent_project_dir, `${row.agent_session_id}.jsonl`)
      : ''
  );
  if (!transcriptPath) {
    return { cwd: fallbackCwd, changed: false, reason: '' };
  }

  const result = resolveClaudeResumeCwd({
    cwd: fallbackCwd,
    projectPath: row.project_path || task?.project_path || '',
    agentRow: row,
    transcriptPath,
    fsExists,
    fsStat,
    homeDir,
    claudeConfigDir,
  });
  return {
    cwd: result.cwd || fallbackCwd,
    changed: !!(result.changed && result.cwd && !samePath(result.cwd, fallbackCwd)),
    reason: result.reason || '',
    transcriptProjectDir: result.transcriptProjectDir || '',
    cwdProjectDir: result.cwdProjectDir || '',
  };
}

// Restore admission preserves remembered identity when the state DB/index cannot establish
// absence. Actual launch validation remains the launch worker's separate responsibility.
function codexThreadKnownFromLocation(located, indexLookup, indexFresh, reportError) {
  if (located.status === 'found' || located.status === 'rollout_missing') return true;
  if (located.status === 'state_db_unavailable') return true;
  if (located.status === 'invalid_id') return false;
  if (!indexFresh) return true;
  try {
    return indexLookup();
  } catch (error) {
    if (typeof reportError === 'function') reportError('codex-known-thread:index', error);
    return false; // expected: an index lookup exception follows the legacy negative policy
  }
}

function prepareRestoreSelection({ db, task, agentType, homeDir, claudeConfigDir, isKnownCodexThreadId } = {}) {
  const fsExists = (p) => existsOrArchived(p, { db });
  const fsStat = (p) => statOrArchived(p, { db });
  const choice = resolveRestoreArgsFromAgentSessions({ db, task, agentType, fsExists, fsStat, isKnownCodexThreadId });
  const cwdChoice = resolveRestoreCwdFromAgentSession({
    task, row: choice.row, agentType, fsExists, fsStat, homeDir, claudeConfigDir,
  });
  return { choice, cwdChoice };
}

function resolveCodexLinkRestoreArgs(codexLink, getResumeSpec = defaultGetResumeSpec) {
  const agentSessionId = String(codexLink?.agentSessionId || '').trim();
  if (!agentSessionId) return null;
  const resumeSessionId = String(codexLink?.providerResumeId || '').trim() || agentSessionId;
  const resumeSpec = getResumeSpec('codex', resumeSessionId);
  if (!resumeSpec) return null;
  return {
    args: resumeSpec.args.slice(),
    agentSessionId,
    resumeSessionId,
  };
}

module.exports = {
  prepareRestoreSelection,
  codexThreadKnownFromLocation,
  orderedAgentRows,
  resolveCodexLinkRestoreArgs,
  resolveRestoreCwdFromAgentSession,
  resumeSessionIdForRow,
  selectRestoreAgentSession,
  resolveRestoreArgsFromAgentSessions,
};

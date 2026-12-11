'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  findCodexSessionFiles,
  findCodexSessionFilesByFilename,
  findCodexThreadForCtmSession,
  locateCodexRollout,
  isCodexRolloutIndexFresh,
  ensureCodexRolloutIndex,
} = require('./session-history');
const { prepareRestoreSelection, codexThreadKnownFromLocation } = require('./session-restore');
const { prepareClaudeRestoreBakCandidates } = require('./resume-preflight');
const { createErrorSink } = require('./error-sink');
const transcriptSource = require('./transcript-source');
const { classifyCodexThreadOwner } = require('./codex-thread-ownership');
const { observeCodexRollout, prepareCodexDirectResumeCandidate } = require('./codex-link-preparation');
const errorSink = createErrorSink({ name: 'session-file-resolver' });
// The project-entry read asks the shared family predicate instead of spelling its
// own comparison. The `'__memda__'` default this file already carried is this build's own literal.
const { familyEquals } = require('@memda/shared/brand-family');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
let _rolloutIndexBuildWarned = false; // One warn per worker for a failed pool-side index build

function _hasTable(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch {
    return false;
  }
}

function _provider(value) {
  return String(value || '').trim().toLowerCase().replace(/[_ ]+/g, '-');
}

// the CTM tab id is not
// a Codex thread id, so the legacy `findCodexSessionFiles` full-tree walk (~/.codex/sessions read
// eagerly per rollout for a costly full scan; the read-pool path now resolves from the prebuilt index
// see below) can never find anything a cheaper lookup would not. An adopted session whose CTM
// id IS a thread id is found by filename or by the Codex state DB, both of which
// `{ indexOnly: true }` covers -- so the CTM id answers "no rollout" without walking. Ids learned as
// Codex thread ids keep the full lookup, including the metadata fallback for rollouts whose filename
// id differs from their session_meta id.
//
// the read-pool worker
// passes options.indexOnly === true. The caller there has already awaited ensureCodexRolloutIndex,
// so BOTH lookups become index-only -- a pool-side resolve never readdirSync-walks ~/.codex/sessions.
// Rollouts whose filename id differs from the thread id stay covered by findCodexSessionFiles' state
// DB lookup (findCodexStateRolloutPath), never by the walk.
function _codexRolloutsForId(candidateId, homeDir, ctmSessionId, options = {}) {
  const poolIndexOnly = options.indexOnly === true;
  const filenameOptions = poolIndexOnly ? { indexOnly: true } : undefined;
  let rollouts = [];
  try { rollouts = findCodexSessionFilesByFilename(candidateId, undefined, homeDir, filenameOptions); } catch { /* expected: an unreadable Codex tree answers "no rollout" */ }
  if (rollouts.length === 0) {
    try { rollouts = findCodexSessionFiles(candidateId, undefined, homeDir, { indexOnly: poolIndexOnly || candidateId === ctmSessionId }); } catch { /* expected: an unreadable Codex tree answers "no rollout" */ }
  }
  return rollouts;
}

// `*.jsonl` files of a subagents directory: the directory scan plus the archived members the manifest knows.
async function _subagentTranscriptNames(subagentsDir, db) {
  const names = new Set();
  let entries = [];
  try { entries = await fs.promises.readdir(subagentsDir, { withFileTypes: true }); } catch { /* expected: no subagents directory */ }
  for (const entry of entries) if (entry.isFile() && entry.name.endsWith('.jsonl')) names.add(entry.name);
  for (const member of transcriptSource.listTranscriptMembersInDir(subagentsDir, db ? { db } : {})) {
    if (member.name.endsWith('.jsonl')) names.add(member.name);
  }
  return names;
}

// subagents/workflows/<workflowId>/*.jsonl, one level below the subagents directory.
async function _workflowSubagentFiles(subagentsDir, db) {
  const workflowsDir = path.join(subagentsDir, 'workflows');
  let workflowDirs = [];
  try { workflowDirs = (await fs.promises.readdir(workflowsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { /* expected: no workflows directory */ }
  const out = [];
  for (const workflowId of workflowDirs.sort()) {
    for (const name of [...await _subagentTranscriptNames(path.join(workflowsDir, workflowId), db)].sort()) out.push({ path: path.join(workflowsDir, workflowId, name), workflowId });
  }
  return out;
}

// Every subagent transcript of one Claude main transcript: kind 'subagent', workflowId null for subagents/*.jsonl.
async function listClaudeSubagentFiles(mainPath, db) {
  const subagentsDir = path.join(String(mainPath).replace(/\.jsonl(?:\.bak)?$/, ''), 'subagents');
  const direct = [...await _subagentTranscriptNames(subagentsDir, db)].sort().map((name) => ({ path: path.join(subagentsDir, name), workflowId: null }));
  return [...direct, ...await _workflowSubagentFiles(subagentsDir, db)].map((entry) => ({ ...entry, kind: 'subagent' }));
}

async function resolveSessionFiles(options = {}) {
  const db = options.db;
  const sessionId = String(options.sessionId || '').trim();
  const projectEntry = String(options.projectEntry || '').trim();
  const homeDir = String(options.homeDir || homeDirectory() || '').trim();
  const codexIndexOnly = options.codexIndexOnly === true; // read-pool path only
  const hasRestoreTask = options.restoreTask !== undefined;
  const hasRestoreBakCandidates = options.restoreBakCandidates !== undefined;
  const hasProjectDirectoryNames = options.listClaudeProjectDirectoryNames === true;
  if (Number(hasRestoreTask) + Number(hasRestoreBakCandidates) + Number(hasProjectDirectoryNames) > 1) {
    throw Object.assign(new TypeError('Restore preparation modes are mutually exclusive'), { code: 'CTM_RESTORE_PREPARATION_CONFLICT' });
  }
  if ((options.restoreAgentType !== undefined && typeof options.restoreAgentType !== 'string')
    || (options.claudeConfigDir !== undefined && typeof options.claudeConfigDir !== 'string')
    || (options.listClaudeProjectDirectoryNames !== undefined && typeof options.listClaudeProjectDirectoryNames !== 'boolean')) {
    throw Object.assign(new TypeError('Invalid restore preparation options'), { code: 'CTM_RESTORE_PREPARATION_INVALID' });
  }
  const assertLive = typeof options.assertLive === 'function' ? options.assertLive : () => {};
  if (hasProjectDirectoryNames) {
    assertLive();
    let projectDirectoryNames;
    try { projectDirectoryNames = await fs.promises.readdir(path.join(homeDir, '.claude', 'projects')); }
    catch (error) {
      assertLive();
      if (error.code !== 'ENOENT') throw error;
      return { projectDirectoryNames: [] };
    }
    assertLive();
    return { projectDirectoryNames };
  }
  if (hasRestoreTask) {
    if (!options.restoreTask || typeof options.restoreTask !== 'object' || Array.isArray(options.restoreTask)) {
      throw Object.assign(new TypeError('Invalid restore selection preparation'), { code: 'CTM_RESTORE_PREPARATION_INVALID' });
    }
    assertLive();
    const reportError = (key, error) => errorSink.report(key, error);
    const isKnownCodexThreadId = (id) => {
      if (!id) return false;
      const located = locateCodexRollout(id, { homeDir });
      return codexThreadKnownFromLocation(located, () => (
        findCodexSessionFiles(id, null, homeDir, { indexOnly: true }).length > 0
      ), isCodexRolloutIndexFresh(homeDir), reportError);
    };
    const restoreSelection = prepareRestoreSelection({
      db, task: options.restoreTask, agentType: options.restoreAgentType, homeDir,
      claudeConfigDir: options.claudeConfigDir, isKnownCodexThreadId, reportError,
    });
    assertLive();
    return { canonicalSessionId: sessionId || String(options.restoreTask.ctm_session_id || options.restoreTask.session_id || '').trim(),
      files: [], recoveredCodex: null, restoreSelection };
  }
  if (hasRestoreBakCandidates) {
    assertLive();
    const restoreBakDecisions = await prepareClaudeRestoreBakCandidates(options.restoreBakCandidates, { db, assertLive });
    assertLive();
    return { canonicalSessionId: '', files: [], recoveredCodex: null, restoreBakDecisions };
  }
  const claudeProjectsDir = path.join(homeDir, '.claude', 'projects');
  const memdaSessionsDir = String(options.memdaSessionsDir || '').trim();
  const files = new Set();
  const codexIds = new Set(sessionId ? [sessionId] : []);
  const sessionHint = options.sessionHint && typeof options.sessionHint === 'object'
    ? options.sessionHint
    : {};
  for (const value of [sessionHint.agentSessionId, sessionHint.providerResumeId]) {
    const id = String(value || '').trim();
    if (id) codexIds.add(id);
  }
  let canonicalSessionId = sessionId;
  let recoveryRow = null;
  let recoveryTask = null;
  let recoveredCodex = null;

  const addExistingPair = async (rawPath) => {
    const filePath = String(rawPath || '').trim();
    if (!filePath) return false;
    let added = false;
    if ((await transcriptSource.statTranscript(filePath, { db })).exists) {
      files.add(filePath);
      added = true;
    }
    if (!filePath.endsWith('.bak') && (await transcriptSource.statTranscript(`${filePath}.bak`, { db })).exists) {
      files.add(`${filePath}.bak`);
      added = true;
    }
    return added;
  };

  if (db && sessionId && _hasTable(db, 'ctm_sessions') && _hasTable(db, 'agent_sessions')) {
    try {
      const owner = db.prepare(`
        SELECT id AS ctm_session_id FROM ctm_sessions WHERE id = ?
        UNION ALL
        SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?
        LIMIT 1
      `).get(sessionId, sessionId);
      canonicalSessionId = String(owner?.ctm_session_id || sessionId).trim() || sessionId;
      const rows = db.prepare(`
        SELECT agent_session_id, ctm_session_id, provider, jsonl_path, created_at, modified_at
          FROM agent_sessions
         WHERE ctm_session_id = ?
        UNION ALL
        SELECT agent_session_id, ctm_session_id, provider, jsonl_path, created_at, modified_at
          FROM agent_sessions
         WHERE agent_session_id = ?
           AND COALESCE(ctm_session_id, '') <> ?
         ORDER BY created_at ASC, modified_at ASC
      `).all(canonicalSessionId, sessionId, canonicalSessionId);
      for (const row of rows) {
        const agentId = String(row.agent_session_id || '').trim();
        if (_provider(row.provider) === 'codex' && agentId) codexIds.add(agentId);
        await addExistingPair(row.jsonl_path);
      }
    } catch {
      // Older test/legacy schemas can omit ordering columns. Preserve the same
      // source set without making schema shape part of file discovery.
      try {
        const rows = db.prepare(`
          SELECT agent_session_id, ctm_session_id, provider, jsonl_path
            FROM agent_sessions
           WHERE ctm_session_id = ?
          UNION ALL
          SELECT agent_session_id, ctm_session_id, provider, jsonl_path
            FROM agent_sessions
           WHERE agent_session_id = ?
             AND COALESCE(ctm_session_id, '') <> ?
        `).all(canonicalSessionId, sessionId, canonicalSessionId);
        for (const row of rows) {
          const agentId = String(row.agent_session_id || '').trim();
          if (_provider(row.provider) === 'codex' && agentId) codexIds.add(agentId);
          await addExistingPair(row.jsonl_path);
        }
      } catch { /* expected: the legacy ordering-column fallback failed too; recovery rows are optional */ }
    }
  }

  if (db && canonicalSessionId && _hasTable(db, 'ctm_sessions')) {
    try {
      recoveryRow = db.prepare(`
        SELECT id, provider, project_path, cwd, title, created_at, updated_at
          FROM ctm_sessions
         WHERE id = ?
      `).get(canonicalSessionId) || null;
    } catch { /* expected: an older ctm_sessions schema may lack these columns; recovery metadata is optional */ }
  }
  if (db && canonicalSessionId && _hasTable(db, 'startup_tasks')) {
    try {
      recoveryTask = db.prepare(`
        SELECT ctm_session_id, label, cmd, cwd, created_at
          FROM startup_tasks
         WHERE ctm_session_id = ?
      `).get(canonicalSessionId) || null;
    } catch { /* expected: an older startup_tasks schema may lack these columns; recovery metadata is optional */ }
  }

  for (const filePath of options.knownPaths || []) await addExistingPair(filePath);

  if (files.size === 0 && projectEntry) {
    if (familyEquals(projectEntry, String(options.memdaProjectEntry || '__memda__')) && memdaSessionsDir) {
      const root = path.resolve(memdaSessionsDir);
      const candidate = path.resolve(root, `${sessionId}.jsonl`);
      if (candidate.startsWith(`${root}${path.sep}`)) await addExistingPair(candidate);
    } else if (/^[A-Za-z0-9._-]+$/.test(projectEntry)) {
      const root = path.resolve(claudeProjectsDir);
      const candidate = path.resolve(root, projectEntry, `${sessionId}.jsonl`);
      if (candidate.startsWith(`${root}${path.sep}`)) await addExistingPair(candidate);
    }
  }

  if (files.size === 0 && db && sessionId && _hasTable(db, 'sessions')) {
    try {
      const row = db.prepare(
        `SELECT id, agent_session_id, jsonl_path, provider, project_path, cwd,
                title, first_message, model, git_branch, created_at, modified_at
           FROM sessions WHERE id = ?
         UNION ALL
         SELECT id, agent_session_id, jsonl_path, provider, project_path, cwd,
                title, first_message, model, git_branch, created_at, modified_at
           FROM sessions
          WHERE agent_session_id = ? AND id <> ?
         LIMIT 1`
      ).get(sessionId, sessionId, sessionId);
      if (!recoveryRow && row) recoveryRow = row;
      const agentId = String(row?.agent_session_id || '').trim();
      if (_provider(row?.provider) === 'codex' && agentId) codexIds.add(agentId);
      await addExistingPair(row?.jsonl_path);
    } catch { /* expected: the legacy sessions table may lack these columns; the fallback lookup is optional */ }
  }

  // Exact-name Claude fallback. The old resolver scanned every project and then
  // parsed every provider store on the main loop; doing the bounded name lookup
  // here retains file-only sessions while isolating slow/synced directories.
  const hintedProvider = _provider(
    sessionHint.provider || recoveryRow?.provider || '',
  );
  const hintedCommand = String(sessionHint.cmd || recoveryTask?.cmd || '');
  const isKnownCodex = hintedProvider === 'codex' || /(^|[\s/])codex(?:[\s]|$)/i.test(hintedCommand);
  if (files.size === 0 && sessionId && !isKnownCodex) {
    let projects = [];
    try { projects = await fs.promises.readdir(claudeProjectsDir, { withFileTypes: true }); } catch { /* expected: no readable Claude projects directory (a fresh or non-Claude home) */ }
    for (const entry of projects) {
      if (!entry.isDirectory()) continue;
      await addExistingPair(path.join(claudeProjectsDir, entry.name, `${sessionId}.jsonl`));
      const subagentsDir = path.join(claudeProjectsDir, entry.name, sessionId, 'subagents');
      for (const name of await _subagentTranscriptNames(subagentsDir, db)) files.add(path.join(subagentsDir, name));
    }
  }

  // The read-pool worker resolves off the main thread, where no index was ever built,
  // so build/refresh it here before the Codex lookups below run in index-only mode. A failed build
  // is logged once per worker and falls through to the (empty) index -- never a walk on this path.
  if (codexIndexOnly && (files.size === 0 || options.resolveCodexLink === true)) {
    try { await ensureCodexRolloutIndex(homeDir); }
    catch (e) {
      if (!_rolloutIndexBuildWarned) {
        _rolloutIndexBuildWarned = true;
        console.warn('[session-file-resolver] rollout index build failed:', e.message);
      }
    }
  }

  if (files.size === 0 || options.resolveCodexLink === true) {
    for (const candidateId of codexIds) {
      const rollouts = _codexRolloutsForId(candidateId, homeDir, sessionId, { indexOnly: codexIndexOnly });
      for (const rollout of rollouts) await addExistingPair(rollout);
    }
  }

  // A CTM shell can exist before its provider-native Codex thread is linked.
  // Preserve the old cwd/start-time recovery, but run its rollout/state scans in
  // the read worker. Exact IDs above remain the cheap first choice.
  if (files.size === 0 || options.resolveCodexLink === true) {
    let thread = null;
    try {
      thread = findCodexThreadForCtmSession({
        task: recoveryTask,
        row: recoveryRow,
        liveSession: {
          _providerId: sessionHint.provider || '',
          _providerResumeId: sessionHint.providerResumeId || '',
          _claudeSessionId: sessionHint.agentSessionId || '',
          cmd: sessionHint.cmd || '',
          cwd: sessionHint.cwd || '',
          createdAt: sessionHint.createdAt || '',
          _ctmOriginalCreatedAt: sessionHint.createdAt || '',
        },
        homeDir,
        maxDelaySec: 300,
        allowAmbiguous: false,
        excludeSubagents: true,
      });
    } catch { /* expected: no matching Codex thread, or its scan failed; recovery is optional */ }
    if (thread?.id) {
      const canonicalAgentId = String(thread._rolloutSessionId || thread.id || '').trim();
      const ownership = (db && canonicalAgentId)
        ? classifyCodexThreadOwner(db, {
          agentSessionId: canonicalAgentId,
          providerResumeId: thread.id !== canonicalAgentId ? thread.id : '',
          requestingCtmSessionId: canonicalSessionId,
          liveCtmSessionIds: Array.isArray(options.liveCtmSessionIds) ? options.liveCtmSessionIds : [],
          onError: (error) => errorSink.report('owner-lookup', error),
        })
        : { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason: 'no-row' };
      const threadSummary = {
        id: String(thread.id || '').trim(),
        cwd: String(thread.cwd || '').trim(),
        model: String(thread.model || '').trim(),
        git_branch: String(thread.git_branch || '').trim(),
        title: String(thread.title || '').trim(),
      };
      if (ownership.state === 'owned_by_other') {
        recoveredCodex = {
          blocked: true,
          reason: 'agent-owned-by-other-ctm',
          agentSessionId: canonicalAgentId,
          providerResumeId: thread.id !== canonicalAgentId ? thread.id : '',
          ownerCtmSessionId: ownership.ownerCtmSessionId,
          rolloutPath: '',
          fileSize: 0,
          modifiedAt: '',
          mtimeMs: 0,
          historyMode: 'unknown',
          metadataPresent: false,
          thread: threadSummary,
          ownership,
        };
      } else {
        const recoveredIds = [...new Set([
          thread.id,
          thread._rolloutSessionId,
        ].map(value => String(value || '').trim()).filter(Boolean))];
        let recoveredRolloutPath = '';
        await addExistingPair(thread.rollout_path);
        if (thread.rollout_path && files.has(thread.rollout_path)) {
          recoveredRolloutPath = thread.rollout_path;
        }
        for (const candidateId of recoveredIds) {
          const rollouts = _codexRolloutsForId(candidateId, homeDir, sessionId, { indexOnly: codexIndexOnly });
          for (const rollout of rollouts) {
            await addExistingPair(rollout);
            if (!recoveredRolloutPath && files.has(rollout)) recoveredRolloutPath = rollout;
          }
        }
        const rolloutPath = recoveredRolloutPath
          || [...files].find(filePath => !filePath.endsWith('.bak'))
          || '';
        const observation = await observeCodexRollout(rolloutPath, db, assertLive);
        assertLive();
        const directResumeCandidate = await prepareCodexDirectResumeCandidate({
          homeDir, ctmSessionId: canonicalSessionId, liveAgentSessionId: sessionHint.agentSessionId,
          liveCtmSessionIds: options.liveCtmSessionIds,
        }, thread.id, db, assertLive);
        assertLive();
        recoveredCodex = {
          agentSessionId: canonicalAgentId,
          providerResumeId: thread.id !== canonicalAgentId ? thread.id : '',
          rolloutPath,
          ...observation,
          directResumeCandidate,
          thread: threadSummary,
          reclaim: ownership.state === 'self_linked',
          // Design choice: the non-blocked recovered object never carries
          // ownerCtmSessionId (explicit '' for the self_linked case, absent
          // otherwise). server.js's _linkCodexThreadToSession derives
          // `owner = resolved.ownerCtmSessionId ? {...} : null`, so leaving
          // this falsy is what lets a self-linked row's reclaim proceed
          // instead of tripping the "already owned" block.
          ownerCtmSessionId: ownership.state === 'self_linked' ? '' : undefined,
          ownership,
        };
      }
    }
  }

  // Include Claude Code subagent transcripts associated with every resolved
  // owner file. These are part of the rendered conversation, not a fallback.
  for (const filePath of [...files]) {
    const sessionDir = filePath.replace(/\.jsonl(?:\.bak)?$/, '');
    const subagentsDir = path.join(sessionDir, 'subagents');
    for (const name of await _subagentTranscriptNames(subagentsDir, db)) files.add(path.join(subagentsDir, name));
  }

  return {
    canonicalSessionId,
    files: [...files],
    recoveredCodex,
  };
}

async function resolveHeartbeatTokenPaths(options = {}) {
  const items = Array.isArray(options.sessions) ? options.sessions.slice(0, 512) : [];
  const results = [];
  for (const item of items) {
    const id = String(item?.id || '').trim();
    if (!id) continue;
    const resolved = await resolveSessionFiles({
      ...options, // codexIndexOnly (set by the read-pool worker) forwards to every session
      sessionId: id,
      projectEntry: '',
      knownPaths: item.knownPaths,
      sessionHint: {
        provider: 'codex',
        agentSessionId: item.agentSessionId,
        providerResumeId: item.providerResumeId,
        cmd: item.cmd,
        cwd: item.cwd,
        createdAt: item.createdAt,
      },
    });
    const filePath = String(
      resolved.recoveredCodex?.rolloutPath
      || resolved.files.find(candidate => !String(candidate).endsWith('.bak'))
      || '',
    ).trim();
    results.push({ id, path: filePath });
  }
  return { results };
}

module.exports = { resolveHeartbeatTokenPaths, resolveSessionFiles, listClaudeSubagentFiles };

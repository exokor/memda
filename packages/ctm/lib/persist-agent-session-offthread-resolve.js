'use strict';

const path = require('path');

// The persist-agent-session-id job's per-row fs resolution
// (existingDirectoryCwd / rowHasTranscript inside lib/session-restore.js, plus
// resolveClaudeResumeCwd's own candidate scan) used to call fs.existsSync/fs.statSync
// synchronously on main once per startup_tasks row. Extracted out of lib/session-jobs.js
// (file-size ceiling) — the two-pass off-thread resolution: pass 1 replays the SAME resolver
// calls with a recording fsExists/fsStat that always answers "exists" and never touches disk,
// just collecting every path asked; pass 2 answers every fsExists/fsStat call from one batched
// off-thread stat instead. Rows are bounded (caller passes at most STARTUP_TASKS_SCAN_LIMIT),
// so the doubled DB/resolver work is cheap. Pool unavailable → the caller gets
// `{ skipped: 'stat_offthread_unavailable' }` for the whole tick (never falls back to a
// synchronous stat on main).
async function resolvePersistAgentSessionRows({
  rows,
  cols,
  coreDb,
  dbModule,
  getSession,
  detectAgentType,
  normalizeAgentType,
  resolveRestoreArgsFromAgentSessions,
  resolveRestoreCwdFromAgentSession,
  statFilesOffThread,
  dispatchOwnerMutation,
  yieldToEventLoop,
}) {
  let synced = 0;
  let skippedNoMapping = 0;

  const askedPaths = new Set();
  function recordingFsExists(p) { if (p) askedPaths.add(String(p)); return true; }
  function recordingFsStat() { return { size: 1, isDirectory: () => true, isFile: () => true }; }
  for (const r of rows) {
    const ctmSessionId = r.ctm_session_id;
    const session = getSession(ctmSessionId);
    const agentType = detectAgentType(r.cmd || session?.cmd || '') || normalizeAgentType(r.type || session?.type || '');
    if (!ctmSessionId || !agentType) continue;
    let recChoice = null;
    try {
      recChoice = resolveRestoreArgsFromAgentSessions({
        db: coreDb,
        task: { ...r, ctm_session_id: ctmSessionId, session_id: ctmSessionId },
        agentType,
        fsExists: recordingFsExists,
        fsStat: recordingFsStat,
      });
    } catch { /* expected: pass 1 is path-discovery only; real errors surface in pass 2 */ }
    try {
      resolveRestoreCwdFromAgentSession({
        task: { ...r, cwd: r.cwd, ctm_session_id: ctmSessionId, session_id: ctmSessionId },
        row: recChoice?.row || null,
        agentType,
        fsExists: recordingFsExists,
        fsStat: recordingFsStat,
      });
    } catch { /* expected: pass 1 is path-discovery only; real errors surface in pass 2 */ }
  }

  let statMap = askedPaths.size === 0 ? new Map() : null;
  if (askedPaths.size > 0 && typeof statFilesOffThread === 'function') {
    try { statMap = await statFilesOffThread([...askedPaths], 10_000); } catch { statMap = null; }
  }
  if (!statMap) return { synced: 0, skippedNoMapping: 0, skipped: 'stat_offthread_unavailable' };

  function offthreadFsExists(p) { return !!statMap.get(String(p))?.exists; }
  function offthreadFsStat(p) {
    const info = statMap.get(String(p));
    if (!info || !info.exists) {
      const err = new Error(`ENOENT: no such file or directory, stat '${p}'`);
      err.code = 'ENOENT';
      throw err;
    }
    return {
      size: Number(info.size) || 0,
      mtime: new Date(Number(info.mtimeMs) || 0),
      isDirectory: () => !!info.isDirectory,
      isFile: () => !info.isDirectory,
    };
  }

  // Per-row resolution does several DB queries; over many rows this is an unbounded scan.
  // Yield to the loop every ~25ms so a large startup_tasks table can't stall keystroke echo.
  let _lastYield = Date.now();
  for (const r of rows) {
    if (Date.now() - _lastYield > 25) { await yieldToEventLoop(); _lastYield = Date.now(); }
    const ctmSessionId = r.ctm_session_id;
    const session = getSession(ctmSessionId);
    const agentType = detectAgentType(r.cmd || session?.cmd || '') || normalizeAgentType(r.type || session?.type || '');
    if (!ctmSessionId || !agentType) continue;
    let choice = null;
    try {
      choice = resolveRestoreArgsFromAgentSessions({
        // agent_sessions is a CORE table — must route through the flip-aware core handle, not
        // the base getDb() (post-core-flip the base table is retired → "no such table").
        db: coreDb,
        task: { ...r, ctm_session_id: ctmSessionId, session_id: ctmSessionId },
        agentType,
        fsExists: offthreadFsExists,
        fsStat: offthreadFsStat,
      });
    } catch (e) {
      console.error('[persist-agent-session-id] agent_sessions resolve error:', e.message);
    }
    if (choice?.source !== 'agent_sessions' || !choice.agentSessionId) {
      skippedNoMapping++;
      continue;
    }
    const currentArgs = (() => {
      try { return JSON.stringify(JSON.parse(r.args || '[]')); } catch { return r.args || ''; }
    })();
    const nextArgs = JSON.stringify(choice.args || []);
    const projectDir = choice.row?.jsonl_path ? path.dirname(choice.row.jsonl_path) : (r.agent_project_dir || r.claude_project_dir || '');
    const currentProjectDir = r.agent_project_dir || r.claude_project_dir || '';
    const hasLegacyProjectDir = cols.has('agent_project_dir') || cols.has('claude_project_dir');
    const cwdChoice = resolveRestoreCwdFromAgentSession({
      task: { ...r, cwd: r.cwd, ctm_session_id: ctmSessionId, session_id: ctmSessionId },
      row: choice.row,
      agentType,
      fsExists: offthreadFsExists,
      fsStat: offthreadFsStat,
    });
    const needsCwdHeal = !!(cwdChoice.changed && cwdChoice.cwd && cwdChoice.cwd !== r.cwd);
    if (currentArgs === nextArgs && (!hasLegacyProjectDir || currentProjectDir === projectDir) && !needsCwdHeal) continue;
    try {
      await dispatchOwnerMutation(dbModule, 'updateStartupTaskAgentSession', [
        ctmSessionId,
        choice.agentSessionId,
        projectDir,
        choice.args,
      ], 'persist agent session id');
      if (needsCwdHeal && typeof dbModule.updateStartupTaskCwd === 'function') {
        await dispatchOwnerMutation(dbModule, 'updateStartupTaskCwd', [ctmSessionId, cwdChoice.cwd], 'persist agent session cwd');
      }
      synced++;
    } catch (e) { console.error('[persist-agent-session-id] update error:', e.message); }
  }

  return { synced, skippedNoMapping };
}

module.exports = { resolvePersistAgentSessionRows };

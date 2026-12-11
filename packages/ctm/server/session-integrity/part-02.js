// @a4-section server/session-integrity/part-02 -- moved verbatim from ../../session-integrity.js (V lines 937-1778) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let CLAUDE_PROJECTS_DIR, _activeDetectPerfTrace, _detectMismatchesInner, addFileIndexEntry, agentRowGhostVerdict,
  claudeDesktopSessions, createPerfTrace, crypto, fileEntryFromPath, fs, isProviderChildAgentRow, path,
  perfPhasesJson, printReport, readJsonlHeaderSignals, readStartupTaskProjectDir, resolveCodexCanonicalFile,
  resolveDbSessionFile, resolveMemdaLiveTranscriptPath, sessionFileIdFromPath, transcriptSource, wordSimilarity,
  writeStartupPointerGuarded;
srv.$mirrors({
  CLAUDE_PROJECTS_DIR: (v) => { CLAUDE_PROJECTS_DIR = v; },
  _activeDetectPerfTrace: (v) => { _activeDetectPerfTrace = v; },
  _detectMismatchesInner: (v) => { _detectMismatchesInner = v; },
  addFileIndexEntry: (v) => { addFileIndexEntry = v; },
  agentRowGhostVerdict: (v) => { agentRowGhostVerdict = v; },
  claudeDesktopSessions: (v) => { claudeDesktopSessions = v; },
  createPerfTrace: (v) => { createPerfTrace = v; }, crypto: (v) => { crypto = v; },
  fileEntryFromPath: (v) => { fileEntryFromPath = v; }, fs: (v) => { fs = v; },
  isProviderChildAgentRow: (v) => { isProviderChildAgentRow = v; }, path: (v) => { path = v; },
  perfPhasesJson: (v) => { perfPhasesJson = v; }, printReport: (v) => { printReport = v; },
  readJsonlHeaderSignals: (v) => { readJsonlHeaderSignals = v; },
  readStartupTaskProjectDir: (v) => { readStartupTaskProjectDir = v; },
  resolveCodexCanonicalFile: (v) => { resolveCodexCanonicalFile = v; },
  resolveDbSessionFile: (v) => { resolveDbSessionFile = v; },
  resolveMemdaLiveTranscriptPath: (v) => { resolveMemdaLiveTranscriptPath = v; },
  sessionFileIdFromPath: (v) => { sessionFileIdFromPath = v; },
  transcriptSource: (v) => { transcriptSource = v; }, wordSimilarity: (v) => { wordSimilarity = v; },
  writeStartupPointerGuarded: (v) => { writeStartupPointerGuarded = v; },
});
// @a4-prelude-end

/**
 * Perf-attribution wrapper: runs the detection scan with a phase trace,
 * attaches it as `issues.phases` (additive; a property on the array, so consumers that
 * iterate/filter it and JSON serialization of an array are both unaffected) and logs one
 * `[session-integrity] phases {...}` line for this run. Measurement only — the trace is
 * null when CTM_PERF_ATTRIBUTION is off, in which case nothing is attached or logged.
 */
function detectMismatches(db, getAllSessionFiles, opts = {}) {
  const trace = createPerfTrace();
  srv.$set('_activeDetectPerfTrace', trace);
  let issues;
  try {
    issues = _detectMismatchesInner(db, getAllSessionFiles, trace, opts);
  } finally {
    srv.$set('_activeDetectPerfTrace', null);
  }
  if (trace) {
    trace.lap('finalize', 1);
    issues.phases = trace.phases;
    console.log(`[session-integrity] phases ${perfPhasesJson('detect', trace)}`);
  }
  return issues;
}


// --- Recovery ---

/**
 * Attempt to fix detected issues. Only applies safe, non-destructive fixes.
 * Returns { fixed: number, skipped: number, actions: string[] }.
 */
function recoverMismatches(db, issues, getAllSessionFiles, opts = {}) {
  const result = { fixed: 0, skipped: 0, actions: [] };
  // The wrong_mapping auto-recovery below referenced a bare
  // `telemetry` that was never a binding here, so `telemetry && telemetry.track(...)` threw a
  // ReferenceError (swallowed by its `catch {}`) and `wrong_mapping_auto_recovered` never fired.
  // Declare it from opts; a missing entry stays a silent no-op via the existing guard.
  const telemetry = opts.telemetry;

  // Build file index for recovery lookups
  const fileIndex = {};
  try {
    for (const { filePath, projectEntry } of getAllSessionFiles()) {
      addFileIndexEntry(fileIndex, filePath, projectEntry);
    }
  } catch {}

  for (const issue of issues) {
    switch (issue.type) {
      case 'codex_startup_resume_target_stale': {
        const agentId = String(issue.details?.agent_session_id || '').trim();
        const resumeId = String(issue.details?.canonical_resume_id || issue.details?.provider_resume_id || agentId || '').trim();
        if (!issue.sessionId || !agentId || !resumeId) { result.skipped++; break; }
        try {
          const projectDir = issue.details?.jsonl_path ? path.dirname(issue.details.jsonl_path) : '';
          // Guarded writer (lib/startup-pointer-write.js) — an active transition's candidate fork is refused.
          const fixed = writeStartupPointerGuarded(db, issue.sessionId, ['resume', resumeId], projectDir);
          let removedSelfRows = 0;
          if (issue.details?.has_empty_self_row) {
            removedSelfRows = db.prepare(`
              DELETE FROM agent_sessions
              WHERE ctm_session_id = ?
                AND agent_session_id = ?
                AND COALESCE(jsonl_path, '') = ''
                AND COALESCE(file_size, 0) <= 0
            `).run(issue.sessionId, issue.sessionId).changes || 0;
          }
          if (fixed > 0 || removedSelfRows > 0) {
            result.fixed++;
            result.actions.push(`Repaired Codex startup resume for ${issue.sessionId.slice(0, 8)} → ${resumeId.slice(0, 8)}${removedSelfRows ? '; removed empty CTM self row' : ''}`);
          } else {
            result.skipped++;
          }
        } catch (e) {
          result.skipped++;
          result.actions.push(`Failed Codex startup resume repair for ${issue.sessionId.slice(0, 8)}: ${e.message}`);
        }
        break;
      }

      case 'codex_provider_resume_cross_claim': {
        const agentId = issue.details?.agent_session_id || '';
        const resumeId = issue.details?.provider_resume_id || '';
        if (!agentId || !resumeId || !issue.sessionId) { result.skipped++; break; }
        try {
          let fixed = 0;
          fixed += db.prepare(`
            UPDATE agent_sessions
            SET provider_resume_id = '',
                updated_at = datetime('now')
            WHERE ctm_session_id = ?
              AND agent_session_id = ?
              AND provider_resume_id = ?
          `).run(issue.sessionId, agentId, resumeId).changes || 0;

          try {
            const task = db.prepare('SELECT args FROM startup_tasks WHERE ctm_session_id = ?').get(issue.sessionId);
            if (task?.args) {
              const args = JSON.parse(task.args);
              if (Array.isArray(args)) {
                let changed = false;
                const healedArgs = args.map((arg) => {
                  if (arg === resumeId) {
                    changed = true;
                    return agentId;
                  }
                  return arg;
                });
                if (changed) {
                  // Guarded writer; the stored dir columns are handed back so the alias heal never clears them.
                  fixed += writeStartupPointerGuarded(
                    db, issue.sessionId, healedArgs, readStartupTaskProjectDir(db, issue.sessionId),
                  );
                }
              }
            }
          } catch {}

          if (fixed > 0) {
            result.fixed++;
            result.actions.push(`Cleared stale Codex resume alias ${resumeId.slice(0, 8)} from ${issue.sessionId.slice(0, 8)}; restore will use ${agentId.slice(0, 8)}`);
          } else {
            result.skipped++;
          }
        } catch (e) {
          result.skipped++;
          result.actions.push(`Failed stale Codex resume alias cleanup for ${issue.sessionId.slice(0, 8)}: ${e.message}`);
        }
        break;
      }

      case 'codex_agent_jsonl_mismatch': {
        const oldAgentId = issue.details?.agent_session_id || '';
        const newAgentId = issue.details?.file_agent_session_id || '';
        const resumeId = issue.details?.provider_resume_id || oldAgentId;
        if (!oldAgentId || !newAgentId || oldAgentId === newAgentId) { result.skipped++; break; }
        try {
          const existing = db.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(newAgentId);
          const dbJsonlPath = issue.details?.db_jsonl_path || '';
          const dbJsonlFileId = sessionFileIdFromPath(dbJsonlPath);
          if (existing && existing.ctm_session_id && existing.ctm_session_id !== issue.sessionId) {
            if (!dbJsonlPath || dbJsonlFileId === newAgentId) {
              db.prepare(`
                UPDATE agent_sessions
                SET jsonl_path = '',
                    file_size = 0,
                    modified_at = '',
                    provider_resume_id = CASE WHEN provider_resume_id = ? THEN '' ELSE provider_resume_id END,
                    updated_at = datetime('now')
                WHERE ctm_session_id = ? AND agent_session_id = ?
              `).run(newAgentId, issue.sessionId, oldAgentId);
              result.fixed++;
              result.actions.push(`Cleared stale Codex JSONL claim for ${issue.sessionId.slice(0, 8)}: ${newAgentId.slice(0, 8)} already belongs to ${existing.ctm_session_id.slice(0, 8)}`);
            } else {
              result.skipped++;
              result.actions.push(`Skipped Codex state alias ${oldAgentId.slice(0, 8)} -> ${newAgentId.slice(0, 8)}; stored JSONL still points at ${dbJsonlFileId.slice(0, 8)}`);
            }
            break;
          }

          const row = db.prepare('SELECT first_message, jsonl_path FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?')
            .get(issue.sessionId, oldAgentId);
          const dbFirstMessage = row?.first_message || issue.details?.db_first_message || '';
          if (dbFirstMessage && issue.details?.jsonl_path) {
            const candidateSignals = readJsonlHeaderSignals(issue.details.jsonl_path, {
              size: issue.details.file_size || 0,
            });
            const similarities = candidateSignals.userMessages
              .filter(m => m && m.length > 20)
              .map(m => wordSimilarity(dbFirstMessage, m))
              .filter(score => score !== null);
            if (similarities.length > 0 && Math.max(...similarities) < 0.1) {
              if (!dbJsonlPath || dbJsonlFileId === newAgentId) {
                db.prepare(`
                  UPDATE agent_sessions
                  SET jsonl_path = '',
                      file_size = 0,
                      modified_at = '',
                      provider_resume_id = CASE WHEN provider_resume_id = ? THEN '' ELSE provider_resume_id END,
                      updated_at = datetime('now')
                  WHERE ctm_session_id = ? AND agent_session_id = ?
                `).run(newAgentId, issue.sessionId, oldAgentId);
                result.fixed++;
                result.actions.push(`Cleared low-confidence Codex JSONL claim for ${issue.sessionId.slice(0, 8)}; candidate ${newAgentId.slice(0, 8)} did not match first message`);
              } else {
                result.skipped++;
                result.actions.push(`Skipped low-confidence Codex alias ${oldAgentId.slice(0, 8)} -> ${newAgentId.slice(0, 8)}; first message does not match`);
              }
              break;
            }
          }

          db.prepare(`
            UPDATE agent_sessions
            SET agent_session_id = ?,
                provider_resume_id = ?,
                jsonl_path = ?,
                file_size = ?,
                modified_at = ?,
                updated_at = datetime('now')
            WHERE ctm_session_id = ? AND agent_session_id = ?
          `).run(
            newAgentId,
            resumeId !== newAgentId ? resumeId : '',
            issue.details?.jsonl_path || '',
            issue.details?.file_size || 0,
            issue.details?.modified_at || '',
            issue.sessionId,
            oldAgentId
          );
          const hasMessages = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'").get();
          if (hasMessages) {
            db.prepare(`
              UPDATE session_messages
              SET ctm_session_id = ?
              WHERE ctm_session_id = ?
                AND NOT EXISTS (SELECT 1 FROM session_messages WHERE ctm_session_id = ?)
            `).run(newAgentId, oldAgentId, newAgentId);
          }
          result.fixed++;
          result.actions.push(`Repaired Codex agent id ${oldAgentId.slice(0, 8)} -> ${newAgentId.slice(0, 8)} and preserved resume id ${resumeId.slice(0, 8)}`);
        } catch (e) {
          result.skipped++;
          result.actions.push(`Failed Codex id repair for ${oldAgentId.slice(0, 8)}: ${e.message}`);
        }
        break;
      }

      case 'missing_file': {
        // Defense in depth: a memda session's row shouldn't reach recovery at
        // all now that detection re-resolves at the live-data path first (Check 1 above), but a
        // stale already-persisted issue from before this fix (or a caller invoking recovery on
        // an externally-supplied issue list) could still land here. Re-check before the .bak
        // search / file_size clear below — clearing file_size for a session whose transcript is
        // very much alive is the exact bug this fixes. UNCONDITIONAL (no provider/path
        // gate): the incident's legacy row carried provider='' and jsonl_path='', so no
        // provider/path marker can identify it as memda — only the live-data probe can.
        if (resolveMemdaLiveTranscriptPath(issue.sessionId, '') || (issue.details?.db_jsonl_path && transcriptSource.statTranscriptSync(issue.details.db_jsonl_path).exists)) {
          result.skipped++;
          result.actions.push(`Skipped ${String(issue.sessionId || '').slice(0, 8)}: memda transcript exists at live-data path`);
          break;
        }
        // Try to find .bak variant
        const fileId = issue.details.expected_file_id;
        if (!fileId) { result.skipped++; break; }
        let found = false;
        try {
          // `break` here would exit the whole switch case (not just the .bak scan),
          // silently skipping the "delete orphan row" fallback below whenever this
          // dir doesn't exist (any hermetic test env, or a real box with no legacy
          // .claude/projects tree) -- guard with a conditional instead.
          if (fs.existsSync(CLAUDE_PROJECTS_DIR)) {
            for (const entry of fs.readdirSync(CLAUDE_PROJECTS_DIR)) {
              const bakPath = path.join(CLAUDE_PROJECTS_DIR, entry, `${fileId}.jsonl.bak`);
              if (fs.existsSync(bakPath) && !transcriptSource.manifestBlocksBakCopy(bakPath.replace(/\.bak$/, ''))) {
                // Restore .bak to .jsonl
                const jsonlPath = bakPath.replace(/\.bak$/, '');
                fs.copyFileSync(bakPath, jsonlPath);
                const stat = fs.statSync(jsonlPath);
                db.prepare('UPDATE agent_sessions SET jsonl_path = ?, file_size = ?, modified_at = ?, updated_at = datetime(\'now\') WHERE ctm_session_id = ?')
                  .run(jsonlPath, stat.size, stat.mtime.toISOString(), issue.sessionId);
                result.fixed++;
                result.actions.push(`Restored ${fileId.slice(0, 8)}.jsonl from .bak`);
                found = true;
                break;
              }
            }
          }
        } catch {}
        if (!found) {
          // File is gone. Delete the orphan agent_sessions row only for a TRUE ghost (no stored
          // text, manifest row, pin or trash entry); scoped to the (ctm, agent) pair. Otherwise keep identity.
          try {
            const expectedFileId = issue.details?.expected_file_id;
            if (expectedFileId && expectedFileId !== issue.sessionId) {
              const verdict = agentRowGhostVerdict(db, issue.sessionId, expectedFileId, issue.details?.jsonl_path, { textDb: opts.textDb });
              if (!verdict.ghost) { result.skipped++; result.actions.push(`Kept identity of ${expectedFileId.slice(0, 8)} (file missing, not a ghost: ${verdict.reasons.join(',')})`); break; }
              const info = db.prepare("DELETE FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?")
                .run(issue.sessionId, expectedFileId);
              if (info.changes > 0) {
                result.fixed++;
                result.actions.push(`Deleted orphan agent_session ${expectedFileId.slice(0, 8)} for ctm ${issue.sessionId.slice(0, 8)} (file missing)`);
              } else {
                result.skipped++;
                result.actions.push(`No-op for ${issue.sessionId.slice(0, 8)} (0 rows matched: orphan delete)`);
              }
            } else {
              // Legacy case: agent_session_id == ctm_session_id. Don't delete
              // the row — that would break the tab. Just zero file_size.
              const info = db.prepare("UPDATE agent_sessions SET file_size = 0, updated_at = datetime('now') WHERE ctm_session_id = ? AND agent_session_id = ?")
                .run(issue.sessionId, issue.sessionId);
              if (info.changes > 0) {
                result.fixed++;
                result.actions.push(`Cleared file_size for ${issue.sessionId.slice(0, 8)} (file deleted, legacy row)`);
              } else {
                result.skipped++;
                result.actions.push(`No-op for ${issue.sessionId.slice(0, 8)} (0 rows matched: legacy file_size clear)`);
              }
            }
          } catch {
            result.skipped++;
          }
        }
        break;
      }

      case 'stale_metadata': {
        // Refresh metadata from actual file
        const fileId = issue.details.file_id;
        const isCodex = issue.details?.db_provider === 'codex';
        const file = (isCodex
          ? resolveCodexCanonicalFile(fileId, fileIndex)
          : null)
          || fileIndex[fileId]
          || fileEntryFromPath(issue.details?.db_jsonl_path, fileId)
          || (!isCodex ? resolveDbSessionFile({ provider: 'codex', jsonl_path: issue.details?.db_jsonl_path || '' }, fileId, fileIndex) : null);
        if (!file) { result.skipped++; break; }
        try {
          const agentSessionId = issue.details?.agent_session_id || '';
          if (agentSessionId) {
            db.prepare('UPDATE agent_sessions SET jsonl_path = ?, file_size = ?, modified_at = ?, updated_at = datetime(\'now\') WHERE ctm_session_id = ? AND agent_session_id = ?')
              .run(file.filePath, file.stat.size, file.stat.mtime.toISOString(), issue.sessionId, agentSessionId);
          } else {
            db.prepare('UPDATE agent_sessions SET jsonl_path = ?, file_size = ?, modified_at = ?, updated_at = datetime(\'now\') WHERE ctm_session_id = ?')
              .run(file.filePath, file.stat.size, file.stat.mtime.toISOString(), issue.sessionId);
          }
          result.fixed++;
          result.actions.push(`Refreshed metadata for ${issue.sessionId.slice(0, 8)} (${issue.details.db_file_size} -> ${file.stat.size})`);
        } catch {
          result.skipped++;
        }
        break;
      }

      case 'timestamp_drift': {
        // Fix timestamp from JSONL timestamp. Do not use filesystem birthtime:
        // it changes under copy/sync/restore and caused fresh dev DBs to
        // rewrite conversation chronology to the wrong date.
        const ts = issue.details?.file_created_at;
        if (!ts) { result.skipped++; break; }
        try {
          db.prepare('UPDATE ctm_sessions SET created_at = ?, updated_at = datetime(\'now\') WHERE id = ?')
            .run(ts, issue.sessionId);
          result.fixed++;
          result.actions.push(`Fixed timestamp for ${issue.sessionId.slice(0, 8)} (drift ${issue.details.drift_seconds}s)`);
        } catch {
          result.skipped++;
        }
        break;
      }

      case 'duplicate_claim': {
        // Keep the row with the most recent updated_at, remove agent_session_id from others
        const claimers = issue.details.claimed_by;
        if (!claimers || claimers.length < 2) { result.skipped++; break; }
        try {
          const rows = claimers.map(id =>
            db.prepare(`
              SELECT c.id, c.updated_at, c.user_renamed, c.starred, a.file_size, a.agent_session_id
              FROM ctm_sessions c LEFT JOIN agent_sessions a ON a.ctm_session_id = c.id
              WHERE c.id = ?
            `).get(id)
          ).filter(Boolean);
          // Prefer: user_renamed > starred > largest file_size > most recent updated_at
          rows.sort((a, b) => {
            if (a.user_renamed !== b.user_renamed) return b.user_renamed - a.user_renamed;
            if (a.starred !== b.starred) return b.starred - a.starred;
            if ((a.file_size || 0) !== (b.file_size || 0)) return (b.file_size || 0) - (a.file_size || 0);
            return (b.updated_at || '').localeCompare(a.updated_at || '');
          });
          const keeper = rows[0];
          const unlinkLosers = db.transaction((losers) => {
            for (const row of losers) {
              // Unlink the agent_session from the losing ctm_session (delete the agent_sessions row for this CTM)
              db.prepare("DELETE FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?")
                .run(row.id, issue.details.agent_session_id);
            }
          });
          unlinkLosers(rows.slice(1));
          result.fixed++;
          result.actions.push(`Resolved duplicate claim on ${issue.details.agent_session_id.slice(0, 8)}: kept ${keeper.id.slice(0, 8)}, unlinked ${rows.length - 1} others`);
        } catch {
          result.skipped++;
        }
        break;
      }

      case 'orphan_agent_session': {
        // Auto-create a ctm_session parent for orphaned agent_sessions.
        // This restores the invariant for top-level agent_sessions. Provider
        // child threads are intentionally parentless from CTM's tab model.
        const agentId = issue.details.agent_session_id;
        if (!agentId) { result.skipped++; break; }
        if (isProviderChildAgentRow(issue.details || {})) {
          result.skipped++;
          result.actions.push(`Skipped provider child agent ${agentId.slice(0, 8)}; child threads are not CTM tabs`);
          break;
        }
        try {
          const txn = db.transaction(() => {
            // Create a new ctm_session using the agent_session_id as the CTM id
            db.prepare(`
              INSERT OR IGNORE INTO ctm_sessions (id, provider, project_path, cwd, title)
              VALUES (?, 'claude', ?, ?, '')
            `).run(agentId, issue.details.project_path || '', issue.details.project_path || '');
            // Link the agent_session to its new parent
            db.prepare('UPDATE agent_sessions SET ctm_session_id = ? WHERE agent_session_id = ?')
              .run(agentId, agentId);
          });
          txn();
          result.fixed++;
          result.actions.push(`Created ctm_session parent for orphan agent ${agentId.slice(0, 8)}`);
        } catch (e) {
          console.error('[session-integrity] Failed to fix orphan agent_session:', e.message);
          result.skipped++;
        }
        break;
      }

      case 'wrong_mapping': {
        // Fail-safe auto-recovery: only unlink when (a) the flagged row's
        // slug differs from the tab's canonical AND (b) another agent_session
        // row for the same tab has a matching slug (or is the self-ref).
        // Otherwise, keep the legacy [MANUAL] log — we don't touch tabs we
        // can't safely re-home.
        const d = issue.details || {};
        const ctmId = d.ctm_session_id;
        const badAgent = d.agent_session_id;
        const canonical = d.canonical_slug;
        if (!ctmId || !badAgent || !canonical) {
          // Legacy content-mismatch case without slug context — stay conservative.
          result.skipped++;
          result.actions.push(`[MANUAL] Wrong mapping detected for ${issue.sessionId.slice(0, 8)} — needs manual review`);
          break;
        }
        try {
          const rescue = db.prepare(
            "SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id != ? AND (slug = ? OR agent_session_id = ?) ORDER BY CASE WHEN agent_session_id = ? THEN 0 ELSE 1 END, created_at ASC LIMIT 1"
          ).get(ctmId, badAgent, canonical, ctmId, ctmId);
          if (!rescue) {
            result.skipped++;
            result.actions.push(`[MANUAL] Wrong mapping for ${issue.sessionId.slice(0, 8)} — no safe replacement; needs manual review`);
            break;
          }
          // Snapshot the row we're about to delete so we can recreate it
          // as a standalone after the DELETE.
          const badRow = db.prepare('SELECT jsonl_path, slug FROM agent_sessions WHERE agent_session_id = ?').get(badAgent);
          const verdict = agentRowGhostVerdict(db, ctmId, badAgent, '', { unlessFileExists: true, textDb: opts.textDb }); // never erase a stored session
          if (!verdict.ghost) { result.skipped++; result.actions.push(`Kept identity of ${badAgent.slice(0, 8)} (wrong mapping, file missing, not a ghost: ${verdict.reasons.join(',')})`); break; }
          const txn = db.transaction(() => {
            db.prepare('DELETE FROM agent_sessions WHERE agent_session_id = ? AND ctm_session_id = ?').run(badAgent, ctmId);
            if (badRow && badRow.jsonl_path && transcriptSource.statTranscriptSync(claudeDesktopSessions.sourcePathForStat(badRow.jsonl_path)).exists) {
              const existingCtm = db.prepare('SELECT id FROM ctm_sessions WHERE id = ?').get(badAgent);
              if (!existingCtm) {
                db.prepare("INSERT OR IGNORE INTO ctm_sessions (id, provider, created_at, updated_at) VALUES (?, 'claude', datetime('now'), datetime('now'))").run(badAgent);
                db.prepare("INSERT OR IGNORE INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, slug, created_at, updated_at) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))").run(badAgent, badAgent, badRow.jsonl_path, badRow.slug || '');
              }
            }
          });
          txn();
          result.fixed++;
          result.actions.push(`[AUTO] Wrong mapping: unlinked ${badAgent.slice(0, 8)} from ${ctmId.slice(0, 8)}, reset to ${rescue.agent_session_id.slice(0, 8)} (canonical=${canonical})`);
          try { telemetry && telemetry.track && telemetry.track('wrong_mapping_auto_recovered', { ctm: ctmId.slice(0, 8), removed: badAgent.slice(0, 8), replacement: rescue.agent_session_id.slice(0, 8), canonical }); } catch {}
        } catch (e) {
          console.error('[session-integrity] wrong_mapping auto-recovery failed:', e.message);
          result.skipped++;
          result.actions.push(`[MANUAL] Wrong mapping for ${issue.sessionId.slice(0, 8)} — recovery error: ${e.message}`);
        }
        break;
      }

      default:
        // orphan_file, scan_error, etc. — handled by normal session list refresh
        result.skipped++;
        break;
    }
  }

  return result;
}

function _tableColumns(db, table) {
  try { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)); }
  catch { return new Set(); }
}

function _updateColumns(db, table, keyColumn, keyValue, values) {
  const cols = _tableColumns(db, table);
  const sets = [];
  const args = [];
  for (const [col, value] of Object.entries(values || {})) {
    if (!cols.has(col)) continue;
    sets.push(`${col} = ?`);
    args.push(value);
  }
  if (cols.has('updated_at')) sets.push("updated_at = datetime('now')");
  if (sets.length === 0) return 0;
  args.push(keyValue);
  return db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${keyColumn} = ?`).run(...args).changes || 0;
}

function _dirForJsonl(jsonlPath) {
  return jsonlPath ? path.dirname(jsonlPath) : '';
}

/**
 * Repair the exact Codex two-tab swap created when startup_tasks.args still
 * points at one provider session while agent_sessions points at the other tab's
 * provider session. This is intentionally narrow: it only runs for the relink
 * audit's explicit two-way Codex swap verdict and only swaps ownership between
 * the two already-present agent rows.
 */
function repairSafeRelinkSwaps(db, auditResult = null) {
  const result = { fixed: 0, skipped: 0, actions: [] };
  let audit = auditResult;
  try {
    if (!audit) {
      const { auditRelink } = require('./lib/relink-audit');
      audit = auditRelink({ db });
    }
  } catch (e) {
    result.skipped++;
    result.actions.push(`[MANUAL] relink audit failed: ${e.message}`);
    return result;
  }

  const tabs = Array.isArray(audit?.tabs) ? audit.tabs : [];
  const byCtm = new Map(tabs.map(t => [t.ctm_session_id, t]));
  const seenPairs = new Set();

  for (const tab of tabs) {
    const d = tab.details || {};
    if (tab.verdict !== 'cross_linked') continue;
    if (d.reason !== 'codex startup resume target and agent_session_id are swapped with another tab') continue;
    const ctmA = d.ctm_session_id || tab.ctm_session_id;
    const ctmB = d.other_ctm_session_id;
    const desiredA = d.args_resume_id;
    const desiredB = d.startup_agent_id;
    if (!ctmA || !ctmB || !desiredA || !desiredB) { result.skipped++; continue; }
    const pairKey = [ctmA, ctmB].sort().join(':');
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);

    const other = byCtm.get(ctmB);
    if (!other || other.details?.args_resume_id !== desiredB || other.details?.startup_agent_id !== desiredA) {
      result.skipped++;
      result.actions.push(`[MANUAL] Codex swap for ${ctmA.slice(0, 8)} is not symmetric; skipped`);
      continue;
    }

    try {
      const rowA = db.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(desiredA);
      const rowB = db.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(desiredB);
      const stA = db.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(ctmA);
      const stB = db.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(ctmB);
      const ctmRowA = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(ctmA) || {};
      const ctmRowB = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(ctmB) || {};
      if (!rowA || !rowB || !stA || !stB) {
        result.skipped++;
        result.actions.push(`[MANUAL] Codex swap for ${ctmA.slice(0, 8)} missing DB rows; skipped`);
        continue;
      }
      if (rowA.ctm_session_id !== ctmB || rowB.ctm_session_id !== ctmA) {
        result.skipped++;
        result.actions.push(`[MANUAL] Codex swap for ${ctmA.slice(0, 8)} changed since audit; skipped`);
        continue;
      }
      if ((rowA.jsonl_path && !transcriptSource.statTranscriptSync(rowA.jsonl_path).exists) || (rowB.jsonl_path && !transcriptSource.statTranscriptSync(rowB.jsonl_path).exists)) {
        result.skipped++;
        result.actions.push(`[MANUAL] Codex swap for ${ctmA.slice(0, 8)} has missing JSONL; skipped`);
        continue;
      }

      const txn = db.transaction(() => {
        db.prepare(`
          UPDATE agent_sessions
          SET ctm_session_id = ?,
              provider_resume_id = CASE WHEN provider_resume_id = ? THEN '' ELSE provider_resume_id END,
              updated_at = datetime('now')
          WHERE agent_session_id = ?
        `).run(ctmA, desiredB, desiredA);
        db.prepare(`
          UPDATE agent_sessions
          SET ctm_session_id = ?,
              provider_resume_id = CASE WHEN provider_resume_id = ? THEN '' ELSE provider_resume_id END,
              updated_at = datetime('now')
          WHERE agent_session_id = ?
        `).run(ctmB, desiredA, desiredB);

        const projectA = rowA.project_path || stA.cwd || ctmRowA.cwd || '';
        const projectB = rowB.project_path || stB.cwd || ctmRowB.cwd || '';
        _updateColumns(db, 'startup_tasks', 'ctm_session_id', ctmA, {
          agent_session_id: desiredA,
          claude_session_id: desiredA,
          agent_project_dir: _dirForJsonl(rowA.jsonl_path),
          claude_project_dir: _dirForJsonl(rowA.jsonl_path),
          cwd: projectA,
          worktree_path: /\/\.(?:claude|memda)\/worktrees\//.test(projectA) ? projectA : null,
        });
        _updateColumns(db, 'startup_tasks', 'ctm_session_id', ctmB, {
          agent_session_id: desiredB,
          claude_session_id: desiredB,
          agent_project_dir: _dirForJsonl(rowB.jsonl_path),
          claude_project_dir: _dirForJsonl(rowB.jsonl_path),
          cwd: projectB,
          worktree_path: /\/\.(?:claude|memda)\/worktrees\//.test(projectB) ? projectB : null,
        });
        _updateColumns(db, 'ctm_sessions', 'id', ctmA, {
          provider: 'codex',
          project_path: projectA,
          cwd: projectA,
          title: ctmRowA.user_renamed ? ctmRowA.title : (stA.label || rowA.first_message || ctmRowA.title || ''),
        });
        _updateColumns(db, 'ctm_sessions', 'id', ctmB, {
          provider: 'codex',
          project_path: projectB,
          cwd: projectB,
          title: ctmRowB.user_renamed ? ctmRowB.title : (stB.label || rowB.first_message || ctmRowB.title || ''),
        });
      });
      txn();
      result.fixed++;
      result.actions.push(`[AUTO] Codex swap: ${ctmA.slice(0, 8)} now owns ${desiredA.slice(0, 8)}, ${ctmB.slice(0, 8)} now owns ${desiredB.slice(0, 8)}`);
    } catch (e) {
      result.skipped++;
      result.actions.push(`[MANUAL] Codex swap for ${ctmA.slice(0, 8)} recovery error: ${e.message}`);
    }
  }

  return result;
}


// --- Telemetry Reporting ---

const INTEGRITY_ISSUE_TELEMETRY_TTL_MS = 6 * 60 * 60 * 1000;
const INTEGRITY_ISSUE_TELEMETRY_DETAIL_CAP = 5;
const _lastIntegrityIssueTelemetry = new Map();

function integrityDetailTelemetryEnabled() {
  const value = String(process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY || '').toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function integrityIssueTelemetryKey(issue) {
  const details = issue && issue.details && typeof issue.details === 'object'
    ? Object.keys(issue.details).sort().join('|')
    : typeof issue?.details;
  return [
    issue?.type || 'unknown',
    issue?.severity || 'unknown',
    details,
  ].join(':');
}

function shouldReportIntegrityIssue(issue, now = Date.now()) {
  const key = integrityIssueTelemetryKey(issue);
  const last = _lastIntegrityIssueTelemetry.get(key) || 0;
  if (now - last < INTEGRITY_ISSUE_TELEMETRY_TTL_MS) return false;
  _lastIntegrityIssueTelemetry.set(key, now);
  if (_lastIntegrityIssueTelemetry.size > 1000) {
    for (const [k, ts] of _lastIntegrityIssueTelemetry) {
      if (now - ts > INTEGRITY_ISSUE_TELEMETRY_TTL_MS) _lastIntegrityIssueTelemetry.delete(k);
    }
  }
  return true;
}

function integrityIssueTelemetryDetails(issue) {
  const details = issue && issue.details && typeof issue.details === 'object'
    ? issue.details
    : {};
  const detailKeys = Object.keys(details).sort();
  const detailsHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(details))
    .digest('hex')
    .slice(0, 16);
  return {
    detail_keys: detailKeys.join(','),
    details_hash: detailsHash,
  };
}

function integrityIssueTelemetrySummary(issues) {
  const byType = {};
  const bySeverity = {};
  const sampleHashes = [];
  const seenHashes = new Set();
  for (const issue of issues || []) {
    const type = issue?.type || 'unknown';
    const severity = issue?.severity || 'unknown';
    byType[type] = (byType[type] || 0) + 1;
    bySeverity[severity] = (bySeverity[severity] || 0) + 1;
    if (sampleHashes.length < 10) {
      const details = integrityIssueTelemetryDetails(issue);
      const key = `${type}:${severity}:${details.details_hash}`;
      if (!seenHashes.has(key)) {
        seenHashes.add(key);
        sampleHashes.push({
          type,
          severity,
          detail_keys: details.detail_keys,
          details_hash: details.details_hash,
        });
      }
    }
  }
  return {
    issue_count: (issues || []).length,
    by_type: JSON.stringify(byType),
    by_severity: JSON.stringify(bySeverity),
    sample_hashes: JSON.stringify(sampleHashes),
  };
}

/**
 * Report integrity check results to telemetry with bounded debug context.
 */
function reportToTelemetry(telemetry, issues, recovery) {
  if (!telemetry || typeof telemetry.track !== 'function') return;

  // Summary event
  const bySeverity = { critical: 0, error: 0, warning: 0, info: 0 };
  const byType = {};
  for (const issue of issues) {
    bySeverity[issue.severity] = (bySeverity[issue.severity] || 0) + 1;
    byType[issue.type] = (byType[issue.type] || 0) + 1;
  }

  telemetry.track('session_integrity_check', {
    total_issues: issues.length,
    ...bySeverity,
    by_type: JSON.stringify(byType),
    recovery_fixed: recovery ? recovery.fixed : 0,
    recovery_skipped: recovery ? recovery.skipped : 0,
  });

  // One low-cardinality issue summary keeps fleet visibility without emitting
  // one telemetry row per mismatched session. Detailed issue rows are opt-in for
  // local debugging because old fleets made this event type very noisy.
  const serious = issues.filter(i => i.severity === 'error' || i.severity === 'critical');
  if (serious.length > 0) {
    telemetry.track('session_integrity_issue_summary', integrityIssueTelemetrySummary(serious));
  }

  if (integrityDetailTelemetryEnabled()) {
    for (const issue of serious.filter(issue => shouldReportIntegrityIssue(issue)).slice(0, INTEGRITY_ISSUE_TELEMETRY_DETAIL_CAP)) {
      const detailMeta = integrityIssueTelemetryDetails(issue);
      telemetry.track('session_integrity_issue', {
        type: issue.type,
        severity: issue.severity,
        session_id: issue.sessionId ? issue.sessionId.slice(0, 8) : null,
        ...detailMeta,
      });
    }
  }

  // Recovery actions
  if (recovery && recovery.actions.length > 0) {
    telemetry.track('session_integrity_recovery', {
      fixed: recovery.fixed,
      skipped: recovery.skipped,
      actions: JSON.stringify(recovery.actions.slice(0, 20)),
    });
  }
}


// --- Console Report ---
// printReport now lives in lib/session-integrity-report.js; imported at the top.


// --- Orchestrator (call from server.js) ---

/**
 * Run detection + recovery + telemetry reporting.
 * Called periodically or on demand via API.
 * @param {object} opts - { db, getAllSessionFiles, telemetry, autoRecover, broadcastToAll }
 * @returns {{ issues, recovery }}
 */
function runIntegrityCheck(opts) {
  const { db, getAllSessionFiles, telemetry: telem, autoRecover = true } = opts;

  const issues = detectMismatches(db, getAllSessionFiles);

  let recovery = null;
  if (autoRecover) {
    const recoverable = issues.filter(i =>
      i.severity !== 'info' || i.type === 'stale_metadata' || i.type === 'timestamp_drift'
    );
    if (recoverable.length > 0) {
      // Forward this function's own `telemetry` (destructured as `telem` above) so the
      // auto-recovery events reach the caller's telemetry, exactly like reportToTelemetry below.
      recovery = recoverMismatches(db, recoverable, getAllSessionFiles, { textDb: opts.textDb, telemetry: telem });
    }
  }

  // Additionally run the relink audit to surface tab↔JSONL cross-contamination.
  // This is READ-ONLY — never auto-recovers, since the repair is ambiguous
  // (user may have recent work in the wrongly-linked JSONL).
  let crossLinks = [];
  let relinkRecovery = null;
  try {
    // Lazy-require to avoid circular init
    const { auditRelink } = require('./lib/relink-audit');
    const audit = auditRelink({ db });
    crossLinks = audit.tabs
      .filter(t => t.verdict === 'cross_linked')
      .map(t => ({
        ctm_session_id: t.ctm_session_id,
        label: t.label,
        startup_target: t.startup_agent_id,
        reason: t.details?.reason || 'cross_linked',
        suggested_fix: t.details?.suggested_fix || null,
      }));
    if (crossLinks.length > 0 && telem && telem.track) {
      try { telem.track('session_integrity_cross_links', { count: crossLinks.length }); } catch {}
    }
    if (autoRecover && crossLinks.length > 0) {
      relinkRecovery = repairSafeRelinkSwaps(db, audit);
    }
  } catch (e) {
    console.error('[integrity] relink audit error:', e.message);
  }

  if (relinkRecovery && (relinkRecovery.fixed > 0 || relinkRecovery.skipped > 0)) {
    if (!recovery) recovery = { fixed: 0, skipped: 0, actions: [] };
    recovery.fixed += relinkRecovery.fixed;
    recovery.skipped += relinkRecovery.skipped;
    recovery.actions.push(...relinkRecovery.actions);
  }

  reportToTelemetry(telem, issues, recovery);
  printReport(issues, recovery);

  // Toast notifications disabled — these confuse end users who can't action them.
  // Detection + telemetry still runs; issues are available via GET /api/sessions/integrity.

  return { issues, recovery, crossLinks, relinkRecovery };
}
// @a4-epilogue-begin
srv.$provide({
  get detectMismatches() { return detectMismatches; }, get recoverMismatches() { return recoverMismatches; },
  get repairSafeRelinkSwaps() { return repairSafeRelinkSwaps; },
  get _lastIntegrityIssueTelemetry() { return _lastIntegrityIssueTelemetry; },
  get integrityDetailTelemetryEnabled() { return integrityDetailTelemetryEnabled; },
  get integrityIssueTelemetryKey() { return integrityIssueTelemetryKey; },
  get shouldReportIntegrityIssue() { return shouldReportIntegrityIssue; },
  get integrityIssueTelemetryDetails() { return integrityIssueTelemetryDetails; },
  get integrityIssueTelemetrySummary() { return integrityIssueTelemetrySummary; },
  get reportToTelemetry() { return reportToTelemetry; }, get runIntegrityCheck() { return runIntegrityCheck; },
}, 'fffcfffffff');
}; // @a4-epilogue-end

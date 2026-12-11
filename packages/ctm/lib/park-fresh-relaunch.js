'use strict';

// When park is asked to build a placeholder for a session that has nothing to resume -- a Claude
// tab that never received a prompt (no transcript) or a Codex tab whose thread id/rollout does not
// exist yet -- CTM relaunches it with the startup task's original launch args instead of refusing
// `session_not_resumable`. The "nothing to resume" question is answered by the existing off-thread
// resume ladder (`rung === 'fresh'`, lib/resume-from-store.js:377), the same answer startup restore
// already acts on (lib/session-restore.js). No flags.

const CLAUDE_RESUME_FORMS = new Set(['--resume', '-r', '--continue', '-c']);
// OpenCode 1.x's own resume selectors. A stored argv that already names a conversation
// is NOT a fresh launch: relaunching it
// with `--model` would be ignored by TUI 1.x (the last user message wins), so it is refused.
const OPENCODE_RESUME_FORMS = new Set(['--session', '-s', '--continue', '-c']);

/**
 * The launch args a fresh relaunch runs, or null when today's resume path must stand.
 * @param {{ agentType: string, storedTask: { cmd?: string, args?: string[] }|null,
 *           sessionCmd: string, sessionId: string, resumeId: string }} input
 * @returns {{ cmd: string, args: string[] }|null}
 */
function freshRelaunchArgs({ agentType, storedTask, sessionCmd, sessionId, resumeId }) {
  if (!storedTask || !Array.isArray(storedTask.args)) return null;
  const args = storedTask.args.slice();
  if (agentType === 'codex') {
    if (args[0] === 'resume') return null;
  } else if (agentType === 'opencode') {
    // No `--session-id` injection for OpenCode: CTM cannot mint an OpenCode session id on 1.x,
    // so the stored args are copied EXACTLY.
    for (const arg of args) {
      const text = String(arg);
      if (OPENCODE_RESUME_FORMS.has(text) || text.startsWith('--session=')) return null;
    }
  } else {
    for (const arg of args) {
      if (CLAUDE_RESUME_FORMS.has(arg)) return null;
    }
    if (!args.includes('--session-id') && resumeId && resumeId !== sessionId) {
      args.push('--session-id', resumeId);
    }
  }
  return { cmd: storedTask.cmd || sessionCmd, args };
}

/**
 * Whether park should relaunch fresh: the off-thread ladder says 'fresh' when nothing exists to
 * resume. False for any other provider; for Claude an empty jsonlPath is nothing to look up.
 * OpenCode 1.x has no ladder to consult at all: it creates its session on the first prompt,
 * so "nothing to resume" is exactly "no captured resume id".
 * @param {{ agentType: string, ctmSessionId: string, jsonlPath: string, resumeId?: string,
 *           resolveRung: (input: { ctmSessionId: string, provider: string, jsonlPath: string }) => Promise<{ rung: string }> }} input
 * @returns {Promise<boolean>}
 */
async function parkFindsNothingToResume({ agentType, ctmSessionId, jsonlPath, resumeId, resolveRung }) {
  if (agentType === 'opencode') return !resumeId;
  if (agentType !== 'claude' && agentType !== 'codex') return false;
  if (agentType === 'claude' && !jsonlPath) return false;
  const result = await resolveRung({ ctmSessionId, provider: agentType, jsonlPath: jsonlPath || '' });
  return result?.rung === 'fresh';
}

/**
 * In ONE place: the resume-evidence flag and the jsonlPath the ladder is asked about, derived
 * from the prepared transcript/codex rollout. Shared with lib/lead-switch-history-mode.js, which
 * must never grow a second copy of this rule ("one definition").
 * @param {{ agentType: string, transcript?: object|null, codexRolloutPath?: string }} input
 * @returns {{ resumeEvidence: boolean, jsonlPath: string }}
 */
function freshEvidenceInputs({ agentType, transcript, codexRolloutPath }) {
  // A transcript/rollout file on disk means there is something to resume (and Claude refuses a
  // `--session-id` whose .jsonl exists), so the ladder is consulted only when none exists.
  // OpenCode has neither: its "something to resume" question is answered from the captured resume
  // id alone (see parkFindsNothingToResume), so a null/undefined transcript is NOT evidence here.
  const resumeEvidence = agentType === 'opencode'
    ? false
    : agentType === 'codex' ? !!codexRolloutPath : !!(transcript && transcript.missing === false);
  const jsonlPath = agentType === 'codex'
    ? (codexRolloutPath || '')
    : (transcript && (transcript.filePath || (Array.isArray(transcript.candidates) ? transcript.candidates[0] : '')));
  return { resumeEvidence, jsonlPath: jsonlPath || '' };
}

/**
 * Compose (jsonlPath from the transcript/codex rollout), the ladder check, and the fresh args.
 * Never throws: a ladder or DB error is reported through `diagnostic` and yields null.
 * @param {{ session: { id: string, cmd?: string }, agentType: string, resumeId: string,
 *           transcript?: object|null, codexRolloutPath?: string,
 *           storedTask: { cmd?: string, args?: string[] }|null,
 *           resolveRung: Function, diagnostic: (id: string, kind: string, detail: object) => void }} input
 * @returns {Promise<{ cmd: string, args: string[] }|null>}
 */
async function planFreshRelaunch({ session, agentType, resumeId, transcript, codexRolloutPath, storedTask, resolveRung, diagnostic }) {
  try {
    const { resumeEvidence, jsonlPath } = freshEvidenceInputs({ agentType, transcript, codexRolloutPath });
    if (resumeEvidence) return null;
    const nothingToResume = await parkFindsNothingToResume({ agentType, ctmSessionId: session.id, jsonlPath, resumeId, resolveRung });
    if (!nothingToResume) return null;
    return freshRelaunchArgs({ agentType, storedTask, sessionCmd: session.cmd || '', sessionId: session.id, resumeId });
  } catch (err) {
    // REPORT: a ladder/lookup failure must not abort the park; it reports and keeps today's path.
    try { diagnostic(session.id, 'park-fresh-check-failed', { message: String((err && err.message) || err).slice(0, 200) }); } catch { /* expected: the diagnostic sink itself failed */ }
    return null;
  }
}

module.exports = { freshRelaunchArgs, parkFindsNothingToResume, freshEvidenceInputs, planFreshRelaunch };

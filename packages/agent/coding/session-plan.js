'use strict';

// Persist a coding session's plan/todos across turns.
//
// The model already has an `update_todos` tool, but its output lived only in a
// per-run `currentTodos` variable (coding-orchestrator.js) — wiped the moment a
// turn ended, so a later turn had no record of the checklist it had laid out
// and re-investigated from scratch (re-copied the source + re-explored the same
// files). OpenCode and Claude Code persist TodoWrite in the session store so
// "continue" resumes the open plan instead of restarting. This mirrors that —
// stored in brain KV (synchronous, survives restarts) keyed by the CTM chat
// session id, the same stable key session-workspaces.js uses to group sequential
// runTurn calls into one logical coding session.

const KEY_PREFIX = 'coding_session_plan:';
const MAX_TODOS = 40;
const MAX_CONTENT = 500;

function _normalizeTodos(todos) {
  if (!Array.isArray(todos)) return [];
  const out = [];
  for (const t of todos) {
    if (!t || typeof t !== 'object') continue;
    const content = typeof t.content === 'string' ? t.content.trim().slice(0, MAX_CONTENT) : '';
    if (!content) continue;
    const status = t.status === 'in_progress' || t.status === 'completed' ? t.status : 'pending';
    out.push({ content, status });
    if (out.length >= MAX_TODOS) break;
  }
  return out;
}

function readSessionPlan(brain, sessionKey) {
  if (!brain || !sessionKey || typeof brain.getKv !== 'function') return [];
  try {
    const raw = brain.getKv(KEY_PREFIX + sessionKey);
    if (!raw) return [];
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return _normalizeTodos(arr);
  } catch {
    return [];
  }
}

// Overwrite the session's plan with the latest todos (the tool always sends the
// full list, not a delta). Never throws — a brain hiccup must not break a coding
// turn; the worst case is the next turn missing the resume hint.
function writeSessionPlan(brain, sessionKey, todos) {
  const normalized = _normalizeTodos(todos);
  if (brain && sessionKey && typeof brain.setKv === 'function') {
    try { brain.setKv(KEY_PREFIX + sessionKey, JSON.stringify(normalized)); } catch { /* best-effort */ }
  }
  return normalized;
}

// Render the open plan as a prompt block so the agent resumes it each turn. Returns
// '' when there is no plan, or when every item is already completed (nothing to
// resume — surfacing a fully-done list would just be noise).
function formatSessionPlanForPrompt(plan) {
  const todos = _normalizeTodos(plan);
  if (!todos.length) return '';
  const open = todos.filter((t) => t.status !== 'completed');
  if (!open.length) return '';
  const mark = { completed: '[x]', in_progress: '[~]', pending: '[ ]' };
  const lines = todos.map((t) => `- ${mark[t.status] || '[ ]'} ${t.content}`).join('\n');
  return `\n\n<session_plan>
You already laid out a plan earlier in THIS coding session (persisted across turns). CONTINUE it — do not re-investigate work you have already done, and do not restart from scratch. Pick up the first unfinished item, apply it, and call update_todos to mark items completed as you finish. Current state:
${lines}
</session_plan>`;
}

module.exports = {
  readSessionPlan,
  writeSessionPlan,
  formatSessionPlanForPrompt,
  KEY_PREFIX,
  MAX_TODOS,
};

'use strict';
// the LAUNCH DECISION for a best-of attempt, as a pure function.
//
// It is a module of its own because the decision is the part worth testing and server.js cannot be
// required from a test (it opens the primary DB). `_launchBestOfAttempt` asks this for `{ mode, args }`
// BEFORE it prepares the worktree, so a refusal leaves no orphan worktree and no session behind.
//
//   mode 'positional'  the prompt rides the launch argv, LAST: `[...freshAgentArgs(...), prompt]`.
//                      No queue is created for the attempt.
//   mode 'queue'       the agent has no launch operand (memda); the caller keeps the existing
//                      `_bestOfQueuePrompt` lane.
//   mode null          no measured way to start this agent working -> refuse
//                      (`BEST_OF_AGENT_UNSUPPORTED`).
//
// An unsafe prompt (empty, leading `-`, or a single bare word) is refused as
// `BEST_OF_PROMPT_UNSAFE` with the helper's own message, and never repaired with a `--`.

const { normalizeAgentType, launchPromptMode, launchPromptArgv } = require('./agent-capabilities');
const { freshAgentArgs } = require('./best-of-attempts');

function typedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * @param {{ agentType?: string, sourceArgs?: string[], prompt?: string, approvalHookToken?: string }} input
 * @returns {{ mode: 'positional'|'queue', args: string[] }}
 */
function bestOfLaunchPlan(input = {}) {
  const { agentType, sourceArgs, prompt, approvalHookToken = '' } = input || {};
  const type = normalizeAgentType(agentType) || String(agentType == null ? '' : agentType).toLowerCase();
  const mode = launchPromptMode(agentType);
  if (mode === null) {
    throw typedError('BEST_OF_AGENT_UNSUPPORTED', `Best-of attempts cannot start a ${type || 'unknown'} session: it has no measured way to take its prompt at launch`);
  }
  const args = freshAgentArgs(type, sourceArgs, { approvalHookToken });
  if (mode === 'queue') return { mode, args };
  let promptArgv;
  try {
    promptArgv = launchPromptArgv(agentType, prompt);
  } catch (error) {
    throw typedError('BEST_OF_PROMPT_UNSAFE', error.message);
  }
  return { mode, args: [...args, ...promptArgv] };
}

module.exports = {
  bestOfLaunchPlan,
};

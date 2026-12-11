'use strict';

const path = require('node:path');
// The role no longer
// lists a `tools` allowlist. Omitting `tools` inherits the native subagent tool set (which
// grows with the CLI instead of rotting), and `disallowedTools` removes nesting from it. The
// deny list has ONE source -- worker-launch-sandbox.js -- so the role and the argv
// (--disallowedTools) can never drift apart. No require cycle: that module requires only
// env-flags/agent-capabilities/worker-failure-classify/worktree-cwd, none of which reach here.
// The deny list is now
// profile-aware -- `workerDeniedTools(profile)` adds the review-only tools for a review worker,
// so the role JSON and the argv stay one source (the implementation/legacy role is unchanged).
const { workerDeniedTools } = require('../session-create/worker-launch-sandbox');
// The owner's standing "no real-life examples" rule — ONE source (@memda/shared/real-life-rule). Its
// first line plus one sentence is appended to BOTH role prompts; guarded, so the flag off leaves each
// prompt byte-for-byte as before (the role prompt is a per-profile constant, never carrying a path).
const { REAL_LIFE_RULE_LINES, realLifeRuleEnabled } = require('@memda/shared/real-life-rule');

const REAL_LIFE_ROLE_SENTENCE = `${REAL_LIFE_RULE_LINES[0]} Real people, places, employers, events, captured chats and business scenarios are all forbidden; see the standing rule in your brief.`;

const WORKER_AGENT_NAME = 'ctm-implementation-worker';

// The three delegated worker
// profiles. `legacy` is a row from before profiles existed, `implementation` a bounded write worker,
// `review` a read-only worker that produces a report and owns no files. ONE frozen source --
// the normalizer below, the resume rules and the trial parser all read it.
const WORKER_PROFILES = Object.freeze(['legacy', 'implementation', 'review']);

function normalizeWorkerRequest(opts = {}) {
  const invalid = (code, message) => { const error = new Error(message); error.code = code; throw error; };
  const agentInput = opts.agent;
  const harnessInput = opts.harness;
  if (agentInput !== undefined && agentInput !== 'claude' && agentInput !== 'codex' && agentInput !== 'dsh') invalid('agent_invalid', 'agent must be claude, codex or dsh');
  if (harnessInput !== undefined && harnessInput !== 'claude-code' && harnessInput !== 'codex-cli' && harnessInput !== 'dsh-acp') invalid('harness_invalid', 'harness must be claude-code, codex-cli or dsh-acp');
  const harnessAgent = harnessInput === 'codex-cli' ? 'codex' : harnessInput === 'claude-code' ? 'claude' : harnessInput === 'dsh-acp' ? 'dsh' : null;
  if (agentInput && harnessAgent && agentInput !== harnessAgent) invalid('harness_conflict', 'agent and harness identify different coding CLIs');
  const agent = harnessAgent || agentInput || 'claude';
  const harness = harnessInput || (agent === 'codex' ? 'codex-cli' : agent === 'dsh' ? 'dsh-acp' : 'claude-code');
  const workerProfile = opts.workerProfile === undefined ? 'implementation' : opts.workerProfile;
  if (!WORKER_PROFILES.includes(workerProfile)) invalid('worker_profile_invalid', 'worker_profile must be legacy, implementation or review');
  return { agent, harness, workerProfile };
}

// `reviewShell` is the review worker's shell GRANT --
// resolveWorkerLaunchParams passes opts.reviewShell.granted through, so the role JSON's deny list and
// the argv's --disallowedTools are computed from the SAME option and cannot disagree.
function buildWorkerRoleArgs({ allowedTools, reportPath, profile = 'implementation', reviewShell = false } = {}) {
  if (!Array.isArray(allowedTools) || allowedTools.some((tool) => typeof tool !== 'string')) {
    throw new TypeError('allowedTools must be an array of tool names');
  }
  if (typeof reportPath !== 'string' || !path.isAbsolute(reportPath)) {
    throw new TypeError('reportPath must be an absolute path');
  }
  // The read-only review
  // role. Agent name, tools field (omitted) and validation are shared; only the description and
  // prompt differ, and the implementation output above stays byte-identical.
  // The role
  // prompt is a per-PROFILE constant, never carrying the worker's report path -- that byte is what
  // used to break the shared cache prefix for every worker. The report path still reaches the worker
  // in the first user message (buildWorkerPrompt) and in a routed brief's "## Final result" section.
  const isReview = profile === 'review';
  const prompt = isReview
    ? [
      'Read and analyze only. Do not modify, create, or delete any workspace file.',
      'Use only the tools provided to this role. Do not spawn agents or reviewers, or claim final review sign-off. Do not commit, push, or deploy.',
      'When finished, write the final result report to the report path your task message names. Include findings with file:line evidence and unresolved questions.',
      'Write a report skeleton to that path within your first 15 tool calls and extend it after each confirmed finding; your lease renews only when the report grows.',
      ...(realLifeRuleEnabled() ? [REAL_LIFE_ROLE_SENTENCE] : []),
    ].join('\n')
    : [
      'Implement the assigned code change within the task scope and follow the repository instructions.',
      'Use only the tools provided to this role. Do not spawn agents or reviewers, or claim final review sign-off. Inspect and verify the implementation before reporting. Do not commit, push, or deploy.',
      'Report after the acceptance checks the brief names, before any optional exploration, and update a concise progress report after each implementation or verification milestone.',
      'If you need a file your brief does not list, or an operation is denied, report the path and the required change and stop that action; never change tools, permissions or settings to bypass the denial.',
      'When finished, write the final result report to the report path your task message names. Include changed files, verification results, and unresolved concerns. If that path cannot be written, return the complete report as your final message.',
      ...(realLifeRuleEnabled() ? [REAL_LIFE_ROLE_SENTENCE] : []),
    ].join('\n');
  const definitions = {
    [WORKER_AGENT_NAME]: {
      description: isReview ? 'Read-only review worker for the assigned task.' : 'Scoped implementation worker for the assigned task.',
      prompt,
      // No `tools` key -- the role inherits the native subagent tool set; disallowedTools
      // removes nesting (Agent/Task and the Memda delegate/resume tools) from that inherited set.
      // A review worker's deny list also carries REVIEW_ONLY_DENIED_TOOLS, from the one source.
      disallowedTools: workerDeniedTools(profile, { reviewShell }),
      model: 'inherit',
    },
  };
  return ['--agents', JSON.stringify(definitions), '--agent', WORKER_AGENT_NAME];
}

module.exports = { WORKER_PROFILES, buildWorkerRoleArgs, normalizeWorkerRequest };

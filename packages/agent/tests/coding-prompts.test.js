'use strict';

/**
 * Tests for the coding-agent prompt builders. These assertions encode
 * the operating-manual rules ported from Claude Code's prompt design —
 * if any of them disappears from the system prompt, those tests catch
 * the regression.
 */

const test = require('node:test');
const assert = require('node:assert');

const {
  extractTaskFileHints,
  buildAgentSystemPrompt,
  buildGoogleAccountContext,
  buildPlanningPrompt,
  buildPlanningExplorationPrompt,
  buildSubtaskPrompt,
  renderVerificationLadder,
  renderKnowledgeBlock,
  renderPromptEnvelope,
} = require('../coding-prompts');
// The shared label policy's id predicate, so the GitHub prose is asserted to carry a
// name and never an id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const GWS_MAP = {
  version: 1,
  default: 'person@work.example',
  accounts: {
    'person@work.example': { accountKind: 'work', domain: 'work.example' },
    'person@personal.example': { accountKind: 'personal', domain: 'personal.example' },
  },
};

// ─── buildAgentSystemPrompt ─────────────────────────────────────────

test('system prompt: identifies the agent role', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /expert software engineer/i);
});

test('system prompt: routes Slack reads through sanctioned live-source tools without exposing credentials', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /# Live sources/);
  assert.match(p, /memda_slack_read_permalink/);
  assert.match(p, /memda_slack_read_thread/);
  assert.match(p, /memda_slack_search/);
  assert.match(p, /permalink.*memda_slack_read_permalink/i);
  // The permalink line now
  // describes the neighborhood read and the coverage-follow step, and the generic sufficiency rule
  // follows it. Before: "- For a Slack permalink, call `memda_slack_read_permalink` first; use
  // `memda_slack_read_thread` only when you already have the channel and thread timestamp. Use
  // `memda_slack_search` for discovery."
  assert.match(p, /- For a Slack permalink, call `memda_slack_read_permalink`; it returns the message, its thread and the surrounding channel messages\./);
  assert.match(p, /If its coverage lists gaps that could hold the answer, follow them before answering\./);
  assert.match(p, /Use `memda_slack_search` for discovery only\./);
  assert.doesNotMatch(p, /only when you already have the channel and thread timestamp/);
  assert.match(p, /- Before answering from any linked source, check that what you read covers what the question needs; if not, read more or say what is missing\./);
  // The verification-vocabulary line
  // follows the linked-source rule.
  assert.match(p, /- A check of a claim ends as confirmed, contradicted, not found in a named place, or could not check; never write "no record" from a search that did not cover the system of record, and keep a source-stated fact you could not confirm, attributed to its source\./);
  assert.match(p, /~\/\.config\/<vendor>\/\*\*/);
  assert.match(p, /~\/\.claude\/\.credentials\.json/);
  assert.match(p, /~\/\.claude\/memda-slack-token\.json/);
  assert.match(p, /never print tokens/i);
  assert.match(p, /never run OAuth flows/i);
});

test('system prompt: advertises connected Google identities and safe routing rules', () => {
  const p = buildAgentSystemPrompt({ runtimeContext: { googleAccountRoutingMap: GWS_MAP } });
  assert.match(p, /# Connected Google accounts/);
  assert.match(p, /person@work\.example.*work \(work\.example\).*DEFAULT/);
  assert.match(p, /person@personal\.example.*personal/);
  assert.match(p, /GWS_ACCOUNT=<email> gws/);
  assert.match(p, /NEVER copy credential or OAuth config files/);
  assert.match(p, /\[gws-router\].*report it verbatim/);
  assert.doesNotMatch(p, /gws auth login/);
});

test('Google account context is absent without a map and when the feature is disabled', () => {
  assert.equal(buildGoogleAccountContext(null), '');
  const baseline = buildAgentSystemPrompt({});
  const previous = process.env.MEMDA_CODING_GWS_ROSTER;
  process.env.MEMDA_CODING_GWS_ROSTER = '0';
  try {
    assert.equal(
      buildAgentSystemPrompt({ runtimeContext: { googleAccountRoutingMap: GWS_MAP } }),
      baseline,
    );
  } finally {
    if (previous === undefined) delete process.env.MEMDA_CODING_GWS_ROSTER;
    else process.env.MEMDA_CODING_GWS_ROSTER = previous;
  }
});

test('system prompt: includes the file reference convention', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /# Code References/);
  assert.match(p, /`llm\/retry\.js:41`/);
  assert.match(p, /Never use bare line numbers/);
});

test('system prompt: includes dirty-worktree rules for live repos', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /worktree may be dirty/i);
  assert.match(p, /Never revert, overwrite, or clean up changes you did not make/i);
  assert.match(p, /git reset --hard/);
  assert.match(p, /never `git add -A`/i);
});

test('system prompt: includes completion audit and fidelity procedure', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Completion audit/);
  assert.match(p, /List every explicit requirement/);
  assert.match(p, /Uncertain or indirect evidence counts as not done/);
  assert.match(p, /Fidelity: deliver what was asked/);
});

test('system prompt: banks the certain fix before expensive work', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Bank the certain fix first|zero edits when you already know/i);
});

test('system prompt: edit the real file in place, never clone into a working copy (scatter fix)', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Edit the real file in place — never clone it/i);
  assert.match(p, /site-final|site-improved|site-v2|\*-fixed|variant director/i);
  assert.match(p, /confined to this project's root|writes outside the project root are refused/i, 'tells the agent writes are confined to the project root');
  assert.match(p, /SEPARATE folder|create that ONE destination/i, 'reuse one destination, no fresh copy each turn');
});

test('system prompt: does NOT endorse staging work in a temporary/scratch project copy', () => {
  const p = buildAgentSystemPrompt({});
  assert.doesNotMatch(p, /including temporary project directories/i, 'old text that invited temp copies is gone');
  assert.match(p, /edit the actual files the task is about/i);
});

test('system prompt: surfaces a persisted session plan so a bare "continue" resumes it', () => {
  const withPlan = buildAgentSystemPrompt({
    runtimeContext: { sessionPlan: [
      { content: 'Align the gallery grid', status: 'in_progress' },
      { content: 'Screenshot to verify', status: 'pending' },
    ] },
  });
  assert.match(withPlan, /<session_plan>/);
  assert.match(withPlan, /CONTINUE it/);
  assert.match(withPlan, /Align the gallery grid/);
  assert.doesNotMatch(buildAgentSystemPrompt({}), /<session_plan>/, 'no plan → no block, no crash');
});

test('system prompt: cheap verification before expensive', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Cheap before expensive|Verify AFTER the known edits/i);
});

test('system prompt: focused mid-task ask, not a confirm-everything wrap-up', () => {
  const p = buildAgentSystemPrompt({});
  // keeps the original ask_user guidance...
  assert.match(p, /ask_user only when|undeterminable/i);
  // ...and forbids the turn-ending "confirm and I'll apply everything" pattern
  assert.match(p, /ONE focused question|confirm and I'll apply everything/i);
  assert.match(p, /never use ask_user.*permission|operational permission.*tool/i);
  assert.match(p, /missing secret|credential.*only the user/i);
});

test('system prompt: batches probes and stays in scope', () => {
  const p = buildAgentSystemPrompt({});
  // batch many-file probes into one command instead of a per-file loop...
  assert.match(p, /Batch probes|ONE batched command|never a per-file/i);
  // ...reuse prior results instead of re-measuring...
  assert.match(p, /don't re-measure|reuse what you already ran/i);
  // ...and don't wander out of the named project scope.
  assert.match(p, /Stay in the named scope|wander into sibling repos/i);
});

test('system prompt: build-mode authority — apply, do not ask to apply', () => {
  const p = buildAgentSystemPrompt({});
  // asserts build-mode authority + the anti-"ask to apply" framing
  assert.match(p, /BUILD mode, not plan mode|authority to edit/i);
  assert.match(p, /ACTUALLY make the tool call|never end a turn .*asking whether to apply|don't ask to apply/i);
  // ask_user is not for permission-to-apply
  assert.match(p, /NOT for permission to apply|the answer is yes: apply it and report/i);
});

test('system prompt: includes resolvedCwd', () => {
  const p = buildAgentSystemPrompt({ resolvedCwd: '/tmp/sandbox-xyz' });
  assert.match(p, /\/tmp\/sandbox-xyz/);
});

test('system prompt: emits a structured <env> grounding block (cwd + git root + is-repo)', () => {
  const p = buildAgentSystemPrompt({
    resolvedCwd: '/Users/example-x/repo/sub',
    runtimeContext: { environment: { gitRoot: '/Users/example-x/repo', isGitRepo: true, platform: 'darwin' } },
  });
  assert.match(p, /<env>/);
  assert.match(p, /Working directory: \/Users\/example-x\/repo\/sub/);
  assert.match(p, /Workspace root \(git\): \/Users\/example-x\/repo/);
  assert.match(p, /Is git repo: yes/);
});

test('system prompt: surfaces a session_workspaces block when the session spans >1 directory', () => {
  const p = buildAgentSystemPrompt({
    resolvedCwd: '/work/app-repo',
    runtimeContext: { sessionWorkspaces: ['/work/site-repo', '/work/app-repo'] },
  });
  assert.match(p, /<session_workspaces>/);
  assert.match(p, /\/work\/site-repo/);
  assert.match(p, /\/work\/app-repo/);
});

test('system prompt: NO session_workspaces block for a single-directory session', () => {
  const p = buildAgentSystemPrompt({
    resolvedCwd: '/work/app-repo',
    runtimeContext: { sessionWorkspaces: ['/work/app-repo'] },
  });
  assert.doesNotMatch(p, /<session_workspaces>/);
});

test('system prompt: surfaces a session_anchor block naming the home project', () => {
  const p = buildAgentSystemPrompt({
    resolvedCwd: '/work/site-repo',
    runtimeContext: { sessionAnchor: '/work/site-repo', environment: { gitRoot: '/work/site-repo' } },
  });
  assert.match(p, /<session_anchor>/);
  assert.match(p, /anchored to its home project: \/work\/site-repo/);
});

test('system prompt: session_anchor flags when the current turn is in a different project', () => {
  const p = buildAgentSystemPrompt({
    resolvedCwd: '/work/app-repo',
    runtimeContext: { sessionAnchor: '/work/site-repo', environment: { gitRoot: '/work/app-repo' } },
  });
  assert.match(p, /<session_anchor>/);
  assert.match(p, /DIFFERENT project than the anchor/);
  assert.match(p, /\/work\/app-repo/);
});

test('system prompt: NO session_anchor block when no anchor is set', () => {
  const p = buildAgentSystemPrompt({ resolvedCwd: '/work/app-repo', runtimeContext: {} });
  assert.doesNotMatch(p, /\n<session_anchor>\n/);
});

test('system prompt: omits project context when projectInfo absent', () => {
  const p = buildAgentSystemPrompt({});
  assert.doesNotMatch(p, /Project: /);
});

test('system prompt: includes language + framework + vcs when present', () => {
  const p = buildAgentSystemPrompt({
    projectInfo: { language: 'JavaScript', framework: 'Express', vcs: 'git' },
  });
  assert.match(p, /JavaScript/);
  assert.match(p, /Express/);
  assert.match(p, /vcs: git/);
});

test('system prompt: surfaces project skills inline', () => {
  const p = buildAgentSystemPrompt({
    projectSkills: [
      { name: 'lint', description: 'run eslint' },
      { name: 'test', description: 'run vitest' },
    ],
  });
  assert.match(p, /lint — run eslint/);
  assert.match(p, /test — run vitest/);
});

test('extractTaskFileHints: extracts repo-relative paths from large task prompts', () => {
  // ONE spelling per path for the prompt and the expectation: the export maps a path-shaped value but
  // not the same path inside prose, so a literal in each place diverges there.
  const paths = ['packages/agent/brain.js', 'packages/installer/template/memda/telemetry.js', '.claude/commands/telemetry.md', 'packages/agent/api-memda.js'];
  const hints = extractTaskFileHints([
    `Update ${paths[0]} and ${paths[1]}.`,
    `Also touch ${paths[2]} and ${paths[3]})`,
  ].join('\n'));
  assert.deepEqual(hints, paths);
});

test('system prompt: adds batch-edit guidance for large target-file tasks', () => {
  const p = buildAgentSystemPrompt({
    taskFileHints: [
      'packages/agent/brain.js',
      'packages/agent/telemetry.js',
      'packages/agent/api-memda.js',
      'packages/installer/template/memda/brain.js',
    ],
  });
  assert.match(p, /Large task file hints \(4\)/);
  assert.match(p, /batch work aggressively/i);
  assert.match(p, /apply_patch or multi_edit/);
});

// ─── operating-manual rules (the core deliverable) ─────────────────

test('system prompt: workflow explores enough then stops (Codex-aligned, not "read everything")', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Explore enough/i);
  assert.match(p, /read_file|list_directory/i);
  assert.match(p, /before editing it/i);
  // Always-on answering discipline: answer questions directly, fewest tools.
  assert.match(p, /Answering & tool discipline/i);
  assert.match(p, /ANSWER it directly with the FEWEST tools/i);
});

test('system prompt: edit-vs-create discipline (Claude Code rule)', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Edit the real file in place|edit_file \/ multi_edit|never clone it/i);
  assert.match(p, /NEVER create README|never create.*docs/i);
});

test('system prompt: comment discipline — default to none', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /default to writing NO comments|no comments/i);
  assert.match(p, /WHY is non-obvious/i);
  assert.match(p, /well-named identifiers/i);
});

test('system prompt: no comment references to current task or PR', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /commit messages, not the code/i);
});

test('system prompt: no premature abstractions / over-engineering', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /premature abstraction/i);
  assert.match(p, /Three similar lines/i);
});

test('system prompt: no defensive validation for impossible cases', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /scenarios that can't happen|impossible/i);
  assert.match(p, /Trust internal call shapes|trust framework/i);
});

test('system prompt: no backwards-compat hacks', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /backwards-compat/i);
  assert.match(p, /_unused|removed X|re-exports/i);
});

test('system prompt: root-cause discipline', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /root causes, not symptoms/i);
});

test('system prompt: verification before completion', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Verify with run_shell|Run the test/i);
  assert.match(p, /actual output|"tests pass" without/i);
});

test('system prompt: tool-selection discipline', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Prefer dedicated tools|Read for known/i);
  assert.match(p, /run_shell.*shell can do|reserve.*run_shell/i);
});

test('system prompt: parallel vs sequential tool calls', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /parallel/i);
  assert.match(p, /SEQUENTIAL|sequential/);
});

test('system prompt: destructive ops need authorization', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Destructive run_shell|destructive/i);
  assert.match(p, /git reset --hard|force push|rm -rf/i);
});

test('system prompt: quality compass — correctness, completeness, simplicity, honesty', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Correctness/i);
  assert.match(p, /Completeness|edge cases/i);
  assert.match(p, /Simplicity/i);
  assert.match(p, /Honesty|uncertain/i);
});

test('system prompt: output style — brief and direct, not narration', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Brief and direct|brief summary/i);
  assert.match(p, /WHAT changed|file paths/i);
  assert.match(p, /Not a play-by-play|not.*narration|no play-by-play/i);
});

test('system prompt: output style — match the task prompt language', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /Match the user's prompt language/i);
  assert.match(p, /English task -> English response/i);
  assert.match(p, /stored owner preferences do not override the current prompt/i);
});

test('system prompt: ambiguous-task discipline (best guess + clarify)', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /ambiguous|best-guess/i);
  assert.match(p, /Don't refuse|don't refuse/i);
});

test('system prompt: failure reporting — narrowed-down problem, not "I couldn\'t"', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /what you tried|narrowed-down/i);
  assert.match(p, /useful failure|"I couldn't"/i);
});

test('system prompt: ask_user is rarely the right choice', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /ask_user only when|Most "ambiguous" tasks aren't|undeterminable/i);
});

test('system prompt: mentions memda_imessage_* tools when the imessage read flag is on', () => {
  const previous = process.env.MEMDA_MCP_IMESSAGE_READ;
  process.env.MEMDA_MCP_IMESSAGE_READ = '1';
  try {
    const p = buildAgentSystemPrompt({});
    assert.match(p, /memda_imessage_search/);
    assert.match(p, /memda_imessage_read_chat/);
    assert.match(p, /memda_imessage_list_chats/);
    assert.match(p, /never send/i);
  } finally {
    if (previous === undefined) delete process.env.MEMDA_MCP_IMESSAGE_READ;
    else process.env.MEMDA_MCP_IMESSAGE_READ = previous;
  }
});

test('system prompt: omits memda_imessage_* tool names when the imessage read flag is off', () => {
  const previous = process.env.MEMDA_MCP_IMESSAGE_READ;
  process.env.MEMDA_MCP_IMESSAGE_READ = '0';
  try {
    const p = buildAgentSystemPrompt({});
    assert.doesNotMatch(p, /memda_imessage_search/);
    assert.doesNotMatch(p, /memda_imessage_read_chat/);
    assert.doesNotMatch(p, /memda_imessage_list_chats/);
  } finally {
    if (previous === undefined) delete process.env.MEMDA_MCP_IMESSAGE_READ;
    else process.env.MEMDA_MCP_IMESSAGE_READ = previous;
  }
});

test('system prompt: Slack live-source assertions are unaffected by the imessage flag', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(p, /# Live sources/);
  assert.match(p, /memda_slack_read_permalink/);
  assert.match(p, /memda_slack_read_thread/);
  assert.match(p, /memda_slack_search/);
});

// ─── buildPlanningPrompt ────────────────────────────────────────────

test('planning prompt: includes the request', () => {
  const p = buildPlanningPrompt('refactor the auth module', {});
  assert.match(p, /refactor the auth module/);
});

test('planning prompt: smallest-number-of-subtasks framing', () => {
  const p = buildPlanningPrompt('do thing', {});
  assert.match(p, /SMALLEST number|smallest number/i);
});

test('planning prompt: enforces max_subtasks', () => {
  const p = buildPlanningPrompt('do thing', {}, { max_subtasks: 4 });
  assert.match(p, /Maximum 4 subtasks/);
});

test('planning prompt: orders dependencies first; tests last', () => {
  const p = buildPlanningPrompt('do thing', {});
  assert.match(p, /dependencies come first/);
  assert.match(p, /Test-writing subtasks often go LAST/i);
});

test('planning prompt: subtask prompt must be specific', () => {
  const p = buildPlanningPrompt('do thing', {});
  assert.match(p, /must be specific|"Implement X" without context is not a subtask/);
});

test('planning prompt: includes optional sections only when context provided', () => {
  const p = buildPlanningPrompt('do thing', {});
  assert.doesNotMatch(p, /## Project Conventions/);
  assert.doesNotMatch(p, /## File Tree/);
  assert.doesNotMatch(p, /## Recent Commits/);

  const pCtx = buildPlanningPrompt('do thing', {
    claudeMd: '# Rules\nUse strict.',
    fileTree: 'src/foo.js',
    gitLog: 'abc123 fix',
  });
  assert.match(pCtx, /## Project Conventions/);
  assert.match(pCtx, /## File Tree/);
  assert.match(pCtx, /## Recent Commits/);
});

// ─── buildSubtaskPrompt ────────────────────────────────────────────

test('subtask prompt: includes title + prompt', () => {
  const p = buildSubtaskPrompt(
    { title: 'Add auth middleware', prompt: 'Build src/auth.js' },
    null,
    null
  );
  assert.match(p, /Add auth middleware/);
  assert.match(p, /Build src\/auth\.js/);
});

test('subtask prompt: edit-vs-create rule passes through', () => {
  const p = buildSubtaskPrompt({ title: 'X', prompt: 'Y' }, null, null);
  assert.match(p, /Edit existing files|edit existing files/);
});

test('subtask prompt: no comments rule passes through', () => {
  const p = buildSubtaskPrompt({ title: 'X', prompt: 'Y' }, null, null);
  assert.match(p, /No comments unless/);
});

test('subtask prompt: verification required (run tests + actual output)', () => {
  const p = buildSubtaskPrompt({ title: 'X', prompt: 'Y' }, null, null);
  assert.match(p, /RUN them and include the actual output/);
  assert.match(p, /"Should pass" is not the same as "did pass/);
});

test('subtask prompt: brief summary, no play-by-play', () => {
  const p = buildSubtaskPrompt({ title: 'X', prompt: 'Y' }, null, null);
  assert.match(p, /No play-by-play|brief summary/);
});

test('system prompt: <working_set> carries recent user instructions + changed files (durable across compaction)', () => {
  const p = buildAgentSystemPrompt({
    runtimeContext: {
      sessionUserTurns: ['build the gallery', 'the hero portrait face is cut off, raise the height', '3x2 grid, no placeholders'],
      sessionChangedFiles: ['index.html', 'css/style.css'],
    },
  });
  assert.match(p, /<working_set>/);
  assert.match(p, /NEVER summarized away/i);
  assert.match(p, /Changed this session: index\.html, css\/style\.css/);
  // instructions appear verbatim, oldest->newest
  assert.match(p, /- build the gallery/);
  assert.match(p, /- the hero portrait face is cut off, raise the height/);
  assert.match(p, /- 3x2 grid, no placeholders/);
  // order: 'build the gallery' before 'no placeholders'
  assert.ok(p.indexOf('build the gallery') < p.indexOf('no placeholders'));
});

test('system prompt: no <working_set> when there are no instructions/changes', () => {
  const p = buildAgentSystemPrompt({ runtimeContext: {} });
  assert.doesNotMatch(p, /\n<working_set>\n/);
});

// ─── Verification ladder guidance ─────────────────────

test('a declared R2 rung names the dev command and states never to use 3456/3457', () => {
  const ladder = {
    rungs: [{
      rung: 'R2', tier: 'environment', command: 'bash tools/dev.sh --fresh',
      cwd: '/repo', proves: null, expectedSeconds: null, knownFailures: null,
      source: 'CLAUDE.md:25-33', provenance: null, stale: null,
    }],
  };
  const text = renderVerificationLadder(ladder, null);
  assert.match(text, /bash tools\/dev\.sh --fresh/);
  assert.match(text, /dev port it prints/);
  assert.match(text, /never.*3456\/3457/i);
});

test('with no R2/R3 declaration, no R2/R3 guidance text is emitted', () => {
  const ladder = {
    rungs: [{
      rung: 'R0', tier: 'declared', command: 'npm test', cwd: '/repo',
      proves: null, expectedSeconds: null, knownFailures: null,
      source: 'CLAUDE.md:41', provenance: null, stale: null,
    }],
  };
  const text = renderVerificationLadder(ladder, null);
  assert.doesNotMatch(text, /3456\/3457/);
  assert.doesNotMatch(text, /R3 \(user\)/);
});

test('R3 guidance requires a pasteable command and appears only after R0-R2', () => {
  const ladder = {
    rungs: [
      { rung: 'R0', tier: 'declared', command: 'npm test', cwd: '/repo', proves: null, expectedSeconds: null, knownFailures: null, source: 'CLAUDE.md:41', provenance: null, stale: null },
      { rung: 'R2', tier: 'environment', command: 'bash tools/dev.sh --fresh', cwd: '/repo', proves: null, expectedSeconds: null, knownFailures: null, source: 'CLAUDE.md:25-33', provenance: null, stale: null },
      { rung: 'R3', tier: 'user', command: 'curl -sX POST http://localhost:3456/api/restart/ctm', cwd: '/repo', proves: null, expectedSeconds: null, knownFailures: null, source: 'config:userVerificationCommands', provenance: null, stale: null },
    ],
  };
  const text = renderVerificationLadder(ladder, null);
  // The top-rung command itself is rendered as a pasteable bullet.
  assert.match(text, /`curl -sX POST http:\/\/localhost:3456\/api\/restart\/ctm`/);
  assert.match(text, /R3 \(user\): only the user can run this/);
  assert.match(text, /Ask the user ONCE/);
  assert.match(text, /R0-R2 are exhausted/);
  // Ordering: the rung bullets list the rungs in resolver order; the
  // guidance addendum and the top-rung guidance addendum both come after every
  // rung bullet, with the top-rung guidance last of all (the top-rung text appears
  // only after the lower rungs are exhausted).
  const r0Idx = text.indexOf('npm test');
  const r2Idx = text.indexOf('bash tools/dev.sh --fresh');
  const r3BulletIdx = text.indexOf('curl -sX POST');
  const r2GuidanceIdx = text.indexOf('dev port it prints');
  const r3GuidanceIdx = text.indexOf('R3 (user): only the user can run this');
  assert.ok(r0Idx < r2Idx);
  assert.ok(r2Idx < r3BulletIdx);
  assert.ok(r3BulletIdx < r2GuidanceIdx);
  assert.ok(r2GuidanceIdx < r3GuidanceIdx);
});

test('renderVerificationLadder: no rungs falls back to bare testCommand (unchanged behavior)', () => {
  assert.equal(renderVerificationLadder({ rungs: [] }, 'npm test'), 'npm test');
  assert.equal(renderVerificationLadder(null, null), null);
});

// ─── Supersession for injected knowledge blocks ────────────

test('an unchanged snapshot across two calls emits the block once, not twice', () => {
  const first = renderKnowledgeBlock({ id: 'project-memory', content: 'Prior decision: use SQLite.' });
  assert.notEqual(first.text, '');
  assert.match(first.text, /Prior decision: use SQLite\./);
  assert.ok(first.snapshot && first.snapshot.id === 'project-memory');

  const second = renderKnowledgeBlock({
    id: 'project-memory',
    content: 'Prior decision: use SQLite.',
    previous: first.snapshot,
  });
  assert.equal(second.text, '');
});

test('a changed snapshot emits the new block with a replacement line naming the prior version', () => {
  const first = renderKnowledgeBlock({ id: 'project-memory', content: 'Prior decision: use SQLite.' });
  const second = renderKnowledgeBlock({
    id: 'project-memory',
    content: 'Prior decision: use Postgres now.',
    previous: first.snapshot,
  });
  assert.notEqual(second.text, '');
  assert.match(second.text, /Prior decision: use Postgres now\./);
  assert.match(second.text, /replaces the previous version/i);
  assert.match(second.text, new RegExp(first.snapshot.hash));
  assert.match(second.text, /no longer applies/i);
});

test('renderKnowledgeBlock: empty content renders nothing', () => {
  const result = renderKnowledgeBlock({ id: 'project-memory', content: '' });
  assert.equal(result.text, '');
  assert.equal(result.snapshot, null);
});

test('buildAgentSystemPrompt project-memory block is superseded across turns, not duplicated', () => {
  const turn1 = buildAgentSystemPrompt({
    runtimeContext: { projectMemory: 'Session memory: prefers SQLite.' },
    returnEnvelope: true,
  });
  const text1 = renderPromptEnvelope(turn1);
  assert.match(text1, /Session memory: prefers SQLite\./);
  const snapshot1 = turn1.metadata.knowledgeSnapshots.projectMemory;
  assert.ok(snapshot1 && snapshot1.id === 'project-memory');

  // Same content, snapshot passed back in: block must not repeat.
  const turn2 = buildAgentSystemPrompt({
    runtimeContext: {
      projectMemory: 'Session memory: prefers SQLite.',
      knowledgeSnapshots: { projectMemory: snapshot1 },
    },
    returnEnvelope: true,
  });
  const text2 = renderPromptEnvelope(turn2);
  assert.doesNotMatch(text2, /Session memory: prefers SQLite\./);

  // Changed content, same prior snapshot: block reappears with a replacement line.
  const turn3 = buildAgentSystemPrompt({
    runtimeContext: {
      projectMemory: 'Session memory: switched to Postgres.',
      knowledgeSnapshots: { projectMemory: snapshot1 },
    },
    returnEnvelope: true,
  });
  const text3 = renderPromptEnvelope(turn3);
  assert.match(text3, /Session memory: switched to Postgres\./);
  assert.match(text3, /replaces the previous version/i);
});

test('buildPlanningExplorationPrompt ladder block is superseded across calls, not duplicated', () => {
  const ladder = {
    rungs: [{
      rung: 'R0', tier: 'declared', command: 'npm test', cwd: '/repo',
      proves: null, expectedSeconds: null, knownFailures: null,
      source: 'CLAUDE.md:41', provenance: null, stale: null,
    }],
  };
  const first = buildPlanningExplorationPrompt('do the thing', { verificationLadder: ladder }, { returnSnapshot: true });
  assert.match(first.text, /## Likely Verification Command/);
  assert.match(first.text, /npm test/);
  const snapshot = first.snapshot.verificationLadder;
  assert.ok(snapshot && snapshot.id === 'verification-ladder');

  const second = buildPlanningExplorationPrompt('do the thing', {
    verificationLadder: ladder,
    priorKnowledgeSnapshots: { verificationLadder: snapshot },
  }, { returnSnapshot: true });
  assert.doesNotMatch(second.text, /## Likely Verification Command/);
});

// ── The selected GitHub account context ───────────────────────────────────────
//
// The reader/policy live in github/prompt-context.js; this file owns the RENDER seam: the snapshot
// reaches the per-turn runtime context (never the global/stable instructions), and only the
// allowlisted public facts are renderable.

const { buildGithubAccountContext, projectGithubPromptContext, readGithubPromptContext } = require('../github/prompt-context');

test('readGithubPromptContext hands the trusted identity to the ONE tool factory, and a CTM failure never falls back', async () => {
  const calls = [];
  const ctmFailure = await readGithubPromptContext({
    ctmSessionId: 'CTM0A',
    getMcpAvailability: () => 'available',
    readAccounts: async (args, context) => {
      calls.push({ args, context });
      return { ok: false, error: { code: 'context_unavailable', message: 'raw upstream text' } };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context.ctmSessionId, 'CTM0A');
  assert.equal(calls[0].context.parentAgentSessionId, undefined, 'nothing is passed that the caller did not supply');
  assert.equal(calls[0].context.sessionId, undefined, 'a conversation id is never used as caller identity');
  assert.equal(ctmFailure.state, 'unavailable');
  assert.equal(ctmFailure.code, 'context_unavailable');
  assert.equal(ctmFailure.selected, null, 'a CTM failure never falls back to a local default account');
  assert.equal(ctmFailure.mcp.state, 'available', 'the independent MCP fact is still reported');
  assert.doesNotMatch(JSON.stringify(ctmFailure), /raw upstream text/);
});

test('an unreadable MCP registry reads unknown (never green), and a throwing reader still yields one bounded answer', async () => {
  const unreadable = await readGithubPromptContext({
    readAccounts: async () => ({ ok: true, accounts: [], selected: null, selectionError: null }),
    getMcpAvailability: () => { throw new Error('registry unreadable'); },
  });
  assert.equal(unreadable.mcp.state, 'unknown');
  assert.equal(unreadable.mcp.available, false, 'unknown is NOT green');
  assert.equal(unreadable.state, 'none', 'zero accounts render nothing at all');

  const broken = await readGithubPromptContext({
    readAccounts: async () => { throw new Error('raw /private/SENTINEL path'); },
  });
  assert.equal(broken.state, 'unavailable');
  assert.equal(broken.code, 'context_unavailable');
  assert.doesNotMatch(JSON.stringify(broken), /SENTINEL/);
});

test('a selected-account snapshot renders the login, machine, API state and the MCP fact', () => {
  const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
  const snapshot = projectGithubPromptContext({
    ok: true,
    ownerMachineId: 'M0FIXTURE',
    machineId: 'M0FIXTURE',
    checkedAt: '2026-11-09T10:00:00.000Z',
    selectionError: null,
    selected: { accountId: ACCOUNT_ID, login: 'octocat', source: 'session', revision: 7 },
    accounts: [{
      accountId: ACCOUNT_ID,
      login: 'octocat',
      enabled: true,
      machineId: 'M0FIXTURE',
      profileSource: 'native',
      lastApiOutcome: 'ok',
      checkedAt: '2026-11-09T09:00:00.000Z',
    }],
  }, { mcpAvailability: 'available' });

  const text = buildGithubAccountContext(snapshot);
  assert.equal(snapshot.state, 'selected');
  assert.match(text, /# GitHub account/);
  assert.match(text, /octocat/);
  // The prose names the machine by its LABEL. `M0FIXTURE` derives no name, so the
  // review fix reads it as the fixed "another machine" (ANOTHER) — never "Unnamed machine", never the
  // id. The id itself stays in the snapshot's machine-readable `selected.ownerMachineId` (asserted at
  // its own site). The id check runs on the sentence that carries the label, not the whole block:
  // the block's tool roster spells `memda_github_accounts / …` and `looksLikeMachineId` reads any `/`
  // as id-shaped, so the whole-block form would be vacuously true.
  const machineSentence = text.split('\n').find((line) => line.includes('This session reads GitHub as')) || '';
  assert.match(machineSentence, /on another machine\./, 'an unnameable machine id reads as "another machine"');
  assert.equal(machineSentence.includes('M0FIXTURE'), false, 'the raw machine id is never printed in the prose');
  assert.equal(looksLikeMachineId(machineSentence), false, 'the prose carries a name, never a machine id');
  assert.match(text, /Last observed API state: ok/);
  // The displayed stamp is the ACCOUNT's own API observation (09:00), never the metadata list read
  // time (10:00): a list read is not an API freshness claim, so the two must diverge visibly.
  assert.match(text, /\(checked 2026-11-09T09:00:00\.000Z\)/);
  assert.doesNotMatch(text, /10:00:00/);
  assert.match(text, /registered \(memda_github_accounts \/ memda_github_read \/ memda_github_search\)/);
  assert.match(text, /never run a login/i);

  const prompt = buildAgentSystemPrompt({ resolvedCwd: '/repo', runtimeContext: { githubAccountContext: snapshot } });
  assert.match(prompt, /# GitHub account/);
  assert.match(prompt, /octocat/);
});

test('zero connected accounts render NOTHING (no block, no roster, no invented selection)', () => {
  const snapshot = projectGithubPromptContext({ ok: true, accounts: [], selected: null, selectionError: null });
  assert.equal(snapshot.state, 'none');
  assert.equal(buildGithubAccountContext(snapshot), '');
  const prompt = buildAgentSystemPrompt({ resolvedCwd: '/repo', runtimeContext: { githubAccountContext: snapshot } });
  assert.doesNotMatch(prompt, /# GitHub account/);
});

test('an unresolved caller context renders a fixed explanation and never a fallback account', () => {
  const snapshot = projectGithubPromptContext({ ok: false, error: { code: 'context_unavailable', message: 'raw upstream text' } });
  assert.equal(snapshot.state, 'unavailable');
  assert.equal(snapshot.selected, null);
  const text = buildGithubAccountContext(snapshot);
  assert.match(text, /No GitHub account could be resolved/);
  assert.match(text, /do not start a login/i);
  assert.doesNotMatch(text, /raw upstream text/);
});

test('multiple connected accounts with no selection is reported as unbound, never guessed', () => {
  const snapshot = projectGithubPromptContext({
    ok: true,
    accounts: [{ accountId: 'A0' }, { accountId: 'A1' }],
    selected: null,
    selectionError: 'account_required',
  });
  assert.equal(snapshot.state, 'unselected');
  assert.equal(snapshot.accountCount, 2);
  const text = buildGithubAccountContext(snapshot);
  assert.match(text, /not bound to one/);
  assert.doesNotMatch(text, /A0|A1/, 'no account may be picked for the session');
});

test('test sentinels in a selected row are never renderable (allowlist + bounds)', () => {
  const ACCOUNT_ID = '22222222-2222-4222-9222-222222222222';

  // (a) A control-bearing machine id cannot confirm the machine: the whole selection is refused
  // rather than rendered with an unverified row, and no sentinel escapes.
  const refused = projectGithubPromptContext({
    ok: true,
    ownerMachineId: 'M0\u0000SENTINEL-CTRL',
    checkedAt: 'not-a-timestamp-SENTINEL-TIME',
    selected: { accountId: ACCOUNT_ID, login: 'octocat', source: 'session', revision: 4 },
    accounts: [{ accountId: ACCOUNT_ID, login: 'octocat', enabled: true, machineId: 'M0FIXTURE', lastApiOutcome: 'ok' }],
  }, { mcpAvailability: 'SENTINEL-MCP' });
  assert.equal(refused.state, 'unavailable');
  assert.equal(refused.selected, null, 'an unverifiable machine id never names an account');
  assert.equal(refused.mcp.state, 'unknown');
  assert.doesNotMatch(buildGithubAccountContext(refused), /SENTINEL/);

  // (b) A confirmed machine, but a sentinel in every rendered field: each is dropped, not echoed.
  const snapshot = projectGithubPromptContext({
    ok: true,
    ownerMachineId: 'M0FIXTURE',
    checkedAt: 'not-a-timestamp-SENTINEL-TIME',
    selected: {
      accountId: ACCOUNT_ID,
      login: 'SENTINEL LOGIN WITH SPACES',
      source: 'SENTINEL-SOURCE',
      revision: 'SENTINEL-REVISION',
    },
    accounts: [{
      accountId: ACCOUNT_ID,
      login: 'SENTINEL LOGIN WITH SPACES',
      enabled: true,
      machineId: 'M0FIXTURE',
      lastApiOutcome: 'SENTINEL-OUTCOME',
      checkedAt: 'not-a-timestamp-SENTINEL-TIME',
      profileSource: null,
    }],
  }, { mcpAvailability: 'SENTINEL-MCP' });

  assert.equal(snapshot.state, 'selected');
  assert.equal(snapshot.selected.login, null, 'a malformed login is dropped, not echoed');
  assert.equal(snapshot.selected.source, null);
  assert.equal(snapshot.selected.revision, null);
  assert.equal(snapshot.selected.ownerMachineId, 'M0FIXTURE');
  assert.equal(snapshot.api.lastApiOutcome, 'unknown');
  assert.equal(snapshot.lastCheckedAt, null);
  assert.equal(snapshot.mcp.state, 'unknown');
  const text = buildGithubAccountContext(snapshot);
  assert.doesNotMatch(text, /SENTINEL/);
  assert.match(text, /account 22222222-2222-4222-9222-222222222222/);
});

test('an unambiguous secret-shaped id or machine token is refused, never rendered', () => {
  // Synthetic secret-shaped values, assembled from pieces so no credential-shaped literal is spelled
  // contiguously in source; the runtime values (and the refusal assertions below) are unchanged.
  const SECRET = ['gh', 'p_', '0'.repeat(34)].join('');
  const TOKEN = ['xoxb-', '1234567890', '-abcdef-SENTINEL'].join('');
  const snapshot = projectGithubPromptContext({
    ok: true,
    ownerMachineId: TOKEN,
    selected: { accountId: SECRET, login: SECRET },
    accounts: [{ accountId: SECRET, login: SECRET, enabled: true, machineId: TOKEN }],
  }, { mcpAvailability: 'available' });

  // No canonical account id => no named account, exactly as for any malformed id.
  assert.equal(snapshot.state, 'unavailable');
  assert.equal(snapshot.selected, null);
  const text = buildGithubAccountContext(snapshot);
  assert.doesNotMatch(text, /ghp_|xoxb-/);
});

test('a raw timestamp (backticks/control) is dropped at RENDER time, not re-spelled', () => {
  const ACCOUNT_ID = '33333333-3333-4333-a333-333333333333';
  const snapshot = projectGithubPromptContext({
    ok: true,
    ownerMachineId: 'M0FIXTURE',
    checkedAt: '`SENTINEL-BACKTICK`',
    selected: { accountId: ACCOUNT_ID, login: 'octocat', source: 'machine', revision: 1 },
    accounts: [{
      accountId: ACCOUNT_ID,
      login: 'octocat',
      enabled: true,
      machineId: 'M0FIXTURE',
      lastApiOutcome: 'ok',
      checkedAt: '2026-11-09T09:00:00.000Z',
      verifiedAt: 'not`a\nstamp',
    }],
  }, { mcpAvailability: 'available' });

  assert.equal(snapshot.state, 'selected');
  assert.equal(snapshot.lastCheckedAt, null, 'a non-instant list stamp is dropped');
  assert.equal(snapshot.api.checkedAt, '2026-11-09T09:00:00.000Z', 'a real instant is canonicalized');
  assert.equal(snapshot.api.verifiedAt, null, 'a control-bearing stamp is dropped');
  const text = buildGithubAccountContext(snapshot);
  assert.doesNotMatch(text, /SENTINEL/);
  assert.match(text, /\(checked 2026-11-09T09:00:00\.000Z\)/);
});

test('a malformed SUPPLIED identity is a fixed context failure with ZERO reads', async () => {
  let reads = 0;
  const badIdentities = ['bad\u0000id', 'x'.repeat(200), 42, '', '   ', 'ghp_0000000000000000000000000000000000', 'sk-abcdefghijklmnop'];
  for (const bad of badIdentities) {
    const snapshot = await readGithubPromptContext({
      ctmSessionId: bad,
      getMcpAvailability: () => { reads += 1; return 'available'; },
      readAccounts: async () => { reads += 1; return { ok: true, accounts: [], selected: null }; },
    });
    assert.equal(snapshot.state, 'unavailable', `identity ${JSON.stringify(bad)} must be a context failure`);
    assert.equal(snapshot.code, 'context_unavailable');
    assert.equal(snapshot.selected, null);
    assert.equal(snapshot.mcp.state, 'unknown');
  }
  assert.equal(reads, 0, 'a malformed supplied identity performs ZERO registry/provider/account reads');

  // An ABSENT identity is not a failure: it stays the authorized contextless local case.
  const absent = await readGithubPromptContext({
    readAccounts: async () => ({ ok: true, accounts: [], selected: null }),
  });
  assert.equal(absent.state, 'none');
  assert.equal(absent.code, null);
});

test('a REAL account-store row (configured, no profileSource) reports the native-profile wiring fact', () => {
  // The store spells the wiring fact `configured`; `profileSource` is not on its public row at all,
  // so a reader that only looked at `profileSource` would silently report "no native profile".
  const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555';
  const row = {
    accountId: ACCOUNT_ID,
    provider: 'github',
    host: 'github.com',
    login: 'octocat',
    enabled: true,
    configured: true,
    machineId: 'M0FIXTURE',
    profileId: 'ghp_ffffeeeeddddccccbbbbaaaa99998888',
    lastApiOutcome: 'ok',
    storage: 'managed',
    status: { api: 'ok', cli: 'configured', mcp: 'unknown' },
  };
  const snapshot = projectGithubPromptContext({
    ok: true,
    machineId: 'M0FIXTURE',
    checkedAt: '2026-11-09T10:00:00.000Z',
    selected: { accountId: ACCOUNT_ID, login: 'octocat', source: 'machine', revision: 2 },
    accounts: [row],
  }, { mcpAvailability: 'available' });

  assert.equal(snapshot.state, 'selected');
  assert.equal(snapshot.cli.configured, true, 'the store row\'s own `configured` is the wiring fact');
  const text = buildGithubAccountContext(snapshot);
  assert.match(text, /a native profile is recorded for this account/);
  assert.doesNotMatch(text, /no native profile is recorded/);
});

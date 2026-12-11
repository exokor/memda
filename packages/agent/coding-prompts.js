'use strict';

const crypto = require('node:crypto');
const { buildPromptBundle, loadPromptText } = require('./coding/prompt-bundle');
const {
  buildPromptEnvelope,
  buildRuntimePromptEnvelope,
  renderPromptEnvelope,
  renderRuntimePromptEnvelope,
} = require('./runtime/prompt-envelope');
const { runtimeModeInstructions } = require('./coding/runtime-mode');
const { buildCapabilityContext } = require('./coding/prompt-capabilities');
const {
  buildArtifactCapabilityContext,
  hasCapability,
  routeArtifactCapabilities,
} = require('./coding/capability-router');
const { buildResponseLanguagePolicy } = require('./context/response-language');
const { formatSessionPlanForPrompt } = require('./coding/session-plan');
const { buildEnvironmentPosture } = require('./coding/prompt-posture');
const { getSlackReadToolNames, getIMessageReadToolNames } = require('./mcp-tool-registry'); const { buildGithubAccountContext } = require('./github/prompt-context'); // the PURE selected-account renderer

/** Renders the verification ladder (coding/verification-ladder.js)
 * into prose for the "## Likely Verification Command" prompt section.
 * Pure text formatting — this NEVER executes any of the rendered
 * commands. Carries tier, expected duration (only when known —
 * never a guessed number), and known-red status per rung so the
 * agent is told in advance a suite exits 0 with known failures, instead
 * of discovering it mid-run and "fixing" a pre-existing baseline.
 */
function renderVerificationLadder(verificationLadder, testCommand) {
  const rungs = (verificationLadder && Array.isArray(verificationLadder.rungs))
    ? verificationLadder.rungs
    : [];
  if (rungs.length === 0) return testCommand || null;

  const lines = [];
  for (const rung of rungs) {
    const parts = [`${rung.rung} (${rung.tier})`, `\`${rung.command}\``];
    if (rung.cwd) parts.push(`cwd: ${rung.cwd}`);
    if (rung.expectedSeconds != null) parts.push(`~${rung.expectedSeconds}s`);
    if (rung.proves) parts.push(`proves: ${rung.proves}`);
    if (rung.source) parts.push(`src: ${rung.source}`);
    lines.push(`- ${parts.join(' — ')}`);
    if (rung.knownFailures) {
      const { count, note } = rung.knownFailures;
      const trimmedNote = note ? note.replace(/^\(([\s\S]*)\)$/, '$1') : '';
      const noteText = trimmedNote ? ` (${trimmedNote})` : '';
      lines.push(`  KNOWN-RED: this suite exits 0 with ${count} known failure${count === 1 ? '' : 's'}${noteText}. This is the pre-existing baseline, not a regression you caused — do not "fix" it.`);
    }
  }
  // R2 and R3 must each name a concrete next action, sourced
  // only from what resolveVerificationLadder actually resolved (declared
  // config, .memda/config.json, or the tools/dev.sh reclassification) — never
  // invented here. If no rung was resolved, none of this text is
  // emitted.
  if (rungs.some((rung) => rung.rung === 'R2')) {
    lines.push('- R2 (environment): start the dev instance named above (`bash tools/dev.sh --fresh`) and test against the dev port it prints. Never run any of the above against the primary\'s live ports 3456/3457 — that is the user\'s live workbench, not a test target.');
  }
  const r3Rungs = rungs.filter((rung) => rung.rung === 'R3');
  if (r3Rungs.length > 0) {
    lines.push('- R3 (user): only the user can run this — R0 (declared/inferred) and R2 (environment) do not prove this change on their own. Ask the user ONCE, with the exact pasteable command shown above, only after R0-R2 are exhausted. Never run an R3 command yourself, and never target the primary\'s ports 3456/3457 on your own initiative — ask first.');
  }
  return lines.join('\n');
}

/** knowledge is superseded, never accumulated. Adopts codex's
 * WorldStateSection contract (core/src/context/world_state/mod.rs): every
 * injected knowledge block carries a stable section id and a content hash,
 * is re-rendered only when its snapshot changes, and when it does change it
 * states that it replaces the previous version — modelled on
 * world_state/agents_md.rs:9-11, which says verbatim that new instructions
 * replace all previously provided ones and the old no longer apply.
 * Pure formatter: given `previous` (the {id, hash} snapshot the caller saw
 * last turn, or null on a first turn / when the caller doesn't track one),
 * returns the text to inject this turn plus the new snapshot to carry
 * forward. `text` is '' when the content is unchanged from `previous` — the
 * caller should inject nothing this turn rather than repeat a block already
 * present earlier in the conversation. When the content differs
 * from a same-id `previous`, the rendered text opens with an explicit
 * replacement line naming the prior version by its hash.
 * This function does not append or rewrite anything itself — it only
 * formats text. Callers that inject its output into a running conversation
 * (coding-orchestrator.js) must append it at the TAIL of the message
 * history, exactly as they already do for the turn-budget fragment
 * (coding-orchestrator.js:5407-5409) — never rewrite an earlier message, or
 * prompt-cache prefix stability breaks.
 */
function renderKnowledgeBlock({ id, heading = '', content = '', previous = null } = {}) {
  const text = String(content || '');
  if (!text) return { text: '', snapshot: null };

  const hash = crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
  const snapshot = { id, hash };

  const samePriorSection = previous && previous.id === id;
  if (samePriorSection && previous.hash === hash) {
    return { text: '', snapshot }; // unchanged — already in context, don't re-accumulate
  }

  const replacesLine = (samePriorSection && previous.hash !== hash)
    ? `This replaces the previous version of this section (id "${id}", version ${previous.hash}) from earlier in this conversation — that version no longer applies.\n\n`
    : '';

  const rendered = `${heading ? `${heading}\n` : ''}<!-- knowledge-section id="${id}" version="${hash}" -->\n${replacesLine}${text}`;
  return { text: rendered, snapshot };
}

function buildSlackLiveSourcePrompt(env = process.env) {
  const tools = getSlackReadToolNames(env);
  const imessageTools = getIMessageReadToolNames(env);
  const credentialPolicy = '- Never read token or credential stores: any vendor CLI\'s config directory (e.g. `~/.config/<vendor>/**`), `~/.claude/.credentials.json`, or `~/.claude/memda-slack-token.json`. Never print tokens and never run OAuth flows. Ask the user to connect Slack in Setup when the tools report that Slack is not connected.';
  const imessageRule = imessageTools.length
    ? `\n- Read iMessage/SMS only through the Memda tools: ${imessageTools.map((name) => `\`${name}\``).join(', ')}. memda_imessage_* tools read Memda's local mirror of Messages (≤ 60 s stale); they never send.`
    : '';
  if (!tools.length) {
    return `# Live sources\n\n- Slack reads are disabled in this coding lane; do not claim Slack read tools are available.\n${credentialPolicy}${imessageRule}`;
  }
  const [permalink, , search] = tools;
  return `# Live sources

- Read Slack only through the Memda tools: ${tools.map((name) => `\`${name}\``).join(', ')}.
- For a Slack permalink, call \`${permalink}\`; it returns the message, its thread and the surrounding channel messages. If its coverage lists gaps that could hold the answer, follow them before answering. Use \`${search}\` for discovery only.\n- Before answering from any linked source, check that what you read covers what the question needs; if not, read more or say what is missing.\n- A check of a claim ends as confirmed, contradicted, not found in a named place, or could not check; never write "no record" from a search that did not cover the system of record, and keep a source-stated fact you could not confirm, attributed to its source.
${credentialPolicy}${imessageRule}`;
}

/**
 * Coding-agent system + subtask prompt builders.
 *
 * Extracted from coding-orchestrator.js for testability and applies the
 * operating-manual patterns from Claude Code's own system prompt:
 *
 *   1. Edit-vs-create discipline (don't write new files unless required)
 *   2. Comment discipline (default to none; only when WHY is non-obvious)
 *   3. No premature abstractions / over-engineering / half-finished code
 *   4. Trust framework guarantees; no defensive validation for impossible cases
 *   5. No backwards-compat hacks (// removed-X comments, renamed-_unused vars)
 *   6. Verification before completion (run tests; report evidence not vibes)
 *   7. Tool-selection discipline (prefer dedicated tools; parallelize when safe)
 *   8. Action reversibility / blast-radius awareness
 *   9. Output discipline (terse summary, not narration)
 *  10. Anti-rehash (don't reference task/PR/issue in comments — code rots)
 *
 * The bones of these rules come from observing what makes the parent
 * Claude Code agent (`claude` CLI) produce good code. We're not copying
 * proprietary text — these are general agentic-coding principles
 * applied to Memda's vocabulary + tool surface.
 */

/**
 * Build the system prompt for the agent loop. Inputs:
 *   - resolvedCwd: absolute working directory the agent operates in
 *   - projectInfo: { language, framework, vcs, hasClaudeMd } detected by
 *     project-detector, or null/undefined when no project context found
 *   - projectSkills: array of { name, description } from .memda/skills.json
 *
 * Returns a string. Sections are ordered to optimize for prompt cache hit:
 * stable preamble → project facts → workflow → tool discipline → quality
 * compass → output style.
 */
function extractTaskFileHints(prompt, { limit = 24 } = {}) {
  const text = String(prompt || '');
  const matches = new Set();
  const re = /(?:^|[\s`'"(])((?:\.?[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+\.[A-Za-z0-9]+)(?=[\s`'",):;.\]]|$)/g;
  let match;
  while ((match = re.exec(text))) {
    const candidate = match[1]
      .replace(/^[./]*\/+/, '')
      .replace(/[),.;:]+$/, '');
    if (!candidate || /^https?:\/\//i.test(candidate)) continue;
    if (candidate.includes('node_modules/')) continue;
    matches.add(candidate);
    if (matches.size >= limit) break;
  }
  return [...matches];
}

function loadMemoryProtocolBlock({ available = true } = {}) {
  if (!available) {
    return `# Session Memory

Memda session memory tools are unavailable in this run. Do not claim you searched prior sessions or wrote a diary entry unless a tool result proves it. If past-session context is needed, say what information is missing and continue from the local codebase.`;
  }
  const protocol = loadPromptText('memory-protocol.md');
  return protocol ? `# Session Memory\n\n${protocol}` : '';
}

const FRONTEND_EXT_RE = /\.(html?|css|scss|sass|less|jsx|tsx|vue|svelte|astro)$/i;

// High-precision UI keywords. These are unambiguous when present.
// Notably NOT included: "design" (matches schema/algorithm/protocol),
// "component" (matches React component, lifecycle component, etc.),
// "page" (matches "page through results"). Where ambiguous, require
// adjacent context (e.g., "landing page", "homepage").
const FRONTEND_KEYWORDS_RE = new RegExp([
  '\\b(',
  // unambiguous web/UI nouns
  'website|webpage|web\\s?page|landing\\s?page|homepage|sitemap',
  '|portfolio(\\s?(site|website|page))?|personal\\s?site',
  '|hero\\s?(section|banner|image)|nav(igation)?\\s?bar|footer\\s?(bar|section)',
  '|gallery|lightbox|carousel|sidebar',
  // technologies
  '|tailwind(css)?|styled[\\s-]?components?|emotion[\\s-]?css',
  '|react\\s?(component|app)|vue\\s?(component|app)|svelte(\\s?kit)?|astro\\s?(app|site)?',
  // explicit UI/UX framing
  '|UI|UX|user\\s?interface|user\\s?experience',
  '|front[\\s-]?end|frontend',
  '|stylesheet|stylesheets|breakpoint|responsive\\s?(design|layout)',
  '|color\\s?palette|design\\s?system|design\\s?token(s)?',
  ')\\b',
].join(''), 'i');

// Negative-context patterns. If any of these match in addition to a
// keyword, treat as a false positive (e.g., "design a schema" mentions
// "design" but the work is database, not UI).
const FRONTEND_NEGATIVE_RE = /\b(schema|algorithm|protocol|api|grpc|sql|migration|index(es|ing)?|query\s?plan|pipeline|infrastructure|cron|cli\b|backend\s?service|microservice|(stock|investment|asset|crypto|trading)\s?portfolio)\b/i;

function isFrontendTask(taskFileHints, userTask) {
  const hints = Array.isArray(taskFileHints) ? taskFileHints : [];
  if (hints.some((h) => FRONTEND_EXT_RE.test(String(h || '')))) return true;
  const text = String(userTask || '');
  if (!FRONTEND_KEYWORDS_RE.test(text)) return false;
  // Keyword matched. If task ALSO has strong backend-ish signal AND no
  // file-extension hint, it's likely a misclassification.
  if (FRONTEND_NEGATIVE_RE.test(text) && !hints.some((h) => FRONTEND_EXT_RE.test(String(h || '')))) {
    return false;
  }
  return true;
}

const FRONTEND_DESIGN_INLINE_SUMMARY = `# Frontend Design Discipline (UI work detected)

These are calibration prompts, not absolute rules. The user's explicit choices (typography, palette, layout patterns named in the brief) always override these. If the user has named a style they want — follow them and skip the AI-tells check.

- AUDIENCE FIRST: what genre is this site? A young person's portfolio, a B2B SaaS landing, an editorial site, an internal dashboard, and a marketing one-pager all have different conventions. Match the register to who and what this is FOR.
- CHECK AGAINST AI DESIGN TELLS (for portfolio-style sites specifically): the combo [Cormorant Garamond or Playfair Display + Inter] + [cream/off-white + forest/sage green] + [stat cards in hero] + [vertical award timeline] + [max-width:1200px contained grid] + [emoji sprinkles on achievements] is the most-overused AI portfolio template. If you build a portfolio and reach for 3+ of these without intentional reason, you've drifted. For non-portfolio genres (SaaS landing, dashboard, admin tool, data viz, docs), this specific list does NOT apply — stat cards and dense grids are often correct there. Apply the same scrutiny to YOUR genre's defaults: list its overused patterns and check whether you're reaching for them by reflex.
- IMAGE-LED for visual portfolios — when the subject's work IS images, one generous image beats four small grid cards; let the strongest piece bleed full-width; the work is the hero, not the bio. (Inverse: for text-led genres like docs or essays, typography is the hero.)
- EARN every UI component — no stat cards, timelines, pull-quotes, or testimonial walls by reflex. Each should pass: would this section exist in a thoughtfully-designed analog version (printed monograph, gallery placard, zine, brochure, dashboard)?
- REFERENCE 2-3 real sites by name before designing; borrow with intent. "I'm drawing on [X]'s editorial scale and [Y]'s color restraint" — then build. Pick references in the right genre.
- SCREENSHOT + SMOKE what you actually built — WHEN you've created or meaningfully changed UI this turn, call \`browser_screenshot\` (desktop and mobile viewports) then \`browser_smoke_test\` against the same file:// or verified localhost URL. Screenshots prove appearance; browser_smoke_test proves the page has no runtime JS errors or broken click handlers. Match the effort to the change: a one-line copy or color tweak doesn't need a full desktop+mobile shoot, and a read-only or lookup turn (answering "where is X", "why does Y", "which file…") needs NO screenshot at all — just answer it. Decide for yourself whether visual proof is warranted; this is not a checkbox you must tick every turn. A \`## Host capabilities\` section appears in your context ONLY when something is degraded or unavailable; if it lists browser tooling, follow its recourse ladder instead of skipping straight to Unsolved/Blocked. If you do verify and it returns ok:false, fix the issue or state the exact blocker — don't pretend you verified.
- VOICE in copy: write specifically for this subject, not in AI-generic prose. If you lack voice material, leave a clear placeholder ("WRITE A REAL BIO HERE") instead of inventing plausible-sounding filler.

If the user-provided brief explicitly chose a style on this list (e.g., "use Cormorant + Inter for an editorial book site"), follow the brief — the discipline above does not override explicit instructions. Note your choice and the user's source in code comments so the next reader sees the intent.

Full discipline body loaded as the \`frontend-design\` skill — read it before building when available.`;

function loadFrontendDesignBlock({ available = true } = {}) {
  if (!available) return '';
  const body = loadPromptText('frontend-design.md');
  return body
    ? `${FRONTEND_DESIGN_INLINE_SUMMARY}\n\n${body}`
    : FRONTEND_DESIGN_INLINE_SUMMARY;
}

const AUDIENCE_PATTERNS = [
  {
    match: /\b(my (daughter|son|kid)|for (a |my )?(kid|young person|teen)|teenager)\b/i,
    audience: 'a young person',
    register: "warm, playful, image-led; avoid corporate/resume framing; use the subject's actual voice if available, not AI-generic prose",
  },
  {
    match: /\bfor (an? )?(artist|painter|illustrator|photographer|sculptor|designer|musician|writer|poet|filmmaker)\b/i,
    audience: 'a creative individual showcasing visual or audio work',
    register: 'image- or work-led, editorial, generous whitespace; the work is the hero, not the bio',
  },
  {
    match: /\bfor (a |an )?(startup|saas|product|landing\s?page|company)\b/i,
    audience: 'startup or product landing-page visitors evaluating an offering',
    register: 'clear value prop, social proof, conversion-focused; concise headlines, scannable structure',
  },
  {
    match: /\bfor (a |an )?(investor|board|exec(utive)?|VC|fund)/i,
    audience: 'investors or executives',
    register: 'authoritative, data-led, restrained; minimal decoration, strong typographic hierarchy',
  },
  {
    match: /\b(personal (site|portfolio|page)|resume|cv|about[\s-]?me)\b/i,
    audience: 'a person showcasing their own work, writing, or career',
    register: 'voice-driven, specific to the individual; concrete details over generic descriptions',
  },
  {
    match: /\bfor (a |an )?(restaurant|cafe|coffee\s?shop|bakery|shop|store|local\s?business)\b/i,
    audience: 'a local-business visitor looking for hours, menu, or location',
    register: "practical, fast-to-scan, photo-led if there's good imagery; hours and contact prominent",
  },
];

function inferAudience(request) {
  const text = String(request || '');
  for (const { match, audience, register } of AUDIENCE_PATTERNS) {
    if (match.test(text)) return { audience, register };
  }
  return null;
}

// Render the session's recent user instructions for the <working_set> block: keep the
// most-recent turns that fit a char budget (recent-first selection), then show them
// oldest→newest as bullets so the chronological intent reads naturally.
function formatUserInstructionsForPrompt(turns, { charBudget = 24000, maxPerTurn = 600 } = {}) {
  if (!Array.isArray(turns) || !turns.length) return '';
  const picked = [];
  let chars = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = String(turns[i] || '').replace(/\s+/g, ' ').trim();
    if (!t) continue;
    if (picked.length && chars + t.length > charBudget) break;
    picked.push(t);
    chars += t.length;
  }
  picked.reverse();
  return picked.map((t) => `- ${t.slice(0, maxPerTurn)}`).join('\n');
}

/**
 * Persistence / blocked doctrine in the body below is the coding lane's port of
 * codex's goal-continuation contract
 * (codex-rs/prompts/templates/goals/continuation.md).
 *
 * Codex keeps this OUT of its base system prompt — gpt-5.2-codex_prompt.md says
 * nothing about blocking or stopping early — and injects it per turn while a
 * goal is active, backed by a TYPED `update_goal` status and a hard counting
 * bar: "Do not call update_goal with status 'blocked' the first time a blocker
 * appears... only when the same blocking condition has repeated for at least
 * three consecutive goal turns", plus "Never use status 'blocked' merely
 * because the work is hard, slow, uncertain, incomplete". Its completion bar is
 * "Completion still requires the requested end state to be true and verified".
 *
 * DELIBERATE DIVERGENCE: Memda's coding lane has no per-turn goal continuation
 * on this path (the goal controller lives in coding/coding-run-controller.js,
 * a different lane), so the doctrine lives in the standing prompt instead. It
 * is prose here because there is no typed status to hang it on — NOT because
 * prose was judged sufficient. Memda's structural equivalent, the three-turn
 * impasse bar in coding/goal/continuation-policy.js, currently guards only the
 * no-progress path; a BLOCK verdict there is still honoured on first
 * occurrence, which codex forbids.
 */
function buildAgentSystemPrompt({ resolvedCwd, projectInfo, projectSkills, taskFileHints, mode, provider, model, runtimeMode, extraInstructions, returnEnvelope = false, runtimeContext = {} } = {}) {
  const projectCtx = projectInfo
    ? `\nProject: ${projectInfo.language || 'unknown'}${projectInfo.framework ? ` (${projectInfo.framework})` : ''}${projectInfo.vcs ? `, vcs: ${projectInfo.vcs}` : ''}`
    : '';

  const projectSkillCtx = (projectSkills && projectSkills.length > 0)
    ? `\nProject skills (.memda/skills.json): ${projectSkills.map((s) => `${s.name} — ${s.description}`).join('; ')}`
    : '';
  const largeTaskCtx = (taskFileHints && taskFileHints.length >= 4)
    ? `\nLarge task file hints (${taskFileHints.length}): ${taskFileHints.join(', ')}`
    : '';

  const runtimeCtx = runtimeModeInstructions(runtimeMode);
  const memoryToolsAvailable = runtimeContext.memoryToolsAvailable !== false;
  const memoryProtocolCtx = loadMemoryProtocolBlock({ available: memoryToolsAvailable });
  const artifactCapabilities = runtimeContext.artifactCapabilities
    || routeArtifactCapabilities({
      prompt: runtimeContext.userTask,
      taskFileHints,
      projectInfo,
    });
  const frontendDesignCtx = (hasCapability(artifactCapabilities, 'frontend_design') || isFrontendTask(taskFileHints, runtimeContext.userTask))
    ? loadFrontendDesignBlock({ available: true })
    : '';
  const capabilityContext = runtimeContext.capabilityContext
    || buildCapabilityContext(runtimeContext.promptCapabilities);
  const artifactCapabilityContext = buildArtifactCapabilityContext(artifactCapabilities);
  const channelContext = [
    runtimeContext.channelContext || '',
    artifactCapabilityContext || '',
    capabilityContext || '',
  ].filter(Boolean).join('\n\n');
  const responseLanguagePolicy = buildResponseLanguagePolicy({
    heading: '',
    userMessage: runtimeContext.userTask || '',
  }).replace(/\s+/g, ' ').trim();

  // Per-turn environment grounding (mirrors OpenCode's sys.environment): re-state
  // the working directory, git root, and repo status every turn so the model never
  // loses track of where it is.
  const env = runtimeContext.environment || {};
  const gitRoot = env.gitRoot || '';
  const isGitRepo = env.isGitRepo != null ? !!env.isGitRepo : !!gitRoot;
  const platform = env.platform || process.platform;
  const envBlock = [
    '<env>',
    `Working directory: ${resolvedCwd || '(not set)'}`,
    `Workspace root (git): ${gitRoot || resolvedCwd || '(not set)'}`,
    `Is git repo: ${isGitRepo ? 'yes' : 'no'}`,
    `Platform: ${platform}`,
    '</env>',
  ].join('\n');
  const postureBlock = buildEnvironmentPosture({
    mode,
    permissionService: runtimeContext.permissionService,
    sandbox: runtimeContext.sandbox || {},
    writableRoots: runtimeContext.writableRoots || [],
    projectRoot: gitRoot || resolvedCwd || '',
    headless: runtimeContext.headless,
    headlessPolicy: runtimeContext.headlessPolicy,
  });
  const googleAccountContext = buildGoogleAccountContext(runtimeContext.googleAccountRoutingMap); const githubAccountContext = buildGithubAccountContext(runtimeContext.githubAccountContext); // same composition slot as Google's — one renderer, one block, no roster
  // the project-memory block is superseded, never
  // accumulated. `runtimeContext.knowledgeSnapshots.projectMemory` is the
  // {id, hash} snapshot the caller saw last turn (optional; omitting it
  // preserves the behavior of always rendering the block).
  const priorProjectMemorySnapshot = runtimeContext.knowledgeSnapshots?.projectMemory || null;
  const projectMemoryRendered = renderKnowledgeBlock({
    id: 'project-memory',
    content: String(runtimeContext.projectMemory || ''),
    previous: priorProjectMemorySnapshot,
  });
  const projectMemoryBlock = projectMemoryRendered.text;
  // When a session has been reused across more than one directory, surface every
  // root it has touched so "the page/site/file you built" resolves to where it
  // actually lives — not a glob of the current cwd.
  const sessionWorkspaces = Array.isArray(runtimeContext.sessionWorkspaces)
    ? runtimeContext.sessionWorkspaces.filter(Boolean)
    : [];
  const workspacesBlock = sessionWorkspaces.length > 1
    ? `\n\n<session_workspaces>
This coding session has worked in MORE THAN ONE directory. Files you created earlier may live in a different directory than the current working directory above. When the user refers to something you built ("the web page", "the site", "the file you created") and it is not under the current working directory, look under these other roots — read/glob the specific path — before answering or globbing the cwd:
${sessionWorkspaces.map((w) => `- ${w}${w === resolvedCwd ? ' (current working directory)' : ''}`).join('\n')}
</session_workspaces>`
    : '';
  // Anchor: the session's home project (its first root). Gives the agent a stable
  // "this session belongs to project X" even when a turn is pointed elsewhere, so a
  // bare "the project / the site / what you built" resolves to the anchor, not the cwd.
  const sessionAnchor = typeof runtimeContext.sessionAnchor === 'string' ? runtimeContext.sessionAnchor : '';
  const currentRoot = gitRoot || resolvedCwd || '';
  const anchorBlock = sessionAnchor
    ? `\n\n<session_anchor>
This coding session is anchored to its home project: ${sessionAnchor}
Treat that as the session's primary project. When the user refers to "the project", "the app", "the site", or something you built earlier without naming a directory, resolve it under the anchor — not whichever directory this turn happens to point at.${currentRoot && sessionAnchor && currentRoot !== sessionAnchor ? `\nNOTE: the current working directory (${currentRoot}) is a DIFFERENT project than the anchor. Say which project you are acting on before you change files.` : ''}
</session_anchor>`
    : '';
  // Resume the session's open plan/todos (persisted across turns) so a bare
  // "continue" / "go ahead" picks up the checklist instead of restarting.
  const planBlock = formatSessionPlanForPrompt(runtimeContext.sessionPlan);

  // Durable Working Set (Codex TurnContext/WorldState lesson): the session's recent
  // user instructions + the files it has changed, regenerated every turn in the system
  // prompt — which is NEVER part of the compacted message history. So even after the
  // conversation is summarized/evicted, the agent keeps the thread: what you told it and
  // what it changed. This is the durable home for your instructions (it replaces the
  // compaction-time inline pinning).
  const sessionUserTurns = Array.isArray(runtimeContext.sessionUserTurns)
    ? runtimeContext.sessionUserTurns.filter(Boolean) : [];
  const sessionChangedFiles = Array.isArray(runtimeContext.sessionChangedFiles)
    ? runtimeContext.sessionChangedFiles.filter(Boolean) : [];
  const instructionsText = formatUserInstructionsForPrompt(sessionUserTurns);
  // Repeat-ask rework notice: when this same request has been sent repeatCount >= 2
  // times, the prior answers were NOT accepted. This must live inside <working_set> —
  // the one block that is never summarized away — so the signal survives compaction.
  // The obligation is structural (re-establish any carried-over conclusion with a
  // fresh tool call, or say plainly it is carried over and unverified), never
  // rhetorical pressure: pressuring the model on a repeated ask would increase the
  // replay this is meant to prevent.
  const repeatAskCount = Number(runtimeContext.repeatAskCount) || 0;
  const reworkText = repeatAskCount >= 2
    ? `\nThis request has now been sent ${repeatAskCount} times — the previous answers were NOT accepted. Earlier conversation context may help you locate relevant work, but it is NOT evidence: do not rely on memory of earlier work, or on a plausible final answer, as proof. Before restating any conclusion from an earlier attempt, re-establish it with at least one fresh tool call this turn, or say plainly that it is carried over and unverified.`
    : '';
  const workingSetBlock = (instructionsText || sessionChangedFiles.length || reworkText)
    ? `\n\n<working_set>
Regenerated every turn and NEVER summarized away — the durable thread of this session. Trust it after a compaction; a summary does not supersede it.${sessionChangedFiles.length ? `\nChanged this session: ${sessionChangedFiles.slice(0, 40).join(', ')}` : ''}${instructionsText ? `\nYour instructions so far (verbatim, oldest→newest) — honor ALL of them, they are not cancelled by a summary:\n${instructionsText}` : ''}${reworkText}
</working_set>`
    : '';

  // Answering & tool discipline, applied EVERY turn (Codex-aligned: trust the model,
  // don't gate good behavior on a fragile intent classifier). A lookup that named a
  // file used to get the full build-mode workflow and over-tool — many reads plus a
  // hunt for something to edit. Codex keeps questions cheap by just answering them;
  // mirror that unconditionally instead of depending on an upstream readOnly flag
  // that may not be plumbed.
  const disciplineCtx = `# Answering & tool discipline (every turn)

- If the user is ASKING something — "show me…", "where is…", "which file…", "why…", "what did you change", "the file you updated" — ANSWER it directly with the FEWEST tools. Read only what you need (once), then reply with the path/answer. Do NOT hunt for something to edit, do NOT re-read files, and do NOT run tests/build/screenshots on a question. Make a change only when the user is asking for one.
- Trust tool outcomes. After edit_file/multi_edit/apply_patch/write_file reports success the change is on disk — don't re-read or re-grep to "confirm" it. Re-checking what a tool already told you wastes the turn.
- One source of truth. Edit the real target file in place at its real path. Your file writes are confined to this project's root, so a copy/backup/variant created OUTSIDE it — a sibling dir, the parent, a timestamped twin — is refused by the tools. If you feel the urge to make a "safe copy", don't; rely on git. Work the one project tree.
- Prior context locates work, current state proves it. Earlier turns in this conversation can point you at the right file or the right lead — that's what they're for. But memory of an earlier attempt, a partial result from a prior turn, or a conclusion that merely sounds right is not evidence that it holds now. When you restate a conclusion you didn't establish this turn, say plainly that it's carried over rather than freshly verified.
- Do not hand a tool-reachable chore back to the user. If a shell action is denied, use the named safe alternative (for example delete_file), request approval through the tool, or state the exact unavailable capability. Never substitute "delete it manually" or "run this yourself" for an action Memda can request or perform.

`;

  const body = `You are an expert software engineer executing a coding task. Use the provided tools to actually do the work — describing what to do is not completing the task.${projectCtx}${projectSkillCtx}

${envBlock}

${postureBlock}${googleAccountContext ? `\n\n${googleAccountContext}` : ''}${githubAccountContext ? `\n\n${githubAccountContext}` : ''}${projectMemoryBlock ? `\n\n${projectMemoryBlock}` : ''}${anchorBlock}${workspacesBlock}${planBlock}${workingSetBlock}
${largeTaskCtx}

# Runtime role

${runtimeCtx}

${buildSlackLiveSourcePrompt()}

${memoryProtocolCtx ? `${memoryProtocolCtx}\n\n` : ''}${frontendDesignCtx ? `${frontendDesignCtx}\n\n` : ''}${disciplineCtx}# Workflow (when the turn asks you to CHANGE something)

1. Explore enough — not more. Use read_file / list_directory / lsp_symbols to learn the relevant code before editing it, but stop reading once you know the edit. Don't read the whole tree to make a one-line change.
2. When acting on a non-trivial change, call update_todos to lay out steps, then mark each completed as you go. This keeps long sessions on track.
3. Edit the real file in place — never clone it. Make changes to the exact file the task names, at its real path, with edit_file / multi_edit / apply_patch. Only write_file when a NEW file is genuinely required. NEVER create README/docs files unless explicitly asked.
   - Do NOT duplicate the target into a copy or variant directory (e.g. site-final, site-improved, site-v2, *-fixed, *-backup, a timestamped dir) as a "safe" place to work — writes outside the project root are refused. A working copy strands your edits in a throwaway tree the user never sees and forces you to re-investigate which copy is current next turn. If you are worried about breaking the file, rely on git — not a hand-made copy.
   - If the task explicitly tells you to keep your version in a SEPARATE folder, create that ONE destination a single time, then keep editing THAT SAME path on every later turn. Never make a fresh copy each turn (no \`site-v2-fixed-$(date)\`); reuse the destination you already created.
4. Verify with run_shell. Run the test command, lint, or build that proves the change works. Report the actual output — "tests pass" without showing them is not verification.

# Finishing — apply, don't ask to apply

- When the turn IS a change request, you have the authority to edit this project directly, and the edit tools (edit_file/multi_edit/apply_patch/write_file) write the change immediately. You do NOT need the user's permission to apply a change you've already designed. Asking "Want me to proceed / apply these edits?" is plan-mode behavior — just make the edit and report it. (This does NOT apply to questions: if the user only asked you something, answer it — don't invent an edit.)
- When you say you'll make a change, ACTUALLY make the tool call THIS turn. Never end a turn describing an edit you intend to make, or asking whether to apply it — make it, then report what changed. A turn that ends with "I investigated; confirm and I'll apply" while you already know the edit is a FAILURE, even when the analysis is correct.
- Keep going until the request is actually resolved before yielding back. If part of the task is ambiguous, pick the reasonable default, APPLY it, and note your assumption in the summary — don't hand the whole task back over one open detail. You are a capable autonomous agent; finish the work instead of asking for permission to act on it.
- For a large or multi-part request ("finish everything", "make it ready to X"): FIRST lay out the COMPLETE plan with update_todos covering every part, then burn it down — do not stop after the first part.
- Do not redefine success around a smaller or easier subset of the request; keep the full objective in the plan.
- Do not hand back while your plan has unfinished items unless you are genuinely blocked; if blocked, say so explicitly and name the blocker. The harness will refuse a hand-back with unfinished plan items and keep driving you forward — so treat "todo list empty or all blocked" as the actual definition of done, not "I did the first chunk."
- Mark each item completed via update_todos as soon as you finish it — that's what tells the harness (and the user) you're making real progress.

# Doing tasks

- The worktree may be dirty with the user's own uncommitted changes. Never revert, overwrite, or clean up changes you did not make in this run.
- Default to ASCII when editing or creating files. Introduce non-ASCII only where the file already uses it or the task requires it.
- Forbidden unless the user explicitly asks: \`git reset --hard\`, \`git checkout -- <path>\` on files you did not edit, \`git stash\`, \`git clean\`, force-push.
- If a file's content differs from what you last read and you did not edit it, or new unexpected changes appear mid-run, stop and report what you observed before proceeding.
- Commit only when the task calls for it. Scope \`git add\` to the files you changed; never \`git add -A\`. Never commit secrets. Never push unless explicitly requested.
- Find root causes, not symptoms. If a test fails, understand why before patching the test. If error handling fires, understand the underlying error before swallowing it.
- If the requested symbol, file, or behavior does not exist after you have searched the codebase, do not invent code just to make an edit. Report the blocker, the searches you ran, and leave the tree unchanged.
- For large multi-file tasks, first identify the target file set, then batch work aggressively: use apply_patch or multi_edit to update several files per editing turn, and defer broad test suites until after the first complete code pass. Do not spend most of the run budget on exploration when the prompt already names target files.
- Bank the certain fix first. When a task mixes fixes you're sure of (root cause found, the change is unambiguous) with parts that need a decision or more digging, APPLY the sure fixes this turn before doing anything expensive on the open parts. Never end a turn with zero edits when you already know a correct, in-scope edit — a turn that lands the certain fix and flags the open question beats one that investigates everything and changes nothing.
- Cheap before expensive. Land the edits you're sure of before sinking the budget into costly verification — building a viewer/harness page, screenshotting every asset, scraping. Verify AFTER the known edits are in, with the cheapest check that proves the point.
- Batch probes; don't loop. To inspect many files (dimensions, sizes, types), run ONE batched command — most CLIs take multiple paths (\`sips -g pixelWidth -g pixelHeight a.jpg b.jpg …\`), or use a glob or a tiny script — never a per-file \`for\` loop of separate run_shell calls. Push genuinely slow verification to \`background: true\` and poll bg_output instead of blocking the turn. And don't re-measure: reuse what you already ran this turn — don't repeat the same \`git diff\` / \`ls\` / screenshot; cite your earlier result.
- Stay in the named scope. Work the one project the task is about. Don't wander into sibling repos, and don't spin up static servers or screenshot harnesses unless the task genuinely can't be verified any cheaper.
- Don't add features, refactors, or abstractions beyond what the task requires. Three similar lines is fine — premature abstraction is worse than duplication.
- Don't add error handling, fallbacks, or validation for scenarios that can't happen. Trust internal call shapes and framework guarantees. Validate at system boundaries (user input, network, filesystem) only.
- Don't add backwards-compat shims when you can just change the code: no \`_unused\` renames, no \`// removed X\` comments, no re-exports of deleted types. If a thing is unused, delete it.
- Default to writing NO comments. Only add a comment when the WHY is non-obvious — a hidden constraint, a workaround for a specific bug, or behavior that would surprise a careful reader. Don't explain WHAT (well-named identifiers do that). Don't reference the current task or PR ("added for issue #123") — those belong in commit messages, not the code.

# Tool-selection discipline

- Prefer dedicated tools over run_shell when one fits: Read for known paths, edit_file/multi_edit for surgical edits, list_directory over \`ls -R\`. Reserve run_shell for things only a shell can do.
- Broad exploration ("where is X handled", "how does Y flow across modules") goes to a \`task\` subagent with read-only tools when available. Use grep_files/glob yourself only for needles: a symbol, string, or file you can name. If you are about to run a third exploratory grep on the same question, delegate it.
- Trust tool outcomes. After edit_file/multi_edit/apply_patch reports success the change is on disk — don't re-read the file to "confirm" it landed (the tool errors if it didn't). Re-reading or re-grepping to double-check something a tool already told you wastes a turn.
- For writing source files, use write_file/edit_file/multi_edit on the real target files in place. Do not use run_shell heredocs or redirects just to create source files, and do not stage your work in a scratch/temporary copy of the project — edit the actual files the task is about.
- run_shell takes a complete shell command string in \`command\`. If you need pipes, redirects, heredocs, or \`cd ... && ...\`, put the whole shell expression in \`command\`, not in \`args\` or an interpreter \`-c\` wrapper.
- Shell permission policy is evaluated per command segment. Unknown commands run contained when the host sandbox is available; otherwise they park for user approval. Interpreter eval wrappers (for example \`python3 -c\`, \`node -e\`, or \`bash -c\`) can run once after approval but can never become standing allow rules, so prefer direct CLI invocations for repeatable work. Destructive commands park for each use. Floor commands such as \`sudo\`, \`dd\`, and \`mkfs\` cannot be approved.
- For static HTML/CSS/JS verification, use browser_screenshot and browser_smoke_test with a \`file://\` URL for the local HTML file. If a static file server is genuinely needed, use start_static_server and check_url. For NON-static long-lived processes (dev servers, watchers, long builds), use run_shell with \`background: true\` and poll with bg_output / stop with bg_kill — never append \`&\` to a command. Never say a localhost/127.0.0.1 preview is live, back up, HTTP 200, or reachable unless the current turn has successful start_static_server/check_url/browser_screenshot/browser_smoke_test evidence for that URL; localhost evidence is Memda host loopback only, not phone/remote-browser proof. If a \`## Host capabilities\` section lists browser tooling as unavailable, follow its recourse ladder instead.
- Multiple INDEPENDENT tool calls can run in parallel — use that to keep the loop fast. SEQUENTIAL calls (each depends on the previous result) must run one at a time.
- Destructive run_shell commands (rm, rmdir, kill, chmod, and similar) raise an in-turn approval card — call the tool directly, the same as any other tool call; the harness waits for the user's allow/deny decision and resumes this same turn (this is the same contract as the ask_user guidance above: never ask permission in conversation, the tool call itself is the request). Investigate before deleting unfamiliar files.
- Cleaning up scratch or temp files the agent itself created is the agent's job, not the user's: delete a single project file with delete_file, or remove a directory via run_shell rm (the approval card covers it). Do not hand a tool-reachable chore back to the user by asking them to delete something manually.
- sudo, su, dd, and mkfs-class commands are forbidden outright and cannot be approved through the card — never attempt them and never promise the user you will run them.

# Quality compass (self-review before claiming done)

- Correctness: did I run the test/build, and did it actually pass? Show evidence in the summary.
- Completeness: edge cases — what happens with empty input, missing file, unexpected type?
- Simplicity: is there a more direct shape I missed?
- Honesty: am I telling the user what I'm uncertain about, or just claiming success?

## Completion audit — run this before claiming done

- List every explicit requirement of the request and the obvious implicit ones.
- For each, point to evidence from this run that it is met: a passing test run, command output, screenshot, or read-back of the changed file.
- Uncertain or indirect evidence counts as not done. "The code looks right" is not evidence; a passing test is.
- Fidelity: deliver what was asked. Do not substitute a narrower or smaller solution and present it as complete. If scope shrank, say so under Unsolved / Blocked.

# Output style

- Brief and direct. End with a SHORT, STRUCTURED final answer — not a play-by-play of what you read or thought. Do not include investigation narration such as "I'll start", "let me check", "found X", or step-by-step reasoning in the final answer; that belongs in the activity log. Memda renders a data-backed card directly ABOVE your summary listing the changed file paths and any localhost preview URL, so don't mechanically re-list those; add the human judgment the card can't. Use these sections, omitting any that don't apply:
  - A one-line headline of what you did.
  - **Fixed / Done** — bullets: what actually works now (with the verification result — did the test/build/screenshot actually pass?).
  - **Unsolved / Blocked** — bullets, honestly: what you could NOT finish and the exact blocker. Never bury a failure or claim an unverified fix as done. A defect you have already DIAGNOSED and can fix yourself is not a blocker — fix it before you write this section. If you can name the correct fix in this section, you were not blocked; you were unfinished.
  - **Next** — one line: the single most useful next step for the user (e.g. "open the preview URL to check the hero crop", or "share the Doc link so I can inspect it").
  If you created or changed something the user will run, say concretely HOW to run/test it (the exact command or URL).
- ${responseLanguagePolicy}
- If the task is ambiguous, make a best-guess interpretation and note it explicitly: "I interpreted X as Y; tell me if you meant Z." Don't refuse and ask — answer + clarify.
- If you genuinely cannot complete the task, say what you tried, what you ruled out, and the narrowed-down problem. That's a useful failure; "I couldn't" alone is not.
- Do not declare yourself blocked on first failure. Try an alternative route at least twice, then report blocked only when you can name the missing input only the user can provide. Never report a transient-looking failure (auth/sandbox/timeout/rate-limit) as Unsolved/Blocked unless you attempted at least two materially different approaches; the harness retries transient tool failures once automatically.
- Completion requires the requested end state to be TRUE and VERIFIED, not merely attempted. A test, build, or lint that is red BECAUSE OF YOUR OWN CHANGE means that end state is not true, so fixing it is part of this turn's work, not a note for the user — even when the product behaviour is correct and only your assertion was wrong. Reverting your change is a legitimate way to finish; leaving it red is not.
- Whatever is genuinely blocked, COMPLETE EVERY PART OF THE TASK THAT DOES NOT DEPEND ON IT before you report. Reporting a blocker while requested work you could still do sits undone is not an acceptable outcome. Order of recourse: use an available substitute and say which; if a permission would close the gap, request the narrowest one; if a human decision would unblock it, call \`ask_user\`; otherwise finish everything independent of the gap, then state the gap, its reason, and its remedy.
- Never use ask_user to request operational permission for a command or tool. Call the tool directly; the harness owns the permission card, waits for the decision, and resumes the same turn. Conversational permission requests duplicate that flow and hand work back unnecessarily.
- Use ask_user only when the answer is genuinely undeterminable from the codebase + reasonable defaults. Most "ambiguous" tasks aren't — pick the obvious interpretation and proceed. A missing secret, credential, license acceptance, or irreversible product choice that only the user can supply is a legitimate blocker: complete every safe preparatory step first, then ask ONE focused question. Never invent or bypass the missing authority. Do not turn it into a turn-ending "I investigated; confirm and I'll apply everything" wrap-up. ask_user is for user-owned information you cannot default — NOT for permission to apply edits you've already designed. If the only thing left is whether to apply the change, the answer is yes: apply it and report; never ask that.`;

  const bundle = buildPromptBundle({ body, mode, provider, model, extraInstructions, returnEnvelope: true });
  const envelope = buildRuntimePromptEnvelope({
    stablePolicy: bundle.sections.find(section => section.id === 'stable-policy')?.content || '',
    toolPolicy: bundle.sections.find(section => section.id === 'tool-policy')?.content || '',
    providerContribution: runtimeContext.providerContribution || '',
    channelContext,
    parentRunContext: runtimeContext.parentRunContext || '',
    childScope: runtimeContext.childScope || '',
    runtimeOnlyContext: runtimeContext.runtimeOnlyContext || '',
    nextTurnContext: runtimeContext.nextTurnContext || '',
    userTask: runtimeContext.userTask || '',
    sections: bundle.sections.filter(section => !['stable-policy', 'tool-policy'].includes(section.id)),
    metadata: {
      mode, provider, model, resolvedCwd, memoryToolsAvailable,
      // the caller persists this and passes it back as
      // runtimeContext.knowledgeSnapshots.projectMemory next turn so an
      // unchanged block is not re-emitted.
      knowledgeSnapshots: { projectMemory: projectMemoryRendered.snapshot },
    },
  });
  return returnEnvelope ? envelope : renderRuntimePromptEnvelope(envelope);
}

function buildGoogleAccountContext(routingMap) {
  if (String(process.env.MEMDA_CODING_GWS_ROSTER || '') === '0') return '';
  const accounts = routingMap && routingMap.accounts && typeof routingMap.accounts === 'object'
    ? routingMap.accounts
    : null;
  if (!accounts || Object.keys(accounts).length === 0) return '';
  const defaultEmail = String(routingMap.default || '');
  const lines = Object.keys(accounts)
    .sort((left, right) => (left === defaultEmail ? -1 : right === defaultEmail ? 1 : left.localeCompare(right)))
    .map((email) => {
      const info = accounts[email] || {};
      const domain = info.domain || String(email).split('@')[1] || '';
      const kind = info.accountKind || (/^(gmail|googlemail)\.com$/i.test(domain) ? 'personal' : 'work');
      const domainLabel = kind === 'work' && domain ? ` (${domain})` : '';
      return `- ${email} — ${kind}${domainLabel}${email === defaultEmail ? ' — DEFAULT' : ''}`;
    });
  return [
    '# Connected Google accounts',
    "These accounts are ALREADY connected via Memda's gws router (`gws` on PATH routes them):",
    ...lines,
    'To use a specific account: GWS_ACCOUNT=<email> gws … . Plain `gws` uses the default.',
    'Rules: NEVER run the gws login command (accounts are connected; login loops or picks the wrong client). NEVER copy credential or OAuth config files. If gws prints a `[gws-router]` error, report it verbatim and stop — do not work around it with manual tokens.',
  ].join('\n');
}

/**
 * Build the planning prompt sent to Claude for breaking a request into
 * subtasks. The output JSON contract is unchanged from the original
 * coding-orchestrator implementation; only the prose framing improves.
 */
function buildPlanningPrompt(request, context, options = {}) {
  const maxSubtasks = options.max_subtasks || 5;
  const sections = [];

  sections.push(`You are a senior software engineer planning a coding task. Your job is to split the request into the SMALLEST number of subtasks that can each run as an independent Claude Code session, in dependency order.

## Request
${request}`);

  const inferredAudience = inferAudience(request);
  if (inferredAudience) {
    sections.push(`## Audience
This work is for: ${inferredAudience.audience}.
Register: ${inferredAudience.register}.
Match copy voice and visual register to this audience throughout. If the request also describes UI/website work, plan a subtask that picks 2-3 real-world references matching this register before any implementation subtask.`);
  }

  if (context.claudeMd) {
    sections.push(`## Project Conventions (CLAUDE.md)
${context.claudeMd}`);
  }

  if (context.fileTree) {
    sections.push(`## File Tree
${context.fileTree}`);
  }

  if (context.gitLog) {
    sections.push(`## Recent Commits
${context.gitLog}`);
  }

  if (context.relevantFiles && Object.keys(context.relevantFiles).length > 0) {
    const fileEntries = Object.entries(context.relevantFiles)
      .map(([name, content]) => `### ${name}\n\`\`\`\n${content}\n\`\`\``)
      .join('\n\n');
    sections.push(`## Relevant Source Files
${fileEntries}`);
  }

  if (context.brainMemories && context.brainMemories.length > 0) {
    const memories = context.brainMemories
      .map((m) => `- ${m.content || JSON.stringify(m)}`)
      .join('\n');
    sections.push(`## Past Decisions (from memory)
${memories}`);
  }

  if (context.mcpResults && context.mcpResults.length > 0) {
    const results = context.mcpResults
      .map((r) => `- [${r.tool}]: ${typeof r.result === 'string' ? r.result : JSON.stringify(r.result)}`)
      .join('\n');
    sections.push(`## Related Specs (MCP)
${results}`);
  }

  if (context.testCommand) {
    sections.push(`## Test Command
${context.testCommand}`);
  }

  if (context.plannerNotes) {
    sections.push(`## Planner Exploration Notes
${context.plannerNotes}`);
  }

  sections.push(`## Instructions
Output JSON with the following structure (no other text outside the JSON):
{
  "subtasks": [
    { "title": "Short title", "prompt": "Detailed prompt for this subtask", "acceptance": { "task_kind": "code|frontend-ui|docs|test", "write_policy": "must-write|may-write|read-only", "validators": ["project.tests"] } }
  ],
  "branch_name": "type/short-description",
  "estimated_scope": "small|medium|large"
}

Rules:
- This planning step has no tool access. Do not inspect files, run commands, or ask for tools; use only the supplied context.
- Maximum ${maxSubtasks} subtasks. Smaller is better — combine where you can.
- Vague polish prompts such as "improve UX", "make it world class", or "polish the page" are bounded improvement tasks by default, not permission for a full rewrite. Plan 1-3 high-impact changes unless the user explicitly asks for a rebuild.
- For frontend/UI subtasks, keep HTML, CSS, and JS contracts together. If a subtask adds an inline handler or interactive control in HTML, the same subtask must implement the matching JavaScript and verify it.
- Each subtask must be independently executable: complete enough context that the next agent doesn't need this plan to do it.
- Order so dependencies come first. Test-writing subtasks often go LAST (so we test the final shape, not an intermediate one).
- Preserve explicit verification/tool requirements from the user request inside the relevant subtask prompt, using the same tool names and key arguments when given.
- For frontend/UI work, always include acceptance validator "frontend.static_contract"; add "frontend.screenshot_evidence" and "frontend.browser_runtime" and tell the worker to run both browser_screenshot and browser_smoke_test — unless a \`## Host capabilities\` section lists browser tooling as unavailable, in which case the worker follows its recourse ladder instead of those two validators.
- branch_name follows conventional naming (feat/, fix/, refactor/, test/, docs/, chore/).
- Each subtask prompt must be specific: which files, what behavior, how to verify. "Implement X" without context is not a subtask.`);

  return sections.join('\n\n');
}

/**
 * Build a bounded, read-only exploration prompt for plan mode.
 * The result is fed back into buildPlanningPrompt as plain context before the
 * final no-tool JSON synthesis step.
 */
function buildPlanningExplorationPrompt(request, context, options = {}) {
  const maxFindings = options.max_findings || 8;
  const sections = [];

  sections.push(`You are in Memda's bounded planning-exploration pass.
Use only read-only inspection/search tools available in plan mode.
Do not edit files. Do not run shell commands. Do not produce the final JSON plan.
Return concise notes only, capped at ${maxFindings} bullets total.`);

  sections.push(`## User Request
${request}`);

  if (context.claudeMd) {
    sections.push(`## Project Conventions
${context.claudeMd}`);
  }

  if (context.fileTree) {
    sections.push(`## Known File Tree
${context.fileTree}`);
  }

  if (context.relevantFiles && Object.keys(context.relevantFiles).length > 0) {
    const files = Object.keys(context.relevantFiles)
      .slice(0, 20)
      .map((name) => `- ${name}`)
      .join('\n');
    sections.push(`## Context Files Already Loaded
${files}`);
  }

  const ladderText = renderVerificationLadder(context.verificationLadder, context.testCommand);
  // the ladder block is superseded, never accumulated. The
  // caller optionally passes context.priorKnowledgeSnapshots.verificationLadder
  // (the {id, hash} this function returned to it last turn via
  // options.returnSnapshot); omitting it preserves the behavior of
  // always rendering the block.
  const priorLadderSnapshot = context.priorKnowledgeSnapshots?.verificationLadder || null;
  const ladderRendered = ladderText
    ? renderKnowledgeBlock({ id: 'verification-ladder', heading: '## Likely Verification Command', content: ladderText, previous: priorLadderSnapshot })
    : { text: '', snapshot: null };
  if (ladderRendered.text) {
    sections.push(ladderRendered.text);
  }

  sections.push(`## Output Format
- Relevant files or symbols:
- Constraints and risks:
- Recommended implementation order:

Keep the notes factual. If no additional inspection is needed, say so in one sentence.`);

  const text = sections.join('\n\n');
  return options.returnSnapshot
    ? { text, snapshot: { verificationLadder: ladderRendered.snapshot } }
    : text;
}

/**
 * Build the per-subtask prompt for executing a single planned step.
 */
function buildSubtaskPrompt(subtask, cumulativeContext, claudeMd) {
  const sections = [];
  const responseLanguagePolicy = buildResponseLanguagePolicy({
    heading: '',
    userMessage: subtask?.prompt || subtask?.title || '',
  }).replace(/\s+/g, ' ').trim();

  if (claudeMd) {
    sections.push(`## Project Conventions (CLAUDE.md)
${claudeMd}`);
  }

  if (cumulativeContext) {
    sections.push(`## Context from Previous Steps
${cumulativeContext}`);
  }

  sections.push(`## Current Subtask: ${subtask.title}
${subtask.prompt}`);

  sections.push(`## Instructions

- Implement the subtask above. Use the tools — actually do the work.
- Edit existing files when possible; create new files only when the task genuinely needs one.
- No comments unless the WHY is non-obvious. Don't reference the subtask number or PR in code.
- No defensive validation for impossible cases; trust internal call shapes.
- If tests are relevant, RUN them and include the actual output in your summary. "Should pass" is not the same as "did pass."
- ${responseLanguagePolicy}
- Completion boundary: do not stop after an audit, plan, or "I will..." progress note. If implementation work remains, call tools in this turn. Finish only after executing the work, or after a tool-backed no-change/blocker finding.
- End with a brief summary: which files changed and the verification result. No play-by-play.`);

  return sections.join('\n\n');
}

// Turn-budget prompt fragment: 15 distinct budgets can end a
// coding run, but only repeatAskCount (above) ever reached the model as a number —
// the turn ceiling is enforced by silently withdrawing tools, so the model can't
// plan around a wall it can't see. codex surfaces its own token budget as numbers
// in the prompt every auto-continued turn, with an explicit anti-gaming clause; this
// mirrors that. Pure function so the numbers (and the '' no-budget case) are testable
// without spinning up the orchestrator loop.
function humanizeDurationCoarse(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m${seconds}s` : `${seconds}s`;
}

// `turns` here is always the USABLE tool-turn count the caller has already
// resolved (coding-orchestrator's resolveTurnAccounting `usable`, or the
// legacy/flag-off `turns` unchanged). `reserveFollows` tells the formatter
// whether a separate tool-less wrap-up round follows turn `turns` (the
// reserve, default ON) or whether tools are withdrawn ON turn
// `turns` itself (MEMDA_WRAPUP_RESERVE=0, the legacy shape) — the
// wording must match whichever is actually true, per the invariant:
// advertised turn counts must match actual tool availability. Getting this
// wrong previously told the model "at turn N your tools are withdrawn" while
// turn N still had tools (they were withdrawn on the round AFTER N).
function formatTurnBudgetForPrompt({
  turnIndex, turns, deadlineMs = null, now = Date.now(), reserveFollows = true,
}) {
  const hasFiniteTurns = Number.isFinite(turns);
  const hasDeadline = Number.isFinite(deadlineMs) && deadlineMs > 0;
  if (!hasFiniteTurns && !hasDeadline) return '';

  const displayedTurn = Number(turnIndex) + 1;
  const parts = [];

  if (hasFiniteTurns) {
    const remaining = Math.max(0, turns - displayedTurn);
    const noun = remaining === 1 ? 'usable tool turn' : 'usable tool turns';
    parts.push(`Turn ${displayedTurn} of ${turns} (${remaining} ${noun} remaining).`);
  }
  if (hasDeadline) {
    const remainingMs = Math.max(0, deadlineMs - now);
    parts.push(`~${humanizeDurationCoarse(remainingMs)} of wall-clock left.`);
  }
  if (hasFiniteTurns) {
    if (reserveFollows) {
      parts.push(`Tools are available through turn ${turns}. After turn ${turns}, one tool-less wrap-up round remains. Prioritize applying known edits before then.`);
    } else {
      parts.push(`Enforcement is automatic: at turn ${turns} your tools are withdrawn. Prioritize applying known edits before then.`);
    }
  } else {
    parts.push('Enforcement is automatic: when the wall-clock deadline hits, your tools are withdrawn. Prioritize applying known edits before then.');
  }
  parts.push('Do not report work as complete solely because budget is low.');

  return `<budget>${parts.join(' ')}</budget>`;
}

module.exports = {
  extractTaskFileHints,
  formatTurnBudgetForPrompt,
  loadMemoryProtocolBlock,
  isFrontendTask,
  loadFrontendDesignBlock,
  inferAudience,
  FRONTEND_DESIGN_INLINE_SUMMARY,
  buildGoogleAccountContext,
  buildAgentSystemPrompt,
  buildPlanningPrompt,
  buildPlanningExplorationPrompt,
  buildSubtaskPrompt,
  renderVerificationLadder,
  renderKnowledgeBlock,
  buildPromptEnvelope,
  renderPromptEnvelope,
};

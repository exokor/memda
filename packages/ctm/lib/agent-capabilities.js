'use strict';

// The command-to-agent rule lives in ONE place — the UMD module shared with the client.
const { detectAgentType } = require('../public/js/agent-command');

const CONV_CLI_SURFACES = Object.freeze({
  conv: Object.freeze({ available: true, live: true, source: 'canonical-rows' }),
  cli: Object.freeze({ available: true, source: 'pty' }),
});
const MEMDA_SURFACES = Object.freeze({
  web: Object.freeze({ available: true, interactive: true, source: 'memda-native' }),
  conv: Object.freeze({ available: true, live: true, source: 'canonical-rows' }),
  cli: Object.freeze({ available: false, source: 'pty' }),
});
const CLI_ONLY_SURFACES = Object.freeze({
  conv: Object.freeze({ available: false, live: false, source: 'canonical-rows' }),
  cli: Object.freeze({ available: true, source: 'pty' }),
});
// An ACP agent driven over pipes has no
// terminal UI, so its only surface is the Conversation view backed by canonical rows — the client
// creates no xterm for it (public/js/stream-view.js gates on surfaces.cli.available).
const CONV_ONLY_SURFACES = Object.freeze({
  conv: Object.freeze({ available: true, live: true, source: 'canonical-rows' }),
  cli: Object.freeze({ available: false, source: 'pty' }),
});

// How an agent takes its INITIAL prompt. 'positional' = the CLI's own
// initial-prompt operand (`claude [prompt]`, `codex [PROMPT]`, `gemini query`, `cursor-agent
// [prompt...]`), which is the vendor-supported way to start a session already working.
// 'queue' = the prompt must go through the session's own transport (memda: a real structured
// turn). Null = neither is measured to submit, so a server-started session must refuse instead of
// silently never starting (dsh; opencode).
const LAUNCH_PROMPT_POSITIONAL = 'positional';
const LAUNCH_PROMPT_QUEUE = 'queue';

const AGENT_CAPABILITIES = Object.freeze({
  claude: Object.freeze({
    launchPrompt: LAUNCH_PROMPT_POSITIONAL,
    agentType: 'claude',
    providerId: 'claude-code',
    label: 'Claude Code',
    liveStatus: true,
    stateDetector: true,
    structuredTranscript: true,
    surfaces: CONV_CLI_SURFACES,
    semanticInput: true,
    semanticQueue: true,
    semanticApprovals: true,
    inputFidelity: 'pty', controlFidelity: 'hook',
    messages: Object.freeze({ stream: true, durable: true, branching: false }),
    input: Object.freeze({ send: true, queue: true, interrupt: true, attachments: true }),
    approvals: Object.freeze({ authoritative: true, resolve: true }),
    work: Object.freeze({ phase: true, tasks: true, subagents: true }),
    controls: Object.freeze({ model: false, cwd: false, sandbox: false }),
    artifacts: Object.freeze({ files: true, diffs: true, tests: true }),
    steer: 'queue-interrupt', rewind: false, branch: false,
    modelControl: false, branching: false, export: true,
    promptNavigation: 'transcript',
    // The continuous reader can
    // only serve a provider whose history CTM owns as a transcript -- the exact set server.js's
    // _transcriptHistoryProvider (:39540) can answer (claude, codex). Every other provider has no
    // reader source, so its wheel-up must forward to the app instead of opening a reader that exits
    // at once (opencode incident). Flips to 'transcript' only in the same commit that
    // teaches _transcriptHistoryProvider to return that provider.
    historyReader: 'transcript',
    review: true,
    resume: true,
    resumeSpec: (id) => ({ cmd: 'claude', args: ['--resume', id] }),
    titleSpec: { kind: 'agentSdk', readsUserName: true, readsAiTitle: true, launchArgs: (name) => ['-n', name] },
  }),
  codex: Object.freeze({
    launchPrompt: LAUNCH_PROMPT_POSITIONAL,
    agentType: 'codex',
    providerId: 'codex',
    label: 'Codex',
    liveStatus: true,
    stateDetector: true,
    structuredTranscript: true,
    surfaces: CONV_CLI_SURFACES,
    semanticInput: true,
    semanticQueue: true,
    semanticApprovals: true,
    inputFidelity: 'pty', controlFidelity: 'runtime',
    messages: Object.freeze({ stream: true, durable: true, branching: false }),
    input: Object.freeze({ send: true, queue: true, interrupt: true, attachments: true }),
    approvals: Object.freeze({ authoritative: true, resolve: true }),
    work: Object.freeze({ phase: true, tasks: true, subagents: true }),
    controls: Object.freeze({ model: false, cwd: false, sandbox: false }),
    artifacts: Object.freeze({ files: true, diffs: true, tests: true }),
    steer: 'queue-interrupt', rewind: false, branch: false,
    modelControl: false, branching: false, export: true,
    promptNavigation: 'transcript',
    // Codex rollout lanes are a real reader source (_transcriptHistoryProvider, server.js:39540).
    historyReader: 'transcript',
    review: true,
    resume: true,
    resumeSpec: (id) => ({ cmd: 'codex', args: ['resume', id] }),
    titleSpec: { kind: 'appServerJsonRpc', readsUserName: true, readsAiTitle: false },
  }),
  gemini: Object.freeze({
    launchPrompt: LAUNCH_PROMPT_POSITIONAL,
    agentType: 'gemini',
    providerId: 'gemini',
    label: 'Gemini',
    liveStatus: true,
    stateDetector: true,
    structuredTranscript: false,
    surfaces: CLI_ONLY_SURFACES,
    semanticInput: true,
    semanticQueue: true,
    semanticApprovals: false,
    steer: false, rewind: false, branch: false, modelControl: false,
    promptNavigation: 'terminal',
    // No CTM transcript / rollout rows for gemini -- the continuous reader has no source here.
    historyReader: 'none',
    review: false,
    resume: true,
    // Resumes by provider session id, not a CTM-owned JSONL transcript, so restart-restore must
    // not require a transcript row (see resumesWithoutTranscript / session-restore.js).
    resumesWithoutTranscript: true,
    resumeSpec: (id) => ({ cmd: 'gemini', args: ['--session', id] }),
    titleSpec: null,
  }),
  // DeepSeek Harness is driven over the Agent Client Protocol on pipes
  // (lib/acp/*, a later change), never through node-pty, so it declares conv-only surfaces and ACP
  // input/control fidelity. dsh resumes through ACP `session/resume` on attach using the stored ACP
  // session id, and CTM's own transcript IS required (resumesWithoutTranscript:false — the session
  // cannot be restored from the provider alone). resumeSpec is null because there is no CLI argv
  // resume form. It only registers the id; no session can be created yet.
  dsh: Object.freeze({
    // An ACP session has no ptyProcess, so no launch operand exists and
    // the queue lane's sendFn answers `session_not_live` forever -- a server-started dsh session
    // would never start. Declared null so callers refuse instead.
    launchPrompt: null,
    agentType: 'dsh',
    providerId: 'dsh',
    label: 'DeepSeek Harness',
    liveStatus: true,
    stateDetector: false,
    structuredTranscript: true,
    surfaces: CONV_ONLY_SURFACES,
    semanticInput: true,
    semanticQueue: false,
    semanticApprovals: true,
    inputFidelity: 'acp', controlFidelity: 'acp',
    messages: Object.freeze({ stream: true, durable: true, branching: false }),
    input: Object.freeze({ send: true, queue: false, interrupt: true, attachments: false }),
    approvals: Object.freeze({ authoritative: true, resolve: true }),
    work: Object.freeze({ phase: true, tasks: false, subagents: false }),
    controls: Object.freeze({ model: false, cwd: false, sandbox: false }),
    artifacts: Object.freeze({ files: true, diffs: false, tests: false }),
    steer: 'queue-interrupt', rewind: false, branch: false,
    modelControl: false, branching: false, export: true,
    promptNavigation: 'transcript',
    historyReader: 'none',
    review: false,
    resume: true,
    resumeSpec: () => null,
    resumesWithoutTranscript: false,
    titleSpec: null,
  }),
  opencode: Object.freeze({
    // `opencode --prompt` exists, but whether the TUI submits it is
    // UNMEASURED, so it is not claimed here. Flips to `{ flag: '--prompt' }` only with a recorded
    // PTY transcript.
    launchPrompt: null,
    agentType: 'opencode',
    providerId: 'opencode',
    label: 'OpenCode',
    liveStatus: true,
    stateDetector: true,
    // OpenCode conversation logs are imported into session_message_rows, so it
    // gets the Terminal/Conversation switch + review affordances at Claude/Codex parity.
    structuredTranscript: true,
    surfaces: CONV_CLI_SURFACES,
    semanticInput: true,
    semanticQueue: true,
    semanticApprovals: false,
    inputFidelity: 'pty', controlFidelity: 'runtime',
    messages: Object.freeze({ stream: true, durable: true, branching: false }),
    input: Object.freeze({ send: true, queue: true, interrupt: true, attachments: true }),
    approvals: Object.freeze({ authoritative: false, resolve: false }),
    work: Object.freeze({ phase: true, tasks: true, subagents: false }),
    controls: Object.freeze({ model: false, cwd: false, sandbox: false }),
    artifacts: Object.freeze({ files: true, diffs: true, tests: true }),
    steer: 'queue-interrupt', rewind: false, branch: false,
    modelControl: false, branching: false, export: true,
    promptNavigation: 'transcript',
    // OpenCode rows land in session_message_rows (commitProviderSnapshot), never in the
    // transcript_files/transcript_events the reader reads -- no reader source, so wheel-up forwards.
    historyReader: 'none',
    review: true,
    resume: true,
    // OpenCode keeps history in its own SQLite db (no CTM JSONL transcript, file_size 0), and its
    // TUI replays that history on resume — so restart-restore must not require a transcript row.
    resumesWithoutTranscript: true,
    // OpenCode replays prior history on resume by default (we never pass
    // --no-replay). Target the precise session when we captured its id
    // (ses_…, pinned into agent_sessions by the conversation importer);
    // otherwise continue the last session in the cwd rather than starting fresh.
    resumeSpec: (id) => (id && /^ses_/.test(String(id)))
      ? { cmd: 'opencode', args: ['--session', String(id)] }
      : { cmd: 'opencode', args: ['--continue'] },
    titleSpec: null,
  }),
  memda: Object.freeze({
    // The queue lane delivers a real structured turn for a memda session, so it does submit.
    launchPrompt: LAUNCH_PROMPT_QUEUE,
    agentType: 'memda',
    providerId: 'memda',
    label: 'Memda',
    liveStatus: true,
    stateDetector: false,
    structuredTranscript: true,
    surfaces: MEMDA_SURFACES,
    semanticInput: true,
    semanticQueue: true,
    semanticApprovals: true,
    inputFidelity: 'native', controlFidelity: 'native',
    messages: Object.freeze({ stream: true, durable: true, branching: true }),
    input: Object.freeze({ send: true, queue: true, interrupt: true, attachments: true }),
    approvals: Object.freeze({ authoritative: true, resolve: true }),
    work: Object.freeze({ phase: true, tasks: true, subagents: true }),
    controls: Object.freeze({ model: true, cwd: true, sandbox: true }),
    artifacts: Object.freeze({ files: true, diffs: true, tests: true }),
    steer: true, rewind: true, branch: true,
    modelControl: true, branching: true, export: true,
    promptNavigation: 'chat',
    // The reader serves terminal providers; Memda's native surface is not one.
    historyReader: 'none',
    review: true,
    resume: false,
    resumeSpec: () => null,
    titleSpec: null,
  }),
  cursor: Object.freeze({
    // `cursor-agent [options] [command] [prompt...]`.
    launchPrompt: LAUNCH_PROMPT_POSITIONAL,
    agentType: 'cursor',
    providerId: 'cursor',
    label: 'Cursor',
    liveStatus: true,
    stateDetector: true,
    structuredTranscript: false,
    surfaces: CLI_ONLY_SURFACES,
    semanticInput: true,
    semanticQueue: true,
    semanticApprovals: false,
    steer: false, rewind: false, branch: false, modelControl: false,
    promptNavigation: 'terminal',
    // Cursor chats are cloud-backed with no local transcript -- no reader source.
    historyReader: 'none',
    review: false,
    resume: true,
    // Cursor chats are cloud-backed: there's no local transcript (JSONL/SQLite)
    // under ~/.cursor or ~/.local/share/cursor-agent that CTM can tail, so we
    // never capture a concrete chatId. Targeted resume would need Cursor's
    // cloud API. Fall back to `cursor-agent --resume` with no id, which opens
    // Cursor's own session picker — the working resume path today.
    resumeSpec: (id) => ({ cmd: 'cursor-agent', args: id ? ['--resume', id] : ['--resume'] }),
    titleSpec: null,
  }),
  shell: Object.freeze({
    // A plain shell has no agent to hand a prompt to.
    launchPrompt: null,
    agentType: 'shell',
    providerId: 'shell',
    label: 'Shell',
    liveStatus: false,
    stateDetector: false,
    structuredTranscript: false,
    surfaces: CLI_ONLY_SURFACES,
    semanticInput: false,
    semanticQueue: false,
    semanticApprovals: false,
    steer: false, rewind: false, branch: false, modelControl: false,
    promptNavigation: 'terminal',
    // A plain shell has no CTM transcript -- the reader has no source, so its wheel-up forwards.
    historyReader: 'none',
    // Review IS available for a shell, but
    // its history surface is the TERMINAL, not a conversation. Every new shell branch must gate on
    // `historySurface === 'terminal'`, never on `review` alone — `review:true` also feeds the
    // Code Review (file diff) affordance, which needs no transcript and behaves as for any cwd.
    review: true,
    historySurface: 'terminal',
    // Resume reopens a FRESH shell in the stored cwd on the owning machine under the same CTM id
    // (tmux-resurrect / Zellij semantics: restore the cwd and the command, never the process). The
    // empty `cmd` is deliberate: the create omits it so the OWNER's serverConfig.SHELL runs, not the
    // hub's (prepared.js:252,288). Server-side consumers that need a real CLI argv gate on
    // `resumeSpec.cmd` (34-api-resume.js:293 refuses a spec without one), so a shell never reaches
    // them; the client twin lives in public/js/terminal/runtime-21.js.
    resume: true,
    resumeSpec: () => ({ cmd: undefined, args: [] }),
    titleSpec: null,
  }),
});

function normalizeAgentType(value) {
  if (!value) return null;
  const s = String(value).toLowerCase().replace(/_/g, '-');
  if (AGENT_CAPABILITIES[s]) return s;
  if (s === 'claude-code') return 'claude';
  if (s === 'gemini-cli') return 'gemini';
  // The `_`→`-` rewrite above already turns 'deepseek_harness' into this form.
  if (s === 'deepseek-harness') return 'dsh';
  if (s === 'opencode-cli' || s === 'open-code') return 'opencode';
  if (s === 'cursor-agent' || s === 'cursor-cli') return 'cursor';
  return detectAgentType(s);
}

function getAgentCapabilities(value) {
  const type = normalizeAgentType(value) || 'shell';
  return AGENT_CAPABILITIES[type] || AGENT_CAPABILITIES.shell;
}

// The PER-SESSION form of the
// capability record. The static `dsh` row above stays `input.attachments: false` — what a dsh session
// can actually accept is the LIVE child's own `initialize` answer
// (`agentCapabilities.promptCapabilities.image`, lib/acp/dsh-session-runtime.js), which is false for a
// bridge that does not advertise image prompts. `imageInput:true` is therefore the ONLY way a dsh
// session advertises attachments, and every other agent type is returned unchanged.
function getSessionAgentCapabilities(value, { imageInput = false } = {}) {
  const type = normalizeAgentType(value) || 'shell';
  const caps = AGENT_CAPABILITIES[type] || AGENT_CAPABILITIES.shell;
  if (type !== 'dsh') return caps;
  return { ...caps, input: Object.freeze({ ...(caps.input || {}), attachments: imageInput === true }) };
}

function getAgentSurfaceIds(value) {
  const surfaces = getAgentCapabilities(value).surfaces || CLI_ONLY_SURFACES;
  return ['cli', 'web', 'conv'].filter((surface) => surfaces[surface]?.available === true);
}

function canResumeAgent(value) {
  return !!getAgentCapabilities(value).resume;
}

// True for providers that resume from a provider-owned session id (and replay their own history)
// rather than from a CTM JSONL transcript — so restart-restore must NOT gate them on a transcript row.
function resumesWithoutTranscript(value) {
  return !!getAgentCapabilities(value).resumesWithoutTranscript;
}

function getResumeSpec(agentType, resumeId) {
  if (!resumeId) return null;
  const caps = getAgentCapabilities(agentType);
  if (!caps.resume || typeof caps.resumeSpec !== 'function') return null;
  return caps.resumeSpec(resumeId);
}

// TitleSpec | null. Unknown agentType normalizes to 'shell' via getAgentCapabilities,
// whose titleSpec is null — so an unknown agentType also returns null.
function getTitleSpec(agentType) {
  const caps = getAgentCapabilities(agentType);
  return caps.titleSpec || null;
}

// (API): the ONE place that knows how to turn (agentType, prompt) into
// launch argv. `launchPromptMode` is the read-only query; `launchPromptArgv` is the argv builder for
// the only mode that has an argv form.
function launchPromptMode(agentType) {
  const mode = getAgentCapabilities(agentType).launchPrompt;
  return mode === LAUNCH_PROMPT_POSITIONAL || mode === LAUNCH_PROMPT_QUEUE ? mode : null;
}

function typedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// A prompt is only safe as a positional operand when it cannot be read as a flag or as a
// subcommand. Never insert `--`: lib/create/resolve-launch-params.js:327 declines its approval-hook
// injection for an argv whose terminator is not last, so a `--` here would silently drop the hook.
function launchPromptArgv(agentType, prompt) {
  const type = normalizeAgentType(agentType) || String(agentType == null ? '' : agentType).toLowerCase() || 'unknown';
  if (launchPromptMode(agentType) !== LAUNCH_PROMPT_POSITIONAL) {
    throw typedError('launch_prompt_unsupported', `${type} does not take its prompt as a launch argument`);
  }
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw typedError('prompt_not_argv_safe', 'a launch prompt must be a non-empty string');
  }
  if (prompt[0] === '-') {
    throw typedError('prompt_not_argv_safe', 'a launch prompt must not start with "-" (it would parse as an option)');
  }
  if (!/\s/.test(prompt.trim())) {
    throw typedError('prompt_not_argv_safe', 'a launch prompt must be more than one bare word (it could match a subcommand)');
  }
  return [prompt];
}

module.exports = {
  AGENT_CAPABILITIES,
  detectAgentType,
  normalizeAgentType,
  getAgentCapabilities,
  getSessionAgentCapabilities,
  getAgentSurfaceIds,
  canResumeAgent,
  resumesWithoutTranscript,
  getResumeSpec,
  getTitleSpec,
  launchPromptMode,
  launchPromptArgv,
};

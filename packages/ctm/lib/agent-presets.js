// Per-agent telemetry + hook configuration for CTM.
// Single source of truth for:
//   - which env vars enable OTLP export (set on pty.spawn)
//   - which hooks need to be installed in which config files
//   - agent detection (command matching)
// Agent presets, adapted for CTM and the CTM_PORT env var.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { agentTypeFromCommandWord } = require('../public/js/agent-command');
const { PRIMARY_STATE_ENV } = require('@memda/shared/primary-state-env');
const { shieldHome } = require('@memda/shared/live-data-guard');

/**
 * @typedef {Object} AgentPreset
 * @property {string}  presetId      - stable identifier ('claude-code', 'codex', 'gemini-cli')
 * @property {string}  name          - display name for UI
 * @property {RegExp}  commandRegex  - matches the cmd string used by detectAgentType
 * @property {Object}  [telemetryEnv] - env vars to set when spawning this agent. Values may
 *                                      contain "{{port}}" which will be replaced at spawn
 *                                      time with the CTM HTTP port.
 * @property {string}  [configPath]  - path to the agent's user config file (for hook install/status context)
 * @property {'json' | 'toml'} [configFormat] - format of the config file (informs the patcher)
 * @property {'hooks' | 'terminal'} [liveStatusMode] - how CTM gets live status for this runtime
 * @property {Array<{ kind: string, matcher: string|null, bin: string, route: string, asyncRewake?: boolean, timeoutS?: number }>} [hooks]
 *   Hooks to install into the agent's config.
 *     kind        — agent-specific event name ("Stop", "SessionStart", etc.)
 *     matcher     — optional tool matcher (Claude Code only, e.g. ".*" for all tools)
 *     bin         — which CTM hook script to call ("claude-hook", "gemini-hook", "codex-notify")
 *     route       — the path suffix the hook POSTs to ("/hook/claude/stop" etc.)
 *     asyncRewake — Claude Code only: run the hook in the background and wake the session on exit 2
 *     timeoutS    — Claude Code only: the hook's own timeout in seconds (default 30)
 */

// The before-edit seam's route and its retired predecessor's route, one name each. The
// preset row below and the installer's loud-on-removal detection
// (lib/agent-hooks-installer/parts/01-functions.js) read the same pair, so a rename cannot leave the
// detector looking for a route nothing writes.
const PLUGIN_PRE_TOOL_USE_ROUTE = 'plugin-pre-tool-use';
const RETIRED_REPO_SCOPE_ROUTE = 'repo-scope';
// The one next_step every before-edit-guard warning carries: the box must install a plugin that
// declares memda.hooks.preToolUse and re-run the hook install.
const BEFORE_EDIT_GUARD_NEXT_STEP = 'install a plugin that declares memda.hooks.preToolUse, then re-run the hook install';

/** @type {Record<string, AgentPreset>} */
const PRESETS = {
  'claude-code': {
    presetId: 'claude-code',
    name: 'Claude Code',
    commandRegex: /(^|\/)claude(\s|$)/,
    // CTM's state signal for Claude comes primarily from hooks; the OTEL log
    // records are useful for session-ID capture (via session.id attribute).
    telemetryEnv: {
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:{{port}}',
      OTEL_LOGS_EXPORT_INTERVAL: '2000',
    },
    configPath: '~/.claude/settings.json',
    configFormat: 'json',
    liveStatusMode: 'hooks',
    hooks: [
      { kind: 'SessionStart',     matcher: null, bin: 'claude-hook', route: 'start' },
      { kind: 'UserPromptSubmit', matcher: null, bin: 'claude-hook', route: 'start' },
      { kind: 'Stop',             matcher: null, bin: 'claude-hook', route: 'stop'  },
      // Claude fires StopFailure (not Stop) when a turn ends on an API error; same route, so the
      // turn still closes on the hook instead of waiting on the transcript or the stall bound.
      { kind: 'StopFailure',      matcher: null, bin: 'claude-hook', route: 'stop'  },
      // Notification is typed at the source: two entries, two routes.
      { kind: 'Notification',     matcher: 'permission_prompt|agent_needs_input|elicitation_dialog', bin: 'claude-hook', route: 'waiting' },
      { kind: 'Notification',     matcher: 'idle_prompt', bin: 'claude-hook', route: 'idle' },
      // The
      // documented Claude Code quota notices. `quota_auto_resume_fired` is the one that means the CLI
      // continued on its own after a usage-limit wait (adapter.selfContinueFromHook), which is how the
      // core learns the session RECOVERED instead of typing into it; the `_stale` / `_disabled`
      // variants say the wait did not complete, so the core keeps the episode. A NEW `quota` route is
      // used rather than folding them into an existing one: `waiting`/`idle`/`stop` all carry other
      // meanings (a turn-close, a needs-input card) and routing these through them would close a turn
      // that is actually waiting. lib/api/ingress.js hands this route to the usage-limit service.
      { kind: 'Notification',     matcher: 'quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled', bin: 'claude-hook', route: 'quota' },
      { kind: 'PreToolUse',       matcher: '.*', bin: 'claude-hook', route: 'menu'  },
      // The GENERIC before-edit seam, as a SECOND PreToolUse
      // row. It rides the `claude-hook` route shape (not a direct bin) because CTM's Claude installer
      // recognises its own rows only by the claude-hook.js command; a route keeps it idempotent across
      // boots. The row is emitted by resolveHookRows() ONLY while a configured plugin declares a
      // before-edit contribution, and its matcher is the union of those contributions' matchers; with
      // none the row is dropped (and an owned stale `repo-scope` row is removed). The dispatcher
      // (bin/plugin-hook.js) answers locally and makes no request to CTM.
      { kind: 'PreToolUse',       matcher: null, bin: 'claude-hook', route: PLUGIN_PRE_TOOL_USE_ROUTE, when: 'plugin-pre-tool-use-contributions' },
      // Selection evidence is emitted only after a tool ran; PreToolUse remains
      // status/approval plumbing and must never choose a workspace.
      { kind: 'PostToolUse',      matcher: '.*', bin: 'claude-hook', route: 'PostToolUse' },
      // A landing
      // submit may not merge for hours, by which point the submitting session has ended its turn.
      // This row runs claude-hook.js in the background (`asyncRewake`) with a 12 h timeout and wakes
      // the session with the outcome when the job reaches a terminal state; the hook itself makes no
      // HTTP request, so it survives a CTM restart.
      { kind: 'PostToolUse',      matcher: 'mcp__memda__memda_landing_submit|Bash', bin: 'claude-hook', route: 'landing-watch', asyncRewake: true, timeoutS: 43200 },
      // A commit gate
      // started as a background Bash call can run ~90 minutes collecting its full failure set, and
      // Claude Code only wakes the session when the process exits. This row runs the gate-watch
      // consumer in the background and wakes the session on the first terminal FAIL (exit 2). The
      // 7200 s timeout is the documented Claude Code background maximum; the watcher's own budget
      // sits 60 s under it.
      { kind: 'PostToolUse',      matcher: 'Bash', bin: 'claude-hook', route: 'gate-watch', asyncRewake: true, timeoutS: 7200 },
      // A program
      // fact delivered by the drain was a PTY paste plus Enter, which in a Claude session IS a user
      // prompt (a `❯` band in the Term tab, a `user` turn in the transcript), which is why a program
      // message must never show up as a typed user message. This row runs lib/session-inbox-watch.js in the
      // background on every tool call (`.*`), one watcher per CTM session by a pid+deadline lock; the
      // watcher prints the inbox record's text to stderr and exits 2, so Claude Code wakes an idle
      // session with a system notice instead of typed text. The drain writes to the inbox only while
      // that lock is live and types into the PTY otherwise (lib/program/events-wiring.js#createLocalSubmit),
      // and a lock older than its deadline reads as not live, so a dead watcher costs the inbox path and
      // never the fact. Like the other three watcher rows it makes no HTTP request, so it survives a CTM
      // restart. The 43 200 s timeout matches them; the watcher's own deadline sits 60 s under it.
      { kind: 'PostToolUse',      matcher: '.*', bin: 'claude-hook', route: 'inbox-watch', asyncRewake: true, timeoutS: 43200 },
      // The inbox watcher must ALSO re-arm at TURN END and SESSION START, not only on a tool
      // call — a session that ends its turn with an unread inbox record (or one that just started) would
      // otherwise never wake. Claude Code's hooks doc: "an asyncRewake hook that exits with code 2 wakes
      // Claude immediately even when the session is idle", so these two rows run the SAME
      // lib/session-inbox-watch.js consumer in the background with a null matcher. The pid+deadline lock
      // keeps one watcher per CTM session, so the extra rows cost nothing while a watcher is already live,
      // and a lock older than its deadline reads as not live (lib/program/events-wiring.js#createLocalSubmit).
      { kind: 'Stop',             matcher: null, bin: 'claude-hook', route: 'inbox-watch', asyncRewake: true, timeoutS: 43200 },
      { kind: 'SessionStart',     matcher: null, bin: 'claude-hook', route: 'inbox-watch', asyncRewake: true, timeoutS: 43200 },
      // A `lint-watch`
      // PostToolUse row here (Edit|Write|MultiEdit|NotebookEdit, asyncRewake) and the row was WITHDRAWN
      // before any restart activated it. One edited ctm lib file selects dozens of chain entries and
      // takes on the order of 100 s under load, while agents edit a median of a few seconds
      // apart, which is far too heavy per edit. lib/lint-watch.js and the claude-hook `lint-watch` route
      // stay, inert without this row. Re-adding it needs a per-edit cost at or below ~10 s at p90 under
      // load (store hits or a narrower selection), proved by a measurement first.
      // A Claude lead must never park in `memda_worker_wait` — it ends its turn after delegating, and
      // this row's asyncRewake watcher wakes it exactly once per finished worker. The watcher
      // is armed by PostToolUse on the two tools that create or continue a worker (`memda_delegate_implementation`
      // and `memda_resume_worker`), as a sibling of the landing-watch row. It reads the worker's
      // terminal sentinel file directly (no HTTP), so it survives a CTM restart; after 12 h it exits
      // 0 and re-arms on the lead's next tool call.
      { kind: 'PostToolUse',      matcher: 'mcp__memda__memda_delegate_implementation|mcp__memda__memda_resume_worker', bin: 'claude-hook', route: 'worker-watch', asyncRewake: true, timeoutS: 43200 },
      { kind: 'PostToolUseFailure', matcher: '.*', bin: 'claude-hook', route: 'PostToolUseFailure' },
      { kind: 'CwdChanged',       matcher: null, bin: 'claude-hook', route: 'CwdChanged' },
      { kind: 'PostModelSwitch',  matcher: null, bin: 'claude-hook', route: 'model' },
    ],
  },
  'codex': {
    presetId: 'codex',
    name: 'Codex',
    commandRegex: /(^|\/)codex(\s|$)/,
    // Codex drives state primarily from its OTEL log records + a "notify" hook
    // fired when the turn is complete.
    telemetryEnv: {
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:{{port}}',
      OTEL_LOGS_EXPORT_INTERVAL: '2000',
    },
    configPath: '~/.codex/config.toml',
    configFormat: 'toml',
    liveStatusMode: 'hooks',
    hooks: [
      // [notify] block handler; patcher writes this differently than Claude's hooks.
      { kind: 'notify', matcher: null, bin: 'codex-notify', route: 'stop' },
    ],
  },
  'gemini-cli': {
    presetId: 'gemini-cli',
    name: 'Gemini CLI',
    commandRegex: /(^|\/)gemini(\s|$)/,
    // Gemini drops OTEL_RESOURCE_ATTRIBUTES so we can't correlate via env;
    // instead the hook scripts propagate the session id through the environment themselves.
    // No OTEL env — state flows through hooks only.
    configPath: '~/.gemini/settings.json',
    configFormat: 'json',
    liveStatusMode: 'hooks',
    hooks: [
      { kind: 'BeforeAgent', matcher: null, bin: 'gemini-hook', route: 'start' },
      { kind: 'AfterAgent',  matcher: null, bin: 'gemini-hook', route: 'stop'  },
      { kind: 'SessionEnd',  matcher: null, bin: 'gemini-hook', route: 'stop'  },
      { kind: 'BeforeTool',  matcher: null, bin: 'gemini-hook', route: 'menu'  },
    ],
  },
  'opencode': {
    presetId: 'opencode',
    name: 'OpenCode',
    commandRegex: /(^|\/)opencode(\s|$)/,
    // OpenCode has no settings hook table; live status comes from a CTM-owned plugin file that
    // posts session events to /hook/opencode/<route>. The installer owns that file, never opencode.json.
    configPath: '~/.config/opencode/plugins/ctm-status.js',
    configFormat: 'plugin',
    liveStatusMode: 'hooks',
    hooks: [
      { kind: 'session.status',      matcher: null, bin: 'opencode-plugin', route: 'start'   },
      { kind: 'session.idle',        matcher: null, bin: 'opencode-plugin', route: 'stop'    },
      { kind: 'permission.asked',    matcher: null, bin: 'opencode-plugin', route: 'waiting' },
      { kind: 'permission.replied',  matcher: null, bin: 'opencode-plugin', route: 'resumed' },
      { kind: 'tool.execute.before', matcher: null, bin: 'opencode-plugin', route: 'menu'    },
      { kind: 'session.created',     matcher: null, bin: 'opencode-plugin', route: 'session' },
    ],
  },
  'cursor': {
    presetId: 'cursor',
    name: 'Cursor',
    commandRegex: /(^|\/)cursor-agent(\s|$)/,
    // Cursor Agent CLI reads ~/.cursor/hooks.json (command hooks). A live probe of the interactive CLI
    // (tests/fixtures/cursor-hook-probe) showed these events fire and the hook inherits CTM_SESSION_ID:
    // sessionStart, beforeSubmitPrompt, stop, sessionEnd, postToolUse. The pre-tool events are left out:
    // an observer needs none of them, and stop fires once per turn so afterAgentResponse is not needed.
    configPath: '~/.cursor/hooks.json',
    configFormat: 'json',
    liveStatusMode: 'hooks',
    hooks: [
      { kind: 'sessionStart',       matcher: null, bin: 'cursor-hook', route: 'session' },
      { kind: 'beforeSubmitPrompt', matcher: null, bin: 'cursor-hook', route: 'start'   },
      { kind: 'stop',               matcher: null, bin: 'cursor-hook', route: 'stop'    },
      { kind: 'sessionEnd',         matcher: null, bin: 'cursor-hook', route: 'stop'    },
      { kind: 'postToolUse',        matcher: null, bin: 'cursor-hook', route: 'menu'    },
    ],
  },
};

// The detector's agent type maps to a preset id; the loop below stays the fallback.
const PRESET_BY_AGENT = { claude: 'claude-code', codex: 'codex', gemini: 'gemini-cli', opencode: 'opencode', cursor: 'cursor' };

/** Detect which preset applies to a given spawn command (same contract as server.js's detectAgentType). */
function detectPresetId(cmd) {
  if (!cmd) return null;
  const s = String(cmd);
  const byWord = PRESET_BY_AGENT[agentTypeFromCommandWord(s)];
  if (byWord && PRESETS[byWord]) return byWord;
  for (const [id, p] of Object.entries(PRESETS)) {
    if (p.commandRegex.test(s) || s.includes(p.presetId === 'claude-code' ? 'claude' : p.presetId === 'gemini-cli' ? 'gemini' : p.presetId)) {
      return id;
    }
  }
  return null;
}

function getPreset(presetId) {
  return PRESETS[presetId] || null;
}

/**
 * Expand a preset's rows for install. A row tagged
 * `when: 'plugin-pre-tool-use-contributions'` is emitted ONLY while at least one configured plugin
 * declares a valid before-edit contribution, and its matcher becomes the union (deduped, in config
 * order) of those contributions' matchers; with none the row is dropped, so core alone installs no
 * PreToolUse row of its own. `contributions` is injectable for tests; absent it, the plugin host is
 * read (a layout with no host contributes nothing).
 */
function resolveHookRows(hooks, { contributions } = {}) {
  let list = contributions;
  if (list === undefined) {
    try { list = require('@memda/shared/plugin-host').listHookContributions(); }
    catch { list = []; /* expected: an install with no plugin host contributes no row */ }
  }
  const rows = [];
  for (const h of hooks) {
    if (h.when !== 'plugin-pre-tool-use-contributions') { rows.push(h); continue; }
    if (!Array.isArray(list) || list.length === 0) continue;
    const matchers = [...new Set(list.map((c) => c && c.matcher).filter((m) => typeof m === 'string' && m))];
    if (!matchers.length) continue;
    rows.push({ kind: h.kind, matcher: matchers.join('|'), bin: h.bin, route: h.route });
  }
  return rows;
}

const INHERITED_AGENT_ENV_KEYS = [
  'CTM_SESSION_ID',
  'CCMANAGER_SESSION_ID',
  'CLIDECK_SESSION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_ENABLE_TELEMETRY',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'CODEX_TURN_ID',
  'CODEX_CI',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'GEMINI_SESSION_ID',
  // Primary-only launchd wiring: a session shell that inherits it and runs a CTM server (any
  // `node --test` that boots one) would arm the launchctl recovery script against the live job.
  'CTM_MANAGED_BY_LAUNCHD',
  'CTM_LAUNCHD_LABEL',
  // The installer's instance discriminator belongs to the daemon alone (gws-paths reads it from the daemon env).
  // A session child must not inherit it: a nested CTM/Memda a session starts would otherwise adopt this
  // install's wrapper dir and state. The install's <root>/bin still reaches the child PATH, because
  // prependMemdaBinToSessionPath resolves it from the daemon's env before this strip runs.
  'MEMDA_INSTALL_ROOT',
  'CTM_WORKER_AGENT',
  // Parent Claude Code session markers: an inherited CLAUDE_CODE_CHILD_SESSION makes the spawned
  // claude print "Transcript saving is off" and write no ~/.claude/projects/**/<id>.jsonl.
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PID',
  'CLAUDE_CODE_SESSION_ATTENDED',
];

// The env
// names a delegated worker's env must NOT hold. These are every alias the CTM runtime goal API
// accepts as its bearer (lib/runtime-goal-api.js's resolveRuntimeGoalToken reads
// CTM_TOKEN || MEMDA_CTM_TOKEN || CTM_API_TOKEN) plus MEMDA_API_TOKEN -- included because it
// is the runtime token's FALLBACK (server.js:5872 passes it as resolveRuntimeGoalToken's
// fallback and server.js:5868 exports it into process.env), so its holder authenticates to the
// runtime API exactly as MEMDA_CTM_TOKEN's holder does. A worker returns its result to its
// lead, it never drives CTM; interactive sessions (explicitWorkerAgent undefined) keep all four.
const WORKER_STRIPPED_TOKEN_KEYS = Object.freeze(['MEMDA_CTM_TOKEN', 'MEMDA_API_TOKEN', 'CTM_TOKEN', 'CTM_API_TOKEN']);

// The same worker branch also
// must not hold a CTM API ADDRESS. A delegated worker's script that loaded Memda's CTM
// client with no base URL fell back through resolveApiBaseUrl (memda/memory/ctm-context-client.js:12-17)
// to the inherited CTM_PORT=3456 and reached the hub. These three names are every alias that
// resolver reads, so a worker keeps none of them and carries the resolver's existing
// `MEMDA_CTM_API='0'` switch instead: with no explicit URL it resolves '' and calls throw
// ctm_api_unavailable. buildTelemetryEnv still sets CTM_PORT (the shared session env; interactive
// hooks read it, a default worker runs none); the address is what must not travel. Least privilege
// by inheritance: the orchestrator's addressability is not a worker capability. Interactive
// sessions keep all of it.
const WORKER_STRIPPED_CTM_API_KEYS = Object.freeze(['CTM_SESSION_MEMORY_API_BASE_URL', 'CTM_API_BASE_URL', 'CTM_BASE_URL']);

// A delegated
// worker has an UNSANDBOXED shell with network and never needs a provider API key of its own. It does
// NOT authenticate to a provider directly: a routed worker reaches its model through CTM's loopback
// proxy, carrying ANTHROPIC_AUTH_TOKEN (the minted ctmw_ token, Claude/dsh) or CTM_WORKER_TOKEN
// (Codex's `model_providers.ctm-worker.env_key`) -- both deliberately KEPT. Those credentials arrive in
// msg.env, which the create path merges BEFORE this strip (resolve-launch-params.js builds
// `{...process.env,..._projectEnv,...msg.env }` first), so they survive only because they match
// neither this list nor the suffix; no worker launch env carries a *_API_KEY (resolve-launch-params.js
// :797-799/896-897/1063-1064, dsh-session.js:485). A project .ctm.json env *_API_KEY is stripped too.
// So every provider key a worker would inherit is a live exposure with no launch-time consumer: this list names
// the ones CTM routinely holds, and the /_API_KEY$/ sweep below catches every other sibling
// (ANTHROPIC_API_KEY, GEMINI_API_KEY, VLLM_API_KEY,...). CTM_SYNC_PEER_TOKEN rides along because the
// worker never speaks to a sync peer. Interactive sessions (explicitWorkerAgent undefined) keep all of it.
const WORKER_STRIPPED_SECRET_KEYS = Object.freeze([
  'DEEPSEEK_API_KEY',
  'GOOGLE_API_KEY',
  'MOONSHOT_API_KEY',
  'OPENAI_API_KEY',
  'CTM_SYNC_PEER_TOKEN',
]);
// The shape half of the strip: any provider key CTM inherited, named or not.
const WORKER_SECRET_SUFFIX_RE = /_API_KEY$/;

// A delegated worker whose
// CLI is `dsh` (an ACP child, not a PTY), a worker like any other -- it
// returns a report to its lead and never drives CTM -- so it inherits the same strip. Its launch env
// carries the mark (`CTM_WORKER_AGENT: 'dsh'`, resolve-launch-params.js), and the dsh create path
// builds the child env from the create request's own resolved launch env
// (server.js `buildLaunchEnv` -> lib/session-create/dsh-session.js), which IS this object, so the
// strip is reached without a server.js change.
const WORKER_AGENT_TYPES = Object.freeze(['claude', 'codex', 'dsh']);

// The installed
// preload every Node process an agent starts must load. Copies packages/shared/live-data-shield.cjs
// (+ its guard) into this directory on the primary; the path is derived from the user's home, never
// from an environment variable, and existence is checked before it is referenced. The home is
// shieldHome(): the same one live-data-boot.js installs under, so install and `--require` agree.
function liveDataShieldPath({ homeDir = shieldHome() } = {}) {
  return path.join(homeDir, '.memda', 'bin', 'live-data-shield', 'live-data-shield.cjs');
}

// The repo's own copy of the preload: always present in a checkout (the source the installer uses).
const REPO_SHIELD_PATH = path.resolve(__dirname, '..', '..', 'shared', 'live-data-shield.cjs');

// Which shield file a session `--require`s: the copy under shieldHome() when it is
// installed; else the passwd-home copy (a process that fakes HOME without running the install still
// loads the real install, read-only); else the repo's own copy. A session never starts unprotected
// because a sandbox HOME has no install, and nothing here can fail a session start.
function resolveLiveDataShieldPath({ exists = fs.existsSync, home = shieldHome(), userInfo = os.userInfo, repoCopy = REPO_SHIELD_PATH } = {}) {
  const candidates = [liveDataShieldPath({ homeDir: home })];
  try {
    const real = userInfo().homedir;
    if (real) candidates.push(liveDataShieldPath({ homeDir: real }));
  } catch { /* expected: no passwd entry on a stripped-down platform -- the repo copy is next */ }
  candidates.push(repoCopy);
  for (const file of candidates) {
    if (file && exists(file)) return file;
  }
  return null;
}

// Add ONE `--require=<file>` to a NODE_OPTIONS string, preserving whatever is already there and
// never duplicating the flag (an existing `--max-old-space-size=4096` survives; calling
// twice adds nothing). Both the `--require=x` and `--require x` spellings count as present.
function appendNodeRequire(nodeOptions, file) {
  const current = typeof nodeOptions === 'string' ? nodeOptions : '';
  const flag = `--require=${JSON.stringify(file)}`;
  const spaced = `--require ${file}`;
  if (current.includes(flag) || current.includes(spaced)) return current;
  return current.trim() === '' ? flag : `${current} ${flag}`;
}

function sanitizeInheritedAgentEnv(env, explicitWorkerAgent, { shieldPath: explicitShieldPath, exists = fs.existsSync } = {}) {
  // An explicit shieldPath (a falsy one skips the preload) is the caller's; otherwise resolve it.
  const shieldPath = explicitShieldPath === undefined ? resolveLiveDataShieldPath({ exists }) : explicitShieldPath;
  if (!env || typeof env !== 'object') return env;
  for (const key of INHERITED_AGENT_ENV_KEYS) delete env[key];
  // An agent process is never told where live data is. The shared list is the ONE list both
  // projects use; it also carries CTM_DATA_DIR/CTM_BACKUP_DIR, which the old private list missed.
  for (const key of PRIMARY_STATE_ENV) delete env[key];
  // Any Node process the agent starts loads the shield and refuses to destroy marked live data.
  if (shieldPath && exists(shieldPath)) env.NODE_OPTIONS = appendNodeRequire(env.NODE_OPTIONS, shieldPath);
  if (WORKER_AGENT_TYPES.includes(explicitWorkerAgent)) {
    for (const key of WORKER_STRIPPED_TOKEN_KEYS) delete env[key];
    for (const key of WORKER_STRIPPED_CTM_API_KEYS) delete env[key];
    // Drop every provider secret a worker never authenticates with, by name
    // and by the /_API_KEY$/ shape so a provider CTM starts holding tomorrow is covered without an edit.
    // ANTHROPIC_AUTH_TOKEN (the ctmw_ proxy token) and CTM_WORKER_TOKEN stay: they are the worker's ONE
    // credential, and they match neither this list nor the sweep's suffix.
    for (const key of WORKER_STRIPPED_SECRET_KEYS) delete env[key];
    for (const key of Object.keys(env)) {
      if (WORKER_SECRET_SUFFIX_RE.test(key)) delete env[key];
    }
    env.MEMDA_CTM_API = '0';
    env.CTM_WORKER_AGENT = explicitWorkerAgent;
  }
  return env;
}

function buildResourceAttributes(existing, ctmSessionId) {
  const prior = String(existing || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .filter(s => !/^ctm\.session_id=/.test(s) && !/^clideck\.session_id=/.test(s));
  prior.push(`ctm.session_id=${ctmSessionId}`);
  return prior.join(',');
}

/**
 * Build the env object to inject at pty.spawn time.
 *   - ctmSessionId: CTM's UUID for the session (goes into OTEL_RESOURCE_ATTRIBUTES)
 *   - port:         CTM's HTTP port (substituted into OTEL endpoint URLs)
 *   - cmd:          the command being spawned (for preset detection)
 *   - baseEnv:      the env the session inherits (OTEL_RESOURCE_ATTRIBUTES merge)
 *   - memdaPort:    the Memda port this CTM talks to (server config); injected as MEMDA_PORT so the
 *                   stdio bridge's step 1 wins even when Memda is not CTM_PORT+1
 * Returns an object that can be spread into the env option: `env: {...process.env,...telemetryEnv }`.
 * Always includes CTM_SESSION_ID and CTM_PORT (and MEMDA_PORT when memdaPort is given) — hook bins read these from their own env.
 */
function buildTelemetryEnv(ctmSessionId, cmd, port, baseEnv = process.env, memdaPort = undefined) {
  const presetId = detectPresetId(cmd);
  const preset = presetId ? PRESETS[presetId] : null;
  const env = {
    CTM_SESSION_ID: ctmSessionId,
    CTM_PORT: String(port),
    OTEL_RESOURCE_ATTRIBUTES: buildResourceAttributes(baseEnv?.OTEL_RESOURCE_ATTRIBUTES, ctmSessionId),
  };
  if (Number.isInteger(memdaPort) && memdaPort > 0) env.MEMDA_PORT = String(memdaPort);
  if (!preset || !preset.telemetryEnv) return env;
  for (const [k, v] of Object.entries(preset.telemetryEnv)) {
    env[k] = String(v).replace('{{port}}', String(port));
  }
  return env;
}

// ── Claude renderer choice ──
// Claude Code 2.1.312 has a "fullscreen boot canary": several fullscreen starts that die
// before becoming healthy make it write `fullscreenAutoDisabled` to ~/.claude.json, after
// which every later Claude renders inline. CTM's crash-restore storms can trip that canary
// through no fault of the user's — and it silently flips the renderer the user chose. Claude
// names its own override: with CLAUDE_CODE_NO_FLICKER truthy the canary is bypassed and the
// fullscreen renderer is used outright. CTM therefore restates the user's own choice through
// that override, and only when the user's settings already say fullscreen. CTM never writes
// any Claude config.

/**
 * The renderer env for a resolved Claude user setting.
 * @param {{ tui?: unknown }|null|undefined} claudeSettings  parsed user Claude settings, or null
 * @returns {{ CLAUDE_CODE_NO_FLICKER?: '1' }}  {CLAUDE_CODE_NO_FLICKER:'1'} iff
 *   claudeSettings.tui === 'fullscreen' (exact match), else {}
 */
function claudeRendererEnv(claudeSettings) {
  if (claudeSettings && typeof claudeSettings === 'object'
      && !Array.isArray(claudeSettings) && claudeSettings.tui === 'fullscreen') {
    return { CLAUDE_CODE_NO_FLICKER: '1' };
  }
  return {};
}

/**
 * Parsed Claude user settings for a CHILD env, or null on any error.
 * The path is `<env.CLAUDE_CONFIG_DIR || <env.HOME || os.homedir()>/.claude>/settings.json`
 * — the Claude process reads its config from its own env, so the caller passes the child env.
 * @param {NodeJS.ProcessEnv|Object} env
 * @returns {Object|null}
 */
function readClaudeUserSettings(env) {
  try {
    const e = env && typeof env === 'object' ? env : {};
    const configDir = e.CLAUDE_CONFIG_DIR || path.join(e.HOME || os.homedir(), '.claude');
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    /* expected: a missing/unreadable/corrupt Claude settings file is normal — the renderer is Claude's call */
    return null;
  }
}

/**
 * The env additions for spawning `cmd` with child env `env`.
 *   - {} unless the command is Claude Code;
 *   - {} when `env` already defines CLAUDE_CODE_NO_FLICKER (any value, even '' or '0' — an
 *     explicit user/launch env always wins);
 *   - else claudeRendererEnv(readClaudeUserSettings(env)).
 * @param {string} cmd
 * @param {NodeJS.ProcessEnv|Object} env
 * @returns {{ CLAUDE_CODE_NO_FLICKER?: '1' }}
 */
function buildClaudeRendererLaunchEnv(cmd, env) {
  if (detectPresetId(cmd) !== 'claude-code') return {};
  const e = env && typeof env === 'object' ? env : {};
  if (Object.prototype.hasOwnProperty.call(e, 'CLAUDE_CODE_NO_FLICKER')) return {};
  return claudeRendererEnv(readClaudeUserSettings(e));
}

module.exports = {
  PRESETS,
  PLUGIN_PRE_TOOL_USE_ROUTE,
  RETIRED_REPO_SCOPE_ROUTE,
  BEFORE_EDIT_GUARD_NEXT_STEP,
  detectPresetId,
  getPreset,
  resolveHookRows,
  buildTelemetryEnv,
  sanitizeInheritedAgentEnv,
  liveDataShieldPath,
  resolveLiveDataShieldPath,
  REPO_SHIELD_PATH,
  appendNodeRequire,
  buildClaudeRendererLaunchEnv,
  readClaudeUserSettings,
  claudeRendererEnv,
  WORKER_STRIPPED_TOKEN_KEYS,
  WORKER_STRIPPED_CTM_API_KEYS,
  WORKER_STRIPPED_SECRET_KEYS,
};

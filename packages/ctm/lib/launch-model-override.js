'use strict';

// One-shot launch model override for the lead-model switch.
//
// A lead-model switch parks the PTY and restores it with `launchModelOverride` on that ONE
// launch: `claude … --resume <id> --model <m>` / `codex <global flags> -m <m> resume <id> …`,
// or, for a never-prompted fresh relaunch, `-m <m>` at the end of a plain interactive launch's
// global options.
// Proved: the CLI keeps the model on later plain resumes when no managed model policy is in
// force. Under a managed policy (`model=opusplan`) a plain `claude --resume` restarts an Opus
// session on Sonnet, so the user's explicit
// choice is also persisted as the session's pin (`session_lead_model`) and replayed by
// `applyLaunchModelPin` below. The one-shot override itself is still never stored: not in
// startup_tasks, not in session.args, not on any DB row. It rides one restore `msg`
// (`msg._launchModelOverride`, set from the restore options) and is applied here, to the argv
// handed to the PTY spawn ONLY. lib/create/resolve-launch-params.js stays true for every other
// launch: CTM does not inject -m/--model into an ordinary launch or resume.
//
// Pure: never mutates `args`, never reads the DB or the environment.

const {
  CLAUDE_OPTION_SIGNATURES, CLAUDE_SHORT_OPTIONS, locateClaudeSettingsArg,
} = require('./native-lead-settings-argv');

// The ONE model-id rule lives in a leaf module (the session host loads it); re-exported here.
const { isValidOverrideModel } = require('./model-id-rule');

// Drops an existing `--model X` / `--model=X` / `-m X` / `-m=X` so the override is the only model flag.
function stripModelFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--model' || arg === '-m') { i += 1; continue; }
    if (arg.startsWith('--model=') || arg.startsWith('-m=')) continue;
    out.push(args[i]);
  }
  return out;
}

// OpenCode's OWN launcher form: the TUI's global flags come first and `--model` is
// spelled the long way only. Kept separate
// from `stripModelFlags` above so the Claude/Codex argv grammar (where `-m` is the Codex global and
// the model flag is appended/anchored) is never changed by an OpenCode-only rule.
function stripOpencodeModelFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--model' || arg === '-m') { i += 1; continue; }
    if (arg.startsWith('--model=') || arg.startsWith('-m=')) continue;
    out.push(args[i]);
  }
  return out;
}

/**
 * @param {{ agentType: string, args: string[], model: unknown, line?: 'v1'|'v2'|null }} input
 *   `line` is the OpenCode binary's shape (lib/opencode-cli.js). It matters ONLY for
 *   `agentType === 'opencode'`; every other agent ignores it, and `null`/absent keeps the 1.x
 *   behaviour byte-identical.
 * @returns {{ args: string[], applied: boolean, reason: string }}
 *   applied=false returns the input args untouched (same array) with the reason why.
 */
function applyLaunchModelOverride({ agentType, args, model, line } = {}) {
  const list = Array.isArray(args) ? args : [];
  if (model == null || model === '') return { args: list, applied: false, reason: 'none' };
  if (!isValidOverrideModel(model)) return { args: list, applied: false, reason: 'invalid_model' };
  if (agentType === 'claude') {
    return { args: [...stripModelFlags(list), '--model', model], applied: true, reason: '' };
  }
  if (agentType === 'codex') {
    // -m is a global flag of the codex CLI: it must precede the `resume` subcommand.
    const resumeIdx = list.indexOf('resume');
    if (resumeIdx < 0) {
      // No `resume` to anchor on. A plain interactive launch (only global options, no subcommand or
      // positional) still takes `-m` at the end of its option block; anything with a subcommand
      // (`exec …`) is left alone so worker argv is never rewritten.
      const stripped = stripModelFlags(list);
      if (isPlainCodexInteractive(stripped)) return { args: [...stripped, '-m', model], applied: true, reason: '' };
      return { args: list, applied: false, reason: 'no_resume_subcommand' };
    }
    const head = stripModelFlags(list.slice(0, resumeIdx));
    return { args: [...head, '-m', model, ...list.slice(resumeIdx)], applied: true, reason: '' };
  }
  if (agentType === 'opencode') {
    // 2.x: the TUI rejects `--model`, so the target never touches this argv. Strip every
    // prior model flag so a stale one cannot survive either; the model rides the inline config +
    // plugin `switch_model` the spawn path writes (lib/session-create/subagent-pick.js
    // opencodeV2PluginEnv). `applied:true` records that the switch IS carried, just not here.
    if (line === 'v2') return { args: stripOpencodeModelFlags(list), applied: true, reason: 'opencode-v2-plugin-carrier' };
    // 1.x: OpenCode takes its global flags first; strip every prior model flag (`--model X`,
    // `--model=X`, `-m X`, `-m=X`). This rides a FRESH relaunch only (a resumed 1.x conversation
    // keeps the model its last user message recorded), so the launcher never has to
    // reconcile a resume.
    return { args: ['--model', model, ...stripOpencodeModelFlags(list)], applied: true, reason: '' };
  }
  return { args: list, applied: false, reason: 'unsupported_agent' };
}

// The Codex CLI global options that consume the FOLLOWING argv token as their value; used only to
// find the end of the leading option block when there is no `resume` subcommand to anchor on.
//
// Source: `codex --help` (codex-cli 0.172.0) -- it lists exactly these value-taking options, both
// spells: -c/--config, --enable, --disable, --remote, --remote-auth-token-env, -i/--image,
// -m/--model, --local-provider, -p/--profile, -s/--sandbox, -C/--cd, --add-dir, -a/--ask-for-approval.
// A `--flag=value` form carries its own operand inline and so needs no entry here; a clustered
// `-cASSIGNMENT` short form is handled by the scanner's own short-letter rule, not this set.
//
// A local copy here once OMITTED `--add-dir`, so an inserted option block landed BETWEEN
// `--add-dir` and its directory and orphaned the operand. The insertion must therefore preserve an
// option together with its value token. lib/codex-no-daemon-arg.js keeps an equal set for its
// own scanner; a test pins the two to identical membership, so neither may drift again.
const CODEX_VALUE_FLAGS = new Set([
  '-c', '--config',
  '--enable',
  '--disable',
  '--remote',
  '--remote-auth-token-env',
  '-i', '--image',
  '-m', '--model',
  '--local-provider',
  '-p', '--profile',
  '-s', '--sandbox',
  '-C', '--cd',
  '--add-dir',
  '-a', '--ask-for-approval',
]);

// Index where the leading global-option block of a Codex argv ends: a value flag (`CODEX_VALUE_FLAGS`)
// consumes its following token, any other `-x` consumes one, and the first non-flag token stops the
// scan. Used to anchor a global flag on a `resume`-less launcher (a fresh interactive launch, or a
// subcommand-bearing argv whose option block precedes the subcommand).
function codexOptionBlockEnd(list) {
  const items = Array.isArray(list) ? list : [];
  let i = 0;
  while (i < items.length) {
    const arg = String(items[i]);
    if (CODEX_VALUE_FLAGS.has(arg)) { i += 2; continue; }
    if (arg.startsWith('-')) { i += 1; continue; }
    break;
  }
  return i;
}

// True when `list` is a plain interactive launch: only global options, no subcommand/positional.
function isPlainCodexInteractive(list) {
  return codexOptionBlockEnd(list) === list.length;
}

// Inserts a lead route's `-c`/`-m` block into a
// Codex argv. With a `resume` subcommand it inserts `extra` immediately before `resume` (the same
// anchor applyLaunchModelOverride uses), after stripping any existing `-m`/`--model` from the head.
// With no `resume`, it falls back to the end of the leading option block (the maximal prefix of
// value-taking/flag tokens) so a launcher can still place its provider globals sensibly.
function insertBeforeCodexResume(args, extra) {
  const list = Array.isArray(args) ? args : [];
  const extraList = Array.isArray(extra) ? extra : [];
  const resumeIdx = list.indexOf('resume');
  if (resumeIdx >= 0) {
    const head = stripModelFlags(list.slice(0, resumeIdx));
    return [...head, ...extraList, ...list.slice(resumeIdx)];
  }
  const stripped = stripModelFlags(list);
  const i = codexOptionBlockEnd(stripped);
  return [...stripped.slice(0, i), ...extraList, ...stripped.slice(i)];
}

// Rebind a reserved Codex launch plan to a host-verified fork target. This is deliberately
// separate from model override handling: it changes only the resume identity and its metadata,
// preserving the launch generation and all already-resolved launch inputs.
function rebindCodexForkLaunchPlan({ launchPlan, sourceProviderThreadId, targetProviderThreadId,
  sourceCheckpointId, targetSnapshot } = {}) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!launchPlan || launchPlan.agentType !== 'codex') return { ok: false, reason: 'fork_harness_unsupported' };
  if (!uuid.test(String(sourceProviderThreadId || '')) || !uuid.test(String(targetProviderThreadId || ''))
      || sourceProviderThreadId === targetProviderThreadId || !sourceCheckpointId) {
    return { ok: false, reason: 'source_thread_mismatch' };
  }
  if (!targetSnapshot || targetSnapshot.complete !== true
      || String(targetSnapshot.sourceThreadId || '').toLowerCase() !== String(targetProviderThreadId).toLowerCase()
      || String(targetSnapshot.checkpoint?.id || '') !== String(sourceCheckpointId)) {
    return { ok: false, reason: 'fork_checkpoint_mismatch' };
  }
  const rebindArgs = (argv) => {
    if (!Array.isArray(argv)) return { ok: false, reason: 'codex_resume_recipe_unsupported' };
    const next = [...argv];
    const resumeIndex = next.indexOf('resume');
    if (resumeIndex >= 0) {
      if (resumeIndex !== codexOptionBlockEnd(next)) return { ok: false, reason: 'codex_resume_recipe_unsupported' };
      const selectorIndex = resumeIndex + 1;
      if (next[selectorIndex] === '--last') {
        const recordedSource = launchPlan.resume?.providerResumeId || launchPlan.resume?.sessionId || launchPlan.resume?.agentSessionId;
        if (!recordedSource || String(recordedSource).toLowerCase() !== String(sourceProviderThreadId).toLowerCase()) {
          return { ok: false, reason: 'source_thread_mismatch' };
        }
        next.splice(selectorIndex, 1, targetProviderThreadId);
      } else if (next[selectorIndex] && !String(next[selectorIndex]).startsWith('-')) {
        if (String(next[selectorIndex]).toLowerCase() !== String(sourceProviderThreadId).toLowerCase()) {
          return { ok: false, reason: 'source_thread_mismatch' };
        }
        next[selectorIndex] = targetProviderThreadId;
      } else return { ok: false, reason: 'codex_resume_recipe_unsupported' };
    } else {
      if (!isPlainCodexInteractive(next)) return { ok: false, reason: 'codex_resume_recipe_unsupported' };
      next.push('resume', targetProviderThreadId);
    }
    return { ok: true, args: next };
  };
  const reboundArgs = rebindArgs(launchPlan.args);
  if (!reboundArgs.ok) return reboundArgs;
  let maintenance = launchPlan.maintenance;
  const healthArgs = launchPlan.maintenance?.codexHealth?.args;
  if (Array.isArray(healthArgs)) {
    const reboundHealthArgs = rebindArgs(healthArgs);
    if (!reboundHealthArgs.ok) return reboundHealthArgs;
    maintenance = { ...launchPlan.maintenance,
      codexHealth: { ...launchPlan.maintenance.codexHealth, args: reboundHealthArgs.args } };
  }
  const resume = launchPlan.resume && typeof launchPlan.resume === 'object' ? {
    ...launchPlan.resume,
    sessionId: targetProviderThreadId,
    providerResumeId: targetProviderThreadId,
    agentSessionId: targetProviderThreadId,
    rolloutInfo: targetSnapshot.rolloutInfo,
    resolved: targetSnapshot.resolved,
  } : {
    sessionId: targetProviderThreadId, providerResumeId: targetProviderThreadId,
    agentSessionId: targetProviderThreadId, rolloutInfo: targetSnapshot.rolloutInfo,
    resolved: targetSnapshot.resolved,
  };
  return { ok: true, launchPlan: { ...launchPlan, args: reboundArgs.args, resume,
    ...(maintenance !== launchPlan.maintenance ? { maintenance } : {}) } };
}

function ensureCodexResumeTarget(argv, providerThreadId) {
  const args = Array.isArray(argv) ? [...argv] : null;
  const threadId = String(providerThreadId || '').trim();
  if (!args || !threadId || threadId.length > 256) return { ok: false, reason: 'source_resume_recipe_unavailable' };
  const resumeIndex = args.indexOf('resume');
  if (resumeIndex < 0) {
    if (!isPlainCodexInteractive(args)) return { ok: false, reason: 'source_resume_recipe_unsupported' };
    return { ok: true, args: [...args, 'resume', threadId] };
  }
  if (resumeIndex !== codexOptionBlockEnd(args)) return { ok: false, reason: 'source_resume_recipe_unsupported' };
  const selectorIndex = resumeIndex + 1;
  const selector = args[selectorIndex];
  if (selector === '--last') {
    args[selectorIndex] = threadId;
    return { ok: true, args };
  }
  if (selector == null || String(selector).startsWith('-')) {
    args.splice(selectorIndex, 0, threadId);
    return { ok: true, args };
  }
  if (String(selector).toLowerCase() !== threadId.toLowerCase()) return { ok: false, reason: 'source_thread_mismatch' };
  return { ok: true, args };
}

// --- Claude native same-thread resume normalization ----------------------------------------
// A Claude lead whose model or
// route changes continues the SAME native thread: the canonical source owner's provider thread is
// the authority, never a stale startup/parent selector in the recorded argv. This normalizer turns
// every conversation selector the installed CLI accepts (`--resume`/`-r`, `--continue`/`-c`,
// `--session-id`, `--from-pr`) into exactly one explicit `--resume <canonical>` placed FIRST, drops a
// fork (which would mint a different identity), and removes the original positional startup prompt so
// it cannot execute a second time. Every other option keeps its token and its operand boundary.
//
// Pure: no fs, no clock, never mutates `argv`, never reads a file, never changes model/auth.
const CLAUDE_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_LONG_ARITY = new Map(CLAUDE_OPTION_SIGNATURES);
// Every option token that SELECTS which conversation the CLI opens, including the ones that would
// start a DIFFERENT one. Each is replaced by the canonical owner's own explicit resume: an old
// `--session-id` would START that id again (colliding with the recorded transcript), `--continue`/`-c`
// would not even name a thread, and `--from-pr` names a conversation that is not this one at all.
const CLAUDE_CONVERSATION_SELECTORS = new Set(['--resume', '--session-id', '--continue', '--from-pr']);
const CLAUDE_CONVERSATION_SELECTOR_SHORTS = new Set(['r', 'c']);
// A recorded thread is continued IN PLACE: a fork would mint a new session identity, which is not what
// this operation does, so it is dropped. `--replay-user-messages` is deliberately NOT here -- it only
// changes how output is streamed and names no conversation identity, so it is preserved untouched.
const CLAUDE_FORK_MODIFIERS = new Set(['--fork-session']);

// Commander's own option-likeness rule: a lone `-` is an OPERAND, `--` is the terminator.
function _isClaudeOptionLike(token) {
  return typeof token === 'string' && token.length > 1 && token[0] === '-';
}

// One pass over an installed-CLI Claude argv, modelling Commander's operand consumption exactly
// (`combineFlagAndOptionalValue` = true, so a short option's attached remainder is its value; a
// required operand is consumed unconditionally; an optional one only when the next token is not
// option-like; a variadic one takes its first operand plus every following non-option token). An
// operand that merely SPELLS `--resume`/`--session-id` is therefore never read as a selector.
//
// Selector tokens are dropped and every OTHER token is returned untouched, in its original order, with
// its own operand. A mixed short cluster keeps its non-selector members (rebuilt, with any attached
// value) instead of losing flags: `-pc` becomes `-p`, `-cd value` becomes `-d value`, `-dp` is left
// alone (`d` takes `p` as its value, so there is no selector in it at all).
function _claudeResumeKeptTokens(args) {
  const kept = [];
  let index = 0;
  while (index < args.length) {
    const token = String(args[index]);
    // A real terminator: every remaining token is positional, i.e. this launch's own prompt.
    if (token === '--') break;
    if (token.startsWith('--') && token.length > 2) {
      const equalsAt = token.indexOf('=');
      const name = equalsAt === -1 ? token : token.slice(0, equalsAt);
      const inlineValue = equalsAt === -1 ? null : token.slice(equalsAt + 1);
      const arity = CLAUDE_LONG_ARITY.get(name);
      if (!arity) return { ok: false };
      if (arity === 'boolean') {
        if (inlineValue !== null) return { ok: false };
        if (!CLAUDE_CONVERSATION_SELECTORS.has(name) && !CLAUDE_FORK_MODIFIERS.has(name)) kept.push(args[index]);
        index += 1;
        continue;
      }
      let end = index + 1;
      if (inlineValue === null) {
        if (arity === 'required') {
          if (index + 1 >= args.length) return { ok: false };
          end = index + 2;
        } else if (arity === 'optional') {
          if (args[index + 1] !== undefined && !_isClaudeOptionLike(args[index + 1])) end = index + 2;
        } else { // variadic
          if (index + 1 >= args.length) return { ok: false };
          end = index + 2;
          while (end < args.length && args[end] !== '--' && !_isClaudeOptionLike(args[end])) end += 1;
        }
      }
      if (!CLAUDE_CONVERSATION_SELECTORS.has(name)) for (let i = index; i < end; i += 1) kept.push(args[i]);
      index = end;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const cluster = token.slice(1);
      let position = 0;
      let consumed = 1;
      let rebuilt = '';
      let selector = false;
      let keepsOperand = false;
      while (position < cluster.length) {
        const character = cluster[position];
        const spec = CLAUDE_SHORT_OPTIONS[character];
        if (!spec) return { ok: false };
        const isSelector = CLAUDE_CONVERSATION_SELECTOR_SHORTS.has(character);
        const arity = spec[1];
        if (arity === 'boolean') {
          if (isSelector) selector = true; else rebuilt += character;
          position += 1;
          continue;
        }
        // `optional`/`required`: the whole attached remainder is this option's value, so the cluster
        // has no further members.
        const attached = cluster.slice(position + 1);
        if (attached) {
          if (isSelector) selector = true; else rebuilt += character + attached;
          break;
        }
        if (arity === 'required') {
          if (index + 1 >= args.length) return { ok: false };
          consumed = 2;
        } else {
          consumed = args[index + 1] !== undefined && !_isClaudeOptionLike(args[index + 1]) ? 2 : 1;
        }
        if (isSelector) selector = true; else { rebuilt += character; keepsOperand = consumed === 2; }
        break;
      }
      if (selector) {
        // The non-selector members survive; a non-selector member that consumed the next token keeps
        // that operand too.
        if (rebuilt) kept.push(`-${rebuilt}`);
        if (keepsOperand) kept.push(args[index + 1]);
        index += consumed;
        continue;
      }
      for (let i = index; i < index + consumed; i += 1) kept.push(args[i]);
      index += consumed;
      continue;
    }
    index += 1; // a positional token is this launch's own startup prompt: it is never replayed
  }
  return { ok: true, kept };
}

/**
 * Normalize an installed-CLI Claude argv to resume exactly the canonical source thread.
 *
 * @param {string[]} argv the recorded startup/restore arguments (never mutated)
 * @param {string} providerThreadId the canonical source owner's provider thread (a UUID)
 * @returns {{ok:true,args:string[]}|{ok:false,reason:string}}
 *   `claude_resume_target_invalid` — no canonical UUID was supplied;
 *   `claude_resume_argv_unsupported` — malformed/ambiguous argv, an unknown option, a subcommand, or
 *   the two installed parsers disagreeing about an operand span.
 */
function ensureClaudeResumeTarget(argv, providerThreadId) {
  const args = Array.isArray(argv) ? argv : null;
  const threadId = String(providerThreadId == null ? '' : providerThreadId).trim();
  if (!args || !CLAUDE_THREAD_ID_RE.test(threadId)) return { ok: false, reason: 'claude_resume_target_invalid' };
  for (const token of args) if (typeof token !== 'string') return { ok: false, reason: 'claude_resume_argv_unsupported' };
  // The EXISTING settings/source adapter is the agreed-parse guard: a subcommand launch, an unknown
  // option, or the two installed parsers disagreeing about a `--settings`/`--setting-sources` span
  // is refused here instead of being reinterpreted as a conversation selector.
  try { locateClaudeSettingsArg(args); }
  catch { return { ok: false, reason: 'claude_resume_argv_unsupported' }; }
  const scanned = _claudeResumeKeptTokens(args);
  if (!scanned.ok) return { ok: false, reason: 'claude_resume_argv_unsupported' };
  // The canonical resume goes FIRST, ahead of every preserved option token. That is what makes the
  // result readable by the EXISTING `indexOf('--resume')` extractor even when another option's own
  // operand spells `--resume`/`--session-id` (e.g. `--append-system-prompt --resume`): the first
  // `--resume` in the produced argv is always this launch's canonical thread.
  return { ok: true, args: ['--resume', threadId, ...scanned.kept] };
}

// --- Lead-model pin replay ----------------------------------------------------------
// A managed policy (`model=opusplan`) makes a plain `claude --resume` restart an Opus session on
// Sonnet, so the model the user explicitly chose is stored per session (native
// `/model` capture, the CTM switch) and replayed HERE as `--model <pin>` on one spawn's argv.
// Same contract as applyLaunchModelOverride above: argv only -- never session.args, never
// startup_tasks, never persisted, never mutated. The flag is chosen over ANTHROPIC_MODEL because the
// env var is inherited by every child process the lead starts.
//
// The replay ladder: a one-shot switch override > a model already named by the caller (argv flag
// or ANTHROPIC_MODEL) > the pin > native. The caller owns the first two rungs; this helper refuses
// (applied=false) as soon as the caller's argv or launch env already names a model.

// `pin` is what db.getSessionLeadModel returns -- a `{ model, ... }` row -- but a bare model string is
// accepted too, so a caller that already unwrapped the row does not have to re-wrap it.
function pinModelValue(pin) {
  if (pin && typeof pin === 'object' && !Array.isArray(pin)) return pin.model;
  return pin;
}

// True when the argv already names a model under any spelling the Claude CLI accepts. Mirrors what
// stripModelFlags would remove, but reports the fact instead of rewriting the argv.
function hasExplicitModelFlag(args) {
  const list = Array.isArray(args) ? args : [];
  return list.some((value) => {
    const arg = String(value);
    return arg === '--model' || arg === '-m' || arg.startsWith('--model=') || arg.startsWith('-m=');
  });
}

/**
 * @param {{ agentType: string, args: string[], pin: (string | { model?: string } | null | undefined),
 *           env?: Record<string, unknown> }} input
 * @returns {{ args: string[], applied: boolean,
 *            reason: 'not_claude' | 'none' | 'invalid_model' | 'explicit_model_flag' | 'explicit_env_model' | '' }}
 *   applied=false returns the input args untouched (the SAME array) with the reason why; reason '' = applied.
 */
function applyLaunchModelPin({ agentType, args, pin, env } = {}) {
  const list = Array.isArray(args) ? args : [];
  if (agentType !== 'claude') return { args: list, applied: false, reason: 'not_claude' };
  const model = pinModelValue(pin);
  if (model == null || (typeof model === 'string' && model.trim() === '')) return { args: list, applied: false, reason: 'none' };
  if (!isValidOverrideModel(model)) return { args: list, applied: false, reason: 'invalid_model' };
  if (hasExplicitModelFlag(list)) return { args: list, applied: false, reason: 'explicit_model_flag' };
  if (env && typeof env.ANTHROPIC_MODEL === 'string' && env.ANTHROPIC_MODEL.trim()) {
    return { args: list, applied: false, reason: 'explicit_env_model' };
  }
  return { args: [...list, '--model', model], applied: true, reason: '' };
}

// --- Effort -----------------------------------------------------------------------
// Neither CLI keeps a chosen effort on a plain resume, so CTM re-applies it on every launch of a
// session that has a session_lead_effort row, and on the relaunch that carries a lead-switch request.
// effort: a level string -> strip any existing effort flag, then add ours; '' -> strip only (an
// explicit "model default"); null/undefined -> argv untouched. Claude: `--effort <v>` appended.
// Codex: `-c model_reasoning_effort=<v>` before `resume` (same placement as `-m`).
const EFFORT_RE = /^[a-z]{2,12}$/;

function isValidEffort(effort) {
  return typeof effort === 'string' && EFFORT_RE.test(effort);
}

function stripClaudeEffortFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--effort') { i += 1; continue; }
    if (arg.startsWith('--effort=')) continue;
    out.push(args[i]);
  }
  return out;
}

function isCodexEffortConfig(value) {
  return /^model_reasoning_effort\s*=/.test(String(value));
}

function stripCodexEffortFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if ((arg === '-c' || arg === '--config') && isCodexEffortConfig(args[i + 1])) { i += 1; continue; }
    if (arg.startsWith('--config=') && isCodexEffortConfig(arg.slice('--config='.length))) continue;
    if (arg.startsWith('-c=') && isCodexEffortConfig(arg.slice(3))) continue;
    out.push(args[i]);
  }
  return out;
}

/**
 * @param {string[]} argv
 * @param {string} agent  'claude' | 'codex'
 * @param {string|null|undefined} effort
 * @returns {{ args: string[], applied: boolean, reason: string }}
 */
function applyLaunchEffortOverride(argv, agent, effort) {
  const list = Array.isArray(argv) ? argv : [];
  if (effort == null) return { args: list, applied: false, reason: 'none' };
  if (effort !== '' && !isValidEffort(effort)) return { args: list, applied: false, reason: 'invalid_effort' };
  if (agent === 'claude') {
    const base = stripClaudeEffortFlags(list);
    return { args: effort === '' ? base : [...base, '--effort', effort], applied: true, reason: '' };
  }
  if (agent === 'codex') {
    const resumeIdx = list.indexOf('resume');
    if (resumeIdx < 0) {
      // No subcommand to anchor on: a default request can still strip. A level lands at the end of a
      // plain interactive launch's option block; a subcommand-bearing argv is left alone.
      if (effort === '') return { args: stripCodexEffortFlags(list), applied: true, reason: '' };
      const stripped = stripCodexEffortFlags(list);
      if (isPlainCodexInteractive(stripped)) return { args: [...stripped, '-c', `model_reasoning_effort=${effort}`], applied: true, reason: '' };
      return { args: list, applied: false, reason: 'no_resume_subcommand' };
    }
    const head = stripCodexEffortFlags(list.slice(0, resumeIdx));
    const tail = list.slice(resumeIdx);
    return { args: effort === '' ? [...head, ...tail] : [...head, '-c', `model_reasoning_effort=${effort}`, ...tail], applied: true, reason: '' };
  }
  return { args: list, applied: false, reason: 'unsupported_agent' };
}

module.exports = { applyLaunchModelOverride, isValidOverrideModel, applyLaunchEffortOverride, isValidEffort,
  applyLaunchModelPin, stripModelFlags, stripOpencodeModelFlags, insertBeforeCodexResume, rebindCodexForkLaunchPlan,
  ensureCodexResumeTarget, ensureClaudeResumeTarget, CODEX_VALUE_FLAGS };

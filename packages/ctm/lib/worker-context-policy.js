'use strict';

//
// The worker baseline diet and the per-harness compaction policy in ONE pure module, so the
// env/--settings (resolve-launch-params.js), the Codex argv and the routed
// model catalog cannot drift apart.
//
// The key below is PROBE-PROVEN (a local capture stub, no model spend)
//
//   claude 2.1.322
//     * CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 removes the auto-memory `instructions` attachment
//       (the project memory index file under ~/.claude/projects/<slug>/memory/). Verified
//       the memory index text is present in the captured first request without the flag and
//       absent with it, while the repo CLAUDE.md text stays present in both.
//     * NO --settings key reaches the "skill listing absent or <= 200 chars" bar without
//       costing more than it saves, so `settings` stays EMPTY:
//         - skillListingBudgetFraction: 0 is REJECTED by the settings schema (claude refuses
//           to load the whole --settings object: "Number must be greater than or equal to 0"),
//           and valid tiny fractions move the listing by <500 bytes;
//         - skillListingMaxDescChars: 1 leaves ~350 bytes (header + 14 skill names);
//         - the keys that DO remove the listing -- disableBundledSkills: true, or
//           skillOverrides mapped to "off"/"user-invocable-only" -- make Claude Code inline
//           the hidden `workflow-authoring` skill into the Workflow tool description
//           (5,355 -> 22,310 bytes), a net +10 KB per request. Recorded as "not applied".
//
//   codex-cli 0.167.2
//     * `-c skills.include_instructions=false` removes the `<skills_instructions>` developer
//       message (22,122 chars). Verified on both the plain provider lane and the routed
//       model_catalog_json lane the worker actually uses.
//     * NO config key removes the global ~/.codex/AGENTS.md while keeping the repo AGENTS.md:
//       project_doc_max_bytes=0 drops the REPO doc and keeps the global one (the opposite of
//       what CTM requires), project_doc_fallback_filenames=[] and the bare
//       include_instructions key are no-ops, and model_instructions_file is a config error.
//       Recorded as "not achievable" -- the global AGENTS.md stays.
//
// The repo CLAUDE.md / AGENTS.md rules are untouched by both harnesses.
//
// APPLIED WHERE IT IS (resolve-launch-params.js call sites)
//   * Claude `env` lands in buildWorkerClaudeEnv()'s object, next to the other ANTHROPIC_*
//     keys; `settings` lands in the ONE worker `--settings` JSON via
//     workerClaudeSettingsArgs({ extraSettings }) (worker-launch-sandbox.js) -- never a second
//     `--settings`.
//   * Codex `codexConfig` is spliced immediately after `-c allow_symlinked_codex_home=true`
//     rather than after `-c mcp_servers={}`: a `-c` override is position-independent, and
//     `tests/worker-launch-argv.01.test.js` pins the argv prefix through the
//     allow_symlinked_codex_home pair, so the earlier position would break that golden for no
//     behavioural gain.
//   * The flag is read on every call (through the one env-flags singleton), so a test — or a
//     mid-process env change — can flip CTM_WORKER_PROMPT_DIET2 between cases.
//
// Two more knobs: two
// overrides of the threshold, for the replayed-brief A/B pilot. Both are
// unset in production, so today's behaviour is unchanged:
//   * CTM_WORKER_CLAUDE_AUTOCOMPACT_PCT (int 1..100) -> workerPromptDietArgs('claude').env
//     gains CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=<value>. Until a recent Claude Code release the
//     auto-compact window for these workers was its own default (200k-class) -- the pct was
//     then the only knob needed to move the trigger. A CLI update in
//     2.1.323 moved that default out from under the workers (see WORKER_CONTEXT_POLICY below),
//     so CTM now pins the window itself; the pct knob still rides the same env next to it.
//   * CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS (int >= 20000) -> workerCompactionArgs('codex')
//     .catalog.auto_compact_token_limit. codex-rs clamps a configured value to 90% of the
//     window and a configured value can only lower the native 244,800.
// Invalid values (0, -5, 1.5, 'abc', 101 pct, 19999 tokens) are IGNORED, never passed on.
//
// Pure: no I/O, no require-time env read.

const { boolFlag, intFlag, createEnvFlags } = require('./env-flags');

// Flag-lint/flag-registry-lint see no raw process.env read here: the name is only ever a
// literal argument to env-flags' boolFlag, which is the registration path the lints require.
const PROMPT_DIET_FLAG = 'CTM_WORKER_PROMPT_DIET2';

// Two pilot knobs: the
// compaction threshold as a per-launch experiment override. Both are UNSET in production, so the
// default path is byte-identical to today (Codex 244,800, Claude unset). The names are only ever
// literal arguments to env-flags' intFlag, the registration path flag-lint requires.
const CLAUDE_AUTOCOMPACT_PCT_FLAG = 'CTM_WORKER_CLAUDE_AUTOCOMPACT_PCT';
const CODEX_AUTOCOMPACT_TOKENS_FLAG = 'CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS';

// codex-rs openai_models.rs: codex clamps a configured limit to 90% of the window and a
// configured value can only LOWER the native default, so the knob is bounded below by a value
// that is still a real compaction point (20k) and never silently ignored.
const CODEX_MIN_AUTOCOMPACT_TOKENS = 20000;

// one constant per harness.
//
// Codex keeps its own native default (floor(272,000 * 0.9) = 244,800, so setting the catalog
// field is a no-op today).
//
// Claude is PINNED to 200000 so the window is not left to the CLI default.
//
// Evidence (a read-only census of the unrecognized-model Claude worker transcripts; a
// compaction is the `system`/`compact_boundary` record):
//   * Claude Code <= 2.1.322 DID compact: the last call before every compaction sat at
//     ~165.7k context -- the ~200k window at Claude Code's own trigger fraction.
//   * Claude Code >= 2.1.323 NEVER compacted, while single calls reached well past 200k.
//   * Why: the CLI assumes a context window for a model id it does not recognize
//     (`source:"unknown-model"`, with an escape hatch whose own text is
//     `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1 restores the previous
//     wait-for-the-API behavior`), and that ASSUMED VALUE grew past 1M at 2.1.323: 2.1.322's
//     notice for an unknown model suggests "append [1m] to the model name for 1M" (it assumed
//     < 1M), while 2.1.323+ instead suggests "set a smaller auto-compact window with
//     /autocompact" (it assumes >= 1M). A model id the CLI does not recognize gets this
//     default, and CTM never set the window, so the CLI default decided it.
//     200000 is the pre-2.1.323 effective value, and pinning it is a no-op for a correct
//     200k-class window while making a CLI update unable to move it.
//
// Lowering it below that behaviour is a separate A/B; this constant only
// restores what the workers already had.
const WORKER_CONTEXT_POLICY = Object.freeze({
  codex: Object.freeze({ autoCompactTokenLimit: 244800 }),
  claude: Object.freeze({ autoCompactPct: null, autoCompactWindow: 200000 }),
});

/** @returns {boolean} the flag's value; a caller-supplied env is parsed by the shared core. */
function promptDietEnabled(env) {
  // The default path (and an explicit `process.env`) uses the process-wide singleton, so every
  // reader shares one registry; any other env object gets its own core instance.
  if (env === undefined || env === null || env === process.env) return boolFlag(PROMPT_DIET_FLAG, true);
  return createEnvFlags({ env }).boolFlag(PROMPT_DIET_FLAG, true);
}

/**
 * Read one integer flag through the shared parser, honouring a caller-supplied env.
 * Mirrors promptDietEnabled: the default path (and an explicit `process.env`) shares the
 * process-wide registry; any other env object gets its own core instance.
 * @param {string} name @param {number|null} def @param {NodeJS.ProcessEnv} [env]
 * @returns {number|null}
 */
function readIntFlag(name, def, env) {
  if (env === undefined || env === null || env === process.env) return intFlag(name, def);
  return createEnvFlags({ env }).intFlag(name, def);
}

/**
 * The Claude knob: an INTEGER percent in [1, 100] that lowers Claude Code's auto-compact
 * trigger. Unset, non-integer (0, -5, 1.5, 'abc') or out of range (101) is IGNORED (null), so the
 * value never reaches the child as a garbage env var.
 * @param {NodeJS.ProcessEnv} [env] @returns {number|null}
 */
function claudeAutoCompactPct(env = process.env) {
  const value = readIntFlag(CLAUDE_AUTOCOMPACT_PCT_FLAG, null, env);
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 1 || value > 100) return null;
  return value;
}

/**
 * The Codex knob: an INTEGER token limit >= 20,000 (codex clamps to 90% of the window).
 * Unset or invalid is IGNORED (null) and the 244,800 native default stands.
 * @param {NodeJS.ProcessEnv} [env] @returns {number|null}
 */
function codexAutoCompactTokens(env = process.env) {
  const value = readIntFlag(CODEX_AUTOCOMPACT_TOKENS_FLAG, null, env);
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < CODEX_MIN_AUTOCOMPACT_TOKENS) return null;
  return value;
}

/**
 * The per-agent prompt diet. Empty on every harness when CTM_WORKER_PROMPT_DIET2=0
 * (default ON in source).
 *
 * The Claude branch also carries `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` when the
 * CTM_WORKER_CLAUDE_AUTOCOMPACT_PCT knob is set. The knob is a SEPARATE experiment flag, so it
 * applies even with the diet off -- but only to the Claude branch, never to another agent's.
 * @param {'claude'|'codex'} agent
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{env: object, settings: object, codexConfig: string[]}}
 */
function workerPromptDietArgs(agent, env = process.env) {
  const off = { env: {}, settings: {}, codexConfig: [] };
  if (agent !== 'claude' && agent !== 'codex') return off;
  const pct = agent === 'claude' ? claudeAutoCompactPct(env) : null;
  const compactionEnv = pct === null ? {} : { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(pct) };
  if (!promptDietEnabled(env)) return { env: compactionEnv, settings: {}, codexConfig: [] };
  if (agent === 'claude') {
    // Fresh objects every call: a caller may merge into them without touching the constant.
    return { env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...compactionEnv }, settings: {}, codexConfig: [] };
  }
  return { env: {}, settings: {}, codexConfig: ['-c', 'skills.include_instructions=false'] };
}

/**
 * The per-harness compaction threshold. Always `{ env, catalog }` so a caller can spread
 * whichever side its launch path understands: Codex reads `catalog.auto_compact_token_limit`
 * (codex-worker-model-catalog.js). Claude reads `env`, which now always carries
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW=<WORKER_CONTEXT_POLICY.claude.autoCompactWindow>` so the CLI
 * can never fall back to its own unknown-model default again.
 *
 * `CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS` (valid, >= 20,000) overrides the policy's
 * Codex limit; unset/invalid leaves the policy value exactly as it was (244,800 today). The
 * Claude side honours `CTM_WORKER_CLAUDE_AUTOCOMPACT_PCT` first, then the policy's
 * `autoCompactPct`.
 * @param {'claude'|'codex'} agent
 * @param {{codex?: {autoCompactTokenLimit?: number}, claude?: {autoCompactPct?: number|null, autoCompactWindow?: number|null}}} [policy]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{env: object, catalog: object}}
 */
function workerCompactionArgs(agent, policy = WORKER_CONTEXT_POLICY, env = process.env) {
  const source = policy && typeof policy === 'object' ? policy : WORKER_CONTEXT_POLICY;
  const codex = source.codex && typeof source.codex === 'object' ? source.codex : {};
  const claude = source.claude && typeof source.claude === 'object' ? source.claude : {};
  if (agent === 'claude') {
    const env2 = {};
    const pct = claudeAutoCompactPct(env);
    if (pct !== null) env2.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(pct);
    else if (claude.autoCompactPct !== null && claude.autoCompactPct !== undefined) {
      env2.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(claude.autoCompactPct);
    }
    if (claude.autoCompactWindow !== null && claude.autoCompactWindow !== undefined) {
      env2.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(claude.autoCompactWindow);
    }
    return { env: env2, catalog: {} };
  }
  const override = codexAutoCompactTokens(env);
  const limit = override !== null ? override : codex.autoCompactTokenLimit;
  return { env: {}, catalog: Number.isFinite(limit) ? { auto_compact_token_limit: limit } : {} };
}

module.exports = {
  WORKER_CONTEXT_POLICY,
  PROMPT_DIET_FLAG,
  CLAUDE_AUTOCOMPACT_PCT_FLAG,
  CODEX_AUTOCOMPACT_TOKENS_FLAG,
  CODEX_MIN_AUTOCOMPACT_TOKENS,
  workerPromptDietArgs,
  workerCompactionArgs,
};

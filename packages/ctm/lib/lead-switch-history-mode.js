'use strict';

// ONE history
// mode per transition — 'none' (this source lifetime has nothing to carry) or 'present' (today's
// behaviour) — decided ONCE before the switch claims its transition, carried on both recipes, and
// read back by every gate that used to re-derive (or silently assume) the answer.
//
// The rule that keeps this safe: 'none' is returned ONLY for a DEFINITE absence. The oracle is
// the same off-thread resume ladder park already consults (lib/park-fresh-relaunch.js
// `parkFindsNothingToResume`); a false answer, a thrown error, a timeout or an agent with no ladder
// all mean 'present'. "An unreadable store is not evidence that the conversation is gone"
// (superset-sh/superset#7144), so a flaky ladder can only cost a refusal, never a
// lost conversation. A recipe written before this change carries no `historyMode` key and reads as
// 'present' — byte-for-byte today's path.

const { extractResumeTarget } = require('./session-history');
const { parkFindsNothingToResume } = require('./park-fresh-relaunch');

const HISTORY_MODES = Object.freeze(['none', 'present']);
// The only two spellings a source recipe's `modelOrigin` may carry.
const MODEL_ORIGINS = Object.freeze(['observed', 'cli-default']);

/**
 * Resolve the SOURCE lifetime's history mode. NEVER throws: any error, rejection or timeout is
 * 'present'.
 *
 * @param {object} input
 * @param {'claude'|'codex'|string} input.agentType
 * @param {string} input.ctmSessionId
 * @param {string} input.jsonlPath        claude: the transcript path park would stat; codex: the rollout path or ''
 * @param {string} [input.resumeId]       the source provider thread id
 * @param {boolean} [input.resumeEvidence] true when park's own inputs already found a transcript/rollout ON DISK
 * @param {(query: object) => Promise<{ rung?: string }>} input.resolveRung  resolveResumeRungOffThread bound to dbPath
 * @returns {Promise<'none'|'present'>}
 */
async function resolveSourceHistoryMode({ agentType, ctmSessionId, jsonlPath, resumeId, resumeEvidence = false, resolveRung } = {}) {
  try {
    // A transcript/rollout file already on disk is proof there IS something to resume, so the ladder
    // is never consulted for it (park short-circuits the same way, lib/park-fresh-relaunch.js).
    if (resumeEvidence === true) return 'present';
    const nothingToResume = await parkFindsNothingToResume({ agentType, ctmSessionId, jsonlPath, resumeId, resolveRung });
    return nothingToResume === true ? 'none' : 'present';
  } catch {
    // HANDLE: an unreadable store, a rejected ladder or a timeout is never evidence of absence,
    // so the refusal side of every gate keeps today's behaviour.
    return 'present';
  }
}

/** Recipe read with the default: a missing or unknown key is 'present'. */
function recipeHistoryMode(recipe) {
  return recipe?.historyMode === 'none' ? 'none' : 'present';
}

/**
 * WHERE the source lifetime's model came from — recorded, never guessed.
 *
 * 'cli-default' means this source never named a model of its own: the mode is 'none' (nothing was
 * ever prompted) AND `cliDefaultModel` (captured by the runtime's `getSessionInfo`) proved an empty
 * `session.model_id`, no `--model`/`-m`/`--model=` in the captured launch argv and no
 * `session_lead_model` pin row. Rolling such a source back must relaunch the ORIGINAL argv and pass
 * NO one-shot model override at all, so the CLI's own default applies by construction (this module rejects
 * both substituting `cli_default` as `--model` and re-reading the CLI's config file).
 *
 * Everything else is 'observed' — today's meaning: the model was read from the session/argv, and a
 * rollback passes it as the one-shot override exactly as before. A recipe written before this change
 * carries no `cliDefaultModel`, so it reads 'observed'.
 */
function sourceModelOrigin(source) {
  return recipeHistoryMode(source) === 'none' && source?.cliDefaultModel === true ? 'cli-default' : 'observed';
}

/** The value of a Claude argv's `--session-id <id>` / `--session-id=<id>`, or '' when absent. */
function claudeSessionIdArg(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === '--session-id') return String(list[i + 1] || '');
    if (list[i].startsWith('--session-id=')) return list[i].slice('--session-id='.length);
  }
  return '';
}

/**
 * The single thread clause shared by the pre-park planner check and authorizeLiveTargetRestore
 * — one definition, so the two gates can never drift apart.
 *
 * For 'present' it is EXACTLY the historical conjunct: the plan must resume the target recipe's own
 * provider thread. For 'none' the plan must carry no resume selector at all, and a Claude plan's own
 * `--session-id` must name the target recipe's thread: that argv is what the fresh process is given,
 * so it is the thread its canonical owner will report.
 *
 * @returns {boolean}
 */
function targetThreadClause({ source, target, launchPlan } = {}) {
  const planThread = String(launchPlan?.resume?.sessionId || '');
  const targetThread = String(target?.providerThreadId || '');
  if (recipeHistoryMode(target) === 'present') return targetThread.length > 0 && planThread === targetThread;
  // A 'none' target recipe is only meaningful with a 'none' SOURCE: the mode is one fact per
  // transition, recorded twice.
  if (recipeHistoryMode(source) !== 'none') return false;
  if (planThread !== '') return false;
  if (extractResumeTarget(launchPlan?.agentType, launchPlan?.args || [])) return false;
  if (launchPlan?.agentType === 'claude') return targetThread.length > 0 && claudeSessionIdArg(launchPlan.args) === targetThread;
  // codex: the new thread id is unknown until the thread links, so the owner check after launch
  // binds it instead.
  return true;
}

module.exports = { HISTORY_MODES, MODEL_ORIGINS, resolveSourceHistoryMode, recipeHistoryMode,
  sourceModelOrigin, claudeSessionIdArg, targetThreadClause };

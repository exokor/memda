'use strict';

// The I/O half of the
// source-fidelity check. It fetches the corpus of what the calling session's family actually READ
// from CTM, makes ONE independent model call (a separate pass that sees only the fetched
// passages and the draft), and hands both to lib/source-check.js, which is where every classification
// and verification rule lives.
//
// The status vocabulary is exactly: ran / no_sources / skipped (set by the caller) / off /
// corpus_unavailable / judge_unavailable / judge_timeout. Every failure class is reported ONCE per
// reason with the error CLASS only (the memory/task-router.js:72-78 pattern): the message of a fetch
// or provider failure can carry a path or prompt text, and nothing here may log source or draft text.
//
// The flags, the corpus client and the model client are all resolved lazily, so this module stays
// loadable in a process that never checks a draft (and so a test can inject `deps` without a brain).

const envFlags = require('../lib/env-flags');
const {
  JUDGE_DEADLINE_MS,
  PHASE_MIN_MS,
  buildJudgePrompt,
  parseJudgeResult,
  composeEvidence,
} = require('../lib/source-check');

// The flag: default ON; `MEMDA_SOURCE_CHECK=0` turns the whole comparison off (status `off`).
function sourceCheckOn() {
  return envFlags.boolFlag('MEMDA_SOURCE_CHECK', true);
}

// Pattern (memory/task-router.js): one bounded line per reason, per PROCESS, error class only.
const _loggedReasons = new Set();
function logCatchOnce(reason, error) {
  if (_loggedReasons.has(reason)) return;
  _loggedReasons.add(reason);
  const cls = error && (error.code || error.name) ? String(error.code || error.name).slice(0, 40) : 'Error';
  console.error(`[source-check] catch (reason=${reason} class=${cls})`);
}

// The timer's own code, so the race's rejection is told apart from a provider failure by CODE only.
const JUDGE_TIMEOUT_CODE = 'source_check_judge_timeout';
// The corpus read's own timer code, told apart from a transport failure the same way — a read the
// CALLER's budget cut short is a `skipped_budget` outcome, not a corpus that could not be fetched.
const CORPUS_BUDGET_CODE = 'source_check_corpus_budget';

/**
 * The corpus client's own ceiling on one read, resolved LAZILY so this module never pulls the
 * transport in until a check actually runs (and so a test that injects `deps.fetchCorpus` never does).
 * `null` when the ceiling cannot be read — the caller's cap then stands alone.
 */
function corpusCeilingMs() {
  try {
    const mod = require('./source-corpus-client');
    const ceiling = Number(mod && mod.SOURCE_CORPUS_TIMEOUT_MS);
    if (Number.isFinite(ceiling) && ceiling > 0) return ceiling;
  } catch { /* expected: the client is optional here; a missing one just means no extra ceiling */ }
  return null;
}

/**
 * What the CALLER's deadline still leaves, read AT THE MOMENT THE PHASE STARTS. `null` when the
 * caller handed no deadline (today's behaviour: the phase runs on its own ceiling alone).
 *
 * The caller hands over the ABSOLUTE instant (`phaseDeadlineAt`), never a duration it measured
 * earlier: a duration resolved at the top of the evidence phase would still be spent in full by a
 * second phase that starts after the first one used most of it, and the two together would overshoot
 * the caller's deadline.
 */
function remainingMs(phaseDeadlineAt) {
  const deadline = Number(phaseDeadlineAt);
  if (!Number.isFinite(deadline) || deadline <= 0) return null;
  return deadline - Date.now();
}

/**
 * How long one phase may run -- its own ceiling, narrowed by what the caller still leaves.
 * `null` when the caller handed no deadline.
 */
function phaseCapMs(ownCeilingMs, remaining) {
  return remaining === null ? null : Math.min(ownCeilingMs, remaining);
}

/**
 * A phase the caller's deadline leaves under PHASE_MIN_MS is not started at all. The test is on
 * the CALLER's remaining time, never on the phase's own ceiling: a judge whose own deadline is 20 ms
 * (the `deps.deadlineMs` seam) is a phase that runs and times out, not one the caller skipped.
 */
function tooLate(remaining) {
  return remaining !== null && remaining < PHASE_MIN_MS;
}

/**
 * The corpus read, raced against the cap it was handed. `capMs === null` means no caller cap — the
 * read is awaited exactly as before (the client's own 30 s leash still applies). The timer is ALWAYS
 * cleared (finally), so a read that answers cannot leave a live handle behind.
 */
async function fetchCorpusWithCap(fetchCorpus, args, capMs) {
  if (capMs === null) return fetchCorpus(args);
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fetchCorpus({ ...args, timeoutMs: capMs })),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('source check corpus budget exceeded'), { code: CORPUS_BUDGET_CODE }));
        }, capMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A status-only evidence block: the same shape composeEvidence builds, with no comparison.
 * `reason` names WHICH branch produced a non-`ran` status -- a closed prefix plus the error's
 * `code` (never a message, which can carry a path or prompt text) -- and every other status carries ''.
 */
function statusEvidence(status, callerSessionId, reason = '') {
  return Object.assign(composeEvidence({ judge: null, corpus: { session_id: callerSessionId } }), { status, reason });
}

/**
 * The default corpus read: CTM's `POST /api/session/source-corpus` through the one authenticated
 * Memda -> CTM client. Resolved lazily so this module never pulls the transport in until
 * a check actually runs.
 */
async function defaultFetchCorpus({ ctmSessionId, draft, budgetChars, ownerTurns, ownerVerifyText }) {
  const client = require('./source-corpus-client');
  if (!client || typeof client.sourceCorpus !== 'function') {
    throw Object.assign(new Error('source-corpus-client has no sourceCorpus'), { code: 'corpus_client_unavailable' });
  }
  // The revision path asks for the family root's owner prompts (`owner_turns`) and, when the
  // caller's feedback is present, its verbatim proof (`owner_verify_text`). Both are omitted otherwise,
  // so a first-draft check's request body stays byte-identical to today's.
  return client.sourceCorpus({ ctmSessionId, draft, budgetChars, ownerTurns, ownerVerifyText });
}

/**
 * The reply text out of a provider `chat` response. Every adapter normalises `content` to ONE string
 * -- llm/anthropic/parts/02-create-anthropic.js:281 joins its text blocks
 * (`content: textParts.map((b) => b.text).join('\n') || null`), llm/openai.js:190 hands over
 * `normalized.content`, and the CLI adapters return `reply || null` (llm/claude-cli.js:270) -- and
 * llm/provider-response.js:16 defaults a missing one to ''. The raw block-array form is read here
 * too, so an adapter that ever hands back Anthropic's own `[{type:'text',text}]` still works; the
 * function is total (null, undefined, a number and `{}` all extract to ''), which is what makes an
 * unreadable reply a `judge_unavailable` status rather than a thrown TypeError.
 */
function extractReplyText(response) {
  const content = response?.content ?? response?.text;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

/**
 * The default judge call (skills/skill-executor.js:254-262): the configured default client and the
 * role model for `task: 'skill'`, ONE user message, no tools. Returns the reply text, never a
 * structured object -- parsing is lib/source-check.js's job.
 *
 * `temperature: 0` and `tools: []` are both accepted by every adapter: each guards its request with
 * `if (temperature != null) ...` (llm/openai.js:107, llm/deepseek.js:103, llm/zai.js:158,
 * llm/anthropic/parts/02-create-anthropic.js:225, llm/google.js:196) and `tools.length > 0`
 * (llm/openai.js:106, llm/anthropic/parts/02-create-anthropic.js:224), so an empty tool list simply
 * sends no `tools` key.
 */
async function defaultComplete(prompt) {
  const { getDefaultClient } = require('../llm/client');
  const { resolveRoleModel } = require('../llm/model-roles');
  const brain = require('../brain');
  const provider = getDefaultClient();
  const model = resolveRoleModel(brain, { task: 'skill' }).model;
  const response = await provider.chat({
    model,
    maxTokens: 2048,
    temperature: 0,
    messages: [{ role: 'user', content: prompt }],
    tools: [],
  });
  return extractReplyText(response);
}

/**
 * `JUDGE_DEADLINE_MS` is enforced by racing the call against a timer; the timer is ALWAYS
 * cleared (finally), so a slow judge cannot leave a live handle behind.
 */
async function completeWithDeadline(prompt, complete, deadlineMs) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => complete(prompt)),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('source check judge deadline exceeded'), { code: JUDGE_TIMEOUT_CODE }));
        }, deadlineMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run the check for one draft.
 *
 * @param {{draft:string, callerSessionId?:string,
 *   disputed?:Array<{claim:string, reason:string}>|null,
 *   phaseDeadlineAt?:number,
 *   deps?:{fetchCorpus?:Function, complete?:Function, deadlineMs?:number, budgetChars?:number}}} args
 *   `deps` is the TEST SEAM and is never read from tool arguments. `phaseDeadlineAt` is the absolute
 *   deadline: EACH phase derives its own cap from it when that phase starts (`Math.min(<its own
 *   ceiling>, phaseDeadlineAt - now)`), and a phase with less than PHASE_MIN_MS left is not started at
 *   all -- `skipped_budget`, with the caller naming the phase it gave up on.
 * @returns {Promise<object>} the `evidence` block, whose `status` is one of the declared values.
 */
async function runSourceCheck({
  draft = '', callerSessionId = '', disputed = null, deps = {},
  phaseDeadlineAt = null,
} = {}) {
  if (!sourceCheckOn()) return statusEvidence('off', callerSessionId);
  // No caller identity means no family to rebuild, so no corpus call is made at all.
  if (!callerSessionId) return statusEvidence('corpus_unavailable', callerSessionId, 'no_caller_session');

  const fetchCorpus = typeof deps.fetchCorpus === 'function' ? deps.fetchCorpus : defaultFetchCorpus;
  // What the caller leaves is read HERE, when the phase starts -- not when the caller entered
  // this function.
  const corpusRemaining = remainingMs(phaseDeadlineAt);
  if (tooLate(corpusRemaining)) return statusEvidence('skipped_budget', callerSessionId);
  const corpusCap = phaseCapMs(corpusCeilingMs(), corpusRemaining);
  let corpus;
  try {
    corpus = await fetchCorpusWithCap(fetchCorpus, { ctmSessionId: callerSessionId, draft, budgetChars: deps.budgetChars }, corpusCap);
  } catch (error) {
    // The CALLER's budget cut the read short -- a budget outcome, reported as such rather than as
    // a corpus that could not be fetched. Nothing here is logged as a failure.
    if (error && error.code === CORPUS_BUDGET_CODE) return statusEvidence('skipped_budget', callerSessionId);
    // REPORT: a corpus read that throws is a transport/session failure, not an empty corpus.
    logCatchOnce('corpus_fetch_failed', error);
    return statusEvidence('corpus_unavailable', callerSessionId, `fetch_threw:${error && error.code || 'error'}`);
  }
  if (!corpus || typeof corpus !== 'object' || corpus.ok === false) {
    logCatchOnce('corpus_unavailable', { code: corpus?.reason || 'corpus_unavailable' });
    const reason = corpus && typeof corpus === 'object'
      ? `corpus_not_ok:${corpus.reason || 'unknown'}`
      : 'malformed';
    return statusEvidence('corpus_unavailable', callerSessionId, reason);
  }

  const view = { ...corpus, session_id: callerSessionId };
  const passages = Array.isArray(view.passages) ? view.passages : [];
  // Nothing the session read resembles this draft -> `no_sources`, and the judge is not
  // called at all (the number check still runs over the scanned passages it was handed).
  if (passages.length === 0) {
    return Object.assign(composeEvidence({ judge: null, corpus: view, disputed }), { status: 'no_sources' });
  }

  const complete = typeof deps.complete === 'function' ? deps.complete : defaultComplete;
  // The judge's own deadline (`deps.deadlineMs` seam, else 45,000 ms), narrowed by what the
  // caller's deadline STILL leaves at this moment -- the corpus read above has already spent its part.
  // A judge the caller's cap cut short is still a `judge_timeout` (the phase ran); a judge with less
  // than PHASE_MIN_MS left is not started at all, and that IS named in `skipped_phases`.
  const ownDeadlineMs = Number.isFinite(deps.deadlineMs) && deps.deadlineMs > 0 ? deps.deadlineMs : JUDGE_DEADLINE_MS;
  const judgeRemaining = remainingMs(phaseDeadlineAt);
  if (tooLate(judgeRemaining)) return statusEvidence('skipped_budget', callerSessionId);
  const judgeCap = phaseCapMs(ownDeadlineMs, judgeRemaining);
  const deadlineMs = judgeCap === null ? ownDeadlineMs : judgeCap;
  let judge = null;
  try {
    const reply = await completeWithDeadline(buildJudgePrompt({ passages, draft }), complete, deadlineMs);
    judge = parseJudgeResult(reply);
  } catch (error) {
    const timedOut = error && error.code === JUDGE_TIMEOUT_CODE;
    logCatchOnce(timedOut ? 'judge_timeout' : 'judge_failed', error);
    return Object.assign(composeEvidence({ judge: null, corpus: view, disputed }), {
      status: timedOut ? 'judge_timeout' : 'judge_unavailable',
    });
  }
  if (!judge) {
    // REPORT: the judge answered, but not with a JSON object this module can read.
    logCatchOnce('judge_parse_failed', { code: 'unparseable_judge_reply' });
    return Object.assign(composeEvidence({ judge: null, corpus: view, disputed }), { status: 'judge_unavailable' });
  }
  return composeEvidence({ judge, corpus: view, disputed });
}

module.exports = {
  sourceCheckOn,
  runSourceCheck,
  evidenceForStatus: statusEvidence,
  extractReplyText,
  JUDGE_DEADLINE_MS,
  // The revision runner reuses this module's judge seam (the timer race) and its default
  // client / corpus reader, so the two checks make the same kind of call through one definition.
  completeWithDeadline,
  defaultComplete,
  defaultFetchCorpus,
  JUDGE_TIMEOUT_CODE,
};

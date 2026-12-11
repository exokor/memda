'use strict';
const S = require('../state');
const openBrain = require('../parts/01-open-brain');
const pyesClass = require('../parts/02-yes-class');
const DEFAULT_N = 83;
const DEFAULT_SEED = 1;
const DEFAULT_MAX_REQUESTS = 90;
const D6_KAPPA_FLOOR = 0.6;
const MIN_CHECK_N = 40;
const SAMPLE_RATE_MIN = 0.10;
const SAMPLE_RATE_MAX = 0.20;
const DEFAULT_MIN_PER_LABEL = 150;
const DEFAULT_SPEND_CAP_USD = 5;
const DEFAULT_DAYS = 7;
const DEFAULT_CI_RESAMPLES = 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120000;
const PROGRESS_EVERY = 10;
const EST_CHARS_PER_TOKEN = 4;
const EST_USD_PER_1K_TOKENS = 0.01;
const CROSS_MAX_TOKENS = 800;
const CROSS_NEED_MAX_TOKENS = 200;
const DEFAULT_JUDGE_METHOD = 'single';



// The repeatable, READ-ONLY blind judge check.
//
// RULE: a judge may become the TARGET READER only after a BLIND check of at least
// 40 notes in which its relevant-vs-not kappa against the blind labels is at least 0.6 AND it is the
// higher of the two judges. The check that sets today's target is a repeatable set of
// scripts under this tool; this CLI is their
// tracked, generic port — it carries no path, id, model name or install-specific vocabulary — and
// it must be run BEFORE a judge-card or rubric change lands.
//
// FOUR MODES (plus calibration):
//   --build --since <ISO Z> [--until <ISO Z>] --out <dir> [--n 83] [--seed <s>] [--rubric <v>]
//       Packet rows {item, prompt, reply, next_prompt, note}: an opaque sequential `item`, the turn's
//       own text and the note the judge card would show — and NOTHING else (no id, rank, score,
//       verdict, judge or rubric field). Key rows {item, receipt_id, note_id, primary, cross?} hold
//       the stored primary verdict and, once `--cross` has run, the cross label.
//   --cross --out <dir> [--max-requests 90]
//       Per-pair cross labels through the judge's own `resolveCrossJudgeModel` / `crossAskModel`
//       path, written into the key as `cross`. Stops at `--max-requests`. Never writes the brain.
//   --score --out <dir> --labels <file.jsonl> [--labels <file2.jsonl>]
//       Prints each reader's relevant-only rate with a Wilson 95% interval, each judge's 4-way and
//       relevant-vs-not agreement and kappa against the blind labels, the side-with counts on the
//       primary-vs-cross disagreements, and the verdict for the target reader (primary).
//   --calibrate --sample-rate 0.15 [--labels …] [--min-per-label 150] [--spend-cap-usd 5] [--days 7]
//       [--dry-run] [--json]
//       Judge-calibration run: sample 10–20% per label over the window, print the spend
//       estimate BEFORE the first request, re-grade each sampled item blind with the cross judge and
//       report Cohen's κ with a bootstrap 95% CI per label — counts only (no id, prompt or note text).
//
// EXIT: 0 report printed · 2 usage · 3 fails for the current target reader · 4 refused before any
// provider request (`cross_judge_unset` / `spend_cap_exceeded` / bad `--cross-model`) · 5 aborted
// mid-flight (`served_model_mismatch` / `cross_provider_fatal` / `cross_provider_unstable`)
// (1 on an unexpected internal error).
// The brain is opened READ-ONLY (`{readonly:true, fileMustExist:true}`; journal_mode is never set) and
// no database is ever written.
//
// (live-install fix): the READ-ONLY brain open must NOT go through the brain singleton's
// `initReadonlyDb` (`packages/agent/brain.js`), whose `_assertDevBrainDbPathIsNotPrimary` refuses a
// live-data-shaped dir for a role-less/CTM-role process (`packages/agent/lib/live-data-role-guard.js`).
// `--build` therefore opens the file through the SAME sanctioned raw opener the other offline eval
// CLIs share (`openReadonly` in `packages/agent/bin/memory-usage-report.js`, reused by
// `packages/agent/bin/note-merge-report.js`) and needs nothing from the brain module. `--cross` still needs
// the brain MODULE (its cross model comes from the store's own `model_defaults` rows via
// `llm/model-roles.js`), so it keeps the guarded module open — see `openBrainModuleReadonly`.




// The judge's OWN readers/parsers (never a second copy): RUBRIC_VERSION, BOUNDS, `readTurn`,
// `noteTextForJudge`, the cross-pass seams and the empty skip counters.
S.judge = require('../../../memory/memory-judge');
// The one target label predicate — `relevant` alone.
{ const __split_t = require('../../../memory/memory-relevance-rubric'); S.isTargetRelevant = __split_t.isTargetRelevant; S.RELEVANCE_LABELS = __split_t.RELEVANCE_LABELS; }
// The report's existing Wilson helper (never a second implementation).
{ const __split_t = require('../../../memory/memory-gonogo-coverage'); S.wilsonInterval = __split_t.wilsonInterval; }
{ const __split_t = require('../../../lib/ctm-data-dir'); S.resolveCtmDataDir = __split_t.resolveCtmDataDir; }
{ const __split_t = require('../../../lib/brain-owner-env'); S.defaultBrainDbPath = __split_t.defaultBrainDbPath; }
{ const __split_t = require('../../../memory/ctm-session-context'); S.CTM_DB_FILENAME = __split_t.CTM_DB_FILENAME; }

// 4 = a run refused before any provider request (`cross_judge_unset`, `spend_cap_exceeded`, a bare or
// unknown `--cross-model`), 5 = a run ABORTED mid-flight on a served-model mismatch or a fatal/unstable
// cross provider — distinct from a verdict (3) and from argument misuse (2). Every abort writes the
// partial report (to `--out` when given) with `aborted: <code>` and keeps the checkpoint.
S.EXIT = Object.freeze({ ok: 0, usage: 2, fail: 3, refused: 4, aborted: 5 });
// The one directory the private artifacts may live under (an install's `<data dir>/eval/`).





// A fixed default seed keeps the selection reproducible run to run (a rubric change is measured on the
// SAME items); the value actually used is always recorded in `manifest.json` and printed.


// Two numbers, in ONE place so the verdict, the print and the tests cannot drift.


S.BINARY_LABELS = Object.freeze(['R', 'N']);

// ── Calibration constants ────────────────────────────────────────────────────────────
// The four labels a calibration run may re-grade blind. `needed`/`needed_first` are turn-level labels
// on `memory_judgments` (the `note_id=''` row); `relevance_inject`/`relevance_shadow` are note-level
// relevance labels on the two arms. The binary collapse each label is scored under is `yesClass` below.
S.CALIBRATION_LABELS = Object.freeze(['needed', 'needed_first', 'relevance_inject', 'relevance_shadow']);
S.NEED_LABELS = Object.freeze(['needed', 'needed_first']);
// A model study samples 10–20% and then stops.


// ARES floor, the spend cap and the run window — the defaults.




// ── crash-safe calibration ────────────────────────────────────────────────────────────────
// Per-request deadline (a hung call must not eat the run), the progress cadence, and the checkpoint
// file's header tag. `REQUEST_TIMEOUT` is the sentinel a deadline resolves to (never a provider value).



S.REQUEST_TIMEOUT = Symbol('blind_check_request_timeout');
// No route price is exposed to this CLI, so the estimate prices a char/4 token proxy at this
// documented, deliberately conservative per-1k-token constant.


// Mirrors of `memory-judge.js`'s cross-pass call parameters (MAX_TOKENS/TIMEOUT_MS :84-85, the need
// call's ceiling :171) — this file never picks a model or route of its own.



// A thinking model budgets part of `max_tokens` for its thinking, so a
// 800/200 ceiling can truncate the JSON answer. `--cross-max-tokens N` raises BOTH ceilings for a run;
// `completeForRole` then clamps every call to `MAX_COMPLETION_TOKENS` (llm/model-roles.js:87, 4096), so a
// larger value is silently capped THERE — this file never picks a token budget on its own. A truncated
// answer (`stopReason === 'max_tokens'`) or an empty one is counted under `unparsed` and dropped like any
// other unparseable answer.

S.USAGE = 'usage: node packages/agent/bin/memory-judge-blind-check.js <--build|--cross|--score|--calibrate> --out <dir>\n'
  + '  --build --since <ISO Z> [--until <ISO Z>] [--n 83] [--seed 1] [--rubric <v>] [--judge-method single|agentic]\n'
  + '  --cross [--max-requests 90]\n'
  + '  --score --labels <file.jsonl> [--labels <file2.jsonl>]\n'
  + '  --calibrate [--brain <brain.db>] [--ledger <task-manager.db>] --sample-rate 0.15 \\\n'
  + '      [--labels needed,needed_first,relevance_inject,relevance_shadow] [--min-per-label 150] \\\n'
  + '      [--max-per-label N] [--cross-model <provider>:<model>] [--cross-max-tokens N] \\\n'
  + '      [--price-in-usd-per-mtok X] [--price-out-usd-per-mtok Y] \\\n'
  + '      [--spend-cap-usd 5] [--days 7] [--seed 1] [--request-timeout-ms 120000] \\\n'
  + '      [--checkpoint <file.jsonl>] [--out <file.json>] [--probe] [--dry-run] [--json]\n'
  + '  --out must resolve under the data dir\'s eval/ folder (build/cross/score); exit 0 report, 2 usage,\n'
  + '  3 fails, 4 run refused before any request (cross_judge_unset / spend_cap_exceeded / bad\n'
  + '  --cross-model), 5 run aborted mid-flight (served_model_mismatch / cross_provider_fatal /\n'
  + '  cross_provider_unstable).';

// ── small pure helpers ───────────────────────────────────────────────────────────────────────────

S.round1 = (x) => Math.round(x * 10) / 10;
S.round3 = (x) => Math.round(x * 1000) / 1000;
S.round4 = (x) => Math.round(x * 10000) / 10000;
S.round6 = (x) => Math.round(x * 1e6) / 1e6;

/** `relevant` vs not-relevant, the binary target collapse. */
S.bin = (label) => (S.isTargetRelevant(label) ? 'R' : 'N');

// ── argv ─────────────────────────────────────────────────────────────────────────────────────────

S.VALUE_FLAGS = Object.freeze({
  '--since': 'since', '--until': 'until', '--out': 'out', '--n': 'n',
  '--seed': 'seed', '--rubric': 'rubric', '--max-requests': 'maxRequests',
  // Which judge to sample — `single` (default, today's behaviour) or `agentic` (the delivered judge).
  '--judge-method': 'judgeMethod',
  // Calibration.
  '--brain': 'brain', '--ledger': 'ledger', '--sample-rate': 'sampleRate',
  '--min-per-label': 'minPerLabel', '--spend-cap-usd': 'spendCapUsd', '--days': 'days',
  // The capped per-label sample, the explicit cross judge, the raised
  // thinking-model ceiling and the two per-Mtok prices.
  '--max-per-label': 'maxPerLabel', '--cross-model': 'crossModel', '--cross-max-tokens': 'crossMaxTokens',
  '--price-in-usd-per-mtok': 'priceInUsdPerMtok', '--price-out-usd-per-mtok': 'priceOutUsdPerMtok',
  // The crash-safe checkpoint file, the per-request deadline, and the one-call provider probe.
  '--checkpoint': 'checkpoint', '--request-timeout-ms': 'requestTimeoutMs',
});
S.MODE_FLAGS = Object.freeze(['--build', '--cross', '--score', '--calibrate']);

/** The default judging method — the single-call judge, so an unflagged run keeps today's rows. */


// ── crash-safe checkpoint + per-request deadline (calibrate only) ──────────────────────────
// `--checkpoint <file>` appends one counts-only JSON line per FINISHED sampled item (its position in
// the seeded sample, primary, cross label or null, request count, tokens, usd). Line 1 is a header
// pinning the run; a mismatch refuses (exit 4). On resume the header's window is reused, done items
// are skipped, and `spent`/`requests` seed from the lines — a killed run keeps what it paid for.
S.CHECKPOINT_MATCH_KEYS = Object.freeze(['seed', 'labels', 'sample_rate', 'min_per_label', 'max_per_label', 'days', 'cross_model']);

if (S.__require.main === S.__module) {
  pyesClass.main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`memory-judge-blind-check: ${(error && error.message) || error}\n`);
    process.exitCode = 1;
  });
}

S.__module.exports = {
  EXIT: S.EXIT,
  USAGE: S.USAGE,
  DEFAULT_N,
  DEFAULT_SEED,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_JUDGE_METHOD,
  D6_KAPPA_FLOOR,
  MIN_CHECK_N,
  // Calibration constants and pure helpers.
  CALIBRATION_LABELS: S.CALIBRATION_LABELS,
  SAMPLE_RATE_MIN,
  SAMPLE_RATE_MAX,
  DEFAULT_MIN_PER_LABEL,
  DEFAULT_SPEND_CAP_USD,
  DEFAULT_DAYS,
  DEFAULT_CI_RESAMPLES,
  EST_CHARS_PER_TOKEN,
  EST_USD_PER_1K_TOKENS,
  CROSS_MAX_TOKENS,
  CROSS_NEED_MAX_TOKENS,
  // Checkpoint + per-request deadline seams.
  DEFAULT_REQUEST_TIMEOUT_MS,
  PROGRESS_EVERY,
  REQUEST_TIMEOUT: S.REQUEST_TIMEOUT,
  checkpointHeader: pyesClass.checkpointHeader,
  checkpointMatches: pyesClass.checkpointMatches,
  readCheckpoint: pyesClass.readCheckpoint,
  appendCheckpoint: pyesClass.appendCheckpoint,
  withRequestTimeout: pyesClass.withRequestTimeout,
  openCalibrationBrain: openBrain.openCalibrationBrain,
  parsePriceOpt: pyesClass.parsePriceOpt,
  estimateLabelUsd: pyesClass.estimateLabelUsd,
  callCostUsd: pyesClass.callCostUsd,
  usageTokens: pyesClass.usageTokens,
  parseArgs: openBrain.parseArgs,
  evalRoot: openBrain.evalRoot,
  isUnderEval: openBrain.isUnderEval,
  resolveOutDir: pyesClass.resolveOutDir,
  cohenKappa: openBrain.cohenKappa,
  consensusLabels: openBrain.consensusLabels,
  rateOf: openBrain.rateOf,
  scoreBlindCheck: openBrain.scoreBlindCheck,
  formatReport: openBrain.formatReport,
  sampleChronologicalStratified: openBrain.sampleChronologicalStratified,
  blindNoteText: openBrain.blindNoteText,
  memoryTypeOf: openBrain.memoryTypeOf,
  readJudgedVerdicts: openBrain.readJudgedVerdicts,
  readJsonl: openBrain.readJsonl,
  writeJsonl: openBrain.writeJsonl,
  // Calibration.
  yesClass: pyesClass.yesClass,
  normalizeCalibrationLabels: pyesClass.normalizeCalibrationLabels,
  sampleSizeFor: pyesClass.sampleSizeFor,
  sampleIndices: pyesClass.sampleIndices,
  kappaBinary: pyesClass.kappaBinary,
  confusionOf: pyesClass.confusionOf,
  bootstrapKappaCi: pyesClass.bootstrapKappaCi,
  kappaStats: pyesClass.kappaStats,
  estimateCharsPerItem: pyesClass.estimateCharsPerItem,
  readEligibleItems: pyesClass.readEligibleItems,
  formatCalibrationReport: pyesClass.formatCalibrationReport,
  // The `--cross-model` pin validation, the served-model check and the one provider
  // error classifier seam.
  isCompoundPin: pyesClass.isCompoundPin,
  enabledRegistryIdsForModelId: pyesClass.enabledRegistryIdsForModelId,
  enabledCompoundPin: pyesClass.enabledCompoundPin,
  servedPinMismatch: pyesClass.servedPinMismatch,
  providerErrorType: pyesClass.providerErrorType,
  FATAL_PROVIDER_TYPES: pyesClass.FATAL_PROVIDER_TYPES,
  TRANSIENT_PROVIDER_TYPES: pyesClass.TRANSIENT_PROVIDER_TYPES,
  TRANSIENT_ABORT_AT: pyesClass.TRANSIENT_ABORT_AT,
  main: pyesClass.main,
};
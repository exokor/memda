'use strict';

// The WRITER of the frozen private labelled set. Its reader is
// `eval/memory-replay/corpus.js#loadFrozen`, and this module's layout is exactly what that reader
// parses (manifest.json + the four JSONL files), so the two cannot drift.
//
// WHAT A SET IS. One turn record per eligible CTM ledger turn, carrying
//   * the pool of candidate notes the ledger recorded for it — the delivered `inject` row ids plus the
//     `shadow` sibling's ids, deduped and capped at POOL_DEPTH ("the ledger keeps injected
//     plus at most 5 shadow ids", so a full pool is 5 + 5 = 10);
//   * per-note gold labels for the WHOLE pool from the rubric-current judge, the cross judge and any
//     imported blind labels;
//   * a turn-level `needed` in {yes,no,unclear}, so abstention (M3) has negatives.
//
// PRIVATE STAYS PRIVATE. The set lives under the Memda data dir
// (`eval/memory-recall-set/<set_id>/`, dirs 0700, files 0600); it refuses any target inside a git work
// tree (exit 3); and its summary prints counts, ids and hashes only — never a prompt or a note.
//
// READ-ONLY UPSTREAM. The ledger and the brain are opened read-only by the bin
// (`bin/memory-retrieval-replay.js#readLedgerRows`' own `openCtmDb` pattern, and the brain's
// `initReadonlyDb`); this module only ever consumes rows it is handed.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { resolveCtmDataDir } = require('../../lib/ctm-data-dir');
const { isGitRepositoryMarker } = require('../../tools/project-detector');
const judge = require('../../memory/memory-judge');
// The planner's OWN abstain predicate (`memory-planner.js#plannerAbstains` —
// `declined`, or a `fallback_*` while the fallback-abstain flag is on), so the declined class is read
// from the one place that defines it rather than re-spelled here.
const { plannerAbstains } = require('../../memory/memory-planner');
const judgeReview = require('../../bin/memory-judge-review');
const { RECALL_K, replayTurn } = require('./runner');
// The client → reader registry's readable set. The turn reader the bin injects goes through
// CTM's own route, which dispatches on the row's client through this same registry; the freezer only
// needs the SET, so a row whose client nobody can read is dropped as `unjoinable_client` rather than
// silently stamped `claude` (the "Codex rows" rule). memda → CTM is allowed by
// lint/dependency-rules.json (runner.js already requires packages/ctm/lib/agent-memory-broker).
const { READABLE_CLIENTS } = require('@memda/ctm/lib/memory-injection-turn-codex');
// The PRODUCTION turn gate, imported from the module `runner.js` itself imports it from — never
// re-implemented — so a turn the set marks `skipped` is exactly a turn production leaves alone.
const { memoryTurnGate } = require('@memda/ctm/lib/memory-turn-gate');
// The platform seam's portable mode pin (`packages/shared/platform/secure-fs.js` — the seam column the
// platform-seam ratchet names for its pattern 5, "chmod call").
// POSIX: one plain mode set on the path;
// win32: no call when the mode only clears the read-only bit. A create-time mode is masked by the
// process umask, so this pin after the write is what makes every set file land at its own mode.
const { chmodPortable } = require('@memda/shared/platform/secure-fs.js');

// ── the named constants, each with its source ─────────────────────────────────────────────────────
// "each turn carries per-note gold labels for every pooled note (pool depth POOL_DEPTH=10)".
const POOL_DEPTH = 10;
// The shadow sibling is bounded by the broker's recall limit — the ONE mirrored
// production constant, imported (the runner already documents RECALL_LIMIT as module-local).
const POOL_SHADOW_CAP = RECALL_K;
// "MIN_SPLIT_N = CLAIM_N = 100 scored turns"; the exit 2 is "too few turns (below
// 2×MIN_SPLIT_N)" — the whole set short of two full splits.
const MIN_SPLIT_N = 100;
// "blind labels on a stratified card sample of at least LABEL_CARDS=80 cards (the precision-80
// card count)".
const LABEL_CARDS = 80;
// The CLI defaults.
const DEFAULT_SINCE_DAYS = 14;
const DEFAULT_TARGET_TURNS = 400;
const DEFAULT_DECLINED_SHARE = 0.25;
// The GATE stratum's share of the target. Most delivered ledger turns never reach the
// planner/verifier under the production gate (`runner.js#replayTurn` calls `memoryTurnGate` FIRST), so a
// set sampled on the delivered axis alone would hold mostly turns on which the recall path is never
// exercised — a planner-off or verifier-off run would change nothing on them. The need decision (M3)
// needs turns the current system correctly leaves alone, and 25% mirrors `DEFAULT_DECLINED_SHARE`'s
// rationale; like it, this share is fitted on NO split.
const DEFAULT_GATED_SHARE = 0.25;
// The two values `memoryTurnGate(...).recall` projects onto: a gated turn never recalls.
const GATE = Object.freeze({ pass: 'pass', skipped: 'skipped' });
// The split salt is a fixed, content-blind constant recorded in the manifest, so a later
// run can prove it used the same split. There is no flag for it and it is never fitted.
const SPLIT_SALT = 'memory-recall-set';
// The default output root: `<dataDir>/eval/memory-recall-set/<set_id>`. The data dir is the
// resolver the repo's other bins use (bin/running-facts-baseline.js, bin/episode-recurrence-census.js,
// bin/note-merge-report.js all require lib/ctm-data-dir#resolveCtmDataDir); its default is ~/.memda/data.
const SET_DIR_SEGMENTS = ['eval', 'memory-recall-set'];
// "dirs mode 0700 and files 0600".
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
// Exit codes.
const EXIT = Object.freeze({ ok: 0, error: 1, tooFewTurns: 2, refusedPath: 3 });
// The closed set of drop reasons the manifest reports. The freeze FAILS CLOSED:
// a turn is frozen only when its replay recorded the planner and verifier answers, every
// pooled note carries a judge AND a cross label, and the turn has a gold `needed`. Anything less is
// dropped with its own reason instead of frozen unlabelled.
const DROP_REASONS = Object.freeze({
  unjoinable: 'unjoinable', noText: 'no_text', rubricMismatch: 'rubric_mismatch',
  replayError: 'replay_error', judgeError: 'judge_error', crossError: 'cross_error',
  unlabelled: 'unlabelled', unjoinableClient: 'unjoinable_client',
});
// The systematic-failure probe. Ten turns, each failing with the SAME error class — ANY
// seam — from the very start of a run, is a configuration fault (a missing credential, an unset model
// row) rather than sampling noise, so the run aborts with exit 1 naming the class and the seams seen
// instead of grinding through 500 doomed calls. Requiring one SEAM missed a run whose planner and
// judge both died of the same auth error and never aborted; the class is the shared cause, not the seam.
// Ten is the smallest count a transient provider blip cannot plausibly fill at the start of a run.
const ABORT_PROBE_N = 10;
// The error CLASS a response carries when a provider FALLBACK chain answered instead of the
// task's own row (`completeForRole`'s `fallbackFrom`, non-null). Such a response is NOT that judge's
// label — it is another model's answer — so the turn fails closed with this class.
const SERVED_BY_FALLBACK = 'served_by_fallback';
// The error CLASS an empty first reply carries. Mirrors `memory-judge.js#askJudge`: an empty
// reply earns NO re-ask (the provider rejects it locally) and is `empty`, never `not_json`.
const EMPTY_REPLY = 'empty';
// The marker a SHADOW-ONLY row carries — the verifier withheld every candidate, so
// the turn injected nothing and the delivery path wrote no `inject` row. Such a row is stratified into
// the declined class and its withheld ids are its pool.
const WITHHELD_TURN_CLASS = 'withheld';
// The repository-scope sources `scope_source` reports: the turn's own delivered notes, its
// session's notes, both-ambiguous, or none.
const SCOPE_SOURCES = Object.freeze(['delivered_notes', 'session_notes', 'none', 'ambiguous']);
// The CLOSED set of sources the turn's PORTABLE repository identity (`memory_repository_source`)
// is derived from, and the manifest bucket names. A session's identity is a property of the SESSION, and
// every native memory-file row delivered to it carries the same
// `metadata_json.native_proof.memory_repository_id`, so the id is recoverable OFFLINE from the ledger
// alone: `session_native_proof` (exactly one id over the session's delivered native rows), `ambiguous`
// (more than one) or `none` (no delivered native row). Named here so neither the writer nor the manifest
// re-spells a literal.
const MEMORY_REPOSITORY_SOURCES = Object.freeze({
  proof: 'session_native_proof', ambiguous: 'ambiguous', none: 'none',
});
// The one extraction method a native memory-file row carries; `knowledge-search.js#buildScopeFilterSql`
// gates BOTH its native branches on it, so a proof read from any other row is not this identity.
const NATIVE_EXTRACTION_METHOD = 'memory-file';
// The chunk size of the proof read. The ids come from every delivered ledger row in the window (very
// many on a real run), so one statement per id is out; a single statement over the whole set would press
// SQLite's bound-parameter limit, so the read is batched — a bounded number of statements, never one per
// note.
const PROOF_READ_CHUNK = 500;
// A bound on how many receipts the manifest lists per reason; the counts are always exact.
const DROPPED_TURN_LIMIT = 500;
// The eval-side judging call bounds (maxTokens 900, timeoutMs 60000) — declared HERE, in the eval
// LIBRARY, and the ONE place they are written: `bin/memory-retrieval-replay.js#judgeRecord` imports this
// pair, because a bin is not a library's source of truth. `memory/memory-judge.js` does not export its
// own MAX_TOKENS/TIMEOUT_MS and this lane must not edit that file, so the eval-side pair lives here.
const JUDGE_MAX_TOKENS = 900;
// The freezer's OWN judge-card version.
// The per-pool card judgePool builds is the rubric-2 card; memory-judge.js#RUBRIC_VERSION moves when the
// LIVE judge's card changes (rubric 3 = a per-turn card), and this card does not move with it. Frozen
// labels are therefore stamped with this pin, never with judge.RUBRIC_VERSION. Raise it only when this
// file's card (judgePool's buildCard + RUBRIC call) changes.
const FREEZE_CARD_VERSION = 2;
const JUDGE_TIMEOUT_MS = 60000;

// ── the split ───────────────────────────────────────────────────────────────────────────

/**
 * The stable hash, `eval/eval-splits.js:41#shortHash`'s own definition (the reuse table names that
 * file as its source). It is REPRODUCED here rather than required: `packages/agent/eval/eval-splits.js` routes
 * to the PERSONAL destination while this module routes to `oss` (the export routing registry), and an
 * oss-routed module may not require a personal one (the export staged-route check). Same three
 * operations — sha256 hex, first 16 chars — so a split is bit-identical to the personal helper's.
 */
function shortHash(value = '') {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

/**
 * `split = shortHash(salt + session_key)` parity, so the split is session-clustered and stable: every
 * turn of one session lands in the same split, and the same salt reproduces it.
 *
 * @param {string} salt the manifest's `split_salt`
 * @param {string} sessionKey the turn's session cluster
 * @returns {'tune'|'holdout'}
 */
function splitFor(salt, sessionKey) {
  const hash = shortHash(`${salt}${sessionKey === null || sessionKey === undefined ? '' : String(sessionKey)}`);
  return Number.parseInt(hash.slice(-1), 16) % 2 === 0 ? 'holdout' : 'tune';
}

// ── path safety ─────────────────────────────────────────────────────────────────

/**
 * True when `dir` is inside a git work tree. The rule is "`git -C <dir> rev-parse` succeeds →
 * refuse"; this is the same test WITHOUT spawning a child: a work tree always carries a `.git`
 * entry on its root (a directory for a normal checkout, a FILE for a linked worktree like this one, or a
 * submodule), so walking the ancestors for one is equivalent — and the freezer spawns
 * nothing (nothing to register with tools/register-stabilization-surfaces.js). The entry must be a REAL
 * repository marker by git's own rule (project-detector's isGitRepositoryMarker): a stray EMPTY
 * `/tmp/.git` (seen in the field) is not one, so git would succeed outside it and so must we.
 */
function isInsideGitWorkTree(dir) {
  let current = path.resolve(dir);
  for (;;) {
    if (isGitRepositoryMarker(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** The default set directory for a set id, from the repo's data-dir resolver. */
function defaultSetDir(setId, { env = process.env } = {}) {
  return path.join(resolveCtmDataDir(env), ...SET_DIR_SEGMENTS, setId);
}

/** The default set id when none is given: date-stamped and content-blind (generic, never owner data). */
function defaultSetId(now = Date.now()) {
  return `set-${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}`;
}

// ── the pool ─────────────────────────────────────────────────────────────────────────────

/**
 * The turn's candidate pool: the delivered `inject` ids followed by the `shadow` ids, deduped in
 * first-seen order and capped at POOL_DEPTH. Both halves are already bounded by the producer, so a full
 * pool is 5 + 5.
 *
 * @returns {string[]}
 */
function poolFor(injectedIds, shadowIds, depth = POOL_DEPTH) {
  const cap = Number.isSafeInteger(depth) && depth > 0 ? depth : POOL_DEPTH;
  const injected = (Array.isArray(injectedIds) ? injectedIds : []).slice(0, RECALL_K);
  const shadow = (Array.isArray(shadowIds) ? shadowIds : []).slice(0, POOL_SHADOW_CAP);
  const seen = new Set();
  const pool = [];
  for (const id of [...injected, ...shadow]) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    pool.push(id);
    if (pool.length >= cap) break;
  }
  return pool;
}

/**
 * The turn's pool merged from every arm the ONE replay can express: the ledger's delivered
 * `inject` ids, the ids the replay itself recalled, the ledger's `shadow` sibling ids, and the replay's
 * own shadow ids — deduped in first-seen order and capped at `depth`. `poolFor` keeps its per-arm caps
 * for its own callers; this merge is the depth-10 pool, and where the arms cannot
 * supply `depth` distinct ids the gap is visible in the record's pool size (reported, never invented).
 *
 * @returns {string[]}
 */
function mergePool(armLists, depth = POOL_DEPTH) {
  const cap = Number.isSafeInteger(depth) && depth > 0 ? depth : POOL_DEPTH;
  const seen = new Set();
  const pool = [];
  for (const list of Array.isArray(armLists) ? armLists : []) {
    for (const id of Array.isArray(list) ? list : []) {
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      seen.add(id);
      pool.push(id);
      if (pool.length >= cap) return pool;
    }
  }
  return pool;
}

/**
 * Is this ledger row an abstention? The declined class: a planner abstention
 * (`memory-planner.js#plannerAbstains` — `declined`, or a `fallback_*` while the fallback-abstain flag
 * is on) OR a SHADOW-ONLY row (the verifier withheld every candidate: `turn_class: 'withheld'`).
 */
function isDeclined(row) {
  if (!row) return false;
  if (row.turn_class === WITHHELD_TURN_CLASS) return true;
  return plannerAbstains(row.plan_outcome == null ? null : String(row.plan_outcome));
}

// ── turn selection ────────────────────────────────────────────────────────────────────────────────

/**
 * Join the ledger rows to their turn text and drop what cannot be frozen: an unjoinable receipt and a
 * turn with no prompt text. A turn whose POOLED NOTES carry a STORED verdict under
 * another rubric is NO LONGER dropped. Every frozen turn is RE-JUDGED at freeze time under
 * the freezer's own `FREEZE_CARD_VERSION`, so the set's labels are single-rubric by construction (the
 * manifest records `rubric_version`); "refuse mixed rubrics" holds on the SET's own
 * labels, not on whatever the brain happened to store for the note. The old filter dropped ~4,000 of
 * ~4,500 real rows and biased the set toward recent notes. `DROP_REASONS.rubricMismatch` stays in the
 * closed set (its count is simply always 0) so the manifest shape is stable.
 *
 * @returns {Promise<{ joined: Array, dropped: Array<{receipt_id:string, reason:string}> }>}
 */
async function joinTurns({
  rows, shadowIdsByReceipt = new Map(), readTurn, poolDepth = POOL_DEPTH,
}) {
  const joined = [];
  const dropped = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const receiptId = String((row && row.receipt_id) || '');
    // A turn whose client no reader can resolve is dropped as `unjoinable_client` — never
    // silently stamped `claude`. The client rides the ledger row (`readLedgerRows` + `withClients`).
    const client = row && row.client;
    if (!READABLE_CLIENTS.includes(client)) {
      dropped.push({ receipt_id: receiptId, reason: DROP_REASONS.unjoinableClient });
      continue;
    }
    let turn = null;
    try {
      turn = await readTurn({ receiptId, client });
    } catch {
      // REPORT: a reader failure on one receipt is a dropped turn, never a failed freeze.
      turn = null;
    }
    if (!turn || turn.error || typeof turn.prompt_text !== 'string') {
      dropped.push({ receipt_id: receiptId, reason: DROP_REASONS.unjoinable });
      continue;
    }
    if (!turn.prompt_text.trim()) {
      dropped.push({ receipt_id: receiptId, reason: DROP_REASONS.noText });
      continue;
    }
    const pool = poolFor(row.arm_a_note_ids, shadowIdsByReceipt.get(receiptId) || [], poolDepth);
    // No rubric-version filter here — see this function's header.
    // Classify with the PRODUCTION gate, on the same text the runner gates (`turn.prompt` is the
    // reader's `prompt_text`). Pure — no model call, no clock — so the stratum is deterministic.
    const gate = memoryTurnGate(turn.prompt_text, client).recall ? GATE.pass : GATE.skipped;
    joined.push({ row, turn, pool, gate });
  }
  return { joined, dropped };
}

/**
 * The stratified selection: every delivered turn, plus a `declinedShare` slice of the declined
 * class, up to `targetTurns` overall. Both classes are kept, so the need decision (M3) has negatives.
 *
 * Adds a SECOND axis. The delivered class splits into the turns the production gate lets through
 * (`GATE.pass`) and the ones it skips (`GATE.skipped`). The three strata fill `targetTurns` in this
 * order: abstentions up to `declinedShare`, gate-skipped turns up to `gatedShare`, then
 * gate-pass turns take the remainder. A stratum that runs short back-fills from gate-PASS turns first and
 * gate-skipped ones second, so the target is still met when the window allows. Every stratum is taken in
 * ledger order and the returned list keeps the two-block shape (delivered, then declined), so a
 * caller that reads `selected[0]` sees the same turn it always did.
 */
function stratify(joined, {
  targetTurns = DEFAULT_TARGET_TURNS, declinedShare = DEFAULT_DECLINED_SHARE,
  gatedShare = DEFAULT_GATED_SHARE,
} = {}) {
  const declined = joined.filter((entry) => isDeclined(entry.row));
  const delivered = joined.filter((entry) => !isDeclined(entry.row));
  const gated = delivered.filter((entry) => entry.gate === GATE.skipped);
  const passing = delivered.filter((entry) => entry.gate !== GATE.skipped);
  const declinedQuota = Math.max(0, Math.min(declined.length, Math.round(targetTurns * declinedShare)));
  const gatedQuota = Math.max(0, Math.min(gated.length, Math.round(targetTurns * gatedShare)));
  const picked = new Set(declined.slice(0, declinedQuota));
  for (const entry of gated.slice(0, gatedQuota)) picked.add(entry);
  for (const entry of passing) { if (picked.size >= targetTurns) break; picked.add(entry); }
  for (const entry of gated) { if (picked.size >= targetTurns) break; picked.add(entry); }
  return {
    selected: [...delivered.filter((entry) => picked.has(entry)), ...declined.filter((entry) => picked.has(entry))],
    declined: declined.length, delivered: delivered.length,
    // The manifest's `gate_seen` is over the WHOLE joined window (both classes), not just the delivered
    // one: a run has to show how much of the window the production gate would skip.
    passing: joined.filter((entry) => entry.gate !== GATE.skipped).length,
    gated: joined.filter((entry) => entry.gate === GATE.skipped).length,
  };
}

/** Count turns per split; the manifest's `by_split` block. */
function bySplitOf(turns) {
  const counts = { tune: 0, holdout: 0 };
  for (const turn of turns) counts[turn.split] = (counts[turn.split] || 0) + 1;
  return counts;
}

/** The per-reason dropped listing the manifest carries, with the counts always exact. */
function droppedByReason(dropped) {
  const byReason = {};
  for (const reason of Object.values(DROP_REASONS)) byReason[reason] = [];
  for (const entry of Array.isArray(dropped) ? dropped : []) {
    if (!byReason[entry.reason]) byReason[entry.reason] = [];
    if (byReason[entry.reason].length < DROPPED_TURN_LIMIT) byReason[entry.reason].push(entry.receipt_id);
  }
  return byReason;
}

/**
 * Each split needs MIN_SPLIT_N turns and the set needs two of them. Returns the
 * shortfall (empty when the set is large enough).
 */
function splitShortfall(turns) {
  const counts = bySplitOf(turns);
  const shortfall = {};
  for (const [split, count] of Object.entries(counts)) {
    if (count < MIN_SPLIT_N) shortfall[split] = { have: count, need: MIN_SPLIT_N };
  }
  if (turns.length < 2 * MIN_SPLIT_N) shortfall.total = { have: turns.length, need: 2 * MIN_SPLIT_N };
  return shortfall;
}

// ── judging the pool ─────────────────────────────────────────────────────────────────

/** The one-way cassette key: sha256(role, model, messages). */
function cassetteKey({ role, model, messages }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([role || '', model || null, messages || []]))
    .digest('hex');
}

/** The reply's own text, whichever shape the injected `complete` returned (the client shape). */
function replyText(reply) {
  if (typeof reply === 'string') return reply;
  if (reply && typeof reply === 'object' && typeof reply.content === 'string') return reply.content;
  return '';
}

/**
 * The error CLASS of a thrown seam error — a fixed, content-blind label. The provider's own `code` when
 * it set one, else the message's first line, capped at 80 chars. Never the whole message: a provider
 * message can carry request text, and the manifest is written to disk.
 */
function errorClass(error) {
  if (error && typeof error.code === 'string' && error.code.trim()) return error.code.trim().slice(0, 80);
  const message = error && error.message !== undefined ? String(error.message) : String(error || '');
  const firstLine = message.split('\n')[0].trim();
  return (firstLine || 'error').slice(0, 80);
}

/**
 * True when a response object was served by a provider FALLBACK chain rather than the task's own
 * row — `completeForRole`'s `fallbackFrom` is non-null. A plain-string stub response (and an object stub
 * that never set the field) carries no fallback and passes.
 */
function servedByFallback(response) {
  return Boolean(response) && typeof response === 'object'
    && response.fallbackFrom !== null && response.fallbackFrom !== undefined;
}

/**
 * Record one response's SERVED provider/model (`counts.served`) and its fallback flag
 * (`counts.fallback`) — the manifest's evidence of WHICH model actually answered each seam. A non-object
 * (plain-string) stub response is skipped: it carries no providerId/model to attribute. Never throws.
 */
function tallyServed(stats, role, response) {
  if (!stats || !response || typeof response !== 'object') return;
  const bucket = stats.served[role] || (stats.served[role] = {});
  const key = `${response.providerId || ''}|${response.model || ''}`;
  bucket[key] = (bucket[key] || 0) + 1;
  if (response.fallbackFrom !== null && response.fallbackFrom !== undefined) {
    stats.fallback[role] = (stats.fallback[role] || 0) + 1;
  }
}

/**
 * A seam that records every completion into the cassette sink, in the row shape, and counts calls
 * per seam (`calls`).
 *
 * `memory/memory-planner.js#planMemory` ABSORBS a throwing planner seam (it turns into
 * `fallback_error` / `planner_unavailable` / `fallback_timeout`), so an unrecorded seam failure would
 * otherwise escape `replayTurn` unnoticed and leave the turn frozen with an empty cassette. This seam
 * therefore catches the error, reports its class through `onError`, and RE-THROWS — `freezeSet` reads
 * the recording after `replayTurn` and drops the turn as `replay_error`.
 *
 * The seam also tallies each response's served provider/model and fallback flag into `stats`. The
 * planner and verifier are PRODUCTION behaviour, so a fallback-served response is counted, never dropped.
 */
function recordingSeam({ role, complete, sink, now = () => Date.now(), calls = null, onError = null, stats = null }) {
  return async (args) => {
    if (calls) calls[role] = (calls[role] || 0) + 1;
    const started = now();
    let response;
    try {
      response = await complete(args);
    } catch (error) {
      if (typeof onError === 'function') onError({ role, errorClass: errorClass(error) });
      throw error;
    }
    tallyServed(stats, role, response);
    sink.push({
      key: cassetteKey({ role, model: args.model || null, messages: args.messages }),
      role, model: args.model || null, response: replyText(response), ms: Math.max(0, now() - started),
    });
    return response;
  };
}

/**
 * One rubric judging pass over a turn's pool: the judge's OWN card (`memory-judge.js#buildCard`) and its
 * OWN parser (`#parseAnswer`), with the same single bounded re-ask `memory-judge.js#askJudge` applies.
 * It returns the turn-level `needed` AS WELL AS the per-note labels, which the shared
 * `memory-retrieval-replay.js#judgeRecord` cannot (that one returns labels only).
 *
 * The args carry NO `model` — the TASK (`judge.TASK` / `judge.CROSS_TASK`) selects the registry
 * row, exactly as the live judge and the go/no-go cross pass route it. A bare model id resolves through
 * `model-roles.js#_resolveExplicitRegistryRow` to SOME row carrying that id, not the task's own row, and
 * that row's provider chain can silently answer with another model. A response served by a fallback
 * (`fallbackFrom` non-null) is therefore NOT this judge's label and the pass fails closed with
 * `served_by_fallback`; an empty first reply earns NO re-ask and fails as `empty` (as `askJudge` does).
 *
 * @returns {Promise<{ ok: boolean, needed: string|null, labels: Map<string,{relevance:string,usage:string}>, reason: string|null }>}
 */
async function judgePool({ turn, notes, complete, task = judge.TASK, seam = 'judge', calls = null, stats = null }) {
  const labels = new Map();
  if (!notes.length) return { ok: true, needed: null, labels, reason: null };
  const card = judge.buildCard({
    prompt: turn.prompt_text, reply: turn.reply_text, nextPrompt: turn.next_prompt_text, notes,
  });
  const shownIds = notes.map((note) => String(note.id));
  const messages = [{ role: 'user', content: card }];
  const ask = async (extra) => {
    if (calls) calls[seam] = (calls[seam] || 0) + 1;
    const response = await complete({
      task, feature: task, temperature: 0, maxTokens: JUDGE_MAX_TOKENS,
      timeoutMs: JUDGE_TIMEOUT_MS, system: judge.RUBRIC, messages: [...messages, ...extra],
    });
    tallyServed(stats, seam, response);
    return response;
  };
  const fail = (reason) => ({ ok: false, needed: null, labels, reason });
  let raw = null;
  try {
    raw = await ask([]);
  } catch (error) {
    return fail((error && error.message) || 'provider_error');
  }
  if (servedByFallback(raw)) return fail(SERVED_BY_FALLBACK);
  let answer = judge.parseAnswer(raw, shownIds);
  if (!answer.ok) {
    // The live `askJudge` gives an empty first reply NO re-ask: the class is `empty`, not `not_json`.
    if (!replyText(raw).trim()) return fail(EMPTY_REPLY);
    const retry = await ask([
      { role: 'assistant', content: replyText(raw) },
      { role: 'user', content: judge.reAskMessage(answer.reason || 'parse_error', shownIds) },
    ]);
    if (servedByFallback(retry)) return fail(SERVED_BY_FALLBACK);
    answer = judge.parseAnswer(retry, shownIds);
  }
  if (!answer.ok) return fail(answer.reason || 'parse_error');
  for (const note of answer.notes) labels.set(String(note.id), { relevance: note.relevance, usage: note.usage });
  return { ok: true, needed: answer.needed, labels, reason: null };
}

/**
 * The primary judge's model — the live judge ROLE for `judge.TASK`, resolved through the same
 * `model-roles#resolveRoleModel` call the scheduled judge's (module-private) `roleModel` makes. Null when
 * the role has no usable row, and the caller then refuses to label. Throws nothing.
 *
 * Moved here from `bin/memory-retrieval-freeze.js` — the eval CLI needs the SAME resolver,
 * and a `bin/` CLI is not a library; `evaluate.js` reads it from this module instead of reaching into
 * `bin`. The bin keeps re-exporting it under this name, so its callers and tests are unchanged.
 */
function resolveJudgeModel(brain) {
  try {
    const resolved = require('../../llm/model-roles').resolveRoleModel(brain, { task: judge.TASK });
    return resolved && typeof resolved.model === 'string' && resolved.model ? resolved.model : null;
  } catch {
    // REPORT: an unreadable registry is an unresolved judge, which the caller turns into its own refusal
    return null;
  }
}

// ── gold ─────────────────────────────────────────────────────────────────────────────

const USEFUL = new Set(['relevant', 'partial']);

/** A blind majority over the imported labels, or null when there is none. */
function blindMajority(blind) {
  if (!Array.isArray(blind) || !blind.length) return null;
  const tally = new Map();
  for (const label of blind) tally.set(label, (tally.get(label) || 0) + 1);
  let best = null;
  let bestCount = 0;
  let tied = false;
  for (const [label, count] of tally) {
    if (count > bestCount) { best = label; bestCount = count; tied = false; } else if (count === bestCount) tied = true;
  }
  return tied ? null : best;
}

/** Gold for one pooled note: the blind majority where it exists, else the judge's label. */
function goldFor({ judgeLabel, blind = [] }) {
  const majority = blindMajority(blind);
  if (majority) return { label: majority, source: 'blind' };
  if (judgeLabel) return { label: judgeLabel, source: 'judge' };
  return { label: null, source: null };
}

// ── filesystem ──────────────────────────────────────────────────────────────────

/** Create the set dir with dirs 0700 (the set's own level, so an enclosing dir cannot widen it). */
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodPortable(dir, DIR_MODE);
  return dir;
}

/** Write one file 0600, atomically within the set dir (same-dir temp + rename). */
function writeFile0600(file, contents) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, contents, { mode: FILE_MODE });
  chmodPortable(tmp, FILE_MODE);
  fs.renameSync(tmp, file);
  return file;
}

const toJsonl = (rows) => (rows.length ? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` : '');

/** The line count of a JSONL file, or 0 when it is absent/empty. */
function jsonlLineCount(file) {
  if (!fs.existsSync(file)) return 0;
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return 0;
  return text.split('\n').filter((line) => line.trim()).length;
}

// ── the turn record ────────────────────────────────────────────────────────────────────────

/**
 * One turn record: the ReplayTurn fields, the `split`, the label block and the ledger's `original`
 * observation. The label block is exactly the shape `corpus.js#loadFrozen` lifts into `qrels`.
 */
function turnRecord({ entry, split, judged, crossed, blind = new Map(), original, scope = null }) {
  const notes = {};
  for (const id of entry.pool) {
    const judgeLabel = judged.labels.get(id) ? judged.labels.get(id).relevance : null;
    const crossLabel = crossed.labels.get(id) ? crossed.labels.get(id).relevance : null;
    const blindLabels = blind.get(id) || [];
    const gold = goldFor({ judgeLabel, blind: blindLabels });
    notes[id] = {
      judge: judgeLabel, cross: crossLabel, blind: blindLabels,
      gold_useful: Boolean(gold.label && USEFUL.has(gold.label)),
      gold_label: gold.label, gold_source: gold.source, origin: 'pool',
    };
  }
  return {
    turn_key: entry.turnKey,
    session_key: entry.sessionKey,
    ts_ms: entry.tsMs,
    prompt: entry.turn.prompt_text,
    context_tail: null,
    client: entry.client,
    prior_substantive_prompt: null,
    // The REAL scope the production broker resolves (runner.js#scopeRowFor reads exactly
    // these keys, the LOCAL repository axis and the caller's PORTABLE repository identity alike). A null
    // repository_id here is what made the freeze-time replay recall nothing.
    scope: scope || {
      repository_id: null, session_id: entry.sessionKey, client: entry.client, scope_source: 'none',
      memory_repository_id: null, memory_repository_source: MEMORY_REPOSITORY_SOURCES.none,
    },
    delivered_before: [],
    job_kind: entry.jobKind === null || entry.jobKind === undefined ? null : entry.jobKind,
    // The production gate's verdict on this turn, so the eval can slice M1–M4 by stratum later.
    gate: entry.gate === GATE.skipped ? GATE.skipped : GATE.pass,
    split,
    labels: {
      needed: {
        judge: judged.ok ? judged.needed : null,
        cross: crossed.ok ? crossed.needed : null,
        blind: [],
        gold: judged.ok ? judged.needed : null,
      },
      notes,
    },
    original,
  };
}

/** The per-injection judge row (`note_id ''`) and the per-note rows an import validates against. */
function modelRowsFor(turn) {
  // The columns the real table declares NOT NULL (`brain/mcp-usage-schema.js:99-118`); the import
  // validator reads only `receipt_id`/`note_id`/`needed`, so these carry the turn's own values.
  const stamp = {
    rubric_version: FREEZE_CARD_VERSION,
    session_id: turn.session_key,
    prompt_id: '',
    injected_at_ms: turn.ts_ms,
    judged_at: new Date(turn.ts_ms).toISOString(),
  };
  const rows = [{
    receipt_id: turn.turn_key, note_id: '', relevance: null, usage: null,
    needed: turn.labels.needed.judge, rank: null, score: null, job_kind: turn.job_kind, ...stamp,
  }];
  for (const [id, note] of Object.entries(turn.labels.notes)) {
    rows.push({
      receipt_id: turn.turn_key, note_id: id, relevance: note.judge || null, usage: 'used',
      needed: null, rank: null, score: null, job_kind: turn.job_kind, ...stamp,
    });
  }
  return rows;
}

/**
 * A `{getDb}` handle over the set's own judge rows, for `validateLabels` (the review CLI's validator).
 * The table is created by the schema OWNER (`brain/mcp-usage-schema.js#ensureMemoryJudgmentsSchema`),
 * so this module never keeps a second copy of the DDL and the validator sees the production column set.
 */
function labelValidationDb(turns, { Database = null } = {}) {
  const Sqlite = Database || require('better-sqlite3');
  const { ensureMemoryJudgmentsSchema } = require('../../brain/mcp-usage-schema');
  const db = new Sqlite(':memory:');
  ensureMemoryJudgmentsSchema(db);
  const insert = db.prepare(`INSERT INTO memory_judgments
    (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
     job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
    VALUES (@receipt_id, @note_id, 'model', @relevance, @usage, @needed, NULL, 'inject', @rank, @score,
     @job_kind, NULL, @rubric_version, @session_id, @prompt_id, @injected_at_ms, @judged_at)`);
  for (const turn of turns) for (const row of modelRowsFor(turn)) insert.run(row);
  return { getDb: () => db, close: () => db.close() };
}

/**
 * The blind cards (`cards/`), stratified over the judge labels exactly as the review CLI stratifies
 * its sample: half the cards whose pool carries a bad label (`irrelevant`/`stale_or_wrong`), the rest
 * clean. They carry NO judge label — only the evidence a labeller needs.
 */
function exportCards(turns, n = LABEL_CARDS, textById = new Map()) {
  const bad = [];
  const clean = [];
  for (const turn of turns) {
    const hasBad = Object.values(turn.labels.notes)
      .some((note) => judgeReview.BAD_RELEVANCE.includes(note.gold_label || note.judge));
    (hasBad ? bad : clean).push(turn.turn_key);
  }
  const byKey = new Map(turns.map((turn) => [turn.turn_key, turn]));
  const items = judgeReview.selectCandidates({ bad, clean }, n).map((key, index) => {
    const turn = byKey.get(key);
    return {
      index: index + 1,
      receipt_id: turn.turn_key,
      job_kind: turn.job_kind,
      prompt: turn.prompt,
      reply: null,
      next_prompt: turn.context_tail,
      notes: Object.keys(turn.labels.notes).map((id, rank) => ({
        note_id: id, rank, score: null, text: textById.get(id) || null,
      })),
    };
  });
  return { items, skipped: [] };
}

/** A pooled note's evidence text, read back out of a set's own `corpus.jsonl` rows (the re-export path),
 *  through the judge's ONE delivered-text renderer (`memory-judge.js#noteTextForJudge`) — the same text
 *  the first export showed a labeller, and the same text the live judge grades. */
function cardTextById(corpusRows) {
  const byId = new Map();
  for (const row of Array.isArray(corpusRows) ? corpusRows : []) {
    if (row && row.id) byId.set(String(row.id), judge.noteTextForJudge(row));
  }
  return byId;
}

/**
 * Validate an imported labels payload through the review CLI's OWN validator, then fold
 * the labels into the turns as the `blind` list (and recompute gold).
 *
 * @returns {{ ok: boolean, problem: string|null, turns: Array|null }}
 */
function importLabels(turns, payload, { Database = null } = {}) {
  const labels = payload && Array.isArray(payload.labels) ? payload.labels : null;
  if (!labels) return { ok: false, problem: 'import needs a "labels" array', turns: null };
  const handle = labelValidationDb(turns, { Database });
  try {
    const problem = judgeReview.validateLabels(labels, handle.getDb());
    if (problem) return { ok: false, problem, turns: null };
    const byKey = new Map(turns.map((turn) => [turn.turn_key, turn]));
    for (const entry of labels) {
      const turn = byKey.get(String(entry.receipt_id));
      if (!turn) continue;
      for (const note of Array.isArray(entry.notes) ? entry.notes : []) {
        const target = turn.labels.notes[String(note.note_id)];
        if (!target) continue;
        target.blind = [...(target.blind || []), note.relevance];
        const gold = goldFor({ judgeLabel: target.judge, blind: target.blind });
        target.gold_label = gold.label;
        target.gold_source = gold.source;
        target.gold_useful = Boolean(gold.label && USEFUL.has(gold.label));
      }
      if (judge.NEEDED_LABELS.includes(entry.needed)) {
        turn.labels.needed.blind = [...(turn.labels.needed.blind || []), entry.needed];
        const majority = blindMajority(turn.labels.needed.blind);
        turn.labels.needed.gold = majority || turn.labels.needed.judge;
      }
    }
    return { ok: true, problem: null, turns };
  } finally {
    handle.close();
  }
}

// ── the freeze ────────────────────────────────────────────────────────────────────────────────────

/** Read ONE pooled note's raw row (its scope metadata included), or null when the brain has no row. */
function readNoteRow(brain, id) {
  if (!brain || typeof brain.getKnowledge !== 'function') return null;
  try {
    return brain.getKnowledge(String(id)) || null;
  } catch {
    // REPORT: an unreadable row is no scope evidence — never a guessed repository
    return null;
  }
}

/**
 * A note row's repository-scope id, read exactly as `corpus.js#corpusNote` reads it: the scope
 * metadata's `{kind:'repository', id}` when present, else the row's own `repository_id` column. A
 * session-scoped or unscoped note contributes nothing to the repository axis.
 *
 * @returns {string|null}
 */
function noteRepoScope(row) {
  if (!row) return null;
  let meta = {};
  if (typeof row.metadata_json === 'string' && row.metadata_json.trim()) {
    try { meta = (JSON.parse(row.metadata_json) || {}).agent_memory || {}; } catch { /* expected: a hand-edited JSON column reads as no metadata */ meta = {}; }
  }
  const scope = meta.scope && typeof meta.scope === 'object' ? meta.scope : {};
  if (scope.kind === 'repository' && typeof scope.id === 'string' && scope.id) return scope.id;
  return typeof row.repository_id === 'string' && row.repository_id ? row.repository_id : null;
}

/**
 * The turn's scope, from the delivered notes' repository axis with the session as the fallback.
 * `memory_injections` has no repository column, so this is the same evidence the eval's
 * `evaluate.js#scopeForTurn` falls back to — but written at FREEZE time, as a declared scope, so the
 * replay recalls from the turn's repository instead of nothing.
 *
 * @returns {{repository_id:string|null, session_id:string, client:string, scope_source:string}}
 */
function deriveScope({ delivered, session, sessionKey, client }) {
  const base = { repository_id: null, session_id: sessionKey, client, scope_source: 'none' };
  if (delivered && delivered.size > 1) return { ...base, scope_source: 'ambiguous' };
  if (delivered && delivered.size === 1) return { ...base, repository_id: [...delivered][0], scope_source: 'delivered_notes' };
  if (session && session.size === 1) return { ...base, repository_id: [...session][0], scope_source: 'session_notes' };
  if (session && session.size > 1) return { ...base, scope_source: 'ambiguous' };
  return base;
}

/** The native-proof repository id of ONE raw knowledge row, or null (see `readNativeProofRepos`). */
function _nativeProofRepositoryId(row) {
  if (!row || row.extraction_method !== NATIVE_EXTRACTION_METHOD) return null;
  let meta = null;
  if (typeof row.metadata_json === 'string' && row.metadata_json.trim()) {
    try { meta = JSON.parse(row.metadata_json) || {}; } catch { /* expected: a hand-edited JSON column reads as no proof */ meta = null; }
  }
  const proof = meta && meta.native_proof && typeof meta.native_proof === 'object' && !Array.isArray(meta.native_proof)
    ? meta.native_proof : null;
  return proof && typeof proof.memory_repository_id === 'string' && proof.memory_repository_id
    ? proof.memory_repository_id : null;
}

/**
 * `{noteId → native-proof repository id}` for every delivered note id, read through the existing
 * read-only brain handle in a BOUNDED number of batched statements (never one per note — the window's
 * delivered ids are in the thousands on a real run). A row that is not a native `memory-file` row, or
 * whose `metadata_json.native_proof.memory_repository_id` is missing/not a string, contributes nothing;
 * an unreadable brain reads as no proof rather than an error.
 *
 * @returns {Map<string, string>}
 */
function readNativeProofRepos(brain, ids) {
  const out = new Map();
  const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id))];
  if (!brain || typeof brain.getDb !== 'function' || !unique.length) return out;
  const db = brain.getDb();
  // The SQL itself lives in the storage layer (tests/knowledge-read-bounds.test.js).
  const { knowledgeProofRowsByIds } = require('../../brain/knowledge-search');
  for (let at = 0; at < unique.length; at += PROOF_READ_CHUNK) {
    const chunk = unique.slice(at, at + PROOF_READ_CHUNK);
    let rows = [];
    try {
      rows = knowledgeProofRowsByIds(db, chunk);
    } catch {
      // REPORT: an unreadable brain reads as no native proof for this chunk — never a failed freeze
      rows = [];
    }
    for (const row of rows) {
      const repositoryId = _nativeProofRepositoryId(row);
      if (repositoryId) out.set(String(row.id), repositoryId);
    }
  }
  return out;
}

/**
 * The PORTABLE repository identity of every SESSION in the window, derived offline from the
 * ledger's DELIVERED rows. A session's repository is a property of the session, and every native
 * memory-file row delivered to it carries the same `native_proof.memory_repository_id`, so the set of
 * delivered native proof ids decides the session: exactly one → `{id, source: 'session_native_proof'}`;
 * more than one → `{id: null, source: 'ambiguous'}`; none → `{id: null, source: 'none'}`.
 *
 * CTM keeps its own durable record of the caller id (`core.db`
 * `ctm_prompt_origins.source_memory_repository_id`), but it exists for only ~11% of turns, so it is NOT a
 * source here — it is a VALIDATION signal only (it agreed on every turn where both exist).
 *
 * @returns {Map<string, {id: string|null, source: string}>}
 */
function memoryRepositoryBySession(rows, proofByNoteId) {
  const delivered = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const sessionKey = String((row && row.session_id) || '');
    let set = delivered.get(sessionKey);
    if (!set) { set = new Set(); delivered.set(sessionKey, set); }
    for (const id of Array.isArray(row && row.arm_a_note_ids) ? row.arm_a_note_ids : []) {
      const repositoryId = proofByNoteId.get(String(id));
      if (repositoryId) set.add(repositoryId);
    }
  }
  const bySession = new Map();
  for (const [sessionKey, set] of delivered) {
    if (set.size === 1) bySession.set(sessionKey, { id: [...set][0], source: MEMORY_REPOSITORY_SOURCES.proof });
    else if (set.size > 1) bySession.set(sessionKey, { id: null, source: MEMORY_REPOSITORY_SOURCES.ambiguous });
    else bySession.set(sessionKey, { id: null, source: MEMORY_REPOSITORY_SOURCES.none });
  }
  return bySession;
}

/** The turn's memory-repository identity, defaulting a session the window never saw to `none`. */
function memoryRepositoryFor(bySession, sessionKey) {
  return (bySession && bySession.get(sessionKey)) || { id: null, source: MEMORY_REPOSITORY_SOURCES.none };
}

/** Read the pooled notes' text through the judge's ONE delivered-text renderer
 *  (`memory-judge.js#noteTextForJudge`) — the text the live judge grades, so a frozen set's labels and
 *  its replay score are taken on the text the agent received. */
function readNoteTexts(brain, ids) {
  if (!brain || typeof brain.getKnowledge !== 'function') return [];
  const notes = [];
  for (const id of ids) {
    let row = null;
    try {
      row = brain.getKnowledge(String(id)) || null;
    } catch {
      // REPORT: an unreadable row is a note with no text — the judge is never shown partial evidence.
      row = null;
    }
    if (row) notes.push({ id: String(id), rank: notes.length, score: null, text: judge.noteTextForJudge(row) });
  }
  return notes;
}

/**
 * The per-turn body of `freezeSet`'s selection loop, extracted so neither function
 * exceeds the 200 own-line function budget. Behaviour is byte-identical to the inlined loop; `ctx`
 * carries the per-run state the loop closed over (the brain, the four seams, the cassette, the call
 * counts, the served-model `stats`, the pooled-note `textById`, and the scope maps).
 *
 * @returns {Promise<{ frozen: object|null, reason: string|null, seam: string|null, cls: string|null }>}
 */
async function freezeTurn({ entry, ctx }) {
  const {
    brain, planComplete, verifyComplete, judgeComplete, crossComplete, cassette, now, calls, stats,
    textById, poolDepth, splitSalt, scopeCounts, deliveredRepos, sessionRepos, shadowIdsByReceipt,
    memoryRepos,
  } = ctx;
  const receiptId = String(entry.row.receipt_id);
  const sessionKey = String(entry.row.session_id || '');
  const client = entry.row.client;
  let frozen = null;
  let reason = null;
  let seam = null;
  let cls = null;

  // The LOCAL repository axis PLUS the caller's PORTABLE repository identity, which the
  // replay's scope answer forwards to the store. Without the portable id the STAMPED-REPLICA branch
  // never fires and a native row (the overwhelming majority of real deliveries) can never be recalled.
  const memoryRepository = memoryRepositoryFor(memoryRepos, sessionKey);
  const scopeForTurn = {
    ...deriveScope({
      delivered: deliveredRepos.get(receiptId), session: sessionRepos.get(sessionKey), sessionKey, client,
    }),
    memory_repository_id: memoryRepository.id,
    memory_repository_source: memoryRepository.source,
  };
  const turnKey = `turn-${shortHash(`${sessionKey}|${receiptId}`)}`;
  const replayTurnRecord = {
    turn_key: turnKey, session_key: sessionKey, ts_ms: Number(entry.row.at_ms) || 0,
    prompt: entry.turn.prompt_text, context_tail: null, client,
    prior_substantive_prompt: null, scope: scopeForTurn, delivered_before: [],
    job_kind: entry.row.job_kind === undefined ? null : entry.row.job_kind,
  };
  // The recorder reports a thrown planner/verifier seam on `seamErrors` and re-throws; the
  // planner itself absorbs the throw, so the recording — not the exception — is the signal.
  const seamErrors = [];
  let replayed = null;
  let replayClass = null;
  try {
    replayed = await replayTurn(replayTurnRecord, {
      brain,
      planComplete: recordingSeam({
        role: 'planner', complete: planComplete, sink: cassette, now, calls, stats,
        onError: (info) => seamErrors.push(info),
      }),
      verifyComplete: recordingSeam({
        role: 'verifier', complete: verifyComplete, sink: cassette, now, calls, stats,
        onError: (info) => seamErrors.push(info),
      }),
    });
  } catch (error) {
    replayClass = errorClass(error);
  }
  if (replayClass === null && seamErrors.length) {
    replayClass = seamErrors[0].errorClass;
    seam = seamErrors[0].role;
  }
  if (replayClass !== null) {
    reason = DROP_REASONS.replayError;
    cls = replayClass;
    if (!seam) seam = 'replay';
  } else {
    const pool = mergePool([
      Array.isArray(entry.row.arm_a_note_ids) ? entry.row.arm_a_note_ids : [],
      (replayed && replayed.injected_ids) || [],
      shadowIdsByReceipt.get(receiptId) || [],
      (replayed && replayed.shadow_ids) || [],
    ], poolDepth);
    const notes = readNoteTexts(brain, pool);
    for (const note of notes) if (!textById.has(note.id)) textById.set(note.id, note.text);
    // The judge is shown only the notes whose text the brain has (never partial evidence), so the
    // frozen pool is exactly the shown ids — an id with no row is not a note.
    const shown = notes.map((note) => note.id);
    const [judged, crossed] = await Promise.all([
      judgePool({ turn: entry.turn, notes, complete: judgeComplete, task: judge.TASK, seam: 'judge', calls, stats }),
      judgePool({ turn: entry.turn, notes, complete: crossComplete, task: judge.CROSS_TASK, seam: 'cross', calls, stats }),
    ]);
    if (!judged.ok) {
      reason = DROP_REASONS.judgeError; cls = judged.reason; seam = 'judge';
    } else if (!crossed.ok) {
      reason = DROP_REASONS.crossError; cls = crossed.reason; seam = 'cross';
    } else {
      // Every pooled note must carry BOTH labels and the turn must have a gold `needed`.
      const missing = shown.some((id) => !judged.labels.has(id) || !crossed.labels.has(id));
      if (missing || !judged.needed) {
        reason = DROP_REASONS.unlabelled; seam = 'judge'; cls = missing ? 'missing_note_labels' : 'missing_needed';
      } else {
        scopeCounts[scopeForTurn.scope_source] = (scopeCounts[scopeForTurn.scope_source] || 0) + 1;
        const original = {
          injected_ids: Array.isArray(entry.row.arm_a_note_ids) ? entry.row.arm_a_note_ids : [],
          plan_outcome: entry.row.plan_outcome === undefined ? null : entry.row.plan_outcome,
          elapsed_ms: null,
        };
        // Only a shadow-only (verifier-withheld) turn carries the marker, so every
        // other turn's record is byte-identical to before.
        if (entry.row.turn_class === WITHHELD_TURN_CLASS) original.turn_class = WITHHELD_TURN_CLASS;
        frozen = turnRecord({
          entry: {
            pool: shown, turnKey, sessionKey, tsMs: Number(entry.row.at_ms) || 0,
            client, jobKind: entry.row.job_kind, turn: entry.turn, gate: entry.gate,
          },
          split: splitFor(splitSalt, sessionKey),
          judged, crossed, scope: scopeForTurn, original,
        });
      }
    }
  }
  return { frozen, reason, seam, cls };
}

/**
 * Freeze one set in memory: select the turns, replay each through the REAL runner (recording the
 * cassette), pool and judge, and return everything `writeSet` writes.
 *
 * @returns {Promise<object>} `{ turns, cassette, dropped, corpusRows, verdictRows, cards, shortfall,
 *   manifest, by_split }`
 */
async function freezeSet({
  rows, shadowIdsByReceipt = new Map(), readTurn, planComplete, verifyComplete,
  judgeComplete, crossComplete, brain = null, judgeModel = null, crossModel = null,
  rubricVersion = FREEZE_CARD_VERSION, now = () => Date.now(),
  targetTurns = DEFAULT_TARGET_TURNS, declinedShare = DEFAULT_DECLINED_SHARE,
  gatedShare = DEFAULT_GATED_SHARE,
  codeSha = null, corpusRowsFor = () => [], verdictRowsFor = () => [],
  setId = null, createdAt = null, splitSalt = SPLIT_SALT, cassette = [], poolDepth = POOL_DEPTH,
  abortProbeN = ABORT_PROBE_N, ledgerWindow = null,
}) {
  const { joined, dropped } = await joinTurns({ rows, shadowIdsByReceipt, readTurn, poolDepth });
  const stratified = stratify(joined, { targetTurns, declinedShare, gatedShare });

  // ── pass 1: the scope inputs, from the pooled notes' own repository axis ───────────────────
  // `memory_injections` carries no repository column, so the repository is derived from the delivered
  // note ids (per turn), falling back to every selected turn of the same session. The brain is read
  // read-only, one row per delivered id.
  const sessionRepos = new Map();
  const deliveredRepos = new Map();
  for (const entry of stratified.selected) {
    const sessionKey = String(entry.row.session_id || '');
    const repoIds = new Set();
    for (const id of Array.isArray(entry.row.arm_a_note_ids) ? entry.row.arm_a_note_ids : []) {
      const rid = noteRepoScope(readNoteRow(brain, id));
      if (rid) repoIds.add(rid);
    }
    deliveredRepos.set(String(entry.row.receipt_id), repoIds);
    let sessionSet = sessionRepos.get(sessionKey);
    if (!sessionSet) { sessionSet = new Set(); sessionRepos.set(sessionKey, sessionSet); }
    for (const rid of repoIds) sessionSet.add(rid);
  }

  // ── pass 1b: each session's PORTABLE repository identity, from the window's DELIVERED rows ─
  // The ledger carries no repository column, so the identity comes from the delivered notes' own brain
  // rows — BATCHED (one bounded read, never one per note) — and is a property of the SESSION: exactly one
  // distinct native proof id per session is the identity (`session_native_proof`), more is `ambiguous`,
  // none is `none`. The withheld `sh-` turns are not special-cased: they take their own session's value.
  const windowDeliveredIds = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const id of Array.isArray(row && row.arm_a_note_ids) ? row.arm_a_note_ids : []) {
      if (typeof id === 'string' && id) windowDeliveredIds.push(id);
    }
  }
  const memoryRepos = memoryRepositoryBySession(rows, readNativeProofRepos(brain, windowDeliveredIds));

  const turns = [];
  // The pooled notes' evidence text, for the blind cards only. It never enters turns.jsonl.
  const textById = new Map();
  // The per-seam call counts and the per-reason first error class, for the manifest.
  const calls = { planner: 0, verifier: 0, judge: 0, cross: 0 };
  // The SERVED-model evidence (`counts.served`) and the fallback tallies (`counts.fallback`),
  // filled as the seams answer — the planner/verifier by `recordingSeam`, the judge/cross by `judgePool`.
  const stats = {
    served: { planner: {}, verifier: {}, judge: {}, cross: {} },
    fallback: { planner: 0, verifier: 0, judge: 0, cross: 0 },
  };
  const firstError = {};
  const scopeCounts = {};
  for (const source of SCOPE_SOURCES) scopeCounts[source] = 0;
  // The first `abortProbeN` attempts: `{seam, errorClass}`, seam null on a frozen turn.
  const attempts = [];
  let abort = null;

  // The per-run state `freezeTurn` needs — the seam loop's own closure, passed explicitly.
  const ctx = {
    brain, planComplete, verifyComplete, judgeComplete, crossComplete, cassette, now, calls, stats,
    textById, poolDepth, splitSalt, scopeCounts, deliveredRepos, sessionRepos, shadowIdsByReceipt,
    memoryRepos,
  };

  for (const entry of stratified.selected) {
    const { frozen, reason, seam, cls } = await freezeTurn({ entry, ctx });
    attempts.push({ seam, errorClass: cls });
    if (reason) {
      dropped.push({ receipt_id: String(entry.row.receipt_id), reason });
      if (cls && firstError[reason] === undefined) firstError[reason] = cls;
    } else if (frozen) {
      turns.push(frozen);
    }

    // The first `abortProbeN` attempts all failing with the same error class — ANY seam — is
    // a configuration fault (one shared cause), so stop with exit 1 naming the class and the seams seen
    // rather than grinding the window. Requiring one SEAM missed a real run whose planner and judge both
    // died of the same auth error and never aborted.
    if (!abort && attempts.length >= abortProbeN) {
      const probe = attempts.slice(0, abortProbeN);
      if (probe.every((a) => a.seam && a.errorClass === probe[0].errorClass)) {
        abort = {
          errorClass: probe[0].errorClass,
          seams: [...new Set(probe.map((a) => a.seam))].sort(),
          attempted: abortProbeN,
        };
        break;
      }
    }
  }

  const poolIds = [...new Set(turns.flatMap((turn) => Object.keys(turn.labels.notes)))];
  const bySplit = bySplitOf(turns);
  const manifest = {
    set_id: setId,
    created_at: createdAt === null ? new Date(now()).toISOString() : createdAt,
    code_sha: codeSha,
    rubric_version: rubricVersion,
    judge_model: judgeModel,
    cross_model: crossModel,
    split_salt: splitSalt,
    pool_depth: POOL_DEPTH,
    // The two stratification shares the run was built with, recorded so a set is reproducible.
    declined_share: declinedShare,
    gated_share: gatedShare,
    counts: {
      turns: turns.length,
      sessions: new Set(turns.map((turn) => turn.session_key)).size,
      by_split: bySplit,
      dropped_by_reason: droppedByReason(dropped),
      dropped_total: dropped.length,
      delivered_seen: stratified.delivered,
      declined_seen: stratified.declined,
      // The FROZEN turns split by the shadow-only marker — `withheld` counts the
      // verifier-withheld turns, `delivered` everything else.
      turn_class: {
        delivered: turns.filter((turn) => turn.original.turn_class !== WITHHELD_TURN_CLASS).length,
        withheld: turns.filter((turn) => turn.original.turn_class === WITHHELD_TURN_CLASS).length,
      },
      // The gate axis, over the FROZEN turns (`gate`) and over the whole JOINED window
      // (`gate_seen`, so a run can show how much of the window the gate would skip).
      gate: {
        pass: turns.filter((turn) => turn.gate !== GATE.skipped).length,
        skipped: turns.filter((turn) => turn.gate === GATE.skipped).length,
      },
      gate_seen: { pass: stratified.passing, skipped: stratified.gated },
      // The ledger window's own truncation counts (`{cap, delivered_read, delivered_kept,
      // shadow_only_read, shadow_only_kept, oldest_kept_ms}`), passed in by the bin so the cap is never
      // silent. Omitted when the bin did not compute a window (an injected-rows test), so those manifests
      // are byte-identical to before.
      ...(ledgerWindow ? { ledger_window: ledgerWindow } : {}),
      calls: { ...calls },
      scope_source: { ...scopeCounts },
      // How the FROZEN turns' portable repository identity was derived (`session_native_proof` /
      // `ambiguous` / `none`), so a run can show how much of the set can actually reach the stamped-native
      // branch. Counts only — never an id.
      memory_repository_source: {
        [MEMORY_REPOSITORY_SOURCES.proof]: turns.filter((turn) => turn.scope.memory_repository_source === MEMORY_REPOSITORY_SOURCES.proof).length,
        [MEMORY_REPOSITORY_SOURCES.ambiguous]: turns.filter((turn) => turn.scope.memory_repository_source === MEMORY_REPOSITORY_SOURCES.ambiguous).length,
        [MEMORY_REPOSITORY_SOURCES.none]: turns.filter((turn) => turn.scope.memory_repository_source === MEMORY_REPOSITORY_SOURCES.none).length,
      },
      first_error_class: { ...firstError },
      // WHICH model actually served each seam (`providerId|model` → count), and how many responses
      // of each seam came from a provider fallback. The planner/verifier are production behaviour; a
      // fallback there is counted, never dropped.
      served: { planner: { ...stats.served.planner }, verifier: { ...stats.served.verifier }, judge: { ...stats.served.judge }, cross: { ...stats.served.cross } },
      fallback: { ...stats.fallback },
    },
  };
  return {
    turns, cassette, dropped, manifest, by_split: bySplit, abort,
    corpusRows: corpusRowsFor(poolIds), verdictRows: verdictRowsFor(poolIds),
    cards: exportCards(turns, LABEL_CARDS, textById),
    shortfall: splitShortfall(turns),
  };
}

/**
 * Write the set: manifest.json, the four JSONL files, `cards/blind-cards.json` and the empty
 * `labels/`, `baselines/`, `runs/` directories. Every file is 0600 and every directory 0700.
 * Returns the file line counts, which are pinned against `manifest.counts`.
 */
function writeSet(dir, { manifest, turns, corpusRows, verdictRows, cassette, cards }) {
  ensureDir(dir);
  for (const sub of ['cards', 'labels', 'baselines', 'runs']) ensureDir(path.join(dir, sub));
  const files = {
    turns: path.join(dir, 'turns.jsonl'),
    corpus: path.join(dir, 'corpus.jsonl'),
    verdicts: path.join(dir, 'verdicts.jsonl'),
    cassette: path.join(dir, 'cassette.jsonl'),
  };
  writeFile0600(files.turns, toJsonl(turns));
  writeFile0600(files.corpus, toJsonl(corpusRows));
  writeFile0600(files.verdicts, toJsonl(verdictRows));
  writeFile0600(files.cassette, toJsonl(cassette));
  writeFile0600(path.join(dir, 'cards', 'blind-cards.json'), `${JSON.stringify(cards, null, 2)}\n`);
  // The counts are the FILE line counts, so the manifest and the set can never disagree.
  const counted = {
    ...manifest,
    counts: {
      ...manifest.counts,
      turns: jsonlLineCount(files.turns),
      corpus: jsonlLineCount(files.corpus),
      verdicts: jsonlLineCount(files.verdicts),
      cassette: jsonlLineCount(files.cassette),
    },
  };
  writeFile0600(path.join(dir, 'manifest.json'), `${JSON.stringify(counted, null, 2)}\n`);
  return { manifest: counted, files };
}

/** Rewrite only `turns.jsonl` after an import (the line count is unchanged, so the manifest still holds). */
function writeTurns(dir, turns) {
  const file = path.join(dir, 'turns.jsonl');
  writeFile0600(file, toJsonl(turns));
  return jsonlLineCount(file);
}

module.exports = {
  POOL_DEPTH,
  POOL_SHADOW_CAP,
  MIN_SPLIT_N,
  LABEL_CARDS,
  DEFAULT_SINCE_DAYS,
  DEFAULT_TARGET_TURNS,
  DEFAULT_DECLINED_SHARE,
  DEFAULT_GATED_SHARE,
  GATE,
  SPLIT_SALT,
  SET_DIR_SEGMENTS,
  DIR_MODE,
  FILE_MODE,
  EXIT,
  DROP_REASONS,
  ABORT_PROBE_N,
  SERVED_BY_FALLBACK,
  EMPTY_REPLY,
  WITHHELD_TURN_CLASS,
  SCOPE_SOURCES,
  MEMORY_REPOSITORY_SOURCES,
  NATIVE_EXTRACTION_METHOD,
  JUDGE_MAX_TOKENS,
  FREEZE_CARD_VERSION,
  JUDGE_TIMEOUT_MS,
  USEFUL,
  shortHash,
  splitFor,
  isInsideGitWorkTree,
  defaultSetDir,
  defaultSetId,
  poolFor,
  mergePool,
  isDeclined,
  joinTurns,
  stratify,
  bySplitOf,
  droppedByReason,
  splitShortfall,
  cassetteKey,
  recordingSeam,
  errorClass,
  replyText,
  judgePool,
  resolveJudgeModel,
  blindMajority,
  goldFor,
  ensureDir,
  writeFile0600,
  toJsonl,
  jsonlLineCount,
  turnRecord,
  modelRowsFor,
  labelValidationDb,
  exportCards,
  cardTextById,
  importLabels,
  readNoteRow,
  noteRepoScope,
  deriveScope,
  readNativeProofRepos,
  memoryRepositoryBySession,
  memoryRepositoryFor,
  readNoteTexts,
  freezeSet,
  writeSet,
  writeTurns,
};

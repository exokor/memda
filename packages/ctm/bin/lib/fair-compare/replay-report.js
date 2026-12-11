'use strict';

// the REPLAY report —
// `fair-compare report --replay`.
//
// The smoke report reports an arm's BLIND grade; this report is the OLD-vs-NEW comparison the
// replay plan asks for. For each task it emits, next to the old run's numbers, the NEW run's:
//   * review rounds and the verdict of each round (from the run's DL record);
//   * the findings count per round, read from the dev instance's own `lane_final_reviews` /
//     `lane_review_findings` (migration v86) in the run's dev `core.db` copy — matched to a round by
//     its reviewed head, since the RunRecord predates the ticket id;
//   * the reviewer CACHE-READ SHARE per round (`usage.db` `usage_calls` rows for the round's reviewer
//     session): `cache_read / (input + cache_read + cache_write_5m + cache_write_1h)`;
//   * whether the reviewer had a shell and how many `Bash` tool calls it made, counted from the
//     reviewer session transcript under `--transcript-root` (read-only). When the transcript cannot be
//     located the cell is `unmeasured` with the reason — it is never guessed;
//   * whether a takeover fired and its trigger, from the lane's events (the record's `tookOver` /
//     `takeoverTrigger`);
//   * correctness — hidden F2P/P2P pass counts on each graded head, from the sealed map + `grade.json`;
//   * the cost split lead / workers / reviewer per segment (first draft, post-review head,
//     post-takeover head), re-read through `cost.js` `readCost` / `reviewerRootIds`.
//
// Everything it writes is AGGREGATE ONLY: no prompt text, no session ids, no machine/box names, no
// home paths. The old-run columns come from `--old-runs <path>`; a field the old file does not carry
// prints as `n/a` (never a fabricated 0).
//
// READ-ONLY on every database (opened `{readOnly:true, fileMustExist:true}`); the only writes are the
// report's own `report/replay.json` + `report/replay.md`.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { openMap, blindDirFor } = require('./blind');
const { readRunRecords, invalidEntries, infraDefectLines } = require('./grade-run');
const { readCost, withinWindow, toEpochMs, childIndex, descendantsOf, isTakeoverWorker } = require('./cost');
// fair-compare (test-only): the marker a `--force-t4` phantom row carries. The report EXCLUDES such rows
// (they are a harness seed, never a real review) from rounds / verdicts / findings / cache columns.
const { FORCED_T4_MARKER } = require('./force-t4');

const NA = 'n/a';
const USAGE_TABLE = 'usage_calls';
const FINAL_REVIEWS_TABLE = 'lane_final_reviews';
const REVIEW_FINDINGS_TABLE = 'lane_review_findings';

/** The usage_calls columns the cache-read share is built from (see the usage schema). */
const CACHE_TOKENS = Object.freeze(['input', 'cache_read', 'cache_write_5m', 'cache_write_1h']);
/** the columns a FIRST-CALL cache read needs on top of the share's — `ts` for "first",
 * `prompt_id` as the ledger's generation key (a worker's spawn and each resume start a new prompt, so
 * grouping a session's calls by `prompt_id` recovers its generations), and `model` so the LEGACY
 * takeover (a lead call on a different model than the lead's first call) can be detected from the same
 * read.
 */
const CALL_CACHE_COLUMNS = Object.freeze(['ts', 'prompt_id', 'model', 'input', 'cache_read', 'cache_write_5m', 'cache_write_1h']);
/** The columns this report reads from a `lane_final_reviews` row (a missing one reads as NULL). */
const FINAL_REVIEW_COLUMNS = Object.freeze([
  'id', 'round', 'head', 'verdict', 'state', 'findings_count', 'worker_ctm_session_id',
  'reviewer_mode', 'reviewer_reason', 'escalated_trigger', 'requested_at', 'settled_at',
]);
/** `lane_review_findings` is counted per `review_id` when a row carries no `findings_count`. */
const REVIEW_FINDINGS_COLUMNS = Object.freeze(['review_id', 'finding_id', 'status']);
/** Only a finding the round RAISED counts as new; a row re-listed as `fixed` does not. */
const NEW_FINDING_STATUS = 'new';
const TRANSCRIPT_EXTS = Object.freeze(['.jsonl', '.json']);
const MAX_WALK_DEPTH = 8;

/**
 * Where a reviewer session's transcript lives, stated for the reader (never a real path): the
 * claude-code project transcript for a session id, under the `--transcript-root` the caller passed.
 * The report only emits this convention plus `unmeasured` reasons — never a concrete session id.
 */
const TRANSCRIPT_CONVENTION = 'reviewer transcripts are read under --transcript-root as '
  + '<transcript-root>/**/<reviewer-session-id>.jsonl (the claude-code project transcript); '
  + 'a transcript that cannot be located is reported unmeasured with its reason';

/* ------------------------------------------------------------------ *
 * scalars / sqlite helpers
 * ------------------------------------------------------------------ */

function toNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function round6(value) {
  return Math.round(toNumber(value) * 1e6) / 1e6;
}

/** A number when the value is finite, else `n/a` (a missing old-run field is never a fabricated 0). */
function numOrNa(value) {
  return Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : NA;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // expected: an absent or corrupt JSON file reads as null
  }
}

function isIdentifier(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/** Open a DB read-only + file-must-exist, or null when it is absent/unopenable (never throws). */
function openReadOnly(file, openDb) {
  if (!file) return null;
  try {
    return (openDb || ((f) => new DatabaseSync(f, { readOnly: true, fileMustExist: true })))(file);
  } catch {
    return null; // expected: an absent data dir/temp DB simply contributes nothing
  }
}

function closeQuietly(db) {
  if (!db) return;
  try {
    db.close();
  } catch {
    /* expected: a failed close on a read-only handle is not the report */
  }
}

function hasTable(db, name) {
  if (!isIdentifier(name)) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false; // expected: an unreadable handle reads as empty
  }
}

function tableColumns(db, name) {
  if (!isIdentifier(name)) return new Set();
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => String(row.name)));
  } catch {
    return new Set(); // expected: a missing/unreadable table has no columns
  }
}

/** A SELECT list tolerating a column the table does not carry (it reads as NULL). */
function selectList(cols, wanted) {
  return wanted.map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
}

/* ------------------------------------------------------------------ *
 * lane_final_reviews / lane_review_findings (migration v86)
 * ------------------------------------------------------------------ */

/** Read the run's dev `lane_final_reviews` rows, plus a `review_id -> finding count` map from
 * `lane_review_findings`. Keyed by reviewed HEAD so a round can be matched to its row even though a
 * RunRecord carries no ticket id (the reviewed head is the shared key). A missing db/table reads as
 * empty — a `$0` run that never opened a review simply has none.
 * The per-round count is the round's NEW findings only. A finding the round re-listed as
 * `fixed` (or `persisting`) is not new, so the count is the number of `lane_review_findings` rows for
 * the review whose `status` is `new` — never the review's own `findings_count`, which counts every row
 * it listed including the ones it just fixed.
 * @returns {{rows:object[], byHead:Map<string,object[]>, newFindingsByReview:Map<string,number>,
 *            reviewIdsWithFindings:Set<string>}}
 */
function readFinalReviews(coreDbPath, opts = {}) {
  const empty = { rows: [], byHead: new Map(), newFindingsByReview: new Map(), reviewIdsWithFindings: new Set(), seeded: [] };
  const db = openReadOnly(coreDbPath, opts.openDb);
  if (!db) return empty;
  try {
    const rows = [];
    const seeded = [];
    if (hasTable(db, FINAL_REVIEWS_TABLE)) {
      const cols = tableColumns(db, FINAL_REVIEWS_TABLE);
      const select = selectList(cols, FINAL_REVIEW_COLUMNS);
      for (const row of db.prepare(`SELECT ${select} FROM ${FINAL_REVIEWS_TABLE} ORDER BY round ASC`).all()) {
        const parsed = {
          id: text(row.id),
          round: row.round == null ? null : Number(row.round),
          head: text(row.head),
          verdict: row.verdict == null ? null : String(row.verdict),
          state: text(row.state),
          findingsCount: row.findings_count == null ? null : Number(row.findings_count),
          workerCtmSessionId: row.worker_ctm_session_id == null ? null : String(row.worker_ctm_session_id),
          reviewerMode: row.reviewer_mode == null ? null : String(row.reviewer_mode),
          reviewerReason: row.reviewer_reason == null ? null : String(row.reviewer_reason),
          escalatedTrigger: row.escalated_trigger == null ? null : String(row.escalated_trigger),
          requestedAt: row.requested_at == null ? null : String(row.requested_at),
          settledAt: row.settled_at == null ? null : String(row.settled_at),
        };
        // fair-compare (test-only): a `--force-t4` phantom row is a HARNESS seed, never a real review —
        // it is pulled out so it can reach neither `rounds`/`verdicts`/`findings` nor the cache columns.
        if (parsed.reviewerReason === FORCED_T4_MARKER) { seeded.push(parsed); continue; }
        rows.push(parsed);
      }
    }
    // Per review: how many rows it listed, and how many of those are NEW (a `fixed`/`persisting` row is
    // the same finding re-reported, not a new one).
    const newFindingsByReview = new Map();
    const reviewIdsWithFindings = new Set();
    if (hasTable(db, REVIEW_FINDINGS_TABLE)) {
      const cols = tableColumns(db, REVIEW_FINDINGS_TABLE);
      const select = selectList(cols, REVIEW_FINDINGS_COLUMNS);
      for (const row of db.prepare(`SELECT ${select} FROM ${REVIEW_FINDINGS_TABLE}`).all()) {
        if (!cols.has('review_id')) continue;
        const id = text(row.review_id);
        reviewIdsWithFindings.add(id);
        if (cols.has('status') && String(row.status) !== NEW_FINDING_STATUS) continue;
        newFindingsByReview.set(id, (newFindingsByReview.get(id) || 0) + 1);
      }
    }
    const byHead = new Map();
    for (const row of rows) {
      if (!byHead.has(row.head)) byHead.set(row.head, []);
      byHead.get(row.head).push(row);
    }
    return { rows, byHead, newFindingsByReview, reviewIdsWithFindings, seeded };
  } catch {
    return empty; // expected: an unreadable core.db contributes no review rows
  } finally {
    closeQuietly(db);
  }
}

/** The NEW findings count of a review row: the findings-ledger's `new` rows for the review
 * when the ledger has any row for it (so a re-listed `fixed` row counts 0), else the review's own
 * `findings_count` (no ledger to be finer-grained with), else null.
 * @param {object|null} review
 * @param {{newFindingsByReview:Map<string,number>, reviewIdsWithFindings:Set<string>}} finalReviews
 */
function findingsFor(review, finalReviews) {
  if (!review) return null;
  const hasLedgerRows = review.id && finalReviews.reviewIdsWithFindings.has(review.id);
  if (hasLedgerRows) return finalReviews.newFindingsByReview.get(review.id) || 0;
  if (Number.isFinite(review.findingsCount)) return review.findingsCount;
  return null;
}

/** The final-review row a record round stands for: its reviewed head (and round, when ambiguous). */
function matchFinalReview(finalReviews, round) {
  const head = round && typeof round.head === 'string' ? round.head : '';
  if (!head) return null;
  const candidates = finalReviews.byHead.get(head) || [];
  if (!candidates.length) return null;
  const byRound = candidates.find((row) => Number(row.round) === Number(round.round));
  return byRound || candidates[0];
}

/* ------------------------------------------------------------------ *
 * reviewer cache-read share (usage.db usage_calls)
 * ------------------------------------------------------------------ */

/**
 * Every `usage_calls` row of one session inside `[since, until]`, ordered by ts ascending (a row with
 * no readable ts sorts last, stably). Each row is `{ts, promptId, input, cacheRead, cacheWrite}`,
 * where `cacheWrite = cache_write_5m + cache_write_1h`. Absent db/table/session reads as `[]`.
 * Read-only; never throws.
 */
function readSessionCalls(opts = {}) {
  const { usageDbPath, sessionId, since = null, until = null, openDb } = opts;
  if (!usageDbPath || !sessionId) return [];
  const db = openReadOnly(usageDbPath, openDb);
  if (!db) return [];
  try {
    if (!hasTable(db, USAGE_TABLE)) return [];
    const cols = tableColumns(db, USAGE_TABLE);
    const select = selectList(cols, CALL_CACHE_COLUMNS);
    const out = [];
    for (const row of db.prepare(`SELECT ${select} FROM ${USAGE_TABLE} WHERE session_id = ?`).all(String(sessionId))) {
      if (!withinWindow(row.ts == null ? '' : String(row.ts), since, until)) continue;
      out.push({
        ts: toEpochMs(row.ts == null ? '' : String(row.ts)),
        order: out.length,
        promptId: row.prompt_id == null ? '' : String(row.prompt_id),
        model: row.model == null ? '' : String(row.model),
        input: toNumber(row.input),
        cacheRead: toNumber(row.cache_read),
        cacheWrite: toNumber(row.cache_write_5m) + toNumber(row.cache_write_1h),
      });
    }
    out.sort((a, b) => {
      const at = a.ts === null ? Infinity : a.ts;
      const bt = b.ts === null ? Infinity : b.ts;
      return at === bt ? a.order - b.order : at - bt;
    });
    return out;
  } catch {
    return []; // expected: a torn/locked usage read contributes nothing
  } finally {
    closeQuietly(db);
  }
}

/** The FIRST call of an ordered call list as a compact cache cell (null when there is none). */
function firstCallCache(calls) {
  const first = (Array.isArray(calls) ? calls : [])[0];
  if (!first) return null;
  return { cacheRead: first.cacheRead, input: first.input, cacheWrite: first.cacheWrite };
}

/** The cache-read share of a call list: `cache_read / (input + cache_read + cache_write_5m + 1h)`. */
function shareOf(calls) {
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (const call of calls || []) {
    input += call.input;
    cacheRead += call.cacheRead;
    cacheWrite += call.cacheWrite;
  }
  const denominator = input + cacheRead + cacheWrite;
  return denominator > 0 ? round6(cacheRead / denominator) : null;
}

/**
 * Split one session's ordered calls into its GENERATIONS, keyed by `usage_calls.prompt_id` (the ledger's
 * per-prompt key: a worker's spawn and each resume open a new one), preserving first-appearance order.
 * A row with no prompt_id joins the current generation, so a ledger without the column reads as ONE
 * generation rather than a stack of anonymous ones.
 *
 * @returns {Array<{calls:object[]}>} one entry per generation, in first-seen order
 */
function generationsOf(calls) {
  const out = [];
  const index = new Map();
  for (const call of calls || []) {
    const key = call.promptId || (out.length ? `__gen${out.length - 1}` : '__gen0');
    if (!index.has(key)) { index.set(key, out.length); out.push({ calls: [] }); }
    out[index.get(key)].calls.push(call);
  }
  return out;
}

/** The reviewer cache-read share for one session: `cache_read / (input + cache_read + cache_write_5m +
 * cache_write_1h)`, summed over the session's `usage_calls` rows inside `[since, until]`. Returns null
 * when the db/table/session has no row (never a fabricated 0).
 * The FIRST call's own cache tokens ride along as `firstCall`, and the ordered calls as
 * `calls`-count + `generations` (a warm reviewer resume reuses one session id across rounds, so its
 * later generations' first calls are visible here too).
 * @returns {{share:number|null, calls:number, cacheReadTokens:number, inputTokens:number,
 *            cacheCreationTokens:number, firstCall:{cacheRead:number,input:number,cacheWrite:number}|null,
 *            generations:Array<{calls:object[]}>}|null}
 */
function cacheReadShareForSession(opts = {}) {
  const rows = readSessionCalls(opts);
  if (!rows.length) return null;
  const generations = generationsOf(rows);
  return {
    share: shareOf(rows),
    calls: rows.length,
    cacheReadTokens: rows.reduce((sum, call) => sum + call.cacheRead, 0),
    inputTokens: rows.reduce((sum, call) => sum + call.input, 0),
    cacheCreationTokens: rows.reduce((sum, call) => sum + call.cacheWrite, 0),
    firstCall: firstCallCache(rows),
    generations,
  };
}

/* ------------------------------------------------------------------ *
 * reviewer shell (transcript scan, read-only)
 * ------------------------------------------------------------------ */

/** Every `tool_use` block named `Bash` under `node`, as `{id}` (its tool_use id, when present). */
function collectBashUses(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectBashUses(item, out);
    return;
  }
  if (node.type === 'tool_use' && node.name === 'Bash') out.push({ id: node.id == null ? null : String(node.id) });
  for (const value of Object.values(node)) collectBashUses(value, out);
}

/** Every `tool_result` under `node`, as `tool_use_id -> {isError, text}` (its denial text). */
function collectToolResults(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectToolResults(item, out);
    return;
  }
  if (node.type === 'tool_result' && node.tool_use_id != null) {
    out.set(String(node.tool_use_id), { isError: Boolean(node.is_error), text: resultText(node.content) });
  }
  for (const value of Object.values(node)) collectToolResults(value, out);
}

/** The plain text of a `tool_result` content (a string or an array of text blocks). */
function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : '')).join('\n');
  }
  return '';
}

/** Does a denial result say the shell was unavailable (rather than the command merely failing)? */
function isShellRefusal(result) {
  if (!result || !result.isError) return false;
  return /no such tool|tool not available|not available: bash/i.test(result.text);
}

/** Scan a provider transcript's text for shell evidence. Returns the number of AVAILABLE `Bash`
 * `tool_use` blocks and whether a shell was available: a transcript that declares its tool inventory
 * (`tools: [...]`) decides from that list; otherwise a positive `Bash` call count proves a shell was
 * there, and with neither we answer `null` (`unmeasured`) rather than guess.
 * An optional `[since, until]` window (the round's own request..settle) restricts the count
 * to that round's calls — a warm reviewer resume reused the SAME session id across rounds, so the whole
 * session's total would otherwise be repeated for every round. The window applies only when BOTH bounds
 * are known; a line with no timestamp of its own cannot be attributed to a round and is skipped by a
 * windowed scan (attributing it to every round is exactly the double count being fixed). A `Bash` call
 * whose result is a "No such tool available: Bash" refusal (the warm resume lost the shell — the
 * product observation) is not counted and marks the round `hadShell:false`.
 */
function scanTranscriptForShell(raw, { since = null, until = null } = {}) {
  const sinceMs = toEpochMs(since);
  const untilMs = toEpochMs(until);
  const windowed = sinceMs !== null && untilMs !== null;
  let declared = null;
  const bashUses = [];
  const results = new Map();
  const inventoryOf = (node) => {
    if (declared !== null || !node || typeof node !== 'object') return;
    if (Array.isArray(node.tools)) {
      const names = node.tools
        .map((tool) => (typeof tool === 'string' ? tool : (tool && (tool.name || tool.type)) || ''))
        .filter((name) => typeof name === 'string' && name);
      if (names.length) declared = names;
    }
  };
  for (const line of String(raw).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // expected: a non-JSON banner line in the transcript
    }
    if (windowed) {
      const tsMs = toEpochMs(parsed && parsed.timestamp != null ? parsed.timestamp : '');
      if (tsMs === null) continue; // an untimed line belongs to no round -> never counted twice
      if (tsMs < sinceMs || tsMs > untilMs) continue;
    }
    inventoryOf(parsed);
    collectBashUses(parsed, bashUses);
    collectToolResults(parsed, results);
  }
  let bashCalls = 0;
  let refused = 0;
  for (const use of bashUses) {
    if (use.id && isShellRefusal(results.get(use.id))) { refused += 1; continue; }
    bashCalls += 1;
  }
  const declaredShell = declared ? declared.includes('Bash') : null;
  let hadShell;
  if (declaredShell === false) hadShell = false;
  else if (refused > 0 && bashCalls === 0) hadShell = false;
  else if (declaredShell === true) hadShell = true;
  else hadShell = bashCalls > 0 ? true : null;
  return { bashCalls, hadShell, toolInventorySeen: Boolean(declared) };
}

/** Find `<sessionId>.json[l]` anywhere under `root` (bounded depth), or null. */
function walkForSessionFile(root, sessionId, { readDir, stat, depth = 0 } = {}) {
  if (!root || depth > MAX_WALK_DEPTH) return null;
  let names = [];
  try {
    names = readDir(root);
  } catch {
    return null; // expected: an unreadable directory holds no transcript
  }
  for (const name of names) {
    const full = path.join(root, name);
    let info = null;
    try {
      info = stat(full);
    } catch {
      continue; // expected: a racing/unreadable entry
    }
    if (info && typeof info.isDirectory === 'function' && info.isDirectory()) {
      const hit = walkForSessionFile(full, sessionId, { readDir, stat, depth: depth + 1 });
      if (hit) return hit;
      continue;
    }
    const ext = path.extname(name);
    if (TRANSCRIPT_EXTS.includes(ext) && name.slice(0, name.length - ext.length) === sessionId) return full;
  }
  return null;
}

/**
 * The reviewer-shell cell for one round: locate the reviewer session's transcript under
 * `transcriptRoot` and count its `Bash` tool calls. Read-only. When it cannot be measured the cell is
 * `{measured:false, bashCalls:null, hadShell:null, reason}` — never a guess.
 */
function inspectReviewerShell(opts = {}) {
  const {
    transcriptRoot, sessionId, since = null, until = null,
    readFile = fs.readFileSync, readDir = fs.readdirSync, stat = fs.statSync,
  } = opts;
  if (!transcriptRoot) return { measured: false, bashCalls: null, hadShell: null, reason: 'transcript_root_not_given' };
  if (!sessionId) return { measured: false, bashCalls: null, hadShell: null, reason: 'reviewer_session_unknown' };
  const file = walkForSessionFile(transcriptRoot, sessionId, { readDir, stat });
  if (!file) return { measured: false, bashCalls: null, hadShell: null, reason: 'transcript_not_found' };
  let raw = '';
  try {
    raw = String(readFile(file, 'utf8'));
  } catch {
    return { measured: false, bashCalls: null, hadShell: null, reason: 'transcript_unreadable' };
  }
  const scan = scanTranscriptForShell(raw, { since, until });
  return {
    measured: true,
    bashCalls: scan.bashCalls,
    hadShell: scan.hadShell,
    reason: scan.hadShell === null ? 'tool_inventory_absent' : null,
  };
}

/** A task-level rollup of the per-round shell cells; `fully measured` or an `unmeasured` reason. */
function rollupShell(perRound) {
  const shells = perRound.map((round) => round.reviewerShell).filter(Boolean);
  if (!shells.length) return { measured: false, bashCalls: null, hadShell: null, reason: 'no_review_round' };
  const measured = shells.filter((shell) => shell.measured);
  if (!measured.length) return { measured: false, bashCalls: null, hadShell: null, reason: shells[0].reason || 'unmeasured' };
  return {
    measured: measured.length === shells.length,
    bashCalls: measured.reduce((sum, shell) => sum + toNumber(shell.bashCalls), 0),
    hadShell: measured.some((shell) => shell.hadShell === true)
      ? true
      : (measured.every((shell) => shell.hadShell === false) ? false : null),
    reason: measured.length === shells.length ? null : 'partially_unmeasured',
  };
}

/* ------------------------------------------------------------------ *
 * correctness (sealed map + grade.json)
 * ------------------------------------------------------------------ */

/** the two failure classes a graded F2P failure can carry. */
const ORACLE_GAP = 'oracle_gap_candidate';
const BEHAVIOUR = 'behaviour';

/** the failing F2P tests of one graded head as `{name, failureClass}`. `failureClass` comes
 * from the grader (`oracle_gap_candidate` | `behaviour`); anything else — including a grade.json
 * written before the class existed — reads `behaviour`, because an unknown is never called an oracle
 * gap. A grade that carried only `f2p.failed` names is still usable, with every name `behaviour`.
 */
function failureRows(grade) {
  const raw = grade && grade.f2p && Array.isArray(grade.f2p.failures) ? grade.f2p.failures : [];
  const rows = raw
    .map((f) => ({
      name: f && f.name != null ? String(f.name) : null,
      failureClass: f && f.failureClass === ORACLE_GAP ? ORACLE_GAP : BEHAVIOUR,
    }))
    .filter((f) => f.name);
  if (rows.length) return rows;
  const names = grade && grade.f2p && Array.isArray(grade.f2p.failed) ? grade.f2p.failed : [];
  return names.filter((n) => n != null).map((name) => ({ name: String(name), failureClass: BEHAVIOUR }));
}

function gradeCounts(grade) {
  const f2p = grade && grade.f2p ? grade.f2p : {};
  const p2p = grade && grade.p2p ? grade.p2p : {};
  const f2pPass = toNumber(f2p.pass);
  const f2pFail = toNumber(f2p.fail);
  const p2pPass = toNumber(p2p.pass);
  const p2pFail = toNumber(p2p.fail);
  return {
    resolved: Boolean(grade && grade.resolved),
    f2p: { pass: f2pPass, total: f2pPass + f2pFail },
    p2p: { pass: p2pPass, total: p2pPass + p2pFail },
    // the failing tests, with their class. `f2p`/`p2p` keep their old numeric shape.
    failures: failureRows(grade),
  };
}

/** the F2P test names that EVERY graded arm of one task failed — the run's `all_arms_fail`
 * set (a test no arm could pass carries no arm-to-arm signal). With fewer than two graded heads the
 * set is empty: one arm failing a test is that arm's failure, not evidence that no arm can pass it.
 */
function allArmsFailNames(items) {
  const list = (Array.isArray(items) ? items : []).filter((item) => item && Array.isArray(item.failures));
  if (list.length < 2) return new Set();
  let shared = new Set(list[0].failures.map((f) => f.name));
  for (const item of list.slice(1)) {
    const names = new Set(item.failures.map((f) => f.name));
    shared = new Set([...shared].filter((name) => names.has(name)));
  }
  return shared;
}

/** the resolve rate of ONE task's graded arms, three ways.
 * * `raw` — resolved exactly as the grader reported it (every f2p and p2p test passed).
 * * `excludingOracleGap` — an item counts as RESOLVED when its only failures are failing F2P tests
 *   classified `oracle_gap_candidate` (the test pins a hidden literal no arm could know, so the
 *   failure is the benchmark's, not the arm's) and it has no P2P failure. A `behaviour` F2P failure
 *   or any P2P failure still counts as unresolved.
 * * `excludingAllArmsFail` — the same rule, but excluding instead the F2P tests in this run's
 *   `all_arms_fail` set (every graded arm failed them, so they cannot separate arms).
 * `n` is the number of graded arms; `rate` is `resolved / n`, or null when nothing was graded.
 */
function resolveRateColumns(items) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  const allArmsFail = allArmsFailNames(list);
  const columns = {
    raw: { resolved: 0, n: list.length, rate: null },
    excludingOracleGap: { resolved: 0, n: list.length, rate: null },
    excludingAllArmsFail: { resolved: 0, n: list.length, rate: null },
  };
  for (const item of list) {
    const failures = Array.isArray(item.failures) ? item.failures : failureRows(item);
    const p2pFail = toNumber(item.p2p && item.p2p.total) - toNumber(item.p2p && item.p2p.pass) > 0;
    if (item.resolved) {
      columns.raw.resolved += 1;
      columns.excludingOracleGap.resolved += 1;
      columns.excludingAllArmsFail.resolved += 1;
      continue;
    }
    if (p2pFail || !failures.length) continue;
    if (failures.every((f) => f.failureClass === ORACLE_GAP)) columns.excludingOracleGap.resolved += 1;
    if (failures.every((f) => allArmsFail.has(f.name))) columns.excludingAllArmsFail.resolved += 1;
  }
  for (const key of Object.keys(columns)) {
    columns[key].rate = columns[key].n ? columns[key].resolved / columns[key].n : null;
  }
  columns.allArmsFail = [...allArmsFail].sort();
  return columns;
}

/** The counts of `resolveRateColumns` summed over tasks (rates over all arms, not an average of rates). */
function sumResolveRates(columnsList) {
  const out = {
    raw: { resolved: 0, n: 0, rate: null },
    excludingOracleGap: { resolved: 0, n: 0, rate: null },
    excludingAllArmsFail: { resolved: 0, n: 0, rate: null },
    allArmsFail: [],
  };
  for (const columns of columnsList) {
    if (!columns) continue;
    for (const key of ['raw', 'excludingOracleGap', 'excludingAllArmsFail']) {
      out[key].resolved += toNumber(columns[key] && columns[key].resolved);
      out[key].n += toNumber(columns[key] && columns[key].n);
    }
    out.allArmsFail.push(...(columns.allArmsFail || []));
  }
  for (const key of ['raw', 'excludingOracleGap', 'excludingAllArmsFail']) {
    out[key].rate = out[key].n ? out[key].resolved / out[key].n : null;
  }
  out.allArmsFail = [...new Set(out.allArmsFail)].sort();
  return out;
}

/** `taskId -> [{which, arm, ...gradeCounts}]`, from the sealed map joined to each head's grade.json. */
function readGrades(hiddenRoot) {
  const byTask = new Map();
  if (!hiddenRoot) return byTask;
  let map = null;
  try {
    map = openMap({ hiddenRoot });
  } catch {
    return byTask; // expected: no sealed map -> nothing graded yet
  }
  for (const [blindId, entries] of Object.entries(map)) {
    const grade = readJson(path.join(blindDirFor(hiddenRoot, blindId), 'grade.json'));
    if (!grade) continue;
    for (const entry of entries || []) {
      if (!byTask.has(entry.taskId)) byTask.set(entry.taskId, []);
      byTask.get(entry.taskId).push({ which: entry.which, arm: entry.arm, ...gradeCounts(grade) });
    }
  }
  return byTask;
}

/* ------------------------------------------------------------------ *
 * cost split per segment (cost.js readCost / reviewerRootIds)
 * ------------------------------------------------------------------ */

/** One segment's split, re-read through cost.js when a usage db is given, else from the stored Cost.
 * The segment's own `costWindow.excludeReviewers` (and its numeric since/until) is passed
 * THROUGH to `readCost` — a `deepseek_first_draft` segment excludes its reviewer, so a review that
 * opened before the segment's `until` must not be re-summed into the first draft.
 */
async function segmentCost({ segment, usageDbPath, coreDbPath, deps }) {
  const stored = segment.costUsd && typeof segment.costUsd === 'object' ? segment.costUsd : null;
  if (usageDbPath && typeof deps.readCost === 'function') {
    const window = segment.costWindow || {};
    const cost = await deps.readCost({
      usageDbPath,
      coreDbPath,
      rootCtmSessionIds: window.rootCtmSessionIds || [],
      reviewerRootIds: window.reviewerRootIds || [],
      since: window.since == null ? null : window.since,
      until: window.until == null ? null : window.until,
      excludeReviewers: Boolean(window.excludeReviewers),
      settleMs: 0,
    });
    if (cost) return splitOf(cost);
  }
  return stored ? splitOf(stored) : NA;
}

function splitOf(cost) {
  return {
    lead: numOrNa(cost.lead),
    workers: numOrNa(cost.workers),
    reviewers: numOrNa(cost.reviewers),
    // the fourth part. A stored Cost/record written before the feature carries no
    // `takeover`, so it reads `n/a` (never a fabricated 0 that would silently shrink the total).
    takeover: numOrNa(cost.takeover),
    total: numOrNa(cost.usd),
  };
}

/** The cell shown when the record's own attempt has no ledgers to read — never a guess. */
function unmeasuredSplit() {
  return { unmeasured: true, reason: 'no ledgers for this attempt' };
}

/**
 * `{label: split}` for the DL record's segments (first draft, post-review head, post-takeover head).
 * When the task's ledgers could not be resolved to its OWN attempt (`ledgers.resolved === false`) the
 * segments read `unmeasured (no ledgers for this attempt)` rather than another attempt's figures.
 */
async function segmentCosts({ dl, usageDbPath, coreDbPath, deps, resolved = true }) {
  const out = {};
  const segments = dl && Array.isArray(dl.record.segments) ? dl.record.segments : [];
  for (const segment of segments) {
    const label = segment && segment.label ? String(segment.label) : null;
    if (!label) continue;
    out[label] = resolved
      ? await segmentCost({ segment, usageDbPath, coreDbPath, deps })
      : unmeasuredSplit();
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * old-run columns (--old-runs)
 * ------------------------------------------------------------------ */

function pickCost(cost, keys) {
  for (const key of keys) {
    if (cost[key] !== null && cost[key] !== undefined && cost[key] !== '' && Number.isFinite(Number(cost[key]))) {
      return Number(cost[key]);
    }
  }
  return NA;
}

/** Map one old-run lane onto the report's old columns; a field the file lacks prints as `n/a`. */
function oldLaneFields(lane) {
  const rounds = Array.isArray(lane.reviewRounds) ? lane.reviewRounds : (Array.isArray(lane.rounds) ? lane.rounds : null);
  const cost = lane.cost && typeof lane.cost === 'object' ? lane.cost : null;
  return {
    rounds: rounds ? rounds.length : NA,
    verdicts: rounds ? rounds.map((round) => (round && round.verdict != null ? String(round.verdict) : NA)) : NA,
    findings: rounds
      ? rounds.map((round) => {
        if (!round) return NA;
        const value = round.findingsCount !== undefined ? round.findingsCount : round.findings;
        return value === null || value === undefined ? NA : toNumber(value);
      })
      : NA,
    cost: cost
      ? {
        lead: pickCost(cost, ['leadUsd', 'lead']),
        workers: pickCost(cost, ['workersUsd', 'workers']),
        reviewers: pickCost(cost, ['reviewersUsd', 'reviewers']),
        total: pickCost(cost, ['totalUsd', 'total', 'usd']),
      }
      : NA,
  };
}

/** `slug -> old columns`, from the `--old-runs` file (or an already-parsed object). */
function parseOldRuns(input) {
  const doc = typeof input === 'string' ? readJson(input) : (input && typeof input === 'object' ? input : null);
  const bySlug = new Map();
  for (const lane of doc && Array.isArray(doc.lanes) ? doc.lanes : []) {
    if (lane && typeof lane.slug === 'string' && lane.slug) bySlug.set(lane.slug, oldLaneFields(lane));
  }
  return bySlug;
}

/* ------------------------------------------------------------------ *
 * first-call cache reads per reviewer round / worker generation / takeover
 * ------------------------------------------------------------------ */

const WORKER_TABLE = 'worker_sessions';
const WORKER_COLUMNS = Object.freeze(['ctm_session_id', 'parent_ctm_session_id', 'launch_json', 'title']);

/**
 * The run's dev `worker_sessions` rows (the delegation tree + the fresh-takeover titles), camelCased.
 * Read-only; a missing/unreadable table reads as `[]`.
 */
function readWorkerRows(coreDbPath, opts = {}) {
  const db = openReadOnly(coreDbPath, opts.openDb);
  if (!db) return [];
  try {
    if (!hasTable(db, WORKER_TABLE)) return [];
    const cols = tableColumns(db, WORKER_TABLE);
    const select = selectList(cols, WORKER_COLUMNS);
    return db.prepare(`SELECT ${select} FROM ${WORKER_TABLE}`).all().map((row) => ({
      ctmSessionId: text(row.ctm_session_id),
      parentCtmSessionId: text(row.parent_ctm_session_id),
      launchJson: row.launch_json == null ? '' : String(row.launch_json),
      title: text(row.title),
    }));
  } catch {
    return []; // expected: an unreadable worker table contributes no generations
  } finally {
    closeQuietly(db);
  }
}

/** The ctm-session ids of a run's reviewer workers (a `finalReviewId`/`checkpointReviewId` launch). */
function reviewerIdsOf(rows) {
  const set = new Set();
  for (const row of rows || []) {
    let launch = null;
    try { launch = row.launchJson ? JSON.parse(row.launchJson) : null; } catch { launch = null; /* expected: a corrupt launch_json classifies as nothing */ }
    if (launch && (launch.finalReviewId || launch.checkpointReviewId) && row.ctmSessionId) set.add(row.ctmSessionId);
  }
  return set;
}

/** A whole subtree (roots + recursive descendants) of the worker tree, as a Set of ctm ids. */
function subtreeOf(roots, children) {
  const set = new Set();
  for (const root of roots || []) {
    set.add(root);
    for (const child of descendantsOf(root, children)) set.add(child);
  }
  return set;
}

/** (part b): the legacy mid-conversation switch's first call — the first call whose model
 * differs from the FIRST call's model, or null when the session stayed on one model.
 */
function firstSwitchedCall(calls) {
  const first = (calls || [])[0];
  if (!first) return null;
  const firstModel = first.model || 'unknown';
  for (const call of calls) {
    if ((call.model || 'unknown') !== firstModel) return call;
  }
  return null;
}

/** A call's cache columns as a report cell (`cache_read` / `cache_write_5m+1h` / `input`). */
function cacheCell(call) {
  if (!call) return { cacheRead: null, cacheWrite: null, input: null };
  return { cacheRead: call.cacheRead, cacheWrite: call.cacheWrite, input: call.input };
}

/** one task's FIRST-CALL cache reads, aggregate-only (no session id ever reaches the
 * report). Three parts, each read out of the arm's own ledger window:
 *   * `reviewerRounds` — one row per round (from `lane_final_reviews`, as `readFinalReviews` already
 *     orders them): the round's first call's cache_read / cache_write / input, plus the round read share;
 *   * `workerGenerations` — every worker session under the arm's lead (the reviewer and takeover subtrees
 *     excluded — they are their own parts), split into its generations by `usage_calls.prompt_id` (a
 *     spawn and each resume open a new prompt); each generation's FIRST call's cache_read / cache_write /
 *     input;
 *   * `takeover` — the takeover's first call: the fresh-takeover worker's first call (`fresh_worker`), or
 *     (legacy) the lead's first call on a model other than its first call's model (`legacy_lead_switch`).
 * @param {{coreDbPath:string|null, usageDbPath:string|null, leadIds:string[], reviewerRootIds:string[],
 *          record:object|null, perRound:object[], deps:object}} ctx
 */
function cacheReadsForTask(ctx) {
  const { coreDbPath, usageDbPath, leadIds = [], reviewerRootIds = [], record, perRound = [], deps = {} } = ctx;
  const window = (record && record.costWindow) || {};
  const since = window.since == null ? null : window.since;
  const until = window.until == null ? null : window.until;
  const workerRows = readWorkerRows(coreDbPath, deps);
  const children = childIndex(workerRows.map((row) => ({ ctmSessionId: row.ctmSessionId, parentCtmSessionId: row.parentCtmSessionId })));
  const reviewerSubtree = subtreeOf([...new Set([...reviewerRootIds, ...reviewerIdsOf(workerRows)])], children);
  const read = (sessionId) => readSessionCalls({ usageDbPath, sessionId, since, until, openDb: deps.openDb });

  const leads = (Array.isArray(leadIds) ? leadIds : []).map(text).filter(Boolean);
  const workerIds = [];
  for (const lead of leads) {
    for (const id of descendantsOf(lead, children)) {
      if (reviewerSubtree.has(id) || workerIds.includes(id)) continue;
      workerIds.push(id);
    }
  }
  // A run's dev instance holds EVERY arm, so the fresh-takeover scan is scoped to THIS arm's leads'
  // subtree — otherwise another arm's `fresh takeover` worker would be read into this arm's row.
  const ownSubtree = new Set([...leads, ...workerIds]);
  const takeoverRoots = workerRows
    .filter((row) => isTakeoverWorker(row) && ownSubtree.has(row.ctmSessionId))
    .map((row) => row.ctmSessionId)
    .filter(Boolean);
  const takeoverSubtree = subtreeOf(takeoverRoots, children);
  for (const id of takeoverSubtree) {
    const at = workerIds.indexOf(id);
    if (at !== -1) workerIds.splice(at, 1);
  }

  // (1) Reviewer rounds: the record's own rounds, each with its reviewer's first call + read share.
  const reviewerRounds = perRound.map((round) => ({
    round: round.round == null ? null : Number(round.round),
    ...cacheCell(round.reviewerFirstCall),
    share: round.cacheReadShare == null ? null : round.cacheReadShare,
  }));

  // (2) Worker generations: every non-reviewer, non-takeover worker under the arm's lead, in tree order,
  // each split by `prompt_id` into its spawn + resumes.
  const workerGenerations = [];
  workerIds.forEach((id, workerIndex) => {
    generationsOf(read(id)).forEach((generation, genIndex) => {
      workerGenerations.push({
        worker: workerIndex + 1,
        generation: genIndex + 1,
        ...cacheCell(generation.calls[0]),
        share: shareOf(generation.calls),
      });
    });
  });

  // (3) Takeover first call: a FRESH worker's first call, else the LEGACY lead model switch's first call.
  let takeover = null;
  for (const id of [...takeoverSubtree].sort()) {
    const calls = read(id);
    if (!calls.length) continue;
    takeover = { kind: 'fresh_worker', ...cacheCell(calls[0]), share: shareOf(calls) };
    break;
  }
  if (!takeover) {
    for (const lead of leads) {
      const switched = firstSwitchedCall(read(lead));
      if (switched) {
        takeover = { kind: 'legacy_lead_switch', model: switched.model || 'unknown', ...cacheCell(switched), share: null };
        break;
      }
    }
  }
  return { reviewerRounds, workerGenerations, takeover };
}

/* ------------------------------------------------------------------ *
 * the report
 * ------------------------------------------------------------------ */

function readRunId(runRoot) {
  const run = readJson(path.join(runRoot, 'run.json'));
  return (run && run.runId) || path.basename(runRoot);
}

/** (C): `<runRoot>/dev-ledgers/<name>` when the run snapshotted the dev instance's ledgers
 * before teardown, else null. Keeps this for the LEGACY flat snapshot only — a run that
 * snapshots per attempt (the `dev-ledgers/<attempt-ts>/` layout) is resolved by `resolveLedgers`.
 */
function devLedgerPath(runRoot, name) {
  if (!runRoot) return null;
  const file = path.join(runRoot, 'dev-ledgers', name);
  try { return fs.existsSync(file) ? file : null; } catch { return null; /* expected: an unreadable path reads as absent */ }
}

/** Does `dir` hold at least one snapshot ledger file (`core.db` / `usage.db`)? */
function hasLedgerFiles(dir) {
  if (!dir) return false;
  return ['core.db', 'usage.db'].some((name) => {
    try { return fs.existsSync(path.join(dir, name)); } catch { return false; /* expected: an unreadable path reads as absent */ }
  });
}

/** every distinct ledger LOCATION a run left under `<runRoot>/dev-ledgers/` — the flat
 * snapshot dir itself (`dev-ledgers/core.db`) when present, plus each per-attempt subdirectory
 * (`dev-ledgers/<attempt-ts>/core.db`). Two or more locations mean a record without its own
 * `ledgersDir` cannot be attributed to one attempt.
 */
function ledgerLocations(runRoot, { readDir = fs.readdirSync, stat = fs.statSync } = {}) {
  const base = path.join(String(runRoot || ''), 'dev-ledgers');
  let names = [];
  try { names = readDir(base); } catch { return []; /* expected: no snapshot at all */ }
  const locations = [];
  if (names.includes('core.db') || names.includes('usage.db')) locations.push(base);
  for (const name of names) {
    if (name === 'core.db' || name === 'usage.db') continue;
    const dir = path.join(base, name);
    let info = null;
    try { info = stat(dir); } catch { continue; /* expected: a racing entry */ }
    if (info && typeof info.isDirectory === 'function' && info.isDirectory() && hasLedgerFiles(dir)) locations.push(dir);
  }
  return locations;
}

/** The reviewer-shell reason for a round whose ledgers could not be resolved to its own attempt. */
const NO_LEDGERS_REASON = 'no_ledgers_for_attempt';
/** The exact cell shown for an unresolvable attempt — never a figure from another one. */
const UNMEASURED_LEDGERS = 'unmeasured (no ledgers for this attempt)';

/** The ledger a task's record must be read against. A record is read against the ledgers of
 * ITS OWN attempt and never another's:
 *   * an explicit `--core-db`/`--usage-db` wins outright (mode `explicit`);
 *   * the record's own `ledgersDir` wins next, even when it is MISSING — a missing dir reads
 *     `unmeasured`, NOT another attempt's figures (mode `attempt` / `unmeasured`);
 *   * with no `ledgersDir`, the run's SINGLE attempt is unambiguous and is used (mode `default`);
 *   * no ledgers at all reads `none` (the stored-cost fallback);
 *   * two or more attempts and no `ledgersDir` on the record reads `unmeasured`.
 */
function resolveLedgers({ record, runRoot, explicitCore = null, explicitUsage = null, deps = {} } = {}) {
  if (explicitCore || explicitUsage) return { mode: 'explicit', dir: null, unmeasured: false };
  const named = record && record.ledgersDir ? String(record.ledgersDir) : null;
  if (named) {
    return hasLedgerFiles(named)
      ? { mode: 'attempt', dir: named, unmeasured: false }
      : { mode: 'unmeasured', dir: null, unmeasured: true };
  }
  const locations = ledgerLocations(runRoot, deps);
  if (locations.length === 1) return { mode: 'default', dir: locations[0], unmeasured: false };
  if (locations.length === 0) return { mode: 'none', dir: null, unmeasured: false };
  return { mode: 'unmeasured', dir: null, unmeasured: true };
}

async function buildTaskRow(ctx) {
  const {
    taskId, taskRecords, gradesByTask, oldBySlug,
    transcriptRoot, explicitCore, explicitUsage, runRoot, deps,
  } = ctx;
  const dl = taskRecords.find((rec) => rec.arm === 'DL') || null;
  const recordRounds = dl && Array.isArray(dl.record.rounds) ? dl.record.rounds : [];

  // read THIS record's own attempt, never a neighbouring attempt's ledgers.
  const ledgers = resolveLedgers({ record: dl && dl.record, runRoot, explicitCore, explicitUsage, deps });
  const coreDbPath = explicitCore || (ledgers.dir ? path.join(ledgers.dir, 'core.db') : null);
  const usageDbPath = explicitUsage || (ledgers.dir ? path.join(ledgers.dir, 'usage.db') : null);
  const finalReviews = readFinalReviews(coreDbPath, deps);

  // fair-compare (test-only) `--force-t4`: the phantom seed row's HEAD is not a real round — the harness
  // seeded it (at the lane's BASE commit, at lane creation) so a single real request_changes round trips T4. Drop
  // every record round at a seeded head so the seed reaches neither `rounds`/`verdicts`/`findings` nor
  // perRound (its findings/cache columns are already absent because the seeded row never enters `byHead`).
  // Product round numbers are NOT renumbered: because the seed sits at a DIFFERENT head, the product counts
  // it, so the first REAL round is 2 — the report states that as `roundOffset: 1` rather than relabelling.
  const seededHeads = new Set((finalReviews.seeded || []).map((row) => row.head));
  const rounds = seededHeads.size ? recordRounds.filter((round) => !seededHeads.has(round && round.head)) : recordRounds;
  const forcedT4Seed = (finalReviews.seeded || []).length > 0;

  const perRound = [];
  for (const round of rounds) {
    // A record whose attempt has no ledgers is never matched against (or measured with) another's.
    const review = ledgers.unmeasured ? null : matchFinalReview(finalReviews, round);
    const reviewerSession = review ? review.workerCtmSessionId : null;
    // the round's OWN window (requested..settled), not the session's whole total — a warm
    // reviewer resume reuses one session id across rounds, so the total would otherwise repeat per row.
    const since = review ? review.requestedAt : null;
    const until = review ? review.settledAt : null;
    const cache = reviewerSession
      ? cacheReadShareForSession({ usageDbPath, sessionId: reviewerSession, since, until, openDb: deps.openDb })
      : null;
    perRound.push({
      round: round.round == null ? null : Number(round.round),
      verdict: round.verdict != null ? String(round.verdict) : (review && review.verdict ? review.verdict : null),
      findings: review ? findingsFor(review, finalReviews) : null,
      cacheReadShare: cache ? cache.share : null,
      // the round's FIRST call's cache tokens.
      reviewerFirstCall: cache ? cache.firstCall : null,
      unmeasured: ledgers.unmeasured,
      reviewerShell: ledgers.unmeasured
        ? { measured: false, bashCalls: null, hadShell: null, reason: NO_LEDGERS_REASON }
        : inspectReviewerShell({
          transcriptRoot, sessionId: reviewerSession, since, until,
          readFile: deps.readFile, readDir: deps.readDir, stat: deps.stat,
        }),
    });
  }

  // first-call cache reads per reviewer round / worker generation / takeover. Read from
  // the record's own window (its `costWindow` roots are the arm's leads + out-of-tree reviewer roots).
  const costWindow = (dl && dl.record && dl.record.costWindow) || {};
  const reviewerRootIds = Array.isArray(costWindow.reviewerRootIds) ? costWindow.reviewerRootIds : [];
  const leadIds = (Array.isArray(costWindow.rootCtmSessionIds) ? costWindow.rootCtmSessionIds : [])
    .filter((id) => !reviewerRootIds.includes(id));
  const cacheColumns = ledgers.unmeasured
    ? { reviewerRounds: [], workerGenerations: [], takeover: null }
    : cacheReadsForTask({ coreDbPath, usageDbPath, leadIds, reviewerRootIds, record: dl && dl.record, perRound, deps });

  return {
    taskId,
    // fair-compare (test-only): whether a `--force-t4` phantom row was found for this task (and excluded),
    // and the +1 the seed adds to the product's real round numbers (the first real round is 2, not 1).
    forcedT4Seed,
    ...(forcedT4Seed ? { roundOffset: 1 } : {}),
    // Aggregate only: the resolution MODE, never a path (a home path must never reach the report).
    ledgers: { mode: ledgers.mode },
    rounds: rounds.length,
    verdicts: perRound.map((round) => round.verdict),
    findings: perRound.map((round) => round.findings),
    perRound,
    reviewerShell: rollupShell(perRound),
    cacheColumns,
    takeover: {
      fired: Boolean(dl && dl.record.tookOver),
      trigger: dl && dl.record.takeoverTrigger ? String(dl.record.takeoverTrigger) : null,
    },
    correct: gradesByTask.get(taskId) || [],
    // the task's resolve rate raw, and with each failure class excluded.
    resolveRates: resolveRateColumns(gradesByTask.get(taskId) || []),
    cost: await segmentCosts({ dl, usageDbPath, coreDbPath, deps, resolved: !ledgers.unmeasured }),
    old: oldBySlug.get(taskId) || { rounds: NA, verdicts: NA, findings: NA, cost: NA },
  };
}

/** `{runRoot, hiddenRoot, coreDbPath?, usageDbPath?, transcriptRoot?, oldRunsPath?, deps?} ->
 * {runId, tasks, transcriptRootGiven, transcriptConvention}` and writes `report/replay.json` +
 * `report/replay.md`. Aggregates only; never a session id, a prompt or a box name.
 * Every task resolves its OWN attempt's ledgers (`resolveLedgers`), so a run with several
 * attempts is never read through one attempt's snapshot.
 */
async function buildReplayReport(opts = {}) {
  const { runRoot, hiddenRoot, transcriptRoot = null, oldRunsPath = null } = opts;
  // (C): the dev instance's own ledgers are deleted at teardown, so fall back to the run's
  // `<runRoot>/dev-ledgers/` snapshot — unless the caller named a path (which wins per file).
  const explicitCore = opts.coreDbPath || null;
  const explicitUsage = opts.usageDbPath || null;
  const deps = { readCost, ...(opts.deps || {}) };

  const runId = readRunId(runRoot);
  const records = readRunRecords(runRoot);
  const gradesByTask = readGrades(hiddenRoot);
  const oldBySlug = oldRunsPath ? parseOldRuns(oldRunsPath) : new Map();

  const taskIds = [...new Set(records.map((rec) => rec.taskId))].sort();
  const tasks = [];
  for (const taskId of taskIds) {
    tasks.push(await buildTaskRow({
      taskId,
      taskRecords: records.filter((rec) => rec.taskId === taskId),
      gradesByTask,
      oldBySlug,
      transcriptRoot,
      explicitCore,
      explicitUsage,
      runRoot,
      deps,
    }));
  }

  const report = {
    runId,
    transcriptRootGiven: Boolean(transcriptRoot),
    transcriptConvention: TRANSCRIPT_CONVENTION,
    // the run's infra defects (invalid records), listed for rerun — never an arm outcome.
    defects: invalidEntries(records),
    // the run-level resolve rate, raw and with each failure class excluded.
    resolveRates: sumResolveRates(tasks.map((task) => task.resolveRates)),
    tasks,
  };
  writeReplayReport(hiddenRoot, runRoot, report);
  return report;
}

function writeReplayReport(hiddenRoot, runRoot, report) {
  const dir = path.join(hiddenRoot || runRoot, 'report');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'replay.json'), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'replay.md'), renderReplayMarkdown(report));
  return dir;
}

/* ------------------------------------------------------------------ *
 * markdown
 * ------------------------------------------------------------------ */

function cell(value) {
  if (value === null || value === undefined) return NA;
  if (Array.isArray(value)) return value.length ? value.map((v) => cell(v)).join(', ') : '—';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(round6(value));
  return String(value);
}

function formatCost(cost) {
  if (!cost || typeof cost !== 'object') return NA;
  if (cost.unmeasured) return UNMEASURED_LEDGERS;
  // lead / workers / reviewers / takeover = total (the four parts still sum to the total).
  return `${cell(cost.lead)} / ${cell(cost.workers)} / ${cell(cost.reviewers)} / ${cell(cost.takeover)} = ${cell(cost.total)}`;
}

function formatShell(shell) {
  if (!shell || !shell.measured) {
    // an attempt with no ledgers of its own is named as such, never a bare `unmeasured`.
    if (shell && shell.reason === NO_LEDGERS_REASON) return UNMEASURED_LEDGERS;
    return `unmeasured${shell && shell.reason ? ` (${shell.reason})` : ''}`;
  }
  const had = shell.hadShell === null ? 'unknown' : (shell.hadShell ? 'yes' : 'no');
  return `shell:${had} bash:${cell(shell.bashCalls)}`;
}

function formatCorrect(correct) {
  if (!Array.isArray(correct) || !correct.length) return NA;
  return correct
    .map((entry) => `${entry.which}:f2p ${cell(entry.f2p.pass)}/${cell(entry.f2p.total)} p2p ${cell(entry.p2p.pass)}/${cell(entry.p2p.total)}${entry.resolved ? '' : ' (unresolved)'}`)
    .join('; ');
}

/** One resolve-rate cell, `resolved/n (pct%)`, or `n/a` when nothing was graded. */
function formatRate(column) {
  if (!column || !column.n) return NA;
  return `${column.resolved}/${column.n} (${round6(column.rate * 100)}%)`;
}

/** One markdown row of the resolve-rate table. */
function resolveRateRow(scope, columns) {
  const cols = columns || {};
  return [
    scope,
    cell(cols.raw ? cols.raw.n : null),
    formatRate(cols.raw),
    formatRate(cols.excludingOracleGap),
    formatRate(cols.excludingAllArmsFail),
  ].join(' | ').replace(/^/, '| ').replace(/$/, ' |');
}

function renderReplayMarkdown(report) {
  const lines = [];
  lines.push('# fair-compare replay report');
  lines.push('');
  lines.push(`Run: ${report.runId} · tasks: ${report.tasks.length} · transcript root: ${report.transcriptRootGiven ? 'given' : 'not given'}`);
  lines.push('');
  lines.push(`Transcript convention — ${report.transcriptConvention}`);
  lines.push('');
  lines.push('## Per task (new next to old)');
  lines.push('');
  lines.push('| task | rounds (new) | rounds (old) | verdicts (new) | verdicts (old) | findings (new) | findings (old) | takeover (new) | correct (new) | cost l/w/r/t (new) | cost l/w/r/t (old) | forced T4 seed |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const task of report.tasks) {
    lines.push([
      task.taskId,
      cell(task.rounds),
      cell(task.old.rounds),
      cell(task.verdicts),
      cell(task.old.verdicts),
      cell(task.findings),
      cell(task.old.findings),
      task.takeover.fired ? `yes (${cell(task.takeover.trigger)})` : 'no',
      formatCorrect(task.correct),
      formatCost(task.cost.deepseek_first_draft || null),
      formatCost(task.old.cost),
      task.forcedT4Seed ? 'yes' : 'no',
    ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
  }
  lines.push('');
  lines.push('## Resolve rates');
  lines.push('');
  lines.push('Rates are over graded arm heads (one per arm per task). `raw` is the grader verdict. In `excluding oracle_gap_candidate`, an arm counts as resolved when its only failing F2P tests pin a hidden literal no arm could know; in `excluding all_arms_fail`, when its only failing F2P tests were failed by EVERY graded arm of that task. A P2P failure is never excluded, and a `behaviour` F2P failure is never excluded.');
  lines.push('');
  lines.push('| scope | arms (n) | raw | excluding oracle_gap_candidate | excluding all_arms_fail |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const task of report.tasks) lines.push(resolveRateRow(task.taskId, task.resolveRates));
  lines.push(resolveRateRow('all tasks', report.resolveRates));
  lines.push('');
  const allArmsFailTasks = report.tasks.filter((task) => task.resolveRates && (task.resolveRates.allArmsFail || []).length);
  if (allArmsFailTasks.length) {
    lines.push('F2P tests every graded arm failed (excluded in the third column):');
    for (const task of allArmsFailTasks) {
      lines.push(`- ${task.taskId}: ${task.resolveRates.allArmsFail.map((name) => `\`${name}\``).join(', ')}`);
    }
    lines.push('');
  }
  lines.push('## Per round (new)');
  lines.push('');
  lines.push('| task | round | verdict | findings | reviewer cache-read share | reviewer shell |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const task of report.tasks) {
    for (const round of task.perRound) {
      lines.push([
        task.taskId,
        cell(round.round),
        cell(round.verdict),
        round.unmeasured ? UNMEASURED_LEDGERS : cell(round.findings),
        round.unmeasured ? UNMEASURED_LEDGERS : (round.cacheReadShare === null ? NA : cell(round.cacheReadShare)),
        formatShell(round.reviewerShell),
      ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
    }
  }
  // the lanes the harness could not run to a head (a vendor dialog, a no-future refusal, an
  // arm-purity violation) are listed for RERUN — they are infra defects, not arm outcomes.
  lines.push('## Infra defects (rerun)');
  lines.push('');
  const defectLines = infraDefectLines(report.defects || []);
  if (!defectLines.length) {
    lines.push('None.');
  } else {
    for (const line of defectLines) lines.push(`- ${line}`);
  }
  lines.push('');
  lines.push('## Cost per segment (new)');
  lines.push('');
  lines.push('| task | segment | lead | workers | reviewers | takeover | total |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const task of report.tasks) {
    for (const [label, split] of Object.entries(task.cost)) {
      lines.push([
        task.taskId,
        label,
        cell(split.lead),
        cell(split.workers),
        cell(split.reviewers),
        cell(split.takeover),
        cell(split.total),
      ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
    }
  }
  lines.push('');
  lines.push('## First-call cache reads (new)');
  lines.push('');
  lines.push('First call per reviewer round / worker generation / takeover; cache_write = cache_write_5m + cache_write_1h.');
  lines.push('');
  lines.push('| task | part | which | cache_read | cache_write | input | read share |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const task of report.tasks) {
    for (const row of renderCacheRows(task)) {
      lines.push([
        task.taskId,
        row.part,
        row.which,
        cell(row.cacheRead),
        cell(row.cacheWrite),
        cell(row.input),
        cell(row.share),
      ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * The first-call cache table's rows for one task, as `{part, which, cacheRead, cacheWrite, input,
 * share}`. An arm whose ledgers could not be resolved prints a single `unmeasured` row rather than a
 * fabricated cell, and an arm with no measured part prints none.
 */
function renderCacheRows(task) {
  const cols = task && task.cacheColumns;
  if (!cols) return [];
  if (!cols.reviewerRounds.length && !cols.workerGenerations.length && !cols.takeover) {
    return [{ part: 'unmeasured', which: UNMEASURED_LEDGERS, cacheRead: null, cacheWrite: null, input: null, share: null }];
  }
  const rows = [];
  for (const round of cols.reviewerRounds) {
    rows.push({ part: 'reviewer_round', which: cell(round.round), ...round });
  }
  for (const gen of cols.workerGenerations) {
    rows.push({ part: 'worker_generation', which: `w${gen.worker}.g${gen.generation}`, ...gen });
  }
  if (cols.takeover) {
    rows.push({
      part: 'takeover',
      which: cols.takeover.kind,
      cacheRead: cols.takeover.cacheRead,
      cacheWrite: cols.takeover.cacheWrite,
      input: cols.takeover.input,
      share: cols.takeover.share,
    });
  }
  return rows;
}

module.exports = {
  buildReplayReport,
  renderReplayMarkdown,
  parseOldRuns,
  readFinalReviews,
  findingsFor,
  matchFinalReview,
  cacheReadShareForSession,
  // the first-call cache columns' pieces (exported for the focused test).
  readSessionCalls,
  firstCallCache,
  shareOf,
  generationsOf,
  cacheReadsForTask,
  readWorkerRows,
  firstSwitchedCall,
  renderCacheRows,
  scanTranscriptForShell,
  inspectReviewerShell,
  rollupShell,
  readGrades,
  gradeCounts,
  // failure classes and the three resolve rates.
  failureRows,
  allArmsFailNames,
  resolveRateColumns,
  sumResolveRates,
  ORACLE_GAP,
  BEHAVIOUR,
  segmentCosts,
  segmentCost,
  resolveLedgers,
  ledgerLocations,
  hasLedgerFiles,
  devLedgerPath,
  NO_LEDGERS_REASON,
  UNMEASURED_LEDGERS,
  TRANSCRIPT_CONVENTION,
};

'use strict';

// The LANE OUTCOME
// LEDGER's one writer — the strict label, the closed-set failure codes, the EM's `drop_cause`, the
// declared/observed needs and the counts the label was computed from, in ONE row per lane
// (`program_lane_outcomes`, lib/migrations/v78-program-lane-outcomes.js).
//
// WHY THIS MODULE EXISTS. Nothing recorded WHICH jobs a lane's model failed at, so no model choice ever
// improved. The ledger answers with one strict LABEL per lane and a closed set of FAILURE codes, written at
// lane end by the three end writers (program-ops.js#laneEnd, lane-create.js#endLaneAfterFailure,
// lane-close.js#recordLaneCloseOutcome). This module is the ONLY writer of the ledger, so the label rule
// and the code vocabulary live here once.
//
// THE LABEL IS DERIVED, NEVER AN OPINION. `labelFor` is a pure function of five FACTS — the ended
// record, the lane's landed-job count, its unmet done criteria, its failure codes and the EM's
// `drop_cause`:
//
//   delivered      = ended.outcome === 'completed' && landed > 0 && criteriaUnmet === 0
//   not_delivered  = ended.outcome in ('dropped','stopped')
//                    && (dropCause === 'model_failed' || failureCodes.length > 0)
//   unmeasured     = everything else — INCLUDING a completed lane with no landed job (the
//                    `completed_no_landing` shape) and a lane the EM dropped as `superseded`
//                    ("only `model_failed`, or a failure code, makes a dropped lane count
//                    against the model"; superseded drops are not model failures).
//
// A SIXTH FACT IS CHECKED FIRST: `landingPending` (a job of this lane is still queued/running). A lane
// ends when its turn does, but its landing jobs usually outlive it, so an unsettled lane is `unmeasured`
// whatever the other facts say — see `settled` in lib/migrations/v78-program-lane-outcomes.js and
// `refreshUnsettledLaneOutcomes` below, which recomputes it once the jobs finish.
//
// FAILURE CODES COME FROM STRUCTURED RECORDS ONLY. A text grep for "unsupported tool" matches
// source code a lane merely READ (checked and discarded) — so the
// transcript walker below looks at exactly two things: `tool_result` blocks whose own `is_error` is set,
// and codex tool-OUTPUT records. File text a lane read is never a signal.
//
// NOTHING HERE NAMES A MODEL, A RULE OR A NEED FROM A WORD LIST: the needs are the
// closed NEEDS enum, observed from tool CALLS and token counts, and the failure codes are the closed
// FAILURE_CODES enum. There is no "strong model" and no cue list.
//
// READ-ONLY INPUTS, ONE WRITE. Everything this module reads (the lane row, its reports' criteria, its
// worker rows, the landing queue files, the transcripts) is read-only; the single write is the ledger row
// through the caller's own db handle. Transcript bytes are read through lib/transcript-source.js — the
// one sanctioned transcript reader (lint/transcript-open.config.json).
//
// NO SYNCHRONOUS GIT ON THE CALLER'S THREAD. A lane end runs on the CTM server's main thread, so the
// landing root (`<git common dir>`) is resolved through lib/program/main-divergence.js's ASYNCHRONOUS
// runner — the seam that replaced lib/landing/git.js#commonDir's synchronous child for exactly this
// reason (`bin/main-thread-lint.js`'s `cli-only-require` rule; lib/main-thread-lint-exemptions.json
// carries the reviewed sync-row exceptions, and this module deliberately is not one of them).

const path = require('node:path');
const util = require('node:util');

const { getLane } = require('./store-read');
// The durable old->new id
// graph, so the machine id recorded on a lane OUTCOME row is the machine's current id after a genuine
// re-key (the stored lane row itself is never rewritten). A leaf module — no cycle.
const { canonicalMachineId } = require('../machine-identity-continuity');
// The closed NEEDS set has ONE definition on this branch — the lane-create door
// (lib/program/lane-create-args.js) parses and validates it, and this module re-exports the same frozen
// array rather than keeping a second copy that could drift. The require is one-way (lane-create-args →
// lib/program/staffing → lib/launch-model-override/lib/env-flags), so there is no cycle.
const { NEEDS } = require('./lane-create-args');
const { readLaneCriteriaReports } = require('../storage/program-criteria-store');
const { ensureProgramLaneOutcomesSchema } = require('../migrations/v78-program-lane-outcomes');
// The 20 policy columns on the ledger (cell/pair/role/review/cost/escapes), ensured just
// after v78's base table on the same handle.
const { ensureLaneOutcomePolicyColumnsSchema } = require('../migrations/v89-lane-outcome-policy-columns');
// The nine ledger/receipt outcome columns and the two review-row facts they read.
const { ensureLaneOutcomeLedgerColumnsSchema } = require('../migrations/v90-lane-review-ledger');
// The marker reader the row builder uses for the lane's declared cell, role pair, review
// level and policy. `readLaneMarker` is the ONE reader (lib/program/lane-marker.js); absence is "no
// marker" (null), never a throw here.
const { readLaneMarker } = require('./lane-marker');
// The review-policy vocabulary — `review_rounds` is 0 (not NULL) only for a final/final2
// lane that produced no verdict row yet (`isFinalPolicy`, the ONE definition of "goes through the
// final-review door").
const { isFinalPolicy } = require('../lane-review/constants');
// The sibling lane's FRESH-TAKEOVER record. On a final-policy lane, T4 (a second final
// verdict) and T7 (no progress) now start a NEW strong worker (`startFreshTakeover`) instead of switching
// the lead model, so the lane's `modelChoice.source` no longer reads `'escalation'` for them — the only
// durable trace is the `lane.stage` event `activeTakeover` reads. Requiring it here (a leaf read: it holds
// no edge back into this module) keeps ONE reader for that record rather than a second copy of its SQL.
const { activeTakeover, FRESH_TAKEOVER_TRIGGERS } = require('../lane-review/fresh-takeover');
// The DEFAULT `readLaneCost` — the lane's real money from the usage ledger
// over its whole session tree (lead, delegated workers, final reviewer, fresh-takeover worker). It is
// a leaf read (it holds no edge back into this module), so requiring it here is safe.
const {
  readLaneCost: defaultReadLaneCost,
  COST_SCHEMA_VERSION,
  SOURCE: COST_SOURCE,
  READ_OK: COST_READ_OK,
  READ_NO_SESSIONS: COST_READ_NO_SESSIONS,
  READ_READ_FAILED: COST_READ_FAILED,
} = require('../lane-policy/lane-cost');
// The harness NAMES the provider-root read matches on. They live HERE, in the caller, not
// in lib/lane-policy/lane-cost.js — that directory names no vendor or product (the vendor-name census
// scans every file under it). The reader binds these as parameters, so the list is data, never SQL text.
const PROVIDER_ROOT_AGENTS = Object.freeze(['claude', 'codex', 'dsh']);
const landingQueue = require('../landing/queue');
const transcriptSource = require('../transcript-source');

// The three needs an EM may DECLARE, re-exported from the lane-create door (ONE definition —
// see the require above). Observed needs come from the same closed set.
// The closed failure-code vocabulary. `api_error:<status>` and `tool_unsupported:<tool>` carry their
// own suffix (see `normalizeFailureCode`) — the BASE name is what this list holds.
const FAILURE_CODES = Object.freeze(['model_error', 'api_error', 'tool_unsupported', 'escalated',
  'stalled', 'criteria_unmet', 'landing_failed', 'launch_failed']);
// "long_context when max turn context exceeds 200 000 tokens" -- the standard context window,
// taken from its one CTM home (lib/ctx-window-tiers.js's first tier, the same one
// lib/session-token-usage.js snaps to), never a second literal.
const LONG_CONTEXT_TOKENS = require('../ctx-window-tiers').STANDARD_CTX_WINDOW;
// The EM's one extra field at lane end, required when the outcome is `dropped`.
const DROP_CAUSES = Object.freeze(['superseded', 'owner_cancelled', 'model_failed', 'blocked', 'other']);
// The code prefixes that carry a suffix of their own (see FAILURE_CODES).
const SUFFIX_CODES = Object.freeze(['api_error', 'tool_unsupported']);
// The two Anthropic SERVER tools this route refuses, keyed by the name the refusal itself prints
// (`web_search`/`web_fetch`, lib/model-proxy/chat-request-translators.js#_serverToolOnlyRefusal) — the
// code names the CLIENT tool the lane called (WebSearch/WebFetch), which is what an EM reads.
const SERVER_TOOL_NAMES = Object.freeze({ web_search: 'WebSearch', web_fetch: 'WebFetch' });
// The TL transcript is read as a bounded prefix: an unruly 100 MB transcript must not turn one lane end
// into a stall. A failure recorded past the cap is not seen — reported as a real limit, never guessed at.
const DEFAULT_MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
// A lane can own a THOUSAND worker transcripts (observed: 1,104 workers, 3.3 GB of text). Read one at a
// time and fold each record as it is parsed — never build one array of every record — or a lane end
// OOMs the CTM main heap. TWO independent bounds keep the whole read finite: at most this many files,
// and at most this many bytes across them. Both are reported (never silently dropping the rest).
const LANE_TRANSCRIPT_MAX_FILES = 64;
const LANE_TRANSCRIPT_TOTAL_BYTES = 64 * 1024 * 1024;
const LANDED_STATES = Object.freeze(['landed']);
const FAILED_STATES = Object.freeze(['failed', 'rejected']);

// --- the pure rules --------------------------------------------------------------------------------

/** The caller's clock as epoch ms (`deps.now` may be ms, a Date, or a function returning either). */
function nowMsOf(now) {
  const value = typeof now === 'function' ? now() : now;
  const ms = value instanceof Date ? value.getTime() : new Date(value === undefined ? Date.now() : value).getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}

function isoOf(ms) {
  return new Date(ms).toISOString();
}

/** A JSON array of strings, or `[]` — a corrupt column is "nothing stored", never a throw (REPORT: value). */
function parseArray(text) {
  try {
    const value = JSON.parse(text === undefined || text === null ? '[]' : String(text));
    return Array.isArray(value) ? value : [];
  } catch {
    return []; // expected: a hand-edited/legacy JSON column is "nothing stored" (REPORT: value)
  }
}

/**
 * Is this a well-formed failure code — a closed FAILURE_CODES name, optionally carrying the one
 * suffix its own entry allows (`api_error:400`, `tool_unsupported:WebSearch`)? Anything else is refused,
 * so the ledger's vocabulary cannot drift.
 */
function isFailureCode(code) {
  const text = String(code === undefined || code === null ? '' : code).trim();
  if (!text) return false;
  const at = text.indexOf(':');
  if (at < 0) return FAILURE_CODES.includes(text);
  const base = text.slice(0, at);
  const suffix = text.slice(at + 1);
  return SUFFIX_CODES.includes(base) && !!suffix && !suffix.includes(':');
}

/** The same rule as a normaliser: a well-formed code passes through, anything else is dropped. */
function normalizeFailureCode(code) {
  const text = String(code === undefined || code === null ? '' : code).trim();
  return isFailureCode(text) ? text : '';
}

/** Deduped, sorted, closed-vocabulary only — the ONE place a failure-code list is built. */
function normalizeFailureCodes(codes) {
  const out = new Set();
  for (const code of Array.isArray(codes) ? codes : []) {
    const normalized = normalizeFailureCode(code);
    if (normalized) out.add(normalized);
  }
  return [...out].sort();
}

/** Deduped, declared-order-preserving NEEDS only (an unknown need is dropped, never invented). */
function normalizeNeeds(needs) {
  const out = [];
  for (const need of Array.isArray(needs) ? needs : []) {
    const text = String(need === undefined || need === null ? '' : need).trim();
    if (NEEDS.includes(text) && !out.includes(text)) out.push(text);
  }
  return out;
}

/** The EM's `drop_cause`, or '' — an unknown value is refused by the caller's own validation. */
function normalizeDropCause(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  return DROP_CAUSES.includes(text) ? text : '';
}

/**
 * The ONE strict label. Pure over the five facts the caller already holds, so the branch table is
 * testable without a store.
 *
 * @param {{ended?:object|null, landed?:number, criteriaUnmet?:number, failureCodes?:string[],
 *          dropCause?:string|null, landingPending?:boolean}} facts
 * @returns {'delivered'|'not_delivered'|'unmeasured'}
 */
function labelFor(facts = {}) {
  const ended = facts.ended && typeof facts.ended === 'object' ? facts.ended : null;
  const outcome = String(ended && ended.outcome ? ended.outcome : '').trim();
  const landed = Number(facts.landed) > 0 ? Number(facts.landed) : 0;
  const criteriaUnmet = Number(facts.criteriaUnmet) > 0 ? Number(facts.criteriaUnmet) : 0;
  const codes = Array.isArray(facts.failureCodes) ? facts.failureCodes : [];
  const dropCause = normalizeDropCause(facts.dropCause);
  // FIRST, and unconditional: a lane whose landing story is not over has no label yet. Reading it as
  // `not_delivered` would blame the model for a job that has simply not landed (`settled = 0`, the
  // migration's column) — the very mistake this ledger exists to stop. A later recomputation
  // (`refreshUnsettledLaneOutcomes`) settles it from the same facts.
  if (facts.landingPending === true) return 'unmeasured';
  if (outcome === 'completed' && landed > 0 && criteriaUnmet === 0) return 'delivered';
  if ((outcome === 'dropped' || outcome === 'stopped')
      && (dropCause === 'model_failed' || codes.length > 0)) return 'not_delivered';
  return 'unmeasured';
}

// --- structured transcript records ---------------------------------------------------------

/** One text block list → its text (a block may be a bare string, `{text}`, or a nested content list). */
function blockText(content) {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => blockText(part)).filter(Boolean).join('\n');
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (content.content !== undefined) return blockText(content.content);
    if (typeof content.output === 'string') return content.output;
  }
  return '';
}

/** Every block of one message `content` value, as a flat array (a bare object/string becomes `[it]`). */
function blocksOf(content) {
  if (Array.isArray(content)) return content;
  return content === undefined || content === null ? [] : [content];
}

/**
 * The tool name a `server_tool_unsupported` refusal names, mapped to the CLIENT tool an EM recognises
 * (`web_search` → `WebSearch`). A refusal that names no known server tool keeps its own token, so the
 * code is never invented and never loses the fact.
 */
function serverToolNameOf(text) {
  const match = /server tool(?:s)?\s*\(([^)]*)\)/i.exec(text) || /server_tool_unsupported[^\n]*?\b(web_search|web_fetch)\b/i.exec(text);
  const raw = match ? String(match[1] || match[0] || '') : '';
  const names = raw.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean);
  for (const name of names) {
    if (SERVER_TOOL_NAMES[name]) return SERVER_TOOL_NAMES[name];
  }
  const first = names[0] || '';
  return first ? first : 'unknown';
}

/**
 * Classify ONE structured error text into closed failure codes (possibly several). Returns `[]` when the
 * text carries none of the three signals — an unknown error stays uncoded rather than
 * guessed at.
 */
function failureCodesOfText(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  if (!raw) return [];
  const out = [];
  if (/server_tool_unsupported/.test(raw)) out.push(`tool_unsupported:${serverToolNameOf(raw)}`);
  if (/issue with the selected model/i.test(raw)) out.push('model_error');
  const api = /API Error:?\s*(\d{3})/.exec(raw);
  if (api) out.push(`api_error:${api[1]}`);
  else if (/"type"\s*:\s*"invalid_request_error"|"type"\s*:\s*"api_error"/.test(raw)) out.push('api_error');
  return normalizeFailureCodes(out);
}

/**
 * The observed needs + failure codes + token facts of ONE parsed transcript record list. STRUCTURED ONLY:
 * a claude `tool_result` block counts only when the block itself says `is_error`; a codex
 * `custom_tool_call_output`/`function_call_output` record counts as a tool OUTPUT (its own type is the
 * structural marker). A file a lane READ is `tool_result` content WITHOUT `is_error` — the case the
 * method note discarded — and is therefore silent.
 *
 * The fold is split into three pieces (`createSignalAccumulator` + `foldTranscriptRecord` +
 * `finishSignals`) so a caller can STREAM records in one at a time instead of holding them all: a lane
 * with 1,104 worker transcripts cannot afford the whole array in memory (see LANE_TRANSCRIPT_MAX_FILES).
 *
 * @param {Array<object>} records parsed JSONL records
 * @returns {{failureCodes:string[], needs:string[], tokens:number|null, maxContext:number}}
 */
function extractTranscriptSignals(records) {
  const acc = createSignalAccumulator();
  for (const record of Array.isArray(records) ? records : []) foldTranscriptRecord(acc, record);
  return finishSignals(acc);
}

/** A fresh accumulator for the streaming fold — the mutable state `extractTranscriptSignals` held inline. */
function createSignalAccumulator() {
  return { codes: [], needs: new Set(), maxContext: 0 };
}

/** Fold ONE parsed transcript record into `acc` — the per-record body of the signal walk (mutates `acc`). */
function foldTranscriptRecord(acc, record) {
  if (!record || typeof record !== 'object') return;
  const message = record.message && typeof record.message === 'object' ? record.message : null;
  const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
  const content = message ? message.content : (payload && payload.content !== undefined ? payload.content : undefined);
  // Tool CALLS → observed needs. WebSearch/WebFetch are the two counted; a call is a fact whether
  // or not it succeeded.
  for (const block of blocksOf(content)) {
    if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue;
    const name = String(block.name || '');
    if (name === 'WebSearch' || name === 'WebFetch') acc.needs.add('web_research');
  }
  // Tool RESULTS → failure codes, ONLY when the block itself is flagged as an error.
  for (const block of blocksOf(content)) {
    if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
    if (block.is_error !== true && block.isError !== true) continue;
    acc.codes.push(...failureCodesOfText(blockText(block.content)));
  }
  // codex: the tool OUTPUT record type is the structural marker (its text is the tool's own output).
  const payloadType = payload ? String(payload.type || '') : '';
  if (payloadType === 'custom_tool_call_output' || payloadType === 'function_call_output') {
    acc.codes.push(...failureCodesOfText(blockText(payload.output !== undefined ? payload.output : payload.content)));
  }
  // Anthropic API errors surface as a `system` record's own error field (exactly these are counted).
  if (record.type === 'system' && (typeof record.error === 'string' || record.subtype === 'api_error')) {
    acc.codes.push(...failureCodesOfText(String(record.error || '')));
  }
  const usage = message && message.usage && typeof message.usage === 'object' ? message.usage : null;
  if (usage) {
    const context = Number(usage.input_tokens || 0) + Number(usage.cache_read_input_tokens || 0)
      + Number(usage.cache_creation_input_tokens || 0);
    if (Number.isFinite(context) && context > acc.maxContext) acc.maxContext = context;
  }
}

/** The final signals of a folded accumulator — the same object `extractTranscriptSignals` has always returned. */
function finishSignals(acc) {
  if (acc.maxContext > LONG_CONTEXT_TOKENS) acc.needs.add('long_context');
  return {
    failureCodes: normalizeFailureCodes(acc.codes),
    needs: normalizeNeeds([...acc.needs]),
    tokens: acc.maxContext > 0 ? acc.maxContext : null,
    maxContext: acc.maxContext,
  };
}

/** Walk JSONL text ONE line at a time, handing each parsed record to `visit` — never builds an array. */
function forEachTranscriptRecord(text, visit) {
  const raw = String(text === undefined || text === null ? '' : text);
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    try {
      visit(JSON.parse(trimmed));
    } catch {
      /* expected: a half-written line (a live transcript's last line) is not a record (REPORT: value) */
    }
  }
}

/** JSONL text → parsed records, skipping lines that do not parse (a truncated tail is not an error). */
function parseTranscriptRecords(text) {
  const records = [];
  forEachTranscriptRecord(text, (record) => records.push(record));
  return records;
}

// --- the readers this module owns ----------------------------------------------------------------

/**
 * The transcript paths of a lane: its own TL session FIRST, then its delegated workers
 * (`worker_sessions.parent_ctm_session_id` is that session) NEWEST first, at most
 * `deps.maxTranscriptFiles` of them ("failure codes from the TL AND the lane's worker transcripts").
 * The worker query carries its own SQL `LIMIT` so a lane with 1,104 workers never materialises the ids.
 * Missing tables, a missing column or a lane with no session read as `[]`.
 */
function defaultTranscriptPaths(db, lane, sessionIds, deps = {}) {
  const maxFiles = boundOr(deps.maxTranscriptFiles, LANE_TRANSCRIPT_MAX_FILES);
  const ownIds = (Array.isArray(sessionIds) ? sessionIds : []).filter(Boolean).map(String);
  // worker_sessions.parent_ctm_session_id is the lead: the lane's session is the parent of its workers.
  // rowid DESC is the spawn order (the table has no WITHOUT ROWID) — the newest workers come first.
  let workerIds = [];
  try {
    const rows = db.prepare('SELECT ctm_session_id FROM worker_sessions WHERE parent_ctm_session_id = ? ORDER BY rowid DESC LIMIT ?')
      .all(String(lane.ctmSessionId || ''), maxFiles);
    workerIds = (rows || []).map((row) => String((row && row.ctm_session_id) || '')).filter(Boolean);
  } catch {
    /* expected: no worker_sessions table / no column — the lane simply has no worker transcripts */
  }
  const ids = [];
  const seenIds = new Set();
  for (const id of [...ownIds, ...workerIds]) {
    if (id && !seenIds.has(id)) { seenIds.add(id); ids.push(id); }
  }
  if (!ids.length) return [];
  const paths = [];
  const seenPaths = new Set();
  try {
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(`SELECT ctm_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id IN (${placeholders})`).all(...ids);
    const byId = new Map();
    for (const row of rows || []) {
      const id = String((row && row.ctm_session_id) || '');
      const p = String((row && row.jsonl_path) || '').trim();
      if (id && p && !byId.has(id)) byId.set(id, p);
    }
    // Walk the ORDERED id list (TL first, workers newest first) and stop at the file cap.
    for (const id of ids) {
      const p = byId.get(id);
      if (p && !seenPaths.has(p)) {
        seenPaths.add(p);
        paths.push(p);
        if (paths.length >= maxFiles) break;
      }
    }
  } catch {
    /* expected: no agent_sessions table / no column — no transcript is readable for this lane */
  }
  return paths;
}

/** The raw `failure_json` texts of a lane's worker rows ("plus worker failure_json"). */
function defaultWorkerFailures(db, lane) {
  try {
    const rows = db.prepare('SELECT failure_json FROM worker_sessions WHERE parent_ctm_session_id = ? AND failure_json != ?').all(String(lane.ctmSessionId || ''), '');
    return (rows || []).map((row) => String((row && row.failure_json) || '')).filter(Boolean);
  } catch {
    return []; // expected: no worker_sessions table — the lane has no worker failure record
  }
}

/**
 * The worker `failure_json` records (`{class, code, ...}`, lib/session-create/delegate-worker/
 * parts/02-retire-worker.js#markWorkerTerminal) as closed failure codes. The worker vocabulary is its own
 * (budget/lifecycle codes); only the codes that NAME a model or API fault map into the ledger's closed
 * set — everything else is dropped rather than guessed at.
 */
function failureCodesOfWorkerRecords(texts) {
  const out = [];
  for (const text of Array.isArray(texts) ? texts : []) {
    let record = null;
    try {
      record = JSON.parse(String(text));
    } catch {
      record = null; // expected: a corrupt/legacy failure_json is "no failure record" (REPORT: value)
    }
    if (!record || typeof record !== 'object') continue;
    const token = `${String(record.class || '')} ${String(record.code || '')} ${String(record.reason || '')}`.toLowerCase();
    if (/model/.test(token)) out.push('model_error');
    if (/api|http|status|(?:^|\D)[45]\d\d(?:\D|$)/.test(token)) out.push('api_error');
    if (/unsupported/.test(token)) out.push('tool_unsupported:unknown');
  }
  return normalizeFailureCodes(out);
}

/**
 * The lane's landing facts, from the landing queue's own files (jobs/<id>.json, joined by
 * `submittedBy.session` — the join the census used). A job submitted by another session is not this
 * lane's; a job with no session is unattributed and counts against nobody.
 *
 * `pending` is the SETTLEMENT fact: a job whose state is not a final ANSWER — `landed`, `failed`
 * (or the legacy `rejected`), or `canceled`/`cancelled`. EVERY other state counts as pending,
 * including the terminal-but-unfinished `blocked`/`parked_conflict` (a conflict hold can still be
 * resumed and land, so it is not settled) and the non-terminal `queued`/`in_progress`/`forwarded`/
 * `forwarding`. `pending > 0` means the lane's landing story is not over, so the row is `settled = 0`
 * and its label is `unmeasured` until a later recomputation.
 */
async function defaultLandingFacts(lane, { rootDir, resolveLandingRoot } = {}) {
  const session = String((lane && lane.ctmSessionId) || '');
  if (!session) return { landed: 0, failed: 0, canceled: 0, pending: 0 };
  const root = rootDir || (await landingRootDirOf(lane, resolveLandingRoot));
  if (!root) return { landed: 0, failed: 0, canceled: 0, pending: 0 };
  let jobs = [];
  try {
    jobs = landingQueue.listJobs(root);
  } catch {
    return { landed: 0, failed: 0, canceled: 0, pending: 0 }; // expected: no queue / an unreadable file is "no landing fact"
  }
  const facts = { landed: 0, failed: 0, canceled: 0, pending: 0 };
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const submitted = job && job.submittedBy ? String(job.submittedBy.session || '') : '';
    if (!submitted || submitted !== session) continue;
    const state = String((job && job.state) || '');
    if (LANDED_STATES.includes(state)) facts.landed += 1;
    else if (FAILED_STATES.includes(state)) facts.failed += 1;
    else if (state === 'canceled' || state === 'cancelled') facts.canceled += 1;
    else facts.pending += 1;
  }
  return facts;
}

/**
 * `<git common dir>` for a repo root, resolved ASYNCHRONOUSLY and memoised per resolved path (only
 * successes are kept, exactly as lib/landing/git.js#commonDir does). `git rev-parse
 * --path-format=absolute --git-common-dir` is the same read; the runner is lib/program/
 * main-divergence.js#createGitRunner over lib/process-launch.js's promisified execFile, so a lane end
 * never forks a git child on the server's main thread (see this module's header).
 *
 * Required lazily: a process that never resolves a landing root never loads the launcher.
 */
const COMMON_DIR_CACHE = new Map();

async function commonDirAsync(repoRoot) {
  const key = path.resolve(repoRoot);
  const cached = COMMON_DIR_CACHE.get(key);
  if (cached !== undefined) return cached;
  let dir = null;
  try {
    const { createGitRunner } = require('./main-divergence');
    const git = createGitRunner(util.promisify(require('../process-launch').execFile));
    dir = String(await git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim() || null;
  } catch {
    dir = null; // expected: not a git checkout (or git absent) — no landing queue to read
  }
  if (dir) COMMON_DIR_CACHE.set(key, dir);
  return dir;
}

/**
 * The landing ROOT (its `jobs/` subdir holds the files), from the lane's repo root, or null.
 * `resolveLandingRoot(repoRoot)` is the injectable seam a caller (or a test) may supply; it may be
 * synchronous or not.
 */
async function landingRootDirOf(lane, resolveLandingRoot) {
  const repoRoot = String((lane && lane.repoRoot) || '');
  if (!repoRoot) return null;
  try {
    return (await (typeof resolveLandingRoot === 'function' ? resolveLandingRoot(repoRoot) : commonDirAsync(repoRoot))) || null;
  } catch {
    return null; // expected: a non-git repo root (or a refusing reader) has no landing queue
  }
}

// --- the writer -----------------------------------------------------------------------------------

const _ensured = new WeakSet();

/** The migration's ensure, once per handle — the store convention v75/v76 use. */
function ensureLaneOutcomeSchema(db) {
  if (!db || _ensured.has(db)) return db;
  ensureProgramLaneOutcomesSchema({ getDb: () => db });
  // The v78 base table first, then the 20 policy columns (the migration's own v78-then-v89
  // order) — a no-op on a handle that already carries them.
  ensureLaneOutcomePolicyColumnsSchema({ getDb: () => db });
  // The nine ledger/receipt + six probe/refusal outcome columns
  // (v90). Ensured here too so the reader below can SELECT them on a handle that has not run the boot
  // catalog — the same v78-first-then-guarded-ALTER pattern, a no-op on the second call. It is v90's
  // SEPARATE outcome-column ensure (not the doubtful-check one) so a review-only store never grows this table.
  ensureLaneOutcomeLedgerColumnsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

/**
 * The lane-outcome row for one lane, computed from facts CTM already owns and UPSERTED on
 * `ticket_id` (two end paths for one lane still leave exactly one row).
 *
 * Never throws: the ledger must not be able to fail a lane end (the same rule `lane_end` has for its
 * close). Every refusal is a typed `{ok:false, code}`: `db_unavailable`, `lane_unknown`,
 * `write_failed`.
 *
 * @param {string} ticketId
 * @param {{db?:object, getDb?:Function, now?:number|Date|Function, landingRootDir?:string,
 *          resolveLandingRoot?:Function, maxTranscriptBytes?:number, readLanding?:Function, readCriteria?:Function,
 *          readTranscriptPaths?:Function, readTranscriptText?:Function, readWorkerFailures?:Function,
 *          readObservedNeeds?:Function}} [deps]
 * @returns {Promise<{ok:true, row:object}|{ok:false, code:string}>}
 */
async function recordLaneOutcome(ticketId, deps = {}) {
  const built = await buildLaneOutcomeRow(ticketId, deps);
  if (!built.ok) return built;
  const db = deps.db || (typeof deps.getDb === 'function' ? callSafely(() => deps.getDb()) : null);
  try {
    ensureLaneOutcomeSchema(db);
    writeRow(db, built.row);
  } catch (error) {
    // REPORT: the end already stands; a failed ledger write is reported and answered typed, never thrown.
    console.warn('[program/lane-outcome] write failed:', (error && error.message) || error);
    return { ok: false, code: 'write_failed' };
  }
  return { ok: true, row: built.row };
}

/**
 * The COMPUTE half of `recordLaneOutcome` — the same row, written nowhere. `bin/lane-outcomes-backfill.js
 * --dry-run` (the default) prints what it WOULD write through this function, so the dry run and the write
 * cannot disagree: both are one call to one builder.
 *
 * @param {string} ticketId
 * @param {object} [deps] the same bundle `recordLaneOutcome` takes (the handle is read, never written)
 * @returns {Promise<{ok:true, row:object}|{ok:false, code:string}>}
 */
async function buildLaneOutcomeRow(ticketId, deps = {}) {
  const id = String(ticketId === undefined || ticketId === null ? '' : ticketId).trim();
  const db = deps.db || (typeof deps.getDb === 'function' ? callSafely(() => deps.getDb()) : null);
  if (!db || typeof db.prepare !== 'function') return { ok: false, code: 'db_unavailable' };
  if (!id) return { ok: false, code: 'lane_unknown' };
  const lane = callSafely(() => getLane(db, id));
  if (!lane) return { ok: false, code: 'lane_unknown' };
  const choice = lane.modelChoice && typeof lane.modelChoice === 'object' ? lane.modelChoice : {};
  const ended = lane.ended && typeof lane.ended === 'object' ? lane.ended : null;
  const dropCause = normalizeDropCause(ended && ended.drop_cause !== undefined ? ended.drop_cause : deps.dropCause);

  // 1. the landing facts (landed/failed/canceled jobs this lane's session submitted).
  const landingFacts = typeof deps.readLanding === 'function'
    ? callSafely(() => deps.readLanding(lane)) || { landed: 0, failed: 0, canceled: 0, pending: 0 }
    : await defaultLandingFacts(lane, { rootDir: deps.landingRootDir, resolveLandingRoot: deps.resolveLandingRoot });
  // The `settled` column: the lane's landing story is over when no job of its own is still queued or
  // running. An unsettled row is ALWAYS `unmeasured` (labelFor's first branch) and `refreshUnsettled…`
  // recomputes it later — a job that has not landed is not a model failure.
  const landingPending = Number(landingFacts.pending || 0) > 0;

  // 2. the done criteria's met flags, from the lane's own reports.
  const criteria = typeof deps.readCriteria === 'function'
    ? callSafely(() => deps.readCriteria(lane)) || { met: 0, unmet: 0 }
    : criteriaCountsOf(db, id);

  // 3. the transcripts (TL + workers) and the worker failure records.
  const signals = typeof deps.readTranscriptSignals === 'function'
    ? callSafely(() => deps.readTranscriptSignals(lane)) || null
    : await transcriptSignalsOf(lane, deps, db);
  const workerCodes = typeof deps.readWorkerFailures === 'function'
    ? failureCodesOfWorkerRecords(callSafely(() => deps.readWorkerFailures(lane)) || [])
    : failureCodesOfWorkerRecords(defaultWorkerFailures(db, lane));

  // 4. the lane's own facts that are failure codes in the closed set.
  const laneCodes = [];
  if (String(choice.source || '') === 'escalation') laneCodes.push('escalated');
  if (Number(lane.stallCount || 0) > 0) laneCodes.push('stalled');
  if (String((ended && ended.reason) || '') === 'launch_failed') laneCodes.push('launch_failed');
  if (Number(landingFacts.failed) > 0) laneCodes.push('landing_failed');
  if (Number(criteria.unmet) > 0) laneCodes.push('criteria_unmet');

  const failureCodes = normalizeFailureCodes([...(signals ? signals.failureCodes : []), ...workerCodes, ...laneCodes]);
  const observed = normalizeNeeds([...(signals ? signals.needs : []),
    ...(typeof deps.readObservedNeeds === 'function' ? callSafely(() => deps.readObservedNeeds(lane)) || [] : [])]);
  const declared = normalizeNeeds(choice.needs);
  const label = labelFor({
    ended, landed: landingFacts.landed, criteriaUnmet: criteria.unmet, failureCodes, dropCause, landingPending,
  });
  const at = nowMsOf(deps.now);
  const modelHistory = normalizeModelHistory(choice, ended);

  // The POLICY facts. Each reader is wrapped so a refusal writes NULL for its own columns
  // and never fails the row (the `callSafely` rule, async-aware); a REPORT console.warn fires once per
  // failure kind. The lane MARKER is read from the lane's own worktree — on the main end path
  // (lib/program/program-ops.js#laneEnd) the marker is already cleared when this row is built, so those
  // columns come back NULL there; the other end paths (report/watchdog/program-close) still hold it.
  const marker = await readPolicyFactSafely('lane-marker', () => laneMarkerOf(lane, deps));
  // The record-only `nature_signals` a lane end hands in (lib/lane-policy/
  // lane-evidence.js). A caller that supplies none (an older caller, the backfill) OMITS the key — this
  // writer never invents zeros for a lane whose diff was never read.
  const natureSignals = deps.natureSignals && typeof deps.natureSignals === 'object' && !Array.isArray(deps.natureSignals)
    ? deps.natureSignals : null;
  const policy = policyFactsOf(marker);
  const reviewRows = await readPolicyFactSafely('lane-final-reviews', () => (
    typeof deps.readFinalReviews === 'function' ? deps.readFinalReviews(lane) : readFinalReviewRows(db, id)));
  const reviews = reviewRows === null
    ? { review_rounds: null, first_review_verdict: null } // the reader refused: NULL, never a confident 0
    : reviewFactsOf(reviewRows, policy.review_policy);
  const costs = await readPolicyFactSafely('lane-cost', () => laneCostOf(lane, marker, { ...deps, ticketId: id }))
    || unreadableCost();

  const row = {
    ticket_id: id,
    machine_id: canonicalMachineId(String(lane.machineId || '')),
    role: 'tl',
    harness: lane.harness === undefined || lane.harness === null ? null : String(lane.harness),
    model: choice.model === undefined || choice.model === null ? null : String(choice.model),
    route: choice.route === undefined || choice.route === null ? null : String(choice.route),
    lane_class: String(lane.laneClass || 'unknown'),
    work_shape: workShapeOf(choice),
    needs_declared: JSON.stringify(declared),
    needs_observed: JSON.stringify(observed),
    label,
    failure_codes: JSON.stringify(failureCodes),
    drop_cause: dropCause || null,
    model_history: JSON.stringify(modelHistory),
    rule_ids: JSON.stringify(ruleIdsOf(choice)),
    choice_source: choice.source === undefined || choice.source === null ? null : String(choice.source),
    counts_json: JSON.stringify({
      landed: Number(landingFacts.landed || 0),
      landing_failed: Number(landingFacts.failed || 0),
      landing_canceled: Number(landingFacts.canceled || 0),
      landing_pending: Number(landingFacts.pending || 0),
      criteria_met: Number(criteria.met || 0),
      criteria_unmet: Number(criteria.unmet || 0),
      tokens: signals && signals.tokens !== null && signals.tokens !== undefined ? Number(signals.tokens) : null,
      max_context: signals && signals.maxContext !== undefined ? Number(signals.maxContext) : 0,
      // Present ONLY when a lane end read the diff; never invented here (record-only).
      ...(natureSignals ? { nature_signals: natureSignals } : {}),
      // The lane's COST, as aggregates in dollars only (no session id, model
      // id or prompt text). `read` names why the money is missing when it is (never a fabricated zero).
      cost: costCountsJson(costs),
    }),
    ended_at: String((ended && ended.at) || lane.updatedAt || ''),
    computed_at: isoOf(at),
    settled: landingPending ? 0 : 1,
    // The 20 policy columns. `nature_observed` (the sibling lane's verdict parser) and
    // `escapes_7d` (a later detector) are ALWAYS NULL here — the columns exist so those writers do not
    // need a migration, not so this one invents a value.
    work_type: policy.work_type,
    nature: policy.nature,
    nature_observed: null,
    judgement_kinds: policy.judgement_kinds,
    risk: policy.risk,
    cell: policy.cell,
    pair_key: policy.pair_key,
    strong_model: policy.strong_model,
    economy_model: policy.economy_model,
    lead_role: leadRoleOf(choice, ended, marker),
    policy_basis: policy.policy_basis,
    review_level_initial: policy.review_level_initial,
    review_level_final: policy.review_level_final,
    review_rounds: reviews.review_rounds,
    first_review_verdict: reviews.first_review_verdict,
    takeover_trigger: takeoverTriggerOf(choice, db, id),
    cost_usd_total: costs.total,
    cost_usd_strong: costs.strong,
    cost_usd_economy: costs.economy,
    escapes_7d: null,
    // The nine ledger/receipt counts. NULL for a lane with no final review (or one
    // whose rows predate this change); `reasoning_unlisted` is always NULL (its producer is skipped).
    ...ledgerReceiptCountsOf(reviewRows, db, id),
    // The six probe/refusal counts, from the lane's review rows and the
    // lane-keyed `probe_receipts` ledger. MEASUREMENT ONLY — never a routing input.
    ...probeCountsOf(reviewRows, db, id),
  };
  if (!row.ended_at) row.ended_at = row.computed_at; // a legacy record with no `at` still gets a row
  return { ok: true, row };
}

/** The INSERT ... ON CONFLICT(ticket_id) DO UPDATE — one statement, one row per lane. */
function writeRow(db, row) {
  const columns = ['ticket_id', 'machine_id', 'role', 'harness', 'model', 'route', 'lane_class', 'work_shape',
    'needs_declared', 'needs_observed', 'label', 'failure_codes', 'drop_cause', 'model_history', 'rule_ids',
    'choice_source', 'counts_json', 'ended_at', 'computed_at', 'settled',
    // The 20 policy columns (v89).
    'work_type', 'nature', 'nature_observed', 'judgement_kinds', 'risk', 'cell', 'pair_key', 'strong_model',
    'economy_model', 'lead_role', 'policy_basis', 'review_level_initial', 'review_level_final', 'review_rounds',
    'first_review_verdict', 'takeover_trigger', 'cost_usd_total', 'cost_usd_strong', 'cost_usd_economy', 'escapes_7d',
    // The nine ledger/receipt counts (v90).
    ...LANE_LEDGER_COUNT_COLUMNS,
    // The six probe/refusal counts (v90).
    ...LANE_PROBE_COUNT_COLUMNS];
  const placeholders = columns.map(() => '?').join(', ');
  const updates = columns.filter((c) => c !== 'ticket_id').map((c) => `${c} = excluded.${c}`).join(', ');
  db.prepare(`INSERT INTO program_lane_outcomes (${columns.join(', ')}) VALUES (${placeholders})
    ON CONFLICT(ticket_id) DO UPDATE SET ${updates}`).run(...columns.map((column) => row[column]));
}

/** A row's own `settled` flag as 0/1 — `0` for anything but a literal 1 (a NULL from a pre-column row). */
function settledFlagOf(row) {
  return Number(row && row.settled) === 1 ? 1 : 0;
}

/**
 * SETTLEMENT: recompute the rows whose lane's landing story was still open when they were
 * written (`settled = 0`) — oldest first, bounded — through the SAME `recordLaneOutcome`, so a row is
 * never judged by two different rules. A job that has since landed turns `unmeasured` into `delivered`;
 * one that has since failed turns it into `not_delivered`.
 *
 * The two callers are the two places that can observe a lane whose jobs moved on: `bin/
 * lane-outcomes-backfill.js` right after its write, and the `lane_outcomes.list` op at the start of
 * its read. Both pass their own deps bundle, so the recomputation reads the lane the way they do.
 *
 * Never throws (a refresh must not be able to fail a lane end or a read): no ledger table, or a column
 * this read does not know, answers `{refreshed: 0, settled: 0}`.
 *
 * @param {{db?:object, getDb?:Function, [key:string]:unknown}} [deps] the same bundle `recordLaneOutcome` takes
 * @param {{limit?:number}} [options] at most this many rows, oldest first (default 200)
 * @returns {Promise<{refreshed:number, settled:number}>} rows re-run, and how many are now settled
 */
async function refreshUnsettledLaneOutcomes(deps = {}, { limit = 200 } = {}) {
  const db = deps.db || (typeof deps.getDb === 'function' ? callSafely(() => deps.getDb()) : null);
  if (!db || typeof db.prepare !== 'function') return { refreshed: 0, settled: 0 };
  const requested = Number(limit);
  const bound = Number.isSafeInteger(requested) && requested > 0 ? requested : 200;
  let rows = [];
  try {
    rows = db.prepare(`SELECT ticket_id FROM program_lane_outcomes WHERE settled = 0
      ORDER BY ended_at, computed_at LIMIT ?`).all(bound);
  } catch {
    return { refreshed: 0, settled: 0 }; // expected: no ledger table yet — nothing has ended a lane
  }
  let refreshed = 0;
  let settled = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const ticketId = String((row && row.ticket_id) || '').trim();
    if (!ticketId) continue;
    // eslint-disable-next-line no-await-in-loop -- bounded (default 200) and serial by design: one row at
    // a time, oldest first, so a big ledger cannot fan out a burst of transcript reads at once.
    const written = await recordLaneOutcome(ticketId, deps);
    if (!written.ok) continue; // REPORT: a refused recomputation leaves the row as it was, uncounted below
    refreshed += 1;
    if (settledFlagOf(written.row) === 1) settled += 1;
  }
  return { refreshed, settled };
}

/** `{met, unmet}` from the lane's newest report that mapped criteria (lib/storage/program-criteria-store). */
function criteriaCountsOf(db, ticketId) {
  const report = callSafely(() => readLaneCriteriaReports(db, ticketId));
  const rows = report && Array.isArray(report.rows) ? report.rows : [];
  let met = 0;
  let unmet = 0;
  for (const row of rows) {
    if (row && row.met === true) met += 1;
    else if (row && row.met === false) unmet += 1;
  }
  return { met, unmet };
}

/** The lane's own session plus its worker rows — what an unbounded read would have tried (0 on any refusal). */
function laneTranscriptCandidateCount(db, lane) {
  const own = lane && lane.ctmSessionId ? 1 : 0;
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM worker_sessions WHERE parent_ctm_session_id = ?').get(String(lane.ctmSessionId || ''));
    return own + (Number(row && row.n) || 0);
  } catch {
    return own; // expected: no worker_sessions table — the lane has only its own transcript to count
  }
}

/** A non-negative integer bound, or `fallback` for anything else (a bad override is never a crash). */
function boundOr(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * The transcript signals for a lane: every path it owns, read through lib/transcript-source.js — ONE
 * file at a time, folded record by record, bounded by `LANE_TRANSCRIPT_MAX_FILES` files and
 * `LANE_TRANSCRIPT_TOTAL_BYTES` bytes. A bounded read is REPORTED (one console.warn) and its counts are
 * returned, never silently swallowed. No records at all is still `null` (unmeasured, never "clean").
 */
async function transcriptSignalsOf(lane, deps, db) {
  const maxFiles = boundOr(deps.maxTranscriptFiles, LANE_TRANSCRIPT_MAX_FILES);
  const totalBudget = boundOr(deps.maxTotalTranscriptBytes, LANE_TRANSCRIPT_TOTAL_BYTES);
  const perFileCap = boundOr(deps.maxTranscriptBytes, DEFAULT_MAX_TRANSCRIPT_BYTES);
  const paths = typeof deps.readTranscriptPaths === 'function'
    ? callSafely(() => deps.readTranscriptPaths(lane)) || []
    : defaultTranscriptPaths(db, lane, [lane.ctmSessionId], deps);
  const readText = typeof deps.readTranscriptText === 'function'
    ? deps.readTranscriptText
    : (path, limit) => defaultReadTranscriptText(path, limit);
  const acc = createSignalAccumulator();
  let recordCount = 0;
  let transcriptsRead = 0;
  let transcriptsSkipped = 0;
  let bytesRead = 0;
  const list = Array.isArray(paths) ? paths : [];
  for (let index = 0; index < list.length; index += 1) {
    if (index >= maxFiles || bytesRead >= totalBudget) {
      transcriptsSkipped += 1;
      continue;
    }
    const remaining = totalBudget - bytesRead;
    const limit = Math.min(perFileCap, remaining);
    let text = null;
    try {
      text = await readText(String(list[index]), limit);
    } catch {
      text = null; // expected: a missing/unreadable/archived transcript is "no reading" (REPORT: value)
    }
    transcriptsRead += 1;
    if (typeof text === 'string' && text) {
      // Count what we are allowed to charge against the budget, so a reader that ignores its limit
      // can never push the running total past `totalBudget`.
      bytesRead += Math.min(Buffer.byteLength(text, 'utf8'), remaining);
      forEachTranscriptRecord(text, (record) => { recordCount += 1; foldTranscriptRecord(acc, record); });
    }
    // Yield between files: a lane end must never monopolise the CTM main thread's event loop.
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The default path reader already stops at the file cap in SQL, so the workers it never listed are
  // counted here — a 1,104-worker lane must say `skipped=1041`, not look complete.
  if (typeof deps.readTranscriptPaths !== 'function') {
    transcriptsSkipped += Math.max(0, laneTranscriptCandidateCount(db, lane) - list.length);
  }
  const bounded = transcriptsSkipped > 0;
  if (bounded) {
    const ticket = String(lane.ticketId || lane.ticket_id || '');
    console.warn(`[program/lane-outcome] transcript read bounded ticket=${ticket} read=${transcriptsRead} skipped=${transcriptsSkipped} bytes=${bytesRead}`);
  }
  if (!recordCount) return null; // unmeasured, never "clean" — the row's counts say so
  return { ...finishSignals(acc), transcriptsRead, transcriptsSkipped, bytesRead, bounded };
}

/** The bounded prefix read, through the ONE sanctioned transcript reader. */
async function defaultReadTranscriptText(path, maxTranscriptBytes) {
  const limit = Number.isFinite(Number(maxTranscriptBytes)) && Number(maxTranscriptBytes) >= 0
    ? Number(maxTranscriptBytes) : DEFAULT_MAX_TRANSCRIPT_BYTES;
  const buffer = await transcriptSource.readTranscriptPrefix(path, limit);
  return buffer.toString('utf8');
}

/** `model_choice_json.history` when a caller kept one, else the single choice the row holds. */
function normalizeModelHistory(choice, ended) {
  const history = Array.isArray(choice.history) ? choice.history : [];
  if (history.length) {
    return history
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        model: entry.model === undefined || entry.model === null ? null : String(entry.model),
        route: entry.route === undefined || entry.route === null ? null : String(entry.route),
        source: entry.source === undefined || entry.source === null ? null : String(entry.source),
        at: entry.at === undefined || entry.at === null ? null : String(entry.at),
      }));
  }
  if (!choice.model && !choice.source) return [];
  return [{
    model: choice.model === undefined || choice.model === null ? null : String(choice.model),
    route: choice.route === undefined || choice.route === null ? null : String(choice.route),
    source: choice.source === undefined || choice.source === null ? null : String(choice.source),
    at: String((ended && ended.at) || ''),
  }];
}

/** The `work_shape`, read where it was recorded (the writers put it into the model choice). */
function workShapeOf(choice) {
  const raw = choice.workShape !== undefined ? choice.workShape : choice.work_shape;
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  return text || null;
}

/** The rule ids the choice cited (`model_choice.rules[].id`), when a writer recorded them. */
function ruleIdsOf(choice) {
  const rules = Array.isArray(choice.rules) ? choice.rules : [];
  const ids = [];
  for (const rule of rules) {
    const id = rule && typeof rule === 'object' ? rule.id : null;
    const text = id === undefined || id === null ? '' : String(id).trim();
    if (text && !ids.includes(text)) ids.push(text);
  }
  return ids;
}

// --- The policy columns --------------------------------------------------------------

// One console.warn per reader-failure KIND (never per row): a missing `lane_final_reviews` table or an
// unreadable worktree would otherwise print for every ended lane.
const _warnedPolicyReaders = new Set();
function reportPolicyReaderFailure(kind, error) {
  if (_warnedPolicyReaders.has(kind)) return;
  _warnedPolicyReaders.add(kind);
  console.warn(`[program/lane-outcome] ${kind} reader failed; its ledger columns are NULL:`, (error && error.message) || error);
}

/** One async-safe reader call that never fails the row: a refusal is "no reading" (REPORT once per kind). */
async function readPolicyFactSafely(kind, fn) {
  try {
    return await fn();
  } catch (error) {
    reportPolicyReaderFailure(kind, error);
    return null; // expected: a refusing reader writes NULL for its columns, never a failed lane end
  }
}

/** A trimmed non-empty string, else null — the ledger stores NULL, never an empty string. */
function textOrNull(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text || null;
}

/**
 * The lane's worktree path, from its placement — only a git workspace CTM created for this lane alone
 * carries a marker (lib/program/lane-workspace.js); an adopted or folder workspace has none.
 */
function laneWorktreePath(lane) {
  const workspace = lane && lane.placement && typeof lane.placement === 'object' ? lane.placement.workspace : null;
  if (!workspace || typeof workspace !== 'object') return '';
  if (workspace.kind !== 'git' || workspace.adopted === true) return '';
  return textOrNull(workspace.path) || '';
}

/** The lane marker, read from the lane's own worktree through the ONE reader (a seam for callers/tests). */
async function laneMarkerOf(lane, deps) {
  // A caller that already SNAPSHOTTED the marker before clearing it (program-ops
  // `laneEnd`) hands the plain object here — prefer it over a worktree read that would now find nothing.
  // A non-object (a string/array from a sloppy caller) is ignored so the worktree read below still runs.
  if (deps.laneMarker && typeof deps.laneMarker === 'object' && !Array.isArray(deps.laneMarker)) return deps.laneMarker;
  if (typeof deps.readLaneMarker === 'function') return deps.readLaneMarker(lane);
  const worktreePath = laneWorktreePath(lane);
  if (!worktreePath) return null;
  return readLaneMarker(worktreePath);
}

/**
 * The marker-derived policy columns. A missing/partial marker writes NULL for every column except
 * `judgement_kinds`, which is the `'[]'` default.
 */
function policyFactsOf(marker) {
  const m = marker && typeof marker === 'object' ? marker : {};
  const kinds = Array.isArray(m.judgementKinds)
    ? m.judgementKinds.filter((kind) => typeof kind === 'string' && kind.trim()).map((kind) => kind.trim())
    : [];
  return {
    work_type: textOrNull(m.workType),
    nature: textOrNull(m.nature),
    risk: textOrNull(m.risk),
    cell: textOrNull(m.cell),
    pair_key: textOrNull(m.pairKey),
    strong_model: textOrNull(m.strongModel),
    economy_model: textOrNull(m.economyModel),
    policy_basis: textOrNull(m.policyBasis),
    review_level_final: textOrNull(m.reviewLevel),
    review_level_initial: textOrNull(m.raisedFrom) || textOrNull(m.reviewLevel),
    judgement_kinds: JSON.stringify(kinds),
    // NOT a column — the review POLICY the `review_rounds` zero-vs-NULL rule keys off.
    review_policy: textOrNull(m.reviewPolicy),
  };
}

/**
 * The role of the lane's FIRST lead model (the one it STARTED on) against the marker's pair —
 * `'economy'`/`'strong'` on a match, NULL otherwise. A lane with no pair on its marker (or whose first
 * model matches neither) has no role to record.
 */
function leadRoleOf(choice, ended, marker) {
  const strongModel = textOrNull(marker && marker.strongModel);
  const economyModel = textOrNull(marker && marker.economyModel);
  if (!strongModel && !economyModel) return null; // no pair on the marker: nothing to match against
  const history = normalizeModelHistory(choice, ended);
  const first = history.length ? textOrNull(history[0].model) : textOrNull(choice.model);
  if (!first) return null;
  if (economyModel && first === economyModel) return 'economy';
  if (strongModel && first === strongModel) return 'strong';
  return null;
}

// The takeover triggers the ledger records. T1/T2/T3 are ordinary escalation kinds, not the
// lead-role TAKEOVERS — and an unknown string is NULL (never invented).
const TAKEOVER_TRIGGERS = Object.freeze(['T4', 'T7', 'T8']);

/** The escalation reason on the lane's model choice, when it is a takeover (else NULL). */
function escalationTriggerOf(choice) {
  if (String(choice.source || '') !== 'escalation') return null;
  const reason = textOrNull(choice.reason);
  return reason && TAKEOVER_TRIGGERS.includes(reason) ? reason : null;
}

/**
 * The takeover trigger recorded on the lane's FRESH-TAKEOVER event — T4 (a second final
 * verdict) or T7 (no progress) start a NEW strong worker (`lib/lane-review/fresh-takeover.js`), which
 * writes NO `modelChoice.source:'escalation'`; its only durable trace is the `lane.stage` row
 * `activeTakeover` reads. Returns the trigger when that row names one of this lane's takeover triggers,
 * else NULL (a lane with no such record — the ordinary case — stays NULL). An unreadable store reads as
 * no takeover (`activeTakeover` never throws); the caller's `db` is the outcome builder's own handle.
 */
function freshTakeoverTriggerOf(db, ticketId) {
  const active = callSafely(() => activeTakeover(db, ticketId));
  const trigger = textOrNull(active && active.trigger);
  return trigger && TAKEOVER_TRIGGERS.includes(trigger) && FRESH_TAKEOVER_TRIGGERS.includes(trigger)
    ? trigger : null;
}

/**
 * The lane's takeover trigger, whichever way it was taken over — the ordinary lead-model-switch
 * path records it on `modelChoice` (`source:'escalation'`), the sibling fresh-takeover path only
 * on its durable event. NULL when neither fired.
 */
function takeoverTriggerOf(choice, db, ticketId) {
  return escalationTriggerOf(choice) || freshTakeoverTriggerOf(db, ticketId);
}

/**
 * The lane's `lane_final_reviews` verdicts + request times (lib/migrations/v86-lane-final-reviews.js),
 * plus two review-time facts (`ledger_json`, `receipt_state`) and four review-time counts
 * (`probe_receipts_cited`, `decisive_unchecked`, `rc_unchecked_only`, `evidence_downgraded`), plus
 * `invalid_reason` (the refusal reason the refusal count reads). Every column is ensured by
 * `ensureLaneOutcomeSchema` (v90) before any write, so the SELECT is safe on a handle this module has
 * touched.
 */
function readFinalReviewRows(db, ticketId) {
  return db.prepare(`SELECT verdict, requested_at, invalid_reason, ledger_json, receipt_state,
      probe_receipts_cited, decisive_unchecked, rc_unchecked_only, evidence_downgraded
    FROM lane_final_reviews WHERE ticket_id = ?`).all(String(ticketId));
}

/**
 * `review_rounds` / `first_review_verdict` — the count of VERDICT rows (a non-null verdict) and
 * the verdict of the earliest one by `requested_at`. With no verdict row, `review_rounds` is `0` for a
 * final/final2 lane (the door ran and has produced nothing yet) and NULL otherwise (the lane never went
 * through the door).
 */
function reviewFactsOf(rows, reviewPolicy) {
  const verdicts = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && textOrNull(row.verdict) !== null)
    .map((row) => ({ verdict: String(row.verdict), requestedAt: textOrNull(row.requested_at) || textOrNull(row.requestedAt) || '' }));
  if (!verdicts.length) {
    return { review_rounds: isFinalPolicy(reviewPolicy) ? 0 : null, first_review_verdict: null };
  }
  let earliest = verdicts[0];
  for (const row of verdicts) if (row.requestedAt < earliest.requestedAt) earliest = row;
  return { review_rounds: verdicts.length, first_review_verdict: earliest.verdict };
}

// --- The ledger + receipt outcome columns ------------------------------------

/** The nine ledger count columns, in order — one definition, so the row builder and `writeRow` agree. */
const LANE_LEDGER_COUNT_COLUMNS = Object.freeze([
  'ledger_sources', 'ledger_invalid', 'doubts_total', 'doubts_open', 'doubts_real_gap',
  'reasoning_unlisted', 'note_test_conflicts', 'receipt_introduced', 'receipt_unmeasured',
]);

/** Every ledger count column absent — the NULL a lane with no final review writes (never a fabricated 0). */
function nullLedgerCounts() {
  const counts = {};
  for (const column of LANE_LEDGER_COUNT_COLUMNS) counts[column] = null;
  return counts;
}

/** The `real_gap` checks the lane's reviewers recorded, any round (lib/migrations/v90 `lane_review_doubt_checks`). */
const REAL_GAP_SQL = `SELECT count(*) AS n FROM lane_review_doubt_checks c
  JOIN lane_final_reviews r ON r.id = c.review_id
 WHERE r.ticket_id = ? AND c.check_result = 'real_gap'`;
/** The CTM-authored receipt findings, any round (`source='ctm_test_receipt'`). */
const RECEIPT_INTRODUCED_SQL = `SELECT count(*) AS n FROM lane_review_findings f
  JOIN lane_final_reviews r ON r.id = f.review_id
 WHERE r.ticket_id = ? AND f.source = 'ctm_test_receipt'`;

/** A count query's single `n` column, or NULL when the table is absent on the caller's handle. */
function countSafely(db, sql, ticketId) {
  try {
    const row = db.prepare(sql).get(String(ticketId));
    const n = row ? Number(row.n) : Number.NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    // expected: a handle that predates the v90 ensure has no doubt-check table -- NULL, never a 0
    return null;
  }
}

/** One `ledger_json` text as its source rows, or null when it is absent/malformed (contributes nothing). */
function ledgerSourcesOf(jsonText) {
  if (jsonText === null || jsonText === undefined) return null;
  try {
    const parsed = JSON.parse(String(jsonText));
    return parsed && Array.isArray(parsed.sources) ? parsed.sources : null;
  } catch {
    // expected: a malformed aggregate is no aggregate -- it contributes no source, never a throw
    return null;
  }
}

/** A finite non-negative integer off a stored source row, else 0 (a stored count is trusted as a count). */
function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * The five LEDGER-derived counts, by UNION BY SOURCE LABEL across every final review of the lane
 * (all slots, all rounds): a ledger seen in several rounds counts ONCE per source, and a `final2` lane's
 * two blind reviewers — who collect the SAME ledgers — do not double it. Answers `null` when NO review
 * row carries an aggregate at all (the flag was off, or the row predates this change): a missing
 * measurement is NULL, never a confident 0.
 */
function ledgerCountsOf(reviewRows) {
  const byLabel = new Map();
  let sawAggregate = false;
  for (const row of reviewRows) {
    const sources = ledgerSourcesOf(row && (row.ledger_json !== undefined ? row.ledger_json : row.ledgerJson));
    if (sources === null) continue;
    sawAggregate = true;
    for (const source of sources) {
      const label = source && source.label !== undefined && source.label !== null ? String(source.label) : '';
      if (!label || byLabel.has(label)) continue;
      byLabel.set(label, {
        ok: !(source && source.ok === false),
        doubtsTotal: nonNegInt(source && source.doubts_total),
        doubtsOpen: nonNegInt(source && source.doubts_open),
        conflicts: nonNegInt(source && source.conflicts),
      });
    }
  }
  if (!sawAggregate) return null;
  const sources = [...byLabel.values()];
  return {
    ledger_sources: sources.length,
    ledger_invalid: sources.filter((source) => !source.ok).length,
    doubts_total: sources.reduce((sum, source) => sum + source.doubtsTotal, 0),
    doubts_open: sources.reduce((sum, source) => sum + source.doubtsOpen, 0),
    note_test_conflicts: sources.reduce((sum, source) => sum + source.conflicts, 0),
  };
}

/**
 * The nine outcome counts for one lane, from its final-review rows (`reviewRows`) plus the two
 * tables that already exist (`lane_review_doubt_checks`, `lane_review_findings`). Rules:
 *   * a lane with NO final review writes NULL for all nine, never 0;
 *   * a lane whose rows all predate this change (no aggregate, no receipt state) likewise stays NULL —
 *     gated ONCE on "did the mechanism run for this lane at all", so a pre-change lane cannot show a
 *     fabricated 0 for a fact nobody measured;
 *   * `reasoning_unlisted` is always NULL (its producer is skipped);
 *   * otherwise each count is a real number, 0 allowed.
 * @param {object|null} reviewRows the lane's `lane_final_reviews` rows (null when the read refused)
 * @param {object} db the handle the two count queries read
 * @param {string} ticketId the lane's ticket
 * @returns {object} the nine `program_lane_outcomes` columns
 */
function ledgerReceiptCountsOf(reviewRows, db, ticketId) {
  const rows = Array.isArray(reviewRows) ? reviewRows : [];
  const measured = rows.some((row) => {
    if (!row) return false;
    const aggregate = row.ledger_json !== undefined ? row.ledger_json : row.ledgerJson;
    const receipt = row.receipt_state !== undefined ? row.receipt_state : row.receiptState;
    return aggregate !== null && aggregate !== undefined || receipt !== null && receipt !== undefined;
  });
  if (!rows.length || !measured) return nullLedgerCounts();
  const counts = nullLedgerCounts();
  const ledger = ledgerCountsOf(rows);
  if (ledger) Object.assign(counts, ledger);
  counts.doubts_real_gap = countSafely(db, REAL_GAP_SQL, ticketId);
  counts.receipt_introduced = countSafely(db, RECEIPT_INTRODUCED_SQL, ticketId);
  const states = rows
    .map((row) => (row && (row.receipt_state !== undefined ? row.receipt_state : row.receiptState)))
    .filter((state) => state !== null && state !== undefined);
  counts.receipt_unmeasured = states.length
    ? states.filter((state) => String(state).startsWith('unmeasured')).length
    : null;
  return counts;
}

// --- The probe and refusal outcome columns -------------------------------------------

/**
 * The SIX `program_lane_outcomes` columns, in order — one definition, so the row
 * builder and `writeRow` agree.
 */
const LANE_PROBE_COUNT_COLUMNS = Object.freeze([
  'probe_calls', 'probe_receipts_cited', 'decisive_unchecked', 'unchecked_decisive_refusals',
  'rc_unchecked_only', 'evidence_downgraded',
]);

/** The four columns that come from a REVIEW ROW (the other two are lane/derived counts). */
const LANE_REVIEW_COUNT_COLUMNS = Object.freeze([
  'probe_receipts_cited', 'decisive_unchecked', 'rc_unchecked_only', 'evidence_downgraded',
]);

/** Every probe/refusal column absent — the NULL a lane that never reached the door writes (never a 0). */
function nullProbeCounts() {
  const counts = {};
  for (const column of LANE_PROBE_COUNT_COLUMNS) counts[column] = null;
  return counts;
}

/** The lane's probe-door calls (v91 `probe_receipts`, keyed by `lane_ticket_id`). */
const PROBE_CALLS_SQL = 'SELECT count(*) AS n FROM probe_receipts WHERE lane_ticket_id = ?';

/** The one refusal reason a settle records when an unchecked decisive row refused it. */
const UNCHECKED_DECISIVE = 'unchecked_decisive';

/** A stored count as a finite integer (0 allowed), else NULL — snake_case from SQL, camelCase from a
 *  caller that hands its own rows in. Distinct from `nonNegInt`, which folds an absent value to 0. */
function storedCountOf(row, column) {
  const snake = row ? row[column] : null;
  const camel = row ? row[column.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())] : null;
  const value = snake !== undefined && snake !== null ? snake : camel;
  return value === undefined || value === null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
}

/**
 * The six probe/refusal outcome counts for one lane, from its final-review rows
 * (`reviewRows`, each carrying the four review-time counts the settle wrote) plus the lane-keyed
 * `probe_receipts` table. Rules:
 *   * `probe_calls` is a LANE fact (v91, keyed by `lane_ticket_id`) and exists for a lane that never
 *     reached the door, so it is counted whenever the store is readable — `countSafely` answers NULL
 *     only when the table is absent on the handle (a pre-v91/runtime handle), never a fabricated 0;
 *   * `probe_receipts_cited` / `decisive_unchecked` / `rc_unchecked_only` / `evidence_downgraded` are
 *     SUMS over the lane's review rows, each NULL when NO row carries it — a lane with no final review,
 *     or one whose rows all predate this change, measures nothing rather than 0;
 *   * `unchecked_decisive_refusals` counts the lane's review rows the refusal turned away
 *     (`invalid_reason='unchecked_decisive'`), 0 for a lane whose rows carry none;
 *   * nothing here routes: the columns are measurement only.
 * @param {object[]|null} reviewRows the lane's `lane_final_reviews` rows (null when the read refused)
 * @param {object} db the handle the probe-call count reads
 * @param {string} ticketId the lane's ticket
 * @returns {object} the six `program_lane_outcomes` columns
 */
function probeCountsOf(reviewRows, db, ticketId) {
  const rows = Array.isArray(reviewRows) ? reviewRows : [];
  const counts = nullProbeCounts();
  counts.probe_calls = countSafely(db, PROBE_CALLS_SQL, ticketId);
  if (!rows.length) return counts;
  counts.unchecked_decisive_refusals = rows
    .filter((row) => String((row && (row.invalid_reason !== undefined ? row.invalid_reason : row.invalidReason)) || '') === UNCHECKED_DECISIVE)
    .length;
  for (const column of LANE_REVIEW_COUNT_COLUMNS) {
    const values = rows.map((row) => storedCountOf(row, column)).filter((value) => value !== null);
    counts[column] = values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  }
  return counts;
}

/**
 * The USD cost of the lane's whole SESSION TREE (lead, delegated workers, final reviewer,
 * fresh-takeover worker), split by the marker's strong/economy model.
 *
 * The default reader is `lib/lane-policy/lane-cost.js#readLaneCost`, which walks the
 * tree off the caller's core handle and sums the usage ledger; `refreshUnsettledLaneOutcomes` recosts a
 * settled row through this SAME function, so lane end and refresh can never disagree. A caller
 * that supplies `deps.readLaneCost(lane, marker) -> [{model, usd}]` (or an object with a `read` code)
 * keeps full control — both shapes are normalised below.
 */
async function laneCostOf(lane, marker, deps) {
  // The DEFAULT reader is `lib/lane-policy/lane-cost.js#readLaneCost`, so a lane end
  // costs its row out of the usage ledger with no caller wiring — and `refreshUnsettledLaneOutcomes`
  // recosts a settled row through the SAME function, so the two can never disagree. A caller
  // that supplies its own `deps.readLaneCost` keeps full control (the array seam below still works).
  const reader = typeof deps.readLaneCost === 'function' ? deps.readLaneCost : defaultReadLaneCost;
  // The harness names the provider-root read matches on are THIS module's (lane-cost names none); a
  // caller that supplies its own list overrides the default, and an explicit empty list stays empty.
  const options = deps.providerRootAgents === undefined
    ? { ...deps, providerRootAgents: PROVIDER_ROOT_AGENTS } : deps;
  return normalizeCostResult(await reader(lane, marker, options), marker);
}

/**
 * Normalise a reader's answer to the row builder's one cost shape `{total, strong, economy, parts, read}`:
 *   * an array (`[{model, usd}]`, the original seam) is summed and split by the marker pair;
 *   * an object with a `read` code (the default reader) passes through with its numbers rounded;
 *   * anything else is an unreadable answer (`read_failed`), never a zero.
 */
function normalizeCostResult(result, marker) {
  if (Array.isArray(result)) {
    const split = splitCost(result, marker);
    if (!split) return unreadableCost(COST_READ_NO_SESSIONS);
    return {
      total: roundUsd(split.total),
      strong: split.strong === null ? null : roundUsd(split.strong),
      economy: split.economy === null ? null : roundUsd(split.economy),
      parts: null, // the legacy seam carries no per-part split
      read: COST_READ_OK,
    };
  }
  if (!result || typeof result !== 'object') return unreadableCost();
  const parts = result.parts && typeof result.parts === 'object' ? result.parts : null;
  return {
    total: numberOrNull(result.total),
    strong: numberOrNull(result.strong),
    economy: numberOrNull(result.economy),
    parts: parts ? {
      lead: numberOrNull(parts.lead),
      workers: numberOrNull(parts.workers),
      review: numberOrNull(parts.review),
      takeover: numberOrNull(parts.takeover),
      other: numberOrNull(parts.other),
    } : null,
    read: textOrNull(result.read) || COST_READ_FAILED,
  };
}

/** The unreadable cost answer: NULL columns and a typed reason, NEVER zeros. */
function unreadableCost(read = COST_READ_FAILED) {
  return { total: null, strong: null, economy: null, parts: null, read };
}

/**
 * The `counts_json.cost` block. Aggregates in dollars only: no session id, no model id,
 * no prompt text — just the five part figures, the source and the `read` code.
 */
function costCountsJson(costs) {
  const parts = costs && costs.parts ? costs.parts : null;
  return {
    v: COST_SCHEMA_VERSION,
    lead: parts ? numberOrNull(parts.lead) : null,
    workers: parts ? numberOrNull(parts.workers) : null,
    review: parts ? numberOrNull(parts.review) : null,
    takeover: parts ? numberOrNull(parts.takeover) : null,
    other: parts ? numberOrNull(parts.other) : null,
    source: COST_SOURCE,
    read: (costs && textOrNull(costs.read)) || COST_READ_FAILED,
  };
}

/** A finite number, else null (a missing figure is stated as null, never a fabricated 0). */
function numberOrNull(value) {
  const numeric = Number(value);
  return value === null || value === undefined || value === '' || !Number.isFinite(numeric) ? null : numeric;
}

/** Dollars rounded to 4 dp, exactly as `counts_json.cost` reports them. */
function roundUsd(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.round(numeric * 1e4) / 1e4 : null;
}

/** `{total, strong, economy}` from per-session `{model, usd}` rows, split by the marker's pair. */
function splitCost(rows, marker) {
  const strongModel = textOrNull(marker && marker.strongModel);
  const economyModel = textOrNull(marker && marker.economyModel);
  const hasPair = Boolean(strongModel || economyModel);
  let counted = 0;
  let total = 0;
  let strong = 0;
  let economy = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const usd = Number(row && row.usd);
    if (!Number.isFinite(usd)) continue;
    counted += 1;
    total += usd;
    const model = textOrNull(row && row.model);
    if (strongModel && model === strongModel) strong += usd;
    else if (economyModel && model === economyModel) economy += usd;
  }
  if (!counted) return null;
  return { total, strong: hasPair ? strong : null, economy: hasPair ? economy : null };
}

/** One injected reader call that never throws: a reader that refuses is "no reading" (REPORT: value). */
function callSafely(fn) {
  try {
    return fn();
  } catch {
    return null; // expected: a reader that refuses is "no reading" — never a failed lane end
  }
}

module.exports = {
  NEEDS,
  FAILURE_CODES,
  LONG_CONTEXT_TOKENS,
  DROP_CAUSES,
  labelFor,
  recordLaneOutcome,
  buildLaneOutcomeRow,
  refreshUnsettledLaneOutcomes,
  isFailureCode,
  normalizeFailureCode,
  normalizeFailureCodes,
  normalizeNeeds,
  normalizeDropCause,
  failureCodesOfText,
  failureCodesOfWorkerRecords,
  extractTranscriptSignals,
  createSignalAccumulator,
  foldTranscriptRecord,
  finishSignals,
  transcriptSignalsOf,
  parseTranscriptRecords,
  // The two independent bounds on ONE lane's transcript read (files, then total bytes).
  LANE_TRANSCRIPT_MAX_FILES,
  LANE_TRANSCRIPT_TOTAL_BYTES,
  defaultLandingFacts,
  defaultTranscriptPaths,
  defaultWorkerFailures,
  ensureLaneOutcomeSchema,
  // The six probe/refusal outcome columns, in order.
  LANE_PROBE_COUNT_COLUMNS,
};

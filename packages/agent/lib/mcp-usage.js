'use strict';

// MCP tool-usage counters (with semantic buckets).
//
// The MCP dispatcher serves every `tools/call` — from the daemon's own HTTP surface
// as well as the stdio proxy — and the redesign's Connections surface wants per-day
// call/error/latency aggregates. Writing a row per call would put a synchronous DB
// write on the request path, so calls accumulate in memory here and flush as deltas
// on an interval; the brain side is an additive upsert (`mcp_tool_usage`, migration
// 89), so a lost or repeated flush can only skew counts, never corrupt them.
//
// A later change adds a
// SECOND, independent aggregate beside the legacy one: `mcp_tool_outcomes`
// (migration 108) buckets the same calls by client x surface x outcome x reason, so
// "the RPC succeeded" and "the domain answered usefully" stop being the same number.
// The legacy total is untouched by that: a call counts exactly once in each aggregate.
//
// Tool and client labels are normalised to closed vocabularies here (via
// lib/mcp-usage-observation.js), so an arbitrary tool name or client string cannot
// grow either aggregate's key space; historical rows keep their own keys.
//
// This is best-effort telemetry, not an exactly-once durable ledger: process death
// loses the in-memory tail, and an ambiguous acknowledgement after a committed write
// can duplicate on retry. What IS guaranteed is the failure path below — a writer
// rejection or rollback merges the exact deltas back, including calls that arrived
// while the flush was in flight, so a known-failed write neither loses nor duplicates.
//
// Adds a THIRD aggregate to
// the same flush: `memory_read_member_outcomes` (migration 111), the durable per-member
// memory-read ledger lib/population-readthrough.js records into through recordMemberOutcome().
// It reuses this module's one flusher, one in-flight write and one merge-back path — a rejected
// write conserves member deltas exactly as it conserves tool deltas.
//
// The default writer goes through lib/brain-events's brainProxy — the one legal seam
// back into brain.js from this layer (lint/dependency-rules.json "shared-memda").
// Callers that already hold a write path (mcp-server.js) inject their own, and a
// writer that takes only its first argument simply ignores the semantic buckets.
//
// Adds a FOURTH aggregate:
// `memory_note_exposure` (migration 116, brain/mcp-usage-schema.js), which answers what was left
// unanswered — WHICH notes recall returned and how often one note repeats inside one session — as an
// additive (day, surface, note_id, proof) counter. `noteMemoryExposure()` only touches this process's
// memory; the recall path itself writes nothing. The repeat verdict ("this process already
// returned THIS revision of this note to THIS session") lives in a bounded in-process LRU, so it is
// deliberately process-local: a restart forgets, and the counter undercounts rather than lies.

const { brainProxy } = require('./brain-events');
const {
  normalizeClient, normalizeOutcome, normalizeReason, normalizeSurface, normalizeTool,
} = require('./mcp-usage-observation');

// The per-member memory-read
// vocabulary, closed HERE so an arbitrary operation/member/code string cannot grow the ledger's
// key space. Three small normalisers, deliberately local to this module (they belong to the
// writer's own aggregate, exactly as the tool/client vocabularies belong to
// mcp-usage-observation.js's).
//
// `operation`: the four fan-out operations (lib/population-fanout.js) plus the two agent-memory
// read paths (lib/population-readthrough.js's own closed set) and the remote basic tools; anything
// else is `other`.
const MEMBER_OPERATION_VALUES = Object.freeze([
  'memory.search',
  'context.knowledge',
  'context.entities',
  'agent_memory.recall',
  'agent_memory.read',
  // The operation a read-through refusal is filed under when the ROUTE SNAPSHOT itself
  // is not usable, so no operation was ever named (lib/population-readthrough.js#noteReadthroughOutcome).
  // Without it those refusals landed under whichever operation the caller happened to pass, hiding the
  // "we never even dialled" class behind a per-operation total.
  'basic.tool',
  // REMOTE_BASIC_TOOLS (lib/population-readthrough.js), the `basic.tool` projection's names.
  'entity_search',
  'entity_graph',
  'knowledge_query',
  'knowledge_timeline',
  'list_people',
  'memda_user_profile',
  'memda_diary_read',
  'memda_writing_pack',
  'get_brief',
]);
const MEMBER_OPERATION_SET = new Set(MEMBER_OPERATION_VALUES);
// The observed refusal/protocol codes (population-read-api.js / population-member-read.js /
// population-readthrough.js emit exactly these); a code outside the set still gets a row, as
// `other`, so an unmapped refusal is visible rather than silently renamed.
const MEMBER_CODE_VALUES = Object.freeze([
  '',
  'internal_caller_proof_required',
  'loopback_required',
  'memda_token_unconfigured',
  'memda_token_invalid',
  'memda_token_required',
  'population_read_failed',
  'population_read_timeout',
  'population_read_source_unknown',
  'population_read_unavailable',
  'member_deadline',
  'member_unavailable',
  // A fan-out member whose registry
  // row says it is not reachable is answered without a dial; this is that leg's code (not `other`).
  'member_unreachable',
  'machine_unreachable',
  // The CTM-side code a fan-out leg
  // comes back with when the named peer cannot be resolved (lib/hub-bridge-ops.js throws it for an
  // unregistered/absent pool member). It was recorded as `other`, which hid hub refusals
  // behind an anonymous bucket.
  'machine_unknown',
  'hub_unreachable',
  'hub_grant_required',
  'relay_unsupported',
  'op_unknown',
  // The three reasons lib/population-readthrough.js#interpretStatus names for a route
  // snapshot it cannot act on. They were emitted as `other` — an anonymous bucket — so a pool whose
  // assignment went malformed looked exactly like an unmapped refusal.
  'population_status_malformed',
  'population_assignment_incomplete',
  'population_assignment_unpinned',
  // A member outcome row whose member is not in its route's member list — the
  // row is kept (the read really happened), but it is flagged so an unlisted member is visible.
  'member_unlisted',
]);
const MEMBER_CODE_SET = new Set(MEMBER_CODE_VALUES);
const MEMBER_ROLE_SET = new Set(['home', 'peer']);
const MEMBER_OUTCOME_SET = new Set(['ok', 'empty', 'refused', 'timeout', 'error']);
const MEMBER_MAX_LENGTH = 128;

const DEFAULT_FLUSH_INTERVAL_MS = 60000;

// The loaded usage-capability version this module publishes. The higher startup
// bootstrap reads the actual export, so a stale report is visibly stale.
// Raised it to 2 with the serialized flush + truthful shutdown result below.
const USAGE_SCHEMA_VERSION = 2;

/** @type {Map<string, {day: string, tool: string, client: string, calls: number, errors: number, total_ms: number}>} */
const counters = new Map();

/** @type {Map<string, {day: string, tool: string, client: string, surface: string, outcome: string, reason: string, calls: number, total_ms: number}>} */
const outcomeCounters = new Map();

/**
 * The third aggregate — one entry per
 * (day, operation, member, role, outcome, code), recorded by lib/population-readthrough.js's
 * fan-out/read-through wrappers. Flushed by the SAME flushNow below, so a member outcome and the
 * tool calls recorded around it land in one transaction or in none.
 *
 * @type {Map<string, {day: string, operation: string, member: string, role: string, outcome: string, code: string, calls: number, total_ms: number}>}
 */
const memberOutcomeCounters = new Map();

// The four closed label sets of the exposure aggregate. Written by
// brain/agent-memory-recall.js (the automatic and explicit recall surfaces) and by the chat
// surface's recording site, chat/phases/prepare-run.js — NOT by brain/knowledge-search.js's
// `recordKnowledgeRecall`, whose `chat` call runs inside the brain-OWNER worker and so is a
// different isolate from this module's state and the 60 s flusher that drains it. A caller that hands over
// anything outside these lists is DROPPED and counted nowhere — never coerced into a neighbouring
// bucket, never thrown, because this is telemetry inside a recall that must still answer.
const EXPOSURE_SURFACES = new Set(['automatic', 'explicit', 'chat']);
const EXPOSURE_PROOFS = new Set(['file', 'stamp', 'agent']);
// The repeat ledger is bounded ON PURPOSE: 512 sessions x 64 note-revisions per session. The
// worst case this bounds is a long-lived daemon in front of a busy fleet, where one session id per
// prompt would otherwise grow both maps without limit.
const EXPOSURE_SESSION_LIMIT = 512;
const EXPOSURE_NOTES_PER_SESSION = 64;
const EXPOSURE_SESSION_MAX_LENGTH = 128;

/**
 * The fourth aggregate — one entry per (day, surface, note_id, proof), plus the repeat verdict
 * the recall path cannot make on its own.
 *
 * @type {Map<string, {day: string, surface: string, note_id: string, proof: string, returned: number, repeat_returned: number, last_returned_at: string}>}
 */
const exposureCounters = new Map();

// sessionId -> Map<noteId \u0000 revision, true>, in touch order (the LRU). A Map, not a Set, because
// re-returning a known revision must move it to the young end.
/** @type {Map<string, Map<string, true>>} */
const exposureSessions = new Map();

// The natural key of one row, per aggregate: exactly what the writer's own primary key (and the
// ON CONFLICT target) is, so a merged-back snapshot lands on the same entry the caller's next
// record would.
const ROW_KEY = {
  tool: (row) => `${row.day}|${row.tool}|${row.client}`,
  outcome: (row) => `${row.day}|${row.tool}|${row.client}|${row.surface}|${row.outcome}|${row.reason}`,
  member: (row) => `${row.day}|${row.operation}|${row.member}|${row.role}|${row.outcome}|${row.code}`,
  exposure: (row) => `${row.day}|${row.surface}|${row.note_id}|${row.proof}`,
};

let _writer = null;

function utcDay(date = new Date()) {
  return new Date(date).toISOString().slice(0, 10);
}

function setUsageWriter(writer) {
  _writer = typeof writer === 'function' ? writer : null;
}

function activeWriter() {
  return _writer || ((rows, outcomeRows, memberRows, exposureRows) => (
    brainProxy.upsertMcpToolUsage(rows, outcomeRows, memberRows, exposureRows)
  ));
}

/** Record one completed tool call. Never throws — telemetry must not break the call. */
function recordToolCall({ tool, client = 'unknown', surface = 'unknown', ms = 0, ok = true, outcome = 'unknown', reason = null } = {}) {
  if (!tool) return;
  const day = utcDay();
  // Both aggregates key on normalised labels: a caller cannot mint a new key space.
  const toolKey = normalizeTool(tool);
  const clientKey = normalizeClient(client);
  const surfaceKey = normalizeSurface(surface);
  const outcomeKey = normalizeOutcome(outcome);
  const reasonKey = normalizeReason(reason);
  const spent = Math.round(Number(ms));
  const spentMs = Number.isFinite(spent) && spent > 0 ? spent : 0;

  // Legacy aggregate — unchanged shape and semantics (calls/errors/total_ms).
  const key = `${day}|${toolKey}|${clientKey}`;
  let entry = counters.get(key);
  if (!entry) {
    entry = { day, tool: toolKey, client: clientKey, calls: 0, errors: 0, total_ms: 0 };
    counters.set(key, entry);
  }
  entry.calls += 1;
  if (!ok) entry.errors += 1;
  entry.total_ms += spentMs;

  // Semantic bucket — independent of RPC success, so a degraded domain answer still
  // counts as a successful call in the legacy aggregate and vice versa.
  const bucketKey = `${day}|${toolKey}|${clientKey}|${surfaceKey}|${outcomeKey}|${reasonKey}`;
  let bucket = outcomeCounters.get(bucketKey);
  if (!bucket) {
    bucket = { day, tool: toolKey, client: clientKey, surface: surfaceKey, outcome: outcomeKey, reason: reasonKey, calls: 0, total_ms: 0 };
    outcomeCounters.set(bucketKey, bucket);
  }
  bucket.calls += 1;
  bucket.total_ms += spentMs;
}

/** Test/introspection seam: what the next flush would write (without clearing). */
function peekToolCallDeltas() {
  return [...counters.values()].map((entry) => ({ ...entry }));
}

/** Test/introspection seam for the semantic buckets (without clearing). */
function peekToolOutcomeDeltas() {
  return [...outcomeCounters.values()].map((entry) => ({ ...entry }));
}

/**
 * Record ONE memory-read outcome for one pool member. Never throws — a memory read
 * must not fail because telemetry could not be counted.
 *
 * Every dimension is normalised to a closed vocabulary here (the same rule recordToolCall applies
 * to tool/client/surface/outcome/reason), so an arbitrary code, role or operation string cannot
 * grow the ledger's key space: an unknown code becomes `other`, an unknown role `peer`, an unknown
 * operation `other`, and a missing/blank member `unknown`. `calls` is always 1 — one call to this
 * function is one observed member outcome — and `ms` is that member's own latency.
 */
function recordMemberOutcome({ operation, member, role, outcome, code = '', ms = 0 } = {}) {
  try {
    const day = utcDay();
    const operationKey = MEMBER_OPERATION_SET.has(operation) ? operation : 'other';
    const trimmed = String(member === undefined || member === null ? '' : member).trim();
    const memberKey = trimmed ? trimmed.slice(0, MEMBER_MAX_LENGTH) : 'unknown';
    const roleKey = MEMBER_ROLE_SET.has(role) ? role : 'peer';
    const outcomeKey = MEMBER_OUTCOME_SET.has(outcome) ? outcome : 'error';
    const codeKey = MEMBER_CODE_SET.has(code) ? code : 'other';
    const spent = Math.round(Number(ms));
    const key = `${day}|${operationKey}|${memberKey}|${roleKey}|${outcomeKey}|${codeKey}`;
    let entry = memberOutcomeCounters.get(key);
    if (!entry) {
      entry = {
        day, operation: operationKey, member: memberKey, role: roleKey, outcome: outcomeKey, code: codeKey,
        calls: 0, total_ms: 0,
      };
      memberOutcomeCounters.set(key, entry);
    }
    entry.calls += 1;
    entry.total_ms += Number.isFinite(spent) && spent > 0 ? spent : 0;
  } catch {
    /* expected: telemetry is best-effort — a normalisation fault loses one count, never a memory read */
  }
}

/** Test/introspection seam for the member ledger (without clearing). */
function peekMemberOutcomeDeltas() {
  return [...memberOutcomeCounters.values()].map((entry) => ({ ...entry }));
}

// The session LRU: a known session is re-inserted at the young end on every touch, and the oldest
// session is evicted once the bound is exceeded.
function sessionLedger(sessionId) {
  const known = exposureSessions.get(sessionId);
  if (known) {
    exposureSessions.delete(sessionId);
    exposureSessions.set(sessionId, known);
    return known;
  }
  const notes = new Map();
  exposureSessions.set(sessionId, notes);
  if (exposureSessions.size > EXPOSURE_SESSION_LIMIT) {
    const oldest = exposureSessions.keys().next();
    if (!oldest.done) exposureSessions.delete(oldest.value);
  }
  return notes;
}

// Same eviction rule one level down: at most EXPOSURE_NOTES_PER_SESSION revisions are remembered
// per session, oldest first.
function rememberRevision(notes, revisionKey) {
  notes.delete(revisionKey);
  notes.set(revisionKey, true);
  if (notes.size > EXPOSURE_NOTES_PER_SESSION) {
    const oldest = notes.keys().next();
    if (!oldest.done) notes.delete(oldest.value);
  }
}

/**
 * Count the notes a recall returned. Never throws and never writes —
 * the accumulated deltas are written only by this module's next flush.
 *
 * `surface` and `proof` are closed vocabularies: an unknown surface or proof drops that note and
 * counts it NOWHERE (not in another bucket), so a caller cannot invent a label. A note with no id
 * is dropped for the same reason — `note_id` is part of the row's primary key.
 *
 * "Repeat" means THIS process already returned this exact (id, revision) to THIS sessionId: the
 * same note at a new revision is a first return, and the same note to a different session is a
 * first return too. A call with no sessionId still counts `returned`; it can never count a repeat,
 * because there is no session whose earlier returns it could be repeating.
 *
 * @param {{surface?: string, sessionId?: string|null, notes?: Array<{id?: string, revision?: (string|number|null), proof?: string}>}} [input]
 * @returns {number} how many note rows were counted
 */
function noteMemoryExposure({ surface, sessionId = null, notes } = {}) {
  try {
    if (!EXPOSURE_SURFACES.has(surface)) return 0;
    const list = Array.isArray(notes) ? notes : [];
    if (list.length === 0) return 0;
    const trimmed = sessionId === undefined || sessionId === null ? '' : String(sessionId).trim();
    const sessionKey = trimmed ? trimmed.slice(0, EXPOSURE_SESSION_MAX_LENGTH) : null;
    const ledger = sessionKey === null ? null : sessionLedger(sessionKey);
    const day = utcDay();
    const at = new Date().toISOString();
    let counted = 0;
    for (const note of list) {
      if (!note || typeof note !== 'object') continue;
      const id = String(note.id === undefined || note.id === null ? '' : note.id).trim();
      const proof = EXPOSURE_PROOFS.has(note.proof) ? note.proof : null;
      if (!id || proof === null) continue;
      const revision = note.revision === undefined || note.revision === null ? '' : String(note.revision);
      let repeat = false;
      if (ledger) {
        const revisionKey = `${id}\u0000${revision}`;
        repeat = ledger.has(revisionKey);
        rememberRevision(ledger, revisionKey);
      }
      const key = `${day}|${surface}|${id}|${proof}`;
      let entry = exposureCounters.get(key);
      if (!entry) {
        entry = { day, surface, note_id: id, proof, returned: 0, repeat_returned: 0, last_returned_at: at };
        exposureCounters.set(key, entry);
      }
      entry.returned += 1;
      if (repeat) entry.repeat_returned += 1;
      entry.last_returned_at = at;
      counted += 1;
    }
    return counted;
  } catch {
    /* expected: telemetry is best-effort — a malformed note loses its count, never the recall it was recorded for */
    return 0;
  }
}

/** Test/introspection seam for the exposure ledger (without clearing). */
function peekExposureDeltas() {
  return [...exposureCounters.values()].map((entry) => ({ ...entry }));
}

/** Test seam: forget the repeat ledger AND the pending deltas, so one test cannot see another's. */
function resetExposureState() {
  exposureCounters.clear();
  exposureSessions.clear();
}

// Merge a failed flush's snapshot back into the live map ADDITIVELY, so anything that
// accumulated while the write was in flight is kept alongside it. `keyOf` is the aggregate's own
// natural key (ROW_KEY above) — the same key the writer's primary key uses.
function mergeDeltasBack(map, snapshot, fields, keyOf) {
  for (const row of snapshot) {
    const key = keyOf(row);
    const current = map.get(key);
    if (!current) map.set(key, { ...row });
    else for (const field of fields) current[field] += row[field];
  }
}

/**
 * Write the accumulated deltas, then clear them. Resolves to the number of
 * aggregate rows written (0 when nothing accumulated). On a writer failure the
 * deltas are merged back so the next flush retries, and the error is rethrown.
 *
 * The LEGACY numeric API is unchanged, but concurrent callers now
 * join ONE tracked in-flight write instead of starting overlapping ones — a
 * second caller during a flush resolves with that flush's own row count. Arrivals
 * during the flight stay in the live maps and are written by the next flush (or
 * merged back additively when the in-flight write is rejected).
 */
let _inFlight = null;

function flushNow() {
  if (_inFlight) return _inFlight;
  if (
    counters.size === 0 && outcomeCounters.size === 0
    && memberOutcomeCounters.size === 0 && exposureCounters.size === 0
  ) return Promise.resolve(0);
  const rows = [...counters.values()].map((entry) => ({ ...entry }));
  const outcomeRows = [...outcomeCounters.values()].map((entry) => ({ ...entry }));
  const memberRows = [...memberOutcomeCounters.values()].map((entry) => ({ ...entry }));
  const exposureRows = [...exposureCounters.values()].map((entry) => ({ ...entry }));
  counters.clear();
  outcomeCounters.clear();
  memberOutcomeCounters.clear();
  exposureCounters.clear();
  // The writer runs one microtask LATE, so `_inFlight` is assigned before any
  // writer code executes. Running it inline would let a SYNCHRONOUS throw (or a
  // reentrant flushNow() call) settle this flush while `_inFlight` was still null:
  // the cleanup below would then clear nothing and `_inFlight` would be left
  // holding this already-rejected promise forever, so every later flush would
  // rejoin a dead write instead of retrying the merged-back deltas.
  let tracked = null;
  tracked = Promise.resolve().then(async () => {
    try {
      const written = await activeWriter()(rows, outcomeRows, memberRows, exposureRows);
      return Number.isFinite(Number(written)) ? Number(written) : rows.length;
    } catch (err) {
      // Every aggregate merges back together — a rejected write returns the exact deltas
      // to the next attempt, and concurrent arrivals are added, never overwritten.
      mergeDeltasBack(counters, rows, ['calls', 'errors', 'total_ms'], ROW_KEY.tool);
      mergeDeltasBack(outcomeCounters, outcomeRows, ['calls', 'total_ms'], ROW_KEY.outcome);
      mergeDeltasBack(memberOutcomeCounters, memberRows, ['calls', 'total_ms'], ROW_KEY.member);
      // `last_returned_at` is NOT summed — it is a timestamp, and mergeDeltasBack would turn two
      // instants into a number. mergeDeltasBack only sets fields it is given, so the row keeps the
      // later of the two instants below instead.
      mergeDeltasBack(exposureCounters, exposureRows, ['returned', 'repeat_returned'], ROW_KEY.exposure);
      for (const row of exposureRows) {
        const current = exposureCounters.get(ROW_KEY.exposure(row));
        if (current && String(current.last_returned_at) < String(row.last_returned_at)) {
          current.last_returned_at = row.last_returned_at;
        }
      }
      throw err;
    } finally {
      if (_inFlight === tracked) _inFlight = null;
    }
  });
  _inFlight = tracked;
  return tracked;
}

// What is still unwritten, counted honestly: rows are the pending aggregate rows
// in ALL FOUR maps; calls is the pending legacy call count (the other aggregates
// bucket outcomes, not calls, so only the legacy map is summed here).
function pendingCallCount() {
  let calls = 0;
  for (const entry of counters.values()) calls += entry.calls;
  return calls;
}

// The pending aggregate ROW count across every map (the member ledger, the
// exposure ledger).
function pendingRowCount() {
  return counters.size + outcomeCounters.size + memberOutcomeCounters.size + exposureCounters.size;
}

// The ONE fixed shape stop() resolves to. `flushed_rows` is
// known (what the final attempt wrote); `pending_rows`/`pending_calls` are the
// deltas still unwritten. `lost_tail_unknown` is true when the tail cannot be
// claimed: the final attempt FAILED (a rejected write may have partially
// committed — the module cannot turn that ambiguity into exactly-once), or calls
// arrived DURING the final write and are still unwritten when the process exits.
function flusherResult(state, { flushedRows = 0, reason = null, lostTailUnknown = false } = {}) {
  return {
    state,
    flushed_rows: flushedRows,
    pending_rows: pendingRowCount(),
    pending_calls: pendingCallCount(),
    lost_tail_unknown: lostTailUnknown === true,
    reason,
  };
}

// A write that succeeded can still have left a tail: calls recorded WHILE it was in
// flight are never in its snapshot, so their state is `pending` — never `flushed`.
function settledResult(flushedRows) {
  const pendingRows = pendingRowCount();
  if (pendingRows === 0) return flusherResult('flushed', { flushedRows });
  return flusherResult('pending', { flushedRows, reason: 'tail_arrived_during_flush', lostTailUnknown: true });
}

// The shutdown/interval logs carry a fixed reason and counts only — never
// the writer's exception text, which is not ours to spread into the log.
function logFlushFailure(stage) {
  console.warn(`[mcp-usage] ${stage}: reason=writer_failed pending_rows=${pendingRowCount()} pending_calls=${pendingCallCount()}`);
}

/**
 * Flush on an interval (default 60 s) until the returned stop() is called. stop()
 * clears the timer ONCE, joins any in-flight flush (success or failure), then makes
 * ONE final attempt over whatever is accumulated (including deltas merged back by a
 * failed flush) and reports `pending` — not `flushed` — when calls arrived during
 * that final write. It resolves to the fixed truthful shape above and never
 * rejects; a repeated stop() returns the SAME promise. The timer is unref()'d, so
 * an idle daemon can still exit. There is no retry loop.
 *
 * `stop.beginShutdown()` is the synchronous, repeatable pause: it only clears the
 * interval (no write, no promise), so a caller can end the periodic writes at the
 * very start of a shutdown while the final flush still runs later, once.
 */
function startMcpUsageFlusher({ intervalMs = DEFAULT_FLUSH_INTERVAL_MS, writer } = {}) {
  if (writer) setUsageWriter(writer);
  const timer = setInterval(() => {
    flushNow().catch(() => logFlushFailure('interval flush failed'));
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  let stopPromise = null;
  const stop = function stop() {
    if (stopPromise) return stopPromise;
    clearInterval(timer);
    stopPromise = (async () => {
      // Join the in-flight write first: its failure has already merged its deltas
      // back into the live maps, so the single final attempt below covers them.
      if (_inFlight) { try { await _inFlight; } catch { /* expected: the rejected write already merged its deltas back; the final attempt below is the one retry */ } }
      try {
        return settledResult(await flushNow());
      } catch {
        // REPORT: unflushed tail = undercounted tool usage, stated as pending (never 0).
        logFlushFailure('final flush failed');
        return flusherResult('pending', { reason: 'writer_failed', lostTailUnknown: true });
      }
    })();
    return stopPromise;
  };
  stop.beginShutdown = () => clearInterval(timer);
  return stop;
}

module.exports = {
  DEFAULT_FLUSH_INTERVAL_MS,
  USAGE_SCHEMA_VERSION,
  recordToolCall,
  recordMemberOutcome,
  noteMemoryExposure,
  flushNow,
  startMcpUsageFlusher,
  setUsageWriter,
  peekToolCallDeltas,
  peekToolOutcomeDeltas,
  peekMemberOutcomeDeltas,
  peekExposureDeltas,
  resetExposureState,
  utcDay,
};

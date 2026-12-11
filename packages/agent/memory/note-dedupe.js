'use strict';

// The daily `note-maintenance` job — merge and deduplicate, never expire, never delete.
//
// ONE RULE ABOVE ALL: maintenance NEVER writes or rewrites a note's text. The survivor of a merge is
// always an EXISTING note; the merged note stays stored, gets status `superseded`, and points at its
// survivor (brain.js:3616 `supersedeKnowledge`). Nothing here deletes a row or rewrites a body
// and `writing` notes are not touched at all (the writing-rules job owns them).
//
// THREE STEPS:
//   B  the set rule                — memory/note-sets.js (`noteSets`), brain/note-set-rows.js (the read)
//   C  deterministic maintenance   — `maintainNoteSet`: identical text, then sentence containment
//   D  meaning-level proposals     — recorded, NEVER applied: `applyProposals` exists, is tested, and
//                                    is not called by the job.
//
// The write goes through the NARROW owner op: `loops/brain-write.js`
// `brainWrite('noteMaintenanceSupersede', { oldId, newId })` — registered in
// loops/brain-custom-writes.js, brain/owner-call-whitelist.js and workers/brain-owner-custom-calls.js.
// The same-set guard is memory/note-sets.js `maintenanceSupersede` (the caller-side
// pre-check) AND, authoritatively, brain/note-set-rows.js `maintenanceGuard` run INSIDE the owner
// operation on the rows as they are at write time. The bare `supersedeKnowledge` is deliberately NOT
// whitelisted for callers, so no caller can skip the guard.

const crypto = require('node:crypto');
const brain = require('../brain');
const { brainWrite } = require('../loops/brain-write');
const envFlags = require('../lib/env-flags');
// The repository's ONE sentence rule (was restated here, in writing-pairs.js and
// accepted-finals.js) now lives in lib/sentence-split.js.
const { SENTENCE_SPLIT_RE, splitSentences } = require('../lib/sentence-split');
const { DAY_MS } = require('../lib/source-freshness');
const { noteSets, maintenanceSupersede, setKeyOf } = require('./note-sets');

const NOTE_MAINTENANCE_JOB = 'note-maintenance';
const LAST_RUN_KEY = 'note-maintenance:last_run';
const PROPOSALS_KEY = 'note-maintenance:proposals';
const CHECKPOINT_KEY = 'note-maintenance:checkpoint';
// Daily, off the boot path. The delay is 4 min 30 s, the LATEST boot-stagger value the
// scheduler's own rule allows: tests/agent-scheduler-stagger.test.js rejects a job whose startDelayMs
// exceeds the first 5 minutes of boot unless the job is named in `allowedLongDelays` — and 5 min
// exactly (300000 ms) is already agent-benchmark's slot in this job's `llm_background` pool, which
// the same test forbids (no two jobs in one pool share a delay). The 45 min is therefore moved
// inside the 5-minute window rather than added to the allowlist.
const START_DELAY_MS = 270 * 1000;
const MAX_PROPOSALS = 200;
// The walk's pair limit, checked BETWEEN notes (follow-up 4), so a call may return up to
// `MAX_PAIRS + NEAR_LIMIT - 1` pairs: `proposalPairs`' doc comment states the bound.
const MAX_PAIRS = 200;
const PAIRS_PER_CALL = 20;
const NEAR_LIMIT = 5;
const MAX_REPLY_TOKENS = 2048;
const ONE_LINE_RE = /\s+/g;

// ── the run budget ("a run that cannot finish must still make progress") ─────────────────────────
// The job has never completed a run in production: the descriptor carried no `workerTimeoutMs`, so
// lib/scheduler.js:406-407 gave it the 120 s `_defaultWorkerJobTimeoutMs` (agent.js:1143-1146,
// MEMDA_SCHEDULER_WORKER_TIMEOUT_MS) and the FIRST run — every set changed against an empty
// checkpoint — was killed by the runtime db-process pool ("memda-runtime:db-process:llm_background
// timed out", MEMDA_RUNTIME_PROCESS_TIMEOUT), throwing away all of it. This job's own budget is a
// NUMBER SMALLER THAN the worker request timeout, so the run always returns (with a record) before
// the scheduler or the pool can kill it. The margin covers the final checkpoint/proposals/last_run
// writes plus the worker envelope (lib/scheduler-worker-jobs.js:325-330) that carries the record back.
//
// The pool's OWN default is 180 s (lib/runtime-worker-pool/parts/01-runtime-worker.js:43-47,
// MEMDA_RUNTIME_WORKER_TIMEOUT_MS), used only when a request carries no `timeoutMs`
// (lib/runtime-process-pool.js:39, :203); the scheduler always passes the descriptor's
// `workerTimeoutMs ?? timeoutMs` (lib/scheduler.js:1705), so the descriptor's value is the boundary.
const NOTE_MAINTENANCE_WORKER_TIMEOUT_MS = 10 * 60 * 1000; // 10 min — the descriptor's workerTimeoutMs
const NOTE_MAINTENANCE_BUDGET_MARGIN_MS = 45 * 1000; // final writes + worker envelope
// One checkpoint write per `CHECKPOINT_FLUSH_UNITS` units of durable progress, where a unit is ONE
// CHUNK WALKED — `NOTES_PER_CHUNK` notes searched and judged, inside a set or finishing it. The write
// is a whole-map JSON blob, so the point of the batch is that a run does not rewrite it once per chunk
// (and never once per set either: a set of ≤ `NOTES_PER_CHUNK` notes is exactly one unit, the same
// accounting the pre-chunk code used for a finished set). A kill costs at most this many units: their
// supersedes are already guarded and idempotent on the next run, and their chunk cursors are simply
// re-walked. 25 units at the measured per-chunk cost (≤ 20 searches, ~2 s) is ~50 s of work in flight.
const CHECKPOINT_FLUSH_UNITS = 25;
// FOLLOW-UP 1 ITEM 2 — the unit of progress INSIDE a set. A set is not bounded: on the measured
// population one set holds 304 of 324 notes, and the read that builds the sets is capped at 5000 rows
// (brain/note-set-rows.js:26 `DEFAULT_LIMIT`, applied by `listActiveNoteRows` at :114 via `LIMIT ?`),
// so one set may hold thousands of notes. A set that cannot be searched and judged inside one budget
// would stall exactly as the whole job did — only later: `sets_done` stays 0, so no `_continue` is
// asked, and tomorrow starts that set at its first note again. So a set's notes are walked in chunks
// and the cursor is checkpointed: a chunk is at most `NOTES_PER_CHUNK` notes AND at most
// `PAIRS_PER_CHUNK` pairs BEFORE the last note (`proposalPairs`' limit is checked between notes —
// follow-up 4 — so the chunk may keep up to `PAIRS_PER_CHUNK + NEAR_LIMIT - 1` pairs, i.e. one model
// batch plus the tail of one note's hits; `judgePairs` then makes a second, smaller call). On the
// measured population 42 pairs over 324 notes ≈ 0.13 pairs per note, so a chunk usually yields less
// than one batch. A chunk that does need two calls is still all-or-nothing: the deadline either lets
// the second call start or it does not, `asked < pairs.length` holds the cursor back, and the set is
// not checkpointed. The cursor moves by `stats.searched`, so a chunk whose walk was cut mid-way is
// resumed at the first note that was NOT searched.
const NOTES_PER_CHUNK = PAIRS_PER_CALL;
const PAIRS_PER_CHUNK = PAIRS_PER_CALL;
// How soon the run asks the scheduler to come back while a backlog remains (lib/scheduler.js:1633-1638
// reads `_continue`/`_continueDelayMs` off the run result). Well above MIN_REFIRE_GAP_MS (2 s).
const CONTINUE_DELAY_MS = 60 * 1000;

/** The run budget for a given worker request timeout — the ONE place the two are related. */
function noteMaintenanceBudgetMs(workerTimeoutMs = NOTE_MAINTENANCE_WORKER_TIMEOUT_MS) {
  const total = Number(workerTimeoutMs);
  const safe = Number.isFinite(total) && total > 0 ? Math.trunc(total) : NOTE_MAINTENANCE_WORKER_TIMEOUT_MS;
  return Math.max(1, safe - NOTE_MAINTENANCE_BUDGET_MARGIN_MS);
}
const NOTE_MAINTENANCE_BUDGET_MS = noteMaintenanceBudgetMs();

function noteMaintenanceEnabled() {
  return envFlags.boolFlag('MEMDA_NOTE_MAINTENANCE', true);
}

function _oneLine(value) {
  return String(value === null || value === undefined ? '' : value).replace(ONE_LINE_RE, ' ').trim();
}

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ── B/C: the deterministic maintenance ───────────────────────────────────────────────────────────
// Every sentence of `x` appears verbatim (after whitespace normalisation) in `y`, and `y` is longer.
// Strictly longer, so two notes with the same sentence set are never both "contained" in each other.
function _contains(yText, xText) {
  const ySentences = new Set(splitSentences(yText));
  const xSentences = splitSentences(xText);
  if (!xSentences.length || ySentences.size <= xSentences.length) return false;
  return xSentences.every((sentence) => ySentences.has(sentence));
}

function _byLengthThenRow(note) {
  return [note.normalised.length, -Number(note.rowid || 0)];
}

/**
 * One deterministic maintenance pass over ONE set. Pure decision; the effect is injected.
 *
 * 1. identical text after whitespace normalisation -> the OLDEST note survives, the others are
 *    superseded by it;
 * 2. containment: every sentence of X appears verbatim in Y of the same set and Y is longer -> X is
 *    superseded by Y. A chain (X in Y, Y in Z) resolves to the FINAL survivor.
 * A protected note (an owner-stated canonical note, or a native row the owner overrode) is never
 * superseded; it may still be a survivor.
 *
 * COST (follow-up 1 item 3). Step (1) is one pass with one Map lookup per note — O(n). Step (2) is the
 * expensive one: for EACH of the `n` standing notes it scans all `n` of them (`standing.filter`, line
 * below), and each `_contains` call builds a `Set` of `y`'s sentences and splits `x` into sentences, so
 * the pass is O(n² · L) with a heavy constant (L = sentences per note; a large note can run to a few
 * thousand chars and tens of sentences). At the population limit
 * `listActiveNoteRows` allows (brain/note-set-rows.js:26 `DEFAULT_LIMIT = 5000`, applied at :114 as
 * `LIMIT ?`) one set can hold 5,000 notes, which can take minutes on note-length text —
 * most of a typical run budget — so the pass MAY NOT be assumed to fit. It therefore takes the run's deadline and YIELDS inside step (2) at a
 * safe point (the loop head, before any decision for that note), and it can be RESUMED at `from`, a
 * position in `standing` — a count, never a note's text. Resumption is correct because the decision is
 * a pure function of the (unchanged) set: `standing` and `survivorOf` depend on the notes alone, not on
 * how many were decided before, so the notes a resumed pass decides get exactly the verdicts an
 * uninterrupted pass would have given them. A supersede already applied is durable and idempotent (the
 * write is guarded by the row's status — a superseded row is no longer in the set at all, so it is
 * never decided twice), and nothing about WHAT is superseded changes: a yielded pass decides a PREFIX of
 * the same decisions.
 *
 * @param {{key:string, kind:string, notes:Array<{id:string,text:string,created:string|null,
 *   protected?:boolean, rowid?:number}>}} set
 * @param {{apply?:Function, deadlineMs?:number|null, now?:Function, from?:number}} [options]
 *   `apply({op:'supersede', id, survivor, rule, key})`, called once per accepted supersede, in a
 *   deterministic order; `deadlineMs`/`now` are the run's clock seam (a spent deadline stops the
 *   containment scan at the next note and reports `complete:false`); `from` is where to resume that
 *   scan (a position in `standing`; a value ≥ its length means "already decided").
 * @returns {Promise<{identical:number, contained:number, applied:Array<object>, complete:boolean,
 *   decided:number}>} `decided` counts the standing notes this call resolved (protected notes
 *   included — they are decided, they just need no write), so a caller may resume at `from + decided`.
 */
async function maintainNoteSet(set, { apply = null, deadlineMs = null, now = Date.now, from = 0 } = {}) {
  const notes = (Array.isArray(set && set.notes) ? set.notes : []).map((note) => ({
    id: String(note.id),
    rowid: note.rowid,
    created: note.created ?? null,
    protected: note.protected === true,
    text: String(note.text ?? ''),
    normalised: _oneLine(note.text),
  })).filter((note) => note.normalised);
  notes.sort((a, b) => {
    const left = a.created || '';
    const right = b.created || '';
    if (left !== right) return left < right ? -1 : 1;
    return Number(a.rowid || 0) - Number(b.rowid || 0);
  });

  const supersededBy = new Map(); // id -> {survivor, rule}
  const counts = { identical: 0, contained: 0 };

  // (1) identical bodies: the oldest note survives every later copy of the same text.
  const firstOfText = new Map();
  for (const note of notes) {
    const twin = firstOfText.get(note.normalised);
    if (!twin) { firstOfText.set(note.normalised, note); continue; }
    if (note.protected) continue; // a protected note is never superseded
    supersededBy.set(note.id, { survivor: twin.id, rule: 'identical' });
    counts.identical += 1;
  }

  // (2) containment among the notes still standing. `finalSurvivor` walks the dominance chain
  // (X in Y, Y in Z -> Z), and the walk is finite because a dominator is strictly longer.
  const standing = notes.filter((note) => !supersededBy.has(note.id));
  const survivorOf = (note, seen = new Set()) => {
    if (seen.has(note.id)) return note.id; // HANDLE: unreachable with strict length, guards a bad fixture
    seen.add(note.id);
    const dominators = standing
      .filter((other) => other.id !== note.id && _contains(other.normalised, note.normalised))
      .sort((a, b) => {
        const [alen, arow] = _byLengthThenRow(a);
        const [blen, brow] = _byLengthThenRow(b);
        if (alen !== blen) return blen - alen;
        return arow - brow;
      });
    if (!dominators.length) return note.id;
    return survivorOf(dominators[0], seen);
  };
  // The scan below is the O(n² · L) part (see the doc comment). `start` is where a previous run
  // yielded; a value ≥ `standing.length` (the caller passes `Infinity` for "this content is already
  // decided") means the scan is done and no note is re-scanned.
  const start = Math.max(0, Math.min(standing.length, Math.trunc(Number(from) || 0)));
  let decided = 0;
  let complete = true;
  for (let i = start; i < standing.length; i += 1) {
    // The safe yield point: BEFORE this note's decision. Nothing about it has been computed or applied
    // yet, so the note is simply the first one the next run decides, and `decided` is exactly how far
    // this call got. A note already superseded is gone from `standing` on the next run, so a resumed
    // pass can never re-apply a write.
    if (deadlineMs !== null && now() >= deadlineMs) { complete = false; break; }
    const note = standing[i];
    decided += 1; // a protected note is decided too — it just needs no write
    if (note.protected) continue;
    const survivor = survivorOf(note);
    if (survivor === note.id) continue;
    supersededBy.set(note.id, { survivor, rule: 'contained' });
    counts.contained += 1;
  }
  const applied = [];
  const run = typeof apply === 'function' ? apply : null;
  const ordered = notes.filter((note) => supersededBy.has(note.id));
  for (const note of ordered) {
    const decision = supersededBy.get(note.id);
    if (!run) continue;
    let outcome = null;
    try {
      outcome = await run({
        op: 'supersede', id: note.id, survivor: decision.survivor, rule: decision.rule, key: set.key,
      });
    } catch (err) {
      // REPORT: an effect that THROWS is one refusal for this note, never an aborted pass -- the
      // write seam (loops/brain-write.js) rejects when the brain owner refuses, and every other note
      // in the set must still be maintained. The caller counts it by its short code.
      outcome = { ok: false, reason: err && err.code ? err.code : 'write_failed' };
    }
    applied.push({
      id: note.id,
      survivor: decision.survivor,
      rule: decision.rule,
      ok: !(_isPlainObject(outcome) && outcome.ok === false),
      reason: _isPlainObject(outcome) && typeof outcome.reason === 'string' ? outcome.reason : null,
    });
  }
  return { identical: counts.identical, contained: counts.contained, applied, complete, decided };
}

// ── D: meaning-level proposals (recorded, NOT applied) ───────────────────────────────────────────
/** One batch prompt: the pairs, as data. Nothing in the answer is ever an instruction. */
function proposalMessages(pairs) {
  const lines = pairs.map((pair) => JSON.stringify({
    pair: pair.index, a: _oneLine(pair.a.text), b: _oneLine(pair.b.text),
  }));
  return [{
    role: 'user',
    content: 'Each line is a pair of stored memory notes. Decide whether the two notes STATE THE SAME '
      + 'THING. Return ONLY JSON: [{"pair": number, "same": boolean}]. Use only pair numbers that '
      + 'appear below.\n\nPAIRS:\n' + lines.join('\n'),
  }];
}

function _parseReply(reply) {
  const text = String(reply === null || reply === undefined ? '' : reply).trim();
  if (!text) return null;
  const attempts = [text];
  const open = text.indexOf('[');
  const close = text.lastIndexOf(']');
  if (open !== -1 && close > open) attempts.push(text.slice(open, close + 1));
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      continue; // expected: not JSON on this attempt; the bracket-sliced form may still be
    }
  }
  return null;
}

/**
 * One model call per batch; the answer is DATA. An entry naming a pair index that was
 * not sent, or a malformed entry, is ignored and counted (`rejected`).
 *
 * A batch the model never ANSWERED is a FAILURE, not data: the seam threw (`model_error`) or returned
 * nothing parsable (`model_empty`). Its pairs are counted `rejected` — they were asked about and no
 * answer came — and reported under `failed`, so the run can leave the proposals key alone and hold the
 * checkpoint back. An unjudged pair must be offered again on the next run, never silently dropped.
 *
 * `deadlineMs`/`now` are the run's budget seam (item 1): no NEW batch is started once the budget is
 * spent, and the per-call timeout handed to the seam is the REMAINING budget (item 5 — the model layer
 * already has `completeForRole.timeoutMs`/`signal`, so no wrapper is built here). `asked` counts the
 * pairs the model was actually asked about; `asked < pairs.length` means the budget stopped the run and
 * the set must NOT be checkpointed.
 *
 * @returns {Promise<{same:Array<object>, rejected:number, failed:{count:number, codes:object}, asked:number}>}
 */
async function judgePairs(pairs, { complete, batch = PAIRS_PER_CALL, log = console, deadlineMs = null, now = Date.now } = {}) {
  const same = [];
  const failed = _emptyFailed();
  let rejected = 0;
  let asked = 0;
  for (let offset = 0; offset < pairs.length; offset += batch) {
    if (deadlineMs !== null && now() >= deadlineMs) break; // item 1: never START a batch past the budget
    const chunk = pairs.slice(offset, offset + batch);
    asked += chunk.length;
    let reply = null;
    try {
      reply = await complete(proposalMessages(chunk), {
        maxTokens: MAX_REPLY_TOKENS,
        // item 5: the per-call timeout is what is LEFT of the budget, so one slow call cannot eat it.
        ...(deadlineMs === null ? {} : { timeoutMs: Math.max(1, deadlineMs - now()) }),
      });
    } catch (err) {
      // REPORT: a transport failure decides nothing; the batch is dropped, counted rejected and
      // reported failed by its short code — never by the error's text.
      rejected += chunk.length;
      failed.count += 1;
      failed.codes.model_error = (failed.codes.model_error || 0) + 1;
      if (log && typeof log.warn === 'function') {
        log.warn(`[note-maintenance] proposal call failed: ${err && err.message ? err.message : err}`);
      }
      continue;
    }
    const parsed = _parseReply(reply);
    if (!parsed) {
      rejected += chunk.length;
      failed.count += 1;
      failed.codes.model_empty = (failed.codes.model_empty || 0) + 1;
      continue;
    }
    const known = new Map(chunk.map((pair) => [pair.index, pair]));
    for (const entry of parsed) {
      if (!_isPlainObject(entry)) { rejected += 1; continue; }
      const pair = known.get(Number(entry.pair));
      if (!pair) { rejected += 1; continue; } // an id this run never sent is not data about anything
      if (entry.same !== true) continue;
      same.push({ set: pair.set, a: pair.a.id, b: pair.b.id });
    }
  }
  return { same, rejected, failed, asked };
}

/** The stored proposals: ids only, never text. */
function proposalRecord(same, at) {
  return same.slice(0, MAX_PROPOSALS).map((entry) => ({ set: entry.set, a: entry.a, b: entry.b, at }));
}

/**
 * One run no longer writes the proposals key once at the end, so a later slice of the
 * same backlog must not clobber an earlier one: the newly found entries merge with the stored list,
 * deduplicated by identity (`set|a|b`, newest wins) and bounded by the existing `MAX_PROPOSALS`.
 * Ids only, never text.
 */
function mergeProposalList(prior, found) {
  const out = [];
  const seen = new Set();
  for (const entry of [...(Array.isArray(found) ? found : []), ...(Array.isArray(prior) ? prior : [])]) {
    if (!_isPlainObject(entry) || typeof entry.a !== 'string' || typeof entry.b !== 'string') continue;
    const identity = `${entry.set}|${entry.a}|${entry.b}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push({ set: entry.set, a: entry.a, b: entry.b, at: entry.at });
    if (out.length >= MAX_PROPOSALS) break;
  }
  return out;
}

/**
 * Apply recorded proposals. It exists, it is tested on a fixture, and the JOB NEVER
 * CALLS IT: a later step measures how often the proposals are right before any is applied.
 */
async function applyProposals(proposals, { db = null, apply = null } = {}) {
  const list = Array.isArray(proposals) ? proposals : [];
  const run = typeof apply === 'function' ? apply : null;
  const results = [];
  for (const entry of list) {
    if (!_isPlainObject(entry) || typeof entry.a !== 'string' || typeof entry.b !== 'string') continue;
    if (!run) { results.push({ a: entry.a, b: entry.b, ok: false, reason: 'no_effect' }); continue; }
    const outcome = await run(entry);
    results.push({
      a: entry.a,
      b: entry.b,
      ok: !(_isPlainObject(outcome) && outcome.ok === false),
      reason: _isPlainObject(outcome) && typeof outcome.reason === 'string' ? outcome.reason : null,
    });
  }
  return results;
}

// ── the model + kv seams ─────────────────────────────────────────────────────────────────────────
// item 5: the model layer already owns the per-call boundary (`llm/model-roles.js:206-230` —
// `timeoutMs` defaults to 60 s and feeds `AbortSignal.timeout`, with an optional caller `signal`), so
// the seam only FORWARDS the budget-derived timeout; no wrapper is built here.
function defaultComplete({ brainDb } = {}) {
  const seam = async (messages, { maxTokens, timeoutMs, signal } = {}) => {
    const { completeForRole } = require('../llm/model-roles');
    // The role resolver reads a brain MODULE, never this file's raw sqlite handle —
    // `brainDb` stays only for the caller's own SQL (the same fix as the four writing seams).
    const options = { brain, task: 'writing-profile', messages, maxTokens };
    const budgeted = Number(timeoutMs);
    if (Number.isFinite(budgeted) && budgeted > 0) options.timeoutMs = Math.trunc(budgeted);
    if (signal) options.signal = signal;
    const result = await completeForRole(options);
    seam.model = typeof result?.model === 'string' && result.model ? result.model : null;
    return result?.content || '';
  };
  seam.model = null;
  return seam;
}

function defaultKvStore() {
  return { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };
}

function _readKv(kv, key) {
  try {
    return kv.getKv(key);
  } catch {
    return null; // expected: a brain without kv_store (bootstrap) has no checkpoint yet
  }
}

function _readJsonKv(kv, key) {
  const raw = _readKv(kv, key);
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null; // expected: an unparsable checkpoint is no checkpoint, so the set is recomputed
  }
}

/**
 * AWAITED by every caller: the default store writes through `brainWrite` (loops/brain-write.js),
 * which is async and routes to the brain owner when this process does not hold the brain read-write;
 * a dropped promise would leave an unhandled rejection instead of the REPORT below.
 */
async function _writeKv(kv, key, value, log) {
  try {
    await kv.setKv(key, JSON.stringify(value));
  } catch (err) {
    // REPORT: a failed checkpoint write is logged and never fatal — the work already happened.
    if (log && typeof log.warn === 'function') {
      log.warn(`[note-maintenance] checkpoint write failed: ${err && err.message ? err.message : err}`);
    }
  }
}

// ── the job ───────────────────────────────────────────────────────────────────────────────────
// A note's revision IS its content (a file note's revision is its content hash; a canonical note's is
// the text of its `agent_memory.summary`), and `noteSets` hands over `{id, text, created, protected}`
// — the four fields named, no separate revision. So the fingerprint carries a DIGEST of each
// note's normalised text beside its id: ids alone would call a set unchanged whose note changed in
// place. A digest, never the text, so the checkpoint stays a count-like record.
function _textDigest(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/** A set's identity for the checkpoint: the ids it holds and the revision (content) each one carries. */
function setFingerprint(set) {
  const notes = Array.isArray(set && set.notes) ? set.notes : [];
  return `${set.key}#${notes.map((note) => `${note.id}:${_textDigest(_oneLine(note.text))}`).join(',')}`;
}

function _emptyFailed() {
  return { count: 0, codes: {} };
}

function _reasonCode(reason) {
  const raw = typeof reason === 'string' ? reason : '';
  const safe = raw.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
  return safe || 'refused';
}

/**
 * Candidate pairs from the knowledge similarity search, inside ONE set, newest first.
 * `deadlineMs`/`now` are the run's budget seam (item 1): no NEW near-neighbour search is started once
 * the budget is spent, and `limit` bounds the pairs this call returns.
 *
 * FOLLOW-UP 1 ITEM 1 — the walk can stop BEFORE the end of the notes it was given: the budget can be
 * spent mid-search, and `limit` can be reached. Its caller must not read a half-done walk as a
 * finished set — a set was checkpointed as done with most of its notes never searched and never to be
 * searched. The optional OUT-PARAMETER `stats` reports the walk: `{complete, searched, notes, capped}`
 * — `complete` is true only when every note of every given set was searched (the walk reached the
 * end), `searched` is how many notes' queries actually ran, `notes` is how many were given, `capped`
 * names the pair `limit` (rather than the deadline) as the reason. The RETURN VALUE is unchanged (the
 * pairs array), so every existing caller and test keeps working.
 *
 * FOLLOW-UP 4 — `limit` is checked BETWEEN notes, never inside a note's hit loop. A search that ran is
 * paid for either way, so cutting it short mid-way bought nothing and cost correctness: `searched`
 * counted a note whose hits were only half kept, and the caller's cursor then moved PAST it, so the
 * rest of that note's in-set hits were never offered again while the set's fingerprint held. Every
 * searched note therefore contributes ALL of its in-set hits (at most `NEAR_LIMIT` — one per hit), and
 * the walk stops before the NEXT note once the pairs already kept have reached `limit`. A call thus
 * returns at most `limit + NEAR_LIMIT - 1` pairs (the note before the stop left fewer than `limit`), and
 * `stats.searched` means what the caller's cursor needs it to mean: every counted note was fully
 * consumed. `stats.capped`/`stats.complete` are set when the walk stopped before that next note
 * BECAUSE the limit was reached. A caller may hand the result straight to `judgePairs`, which batches
 * whatever it is given — a call that overshoots one batch is judged in two calls; the deadline still
 * stops a new batch and `asked < pairs.length` still holds the cursor back.
 *
 * `newestFirst` (default true) is the historical walk order — it applies to `notes` ONLY when no
 * `walk` slice is given.
 *
 * MEMBERSHIP and WALK are two different things (follow-up 3). `notes` is the SET — every note a hit may
 * name and still be a pair of this set — while the optional per-set `walk` array is the notes this call
 * actually SEARCHES, in walk order. A caller that hands over a slice (the chunked run) must pass the
 * WHOLE set in `notes` and its slice in `walk`: with `notes` alone the membership map would hold only
 * the slice, and a hit on a note of the same set outside the slice would be silently dropped.
 * `stats.searched` and `stats.notes` count the WALKED notes only; `newestFirst` is ignored when `walk`
 * is given (the caller's slice is already in walk order).
 */
async function proposalPairs(sets, {
  db, rank = null, limit = MAX_PAIRS, deadlineMs = null, now = Date.now, stats = null, newestFirst = true,
} = {}) {
  const pairs = [];
  const list = Array.isArray(sets) ? sets : [];
  let searched = 0;
  let notes = 0;
  let complete = true;
  let capped = false;
  for (const set of list) {
    const setNotes = Array.isArray(set && set.notes) ? set.notes : [];
    const walk = Array.isArray(set && set.walk) ? set.walk : null;
    const ordered = walk || (newestFirst ? [...setNotes].reverse() : [...setNotes]);
    notes += ordered.length; // the notes WALKED, never the members given
    if (deadlineMs !== null && now() >= deadlineMs) { complete = false; break; } // item 1: never START a search past the budget
    const byId = new Map(setNotes.map((note) => [note.id, note]));
    let stopped = false;
    for (const note of ordered) {
      // follow-up 4: the limit is a BETWEEN-notes rule. Checking it here (and never inside the hit loop
      // below) is what lets `searched` count only notes that were fully consumed.
      if (pairs.length >= limit) { stopped = true; capped = true; break; }
      if (deadlineMs !== null && now() >= deadlineMs) { stopped = true; break; }
      let hits = [];
      try {
        hits = rank
          ? await rank({ query: note.text, limit: NEAR_LIMIT, status: 'active' })
          : await brain.searchKnowledge({ query: note.text, limit: NEAR_LIMIT, status: 'active' });
      } catch {
        // REPORT: a failed similarity read proposes nothing for this note; it never fails the run.
        hits = [];
      }
      searched += 1; // this note's query ran, whatever it returned
      // follow-up 4: NO cap check inside this loop — the query is paid for, so every in-set hit of a
      // searched note is kept (at most `NEAR_LIMIT` of them). The limit is checked before the NEXT note.
      for (const hit of hits) {
        const other = byId.get(String(hit.id));
        if (!other || other.id === note.id) continue;
        const [a, b] = note.id < other.id ? [note, other] : [other, note];
        pairs.push({ index: pairs.length + 1, set: set.key, a: { id: a.id, text: a.text }, b: { id: b.id, text: b.text } });
      }
    }
    if (stopped) { complete = false; break; }
  }
  if (_isPlainObject(stats)) {
    stats.complete = complete;
    stats.searched = searched;
    stats.notes = notes;
    stats.capped = capped;
  }
  return pairs;
}

/**
 * follow-up 3 — the identity of one pair, for "has this run already asked about it?".
 *
 * Order-insensitive by construction: `proposalPairs` sorts a pair's two notes by id (`:546`), so
 * `a`/`b` name the same pair whichever of its two notes the walk reached it from. The id, never a
 * note's text, is what is kept in the run state.
 */
function _pairIdentity(pair) {
  return `${pair.set}\u0000${pair.a.id}\u0000${pair.b.id}`;
}

/**
 * One run of the daily job.
 *
 * A RUN HAS A DEADLINE. `deps.budgetMs` (default `NOTE_MAINTENANCE_BUDGET_MS`, itself derived from the
 * descriptor's worker timeout by `noteMaintenanceBudgetMs`) bounds the run: no NEW set, no new
 * near-neighbour search, no new model batch and no new note of the deterministic scan is started once
 * it is spent, so the run always returns a record before the scheduler or the runtime db-process pool
 * kills it. Progress is DURABLE as it is made — in batches of `CHECKPOINT_FLUSH_UNITS` units, where a
 * unit is a finished set, one chunk advance inside a set (`NOTES_PER_CHUNK`) or one resumed slice of the
 * deterministic scan — and the proposals found so far are merged into the stored list, so a run killed
 * at any point loses at most the work in flight. A set whose pairs were NOT
 * judged is not checkpointed, and a set whose SEARCH did not reach the end of its notes is checkpointed
 * only as far as the walk got (`{fingerprint, notes_done}`), so the next run resumes it there and
 * offers the unjudged pairs again. The deterministic pass yields at a safe point too (follow-up 1 item
 * 3): a scan the deadline cut writes `{fingerprint, pass_done, notes_done}` and the next run picks the
 * scan up at `pass_done` — the set's content only changes when the pass is FINISHED, and every
 * supersede it applied is durable, so a resumed pass decides exactly what an uninterrupted one would.
 * The run record is always written and carries `complete`,
 * `sets_done`, `sets_remaining`, `notes_done`, `notes_remaining` and `budget_ms`.
 *
 * The model seam: an explicit `complete` function wins; `complete === false` (or
 * `deps.complete === false`) is the explicit "no model in this run" — the proposal step is skipped and
 * the record says why; otherwise the run uses `defaultComplete({ brainDb: handle })`. A MISSING
 * argument is not a decision to stay silent: the scheduled job is supposed to ask, so the default is
 * the real seam (memory/writing-rules.js:921 resolves its own the same way).
 *
 * @param {{db?:object, complete?:Function|false, nowIso?:string, log?:object, kvStore?:object, deps?:object}} args
 *   `deps.now` is the ONE clock seam (default `Date.now`) and `deps.budgetMs` the run budget.
 * @returns {Promise<object>} the record written under `note-maintenance:last_run`
 */
async function runNoteMaintenance({
  db = null, complete = null, nowIso = null, log = console, kvStore = null, deps = {},
} = {}) {
  const at = typeof nowIso === 'string' && nowIso ? nowIso : new Date().toISOString();
  if (!noteMaintenanceEnabled()) return { at, skipped: 'flag_off' };
  const handle = db || brain.getDb();
  const kv = kvStore || deps.kvStore || defaultKvStore();
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const budgetMs = Number.isFinite(Number(deps.budgetMs)) && Number(deps.budgetMs) > 0
    ? Math.trunc(Number(deps.budgetMs))
    : NOTE_MAINTENANCE_BUDGET_MS;
  const deadline = now() + budgetMs;

  const record = {
    at, sets: 0, notes: 0, superseded: { identical: 0, contained: 0 }, proposals: 0, rejected: 0,
    failed: _emptyFailed(), complete: true, sets_done: 0, sets_remaining: 0, notes_done: 0,
    notes_remaining: 0, budget_ms: budgetMs,
  };
  const sets = noteSets(handle, { limit: deps.limit });
  record.sets = sets.length;
  record.notes = sets.reduce((total, set) => total + set.notes.length, 0);

  const checkpoint = _readJsonKv(kv, CHECKPOINT_KEY) || {};
  const nextCheckpoint = {};
  const changed = [];
  for (const set of sets) {
    const fingerprint = setFingerprint(set);
    const entry = checkpoint[set.key];
    // An unchanged set is skipped with no model call and no write. Its entry is already in
    // the checkpoint, so it is carried into the next one unchanged (it is finished by definition).
    if (entry === fingerprint) { nextCheckpoint[set.key] = entry; continue; }
    // follow-up 1 item 2: a set that was only PARTLY walked has an object entry, `{fingerprint,
    // notes_done}`. It is carried into the next map AS IT IS, because this run may never reach that
    // set — dropping the entry would throw its cursor away and re-walk it from its first note. The run
    // that does reach it re-reads it and either resumes it (same fingerprint) or starts it again (a
    // different one).
    if (_isPlainObject(entry)) nextCheckpoint[set.key] = entry;
    changed.push(set);
  }

  // The stored proposals and the ones this run finds are ONE list, bounded by `MAX_PROPOSALS`: a later
  // slice of the backlog must not clobber an earlier one.
  const priorProposals = _readJsonKv(kv, PROPOSALS_KEY);
  const foundProposals = [];
  // follow-up 2: the run's mutable counters live in ONE object because the per-set body that moves
  // them is `_maintainOneSet` below — the loop used to keep them in its own scope. `dirty`/`units` and
  // `proposalsPending` are what `flush` reads (a write is due every `CHECKPOINT_FLUSH_UNITS` units of
  // durable progress, and the proposals key is written when the run found some); `pairsFound` is the
  // run's pair budget spent, kept across chunks and sets; `notesDone` is what THIS run got past and
  // `notesRemaining` what the CHANGED population still owes — a set this run never reached owes all of
  // its notes. Numbers only.
  const state = {
    pairsFound: 0,
    notesDone: 0,
    notesRemaining: changed.reduce((total, set) => total + (Array.isArray(set.notes) ? set.notes.length : 0), 0),
    dirty: false,
    units: 0,
    proposalsPending: false,
    // follow-up 3: the pair identities already emitted in THIS run. The walk is chunked and its
    // membership is the whole set, so one pair can be reached from both of its notes — from two
    // chunks, or twice inside one chunk. See `_maintainOneSet` for where it is used.
    seenPairs: new Set(),
  };
  const flush = async (force = false) => {
    if (!(force || state.units >= CHECKPOINT_FLUSH_UNITS)) return;
    if (state.dirty) {
      await _writeKv(kv, CHECKPOINT_KEY, nextCheckpoint, log);
      state.dirty = false;
      state.units = 0;
    }
    if (state.proposalsPending) {
      await _writeKv(kv, PROPOSALS_KEY, mergeProposalList(priorProposals, foundProposals), log);
      state.proposalsPending = false;
    }
  };

  // The run's pair budget: the `limit` of the one similarity walk, kept across chunks and sets. It is
  // a BETWEEN-notes limit (follow-up 4), so the run may pass `maxPairs` by up to `NEAR_LIMIT - 1` — the
  // tail of the last note's hits — and stops there; `MAX_PAIRS` bounds the walk, not the exact count.
  const maxPairs = Number.isFinite(Number(deps.maxPairs)) && Number(deps.maxPairs) > 0
    ? Math.trunc(Number(deps.maxPairs))
    : MAX_PAIRS;

  const seamSkipped = complete === false || deps.complete === false;
  const seam = seamSkipped ? null : (typeof complete === 'function'
    ? complete
    : (typeof deps.complete === 'function' ? deps.complete : defaultComplete({ brainDb: handle })));

  // follow-up 2: the per-set body lives in `_maintainOneSet` below. The order is `noteSets`' own —
  // by set key (memory/note-sets.js:61), a deterministic function of the data and not of the run — so
  // successive runs drain the backlog from the same end rather than revisiting the same head.
  for (const set of changed) {
    if (now() >= deadline) break; // item 1: no NEW set once the budget is spent
    const finished = await _maintainOneSet({
      set, checkpoint, nextCheckpoint, flush, state, foundProposals, deps, record, handle, seam,
      seamSkipped, at, maxPairs, deadline, now, log,
    });
    if (!finished) break; // the set is not checkpointed; the next run resumes it (see `_continue`)
  }
  await flush(true);

  record.proposals = Math.min(foundProposals.length, MAX_PROPOSALS);
  record.sets_remaining = changed.length - record.sets_done;
  record.complete = record.sets_remaining === 0;
  record.notes_done = Math.max(0, state.notesDone);
  record.notes_remaining = Math.max(0, state.notesRemaining);
  await _writeKv(kv, LAST_RUN_KEY, record, log);
  return record;
}

/**
 * follow-up 2 — the per-set body of one maintenance run, lifted out of `runNoteMaintenance` because
 * the inline loop had grown past the 200 own-line function budget (docs/contributing/function-size.md).
 * The behaviour is the loop's, unchanged: the same decisions, in the same order, reached with the run's
 * record, checkpoint map, flush schedule and counters handed in through `ctx` instead of closed over.
 *
 * It is deliberately ONE function (the pass phase and the walk phase are two halves of one per-set
 * decision, the walk's cursor depending on the pass having finished), and its own-line count fits
 * that budget.
 *
 * @param {object} ctx
 * @param {object} ctx.set the set to maintain, as `noteSets` returned it
 * @param {object} ctx.checkpoint the checkpoint as this run read it (read only here)
 * @param {object} ctx.nextCheckpoint the checkpoint this run is building (written here)
 * @param {Function} ctx.flush the run's checkpoint/proposals flusher; it reads `ctx.state`
 * @param {{pairsFound:number, notesDone:number, notesRemaining:number, dirty:boolean, units:number,
 *   proposalsPending:boolean, seenPairs:Set<string>}} ctx.state the run's mutable counters (see the
 *   comment at its definition in `runNoteMaintenance`); `seenPairs` is the pair identities already
 *   judged in this run (follow-up 3)
 * @param {Array<object>} ctx.foundProposals the run's findings so far, appended to here in the shape
 *   `mergeProposalList` expects (a proposal, never a note's text)
 * @param {object} ctx.deps the run's deps (the seams: `rank`, `batch`, `brainWrite`)
 * @param {object} ctx.record the run record; this function moves `superseded`, `failed`, `rejected`,
 *   `proposals_skipped` and `sets_done` on it
 * @param {object} ctx.handle the brain handle the deterministic pass reads through
 * @param {Function|null} ctx.seam the model seam, or null when the run deliberately skipped it
 * @param {boolean} ctx.seamSkipped whether the caller passed the explicit "no model" seam
 * @param {string} ctx.at the run's timestamp, written on each proposal it records
 * @param {number} ctx.maxPairs the run's pair budget, kept across chunks and sets
 * @param {number} ctx.deadline the run's deadline, read through `ctx.now`
 * @param {Function} ctx.now the run's clock seam
 * @param {object} ctx.log the logger
 * @returns {Promise<boolean>} true when the set is finished and its entry is written; false when the
 *   budget stopped it before the end of the set, which ends the run
 */
async function _maintainOneSet(ctx) {
  const {
    set, checkpoint, nextCheckpoint, flush, state, foundProposals, deps, record, handle, seam,
    seamSkipped, at, maxPairs, deadline, now, log,
  } = ctx;

  // The walk's order: the set's OWN note order, REVERSED — `noteSets` sorts a set oldest first, ties
  // by rowid (memory/note-sets.js:67-71), and `proposalPairs` walks newest first. The cursor is a
  // position in exactly that order, which is a function of the set (and of its fingerprint) alone: a
  // partial entry's cursor means the same position on a later run whenever the fingerprint still
  // matches, and a fingerprint that moved — a note added, edited, or superseded away by the pass —
  // starts the set again, because the notes around the old cursor are no longer the same ones.
  const setNotes = Array.isArray(set.notes) ? set.notes : [];
  const searchOrder = [...setNotes].reverse();
  const fingerprint = setFingerprint(set);
  const prior = checkpoint[set.key];
  const resumed = _isPlainObject(prior) && prior.fingerprint === fingerprint;
  const cursorStart = resumed
    ? Math.min(searchOrder.length, Math.max(0, Math.trunc(Number(prior.notes_done) || 0)))
    : 0;
  // follow-up 1 item 3: the deterministic pass's own cursor, a position in the pass's `standing`
  // order. An entry carrying `pass_done` was written by a pass the deadline cut; an entry carrying
  // only `{fingerprint, notes_done}` was written by the WALK, which only runs after the pass finished
  // on exactly this content — so the pass is skipped wholesale (`Infinity` clamps to the list end)
  // rather than re-scanned. A fingerprint that moved restarts both cursors.
  const passStart = !resumed ? 0
    : (Object.prototype.hasOwnProperty.call(prior, 'pass_done')
      ? Math.max(0, Math.trunc(Number(prior.pass_done) || 0))
      : Infinity);

  const outcome = await maintainNoteSet(set, {
    // The one effect: the guarded status write, through the write owner. A refusal (a throw, or
    // `{ok:false}`) is the pass's own business, counted ONCE, by its short code and never by its
    // text; the note keeps its own words and the run continues.
    apply: ({ id, survivor }) => maintenanceSupersede(id, survivor, { db: handle, brainWriteFn: deps.brainWrite }),
    deadlineMs: deadline,
    now,
    from: passStart,
  });
  for (const entry of outcome.applied) {
    if (entry.ok) continue;
    const code = _reasonCode(entry.reason);
    record.failed.count += 1;
    record.failed.codes[code] = (record.failed.codes[code] || 0) + 1;
    if (log && typeof log.warn === 'function') log.warn(`[note-maintenance] supersede refused: ${code}`);
  }
  record.superseded.identical += outcome.identical;
  record.superseded.contained += outcome.contained;

  // follow-up 1 item 3: the deterministic pass ran out of budget at its safe point. It is NOT a
  // failure and never a partial decision — what it decided it applied in full, and the rest is
  // simply not decided yet. The set's content is about to change (its supersedes), so the walk waits
  // for a run that finishes the pass; the entry records where the pass stopped so the next run
  // resumes there instead of re-scanning (and re-applying nothing) from the first note.
  if (!outcome.complete) {
    const passDone = passStart + outcome.decided;
    if (passDone > 0 || cursorStart > 0) {
      nextCheckpoint[set.key] = { fingerprint, pass_done: passDone, notes_done: cursorStart };
      state.dirty = true;
      state.units += 1;
      await flush();
    }
    state.notesDone += outcome.decided; // the notes whose decision this run finished
    state.notesRemaining -= outcome.decided;
    return false; // the budget is spent; nothing else in this run may start
  }

  // D: proposals are recorded, never applied. Only a changed set is asked about — and only in
  // chunks: search a chunk, judge its pairs, advance the cursor (follow-up 1 item 2).
  let walked = cursorStart;
  let finished = false;
  // The plain fingerprint entry is what a FINISHED set has always carried, so checkpoints written
  // before this change stay valid; an unfinished set carries `{fingerprint, notes_done}` instead, and
  // its cursor is a position in `searchOrder` — a count, never a note's text.
  const finishSet = () => {
    nextCheckpoint[set.key] = fingerprint;
    state.dirty = true;
    state.units += 1;
    record.sets_done += 1;
    finished = true;
  };
  if (seamSkipped) {
    // The explicit "no model in this run" seam: the deterministic result stands, the record says why
    // the proposals key was not touched, and the set is closed for the deterministic pass — its notes
    // are not searched, but the set will not be visited again while it is unchanged.
    record.proposals_skipped = 'no_model';
    walked = searchOrder.length;
    finishSet();
  }
  while (!finished) {
    if (walked >= searchOrder.length) { finishSet(); break; } // the walk reached the end of the set
    if (now() >= deadline) break; // item 1: no NEW chunk once the budget is spent
    if (state.pairsFound >= maxPairs) break; // the run's pair budget is spent; the set stays unfinished
    const chunk = searchOrder.slice(walked, walked + NOTES_PER_CHUNK);
    const stats = { complete: true, searched: 0, notes: 0, capped: false };
    const walkedPairs = await proposalPairs([{ key: set.key, kind: set.kind, notes: searchOrder, walk: chunk }], {
      db: handle,
      rank: deps.rank,
      // The chunk's pair cap: the smaller of the batch size and what is left of the run's pair budget.
      // follow-up 4: the cap is checked between notes, so the walk keeps the whole tail of the last
      // note's hits (up to `NEAR_LIMIT - 1` pairs past it) and `judgePairs` may make a second call.
      limit: Math.max(1, Math.min(PAIRS_PER_CHUNK, maxPairs - state.pairsFound)),
      deadlineMs: deadline,
      now,
      stats,
      // follow-up 3: MEMBERSHIP is the WHOLE set (`notes: searchOrder`) and the WALK is this chunk
      // (`walk: chunk`, already in walk order — newest first — so it is not reversed again). With only
      // the chunk as membership, every pair whose other note sits in a different chunk was silently
      // thrown away: the walk searched a slice but the set it compared against was the slice too.
    });
    // follow-up 3: a pair can now be reached from BOTH of its notes — from two different chunks, or
    // twice inside one chunk when the two notes name each other. Judge it ONCE per run: an identity
    // already emitted in this run is dropped here, before the model is asked, and `state.pairsFound`
    // counts only what is really asked. ACROSS runs a repeat is fine — the stored list is deduplicated
    // by `mergeProposalList`, and a pair this run never got to judge is offered again by design.
    const pairs = [];
    for (const pair of walkedPairs) {
      const identity = _pairIdentity(pair);
      if (state.seenPairs.has(identity)) continue;
      state.seenPairs.add(identity);
      pairs.push(pair);
    }
    const result = await judgePairs(pairs, {
      complete: seam, batch: deps.batch, log, deadlineMs: deadline, now,
    });
    record.rejected += result.rejected;
    state.pairsFound += pairs.length;
    let judged = true;
    if (result.failed.count > 0) {
      // A model failure never fails the run and never loses the deterministic result. It is
      // counted by its short code, the proposals key keeps its previous content, and the cursor does
      // not move — so the pairs nobody judged are asked about again on the next run.
      record.failed.count += result.failed.count;
      for (const [code, count] of Object.entries(result.failed.codes)) {
        record.failed.codes[code] = (record.failed.codes[code] || 0) + count;
      }
      judged = false;
    } else {
      // item 2: the pairs this pass JUDGED are recorded now, MERGED with what was already stored (the
      // old code wrote this run's list over the stored one, so a later slice clobbered an earlier one).
      // A pass that judged pairs but found none still writes the list — the run-record contract this
      // replaces left an (empty) proposals key behind, and an empty list can never lose a finding.
      state.proposalsPending = true;
      for (const entry of result.same) foundProposals.push({ set: entry.set, a: entry.a, b: entry.b, at });
    }
    // The budget stopped the run mid-chunk: the pairs never asked about must be offered again.
    if (result.asked < pairs.length) judged = false;
    if (!judged) break;
    // item 1: only the notes whose search REALLY ran may be counted as done — `stats.searched` is 0
    // when the budget stopped the search before its first note, and a search that stopped early must
    // never be read as a finished set.
    const advanced = Number(stats.searched) || 0;
    if (advanced <= 0) break;
    walked += advanced;
    if (walked >= searchOrder.length) finishSet();
    else {
      nextCheckpoint[set.key] = { fingerprint, notes_done: walked };
      state.dirty = true;
      state.units += 1;
    }
    await flush();
    // The search stopped inside the chunk (the deadline, or the pair limit): no budget for another.
    if (!stats.complete) break;
  }

  state.notesRemaining -= walked; // what this run got past (the cursor is absolute in this list)
  state.notesDone += walked - cursorStart;

  return finished; // false: the set is not checkpointed; the next run resumes it (see `_continue`)
}

/**
 * item 7 — the existing "run again sooner" signal in lib/scheduler.js:1633-1638: a run result carrying
 * `_continue` (with `_continueDelayMs`) sets `nextEligibleAt = lastFinishedAt + max(minRefireGapMs,
 * _continueDelayMs)`. A backlog drains in slices instead of waiting a day per slice.
 *
 * FOLLOW-UP 1 ITEM 2 — the run asks to come back when it made ANY durable progress, not only when it
 * finished a set: a run that advanced a cursor inside one big set has that progress in the checkpoint
 * (the next run resumes there), and it must not wait a day to use it. `sets_done > 0` covers the
 * finished-set case and `notes_done > 0` the advanced-cursor case, exactly the two fields the record
 * already carries. A run that advanced NOTHING (a persistently failing model, a spent budget before
 * any note was searched) still falls back to the daily interval rather than hot-looping.
 */
function noteMaintenanceContinue(record, continueDelayMs = CONTINUE_DELAY_MS) {
  if (!_isPlainObject(record)) return record;
  if (record.complete !== false) return record;
  if (!(Number(record.sets_done) > 0 || Number(record.notes_done) > 0)) return record;
  return { ...record, _continue: true, _continueDelayMs: continueDelayMs };
}

/** The job's own last run as a `lib/source-freshness.js` freshness entry (a job that stops is named). */
function noteMaintenanceFreshness(kvStore, { nowMs = Date.now() } = {}) {
  const entry = {
    source: NOTE_MAINTENANCE_JOB, memory_type: 'job_run', rows_sampled: 0,
    newest_at: null, threshold_ms: 2 * DAY_MS, age_ms: null, state: 'unknown',
  };
  const record = _readJsonKv(kvStore || defaultKvStore(), LAST_RUN_KEY);
  const at = record && typeof record.at === 'string' ? record.at : null;
  const stamp = at ? Date.parse(at) : NaN;
  if (at && Number.isFinite(stamp)) {
    entry.rows_sampled = 1;
    entry.newest_at = at;
    entry.age_ms = Math.max(0, Number(nowMs) - stamp);
    entry.state = entry.age_ms > entry.threshold_ms ? 'stale' : 'fresh';
  }
  return [entry];
}

/** The scheduler descriptor. Placement `home`: the same replication rule as file notes. */
function noteMaintenanceJobDescriptor({ runIfHome, log = console, deps = {} } = {}) {
  const run = deps.runNoteMaintenance || ((args) => require('./note-dedupe').runNoteMaintenance(args));
  // item 6: an EXPLICIT worker timeout (was absent, so lib/scheduler.js:406-407 handed the job the
  // 120 s default and the first run never finished). lib/scheduler.js:1705 passes it as the worker
  // request boundary, and the runtime db-process pool honours it (lib/runtime-process-pool.js:203).
  const requested = Number(deps.workerTimeoutMs);
  const workerTimeoutMs = Number.isFinite(requested) && requested > 0
    ? Math.trunc(requested)
    : NOTE_MAINTENANCE_WORKER_TIMEOUT_MS;
  return {
    name: NOTE_MAINTENANCE_JOB,
    placement: 'home',
    networkClass: 'llm',
    workerTimeoutMs,
    // item 6: production runs the WORKER body (lib/scheduler.js::_runJob sends a worker job to the pool
    // and bypasses `run`), which can otherwise not see the timeout it was given — lib/scheduler.js:1700
    // reads `workerTimeoutMs` into the pool request OPTIONS, not into the payload. Carrying it here (the
    // documented `workerPayload` hook) lets the worker body derive the SAME budget through the same
    // `noteMaintenanceBudgetMs`, so the two run paths cannot drift apart.
    workerPayload: { workerTimeoutMs },
    run: () => {
      const guard = typeof runIfHome === 'function' ? runIfHome : ((name, fn) => fn());
      return guard(NOTE_MAINTENANCE_JOB, async () => {
        const result = await run({ log, deps: { ...deps, budgetMs: noteMaintenanceBudgetMs(workerTimeoutMs) } });
        return noteMaintenanceContinue(result);
      });
    },
    intervalMs: DAY_MS,
    pool: 'llm_background',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: START_DELAY_MS,
    onError: (err) => log.error('[note-maintenance] Error:', err.message),
  };
}

module.exports = {
  NOTE_MAINTENANCE_JOB,
  LAST_RUN_KEY,
  PROPOSALS_KEY,
  CHECKPOINT_KEY,
  START_DELAY_MS,
  MAX_PROPOSALS,
  MAX_PAIRS,
  NOTE_MAINTENANCE_WORKER_TIMEOUT_MS,
  NOTE_MAINTENANCE_BUDGET_MARGIN_MS,
  NOTE_MAINTENANCE_BUDGET_MS,
  CHECKPOINT_FLUSH_UNITS,
  NOTES_PER_CHUNK,
  PAIRS_PER_CHUNK,
  NEAR_LIMIT,
  CONTINUE_DELAY_MS,
  SENTENCE_SPLIT_RE,
  noteMaintenanceEnabled,
  noteSets,
  maintenanceSupersede,
  setKeyOf,
  maintainNoteSet,
  proposalMessages,
  judgePairs,
  proposalRecord,
  mergeProposalList,
  proposalPairs,
  applyProposals,
  setFingerprint,
  noteMaintenanceBudgetMs,
  runNoteMaintenance,
  noteMaintenanceContinue,
  noteMaintenanceFreshness,
  noteMaintenanceJobDescriptor,
  defaultComplete,
  defaultKvStore,
};

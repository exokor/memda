'use strict';

// Source freshness:
// a data source whose producer stopped arriving becomes a visible WORLD-STATE NOTE, so a silent
// ingestion stop (email/calendar/drive arrival ceasing) is
// reported instead of waiting for a human to notice.
//
// WHY A NOTE, NOT ANOTHER ALERT. The alert path (lib/source-freshness.js `reportStaleSources`) covers
// only the fixed `OWNER_SENT_SOURCES` (slack/email/imessage SENT rows) and raises a service alert; a
// service alert is a queue entry a reader must open. The note asks for the OTHER shape: one
// `memda_fact`-style world-state note per source, in the same store `memda_fact` writes
// (brain/running-facts.js), so "this source has not ingested since <date>" is part of the world state a
// session already reads — not a second alert channel.
//
// GENERIC, DATA-DRIVEN, NO HAND-WRITTEN SOURCE LIST: a job
// declares NO `source`/`memory_type` it writes — the `jobs` table (brain/migrations.js:2769-2795) has
// no such column, its `config_json` seed is `'{}'` (brain/migrations.js:270), and no bundled SKILL.md
// declares one (`skills/_bundled/*/SKILL.md` frontmatter carries name/execution/trigger/requires/
// config/tags/permissions only; gws-workspace names its sources in PROSE, skills/_bundled/gws-workspace/
// SKILL.md:73-75, not in a parseable field). So the source set is derived from the brain itself: every
// `(source, memory_type)` pair with at least `MIN_ROWS` rows in `memories` (lib/source-freshness.js
// MIN_ROWS) that was LIVE within `LIVE_LOOKBACK_MS`. A producer job is named only when a caller
// DECLARES one (`producerFor`); with today's data nothing is declared, so the note simply carries the
// source and the date.
//
// PURE APART FROM WHAT THE CALLER HANDS IN. The freshness reading is lib/source-freshness.js's own
// `sourceFreshness` (its learned threshold, its `unknown` gate); this module adds ONLY the
// "older than 3 days" rule and the note text, and it never opens a db or a store of its own — the brain
// handle and the writer come from the caller (the daily `voice-freshness` job passes both).

const {
  DAY_MS, MIN_ROWS, sourceFreshness, parseStamp, timeColumnOf,
} = require('../lib/source-freshness');
const envFlags = require('../lib/env-flags');

// "Past 3 days stale, it writes a memda_fact-style world-state note". A named constant so the
// rule this file implements is a named constant, not a literal buried in a comparison.
const STALE_NOTE_MS = 3 * DAY_MS;

// Only LIVE sources are considered -- a `(source, memory_type)` pair that received at
// least one row within this window. A producer that STOPPED is caught (it was live, then went quiet); a
// one-off import or backfill (every row older than the window) is NOT reported as "not ingested", because
// it was never a recurring feed. Leaving this window never RETIRES a note (see `runSourceFreshnessNotes`:
// a source absent from the set is simply not touched, so its note stands until the source is fresh).
const LIVE_LOOKBACK_MS = 30 * DAY_MS;

// The column "arrival" means for this pass: when the row ENTERED the brain (`memories.ingested_at`,
// brain/schema.js:38), NOT the row's own message/event time. It measures the newest ingested_at,
// precisely so a calendar row carrying a future event time cannot look eternally fresh and an old
// one-off import cannot look eternally stale. The whitelist lives in lib/source-freshness.js.
const INGEST_COLUMN = 'ingested_at';

// The running-facts subject kind this module registers (`registerFactSubject`): one `source`
// subject per data source, one `ingestion` aspect. The whole vocabulary is DATA — a source name
// resolves to itself, so no per-source code and no per-source list lives here.
const SOURCE_KIND = 'source';
const INGESTION_ASPECT = 'ingestion';
// The note is a system observation, not the owner's words, so it is `reported` (running-facts.js:45
// FACT_ORIGINS) and stability comes from the store's own one-active-row-per-key rule.
const NOTE_CALLER = 'source-freshness-notes';
// running-facts.js GUIDANCE_MAX (brain/running-facts.js:55): the note crosses as `guidance`, so it is
// bounded here rather than left to a refusal.
const TEXT_MAX = 200;

function _str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The fact subject id for one note: the `(source, memory_type)` PAIR, so the two memory types of one
 * source never share a key. running-facts.js keys a fact on the RESOLVED subject id (`factKey`,
 * :225), so `{name:'email'}` would make `email/email_sent` and `email/email_received` write and resolve
 * the SAME fact — each run resolving what the other just wrote. The pair makes them two subjects
 * (`email/email_sent`, `email/email_received`), one note each.
 */
function noteKey(source, memory_type) {
  const s = _str(source);
  const t = _str(memory_type);
  return t ? `${s}/${t}` : s;
}

/** The new behaviour ships ON and is killed by `MEMDA_SOURCE_FRESHNESS_NOTES=0`. */
function sourceNotesEnabled() {
  return envFlags.boolFlag('MEMDA_SOURCE_FRESHNESS_NOTES', true);
}

/**
 * The stale rule: note-worthy only when the EXISTING reader already says `stale` (age past its
 * learned threshold, ≥ `MIN_ROWS` rows) AND the newest row is older than `STALE_NOTE_MS`. `unknown`
 * (too little history) and `fresh` never write a note; neither does a stale-but-recent source whose
 * threshold is wide because its own cadence is wide.
 */
function isNoteWorthy(entry) {
  return !!entry
    && entry.state === 'stale'
    && Number.isFinite(entry.age_ms)
    && entry.age_ms > STALE_NOTE_MS;
}

/**
 * The one world-state sentence: `<source> not ingested since <YYYY-MM-DD>: <job> <reason>`.
 * The job and the reason are omitted when the caller declared neither, so the note is never padded with
 * an invented producer. No message text, no ids, no personal data — a source name, a date and a job.
 */
function noteText({ source, newest_at, job, reason } = {}) {
  const date = _str(newest_at).slice(0, 10); // ISO `YYYY-MM-DD`
  const tail = [_str(job), _str(reason)].filter(Boolean).join(' ');
  return tail
    ? `${_str(source)} not ingested since ${date}: ${tail}`
    : `${_str(source)} not ingested since ${date}`;
}

/**
 * The data-derived source set: every `(source, memory_type)` pair with at least `MIN_ROWS`
 * rows in `memories` that received at least one row within `LIVE_LOOKBACK_MS`. This is the ONLY
 * source vocabulary — never a hand-written list — so it is correct for every user. A db without a
 * `memories` table (or no handle at all) is an empty set, never a throw: the daily job is on a path
 * that must not fail.
 *
 * `column`/`lookbackMs` default to the production pair (`ingested_at`, 30 days); `nowMs` is the instant
 * the window is measured against, so a test can pin the clock.
 */
function dataDerivedSources(db, { nowMs = Date.now(), column = INGEST_COLUMN, lookbackMs = LIVE_LOOKBACK_MS } = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const col = timeColumnOf(column);
  let rows;
  try {
    rows = db.prepare(
      `SELECT source, memory_type, COUNT(*) AS n, MAX(${col}) AS newest
         FROM memories
        GROUP BY source, memory_type
       HAVING n >= ?`,
    ).all(MIN_ROWS);
  } catch {
    // REPORT: an unreadable memories table yields no sources; the caller reports nothing rather than
    // inventing a source it cannot measure.
    return [];
  }
  const floor = nowMs - lookbackMs;
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && _str(row.source) && _str(row.memory_type))
    // Only a pair that was live inside the window. An import whose newest row predates it is not a
    // feed that "stopped" -- it is a source this brain never had on a cadence.
    .filter((row) => {
      const newest = parseStamp(row.newest);
      return Number.isFinite(newest) && newest >= floor;
    })
    .map((row) => ({ source: _str(row.source), memory_type: _str(row.memory_type) }));
}

// ── the running-facts writer ("the internal writer memda_fact uses") ──────────────────────────────
// `memda_fact` writes through brain/running-facts.js `setFact` (memory/fact-tool.js:93 `setAction` ->
// brain/running-facts.js:429 `setFact`), and `resolve` through `resolveFact` (:650). Those calls need a
// REGISTERED subject kind, so this module registers its own `source`/`ingestion` kind ONCE, lazily, the
// first time the writer is used — never at require time, so a process that merely requires this file
// adds no kind to the shared registry.
//
// THE STORE IS INJECTED, never required here. This module is reached from memory/writing-pairs.js, which
// is inside the largest import cycle the test-reach ratchet counts; a `require('../brain/running-facts')`
// HERE would put this file on that cycle and grow `largestCycle` past its ceiling. The caller already
// reaches the store, so it passes it in (`runSourceFreshnessNotes({ facts })`) — the edge is the
// caller's, one it already has, never a new one through this file.
let _kindReady = false;
function _ensureSourceKind(facts) {
  if (_kindReady) return;
  if (!facts.getFactSubject(SOURCE_KIND)) {
    facts.registerFactSubject({
      kind: SOURCE_KIND,
      // A source name resolves to itself (an id is a source string); no per-source code.
      resolve: (name) => (_str(name) ? { id: _str(name), display: _str(name), aliases: [] } : null),
      names: async () => [],
      touch: async () => [],
      aspects: {
        // `current` = ingesting; `stale` = the note this module writes. No blockingStates: a quiet
        // data source is a world-state fact, not a machine-down that blocks the owner's work.
        ingestion: { states: ['current', 'stale', 'unknown'], blockingStates: [], delivery: 'focus' },
      },
    });
  }
  _kindReady = true;
}

/**
 * The production writer: one note per `(source, memory_type)` through the same store `memda_fact` uses.
 * The store's own key rule (`fact:source:<source>:ingestion`, running-facts.js:225 `factKey`) makes a
 * second run while still stale a NO-OP — one note, never a stack — and `resolveFact`
 * retires the note when the source is fresh again, so the note follows the world state in both
 * directions.
 *
 * @param {object} opts
 * @param {object} opts.facts the running-facts store (brain/running-facts); INJECTED by the caller
 * @param {number} [opts.nowMs] the store's `now` (defaults to the real clock at write time)
 * @param {string} [opts.callerSessionId] the store's caller id; a daemon has no session,
 *   so a fixed job name is used and never an owner session's id.
 */
function defaultWriter({ facts, nowMs = undefined, callerSessionId = NOTE_CALLER } = {}) {
  if (!facts || typeof facts.setFact !== 'function') {
    throw new TypeError('defaultWriter: `facts` (the brain/running-facts store) must be injected');
  }
  const now = () => (Number.isFinite(nowMs) ? nowMs : Date.now());
  return {
    /** Add or refresh the note for one `(source, memory_type)` pair. Returns the store result, narrowed. */
    async write({ source, memory_type, text } = {}) {
      _ensureSourceKind(facts);
      const result = await facts.setFact({ callerSessionId, now: now() }, {
        subject: { kind: SOURCE_KIND, name: noteKey(source, memory_type) },
        aspect: INGESTION_ASPECT,
        state: 'stale',
        origin: 'reported',
        // `reported` requires non-empty evidence (running-facts.js:454). The note itself is the
        // evidence — a source name, a date and a job, never message text or an id.
        evidence: [{ detail: _str(text) }],
        guidance: _str(text).slice(0, TEXT_MAX),
      });
      return {
        ok: !!(result && result.ok === true),
        id: (result && result.id) || null,
        noop: !!(result && result.noop === true),
        code: (result && result.code) || null,
      };
    },
    /** Retire the note for one pair (the source is fresh again). Absent note is not an error. */
    async resolve({ source, memory_type } = {}) {
      _ensureSourceKind(facts);
      const result = await facts.resolveFact({ callerSessionId, now: now() }, {
        subject: { kind: SOURCE_KIND, name: noteKey(source, memory_type) },
        aspect: INGESTION_ASPECT,
        reason: 'source fresh again',
      });
      return {
        resolved: !!(result && result.ok === true),
        code: (result && result.code) || null,
      };
    },
  };
}

/**
 * The daily pass. For every source in `sources` (or the data-derived set):
 *   * a DECLARED producer that is disabled suppresses the source entirely;
 *   * a note-worthy source (`isNoteWorthy`) writes ONE note through the injected writer;
 *   * any other source asks the writer to resolve — a no-op when no note exists, and the resolution
 *     when the source has come back.
 *
 * Only sources IN the set are touched, so a source that drops out of the live window is left alone:
 * its note is NOT resolved by absence, only by the source being fresh again.
 *
 * Nothing here throws for a data fault: an unreadable source is `unknown` (lib/source-freshness.js),
 * which is never note-worthy. A writer fault is the caller's to catch (the job already has `onError`).
 *
 * @param {object} opts
 * @param {object} opts.db the brain handle (`memories` + the caller's own freshness reads)
 * @param {number} [opts.nowMs] the fixed instant the ages are measured against
 * @param {Array<{source:string,memory_type:string}>} [opts.sources] an explicit set (test seam); the
 *   data-derived set is used when omitted
 * @param {Function} [opts.producerFor] `(source, memory_type) -> {name, enabled, reason}|null`, the
 *   declared producer-job mapping (none exists in data, so production passes nothing)
 * @param {object} [opts.writer] the fact writer (`{write, resolve}`), defaulting to `defaultWriter`
 * @param {object} [opts.facts] the running-facts store (brain/running-facts); with no `writer`, this
 *   builds the default writer. Injected by the caller so this module carries no edge into the brain
 *   layer's own import cycle (see the writer section above).
 * @param {object} [opts.log] the run's log (the job passes its own)
 * @returns {Promise<{noted:Array, resolved:Array, skipped?:string}>}
 */
async function runSourceFreshnessNotes({
  db, nowMs = Date.now(), sources, producerFor, writer, facts, log = console,
} = {}) {
  if (!sourceNotesEnabled()) return { skipped: 'flag_off', noted: [], resolved: [] };
  // The data-derived set already excludes anything outside the live window; an EXPLICIT `sources`
  // list is the caller's own set (the job passes nothing, tests pass one), so it is used as given.
  const list = Array.isArray(sources) ? sources : dataDerivedSources(db, { nowMs });
  const write = writer || (facts ? defaultWriter({ facts, nowMs }) : null);
  // HANDLE: no writer and no store -> there is nothing to write through; the pass reports why rather
  // than throwing on a path (the daily job) that must keep producing its own freshness alert.
  if (!write) return { skipped: 'no_writer', noted: [], resolved: [] };
  const noted = [];
  const resolved = [];
  for (const entry of list) {
    const source = _str(entry && entry.source);
    const memory_type = _str(entry && entry.memory_type);
    if (!source || !memory_type) continue;
    const producer = typeof producerFor === 'function' ? producerFor(source, memory_type) : null;
    // A declared-but-disabled producer never notes — the source is expected to be quiet.
    if (producer && producer.enabled === false) continue;
    // Staleness is measured on ARRIVAL (`ingested_at`), never the row's own message time.
    const freshness = sourceFreshness(db, { source, memory_type, column: INGEST_COLUMN }, nowMs);
    if (isNoteWorthy(freshness)) {
      const text = noteText({
        source,
        newest_at: freshness.newest_at,
        job: producer && producer.name,
        reason: producer && producer.reason,
      });
      const result = await write.write({ source, memory_type, newest_at: freshness.newest_at, text });
      noted.push({
        source, memory_type, newest_at: freshness.newest_at, text,
        job: producer && producer.name ? _str(producer.name) : null,
        ok: !!(result && result.ok), noop: !!(result && result.noop),
      });
    } else {
      const result = await write.resolve({ source, memory_type });
      if (result && result.resolved) resolved.push({ source, memory_type });
    }
  }
  if (noted.length) {
    // REPORT (one line, the job's own log): the world-state notes this run wrote, so the daily run is
    // visible in the daemon log even before a session reads the world state.
    log.log(`[memda] Source freshness notes: ${noted.map((n) => n.text).join('; ')}`);
  }
  return { noted, resolved };
}

module.exports = {
  STALE_NOTE_MS,
  LIVE_LOOKBACK_MS,
  INGEST_COLUMN,
  SOURCE_KIND,
  INGESTION_ASPECT,
  sourceNotesEnabled,
  isNoteWorthy,
  noteText,
  noteKey,
  dataDerivedSources,
  defaultWriter,
  runSourceFreshnessNotes,
  _resetSourceKindForTest: () => { _kindReady = false; },
};

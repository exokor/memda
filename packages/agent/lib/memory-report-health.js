'use strict';

// The two
// sections the memory-usage report gains — `store_health` (brain, read-only) and `injection_cost`
// (CTM, read over HTTP). They live in this SIBLING module rather than in bin/memory-usage-report.js so
// that file stays far below the 1,500-line cap; the report only registers, calls and prints
// them.
//
// READ-ONLY. Nothing here writes any database: `storeHealthSection` is handed a handle the report
// already opened `{readonly:true}` and issues plain SELECTs through it, and `readInjectionCost` only
// GETs a loopback CTM route. A missing table degrades ONE metric to `null` (rendered 'not recorded'),
// never to 0, and a missing `knowledge` table degrades the whole section to `{unavailable}`. A CTM that
// cannot be reached is `{unavailable: <reason>}` — never zeros.
//
// `store_health` reuses the exposure section's OWN definitions of "eligible" and "never returned" —
// the report passes `eligibleNotes` / `pctOf` / `tableExists` in through `deps`, so this module cannot
// drift from the numbers the `exposure` section already prints.

const { OWNER_SENT_SOURCES } = require('./source-freshness');
// The four `knowledge` reads below live in the storage layer (brain/) and are injected with this
// module's own handle — tests/knowledge-read-bounds.test.js keeps raw `knowledge` SQL out of lib/.
const createMemoryReportReads = require('@memda/shared/memory-report-reads');

const NOT_RECORDED = 'not recorded';
const DAY_MS = 86400000;
// The clients that have a turn reader — the SAME set CTM's turn reader declares
// (packages/ctm/lib/memory-injection-turn.js `READABLE_CLIENTS`) and memory-judge.js
// re-declares. A row whose client is not in this set can never be joined to a turn.
const READABLE_CLIENTS = Object.freeze(['claude', 'codex']);

// The recall corpus `store_health` is about — exactly the two extraction methods `exposure` counts, so
// its "eligible / never returned" figures and the report's coverage figure are the same corpus.
const RECALL_EXTRACTION_METHODS = Object.freeze(['agent-memory', 'memory-file']);
// The staleness thresholds, in days.
const STALENESS_BUCKETS = Object.freeze([
  Object.freeze({ key: 'lt_7d', maxDays: 7 }),
  Object.freeze({ key: 'd7_30', maxDays: 30 }),
  Object.freeze({ key: 'd30_90', maxDays: 90 }),
  Object.freeze({ key: 'gt_90d', maxDays: Infinity }),
]);
// The walk over `superseded_by` links is capped so a corrupt/looping store can never spin the report.
const SUPERSEDE_CHAIN_CAP = 1000;

// The untrusted ingest sources: a note whose ONLY evidence came from one of
// these, and which is not one of the OWNER's own sent items (source-freshness.js:23-27).
const UNTRUSTED_SOURCES = Object.freeze(['slack', 'email', 'imessage']);

// --- CTM injection ledger (`memory_injections`) -------------------
const INJECTIONS_PATH = '/api/agent-memory/injections';
const INJECTIONS_PAGE_LIMIT = 200;
const INJECTIONS_MAX_PAGES = 50;
const UNCONFIRMED_AFTER_MS = 10 * 60 * 1000; // a row still 'selected' after this long never confirmed
const TOKEN_CHARS = 4; // the report's own rough ratio: one token ≈ four characters
// One short read of a LOCAL service, matching the report's replication read (bin/memory-usage-report.js).
const CTM_READ_TIMEOUT_MS = 1500;

// --- shared helpers ---------------------------------------------------------------------------

/**
 * Nearest-rank percentile over `values` (unsorted ok). `sorted[ceil(p/100 * n) - 1]`. An EMPTY set is
 * `null` — never 0, which would be a false reading of "the value was zero".
 */
function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

/** A `{p50, p95}` pair, or `{p50:null, p95:null}` for an empty set. */
function percentiles(values) {
  return { p50: percentile(values, 50), p95: percentile(values, 95) };
}

/**
 * Parse a stored timestamp to epoch ms, treating a separator-only stamp as UTC. The brain stores
 * `last_confirmed` in SQLite's `YYYY-MM-DD HH:MM:SS` form (no zone), and `datetime('now')` is UTC, so
 * a value with no explicit zone is read as UTC rather than as the host's local time. Unparsable → NaN
 * (the caller decides; a bucket never silently swallows one).
 */
function parseStampUtc(value) {
  if (typeof value !== 'string' || value === '') return NaN;
  const normalised = value.includes('T') ? value : value.replace(' ', 'T');
  const zoned = /[zZ]$|[+-]\d\d:?\d\d$/.test(normalised) ? normalised : `${normalised}Z`;
  return Date.parse(zoned);
}

/** The staleness bucket key for `ageMs` (<7 d, 7–30, 30–90, >90). */
function stalenessBucketKey(ageMs) {
  for (const bucket of STALENESS_BUCKETS) {
    if (ageMs < bucket.maxDays * DAY_MS) return bucket.key;
  }
  return STALENESS_BUCKETS[STALENESS_BUCKETS.length - 1].key;
}

function parseJsonIdArray(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id) => id !== null && id !== undefined).map(String) : [];
  } catch {
    // expected: a row whose source_memory_ids was truncated by an operator edit resolves to no ids,
    // which the caller treats as "not counted" rather than as an untrusted row
    return [];
  }
}

// --- store_health -----------------------------------------------------------------------------

/**
 * `store_health`: the brain-side health of the recall store in one object.
 *
 * `deps` carries the report's OWN helpers so nothing here re-derives them:
 *   tableExists(db, name) -> boolean
 *   eligibleNotes(db, since) -> {active, never_returned, never_returned_pct} | {unavailable}
 *   pctOf(part, whole) -> number (one-decimal percentage)
 *   nowMs -> the report's generated-at epoch ms (staleness ages are measured against it)
 *
 * A missing `knowledge` table degrades the section to `{unavailable: 'table_missing'}`. A missing
 * OPTIONAL table (`memory_note_exposure`, `pending_questions`, `memories`) degrades only its own metric
 * to `null`.
 */
function storeHealthSection(db, since, deps = {}) {
  const { tableExists, eligibleNotes, pctOf, nowMs = Date.now() } = deps;
  if (!tableExists(db, 'knowledge')) return { unavailable: 'table_missing' };

  const eligible = eligibleNotes(db, since);
  if (eligible && eligible.unavailable) return { unavailable: eligible.unavailable };

  const reads = createMemoryReportReads({ getDb: () => db });

  // Concentration, on the exposure ledger's own `returned` counter (memory_note_exposure,
  // brain/mcp-usage-schema.js:78-83). The report's existing `exposure.top.share_pct` is the same query;
  // this is the section-level convenience copy the store-health block reads. A brain that has never
  // recorded an exposure says 'not recorded', never 0.
  let top10Share = null;
  if (tableExists(db, 'memory_note_exposure')) {
    const total = db.prepare('SELECT COALESCE(SUM(returned), 0) AS n FROM memory_note_exposure WHERE day >= ?').get(since);
    const top = db.prepare(`
      SELECT COALESCE(SUM(returned), 0) AS n
        FROM (SELECT COALESCE(SUM(returned), 0) AS returned
                FROM memory_note_exposure
               WHERE day >= ?
               GROUP BY note_id
               ORDER BY returned DESC, note_id ASC
               LIMIT 10)
    `).get(since);
    top10Share = pctOf(Number(top && top.n) || 0, Number(total && total.n) || 0);
  }

  // Staleness of the ACTIVE eligible notes by the age of `last_confirmed` — the column the knowledge
  // schema carries (brain/schema.js:61, `last_confirmed TEXT NOT NULL`), so no updated/created fallback
  // is needed and none is used.
  const buckets = { lt_7d: 0, d7_30: 0, d30_90: 0, gt_90d: 0 };
  let unparsable = 0;
  const activeRows = reads.activeRecallLastConfirmed();
  for (const row of activeRows) {
    const ms = parseStampUtc(row.last_confirmed);
    if (!Number.isFinite(ms)) {
      unparsable += 1; // not silently bucketed: surfaced as its own count
      continue;
    }
    buckets[stalenessBucketKey(nowMs - ms)] += 1;
  }

  // Supersession share = superseded ÷ (active + superseded), on the same recall corpus as `eligible` so
  // the two reads describe one store. The `superseded_by` self-reference is brain/schema.js:63.
  const statusRows = reads.recallStatusCounts();
  let active = 0;
  let superseded = 0;
  for (const row of statusRows) {
    if (row.status === 'active') active += Number(row.n) || 0;
    else if (row.status === 'superseded') superseded += Number(row.n) || 0;
  }

  return {
    source: 'brain',
    since,
    eligible: Number(eligible.active) || 0,
    never_returned: Number(eligible.never_returned) || 0,
    never_returned_pct: Number(eligible.never_returned_pct) || 0,
    top10_share: top10Share,
    staleness: { column: 'last_confirmed', ...buckets, unparsable },
    counts: { active, superseded },
    superseded_share: pctOf(superseded, active + superseded),
    max_supersede_chain: maxSupersedeChain(db),
    open_contradictions: openContradictions(db, tableExists),
    untrusted_only: untrustedOnlyCount(db, tableExists, since),
  };
}

/**
 * The longest `superseded_by` walk in the store, in nodes: a row with no successor is a chain of 1;
 * A→B→C is 3. A cycle is cut by the seen-set and the whole walk is capped at SUPERSEDE_CHAIN_CAP steps,
 * so a corrupt store can never spin the report.
 */
function maxSupersedeChain(db) {
  const rows = createMemoryReportReads({ getDb: () => db }).recallSupersedeLinks();
  const next = new Map();
  for (const row of rows) {
    next.set(String(row.id), row.superseded_by === null || row.superseded_by === undefined ? null : String(row.superseded_by));
  }
  let max = 0;
  for (const start of next.keys()) {
    const seen = new Set();
    let current = start;
    let length = 0;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      length += 1;
      if (length >= SUPERSEDE_CHAIN_CAP) break;
      const successor = next.get(current);
      current = successor === undefined ? null : successor;
    }
    if (length > max) max = length;
  }
  return max;
}

/** Open contradiction questions (brain/schema.js:148-159: `question_type`, `status`). Missing table → null. */
function openContradictions(db, tableExists) {
  if (!tableExists(db, 'pending_questions')) return null;
  const row = db.prepare(`
    SELECT COUNT(*) AS n FROM pending_questions
     WHERE question_type = 'contradiction' AND status = 'pending'
  `).get();
  return Number(row && row.n) || 0;
}

/**
 * Knowledge rows confirmed inside the window whose EVERY `source_memory_ids` entry resolves to a
 * `memories` row from an untrusted source (slack/email/imessage) that is NOT one of the owner's own sent
 * items. A row with no source ids, or with an id that does not resolve, is NOT counted — "evidence we
 * cannot see" is not "untrusted evidence". Missing `memories` table → null.
 */
function untrustedOnlyCount(db, tableExists, since) {
  if (!tableExists(db, 'memories')) return null;
  const ownerSent = new Set(OWNER_SENT_SOURCES.map((entry) => `${entry.source}\u0000${entry.memory_type}`));
  const untrusted = new Set(UNTRUSTED_SOURCES);
  const rows = createMemoryReportReads({ getDb: () => db }).confirmedRecallSourceMemoryIds(since);
  const lookup = db.prepare('SELECT source, memory_type FROM memories WHERE id = ?');
  let count = 0;
  for (const row of rows) {
    const ids = parseJsonIdArray(row.source_memory_ids);
    if (ids.length === 0) continue; // no provenance at all: not an "untrusted-only" claim
    let everyUntrusted = true;
    for (const id of ids) {
      const memory = lookup.get(id);
      if (!memory) {
        everyUntrusted = false; // an unresolvable id is not evidence we can call untrusted
        break;
      }
      if (!untrusted.has(String(memory.source))
        || ownerSent.has(`${memory.source}\u0000${memory.memory_type}`)) {
        everyUntrusted = false;
        break;
      }
    }
    if (everyUntrusted) count += 1;
  }
  return count;
}

// --- injection_cost ---------------------------------------------------------------------------

/**
 * `injection_cost`: one short CTM read of the injection ledger, paged to the end (or 50
 * pages, whichever comes first). Never throws: an unreachable/non-2xx/undecodable CTM is
 * `{unavailable: <reason>}` with a fixed reason (`missing`, `unsupported`, `unreachable`, `http_error`,
 * `bad_body`), never zeros.
 *
 * `fetchImpl` is injectable so a test drives it with its own server (or none at all); `sinceMs` is the
 * window start in epoch ms and `nowMs` is "report time" for the unconfirmed test.
 */
async function readInjectionCost({
  baseUrl = null, fetchImpl = null, sinceMs = 0, nowMs = Date.now(), timeoutMs = CTM_READ_TIMEOUT_MS,
} = {}) {
  const base = typeof baseUrl === 'string' && baseUrl ? baseUrl.replace(/\/+$/, '') : null;
  if (!base) return { unavailable: 'missing' };
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { unavailable: 'unsupported' };

  const rows = [];
  let cursor = null;
  let pages = 0;
  let truncated = false;
  for (let page = 0; page < INJECTIONS_MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ since_ms: String(sinceMs), limit: String(INJECTIONS_PAGE_LIMIT) });
    if (cursor) params.set('cursor', cursor);
    const signal = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || CTM_READ_TIMEOUT_MS));
    let response;
    try {
      response = await doFetch(`${base}${INJECTIONS_PATH}?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal,
      });
    } catch {
      // expected: CTM unreachable / timed out — the section is unavailable, never a silent zero
      return { unavailable: 'unreachable' };
    }
    const status = response && typeof response.status === 'number' ? response.status : null;
    if (status !== 200) return { unavailable: 'http_error' };
    let parsed = null;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { unavailable: 'bad_body' }; // expected: a non-JSON body is a bounded reason, never a throw
    }
    pages += 1;
    const pageRows = parsed && Array.isArray(parsed.rows) ? parsed.rows : [];
    for (const row of pageRows) rows.push(row);
    const next = parsed && typeof parsed.next_cursor === 'string' && parsed.next_cursor ? parsed.next_cursor : null;
    if (!next) break;
    cursor = next;
    if (page === INJECTIONS_MAX_PAGES - 1) truncated = true; // more pages exist; say so rather than lie
  }
  return summarizeInjections(rows, nowMs, { pages, truncated });
}

/** A ledger value as a string; null/undefined become '' (the store's own empty-code convention). */
function str(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** The pure summary of every ledger row read (hand-computed numbers). */
function summarizeInjections(rows, nowMs, { pages = 0, truncated = false } = {}) {
  const byKey = new Map();
  let unjoinable = 0;
  let unconfirmed = 0;
  const noticeChars = [];
  const elapsed = [];
  const notesPer = [];
  for (const raw of Array.isArray(rows) ? rows : []) {
    const row = raw && typeof raw === 'object' ? raw : {};
    const arm = str(row.arm);
    const outcome = str(row.outcome);
    const client = str(row.client);
    const key = `${arm}\u0000${outcome}\u0000${client}`;
    byKey.set(key, (byKey.get(key) || 0) + 1);

    // A row is unjoinable only when its client has NO turn reader. `codex`
    // gained one (packages/ctm/lib/memory-injection-turn-codex.js), so a Codex row with a
    // prompt id is joinable and must not be counted here — the same set memory-judge.js#READABLE_CLIENTS
    // declares.
    const promptId = str(row.prompt_id);
    if (!promptId || !READABLE_CLIENTS.includes(client)) unjoinable += 1;

    const atMs = Number(row.at_ms) || 0;
    if (outcome === 'selected' && nowMs - atMs > UNCONFIRMED_AFTER_MS) unconfirmed += 1;

    const notice = Number(row.notice_chars);
    if (Number.isFinite(notice)) noticeChars.push(notice);
    const elapsedMs = Number(row.elapsed_ms);
    if (Number.isFinite(elapsedMs)) elapsed.push(elapsedMs);
    notesPer.push(Array.isArray(row.note_ids) ? row.note_ids.length : 0);
  }

  const byArm = [...byKey.entries()].map(([key, count]) => {
    const [arm, outcome, client] = key.split('\u0000');
    return { arm, outcome, client, count };
  }).sort((a, b) => (b.count - a.count)
    || a.arm.localeCompare(b.arm)
    || a.outcome.localeCompare(b.outcome)
    || a.client.localeCompare(b.client));

  const chars = percentiles(noticeChars);
  const charsToTokens = (value) => (value === null ? null : Math.round(value / TOKEN_CHARS));

  return {
    source: `ctm:${INJECTIONS_PATH}`,
    rows_total: Array.isArray(rows) ? rows.length : 0,
    pages,
    truncated,
    rows_by: { rows: byArm, total: Array.isArray(rows) ? rows.length : 0 },
    unjoinable,
    unconfirmed,
    notice_chars: chars,
    // The estimated token count is labelled as an estimate: it is the report's own chars÷4 rule, not a
    // tokenizer's count.
    est_tokens: { p50: charsToTokens(chars.p50), p95: charsToTokens(chars.p95), estimate: true },
    elapsed_ms: percentiles(elapsed),
    notes_per_injection: percentiles(notesPer),
  };
}

// --- index_hygiene ------------------------------------------------------------------

/**
 * `index_hygiene`: the auto-memory index's three counts.
 *
 * The check logic lives in its ONE owner, `bin/memory-index-hygiene.js`, whose exports the CALLER wires
 * together and passes in as `check(dir, { now })` — the same deps-injection style
 * `storeHealthSection(db, since, deps)` already uses. This module therefore imports nothing from that
 * tool (no dependency-ladder edge, and a test can pass a stub).
 *
 * `dir` is the Claude Code memory dir (`MEMORY.md` lives in it). No dir is `{unavailable: 'no memory
 * dir'}`; no injected checker is `{unavailable: 'no checker'}`; a checker that throws (a missing index)
 * is `{unavailable: 'index_missing'}`; a checker returning a non-object is `{unavailable:
 * 'bad_check_output'}` — never zeros. A check that ran and found nothing is three genuine zeros, which
 * is not the same absence.
 */
function indexHygieneSection(dir, { now = null, check = null } = {}) {
  if (typeof dir !== 'string' || dir === '') return { unavailable: 'no memory dir' };
  if (typeof check !== 'function') return { unavailable: 'no checker' };
  let result = null;
  try {
    result = check(dir, { now });
  } catch {
    return { unavailable: 'index_missing' }; // expected: readIndexAndTopics throws on a missing MEMORY.md
  }
  if (!result || typeof result !== 'object') return { unavailable: 'bad_check_output' }; // expected: a bad stub
  return {
    index_over_read_limit: Boolean(result.over_read_limit),
    recent_entries_after_cut: Array.isArray(result.recentAfterCut) ? result.recentAfterCut.length : 0,
    stale_index_lines: Array.isArray(result.staleIndexLines) ? result.staleIndexLines.length : 0,
  };
}

/**
 * The `store_health` printer (lifted out of bin/memory-usage-report.js so that file stays under its
 * 1,500-line cap — the same reason `renderInjectionCost` / `renderEffectiveness` live in their own
 * modules). Returns the section's lines; the report prints the `## store_health` header itself.
 */
function renderStoreHealth(section, { NOT_RECORDED } = {}) {
  if (section.unavailable) return [`  unavailable: ${section.unavailable}`];
  const notRecorded = (value) => (value === null || value === undefined ? NOT_RECORDED : value);
  return [
    `  since ${section.since}`,
    `  active eligible notes: ${section.eligible}`,
    `  never_returned: ${section.never_returned} (${section.never_returned_pct}%)`,
    `  top 10 share: ${notRecorded(section.top10_share)}%`,
    `  staleness by ${section.staleness.column}: `
      + `lt_7d=${section.staleness.lt_7d} d7_30=${section.staleness.d7_30} `
      + `d30_90=${section.staleness.d30_90} gt_90d=${section.staleness.gt_90d} `
      + `unparsable=${section.staleness.unparsable}`,
    `  supersession: share=${section.superseded_share}% `
      + `(active=${section.counts.active} superseded=${section.counts.superseded}) `
      + `max_chain=${section.max_supersede_chain}`,
    `  open contradictions: ${notRecorded(section.open_contradictions)}`,
    `  untrusted_only: ${notRecorded(section.untrusted_only)}`,
  ];
}

/** The `index_hygiene` printer. Returns the section's lines; the report prints the header itself. */
function renderIndexHygiene(section) {
  if (section.unavailable) return [`  unavailable: ${section.unavailable}`];
  return [
    `  index over read limit: ${section.index_over_read_limit}`,
    `  recent entries after cut: ${section.recent_entries_after_cut}`,
    `  stale index lines: ${section.stale_index_lines}`,
  ];
}

module.exports = {
  NOT_RECORDED,
  DAY_MS,
  RECALL_EXTRACTION_METHODS,
  SUPERSEDE_CHAIN_CAP,
  UNTRUSTED_SOURCES,
  INJECTIONS_PATH,
  INJECTIONS_PAGE_LIMIT,
  INJECTIONS_MAX_PAGES,
  UNCONFIRMED_AFTER_MS,
  TOKEN_CHARS,
  percentile,
  percentiles,
  parseStampUtc,
  stalenessBucketKey,
  storeHealthSection,
  indexHygieneSection,
  renderStoreHealth,
  renderIndexHygiene,
  maxSupersedeChain,
  openContradictions,
  untrustedOnlyCount,
  readInjectionCost,
  summarizeInjections,
};

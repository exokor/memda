'use strict';

// Current state, not stale hand-offs.
//
// THE PROBLEM THIS REPAIRS
//   A session's journal/diary lineage accumulates one row per hand-off. The ordinary lexical search
//   ranks by TEXT match, so an old blocked hand-off kept surfacing as the CURRENT task state after a
//   later entry recorded the work as done — and, conversely, a query matching only the OLD wording
//   lost the current state entirely, because the current row's body does not repeat the old words.
//
// THE CONTRACT (context-only, opt-in)
//   `current_state: true` is an INTERNAL option. With it absent (the default) every reader behaves
//   exactly as before: explicit search_memories / diary reads / date-filtered history are untouched,
//   and history is never deleted, archived or rewritten by this module.
//   With it set, ONE shared window CTE decides the answer, in SQL, before any LIMIT:
//     * a JOURNAL/DIARY row (source+memory_type pair, below) is a lineage MEMBER: the match only
//       identifies the lineage, and the answer is the latest ELIGIBLE member of that lineage;
//     * every OTHER row keeps its ordinary meaning — it is its own lineage, so generic memories
//       (slack, email, person, message, …) are retrieved exactly as they always were.
//
// ELIGIBILITY (journal/diary rows only — generic rows keep the historical lexical predicate)
//   archived_at IS NULL, parseable (json_valid) metadata, provenance != 'tool', no superseded_by,
//   excludeFromRecall != true, and a timestamp SQLite can parse. A row failing any of these can
//   neither BE the current state nor identify a lineage.
//
// LATEST
//   max(julianday(timestamp)), then max(integer rowid) for equal instants. Timestamps are ordered by
//   SQLite's parsed value (not the raw string), and an unparseable timestamp is ineligible for
//   journal/diary rows (the row is retained, just not current).
//
// IDENTITY / PARTITION KEY
//   session: metadata.sessionId -> subject -> source_channel;  agent: metadata.agent;  cwd:
//   metadata.cwd -> source_channel;  branch: metadata.branch -> metadata.gitBranch.
//   The partition key is a JSON ARRAY (`json_array(...)` in SQL, `JSON.stringify([...])` in JS — one
//   serialization, no delimiter ambiguity), and it is one of exactly two shapes:
//     ['lin', source, session, agent, cwd, branch]  — a fully identified journal/diary lineage, or
//     ['row', rowid]                                — everything else, INCLUDING a journal row whose
//   session identity is missing. The `row` shape isolates by rowid, so unknown sessions never
//   collapse into each other and can never collide with a real session literally named "#123".
//
// IDENTIFIERS
//   Every table/column name in this file is a literal owned here, never built from caller input;
//   caller values are always bound parameters.

// The policy version this module implements, exported for the boot-frozen runtime report
// (lib/agent-memory-runtime via memory/agent-memory-runtime-bootstrap). Supplied by the
// HIGHER-layer bootstrap: brain/ may not be imported from lib/.
// The lineage key and the
// summary merge accept an optional CTM-PROVED session-alias map (brain/session-summary-aliases.js),
// so the provider id and the CTM root of ONE logical session fold into ONE current head. Without the
// map the behavior is byte-identical to v1.
const CURRENT_STATE_POLICY_VERSION = 2;

// The journal/diary (source, memory_type) pairs whose rows form a state LINEAGE. Anything else is a
// generic row and keeps the ordinary search semantics.
const CURRENT_STATE_SOURCES = Object.freeze(['memda-diary', 'memda-coding']);
const CURRENT_STATE_MEMORY_TYPES = Object.freeze(['agent_diary', 'coding_journal', 'coding_journal_segment']);

// The ONE brand-family reader (packages/shared/brand-family.js). The session-summary read below binds
// its source list from it instead of spelling a literal, so a mixed store's peer-spelled journal
// rows are visible here too — legal only because `idx_memories_session_summary`'s own predicate no
// longer names `source` (migration 113 / brain/schema.js); SQLite's partial-index implication check
// is textual, so a bound list against a literal index term would fail to prepare.
const { tolerantSpellings } = require('@memda/shared/brand-family');

/** Every spelling of the journal/diary sources this build tolerates right now: this build's own
 *  spellings always, the peer family's while CTM_BRAND_WINDOW is open (closed: `[name]` each). */
function journalSourceSpellings() {
  return [...new Set(CURRENT_STATE_SOURCES.flatMap((name) => tolerantSpellings(name)))];
}

/** Every spelling of `names`, this build's own first, de-duplicated — the list the residual
 *  single-literal readers build their predicate from, so a peer-spelled row is not invisible while
 *  the window is open. Closed it is `[name]` each, i.e. the single literal those readers spelt.
 *
 *  The list must not carry a non-literal. The widened reader answers with a CANDIDATE set,
 *  and a candidate is not a stored value: `familySpellings` maps a name through EVERY position the
 *  brand table's position-aligned lists can spell it (`packages/installer/lib/brand.js`:38 `CURRENT.spellings`,
 *  :106 `LEGACY.spellings`, :111 `LEGACY.ossBrandSpellings`), and the destination family's list
 *  collapses four positions onto ONE spelling (`Memda`×5, `MEMDA`×3, `memda`×4) — so in the EXPORT
 *  layout the fan-out also names the brand table's PROSE spellings at positions 9-10, `memda-coding`
 *  and `memda-coding`. No build writes either into `memories.source`: both families write the literal
 *  `memda-coding` / `memda-diary` (renamed `memda-*` by the export), and the brand table's own
 *  identifier registry `LEGACY.sessionAgentKinds` (:130) carries no underscore form at all. Left in,
 *  they reached the ONE quoting site below and the first query on a mixed node threw —
 *  `isStatePairSql` -> `sourcePredicate` -> `quoteBrandLiteral`.
 *  The peer candidates are therefore narrowed HERE, at the derivation: a `memories.source` value is
 *  an IDENTIFIER, so only the identifier shape (`BRAND_LITERAL_RE`, the same rule the quoting helper
 *  refuses on) can be one.
 *
 *  This build's own spelling is kept exactly as the caller spelt it — it is the literal this build
 *  writes, so `quoteBrandLiteral` still refuses a caller bug instead of silently dropping it. The
 *  spellings the readers need survive in BOTH layouts: this build's own first (tools `memda-coding`,
 *  export `memda-coding`) plus the peer family's (tools `memda-coding`, export `memda-coding`).
 *  `journalSourceSpellings` above is deliberately NOT narrowed: its list is BOUND as parameters, never
 *  written into SQL text, so a superfluous candidate there matches no row instead of quoting a
 *  non-literal. */
function sourceSpellings(...names) {
  const spellings = [];
  for (const name of names) {
    const [own, ...peers] = tolerantSpellings(name);
    if (own !== undefined) spellings.push(own);
    for (const peer of peers) if (BRAND_LITERAL_RE.test(peer)) spellings.push(peer);
  }
  return [...new Set(spellings)];
}

/** The one shape a brand spelling may have: lower-case ASCII letters, digits and `-`. A brand
 *  spelling never contains a quote, a space, uppercase, an underscore, a dot, a comment marker or a
 *  newline, so an exact whole-value match is the whole rule (`^...$`, never a search). */
const BRAND_LITERAL_RE = /^[a-z0-9-]+$/;

/** A bounded, JSON-quoted excerpt of a REFUSED value, for the error message only. Deliberately
 *  touches nothing but the value's own type and, for a string, a fixed-length slice — no getter, no
 *  `toString`, no traversal — so rendering the refusal can never itself run the offending value. The
 *  JSON quotes are what keep a payload (a quote, a newline, a comment marker) inert in the message. */
function refusedValueExcerpt(value) {
  if (typeof value !== 'string') return `<${value === null ? 'null' : typeof value}>`;
  return JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value);
}

/** Hardening: THE ONE place a brand spelling becomes SQL text. Refuses anything outside
 *  `^[a-z0-9-]+$` — the spellings come from the brand table (packages/shared/brand-family.js), never from a
 *  row or a request, so a value that is not one is a bug, not something to escape. Throws a plain
 *  `Error`; the offending value is only ever shown as a bounded, JSON-quoted excerpt. */
function quoteBrandLiteral(value) {
  if (typeof value !== 'string' || !BRAND_LITERAL_RE.test(value)) {
    throw new Error(`current-state-memory: quoteBrandLiteral refused ${refusedValueExcerpt(value)}: a brand spelling must match ${BRAND_LITERAL_RE}`);
  }
  return `'${value}'`;
}

/** `<column> = '<own>'` for one spelling, `<column> IN ('<own>', '<peer>')` for several —
 *  with the window closed, byte-identical to the single-literal form it replaces. The values are
 *  brand-table spellings (never caller input), rendered through the ONE refusing helper above and
 *  INTERPOLATED rather than bound: SQLite's partial-index implication check is textual, so a bound
 *  parameter could never satisfy an index whose own predicate names the column literally (the
 *  migration-113 note above). */
function sourcePredicate(column, ...names) {
  const spellings = sourceSpellings(...names);
  const list = spellings.map((name) => quoteBrandLiteral(name)).join(', ');
  return spellings.length === 1 ? `${column} = ${list}` : `${column} IN (${list})`;
}

/** The `INDEXED BY` pin for a partial index whose OWN predicate names `source` literally.
 *  Emitted only while every named source resolves to this build's own single spelling — the one the
 *  index's literal term implies. A widened list does not imply it and SQLite refuses the plan
 *  outright (`no query solution`, a prepare-time error, measured on 3.53.2 for both the interpolated
 *  and the bound form), so while the window is open the planner chooses instead. Rows are identical
 *  either way; only the plan differs, and only while the opt-in window is open. */
function partialIndexPin(indexName, ...names) {
  return names.some((name) => tolerantSpellings(name).length > 1) ? '' : ` INDEXED BY ${indexName}`;
}

// The durable conversational kinds a CTM session search may treat as state. Context
// notes, skill instructions and tool/provenance envelopes are NOT task state.
const DURABLE_CONVERSATIONAL_KINDS = Object.freeze([
  'user_prompt',
  'assistant_final',
  'assistant_progress_summary',
  'assistant_context_summary',
]);

// Provider-transcript sources are served by the conversation-projection leg (or by CTM discovery),
// never by a raw `memories` row. The ordinary lexical legs already exclude them; the generic branch
// of the CTE reuses the same list so a raw provider row can never enter through the new CTE.
const LEGACY_CODING_SOURCES = Object.freeze([
  'claude-code-jsonl', 'codex-jsonl', 'gemini-jsonl', 'opencode-jsonl', 'memda-jsonl',
]);

/** Follow-up: the placeholder run and the bound values for the `m.source NOT IN (...)` exclusion
 *  above, per call. The list is this build's own spelling only, so while the window is open a
 *  peer-spelled provider-transcript row (the export writes `memda-jsonl`) is not RECOGNISED as a
 *  legacy coding source and leaks into the generic lexical leg — the same single-spelling gap
 *  converted, in its exclusion direction. The spellings come from the ONE reader (`sourceSpellings`),
 *  and with the window shut each name resolves to itself, so both the placeholder run and the bound
 *  list are byte-identical to `LEGACY_CODING_SOURCES`. Bound, never interpolated: this statement
 *  carries no `INDEXED BY` pin, so no partial-index implication check is in play here (contrast
 *  `sourcePredicate`/`partialIndexPin`, whose pins DO name `source` literally — `LEGACY_CODING_SOURCES`
 *  is consumed only by `genericBaseCte` below, whose `FROM memories m` has no pin). */
function legacyCodingExclusion() {
  const spellings = LEGACY_CODING_SOURCES.flatMap((name) => sourceSpellings(name));
  return { placeholders: spellings.map(() => '?').join(', '), params: spellings };
}

/** Follow-up: the same shaper for the two `source NOT IN (...)` reader filters in
 *  brain/memories.js (the FTS leg and the LIKE leg), over that module's own `names` — the bare
 *  `_CODING_SESSION_MEMORY_SOURCES` literal list it spelt before, which `_CODING_SOURCE_SET` there
 * still needs unwidened (it gates the conversation leg, which resolved as excluded from the
 *  window). Widened through the ONE reader, a peer-spelled transcript row
 *  (`memda-jsonl`) is recognised while the window is open, and the list collapses to `names` itself
 *  when it is shut — byte-identical to `_CODING_SESSION_MEMORY_SOURCES`. Bound, never interpolated
 *  (neither statement pins an index). Sits here, beside `legacyCodingExclusion`, so the "which
 *  spellings, and how are they written into SQL" decision has ONE home. */
function codingSessionExclusion(names) {
  const spellings = names.flatMap((name) => sourceSpellings(name));
  return { placeholders: spellings.map(() => '?').join(','), params: spellings };
}

// True for a journal/diary (source, memory_type) pair, for a table alias.
function isStatePairSql(alias) {
  const a = aliasOf(alias);
  // The pair is unchanged (not a cross-product); each source is the tolerance list for the
  // one kind it is ever paired with, which collapses to the single literal while the window is shut.
  const diary = sourcePredicate(`${a}.source`, 'memda-diary');
  const coding = sourcePredicate(`${a}.source`, 'memda-coding');
  return `((${diary} AND ${a}.memory_type = 'agent_diary')`
    + ` OR (${coding} AND ${a}.memory_type IN ('coding_journal', 'coding_journal_segment')))`;
}

// The per-row eligibility predicate for journal/diary rows. One copy, so the SQL prefilter and the
// JS defensive twin can never drift apart.
// The identity fields, in the order the SQL conditions below are emitted (positive list, never a
// caller value). A field that is PRESENT and non-null must be a STRING: a typed value (number, array,
// object, boolean) is a malformed identity and makes the row ineligible as CURRENT state — the row is
// retained as history, it is never rewritten. Present-but-null and missing both fall back.
const IDENTITY_FIELDS = Object.freeze(['sessionId', 'agent', 'cwd', 'branch', 'gitBranch']);

const ELIGIBILITY_CONDITIONS = Object.freeze([
  '{a}.archived_at IS NULL',
  "{a}.md_valid = 1",
  "json_type({a}.md) = 'object'",
  ...IDENTITY_FIELDS.map((field) => `COALESCE(json_type({a}.md, '$.${field}'), 'null') IN ('null', 'text')`),
  "COALESCE(json_extract({a}.md, '$.provenance'), '') <> 'tool'",
  "COALESCE(json_extract({a}.md, '$.superseded_by'), '') = ''",
  "COALESCE(json_extract({a}.md, '$.excludeFromRecall'), 0) NOT IN (1, 'true')",
  '{a}.ts IS NOT NULL',
]);

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `TRIM(...)` over a CAST-to-TEXT, so a blank/whitespace identity is EMPTY (the JS `_text` twin
 * trims too) and a malformed scalar (a number, an object) normalizes deterministically instead of
 * merging unrelated lineages. `CAST(NULL AS TEXT)` stays NULL, so COALESCE still falls through.
 */
function textFieldSql(expr) {
  return `TRIM(COALESCE(CAST(${expr} AS TEXT), ''))`;
}

/** Alias-validated: a fixed identifier from this module or a plain `[A-Za-z_][A-Za-z0-9_]*`. */
function aliasOf(alias) {
  const value = String(alias || 'm');
  if (!IDENTIFIER_RE.test(value)) throw new Error(`current-state-memory: invalid SQL alias ${JSON.stringify(alias)}`);
  return value;
}

/**
 * The STATE base CTE — journal/diary (source, memory_type) rows ONLY. The pair predicate sits INSIDE
 * this WHERE, so the lineage window below can never contain (or sort) generic memory history, however
 * much of it the caller's filters admit. Malformed JSON never reaches json_extract: `md` falls back
 * to `{}` and `md_valid` records the truth.
 */
function baseCte({ source, memory_type, since, until } = {}) {
  const conditions = ['m.archived_at IS NULL', isStatePairSql('m')];
  const params = [];
  if (source) { conditions.push('m.source = ?'); params.push(String(source)); }
  if (memory_type) { conditions.push('m.memory_type = ?'); params.push(String(memory_type)); }
  if (since) { conditions.push('m.timestamp >= ?'); params.push(String(since)); }
  if (until) { conditions.push('m.timestamp <= ?'); params.push(String(until)); }
  return {
    params,
    sql: `base AS (
  SELECT m.rowid AS rid, m.source AS source, m.memory_type AS memory_type,
         m.archived_at AS archived_at, m.content AS content, m.trigger_hint AS trigger_hint,
         m.subject AS subject, m.source_channel AS source_channel,
         m.timestamp AS ts_text, julianday(m.timestamp) AS ts,
         1 AS is_state,
         CASE WHEN json_valid(COALESCE(m.metadata, '{}')) = 1 THEN 1 ELSE 0 END AS md_valid,
         CASE WHEN json_valid(COALESCE(m.metadata, '{}')) = 1 THEN COALESCE(m.metadata, '{}') ELSE '{}' END AS md
    FROM memories m
   WHERE ${conditions.join(' AND ')}
)`,
  };
}

/**
 * The GENERIC base CTE — the ordinary `memories` rows a lexical leg may return: non-archived, the
 * caller's own filters, the legacy provider-transcript sources excluded, and NOT a journal/diary
 * state pair. These rows are matched directly and never enter the state window.
 */
function genericBaseCte({ source, memory_type, since, until } = {}) {
  // The exclusion is the spelling list, per call — `[name]` each while the window is
  // shut, i.e. `LEGACY_CODING_SOURCES` itself, so this leg is byte-identical to the literal list.
  const exclusion = legacyCodingExclusion();
  const conditions = ['m.archived_at IS NULL', `NOT ${isStatePairSql('m')}`, `m.source NOT IN (${exclusion.placeholders})`];
  const params = [...exclusion.params];
  if (source) { conditions.push('m.source = ?'); params.push(String(source)); }
  if (memory_type) { conditions.push('m.memory_type = ?'); params.push(String(memory_type)); }
  if (since) { conditions.push('m.timestamp >= ?'); params.push(String(since)); }
  if (until) { conditions.push('m.timestamp <= ?'); params.push(String(until)); }
  return {
    params,
    sql: `generic_base AS (
  SELECT m.rowid AS rid, m.source AS source, m.memory_type AS memory_type,
         m.content AS content, m.trigger_hint AS trigger_hint
    FROM memories m
   WHERE ${conditions.join(' AND ')}
)`,
  };
}

/**
 * The ONE state window per query: `elig` (the state eligibility predicate) -> `keyed` (lineage
 * partition key) -> `latest` (ROW_NUMBER over that key) -> `state_matched` (the caller's cap-free
 * match over `keyed`, as rid + rel). No per-match correlated scan, no JS de-duplication.
 */
function stateWindowCtes(options, matchSql) {
  const base = baseCte(options);
  return {
    params: [...base.params],
    sql: `${base.sql}, elig AS (
  SELECT b.rid AS rid, b.source AS source, b.memory_type AS memory_type, b.content AS content,
         b.trigger_hint AS trigger_hint, b.ts_text AS ts_text, b.ts AS ts, b.is_state AS is_state,
         COALESCE(NULLIF(${textFieldSql("json_extract(b.md, '$.sessionId')")}, ''), NULLIF(${textFieldSql('b.subject')}, ''), NULLIF(${textFieldSql('b.source_channel')}, ''), '') AS sess,
         ${textFieldSql("json_extract(b.md, '$.agent')")} AS agent,
         COALESCE(NULLIF(${textFieldSql("json_extract(b.md, '$.cwd')")}, ''), NULLIF(${textFieldSql('b.source_channel')}, ''), '') AS cwd,
         COALESCE(NULLIF(${textFieldSql("json_extract(b.md, '$.branch')")}, ''), NULLIF(${textFieldSql("json_extract(b.md, '$.gitBranch')")}, ''), '') AS branch
    FROM base b
   WHERE ${ELIGIBILITY_CONDITIONS.map((c) => c.replace(/\{a\}/g, 'b')).join('\n     AND ')}
), keyed AS (
  SELECT e.*,
         CASE WHEN e.sess <> ''
              THEN json_array('lin', e.source, e.sess, e.agent, e.cwd, e.branch)
              ELSE json_array('row', e.rid) END AS pkey
    FROM elig e
), latest AS (
  SELECT k.*, ROW_NUMBER() OVER (
           PARTITION BY k.pkey
           ORDER BY k.ts IS NULL, k.ts DESC, k.rid DESC) AS rn
    FROM keyed k
), state_matched AS (
  ${matchSql}
)`,
  };
}

/** Map every historical state match to its lineage HEAD, keeping the best historical rank. */
const STATE_CANDIDATES_CTE = `state_candidates AS (
  SELECT l.rid AS rid, MAX(sm.rel) AS rel
    FROM state_matched sm
    JOIN keyed k ON k.rid = sm.rid
    JOIN latest l ON l.rn = 1 AND l.pkey = k.pkey
   GROUP BY l.rid
)`;

// ids + ranks only; the projection joins the actual rows by rowid, so no leg can produce a column
// mismatch, and one global ORDER BY/LIMIT is the only cap in the query.
const CANDIDATES_STATE_ONLY = `candidates AS (
  SELECT rid, rel FROM state_candidates
)`;
const CANDIDATES_WITH_GENERIC = `candidates AS (
  SELECT rid, rel FROM state_candidates
  UNION ALL
  SELECT rid, rel FROM generic_matched
)`;

function candidatesProjection(extraSelect = '') {
  return `SELECT m.*, m.rowid AS source_rowid, c.rel AS match_score${extraSelect}
  FROM candidates c
  JOIN memories m ON m.rowid = c.rid
 ORDER BY c.rel DESC, julianday(m.timestamp) IS NULL, julianday(m.timestamp) DESC, m.rowid DESC
 LIMIT ?`;
}

/** Phrase-quoted OR query, identical to the ordinary FTS leg's construction. */
function buildFtsQuery(searchTerms) {
  const tokens = (Array.isArray(searchTerms) ? searchTerms : [])
    .map((term) => String(term).replace(/["']/g, ' ').trim())
    .filter((term) => term.length >= 2);
  return tokens.length ? tokens.map((term) => `"${term}"`).join(' OR ') : '';
}

/** AND-joined hint query, identical to the ordinary recall-hint leg's construction. */
function buildHintQuery(searchTerms) {
  const terms = (Array.isArray(searchTerms) ? searchTerms : [])
    .map((term) => String(term).replace(/["']/g, ' ').trim())
    .filter((term) => term.length >= 2);
  return terms.length ? terms.map((term) => `"${term}"`).join(' AND ') : '';
}

/** The LIKE fallback's patterns, identical to the ordinary leg's construction. */
function buildLikePatterns(searchTerms) {
  return (Array.isArray(searchTerms) ? searchTerms : [])
    .map((term) => '%' + String(term).replace(/[%_\\]/g, '\\$&') + '%');
}

/** True when the production `memories_fts` index exists (a direct, uncached probe). */
function hasMemoriesFts(db) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts'").get();
  } catch {
    return false;
  }
}

/**
 * One lexical leg. `source` is the CTE the match runs over (`keyed` for state rows, which also needs
 * the lineage key, or `generic_base` for ordinary rows, which need only the rowid). There is
 * deliberately NO inner LIMIT: the single LIMIT lives in the projection, after the state collapse.
 */
function legSql(leg, searchTerms, { state }) {
  const from = state ? 'keyed' : 'generic_base';
  if (leg === 'fts') {
    const query = buildFtsQuery(searchTerms);
    if (!query) return null;
    return {
      params: [query],
      sql: state
        ? `SELECT k.*, x.rel AS rel
    FROM (SELECT f.rowid AS rid, -f.rank AS rel
            FROM memories_fts f
            JOIN keyed e2 ON e2.rid = f.rowid
           WHERE memories_fts MATCH ?) x
    JOIN keyed k ON k.rid = x.rid`
        : `SELECT f.rowid AS rid, -f.rank AS rel
    FROM memories_fts f
    JOIN generic_base g ON g.rid = f.rowid
   WHERE memories_fts MATCH ?`,
    };
  }
  if (leg === 'hint') {
    const query = buildHintQuery(searchTerms);
    if (!query) return null;
    return {
      params: [query],
      sql: state
        ? `SELECT k.*, (100000 - x.rank) AS rel
    FROM (SELECT f.rowid AS rid, f.rank AS rank
            FROM memories_recall_hints_fts f
            JOIN keyed e2 ON e2.rid = f.rowid
           WHERE memories_recall_hints_fts MATCH ?) x
    JOIN keyed k ON k.rid = x.rid`
        : `SELECT f.rowid AS rid, (100000 - f.rank) AS rel
    FROM memories_recall_hints_fts f
    JOIN generic_base g ON g.rid = f.rowid
   WHERE memories_recall_hints_fts MATCH ?`,
    };
  }
  const patterns = buildLikePatterns(searchTerms);
  if (!patterns.length) return null;
  const score = patterns.map(() => `(${from === 'keyed' ? 'k' : 'g'}.content LIKE ? ESCAPE '\\')`).join(' + ');
  const where = '(' + patterns.map(() => `${from === 'keyed' ? 'k' : 'g'}.content LIKE ? ESCAPE '\\'`).join(' OR ') + ')';
  return {
    params: [...patterns, ...patterns],
    sql: `SELECT ${from === 'keyed' ? 'k.*' : 'g.rid AS rid'}, (${score}) AS rel FROM ${from} ${from === 'keyed' ? 'k' : 'g'} WHERE ${where}`,
  };
}

/**
 * The whole current-state query for one leg: state heads (windowed) UNION ALL generic matches, one
 * global ORDER BY/LIMIT. Returns null when the leg cannot run (no FTS index for this query / no
 * usable terms) so the caller can try the next leg.
 */
function currentStateQuery({ leg, searchTerms, options, stateOnly = false, extraSelect = '' }) {
  const stateLeg = legSql(leg, searchTerms, { state: true });
  if (!stateLeg) return null;
  const head = stateWindowCtes(options, stateLeg.sql);
  const parts = [head.sql, STATE_CANDIDATES_CTE];
  const params = [...head.params, ...stateLeg.params];
  if (stateOnly) {
    parts.push(CANDIDATES_STATE_ONLY);
  } else {
    const genericLeg = legSql(leg, searchTerms, { state: false });
    if (!genericLeg) return null;
    const generic = genericBaseCte(options);
    parts.push(generic.sql, `generic_matched AS (\n  ${genericLeg.sql}\n)`);
    params.push(...generic.params, ...genericLeg.params);
    parts.push(CANDIDATES_WITH_GENERIC);
  }
  return { sql: `WITH ${parts.join(',\n')}\n${candidatesProjection(extraSelect)}`, params };
}

/**
 * Context-mode lexical read. Returns the CURRENT eligible state of every journal/diary lineage the
 * query touches (FTS first, LIKE fallback) PLUS every generic row it matches, or `null` when no leg
 * can run (no FTS table / no usable terms) so the caller keeps its own fallback.
 */
function searchCurrentState(db, { searchTerms, limit = 50, source, memory_type, since, until, hasFts, stateOnly = false } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const options = { source, memory_type, since, until };
  const withFts = hasFts === undefined ? hasMemoriesFts(db) : Boolean(hasFts);
  if (withFts) {
    const fts = currentStateQuery({ leg: 'fts', searchTerms, options, stateOnly });
    if (fts) {
      const rows = db.prepare(fts.sql).all(...fts.params, lim);
      if (rows.length) return rows;
    }
  }
  const like = currentStateQuery({ leg: 'like', searchTerms, options, stateOnly });
  if (!like) return null;
  return db.prepare(like.sql).all(...like.params, lim);
}

/** Context-mode recall-hint read: same shape, with the ordinary `trigger_match: 1` contract. */
function searchCurrentStateRecallHints(db, { searchTerms, limit = 50, source, memory_type, since, until } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const hint = currentStateQuery({
    leg: 'hint', searchTerms, options: { source, memory_type, since, until }, extraSelect: ', 1 AS trigger_match',
  });
  if (!hint) return null;
  return db.prepare(hint.sql).all(...hint.params, lim);
}

/** The latest eligible state of each named session lineage — no query text involved. */
function latestStateForSessions(db, aliases, { limit = 50, source, memory_type, since, until } = {}) {
  const list = normalizeAliases(aliases);
  if (!list.length) return [];
  const placeholders = list.map(() => '?').join(', ');
  const head = stateWindowCtes(
    { source, memory_type, since, until },
    `SELECT k.rid AS rid, k.pkey AS pkey, 0 AS rel FROM keyed k WHERE k.sess IN (${placeholders})`,
  );
  const totalLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  return db.prepare(`WITH ${head.sql}
SELECT m.*, m.rowid AS source_rowid
  FROM state_matched sm
  JOIN latest l ON l.rn = 1 AND l.pkey = sm.pkey
  JOIN memories m ON m.rowid = l.rid
 GROUP BY l.rid
 ORDER BY l.ts IS NULL, l.ts DESC, l.rid DESC
 LIMIT ?`).all(...head.params, ...list, totalLimit);
}

function normalizeAliases(aliases) {
  return [...new Set((Array.isArray(aliases) ? aliases : [aliases])
    .map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 50);
}

/**
 * The session-summary read BOTH modes share (extracted from brain/memories.js so the caller is one
 * delegation):
 *   - default (current_state false): the historical per-alias page — latest N rows per alias — exactly
 *     as it always was, including the index hint and the alias/global limits;
 *   - current_state true: the latest ELIGIBLE state per lineage, resolved by the shared window CTE
 *     before the limit.
 * History is never deleted or rewritten by either mode.
 */
function sessionMemorySummaryRows(db, sessionAliases, { limit = 50, current_state = false } = {}) {
  const aliases = normalizeAliases(sessionAliases);
  if (!aliases.length) return [];
  const totalLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  if (current_state) return latestStateForSessions(db, aliases, { limit: totalLimit });
  const perAliasLimit = Math.min(50, Math.max(1, Math.ceil(totalLimit / aliases.length)));
  const placeholders = aliases.map(() => '?').join(', ');
  // The source list is BOUND from the family reader rather than spelt, so a mixed store's
  // peer-spelled journal rows are readable here too. Legal only because the index predicate no
  // longer names `source` (migration 113 / brain/schema.js) — SQLite's implication check is textual.
  const sourcePlaceholders = journalSourceSpellings().map(() => '?').join(', ');
  return db.prepare(`
    WITH eligible AS (
      SELECT id, subject, timestamp
        FROM memories INDEXED BY idx_memories_session_summary
       WHERE archived_at IS NULL
         AND source IN (${sourcePlaceholders})
         AND memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary')
         AND subject IN (${placeholders})
         AND json_valid(COALESCE(metadata, '{}'))
         AND COALESCE(json_extract(metadata, '$.provenance'), '') != 'tool'
         AND COALESCE(json_extract(metadata, '$.superseded_by'), '') = ''
         AND COALESCE(json_extract(metadata, '$.excludeFromRecall'), 0) NOT IN (1, 'true')
    ), ranked AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY subject ORDER BY timestamp DESC, id DESC) AS alias_rank
        FROM eligible
    )
    SELECT m.*
     FROM ranked r JOIN memories m ON m.id = r.id
     WHERE r.alias_rank <= ?
     ORDER BY m.timestamp ASC, m.id ASC
     LIMIT ?
  `).all(...journalSourceSpellings(), ...aliases, perAliasLimit, totalLimit);
}

/**
 * The EXACT journal/diary (source, memory_type) pairs — ONE predicate, used by the SQL pair filter,
 * the JS eligibility twin, the renderer and the plugin-row filter. Deliberately not a cross-product:
 * `memda-diary` is only ever `agent_diary`, and `memda-coding` is only ever the two coding journals.
 */
function isStatePair(row) {
  const source = _text(row && row.source);
  const type = _text(row && (row.memory_type || row.memoryType));
  // The JS twin of `isStatePairSql` above, over the SAME spelling lists — so the SQL
  // prefilter and this defensive twin cannot drift, open or closed.
  if (sourceSpellings('memda-diary').includes(source)) return type === 'agent_diary';
  if (sourceSpellings('memda-coding').includes(source)) return type === 'coding_journal' || type === 'coding_journal_segment';
  return false;
}

// The free-text query tokenizer, moved here VERBATIM from brain/memories.js (which now delegates) so
// the helper's state-only SQL selection tokenizes a query exactly as the ordinary search does.
const MEMORY_STOPWORDS = new Set([
  'a','an','the','and','or','but','to','of','in','on','at','for','with','from','by','as',
  'is','are','was','were','be','been','being','it','this','that','these','those',
  'my','me','i','you','your','our','we','us','he','she','they','them','his','her','their',
  'can','could','would','should','will','shall','may','might','do','does','did','done','have','has','had',
  'please','help','write','writing','make','made','read','reads','reading','like','about',
  'search','find','history','note','notes','some','any','so','if','then','just','also',
  'get','got','want','wants','need','needs','tell','give','show','what','who','whom','when','where','why','how',
  'up','out','over','into','than','too','very','more','most','here','there','now','today',
]);

// Tokenize a free-text query into the high-signal terms used for matching. Caller
// may pass `extraTerms` (e.g. a person's aliases/emails/handles) to broaden recall.
function memoryQueryTerms(query, extraTerms) {
  const raw = String(query || '').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.@_+-]*/gu) || [];
  if (Array.isArray(extraTerms)) {
    for (const t of extraTerms) {
      const v = String(t || '').toLowerCase().trim();
      if (v) raw.push(v);
    }
  }
  const seen = new Set();
  const all = [];
  for (const t of raw) { if (!seen.has(t)) { seen.add(t); all.push(t); } }
  let signal = all.filter(t => t.length >= 2 && !MEMORY_STOPWORDS.has(t));
  if (!signal.length) signal = all;          // query was all stopwords — fall back to using them
  return signal.slice(0, 12);
}

// ---------------------------------------------------------------------------------------------
// JS twins + summary projection/merge (the parts the callers must not re-implement)
// ---------------------------------------------------------------------------------------------

/** Defensive JSON-object read: `null` means "the metadata is not a JSON object". */
function parseMetadata(row) {
  const raw = row && row.metadata;
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: malformed metadata is simply not eligible
  }
}

/** Defensive JS twin of the SQL eligibility predicate for a journal/diary row. */
function isEligibleCurrentRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.archived_at) return false;
  if (!isStatePair(row)) return false;
  // The SAME parser the comparator uses: an unzoned SQLite timestamp is UTC here too, so a row is
  // never eligible/current under one host TZ and ineligible under another.
  if (!Number.isFinite(parseSummaryTime(row.timestamp))) return false;
  const metadata = parseMetadata(row);
  if (metadata === null) return false;
  for (const field of IDENTITY_FIELDS) {
    const value = metadata[field];
    if (value === null || value === undefined) continue;
    if (typeof value !== 'string') return false; // typed identity: malformed, never current state
  }
  if (String(metadata.provenance || '') === 'tool') return false;
  if (String(metadata.superseded_by || '')) return false;
  const excluded = metadata.excludeFromRecall;
  if (excluded === true || excluded === 1 || excluded === 'true') return false;
  return true;
}

function _text(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

/**
 * The JS twin of the SQL partition key — the SAME JSON-array shape, so the two can never disagree
 * about which rows share a lineage (and a missing session identity isolates the row instead of
 * colliding with a real session id).
 */
function lineageKeyOf(row) {
  const metadata = parseMetadata(row) || {};
  const source = _text(row && row.source);
  const session = _text(metadata.sessionId) || _text(row && row.subject) || _text(row && row.source_channel);
  // The SAME exact-pair predicate as the SQL leg — never a source/type cross-product.
  if (!isStatePair(row) || !session) {
    // Agrees with the SQL key `json_array('row', rid)`: the SQLite rowid wins, and only a row that
    // never came from the storage layer falls back to its own rowid/id.
    const rid = sqlRowIdOf(row);
    return JSON.stringify(['row', rid !== null ? rid : ((row && (row.rowid ?? row.id)) ?? null)]);
  }
  const agent = _text(metadata.agent);
  const cwd = _text(metadata.cwd) || _text(row && row.source_channel);
  const branch = _text(metadata.branch) || _text(metadata.gitBranch);
  return JSON.stringify(['lin', source, session, agent, cwd, branch]);
}

// SQLite time values (https://www.sqlite.org/lang_datefunc.html#time_values): an UNZONED
// "YYYY-MM-DD HH:MM:SS[.fraction]" is UTC. `Date.parse` reads exactly that shape as LOCAL time, so
// the same two rows could order one way under TZ=UTC and the other way under TZ=America/Los_Angeles,
// and a value carrying an explicit Z/offset has to keep its real instant. This ONE parser is shared by
// the comparator and the eligibility twin, so JS ordering agrees with the SQL `julianday()` ordering
// the heads were already chosen with. Dates/other shapes and invalid input keep their previous
// semantics (`Date.parse`, else "no instant").
const SQLITE_UNZONED_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;

function parseSummaryTime(value) {
  const text = value === null || value === undefined ? '' : String(value).trim();
  if (!text) return Number.NEGATIVE_INFINITY;
  const unzoned = SQLITE_UNZONED_TIME_RE.exec(text);
  if (unzoned) {
    const fraction = unzoned[7] ? Math.round(Number(`0.${unzoned[7]}`) * 1000) : 0;
    return Date.UTC(
      Number(unzoned[1]), Number(unzoned[2]) - 1, Number(unzoned[3]),
      Number(unzoned[4]), Number(unzoned[5]), unzoned[6] ? Number(unzoned[6]) : 0, fraction,
    );
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * The one ordering rule for session summaries: timestamp first (LATEST FIRST, because the token
 * trimmer keeps the head and drops the tail), then a stable id tie. A later hand-off after a stop
 * therefore wins, and nothing infers that a stop means the task is complete.
 */
function compareSummaryOrder(a = {}, b = {}) {
  const ta = parseSummaryTime(a.timestamp);
  const tb = parseSummaryTime(b.timestamp);
  if (ta !== tb) return ta > tb ? -1 : 1;
  // The SQL rowid is the authoritative tie when both rows carry one (raw SELECT rows carry
  // `source_rowid`, projected rows carry `row_id`); a row without one falls back to its stable string
  // id, so the order stays deterministic and an absent id is never read as row 0.
  const ra = sqlRowIdOf(a);
  const rb = sqlRowIdOf(b);
  if (ra !== null && rb !== null && ra !== rb) return ra > rb ? -1 : 1;
  const ida = String(a.memory_id || a.summary_id || a.row_id || a.id || '');
  const idb = String(b.memory_id || b.summary_id || b.row_id || b.id || '');
  if (ida !== idb) return ida > idb ? -1 : 1;
  const sa = `${a.summary_type || a.memory_type || ''}\u0000${a.session_id || ''}`;
  const sb = `${b.summary_type || b.memory_type || ''}\u0000${b.session_id || ''}`;
  return sa === sb ? 0 : (sa > sb ? -1 : 1);
}

/**
 * One latest row per SOURCE-SESSION-AGENT-CWD-BRANCH lineage, rendered ahead of the historical
 * excerpts. A row whose authoritative identity is incomplete carries its stable id in the key, so
 * independent rows are never collapsed into each other (a missing `source` cannot make a journal and
 * a diary row of the same session disappear into one another).
 */
/** Is this summary row a journal/diary STATE (rather than an analysis/excerpt)? */
function isStateSummary(item) {
  const type = _text(item && (item.summary_type || item.memory_type));
  return CURRENT_STATE_MEMORY_TYPES.includes(type);
}

function summaryLineageKey(item, ordinal = 0, options = {}) {
  const source = _text(item.source);
  const session = canonicalSessionId(_text(item.session_id || item.sessionId), options && options.sessionAliases);
  if (source && session) {
    return JSON.stringify(['lin', source, session, _text(item.agent), _text(item.cwd), _text(item.branch)]);
  }
  // Incomplete identity: never collapse. A stable id keeps the SAME row's key stable across calls
  // (so an incremental merge can still fold it); with no stable id at all the ordinal keeps
  // identical empty keys apart instead of silently merging unrelated rows.
  const stable = _text(sqlRowIdOf(item) ?? item.memory_id ?? item.summary_id ?? item.id);
  return JSON.stringify(['row', stable || `#${ordinal}`, _text(item.memory_type || item.summary_type)]);
}

/**
 * Replace ONLY the session dimension of a lineage with its proved canonical root. The map
 * is the validated form of the CTM context-pack field (brain/session-summary-aliases.js); an absent
 * alias, a null/absent map or a map value that is not a non-empty string leaves the identity EXACTLY
 * as it was, so a caller without the option keeps byte-compatible behavior.
 */
function canonicalSessionId(session, sessionAliases) {
  if (!session || !(sessionAliases instanceof Map)) return session;
  const canonical = sessionAliases.get(session);
  return typeof canonical === 'string' && canonical ? canonical : session;
}

/**
 * Merge summaries from BOTH sides of a call (an existing pack and/or the freshly computed rows).
 * Journal/diary STATE rows are collapsed to ONE latest head per full lineage across everything seen,
 * states render first (newest first — the budget trimmer keeps the head), and every non-state
 * analysis/excerpt is retained after them. Rows whose identity is incomplete are isolated per row.
 * The optional third `options.sessionAliases` map canonicalizes the session dimension through the
 * CTM-proved map ONLY; source/agent/cwd/branch still separate lineages, and the rows themselves are
 * returned untouched (original ids, content and timestamp preserved).
 */
function mergeSessionSummaries(existing = [], incoming = [], options = {}) {
  const sessionAliases = options && options.sessionAliases instanceof Map && options.sessionAliases.size
    ? options.sessionAliases : null;
  const latest = new Map();
  const history = [];
  let ordinal = 0;
  const consider = (item) => {
    ordinal += 1;
    if (!isStateSummary(item)) { history.push(item); return; }
    const key = summaryLineageKey(item, ordinal, { sessionAliases });
    const previous = latest.get(key);
    if (!previous || compareSummaryOrder(previous, item) >= 0) latest.set(key, item);
  };
  for (const item of Array.isArray(existing) ? existing : []) consider(item);
  for (const item of Array.isArray(incoming) ? incoming : []) consider(item);
  return [...latest.values()].sort(compareSummaryOrder).concat(history.sort(compareSummaryOrder));
}

/**
 * The one CTM summary projection: existing fields preserved, plus the lineage fields (source/agent/
 * cwd/branch) and the stable id the merge needs. Callers must not re-implement it.
 */
function projectMemorySummaries(items) {
  return (Array.isArray(items) ? items : [])
    .map((item) => ({
      summary_type: String(item.memory_type || item.summary_type || 'session_memory'),
      session_id: String(item.session_id || item.sessionId || ''),
      timestamp: String(item.timestamp || ''),
      title: String(item.title || ''),
      content: String(item.content || item.summary || '').trim(),
      source: String(item.source || ''),
      agent: String(item.agent || ''),
      cwd: String(item.cwd || ''),
      branch: String(item.branch || item.gitBranch || ''),
      // The numeric SQL rowid keeps its own field (UUIDs must never take its place for the
      // newest-first tie); the stable id stays available as `memory_id`.
      row_id: sqlRowIdOf(item),
      memory_id: String(item.memory_id || item.id || ''),
    }))
    .filter((item) => item.content);
}

/**
 * The SQL rowid of a row that came out of the storage layer (`source_rowid` on a raw SELECT row,
 * `row_id` once projected), or null. Deliberately STRICT: `Number(null)`/`Number('')` are 0, which
 * would sort an absent id as if it were the very first row, so only a safe integer (or a digits-only
 * string) counts.
 */
function sqlRowIdOf(item) {
  const candidate = item === null || item === undefined ? null : (item.row_id ?? item.source_rowid);
  if (candidate === null || candidate === undefined) return null;
  if (typeof candidate === 'number') return Number.isSafeInteger(candidate) ? candidate : null;
  if (typeof candidate === 'string' && /^\d+$/.test(candidate)) {
    const numeric = Number(candidate);
    return Number.isSafeInteger(numeric) ? numeric : null;
  }
  return null;
}

/** `provider:session:…` -> `provider:session`, or the value itself when it has no such shape. */
function sourceIdSession(sourceId = '') {
  const parts = String(sourceId).split(':');
  if (parts.length <= 2) return String(sourceId || '');
  return parts.slice(0, 2).join(':');
}

/**
 * The auto-context summary read (extracted from mcp-server.js so the wire stays one call): named
 * sessions resolve the latest state per lineage in SQL; without aliases the caller's query text
 * identifies the lineages and the latest state of each comes back. Both arms read CURRENT state
 * before any limit, and both keep generic memories out of the summary projection.
 */
function contextMemorySummaries({ brain, session_ids, query, task, limit = 50 } = {}) {
  const aliases = normalizeAliases(Array.isArray(session_ids) ? session_ids : String(session_ids || '').split(','));
  const phrase = String(query || task || '').trim();
  const capped = Math.max(1, Number(limit) || 50);
  // BOTH arms select STATE ONLY inside SQL, before their limit: the named-session read partitions on
  // the state-pair rows, and the unscoped read runs the query tokenizer through the same CTE with
  // `stateOnly`, so a flood of generic matches can never starve a journal head out of the summary.
  const rows = aliases.length
    ? (typeof brain?.getSessionMemorySummaries === 'function'
      ? (brain.getSessionMemorySummaries(aliases, { limit: capped, current_state: true }) || [])
      : [])
    : stateOnlySummariesForQuery(brain, phrase, capped);
  return rows
    .filter((memory) => isEligibleCurrentRow(memory))
    .sort(compareSummaryOrder)
    .slice(0, capped)
    .map((memory) => {
      const metadata = parseMetadata(memory) || {};
      return {
        memory_id: memory.id,
        memory_type: memory.memory_type,
        session_id: metadata.sessionId || metadata.sourceId || memory.subject || sourceIdSession(memory.source_id),
        timestamp: memory.timestamp || '',
        content: String(memory.content || ''),
        archived_at: memory.archived_at || null,
        superseded_by: metadata.superseded_by || '',
        // The lineage fields travel with the summary so two agents/branches in one session are
        // never collapsed into each other by the context pack's own de-duplication, and the SQL rowid
        // carries the authoritative newest-first tie-break into the merge.
        source: memory.source || '',
        agent: metadata.agent || '',
        cwd: metadata.cwd || memory.source_channel || '',
        branch: metadata.branch || metadata.gitBranch || '',
        row_id: memory.source_rowid ?? null,
      };
    });
}

/** State-only SQL selection for a free-text query (no generic rows can consume the cap). */
function stateOnlySummariesForQuery(brain, phrase, limit) {
  if (!phrase || typeof brain?.getDb !== 'function') return [];
  const searchTerms = memoryQueryTerms(phrase, undefined);
  if (!searchTerms.length) return [];
  // A real storage failure PROPAGATES to the caller's degraded handling; it is never reported as an
  // empty (healthy-looking) summary. Only a brain object that does not expose the read at all is
  // treated as "this read contributes nothing".
  const db = brain.getDb();
  if (!db) return [];
  return searchCurrentState(db, { searchTerms, limit, stateOnly: true }) || [];
}

module.exports = {
  CURRENT_STATE_POLICY_VERSION,
  CURRENT_STATE_SOURCES,
  CURRENT_STATE_MEMORY_TYPES,
  DURABLE_CONVERSATIONAL_KINDS,
  LEGACY_CODING_SOURCES,
  isEligibleCurrentRow,
  isStateSummary,
  isStatePair,
  // The spelling-list shapers the residual readers in brain/memories.js build from, so the
  // "which spellings, and how are they written into SQL" decision has ONE home.
  sourceSpellings,
  sourcePredicate,
  partialIndexPin,
  codingSessionExclusion,
  // The ONE quoting site — refuses a value that is not a brand spelling.
  quoteBrandLiteral,
  MEMORY_STOPWORDS,
  memoryQueryTerms,
  lineageKeyOf,
  parseMetadata,
  searchCurrentState,
  searchCurrentStateRecallHints,
  latestStateForSessions,
  sessionMemorySummaryRows,
  normalizeAliases,
  compareSummaryOrder,
  parseSummaryTime,
  mergeSessionSummaries,
  summaryLineageKey,
  projectMemorySummaries,
  contextMemorySummaries,
};

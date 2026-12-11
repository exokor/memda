'use strict';

// The read-only measurement helpers behind two scripts —
//
//   packages/agent/bin/writing-inventory.js      one line per store: rows, live, newest, the
//                                        writing notes by surface/origin/status, the last job run,
//                                        and the turn-route ledger's counts (--ctm).
//   packages/agent/bin/style-list-replay.js  every hand-written list replayed over the owner's
//                                        own text (no list decides a verdict unmeasured).
//
// READ-ONLY BY CONSTRUCTION. Every function here takes an ALREADY-OPEN handle and only reads
// through it: no prepared statement in this module writes, and no PRAGMA is ever issued, so
// `journal_mode` is never changed and the file's bytes are untouched. This module opens
// NO database and constructs NO driver object — the handle comes from the caller, which is also
// what keeps the tests free of a process spawn and away from the live brain, and what keeps
// the module out of the stabilization registry (an unregistered sqlite-opener surface is a
// release-ownership violation): the two CLIs open their own handle through
// `bin/memory-usage-report.js`'s exported `openReadonly` (the `bin/router-eval.js` pattern).
//
// NO ROW TEXT IS EVER EMITTED. Counts, keys, statuses, dates, list names and shares only: a note's
// summary/body/object and a population's text never leave these functions. A missing table
// or column degrades to `null` and renders `-`; it is never a throw.
//
// WHERE A QUERY MAY LIVE. The `knowledge` table is read only from the storage layer, and
// `tests/knowledge-read-bounds.test.js` enforces that with a static line scan of every `.js` file
// under `packages/agent/` (it flags each line that reads that table unqualified) — the `bin/` and `packages/shared/`
// prefixes are permitted, `lib/` is not. So the one notes query of this feature (the agent-memory
// writing notes) lives in `bin/writing-inventory.js` and its result is INJECTED here as
// `writingNotes`; this module never queries that table.

const DEFAULT_CHAT_LIMIT = 2000;

// --- schema probes ---------------------------------------------------------------------------

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false; // expected: an unreadable or schema-less file has no such table — the caller renders '-'
  }
}

/**
 * The column names of `table`, read from a zero-row prepared statement (`columns()` — no PRAGMA,
 * which is what keeps this module from ever touching journal_mode). `null` when the table is absent.
 * Callers pass literals only.
 */
function columnsOf(db, table) {
  try {
    return new Set(db.prepare(`SELECT * FROM "${table}" LIMIT 0`).columns().map((column) => column.name));
  } catch {
    return null; // expected: the table is absent or unreadable — the caller renders '-'
  }
}

function columnExists(db, table, column) {
  const columns = columnsOf(db, table);
  return Boolean(columns && columns.has(column));
}

// --- read helpers ----------------------------------------------------------------------------

/** A count that degrades to 0 rather than throwing (the caller decides what a 0 means). */
function countRows(db, sql, params = []) {
  const row = db.prepare(sql).get(...params);
  return row ? Number(row.n) || 0 : 0;
}

/** A single scalar, or `null` when there is no row / the value is NULL. */
function scalarOf(db, sql, params = []) {
  const row = db.prepare(sql).get(...params);
  if (!row) return null;
  const value = row.v;
  return value === null || value === undefined ? null : value;
}

/** Every row, or `null` when THIS query fails (a missing table/column/JSON function). */
function rowsOrNull(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return null; // expected: an older or partial database fails one section — it renders '-', never a throw
  }
}

// A JSON path read that is safe on malformed/NULL metadata: json_extract() on non-JSON text errors,
// so the value is gated by json_valid() first (NULL stays NULL).
function jsonPath(column, path) {
  return `json_extract(CASE WHEN json_valid(${column}) THEN ${column} END, '${path}')`;
}

function countsByKey(rows) {
  if (!rows) return null;
  const out = {};
  for (const row of rows) out[String(row.k)] = Number(row.n) || 0;
  return out;
}

function groupCounts(db, sql, params = []) {
  return countsByKey(rowsOrNull(db, sql, params));
}

// --- Stores the inventory reports -------------------------------------------------------

const WRITING_MEMORY_TYPES = Object.freeze([
  'writing_exemplar',
  'writing_rule',
  'writing_pair',
  'writing_profile',
  'writing_scorer',
]);

// An agent-memory note of type 'writing' is one `knowledge` row whose
// metadata_json.agent_memory carries `type` — see bin/writing-inventory.js's `writingNoteStats`,
// which holds that table's only query (the read-bounds guard above). The type does not exist on
// this branch yet, so the count is 0; the query must simply not fail either way.
const EMPTY_WRITING_NOTES = Object.freeze({
  rows: null, live: null, newest: null, surface: null, origin: null, status: null,
});

// The owner's own sent rows, by surface. Each entry is one store.
const OWNER_SENT_SURFACES = Object.freeze([
  { key: 'chat', where: "source = 'slack' AND memory_type = 'message_sent'" },
  { key: 'email', where: "memory_type = 'email_sent'" },
  { key: 'text', where: "source IN ('imessage','sms') AND memory_type = 'message_sent'" },
  { key: 'document', where: "memory_type = 'drive_doc_chunk'" },
]);

// The writing-rules job's own record of its last run.
const WRITING_RULES_LAST_RUN_KEY = 'writing-rules:last_run';

function memoryTypeStats(db, memoryType) {
  const where = 'FROM memories WHERE memory_type = ?';
  return {
    rows: countRows(db, `SELECT COUNT(*) AS n ${where}`, [memoryType]),
    live: countRows(db, `SELECT COUNT(*) AS n ${where} AND archived_at IS NULL`, [memoryType]),
    newest: scalarOf(db, `SELECT MAX(timestamp) AS v ${where}`, [memoryType]),
  };
}

/** pair rows also break down by their metadata's `register` and `split`. */
function writingPairStats(db, memoryType) {
  const stats = memoryTypeStats(db, memoryType);
  const group = (path) => groupCounts(db,
    `SELECT COALESCE(${jsonPath('metadata', path)}, '-') AS k, COUNT(*) AS n FROM memories WHERE memory_type = ? GROUP BY k ORDER BY n DESC, k`,
    [memoryType]);
  return { ...stats, register: group('$.register'), split: group('$.split') };
}

function ownerSentStats(db) {
  const out = {};
  for (const surface of OWNER_SENT_SURFACES) {
    out[surface.key] = {
      rows: countRows(db, `SELECT COUNT(*) AS n FROM memories WHERE ${surface.where}`),
      live: countRows(db, `SELECT COUNT(*) AS n FROM memories WHERE ${surface.where} AND archived_at IS NULL`),
      newest: scalarOf(db, `SELECT MAX(timestamp) AS v FROM memories WHERE ${surface.where}`),
    };
  }
  return out;
}

function lastRun(db, key = WRITING_RULES_LAST_RUN_KEY) {
  if (!tableExists(db, 'kv_store')) return null;
  return scalarOf(db, 'SELECT value AS v FROM kv_store WHERE key = ?', [key]);
}

/**
 * The brain half of the inventory. `db` is an open handle (the caller owns it); `path` is only a label.
 *
 * `writingNotes` is the pre-computed writing-notes section: the `knowledge` query lives in
 * bin/writing-inventory.js (see the module header), and its result is passed in here. Left out
 * (or null) the section renders `-`, exactly like a missing table.
 *
 * @returns {object} a plain, JSON-serializable object — never any row text.
 */
function collectBrainInventory(db, { path = null, writingNotes = null } = {}) {
  const memories = {};
  for (const memoryType of WRITING_MEMORY_TYPES) {
    memories[memoryType] = memoryType === 'writing_pair'
      ? writingPairStats(db, memoryType)
      : memoryTypeStats(db, memoryType);
  }
  return {
    path,
    memories,
    writing_notes: writingNotes || EMPTY_WRITING_NOTES,
    owner_sent: tableExists(db, 'memories') ? ownerSentStats(db) : {
      chat: { rows: null, live: null, newest: null },
      email: { rows: null, live: null, newest: null },
      document: { rows: null, live: null, newest: null },
    },
    last_run: lastRun(db),
  };
}

// --- the turn-route ledger (CTM's task-manager.db, read-only) --------------------------------

const CTM_COLUMNS = Object.freeze(['sink_surface', 'deny_reasons_json']);

/** Sum the per-reason counters of every `deny_reasons_json` value; `null` when the column is absent. */
function sumDenyReasons(db, column) {
  const rows = rowsOrNull(db, `SELECT ${column} AS v FROM turn_routes WHERE ${column} IS NOT NULL`);
  if (!rows) return null;
  const totals = {};
  for (const row of rows) {
    let parsed;
    try {
      parsed = JSON.parse(String(row.v));
    } catch {
      continue; // expected: a row whose counters are not JSON contributes nothing — never a throw
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    for (const [reason, count] of Object.entries(parsed)) {
      const value = Number(count);
      if (!Number.isFinite(value)) continue;
      totals[reason] = (totals[reason] || 0) + value;
    }
  }
  return totals;
}

/**
 * The `turn_routes` half of the inventory. A missing table or missing column renders `-` (null), never an
 * error. `db` is an open handle (the caller owns it); `path` is only a label.
 */
function collectCtmInventory(db, { path = null } = {}) {
  const base = {
    path,
    available: false,
    by_label: null,
    both_halves: null,
    sink_calls: null,
    sink_denied: null,
    check_calls: null,
    sink_surface: null,
    deny_reasons: null,
  };
  if (!db || typeof db.prepare !== 'function' || !tableExists(db, 'turn_routes')) return base;
  const columns = columnsOf(db, 'turn_routes') || new Set();
  const has = (name) => columns.has(name);
  return {
    ...base,
    available: true,
    by_label: groupCounts(db, "SELECT COALESCE(label, '-') AS k, COUNT(*) AS n FROM turn_routes GROUP BY k ORDER BY n DESC, k"),
    both_halves: countRows(db, "SELECT COUNT(*) AS n FROM turn_routes WHERE v1_family IS NOT NULL AND tools_json <> '{}'"),
    sink_calls: countRows(db, 'SELECT COALESCE(SUM(sink_calls), 0) AS n FROM turn_routes'),
    sink_denied: countRows(db, 'SELECT COALESCE(SUM(sink_denied), 0) AS n FROM turn_routes'),
    check_calls: countRows(db, 'SELECT COALESCE(SUM(check_calls), 0) AS n FROM turn_routes'),
    sink_surface: has(CTM_COLUMNS[0])
      ? groupCounts(db, "SELECT COALESCE(sink_surface, '-') AS k, COUNT(*) AS n FROM turn_routes GROUP BY k ORDER BY n DESC, k")
      : null,
    deny_reasons: has(CTM_COLUMNS[1]) ? sumDenyReasons(db, CTM_COLUMNS[1]) : null,
  };
}

// --- text rendering (counts only) ------------------------------------------------------------

const MISSING = '-';

function show(value) {
  return value === null || value === undefined || value === '' ? MISSING : String(value);
}

function showMap(map) {
  if (!map) return MISSING;
  const keys = Object.keys(map);
  if (!keys.length) return MISSING;
  return keys.map((key) => `${key}:${map[key]}`).join(',');
}

function statsLine(label, stats, render) {
  // `stats || {}` so a partially-populated inventory object renders `-` instead of throwing.
  return `  ${label.padEnd(34)} ${render(stats || {})}`;
}

function storeLine(label, stats) {
  return statsLine(label, stats, (s) => `rows=${show(s.rows)} live=${show(s.live)} newest=${show(s.newest)}`);
}

/** The stored last-run record as an object, or null — a missing/foreign value renders `-`, never throws. */
function parseRunRecord(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: a value that is not JSON contributes no eval line — never a throw
  }
}

/** `mean=… ci95=[…,…]` for one recorded chrF delta, or `-`. Numbers only, never any text. */
function showDelta(delta) {
  if (!delta || typeof delta !== 'object') return MISSING;
  const ci = Array.isArray(delta.ci95) ? delta.ci95 : [];
  return `mean=${show(delta.mean)} ci95=[${show(ci[0])},${show(ci[1])}]`;
}

/** `judge` or `judge/verdict` from a recorded voice block, or `-` when the run recorded none. */
function showVoice(voice) {
  if (!voice || typeof voice !== 'object' || voice.judge == null) return MISSING;
  return voice.verdict ? `${show(voice.judge)}/${show(voice.verdict)}` : show(voice.judge);
}

/**
 * One line per recorded surface, holding the
 * numbers the daily job recorded — the two chrF deltas with the voice verdict and the noise share
 * BESIDE them. Labels and numbers only; a record with no `surfaces` block (or no eval for
 * a surface) renders nothing at all, so an older record prints exactly as it did before.
 */
function evalLines(lastRun) {
  const record = parseRunRecord(lastRun);
  const surfaces = record && record.surfaces && typeof record.surfaces === 'object' ? record.surfaces : null;
  if (!surfaces) return [];
  const lines = [];
  for (const surface of Object.keys(surfaces)) {
    const evaluation = surfaces[surface] && surfaces[surface].eval ? surfaces[surface].eval : null;
    if (!evaluation) continue;
    lines.push(statsLine(`eval ${surface}`, evaluation, (s) => (s.error
      ? `error=${show(s.error)}`
      : `chrf=${showDelta(s.pairs_vs_neutral)} rules=${showDelta(s.rules_vs_pairs)}`
        + ` voice=${showVoice(s.voice)} noise_share=${show(s.noise_share)} gate=${show(s.gate)}`)));
  }
  return lines;
}

function renderBrainText(inventory) {
  const lines = [`brain ${show(inventory.path)}`];
  for (const memoryType of WRITING_MEMORY_TYPES) {
    const stats = inventory.memories[memoryType];
    if (memoryType === 'writing_pair') {
      lines.push(statsLine(`memories ${memoryType}`, stats,
        (s) => `rows=${show(s.rows)} live=${show(s.live)} newest=${show(s.newest)} register=${showMap(s.register)} split=${showMap(s.split)}`));
    } else {
      lines.push(storeLine(`memories ${memoryType}`, stats));
    }
  }
  const notes = inventory.writing_notes;
  lines.push(statsLine('knowledge writing', notes,
    (s) => `rows=${show(s.rows)} live=${show(s.live)} newest=${show(s.newest)} surface=${showMap(s.surface)} origin=${showMap(s.origin)} status=${showMap(s.status)}`));
  for (const surface of OWNER_SENT_SURFACES) {
    lines.push(storeLine(`owner-sent ${surface.key}`, inventory.owner_sent[surface.key]));
  }
  lines.push(statsLine(`kv ${WRITING_RULES_LAST_RUN_KEY}`, { value: inventory.last_run }, (s) => `value=${show(s.value)}`));
  // The recorded eval of each surface, with the voice verdict and the noise share beside the
  // chrF deltas (the record itself stays one raw kv value above, so nothing that reads it changes).
  lines.push(...evalLines(inventory.last_run));
  return lines;
}

function renderCtmText(inventory) {
  const lines = [`ctm ${show(inventory.path)}`];
  lines.push(statsLine('turn_routes by label', inventory, (s) => `counts=${showMap(s.by_label)}`));
  lines.push(statsLine('turn_routes both-halves', inventory, (s) => `rows=${show(s.both_halves)}`));
  lines.push(statsLine('turn_routes sums', inventory,
    (s) => `sink_calls=${show(s.sink_calls)} sink_denied=${show(s.sink_denied)} check_calls=${show(s.check_calls)}`));
  lines.push(statsLine('turn_routes by sink_surface', inventory, (s) => `counts=${showMap(s.sink_surface)}`));
  lines.push(statsLine('turn_routes deny_reasons', inventory, (s) => `counts=${showMap(s.deny_reasons)}`));
  return lines;
}

/** One line per store, no row text. */
function renderInventoryText(inventory) {
  const lines = renderBrainText(inventory.brain);
  if (inventory.ctm) lines.push(...renderCtmText(inventory.ctm));
  return `${lines.join('\n')}\n`;
}

// --- The hand-written lists replayed over the owner's own text -------------------------

// The four populations. Owner chat is bounded by `--limit` (newest first); the other
// three are read whole because they are already small by construction.
const POPULATIONS = Object.freeze([
  { key: 'owner_chat', label: 'owner chat' },
  { key: 'owner_email', label: 'owner email' },
  { key: 'edit_pair_agent_side', label: 'agent side of edit pairs' },
  { key: 'writing_exemplar', label: 'examples sent from drafts' },
]);

const NONEMPTY = 'content IS NOT NULL AND content <> \'\'';

/** The texts of the four populations. INTERNAL: the result carries row text and is never rendered. */
function gatherPopulations(db, { limit = DEFAULT_CHAT_LIMIT } = {}) {
  const texts = (sql, params = []) => (rowsOrNull(db, sql, params) || []).map((row) => String(row.v));
  const bounded = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_CHAT_LIMIT;
  return {
    owner_chat: texts(`SELECT content AS v FROM memories WHERE source = 'slack' AND memory_type = 'message_sent' AND ${NONEMPTY} ORDER BY timestamp DESC, id DESC LIMIT ${bounded}`),
    owner_email: texts(`SELECT content AS v FROM memories WHERE memory_type = 'email_sent' AND ${NONEMPTY}`),
    // The AGENT side of a real pair is the neutral draft it wrote: metadata.neutral (the row's
    // `content` is the owner's own version — packages/agent/memory/writing-pairs.js).
    edit_pair_agent_side: texts(`SELECT ${jsonPath('metadata', '$.neutral')} AS v FROM memories WHERE memory_type = 'writing_pair' AND json_valid(metadata) AND ${jsonPath('metadata', '$.origin')} IN ('edit', 'correction')`),
    writing_exemplar: texts(`SELECT content AS v FROM memories WHERE memory_type = 'writing_exemplar' AND ${NONEMPTY}`),
  };
}

// --- list matching ----------------------------------------------------------------------------

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Mirrors packages/agent/lib/writing-check.js's own whole-phrase matcher (`phraseSource`, not exported): a
// phrase never fires glued to another letter/digit on either side, so "leverage" is not "leveraged".
function phrasePattern(phrase) {
  return `(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}])`;
}

function compileRegex(regex) {
  return new RegExp(regex.source, regex.flags.replace('g', ''));
}

function compilePhrases(phrases) {
  return phrases.map((phrase) => new RegExp(phrasePattern(phrase), 'iu'));
}

/**
 * Describe ONE imported list. The shape decides the matcher — the list itself is never re-typed:
 *   Array<string>            literal phrases (whole-phrase, case-insensitive)
 *   Array<{source:string}>   compiled pattern sources (the AI_ISM_PATTERNS shape)
 *   RegExp                   one pattern
 *   Set<string>              literal words
 *   object of RegExp         a named keyword map (the GENRE_KEYWORDS shape)
 * @returns {{kind:string, entries:number, test:(text:string)=>boolean}}
 */
function describeList(list) {
  if (list instanceof RegExp) {
    const regex = compileRegex(list);
    return { kind: 'regex', entries: 1, test: (text) => regex.test(String(text ?? '')) };
  }
  if (list instanceof Set) {
    const patterns = compilePhrases([...list]);
    return { kind: 'words', entries: list.size, test: (text) => patterns.some((regex) => regex.test(String(text ?? ''))) };
  }
  if (Array.isArray(list)) {
    if (list.every((entry) => typeof entry === 'string')) {
      const patterns = compilePhrases(list);
      return { kind: 'phrases', entries: list.length, test: (text) => patterns.some((regex) => regex.test(String(text ?? ''))) };
    }
    const patterns = list
      .filter((entry) => entry && typeof entry.source === 'string')
      .map((entry) => new RegExp(entry.source, 'iu'));
    return { kind: 'patterns', entries: list.length, test: (text) => patterns.some((regex) => regex.test(String(text ?? ''))) };
  }
  if (list && typeof list === 'object') {
    const patterns = Object.values(list).filter((value) => value instanceof RegExp).map(compileRegex);
    const names = Object.keys(list);
    return { kind: 'keyword_map', entries: names.length, test: (text) => patterns.some((regex) => regex.test(String(text ?? ''))) };
  }
  return { kind: 'unknown', entries: 0, test: () => false };
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

/**
 * For every list: its entry count and, per population, how many TEXTS it matches and that share.
 * `lists` is a map of name -> the value imported from its source module.
 */
function replayLists(db, { lists = {}, limit = DEFAULT_CHAT_LIMIT } = {}) {
  const populations = gatherPopulations(db, { limit });
  const totals = {};
  for (const population of POPULATIONS) totals[population.key] = populations[population.key].length;
  const out = { limit, populations: totals, lists: {} };
  for (const [name, list] of Object.entries(lists)) {
    const compiled = describeList(list);
    const stats = {};
    for (const population of POPULATIONS) {
      const texts = populations[population.key];
      let matched = 0;
      for (const text of texts) if (compiled.test(text)) matched += 1;
      stats[population.key] = { total: texts.length, matched, share: texts.length ? round4(matched / texts.length) : 0 };
    }
    out.lists[name] = { kind: compiled.kind, entries: compiled.entries, populations: stats };
  }
  return out;
}

function renderReplayText(replay) {
  const lines = [`chat limit ${replay.limit}`];
  lines.push(`  ${'populations'.padEnd(34)} ${POPULATIONS.map((p) => `${p.key}=${show(replay.populations[p.key])}`).join(' ')}`);
  for (const [name, entry] of Object.entries(replay.lists)) {
    lines.push(`${name} entries=${entry.entries} kind=${entry.kind}`);
    for (const population of POPULATIONS) {
      const stats = entry.populations[population.key];
      const pct = stats.total ? `${((stats.matched / stats.total) * 100).toFixed(1)}%` : '0.0%';
      lines.push(`  ${population.label.padEnd(34)} matched=${stats.matched}/${stats.total} (${pct})`);
    }
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  DEFAULT_CHAT_LIMIT,
  tableExists,
  columnsOf,
  columnExists,
  // The generic read helpers, exported so the one `knowledge` query (bin/writing-inventory.js) uses
  // these definitions rather than a second copy of the JSON-path / count / group SQL.
  countRows,
  scalarOf,
  groupCounts,
  jsonPath,
  WRITING_MEMORY_TYPES,
  EMPTY_WRITING_NOTES,
  WRITING_RULES_LAST_RUN_KEY,
  OWNER_SENT_SURFACES,
  POPULATIONS,
  collectBrainInventory,
  collectCtmInventory,
  renderInventoryText,
  gatherPopulations,
  describeList,
  replayLists,
  renderReplayText,
};

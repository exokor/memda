'use strict';

// The DEFAULT reader behind `lib/program/lane-outcome.js`'s `deps.readLaneCost` seam — the lane's REAL
// money, over its whole session tree, read from the usage ledger (`<dataDir>/usage.db`).
//
// WHY IT EXISTS. A lane's money has to be attributable per role so routing can be decided on COST: the
// usage ledger's `cost_usd_*` columns are what this module makes real.
//
// THE SESSION TREE. A lane's money is its lead session (`lane.ctmSessionId`) PLUS every
// session it delegated to and every session the review flow launched FOR THE SAME TICKET:
//   * lead      -- the lane's own CTM session;
//   * workers   -- every `worker_sessions` row whose `parent_ctm_session_id` chain reaches the lead
//                  (the delegation record CTM keeps), at any depth;
//   * review    -- `lane_final_reviews.worker_ctm_session_id` for this ticket (the final reviewer);
//   * takeover  -- the fresh-takeover worker for this ticket (`activeTakeover`, READ-ONLY import).
// A session belongs to exactly ONE part; review/takeover win over workers, so a reviewer or takeover
// worker that is ALSO a descendant of the lead is counted once, under its true role (isolation:
// a worker of ANOTHER lane, and another ticket's reviewer, are never in this tree).
//
// THE ROLE SPLIT IS BY MODEL, THROUGH THE REPO'S ONE MODEL IDENTITY. Each call's `cost_micros` is
// summed per (part, model), then folded:
//   * `strong`  -- rows whose CANONICAL model equals the marker's canonical `strongModel`;
//   * `economy` -- rows whose canonical model equals the canonical `economyModel`;
//   * `other`   -- any other canonical model: it counts in the TOTAL and is reported as `other`, but is
//                  never attributed to the strong or economy role (and never to a session part — the five
//                  breakdown numbers `{lead, workers, review, takeover, other}` partition the total).
//
// WHY CANONICAL, NOT EXACT. A model id may be spelled several ways
// (`vendor-model-v4p1-x` / `vendor/vendor-model-v4.1-x` / `Big-Model-5-5` / `big-model-5-5[1m]`,
// the last being the staffing id's context suffix). Exact string equality would drop every
// differently-spelled pair dollar into `other` and make the strong/economy split — and the ROI built on
// it — wrong. Both sides are therefore reduced through `canonicalModel` below before comparison, so a
// spelling difference is not a role difference. A DIFFERENT VERSION is still a different model
// (`vendor-model-v4-x` never matches `vendor-model-v4p1-x`).
//
// HOW IT READS. CTM session ids are NOT the ledger's `session_id` (that is the PROVIDER session id --
// the root transcript uuid of the first harness, the root thread id of the second, or, for dsh, the CTM
// id itself). The reader therefore maps each CTM session to its provider roots through `agent_sessions`
// (a bounded, column-presence-guarded read) and queries the union, plus the CTM id itself. The ledger is
// opened READONLY and closed immediately; every failure is a typed `read` code, never a throw, so a lane
// end can never be failed by cost accounting (the same rule the whole ledger keeps).
//
// NO MAIN-THREAD SYNC GIT AND NO PROCESS. The only I/O is one bounded readonly sqlite open and a
// handful of small SELECTs on the caller's own core handle plus that usage handle; the tree walk is a
// single recursive CTE (`bin/main-thread-lint.js` stays green: no fs sync call, no child process, no
// `getDb().prepare(`).

const path = require('node:path');

// READ-ONLY import (the rule): fresh-takeover owns the takeover record; this module only reads
// the one durable row it exposes.
const { activeTakeover } = require('../lane-review/fresh-takeover');
// READ-ONLY import: the repo's ONE model-facts canonicalization (lower-case + trim, strip a bracketed
// tag such as `[1m]`, strip an `@default`/`@latest` suffix, strip a leading provider segment such as
// `vendor/`). CTM keeps its own dependency-free copy of Memda's rules, shared with the model-facts
// registry; this module only reads it, so the two can never drift into two different notions of "which
// model is this".
const { canonicalModelFactsId } = require('../model-facts-id');

// The `counts_json.cost.read` vocabulary: the schema version, the part names and the four
// reasons a reading can be missing or refused.
const COST_SCHEMA_VERSION = 1;
const SOURCE = 'usage_ledger';
const PART_NAMES = Object.freeze(['lead', 'workers', 'review', 'takeover']);
const READ_OK = 'ok';
const READ_NO_USAGE_DB = 'no_usage_db';
const READ_NO_SESSIONS = 'no_sessions';
const READ_READ_FAILED = 'read_failed';

// The recursive descendant walk of the lane lead — the SAME shape lib/lane-trial/escalation-inputs.js
// uses (a `UNION` dedupes, so a cycle terminates). The lead itself is not in the result: it is the
// anchor, and its own cost is the `lead` part.
const DESCENDANT_SQL = `WITH RECURSIVE tree (ctm_session_id) AS (
    SELECT ctm_session_id FROM worker_sessions WHERE parent_ctm_session_id = ?
    UNION
    SELECT w.ctm_session_id FROM worker_sessions w JOIN tree t ON w.parent_ctm_session_id = t.ctm_session_id
  )
  SELECT ctm_session_id FROM tree`;

// Provider roots per CTM session are bounded: a session with a pathological mapping cannot turn one
// lane end into an unbounded read.
const MAX_PROVIDER_SESSIONS = 64;

/** A trimmed non-empty string, or '' — a session id is only real when it carries one. */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

// The version separator: one version is spelled `v4.1` in one place and `v4p1` in another, so `.` is
// made canonical. Anchored between two digits, so it can only touch a version — a `p` that is part of a
// name (`wp10-economy-model`) is left alone, and a DIFFERENT version (`v4` vs `v4p1`) still differs.
const VERSION_SEPARATOR_RE = /(\d)p(\d)/g;

/**
 * The ONE model identity this module compares on. `canonicalModelFactsId` (the repo's shared
 * canonicalizer) lower-cases and trims, strips a bracketed context tag (`big-model-5-5[1m]` →
 * `big-model-5-5`), strips an `@default`/`@latest` suffix, and strips a leading provider segment
 * (`vendor/vendor-model-v4.1-x` → `vendor-model-v4.1-x`); the version-separator step then folds the
 * `p` spelling onto the `.` one (`vendor-model-v4p1-x` → `vendor-model-v4.1-x`). Returns '' for an
 * absent/blank id, which never equals a real model (the caller's pair guard already requires one).
 *
 * @param {string} id a ledger `model`, or a marker `strongModel`/`economyModel`
 * @returns {string}
 */
function canonicalModel(id) {
  const base = canonicalModelFactsId(id);
  return base ? base.replace(VERSION_SEPARATOR_RE, '$1.$2') : '';
}


/** Dollars from micros, rounded to 4 dp so a float sum is stable and two reads are byte-identical. */
function toUsd(micros) {
  const value = Number(micros);
  return Math.round((Number.isFinite(value) ? value / 1e6 : 0) * 1e4) / 1e4;
}

/** One injected read that never throws: a refusal is "no reading" (REPORT: the caller's own message). */
function callSafely(fn) {
  try {
    return fn();
  } catch {
    return null; // expected: a refusing reader is "no reading", never a failed lane end
  }
}

/** `db.prepare(sql).all(...)` rows, or `[]` — a missing table is an empty part, not a hard failure. */
function rowsOf(db, sql, ...params) {
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    return db.prepare(sql).all(...params) || [];
  } catch {
    return []; // expected: a core handle without this table simply has no rows (a missing part)
  }
}

/** The column names of `table`, or an empty set when the table (or handle) is absent. */
function columnsOf(db, table) {
  if (!db || typeof db.prepare !== 'function') return new Set();
  const rows = callSafely(() => db.prepare(`PRAGMA table_info(${table})`).all());
  return new Set((Array.isArray(rows) ? rows : []).map((row) => row && row.name).filter(Boolean));
}

/**
 * The lane's session tree: the lead plus `[{session, part}]` for every OTHER session, each
 * assigned exactly ONE part. Precedence is review > takeover > workers, so a reviewer or takeover
 * worker that is also a descendant of the lead is counted once, under its true role. Pure over the
 * caller's core handle; a missing table is an empty part.
 *
 * @param {object} db the caller's open core handle
 * @param {object} lane the lane row (camelCase, from lib/program/store-read.js#getLane)
 * @param {{ticketId?:string}} [deps]
 * @returns {{lead:string, sessions:Array<{session:string, part:string}>}}
 */
function resolveSessionTree(db, lane, deps = {}) {
  const lead = nonEmpty(lane && (lane.ctmSessionId || lane.ctm_session_id));
  const ticketId = nonEmpty(deps.ticketId) || nonEmpty(lane && (lane.ticketId || lane.ticket_id));
  const part = new Map(); // session -> part; later writes win (precedence below)

  // workers: every descendant of the lead (the delegation record CTM keeps).
  if (lead) {
    for (const row of rowsOf(db, DESCENDANT_SQL, lead)) {
      const id = nonEmpty(row && row.ctm_session_id);
      if (id && id !== lead) part.set(id, 'workers');
    }
  }
  // takeover: the fresh-takeover worker for THIS ticket (read-only import; never throws).
  if (ticketId) {
    const active = callSafely(() => activeTakeover(db, ticketId));
    const id = nonEmpty(active && active.worker_ctm_session_id);
    if (id && id !== lead) part.set(id, 'takeover');
  }
  // review: this ticket's final reviewer sessions — wins over the other two roles.
  if (ticketId) {
    for (const row of rowsOf(db, 'SELECT worker_ctm_session_id FROM lane_final_reviews WHERE ticket_id = ?', String(ticketId))) {
      const id = nonEmpty(row && row.worker_ctm_session_id);
      if (id && id !== lead) part.set(id, 'review');
    }
  }

  const sessions = [];
  if (lead) sessions.push({ session: lead, part: 'lead' });
  for (const [session, role] of part) sessions.push({ session, part: role });
  return { lead, sessions };
}

/**
 * The PROVIDER session ids whose ledger rows belong to one CTM session — the `agent_sessions` mapping
 * (the same roots lib/usage-ledger/read.js#resolveScope walks), bounded and column-presence-guarded.
 * A core handle without `agent_sessions` (or without the CTM columns) maps nothing; the caller always
 * also queries the CTM id itself, so a dsh session (whose ledger `session_id` IS the CTM id) is read.
 *
 * The harness NAMES this reads by are NOT this module's to hold (it names no vendor or product): the
 * caller passes them through `providerRootAgents`, and they are BOUND as parameters,
 * never spliced into the SQL. An absent or empty list maps nothing (the same typed no-data path as the
 * other guards here), so a caller that supplies no list reads only the CTM id itself.
 *
 * @param {object} db the caller's core handle
 * @param {string} ctmSessionId the CTM session id
 * @param {string[]} providerRootAgents the harness names whose provider roots count (bound, lower-cased)
 * @returns {string[]}
 */
function providerSessionsOf(db, ctmSessionId, providerRootAgents) {
  const agents = (Array.isArray(providerRootAgents) ? providerRootAgents : [])
    .map((name) => nonEmpty(name).toLowerCase()).filter(Boolean);
  if (!agents.length) return [];
  const cols = columnsOf(db, 'agent_sessions');
  if (!cols.has('agent_session_id')) return [];
  const hasCtm = cols.has('ctm_session_id');
  const hasParent = cols.has('parent_agent_session_id');
  const hasCtmSessions = columnsOf(db, 'ctm_sessions').has('id');
  if (!hasCtm && !hasCtmSessions) return [];
  const join = hasCtmSessions ? 'LEFT JOIN ctm_sessions c ON c.id = a.agent_session_id' : '';
  const ownerMatch = [
    hasCtm ? 'a.ctm_session_id = ?' : null,
    hasCtmSessions ? 'c.id = ?' : null,
  ].filter(Boolean).join(' OR ');
  const placeholders = agents.map(() => '?').join(', ');
  const sql = `SELECT a.agent_session_id AS session_id FROM agent_sessions a ${join}
    WHERE lower(COALESCE(a.provider, '')) IN (${placeholders})
      ${hasParent ? "AND COALESCE(a.parent_agent_session_id, '') = ''" : ''}
      AND (${ownerMatch}) LIMIT ${MAX_PROVIDER_SESSIONS}`;
  const params = [...agents];
  if (hasCtm) params.push(String(ctmSessionId));
  if (hasCtmSessions) params.push(String(ctmSessionId));
  return rowsOf(db, sql, ...params).map((row) => nonEmpty(row && row.session_id)).filter(Boolean);
}

/**
 * Sum `cost_micros` per (part, model) over the tree, through ONE GROUP BY per session. Throws only on
 * a real usage-ledger fault (a missing `usage_calls`/`cost_micros` column or a corrupted file), which
 * the caller turns into `read_failed`.
 *
 * @param {string[]} providerRootAgents the harness names whose provider roots count (see `providerSessionsOf`)
 * @returns {{byPart:Object<string, Map<string, number>>, calls:number}}
 */
function sumCostMicros(usageDb, coreDb, sessions, providerRootAgents) {
  const byPart = {};
  for (const name of PART_NAMES) byPart[name] = new Map();
  let calls = 0;
  for (const entry of sessions) {
    const ids = [...new Set([entry.session, ...providerSessionsOf(coreDb, entry.session, providerRootAgents)])];
    const placeholders = ids.map(() => '?').join(',');
    const rows = usageDb.prepare(`SELECT model, COALESCE(SUM(cost_micros), 0) AS micros, COUNT(*) AS n
      FROM usage_calls WHERE session_id IN (${placeholders}) GROUP BY model`).all(...ids);
    const bucket = byPart[entry.part];
    for (const row of Array.isArray(rows) ? rows : []) {
      const model = row && row.model !== null && row.model !== undefined ? String(row.model) : '';
      const micros = Number(row && row.micros);
      calls += Number(row && row.n) || 0;
      bucket.set(model, (bucket.get(model) || 0) + (Number.isFinite(micros) ? micros : 0));
    }
  }
  return { byPart, calls };
}

/** Resolve the usage-ledger path: an explicit seam first, else `<dataDir>/usage.db` beside the core db. */
function usagePathOf(deps) {
  const explicit = nonEmpty(deps.usageDbPath);
  if (explicit) return explicit;
  if (typeof deps.getUsageDbPath === 'function') {
    const found = nonEmpty(callSafely(() => deps.getUsageDbPath()));
    if (found) return found;
  }
  if (typeof deps.getDbPath === 'function') {
    const core = nonEmpty(callSafely(() => deps.getDbPath()));
    if (core) return path.join(path.dirname(core), 'usage.db');
  }
  // A better-sqlite3 handle's `.name` is its file path (a `:memory:` or node:sqlite handle has none).
  const name = deps.db && typeof deps.db.name === 'string' ? deps.db.name : '';
  if (name && path.isAbsolute(name)) return path.join(path.dirname(name), 'usage.db');
  return '';
}

/**
 * Open the usage ledger READONLY. An already-open `deps.usageDb` is used as-is (a test/in-process
 * seam) and never closed here; otherwise the file is opened with `fileMustExist` so a missing ledger
 * is `no_usage_db` rather than an empty database this process just created.
 *
 * @returns {{ok:true, handle:object, owned:boolean}|{ok:false, reason:'no_path'|'no_file'|'error'}}
 */
function openUsageReadonly(deps) {
  if (deps.usageDb && typeof deps.usageDb.prepare === 'function') return { ok: true, handle: deps.usageDb, owned: false };
  const dbPath = usagePathOf(deps);
  if (!dbPath) return { ok: false, reason: 'no_path' };
  try {
    const Database = require('better-sqlite3');
    return { ok: true, handle: new Database(dbPath, { readonly: true, fileMustExist: true }), owned: true };
  } catch (error) {
    const message = String((error && error.message) || error);
    const code = String((error && error.code) || '');
    const missing = code === 'SQLITE_CANTOPEN' || code === 'ENOENT'
      || /no such file|unable to open|cannot open|ENOENT/i.test(message);
    return { ok: false, reason: missing ? 'no_file' : 'error' };
  }
}

/** The unreadable answer: NULL columns and a typed reason, NEVER a zero. */
function unreadable(read) {
  return { read, total: null, strong: null, economy: null, parts: null, rows: [] };
}

/**
 * The DEFAULT `readLaneCost(lane, marker, deps) -> {read, total, strong, economy, parts, rows}`.
 *
 * Never throws. `read` is `ok` when the tree produced at least one ledger call, else one of
 * `no_usage_db` / `no_sessions` / `read_failed`; on every non-`ok` answer the dollar figures are
 * NULL. `parts` is `{lead, workers, review, takeover, other}` in dollars (4 dp) and partitions
 * `total`; `rows` is `[{model, usd}]` for the legacy seam, one row per CANONICAL model (so the two
 * spellings of one model are one row).
 *
 * @param {object} lane the lane row
 * @param {object} marker the lane marker (its `strongModel`/`economyModel` are the role pair)
 * @param {{db?:object, ticketId?:string, usageDb?:object, usageDbPath?:string,
 *   providerRootAgents?:string[], getUsageDbPath?:Function, getDbPath?:Function}} [deps] the caller
 *   owns the harness names the provider-root read matches on (`providerRootAgents`) — this module
 *   names no vendor or product; an absent/empty list reads only the CTM id itself
 */
async function readLaneCost(lane, marker, deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {};
  let tree;
  try {
    tree = resolveSessionTree(options.db, lane, options);
  } catch {
    return unreadable(READ_READ_FAILED); // expected: an unreadable core handle is a refused reading
  }
  if (!tree.sessions.length) return unreadable(READ_NO_SESSIONS);

  const opened = openUsageReadonly(options);
  if (!opened.ok) {
    return unreadable(opened.reason === 'error' ? READ_READ_FAILED : READ_NO_USAGE_DB);
  }
  let summed;
  try {
    summed = sumCostMicros(opened.handle, options.db, tree.sessions, options.providerRootAgents);
  } catch {
    return unreadable(READ_READ_FAILED); // expected: a corrupted usage ledger is a refused reading
  } finally {
    if (opened.owned) callSafely(() => opened.handle.close());
  }
  if (!summed.calls) return unreadable(READ_NO_SESSIONS);

  return { read: READ_OK, ...splitByRole(summed.byPart, marker) };
}

/**
 * Fold the per-(part, model) micros into the role split + the five part figures. Each call is
 * either a PAIR call (its CANONICAL model equals the marker's canonical strong or economy model: it
 * lands in its session part and in that role) or an OTHER call (any other canonical model: it lands in
 * `other` and in the total only). The five numbers therefore partition the total, and
 * `strong + economy + other = total`. `byModel` is keyed on the canonical id too, so one model is ONE
 * row however the ledger spelled it.
 */
function splitByRole(byPart, marker) {
  const strongModel = canonicalModel(nonEmpty(marker && marker.strongModel));
  const economyModel = canonicalModel(nonEmpty(marker && marker.economyModel));
  const hasPair = Boolean(strongModel || economyModel);
  const parts = { lead: 0, workers: 0, review: 0, takeover: 0, other: 0 };
  const byModel = new Map();
  let strongMicros = 0;
  let economyMicros = 0;
  let otherMicros = 0;
  for (const name of PART_NAMES) {
    for (const [rawModel, micros] of byPart[name] || []) {
      const model = canonicalModel(rawModel);
      byModel.set(model, (byModel.get(model) || 0) + micros);
      if (strongModel && model === strongModel) {
        parts[name] += micros;
        strongMicros += micros;
      } else if (economyModel && model === economyModel) {
        parts[name] += micros;
        economyMicros += micros;
      } else {
        // "Any other model counts in total only": it is reported as `other`, never as a session part
        // nor as the strong/economy role.
        otherMicros += micros;
      }
    }
  }
  const rounded = {
    lead: toUsd(parts.lead),
    workers: toUsd(parts.workers),
    review: toUsd(parts.review),
    takeover: toUsd(parts.takeover),
    other: toUsd(otherMicros),
  };
  return {
    // `total` is the sum of the five reported parts, so `cost_usd_total = all 5 parts` is exact (and
    // `strong + economy + other` reconciles to the same figure).
    total: toUsd(parts.lead + parts.workers + parts.review + parts.takeover + otherMicros),
    strong: hasPair ? toUsd(strongMicros) : null,
    economy: hasPair ? toUsd(economyMicros) : null,
    parts: rounded,
    rows: [...byModel].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([model, micros]) => ({ model: model || null, usd: toUsd(micros) })),
  };
}

module.exports = {
  readLaneCost,
  resolveSessionTree,
  canonicalModel,
  COST_SCHEMA_VERSION,
  SOURCE,
  PART_NAMES,
  READ_OK,
  READ_NO_USAGE_DB,
  READ_NO_SESSIONS,
  READ_READ_FAILED,
};

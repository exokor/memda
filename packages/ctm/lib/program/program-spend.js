'use strict';

// WHERE THE
// PROGRAM'S MONEY COMES FROM.
//
// VERBATIM, because every line below is one clause of it: "spend is VISIBLE; nothing is stopped
// automatically". This module therefore READS and SUMS only. It contains no lane end, no park, no
// model change and no staffing write, and its two callers (lib/program/board.js's `spend` block and
// lib/program/watchdog.js#budgetStepOnce's one alert) add none: the ONLY effect either can have is a
// number on the board and one `watchdog.alert` row.
//
// THE LEDGER, AND WHY NO NEW READ-POOL OP. The money lives in `<dataDir>/usage.db`'s `usage_calls`
// (`cost_micros`, and the four context columns `input` + `cache_read` + `cache_write_5m` +
// `cache_write_1h` — the same definition `bin/claude-burn-census.js` uses at its own `ctx` rollup).
// The read pool runs DECLARED operations only (`lib/read-pool-op-registry.js`) and has no ad-hoc SQL
// entry point, so this module composes the EXISTING `readUsageLedgerCalls` op — the keyset page
// lib/program/park-wiring.js#lastParkedCacheRead and lib/api/usage.js already read — once per member
// session, newest-first, and folds the pages in this process. Three properties that buys:
//
//   * it is ASYNC and OFF THE MAIN THREAD (the owner's standing rule: no unbounded synchronous DB op
//     on the main thread — and the board runs inside an HTTP request zone, where a direct read of the
//     ledger would be a second connection the guard exists to prevent);
//   * it is BOUNDED — `limit` is the op's own maximum (500) and MAX_PAGES_PER_SESSION caps a single
//     session at 10 000 calls, the same ceiling lib/usage-ledger/reporting.js#MAX_CALLS applies;
//   * it resolves the ctm_session_id → provider-session mapping itself (lib/usage-ledger/read.js
//     #resolveScope), scoped to the session's OWN provider sessions (`scopeRoles: ['self']`), so a
//     lane's delegated workers are never counted twice when they are themselves program members.
//
// WHAT A FAILURE MEANS. Every read failure — no pool, a closed pool, a ledger the worker refuses, an
// unreachable db → `{ total_usd: null, by_session: {}, stale: true }` with ONE `console.error` naming
// the cause (REPORT, never a silent catch). The board still answers (never-refusing), and the
// caller renders `stale` instead of a number it does not have.
//
// THE CHARTER FIELD'S RULE LIVES HERE TOO (`normalizeDailyUsd`/`DAILY_USD_MIN`): `daily_usd` is the
// number this module spends, so its validation sits beside the reader rather than inside the program
// store's door — one rule, one module, and lib/program/program-ops.js#startProgram only calls it.

const { ProgramError } = require('./staffing');
// This module pages ONE session's calls, and the board and the watchdog both re-read the same page
// on their own cadence; identical requests inside one short window share ONE read-pool op.
const { readUsageLedgerCallsCoalesced } = require('../usage-ledger-calls-flight');

// The module-level default transport, so the board and the watchdog — which each call
// `readProgramSpendForProgram` afresh — read through ONE stable `runReadPoolOp` and therefore share
// the coalescing window. Lazily required inside the call, as before, so load order is unchanged.
function defaultRunReadPoolOp(op, payload, opts) {
  return require('../read-pool-client').requestOnActiveReadPool(op, payload, opts);
}

// The window. The board block and the watchdog's daily check both read "the last 24 h" through this
// one constant, so the two can never disagree about what "24h" means.
const SPEND_WINDOW_MS = 24 * 3600 * 1000;
// ("Charter field daily_usd"): the floor a budget may be. Below one dollar is a typo, not a budget,
// and it is refused the way `max_lanes` refuses a value outside its own range
// (lib/program/lane-create.js#parseLaneSuggestionValue).
const DAILY_USD_MIN = 1;
// `stale: true` when the newest ledger row for these sessions is older than this while a lane is
// live — the board is saying "this number is a reading, not the current truth".
const STALE_READING_MS = 2 * 3600 * 1000;
// The op's own page ceiling (lib/usage-ledger/read.js CALLS_MAX_LIMIT) and this module's page budget.
const CALLS_PAGE_LIMIT = 500;
const MAX_PAGES_PER_SESSION = 20;
// One session's page read. The op declares `expectedMs: 50`; this is the ceiling a slow ledger gets
// before the block reports `stale` instead of holding the board open.
const READ_TIMEOUT_MS = 4000;

/** A finite number, else 0 — the ledger's counters are integers and a torn row is not a cost. */
function countOf(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

/**
 * The context of ONE call, in tokens — `input + cache_read + cache_write_5m + cache_write_1h`,
 * the SAME four columns bin/claude-burn-census.js sums for its `ctx` figure (there is no single
 * "context" column in the ledger; the four are the whole prompt the provider was billed for).
 * @param {object} call one `readUsageLedgerCalls` row
 * @returns {number}
 */
function ctxTokensOf(call) {
  const row = call && typeof call === 'object' ? call : {};
  return countOf(row.input) + countOf(row.cache_read) + countOf(row.cache_write_5m) + countOf(row.cache_write_1h);
}

/** One session's running totals. `ctx_peak` is per CALL, not per session, so it is a max, not a sum. */
function emptyTotals() {
  return { usd: 0, calls: 0, ctx_sum: 0, ctx_peak: 0, newest_ts: null };
}

/** Fold ONE page's call rows into the running totals. PURE. */
function foldCalls(totals, calls) {
  for (const call of Array.isArray(calls) ? calls : []) {
    if (!call || typeof call !== 'object') continue;
    const ctx = ctxTokensOf(call);
    totals.usd += countOf(call.cost_micros) / 1e6;
    totals.calls += 1;
    totals.ctx_sum += ctx;
    if (ctx > totals.ctx_peak) totals.ctx_peak = ctx;
    const ts = Number(call.ts);
    if (Number.isFinite(ts) && (totals.newest_ts === null || ts > totals.newest_ts)) totals.newest_ts = ts;
  }
  return totals;
}

/**
 * The per-lane figures from one session's totals. `mean_ctx_k`/`peak_ctx_k` are THOUSANDS of tokens
 * (the census's own unit), rounded to one decimal like every other k-figure this repo publishes.
 * @returns {{usd:number, calls:number, mean_ctx_k:number, peak_ctx_k:number, newest_ts:number|null}}
 */
function sessionSpendOf(totals) {
  const calls = Math.max(0, Math.trunc(totals.calls));
  const round1 = (value) => Math.round(value * 10) / 10;
  return {
    usd: Math.round(totals.usd * 1e6) / 1e6,
    calls,
    mean_ctx_k: calls === 0 ? 0 : round1(totals.ctx_sum / calls / 1e3),
    peak_ctx_k: round1(totals.ctx_peak / 1e3),
    newest_ts: totals.newest_ts,
  };
}

/** Is this a `readUsageLedgerCalls` answer this module can fold? An unavailable ledger is a failure. */
function pageIsReadable(page) {
  return Boolean(page) && page.available === true && Array.isArray(page.calls);
}

/**
 * ONE member session's 24 h spend, over as many keyset pages as the op serves (bounded by
 * MAX_PAGES_PER_SESSION). Throws on any unreadable page — the caller decides what a failure means
 * (the whole block degrades to `stale`, it is never partially wrong).
 *
 * `scopeRoles: ['self']` is deliberate: the row is the SESSION's own spend (its own provider
 * sessions), so a delegated worker that is also a program member cannot be counted under both its
 * own row and its lead's.
 *
 * @param {Function} runReadPoolOp (op, payload, options) => Promise<object>
 * @param {{dbPath:string, ctmSessionId:string, sinceMs:number, nowMs:number, timeoutMs:number}} args
 * @returns {Promise<{usd:number, calls:number, mean_ctx_k:number, peak_ctx_k:number, newest_ts:number|null}>}
 */
async function readSessionSpend(runReadPoolOp, { dbPath, ctmSessionId, sinceMs, nowMs, timeoutMs }) {
  const totals = emptyTotals();
  let beforeTs;
  let beforeKey;
  for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_SESSION; pageIndex += 1) {
    const page = await readUsageLedgerCallsCoalesced(runReadPoolOp, {
      dbPath,
      ctmSessionId: String(ctmSessionId),
      limit: CALLS_PAGE_LIMIT,
      scopeRoles: ['self'],
      fromTs: sinceMs,
      toTs: nowMs,
      ...(beforeTs === undefined ? {} : { beforeTs, beforeKey }),
    }, { timeoutMs });
    if (!pageIsReadable(page)) {
      throw Object.assign(new Error(`usage ledger page unavailable for ${ctmSessionId}`), { code: 'USAGE_LEDGER_UNAVAILABLE' });
    }
    foldCalls(totals, page.calls);
    const next = page.next && typeof page.next === 'object' ? page.next : null;
    // A missing cursor is the end of the session's calls. A cursor that does not ADVANCE would loop
    // the same page forever, so it is treated as the end too (the page was still folded once).
    if (!next || next.before_ts === beforeTs && next.before_key === beforeKey) break;
    beforeTs = next.before_ts;
    beforeKey = next.before_key;
  }
  return sessionSpendOf(totals);
}

/**
 * ONE session's NEWEST
 * provider call, or null when the session has no calls yet. The final-review warm-reader reads the
 * reviewer session's newest `usage_calls` row this way: its `ts` (the request START, matching the
 * provider TTL clock) plus the four context columns `input + cache_read + cache_write_5m +
 * cache_write_1h` (`ctxTokensOf`, the same definition).
 *
 * The op pages newest-first (`ORDER BY ts DESC, call_key DESC`, lib/usage-ledger/read), so `limit: 1`
 * with no cursor is the newest call. A null answer covers "no calls" and "the ledger is unavailable";
 * an unreadable ledger THROWS (the caller reports it and starts fresh, never a refusal).
 *
 * @param {Function} runReadPoolOp (op, payload, options) => Promise<object>
 * @param {{dbPath:string, ctmSessionId:string, timeoutMs?:number}} args
 * @returns {Promise<{ts:number, input:number, cache_read:number, cache_write_5m:number,
 *   cache_write_1h:number, model:string|null}|null>}
 */
async function readNewestCall(runReadPoolOp, { dbPath, ctmSessionId, timeoutMs = READ_TIMEOUT_MS } = {}) {
  if (typeof runReadPoolOp !== 'function') throw Object.assign(new Error('no read pool is configured'), { code: 'CTM_READ_POOL_INACTIVE' });
  if (!dbPath) throw Object.assign(new Error('no usage ledger path is configured'), { code: 'USAGE_LEDGER_UNAVAILABLE' });
  const page = await readUsageLedgerCallsCoalesced(runReadPoolOp, {
    dbPath, ctmSessionId: String(ctmSessionId), limit: 1, scopeRoles: ['self'],
  }, { timeoutMs });
  if (!pageIsReadable(page)) {
    throw Object.assign(new Error(`usage ledger page unavailable for ${ctmSessionId}`), { code: 'USAGE_LEDGER_UNAVAILABLE' });
  }
  const call = page.calls[0];
  if (!call || typeof call !== 'object') return null;
  return {
    ts: countOf(call.ts),
    input: countOf(call.input),
    cache_read: countOf(call.cache_read),
    cache_write_5m: countOf(call.cache_write_5m),
    cache_write_1h: countOf(call.cache_write_1h),
    model: call.model == null ? null : String(call.model),
  };
}

/**
 * The raw read: one entry per member session, plus the program total. This is the shape
 * lib/program/board.js's `spendBlockFor` turns into the payload's `lanes`, and the shape
 * lib/program/watchdog.js#budgetStepOnce sums for TODAY (it passes its own UTC-midnight `sinceMs`).
 *
 * `sessionIds` is deduped and blank entries are dropped, so a program whose EM is also a member row
 * is read once. A read failure throws — callers wrap it (see `createProgramSpendReader`).
 *
 * @param {{sessionIds:Array<string>, sinceMs:number, nowMs:number, runReadPoolOp:Function,
 *   dbPath:string, timeoutMs?:number}} args
 * @returns {Promise<{as_of:string, total_usd:number, calls:number, newest_ts:number|null,
 *   by_session:Object<string, object>}>}
 */
async function readSessionsSpend({ sessionIds, sinceMs, nowMs, runReadPoolOp, dbPath, timeoutMs = READ_TIMEOUT_MS }) {
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id == null ? '' : id).trim()).filter(Boolean))];
  // No member session is NO READ, not a failure: a program whose store has no session yet (or an
  // unknown program id on its way to a 404) spends nothing, and that zero is a fact, not a stale one.
  if (ids.length === 0) return { as_of: new Date(nowMs).toISOString(), total_usd: 0, calls: 0, newest_ts: null, by_session: {} };
  if (typeof runReadPoolOp !== 'function') throw Object.assign(new Error('no read pool is configured'), { code: 'CTM_READ_POOL_INACTIVE' });
  if (!dbPath) throw Object.assign(new Error('no usage ledger path is configured'), { code: 'USAGE_LEDGER_UNAVAILABLE' });
  const bySession = {};
  let totalUsd = 0;
  let calls = 0;
  let newestTs = null;
  for (const ctmSessionId of ids) {
    const spend = await readSessionSpend(runReadPoolOp, { dbPath, ctmSessionId, sinceMs, nowMs, timeoutMs });
    bySession[ctmSessionId] = spend;
    totalUsd += spend.usd;
    calls += spend.calls;
    if (spend.newest_ts !== null && (newestTs === null || spend.newest_ts > newestTs)) newestTs = spend.newest_ts;
  }
  return { as_of: new Date(nowMs).toISOString(), total_usd: Math.round(totalUsd * 1e6) / 1e6, calls, newest_ts: newestTs, by_session: bySession };
}

/**
 * ONE member session's provider-call
 * TIMESTAMPS in `[sinceMs, nowMs)`, over the SAME keyset pages `readSessionSpend` reads — the
 * "active minute" is one per distinct `floor(ts/60000)` bucket of these. A caller that already has a
 * fake reader injects it; this is the production one, off the main thread through the read pool.
 *
 * `scopeRoles: ['self']` is deliberate, exactly as `readSessionSpend` documents: the row is the
 * SESSION's own calls, so a delegated worker that is itself a member cannot be counted twice.
 *
 * Throws on any unreadable page — the caller (noProgressInputOf) turns a throw into "no verdict".
 *
 * @param {Function} runReadPoolOp (op, payload, options) => Promise<object>
 * @param {{dbPath:string, ctmSessionId:string, sinceMs:number, nowMs:number, timeoutMs?:number}} args
 * @returns {Promise<number[]>} the call `ts` values (ms), duplicates kept
 */
async function readSessionCallTimes(runReadPoolOp, { dbPath, ctmSessionId, sinceMs, nowMs, timeoutMs = READ_TIMEOUT_MS }) {
  if (typeof runReadPoolOp !== 'function') throw Object.assign(new Error('no read pool is configured'), { code: 'CTM_READ_POOL_INACTIVE' });
  if (!dbPath) throw Object.assign(new Error('no usage ledger path is configured'), { code: 'USAGE_LEDGER_UNAVAILABLE' });
  const out = [];
  let beforeTs;
  let beforeKey;
  for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_SESSION; pageIndex += 1) {
    const page = await readUsageLedgerCallsCoalesced(runReadPoolOp, {
      dbPath,
      ctmSessionId: String(ctmSessionId),
      limit: CALLS_PAGE_LIMIT,
      scopeRoles: ['self'],
      fromTs: sinceMs,
      toTs: nowMs,
      ...(beforeTs === undefined ? {} : { beforeTs, beforeKey }),
    }, { timeoutMs });
    if (!pageIsReadable(page)) {
      throw Object.assign(new Error(`usage ledger page unavailable for ${ctmSessionId}`), { code: 'USAGE_LEDGER_UNAVAILABLE' });
    }
    for (const call of page.calls) {
      if (!call || typeof call !== 'object') continue;
      const ts = Number(call.ts);
      if (Number.isFinite(ts)) out.push(ts);
    }
    const next = page.next && typeof page.next === 'object' ? page.next : null;
    if (!next || next.before_ts === beforeTs && next.before_key === beforeKey) break;
    beforeTs = next.before_ts;
    beforeKey = next.before_key;
  }
  return out;
}

/**
 * Every member session's call timestamps in `[sinceMs, nowMs)`, concatenated. The shape
 * `lib/lane-trial/escalation-inputs.js#noProgressInputOf` folds into `noProgressVerdict({callTsMs})`.
 * A caller that supplies no session reads nothing and answers `[]` (a program with no session yet
 * spends no active minutes — that zero is a fact, not a failure); any unreadable page throws.
 *
 * @param {{sessionIds:Array<string>, sinceMs:number, nowMs:number, runReadPoolOp:Function,
 *   dbPath:string, timeoutMs?:number}} args
 * @returns {Promise<{callTsMs:number[]}>}
 */
async function readSessionsCallTimes({ sessionIds, sinceMs, nowMs, runReadPoolOp, dbPath, timeoutMs = READ_TIMEOUT_MS }) {
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id == null ? '' : id).trim()).filter(Boolean))];
  if (ids.length === 0) return { callTsMs: [] };
  if (typeof runReadPoolOp !== 'function') throw Object.assign(new Error('no read pool is configured'), { code: 'CTM_READ_POOL_INACTIVE' });
  if (!dbPath) throw Object.assign(new Error('no usage ledger path is configured'), { code: 'USAGE_LEDGER_UNAVAILABLE' });
  const callTsMs = [];
  for (const ctmSessionId of ids) {
    const times = await readSessionCallTimes(runReadPoolOp, { dbPath, ctmSessionId, sinceMs, nowMs, timeoutMs });
    for (const ts of times) callTsMs.push(ts);
  }
  return { callTsMs };
}

/**
 * The INJECTABLE async dep the board and the watchdog both take
 * (`deps.readProgramSpend({ sessionIds, sinceMs, nowMs })`). Every failure is REPORTED once and
 * answered as a `stale` reading — never thrown at a caller that only renders a number.
 *
 * @param {{runReadPoolOp?:Function, getDbPath?:Function, timeoutMs?:number,
 *   onError?:(error:Error) => void, report?:(message:string, error:Error) => void}} deps
 * @returns {Function} async ({sessionIds, sinceMs, nowMs}) => {as_of, total_usd, calls, newest_ts, stale, by_session}
 */
function createProgramSpendReader(deps = {}) {
  const runReadPoolOp = typeof deps.runReadPoolOp === 'function' ? deps.runReadPoolOp : null;
  const getDbPath = typeof deps.getDbPath === 'function' ? deps.getDbPath : () => '';
  const timeoutMs = Number.isFinite(Number(deps.timeoutMs)) ? Number(deps.timeoutMs) : READ_TIMEOUT_MS;
  return async function readProgramSpend({ sessionIds, sinceMs, nowMs } = {}) {
    const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const since = Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : at - SPEND_WINDOW_MS;
    try {
      const read = await readSessionsSpend({
        sessionIds, sinceMs: since, nowMs: at, runReadPoolOp, dbPath: String(getDbPath() || ''), timeoutMs,
      });
      return { ...read, stale: false };
    } catch (error) {
      // REPORT: a ledger this process cannot read is a STALE READING, never a failed board and never a
      // silent zero — one line names the cause, and the caller renders `stale` beside the number it
      // could not get (the board still answers).
      if (typeof deps.report === 'function') deps.report('[program-spend] usage ledger read failed:', error);
      else if (typeof deps.onError === 'function') deps.onError(error);
      else console.error('[program-spend] usage ledger read failed:', (error && error.message) || error);
      return { as_of: new Date(at).toISOString(), total_usd: null, calls: 0, newest_ts: null, stale: true, by_session: {} };
    }
  };
}

/**
 * The program's MEMBER SESSIONS — the EM plus every lane's `ctm_session_id`, ended lanes included
 * (a lane that ended an hour ago still spent its money today). Read through the program store, never
 * from a second membership rule.
 * @param {object} db an open core handle
 * @param {string} programId
 * @returns {Array<string>}
 */
function programMemberSessionIds(db, programId) {
  const { getProgram, listLanes } = require('./store-read');
  const ids = [];
  try {
    const program = getProgram(db, programId);
    if (program && program.emCtmSessionId) ids.push(String(program.emCtmSessionId));
  } catch {
    return []; // expected: no program tables on this handle — no member session to read (a zero-length read)
  }
  let lanes = [];
  try {
    lanes = listLanes(db, programId) || [];
  } catch {
    lanes = []; // expected: no lane table — the EM is still the one member this side knows about
  }
  for (const lane of lanes) if (lane && lane.ctmSessionId) ids.push(String(lane.ctmSessionId));
  return [...new Set(ids.filter(Boolean))];
}

/**
 * The PRODUCTION binding the CTM board route calls — the same shape
 * lib/api/session-asks.js#productionOwnerEvidence uses (`deps.dbModule.getDbPath()` for the ledger
 * location, the process's own read pool for the read), so no server wiring site is required.
 *
 * It resolves the member sessions through lib/program/store-read.js, reads the 24 h window and hands
 * back the raw reading; `spendBlockFor` shapes it. The read goes through
 * lib/read-pool-client.js#requestOnActiveReadPool — the same call lib/api/usage-reporting.js makes —
 * and `options.runReadPoolOp` injects a different one (the tests do). The `deps.offthreadRead` seam is
 * deliberately NOT read: its shape is lib/api/session-asks.js's `({ op, payload, timeoutMs })`, not
 * `(op, payload, options)`, so treating one as the other would silently break a caller that wired it.
 *
 * @param {{dbModule?:object}|null} deps the API's own module deps
 * @param {object} db an open core handle
 * @param {string} programId
 * @param {{runReadPoolOp?:Function, getDbPath?:Function, nowMs?:number, report?:Function}} [options]
 * @returns {Promise<object>} `createProgramSpendReader`'s answer
 */
async function readProgramSpendForProgram(deps, db, programId, options = {}) {
  const scope = deps && typeof deps === 'object' ? deps : {};
  const dbModule = scope.dbModule && typeof scope.dbModule === 'object' ? scope.dbModule : null;
  const runReadPoolOp = typeof options.runReadPoolOp === 'function'
    ? options.runReadPoolOp
    : defaultRunReadPoolOp;
  const getDbPath = typeof options.getDbPath === 'function'
    ? options.getDbPath
    : () => {
      if (dbModule && typeof dbModule.getDbPath === 'function') return String(dbModule.getDbPath() || '');
      // REPORT: a process with no db module has no ledger path; the reader answers stale and says so
      return '';
    };
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const read = createProgramSpendReader({ runReadPoolOp, getDbPath, report: options.report });
  return read({ sessionIds: programMemberSessionIds(db, programId), sinceMs: nowMs - SPEND_WINDOW_MS, nowMs });
}

/**
 * A reading's USD total, or null. `null`/`undefined`/`''` are NOT zero — `Number(null)` is 0, and a
 * failed read answering `$0.00` is exactly the lie the `stale` mark exists to prevent. PURE.
 */
function totalUsdOf(read) {
  if (!read || typeof read !== 'object') return null;
  const raw = read.total_usd;
  if (raw === null || raw === undefined || raw === '') return null;
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? numeric : null;
}

/** `daily_usd` off a program's charter — a finite number ≥ 1, else null ("no alert"). PURE. */
function dailyUsdOf(charter) {
  const raw = charter && typeof charter === 'object' ? charter.daily_usd : null;
  const numeric = Number(raw);
  return raw !== null && raw !== undefined && Number.isFinite(numeric) && numeric >= DAILY_USD_MIN ? numeric : null;
}

/**
 * ("Charter field daily_usd") — lib/program/program-ops.js#startProgram's validation of the field,
 * living HERE because this is the module that owns the field's rule (the same `DAILY_USD_MIN` its
 * reader `dailyUsdOf` uses): `daily_usd` as a finite number ≥ DAILY_USD_MIN, or ABSENT. It mutates and
 * returns the charter it is handed, so startProgram keeps its one `for (const field of CHARTER_FIELDS)`
 * loop.
 *
 * A value is REFUSED — `invalid_request`, the same typed refusal `max_lanes` raises, and with the same
 * `field` marker — when it is anything else: `0`, a negative number, `'abc'`, a boolean, an object.
 * `null` CLEARS the field ("no alert"), exactly as `max_lanes: null` clears a suggestion.
 * @param {object} charter the charter about to be written
 * @returns {object} the same object
 * @throws {ProgramError} invalid_request
 */
function normalizeDailyUsd(charter) {
  if (!Object.prototype.hasOwnProperty.call(charter, 'daily_usd')) return charter;
  const raw = charter.daily_usd;
  if (raw === null || raw === undefined) {
    delete charter.daily_usd;
    return charter;
  }
  const numeric = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  if (!Number.isFinite(numeric) || numeric < DAILY_USD_MIN) {
    throw new ProgramError('invalid_request', `daily_usd must be a number >= ${DAILY_USD_MIN}, or null to leave no budget alert.`, { field: 'daily_usd' });
  }
  charter.daily_usd = numeric;
  return charter;
}

/**
 * THE BOARD'S `spend` BLOCK, built from a raw reading (`readProgramSpendForProgram`/
 * `createProgramSpendReader`) and the program's lane rows.
 *
 *   { window:'24h', as_of, program_usd, lanes:[{ticket_id, slug, usd_24h, calls_24h, mean_ctx_k,
 *     peak_ctx_k}], daily_usd, stale }
 *
 * `lanes` is sorted by `usd_24h` descending (ties by ticket id, so the order is deterministic) and
 * carries a row for EVERY lane — a lane that spent nothing reads `0`, which is the honest figure and
 * the one an EM can compare against its neighbour.
 *
 * `stale` is `true` when the READ FAILED (`program_usd: null`, `lanes: []`) or when the newest ledger
 * row these sessions have is older than STALE_READING_MS while a lane is live: a number derived from a
 * ledger that stopped moving is not the current truth.
 *
 * PURE (no I/O) — `read` is the awaited reading, so buildBoard stays synchronous.
 *
 * @param {{program:object, lanes:Array<object>, read:object|null, nowMs:number}} args
 * @returns {object}
 */
function spendBlockFor({ program, lanes, read, nowMs }) {
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const asOf = read && typeof read.as_of === 'string' ? read.as_of : new Date(at).toISOString();
  const dailyUsd = dailyUsdOf(program && program.charter);
  const total = totalUsdOf(read);
  if (total === null) {
    return { window: '24h', as_of: asOf, program_usd: null, lanes: [], daily_usd: dailyUsd, stale: true };
  }
  const bySession = read && read.by_session && typeof read.by_session === 'object' ? read.by_session : {};
  const rows = (Array.isArray(lanes) ? lanes : [])
    .filter((lane) => lane && lane.ticket_id)
    .map((lane) => {
      const spend = lane.ctm_session_id ? bySession[String(lane.ctm_session_id)] : null;
      return {
        ticket_id: String(lane.ticket_id),
        slug: lane.slug === undefined || lane.slug === null ? null : String(lane.slug),
        usd_24h: spend ? Number(spend.usd) || 0 : 0,
        calls_24h: spend ? Number(spend.calls) || 0 : 0,
        mean_ctx_k: spend ? Number(spend.mean_ctx_k) || 0 : 0,
        peak_ctx_k: spend ? Number(spend.peak_ctx_k) || 0 : 0,
      };
    })
    .sort((a, b) => (b.usd_24h - a.usd_24h) || (a.ticket_id < b.ticket_id ? -1 : a.ticket_id > b.ticket_id ? 1 : 0));
  const newest = read && Number.isFinite(Number(read.newest_ts)) ? Number(read.newest_ts) : null;
  const lanesLive = (Array.isArray(lanes) ? lanes : []).some((lane) => lane && !lane.ended);
  const stale = (read && read.stale === true) || (newest !== null && lanesLive && at - newest > STALE_READING_MS);
  return { window: '24h', as_of: asOf, program_usd: total, lanes: rows, daily_usd: dailyUsd, stale: stale === true };
}

module.exports = {
  SPEND_WINDOW_MS, STALE_READING_MS, CALLS_PAGE_LIMIT, MAX_PAGES_PER_SESSION, READ_TIMEOUT_MS,
  ctxTokensOf, foldCalls, sessionSpendOf, totalUsdOf, readSessionSpend, readNewestCall, readSessionsSpend,
  readSessionCallTimes, readSessionsCallTimes,
  createProgramSpendReader, programMemberSessionIds, readProgramSpendForProgram, dailyUsdOf, spendBlockFor,
  DAILY_USD_MIN, normalizeDailyUsd,
};

'use strict';

// The harness's READ-ONLY cost
// reader. Given the CTM session ids of one arm's leads, it attributes every usage call of those
// leads and of their (recursive) delegated workers into the lead / workers / reviewers thirds and
// per model, exactly the way lib/lane-trial/report.js#costOfArm already does for a lane trial.
//
// Two databases, BOTH opened `{ readOnly: true, fileMustExist: true }` (never migrated, never
// WAL-flushed, never written) — the same posture bin/lane-trial-report.js takes:
//   * `<dataDir>/core.db`  — `worker_sessions` (ctm_session_id, parent_ctm_session_id, launch_json,
//                             agent_session_id) is the descendant tree + the reviewer flags;
//   * `<dataDir>/usage.db` — `usage_calls` (session_id, model, cost_micros, ts) is the money.
//
// CTM-id -> usage session-id: CTM launches every claude session with a deterministic
// `--session-id <ctmSessionId>` (lib/create/resolve-launch-params.js:320-330), so a CTM-created
// claude session's transcript id — which is what the usage ledger keys `usage_calls.session_id`
// on — EQUALS its CTM session id. A worker row may also carry an `agent_session_id` (the provider
// transcript/rollout id); this reader unions BOTH keys per worker, so a row keyed by either
// spelling is still attributed.
//
// The ledger ingests ASYNCHRONOUSLY (a worker thread walks the provider transcript directories), so
// a single read can be short by the calls that landed a moment later. `readCost` therefore re-reads
// until two consecutive reads agree, or `settleMs` runs out, and reports `settled`.
//
// NOTE ON REUSE: the arm helpers come from lib/lane-trial/report.js and are NOT forked. report.js
// now exports `costOfArm`, `childIndex` and `descendantsOf` (an additive export), so this module
// imports them directly and keeps only the harness-only extension report.js does not carry — the
// DISTINCT models per role and the per-model call COUNT (see `roleInventory` below). The one constant
// both units share (`MICROS_PER_USD`) is imported from the same place, so neither can drift.

const { DatabaseSync } = require('node:sqlite');
const {
  MICROS_PER_USD, childIndex, descendantsOf, costOfArm: reportCostOfArm,
} = require('../../../lib/lane-trial/report');

/** How long to keep re-reading for a settled answer (two consecutive equal reads) by default. */
const DEFAULT_SETTLE_MS = 1500;
/** The poll gap while settling. */
const SETTLE_POLL_MS = 150;

const USAGE_TABLE = 'usage_calls';
const WORKER_TABLE = 'worker_sessions';
const CHUNK = 400; // keeps an IN-list well under SQLite's parameter cap

/**
 * the title a fresh-takeover implementation worker is launched with
 * (lib/lane-review/fresh-takeover.js: `title:'fresh takeover'`, `task:{class:'implement',
 * summary:'fresh takeover'}`). A program TL's worker title is PREFIXED (`<lane>: fresh takeover`,
 * lib/program/membership.js#prefixProgramWorkerTitle), so a match is "equals, optionally prefixed".
 */
const TAKEOVER_WORKER_TITLE = 'fresh takeover';

/* ------------------------------------------------------------------ *
 * small coercions
 * ------------------------------------------------------------------ */

function toNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Micros -> dollars, rounded to 6 dp — the same shape report.js#microsToUsd produces. */
function microsToUsd(micros) {
  return round(toNumber(micros) / MICROS_PER_USD, 6);
}

/** A JSON column that may arrive as an object, a JSON string, or unparseable junk. */
function asObject(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null; // expected: a corrupt/hand-edited JSON column degrades to null, never a crash
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * the harness's own Cost extension (the money split is report.js#costOfArm)
 * ------------------------------------------------------------------ */

/**
 * The reviewer ROOTS of one read: the explicit out-of-tree roots the caller named (`reviewerRootIds`)
 * UNION every worker the launch_json classifies as a reviewer (`isReviewerWorker`, either spelling).
 * The second half is what makes a reviewer VISIBLE even when the caller did not name it — a program
 * final reviewer launches under its own parent, but it may also hang under the lead in `worker_sessions`.
 */
function reviewerRootsOf(reviewerRoots, reviewerIds) {
  const set = new Set();
  for (const id of (Array.isArray(reviewerRoots) ? reviewerRoots : [])) { const s = text(id); if (s) set.add(s); }
  for (const id of (reviewerIds instanceof Set ? reviewerIds : new Set(reviewerIds || []))) { const s = text(id); if (s) set.add(s); }
  return [...set];
}

/** Every reviewer id plus its (recursive) descendants — the review's whole subtree. */
function reviewerSubtreeOf(roots, children) {
  const set = new Set();
  for (const root of roots) {
    set.add(root);
    for (const child of descendantsOf(root, children)) set.add(child);
  }
  return set;
}

/** A copy of the child index with every named ROOT removed from its parent's child list. */
function pruneEdges(children, roots) {
  const set = new Set(roots);
  const out = new Map();
  for (const [parent, kids] of children) out.set(parent, kids.filter((kid) => !set.has(kid)));
  return out;
}

/* ------------------------------------------------------------------ *
 * the takeover — a fresh strong IMPLEMENTATION worker, or a legacy lead model switch
 * ------------------------------------------------------------------ */

/**
 * The display title a worker row carries. `worker_sessions` gained no `title` column (the sidebar
 * title lives on `ctm_sessions`); the launch recipe is what the row itself holds, so read, in order:
 *   * a `title` column when one exists (forward-compatible with a future schema),
 *   * `launch_json.title` (a delegate recipe that named one),
 *   * `launch_json.task.summary` (the task card the fresh-takeover worker is launched with).
 * Never throws; '' means "no title on this row".
 */
function workerTitleOf(row) {
  const direct = text(row && row.title).trim();
  if (direct) return direct;
  const launch = asObject(row && row.launchJson);
  if (!launch) return '';
  if (typeof launch.title === 'string' && launch.title.trim()) return launch.title.trim();
  const task = launch.task;
  if (task && typeof task === 'object' && typeof task.summary === 'string') return task.summary.trim();
  return '';
}

/**
 * True when a worker row IS the fresh-takeover implementation worker: its title is `fresh takeover`,
 * optionally carrying a program/lane prefix (`<lane>: fresh takeover`, the TL prefix
 * lib/program/membership.js#prefixProgramWorkerTitle writes).
 */
function isTakeoverWorker(row) {
  const title = workerTitleOf(row).toLowerCase();
  return title === TAKEOVER_WORKER_TITLE || title.endsWith(`: ${TAKEOVER_WORKER_TITLE}`);
}

/** The ctm-session ids of every fresh-takeover worker row (its descendants are added by the caller). */
function takeoverWorkerIdsOf(workers) {
  return (Array.isArray(workers) ? workers : [])
    .filter((row) => isTakeoverWorker(row))
    .map((row) => row.ctmSessionId)
    .filter(Boolean);
}

/** A copy of `calls`, ordered by ts ascending (a call with no readable ts sorts last, stably). */
function orderCallsByTs(calls) {
  return calls
    .map((call, index) => ({ call, index, ts: toEpochMs(call && call.ts) }))
    .sort((a, b) => {
      const at = a.ts === null ? Infinity : a.ts;
      const bt = b.ts === null ? Infinity : b.ts;
      return at === bt ? a.index - b.index : at - bt;
    })
    .map((entry) => entry.call);
}

/**
 * the LEGACY mid-conversation switch. Before this feature the strong model
 * took over by relaunching the LEAD session with `--model` (lib/program/escalation.js), so the lead's
 * ledger rows carry two models. The takeover is every LEAD call whose model differs from the model of
 * the lead's FIRST call in the window; the first model's calls stay the lead.
 *
 * @returns {{usageForBase:Map<string,object[]>, takeoverBySession:Map<string,object[]>}}
 *   `usageForBase` is a copy of `usageBySession` with each lead's switched-model calls removed;
 *   `takeoverBySession` keys those removed calls by the lead session id they came from.
 */
function splitLeadModelSwitch(leads, usageBySession) {
  const usageForBase = new Map(usageBySession);
  const takeoverBySession = new Map();
  for (const lead of leads) {
    const calls = usageBySession.get(lead);
    if (!Array.isArray(calls) || calls.length < 2) continue;
    const ordered = orderCallsByTs(calls);
    const leadModel = text(ordered[0] && ordered[0].model) || 'unknown';
    const kept = [];
    const moved = [];
    for (const call of calls) {
      if ((text(call && call.model) || 'unknown') === leadModel) kept.push(call);
      else moved.push(call);
    }
    if (!moved.length) continue;
    usageForBase.set(lead, kept);
    takeoverBySession.set(lead, moved);
  }
  return { usageForBase, takeoverBySession };
}

/** Sum a list of call lists into `{micros, byModel, models, calls}` (exactly once each call). */
function aggregateCallLists(callLists) {
  const byModel = new Map();
  const calls = new Map();
  const models = new Set();
  let micros = 0;
  for (const callsForSession of callLists) {
    for (const call of callsForSession || []) {
      const model = text(call.model) || 'unknown';
      models.add(model);
      calls.set(model, (calls.get(model) || 0) + 1);
      const cost = toNumber(call.costMicros);
      micros += cost;
      byModel.set(model, (byModel.get(model) || 0) + cost);
    }
  }
  return { micros, byModel, models: [...models].sort(), calls };
}

/** Sum the usage of the given session ids into `{micros, byModel, models, calls}` (exactly once each). */
function sumSessions(ids, usageBySession) {
  return aggregateCallLists(ids.map((id) => usageBySession.get(id)));
}

/**
 * the takeover bucket's calls — the fresh-takeover worker SUBTREE (keyed by its CTM
 * ids) UNION the legacy lead model-switch calls (keyed by the lead session id, `takeoverBySession`).
 */
function takeoverCallLists(takeoverSubtree, usageBySession, takeoverBySession) {
  const lists = [...takeoverSubtree].map((id) => usageBySession.get(id));
  for (const calls of takeoverBySession.values()) lists.push(calls);
  return lists;
}

/**
 * The harness Cost: report.js#costOfArm's money split plus the harness's per-role model/call inventory.
 *
 * The LEAD/WORKER thirds must never include a REVIEWER row, and every reviewer row must
 * be counted EXACTLY ONCE. Double counting is the failure to avoid: a final reviewer hangs under
 * the lead in `worker_sessions`, so it would be both (a) reached by the lead's descendant walk — pushed
 * into `lead_usd`/`workers_usd` — and (b) summed again as a reviewer root. Two things fix it here:
 *   * the reviewer subtree (the explicit roots ∪ the launch_json-classified reviewers, and each one's
 *     descendants) is REMOVED from the base walk — pruned out of the child index AND filtered out of the
 *     lead list — so `reportCostOfArm` never sees a reviewer row;
 *   * the reviewers third is the whole reviewer subtree summed directly, once.
 *
 * `opts.excludeReviewers` drops the reviewer subtree ENTIRELY (money, models and total): a review is not
 * part of the first draft, whatever the timing. The DD record and the `deepseek_first_draft` segment use
 * it, so a review that opened before their `until` cannot leak a strong-model row into the draft.
 *
 * the same shape for the TAKEOVER as a fourth bucket, so lead / workers / reviewers /
 * takeover still partition every usage row exactly once:
 *   * `opts.takeoverWorkerIds` names the fresh-takeover worker ROOTS (rows titled `fresh takeover`, see
 *     `isTakeoverWorker`), plus each one's recursive descendants;
 *   * the LEGACY half — a lead call whose model differs from the lead's first call's model — is split
 *     out by `splitLeadModelSwitch`; those calls leave the lead bucket and join the takeover one.
 * The takeover subtree is pruned from the base walk exactly as the reviewers are (a reviewer under a
 * takeover worker counts once, as a reviewer).
 */
function costOfArm(laneSessions, usageBySession, children, reviewerIds, reviewerRoots = [], opts = {}) {
  const allLeads = (Array.isArray(laneSessions) ? laneSessions : []).map(text).filter(Boolean);
  const roots = reviewerRootsOf(reviewerRoots, reviewerIds);
  const reviewerSubtree = reviewerSubtreeOf(roots, children);
  const exclude = Boolean(opts && opts.excludeReviewers);

  // the takeover roots are ONLY the fresh-takeover workers under THIS arm's leads. A run's
  // dev instance holds EVERY arm (`runViaDev` starts one dev CTM and the EM runs all of them), so an
  // unfiltered scan for `fresh takeover` rows would sum every OTHER arm's takeover into this arm too.
  const leadSubtree = new Set();
  for (const lead of allLeads) {
    leadSubtree.add(lead);
    for (const id of descendantsOf(lead, children)) leadSubtree.add(id);
  }
  const takeoverRoots = (Array.isArray(opts && opts.takeoverWorkerIds) ? opts.takeoverWorkerIds : [])
    .map(text).filter((id) => id && leadSubtree.has(id));
  const takeoverSubtree = new Set([...reviewerSubtreeOf(takeoverRoots, children)].filter((id) => !reviewerSubtree.has(id)));

  const leads = allLeads.filter((id) => !reviewerSubtree.has(id) && !takeoverSubtree.has(id));
  const prunedChildren = pruneEdges(children, [...roots, ...takeoverRoots]);
  const { usageForBase, takeoverBySession } = splitLeadModelSwitch(leads, usageBySession);
  const base = reportCostOfArm(leads, usageForBase, prunedChildren, reviewerIds);

  const reviewers = exclude ? { micros: 0, byModel: new Map(), models: [], calls: new Map() } : sumSessions([...reviewerSubtree], usageBySession);
  const reviewersUsd = microsToUsd(reviewers.micros);
  const reviewersByModel = Object.fromEntries([...reviewers.byModel].sort((a, b) => a[0].localeCompare(b[0])).map(([model, micros]) => [model, microsToUsd(micros)]));

  const takeover = exclude ? { micros: 0, byModel: new Map(), models: [], calls: new Map() } : aggregateCallLists(takeoverCallLists(takeoverSubtree, usageBySession, takeoverBySession));
  const takeoverUsd = microsToUsd(takeover.micros);
  const takeoverByModel = Object.fromEntries([...takeover.byModel].sort((a, b) => a[0].localeCompare(b[0])).map(([model, micros]) => [model, microsToUsd(micros)]));

  const inventory = roleInventory(leads, usageForBase, prunedChildren, reviewers.models, reviewers.calls, takeover.models, takeover.calls);

  return {
    total_usd: round(base.total_usd + reviewersUsd + takeoverUsd, 6),
    lead_usd: base.lead_usd,
    workers_usd: base.workers_usd,
    reviewers_usd: reviewersUsd,
    takeover_usd: takeoverUsd,
    per_landed_usd: base.per_landed_usd,
    by_model: mergeByModel(mergeByModel(base.by_model, reviewersByModel), takeoverByModel),
    ...inventory,
  };
}

/**
 * The DISTINCT models per role and the per-model call COUNT that the Cost interface carries on top of
 * the money split. `leads` are the NON-reviewer leads and `children` the reviewer-pruned index, so the
 * walk here sees exactly the same rows the money split does; `reviewerModels` is the pre-computed model
 * list of the reviewer subtree (the whole review, counted once).
 */
function roleInventory(laneSessions, usageBySession, children, reviewerModels = [], reviewerCalls = new Map(), takeoverModels = [], takeoverCalls = new Map()) {
  const calls = new Map(reviewerCalls);
  const models = { lead: new Set(), workers: new Set(), reviewers: new Set(reviewerModels), takeover: new Set(takeoverModels) };
  for (const [model, count] of takeoverCalls) calls.set(model, (calls.get(model) || 0) + count);
  const add = (sessionId, role) => {
    for (const call of usageBySession.get(sessionId) || []) {
      const model = text(call.model) || 'unknown';
      models[role].add(model);
      calls.set(model, (calls.get(model) || 0) + 1);
    }
  };
  for (const lead of Array.isArray(laneSessions) ? laneSessions : []) {
    add(lead, 'lead');
    for (const child of descendantsOf(lead, children)) add(child, 'workers');
  }
  return {
    models: {
      lead: [...models.lead].sort(),
      workers: [...models.workers].sort(),
      reviewers: [...models.reviewers].sort(),
      takeover: [...models.takeover].sort(),
    },
    calls: Object.fromEntries([...calls].sort((a, b) => a[0].localeCompare(b[0]))),
  };
}

/** Sum two `{model: usd}` maps (report.js#costOfArm's `by_model`), keyed and rounded the same way. */
function mergeByModel(a, b) {
  const out = { ...(a || {}) };
  for (const [model, usd] of Object.entries(b || {})) out[model] = round((out[model] || 0) + usd, 6);
  return Object.fromEntries(Object.entries(out).sort((x, y) => x[0].localeCompare(y[0])));
}

/**
 * A reviewer worker is one whose `launch_json` carries a review id. Two spellings exist:
 *   * `checkpointReviewId` — a lane-TRIAL checkpoint review (lib/lane-trial/report.js#isReviewerWorker);
 *   * `finalReviewId`      — a PROGRAM final review, the one a `review_policy:'final'` lane launches
 *                            (lib/lane-review/final-review.js:318,463 stamps exactly this key).
 * The harness runs program lanes, so the final reviewer the DL segment sees is the second spelling —
 * report.js#costOfArm classifies on `checkpointReviewId` alone, so the harness classifies here on
 * EITHER and hands its own reviewer-id set to `costOfArm`, which is why this file's own
 * `isReviewerWorker` is the one that decides the reviewers bucket.
 */
function isReviewerWorker(row) {
  const launch = asObject(row && row.launchJson);
  return Boolean(launch && (launch.checkpointReviewId || launch.finalReviewId));
}

/* ------------------------------------------------------------------ *
 * read-only sqlite helpers (a missing table/column reads as absent)
 * ------------------------------------------------------------------ */

/** The default opener: read-only + file-must-exist, exactly as bin/lane-trial-report.js:82. */
function defaultOpenDb(file) {
  return new DatabaseSync(file, { readOnly: true, fileMustExist: true });
}

function hasTable(db, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false; // expected: an unreadable handle reads as empty
  }
}

function tableColumns(db, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return new Set();
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => String(row.name)));
  } catch {
    return new Set(); // expected: a missing/unreadable table has no columns
  }
}

/** Open a DB read-only, or null when it is absent/unopenable — never throws at the caller. */
function openIfPresent(file, openDb) {
  if (!file) return null;
  try {
    return (openDb || defaultOpenDb)(file);
  } catch {
    return null; // expected: an absent data dir simply contributes nothing to the cost
  }
}

function closeQuietly(db) {
  if (!db) return;
  try { db.close(); } catch { /* expected: a failed close on a read-only handle is not the report */ }
}

/* ------------------------------------------------------------------ *
 * the reads
 * ------------------------------------------------------------------ */

/** The worker rows (the descendant tree + reviewer flags + provider session ids), camelCased. */
function readWorkers(coreDb) {
  if (!coreDb || !hasTable(coreDb, WORKER_TABLE)) return [];
  const cols = tableColumns(coreDb, WORKER_TABLE);
  const wanted = ['ctm_session_id', 'parent_ctm_session_id', 'launch_json', 'agent_session_id', 'title']
    .map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
  try {
    return coreDb.prepare(`SELECT ${wanted} FROM ${WORKER_TABLE}`).all().map((row) => ({
      ctmSessionId: text(row.ctm_session_id),
      parentCtmSessionId: text(row.parent_ctm_session_id),
      launchJson: row.launch_json == null ? '' : String(row.launch_json),
      agentSessionId: text(row.agent_session_id),
      title: text(row.title),
    }));
  } catch {
    return []; // expected: an unreadable worker table contributes no tree
  }
}

/**
 * Coerce a window bound (or a row timestamp) to epoch ms, or null when it cannot be understood.
 *
 * A RunRecord stores its `costWindow.since`/`until` as EPOCH MS NUMBERS
 * (`runner.js` writes `deps.clock()`'s value), and the dev ledger's `usage_calls.ts` column is an
 * INTEGER of the same unit. `Date.parse(<number>)` (and `Date.parse('<digits>')`) returns NaN, so the
 * old reader treated every numeric bound as "not a bound" and applied NO window at all. Accept:
 *   * a number (epoch ms);
 *   * a numeric string ("1795863910547", the ledger column read back as TEXT);
 *   * an ISO-8601 string ("2026-11-28T11:15:31.736Z").
 * Anything else (an empty/absent/unparsable value) is null — "no bound here", never a silent NaN.
 *
 * @param {number|string|bigint|null|undefined} value
 * @returns {number|null} epoch ms, or null when the value names no instant
 */
function toEpochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  const str = String(value).trim();
  if (!str) return null;
  // A pure numeric string is epoch ms (the ledger column, or a number that reached us as TEXT).
  if (/^-?\d+(?:\.\d+)?$/.test(str)) {
    const num = Number(str);
    return Number.isFinite(num) ? num : null;
  }
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * True when `ts` is inside [since, until]; a row whose ts cannot be read is KEPT (never silently
 * dropped). `since`/`until`/`ts` each accept a number (epoch ms), a numeric string, or an ISO string
 * — see `toEpochMs`. A bound that names no instant is treated as absent.
 */
function withinWindow(ts, since, until) {
  const s = toEpochMs(since);
  const u = toEpochMs(until);
  if (s === null && u === null) return true;
  const t = toEpochMs(ts);
  if (t === null) return true;
  if (s !== null && t < s) return false;
  if (u !== null && t > u) return false;
  return true;
}

/** session_id -> [{model, costMicros}] for the candidate ids, filtered to [since, until]. */
function readUsageBySession(usageDb, ids, { since, until } = {}) {
  const map = new Map();
  if (!usageDb || !hasTable(usageDb, USAGE_TABLE) || !ids.length) return map;
  const cols = tableColumns(usageDb, USAGE_TABLE);
  if (!cols.size) return map;
  const select = ['session_id', 'model', 'cost_micros', 'ts'].map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    let rows;
    try {
      rows = usageDb.prepare(`SELECT ${select} FROM ${USAGE_TABLE} WHERE session_id IN (${placeholders})`).all(...chunk);
    } catch {
      continue; // expected: a torn/locked read contributes nothing to this pass
    }
    for (const row of rows) {
      if (!withinWindow(row.ts == null ? '' : String(row.ts), since, until)) continue;
      const sid = String(row.session_id);
      if (!map.has(sid)) map.set(sid, []);
      // `ts` rides along: the legacy lead model switch is decided by the FIRST call in the window.
      map.get(sid).push({ model: text(row.model), costMicros: toNumber(row.cost_micros), ts: row.ts == null ? '' : String(row.ts) });
    }
  }
  return map;
}

/** One read of both databases, aggregated — the injectable `readOnce` seam's default. */
function readOnceFromDbs({ usageDbPath, coreDbPath, rootCtmSessionIds, reviewerRootIds, since, until, openDb, excludeReviewers } = {}) {
  const roots = Array.isArray(rootCtmSessionIds) ? rootCtmSessionIds.map(String).filter(Boolean) : [];
  const reviewerRoots = Array.isArray(reviewerRootIds) ? reviewerRootIds.map(String).filter(Boolean) : [];
  const coreDb = openIfPresent(coreDbPath, openDb);
  const usageDb = openIfPresent(usageDbPath, openDb);
  try {
    const workers = readWorkers(coreDb);
    const children = childIndex(workers);
    const reviewerIds = new Set(workers.filter(isReviewerWorker).map((row) => row.ctmSessionId).filter(Boolean));
    const candidates = new Set([...roots, ...reviewerRoots]);
    for (const row of workers) {
      if (row.ctmSessionId) candidates.add(row.ctmSessionId);
      if (row.agentSessionId) candidates.add(row.agentSessionId);
    }
    const raw = readUsageBySession(usageDb, [...candidates], { since, until });
    // Alias a worker's provider-transcript rows onto its CTM id, so the descendant walk (keyed on
    // CTM ids) finds them however the ledger spelled the session.
    for (const row of workers) {
      if (row.agentSessionId && row.agentSessionId !== row.ctmSessionId) {
        const aliasRows = raw.get(row.agentSessionId);
        if (aliasRows && aliasRows.length) raw.set(row.ctmSessionId, [...(raw.get(row.ctmSessionId) || []), ...aliasRows]);
      }
    }
    return costOfArm(roots, raw, children, reviewerIds, reviewerRoots, {
      excludeReviewers: Boolean(excludeReviewers),
      takeoverWorkerIds: takeoverWorkerIdsOf(workers),
    });
  } finally {
    closeQuietly(coreDb);
    closeQuietly(usageDb);
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** The Cost the interface returns: the report shape projected onto the interface's public names. */
function toCost(arm, settled) {
  return {
    usd: arm.total_usd,
    lead: arm.lead_usd,
    workers: arm.workers_usd,
    reviewers: arm.reviewers_usd,
    takeover: arm.takeover_usd,
    byModel: arm.by_model,
    models: arm.models,
    calls: arm.calls,
    settled,
  };
}

/**
 * Read the cost of one arm's lead sessions and their delegated descendants.
 *
 * `reviewerRootIds` names the arm's OUT-OF-TREE reviewer sessions: a program final review's worker is
 * not delegated under the lane lead (lib/lane-review/final-review.js launches it under its own
 * parent), so it would otherwise be invisible here. Each such root and its whole subtree is bucketed
 * under `reviewers`, alongside the launch_json `finalReviewId`/`checkpointReviewId` classification.
 *
 * Re-reads until two consecutive reads agree (an asynchronously-ingested ledger needs that) or
 * `settleMs` runs out; `settled` says which happened. `readOnce` is the injectable seam — a test
 * supplies a reader whose two passes differ to observe `settled:false` with no database at all.
 *
 * @param {{usageDbPath?:string, coreDbPath?:string, rootCtmSessionIds?:string[],
 *          reviewerRootIds?:string[], since?:string|null,
 *          until?:string|null, excludeReviewers?:boolean, settleMs?:number, now?:()=>number,
 *          sleep?:(ms:number)=>Promise<void>,
 *          openDb?:(file:string)=>object, readOnce?:Function}} opts
 */
async function readCost(opts = {}) {
  const {
    usageDbPath = null,
    coreDbPath = null,
    rootCtmSessionIds = [],
    reviewerRootIds = [],
    since = null,
    until = null,
    excludeReviewers = false,
    settleMs = DEFAULT_SETTLE_MS,
    now = Date.now,
    sleep = sleepMs,
    openDb,
    readOnce,
  } = opts;
  const reader = typeof readOnce === 'function' ? readOnce : readOnceFromDbs;
  const args = { usageDbPath, coreDbPath, rootCtmSessionIds, reviewerRootIds, since, until, openDb, excludeReviewers: Boolean(excludeReviewers) };
  const budget = Math.max(0, toNumber(settleMs));
  const deadline = now() + budget;

  let last = null;
  let prevKey = null;
  for (;;) {
    const arm = await reader(args);
    last = arm;
    const key = JSON.stringify(arm);
    if (prevKey !== null && key === prevKey) return toCost(arm, true);
    if (budget === 0) return toCost(arm, false);
    if (now() >= deadline) return toCost(arm, false);
    prevKey = key;
    const remaining = deadline - now();
    if (remaining <= 0) return toCost(arm, false);
    await sleep(Math.min(SETTLE_POLL_MS, remaining));
  }
}

module.exports = {
  readCost,
  readOnceFromDbs,
  // exported for the focused test and for callers that want the raw pieces
  childIndex,
  descendantsOf,
  isReviewerWorker,
  // the takeover classifier — the same one the reader and the replay report use.
  isTakeoverWorker,
  workerTitleOf,
  takeoverWorkerIdsOf,
  splitLeadModelSwitch,
  costOfArm,
  microsToUsd,
  withinWindow,
  toEpochMs,
  TAKEOVER_WORKER_TITLE,
  MICROS_PER_USD,
  DEFAULT_SETTLE_MS,
};

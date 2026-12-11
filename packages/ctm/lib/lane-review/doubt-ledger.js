'use strict';

// The LEDGER
// COLLECTION the final-review door performs — the lead's report (the request's optional `ledger_path`)
// plus every implementation worker's report of the lane — into the `sources` shape the shared
// `renderLedgerSideFile` renders, and the id round-trip the settle re-reads.
//
// PURE-ISH, DEPENDENCIES INJECTED. Nothing here requires `fs`, `path`, a database or the environment: the
// caller hands in a `readText`/`stat`/`listWorkers` (so the module is table-testable and the door keeps
// its single serving-thread I/O seam). The only top-level requires are the shared work-ledger primitive
// (node core, no I/O) and this package's constants; `laneWorktree` lazily requires the leaf
// `../program/store-read` (a pure reader over a caller's handle, no cycle) so this ledger module can also
// hold the door's ticket→worktree façade.
//
// NEVER STALLS. A missing/unreadable/over-size/out-of-tree ledger is a SOURCE
// (`ledger missing: <reason>`), never a refusal of the review; the reviewer still opens.
//
// THE ID ROUND-TRIP. The side file's `## Doubts you must row` list is what the reviewer must row, and the
// settle recomputes the SAME list by re-reading that section (`parseRequiredDoubtIds`) rather than by
// re-collecting — so a CTM restart between the request and the settle still knows the required ids, and
// the reviewer's parser and the settle can never disagree by construction.

const path = require('node:path');
const { parseWorkLedger, renderLedgerSideFile, doubtsRequiringCheck } = require('@memda/shared/work-ledger');
const { LEDGER_MAX_BYTES, DOUBT_CHECKS } = require('./constants');
// The tested-means-receipted flag, read at CALL time through the ONE
// registered reader (a raw process.env read is refused by tools/flag-lint.js).
const { testedNeedsReceiptEnabled, relatedSitesEnabled } = require('./final-review-flag');
// The evidence-field parser — the ONE definition a `doubts[]` row shares with a
// finding (`./finding-evidence.js`, a pure leaf). `readDoubtRows` parses the three fields; the caller runs
// the CHECK over the returned rows (the check needs the door's injected store/rev ctx, so it stays there).
const { readEvidenceFields } = require('./finding-evidence');

/** The reviewer side file's extension, beside the diff/context side files (`<head12>[.s2].ledger.md`). */
const LEDGER_SIDE_EXT = 'ledger.md';
/** The one doubt disposition counted as open — the closed vocabulary is the shared parser's. */
const OPEN_RISK = 'open_risk';
/** The section heading the reviewer sees and the settle re-parses. ONE literal, shared by both. */
const MUST_ROW_HEADING = '## Doubts you must row';
/** The lane lead's workers, launch order, never hidden — the fallback reader for a bare test handle.
 *  `runtime_json` carries the terminal completeness block the RS rows read; the production
 *  reader `listWorkerSessionsByParent` already `SELECT *`s every column, so this only mirrors it. */
const WORKER_SESSIONS_SQL = 'SELECT ctm_session_id, report_path, created_at, generation, launch_json, runtime_json '
  + "FROM worker_sessions WHERE parent_ctm_session_id = ? AND hidden_at = '' ORDER BY created_at ASC";

/** A trimmed string; `null`/`undefined` become ''. */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** Whether `abs` is `root` itself or lives under it (a plain prefix test, both already resolved). */
function underRoot(abs, root) {
  if (!root) return false;
  const base = path.resolve(root);
  return abs === base || abs.startsWith(base + path.sep);
}

/**
 * Read one ledger file and parse it. Bounded and sandboxed: a path outside `allowedRoots` is refused
 * BEFORE any read, and a file larger than `limitBytes` is refused WITHOUT being read fully. ASYNC — the
 * caller passes `readText`/`stat` (the door's serving-thread fs seam).
 *
 * @param {string} filePath the caller-supplied path (absolute or relative to the process cwd)
 * @param {{allowedRoots?:string[], limitBytes?:number, readText:Function, stat:Function}} opts
 * @returns {Promise<{ok:true, ledger:object} | {ok:false, reason:string}>}
 */
async function readLedgerFile(filePath, opts = {}) {
  const raw = text(filePath).trim();
  if (!raw) return { ok: false, reason: 'no_block' };
  const abs = path.resolve(raw);
  const roots = Array.isArray(opts.allowedRoots) ? opts.allowedRoots.filter(Boolean) : [];
  if (roots.length && !roots.some((root) => underRoot(abs, root))) return { ok: false, reason: 'outside_worktree' };
  const limit = Number.isFinite(opts.limitBytes) ? opts.limitBytes : LEDGER_MAX_BYTES;
  let stat = null;
  try {
    stat = await opts.stat(abs);
  } catch {
    // REPORT (as data): a path that does not exist is a missing source, never a refusal of the review.
    return { ok: false, reason: 'missing' };
  }
  if (stat && Number.isFinite(stat.size) && stat.size > limit) return { ok: false, reason: 'too_large' };
  let contents;
  try {
    contents = await opts.readText(abs, 'utf8');
  } catch {
    // REPORT (as data): an unreadable file is a missing source; the reviewer still opens.
    return { ok: false, reason: 'unreadable' };
  }
  return parseWorkLedger(typeof contents === 'string' ? contents : text(contents));
}

/** The `sources` row for one parsed (or failed) ledger: the shape `renderLedgerSideFile` renders. */
function toSource(label, title, result) {
  if (result && result.ok) return { label, title, ok: true, ledger: result.ledger };
  return { label, title, ok: false, reason: (result && result.reason) || 'no_block' };
}

/** A worker row's launch record, or null — an unreadable launch record is "not a review worker". */
function launchRecord(row) {
  try {
    return row && row.launch_json ? JSON.parse(row.launch_json) : null;
  } catch {
    // expected: a worker with malformed launch_json -- treated as an implementation worker, not a review
    return null;
  }
}

/** Whether a worker row is a REVIEWER (its launch record names a review id) — reviewers carry no ledger. */
function isReviewWorker(row) {
  const recipe = launchRecord(row);
  return Boolean(recipe && (recipe.finalReviewId || recipe.checkpointReviewId));
}

/** The worker session id of a row (`listWorkerSessionsByParent` returns raw `worker_sessions` columns). */
function workerIdOf(row) {
  return text(row && (row.ctm_session_id || row.ctmSessionId));
}

/** The report path a worker row records. */
function workerReportPath(row) {
  return text(row && (row.report_path || row.reportPath));
}

/**
 * Whether the RS rows are collected. An injected `deps.relatedSitesEnabled`
 * (boolean OR zero-arg function) wins so a test can name the answer outright; otherwise the flag is read
 * at CALL time through the one registered reader (`./final-review-flag`), never a raw `process.env`.
 * @param {object} deps
 * @returns {boolean}
 */
function relatedSitesEnabledFor(deps) {
  if (deps && typeof deps.relatedSitesEnabled === 'function') return deps.relatedSitesEnabled() === true;
  if (deps && deps.relatedSitesEnabled !== undefined) return deps.relatedSitesEnabled === true;
  return relatedSitesEnabled();
}

/**
 * One worker row's leftover sites — `runtime_json.completeness.unaddressed` when the
 * completeness block is `state:'ok'` and lists a non-empty array, else `[]`. NEVER throws: a `runtime_json`
 * that is not valid JSON (or not an object) is IGNORED, so a stale/malformed column can never hide the
 * worker's other ledger rows or the review itself.
 * @param {object} row a `worker_sessions` row (`runtime_json` a JSON string or an object)
 * @param {boolean} enabled the resolved flag
 * @returns {Array<object>}
 */
function relatedSitesForRow(row, enabled) {
  if (!enabled) return [];
  let runtime = row && row.runtime_json;
  if (typeof runtime === 'string') {
    try {
      runtime = JSON.parse(runtime);
    } catch {
      // expected: a malformed runtime_json column is ignored -- it must never stall the review
      return [];
    }
  }
  const completeness = runtime && typeof runtime === 'object' && !Array.isArray(runtime) ? runtime.completeness : null;
  if (!completeness || completeness.state !== 'ok') return [];
  return Array.isArray(completeness.unaddressed) ? completeness.unaddressed : [];
}

/**
 * Collect the lane's ledger sources in review order: the lead first (label `L`), then each
 * implementation worker (labels `W1..Wn`, launch order).
 *
 * Worker sources come from `listWorkers(leadCtmSessionId)` — the `worker_sessions` rows whose
 * `parent_ctm_session_id` is the lane lead — WITHOUT reviewer workers (a reviewer row carries a
 * `finalReviewId`/`checkpointReviewId` in its launch record and has no ledger of its own). A read
 * failure answers `[]` rather than throwing (never stall the review on a ledger read).
 *
 * Each worker row's `runtime_json.completeness.unaddressed` rides onto its source as
 * `relatedSites` when the RS collection is on (see {@link relatedSitesEnabledFor}) and the block is `ok`.
 *
 * @param {{leadPath?:string, leadCtmSessionId?:string, listWorkers?:Function,
 *   readText:Function, stat:Function, allowedRoots?:string[], limitBytes?:number,
 *   relatedSitesEnabled?:boolean|Function}} deps
 * @returns {Promise<Array<{label:string, title?:string, ok?:boolean, ledger?:object, reason?:string,
 *   relatedSites?:Array<object>}>>}
 */
async function collectLedgerSources(deps = {}) {
  const opts = {
    readText: deps.readText, stat: deps.stat, allowedRoots: deps.allowedRoots, limitBytes: deps.limitBytes,
  };
  const sources = [];
  // The LEAD is always present: with no `ledger_path` it renders `ledger missing: no_block`, which is
  // exactly what the "no ledger anywhere" side file must say.
  sources.push(toSource('L', 'lead', await readLedgerFile(deps.leadPath, opts)));

  let rows = [];
  if (typeof deps.listWorkers === 'function' && deps.leadCtmSessionId) {
    try {
      rows = deps.listWorkers(deps.leadCtmSessionId) || [];
    } catch {
      // REPORT (as data): an unreadable worker set means no worker sources; the reviewer still opens.
      rows = [];
    }
  }
  // The RS collection is gated ONCE per call (the flag is read at call time; an injected
  // boolean/function on `deps` wins for tests). Off → no source carries `relatedSites` and the side file
  // is exactly today's bytes.
  const rsEnabled = relatedSitesEnabledFor(deps);
  let index = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!workerIdOf(row) || isReviewWorker(row)) continue;
    index += 1;
    const source = toSource(`W${index}`, 'worker', await readLedgerFile(workerReportPath(row), opts));
    // Attach the leftovers EVEN when the worker's own ledger is missing/unreadable: a report CTM could
    // not parse must not hide a site the reviewer still has to rule on.
    const relatedSites = relatedSitesForRow(row, rsEnabled);
    if (relatedSites.length) source.relatedSites = relatedSites;
    sources.push(source);
  }
  return sources;
}

/**
 * Render the reviewer side file for `sources` — a thin pass-through to the shared renderer, kept here so
 * the door imports ONE module for the whole collection.
 * @param {Array<object>} sources
 * @param {{needReceipt?:boolean, lookupReceipts?:Function}} [receipts] the receipt-lookup seam (optional)
 * @returns {string} markdown
 */
function renderReviewLedger(sources, receipts) {
  return renderLedgerSideFile({ sources: Array.isArray(sources) ? sources : [] }, receipts);
}

/**
 * The required-doubt ids of `sources` — the ids the reviewer must row, and the ids the settle
 * recomputes from the side file. The ONE definition is the shared `doubtsRequiringCheck`.
 * @param {Array<object>} sources
 * @param {{needReceipt?:boolean, lookupReceipts?:Function}} [receipts] the receipt-lookup seam (optional)
 * @returns {string[]}
 */
function requiredDoubtIdsOf(sources, receipts) {
  return doubtsRequiringCheck(sources, receipts);
}

/**
 * The receipt seam the shared `doubtsRequiringCheck` reads — the
 * CTM_TESTED_NEEDS_RECEIPT flag (read at CALL time; an injected `d.testedNeedsReceipt` wins for a test)
 * plus the door's `lookupReceipts` store read (already on `d`). The ONE flag read here keeps
 * the shared predicate pure.
 * @param {object} d the resolved door deps
 * @returns {{needReceipt:boolean, lookupReceipts:Function|null}}
 */
function ledgerReceiptSeam(d = {}) {
  const needReceipt = d.testedNeedsReceipt === undefined ? testedNeedsReceiptEnabled() : d.testedNeedsReceipt === true;
  return { needReceipt, lookupReceipts: typeof d.lookupReceipts === 'function' ? d.lookupReceipts : null };
}

/**
 * Every `conflicts[]` row the collected SOURCES carry, flattened to
 * `{label, findingId, test, resolution, why}` in source order (lead first, then workers). The final
 * brief's "Raised doubts" section lists these so the reviewer rules on each one; the door threads the
 * SAME `ctx.ledgerSources` here, so no file is read a second time. PURE: no I/O, never throws — a source
 * with no ledger, or a malformed row, simply contributes nothing.
 * @param {Array<{label:string, ok?:boolean, ledger?:object}>} sources
 * @returns {Array<{label:string, findingId:string, test:string, resolution:string, why:string}>}
 */
function collectConflicts(sources) {
  const list = Array.isArray(sources) ? sources : [];
  const conflicts = [];
  for (const source of list) {
    if (!source || source.ok === false || !source.ledger) continue;
    const label = source.label !== undefined && source.label !== null ? String(source.label) : '';
    const rows = Array.isArray(source.ledger.conflicts) ? source.ledger.conflicts : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      conflicts.push({
        label,
        findingId: text(row.finding_id),
        test: text(row.test),
        resolution: text(row.resolution),
        why: text(row.why),
      });
    }
  }
  return conflicts;
}

/**
 * Re-read the required ids from a RENDERED side file — the settle's path (a CTM restart between the
 * request and the settle has no in-memory source list). PURE: the `## Doubts you must row` section's
 * `- <id>` bullets, in order; `(none)` and anything before the heading are ignored. A file without the
 * heading answers `[]` (never a refusal).
 * @param {string} markdown
 * @returns {string[]}
 */
function parseRequiredDoubtIds(markdown) {
  const lines = text(markdown).split('\n');
  const start = lines.findIndex((line) => line.trim() === MUST_ROW_HEADING);
  if (start === -1) return [];
  const ids = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break; // the next section ends the list
    const match = /^\s*-\s+(\S+)\s*$/.exec(line);
    if (!match) continue;
    if (match[1] === '(none)') continue;
    ids.push(match[1]);
  }
  return ids;
}

/**
 * The side-file NAME for one reviewer slot, under `<cwd>/.ctm-checkpoint/`.
 * Slot 1 keeps today's name byte-for-byte (`final-<head12>.<ext>`); slot 2 carries the `.s2` infix
 * (`final-<head12>.s2.<ext>`) so neither reviewer can read the other's evidence. Moved out of
 * lib/lane-review/final-review.js (that hub file is at its size cap) so the ledger reader, the
 * ledger writer and the review door share ONE name definition.
 */
function sideFileName(head12, slot, ext = LEDGER_SIDE_EXT) {
  return `final-${head12}${Number(slot) === 2 ? '.s2' : ''}.${ext}`;
}

/** The production fs seam (async `node:fs/promises`, no git subprocess) — the door's ledger I/O. */
function defaultReaders() {
  const fsp = require('node:fs/promises');
  return { readText: (file, enc) => fsp.readFile(file, enc), stat: (file) => fsp.stat(file) };
}

/** The production worker reader: the lane lead's `worker_sessions` rows in launch order (never hidden). */
function defaultListWorkers(db) {
  return (leadCtmSessionId) => {
    const id = text(leadCtmSessionId).trim();
    if (!id || !db) return [];
    // The db module binds the production reader; the raw SQL is the fallback for a bare test handle.
    if (typeof db.listWorkerSessionsByParent === 'function') return db.listWorkerSessionsByParent(id);
    return typeof db.prepare === 'function' ? db.prepare(WORKER_SESSIONS_SQL).all(id) : [];
  };
}

/** The roots a `ledger_path` may name: the lane worktree, plus the shared worker-reports directory. */
function defaultLedgerRoots(cwd) {
  const roots = [];
  if (cwd) roots.push(path.resolve(String(cwd)));
  try {
    roots.push(path.join(require('../data-dir').getDataDir(), 'worker-reports'));
  } catch {
    // expected: no resolvable data dir -- the lane worktree is then the only allowed root
  }
  return roots;
}

/** Re-read the required ids from a RENDERED side file — the settle's restart-safe path. Never throws. */
async function requiredDoubtIdsFromFile(filePath, readText) {
  try {
    return parseRequiredDoubtIds(await readText(filePath, 'utf8'));
  } catch {
    // expected: the side file is gone (flag off when the review opened) -- no required ids, never a refusal
    return [];
  }
}

/**
 * PURE: validate a verdict block's OPTIONAL `doubts[]`. `undefined`/`null` is no key at all
 * (backward compatible); any other non-array, a row that is not an object, an empty `id`/`evidence`, or
 * a `check` outside `DOUBT_CHECKS` is `{ok:false}` — the caller maps that to its existing bad-shape
 * refusal, `bad_finding`, so the refusal vocabulary gains no fourth name for a malformed row.
 *
 * A row also carries the SAME evidence fields a finding does — `evidence_kind`
 * (default `reasoning`), `unsettleable` and `tried` — parsed here by `./finding-evidence.js`
 * (`readEvidenceFields`, the ONE definition shared with the finding parser). The fields ride along on the
 * returned row so the caller can run the evidence check over them; a malformed field is `{ok:false}` — the
 * same `bad_finding`.
 * @param {*} raw the block's `doubts` value
 * @returns {{ok:true, doubts:Array<object>} | {ok:false}}
 */
function readDoubtRows(raw) {
  if (raw === undefined || raw === null) return { ok: true, doubts: [] };
  if (!Array.isArray(raw)) return { ok: false };
  const doubts = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: false };
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const evidence = typeof row.evidence === 'string' ? row.evidence.trim() : '';
    if (!id || !evidence || !DOUBT_CHECKS.includes(row.check)) return { ok: false };
    const doubt = { id, check: String(row.check), evidence: String(row.evidence) };
    // The row's `evidence_kind`/`unsettleable`/`tried` (the same parser as the finding); its own
    // required `evidence` is the parent's field, so the finding cap does not re-validate it here.
    if (readEvidenceFields(row, doubt, { evidence: false })) return { ok: false };
    doubts.push(doubt);
  }
  return { ok: true, doubts };
}

/**
 * PURE: the two doubt-coverage refusals. `doubt_unchecked` when a required id has no row;
 * `real_gap_without_finding` when a `real_gap` row cites no blocking finding. Answers the reason, or `''`.
 * @param {Array<{id:string, check:string}>} doubts the parsed rows
 * @param {string[]} requiredDoubtIds the ids the side file's "Doubts you must row" list names
 * @param {Array<{severity:string, text:string, fullText?:string}>} findings the parsed findings
 * @returns {string}
 */
function doubtGaps(doubts, requiredDoubtIds, findings) {
  const rowed = new Set((Array.isArray(doubts) ? doubts : []).map((row) => row.id));
  for (const id of Array.isArray(requiredDoubtIds) ? requiredDoubtIds : []) {
    if (!rowed.has(String(id))) return 'doubt_unchecked';
  }
  for (const row of Array.isArray(doubts) ? doubts : []) {
    if (row.check !== 'real_gap') continue;
    // The id must stand ALONE: `W1.D2` is not cited by a finding that only mentions `W1.D20`, so the
    // match is an escaped literal with a `(?!\d)` guard, never a bare substring `includes`.
    const citation = doubtCitationRe(row.id);
    // The citation is tested against the UNtruncated text: the parser keeps `text` capped at
    // FINDINGS_TEXT_MAX for the stored row, and carries the full string in `fullText`, so a doubt cited
    // past the cap still counts. A finding with no `fullText` (any caller that built one by hand) falls
    // back to `text`.
    const cited = (Array.isArray(findings) ? findings : [])
      .some((finding) => finding.severity === 'blocking'
        && citation.test(String(finding.fullText == null ? finding.text : finding.fullText)));
    if (!cited) return 'real_gap_without_finding';
  }
  return '';
}

/** The citation pattern for one doubt id: the id escaped, with no digit allowed immediately after. */
function doubtCitationRe(id) {
  return new RegExp(`${String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`);
}

/**
 * The door's collection façade — the lane's ledger SOURCES for ONE request, or `null`
 * when the flag is off (then no side file is written and no id is required). `d` is the door's resolved
 * deps bag; every seam is optional and falls back to the production reader. NEVER throws.
 * @param {object} d the resolved door deps
 * @param {{input?:object, callerCtmSessionId?:string, cwd?:string}} ctx the request context
 * @returns {Promise<Array<object>|null>}
 */
async function collectLedgers(d = {}, ctx = {}) {
  if (d.doubtLedgerEnabled === false) return null;
  const readers = defaultReaders();
  try {
    const sources = await collectLedgerSources({
      leadPath: ctx.input && ctx.input.ledgerPath, leadCtmSessionId: ctx.callerCtmSessionId,
      listWorkers: typeof d.listLeadWorkers === 'function' ? d.listLeadWorkers : defaultListWorkers(d.db),
      readText: typeof d.readLedgerText === 'function' ? d.readLedgerText : readers.readText,
      stat: typeof d.statLedgerFile === 'function' ? d.statLedgerFile : readers.stat,
      allowedRoots: Array.isArray(d.ledgerAllowedRoots) ? d.ledgerAllowedRoots : defaultLedgerRoots(ctx.cwd),
      // The RS seam rides through, so a test can inject the answer and production reads the
      // flag inside collectLedgerSources (the one place that owns the worker rows).
      relatedSitesEnabled: d.relatedSitesEnabled,
    });
    // Any prior settled review of this lane with OPEN reviewer doubts is its
    // OWN source, appended AFTER L and W1..Wn so the existing ids never shift. This is what makes the next
    // round's reviewer row the doubt ids (`doubt_unchecked`) and the settle record their closures.
    const ticketId = ctx.lane && ctx.lane.ticketId;
    return sources.concat(reviewerDoubtSourcesForLane(d.db, ticketId));
  } catch (error) {
    // REPORT: a broken collection must never refuse the review — the reviewer still opens.
    console.warn(`[final-review] ledger collection failed: ${error && error.message}`);
    return [];
  }
}

/**
 * One review row's REQUIRED doubt ids, re-read from ITS OWN ledger side file — the
 * settle's restart-safe path (the file is the review's durable record, so a CTM restart between the
 * request and the settle still knows the ids). `[]` when the flag is off, no worktree, or no file.
 * @param {{enabled?:boolean, cwd?:string, briefDir?:string, head?:string, slot?:number,
 *   readText?:Function}} args
 * @returns {Promise<string[]>}
 */
async function requiredDoubtIdsForRow(args = {}) {
  if (args.enabled === false || !args.cwd) return [];
  const readers = defaultReaders();
  const file = path.join(String(args.cwd), String(args.briefDir), sideFileName(String(args.head || '').slice(0, 12), args.slot));
  return requiredDoubtIdsFromFile(file, typeof args.readText === 'function' ? args.readText : readers.readText);
}

/**
 * The door's per-REQUEST collection façade — the lane's ledger SOURCES onto the request
 * `ctx`, plus the `conflicts[]` rows those SAME sources record (so the "Raised doubts" section
 * lists them WITHOUT a second file read). Kept here so the door hub holds ONE call rather than two, and
 * no `ctx` shape escapes this module. `ctx` is mutated in place.
 * @param {object} d the resolved door deps
 * @param {{input?:object, callerCtmSessionId?:string, cwd?:string}} ctx the request context
 * @returns {Promise<object>} the same `ctx`
 */
async function attachRequestLedgers(d, ctx) {
  ctx.ledgerSources = await collectLedgers(d, ctx);
  ctx.ledgerReceipts = ledgerReceiptSeam(d);
  ctx.conflicts = collectConflicts(ctx.ledgerSources);
  return ctx;
}

/** The lane's worktree path for a ticket id, or '' — an unreadable lane is REPORTED, never thrown. */
function laneWorktree(d, ticketId) {
  try {
    const lane = require('../program/store-read').getLane(d.db, ticketId);
    const ws = lane && lane.placement && lane.placement.workspace;
    return ws && ws.path ? String(ws.path) : '';
  } catch (error) {
    // REPORT: an unreadable lane only costs the side-file path -- no required ids, never a refusal.
    console.warn(`[final-review] could not read lane ${ticketId} for the ledger: ${error && error.message}`);
    return '';
  }
}

/**
 * The settle's required-doubt ids for ONE row — the lane's worktree resolved from
 * the row's ticket, then that row's OWN ledger side file re-read (restart-safe). A façade over
 * `requiredDoubtIdsForRow`, so the door hub holds ONE call; `[]` when the flag is off, the lane is
 * unreadable, or the file is gone.
 * @param {object} d the resolved door deps
 * @param {object} row the settled review row
 * @param {{briefDir?:string}} [args]
 * @returns {Promise<string[]>}
 */
async function requiredDoubtIdsForSettleRow(d, row, args = {}) {
  return requiredDoubtIdsForRow({
    enabled: d.doubtLedgerEnabled, cwd: laneWorktree(d, row && row.ticketId), briefDir: args.briefDir,
    head: row && row.head, slot: row && row.reviewerSlot, readText: d.readLedgerText,
  });
}

/**
 * Store one `lane_review_doubt_checks` row per verdict `doubts[]` row, through the
 * door's owner-mutation seam. A no-op with no rows. A FAILED write is REPORTED, never thrown: the verdict
 * is already settled and the lead's notice already went out, so a broken ledger write must not un-settle
 * the review (the same discipline `markFinalReviewEscalated`'s caller uses).
 * @param {Function} mutate the door's `laneReviewMutate(op, args)` seam
 * @param {string} reviewId the settled review row
 * @param {Array<{id:string, check:string, evidence:string}>} doubts the parsed verdict rows
 */
function storeDoubtChecks(mutate, reviewId, doubts) {
  if (typeof mutate !== 'function' || !Array.isArray(doubts) || !doubts.length) return;
  try {
    mutate('insertDoubtChecks', {
      reviewId,
      checks: doubts.map((row) => ({ doubtId: row.id, checkResult: row.check, evidence: row.evidence })),
    });
  } catch (error) {
    // REPORT: the verdict and the notice are already written — a failed ledger write is never fatal.
    console.warn(`[final-review] could not record the doubt checks for ${reviewId}: ${error && error.message}`);
  }
}

// ===================================================================================================
// The
// REVIEWER-DOUBT source. An approve that opened doubts (`doubts_open`/`reviewer_doubt_ids`)
// re-enters the NEXT round's ledger as its OWN source, labelled `R<round>`, so the side file's
// "## Doubts you must row" list makes the reviewer row them (`doubt_unchecked`). "The lead closes the
// doubts in its work ledger, passed with memda_checkpoint_review {kind:'final',
// ledger_path}" — the reviewer's `not_a_gap`/`handled_ok` row is what the door records as the closure.
// ===================================================================================================

/** The reviewer-ledger source TITLE (the shared renderer draws `## <label> — <title>`). */
const REVIEWER_SOURCE_TITLE = 'reviewer doubts';
/** Reviewer sources are collected for the reviews of at most this many rounds back. */
const REVIEWER_ROUNDS_BACK = 3;
/** The checks that CLOSE an open doubt (a `real_gap` row is a new gap, its own path). */
const CLOSING_CHECKS = Object.freeze(['handled_ok', 'not_a_gap']);
/** A qualified reviewer-doubt id — `R<round>.D<k>` (a `reviewer_doubt_ids` element). */
const REVIEWER_DOUBT_RE = /^R(\d+)\.(D\d+)$/;
/** A reviewer-doubt SOURCE's label — `R<round>`. The lead's own source is `L`, workers' are `W1..Wn`. */
const REVIEWER_LABEL_RE = /^R\d+$/;
/** The lead's source label (see `collectLedgerSources`): the one source whose rows may re-dispose an R doubt. */
const LEAD_LABEL = 'L';
/** The settled reviews of a lane that opened R doubts, newest round first. */
const REVIEWS_WITH_DOUBTS_SQL = 'SELECT id, round, head, reviewer_doubt_ids FROM lane_final_reviews '
  + 'WHERE ticket_id = ? AND doubts_open > 0 ORDER BY round DESC LIMIT ?';
/** Every review row of a lane that carries ids — the closure origin lookup (id + head only). */
const REVIEW_ORIGINS_SQL = 'SELECT id, head, reviewer_doubt_ids FROM lane_final_reviews '
  + 'WHERE ticket_id = ? AND reviewer_doubt_ids IS NOT NULL';
/** The recorded `doubts[]` checks of one review (`lane_review_doubt_checks`). */
const DOUBT_CHECKS_SQL = 'SELECT doubt_id, check_result, evidence FROM lane_review_doubt_checks WHERE review_id = ? ORDER BY doubt_id';
/** The closures already recorded against one review (`lane_review_doubt_closures`). */
const DOUBT_CLOSURES_SQL = 'SELECT doubt_id FROM lane_review_doubt_closures WHERE review_id = ?';

/** The reviewer source LABEL for round `round` (`R<round>`; a non-finite round is round 1). */
function reviewerLabel(round) {
  return `R${Number.isFinite(Number(round)) ? Number(round) : 1}`;
}

/** Split a qualified id `R<round>.D<k>` into `{label, round, raw}`, or `null` for a non-R id. */
function splitReviewerDoubtId(id) {
  const match = REVIEWER_DOUBT_RE.exec(text(id));
  return match ? { label: `R${match[1]}`, round: Number(match[1]), raw: match[2] } : null;
}

/** A JSON array of strings from a column value; anything else is `[]`. */
function jsonStringArray(raw) {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    /* expected: a malformed ids column names no ids, so it contributes no source rather than throwing */
    return [];
  }
}

/**
 * ONE reviewer-ledger source from a settled review that opened R doubts. `ids` are the review's
 * `reviewer_doubt_ids` (qualified, `R<round>.D<k>`); `checks` are its recorded `lane_review_doubt_checks`
 * rows (`{doubt_id, check_result, evidence}`). Only the ids that match `round`'s label are kept, and each
 * becomes doubt `D<k>` with disposition `open_risk` — a source with no doubt is `null` (the collector skips
 * it). PURE: no I/O, never throws.
 * @returns {{label:string, title:string, ok:true, ledger:{doubts:Array<object>}}|null}
 */
function reviewerDoubtSource({ round, ids, checks } = {}) {
  const label = reviewerLabel(round);
  const checkOf = new Map();
  for (const row of Array.isArray(checks) ? checks : []) {
    if (row && typeof row === 'object') checkOf.set(text(row.doubt_id !== undefined ? row.doubt_id : row.doubtId), row);
  }
  const doubts = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    const split = splitReviewerDoubtId(id);
    if (!split || split.label !== label) continue;
    const row = checkOf.get(split.raw) || {};
    const checkResult = text(row.check_result !== undefined ? row.check_result : row.checkResult);
    const evidence = text(row.evidence);
    doubts.push({ id: split.raw, text: `[doubt·${checkResult}] ${evidence}`, disposition: OPEN_RISK, evidence });
  }
  return doubts.length ? { label, title: REVIEWER_SOURCE_TITLE, ok: true, ledger: { doubts } } : null;
}

/**
 * The ids the LEAD must still close — the shared `doubtsRequiringCheck` over the reviewer source as
 * the LEAD's ledger re-dispositioned it. A doubt the lead's ledger names with a closing disposition
 * (`tested`, or `handled` with test evidence) drops out; a doubt the lead omits, or marks `open_risk`,
 * stays. PURE: no I/O, never throws.
 * @param {{reviewerSource:object, leadLedger:object, opts?:object}} args `opts` is the shared checker's
 *   Seam (`{needReceipt, lookupReceipts}`); omitted = today's evidence rule.
 * @returns {string[]}
 */
function openReviewerDoubtIds({ reviewerSource, leadLedger, opts } = {}) {
  if (!reviewerSource || !reviewerSource.ledger || !Array.isArray(reviewerSource.ledger.doubts)) return [];
  const byId = new Map();
  const leadRows = leadLedger && Array.isArray(leadLedger.doubts) ? leadLedger.doubts : [];
  for (const row of leadRows) if (row && row.id !== undefined) byId.set(String(row.id), row);
  const label = text(reviewerSource.label);
  const merged = reviewerSource.ledger.doubts.map((doubt) => {
    const lead = byId.get(`${label}.${doubt.id}`);
    return lead ? { ...doubt, disposition: lead.disposition, evidence: text(lead.evidence) } : doubt;
  });
  return doubtsRequiringCheck([{ label, ledger: { doubts: merged } }], opts);
}

/** Whether `source` is a reviewer-doubt source: a `R<round>` label over a parsed ledger. */
function isReviewerSource(source) {
  return Boolean(source && source.ledger && REVIEWER_LABEL_RE.test(text(source.label)));
}

/** The lead's parsed ledger among a request's collected `sources`, or `undefined` (no lead source/refused). */
function leadLedgerOf(sources) {
  const lead = (Array.isArray(sources) ? sources : [])
    .find((source) => source && source.ledger && text(source.label) === LEAD_LABEL);
  return lead ? lead.ledger : undefined;
}

/** Every qualified id a reviewer source names (`R<round>.D<k>`, …) — its own open ids, the lead's dispositions aside. */
function reviewerSourceIds(source) {
  const label = source && source.label !== undefined && source.label !== null ? String(source.label) : '';
  const doubts = source && source.ledger && Array.isArray(source.ledger.doubts) ? source.ledger.doubts : [];
  return doubts.map((doubt) => `${label}.${doubt.id}`);
}

/**
 * The qualified ids a SAME-HEAD warm re-review must row — or `[]` when the lane owes none, which
 * is the door's reuse. PURE over the request's collected `ctx.ledgerSources` (`collectLedgers` already
 * appended one `R<round>` source per settled review of this lane that still has open R doubts), so the
 * branch and the rendered side file can never disagree about what is owed.
 *
 * Each source's still-owed ids come from the shared `openReviewerDoubtIds`, which applies the LEAD's own
 * dispositions over it — so a doubt the lead closed with test evidence drops out. When the lead claims
 * EVEN those disposed (a case with no CTM-verified closure yet and so "takes
 * the next path"), the source's own open ids are returned instead: the warm reviewer is still asked to row
 * them, so no lane can ever wedge on `final_review_doubts_open`.
 *
 * @param {{ledgerSources?:Array<object>, ledgerReceipts?:object}} ctx the request context
 * @returns {string[]}
 */
function reReviewDoubtIds(ctx) {
  const sources = ctx && Array.isArray(ctx.ledgerSources) ? ctx.ledgerSources : [];
  const leadLedger = leadLedgerOf(sources);
  const ids = new Set();
  for (const source of sources) {
    if (!isReviewerSource(source)) continue;
    const open = openReviewerDoubtIds({ reviewerSource: source, leadLedger, opts: ctx.ledgerReceipts });
    for (const id of (open.length ? open : reviewerSourceIds(source))) ids.add(String(id));
  }
  return [...ids];
}

/** Read one review's recorded doubt checks (guarded: a handle predating the table has no rows → `[]`). */
function doubtChecksOf(db, reviewId) {
  try {
    return db.prepare(DOUBT_CHECKS_SQL).all(String(reviewId));
  } catch {
    /* expected: a handle predating the doubt-check table has no checks -- no source, never a refusal */
    return [];
  }
}

/** Read one review's already-recorded closure ids (guarded). */
function closedDoubtIdsOf(db, reviewId) {
  try {
    return new Set(db.prepare(DOUBT_CLOSURES_SQL).all(String(reviewId)).map((row) => String(row.doubt_id)));
  } catch {
    /* expected: a handle predating the closures table has no closures -- none counted */
    return new Set();
  }
}

/**
 * The reviewer-doubt SOURCES for a lane — one per settled review that still has OPEN R doubts (all
 * of its `doubts_open` minus its recorded closures), newest round first, at most `REVIEWER_ROUNDS_BACK`
 * back. Appended AFTER L and W1..Wn, so the existing ids never shift. A handle without those columns
 * (or the doubt tables) yields `[]` — the side file is exactly today's. Never throws.
 * @param {object} db the core handle
 * @param {string} ticketId the lane
 * @param {{roundsBack?:number}} [opts]
 * @returns {Array<object>}
 */
function reviewerDoubtSourcesForLane(db, ticketId, opts = {}) {
  if (!db || typeof db.prepare !== 'function' || !ticketId) return [];
  const limit = Number.isFinite(opts.roundsBack) ? opts.roundsBack : REVIEWER_ROUNDS_BACK;
  let rows;
  try {
    rows = db.prepare(REVIEWS_WITH_DOUBTS_SQL).all(String(ticketId), limit);
  } catch {
    /* expected: a handle predating the `doubts_open` column has no R source -- today's behaviour */
    return [];
  }
  const sources = [];
  for (const row of rows) {
    const ids = jsonStringArray(row.reviewer_doubt_ids);
    if (!ids.length) continue;
    const closed = closedDoubtIdsOf(db, row.id);
    const open = ids.filter((id) => !closed.has(id));
    if (!open.length) continue;
    const source = reviewerDoubtSource({ round: row.round, ids: open, checks: doubtChecksOf(db, row.id) });
    if (source) sources.push(source);
  }
  return sources;
}

/** The `ticketId`→review origin map for some qualified R-doubt ids: each id → its opening review row. */
function doubtOrigins(db, ticketId, ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
  const origins = new Map();
  if (!db || typeof db.prepare !== 'function' || !ticketId || !wanted.size) return origins;
  let rows;
  try {
    rows = db.prepare(REVIEW_ORIGINS_SQL).all(String(ticketId));
  } catch {
    /* expected: a handle predating those columns records no origin -- no closure, never a throw */
    return origins;
  }
  for (const row of rows) {
    for (const id of jsonStringArray(row.reviewer_doubt_ids)) {
      if (wanted.has(id) && !origins.has(id)) origins.set(id, { id: String(row.id), head: text(row.head) });
    }
  }
  return origins;
}

/**
 * Record a `lane_review_doubt_closures` row for every verdict `doubts[]` row that CLOSES an
 * open R doubt — a qualified id (`R<round>.D<k>`) whose `check` ∈ `CLOSING_CHECKS`, against the review
 * that opened it. `how` is `new_head` when this round sits at a different head than the opening approve,
 * `re_review` otherwise. A FAILED write is REPORTED, never thrown (the verdict is already settled).
 * @param {Function} mutate the door's owner-write seam
 * @param {object} row the settling review row (id/head/ticketId)
 * @param {Array<object>} doubts the parsed verdict rows
 * @param {{db?:object, now?:Function}} [deps]
 */
function storeDoubtClosures(mutate, row, doubts, deps = {}) {
  if (typeof mutate !== 'function' || !row || !row.id) return;
  const closing = (Array.isArray(doubts) ? doubts : [])
    .filter((r) => r && REVIEWER_DOUBT_RE.test(String(r.id)) && CLOSING_CHECKS.includes(r.check));
  if (!closing.length) return;
  const origins = doubtOrigins(deps.db, row.ticketId, closing.map((r) => String(r.id)));
  const closedAt = typeof deps.now === 'function' ? deps.now() : new Date().toISOString();
  for (const r of closing) {
    const origin = origins.get(String(r.id));
    if (!origin) continue;
    const how = origin.head && row.head && String(origin.head) !== String(row.head) ? 'new_head' : 're_review';
    try {
      mutate('insertDoubtClosure', {
        reviewId: origin.id, doubtId: String(r.id), how, evidence: String(r.evidence || ''), closedAt,
      });
    } catch (error) {
      // REPORT: the verdict and the notice are already written — a failed closure write is never fatal.
      console.warn(`[final-review] could not record the closure for ${r.id}: ${error && error.message}`);
    }
  }
}

/**
 * The door's ONE settle-side call — record the verdict's `doubts[]` rows
 * (`lane_review_doubt_checks`) AND close every doubt those rows close (a
 * `lane_review_doubt_closures`). Kept as one entry so the door hub holds a single statement. Both writes
 * are REPORTED rather than thrown, so a broken ledger write never un-settles the review.
 * @param {Function} mutate the door's owner-write seam
 * @param {object} row the settled review row
 * @param {Array<{id:string, check:string, evidence:string}>} doubts the parsed verdict rows
 * @param {{db?:object, now?:Function}} [deps]
 */
function storeDoubtOutcomes(mutate, row, doubts, deps = {}) {
  storeDoubtChecks(mutate, row && row.id, doubts);
  storeDoubtClosures(mutate, row, doubts, deps);
}

/** `true` for a source the collector parsed, `false` for one it refused (missing/invalid). */
function sourceOk(source) {
  return !(source && source.ok === false);
}

/** The per-source counts: doubts total, `open_risk` doubts, and `conflicts[]` rows. */
function doubtCountsOf(source) {
  const ledger = source && source.ledger;
  const doubts = ledger && Array.isArray(ledger.doubts) ? ledger.doubts : [];
  const conflicts = ledger && Array.isArray(ledger.conflicts) ? ledger.conflicts : [];
  return {
    doubts_total: doubts.length,
    doubts_open: doubts.filter((row) => row && row.disposition === OPEN_RISK).length,
    conflicts: conflicts.length,
  };
}

/**
 * The ledger AGGREGATE a review row persists, so the lane outcome writer can
 * count "the ledgers found, the invalid ones, the doubts and the conflicts" AFTER the lane ends, when
 * the lane worktree (and its ledger files) may be gone. PURE: nothing but the collected `sources` is
 * read. `null` when there are no sources at all (the flag was off), so the caller stores NULL rather
 * than a fabricated empty aggregate.
 *
 * The shape is one row PER SOURCE (`{label, ok, doubts_total, doubts_open, conflicts}`), not a bare
 * total, because the lane-level count is a UNION BY SOURCE LABEL: a `final2` lane's two slots (and a
 * re-review round) collect the SAME ledgers, and a ledger seen in several rounds counts once
 * per source. Stores counts only — never a pointer, a path or a ledger body.
 * @param {Array<{label:string, ok?:boolean, ledger?:object}>|null} sources
 * @returns {{v:number, sources:Array<object>}|null}
 */
function ledgerAggregate(sources) {
  if (!Array.isArray(sources)) return null;
  return {
    v: 1,
    sources: sources.map((source) => {
      const label = source && source.label !== undefined && source.label !== null ? String(source.label) : '';
      return { label, ok: sourceOk(source), ...doubtCountsOf(source) };
    }),
  };
}

/** The aggregate as the JSON TEXT `lane_final_reviews.ledger_json` holds, or `null` when there is none. */
function reviewLedgerJson(sources) {
  const aggregate = ledgerAggregate(sources);
  return aggregate ? JSON.stringify(aggregate) : null;
}

/**
 * Persist the request's ledger aggregate on its review row, through the store's
 * existing owner-mutation seam (`laneReviewMutate`). A no-op when there is nothing to record (the flag
 * was off, or no review id). A FAILED write is REPORTED, never thrown: the review is already requested
 * and the aggregate is a measurement, not a gate (the same discipline `storeDoubtChecks` uses).
 * @param {Function} mutate the door's `laneReviewMutate(op, args)` seam
 * @param {string} reviewId the review row to record the aggregate on
 * @param {Array<object>|null} sources the request's collected ledger sources
 */
function storeReviewLedger(mutate, reviewId, sources) {
  const ledgerJson = reviewLedgerJson(sources);
  if (typeof mutate !== 'function' || !reviewId || ledgerJson === null) return;
  try {
    mutate('recordReviewLedger', { id: String(reviewId), ledgerJson });
  } catch (error) {
    // REPORT: a measurement write must never fail the request — the review still opens.
    console.warn(`[final-review] could not record the ledger aggregate for ${reviewId}: ${error && error.message}`);
  }
}

/** Render + write the reviewer ledger side file through the door's ONE side-file writer (or `null`). */
async function writeLedgerSideFile({ writeSideFile, cwd, head12, slot, sources, receipts }) {
  if (!sources || typeof writeSideFile !== 'function') return null;
  return writeSideFile(cwd, sideFileName(head12, slot, LEDGER_SIDE_EXT), renderReviewLedger(sources, receipts));
}

module.exports = {
  LEDGER_SIDE_EXT,
  MUST_ROW_HEADING,
  sideFileName,
  writeLedgerSideFile,
  storeDoubtChecks,
  ledgerAggregate,
  reviewLedgerJson,
  storeReviewLedger,
  collectLedgers,
  attachRequestLedgers,
  requiredDoubtIdsForRow,
  requiredDoubtIdsForSettleRow,
  laneWorktree,
  parseWorkLedger,
  readLedgerFile,
  collectLedgerSources,
  renderReviewLedger,
  requiredDoubtIdsOf,
  ledgerReceiptSeam,
  collectConflicts,
  parseRequiredDoubtIds,
  defaultReaders,
  defaultListWorkers,
  defaultLedgerRoots,
  requiredDoubtIdsFromFile,
  readDoubtRows,
  doubtGaps,
  // The reviewer-doubt source + closure round trip.
  REVIEWER_SOURCE_TITLE,
  REVIEWER_ROUNDS_BACK,
  CLOSING_CHECKS,
  reviewerLabel,
  splitReviewerDoubtId,
  reviewerDoubtSource,
  openReviewerDoubtIds,
  isReviewerSource,
  leadLedgerOf,
  reviewerSourceIds,
  reReviewDoubtIds,
  reviewerDoubtSourcesForLane,
  doubtOrigins,
  storeDoubtClosures,
  storeDoubtOutcomes,
};

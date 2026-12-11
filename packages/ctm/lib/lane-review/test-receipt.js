'use strict';

// The CTM-RUN
// IMPORTER RECEIPT. Before a final review settles, CTM — never a model — plans the importer test set for
// `merge-base..HEAD`, runs it with the repo's own per-project brokered runner in the lane worktree, and
// re-runs every red at merge-base in a temp worktree. A test red at head and green at merge-base is a
// CTM-authored `blocking` finding (`source:'ctm_test_receipt'`, id `T<round>-<k>`), which turns a
// reviewer's `approve` into `request_changes`. This is the ONE control-flow change here.
//
// WHY IT EXISTS. The importer rule was TEXT (lane-trial/checkpoint-brief.js's "Run the lane's own tests
// and every existing test file that requires or spawns a file this change touches") with no parser and no
// runner behind it, and the review sandbox cannot run tests. Text that nothing enforces is inert.
// This module is the runner behind that line.
//
// REUSE, NEVER REBUILD. Every fact the fast pre-commit already computes is imported, not re-derived:
// `tools/lib-focused-select.js#DEFAULT_TEST_FILE_BUDGET` (FINAL_REVIEW_TEST_BUDGET = 30),
// `tools/fast-precommit.js`'s `DEFAULTS` (the deadline), `groupByRunner`/`chunkFiles`/`rootRunnerArgv`/
// `prepareRootInvocation`/`isInconclusiveResult`/`runCheck` (the per-project brokered runner table), and
// `tools/lib-precommit-base-rerun.js#runFilesAtRev` (the temp merge-base worktree, its dependency
// materialization, its `[test-result]`-receipt attribution and its `finally` removal). No number and no
// runner spelling is copied here.
//
// NEVER STALLS. Every failure mode — a planner that throws, a runner that cannot
// start, the deadline, deps that cannot be materialized, a CTM restart that loses the promise — yields a
// receipt that says `unmeasured: <reason>` and settles the review on the reviewer's verdict alone. This
// module never throws past its own seam and never re-requests a review.
//
// INJECTED, SO IT IS TABLE-TESTABLE. `runImporterReceipt` takes `buildPlan`, `inventory`,
// `selectFocusedTests`, `runFiles`, `checkoutAt` and the clock. The production glue (`productionDeps`) is
// the only place that touches git, the filesystem or a child process, and it is the only place that reads
// the repo layout.

const path = require('node:path');
const fs = require('node:fs');

const fast = require('../../../../tools/fast-precommit');
const baseRerun = require('../../../../tools/lib-precommit-base-rerun');
const focusedSelect = require('../../../../tools/lib-focused-select');
const { sideFileName } = require('./doubt-ledger');
// The entry-script directory's own name (`bin` here, `tools` in the OSS export) — never a literal
// (tools/layout-literal-lint.js), exactly as tools/lib-precommit-base-rerun.js spells deps-doctor.js.
const { binDirName } = require('@memda/shared/repo-root');

/** The FINAL_REVIEW_TEST_BUDGET — the fast pre-commit's own file budget. Imported, never copied. */
const FINAL_REVIEW_TEST_BUDGET = focusedSelect.DEFAULT_TEST_FILE_BUDGET;
/** The receipt side file's extension, beside the diff/context/ledger side files. */
const RECEIPT_SIDE_EXT = 'tests.md';
/**
 * The CLOSED unmeasured vocabulary. Every value names a cause of "CTM could not measure this
 * round"; `restarted` is the one the settle records when its own in-memory promise is gone.
 */
const UNMEASURED_REASONS = Object.freeze(['planner_failed', 'runner_failed', 'deadline', 'deps_unavailable', 'restarted']);
/** The selection-miss reason for a file the file budget could not fit ("deferred, by name"). */
const DEFERRED_OVER_BUDGET = 'deferred_over_budget';
/** The selection-miss reason for a file whose project has no file-scoped runner. */
const PHASE_NOT_IN_PRECOMMIT = 'phase_not_in_precommit';
/** The materializer's own ceiling, mirroring lib-precommit-base-rerun.js's DEPS_DEADLINE_MS. */
const DEPS_DEADLINE_MS = 300_000;

// ── the in-memory receipt map ("the review row's in-memory slot") ──────────────────────────────────
//
// ONE receipt per request, shared by both reviewer slots of a `final2` lane: the importer tests are
// properties of the CHANGE, not of a reviewer, so slot 2 must not pay for a second run (and must not see
// a different answer). A request is identified by `<ticketId>\0<head>`; each review row id that request
// produced is aliased to the same entry, so a settle finds it either way. The 02-retire fallback path
// mints a SECOND review id for the same request, which is exactly why the alias cannot be the only key.
//
// A CTM restart empties both maps. That is the rule "a CTM restart mid-receipt loses the promise;
// settle then records unmeasured: restarted" — the never-stall rule, never a retry.
const byRequest = new Map();
const byReview = new Map();

/** The request key: one receipt per (ticket, head), whatever review ids the request mints. */
function requestKeyOf(ticketId, head) {
  return `${text(ticketId)}\u0000${text(head)}`;
}

/** A trimmed string; `null`/`undefined` become ''. */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** An error's message, never a throw. */
function messageOf(error) {
  return error && error.message ? String(error.message) : String(error);
}

/** The unmeasured receipt shell — the shape every failure path returns. */
function unmeasuredReceipt(base, reason, detail) {
  return {
    version: 1,
    measured: false,
    unmeasured: UNMEASURED_REASONS.includes(reason) ? reason : 'runner_failed',
    reason: text(detail),
    head: text(base && base.head),
    merge_base: text(base && base.merge_base),
    run: [],
    deferred: [],
    red_at_both: [],
    introduced: [],
  };
}

/** Resolve `value` after at most `ms`, or `null` — the settle's bounded join, and never a rejection. */
function raceDeadline(promise, ms) {
  if (!(Number(ms) > 0)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), Number(ms));
    if (timer && typeof timer.unref === 'function') timer.unref();
    const settle = (value) => { clearTimeout(timer); resolve(value === undefined ? null : value); };
    promise.then(settle, () => settle(null));
  });
}

/**
 * `runImporterReceipt`: plan, run and attribute the importer set for `mergeBase..head`.
 *
 * @param {{cwd:string, mergeBase:string, head:string, deadlineMs?:number,
 *   buildPlan:Function, inventory:Function, selectFocusedTests:Function,
 *   runFiles:Function, checkoutAt:Function, now?:Function}} a
 *   `deadlineMs` defaults to the fast pre-commit's own per-check deadline (DEFAULTS.checkBudgetMs).
 *   `runFiles({cwd, files, remainingMs})` -> `{ran:string[], failed:string[], deferred:Array, unmeasured?, reason?}`.
 *   `checkoutAt({cwd, base, files, remainingMs})` -> `{failed:string[], unmeasured?, reason?}` — a temp
 *   detached worktree at mergeBase, removed in `finally` by the implementation.
 * @returns {Promise<object>} the receipt: `{measured, unmeasured, run[], deferred[], red_at_both[], introduced[]}`.
 *   NEVER throws.
 */
async function runImporterReceipt(a = {}) {
  const now = typeof a.now === 'function' ? a.now : Date.now;
  const deadlineMs = Number.isFinite(a.deadlineMs) && a.deadlineMs > 0 ? a.deadlineMs : fast.DEFAULTS.checkBudgetMs;
  const base = { head: text(a.head), merge_base: text(a.mergeBase) };
  const startedAt = now();
  let timer = null;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __expired: true }), deadlineMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  let outcome;
  try {
    outcome = await Promise.race([measure(a, { now, startedAt, deadlineMs }), expired]);
  } catch (error) {
    // RETHROW-FREE BY DESIGN: a receipt is evidence, and evidence that cannot be produced is `unmeasured`.
    outcome = unmeasuredReceipt(base, 'runner_failed', messageOf(error));
  } finally {
    if (timer) clearTimeout(timer);
  }
  // The deadline is a WALL-CLOCK bound, never merely "whichever promise settled first". The planner's
  // own synchronous git work can starve the event loop PAST `deadlineMs`, after which `measure`
  // resolves on a MICROTASK and beats the timer's MACROTASK even though the receipt overran its
  // deadline — leaving a receipt that reports `measured` while the deadline is gone ("a receipt
  // that times out ... says unmeasured"; never a silent pass). Reading the clock closes that
  // gap on every path, so a receipt that ran past its deadline is unmeasured however the race fell.
  const overranDeadline = now() - startedAt >= deadlineMs;
  if ((outcome && outcome.__expired) || overranDeadline) {
    return unmeasuredReceipt(base, 'deadline', `the receipt did not finish inside ${deadlineMs}ms`);
  }
  // `base` WINS on head/merge_base: an unmeasured body from `measure` carries empty strings, and the
  // receipt must still name the head it was asked about (the side file and the row both need it).
  return { ...outcome, ...base };
}

/** The measured path: plan → run → attribute. Returns a complete receipt body (never throws). */
async function measure(a, ctx) {
  const cwd = text(a.cwd);
  const remaining = () => Math.max(1, ctx.deadlineMs - (ctx.now() - ctx.startedAt));
  let plan;
  let inventory;
  let selection;
  try {
    // The plan is `merge-base..head` of the LANE WORKTREE (its committed change), so `worktree`
    // mode with the merge-base as the base is the honest diff — the same base the reviewer's diff uses.
    plan = await a.buildPlan({ root: cwd, base: a.mergeBase, mode: 'worktree' });
    inventory = await a.inventory(cwd);
    selection = a.selectFocusedTests({ plan, inventory, fileBudget: FINAL_REVIEW_TEST_BUDGET });
  } catch (error) {
    return unmeasuredReceipt({}, 'planner_failed', messageOf(error));
  }
  const files = Array.isArray(selection && selection.files) ? selection.files.slice() : [];
  const deferred = (Array.isArray(selection && selection.deferred) ? selection.deferred : [])
    .map((file) => ({ file, reason: DEFERRED_OVER_BUDGET }));

  let ran = new Set();
  let failed = new Set();
  try {
    const head = await a.runFiles({ cwd, files, remainingMs: remaining(), deadlineMs: ctx.deadlineMs });
    if (head && head.unmeasured) return unmeasuredReceipt({}, head.unmeasured, head.reason);
    ran = new Set((head && head.ran) || []);
    failed = new Set((head && head.failed) || []);
    for (const row of (head && head.deferred) || []) deferred.push(row);
  } catch (error) {
    return unmeasuredReceipt({}, 'runner_failed', messageOf(error));
  }

  // Only the reds are re-run at merge-base ("Every red is re-run at merge-base in a temp checkout"):
  // a green test's base answer cannot change the verdict, and a full base run would double the budget.
  const reds = files.filter((file) => failed.has(file));
  let redAtBase = new Set();
  if (reds.length) {
    try {
      const atBase = await a.checkoutAt({ cwd, base: a.mergeBase, files: reds, remainingMs: remaining(), deadlineMs: ctx.deadlineMs });
      if (atBase && atBase.unmeasured) return unmeasuredReceipt({}, atBase.unmeasured, atBase.reason);
      redAtBase = new Set((atBase && atBase.failed) || []);
    } catch (error) {
      // The base rerun cannot run: the whole receipt is unmeasured, because "red at head, green at base"
      // is exactly the claim this module exists to make, and a red we could not attribute must never be
      // turned into a blocking CTM finding (that would block a lane on another lane's pre-existing red).
      return unmeasuredReceipt({}, 'deps_unavailable', messageOf(error));
    }
  }

  const run = files.filter((file) => ran.has(file)).map((file) => {
    const row = { file, result: failed.has(file) ? 'fail' : 'pass' };
    if (row.result === 'fail') row.baseResult = redAtBase.has(file) ? 'fail' : 'pass';
    return row;
  });
  const runSet = new Set(run.map((row) => row.file));
  // A file the runner neither judged nor deferred would be a silent drop; name it explicitly instead.
  for (const file of files) {
    if (!runSet.has(file) && !deferred.some((row) => row.file === file)) deferred.push({ file, reason: PHASE_NOT_IN_PRECOMMIT });
  }
  return {
    measured: true,
    unmeasured: null,
    run,
    deferred,
    red_at_both: run.filter((row) => row.baseResult === 'fail').map((row) => row.file),
    introduced: run.filter((row) => row.result === 'fail' && row.baseResult === 'pass').map((row) => ({ file: row.file })),
  };
}

/**
 * (review pass): the receipt side file's FULL path — the same joined path the door's other side
 * files are handed to a reviewer (`checkpoint.writeSideFile` joins `cwd` + the brief dir + the name, and
 * this is the one place both the brief text and the settle write derive it). A bare
 * `final-<head12>.tests.md` names nothing a reviewer can open; this is what the brief must say and what
 * `joinReceipt` writes. `briefDir` is `checkpoint.BRIEF_DIR` ('.ctm-checkpoint'), injected so no dir name
 * is copied here.
 * @param {string} cwd the lane worktree (the SAME `cwd` `joinReceipt` writes to)
 * @param {string} briefDir the checkpoint dir name (`checkpoint.BRIEF_DIR`)
 * @param {string} head12 the reviewed head's first 12 hex
 * @param {number} [slot] the reviewer slot (2 gets the `.s2` infix)
 * @returns {string} the absolute side-file path
 */
function receiptSidePath(cwd, briefDir, head12, slot) {
  return path.join(cwd, briefDir, sideFileName(head12, slot, RECEIPT_SIDE_EXT));
}

/**
 * `renderReceiptSideFile`: the `<head12>[.s2].tests.md` body — run / red-at-both / deferred, or the
 * single `unmeasured: <reason>` line. PURE. `reviewerVerdict`/`settledVerdict` are optional and, when
 * present, record the one control-flow change made here (approve → request_changes).
 */
function renderReceiptSideFile(receipt) {
  const r = receipt && typeof receipt === 'object' ? receipt : {};
  const run = Array.isArray(r.run) ? r.run : [];
  const deferred = Array.isArray(r.deferred) ? r.deferred : [];
  const redAtBoth = Array.isArray(r.red_at_both) ? r.red_at_both : run.filter((row) => row.result === 'fail' && row.baseResult === 'fail').map((row) => row.file);
  const introduced = Array.isArray(r.introduced) ? r.introduced : [];
  const lines = [
    '# CTM importer-test receipt',
    '',
    `head: ${text(r.head)}`,
    `merge-base: ${text(r.merge_base)}`,
    '',
  ];
  if (r.measured !== true) {
    lines.push(`unmeasured: ${text(r.unmeasured) || 'unknown'}`);
    if (r.reason) lines.push(`why: ${text(r.reason)}`);
    lines.push('', 'The reviewer\'s own verdict stands alone for this round.');
    return lines.join('\n');
  }
  lines.push('## Run at head', ...(run.length ? run.map((row) => `- ${row.file} — ${row.result}`) : ['(none)']));
  lines.push('', '## Red at both head and merge-base (shown, never a finding)', ...(redAtBoth.length ? redAtBoth.map((file) => `- ${file}`) : ['(none)']));
  lines.push('', '## Deferred', ...(deferred.length ? deferred.map((row) => `- ${row.file} — ${row.reason}`) : ['(none)']));
  lines.push('', `Introduced (red at head, green at merge-base): ${introduced.length}`);
  if (r.reviewerVerdict || r.settledVerdict) {
    lines.push('', `reviewer verdict: ${text(r.reviewerVerdict) || '(none)'}; settled ${text(r.settledVerdict) || '(unchanged)'} by the receipt`);
  }
  return lines.join('\n');
}

/**
 * `receiptFindings`: the CTM-authored findings for one round — one per `introduced` row, ids
 * `T<round>-<k>`, `severity:'blocking'`, `source:'ctm_test_receipt'`, `line:null`. PURE. An unmeasured
 * receipt, or one with no introduced red, yields NO findings (never a guess).
 */
function receiptFindings(receipt, round) {
  if (!receipt || receipt.measured !== true) return [];
  const n = Number(round);
  const r = Number.isInteger(n) && n > 0 ? n : 1;
  return (Array.isArray(receipt.introduced) ? receipt.introduced : []).map((row, index) => ({
    id: `T${r}-${index + 1}`,
    status: 'new',
    severity: 'blocking',
    source: 'ctm_test_receipt',
    file: row.file,
    line: null,
    text: `${row.file}: red at head, green at merge-base`,
  }));
}

// ── the door's seams ─────────────────────────────────────────────────────────────────

/**
 * START the receipt for a request — `requestFinalReview` calls this once, AFTER the reviewer
 * launches, so the receipt is concurrent with the reviewer and can never delay it. The promise is kept
 * in the module's in-memory maps; the caller never awaits it here.
 *
 * @param {object} ctx the door's request context (its `receiptEntry` is the per-request cache)
 * @param {object} d the door's resolved deps
 * @param {{reviewIds?:string[], reviewId?:string, ticketId?:string, cwd:string, mergeBase:string, head:string}} args
 * @returns {Promise<object>|null}
 */
function startRequestReceipt(ctx, d, args = {}) {
  if (!ctx || !d || d.receiptEnabled === false) return null;
  const ticketId = text(args.ticketId);
  const head = text(args.head);
  if (!head) return null;
  const reviewIds = [...new Set([...(Array.isArray(args.reviewIds) ? args.reviewIds : []), args.reviewId].filter(Boolean).map(String))];
  if (!reviewIds.length) return null;
  if (!ctx.receiptEntry) {
    const deadlineMs = Number.isFinite(d.receiptDeadlineMs) && d.receiptDeadlineMs > 0 ? d.receiptDeadlineMs : fast.DEFAULTS.checkBudgetMs;
    const run = typeof d.runReceipt === 'function' ? d.runReceipt : runImporterReceipt;
    const deps = productionDeps(d);
    // The catch is the never-stall seam: even a bug in the glue yields an unmeasured receipt, not an
    // unhandled rejection on the serving thread.
    const promise = Promise.resolve()
      .then(() => run({ cwd: text(args.cwd), mergeBase: text(args.mergeBase), head, deadlineMs, ...deps }))
      .catch((error) => unmeasuredReceipt({ head, merge_base: text(args.mergeBase) }, 'runner_failed', messageOf(error)));
    // `pending` is the set of review ids that have NOT yet joined: the entry is dropped only once every
    // id it was registered for has consumed it, so a `final2` lane's SECOND slot still finds the SAME
    // receipt its first slot joined (slot-2 sharing) instead of a spurious `unmeasured: restarted`.
    ctx.receiptEntry = { promise, reviewIds: new Set(), pending: new Set(), requestKey: requestKeyOf(ticketId, head), startedAt: Date.now(), deadlineMs };
    byRequest.set(ctx.receiptEntry.requestKey, ctx.receiptEntry);
  }
  const entry = ctx.receiptEntry;
  for (const id of reviewIds) {
    if (entry.reviewIds.has(id)) continue;
    entry.reviewIds.add(id);
    entry.pending.add(id);
    byReview.set(id, entry);
  }
  return entry.promise;
}

/**
 * JOIN the receipt at settle, bounded by the deadline that remains for it, then write the
 * `<head12>[.s2].tests.md` side file and merge the CTM findings into the parsed verdict — forcing
 * `request_changes` when the receipt introduced a red. A receipt still missing (a CTM restart dropped the
 * promise) records `unmeasured: restarted`.
 *
 * PURELY ADDITIVE when there is nothing to say: with no receipt findings the returned `parsed` is the
 * SAME object the reviewer's parse produced, so every non-receipt expectation is unchanged.
 *
 * @param {object} d the resolved door deps
 * @param {object} row the settled review row
 * @param {object} parsed the successful `parseFinalVerdict` result
 * @param {{cwd?:string, writeSideFile?:Function}} opts
 * @returns {Promise<{parsed:object, receipt:object|null, forced:boolean}>}
 */
async function joinReceipt(d, row, parsed, opts = {}) {
  if (!d || d.receiptEnabled === false || !row) return { parsed, receipt: null, forced: false };
  const entry = byReview.get(String(row.id)) || byRequest.get(requestKeyOf(row.ticketId, row.head));
  consumeEntry(entry, row.id);
  let receipt;
  if (!entry) {
    receipt = unmeasuredReceipt({ head: row.head, merge_base: row.mergeBase }, 'restarted');
  } else {
    const remaining = Math.max(0, entry.deadlineMs - (Date.now() - entry.startedAt));
    receipt = await raceDeadline(entry.promise, remaining);
    if (!receipt) receipt = unmeasuredReceipt({ head: row.head, merge_base: row.mergeBase }, 'deadline', 'the settle join reached the deadline');
  }
  const findings = receiptFindings(receipt, row.round);
  const forced = findings.length > 0;
  const merged = forced
    ? { ...parsed, findings: [...parsed.findings, ...findings], verdict: 'request_changes' }
    : parsed;
  receipt.reviewerVerdict = text(parsed.verdict);
  receipt.settledVerdict = text(merged.verdict);
  if (typeof opts.writeSideFile === 'function' && opts.cwd) {
    try {
      const name = sideFileName(text(row.head).slice(0, 12), row.reviewerSlot, RECEIPT_SIDE_EXT);
      await opts.writeSideFile(opts.cwd, name, renderReceiptSideFile(receipt));
    } catch (error) {
      // REPORT: the side file is evidence, never the block — a failed write must not un-settle a review.
      console.warn(`[final-review] test receipt side file failed for ${row.id}: ${messageOf(error)}`);
    }
  }
  return { parsed: merged, receipt, forced };
}

/**
 * Forget the review id that just joined, and drop the whole entry only once EVERY id it was registered
 * for has joined. A `final2` lane's two slots join the same entry, so the first join must NOT evict the
 * receipt the second slot is about to read (slot-2 sharing); a request whose ids never all settle
 * leaves one small entry behind, bounded by the review ids that request minted.
 */
function consumeEntry(entry, reviewId) {
  if (!entry) return;
  if (reviewId) {
    entry.pending.delete(String(reviewId));
    byReview.delete(String(reviewId));
  } else {
    entry.pending.clear();
  }
  if (entry.pending.size === 0) {
    byRequest.delete(entry.requestKey);
    for (const id of entry.reviewIds) byReview.delete(id);
  }
}

/**
 * The receipt's STATE for the settled review row — the minimum the lane outcome
 * writer needs to count `receipt_unmeasured` after the lane ends. `'measured'` for a measured receipt,
 * `'unmeasured:<reason>'` for a failed one, and `null` when there was no receipt at all (so the column
 * stays NULL rather than a fabricated value). PURE.
 * @param {object|null} receipt the joined receipt (or null)
 * @returns {string|null}
 */
function receiptStateOf(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  if (receipt.measured === true) return 'measured';
  return `unmeasured:${text(receipt.unmeasured) || 'unknown'}`;
}

/** The test-only reset of the in-memory maps (a test process reuses table names across cases). */
function resetReceipts() {
  byRequest.clear();
  byReview.clear();
}

// ── production glue (the ONLY place that touches git, fs or a child process) ────────────────────────

/**
 * The production seams, bound to the repo's own fast-pre-commit machinery. Every one of them
 * is overridable through `d.receiptDeps` (tests) or `d.runReceipt` (the whole run).
 */
function productionDeps(d = {}) {
  const over = d.receiptDeps && typeof d.receiptDeps === 'object' ? d.receiptDeps : {};
  const runCheck = typeof over.runCheck === 'function' ? over.runCheck : fast.runCheck;
  const production = {
    buildPlan: (args) => require('../../../../tools/test-plan').buildPlan(args),
    inventory: (root) => require('../../../../tools/test-plan').inventory(root),
    selectFocusedTests: (args) => focusedSelect.selectFocusedTests(args),
    runFiles: (args) => productionRunFiles({ ...args, runCheck }),
    checkoutAt: (args) => productionCheckoutAt({ ...args, runCheck }),
  };
  return { ...production, ...over };
}

/** The canonical checkout (the worktree a lane borrows installs from): the git common dir's parent. */
function canonicalRootOf(root) {
  const commonDir = fast.resolveSelectionCommonDir(root);
  return commonDir ? path.dirname(commonDir) : null;
}

/**
 * Materialize the lane worktree's dependencies before running anything — a fresh worktree has no
 * `node_modules`. Through the same `runCheck` seam the runner uses, bounded by the deadline.
 * @returns {Promise<string|null>} null on success, else the reason it could not materialize.
 */
async function materializeDeps({ root, remainingMs, runCheck }) {
  const node = process.execPath;
  const canonical = canonicalRootOf(root);
  const { source, fallback } = baseRerun.depSourceAndFallback({ root, canonical });
  let result;
  try {
    result = await runCheck({
      name: 'receipt-deps',
      argv: [node, path.join(root, binDirName(__dirname), 'deps-doctor.js'), '--materialize', '--source', source, '--fallback-source', fallback, '--target', root],
      cwd: root,
      deadlineMs: Math.max(1, Math.min(remainingMs, DEPS_DEADLINE_MS)),
    });
  } catch (error) {
    return `dependency materialization could not start (${messageOf(error)})`;
  }
  if (!result || result.killed) return 'dependency materialization reached the deadline';
  if (result.code !== 0) return `dependency materialization failed (rc=${result.code})`;
  return null;
}

/**
 * `runFiles`: the per-project brokered runner table the fast pre-commit's focused-test phase uses —
 * `groupByRunner` → `chunkFiles` → `rootRunnerArgv` → `runCheck` — with the per-file verdict read from
 * each chunk's own `[test-result]` receipts (`failedFilesFromOutput`), never from the exit code alone.
 */
async function productionRunFiles({ cwd, files, remainingMs, runCheck }) {
  const { projectDirs } = require('../../../../tools/lib-repo-layout');
  const { projectFor } = require('../../../../tools/test-plan');
  const dirs = projectDirs(cwd);
  const projectOf = (file, root) => projectFor(file, root);
  const budget = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : fast.DEFAULTS.testBudgetMs;
  const startedAt = Date.now();
  const depsProblem = await materializeDeps({ root: cwd, remainingMs: budget, runCheck });
  if (depsProblem) return { unmeasured: 'deps_unavailable', reason: depsProblem };

  const { groups, deferred: unrunnable } = fast.groupByRunner(files, cwd, dirs, projectOf);
  const deferred = unrunnable.map((file) => ({ file, reason: PHASE_NOT_IN_PRECOMMIT }));
  const ran = new Set();
  const failed = new Set();
  for (const group of groups) {
    for (const chunk of fast.chunkFiles(group.files, fast.DEFAULTS.testChunkFiles)) {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= budget) {
        for (const file of chunk) deferred.push({ file, reason: DEFERRED_OVER_BUDGET });
        continue;
      }
      const strip = group.runner.strip || '';
      const rel = chunk.map((file) => (strip && file.startsWith(strip) ? file.slice(strip.length) : file));
      // A LONE root-tier file needs a gate invocation to reach the ledger-aware adapter.
      const invocation = group.runner.slotWrapper && rel.length === 1 ? await fast.prepareRootInvocation(group.runner) : null;
      let result;
      try {
        result = await runCheck({
          name: `receipt-tests(${group.project})`,
          argv: fast.rootRunnerArgv(group.runner, rel, invocation),
          cwd: group.runner.dir,
          deadlineMs: Math.max(1, budget - elapsed),
        });
      } finally {
        // The async form, never `fs.rmSync` (bin/main-thread-lint.js): a new sync fs call on the main
        // thread is an unledgered ratchet site, and this function is already async.
        if (invocation) await fs.promises.rm(invocation.base, { recursive: true, force: true });
      }
      if (!result || result.killed || fast.isInconclusiveResult(result)) {
        // A chunk that never reached a verdict is DEFERRED, never silently dropped.
        for (const file of chunk) deferred.push({ file, reason: DEFERRED_OVER_BUDGET });
        break;
      }
      for (const file of chunk) ran.add(file);
      if (result.code !== 0) {
        const headFailed = baseRerun.failedFilesFromOutput(result.output);
        const relOf = (file) => baseRerun.normalizeRel(strip && file.startsWith(strip) ? file.slice(strip.length) : file);
        const failedHere = headFailed && headFailed.size ? chunk.filter((file) => headFailed.has(relOf(file))) : [];
        // An unattributable red stays a red for the WHOLE chunk: never a silent pass.
        for (const file of (failedHere.length ? failedHere : chunk)) failed.add(file);
      }
    }
  }
  return { ran: [...ran], failed: [...failed], deferred };
}

/**
 * `checkoutAt`: re-run `files` at `base` in a temp detached worktree, removed in the callee's
 * `finally` — `runFilesAtRev`'s own lifecycle, including its dependency materialization. Grouped
 * by project because the callee runs ONE project's files per worktree.
 */
async function productionCheckoutAt({ cwd, base, files, remainingMs, runCheck }) {
  const { projectDirs } = require('../../../../tools/lib-repo-layout');
  const { projectFor } = require('../../../../tools/test-plan');
  const dirs = projectDirs(cwd);
  const repoRoot = canonicalRootOf(cwd);
  if (!repoRoot) return { unmeasured: 'deps_unavailable', reason: 'the repository root could not be resolved' };
  const groups = new Map();
  for (const file of files) {
    const project = projectFor(file, cwd);
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project).push(file);
  }
  const failed = new Set();
  const startedAt = Date.now();
  const total = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : fast.DEFAULTS.testBudgetMs;
  for (const [project, groupFiles] of groups) {
    const left = Math.max(1, total - (Date.now() - startedAt));
    const outcome = await baseRerun.runFilesAtRev({
      root: cwd, rev: base, repoRoot, canonical: repoRoot, project, files: groupFiles, remainingMs: left,
      projectDirs: dirs, runnerFor: fast.runnerFor, rootRunnerArgv: fast.rootRunnerArgv,
      prepareRootInvocation: fast.prepareRootInvocation, runCheck,
    });
    if (!outcome || outcome.ran !== true) {
      return { unmeasured: 'deps_unavailable', reason: (outcome && outcome.reason) || 'the merge-base rerun produced no per-file attribution' };
    }
    for (const file of outcome.failed) failed.add(file);
  }
  return { failed: [...failed] };
}

module.exports = {
  FINAL_REVIEW_TEST_BUDGET,
  RECEIPT_SIDE_EXT,
  UNMEASURED_REASONS,
  DEFERRED_OVER_BUDGET,
  PHASE_NOT_IN_PRECOMMIT,
  runImporterReceipt,
  renderReceiptSideFile,
  receiptSidePath,
  receiptFindings,
  startRequestReceipt,
  joinReceipt,
  receiptStateOf,
  resetReceipts,
  productionDeps,
  productionRunFiles,
  productionCheckoutAt,
};

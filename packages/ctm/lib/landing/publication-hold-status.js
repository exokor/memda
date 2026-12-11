'use strict';

// Publication-held jobs are VISIBLE.
//
// WHY THIS EXISTS. A job the runner will not draw is, otherwise, reported as if it were runnable or as
// if it did not exist: `land status` counts it in `depth` and shows `held: 0`, and a runner pass
// that excludes EVERY queued job prints `queue is empty` instead of naming the hold — so a queue
// with jobs still queued can read as idle and nothing says "publication hold".
//
// ONE RULE, ONE SOURCE. The predicate is `lib/landing/publication-hold-queue.js` — the SAME module the
// take filters with (`lib/landing/batch-runner/parts/01-fast-path.js#publicationHeldIdsForPass`), read
// over the SAME candidate list (the queue's own `order`) and the SAME target landing policy
// (`lib/landing/config.js#loadTargetLandingConfig`, whose `publish.auto` gates the whole rule). A job
// that is visible here is exactly a job the take excludes; the two cannot disagree. This module is a
// pure READ: it writes nothing and never changes a job.
//
// IT NEVER THROWS. An unreadable queue or an unreadable policy is "nothing is publication-held" — the
// same answer the take itself gives (`publicationHeldIdsForPass` reports `[]`), so `land status` stays a
// read verb rather than failing on a store it merely could not classify.

const queue = require('./queue');
const { loadTargetLandingConfig } = require('./config');
const {
  createPublicationHeldFilter,
  heldJobIds,
  PUBLICATION_HOLD_WAIT_REASON,
  PUBLICATION_HOLD_UNVERIFIED_REASON,
} = require('./publication-hold-queue');

/** The display order of the two waiting reasons (unverified first — it is the fail-closed one). */
const REASON_ORDER = Object.freeze([PUBLICATION_HOLD_UNVERIFIED_REASON, PUBLICATION_HOLD_WAIT_REASON]);

/** The empty summary, spelled once so every "cannot classify" answer is the same shape. */
function emptySummary() {
  return { count: 0, byReason: {}, ids: [] };
}

/** `{publication_hold_unverified: n, publication_hold: n}` in a fixed order, then any other reason. */
function orderedReasons(byReason) {
  const seen = new Set();
  const out = [];
  for (const reason of REASON_ORDER) {
    seen.add(reason);
    out.push([reason, Number(byReason[reason]) || 0]);
  }
  for (const reason of Object.keys(byReason)) {
    if (seen.has(reason)) continue;
    out.push([reason, Number(byReason[reason]) || 0]);
  }
  return out;
}

/**
 * The publication-held jobs of `ctx`'s queue — `{count, byReason, ids}`.
 *
 * The ORDER is the queue's own (`readQueue(root).order`, the same candidate list the take draws from),
 * the PREDICATE is `publication-hold-queue.js#heldJobIds` over one shared `createPublicationHeldFilter`
 * (the same call `batch-runner/parts/01-fast-path.js#publicationHeldIdsForPass` makes), and the REASONS
 * come back from that same filter's memoised `reason(job)` — so status and take cannot disagree.
 *
 * @param {{root?:string, cwd?:string}} [ctx] the landing-root context (`bin/land.js`'s `context(dir)`);
 *   `root` names the queue, `cwd` the repository the target policy is read from.
 * @param {{readQueue?:Function, readJob?:Function, loadConfig?:Function, config?:object|null,
 *   env?:object|null, readLedger?:Function|null, now?:number}} [deps] injectable readers (tests):
 *   `config` skips the git-backed policy read, `readLedger` skips the on-disk ledger read, and
 *   `readQueue`/`readJob` skip the store.
 * @returns {Promise<{count:number, byReason:object, ids:string[]}>}
 */
async function publicationHeldSummary(ctx = {}, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const root = ctx && typeof ctx.root === 'string' ? ctx.root : '';
  const cwd = ctx && typeof ctx.cwd === 'string' ? ctx.cwd : '';
  const readQueue = typeof d.readQueue === 'function' ? d.readQueue : (r) => queue.readQueue(r);
  const readJob = typeof d.readJob === 'function' ? d.readJob : (r, id) => queue.readJob(r, id);
  const loadConfig = typeof d.loadConfig === 'function' ? d.loadConfig : (dir) => loadTargetLandingConfig(dir);
  let jobs = [];
  let config = null;
  try {
    jobs = readQueue(root).order.map((id) => readJob(root, id)).filter(Boolean);
    config = d.config !== undefined ? d.config : loadConfig(cwd);
  } catch (error) {
    /* REPORT via the empty summary: an unreadable queue or policy classifies nothing — the same
       "draw nothing" answer `publicationHeldIdsForPass` gives, never a failed `land status` read. */
    return emptySummary();
  }
  // ONE filter, shared with `heldJobIds`, so the take's verdict and this read are computed from the same
  // memoised marker/ledger facts (the take passes no `root`; neither does this — `job.repo` derives it).
  const filter = createPublicationHeldFilter({ config, env: d.env, readLedger: d.readLedger, now: d.now });
  const ids = await heldJobIds(jobs, { filter });
  const held = new Set(ids);
  const byReason = {};
  for (const job of jobs) {
    if (!job || !held.has(job.id)) continue;
    // eslint-disable-next-line no-await-in-loop -- one marker/ledger read per distinct key; `filter` memoises it
    const reason = await filter.reason(job);
    if (reason === null) continue;
    byReason[reason] = (byReason[reason] || 0) + 1;
  }
  return { count: ids.length, byReason, ids };
}

/**
 * The `land status` TEXT line for `summary`, or `[]` when nothing is held (so a repository that has
 * never held a job prints exactly what it printed before this change).
 *
 * @param {{count:number, byReason:object, ids:string[]}} summary
 * @returns {string[]}
 */
function publicationHeldLines(summary) {
  if (!summary || !summary.count) return [];
  const reasons = orderedReasons(summary.byReason)
    .filter(([reason]) => reason === PUBLICATION_HOLD_UNVERIFIED_REASON || reason === PUBLICATION_HOLD_WAIT_REASON)
    .map(([reason, count]) => `${reason === PUBLICATION_HOLD_UNVERIFIED_REASON ? 'unverified' : 'held'}: ${count}`);
  return [`publication-held: ${summary.count} (${reasons.join(', ')}) — ${summary.ids.join(', ')}`];
}

/**
 * The runner's empty-draw line, naming what the pass excluded — or `null` when nothing was held.
 * Only the reasons that actually occur are named (`(publication_hold_unverified: 2)`), so the line reads
 * as the pass's own verdict rather than a schema.
 *
 * @param {{count:number, byReason:object}} summary
 * @returns {string|null}
 */
function publicationHoldWaitLine(summary) {
  if (!summary || !summary.count) return null;
  const reasons = orderedReasons(summary.byReason)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason}: ${count}`);
  return `nothing runnable: ${summary.count} job(s) wait on a publication hold (${reasons.join(', ')})`;
}

/**
 * `bin/land.js#cmdRun`'s ONE expression — the empty-draw progress line. `'queue is empty'` when the
 * pass excluded nothing, else a line naming the publication holds that kept every job undrawn.
 *
 * @param {{root?:string, cwd?:string}} [ctx]
 * @param {object} [deps] `publicationHeldSummary`'s injectable readers
 * @returns {Promise<string>}
 */
async function emptyDrawLine(ctx = {}, deps = {}) {
  return publicationHoldWaitLine(await publicationHeldSummary(ctx, deps)) || 'queue is empty';
}

module.exports = {
  REASON_ORDER,
  publicationHeldSummary,
  publicationHeldLines,
  publicationHoldWaitLine,
  emptyDrawLine,
};

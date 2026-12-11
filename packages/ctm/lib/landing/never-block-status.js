'use strict';
// The
// never-block loop's OWN state, as `land status` prints it — how many automatic actions the queue took
// against the rolling caps, and how many fix requests are still waiting on a session. The point is that
// a stalled loop must be visible "without reading metrics": the numbers were already written as
// `never_block` rows and fix-request files, they were just never surfaced side by side.
//
// Two halves, the same split `never-block.js` / `never-block-settle.js` use:
//   * `summarize` is PURE — rows, requests and a clock in, one object out — so it is a table test.
//   * `readNeverBlockSummary` is the ONE reader (the landing root is its business), ASYNC because both
//     readers it calls (`stats.readMetrics`, `fix-request.readFixRequests`) are Promise-based.
//
// DISPOSITION: a read that throws leaves the verb that shows this section with `null`, never a failed
// `land status` — the section is a report ABOUT the loop, never a precondition of the verb.

const stats = require('./stats');
const fixRequest = require('./fix-request');
const {
  countActions, codeRedCaps, CODE_RED_DEFAULTS, unresolvedRate, REVERT_AHEAD_REASON,
} = require('./never-block');
// The one 12-char short-sha spelling every fence/status line uses, so the deferred line below
// cannot drift from the STALE line. `fence-status.js` requires only `./state` and never this module, so
// there is no cycle.
const { shortSha } = require('./fence-status');
const { createEnvFlags } = require('../env-flags');

const DAY_MS = 24 * 60 * 60 * 1000;

// The queue-owned fixer's daily
// spawn cap — 19 is the most fix requests ever written in one UTC day.
const FIXER_PER_DAY_FLAG = 'LAND_RED_FIXER_PER_DAY';
const FIXER_PER_DAY_DEFAULT = 19;
// intFlag's sibling boolFlag warns via `warn`; this fold is a status report, so it stays silent.
const silentWarn = () => {};

// The exact cap keys `land status` prints — `perVerify` is a per-run bound with no rolling window, so it
// is not part of a summary about the last hour and the last day.
function capPair(caps) {
  const source = { ...CODE_RED_DEFAULTS, ...(caps || {}) };
  return { perHour: source.perHour, perDay: source.perDay };
}

// The per-action split of the SAME rows `countActions` folds into `lastDay`: a `never_block` row whose
// `action` is one of the four automatic actions and whose `at` is inside the rolling day (never in the
// future). `code_red` is deliberately absent — it changes nothing on main, so it is not counted
// (`never-block.js#AUTOMATIC_ACTIONS`). A `deferred: true` row (a non-tip milestone) is
// absent for the same reason and by the same rule `countActions` applies: main did not change, so the
// split must agree with the folded count rather than disagree with it by one.
function actionSplit24h(rows, nowMs) {
  const byAction = { revert: 0, quarantine: 0, regenerate: 0, fix_forward: 0 };
  if (!Number.isFinite(nowMs)) return byAction;
  for (const row of Array.isArray(rows) ? rows : []) {
    // `revert_ahead`: an already-queued revert handled the red — skipped here exactly as
    // `countActions` skips it, so the split keeps agreeing with the folded count.
    if (!row || row.event !== 'never_block' || row.deferred === true
      || row.reason === REVERT_AHEAD_REASON || !(row.action in byAction)) continue;
    const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (!Number.isFinite(at)) continue;
    const age = nowMs - at;
    if (age < 0 || age > DAY_MS) continue;
    byAction[row.action] += 1;
  }
  return byAction;
}

// The daily fixer cap, read through the SAME env object `codeRedCaps(env)` reads the code-red caps
// from — never `process.env`, so `summarize` stays a pure function of its input and a caller that passes
// an env (a test, or `readNeverBlockSummary`'s own option) gets that env's value and nothing else.
function fixerMaxPerDay(env) {
  const source = env && typeof env === 'object' ? env : {};
  return createEnvFlags({ env: source, warn: silentWarn }).intFlag(FIXER_PER_DAY_FLAG, FIXER_PER_DAY_DEFAULT);
}

// A stamp's `at` as ms: an ISO string (how the landing writers spell it) or a number already. NaN when
// absent or unreadable — an undatable stamp can belong to no UTC day.
function stampMs(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : value;
  return Number.isFinite(parsed) ? Number(parsed) : NaN;
}

// ── Deferred reds ──────────────
// A DEFERRED red is one the loop deliberately did not act on: `never-block-settle.js` found the FAIL at a
// non-tip verifier milestone, so it took no side effect on `main` and marked the row `deferred: true`.
// The metrics rows exist, but nothing read them back for the operator, and that is exactly
// how a red stayed silent for 4 h 10 min (the 47-bounds census's item 11 already prescribed "keep, but
// report the deferral"; this is the report).
//
// Both halves below are PURE functions of the rows this module was already handed — no new store, no
// reader, no writer. A red that is NOT deferred contributes nothing here and is rendered exactly
// as before (no entry, no line, no changed existing field).

// How long ago, in the same two-unit shape `queue-holds.js#formatAge` prints (`3h`, `2d 4h`). A value
// that is not a finite, non-negative number has no age at all — `null`, never a fabricated `0m`.
function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const hours = Math.floor(ms / 3600000);
  if (hours < 1) return `${Math.max(0, Math.floor(ms / 60000))}m`;
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

// What the row could not tell us, said out loud rather than left as a silent `null` (the deferral counters land
// `deferrals`/`deferralMs` on the row; a row written before it carries neither, and a reader must be able
// to tell "no deferrals so far" from "this row predates the counter").
function deferralNote(row, at) {
  const missing = [];
  if (!Number.isFinite(at)) missing.push('no readable `at` (age unknown)');
  if (!Number.isFinite(row.deferrals) && !Number.isFinite(row.deferralMs)) {
    missing.push('no `deferrals`/`deferralMs` (a row written before the deferral counters)');
  }
  return missing.length ? missing.join('; ') : null;
}

/**
 * Every DEFERRED red in `rows`, newest `at` first, each with its identity count and its
 * AGE. "Identity count" is `row.units.length` — the units the decision itself acted on (the selected,
 * base-red-classified set; `never-block-settle.js#summarizeUnits`), which is the same list the row's
 * `action`/`reason` describe.
 *
 * No cap and no window: a red that is deliberately not acted on is the most important thing in the status,
 * not the least, and a cap would silently hide the oldest — i.e. the one that has been silent longest.
 *
 * @param {object[]} rows metric rows (already narrowed to the target by the reader)
 * @param {number} nowMs
 * @returns {Array<{verifierTip: string|null, at: string|null, ageMs: number|null, identities: number,
 *                  milestone: object|null, deferrals: number|null, deferralMs: number|null,
 *                  note: string|null}>}
 */
function deferredReds(rows, nowMs) {
  const now = Number(nowMs);
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'never_block' || row.deferred !== true) continue;
    const at = stampMs(row.at);
    const ageMs = Number.isFinite(at) && Number.isFinite(now) ? now - at : null;
    out.push({
      verifierTip: typeof row.verifierTip === 'string' ? row.verifierTip : null,
      at: typeof row.at === 'string' ? row.at : null,
      ageMs,
      identities: Array.isArray(row.units) ? row.units.length : 0,
      milestone: row.milestone && typeof row.milestone === 'object' ? row.milestone : null,
      deferrals: Number.isFinite(row.deferrals) ? row.deferrals : null,
      deferralMs: Number.isFinite(row.deferralMs) ? row.deferralMs : null,
      note: deferralNote(row, at),
    });
  }
  out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return out;
}

/**
 * Under the rule that main must always be green: the phase-bisect
 * fold. The bisect writes `never_block` rows carrying a `bisect` object — `pending` (the settle marked a
 * red nothing could act on; the sweep still owes it a search), `culprit` (a single commit was named and
 * handed to the auto-revert) or `residual` (no single commit could be named — main is `fix_forward`).
 * This is a DERIVATION over the same durable rows `summarize` already folds, nothing new stored: the
 * counts side by side, and the NEWEST residual named so an operator can see the red the loop could not
 * attribute without reading metrics (the same reason `deferredReds` exists).
 *
 * A repository that never marked a bisect contributes `{pending:0, culprit:0, residual:0, newestResidual:null}`
 * — no entry changed and no line printed (AC: an untouched loop renders exactly as before).
 *
 * @param {object[]} rows metric rows (already narrowed to the target by the reader)
 * @returns {{pending: number, culprit: number, residual: number,
 *            newestResidual: {verifierTip: string|null, at: string|null, phase: string|null,
 *                             reason: string|null}|null}}
 */
function bisectFold(rows) {
  const out = { pending: 0, culprit: 0, residual: 0, newestResidual: null };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'never_block' || !row.bisect || typeof row.bisect !== 'object') continue;
    if (row.bisect.state === 'pending') out.pending += 1;
    else if (row.bisect.state === 'culprit') out.culprit += 1;
    else if (row.bisect.state === 'residual') {
      out.residual += 1;
      const at = typeof row.at === 'string' ? row.at : null;
      if (!out.newestResidual || String(at || '') > String(out.newestResidual.at || '')) {
        out.newestResidual = {
          verifierTip: typeof row.verifierTip === 'string' ? row.verifierTip : (row.bisect.tip || null),
          at,
          phase: typeof row.bisect.phase === 'string' ? row.bisect.phase : null,
          reason: typeof row.bisect.reason === 'string' ? row.bisect.reason : null,
        };
      }
    }
  }
  return out;
}

/**
 * The human lines for the deferred reds — one per red, `[]` when there are none (so the
 * caller's loop is unconditional and a repository that never deferred prints nothing new).
 *
 * `land status` today prints one never-block line from `fence-status.js#neverBlockLine`; these are the
 * lines that line cannot carry (each deferred red must be NAMED, and a single line cannot name N), so they
 * are emitted beside it. The wiring is one line in the caller.
 *
 * @param {object|null} summary the `summarize` output
 * @returns {string[]}
 */
function deferredLines(summary) {
  const list = summary && Array.isArray(summary.deferred) ? summary.deferred : [];
  return list.map((entry) => {
    const sha = entry.verifierTip ? shortSha(entry.verifierTip) : 'unknown';
    const ids = `${entry.identities} ${entry.identities === 1 ? 'identity' : 'identities'}`;
    const age = ageText(entry.ageMs);
    const milestone = entry.milestone && Number.isFinite(Number(entry.milestone.steps))
      ? `, milestone ${entry.milestone.steps}/${entry.milestone.of}`
      : '';
    const counters = Number.isFinite(entry.deferrals) || Number.isFinite(entry.deferralMs)
      ? `, deferrals ${Number.isFinite(entry.deferrals) ? entry.deferrals : '?'}`
      : '';
    const note = entry.note ? ` — ${entry.note}` : '';
    return `deferred red ${sha}: ${ids}, ${age === null ? 'age unknown' : `${age} old`}${milestone}${counters}${note}`;
  });
}

/**
 * The fixer's own state, out of the fix-request records. Every field is OPTIONAL
 * (written when a fixer is spawned, and a repository that never ran a fixer has none): a record with no `fixer` stamp
 * and no `attempts[]` contributes nothing.
 *
 * `live` is the sessionId of the newest `fixer` stamp among OPEN requests — the fixer running right now,
 * or `null`. `spawnsToday` counts DISTINCT attempt session ids (`attempts[]` ∪ every record's `fixer`)
 * whose `at` falls in the UTC day of `nowMs`: spawns are counted per repo per UTC day, and a spawn that
 * has since been closed still consumed that day's budget, so closed requests are counted too.
 *
 * @param {object[]} list the fix-request records (open and closed)
 * @param {number} nowMs
 * @param {number} maxPerDay
 * @returns {{live: string|null, spawnsToday: number, maxPerDay: number}}
 */
function fixerState(list, nowMs, maxPerDay) {
  const now = Number(nowMs);
  const dayStart = Number.isFinite(now) ? Math.floor(now / DAY_MS) * DAY_MS : NaN;
  const spawns = new Set();
  let live = null;
  let liveAt = -Infinity;
  for (const request of list) {
    if (!request || typeof request !== 'object') continue;
    const stamps = Array.isArray(request.attempts) ? request.attempts.slice() : [];
    if (request.fixer) stamps.push(request.fixer);
    for (const stamp of stamps) {
      if (!stamp || typeof stamp !== 'object' || !stamp.sessionId) continue;
      const at = stampMs(stamp.at);
      if (!Number.isFinite(at) || !Number.isFinite(dayStart)) continue;
      if (at >= dayStart && at < dayStart + DAY_MS) spawns.add(String(stamp.sessionId));
    }
    // "newest at" wins; an undated stamp sorts to the epoch, so any dated one beats it and a repo whose
    // only stamp is undated still reports that session as live.
    if (request.closed || !request.fixer || !request.fixer.sessionId) continue;
    const at = stampMs(request.fixer.at);
    const rank = Number.isFinite(at) ? at : 0;
    if (rank >= liveAt) {
      live = String(request.fixer.sessionId);
      liveAt = rank;
    }
  }
  return { live, spawnsToday: spawns.size, maxPerDay };
}

/**
 * The pure summary. `rows` are metric rows (ALREADY narrowed to the target by the
 * reader — the fold below counts whatever it is handed), `requests` are fix-request records.
 *
 * A fix request is OPEN when its file exists and carries no `closed` stamp: the close path added
 * `closeFixRequest`, and a request is never DELETED, so the two live code reds stayed
 * "open" for ever without the closed flag and this section over-counted them. A request is UNSTARTED
 * when no session has been recorded against it (`session` null/absent). A request is an open CODE RED
 * when its `kind` is `code_red`. `closedFixRequests` counts the rest — the history, named rather than
 * folded away.
 *
 * Adds the two fields the queue-owned fixer needs to be visible: `fixer` (the live session,
 * today's spawn count and the daily cap, `env`-driven like `caps`) and `escalated` (the OPEN requests
 * that carry an `escalated` stamp — the reds the fixer gave up on). Both are all-empty for a repository
 * that never ran a fixer, which is what keeps the printed line byte-for-byte what it was.
 *
 * Adds `unresolved`: the `run_unresolved` rate over the same rolling day, as a first-class
 * number (`never-block.js#unresolvedRate`). The whole point is that the rate must be reported rather
 * than the resolver's tolerance widened to make it look good, so this is a DERIVATION over the durable
 * `never_block` rows and nothing else — no second store, no resolver change.
 *
 * Adds `deferred`: every row the loop deliberately did NOT act on (a non-tip milestone
 * deferral), newest first, each with its identity count and its age (`deferredReds` above). Like `fixer`
 * and `escalated`, it is always present and all-empty for a repository that never deferred — so a red
 * that is NOT deferred is named nowhere new and every existing field is untouched.
 *
 * @param {{rows?: object[], requests?: object[], nowMs?: number, target?: string, caps?: object, env?: object}} input
 * @returns {{lastHour: number, lastDay: number, caps: {perHour: number, perDay: number},
 *            byAction24h: {revert: number, quarantine: number, regenerate: number, fix_forward: number},
 *            unresolved: {total: number, unresolved: number, rate: number},
 *            openFixRequests: number, unstartedFixRequests: number, openCodeReds: number,
 *            closedFixRequests: number,
 *            fixer: {live: string|null, spawnsToday: number, maxPerDay: number},
 *            escalated: Array<{id: string, reason: string}>,
 *            deferred: Array<{verifierTip: string|null, at: string|null, ageMs: number|null,
 *                             identities: number, milestone: object|null, deferrals: number|null,
 *                             deferralMs: number|null, note: string|null}>}}
 */
function summarize({ rows = [], requests = [], nowMs = Date.now(), caps = {}, env = {} } = {}) {
  const now = Number(nowMs);
  const counts = countActions(rows, now);
  const list = Array.isArray(requests) ? requests : [];
  const open = list.filter((request) => request && !request.closed);
  return {
    lastHour: counts.lastHour,
    lastDay: counts.lastDay,
    caps: capPair(caps),
    byAction24h: actionSplit24h(rows, now),
    // The unresolved rate, derived from the same durable rows — never a second store.
    unresolved: unresolvedRate(rows, now),
    openFixRequests: open.length,
    unstartedFixRequests: open.filter((request) => !request.session).length,
    openCodeReds: open.filter((request) => request.kind === 'code_red').length,
    closedFixRequests: list.length - open.length,
    fixer: fixerState(list, now, fixerMaxPerDay(env)),
    // Only a TERMINAL escalation is "the fixer gave up on this" — a legacy
    // `reason:'daily_cap'` row is a parking stamp from before the cap stopped abandoning reds, so it is
    // counted separately (`capDeferred`) instead of being reported as a request nobody will ever fix.
    escalated: open.filter((request) => fixRequest.isTerminalEscalation(request))
      .map((request) => ({ id: request.id, reason: request.escalated.reason })),
    capDeferred: open.filter((request) => request.escalated && request.escalated.reason === 'daily_cap').length,
    // An `overdue` escalation is no longer terminal (`fix-request.js#isTerminalEscalation`)
    // — the entry keeps taking fixer attempts — so it is counted here instead of vanishing from the report.
    overdueEscalated: open.filter((request) => request.escalated && request.escalated.reason === 'overdue').length,
    // The reds this loop deliberately did NOT act on — named, counted and aged.
    deferred: deferredReds(rows, now),
    // The phase-bisect state — how many reds are still owed a search, how many got a culprit, and
    // how many fell back to fix-forward, the newest residual named.
    bisect: bisectFold(rows),
  };
}

/**
 * The reader. The metric rows are narrowed to THIS target exactly the way
 * `never-block-settle.js` narrows them for the rolling caps (a row with no `target` predates the field
 * and belongs to every target), and the fix requests come from `fix-request.js#readFixRequests`.
 *
 * ABSENCE IS "NOTHING YET": a root/metrics/fix-requests directory that does not exist yields ZEROS, not
 * `null` — both readers already answer a missing directory with an empty list. `null` is reserved for a
 * read that THREW (an unusable root), the one case this section cannot describe; `land status` then
 * simply omits the line.
 *
 * @param {string} root the landing root (`$(git rev-parse --git-common-dir)/landing`)
 * @param {{target?: string, now?: number, env?: object}} [options]
 * @returns {Promise<object|null>}
 */
async function readNeverBlockSummary(root, { target = undefined, now = Date.now(), env = process.env } = {}) {
  try {
    const report = await stats.readMetrics(root);
    const rows = (report && Array.isArray(report.rows) ? report.rows : [])
      .filter((entry) => entry && typeof entry === 'object' && (entry.target === undefined || entry.target === target));
    const requests = await fixRequest.readFixRequests(root);
    return summarize({ rows, requests, nowMs: now, target, caps: codeRedCaps(env), env });
  } catch (error) {
    /* REPORT: this section reports ON the loop; it must never be the reason `land status` fails, so an
       unreadable landing root is named on stderr and answered with `null` (the caller omits the line) */
    process.stderr.write(`[never-block-status] ${(error && error.message) || error}\n`);
    return null;
  }
}

module.exports = {
  summarize,
  readNeverBlockSummary,
  // The deferred-red renderer, exported so `land status` can emit its lines without re-deriving
  // them and so the render is a table test (the same reason `summarize` is exported).
  deferredReds,
  deferredLines,
  ageText,
  // The phase-bisect fold, exported so the counts are a table test (the same reason `deferredReds` is).
  bisectFold,
};

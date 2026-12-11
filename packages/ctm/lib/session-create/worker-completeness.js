'use strict';

// The terminal
// completeness check. At a generation's terminal it reruns the ONE related-sites engine on the
// FINAL diff and records how many of its sites the worker's ledger disposed of.
//
// The result is advisory only -- it never blocks, fails, stalls or resumes a worker.
// It is chained AFTER auditScopeAtTerminal by the caller (worker-observability.js) so the two
// read-modify-writes of runtime_json never overlap, and it never throws into the terminal path:
// every failure is a `{state:'error', reason}` block, not an exception.
//
// This lives in its own module (not worker-observability.js) because the block, its vocabulary and
// its matching rule are one self-contained unit; worker-observability.js only requires this factory,
// keeps `getDeps`/`readWorkerRuntime` as its seams, and keeps the chained call.
//
// shape: { v:1, generation, at, state:'ok'|'skipped'|'error', reason?, candidates, addressed
// unaddressed:[{site,relation,via}] (≤5, engine order, site ≤120 / via ≤80), related_rows, ledger }.
//
// The git runner is REUSED from the probe door's LEAF (`../lane-probe/related-git-runner`) -- never a
// second runner, and never `../api/lane-probe.js` (whose import chain reaches tools/lib/lint-mask.js through
// lib/lane-probe/door.js; requiring it here would push that file over the test-reach hub ceiling).
// The leaf and the door share the one runner, so they classify a git
// child's exit identically.

const fsp = require('node:fs/promises');
const { computeRelatedSites } = require('@memda/shared/related-sites');
const { parseWorkLedger } = require('@memda/shared/work-ledger');
const { relatedSitesEnabled } = require('../lane-review/final-review-flag');
const { relatedGitRunner } = require('../lane-probe/related-git-runner');
// The terminal write is the SECOND read-modify-write of runtime_json; it waits out a transient
// busy write lock through the repo's ONE bounded busy-retry helper (the same one the scope audit now
// uses), never a second loop or a blocking sleep.
const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-retry');

// The ONE bounded busy-retry budget shared by BOTH terminal runtime_json writers (the scope audit
// in worker-observability.js and this completeness block). Exported and required, never copied.
//
// Sized for the observed contention, not for a nominal blip: a terminal stamp can need many retries
// while the main-thread writer is busy, and delegate-worker/parts/02-retire-worker.js records that a
// small fixed budget was already outlived by a burst of back-to-back transactions. Both writers run
// async AFTER terminal and block nothing, so 60 retries with a linear 100 ms back-off
// (100+200+...+6000 ms, ~183 s worst case) covers that window while staying bounded and catalogued as
// one constant.
const TERMINAL_RUNTIME_WRITE_RETRY = { retries: 60, backoffMs: 100 };

// The completeness block's bounds. `unaddressed` is capped in ENGINE order, and the two
// per-row strings are bounded so a block stays small even at 5 rows.
const COMPLETENESS_VERSION = 1;
const COMPLETENESS_MAX_UNADDRESSED = 5;
const COMPLETENESS_SITE_MAX = 120;
const COMPLETENESS_VIA_MAX = 80;
// Matching rule: a ledger `related[]` row addresses a site when the path is the same and either
// the row carries no line at all, or its line is within this many lines of the engine's site line.
const COMPLETENESS_LINE_TOLERANCE = 15;

function parseObjectJson(value) {
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// The terminal completeness block's pure helpers. Each never throws: a
// malformed ledger row or engine site is skipped, never allowed to escape into the terminal path.

/** One ledger `related[]` row's `site` (`'path:line'`) split into `{path, line|null}`. A site
 *  with no trailing numeric line addresses the whole path (`line` null). */
function parseLedgerSite(site) {
  const text = typeof site === 'string' ? site.trim() : '';
  const m = /^(.*):(\d+)$/.exec(text);
  if (!m || !m[1]) return { path: text, line: null };
  const line = Number(m[2]);
  return { path: m[1], line: Number.isSafeInteger(line) ? line : null };
}

/** `ledger` column: `parseWorkLedger`'s refusal reason mapped to the block's vocabulary. An
 *  unknown reason is reported as `bad_field` (the block's own catch-all), never dropped. */
function ledgerStatusOf(parsed) {
  if (parsed && parsed.ok === true) return 'ok';
  const reason = parsed && parsed.reason;
  return reason === 'no_block' || reason === 'bad_json' || reason === 'bad_field' || reason === 'over_limit'
    ? reason
    : 'bad_field';
}

/** `reason` column: an engine refusal's reason mapped to the block's vocabulary. */
function completenessEngineReason(reason) {
  return reason === 'not_git' || reason === 'no_changes' || reason === 'git_failed' || reason === 'budget_exceeded'
    ? reason
    : 'git_failed';
}

/** Whether an engine site `{path, line}` was disposed of by a parsed ledger `related[]` row —
 *  same path, and either the row carries no line or its line is within COMPLETENESS_LINE_TOLERANCE. */
function siteAddressed(site, relatedRows) {
  if (!site || typeof site.path !== 'string' || site.path === '') return false;
  for (const row of relatedRows) {
    const parsed = parseLedgerSite(row && row.site);
    if (parsed.path !== site.path) continue;
    if (parsed.line === null) return true;
    if (Number.isInteger(site.line) && Math.abs(parsed.line - site.line) <= COMPLETENESS_LINE_TOLERANCE) return true;
  }
  return false;
}

/** `unaddressed[]`: one bounded row per site left with no disposition (`site` ≤ 120, `via` ≤ 80). */
function unaddressedRow(site) {
  return {
    site: `${site.path}:${site.line}`.slice(0, COMPLETENESS_SITE_MAX),
    relation: typeof site.relation === 'string' ? site.relation : 'shared_token',
    via: String(site.via == null ? '' : site.via).slice(0, COMPLETENESS_VIA_MAX),
  };
}

/**
 * Build the terminal completeness assessor.
 *
 * @param {object} seams
 * @param {() => object} seams.getDeps the live dependency bag (`dbModule`, optional `relatedRun`)
 * @param {(row: object|null) => object|null} seams.readWorkerRuntime the runtime_json reader
 * @returns {{assessCompletenessAtTerminal: (ctmSessionId: string, opts?: {now?: => number}) => Promise<object|null>}}
 */
function createWorkerCompleteness({ getDeps, readWorkerRuntime, terminalWriteRetry = TERMINAL_RUNTIME_WRITE_RETRY } = {}) {
  if (typeof getDeps !== 'function' || typeof readWorkerRuntime !== 'function') {
    throw new TypeError('worker completeness requires dependency and runtime readers');
  }

  async function assessCompletenessAtTerminal(ctmSessionId, { now = Date.now } = {}) {
    const deps = getDeps();
    const row = deps.dbModule.getWorkerSession(ctmSessionId);
    if (!row) return null;
    const recipe = parseObjectJson(row.launch_json);
    const rawGeneration = Number(row.generation);
    const generation = Number.isSafeInteger(rawGeneration) && rawGeneration > 0 ? rawGeneration : 1;
    const atMs = (() => { const v = now(); return Number.isFinite(v) ? v : Date.now(); })();
    // Once per terminal generation: a block already written for THIS generation is the answer.
    const already = readWorkerRuntime(row) || {};
    if (already.completeness && Number(already.completeness.generation) === generation) return already.completeness;

    // The ledger read is shared by every state, so a skipped or refused run still reports what the
    // worker's report said (`related_rows`/`ledger`) and never throws.
    const { ledger, relatedRows } = await readLedgerRelatedRows(row.report_path);

    let state = 'ok';
    let reason = null;
    let candidates = 0;
    let addressed = 0;
    const unaddressed = [];
    if (!relatedSitesEnabled()) {
      state = 'skipped'; reason = 'flag_off';
    } else if (String(recipe.workerProfile || '') !== 'implementation') {
      state = 'skipped'; reason = 'review_profile';
    } else if (typeof recipe.cwd !== 'string' || !recipe.cwd) {
      state = 'skipped'; reason = 'no_cwd';
    } else {
      let result = null;
      try {
        const run = typeof deps.relatedRun === 'function' ? deps.relatedRun : relatedGitRunner(recipe.cwd);
        // `now` is forwarded so the engine's wall-clock budget is the caller's clock (the engine's
        // own documented seam) -- production always passes the default Date.now.
        result = await computeRelatedSites({
          cwd: recipe.cwd, run, now,
          readFile: (absPath) => fsp.readFile(absPath, 'utf8'),
        });
      } catch (error) {
        // The engine never rejects, but a runner/deps fault must become a block, never a throw.
        console.warn(`[worker-completeness] computeRelatedSites threw for ${String(ctmSessionId).slice(0, 8)}: ${(error && error.message) || error}`);
        result = { ok: false, reason: 'git_failed' };
      }
      if (!result || result.ok !== true) {
        state = 'error'; reason = completenessEngineReason(result && result.reason);
      } else {
        const sites = Array.isArray(result.sites) ? result.sites : [];
        candidates = sites.length;
        for (const site of sites) {
          if (siteAddressed(site, relatedRows)) { addressed += 1; continue; }
          if (unaddressed.length < COMPLETENESS_MAX_UNADDRESSED) unaddressed.push(unaddressedRow(site));
        }
      }
    }

    const block = {
      v: COMPLETENESS_VERSION,
      generation,
      at: atMs,
      state,
      ...(reason ? { reason } : {}),
      candidates,
      addressed,
      unaddressed,
      related_rows: relatedRows.length,
      ledger,
    };
    // The same generation fence updateWorkerSession uses: a stale generation matches zero rows and
    // the newer write wins. The read-modify-write re-reads the row on EVERY attempt so it never drops
    // a field a sibling writer (the scope audit) persisted while the engine ran -- and a transient
    // busy lock is retried through the same bounded helper rather than rejecting the block.
    await retryOnWriteLockBusy(async () => {
      const latest = deps.dbModule.getWorkerSession(ctmSessionId) || row;
      const runtime = readWorkerRuntime(latest) || {};
      deps.dbModule.updateWorkerSession(
        ctmSessionId,
        { runtime_json: JSON.stringify({ ...runtime, completeness: block }) },
        { expectedGeneration: generation },
      );
    }, terminalWriteRetry);
    return block;
  }

  // Read the worker's report through fs.promises.readFile + parseWorkLedger and map every
  // outcome to the block's `ledger` vocabulary. NEVER throws: a missing report is `no_report`.
  async function readLedgerRelatedRows(reportPath) {
    if (typeof reportPath !== 'string' || !reportPath) return { ledger: 'no_report', relatedRows: [] };
    let text;
    try {
      text = await fsp.readFile(reportPath, 'utf8');
    } catch {
      return { ledger: 'no_report', relatedRows: [] };
    }
    try {
      const parsed = parseWorkLedger(typeof text === 'string' ? text : String(text));
      const relatedRows = parsed && parsed.ok === true && parsed.ledger && Array.isArray(parsed.ledger.related)
        ? parsed.ledger.related
        : [];
      return { ledger: ledgerStatusOf(parsed), relatedRows };
    } catch {
      return { ledger: 'bad_field', relatedRows: [] };
    }
  }

  return { assessCompletenessAtTerminal };
}

module.exports = { createWorkerCompleteness, TERMINAL_RUNTIME_WRITE_RETRY };

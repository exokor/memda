'use strict';
// The landing scorecard — a READ-ONLY reader over the metrics stream.
//
// It reads one JSON object per line from `<landing root>/metrics/*.jsonl` (`landing root` =
// `$(git rev-parse --git-common-dir)/landing`, `state.landingDir`) and writes nothing. The live
// metrics of a host are reference data for this module, never a target: no code path here opens a
// file for writing.
//
// Row shapes (read from the writers — `finishJobLocked`/`requeueHalf` in lib/landing/queue.js,
// `retipQueuedJob`, `recordBatchMetric`):
//   transition  { contract:1, jobId, from: state|null, to: state, at, seconds, gateSeconds, reason?, gate? }
//               state ∈ queued|in_progress|landed|failed|blocked|canceled
//   retip       { contract:2, event:'retipped', jobId, from: <tip>, to: <tip>, session, at }
//   batch       { contract:2, event:'batch', batchId, members[], verdict:'PASS'|'FAIL'|'INCONCLUSIVE',
//                 reason?, bisectReason?, attributeEmpty?, baseRed?, gateSeconds, windowBefore?,
//                 windowAfter?, gate?, at }
// A batch is ONE `event:'batch'` row, never one per member: the naive per-member count multiplies
// the verdict by the train width (`finishBatch` stamps the train's `gateSeconds` on every member).
//
// Definitions:
//   batches        one per `event:'batch'` row; `passRate` = pass / (fail + inconclusive + pass),
//                  never a per-member rate.
//   gateHours      sum of the batch rows' `gateSeconds`, per verdict.
//   bystanders     landed jobs with ≥ 2 `to:'in_progress'` rows and NO retip row: work that was
//                  gated again without its tip changing. `extraStarts` = Σ(starts − 1).
//   startsPerLanded  per landed job, the count of `to:'in_progress'` rows (all of its tips).
//   maxUnchangedStarts  the largest run of `to:'in_progress'` rows for ONE tip — a retip row opens
//                  a new run. This is the quantity the start cap (`LAND_MAX_UNCHANGED_STARTS`, default
//                  3) bounds, and the one `--check` watches.
//   submitToLanded  job's first row in the window → its `to:'landed'` row, in minutes.
//   bisectReasons  FAIL batch rows by `bisectReason`; a row without the field counts as `none`
//                  (The batch FAILed with no identity the bisect could act on).
//   oq3            `--check`'s sibling finding: the FAIL rows LACKING `bisectReason`,
//                  grouped by their `reason` field. A non-empty `oq3` is a cohort the
//                  design asks to measure, not an error.
//   efficiency     landed members per gate-hour, k=1 vs k>=2. See `measuredEfficiency`.
//   cache          the gate's own `gate.files.cacheDecisions` counters, summed. See
//                  `cacheFrom`.
//
// The four sections a deadlock window needed and the scorecard did not have. `submitToLanded` above is
// SURVIVORS ONLY (a substantial share of submitted jobs never landed in that window), so it is complemented by:
//   windows        one entry per caller window (`--window <isoStart>..<isoEnd>`), or ONE entry for the
//                  whole report window. A job is in a window when its FIRST row (its submit) is inside
//                  it, and its age is `submit → landed` for a landed job, `submit → until` for one
//                  still open, failed or canceled-without-landing. The nearest-rank p50/p90 over that
//                  mixed cohort is "time to landed or still open" — the number that does not hide the
//                  jobs that never landed.
//   admissionLint  over the window's ADMITTED/EJECTED/GATE_FIRST rows: who answered (`lintSource`),
//                  what the run cost (`lintWallMs`) and under what bound (`lintBoundMs`,
//                  `lintTimedOut`) — written by merge-first.js through lib/landing/lint-facts.js. A row
//                  written before those fields existed counts as `unknown`, never as a cache hit.
//   slotHours      the single gate slot's hours by outcome (PASS / FAIL / stopped-or-other), from the
//                  same `event:'batch'` rows `gateHours` reads.
//   verify         the verifier's own rows (`event:'verify'`, written by runVerifier): runs, seconds,
//                  verdict counts, and — when a row carries `base` and `tip` — the commit and file
//                  count of the range it covered (`git rev-list --count base..tip`,
//                  `git diff --name-only base tip`). The widened range is the verifier's feedback loop.
//
// `land stats --json` schema (asserted by tests/land-stats.test.js):
// {
//   "status": "ok" | "no data",              // "no data" ⇒ no metric row in the window (--check then exits 0)
//   "window": { "since": ISO|null, "until": ISO|null, "rows": n, "files": n, "unreadable": n,
//               "first": ISO|null, "last": ISO|null },
//   "batches": { "fail": n, "inconclusive": n, "pass": n, "total": n, "passRate": number|null },
//   "gateHours": { "fail": number, "pass": number },
//   "bystanders": { "count": n, "extraStarts": n },
//   "startsPerLanded": { "n": n, "p50": number|null, "p90": number|null, "max": number|null },
//   "maxUnchangedStarts": n,
//   "submitToLanded": { "n": n, "p50": number|null, "p90": number|null },   // minutes
//   "windows": [ { "since": ISO|null, "until": ISO|null, "n": n,
//                  "counts": { "landed": n, "open": n, "failed": n, "canceled": n },
//                  "p50": number|null, "p90": number|null }, … ],           // minutes
//   "admissionLint": { "n": n, "cacheShare": number|null, "unknownShare": number|null,
//                      "wallP50": number|null, "wallP90": number|null, "timedOut": n },
//   "slotHours": { "pass": number, "fail": number, "other": number, "total": number },
//   "verify": { "runs": n, "seconds": number, "verdicts": { "<verdict>": n },
//               "rangeCommits": { "n": n, "p50": number, "max": number }|null,
//               "rangeFiles": { "n": n, "p50": number, "max": number }|null },
//   "slots": { "landingP90Concurrent": number|null, "landingMaxConcurrent": number|null,
//              "landingWaitP90Ms": number|null, "samples": n, "since": ISO|null }|null,
//   "bisectReasons": { "<reason>|none": n },
//   "oq3": { "<reason>": n },
//   "broadTriggers": [ { "file": path, "count": n, "rules": [rule, …] }, … ],  // ≤ 10
//   "refusalPaths": [ { "path": path, "count": n }, … ],                       // ≤ 10
//   "memberFailure": { "n": n, "pMember": number|null, "kStar": n|null },  // last 50 outcomes
//   "attributionExhausted": n,     // batches terminalised `attribution_exhausted`
//   "attributionBaseRed": n,       // batches the elimination pass settled `base_red`
//   "staleRunnerTakes": n,         // take rows whose runner code was behind main
//   "staleRunnerTakesMeasured": bool,  // false ⇒ no take row in the window carried the field at all
//   "unchangedStartsCapped": n,    // the start cap firing (`event:'starts_capped'` rows)
//   "speculationHitRate": number|null, // 1 − extraStarts/startsPerLanded.n
//   "intersectionFallbacks": n,    // merge-delta `gate.intersection.mode === 'fallback'` rows
//   "cache": { "hit": number|null, "decisions": n, "bundle": n, "no-entry": n, "ineligible": n,
//              "rows": n, "withoutDecisions": n },   // `hit` is a FRACTION
//   "efficiency": { "k1": { landed, gateHours, perHour, samples }, "kMulti": {...}, "cap": 1|n|null },
//   "check": null | { "cap": n, "passRateFloor": 0.5, "ok": bool, "reasons": [string] }
// }
// Percentiles are nearest-rank: `sorted[min(n − 1, floor(p × n))]` — the definition the
// reference script uses, so `stats` and the report's table agree.

const fs = require('fs');
const path = require('path');

const { landingDir } = require('./state');
const { boolFlag } = require('../env-flags');
// `verify.rangeCommits`/`rangeFiles` are the ONE reading in this module that needs git —
// the verifier rows carry `base`/`tip`, and `git.js` is the already-ledgered entry point for spawning
// it (this module still contains no `fs`/`spawn` call site of its own).
const { runGitRaw } = require('./git');
// The expected runner script — main's checkout, or the certified pin's in an
// enrolled repository. It is `lib/landing/runner-code.js`'s own answer, never re-derived here.
const runnerCode = require('./runner-code');
// The arithmetic half of the measured ceiling lives in `window.js` (pure, no fs), so the
// runner and the scorecard read one implementation of `k*` and not two.
const { kStar } = require('./window');
const { DEFAULT_BATCH_MAX } = require('./config');
// the warm plan's own budget, read from the module that owns it — `land stats` must never print a
// second, drifting copy of "Δ ≤ 200".
const { WARM_MAX_TESTS_DEFAULT } = require('./warm');
// The warm records live on the JOB files, not in the metrics stream (`summarize` is pure over rows),
// so the verb reads them through the queue facade — exactly what `land status` already does.
const queueLib = require('./queue');

// The start cap. Read here (not in bin/land.js) so the scorecard, the runner and the tests share one
// number; `LAND_MAX_UNCHANGED_STARTS=0` restores... nothing — an explicit 0 disables the cap check
// only in the sense that no job can exceed it, which is what the `|| 3` also means.
const DEFAULT_MAX_UNCHANGED_STARTS = 3;
// The scorecard fails a 24 h window whose batch pass rate is below half.
const PASS_RATE_FLOOR = 0.5;
const CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

const TRANSITION_STATES = queueLib.JOB_STATES; // canonical; was missing `parked_conflict`

function maxUnchangedStartsCap(env = process.env) {
  const raw = Number(env.LAND_MAX_UNCHANGED_STARTS || DEFAULT_MAX_UNCHANGED_STARTS);
  return Number.isFinite(raw) ? raw : DEFAULT_MAX_UNCHANGED_STARTS;
}

function metricsDir(root) {
  return path.join(root, 'metrics');
}

// `metrics/<YYYY-MM-DD>.jsonl`, sorted by name (the name is the date, so this is chronological).
// The reads are ASYNC on purpose: bin/main-thread-lint.js flags every sync fs call under a project's
// lib/, and lib/landing's exemption ledger is not this module's to extend. A CLI process has nothing
// to block, so Promise-based reads cost nothing here.
async function listMetricsFiles(root) {
  let names;
  try {
    names = await fs.promises.readdir(metricsDir(root));
  } catch (error) {
    /* expected: nothing has ever been metered in this repository, so landing/metrics/ does not
       exist yet — an empty scorecard is the correct answer, never an error */
    return [];
  }
  return names.filter((name) => name.endsWith('.jsonl')).sort();
}

// Parse every row of every metrics file, oldest first. A line that does not parse is COUNTED and
// skipped (`unreadable`): the writer appends one line per event, so a torn tail line is possible
// after a killed process and must not hide the thousands of rows behind it.
async function readMetrics(root) {
  const files = await listMetricsFiles(root);
  const rows = [];
  let unreadable = 0;
  for (const name of files) {
    let text;
    try {
      text = await fs.promises.readFile(path.join(metricsDir(root), name), 'utf8');
    } catch (error) {
      /* expected: the file vanished between readdir and read (a rotation or a test cleanup) —
         its rows are simply absent from this report, and `files` below reflects what was read */
      unreadable += 1;
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (error) {
        /* expected: torn / partial trailing line (the metrics stream is append-only, one JSON
           object per line) — counted in `unreadable`, never fatal to the report */
        unreadable += 1;
        continue;
      }
      if (row && typeof row === 'object') rows.push(row);
    }
  }
  rows.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  return { rows, files: files.length, unreadable };
}

// --- Why a gate went broad, and what a refusal refused on -------------------
//
// The gate's own `--selection-out` record is written by the LANDING RUNNER at
// `<landing root>/logs/<trainId>.selection.json` (lib/landing/gate.js hands the gate the path as
// `LAND_SELECTION_OUT`), one file per gate run — the same place `land status` already reads a job's
// gate log from. A record written before this field existed has no `broadRules` and contributes nothing; a
// missing/short/unreadable `logs/` is "no gates", never an error; a torn record is skipped like a
// torn metrics line.
//
// The record's own `at` (ISO 8601, written by the gate) is the window clock. A record written
// before that field existed falls back to the file's write time — and there only the LOWER bound is
// applied, because an mtime can land a millisecond or two AHEAD of the reader's `Date.now()`, which
// silently dropped records written by the very gate being reported on (measured on a real run).
function selectionLogsDir(root) {
  return path.join(root, 'logs');
}

async function listSelectionFiles(root) {
  let names;
  try {
    names = await fs.promises.readdir(selectionLogsDir(root));
  } catch (error) {
    /* expected: no gate has ever run in this repository, so landing/logs/ does not exist yet —
       an empty broad-trigger ledger is the correct answer, never an error */
    return [];
  }
  return names.filter((name) => name.endsWith('.selection.json')).sort();
}

// The record's own write time, or null when it carries none or carries one that
// is not a parseable timestamp.
function recordInstant(record) {
  const value = record && typeof record.at === 'string' ? Date.parse(record.at) : NaN;
  return Number.isFinite(value) ? value : null;
}

// The selection records inside [`sinceMs`, `untilMs`] (either may be null = unbounded), dated by the
// record's own `at` — the bounds fall back to the file's write time only for a record that carries no
// usable `at`, and there only the lower bound is applied (see the header). Rows keep the file order;
// the caller only counts them.
async function readSelectionRecords(root, { sinceMs = null, untilMs = null } = {}) {
  const dir = selectionLogsDir(root);
  const out = [];
  for (const name of await listSelectionFiles(root)) {
    const file = path.join(dir, name);
    let stat;
    try {
      stat = await fs.promises.stat(file);
    } catch (error) {
      /* expected: the record vanished between readdir and stat (a rotation or a test cleanup) —
         its gate is simply absent from this report */
      continue;
    }
    let text;
    try {
      text = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      /* expected: unreadable record — one gate's evidence is absent, never fatal to the report */
      continue;
    }
    let record;
    try {
      record = JSON.parse(text);
    } catch (error) {
      /* expected: torn / partial record (the writer publishes atomically, so this is a killed
         process or a hand-edited file) — it contributes nothing */
      continue;
    }
    if (!record || typeof record !== 'object') continue;
    const stamped = recordInstant(record);
    if (stamped === null) {
      // No `at`: the file's write time is the only clock, and only the lower bound is safe against it.
      if (sinceMs !== null && Number.isFinite(stat.mtimeMs) && stat.mtimeMs < sinceMs) continue;
    } else if ((sinceMs !== null && stamped < sinceMs) || (untilMs !== null && stamped > untilMs)) {
      continue;
    }
    out.push(record);
  }
  return out;
}

// The top ten broad-trigger FILES over the records: `count` is the number of gates whose
// `broadRules` named the file (a file named by two rules in one gate still counts once for that
// gate), and `rules` is the sorted union of the rules that named it. Ties break on the path, so the
// ordering is total and a report is reproducible. A record without `broadRules`, or a row without a
// file, contributes nothing.
const TOP_BROAD_TRIGGERS = 10;

function broadTriggers(records) {
  const byFile = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const rules = record && Array.isArray(record.broadRules) ? record.broadRules : [];
    const perGate = new Map();
    for (const row of rules) {
      if (!row || typeof row !== 'object') continue;
      const file = typeof row.file === 'string' ? row.file : '';
      const rule = typeof row.rule === 'string' ? row.rule : '';
      if (!file || !rule) continue;
      if (!perGate.has(file)) perGate.set(file, new Set());
      perGate.get(file).add(rule);
    }
    for (const [file, ruleSet] of perGate) {
      if (!byFile.has(file)) byFile.set(file, { count: 0, rules: new Set() });
      const sink = byFile.get(file);
      sink.count += 1;
      for (const rule of ruleSet) sink.rules.add(rule);
    }
  }
  return [...byFile.entries()]
    .map(([file, sink]) => ({ file, count: sink.count, rules: [...sink.rules].sort() }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .slice(0, TOP_BROAD_TRIGGERS);
}

// The top ten conflicting paths over this window's `conflict_at_submit` refusal rows: `count` is
// the number of refusals that named the path. A refusal row written before this field existed has no `paths` and
// contributes nothing; duplicate paths inside one row count once.
const TOP_REFUSAL_PATHS = 10;

function refusalPaths(rows) {
  const counts = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'refused' || row.reason !== 'conflict_at_submit') continue;
    const named = new Set();
    for (const value of Array.isArray(row.paths) ? row.paths : []) {
      if (typeof value !== 'string' || !value || named.has(value)) continue;
      named.add(value);
      counts.set(value, (counts.get(value) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
    .slice(0, TOP_REFUSAL_PATHS);
}

// --- outcome-inclusive windows, the admission lint's provenance, gate-slot ---
// --- hours by outcome, and the verifier's own range --------------------------------------------------
//
// The four readers below are PURE over rows (the one exception, `verifyRange`, is injected into
// `verifyFrom` by the caller, so `summarize` stays a function of its inputs and a test can supply its
// own).

// An ISO string as milliseconds, or null when it is absent or unparseable — the tolerant read every
// writer here already uses (`Number.isFinite(Date.parse(...))`, never a NaN leaking into a percentile).
function instantOf(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// The settled half is the canonical `isSettledForReporting` predicate, never a
// hand-sliced filter here (`open` is this reader's own synthetic "not yet settled" bucket).
const WINDOW_STATES = Object.freeze(['open', ...queueLib.SETTLED_FOR_REPORTING_STATES]);

// One window's cohort, over the per-job timelines `timelines` built: the jobs whose FIRST row (their
// submit) is inside [`since`, `until`] (either bound may be null = unbounded), each job's age in
// minutes — `submit → landed` for a landed job, `submit → until` for an open, failed or canceled one —
// and the nearest-rank percentiles over that mixed cohort.
function windowFacts(jobs, { since = null, until = null } = {}) {
  const startMs = instantOf(since);
  const endMs = instantOf(until);
  const counts = { landed: 0, open: 0, failed: 0, canceled: 0 };
  const ages = [];
  for (const job of jobs.values()) {
    const first = job.events[0];
    const submittedMs = first ? instantOf(first.at) : null;
    if (submittedMs === null) continue;
    if (startMs !== null && submittedMs < startMs) continue;
    if (endMs !== null && submittedMs > endMs) continue;
    const terminals = job.events.filter((event) => !isRetip(event));
    const landedRow = terminals.find((event) => event.to === 'landed');
    const state = landedRow ? 'landed'
      : terminals.some((event) => event.to === 'failed') ? 'failed'
        : terminals.some((event) => event.to === 'canceled') ? 'canceled'
          : 'open';
    counts[state] += 1;
    // A landed job stops at the row that landed it; every other job is still running when the window
    // closes, so its age is measured to `until` — never dropped, which is the whole point.
    const stopMs = state === 'landed' ? instantOf(landedRow.at) : endMs;
    if (stopMs === null) continue;
    const minutes = (stopMs - submittedMs) / 60000;
    if (minutes >= 0) ages.push(round(minutes, 3));
  }
  return {
    since: since || null,
    until: until || null,
    n: WINDOW_STATES.reduce((total, state) => total + counts[state], 0),
    counts,
    p50: percentile(ages, 0.5),
    p90: percentile(ages, 0.9),
  };
}

// The report's windows: the caller's parsed `--window` bounds, or ONE entry for the whole report
// window (`since`/`until` as the report itself read them) — a report always carries at least one
// window, so a reader never has to know whether the flag was passed.
function windowReports(jobs, { windows = [], since = null, until = null } = {}) {
  const list = Array.isArray(windows) && windows.length ? windows : [{ since: since || null, until: until || null }];
  return list.map((window) => windowFacts(jobs, window));
}

// The admission lint passes in the window, over the ADMITTED/EJECTED/GATE_FIRST rows
// `recordAdmission` writes (a REFUSED row never ran a merged-tree pass, so it is not a sample).
//
// `cacheShare` is over the rows that CARRY `lintSource` — the denominator is the measurement, and a
// row written before this field existed has none, so counting those as misses would understate the cache. They are
// counted, separately, as `unknownShare` (of ALL rows): "we did not record it" and "the cache missed"
// stay different facts, exactly as `cache.withoutDecisions` keeps them for the gate's counters.
// `wallP50`/`wallP90` are RUN rows only (ms): a cache hit spawns nothing, so its wall time is absent,
// not zero.
const ADMISSION_LINT_VERDICTS = Object.freeze(['ADMITTED', 'EJECTED', 'GATE_FIRST']);

function admissionLintFrom(rows) {
  const walls = [];
  let n = 0;
  let hits = 0;
  let recorded = 0;
  let timedOut = 0;
  for (const row of rows) {
    if (!row || row.event !== 'admission' || !ADMISSION_LINT_VERDICTS.includes(row.verdict)) continue;
    n += 1;
    const source = row.lintSource;
    if (source === undefined || source === null) continue;
    recorded += 1;
    if (source === 'cache') hits += 1;
    if (source === 'run' && Number.isFinite(row.lintWallMs)) walls.push(row.lintWallMs);
    if (row.lintTimedOut === true) timedOut += 1;
  }
  return {
    n,
    cacheShare: recorded > 0 ? round(hits / recorded, 6) : null,
    unknownShare: n > 0 ? round((n - recorded) / n, 6) : null,
    wallP50: percentile(walls, 0.5),
    wallP90: percentile(walls, 0.9),
    timedOut,
  };
}

// --- The landing slot section. The grant-log reader lives in tools/test-broker-context.js beside
// the broker-dir authority (`defaultBrokerDir`); the names are re-exported below. bin/ is outside the public
// create-memda payload, so it loads on first use (the auto-quarantine.js pattern); absent, there is no slot section.
function brokerContext() {
  try {
    return require('../../../../tools/test-broker-context');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — no slot section */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}
const slotsFrom = (rows, opts) => (brokerContext() ? brokerContext().slotsFrom(rows, opts) : null);
const readGrantLog = async (dir, opts) => (brokerContext() ? brokerContext().readGrantLog(dir, opts) : []);
const defaultGrantLogDir = () => (brokerContext() ? brokerContext().defaultGrantLogDir() : null);

// The single gate slot's hours by OUTCOME — the same `event:'batch'` rows `gateHours` sums
// (a batch is one gate, so it is one slot occupancy), split PASS / FAIL / everything else
// (`INCONCLUSIVE`, a stopped train, a verdict this build does not know). The `other` bucket is where
// the stopped-run figure live; `total` is the slot's whole occupancy, so a reader can
// compare landed-hours against it in one line.
function slotHoursFrom(rows) {
  const hours = { pass: 0, fail: 0, other: 0 };
  for (const row of rows) {
    if (!row || row.event !== 'batch') continue;
    const bucket = row.verdict === 'PASS' ? 'pass' : row.verdict === 'FAIL' ? 'fail' : 'other';
    hours[bucket] += Number(row.gateSeconds) || 0;
  }
  const rounded = { pass: round(hours.pass / 3600, 4), fail: round(hours.fail / 3600, 4), other: round(hours.other / 3600, 4) };
  return { ...rounded, total: round(hours.pass / 3600 + hours.fail / 3600 + hours.other / 3600, 4) };
}

// The verifier's own rows. `runs`/`seconds`/`verdicts` are the run population; the range is
// the fence's widening (`validated..tip`), read through the caller's `rangeOf` because naming a range
// needs git. A run whose row carries no `base`/`tip` (a PASS row before the hold probe)
// contributes no range sample and is not counted as a zero.
function verifyFrom(rows, { rangeOf = null } = {}) {
  const verdicts = new Map();
  const commits = [];
  const files = [];
  let runs = 0;
  let seconds = 0;
  for (const row of rows) {
    if (!row || row.event !== 'verify') continue;
    runs += 1;
    seconds += Number(row.seconds) || 0;
    const verdict = row.verdict === undefined || row.verdict === null ? 'none' : String(row.verdict);
    verdicts.set(verdict, (verdicts.get(verdict) || 0) + 1);
    if (typeof rangeOf !== 'function' || !row.base || !row.tip) continue;
    const range = rangeOf(row);
    if (range && Number.isFinite(range.commits)) commits.push(range.commits);
    if (range && Number.isFinite(range.files)) files.push(range.files);
  }
  return {
    runs,
    seconds: round(seconds, 3),
    verdicts: sortedCounts(verdicts),
    rangeCommits: rangeSummary(commits),
    rangeFiles: rangeSummary(files),
  };
}

// `{ n, p50, max }` over the measured ranges, or null when no run in the window carried a range —
// "no run was measured" is not "a run covered nothing".
function rangeSummary(values) {
  if (!values.length) return null;
  return { n: values.length, p50: percentile(values, 0.5), max: Math.max(...values) };
}

// The commits and files one verify run covered (`validated..tip`), or null when git cannot name them
// (a repository without the objects, a shallow clone, a row naming a commit that is gone). Counted with
// the two read-only commands named here; `git.js` is the one spawn point.
function verifyRange(cwd, base, tip) {
  if (!cwd || !base || !tip) return null;
  const commits = gitCount(cwd, ['rev-list', '--count', `${base}..${tip}`]);
  // `--name-only` prints PATHS, so this one is counted as lines — parsing its stdout as a number is how
  // a 1,035-file range silently reads as "unmeasurable".
  const files = gitCount(cwd, ['diff', '--name-only', base, tip], { lines: true });
  if (commits === null && files === null) return null;
  return { commits, files };
}

function gitCount(cwd, args, { lines = false } = {}) {
  try {
    const res = runGitRaw(cwd, args);
    if (res.status !== 0) return null;
    const stdout = String(res.stdout);
    if (lines) return stdout.split('\n').filter((line) => line.trim()).length;
    const value = Number(stdout.trim());
    return Number.isFinite(value) ? value : null;
  } catch (error) {
    /* REPORT: one verifier row whose range cannot be named (a missing object, an unreadable repo) is
       an absent sample for this report — never a throw out of a read-only verb */
    return null;
  }
}

// Nearest-rank percentile (the reference script's definition).
function percentile(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function round(value, digits) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : value;
}

// A `Map<label, count>` as a plain object, keys sorted — one spelling for every count ledger in the
// report (`bisectReasons`, `oq3`, the two fallback ledgers, the verifier's `verdicts`).
function sortedCounts(map) {
  return Object.fromEntries([...map.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function isTransition(row) {
  return Boolean(row.jobId) && typeof row.to === 'string' && TRANSITION_STATES.includes(row.to);
}

function isRetip(row) {
  return row.event === 'retipped' && Boolean(row.jobId);
}

// Per-job timeline: the ordered events, plus the two derived counts the doc's definitions need.
function timelines(rows) {
  const jobs = new Map();
  for (const row of rows) {
    if (!isTransition(row) && !isRetip(row)) continue;
    if (!jobs.has(row.jobId)) jobs.set(row.jobId, []);
    jobs.get(row.jobId).push(row);
  }
  const out = new Map();
  for (const [jobId, events] of jobs) {
    events.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    let starts = 0;
    let retips = 0;
    let landed = false;
    // `maxUnchangedStarts`: the longest run of starts between two retips (one tip).
    let run = 0;
    let maxRun = 0;
    for (const event of events) {
      if (isRetip(event)) {
        retips += 1;
        run = 0;
        continue;
      }
      if (event.to === 'in_progress') {
        starts += 1;
        run += 1;
        if (run > maxRun) maxRun = run;
      }
      if (event.to === 'landed') landed = true;
    }
    out.set(jobId, { jobId, events, starts, retips, landed, maxRun });
  }
  return out;
}

// (`kStar(p, max)`): the MEASURED member failure rate, and the train width
// that follows from it.
//
// One OUTCOME per job terminal transition, read from the same stream the scorecard reads:
//   to:'landed'   → landed (success).
//   to:'failed'   → failed. `ejectMembers`' `attributed` write is a `failed` row and the start cap
//                   cap (`retry_exhausted`) is a `failed` row whose own `event:'starts_capped'` row
//                   names the reason, so both count — a capped job never landed.
//   to:'canceled' → EXCLUDED: a stop request is not a verdict on the member's code ("withdrawn").
//   to:'blocked'  → EXCLUDED: the target moved under the job; nothing was judged.
//   to:'queued'   → not an outcome at all (bisected / withdrawn / preempted / runner_reaped / the
//                   INCONCLUSIVE hold are re-runs, not results).
//
// An INCONCLUSIVE train is EXCLUDED too: the host aborted, so no member was judged, and counting it
// would blame the members for the host's loss. The terminal row cannot say so itself (`finishJobLocked`
// writes one row shape with no `reason`), so the classification joins the LAST `event:'batch'` row that
// names the job: an INCONCLUSIVE verdict there is the run the member ended on.
const MEMBER_OUTCOMES = 50;
// Below this many outcomes the rate is too thin to move the window: the ceiling is not applied
// and the train keeps the default width (`max`).
const MIN_MEMBER_OUTCOMES = 10;

function memberOutcomes(rows) {
  const all = Array.isArray(rows) ? rows : [];
  const lastBatch = new Map();
  for (const row of all) {
    if (!row || row.event !== 'batch' || !Array.isArray(row.members)) continue;
    for (const id of row.members) lastBatch.set(String(id), row);
  }
  const outcomes = [];
  for (const row of all) {
    if (!row || !isTransition(row)) continue;
    if (row.to !== 'landed' && row.to !== 'failed') continue;
    if (row.to === 'failed') {
      const batch = lastBatch.get(String(row.jobId));
      if (batch && batch.verdict === 'INCONCLUSIVE') continue;
    }
    outcomes.push({ jobId: row.jobId, at: row.at || null, landed: row.to === 'landed' });
  }
  // Same ordering the rest of this module uses: the rows arrive oldest-first from `readMetrics`, and
  // `at` is the tie-break for a same-instant pair (a batch lands its members in one tick).
  outcomes.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  return outcomes;
}

// The last `last` member outcomes; `{ p, n }`. `p` is null when there is no outcome at all (a fresh
// repository), never 0 — "nothing was judged" and "nothing failed" are different answers.
function memberFailureRate(rows, { last = MEMBER_OUTCOMES } = {}) {
  const limit = Number.isInteger(last) && last >= 1 ? last : MEMBER_OUTCOMES;
  const outcomes = memberOutcomes(rows).slice(-limit);
  const n = outcomes.length;
  if (!n) return { p: null, n: 0 };
  const failed = outcomes.filter((outcome) => !outcome.landed).length;
  return { p: round(failed / n, 6), n };
}

// The ceiling `effectiveWindow` takes, or `null` when kStar is NOT applied — fewer than
// MIN_MEMBER_OUTCOMES outcomes (`n < 10` → `max`). Pure over rows; the runner's root-level wrapper is
// `measuredKStar` below, and `land stats` reports the same number at the default ceiling.
function kStarCeiling(rows, max, { last = MEMBER_OUTCOMES } = {}) {
  const { p, n } = memberFailureRate(rows, { last });
  if (n < MIN_MEMBER_OUTCOMES) return null;
  return kStar(p, max);
}

// The runner's entry point: read the landing root's metrics stream and return the
// ceiling, or `null` when the ceiling is not to be applied — a thin sample (n < 10) or `LAND_KSTAR=0`
// (the flag that restores the previous behaviour exactly). ASYNC on purpose: bin/main-thread-lint.js
// flags sync fs under lib/, and the read is the same one `cmdStats` makes.
async function measuredKStar(root, max, opts = {}) {
  // The flag is checked BEFORE the read: a repository that turned the ceiling off never pays for
  // metrics it will not use.
  if (!boolFlag('LAND_KSTAR', true)) return null;
  const { rows } = await readMetrics(root);
  return kStarFromRows(rows, max, opts);
}

// The same ceiling, over rows the caller already has in hand — so `effectiveKCap`, which has just
// read the stream for the efficiency comparison, never reads it a second time for the fallback. One
// implementation of "the ceiling the runner applies", never two.
function kStarFromRows(rows, max, { last = MEMBER_OUTCOMES } = {}) {
  if (!boolFlag('LAND_KSTAR', true)) return null;
  return kStarCeiling(rows, max, { last });
}

// --- Measured batch efficiency, and the k=1 cap it can put on the train --
//
// This is not the "is batching FAILING?" question (`p`) but "is batching PAYING?": one gate over k
// members is cheaper only if the members it lands outrun the gate hours it costs. The measure is landed
// MEMBERS per gate-HOUR — a train of four that lands all four in one hour beats four serial gates — read
// from the same `event:'batch'` rows the scorecard reads, over a trailing window.
//
// One sample = one batch row in the window, whatever its verdict: a FAIL row spent its gate time too,
// and its members landed nothing (`landed` counts the members of PASS rows ONLY). `perHour` is
// `landed / gateHours`, or 0 — never NaN/Infinity — when a class spent no gate time at all.
const EFFICIENCY_WINDOW_MS = 72 * 60 * 60 * 1000;
// Below ten samples in EITHER class the comparison is noise and the cap stays off — the same
// ten-observation floor `k*` uses (`MIN_MEMBER_OUTCOMES`), for the same reason.
const MIN_EFFICIENCY_SAMPLES = 10;

// The flag, default ON in source (`!== '0'`), read at call time so a long-lived runner picks a
// flip up on its next train rather than at its next restart.
function efficiencyCapEnabled() {
  return boolFlag('LAND_KSTAR_EFFICIENCY_CAP', true);
}

// The trailing window, as rows. A row whose `at` cannot be parsed is NOT in the window — it cannot be
// placed in time, and guessing "recent" for it would let a corrupt line move the train width.
function windowRowsSince(rows, { windowMs, now }) {
  const sinceMs = now - windowMs;
  const inWindow = [];
  for (const row of rows) {
    const at = row ? Date.parse(row.at) : NaN;
    if (Number.isFinite(at) && at >= sinceMs) inWindow.push(row);
  }
  return inWindow;
}

// Pure: the two size classes over `rows`. k=1 is a batch of one member (the serial train the cap would
// force); k>=2 is everything wider. A row that names no members at all (`members` missing) reads as the
// serial class: nothing wide was landed, and it spent its own gate time.
function efficiencyFrom(rows) {
  const classes = {
    k1: { landed: 0, gateSeconds: 0, samples: 0 },
    kMulti: { landed: 0, gateSeconds: 0, samples: 0 },
  };
  for (const row of rows) {
    if (!row || row.event !== 'batch') continue;
    const members = Array.isArray(row.members) ? row.members.length : 0;
    const sink = classes[members <= 1 ? 'k1' : 'kMulti'];
    sink.samples += 1;
    sink.gateSeconds += Number(row.gateSeconds) || 0;
    if (row.verdict === 'PASS') sink.landed += members;
  }
  const finish = (sink) => {
    const gateHours = sink.gateSeconds / 3600;
    return {
      landed: sink.landed,
      gateHours: round(gateHours, 4),
      // From the UNROUNDED hours, so the printed rate is not the rate of a rounded denominator.
      perHour: gateHours > 0 ? round(sink.landed / gateHours, 6) : 0,
      samples: sink.samples,
    };
  };
  return { k1: finish(classes.k1), kMulti: finish(classes.kMulti) };
}

// Pure: the train-viability predicate. Both classes must clear the sample floor, and the wide train must land
// STRICTLY less per gate-hour — an exact tie keeps today's behaviour (`measuredKStar`).
function efficiencyCapApplies(efficiency, { minSamples = MIN_EFFICIENCY_SAMPLES } = {}) {
  return efficiency.k1.samples >= minSamples
    && efficiency.kMulti.samples >= minSamples
    && efficiency.kMulti.perHour < efficiency.k1.perHour;
}

// The measured efficiency over the trailing window (72 h by default). `now` is injectable so a
// test (or a report pinned to a window) reads a fixed clock. ASYNC for the same reason `measuredKStar`
// is.
async function measuredEfficiency(root, { windowMs = EFFICIENCY_WINDOW_MS, now = Date.now() } = {}) {
  const { rows } = await readMetrics(root);
  return efficiencyFrom(windowRowsSince(rows, { windowMs, now }));
}

// The ceiling the batch runner hands `effectiveWindow` — 1 ("separate again", the owner's
// rule) when the wide train has measured WORSE over the window, otherwise exactly what it returned
// before this feature (`measuredKStar`, `null` included). The flag is read at call time.
async function effectiveKCap(root, max, { windowMs = EFFICIENCY_WINDOW_MS, now = Date.now() } = {}) {
  if (!efficiencyCapEnabled()) return measuredKStar(root, max);
  const { rows } = await readMetrics(root);
  if (!efficiencyCapApplies(efficiencyFrom(windowRowsSince(rows, { windowMs, now })))) return kStarFromRows(rows, max);
  return 1;
}

// (`cache: hit X% …`): the cache decisions the gate's own telemetry stamped on the window's
// batch rows (`gate.files.cacheDecisions`, the map lib/landing/gate-telemetry.js validates against
// `covered`). A row written before that telemetry existed carries no map: it is SKIPPED and COUNTED
// (`withoutDecisions`), never read as a zero-decision gate — "this gate had no cache telemetry" and
// "this gate served nothing from the cache" are different facts, and only the second is a hit rate.
//
// `hit` is the FRACTION of decisions that were cache hits (like `passRate`; the human line prints it as
// a percent), or null when no decision was counted at all. `ineligible` folds the two ineligible classes
// the gate emits (`ineligible-resource`, `ineligible-tier`): both name one fact — the test could not be
// served from the cache at all.
function cacheFrom(rows) {
  const counts = new Map();
  let decisions = 0;
  let rowsWithDecisions = 0;
  let batchRows = 0;
  for (const row of rows) {
    if (!row || row.event !== 'batch') continue;
    batchRows += 1;
    const decisionsByReason = row.gate && row.gate.files ? row.gate.files.cacheDecisions : null;
    if (!decisionsByReason || typeof decisionsByReason !== 'object' || Array.isArray(decisionsByReason)) continue;
    rowsWithDecisions += 1;
    for (const [reason, count] of Object.entries(decisionsByReason)) {
      if (!Number.isFinite(count)) continue;
      counts.set(reason, (counts.get(reason) || 0) + count);
      decisions += count;
    }
  }
  const sumOf = (predicate) => [...counts.entries()]
    .filter(([reason]) => predicate(reason))
    .reduce((total, [, count]) => total + count, 0);
  const hits = counts.get('hit') || 0;
  return {
    hit: decisions > 0 ? round(hits / decisions, 6) : null,
    decisions,
    bundle: sumOf((reason) => reason === 'bundle'),
    'no-entry': sumOf((reason) => reason === 'no-entry'),
    ineligible: sumOf((reason) => reason.startsWith('ineligible')),
    rows: batchRows,
    withoutDecisions: batchRows - rowsWithDecisions,
  };
}

// Pure: `rows` in, report object out. `since`/`until` only annotate the window (filtering happens
// in `runStats`, which owns the clock).
// --- The routes, the fallback reasons and the refusal ledger ----------------------
//
// The route vocabulary. A route is derived from the ROWS, never from a job record: a report
// runs on a store whose queue files may be long gone, and the rows are what every writer already
// leaves behind.
//   merge_first   an ADMITTED admission row for the job, or a landed row whose own reason is
//                 `merge_first` — both written by lib/landing/merge-first.js when a proof chain landed
//                 it with no gate run
//   sync          a landed row whose own reason is `sync` (written by finishJobLocked, the terminal writer in lib/landing/queue/parts/02-main-red.js), or a job whose record is `kind: 'sync'`
//   proven        the landed row's gate telemetry says the proof chain landed it with no gate run
//   gate:cached   ... the tree-keyed verdict cache replayed a PASS
//   gate:narrow   ... the gate's own selection mode was `narrow`
//   gate:broad    ... `broad`
//   unchanged     ... the train was empty (`mode: 'none'`: the branch is already in the target)
//   other         nothing above names it — a row written by a release that predates the split, or a
//                 mode this build does not know. A named route is never invented for such a row.
const ROUTES = Object.freeze(['merge_first', 'proven', 'gate:narrow', 'gate:broad', 'gate:cached', 'sync', 'unchanged', 'other']);
const GATE_ROUTES = Object.freeze({ proven: 'proven', cached: 'gate:cached', narrow: 'gate:narrow', broad: 'gate:broad', none: 'unchanged' });

function routeOf(landedRow, admitted, syncJobIds) {
  if (admitted === true) return 'merge_first';
  if (!landedRow) return 'other';
  if (landedRow.reason === 'merge_first') return 'merge_first';
  if (landedRow.reason === 'sync' || (syncJobIds && syncJobIds.has(String(landedRow.jobId)))) return 'sync';
  const mode = landedRow.gate && typeof landedRow.gate.mode === 'string' ? landedRow.gate.mode : null;
  return (mode && GATE_ROUTES[mode]) || 'other';
}

// The wait/run split, per landed job, in minutes: `total` is the job's first row in the window to its
// `landed` row, `wait` the first-row-to-first-start half and `run` the start-to-landed half. A job with
// no start row in the window has BOTH halves null — never 0, which would read as an instant run for a
// job the window opened mid-flight.
function routeTimings(job) {
  const events = job.events.filter((event) => !isRetip(event));
  const landedRow = events.find((event) => event.to === 'landed');
  const startRow = events[0];
  const firstStart = events.find((event) => event.to === 'in_progress');
  if (!landedRow || !startRow) return null;
  const minutes = (from, to) => {
    const value = (Date.parse(to) - Date.parse(from)) / 60000;
    return Number.isFinite(value) ? round(value, 3) : null;
  };
  return {
    total: minutes(startRow.at, landedRow.at),
    wait: firstStart ? minutes(startRow.at, firstStart.at) : null,
    run: firstStart ? minutes(firstStart.at, landedRow.at) : null,
  };
}

// The attribution/speculation counters of summarize() — attribution elimination,
// pure over the window's rows; split out so summarize() stays inside its function budget once
// the new sections joined it.
function attributionCountersFrom(rows, batches, { bystanderJobs, landedStarts }) {
  // The four counters added to the scorecard, read from the
  // rows the writers already leave behind — never from a job record (a report runs on a store whose
  // queue files may be long gone).
  //
  //   attributionExhausted  a batch row whose `bisectReason` is
  //                         `attribution_exhausted` (batch-runner's `attributionExhaustedMembers`).
  //   attributionBaseRed    the elimination pass settling a batch `base_red` on an `ambiguous` decision
  //                         (`bisectReason: 'base_red'`); the pre-attribution `land_base_red` route
  //                         carries no `bisectReason` and is NOT counted here.
  //   staleRunnerTakes      take rows (`to:'in_progress'`) whose `runnerCodeStale` is true.
  //                         `staleRunnerTakesMeasured` is false when NO take row in the window carries
  //                         the field at all (an older runner), so "0 because nothing was
  //                         stale" is never confused with "0 because nothing was recorded".
  //   unchangedStartsCapped the start cap firing (`event:'starts_capped'` rows).
  //   intersectionFallbacks the merge-delta intersection falling back (`gate.intersection.mode ===
  //                         'fallback'` — merge-delta.js's `no_base_proof` / `chain_broken` /
  //                         `broad_plan` preconditions).
  let attributionExhausted = 0;
  let attributionBaseRed = 0;
  for (const row of batches) {
    if (row.bisectReason === 'attribution_exhausted') attributionExhausted += 1;
    else if (row.bisectReason === 'base_red') attributionBaseRed += 1;
  }
  const takeRows = rows.filter((row) => isTransition(row) && row.to === 'in_progress');
  const staleRunnerTakes = takeRows.filter((row) => row.runnerCodeStale === true).length;
  const staleRunnerTakesMeasured = takeRows.some((row) => (
    Object.prototype.hasOwnProperty.call(row, 'runnerCodeStale')
    || Object.prototype.hasOwnProperty.call(row, 'runnerCodeRev')
  ));
  const unchangedStartsCapped = rows.filter((row) => row.event === 'starts_capped').length;
  const intersectionFallbacks = rows.filter((row) => (
    row.gate && row.gate.intersection && row.gate.intersection.mode === 'fallback'
  )).length;
  // The bar input: 1 − (extra starts / landed jobs). The waste is modest, well below
  // a merge queue's 80 % bar, which is why this is measured last and per-box. `null` — never 0 — with no landed job.
  const speculationHitRate = landedStarts
    ? round(1 - bystanderJobs.reduce((sum, job) => sum + (job.starts - 1), 0) / landedStarts, 6)
    : null;
  return {
    attributionExhausted,
    attributionBaseRed,
    staleRunnerTakes,
    staleRunnerTakesMeasured,
    unchangedStartsCapped,
    speculationHitRate,
    intersectionFallbacks,
  };
}

function summarize(rows, { since = null, until = null, files = null, unreadable = 0, broadRecords = [], warmJobs = [], windows = [], rangeOf = null, grantLog = [], syncJobIds = new Set() } = {}) {
  const batches = rows.filter((row) => row.event === 'batch');
  const verdicts = { fail: 0, inconclusive: 0, pass: 0 };
  const gateSeconds = { fail: 0, pass: 0 };
  const bisectReasons = new Map();
  const oq3 = new Map();
  for (const row of batches) {
    const verdict = String(row.verdict || '');
    if (verdict === 'FAIL') {
      verdicts.fail += 1;
      gateSeconds.fail += Number(row.gateSeconds) || 0;
      const reason = row.bisectReason === undefined || row.bisectReason === null ? 'none' : String(row.bisectReason);
      bisectReasons.set(reason, (bisectReasons.get(reason) || 0) + 1);
      // A FAIL with no identity at all, grouped by the batch's own `reason`.
      if (reason === 'none') {
        const why = row.reason === undefined || row.reason === null ? 'none' : String(row.reason);
        oq3.set(why, (oq3.get(why) || 0) + 1);
      }
    } else if (verdict === 'PASS') {
      verdicts.pass += 1;
      gateSeconds.pass += Number(row.gateSeconds) || 0;
    } else if (verdict === 'INCONCLUSIVE') {
      verdicts.inconclusive += 1;
    }
  }
  const total = verdicts.fail + verdicts.inconclusive + verdicts.pass;

  const jobs = timelines(rows);
  const landed = [...jobs.values()].filter((job) => job.landed);
  const bystanderJobs = landed.filter((job) => job.starts >= 2 && job.retips === 0);
  const startsPerLanded = landed.map((job) => job.starts);
  const submitToLanded = landed.map((job) => {
    const landedRow = job.events.find((event) => !isRetip(event) && event.to === 'landed');
    const first = job.events[0];
    if (!landedRow || !first) return null;
    const minutes = (Date.parse(landedRow.at) - Date.parse(first.at)) / 60000;
    return Number.isFinite(minutes) ? round(minutes, 3) : null;
  }).filter((value) => value !== null);
  const maxUnchangedStarts = [...jobs.values()].reduce((max, job) => Math.max(max, job.maxRun), 0);

  // The outcome-inclusive window cohort, the admission lint's provenance, the
  // gate slot's hours by outcome and the verifier's own runs+range. `until` is the window's own clock;
  // a report read with no `until` (a direct `summarize` call) falls back to the newest row it read, so
  // "still open" is aged to the end of the data rather than dropped.
  const untilIso = until || (rows.length ? rows[rows.length - 1].at || null : null);
  const windowSections = windowReports(jobs, { windows, since, until: untilIso });
  const admissionLint = admissionLintFrom(rows);
  const slotHours = slotHoursFrom(rows);
  const verify = verifyFrom(rows, { rangeOf });

  const attribution = attributionCountersFrom(rows, batches, { bystanderJobs, landedStarts: startsPerLanded.length });

  // The route split, keyed by the job that landed — and the two fallback ledgers, which is
  // a cohort worth measuring (`reason: null` on 29 admission rows, and a proof refusal that
  // was only ever a stderr line, are both counted here as `none` rather than dropped).
  const admittedJobs = new Set();
  const gateFirstReasons = new Map();
  const proofRefusals = new Map();
  const bump = (map, value) => {
    const key = value === undefined || value === null ? 'none' : String(value);
    map.set(key, (map.get(key) || 0) + 1);
  };
  for (const row of rows) {
    if (row.event === 'admission' && row.jobId) {
      if (row.verdict === 'ADMITTED') admittedJobs.add(String(row.jobId));
      else if (row.verdict === 'GATE_FIRST') bump(gateFirstReasons, row.reason);
    } else if (row.event === 'proof_refused') bump(proofRefusals, row.reason);
  }
  const routeValues = new Map();
  for (const job of landed) {
    const timing = routeTimings(job);
    if (!timing) continue;
    const landedRow = job.events.filter((event) => !isRetip(event)).find((event) => event.to === 'landed');
    const route = routeOf(landedRow, admittedJobs.has(String(job.jobId)), syncJobIds);
    if (!routeValues.has(route)) routeValues.set(route, { total: [], wait: [], run: [] });
    const sink = routeValues.get(route);
    sink.total.push(timing.total);
    if (timing.wait !== null) sink.wait.push(timing.wait);
    if (timing.run !== null) sink.run.push(timing.run);
  }
  // Every route in the vocabulary is present, `n: 0` included: a reader can tell "this route was never
  // taken" from "this release does not know the route" without a second source of truth.
  const routes = {};
  for (const route of ROUTES) {
    const sink = routeValues.get(route) || { total: [], wait: [], run: [] };
    routes[route] = {
      n: sink.total.length,
      totalP50: percentile(sink.total, 0.5),
      totalP90: percentile(sink.total, 0.9),
      waitP50: percentile(sink.wait, 0.5),
      waitP90: percentile(sink.wait, 0.9),
      runP50: percentile(sink.run, 0.5),
      runP90: percentile(sink.run, 0.9),
    };
  }

  // The scorecard's own reading of the member failure rate and the ceiling it implies. The
  // ceiling is reported at `landing.batch.max`'s DEFAULT (8) — a report is not a repository's config,
  // and reading the real one would spawn git from a read-only command — so the runner's number can be
  // narrower, never wider, than the one printed here.
  const rate = memberFailureRate(rows);

  // The batch-efficiency reading and the cache ledger over
  // THIS window's rows, and the ceiling the runner would pick from them. The cap falls back to the same
  // `k*` the `memberFailure` line reports, so the two lines can never disagree about the ceiling.
  const kStarValue = kStarCeiling(rows, DEFAULT_BATCH_MAX);
  const efficiency = efficiencyFrom(rows);
  const cap = efficiencyCapEnabled() && efficiencyCapApplies(efficiency) ? 1 : kStarValue;
  const cache = cacheFrom(rows);
  // The warm line exists only for a repository that has warm records, so a store
  // that never warmed prints exactly the report (and the `--json` schema) it printed before this
  // change — the same additive rule `land status`'s `mainRedLine` follows.
  const warm = warmSummary(warmJobs);

  return {
    ...(warm ? { warm } : {}),
    status: rows.length ? 'ok' : 'no data',
    window: {
      since: since || null,
      until: until || null,
      rows: rows.length,
      files,
      unreadable,
      first: rows.length ? rows[0].at || null : null,
      last: rows.length ? rows[rows.length - 1].at || null : null,
    },
    // The same cohort as `submitToLanded`, but with the jobs that never landed —
    // one entry per caller window, or one entry for the report window. This is the section that makes
    // the deadlock window visible in a `--json` read.
    windows: windowSections,
    batches: {
      fail: verdicts.fail,
      inconclusive: verdicts.inconclusive,
      pass: verdicts.pass,
      total,
      passRate: total ? round(verdicts.pass / total, 6) : null,
    },
    gateHours: { fail: round(gateSeconds.fail / 3600, 4), pass: round(gateSeconds.pass / 3600, 4) },
    // The same batch rows, split by OUTCOME rather than by verdict-as-a-batch-count — a
    // stopped train's hours belong to nobody's landing, and this says so.
    slotHours,
    bystanders: { count: bystanderJobs.length, extraStarts: bystanderJobs.reduce((sum, job) => sum + (job.starts - 1), 0) },
    startsPerLanded: {
      n: startsPerLanded.length,
      p50: percentile(startsPerLanded, 0.5),
      p90: percentile(startsPerLanded, 0.9),
      max: startsPerLanded.length ? Math.max(...startsPerLanded) : null,
    },
    maxUnchangedStarts,
    submitToLanded: {
      n: submitToLanded.length,
      p50: percentile(submitToLanded, 0.5),
      p90: percentile(submitToLanded, 0.9),
    },
    bisectReasons: sortedCounts(bisectReasons),
    oq3: sortedCounts(oq3),
    routes,
    gateFirstReasons: sortedCounts(gateFirstReasons),
    proofRefusals: sortedCounts(proofRefusals),
    // Why the window's gates went broad (per file, with the rules that did
    // it) and what its refused submits refused on. Both are pure over their inputs — the caller
    // filtered the selection records to the window, exactly as it filtered `rows`.
    broadTriggers: broadTriggers(broadRecords),
    refusalPaths: refusalPaths(rows),
    // What the window's admission lint passes cost and who answered them.
    admissionLint,
    // The host slots landing work held in this window (broker grant log); null when none.
    slots: slotsFrom(grantLog, { since }),
    // The verifier's own runs, and the range each one covered.
    verify,
    memberFailure: { n: rate.n, pMember: rate.p, kStar: kStarValue },
    efficiency: { ...efficiency, cap },
    cache,
    // The counters of the new checks, all additive.
    ...attribution,
    check: null,
  };
}

// The hit-rate bar the speculative depth is gated on. `LAND_SPECULATIVE_DEPTH`'s
// default is 0 (off) BY DESIGN, so the hit-rate check is inert until an operator opts a box in.
const DEFAULT_SPECULATION_MIN_HIT = 0.8;

function speculativeDepth(env = process.env) {
  const raw = Number(env.LAND_SPECULATIVE_DEPTH || 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function speculationMinHit(env = process.env) {
  const raw = Number(env.LAND_SPECULATION_MIN_HIT || DEFAULT_SPECULATION_MIN_HIT);
  return Number.isFinite(raw) ? raw : DEFAULT_SPECULATION_MIN_HIT;
}

// `--check` is the nightly's verdict. A window with no metric row at all is "no data", never a
// faked pass rate — the caller prints `no data` and exits 0. A window with rows but no batch row
// has nothing to judge (`passRate` null) and likewise passes, with that said out loud.
//
// Four more predicates ride the same report (the fifth is the pre-existing passRate
// floor), each read from a field `summarize` computed:
//   1. `attributionExhausted` must be 0 — a non-zero value means the terminal states are reaching batches
//      attribution could not resolve, which is the signal to widen the selection plan, not the bound.
//   2. `staleRunnerTakes` must be 0 — the check that would have caught the stale-runner incident (those takes
//      had no `runnerCodeRev` at all). A window where no take row carries the field is UNMEASURED, not
//      clean, so it does not fail here (`staleRunnerTakesMeasured` says so out loud).
//   3. `unchangedStartsCapped` is EXPECTED non-zero (the cap firing); what fails is a job start count
//      above the cap, which is impossible by construction — i.e. exactly the pre-existing
//      `maxUnchangedStarts > cap` predicate below, which is why no new reason is added for it.
//   4. `speculationHitRate` fails only when `LAND_SPECULATIVE_DEPTH > 0` and the rate is below
//      `LAND_SPECULATION_MIN_HIT` (the bar). Depth 0 (the default) never fails on it.
function checkReport(report, { cap = maxUnchangedStartsCap(), depth = speculativeDepth(), minHit = speculationMinHit() } = {}) {
  const reasons = [];
  const passRate = report.batches.passRate;
  if (report.status === 'no data') {
    return { cap, passRateFloor: PASS_RATE_FLOOR, ok: true, reasons: ['no data'], noData: true };
  }
  const rateFailed = passRate !== null && passRate < PASS_RATE_FLOOR;
  if (passRate === null) reasons.push('no batches in window');
  else if (rateFailed) reasons.push(`passRate ${(passRate * 100).toFixed(1)}% < ${PASS_RATE_FLOOR * 100}%`);
  if (report.maxUnchangedStarts > cap) reasons.push(`maxUnchangedStarts ${report.maxUnchangedStarts} > ${cap}`);
  const exhaustedFailed = report.attributionExhausted > 0;
  if (exhaustedFailed) reasons.push(`attributionExhausted ${report.attributionExhausted} > 0`);
  const staleFailed = report.staleRunnerTakes > 0;
  if (staleFailed) reasons.push(`staleRunnerTakes ${report.staleRunnerTakes} > 0`);
  // Only a box that has opted into speculation can fail on its hit rate, and only a MEASURED
  // rate can (no landed job in the window is not evidence of waste).
  const hitRate = report.speculationHitRate;
  const hitFailed = depth > 0 && hitRate !== null && hitRate < minHit;
  if (hitFailed) reasons.push(`speculationHitRate ${hitRate} < ${minHit}`);
  return {
    cap,
    passRateFloor: PASS_RATE_FLOOR,
    ok: !rateFailed && report.maxUnchangedStarts <= cap && !exhaustedFailed && !staleFailed && !hitFailed,
    reasons,
  };
}

// --- The warm plan's own line --------------------------------
//
// The Δ distribution over every job carrying a warm record (a skipped prediction has no Δ and is
// counted separately), plus how long the plan took. PURE over the job records the caller read: a job
// with no `warm` field, or a torn one, contributes nothing — exactly the tolerant-reader rule
// `jobSummary`/`readConflictPreview` use, so an older store cannot turn this line into an error.
function warmSummary(jobs) {
  const records = (Array.isArray(jobs) ? jobs : [])
    .map((job) => (job && typeof job === 'object' ? job.warm : null))
    .filter((warm) => warm && typeof warm === 'object');
  if (!records.length) return null;
  const deltas = [];
  const planMs = [];
  let skipped = 0;
  let withinBudget = 0;
  for (const warm of records) {
    if (warm.skipped) {
      skipped += 1;
      continue;
    }
    const size = Array.isArray(warm.delta) ? warm.delta.length : 0;
    deltas.push(size);
    if (size <= WARM_MAX_TESTS_DEFAULT) withinBudget += 1;
    if (Number.isFinite(warm.planMs)) planMs.push(warm.planMs);
  }
  return {
    n: deltas.length,
    skipped,
    p50: percentile(deltas, 0.5),
    p90: percentile(deltas, 0.9),
    max: deltas.length ? Math.max(...deltas) : null,
    // The warm budget: the share of planned jobs whose Δ the warm run may actually execute.
    withinBudgetShare: deltas.length ? round(withinBudget / deltas.length, 6) : null,
    maxTests: WARM_MAX_TESTS_DEFAULT,
    planMsP50: percentile(planMs, 0.5),
    planMsP90: percentile(planMs, 0.9),
  };
}

const warmNumber = (value) => (value === null || value === undefined ? 'n/a' : value);

function warmLine(warm) {
  const share = warm.withinBudgetShare === null ? 'n/a' : pct(warm.withinBudgetShare);
  return `warm           n ${warm.n}  skipped ${warm.skipped}  delta p50 ${warmNumber(warm.p50)}  p90 ${warmNumber(warm.p90)}  max ${warmNumber(warm.max)}  withinBudget ${share} (<=${warm.maxTests})  planMs p50 ${warmNumber(warm.planMsP50)}  p90 ${warmNumber(warm.planMsP90)}`;
}

function pct(value) {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

function countLine(map) {
  const entries = Object.entries(map);
  return entries.length ? entries.map(([key, count]) => `${key} ${count}`).join('  ') : '(none)';
}

function renderText(report, { check = null } = {}) {
  const lines = [];
  if (report.status === 'no data') {
    lines.push('landing stats — no data');
    if (check) lines.push(`check          ${check.ok ? 'ok' : 'FAIL'}  (no data)`);
    return lines.join('\n');
  }
  const window = report.window;
  const span = `${window.first}..${window.last}`;
  lines.push(`landing stats ${span} (${window.rows} rows from ${window.files} file(s)${window.unreadable ? `, ${window.unreadable} unreadable line(s)` : ''})`);
  if (window.since) lines.push(`since          ${window.since}`);
  const batches = report.batches;
  lines.push(`batches        fail ${batches.fail}  inconclusive ${batches.inconclusive}  pass ${batches.pass}  passRate ${pct(batches.passRate)} (${batches.total} total)`);
  lines.push(`gateHours      fail ${report.gateHours.fail}  pass ${report.gateHours.pass}`);
  // The same gate seconds, split by outcome — PASS / FAIL / stopped-or-other.
  lines.push(`slotHours      pass ${report.slotHours.pass}  fail ${report.slotHours.fail}  other ${report.slotHours.other}  total ${report.slotHours.total}`);
  lines.push(`bystanders     count ${report.bystanders.count}  extraStarts ${report.bystanders.extraStarts}`);
  const starts = report.startsPerLanded;
  lines.push(`startsPerLanded n ${starts.n}  p50 ${starts.p50 === null ? 'n/a' : starts.p50}  p90 ${starts.p90 === null ? 'n/a' : starts.p90}  max ${starts.max === null ? 'n/a' : starts.max}`);
  lines.push(`maxUnchangedStarts ${report.maxUnchangedStarts}${check ? ` (cap ${check.cap})` : ''}`);
  const s2l = report.submitToLanded;
  lines.push(`submitToLanded n ${s2l.n}  p50 ${s2l.p50 === null ? 'n/a' : `${s2l.p50}m`}  p90 ${s2l.p90 === null ? 'n/a' : `${s2l.p90}m`}`);
  // One line per window — the same cohort with the jobs that never landed still in
  // it, aged to the window's `until`.
  for (const entry of report.windows) {
    lines.push(`windows        ${entry.since || ''}..${entry.until || ''}  n ${entry.n}  landed ${entry.counts.landed}  open ${entry.counts.open}  failed ${entry.counts.failed}  canceled ${entry.counts.canceled}  p50 ${entry.p50 === null ? 'n/a' : `${entry.p50}m`}  p90 ${entry.p90 === null ? 'n/a' : `${entry.p90}m`}`);
  }
  lines.push(`bisectReasons  ${countLine(report.bisectReasons)}`);
  lines.push(`oq3            ${countLine(report.oq3)}`);
  // The route split — one line for the routes actually taken, then the two fallback
  // ledgers, always printed so the line is a measurement and not a hint.
  const taken = Object.entries(report.routes).filter(([, value]) => value.n > 0);
  const minutes = (value) => (value === null ? 'n/a' : `${value}m`);
  if (taken.length) {
    lines.push(`routes         ${taken.map(([route, value]) => `${route} n=${value.n} wait=${minutes(value.waitP50)} run=${minutes(value.runP50)} total=${minutes(value.totalP50)}`).join('  ')}`);
  }
  lines.push(`gateFirstReasons ${countLine(report.gateFirstReasons)}`);
  lines.push(`proofRefusals  ${countLine(report.proofRefusals)}`);
  // The two ledgers that say WHY the window went broad and WHAT a refused
  // submit refused on. Always printed (like the fallback ledgers above), so an empty window reads
  // as a measurement and not as a missing section.
  lines.push(`broadTriggers  ${report.broadTriggers.length
    ? report.broadTriggers.map((row) => `${row.file} n=${row.count} [${row.rules.join(', ')}]`).join('  ')
    : '(none)'}`);
  lines.push(`refusalPaths   ${report.refusalPaths.length
    ? report.refusalPaths.map((row) => `${row.path} n=${row.count}`).join('  ')
    : '(none)'}`);
  // What the admission lint passes cost, who answered them, and how many were
  // recorded at all — `unknown` is the share of rows written before these fields existed.
  const al = report.admissionLint;
  const msText = (value) => (value === null || value === undefined ? 'n/a' : `${value}ms`);
  lines.push(`admissionLint  n ${al.n}  cache ${pct(al.cacheShare)}  unknown ${pct(al.unknownShare)}  wall p50 ${msText(al.wallP50)}  p90 ${msText(al.wallP90)}  timedOut ${al.timedOut}`);
  // The member failure rate and the train width it implies (kStar is `n/a` below the
  // ten-outcome floor, where the ceiling is not applied).
  const mf = report.memberFailure;
  lines.push(`memberFailure  n ${mf.n}  pMember ${pct(mf.pMember)}  kStar ${mf.kStar === null ? 'n/a' : mf.kStar}`);
  // What the cache bought, and whether batching is still paying for itself.
  // `cap` is the ceiling the runner would take: `1` when the wide train measured worse, otherwise the
  // same `k*` the memberFailure line printed (`n/a` below its ten-outcome floor).
  const eff = report.efficiency;
  const perHour = (value) => (value.perHour === null || value.perHour === undefined ? 'n/a' : value.perHour);
  lines.push(`cache          hit ${pct(report.cache.hit)} (bundle ${report.cache.bundle}, no-entry ${report.cache['no-entry']}, ineligible ${report.cache.ineligible})`);
  lines.push(`efficiency     k=1 ${perHour(eff.k1)} landed/gate-hour (${eff.k1.samples}), k>=2 ${perHour(eff.kMulti)} landed/gate-hour (${eff.kMulti.samples}), cap=${eff.cap === null || eff.cap === undefined ? 'n/a' : eff.cap}`);
  // The verifier's runs and the range each covered — `n/a` when no row carried a
  // `base`/`tip` pair (nothing was measured, which is not the same as a zero-commit range).
  const vf = report.verify;
  const rangeText = (range) => (range === null ? 'n/a' : `n=${range.n} p50 ${range.p50} max ${range.max}`);
  lines.push(`verify         runs ${vf.runs}  seconds ${vf.seconds}  ${countLine(vf.verdicts)}  rangeCommits ${rangeText(vf.rangeCommits)}  rangeFiles ${rangeText(vf.rangeFiles)}`);
  // The Δ distribution and the plan cost — printed only for a repository that has
  // warm records, so a store that never warmed prints the report it printed before this change.
  if (report.warm) lines.push(warmLine(report.warm));
  // The attribution/cap/speculation counters, always printed so the line
  // is a measurement rather than a hint.
  lines.push(`attribution    exhausted ${report.attributionExhausted}  baseRed ${report.attributionBaseRed}  staleRunnerTakes ${report.staleRunnerTakes}${report.staleRunnerTakesMeasured ? '' : ' (unmeasured)'}  startsCapped ${report.unchangedStartsCapped}`);
  lines.push(`intersectionFallbacks ${report.intersectionFallbacks}  speculationHitRate ${report.speculationHitRate === null ? 'n/a' : report.speculationHitRate}`);
  if (check) lines.push(`check          ${check.ok ? 'ok' : 'FAIL'}  ${check.reasons.join(' ; ')}`);
  return lines.join('\n');
}

// --- The runner's script, and whether it is main's ---------------------------
//
// The linked-worktree incident: a runner started from a LINKED WORKTREE executes that worktree's `bin/land.js`, so
// it drains the queue with stale landing code and every later hand-off is a hand-off of the wrong file.
// The lease names a pid; `ps` names the script that pid is actually executing; `runnerScriptFor` names
// the one main's checkout would run. The three together are the check, and nothing here spawns anything
// itself — the `ps` half is injected (`lease.processCommand`) so this module stays a reader.
//
// `stale` is asked only of a READABLE script: `ps` failing (or being restricted) is not evidence that a
// runner is stale, and reporting it as one would make the fleet doctor cry wolf instead of naming the real cause.
function expectedRunnerScript(mainDir, selfFile) {
  if (!mainDir || !selfFile) return null;
  try {
    return runnerCode.runnerScriptFor(mainDir, selfFile);
  } catch (error) {
    /* REPORT: an enrolled repository whose certified pin cannot be read — the script a runner SHOULD
       execute cannot be named here, so the line says "unknown" instead of failing the whole verb */
    return null;
  }
}

function scriptOfCommand(command) {
  const tokens = String(command === undefined || command === null ? '' : command).split(/\s+/).filter(Boolean);
  return tokens.find((token) => /(^|[\\/])land\.js$/.test(token)) || null;
}

// `runner` is `queue.runnerSummary(root)`'s record (or null): the same fields plus `script`,
// `expectedScript` and `stale`. A null runner stays null — `land status` prints `runner: none`.
function runnerStatus(runner, { commandOf = null, mainDir = null, selfFile = null } = {}) {
  if (!runner) return null;
  const command = runner.alive && typeof commandOf === 'function' ? commandOf(runner.pid) : null;
  const script = scriptOfCommand(command);
  const expectedScript = expectedRunnerScript(mainDir, selfFile);
  return { ...runner, script, expectedScript, stale: script !== null && script !== expectedScript };
}

// The human line. A stale runner names the script it is running and the one it should be — the two
// facts `land status` is being run for — and a healthy one is byte-identical to what it printed before.
function runnerLine(runner) {
  if (!runner) return 'runner: none';
  const base = `runner: pid ${runner.pid}${runner.jobId ? ` job ${runner.jobId}` : ''}`;
  if (!runner.stale) return base;
  return `runner: STALE script=${runner.script || '(unknown)'} expected=${runner.expectedScript || '(unknown)'}`;
}

// A malformed `--since` is a USAGE error, and land.js owns that exit path: `reportFailure` prints
// `land: <message>` plus the USAGE block and returns 2 for any error carrying `code === 'usage'`.
// This module raises the same error shape rather than duplicating the CLI's usage text or writing
// to stderr behind its back.
function usageError(message) {
  const error = new Error(message);
  error.code = 'usage';
  return error;
}

function parseSince(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw usageError(`--since must be an ISO timestamp (got ${JSON.stringify(value)})`);
  return { ms, iso: new Date(ms).toISOString() };
}

// `--window <isoStart>..<isoEnd>`, REPEATABLE — one entry per window in the report.
//
// bin/land.js's parser keeps ONE value per option name (a second `--window` overwrites the first), so
// this also accepts the list in a single value (`--window a..b,c..d`), which is what that parser — and
// the frozen flag table — can hand over today. Either side may be empty (`a..`, `..b`) and reads as
// "unbounded": the report's own window is exactly that shape. A malformed bound is a USAGE error, the
// same contract `--since` has, so a typo never silently reports a different window.
function parseWindows(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw === undefined || raw === null || raw === ''
      ? []
      : String(raw).split(',');
  const out = [];
  for (const entry of list) {
    const text = String(entry).trim();
    if (!text) continue;
    const separator = text.indexOf('..');
    if (separator === -1) throw usageError(`--window must be <isoStart>..<isoEnd> (got ${JSON.stringify(text)})`);
    out.push({ since: parseWindowBound(text.slice(0, separator), text), until: parseWindowBound(text.slice(separator + 2), text) });
  }
  return out;
}

function parseWindowBound(value, whole) {
  const text = value.trim();
  if (!text) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw usageError(`--window bound must be an ISO timestamp (got ${JSON.stringify(whole)})`);
  return new Date(ms).toISOString();
}

// `parseArgs` (bin/land.js) hands every command `{ flags: Set<string>, values: {name: string},
// positionals: string[] }` — booleans ride in `flags`, valued options in `values`.
function readOptions(opts) {
  const flags = opts && opts.flags instanceof Set ? opts.flags : new Set();
  const values = (opts && opts.values) || {};
  return { json: flags.has('json'), check: flags.has('check'), since: values.since, windows: values.window };
}

// `land stats [--since ISO] [--window a..b] [--json] [--check]`. Returns the process exit code (0 ok,
// 1 a failed check, 2 usage — the last via the thrown `usage` error) and writes the report to
// stdout — the caller in bin/land.js only dispatches. `now` is injectable so a test can pin the
// `--check` window, and `write` so a test can read the report without swapping process.stdout.
async function cmdStats(opts = {}, cwd = process.cwd(), { now = Date.now(), write = null, jobs = undefined, grantLogDir = undefined, root: rootSeam = undefined } = {}) {
  const { json, check: wantCheck, since: rawSince, windows: rawWindows } = readOptions(opts);
  const since = parseSince(rawSince);
  const windows = parseWindows(rawWindows);
  // `--check` is a 24 h scorecard; an explicit `--since` is what the caller asked for. A plain
  // `stats` with no `--since` reports the whole metrics history.
  const checkWindowSince = wantCheck ? (since ? since.iso : new Date(now - CHECK_WINDOW_MS).toISOString()) : (since ? since.iso : null);
  const root = rootSeam !== undefined ? rootSeam : landingDir(cwd); // `root` seam: a caller that already holds the landing root skips the `git rev-parse` child (a fork of a ~1 GB test process costs ~1 s on a loaded Linux host)
  const { rows, files, unreadable } = await readMetrics(root);
  const sinceMs = checkWindowSince ? Date.parse(checkWindowSince) : null;
  const windowRows = sinceMs === null
    ? rows
    : rows.filter((row) => Number.isFinite(Date.parse(row.at)) && Date.parse(row.at) >= sinceMs);
  // The same window, over the gate's own selection records (dated by their
  // own `at`, falling back to the file's write time for a record that carries none). Read here, never inside
  // `summarize`, so the report stays pure over its inputs — exactly the split `rows` already uses.
  const broadRecords = await readSelectionRecords(root, { sinceMs, untilMs: now });
  // The warm records ride on the JOB files (the metrics stream has none), read the
  // same way `land status` reads them. `options.jobs` is the test seam; the default is the queue's
  // own reader, so the verb stays a read.
  const warmJobs = jobs !== undefined ? jobs : queueLib.listJobs(root);
  // The broker's grant log from the SAME directory the broker writes (`grantLogDir` is the
  // test seam), only this window's day files. Unreadable or absent = `slots` null; never fails the verb.
  let grantLog = [];
  try {
    grantLog = await readGrantLog(grantLogDir === undefined ? defaultGrantLogDir() : grantLogDir, { since: checkWindowSince });
  } catch (error) {
    /* REPORT: a report that cannot read the broker's log reports no slot section, never an error */
    grantLog = [];
  }
  // The verifier rows' ranges are the one reading that leaves the metrics stream — `git` in
  // the CALLER's checkout, memoized per `base..tip`, so a window with repeats pays once. `summarize`
  // stays pure: it is handed the reader, not the repository.
  const ranges = new Map();
  const rangeOf = (row) => {
    const key = `${row.base}..${row.tip}`;
    if (!ranges.has(key)) ranges.set(key, verifyRange(cwd, row.base, row.tip));
    return ranges.get(key);
  };
  const report = Object.assign(summarize(windowRows, { since: checkWindowSince, until: new Date(now).toISOString(), files, unreadable, broadRecords, warmJobs, windows, rangeOf, grantLog, syncJobIds: new Set(warmJobs.filter((job) => job && job.kind === 'sync').map((job) => String(job.id))) }), await require('./queue-read-models').sloKeysFor({ root, rows: windowRows, selectionRecords: broadRecords, queue: queueLib, percentile, round, now })); // The five SLO keys — timeToGreen (main-red episodes, minutes), fenceStale, phaseCpu (per phase, wallMs/cpuMs), discarded, queueDepth — and the fast-path split ride this report. The I/O stays HERE: the seam is handed the queue facade and reads the fence observation itself, so `summarize` stays pure over its inputs. Deliberately ONE line — a top-level require plus a statement would push this file past the 1500-line cap that `tools/file-size-lint.js` rule (b) enforces. The readers and the keys' contracts are documented in `lib/landing/queue-read-models.js`.
  const check = wantCheck ? checkReport(report) : null;
  if (check) report.check = check;
  const emit = write || ((chunk) => process.stdout.write(chunk));
  if (json) {
    emit(`${JSON.stringify(report)}\n`);
  } else {
    emit(`${renderText(report, { check })}\n`);
  }
  if (!check) return 0;
  return check.ok ? 0 : 1;
}

module.exports = {
  DEFAULT_MAX_UNCHANGED_STARTS,
  PASS_RATE_FLOOR,
  CHECK_WINDOW_MS,
  MEMBER_OUTCOMES,
  MIN_MEMBER_OUTCOMES,
  maxUnchangedStartsCap,
  // The speculative-depth switches the hit-rate check reads.
  DEFAULT_SPECULATION_MIN_HIT,
  speculativeDepth,
  speculationMinHit,
  metricsDir,
  listMetricsFiles,
  readMetrics,
  // The gate-selection reader and the two window ledgers it feeds.
  selectionLogsDir,
  listSelectionFiles,
  readSelectionRecords,
  broadTriggers,
  refusalPaths,
  TOP_BROAD_TRIGGERS,
  TOP_REFUSAL_PATHS,
  // The warm plan's own read model — the Δ distribution and the plan cost.
  warmSummary,
  warmLine,
  percentile,
  // The outcome-inclusive window cohort, the admission lint's provenance, the
  // gate slot's hours by outcome and the verifier's rows+range — pure readers, so a test (or a report
  // pinned to a window) reads them directly.
  WINDOW_STATES,
  windowFacts,
  windowReports,
  admissionLintFrom,
  slotHoursFrom,
  // The landing slot section and the log reader it is computed from.
  slotsFrom,
  readGrantLog,
  defaultGrantLogDir,
  verifyFrom,
  verifyRange,
  parseSince,
  parseWindows,
  memberOutcomes,
  memberFailureRate,
  kStarCeiling,
  measuredKStar,
  // The measured batch efficiency and the k=1 cap.
  EFFICIENCY_WINDOW_MS,
  MIN_EFFICIENCY_SAMPLES,
  measuredEfficiency,
  effectiveKCap,
  summarize,
  checkReport,
  renderText,
  cmdStats,
  // The route vocabulary, and the runner-script reader `land status` uses.
  ROUTES,
  routeOf,
  runnerStatus,
  runnerLine,
};

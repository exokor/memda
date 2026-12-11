#!/usr/bin/env node
'use strict';

// The read-only landing-queue census.
//
// It reproduces the queue's baseline numbers from an integrator landing dir, so the same command is the
// before/after instrument for each queue change after it lands. Three sources:
//
//   jobs/*.json        one job record per file: state, timestamps, hold/holdHistory, attribution.
//   metrics/*.jsonl    the transition log: `verify` verdict rows and the rework counters.
//   logs/runner-*.log  the runner transcript: "did not finish — landing" (unlinted trains).
//   logs/*.log         (only for `unlinted.expiredLines`) the broker's
//                      "admission expired after Ns" lines, which live in the per-train lint logs.
//
// It NEVER writes: every open is read-only, no directory is created, no path is written. A source it
// cannot read contributes an empty slice rather than throwing, and the process exits 0.
//
// The `unlinted` and `verifier` lines honour --since/--until like every other line. Each
// unlinted/verified row is dated by the stamp at the head of its line where one exists, else by the
// owning job's own timestamps (see the source-order comment on `computeUnlinted`). A row with no
// determinable time is excluded from a bounded window and reported in a separate `untimed` figure on
// that line — never silently dropped, never silently included. With no --since/--until both lines
// keep their unbounded totals and carry no `untimed` figure.
//
//   node tools/landing-census.js --landing-dir <dir> [--since ISO] [--until ISO] [--json]

const fs = require('node:fs');
const path = require('node:path');

const HOUR_MS = 3600_000;
// "idle" is the census's stall signal: a queued job parked on an open hold longer than this, with no
// retip/attention/cancel recorded after the hold began.
const IDLE_MIN_MS = 2 * HOUR_MS;
const UNTRACEABLE_MARKER = 'not found in this branch history';
// The em dash is U+2014, exactly as the runner prints it (tools/landing runner "land-first" line).
const DNF_MARKER = 'did not finish — landing';
const EXPIRED_RE = /admission expired after \d+s/;
const RUNNER_LOG_RE = /^runner-.*\.log$/;
const ANY_LOG_RE = /\.log$/;
// The train id after the runner's "train " label, up to the trailing ":" or whitespace. It is NOT
// `[0-9a-z]+`: the runner prints both `train 01abcde…:` and `train train-01abcdf…:`, and a
// character-class that stops at "-" collapses every `train-…` id onto the literal word "train".
const TRAIN_ID_RE = /(?:^|\s)train ([^\s:]+)/;
// The ISO stamp a newer runner transcript prefixes to every line (e.g.
// "1970-01-01T00:00:00.000Z land: train …"). Older transcripts write no stamp, so a row falls back
// to the owning job's own timestamps.
const LINE_STAMP_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s/;
const REASON_NONE = '(none)';

// Report rounding: three decimals is enough to compare against one-decimal baseline tables and
// keeps float dust (3600000/3600000 style) out of the JSON. The raw values are never used for a
// decision here, only printed.
function round3(n) {
  return n == null ? null : Math.round(n * 1000) / 1000;
}

function parseIso(value) {
  if (value == null) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

// Nearest-rank percentile on an ASCENDING list, index floor(p * (n - 1)). The
// caller sorts; an empty list is null (the metric is unmeasured, never 0).
function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const i = Math.min(n - 1, Math.max(0, Math.floor(p * (n - 1))));
  return sortedAsc[i];
}

function median(sortedAsc) {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const mid = n >> 1;
  return n % 2 === 1 ? sortedAsc[mid] : (sortedAsc[mid - 1] + sortedAsc[mid]) / 2;
}

function readdirSorted(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    /* HANDLE: an absent/unreadable source contributes nothing — this is a census, reported by
       default, and never a throw. */
    return [];
  }
}

function readJsonFiles(dir) {
  const out = [];
  for (const name of readdirSorted(dir)) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    let text;
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue; // HANDLE: unreadable job file — skip, never throw.
    }
    try {
      const parsed = JSON.parse(text);
      // A JSON document that is not an object (null, a number, an array) has no fields to read and is
      // skipped here rather than made every reader below null-safe (probe: the "empty slice" contract).
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
    } catch {
      continue; // HANDLE: malformed job JSON — skip; it cannot contribute a number.
    }
  }
  return out;
}

function readMetrics(landingDir) {
  const out = [];
  for (const name of readdirSorted(path.join(landingDir, 'metrics'))) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(landingDir, 'metrics', name);
    let text;
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue; // HANDLE: unreadable metrics file — skip.
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        // `null`, a bare number or an array parses fine but carries no `event`/`at`; keeping only
        // objects is what lets a torn or odd row be skipped instead of throwing at `row.event`.
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
      } catch {
        continue; // HANDLE: a torn jsonl line — skip; the rest of the file still counts.
      }
    }
  }
  return out;
}

// NOW = --until, else the newest timestamp in the data: every job timestamp, every hold bound, and
// every metric row's `at`.
function maxTimestampMs(jobs, metrics) {
  let max = -Infinity;
  const consider = (value) => {
    const ms = parseIso(value);
    if (ms != null && ms > max) max = ms;
  };
  for (const job of jobs) {
    for (const value of Object.values(job.timestamps || {})) consider(value);
    for (const hold of job.holdHistory || []) {
      consider(hold.since);
      consider(hold.released_at);
    }
    if (job.hold) consider(job.hold.since);
  }
  for (const row of metrics) consider(row.at);
  return Number.isFinite(max) ? max : null;
}

function queuedMsOf(job) {
  return parseIso(job.timestamps && job.timestamps.queued);
}

// The terminal timestamp that closes an open hold on a finished job (a hold on a
// canceled job ends at timestamps.canceled). A job missing its terminal stamp falls back to its
// cancellation record, then to null (the caller then uses NOW).
function terminalTsOf(job) {
  const t = job.timestamps || {};
  return parseIso(t.landed) ?? parseIso(t.canceled) ?? parseIso(t.failed)
    ?? parseIso(job.canceledBy && job.canceledBy.at) ?? null;
}

// Every hold instance a job carries, with its duration in hours. `holdHistory[]` entries are closed
// at `released_at`; the current `hold` is open on a queued job (ends at NOW) and closed at the
// terminal timestamp on a landed/canceled/failed job.
function holdInstancesOf(job, nowMs) {
  const instances = [];
  for (const hold of job.holdHistory || []) {
    const since = parseIso(hold.since);
    if (since == null) continue;
    const released = parseIso(hold.released_at);
    const end = released != null ? released : nowMs;
    instances.push({ hold, open: false, hours: Math.max(0, end - since) / HOUR_MS });
  }
  if (job.hold) {
    const since = parseIso(job.hold.since);
    if (since != null) {
      const open = job.state === 'queued';
      const end = open ? nowMs : (terminalTsOf(job) ?? nowMs);
      instances.push({ hold: job.hold, open, hours: Math.max(0, end - since) / HOUR_MS });
    }
  }
  return instances;
}

function whyOf(hold) {
  return (hold.escalate && hold.escalate.why) || REASON_NONE;
}

function computeLatency(jobs) {
  const totals = [];
  const queueWaits = [];
  const gates = [];
  for (const job of jobs) {
    if (job.state !== 'landed') continue;
    const t = job.timestamps || {};
    const queued = parseIso(t.queued);
    const started = parseIso(t.started);
    const gated = parseIso(t.gated);
    const landed = parseIso(t.landed);
    if (queued != null && landed != null) totals.push((landed - queued) / 1000);
    if (queued != null && started != null) queueWaits.push((started - queued) / 1000);
    if (started != null && gated != null) gates.push((gated - started) / 1000);
  }
  totals.sort((a, b) => a - b);
  queueWaits.sort((a, b) => a - b);
  gates.sort((a, b) => a - b);
  return {
    n: totals.length,
    p50: round3(percentile(totals, 0.5)),
    p90: round3(percentile(totals, 0.9)),
    p99: round3(percentile(totals, 0.99)),
    max: totals.length ? round3(totals[totals.length - 1]) : null,
    queueWait: { p50: round3(percentile(queueWaits, 0.5)), p90: round3(percentile(queueWaits, 0.9)) },
    gate: { p50: round3(percentile(gates, 0.5)), p90: round3(percentile(gates, 0.9)) },
  };
}

function computeHeld(jobs, nowMs) {
  const byReason = new Map();
  const byWhy = new Map();
  for (const job of jobs) {
    for (const instance of holdInstancesOf(job, nowMs)) {
      const reason = instance.hold.reason || REASON_NONE;
      if (!byReason.has(reason)) byReason.set(reason, { holds: 0, jobs: new Set(), hours: 0, durations: [], open: 0 });
      const rec = byReason.get(reason);
      rec.holds += 1;
      rec.jobs.add(job.id);
      rec.hours += instance.hours;
      rec.durations.push(instance.hours);
      if (instance.open) rec.open += 1;
      const why = whyOf(instance.hold);
      if (!byWhy.has(why)) byWhy.set(why, { holds: 0, jobs: new Set(), hours: 0 });
      const wrec = byWhy.get(why);
      wrec.holds += 1;
      wrec.jobs.add(job.id);
      wrec.hours += instance.hours;
    }
  }
  const reasonRows = [...byReason.entries()]
    .map(([reason, rec]) => ({
      reason,
      holds: rec.holds,
      jobs: rec.jobs.size,
      hours: round3(rec.hours),
      medianH: round3(median(rec.durations.slice().sort((a, b) => a - b))),
      open: rec.open,
    }))
    .sort((a, b) => (b.hours - a.hours) || a.reason.localeCompare(b.reason));
  const whyRows = [...byWhy.entries()]
    .map(([why, rec]) => ({ why, holds: rec.holds, jobs: rec.jobs.size, hours: round3(rec.hours) }))
    .sort((a, b) => (b.hours - a.hours) || a.why.localeCompare(b.why));
  const queued = jobs.filter((job) => job.state === 'queued');
  const held = queued.filter((job) => job.hold);
  const nowByReason = {};
  for (const job of held) {
    const reason = job.hold.reason || REASON_NONE;
    nowByReason[reason] = (nowByReason[reason] || 0) + 1;
  }
  return { now: { queued: queued.length, held: held.length, byReason: nowByReason }, byReason: reasonRows, byEscalate: whyRows };
}

function computeTerminal(jobs) {
  const terminal = { landed: 0, canceled: 0, failed: 0, queued: 0 };
  for (const job of jobs) if (terminal[job.state] != null) terminal[job.state] += 1;
  return terminal;
}

function computeRework(jobs, metrics) {
  let retips = 0;
  let retipJobs = 0;
  let canceled = 0;
  for (const job of jobs) {
    const tips = Array.isArray(job.tipHistory) ? job.tipHistory.length : 0;
    if (tips > 0) {
      retips += tips;
      retipJobs += 1;
    }
    if (job.state === 'canceled') canceled += 1;
  }
  const verifyPreempted = metrics.filter((row) => row.event === 'verify_preempted').length;
  return { retips, retipJobs, canceled, verifyPreempted };
}

// An idle job: queued, on an open hold older than 2 h, with no retip, attention raise or cancellation
// recorded AFTER the hold began (the "still nobody acted" signal).
function computeIdle(jobs, nowMs) {
  const idle = [];
  for (const job of jobs) {
    if (job.state !== 'queued' || !job.hold) continue;
    const since = parseIso(job.hold.since);
    if (since == null) continue;
    const idleMs = nowMs - since;
    if (idleMs <= IDLE_MIN_MS) continue;
    let actedLater = false;
    for (const tip of job.tipHistory || []) {
      const at = parseIso(tip.replacedAt);
      if (at != null && at > since) actedLater = true;
    }
    const attentionAt = parseIso(job.attention && job.attention.raised_at);
    if (attentionAt != null && attentionAt > since) actedLater = true;
    const canceledAt = parseIso(job.canceledBy && job.canceledBy.at);
    if (canceledAt != null && canceledAt > since) actedLater = true;
    if (actedLater) continue;
    idle.push({ jobId: job.id, reason: job.hold.reason || REASON_NONE, idleH: round3(idleMs / HOUR_MS), why: whyOf(job.hold) });
  }
  return idle.sort((a, b) => b.idleH - a.idleH);
}

// Every wake text a job carries: the job-level attribution record AND each hold's own attribution
// (the job-level `attributed.wake` is the documented one; `hold.attributed.wake` is the other, and a
// holdHistory entry carries one too — both are scanned so neither spelling is missed).
function wakeTextsOf(job) {
  const texts = [];
  if (job.attributed && typeof job.attributed.wake === 'string') texts.push(job.attributed.wake);
  for (const hold of job.holdHistory || []) {
    if (hold.attributed && typeof hold.attributed.wake === 'string') texts.push(hold.attributed.wake);
  }
  if (job.hold && job.hold.attributed && typeof job.hold.attributed.wake === 'string') texts.push(job.hold.attributed.wake);
  return texts;
}

function computeUntraceable(jobs, nowMs) {
  let uJobs = 0;
  let rows = 0;
  let hours = 0;
  for (const job of jobs) {
    let occurrences = 0;
    for (const text of wakeTextsOf(job)) {
      const matches = text.match(new RegExp(UNTRACEABLE_MARKER, 'g'));
      if (matches) occurrences += matches.length;
    }
    if (occurrences === 0) continue;
    uJobs += 1;
    rows += occurrences;
    for (const instance of holdInstancesOf(job, nowMs)) hours += instance.hours;
  }
  return { jobs: uJobs, rows, hours: round3(hours) };
}

function readLogText(landingDir, name, nameRe) {
  if (!nameRe.test(name)) return null;
  const full = path.join(landingDir, 'logs', name);
  try {
    const st = fs.statSync(full);
    if (!st.isFile()) return null;
    return fs.readFileSync(full, 'utf8');
  } catch {
    return null; // HANDLE: unreadable log — contributes nothing.
  }
}

// The ISO stamp at the head of a runner-transcript line, or null when the line carries none.
function lineStampMs(line) {
  const m = typeof line === 'string' ? LINE_STAMP_RE.exec(line) : null;
  return m ? parseIso(m[1]) : null;
}

// A job's own time for dating a row that has no line stamp: its newest timestamp — a landed/canceled/
// failed job's terminal stamp, else a still-open job's newest queued/started/gated stamp. The runner
// writes a train's evidence at or after this time, so the terminal stamp is the most exact source a
// job record offers. Null when the job carries no parseable timestamp.
function jobTimeMs(job) {
  let newest = null;
  for (const value of Object.values((job && job.timestamps) || {})) {
    const ms = parseIso(value);
    if (ms != null && (newest == null || ms > newest)) newest = ms;
  }
  return newest;
}

// The job a per-train lint log belongs to: `logs/<jobid>.log` and `logs/train-<jobid>.log` both name
// `jobs/<jobid>.json` (probe: every such log in the real landing dir has a job record). A runner log
// is not a job log, so it has none.
function jobIdFromLogName(name) {
  if (typeof name !== 'string') return null;
  const base = name.replace(/\.log$/, '');
  return base.startsWith('train-') ? base.slice('train-'.length) : base;
}

// True when `ms` falls inside `window`; the caller guarantees `window` and a non-null `ms`.
function withinWindow(ms, window) {
  if (window.sinceMs != null && ms < window.sinceMs) return false;
  if (window.untilMs != null && ms > window.untilMs) return false;
  return true;
}

// `unlinted.trains` reads runner logs (`logs/runner*.log`); `expiredLines` counts
// the broker's "admission expired after Ns" lines across ALL logs.
//
// `window` ({sinceMs, untilMs} or null) bounds both counts. A DNF row's time is the stamp
// at the head of the line where the runner wrote one, else the train/job's own timestamps (the id
// after "train ", resolving `jobs/<id>.json` or `jobs/train-<id>.json`). An expired row has no line
// stamp, so its time is the job named by its log file (`<jobid>.log` / `train-<jobid>.log`). A row
// with none of these is untimed: under a bounded window it is excluded from the counts and reported
// in `untimed`; with no window every row counts, exactly as before the window was added.
function computeUnlinted(landingDir, jobs, window) {
  const jobsById = new Map();
  for (const job of jobs) jobsById.set(job.id, job);
  const jobTime = (id) => {
    if (id == null) return null;
    const job = jobsById.get(id) || jobsById.get(id.replace(/^train-/, ''));
    return job ? jobTimeMs(job) : null;
  };
  const trainTimes = new Map();
  let expiredLines = 0;
  let untimed = 0;
  for (const name of readdirSorted(path.join(landingDir, 'logs'))) {
    if (!ANY_LOG_RE.test(name)) continue;
    const text = readLogText(landingDir, name, ANY_LOG_RE);
    if (text == null) continue;
    const isRunner = RUNNER_LOG_RE.test(name);
    // A runner log is dated per row; a per-train lint log is dated by the job it is named for.
    const fileJobId = isRunner ? null : jobIdFromLogName(name);
    for (const line of text.split('\n')) {
      const stamp = lineStampMs(line);
      if (EXPIRED_RE.test(line)) {
        const ms = stamp ?? jobTime(fileJobId);
        if (window == null) expiredLines += 1;
        else if (ms == null) untimed += 1;
        else if (withinWindow(ms, window)) expiredLines += 1;
      }
      if (isRunner && line.includes(DNF_MARKER)) {
        const m = TRAIN_ID_RE.exec(line);
        if (!m) continue;
        const time = stamp ?? jobTime(m[1]);
        // A train id may repeat across lines; the most exact source wins — a line stamp beats the
        // train job's own timestamps, and among equals the first line seen wins.
        const seen = trainTimes.get(m[1]);
        if (seen === undefined || (!seen.exact && stamp != null)) trainTimes.set(m[1], { ms: time, exact: stamp != null });
      }
    }
  }
  let trains = 0;
  for (const { ms } of trainTimes.values()) {
    if (window == null) trains += 1;
    else if (ms == null) untimed += 1;
    else if (withinWindow(ms, window)) trains += 1;
  }
  const out = { trains, expiredLines };
  if (window != null) out.untimed = untimed;
  return out;
}

// `window` ({sinceMs, untilMs} or null) bounds the verify rows by their row `at`. A verify
// row with no `at` is untimed: under a bounded window it is excluded and reported in `untimed`.
function computeVerifier(metrics, window) {
  let runs = 0;
  let pass = 0;
  let fail = 0;
  let wallSeconds = 0;
  let advances = 0;
  let untimed = 0;
  for (const row of metrics) {
    if (row.event !== 'verify') continue;
    const ms = parseIso(row.at);
    if (window != null && ms == null) { untimed += 1; continue; }
    if (window != null && !withinWindow(ms, window)) continue;
    runs += 1;
    if (row.verdict === 'PASS') pass += 1;
    else if (row.verdict === 'FAIL') fail += 1;
    if (typeof row.seconds === 'number' && Number.isFinite(row.seconds)) wallSeconds += row.seconds;
    if (row.advanced === true) advances += 1;
  }
  const out = { runs, pass, fail, wallH: round3(wallSeconds / 3600), advances };
  if (window != null) out.untimed = untimed;
  return out;
}

function buildCensus({ landingDir, since, until }) {
  const jobs = readJsonFiles(path.join(landingDir, 'jobs'));
  const metrics = readMetrics(landingDir);
  const maxSeen = maxTimestampMs(jobs, metrics);
  const sinceMs = parseIso(since);
  const givenUntilMs = parseIso(until);
  const untilMs = givenUntilMs ?? maxSeen;
  const nowMs = untilMs != null ? untilMs : Date.now();
  // The unlinted/verifier lines are bounded by exactly what the caller passed — `maxSeen`
  // (the jobs' NOW) is not a bound here, so `--since` alone leaves their upper side open. No
  // --since/--until at all → null, and both lines keep their unbounded totals with no `untimed`.
  const rowWindow = (sinceMs != null || givenUntilMs != null)
    ? { sinceMs, untilMs: givenUntilMs }
    : null;
  const windowJobs = jobs.filter((job) => {
    const queued = queuedMsOf(job);
    if (queued == null) return false;
    if (sinceMs != null && queued < sinceMs) return false;
    if (untilMs != null && queued > untilMs) return false;
    return true;
  });
  return {
    window: {
      since: sinceMs != null ? new Date(sinceMs).toISOString() : null,
      until: untilMs != null ? new Date(untilMs).toISOString() : null,
      jobs: windowJobs.length,
    },
    latency: computeLatency(windowJobs),
    held: computeHeld(windowJobs, nowMs),
    terminal: computeTerminal(windowJobs),
    rework: computeRework(windowJobs, metrics),
    idle: computeIdle(windowJobs, nowMs),
    untraceableRows: computeUntraceable(windowJobs, nowMs),
    unlinted: computeUnlinted(landingDir, jobs, rowWindow),
    verifier: computeVerifier(metrics, rowWindow),
  };
}

function renderJson(report) {
  return JSON.stringify(report);
}

function fmt(n) {
  return n == null ? 'n/a' : String(n);
}

// The `untimed` figure for a bounded window, and nothing at all when no window was given.
function untimedSuffix(section) {
  return section.untimed == null ? '' : ` untimed=${section.untimed}`;
}

function renderText(report) {
  const lines = [];
  const { window: win, latency: lat, held, terminal, rework, idle, untraceableRows: un, unlinted, verifier } = report;
  lines.push(`landing-census window: since=${win.since} until=${win.until} jobs=${win.jobs}`);
  lines.push(`latency (s): total p50=${fmt(lat.p50)} p90=${fmt(lat.p90)} p99=${fmt(lat.p99)} max=${fmt(lat.max)} (n=${lat.n})`
    + ` | queueWait p50=${fmt(lat.queueWait.p50)} p90=${fmt(lat.queueWait.p90)}`
    + ` | gate p50=${fmt(lat.gate.p50)} p90=${fmt(lat.gate.p90)}`);
  lines.push(`terminal: landed=${terminal.landed} canceled=${terminal.canceled} failed=${terminal.failed} queued=${terminal.queued}`);
  const heldNow = Object.entries(held.now.byReason).map(([r, n]) => `${r}=${n}`).join(' ') || 'none';
  lines.push(`held now: queued=${held.now.queued} held=${held.now.held} (${heldNow})`);
  for (const row of held.byReason) {
    lines.push(`  reason ${row.reason}: holds=${row.holds} jobs=${row.jobs} hours=${row.hours} medianH=${fmt(row.medianH)} open=${row.open}`);
  }
  for (const row of held.byEscalate) {
    lines.push(`  escalate ${row.why}: holds=${row.holds} jobs=${row.jobs} hours=${row.hours}`);
  }
  lines.push(`rework: retips=${rework.retips} retipJobs=${rework.retipJobs} canceled=${rework.canceled} verifyPreempted=${rework.verifyPreempted}`);
  lines.push(`idle (>2h): ${idle.length}`);
  for (const row of idle) lines.push(`  ${row.jobId} ${row.reason} idleH=${row.idleH} why=${row.why}`);
  lines.push(`untraceableRows: jobs=${un.jobs} rows=${un.rows} hours=${un.hours}`);
  lines.push(`unlinted: trains=${unlinted.trains} expiredLines=${unlinted.expiredLines}${untimedSuffix(unlinted)}`);
  lines.push(`verifier: runs=${verifier.runs} pass=${verifier.pass} fail=${verifier.fail} wallH=${verifier.wallH} advances=${verifier.advances}${untimedSuffix(verifier)}`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = { landingDir: null, since: null, until: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--landing-dir') { opts.landingDir = argv[i + 1] ? path.resolve(String(argv[i + 1])) : null; i += 1; }
    else if (arg === '--since') { opts.since = argv[i + 1] || null; i += 1; }
    else if (arg === '--until') { opts.until = argv[i + 1] || null; i += 1; }
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (!opts.landingDir) {
    process.stderr.write('landing-census: --landing-dir <dir> is required\n');
    return;
  }
  const report = buildCensus({ landingDir: opts.landingDir, since: opts.since, until: opts.until });
  process.stdout.write(`${opts.json ? renderJson(report) : renderText(report)}\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`landing-census: ${err && err.message ? err.message : String(err)}\n`);
  }
  process.exitCode = 0;
}

module.exports = {
  HOUR_MS, IDLE_MIN_MS, UNTRACEABLE_MARKER, DNF_MARKER, EXPIRED_RE, RUNNER_LOG_RE, TRAIN_ID_RE,
  LINE_STAMP_RE, percentile, median, round3, parseIso, maxTimestampMs, terminalTsOf, holdInstancesOf,
  lineStampMs, jobTimeMs, jobIdFromLogName, withinWindow,
  computeLatency, computeHeld, computeTerminal, computeRework, computeIdle, computeUntraceable,
  computeUnlinted, computeVerifier, buildCensus, renderJson, renderText, parseArgs, main,
};

'use strict';
// The landing ETA, counted in TRAINS.
//
// The formula this replaces (`position × median(last 20 gate seconds)`) is only right for a serial
// queue. Under batching it is wrong twice over: a batch writes the same `gateSeconds` once per MEMBER,
// so one 8-member train is eight samples; and a position counts JOBS while the runner takes
// `effectiveWindow` of them W at a time, so a position can quote minutes for a job that was
// two trains away.
//
//   One sample per TRAIN. A `{ event: 'batch' }` row with `verdict === 'PASS'` and a positive
//       `gateSeconds` is one train, and it claims its members; a transition row is a train only when
//       no batch/job event row has claimed its job in the newest-first scan (a `{ event: 'job' }`
//       row is the singleton `landed_base_red` FAIL promotion — not a train that passed).
//   The estimate's position is the number of TRAINS ahead, computed with the queue's own window
//       (`window.js` — the same rule that decides who runs next, never a second copy of it).
//   The running train's remaining time is `max(0, q − elapsed)`; elapsed is measured from the
//       EARLIEST `timestamps.started` among the in-flight jobs, so one train's clock, not a sum.
//   `eta = remaining + (trains still to run before this job's train) × q`, for q = p50 and
//       p90. Fewer than ETA_SAMPLES train samples → both `null` (never a guess); `trains_ahead` is
//       still reported, because "how many trains ahead" is known without any timing data at all.
//
// The arithmetic (`trainEta`) is PURE: no fs, no clock. `etaReader` is the single fs wrapper so a
// `land status` call reads the queue, the jobs, the window and the metrics once for the whole listing.

const fs = require('fs');
const path = require('path');

const queue = require('./queue');
const { isRunnableJob } = require('./queue-holds');
const { effectiveWindow, readWindow } = require('./window');

// Below this many train samples the ETA is UNKNOWN (`null`), never a guess.
const ETA_SAMPLES = 20;

function metricsFile(root, name) {
  return path.join(queue.metricsDir(root), name);
}

// The durations of the last `limit` trains that actually landed, newest first.
//
// Same file iteration (newest day first) and the same torn-line tolerance as the reader this
// replaces: a metrics file is append-only evidence, and one unparseable line never invalidates the
// rows around it. What changes is WHICH rows count — one row per train, not one per member per row.
//
// The `claimed` set persists ACROSS files on purpose: a batch row lives in the day file of the
// moment the train was decided, while a member's transition rows were appended moments earlier and
// can be the last lines of the PREVIOUS day's file. Without the carry-over, that one train would be
// counted twice (its batch row in one file, its members' transitions in the next).
function recentTrainSeconds(root, limit = ETA_SAMPLES) {
  let names;
  try {
    names = fs.readdirSync(queue.metricsDir(root));
  } catch (error) {
    /* expected: no train has ever run in this repository, so landing/metrics/ does not exist —
       "no samples", which the caller renders as `null` (never as a guess) */
    return [];
  }
  const samples = [];
  const claimed = new Set();
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort().reverse()) {
    let raw;
    try {
      raw = fs.readFileSync(metricsFile(root, name), 'utf8');
    } catch (error) {
      /* expected: a metrics file rotated away between readdir and read — skip it; older files still
         provide the samples */
      continue;
    }
    // Newest line first: a train's own rows are read in reverse write order, so the batch row (the
    // last thing `finishBatch` writes) is seen BEFORE the members' transition rows it claims.
    for (const line of raw.split('\n').filter(Boolean).reverse()) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (error) {
        /* expected: a torn final line from a process killed mid-append — one unparseable row never
           invalidates the rows around it */
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      if (entry.event === 'batch') {
        for (const id of Array.isArray(entry.members) ? entry.members : []) claimed.add(id);
        // A FAIL batch is a train that did NOT pass; it claims its members (so their own rows add
        // nothing) but is not a sample — the sample set answers "how long does a train that lands
        // take", and a fast lint FAIL would drop the p50, well below the PASS trains.
        if (entry.verdict === 'PASS' && sampleSeconds(entry.gateSeconds) !== null) {
          samples.push(entry.gateSeconds);
          if (samples.length >= limit) return samples;
        }
        continue;
      }
      if (entry.event === 'job') {
        // The singleton `landed_base_red` promotion row — a job, not a passing train.
        if (entry.jobId !== undefined && entry.jobId !== null) claimed.add(entry.jobId);
        continue;
      }
      // Any other event row (`refused`, `priority`, …) is not a state transition at all.
      if (entry.event) continue;
      const jobId = entry.jobId === undefined ? null : entry.jobId;
      if (entry.to === 'landed' && sampleSeconds(entry.gateSeconds) !== null && jobId !== null && !claimed.has(jobId)) {
        samples.push(entry.gateSeconds);
        if (samples.length >= limit) return samples;
      }
      if (jobId !== null) claimed.add(jobId);
    }
  }
  return samples;
}

// A gate duration that can be a sample: a finite number greater than zero. `null`/`undefined` (the
// `gateSeconds: null` a transition row carries when no gate ran) is not a duration.
function sampleSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// Nearest-rank quantile over a sorted copy, `null` for an empty list. Used for p90; p50 goes through
// `queue.median` so the median semantics this module replaced are unchanged (even sample counts
// average the two middle values, which nearest-rank may not).
function quantile(values, q) {
  if (!Array.isArray(values) || !values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

// Over data the caller already read. `jobs` is a Map<id, job>; `order` is
// `queue.readQueue(root).order`; `samples` is `recentTrainSeconds(root)`.
//
// Only RUNNABLE jobs are counted ahead — a job an active hold keeps out of the
// runner cannot delay anybody (the submitter has to act before it moves), so it is not a train's
// worth of wait for the jobs behind it. A job out of the order entirely (parked) was never in this
// list to begin with. A held job's OWN ETA is `null`: it is not going to run on this queue's clock.
function trainEta({ order, jobs, jobId, samples, windowSize, batchMax, nowMs, fill }) {
  const list = Array.isArray(order) ? order : [];
  if (!list.includes(jobId)) return { trains_ahead: null, eta_s: null, eta_p90_s: null };
  const jobOf = (id) => (jobs instanceof Map ? jobs.get(id) : null);
  // This job itself is HELD — it is not going to run on this queue's clock at all, so there is no
  // train count to give. (A job the caller cannot resolve is a different case and keeps counting as
  // queued, below: an unreadable record is not evidence that a train is running.)
  const self = jobOf(jobId);
  if (self && !isRunnableJob(self, nowMs)) return { trains_ahead: null, eta_s: null, eta_p90_s: null };

  // In flight = the ONE train being gated right now (every `in_progress` job is a member of it);
  // queued = everything else that can still run, in queue order. A job id the caller cannot resolve
  // counts as queued: an unreadable job record is not evidence that a train is running.
  const inFlight = [];
  const queued = [];
  for (const id of list) {
    const job = jobOf(id);
    if (job && !isRunnableJob(job, nowMs)) continue; // Held — counted in neither half
    if (job && job.state === 'in_progress') inFlight.push(id);
    else queued.push(id);
  }
  const hasTrain = inFlight.length ? 1 : 0;

  let trainsAhead;
  if (inFlight.includes(jobId)) {
    trainsAhead = 0;
  } else {
    const k = queued.indexOf(jobId);
    // The same window the runner will use for the next train (never a re-derivation of it).
    const W = effectiveWindow({ persisted: windowSize, max: batchMax, runnableCount: queued.length, fill });
    trainsAhead = hasTrain + Math.floor(k / W);
  }

  const started = inFlight
    .map((id) => Date.parse(((jobs instanceof Map ? jobs.get(id) : null) || {}).timestamps?.started))
    .filter((ms) => Number.isFinite(ms));
  const rawElapsed = started.length ? (nowMs - Math.min(...started)) / 1000 : 0;
  // A non-finite elapsed (no `started`, an unparseable clock, a non-finite `nowMs`) reads as
  // "just started" — 0, which can only OVER-estimate the remaining time, never under-estimate it.
  const elapsed = Number.isFinite(rawElapsed) ? Math.max(0, rawElapsed) : 0;

  if (!Array.isArray(samples) || samples.length < ETA_SAMPLES) {
    return { trains_ahead: trainsAhead, eta_s: null, eta_p90_s: null };
  }

  // This job's train is `trainsAhead − (running train ? 1: 0)` trains away from the runner,
  // and each of those trains costs a full `q` once the running one has finished.
  const eta = (q) => {
    const remaining = hasTrain ? Math.max(0, q - elapsed) : 0;
    const later = trainsAhead - hasTrain + 1;
    return Math.round(remaining + (inFlight.includes(jobId) ? 0 : later * q));
  };
  return { trains_ahead: trainsAhead, eta_s: eta(queue.median(samples)), eta_p90_s: eta(quantile(samples, 0.9)) };
}

// The one fs wrapper `land.js` needs. Everything it reads is read ONCE and closed over, so a
// `land status` listing computes an ETA per job without re-reading the queue, the job directory, the
// window file or the metrics for every row.
function etaReader(root, { batchMax = null, nowMs = Date.now() } = {}) {
  const order = queue.readQueue(root).order;
  const jobs = new Map(queue.listJobs(root).map((job) => [job.id, job]));
  const windowSize = readWindow(root).size;
  const samples = recentTrainSeconds(root);
  return (jobId) => trainEta({ order, jobs, jobId, samples, windowSize, batchMax, nowMs });
}

module.exports = {
  ETA_SAMPLES,
  recentTrainSeconds,
  quantile,
  trainEta,
  etaReader,
};

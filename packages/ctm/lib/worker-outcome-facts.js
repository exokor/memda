'use strict';

// The
// CTM-only outcome facts Memda's labeller cannot observe at close time.
//
// The daily refresh (packages/agent/lib/helper-rules/delegate-facts-refresh.js) asks CTM for the
// three things that move a delegate row's v3 label and its `landed` bit:
//   * the worker's touched-file set, persisted at terminal into runtime_json.touched_paths;
//   * how many of the LEAD's edits after terminal_at touched one of those paths (`redone`);
//   * the newest landing job the lead submitted after terminal_at (`landed`).
//
// READ-ONLY: this module opens nothing. It reads the worker row from the db handle the caller
// passes, and job files through lib/landing/queue.js's listJobs (already an audited sync reader).
// It never writes and never mutates the queue.
//
// `landingDir` is the landing JOBS directory — `<git-common-dir>/landing/jobs` of the worker's
// cwd by default (lib/landing/state.js's landingDir + 'jobs'), the dir whose `<id>.json` files are
// the jobs. listJobs() expects the landing ROOT, so we hand it `path.dirname(landingDir)`.

const crypto = require('node:crypto');
const path = require('node:path');
const queue = require('./landing/queue');
const { commonDir } = require('./landing/git');
const { listEditPathsAfter } = require('./session-edit-paths');

const FACTS_VERSION = 1;
// The lead's edit window is the task's own week.
const LEAD_EDIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// A landing job counts only when it was submitted within 48 h of terminal_at.
const LANDING_WINDOW_MS = 48 * 60 * 60 * 1000;
// The touched-path set is bounded at 256, exactly like worker-progress.js's changedPaths.
const MAX_TOUCHED_PATHS = 256;

function nowMsOf(now) {
  const value = typeof now === 'function' ? now() : Number(now);
  return Number.isFinite(value) ? value : Date.now();
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {}; // expected: malformed legacy runtime/launch data is "no facts", never a throw
  }
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// touched_paths is stored sorted/deduped/<=256 by worker-observability.js; re-normalize here so a
// hand-written fixture or a legacy row cannot produce a different digest for the same set.
function normalizeTouched(list) {
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || !item) continue;
    seen.add(item);
  }
  return [...seen].sort().slice(0, MAX_TOUCHED_PATHS);
}

function readTouchedPaths(runtime) {
  if (!runtime || !Array.isArray(runtime.touched_paths)) return null; // absent -> null (unmeasured)
  return normalizeTouched(runtime.touched_paths);
}

function landingJobsDir(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  try {
    return path.join(commonDir(cwd), 'landing', 'jobs');
  } catch {
    return null; // expected: a non-git cwd has no landing queue, so there is no landing fact
  }
}

function readJobs(jobsDir) {
  if (!jobsDir) return [];
  try {
    return queue.listJobs(path.dirname(jobsDir));
  } catch {
    return []; // expected: no queue / a contract-incompatible file is "no landing fact", never a throw
  }
}

// The job timestamp that must sit after terminal_at. `landed` when the job reached a terminal
// state, else its `queued` time — the two the queue always writes.
function jobTimestampMs(job) {
  const stamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  const at = Date.parse(stamps.landed || stamps.queued || '');
  return Number.isFinite(at) ? at : NaN;
}

function selectLanding(jobs, { lead, terminalAtMs }) {
  if (!lead || !Number.isFinite(terminalAtMs)) return null;
  let best = null;
  for (const job of jobs) {
    const submitted = job && job.submittedBy;
    if (!submitted || String(submitted.session || '') !== lead) continue;
    const at = jobTimestampMs(job);
    if (!Number.isFinite(at)) continue;
    if (!(at > terminalAtMs) || at - terminalAtMs > LANDING_WINDOW_MS) continue;
    if (!best || at > best.at) best = { at, job };
  }
  if (!best) return null;
  const job = best.job;
  return {
    job_id: String(job.id || ''),
    state: job.state === undefined ? null : job.state,
    verdict: job.verdict === undefined ? null : job.verdict,
    tip: job.tip === undefined ? null : job.tip,
    landed_at: job.timestamps && job.timestamps.landed ? job.timestamps.landed : null,
  };
}

/**
 * The outcome facts for one worker. Exactly the shape Memda's patchFromOutcomeFacts reads.
 * @param {{db:object, landingDir?:string|null, ctmSessionId:string, now?:number|function}} args
 * @returns {object} { ok, worker_id, terminal_at, terminal_status, generation, facts_version,
 *                     touched_paths_n, touched_paths_sha, lead_edits_after_terminal_n,
 *                     lead_edits_overlap_n, landing }
 */
function computeWorkerOutcomeFacts({ db, landingDir = null, ctmSessionId, now } = {}) {
  if (!db || typeof db.prepare !== 'function' || !ctmSessionId) return { ok: false, error: 'worker_unknown' };
  let row = null;
  try {
    row = db.prepare(
      'SELECT ctm_session_id, parent_ctm_session_id, terminal_at, terminal_status, generation, launch_json, runtime_json FROM worker_sessions WHERE ctm_session_id = ?',
    ).get(String(ctmSessionId));
  } catch {
    return { ok: false, error: 'worker_unknown' }; // expected: an unreadable row is an unknown worker
  }
  if (!row) return { ok: false, error: 'worker_unknown' };

  const at = nowMsOf(now);
  const terminalAtMs = row.terminal_at ? Date.parse(String(row.terminal_at)) : NaN;
  const base = {
    ok: true,
    worker_id: String(row.ctm_session_id || ctmSessionId),
    terminal_at: row.terminal_at ? String(row.terminal_at) : null,
    // The reconcile: Memda's delegate close is observation-triggered, so a
    // delegation the lead never polled to terminal keeps only its opening facts forever. These two
    // columns are what let the daily refresh close such a row from CTM's own record: the terminal
    // status the label rule reads, and the resume depth that separates `reworked` from `accepted`.
    // Both are read, never inferred — an empty status stays null and the row stays open.
    terminal_status: row.terminal_status ? String(row.terminal_status) : null,
    generation: Number.isInteger(row.generation) && row.generation > 0 ? row.generation : null,
    facts_version: FACTS_VERSION,
    touched_paths_n: null,
    touched_paths_sha: null,
    lead_edits_after_terminal_n: null,
    lead_edits_overlap_n: null,
    landing: null,
  };
  // No terminal yet: every count is null (the worker has no finished outcome to measure).
  if (!Number.isFinite(terminalAtMs)) return base;

  const runtime = parseJsonObject(row.runtime_json);
  const launch = parseJsonObject(row.launch_json);
  const touched = readTouchedPaths(runtime);
  base.touched_paths_n = touched ? touched.length : null;
  // An empty set is a real answer (`0`/`''`); only an ABSENT key is unmeasured (null).
  base.touched_paths_sha = touched ? (touched.length ? sha256Hex(touched.join('\n')) : '') : null;

  const lead = String(row.parent_ctm_session_id || '');
  const until = Math.min(at, terminalAtMs + LEAD_EDIT_WINDOW_MS);
  let edits = [];
  if (lead && until > terminalAtMs) {
    try {
      edits = listEditPathsAfter(db, { ctmSessionId: lead, sinceTs: terminalAtMs, untilTs: until });
    } catch {
      edits = []; // expected: a database without the table yet has no lead edits to count
    }
  }
  base.lead_edits_after_terminal_n = edits.length;
  base.lead_edits_overlap_n = touched ? edits.filter((entry) => touched.includes(entry.rel_path)).length : null;
  base.landing = selectLanding(readJobs(landingDir || landingJobsDir(launch.cwd)), { lead, terminalAtMs });
  return base;
}

module.exports = { computeWorkerOutcomeFacts, FACTS_VERSION, LEAD_EDIT_WINDOW_MS, LANDING_WINDOW_MS, MAX_TOUCHED_PATHS };

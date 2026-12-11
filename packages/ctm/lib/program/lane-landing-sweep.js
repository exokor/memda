'use strict';

// The `lane.landing` producer —
// ONE EM-addressed row per (lane, job, terminal state) the lane's session landing view shows.
//
// WHY THIS IS A MODULE OF ITS OWN. `sweepLaneLandingToEm` belongs `next to sweepLandingSettled`
// in lib/program/events/parts/03-create-event.js. That file's `createEventRouter` is already at the
// function-size ratchet's 200 own-line cap (docs/contributing/function-size.md: "Split the function
// (extract helpers) … do not raise a ceiling to fit"), so the sweep and its three helpers live here and
// the router only builds them from its own deps — the same shape as lib/program/attention-sweeps.js,
// which the router already reaches this way.
//
// The producer reads the SAME per-session landing view the sidebar chip renders (one reader, two
// surfaces), so a lane the owner sees `⇡landed` for is exactly a lane the EM is told about.

const envFlags = require('../env-flags');
// The ONE
// per-lane unlanded reading (lib/program/lane-unlanded.js) reused for the ledger's
// `unlanded_work` fact below — never a second git read.
const { laneUnlandedWork } = require('./lane-unlanded');

/**
 * Is this lane one whose unlanded work the ledger reports? The filter:
 * the lane's session is NOT live, OR its stage is `ready` (a `person/review` stage) or `ended`.
 * PURE — the caller supplies the liveness word and the stage row it already computed.
 * @param {object} lane the lane row
 * @param {{livenessState?:string, stage?:object|null}} f
 * @returns {boolean}
 */
function wantsUnlandedWork(lane, { livenessState, stage } = {}) {
  if (!lane) return false;
  const st = stage && typeof stage === 'object' ? stage : null;
  if (st && (String(st.stage || '') === 'ended' || String(st.action || '') === 'review')) return true;
  return String(livenessState || '') !== 'live';
}

/**
 * The unlanded acknowledgement a lane's END
 * recorded, or null — the TWO places it lives, both written by lib/program/followups.js#applyUnlandedAck:
 *   · discard — the ended record's own field `ended.unlanded_discard` (followups.js:258), recorded
 *     verbatim, so any non-blank string is the ack.
 *   · followup — a `program_followups` row (`source_kind:'lane_end'`, `source_ref` =
 *     `<repo>#<branch>@<tip>`, followups.js:229-243). The caller hands the program's rows in as the
 *     second argument (the tick's own `listFollowups` read); a lane_end row that carries a `source_ref`
 *     is that filer — `fileLaneEndNextStep` writes no `source_ref` (followups.js:206-218), and no other
 *     `source_kind:'lane_end'` writer exists.
 * A lane that is NOT ended has no end record and no ack. PURE — no read, no clock.
 * @param {object} lane the lane row (its parsed `ended` record)
 * @param {Array<object>} [followups] the program's `program_followups` rows (store-read field names)
 * @returns {'discard'|'followup'|null}
 */
function recordedUnlandedAck(lane, followups) {
  const ended = lane && lane.ended && typeof lane.ended === 'object' ? lane.ended : null;
  if (!ended) return null;
  if (typeof ended.unlanded_discard === 'string' && ended.unlanded_discard.trim() !== '') return 'discard';
  const ticketId = lane && lane.ticketId !== undefined && lane.ticketId !== null ? String(lane.ticketId) : '';
  if (!ticketId) return null;
  for (const row of Array.isArray(followups) ? followups : []) {
    if (!row || typeof row !== 'object') continue;
    if (String(row.sourceKind || row.source_kind || '') !== 'lane_end') continue;
    const rowTicket = row.sourceTicketId == null ? row.source_ticket_id : row.sourceTicketId;
    if (String(rowTicket == null ? '' : rowTicket) !== ticketId) continue;
    const ref = row.sourceRef == null ? row.source_ref : row.sourceRef;
    if (typeof ref === 'string' && ref.trim() !== '') return 'followup';
  }
  return null;
}

/**
 * The ledger's `unlanded_work` fact for ONE lane, or null. The
 * conditions, in order: the lane's session is not live or its stage is ready/ended; the lane has NOT
 * already settled the work at its end (`recordedUnlandedAck` — an ended lane whose end recorded a
 * `unlanded_ack` is SETTLED, never a fact, so the board shows no `needs_em` and the ledger does not
 * re-nag); `laneUnlandedWork` reports `checked && ahead > 0 && !carriedBy`. `checked:false` (no
 * worktree/branch/target, an unreadable git) is "cannot check" and never produces a row — the same rule
 * the gate keeps.
 * @param {object} lane
 * @param {{livenessState?:string, stage?:object|null, deps?:object}} [opts] `deps` is handed to
 *   `laneUnlandedWork` (its `{git, landingView}` test seam); `deps.followups` is the program's
 *   `program_followups` rows for a followup ack
 * @returns {Promise<{branch:string, tip:string, target:string, ahead:number}|null>}
 */
async function unlandedWorkFactFor(lane, { livenessState, stage, deps } = {}) {
  if (!wantsUnlandedWork(lane, { livenessState, stage })) return null;
  // An ended lane whose end recorded an ack carries no fact — its work is owned (the discard
  // recorded it as settled; the follow-up row owns a followup). Read from the END record and the
  // program's follow-up rows, never from git: the ack is a fact about the end, not about the branch.
  if (recordedUnlandedAck(lane, deps && deps.followups)) return null;
  let reading = null;
  try {
    reading = await laneUnlandedWork(lane, deps);
  } catch {
    // HANDLE: an unreadable state is "cannot check" — never a row.
    return null;
  }
  if (!reading || reading.checked !== true) return null;
  if (!(Number(reading.ahead) > 0) || reading.carriedBy) return null;
  return {
    branch: String(reading.branch || ''),
    tip: String(reading.tip || ''),
    target: String(reading.target || ''),
    ahead: Number(reading.ahead) || 0,
  };
}

// Async, time-bounded process execution for the landed-commit file list. main-thread-lint wants the
// promisified reference bound to a variable (a bare `execFile(` call site is one of its patterns), and
// lib/hermetic-agent-child-process-preload.js drops `util.promisify.custom`, so the result is
// NORMALIZED rather than destructured — `{ stdout }` would be undefined under the test runner (the
// hazard lib/program/batch-integrate.js:123-128 documents).
const execFileAsync = require('node:util').promisify(require('node:child_process').execFile);
const LANDED_FILES_TIMEOUT_MS = 5_000;
// "docs": a path under a `docs/` directory whose extension is `.html`/`.md`; every other path is
// counted as code.
const LANDED_DOC_RE = /(^|\/)docs\/.*\.(html|md)$/;

/**
 * `{docs, codeCount}` for one landed commit, or null when git cannot answer (bad rev, no repo, a
 * timeout) — null is a REPORTED absence, never a blocked row.
 *
 * `git show --first-parent --name-only --format=` lists the diff against the FIRST parent, exactly the
 * files THIS commit introduced. Verified against this repo: on a land merge it returns
 * only the two files the land brought in, whereas `diff-tree -m --first-parent` returns their
 * UNION with the other parent's side (four files) — over-reporting, so it is not used here. On a
 * single-parent commit the two forms are identical.
 */
async function landedFilesFor(repoRoot, commit) {
  if (!repoRoot || !commit) return null;
  let stdout;
  try {
    const result = await execFileAsync(
      'git',
      ['-C', String(repoRoot), 'show', '--first-parent', '--name-only', '--format=', String(commit)],
      { timeout: LANDED_FILES_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    );
    stdout = result && typeof result === 'object' ? String(result.stdout || '') : String(result || '');
  } catch {
    /* expected: a bad rev, a non-repo or a timeout means no file list, never a blocked row */
    return null;
  }
  const paths = String(stdout).split('\n').map((line) => line.trim()).filter(Boolean);
  const docs = [];
  let codeCount = 0;
  for (const file of paths) {
    if (LANDED_DOC_RE.test(file)) {
      if (docs.length < 3) docs.push(file); // Docs ≤ 3 paths
    } else {
      codeCount += 1; // code_count = the rest
    }
  }
  return { docs, codeCount };
}

/**
 * The two readers the `lane.landing` producer needs, built from the SERVER state.
 *
 * `laneLandingView` is the SAME `_workspaceTrackingRuntime.landingView(session)` the sidebar chip is
 * rendered from (one reader, two surfaces). Null-safe: no session, or a runtime with nothing to
 * say, answers null (no row), never a throw into the 2 s tick.
 */
function laneLandingReaders(S) {
  return {
    laneLandingView: (ctmSessionId) => {
      const runtime = S && S._workspaceTrackingRuntime;
      if (!runtime || typeof runtime.landingView !== 'function') return null; // expected: no runtime wired (a bare S, or a test) -> no view
      const session = S.getSession(String(ctmSessionId));
      return session ? runtime.landingView(session) : null;
    },
    landedFiles: landedFilesFor,
  };
}

/**
 * The router's own deps literal plus the two `lane.landing` readers, built from the SERVER object `S`.
 * A wrapper rather than a `...spread` beside the other deps because
 * `lib/program/events-wiring.js#startProgramEvents` sits exactly on the function-size ratchet's 200
 * own-line cap: adding a line there is not an option, and the repo's remedy is to extract helpers
 * (docs/contributing/function-size.md), not to grow a frozen function. Mutates and returns `deps`.
 */
function withLaneLandingReaders(deps, S) {
  return Object.assign(deps, laneLandingReaders(S));
}

/**
 * Build the `lane.landing` sweep over one router's own deps.
 *
 * @param {{S:object, handle:Function, enqueue:Function, emTargetFor:Function,
 *   readLandingJob:Function|null, laneLandingView?:Function|null, landedFiles?:Function|null,
 *   env:object}} deps
 * @returns {{hasLaneLandingEvent:Function, sweepLaneLandingToEm:Function}}
 */
function createLaneLandingSweep({ S, handle, enqueue, emTargetFor, readLandingJob, laneLandingView, landedFiles, env } = {}) {
  const viewOf = typeof laneLandingView === 'function' ? laneLandingView : null;
  const filesOf = typeof landedFiles === 'function' ? landedFiles : null;

  /** True when a `lane.landing` row for this (target, job_id, state) already exists — any state. */
  function hasLaneLandingEvent(target, jobId, state) {
    let rows;
    try {
      rows = handle().prepare(
        "SELECT payload_json FROM program_events WHERE target_ctm_session_id = ? AND kind = 'lane.landing'",
      ).all(String(target));
    } catch {
      /* expected: the program tables do not exist yet (a database that never ran a program) —
         nothing can have landed, so nothing is deduped away */
      return false;
    }
    return rows.some((row) => {
      try {
        const payload = JSON.parse(String(row.payload_json == null ? '' : row.payload_json));
        return !!payload
          && String(payload.job_id || '') === String(jobId)
          && String(payload.state || '') === String(state);
      } catch {
        /* expected: a hand-edited payload_json dedupes nothing rather than crashing the sweep */
        return false;
      }
    });
  }

  /**
   * The lane's newest `program_reports` row, or null. Read through the same `store-read` surface the
   * report doors write through, so a report and this reading can never disagree.
   */
  function latestLaneReport(ticketId) {
    try {
      const rows = S.latestReports(handle(), ticketId, 1);
      return Array.isArray(rows) && rows.length ? rows[0] : null;
    } catch {
      /* expected: no program_reports table yet (a database that never ran a program) — no report */
      return null;
    }
  }

  /**
   * Did the TL file a report at or after the landing job was queued? The row says
   * `; no report from the TL since it submitted` exactly when this is false. An unreadable queued
   * time (the job file was torn, or has no `timestamps`) cannot prove a report predates the submit,
   * so a report that exists counts — the note is never printed on a guess.
   */
  function reportedSinceSubmit(report, queuedAt) {
    if (!report || !report.at) return false;
    const at = Date.parse(String(report.at));
    if (!Number.isFinite(at)) return false;
    const queued = Date.parse(String(queuedAt == null ? '' : queuedAt));
    return Number.isFinite(queued) ? at >= queued : true;
  }

  /**
   * ONE `lane.landing` row to the program's active EM per (job,
   * terminal state) its lanes' landing views show. The job and its state come ONLY from
   * `viewOf(lane.ctmSessionId)` — the SAME view the sidebar chip renders — never from the lane's
 * `waiting_on` or its reports, so a TL that never filed a report still reaches its EM (no report
   * needed, no `waiting_on` needed). Level-triggered and deduped by `hasLaneLandingEvent`, exactly like
   * `sweepLandingSettled` beside the router's tick.
   * @returns {Promise<number[]>} the enqueued event ids
   */
  async function sweepLaneLandingToEm({ programId } = {}) {
    if (!envFlags.laneLandingEmEnabled(env) || !programId) return [];
    if (!viewOf) return [];
    const em = emTargetFor(programId);
    if (!em) return [];
    const enqueued = [];
    for (const lane of S.listLanes(handle(), programId)) {
      // An ENDED lane's session is not a target of anything — no view, no row. A
      // lane with no session has no view to read at all, so it is skipped for the same reason.
      if (lane.ended || !lane.ctmSessionId) continue;
      let view = null;
      try {
        view = viewOf(lane.ctmSessionId);
      } catch {
        /* expected: a reader fault leaves no view — the next tick re-reads it */
        view = null;
      }
      const jobId = view && view.jobId ? String(view.jobId) : '';
      const state = jobId ? String(view.state || '') : '';
      // `parked_conflict` is NOT terminal for this row — the lane is blocked, not landed, and the
      // EM's own conflict path owns it. Only the terminal states the chip itself calls landed/failed.
      if (!state || state === 'parked_conflict' || !S.LANDING_TERMINAL_STATES.includes(state)) continue;
      if (hasLaneLandingEvent(em.target, jobId, state)) continue;
      // The job id and state are the VIEW's; the job-file read only ENRICHES (commit, reason,
      // queued time) and never changes either — an unreadable/missing file leaves the row intact.
      let job = null;
      try {
        job = readLandingJob ? readLandingJob(jobId, lane) : null;
      } catch {
        /* expected: a torn/unreadable job file only drops the enrichment — the view stands */
        job = null;
      }
      // A landed-files failure is REPORTED by its absence (what stays null) — the row still
      // goes out, because the EM's wake must not depend on an fs read of the commit.
      let what = null;
      if (filesOf) {
        try {
          what = await filesOf(lane.repoRoot, job && job.landedCommit);
        } catch {
          /* expected: a landed-files failure never blocks the row (what stays null) */
          what = null;
        }
      }
      const report = latestLaneReport(lane.ticketId);
      const queuedAt = job && job.timestamps ? job.timestamps.queued : null;
      const id = await enqueue({
        programId,
        target: em.target,
        kind: 'lane.landing',
        payload: {
          ticket_id: lane.ticketId,
          slug: lane.slug,
          job_id: jobId,
          state,
          commit: job && job.landedCommit ? String(job.landedCommit).slice(0, 11) : null,
          reason: job && job.reason != null ? String(job.reason) : null,
          what: what ? {
            docs: (Array.isArray(what.docs) ? what.docs : []).slice(0, 3).map(String),
            code_count: Number(what.codeCount) || 0,
          } : null,
          last_report: report ? {
            state: String(report.state == null ? '' : report.state),
            at: report.at == null ? null : String(report.at),
            summary: String(report.summary == null ? '' : report.summary).slice(0, 120),
          } : null,
          reported_since_submit: reportedSinceSubmit(report, queuedAt),
          source: 'landing_view',
        },
      });
      if (id !== null) enqueued.push(id);
    }
    return enqueued;
  }

  return { hasLaneLandingEvent, sweepLaneLandingToEm };
}

module.exports = { createLaneLandingSweep, laneLandingReaders, withLaneLandingReaders, landedFilesFor, unlandedWorkFactFor, wantsUnlandedWork, recordedUnlandedAck };

'use strict';
/**
 * Table L — the two lane
 * compaction-window arms (`--arms-since YYYY-MM-DD`).
 *
 * L         The two lane compaction-window arms A (400k) and B
 *           (CTM_PROGRAM_LANE_COMPACT_WINDOW_B), compared per arm — lanes, $ per lane-day,
 *           $ per landed job, post-compaction re-read ratio, reopen count, verdict readiness.
 *           Omitted entirely without the flag, so every earlier table stays byte-identical.
 *           The A/B is judged on what RAN, not on the ticket hash — a lane whose
 *           recorded `lead-policy-applied` window differs from its hash arm's window is
 *           `contaminated` and is excluded from `verdict_ready` (its $ stays visible in
 *           `contaminated_usd`). A lane with no record at all keeps the hash assignment and is
 *           counted in `unrecorded`, so pre-split data reads exactly as it did before.
 *
 * It lives in its own file because `bin/claude-burn-census.js` is at its 1500-line file-size budget;
 * the census `require`s it and `createArmsApi` hands over the census's OWN helpers, so table
 * L keeps ONE line reader (`readLines`), ONE assistant-block reader (`assistantToolBlocks`), ONE
 * sqlite_master probe (`tableExists`), ONE rounding rule (`pyRound`/`pyRoundDigits`) and ONE numeric
 * coercion (`numberOrZero`) — nothing here re-implements them, and the definitions cannot drift
 * apart. Exactly like `bin/claude-burn-census-deferred.js` and
 * `bin/claude-burn-census-mix.js`, which the census requires the same way.
 *
 * Table L reads the program lanes from core.db's `program_lanes` and the landing jobs from
 * `<git common dir>/landing/jobs` (`--landing-dir` overrides it); both are read-only, and a
 * missing table / missing jobs directory reads as "no lanes" / "no jobs", never as an error.
 * REUSE NOTE ("find how the census already detects compactions"): a compaction is
 * `record.isCompactSummary`, the detector the census's own scanGroup already uses. The re-read metric
 * counts the **Read tool's `file_path` only**: the census's Bash classifier (`toolName`) buckets a
 * command and never extracts a path, so `cat`/`sed -n`/`head` reads are NOT counted — a deliberate,
 * documented under-count (the brief's Read-only fallback), never a silent one.
 *
 * READ-ONLY: the only DB handles it touches are the census's existing read-only usage.db / core.db,
 * the only statements it prepares are SELECTs, and it writes nothing anywhere (no file, no DB write,
 * no port).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { commonDir } = require('../lib/landing/git');

// Table L. The arm rule's own words, printed as `L.rule`; the window each arm gets.
const ARMS_RULE = 'sha256(ticket_id) last hex digit parity: even=A';
// The window each arm is SUPPOSED to have run with, so a lane's recorded window can be
// compared against it. Defaults of lib/lead-session-policy.js's CTM_PROGRAM_LANE_COMPACT_WINDOW (A)
// and CTM_PROGRAM_LANE_COMPACT_WINDOW_B (B); local on purpose, for the same reason `armForTicket` is
// (a census measures what ran; importing the spawn side would make the measurement follow the code).
const ARM_WINDOWS = Object.freeze({ A: 400000, B: 250000 });
// No verdict below this many lanes in an arm.
const ARMS_VERDICT_MIN = 20;
// The re-read window is the 20 assistant calls after a compaction.
const REREAD_CALLS = 20;
// A lane-day floor, so a lane seen in a single call is not divided by zero ("minimum 1/24").
const MIN_LANE_DAY = 1 / 24;
const MS_PER_DAY = 86400000;

/**
 * The table-L API, built once by the census with its own helpers injected (`deps`): the constants
 * the census's `renderText`/exports need and the whole table — so the census keeps only the
 * `if (options.armsSince)` call.
 * @param {{tableExists: Function, assistantToolBlocks: Function, readLines: Function,
 *   numberOrZero: Function, pyRound: Function, pyRoundDigits: Function}} deps
 */
function createArmsApi(deps) {
  const { tableExists, assistantToolBlocks, readLines, numberOrZero, pyRound, pyRoundDigits } = deps;

  // The A/B arm rule, character for character the expression the spawn side applies
  // (lib/lead-session-policy.js `laneArm`): the last hex digit of sha256(ticket_id), even = A.
  // Deliberately local rather than imported: the census has to keep reporting the same arms while
  // the spawn side is edited, and a census is a measurement of what ran, not of what ships.
  function armForTicket(ticketId) {
    const h = crypto.createHash('sha256').update(String(ticketId)).digest('hex');
    return (parseInt(h.slice(-1), 16) % 2 === 0) ? 'A' : 'B';
  }

  // The read paths of one assistant message: the Read tool's `file_path` ONLY (see the file header's
  // REUSE NOTE — the Bash classifier buckets a command, it never extracts a path).
  function readPathsOf(message) {
    const paths = [];
    for (const block of assistantToolBlocks(message)) {
      if (block.name !== 'Read') continue;
      const input = block.input && typeof block.input === 'object' ? block.input : {};
      if (typeof input.file_path === 'string' && input.file_path) paths.push(input.file_path);
    }
    return paths;
  }

  // One transcript's re-read arithmetic: for every compaction, the set of paths read in the next
  // REREAD_CALLS assistant calls, and how many of those paths were already read before it.
  // A call is counted once (assistant records are de-duplicated by `message.id`, exactly as
  // scanGroup does); a window with fewer than REREAD_CALLS calls left in the transcript closes at
  // the end of the file, and every compaction opens its own window.
  async function scanReread(file) {
    const seen = new Set(); // every path read so far: the "read before the compaction" set
    let open = null; // { pre: Set, reads: Set, ids: Set }
    const totals = { compactions: 0, reads_after: 0, reread: 0 };

    const close = () => {
      if (!open) return;
      totals.reads_after += open.reads.size;
      for (const read of open.reads) {
        if (open.pre.has(read)) totals.reread += 1;
      }
      open = null;
    };

    await readLines(file, (line) => {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        /* expected: a malformed transcript line is skipped, exactly as scanGroup skips it */
        return;
      }
      if (!record || typeof record !== 'object') return;
      if (record.isCompactSummary) {
        close();
        open = { pre: new Set(seen), reads: new Set(), ids: new Set() };
        totals.compactions += 1;
        return;
      }
      if (record.type !== 'assistant') return;
      const message = record.message && typeof record.message === 'object' ? record.message : {};
      const paths = readPathsOf(message);
      if (open) {
        const id = message.id;
        // A call is counted once; the further content lines of an already-counted call still
        // contribute their blocks, and a call past the 20th contributes nothing at all.
        if (open.ids.has(id) || open.ids.size < REREAD_CALLS) {
          open.ids.add(id);
          for (const path of paths) open.reads.add(path);
        }
      }
      for (const path of paths) seen.add(path);
    });
    close();
    return totals;
  }

  /** The program lanes created on/after `armsSince`: [{ ticketId, ctmSessionId }] (created_at is ISO). */
  function laneRowsInScope(core, armsSince) {
    if (!tableExists(core, 'program_lanes')) return [];
    const rows = [];
    for (const row of core.prepare('select ticket_id, ctm_session_id, created_at from program_lanes').iterate()) {
      const created = typeof row.created_at === 'string' ? row.created_at.slice(0, 10) : '';
      if (created < armsSince) continue;
      rows.push({
        ticketId: String(row.ticket_id),
        ctmSessionId: row.ctm_session_id === null || row.ctm_session_id === undefined ? '' : String(row.ctm_session_id),
      });
    }
    return rows;
  }

  // One JSON per job, `.json` only; a file being written (or not JSON) is skipped. Same tolerant
  // reader as bin/lead-scorecard.js / bin/delegation-outcome-census.js.
  function readLandingJobs(dir) {
    if (!dir) return [];
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      /* expected: no job has ever been submitted / no jobs dir yet — an empty queue, never an error */
      return [];
    }
    const jobs = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let job;
      try {
        job = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      } catch {
        /* expected: a job file mid-write or not JSON — skipped, never fatal */
        continue;
      }
      if (job && typeof job === 'object') jobs.push(job);
    }
    return jobs;
  }

  // `--landing-dir`, else `<git common dir>/landing/jobs` — the common dir from
  // lib/landing/git.js's `git rev-parse --path-format=absolute --git-common-dir` (one
  // implementation, and absolute: git prints a relative `.git` from the main worktree).
  // null (no jobs, never a throw) when the cwd is not a git checkout or git is absent.
  function resolveLandingDir(landingDir, cwd) {
    if (landingDir) return path.resolve(landingDir);
    try {
      return path.join(commonDir(cwd), 'landing', 'jobs');
    } catch {
      /* expected: not a git checkout (or git absent) — no landing jobs to read */
      return null;
    }
  }

  function blankArmStats() {
    return {
      lanes: 0, usd: 0, laneDays: 0, landed: 0, reopen: 0, compactions: 0, readsAfter: 0, reread: 0,
      contaminated: 0, contaminatedUsd: 0, unrecorded: 0,
    };
  }

  /**
   * One lane: is the lane's `lead-policy-applied` record consistent with its hash arm?
   *
   * No rows at all → today's hash assignment, flagged `unrecorded` (pre-split data keeps reading
   * exactly as it did). Any row whose window is not the hash arm's window → `contaminated`: the lane
   * did not run the window its ticket's arm claims, so it cannot be counted as evidence for that arm.
   * A row with `window: null` (the process carries no policy) and a row whose source is
   * 'adopted-unknown' (the policy could not be read) are BOTH "not this arm's window" — a lane that
   * cannot be shown to have run its arm window is never silently counted as if it had.
   */
  function lanePolicyVerdict(hashArm, rows) {
    if (!rows || rows.length === 0) return { arm: hashArm, contaminated: false, unrecorded: true };
    const contaminated = rows.some((row) => row.window !== ARM_WINDOWS[hashArm]);
    return { arm: hashArm, contaminated, unrecorded: false };
  }

  /**
   * Table L: the two arms of the lane compaction-window split.
   *
   * Scope is the program lanes created on/after `--arms-since`; a lane created before the split is
   * in neither arm, and neither is a job submitted by a session that is not one of the arm's lanes.
   * Every number is an aggregate over the `--since`/`--until` window (the cost) or over the lane's
   * whole transcript (the re-read metric); nothing is extrapolated.
   *
   * The arm is the one the lane RAN under. A lane whose recorded window disagrees with its
   * hash arm is contaminated and is excluded from every per-arm number below (its $ is reported in
   * `contaminated_usd`), so a mislabelled A/B cannot produce a verdict. `policyRows === null` (no
   * telemetry db) leaves today's numbers and today's hash assignment untouched.
   */
  async function tableArms(usage, core, maps, options, policyRows) {
    const arms = { A: blankArmStats(), B: blankArmStats() };
    const laneList = laneRowsInScope(core, options.armsSince);
    const armBySession = new Map(); // ctm_session_id -> 'A' | 'B' (clean lanes only)
    const contaminatedArmBySession = new Map(); // ctm_session_id -> 'A' | 'B' (their hash arm)
    const armByTicket = new Map(); // ticket_id -> 'A' | 'B' (clean lanes only)
    for (const lane of laneList) {
      const hashArm = armForTicket(lane.ticketId);
      // No telemetry db at all (policyRows === null) is not the same as a db with no row for this lane:
      // there is nothing that could have recorded anything, so nothing is `unrecorded` either.
      const verdict = policyRows === null
        ? { arm: hashArm, contaminated: false, unrecorded: false }
        : lanePolicyVerdict(hashArm, policyRows.get(lane.ctmSessionId));
      if (verdict.contaminated) {
        arms[verdict.arm].contaminated += 1;
        if (lane.ctmSessionId) contaminatedArmBySession.set(lane.ctmSessionId, verdict.arm);
        continue;
      }
      arms[verdict.arm].lanes += 1;
      if (verdict.unrecorded) arms[verdict.arm].unrecorded += 1;
      if (lane.ctmSessionId) armBySession.set(lane.ctmSessionId, verdict.arm);
      armByTicket.set(lane.ticketId, verdict.arm);
    }

    // The lanes' own calls in the window. usage_calls is keyed by the PROVIDER session id, so a lane
    // is matched by its ctm_session_id and by the agent_session_id that maps to it (maps.a2c),
    // exactly the mapping roleLookup uses for tables A/B/C.
    const spans = new Map(); // ctm_session_id -> { first, last } in epoch ms
    const stmt = usage.prepare(
      'select session_id, ts, cost_micros from usage_calls '
      + "where ts>=strftime('%s',?)*1000 and ts<strftime('%s',?)*1000",
    );
    for (const row of stmt.iterate(options.since, options.until)) {
      const sessionId = row.session_id;
      const ctm = maps.a2c.has(sessionId) ? maps.a2c.get(sessionId) : sessionId;
      const arm = armBySession.get(ctm);
      if (!arm) {
        // A contaminated lane's $ is not silently dropped: it is the `contaminated_usd` column.
        const excluded = contaminatedArmBySession.get(ctm);
        if (excluded) arms[excluded].contaminatedUsd += numberOrZero(row.cost_micros) / 1e6;
        continue;
      }
      arms[arm].usd += numberOrZero(row.cost_micros) / 1e6;
      const ts = numberOrZero(row.ts);
      const span = spans.get(ctm);
      if (!span) spans.set(ctm, { first: ts, last: ts });
      else {
        span.first = Math.min(span.first, ts);
        span.last = Math.max(span.last, ts);
      }
    }
    // A lane-day is (last call − first call) in days, with a 1/24 floor; a lane with no call at all
    // contributes no lane-day (and no dollar), which is why the ratio is null rather than infinite.
    for (const [ctm, span] of spans) {
      arms[armBySession.get(ctm)].laneDays += Math.max((span.last - span.first) / MS_PER_DAY, MIN_LANE_DAY);
    }

    // Landing jobs: `landed` only, and only when the submitter is one of the arm's lanes.
    for (const job of readLandingJobs(resolveLandingDir(options.landingDir, process.cwd()))) {
      if (String(job.state) !== 'landed') continue;
      const by = job.submittedBy && typeof job.submittedBy === 'object' ? job.submittedBy : {};
      const arm = armBySession.get(typeof by.session === 'string' ? by.session : '');
      if (!arm) continue;
      arms[arm].landed += 1;
      // A truthy postMergeCulprit is the verifier's attribution of a post-merge red to this job.
      if (job.postMergeCulprit) arms[arm].reopen += 1;
    }

    // Post-compaction re-reads, over each arm lane's own transcript.
    const transcript = new Map(); // ctm_session_id -> jsonl_path
    for (const row of core.prepare("select ctm_session_id, jsonl_path from agent_sessions where provider='claude'").iterate()) {
      if (row.ctm_session_id && row.jsonl_path) transcript.set(row.ctm_session_id, row.jsonl_path);
    }
    for (const lane of laneList) {
      const arm = armByTicket.get(lane.ticketId); // a contaminated lane has no arm here
      if (!arm) continue;
      const file = lane.ctmSessionId ? transcript.get(lane.ctmSessionId) : null;
      if (!file || !fs.existsSync(file)) continue;
      const stats = await scanReread(file);
      arms[arm].compactions += stats.compactions;
      arms[arm].readsAfter += stats.reads_after;
      arms[arm].reread += stats.reread;
    }

    const out = { arms_since: options.armsSince, rule: ARMS_RULE };
    for (const arm of ['A', 'B']) {
      const stats = arms[arm];
      out[arm] = {
        lanes: stats.lanes,
        usd_per_lane_day: stats.laneDays > 0 ? pyRoundDigits(stats.usd / stats.laneDays, 2) : null,
        usd_per_landed_job: stats.landed > 0 ? pyRoundDigits(stats.usd / stats.landed, 2) : null,
        reread_ratio: stats.compactions > 0
          ? pyRoundDigits(stats.readsAfter > 0 ? stats.reread / stats.readsAfter : 0, 3)
          : null,
        reopen_count: stats.reopen,
        // A contaminated lane is not evidence for this arm, so it cannot help earn the verdict.
        verdict_ready: stats.lanes >= ARMS_VERDICT_MIN,
        contaminated: stats.contaminated,
        contaminated_usd: pyRound(stats.contaminatedUsd),
        unrecorded: stats.unrecorded,
      };
    }
    return out;
  }

  return {
    armForTicket,
    readPathsOf,
    scanReread,
    laneRowsInScope,
    readLandingJobs,
    resolveLandingDir,
    blankArmStats,
    lanePolicyVerdict,
    tableArms,
    ARMS_RULE,
    ARM_WINDOWS,
    ARMS_VERDICT_MIN,
    REREAD_CALLS,
  };
}

module.exports = {
  createArmsApi,
  ARMS_RULE,
  ARM_WINDOWS,
  ARMS_VERDICT_MIN,
  REREAD_CALLS,
};

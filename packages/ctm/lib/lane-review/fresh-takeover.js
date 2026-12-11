'use strict';

// The FRESH TAKEOVER ACTION. When an economy-led lane's final reviewer requests changes
// twice (T4) or the lane stalls (T7), CTM starts a NEW strong-model implementation worker from a compact
// brief — the lane's LEAD KEEPS ITS OWN MODEL. A later rejection resumes the SAME takeover worker; a
// resume that is refused spends the next worker, and past the budget the ordinary correction is delivered.
//
// This module creates NO session itself: `createWorkerSession`/`resumeWorkerSession` are INJECTED
// (tools/dependency-lint.js would otherwise see lane-review -> session-create/delegate-worker -> init/01 ->
// 02-retire-worker -> lane-review/final-review, a cycle). The durable record is one `program_events` row
// of kind `lane.stage` per launch, read back by `activeTakeover`. No new table, no migration, and CTM
// never writes `modelChoiceJson` on this path — the lead's recorded model is not what changes.
//
// No model id, vendor or harness literal appears in this module: the fresh worker runs
// whatever model the ONE staffing resolver already named (the caller's `resolved`).

const fs = require('node:fs');
const pathMod = require('node:path');
const {
  FRESH_TAKEOVER_MAX_WORKERS, FRESH_TAKEOVER_REASON, FRESH_TAKEOVER_EXHAUSTED_REASON,
  NO_PROGRESS_TRIGGER, isFinalPolicy,
} = require('./constants');
const { getLane, getProgram } = require('../program/store-read');
const laneStore = require('./store');
const { buildFreshBrief } = require('../handoff/fresh-brief');
const checkpoint = require('../lane-trial/checkpoint');
const brief = require('../lane-trial/checkpoint-brief');

/** The two triggers that start a takeover. */
const FRESH_TAKEOVER_TRIGGERS = Object.freeze(['T4', NO_PROGRESS_TRIGGER]);
/** The marker key that carries the lane's declared write scope. */
const ALLOWED_WRITES_KEY = 'allowedWrites';

// concurrency: one launch per ticket, held as an in-process promise. A caller that arrives while a
// launch is already in flight awaits it and then re-reads durable state, so the second caller answers
// from the recorded `fresh_takeover` row (or the launch failure) — never from a second launch.
const launcherByTicket = new Map();

// One read shape for every lookup this module makes: the newest / a counted / an existence test of the
// `lane.stage` rows the takeover writes. Every row is matched on `reason` plus the lane identity, with
// `json_valid` guarding a malformed row and BOUND parameters throughout.
const STAGE_ROWS_SQL = `FROM program_events
   WHERE kind = 'lane.stage'
     AND json_valid(payload_json)
     AND json_extract(payload_json, '$.reason') = ?
     AND (json_extract(payload_json, '$.slug') = ? OR json_extract(payload_json, '$.ticket_id') = ?)`;
const NEWEST_STAGE_SQL = `SELECT payload_json ${STAGE_ROWS_SQL} ORDER BY id DESC LIMIT 1`;
const COUNT_STAGE_SQL = `SELECT COUNT(*) AS n ${STAGE_ROWS_SQL}`;
const EXISTS_DEDUP_SQL = `SELECT 1 ${STAGE_ROWS_SQL} AND json_extract(payload_json, '$.dedup_key') = ? LIMIT 1`;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The git runner over the injected seam (a test may stub it); a git that legitimately fails is `<ok:false>`. */
async function runGit(git, cwd, args) {
  if (typeof git !== 'function' || !cwd) return { ok: false, stdout: '' };
  try {
    const result = await git(cwd, args);
    return result && result.ok ? result : { ok: false, stdout: String((result && result.stdout) || '') };
  } catch (error) {
    // REPORT: a failed git read costs the derived field (owned paths, commit subjects), never the launch.
    console.warn(`[fresh-takeover] git ${String(args && args[0])} failed: ${(error && error.message) || error}`);
    return { ok: false, stdout: '' };
  }
}

function linesOf(text) {
  return String(text || '').split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * A minimal glob matcher for the lane marker's declared scope: `**` spans directories, `*` stays within
 * one path segment, `?` is one non-slash character. Deliberately small — the marker's scope entries are
 * plain repo-relative patterns, and the union with the diff's own file list is what the brief owns.
 */
function globToRegExp(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') { source += '.*'; i += 1; } else { source += '[^/]*'; }
    } else if (ch === '?') {
      source += '[^/]';
    } else if ('\\^$+.()|[]{}'.includes(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  return new RegExp(`^${source}$`);
}

/** The lane worktree the worker runs in — its placement workspace, else its repo root. */
function laneCwdOf(lane) {
  const ws = lane && lane.placement && lane.placement.workspace;
  if (ws && nonEmptyString(ws.path)) return String(ws.path).trim();
  return lane && nonEmptyString(lane.repoRoot) ? String(lane.repoRoot).trim() : '';
}

/** The lane's branch — its recorded worktree branch, else the integration target, else `main`. */
function laneBranchOf(lane) {
  const ws = lane && lane.placement && lane.placement.workspace;
  if (ws && nonEmptyString(ws.branch)) return String(ws.branch).trim();
  const recorded = (lane && (lane.targetBranch || (lane.placement && lane.placement.targetBranch))) || '';
  return nonEmptyString(recorded) ? String(recorded).trim() : 'main';
}

/** The lane lead's ctm session id (the takeover worker's parent), read from the lane row. */
function leadSessionIdOf(lane, deps = {}) {
  if (nonEmptyString(deps.leadSessionId)) return String(deps.leadSessionId).trim();
  return lane && nonEmptyString(lane.ctmSessionId) ? String(lane.ctmSessionId).trim() : '';
}

/** The program's EM session id, for the failure/exhaustion events — '' when the program row is unreadable. */
function emSessionOf(lane, deps) {
  try {
    const program = deps.db && lane && lane.programId ? getProgram(deps.db, lane.programId) : null;
    return program && program.emCtmSessionId ? String(program.emCtmSessionId) : '';
  } catch (error) {
    // REPORT: an unreadable program row resolves to no EM; the event's own enqueue tolerates an empty target.
    console.warn(`[fresh-takeover] program row unreadable; takeover event not enqueued: ${(error && error.message) || error}`);
    return '';
  }
}

function nowMsOf(deps) {
  const value = typeof deps.now === 'function' ? deps.now() : new Date();
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}

/** Read the newest `lane.stage` row for (reason, lane) and parse its payload, or `null` on no row/fault. */
function newestStagePayload(db, ticketId, reason) {
  if (!db || typeof db.prepare !== 'function' || !nonEmptyString(ticketId)) return null;
  try {
    const row = db.prepare(NEWEST_STAGE_SQL).get(String(reason), '', String(ticketId));
    if (!row || !row.payload_json) return null;
    return JSON.parse(row.payload_json);
  } catch (error) {
    const message = String((error && error.message) || error || '');
    if (/no such table/i.test(message)) return null; // expected: a database that never ran a program
    // REPORT: an unreadable row means "no active takeover" — the conservative reading (never a stall).
    console.warn(`[fresh-takeover] stage row read failed for ${ticketId}: ${message}`);
    return null;
  }
}

/** How many takeover launches this lane has recorded. */
function countTakeovers(db, ticketId) {
  if (!db || typeof db.prepare !== 'function' || !nonEmptyString(ticketId)) return 0;
  try {
    const row = db.prepare(COUNT_STAGE_SQL).get(String(FRESH_TAKEOVER_REASON), '', String(ticketId));
    return row ? Number(row.n) || 0 : 0;
  } catch (error) {
    const message = String((error && error.message) || error || '');
    if (/no such table/i.test(message)) return 0; // expected: no program_events yet — no launches
    // REPORT: an unreadable count must not license an unbounded launch; fail closed at the budget.
    console.warn(`[fresh-takeover] takeover count read failed for ${ticketId}: ${message}`);
    return FRESH_TAKEOVER_MAX_WORKERS;
  }
}

/** Has this exact verdict already produced a row (the dedup key)? */
function dedupKeyExists(db, ticketId, dedupKey, reason = FRESH_TAKEOVER_REASON) {
  if (!db || typeof db.prepare !== 'function' || !nonEmptyString(dedupKey) || !nonEmptyString(ticketId)) return false;
  try {
    return !!db.prepare(EXISTS_DEDUP_SQL).get(String(reason), '', String(ticketId), String(dedupKey));
  } catch (error) {
    const message = String((error && error.message) || error || '');
    if (/no such table/i.test(message)) return false; // expected: no program_events — not a duplicate
    // REPORT: a read we cannot trust must not license a second launch for the same verdict.
    console.warn(`[fresh-takeover] dedup read failed for ${ticketId}: ${message}`);
    return true;
  }
}

/**
 * The dedup key: T4 -> `t4:<newest review id>`; T7 -> `t7:<newest report id>`. Falls back to the
 * trigger's own `progress_at`/`unknown` when the identity is not carried, so a key is always produced.
 */
function dedupKeyOf(trigger, triggerObj, newestReportId) {
  const evidence = (triggerObj && triggerObj.evidence) || {};
  if (trigger === NO_PROGRESS_TRIGGER) {
    const id = nonEmptyString(newestReportId) ? String(newestReportId)
      : (nonEmptyString(evidence.progress_at) ? String(evidence.progress_at) : 'unknown');
    return `t7:${id}`;
  }
  const ids = Array.isArray(evidence.review_ids) ? evidence.review_ids : [];
  return `t4:${ids.length && nonEmptyString(ids[0]) ? String(ids[0]) : 'unknown'}`;
}

/**
 * The newest `fresh_takeover` `lane.stage` row for a lane — the takeover worker the settle resumes,
 * or `null` when no launch has been recorded. Reads SQLite, so it survives a CTM restart.
 * @returns {{worker_ctm_session_id:string, trigger:string, review_id:*, count:number, brief_path:string,
 *   model:string, route:(string|null), dedup_key:string}|null}
 */
function activeTakeover(db, ticketId) {
  const payload = newestStagePayload(db, ticketId, FRESH_TAKEOVER_REASON);
  if (!payload) return null;
  return {
    worker_ctm_session_id: payload.worker_ctm_session_id ? String(payload.worker_ctm_session_id) : '',
    trigger: payload.trigger ? String(payload.trigger) : '',
    review_id: payload.review_id === undefined ? null : payload.review_id,
    count: Number(payload.count) || 1,
    brief_path: payload.brief_path ? String(payload.brief_path) : '',
    model: payload.model ? String(payload.model) : '',
    route: payload.route === undefined ? null : payload.route,
    dedup_key: payload.dedup_key ? String(payload.dedup_key) : '',
    landing_reds: Array.isArray(payload.landing_reds) ? payload.landing_reds.map(String) : [],
  };
}

/** The newest settled review row at the lane's tip, or `null` (the branch/head/merge-base source). */
function newestReviewRow(db, ticketId) {
  try {
    const rows = laneStore.listFinalReviews(db, ticketId);
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  } catch (error) {
    // REPORT: an unreadable review list costs the derived branch/head; the marker still gates the launch.
    console.warn(`[fresh-takeover] review list unreadable for ${ticketId}: ${(error && error.message) || error}`);
    return null;
  }
}

/** The findings ledger, or [] — an unreadable ledger only costs the brief its findings, never the launch. */
function safeLedger(deps, ticketId) {
  const read = typeof deps.findingsLedger === 'function' ? deps.findingsLedger : null;
  if (!read) return [];
  try {
    return read(deps.db, ticketId) || [];
  } catch (error) {
    console.warn(`[fresh-takeover] findings ledger unreadable for ${ticketId}: ${(error && error.message) || error}`);
    return [];
  }
}

/** The lane's done criteria markdown, read the same way the final-review brief reads it. */
function doneCriteriaMdOf(deps, lane) {
  const read = typeof deps.readLaneCriteria === 'function' ? deps.readLaneCriteria : null;
  let criteria = [];
  if (read) {
    try {
      criteria = read(deps.db, lane.ticketId) || [];
    } catch (error) {
      // REPORT: an unreadable criteria column is "no criteria" — the brief still renders.
      console.warn(`[fresh-takeover] could not read the done criteria for ${lane.ticketId}: ${(error && error.message) || error}`);
      criteria = [];
    }
  }
  const lines = (Array.isArray(criteria) ? criteria : [])
    .filter((row) => row && nonEmptyString(row.id))
    .map((row) => `- ${String(row.id)} ${row.text === null || row.text === undefined ? '' : String(row.text)}`);
  if (lines.length) return lines.join('\n');
  return nonEmptyString(lane.doneCriteriaMd) ? String(lane.doneCriteriaMd) : '';
}

/**
 * The files the takeover worker owns — the union of the diff's own file list and the lane
 * marker's declared write scope. A literal scope path counts when it exists in the worktree; a glob is
 * expanded against the worktree's TRACKED files (`git ls-files`). Sorted, deduped, cwd-relative.
 */
async function ownedPathsOf({ cwd, git, mergeBase, head, allowedWrites }) {
  const owned = new Set();
  const diffBase = nonEmptyString(mergeBase) ? String(mergeBase) : (nonEmptyString(head) ? `${head}^` : '');
  if (nonEmptyString(head)) {
    const diff = await runGit(git, cwd, ['diff', '--name-only', ...(diffBase ? [diffBase] : []), String(head)]);
    for (const file of linesOf(diff.stdout)) owned.add(file);
  }
  const entries = Array.isArray(allowedWrites) ? allowedWrites.map((entry) => String(entry).trim()).filter(Boolean) : [];
  const literals = entries.filter((entry) => !/[*?]/.test(entry));
  const globs = entries.filter((entry) => /[*?]/.test(entry));
  for (const literal of literals) {
    if (owned.has(literal)) continue;
    try {
      // ASYNC on purpose (bin/main-thread-lint.js): a lane's takeover runs on CTM's one event loop.
      await fs.promises.stat(pathMod.join(cwd, literal));
      owned.add(literal);
    } catch {
      // expected: an absent or unreadable path is simply not owned — the diff list above may still carry it.
    }
  }
  if (globs.length) {
    const tracked = await runGit(git, cwd, ['ls-files']);
    const files = linesOf(tracked.stdout);
    for (const glob of globs) {
      let matcher = null;
      try {
        matcher = globToRegExp(glob);
      } catch (error) {
        // REPORT: a malformed pattern owns nothing; the literal and diff paths above are unaffected.
        console.warn(`[fresh-takeover] unusable glob in scope: ${glob} (${(error && error.message) || error})`);
      }
      if (!matcher) continue;
      for (const file of files) if (matcher.test(file)) owned.add(file);
    }
  }
  return [...owned].sort();
}

/** `git log --format=%s <mergeBase>..<head>`, oldest first (buildFreshBrief's look-out contract). */
async function commitSubjectsOf(git, cwd, mergeBase, head) {
  if (!nonEmptyString(mergeBase) || !nonEmptyString(head)) return [];
  const result = await runGit(git, cwd, ['log', '--format=%s', `${mergeBase}..${head}`]);
  if (!result.ok) return [];
  return linesOf(result.stdout).reverse();
}

/** The marker reader — the injected seam, else the production fs reader. */
async function readMarker(lane, deps) {
  const read = typeof deps.readLaneMarker === 'function'
    ? deps.readLaneMarker
    : (worktreePath) => require('../program/lane-marker').readLaneMarker(worktreePath);
  const cwd = laneCwdOf(lane);
  if (!cwd) return null;
  try {
    return await read(cwd);
  } catch (error) {
    // REPORT: an unreadable marker means "no declared scope / no policy" — the launch then refuses on policy.
    console.warn(`[fresh-takeover] could not read the lane marker for ${lane.ticketId}: ${(error && error.message) || error}`);
    return null;
  }
}

/** One `lane.stage` event through the caller's enqueue seam (the escalation's own path), router else store. */
async function emitStageEvent(lane, deps, payload) {
  try {
    if (typeof deps.enqueueStageEvent === 'function') {
      await deps.enqueueStageEvent(lane, { trigger: payload.trigger, evidence: payload.evidence }, payload);
      return;
    }
    if (deps.router && typeof deps.router.enqueue === 'function') {
      await deps.router.enqueue({ programId: lane.programId, target: emSessionOf(lane, deps), kind: 'lane.stage', payload });
      return;
    }
    if (typeof deps.mutate === 'function') {
      const at = nowMsOf(deps);
      await deps.mutate('programEventEnqueue', {
        programId: lane.programId,
        targetCtmSessionId: emSessionOf(lane, deps),
        kind: 'lane.stage',
        payloadJson: JSON.stringify(payload),
        nextRetryAtMs: at,
        createdAtMs: at,
      });
    }
  } catch (error) {
    // REPORT: the takeover itself already happened; a refused enqueue must not undo it.
    console.warn(`[fresh-takeover] lane.stage event enqueue failed: ${(error && error.message) || error}`);
  }
}

/** The identity every takeover payload carries, so a reader resolves the lane and never reads `unknown`. */
function laneIdentity(lane, ticketId) {
  return { slug: lane.slug, ticket_id: String(ticketId), lane: lane.slug };
}

/** The emission payload of the exhaustion event (one per verdict, keyed by `<dedupKey>:exhausted`). */
function exhaustedPayload(lane, ticketId, trigger, dedupKey) {
  return {
    reason: FRESH_TAKEOVER_EXHAUSTED_REASON,
    trigger,
    dedup_key: `${dedupKey}:exhausted`,
    count: FRESH_TAKEOVER_MAX_WORKERS,
    ...laneIdentity(lane, ticketId),
  };
}

/** The launch: the fresh strong-model implementation worker, from a compact brief. */
async function launchFreshTakeover(lane, ticketId, trigger, input, deps) {
  const resolved = input.resolved && typeof input.resolved === 'object' ? input.resolved : {};
  const dedupKey = dedupKeyOf(trigger, input.trigger, input.newestReportId);
  // A RELAUNCH (`replacesWorkerId`) explicitly replaces a takeover worker whose resume was refused; the
  // active-takeover guard then steps aside for exactly that worker id and no other (see (a) below).
  const replacing = nonEmptyString(input.replacesWorkerId) ? String(input.replacesWorkerId) : '';

  // (a) an ACTIVE takeover already exists -> never a second launch (the settle's continueFreshTakeover
  //     owns the resume). T7 answers this SILENTLY (no event, no console line) — a deliberate choice.
  const active = activeTakeover(deps.db, ticketId);
  if (active && (!replacing || active.worker_ctm_session_id !== replacing)) {
    return { escalated: false, reason: 'fresh_takeover_active', trigger, worker_ctm_session_id: active.worker_ctm_session_id };
  }
  // (b) the SAME verdict already launched once -> duplicate, no launch.
  // A verdict whose launch already FAILED is not retried either: the lead was given the ordinary
  // correction for it, so a second worker would race the lead's own fix.
  if (dedupKeyExists(deps.db, ticketId, dedupKey) || dedupKeyExists(deps.db, ticketId, `${dedupKey}:failed`, 'fresh_takeover_launch_failed')) {
    return { escalated: false, reason: 'fresh_takeover_duplicate', trigger, dedup_key: dedupKey };
  }
  // (c) the per-lane budget: past it, deliver the ordinary correction + ONE exhaustion event.
  const prior = countTakeovers(deps.db, ticketId);
  if (prior >= FRESH_TAKEOVER_MAX_WORKERS) {
    if (!dedupKeyExists(deps.db, ticketId, `${dedupKey}:exhausted`, FRESH_TAKEOVER_EXHAUSTED_REASON)) {
      await emitStageEvent(lane, deps, exhaustedPayload(lane, ticketId, trigger, dedupKey));
    }
    return { escalated: false, reason: FRESH_TAKEOVER_EXHAUSTED_REASON, trigger };
  }

  // (d) the lane marker is the authority on the review policy AND the declared write scope.
  const cwd = laneCwdOf(lane);
  const marker = await readMarker(lane, deps);
  if (!isFinalPolicy(marker && marker.reviewPolicy)) {
    return { escalated: false, reason: 'fresh_takeover_not_final', trigger };
  }
  if (!cwd) return { escalated: false, reason: 'fresh_takeover_no_cwd', trigger };

  // (e) the tip: branch/merge-base/head from the newest settled review row.
  const row = newestReviewRow(deps.db, ticketId);
  const head = row && nonEmptyString(row.head) ? String(row.head) : '';
  const mergeBase = row && nonEmptyString(row.mergeBase) ? String(row.mergeBase) : '';
  const branch = laneBranchOf(lane);
  const diffPath = `.ctm-checkpoint/final-${head.slice(0, 12)}.diff`;

  // (f) the brief, derived from stored data (no model call).
  const landingReds = input.terminalRedJobIds instanceof Set ? [...input.terminalRedJobIds].map(String).sort() : [];
  const ownedPaths = await ownedPathsOf({
    cwd, git: deps.git, mergeBase, head, allowedWrites: marker[ALLOWED_WRITES_KEY],
  });
  const commitSubjects = await commitSubjectsOf(deps.git, cwd, mergeBase, head);
  const contextMd = brief.renderContext({
    scopeMd: lane.scopeMd, doneCriteriaMd: doneCriteriaMdOf(deps, lane), note: input.note,
  });
  let built;
  try {
    built = buildFreshBrief({
      laneTitle: lane.title,
      contextMd,
      ownedPaths,
      state: { branch, mergeBase, head, diffPath },
      findings: safeLedger(deps, ticketId),
      commitSubjects,
      landingReds,
      trigger,
    });
  } catch (error) {
    // REPORT: a brief that cannot be built is a launch failure with no worker to show for it.
    console.warn(`[fresh-takeover] fresh brief refused for ${ticketId}: ${(error && error.message) || error}`);
    await emitStageEvent(lane, deps, {
      reason: 'fresh_takeover_launch_failed', trigger, dedup_key: `${dedupKey}:failed`, error_code: (error && error.code) || 'fresh_brief_input',
      ...laneIdentity(lane, ticketId),
    });
    return { escalated: false, reason: 'fresh_takeover_launch_failed', trigger };
  }
  const writeSideFile = typeof deps.writeSideFile === 'function' ? deps.writeSideFile : checkpoint.writeSideFile;
  let briefPath;
  try {
    briefPath = await writeSideFile(cwd, `takeover-${head.slice(0, 12)}.md`, built.text);
  } catch (error) {
    // REPORT: no brief on disk -> no worker; record the failure so it is visible, launch nothing.
    console.error(`[fresh-takeover] could not write the takeover brief for ${ticketId}: ${(error && error.message) || error}`);
    await emitStageEvent(lane, deps, {
      reason: 'fresh_takeover_launch_failed', trigger, dedup_key: `${dedupKey}:failed`, error_code: 'brief_write_failed', ...laneIdentity(lane, ticketId),
    });
    return { escalated: false, reason: 'fresh_takeover_launch_failed', trigger };
  }

  // (g) launch. A throw here answers launch_failed with ONE EM event and no active record — the
  //     settle then delivers the ordinary correction to the lead.
  const createWorkerSession = typeof deps.createWorkerSession === 'function' ? deps.createWorkerSession : null;
  if (!createWorkerSession) {
    await emitStageEvent(lane, deps, {
      reason: 'fresh_takeover_launch_failed', trigger, dedup_key: `${dedupKey}:failed`, error_code: 'create_worker_unavailable', ...laneIdentity(lane, ticketId),
    });
    return { escalated: false, reason: 'fresh_takeover_launch_failed', trigger };
  }
  let launched;
  try {
    launched = await createWorkerSession({
      briefPath,
      cwd,
      workerProfile: 'implementation',
      parentAgentSessionId: leadSessionIdOf(lane, deps),
      model: resolved.model,
      ...(nonEmptyString(resolved.route) ? { route: resolved.route } : {}),
      ...(nonEmptyString(resolved.effort) ? { effort: resolved.effort } : {}),
      title: 'fresh takeover',
      task: { class: 'implement', summary: 'fresh takeover' },
    });
  } catch (error) {
    console.error(`[fresh-takeover] createWorkerSession failed for ${ticketId}: ${(error && error.message) || error}`);
    await emitStageEvent(lane, deps, {
      reason: 'fresh_takeover_launch_failed', trigger, dedup_key: `${dedupKey}:failed`, error_code: (error && error.code) || 'launch_failed',
      ...laneIdentity(lane, ticketId),
    });
    return { escalated: false, reason: 'fresh_takeover_launch_failed', trigger };
  }
  const workerCtmSessionId = String((launched && (launched.ctm_session_id || launched.ctmSessionId)) || '');

  // (h) the ONE durable record the settle and the next boundary read back.
  const count = prior + 1;
  await emitStageEvent(lane, deps, {
    reason: FRESH_TAKEOVER_REASON,
    trigger,
    ...(row && row.id !== undefined && row.id !== null ? { review_id: row.id } : {}),
    dedup_key: dedupKey,
    worker_ctm_session_id: workerCtmSessionId,
    model: nonEmptyString(resolved.model) ? resolved.model : null,
    route: nonEmptyString(resolved.route) ? resolved.route : null,
    brief_path: briefPath,
    count,
    ...(Array.isArray(landingReds) && landingReds.length ? { landing_reds: landingReds } : {}),
    ...(input.trigger && input.trigger.evidence ? { evidence: input.trigger.evidence } : {}),
    ...laneIdentity(lane, ticketId),
  });
  return {
    escalated: true,
    mode: 'fresh_worker',
    trigger,
    evidence: input.trigger ? input.trigger.evidence : undefined,
    worker_ctm_session_id: workerCtmSessionId,
    brief_path: briefPath,
    model: nonEmptyString(resolved.model) ? resolved.model : '',
    route: nonEmptyString(resolved.route) ? resolved.route : null,
    reused: false,
    review_id: row ? row.id : null,
    dedup_key: dedupKey,
    count,
    landing_reds: landingReds,
  };
}

/**
 * Called by `escalateAtBoundary` INSTEAD of the lead-model switch when the flag is ON, the trigger
 * is T4/T7 and the lane's review policy is final/final2. Returns the escalation answer merged with
 * `landing_reds`, or a `{escalated:false, reason}` refusal. Never throws for a lane it cannot launch.
 *
 * @param {{lane:object, trigger:{trigger:string, evidence:object}, resolved:{model:string, route?:string,
 *   effort?:string}, terminalRedJobIds?:Set<string>, newestReportId?:string, note?:string}} input
 * @param {{db:object, git?:Function, now?:Function, createWorkerSession?:Function, resumeWorkerSession?:Function,
 *   readLaneMarker?:Function, readLaneCriteria?:Function, findingsLedger?:Function, writeSideFile?:Function,
 *   enqueueStageEvent?:Function, deliverToLane?:Function, router?:object, mutate?:Function}} deps
 * @returns {Promise<object>}
 */
async function startFreshTakeover(input = {}, deps = {}) {
  const lane = input.lane || null;
  const ticketId = lane && nonEmptyString(lane.ticketId) ? String(lane.ticketId) : '';
  const triggerObj = input.trigger || {};
  const trigger = nonEmptyString(triggerObj.trigger) ? String(triggerObj.trigger) : '';
  if (!ticketId || !trigger) return { escalated: false, reason: 'fresh_takeover_no_lane' };
  if (!FRESH_TAKEOVER_TRIGGERS.includes(trigger)) return { escalated: false, reason: 'fresh_takeover_not_applicable' };

  // Serialize per ticket as a QUEUE. Each caller chains onto the previous caller's run, so at most
  // one launchFreshTakeover executes per ticket at a time, and every later caller re-reads the durable
  // state (the active row, the dedup key, a recorded failure) only after the earlier one settled —
  // never a second worker for one verdict, even when the first launch failed.
  const previous = launcherByTicket.get(ticketId) || Promise.resolve();
  const run = previous
    .catch(() => { /* expected: the earlier caller reports its own failure; this caller re-reads durable state */ })
    .then(() => launchFreshTakeover(lane, ticketId, trigger, input, deps));
  launcherByTicket.set(ticketId, run);
  try {
    return await run;
  } finally {
    if (launcherByTicket.get(ticketId) === run) launcherByTicket.delete(ticketId);
  }
}

/**
 * Called from `settleFinalReview` when the verdict is `request_changes` and NO new escalation
 * fired. If an active takeover worker exists, it is RESUMED with the correction text and the lead gets
 * `renderTakeoverResumed` — INSTEAD of the ordinary correction. A refused resume spends the next worker
 * (a fresh launch from a new brief) while the budget allows; past it, the exhaustion event is recorded
 * and `null` is returned so the caller falls through to today's correction delivery.
 *
 * @param {object} row the settled review row (`ticketId`, `id`, `head`, `mergeBase`, `reviewerSlot`)
 * @param {{verdict:string, findings:Array<object>}} parsed the parsed verdict
 * @param {object} deps the settle deps + `{lane?, leadSessionId?, resolved?, createWorkerSession?,
 *   resumeWorkerSession?, deliverToLane?, correctionText?, ...startFreshTakeover deps}`
 * @returns {Promise<null|{continued:true, mode:'resumed'|'relaunched', worker_ctm_session_id:string}>}
 *   `mode:'resumed'` means the SAME worker got the findings (`renderTakeoverResumed` went out);
 *   `mode:'relaunched'` means a NEW worker was launched (`renderFreshTakeoverHandoff` went out).
 */
async function continueFreshTakeover(row, parsed, deps = {}) {
  const ticketId = row && nonEmptyString(row.ticketId) ? String(row.ticketId) : '';
  if (!ticketId || !deps.db) return null;
  const active = activeTakeover(deps.db, ticketId);
  if (!active || !nonEmptyString(active.worker_ctm_session_id)) return null;

  const lane = deps.lane || getLane(deps.db, ticketId);
  if (!lane) return null;
  const findings = parsed && Array.isArray(parsed.findings) ? parsed.findings : [];
  const correction = typeof deps.correctionText === 'function'
    ? deps.correctionText(row, findings)
    : `Final review ${row.id} requests changes on head ${row.head}; fix the blocking findings and commit.`;
  const resume = typeof deps.resumeWorkerSession === 'function' ? deps.resumeWorkerSession : null;

  if (resume) {
    let resumed;
    try {
      resumed = await resume(active.worker_ctm_session_id, {
        message: correction,
        clientMessageId: `takeover-fix:${row.id}`,
        workerProfile: 'implementation',
        parentAgentSessionId: leadSessionIdOf(lane, deps),
      });
    } catch (error) {
      // REPORT: a THROWN resume is the same answer as a refused one — fall through to the next worker.
      resumed = { accepted: false, code: (error && error.code) || 'resume_failed' };
    }
    if (resumed && resumed.accepted === true) {
      await deliverTakeoverResumed(deps, lane, row, active, triggerOf(active));
      return { continued: true, mode: 'resumed', worker_ctm_session_id: active.worker_ctm_session_id };
    }
    console.warn(`[fresh-takeover] resume refused for ${ticketId} (${(resumed && resumed.code) || 'resume_failed'}); considering a new worker.`);
  }

  // The resume was refused (or no resume seam): spend the next worker while the budget allows.
  const count = countTakeovers(deps.db, ticketId);
  if (count < FRESH_TAKEOVER_MAX_WORKERS) {
    const resolved = await resolveForRelaunch(lane, deps);
    if (resolved) {
      const fresh = await startFreshTakeover(
        {
          lane,
          // A NEW verdict identity: the review being settled is the newest, so its own id is the key.
          trigger: { trigger: triggerOf(active), evidence: { review_ids: [String(row.id)] } },
          resolved,
          note: deps.note,
          replacesWorkerId: active.worker_ctm_session_id,
        },
        deps,
      );
      if (fresh.escalated === true) {
        await deliverHandoff(deps, lane, row, fresh);
        return { continued: true, mode: 'relaunched', worker_ctm_session_id: fresh.worker_ctm_session_id };
      }
    }
    // Could not relaunch (no resolvable staffing / the action refused): fall through to today's correction.
    return null;
  }
  // Exhausted: ONE event, then the caller delivers today's ordinary correction.
  const dedupKey = active.dedup_key ? `${active.dedup_key}:exhausted` : `t4:exhausted`;
  if (!dedupKeyExists(deps.db, ticketId, dedupKey, FRESH_TAKEOVER_EXHAUSTED_REASON)) {
    await emitStageEvent(lane, deps, exhaustedPayload(lane, ticketId, triggerOf(active), active.dedup_key || 't4:unknown'));
  }
  return null;
}

/** The staffing the relaunch runs on: the caller's `resolved`, else the ONE TL-default resolver. */
async function resolveForRelaunch(lane, deps) {
  if (deps.resolved && typeof deps.resolved === 'object') return deps.resolved;
  if (typeof deps.resolveStaffing !== 'function') return null;
  try {
    return await deps.resolveStaffing('tl', lane.harness, deps.staffingDeps || {});
  } catch (error) {
    // REPORT: an unset TL default is the owner's question — no relaunch, and today's refusal path runs.
    console.warn(`[fresh-takeover] TL staffing default unavailable for the relaunch of ${lane.ticketId}: ${(error && error.message) || error}`);
    return null;
  }
}

/** The trigger a takeover row names, defaulting to T4 (the row always carries one). */
function triggerOf(active) {
  return nonEmptyString(active && active.trigger) ? String(active.trigger) : 'T4';
}

/** Deliver `renderTakeoverResumed` to the lead through the injected `deliverToLane`. */
async function deliverTakeoverResumed(deps, lane, row, active, trigger) {
  if (typeof deps.deliverToLane !== 'function') return;
  const text = renderTakeoverResumed({
    trigger,
    model: active.model,
    workerId: active.worker_ctm_session_id,
    branch: laneBranchOf(lane),
    head: String(row.head || ''),
    round: Number(row.round) || null,
    landingReds: Array.isArray(active.landing_reds) ? active.landing_reds : [],
  });
  try {
    await deps.deliverToLane({ ticketId: row.ticketId, kind: 'correction', text });
  } catch (error) {
    // REPORT: the resume happened and the worker is fixing; a failed message only costs the lead the note.
    console.warn(`[fresh-takeover] takeover-resumed delivery failed for ${row.ticketId}: ${(error && error.message) || error}`);
  }
}

/** Deliver `renderFreshTakeoverHandoff` for a freshly launched takeover worker. */
async function deliverHandoff(deps, lane, row, escalation) {
  if (typeof deps.deliverToLane !== 'function') return;
  const text = renderFreshTakeoverHandoff({
    trigger: escalation.trigger,
    evidence: escalation.evidence,
    model: escalation.model,
    workerId: escalation.worker_ctm_session_id,
    briefPath: escalation.brief_path,
    branch: laneBranchOf(lane),
    head: row && row.head !== undefined && row.head !== null ? String(row.head) : '',
    landingReds: Array.isArray(escalation.landing_reds) ? escalation.landing_reds : [],
  });
  try {
    await deps.deliverToLane({ ticketId: row.ticketId, kind: 'correction', text });
  } catch (error) {
    // REPORT: the worker is launched; a failed message only costs the lead the note (retried by the door).
    console.warn(`[fresh-takeover] takeover handoff delivery failed for ${row.ticketId}: ${(error && error.message) || error}`);
  }
}

/** The trigger's evidence, rendered compactly — never multi-line, never an object dump. */
function renderEvidence(evidence) {
  if (evidence === null || evidence === undefined) return 'no evidence';
  if (typeof evidence === 'string') return evidence;
  try {
    return JSON.stringify(evidence);
  } catch {
    // expected: a cyclic/odd evidence object must not take the message down; name it as unrenderable.
    return 'unrenderable evidence';
  }
}

/**
 * PURE: the lead's message when a takeover worker is launched (kind `correction`). Line for line
 * the text; every field is interpolated, nothing is read.
 *
 * @param {{trigger?:string, evidence?:object, model?:string, workerId?:string, briefPath?:string,
 *   branch?:string, head?:string, landingReds?:Array<string>}} input
 * @returns {string}
 */
function renderFreshTakeoverHandoff(input = {}) {
  const trigger = nonEmptyString(input.trigger) ? String(input.trigger) : 'T4';
  const model = nonEmptyString(input.model) ? String(input.model) : '(the TL default)';
  const workerId = nonEmptyString(input.workerId) ? String(input.workerId) : '(unknown)';
  const branch = nonEmptyString(input.branch) ? String(input.branch) : '(unknown)';
  const head = String(input.head || '');
  const briefPath = nonEmptyString(input.briefPath) ? String(input.briefPath) : '(unknown)';
  const reds = Array.isArray(input.landingReds) ? input.landingReds.map(String) : [];
  return [
    `[CTM takeover] Trigger ${trigger} (${renderEvidence(input.evidence)}). CTM started a fresh ${model} worker ${workerId} on branch ${branch} at ${head} from a compact brief: ${briefPath}. Your own model is unchanged.`,
    'Until it reports: do not edit this lane\'s files and do not resume your earlier workers for these findings.',
    `When it reports: read its report, check \`git status\` / \`git diff\`, commit its changes on ${branch} (fix forward, never reset), then call memda_checkpoint_review {kind:"final"}; the same reviewer re-reviews.`,
    'If that review requests changes, CTM resumes the same takeover worker with the findings; commit again when it reports.',
    'If it reports a file it needs but does not own, resume it with memda_resume_worker and owned_paths naming that file.',
    `Landing reds on this lane: ${reds.length ? reds.join(', ') : 'none'}`,
  ].join('\n');
}

/**
 * PURE: the lead's message when CTM resumes the SAME takeover worker for another round (kind
 * `correction`). The handoff text is fixed; this sibling keeps the same voice and the same
 * "your own model is unchanged" guarantee.
 *
 * @param {{trigger?:string, model?:string, workerId?:string, branch?:string, head?:string, round?:(number|null),
 *   landingReds?:Array<string>}} input
 * @returns {string}
 */
function renderTakeoverResumed(input = {}) {
  const trigger = nonEmptyString(input.trigger) ? String(input.trigger) : 'T4';
  const model = nonEmptyString(input.model) ? String(input.model) : '(the TL default)';
  const workerId = nonEmptyString(input.workerId) ? String(input.workerId) : '(unknown)';
  const branch = nonEmptyString(input.branch) ? String(input.branch) : '(unknown)';
  const head = String(input.head || '');
  const round = Number.isFinite(Number(input.round)) ? Number(input.round) : null;
  const reds = Array.isArray(input.landingReds) ? input.landingReds.map(String) : [];
  return [
    `[CTM takeover] The same fresh ${model} worker ${workerId} is fixing the${round === null ? '' : ` round-${round}`} findings on branch ${branch} at ${head}. Trigger ${trigger}. Your own model is unchanged.`,
    'Until it reports: do not edit this lane\'s files and do not resume your earlier workers for these findings.',
    `When it reports: read its report, check \`git status\` / \`git diff\`, commit its changes on ${branch} (fix forward, never reset), then call memda_checkpoint_review {kind:"final"}; the same reviewer re-reviews.`,
    'If it reports a file it needs but does not own, resume it with memda_resume_worker and owned_paths naming that file.',
    `Landing reds on this lane: ${reds.length ? reds.join(', ') : 'none'}`,
  ].join('\n');
}

module.exports = {
  startFreshTakeover,
  continueFreshTakeover,
  activeTakeover,
  renderFreshTakeoverHandoff,
  renderTakeoverResumed,
  FRESH_TAKEOVER_TRIGGERS,
};

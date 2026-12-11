'use strict';

// A Driver whose LANES are SCRIPTED — used by the dry run and by
// the runner's unit tests. It runs no model, opens no network and spawns no process except `git` (to
// apply a patch, commit and read HEAD). Everything it knows comes from its `script`, so a test can make
// a lane ready instantly, silent forever, or ready-after-a-fix with no clock and no network.
//
// The surface is exactly `createLaneDriver`'s (dev-driver.js): the runner is the EM of a fake PROGRAM,
// and each arm is a fake LANE. A lane's lead action sequence is `script[arm]`: the FIRST action runs at
// `createLane`, and each review-driven FIX round runs the NEXT one — so a fix round is just the next
// scripted action. The final-review script is `script.review` (a verdict name, or an array of them
// consumed one per round; the LAST repeats). `script.takeoverAfterRound` (1-based) flips the lane's
// `modelChoice.source` to `'escalation'` after that round's request_changes and applies a second patch
// as the "takeover" commit.
//
// Action kinds:
//   { kind:'apply-patch', patchPath, message? }  git apply <patch> + commit as fair-compare + ready
//   { kind:'noop-ready' }                        report ready with no change (head stays put)
//   { kind:'silent' }                            never reports ready (drives the scripted-EM path)

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const FAKE_VERSION = 'fake-claude-0.0.0';
const FAKE_AUTHOR_NAME = 'fair-compare';
const FAKE_AUTHOR_EMAIL = 'fair-compare@invalid';
const DEFAULT_COST_USD = 0.1;
/** The runner's observation cap default; mirrors runner.js DEFAULTS.maxObservedRounds. */
const DEFAULT_MAX_ROUNDS = 6;
/**
 * fix-up 17 (B): the door's lane-end vocabulary (`lib/program/program-ops.js#LANE_END_OUTCOMES`), so a
 * lane end the fake accepts is one the real door accepts.
 */
const LANE_END_OUTCOMES = Object.freeze(['completed', 'dropped', 'stopped', 'adopted_closed']);

/* ------------------------------------------------------------------ *
 * The door's review-level view, mirrored
 * ------------------------------------------------------------------ */

// The real door calls a lane ECONOMY-LED when its tier is `economy` OR its LEAD MODEL
// is the stored delegate DEFAULT rung standing at create time (`onDelegateModel`,
// lib/program/lane-review-level.js:140-149). An economy-led lane MUST declare a `work_type`, and its
// declared `review_policy` may not sit BELOW the level's floor without an `override_reason`
// (lib/program/lane-create-args.js:227-248). fix-up 18 (A)'s launch window writes the arm's own worker
// rung right before the create, so OO — whose lead is the TL staffing default — IS the delegate default
// at that instant; a fake that only checked `model_tier` would accept a create the real door refuses 400,
// which is exactly how a replay run's h3 lanes can die. These four constants + two helpers mirror the rule so
// the harness cannot pass such a create.
const BASE_LEVEL = Object.freeze({
  facts: 'L0', design_doc: 'L0', docs: 'L0', ops: 'L0', transform: 'L0',
  burndown: 'L1', test_fix: 'L1', bugfix: 'L1', feature: 'L1', owner_text: 'L1', tooling: 'L2',
});
const LEVEL_POLICY = Object.freeze({ L0: 'none', L1: 'final', L2: 'final2', L3: 'none' });
/** The ordered policies: a caller may only NAME one at or above the level's own (`checkpoint` is outside). */
const POLICY_ORDER = Object.freeze(['none', 'final', 'final2']);
/** The rule's own forced-tooling globs — the same triple `runner.js#TOOLING_SRC_GLOBS` carries. */
const TOOLING_GLOBS = Object.freeze([
  /^bin\/[^/]*-lint\.js$/,
  /^bin\/(?:[^/]+\/)*generate-[^/]+\.js$/,
  /^tools\/docs-index\.js$/,
]);

/** The level `work_type` + `scope_paths` give: the base, raised to at least L2 by a tooling glob. */
function levelOfWork({ workType, scopePaths } = {}) {
  const base = BASE_LEVEL[String(workType || '')] || '';
  if (!base) return '';
  const paths = (Array.isArray(scopePaths) ? scopePaths : []).map((p) => String(p).replace(/\\/g, '/'));
  return paths.some((p) => TOOLING_GLOBS.some((re) => re.test(p))) ? 'L2' : base;
}

/**
 * The door's refusal for one create, or null. Every refusal is the shape the door's own
 * `fieldRefusal` produces (`invalid_request` / 400 / the field name), so a caller cannot tell it apart
 * from the real door's.
 * @returns {Error|null}
 */
function laneReviewRefusal({ modelTier, leadModel, rungModel, workType, scopePaths, reviewPolicy, overrideReason } = {}) {
  const economyLed = String(modelTier || '') === 'economy'
    || (leadModel != null && rungModel != null && leadModel === rungModel);
  if (!economyLed) return null;
  const level = levelOfWork({ workType, scopePaths });
  if (!level) {
    const err = new Error('work_type is required on an economy-led lane (the tier or staffing-default delegate lead).');
    err.code = 'invalid_request';
    err.status = 400;
    err.field = 'work_type';
    return err;
  }
  const name = String(reviewPolicy || '');
  const floor = LEVEL_POLICY[level] || 'final';
  if (name && name !== 'checkpoint' && POLICY_ORDER.indexOf(name) < POLICY_ORDER.indexOf(floor)
    && !String(overrideReason || '').trim()) {
    const err = new Error(`review_policy '${name}' is below this lane's '${floor}': pass override_reason to say why this lane skips the review the policy would give it.`);
    err.code = 'invalid_request';
    err.status = 400;
    err.field = 'review_policy';
    return err;
  }
  return null;
}

/** Default git seam in the harness convention: `git(args, {cwd})`, argv never a shell. */
function defaultGit(args, { cwd } = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** Pick the action for `arm` at index `idx` (an array is consumed positionally, the last repeats). */
function actionFor(script, arm, idx) {
  const entry = script[arm];
  if (Array.isArray(entry)) return entry[Math.min(idx, entry.length - 1)] || { kind: 'noop-ready' };
  if (entry && typeof entry === 'object') return entry;
  return { kind: 'noop-ready' };
}

/** The verdict for review round `round` (1-based): positional, the last repeats, else approve. */
function verdictForRound(script, round) {
  const s = script.review;
  if (Array.isArray(s)) return s[Math.min(round - 1, s.length - 1)] || 'approve';
  return s || 'approve';
}

/**
 * @param {{script?:object, git?:Function, clock?:Function, cost?:number|Function, onCall?:Function}} opts
 * @returns {object} a LANE Driver (interfaces.md §WP-2a/WP-4) plus a `calls` log for assertions.
 */
function createFakeDriver(opts = {}) {
  const script = opts.script || {};
  const git = opts.git || defaultGit;
  const clock = opts.clock || (() => Date.now());
  const onCall = opts.onCall || null;
  const calls = [];
  const lanes = new Map(); // ticketId -> lane
  let seq = 1;

  const log = (op, args) => {
    const entry = { op, args, at: clock() };
    calls.push(entry);
    if (onCall) onCall(entry);
    return entry;
  };

  const head = (cwd) => String(git(['rev-parse', 'HEAD'], { cwd })).trim();
  const branchOf = (cwd) => String(git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).trim();

  /** Append a `ready` report, recording the lane's H1 instant (the first ready) for cost windows. */
  const pushReady = (lane) => {
    const at = clock();
    lane.reports.push({ state: 'ready', at, head: head(lane.repoRoot) });
    if (lane.h1At === null) lane.h1At = at;
  };

  /** Run the lane's NEXT scripted action; a ready report lands in the lane's reports list. */
  const runLeadAction = (lane) => {
    const act = actionFor(script, lane.arm, lane.actionIdx);
    lane.actionIdx += 1;
    log('lead-action', { ticketId: lane.ticketId, arm: lane.arm, kind: act.kind });
    if (act.kind === 'apply-patch') {
      git(['apply', '--whitespace=nowarn', act.patchPath], { cwd: lane.repoRoot });
      git(['add', '-A'], { cwd: lane.repoRoot });
      git([
        '-c', `user.name=${FAKE_AUTHOR_NAME}`, '-c', `user.email=${FAKE_AUTHOR_EMAIL}`,
        'commit', '-m', act.message || `arm change ${lane.arm}`, '--no-gpg-sign',
      ], { cwd: lane.repoRoot });
      pushReady(lane);
    } else if (act.kind === 'noop-ready') {
      pushReady(lane);
    }
    // 'silent' records nothing.
  };

  /** One deterministic step of a `review_policy:'final'` lane, so a poll walks the script. */
  const advance = (lane) => {
    if (lane.ended || lane.reviewPolicy !== 'final') return;
    const open = [...lane.finalReviews].reverse().find((r) => r.state === 'requested');
    if (open) {
      const verdict = verdictForRound(script, open.round);
      open.state = 'done';
      open.verdict = verdict;
      open.settledAt = clock();
      if (verdict === 'request_changes') {
        if (Number(script.takeoverAfterRound) === open.round) {
          open.escalatedTrigger = 'consecutive_request_changes';
          lane.modelChoice = { source: 'escalation', tier: lane.modelTier };
          lane.takeoverAt = clock();
          // A real takeover RELAUNCHES the lead under a NEW CTM session id (the strong model). The
          // script opts in so a test can prove the post_takeover segment claims the new lead root.
          if (script.relaunchLeadOnTakeover && !lane.relaunched) {
            lane.relaunched = true;
            const newLead = `fake-lead-${seq}`;
            seq += 1;
            lane.leadSessionId = newLead;
            lane.leadSessionIds.push(newLead);
            lane.leadModelById[newLead] = lane.reviewerModel;
          }
          runLeadAction(lane); // the takeover commit
        } else {
          runLeadAction(lane); // the fix round
        }
      }
      return;
    }
    const rounds = lane.finalReviews.length;
    const lastReview = rounds ? lane.finalReviews[rounds - 1] : null;
    const newestReport = lane.reports.length ? lane.reports[lane.reports.length - 1] : null;
    const settled = !lastReview || lastReview.state === 'done';
    if (newestReport && newestReport.state === 'ready' && settled && rounds < (lane.maxRounds || DEFAULT_MAX_ROUNDS)) {
      if (lane.reviewOpenedAt === null) lane.reviewOpenedAt = clock();
      lane.finalReviews.push({
        round: rounds + 1, head: newestReport.head, state: 'requested', verdict: null,
        escalatedTrigger: null, requestedAt: clock(), settledAt: null,
        // The reviewer worker is launched under its OWN parent (never the lane lead), so the driver
        // hands out a distinct id the runner must pass as a cost root (cost.js `reviewerRootIds`).
        workerCtmSessionId: `fake-review-worker-${lane.ticketId}-${rounds + 1}`,
      });
    }
  };

  // fix-up 13 (A): the fake mirrors the door's membership rule (`lib/program/program-ops.js#startProgram`
  // refuses a caller that is already a program member, `already_member`/409) closely enough that a
  // second task which forgot to END the previous program fails here. `endProgram` validates the door's
  // two-name outcome vocabulary and clears the membership; the runner must send `completed` (never `ok`).
  let openProgramId = null;

  function startProgram({ title, slug } = {}) {
    log('startProgram', { title, slug });
    if (openProgramId) {
      const error = new Error(`program_start refused (409): This session is already a member of a program.`);
      error.code = 'already_member';
      error.status = 409;
      throw error;
    }
    const programId = `fake-program-${seq}`;
    seq += 1;
    openProgramId = programId;
    return { programId, title: title || slug || programId };
  }

  function setStaffing({ role, harness, model, route, effort, said } = {}) {
    log('setStaffing', { role, harness, model, route, effort, said });
    staffing = { role, harness, model, route, effort, said };
    return { ok: true };
  }
  let staffing = null;

  /**
   * The stored delegate DEFAULT rung (`default:<agent>`) — the row a `model_tier:'economy'` lane and a
   * lead's launch-time subagent pick resolve through (dev-driver.js#setDefaultRung). fix-up 18 (A): the
   * runner writes it before every lane create and checks `visible`, so the fake answers the same shape.
   */
  let defaultRung = null;
  function setDefaultRung({ model, route = '', agent = 'claude' } = {}) {
    log('setDefaultRung', { model, route, agent });
    defaultRung = { model, route, agent };
    return { ok: true, visible: true, effective: { model, route_id: route, lane: 'routed' }, row: { scope_key: `default:${agent}`, model, route_id: route } };
  }

  function createLane({ programId, slug, arm, repoRoot, modelTier, reviewPolicy, scopeMd, sourceMd, doneCriteria, laneClass, workType, scopePaths, overrideReason } = {}) {
    const ticketId = `fake-tkt-${seq}`;
    seq += 1;
    const leadSessionId = `fake-lead-${seq}`;
    seq += 1;
    // fix-up 18 (A): `rungModel` is the delegate DEFAULT rung standing at the instant of the create —
    // what a lead launched here would have resolved its subagent pick through. A test asserts it equals
    // the ARM's own worker model, so a launch that ran on another arm's rung (or none) is visible.
    const rungModel = (defaultRung && defaultRung.model) || null;
    // The lead a `default`-tier lane runs is the TL staffing the runner set; an `economy`-tier lane leads
    // with the stored delegate rung. Both are what the door compares against its delegate default.
    const reviewerModel = (staffing && staffing.model) || (opts.models && opts.models.strong) || null;
    const leadModel = modelTier === 'economy' ? rungModel : reviewerModel;
    log('createLane', { programId, ticketId, leadSessionId, slug, arm, repoRoot, modelTier, reviewPolicy, scopeMd, sourceMd, doneCriteria, laneClass, workType, scopePaths, overrideReason, rungModel });
    // fix-up 18 (A2): refuse BEFORE the lane row exists, exactly as the door does — an economy-led create
    // with no work_type, or a policy under the level's floor with no reason, is a 400 (`invalid_request`).
    const refusal = laneReviewRefusal({ modelTier, leadModel, rungModel, workType, scopePaths, reviewPolicy, overrideReason });
    if (refusal) {
      log('createLaneRefused', { arm, field: refusal.field, workType, reviewPolicy });
      throw refusal;
    }
    const lane = {
      programId, ticketId, leadSessionId, slug, repoRoot, modelTier, reviewPolicy, workType, scopePaths, overrideReason,
      // The runner passes the arm explicitly (the slug is a neutral hash and no longer encodes it), so
      // the fake driver never parses the arm out of the slug.
      arm: arm || null, actionIdx: 0, reports: [], finalReviews: [],
      modelChoice: { source: 'default', tier: modelTier }, questions: { open: [], defaulted: [] },
      ended: null, reviewOpenedAt: null, takeoverAt: null, h1At: null, relaunched: false,
      leadModel: null, workerModel: null, reviewerModel: null,
      // Every lead session id this lane has run under (a takeover may relaunch the lead), and the
      // model each id led with, so a cost read can attribute a per-lead row (cost.js `reviewerRootIds`).
      leadSessionIds: [leadSessionId], leadModelById: {},
      maxRounds: Number(opts.maxRounds) || DEFAULT_MAX_ROUNDS,
    };
    lanes.set(ticketId, lane);
    // The final reviewer is the TL staffing default (the strong model).
    lane.reviewerModel = reviewerModel;
    // The lead: a `default`-tier lane leads with the staffed (strong) model; an `economy`-tier lane
    // leads with the stored delegate DEFAULT rung — which fix-up 18 (A) has the runner write BEFORE the
    // lane create, exactly as CTM resolves it at launch (a post-create session write cannot change a
    // running lead's worker model). Left null when no rung was written, so `setDelegatePick` still
    // supplies it in that case.
    lane.leadModel = leadModel;
    lane.leadModelById = { [leadSessionId]: lane.leadModel };
    runLeadAction(lane);
    return { ticketId, leadSessionId, workspacePath: repoRoot, branch: branchOf(repoRoot) };
  }

  function setDelegatePick({ ctmSessionId, model, route }) {
    log('setDelegatePick', { ctmSessionId, model, route });
    const lane = [...lanes.values()].find((l) => l.leadSessionId === ctmSessionId);
    if (lane) {
      lane.workerModel = model;
      if (lane.leadModel === null) {
        lane.leadModel = model; // economy lead == the economy rung
        lane.leadModelById[lane.leadSessionId] = model;
      }
    }
    return { visible: true };
  }

  function laneSnapshot({ programId, ticketId } = {}) {
    log('laneSnapshot', { programId, ticketId });
    const lane = lanes.get(ticketId);
    if (!lane) return null;
    advance(lane);
    return {
      leadSessionId: lane.leadSessionId,
      reports: lane.reports.map((r) => ({ ...r })),
      finalReviews: lane.finalReviews.map((r) => ({ ...r })),
      finalReviewSummary: lane.finalReviews.length ? { round: lane.finalReviews.length, state: lane.finalReviews[lane.finalReviews.length - 1].state } : null,
      modelChoice: { ...lane.modelChoice },
      questions: { open: [...lane.questions.open], defaulted: [...lane.questions.defaulted] },
      ended: lane.ended,
    };
  }

  function messageLane({ programId, ticketId, text } = {}) {
    log('messageLane', { programId, ticketId, text });
    return { ok: true, ticketId };
  }

  function endLane({ programId, ticketId, reason, outcome, acceptUnverifiedReason } = {}) {
    log('endLane', { programId, ticketId, reason, outcome, acceptUnverifiedReason });
    // fix-up 17 (B): the door validates the OUTCOME first (`lib/program/program-ops.js#laneEnd`
    // `acceptedOutcomes()` — `invalid_request` for anything else, an empty string included) and writes
    // NOTHING on a refusal. Mirror both halves: a caller that forgets the outcome leaves the lane OPEN
    // here, exactly as it does against the real door (the earlier defect), and `endProgram` below
    // then refuses `lanes_open` instead of quietly clearing the membership.
    if (!LANE_END_OUTCOMES.includes(String(outcome || '').trim())) {
      const error = new Error(`outcome must be one of ${LANE_END_OUTCOMES.join(', ')}.`);
      error.code = 'invalid_request';
      error.status = 400;
      throw error;
    }
    const lane = lanes.get(ticketId);
    if (lane) {
      lane.ended = {
        at: clock(), reason: reason || null, outcome: String(outcome).trim(),
        ...(acceptUnverifiedReason ? { accept_unverified_reason: String(acceptUnverifiedReason) } : {}),
      };
    }
    return { ok: true };
  }

  /** The lanes that still belong to the OPEN program and have no `ended` row (the door's `lanes_open`). */
  function openLanesOf(programId) {
    return [...lanes.values()].filter((l) => l.programId === programId && l.ticketId !== l.leadSessionId && !l.ended);
  }

  function endProgram({ reason, outcome } = {}) {
    log('endProgram', { reason, outcome });
    // A scripted refusal (a test that must see the runner SURFACE the door's code rather than swallow it).
    if (opts.endProgramRefuses && openProgramId) {
      const spec = opts.endProgramRefuses;
      const error = new Error(String(spec.message || spec.code || 'program_end_refused'));
      error.code = String(spec.code || 'program_end_refused');
      error.status = Number(spec.status) || 409;
      throw error;
    }
    // The door accepts exactly `completed`/`dropped` (refused `invalid_request` otherwise); mirror that
    // so a caller sending no outcome (or the old `'ok'`) fails here instead of silently leaking
    // membership into the next task's program_start.
    if (outcome !== 'completed' && outcome !== 'dropped') {
      const error = new Error('outcome must be one of completed, dropped.');
      error.code = 'invalid_request';
      error.status = 400;
      throw error;
    }
    // `program-ops.js#endProgram` refuses `lanes_open` while ANY lane has no `ended_json`.
    const open = openProgramId ? openLanesOf(openProgramId) : [];
    if (open.length) {
      const error = new Error(`program_end refused (409): ${open.length} lane(s) still open.`);
      error.code = 'lanes_open';
      error.status = 409;
      throw error;
    }
    openProgramId = null;
    return { ok: true };
  }

  // Legacy-compat: `cmd-grade.js` still opens its two judge PARENT sessions with
  // `driver.createSession({role:'parent',...})`. The lane surface has no such door, so keep a thin shim
  // that records the session (its model, so `readCost` can classify it) and returns its id.
  function createSession({ role, cwd, model, route, effort } = {}) {
    log('createSession', { role, cwd, model, route, effort });
    const ctmSessionId = `fake-${role || 'session'}-${seq++}`;
    lanes.set(ctmSessionId, {
      programId: null, ticketId: ctmSessionId, leadSessionId: ctmSessionId, slug: null, repoRoot: cwd,
      modelTier: null, reviewPolicy: null, arm: null, actionIdx: 0, reports: [], finalReviews: [],
      modelChoice: { source: 'default', tier: null }, questions: { open: [], defaulted: [] }, ended: null,
      reviewOpenedAt: null, takeoverAt: null, h1At: null, relaunched: false,
      leadModel: model, workerModel: null, reviewerModel: model,
      leadSessionIds: [ctmSessionId], leadModelById: { [ctmSessionId]: model },
      role, maxRounds: DEFAULT_MAX_ROUNDS,
    });
    return { ctmSessionId, role };
  }

  function delegate({ parentCtmSessionId, cwd, briefPath, workerProfile } = {}) {
    log('delegate', { parentCtmSessionId, cwd, briefPath, workerProfile });
    return { workerId: `fake-worker-${seq++}`, reportPath: path.join(path.dirname(briefPath || cwd || '.'), 'report.md') };
  }

  function waitWorker(workerId) {
    log('waitWorker', { workerId });
    return { state: 'done', reportPath: null };
  }

  function claudeVersion() {
    return FAKE_VERSION;
  }

  /**
   * A Cost (interfaces.md §WP-2a) for the lane whose lead is the requested root, stamped with the model
   * each SEGMENT would use: the lead is economy (or strong for a `default`-tier lane), the workers the
   * delegate pick, and the reviewers the strong model — the reviewer row appears only once a review
   * round opened inside the window, and the strong lead only once a takeover happened inside it.
   */
  function readCost(request = {}) {
    const { rootCtmSessionIds = [], reviewerRootIds = [], since, until } = request;
    log('readCost', { rootCtmSessionIds, reviewerRootIds, since, until });
    const untilT = until === undefined || until === null ? Infinity : Number(until);
    const sinceT = since === undefined || since === null ? -Infinity : Number(since);
    const lane = [...lanes.values()].find((l) => (l.leadSessionIds || [l.leadSessionId]).some((id) => rootCtmSessionIds.includes(id)));
    const models = { lead: [], workers: [], reviewers: [] };
    if (lane) {
      const strong = lane.reviewerModel;
      const lead = new Set();
      // Every lead root this lane owns contributes its own lead model (a takeover's new lead included).
      for (const id of rootCtmSessionIds) {
        const m = lane.leadModelById && lane.leadModelById[id];
        if (m) lead.add(m);
      }
      // The takeover (strong lead) and the reviewer are stamped STRICTLY after H1, so a DD cost
      // window that ends AT H1 sees neither.
      if (lane.takeoverAt !== null && lane.takeoverAt < untilT && strong) lead.add(strong);
      models.lead = [...lead].sort();
      if (lane.workerModel) models.workers = [lane.workerModel];
      // A reviewer root is always a reviewer, as is a review round that opened inside the window.
      if (reviewerRootIds.length || (lane.h1At !== null && lane.h1At < untilT)) {
        if (strong) models.reviewers = [strong];
      }
    }
    const usd = typeof opts.cost === 'function'
      ? opts.cost({ rootCtmSessionIds, since, until })
      : (typeof opts.cost === 'number' ? opts.cost : DEFAULT_COST_USD);
    const distinct = [...new Set([...models.lead, ...models.workers, ...models.reviewers])];
    const byModel = {};
    const calls = {};
    for (const m of distinct) { byModel[m] = usd; calls[m] = 1; }
    const leadUsd = models.lead.length ? usd : 0;
    return {
      usd, lead: leadUsd, workers: models.workers.length ? 0 : 0, reviewers: models.reviewers.length ? 0 : 0,
      byModel, models, calls, settled: true,
    };
  }

  /**
   * The provider transcripts this lane's sessions would leave behind. The DEV driver resolves
   * them from the arm dev instance's DB; the fake has no DB, so a test hands them IN through
   * `opts.transcripts`:
   *   * a FUNCTION `({ticketId, arm, leadSessionId}) => [{sessionId, role, path}]` (a test that wants
   *     per-arm fixtures), or
   *   * an ARRAY of `{sessionId, role, path}` returned for every lane.
   * A session with no `sessionId` is defaulted from the role (`lead` -> the created lead, else a
   * deterministic fake id). No `opts.transcripts` -> `[]` (the lane retained nothing).
   *
   * @returns {Array<{sessionId:string, role:string, path:string}>}
   */
  function listArmTranscripts({ ticketId } = {}) {
    log('listArmTranscripts', { ticketId });
    const lane = lanes.get(ticketId);
    if (!lane) return [];
    const spec = opts.transcripts;
    const rows = typeof spec === 'function'
      ? (spec({ ticketId, arm: lane.arm, leadSessionId: lane.leadSessionId }) || [])
      : (Array.isArray(spec) ? spec : []);
    return rows.map((row, i) => {
      const role = String((row && row.role) || 'session');
      const sessionId = row && row.sessionId != null
        ? String(row.sessionId)
        : (role === 'lead' ? String(lane.leadSessionId) : `fake-${role}-${ticketId}-${i + 1}`);
      return { sessionId, role, path: row && row.path != null ? String(row.path) : '' };
    });
  }

  return {
    startProgram, setStaffing, createLane, laneSnapshot, messageLane, endLane, endProgram,
    setDelegatePick, setDefaultRung, createSession, delegate, waitWorker, claudeVersion, readCost, calls,
    listArmTranscripts,
    /** Test helper: the ticketId of the lane created for an arm. */
    ticketForArm(arm) { return [...lanes.values()].find((l) => l.arm === arm)?.ticketId || null; },
  };
}

module.exports = { createFakeDriver, verdictForRound, actionFor, DEFAULT_COST_USD, DEFAULT_MAX_ROUNDS, FAKE_VERSION };

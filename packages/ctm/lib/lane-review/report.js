'use strict';

// the PURE aggregation behind `bin/final-review-report.js`. Everything the report publishes is computed
// here from plain rows a caller hands in — this module never opens a database, never touches the
// filesystem and never reads the environment, so a test can drive the whole report without a process
// spawn (the CLI in `bin/` is the only thin reader).
//
// REUSED DEFINITION. The confirmed-catch rule is lib/lane-trial/report.js:246-247 — "an
// `request_changes` review a LATER `approve` of the same lane answers" — applied to HEADS here (the
// trial keyed it on trees; a final lane has no tree, it has a reviewed head). report.js is NOT changed.
//
// THE WARM-HIT RATIO. For a resumed reviewer (generation ≥ 2), the FIRST provider call
// after a ≥ 2-minute silence is the resume; its `cache_read` over the previous call's context
// (`input + cache_read + cache_write_5m + cache_write_1h`) is the hit ratio measured at 1.00.
// This module packages that query's RESULT as `warm_hit_ratio` — the warm-hit field.
//
// MONEY IS MICROS. Every cost arrives as `costMicros` (the usage ledger's own unit) and is published in
// USD, rounded to 6 dp so a float sum never prints `0.30000000000000004`.

// The closed set of per-round finding statuses (lib/lane-review/constants.js FINDING_STATUSES).
const FINDING_STATUSES = Object.freeze(['new', 'persisting', 'fixed', 'introduced_by_fix']);
// 'final' and 'final2' are BOTH final policies — an economy lane on either is reviewed,
// not "no policy". The one shared predicate, so this report cannot drift from the gate/door.
const { isFinalPolicy } = require('./constants');
// The silence before a resume — the gap that marks the first call of a resumed generation.
const RESUME_SILENCE_MS = 120000;

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** ISO timestamp to epoch ms, or null for anything unparsable (`''` included). */
function parseTime(value) {
  const raw = text(value);
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/** Micros to a USD figure rounded to 6 dp, so a float sum stays exact to the cent. */
function microsToUsd(micros) {
  return Math.round((toNumber(micros) / 1e6) * 1e6) / 1e6;
}

/** The one call's carried context: the four token columns summed (the canonical definition). */
function contextTokens(call) {
  return toNumber(call.input) + toNumber(call.cacheRead) + toNumber(call.cacheWrite5m) + toNumber(call.cacheWrite1h);
}

/** Ascending numeric sort — never mutates the input. */
function ascending(values) {
  return values.slice().sort((a, b) => a - b);
}

/**
 * Nearest-rank percentiles over a numeric list. `null` for an empty list (a percentile of nothing is
 * stated as nothing, never a fabricated zero). `p50`/`p90`/`max` are the three percentile prints.
 * @param {number[]} values
 * @returns {{p50:number|null, p90:number|null, max:number|null, n:number}}
 */
function percentiles(values) {
  const list = ascending((Array.isArray(values) ? values : []).filter((value) => Number.isFinite(value)));
  if (!list.length) return { p50: null, p90: null, max: null, n: 0 };
  const at = (p) => list[Math.min(list.length - 1, Math.ceil(p * list.length) - 1)];
  return { p50: at(0.5), p90: at(0.9), max: list[list.length - 1], n: list.length };
}

/** The reviews of one lane, ordered by `round` (stable: ties keep the read order). */
function orderedReviews(reviews) {
  return (Array.isArray(reviews) ? reviews : [])
    .filter((row) => row && typeof row === 'object')
    .slice()
    .sort((a, b) => (toNumber(a.round) - toNumber(b.round)) || 0);
}

/**
 * A confirmed catch, ON HEADS: an `request_changes` review (state `done`) which a LATER `done`
 * `approve` of the same lane answers, on a DIFFERENT head. The trial counted trees
 * (lib/lane-trial/report.js:246-247); a final lane has no tree — its identity is the reviewed head.
 * @param {Array} reviews one lane's reviews
 * @returns {number}
 */
function confirmedCatchesOnHeads(reviews) {
  const ordered = orderedReviews(reviews);
  let confirmed = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    const row = ordered[index];
    if (text(row.state) !== 'done' || text(row.verdict) !== 'request_changes') continue;
    const answered = ordered.slice(index + 1).some((later) => text(later.state) === 'done'
      && text(later.verdict) === 'approve' && text(later.head) !== text(row.head));
    if (answered) confirmed += 1;
  }
  return confirmed;
}

/**
 * The ledger as counts: each `finding_id` of the lane ONCE, with its NEWEST status ("newest" = the
 * latest review by (requestedAt, round)); then a count per FINDING_STATUSES member. A status outside the
 * closed set is counted under `other` rather than silently dropped.
 * @param {Array} reviews one lane's reviews, each optionally carrying `findings`
 * @returns {{by_status:object, total:number}}
 */
function findingsByStatus(reviews) {
  const ordered = orderedReviews(reviews);
  const newest = new Map();
  for (const review of ordered) {
    const findings = Array.isArray(review.findings) ? review.findings : [];
    for (const finding of findings) {
      if (!finding || typeof finding !== 'object') continue;
      const id = text(finding.findingId);
      if (!id) continue;
      newest.set(id, text(finding.status)); // later review (higher round) wins
    }
  }
  const byStatus = {};
  for (const status of FINDING_STATUSES) byStatus[status] = 0;
  byStatus.other = 0;
  for (const status of newest.values()) {
    if (Object.prototype.hasOwnProperty.call(byStatus, status) && status !== 'other') byStatus[status] += 1;
    else byStatus.other += 1;
  }
  return { by_status: byStatus, total: newest.size };
}

/** The reviewer-mode tally of one lane: how many settled rounds ran fresh vs warm. */
function reviewerModes(reviews) {
  const modes = { fresh: 0, warm: 0, unknown: 0 };
  for (const row of reviews) {
    const mode = text(row.reviewerMode);
    if (mode === 'fresh') modes.fresh += 1;
    else if (mode === 'warm') modes.warm += 1;
    else modes.unknown += 1;
  }
  return modes;
}

/**
 * The review $ of one lane SPLIT PER GENERATION. The reviewer session(s) are the reviews' own
 * `worker_ctm_session_id`s; each session's calls are bucketed by the generation boundaries the caller
 * supplied (`generationsBySession`): generation `g` owns the calls in `[prevTerminal, terminal)`.
 * With no boundaries recorded, the whole session total is one bucket keyed on the reviews' newest
 * generation — so a generation split can never LOSE money (the generations sum to the session
 * total).
 *
 * @param {Array} reviews one lane's reviews
 * @param {Array} usage the lane's usage calls ({sessionId, ts, costMicros, ...}); reviewer sessions are
 *   selected from the reviews, so non-reviewer calls in the same array are ignored
 * @param {Map<string, Array<{generation:number, terminalAt:string}>>} generationsBySession
 * @returns {{total_usd:number, by_generation:Array<{session_id:string, generation:number, calls:number, usd:number}>}}
 */
function reviewCostByGeneration(reviews, usage, generationsBySession) {
  const reviewerIds = reviewerSessionIds(reviews);
  const callsBySession = new Map();
  for (const call of Array.isArray(usage) ? usage : []) {
    const id = text(call && call.sessionId);
    if (!reviewerIds.has(id)) continue;
    if (!callsBySession.has(id)) callsBySession.set(id, []);
    callsBySession.get(id).push(call);
  }
  const byGeneration = [];
  let totalMicros = 0;
  for (const sessionId of reviewerIds) {
    const calls = (callsBySession.get(sessionId) || []).slice().sort((a, b) => toNumber(a.ts) - toNumber(b.ts));
    const sessionMicros = calls.reduce((sum, call) => sum + toNumber(call.costMicros), 0);
    totalMicros += sessionMicros;
    const gens = (Array.isArray(generationsBySession && generationsBySession.get(sessionId))
      ? generationsBySession.get(sessionId) : [])
      .slice()
      .sort((a, b) => toNumber(a.generation) - toNumber(b.generation));
    if (!calls.length) continue;
    if (!gens.length) {
      // No recorded boundaries: the whole session is ONE bucket keyed on the reviews' newest
      // generation — an honest "we know the session, not its per-generation split".
      const fallbackGen = reviews.reduce((max, row) => Math.max(max, toNumber(row.workerGeneration) || 0), 0) || 1;
      byGeneration.push({ session_id: sessionId, generation: fallbackGen, calls: calls.length, usd: microsToUsd(sessionMicros) });
      continue;
    }
    for (let index = 0; index < gens.length; index += 1) {
      const generation = toNumber(gens[index].generation) || (index + 1);
      const start = index === 0 ? -Infinity : (parseTime(gens[index - 1].terminalAt) ?? -Infinity);
      const end = index === gens.length - 1 ? Infinity : (parseTime(gens[index].terminalAt) ?? Infinity);
      const bucket = calls.filter((call) => toNumber(call.ts) >= start && toNumber(call.ts) < end);
      if (!bucket.length) continue;
      byGeneration.push({
        session_id: sessionId, generation, calls: bucket.length,
        usd: microsToUsd(bucket.reduce((sum, call) => sum + toNumber(call.costMicros), 0)),
      });
    }
  }
  byGeneration.sort((a, b) => a.session_id.localeCompare(b.session_id) || a.generation - b.generation);
  return { total_usd: microsToUsd(totalMicros), by_generation: byGeneration };
}

/**
 * The LEAD's spend by model, split at a takeover: `modelChoice.at` is the moment the lane's lead model
 * switched (lib/program/escalation.js), so calls before it are the pre-takeover model and calls at/after
 * it the post-takeover one. No switch time → everything is "before" and the split is stated as such.
 * @param {Array} leadCalls the lane lead session's usage calls
 * @param {{at?:string}|null} modelChoice the lane's parsed `model_choice_json`
 * @returns {{total_usd:number, before_usd:number, after_usd:number, switch_at:string|null, by_model:object}}
 */
function leadCostByModel(leadCalls, modelChoice) {
  const calls = Array.isArray(leadCalls) ? leadCalls : [];
  const switchMs = parseTime(modelChoice && modelChoice.at);
  const byModel = new Map();
  let beforeMicros = 0;
  let afterMicros = 0;
  let totalMicros = 0;
  for (const call of calls) {
    const micros = toNumber(call && call.costMicros);
    totalMicros += micros;
    if (switchMs !== null && toNumber(call.ts) >= switchMs) afterMicros += micros;
    else beforeMicros += micros;
    const model = text(call && call.model) || 'unknown';
    byModel.set(model, (byModel.get(model) || 0) + micros);
  }
  return {
    total_usd: microsToUsd(totalMicros),
    before_usd: microsToUsd(beforeMicros),
    after_usd: microsToUsd(afterMicros),
    switch_at: switchMs === null ? null : text(modelChoice.at),
    by_model: Object.fromEntries([...byModel].sort((a, b) => a[0].localeCompare(b[0])).map(([model, micros]) => [model, microsToUsd(micros)])),
  };
}

/** The escalation of one lane: the first review that recorded a trigger, as `{trigger, round}`. */
function escalatedOf(reviews) {
  for (const row of orderedReviews(reviews)) {
    const trigger = text(row.escalatedTrigger);
    if (trigger) return { trigger, round: toNumber(row.round) };
  }
  return null;
}

/** The verdict sequence of one lane, in round order (an invalid round carries no verdict and is skipped). */
function verdictSequence(reviews) {
  return orderedReviews(reviews).map((row) => text(row.verdict)).filter(Boolean);
}

/**
 * The warm first-call hit ratios. For every reviewer session with ≥ 2 recorded
 * generations, the FIRST call of each generation ≥ 2 that follows a ≥ 2-minute silence is the resume;
 * its ratio is `cache_read / previous call's context`. Returns the list (mean is the report's field).
 * @param {Array} usage all usage calls ({sessionId, ts, cacheRead, input, cacheWrite5m, cacheWrite1h})
 * @param {Map<string, Array<{generation:number, terminalAt:string}>>} generationsBySession
 * @returns {number[]}
 */
function warmHitRatios(usage, generationsBySession) {
  const callsBySession = new Map();
  for (const call of Array.isArray(usage) ? usage : []) {
    const id = text(call && call.sessionId);
    if (!id) continue;
    if (!callsBySession.has(id)) callsBySession.set(id, []);
    callsBySession.get(id).push(call);
  }
  const ratios = [];
  for (const [sessionId, gensRaw] of (generationsBySession instanceof Map ? generationsBySession : new Map())) {
    const gens = (Array.isArray(gensRaw) ? gensRaw : []).slice().sort((a, b) => toNumber(a.generation) - toNumber(b.generation));
    if (gens.length < 2) continue;
    const calls = (callsBySession.get(sessionId) || []).slice().sort((a, b) => toNumber(a.ts) - toNumber(b.ts));
    if (calls.length < 2) continue;
    for (let gi = 1; gi < gens.length; gi += 1) {
      const start = parseTime(gens[gi - 1].terminalAt) ?? -Infinity;
      const firstIndex = calls.findIndex((call) => toNumber(call.ts) >= start);
      if (firstIndex <= 0) continue;
      const previous = calls[firstIndex - 1];
      const current = calls[firstIndex];
      if (toNumber(current.ts) - toNumber(previous.ts) < RESUME_SILENCE_MS) continue;
      const prevContext = contextTokens(previous);
      if (prevContext <= 0) continue;
      ratios.push(toNumber(current.cacheRead) / prevContext);
    }
  }
  return ratios;
}

/** The mean of a numeric list, or null for an empty list (never a fabricated 0). */
function mean(values) {
  const list = (Array.isArray(values) ? values : []).filter((value) => Number.isFinite(value));
  if (!list.length) return null;
  return Math.round((list.reduce((sum, value) => sum + value, 0) / list.length) * 1e6) / 1e6;
}

/**
 * The settle → next-request gaps: for each lane, the gap from a review's `settled_at` to the NEXT
 * round's `requested_at`. Feeds the re-review latency distribution. Non-positive/absent gaps are
 * dropped rather than counted as zero (a missing stamp is not a fast re-review).
 * @param {Array} reviews all reviews (every lane), each carrying `ticketId`
 * @returns {number[]} milliseconds
 */
function settleRequestGaps(reviews) {
  const byTicket = new Map();
  for (const row of Array.isArray(reviews) ? reviews : []) {
    const ticket = text(row && row.ticketId);
    if (!byTicket.has(ticket)) byTicket.set(ticket, []);
    byTicket.get(ticket).push(row);
  }
  const gaps = [];
  for (const rows of byTicket.values()) {
    const ordered = orderedReviews(rows);
    for (let index = 0; index + 1 < ordered.length; index += 1) {
      const settled = parseTime(ordered[index].settledAt);
      const nextRequested = parseTime(ordered[index + 1].requestedAt);
      if (settled === null || nextRequested === null) continue;
      const gap = nextRequested - settled;
      if (gap > 0) gaps.push(gap);
    }
  }
  return gaps;
}

/**
 * The whole report over plain rows. PURE: no I/O, no clock, no environment.
 *
 * @param {object} input
 * @param {string} [input.programId]
 * @param {string|null} [input.since] ISO timestamp; reviews older than it are dropped
 * @param {Array} input.lanes the program's lanes (camelCase: ticketId, slug, laneClass, ctmSessionId, modelChoice)
 * @param {Array} input.reviews every review row (camelCase), each optionally carrying `findings`
 * @param {Array} input.usage every usage call ({sessionId, ts, model, costMicros, input, cacheRead, cacheWrite5m, cacheWrite1h})
 * @param {Array} [input.generations] per reviewer session: {sessionId, generation, terminalAt}
 * @param {object} [input.landedByTicket] ticketId -> landing state ('landed' | … ) or absent
 * @param {object} [input.reviewPolicyByTicket] ticketId -> 'none'|'checkpoint'|'final'
 * @returns {object} the report
 */
function buildFinalReviewReport(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const lanes = Array.isArray(source.lanes) ? source.lanes : [];
  const sinceMs = parseTime(source.since);
  const allReviews = Array.isArray(source.reviews) ? source.reviews : [];
  const usage = Array.isArray(source.usage) ? source.usage : [];
  const landedByTicket = source.landedByTicket && typeof source.landedByTicket === 'object' ? source.landedByTicket : {};
  const policyByTicket = source.reviewPolicyByTicket && typeof source.reviewPolicyByTicket === 'object' ? source.reviewPolicyByTicket : {};

  // The per-session generation boundaries, keyed once (review + warm-ratio paths share it).
  const generationsBySession = new Map();
  for (const row of Array.isArray(source.generations) ? source.generations : []) {
    const id = text(row && row.sessionId);
    if (!id) continue;
    if (!generationsBySession.has(id)) generationsBySession.set(id, []);
    generationsBySession.get(id).push({ generation: toNumber(row.generation) || 1, terminalAt: text(row.terminalAt) });
  }

  const reviewsByTicket = new Map();
  for (const row of allReviews) {
    const ticket = text(row && row.ticketId);
    if (!reviewsByTicket.has(ticket)) reviewsByTicket.set(ticket, []);
    reviewsByTicket.get(ticket).push(row);
  }

  const usageBySession = new Map();
  for (const call of usage) {
    const id = text(call && call.sessionId);
    if (!usageBySession.has(id)) usageBySession.set(id, []);
    usageBySession.get(id).push(call);
  }

  const laneRows = [];
  const noPolicyEconomyLanes = [];
  let confirmedCatches = 0;
  let escalations = 0;
  let warmReviews = 0;
  let reviewCount = 0;
  let totalReviewMicros = 0;
  let totalLeadMicros = 0;
  let landedLanes = 0;
  const gapMsAll = [];

  for (const lane of lanes) {
    const ticketId = text(lane.ticketId);
    let reviews = reviewsByTicket.get(ticketId) || [];
    if (sinceMs !== null) reviews = reviews.filter((row) => (parseTime(row.requestedAt) ?? -Infinity) >= sinceMs);
    if (!reviews.length && sinceMs !== null) continue; // a filtered-out lane is not part of the window

    // reviewCostByGeneration selects the REVIEWER sessions itself, so the full usage list is safe
    // (and correct: a reviewer session set is a subset of the lane's sessions).
    const reviewCost = reviewCostByGeneration(reviews, usage, generationsBySession);
    const leadCost = leadCostByModel(usageBySession.get(text(lane.ctmSessionId)) || [], lane.modelChoice);
    const policy = policyByTicket[ticketId] || (reviews.length ? 'final' : null);
    const catches = confirmedCatchesOnHeads(reviews);
    const escalated = escalatedOf(reviews);
    const gaps = settleRequestGaps(reviews);

    const row = {
      ticket_id: ticketId,
      slug: text(lane.slug),
      lane_class: text(lane.laneClass),
      review_policy: policy,
      rounds: reviews.length,
      verdicts: verdictSequence(reviews),
      findings: findingsByStatus(reviews),
      reviewer_modes: reviewerModes(reviews),
      review_cost: reviewCost,
      lead_cost: leadCost,
      landed: Object.prototype.hasOwnProperty.call(landedByTicket, ticketId) ? (landedByTicket[ticketId] || 'unknown') : 'unknown',
      escalated,
    };
    laneRows.push(row);

    confirmedCatches += catches;
    if (escalated) escalations += 1;
    warmReviews += row.reviewer_modes.warm;
    reviewCount += reviews.length;
    totalReviewMicros += reviewCost.total_usd * 1e6;
    totalLeadMicros += leadCost.total_usd * 1e6;
    if (row.landed === 'landed') landedLanes += 1;
    for (const gap of gaps) gapMsAll.push(gap);

    // An ECONOMY lane carrying no final-review policy is flagged — it is the lane an
    // older install (or an explicit `review_policy:'none'` override) leaves ungated. A lane on
    // 'final2' IS policy-carried, so it is not "no policy" — the shared predicate decides both.
    const tier = lane.modelChoice && typeof lane.modelChoice === 'object' ? text(lane.modelChoice.tier) : '';
    if (tier === 'economy' && !isFinalPolicy(policy)) noPolicyEconomyLanes.push(ticketId);
  }

  const totalMicros = totalReviewMicros + totalLeadMicros;
  const ratios = warmHitRatios(usage, generationsBySession);
  return {
    program_id: text(source.programId),
    since: source.since ? text(source.since) : null,
    lanes: laneRows,
    totals: {
      lanes: laneRows.length,
      landed_lanes: landedLanes,
      review_count: reviewCount,
      reviews_with_verdict: reviewCount,
      total_cost_usd: microsToUsd(totalMicros),
      review_cost_usd: microsToUsd(totalReviewMicros),
      lead_cost_usd: microsToUsd(totalLeadMicros),
      cost_per_landed_lane_usd: landedLanes > 0 ? microsToUsd(totalMicros / landedLanes) : null,
      confirmed_catches: confirmedCatches,
      escalations,
      escalation_rate: laneRows.length ? Math.round((escalations / laneRows.length) * 1e4) / 1e4 : null,
      warm_reviews: warmReviews,
      warm_share: reviewCount ? Math.round((warmReviews / reviewCount) * 1e4) / 1e4 : null,
      warm_hit_ratio: mean(ratios),
      warm_hit_samples: ratios.length,
      settle_to_request_gap_ms: percentiles(gapMsAll),
    },
    no_policy_economy_lanes: noPolicyEconomyLanes,
  };
}

/** The usage calls of a lane's reviewer sessions only (lead calls excluded) — the split's input. */
function reviewerSessionIds(reviews) {
  const sessions = new Set();
  for (const row of reviews) {
    const id = text(row.workerCtmSessionId);
    if (id) sessions.add(id);
  }
  return sessions;
}

function pad(value, width) {
  const str = String(value);
  return str.length >= width ? `${str} ` : str.padEnd(width);
}

function money(value) {
  return value === null || value === undefined ? 'n/a' : `$${Number(value).toFixed(4)}`;
}

function show(value) {
  return value === null || value === undefined ? 'n/a' : String(value);
}

/**
 * The human table. Same data as `--json`, one block per lane plus the totals and the two flags
 * (the no-policy economy lanes and the warm-hit ratio).
 * @param {object} report `buildFinalReviewReport`'s answer
 * @returns {string}
 */
function renderText(report) {
  const lines = [];
  lines.push(`final-review report  program ${report.program_id || 'n/a'}${report.since ? `  since ${report.since}` : ''}`);
  lines.push('');
  for (const lane of report.lanes) {
    lines.push(`${lane.ticket_id} ${lane.slug || ''} (${lane.lane_class || 'n/a'})  policy=${show(lane.review_policy)} landed=${show(lane.landed)}`);
    lines.push(`  rounds ${lane.rounds} · verdicts [${lane.verdicts.join(' ') || ''}] · modes fresh ${lane.reviewer_modes.fresh} / warm ${lane.reviewer_modes.warm}`);
    lines.push(`  findings: ${FINDING_STATUSES.map((status) => `${status}=${lane.findings.by_status[status]}`).join(' ')}${lane.findings.by_status.other ? ` other=${lane.findings.by_status.other}` : ''}`);
    lines.push(`  review $ ${money(lane.review_cost.total_usd)} by generation: ${lane.review_cost.by_generation.map((bucket) => `g${bucket.generation}=${money(bucket.usd)}`).join(' ') || 'n/a'}`);
    lines.push(`  lead $ ${money(lane.lead_cost.total_usd)} (before ${money(lane.lead_cost.before_usd)} / after ${money(lane.lead_cost.after_usd)}${lane.lead_cost.switch_at ? `, switch ${lane.lead_cost.switch_at}` : ''})`);
    lines.push(`  escalated: ${lane.escalated ? `${lane.escalated.trigger} @ round ${lane.escalated.round}` : 'no'}`);
    lines.push('');
  }
  const t = report.totals;
  lines.push(`totals: lanes ${t.lanes} · landed ${t.landed_lanes} · cost/landed_lane ${money(t.cost_per_landed_lane_usd)}`);
  lines.push(`  confirmed_catches ${t.confirmed_catches} · escalations ${t.escalations} (rate ${show(t.escalation_rate)})`);
  lines.push(`  warm_share ${show(t.warm_share)} · warm_hit_ratio ${show(t.warm_hit_ratio)} (samples ${t.warm_hit_samples})`);
  lines.push(`  settle_to_request_gap_ms p50 ${show(t.settle_to_request_gap_ms.p50)} · p90 ${show(t.settle_to_request_gap_ms.p90)} · max ${show(t.settle_to_request_gap_ms.max)} (n ${t.settle_to_request_gap_ms.n})`);
  lines.push('');
  lines.push(`economy lanes with no review policy: ${report.no_policy_economy_lanes.length ? report.no_policy_economy_lanes.join(', ') : 'none'}`);
  lines.push('read-only: core.db / usage.db opened with { readOnly: true }; aggregates only — no prompt, report, key or env value is printed.');
  return lines.join('\n');
}

module.exports = {
  RESUME_SILENCE_MS,
  FINDING_STATUSES,
  percentiles,
  reviewerSessionIds,
  confirmedCatchesOnHeads,
  findingsByStatus,
  reviewerModes,
  reviewCostByGeneration,
  leadCostByModel,
  escalatedOf,
  verdictSequence,
  settleRequestGaps,
  warmHitRatios,
  buildFinalReviewReport,
  renderText,
};

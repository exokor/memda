'use strict';

// THE NO-PROGRESS VERDICT — the pure half of the takeover that replaced the retired spend cap.
//
// A lane whose review policy is `final` is handed to the TL default when it accumulates
// NO_PROGRESS_ACTIVE_MINUTES active minutes since its last progress event. A minute is ACTIVE when it
// holds at least one provider call (`usage_calls.ts`) by the lane lead or one of its non-reviewer
// workers, OUTSIDE every excluded interval. The window measures time BETWEEN progress signals
// (a heartbeat timeout), never total lane time — a parked lane spends nothing and never accumulates.
//
// PURE BY CONSTRUCTION: no db, no clock, no I/O — every fact it needs (the progress instant, the
// exclusions and the collected call timestamps) is handed in. The verdict is:
//
//   active_min = |{ floor(ts / 60000) : progressAtMs <= ts < nowMs, ts not inside any exclusion }|
//   fire       = windowMin > 0 && active_min >= windowMin && open_exclusions.length === 0
//
// An exclusion with `toMs: null` is OPEN and ends at `nowMs` (Kubernetes' pause rule: a
// paused rollout is not checked against its deadline). The caller that GATHERS the facts lives in
// lib/lane-trial/escalation-inputs.js#noProgressInputOf.

/** One minute, the bucket width the verdict counts in. */
const MINUTE_MS = 60000;

/**
 * The instant an exclusion ends: its own `toMs`, or `nowMs` for an open one (`toMs` null/NaN). PURE.
 * @param {{toMs?:number|null}} exclusion
 * @param {number} nowMs
 * @returns {number}
 */
function exclusionEndMs(exclusion, nowMs) {
  const to = exclusion ? exclusion.toMs : null;
  if (to === null || to === undefined) return nowMs;
  const numeric = Number(to);
  return Number.isFinite(numeric) ? numeric : nowMs;
}

/** Is `ts` inside any exclusion? Half-open `[fromMs, endMs)`, an open exclusion ending at `nowMs`. PURE. */
function insideExclusion(ts, exclusions, nowMs) {
  for (const exclusion of exclusions) {
    const from = Number(exclusion && exclusion.fromMs);
    if (!Number.isFinite(from)) continue;
    if (ts >= from && ts < exclusionEndMs(exclusion, nowMs)) return true;
  }
  return false;
}

/**
 * The KINDS of the exclusions open at `nowMs` — an exclusion with `toMs === null` (or `toMs > nowMs`)
 * is open. Unique, in input order. While any is open, the verdict does not fire. PURE.
 * @param {Array<{kind?:string, toMs?:number|null}>} exclusions
 * @param {number} nowMs
 * @returns {Array<string>}
 */
function openExclusionKinds(exclusions, nowMs) {
  const kinds = [];
  for (const exclusion of exclusions) {
    const to = exclusion ? exclusion.toMs : null;
    const open = to === null || to === undefined || Number(to) > nowMs;
    if (!open) continue;
    const kind = String((exclusion && exclusion.kind) || '');
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  return kinds;
}

/**
 * The verdict. PURE — the caller has already gathered `progressAtMs`, `exclusions` and the
 * `callTsMs` of the lane lead + its non-reviewer workers.
 *
 * @param {{progressAtMs:number, nowMs:number,
 *   exclusions?:Array<{kind:string, fromMs:number, toMs:number|null}>, callTsMs?:Array<number>,
 *   windowMin:number}} input
 * @returns {{progress_at:string|null, active_min:number, window_min:number, open_exclusions:string[],
 *   fire:boolean}}
 */
function noProgressVerdict(input = {}) {
  const progressAtMs = Number(input.progressAtMs);
  const nowMs = Number(input.nowMs);
  const windowMin = Number(input.windowMin);
  const exclusions = (Array.isArray(input.exclusions) ? input.exclusions : []).filter(Boolean);
  const callTsMs = Array.isArray(input.callTsMs) ? input.callTsMs : [];

  const buckets = new Set();
  if (Number.isFinite(progressAtMs) && Number.isFinite(nowMs) && nowMs > progressAtMs) {
    for (const raw of callTsMs) {
      const ts = Number(raw);
      if (!Number.isFinite(ts) || ts < progressAtMs || ts >= nowMs) continue;
      if (insideExclusion(ts, exclusions, nowMs)) continue;
      buckets.add(Math.floor(ts / MINUTE_MS));
    }
  }

  const activeMin = buckets.size;
  const openExclusions = openExclusionKinds(exclusions, nowMs);
  const fire = Number.isFinite(windowMin) && windowMin > 0
    && activeMin >= windowMin && openExclusions.length === 0;

  return {
    progress_at: Number.isFinite(progressAtMs) ? new Date(progressAtMs).toISOString() : null,
    active_min: activeMin,
    window_min: Number.isFinite(windowMin) ? windowMin : 0,
    open_exclusions: openExclusions,
    fire,
  };
}

module.exports = { MINUTE_MS, noProgressVerdict, exclusionEndMs, insideExclusion, openExclusionKinds };

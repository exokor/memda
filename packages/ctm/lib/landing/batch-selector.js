'use strict';
// lib/landing/batch-selector.js — one bounded, dependency-aware batch plan per queue snapshot.
//
// Objective: among the plans a
// bounded heuristic can construct, keep the one with the largest admissible cardinality, then the
// lower UNION obligation cost, then deterministic FIFO queue order. This is a bounded heuristic and
// is never a claim of global combinatorial optimality — nothing here enumerates subsets.
//
// Work bound (no wall clock anywhere in this module): at most 2x-capacity ROOT candidates are
// inspected (16 at the default cap of 8), and the dependency closure of a root may read FURTHER into the durable
// snapshot (a pinned dependency is never dropped for sitting past the window), but never outside it.
// The preview function is the only Git-adjacent dependency and stays an injected synchronous
// function; every plan construction draws from a shared preview memo and a shared invocation budget
// derived from the window and the batch capacity — `2 * capacity * max(lookahead, maxGroupSize)`,
// where `maxGroupSize` is the largest dependency closure considered (that is what makes the bound
// cover an oversized group, which is deliberately larger than `capacity`). Hitting the budget
// abandons that plan instead of throwing: the caller gets the best completed plan plus
// `optimizationLimited: true`, so an over-bounded optimization can never block intake.
//
// Satisfied pins (`input.satisfiedPins = [{ jobId, tip }]`): the caller's proof that an EXACT
// revision is already integrated. A dependency whose exact {jobId, tip} is pinned is satisfied — it
// is not selected, not re-integrated, and its own dependencies are not walked (they are integrated
// with it). A pin with a different tip is not satisfaction, so a missing/mismatched required pin
// defers the DEPENDENT job with a named dependency error; a child is never merged alone. Pins are
// validated strictly: malformed entries and a duplicate jobId are refused.
//
// Oversized groups: a dependency group bigger than `capacity` is never split (no prefix) and never
// mixed with independent jobs. It runs whole as the plan when it is mandatory (a same-priority job
// bypassed at least twice) or when it is the head eligible group, and the result marks it
// `oversized: { rootId, requiredCapacity }`. Otherwise it is deferred as `capacity` until it becomes
// the head, so an oversized group is never deferred forever.

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TIP = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NON_ZERO = /[1-9a-f]/;
const KINDS = ['file', 'phase'];
const PRIORITY_RANK = { normal: 0, high: 1, urgent: 2 };
const PRIORITY_NAMES = ['normal', 'high', 'urgent'];
const UNIT_CPU_SECONDS = 'cpu-seconds';
const UNIT_LOGICAL_OBLIGATIONS = 'logical-obligations';
const BLOCK_MISSING = 'missing_dependency';
const BLOCK_PIN_MISMATCH = 'pin_mismatch';
const BLOCK_CYCLE = 'dependency_cycle';
// The ordinary independent-job window is 2x the batch capacity — 16 at today's default cap of
// 8. It deliberately scales with the caller's capacity instead of being pinned at 16: a caller that
// opens a wider window (32, 64) keeps filling its own batch rather than silently shrinking to 16.
const LOOKAHEAD_FACTOR = 2;
const DEFAULT_CAPACITY = 8;
const PREVIEW_BUDGET_EXCEEDED = 'preview_budget_exceeded';
const STRATEGIES = ['fifo', 'cost', 'cardinality'];

function fail(what) {
  throw new TypeError(`batch-selector: ${what}`);
}

function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID.test(value);
}

function isTip(value) {
  return typeof value === 'string' && TIP.test(value) && NON_ZERO.test(value);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPriority(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PRIORITY_RANK, value);
}

function obligationIdentity(kind, key) {
  return `${kind}:${key}`;
}

function readCapacity(input) {
  if (!input || typeof input !== 'object') fail('input must be an object');
  const raw = input.capacity === undefined ? DEFAULT_CAPACITY : input.capacity;
  if (!Number.isSafeInteger(raw) || raw < 1) fail('capacity must be a positive safe integer');
  if (!Number.isSafeInteger(raw * 2)) fail('capacity is too large');
  return raw;
}

// `satisfiedPins` is a set: one exact tip per job id. A second entry for the same job id is
// ambiguous (which revision is integrated?) and is refused rather than silently preferred.
function readPins(raw) {
  const pins = new Map();
  if (raw === undefined || raw === null) return pins;
  if (!Array.isArray(raw)) fail('satisfiedPins must be an array');
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== 'object') fail(`satisfiedPins[${index}] must be an object`);
    if (!isSafeId(entry.jobId)) fail(`satisfiedPins[${index}]: bad jobId`);
    if (!isTip(entry.tip)) fail(`satisfiedPins[${index}]: bad tip`);
    if (pins.has(entry.jobId)) fail(`satisfiedPins: duplicate jobId ${entry.jobId}`);
    pins.set(entry.jobId, entry.tip);
  }
  return pins;
}

function copyManifest(raw) {
  if (raw === undefined || raw === null || typeof raw !== 'object') return null;
  const obligations = Array.isArray(raw.obligations)
    ? raw.obligations.map((entry) => (entry && typeof entry === 'object'
      ? { key: entry.key, kind: entry.kind, medianCpuSeconds: entry.medianCpuSeconds }
      : entry))
    : raw.obligations;
  const uncertainty = Array.isArray(raw.uncertainty) ? raw.uncertainty.slice() : raw.uncertainty;
  return { complete: raw.complete, obligations, uncertainty };
}

function readDep(raw, ownerId) {
  if (!raw || typeof raw !== 'object') fail(`${ownerId}: malformed dependency`);
  if (!isSafeId(raw.jobId)) fail(`${ownerId}: bad dependency jobId`);
  if (!isTip(raw.tip)) fail(`${ownerId}: bad dependency tip`);
  return { jobId: raw.jobId, tip: raw.tip };
}

function readJob(raw, index, seenIds) {
  if (!raw || typeof raw !== 'object') fail(`job #${index} must be an object`);
  if (!isSafeId(raw.id)) fail(`job #${index} has an invalid id`);
  if (seenIds.has(raw.id)) fail(`duplicate job id ${raw.id}`);
  seenIds.add(raw.id);
  if (!isTip(raw.tip)) fail(`${raw.id}: bad tip`);
  const revision = raw.revision === undefined ? 0 : raw.revision;
  const bypasses = raw.bypasses === undefined ? 0 : raw.bypasses;
  const priority = raw.priority === undefined ? 'normal' : raw.priority;
  if (!isCount(revision)) fail(`${raw.id}: bad revision`);
  if (!isCount(bypasses)) fail(`${raw.id}: bad bypasses`);
  if (!isPriority(priority)) fail(`${raw.id}: unknown priority`);
  const rawDeps = raw.dependsOn === undefined || raw.dependsOn === null ? [] : raw.dependsOn;
  if (!Array.isArray(rawDeps)) fail(`${raw.id}: malformed dependsOn`);
  return {
    id: raw.id,
    tip: raw.tip,
    revision,
    bypasses,
    priority,
    rank: PRIORITY_RANK[priority],
    index,
    dependsOn: rawDeps.map((dep) => readDep(dep, raw.id)),
    manifest: copyManifest(raw.manifest),
  };
}

// The snapshot is the FULL durable queue (`input.jobs`). Only the first `lookahead` roots are
// parsed here: a job past the window is parsed on demand, and only when a dependency closure
// actually reaches it, so an out-of-window row is never read (and never silently mis-classified).
function normalizeSnapshot(input) {
  const capacity = readCapacity(input);
  if (!Array.isArray(input.jobs)) fail('jobs must be an array');
  const pins = readPins(input.satisfiedPins);
  const rawJobs = input.jobs;
  const seenIds = new Set();
  const rows = [];
  for (let index = 0; index < rawJobs.length; index += 1) {
    const raw = rawJobs[index];
    if (!raw || typeof raw !== 'object') fail(`job #${index} must be an object`);
    if (!isSafeId(raw.id)) fail(`job #${index} has an invalid id`);
    if (seenIds.has(raw.id)) fail(`duplicate job id ${raw.id}`);
    seenIds.add(raw.id);
    rows.push({ id: raw.id, index, raw });
  }
  const lookahead = Math.min(capacity * LOOKAHEAD_FACTOR, rows.length);
  const byId = new Map();
  const candidates = [];
  const satisfied = [];
  for (const row of rows.slice(0, lookahead)) {
    const job = Object.freeze(readJob(row.raw, row.index, new Set()));
    byId.set(job.id, job);
    // A queued row whose EXACT revision is pinned is already integrated by the caller's own proof:
    // it is not a member of this batch and is reported as `satisfied` rather than `capacity`.
    if (pins.get(job.id) === job.tip) {
      satisfied.push(job);
      continue;
    }
    candidates.push(job);
  }
  return {
    capacity,
    lookahead,
    pins,
    rows,
    rowById: new Map(rows.map((row) => [row.id, row])),
    jobs: rows.map((row) => ({ id: row.id, index: row.index })),
    candidates,
    satisfied,
    byId,
    allIds: rows.map((row) => row.id),
    beyond: rows.slice(lookahead).map((row) => row.id),
  };
}

// Parse (once) a job outside the lookahead window. `undefined` means "not in this snapshot at all".
function loadJob(context, id) {
  const cached = context.byId.get(id);
  if (cached !== undefined) return cached;
  const row = context.rowById.get(id);
  if (row === undefined) return undefined;
  const job = Object.freeze(readJob(row.raw, row.index, new Set()));
  context.byId.set(id, job);
  return job;
}

function dependencyClosure(context, rootId) {
  const { byId, pins } = context;
  const state = new Map();
  const order = [];
  let code = null;
  let cause = null;
  const visit = (id) => {
    if (code) return;
    const mark = state.get(id);
    if (mark === 'done') return;
    if (mark === 'visiting') {
      code = BLOCK_CYCLE;
      cause = id;
      return;
    }
    state.set(id, 'visiting');
    for (const dep of byId.get(id).dependsOn) {
      if (pins.get(dep.jobId) === dep.tip) continue;
      const parent = loadJob(context, dep.jobId);
      if (!parent) {
        code = BLOCK_MISSING;
        cause = dep.jobId;
        return;
      }
      if (parent.tip !== dep.tip) {
        code = BLOCK_PIN_MISMATCH;
        cause = dep.jobId;
        return;
      }
      visit(dep.jobId);
      if (code) return;
    }
    state.set(id, 'done');
    order.push(id);
  };
  visit(rootId);
  return code ? { ok: false, code, cause, ids: [] } : { ok: true, ids: order };
}

function buildGroups(context) {
  const { candidates } = context;
  const groups = [];
  const blocked = [];
  for (const job of candidates) {
    const closure = dependencyClosure(context, job.id);
    if (!closure.ok) {
      blocked.push({ id: job.id, index: job.index, code: closure.code, cause: closure.cause });
      continue;
    }
    const ids = closure.ids;
    const priorityRank = ids.reduce((rank, id) => Math.max(rank, context.byId.get(id).rank), 0);
    groups.push({
      rootId: job.id,
      index: job.index,
      ids,
      requiredCapacity: ids.length,
      priorityRank,
      priority: PRIORITY_NAMES[priorityRank],
    });
  }
  return { groups, blocked };
}

function groupMemberIds(groups) {
  const ids = [];
  const seen = new Set();
  for (const group of groups) {
    for (const id of group.ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function readObligations(manifest) {
  if (manifest === null || typeof manifest !== 'object') return null;
  if (manifest.complete !== true) return null;
  if (!Array.isArray(manifest.obligations)) return null;
  if (manifest.uncertainty !== undefined
    && (!Array.isArray(manifest.uncertainty) || manifest.uncertainty.length > 0)) return null;
  const obligations = [];
  for (const entry of manifest.obligations) {
    if (!entry || typeof entry !== 'object') return null;
    if (typeof entry.key !== 'string' || entry.key.length === 0) return null;
    if (!KINDS.includes(entry.kind)) return null;
    const median = entry.medianCpuSeconds;
    const usable = typeof median === 'number' && Number.isFinite(median) && median >= 0;
    obligations.push({ identity: obligationIdentity(entry.kind, entry.key), median: usable ? median : null });
  }
  return obligations;
}

// Missing or incomplete manifests, and unknown CPU estimates, never become cost 0: the whole cost
// model is dropped (`null` -> deterministic FIFO) or every identity falls back to one unit of
// logical work, which is the existing, reported fallback.
function buildCostModel(context, memberIds) {
  const keysFor = new Map();
  for (const id of memberIds) {
    const obligations = readObligations(context.byId.get(id).manifest);
    if (obligations === null) return null;
    keysFor.set(id, obligations);
  }
  const weights = new Map();
  const identities = new Set();
  let allKnown = true;
  let conflicting = false;
  for (const obligations of keysFor.values()) {
    for (const { identity, median } of obligations) {
      identities.add(identity);
      if (median === null) {
        allKnown = false;
      } else if (weights.has(identity)) {
        if (weights.get(identity) !== median) conflicting = true;
      } else {
        weights.set(identity, median);
      }
    }
  }
  let sum = 0;
  for (const identity of identities) {
    const weight = weights.get(identity);
    sum += weight === undefined ? 0 : weight;
  }
  const uniform = !allKnown || conflicting || !Number.isFinite(sum);
  const table = new Map();
  for (const identity of identities) table.set(identity, uniform ? 1 : weights.get(identity));
  const costOf = (ids) => {
    const counted = new Set();
    let value = 0;
    for (const id of ids) {
      const obligations = keysFor.get(id);
      if (!obligations) throw new Error(`batch-selector: unknown job id ${id}`);
      for (const { identity } of obligations) {
        if (counted.has(identity)) continue;
        counted.add(identity);
        value += table.get(identity);
      }
    }
    return value;
  };
  return { unit: uniform ? UNIT_LOGICAL_OBLIGATIONS : UNIT_CPU_SECONDS, uniform, weights: table, keysFor, costOf };
}

function compareGroups(a, b) {
  if (a.priorityRank !== b.priorityRank) return b.priorityRank - a.priorityRank;
  return a.index - b.index;
}

function buildContext(input) {
  const context = normalizeSnapshot(input);
  const { groups, blocked } = buildGroups(context);
  context.groups = groups;
  context.blocked = blocked;
  context.blockedById = new Map(blocked.map((entry) => [entry.id, entry]));
  context.order = groups.slice().sort(compareGroups);
  context.maxGroupSize = groups.reduce((max, group) => Math.max(max, group.requiredCapacity), 1);
  context.costModel = buildCostModel(context, groupMemberIds(groups));
  return context;
}

// Shared preview memo + shared invocation budget. Hitting the budget is NOT a failure: the caller
// keeps the plans it already completed (see selectBatch), so a bounded optimization can never throw
// or block intake.
// One validator for a preview result, shared by the synchronous adapter and the async wrapper below,
// so both paths accept exactly the same shape (a thenable is never accepted: the plan heuristic is
// synchronous by construction).
function normalizePreviewResult(result) {
  if (result && typeof result.then === 'function') fail('preview must be synchronous');
  if (!result || typeof result !== 'object') fail('preview returned an invalid result');
  if (typeof result.head !== 'string' || result.head.length === 0) fail('preview head must be a non-empty string');
  if (!Array.isArray(result.conflicts)) fail('preview conflicts must be an array');
  for (const path of result.conflicts) {
    if (typeof path !== 'string' || path.length === 0) fail('preview conflicts must be non-empty strings');
  }
  return Object.freeze({ head: result.head, conflicts: Object.freeze(result.conflicts.slice()) });
}

function previewAdapter(preview, memo, bound, meter) {
  if (typeof preview !== 'function') fail('preview must be a function');
  const call = (head, job) => {
    const key = JSON.stringify([head, job.tip]);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (meter.count >= bound) {
      const error = new Error('batch-selector: preview invocation bound exhausted');
      error.code = PREVIEW_BUDGET_EXCEEDED;
      throw error;
    }
    meter.count += 1;
    const stored = normalizePreviewResult(preview(head, job));
    memo.set(key, stored);
    return stored;
  };
  return { call };
}

function previewBound(context) {
  return 2 * context.capacity * Math.max(context.lookahead, context.maxGroupSize);
}

function oldestEntry(pool) {
  let best = null;
  for (const entry of pool) {
    if (best === null || compareGroups(entry.group, best.group) < 0) best = entry;
  }
  return best;
}

function cheapestPerJob(context, pool, selected) {
  const base = context.costModel.costOf(selected);
  let best = null;
  let bestCost = 0;
  for (const entry of pool) {
    const value = (context.costModel.costOf(selected.concat(entry.fresh)) - base) / entry.fresh.length;
    const better = best === null
      || value < bestCost
      || (value === bestCost && entry.fresh.length > best.fresh.length)
      || (value === bestCost && entry.fresh.length === best.fresh.length
        && compareGroups(entry.group, best.group) < 0);
    if (better) {
      best = entry;
      bestCost = value;
    }
  }
  return best;
}

// Cardinality-first group choice: the number of NEW jobs a group contributes is compared BEFORE any
// cost, so a larger group is not rejected just because a singleton has a lower cost per job.
function largestThenCheapest(context, pool, selected) {
  let best = null;
  for (const entry of pool) {
    if (best === null) {
      best = entry;
      continue;
    }
    if (entry.fresh.length !== best.fresh.length) {
      if (entry.fresh.length > best.fresh.length) best = entry;
      continue;
    }
    if (context.costModel !== null) {
      const base = context.costModel.costOf(selected);
      const left = context.costModel.costOf(selected.concat(entry.fresh)) - base;
      const right = context.costModel.costOf(selected.concat(best.fresh)) - base;
      if (left !== right) {
        if (left < right) best = entry;
        continue;
      }
    }
    if (compareGroups(entry.group, best.group) < 0) best = entry;
  }
  return best;
}

// Fairness: within the highest remaining priority tier a group carrying a job bypassed at least
// twice is mandatory ahead of the younger optional groups.
//
// The SEED is normally the highest-priority oldest runnable group, and an older head is never
// displaced by a mandate while the mandatory group still fits beside it. It only yields when taking
// the seed would consume the whole remaining capacity and thereby EXCLUDE the mandatory group: a
// bypassed job can never be starved by an older optional head, whether the head is a single job or a
// dependency group that fills the batch.
function pickGroup(context, entries, strategy, isSeed, selected, remaining) {
  let topRank = entries[0].group.priorityRank;
  for (const entry of entries) topRank = Math.max(topRank, entry.group.priorityRank);
  const pool = entries.filter((entry) => entry.group.priorityRank === topRank);
  const mandated = pool.filter((entry) => entry.fresh.some((id) => context.byId.get(id).bypasses >= 2));
  if (isSeed) {
    const seed = oldestEntry(pool);
    if (mandated.length === 0) return seed;
    const mandatory = oldestEntry(mandated);
    const fitsBesideSeed = mandatory.fresh.length <= remaining - seed.fresh.length;
    return fitsBesideSeed ? seed : mandatory;
  }
  const eligible = mandated.length > 0 ? mandated : pool;
  if (strategy === 'cost') return cheapestPerJob(context, eligible, selected);
  if (strategy === 'cardinality') return largestThenCheapest(context, eligible, selected);
  return oldestEntry(eligible);
}

// Highest-priority/FIFO oversized group (a dependency group that does not fit `capacity` in one
// piece): mandatory when it carries a job bypassed at least twice, otherwise only when it is the
// head eligible group. `null` means no group has to run oversized for this plan.
function chooseOversizedGroup(context) {
  const { groups, capacity } = context;
  const oversized = groups.filter((group) => group.requiredCapacity > capacity);
  if (oversized.length === 0) return null;
  const topRank = groups.reduce((rank, group) => Math.max(rank, group.priorityRank), 0);
  const tier = groups.filter((group) => group.priorityRank === topRank);
  const head = oldestEntry(tier.map((group) => ({ group })));
  if (head !== null && head.group.requiredCapacity > capacity) {
    return { group: head.group, fresh: head.group.ids.slice() };
  }
  const mandated = oversized
    .filter((group) => group.priorityRank === topRank)
    .sort(compareGroups)
    .find((group) => group.ids.some((id) => context.byId.get(id).bypasses >= 2));
  if (mandated !== undefined) return { group: mandated, fresh: mandated.ids.slice() };
  return null;
}

function attemptGroup(context, call, group, fresh, head) {
  let tempHead = head;
  for (const id of fresh) {
    const result = call(tempHead, context.byId.get(id));
    if (result.conflicts.length > 0) {
      return { hit: { id, head: tempHead, paths: result.conflicts }, head: tempHead };
    }
    tempHead = result.head;
  }
  return { hit: null, head: tempHead };
}

function recordConflict(conflicts, group, hit) {
  const record = { head: hit.head, paths: hit.paths.slice() };
  conflicts.set(group.rootId, record);
  if (!conflicts.has(hit.id)) conflicts.set(hit.id, { head: hit.head, paths: hit.paths.slice() });
}

function construct(context, call, strategy) {
  const { capacity } = context;
  const attempted = new Set();
  const selected = [];
  const selectedSet = new Set();
  const conflicts = new Map();
  let head = null;
  // The oversized decision is taken BEFORE any ordinary member is picked, so an oversized group is
  // never mixed with independent jobs and is never selected as a prefix.
  const forced = chooseOversizedGroup(context);
  if (forced !== null) {
    attempted.add(forced.group.rootId);
    const attempt = attemptGroup(context, call, forced.group, forced.fresh, head);
    if (attempt.hit === null) {
      return {
        strategy,
        selected: forced.group.ids.slice(),
        conflicts,
        oversized: { rootId: forced.group.rootId, requiredCapacity: forced.group.requiredCapacity },
      };
    }
    recordConflict(conflicts, forced.group, attempt.hit);
  }
  while (selected.length < capacity) {
    const remaining = capacity - selected.length;
    const entries = [];
    for (const group of context.order) {
      if (attempted.has(group.rootId)) continue;
      if (group.requiredCapacity > capacity) continue;
      const fresh = group.ids.filter((id) => !selectedSet.has(id));
      if (fresh.length === 0 || fresh.length > remaining) continue;
      entries.push({ group, fresh });
    }
    if (entries.length === 0) break;
    const entry = pickGroup(context, entries, strategy, selected.length === 0, selected, remaining);
    const attempt = attemptGroup(context, call, entry.group, entry.fresh, head);
    attempted.add(entry.group.rootId);
    if (attempt.hit !== null) {
      recordConflict(conflicts, entry.group, attempt.hit);
      continue;
    }
    for (const id of entry.fresh) {
      selected.push(id);
      selectedSet.add(id);
    }
    head = attempt.head;
  }
  return { strategy, selected, conflicts, oversized: null };
}

function planCost(context, plan) {
  return context.costModel === null ? null : context.costModel.costOf(plan.selected);
}

function lexicographicallyEarlier(context, left, right) {
  const a = left.selected.map((id) => context.byId.get(id).index);
  const b = right.selected.map((id) => context.byId.get(id).index);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

// Ranking: largest admissible cardinality, then lower UNION cost, then deterministic FIFO
// order. Ties keep the earlier plan, so a fully tied queue always resolves to the FIFO plan.
function choosePlan(context, plans) {
  let best = plans[0];
  for (let index = 1; index < plans.length; index += 1) {
    const plan = plans[index];
    if (plan.selected.length !== best.selected.length) {
      if (plan.selected.length > best.selected.length) best = plan;
      continue;
    }
    const left = planCost(context, plan);
    const right = planCost(context, best);
    if (left !== null && right !== null && left !== right) {
      if (left < right) best = plan;
      continue;
    }
    if (lexicographicallyEarlier(context, plan, best)) best = plan;
  }
  return best;
}

function classifyDeferred(context, winner) {
  const selectedSet = new Set(winner.selected);
  const beyond = new Set(context.beyond);
  const groupByRoot = new Map(context.groups.map((group) => [group.rootId, group]));
  const satisfied = new Set(context.satisfied.map((job) => job.id));
  const deferred = [];
  for (const row of context.jobs) {
    if (selectedSet.has(row.id)) continue;
    const blocked = context.blockedById.get(row.id);
    if (blocked !== undefined) {
      deferred.push({ id: row.id, reason: 'dependency_blocked', code: blocked.code, cause: blocked.cause });
    } else if (satisfied.has(row.id)) {
      deferred.push({ id: row.id, reason: 'satisfied', tip: context.byId.get(row.id).tip });
    } else if (beyond.has(row.id)) {
      deferred.push({ id: row.id, reason: 'lookahead' });
    } else if (winner.conflicts.has(row.id)) {
      const conflict = winner.conflicts.get(row.id);
      deferred.push({ id: row.id, reason: 'conflict', head: conflict.head, paths: conflict.paths.slice() });
    } else if (groupByRoot.has(row.id) && groupByRoot.get(row.id).requiredCapacity > context.capacity) {
      deferred.push({ id: row.id, reason: 'capacity', requiredCapacity: groupByRoot.get(row.id).requiredCapacity });
    } else {
      deferred.push({ id: row.id, reason: 'capacity' });
    }
  }
  return deferred;
}

// Only a candidate that is otherwise admissible is "bypassed": a conflict, a dependency error or an
// oversized group is a typed refusal, not a fairness debt.
function collectBypassed(context, winner) {
  const selectedSet = new Set(winner.selected);
  const groupByRoot = new Map(context.groups.map((group) => [group.rootId, group]));
  const oversized = (id) => {
    const group = groupByRoot.get(id);
    return group !== undefined && group.requiredCapacity > context.capacity;
  };
  const bypassed = [];
  for (const job of context.candidates) {
    if (selectedSet.has(job.id)) continue;
    if (context.blockedById.has(job.id)) continue;
    if (winner.conflicts.has(job.id)) continue;
    if (oversized(job.id)) continue;
    const later = winner.selected.some((id) => {
      const other = context.byId.get(id);
      return other.index > job.index && other.rank === job.rank;
    });
    if (later) bypassed.push(job.id);
  }
  return bypassed;
}

function selectBatch(input) {
  const context = buildContext(input);
  const memo = new Map();
  const meter = { count: 0 };
  const bound = previewBound(context);
  const adapter = previewAdapter(input.preview, memo, bound, meter);
  const plans = [];
  let optimizationLimited = false;
  for (const strategy of STRATEGIES) {
    if (strategy === 'cost' && context.costModel === null) continue;
    try {
      plans.push(construct(context, adapter.call, strategy));
    } catch (error) {
      if (error && error.code === PREVIEW_BUDGET_EXCEEDED) {
        optimizationLimited = true;
        continue;
      }
      throw error;
    }
  }
  if (plans.length === 0) {
    plans.push({ strategy: 'none', selected: [], conflicts: new Map(), oversized: null });
  }
  const winner = choosePlan(context, plans);
  const cost = context.costModel === null
    ? null
    : { unit: context.costModel.unit, value: context.costModel.costOf(winner.selected) };
  return {
    selected: winner.selected.slice(),
    deferred: classifyDeferred(context, winner),
    strategy: winner.strategy,
    cost,
    previewCount: meter.count,
    previewBound: bound,
    bypassed: collectBypassed(context, winner),
    oversized: winner.oversized,
    optimizationLimited,
  };
}

// The ASYNC preview adapter. `selectBatch` itself stays exactly as it is — synchronous, pure,
// and the only place the plan heuristic lives. This wrapper resolves its previews for real, without
// duplicating a line of that heuristic: the pure computation runs against a memo-backed preview that
// throws a PRIVATE sentinel the first time it meets an unknown `head + tip` pair; the wrapper awaits
// the caller's real preview for that ONE pair, validates and memoizes the result, and re-runs the
// pure computation. Only the sentinel is caught, so every other error — the selector's own
// `PREVIEW_BUDGET_EXCEEDED`, a source rejection, a malformed result — propagates.
//
// The shared budget is the selector's own `previewBound(context)`: at most that many REAL preview
// effects happen, each pair at most once, and when the budget is spent the callback throws the
// existing PREVIEW_BUDGET_EXCEEDED so the selector keeps its best completed plan and reports
// `optimizationLimited` instead of failing. `previewCount` is the number of effects actually
// performed, never the last replay's internal count.
const NEEDS_PREVIEW = 'batch_selector_needs_preview';

async function selectBatchAsync(input) {
  if (!input || typeof input !== 'object') fail('input must be an object');
  if (typeof input.preview !== 'function') fail('preview must be a function');
  const context = buildContext(input);
  const bound = previewBound(context);
  const memo = new Map();
  let effects = 0;
  const preview = (head, job) => {
    const key = JSON.stringify([head, job.tip]);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (effects >= bound) {
      const error = new Error('batch-selector: preview invocation bound exhausted');
      error.code = PREVIEW_BUDGET_EXCEEDED;
      throw error;
    }
    const error = new Error(`batch-selector: preview ${key} is not resolved yet`);
    error.code = NEEDS_PREVIEW;
    error.key = key;
    error.head = head;
    error.job = job;
    throw error;
  };
  for (;;) {
    let plan = null;
    let pending = null;
    try {
      plan = selectBatch({ ...input, preview });
    } catch (error) {
      if (!error || error.code !== NEEDS_PREVIEW) throw error;
      pending = error;
    }
    if (plan !== null) return { ...plan, previewCount: effects };
    // eslint-disable-next-line no-await-in-loop -- exactly one real preview effect per unresolved
    // pair, in the selector's own order; the loop is bounded by `bound` and awaits nothing else.
    const result = await input.preview(pending.head, pending.job);
    memo.set(pending.key, normalizePreviewResult(result));
    effects += 1;
  }
}

module.exports = { selectBatch, selectBatchAsync };

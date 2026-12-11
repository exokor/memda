'use strict';

// Observational evidence: immutable batch-selection snapshots plus pure replay accounting.
// Pure by design - no filesystem, no process, no clock, no randomness - so the same rows replay
// to the same numbers anywhere. Everything returned here is a fresh copy of its inputs.

const SELECTION_EVENT = 'batch-selection';
const SELECTION_CONTRACT = 2;
const SELECTION_SCHEMA_VERSION = 1;

const UNIT_CPU_SECONDS = 'cpu-seconds';
const UNIT_LOGICAL_OBLIGATIONS = 'logical-obligations';

const EXECUTED_GATE = 'executed';
const UNEXECUTED_GATES = new Set(['cached', 'not-run']);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function entryOf(collection, id) {
  if (collection instanceof Map) return collection.get(id);
  if (isObject(collection) && Object.hasOwn(collection, id)) return collection[id];
  return undefined;
}

function hasEntry(collection, id) {
  if (collection instanceof Map) return collection.has(id);
  return isObject(collection) && Object.hasOwn(collection, id);
}

function copyIds(values, label) {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`);
  const seen = new Set();
  return values.map((value) => {
    if (!isNonEmptyString(value)) throw new TypeError(`${label} entries must be non-empty job ids`);
    if (seen.has(value)) throw new TypeError(`${label} repeats job id ${value}`);
    seen.add(value);
    return value;
  });
}

// A dependency group larger than the batch capacity is integrated WHOLE, so a selection
// may exceed `capacity` - but only against the selector's own proof, never against a caller's bare
// claim. The declared required capacity must EQUAL the exact number of selected jobs and its root
// must be one of them; a proof that does not describe this exact selection (too small to be
// oversized, the wrong count, a root outside the selection, or a malformed record) is refused.
// Nothing is derived from the selection, so no caller can widen the capacity by asserting a number.
function readOversizedProof(raw, capacity, selectedIds, selected) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) throw new TypeError('oversized must be an object with rootId and requiredCapacity');
  if (!isNonEmptyString(raw.rootId)) throw new TypeError('oversized.rootId must be a non-empty job id');
  if (!Number.isSafeInteger(raw.requiredCapacity) || raw.requiredCapacity <= 0) {
    throw new TypeError('oversized.requiredCapacity must be a positive safe integer');
  }
  if (raw.requiredCapacity <= capacity) {
    throw new TypeError('oversized.requiredCapacity must be larger than capacity');
  }
  if (raw.requiredCapacity !== selectedIds.length) {
    throw new TypeError('oversized.requiredCapacity must equal the number of selected jobs');
  }
  if (!selected.has(raw.rootId)) {
    throw new TypeError(`oversized.rootId ${raw.rootId} is not one of the selected jobs`);
  }
  return { rootId: raw.rootId, requiredCapacity: raw.requiredCapacity };
}

// Dependencies keep only the two fields the evidence contract names, never the whole job record.
function copyDependencies(dependencies) {
  if (!Array.isArray(dependencies)) return [];
  return dependencies.map((dependency) => {
    if (isNonEmptyString(dependency)) return { jobId: dependency, tip: null };
    const source = isObject(dependency) ? dependency : {};
    return {
      jobId: isNonEmptyString(source.jobId) ? source.jobId : null,
      tip: typeof source.tip === 'string' ? source.tip : null
    };
  });
}

function copyConflictPreview(conflictPreview) {
  if (!isObject(conflictPreview)) return null;
  const paths = conflictPreview.paths === undefined ? [] : conflictPreview.paths;
  if (!Array.isArray(paths)) throw new TypeError('conflictPreview.paths must be an array');
  return {
    base: typeof conflictPreview.base === 'string' ? conflictPreview.base : null,
    paths: paths.map((entry) => {
      if (!isNonEmptyString(entry)) {
        throw new TypeError('conflictPreview.paths entries must be non-empty strings');
      }
      return entry;
    })
  };
}

// A preview only means a conflict when it actually lists paths, exactly as the real overlap check
// reads it: an absent or empty paths array is not a conflict.
function hasConflictPaths(job) {
  if (!isObject(job.conflictPreview)) return false;
  const paths = job.conflictPreview.paths;
  return Array.isArray(paths) && paths.length > 0;
}

function candidateSnapshot(id, job, disposition) {
  return {
    id,
    tip: typeof job.tip === 'string' ? job.tip : null,
    priority: typeof job.priority === 'string' ? job.priority : null,
    state: typeof job.state === 'string' ? job.state : null,
    revision: Number.isInteger(job.revision) ? job.revision : null,
    dependsOn: copyDependencies(job.dependsOn),
    conflictPreview: copyConflictPreview(job.conflictPreview),
    disposition
  };
}

// The old scheduler's classification, in its own order: selected first, excluded next, anything
// not runnable is held, and only a runnable candidate met before the batch filled was a conflict.
function dispositionFor(id, job, context) {
  if (context.selected.has(id)) return 'selected';
  if (context.excluded.has(id)) return 'excluded';
  if (!context.runnable.has(id)) return 'held';
  if (hasConflictPaths(job) && context.selectedCount < context.capacity) return 'conflict';
  return 'capacity';
}

function buildSelectionEvidence(input) {
  if (!isObject(input)) throw new TypeError('selection evidence input must be an object');
  if (!isNonEmptyString(input.selectionId)) {
    throw new TypeError('selectionId must be a non-empty string');
  }
  if (!Number.isSafeInteger(input.attempt) || input.attempt <= 0) {
    throw new TypeError('attempt must be a positive safe integer');
  }
  if (!(input.targetTip === null || typeof input.targetTip === 'string')) {
    throw new TypeError('targetTip must be null or a string');
  }
  if (!Number.isSafeInteger(input.capacity) || input.capacity <= 0) {
    throw new TypeError('capacity must be a positive safe integer');
  }
  if (!isObject(input.jobsById) && !(input.jobsById instanceof Map)) {
    throw new TypeError('jobsById must map a job id to its job');
  }
  // The planner's own cost, in MILLISECONDS (`tools/test-plan.js`'s `plannerMs`). Absent or
  // null = UNKNOWN and stays null — never 0, which would read as "planning was free" — and a value that
  // is not a finite non-negative number is a caller bug, not a silently dropped sample.
  const plannerMs = input.plannerMs === undefined || input.plannerMs === null ? null : input.plannerMs;
  if (plannerMs !== null && !isFiniteSeconds(plannerMs)) {
    throw new TypeError('plannerMs must be a finite non-negative number of milliseconds, or null');
  }

  const order = copyIds(input.order, 'order');
  const selectedIds = copyIds(input.selected, 'selected');
  const runnable = new Set(copyIds(input.runnable, 'runnable'));
  const excluded = new Set(copyIds(input.excluded, 'excluded'));
  const selected = new Set(selectedIds);
  const orderSet = new Set(order);

  for (const id of order) {
    if (!hasEntry(input.jobsById, id)) throw new TypeError(`order references unknown job ${id}`);
    const entry = entryOf(input.jobsById, id);
    if (!isObject(entry) || entry.id !== id) {
      throw new TypeError(`job ${id} does not match its map key`);
    }
  }
  // The capacity ceiling is only lifted by the proof above: an over-capacity selection with no proof
  // (or with a proof that does not describe it exactly) keeps the original refusal.
  const oversized = readOversizedProof(input.oversized, input.capacity, selectedIds, selected);
  if (selectedIds.length > input.capacity && oversized === null) {
    throw new TypeError('selected must not exceed capacity');
  }
  for (const id of selectedIds) {
    if (!orderSet.has(id)) throw new TypeError(`selected references job ${id} outside the order`);
    if (!runnable.has(id)) throw new TypeError(`selected job ${id} is not runnable`);
    if (excluded.has(id)) throw new TypeError(`selected job ${id} is also excluded`);
  }

  const context = { selected, excluded, runnable, capacity: input.capacity, selectedCount: 0 };
  const candidates = order.map((id) => {
    const raw = entryOf(input.jobsById, id);
    const job = isObject(raw) ? raw : {};
    if (selected.has(id)) context.selectedCount += 1;
    return candidateSnapshot(id, job, dispositionFor(id, job, context));
  });

  return {
    contract: SELECTION_CONTRACT,
    event: SELECTION_EVENT,
    schemaVersion: SELECTION_SCHEMA_VERSION,
    selectionId: input.selectionId,
    attempt: input.attempt,
    targetTip: input.targetTip,
    capacity: input.capacity,
    candidates,
    selected: selectedIds.slice(),
    // Present only for an admitted oversized group, so every existing row is byte-identical.
    ...(oversized === null ? {} : { oversized }),
    policyDigest: null,
    // The planner cost is PERSISTED with the row it produced, instead of being computed
    // and dropped (`tools/test-plan.js` returns `plannerMs`; nothing wrote it down). `plannerMs` is the
    // measured value in milliseconds and `plannerCpuSeconds` is the same number in the SECONDS its own
    // field name promises — derived, so the two can never disagree — and both stay `null` when nobody
    // measured one (a run whose planner did not report, or a row written before this change).
    plannerMs,
    plannerCpuSeconds: plannerMs === null ? null : plannerMs / 1000
  };
}

function isBatchRow(row) {
  return isObject(row) && row.event === 'batch' && isNonEmptyString(row.batchId);
}

// The data a batch row is compared on: only rows that agree on all of it are the same outcome.
function canonicalBatchPayload(row) {
  return JSON.stringify([
    row.gateSeconds === undefined ? null : row.gateSeconds,
    row.verdict === undefined ? null : row.verdict,
    row.gateExecution === undefined ? null : row.gateExecution,
    row.at === undefined ? null : row.at,
    row.timestamp === undefined ? null : row.timestamp,
    Array.isArray(row.members) ? row.members : []
  ]);
}

// Legacy rows carry no attempt, and a shared batchId is NOT an identity: the bisection pass
// rewrites the same id with other members and a later timestamp. Only an exact-equivalent row
// collapses, so the legacy key is the relevant data itself.
function legacyRowKey(row) {
  return `${row.batchId}:${canonicalBatchPayload(row)}`;
}

function batchRowKey(row) {
  if (Number.isSafeInteger(row.attempt)) return `attempt:${row.batchId}:${row.attempt}`;
  return `legacy:${legacyRowKey(row)}`;
}

// gateCount counts recorded gate outcomes, not measured test process invocations. Only an
// explicit gateExecution:'executed' is an execution; 'cached'/'not-run' are recognised and
// excluded; anything else (including a legacy row with no marker) is unknown.
function summarizeBatchEvidence(rows) {
  if (!Array.isArray(rows)) throw new TypeError('summarizeBatchEvidence expects an array of rows');
  const seen = new Map();
  const summary = {
    gateCount: 0,
    executedGateCount: 0,
    unknownExecutionCount: 0,
    memberOccurrences: 0,
    knownGateSeconds: 0,
    unknownGateSecondsCount: 0
  };

  for (const row of rows) {
    if (!isBatchRow(row)) continue;
    const key = batchRowKey(row);
    const payload = canonicalBatchPayload(row);
    if (seen.has(key)) {
      if (seen.get(key) !== payload) {
        throw new TypeError(`batch ${key} is recorded twice with different data`);
      }
      continue;
    }
    seen.set(key, payload);
    summary.gateCount += 1;
    if (row.gateExecution === EXECUTED_GATE) summary.executedGateCount += 1;
    else if (!UNEXECUTED_GATES.has(row.gateExecution)) summary.unknownExecutionCount += 1;
    if (Array.isArray(row.members)) summary.memberOccurrences += row.members.length;
    if (isFiniteSeconds(row.gateSeconds)) summary.knownGateSeconds += row.gateSeconds;
    else summary.unknownGateSecondsCount += 1;
  }

  return summary;
}

function normalizeSnapshot(snapshot) {
  if (!isObject(snapshot) || !Array.isArray(snapshot.candidates)) {
    throw new TypeError('selection snapshot must carry a candidates array');
  }
  const byId = new Map();
  for (const candidate of snapshot.candidates) {
    if (!isObject(candidate) || !isNonEmptyString(candidate.id)) {
      throw new TypeError('snapshot candidates must carry a non-empty id');
    }
    if (byId.has(candidate.id)) throw new TypeError(`snapshot repeats candidate ${candidate.id}`);
    byId.set(candidate.id, {
      id: candidate.id,
      tip: typeof candidate.tip === 'string' ? candidate.tip : null
    });
  }
  return byId;
}

function normalizeAlternatives(alternatives, byId) {
  if (!Array.isArray(alternatives)) throw new TypeError('alternatives must be an array');
  return alternatives.map((alternative) => {
    if (!isObject(alternative) || !isNonEmptyString(alternative.name)) {
      throw new TypeError('each alternative needs a non-empty name');
    }
    const members = copyIds(alternative.members, `alternative ${alternative.name} members`);
    if (members.length === 0) throw new TypeError(`alternative ${alternative.name} has no members`);
    for (const id of members) {
      if (!byId.has(id)) {
        throw new TypeError(`alternative ${alternative.name} references unknown job ${id}`);
      }
    }
    return { name: alternative.name, members };
  });
}

function resolveManifest(manifests, candidate) {
  if (!isNonEmptyString(candidate.tip)) {
    return { usable: false, reason: `candidate ${candidate.id} carries no tip to bind a manifest to` };
  }
  const manifest = entryOf(manifests, candidate.id);
  if (!isObject(manifest)) return { usable: false, reason: `no manifest for ${candidate.id}` };
  if (manifest.complete !== true) {
    return { usable: false, reason: `manifest for ${candidate.id} is incomplete` };
  }
  if (!isNonEmptyString(manifest.tip) || manifest.tip !== candidate.tip) {
    return { usable: false, reason: `manifest for ${candidate.id} is bound to another tip` };
  }
  if (!Array.isArray(manifest.obligations)) {
    return { usable: false, reason: `manifest for ${candidate.id} lists no obligations` };
  }
  return { usable: true, obligations: manifest.obligations };
}

// One global verdict for the whole call: CPU seconds are only usable when every obligation that
// is actually compared has a finite, non-negative, consistent median. Otherwise every computable
// alternative drops to logical obligation counts (uniform fallback, never a mixed unit).
function fallbackReasonFor(plans) {
  const observed = new Map();
  let reason = null;
  for (const plan of plans) {
    if (plan.unusableReason !== null) continue;
    for (const observation of plan.observations) {
      if (!isFiniteSeconds(observation.median)) {
        if (reason === null) reason = `obligation ${observation.key} has no comparable median cpu seconds`;
        continue;
      }
      const seenValue = observed.get(observation.key);
      if (seenValue === undefined) observed.set(observation.key, observation.median);
      else if (seenValue !== observation.median && reason === null) {
        reason = `obligation ${observation.key} is measured with inconsistent median cpu seconds`;
      }
    }
  }
  return reason;
}

function compareSelectionWork(snapshot, alternatives, manifests) {
  const byId = normalizeSnapshot(snapshot);
  const normalized = normalizeAlternatives(alternatives, byId);
  if (!isObject(manifests) && !(manifests instanceof Map)) {
    throw new TypeError('manifests must map a job id to its manifest');
  }

  const plans = normalized.map((alternative) => {
    const keys = new Set();
    const observations = [];
    let unusableReason = null;
    for (const id of alternative.members) {
      const resolution = resolveManifest(manifests, byId.get(id));
      if (!resolution.usable) {
        unusableReason = resolution.reason;
        break;
      }
      for (const obligation of resolution.obligations) {
        if (!isObject(obligation) || !isNonEmptyString(obligation.key)) {
          throw new TypeError(`manifest for ${id} has an obligation without a key`);
        }
        keys.add(obligation.key);
        // Every reading is kept, even a repeat of the same key inside one alternative, so a
        // mismatch or an unknown cannot be erased by whichever member was read last.
        observations.push({
          key: obligation.key,
          median: obligation.medianCpuSeconds === undefined ? null : obligation.medianCpuSeconds
        });
      }
    }
    return {
      name: alternative.name,
      memberCount: alternative.members.length,
      keys,
      observations,
      unusableReason
    };
  });

  const fallbackReason = fallbackReasonFor(plans);

  return plans.map((plan) => {
    if (plan.unusableReason !== null) {
      return {
        name: plan.name,
        memberCount: plan.memberCount,
        estimate: { unit: null, value: null, reason: plan.unusableReason }
      };
    }
    if (fallbackReason !== null) {
      return {
        name: plan.name,
        memberCount: plan.memberCount,
        estimate: { unit: UNIT_LOGICAL_OBLIGATIONS, value: plan.keys.size, reason: fallbackReason }
      };
    }
    let total = 0;
    const counted = new Set();
    for (const observation of plan.observations) {
      if (counted.has(observation.key)) continue;
      counted.add(observation.key);
      total += observation.median;
    }
    return {
      name: plan.name,
      memberCount: plan.memberCount,
      estimate: { unit: UNIT_CPU_SECONDS, value: total, reason: null }
    };
  });
}

module.exports = { buildSelectionEvidence, summarizeBatchEvidence, compareSelectionWork };

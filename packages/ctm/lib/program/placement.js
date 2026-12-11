'use strict';

// WHERE a lane runs. PURE — no clock, no I/O, no handle: the caller hands in the machine facts it
// already holds and gets a decision it can store verbatim ("Sessions are never moved after
// placement", so the recorded score IS the audit trail).
//
// The rule, exactly: FILTER first, then SCORE.
//
//   Filter (a machine is infeasible the moment one check fails — the Kubernetes scheduling-framework
//   shape cited: "if any filter plugin marks the node as infeasible, the remaining plugins
//   will not be called"):
//     1. machine health OK                     -> otherwise `unhealthy`
//     2. harness installed                     -> otherwise `harness_missing`
//     3. harness authenticated                 -> otherwise `harness_unauthed`
//     4. the lane repository present           -> otherwise `repo_missing`
//     5. charter machines allow-list           -> otherwise `not_allowed`
//
//   Score (from the LATEST host sample, lib/host-stats.js's `latest()`):
//     0.5·(1 − min(1, load1/cores)) + 0.3·(1 − memUsedBytes/memTotalBytes)
//       + 0.2·(1 − min(1, tasks.running/8)) − 0.25·[machine ∈ placement.prefer_not]
//
//   Ties -> the machine carrying fewer program lanes (fewest first), then the machine's position in
//   the input list, so the same input always produces the same choice.
//
// The weights are frozen constants recorded with EVERY placement (placement.scores), which is what
// makes them recalibratable later without rewriting history.
//
// v1 PRODUCTION passes ONE machine: the local one (see lib/api/programs.js). The function is written
// for N machines anyway — the box-relay placement must not need a rewrite here.

const PLACEMENT_WEIGHTS = Object.freeze({
  load: 0.5,
  mem: 0.3,
  tasks: 0.2,
  preferNotPenalty: 0.25,
  tasksSaturation: 8,
});

// Remote-lane placement: the weights N-machine
// placement scores with. `slots` is the new term — the fraction of this host's test slots still free
// (`testSlots.free / max(1, testSlots.capacity)`), which is what tells an EM that one host's
// slots are full while another sits idle. The v1 weights above stay frozen and keep scoring every
// earlier caller byte for byte (`placeLane`), so the recorded history keeps its own arithmetic
// (placement.js:25-27's "the recorded score IS the audit trail"); only `choosePlacement` writes v2.
// An unknown `testSlots` (a machine whose probe could not read the broker) scores a NEUTRAL 0.5, never
// as "saturated" — an unread fact is never silently read as a bad one.
const PLACEMENT_WEIGHTS_V2 = Object.freeze({
  load: 0.4,
  mem: 0.25,
  tasks: 0.15,
  slots: 0.2,
  preferNotPenalty: 0.25,
  tasksSaturation: 8,
});

// The filter reason vocabulary. Closed on purpose: a caller that cannot name why a machine was
// dropped has not implemented the rule.
const FILTER_REASONS = Object.freeze({
  UNHEALTHY: 'unhealthy',
  HARNESS_MISSING: 'harness_missing',
  HARNESS_UNAUTHED: 'harness_unauthed',
  REPO_MISSING: 'repo_missing',
  NOT_ALLOWED: 'not_allowed',
  // The box+provider
  // pair has an OPEN usage-limit episode, so a new lane placed there would land straight on the limit.
  // The pair is matched on `machineId` + `providerId` ALONE — this module never guesses a provider from
  // a harness name (the episodes' `providerId` is the adapter id, not the harness name).
  USAGE_LIMIT: 'usage_limit',
  // The box did not answer its `program.lane_probe` (or answered a failure), so the
  // home has no facts to place on. Distinct from `unhealthy` (a machine that ANSWERED, and said it is
  // not serving): `unreachable` carries the probe's own `probe_code`.
  UNREACHABLE: 'unreachable',
  // A REMOTE machine that cannot land this repo — its landing role is neither the
  // integrator nor a mirror that forwards over the pool link, so a lane placed there could never land.
  // Local machines are never judged by this filter (their landing is this hub's own business).
  LANDING_UNCONFIGURED: 'landing_unconfigured',
  // A REMOTE machine whose plugin set differs from the home's (`matchesHome === false`).
  // Only a positive mismatch excludes: `true` (a match) and `null` (the probe could not compare) both pass.
  PLUGINS_DIFFER: 'plugins_differ',
});

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  if (numeric < 0) return 0;
  if (numeric > 1) return 1;
  return numeric;
}

/** A repo entry is a path string, or an object carrying one (`{root}` / `{path}`). '' when neither. */
function repoPathOf(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object') {
    const root = entry.root === undefined ? entry.path : entry.root;
    return nonEmptyString(root) ? String(root).trim() : '';
  }
  return '';
}

/** Trailing slashes (but never the root `/`) are noise: `/a/b/` and `/a/b` name one checkout. */
function normalizeRepoPath(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  const trimmed = text.replace(/\/+$/, '');
  return trimmed || '/';
}

/**
 * The charter's machines allow-list (the fifth filter). An absent/empty list allows every machine; a
 * non-empty list allows only the machines it names. Accepts ids (`'box-a'`) or rows (`{id}`); an
 * entry may name a machine's `id`, its pool `instanceId`, or its display `name` (see machineAllowed).
 *
 * `''` is a NAME, not a blank: a charter may write `"machines": ["", "box-a"]`, where `''` is
 * the hub — so `[""]` really means "the hub only" and is an allow-list of length 1.
 * @returns {string[]} the allowed machine entries, [] when the charter names none
 */
function charterMachineAllowList(charter) {
  const raw = charter && Array.isArray(charter.machines) ? charter.machines : [];
  const out = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      out.push(entry.trim());
      continue;
    }
    if (entry && typeof entry === 'object' && entry.id !== undefined) out.push(String(entry.id).trim());
  }
  return out;
}

/** Filters 2 AND 3: the harness must be both installed and authenticated on this machine. */
function harnessFilterReason(machine, harness) {
  const bucket = machine && machine.harnesses && typeof machine.harnesses === 'object' ? machine.harnesses[harness] : null;
  if (!bucket || typeof bucket !== 'object') return FILTER_REASONS.HARNESS_MISSING;
  if (bucket.installed !== true) return FILTER_REASONS.HARNESS_MISSING;
  if (bucket.authed !== true) return FILTER_REASONS.HARNESS_UNAUTHED;
  return null;
}

/**
 * Does the charter allow-list (the fifth filter) admit this machine? An entry matches when it equals the
 * machine's `id`, its pool `instanceId`, or its display `name` — trimmed, and for `name` also
 * case-insensitively, because a charter writes host labels the way a human types them (for example
 * `"machines": ["", "box-a", "laptop-b"]`) while instance ids have the
 * `ctm-<host>-<port>` form (`packages/shared/host-identity.js`). `''` is still a NAME: it equals the local
 * machine's `id` (`''` = the hub), so `[""]` keeps meaning "the hub only".
 */
function machineAllowed(machine, allowList) {
  const id = String(machine.id == null ? '' : machine.id).trim();
  const instanceId = machine.instanceId == null ? '' : String(machine.instanceId).trim();
  const name = machine.name == null ? '' : String(machine.name).trim();
  const nameLower = name.toLowerCase();
  return allowList.some((entry) => {
    const wanted = String(entry).trim();
    if (wanted === id || (instanceId !== '' && wanted === instanceId)) return true;
    return nameLower !== '' && wanted.toLowerCase() === nameLower;
  });
}

/**
 * Does this machine's PROVIDER have an open usage-limit episode? The caller hands over the
 * episodes its own box already knows (`{machineId, providerId, open, disprovedAtMs}` — `open:false` never
 * excludes, and a positive `disprovedAtMs` — a successful turn end AFTER the episode's fact — makes the
 * episode stop excluding too), so this module stays pure and provider-neutral. `providerId` is
 * REQUIRED: without it (or with no episode list) nothing is excluded, because a harness name is not a
 * provider id and this module will not guess.
 *
 * The match is an identity SET, not one string — the candidate's non-empty `id` and
 * non-empty `instanceId` — and an episode must name a real box (non-empty, not `unknown`) that is in it.
 * A candidate with neither field is never excluded. Box + provider scope is unchanged; only the
 * `''`-equals-everything accident is gone.
 */
function usageLimitFilterReason(machine, providerId, openEpisodes) {
  if (!providerId || !Array.isArray(openEpisodes) || !openEpisodes.length) return null;
  // A candidate is identified by ITS OWN non-empty `id` and non-empty `instanceId` —
  // the same two fields the charter allow-list above already reads. A candidate with neither (e.g. a
  // machine the reader could not name) is a machine whose identity is UNKNOWN: it is never excluded,
  // because an unknown id must never be read as the hub's `''`.
  const identities = machineIdentitySet(machine);
  if (!identities.size) return null;
  const hit = openEpisodes.some((one) => one && one.open !== false
    // A positive `disprovedAtMs` (a successful turn end AFTER the episode's fact) stops excluding.
    && !(Number(one.disprovedAtMs) > 0)
    // An episode whose own `machineId` is empty or `unknown` names no box and never excludes one.
    && episodeMachineIdentity(one) !== ''
    && identities.has(episodeMachineIdentity(one))
    && String(one.providerId || '') === String(providerId));
  return hit ? FILTER_REASONS.USAGE_LIMIT : null;
}

/**
 * The identity VALUES a placement candidate answers to — its non-empty `id` and its
 * non-empty `instanceId` (the same spellings `machineAllowed` above reads). `''` is never an identity
 * here: it is the hub's NAME, and reading it as a match is exactly the incident. Module-level
 * so `usageLimitFilterReason` and `placeLane` keep their own-line budgets.
 * @param {object} machine
 * @returns {Set<string>}
 */
function machineIdentitySet(machine) {
  const set = new Set();
  if (!machine || typeof machine !== 'object') return set;
  const id = machine.id == null ? '' : String(machine.id).trim();
  const instanceId = machine.instanceId == null ? '' : String(machine.instanceId).trim();
  if (id) set.add(id);
  if (instanceId) set.add(instanceId);
  return set;
}

/**
 * The box an episode names, or `''` when it names none. `unknown` is the store's sentinel
 * for "no machine id was ever recorded" (`lib/usage-limit/episodes.js#partOf`) and is not a box.
 * @param {{machineId?:*}} one
 * @returns {string}
 */
function episodeMachineIdentity(one) {
  const machineId = one && one.machineId != null ? String(one.machineId) : '';
  return machineId === 'unknown' ? '' : machineId;
}

/**
 * The filters in their ORDER. The first check that fails names the reason, so a machine that is both
 * unwelcome and unauthenticated is reported as `harness_unauthed` — the answer a reader can act on
 * first. Order: health · harness installed · harness authenticated · repository present · allow-list ·
 * usage limit (appended LAST so every earlier input keeps its byte-identical answer).
 */
function filterReason(machine, harness, repoRoot, allowList, providerId, openEpisodes) {
  if (!machine || typeof machine !== 'object') return FILTER_REASONS.UNHEALTHY;
  // A machine a probe could not reach is `unreachable`, carrying its own `probe_code`,
  // BEFORE the health check — the caller can act on the probe's failure, and the box never answered
  // "healthy: false of its own accord". A machine with no `probe_code` keeps the `unhealthy`
  // answer exactly (a local, unprobed candidate reaches the health check unchanged).
  if (machine.healthy === false && machine.probe_code) return FILTER_REASONS.UNREACHABLE;
  if (machine.healthy !== true) return FILTER_REASONS.UNHEALTHY;
  const harnessReason = harnessFilterReason(machine, harness);
  if (harnessReason) return harnessReason;
  const wanted = normalizeRepoPath(repoRoot);
  if (wanted) {
    const repos = Array.isArray(machine.repos) ? machine.repos.map(repoPathOf).filter((path) => path) : [];
    if (!repos.some((path) => normalizeRepoPath(path) === wanted)) return FILTER_REASONS.REPO_MISSING;
  }
  if (allowList.length && !machineAllowed(machine, allowList)) return FILTER_REASONS.NOT_ALLOWED;
  const limited = usageLimitFilterReason(machine, providerId, openEpisodes);
  if (limited) return limited;
  // The two REMOTE-only filters, LAST, so every earlier input keeps its byte-identical
  // answer (a machine with no `remote`/`landing`/`plugins` fields can never reach either return).
  const landingReason = landingFilterReason(machine);
  if (landingReason) return landingReason;
  const pluginsReason = pluginsFilterReason(machine);
  if (pluginsReason) return pluginsReason;
  return null;
}

/**
 * A REMOTE machine must be able to LAND this repo — its landing role is the
 * integrator, or a mirror that forwards over the pool transport. Anything else (a mirror with no
 * transport, a box with no `landing` block at all) could never land, so placing a lane there would
 * strand it. A LOCAL machine (`remote !== true`) is never judged here: this hub lands its own work.
 * @param {object} machine a `laneMachineFacts()` row
 * @returns {string|null} the filter reason, or null when the machine may land
 */
function landingFilterReason(machine) {
  if (!machine || machine.remote !== true) return null;
  const landing = machine.landing && typeof machine.landing === 'object' ? machine.landing : null;
  const role = landing && typeof landing.role === 'string' ? landing.role : '';
  const transport = landing && typeof landing.transport === 'string' ? landing.transport : '';
  if (role === 'integrator') return null;
  if (role === 'mirror' && transport === 'pool') return null;
  return FILTER_REASONS.LANDING_UNCONFIGURED;
}

/**
 * A REMOTE machine whose plugin configuration differs from the home's is excluded —
 * a lane there would run with a different plugin set than the EM chose. ONLY a positive mismatch
 * excludes: `matchesHome === true` (a match) and `matchesHome === null` (the probe could not compare,
 * e.g. no home hash was sent) both pass, because an unread fact is never read as a bad one.
 * @param {object} machine a `laneMachineFacts()` row
 * @returns {string|null} the filter reason, or null when the plugin set matches (or is unknown)
 */
function pluginsFilterReason(machine) {
  const plugins = machine && machine.plugins && typeof machine.plugins === 'object' ? machine.plugins : null;
  return plugins && plugins.matchesHome === false ? FILTER_REASONS.PLUGINS_DIFFER : null;
}

/**
 * The score for ONE machine plus its parts, so the recorded row explains itself.
 * A missing/partial sample contributes 0 to the ratios it cannot answer (an unread fact is never
 * silently scored as "perfectly idle" beyond the ratios it actually covers) — the caller still sees
 * the machine's score and can tell from `parts.available`.
 * @returns {{score:number, parts:object}}
 */
function scoreMachine(machine, preferNot) {
  const sample = (machine && machine.sample) || {};
  const cores = Number(sample.cores);
  const load1 = Number(sample.load1);
  const memTotal = Number(sample.memTotalBytes);
  const memUsed = Number(sample.memUsedBytes);
  const running = Number(sample.tasks && sample.tasks.running);

  const loadRatio = Number.isFinite(cores) && cores > 0 && Number.isFinite(load1) ? clamp01(load1 / cores) : 0;
  const memRatio = Number.isFinite(memTotal) && memTotal > 0 && Number.isFinite(memUsed) ? clamp01(memUsed / memTotal) : 0;
  const taskRatio = Number.isFinite(running) ? clamp01(running / PLACEMENT_WEIGHTS.tasksSaturation) : 0;
  const preferNotHit = Array.isArray(preferNot) && preferNot.includes(String(machine && machine.id == null ? '' : machine.id));

  const parts = {
    load: PLACEMENT_WEIGHTS.load * (1 - loadRatio),
    mem: PLACEMENT_WEIGHTS.mem * (1 - memRatio),
    tasks: PLACEMENT_WEIGHTS.tasks * (1 - taskRatio),
    preferNot: preferNotHit ? PLACEMENT_WEIGHTS.preferNotPenalty : 0,
    loadRatio,
    memRatio,
    taskRatio,
    preferredAgainst: preferNotHit,
    // Honest about the read: a machine whose sample never arrived is scored on the ratios it cannot
    // answer as 0, and says so here.
    available: Number.isFinite(cores) && cores > 0,
  };
  parts.score = parts.load + parts.mem + parts.tasks - parts.preferNot;
  return { score: parts.score, parts };
}

/**
 * Filter-then-score over N machines.
 * @param {{machines?:Array, harness?:string, repoRoot?:string, charter?:object, staffing?:object,
 *          laneCounts?:object}} input
 *   `machines[]`: `{id, healthy, harnesses:{[h]:{installed,authed}}, repos:[path|{root}], sample}`
 *   `staffing`: the staffing row's `placement` block — `{prefer_not:[]}`.
 *   `laneCounts`: machineId -> live program lanes already there (the tie-break).
 * @returns {{chosen:string|null, scores:Array, filtered:Array, weights:object}}
 */
function placeLane(input = {}) {
  const machines = Array.isArray(input.machines) ? input.machines : [];
  const harness = String(input.harness || '');
  const repoRoot = String(input.repoRoot || '');
  const allowList = charterMachineAllowList(input.charter);
  const preferNot = input.staffing && input.staffing.placement && Array.isArray(input.staffing.placement.prefer_not)
    ? input.staffing.placement.prefer_not.map((m) => String(m))
    : [];
  const laneCounts = input.laneCounts && typeof input.laneCounts === 'object' ? input.laneCounts : {};
  // The provider being placed and the box's own OPEN episodes (`{machineId, providerId,
  // open}`, from lib/usage-limit/service.js#list on the LOCAL box). Both optional — absent, nothing is
  // excluded and every earlier answer is byte-identical.
  const providerId = nonEmptyString(input.providerId) ? String(input.providerId).trim() : '';
  const usageLimitEpisodes = Array.isArray(input.usageLimitEpisodes) ? input.usageLimitEpisodes : [];

  const scores = [];
  const filtered = [];
  machines.forEach((machine, index) => {
    const reason = filterReason(machine, harness, repoRoot, allowList, providerId, usageLimitEpisodes);
    if (reason) {
      filtered.push({ machine: machine && machine.id != null ? String(machine.id) : '', reason });
      return;
    }
    const { score, parts } = scoreMachine(machine, preferNot);
    scores.push({ machine: String(machine.id == null ? '' : machine.id), score, parts, index });
  });

  if (!scores.length) {
    return { chosen: null, scores, filtered, weights: { ...PLACEMENT_WEIGHTS } };
  }

  const lanesOf = (machineId) => {
    const value = Number(Object.prototype.hasOwnProperty.call(laneCounts, machineId) ? laneCounts[machineId] : 0);
    return Number.isFinite(value) ? value : 0;
  };

  // Highest score wins; a TIE goes to the machine with fewer program lanes, then to input order.
  scores.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const laneDelta = lanesOf(a.machine) - lanesOf(b.machine);
    if (laneDelta !== 0) return laneDelta;
    return a.index - b.index;
  });

  const chosen = scores[0].machine;
  // The recorded rows carry no `index` — the tie-break is an input-position fact, not part of the
  // audit trail kept for recalibration.
  return {
    chosen,
    scores: scores.map(({ machine, score, parts }) => ({ machine, score, parts })),
    filtered,
    weights: { ...PLACEMENT_WEIGHTS },
  };
}

/**
 * The OVERLOAD predicate, in one place. A machine is overloaded when its CPU is
 * already hot for its core count (`load1 / cores >= 1.0`) OR its test
 * slots are all held (`testSlots.free === 0`). A machine with no sample
 * and no `testSlots` is NOT overloaded: an unread fact is never read as a hot one.
 * @param {object} machine a `laneMachineFacts()` row (or anything with `sample` / `testSlots`)
 * @returns {boolean}
 */
function isOverloaded(machine) {
  const m = machine && typeof machine === 'object' ? machine : {};
  const sample = m.sample && typeof m.sample === 'object' ? m.sample : {};
  const cores = Number(sample.cores);
  const load1 = Number(sample.load1);
  const cpuHot = Number.isFinite(cores) && cores > 0 && Number.isFinite(load1) && (load1 / cores) >= 1.0;
  const slotsEmpty = !!(m.testSlots && typeof m.testSlots === 'object' && Number(m.testSlots.free) === 0);
  return cpuHot || slotsEmpty;
}

/**
 * The v2 score — the v1 ratios plus the test-slot term. Same "missing/partial sample
 * contributes 0" contract as `scoreMachine`, and the slot term is NEUTRAL (0.5) when `testSlots` is
 * absent, so a machine that could not read the broker is neither rewarded nor punished for it.
 * @returns {{score:number, parts:object}}
 */
function scoreMachineV2(machine, preferNot) {
  const sample = (machine && machine.sample) || {};
  const cores = Number(sample.cores);
  const load1 = Number(sample.load1);
  const memTotal = Number(sample.memTotalBytes);
  const memUsed = Number(sample.memUsedBytes);
  const running = Number(sample.tasks && sample.tasks.running);
  const slots = machine && machine.testSlots && typeof machine.testSlots === 'object' ? machine.testSlots : null;
  const capacity = slots ? Number(slots.capacity) : NaN;
  const free = slots ? Number(slots.free) : NaN;
  const slotsTerm = Number.isFinite(capacity) && Number.isFinite(free) && capacity > 0
    ? clamp01(free / Math.max(1, capacity))
    : 0.5; // unknown = neutral

  const loadRatio = Number.isFinite(cores) && cores > 0 && Number.isFinite(load1) ? clamp01(load1 / cores) : 0;
  const memRatio = Number.isFinite(memTotal) && memTotal > 0 && Number.isFinite(memUsed) ? clamp01(memUsed / memTotal) : 0;
  const taskRatio = Number.isFinite(running) ? clamp01(running / PLACEMENT_WEIGHTS_V2.tasksSaturation) : 0;
  const preferNotHit = Array.isArray(preferNot) && preferNot.includes(String(machine && machine.id == null ? '' : machine.id));

  const parts = {
    load: PLACEMENT_WEIGHTS_V2.load * (1 - loadRatio),
    mem: PLACEMENT_WEIGHTS_V2.mem * (1 - memRatio),
    tasks: PLACEMENT_WEIGHTS_V2.tasks * (1 - taskRatio),
    slots: PLACEMENT_WEIGHTS_V2.slots * slotsTerm,
    preferNot: preferNotHit ? PLACEMENT_WEIGHTS_V2.preferNotPenalty : 0,
    loadRatio,
    memRatio,
    taskRatio,
    slotsTerm,
    preferredAgainst: preferNotHit,
    available: Number.isFinite(cores) && cores > 0,
  };
  parts.score = parts.load + parts.mem + parts.tasks + parts.slots - parts.preferNot;
  return { score: parts.score, parts };
}

/** The `{machine, machine_name, reason, probe_code?}` refusal row a `no_feasible_machine` carries. */
function refusalRow(machine, reason) {
  const row = {
    machine: machine && machine.id != null ? String(machine.id) : '',
    machine_name: machine && machine.name != null ? String(machine.name) : '',
    reason,
  };
  if (machine && machine.probe_code) row.probe_code = String(machine.probe_code);
  return row;
}

/**
 * The placement decision over N machines — local first, unless it is overloaded.
 *
 *   1. `requested` names a machine  -> ONLY that machine is considered; its filter reason (if any) is
 *      the refusal. reason: 'named'.
 *   2. auto: the LOCAL box, if feasible and NOT overloaded -> chosen (today's behaviour). reason: 'local'.
 *      (A healthy box makes the caller send ZERO probes — see lib/program/lane-placement-pool.js.)
 *   3. auto: otherwise the highest-scoring FEASIBLE, non-overloaded REMOTE machine. reason: 'local_overloaded'.
 *   4. auto: otherwise the highest-scoring feasible machine including local. reason: 'best_feasible'.
 *      (chosen: null when nothing is feasible.)
 *
 * PURE — it scores the machines it is handed and calls no reader. The result is `placeLane`'s shape
 * (`chosen` / `scores` / `filtered` / `weights`) plus `reason`, `weights_version: 2`, and `probes` —
 * one `{machine, ok, code?, probe_code?, overloaded, score?}` row per candidate, the audit trail
 * writes into `placement_json.probes`.
 *
 * @param {{machines?:Array, localId?:string, requested?:string, harness?:string, repoRoot?:string,
 *          charter?:object, staffing?:object, laneCounts?:object, providerId?:string,
 *          usageLimitEpisodes?:Array}} input
 * @returns {{chosen:string|null, reason:string, scores:Array, filtered:Array, weights:object,
 *            weights_version:number, probes:Array}}
 */
function choosePlacement(input = {}) {
  const machines = Array.isArray(input.machines) ? input.machines : [];
  const localId = input.localId == null ? '' : String(input.localId);
  const requested = input.requested == null ? '' : String(input.requested).trim();
  const harness = String(input.harness || '');
  const repoRoot = String(input.repoRoot || '');
  const allowList = charterMachineAllowList(input.charter);
  const preferNot = input.staffing && input.staffing.placement && Array.isArray(input.staffing.placement.prefer_not)
    ? input.staffing.placement.prefer_not.map((m) => String(m))
    : [];
  const laneCounts = input.laneCounts && typeof input.laneCounts === 'object' ? input.laneCounts : {};
  const providerId = nonEmptyString(input.providerId) ? String(input.providerId).trim() : '';
  const usageLimitEpisodes = Array.isArray(input.usageLimitEpisodes) ? input.usageLimitEpisodes : [];

  const scoreOf = (machine) => scoreMachineV2(machine, preferNot).score;
  const probeRow = (machine) => {
    const reason = filterReason(machine, harness, repoRoot, allowList, providerId, usageLimitEpisodes);
    const row = {
      machine: machine && machine.id != null ? String(machine.id) : '',
      ok: !reason,
      overloaded: isOverloaded(machine),
    };
    if (reason) row.code = reason;
    if (machine && machine.probe_code) row.probe_code = String(machine.probe_code);
    if (!reason) row.score = scoreOf(machine);
    return row;
  };
  const probes = machines.map(probeRow);

  // (1) a NAMED machine is the ONLY candidate — its own filter reason is the refusal.
  if (requested) {
    const named = machines.find((machine) => machineAllowed(machine, [requested]));
    if (!named) {
      return { chosen: null, reason: 'named', scores: [], filtered: [], weights: { ...PLACEMENT_WEIGHTS_V2 }, weights_version: 2, probes };
    }
    const reason = filterReason(named, harness, repoRoot, allowList, providerId, usageLimitEpisodes);
    if (reason) {
      return { chosen: null, reason: 'named', scores: [], filtered: [refusalRow(named, reason)], weights: { ...PLACEMENT_WEIGHTS_V2 }, weights_version: 2, probes };
    }
    const { score, parts } = scoreMachineV2(named, preferNot);
    return {
      chosen: String(named.id == null ? '' : named.id), reason: 'named',
      scores: [{ machine: String(named.id == null ? '' : named.id), score, parts }],
      filtered: [], weights: { ...PLACEMENT_WEIGHTS_V2 }, weights_version: 2, probes,
    };
  }

  const feasible = [];
  const filtered = [];
  machines.forEach((machine, index) => {
    const reason = filterReason(machine, harness, repoRoot, allowList, providerId, usageLimitEpisodes);
    if (reason) {
      filtered.push(refusalRow(machine, reason));
      return;
    }
    const { score, parts } = scoreMachineV2(machine, preferNot);
    feasible.push({ machine: String(machine.id == null ? '' : machine.id), score, parts, index, id: String(machine.id == null ? '' : machine.id), overloaded: isOverloaded(machine) });
  });

  const lanesOf = (machineId) => {
    const value = Number(Object.prototype.hasOwnProperty.call(laneCounts, machineId) ? laneCounts[machineId] : 0);
    return Number.isFinite(value) ? value : 0;
  };
  feasible.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const laneDelta = lanesOf(a.machine) - lanesOf(b.machine);
    if (laneDelta !== 0) return laneDelta;
    return a.index - b.index;
  });
  const scores = feasible.map(({ machine, score, parts }) => ({ machine, score, parts }));

  // (2) the local box wins when it is feasible AND not overloaded — today's behaviour.
  const local = feasible.find((row) => row.id === localId);
  if (local && !local.overloaded) {
    return { chosen: local.id, reason: 'local', scores, filtered, weights: { ...PLACEMENT_WEIGHTS_V2 }, weights_version: 2, probes };
  }
  // (3) otherwise the best feasible, NOT-overloaded REMOTE machine.
  const remote = feasible.find((row) => row.id !== localId && !row.overloaded);
  if (remote) {
    return { chosen: remote.id, reason: 'local_overloaded', scores, filtered, weights: { ...PLACEMENT_WEIGHTS_V2 }, weights_version: 2, probes };
  }
  // (4) otherwise the best feasible machine, local included.
  if (feasible.length) {
    return { chosen: feasible[0].id, reason: 'best_feasible', scores, filtered, weights: { ...PLACEMENT_WEIGHTS_V2 }, weights_version: 2, probes };
  }
  return { chosen: null, reason: 'best_feasible', scores, filtered, weights: { ...PLACEMENT_WEIGHTS_V2 }, weights_version: 2, probes };
}

module.exports = {
  PLACEMENT_WEIGHTS, PLACEMENT_WEIGHTS_V2, FILTER_REASONS,
  placeLane, choosePlacement, scoreMachine, scoreMachineV2, isOverloaded,
  charterMachineAllowList, normalizeRepoPath,
  // Exported so lib/program/lane-placement-pool.js#machinesFor decides "does
  // `requested` name THIS box?" with the allow-list rule itself (id · instanceId · name) rather
  // than a second copy — the answer that keeps a home named by its own display name at zero probes.
  machineAllowed,
  // Exported so the caller (and its test) pins the exact predicate the skip uses.
  usageLimitFilterReason,
};

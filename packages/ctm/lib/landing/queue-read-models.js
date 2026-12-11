'use strict';
// Split out of `queue.js` (owner 70 %-of-limit split; pure move, no behavior change): `median`
// (merge-delta.js reads it) and the read models `land status` prints. A FACTORY, never
// `require('./queue')`; it requires only leaf modules.

const lease = require('./lease');
// Why this reader is safe: the fence observation file is a leaf (`fence-status.js` requires `./state`
// only), so reading it here cannot create a cycle — and `sloKeysFor` below is the ONE place the SLO
// readers touch a file at all.
const fenceStatus = require('./fence-status');

// The `land status
// --json` jobs[] window. Declared here rather than injected because both are the DOCUMENTED bound,
// not a tunable: 24 h of terminal history, 50 rows.
//
// `parked_conflict` was
// MISSING here, which is the bug that kept a parked job in `land status` forever — a terminal state
// the window refused to date. It is back in step with the canonical set
// (`lib/landing/queue/init/01.js#TERMINAL_STATES`) and the gate pins it
// (`bin/landing-state-vocab-lint.js` allowlists this file by name, with this reason).
//
// COPIED, never required: this module is built INSIDE the queue module's own load
// (`queue/init/01.js:43`), so `require('./queue')` here would resolve to the in-flight, still-empty
// `module.exports` — a cycle, not an import. `isTerminal` is not usable either (it lives on the
// facade for the same reason). Keep it identical to the canonical set.
const TERMINAL_STATES = Object.freeze(['landed', 'failed', 'blocked', 'canceled', 'parked_conflict']);
const STATUS_WINDOW_MS = 24 * 60 * 60 * 1000;
const STATUS_LIMIT = 50;

// The last timestamp a job ever recorded, as epoch ms — the same ordering key `ctm-view.jobTimeMs`
// uses, so `land status`'s 24 h window and the CTM chip's 2 h echo (TERMINAL_WINDOW_MS) agree on
// which transition finished a job. An unreadable/absent set sorts as "unknown" (null), which the
// window below treats as outside it: a job whose final transition cannot be dated is not news.
//
// A PARK dates itself `job.parked.at` (queue-holds.js#parkConflictHold), NOT in `timestamps`, so
// without the branch below a long-queued job parked seconds ago would be dated from its submit.
function statusJobTimeMs(job) {
  const parked = job && job.parked && typeof job.parked.at === 'string' ? Date.parse(job.parked.at) : NaN;
  if (Number.isFinite(parked)) return parked;
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  for (const key of ['canceled', 'landed', 'gated', 'started', 'queued']) {
    const parsed = Date.parse(timestamps[key]);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

// The retirement marks. Both say "this record is history, not news": `retiredBy` is the operator
// cancel or the supersede-by-newer-job, and `landedBy.kind === 'already_in_target'` with
// `priorState === 'blocked'` is the reconcile sweep's settle. (A QUEUED job settled already_in_target
// by the ordinary contained-settle is still news to the lead that submitted it.) A retired job is never shown however fresh it is — which is what keeps the listing
// bounded after a sweep turns 68 blocked records into 68 `landed` ones.
function isRetiredJob(job) {
  if (job && job.retiredBy && typeof job.retiredBy === 'object') return true;
  const landedBy = job && job.landedBy;
  return Boolean(landedBy && typeof landedBy === 'object' && landedBy.kind === 'already_in_target'
    && landedBy.priorState === 'blocked');
}

// A MIRROR job whose forward is HELD on the integrator — the `forwarded.remoteHold`
// record `lib/landing/forward.js#syncForwardedOnce` writes — read back as a hold a reader can act on.
//
// THE FAILURE MODE: the mirror job kept top-level `state: 'forwarded'` and `hold: null` for the
// whole hold, so `land status --json` and `memda_landing_status` showed work that was still moving
// while the integrator had parked it on a conflict (.gitignore, docs/README.md). The TEXT cell already
// named it (`queue/parts/03-held-cell.js#forwardedCell`), but nothing lifted it to the top-level state
// and no read model carried the conflict paths, the failing names, the log path or the integrator job
// id. This is that lift, and it is DERIVED — the job file is never rewritten for it.
//
// Returns the display record (`reason`, `paths`, `failing`, `log`, `base`, `targetRef`, the integrator
// and its job id, `remote: true`) or `null` for a job that is not held remotely. `null` is also the
// answer once the forward is over — a TERMINAL `forwarded.remoteState` (the remote landed/cancelled/
// parked), a terminal local `state`, or no reason — so status returns to its normal value the moment
// the hold clears. PURE: no clock, no filesystem, no repository.
function remoteHoldDetail(job) {
  const forwarded = job && job.forwarded && typeof job.forwarded === 'object' ? job.forwarded : null;
  if (!forwarded) return null;
  const hold = forwarded.remoteHold && typeof forwarded.remoteHold === 'object' ? forwarded.remoteHold : null;
  if (!hold || !hold.reason) return null;
  const remoteState = typeof forwarded.remoteState === 'string' ? forwarded.remoteState : null;
  if ((remoteState && TERMINAL_STATES.includes(remoteState)) || TERMINAL_STATES.includes(String(job.state || ''))) return null;
  const text = (value) => (typeof value === 'string' && value ? value : null);
  return {
    reason: hold.reason,
    paths: Array.isArray(hold.paths) ? hold.paths.map(String) : [],
    failing: Array.isArray(hold.failing) ? hold.failing.map(String) : [],
    log: text(hold.log),
    base: hold.base || null,
    ...(text(hold.targetRef) ? { targetRef: hold.targetRef } : {}),
    // A remote hold is read-only here: the integrator owns it, so nothing on this box releases it the
    // way `releaseHold` releases a local `job.hold` — `remote: true` is how a reader tells them apart.
    remote: true,
    integrator: text(forwarded.integrator),
    integratorJobId: text(forwarded.integratorJobId),
    integratorRev: text(forwarded.integratorRev),
  };
}

// Active jobs, plus the terminal jobs whose last transition is inside `windowMs` and which are
// not retired, capped at `limit` rows (newest last — arrival order is what `listJobs` yields, and the
// tail is the newest). PURE over the records: no clock beyond `now`, no filesystem, no repository.
function statusJobs(jobs, { now = Date.now(), windowMs = STATUS_WINDOW_MS, limit = STATUS_LIMIT } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const shown = [];
  for (const job of list) {
    if (!job) continue;
    if (!TERMINAL_STATES.includes(job.state)) {
      shown.push(job);
      continue;
    }
    if (isRetiredJob(job)) continue;
    const at = statusJobTimeMs(job);
    if (at === null || now - at > windowMs) continue;
    shown.push(job);
  }
  return shown.slice(-limit);
}

// --- unaccounted side list ----------
//
// The `unaccounted[]` SIDE LIST — the four lines below are its whole read model. It exists on the same
// page as `statusJobs` because that function is a WINDOW, and a window is exactly what hid the
// long-stranded jobs: a job stranded for days is dropped by the 24 h
// terminal test on line 74 before any reader ever sees it, and the 50-row cap on line 77 truncates the
// rest. This list is deliberately NOT windowed and NOT capped, which is what makes an old
// job visible in `land status`.
//
// It is also NOT a second classifier. Every row here is the CENSUS's own row — the
// `unaccounted[]` array written to `<root>/accounting.json` by `lib/landing/accounting.js#accountJobs`
// — so `reason`, `state` and `severity` are the census's own answers, never re-derived. The ONE thing computed
// here is `ageMs`, and it is recomputed from the row's own `firstSeenAt` on EVERY read (the rule:
// the age a reader sees is the age now, never the age at the write). PURE over the census object: no
// clock beyond `now`, no filesystem, no repository — the fs read that hands this its input is the
// caller's (`lib/landing/accounting-cli.js#unaccountedStatus`).
//
// `severity` remains an ATTRIBUTE of a row, never a fifth bucket: `counts.unaccounted` stays the
// classifier's number (the census already annotates a row's `reason` without touching it, and so does this).
// Only `structural` alarms — it is unfinished work no process will advance and must be zero — while
// `residual` (a dead job with no proven destination) is
// listed with its age and never alarms. An unreadable severity reads as `structural`, the safe
// direction: an unknown kind of unaccounted-ness alarms rather than hides.
const UNACCOUNTED_ALARM_SEVERITY = 'structural';

// The census row's age, in ms, from ITS OWN newest recorded transition and the caller's `now` — the
// same basis `accounting.js#instantOf` measured at pass time, re-evaluated here. `null` when the row
// carries no parseable instant (never a fabricated `0`, which would read as "brand new").
function unaccountedRowAgeMs(row, now) {
  const firstSeen = row && typeof row.firstSeenAt === 'string' ? Date.parse(row.firstSeenAt) : NaN;
  if (!Number.isFinite(firstSeen) || !Number.isFinite(now)) return null;
  return Math.max(0, now - firstSeen);
}

// The side list itself: one display row per census row, in the census's own order (oldest first — the
// stranded jobs an operator most needs to see). Nothing is filtered out and nothing is capped.
function unaccountedRows(census, { now = Date.now() } = {}) {
  const rows = census && Array.isArray(census.unaccounted) ? census.unaccounted : [];
  return rows
    .filter((row) => Boolean(row) && typeof row.id === 'string')
    .map((row) => ({
      id: row.id,
      branch: typeof row.branch === 'string' ? row.branch : '',
      state: typeof row.state === 'string' ? row.state : null,
      reason: typeof row.reason === 'string' ? row.reason : '',
      severity: row.severity === 'residual' ? 'residual' : UNACCOUNTED_ALARM_SEVERITY,
      ageMs: unaccountedRowAgeMs(row, now),
      firstSeenAt: typeof row.firstSeenAt === 'string' ? row.firstSeenAt : null,
    }));
}

// The two severities and the OLDEST structural age — the number `land status` prints as
// `unaccounted: N structural (oldest Xd), M residual` and the number the alarm leads with.
// `null` (never 0) for the age when every structural row is undated, so "no age known" cannot be
// mistaken for "just happened".
function unaccountedCounts(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let structural = 0;
  let residual = 0;
  let oldestStructuralAgeMs = null;
  for (const row of list) {
    if (!row) continue;
    if (row.severity !== UNACCOUNTED_ALARM_SEVERITY) {
      residual += 1;
      continue;
    }
    structural += 1;
    if (Number.isFinite(row.ageMs) && (oldestStructuralAgeMs === null || row.ageMs > oldestStructuralAgeMs)) {
      oldestStructuralAgeMs = row.ageMs;
    }
  }
  return { structural, residual, oldestStructuralAgeMs };
}

// --- SLO keys ----------
//
// The five SLO keys `land stats --json` publishes, the fast-path split the report asks
// for, and the time axis over the same depth samples (`queueDepthByHourFrom`). Every reader
// below is PURE over rows/records the caller already read — no clock beyond `now`, no
// filesystem — so a test seeds a fixture store and asserts the keys, while `cmdStats` stays the only
// thing that touches the landing root. `sloKeysFor` is the seam it calls; it is HANDED the queue facade
// (this module must never require `./queue` — that is the cycle it exists to avoid) and reads only the
// leaf `fence-status.js` beside it.
//
// Units are named, never implied: `wallMs`/`cpuMs` are MILLISECONDS, `sinceSeconds` seconds, hours are
// hours, and the distribution keys (`p50`/`p90`/`max`) carry the unit their reader documents.
//
// Why a value is `null` and never `0`: "this phase cost nothing" and "nobody measured this phase" are
// different facts, and the first one is what a NaN/zero-coercing reader silently reports when a writer
// half-migrates. An UNKNOWN value is `null`; a present-but-broken one THROWS.

// A phase value: `null`/absent is unknown (returns null), a finite number passes through, and anything
// else — a string, NaN, Infinity — throws, because a broken writer must fail loudly rather than
// aggregate as zero cost.
function phaseNumber(value, what) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${what} must be a finite number or null, got ${JSON.stringify(value)}`);
  }
  return value;
}

// The FIRST key present among `keys`, so a record carrying both `wall` (seconds) and `wallMs` resolves
// in the documented order rather than by accident of iteration.
function firstKey(record, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return key;
  }
  return null;
}

/**
 * ONE phase record, in EITHER shape (it is one function so the two shapes can never drift
 * apart). Units: `wall`/`seconds`/`cpu` are SECONDS, `wallMs`/`cpuMs` are MILLISECONDS.
 *
 *   number                    a legacy scalar: wall seconds; its CPU was never recorded (`cpuMs: null`)
 *   {verdict, seconds, cpu}   the gate's own selection record (this tree's writer; `cpu: null` = unmeasured)
 *   {wall, cpu}               the `phase-seconds.json` shape
 *   {wallMs, cpuMs}           the same two, already in milliseconds
 *
 * @returns {{wallMs: number|null, cpuMs: number|null}} `null` = UNKNOWN, never 0
 * @throws {TypeError} a wall/CPU that is present but not a finite number
 */
function readPhaseRecord(record, phase = null) {
  const where = phase === null ? 'phase record' : `phase ${phase}`;
  if (record === null || record === undefined) return { wallMs: null, cpuMs: null };
  if (typeof record === 'number') return { wallMs: phaseNumber(record, `${where} wall`) * 1000, cpuMs: null };
  if (typeof record !== 'object') {
    throw new TypeError(`${where} must be a number, an object or null, got ${typeof record}`);
  }
  const wallSeconds = firstKey(record, ['wall', 'seconds']);
  const wallMillis = firstKey(record, ['wallMs']);
  const wall = wallSeconds !== null
    ? phaseNumber(record[wallSeconds], `${where} ${wallSeconds}`)
    : phaseNumber(wallMillis === null ? null : record[wallMillis], `${where} ${wallMillis}`);
  const cpuSeconds = firstKey(record, ['cpu']);
  const cpuMillis = firstKey(record, ['cpuMs']);
  const cpu = cpuSeconds !== null
    ? phaseNumber(record[cpuSeconds], `${where} cpu`)
    : phaseNumber(cpuMillis === null ? null : record[cpuMillis], `${where} ${cpuMillis}`);
  return {
    wallMs: wall === null ? null : (wallSeconds !== null ? wall * 1000 : wall),
    cpuMs: cpu === null ? null : (cpuSeconds !== null ? cpu * 1000 : cpu),
  };
}

/**
 * `{<phase>: {wallMs, cpuMs, n}}` over the caller's phase RECORDS (the gate's
 * `*.selection.json`, each carrying a `phases` map). `n` counts the records whose wall is known; a
 * record with an unknown wall is no sample at all. `cpuMs` is the sum of the CPU values that were
 * actually measured, and stays `null` — never 0 — for a phase nobody has ever measured, which is what
 * keeps the distinction readable: `cpuMs === null` means "not recorded", `0` would mean "free".
 */
function phaseCpuFrom(records, { readPhase = readPhaseRecord } = {}) {
  const totals = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const phases = record && typeof record === 'object' && record.phases && typeof record.phases === 'object'
      ? record.phases
      : null;
    if (!phases) continue;
    for (const [phase, value] of Object.entries(phases)) {
      const read = readPhase(value, phase);
      if (read.wallMs === null) continue;
      const entry = totals.get(phase) || { wallMs: 0, cpuMs: null, n: 0 };
      entry.wallMs += read.wallMs;
      if (read.cpuMs !== null) entry.cpuMs = (entry.cpuMs === null ? 0 : entry.cpuMs) + read.cpuMs;
      entry.n += 1;
      totals.set(phase, entry);
    }
  }
  return Object.fromEntries([...totals.entries()].sort(([left], [right]) => (left < right ? -1 : 1)));
}

// The nearest-rank percentile — `stats.js`'s own convention (its `percentile` at :534 is injected by
// `cmdStats`, so the report has ONE rule); the fallback here is that same rule, for a direct caller.
function nearestRank(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

// The `{p50, p90, max, n}` shape several of the keys below share.
function distribution(values, { percentile = nearestRank, round = null } = {}) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  const show = (value) => (value === null || round === null ? value : round(value, 3));
  return {
    p50: show(percentile(sorted, 0.5)),
    p90: show(percentile(sorted, 0.9)),
    max: show(sorted.length ? sorted[sorted.length - 1] : null),
    n: sorted.length,
  };
}

/**
 * Time-to-green, in MINUTES — the duration of every main-red episode the `main-red*` ledger has
 * CLOSED. `firstSeen` is the first sighting of the red and `closedAt` (written by `closeMainRed` when a
 * run proved it green) is its end, so the duration is the episode, not a per-run sample.
 *
 * An OPEN record has no duration — the episode is not green yet — so it contributes no sample rather
 * than an age-to-now that would grow without bound and would not be a time-to-green at all.
 *
 * @param {object} ledger `{open, closed}` — the two halves of the ledger (`queue.listMainRed` /
 *   `queue.listMainRedClosed`)
 */
function timeToGreenFrom(ledger = {}, options = {}) {
  const records = [...(Array.isArray(ledger.open) ? ledger.open : []), ...(Array.isArray(ledger.closed) ? ledger.closed : [])];
  const minutes = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const first = Date.parse(record.firstSeen);
    const closed = Date.parse(record.closedAt);
    if (!Number.isFinite(first) || !Number.isFinite(closed)) continue;
    const duration = (closed - first) / 60000;
    if (Number.isFinite(duration) && duration >= 0) minutes.push(duration);
  }
  return distribution(minutes, options);
}

/**
 * The fence's staleness AS OBSERVED — `unchanged` runs in a row that left V where it was,
 * `sinceSeconds` the age of the clock V's first sighting started (null when no run has seen V behind a
 * moved target), and the hold reason the last run recorded (null on an advance, and for a repository
 * that never took merge-first). A state file written before this feature has no `advancedAt`; that key is not
 * reported here — it rides the state itself, which is what the verdict→advance latency is read from.
 *
 * @param {object|null} state `fence-status.readFenceState(root)`
 */
function fenceStaleFrom(state, { now = Date.now() } = {}) {
  const record = state && typeof state === 'object' ? state : null;
  const since = record && record.since ? Date.parse(record.since) : NaN;
  return {
    unchanged: record && Number.isFinite(record.unchanged) ? record.unchanged : 0,
    // Seconds, rounded to 3 decimals — the state file's clock is an ISO stamp, so whole seconds here
    // would silently truncate a sub-second age to 0 (a `0` a reader would take for "just now").
    sinceSeconds: Number.isFinite(since) ? Math.round(Math.max(0, now - since)) / 1000 : null,
    holdReason: record && record.holdReason ? String(record.holdReason) : null,
  };
}

/**
 * The DISCARDED gate results — one per `event: 'gate_discarded'` row (this shape, written by
 * the queue), plus the gate hours they burned. Zero rows is `{count: 0, gateHours: 0}`: a counter that has
 * never fired is not unknown territory, it is an honest zero, and the row's own `gateSeconds` is what
 * makes the waste summable rather than inferred from `startsPerLanded`.
 */
function discardedFrom(rows) {
  let count = 0;
  let gateSeconds = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'gate_discarded') continue;
    count += 1;
    const seconds = Number(row.gateSeconds);
    if (Number.isFinite(seconds)) gateSeconds += seconds;
  }
  return { count, gateHours: Math.round((gateSeconds / 3600) * 1000) / 1000 };
}

/**
 * Queue depth HISTORY, from the `event: 'queue_depth'` rows the runner tick samples.
 * `oldestOpenAgeSeconds` is the NEWEST sample's own value — a read, never a re-derivation from the
 * current job files — and p50/p90 are the nearest-rank over every sample the window holds.
 *
 * Rows arrive in append order (`readMetrics` reads the day files in name order, and a file is appended
 * to), so the last finite sample is the newest one.
 */
function queueDepthFrom(rows, { percentile = nearestRank, round = null } = {}) {
  const samples = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'queue_depth') continue;
    if (typeof row.oldestOpenAgeSeconds === 'number' && Number.isFinite(row.oldestOpenAgeSeconds)) {
      samples.push(row.oldestOpenAgeSeconds);
    }
  }
  const dist = distribution(samples, { percentile, round });
  return {
    oldestOpenAgeSeconds: samples.length ? samples[samples.length - 1] : null,
    p50: dist.p50,
    p90: dist.p90,
  };
}

// The hour bucket key's width, in ms: hours since the epoch, UTC. A DOCUMENTED BOUND, not a tunable —
// The hour is the unit asked for, so the width is fixed and the key is exactly
// `Math.floor(Date.parse(row.at) / HOUR_MS)` (declared rather than injected for the same reason
// `STATUS_WINDOW_MS` above is: nothing should be able to make "per hour" mean something else).
const HOUR_MS = 3600000;

/**
 * The SAME `event: 'queue_depth'` rows `queueDepthFrom` reads, bucketed by the hour they
 * were sampled in (`Math.floor(Date.parse(row.at) / HOUR_MS)`), OLDEST HOUR FIRST. `queueDepthFrom`
 * answers "how deep is the queue" over the whole window — a single number. This is the TIME AXIS it has
 * no room for: how the oldest-open-job age moved, hour by hour.
 *
 * THREE STATES, kept distinct — collapsing them is how this metric silently dies on an idle box:
 *
 *   - NO SAMPLE IN THE HOUR   the hour is ABSENT from the result. An hour nobody sampled is not an hour
 *                             of zero depth, so no bucket is invented for it — and a row whose `at`
 *                             cannot be parsed belongs to no hour at all and is skipped.
 *   - SAMPLED, NOTHING OPEN   the bucket exists with `n > 0` and BOTH age fields `null`. `open: 0` is
 *                             "sampled, and no job was waiting"; its age is UNKNOWN, never 0 — a
 *                             zero-second oldest job is a different fact from "there was no job".
 *   - SAMPLED, A JOB OPEN     the real age, in seconds.
 *
 * Per bucket: `hour` (the integer bucket key — hours since the epoch), `hourStart` (that hour's start as
 * an ISO stamp, so the axis is readable without arithmetic — a bare epoch-hour integer would be a unit
 * left unnamed), `n` (the samples in the hour, which is also why the bucket exists at all), `maxOpen`
 * (the deepest `open` seen in the hour, or `null` — never 0 — if no row carried a numeric `open`),
 * `maxOldestOpenAgeSeconds` (the oldest job seen waiting) and `lastOldestOpenAgeSeconds` (the age at the
 * hour's NEWEST sample that measured one). Both age fields are `null` for an hour whose every sample had
 * nothing open.
 *
 * "Newest" is keyed on the row's own `at`, not on its position in the array: rows normally arrive in
 * append order (`readMetrics` reads the day files in name order, and a file is appended to), so the two
 * coincide — but the buckets are ALSO sorted by `hour` rather than left in arrival order, and a reader
 * that meant "newest" while reporting "last element" would silently disagree with its own sort.
 *
 * Pure over the rows: no clock, no filesystem.
 */
function queueDepthByHourFrom(rows) {
  const buckets = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'queue_depth') continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at)) continue;
    const hour = Math.floor(at / HOUR_MS);
    // `lastAt` is internal bookkeeping (dropped when the public buckets are built below): it is how
    // "the newest sample that measured an age" is decided without trusting the array's order.
    const entry = buckets.get(hour) || { hour, n: 0, maxOpen: null, maxOldestOpenAgeSeconds: null, lastOldestOpenAgeSeconds: null, lastAt: -Infinity };
    entry.n += 1;
    if (typeof row.open === 'number' && Number.isFinite(row.open)) {
      entry.maxOpen = entry.maxOpen === null ? row.open : Math.max(entry.maxOpen, row.open);
    }
    if (typeof row.oldestOpenAgeSeconds === 'number' && Number.isFinite(row.oldestOpenAgeSeconds)) {
      const age = row.oldestOpenAgeSeconds;
      entry.maxOldestOpenAgeSeconds = entry.maxOldestOpenAgeSeconds === null
        ? age
        : Math.max(entry.maxOldestOpenAgeSeconds, age);
      if (at > entry.lastAt) {
        entry.lastAt = at;
        entry.lastOldestOpenAgeSeconds = age;
      }
    }
    buckets.set(hour, entry);
  }
  return [...buckets.values()]
    .sort((left, right) => left.hour - right.hour)
    .map(({ hour, n, maxOpen, maxOldestOpenAgeSeconds, lastOldestOpenAgeSeconds }) => ({
      hour,
      hourStart: new Date(hour * HOUR_MS).toISOString(),
      n,
      maxOpen,
      maxOldestOpenAgeSeconds,
      lastOldestOpenAgeSeconds,
    }));
}

// Observation: verifier runs can finish in under 100 s, and nothing in the report
// separated "the gate stopped early (a genuine early failure — `--fail-fast`)" from "the gate never ran
// (a memo replay of a tree a gate had already passed — `advance_cached`)". Both are fast; only one is
// evidence about main. This is the threshold the split is stated at, not a timeout.
const FAST_PATH_SECONDS = 100;

/**
 * The verifier's fast-path runs, reported SEPARATELY so a real early failure
 * is distinguishable from a memo replay. Reads the same `event: 'verify'` rows the report's `verify`
 * section does and changes no flag: `failFast` is the switch THIS run took (`merge-first.js` stamps it),
 * `memoReplays` counts the cached advances, `fastRuns` counts the runs under `thresholdSeconds`, and
 * `unmeasured` counts the rows with no `seconds` at all (a killed run) — which are NOT fast runs.
 */
function fastPathFrom(rows, { thresholdSeconds = FAST_PATH_SECONDS } = {}) {
  let runs = 0;
  let fastRuns = 0;
  let failFastRuns = 0;
  let memoReplays = 0;
  let unmeasured = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'verify') continue;
    runs += 1;
    if (row.failFast === true) failFastRuns += 1;
    if (row.fence === 'advance_cached') memoReplays += 1;
    const seconds = Number(row.seconds);
    if (!Number.isFinite(seconds)) {
      unmeasured += 1;
      continue;
    }
    if (seconds < thresholdSeconds) fastRuns += 1;
  }
  return {
    runs,
    fastRuns,
    failFastRuns,
    memoReplays,
    unmeasured,
    thresholdSeconds,
    // `null`, never 0, with no run to divide by.
    fastPathShare: runs ? Math.round((fastRuns / runs) * 1000000) / 1000000 : null,
  };
}

/**
 * The queue-depth WRITE half, PURE: how many jobs are open right now (not terminal) and how long the oldest
 * has waited since it was queued, in seconds. The caller appends the row, so this module never writes.
 * A job with no readable `queued` stamp ages nobody — it is counted open, and contributes no age — and
 * an empty queue is `{open: 0, oldestOpenAgeSeconds: null}` (`null` = no live sample, never an age of 0
 * that would read as "something just arrived").
 */
function queueDepthSample(jobs, { now = Date.now() } = {}) {
  let open = 0;
  let oldest = null;
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || TERMINAL_STATES.includes(job.state)) continue;
    open += 1;
    const queuedAt = Date.parse(job.timestamps && job.timestamps.queued);
    if (!Number.isFinite(queuedAt)) continue;
    const age = Math.max(0, Math.round((now - queuedAt) / 1000));
    if (oldest === null || age > oldest) oldest = age;
  }
  return { open, oldestOpenAgeSeconds: oldest };
}

/**
 * The keys `land stats` publishes, assembled from what the caller read.
 * PURE — the caller hands in the rows, the selection records, the fence state and the two halves of the
 * main-red ledger — so this is the function the acceptance test seeds and the report spreads.
 */
function sloKeys({
  rows = [], selectionRecords = [], fenceState = null, mainRedOpen = [], mainRedClosed = [],
  percentile = nearestRank, round = null, now = Date.now(),
} = {}) {
  return {
    timeToGreen: timeToGreenFrom({ open: mainRedOpen, closed: mainRedClosed }, { percentile, round }),
    fenceStale: fenceStaleFrom(fenceState, { now }),
    phaseCpu: phaseCpuFrom(selectionRecords),
    discarded: discardedFrom(rows),
    queueDepth: queueDepthFrom(rows, { percentile, round }),
    // `queueDepth` is one number for the whole window; this is the same samples ON A TIME
    // AXIS — the oldest-open-job age per hour, which is what the "measure first" ruling needs.
    queueDepthByHour: queueDepthByHourFrom(rows),
    // Not one of the five, and deliberately its own key — the fast-path split answers "was that
    // early verdict evidence?", which is a different question from anything above.
    fastPath: fastPathFrom(rows),
  };
}

/**
 * The seam `cmdStats` calls: the same keys, with the two reads it would otherwise have to spell out —
 * the fence observation (a leaf file read) and the main-red ledger (the queue facade's own async
 * readers, passed in so this module never requires `./queue`). A ledger that cannot be read contributes
 * no episodes; it never fails the verb, exactly like an unreadable metrics day file.
 */
async function sloKeysFor({
  root = null, rows = [], selectionRecords = [], queue = null,
  percentile = nearestRank, round = null, now = Date.now(),
} = {}) {
  let open = [];
  let closed = [];
  if (queue && typeof queue.listMainRed === 'function' && typeof queue.listMainRedClosed === 'function') {
    try {
      [open, closed] = await Promise.all([queue.listMainRed(root), queue.listMainRedClosed(root)]);
    } catch (error) {
      /* REPORT: the report is a read — a main-red ledger this process cannot read contributes no
         episodes, and is never a reason for `land stats` to fail */
      open = [];
      closed = [];
    }
  }
  return sloKeys({
    rows, selectionRecords, fenceState: fenceStatus.readFenceState(root),
    mainRedOpen: open, mainRedClosed: closed, percentile, round, now,
  });
}

function createReadModels({ priorityOf, priorityRank, listJobs }) {
  // --- ETA -------------------------------------------------------------------------------

  // Kept because `lib/landing/merge-delta.js` reads it; the ETA reader itself moved to
  // `lib/landing/eta.js` (one sample per train; see the note in queue.js).
  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  // --- read models ------------------------------------------------------------------------------

  function jobSummary(job) {
    // A MIRROR job whose work is HELD on the integrator reports the repo's own held-state
    // word at the TOP LEVEL — not `forwarded` — so `land status --json` and `memda_landing_status` say
    // "held", and `remoteHold` carries the reason/paths/failing/log/integrator the row is about. The
    // stored file is untouched: this is a READ of `forwarded.remoteHold`, and a cleared hold (or a
    // terminal remote) reads as the plain `state` again.
    const remoteHold = remoteHoldDetail(job);
    return {
      id: job.id,
      branch: job.branch,
      tip: job.tip,
      title: job.title,
      state: remoteHold ? 'held' : job.state,
      // The derived hold record (or `null`), so a row reader sees WHY without re-deriving. Explicit key
      // on every row (never `undefined`), matching the `conflictPreview`/`forwarded` convention.
      remoteHold,
      reason: job.reason === undefined ? null : job.reason,
      priority: priorityOf(job),
      priorityReason: priorityReasonOf(job),
      preemptions: Number.isFinite(job.preemptions) ? job.preemptions : 0,
      stopRequest: job.stopRequest === undefined ? null : job.stopRequest,
      base: job.base === undefined ? null : job.base,
      train: job.train === undefined ? null : job.train,
      tree: job.tree === undefined ? null : job.tree,
      verdict: job.verdict === undefined ? null : job.verdict,
      // The
      // conflict the queue measured for this job against the target tip, written by `land submit`
      // (`--queue-anyway`) and re-written by the runner's post-landing sweep. `null` for a job that has
      // never conflicted, and an explicit `null` (never `undefined`) so a JSON reader sees the key.
      conflictPreview: job.conflictPreview === undefined ? null : job.conflictPreview,
      // The base-rerun receipt (`{ base, files, failedOnBase, seconds }`, or null when
      // the pass did not run) and the hold it implies. `land status` reads both: the first is the
      // evidence for why a queued job is not this branch's fault, the second is why it is not running.
      triage: job.triage === undefined ? null : job.triage,
      retryAfterTargetMoves: job.retryAfterTargetMoves === true,
      // The INCONCLUSIVE hold — the wall-clock hold `land status` prints as a `held` cell,
      // and the count of holds so far that bounds the retries. Explicit `null`/`0` for a job that has
      // never been held, so a reader sees the key on every row.
      retryNotBefore: Number.isFinite(job.retryNotBefore) ? job.retryNotBefore : null,
      inconclusiveAttempts: Number.isFinite(job.inconclusiveAttempts) ? job.inconclusiveAttempts : 0,
      submittedBy: job.submittedBy || null,
      timestamps: job.timestamps || {},
      gateLog: job.gateLog === undefined ? null : job.gateLog,
      // The batch this job is being gated in — `{ id, members, attempt,
      // index }`, or an explicit `null` for the serial runner (a window of one writes no batch, so
      // every pre-change job and every singleton row reads exactly as it did).
      batch: job.batch === undefined ? null : job.batch,
      // The gate's self-description rides on every listing/`--json` row, so
      // `land status` can print `gate <mode> <executed>/<selected>` without a second read.
      gate: job.gate === undefined ? null : job.gate,
      // The ACTIVE gate invocation `{ id, state, startedAt, finishedAt, logPath, trainId }`, or null.
      gateExecution: job.gateExecution === undefined ? null : job.gateExecution,
      // The warm plan record — `{ base, tree, train, selected, delta, ineligible, planMs, at }`, or
      // `{ base, skipped, at }` for a prediction that could not be built. It rides the row so
      // `land status` (and the CTM payload built from `--json`) can print it without a second read;
      // an explicit `null` for a job that was never warmed, so a reader sees the key. ADVISORY: it
      // is never a verdict, a proof or an admission input.
      warm: job.warm === undefined ? null : job.warm,
      // The hand-off record, carried through instead of dropped. Without it
      // `land status --json` for a `forwarded` job named neither the integrator nor the integrator job
      // that actually holds the outcome — an operator had no way to see where the work went.
      // Shape: { from, session, originalJobId, integrator, integratorJobId, remoteState, remoteHold,
      // landedCommit, observedAt, integratorRev } — or an explicit `null` so a reader sees the key.
      forwarded: job.forwarded || null,
      // `{ attempts, firstAttemptAt, ... }` while a forward is parked for replay, else null.
      forwardPending: job.forwardPending || null,
    };
  }

  // The latest reason a human is meant to read: the last `priorityHistory` entry's reason, or null for
  // a job that has never been bumped (a normal job's audit trail is empty).
  function priorityReasonOf(job) {
    const history = job && Array.isArray(job.priorityHistory) ? job.priorityHistory : [];
    if (!history.length) return null;
    const last = history[history.length - 1];
    return last && last.reason !== undefined ? last.reason : null;
  }

  // Revisit trigger: how many `normal` jobs (submitted within the last `days`) waited longer than
  // `thresholdMinutes` in the queue while a higher-ranked job started inside that same window. Pure over
  // the job files — no new metrics format, no clock beyond the timestamps already recorded.
  function priorityStarvationCount(root, { days = 14, thresholdMinutes = 180 } = {}) {
    const since = Date.now() - days * 24 * 60 * 60 * 1000;
    const thresholdMs = thresholdMinutes * 60 * 1000;
    const all = listJobs(root);
    let count = 0;
    for (const job of all) {
      if (priorityOf(job) !== 'normal') continue;
      const queuedAt = job.timestamps && job.timestamps.queued ? Date.parse(job.timestamps.queued) : NaN;
      const startedAt = job.timestamps && job.timestamps.started ? Date.parse(job.timestamps.started) : NaN;
      if (!Number.isFinite(queuedAt) || !Number.isFinite(startedAt)) continue;
      if (queuedAt < since) continue;
      if (startedAt - queuedAt <= thresholdMs) continue;
      const overtaken = all.some((other) => {
        if (other.id === job.id) return false;
        if (priorityRank(other) <= priorityRank(job)) return false;
        const otherStarted = other.timestamps && other.timestamps.started ? Date.parse(other.timestamps.started) : NaN;
        return Number.isFinite(otherStarted) && otherStarted >= queuedAt && otherStarted <= startedAt;
      });
      if (overtaken) count += 1;
    }
    return count;
  }

  function runnerSummary(root) {
    const record = lease.read(root);
    if (!record) return null;
    return {
      pid: record.pid,
      jobId: record.jobId === undefined ? null : record.jobId,
      host: record.host === undefined ? null : record.host,
      startedAt: record.startedAt,
      heartbeatAt: record.heartbeatAt,
      alive: !lease.isDead(record),
    };
  }
  return { median, jobSummary, priorityReasonOf, priorityStarvationCount, runnerSummary, statusJobs, remoteHoldDetail };
}

module.exports = {
  createReadModels,
  statusJobs,
  // The pure derivation `jobSummary` uses and `bin/land.js` reads directly for the row's
  // `hold` field — a MIRROR job's `forwarded.remoteHold` as a hold, or `null` (never a rewrite).
  remoteHoldDetail,
  STATUS_WINDOW_MS,
  STATUS_LIMIT,
  // The five SLO readers, `sloKeys`/`sloKeysFor`, and the two halves of the
  // queue-depth sample — the pure depth sample the runner appends and the fast-path
  // split the report prints. `queueDepthByHourFrom` adds the per-hour time axis over the same rows.
  readPhaseRecord,
  phaseCpuFrom,
  timeToGreenFrom,
  fenceStaleFrom,
  discardedFrom,
  queueDepthFrom,
  queueDepthByHourFrom,
  fastPathFrom,
  queueDepthSample,
  sloKeys,
  sloKeysFor,
  FAST_PATH_SECONDS,
  // The `unaccounted[]` side list — the pure half. The reader
  // that hands it the census object is `lib/landing/accounting-cli.js#unaccountedStatus`.
  UNACCOUNTED_ALARM_SEVERITY,
  unaccountedRowAgeMs,
  unaccountedRows,
  unaccountedCounts,
};

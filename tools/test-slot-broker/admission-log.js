'use strict';

// The per-phase ADMISSION-WAIT record.
//
// WHY. The gate's phase rows (`tools/lib-test-gate-summary.sh`, driven by the detail string
// tools/test-gate.sh#run_phase_member writes) carry wall seconds, cpu-s, cores, idle@start and
// foreign-test-procs -- but nothing about how long the phase SAT WAITING for a test slot before its
// command ever started. A phase that queued for 10 minutes behind other tenants therefore looks
// exactly like one that ran for 10 minutes. The only trace today is the broker's periodic
// `[slot-broker] waiting … waited Ns` line, which is prose, printed on a cadence, and never summed.
//
// WHAT THIS MODULE IS. The ONE writer and the ONE reader of a per-run JSON-lines file the gate owns:
//
//   * the WRITER, recordAdmissionWait({ phase, waitedMs }), is called by a slot REQUESTER the moment
//     an acquire() it awaited resolves (tools/with-test-slots.js for the host broker,
//     tools/test-slot-delegation/parts/03-acquire-exact.js for the nested pool). Each call appends ONE
//     line -- `{"phase":"<name>","waitedMs":<n>}` -- to the file named by $CTM_GATE_ADMISSION_LOG in
//     a single O_APPEND write, so concurrent requester processes interleave whole lines, never
//     partial ones.
//   * the READER, sumAdmissionWaitForPhase(file, phase), sums a phase's waitedMs; the gate calls it
//     (through this file's CLI) at phase end and appends `, admission-wait <sum>s` to the row.
//
// SCOPE. Both the writer and the reader are INERT outside a gate: the writer is a no-op unless
// $CTM_GATE_ADMISSION_LOG is set, and the reader returns 0 for a missing/unreadable file. Nothing
// else in the broker, the delegation pool or the wrapper changes behaviour, and a phase that never
// recorded anything reads `admission-wait 0s` rather than an invented value.
//
// ONE env var carries the file path because every slot requester already inherits the gate's own
// environment (the host broker and the nested pool both resolve their directory from it). The PHASE
// is not ambient for the nested pool -- it is a requester argument there, not a flag -- so the
// wrapper publishes the phase it was invoked with as CTM_GATE_ADMISSION_PHASE for its descendants,
// and admission-log falls back to it; a record with no phase at all is written under the empty
// name and simply never matches a phase lookup, which is why the wrapper always supplies one.

const fs = require('node:fs');

// The file the gate exports (an absolute path under its own $GATE_TMP). Unset -> recording is off.
const ADMISSION_LOG_ENV = 'CTM_GATE_ADMISSION_LOG';
// The phase a slot REQUESTER is running as, published by tools/with-test-slots.js for its descendants
// (the nested pool's acquire has no `--phase` of its own to read). Deliberately NOT CTM_GATE_PHASE:
// that key already names a LINT phase's quarantine ledger (tools/lint-parallel.js), and a test phase
// must not be able to shadow it.
const ADMISSION_PHASE_ENV = 'CTM_GATE_ADMISSION_PHASE';

// The log file path, or null when this process is not inside a gate (an unset or empty value is
// "off" -- a relative path is still honoured verbatim, exactly as the gate wrote it).
function resolveLogPath(env = process.env) {
  const value = env ? env[ADMISSION_LOG_ENV] : undefined;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// The reasons an EXPIRY row may carry, i.e. the terminal outcome a phase hit
// instead of a grant. The first three are the broker's own vocabulary; `campaign_deadline` is the
// pre-existing campaign-deadline refusal (tools/test-slot-broker/parts/01-project-observed.js#admissionExpiredReason),
// kept here so a deflake campaign's expiry is named rather than dropped to null.
const EXPIRY_REASONS = Object.freeze(['admission-budget', 'host-saturated-ceiling', 'progress-wait-ceiling', 'campaign_deadline']);

// One reason for an expiry row, or null: a value outside the vocabulary is stored as null rather
// than smuggled through (the run record's field is a closed set).
function normalizedReason(reason) {
  return typeof reason === 'string' && EXPIRY_REASONS.includes(reason) ? reason : null;
}

// The phase a record belongs to: the caller's own value wins, else the phase the wrapper published,
// else the empty string (an unattributable row that no phase lookup ever sums).
function resolvePhase(phase, env = process.env) {
  if (typeof phase === 'string' && phase.length > 0) return phase;
  const ambient = env ? env[ADMISSION_PHASE_ENV] : undefined;
  return typeof ambient === 'string' ? ambient : '';
}

// One non-negative integer millisecond count, or null for anything else (a NaN, a negative, a
// fraction that rounds to a number, a string). An unmeasurable wait is never recorded as zero --
// the caller's own clock is expected to produce a real number, and a null here is a caller bug
// that must not silently become "no wait".
function normalizedWaitedMs(waitedMs) {
  if (typeof waitedMs !== 'number' || !Number.isFinite(waitedMs) || waitedMs < 0) return null;
  return Math.round(waitedMs);
}

// Append ONE line -- `{"phase":…,"waitedMs":…}` + newline -- to the gate's admission log, in a
// single O_APPEND write. Returns true when a line was written, false when recording is off or the
// write could not happen.
//
// NEVER THROWS: this runs in the middle of a slot acquisition, so a lost record is a missing
// diagnostic and never a failed phase. The gate's own sum treats a missing file as 0 anyway.
function recordAdmissionWait({ phase, waitedMs, env = process.env, fsImpl = fs } = {}) {
  const file = resolveLogPath(env);
  if (file === null) return false;
  const ms = normalizedWaitedMs(waitedMs);
  if (ms === null) return false;
  let descriptor;
  try {
    // 'a' is O_APPEND|O_CREAT|O_WRONLY: the kernel appends, so two concurrent requesters can never
    // overwrite each other's line, and no read-modify-write and no rename is involved.
    descriptor = fsImpl.openSync(file, 'a');
  } catch {
    // expected: the gate's tmp dir is gone (the run ended) or is not writable -- a lost diagnostic.
    return false;
  }
  try {
    fsImpl.writeSync(descriptor, `${JSON.stringify({ phase: resolvePhase(phase, env), waitedMs: ms })}\n`);
    return true;
  } catch {
    // expected: a full/closed descriptor -- the record is dropped rather than failing admission.
    return false;
  } finally {
    try { fsImpl.closeSync(descriptor); } catch { /* expected: an already-closed descriptor is not ours to repair */ }
  }
}

// Append ONE EXPIRY line -- `{"phase":…,"waitedMs":…,"expired":true,"reason":…}` --
// to the gate's admission log, in a single O_APPEND write, at the moment admission gives up. Returns
// true when a line was written, false when recording is off or the write could not happen.
//
// WHY A SECOND ROW SHAPE. The wait rows above answer "how long did this phase queue"; an expiry row
// answers "and did it ever get a slot". The gate's $GATE_TMP is deleted at cleanup, so the run record
// has to carry the answer out of the run -- and it can only carry what was written down before the
// deletion. This is written from the throw site of TEST_RESOURCE_ADMISSION_TIMEOUT
// (tools/test-slot-broker/sibling-family.js#admissionTimeoutError), the ONE place a phase gives up, so
// the run record's `expired` is a fact rather than an inference from a missing wait row.
//
// NEVER THROWS, exactly like recordAdmissionWait: it runs on the failure path of an acquisition, and a
// lost diagnostic must not turn a reportable timeout into a second, unrelated failure. The reason is
// normalized to the closed vocabulary (an unknown reason is stored as null, never smuggled through).
function recordAdmissionExpiry({ phase, waitedMs, reason, env = process.env, fsImpl = fs } = {}) {
  const file = resolveLogPath(env);
  if (file === null) return false;
  const ms = normalizedWaitedMs(waitedMs);
  if (ms === null) return false;
  const row = { phase: resolvePhase(phase, env), waitedMs: ms, expired: true, reason: normalizedReason(reason) };
  let descriptor;
  try {
    descriptor = fsImpl.openSync(file, 'a');
  } catch {
    // expected: the gate's tmp dir is gone (the run ended) or is not writable -- a lost diagnostic.
    return false;
  }
  try {
    fsImpl.writeSync(descriptor, `${JSON.stringify(row)}\n`);
    return true;
  } catch {
    // expected: a full/closed descriptor -- the record is dropped rather than failing the phase twice.
    return false;
  } finally {
    try { fsImpl.closeSync(descriptor); } catch { /* expected: an already-closed descriptor is not ours to repair */ }
  }
}

// The run record's `admission.phases` -- one row per phase that appears in the log,
// in phase-name order, so completed.json is byte-stable across runs that recorded the same events.
//
// Each row is `{ phase, waitedMs, expired, reason }`:
//   * `waitedMs` is the SUM of every row for that phase (a phase may wait for several acquires), which
//     is the same number the gate's own `admission-wait <n>s` row reports;
//   * `expired` is true when ANY row for the phase was an expiry row;
//   * `reason` is the expiry reason when there is exactly one distinct non-null reason, else null (a
//     mixed phase -- some acquires expired, some did not -- reports `expired: true` with a null reason
//     rather than picking one arbitrarily).
//
// A missing/unreadable file is an empty list (this phase never waited, the same as sumAdmissionWaitForPhase
// reading 0). Malformed lines are skipped. `phase` rows with an empty name are dropped: an
// unattributable row cannot be folded into a named phase and must not manufacture one.
function readAdmissionPhases(file, { fsImpl = fs } = {}) {
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch {
    // expected: no phase of this run ever waited or expired, so the gate never created the file.
    return [];
  }
  const byPhase = new Map();
  for (const raw of String(text).split('\n')) {
    if (raw.length === 0) continue;
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      continue; // expected: a torn or foreign line carries no attributable phase.
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const phase = typeof row.phase === 'string' ? row.phase : '';
    if (phase.length === 0) continue;
    const ms = normalizedWaitedMs(row.waitedMs);
    if (ms === null) continue;
    let entry = byPhase.get(phase);
    if (!entry) {
      entry = { phase, waitedMs: 0, expired: false, reasons: new Set() };
      byPhase.set(phase, entry);
    }
    entry.waitedMs += ms;
    if (row.expired === true) {
      entry.expired = true;
      const reason = normalizedReason(row.reason);
      if (reason !== null) entry.reasons.add(reason);
    }
  }
  return [...byPhase.values()]
    .sort((a, b) => (a.phase < b.phase ? -1 : a.phase > b.phase ? 1 : 0))
    .map((entry) => ({
      phase: entry.phase,
      waitedMs: entry.waitedMs,
      expired: entry.expired,
      reason: entry.expired && entry.reasons.size === 1 ? [...entry.reasons][0] : null,
    }));
}

// The phase's total admission wait, in MILLISECONDS. A missing, unreadable or empty file is 0 -- the
// same reading as "this phase never waited", never an error. Malformed lines (a torn write from a
// killed requester, an unrelated file) are skipped: every well-formed `{phase, waitedMs}` row for
// this phase still counts. `phase === null|undefined` sums every row, for diagnostics only.
function sumAdmissionWaitForPhase(file, phase = null, { fsImpl = fs } = {}) {
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch {
    // expected: no phase of this run ever waited, so the gate never created the file.
    return 0;
  }
  let total = 0;
  for (const raw of String(text).split('\n')) {
    if (raw.length === 0) continue;
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      continue; // expected: a torn or foreign line carries no summable wait.
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (phase !== null && phase !== undefined && row.phase !== phase) continue;
    const ms = normalizedWaitedMs(row.waitedMs);
    if (ms === null) continue;
    total += ms;
  }
  return total;
}

// Seconds, rounded, for the gate row: `admission-wait <n>s`. Kept beside the ms sum so the row's
// unit is decided in ONE place -- the gate's `N s` is a whole number of seconds, like `wall`.
function admissionWaitSeconds(file, phase = null, { fsImpl = fs } = {}) {
  return Math.round(sumAdmissionWaitForPhase(file, phase, { fsImpl }) / 1000);
}

// `node tools/test-slot-broker/admission-log.js sum --file <path> --phase <name>` prints the phase's
// whole-second total on stdout and exits 0. Usage errors exit 2; a missing file is 0, never an
// error (the gate calls this for every phase, and most phases never wait).
function main(argv = process.argv.slice(2), { stdout = process.stdout } = {}) {
  const [verb] = argv;
  if (verb !== 'sum') {
    process.stderr.write('usage: admission-log.js sum --file <path> --phase <name>\n');
    process.exitCode = 2;
    return;
  }
  let file = null;
  let phase = null;
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--file') { file = argv[i + 1]; i += 1; continue; }
    if (argv[i] === '--phase') { phase = argv[i + 1]; i += 1; continue; }
  }
  if (typeof file !== 'string' || file.length === 0) {
    process.stderr.write('usage: admission-log.js sum --file <path> --phase <name>\n');
    process.exitCode = 2;
    return;
  }
  stdout.write(String(admissionWaitSeconds(file, phase === undefined ? null : phase)));
  stdout.write('\n');
}

if (require.main === module) main();

module.exports = {
  ADMISSION_LOG_ENV, ADMISSION_PHASE_ENV, EXPIRY_REASONS,
  resolveLogPath, resolvePhase, recordAdmissionWait, recordAdmissionExpiry,
  sumAdmissionWaitForPhase, readAdmissionPhases, admissionWaitSeconds, main,
};

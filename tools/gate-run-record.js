#!/usr/bin/env node
'use strict';

// The gate's DURABLE per-run record.
//
// tools/test-gate.sh deletes its own GATE_TMP on exit (gate_cleanup, :862-869),
// so a phase that already failed has nowhere durable to be read from while the
// commit gate keeps collecting the full failure set (--fail-fast stays off
// in the commit hook). This module owns one machine-level root --
//
//   ${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/gate-runs/<runId>/
//
// holding, once each:
//   started.json     written before the first phase launches
//   failing.json     the FIRST time a phase ends in a terminal FAIL, rc ∉ {"",0,3}
//   failures.jsonl   every terminal FAIL, appended as it happens
//   completed.json   on every exit, including SIGTERM/SIGINT
//
// A watcher finds the run by ownerSessionId and wakes the agent from
// failing.json; without a watcher the gate behaves exactly as before plus the
// two lines tools/test-gate.sh prints from this record.
//
// ADVISORY, by design: every failure here prints one `[test-gate] run-record:
// <code>` line on stderr and never changes the gate's exit code or VERDICT.
// This deliberately differs from the earlier receipt rule, which turned
// publication failure into rc 3.
//
// failing.json is
// first-writer-wins, so only the FIRST failure was visible while the commit gate
// kept collecting the rest. failures.jsonl is the stream beside it: ONE JSON line
// per terminal FAIL, appended by the phase that saw it, and readable mid-run
// (readFailures) so a fixer starts per failure instead of at the end. It is a
// SECOND copy of an advisory fact -- failing.json stays the record of truth and
// its behaviour is unchanged.
//
// Writer rules (retained): runId is crypto.randomBytes(16) hex;
// mkdir is exclusive (0700, never reused); files are 0600; run directories and
// records are lstat-checked and a symlink is refused; a record is published
// atomically from a private temp file (exclusive link, then the owned temp is
// unlinked), so the first writer wins and an identical re-publish is idempotent.
//
// (lint-flow): the record is what the lint-flow measurement reads back. `started.json` names
// the branch/tree the run measured; `failing.json` names WHICH lint or test identities failed (read
// through lib/landing/failure-identity.js, the one module that owns that parse -- never a second
// reader); `completed.json` says whether base-red tolerance excused them. Every one of those fields
// is ADDITIVE and ADVISORY: a reader of an older record still parses it (a missing field reads as
// null / [] / {}), and a record that cannot be written is still one stderr line, never a verdict.
//
// CLI (called from bash; one JSON line on stdout, exit 0 ok / 2 usage / 1 io):
//   node tools/gate-run-record.js start   --mode commit|fast|full|landing|box-commit
//                                        [--gate-tmp DIR] [--pid N] [--branch NAME] [--head-sha OID]
//                                        [--plan-base OID] [--worktree DIR]
//   node tools/gate-run-record.js failing --run-dir DIR --run-id HEX --phase NAME --rc N [--log PATH]
//   node tools/gate-run-record.js finish  --run-dir DIR --run-id HEX --exit N
//                                        --verdict PASS|FAIL|INCONCLUSIVE [--reason TEXT]...
//                                        [--base-red-json PATH] [--phase-seconds-json PATH]
//                                        [--admission-json PATH]
//   node tools/gate-run-record.js failures --run-dir DIR        (read failures.jsonl back)
//   node tools/gate-run-record.js report  --since YYYY-MM-DD [--json]
// `report` is READ-ONLY: it never writes a record, and a directory it cannot read is skipped.
// The owner session id comes from the environment (CLAUDE_CODE_SESSION_ID):
// CTM_SESSION_ID is NEVER used as a fallback -- it can be stale in resumed Codex
// processes, and Codex has no asyncRewake.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCHEMA_VERSION = 1;
const RUN_ID_RE = /^[0-9a-f]{32}$/;
const MODES = new Set(['commit', 'fast', 'full', 'landing', 'box-commit']);
const VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE']);

// retention: a completed run is kept 7 days; a run with no completion
// whose pid is dead is kept 1 day. A run whose pid is alive is never pruned.
const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_RETENTION_MS = 24 * 60 * 60 * 1000;
// The on-start sweep runs at most once an hour, stamped in the run root.
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const STAMP_NAME = '.prune-stamp';

// the failing record is a POINTER to the failure, not a copy of the log: at most this many
// identities, this many detail lines each, each this long.
const IDENTITY_MAX = 20;
const DETAIL_LINES_MAX = 5;
const DETAIL_LINE_CHARS = 300;
// `report` -- the branch a run with no branch is grouped under, and how many identities the
// top list names.
const UNKNOWN_BRANCH = '(unknown)';
const TOP_IDENTITIES = 10;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A NUL byte does not survive a terminal, so a printed identity key shows its own separator as the
// two characters `\0` (tools/gate-base-red.js's visibleKey, read the same way). The JSON keeps the raw
// key.
const NUL = '\u0000';
// the streamed-failure log beside failing.json. There is deliberately NO `seq` field: "lines
// read so far + 1" is a read-modify-write race between the phases that append concurrently, and the
// O_APPEND write order is already the true sequence -- readFailures returns rows in exactly that
// order, so a consumer never needs a number to sort by. `at` is wall-clock ISO for humans; two rows
// from the same millisecond are still ordered by their position in the file.
const FAILURES_NAME = 'failures.jsonl';
// A line is written with ONE write() to an O_APPEND fd: below 4 KiB that is atomic on Linux, so
// concurrent appenders never interleave a line. Each variable-length field is clamped well under
// that, which makes a whole row (runId 32 + phase + at 24 + logPath) far below the limit.
const FAILURE_FIELD_CHARS = 512;
// The one advisory line every failure in this module prints (never a verdict, never an exit code).
const ADVISORY_PREFIX = '[test-gate] run-record: ';
// The switches that take no value: `parseFlags` would otherwise read the NEXT argv as their value.
const BOOLEAN_FLAGS = new Set(['json']);

// A typed failure. `code` is what the CLI reports as `[test-gate] run-record: <code>`.
class GateRunError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'GateRunError';
    this.code = code;
  }
}

function runRoot({ env = process.env } = {}) {
  const explicit = env && env.XDG_STATE_HOME ? String(env.XDG_STATE_HOME).trim() : '';
  const base = explicit || path.join((env && env.HOME) || os.homedir(), '.local', 'state');
  return path.join(base, 'ctm-memda', 'gate-runs');
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, we may not signal it. Anything else: not alive.
    return error && error.code === 'EPERM';
  }
}

function toPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

// "stored as given; empty is null" -- a branch, a sha or a plan base the caller could not
// resolve is absent, never the empty string (a reader must be able to tell "no plan base" from
// "the empty plan base").
function blankToNull(value) {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text.trim() === '' ? null : text;
}

// One JSON object from a side file, or null: absent, unreadable, unparseable, an array or a
// non-object are all "the caller gave us nothing" (advisory -- see readBaseRed/readPhaseSeconds).
function readJsonObject(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: the flag is optional and the side file is written by another process (or not at all)
    return null;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    // expected: an unparseable side file stores null/{} rather than failing the record
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

function stringList(value) {
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}

// the base-red decision, as tools/gate-base-red.js --json-out writes it. Null (never a
// half-filled object) when the flag is absent or the file cannot be read as one.
function readBaseRed(file) {
  if (!file) return null;
  const value = readJsonObject(file);
  if (!value) return null;
  const reason = typeof value.reason === 'string' && value.reason ? value.reason : null;
  return { tolerated: stringList(value.tolerated), untolerated: stringList(value.untolerated), reason };
}

// `{ <phase>: <wall seconds> }`, numbers only -- a value that is not a finite number is not a
// measurement and is dropped rather than coerced.
function readPhaseSeconds(file) {
  if (!file) return {};
  const value = readJsonObject(file);
  if (!value) return {};
  const seconds = {};
  for (const [phase, raw] of Object.entries(value)) {
    if (typeof raw === 'number' && Number.isFinite(raw)) seconds[String(phase)] = raw;
  }
  return seconds;
}

// `admission.phases` -- what each phase WAITED for a test slot, and whether it ever
// got one. `file` is the JSON-lines log tools/test-slot-broker/admission-log.js writes
// (`{phase, waitedMs}` for a wait, `{phase, waitedMs, expired, reason}` for an expiry); the gate stages
// it into this run dir because $GATE_TMP is removed before the record is written. The grouping (sum the
// waits, OR the expiry flag, keep a reason only when it is unambiguous) lives in ONE place, admission-log's
// readAdmissionPhases, so the run record and the gate row can never disagree about a phase.
//
// ADVISORY, like every other side input on this record: a missing/unreadable file is `{ phases: [] }`,
// never an error. The read is guarded because admission-log is required defensively -- a tree without it
// still publishes a record (the run record predates the log and must outlive it).
function readAdmission(file) {
  if (!file) return { phases: [] };
  let reader;
  try {
    reader = require('./test-slot-broker/admission-log.js');
  } catch (error) {
    // expected: a tree without the broker's log module stores no phases rather than failing the record
    return { phases: [] };
  }
  let phases;
  try {
    phases = reader.readAdmissionPhases(file);
  } catch (error) {
    // expected: an unreadable/absent admission log is "this run did not use the log", not a failure
    return { phases: [] };
  }
  return { phases: Array.isArray(phases) ? phases : [] };
}

// the identity keys one phase log names, and the first lines of each. The parse is
// lib/landing/failure-identity.js's (`identitiesFromLog`), required the way every other caller
// spells it -- a literal relative specifier the OSS export rewrites, so no repo-root join is built
// here (tools/repo-root-join-lint.js). PURE-ish and total: an unreadable log, a tree without the
// landing module, or a parse that throws all yield `{ identities: [], firstLines: {} }` plus one
// advisory line -- never a failed record (a run's first terminal FAIL must still be published).
function identityEvidence(logPath) {
  const empty = { identities: [], firstLines: {} };
  if (!logPath) return empty;
  let text;
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch (error) {
    process.stderr.write(`${ADVISORY_PREFIX}log_unreadable\n`);
    return empty;
  }
  let failureIdentity;
  try {
    failureIdentity = require('../packages/ctm/lib/landing/failure-identity.js');
  } catch (error) {
    // expected: the landing module is not in this tree, so no identity can be named here
    process.stderr.write(`${ADVISORY_PREFIX}identity_module_missing\n`);
    return empty;
  }
  let identities;
  try {
    identities = failureIdentity.identitiesFromLog(text).identities;
  } catch (error) {
    // expected: a parser that cannot read this text names no identity (the record still publishes)
    process.stderr.write(`${ADVISORY_PREFIX}identity_parse_failed\n`);
    return empty;
  }
  const keys = [];
  const firstLines = {};
  for (const identity of Array.isArray(identities) ? identities : []) {
    if (keys.length >= IDENTITY_MAX) break;
    let key;
    try {
      key = failureIdentity.identityKey(identity);
    } catch (error) {
      // expected: a row this module cannot key is skipped, never guessed at
      continue;
    }
    if (!key || firstLines[key] !== undefined) continue;
    keys.push(key);
    firstLines[key] = identityLines(identity);
  }
  return { identities: keys, firstLines };
}

// The lines stored for one identity: the row's own violation lines when it has them (a lint's
// `  - <violation>` rows, which is what compares against the base tree), else the row's own
// text -- its reason when the parser read one, and its key (the file, the lint command, the phase
// name) when it did not. Capped and truncated: a record is a pointer, not a transcript.
function identityLines(identity) {
  const detail = identity && Array.isArray(identity.detail) ? identity.detail : [];
  const source = detail.length
    ? detail
    : [identity && typeof identity.reason === 'string' && identity.reason
      ? identity.reason
      : (identity && typeof identity.key === 'string' ? identity.key : '')];
  return source
    .map((line) => String(line))
    .filter((line) => line !== '')
    .slice(0, DETAIL_LINES_MAX)
    .map((line) => line.slice(0, DETAIL_LINE_CHARS));
}

// a record written before the new fields existed still reads -- each normalizer fills
// only what is MISSING and never rejects a record for what it does not carry.
function normalizeStarted(started) {
  if (!started) return started;
  return {
    ...started,
    branch: started.branch === undefined ? null : started.branch,
    headSha: started.headSha === undefined ? null : started.headSha,
    planBase: started.planBase === undefined ? null : started.planBase,
    worktree: started.worktree === undefined ? null : started.worktree,
  };
}

function normalizeFailing(failing) {
  if (!failing) return failing;
  const firstLines = failing.firstLines && typeof failing.firstLines === 'object' && !Array.isArray(failing.firstLines)
    ? failing.firstLines
    : {};
  return {
    ...failing,
    identities: Array.isArray(failing.identities) ? failing.identities : [],
    firstLines,
  };
}

function normalizeCompleted(completed) {
  if (!completed) return completed;
  const baseRed = completed.baseRed && typeof completed.baseRed === 'object' && !Array.isArray(completed.baseRed)
    ? completed.baseRed
    : null;
  const phaseSeconds = completed.phaseSeconds && typeof completed.phaseSeconds === 'object' && !Array.isArray(completed.phaseSeconds)
    ? completed.phaseSeconds
    : {};
  // `admission` is ADDITIVE and OPTIONAL. A writer that supplied an admission log stores
  // `{ phases: [...] }`; a record written without one (or an older record) keeps its exact shape --
  // normalize only repairs a malformed inner shape, it never invents the field, so a reader must spell
  // `completed.admission?.phases ?? []`. A non-array `phases` is dropped rather than handed on.
  const normalized = { ...completed, baseRed, phaseSeconds };
  const admission = completed.admission;
  if (admission && typeof admission === 'object' && !Array.isArray(admission) && Array.isArray(admission.phases)) {
    normalized.admission = { phases: admission.phases };
  } else {
    delete normalized.admission;
  }
  return normalized;
}

// One private temp file in the target directory, chmod 0600 (umask-proof),
// hard-linked onto `file` so an existing record is never overwritten; the
// owned temp is always removed. Returns false on EEXIST.
function publishJsonExclusive(file, value) {
  const payload = `${JSON.stringify(value)}\n`;
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(temp, 0o600);
    fs.linkSync(temp, file);
    return true;
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* the close error cannot change the caller's outcome */ }
    }
    try { fs.unlinkSync(temp); } catch { /* temp may never have been created, or is already gone */ }
  }
}

// A run directory is lstat-checked (never followed) and its records are read
// only as plain files: a symlinked directory or record is refused, not read.
function assertRunDir(runDir, expectedRunId) {
  let stat;
  try {
    stat = fs.lstatSync(runDir);
  } catch (error) {
    throw new GateRunError(error && error.code === 'ENOENT' ? 'missing' : 'io', `cannot stat run dir ${runDir}`);
  }
  if (stat.isSymbolicLink()) throw new GateRunError('symlink', `run dir is a symlink: ${runDir}`);
  if (!stat.isDirectory()) throw new GateRunError('not_a_directory', `run dir is not a directory: ${runDir}`);

  const startedPath = path.join(runDir, 'started.json');
  let startedStat;
  try {
    startedStat = fs.lstatSync(startedPath);
  } catch (error) {
    throw new GateRunError(error && error.code === 'ENOENT' ? 'missing_started' : 'io', `cannot stat ${startedPath}`);
  }
  if (startedStat.isSymbolicLink()) throw new GateRunError('symlink', `started.json is a symlink: ${startedPath}`);
  if (!startedStat.isFile()) throw new GateRunError('malformed', `started.json is not a file: ${startedPath}`);

  let started;
  try {
    started = JSON.parse(fs.readFileSync(startedPath, 'utf8'));
  } catch {
    throw new GateRunError('malformed', `started.json is not valid JSON: ${startedPath}`);
  }
  if (!started || typeof started !== 'object' || Array.isArray(started)) {
    throw new GateRunError('malformed', `started.json is not an object: ${startedPath}`);
  }
  if (started.schemaVersion !== SCHEMA_VERSION) throw new GateRunError('malformed', 'unexpected schemaVersion in started.json');
  if (typeof started.runId !== 'string' || !RUN_ID_RE.test(started.runId)) {
    throw new GateRunError('malformed', 'started.json has no valid runId');
  }
  if (expectedRunId && started.runId !== expectedRunId) {
    throw new GateRunError('run_id_mismatch', `runId ${expectedRunId} does not match ${started.runId}`);
  }
  return started;
}

function readRecord(runDir, name) {
  const file = path.join(runDir, name);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new GateRunError('io', `cannot stat ${file}`);
  }
  if (stat.isSymbolicLink()) throw new GateRunError('symlink', `${name} is a symlink: ${file}`);
  if (!stat.isFile()) throw new GateRunError('malformed', `${name} is not a file: ${file}`);
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new GateRunError('malformed', `${name} is not valid JSON: ${file}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GateRunError('malformed', `${name} is not an object: ${file}`);
  }
  return value;
}

// one run per gate invocation, before the first phase launches.
function startRun({
  root = runRoot(),
  mode,
  ownerSessionId = '',
  pid = process.pid,
  startedAtMs = Date.now(),
  gateTmp = '',
  isPidAlive,
  branch = '',
  headSha = '',
  planBase = '',
  worktree = '',
} = {}) {
  if (!MODES.has(String(mode))) throw new GateRunError('usage', `--mode must be one of ${[...MODES].join('|')}`);
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new GateRunError((error && error.code) || 'io', `cannot create run root ${root}`);
  }
  // The retention sweep is advisory too: a failure to prune never blocks a run.
  try {
    maybePruneRuns({ root, nowMs: startedAtMs, isPidAlive });
  } catch { /* prune is best-effort; the run it would have swept is still readable */ }

  let runId = '';
  let runDir = '';
  for (let attempt = 0; attempt < 8 && !runDir; attempt += 1) {
    runId = crypto.randomBytes(16).toString('hex');
    const candidate = path.join(root, runId);
    try {
      fs.mkdirSync(candidate, { mode: 0o700 });
      fs.chmodSync(candidate, 0o700);
      runDir = candidate;
    } catch (error) {
      if (error && error.code === 'EEXIST') continue; // 128 bits of entropy: a retry is cheaper than a reuse
      throw new GateRunError((error && error.code) || 'io', `cannot create run dir under ${root}`);
    }
  }
  if (!runDir) throw new GateRunError('io', `cannot create a unique run dir under ${root}`);

  const started = {
    schemaVersion: SCHEMA_VERSION,
    runId,
    mode: String(mode),
    ownerSessionId: ownerSessionId ? String(ownerSessionId) : '',
    pid: toPositiveInt(pid, 0),
    startedAtMs: toPositiveInt(startedAtMs, Date.now()),
    gateTmp: gateTmp ? String(gateTmp) : '',
    // which tree this run measured. `worktree` is the ORIGINATING checkout (under
    // --staged-snapshot, the developer's own worktree, never the staged snapshot dir GATE_TMP
    // lives in), and defaults to this process's cwd.
    branch: blankToNull(branch),
    headSha: blankToNull(headSha),
    planBase: blankToNull(planBase),
    worktree: blankToNull(worktree) || process.cwd(),
  };
  try {
    const published = publishJsonExclusive(path.join(runDir, 'started.json'), started);
    if (!published) throw new GateRunError('exists', 'started.json already exists');
  } catch (error) {
    throw error instanceof GateRunError ? error : new GateRunError((error && error.code) || 'io', 'cannot write started.json');
  }
  return { runId, runDir };
}

// one variable-length field of a failures.jsonl row, clamped so a row stays far under the
// single-write atomicity bound (FAILURE_FIELD_CHARS above). Total: any value becomes a string.
function clampField(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return text.length > FAILURE_FIELD_CHARS ? text.slice(0, FAILURE_FIELD_CHARS) : text;
}

// An ISO timestamp for a millisecond clock, total: a clock outside the Date range (an injected or
// corrupt value) falls back to now rather than throwing out of an advisory append.
function isoOrNow(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

// append ONE row to failures.jsonl. Opened 'a' (O_APPEND) and written with a SINGLE
// writeSync of the whole line including '\n', so concurrent phases cannot interleave a line and the
// line order is the call order. ADVISORY exactly like the rest of this module: a failure to append
// is REPORTED as one `[test-gate] run-record: <code>` stderr line and returns false -- it never
// throws and never changes the caller's exit code (tools/test-gate.sh reads only failing.json, and
// calls this with `|| true`). fsync is deliberately not taken: a durable copy is failing.json's job.
function appendFailureRow(runDir, row) {
  const line = `${JSON.stringify(row)}\n`;
  let fd;
  try {
    fd = fs.openSync(path.join(runDir, FAILURES_NAME), 'a', 0o600);
    fs.writeSync(fd, line);
    return true;
  } catch (error) {
    // REPORT (one line): a read-only run dir, a full disk or a failures.jsonl that is not a plain
    // file must not turn an advisory stream into a gate failure.
    process.stderr.write(`${ADVISORY_PREFIX}failures_append_failed\n`);
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* the close error cannot change the caller's outcome */ }
    }
  }
}

// reader: the rows failures.jsonl holds, in file (append) order -- which IS the sequence (see
// FAILURES_NAME). Accepts a run directory path (a plain string) or `{ runDir }` (this module's
// other readers). A missing file is `[]` (no terminal FAIL yet); a symlinked or non-file
// failures.jsonl is refused like every other record here; a line that does not parse is skipped --
// the ONLY torn line an atomic append allows is the one a reader raced at the tail, and the next
// poll re-reads it finished.
function readFailures(runDir) {
  const dir = runDir && typeof runDir === 'object' ? runDir.runDir : runDir;
  if (!dir) throw new GateRunError('usage', 'runDir is required');
  const file = path.join(dir, FAILURES_NAME);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return []; // expected: no terminal FAIL yet
    throw new GateRunError((error && error.code) || 'io', `cannot stat ${file}`);
  }
  if (stat.isSymbolicLink()) throw new GateRunError('symlink', `${FAILURES_NAME} is a symlink: ${file}`);
  if (!stat.isFile()) throw new GateRunError('malformed', `${FAILURES_NAME} is not a file: ${file}`);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new GateRunError((error && error.code) || 'io', `cannot read ${file}`);
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch (error) {
      // expected: a torn tail line -- this reader raced an append, or a writer died mid-write
      continue;
    }
    if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
  }
  return rows;
}

// the FIRST terminal FAIL writes failing.json; later failures never
// rewrite it ({"written":false,"reason":"already_failing"}). EVERY terminal
// FAIL appends one row to failures.jsonl, first or not.
function markFailing({ runDir, runId, phase, rc, atMs = Date.now(), logPath = '' }) {
  if (!runDir) throw new GateRunError('usage', '--run-dir is required');
  if (!phase) throw new GateRunError('usage', '--phase is required');
  const started = assertRunDir(runDir, runId);
  // runs BEFORE the first-writer-wins publish below: a phase that loses the failing.json race
  // is exactly the failure exists to make visible, so the stream must not depend on who won.
  // The row shape is (`{"phase","rc","at","runId"}`) plus `logPath` -- the one
  // per-phase detail this command is given (`--log`); there is no `files` flag to copy.
  appendFailureRow(runDir, {
    v: SCHEMA_VERSION,
    runId: started.runId,
    phase: clampField(phase),
    rc: toPositiveInt(rc, 0),
    at: isoOrNow(toPositiveInt(atMs, Date.now())),
    logPath: clampField(logPath ? String(logPath) : ''),
  });
  const evidence = identityEvidence(logPath);
  const record = {
    schemaVersion: SCHEMA_VERSION,
    runId: started.runId,
    phase: String(phase),
    rc: toPositiveInt(rc, 0),
    atMs: toPositiveInt(atMs, Date.now()),
    logPath: logPath ? String(logPath) : '',
    // WHICH identities failed, so a reader never has to re-parse a log the gate has already
    // deleted (GATE_TMP is removed on exit) to learn what this run was about.
    identities: evidence.identities,
    firstLines: evidence.firstLines,
  };
  let published;
  try {
    published = publishJsonExclusive(path.join(runDir, 'failing.json'), record);
  } catch (error) {
    throw new GateRunError((error && error.code) || 'io', 'cannot write failing.json');
  }
  return published ? { written: true } : { written: false, reason: 'already_failing' };
}

// completed.json on every exit path. Immutable: an existing identical
// record is idempotent ({"published":false,"reason":"already_identical"}), a
// conflicting one is never overwritten ({"published":false,"reason":"already_completed"}).
function finishRun({
  runDir,
  runId,
  exitCode,
  verdict,
  reasons = [],
  finishedAtMs = Date.now(),
  baseRedJson = '',
  phaseSecondsJson = '',
  admissionJson = '',
}) {
  if (!runDir) throw new GateRunError('usage', '--run-dir is required');
  if (!VERDICTS.has(String(verdict))) throw new GateRunError('usage', `--verdict must be one of ${[...VERDICTS].join('|')}`);
  const started = assertRunDir(runDir, runId);
  const record = {
    schemaVersion: SCHEMA_VERSION,
    runId: started.runId,
    exitCode: toPositiveInt(exitCode, 1),
    verdict: String(verdict),
    reasons: (Array.isArray(reasons) ? reasons : []).map((reason) => String(reason)).filter(Boolean),
    finishedAtMs: toPositiveInt(finishedAtMs, Date.now()),
    // did base-red tolerance excuse this FAIL (`null` = the tool never ran, or the flag was
    // not passed), and how long did each phase take. Both are side files tools/test-gate.sh stages in
    // this run dir, because $GATE_TMP is removed before this record is written.
    baseRed: readBaseRed(baseRedJson),
    phaseSeconds: readPhaseSeconds(phaseSecondsJson),
  };
  // How long each phase queued for a test slot, and whether any phase hit the admission ceiling
  // instead of a grant. A side file tools/test-gate.sh stages here, because $GATE_TMP is gone by now.
  // The field is written ONLY when the caller passed --admission-json, so a run that never used the
  // admission log keeps the exact record shape it had before this field existed.
  if (admissionJson) record.admission = readAdmission(admissionJson);
  let published;
  try {
    published = publishJsonExclusive(path.join(runDir, 'completed.json'), record);
  } catch (error) {
    throw new GateRunError((error && error.code) || 'io', 'cannot write completed.json');
  }
  if (published) return { published: true };
  let existing = null;
  try { existing = readRecord(runDir, 'completed.json'); } catch { existing = null; }
  const identical = existing !== null && JSON.stringify(existing) === JSON.stringify(record);
  return { published: false, reason: identical ? 'already_identical' : 'already_completed' };
}

function readRun({ runDir, runId, expectedRunId } = {}) {
  if (!runDir) throw new GateRunError('usage', 'runDir is required');
  const started = assertRunDir(runDir, runId || expectedRunId);
  return {
    started: normalizeStarted(started),
    failing: normalizeFailing(readRecord(runDir, 'failing.json')),
    completed: normalizeCompleted(readRecord(runDir, 'completed.json')),
  };
}

// Every readable run under the root. A directory that is not a run dir, or
// whose records do not parse, is skipped and counted on `.skipped`.
function listRuns({ root = runRoot() } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return Object.assign([], { skipped: 0 });
    throw new GateRunError((error && error.code) || 'io', `cannot read run root ${root}`);
  }
  const runs = [];
  let skipped = 0;
  for (const entry of entries) {
    if (!RUN_ID_RE.test(entry.name)) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      skipped += 1;
      continue;
    }
    const runDir = path.join(root, entry.name);
    try {
      runs.push({ runDir, started: normalizeStarted(assertRunDir(runDir, entry.name)) });
    } catch {
      skipped += 1;
    }
  }
  runs.sort((a, b) => a.started.startedAtMs - b.started.startedAtMs);
  return Object.assign(runs, { skipped });
}

// `report --since <YYYY-MM-DD> [--json]` -- the lint-flow measurement, read back from the
// durable records. Commit-mode runs are grouped by branch (a run that named none is `(unknown)`);
// each branch reports how many runs it took, from its first run in the window, to reach its first
// PASS (`runsToFirstPass`), or says it never did. The window's top failing identities are counted
// once per run (a run's own identities are already de-duplicated by failure-identity.js).
// READ-ONLY: it writes nothing, and a run whose records stopped parsing is skipped, never fatal.
function reportRuns({ root = runRoot(), since, asJson = false } = {}) {
  const sinceMs = sinceMsOf(since);
  const entries = [];
  for (const run of listRuns({ root })) {
    if (run.started.mode !== 'commit') continue;
    if (toPositiveInt(run.started.startedAtMs, 0) < sinceMs) continue;
    let full = null;
    try {
      full = readRun({ runDir: run.runDir });
    } catch (error) {
      // expected: a run whose records mid-write do not parse is skipped, not fatal
      full = null;
    }
    if (full) entries.push(full);
  }

  const byBranch = new Map();
  const identityCounts = new Map();
  for (const entry of entries) {
    const branch = entry.started.branch || UNKNOWN_BRANCH;
    let group = byBranch.get(branch);
    if (!group) {
      group = { branch, runs: 0, runsToFirstPass: null, firstAtMs: toPositiveInt(entry.started.startedAtMs, 0) };
      byBranch.set(branch, group);
    }
    group.runs += 1;
    if (group.runsToFirstPass === null && entry.completed && entry.completed.verdict === 'PASS') {
      group.runsToFirstPass = group.runs;
    }
    const failed = entry.failing && Array.isArray(entry.failing.identities) ? entry.failing.identities : [];
    for (const key of failed) identityCounts.set(key, (identityCounts.get(key) || 0) + 1);
  }

  const branches = [...byBranch.values()]
    .sort((a, b) => (a.firstAtMs - b.firstAtMs) || (a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0))
    .map((group) => ({ branch: group.branch, runs: group.runs, runsToFirstPass: group.runsToFirstPass }));
  const topIdentities = [...identityCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, TOP_IDENTITIES)
    .map(([identityKeyValue, count]) => ({ identityKey: identityKeyValue, count }));

  if (asJson) {
    return `${JSON.stringify({ contract: 1, since, runs: entries.length, branches, topIdentities }, null, 2)}\n`;
  }
  const lines = [`since ${since}: ${entries.length} commit run(s) across ${branches.length} branch(es)`];
  for (const group of branches) {
    lines.push(group.runsToFirstPass === null
      ? `${group.branch}: no PASS yet (${group.runs} runs)`
      : `${group.branch}: ${group.runsToFirstPass} run(s) to first PASS`);
  }
  if (topIdentities.length) {
    lines.push(`top failing identities (${topIdentities.length}):`);
    for (const row of topIdentities) lines.push(`  ${row.count}  ${String(row.identityKey).split(NUL).join('\\0')}`);
  }
  return `${lines.join('\n')}\n`;
}

function sinceMsOf(value) {
  if (typeof value !== 'string' || !SINCE_RE.test(value)) throw new GateRunError('usage', '--since must be YYYY-MM-DD');
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) throw new GateRunError('usage', `--since is not a real date: ${value}`);
  return ms;
}

// retention. Never prunes a run whose pid is alive.
function pruneRuns({ root = runRoot(), nowMs = Date.now(), isPidAlive = defaultIsPidAlive } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return { pruned: 0, kept: 0 };
    throw new GateRunError((error && error.code) || 'io', `cannot read run root ${root}`);
  }
  let pruned = 0;
  let kept = 0;
  for (const entry of entries) {
    if (!RUN_ID_RE.test(entry.name)) continue;
    // Never follow (or remove through) a symlinked run dir.
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const runDir = path.join(root, entry.name);
    let started;
    try {
      started = assertRunDir(runDir, entry.name);
    } catch {
      kept += 1;
      continue;
    }
    if (isPidAlive(started.pid)) {
      kept += 1;
      continue;
    }
    let completed = null;
    try { completed = readRecord(runDir, 'completed.json'); } catch { completed = null; }
    const finishedAtMs = completed ? toPositiveInt(completed.finishedAtMs, started.startedAtMs) : null;
    const expired = completed
      ? nowMs - finishedAtMs > COMPLETED_RETENTION_MS
      : nowMs - started.startedAtMs > ORPHAN_RETENTION_MS;
    if (!expired) {
      kept += 1;
      continue;
    }
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
      pruned += 1;
    } catch {
      kept += 1;
    }
  }
  return { pruned, kept };
}

// The on-start sweep, at most once an hour (stamp file in the run root). The
// stamp carries the clock that wrote it, so an injected clock reads back what it
// wrote instead of comparing itself to the filesystem's own mtime.
function maybePruneRuns({ root = runRoot(), nowMs = Date.now(), isPidAlive = defaultIsPidAlive } = {}) {
  const stamp = path.join(root, STAMP_NAME);
  let lastMs = null;
  try {
    const parsed = Number(fs.readFileSync(stamp, 'utf8').trim());
    if (Number.isFinite(parsed)) lastMs = parsed;
  } catch { /* no stamp yet: this is the first start in the window */ }
  if (lastMs === null) {
    try { lastMs = fs.statSync(stamp).mtimeMs; } catch { lastMs = null; }
  }
  if (lastMs !== null && nowMs - lastMs < PRUNE_INTERVAL_MS) return { skipped: true, pruned: 0, kept: 0 };
  try {
    fs.writeFileSync(stamp, `${nowMs}\n`, { mode: 0o600 });
  } catch { /* the stamp is an optimization: prune anyway */ }
  const result = pruneRuns({ root, nowMs, isPidAlive });
  return { skipped: false, ...result };
}

// --- CLI -------------------------------------------------------------------

function parseFlags(argv) {
  const flags = { reasons: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) throw new GateRunError('usage', `unexpected argument ${arg}`);
    const key = arg.slice(2);
    // A switch (`--json`) carries no value: taking the next argv as one would eat the flag after it.
    if (BOOLEAN_FLAGS.has(key)) { flags[key] = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new GateRunError('usage', `${arg} requires a value`);
    index += 1;
    if (key === 'reason') flags.reasons.push(value);
    else flags[key] = value;
  }
  return flags;
}

function cliMain(argv) {
  const command = argv[0];
  const flags = parseFlags(argv.slice(1));
  switch (command) {
    case 'start': {
      const result = startRun({
        mode: flags.mode,
        gateTmp: flags['gate-tmp'] || '',
        pid: flags.pid === undefined ? process.pid : Number(flags.pid),
        ownerSessionId: process.env.CLAUDE_CODE_SESSION_ID || '',
        branch: flags.branch || '',
        headSha: flags['head-sha'] || '',
        planBase: flags['plan-base'] || '',
        worktree: flags.worktree || '',
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    case 'failing': {
      const result = markFailing({
        runDir: flags['run-dir'],
        runId: flags['run-id'] || '',
        phase: flags.phase,
        rc: flags.rc,
        logPath: flags.log || '',
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    case 'finish': {
      const result = finishRun({
        runDir: flags['run-dir'],
        runId: flags['run-id'] || '',
        exitCode: flags.exit === undefined ? 1 : Number(flags.exit),
        verdict: flags.verdict,
        reasons: flags.reasons,
        baseRedJson: flags['base-red-json'] || '',
        phaseSecondsJson: flags['phase-seconds-json'] || '',
        admissionJson: flags['admission-json'] || '',
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    case 'report': {
      process.stdout.write(reportRuns({ since: flags.since, asJson: flags.json === true }));
      return 0;
    }
    case 'failures': {
      // the read-back a mid-verify fixer (or a shell lane) polls: one JSON line per terminal
      // FAIL, in call order. Read-only, like `report`.
      const rows = readFailures(flags['run-dir']);
      process.stdout.write(rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
      return 0;
    }
    default:
      throw new GateRunError('usage', `unknown command ${command === undefined ? '(none)' : command}`);
  }
}

function reportCliError(error) {
  const code = (error && error.code) || (error && error.name) || 'unknown';
  process.stderr.write(`${ADVISORY_PREFIX}${code}\n`);
  return error instanceof GateRunError && error.code === 'usage' ? 2 : 1;
}

if (require.main === module) {
  let status = 0;
  try {
    status = cliMain(process.argv.slice(2));
  } catch (error) {
    status = reportCliError(error);
  }
  process.exit(status);
}

module.exports = {
  GateRunError,
  runRoot,
  startRun,
  markFailing,
  appendFailureRow,
  readFailures,
  finishRun,
  readAdmission,
  readRun,
  listRuns,
  reportRuns,
  pruneRuns,
  maybePruneRuns,
  identityEvidence,
  defaultIsPidAlive,
  SCHEMA_VERSION,
  RUN_ID_RE,
  FAILURES_NAME,
  FAILURE_FIELD_CHARS,
  IDENTITY_MAX,
  DETAIL_LINES_MAX,
  DETAIL_LINE_CHARS,
  UNKNOWN_BRANCH,
  TOP_IDENTITIES,
  COMPLETED_RETENTION_MS,
  ORPHAN_RETENTION_MS,
  PRUNE_INTERVAL_MS,
};

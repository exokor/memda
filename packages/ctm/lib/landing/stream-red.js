'use strict';
// Stream-verify reds: the post-merge verifier writes its `quarantine_fix` fix-request only
// AFTER the whole gate ends (`merge-first.js#runVerifier` → `settleCulprit` → `never-block-settle.js#settle`
// → `executeDecision`'s quarantine arm), so a phase that finished red waits out the whole gate before a
// fix starts. The red-fixer (`lib/landing-fix-sessions`, a 30 s tick) already spawns from ANY open
// fix-request file, so writing the request as soon as ONE phase finished red starts the fix much
// earlier.
//
// This module STREAMS those reds: while the run is in flight, every verifier tick scans the run's own gate
// log for phases that finished red and mints a PROVISIONAL `quarantine_fix` request per failing test unit —
// exactly the unit key the end settle will build, so the later settle REUSES the same request (idempotent)
// instead of duplicating it, and `promote` fills in the missing `quarantineJobId`/`members`/`evidence`.
//
// TWO SOURCES, because the gate's two line families disagree about which phases they cover:
//
//   1. THE PROGRESS-LINE SOURCE — `[test-gate] progress … phase=<p> state=finished rc=<n> … log=<path>`.
//      The gate prints it from the PARALLEL-GROUP member path as each member finishes, and it names the
//      phase's OWN per-phase log, which is read for the phase's output. It is the EARLIER source for a
//      parallel-group phase, so it is tried first.
//   2. THE SECTION SOURCE — every phase ALSO prints its own section in the run log, in order:
//      `[test-gate] >>> <phase>` … phase output … `[test-gate] FAIL  <phase> (exit <n>, …)` (or
//      `[test-gate] PASS  <phase> (…)`). The progress line is NOT guaranteed. On a real run
//      several phases can finish red while only some printed a progress
//      line, while only one printed `[test-gate] failing:`. `tools/test-gate.sh#gate_mark_failing`
//      is reached only from the parallel-group member path, so a SEQUENTIAL phase (`export-layout`,
//      `ctm-changed`, `root-selected`, `installer-selected`)
//      prints neither line — the section is the source that covers EVERY phase, and the progress line is
//      merely the earlier one for the parallel ones.
//
// Both sources funnel through the same unit builder and the same ledger `unitKey` dedupe, so a phase BOTH
// sources name writes exactly ONE request (the progress source wins; the section mint is then skipped).
//
// WHY THE PROGRESS SOURCE PREPENDS THE `[test-gate] >>> <phase>` HEADER. `train-log-parser.js#parseLogFailures`
// sets an identity's `phase` ONLY from that gate header, and `failure-identity.js#normalizeTestPath` resolves
// a row's relative path against the phase's project dir using it. The per-phase log file does NOT contain the
// header (the gate echoes it to the run stream), so reading the phase log alone would yield phase `''` and a
// project-prefixed path — a DIFFERENT unit key from the end settle's. Prepending the header reproduces the
// run stream's own view of that phase, so `fixRequest.unitKey` matches byte-for-byte. (Verified with a
// scratch probe against the real log: the streamed key equals the end settle's key.) The SECTION source
// needs no prefix — its text already STARTS with the gate's own `>>> <phase>` line.
//
// A section can be 144k lines (`ctm-changed`), and it is written to the run log long before its verdict row,
// so the open section is tracked ACROSS scans by `{ phase, startOffset }` — the byte offset of its `>>>`
// line — never by holding its text. The section's bytes are read back from the run log, by range, only when
// its verdict row arrives.
//
// The switch is read PER CALL (`enabled()`), so an operator can turn streaming off mid-run. Off = every
// export is a no-op and nothing is ever written. This module NEVER throws: it is called from the verifier's
// tick, and a scan that cannot read a log must not fail a landing (errors are REPORTed to stderr).

const fs = require('fs');
const path = require('path');
const state = require('./state');
const fixRequest = require('./fix-request');
const failureIdentity = require('./failure-identity');
const failureAttribution = require('./failure-attribution');
// The fence state's own exported READER (never a hand-parse of fence-state.json), for the
// coverage audit's hold-identity half. `fence-status.js` requires nothing from this module — no cycle.
const fenceStatus = require('./fence-status');
const { boolFlag } = require('../env-flags');
// The settled-run close. Its own module (this file is a runner-side module; the decision is
// testable without a log or a repository). `stats`/`fixLanded`/`git`/`fix-request-cli`'s `runGitFor` are
// the production seams the new module takes INJECTED — none of them requires this module back, so no cycle.
const stats = require('./stats');
const settledGreenClose = require('./settled-green-close');
const fixLanded = require('./fix-landed');
const git = require('./git');
const { runGitFor } = require('./fix-request-cli');

// The gate's own progress line: `[test-gate] progress group=G1 phase=<p> state=finished rc=<n> elapsed=…
// bytes=… log=<path> event="…"`. `.*?` is non-greedy so `phase=(\S+)` stops at the space before
// `state=`, and `log=(\S+)` stops at the space before `event=`.
const PROGRESS_FINISHED = /^\[test-gate\] progress .*? phase=(\S+) state=finished rc=(\d+) .*?log=(\S+)/;
// The EARLIEST signal that a phase's runner already
// printed its post-rerun TERMINAL FAILED block — the progress observer mirrors the RUNNER's last
// `[<label>] …` line into the progress line's `event` field, so
//   `[test-gate] progress group=planned phase=root-selected state=running … log=<path> event="[run-hermetic] FAILED (2 file(s)):"`
// says the block is ALREADY IN the phase's own log, one observer beat after it was written and long
// before the phase's `rc` file exists (`state=finished rc=<n>` never arrived for that phase before the
// run ended) and long before the phase's SECTION is dumped into the run log (the `planned` group's
// sections are written only when the whole group ends). The finished source above cannot see it (no
// `rc`), and the SECTION source cannot see it either (the section is not in the log yet), so without
// this source the red was never streamed at all. Only the two RUNNER labels that print a MULTI-FILE
// `FAILED (N file(s)):` block are matched (`run-hermetic`, `test-suite` — the same two
// `train-log-parser.js` reads); the phase's own log is read exactly as the finished source reads it.
const PROGRESS_FAILED = /^\[test-gate\] progress .*? phase=(\S+) state=\S+ .*?log=(\S+) event="\[(?:run-hermetic|test-suite)\]\s+FAILED \(\d+\s+file\(s\)\):/;
// The gate's own failing mark (tools/test-gate.sh `gate_mark_failing`), which carries the wall-clock instant.
const FAILING_PHASE = /^\[test-gate\] failing: phase=(\S+) rc=(\d+) at=(\S+)/;
// The SECTION source's three line forms (tools/test-gate.sh prints `>>> <phase>` then the phase transcript
// verbatim, then the verdict row). `[\w-]+` mirrors `failure-identity.js#FAIL_PHASE_ROW`, so the phase the
// section closes on is the phase the identity reader names.
const SECTION_OPEN = /^\[test-gate\] >>> ([\w-]+)\s*$/;
const SECTION_FAIL = /^\[test-gate\] FAIL\s+([\w-]+)\s+\(exit (\d+)/;
const SECTION_PASS = /^\[test-gate\] PASS\s+([\w-]+)\s+\(/;
// rc 3 = DEGRADED (tools/test-gate.sh): the phase was marked failing for a reason the run itself could not
// reduce to a red — never a unit a fixer can act on, so it is skipped exactly like rc 0.
const RC_DEGRADED = 3;
const REQUEST_KIND = 'quarantine_fix';
const PROVISIONAL_REASON = 'provisional_stream';

function enabled() {
  return boolFlag('LAND_VERIFIER_STREAM_REDS', true);
}

// One ledger per verify RUN, beside the fix-requests it mints (same `root` = `ctx.root`).
function ledgerDir(root) {
  return path.join(root, 'stream-reds');
}

function ledgerFile(root, verifyJobId) {
  return path.join(ledgerDir(root), `${verifyJobId}.json`);
}

function freshLedger(verifyJobId, tip, offset) {
  return {
    verifyJobId,
    tip: tip === undefined || tip === null ? null : tip,
    offset: Number.isFinite(offset) ? offset : 0,
    // The SECTION source's cross-scan state: the section whose `>>>` line was seen but whose verdict row
    // has not (yet) been printed, and the `[test-gate] failing:` instants seen so far, by phase. NEVER the
    // section's text — a section reaches 144k lines.
    openSection: null,
    failingAt: {},
    // The phases whose own log a PROGRESS_FAILED line (`state=running … event="… FAILED
    // (N file(s)):"`) already caused this run to read — so the repeated observer heartbeats for the same
    // phase (`elapsed=1078s`, `elapsed=1080s`, …) never re-read a phase log that can be megabytes.
    progressFailedSeen: {},
    units: [],
  };
}

function readLedger(root, verifyJobId) {
  const raw = state.readJsonSafe(ledgerFile(root, verifyJobId));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.units)) {
    return freshLedger(verifyJobId, null, 0);
  }
  // A ledger written before the SECTION source existed has neither field: normalise rather than reject, so
  // a run already in flight when the new code loads keeps its offset and its minted units.
  if (!raw.openSection || typeof raw.openSection !== 'object') raw.openSection = null;
  if (!raw.failingAt || typeof raw.failingAt !== 'object') raw.failingAt = {};
  // A ledger written before the progress-FAILED source existed has no `progressFailedSeen`:
  // normalise to `{}` so a run already in flight keeps its offset and its minted units.
  if (!raw.progressFailedSeen || typeof raw.progressFailedSeen !== 'object') raw.progressFailedSeen = {};
  return raw;
}

function writeLedger(root, ledger) {
  state.writeJsonAtomic(ledgerFile(root, ledger.verifyJobId), ledger);
  return ledger;
}

// Read `[from, to)` — `to` omitted means EOF — and return only WHOLE lines (up to the last `\n` in the
// slice), plus the byte offset just past that newline — a partially-written line stays for the next scan.
// `from` past the end is empty.
//
// Positional reads, never `readFile`: a verify run's gate log reaches ~9 MB, and the
// tick scans it every ~30 s for the run's whole life, so the ledger's offset has to save I/O as well as
// parsing. Bounded chunks keep one huge append from ballooning the heap; a missing/unreadable file answers
// `null`, and the scan treats that as "nothing to read" (the same no-op `scanOnce`'s stat guard gives).
//
// The SECTION source passes `to` = the byte just past its verdict row, so one section is read WITHOUT
// touching the rest of the log (the run's log is the whole gate's, and a section can be 144k lines).
const READ_CHUNK_BYTES = 1 << 20;

async function readCompleteChunk(file, from, to) {
  const bounded = Number.isFinite(to);
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (error) {
    /* expected: the log is gone (the gate removed its worktree) or unreadable — the caller skips */
    return null;
  }
  try {
    const { size } = await handle.stat();
    if (!bounded && from >= size) return { text: '', offset: size };
    const end = bounded ? Math.min(to, size) : size;
    if (from >= end) return { text: '', offset: from };
    const chunks = [];
    let position = from;
    while (position < end) {
      const length = Math.min(READ_CHUNK_BYTES, end - position);
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, position);
      if (bytesRead <= 0) break;
      chunks.push(buf.subarray(0, bytesRead));
      position += bytesRead;
    }
    const slice = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const lastNl = slice.lastIndexOf(0x0a);
    if (lastNl < 0) return { text: '', offset: from };
    return { text: slice.subarray(0, lastNl + 1).toString('utf8'), offset: from + lastNl + 1 };
  } finally {
    await handle.close();
  }
}

// The units ONE phase's text names — mirroring `never-block-settle.js#buildSettleInputs` EXACTLY: the
// identity read first, then `unitsFromFailure` over the same text. Deliberately NOT
// `attributePhaseIdentities` (the fence's reader): the end settle does not call it on the FAIL path, so
// calling it here would add test units the settle never has and break key identity. Kept to `kind === 'test'`
// and with the run's own excused files dropped (a second, cheap guard on top of `unitsFromFailure`'s).
//
// `repoRoot` is the VERIFIED checkout the run gated (`ctx.cwd`), NOT the landing root `root` (stream-red's
// own store): a unit's `file` is a path INSIDE the verified repo, so its project prefix must come from that
// tree (landing-verifier defect). A unit minted here is written verbatim as a fix request's `units[].file`,
// so getting the spelling wrong sends a row under one project prefix to a ledger keyed by another.
function unitsForText(text, repoRoot) {
  const identities = failureIdentity.identitiesFromLog(text, { root: repoRoot }).identities;
  const built = failureAttribution.unitsFromFailure(identities, text, { root: repoRoot });
  const excused = new Set(failureIdentity.quarantinedFilesFromLog(text));
  return built.units.filter((unit) => unit.kind === 'test' && !excused.has(unit.file));
}

// The text the identity/unit readers see for ONE finished phase. The `>>> <phase>` header is REQUIRED for
// the unit key to match the end settle's (see the module comment); the `failing:` line carries the reason
// and instant; then the phase's own log bytes.
function phaseText(phase, rc, failingAtIso, phaseLog) {
  return `[test-gate] >>> ${phase}\n[test-gate] failing: phase=${phase} rc=${rc} at=${failingAtIso}\n${phaseLog}`;
}

// Lines → phase facts. A line the regexes do not match is ignored (the log also carries progress,
// metrics, etc.). Last writer wins, so a re-printed phase takes its newest mark.
function phasesFromText(text) {
  const finished = new Map();
  const failing = new Map();
  // The phases a progress line's EVENT already says the runner FAILED (its terminal
  // `[<label>] FAILED (N file(s)):` block is in the phase's own log). Last writer wins, like the others.
  const failedEvent = new Map();
  for (const line of String(text || '').split('\n')) {
    const progress = PROGRESS_FINISHED.exec(line);
    if (progress) finished.set(progress[1], { rc: Number(progress[2]), log: progress[3] });
    const failed = PROGRESS_FAILED.exec(line);
    if (failed) failedEvent.set(failed[1], { log: failed[2] });
    const fail = FAILING_PHASE.exec(line);
    if (fail) failing.set(fail[1], { rc: Number(fail[2]), at: fail[3] });
  }
  return { finished, failing, failedEvent };
}

// The SECTION source's walk over one chunk. Each line's ABSOLUTE byte offset is tracked (the chunk began at
// `from`), so an open section is identified by its `>>>` line's offset — the only thing carried across
// scans. Pure: it reads no file; the caller reads the section's bytes once the verdict row is known.
//
//   * `>>> <phase>` opens a section. One already open is REPLACED: its header never got a verdict row we
//     recognise (an aborted phase, or a log that lost the row), so it mints nothing.
//   * `FAIL  <phase> (exit <n>` closes it — minting, unless `n` is 0 or 3 (see RC_DEGRADED).
//   * `PASS  <phase> (` closes it with nothing minted.
//   * A verdict row for a phase that is NOT the open one is a SUMMARY row (the run log repeats every
//     verdict at the end, without a `>>>`) and is ignored: a section is closed only by its own phase's row.
//   * `failing: phase=<p> rc=<n> at=<t>` records the phase's own instant, so the section's `failingAt` is
//     the gate's instant rather than the scan time even when the two arrive in different scans.
function walkSections({ text, from, openSection, failingAt }) {
  const closed = [];
  let open = openSection || null;
  const at = failingAt || {};
  let cursor = from;
  for (const line of String(text || '').split('\n')) {
    const lineStart = cursor;
    cursor += Buffer.byteLength(line, 'utf8') + 1; // the reader returns whole lines, so each ends in `\n`
    const lineEnd = cursor; // just past this line's newline
    if (!line) continue;
    const failing = FAILING_PHASE.exec(line);
    if (failing) at[failing[1]] = failing[3];
    const header = SECTION_OPEN.exec(line);
    if (header) {
      open = { phase: header[1], startOffset: lineStart };
      continue;
    }
    if (!open) continue;
    const fail = SECTION_FAIL.exec(line);
    const pass = fail ? null : SECTION_PASS.exec(line);
    if (!fail && !pass) continue;
    if ((fail || pass)[1] !== open.phase) continue; // a summary row for another phase
    if (fail) {
      // [startOffset, just past the verdict row's newline) — the section EXACTLY as the run log holds it.
      closed.push({ phase: open.phase, rc: Number(fail[2]), startOffset: open.startOffset, endOffset: lineEnd });
    }
    open = null;
  }
  return { closed, open, failingAt: at };
}

// Mint ONE unit: write the provisional request (idempotent — an existing open request is reused) and record
// its ledger row. A unit already in the ledger is skipped (never re-written).
function mintUnit({ root, run, ledger, unit, phase, failingAt, nowMs }) {
  const key = fixRequest.unitKey(unit);
  if (ledger.units.some((row) => row && row.unitKey === key)) return null;
  const written = fixRequest.writeFixRequest(root, {
    kind: REQUEST_KIND,
    units: [unit],
    verifierTip: run.tip === undefined ? null : run.tip,
    evidence: { provisional: true, verifyJobId: run.jobId, phase, failingAt },
    reason: PROVISIONAL_REASON,
  });
  const mintedAt = new Date(nowMs).toISOString();
  const row = {
    unitKey: key,
    requestId: written.id,
    created: Boolean(written.created),
    phase,
    failingAt,
    mintedAt,
    confirmed: false,
    closed: false,
  };
  if (written.created) {
    // RMW through the state helpers (fix-request.js is not ours to widen): tag the fresh record so
    // `finishRun` and a reader can tell a PROVISIONAL request from a settled one.
    const file = fixRequest.fixRequestFile(root, written.id);
    const record = state.readJsonSafe(file);
    if (record && typeof record === 'object') {
      record.provisional = { verifyJobId: run.jobId, phase, failingAt, mintedAt };
      state.writeJsonAtomic(file, record);
    }
  }
  ledger.units.push(row);
  const lag = Math.round((nowMs - Date.parse(failingAt)) / 1000);
  process.stderr.write(
    `[stream-red] ${run.jobId} phase=${phase} unit=${unit.file} request=${written.id} created=${row.created} lag=${Number.isFinite(lag) ? lag : -1}s\n`,
  );
  return row;
}

// Mint every NEW red the chunk names, from BOTH sources. A phase log that cannot be read is skipped
// silently (the run's own stream is the record; a missing per-phase file is not a landing failure).
async function mintChunk({ root, repoRoot, run, ledger, text, from, nowMs }) {
  // SOURCE 1 (earlier for a parallel-group phase): the progress line names the phase's own log.
  const { finished, failing, failedEvent } = phasesFromText(text);
  const minted = [];
  // Read a phase's own log ONCE per chunk and mint every unit it names (the phase log is read by both
  // progress sources; `readLogs` keeps a phase named by both from being read twice in the same chunk).
  const readLogs = new Set();
  const mintFromPhaseLog = async (phase, rc, failingAt, logPath) => {
    if (readLogs.has(logPath)) return;
    readLogs.add(logPath);
    let phaseLog;
    try {
      phaseLog = await fs.promises.readFile(logPath, 'utf8');
    } catch (error) {
      /* expected: the per-phase log is gone (the gate removed its worktree) or the path is unreadable;
         the run stream is still the record, so the phase is skipped rather than failing the scan */
      return;
    }
    for (const unit of unitsForText(phaseText(phase, rc, failingAt, phaseLog), repoRoot)) {
      const row = mintUnit({ root, run, ledger, unit, phase, failingAt, nowMs });
      if (row) minted.push(row);
    }
  };

  // SOURCE 1 (earlier for a parallel-group phase): the progress line names the phase's own log.
  for (const [phase, info] of finished) {
    if (info.rc === 0 || info.rc === RC_DEGRADED) continue;
    const fail = failing.get(phase);
    const failingAt = (fail && fail.at) || new Date(nowMs).toISOString();
    await mintFromPhaseLog(phase, info.rc, failingAt, info.log);
  }

  // SOURCE 1b: the progress line whose EVENT already carries the runner's terminal
  // `[run-hermetic] FAILED (N file(s)):` block. No rc is known (the phase's rc file may never appear
  // before the run ends), so `phaseText` is built with rc 1 — enough for the identity/unit readers, which
  // never read the rc. Skipped once this run has read that phase's log (`ledger.progressFailedSeen`), so
  // the repeated observer heartbeats cost nothing; a phase the finished source already named is skipped
  // too (its log is the same file).
  if (!ledger.progressFailedSeen || typeof ledger.progressFailedSeen !== 'object') ledger.progressFailedSeen = {};
  for (const [phase, info] of failedEvent) {
    if (finished.has(phase)) continue;
    if (ledger.progressFailedSeen[phase]) continue;
    let readable = true;
    try {
      await fs.promises.access(info.log, fs.constants.R_OK);
    } catch (error) {
      /* expected: the per-phase log is not readable (yet) — retry on a later tick rather than marking it
         seen, so a phase log that appears later is still streamed */
      readable = false;
    }
    if (!readable) continue;
    ledger.progressFailedSeen[phase] = true;
    const fail = failing.get(phase);
    const failingAt = (fail && fail.at) || new Date(nowMs).toISOString();
    await mintFromPhaseLog(phase, 1, failingAt, info.log);
  }

  // SOURCE 2: the phase's own section in the run log, which covers the sequential phases the progress line
  // never names. The walk carries the open section and the `failing:` instants on the LEDGER, so a section
  // that opened in an earlier scan is still found; the section's bytes are read back by range only now.
  const walk = walkSections({ text, from, openSection: ledger.openSection, failingAt: ledger.failingAt });
  ledger.openSection = walk.open;
  ledger.failingAt = walk.failingAt;
  for (const section of walk.closed) {
    if (section.rc === 0 || section.rc === RC_DEGRADED) continue;
    const chunk = await readCompleteChunk(run.logFile, section.startOffset, section.endOffset);
    if (!chunk || !chunk.text) continue; // the log was truncated away, or the range is empty
    const failingAt = ledger.failingAt[section.phase] || new Date(nowMs).toISOString();
    for (const unit of unitsForText(chunk.text, repoRoot)) {
      const row = mintUnit({ root, run, ledger, unit, phase: section.phase, failingAt, nowMs });
      if (row) minted.push(row);
    }
  }
  return minted;
}

/**
 * One scan of a run's gate log: read the new bytes since the ledger offset, mint a provisional request per
 * new red unit, persist the offset. A missing log is a no-op and writes NO ledger (nothing has been seen
 * yet). NEVER throws — a scan failure is REPORTed and returns `{ minted: [] }`, so the verifier tick that
 * called it is never disturbed.
 *
 * @param {{root: string, repoRoot?: string, run: {jobId: string, tip?: string, logFile: string,
 *          startOffset?: number}, nowMs?: number}} args `root` is the landing root (the ledger store);
 *   `repoRoot` is the VERIFIED checkout the run gated (`ctx.cwd`) so a minted unit's `file` is spelled
 *   against the verified repo (landing-verifier defect) — omit it only where the two trees coincide
 * @returns {Promise<{minted: object[]}>} the ledger rows added by THIS scan
 */
async function scanOnce({ root, repoRoot, run, nowMs }) {
  if (!enabled()) return { minted: [] };
  if (!run || !run.jobId || !run.logFile) return { minted: [] };
  try {
    try {
      await fs.promises.stat(run.logFile);
    } catch (error) {
      /* expected: the gate has not created its log yet (or it was removed) — nothing to scan */
      return { minted: [] };
    }
    const ledger = readLedger(root, run.jobId);
    const offset = Number.isFinite(ledger.offset) ? ledger.offset : 0;
    const startOffset = Number.isFinite(run.startOffset) ? run.startOffset : 0;
    const from = Math.max(offset, startOffset);
    const chunk = await readCompleteChunk(run.logFile, from);
    if (!chunk) return { minted: [] }; // the log vanished between the stat above and the open
    const { text, offset: nextOffset } = chunk;
    ledger.offset = nextOffset;
    if (run.tip !== undefined && run.tip !== null) ledger.tip = run.tip;
    if (!text) {
      // Persist the advanced offset so a long quiet run does not re-read the same bytes every tick.
      writeLedger(root, ledger);
      return { minted: [] };
    }
    const minted = await mintChunk({ root, repoRoot, run, ledger, text, from, nowMs: nowMs || Date.now() });
    writeLedger(root, ledger);
    return { minted };
  } catch (error) {
    /* REPORT: the tick that called this must never see a throw; the next tick re-reads from the last
       persisted offset, so a transient failure costs at most one scan */
    try {
      process.stderr.write(`[stream-red] scan failed for ${run && run.jobId}: ${(error && error.message) || error}\n`);
    } catch (reportError) {
      /* expected: stderr itself is gone; nothing further to do */
      void reportError;
    }
    return { minted: [] };
  }
}

// Single-flight per (root, run id): a scan already in flight is returned rather than started again, so a
// fast tick cadence cannot pile up overlapping reads. Callers do NOT await this.
const inFlight = new Map();

function tick(run, { root, repoRoot, nowMs } = {}) {
  if (!enabled() || !run || !run.jobId || !root) return Promise.resolve({ minted: [] });
  const key = `${root}\u0000${run.jobId}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  let promise;
  promise = scanOnce({ root, repoRoot, run, nowMs })
    .catch(() => ({ minted: [] }))
    .finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
  inFlight.set(key, promise);
  return promise;
}

/**
 * Split the end settle's units by what a provisional request already covers: `covered` = units whose unit
 * key has an OPEN ledger row (with the request id that row minted), `rest` = the units nothing covers. With
 * no ledger (or the switch off) every unit is `rest`, so the caller behaves exactly as today.
 */
function partition({ root, verifyJobId, units }) {
  const list = Array.isArray(units) ? units : [];
  if (!enabled()) return { covered: [], rest: list };
  const ledger = readLedger(root, verifyJobId);
  const byKey = new Map();
  for (const row of ledger.units) {
    if (!row || row.closed) continue;
    if (!byKey.has(row.unitKey)) byKey.set(row.unitKey, row.requestId);
  }
  const covered = [];
  const rest = [];
  for (const unit of list) {
    const requestId = byKey.get(fixRequest.unitKey(unit));
    if (requestId) covered.push({ unit, requestId });
    else rest.push(unit);
  }
  return { covered, rest };
}

/**
 * The id the settle's quarantine arm should use. Nothing covered → EXACTLY today's
 * `fixRequest.requestId('quarantine_fix', units, { verifierTip })` (byte-for-byte). Some units covered →
 * the request for the UNcovered remainder (`rest`), or — when nothing is left uncovered — the sorted-first
 * covered request id (the streaming already wrote the very request the settle would have written).
 */
function quarantineRequestId({ root, verifyJobId, units, verifierTip }) {
  const list = Array.isArray(units) ? units : [];
  const direct = () => fixRequest.requestId(REQUEST_KIND, list, { verifierTip: verifierTip === undefined ? null : verifierTip });
  if (!enabled()) return direct();
  const { covered, rest } = partition({ root, verifyJobId, units: list });
  if (!covered.length) return direct();
  if (rest.length) return fixRequest.requestId(REQUEST_KIND, rest, { verifierTip: verifierTip === undefined ? null : verifierTip });
  return covered.map((entry) => entry.requestId).sort()[0];
}

/**
 * Promote a streamed request to the settled one: fill the fields the provisional write did not know
 * (`quarantineJobId` only when the record has none, `members`, `evidence`) and mark it confirmed — on the
 * record (`provisional.confirmed`) and on its ledger row. Idempotent: a second call changes nothing.
 */
function promote({ root, verifyJobId, requestId, quarantineJobId = null, members = [], evidence = null }) {
  if (!enabled()) return { ok: false, skipped: 'disabled' };
  const file = fixRequest.fixRequestFile(root, requestId);
  const record = state.readJsonSafe(file);
  if (!record || typeof record !== 'object') return { ok: false, skipped: 'not_found' };
  if (record.quarantineJobId === undefined || record.quarantineJobId === null) {
    record.quarantineJobId = quarantineJobId;
  }
  // Only a request THIS stream minted (it carries `provisional`) takes the settle's members/evidence; a
  // request that existed before this verify keeps its own (today's settle never rewrote one either).
  if (record.provisional) {
    if (Array.isArray(members)) record.members = members;
    if (evidence !== undefined) record.evidence = evidence;
  }
  record.provisional = { ...(record.provisional || {}), confirmed: true };
  state.writeJsonAtomic(file, record);
  const ledger = readLedger(root, verifyJobId);
  let touched = false;
  for (const row of ledger.units) {
    if (row && row.requestId === requestId && row.confirmed !== true) {
      row.confirmed = true;
      touched = true;
    }
  }
  if (touched) writeLedger(root, ledger);
  return { ok: true };
}

/**
 * End of a verify run: close every provisional request this run CREATED and no settle ever confirmed
 * (`created:true, confirmed:false, closed:false`) with reason `provisional_unconfirmed` — the run ended
 * without observing that unit red, so the early request was a guess the evidence no longer supports. A row
 * with `created:false` (the request existed before this verify) is NEVER closed here. Idempotent.
 */
async function finishRun({ root, verifyJobId }) {
  if (!enabled()) return { closed: [] };
  try {
    const ledger = readLedger(root, verifyJobId);
    const closedIds = [];
    let dirty = false;
    for (const row of ledger.units) {
      if (!row || row.closed || row.confirmed || row.created !== true) continue;
      try {
        await fixRequest.closeFixRequest(root, row.requestId, { reason: 'provisional_unconfirmed' });
      } catch (error) {
        /* REPORT: a close that throws is left for the next run's idempotent pass; the row is NOT marked
           closed, so nothing is lost */
        process.stderr.write(`[stream-red] close failed for ${row.requestId}: ${(error && error.message) || error}\n`);
        continue;
      }
      row.closed = true;
      dirty = true;
      closedIds.push(row.requestId);
    }
    if (dirty) writeLedger(root, ledger);
    return { closed: closedIds };
  } catch (error) {
    /* REPORT: `finishRun` runs in the verifier's tail; a failure to read or write the ledger must not
       disturb the run's own settlement */
    process.stderr.write(`[stream-red] finishRun failed for ${verifyJobId}: ${(error && error.message) || error}\n`);
    return { closed: [] };
  }
}

// Every ledger on disk, newest name order (the directory listing the orphan sweep compares against the
// verdict stream). A missing directory is an empty list — the same "no ledgers yet" answer `readLedger`
// gives for one missing file. A torn ledger is normalised by `readLedger` (a tip-less ledger sweeps
// nothing), so one unreadable file never hides the ledgers beside it.
async function listLedgers(root) {
  let names;
  try {
    names = await fs.promises.readdir(ledgerDir(root));
  } catch (error) {
    /* expected: no stream-reds directory yet (nothing was ever streamed in this repository) */
    void error;
    return [];
  }
  const ledgers = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const verifyJobId = name.slice(0, -'.json'.length);
    ledgers.push({ verifyJobId, ledger: readLedger(root, verifyJobId) });
  }
  return ledgers;
}

/**
 * ONE settle pass, ONE ledger read per revision (cost control).
 *
 * The first PASS after a landing can close ~90 requests, and every close asks the SAME question —
 * "is any of this request's units quarantined at the proving tip?" — with the SAME revision; the
 * at-revision reader (`fix-landed.js#quarantineReaderAt`) re-reads every project's `tests/quarantine.json`
 * out of git on each call, so 90 closes would mean 90 identical tree reads.
 *
 * The memo is per CALL: `settleRequests` builds one and discards it with the pass, so nothing is cached
 * across runs (a revision's ledgers change as the queue lands) and nothing is global. The PROMISE is
 * cached, not the value, so two closes that race still share one read.
 *
 * A read that FAILS is not memoised — the key is dropped so the next request in this pass retries — and
 * the rejection is handled on the spot, so a cached rejection can never surface as an unhandled rejection.
 *
 * @param {Function|null} reader `readActiveAt(revision)` — the production reader, or a test's
 * @returns {Function|null} a reader with the same contract, or `null` when there is nothing to wrap
 */
function memoizeReaderByRevision(reader) {
  if (typeof reader !== 'function') return null;
  const cache = new Map();
  return (revision) => {
    const key = revision === undefined || revision === null ? '' : String(revision);
    if (!cache.has(key)) {
      const pending = Promise.resolve().then(() => reader(key));
      pending.catch(() => cache.delete(key));
      cache.set(key, pending);
    }
    return cache.get(key);
  };
}

/**
 * The verifier's tail, after `auditCoverage`/`finishRun`: a settled run closes what it PROVED.
 *
 * A PASS run closes every open `quarantine_fix` request whose unit file it EXECUTED and whose own
 * verifier tip is contained in its PASS tip, through `fix-request.js#closeFixRequest` with
 * `reason:'already_green'` (the manual claim's own rule, so `closed.provenBy` is the containment proof).
 * An orphan ledger whose run produced no verdict at all and whose tip is an ancestor of this run's
 * tip has its `created:true, confirmed:false` rows closed `superseded` (a non-claim close).
 *
 * The executed set comes from THIS run's log window `[startOffset, EOF)` — the same bytes `auditCoverage`
 * reads — because no structured per-run file list exists (see `settled-green-close.js`'s header). The
 * decisions live in `settled-green-close.js`; this function owns only the log read and the production
 * seams (the fix-request store, the metrics stream, the ledgers, and the git containment/quarantine reads),
 * and never throws: the run's settlement never depends on this pass.
 *
 * @param {{root: string, repoRoot?: string|null, verifyJobId?: string|null, verdict?: string|null,
 *          tip?: string|null, logFile?: string|null, startOffset?: number}} args
 * @returns {Promise<{closed: string[], orphans: string[], skipped: string[]}>}
 */
async function settleRequests({ root, repoRoot = null, verifyJobId = null, verdict = null, tip = null, logFile = null, startOffset = 0 } = {}) {
  const result = { closed: [], orphans: [], skipped: [] };
  if (!root) return result;
  try {
    const chunk = logFile ? await readCompleteChunk(logFile, Number.isFinite(startOffset) ? startOffset : 0) : null;
    const executedFiles = settledGreenClose.parseExecutedFiles(chunk ? chunk.text : '', { repoRoot: repoRoot || '' });
    // ONE reader for the whole pass: the first PASS after a landing may close ~90 requests, and they all
    // ask the same question of the same tip, so the ledger read is memoised per revision for this pass only.
    const readerAt = repoRoot ? fixLanded.quarantineReaderAt(root, repoRoot, runGitFor(repoRoot)) : null;
    const deps = {
      repoRoot,
      readFixRequests: fixRequest.readFixRequests,
      readMetrics: stats.readMetrics,
      listLedgers,
      writeLedger,
      closeFixRequest: fixRequest.closeFixRequest,
      isAncestor: repoRoot ? (a, b) => git.isAncestor(repoRoot, a, b) : null,
      readActiveAt: memoizeReaderByRevision(readerAt),
    };
    return await settledGreenClose.settleRequests(
      { root, tip, verdict, verifyJobId, executedFiles, nowMs: Date.now() },
      deps,
    );
  } catch (error) {
    /* REPORT: this runs in the verifier's tail next to `auditCoverage`/`finishRun` — a failure to read the
       log, the store or a ledger must never disturb the run's own settlement (the next run retries) */
    process.stderr.write(`[stream-red] settleRequests failed for ${verifyJobId}: ${(error && error.message) || error}\n`);
    return result;
  }
}

// --- The coverage audit ---------------------------------------------------------------------------
//
// The failure mode one layer up: streaming missed the red, and NOTHING would have noticed
// if the end settle had missed it too. `auditCoverage` is the backstop — after a run settles, EVERY file
// the run's own log named red must end in one of three things: an open fix-request that names it, a
// quarantine the run itself wrote, or a fence hold identity. A file that ends in NONE of them is printed
// LOUDLY and given a backstop `quarantine_fix` request, so a red can never silently fall through both the
// stream and the settle.

// `a` and `b` are two spellings of ONE repository path (`normalizeTestPath`'s prefix rule, read the other
// way): equal, or one a `/`-suffixed tail of the other. Pure.
function sameFile(a, b) {
  const x = String(a || '').replace(/\\/g, '/');
  const y = String(b || '').replace(/\\/g, '/');
  if (!x || !y) return false;
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

// The `test`-file spellings an OPEN fix-request names — a request's `units[].file`, PLUS the `test`
// identity key each unit carries (`unitKey` keeps the two apart; `sameFile` unifies them). Pure.
function requestFiles(record) {
  const files = [];
  for (const unit of (record && Array.isArray(record.units) ? record.units : [])) {
    if (!unit) continue;
    if (unit.file) files.push(unit.file);
    const parsed = failureIdentity.parseIdentityKey(unit.identityKey);
    if (parsed && parsed.kind === 'test' && parsed.key) files.push(parsed.key);
  }
  return files;
}

// The `test`-file spellings in a list of identity KEYS (the fence's `holdIdentities`). Pure.
function filesFromHoldKeys(keys) {
  const files = [];
  for (const key of (Array.isArray(keys) ? keys : [])) {
    const parsed = failureIdentity.parseIdentityKey(key);
    if (parsed && parsed.kind === 'test' && parsed.key) files.push(parsed.key);
  }
  return files;
}

/**
 * The coverage backstop, called from `merge-first.js`'s final `.then` on PASS/FAIL, right
 * before `finishRun`. Every file the run's own log named red (from `startOffset`, so an earlier run's
 * bytes on the same per-tip log are not this run's) must end in an open fix-request, a quarantine, or a
 * hold identity; anything else is printed to stderr and given a backstop `quarantine_fix` request whose
 * ledger row is `confirmed:true` (so `finishRun` never closes it back down). Idempotent — a second audit
 * finds the ledger row and writes nothing. NEVER throws; the switch off is a total no-op.
 *
 * @param {{root: string, repoRoot?: string|null, verifyJobId: string, tip?: string|null, logFile?: string|null,
 *          startOffset?: number, holdIdentities?: string[]|null, flaky?: string[]|null, nowMs?: number}} args
 *        `startOffset` is the run's own byte offset in `logFile` (`run.startOffset`); `repoRoot` is the
 *        VERIFIED checkout the run gated (`ctx.cwd`), so a file named here is spelled in that tree's layout
 *        (landing-verifier defect) — omit it only where the two trees coincide; `holdIdentities`
 *        defaults to the fence state's own list, read through `fence-status.js#readFenceState`; `flaky`
 *        names the identity keys the run's own TIP RERUN proved passed alone (`result.flaky`, an
 *        `advance_flaky` run) — a file the run disproved is NOT a red, so it is never reported uncovered.
 * @returns {Promise<{failing: Array<{file: string, phase: string}>,
 *                    uncovered: Array<{file: string, phase: string}>}>}
 */
async function auditCoverage({ root, repoRoot = null, verifyJobId, tip = null, logFile = null, startOffset = 0, holdIdentities = null, flaky = null, nowMs } = {}) {
  if (!enabled()) return { failing: [], uncovered: [] };
  if (!root || !verifyJobId || !logFile) return { failing: [], uncovered: [] };
  const clock = Number.isFinite(nowMs) ? nowMs : Date.now();
  try {
    const chunk = await readCompleteChunk(logFile, Number.isFinite(startOffset) ? startOffset : 0);
    if (!chunk) return { failing: [], uncovered: [] };
    const runText = chunk.text;
    // Failing files, attributed to the phase section that named them — the SAME reader `unitsForFailure`
    // uses (the FAILED blocks and single `FAIL <file>` rows under a gate phase header).
    const failing = new Map(); // file -> phase
    for (const identity of failureIdentity.identitiesFromLog(runText, { root: repoRoot }).identities) {
      if (identity && identity.kind === 'test' && identity.key && !failing.has(identity.key)) {
        failing.set(identity.key, identity.phase || '');
      }
    }
    // …plus the files each progress-FAILED phase's OWN log names (the A source): a phase whose section was
    // never dumped into the run log is still covered by its own log, read exactly as the scan reads it.
    const { failedEvent } = phasesFromText(runText);
    for (const [phase, info] of failedEvent) {
      let phaseLog;
      try {
        phaseLog = await fs.promises.readFile(info.log, 'utf8');
      } catch (error) {
        /* expected: the per-phase log is gone (the gate removed its worktree); the run log's own sections
           are still the record, so this phase contributes nothing rather than failing the audit */
        continue;
      }
      for (const unit of unitsForText(phaseText(phase, 1, new Date(clock).toISOString(), phaseLog), repoRoot)) {
        if (unit && unit.file && !failing.has(unit.file)) failing.set(unit.file, phase);
      }
    }
    // Coverage, from four independent sources: open requests, this run's quarantine excuses, hold keys,
    // and the flake the run's own tip rerun disproved.
    const coveredFiles = [];
    for (const record of await fixRequest.readFixRequests(root)) {
      if (!record || record.closed) continue;
      coveredFiles.push(...requestFiles(record));
    }
    const quarantined = failureIdentity.quarantinedFilesFromLog(runText);
    const holds = holdIdentities === null || holdIdentities === undefined
      ? ((fenceStatus.readFenceState(root) || {}).holdIdentities || [])
      : holdIdentities;
    const holdFiles = filesFromHoldKeys(holds);
    // A FLAKE the run's own tip rerun proved (`advance_flaky`) is not a red: the file passed alone on the
    // tip, so the run already answered it. Its identity keys name the file exactly as a hold key does.
    const flakyFiles = filesFromHoldKeys(flaky);
    const covered = (file) => coveredFiles.some((candidate) => sameFile(candidate, file))
      || quarantined.some((candidate) => sameFile(candidate, file))
      || holdFiles.some((candidate) => sameFile(candidate, file))
      || flakyFiles.some((candidate) => sameFile(candidate, file));

    const uncovered = [];
    for (const [file, phase] of failing) {
      if (!covered(file)) uncovered.push({ file, phase });
    }
    // Backstop: one `quarantine_fix` per uncovered file, idempotent through the ledger (a second audit
    // finds its row and writes nothing). The row is `confirmed:true` so `finishRun` never closes it.
    const ledger = readLedger(root, verifyJobId);
    let dirty = false;
    for (const entry of uncovered) {
      const unit = {
        kind: 'test',
        identityKey: failureIdentity.identityKey({ kind: 'test', phase: entry.phase || '', key: entry.file }),
        phase: entry.phase || '',
        file: entry.file,
        cases: [],
        paths: [entry.file],
      };
      const key = fixRequest.unitKey(unit);
      if (ledger.units.some((row) => row && row.unitKey === key)) continue; // idempotent
      process.stderr.write(
        `[stream-red] UNCOVERED red: verify=${verifyJobId} phase=${entry.phase} file=${entry.file} — no fix-request, quarantine or hold identity\n`,
      );
      const request = fixRequest.writeFixRequest(root, {
        kind: REQUEST_KIND,
        units: [unit],
        verifierTip: tip === undefined ? null : tip,
        evidence: { coverageBackstop: true, verifyJobId, phase: entry.phase },
        reason: 'coverage_backstop',
      });
      ledger.units.push({
        unitKey: key,
        requestId: request.id,
        created: Boolean(request.created),
        phase: entry.phase,
        mintedAt: new Date(clock).toISOString(),
        confirmed: true,
        closed: false,
        backstop: true,
      });
      dirty = true;
    }
    if (dirty) writeLedger(root, ledger);
    return {
      failing: [...failing].map(([file, phase]) => ({ file, phase })),
      uncovered,
    };
  } catch (error) {
    /* REPORT: the audit runs in the run's tail; a read that fails must never disturb the settlement */
    try {
      process.stderr.write(`[stream-red] auditCoverage failed for ${verifyJobId}: ${(error && error.message) || error}\n`);
    } catch (reportError) {
      /* expected: stderr itself is gone; nothing further to do */
      void reportError;
    }
    return { failing: [], uncovered: [] };
  }
}

module.exports = {
  enabled,
  ledgerDir,
  ledgerFile,
  scanOnce,
  tick,
  partition,
  quarantineRequestId,
  promote,
  finishRun,
  settleRequests,
  listLedgers,
  // Exported for the tests: the per-pass, per-revision reader memo `settleRequests` wraps its at-revision
  // ledger reader in, so a case can assert ONE read per revision across several closes in one pass.
  memoizeReaderByRevision,
  // Exported for the tests: the ledger's own writer, so a case can seed the exact on-disk shape
  // `readLedger` normalises (a hand-rolled `fs.writeFileSync` would drift from it).
  writeLedger,
  auditCoverage,
  // Exported for the tests: the single-flight map, so a test can assert it drains.
  inFlight,
  // Exported for the tests: ONE phase's unit computation (the `unit=` the runner logs), so a test can
  // pin the verified-root spelling without standing up a landing root, a ledger and the enable switch.
  unitsForText,
};

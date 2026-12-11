#!/usr/bin/env node
'use strict';

//   node tools/bounded.js --deadline-ms N [--grace-ms G] [--label TEXT] -- cmd [args…]
//
// Runs ONE command in its own process group under a deadline the caller chose, so an
// agent's `run_in_background` shell can never outlive the lifetime it declared. It is a
// thin CLI over tools/test-process-launcher.js's spawnDetachedWithSignalForwarding -- there
// is no second spawn/kill ladder here and no `node:child_process` require: the primitive
// already spawns detached, SIGTERMs the group at N, SIGKILLs it G later, and forwards
// SIGINT/SIGTERM/SIGHUP through the same escalation.
//
// G is capped at BOUNDED_MAX_GRACE_MS because bounded.js itself stays where the harness
// put it: Claude Code's TaskStop on a background Bash task SIGTERMs that task shell's
// process group (twice) and then SIGKILLs it. TaskStop's TERM→KILL gap is ≈1.5 s, so our
// escalation must finish well inside it, and the wrapper must be the one that carries the
// it, and the wrapper must be the one that carries the signal on to the child's group (a
// detached child receives nothing from TaskStop).

const fs = require('node:fs');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { spawnDetachedWithSignalForwarding } = require('./test-process-launcher');
const { installParentDeathWatchdog } = require('./lib-test-parent-watchdog');
// A background shell declares its work. The ONE registry client is
// packages/ctm/lib/restart-inhibitors.js; this wrapper just acquires through it and releases on
// every exit path -- there is no second registry client here.
const inhibitors = require('../packages/ctm/lib/restart-inhibitors');

const BOUNDED_MAX_MS = 86_400_000; // 24 h
const BOUNDED_MAX_GRACE_MS = 1000; // TaskStop's own TERM→KILL gap is ≈1.5 s
const DEFAULT_GRACE_MS = 1000;
const DEFAULT_LABEL_MAX_CHARS = 80;
// A bounded shell holds a `restart` inhibitor for its deadline plus this margin, so the hold
// outlives the command's own bounded run and never expires a hair early under scheduling slack. It is
// capped at the registry's 24 h maximum (`MAX_HOLD_MS`), so a 24 h deadline still yields a legal hold.
const INHIBIT_MARGIN_MS = 60_000;
const INHIBIT_SCOPE = 'restart';
// The opt-out, and the scope a bounded shell declares; both are read through the same `--` grammar.
const BOOLEAN_FLAGS = new Set(['--no-inhibit']);
// The launcher's own default forwarded-signal set (tools/test-process-launcher.js's `signals`).
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const FORWARDED_REASON = 'signal';
const USAGE = 'usage: node tools/bounded.js --deadline-ms N [--grace-ms G] [--label TEXT] [--no-inhibit] -- cmd [args…]';
const FLAGS = new Set(['--deadline-ms', '--grace-ms', '--label', '--no-inhibit']);
// Group drain: the launcher resolves on the GROUP LEADER's close, so a leader that
// dies on the SIGTERM can leave TERM-ignoring members behind in its group -- and this wrapper is
// what exits with 124/137, so it may not do that while the group it created still runs.
// `DRAIN_CONFIRM_MS` is the post-SIGKILL confirmation window, kept small so the whole drain
// finishes inside TaskStop's ~1.5 s TERM->KILL gap.
const DRAIN_POLL_MS = 25;
const DRAIN_CONFIRM_MS = 300;
// A hang guard, not a deadline: the loop conditions already bound a live clock.
const DRAIN_MAX_POLLS = 200;

// A duration flag value must be a plain positive integer literal: it rejects `1.5`,
// `abc`, `-1`, `` and `1e3` before any arithmetic can silently coerce them.
function parseDuration(name, raw, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return { error: `${name} must be a positive integer` };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) return { error: `${name} must be a safe integer in 1..${max}` };
  return { value };
}

// A hang guard, not a tuning knob: every pass that does not break strictly shrinks the kept
// prefix, so this settles after a handful of passes.
const LABEL_FIT_MAX_PASSES = 8;

// Pure: the marker a truncated derived label ends with. `N` is the count of characters the label
// does NOT show (`fullLength - keep`) -- never the raw overage, which would understate the drop by
// the marker's own length and so mislead a reader trying to reconstruct the command.
function truncationMarker(fullLength, keep) {
  return `…(+${fullLength - keep} more of ${fullLength} chars)`;
}

// Pure: the label the emitted start/end lines carry. An explicit `--label` is the caller's
// own text and is returned verbatim, however long, never marked. A DERIVED label (the joined
// command) is whitespace-collapsed to a single line and, when it would exceed
// DEFAULT_LABEL_MAX_CHARS, is cut short with a `…(+N more of M chars)` marker naming exactly what
// was dropped -- a bare slice reads like the whole command, and a worker has already built a brief
// from such a line and diagnosed the wrong script. The marker's own length is charged against the
// budget, so the returned label is never longer than DEFAULT_LABEL_MAX_CHARS.
//
// The marker's digit count depends on how much is dropped, and how much is dropped depends on the
// marker's length, so the kept prefix is solved by shrinking it until it stops shrinking rather
// than by one subtraction.
function boundedLabel(command, explicitLabel) {
  if (typeof explicitLabel === 'string') return explicitLabel;
  const full = command.join(' ').replace(/\s+/g, ' ');
  if (full.length <= DEFAULT_LABEL_MAX_CHARS) return full;
  let keep = DEFAULT_LABEL_MAX_CHARS;
  for (let pass = 0; pass < LABEL_FIT_MAX_PASSES; pass += 1) {
    const room = DEFAULT_LABEL_MAX_CHARS - truncationMarker(full.length, keep).length;
    if (room <= 0) { keep = 0; break; }
    if (room >= keep) break;
    keep = room;
  }
  return full.slice(0, keep) + truncationMarker(full.length, keep);
}

// Pure: `process.argv.slice(2)` in, `{ error }` or the resolved plan out. Everything
// after the first `--` is the command, verbatim; nothing is spawned by this function.
function parseBoundedArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const seen = new Set();
  const values = new Map();
  let command = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--') { command = args.slice(index + 1).map(String); break; }
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = equals > 2 ? arg.slice(0, equals) : arg;
    if (!FLAGS.has(name)) return { error: `unknown argument ${arg}` };
    if (seen.has(name)) return { error: `duplicate argument ${name}` };
    seen.add(name);
    // `--no-inhibit` is a bare switch: it takes no value, and `--no-inhibit=true` is not a spelling
    // this CLI accepts (a value-carrying boolean would silently read the next token as the command).
    if (BOOLEAN_FLAGS.has(name)) {
      if (equals > 2) return { error: `unknown argument ${arg}` };
      values.set(name, true);
      continue;
    }
    let value = equals > 2 ? arg.slice(equals + 1) : undefined;
    if (value === undefined) {
      index += 1;
      if (index >= args.length) return { error: `${name} requires a value` };
      value = String(args[index]);
    }
    values.set(name, value);
  }
  if (command === null) return { error: 'missing -- before the command' };
  if (command.length === 0) return { error: 'empty command after --' };
  if (!values.has('--deadline-ms')) return { error: 'missing required --deadline-ms' };
  const deadline = parseDuration('--deadline-ms', values.get('--deadline-ms'), BOUNDED_MAX_MS);
  if (deadline.error) return { error: deadline.error };
  const grace = values.has('--grace-ms')
    ? parseDuration('--grace-ms', values.get('--grace-ms'), BOUNDED_MAX_GRACE_MS)
    : { value: DEFAULT_GRACE_MS };
  if (grace.error) return { error: grace.error };
  const label = boundedLabel(command, values.get('--label'));
  return { deadlineMs: deadline.value, graceMs: grace.value, label, command, inhibit: values.has('--no-inhibit') !== true };
}

function signalNumber(name) {
  const number = os.constants.signals[name];
  return Number.isInteger(number) ? number : null;
}

// The launcher names a FORWARDED cancellation with the literal reason `'signal'`
// (tools/test-process-supervision.js: `handlers[signal] = () => cancel('signal', signal)`, pinned by
// tests-integration/test-process-launcher.test.js:3814) -- it does not tell the caller WHICH signal
// it forwarded. 's exit table needs the signal (143 for TaskStop's SIGTERM, 130 for ^C), so the
// wrapper records the signal it received on its own listener and substitutes the name here. Nothing
// else in the result is rewritten, and the kill escalation stays entirely the primitive's.
function withForwardedSignal(result, receivedSignal) {
  if (!result || result.terminationReason !== FORWARDED_REASON) return result;
  return { ...result, terminationReason: receivedSignal || 'SIGTERM' };
}

function watchForwardedSignals() {
  let received = null;
  let receivedAt = null;
  for (const signal of FORWARDED_SIGNALS) {
    // First tuple wins, exactly like the supervisor's own `cancellationStarted` latch. The
    // moment is recorded because it is when the launcher SIGTERMs the group, and a forwarded
    // cancellation carries no deadline the drain's grace window could start from.
    process.on(signal, () => { if (received === null) { received = signal; receivedAt = performance.now(); } });
  }
  return { signal: () => received, at: () => receivedAt };
}

// Pure: which resolutions can leave members behind -- deadline and a forwarded cancellation both
// SIGTERM the whole group and resolve on the LEADER's close; a command that finished on its own
// has nothing of ours left to drain.
function drainReasonFor(result) {
  const reason = result?.terminationReason;
  return reason === 'deadline' || reason === FORWARDED_REASON ? reason : null;
}

// Pure: the moment the grace window that began at the SIGTERM elapses -- `startedAt + deadlineMs`
// on the deadline path (the launcher arms that timer at spawn), the signal moment otherwise.
function drainGraceEndsAt(reason, { startedAt, deadlineMs, graceMs, forwardedAt }) {
  const termAt = reason === 'deadline' ? startedAt + deadlineMs : (forwardedAt === null || forwardedAt === undefined ? startedAt : forwardedAt);
  return termAt + graceMs;
}

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The whole group is gone only when the kernel answers ESRCH: EPERM means a member is still there
// and simply may not be signalled by us; a malformed or non-positive pgid is not ours to probe.
function groupAlive(kill, pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try { kill(-pgid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; }
}

// Drains a group this wrapper has already SIGTERMed: poll until the grace window elapses, then
// SIGKILL the survivors once and confirm the group is empty inside a short bounded window.
// `killed` means a SIGKILL of leftover members was needed, `alive` that the group is STILL not
// empty when we stopped waiting. `kill`/`now`/`sleep` are injectable for tests.
async function drainGroup({ pgid, graceEndsAt, kill = process.kill, now = () => performance.now(),
  sleep = defaultSleep, pollMs = DRAIN_POLL_MS, confirmMs = DRAIN_CONFIRM_MS, maxPolls = DRAIN_MAX_POLLS } = {}) {
  let signalError = null;
  let polls = 0;
  let alive = groupAlive(kill, pgid);
  while (alive && now() < graceEndsAt && polls < maxPolls) {
    await sleep(Math.max(1, Math.min(pollMs, graceEndsAt - now())));
    polls += 1;
    alive = groupAlive(kill, pgid);
  }
  if (!alive) return { killed: false, alive: false, signalError };
  let killed = true;
  try { kill(-pgid, 'SIGKILL'); }
  catch (error) {
    // ESRCH: the group emptied between the probe and the kill, so nothing was left to kill;
    // anything else (EPERM) is a kill we could not land -- reported with whatever survives.
    if (error?.code === 'ESRCH') killed = false;
    else signalError = error?.message || String(error);
  }
  const confirmEndsAt = now() + confirmMs;
  alive = groupAlive(kill, pgid);
  while (alive && now() < confirmEndsAt && polls < maxPolls) {
    await sleep(pollMs);
    polls += 1;
    alive = groupAlive(kill, pgid);
  }
  return { killed, alive, signalError };
}

// Pure classification of the launcher's resolved result (the exit-code table).
// `lifecycle === 'unproven'` is tested FIRST on purpose: that resolution always carries a
// synthetic `error` ('child close was not observed'), which is not a spawn failure.
function outcomeFor(result = {}) {
  if (result.lifecycle === 'unproven') return { outcome: 'unproven', code: 137 };
  if (result.error) return { outcome: 'spawn_error', code: result.error.code === 'ENOENT' ? 127 : 126 };
  if (result.terminationReason === 'deadline') {
    return result.signal === 'SIGKILL' ? { outcome: 'killed', code: 137 } : { outcome: 'deadline', code: 124 };
  }
  // Any other terminationReason is the name of a signal this wrapper received and
  // forwarded (TaskStop's SIGTERM, a dead parent's self-SIGTERM, an interactive ^C).
  const forwarded = signalNumber(result.terminationReason);
  if (forwarded !== null) return { outcome: 'cancelled', code: 128 + forwarded };
  if (result.signal) {
    const number = signalNumber(result.signal);
    return { outcome: 'exited', code: number === null ? 1 : 128 + number };
  }
  return { outcome: 'exited', code: Number.isInteger(result.code) ? result.code : 1 };
}

// Pure: `outcomeFor`'s verdict adjusted by what the drain saw. A group that outlives our SIGKILL
// is `unproven`/137 whatever the cancellation was; leftover members only a SIGKILL removed make
// the deadline path `killed`/137 (what callers read as "SIGKILL was needed"); a forwarded
// cancellation keeps its 128+signal code -- the drain only had to happen first.
function classifyDrained(classified, reason, drain) {
  if (!drain) return classified;
  if (drain.alive) return { outcome: 'unproven', code: 137 };
  if (reason === 'deadline' && drain.killed) return { outcome: 'killed', code: 137 };
  return classified;
}

function writeStderr(text) {
  try { fs.writeSync(2, text); } catch { /* expected: stderr may be a closed pipe -- the exit code is already decided */ }
}

function startLine({ label, deadlineMs, graceMs, pgid }) {
  return `[bounded] start label=${JSON.stringify(label)} deadlineMs=${deadlineMs} graceMs=${graceMs} pgid=${pgid === null ? 'null' : pgid}\n`;
}

function endLine({ label, outcome, code, elapsedMs }) {
  return `[bounded] end label=${JSON.stringify(label)} outcome=${outcome} code=${code} elapsedMs=${elapsedMs}\n`;
}

// Pure: the hold a bounded shell declares -- its deadline plus a small margin, never more than the
// registry's 24 h maximum, so a 24 h deadline still yields a legal hold while a normal run's
// hold outlives the command.
function inhibitHoldMs(deadlineMs) {
  return Math.min(deadlineMs + INHIBIT_MARGIN_MS, inhibitors.MAX_HOLD_MS);
}

// The one line a reader greps to match the hold to the shell, in the same `[bounded] …` dialect as
// the start/end lines so a transcript stays one grammar.
function inhibitorLine(id) {
  return `[bounded] inhibitor ${id} scope=${INHIBIT_SCOPE}\n`;
}

// Acquire a session-tied `restart` inhibitor for THIS bounded process, before the command is
// spawned. Returns `{ entry, release }` on success, `{ skipped }` when there is no session to tie to,
// and `{ error }` when the registry refused -- the caller REPORTS that (one line) and runs the command
// anyway, because a background shell must never fail to start over a hold whose whole job is to
// announce work (REPORT, never silent).
//
// `release` is idempotent: it runs from the `process` 'exit' hook whatever exit path was taken
// (natural exit, the 124/137 deadline kill, a forwarded SIGTERM/SIGINT, or the parent-death
// self-SIGTERM), and a second call is a no-op. A SIGKILL that skips it is still read stale by the
// registry's holder-exit rule (the holder pid is gone, so the entry is `holder_exit`).
function acquireSessionInhibitor({ sessionId, label, deadlineMs, dir, now = Date.now() }) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return { skipped: 'no-session' };
  let entry;
  const holder = inhibitors.selfHolder({ cmd: `bounded: ${label}` });
  try {
    entry = inhibitors.acquire({
      scopes: [INHIBIT_SCOPE],
      reason: `bounded: ${label}`,
      holdMs: inhibitHoldMs(deadlineMs),
      sessionId: sessionId.trim(),
      holder,
      dir,
      now,
    });
  } catch (error) {
    return { error: (error && error.message) || String(error) };
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      inhibitors.release(entry.id, { holder, dir });
    } catch { /* expected: a release is best-effort -- a leftover entry reads stale via holder_exit */ }
  };
  return { entry, release };
}

// Returns the exit code; the caller owns `process.exit` (the parent-death watchdog's
// interval is ref'd, so the event loop never drains on its own).
async function main(argv = process.argv.slice(2)) {
  const parsed = parseBoundedArgs(argv);
  if (parsed.error) {
    writeStderr(`bounded: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  const started = performance.now();
  let pgid = null;
  let startEmitted = false;
  const forwarded = watchForwardedSignals();
  // Declare the hold BEFORE the command is spawned. A refusal is announced on one line and the
  // command runs regardless -- the hold is an announcement, never a gate on the shell's own start.
  let inhibitor = { skipped: 'opt-out' };
  if (parsed.inhibit) {
    inhibitor = acquireSessionInhibitor({
      sessionId: process.env.CTM_SESSION_ID,
      label: parsed.label,
      deadlineMs: parsed.deadlineMs,
      dir: inhibitors.registryDir({ env: process.env }),
    });
    if (inhibitor.entry) writeStderr(inhibitorLine(inhibitor.entry.id));
    else if (inhibitor.error) writeStderr(`[bounded] inhibitor unavailable: ${inhibitor.error}\n`);
  }
  // The release has to survive every exit path, including one that never returns through this
  // function (a rejected spawn reaches the caller's exit-70 handler). A single 'exit' hook covers all
  // of them; the explicit call below keeps the file gone the moment main is done with it.
  const onExit = () => { if (inhibitor.release) inhibitor.release(); };
  process.on('exit', onExit);
  const emitStart = (value) => {
    startEmitted = true;
    writeStderr(startLine({ label: parsed.label, deadlineMs: parsed.deadlineMs, graceMs: parsed.graceMs, pgid: value }));
  };
  const result = await spawnDetachedWithSignalForwarding(parsed.command[0], parsed.command.slice(1), {
    stdio: 'inherit',
    timeoutMs: parsed.deadlineMs,
    cancelGraceMs: parsed.graceMs,
    onSpawn(child) {
      // A failed exec (ENOENT) still yields a ChildProcess object whose pid is NaN: that is
      // reported as `pgid=null`, never as a real group.
      const pid = Number(child.pid);
      pgid = Number.isSafeInteger(pid) && pid > 1 ? pid : null;
      // Installed only now, so the helper's SIGTERM handler already exists: a dead parent
      // re-enters that handler's own escalation instead of killing us by default disposition.
      installParentDeathWatchdog({
        label: 'bounded',
        unref: false,
        onParentGone: () => { process.kill(process.pid, 'SIGTERM'); },
      });
      emitStart(pgid);
    },
  });
  // A spawn that never produced a process still gets its start line, with no pgid.
  if (!startEmitted) emitStart(null);
  // The launcher resolved on the GROUP LEADER's close, so on both escalating paths the group may
  // still hold TERM-ignoring members: never exit leaving them running -- drain before classifying.
  const reason = drainReasonFor(result);
  const drain = reason === null ? null : await drainGroup({
    pgid,
    graceEndsAt: drainGraceEndsAt(reason, {
      startedAt: started, deadlineMs: parsed.deadlineMs, graceMs: parsed.graceMs, forwardedAt: forwarded.at(),
    }),
  });
  if (drain?.alive) writeStderr(`[bounded] group ${pgid} still alive after SIGKILL\n`);
  if (drain?.signalError) writeStderr(`[bounded] group ${pgid} SIGKILL failed: ${drain.signalError}\n`);
  const { outcome, code } = classifyDrained(outcomeFor(withForwardedSignal(result, forwarded.signal())), reason, drain);
  writeStderr(endLine({ label: parsed.label, outcome, code, elapsedMs: Math.round(performance.now() - started) }));
  // The hold ends with the shell, on every path this function can reach; the 'exit' hook is the
  // backstop for a path that cannot (see above). Releasing here keeps a caller that drives `main`
  // in-process from leaving a live hold behind.
  process.removeListener('exit', onExit);
  if (inhibitor.release) inhibitor.release();
  return code;
}

if (require.main === module) {
  // An agent background shell's tree lowers its own OS priority BEFORE the
  // command is spawned, so the whole detached group inherits it and CTM's main thread wins the CPU
  // on a loaded box. Non-throwing, never raises priority (tools/background-priority.js).
  require('./background-priority').lowerOwnPriority();
  main(process.argv.slice(2)).then(
    (code) => { process.exit(code); },
    (error) => { writeStderr(`bounded: ${error?.message || error}\n`); process.exit(70); },
  );
}

module.exports = {
  parseBoundedArgs, parseDuration, outcomeFor, main, BOUNDED_MAX_MS, BOUNDED_MAX_GRACE_MS,
  classifyDrained, drainGraceEndsAt, drainGroup, drainReasonFor, groupAlive, DRAIN_POLL_MS, DRAIN_CONFIRM_MS,
  boundedLabel, startLine, acquireSessionInhibitor, inhibitHoldMs, inhibitorLine, INHIBIT_MARGIN_MS, INHIBIT_SCOPE,
};

#!/usr/bin/env node
'use strict';

// The portable, atomic, EXCLUSIVE claim of one local source-pin NAME.
//
// Why this exists at all. `git update-ref --no-deref REF COMMIT ZERO_OLD_OID` verifies the
// ref's RESOLVED VALUE, never the NAME -- `--no-deref` changes only what is written, never
// what is compared (git-update-ref(1)). A symbolic ref whose target does not resolve
// therefore resolves to nothing, matches the zero old OID, and that 3-argument form
// OVERWRITES the symref leaf with exit 0: the name is adopted, which this module forbids. That shape
// is a Git-version behaviour, so the source owner cannot fix it by asking the same question
// harder. This module asks a DIFFERENT question, under Git's own lock.
//
// The portable form is one INTERACTIVE `git update-ref --no-deref --stdin` session:
//
//   start / create REF COMMIT / prepare      <- `prepare` takes this ref's own lock
//   [the name's own identity is read WHILE that lock is held]
//   commit             -- sent ONLY when the name is provably absent
//   abort / end of input -- every other state, including UNKNOWN probe answers
//
// `git symbolic-ref --no-recurse -q REF` answers 0 exactly when the NAME is a symbolic ref
// (a valid, dangling or self-referential target alike); `git show-ref --verify --quiet REF`
// answers 0 exactly when the name resolves to an object. Only BOTH refusing means the name is
// absent. Because both reads happen while Git holds the lock, this is a check UNDER the lock,
// never a pre-flight check before it: no competing writer can win between probe and write.
// Any other answer (an unexpected exit code, a spawn failure) aborts; unknown never commits.
//
// No `-c core.hooksPath` and no config override: the repository's own hooks run normally, so
// an existing `reference-transaction` hook that declines still blocks the claim (Git runs it
// in the `prepared` state, i.e. after the ref was locked, and a non-zero exit aborts). Nothing
// here writes into `.git`, invents a filesystem mutex, or rolls back, adopts or deletes a ref:
// Git owns the lock, the session is all-or-nothing, and EOF without a `commit` aborts. On a
// Git too old for `start`/`prepare`/`commit`/`abort` the session fails at `start` or
// `prepare` -- before any `commit` is ever sent.
//
// Lifecycle. The session is EVENT-DRIVEN: stdout lines, the child's exit
// and every stream error resolve a small promise queue, and exactly ONE explicit hang guard
// (CLAIM_HANG_GUARD_MS) bounds the whole operation. That guard is a fixed constant on purpose
// -- it is never inferred from `process.cwd()`, `process.argv[1]` or the caller's test tier,
// so a production helper's lifetime cannot depend on where its caller happens to live. Every
// stream is DRAINED (an unread pipe blocks a chatty Git) while both stdout and stderr are
// BOUNDED, and any overflow, stray line or unexpected state refuses the claim BEFORE `commit`
// is sent. Stdin errors (an EPIPE after Git exited first) are recorded and surfaced, never
// swallowed. Teardown is graceful-first: end stdin (Git aborts an uncommitted transaction),
// then SIGTERM, await the child's real exit, and only then -- as an explicit, reported
// failure -- SIGKILL. `settleClaimSession` never returns while the child could still be alive.
//
// This module is BOTH the synchronous API the frozen source owner requires statically
// (`claimSourcePin`) and the async CLI it runs as its own process, so the interactive Git
// child never shares the owner's event loop and `seal-node-campaign` stays synchronous.

const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('./git-test-env');

// The one pin namespace, the one object-identity shape (SHA-1 or SHA-256 width) and the two
// PER-OPERATION Git controls every new pin subprocess carries. The source owner's read-side
// verification imports these same values, so the namespace and the object shape exist once.
const SOURCE_PIN_REF_PREFIX = 'refs/ctm-memda/deflake/';
const SOURCE_PIN_OBJECT_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SOURCE_PIN_GIT_ENV = Object.freeze({ GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' });
// A pin NAME is exactly this namespace plus one run identity: no whitespace, no control
// character and no second token can therefore reach Git's `--stdin` command language.
const SOURCE_PIN_RUN_RE = /^[a-f0-9-]{36}$/;
const CLAIM_COMMAND = 'claim';
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

// ONE explicit bound on the whole interactive session, a fixed constant -- NEVER inferred from
// cwd/argv[1]/test tier. A hook slower than this keeps the ref lock until the guard fires; that
// residue is REPORTED as a failure and never repaired here.
const CLAIM_HANG_GUARD_MS = 120_000;
// Each graceful teardown step (EOF -> exit, SIGTERM -> exit, SIGKILL -> exit) and each
// read-only probe shares this smaller bound, so a wedged child cannot hold the caller forever
// once the session guard has fired.
const CLAIM_TERMINATION_GRACE_MS = 10_000;
// The synchronous wrapper's DERIVED outer backstop: strictly larger than the session guard, so
// the inner graceful guard is the one that normally fires and this only bounds a child that
// somehow outlived it.
const CLAIM_PARENT_GUARD_MS = CLAIM_HANG_GUARD_MS + 60_000;
// Buffer bounds. Both streams are always drained; only this much is KEPT, and exceeding it is a
// protocol failure raised BEFORE `commit`.
const CLAIM_STDOUT_MAX_BYTES = 64 * 1024;
const CLAIM_STDOUT_MAX_LINES = 64;
const CLAIM_STDERR_KEEP_BYTES = 64 * 1024;

// Git's session states, exactly as it prints them (`printf("%s: ok\n", state)`): the four
// transaction commands this path sends or observes. Anything else is unexpected output.
const CLAIM_STATES = Object.freeze({ start: 'start: ok', prepare: 'prepare: ok', commit: 'commit: ok', abort: 'abort: ok' });

function assertClaimInputs(root, ref, commit) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw new Error('source pin claim requires an absolute repository root');
  if (typeof ref !== 'string' || !ref.startsWith(SOURCE_PIN_REF_PREFIX) || !SOURCE_PIN_RUN_RE.test(ref.slice(SOURCE_PIN_REF_PREFIX.length))) throw new Error('source pin claim requires one pin name in this namespace');
  if (typeof commit !== 'string' || !SOURCE_PIN_OBJECT_RE.test(commit)) throw new Error('source pin claim requires one exact object identity');
}

// The interactive child's own state: buffered protocol lines, a bounded diagnostic prefix,
// terminal events and the ONE hang guard. Every mutation wakes the promise queue, so the
// protocol below is a sequence of `await`s on real events -- no polling loop and no sleep.
function createClaimSession(child) {
  const session = {
    child,
    lines: [],
    pending: '',
    stdoutBytes: 0,
    stderr: '',
    stderrTruncated: false,
    overflow: null,
    spawnFault: null,
    streamFault: null,
    exited: false,
    code: null,
    signal: null,
    guardFired: false,
    guard: null,
    waiters: [],
  };
  const wake = () => { const waiters = session.waiters.splice(0); for (const waiter of waiters) waiter(); };
  session.notify = wake;
  const onStreamError = (error) => { session.streamFault ??= error; wake(); };

  if (child.stdout) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (session.overflow) { wake(); return; }
      session.stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (session.stdoutBytes > CLAIM_STDOUT_MAX_BYTES) {
        session.overflow = 'output exceeds its buffer';
        session.pending = '';
        wake();
        return;
      }
      session.pending += chunk;
      for (let end = session.pending.indexOf('\n'); end >= 0; end = session.pending.indexOf('\n')) {
        const line = session.pending.slice(0, end);
        session.pending = session.pending.slice(end + 1);
        if (session.lines.length >= CLAIM_STDOUT_MAX_LINES) session.overflow ??= 'too many output lines';
        else session.lines.push(line);
      }
      if (session.stdoutBytes > CLAIM_STDOUT_MAX_BYTES || session.pending.length > CLAIM_STDOUT_MAX_BYTES) session.overflow ??= 'output exceeds its buffer';
      wake();
    });
    // An uncaught read-stream 'error' would abort the process with no claim context, so it is
    // recorded here and surfaced by the protocol check below -- never discarded.
    child.stdout.on('error', onStreamError);
  }
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    // Git's own diagnostic text is never part of a claim outcome and is never printed, but an
    // unread stderr pipe would block a chatty Git: the stream is DRAINED, and a bounded PREFIX
    // is kept only as the failure's cause so a refusal stays diagnosable.
    child.stderr.on('data', (chunk) => {
      if (session.stderr.length < CLAIM_STDERR_KEEP_BYTES) session.stderr += chunk;
      else session.stderrTruncated = true;
    });
    child.stderr.on('error', onStreamError);
  }
  if (child.stdin) {
    // NOT a silent discard: an EPIPE (Git exited before the write landed) is recorded and
    // surfaced by the protocol check, which prefers the earlier protocol fact when there is one.
    child.stdin.on('error', onStreamError);
  }
  child.once('error', (error) => { session.spawnFault ??= error; wake(); });
  child.once('exit', (code, signal) => { session.exited = true; session.code = code; session.signal = signal; wake(); });
  session.guard = setTimeout(() => { session.guardFired = true; wake(); }, CLAIM_HANG_GUARD_MS);
  return session;
}

function stderrCause(session) {
  const suffix = session.stderrTruncated ? ' [truncated]' : '';
  return new Error(`git update-ref stderr: ${session.stderr || '(none)'}${suffix}`);
}

// The next protocol fact, in causal order: a spawn failure means nothing else is meaningful,
// overflow is a protocol violation and refuses the claim, buffered output is the real protocol
// content, exit ends the session, a stream fault is next, and the hang guard is last.
function takeResult(session) {
  if (session.spawnFault) return { kind: 'spawn', error: session.spawnFault };
  if (session.overflow) return { kind: 'overflow', reason: session.overflow };
  if (session.lines.length) return { kind: 'line', line: session.lines.shift() };
  if (session.exited) return { kind: 'exit' };
  if (session.streamFault) return { kind: 'stream', error: session.streamFault };
  if (session.guardFired) return { kind: 'timeout' };
  return null;
}

function nextResult(session) {
  return new Promise((resolve) => {
    const attempt = () => {
      const result = takeResult(session);
      if (result) resolve(result);
      else session.waiters.push(attempt);
    };
    attempt();
  });
}

async function expectState(session, expected) {
  const result = await nextResult(session);
  if (result.kind === 'line') {
    if (result.line === expected) return;
    throw new Error(`source pin claim refused: unsupported git update-ref protocol (${expected})`, { cause: stderrCause(session) });
  }
  if (result.kind === 'overflow') throw new Error('source pin claim refused: git update-ref reported unexpected output', { cause: stderrCause(session) });
  if (result.kind === 'exit') throw new Error('source pin claim refused: git update-ref ended before its session state was reported', { cause: stderrCause(session) });
  if (result.kind === 'timeout') throw new Error('source pin claim failed: git update-ref did not report its session state within the hang guard', { cause: stderrCause(session) });
  throw new Error('source pin claim failed: git update-ref session stream failed', { cause: result.error ?? stderrCause(session) });
}

function sendLine(session, line) {
  if (session.spawnFault) throw new Error('source pin claim failed: git update-ref could not start', { cause: session.spawnFault });
  if (session.exited) throw new Error('source pin claim refused: git update-ref ended before the session command was sent', { cause: stderrCause(session) });
  if (!session.child.stdin) throw new Error('source pin claim failed: git update-ref has no input stream');
  // A write failure is recorded (its stream 'error' is recorded too) rather than thrown from a
  // callback; the following `expectState` reports it.
  try {
    session.child.stdin.write(line, (error) => {
      if (error) { session.streamFault ??= error; session.notify(); }
    });
  } catch (error) {
    session.streamFault ??= error;
    session.notify();
  }
}

// The explicit "reject overflow before commit" gate. A protocol that already produced MORE
// than its one expected line, overflowed its buffer, or lost its stream must never reach
// `commit`.
function assertNoStrayOutput(session) {
  if (session.guardFired) throw new Error('source pin claim refused: the operation hang guard expired');
  if (session.overflow) throw new Error('source pin claim refused: git update-ref reported unexpected output', { cause: stderrCause(session) });
  // The documented machine protocol has one acknowledgement per command.
  if (session.lines.length || session.pending !== '') throw new Error('source pin claim refused: git update-ref reported unexpected output', { cause: stderrCause(session) });
  if (session.streamFault) throw new Error('source pin claim failed: git update-ref session stream failed', { cause: session.streamFault });
  if (session.exited) throw new Error('source pin claim refused: git update-ref ended before the name could be claimed', { cause: stderrCause(session) });
}

// These two probes are read-only and answer about the NAME, not about a resolved value.
// Anything other than the two "absent" exit codes -- including a spawn or exit failure -- is
// UNKNOWN, and the UNKNOWN path takes exactly the same branch as an occupied name.
function probe(root, ref, args) {
  return spawnSync('git', ['-C', root, ...args, ref], {
    env: { ...sanitizedGitEnv(), ...SOURCE_PIN_GIT_ENV }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER, timeout: CLAIM_TERMINATION_GRACE_MS,
  });
}

function closeStdin(session) {
  if (!session.child.stdin) return;
  try { session.child.stdin.end(); } catch (error) { session.streamFault ??= error; }
}

function signalChild(session, signal) {
  try { session.child.kill(signal); } catch (error) { session.streamFault ??= error; }
}

// Resolves true exactly on the child's own 'exit' event (never on a timer alone), so a `true`
// answer is a real reap rather than an optimistic guess.
function awaitExit(session, timeoutMs) {
  if (session.exited) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    const onExit = () => { clearTimeout(timer); resolve(true); };
    timer = setTimeout(() => { session.child.removeListener('exit', onExit); resolve(false); }, timeoutMs);
    session.child.once('exit', onExit);
  });
}

// End of input is what finishes the session: a transaction that was not committed is aborted
// by Git itself, so the ordinary path releases Git's own ref lock with no leftover lock file.
// Escalation is graceful FIRST -- EOF, then SIGTERM, awaiting the real exit each time -- and a
// last-resort SIGKILL is reported as an explicit failure (a forced kill can strand the ref
// lock, and nothing here ever deletes or repairs it). This never returns while the child could
// still be alive.
async function settleClaimSession(session) {
  clearTimeout(session.guard);
  session.guard = null;
  if (session.exited) return;
  if (session.spawnFault) return;
  closeStdin(session);
  if (await awaitExit(session, CLAIM_TERMINATION_GRACE_MS)) return;
  signalChild(session, 'SIGTERM');
  if (await awaitExit(session, CLAIM_TERMINATION_GRACE_MS)) return;
  signalChild(session, 'SIGKILL');
  if (!await awaitExit(session, CLAIM_TERMINATION_GRACE_MS)) throw new Error('source pin claim failed: git update-ref did not exit after SIGKILL');
  throw new Error('source pin claim failed: git update-ref required SIGKILL; its ref lock may be stranded');
}

// One interactive `git update-ref --no-deref --stdin` session -- the only place a pin name is
// written. Git holds this ref's own lock from `prepare` until the session commits or aborts.
async function claimSourcePinTransaction(root, ref, commit) {
  const child = spawn('git', ['-C', root, 'update-ref', '--no-deref', '--stdin'], {
    env: { ...sanitizedGitEnv(), ...SOURCE_PIN_GIT_ENV }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const session = createClaimSession(child);
  let claimed = false;
  let failure = null;
  try {
    sendLine(session, 'start\n');
    await expectState(session, CLAIM_STATES.start);
    sendLine(session, `create ${ref} ${commit}\n`);
    sendLine(session, 'prepare\n');
    await expectState(session, CLAIM_STATES.prepare);
    assertNoStrayOutput(session);
    const symbolic = probe(root, ref, ['symbolic-ref', '--no-recurse', '-q']);
    const resolvable = probe(root, ref, ['show-ref', '--verify', '--quiet']);
    assertNoStrayOutput(session);
    claimed = symbolic.status === 1 && resolvable.status === 1;
    // Occupied and UNKNOWN both abort: the lock is released, nothing is written, and nothing
    // is ever adopted, overwritten, deleted, rolled back or retried.
    sendLine(session, claimed ? 'commit\n' : 'abort\n');
    await expectState(session, claimed ? CLAIM_STATES.commit : CLAIM_STATES.abort);
  } catch (error) {
    failure = error;
  }
  try {
    await settleClaimSession(session);
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
  if (!claimed) throw new Error('source pin claim refused: the pin name is not free', { cause: stderrCause(session) });
  if (session.code !== 0 || session.signal) throw new Error('source pin claim failed: git update-ref did not exit cleanly', { cause: stderrCause(session) });
}

// The frozen source owner's SYNCHRONOUS API: the same session, in a child process, so
// `seal-node-campaign` keeps its existing shape. Failure is ONE content-free error; the caller
// reports the fixed category, never a raw Git diagnostic.
function claimSourcePin(root, ref, commit) {
  assertClaimInputs(root, ref, commit);
  try {
    execFileSync(process.execPath, [__filename, CLAIM_COMMAND, root, ref, commit], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER, timeout: CLAIM_PARENT_GUARD_MS,
    });
  } catch (error) {
    throw new Error('source pin claim refused', { cause: error });
  }
}

if (require.main === module) {
  (async () => {
    const [command, ...args] = process.argv.slice(2);
    if (command !== CLAIM_COMMAND || args.length !== 3) throw new Error('invalid deflake source pin command');
    const [root, ref, commit] = args;
    assertClaimInputs(root, ref, commit);
    await claimSourcePinTransaction(root, ref, commit);
  })().catch((error) => { process.stderr.write(`[deflake] ${error.message}\n`); process.exitCode = 1; });
}

module.exports = { claimSourcePin, SOURCE_PIN_REF_PREFIX, SOURCE_PIN_OBJECT_RE, SOURCE_PIN_GIT_ENV };

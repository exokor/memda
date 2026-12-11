'use strict';
const S = require('../state');
const killedBundle = require('./01-killed-bundle');
const withPrivate = require('./02-with-private');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const DIAGNOSTIC_STDERR_TAIL_CHARS = 4096;
const SPAWN_ORDERING_DIAGNOSTIC_PREFIX = '[spawn-ordering-diagnostic]';




// Observes a REAL child the moment it exists: `closed` flips only on that child's OWN 'close' event
// (its stdio has drained and the process is gone), and its cached promise is already handled, so a
// case can neither await a join that never happens nor treat "no child object"/an unreadable probe as
// proof of closure. No fake ChildProcess, no process.kill probe, no production seam.
function observeChild(child) {
  const observation = { child, pid: Number.isInteger(child.pid) ? child.pid : null, exited: false, exitCode: null, exitSignal: null, closed: false, closedWith: null, error: null };
  // PASSIVE diagnostic observation ONLY (consumed by emitSpawnOrderingDiagnostic below). The child's
  // OWN stderr stream is LISTENED to -- never re-read via read(), never re-piped, never replaced, and
  // nothing about spawn/stdio/signals changes -- so whatever production itself reads from that stream
  // is unaffected: a second 'data' listener simply receives the same chunks. The retained text is
  // bounded to the last DIAGNOSTIC_STDERR_TAIL_CHARS characters, is printed only by the failing-path
  // diagnostic, and attaches no timer and no extra handle.
  observation.stderrTail = '';
  observation.close = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      observation.closed = true;
      observation.closedWith = { code, signal };
      resolve(observation);
    });
  });
  child.once('exit', (code, signal) => { observation.exited = true; observation.exitCode = code; observation.exitSignal = signal; });
  // An 'error' is RECORDED, never mistaken for a close: the real close still owns the join.
  child.once('error', (error) => { observation.error = error; });
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (chunk) => {
      try {
        observation.stderrTail = `${observation.stderrTail}${String(chunk)}`.slice(-DIAGNOSTIC_STDERR_TAIL_CHARS);
      } catch {
        /* expected: diagnostic sink unavailable, original failure wins */
      }
    });
  }
  return observation;
}


// TEST-ONLY DIAGNOSTIC SINK. It emits exactly ONE stderr line -- a fixed prefix plus a JSON object of
// PRIMITIVE observed facts -- so a red control records what actually happened instead of that being
// inferred from a bare waitFor timeout. It observes ONLY: nothing here retries, heals, kills, writes a
// control file, chooses a disposition or changes any outcome, and it is never called on the healthy
// path (each caller invokes it inside a `catch`, immediately BEFORE its existing cleanup, and then
// rethrows the EXACT original error -- which is always the failure that wins).
// The inputs are only the calling case's PRIVATE controlled fixtures, and only in scalar form: no
// result object, child object, env, argv or descriptor is ever serialized; every path is reported as a
// path.basename EXISTS boolean, never by content and never in full; and the per-child stderr is the
// bounded tail observeChild() passively recorded.
function emitSpawnOrderingDiagnostic({ label, outcome = null, state = null, facts = null, observations = [], files = [] } = {}) {
  try {
    const count = (value) => (Array.isArray(value) ? value.length : null);
    const settledOutcome = outcome
      ? {
        settled: outcome.settled === true,
        status: typeof outcome.status === 'string' ? outcome.status : null,
        code: outcome.value && typeof outcome.value.code === 'string' ? outcome.value.code : null,
        message: outcome.value && typeof outcome.value.message === 'string' ? outcome.value.message : null,
        // A complete-array result is reduced to its own native status numbers -- never the results.
        statuses: Array.isArray(outcome.value)
          ? outcome.value.map((result) => (result && Number.isInteger(result.status) ? result.status : null))
          : null,
      }
      : null;
    const reported = {
      label: typeof label === 'string' ? label : String(label),
      outcome: settledOutcome,
      state: state
        ? { pending: state.pending === true, healed: state.healed === true, faultArmed: state.faultArmed === true }
        : null,
      facts: facts
        ? {
          factories: count(facts.factoryCalls),
          acquires: count(facts.acquires),
          originReleases: count(facts.originReleases),
          releases: count(facts.releases),
          refusals: count(facts.refusals),
          retries: count(facts.retries),
          closes: count(facts.closes),
          releaseProbes: (Array.isArray(facts.releaseProbes) ? facts.releaseProbes : [])
            .map((probe) => (Array.isArray(probe) ? probe.map(String) : String(probe))),
        }
        : null,
      observations: (Array.isArray(observations) ? observations : []).map((observation) => ({
        pid: Number.isInteger(observation.pid) ? observation.pid : null,
        exited: observation.exited === true,
        exitCode: Number.isInteger(observation.exitCode) ? observation.exitCode : null,
        exitSignal: typeof observation.exitSignal === 'string' ? observation.exitSignal : null,
        closed: observation.closed === true,
        closedWith: observation.closedWith
          ? {
            code: Number.isInteger(observation.closedWith.code) ? observation.closedWith.code : null,
            signal: typeof observation.closedWith.signal === 'string' ? observation.closedWith.signal : null,
          }
          : null,
        error: observation.error
          ? {
            name: typeof observation.error.name === 'string' ? observation.error.name : null,
            code: typeof observation.error.code === 'string' ? observation.error.code : null,
            message: typeof observation.error.message === 'string' ? observation.error.message : null,
          }
          : null,
        stderr: typeof observation.stderrTail === 'string' ? observation.stderrTail : '',
      })),
      files: Object.fromEntries((Array.isArray(files) ? files : [])
        .filter((file) => typeof file === 'string')
        .map((file) => [path.basename(file), fs.existsSync(file) === true])),
    };
    // Written to fd 2 SYNCHRONOUSLY, deliberately NOT through `process.stderr.write`: startWrapper()
    // REPLACES `process.stderr.write` for the duration of a run and restores it only inside its own
    // finish() join, so a case that never positively joins leaks that capture into every later case and
    // a line written through the replaced sink can vanish into a dead case's buffer. The file's own
    // fd-2 path is the one that survives (startWrapper's fs.writeSync shim always forwards to the saved
    // real writeSync, even while it records), and this call sits inside the same best-effort try/catch,
    // so even a leaked or faulting fd-2 sink cannot replace the caller's original error.
    fs.writeSync(2, `${SPAWN_ORDERING_DIAGNOSTIC_PREFIX} ${JSON.stringify(reported)}\n`);
  } catch {
    /* expected: diagnostic sink unavailable, original failure wins */
  }
}


// The carrier's close observations are read only AFTER the caller's own native join. This bounded
// condition wait (the repo's one sanctioned poller, default budget -- never a widened one) lets those
// observations land; it is never the release mechanism (that is the pipe). The strict assertion that
// follows is what actually proves closure: assertDrained() itself is pure and synchronous.
async function waitForControlDrain(session, label) {
  await S.waitFor(() => session.channelsClosed(), { label: `${label}: every attached native control channel to be closed by its own peer` });
  session.assertDrained();
}


// Reads a pid a native fixture reported about ITSELF (never a guess from the pool's bookkeeping).
function readReportedPid(file) {
  let report = null;
  try { report = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* not started yet, or already removed */ }
  return report && Number.isInteger(report.pid) ? report.pid : null;
}


function observationForPid(observations, pid) {
  return Number.isInteger(pid) ? observations.find((observation) => observation.pid === pid) || null : null;
}


// Positive death proof for a fixture that is in its OWN process group (so no pool-side bookkeeping
// can vouch for it): only ESRCH counts, and every other probe error is propagated as UNKNOWN rather
// than read as death. Never an ad-hoc kill.
function assertGoneByEsrch(pid, label) {
  return S.waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      throw error;
    }
  }, { label });
}


function writeLintChain(tmpRoot, name, scripts) {
  const configPath = path.join(tmpRoot, name);
  fs.writeFileSync(configPath, JSON.stringify({ scripts }));
  return configPath;
}


// The reviewed pure seam, wrapped with THREE finite instrumentation points, every one of which still
// reaches the real guard -- nothing about borrow/release is faked:
//   gateOnCall      the N-th guarded callback answers BUSY until `readyMarker` exists. That is the
//                   reviewed contention answer, and the owner retries it on its OWN admission
//                   policy, so a caller cannot reach the fault below before a sibling is ready.
//   faultOnCall     once the N-th callback has ENTERED (i.e. its claims are already published) the
//                   proof stops being a literal boolean and teardown refuses -- a REAL
//                   post-publication uncertainty, one-way and never re-armed.
//   state.pending   the unknown-proof mode: both flags are genuinely ABSENT, so one known-false flag
//                   can never be inferred as clean.
function lintGuard({ poolDir, state, readyMarker = null }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  let calls = 0;
  const ready = () => !readyMarker || fs.existsSync(readyMarker);
  return {
    poolDir: inner.poolDir,
    tryRun(callback) {
      if (state.gateOnCall === calls + 1 && !ready()) return { entered: false, reason: 'busy' };
      const result = inner.tryRun(callback);
      if (result && result.entered === true) {
        calls += 1;
        if (state.faultOnCall === calls && !state.faultArmed) { state.faultArmed = true; state.pending = true; }
      }
      return result;
    },
    assertCurrent: (token) => inner.assertCurrent(token),
    snapshot() {
      const observed = inner.snapshot();
      if (!state.pending) return observed;
      const merged = { ...observed };
      delete merged.transactionPending;
      delete merged.closePending;
      return merged;
    },
    retryTeardown() {
      if (!state.pending) return inner.retryTeardown();
      if (state.healed) { state.pending = false; return inner.retryTeardown(); }
      return { ok: false, transactionPending: true, closePending: false };
    },
    close() {
      if (state.pending && !state.healed) return { ok: false, transactionPending: true, closePending: false };
      state.pending = false;
      return inner.close();
    },
  };
}


// The ACTUAL owner over a private canonical world: every wrapped call still reaches the real
// implementation, and the wrappers only record order/counts and inject ONE chosen fault.
//   armAt            { release: k } faults just before the k-th loan release; 'retry' faults just
//                    after the real failed-only retry returned its own summary
//   descriptorFault  { at: k, value } mutates the k-th returned descriptor (encode-time fault)
//   healAtRetry      the fixture heals the fault INSIDE the real failed-only retry, i.e. only at the
//                    terminal cleanup the caller is supposed to run
//   aliveChildren    observed synchronously at every retry/close, so a case can prove the native
//                    children were already closed when cleanup ran
// The REAL retry/close and every ORIGIN loan release handle are retained, so fixture teardown can
// drain the SAME owner without touching a wrapper that could re-arm a fault.
// `orderProbe` is an ADDITIVE, read-only real-time observation: when supplied, it is evaluated INSIDE
// the real release, before the guard is consulted, so "the native exit was already observed when this
// release ran" is a fact recorded at the instant it happened rather than a polled guess.
function instrumentedLintOwner({ world, state, armAt = null, descriptorFault = null, readyMarker = null, healAtRetry = false, aliveChildren = null, markerDir = null, fsImpl = fs, orderProbe = null }) {
  const facts = {
    factoryCalls: [],
    acquires: [],
    // ADDITIVE observation (L2): the ACTUAL rejection of an acquisition, retained by identity together
    // with whether the caller's signal was ALREADY aborted when it arrived -- so "this pair/pool's own
    // cancellation really reached the queued borrow" is an observation instead of an inference, and no
    // AbortError is ever fabricated here. Nothing replaces the outcome: the exact error is rethrown.
    acquireErrors: [],
    releases: [],
    // ADDITIVE observation: a release whose ORIGIN handle genuinely returned false, so "the
    // guard fault really reached the real release path" is observed rather than assumed. Nothing here
    // replaces an outcome -- the handle's own return value is passed through untouched.
    refusals: [],
    releaseProbes: [],
    retries: [],
    closes: [],
    originReleases: [],
    // EVERY owner this factory ever produced is retained, never just the newest one, so a setup that
    // unexpectedly constructs more than one can never leave a discarded owner behind a deleted world.
    owners: [],
    primary: null,
    primaryFacts: null,
    owner: null,
  };
  const armOnRelease = armAt && typeof armAt === 'object' ? armAt.release : null;
  const observe = () => (aliveChildren ? { held: facts.owner.held(), aliveChildren: aliveChildren() } : { held: facts.owner.held(), aliveChildren: null });
  facts.create = (options) => {
    facts.factoryCalls.push(options);
    const owner = new S.DelegatedSlotBroker({
      ...options,
      fsImpl,
      kill: () => {},
      mutationGuardFactory: ({ poolDir }) => lintGuard({ poolDir, state, readyMarker }),
    });
    facts.owner = owner;
    facts.owners.push(owner);
    facts.realRetry = owner.retryFailedBorrows.bind(owner);
    facts.realClose = owner.close.bind(owner);
    const realAcquire = owner.acquire.bind(owner);
    owner.acquire = async (acquireOptions) => {
      const index = facts.acquires.push(acquireOptions);
      try {
        const held = await realAcquire(acquireOptions);
        if (descriptorFault && descriptorFault.at === index) held.descriptor = descriptorFault.value(held.descriptor);
        const origin = held.release;
        facts.originReleases.push(origin);
        held.release = () => {
          const faulting = armOnRelease === index && !state.faultArmed;
          if (faulting) { state.faultArmed = true; state.pending = true; }
          facts.releases.push(owner.held());
          // The real-time probe is recorded for the FAULTED release only -- the one whose refusal and
          // ordering this round's controls pin -- and before the guard is consulted.
          if (orderProbe && faulting) facts.releaseProbes.push(orderProbe());
          const ok = origin();
          if (ok === false) facts.refusals.push(owner.held());
          return ok;
        };
        return held;
      } catch (error) {
        // The caller's signal observed at the instant this rejection arrived, BEFORE the rethrow.
        facts.acquireErrors.push({ error, aborted: acquireOptions?.signal?.aborted === true });
        // The ACTUAL primary the owner threw, retained by identity and frozen so nothing downstream
        // can rewrite it, together with the failed-claim facts observed at that exact moment.
        if (!facts.primary) {
          facts.primary = error;
          Object.freeze(error);
          const snapshot = owner.snapshotRecovery();
          facts.primaryFacts = {
            pending: snapshot.pending.length,
            guardPending: snapshot.guardPending === true,
            claimOnDisk: markerDir ? fs.existsSync(markerDir) : null,
          };
        }
        throw error;
      }
    };
    owner.retryFailedBorrows = (...args) => {
      if (healAtRetry) { state.healed = true; state.pending = false; }
      const summary = facts.realRetry(...args);
      if (armAt === 'retry' && !state.faultArmed) { state.faultArmed = true; state.pending = true; }
      facts.retries.push(observe());
      return summary;
    };
    owner.close = (...args) => { facts.closes.push(observe()); return facts.realClose(...args); };
    return owner;
  };
  return facts;
}


// Fixture teardown in the ONE order that cannot conceal an undrained owner: heal/disable the fault
// FIRST, release the SAME loan handles the owner handed out, then the RETAINED REAL retry/close
// (never the wrappers, which could re-arm a fault), and only then may the caller remove the world.
function drainLintOwner(facts, state) {
  if (!facts) return;
  state.pending = false;
  state.healed = true;
  for (const release of facts.originReleases) { try { release(); } catch { /* private-world cleanup only */ } }
  try { facts.realRetry?.(); } catch { /* private-world cleanup only */ }
  try { facts.realClose?.(); } catch { /* private-world cleanup only */ }
}


// Teardown: POSITIVELY prove closure instead of suppressing failures. EVERY owner the fixture
// captured is drained through the SAME origin handles and the RETAINED REAL retry/close, and the
// result is read back: a world is removed ONLY when that owner's own close reported ok AND its live
// summary is positively clean. Anything else is returned as unverified and its world is RETAINED, so
// a blanketed catch followed by rm can never hide an undrained owner.
function drainOwnersVerified(records) {
  const unverified = [];
  const verified = [];
  for (const record of records) {
    const { facts, state, dir } = record;
    if (!facts || !facts.owner) { verified.push(dir); continue; }
    state.pending = false;
    state.healed = true;
    for (const release of facts.originReleases) { try { release(); } catch { /* verified below */ } }
    try { facts.realRetry?.(); } catch { /* retained real; verified below */ }
    let close = null;
    try { close = facts.realClose?.(); } catch { close = null; }
    let summary = null;
    try { summary = facts.owner.snapshotRecovery(); } catch { summary = null; }
    const closed = Boolean(close) && close.ok === true;
    const clean = Boolean(summary) && summary.ok === true && summary.guardPending === false
      && Array.isArray(summary.pending) && summary.pending.length === 0;
    if (closed && clean) verified.push(dir);
    else unverified.push({ dir, close, summary });
  }
  return { unverified, verified };
}


// An opaque command double that reports the reservation it received and then exits with a code;
// it also reports its OWN pid, so "this native command is really closed" is an independent
// observation. `longLived` keeps running until the pair's OWN cancellation policy terminates it, or
// until the fixture's cooperative `releaseFile` appears (event-driven, never a poll timer).
function lintStubCommand(tmpRoot, name, exitCode, { longLived = false, readyFile = null, releaseFile = null } = {}) {
  const outFile = path.join(tmpRoot, `${name}.json`);
  const report = `require('fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ pid: process.pid, reservation: process.env[${JSON.stringify(S.DESCRIPTOR_ENV)}] || null }));`;
  // The READY report is a caller GATE, so for the cooperative fixture it is written from the
  // control's own `onReady` -- after the buffered pipe channel exists -- and never merely before a
  // watcher was constructed.
  const ready = readyFile ? `require('fs').writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid }));` : '';
  let body = `${report} ${ready} process.exitCode = ${exitCode};`;
  if (longLived) {
    body = releaseFile
      ? `${report} ${S.WATCH_CONTROL_SOURCE} watchControl(${JSON.stringify(releaseFile)}, () => process.exit(${exitCode}), () => { ${ready} });`
      : `${report} setInterval(() => {}, 1000);`;
  }
  return { argv: [process.execPath, '-e', body], outFile };
}


// A FRESH private module instance whose REAL child_process.spawn is wrapped (never replaced) by this
// driver: both callers capture `spawn` at load time, so the wrapper has to be installed BEFORE the
// module is required, and every workload in these cases is a REAL native child with a real exit, a
// real stdio close and a real closure. The wrapper attaches each child's cached close promise and
// `closed` flag IMMEDIATELY -- before the child is handed back to production -- and exposes the
// observations, so a case asserts real closure instead of inferring it from a missing marker. No
// production seam, flag or dependency is added (the module is simply loaded twice) and the original
// instance is put back afterwards.
function freshModuleWithObservedSpawn(modulePath, load) {
  const childProcess = require('node:child_process');
  const originalInstance = S.__require.cache[modulePath];
  const realSpawn = childProcess.spawn;
  const observations = [];
  // ONE control session per driver instance: `prepareSpawn` only rewrites the stdio of THIS driver's
  // own marker-bearing fixture code, and `attach` binds that child's extra pipes IMMEDIATELY -- before
  // the child is handed back to production, and before the existing passive observer.
  //
  // The attach is IDENTITY-GATED on the preparation: a command whose options were not rewritten by this
  // carrier (i.e. every ordinary command, INCLUDING one that declares extra pipes of its own) is never
  // read, line-framed or UTF-8-decoded by it. The passive observation below always runs, unchanged.
  const controls = S.createNativeControlSession();
  childProcess.spawn = (command, args, options) => {
    const preparedOptions = controls.prepareSpawn(command, args, options);
    const child = realSpawn(command, args, preparedOptions);
    if (preparedOptions !== options) controls.attach(child);
    observations.push(observeChild(child));
    return child;
  };
  try {
    delete S.__require.cache[modulePath];
    return { module: load(), observations, controls };
  } finally {
    childProcess.spawn = realSpawn;
    if (originalInstance) S.__require.cache[modulePath] = originalInstance;
    else delete S.__require.cache[modulePath];
  }
}


// LITERAL require specifiers on purpose: these are static require sites, never computed ones.
function freshLintParallelObservingSpawn() {
  return freshModuleWithObservedSpawn(S.__require.resolve('../tools/lint-parallel.js'), () => require('../../../tools/lint-parallel.js'));
}


function freshLintThenTestObservingSpawn() {
  return freshModuleWithObservedSpawn(S.__require.resolve('../tools/lint-then-test.js'), () => require('../../../tools/lint-then-test.js'));
}


// Retains a promise's settlement the moment it happens (no unhandled rejection, and a premature
// settlement is a recorded fact rather than something a case waits for).
function retainSettlement(promise) {
  const outcome = { settled: false, status: 'pending', value: undefined };
  promise.then(
    (value) => { outcome.settled = true; outcome.status = 'fulfilled'; outcome.value = value; },
    (error) => { outcome.settled = true; outcome.status = 'rejected'; outcome.value = error; },
  );
  return outcome;
}


// A staged wait that can never turn an EARLY terminal settlement into a timeout. Every stage's fact
// (the constructed owner, a child's own READY report, the owner's primary, the armed fault) is
// MONOTONIC, so either the stage is reached, or the entry point has ALREADY settled -- in which case
// the stage itself is the attributable failed ownership/progress assertion, naming the observed
// terminal status and code, instead of a bare waitFor timeout. Nothing is fabricated: an unwired
// source really reaches zero stages, and this says so.
async function waitForProgressOrTerminal(predicate, outcome, label) {
  await S.waitFor(() => Boolean(predicate()) || outcome.settled, { label: `${label} (or the entry point settling first)` });
  assert.ok(Boolean(predicate()) === true,
    `${label}: still unmet after the entry point settled (terminal status=${outcome.status}, `
    + `code=${outcome.value && outcome.value.code}, message=${outcome.value && outcome.value.message})`);
  return predicate();
}


// The DETACHED descendant that holds the inherited stdout open: it prepares its OWN fd-4 control
// channel FIRST and only then reports its OWN pid/readiness file and its readiness over Node IPC, so
// the leader's (and the test's) readiness gate proves the cooperative pipe path really exists -- no
// directory notification is involved anywhere. Being in its own process group, the pool's group
// SIGTERM cannot reach it -- only this test can release the held stdio.
function nativeDescendantSource({ readyFile, releaseFile }) {
  return [
    "const fs = require('node:fs');",
    // fd 4 is this descendant's OWN control channel: the leader hands its inherited fd 4 straight
    // through, so the release arrives over the pipe the parent already owns.
    S.controlSource(4),
    'function ready() {',
    `  fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, ready: true }));`,
    // Its readiness is reported to the LEADER over Node's real IPC -- never a directory notification.
    '  process.send({ ready: true, pid: process.pid }, (error) => {',
    '    if (error) { process.stderr.write("native-descendant:ipc-send:" + ((error && error.code) || (error && error.message)) + "\\n"); process.exit(1); }',
    '    process.disconnect();',
    '  });',
    '}',
    `watchControl(${JSON.stringify(releaseFile)}, () => process.exit(0), ready);`,
  ].join('\n');
}


// A REAL workload child that (a) reports its own pid, (b) optionally records that the pool's OWN
// cancellation policy reached it, (c) optionally spawns the DETACHED descendant above and waits for
// that descendant's ACTUAL Node IPC readiness message (validated against the descendant's own pid)
// before it exits, and (d) prepares its fd-3 control pipe before writing its READY report, then exits
// with the requested code -- immediately, or only once the test releases it over that pipe. Nothing
// here polls a timer, watches a directory or reaches into the pool's internals.
function nativeOrderingArgv({ pidFile, readyFile, exitCode, sigtermFile = null, releaseFile = null, descendantReadyFile = null, descendantReleaseFile = null }) {
  const lines = [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    S.WATCH_CONTROL_SOURCE,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid }));`,
  ];
  if (sigtermFile) lines.push(`process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(sigtermFile)}, 'SIGTERM'));`);
  lines.push(`function ready() { fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, ready: true })); }`);
  lines.push(`function leave() { process.exit(${exitCode}); }`);
  lines.push('function afterDescendant() {');
  lines.push(releaseFile
    // READY is written only once the release channel is prepared -- never before it.
    ? `  watchControl(${JSON.stringify(releaseFile)}, leave, ready);`
    : '  ready(); leave();');
  lines.push('}');
  if (descendantReleaseFile) {
    // The descendant inherits THIS child's own fd 4 (its control channel) and is given Node's real
    // IPC on fd 3, so its readiness is an actual IPC message -- never a directory notification.
    lines.push(`const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(nativeDescendantSource({ readyFile: descendantReadyFile, releaseFile: descendantReleaseFile }))}], { detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc', 4] });`);
    lines.push('let descendantReady = false;');
    lines.push("descendant.once('message', (message) => { if (!message || message.ready !== true || message.pid !== descendant.pid) { process.stderr.write('native-ordering:invalid-descendant-readiness\\n'); process.exit(1); } descendantReady = true; afterDescendant(); });");
    lines.push("descendant.once('error', (error) => { process.stderr.write('native-ordering:descendant-transport:' + ((error && error.code) || (error && error.message)) + '\\n'); process.exit(1); });");
    lines.push("descendant.once('exit', () => { if (!descendantReady) process.exit(1); });");
    // The descendant holds the only remaining duplicate of fd 4; this child's own copy is closed now.
    // The close is CONDITIONAL on a positive precondition: fd 4 must really be the prepared control
    // pipe (a socket/FIFO), so an ordinary or extended-stdio program can never have an unrelated
    // descriptor closed by this fixture. fd 4 is never read.
    lines.push('let ownControlFd4 = false;');
    lines.push('try { const stat = fs.fstatSync(4); ownControlFd4 = stat.isFIFO() || stat.isSocket(); } catch { /* no prepared fd 4 */ }');
    lines.push('if (ownControlFd4) { try { fs.closeSync(4); } catch { /* the descendant holds the only remaining duplicate */ } }');
    // The descendant must already be holding the inherited stdout before this child reports READY,
    // and this child waits for that actual message -- started immediately above, before any fallible
    // setup, exactly as the previous promise-free form did.
    lines.push('descendant.unref();');
  } else {
    lines.push('afterDescendant();');
  }
  return [process.execPath, '-e', lines.join('\n')];
}


// Drives the REAL runScript lifecycle with two REAL native children, so the ONE thing that differs
// between the two cases is WHEN the pool's cancellation reached the running child relative to that
// child's own terminal exit. The abort is the pool's own policy (the second loan's release refuses);
// the held child keeps its stdout open through a detached descendant until the test releases it, so
// the delayed stdio close is real and cooperative -- no fixed sleep, no performance assertion and no
// signal replacement of any kind.
async function runScriptOrderingCase({ terminalExitBeforeAbort }) {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const heldPidFile = path.join(tmpRoot, 'held-pid.json');
  const quickPidFile = path.join(tmpRoot, 'quick-pid.json');
  const heldReady = path.join(tmpRoot, 'held-ready.json');
  const quickReady = path.join(tmpRoot, 'quick-ready.json');
  const sigtermFile = path.join(tmpRoot, 'held-sigterm');
  const heldGo = path.join(tmpRoot, 'held-go');
  const quickGo = path.join(tmpRoot, 'quick-go');
  const stdioGo = path.join(tmpRoot, 'stdio-go');
  const descendantReady = path.join(tmpRoot, 'descendant-ready.json');
  let facts = null;
  let observations = [];
  let controls = null;
  let pool = null;
  let outcome = null;
  let held = null;
  let quick = null;
  let descendantPid = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const scripts = [
      // The HELD child: its own terminal exit can be made to land before or after the abort, and its
      // stdout stays open -- via the detached descendant -- until the test releases it.
      nativeOrderingArgv({
        pidFile: heldPidFile,
        readyFile: heldReady,
        sigtermFile,
        exitCode: 3,
        releaseFile: terminalExitBeforeAbort ? null : heldGo,
        descendantReadyFile: descendantReady,
        descendantReleaseFile: stdioGo,
      }),
      // The QUICK child: finishing it is what refuses the second loan's release, i.e. what triggers
      // the pool's own cancellation -- and the test decides when that happens.
      nativeOrderingArgv({ pidFile: quickPidFile, readyFile: quickReady, exitCode: 0, releaseFile: quickGo }),
    ];
    const injected = freshLintParallelObservingSpawn();
    observations = injected.observations;
    // ONE control session for both scripts: the held child owns fd 3 and passes fd 4 to its detached
    // descendant, so this test really releases the descendant (not the leader) through the carrier.
    controls = injected.controls;
    facts = instrumentedLintOwner({ world, state, armAt: { release: 2 }, aliveChildren: () => S.openChildCount(observations) });
    // instrumentedLintOwner only CONSTRUCTS the owner when its factory is invoked, and this case
    // drives runPool directly, so the factory has to be invoked here: without it `facts.owner` would
    // be null, no workload would ever spawn and both gates would time out instead of showing a
    // causal failure.
    facts.create({ descriptor: world.descriptor, owner: { pid: process.pid, ppid: process.ppid } });
    assert.equal(facts.factoryCalls.length, 1, 'exactly ONE owner is constructed for the ordering case');
    assert.ok(facts.owner, 'the owner the pool borrows from really exists');
    pool = injected.module.runPool(scripts, tmpRoot, 2, {
      delegatedOwner: facts.owner,
      acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
    });
    outcome = retainSettlement(pool);

    // Readiness gates FIRST, and each child is identified by the pid it reported about ITSELF --
    // never by spawn order and never by "some child exited" (the quick child exits first in the
    // abort-first branch, so that predicate would not prove the held child exited at all).
    await S.waitFor(() => observations.length === 2, { label: 'both native scripts to be really spawned' });
    await S.waitFor(() => fs.existsSync(heldReady), { label: "the held child's READY report" });
    await S.waitFor(() => fs.existsSync(quickReady), { label: "the quick child's READY report" });
    held = observationForPid(observations, readReportedPid(heldPidFile));
    quick = observationForPid(observations, readReportedPid(quickPidFile));
    assert.ok(held && quick && held !== quick, 'each child reported its own distinct pid');

    if (terminalExitBeforeAbort) {
      // The held child's OWN terminal exit is observed while nothing is cancelled; its stdio close
      // can only arrive after the abort, because the detached descendant still holds the pipe.
      await S.waitFor(() => held.exited, { label: "the held child's own terminal exit" });
      // ATTRIBUTION FENCE, before the descendant is ever released: the leader's own terminal exit was
      // observed, its OWN fd-3 control pipe really reached CLOSED, the descendant's fd-4 channel is
      // still OPEN, and the overall stdio close is still false. The fd-3 close is awaited on the
      // carrier's own observation (no synchronous ordering between native exit and stream close is
      // asserted), and a leader exit on its own is NEVER read as proof that the descendant's fd-4
      // channel closed.
      const leaderFd3 = controls.facts.channels.find((channel) => channel.pid === held.pid && channel.index === 3);
      const descendantFd4 = controls.facts.channels.find((channel) => channel.pid === held.pid && channel.index === 4);
      assert.ok(leaderFd3 && descendantFd4, 'the carrier holds both of the held child\'s prepared control channels');
      await S.waitFor(() => leaderFd3.closed === true, { label: "the leader's own fd-3 control pipe to be CLOSED" });
      assert.equal(leaderFd3.closed, true, "the leader's own fd-3 control pipe really closed");
      assert.equal(descendantFd4.closed, false, "the descendant's fd-4 channel is still OPEN after the leader exited");
      assert.equal(held.closed, false, 'and the overall child stdio close is still false');
      await S.waitFor(() => fs.existsSync(descendantReady), { label: "the detached descendant's OWN readiness report" });
      descendantPid = readReportedPid(descendantReady);
      assert.equal(held.closed, false, 'its stdio is still held open by the detached descendant');
      controls.signal(quickGo);
      // The quick child's release is the pool's abort trigger; the held child's stdio cannot have
      // closed yet, because the descendant is still holding the pipe open.
      await S.waitFor(() => facts.releases.length >= 1, { label: 'the refused second release' });
      assert.equal(outcome.settled, false, 'the pool may not settle while the held child still holds its stdio');
      assert.equal(held.closed, false, 'nor may the held child have reached its close yet');
      controls.signal(stdioGo);
    } else {
      // The cancellation lands FIRST: the still-running child records it and only exits afterwards.
      controls.signal(quickGo);
      await S.waitFor(() => fs.existsSync(sigtermFile), { label: "the pool's cancellation to reach the held child" });
      assert.equal(held.closed, false, 'the held child has not closed while it records the cancellation');
      assert.equal(outcome.settled, false, 'the pool may not settle while the held child still runs');
      controls.signal(heldGo);
      await S.waitFor(() => held.exited, { label: "the held child's own terminal exit" });
      await S.waitFor(() => fs.existsSync(descendantReady), { label: "the detached descendant's OWN readiness report" });
      descendantPid = readReportedPid(descendantReady);
      assert.equal(held.closed, false, 'its stdio is still held open -- the close can only come after the descendant is released');
      controls.signal(stdioGo);
    }
    await S.waitFor(() => quick.exited, { label: "the quick child's own terminal exit" });
    assert.equal(held.exited, true, "the HELD child's own terminal exit was observed, never inferred from 'some child exited'");
  } catch (error) {
    // OBSERVATION ONLY, on the failure path: one fixed-prefix stderr line with the primitive facts
    // observed at the failing control (which files the fixture actually produced, what the real
    // children reported about themselves, and what the owner saw). It runs BEFORE the cleanup below,
    // chooses nothing, writes no control file, and the EXACT original error is rethrown untouched.
    emitSpawnOrderingDiagnostic({
      label: terminalExitBeforeAbort
        ? 'L1 ordering: terminal-exit-before-abort'
        : 'L1 ordering: abort-before-terminal-exit',
      outcome,
      state,
      facts,
      observations,
      files: [heldPidFile, quickPidFile, heldReady, quickReady, descendantReady, heldGo, quickGo, stdioGo, sigtermFile],
    });
    throw error;
  } finally {
    // Release every cooperative hold BEFORE awaiting anything, then join the pool outcome and every
    // cached real close -- a RED run must never leave a native child, nor the detached descendant,
    // alive.
    for (const controlFile of [heldGo, quickGo, stdioGo]) {
      try { controls.signal(controlFile); } catch { /* the private world may already be gone */ }
    }
    if (pool) await pool.catch(() => {});
    await Promise.allSettled(observations.map((observation) => observation.close));
    if (!Number.isInteger(descendantPid)) descendantPid = readReportedPid(descendantReady);
    if (Number.isInteger(descendantPid)) {
      await assertGoneByEsrch(descendantPid, 'the recorded detached descendant to be really gone (positive ESRCH)');
    }
    drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // Reached only when the body succeeded: the fixture's own positive proof, so a cleanup failure can
  // never replace the run's error nor skip world removal above.
  assert.equal(observations.length, 2, 'exactly two native workloads ran');
  assert.equal(S.openChildCount(observations), 0, 'both native children really closed: their own close events were observed');
  // The carrier is only "drained" once every attached channel was really closed by its own native
  // peer and no protocol error was observed -- asserted strictly AFTER the joins above.
  await waitForControlDrain(controls, 'L1 lint pool ordering');
  assert.equal(facts.factoryCalls.length, 1, 'ONE owner for the whole lifecycle -- no replacement manager is ever constructed');
  assert.equal(facts.originReleases.length, 2, 'both real loan handles were retained');
  assert.equal(facts.releases.length, 2 * facts.originReleases.length,
    'both refused loans had an initial attempt and exactly one bounded post-join retry');
  assert.ok(facts.releases.every((heldWhileReleased) => heldWhileReleased >= 1), 'every release happened while its own loan was held');
  if (terminalExitBeforeAbort) {
    // A POSITIVELY independent native failure with every actual
    // result available keeps the unchanged complete native array, whatever the secondary cleanup did.
    assert.equal(outcome.status, 'fulfilled',
      `a proven independent native failure keeps the unchanged complete array (observed ${outcome.status}: ${outcome.value && (outcome.value.code || outcome.value.message)})`);
    assert.equal(Array.isArray(outcome.value), true, 'the public complete-array API is unchanged');
    assert.equal(outcome.value.length, 2, 'both real results are present -- never sparse');
    // The statuses are derived from EACH CHILD'S OWN OBSERVED TERMINAL FACT, never from a nominal wish.
    const observedStatuses = observations.map((observation) => (observation.exitCode === null ? 1 : observation.exitCode)).sort((a, b) => a - b);
    assert.deepEqual(outcome.value.map((result) => result.status).slice().sort((a, b) => a - b), observedStatuses,
      'each result reports its own real native terminal code');
    assert.notEqual(outcome.value && outcome.value.code, CODE_GUARD_CLEANUP, 'and never becomes the guard-uncertainty failure');
  } else {
    // A status whose terminal exit was observed only AFTER this pool's own cancellation is NOT an
    // independent native failure, so the raw release refusal is the fixed release-cleanup admission code.
    assert.equal(outcome.status, 'rejected',
      `a cancelled-before-native result is not an independent failure (observed ${outcome.status})`);
    assert.equal(outcome.value && outcome.value.code, 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP',
      `the fixed release-cleanup admission code (observed ${outcome.value && outcome.value.code}: ${outcome.value && outcome.value.message})`);
    assert.equal(outcome.value.message, 'lint-parallel: logical reservation cleanup is unverified');
  }
  return { heldExited: held.exited, quickExited: quick.exited, heldExitCode: held.exitCode };
}


// The two concrete runScript registry edges are exercised in an ISOLATED private
// driver process: the frozen behaviour is "the exact primary still rejects, but only after the REAL
// child closed", and a RED run is expected to throw INSIDE a child/registry callback, so it must not
// be able to contaminate this test process. The driver wraps the REAL spawn (real child, real exit,
// real close), attaches each child's close observer immediately, captures the close state AT
// SETTLEMENT (before any cleanup join), prints ONE JSON line and then exits NATURALLY -- never
// process.exit, and never a signal kill of the tiny child, which exits itself.
function runScriptRegistryEdgeDriver({ mode, modulePath, workDir }) {
  const driverFile = path.join(workDir, `registry-edge-${mode}.cjs`);
  fs.writeFileSync(driverFile, `'use strict';
const childProcess = require('node:child_process');
const [modeArg, moduleArg, workDirArg] = process.argv.slice(2);
const frozen = Object.freeze(Object.assign(new Error('registry edge refusal'), { code: 'TEST_RESOURCE_REGISTRY_EDGE' }));
const observations = [];
const uncaught = [];
// Driver-ONLY: an old callback escape is captured here instead of escaping into the test process.
// It never rethrows, so the witness below can still be written.
process.on('uncaughtException', (error) => { uncaught.push(error); });
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = realSpawn(...args);
  const observation = { pid: child.pid, closed: false };
  // The REAL terminal event, attached the moment the child exists -- never inferred from exitCode.
  observation.close = new Promise((resolve) => { child.once('close', () => { observation.closed = true; resolve(); }); });
  child.once('error', () => {});
  observations.push(observation);
  return child;
};
const { runScript } = require(moduleArg);
const registry = modeArg === 'mark'
  ? { register() {}, markSpawned() { throw frozen; }, finish() {} }
  : { register() {}, markSpawned() {}, finish() { throw frozen; } };
let reported = false;
const report = (value) => { if (reported) return; reported = true; process.stdout.write(JSON.stringify(value)); };
const childrenClosed = () => observations.length > 0 && observations.every((observation) => observation.closed);
const uncaughtMessage = () => (uncaught.length ? String((uncaught[0] && uncaught[0].message) || uncaught[0]) : null);
// A once-only witness for the case where the promise never settles at all. It can only fire once
// every actual child handle has drained, because a live child keeps the event loop alive.
process.on('beforeExit', () => {
  report({ settled: 'unsettled', childCount: observations.length, childrenClosed: childrenClosed(), uncaught: uncaughtMessage() });
});
const settle = async (state, error, result = null) => {
  // Captured AT SETTLEMENT, BEFORE any cleanup join: was the real child already closed when the
  // promise settled?
  const closedAtSettlement = childrenClosed();
  await Promise.all(observations.map((observation) => observation.close));
  report({
    settled: state,
    status: result ? result.status : null,
    identityMatches: error === frozen,
    code: error && error.code ? error.code : null,
    closedAtSettlement,
    childCount: observations.length,
    childrenClosed: childrenClosed(),
    uncaught: uncaughtMessage(),
  });
};
runScript([process.execPath, '-e', 'process.exit(7)'], workDirArg, { registry, registryEntry: { id: 'edge' } }).then(
  (result) => settle('fulfilled', null, result),
  (error) => settle('rejected', error),
);
`);
  return S.spawnSync(process.execPath, [driverFile, mode, modulePath, workDir], { encoding: 'utf8', cwd: workDir });
}

// A TEST-ONLY cancellation channel for the ACTUAL owner's acquisitions. The production contract is
// unchanged -- the caller still passes ITS OWN signal into the same public `acquire` -- but the fixture
// links that signal to its own controller (with correct listener cleanup) so a case can rescue a queued
// borrow that a partial implementation never cancels, WITHOUT a production option, a process kill or a
// sleep. No AbortError is fabricated: the owner's own rejection is passed through untouched.
function fixtureAcquireChannel(owner) {
  const controller = new AbortController();
  const waits = [];
  const realAcquire = owner.acquire;
  owner.acquire = async (options = {}) => {
    const callerSignal = options.signal;
    const onCallerAbort = () => { controller.abort(); };
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const wait = { settled: false, error: null };
    waits.push(wait);
    try {
      return await realAcquire({ ...options, signal: controller.signal });
    } catch (error) {
      wait.error = error;
      throw error;
    } finally {
      wait.settled = true;
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
  };
  return { waits, cancelAll: () => { if (!controller.signal.aborted) controller.abort(); } };
}


// ONE reusable ONE-SLOT QUEUED fixture shared by the pair and pool native-FAIL / native-PASS cells.
// The world has exactly ONE slot, so the sibling command/script genuinely QUEUES through the ACTUAL
// owner while the first one holds it. `firstExitCode` is the real native exit of the command that
// takes the slot, and the guard fault arms at ITS release -- so the independent child fact is always
// established BEFORE this pair/pool's own cancellation, and no scheduling accident can decide the
// oracle. `healOnRetry` makes the SAME handle's second call heal the fault, so the bounded retry
// really completes and the strict close can be observed.
async function queuedSiblingCase({ kind, firstExitCode, healOnRetry = false }) {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const records = [];
  const observed = { state, facts: null, observations: [], channel: null, entry: null, outcome: null };
  let bodyError = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const injected = kind === 'pair' ? freshLintThenTestObservingSpawn() : freshLintParallelObservingSpawn();
    observed.observations = injected.observations;
    const facts = instrumentedLintOwner({
      world,
      state,
      armAt: { release: 1 },
      aliveChildren: () => S.openChildCount(observed.observations),
      // Real-time ORDER witness, evaluated INSIDE the faulted release and BEFORE the guard is
      // consulted, so "the child's own terminal fact was already latched" is recorded, not inferred.
      orderProbe: () => observed.observations.map((o) => (o.exited ? `exited:${o.exitCode}` : 'running')),
    });
    observed.facts = facts;
    records.push({ facts, state, dir: tmpRoot });
    // Fixture layers, innermost first: the heal-on-second-call wrapper sits UNDER the channel, so the
    // channel still sees (and can rescue) the production's own `acquire` call.
    const instrument = (owner) => {
      if (healOnRetry) {
        const inner = owner.acquire;
        owner.acquire = async (options) => {
          const held = await inner(options);
          const origin = held.release;
          let calls = 0;
          held.release = () => {
            calls += 1;
            if (calls === 2) { state.pending = false; state.healed = true; }
            return origin();
          };
          return held;
        };
      }
      observed.channel = fixtureAcquireChannel(owner);
    };
    if (kind === 'pair') {
      observed.entry = injected.module.runLintThenTests({
        lintCommand: lintStubCommand(tmpRoot, 'l2-queued-lint', firstExitCode).argv,
        testCommand: lintStubCommand(tmpRoot, 'l2-queued-test', 0).argv,
        cwd: tmpRoot,
        env: killedBundle.wrapperEnv(tmpRoot, S.encodeDescriptor(world.descriptor)),
        stdio: 'pipe',
        createDelegatedBroker: (options) => {
          const owner = facts.create(options);
          instrument(owner);
          return owner;
        },
      });
    } else {
      const owner = facts.create({ descriptor: world.descriptor, owner: { pid: process.pid, ppid: process.ppid } });
      instrument(owner);
      observed.entry = injected.module.runPool(
        [
          withPrivate.lintScriptArgv(path.join(tmpRoot, 'l2-queued-first.marker'), firstExitCode),
          withPrivate.lintScriptArgv(path.join(tmpRoot, 'l2-queued-sibling.marker'), 0),
        ],
        tmpRoot,
        2,
        {
          delegatedOwner: owner,
          acquireLease: async ({ signal }) => owner.acquire({ resource: { cpuSlots: 1 }, signal }),
        },
      );
    }
    observed.outcome = retainSettlement(observed.entry);
    // CONDITION waits, never a bare join: a partial implementation that never cancels the queued
    // sibling fails here attributably instead of hanging the file, and the finally still rescues it.
    await S.waitFor(() => facts.acquires.length >= 2, { label: `${kind}: both commands to reach the owner for a loan` });
    await S.waitFor(() => facts.refusals.length >= 1, { label: `${kind}: the ACTUAL release refusal` });
    await waitForProgressOrTerminal(
      () => facts.acquireErrors.some((entry) => entry.aborted === true),
      observed.outcome,
      `${kind}: the caller's own cancellation to reach the queued sibling`,
    );
    await observed.entry.catch(() => {});
  } catch (error) {
    bodyError = error;
  } finally {
    // Rescue the fixture's OWN waits FIRST, then join the entry point and every real child close, and
    // only then verify the drain. A failed join is never suppressed into a world deletion.
    observed.channel?.cancelAll();
    if (observed.entry) await observed.entry.catch(() => {});
    await Promise.allSettled(observed.observations.map((observation) => observation.close));
    const { unverified } = drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`L2 queued cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((entry) => entry.dir).join(', ')}${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (bodyError) throw bodyError;
  return observed;
}
exports.observeChild = observeChild;
exports.emitSpawnOrderingDiagnostic = emitSpawnOrderingDiagnostic;
exports.waitForControlDrain = waitForControlDrain;
exports.readReportedPid = readReportedPid;
exports.observationForPid = observationForPid;
exports.assertGoneByEsrch = assertGoneByEsrch;
exports.writeLintChain = writeLintChain;
exports.lintGuard = lintGuard;
exports.instrumentedLintOwner = instrumentedLintOwner;
exports.drainLintOwner = drainLintOwner;
exports.drainOwnersVerified = drainOwnersVerified;
exports.lintStubCommand = lintStubCommand;
exports.freshModuleWithObservedSpawn = freshModuleWithObservedSpawn;
exports.freshLintParallelObservingSpawn = freshLintParallelObservingSpawn;
exports.freshLintThenTestObservingSpawn = freshLintThenTestObservingSpawn;
exports.retainSettlement = retainSettlement;
exports.waitForProgressOrTerminal = waitForProgressOrTerminal;
exports.nativeDescendantSource = nativeDescendantSource;
exports.nativeOrderingArgv = nativeOrderingArgv;
exports.runScriptOrderingCase = runScriptOrderingCase;
exports.runScriptRegistryEdgeDriver = runScriptRegistryEdgeDriver;
exports.fixtureAcquireChannel = fixtureAcquireChannel;
exports.queuedSiblingCase = queuedSiblingCase;

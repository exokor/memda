'use strict';
const S = require('../state');
const killedBundle = require('./01-killed-bundle');
const pwaitFor = require('./03-wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');




// ===========================================================================
// L2 callers — ROOT PHYSICAL regressions (no delegated owner) and the preserved pair cancellation
// policy. The new native-complete/native-incomplete precedence belongs to an ACTUAL delegated owner
// ONLY; a root physical cleanup failure keeps its legacy ordinary outcome even when a REAL child
// exited 7. All children are real, all handles are real grants from a PRIVATE physical world, and
// every origin handle is retained before the fixture fault so teardown releases the exact same claim
// only after every real close.
// ===========================================================================

// The deterministic idle seam HostSlotBroker already accepts (same shape as
// tests/lint-parallel.test.js's alwaysIdleOptions): a monotonic idle counter, so a capacity-2 PRIVATE
// physical broker can admit two leases without sampling the real host. A fresh sampler per call.
function alwaysIdleBrokerOptions() {
  let idle = 0;
  return {
    sampleMs: 1,
    admitIdleCores: 1,
    cpus: () => { idle += 1000; return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }]; },
  };
}


// Retains the ORIGIN release of a REAL acquired public physical handle BEFORE any fixture fault can run,
// then answers exactly ONE raw fault (literal false, or an exact frozen sentinel thrown). No handle is
// fabricated and no claim is released while a live child still holds it.
function wrapPhysicalHandleFault(held, mode, sentinel) {
  const origin = held.release.bind(held);
  const state = { faulted: false, calls: 0 };
  held.release = () => {
    state.calls += 1;
    if (!state.faulted && mode) {
      state.faulted = true;
      if (mode === 'throw') throw sentinel;
      return false;
    }
    return origin();
  };
  return state;
}


// Releases every exact ORIGIN handle a fixture wrapped, so the private world can be inspected.
function releaseOriginHandles(origins) {
  for (const origin of origins) { try { origin(); } catch { /* the world is verified separately */ } }
}


function assertPrivateWorldDrained(broker, label, tmpRoot) {
  const live = broker ? S.HostSlotBroker.inspect(broker.dir).filter((row) => row.alive) : [];
  if (live.length > 0) {
    throw new Error(`${label}: ${live.length} physical claim(s) are still live; world retained: ${tmpRoot}`);
  }
}

// The adapter under test is loaded FRESH behind a temporarily substituted delegation export: the
// current source destructures `DelegatedSlotBroker` at module load, so this is the only way to
// capture the instance an adapter that IGNORES `createDelegatedBroker` really built. The capture is
// cleanup insurance ONLY -- every case also asserts the factory it passed was invoked exactly once
// and that the owner it returned is the one the run used, so a captured fallback never passes.
// `nativeGuard: true` is requested EXPLICITLY by the ONE legacy native-positive case; every other
// case injects the reviewed pure guard seam, because production's default backend is the native
// sqlite-backed guard.
function loadAdapterWithCapturedOwner({ nativeGuard = false } = {}) {
  const adapterKey = S.ADAPTER_MODULE_PATH;
  const delegationKey = S.DELEGATION_MODULE_PATH;
  const delegationModule = S.__require.cache[delegationKey];
  assert.ok(delegationModule, 'the delegation module is already loaded by this file');
  const exportDescriptor = Object.getOwnPropertyDescriptor(delegationModule.exports, 'DelegatedSlotBroker');
  assert.ok(exportDescriptor && typeof exportDescriptor.value === 'function',
    'the delegation module really exports the DelegatedSlotBroker class');
  const previousAdapterEntry = S.__require.cache[adapterKey] || null;
  const entries = [];
  class CapturingDelegatedSlotBroker extends exportDescriptor.value {
    constructor(options = {}) {
      super(nativeGuard ? options : { mutationGuardFactory: S.createPureLogicalMutationGuard, ...options });
      // Recorded IMMEDIATELY after super returns: the ACTUAL owner, the REAL methods saved BEFORE
      // any wrapper is installed, and the exact public release handles its own acquire hands out.
      const entry = {
        owner: this,
        releases: [],
        real: {
          retryFailedBorrows: this.retryFailedBorrows.bind(this),
          close: this.close.bind(this),
          snapshotRecovery: this.snapshotRecovery.bind(this),
        },
      };
      entries.push(entry);
      const realAcquire = this.acquire.bind(this);
      entry.real.acquire = realAcquire;
      this.acquire = async (...args) => {
        const grant = await realAcquire(...args);
        // The EXACT public release handle, captured BEFORE the adapter can see the grant.
        if (typeof grant?.release === 'function' && !entry.releases.includes(grant.release)) entry.releases.push(grant.release);
        return grant;
      };
    }
  }
  Object.defineProperty(delegationModule.exports, 'DelegatedSlotBroker', { ...exportDescriptor, value: CapturingDelegatedSlotBroker });
  delete S.__require.cache[adapterKey];
  let adapterModule;
  try {
    // LITERAL specifier on purpose: this stays a static require site, while `adapterKey` is
    // still used only for the exact cache-key save/restore around it.
    adapterModule = require('../../../tools/test-runner-adapter');
  } finally {
    // SYNCHRONOUS restore, before the run is invoked or awaited: nothing outside this loader ever
    // observes the substituted export or the extra cache entry.
    Object.defineProperty(delegationModule.exports, 'DelegatedSlotBroker', exportDescriptor);
    if (previousAdapterEntry) S.__require.cache[adapterKey] = previousAdapterEntry;
    else delete S.__require.cache[adapterKey];
  }
  assert.equal(typeof adapterModule.runProjectTestFiles, 'function', 'the fresh adapter module exports runProjectTestFiles');
  return { runProjectTestFiles: adapterModule.runProjectTestFiles, entries };
}


// A private adapter world: the SAME hand-written V2 authority `wrapperWorld` builds, plus the
// fixture test project the adapter runs. `wrapperWorld`'s owner.json records are written by hand --
// a deliberately fabricated fixture, never a real HostSlotBroker grant.
function adapterWorld(tmpRoot, { slots = [0, 1], memoryBytes = 512 * S.MiB, files = {} } = {}) {
  const world = killedBundle.wrapperWorld(path.join(tmpRoot, 'world'), { slots, memoryBytes });
  const project = path.join(tmpRoot, 'proj');
  const testsDir = path.join(project, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(testsDir, name), body);
  return { ...world, project, testsDir };
}

// PRIVATE broker dir / run root / result / ledger paths: a fixture run must never write into the
// host-wide broker directory, the real cache or the global flaky store.
function adapterPaths(tmpRoot, { run = 1 } = {}) {
  return {
    brokerDir: path.join(tmpRoot, 'broker'),
    runRoot: path.join(tmpRoot, 'run', String(run)),
    resultPath: path.join(tmpRoot, 'results', `result-${run}.json`),
    timingsPath: path.join(tmpRoot, 'results', `timings-${run}.json`),
    flakyLedgerPath: path.join(tmpRoot, 'results', `flaky-${run}.jsonl`),
    streaksPath: path.join(tmpRoot, 'results', `streaks-${run}.json`),
    quarantinePath: path.join(tmpRoot, 'proj', 'tests', 'quarantine.json'),
    groupConfigPath: path.join(tmpRoot, 'proj', 'tests', 'test-groups.json'),
  };
}

// A PRIVATE base env on purpose: no ambient CTM_TEST_* authority, no parent-process registry and no
// inherited broker context (the wrapper fixtures above strip the same variables, see wrapperEnv).
function adapterBaseEnv({ reservation, brokerDir }) {
  return { PATH: process.env.PATH, CTM_TEST_BROKER_DIR: brokerDir, [S.DESCRIPTOR_ENV]: reservation };
}

// One adapter run against one private world. The promise is captured IMMEDIATELY with a handler
// attached, so an early rejection is a recorded fact instead of an unhandled rejection.
function startAdapterRun(runProjectTestFiles, options) {
  const outcome = { settled: false, result: null, error: null };
  const run = runProjectTestFiles(options).then(
    (result) => { outcome.settled = true; outcome.result = result; return result; },
    (error) => { outcome.settled = true; outcome.error = error; throw error; },
  );
  run.catch(() => { /* the terminal join owns the rejection */ });
  return { run, outcome };
}


// Controlled workload children for the adapter cases. Every child is a REAL EventEmitter with real
// TAP bytes and a real terminal 'close', settled by a real next-tick signal -- never a wall-clock
// wait. `resultFor(label)` decides the exact fixture result, so a FAIL cell really exits 1 with one
// `not ok`. `openLabels()` means NOT-YET-CLOSED: a child leaves the open set when its 'close' really
// fired, never when it was merely queued for settlement. `holdFor` keeps a child live until the
// test (or `drain()`) settles it.
function makeControlledChildFactory({ resultFor = () => ({ code: 0, tap: S.CLEAN_TAP }), holdFor = () => false, onSpawn = null } = {}) {
  const facts = { labels: [], settled: [], closed: [] };
  const children = [];
  const open = new Map();
  const state = { draining: false };
  const settleChild = (child, override = null) => {
    if (child.__settled) return;
    child.__settled = true;
    const base = resultFor(child.__label);
    const result = { code: base.code, tap: base.tap, ...(override || {}) };
    facts.settled.push({ label: child.__label, code: result.code, signal: result.signal || null });
    child.stdout.emit('data', Buffer.from(result.tap));
    process.nextTick(() => {
      child.exitCode = result.code === undefined ? base.code : result.code;
      child.signalCode = result.signal || null;
      child.emit('close', child.exitCode, child.signalCode);
      facts.closed.push(child.__label);
      child.__closedFlag = true;
      open.delete(child);
      child.__closedResolve();
    });
  };
  const spawnImpl = (command, args) => {
    const label = String(args[args.length - 1] || '');
    const child = new S.EventEmitter();
    // SAFETY: a FABRICATED pid must never be signallable. Pinned Node v25.2.1
    // validates `pid == (pid | 0)` in lib/internal/process/per_thread.js (lines 235-259) and throws
    // ERR_INVALID_ARG_TYPE BEFORE process._kill, so a value outside signed 32-bit cannot reach the
    // kernel: safeKillTree catches that validation failure and falls back to this virtual child.kill,
    // preserving the abort lifecycle without kernel signalling. NOT NaN -- safeKillTree rejects NaN
    // BEFORE its child.kill fallback, which would hang the fixture's abort lifecycle instead.
    child.pid = Number.MAX_SAFE_INTEGER - facts.labels.length;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new S.EventEmitter();
    child.stderr = new S.EventEmitter();
    child.__label = label;
    child.__settled = false;
    child.__closedFlag = false;
    child.__closed = new Promise((resolve) => { child.__closedResolve = resolve; });
    // The launcher's terminate path (abort/timeout) reaches a child as a signal, so the controlled
    // child really terminates on it instead of holding a suite open.
    child.kill = (signal) => { settleChild(child, { code: null, signal: signal || 'SIGKILL' }); return true; };
    facts.labels.push(label);
    children.push(child);
    open.set(child, label);
    onSpawn?.(label, child);
    if (state.draining || !holdFor(label)) process.nextTick(() => settleChild(child));
    return child;
  };
  return {
    spawnImpl,
    facts,
    openLabels: () => [...open.values()],
    release(match, override = null) {
      for (const child of [...open.keys()]) {
        if (typeof match === 'function' ? match(child.__label) : child.__label === match) settleChild(child, override);
      }
    },
    // Drain mode is enabled at the START of cleanup, BEFORE the run is joined: it settles BOTH the
    // children that exist now and any child created AFTER an early RED assertion, so a missing seam
    // can never leave the suite waiting on nobody.
    drain() {
      state.draining = true;
      for (const child of [...open.keys()]) settleChild(child);
    },
    // Join every controlled child's REAL terminal close, including any created after this call began.
    async joinAll() {
      for (;;) {
        const pending = children.filter((child) => !child.__closedFlag);
        if (!pending.length) return;
        await Promise.all(pending.map((child) => child.__closed));
      }
    },
  };
}


// One small TEST-local adapter wrapper around the EXISTING instrumentedLintOwner/lintGuard fixture.
// It adds only ADDITIVE observations the adapter cases need (the controlled children still open when
// retry/close ran -- built into instrumentedLintOwner via `aliveChildren` -- and a saved REAL
// live-summary reader), and publishes the entry records the cleanup contract drains.
function adapterOwnerFixture({ world, state, fsImpl = fs, readyMarker = null, armAt = null, healAtRetry = false, markerDir = null, openChildren = () => 0 }) {
  const facts = pwaitFor.instrumentedLintOwner({ world, state, fsImpl, readyMarker, armAt, healAtRetry, markerDir, aliveChildren: openChildren });
  const entries = [];
  const create = (options) => {
    const before = facts.owners.length;
    const owner = facts.create(options);
    const added = facts.owners.slice(before);
    for (const produced of added) {
      entries.push({
        owner: produced,
        // The SAME public handles this owner handed out (shared list, so a later acquisition is
        // still drained); the owner's own wrappers are never used for teardown.
        releases: facts.originReleases,
        real: {
          retryFailedBorrows: facts.realRetry,
          close: facts.realClose,
          // Saved BEFORE any case-installed observation wrapper, so healed verification reads the
          // REAL summary rather than a permanently poisoned one.
          snapshotRecovery: produced.snapshotRecovery.bind(produced),
        },
      });
    }
    return owner;
  };
  return { create, facts, entries };
}

// The owner entries a case must drain: the owners its factory produced plus -- never as passing
// proof, only so a RED run whose adapter IGNORED the factory is still drainable -- every capture the
// substituted export recorded. Duplicated identities are dropped locally.
function adapterEntryRecords({ entries = [], captures = [] }) {
  const seen = new Set();
  const records = [];
  for (const entry of entries) {
    if (seen.has(entry.owner)) continue;
    seen.add(entry.owner);
    records.push(entry);
  }
  for (const entry of captures) {
    if (seen.has(entry.owner)) continue;
    seen.add(entry.owner);
    records.push(entry);
  }
  return records;
}


// ONE test-local per-world cleanup, and the ONLY place a private world is removed. The order is the
// contract: drain mode FIRST (existing AND future controlled children), join the adapter run and
// every controlled child's real close, heal/restore every fixture fault, release the SAME public
// handles, run the saved REAL retry/close and read the REAL live summary -- and remove the world only
// when that proof is POSITIVELY clean. Anything unverified RETAINS the world and fails cleanup, so an
// outer finally can never recursively delete a world under a live owner.
async function cleanupAdapterWorld({ dir, run, factory, entries, guardState = null, restoreFaults = null }) {
  if (factory) factory.drain();
  let runError = null;
  if (run) { try { await run; } catch (error) { runError = error; } }
  if (factory) await factory.joinAll();
  if (guardState) { guardState.pending = false; guardState.faultArmed = false; guardState.healed = true; }
  if (restoreFaults) { try { restoreFaults(); } catch { /* verified below */ } }
  // The owner set is enumerated ONLY HERE -- after drain mode, the run join and the child
  // join -- so an owner (factory-produced or fallback-captured) that the run created late is still
  // drained. An eagerly captured early array is never the proof.
  const resolvedEntries = typeof entries === 'function' ? entries() : (entries || []);
  const unverified = [];
  for (const entry of resolvedEntries) {
    for (const release of entry.releases || []) { try { release(); } catch { /* verified below */ } }
    try { entry.real?.retryFailedBorrows?.(); } catch { /* verified below */ }
    let close = null;
    try { close = entry.real?.close?.(); } catch { close = null; }
    let summary = null;
    try { summary = entry.real?.snapshotRecovery?.(); } catch { summary = null; }
    const closed = Boolean(close) && close.ok === true;
    const clean = Boolean(summary) && summary.ok === true && summary.guardPending === false
      && Array.isArray(summary.pending) && summary.pending.length === 0;
    if (!closed || !clean) unverified.push({ dir, owner: entry.owner, close, summary });
  }
  if (unverified.length) {
    throw new Error(`L1 adapter cleanup: ${unverified.length} owner(s) in ${dir} could not be positively drained; world retained`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { runError };
}

// Runs every world's cleanup, then -- only when ALL of them proved closure -- removes the shared
// temporary root. A retained world is reported, never deleted.
async function cleanupAdapterWorlds(tmpRoot, worlds) {
  const failures = [];
  for (const world of worlds) {
    try { await cleanupAdapterWorld(world); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}




// --- Cache-authority fixture: ONE private COPIED-runtime Git world, driven by ONE generated driver
// process. The workspace tooling root intentionally cannot cache a foreign Git fixture (a digest's
// toolchain identity must OWN the tree it resolves), so the driver loads THAT root's adapter. It is
// generated into the artifacts directory -- never a new tracked file or helper -- and it inherits a
// fully private Git authority: every ambient GIT_* key is removed from a COPIED env before its own
// HOME, config files, template dir and empty hooksPath are set, and the process owns its private
// XDG_CACHE_HOME (the real result cache reads PROCESS env, not the adapter's baseEnv).
function privateGitEnv(artifacts) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) env[key] = value;
  for (const key of ['CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_PROTOCOL_VERSION', S.PARENT_PROCESS_REGISTRY_ENV, 'NODE_TEST_CONTEXT', S.DESCRIPTOR_ENV]) delete env[key];
  env.HOME = path.join(artifacts, 'home');
  env.XDG_CACHE_HOME = path.join(artifacts, 'cache');
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_SYSTEM = '/dev/null';
  env.GIT_TEMPLATE_DIR = path.join(artifacts, 'git-template');
  env.GIT_CONFIG_COUNT = '1';
  env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
  env.GIT_CONFIG_VALUE_0 = path.join(artifacts, 'empty-hooks');
  env.NODE_OPTIONS = '';
  for (const dir of [env.HOME, env.XDG_CACHE_HOME, env.GIT_TEMPLATE_DIR, env.GIT_CONFIG_VALUE_0]) fs.mkdirSync(dir, { recursive: true });
  return env;
}


// The ONE generated driver. It owns the five sequential attempts, the ONE intentional fixture-input
// edit between them, and a per-run positively-verified drain of EVERY owner that run produced --
// factory-produced AND subclass-captured -- reported back to the parent BEFORE the parent may remove
// the world. Uncertainty is an unreadable OBSERVATION of real state: the retained REAL close runs
// first and its ACTUAL result is returned with one throwing `recovery` getter.
function cacheAuthorityDriverSource({ root, project, artifacts, adapterPath, delegationPath, guardPath, reservation, brokerDir }) {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { EventEmitter } = require('node:events');",
    `const ROOT = ${JSON.stringify(root)};`,
    `const PROJECT = ${JSON.stringify(project)};`,
    `const ARTIFACTS = ${JSON.stringify(artifacts)};`,
    `const ADAPTER_PATH = ${JSON.stringify(adapterPath)};`,
    `const DELEGATION_PATH = ${JSON.stringify(delegationPath)};`,
    `const GUARD_PATH = ${JSON.stringify(guardPath)};`,
    `const RESERVATION = ${JSON.stringify(reservation)};`,
    `const BROKER_DIR = ${JSON.stringify(brokerDir)};`,
    "const { createPureLogicalMutationGuard } = require(GUARD_PATH);",
    "const FIXTURE_TEST = path.join(PROJECT, 'tests', 'cache.test.js');",
    "const MARKER = '__CACHE_DRIVER__';",
    '',
    "// One adapter tree, loaded behind a temporarily substituted export (restored SYNCHRONOUSLY before",
    "// the first run is invoked). Every capture -- including the instance an adapter that IGNORES the",
    "// factory seam built -- is recorded as a drainable ENTRY with its bound REAL methods and the exact",
    "// public release handles its own acquire hands out.",
    "function loadAdapter() {",
    "  const adapterKey = require.resolve(ADAPTER_PATH);",
    "  const delegationKey = require.resolve(DELEGATION_PATH);",
    "  if (!require.cache[delegationKey]) require(DELEGATION_PATH);",
    "  const delegationModule = require.cache[delegationKey];",
    "  const descriptor = Object.getOwnPropertyDescriptor(delegationModule.exports, 'DelegatedSlotBroker');",
    "  const RealClass = descriptor.value;",
    "  const previousAdapter = require.cache[adapterKey] || null;",
    "  const captures = [];",
    "  class Capturing extends RealClass {",
    "    constructor(options = {}) {",
    "      super({ mutationGuardFactory: createPureLogicalMutationGuard, ...options });",
    "      const entry = {",
    "        owner: this,",
    "        releases: [],",
    "        realRetry: this.retryFailedBorrows.bind(this),",
    "        realClose: this.close.bind(this),",
    "        realSnapshot: this.snapshotRecovery.bind(this),",
    "      };",
    "      captures.push(entry);",
    "      const realAcquire = this.acquire.bind(this);",
    "      this.acquire = async (...args) => {",
    "        const grant = await realAcquire(...args);",
    "        if (typeof grant.release === 'function' && !entry.releases.includes(grant.release)) entry.releases.push(grant.release);",
    "        return grant;",
    "      };",
    "    }",
    "  }",
    "  Object.defineProperty(delegationModule.exports, 'DelegatedSlotBroker', { ...descriptor, value: Capturing });",
    "  delete require.cache[adapterKey];",
    "  let loaded;",
    "  try { loaded = require(ADAPTER_PATH); }",
    "  finally {",
    "    Object.defineProperty(delegationModule.exports, 'DelegatedSlotBroker', descriptor);",
    "    if (previousAdapter) require.cache[adapterKey] = previousAdapter; else delete require.cache[adapterKey];",
    "  }",
    "  return { runProjectTestFiles: loaded.runProjectTestFiles, RealClass, captures };",
    "}",
    '',
    "// Complete TAP bytes: a plan plus a full summary block, so the launcher's own parser sees a",
    "// real clean pass rather than a partial report.",
    "const CLEAN_TAP = 'TAP version 13\\nok 1 - a\\nok 2 - b\\n1..2\\n# tests 2\\n# suites 0\\n# pass 2\\n# fail 0'",
    "  + '\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 5.0\\n';",
    '',
    "// A clean controlled workload child: real TAP bytes, a real terminal close, settled by a real",
    "// next-tick signal rather than a wall-clock wait.",
    "function makeChildFactory() {",
    "  let spawned = 0;",
    "  return {",
    "    spawnImpl() {",
    "      const child = new EventEmitter();",
    "      // SAFETY: a FABRICATED pid must never be signallable. Pinned Node",
    "      // v25.2.1 validates `pid == (pid | 0)` in lib/internal/process/per_thread.js (lines 235-259)",
    "      // and throws ERR_INVALID_ARG_TYPE BEFORE process._kill, so an integer outside signed 32-bit",
    "      // cannot reach the kernel: safeKillTree catches that and falls back to this virtual child.kill,",
    "      // preserving the abort lifecycle without signalling. NOT NaN -- safeKillTree rejects NaN",
    "      // BEFORE its child.kill fallback, which would hang the fixture's abort lifecycle instead.",
    "      child.pid = Number.MAX_SAFE_INTEGER - (spawned += 1);",
    "      child.exitCode = null;",
    "      child.signalCode = null;",
    "      child.stdout = new EventEmitter();",
    "      child.stderr = new EventEmitter();",
    "      child.kill = (signal) => { child.signalCode = signal || null; process.nextTick(() => child.emit('close', null, child.signalCode)); return true; };",
    "      process.nextTick(() => {",
    "        child.stdout.emit('data', Buffer.from(CLEAN_TAP));",
    "        child.exitCode = 0;",
    "        child.emit('close', 0, null);",
    "      });",
    "      return child;",
    "    },",
    "  };",
    "}",
    '',
    "// The REAL values are projected UNCHANGED -- an absent/undefined flag stays null",
    "// (unknown), never coerced to false, so a missing proof can never look clean.",
    "function summaryOf(entry) {",
    "  const summary = entry.realSnapshot();",
    "  if (summary === null || summary === undefined) return null;",
    "  return {",
    "    ok: summary.ok === undefined ? null : summary.ok,",
    "    guardPending: summary.guardPending === undefined ? null : summary.guardPending,",
    "    pending: Array.isArray(summary.pending) ? summary.pending.length : null,",
    "  };",
    "}",
    '',
    "// Drain ONE run's entries in the only order that cannot conceal an undrained owner: release the",
    "// SAME public handles, then the RETAINED REAL retry/close, and read the REAL live summary. Returns",
    "// the POSITIVE proof the parent requires before removing the world.",
    "function drainRun(entries) {",
    "  return entries.map((entry) => {",
    "    for (const release of entry.releases) { try { release(); } catch { /* proved below */ } }",
    "    try { entry.realRetry(); } catch { /* proved below */ }",
    "    let close = null;",
    "    try { close = entry.realClose(); } catch { close = null; }",
    "    let summary = null;",
    "    try { summary = summaryOf(entry); } catch { summary = null; }",
    "    // Strict literal comparisons on the REAL projected values: a missing flag is null (unknown) and",
    "    // therefore never clean, and `undefined` never becomes `false` here.",
    "    const ok = close === null || close === undefined ? null : close.ok;",
    "    const closed = ok === true;",
    "    const clean = summary !== null && summary.ok === true && summary.guardPending === false && summary.pending === 0;",
    "    return { closed, clean, ok: ok === undefined ? null : ok };",
    "  });",
    "}",
    '',
    "async function runOnce(adapter, index, uncertain) {",
    "  const runRoot = path.join(ARTIFACTS, 'run-' + index);",
    "  const resultPath = path.join(ARTIFACTS, 'result-' + index + '.json');",
    "  const capturesBefore = adapter.captures.length;",
    "  const entries = [];",
    "  let factoryCalls = 0;",
    "  const createDelegatedBroker = (options) => {",
    "    factoryCalls += 1;",
    "    const owner = new adapter.RealClass({ ...options, mutationGuardFactory: createPureLogicalMutationGuard, kill: () => {} });",
    "    const entry = {",
    "      owner,",
    "      releases: [],",
    "      realRetry: owner.retryFailedBorrows.bind(owner),",
    "      realClose: owner.close.bind(owner),",
    "      realSnapshot: owner.snapshotRecovery.bind(owner),",
    "    };",
    "    entries.push(entry);",
    "    const realAcquire = owner.acquire.bind(owner);",
    "    owner.acquire = async (...args) => {",
    "      const grant = await realAcquire(...args);",
    "      if (typeof grant.release === 'function' && !entry.releases.includes(grant.release)) entry.releases.push(grant.release);",
    "      return grant;",
    "    };",
    "    if (uncertain) {",
    "      // The RETAINED REAL close runs FIRST; its ACTUAL result is returned with one unreadable",
    "      // property. An unreadable observation of real state, never a fabricated refusal and never a",
    "      // skipped close.",
    "      owner.close = (...args) => {",
    "        const result = entry.realClose(...args);",
    "        Object.defineProperty(result, 'recovery', { configurable: true, enumerable: true, get() { throw new Error('injected: unreadable logical recovery proof'); } });",
    "        return result;",
    "      };",
    "    }",
    "    return owner;",
    "  };",
    "  const childFactory = makeChildFactory();",
    "  let receipt = null;",
    "  let error = null;",
    "  let runEntries = [];",
    "  let drain = [];",
    "  try {",
    "    receipt = await adapter.runProjectTestFiles({",
    "      project: 'ctm',",
    "      projectRoot: PROJECT,",
    "      repoRoot: ROOT,",
    "      files: ['tests/cache.test.js'],",
    "      concurrency: 1,",
    "      attempts: 1,",
    "      noCache: false,",
    "      runRoot,",
    "      resultPath,",
    "      timingsPath: path.join(ARTIFACTS, 'timings-' + index + '.json'),",
    "      flakyLedgerPath: path.join(ARTIFACTS, 'flaky-' + index + '.jsonl'),",
    "      streaksPath: path.join(ARTIFACTS, 'streaks-' + index + '.json'),",
    "      groupConfigPath: path.join(PROJECT, 'tests', 'test-groups.json'),",
    "      quarantinePath: path.join(PROJECT, 'tests', 'quarantine.json'),",
    "      tree: 'b'.repeat(40),",
    "      quiet: true,",
    "      baseEnv: { PATH: process.env.PATH, CTM_TEST_BROKER_DIR: BROKER_DIR, CTM_TEST_SLOT_RESERVATION: RESERVATION },",
    "      createDelegatedBroker,",
    "      spawnImpl: childFactory.spawnImpl,",
    "    });",
    "  } catch (caught) { error = caught; }",
    "  finally {",
    "    // This run's own FALLBACK captures are the only entries an adapter that ignored the factory",
    "    // produced; they are taken per-run (never as an accumulated count) so the run is drained and its",
    "    // proof reported whatever the adapter did.",
    "    runEntries = entries.concat(adapter.captures.slice(capturesBefore));",
    "    drain = drainRun(runEntries);",
    "  }",
    "  const row = receipt ? receipt.result.tests[0] : null;",
    "  let cacheEvidence = null;",
    "  if (row && row.verdict === 'CACHED') {",
    "    const snapshot = JSON.parse(fs.readFileSync(row.source, 'utf8'));",
    "    const validation = require(path.join(ROOT, 'tools', 'test-result-schema.js')).validateCachedResultEvidence(receipt.result, { receiptPath: resultPath });",
    "    cacheEvidence = { lane: snapshot.lane, files: snapshot.tests.length, file: snapshot.tests[0].file, digest: snapshot.tests[0].digest, attempt: snapshot.tests[0].attempts[0].attempt, source: snapshot.cacheEvidence.sourceReceiptPath, consumer: snapshot.cacheEvidence.consumerReceiptPath, valid: validation.ok, owned: fs.realpathSync(row.source).startsWith(fs.realpathSync(receipt.result.cacheEvidenceRoot) + path.sep) };",
    "  }",
    "  return {",
    "    index,",
    "    uncertain,",
    "    resultPath,",
    "    verdict: receipt ? receipt.result.verdict : null,",
    "    exitCode: receipt ? receipt.exitCode : null,",
    "    cachedCount: receipt ? receipt.result.cachedCount : null,",
    "    cacheEvidence,",
    "    admissionFailure: receipt ? receipt.result.admissionFailure || null : null,",
    "    error: error ? String(error.code || error.message) : null,",
    "    factoryCalls,",
    "    captures: runEntries.length - entries.length,",
    "    entries: runEntries.length,",
    "    drain,",
    "    row: row ? {",
    "      file: row.file,",
    "      verdict: row.verdict,",
    "      cached: row.cached === true,",
    "      source: row.source || null,",
    "      qualification: row.qualification || null,",
    "      attempts: row.attempts.map((attempt) => ({",
    "        attempt: attempt.attempt,",
    "        cached: attempt.cached === true,",
    "        verdict: attempt.verdict,",
    "        exitCode: attempt.exitCode,",
    "        records: attempt.records.length,",
    "        source: attempt.source || null,",
    "      })),",
    "    } : null,",
    "  };",
    "}",
    '',
    "(async () => {",
    "  const adapter = loadAdapter();",
    "  const cacheDir = path.join(process.env.XDG_CACHE_HOME, 'ctm-memda-test-results');",
    "  const cacheFiles = () => (fs.existsSync(cacheDir)",
    "    ? fs.readdirSync(cacheDir, { recursive: true }).filter((entry) => String(entry).endsWith('.json')).length",
    "    : 0);",
    "  const runs = [];",
    "  // The count is sampled AFTER each awaited run AND its drain, so it reports the authority",
    "  // that run actually left behind (1,1,1,2,2) instead of a pre-run snapshot.",
    "  // 1: a clean same-candidate run publishes the cache authority.",
    "  const first = await runOnce(adapter, 1, false);",
    "  first.cacheFiles = cacheFiles();",
    "  runs.push(first);",
    "  // 2: the SAME inputs with an unverified finalization -- a cache hit is not a new write.",
    "  const second = await runOnce(adapter, 2, true);",
    "  second.cacheFiles = cacheFiles();",
    "  runs.push(second);",
    "  // The ONE intentional input edit, and nothing else: only the fixture test's own bytes change.",
    "  fs.appendFileSync(FIXTURE_TEST, '\\n// edited fixture input bytes (L1 cache authority)\\n');",
    "  // 3: new inputs + uncertainty execute, and publish no new cache authority.",
    "  const third = await runOnce(adapter, 3, true);",
    "  third.cacheFiles = cacheFiles();",
    "  runs.push(third);",
    "  // 4: the clean EXACT same inputs must execute again (the unverified run published nothing).",
    "  const fourth = await runOnce(adapter, 4, false);",
    "  fourth.cacheFiles = cacheFiles();",
    "  runs.push(fourth);",
    "  // 5: and only then is the new authority a hit.",
    "  const fifth = await runOnce(adapter, 5, false);",
    "  fifth.cacheFiles = cacheFiles();",
    "  runs.push(fifth);",
    "  process.stdout.write(MARKER + JSON.stringify({ runs }) + '\\n');",
    "})().catch((error) => {",
    "  process.stdout.write(MARKER + JSON.stringify({ fatal: String((error && error.stack) || error) }) + '\\n');",
    "  process.exitCode = 1;",
    "});",
    '',
  ].join('\n');
}

function gateProducerTestSource(counterPath, shouldFail = false) {
  return [
    "const fs = require('node:fs');",
    "const test = require('node:test');",
    `const counterPath = ${JSON.stringify(counterPath)};`,
    "test('gate producer fixture body', () => {",
    "  const current = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) : 0;",
    "  fs.writeFileSync(counterPath, String(current + 1));",
    ...(shouldFail ? ["  throw new Error('expected native fixture failure');"] : []),
    '});',
    '',
  ].join('\n');
}

function makeGateProducerWorld(t, filesOrFactory) {
  const root = fs.realpathSync(killedBundle.makeTmpDir());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  killedBundle.writeBundleFixtureProject(repoRoot);
  const files = typeof filesOrFactory === 'function' ? filesOrFactory({ root, repoRoot }) : filesOrFactory;
  const entries = Object.entries(files);
  for (const [file, contents] of entries) {
    const target = path.join(repoRoot, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  const planPath = path.join(root, 'execution-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    version: 1,
    changes: [],
    dispositions: entries.map(([file]) => ({ file, project: 'root', disposition: 'run' })),
    uncertainty: [],
  }));
  const planAlias = path.join(root, 'execution-plan-alias.json');
  fs.symlinkSync(planPath, planAlias);
  killedBundle.initializeGitRoot(repoRoot);
  const treeResult = S.spawnSync('git', ['rev-parse', 'HEAD^{tree}'], {
    cwd: repoRoot, encoding: 'utf8', env: S.sanitizedGitEnv(),
  });
  assert.equal(treeResult.status, 0, treeResult.stderr);
  const gateRoot = path.join(root, 'gate-root');
  fs.mkdirSync(gateRoot, { mode: 0o700 });
  return { root, repoRoot, gateRoot, planPath, planAlias, tree: treeResult.stdout.trim(), files: entries.map(([file]) => file) };
}

function gateProducerAdapterOptions(world, { file, invocation, label, tree = world.tree, planPath = world.planAlias }) {
  return {
    project: 'root',
    projectRoot: world.repoRoot,
    repoRoot: world.repoRoot,
    files: [file],
    concurrency: 1,
    attempts: 1,
    noBroker: true,
    noCache: true,
    runRoot: path.join(world.root, `${label}-run`),
    resultPath: path.join(world.root, `${label}-receipt.json`),
    timingsPath: path.join(world.root, `${label}-timings.json`),
    groupConfigPath: path.join(world.repoRoot, 'tests', 'test-groups.json'),
    quarantinePath: path.join(world.repoRoot, 'tests', 'quarantine.json'),
    streaksPath: path.join(world.root, `${label}-streaks.json`),
    flakyLedgerPath: path.join(world.root, `${label}-flaky.jsonl`),
    tree,
    planPath,
    gateInvocation: invocation,
    baseEnv: { PATH: process.env.PATH },
    quiet: true,
  };
}

function gateProducerInvocation(world, name, tree = world.tree) {
  const directory = path.join(world.gateRoot, name);
  const { prepareGateInvocation } = require('../../../tools/test-gate-coverage');
  prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: world.repoRoot, tree, planPath: world.planAlias });
  return directory;
}
exports.alwaysIdleBrokerOptions = alwaysIdleBrokerOptions;
exports.wrapPhysicalHandleFault = wrapPhysicalHandleFault;
exports.releaseOriginHandles = releaseOriginHandles;
exports.assertPrivateWorldDrained = assertPrivateWorldDrained;
exports.loadAdapterWithCapturedOwner = loadAdapterWithCapturedOwner;
exports.adapterWorld = adapterWorld;
exports.adapterPaths = adapterPaths;
exports.adapterBaseEnv = adapterBaseEnv;
exports.startAdapterRun = startAdapterRun;
exports.makeControlledChildFactory = makeControlledChildFactory;
exports.adapterOwnerFixture = adapterOwnerFixture;
exports.adapterEntryRecords = adapterEntryRecords;
exports.cleanupAdapterWorld = cleanupAdapterWorld;
exports.cleanupAdapterWorlds = cleanupAdapterWorlds;
exports.privateGitEnv = privateGitEnv;
exports.cacheAuthorityDriverSource = cacheAuthorityDriverSource;
exports.gateProducerTestSource = gateProducerTestSource;
exports.makeGateProducerWorld = makeGateProducerWorld;
exports.gateProducerAdapterOptions = gateProducerAdapterOptions;
exports.gateProducerInvocation = gateProducerInvocation;

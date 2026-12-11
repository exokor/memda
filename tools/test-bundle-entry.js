'use strict';

// The unit-tier bundle entry library. The launcher
// (tools/test-process-launcher.js) writes a two-line stub into the child's hermetic
// tmp root -- `require('<this file>').runBundle({ bundleId, rootDir, files })` with
// the manifest inlined -- and spawns THAT stub with `node --test`. No environment
// variable and no manifest lookup is involved: the handoff is the generated file.
//
// Each member file is required inside its own `describe()` block so node's TAP
// reporter nests that file's hooks/tests one level deep: depth-0 rows
// (`ok N - <rel>` / `not ok N - <rel>`) are the bundle members the launcher's
// TAP parser (parseBundleMembers) attributes back to a single real file; a
// top-level `before()`/`after()` inside a member file is scoped to that member's
// describe(), never leaking into a sibling member in the same bundle.
//
// Bundles run WITHOUT --test-force-exit (Node 25.2.1 ends the root test early
// under that flag when one process hosts many describe() suites -- verified
// with 60 trivial suites: plan 1..51). A member that leaks a ref'd
// handle would otherwise keep the child alive forever -- and `node --test`'s
// parent only prints the TAP summary once the child exits, so the launcher's
// terminal-exit-stall grace never sees a complete plan. The backstop lives here:
// a root-level after() (which runs only once EVERY member has reported) arms an
// unref'd exit timer. With no leak the process exits naturally first and the
// timer never fires; with a leak it exits with the runner's own exit code after
// a short grace, plan intact (verified: 61 suites, one failing leaky
// member -> plan 1..61, rc 1). When it fires it writes one line,
// `TEST_BUNDLE_CLEANUP_FAILED active=<json count-by-type of process.getActiveResourcesInfo()>`,
// so a leak names what is still alive (an unref'd timer, this backstop included, is not listed).
//
// The 1 s check counted a false positive under host load: getActiveResourcesInfo()
// lists the bundle process's OWN stdio pipes (`PipeWrap`) and any in-flight TAP
// write (`SimpleWriteWrap`), so a reader that is starved on the far end of our
// stdout pipe -- the parent `node --test`, whose own stdout is itself a slow sink
// under load -- made the check see `{"SimpleWriteWrap":1,"PipeWrap":2}` and fail
// every member of an otherwise clean bundle (reproduced by writing a 4 MiB burst
// into a pipe with no reader: the identical signature, with no member involved).
// The check therefore excludes our
// own stdio share: a `PipeWrap`/`TTYWrap` beyond the fds 0-2 that are pipe/tty
// backed is still a leak, and write wraps are ours only while stdio is idle.
//
// The same 1 s check also counted a transient resource: getActiveResourcesInfo()
// lists `FSReqPromise` for an fs request that is IN FLIGHT in the threadpool (a
// member's `fs.promises.open`/`read`/`write` still pending). A request like that
// settles on its own, so a member busy with I/O at the mark redded every member of a
// bundle whose plan was complete -- a 20-member suite reported
// `{"FSReqPromise":1}` with all 20 depth-0 rows `ok`. In-flight fs requests are
// therefore excluded too. What is excluded is only the reporting: the check re-arms
// (still unref'd) while anything transient is still active, so the loop is still held
// open and the request is re-examined every LEAKED_HANDLE_EXIT_GRACE_MS. A request
// that never settles is reported past STDIO_DRAIN_TOTAL_CAP_MS, and that late report
// uses activeResourceCounts() (NOT the filtered counts), so it still names
// `FSReqPromise`. Only a report that names nothing but transient resources within the
// cap is suppressed.
//
// Per-member module isolation: members of one bundle share a `require.cache`,
// so a member that stubs a shared project module, or writes module-level state on
// first load, passes or fails depending on its SIBLINGS. Two recorded reds:
//   * lib/hub-bridge.js keeps a module-level `OPS` Map (`registerOp`); a sibling that
//     loads lib/hub-bridge-ops.js / calls `registerHostOps` replaces
//     tests/landing-forward-topology.test.js's `landing.forward` stub with the real op.
//   * lib/model-proxy/responses-face.js:23 destructures `upstreamRequest` from
//     ./upstream-http at load; a sibling that required the face first left
//     tests/model-proxy-handoff-compaction.test.js's stub bypassed (real dialer, 502).
//
// `runBundle` therefore gives each member its OWN private set of PROJECT module
// instances, live for both its collection load and its test run:
//   1. the "base" is every `require.cache` key already present when `runBundle` starts
//      (this entry file, node:test, the launcher graph); base keys stay SHARED.
//   2. an "isolatable" key is a cache key under rootDir (the project under test), NOT
//      in the base and NOT under `node_modules` (third-party modules and repo-root
//      tooling stay shared, so they are not re-evaluated per member); the bundle entry
//      itself is always base, never isolated.
//   3. at collection, per member i: evict isolatable keys, `describe(rel, ...)` with a
//      `before()` FIRST (installs member i's graph), then `require(member)`, then an
//      `after()` LAST (uninstalls). `describe()` runs its fn synchronously, so right
//      after it returns every isolatable key becomes member i's graph and is evicted.
//   4. the `before` deletes any isolatable keys still present -- STRAYS a previous
//      member's async work registered after its own `after()` -- before copying
//      member i's graph back in. On a clean run there are none, but a member that
//      kicks off a `require()` on a timer/child keeps its load alive until that
//      fires; this is the one caveat: the current member's `before` cannot know
//      which strays are its own, so it evicts them (the isolation is best-effort
//      against genuinely asynchronous module loading, exact against load-time state).
//   5. the `after` evicts every isolatable key and drops member i's map so its graph
//      can be collected.
// node:test runs suite `before` hooks in registration order and suite `after` hooks
// in registration order (verified v25.2.1), so a sibling member can never see another
// member's load-time state. `require.cache` (== `Module._cache`) is MUTATED in place --
// every module's `require.cache` is the same object -- so a test file that does
// `delete require.cache[k]` itself keeps working. Manifest field `isolate` (default
// true) is the escape hatch: `isolate: false` restores the pre-isolation behaviour.
//
// Per-member global isolation: the same members share `globalThis`, and the
// browser modules under public/js/ are UMD factories that assign themselves to a process
// global on evaluation (`public/js/terminal-projection-writer.js` sets
// `root.TerminalProjectionWriter = api`), while their consumers prefer that global over
// their own module -- `public/js/state-sync-client/init/01.js:9-10` reads
// `globalThis.TerminalProjectionWriter || S.__require('./terminal-projection-writer')`.
// With per-member cache eviction, a sibling leaves ITS instance on globalThis, the next
// member's consumer captures that stale instance, and the member's own `require` returns a
// fresh one -- so a stub on the fresh instance is never seen (this redded
// tests/state-sync-client.test.js). `runBundle` therefore isolates globals
// with the mirror of the cache scheme:
//   1. the "base" is every own property name of `globalThis` when `runBundle` starts (the
//      node internals, node:test, this entry file); base names are NEVER touched (nor is
//      `globalThis` itself ever replaced).
//   2. at collection of member i: before `describe(...)`, delete every non-base global (a
//      stray from a previous member's async work); after `describe` returns, STASH member
//      i's non-base globals (`name -> Object.getOwnPropertyDescriptor`) and delete them, so
//      the next member collects against a clean globalThis.
//   3. in member i's first `before()`: delete non-base globals, then re-define member i's
//      stash (`Object.defineProperty`), so its own lazy global reads resolve to its graph.
//   4. in member i's last `after()`: delete non-base globals and drop the stash.
// Only CONFIGURABLE properties are stashed/deleted/defined (a strict-mode `delete` of a
// non-configurable property throws); a non-configurable non-base global is left in place
// and never throws. `isolate: false` keeps the pre-isolation behaviour for globals too.
//
// Globals, shared-module caveat: a global set by a SHARED module (base, a `node_modules`
// package, or tooling outside rootDir such as the repo-root tools/) is installed exactly ONCE --
// the module is never re-evaluated -- so clearing it between members would strand every later
// member that relies on it. A global set by an ISOLATABLE module (under rootDir) is re-created
// whenever that member's private copy is re-evaluated, so it MUST be cleared (that is the stale-
// global fix). The two are told apart by ATTRIBUTION: `installGlobalAttribution` wraps
// `Module.prototype._compile` for the life of this bundle child (the process is dedicated to the
// bundle) and records, per global name, the module that created it. `isSharedGlobal(name)` then
// keeps a global whose creator is not isolatable; an unattributed global (set outside any module
// body) is treated as member-private and cleared, which preserves the pre-attribution behaviour.
//
// Nothing else belongs in this file -- see tools/test-process-launcher.js for how
// bundle attempts are spawned, parsed, and (on member FAILURE, or on a bundle-wide
// crash/timeout with no attributable TAP plan) re-queued as plain single-file
// reruns through the existing rerun-once path.

const path = require('node:path');
const Module = require('node:module');
const { describe, before, after } = require('node:test');

const LEAKED_HANDLE_EXIT_GRACE_MS = 1_000;
// While only our own stdio (or an in-flight fs request) is still active the (unref'd)
// check re-arms this often, up to this total, instead of reporting a leak.
// CTM_TEST_BUNDLE_DRAIN_CAP_MS overrides the total for a test that must reach the cap
// quickly; a bundle child is a dedicated process, so the override reaches no other.
const STDIO_DRAIN_TOTAL_CAP_MS = resolveDrainCapMs();
// Types naming our own stdio handles, and the write wraps their in-flight writes.
const STDIO_PIPE_TYPES = new Set(['PipeWrap', 'TTYWrap']);
const STDIO_WRITE_TYPES = new Set(['SimpleWriteWrap', 'WriteWrap', 'ShutdownWrap', 'StreamWrap']);
// Types naming an fs request still in flight in the threadpool: it settles on its own
// (see the header), so it is waited out like a pending stdio write, not reported.
const TRANSIENT_FS_TYPES = new Set(['FSReqPromise', 'FSReqCallback', 'CloseReq']);

function resolveDrainCapMs() {
  const override = Number(process.env.CTM_TEST_BUNDLE_DRAIN_CAP_MS);
  return Number.isFinite(override) && override > 0 ? override : 30_000;
}

// Count by type of what is still keeping the loop alive. getActiveResourcesInfo()
// lists ref'd resources only, so the unref'd backstop timer is not in the result.
function activeResourceCounts() {
  const counts = {};
  try {
    for (const type of process.getActiveResourcesInfo()) counts[type] = (counts[type] || 0) + 1;
  } catch (error) {
    // REPORT: the diagnostic must never block the exit; the line names the failure instead.
    counts.activeResourcesInfoError = String(error && error.message);
  }
  return counts;
}

// Fds 0-2 backed by a pipe/tty handle: the ceiling on how many PipeWrap/TTYWrap
// entries can belong to our own stdio (0 when stdio is a file or ignored). The
// handle-type test keeps a non-pipe stdio (a file, /dev/null) from inflating the
// budget and masking a real non-stdio pipe leak. Measured: stdio
// ['ignore','pipe','pipe'] -> PipeWrap:2; ['pipe','pipe','pipe'] -> PipeWrap:3.
function stdioPipeHandleCount() {
  let count = 0;
  const pipeLike = ['Pipe', 'TTY', 'Socket'];
  for (const [fd, stream] of [[0, process.stdin], [1, process.stdout], [2, process.stderr]]) {
    const handle = stream && stream._handle;
    if (!handle || handle.fd !== fd) continue;
    if (pipeLike.includes(handle.constructor && handle.constructor.name)) count += 1;
  }
  return count;
}

// True while our own stdio has a write in flight -- a slow TAP reader on the
// other end of the pipe, not a member leak.
function stdioWritesPending() {
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream) continue;
    if (stream.writableLength > 0 || stream.writableNeedDrain) return true;
    const handle = stream._handle;
    if (handle && typeof handle.writeQueueSize === 'number' && handle.writeQueueSize > 0) return true;
  }
  return false;
}

// Active resources that are NOT our own stdio and NOT an in-flight fs request, i.e. what
// a bundle may legitimately be failed for. PipeWrap/TTYWrap up to the stdio handle count,
// and write wraps while stdio is writing, are ours; an fs request in the threadpool
// (`FSReqPromise`/`FSReqCallback`/`CloseReq`) is transient. Those are excluded; anything
// else is a leak.
function leakedResourceCounts() {
  const counts = activeResourceCounts();
  let pipeBudget = stdioPipeHandleCount();
  const writing = stdioWritesPending();
  for (const type of Object.keys(counts)) {
    if (STDIO_PIPE_TYPES.has(type)) {
      const owned = Math.min(counts[type], pipeBudget);
      pipeBudget -= owned;
      counts[type] -= owned;
      if (counts[type] === 0) delete counts[type];
    } else if (writing && STDIO_WRITE_TYPES.has(type)) {
      delete counts[type];
    } else if (TRANSIENT_FS_TYPES.has(type)) {
      delete counts[type];
    }
  }
  return counts;
}

function reportCleanupFailure(counts) {
  process.stderr.write(`TEST_BUNDLE_CLEANUP_FAILED active=${JSON.stringify(counts)}\n`);
  process.exitCode = process.exitCode || 86;
  process.exit(process.exitCode);
}

// A cache key under a `node_modules` directory names a third-party module (or a
// package's own file); those stay shared across members. NODE_MODULES_SEGMENT carries
// the platform separator, so this matches on POSIX and Windows alike.
const NODE_MODULES_SEGMENT = `${path.sep}node_modules${path.sep}`;

// The one predicate isolating member-private project modules: a key that was not in
// the base (this entry file, node:test, the launcher graph) and is not third-party.
// Only modules of the project under test (under rootDir) are isolated: shared tooling
// outside it (the repo-root tools/, e.g. tools/logical-source's process-wide parse caches)
// stays shared -- isolating it re-warmed those caches per member (+2.7 s, +450 MiB RSS
// in one measured 32-member bundle) and no recorded cross-member red involves it.
function isIsolatableKey(key, baseKeys, projectPrefix) {
  return key.startsWith(projectPrefix) && !baseKeys.has(key) && !key.includes(NODE_MODULES_SEGMENT);
}

// Wrap Module.prototype._compile for the life of this bundle child and record, per global
// name, the absolute filename of the module whose body created it. The innermost enclosing
// module wins (an inner frame's `finally` runs first and stamps the name), which is the one
// that actually performed the assignment. Returns the name -> filename map. The process is
// dedicated to a single bundle, so the wrapper is intentionally left installed.
function installGlobalAttribution() {
  const owners = new Map();
  const compile = Module.prototype._compile;
  Module.prototype._compile = function attributedCompile(content, filename) {
    const before = new Set(Object.getOwnPropertyNames(globalThis));
    try {
      return compile.call(this, content, filename);
    } finally {
      for (const name of Object.getOwnPropertyNames(globalThis)) {
        if (!before.has(name) && !owners.has(name)) owners.set(name, filename);
      }
    }
  };
  return owners;
}

// Delete every own globalThis property NOT present when runBundle started (a "stray": a
// sibling member's leftover, or this member's own, installed during collection) that is NOT
// owned by a shared module. Only configurable properties can be deleted -- in strict mode
// `delete` on a non-configurable property throws -- so a non-configurable stray is left in
// place and never throws. Base globals and node internals are base, hence never touched.
function dropNonBaseGlobals(baseGlobals, isSharedGlobal) {
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (baseGlobals.has(name)) continue;
    if (isSharedGlobal(name)) continue;
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    if (desc && desc.configurable) delete globalThis[name];
  }
}

// Capture member i's non-base, non-shared globals as `name -> property descriptor` and delete
// them, so the next member collects against a clean globalThis. Non-configurable properties
// cannot be deleted/redefined and are deliberately NOT captured (see dropNonBaseGlobals), and
// a shared-module global is left installed (it is never re-created; see the header).
function stashNonBaseGlobals(baseGlobals, isSharedGlobal) {
  const stash = {};
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (baseGlobals.has(name)) continue;
    if (isSharedGlobal(name)) continue;
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    if (!desc || !desc.configurable) continue;
    stash[name] = desc;
    delete globalThis[name];
  }
  return stash;
}

// Re-install a member's stashed globals with the exact descriptors they carried. A name
// another actor made non-configurable in the meantime is skipped rather than thrown on.
function restoreGlobals(stash) {
  if (!stash) return;
  for (const name of Object.keys(stash)) {
    const existing = Object.getOwnPropertyDescriptor(globalThis, name);
    if (existing && !existing.configurable) continue;
    Object.defineProperty(globalThis, name, stash[name]);
  }
}

// The root-level backstop: a root `after()` (which runs only once EVERY member has
// reported) arms an unref'd exit timer. See the file header for the full rationale.
function registerLeakBackstop() {
  after(() => {
    const armedAt = Date.now();
    const check = () => {
      const leaked = leakedResourceCounts();
      if (Object.keys(leaked).length > 0) {
        // A real leaked handle (a ref'd timer, a socket, a non-stdio pipe, a child).
        reportCleanupFailure(leaked);
        return;
      }
      // Only transient resources are still active: our own stdio (a pending TAP write
      // on a slow reader) and/or an in-flight fs request. Neither is a leak. Re-arm
      // (unref'd) and let them settle; report only past the cap -- and then with the
      // UNFILTERED counts, so a request that never settles is still named.
      if (Date.now() - armedAt >= STDIO_DRAIN_TOTAL_CAP_MS) {
        reportCleanupFailure(activeResourceCounts());
        return;
      }
      /* deadline-exempt: test-runner child; unref'd stdio-drain re-check */
      setTimeout(check, LEAKED_HANDLE_EXIT_GRACE_MS).unref();
    };
    // Unref'd: only fires when a leaked handle is keeping the loop alive after the
    // root test (every member) has completed.
    /* deadline-exempt: test-runner child; leaked-handle exit backstop, unref'd, fires only after every member reported */
    setTimeout(check, LEAKED_HANDLE_EXIT_GRACE_MS).unref();
  });
}

// The pre-isolation behaviour: every member loaded into the shared cache, in order.
function runBundleShared({ rootDir, files }) {
  for (const rel of files) {
    describe(rel, () => {
      require(path.join(rootDir, rel));
    });
  }
  registerLeakBackstop();
}

// Per-member module isolation -- see the file header. `require.cache` is the shared
// `Module._cache` object; it is mutated IN PLACE (never replaced), so a member's own
// `delete require.cache[k]` still names the same object the runner reads.
function runBundleIsolated({ rootDir, files }) {
  const baseKeys = new Set(Object.keys(require.cache));
  const baseGlobals = new Set(Object.getOwnPropertyNames(globalThis));
  const projectPrefix = path.resolve(rootDir) + path.sep;
  const dropIsolatable = () => {
    for (const key of Object.keys(require.cache)) {
      if (isIsolatableKey(key, baseKeys, projectPrefix)) delete require.cache[key];
    }
  };
  // A global whose creating module is NOT isolatable was set by shared tooling that is never
  // re-evaluated: keep it so a later member that relies on it still sees it. An unattributed
  // global is treated as member-private (cleared), preserving the pre-attribution behaviour.
  const globalOwners = installGlobalAttribution();
  const isSharedGlobal = (name) => {
    const owner = globalOwners.get(name);
    return !!owner && !isIsolatableKey(owner, baseKeys, projectPrefix);
  };
  // memberModules[i] holds member i's private graph while it runs, null once its
  // `after()` has released it for collection.
  const memberModules = files.map(() => null);
  // memberGlobals[i] holds member i's private global descriptors while it runs, null once
  // its `after()` has released them (the global mirror of memberModules).
  const memberGlobals = files.map(() => null);

  files.forEach((rel, i) => {
    // Between members the cache should hold no isolatable keys: everything member
    // i-1 loaded was stashed and evicted. This drops any stray a previous member's
    // async load left behind (the caveat in the header).
    dropIsolatable();
    // A previous member's stray globals must not be visible while THIS member collects
    // its graph: a consumer that prefers `globalThis.X` over its own `require` would
    // otherwise capture the sibling's instance (globals red).
    dropNonBaseGlobals(baseGlobals, isSharedGlobal);
    describe(rel, () => {
      // FIRST: install member i's private graph before any of its own hooks/tests.
      before(() => {
        dropIsolatable();
        const mods = memberModules[i];
        if (mods) for (const key of Object.keys(mods)) require.cache[key] = mods[key];
        // ...and its private globals, after clearing any non-base stray.
        dropNonBaseGlobals(baseGlobals, isSharedGlobal);
        restoreGlobals(memberGlobals[i]);
      });
      // Runs synchronously during collection: the member's own hooks and tests attach
      // to THIS describe suite, registered after the before() above.
      require(path.join(rootDir, rel));
      // LAST: uninstall member i's graph and globals, and release both.
      after(() => {
        dropIsolatable();
        memberModules[i] = null;
        dropNonBaseGlobals(baseGlobals, isSharedGlobal);
        memberGlobals[i] = null;
      });
    });
    // describe() invoked its fn synchronously: member i's graph is now cached. Stash
    // it privately and evict it so the next member collects its own.
    const mods = {};
    for (const key of Object.keys(require.cache)) {
      if (isIsolatableKey(key, baseKeys, projectPrefix)) {
        mods[key] = require.cache[key];
        delete require.cache[key];
      }
    }
    memberModules[i] = mods;
    // Same for globals: stash member i's (configurable) non-base, non-shared globals and clear
    // them; a shared-module global stays installed for every later member.
    memberGlobals[i] = stashNonBaseGlobals(baseGlobals, isSharedGlobal);
  });

  registerLeakBackstop();
}

function runBundle({ rootDir, files, isolate = true } = {}) {
  if (!rootDir || !Array.isArray(files) || !files.length) {
    throw new Error('test-bundle-entry: manifest must include rootDir and a non-empty files[]');
  }
  if (isolate === false) {
    runBundleShared({ rootDir, files });
    return;
  }
  runBundleIsolated({ rootDir, files });
}

module.exports = { runBundle };

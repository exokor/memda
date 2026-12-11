'use strict';

// ONE child-env builder shared by both
// runners (packages/ctm/bin/run-test-suite.js, packages/agent/tests/run-hermetic.js).
// Before this file, each runner hand-rolled its own child env block (CTM's
// buildChildEnvWithNetworkGuard, memda's inline `env = {...}` in run-hermetic.js) --
// they drifted (memda used the real $HOME unless MEMDA_HERMETIC_FAKE_HOME=1;
// memda never set GIT_CONFIG_GLOBAL; memda had no env-guard preload; memda's
// provider-key scrub silently skipped under MEMDA_RUN_E2E=1). A probe test in
// each project dumps this function's output and both contain the SAME 28
// hermeticity keys, with HOME under the run's tmp root in both.
//
// Design choice (documented, not accidental): the 28 keys below are the SAME NAMES
// in both projects' env dumps, even though a few are meaningful to only one project
// today (e.g. MEMDA_DATA_DIR is read by memda's code, not CTM's) -- the contract requires
// key-set parity, and duplicating a couple of harmless/no-op keys across projects is
// simpler and more auditable than maintaining two different key lists that happen
// to have the same length.

const fs = require('node:fs');

// Split out of this file (file-size cap) into tools/binary-arch.js; re-exported unchanged below.
const { binaryArch, newestManagedChrome, addNodeOptionsRequire, makeRunId, uidOf } = require('./binary-arch.js');

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
// The ONE directory table (tools/lib-repo-layout.js, fs/path only -- no cycle): the prefix set
// below is derived from it rather than spelled out, exactly like the planner's own project
// classification.
const { projectDirs } = require('./lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');

// CRITICAL: git exports these into every process it spawns, including a hook that
// eventually runs a test file.
// Deletion-only (not part of the 24 positively-SET keys below) -- see
// tools/git-test-env.js's sanitizedGitEnv() for the second-layer per-test-spawn use.
const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

// Deletion-only: provider credentials and endpoints a hermetic test child must never
// see, so a bug can't silently make a real network call with a real key. Scrubbed
// unless runLiveE2e is true.
const PROVIDER_ENV_KEYS = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_CUSTOM_HEADERS_B64',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'VOYAGE_API_KEY',
  'PORTKEY_API_KEY',
  // Each of these alone configures its setup provider (packages/ctm/lib/
  // setup-provider-config.js SETUP_PROVIDER_ENV_KEYS), so a child that inherits one is
  // not a fresh, unconfigured instance.
  'DEEPSEEK_API_KEY',
  'MOONSHOT_API_KEY',
  'ZAI_API_KEY',
  'TYPESAFE_API_KEY',
  'MEMDA_AUTH_METHOD',
  'MEMDA_PROVIDER',
  'MEMDA_MODEL',
]);

// `LIVE_DATA_GUARD_ENV_KEYS` and `TIER_FILE_TIMEOUT_MS` are DEFINED in the SHIPPED module
// packages/ctm/lib/tier-constants.js, and re-exported below through getters. A module
// that ships may not require THIS file: the release payload EXCLUDES it (RELEASE_SURFACE in
// packages/installer/lib/build-surface.js ships only the named `rootRuntimeFiles` out of the script
// directory, and this developer test-environment module is not one of them), yet
// packages/ctm/lib/lane-probe/sandbox.js required it at MODULE SCOPE, so every fresh install
// aborted while the boot path was still evaluating modules (MODULE_NOT_FOUND). The public runtime
// closure guard now refuses that shape -- see tools/check-public-runtime-closure.js.
//
// The load is LAZY, and its specifier is a literal relative path, for two measured reasons.
//   * A module-scope load would throw in a fixture tree that copies only the script directory:
//     tests/helpers/bin-closure.js copies literal relative requires that stay INSIDE that directory
//     and silently SKIPS an escaping one, so tests/helpers/deflake-fixture.js loads this file with
//     the shipped module absent. Deferring the load keeps that file loadable.
//   * A COMPUTED specifier (a `path.join` of a runtime-resolved project directory) would be a
//     dynamic require no static walk can follow, and tools/dynamic-require-lint.js counts those
//     against tests/dynamic-requires.json -- which this file does not need to touch when the
//     specifier is literal. The export re-spells module specifiers for its own layout
//     (the export's path-literals module), exactly as it does for every other relative load here.
let testTierConstantsCache = null;
function testTierConstants() {
  if (testTierConstantsCache === null) {
    testTierConstantsCache = require('../packages/ctm/lib/tier-constants.js');
  }
  return testTierConstantsCache;
}

// Deletion-only: provider-home overrides. Each of these RE-POINTS a provider's state
// directory away from HOME (packages/ctm/lib/codex-paths.js codexHome(),
// packages/ctm/lib/lead-model-options.js:95, codex-paths.js sessionsDir()), so
// next to the fake HOME below they are the one path back to the user's REAL ~/.codex /
// ~/.claude -- exactly the leak that made coding-agent-models.test.js read the live
// ~/.codex/state_5.sqlite (and its model) from a CTM-launched shell, which exports
// CODEX_HOME=$HOME/.codex. Deleted in BOTH modes (the fake HOME holds in both), so each
// provider resolves under the fake HOME; a test that needs one for its own child sets it
// explicitly on that child (e.g. packages/ctm/tests-e2e/session-mcp-profile-e2e.test.js:145).
const PROVIDER_HOME_ENV_KEYS = Object.freeze([
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'CTM_CODEX_SESSIONS_DIR',
]);

// Deletion-only: the data-home overrides. Every shell CTM spawns exports
// CTM_DATA_DIR=<a developer's live data home>, and CTM's pre-v18 ladder backs a brand-new
// DB up (VACUUM INTO ctm-pre-v<ts>.db) into CTM_BACKUP_DIR, else <CTM_DATA_DIR>/backups,
// pruning that series to the newest 2 -- so a test child that inherits either writes into
// a developer's live backups and can prune a real pre-upgrade backup out of them. Deleted in
// every project and both modes; a test that wants one sets it on its own child explicitly
// (tools/test-fixture.js does, after this builder returns). MEMDA_DATA_DIR is deliberately
// NOT listed: it is pinned to <tmpRoot>/memda-data by this builder.
const DATA_HOME_ENV_KEYS = Object.freeze(['CTM_DATA_DIR', 'CTM_BACKUP_DIR', 'MEMDA_BACKUP_DIR']);

// Deletion-only: runner POLICY, not test configuration -- release mode and
// the rerun/attempt defaults are decisions the RUNNER makes for its own children.
// Inheriting them into a test child leaks the runner's mode into any nested runner
// the child happens to start (e.g. a self-test of the runner), which then ran in a
// mode nobody asked for. A self-test that genuinely wants a nested runner in a mode
// sets the variable explicitly in that nested env.
const RUNNER_POLICY_ENV_KEYS = Object.freeze([
  'CTM_TEST_RELEASE_MODE', 'MEMDA_TEST_RELEASE_MODE',
  'CTM_TEST_RERUN_FAILED_ONCE', 'MEMDA_TEST_FILE_ATTEMPTS',
]);

// The temp-leak guard's OWNER
// pid and window-log path must reach every test child, because a NESTED runner (a copied
// runner started by a test file) can only tell "another process owns the guard" from its
// own inherited env. tools/test-fixture.js#explicitBaseEnv keeps only
// CTM_TEST_*/SAFE_BASE_ENV_KEYS, so neither name survives baseEnv -- this builder
// re-exports them from the RUNNER process's own env, where the guard owner put them before
// any child existed. Deliberately NOT part of HERMETICITY_KEYS, whose length is a pinned
// 28-key contract.
const TMP_LEAK_GUARD_ENV_KEYS = Object.freeze(['CTM_TMP_LEAK_GUARD_OWNER', 'CTM_TMP_LEAK_GUARD_LOG']);

// Deletion-only, MEMDA ONLY: every one of these tells production code "where is CTM". A
// Memda test child that inherits one reaches the developer's REAL primary on
// 3456 (or a live dev CTM from the shell's CTM_PORT), which the net-guard then
// blocks. Deleted (and the existing no-CTM switch MEMDA_CTM_API='0' set) for
// project === 'memda' only; a test that genuinely needs a CTM sets an explicit
// base URL itself, and an explicit base URL still wins in resolveApiBaseUrl().
// NOT part of HERMETICITY_KEYS: that list's length is a pinned 28-key contract.
const MEMDA_CTM_ADDRESS_ENV_KEYS = Object.freeze([
  'CTM_PORT',
  'DEV_CTM_PORT',
  'CTM_BASE_URL',
  'CTM_API_BASE_URL',
  'CTM_SESSION_MEMORY_API_BASE_URL',
]);

// The 28 hermeticity keys this builder guarantees are SET (not merely inherited) in
// both runners' child env, in this exact order -- the probe asserts this list's length
// and, per key, that the probe's dumped env actually carries it. The last four
// are the run-scoped temp keys: TMPDIR/TMP/TEMP point inside the run
// root the runner itself deletes, CTM_TEST_HOST_TMPDIR carries the runner's own
// os.tmpdir() for the host-shared paths that must still coordinate across runs.
const HERMETICITY_KEYS = Object.freeze([
  'HOME',
  'CTM_TEST_REAL_HOME',
  'MEMDA_REAL_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_TERMINAL_PROMPT',
  'CTM_TEST_HERMETIC',
  'CTM_TEST_AGENT_LAUNCH_DISABLED',
  'CTM_TEST_REAL_BROWSER',
  'CTM_SKIP_DOTENV',
  'CTM_DISABLE_MS_TUNNEL_RECOVERY',
  'MEMDA_DATA_DIR',
  'MEMDA_TELEMETRY',
  'MEMDA_NOTIFICATIONS',
  'MEMDA_DISABLE_CONNECT_SYNC',
  'NODE_OPTIONS',
  'CTM_NETWORK_MODE',
  'CTM_NETWORK_GUARD_CONTEXT',
  'CTM_TEST_TMP_ROOT',
  'CTM_TEST_RUN_ID',
  'TMPDIR',
  'TMP',
  'TEMP',
  'CTM_TEST_HOST_TMPDIR',
]);

if (HERMETICITY_KEYS.length !== 28) {
  // Guard the guard: a future edit that adds/removes a key without updating the
  // count would silently break the "28 keys" contract.
  throw new Error(`tools/lib-test-env.js: HERMETICITY_KEYS must have exactly 28 entries, has ${HERMETICITY_KEYS.length}`);
}

const NETWORK_GUARD_PATH = path.join(REPO_ROOT, 'packages', 'shared', 'network', 'external-network-guard.js');
// A silent non-zero exit of a `node --test` parent
// or file child -- no TAP plan, empty stderr -- must leave one line naming the
// process, its code and any uncaught exception. Registered for EVERY project
// (not just CTM): the observed no-plan exit was CTM's, but the failure mode is
// Node's, not a project's. See tools/test-exit-tripwire.js.
const EXIT_TRIPWIRE_PATH = path.join(REPO_ROOT, 'tools', 'test-exit-tripwire.js');
const CTM_AGENT_GUARD_PRELOAD_PATH = path.join(REPO_ROOT, 'packages', 'ctm', 'lib', 'hermetic-agent-child-process-preload.js');
const CTM_ENV_GUARD_PATH = path.join(REPO_ROOT, 'packages', 'ctm', 'tests', 'env-guard.js');
// The live-data shield preload, added to EVERY project's child NODE_OPTIONS (not just ctm)
// -- a raw `node --test` from an agent shell is what deleted the live brain, and a
// memda/root child is exactly that shell's next process. The REPO copy is used here, not
// the installed ~/.memda/bin copy: the gate must exercise the tree under test.
// Literal-segment `path.resolve(__dirname, ...)` so tools/test-impact-graph.js's planner can
// follow it (same pattern as buildSandboxCliEnv below).
const LIVE_DATA_SHIELD_PATH = path.resolve(__dirname, '..', 'packages', 'shared', 'live-data-shield.cjs');
// The A4 test-fs layer (lib/a4-test-fs.js): a test module's utf8 read of a hand-split file sees the
// file's pre-split (virtual) text. Tools carries no split entry, so here it is inert; the oss export
// ships this file as tools/lib-test-env.js and memda-oss, which keeps its own A4 entries, depends on
// it (without it ~30 source-contract tests per package read the entry glue instead of the program).
const A4_TEST_FS_PATH = path.resolve(__dirname, 'lib', 'a4-test-fs.js');

// The child-env name under which the preload above is published (see buildHermeticTestEnv). A
// fixture that has to DROP that preload -- packages/ctm/tests/helpers/detached-fixture-env.js
// -- cannot always derive the path from its own checkout: the export layout renames
// packages/ctm/ to packages/ctm/, so the path a fixture composes there and the path THIS
// module composed when it built the child env name two different files. The builder therefore hands
// the child the EXACT path it appended, and the fixture prefers that value over any path it would
// compute itself. Deliberately NOT part of HERMETICITY_KEYS: that list's length is a pinned 28-key
// contract, and this is runner metadata for one project, not a hermeticity key.
const ENV_GUARD_METADATA_ENV_KEY = 'CTM_TEST_ENV_GUARD_PATH';

// The sandbox CLI env builder: every hermetic test child's PATH is REBUILT by it, never
// the inherited one. An inherited PATH entry can be a managed plugin wrapper dir
// (`~/.claude/plugins/cache/.../bin`) whose `gh` auto-starts `gh auth login --web`.
//
// Resolved LAZILY on first use, not at load time. This module is on the load path of the
// deflake harness (tools/deflake.sh -> tools/deflake-source-snapshot.js ->
// tools/test-process-launcher.js -> tools/test-fixture.js -> here), and that harness's fixture
// repo (packages/ctm/tests-integration/run-test-suite-args.test.js, copyBinClosure)
// seeds only this directory's local `require('./x.js')` closure -- it has no packages/shared.
// (The builder lives in packages/shared/ because the gate's other fixture repos copy tools/, lib/
// and packages/shared/ whole but no project tree.) A load-time require would make that fixture
// unable to even load this file; the builder is a call-time dependency of
// buildHermeticTestEnv only. The specifier stays a literal-segment
// `path.resolve(__dirname, ...)` so tools/test-impact-graph.js's planner can follow it and
// tools/dynamic-require-lint.js (empty baseline) sees no undeclared dynamic site.
function buildSandboxCliEnv(options) {
  return require(path.resolve(__dirname, '..', 'packages', 'shared', 'sandbox-cli-env.js')).buildSandboxCliEnv(options);
}

// CTM's repository fixture executables (`claude`, `codex`, ...). They go FIRST after the
// sandbox shim dir so a fixture name can never fall through to a real installed CLI.
const CTM_HERMETIC_AGENT_BIN_DIR = path.resolve(__dirname, '..', 'packages', 'ctm', 'tests', 'helpers', 'hermetic-agent-bin');

// addNodeOptionsRequire/makeRunId/uidOf moved to tools/binary-arch.js (file-size cap) and re-exported above.

// ---------------------------------------------------------------------------
// The RUN-ROOT owner.
//
// Every runner invocation (packages/ctm/bin/run-test-suite.js,
// packages/agent/tests/run-hermetic.js, tools/test-runner-adapter.js's own default) creates
// ONE run root here and re-points TMPDIR/TMP/TEMP at it, so a test child's temp
// files land in the tree the runner already deletes on exit instead of the host's
// $TMPDIR (which otherwise accumulates thousands of entries per hour).
//
// SWEEP COST (measured on a shared Linux CI box with a large /tmp): the pre-fix shape put
// every run root DIRECTLY in the host tmp dir, so each runner start readdir'd the whole
// /tmp and then spawned one `ps` PER kept root -- several seconds of startup, which made
// any test that spawns a runner wall-clock sensitive (runner-preflight.test.js blew a 15 s
// spawn budget under parity load). Both halves are fixed here: roots live under ONE
// dedicated private parent per user, and liveness is ONE batched `ps`
// (tools/test-broker-context.js processStarts). The
// pre-fix pile is drained by a SLICED transition pass (RUN_TMP_LEGACY_BUDGET_MS per
// start, marker written only on completion) so no single start pays the whole reap.
//
// The path is deliberately SHORT: `/private/tmp/ctmruns<uid>/NXXXXXX`, 31 bytes for uid
// 501 (23 when the tmp dir is a plain `/tmp`) -- the pre-fix shape was
// `/private/tmp/ctrXXXXXX` (22). An earlier revision used the runner's own long mkdtemp name
// and broke 24 files, because macOS `sun_path` is 104 bytes INCLUDING the NUL and the
// worst in-repo socket name is 55 bytes
// (packages/ctm/tests-e2e/host-registry.test.js:25); 31 + 55 = 86 leaves
// 17 bytes of headroom -- which is why the mixed-version prefix below spends exactly ONE
// byte and neither a '-' nor an extra directory level.
//
// PRIVATE PER USER, and verified as such on every use -- rev 1 of this change put
// every root under ONE shared world-writable `/tmp/ctr` (mkdir 01777). That parent is
// refused by packages/agent/lib/client-config-lock.js `_admitDirectoryComponent`: it admits a
// sticky world-writable directory only when ROOT owns it, and a current-UID directory
// that is group- or other-writable is refused outright. Every hermetic HOME under a
// 01777 parent therefore failed lock admission (three memda-unit files: client-config-
// error-attribution, mcp-integration-tombstone, stdio-proxy-env). `/tmp/ctr-<uid>`
// at mode 0700 is admitted, and it is still ONE small readdir -- only this user's run
// roots can ever be in it.
// ---------------------------------------------------------------------------
// The `-<uid>` suffix is a NAME, not a permission: two users on one host get two
// parents, and the mode/owner checks in ensureRunTmpParent are what actually keep a
// foreign or loosened directory out.
// ALPHANUMERIC ONLY, and NOT `ctr` + 6 chars: a test's os.tmpdir() lives under this parent, and
// Claude Code encodes every non-alphanumeric path character as '-' in a project entry, which
// packages/ctm/lib/decode-project-entry.js splits on -- a '-' here multiplied its backtracking
// probes (main-sync-io-budget walk-async existsSync 3 -> 115). `ctm…` also keeps the parent out of
// RUN_TMP_LEGACY_RE (^ctr[A-Za-z0-9]{6}$), so the transition sweep can never reap it.
const RUN_TMP_PARENT = `/tmp/ctmruns${uidOf() === null ? 'nouser' : uidOf()}`;
// The ONLY mode admitted for the parent: user-only. Group or other bits are refused,
// never cleared (see ensureRunTmpParent).
const RUN_TMP_PARENT_MODE = 0o700;
// `error.code` on a refusal, so a caller (and the tests) can tell "this path is not
// ours to run in" from every other startup failure.
const RUN_TMP_PARENT_UNSAFE = 'RUN_TMP_PARENT_UNSAFE';
// Inside that parent a run root is ONE ALPHANUMERIC prefix character plus the six
// characters fs.mkdtempSync appends: /tmp/ctmruns<uid>/NXXXXXX.
//
// MIXED-VERSION COMPATIBILITY (why the prefix is not empty). This tree's sweep is
// namespace-aware (pidScope), but an OLDER runner that is already running -- a stale
// janitor/runner started before the fix, on a host that shares this tmp dir -- cannot be
// fixed retroactively: it still decides deletion from a bare numeric pid and cannot read
// the newer scope field. Its candidate grammar is the LEGACY six-character
// /^[A-Za-z0-9]{6}$/, which a seven-character `N`+6 name can never match -- so an old
// client cannot even select a root this tree created, let alone probe or delete it.
// This tree keeps BOTH shapes readable so it can still reclaim a comparable dead root in
// EITHER format:
//   - new:    `N` + 6  (what createRunTmpRoot writes now)
//   - legacy: bare 6   (what an older client wrote; a same-domain dead one is ours to reap)
// Reproduced in a PRIVATE parent: an OLD client's sweep deleted a LIVE current
// root whose six-character name still matched its grammar (it ignores the newer field).
// That reproduction proves the CAPABILITY. The actor in the landing incident itself was
// never logged, so nothing here attributes that loss to a named process.
// `ABCDEFG` (seven characters, no `N`) matches neither: no version of this code ever
// created that name.
const RUN_TMP_PREFIX = 'N';
const RUN_TMP_DIR_RE = /^(?:N)?[A-Za-z0-9]{6}$/;
// isRunTmpRoot walks UP from a candidate path looking for a run root (a per-file TMPDIR
// is nested inside one), so the walk stops at the filesystem root; this is the backstop
// for a pathological path, never a real depth (a per-file TMPDIR is one level down).
const RUN_TMP_ROOT_WALK_LIMIT = 64;
// Transition only: roots the PRE-fix shape left directly in the host tmp dir
// (`/tmp/ctrXXXXXX`) still need reaping, but that parent is the host's whole /tmp --
// readdir'ing it on every start is the cost this change removes. So it is swept at
// most once per RUN_TMP_LEGACY_INTERVAL_MS per uid, tracked by a marker file.
const RUN_TMP_LEGACY_PARENT = '/tmp';
const RUN_TMP_LEGACY_PREFIX = 'ctr';
const RUN_TMP_LEGACY_RE = /^ctr[A-Za-z0-9]{6}$/;
const RUN_TMP_LEGACY_MARKER = '.ctr-legacy-sweep';
const RUN_TMP_LEGACY_INTERVAL_MS = 24 * 60 * 60 * 1000;
// A legacy pass is TIME BOXED, and its marker is written only when the pass ran to
// the end of the candidate list. The first post-change start on a box that had
// accumulated a pre-fix pile would reap the whole pile at once -- unbounded on a
// startup path, that would blow a 15 s spawn budget on such a box. Instead each
// start reaps a slice for at most RUN_TMP_LEGACY_BUDGET_MS and the next start
// resumes, because the unwritten marker keeps the transition window open. The cost
// while a pile is draining is one host-/tmp readdir plus the slice, and it ends at
// the last root, after which the marker is written and later starts skip the readdir
// entirely.
const RUN_TMP_LEGACY_BUDGET_MS = 1500;
const RUN_TMP_LEGACY_MAX_REMOVALS = 64;
// A run root with no owner.json at all is only reaped well after any real run
// could still be starting up (Bazel's TEST_TMPDIR rationale).
const RUN_TMP_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
// Opaque records make mixed-version readers retain ownership they cannot interpret.
const RUN_TMP_OWNER_VERSION = 1;
// The SAME transition pass also drains the host tmp dir of leaked TEST-owned entries --
// one readdir, both candidate sets (sweepDeadRunRoots' leakedRe): slot-broker-test-*,
// privacy-scan-home-*, the impact-graph test's own impact-graph-*, plus the OLD flat
// cache files (`impact-graph-*.json`, `ctm-memda-impact-graph-<16 hex>.json`,
// `ctm-memda-impact-base-<20 hex>.json`), which now live in the dedicated
// ctm-memda-impact-cache/ directory instead (tools/test-impact-graph.js IMPACT_CACHE_DIR_NAME).
const LEAKED_TEST_TMP_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// A leaked entry is a small test dir/file (~1 ms to remove), not a read-only fixture run root
// (~137 ms), so it has its own per-pass cap; RUN_TMP_LEGACY_BUDGET_MS still time-boxes both.
const LEAKED_TEST_TMP_MAX_REMOVALS = 1024;
// Prefixes are matched as prefixes; the two cache spellings are whole file names (their `$`
// sits inside its own alternative). Everything else in the host tmp dir -- ctm-memda-gate*,
// ctm-memda-scoped-smoke* (release qualification keeps it on purpose), ctm-memda-test-slots
// (the live broker dir), /tmp/ctmruns<uid> -- matches no alternative and is never inspected.
// The OSS export rewrites the brand (`ctm-memda-` -> `ctm-memda-`), so the destination
// spelling falls out of the transform; nothing here is spelled twice.
const LEAKED_TEST_TMP_RE = /^(?:slot-broker-test-|privacy-scan-home-|impact-graph-test-|impact-graph-|ctm-memda-impact-graph-[0-9a-f]{16}\.json$|ctm-memda-impact-base-[0-9a-f]{20}\.json$)/;

// tools/test-broker-context.js's processStart(pid) is the ONE authority for "which
// process is this pid" (ps -o lstart= in a pinned locale), and processStarts()
// is that same authority applied to a whole batch in ONE spawn. Required LAZILY,
// inside the call, next to buildSandboxCliEnv's same-shaped lazy require: this module
// is on the load path of the fixture copier (tools/test-fixture.js -> here), which
// copies a fixture repo's own local `require('./x.js')` closure. The specifier is a
// literal './...' segment, so that copier AND tools/test-impact-graph.js's planner both
// still see the edge (test-broker-context.js was already in that closure via
// tools/test-process-launcher.js), while a fixture that never reaches this call never
// needs it loaded.
function defaultProcessStarts(pids) {
  return require('./test-broker-context.js').processStarts(pids);
}

function defaultProcessStart(pid) {
  return require('./test-broker-context.js').processStart(pid);
}

// The second half of that same module is the observer DOMAIN a numeric pid belongs to:
// kill(pid, 0) and `ps` are namespace-local, so a pid recorded on the host reads as
// ABSENT (or as a reused pid with a different start time) inside a sandbox that shares /tmp but not the
// host PID namespace. The run-root owner record therefore carries the scope its pid was
// observed in, and the sweep compares domains BEFORE it probes anything. `pidScope()` and
// `samePidScope()` are the canonical helpers, required LAZILY for the reason above; no
// second domain model is defined here.
function defaultPidScope() {
  return require('./test-broker-context.js').pidScope();
}

// Delegate observation to the canonical exported normalizer; do not duplicate its ownership rule.
function observeScope(reader) {
  return require('./test-broker-context.js').observePidScope(reader);
}

// True only when both sides name the same domain. An unknown current scope is
// never comparable; a Linux record with no scope stays uncertain; a non-Linux legacy
// record is comparable on the platform domain alone (the helper's own contract).
function scopesMatch(current, recorded) {
  return require('./test-broker-context.js').samePidScope(current, recorded);
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process. Anything else (EPERM) means it exists and we may not
    // signal it -- i.e. alive. Never treat ambiguity as death.
    return !(error && error.code === 'ESRCH');
  }
}

// Ensure the PRIVATE run-root parent (`/tmp/ctr-<uid>`) exists as a real directory this
// uid owns at exactly mode 0700, and return its realpath. Anything else is REFUSED with
// a thrown error naming the path and what was found -- never repaired, never fallen back
// from:
//   - lstat, never stat, so a SYMLINK planted at the path is refused instead of followed
//     (following one would put run roots, and the sweep's rmSync, inside its target);
//   - another uid's directory is refused (the `-<uid>` suffix means it cannot legitimately
//     be someone else's);
//   - any mode other than 0700 is refused, so a directory that was opened up to group or
//     other -- the exact shape client-config-lock refuses -- cannot be used. Only a
//     directory WE just created is ever chmod'ed.
// Falling back to the world-writable host tmp dir would silently restore the bug this
// function exists to prevent (a hermetic HOME the lock refuses), so a refusal is fatal
// to the run: a runner that cannot get a private parent must say so, loudly.
function ensureRunTmpParent({ parent = RUN_TMP_PARENT, fsImpl = fs } = {}) {
  const refuse = (detail, stat) => {
    const found = stat ? `found mode 0${(stat.mode & 0o7777).toString(8).padStart(3, '0')}, uid ${stat.uid}` : 'no stat';
    const error = new Error(`run tmp parent ${parent} is unsafe: ${detail} (${found})`);
    error.code = RUN_TMP_PARENT_UNSAFE;
    return error;
  };
  let created = false;
  try {
    fsImpl.mkdirSync(parent, { mode: RUN_TMP_PARENT_MODE });
    created = true;
  } catch (error) {
    // EEXIST is the normal case (an earlier run made it); anything else (EACCES, EROFS,
    // ENOTDIR over a missing grandparent) means the path is unusable.
    if (!error || error.code !== 'EEXIST') {
      throw refuse(`mkdirSync failed (${(error && error.code) || error})`, null);
    }
  }
  let stat;
  try {
    stat = fsImpl.lstatSync(parent);
  } catch (error) {
    throw refuse(`lstatSync failed (${(error && error.code) || error})`, null);
  }
  if (!stat.isDirectory()) {
    throw refuse(stat.isSymbolicLink() ? 'it is a symlink, and one is never followed' : 'it is not a directory', stat);
  }
  const uid = uidOf();
  if (uid !== null && stat.uid !== uid) {
    throw refuse(`it is owned by another user (this process is uid ${uid})`, stat);
  }
  // mkdirSync applies the umask, so the directory we just made can be narrower than 0700;
  // widen only ours back to exactly 0700, then verify. A directory we did NOT create is
  // never chmod'ed -- refusing is the safe behaviour.
  if (created && (stat.mode & 0o7777) !== RUN_TMP_PARENT_MODE) {
    try {
      fsImpl.chmodSync(parent, RUN_TMP_PARENT_MODE);
      stat = fsImpl.lstatSync(parent);
    } catch (error) {
      throw refuse(`chmod to 0700 failed (${(error && error.code) || error})`, stat);
    }
  }
  if ((stat.mode & 0o7777) !== RUN_TMP_PARENT_MODE) {
    throw refuse('only mode 0700 is admitted, so no other user can read or create in it', stat);
  }
  try {
    return fsImpl.realpathSync(parent);
  } catch (error) {
    throw refuse(`realpathSync failed (${(error && error.code) || error})`, stat);
  }
}

// Where THIS process creates its run root: { parent, prefix, nameRe }. The parent is
// always resolved through ensureRunTmpParent, which THROWS on a symlink, a foreign owner
// or a mode looser than 0700 -- there is deliberately no fallback to the host tmp dir,
// because the pre-fix roots left directly in `/tmp` are the cost this change removes and
// a world-writable parent is the bug it fixes.
function runTmpLocation({ parent = RUN_TMP_PARENT, prefix = RUN_TMP_PREFIX, fsImpl = fs } = {}) {
  return { parent: ensureRunTmpParent({ parent, fsImpl }), prefix, nameRe: RUN_TMP_DIR_RE };
}

// mkdtempSync appends its six characters to the PREFIX, so the parent needs a
// trailing separator when the root name carries no prefix of its own.
function runTmpPrefixArg(parent, prefix) {
  return prefix ? path.join(parent, prefix) : `${parent}${path.sep}`;
}

// Create THIS run's root: realpath'd `/private/tmp/ctr-<uid>/XXXXXX`, mode 0700, carrying
// the owner identity (pid + process start) the next runner's sweep needs to tell a
// dead run from a live one. Returns the realpath (never the `/tmp/...` symlink form)
// so callers and their children agree on one byte-for-byte string.
// The record also carries the DOMAIN that pid was observed in: a numeric pid alone
// is not identity across PID namespaces, so the sweep can only probe a record whose
// scope it can compare with its own. An unreadable scope is recorded as null -- UNKNOWN
// -- which no sweep will ever treat as this domain, so it is never deleted on a guess.
function createRunTmpRoot({ processStart: processStartFn = defaultProcessStart, pidScope: scopeReader = defaultPidScope, parent = RUN_TMP_PARENT, prefix = RUN_TMP_PREFIX, fsImpl = fs } = {}) {
  const location = runTmpLocation({ parent, prefix, fsImpl });
  const root = fsImpl.realpathSync(fsImpl.mkdtempSync(runTmpPrefixArg(location.parent, location.prefix)));
  fsImpl.chmodSync(root, 0o700);
  const owner = { pid: process.pid, start: processStartFn(process.pid), pidScope: observeScope(scopeReader) };
  fsImpl.writeFileSync(path.join(root, 'owner.json'), `${JSON.stringify({ runRootOwnerVersion: RUN_TMP_OWNER_VERSION, owner })}\n`);
  return root;
}

// The whole startup sequence for a RUNNER process, in one call so neither
// runner re-derives it:
//   1. remember the HOST tmpdir BEFORE overriding it -- host-shared paths (the slot
//      broker, the impact-graph/base-graph caches) coordinate ACROSS runs and must never
//      follow a child's disposable TMPDIR; a nested runner inherits the same value;
//   2. secure the PARENT (0700, this uid, a real directory) BEFORE anything is removed:
//      the sweep rmSync's what it finds under its parent, so a planted symlink or a
//      loosened directory must be refused while nothing has been deleted yet. The
//      resolved parent is what the sweep then walks;
//   3. sweep roots left by runs whose exit hook never ran (SIGKILL) -- the dedicated
//      parent every start, the legacy host-tmpdir location at most once per interval;
//   4. create this run's root and point TMPDIR/TMP/TEMP at it, so every child inherits
//      ONE tree that is removed with the run.
// The env var is read off the `env` OBJECT (never `process.env.CTM_*` member syntax at a
// call site), which is also what keeps the project flag-lint happy for the runners.
// Returns { root, hostTmpdir, swept, legacySwept }.
function adoptRunTmpRoot({ env = process.env, now, processStarts: processStartsFn, pidScope: scopeReader, parent, fsImpl = fs, markerPath } = {}) {
  const hostTmpdir = env.CTM_TEST_HOST_TMPDIR || os.tmpdir();
  const runParent = ensureRunTmpParent({ parent, fsImpl });
  const sweep = { processStarts: processStartsFn, pidScope: scopeReader, fsImpl, now };
  const swept = sweepDeadRunRoots({ ...sweep, parent: runParent });
  const legacySwept = sweepLegacyRunRoots({ ...sweep, hostTmpdir, markerPath });
  const root = createRunTmpRoot({ parent: runParent, fsImpl, pidScope: scopeReader });
  env.CTM_TEST_HOST_TMPDIR = hostTmpdir;
  env.TMPDIR = root;
  env.TMP = root;
  env.TEMP = root;
  return { root, hostTmpdir, swept, legacySwept };
}

// Is `dir` a run root of the shape THIS tree creates (`/tmp/ctmruns<uid>/NXXXXXX`),
// the /tmp -> /private/tmp symlink included -- OR a directory nested INSIDE one?
// Adoption is idempotent through this predicate: a caller already inside an
// adopted tree -- a project runner that inherited the root its parent adopted, or a
// root test file that starts another run -- must KEEP the tree it was given. Nesting a
// second disposable root under the first would leave the inner one behind for nothing,
// and its children would disagree with the outer run about which tree is removed at exit.
//
// The nested arm is what keeps a PER-FILE TMPDIR recognised (buildHermeticTestEnv
// creates one short subdirectory per test file INSIDE the run root, row-3-class fix):
// the run root is still the single tree the run removes, and a test file that starts a
// nested run from inside its own per-file directory must keep that tree rather than
// adopt a second run root under the run-root parent. `dir` is never DELETED because of
// this predicate: only a path createRunTmpRoot returned is ever removed.
function isRunTmpRoot(dir, { parent = RUN_TMP_PARENT, fsImpl = fs } = {}) {
  if (typeof dir !== 'string' || dir === '') return false;
  // Walk up from `dir`; the loop is bounded by the filesystem root (the empty-basename
  // '/' can never match RUN_TMP_DIR_RE) and by RUN_TMP_ROOT_WALK_LIMIT as a backstop.
  let current = path.resolve(dir);
  for (let hops = 0; hops < RUN_TMP_ROOT_WALK_LIMIT; hops += 1) {
    if (isRunTmpRootEntry(current, { parent, fsImpl })) return true;
    const enclosing = path.dirname(current);
    if (enclosing === current) break;
    current = enclosing;
  }
  return false;
}

// One directory that IS a run root: RUN_TMP_DIR_RE on the basename, under the run-root
// parent (its resolved or its realpath form, so `/tmp/...` and `/private/tmp/...` both
// match). A path in any other parent is never one of ours.
function isRunTmpRootEntry(dir, { parent = RUN_TMP_PARENT, fsImpl = fs } = {}) {
  if (!RUN_TMP_DIR_RE.test(path.basename(dir))) return false;
  const dirParent = path.dirname(path.resolve(dir));
  if (dirParent === path.resolve(parent)) return true;
  let realParent;
  try {
    realParent = fsImpl.realpathSync(parent);
  } catch {
    /* expected: no run-root parent exists yet, so no run root can name it */
    return false;
  }
  return dirParent === realParent;
}

// The launcher env a wrapper hands ITS TEST PROCESSES, given the env it wants to build
// from and the project those tests belong to. Only the ROOT project needs the extra step:
// its wrapper (tools/with-test-slots.js -> tools/test-runner-adapter.js, in process) is not a
// runner, so nothing had re-pointed its children's TMPDIR/TMP/TEMP at a disposable tree
// and every fixture a root test created under os.tmpdir() landed in the HOST temp dir
// (a mix of box-gate-test-, gate-phases-, flaky-ledger-gate- and similar dirs).
// The CTM and Memda runners already adopt their own root at startup
// (run-test-suite.js / run-hermetic.js); THIS process's own env is never touched, so its
// os.tmpdir() keeps meaning the host dir (failure-text normalization, host-shared paths).
//
// Idempotent by construction: when this process or the env handed in is ALREADY inside a
// run root -- a project runner that inherited its parent's tree, or a root test file that
// starts another run -- that tree is kept. Nesting a second disposable root under the
// first would leave the inner one behind for nothing and make children disagree about
// which tree is removed at exit.
function childLauncherEnv(baseEnv, project, { parent, fsImpl = fs, ...rest } = {}) {
  const env = { ...baseEnv };
  if (project !== 'root') return env;
  if (isRunTmpRoot(env.TMPDIR, { parent, fsImpl })) return env;
  if (isRunTmpRoot(process.env.TMPDIR, { parent, fsImpl })) return env;
  const { root } = adoptRunTmpRoot({ env, parent, fsImpl, ...rest });
  trackRunTmpRootForExit(root, { parent, fsImpl });
  return env;
}

// Every run root this process adopted for a child env, removed when the process exits
// normally -- the same contract packages/ctm/bin/run-test-suite.js gives its own
// HERMETIC_TMP_ROOT. A SIGKILLed process runs no exit hook and leaves its tree to the
// NEXT start's sweepDeadRunRoots; this covers the exits that never reach a caller's own
// cleanup. ONE exit listener per process (a wrapper may adopt more than once), and only a
// path isRunTmpRoot recognises is ever removed.
const adoptedChildRunTmpRoots = new Set();
let childRunTmpRootExitHookInstalled = false;

function trackRunTmpRootForExit(root, { proc = process, parent, fsImpl = fs } = {}) {
  if (!isRunTmpRoot(root, { parent, fsImpl })) return false;
  adoptedChildRunTmpRoots.add(root);
  if (!childRunTmpRootExitHookInstalled) {
    childRunTmpRootExitHookInstalled = true;
    proc.once('exit', () => {
      for (const dir of adoptedChildRunTmpRoots) {
        try {
          fsImpl.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* expected: best-effort removal of this process's own disposable run root on exit */
        }
      }
    });
  }
  return true;
}

function readRunRootOwner(dir, fsImpl) {
  try {
    const record = JSON.parse(fsImpl.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
    const envelope = record && typeof record === 'object'
      && (Object.hasOwn(record, 'runRootOwnerVersion') || Object.hasOwn(record, 'owner'));
    const owner = envelope ? record.owner : record;
    // {} means uncertain ownership, distinct from a null orphan. Never unwrap a
    // future, malformed or nested envelope, or let one age into deletion.
    if (envelope && (record.runRootOwnerVersion !== RUN_TMP_OWNER_VERSION
      || !owner || typeof owner !== 'object' || Array.isArray(owner)
      || Object.hasOwn(owner, 'runRootOwnerVersion'))) return {};
    if (!Number.isInteger(owner?.pid) || owner.pid <= 0
      || typeof owner.start !== 'string' || !owner.start) return envelope ? {} : null;
    return { owner, legacy: !envelope };
  } catch {
    /* expected: a run root created by a runner killed between mkdtemp and the
       owner.json write has no (or a truncated) owner file; that is the orphan case. */
    return null;
  }
}

// `fs.rmSync({recursive:true})` cannot finish a tree that contains read-only (0555)
// DIRECTORIES: unlinking a file needs WRITE permission on its directory, and the walk
// stops at the first such tree. On a shared Linux CI box this can leave hundreds of
// leftover run roots, none of them live, all kept FOREVER because a fixture tree
// (ctm-agent-bundle-inventory-*) had chmod'ed itself read-only -- and each one was
// re-probed by `ps` on every later start. Making the DEAD tree owner-writable and
// retrying the removal once reclaims them. The walk never follows a symlink (lstat),
// so a link planted inside a dead root cannot redirect the chmod elsewhere.
function makeDeadTreeWritable(root, fsImpl) {
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    let stat;
    try {
      stat = fsImpl.lstatSync(dir);
    } catch {
      continue; // vanished or unreadable: the retry's rmSync reports the real outcome
    }
    if (!stat.isDirectory()) continue;
    try {
      fsImpl.chmodSync(dir, (stat.mode & 0o777) | 0o700);
    } catch {
      /* expected: not ours to chmod (foreign mount, ACL) -- keep walking, the retry decides */
    }
    let entries;
    try {
      entries = fsImpl.readdirSync(dir);
    } catch {
      continue; // an unreadable subtree is left to the retry, which fails closed
    }
    for (const name of entries) pending.push(path.join(dir, name));
  }
}

// Best-effort removal of one DEAD run root. Returns true when the tree is gone.
function removeDeadRunRoot(dir, fsImpl) {
  try {
    fsImpl.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    /* expected: a read-only subtree -- one widening retry below, never a hard failure */
  }
  makeDeadTreeWritable(dir, fsImpl);
  try {
    fsImpl.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    /* expected: still resisting (a foreign mount, a concurrent writer) -- kept, and the
       next runner tries again rather than failing its own startup */
    return false;
  }
}

// Reap run roots left by runners that died without their exit hook -- a SIGKILL runs
// no cleanup at all, so this is the only thing that reclaims them (Bazel's "the reaper
// runs on every prepare" pattern).
//   - a root whose same-domain owner is dead (or its pid was reused) is removed;
//   - a true orphan with NO usable legacy owner.json is removed after 24 h;
//   - foreign/unknown ownership and unsupported envelopes are retained at any age;
//   - everything else is kept (a live owner, a young owner-less root still starting up).
// An owner record is only probed
// after samePidScope proves it belongs to THIS process's PID-namespace domain. A record
// from another namespace -- or one whose scope cannot be compared at all (unknown
// observer, Linux legacy record with no scope, malformed scope) -- is retained WITHOUT a
// probe and never named to the batch. ESRCH observed in another namespace is not evidence
// that the recorded process is dead; see the incident this fixes: a sandbox sharing the
// host tmp dir deleted live host run roots.
// Only directories directly under `parent` matching `nameRe` and owned by this uid are
// ever candidates, so a shared /tmp is safe.
// Liveness is checked with ONE batched probe (`processStarts`, its own batch form)
// for every IN-DOMAIN owner-bearing candidate -- never one `ps` spawn per root. An empty map
// means `ps` could not answer, which falls back to the bare liveness probe per pid,
// exactly as the single-pid null did (fail closed: a possibly-live owner is kept).
// Returns { removed: string[], kept: string[], complete: boolean } (absolute paths,
// both realpath'd parent). `complete` is false when the pass stopped early on
// budgetMs/maxRemovals -- the candidates it never examined are in NEITHER list -- so a
// caller that slices its work can tell "nothing left to do" from "resume me later".
// `leakedRe` adds a SECOND candidate set from the SAME readdir: name-matching leaked
// test-owned entries (see LEAKED_TEST_TMP_RE), stale by mtime alone (owner-independent),
// symlinks skipped rather than followed. `uid` is injectable so a test can prove the
// foreign-uid skip without owning a second account.
function sweepDeadRunRoots({
  now = Date.now(),
  processStarts: processStartsFn = defaultProcessStarts,
  pidScope: scopeReader = defaultPidScope,
  parent = RUN_TMP_PARENT,
  nameRe = RUN_TMP_DIR_RE,
  fsImpl = fs,
  budgetMs = Infinity,
  maxRemovals = Infinity,
  leakedRe = null,
  leakedMinAgeMs = LEAKED_TEST_TMP_MIN_AGE_MS,
  leakedMaxRemovals = LEAKED_TEST_TMP_MAX_REMOVALS,
  uid = uidOf(),
} = {}) {
  const removed = [];
  let rootRemovals = 0;
  let leakedRemovals = 0;
  const kept = [];
  const deadline = Date.now() + (Number.isFinite(budgetMs) ? budgetMs : Infinity);
  let complete = true;
  let realParent;
  try {
    realParent = fsImpl.realpathSync(parent);
  } catch {
    /* expected: no such parent directory -- there is nothing to sweep */
    return { removed, kept, complete };
  }
  let entries;
  try {
    entries = fsImpl.readdirSync(realParent, { withFileTypes: true });
  } catch {
    /* expected: an unreadable parent is not an error here -- sweep nothing */
    return { removed, kept, complete };
  }
  // This process's own domain, observed ONCE, through the canonical helper, BEFORE
  // any owner is probed or removed. A null answer is UNKNOWN, and an unknown observer
  // scope authorizes no owner-bearing deletion at all (an unreadable /proc is not proof
  // that someone else's run is gone).
  const currentScope = observeScope(scopeReader);
  const candidates = [];
  for (const entry of entries) {
    if (leakedRe && leakedRe.test(entry.name)) {
      // The lstat per leaked entry is the cost while a pile drains (tens of thousands of entries
      // measured), so collection is time-boxed too: past the deadline the pass is incomplete and
      // the next start resumes it.
      if (Date.now() >= deadline) {
        complete = false;
        break;
      }
      const dir = path.join(realParent, entry.name);
      let stat;
      try {
        stat = fsImpl.lstatSync(dir); // lstat: a symlink is never followed (below)
      } catch {
        continue; /* expected: the entry vanished between readdir and lstat -- nothing to do */
      }
      // A planted link is SKIPPED: never followed (its target is not ours to resolve) and
      // never unlinked (a link we did not create is not ours to remove either).
      if (stat.isSymbolicLink()) continue;
      if (uid !== null && stat.uid !== uid) continue; // another user's entry: never ours
      candidates.push({ dir, stat, owner: null, leaked: true, comparable: true });
      continue;
    }
    if (!entry.isDirectory() || !nameRe.test(entry.name)) continue;
    const dir = path.join(realParent, entry.name);
    let stat;
    try {
      stat = fsImpl.statSync(dir);
    } catch {
      continue; // vanished between readdir and stat: nothing to do
    }
    if (uid !== null && stat.uid !== uid) continue; // another user's directory: never ours
    // The record is judged as a whole: an owner whose scope is not provably this domain
    // is kept as an owner (never downgraded to the owner-less 24 h orphan rule) and is
    // filtered OUT of the batch probe below.
    const ownership = readRunRootOwner(dir, fsImpl);
    const owner = ownership?.owner;
    // Only flat legacy records may use the non-Linux unscoped compatibility rule.
    // An unsupported envelope or a new record with no known domain remains uncertain.
    const comparable = ownership === null || (!!owner
      && (ownership.legacy || (typeof owner.pidScope === 'string' && owner.pidScope.length > 0))
      && scopesMatch(currentScope, owner.pidScope));
    candidates.push({ dir, stat, owner, leaked: false, comparable });
  }
  // ONE process-table snapshot for every candidate that names an owner IN THIS DOMAIN.
  const starts = processStartsFn(candidates.filter((candidate) => candidate.owner && candidate.comparable).map((candidate) => candidate.owner.pid));
  for (const { dir, stat, owner, leaked, comparable } of candidates) {
    // Retained before any probe, and before the slice is charged: a record from another
    // namespace (or one this observer cannot compare) is neither dead nor ours to remove.
    if (!comparable) {
      kept.push(dir);
      continue;
    }
    // A missing map entry means `ps` could not answer for that pid (or at all): fall
    // back to bare liveness so a live runner's root is never reaped on a transient ps
    // failure (fail closed).
    const current = owner && starts instanceof Map ? (starts.get(owner.pid) ?? null) : null;
    const stale = leaked
      ? (now - stat.mtimeMs > leakedMinAgeMs)
      : (owner
        ? (current === null ? !processIsAlive(owner.pid) : current !== owner.start)
        : (now - stat.mtimeMs > RUN_TMP_ORPHAN_AGE_MS));
    if (!stale) {
      kept.push(dir);
      continue;
    }
    // A KEPT root costs nothing; a REMOVAL is the only expensive step (a chmod walk
    // over a read-only fixture tree, ~137 ms measured), so the slice is charged there.
    if ((leaked ? leakedRemovals >= leakedMaxRemovals : rootRemovals >= maxRemovals) || Date.now() >= deadline) {
      complete = false;
      break;
    }
    if (!removeDeadRunRoot(dir, fsImpl)) kept.push(dir);
    else {
      removed.push(dir);
      if (leaked) leakedRemovals += 1;
      else rootRemovals += 1;
    }
  }
  return { removed, kept, complete };
}

function legacySweepMarkerPath(hostTmpdir, uid = uidOf()) {
  return path.join(hostTmpdir, `${RUN_TMP_LEGACY_MARKER}.${uid === null ? 'nouser' : uid}`);
}

// The transition sweep (see RUN_TMP_LEGACY_*): reap pre-fix roots left directly in
// the host tmp dir, at most once per RUN_TMP_LEGACY_INTERVAL_MS per uid. The interval
// rather than "once ever" so a box still running a pre-fix runner alongside the new
// one keeps getting its leftovers reclaimed. The pass is SLICED by
// RUN_TMP_LEGACY_BUDGET_MS / RUN_TMP_LEGACY_MAX_REMOVALS, and the marker is written
// ONLY on a pass that reached the end of the candidate list -- so a box holding an old
// pile pays one bounded slice per start until it is drained, never 110 s in one start.
// The single host-/tmp readdir per pass stays: the alternative (a persisted queue of
// candidate paths) would need its own ownership and staleness rules for no gain while
// the pile exists, and this whole path is gone once it is drained.
// Returns { removed, kept, complete, skipped }.
function sweepLegacyRunRoots({
  now = Date.now(),
  processStarts: processStartsFn = defaultProcessStarts,
  pidScope: scopeReader = defaultPidScope,
  hostTmpdir,
  fsImpl = fs,
  markerPath,
  budgetMs = RUN_TMP_LEGACY_BUDGET_MS,
  maxRemovals = RUN_TMP_LEGACY_MAX_REMOVALS,
  leakedRe = LEAKED_TEST_TMP_RE,
  leakedMinAgeMs = LEAKED_TEST_TMP_MIN_AGE_MS,
  leakedMaxRemovals = LEAKED_TEST_TMP_MAX_REMOVALS,
  uid = uidOf(),
} = {}) {
  const host = hostTmpdir || os.tmpdir();
  const marker = markerPath || legacySweepMarkerPath(host);
  try {
    if (now - fsImpl.lstatSync(marker).mtimeMs < RUN_TMP_LEGACY_INTERVAL_MS) return { removed: [], kept: [], complete: true, skipped: true };
  } catch {
    /* expected: no marker yet (first start after the change), or an unreadable one */
  }
  const result = sweepDeadRunRoots({ now, processStarts: processStartsFn, pidScope: scopeReader, parent: host, nameRe: RUN_TMP_LEGACY_RE, fsImpl, budgetMs, maxRemovals, leakedRe, leakedMinAgeMs, leakedMaxRemovals, uid });
  // Marker ONLY on a complete pass: an incomplete one must be resumed by the NEXT
  // start, and a marker written early would hide the remaining roots for a whole
  // interval (they are dead, but they leak disk until the next interval).
  if (result.complete) {
    try {
      fsImpl.writeFileSync(marker, `${new Date(now).toISOString()}\n`);
    } catch {
      /* expected: a read-only host tmpdir -- the next start sweeps again, which is only cost */
    }
  }
  return { ...result, skipped: false };
}


// project: 'ctm' | 'memda' | 'root'
// runLiveE2e: when true, provider keys are NOT scrubbed (the e2e/live suite opts in
//   explicitly -- MEMDA_RUN_E2E=1 / an equivalent CTM live flag at the call site).
// tmpRoot: the run's own tmp directory (mkdtemp'd by the caller); HOME lands at
//   <tmpRoot>/home unconditionally -- fake $HOME is the DEFAULT in both runners now.
//   A caller that genuinely needs the real home passes it back in via
//   baseEnv.CTM_TEST_REAL_HOME / .MEMDA_REAL_HOME being read downstream, never by
//   skipping this builder.
// The provider credentials and endpoints present in `env`: the named keys, plus any
// gateway endpoint or custom-header blob, which can carry credentials for a provider the
// list does not name.
// The caller's real user cache: its own XDG_CACHE_HOME when it set one, else <real home>/.cache, where
// the OS user record stands in when no real home was passed (the same idiom as the puppeteer cache below).
function hostCacheDir(baseEnv, realHome) {
  const fromEnv = typeof baseEnv.XDG_CACHE_HOME === 'string' ? baseEnv.XDG_CACHE_HOME.trim() : '';
  if (fromEnv) return fromEnv;
  const home = realHome || os.userInfo().homedir;
  return home ? path.join(home, '.cache') : null;
}

// OSS leak prevention: the privacy engine and create-memda's pii-scan resolve the PINNED gitleaks
// at ${XDG_CACHE_HOME}/ctm-memda/tools/gitleaks/<version>/gitleaks, and a hermetic child's XDG_CACHE_HOME
// is the empty per-run dir above -- so under the gate every gitleaks-backed check read "unmeasured" and
// the real-binary privacy tests skipped. Exactly that one pinned, read-only binary is
// linked into the hermetic cache when the host has it; nothing else of the host cache is exposed. A test
// that points XDG_CACHE_HOME at its OWN empty dir still sees "absent" (that is how the absent cases work).
function linkPinnedGitleaks(xdgCache, sourceCache) {
  if (!sourceCache) return;
  const { VERSION } = require('./fetch-gitleaks');
  const segments = ['ctm-memda', 'tools', 'gitleaks', VERSION, 'gitleaks'];
  const source = path.join(sourceCache, ...segments);
  const target = path.join(xdgCache, ...segments);
  if (source === target || !fs.existsSync(source) || fs.existsSync(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(source, target);
}

function providerCredentialEnvKeys(env) {
  return Object.keys(env).filter((key) => PROVIDER_ENV_KEYS.includes(key)
    || key.endsWith('_BASE_URL') || key.startsWith('ANTHROPIC_CUSTOM_HEADERS'));
}

// The TMPDIR a TEST FILE's child gets: one short subdirectory per file, INSIDE the run
// root the runner already deletes.
//
// WHY. Until this, every file of a run shared the run root itself as its TMPDIR, so a
// file's brief `mkdtempSync(path.join(os.tmpdir(), ...))` -- and the owner marker that
// lands only just after it -- was visible to a SIBLING file's own sweep running
// concurrently in the same run. The installer suite failed intermittently with
// `staging: cannot prove <dir> is stale (no owner marker this run can read, and no pid
// in its name)` naming a directory a SIBLING had created microseconds earlier. Many
// installer test files build fixtures on os.tmpdir(), and hardening them one at a time is
// whack-a-mole; the LEVEL of the fix is the run, so each file gets its own directory and
// a file's sweep can only ever see directories its own file made.
//
// The run root itself is unchanged: it still holds every file's tree and is still
// removed, whole, at the end of the run (so nothing new leaks to the host temp dir).
//
// The NAME is a short digest, not the fixture directory name: the run root is
// deliberately short for the 103-byte sun_path budget and this is appended to it.
// isRunTmpRoot accepts a directory nested inside a run root, so childLauncherEnv still
// treats this as an adopted tree and a nested run keeps it instead of adopting a second
// run root under the run-root parent.
//
// A caller whose TMPDIR is NOT one of our run roots (a bare `node --test` outside any
// runner, or a unit test handing in its own baseEnv) keeps the previous behaviour
// exactly: nothing is created and TMPDIR is that value.
function perFileTmpDir(runTmpRoot, tmpRoot, { fsImpl = fs } = {}) {
  if (!isRunTmpRoot(runTmpRoot, { fsImpl })) return runTmpRoot;
  const name = `t${crypto.createHash('sha256').update(path.resolve(tmpRoot)).digest('hex').slice(0, 8)}`;
  const dir = path.join(runTmpRoot, name);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function buildHermeticTestEnv({ project, runLiveE2e = false, tmpRoot, baseEnv = process.env, runId } = {}) {
  if (project !== 'ctm' && project !== 'memda' && project !== 'root') {
    throw new Error(`buildHermeticTestEnv: project must be 'ctm', 'memda', or 'root', got ${JSON.stringify(project)}`);
  }
  if (!tmpRoot) {
    throw new Error('buildHermeticTestEnv: tmpRoot is required (mkdtemp a run-scoped directory and pass it in)');
  }

  const env = { ...baseEnv };
  // A child Node test process must never inherit its parent's internal runner
  // marker, or Node treats this isolated invocation as recursive and skips it.
  delete env.NODE_TEST_CONTEXT;
  // Runner policy belongs to the runner, not to a test child (see RUNNER_POLICY_ENV_KEYS).
  for (const key of RUNNER_POLICY_ENV_KEYS) delete env[key];
  // A CTM session shell exports CTM_SYNC_PEER_TOKEN (that session's live peer bearer).
  // It is never test configuration: packages/ctm/lib/remote-machine-create.js
  // _envPeerToken() prefers it over the CTM_SYNC_PEER_TOKENS map a test sets, so a
  // test that configures its own peer token got a 401 from the live session's one.
  delete env.CTM_SYNC_PEER_TOKEN;
  // The four run-scoped temp keys are always present in a
  // child env, computed from the CALLER's values (a runner that already re-pointed
  // TMPDIR passes its own root through; anything else falls back to this process's
  // os.tmpdir() BEFORE the run-root override below).
  env.CTM_TEST_HOST_TMPDIR = baseEnv.CTM_TEST_HOST_TMPDIR || os.tmpdir();
  env.TMPDIR = env.TMP = env.TEMP = perFileTmpDir(baseEnv.TMPDIR || os.tmpdir(), tmpRoot);
  const homeDir = path.join(tmpRoot, 'home');
  const realHome = baseEnv.CTM_TEST_REAL_HOME || baseEnv.MEMDA_REAL_HOME || baseEnv.HOME || '';

  fs.mkdirSync(homeDir, { recursive: true });
  const xdgConfig = path.join(tmpRoot, 'xdg-config');
  const xdgCache = path.join(tmpRoot, 'xdg-cache');
  const xdgData = path.join(tmpRoot, 'xdg-data');
  const xdgState = path.join(tmpRoot, 'xdg-state');
  for (const dir of [xdgConfig, xdgCache, xdgData, xdgState]) fs.mkdirSync(dir, { recursive: true });

  env.HOME = homeDir;
  env.CTM_TEST_REAL_HOME = realHome;
  env.MEMDA_REAL_HOME = realHome;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_CACHE_HOME = xdgCache;
  env.XDG_DATA_HOME = xdgData;
  env.XDG_STATE_HOME = xdgState;
  linkPinnedGitleaks(xdgCache, hostCacheDir(baseEnv, realHome));

  // The dedicated offline npm cache -- seeding and the npm_* fragment live in
  // tools/npm-offline-cache.js#hermeticNpmCacheEnv, required lazily here (see its header for the why).
  Object.assign(env, require('./npm-offline-cache.js').hermeticNpmCacheEnv({ baseEnv }));

  // Git isolation knobs (Bazel hermeticity / git-config(1)) -- a test's OWN git
  // spawn (via tools/git-test-env.js's sanitizedGitEnv()) still inherits these two, so
  // even a fixture repo never reads this host's global/system gitconfig.
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];

  // The guard's two variables are the one pair of runner-owned values that must OUTLIVE
  // the caller's allow-list (see TMP_LEAK_GUARD_ENV_KEYS above): a nested runner started
  // by a test child reads the owner pid from here, so the guard cannot blame that nested
  // run for a marker another process created. baseEnv wins when it genuinely carries the
  // value; otherwise the owner's own env is used.
  for (const key of TMP_LEAK_GUARD_ENV_KEYS) {
    const value = env[key] ?? process.env[key];
    if (value !== undefined && value !== '') env[key] = value;
  }

  env.CTM_TEST_HERMETIC = '1';
  env.CTM_TEST_AGENT_LAUNCH_DISABLED = '1';
  // Release mode forbids skips, so it supplies the real browser
  // a hermetic test may gate on; every other run keeps it off.
  const releaseRun = baseEnv.CTM_TEST_RELEASE_MODE === '1' || baseEnv.MEMDA_TEST_RELEASE_MODE === '1';
  env.CTM_TEST_REAL_BROWSER = releaseRun ? '1' : '0';
  // Companion: the flag alone is not the capability. Puppeteer resolves its browser
  // cache from $HOME when its module is first loaded, and a hermetic child's $HOME is the per-run
  // fake -- so the five real-browser files, now switched ON, died in
  // milliseconds with `managed browser runtime is unavailable` ("Could not find Chrome ...
  // which is: <tmpRoot>/home/.cache/puppeteer"). A test file cannot repair this itself: the
  // assignment has to happen before the child's own `require('puppeteer')`, and a top-level
  // `process.env` write in a test is exactly what tools/env-mutation-lint.js forbids. So release
  // mode hands over the real host cache here, next to the flag that needs it. Non-release
  // children never reach a launch (the flag above is '0'), so they keep the hermetic $HOME and
  // no host cache path at all. An explicit PUPPETEER_CACHE_DIR from the caller always wins.
  if (releaseRun && !env.PUPPETEER_CACHE_DIR) {
    // realHome is '' whenever baseEnv came through tools/test-fixture.js's allowlist (HOME is not
    // on it), so fall back to the OS user record, which $HOME cannot shadow -- the same idiom
    // packages/agent/tests-integration/mcp-gateway-census-gate.test.js uses.
    const hostHome = realHome || os.userInfo().homedir;
    env.PUPPETEER_CACHE_DIR = path.join(hostHome, '.cache', 'puppeteer');
  }
  // Same companion for Memda's own Chrome discovery (packages/agent/tools/chrome-automation.js), which
  // looks only at installed browsers: a Linux gate host without a system Chrome made
  // browser-screenshot-tool skip in release mode. Release mode hands it the newest
  // Puppeteer-managed Chrome in that same cache. macOS
  // keeps its installed-browser candidates; an explicit MEMDA_CHROME_PATH always wins.
  if (releaseRun && !env.MEMDA_CHROME_PATH && process.platform === 'linux' && env.PUPPETEER_CACHE_DIR) {
    const managed = newestManagedChrome(env.PUPPETEER_CACHE_DIR);
    if (managed) env.MEMDA_CHROME_PATH = managed;
  }
  env.CTM_SKIP_DOTENV = '1';
  // A hermetic CTM never seeds repo trust ON at first boot. Its temp data dir has
  // no .env, so tools/setup.js would write the fresh-install marker; a process-env 0 wins over it.
  env.CTM_REPO_TRUST_FIRST_RUN = '0';
  env.CTM_DISABLE_MS_TUNNEL_RECOVERY = '1';

  env.MEMDA_DATA_DIR = path.join(tmpRoot, 'memda-data');
  fs.mkdirSync(env.MEMDA_DATA_DIR, { recursive: true });
  env.MEMDA_TELEMETRY = '0';
  env.MEMDA_NOTIFICATIONS = '0';
  env.MEMDA_DISABLE_CONNECT_SYNC = '1';

  // Stale metadata must never survive construction: the value set below names the preload THIS
  // call appends, and an inherited one (this process may itself be a test child built by another
  // checkout's lib-test-env.js) would name a file this child does not carry (see
  // ENV_GUARD_METADATA_ENV_KEY).
  delete env[ENV_GUARD_METADATA_ENV_KEY];

  // Live-data guard armed: no process launched from a test child can claim the
  // daemon's role or the embedded-brain override.
  for (const key of testTierConstants().LIVE_DATA_GUARD_ENV_KEYS) delete env[key];
  // Provider-home overrides go too, UNCONDITIONALLY: the fake HOME above holds in
  // both modes, so an inherited CODEX_HOME/CLAUDE_CONFIG_DIR/etc. would be the only
  // route from here to the user's real provider state (see PROVIDER_HOME_ENV_KEYS).
  for (const key of PROVIDER_HOME_ENV_KEYS) delete env[key];
  // Data-home overrides go too, UNCONDITIONALLY and for every project: an inherited
  // CTM_DATA_DIR/CTM_BACKUP_DIR/MEMDA_BACKUP_DIR is a developer's LIVE data home, and a
  // child's own DB must never back up into it (see DATA_HOME_ENV_KEYS). Deliberately
  // below MEMDA_DATA_DIR's assignment above, so the pinned value is not what is deleted.
  for (const key of DATA_HOME_ENV_KEYS) delete env[key];

  // A Memda child never inherits a CTM address -- the inherited
  // CTM_PORT/DEV_CTM_PORT/CTM_BASE_URL/CTM_API_BASE_URL/CTM_SESSION_MEMORY_API_BASE_URL
  // are deleted and the existing no-CTM switch is set, so production code under test
  // resolves "no CTM" instead of defaulting to the primary on 3456. Applies to every
  // Memda tier (live e2e included). An explicit base URL set by the test itself still wins.
  if (project === 'memda') {
    for (const key of MEMDA_CTM_ADDRESS_ENV_KEYS) delete env[key];
    env.MEMDA_CTM_API = '0';
  }

  let nodeOptions = env.NODE_OPTIONS || '';
  nodeOptions = addNodeOptionsRequire(nodeOptions, NETWORK_GUARD_PATH);
  // Outside the `if (project === 'ctm')` block on purpose -- every test
  // child of every project gets the exit tripwire (silent unless this process is
  // the `node --test` parent or one of its `*.test.js` file children).
  nodeOptions = addNodeOptionsRequire(nodeOptions, EXIT_TRIPWIRE_PATH);
  // OUTSIDE the `if (project === 'ctm')` block on purpose -- every test child of every
  // project carries the live-data shield, so a raw `node --test` (or a plain `node file.js`)
  // cannot destroy a marked live CTM/Memda data dir, whatever project it belongs to.
  nodeOptions = addNodeOptionsRequire(nodeOptions, LIVE_DATA_SHIELD_PATH);
  // Every project: a split entry can live in any package of an export.
  nodeOptions = addNodeOptionsRequire(nodeOptions, A4_TEST_FS_PATH);
  if (project === 'ctm') {
    nodeOptions = addNodeOptionsRequire(nodeOptions, CTM_AGENT_GUARD_PRELOAD_PATH);
    nodeOptions = addNodeOptionsRequire(nodeOptions, CTM_ENV_GUARD_PATH);
    // The EXACT path just appended, so a fixture in another checkout can drop this preload by name
    // instead of guessing at it (see ENV_GUARD_METADATA_ENV_KEY). 'ctm' only: a 'memda'/'root'
    // child carries no env-guard preload, so a value here would describe a preload it does not have.
    env[ENV_GUARD_METADATA_ENV_KEY] = CTM_ENV_GUARD_PATH;
  }
  env.NODE_OPTIONS = nodeOptions;

  env.CTM_NETWORK_MODE = runLiveE2e ? 'allowlist' : 'local-only';
  env.CTM_NETWORK_GUARD_CONTEXT = runLiveE2e ? `${project}-e2e` : `${project}-tests`;

  env.CTM_TEST_TMP_ROOT = tmpRoot;
  env.CTM_TEST_RUN_ID = runId || makeRunId();

  if (!runLiveE2e) {
    for (const key of providerCredentialEnvKeys(env)) delete env[key];
  }
  // Every *_BASE_URL was just stripped, so a CTM child that reads CTM over loopback
  // (lib/landing/forward-pool-transport.js#resolveApiBaseUrl) would otherwise resolve the primary
  // on 3456. Point it at a refusing port so a stray read fails closed; a test that spawns its own
  // child with a loopback fake sets that child's address explicitly.
  if (project === 'ctm' && !env.CTM_API_BASE_URL) env.CTM_API_BASE_URL = 'http://127.0.0.1:1';

  // PATH is rebuilt from the sandbox allow-list (shim dir first, then the CTM
  // fixture bin for `ctm`), the no-prompt/no-browser vars are set and the credential
  // token vars are deleted. `stateDir: tmpRoot` roots GH_CONFIG_DIR and the tripwire log
  // inside the run's own tmp tree. HOME here is the fake home just set above, which is why
  // the builder does not need `realHome`.
  return buildSandboxCliEnv({
    baseEnv: env,
    prepend: project === 'ctm' ? [CTM_HERMETIC_AGENT_BIN_DIR] : [],
    stateDir: tmpRoot,
  });
}

// `TIER_FILE_TIMEOUT_MS` -- the
// per-tier `--test-timeout` table both runners derive a file's default from -- and
// `LIVE_DATA_GUARD_ENV_KEYS` are DEFINED in the shipped module and reached through
// `testTierConstants()` above (re-exported through getters at the bottom of this file).
// They live there, not here, because a SHIPPED module may not require this file. The per-file
// override table below stays here: only the runners read it.

// Files whose REAL contract is heavier than their PATH's tier, given a per-file timeout
// matched to that contract instead of the directory default. Deliberately a short,
// evidence-gated list, not a general escape hatch: add a row only with recorded runner
// timings showing the file at >80% of its tier budget -- the same bar a tier bump states for a move
// to the next tier, and a row is the alternative when that move is not available.
//
// Keyed on the SAME stripped, repository-relative spelling `tierForFile` normalizes to
// (stripOwnedComponentPrefix(normalizeRelFile(...))), so one row matches both the gate's
// in-project spelling (tests/... or tests-integration/...) and the repo-root spelling
// (packages/ctm/tests...). Consumed by `fileTimeoutMsFor` AFTER the env override and
// BEFORE the tier default -- see the precedence note above. Because the owned-component prefix
// is stripped, a row is project-agnostic: it matches ANY project that carries the same
// tier-relative path, so a row is only safe for a basename no other project's matching tier
// carries.
//
// `tests-integration/render-dev-server-identity.test.js` (ctm) is here on evidence: its product
// assertions pass on every run, yet the file has been observed at 83-101% of the 300 s integration
// budget (once killed), because its own dev-server boots stretch under host load. 600_000 ms is
// 2x the worst observed run, so a genuine hang is still caught inside 10 minutes.
// (900_000, the existing e2e tier, is the alternative if consistency with the file's
// e2e-weight classification is preferred over doubling the worst observed run.)
//
// `tests-integration/build-surface-safety.test.js` (create-memda) is here on the same evidence
// rule: it passes on every run, yet was measured near the top of the 300 s integration budget,
// because its template build / install-surface checks stretch with the host. The stripped key is
// unambiguous -- no other project carries an integration-tier file of this basename -- so the row
// matches only create-memda's file. 600_000 ms is ~2x the worst observed run, so a genuine hang is
// still caught inside 10 minutes.
//
// `tests/split-file-ledgers.test.js` (root) is here on that same bar -- a killed run at 100% of
// its 60 s unit budget -- but a row, not a tier move, is the chosen route: it is a split family
// whose relocation is not admitted for a repo-root `tests/` entry (the relocation proof
// keys on a `<project>/tests/` layout), and moving the generated fragment would need a bridge
// file for its `../../helpers/fixture-tree` require. Evidence: a run was killed at 60 000 ms
// (100% of the unit budget); its isolated rerun passed comfortably, and a 10-run deflake held
// 10/10. 180_000 ms is 3x the unit budget, so a genuine hang is still caught inside 3 minutes.
//
// `tests/release-baseline.test.js` (root) is here on that same bar and for the same reason (a
// split family at the repo root). Evidence: a run was killed at 60 000 ms (100% of the unit
// budget); a 10-run deflake held 10/10, and five serial singles also passed. Its four
// destination/source refusal matrices spend several seconds each on filesystem fixtures.
// 180_000 ms is 3x the unit budget. The key is unique: no project carries another unit-tier file
// of this basename.
//
// `tests/gate-phase-selection.test.js` and the cohort-defer test (root) are here
// on that same bar, and for the same reason a tier move is not admitted (repo-root `tests/`).
// Evidence: a run was killed at 60 000 ms ("possible synchronous spin"); it is not a spin. Serial
// singles passed just over 100% of the unit budget, and 10-run deflakes held 10/10.
// One gate-phase-selection case takes ~20 s alone; six cohort-defer cases take a
// few seconds each. 180_000 ms is 3x the unit budget. Both keys are unique: no project carries
// another unit-tier file of either basename.
// landing-fence-real-load: one clean run sets a 3x per-attempt budget (~60 s);
// the contended run is two killed attempts plus the launcher's 120 s starved-rerun wait, then a short
// control run, at the 300 s tier edge.
// run-test-suite-rerun: 13 cases that each drive a REAL nested runner (rerun, shard lane, merged
// receipts), so it is long, not hung. Two runs were both killed at 300 s with 6 of 13 TAP records
// passed, at 12-47 s per case. A split is not admitted: tests-integration/ is at its file-count
// ceiling. 900_000 ms is the e2e/slow budget, ~2x the projected loaded run of 13 such cases.
// `tests/ctm-lazy-requires.test.js` (ctm) boots TWO real CTM servers (small + standard profile, the
// boot-shape pins). A run was killed at the 60 s unit budget, and a loaded single failed both boots
// at the 27 s unit readiness guard; with the budget raised the same single passed 10/10 cases, and a
// 10-run deflake held 10/10. A move is not admitted:
// tests-integration/ is at its file-count ceiling. 180_000 ms is 3x the unit budget; the test sizes
// its readiness guards from this row via fileTimeoutMsFor. The key is unique across projects.
// `tests/soak-drive.test.js` and `tests/shadow-soak.test.js` (root, the cutover soak tooling) drive
// 60+ cases each against real child processes and timers, so they are long, not hung.
// soak-drive was killed at the 60 s unit budget with all 13 TAP records passed, and also reddened
// shadow-soak; singles on main passed 63/63 and 60/60. 300_000 ms is the integration budget, ~2.7x
// the worst observed run. Both keys are unique:
// no project carries another unit-tier file of either basename.
//
// `tests/plugin-install-pack.test.js` (shared's own unit tier) clears that same bar, and a tier move is
// not admitted here either: the gate's `shared` phase runs
// `node --test tests/*.test.js storage/tests/*.test.js` (tools/test-gate.sh), so a file moved under
// packages/shared/tests-integration/ would run only when the planner selects it -- a coverage loss. It
// runs a REAL offline `npm install` of the packed relay tarball, so its cost tracks the host, not the
// code: clean singles passed near the top of the unit budget, and a run was killed
// at 60 000 ms (100% of the budget, "possible synchronous spin") with the child inside that npm call.
// Its own deps already allow npm `timeout: 120_000` per call, so 60 000 ms sits BELOW the one call it
// must accommodate. 300_000 ms is the integration budget that move would have conferred.
// `tests-integration/transcript-store.test.js` (ctm) is here on that bar: a release-mode full
// gate killed it at 300 000 ms as a `starved` file kill, and the machine flake store carries
// earlier `starved` (file) kills for it. It passes on every run -- measured on an unchanged tree at
// 75-84% of the integration budget -- and most of that is ONE test, the 50-trial v2 race at
// `tests-integration/transcript-store.test.js:2243`, whose per-trial temp-DB clone plus ingest
// passes are I/O-latency bound (the child sits in `D`), not CPU bound. The stripped key is
// unambiguous -- `git ls-files` carries it only as
// packages/ctm/tests-integration/transcript-store.test.js -- so the row matches only that file.
// 600_000 ms is ~2.3x the worst measured run, so a genuine hang is still caught inside 10 minutes.
//
// `tests-integration/migrate-cli.test.js` (ctm) is here on that same bar: a release-mode full gate
// killed it at just over 300 s (100% of the 300 s integration budget) as a `starved` file kill, and
// the machine flake store carries earlier `starved` events for it. It passes on every run --
// measured single file, release shape, unloaded, at 92-95% of the integration budget -- so a loaded
// host starves it before it can finish rather than the file hanging. The stripped key is unambiguous
// -- `git ls-files` carries it only as packages/ctm/tests-integration/migrate-cli.test.js; the
// installer project's own tests/migrate-cli.test.js is a different, unit-tier key -- so the row
// matches only that file. 600_000 ms is ~2.1x the worst measured run, so a genuine hang is still
// caught inside 10 minutes.
//
// `tests/goal-controller-recovery.test.js` (memda) is here on that bar: consecutive full gates
// killed it just over the 60 s unit budget, while it passes on every run -- measured at 65-99% of
// the unit budget across three single-file runs -- so a loaded host starves it first. The stripped
// key is unambiguous -- `git ls-files` carries it only as
// packages/agent/tests/goal-controller-recovery.test.js -- so the row matches only that file. 180_000 ms is
// ~3x the unit budget, so a genuine hang is still caught inside 3 minutes.
//
// `tests-integration/owner-asks-three-instance.test.js` (ctm) boots four real CTM instances (two
// hubs, a box, a flag-off box) and restarts the box once. A 10-run deflake held 8/10: the eight
// passes ran at 82-87% of the 300 s integration budget and BOTH failures were the 300 s tier kill
// under heavy host load, the first with all six finished records passing ("not a hang"). 600_000 ms
// is ~2.3x the worst passing run, so a genuine hang is still caught inside 10 minutes. The key is
// unique: no other project carries an integration-tier file of its basename.
const PER_FILE_TIMEOUT_MS = Object.freeze({
  'tests-integration/run-test-suite-rerun.test.js': 900_000,
  'tests-integration/landing-fence-real-load.test.js': 600_000,
  'tests-integration/owner-asks-three-instance.test.js': 600_000,
  'tests-integration/render-dev-server-identity.test.js': 600_000,
  'tests-integration/build-surface-safety.test.js': 600_000,
  'tests-integration/transcript-store.test.js': 600_000,
  'tests/split-file-ledgers.test.js': 180_000,
  'tests/release-baseline.test.js': 180_000,
  'tests/gate-phase-selection.test.js': 180_000,
  'tests/export-cohort-defer.test.js': 180_000,
  'tests/ctm-lazy-requires.test.js': 180_000,
  'tests/soak-drive.test.js': 300_000,
  'tests/shadow-soak.test.js': 300_000,
  'tests/plugin-install-pack.test.js': 300_000,
  'tests-integration/migrate-cli.test.js': 600_000,
  'tests/goal-controller-recovery.test.js': 180_000,
});

function normalizeRelFile(file, projectRoot) {
  const value = String(file || '');
  const relative = projectRoot && path.isAbsolute(value) ? path.relative(projectRoot, value) : value;
  return relative.split(path.sep).join('/');
}

// Repository-root invocations may prefix a tier with one known owned component directory. The
// directories come from the ONE layout table (tools/lib-repo-layout.js#projectDirs), never from a
// literal: the OSS export moves packages/ctm/ -> packages/ctm/, packages/agent/ -> packages/agent/,
// packages/installer/ -> packages/installer/ and packages/shared/ -> packages/shared/, so a literal prefix is
// true in one tree and stale in the other (the same rule tools/layout-literal-lint.js applies to
// test files). The set is the SAME four projects as before -- `ctm-relay` is deliberately absent,
// as it always was; a project this tree does not carry (the export drops the relay entirely) is
// simply missing from the alternation.
//
// Resolved ONCE, at load, from this module's own repository root: a per-file filesystem walk
// would put a stat in every tier lookup. Longest first, so `packages/shared/storage/` is stripped before
// its own parent `packages/shared/`; anchored (`^`) and escaped, so a directory name is matched literally
// and never as a pattern. Unrelated and nested paths keep the unit fallback: only a prefix at
// position 0 is stripped.
const OWNED_COMPONENT_PROJECTS = Object.freeze(['shared-storage', 'ctm', 'memda', 'create-memda']);

function escapeRegExpLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ownedComponentPrefixes(root = REPO_ROOT) {
  const dirs = projectDirs(root);
  const prefixes = [];
  for (const project of OWNED_COMPONENT_PROJECTS) {
    const dir = dirs[project];
    if (!dir) continue; // expected: this tree does not carry the project
    prefixes.push(`${dir}/`);
    // packages/shared/storage is dispatched as its own component inside shared-storage's directory.
    if (project === 'shared-storage') prefixes.push(`${dir}/storage/`);
  }
  return prefixes.sort((a, b) => b.length - a.length);
}

const OWNED_COMPONENT_PREFIXES = Object.freeze(ownedComponentPrefixes());
const OWNED_COMPONENT_PREFIX = OWNED_COMPONENT_PREFIXES.length === 0
  ? null
  : new RegExp(`^(?:${OWNED_COMPONENT_PREFIXES.map(escapeRegExpLiteral).join('|')})`);

function stripOwnedComponentPrefix(rel) {
  return OWNED_COMPONENT_PREFIX === null ? rel : rel.replace(OWNED_COMPONENT_PREFIX, '');
}

// tests-e2e/... and tests-integration/... are the directory-tiered roots;
// a Playwright rendering spec lives under tests/rendering/ inside the unit
// tier's own directory but is an e2e-weight file in practice (real browser + real
// terminal render loop), so it is classified as 'e2e' even though its PATH starts
// with tests/. Everything else defaults to 'unit'.
function tierForFile(file, projectRoot) {
  const rel = stripOwnedComponentPrefix(normalizeRelFile(file, projectRoot));
  if (rel.startsWith('tests-slow/')) return 'slow';
  if (rel.startsWith('tests-e2e/')) return 'e2e';
  if (rel.startsWith('tests-integration/')) return 'integration';
  if (rel.startsWith('tests/rendering/')) return 'e2e';
  return 'unit';
}

function fileTimeoutMsFor(file, { env = process.env, envKey, projectRoot } = {}) {
  if (envKey) {
    const raw = env[envKey];
    if (raw !== undefined) {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  // Per-file exception (env override above still wins for every file). Keyed on the same
  // normalization `tierForFile` uses, so it matches both the in-project and repo-root
  // spellings; falls through to the tier default for every other file.
  const rel = stripOwnedComponentPrefix(normalizeRelFile(file, projectRoot));
  return PER_FILE_TIMEOUT_MS[rel] ?? testTierConstants().TIER_FILE_TIMEOUT_MS[tierForFile(file, projectRoot)];
}

module.exports = {
  HERMETICITY_KEYS,
  GIT_CONTEXT_ENV_KEYS,
  PROVIDER_ENV_KEYS,
  providerCredentialEnvKeys,
  // Read through the shipped module (see `testTierConstants` above) so the VALUE stays
  // single-sourced. A getter keeps this file loadable where the shipped module is absent (a
  // script-directory-only fixture tree); it throws only for a caller that actually reads it there.
  get LIVE_DATA_GUARD_ENV_KEYS() { return testTierConstants().LIVE_DATA_GUARD_ENV_KEYS; },
  PROVIDER_HOME_ENV_KEYS,
  DATA_HOME_ENV_KEYS,
  RUNNER_POLICY_ENV_KEYS,
  MEMDA_CTM_ADDRESS_ENV_KEYS,
  NETWORK_GUARD_PATH,
  EXIT_TRIPWIRE_PATH,
  CTM_AGENT_GUARD_PRELOAD_PATH,
  CTM_ENV_GUARD_PATH,
  LIVE_DATA_SHIELD_PATH,
  ENV_GUARD_METADATA_ENV_KEY,
  get TIER_FILE_TIMEOUT_MS() { return testTierConstants().TIER_FILE_TIMEOUT_MS; },
  // Exposed so a unit test can pin the arch filter with a fake header
  // (no real Chrome needed) — see tests/lib-test-env-tiers.test.js.
  binaryArch,
  newestManagedChrome,
  PER_FILE_TIMEOUT_MS,
  stripOwnedComponentPrefix,
  tierForFile,
  fileTimeoutMsFor,
  buildHermeticTestEnv,
  makeRunId,
  RUN_TMP_PARENT,
  RUN_TMP_PARENT_MODE,
  RUN_TMP_PARENT_UNSAFE,
  RUN_TMP_PREFIX,
  RUN_TMP_DIR_RE,
  RUN_TMP_LEGACY_PARENT,
  RUN_TMP_LEGACY_PREFIX,
  RUN_TMP_LEGACY_RE,
  RUN_TMP_LEGACY_MARKER,
  RUN_TMP_LEGACY_INTERVAL_MS,
  RUN_TMP_LEGACY_BUDGET_MS,
  RUN_TMP_LEGACY_MAX_REMOVALS,
  RUN_TMP_ORPHAN_AGE_MS,
  LEAKED_TEST_TMP_MIN_AGE_MS,
  LEAKED_TEST_TMP_MAX_REMOVALS,
  LEAKED_TEST_TMP_RE,
  ensureRunTmpParent,
  runTmpLocation,
  removeDeadRunRoot,
  createRunTmpRoot,
  sweepDeadRunRoots,
  sweepLegacyRunRoots,
  legacySweepMarkerPath,
  adoptRunTmpRoot,
  isRunTmpRoot,
  childLauncherEnv,
  trackRunTmpRootForExit,
};

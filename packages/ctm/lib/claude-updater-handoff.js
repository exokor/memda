'use strict';

// claudeUpdaterHandoff.
//
// The problem. On a machine where Claude Code is an npm-global install, a
// long-lived Claude LEAD session that runs an OLDER version has its built-in auto-updater re-run
// `npm install -g @anthropic-ai/claude-code@<same version>` about once a minute. Each npm reify leaves
// `…/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe` as a 0644 placeholder for ~5 s, so any
// exec of claude inside that window fails (EACCES / "claude CLI not found"). Claude Code's ripgrep is
// run by exec'ing that same path with argv0 `rg`, so the failure surfaces as `posix_spawn 'rg'`
// (the npm stub binary; workaround: DISABLE_AUTOUPDATER).
//
// The fix. When CTM's OWN auto-updater owns claude-code updates on this machine, CTM
// turns the in-session updater OFF for its Claude LEAD sessions (`DISABLE_AUTOUPDATER=1`). Updates do
// not stop — they move to the updater that waits for idle sessions, so the absolute
// anti-goal "never inject DISABLE_AUTOUPDATER" holds
// only where CTM's updater is off (this hand-off supersedes it for that one condition).
//
// The condition, exactly: a CTM-spawned Claude LEAD session gets DISABLE_AUTOUPDATER=1 iff
//   (a) agent-auto-update.json has `enabled === true`  (CTM's updater owns updates), AND
//   (b) the resolved claude install is `npm-global`, AND
//   (c) `CTM_CLAUDE_UPDATER_HANDOFF !== '0'`.
// Anti-goal: never set it where CTM's updater is off, or for native/system-pkg installs.
//
// The launch resolver (lib/create/resolve-launch-params.js) is a synchronous span — no awaits — and a
// synchronous file read on the launch path is banned (bin/main-thread-lint.js: no new unledgered
// sync-api). So this module never reads the state file synchronously. Instead it keeps an IN-MEMORY
// snapshot of the SAME file with the SAME normalisation as lib/agent-auto-update.js#createStateFile():
// refreshAutoUpdateState() reads it asynchronously and stores {enabled: raw.enabled === true}; the
// sync reader readAutoUpdateStateCached() answers from that snapshot and, when it is missing or stale,
// schedules a background refresh for the NEXT launch. The snapshot is primed at module load (CTM
// restores sessions long after require time, so a restored lead reads a primed snapshot). Every read
// failure is HANDLED to `false` (fail open to today's behaviour — the in-session updater is left
// alone), so a broken read can never break or change a launch.

const fs = require('fs');
const path = require('path');
const { AGENT_DEFINITIONS } = require('./agent-definitions');
const agentCliCache = require('./agent-cli-cache');
const { detectInstallSource } = require('./agent-upgrade-planner');
const { getDataDir } = require('./data-dir');

const HANDOFF_FLAG = 'CTM_CLAUDE_UPDATER_HANDOFF';
const CLAUDE_AGENT_ID = 'claude-code';
const CLAUDE_AGENT_CLI = 'claude';
// The state file lib/agent-auto-update-runtime.js#createStateFile reads: <dataDir>/agent-auto-update.json.
const AUTO_UPDATE_STATE_FILE = 'agent-auto-update.json';
// A snapshot older than this is stale: the sync reader still returns it (a slightly old answer beats no
// answer) and schedules a background refresh so the NEXT launch sees the fresh value.
const SNAPSHOT_TTL_MS = 30_000;

// The fail-open answer, shared and frozen so a caller cannot mutate it into a wrong state.
const AUTO_UPDATE_OFF = Object.freeze({ enabled: false });

/**
 * The pure predicate: true iff CTM's updater owns the install AND the flag does not opt out.
 * `env.CTM_CLAUDE_UPDATER_HANDOFF` is unset-or-`'1'` -> ON; exactly `'0'` -> OFF.
 */
function claudeUpdaterHandoff({ autoUpdateState, installSource, env } = {}) {
  return env?.[HANDOFF_FLAG] !== '0'
    && autoUpdateState?.enabled === true
    && installSource === 'npm-global';
}

// ── The in-memory state snapshot ────────────────────────────────────────────────────────────────
// Keyed by the RESOLVED state-file path, so two dataDirs never share a snapshot.
//   _snapshots: path -> { snapshot, at }   (the last completed async read)
//   _inflight:  path -> Promise            (the read currently running for that path)
const _snapshots = new Map();
const _inflight = new Map();

function autoUpdateStatePath(dataDir) {
  return path.join(String(dataDir ?? ''), AUTO_UPDATE_STATE_FILE);
}

/**
 * Read `<dataDir>/agent-auto-update.json` ASYNCHRONOUSLY and store the normalised snapshot
 * (`{ enabled: raw.enabled === true }` — the same normalisation as
 * lib/agent-auto-update.js#createStateFile().read()). Any failure (no file yet, unreadable, legacy
 * JSON) stores "off", which keeps the handoff FALSE — fail open to today's behaviour. Concurrent
 * calls for the same path share ONE in-flight promise, so a burst of launches reads the file once.
 */
function refreshAutoUpdateState(dataDir) {
  const file = autoUpdateStatePath(dataDir);
  const running = _inflight.get(file);
  if (running) return running;
  const pending = (async () => {
    try {
      let snapshot = AUTO_UPDATE_OFF;
      try {
        const raw = JSON.parse(await fs.promises.readFile(file, 'utf8')) || {};
        snapshot = { enabled: raw.enabled === true };
      } catch (e) {
        // HANDLE: no file yet, or unreadable/legacy, means CTM's updater is treated as off.
        snapshot = AUTO_UPDATE_OFF;
      }
      _snapshots.set(file, { snapshot, at: Date.now() });
      return snapshot;
    } finally {
      // Clear the in-flight slot in the SAME tick the read settles, so the next stale read starts a
      // fresh one rather than adopting a finished promise.
      _inflight.delete(file);
    }
  })();
  _inflight.set(file, pending);
  return pending;
}

/**
 * The SYNCHRONOUS input: answer from the in-memory snapshot, never from disk (a sync read on the
 * launch path is banned — bin/main-thread-lint.js). No snapshot yet -> the fail-open "off". A missing
 * or >SNAPSHOT_TTL_MS-old snapshot schedules a background refresh (fire-and-forget, REPORTed on
 * failure) so the NEXT launch sees the fresh value; a stale-but-present snapshot is still returned.
 * Never throws.
 */
function readAutoUpdateStateCached(dataDir, { now = Date.now } = {}) {
  const file = autoUpdateStatePath(dataDir);
  const entry = _snapshots.get(file);
  const fresh = !!entry && (now() - entry.at) < SNAPSHOT_TTL_MS;
  if (!fresh) {
    void refreshAutoUpdateState(dataDir).catch((e) => {
      // REPORT: a background refresh failure only warns; the caller still gets the fail-open state.
      console.warn('[claude-updater-handoff] auto-update state refresh failed:', e && e.message);
    });
  }
  return entry ? entry.snapshot : AUTO_UPDATE_OFF;
}

// Per-process cache: the resolved claude install source does not change under a running CTM (a new
// install and a CTM restart go together), so the cli-cache read happens at most once. `null` = not yet
// resolved; `'unknown'` is a resolved, cached miss.
let _claudeInstallSource = null;

/**
 * The claude install source, from the SAME detector the upgrade planner uses
 * (lib/agent-upgrade-planner.js#detectInstallSource over the cli-cache's resolved realpath). Read-only
 * (the cli-cache is only read, never rescanned/written); a miss or failure resolves to `'unknown'`,
 * which is not `'npm-global'` — so the handoff stays FALSE.
 */
function resolveClaudeInstallSource() {
  if (_claudeInstallSource !== null) return _claudeInstallSource;
  try {
    const def = AGENT_DEFINITIONS[CLAUDE_AGENT_ID];
    const entry = (agentCliCache.getCachedAvailableAgents({ agents: [CLAUDE_AGENT_CLI] }).agents || {})[CLAUDE_AGENT_CLI] || null;
    const source = detectInstallSource(entry, def);
    // Cache only a resolved entry: a cold cli-cache at the first launch must not pin the handoff off
    // until the next restart.
    if (entry) _claudeInstallSource = source;
    return source;
  } catch (e) {
    // HANDLE: a failed detection must never break a launch; unknown -> handoff false (not cached).
    return 'unknown';
  }
}

/**
 * Reads the two inputs synchronously, from memory. `deps` is the test seam (the launch wiring
 * passes it through from ctx); production callers pass nothing and get the real readers above — the
 * cached snapshot for the state file and the process-cached install source.
 */
function resolveClaudeUpdaterHandoffInputs({ dataDir, deps = {} } = {}) {
  const readAutoUpdateState = deps.readAutoUpdateState || readAutoUpdateStateCached;
  const resolveInstallSource = deps.resolveInstallSource || resolveClaudeInstallSource;
  return { autoUpdateState: readAutoUpdateState(dataDir), installSource: resolveInstallSource() };
}

/** The decision for one launch: resolve the inputs, then apply the pure predicate. */
function claudeUpdaterHandoffEnabled({ dataDir, env, deps } = {}) {
  const { autoUpdateState, installSource } = resolveClaudeUpdaterHandoffInputs({ dataDir, deps });
  return claudeUpdaterHandoff({ autoUpdateState, installSource, env });
}

/**
 * The Claude LEAD launch-env step (lib/create/resolve-launch-params.js). When CTM's own updater owns an
 * npm-global claude install, turn the in-session updater OFF so its ~1/min same-version reify stops.
 * Claude only; the caller places it after the sandbox/renderer env rebuilds so the key survives them.
 * Fail open: any failure leaves today's behaviour (in-session updater on).
 */
function applyClaudeUpdaterHandoff(env, { agentType, dataDir, deps } = {}) {
  if (agentType !== 'claude') return false;
  try {
    if (!claudeUpdaterHandoffEnabled({ dataDir, env, deps })) return false;
    env.DISABLE_AUTOUPDATER = '1';
    return true;
  } catch (e) {
    // HANDLE: a failed handoff read must never break a launch; leave the in-session updater alone.
    console.warn('[claude-updater-handoff] skipped:', e.message);
    return false;
  }
}

// Prime the snapshot at module load. CTM restores sessions long after this require, so a restored
// lead's first launch reads a primed snapshot instead of the fail-open "off". lib/data-dir.js is a
// pure resolver (no side effects at require), and a failed prime only warns — a launch must never
// break because the state file could not be read.
void refreshAutoUpdateState(getDataDir()).catch((e) => {
  // REPORT: a boot-time read failure only warns; launches still fail open to today's behaviour.
  console.warn('[claude-updater-handoff] initial auto-update state read failed:', e && e.message);
});

module.exports = {
  HANDOFF_FLAG,
  SNAPSHOT_TTL_MS,
  applyClaudeUpdaterHandoff,
  claudeUpdaterHandoff,
  refreshAutoUpdateState,
  readAutoUpdateStateCached,
  resolveClaudeInstallSource,
  resolveClaudeUpdaterHandoffInputs,
  claudeUpdaterHandoffEnabled,
};

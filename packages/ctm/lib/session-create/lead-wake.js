'use strict';

// The ONE place that decides how a lead is woken.
//
// Claude Code moves a long memda_worker_wait to the background after 120 s, so a call that returns
// `woke_on:"timeout"` teaches the lead nothing. It arms a worker-watch hook that wakes a Claude
// lead once per finished worker, so a Claude lead whose machine HAS that hook installed is told to end
// its turn after delegating instead of parking in memda_worker_wait.
//
// Modes:
//   'hook' -- this lead's harness is Claude AND there is positive evidence the worker-watch watcher
//             runs for this lead on this machine: the `.armed`/`.delivered` markers one watcher run
//             leaves under the lead's own state dir, or the planned `worker-watch` row
//             installed in ~/.claude/settings.json for this CTM's port. The hook
//             will wake it, so it ends its turn.
//   'wait' -- everything else (Codex, unknown harness, no marker file and an unknown/uninstalled
//             hook, a hookStatus throw). FAIL SAFE: a lead told to end its turn with no hook armed
//             would never wake, so anything short of positive evidence stays 'wait'.
//
// The hook answer is a file read (~/.claude/settings.json, or one readdir of the lead's state dir) on
// the response path of delegate/resume/wait, so it is cached for HOOK_CACHE_TTL_MS; the probe cache
// is keyed by the hookStatus FUNCTION (a WeakMap) and the marker-evidence cache by the fs MODULE (also
// a WeakMap), so an injected test/other reader never shares an entry with production.
//
// Claude Code moves an MCP tool call to the background after 120 s (repeatedly observed for
// `memda_worker_wait`). The Claude wait clamp is dropped, so a Claude
// LEAD keeps its requested budget; what remains is the armed-marker evidence, and a Claude lead
// whose worker is ALREADY armed is answered at once instead of parking at all.

const fs = require('fs');
const path = require('path');

const { normalizeAgentType } = require('../agent-capabilities');
// The ext: lead id shape, so a lead
// CTM did not start is always answered `wait`/`external-lead` and its harness (and so its 300 s
// Codex cap) is read from the id itself. external-lead.js requires nothing back into here.
const { parseExternalLeadId } = require('./external-lead');

// Codex
// errors an MCP tool call after 300 s and ignores progress notifications, so a Codex LEAD's wait is
// held under that ceiling -- 280 s leaves room for the status payload and the stdio hop. A caller
// whose harness cannot be read is never capped, because an unknown harness must not silently shorten
// a wait it cannot justify.
const CODEX_LEAD_WAIT_CAP_MS = 280000;

// How old a `.armed` / `.delivered` marker may be and still count as "the watcher has
// run for this lead here". One day is the lifetime of a worker; an older file is history, not
// evidence that a watcher is alive now.
const ARMED_EVIDENCE_TTL_MS = 24 * 60 * 60 * 1000;
// The two markers one worker-watch run writes (lib/session-create/worker-watch.js:232/236).
const ARMED_MARKER_SUFFIXES = Object.freeze(['.armed', '.delivered']);

const HOOK_CACHE_TTL_MS = 60000;
const CLAUDE_AGENT = 'claude-code';
const WORKER_WATCH_ROUTE = 'worker-watch';

// The wake decision
// recorded its ANSWER but never WHY. `leadWakeMode` answered 'wait' and 'hook'
// to Claude leads and the deciding branch was not recorded anywhere, so records
// it and changes no answer -- fixes the branch these rows name. One `lead-wake-decided`
// session-diagnostic row per decision, written the way lib/lead-session-policy.js's
// `recordLeadPolicyApplied` writes `lead-policy-applied`: through the caller's own
// `recordSessionDiagnostic`, best-effort, never a reason for a response to fail.
const LEAD_WAKE_DECIDED_EVENT = 'lead-wake-decided';

// The branch labels fixes. `WAKE_CARRIED_FACT` is the wait wrapper's own case: a wake that
// carried a fact (`terminal`, `user_input`, ...) never asks the hook question at all, so the
// rename is reported instead of a hook branch that was never evaluated.
const WAKE_BRANCH = Object.freeze({
  NO_CALLER: 'no-caller',
  // A lead CTM did not start. The hook path needs CTM-injected settings an external
  // session does not have, so an ext: id is ALWAYS answered wait -- and it is checked before the
  // harness test.
  EXTERNAL_LEAD: 'external-lead',
  HARNESS_NOT_CLAUDE: 'harness-not-claude',
  ARMED_MARKER: 'armed-marker',
  NO_HOOK_STATUS_FN: 'no-hook-status-fn',
  HOOK_NOT_INSTALLED: 'hook-not-installed',
  HOOK_INSTALLED: 'hook-installed',
  THREW: 'threw',
  WAKE_CARRIED_FACT: 'wake-carried-fact',
});

// The delegate/resume `lead_next_step` per mode. The 'wait' text is the sentence Memda's
// MCP contract has always carried (packages/agent/mcp-protocol-contract.js), so a wait-mode lead reads
// exactly what it read before.
const LEAD_NEXT_STEP = Object.freeze({
  hook: 'End your turn now; CTM wakes you once when the worker finishes, fails or asks a question. Do not call memda_worker_wait to park.',
  wait: 'Wait on workers with memda_worker_wait and omit wait_ms; it wakes on a finished, failed, resumed or stuck worker, on a question, and when your user types.',
});

// The wakes that carry NO fact about a worker. On one of these a hook-mode lead is
// told to end its turn (the watcher wakes it when there is something to say) instead of re-waiting.
const NON_TERMINAL_WAKES = Object.freeze(['timeout', 'generation', 'advisory']);

// hookStatus fn -> Map(`${agent}\0${port}` -> { at_ms, installed })
const _hookCache = new WeakMap();

// The caller's harness: the live session's own `type` (CtmSession.type, server-state.js) first,
// then the agent_sessions row's `provider` column through the reader the caller already has for the
// lead (getAgentSessionByCtmId -- see delegate-worker.js's getWorkerStatus). '' means unknown;
// callers must treat that as "no cap", never as Claude. Moved here verbatim from
// lib/api/sessions.js so the harness read has ONE definition.
//
// A session's
// harness is the first AGENT type found. A TERMINAL type (`pty`, `shell`) never answers "which agent
// is this", so it must not return at the live-type step. Before the live type was returned
// unmapped when `normalizeAgentType` mapped it to nothing (`normalizeAgentType('pty') || 'pty'` =
// `'pty'`), the agent_sessions row was never read, and `lead-wake-decided` rows for lanes whose
// provider is `claude` recorded `harness-not-claude` + mode `wait` -- those lanes then
// polled memda_worker_wait and drew Stop nudges instead of the hook wake.
function leadHarnessType(ctmSessionId, deps = {}) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return '';
  // An ext: id names its own harness (`ext:claude:` / `ext:codex:`), read BEFORE
  // the live-map read -- there is no live session for a lead CTM did not start. This is what gives an
  // `ext:codex` wait the Codex 300 s cap (capWaitMsForLead reads this same function).
  const external = parseExternalLeadId(id);
  if (external) return external.harness;
  // The value only counts when it names an agent -- a terminal type is not an answer, so the
  // caller falls through to the agent_sessions row through the SAME helper.
  const agentOf = (value) => {
    const n = normalizeAgentType(value);
    return n && n !== 'shell' ? n : '';
  };
  try {
    const live = typeof deps.getSession === 'function' ? deps.getSession(id) : null;
    const liveAgent = agentOf(live && typeof live.type === 'string' ? live.type.trim() : '');
    if (liveAgent) return liveAgent;
  } catch { /* expected: an unreadable session map falls through to the agent-session row below */ }
  try {
    const row = typeof deps.dbModule?.getAgentSessionByCtmId === 'function'
      ? deps.dbModule.getAgentSessionByCtmId(id)
      : null;
    const provider = row && typeof row.provider === 'string' ? row.provider.trim() : '';
    if (provider) return agentOf(provider) || provider; // unknown provider string: unchanged behaviour
  } catch { /* expected: an unreadable row leaves the harness unknown -- the caller is not capped */ }
  return '';
}

// The Codex cap applied to an already-clamped wait. Unchanged for every other harness.
function capWaitMsForLead(waitMs, leadCtmSessionId, deps = {}) {
  return leadHarnessType(leadCtmSessionId, deps) === 'codex' ? Math.min(waitMs, CODEX_LEAD_WAIT_CAP_MS) : waitMs;
}

// The fs module and the data dir the armed-marker evidence is read through. Both are
// injectable (`deps.fs` / `deps.stateDir`) so a test never touches the real data dir; production
// resolves the SAME dir worker-watch.js's own `main` writes under (lib/data-dir.js#getDataDir).
// A partially-injected `deps.fs` (no readdirSync/statSync) is not a reader: the real module is used.
function armedEvidenceDeps(deps) {
  const injected = deps && deps.fs;
  const fsMod = injected && typeof injected.readdirSync === 'function' && typeof injected.statSync === 'function'
    ? injected
    : fs;
  const stateDir = deps && typeof deps.stateDir === 'string' && deps.stateDir
    ? deps.stateDir
    : require('../data-dir').getDataDir();
  return { fsMod, stateDir };
}

// Is there a `.armed` / `.delivered` file under `dir` modified within the last
// ARMED_EVIDENCE_TTL_MS? That is the positive evidence the worker-watch watcher has run for this
// lead on this machine -- read straight off the state the watcher itself writes, so it cannot be
// fooled by a settings file that drifted out of the plan (the false negatives the probe produced:
// 'wait' answers recorded while the watcher fired in the same sessions).
//
// A missing directory (a lead that never delegated here), an unreadable entry, and a file removed
// between the readdir and the stat are all "no evidence", never a throw.
function recentArmedMarker(dir, nowMs, fsMod) {
  let names;
  try {
    names = fsMod.readdirSync(dir);
  } catch {
    /* expected: a lead with no armed worker has no marker directory yet -- that is "no evidence",
       and the caller falls back to the settings probe exactly as it did before */
    return false;
  }
  for (const name of Array.isArray(names) ? names : []) {
    const file = String(name);
    if (!ARMED_MARKER_SUFFIXES.some((suffix) => file.endsWith(suffix))) continue;
    try {
      const stat = fsMod.statSync(path.join(dir, file));
      if (nowMs - Number(stat.mtimeMs) <= ARMED_EVIDENCE_TTL_MS) return true;
    } catch {
      /* expected: a marker unlinked between the readdir and this stat is not evidence of a watcher
         -- the scan simply moves on to the next name */
    }
  }
  return false;
}

// fs module -> Map(`${lead}\0${stateDir}` -> { at_ms, armed }) -- the armed-marker answer, cached
// per lead for HOOK_CACHE_TTL_MS exactly like the settings probe above (one readdir per window per
// lead, not one per wait). Keyed by the fs module so an injected test reader never shares an entry
// with production.
const _armedCache = new WeakMap();

function armedEvidence({ fsMod, stateDir, lead }, nowMs) {
  let byKey = _armedCache.get(fsMod);
  if (!byKey) { byKey = new Map(); _armedCache.set(fsMod, byKey); }
  const key = `${lead}\0${stateDir}`;
  const hit = byKey.get(key);
  if (hit && nowMs - hit.at_ms < HOOK_CACHE_TTL_MS) return hit.armed;
  const armed = recentArmedMarker(require('./worker-watch').leadDirFor(stateDir, lead), nowMs, fsMod);
  byKey.set(key, { at_ms: nowMs, armed });
  return armed;
}

// The pid the watcher recorded in its own `.armed` marker, or null
// when there is no MARKER worth believing -- a missing file, a half-written one (the marker is
// renamed into place), one written before (no pid), and one whose pid is not a live-process
// candidate. Presence alone is not evidence: a watcher killed by SIGTERM/SIGKILL (its lead's process
// group was parked) never runs its `finally` -> disarmArmed (worker-watch.js), so its marker outlives
// it and would promise a wake nobody will send -- exactly the contradictory-instruction case
// closes.
//
// Presence is the injected reader's own test -- the very read this file made before -- and only
// the CONTENT read prefers `deps.fs.readFileSync`, falling back to node's fs for a partially-injected
// facade that can test presence but not read files. That mirrors `armedEvidenceDeps` above, which
// already treats a partially-injected module as "not a reader"; the path is derived from the injected
// `stateDir` either way, so no test ever reaches the real data dir.
function armedMarkerPid(file, fsMod) {
  let raw;
  try {
    if (fsMod.existsSync(file) !== true) return null;
    const readFile = typeof fsMod.readFileSync === 'function' ? fsMod.readFileSync : fs.readFileSync;
    raw = readFile.call(fsMod, file, 'utf8');
  } catch {
    /* expected: no marker file (or one this reader cannot read) means nothing is armed for this
       worker -- not an error */
    return null;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    /* expected: an unreadable marker is not evidence of a live watcher -- the caller parks the wait,
       which is the safe direction */
    return null;
  }
  // Strict on purpose: the watcher writes `process.pid`, so a JSON string ("4242"), a float, `true`
  // or anything else is a marker this code did not write and must not be believed.
  const pid = marker ? marker.pid : null;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * is the worker-watch watcher ARMED -- and still ALIVE -- for exactly this (lead, worker)? The
 * `.armed` marker is written by the watcher itself when it starts watching that worker
 * (lib/session-create/worker-watch.js#runWorkerWatch) with its own pid, so the one fact that proves a
 * wake will arrive for THIS worker is "the marker parses and the pid in it is alive"; a marker whose
 * pid is gone is a dead watcher's leftover. This is not `leadWakeMode`'s lead-level evidence, which
 * only proves the watcher has run for the lead at some point.
 *
 * Deliberately NOT cached: the marker appears when a delegate's PostToolUse hook starts the watcher,
 * and a stale "not armed" would keep the very next wait parked for a full cache window.
 * @param {object} [deps] `{ fs, stateDir, isPidAlive }` -- `isPidAlive` defaults to
 *   worker-watch.js#defaultIsPidAlive (the same `process.kill(pid, 0)` rule the collection lock uses).
 * @returns {boolean}
 */
function hookArmedForWorker(leadCtmSessionId, workerId, deps = {}) {
  const lead = String(leadCtmSessionId || '').trim();
  const worker = String(workerId || '').trim();
  if (!lead || !worker) return false;
  try {
    const { fsMod, stateDir } = armedEvidenceDeps(deps);
    const watch = require('./worker-watch');
    const pid = armedMarkerPid(watch.armedPathFor(stateDir, lead, worker), fsMod);
    if (pid === null) return false;
    const isPidAlive = typeof deps.isPidAlive === 'function' ? deps.isPidAlive : watch.defaultIsPidAlive;
    return isPidAlive(pid) === true;
  } catch {
    /* expected: an unreadable marker path (or a stripped build without worker-watch.js) is not
       evidence -- the caller parks the wait it would have parked before */
    return false;
  }
}

// The production hook reader + this CTM's port. Required lazily: the module is loaded by
// lib/api/sessions.js on every route table, while the installer reads a config file and is only
// needed when a delegate/resume/wait response asks the question. `deps.hookStatus` / `deps.port`
// (the tests' fakes) always win; an explicit `deps.hookStatus: null` is the "this build ships no
// reader" seam's `no-hook-status-fn` branch is reachable through (production never passes it).
function hookDeps(deps) {
  const hookStatus = typeof deps.hookStatus === 'function'
    ? deps.hookStatus
    : (deps.hookStatus === null ? null : require('../agent-hooks-installer').hookStatus);
  const port = Number.isInteger(deps.port) ? deps.port : require('../server-config').PORT;
  return { hookStatus, port };
}

// hookStatus's return shape (lib/agent-hooks-installer.js:484): `{ state, missing, extra, filePath }`,
// where `missing` lists the planned rows the file does not carry. The planned `worker-watch` row is
// installed exactly when no `missing` entry names that route -- a row installed for ANOTHER port
// fails the plan-equality key, so it shows up in `missing` and correctly reads as not installed here.
// An unreadable status (no `missing` array at all) is not evidence: not installed.
function workerWatchInstalled(status) {
  const missing = status && Array.isArray(status.missing) ? status.missing : null;
  if (!missing) return false;
  return !missing.some((row) => row && row.route === WORKER_WATCH_ROUTE);
}

// The cached hook answer, WITH the status it was read from. The `hook-not-installed` row names
// the planned rows the file is missing, so the status is kept -- one settings read per window, the
// behaviour `leadWakeMode` has always had. `now` is injectable so a test can prove
// the TTL without waiting.
function hookProbe({ hookStatus, port }, nowMs) {
  let byPort = _hookCache.get(hookStatus);
  if (!byPort) { byPort = new Map(); _hookCache.set(hookStatus, byPort); }
  const key = `${CLAUDE_AGENT}\0${port}`;
  const hit = byPort.get(key);
  if (hit && nowMs - hit.at_ms < HOOK_CACHE_TTL_MS) return hit;
  const status = hookStatus(CLAUDE_AGENT, port);
  const entry = { at_ms: nowMs, installed: workerWatchInstalled(status), status };
  byPort.set(key, entry);
  return entry;
}

// The cached hook answer alone: the reader every existing caller uses.
function hookInstalled(target, nowMs) {
  return hookProbe(target, nowMs).installed;
}

// The agent-hooks-installer's own CTM_ROOT -- lib/agent-hooks-installer/init/01.js
// resolves it from the split entry's directory, one level up. Read from the installer when it
// exports it; a build that does not export it falls back to the same directory computed from this
// module. Kept in the row because the hook row's identity (hook rows compare by (event, route, port), not by
// absolute command path) is exactly the "a second checkout reads the row as missing" question this
// value answers.
function agentHooksRoot() {
  try {
    const installer = require('../agent-hooks-installer/init/01.js');
    if (installer && typeof installer.CTM_ROOT === 'string' && installer.CTM_ROOT) return installer.CTM_ROOT;
  } catch {
    /* expected: the split init file resolves its root from the entry's own state, so a standalone
       require (no entry loaded) throws -- the fallback below is that same directory */
  }
  return path.resolve(__dirname, '..', '..');
}

// The port the decision was made FOR -- the caller's injected `port` when it has one, else
// this CTM's own (the same rule `hookDeps` applies), else null when neither is readable.
function decisionPort(deps) {
  if (Number.isInteger(deps.port)) return deps.port;
  try {
    const port = Number(require('../server-config').PORT);
    return Number.isInteger(port) ? port : null;
  } catch { /* expected: an unloadable server config leaves the port unknown in the row */ return null; }
}

// The RAW live `getSession(id).type`, before lib/agent-capabilities normalises it -- this module
// wants the unmapped value so it can see the types that read as neither 'claude-code' nor
// 'codex' (''/terminal/ctm) and fall back to the agent_sessions row for them. '' = no live session.
function liveSessionType(ctmSessionId, deps) {
  try {
    const live = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null;
    return live && typeof live.type === 'string' ? live.type.trim() : '';
  } catch { /* expected: an unreadable session map leaves the raw live type unknown */ return ''; }
}

// The routes of the planned hook rows the settings file is missing (workerWatchInstalled's own
// `status.missing`; no array at all = no rows to name).
function missingHookRoutes(status) {
  const missing = status && Array.isArray(status.missing) ? status.missing : [];
  return missing.map((row) => (row && typeof row.route === 'string' ? row.route : '')).filter(Boolean);
}

function wakeDecision(fields) {
  return {
    mode: fields.mode,
    branch: fields.branch,
    harness: fields.harness,
    live_type: fields.live_type,
    ctm_root: fields.ctm_root,
    port: fields.port,
    missing_routes: fields.missing_routes || [],
    error: fields.error || null,
  };
}

// One row per decision, through the caller's own recorder. BEST EFFORT: a writer that
// throws (or is absent -- a stripped build, a unit test that injected no recorder) never changes the
// answer, exactly like recordLeadPolicyApplied never fails a spawn.
function recordWakeDecision(leadId, decision, caller, deps) {
  const record = typeof deps.recordSessionDiagnostic === 'function' ? deps.recordSessionDiagnostic : null;
  if (!record) return;
  try {
    record(leadId, LEAD_WAKE_DECIDED_EVENT, {
      mode: decision.mode,
      branch: decision.branch,
      harness: decision.harness,
      live_type: decision.live_type,
      ctm_root: decision.ctm_root,
      port: decision.port,
      pid: process.pid,
      missing_routes: decision.missing_routes,
      caller: caller || '',
      error: decision.error,
    });
  } catch {
    /* expected: the record is evidence, never a reason for a delegate/resume/wait answer to fail */
  }
}

/**
 * + how this lead is woken, AND which branch decided it.
 * `'hook'` only on positive evidence, read in the order listed here -- the armed-marker state
 * the watcher itself writes for this lead FIRST, the installed-hook probe SECOND -- so a
 * drifted settings file can no longer hide a watcher that is demonstrably running. Everything else is
 * `'wait'`. changed no answer; it records one `lead-wake-decided` row per call.
 * @param {string} leadCtmSessionId the lead's CTM session id ('' = unknown caller)
 * @param {object} [deps] `{ getSession, dbModule, hookStatus, port, now, fs, stateDir, recordSessionDiagnostic }`
 * @param {string} [caller] the response path asking: 'delegate' | 'resume' | 'wait' ('' = a probe)
 * @returns {{mode:'hook'|'wait', branch:string, harness:string, live_type:string, ctm_root:string,
 *   port:(number|null), missing_routes:string[], error:(string|null)}}
 */
function leadWakeDecision(leadCtmSessionId, deps = {}, caller = '') {
  const id = String(leadCtmSessionId || '').trim();
  const common = { harness: '', live_type: liveSessionType(id, deps), ctm_root: agentHooksRoot(), port: decisionPort(deps) };
  let decision;
  if (!id) {
    decision = wakeDecision({ ...common, mode: 'wait', branch: WAKE_BRANCH.NO_CALLER });
  } else {
    common.harness = leadHarnessType(id, deps);
    // A lead CTM did not start is woken only by memda_worker_wait -- the hook
    // path installs into the lead's own settings, which an external session never has. Checked
    // BEFORE the harness test, so an ext:claude id never reaches the armed-marker / hook probe.
    if (parseExternalLeadId(id)) {
      decision = wakeDecision({ ...common, mode: 'wait', branch: WAKE_BRANCH.EXTERNAL_LEAD });
    } else if (common.harness !== 'claude') {
      decision = wakeDecision({ ...common, mode: 'wait', branch: WAKE_BRANCH.HARNESS_NOT_CLAUDE });
    } else {
      try {
        const now = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
        // The watcher's own `.armed`/`.delivered` state is the stronger fact, and
        // it is checked first, so the settings probe is not even read when it exists.
        const { fsMod, stateDir } = armedEvidenceDeps(deps);
        if (armedEvidence({ fsMod, stateDir, lead: id }, now)) {
          decision = wakeDecision({ ...common, mode: 'hook', branch: WAKE_BRANCH.ARMED_MARKER });
        } else {
          const target = hookDeps(deps);
          if (typeof target.hookStatus !== 'function') {
            decision = wakeDecision({ ...common, mode: 'wait', branch: WAKE_BRANCH.NO_HOOK_STATUS_FN });
          } else {
            const probe = hookProbe(target, now);
            decision = probe.installed
              ? wakeDecision({ ...common, mode: 'hook', branch: WAKE_BRANCH.HOOK_INSTALLED })
              : wakeDecision({
                ...common, mode: 'wait', branch: WAKE_BRANCH.HOOK_NOT_INSTALLED, missing_routes: missingHookRoutes(probe.status),
              });
          }
        }
      } catch (error) {
        /* expected: an unreadable hook status or marker directory (or a missing installer module in a
           stripped build) is not evidence that the hook is armed -- the lead keeps the wait path it
           already had */
        decision = wakeDecision({
          ...common, mode: 'wait', branch: WAKE_BRANCH.THREW,
          error: String((error && error.name) || (error && error.message) || error),
        });
      }
    }
  }
  recordWakeDecision(id, decision, caller, deps);
  return decision;
}

/**
 * how this lead is woken. the mode of the decision above, so
 * every existing caller is unchanged.
 * @param {string} leadCtmSessionId the lead's CTM session id ('' = unknown caller)
 * @param {object} [deps] `{ getSession, dbModule, hookStatus, port, now, fs, stateDir }`
 * @returns {'hook'|'wait'}
 */
function leadWakeMode(leadCtmSessionId, deps = {}) {
  return leadWakeDecision(leadCtmSessionId, deps).mode;
}

// The delegate/resume `lead_next_step` for a mode.
function leadNextStep(mode) {
  return mode === 'hook' ? LEAD_NEXT_STEP.hook : LEAD_NEXT_STEP.wait;
}

// the wake DECISION for a CALLER id (a provider thread id or a CTM
// session id), through the continuation's own parent resolver -- a resume answer carries no parent id
// of its own, and a resolver throw (or an unresolved caller) leaves the mode at 'wait' rather than
// promising a wake that will never arrive. records the row under the caller id in that case
// the lead is unknown, and naming the caller is better evidence than dropping the decision.
function callerLeadWakeDecision(agentSessionId, deps = {}, caller = 'resume') {
  try {
    const parent = deps.delegateWorker.resolveParentCtmSessionId({ getSession: deps.getSession, dbModule: deps.dbModule }, agentSessionId) || {};
    return leadWakeDecision(parent.parent_ctm_session_id, deps, caller);
  } catch (error) {
    /* expected: an unreadable caller leaves the mode 'wait' -- the lead keeps the wait path, and the
       row names why the decision could not be made */
    const decision = wakeDecision({
      mode: 'wait',
      branch: WAKE_BRANCH.THREW,
      harness: '',
      live_type: '',
      ctm_root: agentHooksRoot(),
      port: decisionPort(deps),
      error: String((error && error.name) || (error && error.message) || error),
    });
    recordWakeDecision(String(agentSessionId || '').trim(), decision, caller, deps);
    return decision;
  }
}

// The mode of the decision above -- kept for every existing caller.
function callerLeadWake(agentSessionId, deps = {}) {
  return callerLeadWakeDecision(agentSessionId, deps).mode;
}

// the DECISION a WAIT answer reports. Only a wake that carried no fact
// lets a hook-mode lead end its turn -- any other wake is itself the fact, and the ordinary next step
// still applies, so the hook question is not asked at all and the row says so.
function waitWakeDecision(leadCtmSessionId, wokeOn, deps = {}, caller = 'wait') {
  if (NON_TERMINAL_WAKES.includes(String(wokeOn || ''))) return leadWakeDecision(leadCtmSessionId, deps, caller);
  const decision = wakeDecision({
    mode: 'wait', branch: WAKE_BRANCH.WAKE_CARRIED_FACT, harness: '', live_type: '',
    ctm_root: agentHooksRoot(), port: decisionPort(deps),
  });
  recordWakeDecision(String(leadCtmSessionId || '').trim(), decision, caller, deps);
  return decision;
}

// The mode of the decision above -- kept for every existing caller.
function waitWakeMode(leadCtmSessionId, wokeOn, deps = {}) {
  return waitWakeDecision(leadCtmSessionId, wokeOn, deps).mode;
}

/**
 * The Codex budget carry-over. Codex errors an MCP call after 300 s, so ONE
 * call is capped at CODEX_LEAD_WAIT_CAP_MS; a caller that asked for longer than the cap is answered
 * with the rest of ITS OWN budget (`requested_ms - waited_ms`) and told to re-issue the wait, so a
 * long request is served by successive bounded calls instead of one call silently shortened.
 * The Claude cap is untouched (this returns null for every non-Codex harness).
 * @returns {{remaining_ms:number, lead_next_step:string}|null} null when there is nothing to carry.
 */
function codexWaitCarryOver({ leadCtmSessionId, requestedMs, segmentMs, waitedMs, wokeOn, deps = {} } = {}) {
  if (String(wokeOn || '') !== 'timeout') return null; // a fact arrived; nothing to re-issue
  if (leadHarnessType(leadCtmSessionId, deps) !== 'codex') return null;
  if (!(Number(requestedMs) > Number(segmentMs))) return null; // the segment was not capped
  const remainingMs = Math.max(0, Math.round(Number(requestedMs) - Number(waitedMs)));
  if (!(remainingMs > 0)) return null;
  return { remaining_ms: remainingMs, lead_next_step: `Call memda_worker_wait again with wait_ms=${remainingMs}` };
}

module.exports = {
  leadWakeMode,
  callerLeadWake,
  leadHarnessType,
  capWaitMsForLead,
  waitWakeMode,
  codexWaitCarryOver,
  leadNextStep,
  // The instrumented decision, its caller/wait wrappers, and the branch labels.
  leadWakeDecision,
  callerLeadWakeDecision,
  waitWakeDecision,
  WAKE_BRANCH,
  LEAD_WAKE_DECIDED_EVENT,
  // The per-worker armed-marker read the wait handlers early-return.
  hookArmedForWorker,
  CODEX_LEAD_WAIT_CAP_MS,
  ARMED_EVIDENCE_TTL_MS,
  HOOK_CACHE_TTL_MS,
  LEAD_NEXT_STEP,
  NON_TERMINAL_WAKES,
  // Exported for the tests and for a reader who needs the same rules.
  workerWatchInstalled,
  hookInstalled,
  hookProbe,
  recentArmedMarker,
};

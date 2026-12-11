'use strict';

// Live Claude sessions pick up the CTM plugin without a restart.
//
// WHY. Claude Code reads plugins -- and therefore their skills -- only at process start or on
// `/reload-plugins`. A long-lived session that started before the
// user-scope plugin lane existed keeps the skill set it loaded then, so `/ctm:sa` and
// `/ctm:delegate` are simply absent from its slash-command menu. At each CTM boot, after the
// managed-skills latch has settled the plugin lane, this module enumerates the live local lead
// Claude sessions whose OS process argv lacks `--plugin-dir` and queues exactly ONE bare
// `/reload-plugins` per (session, pid, installed version).
//
// HOW. Delivery is the EXISTING program-event drain (lib/program/events.js): one `program.relay` row
// per session, whose text is delivered VERBATIM and only when the session is idle with no owner draft
// and no hold. This module never writes to a PTY, never sends `--force` (-- the plugin ships
// no MCP server and no LSP, so a plain reload applies), and adds no flag and no timer.
//
// IDEMPOTENCE. `<dataDir>/ctm-plugin/session-reloads.json` records what was queued, keyed by
// session id, holding `{pid, version, queuedAt}`; the same (pid, version) never queues twice, and an
// entry whose session this CTM no longer lists is pruned. A respawned session gets a new pid -- and a
// fresh process reads the plugin at start anyway -- so a new pid re-queues only when that process
// still lacks `--plugin-dir`.
//
// ELIGIBILITY. "Does this process have the plugin?" is decided by the OS argv, not by
// `session.args`: `session.args` keeps the pre-transform argv, an adopted host after a CTM restart is
// built without args, and `ps` shows the flag exactly. One `ps -axo pid=,ppid=,args=` read per sweep
// covers every candidate; the PTY pid and its descendants are walked so a shell wrapper that exec'd
// the CLI is still found.

const fsp = require('node:fs/promises');
const path = require('node:path');
// The ONE executable-stem rule, shared with lib/launch-plan-worker.js#agentTypeForCommand
// and lib/sanitize-openai-auth.js#isCodexCommand.
const { commandStem } = require('./sanitize-openai-auth');
// The ps probe goes through the spawn broker (lib/process-launch), never a native launch
// on the main thread (main-thread-lint native-launch ceiling).
const { execFile } = require('./process-launch');

const { isWorkerSession } = require('./session-class');

// The constant program id this sweep rides (`program_events.program_id` has no FK, so a
// non-program id is the established precedent -- lib/program/session-asks.js names its own).
const PROGRAM_ID = 'ctm-plugin';
const RELOAD_TEXT = '/reload-plugins';
// The ledger lives beside the plugin tree the lane materialises (`<dataDir>/ctm-plugin/`).
const LEDGER_DIR = 'ctm-plugin';
const LEDGER_FILE = 'session-reloads.json';
const REPORT_SCOPE = 'ctm-plugin-session-reload';
// One probe. `args` is the full command line; `ppid` is what lets the tree walk reach a claude
// process under a shell wrapper.
const PS_ARGS = Object.freeze(['-axo', 'pid=,ppid=,args=']);
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER = 8 * 1024 * 1024;
// The lane outcomes that mean "the install is usable, so a stale process is worth reloading".
// `skipped` (no claude on this box / the CLI failed / the flag is off / not primary) means there is
// nothing to reload, and a disabled row is the owner's own `plugin disable`.
const READY_ACTIONS = new Set(['noop', 'installed', 'updated', 'enabled']);

// --- small shared helpers ---------------------------------------------------------------------

/** REPORT, never throw: a throwing error sink must not turn a reported fault into a failed sweep. */
function reportTo(report, error) {
  try {
    if (typeof report === 'function') report(error);
  } catch { /* expected: the error sink itself may throw; we only require that we tried to report */ }
}

/** One log line at most per call site; a throwing logger is not a failed sweep. */
function logLine(log, line) {
  try {
    if (typeof log === 'function') log(line);
  } catch { /* expected: a throwing logger is never a reason to fail the sweep */ }
}

// --- pure helpers --------------------------------------------------------

/** Does this argv carry `--plugin-dir` as its OWN token? `--plugin-directory x` is not it. */
function hasPluginDir(argv) {
  const text = argv === undefined || argv === null ? '' : String(argv);
  return text.split(/\s+/).some((token) => token === '--plugin-dir' || token.startsWith('--plugin-dir='));
}

/** One `ps -axo pid=,ppid=,args=` table as rows, in the order ps printed them. */
function parsePsRows(psText) {
  const text = psText === undefined || psText === null ? '' : String(psText);
  const rows = [];
  for (const line of text.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\s\S]*)$/);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), argv: match[3].trim() });
  }
  return rows;
}

/**
 * The argv's first token names the claude CLI (`/Users/x/.local/bin/claude` -> `claude`,
 * `C:\Users\x\.local\bin\claude.exe` -> `claude`).
 *
 * The comparison is on the executable STEM through the ONE shared rule
 * (lib/sanitize-openai-auth.js#commandStem), never on the raw basename -- on win32
 * PATHEXT resolution names the CLI `claude.exe`, which a bare `basename === 'claude'` test misses.
 */
function isClaudeArgv(argv) {
  return commandStem(argv) === 'claude';
}

/**
 * The argv of the first `claude` process AT OR UNDER `rootPid` (breadth-first, so the PTY's own
 * process wins over a descendant), or null when nothing in that subtree is the CLI.
 */
function claudeArgvUnder(psText, rootPid) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 0) return null;
  const rows = parsePsRows(psText);
  const byParent = new Map();
  for (const row of rows) {
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row);
  }
  const seen = new Set();
  const queue = rows.filter((row) => row.pid === root);
  while (queue.length) {
    const row = queue.shift();
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    if (isClaudeArgv(row.argv)) return row.argv;
    for (const child of byParent.get(row.pid) || []) if (!seen.has(child.pid)) queue.push(child);
  }
  return null;
}

// --- session facts -------------------------------------------------------------------

/** `session.ptyProcess.pid || session.pid`, as a positive integer, or null. */
function sessionPid(session) {
  const pty = session ? session.ptyProcess : null;
  const pid = Number((pty && pty.pid) || (session && session.pid));
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** The runtime adapter of a session -- the SAME derivation the runtime ledger records
 *  (server/parts/14-record-runtime.js#_runtimeAdapterForSession, handed in by the boot call site:
 *  it is NOT a property of `S`). */
function adapterOf(runtimeAdapterFor, session) {
  try {
    return typeof runtimeAdapterFor === 'function' ? String(runtimeAdapterFor(session) || '') : '';
  } catch { /* expected: a throwing adapter probe means "not claude", never a failed sweep */ return ''; }
}

/**
 * Live locally, not remote, not a worker, and a claude adapter. Remote is the same
 * catalog lookup lib/program/events-wiring.js's `isRemote` asks (a fault fails open -- a local PTY
 * must not be turned into a remote refusal by a catalog hiccup).
 */
function isLocalLeadClaudeSession(runtimeAdapterFor, session, extra = {}) {
  if (!session || !session.ptyProcess) return false; // live locally: a session with no PTY has nothing to reload
  if (session.status === 'exited' || session.status === 'closed') return false;
  if (isWorkerSession(session)) return false; // workers never get the plugin (lib/agent-bundle/spawn.js)
  if (adapterOf(runtimeAdapterFor, session) !== 'claude') return false;
  const getMirrorSessionMachine = extra.getMirrorSessionMachine;
  if (typeof getMirrorSessionMachine === 'function') {
    try {
      const mirror = getMirrorSessionMachine(String(session.id), {});
      if (mirror && (mirror.machineInstanceId || mirror.instanceId)) return false;
    } catch { /* expected: a catalog fault must not turn a local session into a remote refusal */ }
  }
  return true;
}

// --- the ledger --------------------------------------------------------------------------

function ledgerPath(dataDir) {
  return path.join(String(dataDir || ''), LEDGER_DIR, LEDGER_FILE);
}

/** An unreadable/corrupt ledger is treated as EMPTY and reported: worst case one extra reload. */
async function readLedger(file, report) {
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (error) {
    // REPORT: anything but "no ledger yet" (a permission fault, a directory in the way).
    if (!error || error.code !== 'ENOENT') reportTo(report, error);
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    // REPORT: a torn/hand-edited ledger degrades to "nothing queued yet".
    reportTo(report, error);
    return {};
  }
}

/** Atomic: temp file beside the ledger, then rename. A partial read is never possible. */
async function writeLedgerAtomic(file, entries) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, file);
}

/** REPORT, never throw: a ledger we cannot write costs one extra idempotent reload next boot. */
async function writeLedger(file, entries, report) {
  try {
    await writeLedgerAtomic(file, entries);
  } catch (error) {
    // REPORT.
    reportTo(report, error);
  }
}

/** Drop entries whose session this CTM no longer lists. Returns whether anything was removed. */
function pruneLedger(ledger, sessions) {
  const live = new Set((Array.isArray(sessions) ? sessions : []).map((session) => String((session && session.id) || '')));
  let removed = false;
  for (const id of Object.keys(ledger)) {
    if (!live.has(id)) {
      delete ledger[id];
      removed = true;
    }
  }
  return removed;
}

// --- production wiring -------------------------------------------------------------------------

/** The probe: one async `ps -axo pid=,ppid=,args=` read, 5 s and 8 MB bounded. */
function readPsTable() {
  return new Promise((resolve, reject) => {
    execFile('ps', PS_ARGS, { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout || ''));
    });
  });
}

/**
 * Everything the sweep needs, read off the live server object `S`. Built at the call site (inside the
 * managed-skills latch's `.then()`) so `S._programEvents` is whatever the boot has installed by then.
 */
function productionDeps(S, { runtimeAdapterFor } = {}) {
  const { getMirrorSessionMachine } = require('./remote-machine-catalog');
  // The sanctioned session-table reader (server-state.js#listSessions); `S` exposes only
  // `sessions`/`getSession`, so `S.listSessions` would read as an empty table.
  const { listSessions } = require('../server-state');
  const { getCtmPluginStatus } = require('./ctm-plugin');
  const { getDataDir } = require('./data-dir');
  return {
    listSessions: () => listSessions(),
    isLocalLeadClaude: (session) => isLocalLeadClaudeSession(runtimeAdapterFor, session, { getMirrorSessionMachine }),
    pidOf: sessionPid,
    psTable: readPsTable,
    pluginStatus: () => getCtmPluginStatus(),
    router: (S && S._programEvents) || null,
    dataDir: getDataDir(),
    log: (line) => console.log(line),
    report: (error) => {
      if (S && S.errorSink && typeof S.errorSink.report === 'function') S.errorSink.report(REPORT_SCOPE, error);
    },
    now: () => Date.now(),
  };
}

// --- the sweep ---------------------------------------------------------------------------------

function sessionsOf(deps) {
  try {
    const sessions = typeof deps.listSessions === 'function' ? deps.listSessions() : [];
    return Array.isArray(sessions) ? sessions.filter((session) => session && session.id) : [];
  } catch (error) {
    // REPORT: a session table we cannot read is a failed sweep, not a crash.
    reportTo(deps.report, error);
    return null;
  }
}

/** The ledger row's `queuedAt`, from an injected clock when there is one. */
function queuedAtOf(deps) {
  const value = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  return Number.isFinite(value) ? value : Date.now();
}

/** The gate over an already-read status: the refusal, or null when the lane is usable. */
function laneRefusal(status) {
  if (!status || status.enabled === false) return 'plugin_disabled';
  const claudeUser = status.claudeUser;
  if (!claudeUser || claudeUser.enabled === false) return 'lane_not_ready';
  if (!READY_ACTIONS.has(String(claudeUser.action))) return 'lane_not_ready';
  if (typeof claudeUser.installedVersion !== 'string' || claudeUser.installedVersion === '') return 'lane_not_ready';
  return null;
}

async function runSweep(deps) {
  const report = deps.report;
  const log = deps.log;
  // No router (CTM_SUPER_AGENT=0) means there is no delivery path at all.
  if (!deps.router || typeof deps.router.enqueue !== 'function') {
    logLine(log, '[ctm-plugin-reload] skipped (no_router)');
    return { queued: [], skipped: [], reason: 'no_router' };
  }
  let status = null;
  try {
    status = typeof deps.pluginStatus === 'function' ? deps.pluginStatus() : null;
  } catch (error) {
    // REPORT: an unreadable plugin status means the lane is not ready.
    reportTo(report, error);
    logLine(log, '[ctm-plugin-reload] skipped (lane_not_ready)');
    return { queued: [], skipped: [], reason: 'lane_not_ready' };
  }
  const refusal = laneRefusal(status);
  if (refusal) {
    logLine(log, `[ctm-plugin-reload] skipped (${refusal})`);
    return { queued: [], skipped: [], reason: refusal };
  }
  // The version key: the version the lane just made current.
  const version = String(status.claudeUser.installedVersion);
  const sessions = sessionsOf(deps);
  if (sessions === null) return { queued: [], skipped: [] };

  const file = ledgerPath(deps.dataDir);
  const ledger = await readLedger(file, report);
  const pruned = pruneLedger(ledger, sessions);

  const candidates = sessions.filter((session) => {
    try {
      return typeof deps.isLocalLeadClaude === 'function' && deps.isLocalLeadClaude(session) === true;
    } catch (error) {
      // REPORT: one session whose eligibility probe throws is skipped, never the sweep.
      reportTo(report, error);
      return false;
    }
  });

  const result = { queued: [], skipped: [] };
  let psText = null;
  if (candidates.length) {
    try {
      psText = String((await deps.psTable()) || '');
    } catch (error) {
      // REPORT: a failed ps read skips the whole sweep rather than guessing at argv.
      reportTo(report, error);
      logLine(log, '[ctm-plugin-reload] skipped (ps_failed)');
      return { queued: [], skipped: [], reason: 'ps_failed' };
    }
  }

  for (const session of candidates) {
    const id = String(session.id);
    let pid = null;
    try {
      pid = deps.pidOf(session);
    } catch (error) {
      // REPORT: one session whose pid probe throws is skipped, never the sweep.
      reportTo(report, error);
    }
    if (!pid) {
      result.skipped.push({ id, reason: 'no_pid' });
      continue;
    }
    const entry = ledger[id];
    if (entry && Number(entry.pid) === pid && String(entry.version) === version) {
      result.skipped.push({ id, reason: 'already_queued' });
      continue;
    }
    const argv = claudeArgvUnder(psText, pid);
    if (argv === null) {
      result.skipped.push({ id, reason: 'no_claude_process' });
      continue;
    }
    if (hasPluginDir(argv)) {
      result.skipped.push({ id, reason: 'has_plugin_dir' });
      continue;
    }
    const clientMessageId = `ctm-plugin-reload:${id}:${pid}:${version}`;
    let eventId;
    try {
      eventId = await deps.router.enqueue({
        programId: PROGRAM_ID,
        target: id,
        kind: 'program.relay',
        payload: { text: RELOAD_TEXT, clientMessageId },
      });
    } catch (error) {
      // REPORT: one refused enqueue is not the sweep's failure; with no ledger entry the next boot
      // retries this session.
      reportTo(report, error);
      continue;
    }
    if (eventId === null || eventId === undefined) {
      reportTo(report, new Error(`ctm-plugin-reload: enqueue refused for ${id}`));
      continue;
    }
    ledger[id] = { pid, version, queuedAt: queuedAtOf(deps) };
    result.queued.push(id);
  }

  if (pruned || result.queued.length) await writeLedger(file, ledger, report);
  logLine(log, `[ctm-plugin-reload] queued ${result.queued.length} (sessions: ${result.queued.join(',')}) skipped ${result.skipped.length}`);
  return result;
}

/**
 * One sweep per CTM boot, as the `.then()` of `S.scheduleManagedSkillsRefreshAtBoot(...)`.
 * Never rejects -- every fault is REPORTED through `deps.report` and the caller's promise chain stays
 * resolved, so boot is never blocked.
 *
 * @param {object} deps the injected dependencies; `report` is the error sink, `log` the one-line summary logger.
 * @returns {Promise<{queued: string[], skipped: Array<{id: string, reason: string}>, reason?: string}>}
 */
async function sweepLiveSessionReloads(deps = {}) {
  try {
    return await runSweep(deps);
  } catch (error) {
    // REPORT: an unexpected throw is reported here and never reaches the boot chain.
    reportTo(deps.report, error);
    return { queued: [], skipped: [] };
  }
}

module.exports = {
  sweepLiveSessionReloads,
  productionDeps,
  isLocalLeadClaudeSession,
  sessionPid,
  claudeArgvUnder,
  hasPluginDir,
  parsePsRows,
  PROGRAM_ID,
  RELOAD_TEXT,
};

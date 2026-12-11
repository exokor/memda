'use strict';

// The SERVER half of the operator stop for exactly ONE hook-declared background
// shell of a local session. The UI button is the other half.
//
// The operator's click is the decision (report by default, stop on a decision). What this
// module never does is guess: the target is a process group leader (pid === pgid) that is a
// STRICT descendant of the session's agent pid AND whose argv carries the ledger entry's declared
// label in the CLI's own `eval '…'` encoding. Zero or several matches, an identity change between
// two reads, or a target that is the agent's own group all refuse with nothing signalled.
//
// Identity is the triple (pid, pgid, startedAt) — never a process name: pgrep-style
// matching matches its own observer and would signal a second session's identically-worded shell.
//
// Escalation is the ladder and ONLY the ladder: SIGTERM the group, wait the lifecycle's park
// grace, re-read, SIGKILL the group if any row of that pgid remains, re-read, report survivors.
// There is no caller-chosen signal. Nothing here removes the ledger entry (the CLI's next
// Stop/task notification does that) and nothing retries.

const { execFile } = require('node:child_process');
// A platform without a graceful first step (win32) has no process group and no
// signal at all -- the seam's tree kill (`taskkill /T /F`) is the ONE step, so the ladder arms no
// grace timer there. POSIX keeps today's group signal untouched.
const { killTree, supportsGracefulSignal } = require('@memda/shared/platform/process-tree.js');
// win32 identity comes from the platform seam's inventory (proc-info), never from `ps`.
const { listProcesses } = require('@memda/shared/platform/proc-info.js');
const { lifecycleConfigFromEnv } = require('./session-lifecycle');
const { requesterFromRequest } = require('./restart-ledger');

// The read, verbatim: one `ps` read carrying the identity triple (lstart = process start time)
// plus the argv the label is matched against. `-axo` is macOS/BSD; the GNU spelling is the same.
const PS_STOP_ARGS = Object.freeze(['-axo', 'pid=,ppid=,pgid=,lstart=,command=']);
const PS_TIMEOUT_MS = 10_000;
const PS_MAX_BUFFER = 8 * 1024 * 1024;

// The response carries a head, not the whole argv: a Claude Code background shell's command line
// embeds the entire snapshot preamble and can be tens of kilobytes.
const ARGV_HEAD_MAX = 200;

// Inside the CLI's `eval '…'` a single quote is encoded as '"'"' (observed in a live argv,
// a directly measured fact). The needle deliberately has no closing quote: the ledger label is the
// command truncated to 160 chars, so the real argv is normally LONGER than the needle.
const EVAL_QUOTE_ESCAPE = `'"'"'`;

const STOP_BODY_LIMIT_BYTES = 1024;
const AUDIT_KIND = 'status-background-stopped';

// One stop per (session, task) at a time. Postgres-free and process-free on purpose: the key is
// only ever held across an awaited resolve + ladder, and it is released in `finally`.
const inFlightStops = new Set();

// `  44398   51583   44398 Mon Oct 26 17:58:01 2026     /bin/zsh -c source …`
// lstart is FIVE whitespace-separated tokens; the argv is everything after them, verbatim except
// for the whitespace run ps uses to align the column. Day-of-month is space-padded by ps
// ("Mon Oct  6 …"), which is why lstart is token-matched and then normalised rather than sliced.
const STOP_ROW_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)(?:\s+(.*))?$/;

function parseStopRows(text) {
  const rows = [];
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = STOP_ROW_RE.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid)) continue;
    rows.push({
      pid,
      ppid,
      pgid,
      startedAt: match[4].trim().replace(/\s+/g, ' '),
      command: String(match[5] == null ? '' : match[5]).trim(),
    });
  }
  return rows;
}

// The substring every Claude Code background shell's argv carries: the wrapper's `eval '<command>'`
// with the command's own single quotes in the shell's close/double/open encoding.
function evalNeedle(label) {
  return `eval '${String(label == null ? '' : label).replace(/'/g, EVAL_QUOTE_ESCAPE)}`;
}

function strictDescendants(byParent, agentPid) {
  const seen = new Set([agentPid]);
  const queue = [...(byParent.get(agentPid) || [])];
  const out = [];
  while (queue.length) {
    const pid = queue.shift();
    // A cyclic or duplicated ppid edge must not turn the walk into an infinite loop.
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(byParent.get(pid) || []));
  }
  return out;
}

// The candidate/target view of a row — what the 409 and the 200 both carry.
function candidateOf(row) {
  return {
    pid: row.pid,
    pgid: row.pgid,
    startedAt: row.startedAt,
    argvHead: String(row.command || '').slice(0, ARGV_HEAD_MAX),
  };
}

// rows → the single group leader that is this session's declared shell, or a typed refusal.
function resolveBackgroundTarget(rows, { agentPid, label } = {}) {
  const agent = Number(agentPid);
  const byPid = new Map();
  const byParent = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Number.isSafeInteger(row && row.pid)) continue;
    if (!byPid.has(row.pid)) byPid.set(row.pid, row);
    const kids = byParent.get(row.ppid);
    if (kids) kids.push(row.pid);
    else byParent.set(row.ppid, [row.pid]);
  }
  // The agent's own group is never a target (a refusal): its row when present, the pid itself
  // otherwise — the CLI is a group leader of its own, so the fallback is the same value.
  const agentRow = byPid.get(agent);
  const agentPgid = agentRow ? Number(agentRow.pgid) : agent;
  const needle = evalNeedle(label);

  const candidates = [];
  for (const pid of strictDescendants(byParent, agent)) {
    const row = byPid.get(pid);
    if (!row) continue;
    // A group LEADER only: signalling a non-leader would signal whichever group it happened to
    // be in, i.e. someone else's (a `sleep` under bounded.js leads its own group).
    if (Number(row.pid) !== Number(row.pgid)) continue;
    if (!String(row.command || '').includes(needle)) continue;
    candidates.push(row);
  }
  if (!candidates.length) return { error: 'task_process_not_found' };
  // Refusal outranks ambiguity: a candidate inside the agent's own group means the label matched
  // something that is not a background task at all, and the agent's group is exactly what park
  // and the freeze machinery own.
  if (candidates.some((row) => Number(row.pgid) === agentPgid)) return { error: 'target_is_agent' };
  if (candidates.length > 1) {
    return { error: 'ambiguous', candidates: candidates.map(candidateOf).sort((a, b) => a.pid - b.pid) };
  }
  return { target: candidateOf(candidates[0]) };
}

function targetIdentity(target) {
  return { pid: target.pid, pgid: target.pgid, startedAt: target.startedAt };
}

// The same triple compared across two reads, or against the chip's `expect`. pid/pgid arrive as
// JSON numbers or strings depending on the client, so they are compared numerically; startedAt is
// ps's own text and is compared verbatim.
function sameIdentity(left, right) {
  return Number(left && left.pid) === Number(right && right.pid)
    && Number(left && left.pgid) === Number(right && right.pgid)
    && String(left && left.startedAt) === String(right && right.startedAt);
}

function groupMembers(rows, pgid) {
  return (Array.isArray(rows) ? rows : []).filter((row) => Number(row && row.pgid) === Number(pgid));
}

// Production sleep. `deps.sleep` is the seam the ladder tests use so no test waits 8 s.
function defaultSleep(ms) {
  /* deadline-exempt: the ladder's one-shot TERM grace (parkTermGraceMs), awaited inside a single operator stop request and held at most once per (session, task) by the 423 lock; not a standing recovery timer */
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// true = the signal was delivered; false = the group was already gone (ESRCH, a success of a
// kind: nothing to escalate to). Anything else is a real failure the operator must see.
function signalGroup(kill, pgid, signal) {
  try {
    kill(-pgid, signal);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    throw error;
  }
}

// (win32): the same delivered/gone/failed contract, on top of the platform seam's tree kill.
// `killTree` never throws -- it reports through its result -- so this adapts { ok, code } back to
// the ladder's boolean, and re-throws anything that is not "already gone" as the operator-visible
// failure the POSIX path throws too.
async function signalTree(killTreeFn, pid, platform) {
  const result = await killTreeFn(pid, { signal: 'SIGTERM', platform });
  if (result && result.ok) return true;
  if (result && result.code === 'ESRCH') return false;
  const error = new Error(`tree kill failed for pid ${pid}: ${(result && result.code) || 'unknown'}`);
  error.code = result && result.code;
  throw error;
}

// The ladder, in order: resolve, re-resolve and require the SAME identity triple, SIGTERM the
// group, wait `graceMs`, re-read, SIGKILL the group if any row of that pgid is left, re-read,
// report survivors, except on a platform without a graceful first step: there the ladder is
// ONE forceful tree kill. `readRows` / `kill` / `killTree` / `platform` / `graceMs` / `sleep` are
// seams (production: defaultReadRows / process.kill / the platform seam / process.platform /
// lifecycleConfigFromEnv().parkTermGraceMs / defaultSleep).
async function stopBackgroundTask({
  readRows,
  run,
  kill = process.kill,
  killTree: killTreeSeam = killTree,
  platform = process.platform,
  agentPid,
  label,
  graceMs,
  sleep = defaultSleep,
  expect = null,
} = {}) {
  const read = readRows || defaultReadRows;
  const first = resolveBackgroundTarget(await read({ platform, run }), { agentPid, label });
  if (first.error) return first;
  // The chip's last view, checked before anything is signalled: a caller naming a different
  // process than the one we just resolved is looking at a stale row.
  if (expect && !sameIdentity(expect, first.target)) {
    return { error: 'identity_changed', expected: expect, observed: targetIdentity(first.target) };
  }
  const second = resolveBackgroundTarget(await read({ platform, run }), { agentPid, label });
  if (second.error) return second;
  if (!sameIdentity(second.target, first.target)) {
    return { error: 'identity_changed', expected: targetIdentity(first.target), observed: targetIdentity(second.target) };
  }
  const target = second.target;
  const grace = Number.isFinite(Number(graceMs)) ? Number(graceMs) : lifecycleConfigFromEnv().parkTermGraceMs;
  // A platform with no graceful signal has no ladder to run -- one forceful tree kill is the
  // whole stop, so nothing below arms a timer or escalates.
  const graceful = supportsGracefulSignal({ platform });
  const signalled = [];
  let delivered;
  try {
    delivered = graceful
      ? signalGroup(kill, target.pgid, 'SIGTERM')
      : await signalTree(killTreeSeam, target.pid, platform);
  } catch (error) {
    return { error: 'signal_failed', message: String((error && error.message) || error), target, signalled };
  }
  // ESRCH on TERM: the group left between the read and the signal, so there is nothing to
  // escalate to — no KILL, no survivors.
  if (!delivered) return { target, signalled, survivors: [], absent: true };
  signalled.push('SIGTERM');
  if (!graceful) return { target, signalled, survivors: [], absent: false }; // win32's one step
  await sleep(grace);
  let members = groupMembers(await readRows(), target.pgid);
  if (members.length) {
    try {
      if (signalGroup(kill, target.pgid, 'SIGKILL')) signalled.push('SIGKILL');
    } catch (error) {
      return { error: 'signal_failed', message: String((error && error.message) || error), target, signalled };
    }
    members = groupMembers(await readRows(), target.pgid);
  }
  return {
    target,
    signalled,
    // The survivor row: `comm` is the basename of the first argv token (`/bin/zsh -c …` → zsh).
    survivors: members.map((row) => ({
      pid: row.pid,
      pgid: row.pgid,
      comm: (String(row.command || '').trim().split(/\s+/)[0] || '').split('/').pop(),
    })),
    absent: false,
  };
}

// (win32): identity is (pid, startTimeMs) and "the group" is the pid's descendants — the
// seam's row shape has no pgid, so each row is mapped as its own group leader (pgid === pid) and
// the tree kill (`taskkill /T`) is what reaches the descendants. POSIX keeps today's read
// below: proc-info's POSIX `ps` carries no pgid, and the ladder needs one, so moving it there
// would drop the group id (reported as a seam gap — proc-info.js is not owned by this package).
async function defaultReadRows({ platform = process.platform, run } = {}) {
  if (platform === 'win32') {
    const rows = await listProcesses({ platform, run });
    return rows.map((row) => ({
      pid: row.pid,
      ppid: row.ppid,
      pgid: row.pid,
      startedAt: row.startTimeMs == null ? '' : String(row.startTimeMs),
      command: row.command == null ? '' : String(row.command),
    }));
  }
  const binary = platform === 'darwin' ? '/bin/ps' : 'ps';
  // The CALLBACK contract, deliberately not `promisify(execFile)`: a wrapped `child_process`
  // (the hermetic test runner preloads exactly such a wrapper) keeps the callback but loses
  // util.promisify.custom, and promisify then resolves with the raw stdout STRING — `{ stdout }`
  // is undefined and every read comes back empty.
  const stdout = await new Promise((resolve, reject) => {
    execFile(binary, PS_STOP_ARGS, { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER }, (error, out) => {
      if (error) { reject(error); return; }
      resolve(String(out));
    });
  });
  return parseStopRows(stdout);
}

function decodeParam(value) {
  const raw = value == null ? '' : String(value);
  return decodeURIComponent(raw);
}

// POST /api/sessions/:id/background/:taskId/stop
//
// deps are lib/api/sessions.js's `_deps`: getSession, sendJsonResponse, readJsonRequestBody,
// recordSessionDiagnostic. `deps.readRows` / `deps.kill` / `deps.graceMs` / `deps.sleep` are TEST
// SEAMS only — production passes none of them.
async function handleStopRequest(req, res, params, deps = {}) {
  const send = (status, body) => deps.sendJsonResponse(res, status, body);
  let sessionId = '';
  let taskId = '';
  try {
    sessionId = decodeParam(params && params['1']);
    taskId = decodeParam(params && params['2']);
  } catch {
    /* expected: malformed percent-encoding is the client's error, not a stop decision */
    return send(400, { error: 'invalid_id' });
  }

  const session = deps.getSession(sessionId);
  if (!session) return send(404, { error: 'session_not_found' });

  const entry = session._statusLedger && session._statusLedger.background
    ? session._statusLedger.background.get(taskId)
    : undefined;
  if (!entry) return send(404, { error: 'task_not_declared' });
  // The declared set also carries non-shell work (subagents). Only a shell is a process tree.
  if (entry.type !== 'shell') return send(409, { error: 'not_a_shell' });

  // server.js's `_lifecycleProcessGroupId` derivation, re-stated here because server.js is frozen
  // and this route must not reach into it.
  const agentPid = Number((session.ptyProcess && session.ptyProcess.pid) || session.pid);
  if (!Number.isSafeInteger(agentPid) || agentPid <= 1) return send(409, { error: 'no_agent_process' });

  // The body is optional (`expect` = the chip's last view). An EMPTY body is the normal click;
  // a non-empty body that does not parse is a request we could not read, so nothing is signalled.
  let expect = null;
  if (deps.readJsonRequestBody) {
    try {
      const body = await deps.readJsonRequestBody(req, { limitBytes: STOP_BODY_LIMIT_BYTES });
      expect = body && typeof body === 'object' && body.expect ? body.expect : null;
    } catch {
      /* expected: an unreadable body never defaults to a target */
      return send(400, { error: 'invalid_body' });
    }
  }

  const key = `${sessionId}:${taskId}`;
  if (inFlightStops.has(key)) return send(423, { error: 'stop_in_progress' });
  inFlightStops.add(key);
  try {
    const result = await stopBackgroundTask({
      readRows: deps.readRows || defaultReadRows,
      run: deps.run,
      kill: deps.kill,
      killTree: deps.killTree,
      platform: deps.platform,
      graceMs: deps.graceMs,
      sleep: deps.sleep,
      agentPid,
      label: entry.label,
      expect,
    });
    const target = result.target || null;
    // One audit row per DECIDED request (refusals included). Its writer's return value is the
    // response's auditId (null when the writer coalesced the row); a failure to write it must
    // never change the outcome the operator is about to see.
    let auditId = null;
    try {
      auditId = deps.recordSessionDiagnostic(sessionId, AUDIT_KIND, {
        taskId,
        label: String(entry.label || '').slice(0, 160),
        pid: target ? target.pid : null,
        pgid: target ? target.pgid : null,
        startedAt: target ? target.startedAt : null,
        signalled: result.signalled || [],
        survivors: result.survivors || [],
        error: result.error || null,
        requester: requesterFromRequest(req),
      }) ?? null;
    } catch (err) {
      console.error(`[background-stop] ${AUDIT_KIND} diagnostic failed:`, err && err.message);
    }

    if (result.error === 'signal_failed') return send(500, { error: 'signal_failed', message: result.message });
    if (result.error) {
      return send(409, {
        error: result.error,
        ...(result.candidates ? { candidates: result.candidates } : {}),
        ...(result.expected !== undefined ? { expected: result.expected, observed: result.observed } : {}),
      });
    }
    return send(200, {
      ok: true,
      taskId,
      target: result.target,
      signalled: result.signalled,
      survivors: result.survivors,
      absent: !!result.absent,
      auditId,
    });
  } finally {
    inFlightStops.delete(key);
  }
}

module.exports = {
  PS_STOP_ARGS,
  parseStopRows,
  evalNeedle,
  resolveBackgroundTarget,
  stopBackgroundTask,
  defaultReadRows,
  handleStopRequest,
};

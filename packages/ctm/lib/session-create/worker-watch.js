'use strict';
// The worker rewake watcher.
//
// Today a Claude lead parks in `memda_worker_wait`; Claude Code moves the call to the background
// after 120 s and the server returns `woke_on:"timeout"` after 540 s, so the lead is woken with no
// new fact at all. The watcher replaces that with: the lead ENDS
// after delegating, and an asyncRewake hook (the landing-watch pattern
// lib/landing/rewake-watch.js) wakes it exactly once when the worker reaches a terminal state.
//
// Terminal facts come from FILES, never HTTP: every worker stop writes
// `<reportsDir>/<ctm_session_id>.terminal.json` (lib/session-create/worker-ledger.js:111
// writeTerminalSentinel), so the watcher works on a machine whose CTM has restarted, moved port or
// died. The watcher exits 0 for anything that is not a terminal fact, so a broken watcher can only
// fail silent.
//
// Exit codes (the asyncRewake contract, bin/claude-hook.js):
//   2 = one line per collected terminal fact was written to stderr (wake);
//   0 = nothing to say: not a delegate/resume call, a refusal, no CTM lead id, nothing pending,
//       another watcher already delivered this lead's facts, or the watcher's own deadline.

const fs = require('fs');
const path = require('path');

const { strFlag, createEnvFlags } = require('../env-flags');
const { getDataDir } = require('../data-dir');
// The seen/reminded markers
// are written SYNCHRONOUSLY (the hook path cannot await), so they go through the two already-blessed
// sync helpers rather than a hand-rolled fs call -- the platform seam's win32-safe atomic replace
// (`writeFileAtomicSync`, packages/shared/platform/fs-replace.js) and lib/storage-migration's
// `ensureDir`/`safeReadJson`. Neither adds a new main-thread sync site to this file.
const { ensureDir, safeReadJson } = require('../storage-migration');
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');
// The owner-only file mode comes from the seam, never a raw literal here (platform-seam-lint
// pattern 6): packages/shared/platform/secure-fs.js publishes OWNER_FILE_MODE for exactly this.
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
// The one decoder that turns a hook
// `tool_response` into the text the tool printed, shared with the landing watcher so a Bash object
// response and an MCP content-block response are read the same way here and there.
const { toolResponseText } = require('../hook-response-text');

// Claude Code's MCP tool names (packages/agent/mcp-contract.js:752,816). The watcher is armed as a sibling
// of the landing-watch row, on the two tools that create or continue a worker.
const MCP_DELEGATE_TOOL = 'mcp__memda__memda_delegate_implementation';
const MCP_RESUME_TOOL = 'mcp__memda__memda_resume_worker';
const MCP_TOOLS = new Set([MCP_DELEGATE_TOOL, MCP_RESUME_TOOL]);

// The installed hook timeout is 43 200 s; the watcher's own deadline sits 60 s under it, so
// the process always exits itself before Claude Code enforces the timeout on it. Mirrors
// rewake-watch.js:44-45.
const HOOK_TIMEOUT_S = 43200;
const DEFAULT_POLL_MS = 5000;
const DEFAULT_DEADLINE_MS = (HOOK_TIMEOUT_S - 60) * 1000;

// The three terminal statuses worker-ledger.js:274 (_TERMINAL_STATUSES) writes into the sentinel.
const TERMINAL_STATUSES = new Set(['report_ready', 'failed', 'exited']);

// One line per fact is at most 400 chars (the same MAX_TEXT worker-notices.js:15 uses).
const MAX_LINE = 400;

const STATE_SUBDIR = 'worker-watch';
const NEXT_LINE = 'Next: review the report(s); no reply is needed for this notice.';

// A refused delegate (`"ok":false`) or a refused resume (`"accepted":false`) launched nothing, so
// there is no worker to watch. An MCP error result (`"isError":true`) likewise names no worker.
const REFUSAL_RE = /"ok"\s*:\s*false|"accepted"\s*:\s*false|"isError"\s*:\s*true/;
// The worker identity and its generation, read out of the tool response JSON. Both the launch
// result (delegate-worker.js:663 `{ctm_session_id, generation: 1, report_path, …}`) and the resume
// projection (packages/agent/worker-resume-result.js:10-13) carry both keys.
const WORKER_ID_RE = /"ctm_session_id"\s*:\s*"([A-Za-z0-9._:-]{1,160})"/;
const GENERATION_RE = /"generation"\s*:\s*(\d+)/;
const WORKER_ID_VALUE_RE = /^[A-Za-z0-9._:-]{1,160}$/;

// ─── payload classification (pure) ────────────────────────────────────────────────────────────

// The CTM session id, read through env-flags so this file adds no raw `process.env.CTM_*` read
// (flag lint). Production passes nothing (main's default is process.env); the tests pass a plain
// object, which gets its own tiny reader.
function sessionFromEnv(env) {
  if (!env || env === process.env) return strFlag('CTM_SESSION_ID', '');
  return createEnvFlags({ env }).strFlag('CTM_SESSION_ID', '');
}

/**
 * Pure: decide whether this PostToolUse payload armed a worker, and whom.
 * `hookInput` is Claude Code's PostToolUse stdin JSON `{session_id, tool_name, tool_input, …}`.
 * The leader the wake belongs to is the CTM session the hook process was spawned for
 * (`CTM_SESSION_ID`) — exactly the way rewake-watch.js:279 identifies its session; the payload's
 * `session_id` is the provider session, not a CTM id this hook can map.
 * Returns `{ lead, workerId, generation }`, or null for any other tool call, for a refusal/error
 * result, and for a response that names no worker.
 *
 * The structured result is read FIRST — a refusal (`ok === false`), a refused resume
 * (`accepted === false`) or an MCP error (`isError === true`) is a fact, not a string to
 * pattern-match — and only then the text the tool printed, through the shared decoder
 * (`../hook-response-text`). The id regexes stay JSON-quoted, which is exactly what an
 * object-shaped MCP response (`{content:[{type:'text', text:'{"ctm_session_id":…}'}]}`) decodes to.
 */
function parseArm(hookInput, { env = process.env } = {}) {
  if (!hookInput || typeof hookInput !== 'object' || Array.isArray(hookInput)) return null;
  const toolName = typeof hookInput.tool_name === 'string' ? hookInput.tool_name : '';
  if (!MCP_TOOLS.has(toolName)) return null;
  const lead = sessionFromEnv(env);
  if (!lead) return null;
  const response = hookInput.tool_response;
  if (response && typeof response === 'object' && !Array.isArray(response)
    && (response.ok === false || response.accepted === false || response.isError === true)) {
    return null;
  }
  // A structured result that carries the worker id at top level is read as a fact: the shared
  // decoder keeps string VALUES, not key names, so the JSON-quoted regexes below cannot see it.
  if (response && typeof response === 'object' && !Array.isArray(response)
    && typeof response.ctm_session_id === 'string' && WORKER_ID_VALUE_RE.test(response.ctm_session_id)) {
    const generation = response.generation === undefined ? 1 : response.generation;
    if (!Number.isInteger(generation) || generation < 1) return null;
    return { lead, workerId: response.ctm_session_id, generation };
  }
  const text = toolResponseText(response);
  if (!text || REFUSAL_RE.test(text)) return null;
  const idMatch = WORKER_ID_RE.exec(text);
  if (!idMatch) return null;
  const genMatch = GENERATION_RE.exec(text);
  // A delegate always answers generation 1; a response that omits it is still a real worker, so the
  // armed generation falls back to the lowest possible one (a newer terminal still counts).
  const generation = genMatch ? Number.parseInt(genMatch[1], 10) : 1;
  if (!Number.isInteger(generation) || generation < 1) return null;
  return { lead, workerId: idMatch[1], generation };
}

// ─── state paths (one directory per lead) ─────────────────────────────────────────────────────

// Ids are opaque; keep each to one path segment so a surprising value can never escape the
// worker-watch directory (the same guard rewake-watch.js:159 applies to its lock name).
function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_');
}

function watchRootFor(stateDir) {
  return path.join(stateDir, STATE_SUBDIR);
}

function leadDirFor(stateDir, lead) {
  return path.join(watchRootFor(stateDir), safeSegment(lead));
}

function armedPathFor(stateDir, lead, workerId) {
  return path.join(leadDirFor(stateDir, lead), `${safeSegment(workerId)}.armed`);
}

function deliveredPathFor(stateDir, lead, workerId) {
  return path.join(leadDirFor(stateDir, lead), `${safeSegment(workerId)}.delivered`);
}

// The SEEN and REMINDED
// markers, siblings of `.delivered` in the same per-lead directory.
function seenPathFor(stateDir, lead, workerId) {
  return path.join(leadDirFor(stateDir, lead), `${safeSegment(workerId)}.seen`);
}

function remindedPathFor(stateDir, lead, workerId) {
  return path.join(leadDirFor(stateDir, lead), `${safeSegment(workerId)}.reminded`);
}

// The LEAD-level reminder window (one per lead, not per worker): the last time the Stop reconcile
// listed this lead's unread results. A sibling of the per-worker `.reminded` marker, in the same
// per-lead directory but NOT worker-scoped, so one busy manager lead gets ONE forced turn per window
// rather than one per finished worker.
function leadRemindedPathFor(stateDir, lead) {
  return path.join(leadDirFor(stateDir, lead), '.lead-reminded');
}

function lockPathFor(stateDir, lead) {
  return path.join(watchRootFor(stateDir), `${safeSegment(lead)}.lock`);
}

function terminalPathFor(reportsDir, workerId) {
  return path.join(reportsDir, `${workerId}.terminal.json`);
}

// ─── terminal facts (reads, never HTTP) ───────────────────────────────────────────────────────

async function readJson(file) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    /* expected: a missing or half-written file (the sentinel is renamed into place) reads as "not
       there yet"; the caller keeps polling rather than waking on a state it could not read */
    return null;
  }
}

function readTerminal(reportsDir, workerId) {
  return readJson(terminalPathFor(reportsDir, workerId));
}

// A delivered marker: null when there is no marker, `{}` when one exists but cannot be parsed (it
// still means "a delivery happened", so it can only ever suppress a duplicate).
async function readDeliveredMarker(file) {
  let raw;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch {
    /* expected: no marker file means nothing was delivered yet */
    return null;
  }
  try { return JSON.parse(raw); } catch { return {}; /* expected: unreadable marker still counts as delivered */ }
}

function terminalGeneration(terminal) {
  const value = Number(terminal && terminal.generation);
  return Number.isInteger(value) && value > 0 ? value : 1;
}

// True when the worker's sentinel reports a terminal status at or after the armed generation.
function isTerminalFor(terminal, armedGeneration) {
  if (!terminal) return false;
  if (!TERMINAL_STATUSES.has(String(terminal.status || ''))) return false;
  return terminalGeneration(terminal) >= Number(armedGeneration || 1);
}

/**
 * Has this worker already been delivered to its lead by a watcher, at this generation or a
 * newer one? Synchronous on purpose — lib/session-create/worker-notices.js drains notices on the
 * hook path and cannot await. The mark is generation-scoped so a RESUMED worker's next terminal
 * (a new fact) is still delivered, while the same generation is never delivered twice. A marker that
 * exists but carries no readable generation counts as delivered, so a corrupt marker can only ever
 * suppress a duplicate, never cause a second delivery.
 */
function isDelivered(lead, workerId, generation, stateDir) {
  let raw;
  try {
    raw = fs.readFileSync(deliveredPathFor(stateDir, lead, workerId), 'utf8');
  } catch {
    /* expected: no marker means no watcher has delivered this worker */
    return false;
  }
  let marker;
  try { marker = JSON.parse(raw); } catch { marker = {}; /* expected: a present-but-unreadable marker still means "delivered" */ }
  return deliveredCovers(marker, generation);
}

// True when a delivered marker (or null, for "no marker") already covers this generation.
function deliveredCovers(marker, generation) {
  if (marker === null || marker === undefined) return false;
  const markerGeneration = Number(marker && marker.generation);
  if (!Number.isInteger(markerGeneration)) return true;
  return markerGeneration >= Number(generation || 1);
}

// ─── seen / reminded markers (SYNC: the hook path cannot await) ────────────────────────────────
//
// The lead's SEEN and
// REMINDED facts used to live only in the worker row's `runtime_json` (`lead_seen` / `stop_reminded`).
// On the primary the main-thread SQLite write lock is FAIL-FAST, so during a burst of workers
// finishing at once every one of those writes threw SQLITE_WRITE_LOCK_BUSY; the catches swallowed it
// and the Stop reminder re-fired until a write happened to land. These markers move the AUTHORITATIVE fact off the contended row onto the same
// per-lead file store the `.delivered` fact already uses (`deliveredPathFor`/`isDelivered`), written
// synchronously with an atomic tmp+rename. Every reader ORs the marker with the row, so a row
// written by older code (lead_seen / stop_reminded only, no marker) keeps working unchanged.

// A marker object, or null for "no marker -- or an unreadable one". Unlike `deliveredCovers`, a
// present-but-unreadable marker reads as NOT recorded here: that can only cause one EXTRA reminder,
// never a dropped one, and silence is exactly the failure the lock-busy incident produced.
function readMarkerSync(file) {
  const parsed = safeReadJson(file, null);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

// True when a marker (or null, for "no marker") already covers this generation. A marker present but
// carrying no readable generation counts as covering, so it can never be lowered by a later write.
function markerCovers(marker, generation) {
  if (marker === null || marker === undefined) return false;
  const markerGeneration = Number(marker.generation);
  if (!Number.isInteger(markerGeneration)) return true;
  return markerGeneration >= Number(generation || 1);
}

/**
 * Write one generation-scoped marker synchronously: `ensureDir` + the platform seam's atomic
 * tmp+rename (`writeFileAtomicSync`, owner-only mode). MONOTONIC: an existing marker at a higher or
 * equal generation is never lowered, so a stale write is a no-op. Returns true only when this call
 * wrote the file.
 *
 * A write failure is REPORTED (console.error), never swallowed: on the hook path this marker is the
 * durable seen/reminded fact, so a lost write is exactly the burst this store survives.
 */
function writeGenerationMarkerSync(file, generation, nowMs) {
  const gen = Number(generation);
  if (!Number.isInteger(gen) || gen < 1) return false;
  try {
    if (markerCovers(readMarkerSync(file), gen)) return false; // never lower a stored higher generation
    ensureDir(path.dirname(file));
    writeFileAtomicSync(file, JSON.stringify({ generation: gen, at_ms: Number(nowMs) || Date.now() }), { mode: OWNER_FILE_MODE });
    return true;
  } catch (error) {
    // REPORT: the marker is the durable fact on the hook path; log the failure (never a bare swallow)
    // so the write-lock burst that motivated this store stays visible.
    console.error('[worker-watch] marker write failed:', file, (error && error.message) || error);
    return false;
  }
}

/** Record that the lead looked at worker `workerId` at `generation`. Sync; true when written. */
function markSeen(stateDir, lead, workerId, generation, nowMs = Date.now()) {
  if (!stateDir || !lead || !workerId) return false;
  return writeGenerationMarkerSync(seenPathFor(stateDir, lead, workerId), generation, nowMs);
}

/** Record that the Stop reminder for (`workerId`, `generation`) was shown. Sync; true when written. */
function markReminded(stateDir, lead, workerId, generation, nowMs = Date.now()) {
  if (!stateDir || !lead || !workerId) return false;
  return writeGenerationMarkerSync(remindedPathFor(stateDir, lead, workerId), generation, nowMs);
}

/**
 * Record that the Stop reconcile listed this LEAD's unread results at `nowMs` (the lead-level
 * reminder window). Sync; true when written. NOT generation-scoped: it is one timestamp per lead,
 * overwritten on each reminder, and it is the WINDOW's anchor -- a missing/unreadable marker reads
 * as "never reminded". Written with the same `ensureDir` + atomic `writeFileAtomicSync` +
 * OWNER_FILE_MODE as the per-worker markers, and a failure is REPORTED, never swallowed, because on
 * the hook path this marker is what bounds the forced-turn loop.
 */
function markLeadReminded(stateDir, lead, nowMs = Date.now()) {
  if (!stateDir || !lead) return false;
  try {
    ensureDir(leadDirFor(stateDir, lead));
    writeFileAtomicSync(leadRemindedPathFor(stateDir, lead), JSON.stringify({ at_ms: Number(nowMs) || Date.now() }), { mode: OWNER_FILE_MODE });
    return true;
  } catch (error) {
    // REPORT: this marker is the durable fact that bounds the Stop loop; log the failure so a lost
    // write stays visible (the same burst the per-worker markers survive).
    console.error('[worker-watch] marker write failed:', leadRemindedPathFor(stateDir, lead), (error && error.message) || error);
    return false;
  }
}

/** True when the `.seen` marker for (lead, workerId) already covers `generation`. */
function seenCovers(stateDir, lead, workerId, generation) {
  return markerCovers(readMarkerSync(seenPathFor(stateDir, lead, workerId)), generation);
}

/** True when the `.reminded` marker for (lead, workerId) already covers `generation`. */
function remindedCovers(stateDir, lead, workerId, generation) {
  return markerCovers(readMarkerSync(remindedPathFor(stateDir, lead, workerId)), generation);
}

/** The `at_ms` the lead-level reminder window was last anchored at, or 0 (missing/unreadable). */
function leadRemindedAt(stateDir, lead) {
  if (!stateDir || !lead) return 0;
  const marker = readMarkerSync(leadRemindedPathFor(stateDir, lead));
  const at = Number(marker && marker.at_ms);
  return Number.isFinite(at) ? at : 0;
}

// ─── armed / delivered markers ────────────────────────────────────────────────────────────────

async function writeJsonAtomic(file, value) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fs.promises.rename(tmp, file);
}

// The marker carries
// the watching process's own pid, so a reader can tell a live watcher from one this file's `finally`
// (#disarmArmed) never got to run for -- a watcher killed with its lead's process group leaves its
// marker behind, and presence alone would then promise a wake nobody will send. `disarmArmed` is
// unaffected: it removes the marker by generation, which this shape still carries.
function writeArmed(file, generation, nowMs) {
  return writeJsonAtomic(file, { generation, armed_at_ms: nowMs, pid: process.pid });
}

function writeDelivered(file, generation, nowMs) {
  return writeJsonAtomic(file, { generation, delivered_at_ms: nowMs });
}

/**
 * Record that the
 * worker's terminal fact reached its lead through a READ — `memda_worker_wait` / `memda_worker_status`
 * returning the terminal status to the lead that owns the worker. The result is then in the lead's
 * context, which is what a delivery is, so the SAME `.delivered` marker the watcher writes is
 * written here and every later channel skips the fact: the watcher's own collection (collectTerminal),
 * the notice queue (worker-notices.js#drainNotices reads isDelivered) and the Stop nudge.
 *
 * Generation-scoped exactly like the watcher's own write: a RESUMED worker's next terminal (a newer
 * generation) is a new fact and is still delivered, and an existing marker at a HIGHER generation is
 * never lowered — a stale read can only ever suppress a duplicate, never a newer fact. Answers true
 * only when this call is the one that wrote the marker (and false for a marker that already covered
 * the generation, or for an unreadable generation, treated as covering).
 */
async function markDeliveredByRead(stateDir, leadCtmSessionId, workerId, generation, nowMs = Date.now()) {
  const value = Number(generation);
  const gen = Number.isInteger(value) && value > 0 ? value : 1;
  if (!leadCtmSessionId || !workerId) return false;
  const file = deliveredPathFor(stateDir, leadCtmSessionId, workerId);
  if (deliveredCovers(await readDeliveredMarker(file), gen)) return false;
  await writeDelivered(file, gen, nowMs);
  return true;
}

/**
 * Drop the `.armed`
 * marker a watcher wrote for ITSELF, when it exits without having delivered that worker's fact.
 *
 * The marker is what every reader takes as "a wake is coming for this worker"
 * (lead-wake.js#hookArmedForWorker -> the wait's `hook_armed` answer, and the Stop-nudge
 * suppression), so one left behind by a watcher that hit its own deadline (or found the fact already
 * delivered) is a wake nobody will ever send: the worker outlives its watcher, the nudge stays
 * silent and the wait answers "End your turn now; the worker-watch hook wakes you" for a process
 * that is gone.
 *
 * Only THIS watcher's own generation is removed: a resumed worker's newer watcher (a higher
 * generation) may have re-armed the same path while this one was still parked, and its marker is
 * that wake's only evidence. A marker that is already gone, or that another run replaced with the
 * same generation, needs no removal — and a failed unlink never turns a silent exit into a failure.
 */
async function disarmArmed(file, generation) {
  try {
    const marker = await readJson(file);
    // No marker (nothing to remove), an unreadable one, or one another run wrote at a DIFFERENT
    // generation: none of them is this watcher's own promise, so none of them is removed here.
    if (!marker || Number(marker.generation) !== Number(generation)) return;
    await fs.promises.unlink(file);
  } catch {
    /* expected: an already-removed marker (or one another watcher replaced) needs no removal; the
       exit code the hook returns is the watcher's answer and is never changed by this cleanup */
  }
}

// ─── one collector per lead (exactly the rewake-watch.js:189-209 pid lock) ───────────────

// The pid-liveness rule every "is this holder still there?" question in this module asks (the
// collection lock here, and the `.armed` marker in lead-wake.js#hookArmedForWorker, which
// imports THIS function rather than restating the rule).
function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    /* expected: ESRCH means the process that wrote this pid is gone (or the pid was never a
       process), which is exactly the stale case both callers want to read as "not alive" */
    return false;
  }
}

async function readLockPid(lockPath) {
  try {
    const value = Number.parseInt((await fs.promises.readFile(lockPath, 'utf8')).trim(), 10);
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    /* expected: an unreadable or malformed lock file is treated as stale rather than fatal — the
       alternative is a permanent lock nobody can clear */
    return null;
  }
}

// `open(path, 'wx')` is the atomic test-and-set — exactly one concurrent watcher creates the file,
// every other one sees EEXIST — and a lock whose pid is alive belongs to a live watcher. A lock
// whose pid is gone is stale and gets replaced.
async function acquireLock(lockPath, isPidAlive) {
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fs.promises.open(lockPath, 'wx');
      try { await handle.writeFile(`${process.pid}\n`); } finally { await handle.close(); }
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = await readLockPid(lockPath);
      if (owner !== null && isPidAlive(owner)) return false;
      try {
        await fs.promises.unlink(lockPath);
      } catch {
        /* expected: another watcher may have replaced the stale lock between the read and this
           unlink; the retry below re-tests the file rather than trusting this removal */
      }
    }
  }
  return false;
}

async function releaseLock(lockPath) {
  try {
    await fs.promises.unlink(lockPath);
  } catch {
    /* expected: the lock is already gone (a crash-recovery path replaced it, or a double release) —
       there is nothing left to remove and no outcome depends on it */
  }
}

// ─── collection + wake text ─────────────────────────────────────────────────────────

// Every armed worker of this lead whose sentinel is terminal for its armed generation and that has
// no delivered marker. The markers are written here, under the lead lock, so a second watcher for
// the same lead sees them and exits silent (level-triggered, coalescing).
async function collectTerminal(leadDir, reportsDir, nowMs) {
  let names;
  try {
    names = await fs.promises.readdir(leadDir);
  } catch {
    /* expected: a lead with no armed worker has no directory yet — nothing to collect */
    return [];
  }
  const items = [];
  for (const name of names.filter((n) => n.endsWith('.armed')).sort()) {
    const workerId = name.slice(0, -'.armed'.length);
    const armed = await readJson(path.join(leadDir, name));
    const armedGeneration = Number(armed && armed.generation) || 1;
    // Generation-scoped: a resume re-arms the same worker id at a newer generation, whose terminal is
    // a NEW fact the lead has not seen, so only a mark at or above this armed generation skips it.
    const marker = await readDeliveredMarker(path.join(leadDir, `${workerId}.delivered`));
    if (deliveredCovers(marker, armedGeneration)) continue;
    const terminal = await readTerminal(reportsDir, workerId);
    if (!isTerminalFor(terminal, armedGeneration)) continue;
    items.push({
      workerId, status: String(terminal.status || ''), generation: terminalGeneration(terminal), failure: terminal.failure || null,
      // Carry the sentinel's own superseded fact so the wake line can name it (a
      // string -- 'finalization' | 'final_answer' -- when the report was superseded by this
      // generation's final answer, else null).
      reportSuperseded: typeof terminal.report_superseded === 'string' && terminal.report_superseded ? terminal.report_superseded : null,
    });
    await writeDelivered(path.join(leadDir, `${workerId}.delivered`), terminalGeneration(terminal), nowMs);
  }
  return items;
}

/**
 * One line per fact, at most 400 chars each, ending with the next action rather than a request
 * for narration. Pure.
 */
function formatWake(items, { reportsDir } = {}) {
  const lines = (Array.isArray(items) ? items : []).map((item) => {
    const failure = item.failure && typeof item.failure === 'object' ? item.failure : null;
    const klass = failure && typeof failure.class === 'string' ? failure.class : '';
    const code = failure && typeof failure.code === 'string' ? failure.code : '';
    const detail = klass || code ? ` — failure ${klass}/${code}` : '';
    const reportPath = path.join(String(reportsDir || ''), `${item.workerId}.md`);
    // The mtime rule: a report file the worker can no longer touch is not
    // necessarily its last word. Two grades, matching the status reader's own split:
    //   'finalization'  -- its request limit ran out (tools off), so the final answer IS the report.
    //   'final_answer'  -- ADVISORY: it exited without rewriting the file in its final turn, so the
    //                      final answer is NEWER than the file -- but the file is still the report in
    //                      the ordinary flow, so the line says "read BOTH".
    // Every line here is TERMINAL (collectTerminal only emits terminal sentinels), so each says the
    // worker has EXITED and that no further wake is coming for this generation. The two superseded
    // forms are the brief's exact strings; the ordinary form keeps the long-standing `: report <path>`
    // prefix and appends the exit fact, so the wording change is additive.
    const base = item.reportSuperseded === 'finalization'
      ? `Worker ${item.workerId} ${item.status}: exited; its final answer supersedes report ${reportPath} — read memda_worker_status`
      : item.reportSuperseded === 'final_answer'
        ? `Worker ${item.workerId} ${item.status}: exited; its final answer is newer than report ${reportPath} — read both with memda_worker_status`
        : `Worker ${item.workerId} ${item.status}: report ${reportPath} — the worker has exited; no further wake will come for this generation`;
    return `${base}${detail}`.slice(0, MAX_LINE);
  });
  lines.push(NEXT_LINE);
  return lines.join('\n');
}

// ─── the watch ────────────────────────────────────────────────────────────────────────────────

function defaultSleep(ms) {
  /* deadline-exempt: the poll interval between sentinel reads; runWorkerWatch bounds the loop by its own deadlineMs and Claude Code enforces the hook's 43200 s timeout */
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * The watch itself. Exit codes: 2 = one wake line per collected terminal fact was
 * written to stderr; 0 = nothing to say. Every dependency of the decision is injectable so the
 * tests never sleep on a real clock, never touch a real session, and never depend on wall time.
 */
async function runWorkerWatch({
  lead,
  workerId,
  generation = 1,
  reportsDir,
  stateDir,
  now = Date.now,
  sleep = defaultSleep,
  pollMs = DEFAULT_POLL_MS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  if (!lead || !workerId || !reportsDir || !stateDir) return 0;
  const armedPath = armedPathFor(stateDir, lead, workerId);
  try {
    await writeArmed(armedPath, generation, now());
  } catch {
    /* expected: without the armed marker this worker is invisible to every collector, so the wake
       could never arrive — exit silent now rather than block a hook process on a lost cause */
    return 0;
  }

  // The marker is this run's promise that a wake will arrive for this worker, so
  // every exit that is NOT that wake has to take it back. Nothing below sets `delivered` except the
  // wake itself, so the deadline, the "another watcher holds the lock" and the "already delivered"
  // exits all disarm.
  let delivered = false;
  try {
    const deadlineAt = now() + deadlineMs;
    for (;;) {
      const terminal = await readTerminal(reportsDir, workerId);
      if (isTerminalFor(terminal, generation)) break;
      if (now() >= deadlineAt) return 0; // the watch outlived its own deadline
      await sleep(pollMs);
    }

    const lockPath = lockPathFor(stateDir, lead);
    let locked = false;
    try {
      locked = await acquireLock(lockPath, isPidAlive);
      if (!locked) return 0; // another live watcher of this lead already holds the collection lock
      const items = await collectTerminal(leadDirFor(stateDir, lead), reportsDir, now());
      if (!items.length) return 0; // every fact was already delivered — level-triggered, no duplicate
      process.stderr.write(`${formatWake(items, { reportsDir })}\n`);
      delivered = true;
      return 2;
    } finally {
      if (locked) await releaseLock(lockPath);
    }
  } finally {
    if (!delivered) await disarmArmed(armedPath, generation);
  }
}

/**
 * The hook entry point (bin/claude-hook.js route `worker-watch`). Resolves the two roots the watch
 * needs from the CTM data dir — the same resolver worker-ledger.js uses
 * (`path.resolve(getDataDir(), 'worker-reports')`, worker-ledger.js:73) — so production never
 * hard-codes a home directory.
 */
async function main({
  stdinText,
  env = process.env,
  now = Date.now,
  sleep = defaultSleep,
  pollMs = DEFAULT_POLL_MS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  reportsDir = null,
  stateDir = null,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  let payload;
  try {
    payload = JSON.parse(stdinText || '');
  } catch {
    /* expected: a hook payload that is not JSON describes no tool call, so there is nothing to
       watch and nothing to say */
    return 0;
  }
  const arm = parseArm(payload, { env });
  if (!arm) return 0;
  const dataDir = stateDir || getDataDir();
  return runWorkerWatch({
    lead: arm.lead,
    workerId: arm.workerId,
    generation: arm.generation,
    reportsDir: reportsDir || path.resolve(dataDir, 'worker-reports'),
    stateDir: dataDir,
    now,
    sleep,
    pollMs,
    deadlineMs,
    isPidAlive,
  });
}

module.exports = {
  parseArm,
  runWorkerWatch,
  formatWake,
  isDelivered,
  // The delivered marker written by a READ instead of by this watcher — the wait /
  // status handlers call it for the lead that owns the worker they just answered.
  markDeliveredByRead,
  main,
  // Exported for the tests and for a reader who needs the same paths/constants.
  armedPathFor,
  deliveredPathFor,
  // Fix: the sync seen/reminded markers beside the async `.delivered` one.
  seenPathFor,
  remindedPathFor,
  leadRemindedPathFor,
  markSeen,
  markReminded,
  markLeadReminded,
  seenCovers,
  remindedCovers,
  leadRemindedAt,
  readMarkerSync,
  markerCovers,
  writeGenerationMarkerSync,
  lockPathFor,
  terminalPathFor,
  leadDirFor,
  watchRootFor,
  acquireLock,
  releaseLock,
  // The pid-liveness rule the `.armed` marker's reader composes (lead-wake.js), so the
  // lock and the marker can never disagree about what "alive" means.
  defaultIsPidAlive,
  TERMINAL_STATUSES,
  DEFAULT_POLL_MS,
  DEFAULT_DEADLINE_MS,
  HOOK_TIMEOUT_S,
  MAX_LINE,
  NEXT_LINE,
  MCP_DELEGATE_TOOL,
  MCP_RESUME_TOOL,
};

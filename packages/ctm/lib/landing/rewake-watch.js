'use strict';
// The landing rewake watcher.
//
// A landing job can wait hours before it merges, and the submitting agent session has already
// ended its turn by then — nothing tells it the job finished. Claude Code runs a command hook with
// `asyncRewake: true` in the background and, on exit code 2, shows the hook's stderr to the model
// as a system reminder and wakes the session even while it is idle. This module is that hook's
// whole logic: it recognizes a landing submit — or the fleet resolver's own `land resolve`, which
// queues and waits on a job just the same — in a PostToolUse payload, then polls the job file until
// it reaches a terminal state and prints ONE outcome paragraph (exit 2), or exits 0 with nothing to
// say.
//
// Exit 0 means "nothing to say" — never a wake on a guess. The watcher exits 0 when the tool
// call was neither a landing submit nor a landing resolve, when no job id is found, when the job is
// not this session's, when another live watcher already holds this (job, session), and when its own
// deadline passes. It never exits 2 for anything but a terminal job state, so a broken watcher can
// only fail silent.
//
// The one NON-terminal line this watcher prints is the `target_dirty` HOLD notice — the
// job's gate PASSed and a human's checkout is holding the paths it needs, so the session is told once
// that the job is held (not failed) and lands by itself; the watcher keeps watching the same job.
//
// The watcher keeps only that
// terminal fast path. A job that gains a `hold` is NOT terminal (it keeps `state: 'queued'` and its
// place in the queue) but its hold already carries an attention telling its submitter exactly what to
// do, delivered by CTM's drain — so the watcher defers to it, counts `rewake-deferred-to-attention`
// and exits 0 instead of competing with it. A watch that reaches its own deadline counts
// `rewake-lapsed` (with the last state it read) and exits 0, because that is the case the `outcome`
// attention has to take over.
//
// No HTTP, no CTM process: the job files under `<git common dir>/landing/jobs/` are the whole
// input, so the hook works on a machine whose CTM has restarted, moved port, or died.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const queue = require('./queue');
// The mirror's forwarding half. `syncForwardedOnce` writes a forwarded job's remote
// terminal state back onto the LOCAL job (so this watcher's own terminal test sees it), and
// `DEFAULT_POLL_MS` is the ONE poll interval, defined there so this module and forward.js's `land
// wait` cannot drift and the dependency stays one-way (no cycle for tools/dependency-lint.js).
const forward = require('./forward');
// The poll loop reads the job through `readJson`, which answers null on ENOENT and THROWS
// (`state_unreadable`) on anything else — so "the job file vanished" and "the queue is unreadable"
// are told apart, and the streak counter below counts real read errors instead of nothing.
const state = require('./state');
const { commonDir } = require('./git');
const { loadTargetLandingConfig } = require('./config');
const { createEnvFlags, strFlag } = require('../env-flags');
const { toolResponseText } = require('../hook-response-text');

// Claude Code's MCP tool name for `memda_landing_submit` (packages/agent/lib/landing-mcp-tools.js), and the
// Claude Code tool that a scripted `land submit` / `land resolve` runs through.
const MCP_SUBMIT_TOOL = 'mcp__memda__memda_landing_submit';
const LAND_SUBMIT_RE = /\bland(?:\.js)?\s+submit\b/;
// The fleet resolver's own landing verb (lib/landing/resolve-cli.js cmdResolve). A resolver session
// — CTM-started, or a `/fleet-sync` run in the user's own session — ends its work with
// `land resolve <syncJobId> --worktree <dir> [--wait] [--json]`, which VALIDATES the resolution and
// queues a NEW job `kind:"resolve"`; under `--wait` it blocks until that job is terminal. Arming on
// this command is what tells the resolver session its own job finished: the resolve job carries
// `submittedBy.session` of the session that ran the verb, so ownership and dedup work exactly as
// they do for `land submit`.
//
// The subcommand is matched anywhere in the command line, so `land.js resolve`, the bare `land
// resolve`, and a bounded wrapper (`node tools/bounded.js --deadline-ms … -- land resolve …`) all
// classify the same way; the job id itself is NEVER read from the command — the sync job id it
// names is the job that was already blocked/failed, while the receipt names the new resolve job,
// and the receipt is the only authority this watcher follows.
const LAND_RESOLVE_RE = /\bland(?:\.js)?\s+resolve\b/;
// `--worktree <dir>` or `--worktree=<dir>`; both are valid, and the verb queues nothing without it
// (cmdResolve refuses a `--worktree`-less invocation as a usage error).
const WORKTREE_FLAG_RE = /--worktree(?:=|\s+)\S/;
// The verb's other half: `land resolve <jobId> --claim [--session <id>]` only marks the resolver key
// as owned by this session and submits no job at all, so it is never an arm. The lookahead keeps the
// flag exactly `--claim` (or `--claim=…`), never a longer flag that merely starts with it.
const CLAIM_FLAG_RE = /--claim(?![-\w])/;
// The job id: 16 Crockford-base32 characters, the first two of which are the epoch ms bucket
// (`01…` for every id minted in the current era) — see queue.newJobId.
const JOB_ID_STRICT_RE = /^01[0-9a-z]{14}$/;
const JOB_ID_JSON_RE = /"jobId"\s*:\s*"(01[0-9a-z]{14})"/;
// Case-insensitive: on decoded text the receipt is `job <id> queued …` on stdout but the progress
// line land.js prints is `land: Job <id> …` with a capital J (land.js:1111,1151).
const JOB_ID_HUMAN_RE = /\bjob (01[0-9a-z]{14})\b/i;
// A refused submit queued nothing, so there is no job to follow. Checked before the id patterns
// because the refusal puts the already-owned job's id inside its error details.
const REFUSAL_RE = /"ok"\s*:\s*false/;
// The non-JSON half of the same refusal: `land: error: <code>: <message>` is exactly what
// bin/land.js reportFailure writes to stderr when `--json` was not passed, and several of those
// messages NAME the job the verb refused to touch — `job_not_resolvable: job 01… is not a resolvable
// sync job` (resolve-cli.js), `job_terminal: job 01… is already landed` (queue.js). That id is a
// mention, never a receipt: for `land resolve` it is precisely the blocked sync job the resolver was
// opened for, so treating it as the receipt would watch the wrong job. Two uses below: the human-line
// id fallback skips these lines, and a response that is nothing but one of them classifies as
// `refused` rather than as a countable miss.
const LAND_FAILURE_RE = /^land: error: /m;
// A Bash call the host moved to the background printed no job id and queued nothing THIS hook
// can follow — it is neither a miss (the command may still queue a job later) nor an arm.
const BACKGROUND_RE = /Command running in background with ID:/;

// ONE definition, in lib/landing/forward.js (which this module already reaches for its own
// `syncForwardedOnce`), re-exported here under this module's existing name so every reader keeps
// working. A mirror's `land wait` and this watcher therefore poll at the same interval by
// construction, not by two literals that happen to agree.
const DEFAULT_POLL_MS = forward.DEFAULT_POLL_MS;
// The installed hook timeout is 43 200 s; the watcher's own deadline sits 60 s under it, so
// the process always exits itself before Claude Code enforces the timeout on it.
const HOOK_TIMEOUT_S = 43200;
const DEFAULT_DEADLINE_MS = (HOOK_TIMEOUT_S - 60) * 1000;
const MAX_CONSECUTIVE_READ_ERRORS = 3;
// The metrics-schema version an EVENT row carries (queue.js `EVENT_CONTRACT`). Kept local because queue.js exports appendMetric but not its constant, and this
// task must not edit queue.js.
const REWAKE_EVENT_CONTRACT = 2;

// ─── payload classification (pure) ────────────────────────────────────────────────────────────

/**
 * The job id inside already-decoded text, or null. The receipt line wins over a mere mention
 * (`land status` output piped after a submit names jobs too): every line that starts with `{` is
 * parsed as JSON, and the LAST such line whose object is not a refusal and whose `jobId` is a strict
 * id is the receipt. Then the JSON-quoted form, then the human line — case-insensitive, because
 * land.js prints `land: Job <id> …` (capital J) to stderr, and skipping land.js's own failure lines
 * so a refusal's mention of the job it refused is never read as a receipt (LAND_FAILURE_RE). Pure.
 */
function jobIdFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  let receiptId = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.ok !== false && typeof parsed.jobId === 'string' && JOB_ID_STRICT_RE.test(parsed.jobId)) {
        receiptId = parsed.jobId;
      }
    } catch {
      /* expected: a line that merely starts with `{` (a truncated or interleaved log line) is not a
         receipt; the regex fallbacks below still read the whole text */
    }
  }
  if (receiptId) return receiptId;
  const json = JOB_ID_JSON_RE.exec(text);
  if (json) return json[1];
  for (const line of text.split('\n')) {
    // A refusal's own line names the job it refused, not a job it queued (LAND_FAILURE_RE above).
    if (LAND_FAILURE_RE.test(line.trim())) continue;
    const human = JOB_ID_HUMAN_RE.exec(line);
    if (human) return human[1];
  }
  return null;
}

// The directory the tool call ran in; the hook payload's own `cwd` when it names one, and the
// watcher process's cwd otherwise. Shared by the classifier and by main's unarmed-metric path so the
// two can never disagree about which landing root a payload belongs to.
function payloadCwd(payload) {
  return typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
}

/**
 * Pure: is this Bash command line a `land resolve` that really queued a job — the verb, its
 * `--worktree <dir>` (space or `=` form) and not the `--claim` half? Flag order is the caller's, so
 * nothing here depends on it; `--claim` wins over `--worktree` in the CLI itself (cmdResolve routes a
 * claim before any submission), so a command carrying both queues nothing and is not an arm.
 */
function isBashResolveCommand(command) {
  if (typeof command !== 'string' || !command) return false;
  if (!LAND_RESOLVE_RE.test(command)) return false;
  if (CLAIM_FLAG_RE.test(command)) return false;
  return WORKTREE_FLAG_RE.test(command);
}

/**
 * The full verdict for a PostToolUse payload, so arming can be COUNTED and not merely acted on.
 * `payload` is Claude Code's PostToolUse stdin JSON `{ tool_name, tool_input, tool_response, cwd }`.
 * Exactly one of:
 *   { kind: 'not_submit' }                  — neither the MCP submit tool, nor a Bash `land submit`,
 *                                             nor a Bash `land resolve --worktree`;
 *   { kind: 'refused', tool }               — the submit/resolve was refused (`ok === false`, or
 *                                             `"ok":false` in the decoded text), so it queued
 *                                             nothing;
 *   { kind: 'backgrounded', tool }          — the host moved the call to the background;
 *   { kind: 'no_job_id', tool }             — a real submit/resolve whose response names no job id
 *                                             (a countable miss);
 *   { kind: 'armed', jobId, cwd, tool }     — a submit/resolve this watcher can follow.
 * `tool` is `'mcp'` or `'bash'`.
 *
 * A `land resolve` is `tool: 'bash'` like any other scripted landing verb: it is the same process,
 * the same job files and the same session ownership, and its receipt names the NEW `kind:"resolve"`
 * job — the sync job id in the command line is never an input here.
 *
 * Classification order is exactly `landingSubmitFromHook`'s: the structural refusal, then a
 * structural `jobId`, then the decoded text's refusal, then its job id — and only then the
 * backgrounded/no-job-id split, which is invisible to arming (both return null). A structured
 * response is read structurally FIRST — a refusal (`ok === false`) or a top-level `jobId` is a fact,
 * not a string to pattern-match — and only then as the text the tool printed.
 * `toolResponseText` never re-serializes, so the newlines and quotes land.js printed survive to the
 * regexes. Pure.
 */
function submitArmVerdict(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { kind: 'not_submit' };
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  const command = payload.tool_input && typeof payload.tool_input.command === 'string'
    ? payload.tool_input.command
    : '';
  const isMcpSubmit = toolName === MCP_SUBMIT_TOOL;
  const isBashSubmit = toolName === 'Bash' && (LAND_SUBMIT_RE.test(command) || isBashResolveCommand(command));
  if (!isMcpSubmit && !isBashSubmit) return { kind: 'not_submit' };
  const tool = isMcpSubmit ? 'mcp' : 'bash';
  const cwd = payloadCwd(payload);
  const response = payload.tool_response;
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    if (response.ok === false) return { kind: 'refused', tool };
    if (typeof response.jobId === 'string' && JOB_ID_STRICT_RE.test(response.jobId)) {
      return { kind: 'armed', jobId: response.jobId, cwd, tool };
    }
  }
  const text = toolResponseText(response);
  if (REFUSAL_RE.test(text)) return { kind: 'refused', tool };
  const jobId = jobIdFromText(text);
  if (jobId) return { kind: 'armed', jobId, cwd, tool };
  if (BACKGROUND_RE.test(text)) return { kind: 'backgrounded', tool };
  // Checked LAST, so a response carrying a real receipt keeps the receipt as its authority and a
  // backgrounded call is still told apart from a refusal — this only reclassifies what would
  // otherwise be a `no_job_id` miss (a refusal with no `--json`).
  if (LAND_FAILURE_RE.test(text)) return { kind: 'refused', tool };
  return { kind: 'no_job_id', tool };
}

/**
 * Pure: decide whether this PostToolUse payload armed a landing watcher, and its job id.
 * Returns `{ jobId, cwd }`, or null for any other tool call, for `land status` / `land wait`, for a
 * refused submit, for `land resolve --claim` or a resolve with no `--worktree`, and for a submit
 * whose response names no job id (e.g. a backgrounded Bash whose response is only "Command running in
 * background with ID …"). A thin view of `submitArmVerdict`, so the classifier has exactly one
 * implementation.
 */
function landingSubmitFromHook(payload) {
  const verdict = submitArmVerdict(payload);
  return verdict.kind === 'armed' ? { jobId: verdict.jobId, cwd: verdict.cwd } : null;
}

// ─── outcome text ────────────────────────────────────────────────────────────────

// The terminal transition's timestamp. `timestamps` is keyed by the state a job entered, so
// `landed` / `canceled` / `failed` / `blocked` all have a natural key; `gated` and `started` are
// the fallbacks a job that never wrote its own terminal key (an older binary) still has.
function terminalTimeIso(job, now) {
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  const stamped = timestamps[job.state] || timestamps.landed || timestamps.canceled
    || timestamps.gated || timestamps.started || timestamps.queued;
  const parsed = Date.parse(stamped);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(now()).toISOString();
}

/**
 * The one paragraph the watcher prints. Facts and the next action, never a command to the
 * user. Pure.
 */
function outcomeText(job, { target, now = Date.now } = {}) {
  const id = job.id;
  const branch = job.branch || '';
  const tip = String(job.tip || '').slice(0, 12);
  const reason = job.reason ? ` — ${job.reason}` : '';
  const landed = job.state === 'landed'
    ? ` ${target} is now at ${String(job.train || job.tip || '').slice(0, 12)}.`
    : '';
  const inspect = job.state === 'failed' || job.state === 'blocked' ? ` Inspect: land inspect ${id}.` : '';
  // A member the culprit scan ejected carries the failure identity and
  // the exact command that reproduces it; the submitter needs both to fix forward without opening a log.
  // This is the job's OWN pre-merge outcome, so it is still printed.
  const wake = job.state === 'failed' && job.attributed && typeof job.attributed.wake === 'string' && job.attributed.wake.trim()
    ? ` ${job.attributed.wake.trim()}`
    : '';
  // A landed job's
  // post-merge verdict (`postMergeCulprit`) is EVIDENCE for `land status` / `land inspect`, never a
  // notice — the landing queue owns the fix, so a reader of the job sees only the landed sentence.
  return `Landing job ${id} (${branch}@${tip}) ${job.state}${reason} at ${terminalTimeIso(job, now)}.`
    + `${landed}${wake} If your plan continues after this landing, continue it now; otherwise report the outcome to your user.`
    + `${inspect}`;
}

// ─── the held notice ───────────────────────────────────────────────────────────────

/**
 * A job the runner HELD on a dirty target checkout is not
 * terminal, so it is not a wake — the watcher keeps watching (a held job usually lands minutes later,
 * and asking a session to resubmit is exactly what the hold exists to avoid). The submitter is told
 * once, in the same style as `outcomeText`, naming the overlapping paths and saying that the job lands
 * by itself: NOT that the landing failed.
 *
 * `noticedKey` is the hold the caller has already printed, so the notice is one line per HOLD (a
 * 5 s poll over an hour-long wait would otherwise print 700 of them); a re-hold after a later attempt
 * has its own `heldSince` and is announced again. Pure. Returns `{ key, text }` or null.
 */
function heldNotice(job, noticedKey = null) {
  if (!job || job.retryAfterTargetClean !== true || job.holdReason !== 'target_dirty') return null;
  const key = `${job.holdReason}@${job.heldSince || ''}`;
  if (key === noticedKey) return null;
  const paths = Array.isArray(job.holdPaths) ? job.holdPaths : [];
  const named = paths.length ? paths.join(', ') : 'the target checkout';
  return {
    key,
    text: `Landing job ${job.id} (${job.branch || ''}@${String(job.tip || '').slice(0, 12)}) is held, not failed, at ${job.heldSince || terminalTimeIso(job, Date.now)}: `
      + `the target checkout has local changes in ${named}. Nothing is wrong with the gate (it PASSed) — the job lands automatically, `
      + 'with no new gate run, as soon as those paths are clean; do not resubmit it.',
  };
}

// ─── environment (read through lib/env-flags.js, never raw) ───────────────────────────────────

// The CTM session id, read through env-flags so this file adds no raw `process.env.CTM_*` read
// (flag lint). Production passes nothing (main's default is process.env, which is what the
// singleton reads); the tests pass a plain object, which gets its own tiny reader.
function sessionFromEnv(env) {
  if (!env || env === process.env) return strFlag('CTM_SESSION_ID', '');
  return createEnvFlags({ env }).strFlag('CTM_SESSION_ID', '');
}

// ─── landing root ─────────────────────────────────────────────────────────────────────────────

// Exactly `context(cwd).root` in bin/land.js: `<git common dir>/landing`, shared by every worktree
// of the repository. Reuses the queue's own git helper, so no second resolver can drift.
function landingRootFor(cwd) {
  return path.join(commonDir(cwd), 'landing');
}

// ─── one watcher per (job, session) ─────────────────────────────────────────────────────

function watcherDir(root) {
  return path.join(root, 'watchers');
}

// Session ids are opaque; keep them to one path segment so a surprising value can never escape
// the watchers directory. ONE rule, shared by the lock and by the delivered marker below, so
// the writer and every reader of either file can never disagree about the name.
function safeSession(session) {
  return String(session).replace(/[^A-Za-z0-9._-]/g, '_');
}

function lockPathFor(root, jobId, session) {
  return path.join(watcherDir(root), `${jobId}.${safeSession(session)}.pid`);
}

// The delivered
// marker, a sibling of the lock. The lock answers "a watcher is running NOW"; a watcher DELETES
// its lock on the way out (the `finally` in main), so the lock alone cannot answer "this outcome
// was already delivered". The marker is written just before the terminal stderr write and
// outlives the process, which is what stops the attention sweep raising the same outcome again.
function deliveredPathFor(root, jobId, session) {
  return path.join(watcherDir(root), `${jobId}.${safeSession(session)}.delivered`);
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    /* expected: ESRCH means the watcher that wrote this lock is gone (or the pid was never a
       process), which is exactly the stale-lock case the watcher must replace */
    return false;
  }
}

/**
 * Field 22 (`starttime`, in clock ticks since boot) of `/proc/<pid>/stat`, or null when the
 * file cannot be read (pid gone, or a host without /proc). This box's pid counter (pid_max
 * 4,194,304) wraps in under 3 hours, so a bare pid makes a dead watcher's lock look live again; the
 * start time disambiguates a recycled pid.
 *
 * ASYNC on purpose: `hasLiveWatcher` runs on CTM's main thread, and a synchronous read there is a
 * `main-thread-lint` violation (a blocking syscall in the 2 s tick). The read is a promise, and every
 * caller awaits it.
 *
 * The comm field (2) is the executable name in parentheses and MAY contain spaces and further
 * parentheses — `python3 (a) (b c)` is one valid comm — so the split is anchored after the LAST ')':
 * everything after `") "` starts at field 3, which makes starttime index 19 of that split.
 */
async function readProcStartTime(pid, { readFile = fs.promises.readFile } = {}) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime || null;
  } catch {
    /* expected: a pid with no /proc entry (already gone, or a non-Linux host) has no readable start
       time — the caller then falls back to the bare pid, which is exactly today's behaviour */
    return null;
  }
}

/** The lock body — `"<pid> <starttime>\n"`, or `"<pid>\n"` on a host without /proc. */
async function lockBody(pid = process.pid, { readStartTime = readProcStartTime } = {}) {
  const startTime = await readStartTime(pid);
  return startTime ? `${pid} ${startTime}\n` : `${pid}\n`;
}

/**
 * Parse a lock body. `"123\n"` -> `{ pid: 123, startTime: null }` (the legacy shape),
 * `"123 456\n"` -> `{ pid: 123, startTime: '456' }`, anything else -> `{ pid: null, startTime: null }`.
 * Pure.
 */
function parseLockBody(text) {
  const match = /^\s*(\d+)(?:\s+(\d+))?\s*$/.exec(text == null ? '' : String(text));
  if (!match) return { pid: null, startTime: null };
  const pid = Number.parseInt(match[1], 10);
  if (!Number.isInteger(pid) || pid <= 0) return { pid: null, startTime: null };
  return { pid, startTime: match[2] || null };
}

/**
 * Is the process named by a parsed lock body still the SAME live process? `isPidAlive(pid)` AND
 * — when the lock carries a start time and this host can read the live pid's — that they match. A
 * lock with no start time (the legacy body, or a non-Linux host) behaves exactly as before: alive pid
 * wins. A pid that is not alive, or a recycled pid whose start time differs, is stale.
 *
 * Async because the start-time read is (see readProcStartTime); `isPidAlive` stays synchronous — it is
 * `process.kill(pid, 0)`, which does not read the filesystem.
 */
async function lockHolderAlive({ pid, startTime } = {}, { isPidAlive = defaultIsPidAlive, readStartTime = readProcStartTime } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  if (startTime === null || startTime === undefined) return true;
  const live = await readStartTime(pid);
  if (live === null || live === undefined) return true;
  return String(live) === String(startTime);
}

// The raw lock body, or null when it cannot be read. An unreadable lock is STALE, never fatal — the
// alternative is a permanent lock nobody can clear.
async function readLockText(lockPath) {
  try {
    return await fs.promises.readFile(lockPath, 'utf8');
  } catch {
    /* expected: an unreadable lock file is treated as stale rather than fatal */
    return null;
  }
}

// One watcher per (job, session). The lock has to appear ATOMICALLY with its pid: creating it
// through `open(path, 'wx')` and only then writing the pid leaves a window in which a concurrent
// loser reads an empty file, concludes the lock is stale, unlinks it and takes a lock of its own —
// two live watchers on one (job, session), which is exactly the race this guards (load widens
// that window). So the pid is written to a unique temp file in the same directory FIRST, and the
// lock itself is created with `link(tmp, lockPath)` — still an atomic test-and-set (exactly one
// concurrent watcher links, every other one sees EEXIST), but a reader of `lockPath` can never
// observe it without the pid. The temp file is always removed in `finally`, so a crashed acquire
// leaves at most one stray `.tmp` (never a lock), and a lock whose pid is gone stays stale and gets
// replaced as before.
//
// The body is `lockBody(process.pid)` — pid AND start time — and the EEXIST branch decides
// staleness with `lockHolderAlive`, so a RECYCLED pid (this box's pid counter wraps in under 3 h)
// no longer makes a dead watcher's lock look live. A legacy `"<pid>\n"` lock still decides on the
// pid alone.
async function acquireLock(lockPath, isPidAlive = defaultIsPidAlive) {
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
  const tmpPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, await lockBody(process.pid));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.promises.link(tmpPath, lockPath);
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (await lockHolderAlive(parseLockBody(await readLockText(lockPath)), { isPidAlive })) return false;
        try {
          await fs.promises.unlink(lockPath);
        } catch {
          /* expected: another watcher may have replaced the stale lock between the read and this
             unlink; the retry below re-tests the file rather than trusting this removal */
        }
      }
    }
    return false;
  } finally {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      /* expected: the only unresolvable case is a temp file we already failed to create; both
         outcomes above are decided by `lockPath`, and a leftover `.tmp` is inert (nothing ever
         reads a `.tmp` as a lock), so a failed cleanup must not turn a held lock into a throw */
    }
  }
}

async function releaseLock(lockPath) {
  try {
    await fs.promises.unlink(lockPath);
  } catch {
    /* expected: the lock is already gone (a crash-recovery path replaced it, or a double release) —
       there is nothing left to remove and no outcome depends on it */
  }
}

// ─── the delivered marker ──────────────────────────────────────────────────────────────

/**
 * Record that this (job, session) outcome has been DELIVERED to the
 * session, as `{"state": <job.state>, "at": <iso>}` beside the lock. Written atomically (temp file
 * + rename in the same directory), so a reader never sees a half-written marker, and `at` is the
 * one clock the caller passes in.
 *
 * A THROWN failure is the caller's to report: `main` catches it, prints one `[landing-watch]`
 * line on stderr and still exits 2 (the wake is the product; the marker only stops a duplicate).
 * Resolves to the marker path.
 */
async function markLandingDelivered(root, jobId, sessionId, state, nowMs = Date.now()) {
  const file = deliveredPathFor(root, jobId, sessionId);
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    const body = JSON.stringify({ state: String(state || ''), at: new Date(nowMs).toISOString() });
    await fs.promises.writeFile(tmp, body, { mode: 0o600 });
    await fs.promises.rename(tmp, file);
  } finally {
    try {
      await fs.promises.unlink(tmp);
    } catch {
      /* expected: the rename already moved the temp file, so this unlink is the normal ENOENT —
         nothing reads a `.tmp`, so a failed cleanup is inert */
    }
  }
  return file;
}

/**
 * The state recorded in the delivered marker for this (job, session), or null when there is
 * no marker, the marker is unreadable, or it carries no readable state. ASYNC on purpose: this runs
 * on CTM's main thread inside the attention sweep (lib/program/attention-sweeps.js#watchedOrDelivered),
 * where a synchronous read is a main-thread-lint violation — the same reason `readProcStartTime` above
 * is async.
 */
async function landingDeliveredState(root, jobId, sessionId) {
  let raw;
  try {
    raw = await fs.promises.readFile(deliveredPathFor(root, jobId, sessionId), 'utf8');
  } catch {
    /* expected: no marker for this (job, session) — the outcome has not been delivered by a watcher */
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* expected: a torn or hand-edited marker names no state, which can only make the sweep raise
       its notice — never suppress one */
    return null;
  }
  return parsed && typeof parsed.state === 'string' && parsed.state ? parsed.state : null;
}

// ─── the watch ────────────────────────────────────────────────────────────────────────────────

function defaultSleep(ms) {
  /* deadline-exempt: the poll interval between job-file reads; main() bounds the loop by its own deadlineMs and Claude Code enforces the hook's 43200 s timeout */
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// One metrics row per wake, so a wake is countable; an `event` override
// (`rewake-armed`, `rewake-unarmed`) so an arm — and a submit that could not be armed — is countable
// too. Best-effort by construction — a metrics write must never change the exit code, and the outcome
// text is what the session reads.
function appendRewakeMetric(root, entry) {
  try {
    queue.appendMetric(root, { contract: REWAKE_EVENT_CONTRACT, event: 'rewake', ...entry });
  } catch {
    /* expected: the wake itself is the product; a metrics append that fails (read-only landing dir,
       a lost race on the file) must not turn a delivered outcome back into a silent exit */
  }
}

// The target branch name the outcome names. The job record does not carry it today, so fall back to
// the repository's own committed landing policy (the same loader land.js uses) and then to 'main'.
function resolveTarget(cwd, job) {
  if (job && typeof job.target === 'string' && job.target) return job.target;
  try {
    const config = loadTargetLandingConfig(cwd);
    return (config && config.target) || 'main';
  } catch {
    /* expected: a repository whose target branch is missing, or whose committed policy is
       unreadable, still has a job to report — 'main' is land.js's own default and names the
       branch the reader will look at first */
    return 'main';
  }
}

/**
 * The poll loop's default reader. `queue.readJob` wraps `state.readJsonSafe`, which turns ANY
 * read error into null — so a queue that is genuinely unreadable (a torn or permission-denied file)
 * looked exactly like "the job file vanished" and the watcher exited 0 on the first null, with its
 * three-strike retry never counting anything. `state.readJson` answers null ONLY on ENOENT and throws
 * `state_unreadable` otherwise, so a throw becomes a strike and null still means vanished.
 */
function readJobStrict(root, id) {
  const file = queue.jobFile(root, id);
  const raw = state.readJson(file);
  if (!raw) return null;
  state.assertContract(raw, { file });
  return raw;
}

/**
 * The hook entry point. Exit codes: 2 = a terminal outcome was printed to stderr (wake), 0 =
 * nothing to say — unchanged by this change, which only adds the arming counts to `<root>/metrics`. Every
 * dependency of the decision is injectable so the tests never sleep, never touch a real repository,
 * and never depend on wall-clock time.
 */
async function main({
  stdinText,
  env = process.env,
  now = Date.now,
  sleep = defaultSleep,
  pollMs = DEFAULT_POLL_MS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  readJob = readJobStrict,
  landingRootFor: rootFor = landingRootFor,
  isPidAlive = defaultIsPidAlive,
  // The forwarded-job read-back. Injected so the unit test runs without a transport; the
  // production default is forward.js's own exported function, so there is exactly one implementation.
  syncForwarded = forward.syncForwardedOnce,
} = {}) {
  let payload;
  try {
    payload = JSON.parse(stdinText || '');
  } catch {
    /* expected: a hook payload that is not JSON describes no tool call, so there is nothing to
       watch and nothing to say */
    return 0;
  }
  const verdict = submitArmVerdict(payload);
  // Only an armed submit is watched. Nothing is counted for a non-submit, a refusal or a
  // backgrounded call — the count is the submits the watcher could have followed and did not.
  if (verdict.kind === 'not_submit' || verdict.kind === 'refused' || verdict.kind === 'backgrounded') return 0;
  const session = sessionFromEnv(env);
  if (!session) return 0;

  // A real submit whose response names no job id is a silent miss — count it, so
  // the rate is a query instead of an invisible exit 0. The count needs the landing root; a cwd
  // outside a repository has none and then there is nowhere to write it.
  if (verdict.kind === 'no_job_id') {
    let unarmedRoot;
    try {
      unarmedRoot = rootFor(payloadCwd(payload));
    } catch {
      /* expected: a cwd outside a git repository has no landing root, so there is no metrics file to
         count this miss in */
      return 0;
    }
    appendRewakeMetric(unarmedRoot, {
      event: 'rewake-unarmed', reason: 'no_job_id', tool: verdict.tool, session, at: new Date(now()).toISOString(),
    });
    return 0;
  }

  let root;
  try {
    root = rootFor(verdict.cwd);
  } catch {
    /* expected: a cwd outside a git repository has no landing root, so no landing job can have
       come from it */
    return 0;
  }

  // First read: existence and ownership decide whether a watcher is warranted at all. A
  // torn read here is not retried — exit 0 rather than spawn a watcher on a guess.
  let first;
  try {
    first = readJob(root, verdict.jobId);
  } catch {
    /* expected: an unreadable job file at watch start means the queue's own writer is mid-rename;
       the hook exits silent instead of waking the session on a state it could not read */
    return 0;
  }
  if (!first) return 0;
  if (!first.submittedBy || first.submittedBy.session !== session) return 0;

  const lockPath = lockPathFor(root, verdict.jobId, session);
  let locked = false;
  try {
    locked = await acquireLock(lockPath, isPidAlive);
    if (!locked) return 0; // Another live watcher already holds this (job, session)

    // This watcher is armed — count it BEFORE the poll loop, so a job that never finishes still
    // shows that a watcher was armed for it. A watcher that lost the lock above is not counted: only
    // one watcher per (job, session) exists, and that one is the one holding the lock.
    appendRewakeMetric(root, {
      event: 'rewake-armed', jobId: verdict.jobId, tool: verdict.tool, session, at: new Date(now()).toISOString(),
    });

    const deadlineAt = now() + deadlineMs;
    let readErrors = 0;
    // The state the last SUCCESSFUL read saw. A watch that ends at its own deadline has no terminal
    // state to report, so this is the only thing that can say what the job was still doing.
    let lastState = null;
    // The ONE hold this watcher has already told the session about (never one line per poll).
    let noticedHold = null;
    for (;;) {
      let job = null;
      let failed = false;
      try {
        job = readJob(root, verdict.jobId);
      } catch {
        /* expected: a torn or unreadable job file is retried; three in a row mean the queue is
           unreadable, and the watcher exits silent rather than waking the session on a guess */
        failed = true;
      }
      if (failed) {
        readErrors += 1;
        if (readErrors >= MAX_CONSECUTIVE_READ_ERRORS) return 0;
      } else {
        readErrors = 0;
        if (!job) return 0; // the job file vanished under us — nothing left to report
        // A FORWARDED job's verdict lives on the integrator, so the local record is only
        // ever `forwarded` — never terminal — and this watcher would poll a queue-owned state for its
        // whole 12 h deadline. Ask forward.js to read the integrator ONCE and write a terminal answer
        // back onto the local job (the same call `land wait` makes); the read below then sees it and
        // wakes exactly as it would for a local job. A transport fault is REPORTED and the watch keeps
        // polling: a hook must never die on one unreadable hop.
        // A PARKED forward (`forwarding`) takes the same call, which replays it first.
        if (job.state === 'forwarded' || job.state === 'forwarding') {
          let synced = null;
          try {
            synced = await syncForwarded({ root, cwd: verdict.cwd }, verdict.jobId, {});
          } catch (error) {
            /* REPORT: one unreadable hop is not the job's verdict — the loop retries on its own
               interval and the session is woken by the next successful read, never by an invented
               state; the fault is counted so a broken transport is visible instead of silent */
            appendRewakeMetric(root, {
              event: 'rewake-forward-unreadable',
              jobId: verdict.jobId,
              session,
              reason: (error && error.code) || 'unexpected',
              at: new Date(now()).toISOString(),
            });
          }
          if (synced && synced.terminal) {
            try {
              const written = readJob(root, verdict.jobId);
              if (written) job = written;
            } catch {
              /* expected: the queue's own writer is mid-rename — the terminal state is already on
                 disk and the NEXT poll reads it, so the record this poll already holds is enough */
            }
          }
        }
        lastState = job.state || null;
        // A HELD job is not terminal — it keeps `state: 'queued'` and its place in the
        // queue — but the hold's own attention already tells this session what to do, through CTM's
        // drain (queue-holds.js writes `job.attention`, attention-sweeps.js delivers it). A wake here
        // would deliver the same instruction twice, and a held job can stay queued for hours, so the
        // watcher would otherwise poll for up to 12 h for an outcome the hold already stated. Defer to
        // the attention: one metric row, exit silent.
        if (job.hold) {
          appendRewakeMetric(root, {
            event: 'rewake-deferred-to-attention',
            jobId: verdict.jobId,
            session,
            reason: job.hold.reason,
            at: new Date(now()).toISOString(),
          });
          return 0;
        }
        if (queue.TERMINAL_STATES.includes(job.state)) {
          // Record the delivery BEFORE printing it, so the attention sweep
          // (lib/program/attention-sweeps.js#watchedOrDelivered) can see that this (job, session,
          // state) was already delivered after this process releases its lock and exits. A failed
          // marker write is REPORTED and never blocks the wake: the wake is the product, and a
          // missing marker can only cause the duplicate this fix removes, never lose the fact.
          try {
            await markLandingDelivered(root, verdict.jobId, session, job.state, now());
          } catch (error) {
            /* REPORT: one diagnostic line on the same stream the outcome travels on; exit 2 below
               is unchanged, so the session still hears the outcome exactly once from here */
            process.stderr.write(`[landing-watch] delivered-marker write failed: ${(error && error.message) || error}\n`);
          }
          process.stderr.write(`${outcomeText(job, { target: resolveTarget(verdict.cwd, job), now })}\n`);
          appendRewakeMetric(root, { jobId: verdict.jobId, state: job.state, session, at: new Date(now()).toISOString() });
          return 2;
        }
        // A HELD job is not terminal and the watcher keeps watching it — but the submitter is
        // told once, in the same style, rather than left to wonder why the job is not landing.
        const held = heldNotice(job, noticedHold);
        if (held) {
          noticedHold = held.key;
          process.stderr.write(`${held.text}\n`);
        }
      }
      if (now() >= deadlineAt) {
        // The watch outlived its own deadline. Count it — a lapsed watch is exactly the case
        // where the `outcome` attention has to take over — then exit silent.
        appendRewakeMetric(root, {
          event: 'rewake-lapsed',
          jobId: verdict.jobId,
          session,
          state: lastState,
          at: new Date(now()).toISOString(),
        });
        return 0;
      }
      await sleep(pollMs);
    }
  } finally {
    if (locked) await releaseLock(lockPath);
  }
}

module.exports = {
  landingSubmitFromHook,
  submitArmVerdict,
  jobIdFromText,
  outcomeText,
  // The non-terminal held notice (pure), exported for the tests and for a reader who needs
  // the same text.
  heldNotice,
  main,
  // Exported for the tests and for a reader who needs the same paths/constants.
  landingRootFor,
  lockPathFor,
  acquireLock,
  releaseLock,
  // The delivered marker beside the lock — written by the watcher
  // before its exit 2, read by CTM's attention sweep (lib/program/attention-sweeps.js) through the
  // same path helper, so the writer and the reader cannot disagree about the name or the shape.
  deliveredPathFor,
  markLandingDelivered,
  landingDeliveredState,
  safeSession,
  // The lock body and its liveness rule, exported for CTM's own reader
  // (lib/program/attention-sweeps.js#hasLiveWatcher) and for the tests.
  readProcStartTime,
  lockBody,
  parseLockBody,
  lockHolderAlive,
  terminalTimeIso,
  DEFAULT_POLL_MS,
  DEFAULT_DEADLINE_MS,
  HOOK_TIMEOUT_S,
  MAX_CONSECUTIVE_READ_ERRORS,
  REWAKE_EVENT_CONTRACT,
  MCP_SUBMIT_TOOL,
};

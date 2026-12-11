'use strict';
// The `gate-watch` asyncRewake PostToolUse hook.
//
// A commit gate started as a background Bash call can take ~90 minutes to collect its full failure
// set, and Claude Code only wakes the agent when the background process EXITS. That
// left a session idle for 83 minutes with the verdict already FAIL at minute 7.
//
// The gate writes a durable record: `<runDir>/started.json` before the first phase, then
// `<runDir>/failing.json` the moment a phase ends in a terminal FAIL, then `<runDir>/completed.json`
// on every exit. This module is the consumer. It attaches to the run its own session started, then
// polls cheaply and exits 2 the moment `failing.json` appears — exit 2 on an asyncRewake hook shows
// the stderr text to the model as a system reminder and wakes the session.
//
// Contract:
//   * exit 0 — nothing to say. Not a gate call, no matching run, run completed, owner pid gone,
//     budget exhausted, kill switch off, or any internal error.
//   * exit 2 — `failing.json` was read; the wake text went to stderr.
// The watcher NEVER signals, stops or renicks the gate, and never writes anything except its own
// `<runDir>/watch.claim`. It makes no HTTP request and needs no CTM process, so it survives a CTM
// restart. The record is read as plain JSON files — this module does not require the gate's writer — and
// every read goes through the promise API (`fsImpl` defaults to `fs.promises`), so the watcher never
// blocks its own event loop between polls.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { boolFlag, createEnvFlags } = require('./env-flags');

// A Bash command that starts (or is about to start) a gate. `git commit` runs the pre-commit hook,
// which runs the gate; `bash …/bin/test-gate.sh` and `…/bin/box-gate.sh commit` are direct.
const GATE_COMMAND_RE = /(^|[\s;&|(])(git\s+commit\b|bash\s+\S*tools\/test-gate\.sh\b|\S*tools\/box-gate\.sh\s+commit\b)/;
// The pre-commit hook's preflight can take a while before test-gate.sh writes started.json.
const ATTACH_WINDOW_MS = 600000;
// The hook is spawned just after the command, so the run may have started a moment "before" it.
const ATTACH_SKEW_MS = 5000;
const POLL_MS = 5000; // the same poll interval as lib/landing/rewake-watch.js
const WATCH_BUDGET_MS = 7140000; // 60 s under the 7200 s hook timeout, so this process always exits itself
const HOOK_TIMEOUT_S = 7200;

const CLAIM_FILE = 'watch.claim';
const STARTED_FILE = 'started.json';
const FAILING_FILE = 'failing.json';
const COMPLETED_FILE = 'completed.json';

// The lint/obligation phase names in tools/test-gate.sh -- the group whose result no later
// group consumes. Every project/root lint ends in `-lint` (doc-lint, ctm-lint, memda-lint,
// model-facts-lint, model-roles-lint, shared-copy-parity-lint, oss-lint,
// parity-catalogue-lint, oss-isolation-lint); the three tree-wide lint phases are spelled out.
// A name this set does not know is reported as a test lane, never as a fixable-during-run lint.
const LINT_PHASE_RE = /-lint$|^split-check$|^export-layout$|^privacy$/;

// ─── environment (read through lib/env-flags.js, never a raw process.env.CTM_* member read) ────

// Production passes nothing (the singleton reads process.env); the tests
// pass a plain object, which gets its own tiny reader instead of mutating the process.
function flagEnabled(env) {
  if (!env || env === process.env) return boolFlag('CTM_GATE_WATCH', true);
  return createEnvFlags({ env }).boolFlag('CTM_GATE_WATCH', true);
}

/** The machine-level run root, the same state root the deflake custody uses. */
function runRoot({ env = process.env } = {}) {
  const configured = env && typeof env.XDG_STATE_HOME === 'string' ? env.XDG_STATE_HOME.trim() : '';
  const state = configured && path.isAbsolute(configured) ? configured : path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'ctm-memda', 'gate-runs');
}

// ─── payload classification (pure, no fs) ──────────────────────────────────────────────────────

/**
 * Pure: does this PostToolUse payload describe a gate started in the background?
 * Returns `{ command, sessionId }`, or null for any other tool call, a foreground Bash call, or a
 * command that does not match GATE_COMMAND_RE. `payload` is Claude Code's PostToolUse stdin JSON.
 */
function gateCallFromHook(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.tool_name !== 'Bash') return null;
  const input = payload.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.run_in_background !== true) return null; // Only a background gate is watched
  const command = typeof input.command === 'string' ? input.command : '';
  if (!GATE_COMMAND_RE.test(command)) return null;
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
  return { command, sessionId };
}

// ─── run record discovery ──────────────────────────────────────────────────────────────────────

// Every record read goes through the promise API (the default `fsImpl` is `fs.promises`, the same
// choice lib/landing/rewake-watch.js makes): this module only ever runs inside an awaited hook
// process, so no read here may block the event loop, and a slow or unavailable filesystem must be
// observable as a rejection rather than a stall.
async function readJsonFile(fsImpl, file) {
  const raw = await fsImpl.readFile(file, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not-an-object');
  return parsed;
}

async function fileExists(fsImpl, file) {
  try {
    await fsImpl.stat(file);
    return true;
  } catch {
    /* expected: ENOENT is the ordinary "not written yet" answer this hook polls for, and any other
       unreadable path is no more informative — both mean "not there", and neither is worth a line */
    return false;
  }
}

/**
 * Every run under `root` whose `started.json` parses, is owned by `ownerSessionId`, and started no
 * earlier than `minStartedAtMs` — oldest first (ties broken by path). Unreadable directories,
 * symlinked run dirs and malformed/mismatched records are skipped and counted (never thrown, never
 * printed). A missing run root is an empty list, not an error.
 */
async function scanRuns({ fsImpl = fs.promises, root, ownerSessionId = null, minStartedAtMs = -Infinity } = {}) {
  let names;
  try {
    names = await fsImpl.readdir(root);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { candidates: [], skipped: 0 };
    throw error;
  }
  const candidates = [];
  let skipped = 0;
  for (const name of names) {
    const runDir = path.join(root, String(name));
    let stat;
    try {
      stat = await fsImpl.lstat(runDir);
    } catch {
      /* expected: the run dir vanished between readdir and lstat (retention, or a peer cleanup) —
         there is no record left to read, so it is skipped like any other unreadable entry */
      skipped += 1;
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      skipped += 1; // a symlinked run dir is never followed, and a non-dir is not a run
      continue;
    }
    let started;
    try {
      started = await readJsonFile(fsImpl, path.join(runDir, STARTED_FILE));
    } catch {
      /* expected: a half-written or malformed started.json (the gate is in the middle of its
         atomic create) describes nothing this hook can correlate; it is counted, not reported */
      skipped += 1;
      continue;
    }
    const startedAtMs = Number(started.startedAtMs);
    if (!Number.isFinite(startedAtMs)) {
      skipped += 1;
      continue;
    }
    // The readRun "mismatched runId" guard: the record names the run its own directory holds.
    if (typeof started.runId !== 'string' || started.runId !== String(name)) {
      skipped += 1;
      continue;
    }
    if (ownerSessionId !== null && started.ownerSessionId !== ownerSessionId) continue;
    if (startedAtMs < minStartedAtMs) continue; // Attach window
    candidates.push({ runDir, started, startedAtMs });
  }
  candidates.sort((a, b) => (a.startedAtMs - b.startedAtMs) || (a.runDir < b.runDir ? -1 : a.runDir > b.runDir ? 1 : 0));
  return { candidates, skipped };
}

/**
 * Claim a run by exclusive-creating `<runDir>/watch.claim`. `open(…, 'wx')` is the atomic
 * test-and-set — exactly one concurrent watcher creates the file, every other one sees EEXIST and
 * moves on to the next candidate. The claim is deliberately never removed: it records that this run
 * has already been watched, so a later hook cannot re-attach to it.
 */
async function claimRun(fsImpl, runDir) {
  const claimPath = path.join(runDir, CLAIM_FILE);
  let handle;
  try {
    handle = await fsImpl.open(claimPath, 'wx');
  } catch (error) {
    if (error && error.code === 'EEXIST') return false; // another watcher won this run
    throw error;
  }
  try {
    await handle.writeFile(`${process.pid}\n`);
  } catch {
    /* expected: the claim IS the exclusive create, not its contents — a write failure (a full
       disk, a read-only handle) must not undo a claim that already won the race */
  } finally {
    await handle.close();
  }
  return true;
}

// ─── wake text ────────────────────────────────────────────────────────────────────

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * The phase names still running = every `<gateTmp>/<name>.log` with no matching
 * `<gateTmp>/<name>.rc`. An unreadable or unknown gateTmp says "unknown" rather than guessing.
 */
async function runningPhases(fsImpl, gateTmp) {
  if (!gateTmp) return 'unknown';
  let names;
  try {
    names = await fsImpl.readdir(gateTmp);
  } catch {
    /* expected: GATE_TMP is deleted on gate exit, so an unreadable scratch dir is the normal
       post-exit case; the wake text says "unknown" instead of inventing a phase list */
    return 'unknown';
  }
  const running = [];
  for (const name of names) {
    const entry = String(name);
    if (!entry.endsWith('.log')) continue;
    const phase = entry.slice(0, -'.log'.length);
    if (!phase) continue;
    if (await fileExists(fsImpl, path.join(gateTmp, `${phase}.rc`))) continue; // the phase finished
    running.push(phase);
  }
  running.sort();
  return running.length ? running.join(', ') : 'none';
}

/** The exact stderr text of a wake. Pure. */
function wakeText({ started, failing, gateTmp, running }) {
  const at = new Date(Number(failing.atMs));
  const hhmmss = `${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}`;
  const startedAtMs = Number(started && started.startedAtMs);
  const deltaMs = Number.isFinite(startedAtMs) ? Number(failing.atMs) - startedAtMs : 0;
  const minutes = Math.max(0, Math.floor((Number.isFinite(deltaMs) ? deltaMs : 0) / 60000));
  const phase = failing.phase === undefined || failing.phase === null ? '' : String(failing.phase);
  // Name the CLASS of the
  // phase that failed. The lint/obligation phases run before -- and independently of -- the
  // test lanes, so a fix to one does not need the gate re-created: the verdict is already
  // FAIL and the remaining phases keep collecting. Any other phase is a test lane, where the
  // only way to a green verdict is another run.
  const suffix = LINT_PHASE_RE.test(phase)
    ? `  ${phase} is a lint/obligation phase: fix it now and the test lanes keep running (the verdict stays FAIL).\n`
    : `  ${phase} is a test-lane phase: a fix means re-running the gate.\n`;
  return `[gate-watch] The commit gate you started in the background is already FAILING:\n`
    + `  ${phase} exited ${failing.rc} at ${hhmmss} local (${minutes} min after it started).\n`
    + `Its verdict will be FAIL. It is still running ${running} to collect the full failure set.\n`
    + suffix
    + `Phase log: ${failing.logPath}   Gate scratch: ${gateTmp}\n`
    + `Read the failing log now. If you would rather fix first, stop the gate with TaskStop on its task id.`;
}

// ─── the watch ─────────────────────────────────────────────────────────────────────────────────

function defaultSleep(ms) {
  /* deadline-exempt: the poll interval between run-record reads; the caller bounds the loop by its own budget and Claude Code enforces the hook's 7200 s timeout */
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* expected: ESRCH means the gate process is gone, which is the exit path; EPERM means it
       exists but belongs to another user, which is still alive */
    return Boolean(error && error.code === 'EPERM');
  }
}

/**
 * The hook entry point. Exit codes: 2 = the run was failing and the wake text went to stderr; 0 =
 * nothing to say. Never throws. Every dependency of the decision is injectable so the tests never
 * sleep, never touch a real run root, and never depend on wall-clock time.
 */
async function main({
  stdinText,
  env = process.env,
  now = Date.now,
  sleep = defaultSleep,
  fsImpl = fs.promises,
  isPidAlive = defaultIsPidAlive,
  root,
} = {}) {
  try {
    return await watch({ stdinText, env, now, sleep, fsImpl, isPidAlive, root });
  } catch (error) {
    const code = error && error.code ? error.code : (error && error.message ? error.message : 'unknown');
    process.stderr.write(`[gate-watch] error: ${code}\n`);
    return 0;
  }
}

async function watch({ stdinText, env, now, sleep, fsImpl, isPidAlive, root }) {
  let payload;
  try {
    payload = JSON.parse(stdinText || '');
  } catch {
    /* expected: a payload that is not JSON describes no tool call, so there is nothing to watch
       and nothing to say; an error line here would fire on every malformed invocation */
    return 0;
  }
  const hit = gateCallFromHook(payload);
  if (!hit) return 0; // No match, and NO fs access at all
  if (!hit.sessionId) return 0; // An ownerless run is never watched
  if (!flagEnabled(env)) return 0; // CTM_GATE_WATCH=0: no fs access at all

  const runRootDir = root || runRoot({ env });
  const hookStartMs = now();

  // ── attach: find and claim this session's run, oldest unclaimed first ─────────────────────
  const attachDeadlineMs = hookStartMs + ATTACH_WINDOW_MS;
  let claimed = null;
  for (;;) {
    const { candidates } = await scanRuns({
      fsImpl,
      root: runRootDir,
      ownerSessionId: hit.sessionId,
      minStartedAtMs: hookStartMs - ATTACH_SKEW_MS,
    });
    for (const candidate of candidates) {
      if (await claimRun(fsImpl, candidate.runDir)) { claimed = candidate; break; }
    }
    if (claimed) break;
    if (now() >= attachDeadlineMs) return 0; // no gate of ours started in the window
    await sleep(POLL_MS);
  }

  // ── watch: five-second polls until a verdict exists, the owner dies, or the budget runs out ─
  const started = claimed.started;
  const gateTmp = typeof started.gateTmp === 'string' ? started.gateTmp : '';
  const watchDeadlineMs = hookStartMs + WATCH_BUDGET_MS;
  for (;;) {
    const completedPath = path.join(claimed.runDir, COMPLETED_FILE);
    if (await fileExists(fsImpl, completedPath)) return 0; // Claude Code's own exit notification follows
    const failingPath = path.join(claimed.runDir, FAILING_FILE);
    if (await fileExists(fsImpl, failingPath)) {
      const failing = await readJsonFile(fsImpl, failingPath);
      const running = await runningPhases(fsImpl, gateTmp);
      process.stderr.write(`${wakeText({ started, failing, gateTmp, running })}\n`);
      return 2;
    }
    if (!isPidAlive(Number(started.pid))) return 0; // the gate died without completing: no wake
    if (now() >= watchDeadlineMs) return 0; // Never outlive the hook timeout
    await sleep(POLL_MS);
  }
}

module.exports = {
  main,
  gateCallFromHook,
  wakeText,
  runningPhases,
  runRoot,
  scanRuns,
  claimRun,
  flagEnabled,
  GATE_COMMAND_RE,
  ATTACH_WINDOW_MS,
  ATTACH_SKEW_MS,
  POLL_MS,
  WATCH_BUDGET_MS,
  HOOK_TIMEOUT_S,
  CLAIM_FILE,
  STARTED_FILE,
  FAILING_FILE,
  COMPLETED_FILE,
  LINT_PHASE_RE,
};
